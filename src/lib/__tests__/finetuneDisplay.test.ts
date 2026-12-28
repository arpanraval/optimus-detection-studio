import { describe, expect, it } from 'vitest';
import { endStaleRun, firstPoint, levelsMatch, markAdditions } from '../finetuneDisplay';

const added = (original: string, refined: string) =>
  markAdditions(original, refined).filter((piece) => piece.kind === 'added').map((piece) => piece.text.trim());

describe('markAdditions', () => {
  it('marks only what was added to a one-line query', () => {
    expect(added('process.name : "a.exe"', 'process.name : "a.exe" and not user.name : "svc"'))
      .toEqual(['and not user.name : "svc"']);
  });
  it('always gives back the refined query unchanged', () => {
    for (const [a, b] of [['', 'x | y'], ['a\n| b', 'a\n| where c == 1\n| b'], ['a b c', 'c'], ['a', 'a']]) {
      expect(markAdditions(a, b).map((piece) => piece.text).join('')).toBe(b);
    }
  });
  it('marks nothing for the same query, and does not hang on a huge one', () => {
    expect(added('a | b', 'a | b')).toEqual([]);
    const huge = 'word '.repeat(5000);
    expect(markAdditions(huge, `${huge}x`)).toEqual([{ text: `${huge}x`, kind: 'same' }]);
  });
});

it('levelsMatch needs at least two levels with the same number', () => {
  const levels = (...counts: number[]) => counts.map((measured_hit_count) => ({ measured_hit_count }));
  expect(levelsMatch(levels(4, 4, 4))).toBe(true);
  expect(levelsMatch(levels(4, 3))).toBe(false);
  expect(levelsMatch(levels(4))).toBe(false);
  expect(levelsMatch([])).toBe(false);
});

it('firstPoint reads the first point of a list or the first sentence', () => {
  expect(firstPoint('- **Misses** `svc` accounts. They are many.\n- Second')).toBe('Misses svc accounts.');
  expect(firstPoint('Drops v2.5 traffic from a.exe only')).toBe('Drops v2.5 traffic from a.exe only');
  expect(firstPoint('')).toBe('');
});

it('endStaleRun ends only a run that has been running too long', () => {
  const now = Date.parse('2026-12-28T12:00:00Z');
  const run = (status: string, created_at: string) => ({ status, created_at, error_message: null });
  expect(endStaleRun(run('running', '2026-12-28T11:00:00Z'), now)).toMatchObject({ status: 'failed', error_message: 'timeout' });
  expect(endStaleRun(run('running', '2026-12-28T11:58:00Z'), now).status).toBe('running');
  expect(endStaleRun(run('completed', '2026-12-28T11:00:00Z'), now).status).toBe('completed');
});
