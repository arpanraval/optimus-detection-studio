// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { assertEsqlScope, runElasticTool, validateElasticLadder } from '../finetune-elastic';
import { ELASTIC_FINETUNE_SYSTEM_PROMPT, ELASTIC_FINETUNE_TOOLS } from '../finetune-elastic-agent';
import { FINETUNE_SYSTEM_PROMPT } from '../finetune-agent';
import { normalizeEvents, validateLadder } from '../finetune-logic';

const indices = ['logs-a-*', 'logs-b'];

describe('Elastic fine-tuning prompt', () => {
  it('is separate from the Microsoft prompt', () => {
    expect(ELASTIC_FINETUNE_SYSTEM_PROMPT).not.toBe(FINETUNE_SYSTEM_PROMPT);
    expect(ELASTIC_FINETUNE_SYSTEM_PROMPT).not.toMatch(/Defender|Sentinel/);
    expect(ELASTIC_FINETUNE_TOOLS.map(t => t.name)).toEqual(['investigate', 'measure_query', 'submit_refinement_ladder']);
  });
});

describe('assertEsqlScope', () => {
  it.each([
    'FROM logs-a-* | STATS c = COUNT(*) BY user.name',
    'from "logs-a-*", logs-b METADATA _id | WHERE KQL("a : \\"x | y\\"") | LIMIT 5',
    'FROM logs-b // note | JOIN\n| LIMIT 1',
  ])('allows %s', query => expect(() => assertEsqlScope(query, indices)).not.toThrow());

  it.each([
    'FROM secrets | LIMIT 1', 'FROM logs-b, secrets | LIMIT 1', 'FROM "logs-b,secrets" | LIMIT 1', 'FROM * | LIMIT 1',
    'FROM logs-b /* x */ , secrets | LIMIT 1', 'FROM remote:logs-b | LIMIT 1', 'ROW a = 1', 'SHOW INFO', 'TS logs-b',
    'FROM logs-b | LOOKUP JOIN secrets ON id', 'FROM logs-b | ENRICH people', 'FROM logs-b | FORK (WHERE a) (WHERE b)',
    'FROM logs-b | COMPLETION x = "hi" WITH { "inference_id": "m" }',
    'FROM logs-b | WHERE id IN (FROM secrets | KEEP id)', 'FROM logs-b, (FROM secrets | LIMIT 1) | LIMIT 1',
    'FROM logs-b | WHERE id IN (/* */ FROM/**/secrets | KEEP id)',
  ])('refuses %s', query => expect(() => assertEsqlScope(query, indices)).toThrow());

  it('allows a command that the original rule already uses', () => {
    expect(() => assertEsqlScope('FROM logs-b | ENRICH people', indices, ['ENRICH'])).not.toThrow();
  });
});

describe('runElasticTool', () => {
  const context = { rule: { index: ['logs-b'] }, language: 'Kuery', originalQuery: 'a:1', windowDays: 7 };
  it('investigates inside the backtest window only', async () => {
    const search = vi.fn(async () => ({ status: 200, body: { columns: [{ name: 'c', type: 'long' }], values: [[4]] } }));
    const result = await runElasticTool('investigate', 'FROM logs-b | STATS c = COUNT(*)', { ...context, search });
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.payload)).toMatchObject({ row_count: 1, rows: [{ c: 4 }], window_days: 7 });
    expect(JSON.stringify(search.mock.calls[0])).toContain('now-7d');
  });
  it('does not contact Elastic for another index', async () => {
    const search = vi.fn();
    const result = await runElasticTool('investigate', 'FROM secrets | LIMIT 1', { ...context, search });
    expect(result.isError).toBe(true);
    expect(search).not.toHaveBeenCalled();
  });
});

