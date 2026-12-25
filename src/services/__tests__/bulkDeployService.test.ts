import { describe, expect, it, vi, beforeEach } from 'vitest';
import { bulkDeploy } from '../bulkDeployService';
import { integrationService } from '../../lib/integrationService';
import type { Detection } from '../../types';

const detection = (id: string, extra: Partial<Detection> = {}): Detection => ({
  id, name: id, library_type: 'production', detectionQuery: 'x', queryLanguage: 'CQL',
  ...extra,
} as Detection);

describe('bulkDeploy and rules already tracked in a SIEM', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('reports a tracked rule as not bulk-deployable instead of overwriting it unreviewed', async () => {
    const deploy = vi.spyOn(integrationService, 'deployDetection')
      .mockResolvedValue({ vendor_rule_id: 'v9' } as never);

    const result = await bulkDeploy(
      [
        detection('tracked', {
          siem_observations: [{ binding_status: 'active', integration_id: 'i1' }],
        } as Partial<Detection>),
        detection('untracked'),
      ],
      'i1',
      () => {},
      'crowdstrike',
      {},
    );

    // Only the untracked rule reaches the vendor.
    expect(deploy).toHaveBeenCalledTimes(1);
    expect(deploy.mock.calls[0][0]).toMatchObject({ detectionId: 'untracked' });
    expect(result.succeeded.map(r => r.id)).toEqual(['untracked']);
    expect(result.failed).toEqual([{
      id: 'tracked',
      name: 'tracked',
      error: 'Already tracked in a SIEM — open its production comparison and deploy it individually',
      retryable: false,
    }]);
  });

  it('leaves an ordinary batch untouched', async () => {
    const deploy = vi.spyOn(integrationService, 'deployDetection')
      .mockResolvedValue({ vendor_rule_id: 'v9' } as never);
    const result = await bulkDeploy([detection('a'), detection('b')], 'i1', () => {}, 'crowdstrike', {});
    expect(deploy).toHaveBeenCalledTimes(2);
    expect(result.failed).toEqual([]);
  });

  it('still deploys a rule tracked on a different connection normally', async () => {
    const deploy = vi.spyOn(integrationService, 'deployDetection')
      .mockResolvedValue({ vendor_rule_id: 'v9' } as never);

    const result = await bulkDeploy(
      [
        detection('boundElsewhere', {
          siem_observations: [{ binding_status: 'active', integration_id: 'OTHER' }],
        } as Partial<Detection>),
      ],
      'i1',
      () => {},
      'crowdstrike',
      {},
    );

    expect(deploy).toHaveBeenCalledTimes(1);
    expect(deploy.mock.calls[0][0]).toMatchObject({ detectionId: 'boundElsewhere' });
    expect(result.succeeded.map(r => r.id)).toEqual(['boundElsewhere']);
    expect(result.failed).toEqual([]);
  });

  it.each([
    ['sentinel', 'KQL', 'High'],
    ['defender_xdr', 'KQL', 'high'],
    ['splunk', 'SPL', 'high'],
    ['crowdstrike', 'CQL', 80],
    ['elastic', 'EQL', 'high'],
    ['chronicle', 'YARA-L', 'high'],
  ])('sends %s the query it can run, with the detection name and severity', async (provider, language, severity) => {
    const deploy = vi.spyOn(integrationService, 'deployDetection')
      .mockResolvedValue({ vendor_rule_id: 'v9' } as never);
    const result = await bulkDeploy(
      [
        detection('two languages', {
          severity: 'High', description: 'd', mitreTactics: ['Execution'], mitreAttackIds: ['T1059'],
          queryLanguage: 'Other', detectionQuery: 'other',
          queries: [{ language: 'Other', query: 'first' }, { language, query: 'matching' }],
        } as unknown as Partial<Detection>),
      ],
      'i1', () => {}, provider, {},
    );
    expect(result.failed).toEqual([]);
    expect(deploy.mock.calls[0][0]).toMatchObject({
      query: 'matching',
      queryLanguage: language,
      ruleConfig: {
        name: 'two languages', description: 'd', severity, tactics: ['Execution'], techniques: ['T1059'],
      },
    });
  });

  it('applies shared settings to every rule without replacing what belongs to each detection', async () => {
    const deploy = vi.spyOn(integrationService, 'deployDetection')
      .mockResolvedValue({ vendor_rule_id: 'v9' } as never);
    await bulkDeploy(
      [
        detection('a', { queryLanguage: 'KQL', severity: 'Low', mitreAttackIds: ['T1001'] } as Partial<Detection>),
        detection('b', { queryLanguage: 'KQL', severity: 'Critical', mitreAttackIds: ['T1002'] } as Partial<Detection>),
      ],
      'i1', () => {}, 'sentinel',
      { enabled: true, queryFrequency: 'PT5M', name: 'shared', techniques: ['T9999'], vendorRuleId: 'x' },
    );
    const configs = deploy.mock.calls.map(call => call[0].ruleConfig as Record<string, unknown>);
    expect(configs).toMatchObject([
      { name: 'a', severity: 'Low', techniques: ['T1001'], enabled: true, queryFrequency: 'PT5M' },
      { name: 'b', severity: 'High', techniques: ['T1002'], enabled: true, queryFrequency: 'PT5M' },
    ]);
    expect(configs.some(config => 'vendorRuleId' in config)).toBe(false);
  });

  it.each([
    ['sentinel', 'KQL'],
    ['defender_xdr', 'KQL'],
    ['splunk', 'SPL'],
    ['crowdstrike', 'CQL'],
    ['elastic', 'Kuery/Lucene/EQL/ESQL'],
  ])('fails a detection with no query %s can run', async (provider, languages) => {
    const deploy = vi.spyOn(integrationService, 'deployDetection');
    const result = await bulkDeploy(
      [detection('wrong language', { queryLanguage: 'Other' } as Partial<Detection>)],
      'i1', () => {}, provider, {},
    );
    expect(deploy).not.toHaveBeenCalled();
    expect(result.failed).toMatchObject([{ id: 'wrong language', error: `No ${languages} query to deploy` }]);
  });

  it('reports progress with an offset accounting for both lab and tracked skips', async () => {
    vi.spyOn(integrationService, 'deployDetection')
      .mockResolvedValue({ vendor_rule_id: 'v9' } as never);
    const onProgress = vi.fn();

    await bulkDeploy(
      [
        detection('lab', { library_type: 'development' } as Partial<Detection>),
        detection('tracked', {
          siem_observations: [{ binding_status: 'active', integration_id: 'i1' }],
        } as Partial<Detection>),
        detection('deployable'),
      ],
      'i1',
      onProgress,
      'crowdstrike',
      {},
    );

    // 1 lab + 1 tracked skipped before the single real deploy call.
    expect(onProgress).toHaveBeenCalledWith(2, 3, 'deployable');
    expect(onProgress).toHaveBeenCalledWith(3, 3, 'Complete');
  });
});

