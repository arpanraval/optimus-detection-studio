/**
 * Detection Finetuning Edge Function
 *
 * Host-side orchestrator for the agentic AI detection-finetuning feature.
 * Actions: start | poll | tool | cancel. See
 * docs/plans/2026-05-22-ai-finetuning-helper-design.md.
 */

import { createClient, type SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.118.0';
import { getCorsHeaders, handleCorsPreflight } from '../_shared/cors.ts';
import { decryptCredentials, getGraphToken, runHuntingQuery } from '../_shared/defender-hunting.ts';
import { createSession, sendEvents, listEvents, userMessage, customToolResult, interrupt } from '../_shared/managed-agents.ts';
import { buildKickoffMessage, capHuntingResult, mapHuntingError, validateLadder, normalizeEvents } from '../_shared/finetune-logic.ts';
import { checkProfilePermission } from '../_shared/permissions.ts';
import { checkRateLimit } from '../_shared/rate-limiter.ts';
import { selectSiemQuery } from '../_shared/siem-query-selection.ts';
import { sentinelToken, runSentinelQuery } from '../_shared/sentinel-query.ts';
import { FINETUNE_SYSTEM_PROMPT, FINETUNE_TOOLS } from '../_shared/finetune-agent.ts';
import { ELASTIC_FINETUNE_SYSTEM_PROMPT, ELASTIC_FINETUNE_TOOLS, buildElasticKickoff } from '../_shared/finetune-elastic-agent.ts';
import { ruleIndices, runElasticTool, validateElasticLadder } from '../_shared/finetune-elastic.ts';
import { elasticClient } from '../_shared/siem-elastic-client.ts';
import { cleanIndexPatterns, runElasticPreflight, selectElasticQuery } from '../_shared/siem-elastic-preflight.ts';

declare const Deno: {
  env: { get(key: string): string | undefined };
  serve(handler: (req: Request) => Promise<Response>): void;
};

const QUERY_BUDGET = 12;
const WINDOW_MAX = 30;
const RUN_TIMEOUT_MS = 6 * 60 * 1000;

interface ReqBody {
  action: 'start' | 'poll' | 'tool' | 'cancel';
  detectionId?: string;
  integrationId?: string;
  windowDays?: number;
  preflightRunId?: string;
  runId?: string;
  toolUseId?: string;
}

function json(data: unknown, req: Request, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...getCorsHeaders(req), 'Content-Type': 'application/json' },
  });
}

/** Credentials stay server-side; the executor is bound to the caller's selected integration. */
async function queryExecutor(admin: SupabaseClient, integrationId: string, userId: string) {
  const { data: integration, error: iErr } = await admin
    .from('integrations')
    .select('id, provider, status, config, user_id')
    .eq('id', integrationId)
    .single();
  if (iErr || !integration) throw new Error('Integration not found.');
  if (integration.user_id !== userId || !['defender_xdr', 'sentinel'].includes(integration.provider)) {
    throw new Error('Invalid KQL integration.');
  }
  if (integration.status !== 'connected') throw new Error('Integration is not connected.');
  const { data: credRow, error: cErr } = await admin
    .from('integration_credentials')
    .select('encrypted_data')
    .eq('integration_id', integrationId)
    .single();
  if (cErr || !credRow) throw new Error('Integration credentials not found.');
  const creds = await decryptCredentials(credRow.encrypted_data as string);
  const tenantId = (integration.config as Record<string, unknown> | null)?.tenantId as string;
  if (!tenantId || !creds.clientId || !creds.clientSecret) {
    throw new Error('Integration is missing tenantId / clientId / clientSecret.');
  }
  const config = integration.config as Record<string, unknown>;
  const token = integration.provider === 'sentinel' ? await sentinelToken(config, creds) :
    await getGraphToken(tenantId, creds.clientId, creds.clientSecret);
  return (query: string, days: number, timeout: number) => integration.provider === 'sentinel'
    ? runSentinelQuery(token, config, query, days, timeout)
    : runHuntingQuery(token, query, days, timeout);
}

