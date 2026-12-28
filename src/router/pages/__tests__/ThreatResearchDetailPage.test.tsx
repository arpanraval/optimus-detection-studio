import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFENDER, behaviour, connection, detection, rejected, session, siemTest,
} from '@/components/threat-research/__tests__/siemTestFixtures';
import type { AttackBehaviour, DetectionOpportunity, ThreatResearchTree } from '@/types/threatResearch';
import { ThreatResearchDetailPage } from '../ThreatResearchDetailPage';

const mocks = vi.hoisted(() => ({
  session: null as unknown, siemTestStatus: null as string | null, refetch: vi.fn(), refetchJobs: vi.fn(),
  test: vi.fn(), save: vi.fn(), resume: vi.fn(), toast: vi.fn(), connections: vi.fn(),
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
    byLeaf: new Map(mocks.siemTestStatus ? [['b1/o1', { siem_test_status: mocks.siemTestStatus }]] : []),
    attackResearchActive: new Set(), singletonActive: false, currentPhase: null, refetch: mocks.refetchJobs,
  }),
}));
vi.mock('@/lib/threatResearchService', () => ({
  testDetectionsInSiem: mocks.test, saveDetectionFromLeaf: mocks.save, resumeFailedSession: mocks.resume,
}));
vi.mock('@/components/threat-research/ResearchHeader', () => ({ ResearchHeader: () => null }));
vi.mock('@/components/threat-research/ResearchActivityConsole', () => ({ ResearchActivityConsole: () => null }));
vi.mock('@/components/threat-research/ResearchCanvas', () => ({
  ResearchCanvas: ({ tree, activeBehaviourIds, onLeafClick }: {
    tree: ThreatResearchTree; activeBehaviourIds: ReadonlySet<string>;
    onLeafClick: (b: AttackBehaviour, o: DetectionOpportunity) => void;
  }) => (
    <div>
      <p>active: {[...activeBehaviourIds].join() || 'none'}</p>
      {tree.behaviours.flatMap(b => b.opportunities.map(o => (
        <button key={o.id} onClick={() => onLeafClick(b, o)}>open {o.id}</button>
      )))}
    </div>
  ),
}));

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
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Test again' })); });

    mocks.siemTestStatus = 'running';
    rerender(page());
    expect(screen.getByText('active: b1')).toBeTruthy();
    expect(screen.getByText('Testing in your SIEM…')).toBeTruthy();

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
    fireEvent.click(screen.getByText('open o1'));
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
    expect(screen.getByRole('link', { name: 'Check connection' }).getAttribute('href'))
      .toBe('/settings/integrations/integration-1');
  });

  it('opens a session from before SIEM tests', () => {
    mocks.session = session(detection());
    render(page());
    fireEvent.click(screen.getByText('open o1'));
    expect(screen.getByText('Not tested yet')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Test in SIEM' })).toBeTruthy();
  });
});

describe('resuming a session', () => {
  it.each([
    [{ retried: 0, planner_reset: 1 }, 'Planning started again'],
    [{ retried: 2, planner_reset: 1 }, 'Planning started again'],
    [{ retried: 1, planner_reset: 0 }, 'Resumed 1 failed leaf'],
    [{ retried: 0, planner_reset: 0 }, 'No failed leaves to resume'],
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
  const card = () => screen.queryByRole('complementary');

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
