import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { LeafJobState } from '@/hooks/useThreatResearchJobs';
import type { GeneratedDetection, ThreatResearchSession } from '@/types/threatResearch';
import { ResearchCanvas } from '../ResearchCanvas';
import { ResearchList } from '../ResearchList';
import { DEFENDER, detection, rejected, session, siemTest } from './siemTestFixtures';

vi.mock('@/hooks/useToast', () => ({ useToast: () => ({ showToast: vi.fn() }) }));
vi.mock('@/lib/threatResearchService', () => ({ saveDetectionFromLeaf: vi.fn(), archiveLeaf: vi.fn() }));

// jsdom has no layout.
vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });

describe('the SIEM test in the list', () => {
  const list = (
    det: GeneratedDetection, siem_test_status: LeafJobState['siem_test_status'] = null,
    status: ThreatResearchSession['status'] = 'completed',
  ) => {
    const current = session(det, { status });
    render(
      <ResearchList
        session={current}
        tree={current.tree}
        jobsByLeaf={new Map([['b1/o1', { siem_test_status } as LeafJobState]])}
        onLeafClick={vi.fn()}
        onTest={vi.fn()}
      />,
    );
    return screen.getByText(/^(Ready to review|Needs a fix|Saved to library|Duplicate|Discarded)$/).closest('td')!.textContent;
  };

  it.each([
    ['Ready to review', siemTest(), `Runs in ${DEFENDER}`],
    ['Needs a fix', rejected(), `${DEFENDER} rejected this query`],
  ])('adds the result under "%s"', (state, siem_test, label) => {
    expect(list(detection({ siem_test }))).toBe(`${state}${label}`);
  });

  it.each([
    ['Ready to review', {}],
    ['Saved to library', { saved_detection_id: 'saved-1' }],
    ['Duplicate', { duplicate_of: 'd9' }],
  ] as [string, Partial<GeneratedDetection>][])('shows the test and then its result under "%s"', (state, over) => {
    expect(list(detection(over), 'pending')).toBe(`${state}Testing in your SIEM…`);
    cleanup();
    // A rejected query that is not saved needs a fix, also while it is tested again.
    const retested = over.saved_detection_id ? state : 'Needs a fix';
    expect(list(detection({ ...over, siem_test: rejected() }), 'running')).toBe(`${retested}Testing in your SIEM…`);
    cleanup();
    expect(list(detection({ ...over, siem_test: siemTest() }), 'completed')).toBe(`${state}Runs in ${DEFENDER}`);
  });

  it('adds nothing without a result, to a discarded detection, or for a test of a cancelled session', () => {
    expect(list(detection())).toBe('Ready to review');
    cleanup();
    expect(list(detection({ siem_test: siemTest(), archived: true }), 'pending')).toBe('Discarded');
    cleanup();
    expect(list(detection(), 'pending', 'cancelled')).toBe('Ready to review');
  });
});

describe('the SIEM test on the canvas', () => {
  const canvas = (det: GeneratedDetection) => {
    render(<ResearchCanvas tree={session(det).tree} status="completed" onLeafClick={vi.fn()} />);
    const tile = screen.getByTitle('Remote MSHTA').closest('[data-canvas-node]')!;
    return { tile, amber: tile.querySelector('rect')!.getAttribute('fill')!.includes('amber') };
  };

  it('marks a query the SIEM rejected, in words as well as colour', () => {
    const { tile, amber } = canvas(detection({ siem_test: rejected() }));
    expect(amber).toBe(true);
    expect(tile.querySelector('title')!.textContent).toBe(`${DEFENDER} rejected this query`);
    expect(tile.textContent).toContain('rejected by SIEM');
  });

  it.each([
    ['no result', {}],
    ['a pass', { siem_test: siemTest() }],
    ['missing data', { siem_test: siemTest({ status: 'missing_data' }) }],
    ['no test', { siem_test: siemTest({ status: 'not_tested', reason: 'unreachable' }) }],
  ] as [string, Partial<GeneratedDetection>][])('does not mark %s', (_name, over) => {
    const { tile, amber } = canvas(detection(over));
    expect(amber).toBe(false);
    expect(tile.querySelector('title')).toBeNull();
    expect(tile.textContent).toContain('ready to review');
  });

  it('keeps a saved detection as saved', () => {
    const { tile, amber } = canvas(detection({ siem_test: rejected(), saved_detection_id: 'saved-1' }));
    expect(amber).toBe(false);
    expect(tile.textContent).toContain('in library');
  });
});

describe('how the canvas opens', () => {
  const many = (count: number, over: Partial<GeneratedDetection> = {}) => {
    const { tree } = session(detection());
    const [parent] = tree.behaviours;
    const opportunities = Array.from({ length: count }, (_, i) => ({
      ...parent.opportunities[0], id: `o${i}`, title: `Script ${i}`,
      detection: detection({ id: `d${i}`, name: `Rule ${i}`, ...(i === 0 ? over : {}) }),
    }));
    return { ...tree, behaviours: [{ ...parent, opportunities }] };
  };
  const open = (tree: ReturnType<typeof many>, status: ThreatResearchSession['status'] = 'completed') =>
    render(<ResearchCanvas tree={tree} status={status} onLeafClick={vi.fn()} />);

  it('shows every detection of a small finished run', () => {
    open(many(12));
    expect(screen.getByTitle('Rule 11')).toBeTruthy();
    expect(screen.queryByText(/12 detections/)).toBeNull();
  });

  it('keeps a large run folded, and says what is inside', () => {
    open(many(13, { siem_test: rejected() }));
    expect(screen.queryByTitle('Rule 0')).toBeNull();
    expect(screen.getByText('13 detections · 1 needs a fix')).toBeTruthy();
  });

  it('tells a failed generation from a rejected query', () => {
    open(many(13, { qa_error: 'engineer_failed', query: '' }));
    expect(screen.getByText('13 detections · 1 failed')).toBeTruthy();
  });

  it('starts folded while the run can still grow', () => {
    open(many(2), 'running');
    expect(screen.getByText('2 detections')).toBeTruthy();
    fireEvent.click(screen.getByTitle('Expand all'));
    expect(screen.getByTitle('Rule 1')).toBeTruthy();
    expect(screen.queryByText('2 detections')).toBeNull();
  });
});
