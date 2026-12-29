import {
  CrowdStrikeQueryError, getCrowdStrikeToken, runCrowdStrikeFinetuneQuery,
} from './crowdstrike-finetune-query.ts';
import {
  buildCrowdStrikeQueries, isCrowdStrikeQueryRepository, parseCrowdStrikeCount,
} from './crowdstrike-preflight.ts';
import { getGraphToken, runHuntingQuery } from './defender-hunting.ts';
import { sentinelToken, runSentinelQuery } from './sentinel-query.ts';
import { elasticClient } from './siem-elastic-client.ts';
import {
  ELASTIC_DEFAULT_INDEX, ELASTIC_QUERY_LANGUAGES, EQL_MAX_HITS, runElasticPreflight, type ElasticSearch,
} from './siem-elastic-preflight.ts';
import { newKqlOutcome, runKqlPreflight, type KqlPreflightOutcome, type KqlProvider } from './siem-kql-preflight.ts';

/** Runs one query read-only in a connected SIEM and says whether it works there.
 *  `query_error` makes the caller rewrite the query, so it is used only when the SIEM itself says what is wrong
 *  with the query. Everything else that goes wrong is `not_tested`. */

export type TestableProvider = 'defender_xdr' | 'sentinel' | 'crowdstrike' | 'elastic';
export type SiemTestStatus = 'passed' | 'query_error' | 'missing_data' | 'not_tested';
export type SiemTestReason =
  | 'no_connection' | 'unsupported_siem' | 'no_permission' | 'unreachable' | 'access_denied' | 'timeout';

export interface SiemQueryTest {
  status: SiemTestStatus;
  reason: SiemTestReason | null;
  hitCount: number | null;
  countIsMinimum: boolean;
  errorMessage: string | null;
  errorGuidance: string | null;
  warnings: string[];
  /** The table, index or field the SIEM could not find. */
  missingName: string | null;
  run: {
    /** A value `detection_preflight_runs.status` allows. */
    status: string;
    validationPassed: boolean;
    windowApplied: boolean;
    schemaWarnings: { code: string; message: string }[];
    sample: Record<string, unknown>[];
    breakdown: unknown;
    durationMs: number;
  };
}

export interface SiemQueryTestArgs {
  provider: TestableProvider;
  config: Record<string, unknown>;
  credentials: Record<string, string>;
  query: string;
  language: string;
  windowDays: number;
  timeoutMs?: number;
}

const SIEMS: Record<TestableProvider, { name: string; languages: string[]; config: string[]; access: string }> = {
  defender_xdr: {
    name: 'Microsoft Defender XDR', languages: ['KQL'], config: ['tenantId'],
    access: 'Check the tenant ID, client ID and client secret. The app also needs the ThreatHunting.Read.All ' +
      'application permission with admin consent.',
  },
  sentinel: {
    name: 'Microsoft Sentinel', languages: ['KQL'],
    config: ['tenantId', 'subscriptionId', 'resourceGroup', 'workspaceName'],
    access: 'Check the tenant ID, client ID and client secret. The app also needs query access to this Log Analytics ' +
      'workspace.',
  },
  crowdstrike: {
    name: 'CrowdStrike', languages: ['CQL'], config: ['baseUrl'],
    access: 'Check the client ID, client secret and cloud region. The API client also needs read and write access to ' +
      'NGSIEM.',
  },
  elastic: {
    name: 'Elastic', languages: ELASTIC_QUERY_LANGUAGES, config: ['elasticsearchUrl'],
    access: 'Check that the API key or password is still valid and can read the indices this query searches.',
  },
};

export function isTestableProvider(provider: string): provider is TestableProvider {
  return Object.hasOwn(SIEMS, provider);
}

/** Why a query did not pass, in the words the user sees. */
class TestFailure extends Error {
  constructor(
    readonly status: Exclude<SiemTestStatus, 'passed'>, readonly reason: SiemTestReason | null,
    message: string, readonly guidance: string, readonly missingName: string | null = null,
  ) {
    super(message);
  }
}

const timedOut = (siemText = '') => new TestFailure('not_tested', 'timeout', 'The query took too long to run',
  siemText || 'Make the query more specific, then test it again.');
