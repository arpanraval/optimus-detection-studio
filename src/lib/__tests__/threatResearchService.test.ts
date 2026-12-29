import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({
  from: vi.fn(), rpc: vi.fn(), insert: vi.fn(), invoke: vi.fn(), insertRun: vi.fn(), run: vi.fn(),
  tree: vi.fn(),
}));
vi.mock('../supabaseClient', () => ({
  supabase: { from: mocks.from, rpc: mocks.rpc, functions: { invoke: mocks.invoke } },
}));
import {
  resumeFailedSession, saveDetectionFromLeaf, startThreatResearch, testDetectionsInSiem,
} from '../threatResearchService';
import type { GeneratedDetection, SiemTestResult, ThreatResearchSession } from '../../types/threatResearch';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.insert.mockReturnValue({
    select: () => ({ single: async () => ({ data: { id: 'lib-1' }, error: null }) }),
  });
  mocks.from.mockImplementation((table: string) => {
    if (table === 'detection_preflight_runs') {
      return {
        select: () => ({ eq: (_column: string, id: string) => ({ maybeSingle: () => mocks.run(id) }) }),
        insert: mocks.insertRun,
      };
    }
    if (table === 'threat_research_sessions') {
      return {
        select: (columns: string) => ({
          eq: (_column: string, id: string) => ({ maybeSingle: () => mocks.tree(columns, id) }),
        }),
      };
    }
    return { insert: mocks.insert };
  });
  mocks.tree.mockResolvedValue(treeWith(detection.query));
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

const treeWith = (query: string) => ({
  data: { tree: { behaviours: [{ id: 'b1', opportunities: [{ id: 'o1', detection: { ...detection, query } }] }] } },
  error: null,
});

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

describe('a save during an automatic fix', () => {
  const patches = () => mocks.rpc.mock.calls.map(([, args]) => args.p_patch);
  const SAVED = { saved_detection_id: 'lib-1', library_outdated: false };

  it('marks the library entry as outdated when the query changed meanwhile', async () => {
    mocks.tree.mockImplementation(async () => {
      expect(patches()).toEqual([SAVED]); // read after the save, or a later fix is missed
      return treeWith('fixed query');
    });
    await expect(saveDetectionFromLeaf(session, 'b1', 'o1', detection))
      .resolves.toEqual({ detection_id: 'lib-1', tree_patched: true });
    expect(mocks.tree).toHaveBeenCalledExactlyOnceWith('tree', 'session-1');
    expect(patches()).toEqual([SAVED, { library_outdated: true }]);
    expect(mocks.rpc).toHaveBeenLastCalledWith('tr_patch_detection', {
      p_session_id: 'session-1', p_behaviour_id: 'b1', p_opportunity_id: 'o1', p_detection_id: 'det-1',
      p_patch: { library_outdated: true },
    });
  });

  it('changes nothing more when the query is still the same', async () => {
    await saveDetectionFromLeaf(session, 'b1', 'o1', detection);
    expect(patches()).toEqual([SAVED]);
  });

  it('respects an older version that was chosen on purpose', async () => {
    mocks.tree.mockResolvedValue(treeWith('v2 query'));
    await saveDetectionFromLeaf(session, 'b1', 'o1', { ...detection, query: 'v1 query' }, 'v2 query');
    expect(patches()).toEqual([SAVED]);
  });

  it.each([
    ['the session cannot be read', () => mocks.tree.mockResolvedValue({ data: null, error: { message: 'offline' } })],
    ['the network drops', () => mocks.tree.mockRejectedValue(new Error('offline'))],
    ['the second change fails', () => {
      mocks.tree.mockResolvedValue(treeWith('fixed query'));
      mocks.rpc.mockResolvedValueOnce({ data: true, error: null })
        .mockResolvedValueOnce({ data: null, error: { message: 'offline' } });
    }],
  ])('never fails the save: %s', async (_name, breakIt) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    breakIt();
    await expect(saveDetectionFromLeaf(session, 'b1', 'o1', detection))
      .resolves.toEqual({ detection_id: 'lib-1', tree_patched: true });
    expect(warn).toHaveBeenCalledWith(expect.any(String), 'offline');
    warn.mockRestore();
  });

  it('says so when the detection to mark is not found, which is no error for the database', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mocks.tree.mockResolvedValue(treeWith('fixed query'));
    mocks.rpc.mockResolvedValueOnce({ data: true, error: null }).mockResolvedValueOnce({ data: false, error: null });
    await expect(saveDetectionFromLeaf(session, 'b1', 'o1', detection))
      .resolves.toEqual({ detection_id: 'lib-1', tree_patched: true });
    expect(warn).toHaveBeenCalledWith(expect.any(String), 'the detection was not found');
    warn.mockRestore();
  });

  it('changes nothing more when the detection is gone', async () => {
    mocks.tree.mockResolvedValue({ data: { tree: { behaviours: [] } }, error: null });
    await saveDetectionFromLeaf(session, 'b1', 'o1', detection);
    expect(patches()).toEqual([SAVED]);
  });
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

describe('testDetectionsInSiem', () => {
  const ids = (count: number) => Array.from({ length: count }, (_, i) => `b1/o${i + 1}`);
  const queued = (list: string[]) => ({ data: { ok: true, queued: list }, error: null });

  it('asks the server to test the detections and returns the queued ones', async () => {
    mocks.invoke.mockResolvedValue(queued(['b1/o1']));
    await expect(testDetectionsInSiem('session-1', ['b1/o1', 'b1/o2'])).resolves.toEqual(['b1/o1']);
    expect(mocks.invoke).toHaveBeenCalledExactlyOnceWith('threat-research-orchestrator?action=test_leaves', {
      body: { session_id: 'session-1', behaviour_ids: ['b1/o1', 'b1/o2'] },
    });
  });

  it('sends at most 50 ids at a time, one request after another', async () => {
    let open = 0;
    mocks.invoke.mockImplementation(async (_name, { body }) => {
      expect(++open).toBe(1);
      await Promise.resolve();
      open--;
      return queued(body.behaviour_ids);
    });
    await expect(testDetectionsInSiem('session-1', ids(60))).resolves.toEqual(ids(60));
    expect(mocks.invoke.mock.calls.map(([, { body }]) => body.behaviour_ids.length)).toEqual([50, 10]);
  });

  it('throws what the server said', async () => {
    mocks.invoke.mockResolvedValue(refusedWith('Already being tested.', 409));
    await expect(testDetectionsInSiem('session-1', ids(60))).rejects.toThrow('Already being tested.');
    expect(mocks.invoke).toHaveBeenCalledTimes(1);
  });

  it('returns what was queued when a later request fails', async () => {
    mocks.invoke.mockResolvedValueOnce(queued(ids(50)))
      .mockResolvedValue(refusedWith('Too many query tests. Wait a few minutes and try again.', 429));
    await expect(testDetectionsInSiem('session-1', ids(120))).resolves.toEqual(ids(50));
    expect(mocks.invoke).toHaveBeenCalledTimes(2);
  });
});

it.each([
  [{ ok: true, retried: 2, planner_reset: 1 }, { retried: 2, planner_reset: 1 }],
  [{ ok: true }, { retried: 0, planner_reset: 0 }],
])('says what a resumed session does again (%#)', async (data, result) => {
  mocks.invoke.mockResolvedValue({ data, error: null });
  await expect(resumeFailedSession('session-1')).resolves.toEqual(result);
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
