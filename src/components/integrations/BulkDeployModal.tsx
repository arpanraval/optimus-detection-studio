/**
 * BulkDeployModal — 5-step wizard for deploying multiple detections to a SIEM.
 * Steps: Select Integration -> Validate Compatibility -> Configure -> Deploy Progress -> Results
 */

import React, { useState, useEffect, useCallback, useRef, useSyncExternalStore } from 'react';
import { Icon } from '../Icon';
import { IntegrationLogo } from './IntegrationLogo';
import { getProviderMeta } from '../../lib/providerMeta';
import { supabase } from '../../lib/supabaseClient';
import {
  bulkDeploy,
  getDeploymentRecord,
  isTrackedOn,
  subscribeDeployments,
  BulkDeployResult,
} from '../../services/bulkDeployService';
import { ProviderRuleConfigForm } from './ProviderRuleConfigForm';
import { createsEnabledRules, getDefaultRuleConfig } from '../../lib/providerRuleConfigDefaults';
import { hydrateDetections } from '../../lib/detectionHydration';
import type { Detection, Integration } from '../../types';
import { PROVIDER_QUERY_LANGUAGES } from '../../types';
import { packSkipReason, selectPackQuery, type PackDetection } from '../../../supabase/functions/_shared/pack-deploy-policy';
import { assessDefenderQuery, continuousProblems } from '../../../supabase/functions/_shared/defender-readiness';

// =============================================================================
// Types
// =============================================================================

export interface BulkDeployModalProps {
  detections: Detection[];
  onClose: () => void;
  onComplete?: (result: BulkDeployResult) => void;
}

type Step = 'select' | 'validate' | 'configure' | 'progress' | 'results';

interface SkippedDetection {
  id: string;
  name: string;
  reason: string;
}

const STEP_LABELS: { id: Step; label: string }[] = [
  { id: 'select', label: 'Select' },
  { id: 'validate', label: 'Validate' },
  { id: 'configure', label: 'Configure' },
  { id: 'progress', label: 'Deploy' },
  { id: 'results', label: 'Results' },
];

// =============================================================================
// Step Indicator (matches DeployDetectionModal pattern)
// =============================================================================

function StepIndicator({ current }: { current: Step }) {
  const currentIdx = STEP_LABELS.findIndex(s => s.id === current);

  return (
    <div className="flex items-center justify-center gap-1.5 mb-4">
      {STEP_LABELS.map((s, i) => {
        const isActive = s.id === current;
        const isPast = i < currentIdx;
        return (
          <React.Fragment key={s.id}>
            <div className="flex items-center gap-1">
              <div className={`w-1.5 h-1.5 rounded-full transition-colors ${
                isActive ? 'bg-on-surface' : isPast ? 'bg-on-surface-variant/40' : 'bg-outline-variant/30'
              }`} />
              <span className={`text-[10px] transition-colors ${
                isActive ? 'text-on-surface font-medium' : isPast ? 'text-on-surface-variant/60' : 'text-on-surface-variant/30'
              }`}>
                {s.label}
              </span>
            </div>
            {i < STEP_LABELS.length - 1 && (
              <div className={`w-4 h-px ${isPast ? 'bg-on-surface-variant/30' : 'bg-outline-variant/20'}`} />
            )}
          </React.Fragment>
        );
      })}
    </div>
  );
}

// =============================================================================
// Helpers
// =============================================================================

/** Providers whose settings form, in pack mode, has a severity choice. */
const PROVIDERS_WITH_SEVERITY_SETTING = ['sentinel', 'defender_xdr', 'crowdstrike'];

const WARNING_CLASS = 'flex items-start gap-2 rounded-xl border border-ext-amber/30 bg-ext-amber-container/30 '
  + 'px-3.5 py-2.5';

function splitByEligibility(
  detections: Detection[],
  integration: Integration,
  deployedIds: Set<string> | undefined,
): { compatible: Detection[]; skipped: SkippedDetection[] } {
  const compatible: Detection[] = [];
  const skipped: SkippedDetection[] = [];

  for (const d of detections) {
    const reason = deployedIds?.has(d.id)
      ? 'Already deployed in this session'
      : packSkipReason(d as PackDetection, integration.provider, isTrackedOn(d, integration.id));
    if (reason) skipped.push({ id: d.id, name: d.name || d.id, reason });
    else compatible.push(d);
  }

  return { compatible, skipped };
}

