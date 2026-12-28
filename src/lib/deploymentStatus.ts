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

/** True while a rule Optimus deployed is still in a SIEM, going by each rule's last change. */
export function isStillDeployed(records: DeploymentRecord[]): boolean {
  const lastAction = new Map<string, string>();
  for (const record of [...records].sort((a, b) => a.created_at.localeCompare(b.created_at))) {
    if (!record.vendor_rule_id) continue;
    const rule = `${record.integration_id}:${record.vendor_rule_id}`;
    if (record.status === 'success') lastAction.set(rule, record.action);
    else if (record.status === 'rolled_back') lastAction.set(rule, 'delete');
  }
  return [...lastAction.values()].some((action) => action !== 'delete');
}
