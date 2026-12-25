import { describe, it, expect } from 'vitest';
import { readMitreIds } from '../mitreIdInput';

describe('readMitreIds', () => {
  it.each([
    ['T1059.00', true, []],
    ['T1059.00', false, ['T1059.00']],
    ['T1059.001', true, ['T1059.001']],
    ['T1059, T10', true, ['T1059']],
    ['T10,', true, ['T10']],
    ['', true, []],
    ['ta0005; s0190 g0016', true, ['ta0005', 's0190', 'g0016']],
  ])('reads %j (still typing: %s)', (text, stillTyping, expected) => {
    expect(readMitreIds(text, stillTyping)).toEqual(expected);
  });
});