/** The connection plus the tracked rule, whose own indices and filters every Elastic query uses. */
async function elasticContext(admin: SupabaseClient, integrationId: string, detectionId: string, userId: string, preflightRunId?: string | null) {
  const { data: integration } = await admin.from('integrations')
    .select('id, provider, status, config, user_id').eq('id', integrationId).single();
  if (!integration || integration.user_id !== userId || integration.provider !== 'elastic') throw new Error('Invalid Elastic integration.');
  if (integration.status !== 'connected') throw new Error('Integration is not connected.');
  const { data: credentials } = await admin.from('integration_credentials')
    .select('encrypted_data').eq('integration_id', integrationId).single();
  if (!credentials) throw new Error('Integration credentials not found.');
  const { data: bindings, error } = await admin.from('siem_rule_bindings')
    .select('vendor_rule_id').eq('detection_id', detectionId).eq('integration_id', integrationId).eq('binding_status', 'active');
  if (error) throw new Error('Could not resolve the tracked rule.');
  const client = elasticClient((integration.config ?? {}) as Record<string, unknown>, await decryptCredentials(credentials.encrypted_data as string));
  const ruleId = bindings?.[0]?.vendor_rule_id as string | undefined;
  if (ruleId) return { search: client.search, rule: await client.readRule(ruleId) };
  // Not in Elastic yet: search the indices its pre-flight searched.
  const { data: preflight } = preflightRunId ? await admin.from('detection_preflight_runs')
    .select('provider_job_state').eq('id', preflightRunId).eq('user_id', userId)
    .eq('integration_id', integrationId).eq('detection_id', detectionId).maybeSingle() : { data: null };
  const index = cleanIndexPatterns((preflight?.provider_job_state as { index?: unknown } | null)?.index);
  return { search: client.search, rule: index.length ? { index } : null };
}

