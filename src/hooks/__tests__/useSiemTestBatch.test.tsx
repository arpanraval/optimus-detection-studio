import { StrictMode } from 'react';
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { detection, session } from '@/components/threat-research/__tests__/siemTestFixtures';
import type { JobStatus, LeafJobState } from '../useThreatResearchJobs';
import { useSiemTestBatch } from '../useSiemTestBatch';

const mocks = vi.hoisted(() => ({ test: vi.fn(), toast: vi.fn(), refresh: vi.fn() }));
vi.mock('@/lib/threatResearchService', () => ({ testDetectionsInSiem: mocks.test }));
vi.mock('../useToast', () => ({ useToast: () => ({ showToast: mocks.toast }) }));

const finished = session(detection());
interface Props { jobs: Record<string, JobStatus>; id?: string }
const useBatch = ({ jobs, id = 'session-1' }: Props) => useSiemTestBatch({
  session: { ...finished, id },
  testingIds: Object.keys(jobs).filter(id => jobs[id] === 'running'),
  jobs: new Map(Object.entries(jobs).map(([id, siem_test_status]) => [id, { siem_test_status } as LeafJobState])),
  onRefresh: mocks.refresh,
});
const render = (jobs: Props['jobs'], options = {}) => renderHook(useBatch, { initialProps: { jobs }, ...options });

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
});
afterEach(() => { vi.useRealTimers(); });

it('counts only the tests of the last click, and lasts until the earlier ones are over too', async () => {
  mocks.test.mockResolvedValue(['b1/o1', 'b1/o2']);
  const { result, rerender } = render({ 'b2/o1': 'running' });
  expect(result.current.progress).toEqual({ open: 1, total: null });
  let queued: boolean | undefined;
  await act(async () => { queued = await result.current.start(['b1/o1', 'b1/o2']); });
  expect(queued).toBe(true);
  expect(result.current.progress).toEqual({ open: 2, total: 2 });
  rerender({ jobs: { 'b2/o1': 'running', 'b1/o1': 'running', 'b1/o2': 'running' } });
  rerender({ jobs: { 'b2/o1': 'running', 'b1/o1': 'completed', 'b1/o2': 'completed' } });
  expect(result.current.progress).toEqual({ open: 0, total: 2 });
});

it('keeps following the earlier tests when a click fails', async () => {
  mocks.test.mockResolvedValueOnce(['b1/o1', 'b1/o2']).mockRejectedValueOnce(new Error('Already being tested.'));
  const { result } = render({});
  await act(async () => { await result.current.start(['b1/o1', 'b1/o2']); });
  let queued: boolean | undefined;
  await act(async () => { queued = await result.current.start(['b1/o2', 'b1/o3']); });
  expect(queued).toBe(false);
  expect(mocks.toast).toHaveBeenCalledWith('error', 'Already being tested.');
  expect(result.current.progress).toEqual({ open: 2, total: 2 });
});

it('leaves no timer behind when the page closes during a test', async () => {
  mocks.test.mockResolvedValue(['b1/o1']);
  const { result, unmount } = render({});
  await act(async () => { await result.current.start(['b1/o1']); });
  expect(vi.getTimerCount()).toBeGreaterThan(0);
  unmount();
  expect(vi.getTimerCount()).toBe(0);
  expect(mocks.refresh).not.toHaveBeenCalled();
});

it('forgets the tests of a session when another one is shown, also when the server answers late', async () => {
  let answer = (_ids: string[]) => {};
  mocks.test.mockReturnValueOnce(new Promise<string[]>(resolve => { answer = resolve; }));
  const { result, rerender } = render({});
  act(() => { void result.current.start(['b1/o1']); });
  expect(result.current.progress).toEqual({ open: 1, total: null });
  rerender({ jobs: {}, id: 'session-2' });
  expect(result.current.progress).toBeNull();

  mocks.test.mockResolvedValueOnce(['b1/o2']);
  await act(async () => { await result.current.start(['b1/o2']); });
  await act(async () => answer(['b1/o1']));
  expect(mocks.test).toHaveBeenLastCalledWith('session-2', ['b1/o2']);
  expect(result.current.progress).toEqual({ open: 1, total: 1 });
});

it('reloads once every 10 seconds in StrictMode', () => {
  render({ 'b1/o1': 'running' }, { wrapper: StrictMode });
  act(() => { vi.advanceTimersByTime(30_000); });
  expect(mocks.refresh).toHaveBeenCalledTimes(3);
});
