import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFENDER, behaviour, connection, detection, rejected, session, siemTest,
} from '@/components/threat-research/__tests__/siemTestFixtures';
import type {
  AttackBehaviour, DetectionOpportunity, SiemTestResult, ThreatResearchSession, ThreatResearchTree,
} from '@/types/threatResearch';
import { ThreatResearchDetailPage } from '../ThreatResearchDetailPage';

const mocks = vi.hoisted(() => ({
  session: null as unknown, siemTestStatus: null as string | null, siemTestJobs: {} as Record<string, string>,
  refetch: vi.fn(), refetchJobs: vi.fn(), test: vi.fn(), save: vi.fn(), discard: vi.fn(), resume: vi.fn(),
  toast: vi.fn(), connections: vi.fn(),
}));
vi.mock('@/hooks/useToast', () => ({ useToast: () => ({ showToast: mocks.toast }) }));
vi.mock('@/context/PermissionsContext', () => ({
  usePermissions: () => ({ hasRole: () => true, isLoading: false, userId: 'user-1' }),
}));
vi.mock('@/hooks/useSiemConnections', () => ({ useSiemConnections: mocks.connections }));
vi.mock('@/hooks/useThreatResearchSession', () => ({
  useThreatResearchSession: () => ({ session: mocks.session, loading: false, error: null, refetch: mocks.refetch }),
}));
vi.mock('@/hooks/useThreatResearchEvents', () => ({ useThreatResearchEvents: () => [] }));
vi.mock('@/hooks/useThreatResearchJobs', () => ({
  useThreatResearchJobs: () => ({
    byLeaf: new Map(Object.entries({
      ...(mocks.siemTestStatus && { 'b1/o1': mocks.siemTestStatus }), ...mocks.siemTestJobs,
    }).map(([id, siem_test_status]) => [id, { siem_test_status }])),
    attackResearchActive: new Set(), singletonActive: false, currentPhase: null, refetch: mocks.refetchJobs,
  }),
}));
vi.mock('@/lib/threatResearchService', () => ({
  testDetectionsInSiem: mocks.test, saveDetectionFromLeaf: mocks.save, resumeFailedSession: mocks.resume,
  archiveLeaf: mocks.discard,
}));
vi.mock('@/components/threat-research/ResearchHeader', () => ({
  ResearchHeader: ({ onViewChange }: { onViewChange: (view: string) => void }) =>
    ['canvas', 'list', 'research'].map(view => (
      <button key={view} onClick={() => onViewChange(view)}>view {view}</button>
    )),
}));
vi.mock('@/components/threat-research/ResearchActivityConsole', () => ({ ResearchActivityConsole: () => null }));
vi.mock('@/components/threat-research/ResearchCanvas', () => ({
  ResearchCanvas: ({ tree, activeBehaviourIds, onLeafClick }: {
    tree: ThreatResearchTree; activeBehaviourIds: ReadonlySet<string>;
    onLeafClick: (b: AttackBehaviour, o: DetectionOpportunity) => void;
  }) => (
    <div>
      <p>active: {[...activeBehaviourIds].join() || 'none'}</p>
      {tree.behaviours.flatMap(b => b.opportunities.map(o => (
        <button key={`${b.id}/${o.id}`} onClick={() => onLeafClick(b, o)}>open {o.id}</button>
      )))}
    </div>
  ),
}));

const card = () => screen.queryByRole('complementary');
const page = () => (
  <MemoryRouter initialEntries={['/research/session-1']}>
    <Routes><Route path="/research/:id" element={<ThreatResearchDetailPage />} /></Routes>
  </MemoryRouter>
);

