// supabase/functions/threat-research-orchestrator/lib/siem-test.ts
//
// Runs one written query in the user's SIEM and decides what the detection keeps from it. Everything that reaches the
// network or the database is passed in, so the rules here can be tested on their own.

import type {
  SiemQueryTest, SiemTestReason, TestableProvider,
} from "../../_shared/siem-query-test.ts";
import { withCandidateVersion } from "./agents/detection-engineer.ts";
import type {
  CandidateValidation, DetectionCandidateVersion, GeneratedDetection, SiemTestResult,
} from "./types.ts";

export const SIEM_TEST_WINDOW_DAYS = 30;

export type QueryFix =
  | { kind: 'fixed'; query: string }
  | { kind: 'cannot_fix'; reason: string }
  | { kind: 'unavailable'; reason: string };
export type QueryFixer = (
  input: { query: string; language: string; product: string; error: string },
) => Promise<QueryFix>;

export interface SiemConnection {
  integration: { id: string; name: string; provider: TestableProvider; config: Record<string, unknown> };
  credentials: Record<string, string>;
}

export interface SiemTestDeps {
  findConnection(): Promise<SiemConnection | { reason: SiemTestReason; guidance: string }>;
  test(query: string, connection: SiemConnection): Promise<SiemQueryTest>;
  /** Whether this is a table Microsoft Defender XDR has at all. */
  isKnownDefenderTable(name: string): Promise<boolean>;
  /** Keeps the full run, sample events included, and returns its id. */
  saveRun(query: string, connection: SiemConnection, result: SiemQueryTest): Promise<string | null>;
  /** Corrects a rejected query. Without it, a rejected query stays as it is. */
  fix?: QueryFixer;
}

/** The parts of a detection a test may change. Absent keys stay untouched. */
export interface SiemTestOutcome {
  siem_test: SiemTestResult;
  query?: string;
  candidate_versions?: DetectionCandidateVersion[];
  active_version?: number;
}

/** Whether this detection holds a query that research wrote itself. */
export function shouldTest(detection: GeneratedDetection): boolean {
  return Boolean(detection.query?.trim()) && detection.qa_error !== 'engineer_failed' && !detection.reused_from_library;
}

/** The connection the user chose, else the default one, else the one updated last. */
export function pickConnection<T extends { id: string; is_default: boolean | null; updated_at: string | null }>(
  rows: T[], chosenId: string | null,
): T | null {
  const updated = (row: T) => Date.parse(row.updated_at ?? '') || 0;
  const newestFirst = [...rows].sort((a, b) => updated(b) - updated(a));
  return rows.find(row => row.id === chosenId) ?? rows.find(row => row.is_default) ?? newestFirst[0] ?? null;
}

export function notTested(siem: string | null, reason: SiemTestReason, guidance: string): SiemTestResult {
  return {
    status: 'not_tested', reason, siem, integration_id: null, integration_name: null,
    window_days: SIEM_TEST_WINDOW_DAYS, hit_count: null, count_is_minimum: false, error_message: null, guidance,
    warnings: [], preflight_run_id: null, tested_at: new Date().toISOString(), fix: null,
  };
}

/** The result for a test that broke for a reason that has nothing to do with the query. */
export const testInterrupted = (siem: string | null) =>
  notTested(siem, 'unreachable', 'The test could not be completed. Test the query again in a few minutes.');

/** An error message can hold a URL or a credential, so only its name is logged. */
export function logStopped(step: string, error: unknown): void {
  console.error(`[siem-test] ${step} stopped: ${error instanceof Error ? error.name : 'unknown error'}`);
}

/** Never throws. */
export async function runSiemTest(
  detection: GeneratedDetection, siem: string | null, deps: SiemTestDeps,
): Promise<SiemTestOutcome> {
  let connection: SiemConnection;
  try {
    const found = await deps.findConnection();
    if ('reason' in found) return { siem_test: notTested(siem, found.reason, found.guidance) };
    connection = found;
  } catch (error) {
    logStopped('finding the connection', error);
    return { siem_test: testInterrupted(siem) };
  }

  const first = await testQuery(detection.query, siem, connection, deps);
  if (first.status === 'query_error' && deps.fix) return fixAndRetest(detection, siem, connection, deps, first);

  const verdict = validationOf(first);
  const versions = detection.candidate_versions ?? [];
  // An earlier test may have left an error on this version.
  return verdict.checked && versions.length > 0
    ? { siem_test: first, candidate_versions: withValidation(versions, detection.query, verdict) }
    : { siem_test: first };
}

