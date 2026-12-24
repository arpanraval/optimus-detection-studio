import type { Json } from './native-siem-model.ts';
import { elasticRulePath } from './siem-elastic-writes.ts';
import type { ElasticSearch } from './siem-elastic-preflight.ts';
import { elasticEndpoint } from './siem-providers.ts';
import { validateUrl } from './url-validator.ts';

const MAX_BODY_BYTES = 5_000_000;

/** Read-only access to one Elastic connection. Credentials never leave the server. */
export function elasticClient(config: Record<string, unknown>, credentials: Record<string, string>) {
  if (!config.elasticsearchUrl) throw new Error('Add the Elasticsearch URL in the connection settings first.');
  const authorization = credentials.apiKey ? `ApiKey ${credentials.apiKey}`
    : `Basic ${btoa(`${credentials.username}:${credentials.password}`)}`;

  async function request(url: string, init: { method: string; body?: string; headers?: Record<string, string> }, timeoutMs: number) {
    const checked = validateUrl(url);
    if (!checked.valid) throw new Error(`The Elastic address was refused: ${checked.error}`);
    const response = await fetch(checked.sanitizedUrl!, {
      ...init, redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: authorization, ...init.headers },
    });
    const text = await response.text();
    if (text.length > MAX_BODY_BYTES) throw new Error('The result is too large. Bound the query with STATS or LIMIT.');
    let body: Record<string, unknown> = {};
    try { body = JSON.parse(text); } catch { /* a proxy error page; the status says enough */ }
    return { status: response.status, body };
  }

  const search: ElasticSearch = (path, body) =>
    request(`${config.elasticsearchUrl}${path}`, { method: 'POST', body: JSON.stringify(body) }, 60_000);

  async function readRule(ruleId: string): Promise<Record<string, Json> | null> {
    const { status, body } = await request(`${elasticEndpoint(config)}/api/${elasticRulePath(ruleId)}`,
      { method: 'GET', headers: { 'kbn-xsrf': 'true' } }, 30_000);
    if (status === 404) return null;
    if (status !== 200) throw new Error(`Elastic could not read the rule (HTTP ${status}).`);
    return body as Record<string, Json>;
  }
  return { search, readRule };
}
