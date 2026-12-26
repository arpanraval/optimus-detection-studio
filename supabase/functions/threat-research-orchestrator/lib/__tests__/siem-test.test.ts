// supabase/functions/threat-research-orchestrator/lib/__tests__/siem-test.test.ts
//
// The rules of a SIEM test, without a SIEM or a database: which connection is used, how a result is stored, and when
// a corrected query may replace the original.

import { afterEach, describe, it, expect, vi } from 'vitest';
import type { SiemQueryTest } from '../../../_shared/siem-query-test.ts';
import { pickConnection, runSiemTest, shouldTest, type QueryFixer, type SiemTestDeps } from '../siem-test.ts';
import type { GeneratedDetection } from '../types.ts';

const ORIGINAL = 'DeviceProcessEvents | where FileNam =~ "mshta.exe"';
const FIXED = 'DeviceProcessEvents | where FileName =~ "mshta.exe"';
const FIRST_ERROR = "Failed to resolve column named 'FileNam'";
const DEFENDER = 'Microsoft Defender XDR';

function detection(overrides: Partial<GeneratedDetection> = {}): GeneratedDetection {
  return {
    id: 'd_o1', name: 'Remote MSHTA', description: '', query_language: 'KQL', query: ORIGINAL,
    mitre_technique_ids: [], unverified_mitre_ids: [], tactic: 'execution', suggested_severity: 'High',
    suggested_detection_type: 'Detection', feasibility: 'covered', feasibility_notes: '', citations: [],
    covers_behaviour_ids: ['b1'], qa: null, qa_error: null, saved_detection_id: null, archived: false,
    siem_test: null, candidate_versions: [], active_version: null,
    ...overrides,
  };
}

function tested(overrides: Partial<SiemQueryTest> = {}): SiemQueryTest {
  return {
    status: 'passed', reason: null, hitCount: 4, countIsMinimum: false, errorMessage: null, errorGuidance: null,
    warnings: [], missingName: null,
    run: {
      status: 'success', validationPassed: true, windowApplied: true, schemaWarnings: [],
      sample: [{ DeviceName: 'secret-host' }], breakdown: null, durationMs: 12,
    },
    ...overrides,
  };
}
const rejected = (errorMessage = FIRST_ERROR) =>
  tested({ status: 'query_error', hitCount: null, errorMessage, errorGuidance: 'Fix the query.' });
const missing = (missingName: string | null) => tested({
  status: 'missing_data', hitCount: null, errorMessage: 'Table not found', errorGuidance: 'Check the data.',
  missingName,
});
const unreachable = () =>
  tested({ status: 'not_tested', reason: 'unreachable', hitCount: null, errorMessage: 'Could not reach it' });

function fakeDeps(results: SiemQueryTest[], overrides: Partial<SiemTestDeps> = {}) {
  const queue = [...results];
  return {
    findConnection: vi.fn<SiemTestDeps['findConnection']>(async () => ({
      integration: { id: 'int-1', name: 'Prod tenant', provider: 'defender_xdr' as const, config: {} },
      credentials: { clientSecret: 'hunter2' },
    })),
    test: vi.fn<SiemTestDeps['test']>(async () => queue.shift()!),
    isKnownDefenderTable: vi.fn<SiemTestDeps['isKnownDefenderTable']>(async () => true),
    saveRun: vi.fn<SiemTestDeps['saveRun']>(async query => `run for ${query}`),
    ...overrides,
  };
}
const fixer = (query = FIXED) => vi.fn<QueryFixer>(async () => ({ kind: 'fixed', query }));

afterEach(() => vi.restoreAllMocks());

describe('shouldTest', () => {
  it.each([
    ['an empty query', { query: '' }],
    ['a blank query', { query: '  \n' }],
    ['a detection that could not be written', { qa_error: 'engineer_failed' }],
    ['a rule reused from the library', { reused_from_library: true, saved_detection_id: 'lib-1' }],
  ])('is false for %s', (_name, overrides) => {
    expect(shouldTest(detection(overrides))).toBe(false);
  });

  it('is true for a new query, and stays true after the user saved it', () => {
    expect(shouldTest(detection())).toBe(true);
    expect(shouldTest(detection({ saved_detection_id: 'lib-1' }))).toBe(true);
    expect(shouldTest(detection({ qa_error: 'iteration_cap' }))).toBe(true);
  });
});

