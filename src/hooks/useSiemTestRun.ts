// src/hooks/useSiemTestRun.ts
//
// Follows one SIEM test of a research query from the click, or from its job, until its result is stored.

import { useEffect, useRef, useState } from 'react';
import type { JobStatus } from './useThreatResearchJobs';
import { useToast } from './useToast';

/** A finished session is not polled, so a waiting test asks for its own result in case a live update was lost. */
export const REFRESH_MS = 10_000;
/** The job can end just before its result is loaded. */
export const RESULT_GRACE_MS = 5_000;
/** A test takes minutes at most. One that seems to run longer is taken for a lost update; if it does still run, the
 *  server refuses a second one. */
export const LIMIT_MS = 600_000;

export const isSiemTestRunning = (status: JobStatus | null | undefined) => status === 'pending' || status === 'running';

interface Options {
  /** `tested_at` of the stored result. */
  testedAt: string | null;
  /** Status of the detection's `siem_test` job. */
  jobStatus: JobStatus | null;
  /** No test can be started: the research is still running, or it was cancelled. */
  sessionActive: boolean;
  /** Queues a test. Rejects with a message for the user. */
  onTest: () => Promise<void>;
  /** Reloads the detection and the job status. */
  onRefresh: () => void;
}

interface Run {
  /** The result that was stored when the test began, so a different one means that the test is over. */
  before: string | null;
  hasJob: boolean;
  gaveUp?: boolean;
}

export function useSiemTestRun({ testedAt, jobStatus, sessionActive, onTest, onRefresh }: Options) {
  const { showToast } = useToast();
  const [run, setRun] = useState<Run | null>(null);
  const requesting = useRef(false);
  const refresh = useRef(onRefresh);
  useEffect(() => { refresh.current = onRefresh; });

  const jobRunning = isSiemTestRunning(jobStatus);
  const hasResult = run !== null && testedAt !== null && testedAt !== run.before;
  if (jobRunning && !run?.hasJob) {
    setRun({ before: run ? run.before : testedAt, hasJob: true });
  } else if (run && !jobRunning && (hasResult || run.gaveUp || (run.hasJob && jobStatus === 'failed'))) {
    setRun(null);
  }

  const testing = run !== null && !hasResult && !run.gaveUp;
  const jobEnded = testing && run.hasJob && !jobRunning;

  // While the research runs, its page polls, and a test may wait longer than the limit for its turn.
  useEffect(() => {
    if (!testing || sessionActive) return;
    const tick = setInterval(() => refresh.current(), REFRESH_MS);
    const limit = setTimeout(() => setRun(current => current && { ...current, gaveUp: true }), LIMIT_MS);
    return () => { clearInterval(tick); clearTimeout(limit); };
  }, [testing, sessionActive]);

  useEffect(() => {
    if (!jobEnded) return;
    refresh.current();
    const timer = setTimeout(() => setRun(null), RESULT_GRACE_MS);
    return () => clearTimeout(timer);
  }, [jobEnded]);

  async function start() {
    if (requesting.current) return; // a second click before the button is gone
    requesting.current = true;
    setRun({ before: testedAt, hasJob: false });
    try {
      await onTest();
    } catch (e) {
      setRun(null);
      showToast('error', e instanceof Error ? e.message : 'Failed to start the test');
    } finally {
      requesting.current = false;
    }
  }

  return { testing, start };
}
