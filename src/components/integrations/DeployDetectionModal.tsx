import React, { useState, useEffect } from 'react';
import { Link } from 'react-router-dom';
import { ROUTES } from '../../router/routes';
import { queryLanguageLabel } from '../../lib/queryLanguageLabel';
import { Icon } from '../Icon';
import { Modal } from '../ui/Modal';
import { Button } from '../ui/Button';
import { EmptyState } from '../ui/EmptyState';
import { IntegrationLogo } from './IntegrationLogo';
import { getProviderMeta } from '../../lib/providerMeta';
import { getThreatLevelConfig } from '../../lib/ui/badges';
import type {
  Detection,
  Integration,
  DeploymentRecord,
  IntegrationProvider,
  DeployValidation,
  SplunkSecurityDomain,
} from '../../types';
import { Status, DEPLOYABLE_STATUSES, PROVIDER_QUERY_LANGUAGES } from '../../types';
import { integrationService, DeployError } from '../../lib/integrationService';
import { logAuditEvent } from '../../lib/audit';
import type { AutoRetryKind } from '../../lib/integrationService';
import { hasPermission } from '../../types';
import { getDefaultRuleConfig } from '../../lib/providerRuleConfigDefaults';
import { QueryDiff } from '@/components/siem/QueryDiff';
import { RuleFieldChanges } from '@/components/siem/RuleFieldChanges';
import { BoundRuleConfig, boundConfigFrom, applyBoundConfig, boundConfigChanged }
  from '@/components/siem/BoundRuleConfig';
import type { BoundConfigDraft } from '@/components/siem/BoundRuleConfig';
import { NATIVE_DRIFT_LABELS, NativeRuleReview } from '@/components/siem/NativeRuleReview';
import { ProviderRuleConfigForm } from './ProviderRuleConfigForm';
import { SiemPreflightPanel } from './SiemPreflightPanel';
import { DefenderReadinessCard } from './DefenderReadinessCard';
import { continuousProblems, checksFromWarnings, readinessOf } from '../../../supabase/functions/_shared/defender-readiness';
import type { PreflightResult } from '../../types';
import { elasticRiskScore, elasticSeverity } from '../../../supabase/functions/_shared/siem-elastic-writes';
import { nativeSiemService } from '../../services/nativeSiemService';
import type { NativePreview } from '../../services/nativeSiemService';
import { isProductionChangedError, waitForRefresh } from '../../lib/productionChanged';

function getQueryLanguageForProvider(provider: IntegrationProvider): string {
  switch (provider) {
    case 'splunk': return 'SPL';
    case 'sentinel': return 'KQL';
    case 'defender_xdr': return 'KQL';
    case 'elastic': return 'Lucene';
    case 'crowdstrike': return 'CQL';
    default: return '';
  }
}

function supportsPreflight(provider: IntegrationProvider | undefined): boolean {
  return provider === 'defender_xdr' || provider === 'crowdstrike' || provider === 'sentinel' || provider === 'elastic';
}

// Auto-suggest security domain from log sources
function suggestSecurityDomain(detection: Detection): SplunkSecurityDomain {
  const sources = [
    ...(detection.logSources || []),
    detection.logSource || '',
  ].map(s => s.toLowerCase());

  if (sources.some(s => s.includes('network') || s.includes('firewall') || s.includes('dns') || s.includes('proxy') || s.includes('ids') || s.includes('nids'))) return 'network';
  if (sources.some(s => s.includes('auth') || s.includes('ldap') || s.includes('active directory') || s.includes('login'))) return 'access';
  if (sources.some(s => s.includes('threat') || s.includes('intel'))) return 'threat';
  if (sources.some(s => s.includes('audit'))) return 'audit';
  return 'endpoint';
}

// Map severity to Splunk risk score
function severityToRiskScore(severity?: string): number {
  switch (severity?.toLowerCase()) {
    case 'critical': return 90;
    case 'high': return 70;
    case 'medium': return 50;
    case 'low': return 25;
    case 'informational': return 10;
    default: return 50;
  }
}

/** Severity → the app-standard threat-level text colour (reused from the badge system). */
function severityTextColor(severity?: string): string {
  if (!severity) return 'text-on-surface';
  const key = severity.charAt(0).toUpperCase() + severity.slice(1).toLowerCase();
  return getThreatLevelConfig(key).text;
}

/** Quality score → colour band, reusing the threat-level palette so the card stays consistent. */
function qualityScoreColor(score: number): string {
  if (score >= 80) return 'text-[#4D7C6F]';                       // good
  if (score >= 60) return 'text-yellow-600 dark:text-yellow-400'; // acceptable
  return 'text-[#A63D40]';                                        // poor
}

// =============================================================================
// Client-side validation
// =============================================================================

function validateDetectionForDeploy(
  detection: Detection,
  provider: IntegrationProvider
): DeployValidation {
  const errors: DeployValidation['errors'] = [];
  const warnings: DeployValidation['warnings'] = [];

  // Status check
  if (!DEPLOYABLE_STATUSES.includes(detection.status as Status)) {
    errors.push({
      code: 'DETECTION_NOT_DEPLOYABLE_STATUS',
      message: `Detection must be in Production, Testing, or Review status (current: ${detection.status})`,
    });
  }

  // Query check
  const hasQuery = detection.detectionQuery && detection.detectionQuery.trim() !== '';
  const hasQueries = Array.isArray(detection.queries) && detection.queries.length > 0;
  if (!hasQuery && !hasQueries) {
    errors.push({ code: 'DETECTION_NO_QUERY', message: 'Detection has no query to deploy' });
  }

  // Query language match
  const acceptedLangs = PROVIDER_QUERY_LANGUAGES[provider] || [];
  if (acceptedLangs.length > 0 && (hasQuery || hasQueries)) {
    let hasMatch = false;
    if (hasQueries) {
      hasMatch = detection.queries.some(
        q => q.language && acceptedLangs.some(l => l.toUpperCase() === q.language.toUpperCase())
      );
    }
    if (!hasMatch && detection.queryLanguage) {
      hasMatch = acceptedLangs.some(l => l.toUpperCase() === detection.queryLanguage.toUpperCase());
    }
    if (!hasMatch) {
      errors.push({
        code: 'QUERY_LANGUAGE_MISMATCH',
        message: `No ${acceptedLangs.join('/')} query available for this detection`,
      });
    }
  }

  // Rule name
  if (!detection.name || detection.name.trim() === '') {
    errors.push({ code: 'MISSING_RULE_NAME', message: 'Detection has no name' });
  }

  // Warnings
  if (typeof detection.qualityScore === 'number' && detection.qualityScore < 60) {
    warnings.push({
      code: 'LOW_QUALITY_SCORE',
      message: `Low quality score (${detection.qualityScore}). Consider improving before deployment`,
    });
  }

  const hasMitre = (detection.mitreTactics?.length ?? 0) > 0 || (detection.mitreTechniques?.length ?? 0) > 0;
  if (!hasMitre) {
    warnings.push({
      code: 'NO_MITRE_MAPPING',
      message: 'No MITRE ATT&CK mapping. Vendor rule will lack tactic/technique metadata',
    });
  }

  if (!detection.description || detection.description.trim() === '') {
    warnings.push({
      code: 'NO_DESCRIPTION',
      message: 'No description. Vendor rule will have empty description',
    });
  }

  return { eligible: errors.length === 0, errors, warnings };
}

// =============================================================================
// Step Indicator
// =============================================================================

type StepId = 'select' | 'validate' | 'preflight' | 'configure' | 'deploying' | 'result';

const STEP_LABELS: { id: StepId; label: string }[] = [
  { id: 'select', label: 'Select' },
  { id: 'validate', label: 'Validate' },
  { id: 'preflight', label: 'Pre-flight' },
  { id: 'configure', label: 'Configure' },
  { id: 'result', label: 'Result' },
];