async function handleStart(body: ReqBody, userId: string, admin: SupabaseClient, req: Request): Promise<Response> {
  if (!body.detectionId || !body.integrationId) {
    return json({ error: 'detectionId and integrationId are required.' }, req, 400);
  }

  // RBAC — finetuning runs arbitrary KQL against the production SIEM, exactly like
  // run_preflight, which requires integrations:sync (a deliberate product decision).
  const { data: permissionProfile } = await admin
    .from('profiles').select('role, permission_overrides').eq('id', userId).single();
  const { allowed: hasPerm } = checkProfilePermission(permissionProfile, 'integrations:sync');
  if (!hasPerm) {
    return json({ error: 'Permission denied — finetuning requires integrations:sync.' }, req, 403);
  }

  // Rate limit — an Opus 4.7 agent session is expensive; cap new runs per user.
  const { allowed: underLimit } = await checkRateLimit(admin, `user:${userId}:finetune-start`, 5, 3600);
  if (!underLimit) {
    return json({ error: 'Finetuning rate limit reached — you can start 5 runs per hour.' }, req, 429);
  }

  // Detection: load via service role, verify the caller owns it.
  const { data: detection, error: dErr } = await admin
    .from('detections')
    .select('id, name, user_id, queries, queryLanguage, detectionQuery')
    .eq('id', body.detectionId)
    .single();
  if (dErr || !detection) return json({ error: 'Detection not found.' }, req, 404);
  if (detection.user_id !== userId) {
    return json({ error: 'You can only finetune your own detections.' }, req, 403);
  }

  // Integration ownership.
  const { data: integration, error: iErr } = await admin
    .from('integrations')
    .select('id, provider, status, user_id')
    .eq('id', body.integrationId)
    .single();
  if (iErr || !integration) return json({ error: 'Integration not found.' }, req, 404);
  if (integration.user_id !== userId || !['defender_xdr', 'sentinel', 'elastic'].includes(integration.provider)) {
    return json({ error: 'This integration does not support fine-tuning.' }, req, 403);
  }
  if (integration.status !== 'connected') {
    return json({ error: 'Integration is not connected.' }, req, 400);
  }

  const isElastic = integration.provider === 'elastic';
  const { data: bindings, error: bindingError } = await admin.from('siem_rule_bindings')
    .select('selected_query_id').eq('detection_id', body.detectionId)
    .eq('integration_id', body.integrationId).eq('binding_status', 'active');
  if (bindingError) return json({ error: 'Could not resolve the tracked query.' }, req, 500);
  let kql: string | null;
  let elasticLanguage = '';
  try {
    const trackedIds = (bindings ?? []).map(b => b.selected_query_id);
    if (isElastic) {
      const target = selectElasticQuery(detection, trackedIds);
      kql = target?.query ?? null;
      elasticLanguage = target?.language ?? '';
    } else kql = selectSiemQuery(detection, 'KQL', trackedIds);
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : 'Invalid tracked query.' }, req, 400);
  }
  if (!kql) return json({ error: `This detection has no ${isElastic ? 'Elastic' : 'KQL'} query to finetune.` }, req, 400);

  const windowDays = body.windowDays ?? 14;
  if (!Number.isInteger(windowDays) || windowDays < 1 || windowDays > WINDOW_MAX) {
    return json({ error: 'Fine-tuning requires a backtest window between 1 and 30 days.' }, req, 400);
  }

  // Resume guard: return any in-progress run for this detection+user.
  const { data: existing } = await admin
    .from('detection_finetune_runs')
    .select('id, anthropic_session_id, integration_id, created_at')
    .eq('detection_id', body.detectionId)
    .eq('user_id', userId)
    .eq('status', 'running')
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (existing && Date.now() - Date.parse(existing.created_at as string) > RUN_TIMEOUT_MS) {
    // Its browser tab closed. Resuming it would only report the timeout, so end it and start a new run.
    const sessionId = existing.anthropic_session_id as string;
    const { data: ended } = await admin.from('detection_finetune_runs')
      .update({ status: 'failed', error_message: 'timeout', updated_at: new Date().toISOString() })
      .eq('id', existing.id).eq('status', 'running')
      .select('id').maybeSingle();
    try { await sendEvents(sessionId, [interrupt()]); } catch { /* best effort */ }
    // Nobody polls this run any more, so its cost is recorded here or never.
    if (ended && sessionId) {
      try {
        await logUsage(admin, { id: existing.id, user_id: userId }, normalizeEvents(await listEvents(sessionId)).usage, 'failed');
      } catch (error) { console.error('Could not record the cost of an ended run:', error); }
    }
  } else if (existing) {
    if (existing.integration_id !== body.integrationId) {
      return json({ error: 'A fine-tuning run for this detection is active on another integration. Finish or cancel it first.' }, req, 409);
    }
    return json({ runId: existing.id, sessionId: existing.anthropic_session_id, resumed: true }, req);
  }

  let baseline: number | null = null;
  let breakdown: unknown = null;
  let elasticKickoff = '';

  // Connectivity probe — fail fast on auth errors before spending a session.
  try {
    if (isElastic) {
      // A fresh backtest is both the probe and the baseline every refinement is measured against.
      const { search, rule } = await elasticContext(admin, body.integrationId, body.detectionId, userId, body.preflightRunId);
      const probe = await runElasticPreflight(search, kql, elasticLanguage, windowDays, rule);
      if (!probe.validationPassed) return json({ error: `${probe.errorMessage}. ${probe.errorGuidance}` }, req, 400);
      if (!probe.hitCount) return json({ error: `This query has no matches in the last ${windowDays} days, so there is nothing to fine-tune.` }, req, 400);
      baseline = probe.hitCount;
      elasticKickoff = buildElasticKickoff({
        detectionName: detection.name as string, ruleType: String(rule?.type ?? (elasticLanguage === 'EQL' || elasticLanguage === 'ESQL' ? elasticLanguage.toLowerCase() : 'query')),
        language: ({ Kuery: 'KQL', ESQL: 'ES|QL' } as Record<string, string>)[elasticLanguage] ?? elasticLanguage,
        indices: ruleIndices(rule, elasticLanguage, kql), filters: rule?.filters, windowDays, baselineHitCount: baseline, originalQuery: kql, breakdown: probe.breakdown,
      });
    } else {
      const execute = await queryExecutor(admin, body.integrationId, userId);
      const probe = await execute(`${kql.trim().replace(/;+$/, '')}\n| take 1`, 1, 30000);
      if (!probe.ok && probe.kind === 'http' && (probe.httpStatus === 401 || probe.httpStatus === 403)) {
        return json({
          error: integration.provider === 'sentinel'
            ? 'Sentinel workspace query access was denied. Check the application workspace permissions.'
            : 'Defender authentication failed. Check the integration permissions (ThreatHunting.Read.All, Application).',
        }, req, 403);
      }
    }
  } catch (e) {
    return json({ error: `Could not reach the selected SIEM: ${e instanceof Error ? e.message : e}` }, req, 502);
  }

  // Baseline from the seeding pre-flight run (if any).
  if (body.preflightRunId && !isElastic) {
    const { data: pf } = await admin
      .from('detection_preflight_runs')
      .select('hit_count, breakdown')
      .eq('id', body.preflightRunId)
      .eq('user_id', userId)
      .eq('integration_id', body.integrationId)
      .eq('detection_id', body.detectionId)
      .eq('query_text', kql)
      .eq('window_days', windowDays)
      .eq('status', 'success')
      .eq('validation_passed', true)
      .maybeSingle();
    if (pf) { baseline = pf.hit_count as number | null; breakdown = pf.breakdown; }
  }

  // Create the Anthropic session and send the kickoff.
  const agentId = Deno.env.get('FINETUNE_AGENT_ID');
  const environmentId = Deno.env.get('FINETUNE_ENVIRONMENT_ID');
  if (!agentId || !environmentId) {
    return json({ error: 'Finetuning agent is not provisioned (missing FINETUNE_AGENT_ID / FINETUNE_ENVIRONMENT_ID).' }, req, 500);
  }
  const sessionId = await createSession(agentId, environmentId, `Finetune: ${detection.name}`,
    isElastic ? { system: ELASTIC_FINETUNE_SYSTEM_PROMPT, tools: ELASTIC_FINETUNE_TOOLS }
      : integration.provider === 'sentinel' ? { system: FINETUNE_SYSTEM_PROMPT, tools: FINETUNE_TOOLS } : undefined);
  await sendEvents(sessionId, [userMessage(isElastic ? elasticKickoff : buildKickoffMessage({
    detectionName: detection.name as string,
    provider: integration.provider,
    windowDays,
    baselineHitCount: baseline,
    originalQuery: kql,
    breakdown,
  }))]);

  const { data: run, error: insErr } = await admin
    .from('detection_finetune_runs')
    .insert({
      user_id: userId,
      detection_id: body.detectionId,
      integration_id: body.integrationId,
      provider: integration.provider,
      preflight_run_id: body.preflightRunId ?? null,
      anthropic_session_id: sessionId,
      status: 'running',
      window_days: windowDays,
      original_query: kql,
      baseline_hit_count: baseline,
      ...(isElastic ? { query_language: elasticLanguage } : {}),
    })
    .select('id')
    .single();
  if (insErr) {
    // Unique-index race: a concurrent start already created the run for this detection.
    if ((insErr as { code?: string }).code === '23505') {
      const { data: dup } = await admin
        .from('detection_finetune_runs')
        .select('id, anthropic_session_id, integration_id')
        .eq('detection_id', body.detectionId)
        .eq('user_id', userId)
        .eq('status', 'running')
        .maybeSingle();
      if (dup && dup.integration_id === body.integrationId) {
        try { await sendEvents(sessionId, [interrupt()]); } catch { /* best effort */ }
        return json({ runId: dup.id, sessionId: dup.anthropic_session_id, resumed: true }, req);
      }
    }
    // The session was created but no run row owns it — interrupt it (best effort)
    // so the orphaned agent stops burning tokens.
    try { await sendEvents(sessionId, [interrupt()]); } catch { /* best effort */ }
    return json({ error: 'Failed to create the finetuning run.' }, req, 500);
  }
  if (!run) return json({ error: 'Failed to create the finetuning run.' }, req, 500);

  return json({ runId: run.id, sessionId }, req);
}

