// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ provider: 'sentinel', owner: 'owner', role: 'admin', action: 'start', inserted: null as unknown,
  graphToken: vi.fn(), graphQuery: vi.fn(), sentinelToken: vi.fn(), sentinelQuery: vi.fn(),
  elasticSearch: vi.fn(), elasticReadRule: vi.fn(), createSession: vi.fn(), sendEvents: vi.fn(), from: vi.fn(),
  listEvents: vi.fn(),
}));
vi.mock('https://esm.sh/@supabase/supabase-js@2.118.0', () => ({ createClient: () => ({
  auth: { getUser: async () => ({ data: { user: { id: 'owner' } }, error: null }) },
  from: state.from, rpc: async () => ({ data: 1, error: null }),
}) }));
vi.mock('../rate-limiter', () => ({ checkRateLimit: async () => ({ allowed: true }) }));
vi.mock('../defender-hunting', () => ({
  decryptCredentials: async () => ({ clientId: 'fixture-client', clientSecret: 'fixture-secret' }),
  getGraphToken: state.graphToken, runHuntingQuery: state.graphQuery,
}));
vi.mock('../sentinel-query', () => ({ sentinelToken: state.sentinelToken, runSentinelQuery: state.sentinelQuery }));
vi.mock('../siem-elastic-client', () => ({ elasticClient: () => ({ search: state.elasticSearch, readRule: state.elasticReadRule }) }));
vi.mock('../managed-agents', () => ({
  createSession: state.createSession, sendEvents: state.sendEvents,
  listEvents: state.listEvents,
  userMessage: (text: string) => ({ type: 'user.message', text }),
  customToolResult: (_id: string, text: string, isError: boolean) => ({ text, isError }),
  interrupt: () => ({ type: 'user.interrupt' }),
}));

let handler: (request: Request) => Promise<Response>;
beforeAll(async () => {
  vi.stubGlobal('Deno', { env: { get: () => 'fixture' }, serve: (fn: typeof handler) => { handler = fn; } });
  await import('../../detection-finetune/index');
});
afterAll(() => vi.unstubAllGlobals());
beforeEach(() => {
  vi.clearAllMocks();
  state.provider = 'sentinel'; state.owner = 'owner'; state.role = 'admin'; state.action = 'start'; state.inserted = null;
  state.graphToken.mockResolvedValue('graph-token'); state.sentinelToken.mockResolvedValue('sentinel-token');
  state.graphQuery.mockResolvedValue({ ok: true, schema: [], results: [] });
  state.sentinelQuery.mockResolvedValue({ ok: true, schema: [], results: [] });
  state.createSession.mockResolvedValue('session-1'); state.sendEvents.mockResolvedValue(undefined);
  state.listEvents.mockResolvedValue([{ type: 'agent.custom_tool_use', id: 'tool-1', name: 'run_hunting_query', input: { query: 'SecurityEvent | count' } }]);
  state.from.mockImplementation((table: string) => {
    let inserted = false;
    const integration = { id: 'connection', provider: state.provider, status: 'connected', user_id: state.owner,
      config: { tenantId: 'tenant', subscriptionId: 'sub', resourceGroup: 'rg', workspaceName: 'ws' } };
    const data = () => table === 'profiles' ? { role: state.role } : table === 'integrations' ? integration : table === 'detections' ? {
      id: 'detection', name: 'Test', user_id: 'owner', queries: [
        { id: 'first', language: 'KQL', query: 'WrongTable' }, { id: 'bound', language: 'KQL', query: 'SecurityEvent' },
        { id: 'kuery', language: 'Kuery', query: 'process.name : "a.exe"' },
      ],
    } : table === 'siem_rule_bindings' ? [{ selected_query_id: state.provider === 'elastic' ? 'kuery' : 'bound', vendor_rule_id: 'rule-1' }] : table === 'integration_credentials'
      ? { encrypted_data: 'fixture-ciphertext' } : table === 'detection_finetune_runs'
        ? inserted ? { id: 'run-1' } : state.action === 'tool' ? { id: 'run-1', user_id: 'owner', status: 'running',
          anthropic_session_id: 'session-1', integration_id: 'connection', window_days: 7, provider: state.provider } : null : null;
    const chain: Record<string, unknown> = {};
    for (const method of ['select', 'eq', 'order', 'limit']) chain[method] = () => chain;
    chain.insert = (value: unknown) => { state.inserted = value; inserted = true; return chain; };
    chain.single = chain.maybeSingle = async () => ({ data: data(), error: null });
    chain.then = (resolve: (value: unknown) => void) => resolve({ data: data(), error: null });
    return chain;
  });
});
const request = (body: unknown) => handler(new Request('http://localhost/finetune', {
  method: 'POST', headers: { Authorization: 'Bearer fixture', 'Content-Type': 'application/json' }, body: JSON.stringify(body),
}));

