/**
 * Bulk Deploy Service — sequential deploy orchestrator with progress tracking.
 * Wraps integrationService.deployDetection for batch operations.
 */

import { integrationService } from '../lib/integrationService';
import type { Detection } from '../types';
import { LIBRARY_PRODUCTION } from '../constants/library';
import {
  packRuleConfig,
  selectPackQuery,
  SIEM_QUERY_LANGUAGES,
  type PackDetection,
} from '../../supabase/functions/_shared/pack-deploy-policy';

export interface BulkDeployResult {
  /** `pending`: the SIEM accepted the rule but does not list it yet. */
  succeeded: { id: string; name: string; vendorRuleId?: string; pending?: boolean }[];
  failed: { id: string; name: string; error: string; retryable: boolean }[];
}

export interface RunningDeployment {
  detectionIds: string[];
  completed: number;
  total: number;
}

export interface DeploymentRecordSnapshot {
  running: readonly RunningDeployment[];
  /** Deployed successfully since the page was loaded. */
  deployed: ReadonlySet<string>;
}

// Kept outside React: a deployment keeps running after its dialog closes, and a new dialog must
// know about it. Records are replaced, never changed, so useSyncExternalStore sees each update.
const NOTHING_DEPLOYED: DeploymentRecordSnapshot = { running: [], deployed: new Set() };
const records = new Map<string, DeploymentRecordSnapshot>();
const listeners = new Set<() => void>();

export function getDeploymentRecord(integrationId: string): DeploymentRecordSnapshot {
  return records.get(integrationId) ?? NOTHING_DEPLOYED;
}

export function subscribeDeployments(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function updateRecord(integrationId: string, change: (record: DeploymentRecordSnapshot) => DeploymentRecordSnapshot) {
  records.set(integrationId, change(getDeploymentRecord(integrationId)));
  listeners.forEach(listener => listener());
}

/** A rule this connection already tracks: deploying it would update a live rule. */
export function isTrackedOn(detection: Detection, integrationId: string): boolean {
  return (detection.siem_observations || []).some(
    observation => observation.binding_status === 'active' && observation.integration_id === integrationId);
}

/**
 * Deploy an array of detections sequentially to a single integration.
 * Calls onProgress after each detection so the UI can show a live progress bar.
 */
export async function bulkDeploy(
  detections: Detection[],
  integrationId: string,
  onProgress: (completed: number, total: number, current: string) => void,
  provider: string,
  sharedConfig: Record<string, unknown>,
): Promise<BulkDeployResult> {
  const result: BulkDeployResult = { succeeded: [], failed: [] };

  let run: RunningDeployment = { detectionIds: detections.map(d => d.id), completed: 0, total: detections.length };
  updateRecord(integrationId, record => ({ ...record, running: [...record.running, run] }));
  const report = (completed: number, current: string) => {
    const previous = run;
    run = { ...run, completed };
    updateRecord(integrationId, record => ({ ...record, running: record.running.map(r => r === previous ? run : r) }));
    onProgress(completed, detections.length, current);
  };

  try {
    // Pre-filter: only Production Library detections can be deployed
    const eligible = detections.filter(d => d.library_type === LIBRARY_PRODUCTION);
    const labDetections = detections.filter(d => d.library_type !== LIBRARY_PRODUCTION);

    // A rule already tracked in a SIEM (on this connection) is an UPDATE of a live rule. The server
    // requires the revision the user reviewed before it will write one, and a batch cannot show a
    // diff — so these are reported here rather than failing opaquely per rule.
    const tracked = eligible.filter(d => isTrackedOn(d, integrationId));
    const productionDetections = eligible.filter(d => !tracked.includes(d));

    for (const d of labDetections) {
      result.failed.push({
        id: d.id,
        name: d.name || d.id,
        error: 'Detection Lab rules cannot be deployed — promote to Production first',
        retryable: false,
      });
    }

    for (const d of tracked) {
      result.failed.push({
        id: d.id,
        name: d.name || d.id,
        error: 'Already tracked in a SIEM — open its production comparison and deploy it individually',
        retryable: false,
      });
    }

    const skipped = labDetections.length + tracked.length;

    for (let i = 0; i < productionDetections.length; i++) {
      const detection = productionDetections[i];
      report(i + skipped, detection.name || detection.id);

      try {
        // The same query choice and settings as a pack deploy: a query this SIEM can run, and the
        // detection's own name, severity and MITRE values.
        const selected = selectPackQuery(detection as PackDetection, provider);
        if (!selected) throw new Error(`No ${(SIEM_QUERY_LANGUAGES[provider] ?? []).join('/')} query to deploy`);

        const deployResult = await integrationService.deployDetection({
          integrationId,
          detectionId: detection.id,
          query: selected.query,
          queryLanguage: selected.language,
          ruleConfig: packRuleConfig(detection as PackDetection, provider, sharedConfig),
        });

        const verification = deployResult?.response?.optimusVerification as { status?: string } | undefined;
        result.succeeded.push({
          id: detection.id,
          name: detection.name || detection.id,
          vendorRuleId: deployResult?.vendor_rule_id ?? undefined,
          ...(verification?.status === 'pending' ? { pending: true } : {}),
        });
        updateRecord(integrationId, record => ({ ...record, deployed: new Set(record.deployed).add(detection.id) }));
      } catch (err: any) {
        result.failed.push({
          id: detection.id,
          name: detection.name || detection.id,
          error: err.message || 'Unknown error',
          retryable: err.retryable ?? true,
        });
      }
    }

    report(detections.length, 'Complete');
    return result;
  } finally {
    updateRecord(integrationId, record => ({ ...record, running: record.running.filter(r => r !== run) }));
  }
}
