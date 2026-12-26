import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { JobStatus } from '@/hooks/useThreatResearchJobs';
import type { GeneratedDetection, SiemTestResult as SiemTest } from '@/types/threatResearch';
import { SiemTestResult, siemTestLabel } from '../SiemTestResult';
import { DEFENDER, detection, rejected, siemTest } from './siemTestFixtures';

const mocks = vi.hoisted(() => ({ toast: vi.fn(), onTest: vi.fn(), onRefresh: vi.fn() }));
vi.mock('@/hooks/useToast', () => ({ useToast: () => ({ showToast: mocks.toast }) }));

const view = (det: GeneratedDetection, jobStatus: JobStatus | null = null, sessionActive = false) => (
  <SiemTestResult
    detection={det}
    jobStatus={jobStatus}
    sessionActive={sessionActive}
    onTest={mocks.onTest}
    onRefresh={mocks.onRefresh}
  />
);
const show = (test: SiemTest | null, jobStatus: JobStatus | null = null, sessionActive = false) =>
  render(view(detection({ siem_test: test }), jobStatus, sessionActive));
const button = () => screen.queryByRole('button');
const status = () => screen.getByRole('status').textContent;
const click = () => act(async () => { fireEvent.click(button()!); });

beforeEach(() => {
  vi.resetAllMocks();
  mocks.onTest.mockResolvedValue(undefined);
});
afterEach(() => { vi.useRealTimers(); });

