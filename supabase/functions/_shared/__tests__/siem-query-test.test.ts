import { afterEach, describe, expect, it, vi } from 'vitest';
import { CrowdStrikeQueryError, runCrowdStrikeFinetuneQuery } from '../crowdstrike-finetune-query';
import { isTestableProvider, testSiemQuery, type TestableProvider } from '../siem-query-test';

const TOKEN = 'token-value-9f8e7d';
const app = { clientId: 'client-id-value', clientSecret: 'client-secret-value' };
const PROVIDERS: Record<
  TestableProvider,
  { config: Record<string, unknown>; credentials: Record<string, string>; language: string; query: string }
> = {
  defender_xdr: { config: { tenantId: 'tenant' }, credentials: app, language: 'KQL', query: 'DeviceEvents' },
  sentinel: {
    config: { tenantId: 'tenant', subscriptionId: 'sub', resourceGroup: 'rg', workspaceName: 'ws' },
    credentials: app,
    language: 'KQL',
    query: 'SecurityEvent',
  },
  crowdstrike: {
    config: { baseUrl: 'https://api.crowdstrike.com' },
    credentials: app,
    language: 'CQL',
    query: '#event_simpleName=ProcessRollup2',
  },
  elastic: {
    config: { elasticsearchUrl: 'https://es.example.com' },
    credentials: { apiKey: 'api-key-value' },
    language: 'EQL',
    query: 'process where true',
  },
};
const ALL = Object.keys(PROVIDERS) as TestableProvider[];
const KQL = ['defender_xdr', 'sentinel'] as const;

type Call = { url: string; method: string; body: string; signal?: AbortSignal | null };
type Reply = Response | Promise<Response>;
const reply = (body: unknown, status = 200) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
const never = () => new Promise<Response>(() => {});
const isToken = (url: string) => /oauth2/.test(url);

/** Answers the token request itself and passes every other request to `siem`. */
function stubFetch(
  siem: (call: Call, index: number) => Reply,
  token: () => Reply = () => reply({ access_token: TOKEN }),
) {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      if (isToken(String(url))) return token();
      const call = {
        url: String(url),
        method: init.method ?? 'GET',
        body: String(init.body ?? ''),
        signal: init.signal,
      };
      calls.push(call);
      return siem(call, calls.length - 1);
    }),
  );
  return calls;
}

const run = (provider: TestableProvider, extra: Partial<Parameters<typeof testSiemQuery>[0]> = {}) =>
  testSiemQuery({ provider, windowDays: 30, ...PROVIDERS[provider], ...extra });

/** A healthy SIEM that finds `hits` events. CrowdStrike job ids are the kind of query they run. */
function healthy(
  provider: TestableProvider,
  hits: number,
  overrides: Partial<Record<'count' | 'sample', () => Reply>> = {},
) {
  return (call: Call): Reply => {
    if (provider === 'elastic') {
      const kind = JSON.parse(call.body).size === 25 ? 'sample' : 'count';
      if (overrides[kind]) return overrides[kind]();
      const events = hits ? [{ _source: { '@timestamp': '2026-12-01T00:00:00Z', host: { name: 'pc1' } } }] : [];
      return reply({ hits: { total: { value: hits }, events } });
    }
    if (provider === 'crowdstrike') {
      if (call.method === 'DELETE') return reply('');
      if (call.method === 'POST') return reply({ id: call.body.includes('count(as=hit_count)') ? 'count' : 'sample' });
      const kind = call.url.endsWith('/count') ? 'count' : 'sample';
      if (overrides[kind]) return overrides[kind]();
      return reply({
        done: true,
        events: kind === 'count' ? [{ hit_count: String(hits) }] : hits ? [{ ComputerName: 'pc1' }] : [],
      });
    }
    const query: string = JSON.parse(call.body).query ?? JSON.parse(call.body).Query;
    const kind = query.endsWith('| count') ? 'count' : query.endsWith('| take 25') ? 'sample' : 'probe';
    if (kind !== 'probe' && overrides[kind]) return overrides[kind]();
    const time = provider === 'sentinel' ? 'TimeGenerated' : 'Timestamp';
    const row: Record<string, unknown> =
      kind === 'count' ? { Count: hits } : { [time]: '2026-12-01T00:00:00Z', DeviceName: 'pc1' };
    const rows = kind === 'count' || hits ? [row] : [];
    if (provider === 'defender_xdr')
      return reply({ schema: Object.keys(row).map((name) => ({ name, type: 'string' })), results: rows });
    return reply({
      tables: [
        {
          name: 'PrimaryResult',
          columns: Object.keys(row).map((name) => ({ name, type: 'string' })),
          rows: rows.map((r) => Object.values(r)),
        },
      ],
    });
  };
}