const unreachable = (message: string, guidance = 'Test the query again in a few minutes.') =>
  new TestFailure('not_tested', 'unreachable', message, guidance);
const tooLarge = (name: string) => unreachable(`The result from ${name} was too large to read`,
  'Return fewer columns or rows, then test the query again.');
const wrongElasticUrl = () => unreachable('The Elasticsearch URL did not return a query result',
  'Check the URL in the connection settings.');
const accessDenied = (provider: TestableProvider) =>
  new TestFailure('not_tested', 'access_denied', `${SIEMS[provider].name} refused access`, SIEMS[provider].access);
const missingData = (message: string, missingName: string | null) => new TestFailure('missing_data', null, message,
  'Check that this data is collected and that the connection can read it.', missingName);

/** What the SIEM said is wrong, uncut and unmasked. The deepest message is the specific one: Log Analytics nests it
 *  under `innererror` and Elastic under `root_cause`. */
function readError(body: unknown): { text: string; codes: string[] } {
  let parsed = body;
  if (typeof body === 'string') {
    try { parsed = JSON.parse(body); } catch {
      const plain = body.trim();
      return { text: plain.startsWith('<') ? '' : plain, codes: [] };
    }
  }
  const codes: string[] = [];
  let text = '';
  const visit = (value: unknown) => {
    const node = Array.isArray(value) ? value[0] : value;
    if (!node || typeof node !== 'object') return;
    for (const code of [node.code, node.type]) if (code) codes.push(String(code));
    const message = node.message || node.reason;
    if (typeof message === 'string' && message.trim()) text = message.trim();
    for (const key of ['error', 'errors', 'details', 'innererror', 'root_cause']) visit(node[key]);
  };
  visit(parsed);
  return { text: text.replace(/^Found \d+ problems?\n/, ''), codes };
}

/** An error often repeats part of the query, in quotes or brackets. Only the SIEM's own words may match a limit. */
function withoutQuotedParts(text: string): string {
  // A quote inside a word is an apostrophe.
  let result = text.replace(/"[^"]*"|`[^`]*`|(?<!\w)'[^']*'(?!\w)/g, ' ');
  for (let before = ''; before !== result;) {
    before = result;
    result = result.replace(/\[[^[\]]*\]/g, ' '); // innermost first, because ranges such as [1 TO 5] nest
  }
  return result;
}

const LIMIT_REACHED = new RegExp([
  /\bexceed(s|ed|ing)?\b.{0,80}\b(limit|quota|resource|memory|cpu|time)/,
  /\b(limit|quota|resources?|memory|time)\b.{0,20}\bexceeded\b/,
  /\b(lacks|low|insufficient|not enough|out of|too many|excessive)\b.{0,20}\b(memory|resources?)\b/,
  /\btimed[ -]?out\b/, /\btime-?out (period|expired|reached)/,
].map(pattern => pattern.source).join('|'), 'is');
/** Reads only the start, because removing the quoted parts of a very long text is slow. */
const reachedLimit = (text: string) => LIMIT_REACHED.test(withoutQuotedParts(text.slice(0, 5_000)));

const MISSING_NAME = [
  /Failed to resolve table(?: or column)? expression named '([^']+)'/i,
  /Unknown index \[([^\]]+)\]/i, /no such index \[([^\]]+)\]/i,
];
/** What Elastic answers for a field that no searched index has. */
const MISSING_FIELD = /Unknown column \[([^\]]+)\]/i;

/** The name of data that is not in this environment. Null means that the SIEM only said that some is missing, and
 *  undefined that it said nothing like that. */
function findMissing(provider: TestableProvider, text: string, codes: string[]): string | null | undefined {
  // With a better name at hand, Elastic has the data and the query misspells it.
  const mayBeMissing = provider === 'elastic' && !/did you mean/i.test(text);
  const patterns = mayBeMissing ? [...MISSING_NAME, MISSING_FIELD] : MISSING_NAME;
  const name = patterns.map(pattern => text.match(pattern)?.[1]).find(Boolean);
  if (name) return name === '*,-*' ? null : name; // Elastic's own placeholder for "no index"
  return codes.includes('index_not_found_exception') ? null : undefined;
}

