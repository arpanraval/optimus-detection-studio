import { describe, expect, it, vi } from 'vitest';
import { cleanIndexPatterns, elasticFilterClauses, fillDays, mapElasticError, orderElasticFields, runElasticPreflight, selectElasticQuery } from '../siem-elastic-preflight';

const ok = (body: Record<string, unknown>) => ({ status: 200, body });
const hits = (value: number, extra = {}) => ok({ _shards: { total: 1, failed: 0 }, hits: { total: { value }, hits: [] }, ...extra });

describe('selectElasticQuery', () => {
  const queries = [{ id: 'k', language: 'KQL', query: 'DeviceEvents' }, { id: 'e', language: 'EQL', query: 'process where true' },
    { id: 's', language: 'ES|QL', query: 'FROM logs-*' }];
  it('never treats Microsoft KQL as Elastic KQL and picks the first Elastic query, as a deploy does', () => {
    expect(selectElasticQuery({ queries })).toEqual({ language: 'EQL', query: 'process where true' });
    expect(selectElasticQuery({ queries: queries.slice(0, 1) })).toBeNull();
  });
  it('uses the tracked query even when another comes first', () => {
    expect(selectElasticQuery({ queries }, ['s'])).toEqual({ language: 'ESQL', query: 'FROM logs-*' });
    expect(() => selectElasticQuery({ queries }, ['gone'])).toThrow(/missing or its language changed/);
    expect(() => selectElasticQuery({ queries }, ['e', 's'])).toThrow(/multiple queries/);
  });
  it('falls back to the single legacy query', () => {
    expect(selectElasticQuery({ queryLanguage: 'Lucene', detectionQuery: 'a:1' })).toEqual({ language: 'Lucene', query: 'a:1' });
  });
});

describe('elasticFilterClauses', () => {
  it('keeps negation, skips disabled filters and reads the older inline form', () => {
    expect(elasticFilterClauses([
      { meta: { negate: true }, query: { match_phrase: { 'user.name': 'svc' } }, $state: { store: 'appState' } },
      { meta: { disabled: true }, query: { match_all: {} } },
      { meta: {}, exists: { field: 'host.name' } },
    ])).toEqual({ must_not: [{ match_phrase: { 'user.name': 'svc' } }], filter: [{ exists: { field: 'host.name' } }] });
  });
});