const kqlError = (message: string, code = 'BadRequest') => ({ error: { code, message } });
const laError = (message: string) => ({
  error: {
    code: 'BadArgumentError',
    message: 'The request had some invalid properties',
    innererror: {
      code: 'SemanticError',
      message: 'A semantic error occurred.',
      innererror: { code: 'SEM0100', message },
    },
  },
});
const esError = (type: string, reason: string) => ({
  error: { type, reason, root_cause: [{ type, reason }] },
  status: 400,
});
/** One rejected query, in the shape each SIEM uses. */
const rejection = (provider: TestableProvider, message: string) =>
  provider === 'sentinel'
    ? laError(message)
    : provider === 'defender_xdr'
      ? kqlError(message)
      : provider === 'crowdstrike'
        ? { errors: [{ code: 400, message }] }
        : esError('parsing_exception', message);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('knows which SIEMs it can test', () => {
  expect(ALL.every(isTestableProvider)).toBe(true);
  for (const other of ['splunk', 'chronicle', '', 'toString']) expect(isTestableProvider(other)).toBe(false);
});

describe.each(ALL)('testSiemQuery on %s', (provider) => {
  it('passes a query with matches', async () => {
    stubFetch(healthy(provider, 14));
    const result = await run(provider);
    expect(result).toMatchObject({
      status: 'passed',
      reason: null,
      hitCount: 14,
      countIsMinimum: false,
      errorMessage: null,
      errorGuidance: null,
      missingName: null,
      run: { status: 'success', validationPassed: true, windowApplied: true },
    });
    expect(result.run.sample).toHaveLength(1);
  });

  it('passes a query with no matches', async () => {
    stubFetch(healthy(provider, 0));
    expect(await run(provider)).toMatchObject({
      status: 'passed',
      reason: null,
      hitCount: 0,
      run: { status: 'success', sample: [] },
    });
  });

  it("reports a syntax error in the SIEM's own words", async () => {
    stubFetch(() => reply(rejection(provider, "Query could not be parsed at 'wher' on line [1,5]"), 400));
    const result = await run(provider);
    expect(result).toMatchObject({
      status: 'query_error',
      reason: null,
      hitCount: null,
      missingName: null,
      run: { status: 'query_error' },
    });
    expect(result.errorMessage).toContain("Query could not be parsed at 'wher' on line [1,5]");
  });

  it('keeps a syntax error that mentions access words or a timeout field a query error', async () => {
    const text = "Syntax error near 'privilege': invalid token 'expired' or field 'timeout'";
    stubFetch(() => reply(rejection(provider, text), 400));
    expect(await run(provider)).toMatchObject({ status: 'query_error', errorMessage: text });
  });

  it.each([401, 403])('says access was denied on HTTP %i', async (status) => {
    stubFetch(() => reply(rejection(provider, 'no'), status));
    expect(await run(provider)).toMatchObject({
      status: 'not_tested',
      reason: 'access_denied',
      hitCount: null,
      run: { status: 'permission_denied' },
    });
  });

  it.each([429, 503])('says the SIEM could not be reached on HTTP %i', async (status) => {
    vi.useFakeTimers(); // Defender waits before it retries a 429
    stubFetch(() => reply(rejection(provider, 'try later'), status));
    const pending = run(provider);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await pending).toMatchObject({
      status: 'not_tested',
      reason: 'unreachable',
      run: { status: 'connection_error' },
    });
  });

  it('says the SIEM could not be reached when the request fails', async () => {
    stubFetch(() => Promise.reject(new TypeError('fetch failed')));
    expect(await run(provider)).toMatchObject({ status: 'not_tested', reason: 'unreachable' });
  });

  it('never blames the query for HTTP 404 and shows what the SIEM said', async () => {
    stubFetch(() => reply(rejection(provider, 'The workspace could not be found'), 404));
    const result = await run(provider);
    expect(result).toMatchObject({ status: 'not_tested', reason: 'unreachable' });
    expect(result.errorGuidance).toContain('The workspace could not be found');
  });

  it.each(['', '<html><body>Bad Request</body></html>'])(
    'never blames the query for a refusal without a reason: %j',
    async (body) => {
      stubFetch(() => reply(body, 400));
      expect(await run(provider)).toMatchObject({ status: 'not_tested', reason: 'unreachable' });
    },
  );

  it('never blames the query for a page that is not a query result', async () => {
    stubFetch(() => reply('<html>Sign in</html>'));
    expect(await run(provider)).toMatchObject({ status: 'not_tested', reason: 'unreachable', hitCount: null });
  });

  it('never blames the query for a result that is too large', async () => {
    const huge = reply('x'.repeat(5_000_001));
    // The CrowdStrike client has no size limit, so its version of this case is an unreadable answer.
    stubFetch(() => huge.clone());
    const result = await run(provider);
    expect(result).toMatchObject({ status: 'not_tested', reason: 'unreachable' });
    expect(result.errorGuidance).toBeTruthy();
    if (provider !== 'crowdstrike') expect(result.errorMessage).toContain('too large');
  });

  it.each([
    'Query execution has exceeded the allowed limits (80DA0003).',
    'The query exceeded the allowed resources.',
    'Query execution lacks memory resources to complete.',
    'The request timed out.',
  ])('calls it a timeout when the SIEM says: %s', async (text) => {
    stubFetch(() => reply(rejection(provider, text), 400));
    const result = await run(provider);
    expect(result).toMatchObject({ status: 'not_tested', reason: 'timeout', run: { status: 'timeout' } });
    expect(result.errorGuidance).toContain(text);
  });

  it('gives up on a query that never answers', async () => {
    stubFetch(never);
    // Elastic has no sign-in step, so there this silence is all that is known of it.
    expect(await run(provider, { timeoutMs: 50 })).toMatchObject(
      provider === 'elastic'
        ? { status: 'not_tested', reason: 'unreachable', run: { status: 'connection_error' } }
        : { status: 'not_tested', reason: 'timeout', run: { status: 'timeout' } },
    );
  });

  it.each([
    ['is rejected', () => reply({}, 500)],
    ['fails to connect', () => Promise.reject(new TypeError('fetch failed'))],
    ['never answers', never],
  ])('still passes when only the sample %s', async (_, sample) => {
    stubFetch(healthy(provider, 14, { sample }));
    expect(await run(provider, { timeoutMs: 200 })).toMatchObject({
      status: 'passed',
      reason: null,
      hitCount: 14,
      errorMessage: null,
      run: { status: 'success', validationPassed: true, sample: [] },
    });
  });

  it('does not run a query written in another language', async () => {
    const calls = stubFetch(healthy(provider, 1));
    expect(await run(provider, { language: 'Sigma' })).toMatchObject({
      status: 'not_tested',
      reason: 'unsupported_siem',
    });
    expect(calls).toHaveLength(0);
  });

  it('never returns a credential or token', async () => {
    const secrets = [...Object.values(PROVIDERS[provider].credentials), ...(provider === 'elastic' ? [] : [TOKEN])];
    for (const status of [200, 400, 401, 404, 503]) {
      vi.useFakeTimers();
      stubFetch(() => reply(rejection(provider, `bad: ${secrets.join(' ')}`), status));
      const pending = run(provider);
      await vi.advanceTimersByTimeAsync(10_000);
      const text = JSON.stringify(await pending);
      for (const secret of secrets) expect(text).not.toContain(secret);
    }
  });

  it('writes plain text without the old name of this check', async () => {
    for (const status of [400, 401, 403, 404, 503]) {
      stubFetch(() => reply(rejection(provider, 'Something is wrong'), status));
      const { errorMessage, errorGuidance } = await run(provider);
      expect(errorGuidance).toBeTruthy();
      expect(`${errorMessage} ${errorGuidance}`).not.toMatch(/pre-?flight/i);
    }
  });
});

