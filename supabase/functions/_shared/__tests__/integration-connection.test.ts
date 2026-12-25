// @vitest-environment node
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { getRegisteredHandler } from '../../../../vitest.shims/deno-std-http-server';

const mocks = vi.hoisted(() => ({ client: vi.fn(), from: vi.fn() }));
vi.mock('@supabase/supabase-js', () => ({ createClient: mocks.client }));
vi.mock('../rate-limiter', () => ({ checkRateLimit: vi.fn(async () => ({ allowed: true })) }));
let handler: NonNullable<ReturnType<typeof getRegisteredHandler>>;
let provider = 'jira';
let updates: Record<string, unknown>[];
let credentialsMissing = true;
let encryptedCredentials = '';
let savedConfig: Record<string, unknown>;
let writes: Array<[string, string, unknown?]>;
const vendorFetch = vi.fn();

beforeAll(async () => {
  vi.stubGlobal('Deno', { env: { get: (name: string) => name === 'INTEGRATION_ENCRYPTION_KEY' ? '01'.repeat(32) : '' } });
  const key = await crypto.subtle.importKey('raw', new Uint8Array(32).fill(1), 'AES-GCM', false, ['encrypt']);
  const iv = new Uint8Array(12);
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode('{"token":"fixture-token"}')));
  encryptedCredentials = Buffer.concat([iv, ciphertext]).toString('base64');
  vi.stubGlobal('fetch', vendorFetch);
  await import('../../integration-ops/index');
  handler = getRegisteredHandler()!;
});
afterAll(() => vi.unstubAllGlobals());
beforeEach(() => {
  vi.clearAllMocks();
  updates = [];
  writes = [];
  savedConfig = { host: 'splunk.example.com' };
  credentialsMissing = true;
  mocks.client.mockReturnValue({
    from: mocks.from,
    auth: { getUser: async () => ({ data: { user: { id: 'user' } }, error: null }) },
  });
  mocks.from.mockImplementation((table: string) => {
    const query = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      update: vi.fn((value) => { updates.push(value); writes.push([table, 'update', value]); return query; }),
      insert: vi.fn((value) => { writes.push([table, 'insert', value]); return query; }),
      delete: vi.fn(() => { writes.push([table, 'delete']); return query; }),
      maybeSingle: async () => ({ data: { id: 'connection', config: savedConfig } }),
      single: async () => {
        if (table === 'profiles') return { data: { role: 'owner' } };
        if (table === 'integrations') return { data: { id: 'connection', provider, config: savedConfig } };
        if (credentialsMissing) return { data: null, error: { message: 'No credentials' } };
        return { data: { encrypted_data: encryptedCredentials } };
      },
    };
    return query;
  });
});

async function send(body: Record<string, unknown>) {
  return handler(new Request('http://localhost', {
    method: 'POST',
    headers: { Authorization: 'Bearer user-token', 'Content-Type': 'application/json' },
    body: JSON.stringify({ integrationId: 'connection', ...body }),
  }));
}

const testConnection = (draft: Record<string, unknown> = {}) => send({ action: 'test_connection', ...draft });

it.each(['jira', 'slack', 'github', 'gitlab', 'azure_devops'])('does not claim to verify %s', async (value) => {
  provider = value;
  credentialsMissing = false;
  const response = await testConnection();
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ success: false, code: 'TEST_NOT_SUPPORTED', latency_ms: 0 });
  expect(updates).toEqual([expect.objectContaining({ status: 'configured', last_tested_at: null })]);
  expect(mocks.from).not.toHaveBeenCalledWith('integration_credentials');
});

it('continues to reject missing credentials for an implemented provider', async () => {
  provider = 'splunk';
  const response = await testConnection();
  expect(await response.json()).toMatchObject({ success: false, message: 'No credentials found' });
  expect(updates.map((value) => value.status)).toEqual(['testing', 'error']);
});

it.each([200, 401])('preserves supported vendor verification for HTTP %s', async (status) => {
  provider = 'splunk';
  credentialsMissing = false;
  vendorFetch.mockResolvedValue(new Response(JSON.stringify({ entry: [{ content: { serverName: 'fixture', version: '9' } }] }), { status }));
  const response = await testConnection();
  expect(await response.json()).toMatchObject({ success: status === 200 });
  expect(updates.map((value) => value.status)).toEqual(['testing', status === 200 ? 'connected' : 'error']);
  expect(vendorFetch).toHaveBeenCalledWith('https://splunk.example.com:8089/services/server/info?output_mode=json', expect.objectContaining({
    headers: expect.objectContaining({ Authorization: 'Bearer fixture-token' }),
  }));
});

