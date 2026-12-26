import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DetectionCandidateVersion, GeneratedDetection, ThreatResearchSession } from '@/types/threatResearch';
import { DetectionLeafCard } from '../DetectionLeafCard';
import { DEFENDER, behaviour, detection, rejected, session, siemTest } from './siemTestFixtures';

const mocks = vi.hoisted(() => ({ toast: vi.fn(), test: vi.fn() }));
vi.mock('@/hooks/useToast', () => ({ useToast: () => ({ showToast: mocks.toast }) }));
vi.mock('@/hooks/useSigmaConverter', () => ({ useSigmaConverter: vi.fn() }));
vi.mock('@/lib/threatResearchService', () => ({
  testDetectionInSiem: mocks.test, saveDetectionFromLeaf: vi.fn(), archiveLeaf: vi.fn(), unarchiveLeaf: vi.fn(),
}));

const version = (over: Partial<DetectionCandidateVersion>): DetectionCandidateVersion => ({
  version: 1, query: 'v1 query', source: 'generated', created_at: '2026-12-26T10:00:00Z',
  validation: { checked: true, problems: [] }, ...over,
});
const open = (
  det: GeneratedDetection, status: ThreatResearchSession['status'] = 'completed',
  siemTestJobStatus: 'pending' | null = null,
) => {
  const parent = behaviour(det);
  return render(
    <DetectionLeafCard
      session={session(det, { status })}
      behaviour={parent}
      opportunity={parent.opportunities[0]}
      siemTestJobStatus={siemTestJobStatus}
      onClose={vi.fn()}
      onMutated={vi.fn()}
    />,
  );
};

beforeEach(() => {
  vi.resetAllMocks();
  mocks.test.mockResolvedValue(undefined);
});

describe('the SIEM test on the detection card', () => {
  it('sits directly above the query and leaves saving open', () => {
    open(detection({ siem_test: rejected() }));
    const result = screen.getByText('SIEM test').parentElement!;
    expect(result.textContent).toContain(`${DEFENDER} rejected this query`);
    expect(result.nextElementSibling!.textContent).toContain('Query (KQL)');
    expect(screen.getByText('DeviceProcessEvents | take 1')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Save to Library' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('tests this detection', async () => {
    open(detection());
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Test in SIEM' })); });
    expect(mocks.test).toHaveBeenCalledWith('session-1', 'b1/o1');
    expect(screen.getByText('Testing in your SIEM…')).toBeTruthy();
  });

  it.each(['pending', 'running', 'cancelled'] as const)('offers no test in a %s session', status => {
    open(detection({ siem_test: siemTest() }), status);
    expect(screen.getByText(`Runs in ${DEFENDER}`)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Test/ })).toBeNull();
  });

  it('does not wait for a queued test of a cancelled session', () => {
    open(detection(), 'cancelled', 'pending');
    expect(screen.getByText('Not tested yet')).toBeTruthy();
  });
});

describe('versions of a query the SIEM rejected', () => {
  const fixed = version({ version: 2, query: 'v2 query', source: 'siem_fix' });

  it('names the fixed version and says why the first one was rejected', () => {
    open(detection({
      query: 'v2 query', active_version: 2, siem_test: siemTest(),
      candidate_versions: [version({ validation: { checked: true, problems: ['Unknown column Foo'] } }), fixed],
    }));
    expect(screen.getByRole('button', { name: 'v2 · fixed · active' })).toBeTruthy();
    expect(screen.queryByText(/QA revision/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^v1 · original/ }));
    expect(screen.getByText('The SIEM rejected this version:').parentElement!.textContent)
      .toBe('The SIEM rejected this version: Unknown column Foo');
    expect(screen.queryByText(/Schema check failed/)).toBeNull();
  });

  it('does not claim a missing schema for a fixed version that could not be checked', () => {
    open(detection({
      active_version: 2, siem_test: rejected(),
      candidate_versions: [version({}), { ...fixed, validation: { checked: false, problems: [] } }],
    }));
    expect(screen.queryByText(/No schema is available/)).toBeNull();
  });

  it('keeps the wording of sessions from before SIEM tests', () => {
    open(detection({
      active_version: 1,
      candidate_versions: [
        version({ validation: { checked: true, problems: ['Unknown column Foo'] } }),
        version({ version: 2, source: 'qa_revision', validation: null }),
      ],
    }));
    expect(screen.getByText('Schema check failed on this version:')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'v2 · QA revision' }));
    expect(screen.getByText(/No schema is available/)).toBeTruthy();
  });
});
