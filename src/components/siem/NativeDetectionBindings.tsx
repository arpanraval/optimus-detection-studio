import React, { useEffect, useRef, useState } from 'react';
import { supabase } from '@/lib/supabaseClient';
import { NativeRuleReview } from './NativeRuleReview';
import { Icon } from '../Icon';
import { getProviderMeta } from '@/lib/providerMeta';
import { elasticEndpoint } from '../../../supabase/functions/_shared/siem-providers';
import type { IntegrationProvider } from '@/types';

interface BindingRow {
  id: string;
  vendor_rule_id: string;
  binding_status: string;
  availability: 'present' | 'missing' | 'unknown';
  observed_enabled: boolean | null;
  last_seen_at: string | null;
  // `provider` lives directly on siem_rule_bindings (constrained to the six import providers),
  // so the connection's provider name never needs a second round trip through `integrations`.
  provider: IntegrationProvider | null;
  latest_remote_snapshot_id: string | null;
  integrations: { name: string | null; config?: Record<string, unknown> | null } | null;
}

/** Elastic opens a rule by its internal ID, which only the last fetched copy has. The other SIEMs
 *  document no address for a single rule, so they get no link. */
async function readElasticLinks(bindings: BindingRow[]): Promise<Record<string, string>> {
  const elastic = bindings.filter((binding) => binding.provider === 'elastic' && binding.latest_remote_snapshot_id
    && binding.availability !== 'missing');
  if (elastic.length === 0) return {};
  const { data, error } = await supabase
    .from('siem_rule_snapshots')
    .select('id,rule_uuid:raw_payload->>id')
    .in('id', elastic.map((binding) => binding.latest_remote_snapshot_id as string));
  if (error) return {};
  const rows = (data || []) as unknown as Array<{ id: string; rule_uuid: string | null }>;
  const links: Record<string, string> = {};
  for (const binding of elastic) {
    const ruleUuid = rows.find((row) => row.id === binding.latest_remote_snapshot_id)?.rule_uuid;
    if (!ruleUuid) continue;
    try {
      const url = new URL(`${elasticEndpoint(binding.integrations?.config ?? {})}/app/security/rules/id/${encodeURIComponent(ruleUuid)}`);
      if (url.protocol === 'https:' || url.protocol === 'http:') links[binding.id] = url.href;
    } catch {
      /* an address that cannot be read gets no link */
    }
  }
  return links;
}

function providerNameOf(binding: BindingRow): string {
  const meta = binding.provider ? getProviderMeta(binding.provider) : undefined;
  return binding.integrations?.name || meta?.name || 'the connected SIEM';
}

/** What the last check actually established about this rule in the SIEM. Deliberately using the
 *  spec's row-state vocabulary: "we could not read it" is a different claim from "it is not
 *  there", and "state unavailable" is a different claim from Disabled. */
function stateLabel(binding: BindingRow, providerName: string): string {
  if (binding.binding_status !== 'active') return 'Not tracked';
  if (binding.availability === 'missing') return `Not found in ${providerName}`;
  if (binding.availability !== 'present') return 'State unavailable';
  if (binding.observed_enabled === null) return 'State unavailable';
  return binding.observed_enabled ? `Enabled in ${providerName}` : `Disabled in ${providerName}`;
}

