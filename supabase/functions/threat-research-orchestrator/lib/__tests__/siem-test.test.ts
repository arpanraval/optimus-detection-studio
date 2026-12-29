// supabase/functions/threat-research-orchestrator/lib/__tests__/siem-test.test.ts
//
// The rules of a SIEM test, without a SIEM or a database: which connection is used, how a result is stored, and when
// a corrected query may replace the original.

import { afterEach, describe, it, expect, vi } from 'vitest';
import type { SiemQueryTest } from '../../../_shared/siem-query-test.ts';
import { pickConnection, runSiemTest, shouldTest, type QueryFixer, type SiemTestDeps } from '../siem-test.ts';
import type { GeneratedDetection, SiemTestResult } from '../types.ts';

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
const timedOut = () =>
  tested({ status: 'not_tested', reason: 'timeout', hitCount: null, errorMessage: 'Too slow' });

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
    ['a detection the user discarded', { archived: true }],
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
  const status = 'connected';
  const old = { id: 'old', status, is_default: null, updated_at: '2026-01-01T00:00:00Z' };
  const recent = { id: 'recent', status, is_default: false, updated_at: '2026-12-01T00:00:00Z' };
  const undated = { id: 'undated', status, is_default: false, updated_at: null };
  const preferred = { id: 'preferred', status, is_default: true, updated_at: '2026-02-01T00:00:00Z' };
  const offline = { id: 'offline', status: 'error', is_default: true, updated_at: '2026-12-02T00:00:00Z' };

  it('uses the chosen connection', () => {
    expect(pickConnection([old, recent, preferred], 'old')).toBe(old);
  });

  it('never replaces the chosen connection by another one', () => {
    expect(pickConnection([preferred, offline], 'offline')).toBe(offline);
  });

  it('picks as without a choice when the chosen connection is gone', () => {
    expect(pickConnection([old, recent, preferred], 'gone')).toBe(preferred);
    expect(pickConnection([old, recent], 'gone')).toBe(recent);
    expect(pickConnection([offline], 'gone')).toBeNull();
  });

  it('uses the default connection when none was chosen, then the one updated last', () => {
    expect(pickConnection([old, recent, offline, preferred], null)).toBe(preferred);
    expect(pickConnection([undated, old, offline, recent], null)).toBe(recent);
    expect(pickConnection([offline], null)).toBeNull();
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

  it('names a connection that is known but offline, and still saves no run', async () => {
    const deps = fakeDeps([], {
      findConnection: async () => ({
        reason: 'no_connection', guidance: 'Reconnect it.', connection: { id: 'int-1', name: 'Prod tenant' },
      }),
    });
    const { siem_test } = await runSiemTest(detection(), DEFENDER, deps);
    expect(siem_test).toMatchObject({
      status: 'not_tested', reason: 'no_connection', guidance: 'Reconnect it.', integration_id: 'int-1',
      integration_name: 'Prod tenant', preflight_run_id: null,
    });
    expect(siem_test).not.toHaveProperty('skipped');
    expect(deps.test).not.toHaveBeenCalled();
    expect(deps.saveRun).not.toHaveBeenCalled();
  });
});

