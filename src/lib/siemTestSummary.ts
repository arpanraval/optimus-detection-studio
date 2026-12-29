// src/lib/siemTestSummary.ts
//
// What the SIEM tests of a research session found, and what the user can do about a query that was not tested.

import { isSiemTestRunning } from '@/hooks/useSiemTestRun';
import type { LeafJobState } from '@/hooks/useThreatResearchJobs';
import { ROUTES, routeHelpers } from '@/router/routes';
import type { Integration } from '@/types/integration';
import type { GeneratedDetection, SiemTestResult, ThreatResearchSession } from '@/types/threatResearch';
import { PROVIDER_META } from './providerMeta';

export type SiemTestGroup = 'passed' | 'query_error' | 'missing_data' | 'not_tested';

/** In the order of the bar. The label follows a number: "2 rejected". */
export const SIEM_TEST_GROUPS: { group: SiemTestGroup; label: string }[] = [
  { group: 'passed', label: 'run' },
  { group: 'query_error', label: 'rejected' },
  { group: 'missing_data', label: 'data not found' },
  { group: 'not_tested', label: 'not tested' },
];

export interface SiemTestStep {
  link: { label: string; to: string } | null;
  canTest: boolean;
  /** Name of the connection that works now and that the next test runs in. */
  nowConnected: string | null;
}

export interface SiemTestSummary {
  counts: Record<SiemTestGroup, number>;
  /** "{behaviour}/{opportunity}" ids with a pending or running test. */
  testingIds: string[];
  /** Ids without a result that a test can change now, and that are not being tested. */
  untestedIds: string[];
  /** No detection has a result yet. */
  neverTested: boolean;
  /** One for each reason and connection. */
  lines: { text: string; link: SiemTestStep['link'] }[];
}

/** The same rules as the server's shouldTest(): only a query that this research wrote is tested, and not once it is
 *  discarded. */
export function isTestable({ query, qa_error, reused_from_library, archived }: GeneratedDetection): boolean {
  return Boolean(query?.trim()) && qa_error !== 'engineer_failed' && !reused_from_library && !archived;
}

/** No result yet counts as not tested. */
export function siemTestGroup(detection: GeneratedDetection): SiemTestGroup {
  return detection.siem_test?.status ?? 'not_tested';
}

/** The result in one line, for the card, the list and the canvas. */
export function siemTestLabel(test: SiemTestResult): string {
  const siem = test.siem ?? test.integration_name ?? 'your SIEM';
  const connection = test.integration_name ?? siem;
  switch (test.status) {
    case 'passed': return `Runs in ${siem}`;
    case 'query_error': return `${siem} rejected this query`;
    case 'missing_data': return `Data not found in ${siem}`;
  }
  switch (test.reason) {
    case 'no_connection':
      return test.integration_name ? `Not tested: ${test.integration_name} is not connected`
        : `Not tested: no connected ${test.siem ?? 'SIEM'}`;
    case 'unsupported_siem':
      return test.siem ? `Not tested: queries for ${test.siem} can't be tested yet` : 'Not tested: no SIEM was chosen';
    case 'no_permission': return "Not tested: you don't have permission to run SIEM queries";
    case 'unreachable': return `Not tested: ${connection} did not answer`;
    case 'access_denied': return `Not tested: ${connection} refused access`;
    case 'timeout': return 'Not tested: the query took too long';
    default: return 'Not tested';
  }
}

/** The connection the server picks by itself: the default one, else the one
 *  updated last (pickConnection in the orchestrator's lib/siem-test.ts). */
export function defaultConnection(connections: Integration[]): Integration | undefined {
  const updated = (c: Integration) => Date.parse(c.updated_at) || 0;
  const newestFirst = [...connections].sort((a, b) => updated(b) - updated(a));
  return newestFirst.find(c => c.is_default) ?? newestFirst[0];
}

/** What to do after this result. `chosenId` is the connection that the user chose for the research. `connections` is
 *  null while unknown; then a test is offered and nothing is said about connections. */
