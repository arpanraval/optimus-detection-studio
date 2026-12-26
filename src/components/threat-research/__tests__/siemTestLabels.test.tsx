import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { LeafJobState } from '@/hooks/useThreatResearchJobs';
import type { GeneratedDetection } from '@/types/threatResearch';
import { ResearchCanvas } from '../ResearchCanvas';
import { ResearchList } from '../ResearchList';
import { DEFENDER, detection, rejected, session, siemTest } from './siemTestFixtures';

vi.mock('@/hooks/useToast', () => ({ useToast: () => ({ showToast: vi.fn() }) }));
vi.mock('@/lib/threatResearchService', () => ({ saveDetectionFromLeaf: vi.fn(), archiveLeaf: vi.fn() }));

// jsdom has no layout.
vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });

describe('the SIEM test in the list', () => {
  const list = (det: GeneratedDetection, siem_test_status: LeafJobState['siem_test_status'] = null) => {
    const current = session(det);
    render(
      <ResearchList
        session={current}
        tree={current.tree}
        jobsByLeaf={new Map([['b1/o1', { siem_test_status } as LeafJobState]])}
        onLeafClick={vi.fn()}
      />,
    );
    return screen.getByText(/^(Ready to review|Saved to library)$/).closest('td')!.textContent;
  };

  it.each([
    [siemTest(), `Runs in ${DEFENDER}`],
    [rejected(), `${DEFENDER} rejected this query`],
  ])('adds the result to a query that is ready to review', (siem_test, label) => {
    expect(list(detection({ siem_test }))).toBe(`Ready to review${label}`);
  });

  it('adds nothing without a result, during a new test or to a saved detection', () => {
    expect(list(detection())).toBe('Ready to review');
    cleanup();
    expect(list(detection({ siem_test: rejected() }), 'running')).toBe('Ready to review');
    cleanup();
    expect(list(detection({ siem_test: siemTest(), saved_detection_id: 'saved-1' }))).toBe('Saved to library');
  });
});

describe('the SIEM test on the canvas', () => {
  const canvas = (det: GeneratedDetection) => {
    render(<ResearchCanvas tree={session(det).tree} status="completed" onLeafClick={vi.fn()} />);
    fireEvent.click(screen.getByTitle('Expand all'));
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