describe.each(['defender_xdr', 'sentinel', 'crowdstrike'] as const)('sign-in on %s', (provider) => {
  it.each([400, 401])('says access was denied when the token request fails with %i', async (status) => {
    const calls = stubFetch(healthy(provider, 1), () =>
      reply({ error: 'invalid_client', error_description: app.clientSecret }, status),
    );
    const result = await run(provider);
    expect(result).toMatchObject({
      status: 'not_tested',
      reason: 'access_denied',
      run: { status: 'permission_denied' },
    });
    expect(JSON.stringify(result)).not.toContain(app.clientSecret);
    expect(calls).toHaveLength(0);
  });

  it.each([429, 503])('says the SIEM could not be reached when the token request fails with %i', async (status) => {
    stubFetch(healthy(provider, 1), () => reply({}, status));
    expect(await run(provider)).toMatchObject({ status: 'not_tested', reason: 'unreachable' });
  });

  it('handles a token request that is refused by the network or never answers', async () => {
    stubFetch(healthy(provider, 1), () => Promise.reject(new TypeError('fetch failed')));
    expect(await run(provider)).toMatchObject({ status: 'not_tested', reason: 'unreachable' });
    stubFetch(healthy(provider, 1), never);
    const silent = await run(provider, { timeoutMs: 50 });
    expect(silent).toMatchObject({ status: 'not_tested', reason: 'unreachable', run: { status: 'connection_error' } });
    expect(silent.errorMessage).toMatch(/did not answer$/);
  });
});