describe('validateElasticLadder', () => {
  const measure = (id: string, query: string, count: number) => [
    { type: 'agent.custom_tool_use', id, name: 'measure_query', input: { query } },
    { type: 'user.custom_tool_result', custom_tool_use_id: id, content: [{ type: 'text', text: JSON.stringify({ match_count: count }) }] },
  ];
  const events = [...measure('1', 'a : 1 and not b : 2', 50), ...measure('2', 'a : 1 and not c : 3', 10), ...measure('3', 'a : *', 900)];
  const level = (query: string, count: number) => ({ level: 1, title: 't', query, measured_hit_count: count, noise_reduction_pct: 1,
    reasoning: 'r', coverage_tradeoff: 'c', confidence: 'high' });
  const ladder = (...refinements: unknown[]) => ({ summary: 's', baseline_hit_count: 5, refinements });

  it('accepts measured queries and calculates the reduction itself', () => {
    const result = validateElasticLadder(ladder(level('a : 1  and not b : 2', 50), level('a : 1 and not c : 3', 10)), events, 100);
    expect(result).toMatchObject({ ok: true, ladder: { baseline_hit_count: 100, refinements: [
      { kql: 'a : 1 and not b : 2', noise_reduction_pct: 50 }, { kql: 'a : 1 and not c : 3', noise_reduction_pct: 90 }] } });
  });
  it.each([
    ['an unmeasured query', level('a : 9', 1), 'not measured'],
    ['a wrong count', level('a : 1 and not b : 2', 5), 'returned 50'],
    ['a broader query', level('a : *', 900), 'more events'],
  ])('rejects %s', (_name, bad, reason) => {
    const result = validateElasticLadder(ladder(bad, level('a : 1 and not c : 3', 10)), events, 100);
    expect(result).toMatchObject({ ok: false, reason: expect.stringContaining(reason) });
  });
  it('shows both query tools with their counts in the activity list', () => {
    const { timeline, queryCount } = normalizeEvents(events);
    expect(queryCount).toBe(3);
    expect(timeline[0]).toMatchObject({ kind: 'query', status: 'done', rowCount: 50 });
  });
});

describe('validateElasticLadder with nothing safe to remove', () => {
  const EVIDENCE = 'Investigate the matches before deciding that nothing can be removed.';
  const EMPTY = 'Provide exactly 2 or 3 refinements (a ladder).';
  const call = (name: string, payload: unknown, isError = false) => [
    { type: 'agent.custom_tool_use', id: 'q', name, input: { query: 'a : 1' } },
    { type: 'user.custom_tool_result', custom_tool_use_id: 'q', is_error: isError, content: [{ type: 'text', text: JSON.stringify(payload) }] },
  ];
  const measured = call('measure_query', { match_count: 100 });
  const none = { summary: ' Every match is a distinct host. ', baseline_hit_count: 5, refinements: [], no_change_reason: ' No group is clearly benign. ' };

  it.each([
    ['a measurement', measured],
    ['an investigation', call('investigate', { row_count: 0, rows: [] })],
  ])('accepts it after %s, trimmed and with the server baseline', (_name, events) => {
    expect(validateElasticLadder(none, events, 100)).toEqual({ ok: true, ladder: {
      summary: 'Every match is a distinct host.', baseline_hit_count: 100, refinements: [], no_change_reason: 'No group is clearly benign.' } });
  });

  it.each([
    ['no query at all', []],
    ['only a failed query', call('investigate', { error: 'query_error' }, true)],
    ['only a used-up budget notice', call('investigate', { error: 'query_budget_exhausted' })],
    ['only a result for another tool', call('other', { match_count: 3 })],
    ['a query that never returned', measured.slice(0, 1)],
  ])('refuses it with %s, whatever the submission claims', (_name, events) => {
    const claimed = { ...none, queries_run: 3, events: measured };
    expect(validateElasticLadder(claimed, events, 100)).toEqual({ ok: false, reason: EVIDENCE });
  });

  it.each([['blank', '  '], ['missing', undefined], ['not text', 7]])('refuses an empty ladder as before when the reason is %s', (_name, reason) => {
    expect(validateElasticLadder({ ...none, no_change_reason: reason }, measured, 100)).toEqual({ ok: false, reason: EMPTY });
  });

  it('refuses a blank summary', () => {
    expect(validateElasticLadder({ ...none, summary: ' ' }, measured, 100)).toEqual({ ok: false, reason: 'summary must be a non-empty string.' });
  });

  it('refuses refinements sent together with a reason', () => {
    const refinement = { title: 't', query: 'a : 1', measured_hit_count: 100, reasoning: 'r', coverage_tradeoff: 'c', confidence: 'high' };
    expect(validateElasticLadder({ ...none, refinements: [refinement, refinement] }, measured, 100))
      .toEqual({ ok: false, reason: 'Send either refinements or no_change_reason, not both.' });
  });

  it('leaves the Microsoft validator requiring a ladder', () => {
    expect(validateLadder(none)).toEqual({ ok: false, reason: EMPTY });
  });
});
