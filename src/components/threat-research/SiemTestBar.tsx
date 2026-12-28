import React, { useRef } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '@/components/ui/Button';
import { Spinner } from '@/components/ui/Spinner';
import type { SiemTestProgress } from '@/hooks/useSiemTestBatch';
import { SIEM_TEST_GROUPS } from '@/lib/siemTestSummary';
import type { SiemTestGroup, SiemTestSummary } from '@/lib/siemTestSummary';

interface Props {
  summary: SiemTestSummary;
  /** Set from the click, or from the first known job, until the tests are over. */
  progress: SiemTestProgress | null;
  /** Queues tests of these "{behaviour}/{opportunity}" ids. */
  onTest: (ids: string[]) => Promise<unknown>;
  /** Shows the detections behind a count. */
  onShow: (group: SiemTestGroup) => void;
}

function progressText({ open, total }: SiemTestProgress): string {
  if (total !== null) return `Testing ${Math.min(total - open + 1, total)} of ${total}…`;
  // The last result can still be on its way when no test is open.
  const count = Math.max(open, 1);
  return `Testing ${count} ${count === 1 ? 'query' : 'queries'}…`;
}

/** What the SIEM tests of a finished session found, and the button for the ones that are missing. */
export function SiemTestBar({ summary, progress, onTest, onShow }: Props) {
  const statusRef = useRef<HTMLDivElement>(null);
  const { counts, testingIds, untestedIds, neverTested, lines } = summary;
  if (neverTested && untestedIds.length === 0 && testingIds.length === 0) return null;

  function startTests() {
    // The button is about to disappear and would take the keyboard focus with it.
    statusRef.current?.focus({ preventScroll: true });
    void onTest(untestedIds);
  }

  return (
    <section aria-label="SIEM tests" className="border-b border-outline-variant bg-surface px-6 py-3 text-sm">
      <div className="flex min-h-8 flex-wrap items-center gap-x-4 gap-y-2">
        <span className="font-medium text-on-surface">SIEM tests</span>
        {!neverTested && (
          <span className="flex flex-wrap items-center gap-x-2 text-on-surface-variant">
            {SIEM_TEST_GROUPS.filter(({ group }) => counts[group] > 0).map(({ group, label }, i) => (
              <React.Fragment key={group}>
                {i > 0 && <span aria-hidden="true">·</span>}
                <button
                  type="button"
                  onClick={() => onShow(group)}
                  title="Show these detections in the list"
                  className={
                    'rounded-sm text-on-surface hover:text-primary hover:underline focus:outline-none ' +
                    'focus-visible:ring-2'
                  }
                >
                  {counts[group]} {label}
                </button>
              </React.Fragment>
            ))}
          </span>
        )}
        {/* Without the counts, or every step would announce them again. While empty it takes no gap in the row. */}
        <div
          ref={statusRef}
          role="status"
          tabIndex={-1}
          className={
            'flex min-w-0 grow flex-wrap items-center gap-x-4 gap-y-2 rounded-md text-on-surface-variant ' +
            'empty:-mr-4 focus:outline-none focus-visible:ring-2'
          }
        >
          {neverTested && <span>Not tested yet</span>}
          {progress && (
            <span className="ml-auto inline-flex items-center gap-2 text-on-surface">
              <Spinner />
              {progressText(progress)}
            </span>
          )}
        </div>
        {!progress && untestedIds.length > 0 && (
          <Button variant="outlined" size="sm" onClick={startTests}>
            {neverTested ? `Test all ${untestedIds.length}` : `Test ${untestedIds.length} untested`}
          </Button>
        )}
      </div>
      {/* The SIEM wrote part of this text, so it stays plain text. */}
      {lines.map(({ text, link }) => (
        <p key={`${text} ${link?.to}`} className="mt-1 break-words text-xs text-on-surface-variant">
          {text}
          {link && (
            <Link to={link.to} className="ml-3 font-medium text-primary hover:underline">{link.label}</Link>
          )}
        </p>
      ))}
    </section>
  );
}