it.each([
  ['defender_xdr', { config: {} }],
  ['sentinel', { config: { tenantId: 'tenant' } }],
  ['crowdstrike', { config: {} }],
  ['crowdstrike', { config: { baseUrl: 'https://api.crowdstrike.com', repository: '../other' } }],
  ['defender_xdr', { credentials: {} }],
  ['elastic', { credentials: {} }],
] as const)('reports an incomplete %s connection without calling anything: %j', async (provider, extra) => {
  const calls = stubFetch(healthy(provider, 1));
  const result = await run(provider, extra);
  expect(result).toMatchObject({ status: 'not_tested', reason: 'no_connection' });
  expect(result.errorGuidance).toContain('connection settings');
  expect(calls).toHaveLength(0);
});

describe.each(KQL)('KQL on %s', (provider) => {
  const refuse = (message: string) =>
    stubFetch(() => reply(provider === 'sentinel' ? laError(message) : kqlError(message), 400));

  it('names the table the SIEM does not have', async () => {
    const text = "'where' operator: Failed to resolve table or column expression named 'SigninLogs'";
    refuse(text);
    expect(await run(provider)).toMatchObject({
      status: 'missing_data',
      reason: null,
      missingName: 'SigninLogs',
      errorMessage: text,
      hitCount: null,
      run: { status: 'query_error' },
    });
  });

  it('calls an unknown field a query error', async () => {
    refuse("'where' operator: Failed to resolve scalar expression named 'Foo'");
    expect(await run(provider)).toMatchObject({ status: 'query_error', missingName: null });
  });

  it('runs only the probe, count and sample', async () => {
    const calls = stubFetch(healthy(provider, 14));
    await run(provider);
    expect(calls).toHaveLength(3);
  });

  it('keeps what the probe proved when the count fails', async () => {
    stubFetch(healthy(provider, 14, { count: () => reply({}, 503) }));
    expect(await run(provider)).toMatchObject({
      status: 'not_tested',
      reason: 'unreachable',
      hitCount: null,
      run: { validationPassed: true },
    });
  });
});