describe('bulkDeploy’s record of deployments', () => {
  // The record lives as long as the page, so each case loads the service afresh.
  let service: typeof import('../bulkDeployService');
  let vendor: typeof integrationService;
  beforeEach(async () => {
    vi.restoreAllMocks();
    vi.resetModules();
    service = await import('../bulkDeployService');
    vendor = (await import('../../lib/integrationService')).integrationService;
  });

  const run = (ids: string[], onProgress: (done: number) => void = () => {}) =>
    service.bulkDeploy(ids.map(id => detection(id)), 'i1', onProgress, 'crowdstrike', {});
  const record = () => service.getDeploymentRecord('i1');

  it('holds the whole batch while it runs and remembers only the rules that succeeded', async () => {
    const seen: unknown[] = [];
    vi.spyOn(vendor, 'deployDetection')
      .mockResolvedValueOnce({ vendor_rule_id: 'v1' } as never)
      .mockRejectedValueOnce(new Error('Vendor write outcome unknown'));
    await run(['a', 'b'], () => seen.push({ running: record().running, deployed: [...record().deployed] }));

    expect(seen).toEqual([
      { running: [{ detectionIds: ['a', 'b'], completed: 0, total: 2 }], deployed: [] },
      { running: [{ detectionIds: ['a', 'b'], completed: 1, total: 2 }], deployed: ['a'] },
      { running: [{ detectionIds: ['a', 'b'], completed: 2, total: 2 }], deployed: ['a'] },
    ]);
    expect(record().running).toEqual([]);
    expect([...record().deployed]).toEqual(['a']);
    expect(service.getDeploymentRecord('other')).toMatchObject({ running: [], deployed: new Set() });
  });

  it('removes the running entry when the run throws', async () => {
    vi.spyOn(vendor, 'deployDetection').mockResolvedValue({ vendor_rule_id: 'v1' } as never);
    await expect(run(['a', 'b'], done => { if (done === 1) throw new Error('boom'); })).rejects.toThrow('boom');
    expect(record().running).toEqual([]);
    expect([...record().deployed]).toEqual(['a']);
  });

  it('returns the same snapshot until something changes, and tells subscribers when it does', async () => {
    vi.spyOn(vendor, 'deployDetection').mockResolvedValue({ vendor_rule_id: 'v1' } as never);
    const listener = vi.fn();
    const unsubscribe = service.subscribeDeployments(listener);
    const before = record();
    expect(record()).toBe(before);

    await run(['a']);
    const after = record();
    expect(after).not.toBe(before);
    expect(record()).toBe(after);
    expect(listener).toHaveBeenCalled();

    unsubscribe();
    listener.mockClear();
    await run(['b']);
    expect(listener).not.toHaveBeenCalled();
  });
});