describe('SIEM tests on the research page', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.test.mockResolvedValue(['b1/o1']);
    mocks.connections.mockReturnValue(null);
    mocks.siemTestStatus = null;
  });
  afterEach(() => { vi.useRealTimers(); });

  it('shows the new result in the open card', async () => {
    mocks.session = session(detection({ siem_test: rejected() }));
    const { rerender } = render(page());
    fireEvent.click(screen.getByText('open o1'));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Fix with AI' })); });

    mocks.siemTestStatus = 'running';
    rerender(page());
    expect(screen.getByText('active: b1')).toBeTruthy();
    expect(screen.getByText('Testing and fixing the query…')).toBeTruthy();

    mocks.siemTestStatus = 'completed';
    mocks.session = session(detection({ siem_test: siemTest({ tested_at: '2026-12-26T11:00:00Z' }) }));
    rerender(page());
    expect(screen.getByText(`Runs in ${DEFENDER}`)).toBeTruthy();
    expect(screen.queryByText(`${DEFENDER} rejected this query`)).toBeNull();
  });

  it('reloads the session and its jobs while a test in a finished session is waiting', () => {
    vi.useFakeTimers();
    mocks.siemTestStatus = 'running';
    mocks.session = session(detection({ siem_test: rejected() }));
    render(page());
    act(() => { vi.advanceTimersByTime(10_000); });
    expect(mocks.refetch).toHaveBeenCalledTimes(1);
    expect(mocks.refetchJobs).toHaveBeenCalledTimes(1);
  });

  it('tells the open card about the connections of the user', () => {
    mocks.connections.mockReturnValue([connection()]);
    mocks.session = session(detection({ siem_test: siemTest({ status: 'not_tested', reason: 'unreachable' }) }));
    render(page());
    fireEvent.click(screen.getByText('open o1'));
    expect(mocks.connections).toHaveBeenCalledWith('user-1');
    expect(within(card()!).getByRole('link', { name: 'Check connection' }).getAttribute('href'))
      .toBe('/settings/integrations/integration-1');
  });

  it('opens a session from before SIEM tests', () => {
    mocks.session = session(detection());
    render(page());
    fireEvent.click(screen.getByText('open o1'));
    expect(within(card()!).getByText('Not tested yet')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Test in SIEM' })).toBeTruthy();
  });
});

describe('resuming a session', () => {
  it.each([
    [{ retried: 0, planner_reset: 1 }, 'Planning started again'],
    [{ retried: 2, planner_reset: 1 }, 'Planning started again'],
    [{ retried: 1, planner_reset: 0 }, 'Restarted 1 failed step'],
    [{ retried: 2, planner_reset: 0 }, 'Restarted 2 failed steps'],
    [{ retried: 0, planner_reset: 0 }, 'Nothing to resume'],
  ])('says what happens (%o)', async (answer, text) => {
    vi.resetAllMocks();
    mocks.connections.mockReturnValue(null);
    mocks.resume.mockResolvedValue(answer);
    mocks.session = session(detection(), { status: 'failed' });
    render(page());
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Resume from failures' })); });
    expect(mocks.toast).toHaveBeenCalledWith('success', text);
  });
});