export function siemTestStep(
  test: SiemTestResult | null, chosenId: string | null, connections: Integration[] | null,
): SiemTestStep {
  const testOnly: SiemTestStep = { link: null, canTest: true, nowConnected: null };
  if (test?.status !== 'not_tested') return testOnly;
  const { reason, siem, integration_id: usedId } = test;
  // With a connection, the SIEM itself cannot run this query, for example because it is too old. That can change.
  if (reason === 'unsupported_siem') return { ...testOnly, canTest: Boolean(usedId) };
  const needsConnection = reason === 'no_connection';
  if (!connections || !(needsConnection || reason === 'unreachable' || reason === 'access_denied')) return testOnly;

  // The one that the server tests in next, see pickConnection: it keeps to the chosen one, unless that is gone.
  const provider = PROVIDER_META.find(p => p.name === siem)?.id;
  const candidates = connections.filter(c => c.provider === provider);
  const chosen = candidates.find(c => c.id === chosenId);
  const next = chosen ?? defaultConnection(candidates.filter(c => c.status === 'connected'));

  // A connection that failed the test can still read as connected, for example when only its sign-in details are
  // missing. Then only a newer check proves that it works.
  const isAnother = usedId ? next?.id !== usedId : needsConnection;
  const checkedSince = Date.parse(next?.last_tested_at ?? '') > Date.parse(test.tested_at);
  if (next?.status === 'connected' && (isAnother || checkedSince)) return { ...testOnly, nowConnected: next.name };

  const known = chosen ?? candidates.find(c => c.id === usedId);
  const page = known && routeHelpers.integrationDetail(known.id);
  if (!needsConnection) return page ? { ...testOnly, link: { label: 'Check connection', to: page } } : testOnly;
  const link = page ? { label: `Reconnect ${known.name}`, to: page }
    : { label: `Connect ${siem ?? 'a SIEM'}`, to: ROUTES.INTEGRATIONS };
  return { link, canTest: false, nowConnected: null };
}

/** Null when the session has no detection that can be tested. */
export function summariseSiemTests(
  session: ThreatResearchSession, jobs: ReadonlyMap<string, LeafJobState>, connections: Integration[] | null,
): SiemTestSummary | null {
  // The tree is missing until the orchestrator writes it for the first time.
  const leaves = (session.tree?.behaviours ?? []).flatMap(b => b.opportunities
    .filter(o => isTestable(o.detection))
    .map(o => ({ id: `${b.id}/${o.id}`, detection: o.detection })));
  if (leaves.length === 0) return null;

  const counts: SiemTestSummary['counts'] = { passed: 0, query_error: 0, missing_data: 0, not_tested: 0 };
  const testingIds: string[] = [];
  const untestedIds: string[] = [];
  const nowTestable = new Map<string, number>();
  const reasons = new Map<string, SiemTestSummary['lines'][number]>();
  for (const { id, detection } of leaves) {
    const group = siemTestGroup(detection);
    counts[group]++;
    if (isSiemTestRunning(jobs.get(id)?.siem_test_status)) {
      testingIds.push(id); // its result is about to be replaced
      continue;
    }
    if (group !== 'not_tested') continue;

    const test = detection.siem_test ?? null;
    const { link, canTest, nowConnected } = siemTestStep(test, session.siem_integration_id ?? null, connections);
    if (canTest) untestedIds.push(id);
    if (nowConnected) {
      nowTestable.set(nowConnected, (nowTestable.get(nowConnected) ?? 0) + 1);
    } else if (test) {
      const text = lineText(test);
      reasons.set(`${text} ${link?.to}`, { text, link });
    }
  }

  return {
    counts, testingIds, untestedIds,
    neverTested: leaves.every(({ detection }) => !detection.siem_test),
    lines: [
      ...[...nowTestable].map(([name, count]) => ({
        text: `${name} is connected. ${count} ${count === 1 ? 'query' : 'queries'} can be tested now.`, link: null,
      })),
      ...reasons.values(),
    ],
  };
}

function lineText(test: SiemTestResult): string {
  const reason = siemTestLabel(test).replace(/^Not tested: /, '');
  return `${reason.charAt(0).toUpperCase()}${reason.slice(1)}.`;
}
