import React from 'react';
import { Icon } from '../Icon';
import { searchGapWarning } from '../../lib/searchWindow';

/** Warns when a rule searches less time than passes between its runs. Shows nothing otherwise. */
export const SearchGapNote: React.FC<{ schedule: unknown; lookback: unknown }> = ({ schedule, lookback }) => {
  const warning = searchGapWarning(schedule, lookback);
  if (!warning) return null;
  return (
    <div role="status" className="flex items-start gap-2 rounded-xl border border-ext-amber/30 bg-ext-amber-container/30 px-3.5 py-2.5">
      <Icon name="alert-triangle" className="mt-0.5 h-3.5 w-3.5 flex-shrink-0 text-ext-amber" />
      <p className="text-[11px] leading-relaxed text-on-surface-variant">{warning}</p>
    </div>
  );
};
