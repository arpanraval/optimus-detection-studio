import React, { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Spinner } from '@/components/ui/Spinner';
import type { JobStatus } from '@/hooks/useThreatResearchJobs';
import { useToast } from '@/hooks/useToast';
import type { GeneratedDetection, SiemTestResult as SiemTest, SiemTestStatus } from '@/types/threatResearch';
import { Section } from './shared';

interface Props {
  detection: GeneratedDetection;
  /** Status of this detection's `siem_test` job. */
  jobStatus: JobStatus | null;
  /** No test can be started: the research is still running, or it was cancelled. */
  sessionActive: boolean;
  /** Queues a test. Rejects with a message for the user. */
  onTest: () => Promise<void>;
  /** Reloads the detection. */
  onRefresh: () => void;
}

const STATUS_STYLE: Record<SiemTestStatus, string> = {
  passed:       'bg-tertiary-container text-on-tertiary-container',
  query_error:  'bg-error-container text-on-error-container',
  missing_data: 'bg-secondary-container text-on-secondary-container',
  not_tested:   'bg-surface-variant text-on-surface-variant',
};

/** A finished session is not polled, so a waiting test asks for its own result in case a live update was lost. */
const REFRESH_MS = 10_000;
/** The job can end just before its result is loaded. */
const RESULT_GRACE_MS = 5_000;

export const isSiemTestRunning = (status: JobStatus | null | undefined) => status === 'pending' || status === 'running';

/** The result in one line, for the card, the list and the canvas. */
export function siemTestLabel(test: SiemTest): string {
  const siem = test.siem ?? test.integration_name ?? 'your SIEM';
  switch (test.status) {
    case 'passed': return `Runs in ${siem}`;
    case 'query_error': return `${siem} rejected this query`;
    case 'missing_data': return `Data not found in ${siem}`;
  }
  switch (test.reason) {
    case 'no_connection': return `Not tested: no connected ${test.siem ?? 'SIEM'}`;
    case 'unsupported_siem':
      return test.siem ? `Not tested: queries for ${test.siem} can't be tested yet` : 'Not tested: no SIEM was chosen';
    case 'no_permission': return "Not tested: you don't have permission to run SIEM queries";
    case 'unreachable': return `Not tested: ${siem} did not answer`;
    case 'access_denied': return `Not tested: ${siem} refused access`;
    case 'timeout': return 'Not tested: the query took too long';
    default: return 'Not tested';
  }
}

function matchesText({ hit_count: hits, count_is_minimum: isMinimum, window_days: days }: SiemTest): string {
  const count = hits ? `${hits.toLocaleString('en-US')}${isMinimum ? ' or more' : ''}` : 'No';
  return `${count} ${hits === 1 && !isMinimum ? 'match' : 'matches'} in the last ${days} days`;
}

function fixText({ fix }: SiemTest): string | null {
  switch (fix?.outcome) {
    case 'fixed': return `Fixed after an error: ${fix.first_error}`;
    case 'still_failing': return 'One automatic fix was tried and also failed.';
    case 'cannot_fix': return fix.note ? `Not fixed automatically: ${fix.note}` : 'Not fixed automatically.';
    default: return fix?.note ?? null;
  }
}