/** Kibana and proxies also answer 400, with their own error shape. */
function isElasticsearchError(body: unknown): boolean {
  const error = (body as { error?: unknown } | null)?.error;
  return typeof error === 'object' && error !== null && ('type' in error || 'root_cause' in error);
}

const ACCESS_CODE = /^(401|403|unauthorized|forbidden|authoriz|authentic|insufficientaccess|security_exception)/i;

/** Turns a refused request into a reason. Only a 400 that explains itself is the query's fault. */
function refusal(provider: TestableProvider, httpStatus: number, body: unknown): TestFailure {
  const { name } = SIEMS[provider];
  const { text, codes } = readError(body);
  if ([String(httpStatus), ...codes].some(code => ACCESS_CODE.test(code))) return accessDenied(provider);
  if (httpStatus === 429) return unreachable(`${name} is too busy to run this query right now`);
  // Status 0 means there was no answer: the text is a local network error, not the SIEM's words.
  if (httpStatus === 0) return unreachable(`Could not reach ${name}`);
  if (httpStatus === 408 || httpStatus === 504 || reachedLimit(text)) return timedOut(text);
  if (httpStatus >= 500) return unreachable(`${name} returned a server error (HTTP ${httpStatus})`);
  if (httpStatus === 413) return tooLarge(name);
  if (httpStatus < 300) return unreachable(`${name} sent an answer that could not be read`);

  if (provider === 'elastic' && httpStatus === 400 && !isElasticsearchError(body)) return wrongElasticUrl();

  const missing = findMissing(provider, text, codes);
  if (missing !== undefined) return missingData(text, missing);
  if (/unknown query \[kql\]/i.test(text)) {
    return new TestFailure('not_tested', 'unsupported_siem', 'This Elasticsearch version cannot run KQL queries',
      'KQL queries need Elasticsearch 9.0 or later.');
  }
  if (httpStatus === 400 && text && !codes.includes('PartialError')) {
    return new TestFailure('query_error', null, text, `Fix the query so that it runs in ${name}, then test it again.`);
  }
  return unreachable(`${name} could not run the query (HTTP ${httpStatus})`, text || undefined);
}

/** Runs one step and stops waiting when the test's time is up. */
type Within = <T>(step: (remainingMs: number) => Promise<T>) => Promise<T>;

function deadlineAfter(timeoutMs: number, onAnswer: () => void): Within {
  const deadline = Date.now() + timeoutMs;
  return async step => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw timedOut();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expiry = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(timedOut()), remaining); });
    try {
      const answer = await Promise.race([step(remaining), expiry]);
      onAnswer();
      return answer;
    } finally {
      clearTimeout(timer);
    }
  };
}

/** The token helpers only put the HTTP status in their message, and that message can quote the request. */
async function signIn(provider: TestableProvider, within: Within, getToken: () => Promise<string>): Promise<string> {
  try {
    return await within(getToken);
  } catch (error) {
    const status = Number(error instanceof Error && error.message.match(/failed \((\d{3})\)/)?.[1]);
    if (!status) throw error;
    throw [400, 401, 403].includes(status) ? accessDenied(provider)
      : unreachable(`Could not sign in to ${SIEMS[provider].name}`);
  }
}

async function testKql(
  provider: KqlProvider, args: SiemQueryTestArgs, token: string, within: Within, outcome: KqlPreflightOutcome,
): Promise<void> {
  const execute = async (query: string) => {
    const result = await within(remainingMs => provider === 'sentinel'
      ? runSentinelQuery(token, args.config, query, args.windowDays, remainingMs)
      : runHuntingQuery(token, query, args.windowDays, remainingMs));
    if (result.ok) return { ...result, httpStatus: 200, body: '' };
    if (result.kind === 'timeout') throw timedOut();
    if (result.kind === 'oversized') throw tooLarge(SIEMS[provider].name);
    throw refusal(provider, result.httpStatus, result.body);
  };
  try {
    await runKqlPreflight(execute, args.query, args.windowDays, provider, { breakdowns: false, outcome });
  } catch (error) {
    if (outcome.hitCount === null) throw error; // with a count, only the sample is missing
  }
}

