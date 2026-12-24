// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { elasticThreat } from '../siem-elastic-attack';
import { elasticCreate, elasticRuleKind, elasticUntrackedUpdate, elasticUpdate } from '../siem-elastic-writes';
import { applySchedule, schedulingFields } from '../siem-rule-editing';
import { applyNativeMutation } from '../native-siem-service';
import { IMPORT_READERS } from '../siem-readers/import-readers';
import { contentHash, type Json, type NativeOperation } from '../native-siem-model';
import { providerScope } from '../siem-providers';

describe('new Elastic rules', () => {
  it.each([
    ['Kuery', 'query', 'kuery'], ['Lucene', 'query', 'lucene'], ['EQL', 'eql', 'eql'], ['ES|QL', 'esql', 'esql'], ['ESQL', 'esql', 'esql'],
  ])('derives the rule type from a %s query', (language, type, vendorLanguage) => {
    // The dialog's stale type must not decide this: an EQL query sent as Lucene never matches.
    expect(elasticCreate('r', 'q', language, { type: 'query', language: 'lucene' }, [])).toMatchObject({ type, language: vendorLanguage });
  });

  it('refuses languages the detection engine cannot run, including Kusto KQL', () => {
    for (const language of ['KQL', 'Elasticsearch DSL', '', undefined]) expect(() => elasticRuleKind(language)).toThrow(/Kuery, Lucene, EQL/);
  });

  it.each([
    ['Critical', 'critical', 99], ['High', 'high', 73], ['Medium', 'medium', 47], ['Low', 'low', 21], ['Informational', 'low', 21],
  ])('sends %s in the form Elastic accepts', (severity, expected, risk) => {
    expect(elasticCreate('r', 'q', 'Kuery', { severity }, [])).toMatchObject({ severity: expected, risk_score: risk });
  });

  it('starts disabled unless asked, and carries our own identity', () => {
    expect(elasticCreate('optimus-1', 'q', 'Kuery', {}, [])).toMatchObject({ rule_id: 'optimus-1', enabled: false });
    expect(elasticCreate('optimus-1', 'q', 'Kuery', { enabled: true }, [])).toMatchObject({ enabled: true });
  });

  it('keeps a risk score of zero, rejects one out of range, and sends no index for ES|QL', () => {
    expect(elasticCreate('r', 'q', 'Kuery', { riskScore: 0 }, [])).toMatchObject({ risk_score: 0 });
    expect(() => elasticCreate('r', 'q', 'Kuery', { riskScore: 101 }, [])).toThrow(/0 to 100/);
    expect(elasticCreate('r', 'FROM logs-*', 'ESQL', { index: ['a'] }, [])).not.toHaveProperty('index');
    expect(elasticCreate('r', 'q', 'Kuery', { index: [' logs-a ', ''] }, [])).toMatchObject({ index: ['logs-a'] });
  });
});

describe('updating a rule Optimus does not track', () => {
  it('never sends state, schedule or tuning owned by the SIEM team', () => {
    const body = elasticUntrackedUpdate({ rule_id: 'r', type: 'query' }, 'q', 'Kuery', { enabled: true, interval: '1h', index: ['x'] }, []);
    for (const key of ['enabled', 'interval', 'from', 'index', 'tags', 'max_signals', 'threat', 'type']) expect(body).not.toHaveProperty(key);
  });
  it('refuses to turn one rule type into another but allows a threshold query', () => {
    expect(() => elasticUntrackedUpdate({ rule_id: 'r', type: 'eql' }, 'q', 'Kuery', {}, [])).toThrow(/needs a new rule/);
    expect(elasticUntrackedUpdate({ rule_id: 'r', type: 'threshold' }, 'q', 'Lucene', {}, [])).toMatchObject({ language: 'lucene' });
  });
});

