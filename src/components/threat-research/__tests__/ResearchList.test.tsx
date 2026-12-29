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
const list = (current: ThreatResearchSession, testing: string[] = [], own = true) => (
  <ResearchList
    session={current}
    tree={current.tree}
    jobsByLeaf={new Map(testing.map(id => [id, { siem_test_status: 'running' } as LeafJobState]))}
    onLeafClick={vi.fn()}
    onTest={own ? mocks.test : undefined}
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
    expect(within(row('o1')).getByRole('button', { name: 'Save o1 to library' })).toBeTruthy();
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

  it('still says that it is a duplicate', () => {
    render(list(current()));
    expect(within(row('o1')).getByText('Needs a fix').closest('td')!.title)
      .toMatch(/^Semantic duplicate of detection d0/);
    expect(within(row('o2')).getByText('Ready to review').closest('td')!.title).toBe('');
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

describe('the selection', () => {
  it('outlasts a moment without a tree', () => {
    const current = research([{}, {}]);
    const { rerender } = render(list(current));
    tick('o1');
    rerender(list({ ...current, tree: { ...current.tree, behaviours: [] } }));
    expect(screen.queryByRole('table')).toBeNull();
    rerender(list(current));
    expect(screen.getByText('1 selected')).toBeTruthy();
  });

  it('has buttons that wrap as a whole in a narrow window', () => {
    render(list(research([{}])));
    tick('o1');
    const bar = screen.getByText('1 selected').parentElement!;
    expect(bar.className).toContain('flex-wrap');
    for (const inBar of within(bar).getAllByRole('button')) expect(inBar.className).toContain('whitespace-nowrap');
  });
});

describe('testing a selection', () => {
  const dets = [{ siem_test: rejected() }, {}, { reused_from_library: true }, {}];

  const ticked = () => screen.getAllByRole('checkbox')
    .filter(box => (box as HTMLInputElement).checked).map(box => box.getAttribute('aria-label'));

  it('tests the ticked queries that can be tested, and keeps the others ticked', async () => {
    render(list(research(dets), ['b1/o4']));
    tick('o1', 'o2', 'o3', 'o4');
    await click('Test selected');
    expect(mocks.test).toHaveBeenCalledExactlyOnceWith(['b1/o1', 'b1/o2']);
    expect(ticked()).toEqual(['Select o3', 'Select o4']);
  });

  it('keeps what was ticked during the request', async () => {
    let answer = (_queued: boolean) => {};
    mocks.test.mockReturnValue(new Promise<boolean>(resolve => { answer = resolve; }));
    render(list(research(dets)));
    tick('o1');
    await click('Test selected');
    tick('o2');
    await act(async () => answer(true));
    expect(ticked()).toEqual(['Select o2']);
  });

  it('keeps the keyboard focus in the list', async () => {
    render(list(research(dets)));
    tick('o1');
    button('Test selected').focus();
    await click('Test selected');
    expect(screen.queryByText(/selected$/)).toBeNull();
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement!.contains(screen.getByRole('table'))).toBe(true);
  });

  it('is not there in the research of another user', () => {
    render(list(research(dets), [], false));
    tick('o1');
    expect(screen.queryByRole('button', { name: 'Test selected' })).toBeNull();
    expect(button('Save selected to Library')).toBeTruthy();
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
  ])('is not offered when %s', (_name, over, names) => {
    render(list(research(dets, over), ['b1/o4']));
    tick(...names);
    expect(button('Test selected').disabled).toBe(true);
  });
});

describe('saving one row', () => {
  it('saves that detection and keeps the others selected', async () => {
    render(list(research([{ siem_test: siemTest() }, { siem_test: siemTest() }])));
    tick('o2');
    await click('Save o1 to library');
    expect(mocks.save.mock.calls.map(([, b, o]) => `${b}/${o}`)).toEqual(['b1/o1']);
    expect((screen.getByRole('checkbox', { name: 'Select o2' }) as HTMLInputElement).checked).toBe(true);
  });

  it('is not offered for a saved or discarded detection', () => {
    render(list(research([{ saved_detection_id: 's1' }, { archived: true }])));
    expect(screen.queryByRole('button', { name: /to library$/ })).toBeNull();
  });
});

describe('the opportunity column', () => {
  const renamed = (...titles: string[]) => {
    const current = research(titles.map(() => ({ siem_test: siemTest() })));
    current.tree.behaviours[0].opportunities.forEach((o, i) => { o.title = titles[i]; });
    return current;
  };

  it('is left out when every opportunity repeats its behaviour', () => {
    const { title } = research([{}]).tree.behaviours[0];
    render(list(renamed(title, title)));
    expect(screen.queryByRole('columnheader', { name: 'Opportunity' })).toBeNull();
  });

  it('stays when one of them says something else', () => {
    const { title } = research([{}]).tree.behaviours[0];
    render(list(renamed(title, 'Another angle')));
    expect(screen.getByRole('columnheader', { name: 'Opportunity' })).toBeTruthy();
    expect(screen.getByText('Another angle')).toBeTruthy();
  });
});
