// Pure KQL-derivation and result-parsing helpers for SIEM query pre-flight.
// Copied into the integration-ops edge function and the dev-mode mirror. Keep all copies in sync.
// See docs/plans/2026-05-21-siem-query-preflight-design.md

import { checkDefenderColumns } from '../../supabase/functions/_shared/defender-readiness';
import type {
  PreflightStatus,
  PreflightSchemaWarning,
  PreflightTimeBucket,
  PreflightEntityBucket,
  PreflightWindowDays,
} from '../types/preflight';

/**
 * Entity-identifier columns recognized for the "top entities" breakdown, in priority order.
 * Human-readable columns (DeviceName, AccountName) are preferred over opaque IDs so the
 * breakdown shows friendly labels; the first column present in the query result wins.
 */
export const PREFLIGHT_ENTITY_COLUMNS = [
  'DeviceName',
  'DeviceId',
  'AccountName',
  'AccountUpn',
  'AccountObjectId',
  'AccountSid',
  'InitiatingProcessAccountName',
  'RemoteIP',
  'FileName',
] as const;

/** Trim surrounding whitespace and strip any trailing semicolons. */
export function normalizeQuery(query: string): string {
  return query.trim().replace(/;+$/g, '').trim();
}

/** Append a KQL operator on a fresh line after normalizing the base query. */
export function appendOperator(baseQuery: string, operator: string): string {
  return `${normalizeQuery(baseQuery)}\n${operator}`;
}

/** A `| where Timestamp > ago(Nd)` clause, or '' when the query has no Timestamp column. */
export function buildWindowClause(windowDays: PreflightWindowDays, hasTimestamp: boolean): string {
  if (!hasTimestamp) return '';
  return `| where Timestamp > ago(${windowDays}d)`;
}

export function extractColumns(schema: { name: string }[] | undefined): string[] {
  return (schema || []).map((s) => s.name);
}

export function hasTimestampColumn(columns: string[]): boolean {
  return columns.includes('Timestamp');
}

export function detectEntityColumn(columns: string[]): string | null {
  const set = new Set(columns);
  for (const col of PREFLIGHT_ENTITY_COLUMNS) {
    if (set.has(col)) return col;
  }
  return null;
}

export interface DerivedQueries {
  count: string;
  sample: string;
  timeBreakdown: string | null;
  entityBreakdown: string | null;
}

export function buildDerivedQueries(opts: {
  baseQuery: string;
  windowDays: PreflightWindowDays;
  hasTimestamp: boolean;
  entityColumn: string | null;
}): DerivedQueries {
  const { baseQuery, windowDays, hasTimestamp, entityColumn } = opts;
  const base = normalizeQuery(baseQuery);
  const win = buildWindowClause(windowDays, hasTimestamp);
  const withWin = win ? `${base}\n${win}` : base;
  return {
    count: `${withWin}\n| count`,
    sample: `${withWin}\n| take 25`,
    timeBreakdown: hasTimestamp
      ? `${withWin}\n| summarize Hits = count() by bin(Timestamp, 1d)\n| order by Timestamp asc`
      : null,
    entityBreakdown: entityColumn
      ? `${withWin}\n| summarize Hits = count() by ${entityColumn}\n| top 10 by Hits`
      : null,
  };
}

/** What the query lacks as a Defender custom detection. */
export function lintCustomDetectionSchema(columns: string[], query = ''): PreflightSchemaWarning[] {
  return checkDefenderColumns(columns, query).filter((check) => !check.ok).map(({ code, message }) => ({ code, message }));
}

export function parseCountResult(results: Record<string, unknown>[]): number {
  if (!results || results.length === 0) return 0;
  const row = results[0];
  const raw = row.Count ?? row.count ?? Object.values(row)[0];
  const n = Number(raw);
  return Number.isFinite(n) ? n : 0;
}

export function parseTimeBreakdown(results: Record<string, unknown>[]): PreflightTimeBucket[] {
  return (results || [])
    .map((r) => ({ date: String(r.Timestamp ?? ''), hits: Number(r.Hits ?? 0) || 0 }))
    .filter((b) => b.date);
}

export function parseEntityBreakdown(
  results: Record<string, unknown>[],
  entityColumn: string,
): PreflightEntityBucket[] {
  return (results || []).map((r) => ({
    name: String(r[entityColumn] ?? '(unknown)'),
    hits: Number(r.Hits ?? 0) || 0,
  }));
}

/** Map a non-2xx runHuntingQuery response to a pre-flight status + user-facing copy. */
export function mapHuntingError(
  httpStatus: number,
  body: string,
): { status: PreflightStatus; message: string; guidance: string } {
  let text: string;
  try {
    const data = JSON.parse(body);
    text = data?.error?.message || data?.error_description || data?.message || '';
  } catch {
    text = body ? body.slice(0, 300) : '';
  }

  const insufficientPerms = {
    status: 'permission_denied' as const,
    message: 'Insufficient Graph API permissions for Advanced Hunting',
    guidance:
      'Add ThreatHunting.Read.All as an Application permission (not Delegated) on Microsoft Graph for your Azure AD app registration, then grant admin consent for the tenant.',
  };
  const authFailed = {
    status: 'permission_denied' as const,
    message: 'Authentication failed',
    guidance: 'Check the Client ID, Client Secret, and Tenant ID configured for this integration.',
  };

  // Route by explicit HTTP status first — a definite status always wins over text matching.
  if (httpStatus === 403) return insufficientPerms;
  if (httpStatus === 401) return authFailed;
  if (httpStatus === 429) {
    return {
      status: 'connection_error',
      message: 'Microsoft Advanced Hunting API rate limit reached',
      guidance: 'Defender throttles hunting queries. Wait a moment and run the pre-flight again.',
    };
  }
  if (httpStatus >= 500) {
    return {
      status: 'connection_error',
      message: 'Microsoft Graph is unavailable',
      guidance: 'Graph returned a server error. Try again shortly.',
    };
  }

  // Text-based fallback — only for ambiguous statuses (e.g. a 2xx wrapper that embeds an error).
  if (/forbidden|insufficient|privilege/i.test(text)) return insufficientPerms;
  if (/unauthorized|invalid.*token|expired/i.test(text)) return authFailed;

  // Otherwise treat as a KQL/query compile error (covers HTTP 400 and unknown statuses).
  return {
    status: 'query_error',
    message: text ? `Query error: ${text.slice(0, 240)}` : `Query failed (HTTP ${httpStatus})`,
    guidance:
      'Fix the KQL query so it compiles in Defender Advanced Hunting, then run the pre-flight again.',
  };
}