async function testQuery(
  query: string, siem: string | null, connection: SiemConnection, deps: SiemTestDeps,
): Promise<SiemTestResult> {
  const { id, name, provider } = connection.integration;
  try {
    let result = await deps.test(query, connection);
    const { missingName } = result;
    if (
      provider === 'defender_xdr' && result.status === 'missing_data' && missingName &&
      !(await deps.isKnownDefenderTable(missingName))
    ) {
      result = {
        ...result, status: 'query_error',
        errorGuidance: `Microsoft Defender XDR has no table named ${missingName}. Correct the name, then test the ` +
          'query again.',
      };
    }
    return {
      status: result.status, reason: result.reason, siem, integration_id: id, integration_name: name,
      window_days: SIEM_TEST_WINDOW_DAYS, hit_count: result.hitCount, count_is_minimum: result.countIsMinimum,
      error_message: result.errorMessage, guidance: result.errorGuidance, warnings: result.warnings,
      preflight_run_id: await saveRun(query, connection, result, deps), tested_at: new Date().toISOString(), fix: null,
    };
  } catch (error) {
    logStopped('the test', error);
    return { ...testInterrupted(siem), integration_id: id, integration_name: name };
  }
}

async function saveRun(
  query: string, connection: SiemConnection, result: SiemQueryTest, deps: SiemTestDeps,
): Promise<string | null> {
  // With these reasons the query was never sent.
  if (result.reason === 'no_connection' || result.reason === 'unsupported_siem') return null;
  try {
    return await deps.saveRun(query, connection, result);
  } catch (error) {
    logStopped('saving the run', error);
    return null;
  }
}

async function fixAndRetest(
  detection: GeneratedDetection, siem: string | null, connection: SiemConnection, deps: SiemTestDeps,
  first: SiemTestResult,
): Promise<SiemTestOutcome> {
  const { query } = detection;
  const firstError = first.error_message ?? '';
  const withFix = (
    result: SiemTestResult, outcome: NonNullable<SiemTestResult['fix']>['outcome'], note: string | null,
  ): SiemTestResult => ({ ...result, fix: { outcome, note, first_error: firstError } });

  const fix = await askForFix(deps.fix!, {
    query, language: detection.query_language, product: siem ?? connection.integration.name, error: firstError,
  });
  if (fix.kind !== 'fixed') return { siem_test: withFix(first, fix.kind, fix.reason) };

  const second = await testQuery(fix.query, siem, connection, deps);
  const versioned = withVersion(withVersion(detection, query, 'generated'), fix.query, 'siem_fix');
  const versions = withValidation(
    withValidation(versioned.candidate_versions ?? [], query, validationOf(first)), fix.query, validationOf(second),
  );
  const versionOf = (body: string) => versions.find(version => version.query === body)!.version;

  if (second.status === 'passed') {
    return {
      siem_test: withFix(second, 'fixed', null), query: fix.query, candidate_versions: versions,
      active_version: versionOf(fix.query),
    };
  }
  return {
    siem_test: second.status === 'query_error' ? withFix(first, 'still_failing', null)
      : withFix(first, 'unavailable', 'A corrected query was written, but it could not be checked.'),
    candidate_versions: versions, active_version: versionOf(query),
  };
}

async function askForFix(fixer: QueryFixer, input: Parameters<QueryFixer>[0]): Promise<QueryFix> {
  try {
    const fix = await fixer(input);
    if (fix.kind !== 'fixed' || (fix.query.trim() && fix.query.trim() !== input.query.trim())) return fix;
    return { kind: 'unavailable', reason: 'No corrected query was found.' };
  } catch (error) {
    logStopped('the fix', error);
    return { kind: 'unavailable', reason: 'The query could not be corrected this time.' };
  }
}

/** Records the query as a version unless it already is one. */
function withVersion(
  detection: GeneratedDetection, query: string, source: DetectionCandidateVersion['source'],
): GeneratedDetection {
  return detection.candidate_versions?.some(version => version.query === query) ? detection
    : withCandidateVersion(detection, query, source, null);
}

const withValidation = (versions: DetectionCandidateVersion[], query: string, validation: CandidateValidation) =>
  versions.map(version => version.query === query ? { ...version, validation } : version);

function validationOf(result: SiemTestResult): CandidateValidation {
  if (result.status === 'passed') return { checked: true, problems: [] };
  if (result.status === 'query_error') return { checked: true, problems: [result.error_message ?? ''] };
  return { checked: false, problems: [] };
}