describe('Microsoft fine-tuning provider routing', () => {
  it('denies a viewer before opening an agent session', async () => {
    state.role = 'viewer';
    const response = await request({ action: 'start', detectionId: 'detection', integrationId: 'connection' });
    expect(response.status).toBe(403);
    expect(state.createSession).not.toHaveBeenCalled();
    expect(state.graphToken).not.toHaveBeenCalled();
    expect(state.sentinelToken).not.toHaveBeenCalled();
  });
  it.each(['sentinel', 'defender_xdr'])('starts %s using its executor and the bound query', async provider => {
    state.provider = provider;
    const response = await request({ action: 'start', detectionId: 'detection', integrationId: 'connection', windowDays: 7 });
    expect(response.status).toBe(200);
    expect(state.inserted).toMatchObject({ provider, original_query: 'SecurityEvent', window_days: 7 });
    const execute = provider === 'sentinel' ? state.sentinelQuery : state.graphQuery;
    expect(execute).toHaveBeenCalled();
    expect(provider === 'sentinel' ? state.graphQuery : state.sentinelQuery).not.toHaveBeenCalled();
    expect(JSON.stringify(state.sendEvents.mock.calls)).toContain('SecurityEvent');
    expect(JSON.stringify(state.sendEvents.mock.calls)).not.toContain('WrongTable');
    const overrides = state.createSession.mock.calls[0][3];
    if (provider === 'sentinel') {
      expect(overrides.system).toContain('Microsoft Sentinel');
      expect(overrides.tools.map((tool: { name: string }) => tool.name)).toEqual(['run_hunting_query', 'submit_refinement_ladder']);
    } else expect(overrides).toBeUndefined();
  });

  it('runs Sentinel tool queries through the workspace executor', async () => {
    state.action = 'tool';
    const response = await request({ action: 'tool', runId: 'run-1', toolUseId: 'tool-1' });
    expect(response.status).toBe(200);
    expect(state.sentinelQuery).toHaveBeenCalledWith('sentinel-token', expect.objectContaining({ workspaceName: 'ws' }), 'SecurityEvent | count', 7, expect.any(Number));
    expect(state.graphQuery).not.toHaveBeenCalled();
  });

  it('gives Elastic its own prompt and tools, and a baseline it measured itself', async () => {
    state.provider = 'elastic';
    state.elasticReadRule.mockResolvedValue({ type: 'query', index: ['logs-x'], filters: [] });
    state.elasticSearch.mockResolvedValue({ status: 200, body: { _shards: { total: 1, failed: 0 }, hits: { total: { value: 42 }, hits: [] }, aggregations: {} } });
    const response = await request({ action: 'start', detectionId: 'detection', integrationId: 'connection', windowDays: 7 });
    expect(response.status).toBe(200);
    expect(state.inserted).toMatchObject({ provider: 'elastic', query_language: 'Kuery', original_query: 'process.name : "a.exe"', baseline_hit_count: 42 });
    const overrides = state.createSession.mock.calls[0][3];
    expect(overrides.system).toContain('Elastic Security');
    expect(overrides.tools.map((tool: { name: string }) => tool.name)).toEqual(['investigate', 'measure_query', 'submit_refinement_ladder']);
    expect(JSON.stringify(state.sendEvents.mock.calls)).toContain('FROM logs-x');
    expect(state.graphToken).not.toHaveBeenCalled();
    expect(state.sentinelToken).not.toHaveBeenCalled();
  });

  it('does not start an Elastic session for a query without matches', async () => {
    state.provider = 'elastic';
    state.elasticReadRule.mockResolvedValue({ type: 'query', index: ['logs-x'] });
    state.elasticSearch.mockResolvedValue({ status: 200, body: { _shards: { total: 1, failed: 0 }, hits: { total: { value: 0 }, hits: [] } } });
    const response = await request({ action: 'start', detectionId: 'detection', integrationId: 'connection', windowDays: 7 });
    expect(response.status).toBe(400);
    expect(state.createSession).not.toHaveBeenCalled();
  });

  it('saves a "nothing safe to remove" result for Elastic with the baseline it stored', async () => {
    const saved = vi.fn();
    const run = { id: 'run-1', user_id: 'owner', status: 'running', anthropic_session_id: 'session-1', provider: 'elastic', baseline_hit_count: 42 };
    state.from.mockImplementation(() => {
      const chain: Record<string, unknown> = {};
      chain.select = chain.eq = () => chain;
      chain.update = (value: unknown) => { saved(value); return chain; };
      chain.single = async () => ({ data: run, error: null });
      chain.then = (resolve: (value: unknown) => void) => resolve({ data: null, error: null });
      return chain;
    });
    state.listEvents.mockResolvedValue([
      { type: 'agent.custom_tool_use', id: 'q', name: 'investigate', input: { query: 'FROM logs-x | LIMIT 1' } },
      { type: 'user.custom_tool_result', custom_tool_use_id: 'q', is_error: false, content: [{ type: 'text', text: '{"row_count":1}' }] },
      { type: 'agent.custom_tool_use', id: 'tool-1', name: 'submit_refinement_ladder',
        input: { summary: 'Distinct hosts.', baseline_hit_count: 1, refinements: [], no_change_reason: 'Nothing is clearly benign.' } },
    ]);
    const response = await request({ action: 'tool', runId: 'run-1', toolUseId: 'tool-1' });
    expect(await response.json()).toEqual({ status: 'completed' });
    expect(saved).toHaveBeenCalledWith(expect.objectContaining({ status: 'completed', result: {
      summary: 'Distinct hosts.', baseline_hit_count: 42, refinements: [], no_change_reason: 'Nothing is clearly benign.' } }));
  });

  it('rejects another owner before opening an agent session or loading query credentials', async () => {
    state.owner = 'other';
    const response = await request({ action: 'start', detectionId: 'detection', integrationId: 'connection' });
    expect(response.status).toBe(403);
    expect(state.createSession).not.toHaveBeenCalled();
    expect(state.sentinelToken).not.toHaveBeenCalled();
  });
});