function StepIndicator({ current, hasPreflight }: { current: StepId; hasPreflight: boolean }) {
  const labels = hasPreflight ? STEP_LABELS : STEP_LABELS.filter(s => s.id !== 'preflight');
  // Map deploying to result position (it's the transition to result)
  const effectiveStep = current === 'deploying' ? 'result' : current;
  const currentIdx = labels.findIndex(s => s.id === effectiveStep);

  return (
    <div className="flex items-center justify-center gap-1.5 mb-4">
      {labels.map((s, i) => {
        const isActive = s.id === effectiveStep;
        const isPast = i < currentIdx;
        return (
          <React.Fragment key={s.id}>
            <div className="flex items-center gap-1">
              <div className={`w-1.5 h-1.5 rounded-full transition-colors ${
                isActive ? 'bg-on-surface' : isPast ? 'bg-on-surface-variant/40' : 'bg-outline-variant'
              }`} />
              <span className={`text-[10px] transition-colors ${
                isActive ? 'text-on-surface font-medium' : isPast ? 'text-on-surface-variant/60' : 'text-on-surface-variant/30'
              }`}>
                {s.label}
              </span>
            </div>
            {i < labels.length - 1 && (
              <div className={`w-4 h-px ${isPast ? 'bg-on-surface-variant/30' : 'bg-outline-variant'}`} />
            )}
          </React.Fragment>
        );
      })}
    </div>
  );
}

// =============================================================================
// Refused update: the rule changed in the SIEM
// =============================================================================

/**
 * Shown instead of a failure when the server refused to overwrite a newer change. Everything here
 * is started by the user: nothing is retried or written on its own. Unmounting stops the waiting.
 */
function ProductionChangedStop({ integration, bindingId, changesSaved, onReview, onSiemChanged, onContinue, onClose }: {
  integration: Integration;
  bindingId: string;
  changesSaved: boolean;
  onReview: () => void;
  onSiemChanged?: () => void;
  onContinue: () => Promise<void>;
  onClose: () => void;
}) {
  const [phase, setPhase] = useState<'stopped' | 'checking' | 'review'>('stopped');
  const [error, setError] = useState<string | null>(null);
  const [continuing, setContinuing] = useState(false);
  const waiting = React.useRef<AbortController | null>(null);
  const reviewRef = React.useRef<HTMLDivElement>(null);
  useEffect(() => () => waiting.current?.abort(), []);
  // The button that was pressed is gone by now; keep keyboard users inside the dialog.
  useEffect(() => {
    if (phase === 'review') reviewRef.current?.focus();
  }, [phase]);

  const fetchAndReview = async () => {
    const controller = new AbortController();
    waiting.current = controller;
    setPhase('checking');
    setError(null);
    const couldNotFinish = `Could not finish checking ${integration.name}. Try again in a moment.`;
    let problem: string | null = null;
    try {
      const run = await nativeSiemService.refreshTracked(integration.id);
      if (controller.signal.aborted) return;
      if (!await waitForRefresh(integration.id, run, controller.signal)) problem = couldNotFinish;
    } catch (err) {
      // Starting a check has its own permission; the server's words say which.
      problem = err instanceof Error ? err.message : couldNotFinish;
    }
    if (controller.signal.aborted) return;
    setError(problem);
    setPhase(problem ? 'stopped' : 'review');
    if (!problem) {
      onReview();
      onSiemChanged?.();
    }
  };

  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-outline-variant bg-surface-container-high px-3.5 py-3">
        <div className="flex items-center gap-2 mb-2">
          <Icon name="alert-triangle" className="h-4 w-4 flex-shrink-0 text-on-surface-variant" />
          <span className="text-sm font-medium text-on-surface">Stopped to protect a newer change</span>
        </div>
        <p className="text-xs text-on-surface-variant ml-6">
          Someone changed this rule in {integration.name} after you reviewed it. Nothing was overwritten.
        </p>
        {changesSaved && phase !== 'review' && (
          <p className="text-xs text-on-surface-variant ml-6 mt-1">Your changes are saved in the library.</p>
        )}
      </div>

      {error && <p role="alert" className="text-xs text-on-surface-variant">{error}</p>}

      {phase === 'review' && (
        <div ref={reviewRef} tabIndex={-1} className="outline-none">
          <NativeRuleReview
            bindingId={bindingId}
            providerName={getProviderMeta(integration.provider)?.name ?? integration.name}
            onChanged={onSiemChanged}
          />
        </div>
      )}

      <div className="flex gap-2">
        {phase === 'review' ? (
          <Button
            onClick={() => { setContinuing(true); void onContinue(); }}
            loading={continuing}
            variant="filled"
            color="primary"
            fullWidth
            leadingIcon="arrowRight"
          >
            Continue to deploy
          </Button>
        ) : (
          <Button
            onClick={() => { void fetchAndReview(); }}
            loading={phase === 'checking'}
            variant="filled"
            color="primary"
            fullWidth
            leadingIcon="refresh-cw"
          >
            Fetch and review
          </Button>
        )}
        <Button onClick={onClose} variant="text" color="surface" fullWidth>
          Close
        </Button>
      </div>
    </div>
  );
}

// =============================================================================
// Component
// =============================================================================

interface DeployDetectionModalProps {
  detection: Detection;
  onClose: () => void;
  onDeployed?: (record: DeploymentRecord) => void;
  /** A deploy that failed or has an unknown result. It is recorded, and may have reached the SIEM.
   *  Also called when a refused update leads to a SIEM check or a change in the comparison. */
  onDeployFailed?: () => void;
  userRole?: string;
  permissionOverrides?: { granted?: string[]; revoked?: string[] };
  previewOnly?: boolean;
}

interface DeployResultState {
  success: boolean;
  record?: DeploymentRecord;
  error?: string;
  errorGuidance?: string;
  errorRetryable?: boolean;
  autoUpgraded?: boolean;
  autoRetried?: AutoRetryKind;
  /** Set when a tracked rule's update was refused to protect a newer change in the SIEM. */
  productionChanged?: { changesSaved: boolean };
}

