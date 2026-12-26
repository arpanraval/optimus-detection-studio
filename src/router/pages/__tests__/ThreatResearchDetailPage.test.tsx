import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFENDER, detection, rejected, session, siemTest,
} from '@/components/threat-research/__tests__/siemTestFixtures';
import type { AttackBehaviour, DetectionOpportunity, ThreatResearchTree } from '@/types/threatResearch';
import { ThreatResearchDetailPage } from '../ThreatResearchDetailPage';

const mocks = vi.hoisted(() => ({
  session: null as unknown, siemTestStatus: null as string | null, refetch: vi.fn(), test: vi.fn(),
}));
vi.mock('@/hooks/useToast', () => ({ useToast: () => ({ showToast: vi.fn() }) }));
vi.mock('@/context/PermissionsContext', () => ({ usePermissions: () => ({ hasRole: () => true, isLoading: false }) }));
vi.mock('@/hooks/useThreatResearchSession', () => ({
  useThreatResearchSession: () => ({ session: mocks.session, loading: false, error: null, refetch: mocks.refetch }),
}));
vi.mock('@/hooks/useThreatResearchEvents', () => ({ useThreatResearchEvents: () => [] }));
vi.mock('@/hooks/useThreatResearchJobs', () => ({
  useThreatResearchJobs: () => ({
    byLeaf: new Map(mocks.siemTestStatus ? [['b1/o1', { siem_test_status: mocks.siemTestStatus }]] : []),
    attackResearchActive: new Set(), singletonActive: false, currentPhase: null,
  }),
}));
vi.mock('@/lib/threatResearchService', () => ({ testDetectionInSiem: mocks.test }));
vi.mock('@/components/threat-research/ResearchHeader', () => ({ ResearchHeader: () => null }));
vi.mock('@/components/threat-research/ResearchActivityConsole', () => ({ ResearchActivityConsole: () => null }));
vi.mock('@/components/threat-research/ResearchCanvas', () => ({
  ResearchCanvas: ({ tree, activeBehaviourIds, onLeafClick }: {
    tree: ThreatResearchTree; activeBehaviourIds: ReadonlySet<string>;
    onLeafClick: (b: AttackBehaviour, o: DetectionOpportunity) => void;
  }) => (
    <button onClick={() => onLeafClick(tree.behaviours[0], tree.behaviours[0].opportunities[0])}>
      active: {[...activeBehaviourIds].join() || 'none'}
    </button>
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
    mocks.test.mockResolvedValue(undefined);
    mocks.siemTestStatus = null;
  });

  it('shows the new result in the open card', async () => {
    mocks.session = session(detection({ siem_test: rejected() }));
    const { rerender } = render(page());
    fireEvent.click(screen.getByText('active: none'));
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

  it('opens a session from before SIEM tests', () => {
    mocks.session = session(detection());
    render(page());
    fireEvent.click(screen.getByText('active: none'));
    expect(screen.getByText('Not tested yet')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Test in SIEM' })).toBeTruthy();
  });
});
