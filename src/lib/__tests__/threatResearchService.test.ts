import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({
  from: vi.fn(), rpc: vi.fn(), insert: vi.fn(), invoke: vi.fn(), insertRun: vi.fn(), run: vi.fn(),
}));
vi.mock('../supabaseClient', () => ({
  supabase: { from: mocks.from, rpc: mocks.rpc, functions: { invoke: mocks.invoke } },
}));
import { saveDetectionFromLeaf, startThreatResearch, testDetectionInSiem } from '../threatResearchService';
import type { GeneratedDetection, SiemTestResult, ThreatResearchSession } from '../../types/threatResearch';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.insert.mockReturnValue({
    select: () => ({ single: async () => ({ data: { id: 'lib-1' }, error: null }) }),
  });
  mocks.from.mockImplementation((table: string) => table === 'detection_preflight_runs'
    ? { select: () => ({ eq: (_column: string, id: string) => ({ maybeSingle: () => mocks.run(id) }) }),
      insert: mocks.insertRun }
    : { insert: mocks.insert });
  mocks.run.mockResolvedValue({ data: run, error: null });
  mocks.insertRun.mockResolvedValue({ error: null });
  mocks.rpc.mockResolvedValue({ data: true, error: null });
});

const session = { id: 'session-1', user_id: 'user-1' } as ThreatResearchSession;
const detection = {
  id: 'det-1',
  name: 'Suspicious LSASS access',
  description: 'Flags handle requests to lsass.exe',
  query_language: 'KQL',
  query: 'DeviceEvents | where FileName == "lsass.exe"',
  mitre_technique_ids: ['T1003.001'],
  suggested_severity: 'High',
  suggested_detection_type: 'Hunting',
} as GeneratedDetection;

it('inserts a library row the detections table accepts', async () => {
  const result = await saveDetectionFromLeaf(session, 'b1', 'o1', detection);
  expect(result).toEqual({ detection_id: 'lib-1', tree_patched: true });

  const row = mocks.insert.mock.calls[0][0];
  // `detections` has no `query` column and no DB default for these NOT NULL
  // columns -- sending the research shape verbatim failed every save.
  expect(row).not.toHaveProperty('query');
  expect(typeof row.id).toBe('string');
  expect(row).toMatchObject({
    user_id: 'user-1',
    version: 1,
    name: detection.name,
    description: detection.description,
    detectionQuery: detection.query,
    queryLanguage: 'KQL',
    mitreAttackIds: ['T1003.001'],
    severity: 'High',
    detectionType: 'Threat Hunting',
    status: 'Draft',
    library_type: 'development',
    testedAndValidated: false,
    logSource: '',
    technology: '',
    research_session_id: 'session-1',
    research_node_id: 'b1/o1/det-1',
  });
  expect(row.updatedDate).toEqual(expect.any(String));
  expect(row.queries).toEqual([
    expect.objectContaining({ language: 'KQL', query: detection.query, isPrimary: true }),
  ]);
});

it('marks the library entry as up to date', async () => {
  await saveDetectionFromLeaf(session, 'b1', 'o1', { ...detection, saved_detection_id: 'old', library_outdated: true });
  expect(mocks.rpc).toHaveBeenCalledExactlyOnceWith('tr_patch_detection', expect.objectContaining({
    p_patch: { saved_detection_id: 'lib-1', library_outdated: false },
  }));
  expect(mocks.insert).toHaveBeenCalledTimes(1); // the old entry is not touched
});

const run = {
  id: 'run-1',
  user_id: 'user-1',
  integration_id: 'defender-1',
  detection_id: 'research:session-1/b1/o1',
  research_session_id: 'session-1',
  provider: 'defender_xdr',
  window_days: 30,
  status: 'success',
  hit_count: 14,
  query_text: detection.query,
  sample: [{ DeviceName: 'host-1.example.test' }],
  created_at: '2026-12-26T10:00:00Z',
};
const tested = { ...detection, siem_test: { preflight_run_id: 'run-1' } as SiemTestResult };

