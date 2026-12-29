import { describe, expect, it } from 'vitest';
import { deploymentOutcome, deploymentStats, isStillDeployed } from '../deploymentStatus';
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

describe('the numbers of one connection', () => {
  const now = Date.parse('2026-12-29T00:00:00Z');
  const rule = (id: string, over: Partial<DeploymentRecord>) =>
    ({ ...record(1, 'create'), vendor_rule_id: id, created_at: '2026-12-20T00:00:00Z', ...over }) as DeploymentRecord;

  it('counts rules that are still in the SIEM, not every rule ever touched', () => {
    expect(deploymentStats([
      rule('a', {}), rule('a', { action: 'update', created_at: '2026-12-21T00:00:00Z' }),
      rule('b', {}), rule('b', { action: 'delete', created_at: '2026-12-22T00:00:00Z' }),
      rule('c', { action: 'update' }),
    ], now)).toEqual({
      rulesDeployed: 2, recentFailures: 0, successRate: 100, lastDeployedAt: '2026-12-21T00:00:00Z',
    });
  });

  it('leaves a stopped change out of the success rate as well', () => {
    const stopped = rule('a', { action: 'update', status: 'failed', response: { verification: 'not_applied' } });
    expect(deploymentStats([rule('a', {}), stopped], now)).toMatchObject({ recentFailures: 0, successRate: 100 });
  });

  it('forgets failures after 30 days', () => {
    const old = rule('a', { status: 'failed', created_at: '2026-09-20T00:00:00Z' });
    expect(deploymentStats([old], now)).toEqual({
      rulesDeployed: 0, recentFailures: 0, successRate: null, lastDeployedAt: null,
    });
    expect(deploymentStats([old, rule('b', { status: 'failed' }), rule('c', {})], now))
      .toMatchObject({ recentFailures: 1, successRate: 50 });
  });
});