async function testCrowdStrike(
  args: SiemQueryTestArgs, token: string, within: Within, outcome: KqlPreflightOutcome,
): Promise<void> {
  const queries = buildCrowdStrikeQueries(args.query);
  const execute = (query: string) => within(async remainingMs => {
    const result = await runCrowdStrikeFinetuneQuery({
      baseUrl: String(args.config.baseUrl), repository: String(args.config.repository || 'search-all'),
      token, query, windowDays: args.windowDays,
      // Leaves time to cancel the job in CrowdStrike before this test's own time is up.
      timeoutMs: remainingMs * 0.9,
    });
    return result.events;
  });
  // Waiting for both lets the other job finish or be cancelled when one fails. A job whose own status request fails
  // is not cancelled; CrowdStrike removes it once nobody asks for it.
  const [count, sample] = await Promise.allSettled([execute(queries.count), execute(queries.sample)]);
  if (count.status === 'rejected') {
    const error = count.reason;
    if (!(error instanceof CrowdStrikeQueryError)) throw error;
    if (error.kind === 'timeout') throw timedOut();
    if (error.kind === 'cancelled') throw unreachable('CrowdStrike cancelled the query');
    throw refusal('crowdstrike', error.httpStatus ?? 400, error.body);
  }
  outcome.hitCount = parseCrowdStrikeCount(count.value);
  outcome.sample = sample.status === 'fulfilled' ? sample.value.slice(0, 25) : [];
  outcome.windowApplied = true;
}

async function testElastic(
  args: SiemQueryTestArgs, language: string, within: Within, outcome: KqlPreflightOutcome,
): Promise<void> {
  const client = elasticClient(args.config, args.credentials);
  let calls = 0;
  const search: ElasticSearch = async (path, body) => {
    const isCount = calls++ === 0; // runElasticPreflight always asks for the count first
    try {
      const response = await within(() => client.search(path, body));
      if (response.status !== 200) throw refusal('elastic', response.status, response.body);
      if (isCount && !('hits' in response.body) && !('values' in response.body)) {
        throw wrongElasticUrl();
      }
      return response;
    } catch (error) {
      if (isCount) throw error;
      return { status: 200, body: {} }; // the sample and the breakdowns are extras
    }
  };
  const result = await runElasticPreflight(search, args.query, language, args.windowDays, null);
  if (result.status !== 'success') { // refusals throw above, so this is its "no index matches" result
    const from = args.query.match(/^\s*FROM\s+([^\n|]+?)(?:\s+METADATA\b|\s*(?:\n|\||$))/i)?.[1] ?? null;
    const wanted = language === 'ESQL' ? from : ELASTIC_DEFAULT_INDEX.join(', ');
    throw missingData(`No Elasticsearch index matches ${wanted ?? 'this query'}`, wanted);
  }
  Object.assign(outcome, result);
}

function checkConnection({ provider, config, credentials }: SiemQueryTestArgs): void {
  const { name, config: required } = SIEMS[provider];
  const incomplete = (guidance: string) =>
    new TestFailure('not_tested', 'no_connection', `The ${name} connection is incomplete`, guidance);
  if (provider === 'elastic' && !config.elasticsearchUrl) {
    throw incomplete('Add the Elasticsearch URL in the connection settings, then test the query again.');
  }
  const signInValues = provider === 'elastic' ? credentials.apiKey || (credentials.username && credentials.password)
    : credentials.clientId && credentials.clientSecret;
  if (!signInValues || required.some(key => !String(config[key] ?? '').trim())) {
    throw incomplete('Fill in the missing connection settings, then test the query again.');
  }
  if (provider === 'crowdstrike' && !isCrowdStrikeQueryRepository(config.repository || 'search-all')) {
    throw incomplete('Choose a supported repository in the connection settings, then test the query again.');
  }
}

/** A SIEM can repeat the request in its answer. */
function withoutSecrets<T>(value: T, secrets: string[]): T {
  if (typeof value === 'string') {
    return secrets.reduce<string>((text, secret) => text.replaceAll(secret, '[hidden]'), value) as T;
  }
  if (Array.isArray(value)) return value.map(item => withoutSecrets(item, secrets)) as T;
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, withoutSecrets(item, secrets)])) as T;
}

/** The value `detection_preflight_runs.status` stores for a failure. */
function runStatus({ status, reason }: TestFailure): string {
  if (status !== 'not_tested') return 'query_error';
  return reason === 'access_denied' ? 'permission_denied' : reason === 'timeout' ? 'timeout' : 'connection_error';
}

