/** Backtests a KQL query in Defender XDR Advanced Hunting or Sentinel Log Analytics.
 *  Pure helpers below mirror src/lib/preflightQuery.ts — keep in sync. */

export type KqlProvider = 'defender_xdr' | 'sentinel';

export interface KqlResponse {
  ok: boolean; httpStatus: number; body: string;
  schema?: { name: string; type: string }[]; results?: Record<string, unknown>[];
}

export interface KqlPreflightOutcome {
  status: string;
  validationPassed: boolean;
  hitCount: number | null;
  windowApplied: boolean;
  errorMessage: string | null;
  errorGuidance: string | null;
  schemaWarnings: { code: string; message: string }[];
  sample: Record<string, unknown>[];
  breakdown: {
    overTime: { date: string; hits: number }[];
    byEntity: { name: string; hits: number }[];
    entityColumn: string | null;
  };
}

const PREFLIGHT_ENTITY_COLUMNS = [
  'DeviceName', 'DeviceId', 'AccountName', 'AccountUpn', 'AccountObjectId',
  'AccountSid', 'InitiatingProcessAccountName', 'RemoteIP', 'FileName',
];

function pfNormalizeQuery(query: string): string {
  return query.trim().replace(/;+$/g, '').trim();
}
function pfAppendOperator(baseQuery: string, operator: string): string {
  return `${pfNormalizeQuery(baseQuery)}\n${operator}`;
}
function pfBuildWindowClause(windowDays: number, hasTimestamp: boolean, timestampColumn = 'Timestamp'): string {
  return hasTimestamp ? `| where ${timestampColumn} > ago(${windowDays}d)` : '';
}
function pfExtractColumns(schema: { name: string }[] | undefined): string[] {
  return (schema || []).map((s) => s.name);
}
function pfDetectEntityColumn(columns: string[]): string | null {
  const set = new Set(columns);
  for (const col of PREFLIGHT_ENTITY_COLUMNS) if (set.has(col)) return col;
  return null;
}
function pfBuildDerivedQueries(opts: {
  baseQuery: string; windowDays: number; hasTimestamp: boolean; entityColumn: string | null; timestampColumn?: string;
}): { count: string; sample: string; timeBreakdown: string | null; entityBreakdown: string | null } {
  const base = pfNormalizeQuery(opts.baseQuery);
  const timestampColumn = opts.timestampColumn || 'Timestamp';
  const win = pfBuildWindowClause(opts.windowDays, opts.hasTimestamp, timestampColumn);
  const withWin = win ? `${base}\n${win}` : base;
  return {
    count: `${withWin}\n| count`,
    sample: `${withWin}\n| take 25`,
    timeBreakdown: opts.hasTimestamp
      ? `${withWin}\n| summarize Hits = count() by bin(${timestampColumn}, 1d)\n| order by ${timestampColumn} asc`
      : null,
    entityBreakdown: opts.entityColumn
      ? `${withWin}\n| summarize Hits = count() by ${opts.entityColumn}\n| top 10 by Hits`
      : null,
  };
}
function pfLintSchema(columns: string[]): { code: string; message: string }[] {
  const warnings: { code: string; message: string }[] = [];
  const set = new Set(columns);
  if (!set.has('Timestamp')) warnings.push({ code: 'MISSING_TIMESTAMP', message: 'Query does not return a Timestamp column — required to save it as a Defender custom detection.' });
  if (!set.has('ReportId')) warnings.push({ code: 'MISSING_REPORTID', message: 'Query does not return a ReportId column — required to save it as a Defender custom detection.' });
  if (!pfDetectEntityColumn(columns)) warnings.push({ code: 'MISSING_ENTITY', message: 'Query does not return a recognized entity column (e.g. DeviceId, AccountSid) — Defender custom detections require at least one impacted-asset identifier.' });
  return warnings;
}
function pfParseCount(results: Record<string, unknown>[]): number {
  if (!results || results.length === 0) return 0;
  const row = results[0];
  const raw = row.Count ?? row.count ?? Object.values(row)[0];
  const n = Number(raw);
  return Number.isFinite(n) ? n : 0;
}
function pfParseTime(results: Record<string, unknown>[], timestampColumn = 'Timestamp'): { date: string; hits: number }[] {
  return (results || []).map((r) => ({ date: String(r[timestampColumn] ?? ''), hits: Number(r.Hits ?? 0) || 0 })).filter((b) => b.date);
}
function pfParseEntity(results: Record<string, unknown>[], col: string): { name: string; hits: number }[] {
  return (results || []).map((r) => ({ name: String(r[col] ?? '(unknown)'), hits: Number(r.Hits ?? 0) || 0 }));
}
function pfMapError(httpStatus: number, body: string): { status: string; message: string; guidance: string } {
  let text = '';
  try {
    const data = JSON.parse(body);
    text = data?.error?.message || data?.error_description || data?.message || '';
  } catch { text = body ? body.slice(0, 300) : ''; }
  const insufficientPerms = { status: 'permission_denied', message: 'Insufficient Graph API permissions for Advanced Hunting', guidance: 'Add ThreatHunting.Read.All as an Application permission (not Delegated) on Microsoft Graph for your Azure AD app registration, then grant admin consent for the tenant.' };
  const authFailed = { status: 'permission_denied', message: 'Authentication failed', guidance: 'Check the Client ID, Client Secret, and Tenant ID configured for this integration.' };
  // Route by explicit HTTP status first — a definite status always wins over text matching.
  if (httpStatus === 403) return insufficientPerms;
  if (httpStatus === 401) return authFailed;
  if (httpStatus === 429) {
    return { status: 'connection_error', message: 'Microsoft Advanced Hunting API rate limit reached', guidance: 'Defender throttles hunting queries. Wait a moment and run the pre-flight again.' };
  }
  if (httpStatus >= 500) {
    return { status: 'connection_error', message: 'Microsoft Graph is unavailable', guidance: 'Graph returned a server error. Try again shortly.' };
  }
  // Text-based fallback — only for ambiguous statuses (e.g. a 2xx wrapper that embeds an error).
  if (/forbidden|insufficient|privilege/i.test(text)) return insufficientPerms;
  if (/unauthorized|invalid.*token|expired/i.test(text)) return authFailed;
  return { status: 'query_error', message: text ? `Query error: ${text.slice(0, 240)}` : `Query failed (HTTP ${httpStatus})`, guidance: 'Fix the KQL query so it compiles in Defender Advanced Hunting, then run the pre-flight again.' };
}

