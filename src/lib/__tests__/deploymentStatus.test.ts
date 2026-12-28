import { describe, expect, it } from 'vitest';
import { deploymentOutcome, isStillDeployed } from '../deploymentStatus';
import type { DeploymentRecord } from '../../types';

const record = (at: number, action: string, status = 'success', response: Record<string, unknown> | null = null) =>
  ({ integration_id: 'i', vendor_rule_id: 'v', action, status, response, created_at: `2026-12-0${at}T00:00:00Z` }) as DeploymentRecord;

describe('deployment status', () => {
  it('separates a refused change from one with an unknown result', () => {
    expect(deploymentOutcome(record(1, 'update', 'failed', { verification: 'not_applied' }))).toBe('stopped');
    expect(deploymentOutcome(record(1, 'update', 'failed', { verification: 'unverified' }))).toBe('failed');
    expect(deploymentOutcome(record(1, 'update', 'failed'))).toBe('failed');
  });
  it('knows when a rule is still in the SIEM', () => {
    expect(isStillDeployed([record(1, 'create')])).toBe(true);
    expect(isStillDeployed([record(2, 'delete'), record(1, 'create')])).toBe(false);
    expect(isStillDeployed([record(1, 'create', 'rolled_back')])).toBe(false);
    expect(isStillDeployed([record(1, 'create', 'failed')])).toBe(false);
    expect(isStillDeployed([])).toBe(false);
  });
});
