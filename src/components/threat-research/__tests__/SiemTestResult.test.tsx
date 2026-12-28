import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useSiemTestRun } from '@/hooks/useSiemTestRun';
import type { JobStatus } from '@/hooks/useThreatResearchJobs';
import type { Integration } from '@/types/integration';
import type { GeneratedDetection, SiemTestResult as SiemTest } from '@/types/threatResearch';
import { SiemTestResult, siemTestLabel } from '../SiemTestResult';
import { DEFENDER, connection, detection, rejected, siemTest } from './siemTestFixtures';

const mocks = vi.hoisted(() => ({ toast: vi.fn(), onTest: vi.fn(), onRefresh: vi.fn() }));
vi.mock('@/hooks/useToast', () => ({ useToast: () => ({ showToast: mocks.toast }) }));

/** The section together with the state that the card keeps for it. */
function Subject({ det, jobStatus, sessionActive }: {
  det: GeneratedDetection; jobStatus: JobStatus | null; sessionActive: boolean;
}) {
  const { testing, start } = useSiemTestRun({
    testedAt: det.siem_test?.tested_at ?? null, jobStatus, sessionActive,
    onTest: mocks.onTest, onRefresh: mocks.onRefresh,
  });
  return <SiemTestResult detection={det} testing={testing} sessionActive={sessionActive} onTest={start} />;
}
const view = (det: GeneratedDetection, jobStatus: JobStatus | null = null, sessionActive = false) =>
  <Subject det={det} jobStatus={jobStatus} sessionActive={sessionActive} />;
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

  it.each([
    [siemTest(), 'Tested in Production.'],
    [rejected(), 'Tested in Production.'],
    [siemTest({ status: 'missing_data' }), 'Tested in Production.'],
    [siemTest({ status: 'not_tested', reason: 'timeout' }), 'Connection: Production'],
  ])('names the connection (%#)', (test, text) => {
    show(test);
    expect(screen.getByText(text)).toBeTruthy();
  });

  it('names no connection when none was used', () => {
    show(siemTest({
      status: 'not_tested', reason: 'no_connection', integration_id: null, integration_name: null,
    }));
    expect(screen.queryByText(/^(Tested in|Connection:)/)).toBeNull();
  });

  it.each([
    ['no_connection', 'is not connected'], ['unreachable', 'did not answer'], ['access_denied', 'refused access'],
  ] as const)('names the connection only once after %s', (reason, what) => {
    show(siemTest({ status: 'not_tested', reason }));
    expect(status()).toBe(`Not tested: Production ${what}`);
    expect(screen.queryByText(/^(Tested in|Connection:)/)).toBeNull();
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
    else expect(screen.queryByText(/automatic|fixed/i)).toBeNull();
  });

  describe('after a fix that was rejected too', () => {
    const version = (n: number, query: string, problems: string[], source = 'siem_fix') =>
      ({ version: n, query, source, created_at: '2026-12-26T10:00:00Z', validation: { checked: true, problems } });
    const failed = (versions: object[], over: Partial<SiemTest> = {}) => detection({
      siem_test: rejected({ fix: { outcome: 'still_failing', note: null, first_error: 'x' }, ...over }),
      candidate_versions: versions as GeneratedDetection['candidate_versions'], active_version: 1,
    });
    const original = version(1, detection().query, ["'where' operator: bad column"], 'generated');

    it('shows the error of the latest fix next to the first one', () => {
      render(view(failed([original, version(2, 'b', ['Second error']), version(3, 'c', ['Third error'])])));
      expect(screen.getByText("'where' operator: bad column")).toBeTruthy();
      expect(screen.getByText('The latest fix, version 3, was rejected with another error:')).toBeTruthy();
      expect(screen.getByText('Third error')).toBeTruthy();
      expect(screen.queryByText('Second error')).toBeNull();
      expect(screen.queryByText(/One automatic fix/)).toBeNull();
    });

    it('does not repeat the same error', () => {
      render(view(failed([original, version(2, 'b', ["'where' operator: bad column"])])));
      expect(screen.getByText('The latest fix, version 2, was rejected with the same error.')).toBeTruthy();
      expect(screen.getAllByText("'where' operator: bad column")).toHaveLength(1);
    });

    it('still says why the last try gave no new version', () => {
      const fix = { outcome: 'cannot_fix', note: 'Unknown column', first_error: 'x' } as const;
      render(view(failed([original, version(2, 'b', ['Second error'])], { fix })));
      expect(screen.getByText('Second error')).toBeTruthy();
      expect(screen.getByText('Not fixed automatically: Unknown column')).toBeTruthy();
    });

    it('ignores a failed fix that is older than the active query', () => {
      const active = version(3, detection().query, ["'where' operator: bad column"]);
      render(view(failed([version(1, 'a', ['x'], 'generated'), version(2, 'b', ['Second error']), active])));
      expect(screen.queryByText('Second error')).toBeNull();
      expect(screen.getByText('One automatic fix was tried and also failed.')).toBeTruthy();
    });
  });

  it('adds guidance to a rejected query only when it says something specific', () => {
    const guidance = `${DEFENDER} has no table named Foo. Correct the name, then test the query again.`;
    const { unmount } = show(rejected({ guidance }));
    expect(screen.getByText(guidance)).toBeTruthy();
    unmount();
    show(rejected({ guidance: `Fix the query so that it runs in ${DEFENDER}, then test it again.` }));
    expect(screen.queryByText(/Fix the query/)).toBeNull();
  });

  it.each([siemTest, rejected])('lists the warnings of a test (%#)', result => {
    show(result({ warnings: ['Query does not return a Timestamp column', 'Query does not return a ReportId column'] }));
    expect(screen.getByText('Query does not return a Timestamp column')).toBeTruthy();
    expect(screen.getByText('Query does not return a ReportId column')).toBeTruthy();
  });

  it('does not blame the query for missing data', () => {
    show(siemTest({ status: 'missing_data', hit_count: null, error_message: 'no such index [logs-x]' }));
    expect(screen.getByText(`Data not found in ${DEFENDER}`)).toBeTruthy();
    expect(screen.getByText('no such index [logs-x]')).toBeTruthy();
    expect(screen.getByText('The query may be fine. This table, index or field is not in your environment.'))
      .toBeTruthy();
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
    const test = siemTest({
      status: 'not_tested', reason, siem, integration_name: null, hit_count: null, guidance: 'Do this next.',
    });
    show(test);
    expect(status()).toBe(text);
    expect(screen.getByText('Do this next.')).toBeTruthy();
    expect(siemTestLabel(test)).toBe(text);
  });

  // The guidance texts are the ones the server sends.
  it.each([
    ['repeats the result', 'Splunk', null, "Queries for Splunk can't be tested yet.", false],
    ['says what to do', null, null, 'Choose a SIEM when you start the research to have its queries tested.', true],
    [
      'comes from the connected SIEM', 'Elastic Security', 'integration-1',
      'KQL queries need Elasticsearch 9.0 or later.', true,
    ],
  ])('handles guidance that %s', (_name, siem, integration_id, guidance, shown) => {
    show(siemTest({ status: 'not_tested', reason: 'unsupported_siem', siem, integration_id, guidance }));
    expect(screen.queryByText(guidance) !== null).toBe(shown);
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
    show(siemTest());
    expect(button()!.textContent).toBe('Test again');
  });

  it('offers to fix a rejected query, and says what happens', async () => {
    show(rejected());
    expect(button()!.textContent).toBe('Fix with AI');
    expect(screen.getByText(/uses AI credit/)).toBeTruthy();
    await click();
    expect(mocks.onTest).toHaveBeenCalledTimes(1);
    expect(status()).toBe('Testing and fixing the query…');
  });

  it('offers no fix where no test can be started', () => {
    show(rejected(), null, true);
    expect(button()).toBeNull();
    expect(screen.queryByText(/uses AI credit/)).toBeNull();
  });

  it('offers no test while the session is active, or for a platform that cannot be tested', () => {
    const { unmount } = show(siemTest(), null, true);
    expect(button()).toBeNull();
    unmount();
    show(siemTest({ status: 'not_tested', reason: 'unsupported_siem', siem: 'Splunk', integration_id: null }));
    expect(button()).toBeNull();
  });

  it('offers no test for a discarded detection, but keeps its result', () => {
    render(view(detection({ archived: true, siem_test: rejected() })));
    expect(status()).toBe(`${DEFENDER} rejected this query`);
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

describe('the next step after a query was not tested', () => {
  const untested = (reason: SiemTest['reason'], over: Partial<SiemTest> = {}) =>
    siemTest({ status: 'not_tested', reason, hit_count: null, guidance: 'What the server suggests.', ...over });
  const step = (
    siem_test: SiemTest, connections: Integration[] | null, props: { sessionActive?: boolean; archived?: boolean } = {},
  ) => render(
    <MemoryRouter>
      <SiemTestResult
        detection={detection({ siem_test, archived: props.archived ?? false })}
        testing={false}
        sessionActive={props.sessionActive ?? false}
        chosenConnectionId={null}
        connections={connections}
        onTest={mocks.onTest}
      />
    </MemoryRouter>,
  );
  const nothingFound = untested('no_connection', { integration_id: null, integration_name: null });
  const offline = connection({ status: 'error' });
  const repaired = connection({ last_tested_at: '2026-12-26T12:00:00Z' });

  it.each([
    ['Connect Microsoft Defender XDR', '/settings/integrations', nothingFound, [], false],
    ['Reconnect Production', '/settings/integrations/integration-1', untested('no_connection'), [offline], false],
    ['Check connection', '/settings/integrations/integration-1', untested('unreachable'), [connection()], true],
    ['Check connection', '/settings/integrations/integration-1', untested('access_denied'), [connection()], true],
  ])('links to "%s"', (name, href, test, connections, canTest) => {
    step(test, connections);
    const link = screen.getByRole('link', { name });
    expect(link.tagName).toBe('A');
    expect(link.getAttribute('href')).toBe(href);
    expect(screen.getByText('What the server suggests.')).toBeTruthy();
    expect(button() !== null).toBe(canTest);
  });

  it.each([
    ['timeout', untested('timeout'), 'Test again'],
    ['no permission', untested('no_permission'), 'Test again'],
    ['a language that this SIEM cannot run', untested('unsupported_siem'), 'Test again'],
    ['a rejection', rejected(), 'Fix with AI'],
  ])('offers only the test after %s', (_name, test, label) => {
    step(test, [connection()]);
    expect(screen.queryByRole('link')).toBeNull();
    expect(button()!.textContent).toBe(label);
  });

  it.each([
    ['no_connection', nothingFound], ['no_connection', untested('no_connection')],
    ['unreachable', untested('unreachable')], ['access_denied', untested('access_denied')],
  ])('says that the connection works again after %s (%#)', (_reason, test) => {
    step(test, [repaired]);
    expect(screen.getByText('Production is connected. You can test this query now.')).toBeTruthy();
    expect(screen.queryByText('What the server suggests.')).toBeNull(); // it was done
    expect(screen.queryByRole('link')).toBeNull();
    expect(button()!.textContent).toBe('Test again');
  });

  it('promises no test that cannot be started', () => {
    const { unmount } = step(untested('unreachable'), [repaired], { sessionActive: true });
    expect(screen.queryByText(/You can test this query now/)).toBeNull();
    expect(button()).toBeNull();
    unmount();
    step(untested('no_connection'), [offline], { archived: true });
    expect(screen.queryByRole('link')).toBeNull();
    expect(button()).toBeNull();
  });

  it('shows the name of a connection as text', () => {
    step(untested('no_connection'), [connection({ status: 'error', name: '<b>Lab</b>' })]);
    expect(screen.getByRole('link', { name: 'Reconnect <b>Lab</b>' }).children).toHaveLength(0);
  });

  it('offers the test while the connections are unknown', () => {
    step(untested('no_connection'), null);
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.getByText('What the server suggests.')).toBeTruthy();
    expect(button()!.textContent).toBe('Test again');
  });
});

describe('while a test runs', () => {
  it.each(['pending', 'running'] as const)('hides the old result and the button when the job is %s', jobStatus => {
    show(rejected(), jobStatus);
    expect(status()).toBe('Testing and fixing the query…');
    expect(screen.queryByText(/bad column/)).toBeNull();
    expect(button()).toBeNull();
  });

  it('shows the testing state at once and starts one test', async () => {
    mocks.onTest.mockReturnValue(new Promise(() => {}));
    show(rejected());
    const testAgain = button()!;
    // Both clicks land before React can replace the button.
    await act(async () => { fireEvent.click(testAgain); fireEvent.click(testAgain); });
    expect(status()).toBe('Testing and fixing the query…');
    expect(button()).toBeNull();
    expect(mocks.onTest).toHaveBeenCalledTimes(1);
  });

  it('returns to the previous result and says why when the test cannot start', async () => {
    mocks.onTest.mockRejectedValue(new Error('Too many query tests. Wait a few minutes and try again.'));
    show(rejected());
    await click();
    expect(mocks.toast).toHaveBeenCalledWith('error', 'Too many query tests. Wait a few minutes and try again.');
    expect(status()).toBe(`${DEFENDER} rejected this query`);
    expect(button()!.textContent).toBe('Fix with AI');
  });

  it('shows the new result in the same announced region', async () => {
    const { rerender } = show(rejected());
    const region = screen.getByRole('status');
    await click();
    rerender(view(detection({ siem_test: rejected() }), 'running'));
    expect(region.textContent).toBe('Testing and fixing the query…');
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
    expect(status()).toBe('Testing and fixing the query…');
    expect(mocks.onRefresh).toHaveBeenCalledTimes(1);
    // The job stored nothing: the last known result is all there is.
    act(() => { vi.advanceTimersByTime(5_000); });
    expect(status()).toBe(`${DEFENDER} rejected this query`);
  });

  it('gives up after 10 minutes, also when the job still reads as running', async () => {
    vi.useFakeTimers();
    show(rejected(), 'running');
    act(() => { vi.advanceTimersByTime(599_000); });
    expect(status()).toBe('Testing and fixing the query…');
    act(() => { vi.advanceTimersByTime(1_000); });
    expect(status()).toBe(`${DEFENDER} rejected this query`);

    await click(); // and the button works again
    expect(status()).toBe('Testing and fixing the query…');
    expect(mocks.onTest).toHaveBeenCalledTimes(1);
  });

  it('follows the next test after it gave up on one', () => {
    vi.useFakeTimers();
    const { rerender } = show(rejected(), 'running');
    act(() => { vi.advanceTimersByTime(600_000); });
    rerender(view(detection({ siem_test: rejected() }), 'completed'));
    rerender(view(detection({ siem_test: rejected() }), 'running'));
    expect(status()).toBe('Testing and fixing the query…');
  });

  it('waits longer in a running session, where tests queue up', () => {
    vi.useFakeTimers();
    show(null, 'pending', true);
    act(() => { vi.advanceTimersByTime(1_200_000); });
    expect(status()).toBe('Testing in your SIEM…');
  });

  it('moves the focus from the button to the status', async () => {
    show(rejected());
    button()!.focus();
    await click();
    expect(document.activeElement).toBe(screen.getByRole('status'));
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
