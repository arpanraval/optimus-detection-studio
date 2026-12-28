import React from 'react';
import { FinetuneLadderCard } from './FinetuneLadderCard';
import type { CrowdStrikeFinetuneRefinement } from '../../types/crowdstrikeFinetune';

/** The shared card with CrowdStrike's query field and names. */
export function CrowdStrikeFinetuneLadderCard({
  refinement,
  baselineHitCount,
  onApply,
  originalQuery,
  sameResult,
}: {
  refinement: CrowdStrikeFinetuneRefinement;
  baselineHitCount: number;
  onApply: (refinement: CrowdStrikeFinetuneRefinement) => void;
  originalQuery?: string | null;
  sameResult?: boolean;
}) {
  return (
    <FinetuneLadderCard
      refinement={{ ...refinement, kql: refinement.cql }}
      baselineHitCount={baselineHitCount}
      onApply={() => onApply(refinement)}
      originalQuery={originalQuery}
      sameResult={sameResult}
      refinedLabel="Refined CrowdStrike CQL"
      copyLabel="Copy CQL"
    />
  );
}
