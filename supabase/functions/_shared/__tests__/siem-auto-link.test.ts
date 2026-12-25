// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { processNativeSync } from '../native-siem-service';
import { planOwnDeploymentLinks } from '../siem-auto-link';
import { providerScope } from '../siem-providers';

const RULE = 'optimus-rule-1';
const QUERY = 'process.name: "powershell.exe"';
const CONFIG = { host: 'kb.example.test', port: 443 };
const SCOPE = providerScope('elastic', CONFIG);
type Row = Record<string, unknown>;

const created = (over: Row = {}): Row => ({ vendor_rule_id: RULE, detection_id: 'd1', action: 'create',
  status: 'success', integration_id: 'connection', created_at: '2026-01-01T00:00:00Z', ...over });
const detection = (over: Row = {}): Row => ({ id: 'd1', user_id: 'owner', version: 4, library_type: 'production',
  queries: [{ id: 'q1', language: 'Kuery', query: QUERY }], ...over });

/** A tiny in-memory PostgREST: filters really apply, so a missing filter shows up as a wrong link. */
function fixture(over: { history?: Row[]; detections?: Row[]; bindings?: Row[]; writesEnabled?: boolean;
  linkError?: boolean } = {}) {
  const run = { id: 'run', kind: 'inventory', actor_id: 'owner', integration_id: 'connection', provider_scope: SCOPE,
    phase: 'hydration', cursor_offset: 0, lease_token: 'lease', attempts: 0 };
  const tables: Record<string, Row[]> = {
    integrations: [{ id: 'connection', user_id: 'owner', provider: 'elastic', config: CONFIG }],
    siem_sync_items: [{ run_id: 'run', status: 'pending', vendor_rule_id: RULE }],
    deployment_history: over.history ?? [created()],
    detections: over.detections ?? [detection()],
    siem_rule_bindings: over.bindings ?? [],
    siem_remote_rules: [{ vendor_rule_id: RULE, integration_id: 'connection', provider_scope: SCOPE,
      latest_snapshot_id: 'snapshot-1' }],
    siem_sync_runs: [run],
  };
  const from = vi.fn((table: string) => {
    let rows = [...(tables[table] ?? [])], single = false;
    const query: Record<string, unknown> = {};
    for (const method of ['select', 'order', 'limit', 'update', 'is']) query[method] = () => query;
    query.eq = (column: string, value: unknown) => {
      rows = rows.filter(row => !(column in row) || row[column] === value); return query; };
    query.in = (column: string, values: unknown[]) => { rows = rows.filter(row => values.includes(row[column])); return query; };
    query.single = () => { single = true; return query; };
    query.then = (resolve: (result: unknown) => void) => resolve({ data: single ? rows[0] : rows, error: null });
    return query;
  });
  const order: string[] = [];
  const rpc = vi.fn(async (name: string, _args?: Row) => {
    order.push(name);
    if (name === 'siem_link_existing' && over.linkError) return { data: null, error: { message: 'changed meanwhile' } };
    return { data: name === 'siem_claim_sync' ? [run] : name === 'siem_can_import' ? true : null, error: null };
  });
  const fetch = vi.fn(async () => new Response(JSON.stringify({ id: 'saved-object', rule_id: RULE, name: 'Rule', description: '',
    type: 'query', language: 'kuery', query: QUERY, severity: 'high', risk_score: 73, enabled: false, interval: '5m',
    from: 'now-6m', index: ['logs-*'], threat: [], immutable: false })));
  const auth = vi.fn(async () => ({ Authorization: 'ApiKey fixture' }));
  return { order, rpc, tables, deps: { db: { from, rpc } as never, credentials: vi.fn(async () => ({ apiKey: 'fixture' })),
    token: { elastic: auth } as never, fetch, writesEnabled: over.writesEnabled ?? true } };
}
const links = (rpc: ReturnType<typeof fixture>['rpc']) => rpc.mock.calls.filter(([name]) => name === 'siem_link_existing');

describe('linking rules Optimus deployed', () => {
  it('links a fetched rule to the detection it was deployed from, after recording it', async () => {
    const { deps, rpc, order } = fixture();
    await processNativeSync(deps);
    expect(links(rpc)).toEqual([['siem_link_existing', { p_actor: 'owner', p_integration: 'connection',
      p_vendor_rule_id: RULE, p_detection: 'd1', p_query_id: 'q1', p_detection_version: 4, p_snapshot: 'snapshot-1' }]]);
    expect(order.indexOf('siem_link_existing')).toBeGreaterThan(order.indexOf('siem_commit_inventory_chunk'));
  });

  it.each<[string, Parameters<typeof fixture>[0]]>([
    ['Optimus did not create it', { history: [created({ action: 'update' })] }],
    ['the deployment failed', { history: [created({ status: 'failed' })] }],
    ['it was deleted from Optimus afterwards', { history: [created(), created({ action: 'delete', created_at: '2026-01-02T00:00:00Z' })] }],
    ['two detections were deployed as this rule', { history: [created(), created({ detection_id: 'd2', action: 'update' })],
      detections: [detection(), detection({ id: 'd2' })] }],
    ['the detection has another live rule here', { history: [created(), created({ vendor_rule_id: 'optimus-rule-2' })] }],
    ['the query in the SIEM differs from the library', { detections: [detection({ queries: [{ id: 'q1', language: 'Kuery', query: 'other' }] })] }],
    ['two library queries match', { detections: [detection({ queries: ['q1', 'q2'].map(id => ({ id, language: 'Kuery', query: QUERY })) })] }],
    ['the detection is not in the production library', { detections: [detection({ library_type: 'development' })] }],
    ['the detection belongs to someone else', { detections: [detection({ user_id: 'other' })] }],
    ['the rule is already linked or archived', { bindings: [{ integration_id: 'connection', vendor_rule_id: RULE, detection_id: 'd9' }] }],
    ['the detection is already linked here', { bindings: [{ integration_id: 'connection', vendor_rule_id: 'r9', detection_id: 'd1' }] }],
    ['tracked updates are turned off', { writesEnabled: false }],
  ])('leaves the rule for manual matching when %s', async (_name, options) => {
    const { deps, rpc } = fixture(options);
    await processNativeSync(deps);
    expect(rpc).toHaveBeenCalledWith('siem_commit_inventory_chunk', expect.anything());
    expect(links(rpc)).toEqual([]);
  });

  it.each(['splunk', 'chronicle'])('never links %s rules, which Optimus cannot update once linked', async provider => {
    const { deps } = fixture();
    const family = provider === 'splunk' ? 'correlation_search' : 'yara_l';
    await expect(planOwnDeploymentLinks(deps.db, { actor_id: 'owner', integration_id: 'connection', provider_scope: SCOPE },
      provider, true, [{ id: RULE, family, content: { query: QUERY } }])).resolves.toEqual([]);
  });

  it('links the newer rule when an earlier one was deleted', async () => {
    const { deps, rpc } = fixture({ history: [created({ vendor_rule_id: 'old' }),
      created({ vendor_rule_id: 'old', action: 'delete', created_at: '2026-01-02T00:00:00Z' }),
      created({ created_at: '2026-01-03T00:00:00Z' })] });
    await processNativeSync(deps);
    expect(links(rpc)).toHaveLength(1);
  });

  it('keeps the fetch successful when a link is refused', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { deps, rpc } = fixture({ linkError: true });
    await expect(processNativeSync(deps)).resolves.toEqual({ processed: true });
    expect(links(rpc)).toHaveLength(1);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});