/** Log Analytics nests the useful message under `innererror`, so the deepest one wins. */
function sentinelErrorDetail(body: string): string {
  let detail = '';
  try {
    for (let error = JSON.parse(body)?.error; error; error = error.innererror) {
      if (typeof error.message === 'string' && error.message.trim()) detail = error.message.trim();
    }
  } catch { return ''; }
  return detail;
}

export function mapKqlError(
  provider: KqlProvider, httpStatus: number, body: string,
): { status: string; message: string; guidance: string } {
  if (provider !== 'sentinel') return pfMapError(httpStatus, body);
  if (httpStatus === 401 || httpStatus === 403) return {
    status: 'permission_denied', message: 'Sentinel workspace query access was denied',
    guidance: 'Grant the integration application query access to this Log Analytics workspace, then test again.',
  };
  const status = httpStatus === 429 || httpStatus >= 500 || httpStatus === 0 ? 'connection_error' : 'query_error';
  const detail = status === 'query_error' ? sentinelErrorDetail(body) : '';
  return {
    status,
    message: httpStatus === 429 ? 'Sentinel query rate limit reached'
      : detail ? `Query error: ${detail.slice(0, 240)}` : 'Sentinel query failed',
    guidance: httpStatus === 429 || httpStatus >= 500 ? 'Try again shortly.' :
      'Check the query in this Sentinel workspace and verify that its tables are available.',
  };
}

export const newKqlOutcome = (): KqlPreflightOutcome => ({
  status: 'success', validationPassed: false, hitCount: null, windowApplied: false,
  errorMessage: null, errorGuidance: null, schemaWarnings: [], sample: [],
  breakdown: { overTime: [], byEntity: [], entityColumn: null },
});

/** Probe, count, sample, then the two breakdowns. A thrown `execute` error propagates to the caller; pass
 *  `outcome` to keep what was learned before it, including when the caller stops waiting. */
export async function runKqlPreflight(
  execute: (query: string) => Promise<KqlResponse>,
  query: string,
  windowDays: number,
  provider: KqlProvider,
  options: { breakdowns?: boolean; outcome?: KqlPreflightOutcome } = {},
): Promise<KqlPreflightOutcome> {
  const { breakdowns = true, outcome = newKqlOutcome() } = options;
  const isSentinel = provider === 'sentinel';
  const fail = (response: KqlResponse): KqlPreflightOutcome => {
    const mapped = mapKqlError(provider, response.httpStatus, response.body);
    outcome.status = mapped.status;
    outcome.errorMessage = mapped.message;
    outcome.errorGuidance = mapped.guidance;
    return outcome;
  };

  // 1. Probe — validates the query and reveals its result schema.
  const probe = await execute(pfAppendOperator(query, '| take 1'));
  if (!probe.ok) return fail(probe);
  outcome.validationPassed = true;
  const columns = pfExtractColumns(probe.schema);
  const timestampColumn = isSentinel ? 'TimeGenerated' : 'Timestamp';
  const hasTimestamp = columns.includes(timestampColumn);
  const entityColumn = breakdowns ? pfDetectEntityColumn(columns) : null;
  outcome.schemaWarnings = isSentinel ? [] : pfLintSchema(columns);
  outcome.windowApplied = isSentinel || hasTimestamp;
  outcome.breakdown.entityColumn = entityColumn;

  const derived = pfBuildDerivedQueries({ baseQuery: query, windowDays, hasTimestamp, entityColumn, timestampColumn });

  // 2. Count.
  const countRes = await execute(derived.count);
  if (!countRes.ok) return fail(countRes);
  outcome.hitCount = pfParseCount(countRes.results || []);

  // 3. Sample (best-effort).
  const sampleRes = await execute(derived.sample);
  if (sampleRes.ok) outcome.sample = (sampleRes.results || []).slice(0, 25);

  // 4. Time breakdown (best-effort).
  if (breakdowns && derived.timeBreakdown) {
    const tRes = await execute(derived.timeBreakdown);
    if (tRes.ok) outcome.breakdown.overTime = pfParseTime(tRes.results || [], timestampColumn);
  }
  // 5. Entity breakdown (best-effort).
  if (derived.entityBreakdown && entityColumn) {
    const eRes = await execute(derived.entityBreakdown);
    if (eRes.ok) outcome.breakdown.byEntity = pfParseEntity(eRes.results || [], entityColumn);
  }
  return outcome;
}