const BEING_DEPLOYED = 'Being deployed now';
const WAS_BEING_DEPLOYED = 'Was being deployed when you reviewed the list';

const runningIds = (integrationId: string) =>
  new Set(getDeploymentRecord(integrationId).running.flatMap(run => run.detectionIds));

/** A kept reason must stay true: the run it referred to may have ended since. */
function refreshReasons(skipped: SkippedDetection[], integrationId: string): SkippedDetection[] {
  const running = runningIds(integrationId);
  return skipped.map(entry => entry.reason === BEING_DEPLOYED && !running.has(entry.id)
    ? { ...entry, reason: WAS_BEING_DEPLOYED }
    : entry);
}

/** Holds back the rules that a running deployment to this integration already includes. */
function splitByRunning(
  detections: Detection[],
  integrationId: string,
): { ready: Detection[]; held: SkippedDetection[] } {
  const running = runningIds(integrationId);
  return {
    ready: detections.filter(d => !running.has(d.id)),
    held: detections.filter(d => running.has(d.id))
      .map(d => ({ id: d.id, name: d.name || d.id, reason: BEING_DEPLOYED })),
  };
}

/** Defender accepts a rule at once but lists it only after its own next sweep. */
const pendingNote = (count: number) =>
  `${count} accepted by Defender, but may take about an hour to appear in the portal`;

/** The rules whose Defender query meets a condition. */
const defenderRulesWhere = (detections: Detection[], test: (query: string) => boolean) => detections.filter(d => {
  const query = selectPackQuery(d as PackDetection, 'defender_xdr')?.query;
  return !!query && test(query);
});

// =============================================================================
// Component
// =============================================================================