const QUERY_ABORT_MS = 60000;

async function handleTool(body: ReqBody, userId: string, admin: SupabaseClient, req: Request): Promise<Response> {
  if (!body.runId || !body.toolUseId) {
    return json({ error: 'runId and toolUseId are required.' }, req, 400);
  }
  const { data: run, error } = await admin
    .from('detection_finetune_runs')
    .select('id, user_id, status, anthropic_session_id, integration_id, detection_id, preflight_run_id, window_days, provider, query_language, original_query, baseline_hit_count')
    .eq('id', body.runId)
    .single();
  if (error || !run) return json({ error: 'Run not found.' }, req, 404);
  if (run.user_id !== userId) return json({ error: 'Forbidden.' }, req, 403);
  if (run.status !== 'running') return json({ status: run.status }, req);

  const sessionId = run.anthropic_session_id as string;

  // Anti-spoof + integrity: the toolUseId must be a real, still-unresolved tool call,
  // and the query/intent are read from the AGENT'S event — never from the client
  // request — so a caller cannot substitute its own KQL.
  const events = await listEvents(sessionId);
  const toolEvent = events.find(
    (e) => e.type === 'agent.custom_tool_use' && e.id === body.toolUseId,
  );
  const alreadyResolved = events.some(
    (e) => e.type === 'user.custom_tool_result' && e.custom_tool_use_id === body.toolUseId,
  );
  if (!toolEvent || alreadyResolved) {
    return json({ status: 'running', note: 'tool already resolved or unknown' }, req);
  }
  const toolName = String(toolEvent.name ?? '');
  const toolInput = (toolEvent.input ?? {}) as Record<string, unknown>;

  if (toolName === 'submit_refinement_ladder') {
    const v = run.provider === 'elastic'
      ? validateElasticLadder(toolInput, events, Number(run.baseline_hit_count))
      : validateLadder(toolInput);
    if (!v.ok) {
      await sendEvents(sessionId, [customToolResult(
        body.toolUseId,
        `Ladder rejected: ${v.reason} Fix it and call submit_refinement_ladder again.`,
        true,
      )]);
      return json({ status: 'running' }, req);
    }
    const { error: saveErr } = await admin.from('detection_finetune_runs').update({
      result: v.ladder, status: 'completed',
      completed_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    }).eq('id', run.id);
    if (saveErr) {
      await sendEvents(sessionId, [customToolResult(
        body.toolUseId,
        'The ladder could not be saved due to a server error. Call submit_refinement_ladder again.',
        true,
      )]);
      return json({ status: 'running' }, req);
    }
    await sendEvents(sessionId, [customToolResult(
      body.toolUseId, 'Ladder received and saved. You are done — end your turn.', false,
    )]);
    return json({ status: 'completed' }, req);
  }

  const isElasticTool = run.provider === 'elastic' && (toolName === 'investigate' || toolName === 'measure_query');
  if (isElasticTool || (run.provider !== 'elastic' && toolName === 'run_hunting_query')) {
    // Atomically reserve a budget slot.
    const { data: reserved } = await admin.rpc('reserve_finetune_query_slot', {
      p_run_id: run.id, p_budget: QUERY_BUDGET,
    });
    if (reserved == null) {
      await sendEvents(sessionId, [customToolResult(body.toolUseId, JSON.stringify({
        error: 'query_budget_exhausted',
        guidance: 'You have used your query budget. Call submit_refinement_ladder now with the evidence you have gathered.',
      }), false)]);
      return json({ status: 'running' }, req);
    }

    const query = String(toolInput.query ?? '');
    let payload: string;
    let isError = false;
    try {
      if (isElasticTool) {
        const context = await elasticContext(admin, run.integration_id as string, run.detection_id as string, userId,
          run.preflight_run_id as string | null);
        const outcome = await runElasticTool(toolName, query, { ...context, language: run.query_language as string,
          originalQuery: run.original_query as string, windowDays: run.window_days as number });
        await sendEvents(sessionId, [customToolResult(body.toolUseId, outcome.payload, outcome.isError)]);
        return json({ status: 'running' }, req);
      }
      const execute = await queryExecutor(admin, run.integration_id as string, userId);
      const result = await execute(query, run.window_days as number, QUERY_ABORT_MS);
      if (result.ok) {
        const capped = capHuntingResult(result.schema, result.results);
        capped.window_days = run.window_days as number;
        payload = JSON.stringify(capped);
      } else if (result.kind === 'oversized') {
        payload = JSON.stringify({ error: 'result_too_large',
          guidance: 'The result exceeded 5MB. Add | summarize or | take N to bound it.' });
        isError = true;
      } else if (result.kind === 'timeout') {
        payload = JSON.stringify({ error: 'query_timeout',
          guidance: 'The query exceeded 60s. Narrow it with a tighter filter or summarize.' });
        isError = true;
      } else {
        payload = JSON.stringify(run.provider === 'sentinel' ? {
          error: 'sentinel_query_error', http_status: result.httpStatus, message: result.body.slice(0, 2000),
          guidance: 'Use this Sentinel workspace\'s tables and columns. If access is denied, report the workspace permission error.',
        } : mapHuntingError(result.httpStatus, result.body));
        isError = true;
      }
    } catch (e) {
      payload = JSON.stringify({ error: 'execution_error',
        message: e instanceof Error ? e.message : String(e),
        guidance: 'The query could not be executed.' });
      isError = true;
    }
    await sendEvents(sessionId, [customToolResult(body.toolUseId, payload, isError)]);
    return json({ status: 'running' }, req);
  }

  // Unknown tool — resolve the call with an error so the agent does not stall.
  await sendEvents(sessionId, [customToolResult(
    body.toolUseId, `Unknown tool: ${toolName}. Use ${run.provider === 'elastic' ? 'investigate, measure_query' : 'run_hunting_query'} or submit_refinement_ladder.`, true,
  )]);
  return json({ status: 'running' }, req);
}

