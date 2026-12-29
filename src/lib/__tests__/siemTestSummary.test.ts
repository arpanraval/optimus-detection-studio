import { describe, expect, it } from 'vitest';
import type { LeafJobState } from '@/hooks/useThreatResearchJobs';
import type { Integration } from '@/types/integration';
import type { GeneratedDetection, SiemTestResult, ThreatResearchSession } from '@/types/threatResearch';
import {
  DEFENDER, connection, detection, rejected, session, siemTest,
} from '@/components/threat-research/__tests__/siemTestFixtures';
import {
  defaultConnection, isTestable, siemTestGroup, siemTestLabel, siemTestStep, summariseSiemTests,
} from '../siemTestSummary';

const LATER = '2026-12-26T12:00:00+00:00'; // the fixture test ran at 10:00
const untested = (reason: SiemTestResult['reason'], over: Partial<SiemTestResult> = {}) =>
  siemTest({ status: 'not_tested', reason, hit_count: null, ...over });
/** A `no_connection` result from before one was known. */
const nothingFound = untested('no_connection', { integration_id: null, integration_name: null });

const NOTHING = { link: null, canTest: true, nowConnected: null };
const CONNECT = {
  link: { label: `Connect ${DEFENDER}`, to: '/settings/integrations' }, canTest: false, nowConnected: null,
};
const RECONNECT = {
  link: { label: 'Reconnect Production', to: '/settings/integrations/integration-1' },
  canTest: false, nowConnected: null,
};
const CHECK = {
  link: { label: 'Check connection', to: '/settings/integrations/integration-1' }, canTest: true, nowConnected: null,
};
const WORKS = { link: null, canTest: true, nowConnected: 'Production' };
const OTHER_WORKS = { ...WORKS, nowConnected: 'Other' };
const other = (over: Partial<Integration> = {}) =>
  connection({ id: 'other', name: 'Other', is_default: true, ...over });

describe('siemTestStep', () => {
  it.each([
    ['no result yet', null, null, [], NOTHING],
    ['a pass', siemTest(), null, [], NOTHING],
    ['a rejection', rejected(), null, [], NOTHING],
    ['missing data', siemTest({ status: 'missing_data' }), null, [], NOTHING],
    ['timeout', untested('timeout'), null, [connection()], NOTHING],
    ['no permission', untested('no_permission'), null, [connection()], NOTHING],
    ['an untestable SIEM', untested('unsupported_siem', { integration_id: null }), null, [], { ...NOTHING, canTest: false }],
    ['a language the SIEM cannot run', untested('unsupported_siem'), null, [connection()], NOTHING],

    ['no connection at all', nothingFound, null, [], CONNECT],
    ['no connection for this SIEM', nothingFound, null, [connection({ provider: 'sentinel' })], CONNECT],
    ['only an offline connection that nobody chose', nothingFound, null, [connection({ status: 'error' })], CONNECT],
    ['a new connection', nothingFound, null, [connection()], WORKS],
    ['the chosen connection offline', nothingFound, 'integration-1', [connection({ status: 'error' })], RECONNECT],
    ['the chosen connection online', nothingFound, 'integration-1', [connection()], WORKS],
    ['the named connection offline', untested('no_connection'), null, [connection({ status: 'error' })], RECONNECT],
    ['sign-in details still missing', untested('no_connection'), null, [connection()], RECONNECT],
    ['the named connection checked since', untested('no_connection'), null,
      [connection({ last_tested_at: LATER })], WORKS],
    ['the named connection checked, but it failed', untested('no_connection'), null,
      [connection({ status: 'error', last_tested_at: LATER })], RECONNECT],
    ['another connection than the deleted one', untested('no_connection', { integration_id: 'deleted' }), null,
      [connection()], WORKS],
    ['the chosen one offline and another one online', nothingFound, 'integration-1',
      [connection({ status: 'error' }), other()], RECONNECT],

    // Which connection comes next is the choice of the server, see pickConnection in the orchestrator.
    ['sign-in details missing, but another one is the default', untested('no_connection'), null,
      [connection(), other()], OTHER_WORKS],
    ['sign-in details missing, and this one is the default', untested('no_connection'), null,
      [connection({ is_default: true }), other({ is_default: false })], RECONNECT],
    ['the named one offline and another one online', untested('no_connection'), null,
      [connection({ status: 'error' }), other({ is_default: false })], OTHER_WORKS],
    ['the named one was chosen, and another one is the default', untested('no_connection'), 'integration-1',
      [connection(), other()], RECONNECT],
    ['the chosen one gone and another one online', nothingFound, 'gone', [connection()], WORKS],
    ['the chosen one gone, which the result names', untested('no_connection', { integration_id: 'gone' }), 'gone',
      [connection()], WORKS],
    ['the chosen one gone and nothing online', nothingFound, 'gone', [connection({ status: 'error' })], CONNECT],
    ['a chosen one of another SIEM', nothingFound, 'other', [connection(), other({ provider: 'sentinel' })], WORKS],
  ] as [string, SiemTestResult | null, string | null, Integration[], object][])(
    'says what to do after: %s', (_name, test, chosenId, connections, step) => {
      expect(siemTestStep(test, chosenId, connections)).toEqual(step);
    },
  );

  describe.each(['unreachable', 'access_denied'] as const)('after %s', reason => {
    it.each([
      ['no newer check', {}, CHECK],
      ['an older check', { last_tested_at: '2026-12-26T09:00:00Z' }, CHECK],
      ['a newer check that failed', { status: 'error', last_tested_at: LATER }, CHECK],
      ['a newer check that worked', { last_tested_at: LATER }, WORKS],
    ] as [string, Partial<Integration>, object][])('looks at the connection: %s', (_name, over, step) => {
      expect(siemTestStep(untested(reason), null, [connection(over)])).toEqual(step);
    });

    it.each([
      ['unchanged', {}], ['checked since', { last_tested_at: LATER }], ['offline', { status: 'error' }],
    ] as [string, Partial<Integration>][])('names the default one instead when that is another: %s', (_name, over) => {
      expect(siemTestStep(untested(reason), null, [connection(over), other()])).toEqual(OTHER_WORKS);
      expect(siemTestStep(untested(reason), 'gone', [connection(over), other()])).toEqual(OTHER_WORKS);
      const { id } = connection();
      expect(siemTestStep(untested(reason), id, [connection(over), other()]))
        .toEqual(siemTestStep(untested(reason), null, [connection(over)]));
    });

    it('links to nothing without a known connection', () => {
      expect(siemTestStep(untested(reason, { integration_id: null }), null, [connection()])).toEqual(NOTHING);
      expect(siemTestStep(untested(reason), null, [])).toEqual(NOTHING);
    });
  });

  it.each([
    [null, true], [nothingFound, true], [untested('no_connection'), true], [untested('unreachable'), true],
    [untested('access_denied'), true], [untested('unsupported_siem'), true],
    [untested('unsupported_siem', { integration_id: null }), false],
  ])('says nothing about connections while they are unknown (%#)', (test, canTest) => {
    expect(siemTestStep(test, 'integration-1', null)).toEqual({ link: null, canTest, nowConnected: null });
  });
});

