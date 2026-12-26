import { renderHook, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ rows: [] as unknown[] }));
vi.mock('../../lib/supabaseClient', () => {
  const channel = { on: () => channel, subscribe: () => channel };
  return {
    supabase: {
      from: () => ({ select: () => ({ eq: async () => ({ data: mocks.rows, error: null }) }) }),
      channel: () => channel,
      removeChannel: vi.fn(),
    },
  };
});
import { useThreatResearchJobs } from '../useThreatResearchJobs';

const job = (phase: string, status: string, behaviour_id: string | null = 'b1/o1') => ({
  id: phase, phase, behaviour_id, status, attempt_count: 1, started_at: null, completed_at: null, failure_reason: null,
});

beforeEach(() => { mocks.rows = []; });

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

it('reports the SIEM test as the current phase after detection and QA, and before finalise', async () => {
  mocks.rows = [job('siem_test', 'pending'), job('detection', 'running'), job('qa', 'running', 'b1/o2')];
  const first = renderHook(() => useThreatResearchJobs('session-1'));
  await waitFor(() => expect(first.result.current.currentPhase).toBe('siem_test'));

  mocks.rows = [job('finalise', 'running', null), job('siem_test', 'running')];
  const second = renderHook(() => useThreatResearchJobs('session-2'));
  await waitFor(() => expect(second.result.current.currentPhase).toBe('finalise'));
});