const NUDGE_MS = 4 * 60 * 1000;
const ANTHROPIC_INPUT_COST = 5 / 1_000_000;   // Opus 4.7 $/token
const ANTHROPIC_OUTPUT_COST = 25 / 1_000_000;

function runCostUsd(usage: { input_tokens: number; output_tokens: number }): number {
  const cost = usage.input_tokens * ANTHROPIC_INPUT_COST + usage.output_tokens * ANTHROPIC_OUTPUT_COST;
  return Number(cost.toFixed(6));
}

async function logUsage(admin: SupabaseClient, run: Record<string, unknown>, usage: {
  input_tokens: number; output_tokens: number; cache_read_input_tokens: number;
}, status: string): Promise<void> {
  const costUsd = runCostUsd(usage);
  // Claim ticket: the run-row update only succeeds while `usage` is still null,
  // so exactly one poll wins it. Only that poll inserts the telemetry row —
  // this prevents a double-write when two concurrent polls both observe a
  // freshly-terminal run.
  const { data: claimed, error: claimErr } = await admin
    .from('detection_finetune_runs')
    .update({ usage: { ...usage, cost_usd: costUsd } })
    .eq('id', run.id)
    .is('usage', null)
    .select('id')
    .maybeSingle();
  if (claimErr) {
    console.error('logUsage: run-row usage update failed:', claimErr);
    return;
  }
  if (!claimed) return; // another poll already logged this run
  const { error: insErr } = await admin.from('ai_usage_events').insert({
    user_id: run.user_id,
    feature: 'detection-finetune',
    model: 'claude-opus-5',
    provider: 'anthropic',
    category: 'llm',
    input_tokens: usage.input_tokens,
    output_tokens: usage.output_tokens,
    cached_input_tokens: usage.cache_read_input_tokens,
    cost_usd: costUsd,
    status: status === 'completed' ? 'success' : 'provider_error',
  });
  if (insErr) console.error('logUsage: ai_usage_events insert failed:', insErr);
}