it('picks the default connection, else the one updated last', () => {
  const older = connection({ id: 'older' });
  const newer = connection({ id: 'newer', updated_at: '2026-12-20T00:00:00Z' });
  expect(defaultConnection([older, newer])?.id).toBe('newer');
  expect(defaultConnection([newer, { ...older, is_default: true }])?.id).toBe('older');
  expect(defaultConnection([{ ...older, is_default: true }, { ...newer, is_default: true }])?.id).toBe('newer');
  expect(defaultConnection([])).toBeUndefined();
});

it.each([
  [{}, true], [{ query: ' ' }, false], [{ qa_error: 'engineer_failed' }, false], [{ qa_error: 'iteration_cap' }, true],
  [{ reused_from_library: true }, false], [{ archived: true }, false], [{ saved_detection_id: 'lib-1' }, true],
])('knows whether %o can be tested', (over, testable) => {
  expect(isTestable(detection(over))).toBe(testable);
});

it('groups a detection by its result', () => {
  expect(siemTestGroup(detection())).toBe('not_tested');
  expect(siemTestGroup(detection({ siem_test: null }))).toBe('not_tested');
  expect(siemTestGroup(detection({ siem_test: rejected() }))).toBe('query_error');
});

it('names a known connection that is not connected', () => {
  expect(siemTestLabel(untested('no_connection'))).toBe('Not tested: Production is not connected');
  expect(siemTestLabel(nothingFound)).toBe(`Not tested: no connected ${DEFENDER}`);
});

it.each([
  ['unreachable', 'did not answer'], ['access_denied', 'refused access'],
] as const)('names the connection after %s, else the SIEM', (reason, what) => {
  const label = (over: Partial<SiemTestResult>) => siemTestLabel(untested(reason, over));
  expect(label({})).toBe(`Not tested: Production ${what}`);
  expect(label({ integration_name: null })).toBe(`Not tested: ${DEFENDER} ${what}`);
  expect(label({ integration_name: null, siem: null })).toBe(`Not tested: your SIEM ${what}`);
});

