import React, { useRef } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '@/components/ui/Button';
import { Spinner } from '@/components/ui/Spinner';
import { isTestable, siemTestLabel, siemTestStep } from '@/lib/siemTestSummary';
import type { Integration } from '@/types/integration';
import type {
  DetectionCandidateVersion, GeneratedDetection, SiemTestResult as SiemTest, SiemTestStatus,
} from '@/types/threatResearch';
import { Section } from './shared';

export { siemTestLabel };

interface Props {
  detection: GeneratedDetection;
  testing: boolean;
  /** No test can be started: the research is still running, was cancelled, or belongs to another user. */
  sessionActive: boolean;
  /** Set while the card shows another version of the query. The result belongs to the active one. */
  activeVersion?: number | null;
  /** The connection that the user chose for this research. */
  chosenConnectionId?: string | null;
  /** Null while unknown. */
  connections?: Integration[] | null;
  onTest: () => void;
}

const STATUS_STYLE: Record<SiemTestStatus, string> = {
  passed:       'bg-tertiary-container text-on-tertiary-container',
  query_error:  'bg-error-container text-on-error-container',
  missing_data: 'bg-secondary-container text-on-secondary-container',
  not_tested:   'bg-surface-variant text-on-surface-variant',
};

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

/** The newest fix that the SIEM rejected too. The next fix starts from it, see latestFix() in the orchestrator's
 *  lib/siem-test.ts. */
function rejectedFix(
  { query, candidate_versions }: GeneratedDetection,
): { version: number; error: string } | null {
  const versions: DetectionCandidateVersion[] = candidate_versions ?? [];
  const active = versions.findIndex(v => v.query === query);
  const latest = active < 0 ? undefined : versions.slice(active + 1).filter(v => v.source === 'siem_fix').at(-1);
  const error = latest?.validation?.checked && latest.validation.problems.join('; ');
  return latest && error ? { version: latest.version, error } : null;
}

/** What happened when this query ran in the user's SIEM. A finding is advice: it never hides the query. */
export function SiemTestResult({
  detection, testing, sessionActive, activeVersion = null, chosenConnectionId = null, connections = null, onTest,
}: Props) {
  const statusRef = useRef<HTMLDivElement>(null);
  const test = detection.siem_test ?? null;

  // A discarded detection is not tested, but keeps the result it has.
  const { archived } = detection;
  if (!isTestable({ ...detection, archived: false })) return null;

  const { link, canTest, nowConnected } = siemTestStep(test, chosenConnectionId, connections);
  const canStart = canTest && !testing && !sessionActive && !archived;
  // The server asks the AI for a fix whenever a test ends with a rejection.
  const fixes = test?.status === 'query_error';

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
            <span>{fixes ? 'Testing and fixing the query…' : 'Testing in your SIEM…'}</span>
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
      {test && !testing && (
        <Details
          test={test}
          activeVersion={activeVersion}
          repaired={nowConnected !== null}
          failedFix={fixes ? rejectedFix(detection) : null}
        />
      )}
      {nowConnected && canStart && (
        <p className="mt-2 break-words text-xs text-on-surface">
          {nowConnected} is connected. You can test this query now.
        </p>
      )}
      {link && !testing && !archived && (
        <p className="mt-2 break-words text-xs">
          <Link to={link.to} className="font-medium text-primary hover:underline">{link.label}</Link>
        </p>
      )}
      {canStart && (
        <Button variant="outlined" size="sm" className="mt-2" onClick={startTest}>
          {fixes ? 'Fix with AI' : test ? 'Test again' : 'Test in SIEM'}
        </Button>
      )}
      {canStart && fixes && (
        <p className="mt-1.5 text-xs text-on-surface-variant">
          Tests the query again first. If it is still rejected, the AI corrects the latest version and tests the result.
          This uses AI credit.
        </p>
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
function connectionText({ status, reason, integration_name: name }: SiemTest): string | null {
  const inLabel = reason === 'no_connection' || reason === 'unreachable' || reason === 'access_denied';
  if (!name || inLabel) return null;
  return status === 'not_tested' ? `Connection: ${name}` : `Tested in ${name}.`;
}

function Details({ test, activeVersion, repaired, failedFix }: {
  test: SiemTest;
  activeVersion: number | null;
  /** The connection works again, so the guidance has been followed. */
  repaired: boolean;
  failedFix: { version: number; error: string } | null;
}) {
  const { status, error_message: error } = test;
  const connection = connectionText(test);
  const lines = [
    status === 'missing_data' && 'The query may be fine. This table, index or field is not in your environment.',
    !repaired && guidanceText(test),
    !(failedFix && test.fix?.outcome === 'still_failing') && fixText(test),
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
      {(status === 'query_error' || status === 'missing_data') && error && <SiemError text={error} />}
      {failedFix && (
        <>
          <p className="mt-2 text-xs text-on-surface-variant">
            {failedFix.error === error
              ? `The latest fix, version ${failedFix.version}, was rejected with the same error.`
              : `The latest fix, version ${failedFix.version}, was rejected with another error:`}
          </p>
          {failedFix.error !== error && <SiemError text={failedFix.error} />}
        </>
      )}
      {lines.map((line, i) => (
        <p key={i} className="mt-2 whitespace-pre-wrap break-words text-xs text-on-surface-variant">{line}</p>
      ))}
    </>
  );
}

const SiemError = ({ text }: { text: string }) => (
  <p
    className={
      'mt-2 whitespace-pre-wrap break-words rounded-md bg-surface-container-highest px-3 py-2 font-mono ' +
      'text-xs text-on-surface'
    }
  >
    {text}
  </p>
);
