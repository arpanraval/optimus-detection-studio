import { describe, expect, it } from 'vitest';
import { mapKqlError, newKqlOutcome, runKqlPreflight, type KqlResponse } from '../siem-kql-preflight';

const rows = (results: Record<string, unknown>[] = [], columns: string[] = []): KqlResponse => ({
  ok: true, httpStatus: 200, body: '', results, schema: columns.map(name => ({ name, type: 'string' })),
});
const failure = (httpStatus: number, body = ''): KqlResponse => ({ ok: false, httpStatus, body });

/** Records every query and answers in order, then with an empty success. */
function fake(...responses: KqlResponse[]) {
  const queries: string[] = [];
  const execute = async (query: string) => {
    queries.push(query);
    return responses[queries.length - 1] ?? rows();
  };
  return { queries, execute };
}

const QUERY = 'DeviceProcessEvents | where FileName == "a.exe"';
const COLUMNS = ['Timestamp', 'DeviceName', 'ReportId'];

describe('runKqlPreflight', () => {
  it('sends probe, count, sample, time and entity queries for Defender', async () => {
    const { queries, execute } = fake(
      rows([], COLUMNS), rows([{ Count: 3 }]), rows([{ DeviceName: 'pc1' }]),
      rows([{ Timestamp: '2026-12-01T00:00:00Z', Hits: 3 }]), rows([{ DeviceName: 'pc1', Hits: 3 }]),
    );
    const result = await runKqlPreflight(execute, QUERY, 7, 'defender_xdr');
    const windowed = `${QUERY}\n| where Timestamp > ago(7d)`;
    expect(queries).toEqual([
      `${QUERY}\n| take 1`,
      `${windowed}\n| count`,
      `${windowed}\n| take 25`,
      `${windowed}\n| summarize Hits = count() by bin(Timestamp, 1d)\n| order by Timestamp asc`,
      `${windowed}\n| summarize Hits = count() by DeviceName\n| top 10 by Hits`,
    ]);
    expect(result).toEqual({
      status: 'success', validationPassed: true, hitCount: 3, windowApplied: true, errorMessage: null, errorGuidance: null,
      schemaWarnings: [expect.objectContaining({ code: 'MISSING_DEVICEID' })], sample: [{ DeviceName: 'pc1' }],
      breakdown: {
        overTime: [{ date: '2026-12-01T00:00:00Z', hits: 3 }], byEntity: [{ name: 'pc1', hits: 3 }], entityColumn: 'DeviceName',
      },
    });
  });

  it('skips the breakdown queries when asked to', async () => {
    const { queries, execute } = fake(rows([], COLUMNS), rows([{ Count: 1 }]), rows([{ DeviceName: 'pc1' }]));
    const result = await runKqlPreflight(execute, QUERY, 7, 'defender_xdr', { breakdowns: false });
    expect(queries).toHaveLength(3);
    expect(queries[2]).toContain('| take 25');
    expect(result).toMatchObject({ status: 'success', hitCount: 1 });
    expect(result.breakdown).toEqual({ overTime: [], byEntity: [], entityColumn: null });
  });

  it('stops at a probe the SIEM rejects', async () => {
    const { queries, execute } = fake(failure(400, '{"error":{"message":"bad syntax"}}'));
    const result = await runKqlPreflight(execute, QUERY, 7, 'defender_xdr');
    expect(queries).toHaveLength(1);
    expect(result).toMatchObject({
      status: 'query_error', validationPassed: false, hitCount: null, windowApplied: false, errorMessage: 'Query error: bad syntax',
    });
  });

  it('keeps the probe result when the count fails', async () => {
    const { queries, execute } = fake(rows([], COLUMNS), failure(429));
    const result = await runKqlPreflight(execute, QUERY, 7, 'defender_xdr');
    expect(queries).toHaveLength(2);
    expect(result).toMatchObject({ status: 'connection_error', validationPassed: true, hitCount: null, windowApplied: true });
  });

  it('leaves what it already learned in the caller\'s outcome when a later query throws', async () => {
    const outcome = newKqlOutcome();
    const answers = [rows([], COLUMNS), rows([{ Count: 5 }])];
    const execute = async () => {
      const next = answers.shift();
      if (!next) throw new Error('PREFLIGHT_TIMEOUT');
      return next;
    };
    await expect(runKqlPreflight(execute, QUERY, 7, 'defender_xdr', { outcome })).rejects.toThrow('PREFLIGHT_TIMEOUT');
    expect(outcome).toMatchObject({ validationPassed: true, hitCount: 5, windowApplied: true });
  });

  it.each([`${QUERY};`, `${QUERY} // note`])('puts every operator on a new line after %s', async query => {
    const { queries, execute } = fake(rows([], COLUMNS));
    await runKqlPreflight(execute, query, 7, 'defender_xdr');
    const base = query.replace(/;$/, '');
    expect(queries).toHaveLength(5);
    for (const sent of queries) expect(sent.startsWith(`${base}\n| `)).toBe(true);
  });

  it('uses TimeGenerated for Sentinel and gives no schema warnings', async () => {
    const { queries, execute } = fake(rows([], ['TimeGenerated']), rows([{ Count: 0 }]));
    const result = await runKqlPreflight(execute, 'SecurityEvent', 14, 'sentinel');
    expect(queries[1]).toBe('SecurityEvent\n| where TimeGenerated > ago(14d)\n| count');
    expect(queries[3]).toContain('bin(TimeGenerated, 1d)');
    expect(result).toMatchObject({ status: 'success', windowApplied: true, schemaWarnings: [] });
  });

  it('marks Sentinel as windowed even without a TimeGenerated column', async () => {
    const { queries, execute } = fake(rows([], ['Computer']), rows([{ Count: 2 }]));
    const result = await runKqlPreflight(execute, 'SecurityEvent | distinct Computer', 14, 'sentinel');
    expect(queries[1]).toBe('SecurityEvent | distinct Computer\n| count');
    expect(result).toMatchObject({ windowApplied: true, schemaWarnings: [] });
  });

  it('warns when a Defender query has no ReportId', async () => {
    const { execute } = fake(rows([], ['Timestamp', 'DeviceName']));
    const result = await runKqlPreflight(execute, QUERY, 7, 'defender_xdr');
    expect(result.schemaWarnings.map(w => w.code)).toEqual(['MISSING_REPORTID', 'MISSING_DEVICEID']);
  });
});

