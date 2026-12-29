import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  rows: [] as unknown[], load: vi.fn(), onChange: null as unknown,
}));
vi.mock('../../lib/supabaseClient', () => {
  const channel = {
    on: (_type: string, _filter: unknown, handler: unknown) => { mocks.onChange = handler; return channel; },
    subscribe: () => channel,
  };
  return {
    supabase: {
      from: () => ({ select: () => ({ eq: () => mocks.load() }) }),
      channel: () => channel,
      removeChannel: vi.fn(),
    },
  };
});
import { useThreatResearchJobs } from '../useThreatResearchJobs';

const job = (phase: string, status: string, behaviour_id: string | null = 'b1/o1') => ({
  id: phase, phase, behaviour_id, status, attempt_count: 1, started_at: null, completed_at: null, failure_reason: null,
});

beforeEach(() => {
  mocks.rows = [];
  mocks.load.mockReset().mockImplementation(async () => ({ data: mocks.rows, error: null }));
});

it('keeps a SIEM test apart from QA', async () => {
  mocks.rows = [job('siem_test', 'running')];
  const { result } = renderHook(() => useThreatResearchJobs('session-1'));
  await waitFor(() => expect(result.current.byLeaf.get('b1/o1')?.siem_test_status).toBe('running'));
  expect(result.current.byLeaf.get('b1/o1')).toMatchObject({
    detection_status: null, qa_status: null, qa_attempt: 0, qa_failure_reason: null,
  });
});

it('leaves the SIEM test status empty for a session without one', async () => {
  mocks.rows = [job('detection', 'completed'), job('qa', 'completed')];
  const { result } = renderHook(() => useThreatResearchJobs('session-1'));
  await waitFor(() => expect(result.current.byLeaf.get('b1/o1')?.qa_status).toBe('completed'));
  expect(result.current.byLeaf.get('b1/o1')?.siem_test_status).toBeNull();
});

it.each(['pending', 'running'])('stays in the detection phase while a detection is %s', async status => {
  mocks.rows = [job('siem_test', 'running'), job('detection', status, 'b1/o2'), job('detection', 'completed')];
  const { result } = renderHook(() => useThreatResearchJobs('session-1'));
  await waitFor(() => expect(result.current.currentPhase).toBe('detection'));
});

it('reports the SIEM test as the current phase once every detection is written, and before finalise', async () => {
  mocks.rows = [job('siem_test', 'pending'), job('detection', 'completed'), job('qa', 'running', 'b1/o2')];
  const first = renderHook(() => useThreatResearchJobs('session-1'));
  await waitFor(() => expect(first.result.current.currentPhase).toBe('siem_test'));

  mocks.rows = [job('finalise', 'running', null), job('siem_test', 'running')];
  const second = renderHook(() => useThreatResearchJobs('session-2'));
  await waitFor(() => expect(second.result.current.currentPhase).toBe('finalise'));
});

it('reloads the jobs on request, for when a live update was lost', async () => {
  mocks.rows = [job('siem_test', 'running')];
  const { result } = renderHook(() => useThreatResearchJobs('session-1'));
  await waitFor(() => expect(result.current.byLeaf.get('b1/o1')?.siem_test_status).toBe('running'));

  mocks.rows = [job('siem_test', 'completed')];
  await act(() => result.current.refetch());
  expect(result.current.byLeaf.get('b1/o1')?.siem_test_status).toBe('completed');
});

it('keeps one request in flight and loads once more for changes that came in meanwhile', async () => {
  const answers: ((rows: unknown[]) => void)[] = [];
  mocks.load.mockImplementation(() =>
    new Promise(resolve => { answers.push(data => resolve({ data, error: null })); }));
  const { result } = renderHook(() => useThreatResearchJobs('session-1'));
  act(() => {
    (mocks.onChange as () => void)();
    (mocks.onChange as () => void)();
    void result.current.refetch();
  });
  expect(answers).toHaveLength(1);

  await act(async () => answers[0]([job('siem_test', 'running')]));
  expect(answers).toHaveLength(2);
  await act(async () => answers[1]([job('siem_test', 'completed')]));
  expect(answers).toHaveLength(2);
  expect(result.current.byLeaf.get('b1/o1')?.siem_test_status).toBe('completed');
});
