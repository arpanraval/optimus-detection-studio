import { capHuntingResult, validateLadder, type LadderValidation } from './finetune-logic.ts';
import type { Json } from './native-siem-model.ts';
import { ELASTIC_DEFAULT_INDEX, mapElasticError, runElasticPreflight, type ElasticSearch } from './siem-elastic-preflight.ts';

type Event = Record<string, unknown>;

/** Blanks strings, quoted names and comments, keeping every position, so syntax checks cannot be fooled by their contents. */
function maskEsql(query: string): string {
  return query.replace(/"""[\s\S]*?"""|"(?:\\.|[^"\\])*"|`(?:``|[^`])*`|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, match => ' '.repeat(match.length));
}

/** Commands that only read the FROM indices. JOIN, ENRICH, FORK, COMPLETION and RERANK reach other data or cost money. */
const LOCAL_COMMANDS = new Set(['WHERE', 'STATS', 'EVAL', 'SORT', 'LIMIT', 'KEEP', 'DROP', 'RENAME', 'GROK', 'DISSECT',
  'MV_EXPAND', 'INLINE', 'INLINESTATS', 'SAMPLE', 'CHANGE_POINT']);

export function parseEsql(query: string): { sources: string[]; commands: string[] } {
  const masked = maskEsql(query);
  const from = /^\s*FROM\s+/i.exec(masked);
  if (!from) throw new Error('The query must start with FROM.');
  if (/[(,]\s*(FROM|TS)\s/i.test(masked)) throw new Error('Subqueries are not supported here.');
  const [first, ...rest] = masked.split('|');
  const metadata = /\sMETADATA\s/i.exec(first);
  const sources = query.slice(from[0].length, metadata ? metadata.index : first.length).replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, '')
    .split(',').map(source => source.trim().replace(/^"+|"+$/g, '')).filter(Boolean);
  return { sources, commands: rest.map(part => (/^\s*([A-Za-z_]+)/.exec(part)?.[1] ?? '').toUpperCase()) };
}

/** Throws unless the query stays inside the rule's own indices. `allowed` commands come from the original rule. */
export function assertEsqlScope(query: string, indices: string[], allowed: string[] = []): void {
  const { sources, commands } = parseEsql(query);
  const outside = sources.filter(source => !indices.includes(source));
  if (outside.length || !sources.length) throw new Error(`Only this rule's indices can be searched. Start with: FROM ${indices.join(', ')}`);
  const refused = commands.find(command => !LOCAL_COMMANDS.has(command) && !allowed.includes(command));
  if (refused !== undefined) throw new Error(`${refused || 'An unrecognised command'} is not available here.`);
}

export function ruleIndices(rule: Record<string, Json> | null, language: string, originalQuery: string): string[] {
  if (language === 'ESQL') return parseEsql(originalQuery).sources;
  const index = Array.isArray(rule?.index) ? (rule.index as string[]).filter(Boolean) : [];
  return index.length ? index : ELASTIC_DEFAULT_INDEX;
}

export interface ElasticRunContext {
  search: ElasticSearch; rule: Record<string, Json> | null; language: string; originalQuery: string; windowDays: number;
}

