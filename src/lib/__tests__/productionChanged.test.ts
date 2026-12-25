import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { isProductionChangedError, waitForRefresh } from '../productionChanged';
import { nativeSiemService, type NativeSyncRun } from '@/services/nativeSiemService';

const run = (status: string, id = 'r1', created_at = '2026-01-01T00:00:00Z') => ({
  id, status, created_at, phase: 'hydration', completed_at: null, heartbeat_at: null, error_message: null,
} as NativeSyncRun);

describe('isProductionChangedError', () => {
  it.each([
    'Production changed since review; fetch and review again',
    'Production changed since review; sync and review again',
    'Your changes are saved, but Elastic changed while you were editing. Review the comparison again.',
  ])('matches "%s"', (message) => {
    expect(isProductionChangedError(message)).toBe(true);
  });

  it.each(['Review is stale; refresh the diff', 'Vendor write outcome unknown', '', undefined])(
    'does not match %s', (message) => {
      expect(isProductionChangedError(message)).toBe(false);
    });
});

describe('waitForRefresh', () => {
  const latestRun = vi.fn();
  let result: boolean | undefined;
  let controller: AbortController;
  const start = (started: NativeSyncRun) => {
    result = undefined;
    void waitForRefresh('int-1', started, controller.signal).then((value) => { result = value; });
  };
  const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);

  beforeEach(() => {
    vi.useFakeTimers();
    controller = new AbortController();
    latestRun.mockReset();
    vi.spyOn(nativeSiemService, 'latestRun').mockImplementation(latestRun);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('asks every 2 seconds until the run is complete', async () => {
    latestRun.mockResolvedValueOnce(run('running')).mockResolvedValueOnce(run('complete'));
    start(run('queued'));
    await tick(1999);
    expect(latestRun).not.toHaveBeenCalled();
    await tick(1);
    expect(latestRun).toHaveBeenCalledWith('int-1', ['refresh_tracked']);
    expect(result).toBeUndefined();
    await tick(2000);
    expect(result).toBe(true);
  });

  it.each([['partial', true], ['failed', false], ['cancelled', false]])(
    'ends on a %s run', async (status, expected) => {
      latestRun.mockResolvedValue(run(status));
      start(run('queued'));
      await tick(2000);
      expect(result).toBe(expected);
    });

  it('has one request in flight at a time and gives up after 60 seconds', async () => {
    latestRun.mockReturnValue(new Promise(() => {}));
    start(run('queued'));
    await tick(59999);
    expect(latestRun).toHaveBeenCalledTimes(1);
    expect(result).toBeUndefined();
    await tick(1);
    expect(result).toBe(false);
  });

  it('stops asking once the run is still going at 60 seconds', async () => {
    latestRun.mockResolvedValue(run('running'));
    start(run('queued'));
    await tick(60000);
    expect(result).toBe(false);
    latestRun.mockClear();
    await tick(10000);
    expect(latestRun).not.toHaveBeenCalled();
  });

  it('fails when the status cannot be read', async () => {
    latestRun.mockRejectedValue(new Error('offline'));
    start(run('queued'));
    await tick(2000);
    expect(result).toBe(false);
  });

  it('does not take an older finished run for the one it started', async () => {
    latestRun.mockResolvedValue(run('complete', 'old', '2025-12-31T00:00:00Z'));
    start(run('queued'));
    await tick(4000);
    expect(result).toBeUndefined();
    controller.abort();
  });

  // Only one check runs per connection, so a newer one means ours ended -- but not how.
  it('follows a newer run instead of assuming its own succeeded', async () => {
    latestRun
      .mockResolvedValueOnce(run('running', 'r2', '2026-01-02T00:00:00Z'))
      .mockResolvedValueOnce(run('failed', 'r2', '2026-01-02T00:00:00Z'));
    start(run('queued'));
    await tick(4000);
    expect(result).toBe(false);
  });

  it('stops asking when aborted', async () => {
    latestRun.mockResolvedValue(run('running'));
    start(run('queued'));
    await tick(2000);
    controller.abort();
    latestRun.mockClear();
    await tick(10000);
    expect(latestRun).not.toHaveBeenCalled();
    expect(result).toBe(false);
  });
});
