import React, { useState } from 'react';
import { Button } from '../ui/Button';

/** What an unfinished run found, read from the server when asked for. */
export function FinetuneRunFindings<T extends { timeline: { kind: string }[]; queryCount: number }>({
  timedOut, cancelled, load, children,
}: {
  timedOut: boolean;
  cancelled: boolean;
  load: () => Promise<T>;
  children: (run: T) => React.ReactNode;
}) {
  const [run, setRun] = useState<T | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);

  const open = async () => {
    setLoading(true);
    setFailed(false);
    try { setRun(await load()); } catch { setFailed(true); } finally { setLoading(false); }
  };

  return (
    <div className="space-y-3 border-t border-outline-variant px-4 py-3">
      <p className="text-xs text-on-surface-variant">
        {cancelled ? 'This run was stopped.' : timedOut
          ? 'The AI ran out of time before it could finish.' : 'The fine-tuning run did not finish.'}{' '}
        Nothing was changed.
      </p>
      {run ? (run.timeline.some((event) => event.kind !== 'status')
        ? children(run) : <p className="text-xs text-on-surface-variant">It stopped before it found anything.</p>) : (
        <Button variant="outlined" color="surface" size="sm" loading={loading} onClick={() => void open()}>
          Show what it found
        </Button>
      )}
      {failed && <p role="alert" className="text-xs text-error">The steps of this run could not be loaded.</p>}
    </div>
  );
}