it("passes Defender's missing column notes on as warnings", async () => {
  stubFetch(healthy('defender_xdr', 14));
  const result = await run('defender_xdr');
  expect(result.warnings).toEqual(result.run.schemaWarnings.map((w) => w.message));
  expect(result.warnings.join()).toContain('ReportId');
});

it('never blames the query for a partial Sentinel result', async () => {
  stubFetch(() =>
    reply({
      tables: [],
      error: { code: 'PartialError', message: 'There were some errors when processing your query.' },
    }),
  );
  const result = await run('sentinel');
  expect(result).toMatchObject({ status: 'not_tested', reason: 'unreachable' });
  expect(result.errorGuidance).toContain('There were some errors when processing your query.');
});

it.each([
  [
    'sentinel',
    { error: { code: 'InsufficientAccessError', message: 'The provided credentials have insufficient access' } },
  ],
  ['defender_xdr', { error: { code: 'Forbidden', message: 'Missing application roles' } }],
  ['crowdstrike', { errors: [{ code: 403, message: 'access denied, authorization failed' }] }],
  ['elastic', esError('security_exception', 'action is unauthorized')],
] as const)('reads an access problem that %s reports with HTTP 400', async (provider, body) => {
  stubFetch(() => reply(body, 400));
  expect(await run(provider)).toMatchObject({ status: 'not_tested', reason: 'access_denied' });
});

it('lets a slow Sentinel query use more than 30 seconds', async () => {
  const timeout = vi.spyOn(AbortSignal, 'timeout');
  stubFetch(healthy('sentinel', 1));
  await run('sentinel');
  expect(Math.max(...timeout.mock.calls.map(([ms]) => ms))).toBeGreaterThan(90_000);
  timeout.mockRestore();
});

it.each(ALL)('calls a dropped connection unreachable on %s, even when its text says it timed out', async (provider) => {
  const raw =
    'error sending request for url (https://siem.example.com/subscriptions/sub/resourceGroups/rg): ' +
    'client error (Connect): tcp connect error: Connection timed out (os error 110)';
  stubFetch(() => Promise.reject(new TypeError(raw)));
  const result = await run(provider);
  expect(result).toMatchObject({ status: 'not_tested', reason: 'unreachable', run: { status: 'connection_error' } });
  expect(JSON.stringify(result)).not.toMatch(/os error|resourceGroups|error sending/);
});

it.each(ALL)('keeps a typo on %s a query error when the SIEM quotes a query about timeouts', async (provider) => {
  for (const text of [
    'Failed to parse query [message:"connection timed out" AND (user.name:foo]',
    'Failed to parse query [message:"connection timed out AND host:[a TO b]]',
    "Unexpected 'timed out' near `limit exceeded`",
  ]) {
    stubFetch(() => reply(rejection(provider, text), 400));
    expect(await run(provider)).toMatchObject({ status: 'query_error', errorMessage: text });
  }
});

it.each(ALL)('still sees a limit on %s when the message also quotes names or has apostrophes', async (provider) => {
  for (const text of [
    "Query on 'DeviceEvents' exceeded the allowed limits [500000].",
    "The query couldn't finish: it exceeded the memory limit and wasn't completed.",
  ]) {
    stubFetch(() => reply(rejection(provider, text), 400));
    expect(await run(provider)).toMatchObject({ status: 'not_tested', reason: 'timeout' });
  }
});

it.each(ALL)('hides a secret that crosses the length limit of a message on %s', async (provider) => {
  const secret = PROVIDERS[provider].credentials.clientSecret ?? PROVIDERS[provider].credentials.apiKey;
  const text = `${'x'.repeat(495)}${secret}`;
  for (const body of provider === 'crowdstrike' ? [rejection(provider, text), text] : [rejection(provider, text)]) {
    for (const status of [400, 404]) {
      stubFetch(() => reply(body, status));
      const result = await run(provider);
      const shown = status === 400 ? result.errorMessage : result.errorGuidance;
      expect(shown).toHaveLength(500);
      expect(shown).not.toContain(secret.slice(0, 5));
    }
  }
});

