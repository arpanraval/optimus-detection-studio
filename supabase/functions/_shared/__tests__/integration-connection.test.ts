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
let filters: unknown[][];
let failing: string[];
let hasRow: boolean;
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
  filters = [];
  failing = [];
  hasRow = true;
  savedConfig = { host: 'splunk.example.com' };
  credentialsMissing = true;
  mocks.client.mockReturnValue({
    from: mocks.from,
    auth: { getUser: async () => ({ data: { user: { id: 'user' } }, error: null }) },
  });
  mocks.from.mockImplementation((table: string) => {
    let op = 'select';
    const write = (name: string, value?: unknown) => {
      op = name;
      writes.push([table, name, ...(value === undefined ? [] : [value])] as [string, string, unknown?]);
      return query;
    };
    const query = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn((column: string, value: unknown) => {
        if (op !== 'select') filters.push([table, op, column, value]);
        return query;
      }),
      order: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      update: vi.fn((value) => { updates.push(value); return write('update', value); }),
      insert: vi.fn((value) => write('insert', value)),
      delete: vi.fn(() => write('delete')),
      // Awaiting a write: it fails when listed in `failing`, and only a stored row can be updated.
      then: (resolve: (result: unknown) => void) => {
        if (failing.includes(`${table}.${op}`)) return resolve({ data: null, error: { message: 'write failed' } });
        if (table === 'integration_credentials' && op === 'delete') hasRow = false;
        return resolve({ data: op === 'update' && hasRow ? [{ id: 'row' }] : [], error: null });
      },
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

const SAVE_FAILED = 'The credentials could not be saved. Enter them again and save.';
const INVALID = 'The connection settings are not valid.';
const order = () => writes.map(([table, op]) => `${table}.${op}`);
const typed = { token: 'typed-token' };
const save = (extra: Record<string, unknown>) => send({ action: 'save_credentials', ...extra });
const create = { integrationId: undefined, provider: 'splunk', name: 'n', category: 'siem', authType: 'token' };

async function expectError(response: Response, status: number, error: string) {
  expect(response.status).toBe(status);
  await expect(response.json()).resolves.toEqual({ error });
}

it.each([{ config: moved }, create])('writes nothing when encryption fails (%o)', async (extra) => {
  useSplunk();
  const response = await save({ ...extra, credentials: { token: 'x'.repeat(200_000) } });
  expect(response.status).toBe(500);
  expect(writes).toEqual([]);
});

it('removes the old secret before writing a new address, then stores the new one', async () => {
  useSplunk();
  expect((await save({ config: moved, credentials: typed })).status).toBe(200);
  expect(order()).toEqual([
    'integration_credentials.delete', 'integrations.update', 'integration_credentials.insert',
  ]);
  expect(filters).toContainEqual(['integration_credentials', 'delete', 'integration_id', 'connection']);
});

it('does not write a new address when the old secret cannot be removed', async () => {
  useSplunk();
  failing = ['integration_credentials.delete'];
  await expectError(await save({ config: moved, credentials: typed }), 500, SAVE_FAILED);
  expect(order()).toEqual(['integration_credentials.delete']);
});

it.each(['integrations.update', 'integration_credentials.insert'])(
  'leaves no secret behind when %s fails for a new address', async (step) => {
    useSplunk();
    failing = [step];
    await expectError(await save({ config: moved, credentials: typed }), 500, SAVE_FAILED);
    expect(order()[0]).toBe('integration_credentials.delete');
    expect(order().at(-1)).toBe(step);
  });

it('replaces the secret in place when the address is unchanged', async () => {
  useSplunk();
  expect((await save({ config: savedConfig, credentials: typed })).status).toBe(200);
  expect(order()).toEqual(['integrations.update', 'integration_credentials.update']);
  expect(filters).toContainEqual(['integration_credentials', 'update', 'integration_id', 'connection']);
});

it('keeps the old secret when replacing it fails', async () => {
  useSplunk();
  failing = ['integration_credentials.update'];
  await expectError(await save({ credentials: typed }), 500, SAVE_FAILED);
  expect(order()).toEqual(['integration_credentials.update']);
});

it('stores the secret for a connection that has none, and reports a failure', async () => {
  useSplunk();
  hasRow = false;
  failing = ['integration_credentials.insert'];
  await expectError(await save({ credentials: typed }), 500, SAVE_FAILED);
  expect(order()).toEqual(['integration_credentials.update', 'integration_credentials.insert']);
});

const blank = [{}, { token: '' }, { token: '  ' }];

it.each(blank)('leaves the stored secret alone when saving %o', async (credentials) => {
  useSplunk();
  expect((await save({ config: savedConfig, credentials })).status).toBe(200);
  expect(order()).toEqual(['integrations.update']);
});

it.each(blank)('refuses a new address saved with %o', async (credentials) => {
  useSplunk();
  await expectError(await save({ config: moved, credentials }), 400, ADDRESS_ERROR);
  expect(writes).toEqual([]);
});

it.each(blank)('tests with the stored secret when a draft sends %o', async (credentials) => {
  useSplunk();
  await testConnection({ credentials });
  expect(sentTo()[1]).toBe('Bearer fixture-token');
  expect(writes).toEqual([]);
});

it.each([{ port: [] }, { ssl: 'false' }])('refuses to save or test the address value %o', async (value) => {
  useSplunk();
  const config = { ...savedConfig, ...value };
  await expectError(await save({ config, credentials: typed }), 400, INVALID);
  await expectError(await testConnection({ config, credentials: typed }), 400, INVALID);
  expect(writes).toEqual([]);
  expect(vendorFetch).not.toHaveBeenCalled();
});

it.each([
  { config: 'x' }, { config: [] }, { config: '' }, { credentials: 'x' }, { credentials: ['x'] }, { credentials: false },
])('refuses %o on save, create and test before any write', async (value) => {
  useSplunk();
  await expectError(await save(value), 400, INVALID);
  await expectError(await save({ ...create, ...value }), 400, INVALID);
  await expectError(await testConnection(value), 400, INVALID);
  provider = 'jira';
  await expectError(await testConnection(value), 400, INVALID);
  expect(writes).toEqual([]);
  expect(vendorFetch).not.toHaveBeenCalled();
});

it('refuses a save that started from settings changed since', async () => {
  useSplunk();
  const response = await send({ action: 'save_credentials', provider: 'splunk',
    config: { host: 'splunk.example.test', port: 8089 }, baseConfig: { host: 'splunk.example.test', port: 9000 } });
  expect(response.status).toBe(409);
  expect((await response.json()).error).toMatch(/changed somewhere else/);
  expect(writes).toEqual([]);
});

it('accepts a save that started from the current settings', async () => {
  useSplunk();
  const response = await send({ action: 'save_credentials', provider: 'splunk',
    config: { host: 'splunk.example.test', app: 'search' }, baseConfig: { host: 'splunk.example.test' } });
  expect(response.status).toBe(200);
  expect(writes.map(([table, op]) => `${table}.${op}`)).toContain('integrations.update');
});
