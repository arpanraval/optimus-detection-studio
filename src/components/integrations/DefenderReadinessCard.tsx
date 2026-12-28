import React from 'react';
import { Icon, type IconName } from '../Icon';
import { assessDefenderQuery, checksFromWarnings, readinessOf } from '../../../supabase/functions/_shared/defender-readiness';
import type { DefenderReadiness } from '../../../supabase/functions/_shared/defender-readiness';

const VERDICTS: Record<DefenderReadiness, { title: string; detail?: string; icon: IconName; box: string; tone: string }> = {
  ready: {
    title: 'Ready to deploy as a Defender detection',
    icon: 'check-circle', box: 'bg-ext-green-container/40', tone: 'text-ext-green',
  },
  improve: {
    title: 'Can be deployed, but alerts will miss some details',
    icon: 'alert-triangle', box: 'bg-ext-amber-container/30', tone: 'text-ext-amber',
  },
  not_ready: {
    title: 'Not ready to deploy as a Defender detection',
    icon: 'x-circle', box: 'bg-error-container/40', tone: 'text-error',
  },
  unknown: {
    title: 'Run pre-flight to see if this query is ready',
    detail: 'The columns this query returns cannot be told from its text alone.',
    icon: 'info', box: 'bg-surface-container-high/40', tone: 'text-on-surface-variant',
  },
};

interface DefenderReadinessCardProps {
  query: string;
  /** Findings of a finished pre-flight run. Without them the query text is checked. */
  warnings?: { code: string }[];
}

/** Says whether a query can run as a Microsoft Defender XDR custom detection, and what to change if not. */
export const DefenderReadinessCard: React.FC<DefenderReadinessCardProps> = ({ query, warnings }) => {
  const checks = React.useMemo(
    () => (warnings ? checksFromWarnings(warnings, query) : assessDefenderQuery(query).checks),
    [query, warnings],
  );
  const readiness = readinessOf(checks);
  const verdict = VERDICTS[readiness];

  return (
    <div data-testid="defender-readiness" data-readiness={readiness} className="overflow-hidden rounded-xl border border-outline-variant">
      <div className={`flex items-center gap-2.5 px-3.5 py-2.5 ${verdict.box}`}>
        <Icon name={verdict.icon} className={`h-4 w-4 flex-shrink-0 ${verdict.tone}`} />
        <span className="text-xs font-medium text-on-surface">{verdict.title}</span>
      </div>
      {verdict.detail && <p className="px-3.5 py-2.5 text-[11px] leading-relaxed text-on-surface-variant">{verdict.detail}</p>}
      {checks && (
        <ul className="space-y-1.5 px-3.5 py-2.5">
          {checks.map((check) => (
            <li key={check.code} className="flex items-start gap-2 text-[11px] leading-relaxed">
              <Icon
                name={check.ok ? 'check' : check.required ? 'x' : 'alert-triangle'}
                className={`mt-0.5 h-3.5 w-3.5 flex-shrink-0 ${
                  check.ok ? 'text-ext-green' : check.required ? 'text-error' : 'text-ext-amber'}`}
              />
              <div>
                <span className="text-on-surface">{check.label}</span>
                <span className="text-on-surface-variant"> · {check.required ? 'Required' : 'Recommended'}</span>
                {!check.ok && <p className="text-on-surface-variant">{check.message}</p>}
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
};