describe('pickConnection', () => {
  const old = { id: 'old', is_default: null, updated_at: '2026-01-01T00:00:00Z' };
  const recent = { id: 'recent', is_default: false, updated_at: '2026-12-01T00:00:00Z' };
  const undated = { id: 'undated', is_default: false, updated_at: null };
  const preferred = { id: 'preferred', is_default: true, updated_at: '2026-02-01T00:00:00Z' };

  it('uses the chosen connection', () => {
    expect(pickConnection([old, recent, preferred], 'old')).toBe(old);
  });

  it('falls back to the default one when the chosen one is gone', () => {
    expect(pickConnection([old, recent, preferred], 'deleted')).toBe(preferred);
    expect(pickConnection([old, recent, preferred], null)).toBe(preferred);
  });

  it('then uses the most recently updated one', () => {
    expect(pickConnection([undated, old, recent], null)).toBe(recent);
  });

  it('returns null when there is none', () => {
    expect(pickConnection([], 'old')).toBeNull();
  });
});

describe('runSiemTest: the stored result', () => {
  it('stores a pass', async () => {
    const deps = fakeDeps([tested({ countIsMinimum: true, warnings: ['Column X is empty'] })]);
    const outcome = await runSiemTest(detection(), DEFENDER, deps);
    expect(outcome).toEqual({
      siem_test: {
        status: 'passed', reason: null, siem: DEFENDER, integration_id: 'int-1', integration_name: 'Prod tenant',
        window_days: 30, hit_count: 4, count_is_minimum: true, error_message: null, guidance: null,
        warnings: ['Column X is empty'], preflight_run_id: `run for ${ORIGINAL}`, tested_at: expect.any(String),
        fix: null,
      },
    });
    expect(Number.isNaN(Date.parse(outcome.siem_test.tested_at))).toBe(false);
    expect(deps.isKnownDefenderTable).not.toHaveBeenCalled();
  });

  it.each([
    ['rejected', rejected(), {
      status: 'query_error', reason: null, error_message: FIRST_ERROR, guidance: 'Fix the query.',
    }],
    ['missing', missing('EmailEvents'), { status: 'missing_data', reason: null, error_message: 'Table not found' }],
    ['not tested', unreachable(), { status: 'not_tested', reason: 'unreachable', error_message: 'Could not reach it' }],
  ])('stores a %s result', async (_name, result, expected) => {
    const { siem_test, ...rest } = await runSiemTest(detection(), DEFENDER, fakeDeps([result]));
    expect(siem_test).toMatchObject({ ...expected, hit_count: null, fix: null, integration_id: 'int-1' });
    expect(rest).toEqual({}); // without a fix, nothing but the result changes
  });

  it('never stores sample events or credentials', async () => {
    const outcome = await runSiemTest(detection(), DEFENDER, fakeDeps([rejected(), tested()], { fix: fixer() }));
    expect(outcome.siem_test).not.toHaveProperty('sample');
    expect(JSON.stringify(outcome)).not.toMatch(/secret-host|hunter2/);
  });

  it('says why no connection can be used, and runs nothing', async () => {
    const deps = fakeDeps([], {
      findConnection: async () => ({ reason: 'no_connection', guidance: 'Connect it first.' }), fix: fixer(),
    });
    const outcome = await runSiemTest(detection(), DEFENDER, deps);
    expect(outcome.siem_test).toMatchObject({
      status: 'not_tested', reason: 'no_connection', guidance: 'Connect it first.', siem: DEFENDER,
      integration_id: null, integration_name: null, preflight_run_id: null, window_days: 30,
    });
    expect(deps.test).not.toHaveBeenCalled();
    expect(deps.saveRun).not.toHaveBeenCalled();
    expect(deps.fix).not.toHaveBeenCalled();
  });
});

describe('runSiemTest: a missing table', () => {
  it('blames the query when Defender has no such table', async () => {
    const deps = fakeDeps([missing('ProcessEvents')], { isKnownDefenderTable: vi.fn(async () => false) });
    const { siem_test } = await runSiemTest(detection(), DEFENDER, deps);
    expect(deps.isKnownDefenderTable).toHaveBeenCalledWith('ProcessEvents');
    expect(siem_test).toMatchObject({ status: 'query_error', error_message: 'Table not found' });
    expect(siem_test.guidance).toContain('ProcessEvents');
  });

  it('keeps missing_data for a Defender table that exists', async () => {
    const { siem_test } = await runSiemTest(detection(), DEFENDER, fakeDeps([missing('EmailEvents')]));
    expect(siem_test.status).toBe('missing_data');
  });

  it('keeps missing_data when the SIEM did not name the table', async () => {
    const deps = fakeDeps([missing(null)], { isKnownDefenderTable: vi.fn(async () => false) });
    expect((await runSiemTest(detection(), DEFENDER, deps)).siem_test.status).toBe('missing_data');
  });

  it.each(['sentinel', 'elastic', 'crowdstrike'] as const)('never asks for %s', async provider => {
    const deps = fakeDeps([missing('Whatever')], {
      findConnection: async () => ({ integration: { id: 'int-1', name: 'x', provider, config: {} }, credentials: {} }),
      isKnownDefenderTable: vi.fn(async () => false),
    });
    expect((await runSiemTest(detection(), 'Some SIEM', deps)).siem_test.status).toBe('missing_data');
    expect(deps.isKnownDefenderTable).not.toHaveBeenCalled();
  });
});

