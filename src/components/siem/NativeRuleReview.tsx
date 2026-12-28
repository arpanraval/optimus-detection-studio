import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { nativeSiemService, type NativePreview, type NativeDrift }
  from '@/services/nativeSiemService';
import { NativeLocalEditor } from './NativeLocalEditor';
import { integrationService } from '@/lib/integrationService';
import { ruleSettingRows } from './ruleSettings';
import { DiffLines, diffQueryLines } from './QueryDiff';

/** Worded generically because the drift label is shown before any provider name is known (it
 *  can be rendered from a preview object alone). Call sites that know the provider append it
 *  separately (see the "{providerName} last checked" caption). */
export const NATIVE_DRIFT_LABELS: Record<NativeDrift, string> = {
  in_sync: 'Matches the connected SIEM',
  local_changed: 'Library changes not sent',
  remote_changed: 'Changed in the connected SIEM',
  conflict: 'Changed in both places',
  missing: 'No longer in the connected SIEM',
  no_baseline: 'Linked, not yet reconciled',
  unknown: 'Comparison unavailable',
};

export function NativeRuleReview({
  bindingId,
  onChanged,
  providerName = 'the connected SIEM',
}: {
  bindingId: string;
  onChanged?: () => void;
  providerName?: string;
}) {
  const [preview, setPreview] = useState<NativePreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // 'accept' / 'reconcile' / 'restore' change the LIBRARY copy only. 'enable', 'disable' and
  // 'delete' change the rule in CrowdStrike, so each gets its own named confirmation rather than
  // sharing one vague "Confirm".
  const [confirm, setConfirm] = useState<
    'accept' | 'reconcile' | 'restore' | 'enable' | 'disable' | 'delete' | null
  >(null);
  const [editing, setEditing] = useState(false);
  const [showBaseline, setShowBaseline] = useState(false);
  const [revisions, setRevisions] = useState<Awaited<ReturnType<typeof nativeSiemService.revisions>>>([]);
  const [revisionId, setRevisionId] = useState('');
  const load = useCallback(async () => {
    setError(null);
    try {
      const result = await nativeSiemService.preview(bindingId);
      setPreview(result);
      setRevisions(await nativeSiemService.revisions(result.binding.detection_id));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load comparison');
    }
  }, [bindingId]);
  useEffect(() => {
    void load();
  }, [load]);
  const apply = async () => {
    if (!preview || !confirm) return;
    setBusy(true);
    setError(null);
    try {
      if (confirm === 'accept') await nativeSiemService.accept(preview);
      else if (confirm === 'reconcile') await nativeSiemService.reconcile(preview);
      else if (confirm === 'restore') await nativeSiemService.restore(preview, revisionId);
      // These reach CrowdStrike, through the same server route and the same safeguards a deploy
      // uses -- one backend write implementation, several ways in.
      else if (confirm === 'enable' || confirm === 'disable') {
        await integrationService.toggleVendorRule(
          preview.binding.integration_id, preview.binding.vendor_rule_id, confirm === 'enable');
      } else {
        await integrationService.deleteVendorRule(
          preview.binding.integration_id, preview.binding.vendor_rule_id);
      }
      setConfirm(null);
      await load();
      onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Operation failed');
      // A failed or uncertain attempt is still recorded, and may have reached the SIEM.
      onChanged?.();
    } finally {
      setBusy(false);
    }
  };
  // The baseline pane is only rendered when a baseline exists; this keeps that guarantee local
  // rather than asserting it with a non-null assertion at five call sites.
  // Matching sides have no differences to compare, so one card stands for both.
  const matched = preview?.drift === 'in_sync';
  const withBaseline = preview?.baseline != null && !matched;
  const queryDiff = useMemo(
    () => (preview ? diffQueryLines(preview.local.query, preview.remote.query) : null),
    [preview],
  );
  const pane = (key: 'baseline' | 'local' | 'remote') =>
    key === 'baseline' ? (preview!.baseline ?? preview!.remote) : preview![key];
  return (
    <div className="space-y-4 py-4">
      {error && (
        <p role="alert" className="text-sm text-error">
          {error}
        </p>
      )}
      {!preview ? (
        <Button variant="text" onClick={load}>
          Load production comparison
        </Button>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-3">
            <strong>{NATIVE_DRIFT_LABELS[preview.drift]}</strong>
            <span className="text-xs text-on-surface-variant">
              {providerName} last checked {new Date(preview.binding.last_seen_at).toLocaleString()}
            </span>
            <Button size="sm" variant="text" onClick={load}>
              Refresh saved comparison
            </Button>
          </div>
          {preview.drift === 'no_baseline' && (
            <div className="p-3 rounded-xl bg-surface-container-high border border-outline-variant">
              <p className="text-sm font-semibold">These two versions have never been reconciled</p>
              <p className="text-sm text-on-surface-variant mt-1">
                This library rule was linked to a {providerName} rule whose query already differed, so there is no
                agreed version to compare against. Until you decide, Optimus cannot tell which side changed.
              </p>
            </div>
          )}
          {/* Nothing to reveal when the two sides were never reconciled: there is no previous
              matching version, and offering the toggle would imply one exists. */}
          {withBaseline && (
            <Button size="sm" variant="text" onClick={() => setShowBaseline(!showBaseline)}>
              {showBaseline ? 'Hide previous matching version' : 'Show previous matching version'}
            </Button>
          )}
          <div className={`grid grid-cols-1 ${matched ? '' : showBaseline && withBaseline ? 'lg:grid-cols-3' : 'lg:grid-cols-2'} gap-3`}>
            {(matched
              ? (['remote'] as const)
              : showBaseline && withBaseline
              ? (['baseline', 'local', 'remote'] as const)
              : (['local', 'remote'] as const)
            ).map((key) => (
              <section key={key} className="min-w-0 p-3 rounded-xl bg-surface-container-high">
                <h4 className="text-sm font-semibold mb-2">
                  {
                    {
                      baseline: 'Previous matching version',
                      local: 'In your library',
                      remote: matched
                        ? `In your library and in ${providerName}`
                        : `In ${providerName} · last fetched`,
                    }[key]
                  }
                </h4>
                <p className="text-sm mb-2">
                  {pane(key).name} · {pane(key).severity} ·{' '}
                  {pane(key).enabled === null ? 'Unknown state' : pane(key).enabled ? 'Enabled' : 'Disabled'}
                </p>
                {key === 'baseline' || matched || !queryDiff ? (
                  <pre className="text-xs whitespace-pre-wrap break-words max-h-72 overflow-auto font-mono">
                    {pane(key).query}
                  </pre>
                ) : (
                  <DiffLines lines={queryDiff[key]} className="max-h-72" />
                )}
                {/* The settings as labelled rows, in the same order on every side: whether the rule
                    runs, and what it runs as, are answered by looking across rather than by
                    reading JSON. */}
                <dl className="mt-3 grid grid-cols-2 gap-x-3 gap-y-1.5 text-xs">
                  {ruleSettingRows(pane(key)).map((row) => (
                    <React.Fragment key={row.label}>
                      <dt className="text-on-surface-variant">{row.label}</dt>
                      <dd className="text-on-surface break-words">{row.value}</dd>
                    </React.Fragment>
                  ))}
                </dl>
                <details className="mt-3 text-xs">
                  <summary>Description and full rule content</summary>
                  <p className="mt-2 whitespace-pre-wrap">{pane(key).description}</p>
                  {/* The whole content object, not just `config`. Normalisation lifts CrowdStrike's
                      `status` out of the configuration into `enabled`, so a dump of `config` alone
                      looked like the complete rule while omitting whether it runs. The query is
                      left out because it is printed above in full. */}
                  <pre className="whitespace-pre-wrap break-words mt-2">
                    {JSON.stringify(
                      Object.fromEntries(Object.entries(pane(key)).filter(([field]) => field !== 'query')),
                      null,
                      2,
                    )}
                  </pre>
                </details>
              </section>
            ))}
          </div>
          <p className="text-sm text-on-surface-variant">
            Library edits stay in Optimus until you send them to {providerName}. Use "Check for SIEM changes" on the SIEM
            rules page to look for newer changes.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="tonal" disabled={busy} onClick={() => setEditing(!editing)}>
              Edit library copy
            </Button>
            <Button
              size="sm"
              variant="tonal"
              disabled={busy || preview.binding.availability !== 'present' || preview.drift === 'in_sync'}
              onClick={() => setConfirm('accept')}
            >
              Replace library copy with {providerName} version
            </Button>
            {preview.drift === 'no_baseline' && (
              <Button
                size="sm"
                variant="tonal"
                disabled={busy || preview.binding.availability !== 'present'}
                onClick={() => setConfirm('reconcile')}
              >
                Keep library version and mark reconciled
              </Button>
            )}
          </div>
          {!matched && (
            <p className="text-sm text-on-surface-variant">
              To send these changes to {providerName}, use Deploy on the rule.
            </p>
          )}

          {/* What can be done to the rule IN THE CONNECTED SIEM. An imported rule has no deployment
              history to act on, so without these there was no route to any of them. The reasons
              come from the server's own predicate, so nothing is offered that it would refuse. */}
          <section className="space-y-2">
            <h4 className="text-sm font-semibold">In {providerName}</h4>
            <div className="flex flex-wrap gap-2">
              {(preview.remote.enabled ? ['disable'] : ['enable']).map((operation) => (
                <Button
                  key={operation}
                  size="sm"
                  variant="tonal"
                  disabled={busy || !!preview.capabilities[operation as 'enable' | 'disable']}
                  onClick={() => setConfirm(operation as 'enable' | 'disable')}
                >
                  {operation === 'enable' ? `Enable rule in ${providerName}` : `Disable rule in ${providerName}`}
                </Button>
              ))}
              <Button
                size="sm"
                variant="tonal"
                disabled={busy || !!preview.capabilities.delete}
                onClick={() => setConfirm('delete')}
              >
                Delete rule from {providerName}
              </Button>
            </div>
            {[
              preview.capabilities[preview.remote.enabled ? 'disable' : 'enable'],
              preview.capabilities.delete,
            ].filter((reason, index, all) => reason && all.indexOf(reason) === index)
              .map((reason) => (
                <p key={reason} className="text-xs text-on-surface-variant">{reason}</p>
              ))}
          </section>
          {editing && (
            <NativeLocalEditor
              key={preview.localVersion}
              preview={preview}
              onCancel={() => setEditing(false)}
              onSaved={() => {
                setEditing(false);
                void load();
                onChanged?.();
              }}
            />
          )}
          {!!revisions.length && (
            <details className="text-sm">
              <summary>Library version history ({revisions.length})</summary>
              <ul className="mt-2 space-y-2">
                {revisions.map((revision) => (
                  <li key={revision.id} className="flex gap-3 items-center">
                    <span>
                      Version {revision.content.version} · {new Date(revision.created_at).toLocaleString()}
                    </span>
                    <Button
                      size="sm"
                      variant="text"
                      disabled={busy}
                      onClick={() => {
                        setRevisionId(revision.id);
                        setConfirm('restore');
                      }}
                    >
                      Restore library version
                    </Button>
                  </li>
                ))}
              </ul>
            </details>
          )}
          {confirm && (
            <div
              role="alertdialog"
              aria-label="Confirm production rule change"
              className="rounded-xl border border-outline-variant p-4 space-y-3"
            >
              <p className="text-sm">
                {confirm === 'enable' || confirm === 'disable'
                  ? `${confirm === 'enable' ? 'Enable' : 'Disable'} rule ${preview.binding.vendor_rule_id} in ${providerName}? Your saved query and settings are not changed.`
                  : confirm === 'delete'
                  ? `Delete rule ${preview.binding.vendor_rule_id} from ${providerName}? The rule stops running in production. The library copy stays in Optimus — this is not Delete from library.`
                  : confirm === 'restore'
                  ? 'Restore this historical query and configuration into a new local revision? Production will not change.'
                  : confirm === 'accept'
                    ? 'Replace the saved library query and supported configuration with the observed production version?'
                    : `Keep the library version as it is and record the current ${providerName} version as the one it diverged from? Neither the library rule nor production changes.`}
              </p>
              <p className="text-xs text-on-surface-variant">
                {confirm === 'enable' || confirm === 'disable' || confirm === 'delete'
                  ? `Optimus reads the rule in ${providerName} first and refuses if it changed since this comparison.`
                  : confirm === 'reconcile'
                  ? 'Future comparisons will show your library edits as unsent changes rather than an unresolved link.'
                  : 'The previous local revision is retained in history.'}
              </p>
              <Button size="sm" color={confirm === 'delete' ? 'error' : 'primary'} disabled={busy} onClick={apply}>
                {busy ? 'Applying…' : confirm === 'delete' ? 'Delete rule' : 'Confirm'}
              </Button>
              <Button size="sm" variant="text" disabled={busy} onClick={() => setConfirm(null)}>
                Cancel
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