/** Follows one test from the click, or from its job, until its result is stored. */
function useTestInProgress(
  testedAt: string | null, jobStatus: JobStatus | null, sessionActive: boolean, onRefresh: () => void,
) {
  // `before` is the result that was stored when the test began, so a different one means that the test is over.
  const [run, setRun] = useState<{ before: string | null; hasJob: boolean } | null>(null);
  const refresh = useRef(onRefresh);
  useEffect(() => { refresh.current = onRefresh; });

  const jobRunning = isSiemTestRunning(jobStatus);
  const hasResult = run !== null && testedAt !== null && testedAt !== run.before;
  if (jobRunning && !run?.hasJob) {
    setRun({ before: run ? run.before : testedAt, hasJob: true });
  } else if (run && !jobRunning && (hasResult || (run.hasJob && jobStatus === 'failed'))) {
    setRun(null);
  }

  const testing = run !== null && !hasResult;
  const jobEnded = testing && run.hasJob && !jobRunning;

  useEffect(() => {
    if (!testing || sessionActive) return;
    const timer = setInterval(() => refresh.current(), REFRESH_MS);
    return () => clearInterval(timer);
  }, [testing, sessionActive]);

  useEffect(() => {
    if (!jobEnded) return;
    refresh.current();
    const timer = setTimeout(() => setRun(null), RESULT_GRACE_MS);
    return () => clearTimeout(timer);
  }, [jobEnded]);

  return {
    testing,
    begin: () => setRun({ before: testedAt, hasJob: false }),
    cancel: () => setRun(null),
  };
}

/** What happened when this query ran in the user's SIEM. A finding is advice: it never hides the query. */
export function SiemTestResult({ detection, jobStatus, sessionActive, onTest, onRefresh }: Props) {
  const { showToast } = useToast();
  const test = detection.siem_test ?? null;
  const testedAt = test?.tested_at ?? null;
  const { testing, begin, cancel } = useTestInProgress(testedAt, jobStatus, sessionActive, onRefresh);

  // The same rule as the server's shouldTest(): only a query that this research wrote is tested.
  const { query, qa_error, reused_from_library } = detection;
  if (!query?.trim() || qa_error === 'engineer_failed' || reused_from_library) return null;

  async function startTest() {
    begin();
    try {
      await onTest();
    } catch (e) {
      cancel();
      showToast('error', e instanceof Error ? e.message : 'Failed to start the test');
    }
  }

  const label = test ? siemTestLabel(test) : 'Not tested yet';
  return (
    <Section title="SIEM test">
      <div role="status" className="flex flex-wrap items-center gap-2 text-xs text-on-surface">
        {testing ? (
          <>
            <Spinner />
            <span>Testing in your SIEM…</span>
          </>
        ) : (
          <>
            <span className={`rounded-xl px-2 py-0.5 font-medium ${STATUS_STYLE[test?.status ?? 'not_tested']}`}>
              {label}
            </span>
            {test?.status === 'passed' && test.hit_count !== null && <span>{matchesText(test)}</span>}
          </>
        )}
      </div>
      {test && !testing && <Details test={test} label={label} />}
      {!testing && !sessionActive && test?.reason !== 'unsupported_siem' && (
        <Button variant="outlined" size="sm" className="mt-2" onClick={startTest}>
          {test ? 'Test again' : 'Test in SIEM'}
        </Button>
      )}
    </Section>
  );
}

function Details({ test, label }: { test: SiemTest; label: string }) {
  const { status, error_message: error, guidance } = test;
  const lines: string[] = [];
  if (status === 'missing_data') {
    lines.push('The query may be fine. This table or index is not in your environment.');
  }
  // For a platform that cannot be tested, the guidance repeats the label.
  const repeatsLabel = guidance && label.toLowerCase().includes(guidance.toLowerCase().replace(/\.$/, ''));
  if (status === 'not_tested' && guidance && !repeatsLabel) lines.push(guidance);
  const fix = fixText(test);
  if (fix) lines.push(fix);

  // The SIEM wrote part of this text, so it stays plain text.
  return (
    <>
      {(status === 'query_error' || status === 'missing_data') && error && (
        <p
          className={
            'mt-2 whitespace-pre-wrap break-words rounded-md bg-surface-container-highest px-3 py-2 font-mono ' +
            'text-xs text-on-surface'
          }
        >
          {error}
        </p>
      )}
      {lines.map(line => (
        <p key={line} className="mt-2 whitespace-pre-wrap break-words text-xs text-on-surface-variant">{line}</p>
      ))}
    </>
  );
}