describe('runSiemTest: fixing a rejected query', () => {
  const PROBLEM = { checked: true, problems: [FIRST_ERROR] };

  it('makes the fixed query active once it runs', async () => {
    const fix = fixer();
    const deps = fakeDeps([rejected(), tested({ hitCount: 7 })], { fix });
    const outcome = await runSiemTest(detection(), DEFENDER, deps);

    expect(fix).toHaveBeenCalledExactlyOnceWith({
      query: ORIGINAL, language: 'KQL', product: DEFENDER, error: FIRST_ERROR,
    });
    expect(deps.test.mock.calls.map(call => call[0])).toEqual([ORIGINAL, FIXED]);
    expect(outcome.query).toBe(FIXED);
    expect(outcome.active_version).toBe(2);
    expect(outcome.siem_test).toMatchObject({
      status: 'passed', hit_count: 7, preflight_run_id: `run for ${FIXED}`,
      fix: { outcome: 'fixed', note: null, first_error: FIRST_ERROR },
    });
    expect(outcome.candidate_versions).toMatchObject([
      { version: 1, source: 'generated', query: ORIGINAL, validation: PROBLEM },
      { version: 2, source: 'siem_fix', query: FIXED, validation: { checked: true, problems: [] } },
    ]);
    expect(outcome.candidate_versions).toHaveLength(2);
  });

  it('keeps the original when the fixed query is rejected too', async () => {
    const deps = fakeDeps([rejected(), rejected('Another error')], { fix: fixer() });
    const outcome = await runSiemTest(detection(), DEFENDER, deps);
    expect(outcome).not.toHaveProperty('query');
    expect(outcome.active_version).toBe(1);
    expect(outcome.siem_test).toMatchObject({
      status: 'query_error', error_message: FIRST_ERROR, preflight_run_id: `run for ${ORIGINAL}`,
      fix: { outcome: 'still_failing', first_error: FIRST_ERROR },
    });
    expect(outcome.candidate_versions).toMatchObject([
      { version: 1, validation: PROBLEM },
      { version: 2, query: FIXED, validation: { checked: true, problems: ['Another error'] } },
    ]);
    expect(deps.fix).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['could not be tested', unreachable()],
    ['needs data that is missing', missing('EmailEvents')],
  ])('keeps the original when the fixed query %s', async (_name, second) => {
    const outcome = await runSiemTest(detection(), DEFENDER, fakeDeps([rejected(), second], { fix: fixer() }));
    expect(outcome).not.toHaveProperty('query');
    expect(outcome.active_version).toBe(1);
    expect(outcome.siem_test).toMatchObject({
      status: 'query_error', error_message: FIRST_ERROR, fix: { outcome: 'unavailable', first_error: FIRST_ERROR },
    });
    expect(outcome.siem_test.fix!.note).toMatch(/could not be checked/);
    expect(outcome.candidate_versions).toMatchObject([
      { version: 1, validation: PROBLEM }, { version: 2, validation: { checked: false, problems: [] } },
    ]);
  });

  it('keeps the original result when the retest itself breaks', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const deps = fakeDeps([], { fix: fixer() });
    deps.test.mockResolvedValueOnce(rejected()).mockRejectedValueOnce(new Error('boom'));
    const { siem_test } = await runSiemTest(detection(), DEFENDER, deps);
    expect(siem_test).toMatchObject({ status: 'query_error', fix: { outcome: 'unavailable' } });
  });

  it('keeps the reason when the query cannot be fixed', async () => {
    const deps = fakeDeps([rejected()], { fix: async () => ({ kind: 'cannot_fix', reason: 'Unknown column' }) });
    const { siem_test, ...rest } = await runSiemTest(detection(), DEFENDER, deps);
    expect(siem_test.fix).toEqual({ outcome: 'cannot_fix', note: 'Unknown column', first_error: FIRST_ERROR });
    expect(rest).toEqual({});
    expect(deps.test).toHaveBeenCalledTimes(1);
  });

  it.each<[string, QueryFixer]>([
    ['is not available', async () => ({ kind: 'unavailable', reason: 'No budget left' })],
    ['throws', async () => { throw new Error('boom'); }],
    ['returns the same query', async () => ({ kind: 'fixed', query: `${ORIGINAL}\n` })],
    ['returns nothing', async () => ({ kind: 'fixed', query: ' ' })],
  ])('reports unavailable when the fixer %s', async (_name, fix) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const deps = fakeDeps([rejected()], { fix });
    const { siem_test, ...rest } = await runSiemTest(detection(), DEFENDER, deps);
    expect(siem_test).toMatchObject({
      status: 'query_error', fix: { outcome: 'unavailable', first_error: FIRST_ERROR },
    });
    expect(siem_test.fix!.note).toBeTruthy();
    expect(rest).toEqual({});
    expect(deps.test).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['passed', tested()], ['missing_data', missing('EmailEvents')], ['not_tested', unreachable()],
  ])('never fixes a query that is %s', async (_name, result) => {
    const deps = fakeDeps([result], { fix: fixer() });
    expect((await runSiemTest(detection(), DEFENDER, deps)).siem_test.fix).toBeNull();
    expect(deps.fix).not.toHaveBeenCalled();
  });
});