describe('summariseSiemTests', () => {
  /** One behaviour whose opportunities o1, o2, ... hold these detections. */
  const research = (detections: GeneratedDetection[], over: Partial<ThreatResearchSession> = {}) => {
    const current = session(detection(), over);
    const [parent] = current.tree.behaviours;
    const opportunities = detections.map((det, i) => ({ ...parent.opportunities[0], id: `o${i + 1}`, detection: det }));
    return { ...current, tree: { ...current.tree, behaviours: [{ ...parent, opportunities }] } };
  };
  const jobs = (states: Record<string, LeafJobState['siem_test_status']> = {}) =>
    new Map(Object.entries(states).map(([id, siem_test_status]) => [id, { siem_test_status } as LeafJobState]));
  const withTest = (siem_test: SiemTestResult) => detection({ siem_test });

  it('counts every group and lists what is left to do', () => {
    const summary = summariseSiemTests(research([
      withTest(siemTest()), withTest(siemTest()), withTest(rejected()), withTest(siemTest({ status: 'missing_data' })),
      withTest(untested('timeout')), withTest(untested('no_connection')), detection(),
    ]), jobs(), [connection({ status: 'error' })]);
    expect(summary).toEqual({
      counts: { passed: 2, query_error: 1, missing_data: 1, not_tested: 3 },
      testingIds: [],
      untestedIds: ['b1/o5', 'b1/o7'], // o6 waits for its connection
      neverTested: false,
      lines: [
        { text: 'The query took too long.', link: null },
        { text: 'Production is not connected.', link: RECONNECT.link },
      ],
    });
  });

  it('leaves out detections that cannot be tested', () => {
    const others = [
      detection({ archived: true, siem_test: siemTest() }), detection({ reused_from_library: true }),
      detection({ qa_error: 'engineer_failed' }), detection({ query: '' }),
    ];
    expect(summariseSiemTests(research(others), jobs(), [])).toBeNull();
    expect(summariseSiemTests(research([...others, detection()]), jobs({ 'b1/o1': 'running' }), []))
      .toMatchObject({ counts: { passed: 0, not_tested: 1 }, testingIds: [], untestedIds: ['b1/o5'] });
  });

  it('is empty before the research has a tree', () => {
    expect(summariseSiemTests(session(detection(), { tree: undefined }), jobs(), [])).toBeNull();
  });

  it('knows that nothing was ever tested, and has no line for it', () => {
    expect(summariseSiemTests(research([detection(), detection()]), jobs(), []))
      .toMatchObject({ neverTested: true, untestedIds: ['b1/o1', 'b1/o2'], lines: [] });
  });

  it('has one line for each reason', () => {
    const summary = summariseSiemTests(research([
      withTest(untested('unreachable')), withTest(untested('unreachable', { skipped: true })),
      withTest(untested('access_denied')),
    ]), jobs(), [connection()]);
    expect(summary!.lines).toEqual([
      { text: 'Production did not answer.', link: CHECK.link },
      { text: 'Production refused access.', link: CHECK.link },
    ]);
  });

  it('has one line for each connection', () => {
    const second = { integration_id: 'integration-2', integration_name: 'Lab' };
    const summary = summariseSiemTests(research([
      withTest(untested('unreachable')), withTest(untested('unreachable', second)),
    ]), jobs(), [connection({ status: 'error' }), connection({ id: 'integration-2', name: 'Lab', status: 'error' })]);
    expect(summary!.lines.map(line => line.link?.to))
      .toEqual(['/settings/integrations/integration-1', '/settings/integrations/integration-2']);
  });

  it('starts a line with a capital letter', () => {
    const summary = summariseSiemTests(research([withTest(nothingFound)]), jobs(), []);
    expect(summary!.lines).toEqual([{ text: `No connected ${DEFENDER}.`, link: CONNECT.link }]);
  });

  it('says how many queries a repaired connection can test now', () => {
    const repaired = [connection({ last_tested_at: LATER })];
    const failed = [withTest(untested('unreachable')), withTest(untested('access_denied'))];
    expect(summariseSiemTests(research(failed), jobs(), repaired)!.lines)
      .toEqual([{ text: 'Production is connected. 2 queries can be tested now.', link: null }]);
    expect(summariseSiemTests(research(failed), jobs({ 'b1/o1': 'pending' }), repaired)!.lines)
      .toEqual([{ text: 'Production is connected. 1 query can be tested now.', link: null }]);
  });

  it('does not offer a query that is being tested', () => {
    const summary = summariseSiemTests(
      research([detection(), withTest(untested('timeout')), detection(), withTest(rejected())]),
      jobs({ 'b1/o1': 'pending', 'b1/o2': 'running', 'b1/o3': 'failed', 'b1/o4': 'completed' }), [],
    );
    expect(summary).toMatchObject({ testingIds: ['b1/o1', 'b1/o2'], untestedIds: ['b1/o3'], lines: [] });
  });

  it('uses the connection that was chosen for the research', () => {
    const chosen = research([withTest(nothingFound)], { siem_integration_id: 'integration-1' });
    expect(summariseSiemTests(chosen, jobs(), [connection({ status: 'error' })]))
      .toMatchObject({ untestedIds: [], lines: [{ link: RECONNECT.link }] });
  });

  it('offers the test and no link while the connections are unknown', () => {
    expect(summariseSiemTests(research([withTest(untested('no_connection'))]), jobs(), null)).toMatchObject({
      untestedIds: ['b1/o1'], lines: [{ text: 'Production is not connected.', link: null }],
    });
  });
});
