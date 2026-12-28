import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LeafJobState } from '@/hooks/useThreatResearchJobs';
import type { GeneratedDetection, ThreatResearchSession } from '@/types/threatResearch';
import { ResearchList } from '../ResearchList';
import { behaviour, detection, rejected, session, siemTest } from './siemTestFixtures';

const mocks = vi.hoisted(() => ({ save: vi.fn(), discard: vi.fn(), test: vi.fn(), toast: vi.fn() }));
vi.mock('@/hooks/useToast', () => ({ useToast: () => ({ showToast: mocks.toast }) }));
vi.mock('@/lib/threatResearchService', () => ({ saveDetectionFromLeaf: mocks.save, archiveLeaf: mocks.discard }));

/** One behaviour with the detections named o1, o2, ... */
const research = (dets: Partial<GeneratedDetection>[], over: Partial<ThreatResearchSession> = {}) => {
  const parent = behaviour(detection());
  parent.opportunities = dets.map((det, i) => ({
    ...parent.opportunities[0], id: `o${i + 1}`, detection: detection({ id: `o${i + 1}`, name: `o${i + 1}`, ...det }),
  }));
  const current = session(detection(), over);
  return { ...current, tree: { ...current.tree, behaviours: [parent] } };
};
const list = (current: ThreatResearchSession, testing: string[] = []) => (
  <ResearchList
    session={current}
    tree={current.tree}
    jobsByLeaf={new Map(testing.map(id => [id, { siem_test_status: 'running' } as LeafJobState]))}
    onLeafClick={vi.fn()}
    onTest={mocks.test}
  />
);
const row = (name: string) => screen.getByRole('checkbox', { name: `Select ${name}` }).closest('tr')!;
const tick = (...names: string[]) => names.forEach(
  name => fireEvent.click(screen.getByRole('checkbox', { name: `Select ${name}` })),
);
const button = (name: string | RegExp) => screen.getByRole('button', { name }) as HTMLButtonElement;
const click = (name: string | RegExp) => act(async () => { fireEvent.click(button(name)); });

beforeEach(() => {
  vi.resetAllMocks();
  mocks.test.mockResolvedValue(true);
  mocks.save.mockResolvedValue({ detection_id: 'saved', tree_patched: true });
});

describe('a rejected query in the list', () => {
  const current = () => research([{ siem_test: rejected(), duplicate_of: 'd0' }, { siem_test: siemTest() }]);

  it('needs a fix and can still be saved', async () => {
    render(list(current()));
    const state = within(row('o1')).getByText('Needs a fix');
    expect(state.className).toContain('text-ext-amber');
    expect(state.querySelector('svg')).toBeTruthy();
    expect(row('o1').className).toContain('border-l-ext-amber');
    expect(within(row('o1')).getByText('use checkbox + Save')).toBeTruthy();
    expect(within(row('o1')).getByText(/rejected this query/)).toBeTruthy();
    expect(within(row('o1')).queryByText('Ready to review')).toBeNull();
    tick('o1');
    await click('Save selected to Library');
    expect(mocks.save.mock.calls.map(([, b, o]) => `${b}/${o}`)).toEqual(['b1/o1']);
  });

  it('is left out of "Select all ready" and of "usable"', async () => {
    render(list(current()));
    expect(screen.getByText(/^2 detections/).textContent).toBe('2 detections · 1 usable · 1 needs a fix');
    await click('Select all ready (1)');
    expect(screen.getByText('1 selected')).toBeTruthy();
    expect((screen.getByRole('checkbox', { name: 'Select o2' }) as HTMLInputElement).checked).toBe(true);
  });

  it('counts several', () => {
    render(list(research([{ siem_test: rejected() }, { siem_test: rejected() }])));
    expect(screen.getByText(/^2 detections/).textContent).toBe('2 detections · 0 usable · 2 need a fix');
    // Both queries exist, so the disabled button must not say that none were generated.
    expect(button('Select all ready').disabled).toBe(true);
    expect(button('Select all ready').title).toBe('');
  });

  it('is saved, not broken, once it is in the library', () => {
    render(list(research([{ siem_test: rejected(), saved_detection_id: 's1' }])));
    expect(screen.getByText('Saved to library')).toBeTruthy();
    expect(screen.queryByText(/need.? a fix/i)).toBeNull();
  });
});

describe('a saved detection', () => {
  it('says when the library has the older version', () => {
    render(list(research([{ saved_detection_id: 's1', library_outdated: true }, { saved_detection_id: 's2' }])));
    expect(screen.getAllByText('Library has the older version')).toHaveLength(1);
  });
});

describe('testing a selection', () => {
  const dets = [{ siem_test: rejected() }, {}, { reused_from_library: true }, {}];

  it('tests the ticked queries that can be tested, and clears the selection', async () => {
    render(list(research(dets), ['b1/o4']));
    tick('o1', 'o2', 'o3', 'o4');
    await click('Test selected');
    expect(mocks.test).toHaveBeenCalledExactlyOnceWith(['b1/o1', 'b1/o2']);
    expect(screen.queryByText(/selected$/)).toBeNull();
  });

  it('keeps the selection when no test was queued', async () => {
    mocks.test.mockResolvedValue(false);
    render(list(research(dets)));
    tick('o1');
    await click('Test selected');
    expect(screen.getByText('1 selected')).toBeTruthy();
    expect(button('Test selected').disabled).toBe(false);
  });

  it('waits for its request', async () => {
    let answer = (_queued: boolean) => {};
    mocks.test.mockReturnValue(new Promise<boolean>(resolve => { answer = resolve; }));
    render(list(research(dets)));
    tick('o1');
    await click('Test selected');
    expect(button('Test selected').disabled).toBe(true);
    await act(async () => answer(true));
    expect(screen.queryByText(/selected$/)).toBeNull();
  });

  it('waits for a bulk save', async () => {
    mocks.save.mockReturnValue(new Promise(() => {}));
    render(list(research(dets)));
    tick('o1');
    await click('Save selected to Library');
    expect(button('Test selected').disabled).toBe(true);
  });

  it.each([
    ['nothing ticked can be tested', {}, ['o3']],
    ['what is ticked is being tested', {}, ['o4']],
    ['the session is pending', { status: 'pending' as const }, ['o1']],
    ['the session is running', { status: 'running' as const }, ['o1']],
    ['the session was cancelled', { status: 'cancelled' as const }, ['o1']],
  ])('is not offered when %s', (_name, over, ticked) => {
    render(list(research(dets, over), ['b1/o4']));
    tick(...ticked);
    expect(button('Test selected').disabled).toBe(true);
  });
});