describe('runElasticPreflight', () => {
  it('searches the rule\'s own indices with its filters, and counts events for a threshold rule', async () => {
    const search = vi.fn().mockResolvedValueOnce(hits(12, { aggregations: { days: { buckets: [{ key: 1, key_as_string: '2026-12-01T00:00:00.000Z', doc_count: 12 }] } } }))
      .mockResolvedValueOnce(ok({ aggregations: { 'user.name': { buckets: [{ key: 'bob', doc_count: 12 }] } } }));
    const result = await runElasticPreflight(search, 'a: 1', 'Kuery', 7, { rule_id: 'r', type: 'threshold', index: ['logs-a*', 'logs-b'],
      filters: [{ meta: { negate: true }, query: { term: { x: 1 } } }], exceptions_list: [{ id: '1' }] });
    const [path, body] = search.mock.calls[0];
    expect(path).toContain('/logs-a*,logs-b/_search');
    expect(body.query.bool.filter[0]).toEqual({ kql: { query: 'a: 1' } });
    expect(body.query.bool.filter[1].range['@timestamp'].gte).toBe('now-7d');
    expect(body.query.bool.must_not).toEqual([{ term: { x: 1 } }]);
    expect(result).toMatchObject({ status: 'success', hitCount: 12, breakdown: { entityColumn: 'user.name', byEntity: [{ name: 'bob', hits: 12 }] } });
    expect(result.schemaWarnings.map(w => w.code)).toEqual(['EXCEPTIONS_NOT_APPLIED', 'THRESHOLD_COUNTS_EVENTS']);
  });

  it('fails instead of reporting zero when no index matches', async () => {
    const empty = ok({ _shards: { total: 0 }, hits: { total: { value: 0 }, hits: [] } });
    expect(await runElasticPreflight(async () => empty, 'a:1', 'Lucene', 7, null)).toMatchObject({ validationPassed: false, hitCount: null, status: 'query_error' });
    const esql = ok({ columns: [{ name: '<no-fields>' }], values: [] });
    expect(await runElasticPreflight(async () => esql, 'FROM nope-*', 'ESQL', 7, null)).toMatchObject({ validationPassed: false, hitCount: null });
  });

  it('names a typed index pattern that matches nothing, and leaves the defaults alone', async () => {
    const search = vi.fn(async (path: string) => path.startsWith('/typo-*/') ? ok({ _shards: { total: 0 } }) : hits(3));
    const result = await runElasticPreflight(search, 'a:1', 'Lucene', 7, { index: ['logs-*', 'typo-*'] });
    expect(result).toMatchObject({ status: 'success', hitCount: 3 });
    expect(result.schemaWarnings).toEqual([{ code: 'INDEX_NOT_FOUND', message: 'No index matches typo-*. Check the spelling.' }]);
    expect(search.mock.calls.some(([path]) => path.startsWith('/logs-*/'))).toBe(false);
  });

  it('cleans typed index patterns and refuses anything that could change the request path', () => {
    expect(cleanIndexPatterns([' logs-* ', '', 'logs-*', '-logs-old*'])).toEqual(['logs-*', '-logs-old*']);
    expect(cleanIndexPatterns(undefined)).toEqual([]);
    for (const bad of ['a/_search', 'a?b', 'a b', 'a,b']) expect(() => cleanIndexPatterns([bad])).toThrow(/not valid/);
  });

  it('keeps the count when only the entity breakdown fails', async () => {
    const search = vi.fn().mockResolvedValueOnce(hits(3)).mockResolvedValueOnce({ status: 400, body: {} });
    expect(await runElasticPreflight(search, 'a:1', 'Lucene', 7, null)).toMatchObject({ status: 'success', hitCount: 3, breakdown: { entityColumn: null } });
  });

  it('says when an EQL count is only a minimum, and counts a sequence once', async () => {
    const sequences = [{ events: [{ _source: { '@timestamp': '2026-12-01T01:00:00Z', host: { name: 'a' } } }, { _source: { '@timestamp': '2026-12-02T01:00:00Z', host: { name: 'a' } } }] }];
    const result = await runElasticPreflight(async () => ok({ hits: { total: { value: 1000 }, sequences } }), 'sequence ...', 'EQL', 7, null);
    expect(result.schemaWarnings.map(w => w.code)).toEqual(['COUNT_CAPPED']);
    expect(result.breakdown.overTime).toEqual([{ date: '2026-12-02T00:00:00.000Z', hits: 1 }]);
  });

  it('warns that a grouped ES|QL query ran once over the whole window', async () => {
    const search = async (_: string, body: Record<string, unknown>) => String(body.query).endsWith('LIMIT 25')
      ? ok({ columns: [{ name: 'host.name' }, { name: 'c' }], values: [['a', 9]] }) : ok({ columns: [], values: [[1, 'a']] });
    const result = await runElasticPreflight(search, 'FROM logs-* | STATS c = COUNT(*) BY host.name', 'ESQL', 30, null);
    expect(result).toMatchObject({ hitCount: 1, sample: [{ 'host.name': 'a', c: 9 }] });
    expect(result.schemaWarnings.map(w => w.code)).toEqual(['AGGREGATED_OVER_WINDOW']);
  });
});

it('puts the useful fields first whatever order the database returns', () => {
  expect(orderElasticFields(['tags', 'event.id', 'process.name', '@timestamp'])).toEqual(['@timestamp', 'process.name', 'tags', 'event.id']);
});

it('keeps days without matches in the chart', () => {
  expect(fillDays([{ date: '2026-12-03T00:00:00.000Z', hits: 2 }, { date: '2026-12-01T00:00:00.000Z', hits: 1 }]).map(d => d.hits)).toEqual([1, 0, 2]);
  expect(fillDays([])).toEqual([]);
});

describe('mapElasticError', () => {
  it('separates access, availability and query problems', () => {
    expect(mapElasticError(401, {}, 'EQL').status).toBe('permission_denied');
    expect(mapElasticError(403, {}, 'EQL').status).toBe('permission_denied');
    expect(mapElasticError(429, {}, 'EQL').status).toBe('connection_error');
    expect(mapElasticError(400, { error: { root_cause: [{ reason: 'Found 1 problem\nline 1:15: Unknown column [x]' }] } }, 'EQL').message)
      .toBe('Query error: line 1:15: Unknown column [x]');
  });
});
