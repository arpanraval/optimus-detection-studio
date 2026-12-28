import { act, renderHook } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { detection, session } from '@/components/threat-research/__tests__/siemTestFixtures';
import type { JobStatus, LeafJobState } from '../useThreatResearchJobs';
import { useSiemTestBatch } from '../useSiemTestBatch';

const mocks = vi.hoisted(() => ({ test: vi.fn(), toast: vi.fn() }));
vi.mock('@/lib/threatResearchService', () => ({ testDetectionsInSiem: mocks.test }));
vi.mock('../useToast', () => ({ useToast: () => ({ showToast: mocks.toast }) }));

const finished = session(detection());
const render = (first: Record<string, JobStatus>) => renderHook(({ jobs }) => useSiemTestBatch({
  session: finished,
  testingIds: Object.keys(jobs).filter(id => jobs[id] === 'running'),
  jobs: new Map(Object.entries(jobs).map(([id, siem_test_status]) => [id, { siem_test_status } as LeafJobState])),
  onRefresh: vi.fn(),
}), { initialProps: { jobs: first } });

beforeEach(() => { vi.resetAllMocks(); });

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
