// src/hooks/useSiemTestBatch.ts
//
// Follows all SIEM tests of a finished research session, from the click or from their jobs, until their results are
// stored.

import { useEffect, useRef, useState } from 'react';
import { testDetectionsInSiem } from '@/lib/threatResearchService';
import type { ThreatResearchSession } from '@/types/threatResearch';
import { LIMIT_MS, REFRESH_MS, RESULT_GRACE_MS, isSiemTestRunning } from './useSiemTestRun';
import type { LeafJobState } from './useThreatResearchJobs';
import { useToast } from './useToast';

export interface SiemTestProgress {
  /** Tests that are not over. */
  open: number;
  /** Tests that the server queued for the last click. Null when unknown, for example after the page was reloaded. */
  total: number | null;
}

interface Options {
  /** Null while no test can run: nothing is loaded, the research is still running, or it was cancelled. */
  session: ThreatResearchSession | null;
  /** "{behaviour}/{opportunity}" ids with a pending or running test. */
  testingIds: string[];
  jobs: ReadonlyMap<string, LeafJobState>;
  /** Reloads the session and its jobs. */
  onRefresh: () => void;
}

interface Test {
  /** `tested_at` of the result that was stored when the test began, so a different one means that it is over. */
  before: string | null;
  hasJob: boolean;
}

interface Run {
  sessionId: string;
  /** The server has not answered the click yet. */
  requesting: boolean;
  /** Ids that the server queued for the last click. */
  queued: string[] | null;
  tests: Record<string, Test>;
}

function testedAt(session: ThreatResearchSession, id: string): string | null {
  const [behaviourId, opportunityId] = id.split('/');
  const behaviour = session.tree?.behaviours.find(b => b.id === behaviourId);
  return behaviour?.opportunities.find(o => o.id === opportunityId)?.detection.siem_test?.tested_at ?? null;
}

export function useSiemTestBatch({ session, testingIds, jobs, onRefresh }: Options) {
  const { showToast } = useToast();
  const [run, setRun] = useState<Run | null>(null);
  const [clicks, setClicks] = useState(0);
  const requestingFor = useRef<string | null>(null);
  const refresh = useRef(onRefresh);
  useEffect(() => { refresh.current = onRefresh; });

  const hasJob = (id: string) => isSiemTestRunning(jobs.get(id)?.siem_test_status);
  const hasResult = (id: string, test: Test) => session !== null && testedAt(session, id) !== test.before;
  const isOver = (id: string, test: Test) => hasResult(id, test) || (test.hasJob && !hasJob(id));

  // Ids such as b1/o1 occur in every session.
  const current = run && run.sessionId === session?.id ? run : null;
  const tests = Object.entries(current?.tests ?? {});
  const ended = current !== null && !current.requesting && tests.every(([id, test]) => isOver(id, test) && !hasJob(id));
  const started = session ? testingIds.filter(id => !current?.tests[id]?.hasJob) : [];
  if (session && started.length > 0) {
    const added = started.map(id => [id, { before: testedAt(session, id), ...current?.tests[id], hasJob: true }]);
    setRun({
      ...(current ?? { sessionId: session.id, requesting: false, queued: null }),
      tests: { ...current?.tests, ...Object.fromEntries(added) },
    });
  } else if (run && (!current || (ended && tests.every(([id, test]) => hasResult(id, test))))) {
    setRun(null);
  }

  const testing = current !== null && !ended;
  useEffect(() => {
    if (!testing) return;
    const tick = setInterval(() => refresh.current(), REFRESH_MS);
    return () => clearInterval(tick);
  }, [testing]);

  // A job can end just before its result is loaded, so the end asks for it once more.
  const wasTesting = useRef(false);
  useEffect(() => {
    if (wasTesting.current && !testing) refresh.current();
    wasTesting.current = testing;
  }, [testing]);
  useEffect(() => {
    if (!ended) return;
    const timer = setTimeout(() => setRun(null), RESULT_GRACE_MS);
    return () => clearTimeout(timer);
  }, [ended]);

  // Many tests take longer than the limit, so it ends only the wait for tests without a job.
  useEffect(() => {
    if (clicks === 0) return;
    const timer = setTimeout(() => setRun(latest => latest && {
      ...latest, requesting: false,
      tests: Object.fromEntries(Object.entries(latest.tests).filter(([, test]) => test.hasJob)),
    }), LIMIT_MS);
    return () => clearTimeout(timer);
  }, [clicks]);

  /** Queues tests. Resolves with false when none was queued: after an error, which the user is told, or silently for
   *  a second click during the request and when the server queued nothing. */
  async function start(ids: string[]): Promise<boolean> {
    if (!session || ids.length === 0 || requestingFor.current === session.id) return false;
    const sessionId = session.id;
    requestingFor.current = sessionId;
    const earlier = current?.tests ?? {};
    const asked = ids.map(id => [id, { before: testedAt(session, id), hasJob: false }]);
    setRun({ sessionId, requesting: true, queued: null, tests: { ...earlier, ...Object.fromEntries(asked) } });
    setClicks(n => n + 1);

    const answered = (queued: string[], counted: string[] | null) => setRun(latest => {
      if (latest?.sessionId !== sessionId) return latest;
      const next = { ...latest.tests };
      for (const id of ids) {
        if (queued.includes(id) || next[id]?.hasJob) continue;
        if (earlier[id]) next[id] = earlier[id];
        else delete next[id];
      }
      return { ...latest, requesting: false, queued: counted, tests: next };
    });
    try {
      const queued = await testDetectionsInSiem(sessionId, ids);
      answered(queued, queued);
      return queued.length > 0;
    } catch (e) {
      answered([], current?.queued ?? null);
      showToast('error', e instanceof Error ? e.message : 'Failed to start the test');
      return false;
    } finally {
      if (requestingFor.current === sessionId) requestingFor.current = null;
    }
  }

  let progress: SiemTestProgress | null = null;
  if (current) {
    const counted = current.queued ?? Object.keys(current.tests);
    const open = counted.filter(id => {
      const test = current.tests[id];
      return test && (!isOver(id, test) || (!current.queued && hasJob(id)));
    }).length;
    progress = { open, total: current.queued?.length ?? null };
  }
  return { progress, start };
}
