import React from 'react';
import { levelsMatch } from '../../lib/finetuneDisplay';

/** Shown above the levels when they all leave the same number of matches. */
export const SameResultNote: React.FC<{ refinements: { level: number; measured_hit_count: number }[] }> = ({ refinements }) => {
  if (!levelsMatch(refinements)) return null;
  const narrowest = Math.min(...refinements.map((r) => r.level));
  return (
    <p className="mb-3 text-xs leading-relaxed text-on-surface">
      Every level leaves {refinements[0].measured_hit_count.toLocaleString()} matches, so compare the tradeoffs
      instead. Level {narrowest} changes the least, so it is the safest choice.
    </p>
  );
};
