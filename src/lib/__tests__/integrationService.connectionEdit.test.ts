import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IntegrationConfig } from '../../types';

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), from: vi.fn() }));
vi.mock('../supabaseClient', () => ({ supabase: { functions: { invoke: mocks.invoke }, from: mocks.from } }));

const row = { id: 'connection', provider: 'elastic', config: { host: 'kibana.example.test', port: 443 } };
const cfg = (config: Record<string, unknown>) => config as unknown as IntegrationConfig;
const update = vi.fn();
const insert = vi.fn();
const fetchMock = vi.fn();

let service: typeof import('../integrationService');
beforeAll(async () => {
  vi.resetModules();
  vi.stubEnv('DEV', true);
  vi.stubEnv('VITE_SIEM_DEV_PROXY', 'true');
  service = await import('../integrationService');
}, 60_000);

beforeEach(() => {
  vi.clearAllMocks();
  service.clearDevCredentials('connection');
  const query = { select: vi.fn(), eq: vi.fn(), single: vi.fn(), update, insert };
  for (const step of [query.select, query.eq, update]) step.mockReturnValue(query);
  query.single.mockResolvedValue({ data: row, error: null });
  mocks.from.mockReturnValue(query);
  fetchMock.mockResolvedValue({ json: async () => ({ ok: true, status: 200, body: '{"total":2}' }) });
  vi.stubGlobal('fetch', fetchMock);
});

afterAll(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const sent = (call: number) => JSON.parse(fetchMock.mock.calls[call][1].body);

describe('connection edits through the localhost dev proxy', () => {
  it('tests a draft with the typed or remembered credentials and writes nothing', async () => {
    const typed = await service.integrationService.testConnectionDraft(
      'connection', cfg({ host: 'other.example.test', port: 443 }), { apiKey: 'typed' });
    expect(typed.success).toBe(true);
    expect(sent(0).url).toContain('other.example.test');

    service.setDevCredentials('connection', { apiKey: 'remembered' });
    await service.integrationService.testConnectionDraft('connection', cfg(row.config));
    expect(sent(1).headers.Authorization).toBe('ApiKey remembered');
    expect(update).not.toHaveBeenCalled();
    expect(insert).not.toHaveBeenCalled();
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it('never sends remembered credentials to a new address', async () => {
    service.setDevCredentials('connection', { apiKey: 'remembered' });
    await expect(service.integrationService.testConnectionDraft('connection', cfg({ host: 'other.example.test' })))
      .rejects.toThrow('Enter the credentials again to use a different address.');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('replaces the saved config, so a cleared setting does not come back', async () => {
    await service.integrationService.updateCredentials('connection', cfg({ host: 'kibana.example.test' }));
    expect(update).toHaveBeenCalledWith({ config: { host: 'kibana.example.test' } });
  });
});