export const BulkDeployModal: React.FC<BulkDeployModalProps> = ({
  detections,
  onClose,
  onComplete,
}) => {
  // Step state
  const [step, setStep] = useState<Step>('select');

  // Detections arrive from the library list, which fetches a lightweight column set without
  // detectionQuery/queries. Validation and deploy both read those, so hydrate the selection
  // once when the modal opens rather than judging every rule to be query-less.
  const [rows, setRows] = useState<Detection[]>(detections);
  const [isHydrating, setIsHydrating] = useState(true);

  // Step 1: Select integration
  const [integrations, setIntegrations] = useState<Integration[]>([]);
  const [loadingIntegrations, setLoadingIntegrations] = useState(true);
  const [selectedIntegration, setSelectedIntegration] = useState<Integration | null>(null);

  // Step 2: Validate
  const [compatible, setCompatible] = useState<Detection[]>([]);
  const [skipped, setSkipped] = useState<SkippedDetection[]>([]);

  // Step 3: Configure
  // The rules that were ready on leaving Validate, so the list cannot grow after it was reviewed.
  const [chosen, setChosen] = useState<Detection[]>([]);
  const [ruleConfig, setRuleConfig] = useState<Record<string, unknown>>({});

  // Step 4: Progress
  const [progressCompleted, setProgressCompleted] = useState(0);
  const [progressTotal, setProgressTotal] = useState(0);
  const [progressCurrent, setProgressCurrent] = useState('');
  const deployingRef = useRef(false);

  // Step 5: Results
  const [result, setResult] = useState<BulkDeployResult | null>(null);
  // Successes from before a retry, so each later result still accounts for every selected rule.
  const [earlierSucceeded, setEarlierSucceeded] = useState<BulkDeployResult['succeeded']>([]);
  // What this dialog has deployed, per integration: deploying again would create duplicate rules.
  const deployedRef = useRef(new Map<string, Set<string>>());
  // Deployments to the chosen SIEM from any dialog, including one that has since been closed.
  const record = useSyncExternalStore(
    subscribeDeployments,
    () => getDeploymentRecord(selectedIntegration?.id ?? ''),
  );

  // ---------------------------------------------------------------------------
  // Hydrate the selected detections with their query content
  // ---------------------------------------------------------------------------
  useEffect(() => {
    let cancelled = false;
    setIsHydrating(true);
    (async () => {
      const hydrated = await hydrateDetections(detections);
      if (cancelled) return;
      setRows(hydrated);
      setIsHydrating(false);
    })();
    return () => { cancelled = true; };
  }, [detections]);

  // ---------------------------------------------------------------------------
  // Load connected integrations
  // ---------------------------------------------------------------------------
  useEffect(() => {
    (async () => {
      setLoadingIntegrations(true);
      try {
        const { data, error } = await supabase
          .from('integrations')
          .select('*')
          .eq('status', 'connected')
          .order('name');

        if (error) throw error;
        setIntegrations((data || []) as Integration[]);
      } catch {
        setIntegrations([]);
      } finally {
        setLoadingIntegrations(false);
      }
    })();
  }, []);

  // ---------------------------------------------------------------------------
  // Step transitions
  // ---------------------------------------------------------------------------
  const handleSelectIntegration = useCallback((integration: Integration) => {
    setSelectedIntegration(integration);
    const split = splitByEligibility(rows, integration, deployedRef.current.get(integration.id));
    setEarlierSucceeded([]);
    setCompatible(split.compatible);
    setSkipped(split.skipped);
    // Settings start over with each target, so none carry from one SIEM to another. Severity and
    // MITRE values are left out: each detection supplies its own.
    const defaults = getDefaultRuleConfig(integration.provider);
    delete defaults.severity;
    delete defaults.tactics;
    delete defaults.techniques;
    if (integration.provider === 'defender_xdr') delete defaults.category;
    setRuleConfig(defaults);
    setStep('validate');
  }, [rows]);

  const handleStartDeploy = useCallback(async () => {
    if (!selectedIntegration || chosen.length === 0 || deployingRef.current) return;
    // Another deployment may have started since Validate.
    const { ready: batch } = splitByRunning(chosen, selectedIntegration.id);
    if (batch.length === 0) {
      setStep('validate');
      return;
    }
    const allSkipped = refreshReasons([
      ...skipped,
      ...compatible.filter(d => !batch.includes(d))
        .map(d => ({ id: d.id, name: d.name || d.id, reason: BEING_DEPLOYED })),
    ], selectedIntegration.id);
    setCompatible(batch);
    setSkipped(allSkipped);
    deployingRef.current = true;
    setStep('progress');
    setProgressTotal(batch.length);
    setProgressCompleted(0);

    const deployResult = await bulkDeploy(
      batch,
      selectedIntegration.id,
      (completed, total, current) => {
        setProgressCompleted(completed);
        setProgressTotal(total);
        setProgressCurrent(current);
      },
      selectedIntegration.provider,
      ruleConfig,
    );

    const deployedIds = deployedRef.current.get(selectedIntegration.id) ?? new Set<string>();
    deployResult.succeeded.forEach(s => deployedIds.add(s.id));
    deployedRef.current.set(selectedIntegration.id, deployedIds);

    setResult({ succeeded: [...earlierSucceeded, ...deployResult.succeeded], failed: deployResult.failed });
    setStep('results');
    deployingRef.current = false;

    const newlyPending = deployResult.succeeded.filter(s => s.pending).length;

    // Create notification
    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (user) {
        const { error: notifError } = await supabase.from('user_notifications').insert({
          user_id: user.id,
          type: 'deploy',
          title: `Deployed ${deployResult.succeeded.length}/${batch.length} to ${selectedIntegration.name}`,
          message: [
            deployResult.failed.length > 0 && `${deployResult.failed.length} failed`,
            allSkipped.length > 0 && `${allSkipped.length} skipped`,
            newlyPending > 0 && pendingNote(newlyPending),
          ].filter(Boolean).join(', ') || 'All succeeded',
          category: 'deploy',
          source_user_id: user.id,
        });
        if (notifError) throw notifError;
      }
    } catch {
      // Non-critical — swallow notification errors
    }
  }, [selectedIntegration, chosen, compatible, skipped, ruleConfig, earlierSucceeded]);

  const handleRetryFailed = useCallback(() => {
    if (!result || !selectedIntegration) return;
    const failedIds = new Set(result.failed.map(f => f.id));
    const failedDetections = rows.filter(d => failedIds.has(d.id));
    setCompatible(failedDetections);
    setEarlierSucceeded(result.succeeded);
    setResult(null);
    setStep('validate');
  }, [result, selectedIntegration, rows]);

  // ---------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------
  const providerMeta = selectedIntegration ? getProviderMeta(selectedIntegration.provider) : null;
  const deployed = result?.succeeded.length ?? 0;
  const failed = result?.failed.length ?? 0;
  const pending = result?.succeeded.filter(s => s.pending).length ?? 0;
  // Validate follows the running deployments: a rule becomes available again when its run ends.
  const { ready, held } = splitByRunning(compatible, selectedIntegration?.id ?? '');
  const listedSkipped = [...refreshReasons(skipped, selectedIntegration?.id ?? ''), ...held];
  const runningCompleted = record.running.reduce((sum, run) => sum + run.completed, 0);
  const runningTotal = record.running.reduce((sum, run) => sum + run.total, 0);
  const deployedBefore = ready.filter(d => record.deployed.has(d.id)).length;
  const isDefender = selectedIntegration?.provider === 'defender_xdr';
  const notReady = React.useMemo(
    () => isDefender
      ? defenderRulesWhere(compatible, query => assessDefenderQuery(query).readiness === 'not_ready') : [],
    [isDefender, compatible],
  ).filter(d => ready.includes(d));
  const notContinuous = isDefender && step === 'configure' && String(ruleConfig.frequency) === '0'
    ? defenderRulesWhere(chosen, query => continuousProblems(query).length > 0) : [];
  const cleanRun = deployed > 0 && failed === 0 && skipped.length === 0;
  const headline = [
    `${deployed} deployed`,
    skipped.length > 0 && `${skipped.length} skipped`,
    failed > 0 && `${failed} failed`,
  ].filter(Boolean).join(', ');

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm">
      <div
        className="bg-surface-container rounded-2xl shadow-2xl w-[520px] max-h-[85vh] flex flex-col overflow-hidden"
        onClick={e => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-6 pt-5 pb-2">
          <div>
            <h2 className="text-lg font-semibold text-on-surface">
              Bulk Deploy
            </h2>
            <p className="text-xs text-on-surface-variant mt-0.5">
              {detections.length} detection{detections.length !== 1 ? 's' : ''} selected
            </p>
          </div>
          <button
            onClick={onClose}
            className="w-8 h-8 rounded-lg flex items-center justify-center text-on-surface-variant hover:bg-surface-container-highest hover:text-on-surface transition-colors"
          >
            <Icon name="x" className="w-4 h-4" />
          </button>
        </div>

        <StepIndicator current={step} />

        {/* Body */}
        <div className="flex-1 overflow-y-auto px-6 pb-6">
          {/* ================================================================ */}
          {/* STEP 1: Select Integration                                       */}
          {/* ================================================================ */}
          {step === 'select' && (
            <div className="space-y-2">
              <p className="text-sm text-on-surface-variant mb-3">
                Choose the target SIEM / integration:
              </p>

              {(loadingIntegrations || isHydrating) && (
                <div className="flex items-center justify-center py-12">
                  <Icon name="spinner" className="w-5 h-5 animate-spin text-on-surface-variant" />
                </div>
              )}

              {!loadingIntegrations && !isHydrating && integrations.length === 0 && (
                <div className="text-center py-12">
                  <Icon name="unlink" className="w-8 h-8 text-on-surface-variant/40 mx-auto mb-2" />
                  <p className="text-sm text-on-surface-variant">No connected integrations found.</p>
                  <p className="text-xs text-on-surface-variant/60 mt-1">Connect a SIEM first in Settings.</p>
                </div>
              )}

              {/* Held back until hydration finishes: picking a target before the rules carry
                  their queries would validate every one of them as incompatible. */}
              {!loadingIntegrations && !isHydrating && integrations.map(integration => {
                const meta = getProviderMeta(integration.provider);
                return (
                  <button
                    key={integration.id}
                    onClick={() => handleSelectIntegration(integration)}
                    className="w-full flex items-center gap-3 p-3 rounded-xl border border-outline-variant/20 hover:border-outline-variant/50 hover:bg-surface-container-highest/50 transition-all text-left"
                  >
                    {meta && <IntegrationLogo provider={meta} size="md" />}
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-medium text-on-surface truncate">
                        {integration.name}
                      </p>
                      <p className="text-xs text-on-surface-variant">
                        {meta?.name || integration.provider}
                      </p>
                    </div>
                    <Icon name="chevron-right" className="w-4 h-4 text-on-surface-variant/40" />
                  </button>
                );
              })}
            </div>
          )}

          {/* ================================================================ */}
          {/* STEP 2: Validate Compatibility                                   */}
          {/* ================================================================ */}
          {step === 'validate' && selectedIntegration && (
            <div className="space-y-4">
              {/* Target */}
              <div className="flex items-center gap-2 p-3 rounded-xl bg-surface-container-highest/50 border border-outline-variant/20">
                {providerMeta && <IntegrationLogo provider={providerMeta} size="sm" />}
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-medium text-on-surface truncate">{selectedIntegration.name}</p>
                  <p className="text-xs text-on-surface-variant">
                    Accepts: {(PROVIDER_QUERY_LANGUAGES[selectedIntegration.provider] || []).join(', ') || 'Any'}
                  </p>
                </div>
                <button
                  onClick={() => setStep('select')}
                  className="text-xs text-on-surface-variant hover:text-on-surface transition-colors"
                >
                  Change
                </button>
              </div>

              {record.running.length > 0 && (
                <div role="status" className={WARNING_CLASS}>
                  <Icon name="alert-triangle" className="h-4 w-4 text-ext-amber mt-0.5 flex-shrink-0" />
                  <p className="text-xs text-on-surface-variant">
                    {`A deployment to ${selectedIntegration.name} is still running `
                      + `(${runningCompleted} of ${runningTotal} done).`}
                  </p>
                </div>
              )}

              {deployedBefore > 0 && (
                <div className={WARNING_CLASS}>
                  <Icon name="alert-triangle" className="h-4 w-4 text-ext-amber mt-0.5 flex-shrink-0" />
                  <p className="text-xs text-on-surface-variant">
                    {`${deployedBefore} of these rules ${deployedBefore === 1 ? 'was' : 'were'} already deployed to `
                      + `${selectedIntegration.name} since you opened this page. `
                      + `Deploying ${deployedBefore === 1 ? 'it' : 'them'} again can create duplicates.`}
                  </p>
                </div>
              )}

              {/* Compatible */}
              <div className="flex items-center gap-2">
                <div className="w-6 h-6 rounded-md bg-primary/10 flex items-center justify-center">
                  <Icon name="check" className="w-3.5 h-3.5 text-primary" />
                </div>
                <span className="text-sm text-on-surface">
                  <strong>{ready.length}</strong> compatible detection{ready.length !== 1 ? 's' : ''}
                </span>
              </div>

              {notReady.length > 0 && (
                <div className={WARNING_CLASS}>
                  <Icon name="alert-triangle" className="h-4 w-4 text-ext-amber mt-0.5 flex-shrink-0" />
                  <div className="min-w-0 text-xs text-on-surface-variant">
                    <p className="font-medium text-on-surface">
                      {`${notReady.length} not ready as ${notReady.length === 1 ? 'a Defender detection' : 'Defender detections'}`}
                    </p>
                    <p>
                      Defender is likely to reject {notReady.length === 1 ? 'it' : 'them'}: the query returns no device,
                      user or mailbox column.
                    </p>
                    <ul className="mt-1 max-h-24 overflow-y-auto">
                      {notReady.map(d => <li key={d.id} className="truncate">{d.name || d.id}</li>)}
                    </ul>
                  </div>
                </div>
              )}

              {/* Skipped */}
              {listedSkipped.length > 0 && (
                <div>
                  <div className="flex items-center gap-2 mb-2">
                    <div className="w-6 h-6 rounded-md bg-error/10 flex items-center justify-center">
                      <Icon name="x" className="w-3.5 h-3.5 text-error" />
                    </div>
                    <span className="text-sm text-on-surface">
                      <strong>{listedSkipped.length}</strong> will be skipped
                    </span>
                  </div>
                  <div className="ml-8 max-h-32 overflow-y-auto space-y-1">
                    {listedSkipped.map(d => (
                      <p key={d.id} className="text-xs text-on-surface-variant">
                        {d.name} — {d.reason}
                      </p>
                    ))}
                  </div>
                </div>
              )}

              {held.length > 0 && ready.length === 0 && (
                <div className="p-4 rounded-xl bg-surface-container-highest/50 border border-outline-variant/20 text-center">
                  <p className="text-sm text-on-surface-variant">
                    These detections are being deployed now. You can continue when that deployment ends.
                  </p>
                </div>
              )}

              {compatible.length === 0 && (
                <div className="p-4 rounded-xl bg-error/5 border border-error/20 text-center">
                  <p className="text-sm text-error">
                    None of these detections can be deployed to this integration.
                  </p>
                </div>
              )}

              {/* Actions */}
              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  onClick={() => setStep('select')}
                  className="h-10 px-4 text-sm font-medium rounded-xl text-on-surface-variant hover:bg-surface-container-highest transition-all"
                >
                  Back
                </button>
                <button
                  onClick={() => {
                    setChosen(ready);
                    setStep('configure');
                  }}
                  disabled={ready.length === 0}
                  className="h-10 px-5 text-sm font-medium rounded-xl bg-primary text-on-primary hover:bg-primary/90 transition-all disabled:opacity-50 disabled:cursor-not-allowed inline-flex items-center gap-2"
                >
                  Next: Configure
                  <Icon name="arrow-right" className="w-4 h-4" />
                </button>
              </div>
            </div>
          )}

          {/* ================================================================ */}
          {/* STEP 3: Configure                                                */}
          {/* ================================================================ */}
          {step === 'configure' && selectedIntegration && (
            <div className="space-y-4">
              <p className="text-xs text-on-surface-variant">
                Each rule keeps its own name and query.
                {PROVIDERS_WITH_SEVERITY_SETTING.includes(selectedIntegration.provider) &&
                  ' Severity comes from each detection unless you choose one here.'}
              </p>
              <ProviderRuleConfigForm
                packMode
                provider={selectedIntegration.provider}
                ruleConfig={ruleConfig}
                onChange={setRuleConfig}
              />
              {notContinuous.length > 0 && (
                <div role="alert" className={WARNING_CLASS}>
                  <Icon name="alert-triangle" className="h-4 w-4 text-ext-amber mt-0.5 flex-shrink-0" />
                  <div className="min-w-0 text-xs text-on-surface-variant">
                    <p className="font-medium text-on-surface">
                      {`${notContinuous.length} cannot run as Continuous (NRT)`}
                    </p>
                    <p>Choose another frequency, or deploy these on their own.</p>
                    <ul className="mt-1 max-h-24 overflow-y-auto">
                      {notContinuous.map(d => <li key={d.id} className="truncate">{d.name || d.id}</li>)}
                    </ul>
                  </div>
                </div>
              )}
              <p className="text-sm font-semibold text-on-surface" role="status">
                {createsEnabledRules(selectedIntegration.provider, ruleConfig)
                  ? 'Rules will be created enabled and start running.'
                  : 'Rules will be created disabled.'}
              </p>

              {/* Actions */}
              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  onClick={() => setStep('validate')}
                  className="h-10 px-4 text-sm font-medium rounded-xl text-on-surface-variant hover:bg-surface-container-highest transition-all"
                >
                  Back
                </button>
                <button
                  onClick={handleStartDeploy}
                  disabled={chosen.length === 0}
                  className="h-10 px-5 text-sm font-medium rounded-xl bg-primary text-on-primary hover:bg-primary/90 transition-all disabled:opacity-50 disabled:cursor-not-allowed inline-flex items-center gap-2"
                >
                  <Icon name="upload" className="w-4 h-4" />
                  Deploy {chosen.length} Detection{chosen.length !== 1 ? 's' : ''}
                </button>
              </div>
            </div>
          )}

          {/* ================================================================ */}
          {/* STEP 4: Deploy Progress                                          */}
          {/* ================================================================ */}
          {step === 'progress' && (
            <div className="py-8 space-y-6">
              <div className="text-center">
                <Icon name="spinner" className="w-8 h-8 animate-spin text-primary mx-auto mb-3" />
                <p className="text-sm font-medium text-on-surface">
                  Deploying to {selectedIntegration?.name}...
                </p>
                <p className="text-xs text-on-surface-variant mt-1">
                  {progressCompleted} / {progressTotal}
                </p>
              </div>

              {/* Progress bar */}
              <div className="w-full bg-surface-container-highest rounded-full h-2 overflow-hidden">
                <div
                  className="h-full bg-primary rounded-full transition-all duration-300"
                  style={{ width: `${progressTotal > 0 ? (progressCompleted / progressTotal) * 100 : 0}%` }}
                />
              </div>

              {/* Current detection */}
              {progressCurrent && progressCurrent !== 'Complete' && (
                <p className="text-xs text-on-surface-variant text-center truncate px-4">
                  {progressCurrent}
                </p>
              )}
            </div>
          )}

          {/* ================================================================ */}
          {/* STEP 5: Results                                                  */}
          {/* ================================================================ */}
          {step === 'results' && result && (
            <div className="space-y-4">
              {/* Summary: the success style only when every selected rule was deployed */}
              <div
                data-testid={cleanRun ? 'bulk-deploy-success' : undefined}
                className={`flex items-center gap-2 p-3 rounded-xl border ${cleanRun
                  ? 'bg-primary/5 border-primary/20'
                  : 'bg-surface-container-highest/50 border-outline-variant/20'}`}
              >
                <Icon
                  name={cleanRun ? 'check-circle' : 'alert-triangle'}
                  className={`w-5 h-5 ${cleanRun ? 'text-primary' : 'text-on-surface-variant'}`}
                />
                <p className="text-sm font-medium text-on-surface">{headline}</p>
              </div>

              {pending > 0 && <p className="text-xs text-on-surface-variant">{pendingNote(pending)}.</p>}

              {/* Skipped list */}
              {skipped.length > 0 && (
                <div>
                  <p className="text-sm font-medium text-on-surface mb-2">Skipped:</p>
                  <div className="max-h-48 overflow-y-auto space-y-1.5">
                    {skipped.map(d => (
                      <div
                        key={d.id}
                        className="p-2.5 rounded-lg bg-surface-container-highest/50 border border-outline-variant/20"
                      >
                        <p className="text-sm text-on-surface font-medium truncate">{d.name}</p>
                        <p className="text-xs text-on-surface-variant mt-0.5">{d.reason}</p>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Failed list */}
              {result.failed.length > 0 && (
                <div>
                  <p className="text-sm font-medium text-on-surface mb-2">Failed deployments:</p>
                  <div className="max-h-48 overflow-y-auto space-y-1.5">
                    {result.failed.map(f => (
                      <div key={f.id} className="p-2.5 rounded-lg bg-error/5 border border-error/15">
                        <p className="text-sm text-on-surface font-medium truncate">{f.name}</p>
                        <p className="text-xs text-error mt-0.5 line-clamp-2">{f.error}</p>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Actions */}
              <div className="flex items-center justify-end gap-2 pt-2">
                {result.failed.length > 0 && (
                  <button
                    onClick={handleRetryFailed}
                    className="h-10 px-4 text-sm font-medium rounded-xl text-on-surface-variant hover:bg-surface-container-highest transition-all inline-flex items-center gap-2"
                  >
                    <Icon name="rotate-ccw" className="w-4 h-4" />
                    Retry Failed ({result.failed.length})
                  </button>
                )}
                <button
                  onClick={() => {
                    onComplete?.(result);
                    onClose();
                  }}
                  className="h-10 px-5 text-sm font-medium rounded-xl bg-primary text-on-primary hover:bg-primary/90 transition-all"
                >
                  Done
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