describe('fine-tuning poll', () => {
  const events = [
    { type: 'span.model_request_end', id: 'u1', model_usage: { input_tokens: 1000, output_tokens: 100 } },
    { type: 'agent.message', id: 'm1', content: [{ type: 'text', text: 'Last note.' }] },
  ];
  let row: Record<string, unknown>;

  // One run row whose updates apply only when every filter matches, as in the database.
  beforeEach(() => {
    row = { id: 'run-1', user_id: 'owner', status: 'running', anthropic_session_id: 'session-1', nudged: false,
      created_at: new Date().toISOString(), result: null, usage: null, error_message: null };
    state.listEvents.mockResolvedValue(events);
    state.from.mockImplementation(() => {
      const filters: [string, unknown][] = [];
      let patch: Record<string, unknown> | null = null;
      const run = () => {
        const matches = filters.every(([column, value]) => (row[column] ?? null) === value);
        if (matches && patch) Object.assign(row, patch);
        return { data: matches ? { ...row } : null, error: null };
      };
      const chain: Record<string, unknown> = {};
      chain.select = () => chain;
      chain.eq = chain.is = (column: string, value: unknown) => { filters.push([column, value]); return chain; };
      chain.update = (value: Record<string, unknown>) => { patch = value; return chain; };
      chain.insert = () => Promise.resolve({ error: null });
      chain.single = chain.maybeSingle = async () => run();
      chain.then = (resolve: (value: unknown) => void) => resolve(run());
      return chain;
    });
  });
  const poll = async () => (await request({ action: 'poll', runId: 'run-1' })).json();
  const longAgo = () => new Date(Date.now() - 60 * 60 * 1000).toISOString();

  it('times out with the reason, the last events and the cost', async () => {
    row.created_at = longAgo();
    const body = await poll();
    expect(body).toMatchObject({ status: 'failed', errorMessage: 'timeout', usage: { cost_usd: 0.0075 } });
    expect(body.timeline).toEqual([{ kind: 'message', id: 'm1', text: 'Last note.' }]);
    expect(row).toMatchObject({ status: 'failed', error_message: 'timeout' });
    expect(state.sendEvents).not.toHaveBeenCalled();
  });

  it('does not overwrite a run that completed just before the timeout update', async () => {
    row.created_at = longAgo();
    const result = { summary: 'Done.', baseline_hit_count: 5, refinements: [] };
    // The tool call lands after the poll has read the row and before it writes the timeout.
    state.listEvents.mockImplementation(async () => {
      queueMicrotask(() => Object.assign(row, { status: 'completed', result }));
      return events;
    });
    const body = await poll();
    expect(body).toMatchObject({ status: 'completed', result, errorMessage: null, pendingTools: [] });
    expect(row).toMatchObject({ status: 'completed', error_message: null });
    expect(state.sendEvents).not.toHaveBeenCalled();
  });

  it('reports no error for a run that is still working', async () => {
    const body = await poll();
    expect(body).toMatchObject({ status: 'running', errorMessage: null });
    expect(state.sendEvents).not.toHaveBeenCalled();
  });
});