/** Runs one agent query and returns what the agent sees. */
export async function runElasticTool(name: string, query: string, context: ElasticRunContext): Promise<{ payload: string; isError: boolean }> {
  const failed = (message: string, guidance: string) => ({ payload: JSON.stringify({ error: 'query_error', message, guidance }), isError: true });
  const indices = ruleIndices(context.rule, context.language, context.originalQuery);
  try {
    if (name === 'measure_query') {
      if (context.language === 'ESQL') assertEsqlScope(query, indices, parseEsql(context.originalQuery).commands);
      const result = await runElasticPreflight(context.search, query, context.language, context.windowDays, context.rule);
      if (!result.validationPassed) return failed(result.errorMessage ?? 'The query failed.', result.errorGuidance ?? '');
      return { isError: false, payload: JSON.stringify({
        match_count: result.hitCount, window_days: context.windowDays,
        notes: result.schemaWarnings.map(w => w.message), top_values: { field: result.breakdown.entityColumn, values: result.breakdown.byEntity },
      }) };
    }
    assertEsqlScope(query, indices);
    const range = { range: { '@timestamp': { gte: `now-${context.windowDays}d`, lte: 'now' } } };
    const { status, body } = await context.search('/_query', { query, filter: range });
    if (status !== 200) {
      const mapped = mapElasticError(status, body, 'ESQL');
      return failed(mapped.message, mapped.guidance);
    }
    const columns = (body.columns ?? []) as { name: string; type: string }[];
    const rows = ((body.values ?? []) as unknown[][]).map(values => Object.fromEntries(columns.map((column, i) => [column.name, values[i]])));
    return { isError: false, payload: JSON.stringify({ ...capHuntingResult(columns, rows), window_days: context.windowDays }) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return error instanceof Error && error.name === 'TimeoutError'
      ? failed('The query took longer than 60 seconds.', 'Narrow it with a tighter filter or STATS.')
      : failed(message, 'Correct the query and try again.');
  }
}

const compact = (query: unknown) => String(query ?? '').replace(/\s+/g, ' ').trim();

/** The parsed result of one query tool call. */
function toolResult(event: Event): { match_count?: unknown; row_count?: unknown } | null {
  try {
    return JSON.parse(String((event.content as { text?: string }[])?.[0]?.text));
  } catch {
    return null;
  }
}

/** True when the run's own record holds a query that Elastic answered. A used-up budget notice is not an answer. */
function hasQueryResult(events: Event[]): boolean {
  const calls = new Set(events.filter(e => e.type === 'agent.custom_tool_use' && (e.name === 'investigate' || e.name === 'measure_query'))
    .map(e => String(e.id)));
  return events.some(event => {
    if (event.type !== 'user.custom_tool_result' || event.is_error || !calls.has(String(event.custom_tool_use_id))) return false;
    const result = toolResult(event);
    return typeof result?.match_count === 'number' || typeof result?.row_count === 'number';
  });
}

/** Every count must come from a measurement of that exact query. The percentages are calculated here, not taken from the model. */
export function validateElasticLadder(input: unknown, events: Event[], baseline: number): LadderValidation {
  const measured = new Map<string, { query: string; count: number }>();
  const calls = new Map(events.filter(e => e.type === 'agent.custom_tool_use' && e.name === 'measure_query')
    .map(e => [String(e.id), String((e.input as Event | undefined)?.query ?? '')]));
  for (const event of events) {
    const query = event.type === 'user.custom_tool_result' && !event.is_error ? calls.get(String(event.custom_tool_use_id)) : undefined;
    if (query === undefined) continue;
    const count = toolResult(event)?.match_count;
    if (typeof count === 'number') measured.set(compact(query), { query, count });
  }
  const source = (input ?? {}) as { summary?: unknown; refinements?: unknown; no_change_reason?: unknown };
  if (!Array.isArray(source.refinements)) return { ok: false, reason: 'refinements must be an array.' };
  const noChange = typeof source.no_change_reason === 'string' ? source.no_change_reason.trim() : '';
  if (noChange) {
    if (source.refinements.length) return { ok: false, reason: 'Send either refinements or no_change_reason, not both.' };
    const summary = typeof source.summary === 'string' ? source.summary.trim() : '';
    if (!summary) return { ok: false, reason: 'summary must be a non-empty string.' };
    if (!hasQueryResult(events)) return { ok: false, reason: 'Investigate the matches before deciding that nothing can be removed.' };
    return { ok: true, ladder: { summary, baseline_hit_count: baseline, refinements: [], no_change_reason: noChange } };
  }
  const refinements: Event[] = [];
  for (const [i, entry] of (source.refinements as Event[]).entries()) {
    const found = measured.get(compact(entry?.query));
    if (!found) return { ok: false, reason: `refinement ${i + 1}: this exact query was not measured. Run it with measure_query first.` };
    if (found.count !== entry.measured_hit_count) return { ok: false, reason: `refinement ${i + 1}: measure_query returned ${found.count} for this query, not ${entry.measured_hit_count}.` };
    if (found.count > baseline) return { ok: false, reason: `refinement ${i + 1}: it matches more events than the original query (${baseline}).` };
    const { query: _query, ...rest } = entry;
    // `kql` is the stored field name for every provider's refined query.
    refinements.push({ ...rest, kql: found.query, noise_reduction_pct: Math.round((baseline - found.count) / baseline * 100) });
  }
  return validateLadder({ ...(input as Event), baseline_hit_count: baseline, refinements });
}
