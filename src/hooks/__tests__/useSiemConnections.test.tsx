import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useSiemConnections } from '../useSiemConnections';

const mocks = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock('@/lib/integrationService', () => ({ integrationService: { listIntegrations: mocks.list } }));

const row = (id: string, user_id = 'user-1') => ({ id, user_id });
const focus = () => act(async () => { window.dispatchEvent(new Event('focus')); });
const open = (userId: string | null = 'user-1') =>
  renderHook(({ id }) => useSiemConnections(id), { initialProps: { id: userId } });

beforeEach(() => {
  vi.resetAllMocks();
  mocks.list.mockResolvedValue([row('mine'), row('other', 'user-2')]);
});
afterEach(() => { vi.restoreAllMocks(); });

it('lists the connections of this user only', async () => {
  const { result } = open();
  expect(result.current).toBeNull();
  await waitFor(() => expect(result.current).toEqual([row('mine')]));
});

it('waits for the user', async () => {
  const { result } = open(null);
  await focus();
  expect(mocks.list).not.toHaveBeenCalled();
  expect(result.current).toBeNull();
});

it('loads again when the window gets focus, until it is closed', async () => {
  const { result, unmount } = open();
  await waitFor(() => expect(result.current).toHaveLength(1));
  mocks.list.mockResolvedValue([row('mine'), row('new')]);
  await focus();
  expect(result.current).toEqual([row('mine'), row('new')]);
  unmount();
  await focus();
  expect(mocks.list).toHaveBeenCalledTimes(2);
});

it('keeps what it knows when loading fails', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  mocks.list.mockRejectedValueOnce(new Error('offline'));
  const { result } = open();
  await waitFor(() => expect(warn).toHaveBeenCalled());
  expect(result.current).toBeNull();
  await focus();
  expect(result.current).toEqual([row('mine')]);
  mocks.list.mockRejectedValueOnce(new Error('offline'));
  await focus();
  expect(result.current).toEqual([row('mine')]);
});

it('never replaces a newer answer with an older one', async () => {
  let answerFirst!: (rows: unknown[]) => void;
  mocks.list.mockReturnValueOnce(new Promise(resolve => { answerFirst = resolve; }));
  const { result } = open();
  await focus();
  expect(result.current).toEqual([row('mine')]);
  await act(async () => { answerFirst([row('old')]); });
  expect(result.current).toEqual([row('mine')]);
});

it('still takes an older answer when the newer request failed', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  let answerFirst!: (rows: unknown[]) => void;
  mocks.list.mockReturnValueOnce(new Promise(resolve => { answerFirst = resolve; }))
    .mockRejectedValueOnce(new Error('offline'));
  const { result } = open();
  await focus();
  expect(result.current).toBeNull();
  await act(async () => { answerFirst([row('mine')]); });
  expect(result.current).toEqual([row('mine')]);
});

it('takes no answer after it was closed', async () => {
  let answer!: (rows: unknown[]) => void;
  mocks.list.mockReturnValueOnce(new Promise(resolve => { answer = resolve; }));
  const { result, rerender } = open();
  rerender({ id: null });
  await act(async () => { answer([row('mine')]); });
  rerender({ id: 'user-1' });
  expect(result.current).toBeNull();
  await waitFor(() => expect(result.current).toEqual([row('mine')]));
});

it('forgets the connections of another user at once', async () => {
  const { result, rerender } = open();
  await waitFor(() => expect(result.current).toHaveLength(1));
  rerender({ id: 'user-2' });
  expect(result.current).toBeNull();
  await waitFor(() => expect(result.current).toEqual([row('other', 'user-2')]));
});
