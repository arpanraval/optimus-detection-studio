import React from 'react';

/** A finished run that found no noise it could remove safely. The agent's words are shown as plain text. */
export const FinetuneNoChange: React.FC<{ summary: string; reason: string }> = ({ summary, reason }) => (
  <div className="rounded-xl border border-outline-variant bg-surface-container-high/40 p-4">
    <p className="text-sm font-semibold text-on-surface">No safe refinement found</p>
    <p className="mt-1.5 whitespace-pre-wrap text-xs leading-relaxed text-on-surface">{reason}</p>
    <p className="mb-1 mt-3 text-[11px] font-medium uppercase tracking-wide text-on-surface-variant/70">
      What the agent saw
    </p>
    <p className="whitespace-pre-wrap text-xs leading-relaxed text-on-surface-variant">{summary}</p>
  </div>
);