export function NativeDetectionBindings({
  detectionId,
  onChanged,
  refreshKey,
}: {
  detectionId: string;
  onChanged?: () => void;
  /** Change it to read the bindings again while they stay on screen. */
  refreshKey?: number;
}) {
  const [bindings, setBindings] = useState<BindingRow[]>([]);
  const [links, setLinks] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  // Bumped when the comparison panel changes a rule, to read the bindings again.
  const [reloads, setReloads] = useState(0);
  const loaded = useRef(false);
  // Only another detection clears what is on screen; a reload keeps it until the new answer arrives.
  useEffect(() => {
    loaded.current = false;
    setBindings([]);
    setError(null);
  }, [detectionId]);
  useEffect(() => {
    // The cleanup marks an earlier read as stale, so its late response cannot overwrite this one.
    let cancelled = false;
    void supabase
      .from('siem_rule_bindings')
      // The connection name comes from the embedded integration rather than from the detection's
      // native_provenance: a rule linked through match resolution keeps its original provenance on
      // purpose, so provenance cannot name the connection it is actually bound to.
      .select('id,vendor_rule_id,binding_status,availability,observed_enabled,provider,last_seen_at,latest_remote_snapshot_id,integrations(name,config)')
      .eq('detection_id', detectionId)
      .then(({ data, error }) => {
        if (cancelled) return;
        if (error) {
          // A failed reload keeps the last known data.
          if (!loaded.current) setError(error.message);
          return;
        }
        loaded.current = true;
        setError(null);
        const rows = (data || []) as unknown as BindingRow[];
        setBindings(rows);
        void readElasticLinks(rows).then((found) => {
          if (!cancelled) setLinks(found);
        }, () => {
          // The link is an extra; the rule's details stay.
        });
      });
    return () => {
      cancelled = true;
    };
  }, [detectionId, reloads, refreshKey]);
  if (!error && bindings.length === 0) return null;
  return (
    <div className="space-y-4 mb-4">
      {error && (
        <p role="alert" className="text-sm text-[#A63D40] px-4 py-3 rounded-xl bg-[#A63D40]/5 border border-[#A63D40]/15">
          Could not load production bindings: {error}
        </p>
      )}
      {bindings.map((binding) => {
        const providerName = providerNameOf(binding);
        const isOpen = expanded === binding.id;
        return (
        <section key={binding.id} className="rounded-2xl overflow-hidden border border-outline-variant/30 bg-surface-container-low">
          <div className="px-5 py-3">
          <button
            type="button"
            aria-expanded={isOpen}
            onClick={() => setExpanded(isOpen ? null : binding.id)}
            className="w-full flex items-center justify-between gap-3 text-left text-sm font-semibold text-on-surface"
          >
            Production comparison · {providerName}
            <Icon
              name="chevron-down"
              className={`w-4 h-4 text-on-surface-variant flex-shrink-0 transition-transform ${isOpen ? 'rotate-180' : ''}`}
            />
          </button>
          <dl className="mt-2 flex flex-wrap gap-x-5 gap-y-1 text-xs text-on-surface-variant">
            <div className="flex items-baseline gap-1.5">
              <dt>Rule</dt>
              <dd className="font-mono text-on-surface break-all">{binding.vendor_rule_id}</dd>
            </div>
            <div className="flex items-baseline gap-1.5">
              <dt>State</dt>
              <dd className="text-on-surface">{stateLabel(binding, providerName)}</dd>
            </div>
            <div className="flex items-baseline gap-1.5">
              <dt>Last checked</dt>
              <dd className="text-on-surface">
                {binding.last_seen_at ? (
                  <time dateTime={binding.last_seen_at}>{new Date(binding.last_seen_at).toLocaleString()}</time>
                ) : (
                  'Never'
                )}
              </dd>
            </div>
            {links[binding.id] && (
              <div>
                <dt className="sr-only">Link</dt>
                <dd>
                  <a
                    href={links[binding.id]}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 font-medium text-primary hover:underline"
                  >
                    Open in {getProviderMeta('elastic')?.name ?? 'Elastic Security'}
                    <Icon name="external-link" className="w-3 h-3" />
                  </a>
                </dd>
              </div>
            )}
          </dl>
          {/* State reflects the last check, not live production, and importing never deployed
              anything — both are easy to misread from a badge alone. */}
          <p className="mt-1.5 text-[11px] text-on-surface-variant">
            Reflects the last check, not a live reading.
          </p>
          </div>
          {isOpen && (
            <div className="px-5 py-4 border-t border-outline-variant/30">
              <NativeRuleReview
                key={binding.id}
                bindingId={binding.id}
                providerName={providerName}
                onChanged={() => {
                  setReloads((count) => count + 1);
                  onChanged?.();
                }}
              />
            </div>
          )}
        </section>
        );
      })}
    </div>
  );
}