export const DeployDetectionModal: React.FC<DeployDetectionModalProps> = ({
  detection,
  onClose,
  onDeployed,
  onDeployFailed,
  userRole = 'analyst',
  permissionOverrides,
  previewOnly = false,
}) => {
  const [step, setStep] = useState<StepId>('select');
  const [integrations, setIntegrations] = useState<Integration[]>([]);
  const [allIntegrations, setAllIntegrations] = useState<Integration[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedIntegration, setSelectedIntegration] = useState<Integration | null>(null);
  const [ruleConfig, setRuleConfig] = useState<Record<string, unknown>>({});
  // The index patterns tested in pre-flight, for a rule that is new to Elastic.
  const [testedIndex, setTestedIndex] = useState<string[]>([]);
  const [ruleName, setRuleName] = useState(detection.name || '');
  const [ruleDescription, setRuleDescription] = useState(detection.description || '');
  const [deploying, setDeploying] = useState(false);
  const [deployResult, setDeployResult] = useState<DeployResultState | null>(null);
  const [validation, setValidation] = useState<DeployValidation | null>(null);
  const [preflightResult, setPreflightResult] = useState<PreflightResult | null>(null);
  const [existingDeployment, setExistingDeployment] = useState<DeploymentRecord | null>(null);
  const [deployAction, setDeployAction] = useState<'create' | 'update'>('create');
  const [vendorIdCopied, setVendorIdCopied] = useState(false);
  // A rule already tracked in this SIEM is an UPDATE of a rule that exists, not a create. Its
  // identity and settings come from the binding, and the diff is the review that authorises it.
  const [boundPreview, setBoundPreview] = useState<NativePreview | null>(null);
  const [boundError, setBoundError] = useState<string | null>(null);
  // The binding we KNOW about, kept separately from the comparison we managed to load. A tracked
  // rule whose comparison failed must not fall back to the ordinary create/update form: that form
  // has no reviewed revision, so it can only end in a server refusal.
  const [boundBinding, setBoundBinding] = useState<{ id: string; integration_id: string } | null>(null);
  // What the user has the configuration set to, starting from what the rule has now. Saved to the
  // library copy on deploy, because the server writes the SAVED content, never the request's.
  const [configDraft, setConfigDraft] = useState<BoundConfigDraft | null>(null);
  // Selections are async. Without a token, a slow response for connection A can land after the
  // user has moved to connection B and leave B selected beside A's comparison.
  const selectionToken = React.useRef(0);
  // The comparison shown after a refused update needs two columns' worth of room.
  const [reviewingChange, setReviewingChange] = useState(false);

  // C2: Permission check
  const canDeploy = hasPermission(userRole, 'integrations:sync', permissionOverrides as any);

  // Find best query for the selected provider
  const getDeployQuery = (): { query: string; language: string } => {
    if (!selectedIntegration) return { query: detection.detectionQuery || '', language: detection.queryLanguage || '' };

    // A tracked rule has exactly one query that counts: the one the binding selected, which is
    // what the comparison showed and what the server will write. Picking the first compatible
    // query again here could preview, validate and describe a different one.
    if (boundPreview) return { query: boundPreview.local.query, language: boundPreview.local.language };

    const targetLang = getQueryLanguageForProvider(selectedIntegration.provider);
    const acceptedLangs = PROVIDER_QUERY_LANGUAGES[selectedIntegration.provider] || [];

    // Check if detection has a query in the target language
    if (detection.queries && detection.queries.length > 0) {
      const match = detection.queries.find(
        q => q.language && acceptedLangs.some(l => l.toUpperCase() === q.language.toUpperCase())
      );
      if (match) return { query: match.query, language: match.language };
    }

    // Fall back to primary query
    return {
      query: detection.detectionQuery || '',
      language: detection.queryLanguage || targetLang,
    };
  };

  useEffect(() => {
    loadIntegrations();
  }, []);

  const loadIntegrations = async () => {
    try {
      const all = await integrationService.listIntegrations();
      const siemOnly = all.filter(i => i.category === 'siem');
      setAllIntegrations(siemOnly);
      const connected = siemOnly.filter(i => i.status === 'connected');
      setIntegrations(connected);

      // Pre-select the default integration if exactly one default exists
      const defaultInt = connected.find(i => i.is_default);
      if (defaultInt && connected.length > 1) {
        // Only pre-select when there are multiple — for single, user just clicks the one option
        setSelectedIntegration(defaultInt);
      }

      // A rule already tracked in a SIEM has no ambiguity about where it's going — jump straight
      // past the picker to the production comparison for that connection.
      const activeBindings = detection.siem_observations || [];
      const boundIntegration = connected.find((integration) => activeBindings.some(
        (observation) => observation.binding_status === 'active' && observation.integration_id === integration.id,
      ));
      if (boundIntegration) {
        await handleSelectIntegration(boundIntegration);
      }
    } catch {
      // No integrations
    } finally {
      setLoading(false);
    }
  };

  const handleSelectIntegration = async (integration: Integration) => {
    const token = ++selectionToken.current;
    const current = () => selectionToken.current === token;
    setSelectedIntegration(integration);
    setTestedIndex([]);
    setReviewingChange(false);

    // B: Client-side pre-deploy validation
    const result = validateDetectionForDeploy(detection, integration.provider);
    setValidation(result);
    setPreflightResult(null);
    setBoundPreview(null);
    setConfigDraft(null);
    setBoundError(null);

    // Scoped to the CONNECTION being deployed to: a detection can be bound to more than one, and
    // only the binding for the selected connection describes this deploy.
    const bindings = (detection.siem_observations || []).filter(
      (observation) => observation.binding_status === 'active'
        && observation.integration_id === integration.id,
    );
    const binding = bindings[0];
    setBoundBinding(binding?.id ? { id: binding.id, integration_id: integration.id } : null);

    // Nothing here can choose between two tracked rules on one connection, and guessing would
    // write to whichever the database happened to return first.
    if (bindings.length > 1) {
      setBoundError(`This detection is tracked as more than one rule in ${integration.name}. Open the rule you mean to change from that connection's rule list.`);
      setStep('validate');
      return;
    }

    if (binding?.id) {
      // A tracked rule has nothing left to CHOOSE: its identity and settings come from the
      // binding, and the production comparison IS the review that replaces the create/update
      // radio and the provider config form. But it is a LIVE production detection, so
      // pre-flight validation of the query matters more here than for a brand-new rule, not
      // less — route through it exactly like any other deploy when the provider supports it.
      try {
        const nativePreview = await nativeSiemService.preview(binding.id);
        if (!current()) return;
        setBoundPreview(nativePreview);
        setConfigDraft(boundConfigFrom(nativePreview.local));
        setDeployAction('update');
        setRuleConfig(getDefaultRuleConfig(integration.provider));
        // The lifecycle gate applies to a tracked rule exactly as it does to a new one -- SQL
        // refuses a Draft at the moment of writing, so skipping the validation screen only moved
        // the refusal to after the user pressed Update.
        setStep(!result.eligible ? 'validate'
          : supportsPreflight(integration.provider) ? 'preflight' : 'configure');
      } catch (err) {
        if (!current()) return;
        setBoundError(err instanceof Error ? err.message : 'Could not load the production comparison');
        setStep('validate');
      }
      return;
    }

    // E3: Check for existing deployment (duplicate check)
    try {
      const history = await integrationService.getDeploymentHistory({
        detectionId: detection.id,
        integrationId: integration.id,
      });
      if (!current()) return;
      const existing = history.find(d => d.action !== 'delete' && d.vendor_rule_id && (
        (d.action === 'create' && d.status === 'success') ||
        (integration.provider === 'defender_xdr' && (
          d.status === 'success' ||
          (d.response?.optimusVerification as { status?: string } | undefined)?.status === 'unverified'
        ))
      ));
      if (existing) {
        setExistingDeployment(existing);
        setDeployAction('update');
      } else {
        setExistingDeployment(null);
        setDeployAction('create');
      }
    } catch {
      if (!current()) return;
      setExistingDeployment(null);
    }

    if (!current()) return;
    setStep('validate');
  };

  const backToConnections = () => {
    // A comparison still loading must not pull the user back off the connection list.
    selectionToken.current += 1;
    setStep('select');
    setValidation(null);
    setExistingDeployment(null);
    setPreflightResult(null);
    setBoundPreview(null);
    setBoundError(null);
    setReviewingChange(false);
  };

  const handleProceedToConfigure = () => {
    if (!selectedIntegration) return;

    // Supported query providers route through the pre-flight step first.
    if (supportsPreflight(selectedIntegration.provider) && step === 'validate') {
      setStep('preflight');
      return;
    }

    const config = getDefaultRuleConfig(selectedIntegration.provider);

    // Auto-set severity from detection
    if (detection.severity) {
      const severityMap: Record<string, string> = {
        critical: 'High',
        high: 'High',
        medium: 'Medium',
        low: 'Low',
        informational: 'Informational',
      };
      config.severity = severityMap[detection.severity?.toLowerCase() || 'medium'] || 'Medium';
      config.alertSeverity = detection.severity === 'Critical' ? '5' : detection.severity === 'High' ? '4' : detection.severity === 'Medium' ? '3' : '2';
    }

    // Elastic has a Critical level and its own risk score for each one.
    if (selectedIntegration.provider === 'elastic') {
      config.severity = elasticSeverity(detection.severity);
      config.riskScore = elasticRiskScore(detection.severity);
      if (testedIndex.length) config.index = testedIndex;
    }

    // Auto-set MITRE if present
    if (detection.mitreTactics?.length) {
      config.tactics = detection.mitreTactics;
    }
    if (detection.mitreAttackIds?.length) {
      config.techniques = detection.mitreAttackIds;
    }

    // Defender XDR: auto-set category from first MITRE tactic
    if (selectedIntegration.provider === 'defender_xdr' && detection.mitreTactics?.length) {
      const tacticCategoryMap: Record<string, string> = {
        'reconnaissance': 'Discovery',
        'resource development': 'Malware',
        'initial access': 'InitialAccess',
        'execution': 'Execution',
        'persistence': 'Persistence',
        'privilege escalation': 'PrivilegeEscalation',
        'defense evasion': 'DefenseEvasion',
        'credential access': 'CredentialAccess',
        'discovery': 'Discovery',
        'lateral movement': 'LateralMovement',
        'collection': 'Collection',
        'command and control': 'CommandAndControl',
        'exfiltration': 'Exfiltration',
        'impact': 'Impact',
      };
      const mapped = tacticCategoryMap[detection.mitreTactics[0].toLowerCase()];
      if (mapped) config.category = mapped;
    }

    // Splunk-specific auto-suggestions
    if (selectedIntegration.provider === 'splunk') {
      config.securityDomain = suggestSecurityDomain(detection);
      config.riskScore = severityToRiskScore(detection.severity);
      config.enableNotable = DEPLOYABLE_STATUSES.includes(detection.status as Status);
    }

    if (selectedIntegration.provider === 'defender_xdr' && deployAction === 'update' && existingDeployment) {
      Object.assign(config, existingDeployment.rule_config ?? {});
    }
    // The rule may have been switched on or off since, so an update leaves that alone.
    if (deployAction === 'update' && ['defender_xdr', 'sentinel'].includes(selectedIntegration.provider)) {
      delete config.enabled;
    }
    setRuleConfig(config);
    setStep('configure');
  };

  const handleDeploy = async () => {
    if (!selectedIntegration || previewOnly) return;
    // Re-check at submit what was true at review: this connection, this binding, this comparison.
    // A selection that changed under an in-flight response must never be written with another
    // connection's reviewed revision.
    if (boundBinding && (!boundPreview || boundPreview.binding.id !== boundBinding.id
        || boundPreview.binding.integration_id !== selectedIntegration.id)) {
      setDeployResult({
        success: false,
        error: 'The production comparison does not match the connection selected. Reopen this rule and review the change again.',
        errorRetryable: true,
      });
      setStep('result');
      return;
    }
    setDeploying(true);
    setDeployResult(null);
    setStep('deploying');

    const { query, language } = getDeployQuery();
    let changesSaved = false;

    try {
      // The server writes the SAVED library content, and SQL refuses a deploy whose query and
      // version do not match it -- so a configuration edit has to be saved before it can be
      // deployed, not sent alongside the request.
      let review = boundPreview;
      if (review && configDraft && configDirty) {
        await nativeSiemService.save(review, {
          name: review.local.name,
          description: review.local.description,
          query: review.local.query,
          severity: configDraft.severity,
          schedule: configDraft.schedule,
          lookback: configDraft.lookback,
          outcome: configDraft.outcome,
          ...(configDraft.enabled === null ? {} : { enabled: configDraft.enabled }),
        });
        changesSaved = true;
        const fresh = await nativeSiemService.preview(review.binding.id);
        setBoundPreview(fresh);
        setConfigDraft(boundConfigFrom(fresh.local));
        // Saving changes nothing in production. If production moved while the form was open, the
        // comparison the user approved is not the one about to be overwritten.
        if (fresh.remoteHash !== review.remoteHash) {
          throw new Error(`Your changes are saved, but ${selectedIntegration.name} changed while you were editing. Review the comparison again before deploying.`);
        }
        review = fresh;
      }

      const record = await integrationService.deployDetection({
        integrationId: selectedIntegration.id,
        detectionId: detection.id,
        query: review ? review.local.query : query,
        queryLanguage: review ? review.local.language : language,
        ruleConfig: {
          ...ruleConfig,
          // A tracked rule's name and description come from the saved detection, server-side.
          // Sending edits here would show the user a change that is silently dropped.
          name: review ? review.local.name : ruleName,
          description: review ? review.local.description : ruleDescription,
          action: deployAction,
        },
        vendorRuleId: review?.binding.vendor_rule_id ?? (deployAction === 'update' ? existingDeployment?.vendor_rule_id ?? undefined : undefined),
        // Only set for a tracked rule: the exact revision the diff above showed.
        ...(review ? { expectedHash: review.remoteHash, expectedVersion: review.localVersion } : {}),
      });

      // Extract transient _autoRetried field
      const autoRetried = (record as any)._autoRetried as AutoRetryKind | undefined;

      setDeployResult({
        success: true,
        record,
        autoUpgraded: deployAction === 'update' && existingDeployment !== null,
        autoRetried,
      });
      onDeployed?.(record);
      // Audit trail
      logAuditEvent({
        action: 'detection.deployed',
        entity_type: 'detection',
        entity_id: detection.id,
        entity_name: detection.name,
        details: {
          integration_id: selectedIntegration.id,
          integration_name: selectedIntegration.name,
          vendor_rule_id: record.vendor_rule_id,
          deploy_action: deployAction,
        },
      });
    } catch (err) {
      const result: DeployResultState = { success: false };
      if (err instanceof DeployError) {
        result.error = err.message;
        result.errorGuidance = err.guidance;
        result.errorRetryable = err.retryable;
      } else {
        result.error = err instanceof Error ? err.message : 'Deployment failed';
        result.errorRetryable = true;
      }
      if (boundBinding && isProductionChangedError(result.error)) result.productionChanged = { changesSaved };
      setDeployResult(result);
      onDeployFailed?.();
    } finally {
      setDeploying(false);
      setStep('result');
    }
  };

  const handleRetry = () => {
    setDeployResult(null);
    // A tracked rule's failure is often "production moved" or "the review is stale". Returning to
    // the same preview would resubmit the revision that was just refused, so reload it instead.
    if (selectedIntegration && (boundBinding || selectedIntegration.provider === 'defender_xdr')) {
      void handleSelectIntegration(selectedIntegration);
      return;
    }
    setStep('configure');
  };

  const handleViewDeployments = () => {
    if (deployResult?.record) {
      onDeployed?.(deployResult.record);
    }
    onClose();
  };

  const handleCopyVendorId = (id: string) => {
    navigator.clipboard.writeText(id);
    setVendorIdCopied(true);
    setTimeout(() => setVendorIdCopied(false), 2000);
  };

  const { query: deployQuery, language: deployLanguage } = getDeployQuery();
  const isDefender = selectedIntegration?.provider === 'defender_xdr';
  // What stops a Continuous (NRT) rule, once that frequency is chosen.
  const continuousIssues = isDefender && !boundPreview && String(ruleConfig.frequency) === '0' && deployQuery
    ? continuousProblems(deployQuery) : [];
  const preflightFailed = !!preflightResult && !preflightResult.validation_passed;
  const preflightNotReady = isDefender && !!preflightResult?.validation_passed
    && readinessOf(checksFromWarnings(preflightResult.schema_warnings ?? [], deployQuery ?? '')) === 'not_ready';
  const verification = deployResult?.record?.response?.optimusVerification as
    { status?: string; message?: string } | undefined;
  const verificationPending = verification?.status === 'pending';
  // The review below the form describes the content as EDITED, so what the user reads is what the
  // update would write.
  const editedLocal = boundPreview && configDraft
    ? applyBoundConfig(boundPreview.local, configDraft) : boundPreview?.local;
  const configDirty = !!boundPreview && !!configDraft
    && boundConfigChanged(configDraft, boundConfigFrom(boundPreview.local));
  // A rule that matches production cannot be updated -- unless the user has just changed a
  // setting, which is precisely what makes it no longer match.
  const updateBlocked = boundPreview
    ? (boundPreview.drift === 'in_sync' && configDirty && boundPreview.updateAfterEditBlocked !== undefined
      ? boundPreview.updateAfterEditBlocked : boundPreview.capabilities.update)
    : null;

  // A rule that is already in one SIEM opens past the connection list, so the other SIEMs need a way back to it.
  const changeSiem = integrations.length > 1 && (
    <button
      type="button"
      onClick={backToConnections}
      className="text-xs font-medium text-primary hover:underline"
    >
      Change SIEM
    </button>
  );

  // Non-connected integrations for display
  const disconnectedIntegrations = allIntegrations.filter(i => i.status !== 'connected');

  return (
    <Modal
      title="Deploy the detection"
      subject={{ label: 'Detection', value: detection.name }}
      onClose={onClose}
      size={reviewingChange ? 'xl' : 'lg'}
    >
          {/* C2: Permission gate */}
          {!canDeploy ? (
            <div className="text-center py-8">
              <Icon name="shield-off" className="w-8 h-8 text-on-surface-variant/30 mx-auto mb-2" />
              <p className="text-sm text-on-surface-variant font-medium">Permission Denied</p>
              <p className="text-xs text-on-surface-variant/50 mt-1">
                You don't have permission to deploy detections. Contact your admin to request the <code className="bg-surface-container-highest px-1 rounded">integrations:sync</code> permission.
              </p>
            </div>
          ) : (
            <>
              {/* Step indicator */}
              {step !== 'select' && (
                <StepIndicator current={step} hasPreflight={supportsPreflight(selectedIntegration?.provider)} />
              )}

              {/* Step 1: Select Integration */}
              {step === 'select' && (
                <div className="space-y-4">
                  <p className="text-xs leading-relaxed text-on-surface-variant">
                    Choose where to deploy this detection as a native rule. Validation and
                    configuration come next.
                  </p>
                  {loading ? (
                    <div className="flex items-center justify-center py-10">
                      <Icon name="loader" className="h-5 w-5 animate-spin text-on-surface-variant" />
                    </div>
                  ) : integrations.length === 0 && disconnectedIntegrations.length === 0 ? (
                    <EmptyState
                      icon="unlink"
                      title="No SIEM integrations configured"
                      description="Connect a SIEM in integration settings before deploying a detection."
                      size="sm"
                    />
                  ) : (
                    <div className="space-y-2">
                      {/* Connected integrations — selectable */}
                      {integrations.map(integration => {
                        const meta = getProviderMeta(integration.provider);
                        const languages = (PROVIDER_QUERY_LANGUAGES[integration.provider] || []).map(queryLanguageLabel);
                        const needsQuery = validateDetectionForDeploy(detection, integration.provider).errors
                          .some(e => e.code === 'QUERY_LANGUAGE_MISMATCH');
                        const sharesProvider = integrations.some(
                          other => other.id !== integration.id && other.provider === integration.provider);
                        return (
                          <button
                            key={integration.id}
                            onClick={() => handleSelectIntegration(integration)}
                            className="flex w-full items-center gap-3 rounded-xl border border-outline-variant px-3.5 py-3 text-left transition-colors hover:border-primary/40 hover:bg-surface-container-high/50"
                          >
                            {meta ? (
                              <IntegrationLogo provider={meta} size="md" />
                            ) : (
                              <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-surface-container-high">
                                <Icon name="database" className="h-5 w-5 text-on-surface-variant" />
                              </div>
                            )}
                            <div className="min-w-0 flex-1">
                              <p className="truncate text-sm font-medium text-on-surface">
                                {integration.name}
                                {integration.is_default && sharesProvider && (
                                  <span className="ml-2 text-[11px] font-normal text-on-surface-variant/60">
                                    Default for {meta?.name || integration.provider}
                                  </span>
                                )}
                              </p>
                              <p className="truncate text-xs text-on-surface-variant">
                                {meta?.name || integration.provider} · {needsQuery ? (
                                  <span className="text-amber-600 dark:text-amber-400">
                                    This detection has no {languages.join(', ').replace(/, ([^,]*)$/, ' or $1')} query
                                  </span>
                                ) : languages.join(', ')}
                              </p>
                            </div>
                            <Icon name="chevron-right" className="h-4 w-4 shrink-0 text-on-surface-variant" />
                          </button>
                        );
                      })}

                      {/* Disconnected integrations — shown for context, not selectable */}
                      {disconnectedIntegrations.map(integration => {
                        const meta = getProviderMeta(integration.provider);
                        return (
                          <div
                            key={integration.id}
                            className="flex w-full items-center gap-3 rounded-xl border border-outline-variant px-3.5 py-3"
                          >
                            {meta ? (
                              <IntegrationLogo provider={meta} size="md" />
                            ) : (
                              <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-surface-container-high">
                                <Icon name="database" className="h-5 w-5 text-on-surface-variant/50" />
                              </div>
                            )}
                            <div className="min-w-0 flex-1">
                              <p className="truncate text-sm font-medium text-on-surface-variant">{integration.name}</p>
                              <p className="text-xs text-on-surface-variant">
                                {integration.status === 'configured'
                                  ? 'Not tested yet. Test the connection before deploying.'
                                  : integration.last_test_result?.success === false && integration.last_test_result.message
                                    ? `Last test failed: ${integration.last_test_result.message}`
                                    : 'Not connected. Check the connection and test it again.'}{' '}
                                <Link
                                  to={ROUTES.INTEGRATION_DETAIL.replace(':id', integration.id)}
                                  className="font-medium text-primary hover:underline"
                                >
                                  Open settings
                                </Link>
                              </p>
                            </div>
                            <span className={`shrink-0 text-[11px] font-medium ${
                              integration.status === 'error' ? 'text-error' : 'text-on-surface-variant/70'
                            }`}>
                              {integration.status === 'error' ? 'Error' : integration.status === 'configured' ? 'Not tested' : integration.status}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {/* Step 2: Pre-Deploy Validation Summary */}
              {step === 'validate' && selectedIntegration && validation && (
                <div className="space-y-4">
                  <button
                    onClick={backToConnections}
                    className="flex items-center gap-1.5 text-xs font-medium text-on-surface-variant transition-colors hover:text-on-surface"
                  >
                    <Icon name="arrow-left" className="h-3.5 w-3.5" />
                    {selectedIntegration.name}
                  </button>

                  {/* Verdict — the answer first, before the supporting facts */}
                  {validation.errors.length > 0 ? (
                    <div className="flex items-center gap-2.5 rounded-xl border border-error/40 bg-error-container/40 px-3.5 py-2.5">
                      <Icon name="x-circle" className="h-4 w-4 flex-shrink-0 text-error" />
                      <span className="text-xs font-medium text-on-surface">
                        {validation.errors.length === 1
                          ? '1 issue must be fixed before deploying'
                          : `${validation.errors.length} issues must be fixed before deploying`}
                      </span>
                    </div>
                  ) : isDefender && deployQuery ? (
                    <DefenderReadinessCard query={deployQuery} />
                  ) : validation.warnings.length > 0 ? (
                    <div className="flex items-center gap-2.5 rounded-xl border border-ext-amber/40 bg-ext-amber-container/30 px-3.5 py-2.5">
                      <Icon name="alert-triangle" className="h-4 w-4 flex-shrink-0 text-ext-amber" />
                      <span className="text-xs font-medium text-on-surface">
                        Ready to deploy — {validation.warnings.length === 1
                          ? '1 warning to review'
                          : `${validation.warnings.length} warnings to review`}
                      </span>
                    </div>
                  ) : (
                    <div className="flex items-center gap-2.5 rounded-xl border border-ext-green/40 bg-ext-green-container/40 px-3.5 py-2.5">
                      <Icon name="check-circle" className="h-4 w-4 flex-shrink-0 text-ext-green" />
                      <span className="text-xs font-medium text-on-surface">
                        Ready to deploy to {selectedIntegration.name}
                      </span>
                    </div>
                  )}

                  {/* Pre-deploy check */}
                  <div className="rounded-xl border border-outline-variant bg-surface-container-high/40 p-4">
                    <p className="mb-3 text-[11px] font-medium uppercase tracking-wide text-on-surface-variant/70">
                      Pre-deploy check
                    </p>

                    {/* Scalar facts — label sits tight above its value so each pair reads as one unit */}
                    <div className="grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-4">
                      <div>
                        <p className="text-[11px] text-on-surface-variant">Status</p>
                        <p className="mt-0.5 text-sm font-semibold text-on-surface">{detection.status}</p>
                      </div>
                      <div>
                        <p className="text-[11px] text-on-surface-variant">Severity</p>
                        <p className={`mt-0.5 text-sm font-semibold ${severityTextColor(detection.severity)}`}>
                          {detection.severity || '—'}
                        </p>
                      </div>
                      <div>
                        <p className="text-[11px] text-on-surface-variant">Quality score</p>
                        <p className={`mt-0.5 text-sm font-semibold ${qualityScoreColor(detection.qualityScore ?? 0)}`}>
                          {detection.qualityScore ?? 0}%
                        </p>
                      </div>
                      <div>
                        <p className="text-[11px] text-on-surface-variant">Query language</p>
                        <p className="mt-0.5 text-sm font-semibold">
                          {validation.errors.some(e => e.code === 'QUERY_LANGUAGE_MISMATCH') ? (
                            <span className="text-error">No match</span>
                          ) : (
                            <span className="text-on-surface">{deployLanguage || detection.queryLanguage}</span>
                          )}
                        </p>
                      </div>
                    </div>

                    {/* MITRE ATT&CK — named techniques, not machine IDs or a bare count */}
                    <div className="mt-3 border-t border-outline-variant pt-3">
                      <p className="text-[11px] text-on-surface-variant">MITRE ATT&amp;CK techniques</p>
                      {(detection.mitreTechniques?.length ?? 0) > 0 ? (
                        <p className="mt-1 text-sm font-medium text-on-surface">
                          {detection.mitreTechniques.slice(0, 6).join('   ·   ')}
                          {detection.mitreTechniques.length > 6 && (
                            <span className="text-on-surface-variant">
                              {'   '}+{detection.mitreTechniques.length - 6} more
                            </span>
                          )}
                        </p>
                      ) : (
                        <p className="mt-1 text-sm font-medium text-yellow-600 dark:text-yellow-400">
                          Not mapped
                        </p>
                      )}
                    </div>
                  </div>

                  {/* A tracked rule failed to load its production comparison. There is no safe way
                      forward from here -- the ordinary form has no reviewed revision to send -- so
                      the only action offered is to try the comparison again. */}
                  {boundError && (
                    <div className="rounded-xl border border-error/30 bg-error-container/40 px-3.5 py-2.5 space-y-2">
                      <div className="flex items-start gap-2">
                        <Icon name="x-circle" className="h-4 w-4 text-error mt-0.5 flex-shrink-0" />
                        <p className="text-xs text-error">{boundError}</p>
                      </div>
                      {selectedIntegration && (
                        <Button
                          onClick={() => { void handleSelectIntegration(selectedIntegration); }}
                          variant="outlined"
                          color="primary"
                          leadingIcon="refresh-cw"
                        >
                          Retry comparison
                        </Button>
                      )}
                    </div>
                  )}

                  {/* E3: Duplicate deployment notice — radio buttons */}
                  {existingDeployment && (
                    <div className="p-4 rounded-xl border border-outline-variant bg-surface-container-high/30">
                      <div className="flex items-center gap-2 mb-3">
                        <Icon name="refresh-cw" className="w-4 h-4 text-on-surface-variant" />
                        <span className="text-sm font-medium text-on-surface">Previously Deployed</span>
                      </div>
                      <p className="text-xs text-on-surface-variant mb-1">
                        This detection was deployed to {selectedIntegration.name} on {new Date(existingDeployment.created_at).toLocaleDateString()}.
                      </p>
                      <p className="text-xs text-on-surface-variant mb-3">
                        Vendor Rule ID: <code className="bg-surface-container-highest px-1 rounded">{existingDeployment.vendor_rule_id}</code>
                      </p>

                      <div className="space-y-2">
                        <label className="flex items-start gap-3 p-2.5 rounded-lg border border-outline-variant cursor-pointer hover:bg-surface-container-high/50 transition-colors has-[:checked]:border-on-surface-variant/40 has-[:checked]:bg-surface-container-high/50">
                          <input
                            type="radio"
                            name="deployAction"
                            checked={deployAction === 'update'}
                            onChange={() => setDeployAction('update')}
                            className="mt-0.5 w-3.5 h-3.5 text-primary focus:ring-primary/30 border-outline-variant"
                          />
                          <div>
                            <span className="text-xs font-medium text-on-surface">
                              Update existing rule
                              <span className="ml-1.5 text-[10px] font-normal text-on-surface-variant">(recommended)</span>
                            </span>
                            <p className="text-[11px] text-on-surface-variant/70 mt-0.5">
                              Updates the selected rule in {selectedIntegration.name} with the latest query and configuration.
                            </p>
                          </div>
                        </label>

                        <label className="flex items-start gap-3 p-2.5 rounded-lg border border-outline-variant cursor-pointer hover:bg-surface-container-high/50 transition-colors has-[:checked]:border-on-surface-variant/40 has-[:checked]:bg-surface-container-high/50">
                          <input
                            type="radio"
                            name="deployAction"
                            checked={deployAction === 'create'}
                            onChange={() => setDeployAction('create')}
                            className="mt-0.5 w-3.5 h-3.5 text-primary focus:ring-primary/30 border-outline-variant"
                          />
                          <div>
                            <span className="text-xs font-medium text-on-surface">Create new rule</span>
                            <p className="text-[11px] text-on-surface-variant/70 mt-0.5">
                              Creates a separate rule in {selectedIntegration.name}. The original rule will remain unchanged.
                            </p>
                          </div>
                        </label>
                      </div>
                    </div>
                  )}

                  {/* Blocking errors */}
                  {validation.errors.length > 0 && (
                    <div className="space-y-2">
                      {validation.errors.map((err, i) => (
                        <div key={i} className="flex items-start gap-2 rounded-xl border border-error/30 bg-error-container/40 px-3.5 py-2.5">
                          <Icon name="x-circle" className="h-4 w-4 text-error mt-0.5 flex-shrink-0" />
                          <p className="text-xs text-error">{err.message}</p>
                        </div>
                      ))}
                    </div>
                  )}

                  {/* Non-blocking warnings */}
                  {validation.warnings.length > 0 && (
                    <div className="space-y-2">
                      {validation.warnings.map((warn, i) => (
                        <div key={i} className="flex items-start gap-2 rounded-xl border border-ext-amber/30 bg-ext-amber-container/30 px-3.5 py-2.5">
                          <Icon name="alert-triangle" className="h-4 w-4 text-ext-amber mt-0.5 flex-shrink-0" />
                          <p className="text-[11px] leading-relaxed text-on-surface-variant">{warn.message}</p>
                        </div>
                      ))}
                    </div>
                  )}

                  {/* Sigma hint */}
                  {validation.errors.some(e => e.code === 'QUERY_LANGUAGE_MISMATCH') && detection.queries?.some(q => q.language?.toLowerCase() === 'sigma') && (
                    <div className="flex items-start gap-2 rounded-xl border border-outline-variant bg-surface-container-high/50 px-3.5 py-2.5">
                      <Icon name="info" className="h-4 w-4 text-primary mt-0.5 flex-shrink-0" />
                      <p className="text-[11px] leading-relaxed text-on-surface-variant">
                        This detection has a Sigma rule that could be converted to {getQueryLanguageForProvider(selectedIntegration.provider)}.
                        Use the Sigma Converter to generate a compatible query first.
                      </p>
                    </div>
                  )}

                  <Button
                    onClick={handleProceedToConfigure}
                    disabled={!validation.eligible || (!!boundBinding && !boundPreview)}
                    variant="filled"
                    color="primary"
                    fullWidth
                    leadingIcon={validation.eligible ? 'arrowRight' : 'x-circle'}
                  >
                    {validation.eligible ? 'Continue' : 'Cannot Deploy — Fix Errors Above'}
                  </Button>
                </div>
              )}

              {/* Step: Query pre-flight */}
              {step === 'preflight' && selectedIntegration && (
                <div className="space-y-4">
                  <div className="flex items-center justify-between gap-3">
                    <button
                      onClick={() => setStep('validate')}
                      className="flex items-center gap-1.5 text-xs font-medium text-on-surface-variant transition-colors hover:text-on-surface"
                    >
                      <Icon name="arrow-left" className="h-3.5 w-3.5" />
                      {selectedIntegration.name}
                    </button>
                    {changeSiem}
                  </div>

                  <SiemPreflightPanel
                    detection={detection}
                    integration={selectedIntegration}
                    mode="deploy"
                    onResult={setPreflightResult}
                    onIndexChange={setTestedIndex}
                    initialIndex={testedIndex}
                  />

                  {/* Soft gate: a failed validation warns but never blocks. */}
                  {(preflightFailed || preflightNotReady) && (
                    <div className="flex items-start gap-2 rounded-xl border border-ext-amber/30 bg-ext-amber-container/30 px-3.5 py-2.5">
                      <Icon name="alert-triangle" className="h-4 w-4 text-ext-amber mt-0.5 flex-shrink-0" />
                      <p className="text-[11px] leading-relaxed text-on-surface-variant">
                        {preflightNotReady
                          ? 'Defender is likely to reject this query as a detection. Fix the required item above first.'
                          : 'The query did not pass validation. You can still deploy, but the rule may fail in the target SIEM.'}
                      </p>
                    </div>
                  )}

                  <Button
                    onClick={handleProceedToConfigure}
                    disabled={!!boundBinding && !boundPreview}
                    variant="filled"
                    color="primary"
                    fullWidth
                    leadingIcon="arrowRight"
                  >
                    {preflightFailed || preflightNotReady
                      ? 'Continue Anyway'
                      : 'Continue to Configure'}
                  </Button>
                </div>
              )}

              {/* Step 3: Configure */}
              {step === 'configure' && selectedIntegration && (
                <div className="space-y-4">
                  {previewOnly && (
                    <div className="flex items-start gap-2 rounded-xl border border-ext-amber/30 bg-ext-amber-container/30 px-3.5 py-2.5">
                      <Icon name="info" className="h-3.5 w-3.5 text-ext-amber mt-0.5 flex-shrink-0" />
                      <p className="text-[11px] leading-relaxed text-on-surface-variant">Preview Mode — Configuration is read-only</p>
                    </div>
                  )}
                  <div className="flex items-center justify-between gap-3">
                    <button
                      onClick={() => setStep(supportsPreflight(selectedIntegration.provider) ? 'preflight' : 'validate')}
                      className="flex items-center gap-1.5 text-xs font-medium text-on-surface-variant transition-colors hover:text-on-surface"
                    >
                      <Icon name="arrow-left" className="h-3.5 w-3.5" />
                      {selectedIntegration.name}
                    </button>
                    {changeSiem}
                  </div>

                  {/* Rule Name. For a tracked rule the update sends the SAVED detection's name and
                      description, so an edit typed here would be shown and then dropped. */}
                  <div>
                    <label className="block text-xs font-medium text-on-surface-variant mb-1">Rule Name</label>
                    <input
                      type="text"
                      value={boundPreview ? boundPreview.local.name : ruleName}
                      onChange={e => setRuleName(e.target.value)}
                      readOnly={previewOnly || !!boundPreview}
                      className={`w-full px-3 py-2 bg-surface-container-high border border-outline-variant rounded-lg text-sm text-on-surface focus:outline-none focus:border-primary/40 focus:ring-2 focus:ring-primary/10${previewOnly || boundPreview ? ' opacity-70 cursor-default' : ''}`}
                    />
                  </div>

                  {/* Rule Description */}
                  <div>
                    <label className="block text-xs font-medium text-on-surface-variant mb-1">Description</label>
                    <textarea
                      value={boundPreview ? boundPreview.local.description : ruleDescription}
                      onChange={e => setRuleDescription(e.target.value)}
                      readOnly={previewOnly || !!boundPreview}
                      rows={2}
                      className={`w-full px-3 py-2 bg-surface-container-high border border-outline-variant rounded-lg text-sm text-on-surface focus:outline-none focus:border-primary/40 focus:ring-2 focus:ring-primary/10 resize-none${previewOnly || boundPreview ? ' opacity-70 cursor-default' : ''}`}
                    />
                  </div>
                  {boundPreview && (
                    <p className="text-[11px] text-on-surface-variant -mt-2">
                      The name and description come from the saved detection. Edit them in the library, then deploy.
                    </p>
                  )}

                  {/* Query Preview */}
                  <div>
                    <label className="block text-xs font-medium text-on-surface-variant mb-1">
                      Query ({deployLanguage || getQueryLanguageForProvider(selectedIntegration.provider)})
                    </label>
                    <pre className="p-3 bg-surface-container-highest rounded-lg text-xs text-on-surface whitespace-pre-wrap break-words overflow-y-auto max-h-32 font-mono border border-outline-variant">
                      {deployQuery || 'No query available'}
                    </pre>
                  </div>

                  {/* A rule already tracked in this SIEM: the production comparison IS the
                      review, replacing the provider config form entirely — lookback/schedule
                      come from the binding's stored configuration, and a form defaulting to
                      e.g. 1h0m would invite silently overwriting a real value. */}
                  {boundPreview ? (
                    <div className="space-y-3">
                      <p className="text-sm">
                        This rule already exists in {selectedIntegration.name} and will be updated in place.
                      </p>
                      <p className="text-xs text-on-surface-variant break-all">
                        {selectedIntegration.name} ID: <code>{boundPreview.binding.vendor_rule_id}</code>
                      </p>
                      {/* A new rule gets the configuration form; a tracked rule already has real
                          settings, and a form full of defaults would invite overwriting them. It
                          still needs to SHOW them: the update writes these values. */}
                      {configDraft && (
                        <BoundRuleConfig
                          draft={configDraft}
                          onChange={setConfigDraft}
                          disabled={deploying}
                          provider={selectedIntegration?.provider}
                          providerName={selectedIntegration ? getProviderMeta(selectedIntegration.provider)?.name : undefined}
                        />
                      )}
                      {/* The drift verdict first: whether anything differs at all is the question,
                          and reading 900 characters across two panes is not how to answer it. */}
                      <p className="text-sm font-semibold">
                        {NATIVE_DRIFT_LABELS[boundPreview.drift] ?? boundPreview.drift}
                      </p>
                      <QueryDiff
                        local={boundPreview.local.query}
                        remote={boundPreview.remote.query}
                        remoteTitle={selectedIntegration.name}
                      />
                      {/* The write sends more than the query -- name, description, severity, state
                          and the stored rule configuration all travel with it. A review that showed
                          only the query would be a review of part of the change. */}
                      <RuleFieldChanges
                        local={editedLocal ?? boundPreview.local}
                        remote={boundPreview.remote}
                        remoteTitle={selectedIntegration.name}
                      />
                      {updateBlocked && (
                        <p role="alert" className="text-sm text-on-surface-variant">
                          {updateBlocked}
                        </p>
                      )}
                    </div>
                  ) : (
                    <ProviderRuleConfigForm
                      provider={selectedIntegration.provider}
                      ruleConfig={ruleConfig}
                      onChange={setRuleConfig}
                      previewOnly={previewOnly}
                      updating={deployAction === 'update'}
                      queryLanguage={deployLanguage}
                    />
                  )}

                  {continuousIssues.length > 0 && (
                    <div role="alert" className="flex items-start gap-2 rounded-xl border border-ext-amber/30 bg-ext-amber-container/30 px-3.5 py-2.5">
                      <Icon name="alert-triangle" className="h-4 w-4 text-ext-amber mt-0.5 flex-shrink-0" />
                      <div className="text-[11px] leading-relaxed text-on-surface-variant">
                        <p className="font-medium text-on-surface">This query cannot run as a Continuous (NRT) rule</p>
                        <p>{continuousIssues.join(' ')} Change the query or choose another frequency.</p>
                      </div>
                    </div>
                  )}

                  {previewOnly ? (
                    <div className="space-y-4 mt-2">
                      <div className="flex items-start gap-2 rounded-xl border border-ext-amber/30 bg-ext-amber-container/30 px-3.5 py-3">
                        <Icon name="info" className="h-3.5 w-3.5 text-ext-amber mt-0.5 flex-shrink-0" />
                        <div>
                          <p className="text-xs font-medium text-on-surface mb-0.5">Preview Only</p>
                          <p className="text-[11px] leading-relaxed text-on-surface-variant">
                            This is a Detection Lab rule. Promote to Production to deploy.
                          </p>
                        </div>
                      </div>
                      <Button onClick={onClose} variant="filled" color="primary" fullWidth>
                        Close Preview
                      </Button>
                    </div>
                  ) : (
                    <Button
                      onClick={handleDeploy}
                      disabled={!deployQuery
                        || (validation ? !validation.eligible : false)
                        || (!!boundBinding && !boundPreview)
                        || !!updateBlocked}
                      variant="filled"
                      color="primary"
                      fullWidth
                      leadingIcon="upload"
                    >
                      {boundPreview
                        ? `Update in ${selectedIntegration.name}`
                        : deployAction === 'update' ? 'Update' : 'Deploy'}
                    </Button>
                  )}
                </div>
              )}

              {/* Step 4: Deploying */}
              {step === 'deploying' && (
                <div className="flex flex-col items-center justify-center py-12">
                  <Icon name="loader" className="w-8 h-8 animate-spin text-on-surface-variant mb-3" />
                  <p className="text-sm font-medium text-on-surface">
                    {deployAction === 'update' ? 'Updating rule on' : 'Creating alert on'} {selectedIntegration?.name}...
                  </p>
                  <p className="text-xs text-on-surface-variant mt-1">
                    {ruleName}
                  </p>
                </div>
              )}

              {/* Step 5: Result, when the update was refused to protect a newer change */}
              {step === 'result' && deployResult?.productionChanged && selectedIntegration && boundBinding && (
                <div className="space-y-4">
                  <button
                    onClick={backToConnections}
                    className="flex items-center gap-1.5 text-xs font-medium text-on-surface-variant transition-colors hover:text-on-surface"
                  >
                    <Icon name="arrow-left" className="h-3.5 w-3.5" />
                    {selectedIntegration.name}
                  </button>
                  <ProductionChangedStop
                    integration={selectedIntegration}
                    bindingId={boundBinding.id}
                    changesSaved={deployResult.productionChanged.changesSaved}
                    onReview={() => setReviewingChange(true)}
                    onSiemChanged={onDeployFailed}
                    // Loads the comparison again, so the deploy never reuses the refused revision.
                    onContinue={() => handleSelectIntegration(selectedIntegration)}
                    onClose={onClose}
                  />
                </div>
              )}

              {/* Step 5: Result */}
              {step === 'result' && deployResult && !deployResult.productionChanged && (
                <div className="space-y-4">
                  {/* Success */}
                  {deployResult.success && (
                    <div className={`rounded-xl border px-3.5 py-3 ${verificationPending
                      ? 'border-outline-variant bg-surface-container-high'
                      : 'border-ext-green/30 bg-ext-green-container/40'}`}>
                      <div className="flex items-center gap-2 mb-3">
                        <Icon name={verificationPending ? 'clock' : 'check-circle'} className="h-4 w-4 mt-0.5 flex-shrink-0" />
                        <span className="text-sm font-medium text-on-surface">
                          {verificationPending ? 'Accepted — verification pending'
                            : deployResult.autoUpgraded || deployResult.autoRetried === '409_to_update'
                            ? 'Rule Updated Successfully'
                            : deployResult.autoRetried === '404_to_create'
                            ? 'Deployed Successfully'
                            : deployAction === 'update'
                            ? 'Rule Updated Successfully'
                            : 'Deployed Successfully'}
                        </span>
                      </div>

                      {verificationPending && (
                        <p className="text-xs text-on-surface-variant ml-6 mb-3">
                          {verification?.message || 'Microsoft accepted the rule. Refresh the Defender rule list later to confirm visibility.'}
                        </p>
                      )}

                      {/* Auto-retry notice */}
                      {deployResult.autoRetried === '409_to_update' && (
                        <div className="flex items-start gap-2 rounded-xl border border-outline-variant bg-surface-container-high/50 px-3.5 py-2.5 mb-3 ml-6">
                          <Icon name="info" className="h-3.5 w-3.5 text-on-surface-variant mt-0.5 flex-shrink-0" />
                          <p className="text-[11px] leading-relaxed text-on-surface-variant">
                            A rule with this name already existed in {selectedIntegration?.name} — it was updated instead of creating a duplicate.
                          </p>
                        </div>
                      )}
                      {deployResult.autoRetried === '404_to_create' && (
                        <div className="flex items-start gap-2 rounded-xl border border-outline-variant bg-surface-container-high/50 px-3.5 py-2.5 mb-3 ml-6">
                          <Icon name="info" className="h-3.5 w-3.5 text-on-surface-variant mt-0.5 flex-shrink-0" />
                          <p className="text-[11px] leading-relaxed text-on-surface-variant">
                            The existing rule was not found in {selectedIntegration?.name} — a new rule was created.
                          </p>
                        </div>
                      )}

                      {deployResult.record && (
                        <div className="ml-7 space-y-1.5 text-xs">
                          <div className="flex items-center gap-2">
                            <span className="text-on-surface-variant w-20">Rule</span>
                            <span className="text-on-surface font-medium truncate">{ruleName}</span>
                          </div>
                          <div className="flex items-center gap-2">
                            <span className="text-on-surface-variant w-20">Target</span>
                            <span className="text-on-surface">{selectedIntegration?.name}</span>
                          </div>
                          <div className="flex items-center gap-2">
                            <span className="text-on-surface-variant w-20">Action</span>
                            <span className="text-on-surface">
                              {deployResult.autoUpgraded || deployResult.autoRetried === '409_to_update' || deployAction === 'update'
                                ? 'Updated existing alert'
                                : 'Created as new alert'}
                            </span>
                          </div>
                          {deployResult.record.vendor_rule_id && (
                            <div className="flex items-center gap-2">
                              <span className="text-on-surface-variant w-20">Vendor ID</span>
                              <code className="bg-surface-container-highest px-1.5 py-0.5 rounded text-on-surface text-[11px] truncate max-w-[200px]">
                                {deployResult.record.vendor_rule_id}
                              </code>
                              <button
                                onClick={() => handleCopyVendorId(deployResult.record!.vendor_rule_id!)}
                                className="p-0.5 rounded hover:bg-surface-container-high transition-colors"
                                title="Copy vendor rule ID"
                              >
                                <Icon name={vendorIdCopied ? 'check' : 'copy'} className="w-3 h-3 text-on-surface-variant" />
                              </button>
                            </div>
                          )}
                          {deployResult.record.duration_ms != null && (
                            <div className="flex items-center gap-2">
                              <span className="text-on-surface-variant w-20">Duration</span>
                              <span className="text-on-surface">{deployResult.record.duration_ms}ms</span>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}

                  {/* Failure */}
                  {!deployResult.success && (
                    <div className="rounded-xl border border-error/30 bg-error-container/40 px-3.5 py-3">
                      <div className="flex items-center gap-2 mb-2">
                        <Icon name="x-circle" className="h-4 w-4 text-error mt-0.5 flex-shrink-0" />
                        <span className="text-sm font-medium text-on-surface">Deployment Failed</span>
                      </div>
                      <p className="text-xs text-on-surface-variant ml-6 mt-1">
                        {deployResult.error}
                      </p>
                      {deployResult.errorGuidance && (
                        <div className="flex items-start gap-2 rounded-xl border border-outline-variant bg-surface-container-high/50 px-3.5 py-2.5 mt-3 ml-6">
                          <Icon name="info" className="h-3.5 w-3.5 text-on-surface-variant mt-0.5 flex-shrink-0" />
                          <p className="text-[11px] leading-relaxed text-on-surface-variant">
                            {deployResult.errorGuidance}
                          </p>
                        </div>
                      )}
                    </div>
                  )}

                  {/* Action buttons */}
                  <div className="flex gap-2">
                    {!deployResult.success && (
                      <Button
                        onClick={handleRetry}
                        variant="filled"
                        color="primary"
                        fullWidth
                        leadingIcon="refresh-cw"
                      >
                        Try Again
                      </Button>
                    )}
                    {deployResult.success && (
                      <Button
                        onClick={handleViewDeployments}
                        variant="outlined"
                        color="primary"
                        fullWidth
                        leadingIcon="list"
                      >
                        View Deployments
                      </Button>
                    )}
                    <Button
                      onClick={onClose}
                      variant="text"
                      color="surface"
                      fullWidth
                    >
                      Close
                    </Button>
                  </div>
                </div>
              )}
            </>
          )}
    </Modal>
  );
};