it('cuts a long name of missing data, after hiding secrets in it', async () => {
  const secret = PROVIDERS.elastic.credentials.apiKey;
  stubFetch(() => reply(esError('verification_exception', `Unknown index [${'x'.repeat(495)}${secret}]`), 400));
  const { missingName } = await run('elastic');
  expect(missingName).toHaveLength(500);
  expect(missingName).not.toContain(secret.slice(0, 5));
});

it.each(ALL)('looks for a limit only at the start of a very long message on %s', async (provider) => {
  const text = `Syntax error ${'x'.repeat(5_000)} exceeded the allowed limits`;
  stubFetch(() => reply(rejection(provider, text), 400));
  expect(await run(provider)).toMatchObject({ status: 'query_error' });
});

it.each(KQL)('keeps an unknown column on %s a query error', async (provider) => {
  stubFetch(() => reply(rejection(provider, 'Unknown column [x]'), 400));
  expect(await run(provider)).toMatchObject({ status: 'query_error', missingName: null });
});

it('logs an unexpected error by name only', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  stubFetch(() => Promise.reject(new RangeError('private detail')));
  expect(await run('elastic')).toMatchObject({ status: 'not_tested', reason: 'unreachable' });
  expect(log).toHaveBeenCalledTimes(1);
  expect(log.mock.calls[0].join(' ')).toMatch(/elastic.*RangeError/);
  expect(log.mock.calls[0].join(' ')).not.toContain('private detail');
  log.mockClear();
  stubFetch(() => reply(rejection('elastic', 'bad query'), 400));
  await run('elastic');
  expect(log).not.toHaveBeenCalled();
  log.mockRestore();
});

it.each(['splunk', 'toString', undefined])('never throws for a SIEM it does not know: %s', async (provider) => {
  const calls = stubFetch(() => reply({}));
  const result = await testSiemQuery({
    ...PROVIDERS.elastic,
    provider: provider as TestableProvider,
    windowDays: 30,
  });
  expect(result).toMatchObject({ status: 'not_tested', reason: 'unsupported_siem' });
  expect(calls).toHaveLength(0);
});