describe('ATT&CK mapping', () => {
  const objects = [
    { mitre_id: 'TA0002', name: 'Execution', stix_id: 'exec' }, { mitre_id: 'TA0005', name: 'Stealth', stix_id: 'stealth' },
    { mitre_id: 'TA0003', name: 'Persistence', stix_id: 'persist' },
    { mitre_id: 'T1059', name: 'Command and Scripting Interpreter', stix_id: 't1059' },
    { mitre_id: 'T1059.001', name: 'PowerShell', stix_id: 't1059-1' }, { mitre_id: 'T1053', name: 'Scheduled Task/Job', stix_id: 't1053' },
  ];
  const links = [['t1059', 'exec'], ['t1059-1', 'exec'], ['t1053', 'exec'], ['t1053', 'persist']]
    .map(([technique_stix_id, tactic_stix_id]) => ({ technique_stix_id, tactic_stix_id }));
  const db = (error: unknown = null) => ({ from: (table: string) => ({ select: () => ({
    like: async () => ({ data: objects.filter(o => o.mitre_id.startsWith('TA')), error }),
    in: async (column: string, values: string[]) => ({ error, data: table === 'mitre_objects'
      ? objects.filter(o => values.includes(o.mitre_id)) : links.filter(l => values.includes(l[column as 'technique_stix_id'])) }),
  }) }) }) as never;

  it('nests a sub-technique under its parent and tactic', async () => {
    expect(await elasticThreat(db(), ['Execution'], ['T1059.001'])).toEqual([{
      framework: 'MITRE ATT&CK', tactic: { id: 'TA0002', name: 'Execution', reference: 'https://attack.mitre.org/tactics/TA0002/' },
      technique: [{ id: 'T1059', name: 'Command and Scripting Interpreter', reference: 'https://attack.mitre.org/techniques/T1059/',
        subtechnique: [{ id: 'T1059.001', name: 'PowerShell', reference: 'https://attack.mitre.org/techniques/T1059/001/' }] }],
    }]);
  });
  it('uses the technique\'s own tactic when the listed one does not contain it', async () => {
    const threat = await elasticThreat(db(), ['Defense Evasion'], ['T1053']) as Array<{ tactic: { id: string }; technique: unknown[] }>;
    expect(threat.map(t => [t.tactic.id, t.technique.length])).toEqual([['TA0005', 0], ['TA0002', 1]]);
  });
  it('returns nothing for an unmapped rule and never hides a failed lookup', async () => {
    expect(await elasticThreat(db(), [], null)).toEqual([]);
    await expect(elasticThreat(db({ message: 'down' }), ['Execution'], [])).rejects.toThrow(/ATT&CK/);
  });
});

