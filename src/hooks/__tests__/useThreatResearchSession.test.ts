import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

type OnEvent = (payload: { new: { event_type: string } }) => void;
const mocks = vi.hoisted(() => ({ getSession: vi.fn(), onEvent: null as unknown }));
vi.mock('../../lib/threatResearchService', () => ({ getSession: mocks.getSession }));
vi.mock('../../lib/supabaseClient', () => {
  const channel = {
    on: (_type: string, filter: { event: string }, handler: unknown) => {
      if (filter.event === 'INSERT') mocks.onEvent = handler;
      return channel;
    },
    subscribe: () => channel,
  };
  return { supabase: { channel: () => channel, removeChannel: vi.fn() } };
});
import { useThreatResearchSession } from '../useThreatResearchSession';

const before = { id: 'session-1', status: 'completed', tree: { behaviours: [] } };
const after = { ...before, tree: { behaviours: [{ id: 'b1' }] } };

beforeEach(() => {
  mocks.getSession.mockReset().mockResolvedValueOnce(before).mockResolvedValue(after);
});

it('loads the new result when a query was tested in a finished session', async () => {
  const { result } = renderHook(() => useThreatResearchSession('session-1'));
  await waitFor(() => expect(result.current.session).toEqual(before));

  act(() => (mocks.onEvent as OnEvent)({ new: { event_type: 'siem_test_completed' } }));
  await waitFor(() => expect(result.current.session).toEqual(after));
});