describe('Elastic', () => {
  it.each([
    { statusCode: 400, error: 'Bad Request', message: 'Request must contain a kbn-xsrf header.' },
    { message: 'Invalid request' },
    { error: { message: 'Invalid request' } },
  ])('does not blame the query for a 400 from another server: %j', async (body) => {
    stubFetch(() => reply(body, 400));
    const result = await run('elastic');
    expect(result).toMatchObject({ status: 'not_tested', reason: 'unreachable' });
    expect(result.errorGuidance).toBe('Check the URL in the connection settings.');
  });

  it('reports no matching index as missing data', async () => {
    stubFetch(() => reply({ _shards: { total: 0 }, hits: { total: { value: 0 }, hits: [] } }));
    expect(await run('elastic', { language: 'Lucene', query: 'a:1' })).toMatchObject({
      status: 'missing_data',
      reason: null,
      hitCount: null,
      missingName: 'logs-*, filebeat-*, winlogbeat-*',
      run: { validationPassed: false },
    });
  });

  it('names the index an ES|QL query asked for', async () => {
    const esql = { language: 'ES|QL', query: 'FROM nope-* METADATA _id\n| LIMIT 5' };
    stubFetch(() => reply({ columns: [{ name: '<no-fields>' }], values: [] }));
    expect(await run('elastic', esql)).toMatchObject({ status: 'missing_data', missingName: 'nope-*' });
    stubFetch(() => reply(esError('verification_exception', 'Found 1 problem\nline 1:6: Unknown index [nope-*]'), 400));
    expect(await run('elastic', esql)).toMatchObject({ status: 'missing_data', missingName: 'nope-*' });
    stubFetch(() => reply(esError('index_not_found_exception', 'no such index [nope-a]'), 404));
    expect(await run('elastic', esql)).toMatchObject({ status: 'missing_data', missingName: 'nope-a' });
  });

  it('calls a field that no index has missing data', async () => {
    stubFetch(() => reply(esError('verification_exception', 'Found 1 problem\nline 1:15: Unknown column [x.y]'), 400));
    expect(await run('elastic')).toMatchObject({
      status: 'missing_data',
      reason: null,
      missingName: 'x.y',
      errorMessage: 'line 1:15: Unknown column [x.y]',
    });
  });

  it('calls a field that Elastic knows a better name for a typo', async () => {
    const text = 'line 1:15: Unknown column [proces.name], did you mean [process.name]?';
    stubFetch(() => reply(esError('verification_exception', `Found 1 problem\n${text}`), 400));
    expect(await run('elastic')).toMatchObject({ status: 'query_error', missingName: null, errorMessage: text });
  });

  it('names no index when Elastic only repeats its own placeholder', async () => {
    stubFetch(() => reply(esError('verification_exception', 'Found 1 problem\nline -1:-1: Unknown index [*,-*]'), 400));
    expect(await run('elastic')).toMatchObject({ status: 'missing_data', missingName: null });
  });

  it('calls a slow query a timeout when Elastic answered another request of the test', async () => {
    stubFetch(healthy('elastic', 1, { count: never }));
    expect(await run('elastic', { timeoutMs: 50 })).toMatchObject({ status: 'not_tested', reason: 'timeout' });
  });

  it('counts an ES|QL query', async () => {
    stubFetch((call) =>
      call.body.includes('optimus_hits')
        ? reply({ columns: [{ name: 'optimus_hits' }], values: [[14]] })
        : reply({ columns: [{ name: 'host.name' }], values: [['pc1']] }),
    );
    expect(await run('elastic', { language: 'ESQL', query: 'FROM logs-*' })).toMatchObject({
      status: 'passed',
      hitCount: 14,
      run: { sample: [{ 'host.name': 'pc1' }] },
    });
  });

  it('asks for the Elasticsearch address when the connection has none', async () => {
    const calls = stubFetch(healthy('elastic', 1));
    const result = await run('elastic', { config: { cloudId: 'x' } });
    expect(result).toMatchObject({ status: 'not_tested', reason: 'no_connection' });
    expect(result.errorGuidance).toContain('Add the Elasticsearch URL');
    expect(calls).toHaveLength(0);
  });

  it('says an EQL count of 1,000 is a minimum', async () => {
    stubFetch(healthy('elastic', 1000));
    const result = await run('elastic');
    expect(result).toMatchObject({ status: 'passed', hitCount: 1000, countIsMinimum: true });
    expect(result.warnings.join()).toContain('EQL counts stop at 1,000');
  });

  it('does not call an exact count of 1,000 in another language a minimum', async () => {
    stubFetch(() => reply({ _shards: { total: 1 }, hits: { total: { value: 1000 }, hits: [] } }));
    expect(await run('elastic', { language: 'Kuery', query: 'a:1' })).toMatchObject({
      hitCount: 1000,
      countIsMinimum: false,
    });
  });

  it('does not blame a KQL query for an Elasticsearch that is too old to run it', async () => {
    stubFetch(() => reply(esError('parsing_exception', 'unknown query [kql]'), 400));
    expect(await run('elastic', { language: 'Kuery', query: 'a:1' })).toMatchObject({
      status: 'not_tested',
      reason: 'unsupported_siem',
    });
  });
});