async function handlePoll(body: ReqBody, userId: string, admin: SupabaseClient, req: Request): Promise<Response> {
  if (!body.runId) return json({ error: 'runId is required.' }, req, 400);
  const { data: run, error } = await admin
    .from('detection_finetune_runs')
    .select('*')
    .eq('id', body.runId)
    .single();
  if (error || !run) return json({ error: 'Run not found.' }, req, 404);
  if (run.user_id !== userId) return json({ error: 'Forbidden.' }, req, 403);

  const sessionId = run.anthropic_session_id as string;
  const events = sessionId ? await listEvents(sessionId) : [];
  const norm = normalizeEvents(events);

  let status = run.status as string;
  let result = run.result;
  let usage = run.usage;
  let errorMessage = (run.error_message ?? null) as string | null;

  if (status === 'running' && sessionId) {
    const elapsed = Date.now() - new Date(run.created_at as string).getTime();
    if (elapsed > RUN_TIMEOUT_MS) {
      // Only a run that is still running can time out. If no row changes, the re-read below reports what happened.
      const { data: timedOut } = await admin.from('detection_finetune_runs')
        .update({ status: 'failed', error_message: 'timeout', updated_at: new Date().toISOString() })
        .eq('id', run.id).eq('status', 'running')
        .select('id').maybeSingle();
      if (timedOut) {
        status = 'failed'; errorMessage = 'timeout';
        // Otherwise the agent keeps working, and costing, with nobody to read it.
        try { await sendEvents(sessionId, [interrupt()]); } catch { /* best effort */ }
      }
    } else if (elapsed > NUDGE_MS && run.nudged !== true) {
      await sendEvents(sessionId, [userMessage(
        'Time is up — call submit_refinement_ladder now with your best measured ladder.',
      )]);
      await admin.from('detection_finetune_runs').update({ nudged: true }).eq('id', run.id);
    }
  }

  // Re-read status: handleTool may have completed the run between reads.
  if (status === 'running') {
    const { data: fresh } = await admin
      .from('detection_finetune_runs').select('status, result, usage, error_message').eq('id', run.id).maybeSingle();
    if (fresh) {
      status = fresh.status as string; result = fresh.result; usage = fresh.usage;
      errorMessage = (fresh.error_message ?? null) as string | null;
    }
  }

  // On first terminal poll, persist usage telemetry.
  if ((status === 'completed' || status === 'failed') && !usage) {
    await logUsage(admin, run, norm.usage, status);
    // A failed run is not polled again, so this response is the browser's only chance to get the cost.
    usage = { ...norm.usage, cost_usd: status === 'failed' ? runCostUsd(norm.usage) : undefined };
  }

  return json({
    status,
    timeline: norm.timeline,
    pendingTools: status === 'running' ? norm.pendingTools : [],
    queryCount: norm.queryCount,
    result: result ?? null,
    usage: usage ?? null,
    errorMessage,
  }, req);
}