describe('tracked Elastic rules', () => {
  const config = { host: 'kibana.example.test', port: 5601, spaceId: 'default' };
  const rule: Record<string, Json> = {
    id: 'object-1', rule_id: 'rule-1', type: 'query', language: 'lucene', name: 'Rule', description: 'D', query: 'a:b', enabled: false,
    severity: 'critical', risk_score: 99, interval: '5m', from: 'now-6m', index: ['logs-*'], filters: [{ meta: 1 }], immutable: false,
    actions: [{ id: 'page-oncall' }], exceptions_list: [{ list_id: 'x' }], threat: [], revision: 1, version: 1, updated_at: 'then',
  };

  async function run(operation: NativeOperation, options: { local?: object; desired?: object; drifted?: boolean; ignoreWrites?: boolean } = {}) {
    let raw: Record<string, Json> | null = structuredClone(rule);
    const read = await IMPORT_READERS.elastic!.readRule(async () => raw as never, config, 'rule-1');
    if (read.status !== 'ok') throw new Error(read.error);
    const remote = read.content, hash = await contentHash(remote);
    if (options.drifted) raw = { ...raw, query: 'changed:meanwhile' };
    const binding = { id: 'binding', integration_id: 'connection', detection_id: 'detection', provider: 'elastic',
      provider_scope: providerScope('elastic', config), vendor_rule_id: 'rule-1', selected_query_id: 'selected', query_language: 'Lucene',
      desired_content: { ...remote, ...options.desired }, baseline_snapshot_id: 's', latest_remote_snapshot_id: 's',
      binding_status: 'active', availability: 'present' };
    const tables: Record<string, unknown> = {
      integrations: { id: 'connection', provider: 'elastic', config, status: 'connected' }, siem_rule_bindings: binding,
      siem_remote_rules: [{ rule_family: 'query' }], siem_rule_snapshots: [{ id: 's', content: remote, content_hash: hash }],
      detections: { id: 'detection', version: 3, name: 'Rule', description: 'D', severity: 'Critical',
        queries: [{ id: 'selected', language: 'Lucene', query: 'a:b' }], ...options.local },
    };
    const from = (table: string) => {
      const chain: Record<string, unknown> = {};
      for (const method of ['select', 'eq', 'in', 'single']) chain[method] = () => chain;
      chain.then = (resolve: (r: unknown) => void) => resolve({ data: tables[table], error: null });
      return chain;
    };
    const rpc = vi.fn(async (name: string) => ({ data: name === 'siem_begin_deployment' ? 'operation' : true, error: null }));
    const writes: Array<{ method: string; url: string; body: Record<string, Json> | null }> = [];
    const fetch = async (url: string, init: RequestInit) => {
      const method = init.method ?? 'GET';
      if (method !== 'GET') {
        writes.push({ method, url, body: init.body ? JSON.parse(String(init.body)) : null });
        if (!options.ignoreWrites) raw = method === 'DELETE' ? null : { ...raw!, ...writes[0].body, revision: 2, updated_at: 'now' };
        return Response.json(raw ?? {});
      }
      return raw ? Response.json(raw) : Response.json({ message: 'rule_id: "rule-1" not found', status_code: 404 }, { status: 404 });
    };
    const result = applyNativeMutation({ db: { from, rpc } as never, credentials: async () => ({}),
      token: { elastic: async () => ({ Authorization: 'ApiKey test', 'kbn-xsrf': 'true' }) } as never,
      fetch, writesEnabled: true, wait: async () => {} },
    { bindingId: 'binding', operation, expectedHash: hash, expectedVersion: 3 }, 'owner');
    return { result, writes, rpc, remote };
  }

  it('sends only reviewed fields and records the verified result', async () => {
    const { result, writes, rpc } = await run('update', {
      local: { severity: 'High', queries: [{ id: 'selected', language: 'Lucene', query: 'a:c' }] } });
    await result;
    expect(writes).toEqual([{ method: 'PATCH', url: expect.stringMatching(/\/api\/detection_engine\/rules$/),
      body: { rule_id: 'rule-1', name: 'Rule', description: 'D', query: 'a:c', severity: 'high', interval: '5m', from: 'now-6m' } }]);
    expect(rpc).toHaveBeenCalledWith('siem_finish_deployment', expect.objectContaining({ p_operation: 'operation' }));
  });

  it('toggles with one field so nothing else can be reverted', async () => {
    const { result, writes } = await run('enable');
    await result;
    expect(writes.map(w => w.body)).toEqual([{ rule_id: 'rule-1', enabled: true }]);
  });

  it('deletes by rule_id and records it only once Elastic no longer has the rule', async () => {
    const { result, writes, rpc } = await run('delete');
    await result;
    expect(writes[0]).toMatchObject({ method: 'DELETE', url: expect.stringContaining('rules?rule_id=rule-1') });
    expect(rpc).toHaveBeenCalledWith('siem_finish_deployment', expect.objectContaining({ p_content: null, p_hash: null }));

    const kept = await run('delete', { ignoreWrites: true });
    await expect(kept.result).rejects.toThrow(/could not be verified/);
    expect(kept.rpc).toHaveBeenCalledWith('siem_fail_deployment', expect.objectContaining({ p_uncertain: true }));
  });

  it.each(['update', 'enable', 'delete'] as const)('refuses to %s a rule that changed since the review', async operation => {
    const { result, writes } = await run(operation, { drifted: true, local: operation === 'update' ? { severity: 'High' } : {} });
    await expect(result).rejects.toThrow(/changed since review/);
    expect(writes).toEqual([]);
  });

  it('reports a write Elastic accepted but did not apply', async () => {
    const { result, rpc } = await run('update', { local: { severity: 'High' }, ignoreWrites: true });
    await expect(result).rejects.toThrow(/readback differs/);
    expect(rpc).toHaveBeenCalledWith('siem_fail_deployment', expect.objectContaining({ p_uncertain: true }));
  });

  it('rejects settings Elastic cannot hold before writing', async () => {
    const { remote } = await run('enable');
    expect(() => elasticUpdate(rule, { ...remote, severity: 'Informational' })).toThrow(/Critical, High/);
    expect(() => elasticUpdate(rule, { ...remote, config: { ...remote.config, interval: 'PT5M' } })).toThrow(/5m/);
  });

  it('edits the schedule and search window in place', async () => {
    const { remote } = await run('enable');
    expect(schedulingFields(remote)).toMatchObject({ schedule: '5m', lookback: 'now-6m', scheduleEditable: true, lookbackEditable: true, outcomeEditable: false });
    expect(applySchedule(remote, { schedule: '10m', lookback: 'now-15m' })).toEqual({ ...remote.config, interval: '10m', from: 'now-15m' });
  });
});