describe('CrowdStrike', () => {
  it('runs the count and the sample at the same time in search-all', async () => {
    const calls = stubFetch(healthy('crowdstrike', 14));
    await run('crowdstrike');
    expect(calls.slice(0, 2).map((c) => c.method)).toEqual(['POST', 'POST']);
    expect(calls.every((c) => c.url.includes('/repositories/search-all/'))).toBe(true);
    expect(calls.slice(0, 2).map((c) => JSON.parse(c.body).queryString.split('\n').pop())).toEqual([
      '| count(as=hit_count)',
      '| tail(25)',
    ]);
  });

  it('uses the configured repository', async () => {
    const calls = stubFetch(healthy('crowdstrike', 14));
    await run('crowdstrike', { config: { ...PROVIDERS.crowdstrike.config, repository: 'third-party' } });
    expect(calls.every((c) => c.url.includes('/repositories/third-party/'))).toBe(true);
  });

  it('reads an error the job reports while it runs', async () => {
    const job = (body: unknown) =>
      stubFetch(healthy('crowdstrike', 0, { count: () => reply(body), sample: () => reply(body) }));
    job({ errors: [{ message: 'Unknown function: foo' }] });
    expect(await run('crowdstrike')).toMatchObject({ status: 'query_error', errorMessage: 'Unknown function: foo' });
    job({ errors: [{}] });
    expect(await run('crowdstrike')).toMatchObject({ status: 'not_tested', reason: 'unreachable' });
    job({ cancelled: true });
    expect(await run('crowdstrike')).toMatchObject({ status: 'not_tested', reason: 'unreachable' });
  });

  it('cancels both jobs before it reports a timeout', async () => {
    vi.useFakeTimers();
    const running = () => reply({ done: false });
    const calls = stubFetch(healthy('crowdstrike', 0, { count: running, sample: running }));
    const pending = run('crowdstrike').then((result) => ({
      result,
      cancelled: calls.filter((c) => c.method === 'DELETE').map((c) => c.url.split('/').pop()),
    }));
    await vi.advanceTimersByTimeAsync(101_000);
    const { result, cancelled } = await pending;
    expect(result).toMatchObject({ status: 'not_tested', reason: 'timeout', run: { status: 'timeout' } });
    expect(result.errorMessage).not.toContain('60 second');
    expect(cancelled.sort()).toEqual(['count', 'sample']);
  });
});

describe('runCrowdStrikeFinetuneQuery errors', () => {
  const finetune = (timeoutMs?: number) =>
    runCrowdStrikeFinetuneQuery({
      baseUrl: 'https://api.crowdstrike.com',
      repository: 'search-all',
      token: TOKEN,
      query: 'x | count()',
      windowDays: 7,
      timeoutMs,
    }).catch((error) => error);
  const start = (poll: () => Reply) => (call: Call) => (call.method === 'POST' ? reply({ id: 'job' }) : poll());

  it.each([
    [
      () => reply('bad query', 400),
      'CrowdStrike query failed (400): bad query',
      { kind: 'http', httpStatus: 400, body: 'bad query' },
    ],
    [() => reply({}), 'CrowdStrike did not return a query job ID.', { kind: 'http', httpStatus: 200 }],
    [
      start(() => reply('gone', 404)),
      'CrowdStrike query polling failed (404): gone',
      { kind: 'http', httpStatus: 404, body: 'gone' },
    ],
    [
      start(() => reply({ cancelled: true })),
      'CrowdStrike cancelled the query job.',
      { kind: 'cancelled', httpStatus: null },
    ],
    [
      start(() => reply({ errors: [{ message: 'Unknown function' }] })),
      'Unknown function',
      { kind: 'query', body: 'Unknown function' },
    ],
    [start(() => reply({ errors: [{}] })), 'CrowdStrike query failed.', { kind: 'query', body: '' }],
  ])('keeps the message fine-tuning shows (%#)', async (siem, message, fields) => {
    stubFetch(siem);
    const error = await finetune();
    expect(error).toBeInstanceOf(CrowdStrikeQueryError);
    expect(error.message).toBe(message);
    expect(error).toMatchObject(fields);
  });

  it('keeps the timeout message and cancels the job', async () => {
    const calls = stubFetch(start(() => reply({ done: false })));
    const error = await finetune(0);
    expect(error).toMatchObject({
      message: 'CrowdStrike query exceeded the 60 second fine-tuning limit.',
      kind: 'timeout',
      httpStatus: null,
    });
    expect(calls.map((c) => c.method)).toEqual(['POST', 'DELETE']);
  });
});
