// supabase/functions/threat-research-orchestrator/index.ts
//
// HTTP entry point for the Threat Research feature. Main actions:
//   - POST /                       — start a new session: insert the row,
//                                     insert a preflight job, dispatch it.
//                                     Returns the session id immediately.
//   - POST /?action=cancel         — flip an in-progress session to
//                                     cancelled. The next worker that picks
//                                     up a job sees this and exits cleanly.
//   - POST /?action=test_leaves    — run the queries of 1 to 50 detections in
//                                     the connected SIEM again. The session
//                                     keeps its status.
//   - POST /?action=run_job        — internal: dispatcher (cron or another
//                                     worker) hands off one job. Service-
//                                     role bearer required. Skips rate limit.
//
// Multi-phase orchestration is queue-driven via public.threat_research_jobs;
// see lib/orchestrator.ts (worker) and migrations 20260430c/d for the queue
// schema and dispatcher cron.

import { serve } from "https://deno.land/std@0.177.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.3";
import { handleCorsPreflight, corsErrorResponse, corsJsonResponse } from "../_shared/cors.ts";
import { checkRateLimit } from "../_shared/rate-limiter.ts";
import {
  canTestQueries, findActiveSiemTests, findLeaf, queueSiemRetests, reopenCancelledJobs, runJob,
} from "./lib/orchestrator.ts";
import { isSupportedSiem, SIEM_TO_PROVIDER, SUPPORTED_SIEM_PLATFORMS } from "./lib/query-language.ts";
import { planResume } from "./lib/resume.ts";
import { shouldTest } from "./lib/siem-test.ts";

const MAX_INPUT_LEN = 1000;
const MAX_TESTS_PER_REQUEST = 50;
/** A session that works again. `aborted_at` is left by an AI account failure, and while it is set every AI call of the
 *  session is refused. */
const runningAgain = () => ({
  status: 'running', failure_reason: null, completed_at: null, aborted_at: null, abort_reason: null,
  updated_at: new Date().toISOString(),
});

/** Constant-time string compare — the run_job path uses the service-role
 *  key as a shared secret. Length-mismatch short-circuit is not secret. */
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

