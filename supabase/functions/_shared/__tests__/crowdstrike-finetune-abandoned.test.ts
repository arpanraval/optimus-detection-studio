// @vitest-environment node
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ from: vi.fn(), sendEvents: vi.fn() }));
vi.mock('@supabase/supabase-js', () => ({ createClient: () => ({
  auth: { getUser: async () => ({ data: { user: { id: 'owner' } }, error: null }) }, from: state.from,
}) }));
vi.mock('https://esm.sh/@supabase/supabase-js@2.118.0', () => ({ createClient: () => ({
  auth: { getUser: async () => ({ data: { user: { id: 'owner' } }, error: null }) }, from: state.from,
}) }));
vi.mock('../rate-limiter', () => ({ checkRateLimit: async () => ({ allowed: true }) }));
vi.mock('../managed-agents', () => ({
  createSession: vi.fn(), sendEvents: state.sendEvents,
  listEvents: async () => [{ type: 'span.model_request_end', id: 'u1', model_usage: { input_tokens: 1000, output_tokens: 100 } }],
  userMessage: vi.fn(), customToolResult: vi.fn(), interrupt: () => ({ type: 'user.interrupt' }),
}));

let handler: (request: Request) => Promise<Response>;
beforeAll(async () => {
  vi.stubGlobal('Deno', { env: { get: () => 'fixture' }, serve: (fn: typeof handler) => { handler = fn; } });
  await import('../../crowdstrike-detection-finetune/index');
});
afterAll(() => vi.unstubAllGlobals());

it('records the cost of an abandoned run when a new one is started', async () => {
  const run: Record<string, unknown> = { id: 'run-1', user_id: 'owner', detection_id: 'detection', status: 'running',
    anthropic_session_id: 'session-1', created_at: new Date(Date.now() - 60 * 60 * 1000).toISOString(), usage: null };
  const recorded: unknown[] = [];
  state.from.mockImplementation((table: string) => {
    const filters: [string, unknown][] = [];
    let patch: Record<string, unknown> | null = null;
    const answer = () => {
      if (table === 'profiles') return { data: { role: 'admin' }, error: null };
      if (table !== 'crowdstrike_finetune_runs') return { data: null, error: null };
      const matches = filters.every(([column, value]) => (run[column] ?? null) === value);
      if (matches && patch) Object.assign(run, patch);
      return { data: matches ? { ...run } : null, error: null };
    };
    const chain: Record<string, unknown> = {};
    chain.select = chain.order = chain.limit = () => chain;
    chain.eq = chain.is = (column: string, value: unknown) => { filters.push([column, value]); return chain; };
    chain.update = (value: Record<string, unknown>) => { patch = value; return chain; };
    chain.insert = async (value: unknown) => { recorded.push([table, value]); return { error: null }; };
    chain.single = chain.maybeSingle = async () => answer();
    return chain;
  });
  await handler(new Request('http://localhost', {
    method: 'POST', headers: { Authorization: 'Bearer fixture' },
    body: JSON.stringify({ action: 'start', detectionId: 'detection', integrationId: 'connection', preflightRunId: 'preflight' }),
  }));
  expect(run).toMatchObject({ status: 'failed', error_message: 'timeout', usage: { input_tokens: 1000, cost_usd: 0.0075 } });
  expect(state.sendEvents).toHaveBeenCalledWith('session-1', [{ type: 'user.interrupt' }]);
  expect(recorded).toEqual([['ai_usage_events', expect.objectContaining({ user_id: 'owner', cost_usd: 0.0075, status: 'provider_error' })]]);
});
