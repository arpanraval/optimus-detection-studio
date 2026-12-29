import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DetectionCandidateVersion, GeneratedDetection, ThreatResearchSession } from '@/types/threatResearch';
import { DetectionLeafCard } from '../DetectionLeafCard';
import { DEFENDER, behaviour, connection, detection, rejected, session, siemTest } from './siemTestFixtures';

const mocks = vi.hoisted(() => ({ toast: vi.fn(), test: vi.fn(), save: vi.fn() }));
vi.mock('@/hooks/useToast', () => ({ useToast: () => ({ showToast: mocks.toast }) }));
vi.mock('@/hooks/useSigmaConverter', () => ({ useSigmaConverter: vi.fn() }));
vi.mock('@/lib/threatResearchService', () => ({
  testDetectionsInSiem: mocks.test, saveDetectionFromLeaf: mocks.save, archiveLeaf: vi.fn(), unarchiveLeaf: vi.fn(),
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
  mocks.test.mockResolvedValue(['b1/o1']);
  mocks.save.mockResolvedValue({ detection_id: 'new-draft', tree_patched: true });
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
    expect(mocks.test).toHaveBeenCalledWith('session-1', ['b1/o1']);
    expect(screen.getByText('Testing in your SIEM…')).toBeTruthy();
  });

  it.each(['pending', 'running', 'cancelled'] as const)('offers no test in a %s session', status => {
    open(detection({ siem_test: siemTest() }), status);
    expect(screen.getByText(`Runs in ${DEFENDER}`)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Test/ })).toBeNull();
  });

  it('keeps the testing state while the panel is collapsed', async () => {
    open(detection());
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Test in SIEM' })); });
    fireEvent.click(screen.getByRole('button', { name: 'Collapse' }));
    expect(screen.queryByText('Testing in your SIEM…')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Expand detection panel' }));
    expect(screen.getByText('Testing in your SIEM…')).toBeTruthy();
  });

  it('looks at the connection that was chosen for the research', () => {
    const det = detection({
      siem_test: siemTest({
        status: 'not_tested', reason: 'no_connection', integration_id: null, integration_name: null,
      }),
    });
    const parent = behaviour(det);
    render(
      <MemoryRouter>
        <DetectionLeafCard
          session={session(det, { siem_integration_id: 'integration-1' })}
          behaviour={parent}
          opportunity={parent.opportunities[0]}
          connections={[connection({ status: 'error' }), connection({ id: 'other', name: 'Other' })]}
          onClose={vi.fn()}
          onMutated={vi.fn()}
        />
      </MemoryRouter>,
    );
    expect(screen.getByRole('link', { name: 'Reconnect Production' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Test/ })).toBeNull();
  });

  it('offers neither a test nor a connection in the research of another user', () => {
    const det = detection({ siem_test: siemTest({ status: 'not_tested', reason: 'unreachable' }) });
    const parent = behaviour(det);
    const card = (canTest: boolean) => (
      <MemoryRouter>
        <DetectionLeafCard
          session={session(det)}
          behaviour={parent}
          opportunity={parent.opportunities[0]}
          connections={[connection()]}
          canTest={canTest}
          onClose={vi.fn()}
          onMutated={vi.fn()}
        />
      </MemoryRouter>
    );
    const { rerender } = render(card(true));
    expect(screen.getByRole('button', { name: 'Test again' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Check connection' })).toBeTruthy();
    rerender(card(false));
    expect(screen.getByText('Not tested: Production did not answer')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Test/ })).toBeNull();
    expect(screen.queryByRole('link', { name: /connect/i })).toBeNull();
  });

  it('does not wait for a queued test of a cancelled session', () => {
    open(detection(), 'cancelled', 'pending');
    expect(screen.getByText('Not tested yet')).toBeTruthy();
  });
});

const fixed = version({ version: 2, query: 'v2 query', source: 'siem_fix' });

