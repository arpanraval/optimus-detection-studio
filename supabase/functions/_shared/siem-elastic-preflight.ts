import type { Json } from './native-siem-model.ts';
import { selectSiemQuery } from './siem-query-selection.ts';

/** Backtests an Elastic query. Response shapes were checked against a live Elastic 9.6 on 2026-12-25. */

export const ELASTIC_QUERY_LANGUAGES = ['Kuery', 'Lucene', 'EQL', 'ESQL'];
export const ELASTIC_DEFAULT_INDEX = ['logs-*', 'filebeat-*', 'winlogbeat-*'];

/** Index patterns the user typed for a rule that does not exist in Elastic yet. Empty means the defaults. */
export function cleanIndexPatterns(value: unknown): string[] {
  const patterns = [...new Set((Array.isArray(value) ? value : []).map(p => String(p ?? '').trim()).filter(Boolean))];
  if (patterns.length > 20 || patterns.some(p => p.length > 255 || /[\s"\\/<>|?#,]/.test(p))) {
    throw new Error('The index patterns are not valid. Use names like logs-*, separated by commas, 20 at most.');
  }
  return patterns;
}

/** `_eql/search` reports a total no higher than `size`, so this is also the highest count it can give. */
export const EQL_MAX_HITS = 1000;
const SAMPLE_SIZE = 25;
const ENTITY_FIELDS = ['host.name', 'user.name', 'source.ip', 'process.name', 'destination.ip', 'file.name'];
const FIRST_FIELDS = ['@timestamp', 'host.name', 'user.name', 'process.name', 'process.command_line', 'event.action'];

type Row = Record<string, unknown>;
type DetectionQueries = Parameters<typeof selectSiemQuery>[0];
export type ElasticSearch = (path: string, body: Record<string, unknown>) => Promise<{ status: number; body: Row }>;

export interface ElasticPreflightOutcome {
  status: string;
  validationPassed: boolean;
  hitCount: number | null;
  windowApplied: boolean;
  errorMessage: string | null;
  errorGuidance: string | null;
  schemaWarnings: { code: string; message: string }[];
  sample: Row[];
  breakdown: {
    overTime: { date: string; hits: number }[];
    byEntity: { name: string; hits: number }[];
    entityColumn: string | null;
  };
}

const normalize = (language: unknown) => String(language ?? '').trim().toUpperCase().replace('ES|QL', 'ESQL');

/** The tracked query when there is one, otherwise the first Elastic query, which is the one a deploy sends. */
export function selectElasticQuery(detection: DetectionQueries, selectedIds: string[] = []): { language: string; query: string } | null {
  const queries = (detection.queries ?? []).map(q => ({ ...q, language: normalize(q.language) }));
  const legacy = { ...detection, queries, queryLanguage: normalize(detection.queryLanguage) };
  const tracked = selectedIds.length ? queries.find(q => q.id === selectedIds[0])?.language : undefined;
  const wanted = selectedIds.length ? tracked
    : queries.find(q => q.query?.trim() && ELASTIC_QUERY_LANGUAGES.some(l => normalize(l) === q.language))?.language ?? legacy.queryLanguage;
  const language = ELASTIC_QUERY_LANGUAGES.find(l => normalize(l) === wanted);
  if (!language) {
    if (selectedIds.length) throw new Error('The tracked query is missing or its language changed. Repair the binding first.');
    return null;
  }
  const query = selectSiemQuery(legacy, language, selectedIds);
  return query ? { language, query } : null;
}

/** Kibana saves filters next to the query. Leaving them out would count events the rule never sees. */
export function elasticFilterClauses(filters: unknown): { filter: Row[]; must_not: Row[] } {
  const clauses: { filter: Row[]; must_not: Row[] } = { filter: [], must_not: [] };
  for (const entry of Array.isArray(filters) ? filters as Row[] : []) {
    const { meta, $state: _state, query, ...inline } = entry;
    const { disabled, negate } = (meta ?? {}) as { disabled?: boolean; negate?: boolean };
    if (disabled) continue;
    const clause = (query as Row | undefined) ?? inline;
    if (Object.keys(clause).length) clauses[negate ? 'must_not' : 'filter'].push(clause);
  }
  return clauses;
}

const get = (row: unknown, path: string): unknown => {
  if (row === null || typeof row !== 'object') return undefined;
  if (path in row) return (row as Row)[path];
  return path.split('.').reduce<unknown>((value, key) => (value as Row | undefined)?.[key], row);
};

function flatten(value: unknown, prefix = '', out: Row = {}): Row {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    for (const [key, child] of Object.entries(value)) flatten(child, prefix ? `${prefix}.${key}` : key, out);
  } else {
    out[prefix] = Array.isArray(value) ? value.map(v => typeof v === 'object' ? JSON.stringify(v) : v).join(', ').slice(0, 500)
      : typeof value === 'string' ? value.slice(0, 500) : value;
  }
  return out;
}

/** Useful fields first. jsonb does not keep key order, so the results table applies this again after saving. */
export const orderElasticFields = (keys: string[]): string[] =>
  [...FIRST_FIELDS.filter(f => keys.includes(f)), ...keys.filter(k => !FIRST_FIELDS.includes(k))];

function sampleRow(source: unknown): Row {
  const flat = flatten(source);
  return Object.fromEntries(orderElasticFields(Object.keys(flat)).slice(0, 30).map(key => [key, flat[key]]));
}

function tally(values: unknown[]): { name: string; hits: number }[] {
  const counts = new Map<string, number>();
  for (const value of values) if (value !== undefined && value !== null) counts.set(String(value), (counts.get(String(value)) ?? 0) + 1);
  return [...counts].map(([name, hits]) => ({ name, hits })).sort((a, b) => b.hits - a.hits);
}

/** The chart draws one bar per entry, so a day without matches needs an entry too. */
export function fillDays(days: { date: string; hits: number }[]): { date: string; hits: number }[] {
  if (!days.length) return [];
  const byDay = new Map(days.map(d => [d.date.slice(0, 10), d.hits]));
  const sorted = [...byDay.keys()].sort();
  const out: { date: string; hits: number }[] = [];
  for (let t = Date.parse(sorted[0]); t <= Date.parse(sorted.at(-1)!); t += 86_400_000) {
    const date = new Date(t).toISOString();
    out.push({ date, hits: byDay.get(date.slice(0, 10)) ?? 0 });
  }
  return out;
}

const NO_INDEX = {
  status: 'query_error', message: 'No Elasticsearch index matches this rule',
  guidance: 'Zero matches here would be misleading. Check the index patterns, and that the API key can read them.',
};

export function mapElasticError(status: number, body: Row, language: string): { status: string; message: string; guidance: string } {
  const error = (body?.error ?? {}) as { type?: string; reason?: string; root_cause?: { type?: string; reason?: string }[] };
  const reason = String(error.root_cause?.[0]?.reason || error.reason || '').replace(/^Found \d+ problems?\n/, '').slice(0, 240);
  if (status === 401) return { status: 'permission_denied', message: 'Elastic rejected the API key', guidance: 'Check that the key has not expired, then save it again in the connection settings.' };
  if (status === 403) return { status: 'permission_denied', message: 'The API key cannot read these indices', guidance: 'Give the key the read and view_index_metadata privileges on the indices this rule searches.' };
  if (error.type === 'index_not_found_exception') return NO_INDEX;
  if (status === 429 || status >= 500) return { status: 'connection_error', message: status === 429 ? 'Elasticsearch is too busy to run this query' : 'Elasticsearch returned a server error', guidance: 'Try again shortly, or use a shorter time range.' };
  if (/unknown query \[kql\]/i.test(reason)) return { status: 'query_error', message: 'This Elasticsearch version cannot run a KQL query outside Kibana', guidance: 'Pre-flight for KQL needs Elasticsearch 9.0 or later. The rule itself can still be deployed.' };
  return { status: 'query_error', message: reason ? `Query error: ${reason}` : `Query failed (HTTP ${status})`, guidance: `Fix the ${language === 'ESQL' ? 'ES|QL' : language} query, then run the pre-flight again.` };
}

export async function runElasticPreflight(
  search: ElasticSearch, query: string, language: string, windowDays: number, rule: Record<string, Json> | null,
): Promise<ElasticPreflightOutcome> {
  const out: ElasticPreflightOutcome = {
    status: 'success', validationPassed: false, hitCount: null, windowApplied: true, errorMessage: null, errorGuidance: null,
    schemaWarnings: [], sample: [], breakdown: { overTime: [], byEntity: [], entityColumn: null },
  };
  const fail = (mapped: { status: string; message: string; guidance: string }) =>
    Object.assign(out, { status: mapped.status, errorMessage: mapped.message, errorGuidance: mapped.guidance });
  const warn = (code: string, message: string) => { out.schemaWarnings.push({ code, message }); };

  const range = { range: { '@timestamp': { gte: `now-${windowDays}d`, lte: 'now' } } };
  const ruleIndex = Array.isArray(rule?.index) ? (rule.index as string[]).filter(Boolean) : [];
  if (rule?.data_view_id && !ruleIndex.length && language !== 'ESQL') {
    return fail({ status: 'query_error', message: 'This rule uses a Kibana data view', guidance: 'Pre-flight needs index patterns. Set them on the rule in Elastic, then try again.' });
  }
  const index = (ruleIndex.length ? ruleIndex : ELASTIC_DEFAULT_INDEX).map(encodeURIComponent).join(',');
  const options = 'ignore_unavailable=true&allow_no_indices=true';
  const saved = elasticFilterClauses(rule?.filters);
  if (Array.isArray(rule?.exceptions_list) && rule.exceptions_list.length) {
    warn('EXCEPTIONS_NOT_APPLIED', 'This rule has exceptions in Elastic. They are not applied here, so the real count may be lower.');
  }

  // A misspelled pattern is skipped without an error, so each one the user typed is checked on its own.
  if (!rule?.rule_id && language !== 'ESQL') {
    const typed = ruleIndex.filter(p => !ELASTIC_DEFAULT_INDEX.includes(p) && !p.startsWith('-'));
    const found = await Promise.all(typed.map(p => search(`/${encodeURIComponent(p)}/_search?${options}`, { size: 0 })));
    const unmatched = typed.filter((_, i) => (found[i].body?._shards as { total?: number } | undefined)?.total === 0);
    if (unmatched.length) warn('INDEX_NOT_FOUND', `No index matches ${unmatched.join(', ')}. Check the spelling.`);
  }

  if (language === 'ESQL') {
    // A pipe on a new line still works when the query ends in a // comment.
    const pipe = (suffix: string) => search('/_query', { query: `${query.trim()}\n${suffix}`, filter: range });
    const [count, sample] = await Promise.all([pipe('| STATS optimus_hits = COUNT(*)'), pipe(`| LIMIT ${SAMPLE_SIZE}`)]);
    const bad = [sample, count].find(r => r.status !== 200);
    if (bad) return fail(mapElasticError(bad.status, bad.body, language));
    const columns = ((sample.body.columns ?? []) as { name: string }[]).map(c => c.name);
    if (columns[0] === '<no-fields>') return fail(NO_INDEX);
    out.validationPassed = true;
    out.hitCount = Number((count.body.values as unknown[][])?.[0]?.[0] ?? 0);
    out.sample = ((sample.body.values ?? []) as unknown[][]).map(values => sampleRow(Object.fromEntries(columns.map((c, i) => [c, values[i]]))));
    if (count.body.is_partial || sample.body.is_partial) warn('PARTIAL_RESULTS', 'Some shards did not answer, so the count may be too low.');
    if (/\|\s*(INLINE\s+)?STATS\b/i.test(query)) {
      warn('AGGREGATED_OVER_WINDOW', `This query groups events, so it was evaluated once over all ${windowDays} days. The live rule only sees its own search window, so limits in the query are reached less often there.`);
    }
    const entity = ENTITY_FIELDS.find(f => columns.includes(f)) ?? null;
    out.breakdown.entityColumn = entity;
    const [days, entities] = await Promise.all([
      columns.includes('@timestamp') ? pipe('| STATS optimus_hits = COUNT(*) BY optimus_day = BUCKET(@timestamp, 1 day)\n| SORT optimus_day') : null,
      entity ? pipe(`| STATS optimus_hits = COUNT(*) BY optimus_entity = \`${entity}\`\n| SORT optimus_hits DESC\n| LIMIT 10`) : null,
    ]);
    if (days?.status === 200) out.breakdown.overTime = fillDays(((days.body.values ?? []) as unknown[][]).filter(v => v[1]).map(v => ({ date: String(v[1]), hits: Number(v[0]) })));
    if (entities?.status === 200) out.breakdown.byEntity = ((entities.body.values ?? []) as unknown[][]).map(v => ({ name: String(v[1] ?? '(unknown)'), hits: Number(v[0]) }));
    return out;
  }

  if (language === 'EQL') {
    const overrides = Object.fromEntries(['event_category_override', 'timestamp_field', 'tiebreaker_field']
      .filter(key => rule?.[key]).map(key => [key === 'event_category_override' ? 'event_category_field' : key, rule![key]]));
    const body = { ...overrides, query, filter: { bool: { filter: [range, ...saved.filter], must_not: saved.must_not } } };
    // Only the fields the breakdown needs, so a thousand events stay small.
    const fields = ['@timestamp', ...ENTITY_FIELDS].flatMap(f => [`hits.events._source.${f}`, `hits.sequences.events._source.${f}`]);
    const [count, sample] = await Promise.all([
      search(`/${index}/_eql/search?${options}&filter_path=hits.total,is_partial,shard_failures,error,${fields.join(',')}`, { ...body, size: EQL_MAX_HITS }),
      search(`/${index}/_eql/search?${options}`, { ...body, size: SAMPLE_SIZE }),
    ]);
    const bad = [sample, count].find(r => r.status !== 200);
    if (bad) return fail(mapElasticError(bad.status, bad.body, language));
    type EqlHits = { total?: { value?: number }; events?: { _source?: Row }[]; sequences?: { events?: { _source?: Row }[] }[] };
    // A sequence raises one alert, so it counts once, at the time of its last event.
    const sources = (hits: EqlHits) => hits.sequences ? hits.sequences.map(s => s.events?.at(-1)?._source) : (hits.events ?? []).map(e => e._source);
    const hits = (count.body.hits ?? {}) as EqlHits;
    out.validationPassed = true;
    out.hitCount = Number(hits.total?.value ?? 0);
    out.sample = sources((sample.body.hits ?? {}) as EqlHits).filter(Boolean).map(sampleRow);
    if (count.body.is_partial || count.body.shard_failures) warn('PARTIAL_RESULTS', 'Some shards did not answer, so the count may be too low.');
    if (out.hitCount >= EQL_MAX_HITS) warn('COUNT_CAPPED', `EQL counts stop at ${EQL_MAX_HITS.toLocaleString('en-US')}. The real number is this or higher, and the charts cover only these matches.`);
    const rows = sources(hits);
    out.breakdown.overTime = fillDays(tally(rows.map(r => { const t = get(r, '@timestamp'); return t ? `${new Date(t as string).toISOString().slice(0, 10)}T00:00:00.000Z` : null; }))
      .map(({ name, hits: n }) => ({ date: name, hits: n })));
    const entity = ENTITY_FIELDS.find(f => rows.some(r => get(r, f) !== undefined)) ?? null;
    out.breakdown.entityColumn = entity;
    if (entity) out.breakdown.byEntity = tally(rows.map(r => get(r, entity))).slice(0, 10);
    return out;
  }

  // Lucene options match what the detection engine sends.
  const clause = language === 'Kuery' ? { kql: { query } } : { query_string: { query, analyze_wildcard: true } };
  const bool = { filter: [clause, range, ...saved.filter], must_not: saved.must_not };
  const path = `/${index}/_search?${options}`;
  const [main, entities] = await Promise.all([
    search(path, {
      size: SAMPLE_SIZE, track_total_hits: true, query: { bool }, sort: [{ '@timestamp': { order: 'desc', unmapped_type: 'date' } }],
      aggs: { days: { date_histogram: { field: '@timestamp', calendar_interval: 'day', min_doc_count: 0 } } },
    }),
    // Separate, because one index that maps a field as text fails its shards and would lower the count.
    search(path, { size: 0, query: { bool }, aggs: Object.fromEntries(ENTITY_FIELDS.map(field => [field, { terms: { field, size: 10 } }])) }),
  ]);
  if (main.status !== 200) return fail(mapElasticError(main.status, main.body, language));
  const shards = main.body._shards as { total?: number; failed?: number } | undefined;
  if (shards?.total === 0) return fail(NO_INDEX);
  type Buckets = Record<string, { buckets?: { key: unknown; key_as_string?: string; doc_count: number }[] }>;
  const hits = main.body.hits as { total?: { value?: number }; hits?: { _source?: Row }[] };
  out.validationPassed = true;
  out.hitCount = Number(hits?.total?.value ?? 0);
  out.sample = (hits?.hits ?? []).map(h => sampleRow(h._source));
  if (shards?.failed || main.body.timed_out) warn('PARTIAL_RESULTS', 'Some shards did not answer, so the count may be too low.');
  if (rule?.type === 'threshold') warn('THRESHOLD_COUNTS_EVENTS', 'This is a threshold rule. The count shows matching events, not alerts.');
  out.breakdown.overTime = ((main.body.aggregations as Buckets | undefined)?.days?.buckets ?? []).map(b => ({ date: String(b.key_as_string), hits: b.doc_count }));
  if (entities.status === 200) {
    const found = entities.body.aggregations as Buckets | undefined;
    const entity = ENTITY_FIELDS.find(f => found?.[f]?.buckets?.length) ?? null;
    out.breakdown.entityColumn = entity;
    if (entity) out.breakdown.byEntity = found![entity].buckets!.map(b => ({ name: String(b.key), hits: b.doc_count }));
  }
  return out;
}