describe('running the planner again', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.connections.mockReturnValue(null);
    mocks.resume.mockResolvedValue({ retried: 0, planner_reset: 1 });
    const current = session(detection());
    mocks.session = { ...current, tree: { ...current.tree, planner_status: 'degraded' } };
    render(page());
    fireEvent.click(screen.getByRole('button', { name: 'Re-run planner' }));
  });

  it('says what is lost, and does nothing when the user cancels', () => {
    expect(screen.getByRole('dialog').textContent).toContain('All 1 detections in this research are removed');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(mocks.resume).not.toHaveBeenCalled();
  });

  it('starts after the user confirms', async () => {
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Rewrite detections' })); });
    expect(mocks.resume).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('a run that ended with failed detections', () => {
  const open = (failure: Parameters<typeof detection>[0]) => {
    vi.resetAllMocks();
    mocks.connections.mockReturnValue(null);
    mocks.session = session(detection(failure), {
      status: 'partial', failure_reason: '0 ready to review, 1 could not be generated.',
    });
    render(page());
  };

  it('counts what is still missing', () => {
    open({ query: '', qa_error: 'engineer_failed' });
    expect(screen.getByText('1 of 1 detections could not be generated.')).toBeTruthy();
  });

  it('stops saying so once every detection has a query', () => {
    open({});
    expect(screen.queryByText(/could not be generated/)).toBeNull();
    expect(screen.queryByText(/Finished/)).toBeNull();
  });
});

describe('the status row above the list and research views', () => {
  const emptyStrips = (container: HTMLElement) =>
    [...container.querySelectorAll('div.border-b')].filter(strip => strip.textContent === '');

  it.each([
    ['completed', null], ['partial', 'Finished — some detections need review.'], ['failed', 'Failed.'],
    ['cancelled', 'Cancelled.'], ['pending', 'Research in progress'], ['running', 'Research in progress'],
  ] as const)('is there only when it has something to say: %s', (status, text) => {
    vi.resetAllMocks();
    mocks.connections.mockReturnValue(null);
    const failed = status === 'partial' ? { query: '', qa_error: 'engineer_failed' } : {};
    mocks.session = session(detection(failed), { status });
    const { container } = render(page());
    for (const view of ['list', 'research']) {
      fireEvent.click(screen.getByText(`view ${view}`));
      if (text) expect(screen.getByText(text)).toBeTruthy();
      expect(emptyStrips(container)).toEqual([]);
    }
  });
});

describe('the detection card on the research page', () => {
  const versions = (name: string) => ['v1', 'v2'].map((label, i) => ({
    version: i + 1, query: `${name} ${label}`, source: i ? 'siem_fix' as const : 'generated' as const,
    created_at: '2026-12-26T10:00:00Z', validation: { checked: true, problems: [] },
  }));
  const versioned = (name: string) => detection({
    id: `d-${name}`, name, query: `${name} v2`, active_version: 2, candidate_versions: versions(name),
    siem_test: siemTest(),
  });
  const twoDetections = () => {
    const parent = behaviour(versioned('A'));
    const [first] = parent.opportunities;
    parent.opportunities.push({ ...first, id: 'o2', title: 'Second', detection: versioned('B') });
    const current = session(versioned('A'));
    return { ...current, tree: { ...current.tree, behaviours: [parent] } };
  };

  beforeEach(() => {
    vi.resetAllMocks();
    localStorage.clear();
    mocks.connections.mockReturnValue(null);
    mocks.siemTestStatus = null;
    mocks.save.mockResolvedValue({ detection_id: 'saved-detection', tree_patched: true });
  });

  it('shows and saves the active version of the next detection, at the width the user chose', async () => {
    mocks.session = twoDetections();
    render(page());
    fireEvent.click(screen.getByText('open o1'));
    fireEvent.mouseDown(screen.getByLabelText('Resize panel'), { clientX: 500 });
    fireEvent.mouseMove(window, { clientX: 400 });
    fireEvent.mouseUp(window);
    expect(card()!.style.width).toBe('620px');
    fireEvent.click(screen.getByRole('button', { name: /^v1/ }));
    expect(within(card()!).getByText('A v1')).toBeTruthy();

    fireEvent.click(screen.getByText('open o2'));
    expect(within(card()!).getByText('B v2')).toBeTruthy();
    expect(card()!.style.width).toBe('620px');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save to Library' })); });
    expect(mocks.save).toHaveBeenCalledWith(
      expect.anything(), 'b1', 'o2', expect.objectContaining({ query: 'B v2', active_version: 2 }), 'B v2',
    );
  });

  it('stays closed when its detection is gone and later comes back', () => {
    mocks.session = session(detection());
    const { rerender } = render(page());
    fireEvent.click(screen.getByText('open o1'));
    const { tree, ...rest } = session(detection());
    mocks.session = { ...rest, tree: { ...tree, behaviours: [] } };
    rerender(page());
    expect(card()).toBeNull();
    mocks.session = session(detection({ name: 'A different one' }));
    rerender(page());
    expect(card()).toBeNull();
  });

  it('neither stays open nor keeps its state when another research session is shown', () => {
    mocks.session = twoDetections();
    const { rerender } = render(page());
    fireEvent.click(screen.getByText('open o1'));
    fireEvent.click(screen.getByRole('button', { name: /^v1/ }));
    mocks.session = { ...twoDetections(), id: 'session-2' };
    rerender(page());
    expect(card()).toBeNull();
    fireEvent.click(screen.getByText('open o1'));
    expect(within(card()!).getByText('A v2')).toBeTruthy();
  });

  it('stays open while the session is loading', () => {
    mocks.session = session(detection());
    const { rerender } = render(page());
    fireEvent.click(screen.getByText('open o1'));
    for (const unloaded of [null, { ...session(detection()), tree: null }]) {
      mocks.session = unloaded;
      rerender(page());
      mocks.session = session(detection());
      rerender(page());
      expect(card()).toBeTruthy();
    }
  });
});

describe('the SIEM tests bar on the research page', () => {
  const LATER = '2026-12-26T11:00:00Z';
  const untested = siemTest({ status: 'not_tested', reason: 'timeout', hit_count: null });
  /** One behaviour for each list of results, with the detections o1, o2, ... named b1/o1, b1/o2, ... */
  const results = (groups: (SiemTestResult | null)[][], over: Partial<ThreatResearchSession> = {}) => {
    const current = session(detection(), over);
    const behaviours = groups.map((tests, i) => {
      const parent = { ...behaviour(detection()), id: `b${i + 1}`, title: `Behaviour ${i + 1}` };
      const opportunities = tests.map((siem_test, j) => {
        const name = `b${i + 1}/o${j + 1}`;
        return { ...parent.opportunities[0], id: `o${j + 1}`, detection: detection({ id: name, name, siem_test }) };
      });
      return { ...parent, opportunities };
    });
    return { ...current, tree: { ...current.tree, behaviours } };
  };
  const bar = () => screen.queryByRole('region', { name: 'SIEM tests' });
  const progress = () => within(bar()!).getByRole('status').textContent;
  const counts = () =>
    within(bar()!).getAllByRole('button').map(b => b.textContent).filter(name => !name!.startsWith('Test '));
  const testButton = () => within(bar()!).queryByRole('button', { name: /^Test / });
  const click = (name: string) => act(async () => { fireEvent.click(screen.getByRole('button', { name })); });
  const rows = () =>
    screen.queryAllByRole('checkbox').map(box => box.getAttribute('aria-label')!.replace('Select ', ''));
  /** "Select all ready" leaves rejected queries out, so these are ticked one by one. */
  const tickAll = () => screen.getAllByRole('checkbox').forEach(box => fireEvent.click(box));

  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetAllMocks();
    mocks.connections.mockReturnValue(null);
    mocks.siemTestStatus = null;
    mocks.siemTestJobs = {};
    mocks.session = results([[untested, untested], [untested, siemTest()]]);
    mocks.test.mockResolvedValue(['b1/o1', 'b1/o2', 'b2/o1']);
  });
  afterEach(() => { vi.useRealTimers(); });

  it.each(['completed', 'partial', 'failed'] as const)('is shown in every view of a %s session', status => {
    mocks.session = results([[untested, siemTest()]], { status });
    render(page());
    for (const view of ['canvas', 'list', 'research']) {
      fireEvent.click(screen.getByText(`view ${view}`));
      expect(counts()).toEqual(['1 run', '1 not tested']);
    }
  });

  it.each(['pending', 'running', 'cancelled'] as const)('is neither shown nor reloaded on a %s session', status => {
    mocks.siemTestJobs = { 'b1/o1': 'running' };
    mocks.session = results([[untested]], { status });
    render(page());
    act(() => { vi.advanceTimersByTime(20_000); });
    expect(bar()).toBeNull();
    expect(mocks.refetch).not.toHaveBeenCalled();
  });

  it('shows the results in the research of another user, but offers neither a test nor a connection', () => {
    const silent = siemTest({ status: 'not_tested', reason: 'unreachable', hit_count: null });
    mocks.connections.mockReturnValue([connection({ last_tested_at: LATER })]);
    const shown = (user_id: string) => {
      mocks.session = results([[silent, siemTest()]], { user_id });
      const { unmount } = render(page());
      expect(counts()).toEqual(['1 run', '1 not tested']);
      const text = bar()!.textContent;
      fireEvent.click(screen.getByText('open o1'));
      fireEvent.click(screen.getByText('view list'));
      fireEvent.click(screen.getByRole('checkbox', { name: 'Select b1/o1' }));
      const offers = screen.queryAllByRole('button', { name: /^Test / }).map(b => b.textContent);
      const links = screen.queryAllByRole('link', { name: /connect/i }).length;
      unmount();
      return { text, offers, links };
    };
    const own = shown('user-1');
    expect(own.offers).toEqual(['Test 1 untested', 'Test selected', 'Test again']);
    expect(own.text).toContain('Production is connected. 1 query can be tested now.');

    expect(shown('user-2')).toEqual({
      text: 'SIEM tests1 run·1 not testedProduction did not answer.', offers: [], links: 0,
    });
    mocks.connections.mockReturnValue([connection()]);
    expect(shown('user-1').links).toBe(2);
    expect(shown('user-2').links).toBe(0);
  });

  it('is not shown without a query that can be tested', () => {
    mocks.session = session(detection({ archived: true }));
    render(page());
    expect(bar()).toBeNull();
  });

  it('follows the tests of a click to their end', async () => {
    const { rerender } = render(page());
    await click('Test 3 untested');
    expect(mocks.test).toHaveBeenCalledExactlyOnceWith('session-1', ['b1/o1', 'b1/o2', 'b2/o1']);
    expect(progress()).toBe('Testing 1 of 3…'); // before any job is known
    expect(testButton()).toBeNull();

    mocks.siemTestJobs = { 'b1/o1': 'running', 'b1/o2': 'running', 'b2/o1': 'pending' };
    rerender(page());
    expect(progress()).toBe('Testing 1 of 3…');

    mocks.siemTestJobs = { 'b1/o1': 'completed', 'b1/o2': 'running', 'b2/o1': 'running' };
    rerender(page());
    expect(progress()).toBe('Testing 2 of 3…');

    // The last jobs are known to have ended before their results are here.
    mocks.siemTestJobs = { 'b1/o1': 'completed', 'b1/o2': 'completed', 'b2/o1': 'completed' };
    expect(mocks.refetch).not.toHaveBeenCalled();
    rerender(page());
    expect(progress()).toBe('Testing 3 of 3…');
    expect(mocks.refetch).toHaveBeenCalledTimes(1);
    expect(mocks.refetchJobs).toHaveBeenCalledTimes(1);

    const passed = siemTest({ tested_at: LATER });
    mocks.session = results([
      [passed, rejected({ tested_at: LATER })], [{ ...untested, tested_at: LATER }, siemTest()],
    ]);
    rerender(page());
    expect(counts()).toEqual(['2 run', '1 rejected', '1 not tested']);
    expect(testButton()!.textContent).toBe('Test 1 untested');
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(mocks.refetch).toHaveBeenCalledTimes(1);
  });

  it('knows that a test is over from its result alone', async () => {
    mocks.siemTestJobs = { 'b1/o1': 'completed', 'b1/o2': 'completed' }; // of earlier tests
    mocks.session = results([[untested, untested]]);
    mocks.test.mockResolvedValue(['b1/o1', 'b1/o2']);
    const { rerender } = render(page());
    await click('Test 2 untested');
    expect(progress()).toBe('Testing 1 of 2…');
    mocks.session = results([[siemTest({ tested_at: LATER }), untested]]);
    rerender(page());
    expect(progress()).toBe('Testing 2 of 2…');
    mocks.session = results([[siemTest({ tested_at: LATER }), siemTest({ tested_at: LATER })]]);
    rerender(page());
    expect(counts()).toEqual(['2 run']);
  });

  it('counts only the tests that the server queued', async () => {
    mocks.test.mockResolvedValue(['b1/o1', 'b2/o1']);
    render(page());
    await click('Test 3 untested');
    expect(progress()).toBe('Testing 1 of 2…');
  });

  it('sends one request for two quick clicks, and claims no total before the answer', async () => {
    let answer = (_ids: string[]) => {};
    mocks.test.mockReturnValue(new Promise<string[]>(resolve => { answer = resolve; }));
    render(page());
    const button = testButton()!;
    act(() => { button.click(); button.click(); });
    expect(mocks.test).toHaveBeenCalledTimes(1);
    expect(progress()).toBe('Testing 3 queries…');
    await act(async () => answer(['b1/o1', 'b1/o2', 'b2/o1']));
    expect(progress()).toBe('Testing 1 of 3…');
  });

  it("shows the server's text when the tests cannot start, and offers them again", async () => {
    mocks.test.mockRejectedValue(new Error('Too many query tests. Wait a few minutes and try again.'));
    render(page());
    await click('Test 3 untested');
    expect(mocks.toast).toHaveBeenCalledWith('error', 'Too many query tests. Wait a few minutes and try again.');
    expect(testButton()!.textContent).toBe('Test 3 untested');
  });

  it('shows the tests that still run after a reload in the middle, and their results', () => {
    const passed = siemTest({ tested_at: LATER });
    mocks.siemTestJobs = { 'b1/o1': 'completed', 'b1/o2': 'running', 'b2/o1': 'pending' };
    mocks.session = results([[passed, untested], [untested, siemTest()]]);
    const { rerender } = render(page());
    expect(counts()).toEqual(['2 run', '2 not tested']);
    expect(progress()).toBe('Testing 2 queries…');
    act(() => { vi.advanceTimersByTime(20_000); });
    expect(mocks.refetch).toHaveBeenCalledTimes(2);

    mocks.siemTestJobs = { 'b1/o1': 'completed', 'b1/o2': 'completed', 'b2/o1': 'completed' };
    rerender(page());
    expect(mocks.refetch).toHaveBeenCalledTimes(3);
    expect(testButton()).toBeNull();
    mocks.session = results([[passed, passed], [passed, siemTest()]]);
    rerender(page());
    expect(counts()).toEqual(['4 run']);
  });

  it('ends when a job is over and its result never comes', async () => {
    mocks.siemTestJobs = { 'b1/o1': 'running' };
    const { rerender } = render(page());
    mocks.siemTestJobs = { 'b1/o1': 'failed' };
    rerender(page());
    expect(testButton()).toBeNull();
    act(() => { vi.advanceTimersByTime(5_000); });
    expect(testButton()!.textContent).toBe('Test 3 untested');
  });

  it('gives up on tests that never show up, but not on one that still runs', async () => {
    const { rerender } = render(page());
    await click('Test 3 untested');
    mocks.siemTestJobs = { 'b1/o1': 'running' };
    rerender(page());
    act(() => { vi.advanceTimersByTime(600_000); });
    expect(progress()).toBe('Testing 3 of 3…');
    mocks.siemTestJobs = {};
    mocks.session = results([[siemTest({ tested_at: LATER }), untested], [untested, siemTest()]]);
    rerender(page());
    expect(testButton()!.textContent).toBe('Test 2 untested');
  });

  it('gives up when no test of the click ever shows up', async () => {
    render(page());
    await click('Test 3 untested');
    act(() => { vi.advanceTimersByTime(599_000); });
    expect(testButton()).toBeNull();
    act(() => { vi.advanceTimersByTime(1_000); });
    expect(testButton()!.textContent).toBe('Test 3 untested');
  });

  it('tests the selection of the list the same way as the bar', async () => {
    render(page());
    fireEvent.click(screen.getByText('view list'));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select b1/o2' }));
    await click('Test selected');
    expect(mocks.test).toHaveBeenCalledExactlyOnceWith('session-1', ['b1/o2']);
    expect(screen.queryByText(/selected$/)).toBeNull();
    expect(testButton()).toBeNull();
  });

  describe('opens the list with one group', () => {
    beforeEach(() => {
      mocks.save.mockResolvedValue({ detection_id: 'saved-detection', tree_patched: true });
      mocks.session = results([[rejected(), siemTest()], [siemTest()], [null, rejected()]]);
    });

    it('from a count, and shows all again', async () => {
      render(page());
      await click('2 rejected');
      expect(screen.getByText('Showing: 2 rejected')).toBeTruthy();
      expect(rows()).toEqual(['b1/o1', 'b3/o2']);
      expect(screen.queryByText('Behaviour 2')).toBeNull();
      await click('1 not tested');
      expect(rows()).toEqual(['b3/o1']);
      await click('Show all');
      expect(screen.queryByText(/^Showing:/)).toBeNull();
      expect(rows()).toEqual(['b1/o1', 'b1/o2', 'b2/o1', 'b3/o1', 'b3/o2']);
    });

    it('leaves out detections that are not part of the counts', async () => {
      const current = results([[rejected(), rejected(), rejected()]]);
      Object.assign(current.tree.behaviours[0].opportunities[1].detection, { archived: true });
      Object.assign(current.tree.behaviours[0].opportunities[2].detection, { reused_from_library: true });
      mocks.session = current;
      render(page());
      await click('1 rejected');
      expect(rows()).toEqual(['b1/o1']);
    });

    it('selects and saves only what is visible', async () => {
      render(page());
      await click('2 rejected');
      expect(screen.getByText(/^2 detections/)).toBeTruthy();
      tickAll();
      expect(screen.getByText('2 selected')).toBeTruthy();
      await click('Save selected to Library');
      expect(mocks.save.mock.calls.map(([, b, o]) => `${b}/${o}`)).toEqual(['b1/o1', 'b3/o2']);
    });

    it('selects all ready ones of the group only', async () => {
      render(page());
      await click('2 run');
      await click('Select all ready (2)');
      await click('Save selected to Library');
      expect(mocks.save.mock.calls.map(([, b, o]) => `${b}/${o}`)).toEqual(['b1/o2', 'b2/o1']);
      await click('2 rejected');
      expect((screen.getByRole('button', { name: 'Select all ready' }) as HTMLButtonElement).disabled).toBe(true);
    });

    it('clears the selection when the filter changes or is cleared', async () => {
      render(page());
      fireEvent.click(screen.getByText('view list'));
      await click('Select all ready (3)');
      expect(screen.getByText('3 selected')).toBeTruthy();
      await click('2 rejected');
      expect(screen.queryByText(/selected$/)).toBeNull();
      tickAll();
      await click('Show all');
      expect(screen.queryByText(/selected$/)).toBeNull();
    });

    it('drops a detection that was tested meanwhile, also from the selection', async () => {
      const { rerender } = render(page());
      await click('2 rejected');
      tickAll();
      mocks.session = results([[siemTest({ tested_at: LATER }), siemTest()], [siemTest()], [null, rejected()]]);
      rerender(page());
      expect(rows()).toEqual(['b3/o2']);
      expect(screen.getByText('1 selected')).toBeTruthy();
      await click('Discard selected');
      expect(mocks.discard).toHaveBeenCalledTimes(1);

      mocks.session = results([[siemTest(), siemTest()], [siemTest()], [null, siemTest()]]);
      rerender(page());
      expect(screen.getByText('No detections in this group any more.')).toBeTruthy();
      expect(screen.queryByRole('table')).toBeNull();
      await click('Show all');
      expect(rows()).toHaveLength(5);
    });

    it('does not tick a detection again that left the group and came back', async () => {
      const before = mocks.session;
      const { rerender } = render(page());
      await click('2 rejected');
      tickAll();
      mocks.session = results([[siemTest({ tested_at: LATER }), siemTest()], [siemTest()], [null, rejected()]]);
      rerender(page());
      mocks.session = before;
      rerender(page());
      expect(rows()).toEqual(['b1/o1', 'b3/o2']);
      expect(screen.getByText('1 selected')).toBeTruthy();
    });

    it.each([
      ['the filtered rows', () => {}],
      ['an empty group', () => { mocks.session = results([[siemTest(), siemTest()]]); }],
    ])('keeps the keyboard focus in the list after "Show all" from %s', async (_name, change) => {
      const { rerender } = render(page());
      await click('2 rejected');
      change();
      rerender(page());
      const showAll = screen.getByRole('button', { name: 'Show all' });
      showAll.focus();
      await act(async () => { fireEvent.click(showAll); });
      expect(document.activeElement).not.toBe(document.body);
      expect(document.activeElement!.contains(screen.getByRole('table'))).toBe(true);
    });

    it('does not keep the filter for another session', async () => {
      const { rerender } = render(page());
      await click('2 rejected');
      mocks.session = { ...results([[rejected(), siemTest()]]), id: 'session-2' };
      rerender(page());
      expect(rows()).toEqual(['b1/o1', 'b1/o2']);
    });
  });
});