describe('the SIEM test of a saved detection', () => {
  it('is copied to the library detection', async () => {
    await saveDetectionFromLeaf(session, 'b1', 'o1', tested);
    expect(mocks.run).toHaveBeenCalledWith('run-1');
    const { id: _id, research_session_id: _sessionId, ...kept } = run;
    // toStrictEqual: `id` and `research_session_id` must be absent, not undefined.
    expect(mocks.insertRun.mock.calls).toStrictEqual([[{ ...kept, detection_id: 'lib-1' }]]);
  });

  it('is not copied when it ran another query', async () => {
    await saveDetectionFromLeaf(session, 'b1', 'o1', { ...tested, query: 'DeviceEvents | take 1' });
    expect(mocks.insertRun).not.toHaveBeenCalled();
  });

  it.each([
    ['the detection was never tested', detection],
    ['the test left no run', { ...detection, siem_test: { preflight_run_id: null } as SiemTestResult }],
  ])('is not looked up when %s', async (_name, untested) => {
    await saveDetectionFromLeaf(session, 'b1', 'o1', untested);
    expect(mocks.run).not.toHaveBeenCalled();
    expect(mocks.insertRun).not.toHaveBeenCalled();
  });

  it('is not copied when the run is gone', async () => {
    mocks.run.mockResolvedValue({ data: null, error: null });
    await saveDetectionFromLeaf(session, 'b1', 'o1', tested);
    expect(mocks.insertRun).not.toHaveBeenCalled();
  });

  it.each([
    ['the run cannot be read', () => mocks.run.mockResolvedValue({ data: null, error: { message: 'no access' } })],
    ['the copy is refused', () => mocks.insertRun.mockResolvedValue({ error: { message: 'no access' } })],
    ['the network drops', () => mocks.run.mockRejectedValue(new Error('no access'))],
  ])('never fails the save: %s', async (_name, breakIt) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    breakIt();
    await expect(saveDetectionFromLeaf(session, 'b1', 'o1', tested))
      .resolves.toEqual({ detection_id: 'lib-1', tree_patched: true });
    expect(warn).toHaveBeenCalledWith(expect.any(String), 'no access');
    warn.mockRestore();
  });
});

const refusedWith = (message: string, status: number) => ({
  data: null,
  error: Object.assign(new Error('Edge Function returned a non-2xx status code'), {
    context: new Response(JSON.stringify({ error: message }), { status }),
  }),
});

describe('testDetectionInSiem', () => {
  it('asks the server to test one detection', async () => {
    mocks.invoke.mockResolvedValue({ data: { ok: true, job_id: 'job-1' }, error: null });
    await testDetectionInSiem('session-1', 'b1/o1');
    expect(mocks.invoke).toHaveBeenCalledWith('threat-research-orchestrator?action=test_leaf', {
      body: { session_id: 'session-1', behaviour_id: 'b1/o1' },
    });
  });

  it('throws what the server said', async () => {
    mocks.invoke.mockResolvedValue(refusedWith('This query is already being tested.', 409));
    await expect(testDetectionInSiem('session-1', 'b1/o1')).rejects.toThrow('This query is already being tested.');
  });
});

describe('startThreatResearch', () => {
  beforeEach(() => { mocks.invoke.mockResolvedValue({ data: { session_id: 'session-1' }, error: null }); });

  it('sends the connection that runs the test queries', async () => {
    await startThreatResearch('LSASS dumping', 'Microsoft Sentinel', 'sentinel-1');
    expect(mocks.invoke.mock.calls[0][1].body).toStrictEqual({
      input_text: 'LSASS dumping', siem_platform: 'Microsoft Sentinel', siem_integration_id: 'sentinel-1',
    });
  });

  it('throws what the server said', async () => {
    mocks.invoke.mockResolvedValue(refusedWith('Unsupported siem_platform "QRadar".', 400));
    await expect(startThreatResearch('LSASS dumping', 'QRadar')).rejects.toThrow('Unsupported siem_platform "QRadar".');
  });

  it('sends only what was chosen', async () => {
    await startThreatResearch('LSASS dumping');
    expect(mocks.invoke.mock.calls[0][1].body).toStrictEqual({ input_text: 'LSASS dumping' });
  });
});