const ADDRESS_ERROR = 'Enter the credentials again to use a different address.';
const moved = { host: 'elsewhere.example.test' };
const serverInfo = () => new Response(JSON.stringify({ entry: [] }), { status: 200 });
const sentTo = () => [String(vendorFetch.mock.calls[0][0]), vendorFetch.mock.calls[0][1].headers.Authorization];

function useSplunk() {
  provider = 'splunk';
  credentialsMissing = false;
  savedConfig = { host: 'splunk.example.test' };
  vendorFetch.mockImplementation(async () => serverInfo());
}

it('tests a draft with the stored credentials and writes nothing', async () => {
  useSplunk();
  await expect((await testConnection({ config: { ...savedConfig, app: 'other' } })).json())
    .resolves.toMatchObject({ success: true });
  expect(sentTo()).toEqual([expect.stringContaining('https://splunk.example.test:8089/'), 'Bearer fixture-token']);
  expect(writes).toEqual([]);
});

it('tests a new address with only the credentials sent', async () => {
  useSplunk();
  await testConnection({ config: moved, credentials: { token: 'typed-token' } });
  expect(vendorFetch).toHaveBeenCalledTimes(1);
  expect(sentTo()).toEqual([expect.stringContaining('https://elsewhere.example.test:8089/'), 'Bearer typed-token']);
  expect(writes).toEqual([]);
});

it.each([{}, { credentials: {} }])('never sends the stored secret to a new address (%o)', async (extra) => {
  useSplunk();
  const response = await testConnection({ config: moved, ...extra });
  expect(response.status).toBe(400);
  await expect(response.json()).resolves.toEqual({ error: ADDRESS_ERROR });
  expect(vendorFetch).not.toHaveBeenCalled();
  expect(writes).toEqual([]);
});

it('writes nothing when a draft has no stored credentials to use', async () => {
  useSplunk();
  credentialsMissing = true;
  await expect((await testConnection({ config: savedConfig })).json())
    .resolves.toMatchObject({ success: false, message: 'No credentials found' });
  expect(writes).toEqual([]);
});

it('writes nothing for a draft on an unsupported provider', async () => {
  provider = 'jira';
  await expect((await testConnection({ config: savedConfig })).json())
    .resolves.toMatchObject({ code: 'TEST_NOT_SUPPORTED' });
  expect(writes).toEqual([]);
});

it('keeps a secret out of the log when a draft test fails', async () => {
  useSplunk();
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  vendorFetch.mockRejectedValue(new TypeError("'Bearer typed-token' is an invalid header value"));
  const response = await testConnection({ credentials: { token: 'typed-token' } });
  await expect(response.json()).resolves.toMatchObject({ success: false, message: 'Connection test failed' });
  expect(JSON.stringify(log.mock.calls)).not.toContain('typed-token');
  log.mockRestore();
}, 15000);

it('still records the result of a normal test', async () => {
  useSplunk();
  await testConnection();
  expect(updates.map((update) => update.status)).toEqual(['testing', 'connected']);
  expect(updates[1]).toHaveProperty('last_tested_at');
});

it.each([undefined, {}])('refuses to save a new address without credentials (%o)', async (credentials) => {
  useSplunk();
  const response = await send({ action: 'save_credentials', config: moved, credentials, name: 'Renamed' });
  expect(response.status).toBe(400);
  await expect(response.json()).resolves.toEqual({ error: ADDRESS_ERROR });
  expect(writes).toEqual([]);
});

it('saves a new address with credentials and records how they sign in', async () => {
  useSplunk();
  const response = await send({
    action: 'save_credentials', config: moved, authType: 'basic', credentials: { username: 'u', password: 'p' },
  });
  expect(response.status).toBe(200);
  expect(writes).toContainEqual(['integrations', 'update', { config: moved, auth_type: 'basic' }]);
  expect(writes).toContainEqual(['integration_credentials', 'insert', expect.objectContaining({
    credential_type: 'basic',
  })]);
});

it('keeps auth_type when no credentials are sent', async () => {
  useSplunk();
  await send({ action: 'save_credentials', config: savedConfig, authType: 'basic' });
  expect(writes).toEqual([['integrations', 'update', { config: savedConfig }]]);
});

it('keeps the CrowdStrike repository on save', async () => {
  provider = 'crowdstrike';
  savedConfig = { baseUrl: 'https://api.example.test' };
  const config = { ...savedConfig, repository: 'investigate_view' };
  await send({ action: 'save_credentials', config });
  expect(writes).toEqual([['integrations', 'update', { config }]]);
});
