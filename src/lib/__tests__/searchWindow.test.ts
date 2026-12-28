import { describe, expect, it } from 'vitest';
import { durationMinutes, scheduleMinutes, searchGapWarning } from '../searchWindow';

describe('search window against schedule', () => {
  it.each([['5m', 5], ['1h0m', 60], ['PT1H', 60], ['P1D', 1440], ['now-6m', 6], ['-5m@m', 5], ['now-1d/d', 1440], ['24h', 1440]])(
    'reads %s', (text, minutes) => expect(durationMinutes(text)).toBe(minutes));
  it.each([['*/10 * * * *', 10], ['0 * * * *', 60], ['15 */6 * * *', 360], ['30 2 * * *', 1440], ['@every 1h0m', 60], ['* * * * *', 1]])(
    'reads the schedule %s', (text, minutes) => expect(scheduleMinutes(text)).toBe(minutes));
  it.each(['*/7 * * * *', '0 9 * * 1-5', '0,30 * * * *', 'soon', ''])('does not guess at %s', (text) =>
    expect(scheduleMinutes(text)).toBeNull());

  it('warns with the size of the gap', () => {
    expect(searchGapWarning('10m', 'now-6m')).toContain('4 minutes between runs are never searched');
  });
  it('says nothing when the window covers the schedule or cannot be read', () => {
    expect(searchGapWarning('5m', 'now-6m')).toBeNull();
    expect(searchGapWarning('*/5 * * * *', '-5m@m')).toBeNull();
    expect(searchGapWarning('10m', 'yesterday')).toBeNull();
    expect(searchGapWarning(undefined, undefined)).toBeNull();
  });
});