serve(async (req: Request) => {
  const preflight = handleCorsPreflight(req);
  if (preflight) return preflight;

  try {
    const url = new URL(req.url);
    const action = url.searchParams.get('action');
    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const anonKey = Deno.env.get('SUPABASE_ANON_KEY')!;
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;

    // ──────────────────────────────────────────────────────────────────────
    // Internal: run a single queued job. Matched BEFORE user-JWT validation.
    // Service-role bearer required; called from the dispatcher cron and
    // worker-to-worker hand-offs via pg_net.
    // ──────────────────────────────────────────────────────────────────────
    if (req.method === 'POST' && action === 'run_job') {
      const auth = req.headers.get('Authorization') ?? '';
      const presented = auth.replace(/^Bearer\s+/, '');
      if (!presented || !timingSafeEqual(presented, serviceRoleKey)) {
        return corsErrorResponse('Unauthorized run_job', req, 401);
      }

      let body: { job_id?: string };
      try { body = await req.json(); } catch { return corsErrorResponse('Invalid JSON body', req, 400); }
      const jobId = typeof body.job_id === 'string' ? body.job_id : '';
      if (!jobId) return corsErrorResponse('job_id is required', req, 400);

      const adminClient = createClient(supabaseUrl, serviceRoleKey, {
        auth: { autoRefreshToken: false, persistSession: false },
      });

      // Fire-and-forget the worker. EdgeRuntime.waitUntil keeps the isolate
      // alive after we return 200 so the work has time to finish. Any single
      // job is bounded (one phase, one leaf) so it fits comfortably inside
      // the platform's worker lifetime — that's the whole point of the queue.
      const job = runJob(adminClient, jobId).catch(e => {
        console.error('[entry] run_job failed:', e);
      });
      // @ts-ignore — EdgeRuntime is provided by the Supabase Deno runtime.
      if (typeof EdgeRuntime !== 'undefined' && EdgeRuntime?.waitUntil) {
        // @ts-ignore
        EdgeRuntime.waitUntil(job);
      }
      return corsJsonResponse({ ok: true, job_id: jobId }, req);
    }

    // ──────────────────────────────────────────────────────────────────────
    // User-authenticated paths (new session, cancel)
    // ──────────────────────────────────────────────────────────────────────
    const auth = req.headers.get('Authorization');
    if (!auth?.startsWith('Bearer ')) {
      return corsErrorResponse('Missing authorization header', req, 401);
    }

    const token = auth.replace('Bearer ', '');
    const userClient = createClient(supabaseUrl, anonKey, {
      global: { headers: { Authorization: `Bearer ${token}` } },
    });
    const { data: { user }, error: authErr } = await userClient.auth.getUser(token);
    if (authErr || !user) return corsErrorResponse('Unauthorized', req, 401);

    const adminClient = createClient(supabaseUrl, serviceRoleKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });

    if (req.method === 'POST' && action === 'cancel') {
      let body: any;
      try { body = await req.json(); } catch { return corsErrorResponse('Invalid JSON body', req, 400); }
      const sessionId = typeof body?.session_id === 'string' ? body.session_id : '';
      if (!sessionId) return corsErrorResponse('session_id is required', req, 400);

      const { error } = await userClient
        .from('threat_research_sessions')
        .update({ status: 'cancelled', completed_at: new Date().toISOString() })
        .eq('id', sessionId)
        .in('status', ['pending', 'running']);
      if (error) {
        console.error('[entry] cancel failed:', error.message);
        return corsErrorResponse('Failed to cancel', req, 500);
      }
      return corsJsonResponse({ ok: true }, req);
    }

    if (req.method === 'POST' && !action) {
      // Per-user rate limit on new sessions only. Internal run_job calls
      // are matched above this branch and skip the limit.
      const { allowed } = await checkRateLimit(
        adminClient,
        `user:${user.id}:fn:threat-research-orchestrator`,
        5,
        3600,
      );
      if (!allowed) return corsErrorResponse('Rate limit exceeded — 5 sessions per hour.', req, 429);

      let body: any;
      try { body = await req.json(); } catch { return corsErrorResponse('Invalid JSON body', req, 400); }

      const inputText = typeof body?.input_text === 'string' ? body.input_text.trim() : '';
      if (!inputText) return corsErrorResponse('input_text is required', req, 400);
      if (inputText.length > MAX_INPUT_LEN) {
        return corsErrorResponse(`input_text exceeds ${MAX_INPUT_LEN} characters`, req, 400);
      }

      // Optional caller-chosen SIEM. Without it, resolveQueryLanguage falls
      // back to Sigma whenever the user has no environment profile — silently,
      // with no prompt — so a first-time user asking for ClickFix detections
      // got Sigma instead of the KQL they can actually run. The New Research
      // modal now asks; this validates the answer.
      const siemPlatform = typeof body?.siem_platform === 'string' ? body.siem_platform.trim() : '';
      if (siemPlatform && !isSupportedSiem(siemPlatform)) {
        return corsErrorResponse(
          `Unsupported siem_platform "${siemPlatform}". Expected one of: ${SUPPORTED_SIEM_PLATFORMS.join(', ')}.`,
          req,
          400,
        );
      }

      // Optional: which of the caller's connections runs the test queries.
      const siemIntegrationId = body?.siem_integration_id || null;
      if (siemIntegrationId) {
        const { data: integration } = await userClient
          .from('integrations')
          .select('id')
          .eq('id', String(siemIntegrationId))
          .eq('user_id', user.id)
          .eq('provider', SIEM_TO_PROVIDER[siemPlatform] ?? '')
          .eq('status', 'connected')
          .maybeSingle();
        if (!integration) {
          return corsErrorResponse(
            'That connection is no longer available. Reopen this window and choose another one.', req, 400,
          );
        }
      }

      // Build the environment snapshot up front when a SIEM was chosen, with
      // that platform FIRST in siem_platforms — resolveQueryLanguage takes the
      // first entry that maps to a language, and ResearchHeader's
      // "X only · N uncovered" badge reads the same slot, so ordering here
      // makes both correct for free.
      //
      // handlePreflight only calls primeEnvironmentSnapshot when
      // environment_snapshot is still null, so writing it at insert time
      // preserves the choice with no orchestrator change.
      let environmentSnapshot: Record<string, unknown> | null = null;
      if (siemPlatform) {
        // Same column set primeEnvironmentSnapshot selects, so the snapshot
        // shape is identical whichever path populated it. RLS ("Users can read
        // own environment profile") scopes this to the caller.
        const { data: envProfile } = await userClient
          .from('environment_profiles')
          .select('siem_platforms, log_sources, edr_tools, custom_log_sources, cloud_platforms, industry, crown_jewels')
          .eq('user_id', user.id)
          .maybeSingle();
        const existing: string[] = Array.isArray(envProfile?.siem_platforms) ? envProfile.siem_platforms : [];
        environmentSnapshot = {
          ...(envProfile ?? {}),
          siem_platforms: [siemPlatform, ...existing.filter((s: string) => s !== siemPlatform)],
        };
      }

      // Initial tree shape so the detail page can render between row insert
      // and the preflight worker's first persistTree() call. Includes
      // tactic_summary:[] to match the server-side ThreatResearchTree type
      // (required field; runtime-tolerated by frontend's optional declaration
      // but trips the orchestrator's type-checked hydration fallback).
      const initialTree = {
        subject: null,
        preflight: null,
        tactic_summary: [],
        behaviours: [],
        open_questions: [],
      };
      const { data: session, error } = await userClient
        .from('threat_research_sessions')
        .insert({
          user_id: user.id,
          input_text: inputText,
          status: 'pending',
          tree: initialTree,
          // null when no SIEM was chosen — preflight then primes it from the
          // profile exactly as before.
          environment_snapshot: environmentSnapshot,
          siem_integration_id: siemIntegrationId,
        })
        .select('id')
        .single();
      if (error || !session) {
        console.error('[entry] insert session failed:', error?.message);
        return corsErrorResponse('Failed to create session', req, 500);
      }

      // Insert the preflight job and dispatch it directly via the SQL
      // helper. Worker-to-worker hand-off and cron use the same helper.
      const { data: jobRow, error: jobErr } = await adminClient
        .from('threat_research_jobs')
        .insert({ session_id: session.id, phase: 'preflight', behaviour_id: null })
        .select('id')
        .single();
      if (jobErr || !jobRow) {
        console.error('[entry] insert preflight job failed:', jobErr?.message);
        return corsErrorResponse('Failed to enqueue preflight job', req, 500);
      }
      const { error: dispatchErr } = await adminClient.rpc('threat_research_dispatch_job', {
        p_job_id: jobRow.id,
      });
      if (dispatchErr) {
        // Not fatal — the dispatcher cron will pick it up within a minute.
        console.warn('[entry] preflight dispatch RPC failed (cron will retry):', dispatchErr.message);
      }

      return corsJsonResponse({ session_id: session.id }, req);
    }

    // ──────────────────────────────────────────────────────────────────────
    // Retry one detection leaf. Inserts a fresh detection job for the named
    // behaviour and dispatches it. Used by the "Retry" button on a failed
    // leaf in the UI. handleDetection is idempotent — it overwrites prior
    // partial state on the tree.
    // ──────────────────────────────────────────────────────────────────────
    if (req.method === 'POST' && action === 'retry_leaf') {
      let body: any;
      try { body = await req.json(); } catch { return corsErrorResponse('Invalid JSON body', req, 400); }
      const sessionId = typeof body?.session_id === 'string' ? body.session_id : '';
      const behaviourId = typeof body?.behaviour_id === 'string' ? body.behaviour_id : '';
      if (!sessionId || !behaviourId) return corsErrorResponse('session_id and behaviour_id are required', req, 400);

      // retry_leaf enqueues a `detection` job, and handleDetection requires a
      // composite "{behaviour}/{opportunity}" id — it throws on a bare one.
      // A behaviour with NO opportunities cannot be fixed here in any case:
      // the missing artefact is an opportunity, and only the Opportunity
      // Planner produces those. Reject explicitly instead of enqueuing a job
      // that is guaranteed to throw, and name the action that does work.
      if (!behaviourId.includes('/')) {
        return corsErrorResponse(
          `behaviour_id must be a composite "{behaviour}/{opportunity}" leaf id, got "${behaviourId}". ` +
          `A behaviour with no opportunities needs the Opportunity Planner to run again — ` +
          `use action=resume_session for that session instead.`,
          req,
          400,
        );
      }

      // Verify ownership via the user-scoped client (RLS).
      const { data: ownedSession } = await userClient
        .from('threat_research_sessions')
        .select('id, status')
        .eq('id', sessionId)
        .maybeSingle();
      if (!ownedSession) return corsErrorResponse('Session not found', req, 404);

      // The (session_id, phase, behaviour_id) UNIQUE index means a plain
      // INSERT collides whenever a prior detection row exists for this
      // behaviour — which by definition is the case for a Retry. So we
      // UPDATE in place when a row exists, INSERT only when there's no
      // prior row. Mirrors resume_session's update-then-dispatch pattern.
      // Legacy 'qa' rows are resolved further down so they cannot block the
      // finalise gate — nothing dispatches that phase any more.
      const { data: existing, error: existingErr } = await adminClient
        .from('threat_research_jobs')
        .select('id')
        .eq('session_id', sessionId)
        .eq('phase', 'detection')
        .eq('behaviour_id', behaviourId)
        .maybeSingle();
      if (existingErr) {
        console.error('[entry] retry_leaf existence check failed:', existingErr.message);
        return corsErrorResponse('Failed to enqueue retry job', req, 500);
      }

      // An AI account failure leaves a mark that makes every AI call of the
      // session fail. It can outlast the status 'failed', because workers that
      // still ran can finalise the session, so it is cleared for any status.
      const { error: unblockErr } = await adminClient
        .from('threat_research_sessions')
        .update({ aborted_at: null, abort_reason: null })
        .eq('id', sessionId);
      if (unblockErr) {
        console.error('[entry] retry_leaf could not clear the AI account failure:', unblockErr.message);
        return corsErrorResponse('Failed to enqueue retry job', req, 500);
      }

      // A failed session runs again below. The gate starts no second finalise
      // while the old one exists, so with it the session would never end.
      if (ownedSession.status === 'failed') {
        const { error: deleteErr } = await adminClient
          .from('threat_research_jobs')
          .delete()
          .eq('session_id', sessionId)
          .eq('phase', 'finalise');
        if (deleteErr) {
          console.error('[entry] retry_leaf finalise delete failed:', deleteErr.message);
          return corsErrorResponse('Failed to reset the old steps', req, 500);
        }
      }

      let jobId: string;
      if (existing?.id) {
        const { error: resetErr } = await adminClient
          .from('threat_research_jobs')
          .update({
            status: 'pending',
            attempt_count: 0,
            started_at: null,
            completed_at: null,
            failure_reason: null,
          })
          .eq('id', existing.id);
        if (resetErr) {
          console.error('[entry] retry_leaf reset failed:', resetErr.message);
          return corsErrorResponse('Failed to enqueue retry job', req, 500);
        }
        jobId = existing.id;
      } else {
        const { data: newJob, error: insertErr } = await adminClient
          .from('threat_research_jobs')
          .insert({ session_id: sessionId, phase: 'detection', behaviour_id: behaviourId })
          .select('id')
          .single();
        if (insertErr || !newJob) {
          console.error('[entry] retry_leaf insert failed:', insertErr?.message);
          return corsErrorResponse('Failed to enqueue retry job', req, 500);
        }
        jobId = newJob.id;
      }

      // Any 'qa' rows left over from a session that ran before the QA agent
      // was removed are resolved rather than reset: nothing will ever pick
      // them up again, and leaving them non-terminal would block
      // tr_promote_finalise_if_ready forever.
      const { error: qaResolveErr } = await adminClient
        .from('threat_research_jobs')
        .update({ status: 'completed', completed_at: new Date().toISOString(), failure_reason: null })
        .eq('session_id', sessionId)
        .eq('phase', 'qa')
        .neq('status', 'completed');
      if (qaResolveErr) {
        console.warn('[entry] retry_leaf legacy qa-resolve failed (non-fatal):', qaResolveErr.message);
      }

      // Restore session to 'running' so the dispatcher cascade doesn't
      // immediately re-mark it failed. Only flips when currently 'failed'.
      await adminClient
        .from('threat_research_sessions')
        .update(runningAgain())
        .eq('id', sessionId)
        .eq('status', 'failed');

      // Bump model + tool caps so the retry has room to spend. Without this,
      // a leaf retry on a session whose original run already consumed the
      // entire cap (the common case — that's why we're retrying) will
      // instantly hit consumeBudget's allowed:false path on the FIRST model
      // call and emit qa_error: 'model_budget_exhausted' in milliseconds.
      // Sizing: one retry = ~3 engineer calls ≈ 3 model calls + ~4 tool
      // calls now that no QA or revision pass follows. We keep the 10/8 bump
      // for generous headroom in case the first attempt also dies.
      // The tr_bump_caps RPC caps absolute ceiling at 2000/2000 so a
      // misbehaving caller can't run the meter up indefinitely.
      const { error: bumpErr } = await adminClient.rpc('tr_bump_caps', {
        p_session_id: sessionId,
        p_model_delta: 10,
        p_tool_delta: 8,
      });
      if (bumpErr) {
        console.warn('[entry] retry_leaf cap bump failed (non-fatal):', bumpErr.message);
      }

      const { error: dispatchErr } = await adminClient.rpc('threat_research_dispatch_job', {
        p_job_id: jobId,
      });
      if (dispatchErr) {
        console.warn('[entry] retry_leaf dispatch failed (cron will retry):', dispatchErr.message);
      }

      return corsJsonResponse({ ok: true, job_id: jobId }, req);
    }

    // ──────────────────────────────────────────────────────────────────────
    // Test the queries of one or more detections in the connected SIEM again.
    // Only their test results change; the session keeps its status.
    // ──────────────────────────────────────────────────────────────────────
    if (req.method === 'POST' && action === 'test_leaves') {
      let body: any;
      try { body = await req.json(); } catch { return corsErrorResponse('Invalid JSON body', req, 400); }
      const sessionId = typeof body?.session_id === 'string' ? body.session_id : '';
      const leafIds: unknown[] = Array.isArray(body?.behaviour_ids) ? [...new Set(body.behaviour_ids)] : [];
      const areLeafIds = (ids: unknown[]): ids is string[] =>
        ids.every(id => typeof id === 'string' && id.includes('/'));
      if (!sessionId || !leafIds.length || leafIds.length > MAX_TESTS_PER_REQUEST || !areLeafIds(leafIds)) {
        return corsErrorResponse(
          `session_id and 1 to ${MAX_TESTS_PER_REQUEST} "{behaviour}/{opportunity}" behaviour_ids are required`,
          req, 400,
        );
      }

      const { data: session } = await userClient
        .from('threat_research_sessions')
        .select('id, status, tree')
        .eq('id', sessionId)
        .eq('user_id', user.id)
        .maybeSingle();
      if (!session) return corsErrorResponse('Session not found', req, 404);
      if (session.status === 'cancelled') {
        return corsErrorResponse('This research was cancelled, so its queries cannot be tested.', req, 409);
      }
      // The worker would also flip a pending session to running.
      if (session.status === 'pending' || session.status === 'running') {
        return corsErrorResponse('This research is still running. Test its queries when it has finished.', req, 409);
      }
      const testable = leafIds.filter(id => {
        const leaf = findLeaf(session.tree, id);
        return leaf && shouldTest(leaf.opportunity.detection);
      });
      if (!testable.length) return corsErrorResponse('There is no new query to test.', req, 400);
      if (!await canTestQueries(adminClient, user.id)) {
        return corsErrorResponse('You need permission to sync integrations to test a query.', req, 403);
      }
      const alreadyTesting = () => corsErrorResponse('Already being tested.', req, 409);
      const active = await findActiveSiemTests(adminClient, sessionId);
      const idle = testable.filter(id => !active.has(id));
      if (!idle.length) return alreadyTesting();
      // Shared with the manual test in integration-ops: both cost the SIEM the same.
      const { allowed } = await checkRateLimit(adminClient, `user:${user.id}:preflight`, 10, 300);
      if (!allowed) {
        return corsErrorResponse('Too many query tests. Wait a few minutes and try again.', req, 429);
      }

      let queued: string[];
      try {
        queued = await queueSiemRetests(adminClient, sessionId, idle);
      } catch (e) {
        console.error('[entry] test_leaves could not queue the tests:', (e as Error).message);
        return corsErrorResponse('Failed to start the test', req, 500);
      }
      if (!queued.length) return alreadyTesting(); // another request was faster
      // Not threat_research_dispatch_job: this one starts one test and keeps to
      // the limit of two at a time, hence two calls. A test that has to wait
      // starts when another one ends.
      for (let i = 0; i < 2; i++) {
        const { error: dispatchErr } = await adminClient.rpc('threat_research_dispatch_next_in_phase', {
          p_session_id: sessionId,
          p_phase: 'siem_test',
        });
        if (dispatchErr) {
          console.warn('[entry] test_leaves dispatch failed (cron will retry):', dispatchErr.message);
        }
      }
      return corsJsonResponse({ ok: true, queued }, req);
    }

    // ──────────────────────────────────────────────────────────────────────
    // Resume a failed or cancelled session. Removes the steps that must
    // happen anew, queues the failed jobs again (see lib/resume.ts), restores
    // session.status to 'running' if there is work to do, and asks the
    // cap-aware dispatcher to fire one job per phase. Cron picks up the rest
    // within a minute.
    // ──────────────────────────────────────────────────────────────────────
    if (req.method === 'POST' && action === 'resume_session') {
      let body: any;
      try { body = await req.json(); } catch { return corsErrorResponse('Invalid JSON body', req, 400); }
      const sessionId = typeof body?.session_id === 'string' ? body.session_id : '';
      if (!sessionId) return corsErrorResponse('session_id is required', req, 400);

      // Need tree to find detections without a query and planner_status='degraded'.
      const { data: ownedSession } = await userClient
        .from('threat_research_sessions')
        .select('id, status, tree')
        .eq('id', sessionId)
        .maybeSingle();
      if (!ownedSession) return corsErrorResponse('Session not found', req, 404);

      const { data: jobs, error: jobsErr } = await adminClient
        .from('threat_research_jobs')
        .select('id, phase, behaviour_id, status')
        .eq('session_id', sessionId);
      if (jobsErr) {
        console.error('[entry] resume_session query failed:', jobsErr.message);
        return corsErrorResponse('Failed to read the jobs of this session', req, 500);
      }

      const plan = planResume(ownedSession.status, jobs ?? [], ownedSession.tree);
      const treeAny = (ownedSession as { tree: unknown }).tree as
        | { planner_status?: string | null }
        | null;
      const plannerDegraded = treeAny?.planner_status === 'degraded';
      // When the planner re-runs (see below), downstream detection, qa and
      // siem_test jobs must go too. Their composite behaviour_ids (e.g.
      // "b1/o1") were keyed off the degraded-mode 1:1 opportunities. After the
      // planner re-runs, canonical opportunities will be renumbered — old
      // composite IDs would no longer match any tree entry and detection
      // workers would throw "opportunity not in tree". Deleting clears the
      // slate so promote_phase('detection') after re-planning creates fresh
      // jobs against the new opportunity IDs.
      const phasesToDelete = plannerDegraded
        ? [...new Set([...plan.remove, 'detection', 'qa', 'siem_test', 'finalise'])]
        : plan.remove;
      const restart = plan.restart.filter(j => !phasesToDelete.includes(j.phase));
      const addFinalise = Boolean(plan.addFinalise) && !plannerDegraded;
      // First, because the plan is lost with the rows that are deleted next.
      if (addFinalise) {
        const { error: finaliseErr } = await adminClient
          .from('threat_research_jobs')
          .insert({ session_id: sessionId, phase: 'finalise', behaviour_id: null });
        if (finaliseErr) {
          console.error('[entry] resume_session finalise insert failed:', finaliseErr.message);
          return corsErrorResponse('Failed to add the last step', req, 500);
        }
      }
      // Before any reset: if this fails, the session is still as it was.
      if (phasesToDelete.length > 0) {
        const { error: deleteErr } = await adminClient
          .from('threat_research_jobs')
          .delete()
          .eq('session_id', sessionId)
          .in('phase', phasesToDelete);
        if (deleteErr) {
          console.error('[entry] resume_session delete failed:', deleteErr.message);
          return corsErrorResponse('Failed to reset the old steps', req, 500);
        }
      }

      const retried = restart.length + (addFinalise ? 1 : 0);
      if (restart.length > 0) {
        // Reset these rows back to pending in-place. INSERT'ing new rows
        // collides with the unique (session_id, phase, behaviour_id) index
        // since the old rows still occupy those slots. attempt_count
        // resets to 0 so the reaper gives the retry a clean budget.
        const ids = restart.map(j => j.id);
        const { error: updateErr } = await adminClient
          .from('threat_research_jobs')
          .update({
            status: 'pending',
            attempt_count: 0,
            started_at: null,
            completed_at: null,
            failure_reason: null,
          })
          .in('id', ids);
        if (updateErr) {
          console.error('[entry] resume_session update failed:', updateErr.message);
          return corsErrorResponse('Failed to reset retry jobs', req, 500);
        }
      }

      // Planner-degraded recovery: when the Opportunity Planner failed and
      // the orchestrator fell back to 1:1 behaviour→opportunity, simply
      // re-running the failed detection jobs would preserve the degraded
      // (un-clustered) opportunities — defeating the planner's purpose.
      // Detect this and ALSO reset the opportunity_planning job back to
      // pending. The planner re-runs from scratch; new canonical
      // opportunities replace the 1:1 ones; the detection jobs, deleted
      // above, are created again against the proper clusters.
      //
      // We also clear tree.planner_status so a clean re-run can flip it
      // back to 'completed' on success.
      let plannerReset = 0;
      if (plannerDegraded) {
        const { data: plannerJobs, error: plannerErr } = await adminClient
          .from('threat_research_jobs')
          .update({
            status: 'pending',
            attempt_count: 0,
            started_at: null,
            completed_at: null,
            failure_reason: null,
          })
          .eq('session_id', sessionId)
          .eq('phase', 'opportunity_planning')
          .select('id');
        if (plannerErr) {
          console.warn('[entry] resume_session planner-reset failed (non-fatal):', plannerErr.message);
        } else {
          plannerReset = plannerJobs?.length ?? 0;
          // Clear the degraded flag and any partial opportunities in the
          // tree so the re-run can write fresh state. We don't touch
          // behaviours/subject/preflight/actor_coverage_seed — those are
          // valid output from upstream phases.
          const patchedTree = { ...(treeAny as Record<string, unknown>) };
          delete (patchedTree as { planner_status?: unknown }).planner_status;
          // Strip per-behaviour opportunities (the degraded 1:1 ones) so
          // the planner re-run writes against a clean slate.
          if (Array.isArray((patchedTree as { behaviours?: unknown }).behaviours)) {
            const behaviours = (patchedTree as { behaviours: Array<Record<string, unknown>> }).behaviours;
            for (const b of behaviours) {
              b.opportunities = [];
              delete b.merged_into_opportunity_ids;
            }
          }
          await adminClient
            .from('threat_research_sessions')
            .update({ tree: patchedTree })
            .eq('id', sessionId);
        }
      }

      // Only a session with work left gets to an end again. Without this check
      // one with nothing to resume would say 'running' for good.
      const { data: waiting, error: waitingErr } = await adminClient
        .from('threat_research_jobs')
        .select('id')
        .eq('session_id', sessionId)
        .in('status', ['pending', 'running']);
      if (waitingErr) {
        console.error('[entry] resume_session check for waiting jobs failed:', waitingErr.message);
        return corsErrorResponse('Failed to read the jobs of this session', req, 500);
      }
      if (waiting?.length) {
        await adminClient
          .from('threat_research_sessions')
          .update(runningAgain())
          .eq('id', sessionId)
          // Planning again also restarts a finished session. Its end is decided
          // again, and only a running session gets there.
          .in('status', plannerReset > 0 ? ['failed', 'cancelled', 'partial', 'completed'] : ['failed', 'cancelled']);
        // A worker that still saw the session as cancelled can have closed one
        // of these jobs since the check above. Cron starts it again.
        const { error: reopenErr } = await reopenCancelledJobs(adminClient, waiting.map(j => j.id));
        if (reopenErr) console.error('[entry] resume_session reopening closed jobs failed:', reopenErr.message);
      }

      // Bump caps proportional to the retry workload BEFORE dispatching.
      // The first failed run almost always exhausted the cap (that's the
      // typical reason jobs failed in the first place); resuming without a
      // bump means every retry's first model call instantly trips
      // consumeBudget and emits qa_error: 'model_budget_exhausted' before
      // the worker even loads its prompt. Sizing: 10 model + 8 tool per
      // retried job comfortably covers one detection pass (~3 model + ~4
      // tool) with headroom for a worker death. Planner reset re-runs the
      // planner and cascades to detection for every behaviour — but
      // handleOpportunityPlanning
      // bumps its own caps when it fans out, so we only need to cover the
      // planner call itself (~5 model + ~5 tool). The RPC's hard ceiling
      // (2000/2000) prevents runaway accumulation.
      if (retried > 0 || plannerReset > 0) {
        const modelDelta = (retried * 10) + (plannerReset > 0 ? 10 : 0);
        const toolDelta = (retried * 8) + (plannerReset > 0 ? 8 : 0);
        const { error: bumpErr } = await adminClient.rpc('tr_bump_caps', {
          p_session_id: sessionId,
          p_model_delta: modelDelta,
          p_tool_delta: toolDelta,
        });
        if (bumpErr) {
          console.warn('[entry] resume_session cap bump failed (non-fatal):', bumpErr.message);
        }
      }

      // Kick the cap-aware dispatcher per distinct phase. Cron picks up
      // anything we don't dispatch here within a minute. Include
      // opportunity_planning in the phase list when we reset it above so
      // it fires immediately rather than waiting for cron.
      const phaseSet = new Set<string>(restart.map(j => j.phase));
      if (plannerReset > 0) phaseSet.add('opportunity_planning');
      if (addFinalise) phaseSet.add('finalise');
      for (const p of phaseSet) {
        await adminClient.rpc('threat_research_dispatch_next_in_phase', {
          p_session_id: sessionId,
          p_phase: p,
        });
      }

      return corsJsonResponse({ ok: true, retried, planner_reset: plannerReset }, req);
    }

    return corsErrorResponse('Bad request', req, 400);
  } catch (e) {
    console.error('[entry]:', e);
    return corsErrorResponse('Internal server error', req, 500);
  }
});