describe('a detection saved before its fix', () => {
  const WARNING = 'Your library still has the version from before the fix.';
  const NEW_DRAFT = 'This creates a new draft. The version in your library stays as it is.';
  const outdated = (over: Partial<GeneratedDetection> = {}) => detection({
    query: 'v2 query', active_version: 2, candidate_versions: [version({}), fixed], siem_test: siemTest(),
    saved_detection_id: 'lib-1', library_outdated: true, ...over,
  });
  const saveFixed = () => screen.queryByRole('button', { name: 'Save fixed version' }) as HTMLButtonElement | null;

  it('says so and offers to save the fixed version next to the old one', async () => {
    open(outdated());
    expect(screen.getByText(WARNING)).toBeTruthy();
    expect(screen.queryByText('Saved to library as a Draft.')).toBeNull();
    expect(screen.getByText(NEW_DRAFT)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'View in Library' })).toBeTruthy();
    await act(async () => { fireEvent.click(saveFixed()!); });
    expect(mocks.save).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: 'session-1' }), 'b1', 'o1', expect.objectContaining({ query: 'v2 query' }),
      'v2 query',
    );
    expect(mocks.toast).toHaveBeenCalledWith('success', expect.stringMatching(/^New draft created/));
  });

  it('saves the fixed version also while the old one is on screen', async () => {
    open(outdated());
    fireEvent.click(screen.getByRole('button', { name: /^v1/ }));
    await act(async () => { fireEvent.click(saveFixed()!); });
    expect(mocks.save.mock.calls[0][3]).toMatchObject({ query: 'v2 query', active_version: 2 });
    expect(mocks.save.mock.calls[0][4]).toBe('v2 query');
  });

  it('can be saved while a test runs, but not when it was discarded', () => {
    const { unmount } = open(outdated(), 'completed', 'pending');
    expect(saveFixed()!.disabled).toBe(false);
    unmount();
    open(outdated({ archived: true }));
    expect(saveFixed()!.disabled).toBe(true);
  });

  it.each([
    ['is up to date', { library_outdated: false }],
    ['is not in the library', { saved_detection_id: null }],
  ])('says nothing when the detection %s', (_name, over) => {
    open(outdated(over));
    expect(screen.queryByText(WARNING)).toBeNull();
    expect(screen.queryByText(NEW_DRAFT)).toBeNull();
    expect(saveFixed()).toBeNull();
  });
});

describe('versions of a query', () => {
  it('saves the chosen version and says which one was active', async () => {
    open(detection({ query: 'v2 query', active_version: 2, candidate_versions: [version({}), fixed] }));
    fireEvent.click(screen.getByRole('button', { name: /^v1/ }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save to Library' })); });
    expect(mocks.save.mock.calls[0][3]).toMatchObject({ query: 'v1 query' });
    expect(mocks.save.mock.calls[0][4]).toBe('v2 query');
  });

  it('names the fixed version and says why the first one was rejected', () => {
    open(detection({
      query: 'v2 query', active_version: 2, siem_test: siemTest(),
      candidate_versions: [version({ validation: { checked: true, problems: ['Unknown column Foo'] } }), fixed],
    }));
    expect(screen.getByRole('button', { name: 'v2 · fixed · active' })).toBeTruthy();
    expect(screen.queryByText(/QA revision/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^v1 · original/ }));
    expect(screen.getByText('Problem found in this version:').parentElement!.textContent)
      .toBe('Problem found in this version: Unknown column Foo');
  });

  it('says which version the result is for when another one is open', () => {
    const versions = [version({}), fixed, version({ version: 3, query: 'v3 query', source: 'siem_fix' })];
    open(detection({ query: 'v2 query', active_version: 2, siem_test: siemTest(), candidate_versions: versions }));
    const note = 'This result is for version 2, the active one.';
    expect(screen.queryByText(note)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^v3/ }));
    expect(screen.getByText(note)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^v2/ }));
    expect(screen.queryByText(note)).toBeNull();
  });

  it('claims no result for a query that was not tested', () => {
    open(detection({ query: 'v2 query', active_version: 2, candidate_versions: [version({}), fixed] }));
    fireEvent.click(screen.getByRole('button', { name: /^v1/ }));
    expect(screen.queryByText(/This result is for/)).toBeNull();
  });

  it('does not claim a missing schema for a fixed version that could not be checked', () => {
    open(detection({
      active_version: 2, siem_test: rejected(),
      candidate_versions: [version({}), { ...fixed, validation: { checked: false, problems: [] } }],
    }));
    expect(screen.queryByText(/No schema is available/)).toBeNull();
  });

  it('shows the versions of a session from before SIEM tests', () => {
    open(detection({
      active_version: 1,
      candidate_versions: [
        version({ validation: { checked: true, problems: ['Unknown column Foo'] } }),
        version({ version: 2, source: 'qa_revision', validation: null }),
      ],
    }));
    expect(screen.getByText('Problem found in this version:')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'v2 · QA revision' }));
    expect(screen.getByText(/No schema is available/)).toBeTruthy();
  });
});

it('names the behaviour once when the opportunity repeats it', () => {
  const card = (title: string) => {
    const parent = behaviour(detection());
    render(
      <DetectionLeafCard
        session={session(detection())} behaviour={parent} opportunity={{ ...parent.opportunities[0], title }}
        onClose={vi.fn()} onMutated={vi.fn()}
      />,
    );
  };
  card('Remote script');
  expect(screen.getByText('MSHTA abuse → Remote script')).toBeTruthy();
  card('MSHTA abuse');
  expect(screen.getByText('MSHTA abuse')).toBeTruthy();
});
