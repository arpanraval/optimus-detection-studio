import React, { useState } from 'react';
import { Icon } from '../Icon';
import { Button } from '../ui/Button';
import { BulletList } from '../ui/BulletList';
import type { FinetuneRefinement } from '../../types/finetune';
import { useToast } from '../../hooks/useToast';
import { firstPoint, markAdditions } from '../../lib/finetuneDisplay';

interface FinetuneLadderCardProps {
  refinement: FinetuneRefinement;
  baselineHitCount: number;
  onApply: (refinement: FinetuneRefinement) => void;
  /** The query that was refined, to mark what was added. */
  originalQuery?: string | null;
  /** Every level leaves the same number of matches, so the tradeoff leads instead of the percentage. */
  sameResult?: boolean;
  refinedLabel?: string;
  copyLabel?: string;
}

/** Level → its place on the conservative-to-aggressive ladder. */
const LEVEL_LABEL: Record<number, string> = {
  1: 'Conservative',
  2: 'Balanced',
  3: 'Aggressive',
};

export const FinetuneLadderCard: React.FC<FinetuneLadderCardProps> = ({
  refinement, baselineHitCount, onApply, originalQuery, sameResult = false,
  refinedLabel = 'Refined query', copyLabel = 'Copy query',
}) => {
  const { showToast } = useToast();
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(refinement.kql);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      showToast('error', 'Copy failed', 'Clipboard access denied');
    }
  };

  return (
    <div className="rounded-xl border border-outline-variant bg-surface-container-high/40 p-4">
      {/* Level + confidence */}
      <div className="flex items-center justify-between gap-3">
        <span className="text-[11px] font-medium uppercase tracking-wide text-on-surface-variant/70">
          Level {refinement.level} · {LEVEL_LABEL[refinement.level] ?? 'Refinement'}
        </span>
        <span className="text-[11px] text-on-surface-variant">
          {refinement.confidence} confidence
        </span>
      </div>

      {/* Title */}
      <h4 className="mt-1 text-sm font-semibold text-on-surface">{refinement.title}</h4>

      {/* Measured reduction — the headline metric */}
      <div className="mt-3 flex items-baseline gap-2.5">
        <span className={sameResult ? 'text-xs font-medium tabular-nums text-on-surface'
          : 'font-brand text-[2rem] font-semibold leading-none tabular-nums text-on-surface'}>
          &minus;{Math.round(refinement.noise_reduction_pct)}%
        </span>
        <span className="text-xs text-on-surface-variant">
          noise &middot; {baselineHitCount.toLocaleString()} &rarr; {refinement.measured_hit_count.toLocaleString()} events
        </span>
      </div>

      {/* The main risk of applying this level, so it is never folded away */}
      {refinement.coverage_tradeoff.trim() && (
        <p className={`mt-2 leading-relaxed text-on-surface ${sameResult ? 'text-sm' : 'text-xs'}`}>
          <span className="font-medium">Tradeoff: </span>{firstPoint(refinement.coverage_tradeoff)}
        </p>
      )}
      {refinement.measured_hit_count === 0 && (
        <div className="mt-2 flex items-start gap-2 text-xs text-on-surface">
          <Icon name="alert-triangle" className="mt-0.5 h-3.5 w-3.5 flex-shrink-0 text-ext-amber" />
          <p>No matches left in this window. Check it still catches a real case.</p>
        </div>
      )}

      {/* Why & tradeoff — collapsed by default so the cards stay scannable.
          Title + metric tell you what the option does; expand for the why. */}
      <details className="group mt-3 rounded-xl border border-outline-variant">
        <summary className="flex cursor-pointer items-center gap-2 px-3 py-2 text-[11px] font-medium text-on-surface-variant hover:text-on-surface">
          <Icon name="info" className="h-3.5 w-3.5" />
          Why &amp; tradeoff
          <Icon name="chevron-down" className="ml-auto h-3.5 w-3.5 transition-transform group-open:rotate-180" />
        </summary>
        <div className="space-y-2.5 border-t border-outline-variant px-3 py-2.5">
          <BulletList
            text={refinement.reasoning}
            className="text-xs leading-relaxed text-on-surface"
          />
          <div className="border-t border-outline-variant pt-2.5">
            <p className="mb-1 text-[11px] font-medium uppercase tracking-wide text-on-surface-variant/70">
              Coverage tradeoff
            </p>
            <BulletList
              text={refinement.coverage_tradeoff}
              className="text-[11px] leading-relaxed text-on-surface-variant"
            />
          </div>
        </div>
      </details>

      {/* Refined query */}
      <details className="group mt-3 rounded-xl border border-outline-variant">
        <summary className="flex cursor-pointer items-center gap-2 px-3 py-2 text-[11px] font-medium text-on-surface-variant hover:text-on-surface">
          <Icon name="code" className="h-3.5 w-3.5" />
          {refinedLabel}
          <Icon name="chevron-down" className="ml-auto h-3.5 w-3.5 transition-transform group-open:rotate-180" />
        </summary>
        <pre className="max-h-52 overflow-auto whitespace-pre-wrap break-words border-t border-outline-variant px-3 py-2.5 font-mono text-[11px] leading-relaxed text-on-surface-variant">
          {originalQuery
            ? markAdditions(originalQuery, refinement.kql).map((piece, index) => piece.kind === 'added'
              ? <mark key={index} className="rounded-sm bg-emerald-500/20 text-on-surface">{piece.text}</mark>
              : <React.Fragment key={index}>{piece.text}</React.Fragment>)
            : refinement.kql}
        </pre>
      </details>

      {/* Actions */}
      <div className="mt-3 flex gap-2">
        <Button variant="outlined" color="primary" leadingIcon={copied ? 'check' : 'copy'} onClick={copy}>
          {copied ? 'Copied' : copyLabel}
        </Button>
        <Button variant="filled" color="primary" leadingIcon="arrowRight" onClick={() => onApply(refinement)}>
          Apply to detection
        </Button>
      </div>
    </div>
  );
};
