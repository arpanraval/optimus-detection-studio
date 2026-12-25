import { nativeSiemService, type NativeSyncRun } from '@/services/nativeSiemService';

const POLL_MS = 2000;
const LIMIT_MS = 60000;

/** An update refused because the rule in the SIEM is no longer the one the user reviewed. */
export function isProductionChangedError(message?: string): boolean {
  return /changed since review|changed while you were editing/i.test(message ?? '');
}

/**
 * Waits for a "Check for SIEM changes" run, asking one request at a time. Resolves true when it
 * finished, and false when it failed, was cancelled, could not be read, was aborted, or is still
 * going after a minute. A partial run counts as finished: it read what it could, and the
 * comparison says if this rule was not among it.
 */
export function waitForRefresh(integrationId: string, started: NativeSyncRun, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    let run = started;
    let poll: ReturnType<typeof setTimeout> | undefined;
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(poll);
      clearTimeout(limit);
      signal.removeEventListener('abort', stop);
      resolve(ok);
    };
    const stop = () => finish(false);
    const limit = setTimeout(stop, LIMIT_MS);
    const next = () => {
      if (run.status === 'queued' || run.status === 'running') poll = setTimeout(check, POLL_MS);
      else finish(run.status === 'complete' || run.status === 'partial');
    };
    const check = () => {
      nativeSiemService.latestRun(integrationId, ['refresh_tracked']).then((latest) => {
        if (done) return;
        // Only one check runs per connection, so a newer one means ours has ended without saying
        // how. Follow the newer one, which reads the same rules later.
        if (latest && (latest.id === run.id || latest.created_at > run.created_at)) run = latest;
        next();
      }, stop);
    };
    signal.addEventListener('abort', stop);
    if (signal.aborted) stop();
    else next();
  });
}
