// @vitest-environment node
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
let deploy: typeof import('../../integration-ops/index').sentinelDeployRule;
beforeAll(async () => {
  vi.stubGlobal('Deno', { env: { get: () => '' } });
  deploy = (await import('../../integration-ops/index')).sentinelDeployRule;
});
afterAll(() => vi.unstubAllGlobals());

it.each([true, false])('sends enabled=%s and separate ATT&CK fields to Sentinel', async (enabled) => {
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    if (url.startsWith('https://login.microsoftonline.com/')) return Response.json({ access_token: 'test-token' });
    expect(url).toContain('api-version=2025-07-01-preview');
    expect(init.method).toBe('PUT');
    const body = JSON.parse(String(init.body));
    expect(body.properties).toMatchObject({ enabled, tactics: ['Execution'], techniques: ['T1059'], subTechniques: ['T1059.001'] });
    return Response.json(body);
  });
  vi.stubGlobal('fetch', fetch);
  await deploy({ tenantId: 'test', subscriptionId: 'test', resourceGroup: 'test', workspaceName: 'test' },
    { clientId: 'test', clientSecret: 'test' }, 'SecurityEvent',
    { enabled, tactics: ['Execution'], techniques: ['T1059.001'] }, 'create');
  expect(fetch).toHaveBeenCalledTimes(2);
});

const update = async (current: () => Response, ruleConfig: Record<string, unknown> = {}) => {
  const requests: { method?: string; enabled?: unknown }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    if (url.startsWith('https://login.microsoftonline.com/')) return Response.json({ access_token: 'test-token' });
    expect(url).toContain('/alertRules/rule-1?');
    if (init.method === 'GET') { requests.push({ method: 'GET' }); return current(); }
    const body = JSON.parse(String(init.body));
    requests.push({ method: init.method, enabled: body.properties.enabled });
    return Response.json(body);
  }));
  await deploy({ tenantId: 'test', subscriptionId: 'test', resourceGroup: 'test', workspaceName: 'test' },
    { clientId: 'test', clientSecret: 'test' }, 'SecurityEvent', ruleConfig, 'update', 'rule-1').finally(() => {
    seen = requests;
  });
};
let seen: { method?: string; enabled?: unknown }[] = [];

it.each([true, false])('keeps enabled=%s when an update does not say whether the rule should run', async (enabled) => {
  await update(() => Response.json({ properties: { enabled } }));
  expect(seen).toEqual([{ method: 'GET' }, { method: 'PUT', enabled }]);
});

it('does what an update says without asking first', async () => {
  await update(() => Response.json({ properties: { enabled: true } }), { enabled: false });
  expect(seen).toEqual([{ method: 'PUT', enabled: false }]);
});

it('creates a rule that is gone as disabled', async () => {
  await update(() => new Response('{}', { status: 404 }));
  expect(seen).toEqual([{ method: 'GET' }, { method: 'PUT', enabled: false }]);
});

it.each([
  ['an error', () => new Response('{}', { status: 403 })], ['no state', () => Response.json({ properties: {} })],
])('writes nothing when Sentinel answers with %s', async (_name, answer) => {
  await expect(update(answer)).rejects.toThrow('Nothing was changed.');
  expect(seen).toEqual([{ method: 'GET' }]);
});