describe('mapKqlError', () => {
  it.each(['defender_xdr', 'sentinel'] as const)('never calls an access problem or outage a query error for %s', provider => {
    for (const status of [401, 403]) expect(mapKqlError(provider, status, '').status).toBe('permission_denied');
    for (const status of [429, 500]) expect(mapKqlError(provider, status, '').status).toBe('connection_error');
  });

  it('treats a Sentinel request that never got an answer as a connection error', () => {
    expect(mapKqlError('sentinel', 0, 'fetch failed')).toMatchObject({ status: 'connection_error', message: 'Sentinel query failed' });
  });

  it('shows the deepest Sentinel error detail', () => {
    const body = JSON.stringify({ error: { message: 'The request had some invalid properties', innererror: {
      message: 'A semantic error occurred.',
      innererror: { message: "'where' operator: Failed to resolve column or scalar expression named 'Foo'" },
    } } });
    expect(mapKqlError('sentinel', 400, body)).toEqual({
      status: 'query_error',
      message: "Query error: 'where' operator: Failed to resolve column or scalar expression named 'Foo'",
      guidance: 'Check the query in this Sentinel workspace and verify that its tables are available.',
    });
  });

  it.each(['', '<html>Bad Request</html>', '{"error":{}}', 'null'])('keeps the plain Sentinel message for body %j', body => {
    expect(mapKqlError('sentinel', 400, body).message).toBe('Sentinel query failed');
  });
});