describe('what a SIEM test found', () => {
  it.each([
    [14, false, '14 matches in the last 30 days'],
    [1, false, '1 match in the last 30 days'],
    [0, false, 'No matches in the last 30 days'],
    [1000, true, '1,000 or more matches in the last 30 days'],
  ])('shows %s matches (minimum: %s)', (hit_count, count_is_minimum, text) => {
    show(siemTest({ hit_count, count_is_minimum }));
    expect(screen.getByText(`Runs in ${DEFENDER}`)).toBeTruthy();
    expect(screen.getByText(text)).toBeTruthy();
  });

  it('claims no number when the SIEM gave none', () => {
    show(siemTest({ hit_count: null }));
    expect(status()).toBe(`Runs in ${DEFENDER}`);
  });

  it('says what an automatic fix corrected', () => {
    show(siemTest({ fix: { outcome: 'fixed', note: null, first_error: 'Unknown column Foo' } }));
    expect(screen.getByText('Fixed after an error: Unknown column Foo')).toBeTruthy();
  });

  it.each([
    [null, null],
    [{ outcome: 'still_failing', note: null, first_error: 'x' }, 'One automatic fix was tried and also failed.'],
    [{ outcome: 'cannot_fix', note: 'Unknown table', first_error: 'x' }, 'Not fixed automatically: Unknown table'],
    [{ outcome: 'unavailable', note: 'The query could not be corrected this time.', first_error: 'x' },
      'The query could not be corrected this time.'],
  ] as [SiemTest['fix'], string | null][])('shows a rejected query and its fix %o', (fix, text) => {
    show(rejected({ fix }));
    expect(screen.getByText(`${DEFENDER} rejected this query`)).toBeTruthy();
    expect(screen.getByText("'where' operator: bad column")).toBeTruthy();
    if (text) expect(screen.getByText(text)).toBeTruthy();
    else expect(screen.queryByText(/fix/i)).toBeNull();
  });

  it('does not blame the query for missing data', () => {
    show(siemTest({ status: 'missing_data', hit_count: null, error_message: 'no such index [logs-x]' }));
    expect(screen.getByText(`Data not found in ${DEFENDER}`)).toBeTruthy();
    expect(screen.getByText('no such index [logs-x]')).toBeTruthy();
    expect(screen.getByText('The query may be fine. This table or index is not in your environment.')).toBeTruthy();
  });

  it.each([
    ['no_connection', DEFENDER, `Not tested: no connected ${DEFENDER}`],
    ['no_connection', null, 'Not tested: no connected SIEM'],
    ['unsupported_siem', 'Splunk', "Not tested: queries for Splunk can't be tested yet"],
    ['unsupported_siem', null, 'Not tested: no SIEM was chosen'],
    ['no_permission', DEFENDER, "Not tested: you don't have permission to run SIEM queries"],
    ['unreachable', DEFENDER, `Not tested: ${DEFENDER} did not answer`],
    ['access_denied', DEFENDER, `Not tested: ${DEFENDER} refused access`],
    ['timeout', DEFENDER, 'Not tested: the query took too long'],
  ] as const)('explains %s for %s', (reason, siem, text) => {
    const test = siemTest({ status: 'not_tested', reason, siem, hit_count: null, guidance: 'Do this next.' });
    show(test);
    expect(status()).toBe(text);
    expect(screen.getByText('Do this next.')).toBeTruthy();
    expect(siemTestLabel(test)).toBe(text);
  });

  it('does not repeat guidance that says the same as the result', () => {
    show(siemTest({
      status: 'not_tested', reason: 'unsupported_siem', siem: 'Splunk',
      guidance: "Queries for Splunk can't be tested yet.",
    }));
    expect(screen.getAllByText(/can't be tested yet/)).toHaveLength(1);
  });

  it('shows the words of the SIEM as text, with their line breaks', () => {
    const text = '<b>line 1</b>\n**line 2**';
    show(rejected({ error_message: text }));
    const shown = screen.getByText((_, element) => element?.tagName === 'P' && element.textContent === text);
    expect(shown.children).toHaveLength(0);
    expect(shown.className).toContain('whitespace-pre-wrap');
    expect(shown.className).toContain('break-words');
  });
});

describe('when a test can be started', () => {
  it('offers a first test for a finished session without a result', () => {
    render(view(detection()));
    expect(status()).toBe('Not tested yet');
    expect(button()!.textContent).toBe('Test in SIEM');
  });

  it('treats a broken test job without a result as not tested', () => {
    show(null, 'failed');
    expect(status()).toBe('Not tested yet');
    expect(button()!.textContent).toBe('Test in SIEM');
  });

  it('offers another test when there is a result', () => {
    show(rejected());
    expect(button()!.textContent).toBe('Test again');
  });

  it('offers no test while the session is active, or for a platform that cannot be tested', () => {
    const { unmount } = show(siemTest(), null, true);
    expect(button()).toBeNull();
    unmount();
    show(siemTest({ status: 'not_tested', reason: 'unsupported_siem', siem: 'Splunk' }));
    expect(button()).toBeNull();
  });

  it.each([
    ['a reused library rule', { reused_from_library: true, saved_detection_id: 'rule-1' }],
    ['a detection without a query', { query: ' ' }],
    ['a detection that could not be written', { qa_error: 'engineer_failed' }],
  ])('shows nothing for %s', (_name, over) => {
    expect(render(view(detection(over))).container.innerHTML).toBe('');
  });
});

describe('while a test runs', () => {
  it.each(['pending', 'running'] as const)('hides the old result and the button when the job is %s', jobStatus => {
    show(rejected(), jobStatus);
    expect(status()).toBe('Testing in your SIEM…');
    expect(screen.queryByText(/bad column/)).toBeNull();
    expect(button()).toBeNull();
  });

  it('shows the testing state at once and starts one test', async () => {
    mocks.onTest.mockReturnValue(new Promise(() => {}));
    show(rejected());
    const testAgain = button()!;
    await click();
    await act(async () => { fireEvent.click(testAgain); });
    expect(status()).toBe('Testing in your SIEM…');
    expect(button()).toBeNull();
    expect(mocks.onTest).toHaveBeenCalledTimes(1);
  });

  it('returns to the previous result and says why when the test cannot start', async () => {
    mocks.onTest.mockRejectedValue(new Error('Too many query tests. Wait a few minutes and try again.'));
    show(rejected());
    await click();
    expect(mocks.toast).toHaveBeenCalledWith('error', 'Too many query tests. Wait a few minutes and try again.');
    expect(status()).toBe(`${DEFENDER} rejected this query`);
    expect(button()!.textContent).toBe('Test again');
  });

  it('shows the new result in the same announced region', async () => {
    const { rerender } = show(rejected());
    const region = screen.getByRole('status');
    await click();
    rerender(view(detection({ siem_test: rejected() }), 'running'));
    expect(region.textContent).toBe('Testing in your SIEM…');
    rerender(view(detection({ siem_test: siemTest({ tested_at: '2026-12-26T11:00:00Z' }) }), 'completed'));
    expect(region.textContent).toBe(`Runs in ${DEFENDER}14 matches in the last 30 days`);
    expect(screen.getByRole('status')).toBe(region);
    expect(button()).toBeTruthy();
  });

  it('ends with the stored result when no job update arrives', async () => {
    vi.useFakeTimers();
    const { rerender } = show(rejected());
    await click();
    act(() => { vi.advanceTimersByTime(10_000); });
    expect(mocks.onRefresh).toHaveBeenCalledTimes(1); // asks for the result itself
    rerender(view(detection({ siem_test: siemTest({ tested_at: '2026-12-26T11:00:00Z' }) })));
    expect(status()).toContain(`Runs in ${DEFENDER}`);
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(mocks.onRefresh).toHaveBeenCalledTimes(1);
  });

  it('shows a new result although the job still reads as running', () => {
    const { rerender } = show(rejected(), 'running');
    rerender(view(detection({ siem_test: siemTest({ tested_at: '2026-12-26T11:00:00Z' }) }), 'running'));
    expect(status()).toContain(`Runs in ${DEFENDER}`);
  });

  it('keeps testing when the old result is cleared for a new query', () => {
    const { rerender } = show(rejected(), 'running', true);
    rerender(view(detection({ siem_test: null }), 'running', true));
    expect(status()).toBe('Testing in your SIEM…');
  });

  it('does not flash the old result when the job ends before its result arrives', async () => {
    vi.useFakeTimers();
    const { rerender } = show(rejected(), 'running');
    rerender(view(detection({ siem_test: rejected() }), 'completed'));
    expect(status()).toBe('Testing in your SIEM…');
    expect(mocks.onRefresh).toHaveBeenCalledTimes(1);
    // The job stored nothing: the last known result is all there is.
    act(() => { vi.advanceTimersByTime(5_000); });
    expect(status()).toBe(`${DEFENDER} rejected this query`);
  });

  it('ends at once when the job fails', async () => {
    const { rerender } = show(null);
    await click();
    rerender(view(detection({ siem_test: null }), 'pending'));
    rerender(view(detection({ siem_test: null }), 'failed'));
    expect(status()).toBe('Not tested yet');
    expect(button()!.textContent).toBe('Test in SIEM');
  });
});
