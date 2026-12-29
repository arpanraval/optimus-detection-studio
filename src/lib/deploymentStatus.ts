import type { DeploymentRecord } from '../types';

/** What a deployment record tells the reader. `stopped` is not a stored status. */
export type DeploymentOutcome = DeploymentRecord['status'] | 'stopped';

/**
 * A change that was refused before anything was written is stored as `failed`, with
 * `verification: 'not_applied'`. The rule in the SIEM is as it was, so it reads as "Stopped".
 * `unverified` (sent, outcome unknown) stays a failure: it has to be checked before a retry.
 */
export function deploymentOutcome(record: Pick<DeploymentRecord, 'status' | 'response'>): DeploymentOutcome {
  return record.status === 'failed' && record.response?.verification === 'not_applied' ? 'stopped' : record.status;
}

/** `rolled_back` is set on a rule's records when the rule is deleted from the SIEM. */
export const DEPLOYMENT_OUTCOME_LABELS: Record<DeploymentOutcome, string> = {
  pending: 'Pending',
  in_progress: 'In progress',
  success: 'Success',
  failed: 'Failed',
  stopped: 'Stopped',
  rolled_back: 'Deleted',
};

/** How many rules Optimus deployed are still in a SIEM, going by each rule's last change. */
export function rulesStillDeployed(records: DeploymentRecord[]): number {
  const lastAction = new Map<string, string>();
  for (const record of [...records].sort((a, b) => a.created_at.localeCompare(b.created_at))) {
    if (!record.vendor_rule_id) continue;
    const rule = `${record.integration_id}:${record.vendor_rule_id}`;
    if (record.status === 'success') lastAction.set(rule, record.action);
    else if (record.status === 'rolled_back') lastAction.set(rule, 'delete');
  }
  return [...lastAction.values()].filter((action) => action !== 'delete').length;
}

export function isStillDeployed(records: DeploymentRecord[]): boolean {
  return rulesStillDeployed(records) > 0;
}

/** Failures older than this are history, not something to act on. The History tab still lists them. */
export const RECENT_DAYS = 30;

export function isRecent(record: Pick<DeploymentRecord, 'created_at'>, now = Date.now()): boolean {
  return now - new Date(record.created_at).getTime() <= RECENT_DAYS * 86_400_000;
}

export interface DeploymentStats {
  rulesDeployed: number;
  /** In the last RECENT_DAYS days. */
  recentFailures: number;
  /** Percentage of the recent changes that went through, or null without any. A stopped change is neither. */
  successRate: number | null;
  lastDeployedAt: string | null;
}

/** The numbers of one connection. Both SIEM pages use these, so they cannot disagree. */
export function deploymentStats(records: DeploymentRecord[], now = Date.now()): DeploymentStats {
  const recent = records.filter((record) => isRecent(record, now)).map(deploymentOutcome);
  const recentFailures = recent.filter((outcome) => outcome === 'failed').length;
  const recentSuccesses = recent.filter((outcome) => outcome === 'success').length;
  const finished = recentFailures + recentSuccesses;
  const deployedAt = records
    .filter(({ status, action }) => status === 'success' && (action === 'create' || action === 'update'))
    .map(({ created_at }) => created_at)
    .sort();
  return {
    rulesDeployed: rulesStillDeployed(records),
    recentFailures,
    successRate: finished > 0 ? Math.round((recentSuccesses / finished) * 100) : null,
    lastDeployedAt: deployedAt.at(-1) ?? null,
  };
}