/** Never throws. */
export async function testSiemQuery(args: SiemQueryTestArgs): Promise<SiemQueryTest> {
  const { provider } = args;
  const credentials = args.credentials ?? {};
  const startedAt = Date.now();
  // The user name is no secret, and hiding "elastic" would garble ordinary text.
  const secrets = Object.entries(credentials).filter(([key, value]) => key !== 'username' && value)
    .map(([, value]) => String(value));
  const outcome = newKqlOutcome();
  let language = String(args.language).trim().toUpperCase().replace('ES|QL', 'ESQL');
  let failure: TestFailure | null = null;
  let answered = false;

  try {
    if (!isTestableProvider(provider)) {
      throw new TestFailure('not_tested', 'unsupported_siem', 'Queries cannot be tested in this SIEM',
        'Testing works with Microsoft Defender XDR, Microsoft Sentinel, CrowdStrike and Elastic.');
    }
    const { name, languages } = SIEMS[provider];
    const known = languages.find(candidate => candidate.toUpperCase() === language);
    if (!known) {
      throw new TestFailure('not_tested', 'unsupported_siem', `${name} cannot run a ${args.language} query`,
        `Write the query in ${languages.join(', ').replace(/, ([^,]+)$/, ' or $1')} to test it there.`);
    }
    language = known;
    checkConnection(args);

    const within = deadlineAfter(args.timeoutMs ?? 100_000, () => { answered = true; });
    if (provider === 'elastic') {
      await testElastic(args, language, within, outcome);
    } else {
      const { clientId, clientSecret } = credentials;
      const token = await signIn(provider, within, () =>
        provider === 'sentinel' ? sentinelToken(args.config, credentials)
        : provider === 'crowdstrike' ? getCrowdStrikeToken(String(args.config.baseUrl), clientId, clientSecret)
        : getGraphToken(String(args.config.tenantId), clientId, clientSecret));
      secrets.push(token);
      if (provider === 'crowdstrike') await testCrowdStrike(args, token, within, outcome);
      else await testKql(provider, args, token, within, outcome);
    }
  } catch (error) {
    const { name = '', message = '' } = error instanceof Error || error instanceof DOMException ? error : {};
    if (error instanceof TestFailure) failure = error;
    else if (name === 'TimeoutError' || name === 'AbortError') failure = timedOut();
    else if (message.startsWith('The result is too large')) failure = tooLarge(SIEMS[provider].name); // elasticClient
    else {
      // The message can hold a URL or a credential, so only the name is logged.
      console.error(`SIEM query test on ${provider} stopped: ${name || 'unknown error'}`);
      failure = unreachable(`Could not reach ${SIEMS[provider].name}`);
    }
  }

  // Without a single answer, nothing says that the query is what took so long.
  if (failure?.reason === 'timeout' && !answered) failure = unreachable(`${SIEMS[provider].name} did not answer`);

  const result = withoutSecrets<SiemQueryTest>({
    status: failure?.status ?? 'passed',
    reason: failure?.reason ?? null,
    hitCount: outcome.hitCount,
    countIsMinimum: language === 'EQL' && (outcome.hitCount ?? 0) >= EQL_MAX_HITS,
    errorMessage: failure?.message ?? null,
    errorGuidance: failure?.guidance ?? null,
    warnings: outcome.schemaWarnings.map(warning => warning.message),
    missingName: failure?.missingName ?? null,
    run: {
      status: failure ? runStatus(failure) : 'success',
      validationPassed: failure ? outcome.validationPassed : true,
      windowApplied: outcome.windowApplied,
      schemaWarnings: outcome.schemaWarnings,
      sample: outcome.sample,
      breakdown: outcome.breakdown,
      durationMs: Date.now() - startedAt,
    },
  }, secrets);
  // Cut only now: cutting through a secret first would leave a part that no longer matches it.
  result.errorMessage = result.errorMessage?.slice(0, 500) ?? null;
  result.errorGuidance = result.errorGuidance?.slice(0, 500) ?? null;
  result.missingName = result.missingName?.slice(0, 500) ?? null;
  return result;
}