describe('runSiemTest: a connection that did not answer earlier tests', () => {
  const earlier = (overrides: Partial<SiemTestResult> = {}): SiemTestResult => ({
    status: 'not_tested', reason: 'unreachable', siem: DEFENDER, integration_id: 'int-1',
    integration_name: 'Prod tenant', window_days: 30, hit_count: null, count_is_minimum: false, error_message: null,
    guidance: null, warnings: [], preflight_run_id: null, tested_at: '2026-12-26T10:00:00Z', fix: null, ...overrides,
  });
  const SILENT = 'Prod tenant did not answer earlier tests in this research, so this one was skipped. ' +
    'Test it again when the connection works.';
  const run = async (earlierResults?: SiemTestResult[]) => {
    const deps = fakeDeps([tested()], { earlierResults });
    return { deps, ...await runSiemTest(detection(), DEFENDER, deps) };
  };

  it.each([
    ['unreachable', SILENT],
    ['timeout', SILENT],
    ['access_denied', SILENT.replace('did not answer', 'refused')],
  ] as const)('skips the test after two results with %s', async (reason, guidance) => {
    const { deps, siem_test, ...rest } = await run([earlier({ reason }), earlier({ reason })]);
    expect(siem_test).toMatchObject({
      status: 'not_tested', reason, siem: DEFENDER, guidance, preflight_run_id: null, hit_count: null, fix: null,
      skipped: true, integration_id: 'int-1', integration_name: 'Prod tenant',
    });
    expect(rest).toEqual({});
    expect(deps.test).not.toHaveBeenCalled();
    expect(deps.saveRun).not.toHaveBeenCalled();
  });

  it('gives the reason of the latest result', async () => {
    const { siem_test } = await run([
      earlier({ reason: 'access_denied', tested_at: '2026-12-26T11:00:00Z' }), earlier({ reason: 'timeout' }),
    ]);
    expect(siem_test).toMatchObject({ reason: 'access_denied', guidance: SILENT.replace('did not answer', 'refused') });
  });

  it('does not count a skipped test as an attempt', async () => {
    const skipped = (await run([earlier(), earlier()])).siem_test;
    expect((await run([earlier(), skipped])).siem_test.status).toBe('passed');
  });

  it.each<[string, SiemTestResult[] | undefined]>([
    ['no results are given', undefined],
    ['only one failed', [earlier()]],
    ['one of them came from another connection', [earlier(), earlier({ integration_id: 'int-2' })]],
    ['the others failed before anything was sent',
      [earlier(), earlier({ reason: 'no_connection' }), earlier({ reason: 'unsupported_siem' })]],
    ...(['passed', 'query_error', 'missing_data'] as const).map((status): [string, SiemTestResult[]] =>
      [`one is ${status}`, [earlier(), earlier(), earlier({ status, reason: null })]]),
  ])('runs the test when %s', async (_name, earlierResults) => {
    expect((await run(earlierResults)).siem_test.status).toBe('passed');
  });

  it('still skips when only another connection works', async () => {
    const other = earlier({ status: 'passed', reason: null, integration_id: 'int-2' });
    expect((await run([earlier(), earlier(), other])).siem_test.status).toBe('not_tested');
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

  const NOTE = '[schema] 1 unknown column(s) on DeviceProcessEvents: FileNam. Verify the column exists; and so on.';
  const notes = `[schema] table 'T' not found in Defender XDR schema.\n${NOTE}\nNeeds command lines.`;

  it('drops the note about the unknown column, and only that one, once the fixed query runs', async () => {
    const deps = fakeDeps([rejected(), tested()], { fix: fixer() });
    const outcome = await runSiemTest(detection({ feasibility_notes: notes }), DEFENDER, deps);
    expect(outcome.feasibility_notes)
      .toBe("[schema] table 'T' not found in Defender XDR schema.\nNeeds command lines.");
  });

  it.each([
    ['the fixed query is rejected too', [rejected(), rejected()], notes],
    ['the first query runs', [tested()], notes],
    ['there is no such note', [rejected(), tested()], 'Needs an unknown column.'],
    ['there are no notes', [rejected(), tested()], undefined],
  ])('leaves the notes alone when %s', async (_name, results, feasibility_notes) => {
    const subject = detection({ feasibility_notes: feasibility_notes as string });
    expect(await runSiemTest(subject, DEFENDER, fakeDeps(results, { fix: fixer() })))
      .not.toHaveProperty('feasibility_notes');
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
    ['could not be tested', unreachable(), 'A corrected query was written, but it could not be checked.'],
    ['took too long', timedOut(), 'A corrected query was written, but it took too long to run.'],
    ['needs data that is missing', missing('EmailEvents'),
      'The corrected query needs data that was not found: Table not found'],
  ])('keeps the original when the fixed query %s', async (_name, second, note) => {
    const outcome = await runSiemTest(detection(), DEFENDER, fakeDeps([rejected(), second], { fix: fixer() }));
    expect(outcome).not.toHaveProperty('query');
    expect(outcome.active_version).toBe(1);
    expect(outcome.siem_test).toMatchObject({
      status: 'query_error', error_message: FIRST_ERROR, fix: { outcome: 'unavailable', first_error: FIRST_ERROR },
    });
    expect(outcome.siem_test.fix!.note).toBe(note);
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

  const failed = failedFix([FIRST_ERROR]);

  it('continues from the latest fix, with the error that is left', async () => {
    const deps = fakeDeps([rejected('New error'), rejected('Left over'), tested()], { fix: fixer() });
    const outcome = await runSiemTest(failed, DEFENDER, deps);
    expect(deps.fix).toHaveBeenCalledExactlyOnceWith({
      query: 'broken attempt', language: 'KQL', product: DEFENDER, error: 'Left over', original: ORIGINAL,
    });
    expect(deps.test.mock.calls.map(call => call[0])).toEqual([ORIGINAL, 'broken attempt', FIXED]);
    expect(outcome).toMatchObject({
      query: FIXED, active_version: 3,
      siem_test: { status: 'passed', fix: { outcome: 'fixed', first_error: 'New error' } },
    });
    expect(outcome.candidate_versions).toMatchObject([
      { version: 1, validation: { problems: ['New error'] } },
      { version: 2, query: 'broken attempt', validation: { problems: ['Left over'] } },
      { version: 3, query: FIXED, source: 'siem_fix', validation: { problems: [] } },
    ]);
  });

  it('keeps the original active and every attempt when the next fix is rejected too', async () => {
    const deps = fakeDeps([rejected(), rejected('Left over'), rejected('A third error')], { fix: fixer() });
    const outcome = await runSiemTest(failed, DEFENDER, deps);
    expect(outcome).not.toHaveProperty('query');
    expect(outcome).toMatchObject({
      active_version: 1, siem_test: { error_message: FIRST_ERROR, fix: { outcome: 'still_failing' } },
    });
    expect(outcome.candidate_versions!.map(version => version.validation!.problems))
      .toEqual([[FIRST_ERROR], ['Left over'], ['A third error']]);
  });

  it('asks no AI when the latest fix runs by now', async () => {
    const deps = fakeDeps([rejected(), tested()], { fix: fixer() });
    expect(await runSiemTest(failed, DEFENDER, deps)).toMatchObject({
      query: 'broken attempt', active_version: 2, siem_test: { status: 'passed', fix: { outcome: 'fixed' } },
    });
    expect(deps.fix).not.toHaveBeenCalled();
  });

  it('lets the AI correct the latest fix when it needs data that is missing', async () => {
    const deps = fakeDeps([rejected(), missing('EmailEvents'), rejected('A third error')], { fix: fixer() });
    const outcome = await runSiemTest(failed, DEFENDER, deps);
    expect(deps.fix).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ query: 'broken attempt', error: 'Table not found' }),
    );
    // The SIEM got past the error of version 2, so it is gone.
    expect(outcome.candidate_versions!.map(version => version.validation!.problems))
      .toEqual([[FIRST_ERROR], [], ['A third error']]);
  });

  it('marks the active version as rejected when nothing could be corrected', async () => {
    const [first] = failedFix([]).candidate_versions!;
    const deps = fakeDeps([rejected()], { fix: async () => ({ kind: 'cannot_fix', reason: 'Unknown column' }) });
    const outcome = await runSiemTest(detection({ candidate_versions: [first], active_version: 1 }), DEFENDER, deps);
    expect(outcome.candidate_versions).toMatchObject([{ version: 1, validation: { problems: [FIRST_ERROR] } }]);
  });

  it.each([
    ['no answer', unreachable()], ['a timeout', timedOut()],
  ])('asks no AI and keeps the known error when the latest fix ends in %s', async (_name, again) => {
    const deps = fakeDeps([rejected(), again], { fix: fixer() });
    const outcome = await runSiemTest(failed, DEFENDER, deps);
    expect(outcome).toMatchObject({ active_version: 1, siem_test: { fix: { outcome: 'unavailable' } } });
    expect(outcome.candidate_versions![1].validation).toEqual({ checked: true, problems: ['Another error'] });
    expect(deps.fix).not.toHaveBeenCalled();
  });

  it('stores the error that is left when the AI cannot fix it', async () => {
    const deps = fakeDeps([rejected(), rejected('Left over')], {
      fix: async () => ({ kind: 'cannot_fix', reason: 'Unknown column' }),
    });
    const outcome = await runSiemTest(failed, DEFENDER, deps);
    expect(outcome.siem_test.fix).toEqual({ outcome: 'cannot_fix', note: 'Unknown column', first_error: FIRST_ERROR });
    expect(outcome).not.toHaveProperty('query');
    expect(outcome.candidate_versions).toHaveLength(2);
    expect(outcome.candidate_versions![1].validation).toEqual({ checked: true, problems: ['Left over'] });
  });

  it.each([['the latest fix', 'latest'], ['an older fix', 'broken attempt'], ['the original', ORIGINAL]])(
    'does not test %s once more when the AI repeats it', async (_name, answer) => {
      const [first, second] = failed.candidate_versions!;
      const deps = fakeDeps([rejected(), rejected()], { fix: fixer(answer) });
      const outcome = await runSiemTest(detection({
        active_version: 1, candidate_versions: [first, second, { ...second, version: 3, query: 'latest' }],
      }), DEFENDER, deps);
      expect(outcome.siem_test.fix).toMatchObject({ outcome: 'unavailable', note: 'No corrected query was found.' });
      expect(outcome.candidate_versions).toHaveLength(3);
      expect(deps.test).toHaveBeenCalledTimes(2);
    });

  it('starts from the active query when the failed fix is older than it', async () => {
    const [first, second] = failed.candidate_versions!;
    const active = { ...second, version: 3, query: 'the active one' };
    const subject = detection({
      query: active.query, active_version: 3, candidate_versions: [first, second, active],
    });
    const deps = fakeDeps([rejected(), tested()], { fix: fixer() });
    expect((await runSiemTest(subject, DEFENDER, deps)).active_version).toBe(4);
    expect(deps.fix).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ query: 'the active one' }));
    expect(deps.test.mock.calls.map(call => call[0])).toEqual(['the active one', FIXED]);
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