async function handleCancel(body: ReqBody, userId: string, admin: SupabaseClient, req: Request): Promise<Response> {
  if (!body.runId) return json({ error: 'runId is required.' }, req, 400);
  const { data: run, error } = await admin
    .from('detection_finetune_runs')
    .select('id, user_id, status, anthropic_session_id')
    .eq('id', body.runId)
    .single();
  if (error || !run) return json({ error: 'Run not found.' }, req, 404);
  if (run.user_id !== userId) return json({ error: 'Forbidden.' }, req, 403);
  if (run.status === 'running' && run.anthropic_session_id) {
    try { await sendEvents(run.anthropic_session_id as string, [interrupt()]); } catch { /* best effort */ }
  }
  await admin.from('detection_finetune_runs')
    .update({ status: 'cancelled', updated_at: new Date().toISOString() })
    .eq('id', run.id).eq('status', 'running');
  return json({ status: 'cancelled' }, req);
}

Deno.serve(async (req: Request) => {
  const preflight = handleCorsPreflight(req);
  if (preflight) return preflight;

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    const anonKey = Deno.env.get('SUPABASE_ANON_KEY');
    if (!supabaseUrl || !serviceKey || !anonKey) throw new Error('Supabase env vars are not set.');

    const admin = createClient(supabaseUrl, serviceKey);
    const userClient = createClient(supabaseUrl, anonKey, {
      global: { headers: { Authorization: req.headers.get('Authorization') ?? '' } },
    });
    const { data: { user }, error: userErr } = await userClient.auth.getUser();
    if (userErr || !user) return json({ error: 'Authentication failed.' }, req, 401);

    const body: ReqBody = await req.json();
    switch (body.action) {
      case 'start':  return await handleStart(body, user.id, admin, req);
      case 'poll':   return await handlePoll(body, user.id, admin, req);
      case 'tool':   return await handleTool(body, user.id, admin, req);
      case 'cancel': return await handleCancel(body, user.id, admin, req);
      default:       return json({ error: `Unknown action: ${body.action}` }, req, 400);
    }
  } catch (error) {
    console.error('detection-finetune error:', error);
    return json({ error: error instanceof Error ? error.message : 'Internal error' }, req, 500);
  }
});