describe('runSiemTest: testing again', () => {
  const failedFix = (activeProblems: string[]) => detection({
    active_version: 1,
    candidate_versions: [
      {
        version: 1, query: ORIGINAL, source: 'generated', created_at: '2026-12-26T00:00:00Z',
        validation: { checked: true, problems: activeProblems },
      },
      {
        version: 2, query: 'broken attempt', source: 'siem_fix', created_at: '2026-12-26T00:00:00Z',
        validation: { checked: true, problems: ['Another error'] },
      },
    ],
  });

  it('adds the next fix after the earlier attempts', async () => {
    const deps = fakeDeps([rejected('New error'), tested()], { fix: fixer() });
    const outcome = await runSiemTest(failedFix([FIRST_ERROR]), DEFENDER, deps);
    expect(outcome.active_version).toBe(3);
    expect(outcome.candidate_versions).toMatchObject([
      { version: 1, validation: { problems: ['New error'] } },
      { version: 2, query: 'broken attempt', validation: { problems: ['Another error'] } },
      { version: 3, query: FIXED, source: 'siem_fix' },
    ]);
  });

  it('reuses a version when the fixer repeats an earlier attempt', async () => {
    const deps = fakeDeps([rejected(), tested()], { fix: fixer('broken attempt') });
    const outcome = await runSiemTest(failedFix([FIRST_ERROR]), DEFENDER, deps);
    expect(outcome.candidate_versions).toHaveLength(2);
    expect(outcome).toMatchObject({ query: 'broken attempt', active_version: 2 });
    expect(outcome.candidate_versions![1].validation).toEqual({ checked: true, problems: [] });
  });

  it('clears the old error of a version that runs now', async () => {
    const outcome = await runSiemTest(failedFix([FIRST_ERROR]), DEFENDER, fakeDeps([tested()]));
    expect(outcome.candidate_versions![0].validation).toEqual({ checked: true, problems: [] });
    expect(outcome.candidate_versions![1].validation).toEqual({ checked: true, problems: ['Another error'] });
    expect(outcome).not.toHaveProperty('query');
    expect(outcome).not.toHaveProperty('active_version');
  });
});

describe('runSiemTest: when something breaks', () => {
  it.each<[string, SiemTestDeps['saveRun']]>([
    ['fails', async () => null], ['throws', async () => { throw new Error('insert failed'); }],
  ])('still gives the full result when saving the run %s', async (_name, saveRun) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { siem_test } = await runSiemTest(detection(), DEFENDER, fakeDeps([tested()], { saveRun }));
    expect(siem_test).toMatchObject({ status: 'passed', hit_count: 4, preflight_run_id: null });
  });

  it.each(['no_connection', 'unsupported_siem'] as const)('saves no run when nothing was sent (%s)', async reason => {
    const deps = fakeDeps([tested({ status: 'not_tested', reason, hitCount: null })]);
    const { siem_test } = await runSiemTest(detection(), DEFENDER, deps);
    expect(siem_test).toMatchObject({ status: 'not_tested', reason, preflight_run_id: null });
    expect(deps.saveRun).not.toHaveBeenCalled();
  });

  it.each(['findConnection', 'test', 'isKnownDefenderTable'] as const)(
    'gives not_tested when %s throws, and logs no details', async name => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      const deps = fakeDeps([missing('T')], { [name]: async () => { throw new Error('password=hunter2'); } });
      const { siem_test } = await runSiemTest(detection(), DEFENDER, deps);
      expect(siem_test).toMatchObject({ status: 'not_tested', reason: 'unreachable', fix: null });
      expect(JSON.stringify([siem_test, log.mock.calls])).not.toContain('hunter2');
    });
});
