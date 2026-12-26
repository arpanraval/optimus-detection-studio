import React, { useRef } from 'react';
import { Button } from '@/components/ui/Button';
import { Spinner } from '@/components/ui/Spinner';
import type { GeneratedDetection, SiemTestResult as SiemTest, SiemTestStatus } from '@/types/threatResearch';
import { Section } from './shared';

interface Props {
  detection: GeneratedDetection;
  testing: boolean;
  /** No test can be started: the research is still running, or it was cancelled. */
  sessionActive: boolean;
  /** Set while the card shows another version of the query. The result belongs to the active one. */
  activeVersion?: number | null;
  onTest: () => void;
}

const STATUS_STYLE: Record<SiemTestStatus, string> = {
  passed:       'bg-tertiary-container text-on-tertiary-container',
  query_error:  'bg-error-container text-on-error-container',
  missing_data: 'bg-secondary-container text-on-secondary-container',
  not_tested:   'bg-surface-variant text-on-surface-variant',
};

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

/** What happened when this query ran in the user's SIEM. A finding is advice: it never hides the query. */
export function SiemTestResult({ detection, testing, sessionActive, activeVersion = null, onTest }: Props) {
  const statusRef = useRef<HTMLDivElement>(null);
  const test = detection.siem_test ?? null;

  // The same rules as the server's shouldTest(): only a query that this research wrote is tested, and not once it is
  // discarded. A discarded one keeps the result it has.
  const { query, qa_error, reused_from_library, archived } = detection;
  if (!query?.trim() || qa_error === 'engineer_failed' || reused_from_library) return null;

  function startTest() {
    // The button is about to disappear and would take the keyboard focus with it.
    statusRef.current?.focus({ preventScroll: true });
    onTest();
  }

  return (
    <Section title="SIEM test">
      <div
        ref={statusRef}
        role="status"
        tabIndex={-1}
        className={
          'flex flex-wrap items-center gap-2 rounded-md text-xs text-on-surface ' +
          'focus:outline-none focus-visible:ring-2'
        }
      >
        {testing ? (
          <>
            <Spinner />
            <span>Testing in your SIEM…</span>
          </>
        ) : (
          <>
            <span className={`rounded-xl px-2 py-0.5 font-medium ${STATUS_STYLE[test?.status ?? 'not_tested']}`}>
              {test ? siemTestLabel(test) : 'Not tested yet'}
            </span>
            {test?.status === 'passed' && test.hit_count !== null && <span>{matchesText(test)}</span>}
          </>
        )}
      </div>
      {test && !testing && <Details test={test} activeVersion={activeVersion} />}
      {!testing && !sessionActive && !archived && test?.reason !== 'unsupported_siem' && (
        <Button variant="outlined" size="sm" className="mt-2" onClick={startTest}>
          {test ? 'Test again' : 'Test in SIEM'}
        </Button>
      )}
    </Section>
  );
}

/** The part of a rejection that only repeats what the user already sees. */
const GENERIC_GUIDANCE = 'Fix the query so that it runs in ';

function guidanceText({ status, reason, siem, integration_id, guidance }: SiemTest): string | null {
  if (status === 'query_error') return guidance?.startsWith(GENERIC_GUIDANCE) ? null : guidance;
  if (status !== 'not_tested') return null;
  // For a platform that cannot be tested at all, the guidance repeats the label. A connected SIEM explains more.
  return reason === 'unsupported_siem' && siem && !integration_id ? null : guidance;
}

/** Which connection was used. "Tested in" would be wrong for one that gave no result. */
function connectionText({ status, integration_name: name }: SiemTest): string | null {
  if (!name) return null;
  return status === 'not_tested' ? `Connection: ${name}` : `Tested in ${name}.`;
}

function Details({ test, activeVersion }: { test: SiemTest; activeVersion: number | null }) {
  const { status, error_message: error } = test;
  const connection = connectionText(test);
  const lines = [
    status === 'missing_data' && 'The query may be fine. This table, index or field is not in your environment.',
    guidanceText(test),
    fixText(test),
    ...(test.warnings ?? []),
  ].filter(Boolean);

  // The SIEM wrote part of this text, so it stays plain text.
  return (
    <>
      {connection && <p className="mt-1 break-words text-xs text-on-surface-variant">{connection}</p>}
      {activeVersion !== null && (
        <p className="mt-2 text-xs text-on-surface-variant">
          This result is for version {activeVersion}, the active one.
        </p>
      )}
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
      {lines.map((line, i) => (
        <p key={i} className="mt-2 whitespace-pre-wrap break-words text-xs text-on-surface-variant">{line}</p>
      ))}
    </>
  );
}
