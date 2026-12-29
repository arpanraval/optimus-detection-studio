// @vitest-environment node
import { beforeAll, afterAll, expect, it, vi } from 'vitest';
import { getRegisteredHandler } from '../../../../vitest.shims/deno-std-http-server';
const mocks = vi.hoisted(() => ({ write: vi.fn(), client: vi.fn() }));
vi.mock('@supabase/supabase-js', () => ({ createClient: mocks.client }));
vi.mock('../pack-deploy-runtime', () => ({ executePackWrite: mocks.write }));
let handler: NonNullable<ReturnType<typeof getRegisteredHandler>>;
beforeAll(async () => {
  vi.stubGlobal('Deno', {
    env: { get: (name: string) => (name === 'SUPABASE_SERVICE_ROLE_KEY' ? 'service-secret' : '') },
  });
  await import('../../integration-ops/index');
  handler = getRegisteredHandler()!;
});
afterAll(() => vi.unstubAllGlobals());
it.each(['pack_deploy_item', 'pack_deploy_presence'])('does not let a user select internal action %s', async (action) => {
  const response = await handler(
    new Request('http://localhost', {
      method: 'POST',
      headers: { Authorization: 'Bearer user-token' },
      body: JSON.stringify({ action, jobId: 'job', itemId: 'item', lease: 'lease' }),
    }),
  );
  expect(response.status).toBe(403);
  expect(mocks.write).not.toHaveBeenCalled();
});
// The caller is 'caller'; the detection belongs to a teammate and has no query, so nothing reaches a SIEM.
const callAs = async (role: string, action: string) => {
  const rows: Record<string, unknown> = {
    profiles: { role },
    integrations: { id: 'siem', user_id: 'caller', provider: 'splunk', status: 'connected', config: {} },
    detections: { id: 'd1', user_id: 'teammate', name: 'Rule', library_type: 'production', status: 'Production', queries: [] },
    siem_rule_bindings: [],
  };
  if (action === 'run_preflight') (rows.integrations as Record<string, unknown>).provider = 'sentinel';
  const from = (table: string) => {
    const q: Record<string, unknown> = {};
    for (const method of ['select', 'eq', 'order', 'limit', 'in', 'is']) q[method] = () => q;
    q.single = q.maybeSingle = async () => ({ data: rows[table] ?? null, error: null });
    q.then = (resolve: (value: unknown) => void) => resolve({ data: rows[table] ?? null, error: null });
    return q;
  };
  mocks.client.mockReturnValue({ from, rpc: async () => ({ data: 1, error: null }),
    auth: { getUser: async () => ({ data: { user: { id: 'caller' } }, error: null }) } });
  const response = await handler(new Request('http://localhost', {
    method: 'POST',
    headers: { Authorization: 'Bearer user-token' },
    body: JSON.stringify({ action, integrationId: 'siem', detectionId: 'd1', query: 'index=a', windowDays: 7 }),
  }));
  mocks.client.mockReset();
  return { status: response.status, text: await response.text() };
};
it.each([['lead', true], ['admin', false], ['owner', false]])('a %s deploying a teammate\'s rule: refused=%s', async (role, refused) => {
  const deploy = await callAs(role, 'deploy_rule');
  expect(deploy.status).toBe(400);
  expect(deploy.text).toContain(refused ? 'Only its owner or an admin can deploy this detection' : 'DETECTION_NO_QUERY');
  const preflight = await callAs(role, 'run_preflight');
  expect(preflight.status).toBe(refused ? 403 : 400);
});
it('routes internal deployment through leased-item validation, ignoring supplied content', async () => {
  mocks.write.mockResolvedValue(new Response('{"skipped":true}'));
  const body = { action: 'pack_deploy_item', jobId: 'job', itemId: 'item', lease: 'lease', query: 'untrusted' };
  const response = await handler(
    new Request('http://localhost', {
      method: 'POST',
      headers: { Authorization: 'Bearer service-secret' },
      body: JSON.stringify(body),
    }),
  );
  expect(response.status).toBe(200);
  expect(mocks.write).toHaveBeenCalledWith(undefined, body, expect.any(Function), expect.any(Function));
});
