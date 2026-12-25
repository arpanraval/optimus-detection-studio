import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.39.3';
import { providerCapabilities, type Json } from './native-siem-model.ts';

interface SyncRun { actor_id: string; integration_id: string; provider_scope: string }
interface HistoryRow { vendor_rule_id: string; detection_id: string; action: string; created_at: string }
type LinkRow = Pick<HistoryRow, 'vendor_rule_id' | 'detection_id'>;
interface PlannedLink { vendorRuleId: string; detectionId: string; queryId: string; version: number }

type Result<T> = { data: T | null; error: { message: string } | null };
const rows = <T>(result: Result<T[]>): T[] => {
  if (result.error) throw new Error(result.error.message);
  return result.data ?? [];
};

/** Rows for rules that still stand: nothing recorded before a rule's latest delete counts. */
function standing(history: HistoryRow[]): HistoryRow[] {
  const deleted = new Map<string, number>();
  for (const row of history) if (row.action === 'delete') {
    deleted.set(row.vendor_rule_id, Math.max(deleted.get(row.vendor_rule_id) ?? 0, Date.parse(row.created_at)));
  }
  return history.filter(row => row.action !== 'delete' && Date.parse(row.created_at) > (deleted.get(row.vendor_rule_id) ?? 0));
}

/**
 * Finds fetched rules that Optimus itself created and that still carry the library's own query.
 *
 * Deploying a new rule records history but no binding, so these came back as "Possible library
 * match" and had to be matched by hand. Anything short of one rule, one detection and one identical
 * query is left for that manual review.
 *
 * Linking moves a rule onto the tracked update path. Where that path cannot write (Splunk,
 * Chronicle, or NATIVE_SIEM_MUTATIONS off) a link would take away the ability to update the rule,
 * so none is made.
 */
export async function planOwnDeploymentLinks(
  db: SupabaseClient, run: SyncRun, provider: string, writesEnabled: boolean, results: Array<Record<string, Json>>,
): Promise<PlannedLink[]> {
  const capabilities = providerCapabilities(provider);
  if (!writesEnabled || !capabilities.operations.includes('update')) return [];
  const remoteQuery = new Map<string, string>();
  for (const result of results) {
    const query = (result.content as { query?: Json } | undefined)?.query;
    if (typeof query === 'string' && query && capabilities.writeFamilies.includes(String(result.family))) {
      remoteQuery.set(String(result.id), query);
    }
  }
  const ids = [...remoteQuery.keys()];
  if (!ids.length) return [];

  const history = () => db.from('deployment_history').select('vendor_rule_id,detection_id,action,created_at')
    .eq('integration_id', run.integration_id).eq('status', 'success');
  const byRule = standing(rows<HistoryRow>(await history().in('vendor_rule_id', ids)));
  const detectionIds = [...new Set(byRule.filter(row => row.action === 'create').map(row => row.detection_id))];
  if (!detectionIds.length) return [];

  const bindings = () => db.from('siem_rule_bindings').select('vendor_rule_id,detection_id')
    .eq('integration_id', run.integration_id);
  const [detectionHistory, detections, boundRules, boundDetections] = await Promise.all([
    history().in('detection_id', detectionIds),
    db.from('detections').select('id,version,queries').eq('user_id', run.actor_id)
      .eq('library_type', 'production').in('id', detectionIds),
    bindings().in('vendor_rule_id', ids),
    bindings().in('detection_id', detectionIds),
  ]);
  const byDetection = standing(rows<HistoryRow>(detectionHistory));
  const linkedRules = new Set(rows<LinkRow>(boundRules).map(row => row.vendor_rule_id));
  const linkedDetections = new Set(rows<LinkRow>(boundDetections).map(row => row.detection_id));

  const planned: PlannedLink[] = [];
  for (const detection of rows<{ id: string; version: number; queries: Array<{ id?: string; query?: string }> | null }>(detections)) {
    if (linkedDetections.has(detection.id)) continue;
    const ownRules = new Set(byDetection.filter(row => row.detection_id === detection.id).map(row => row.vendor_rule_id));
    if (ownRules.size !== 1) continue;
    const [vendorRuleId] = ownRules;
    const claims = byRule.filter(row => row.vendor_rule_id === vendorRuleId);
    if (linkedRules.has(vendorRuleId) || !claims.some(row => row.action === 'create')
      || new Set(claims.map(row => row.detection_id)).size !== 1) continue;
    const matches = (detection.queries ?? []).filter(query => query.id && query.query === remoteQuery.get(vendorRuleId));
    if (matches.length !== 1) continue;
    planned.push({ vendorRuleId, detectionId: detection.id, queryId: matches[0].id!, version: detection.version });
  }
  return planned;
}

/** Runs after the fetch is committed, because a link is pinned to the snapshot that commit stored.
 *  siem_link_existing checks ownership, version and deployment evidence again under lock. */
export async function linkOwnDeployments(db: SupabaseClient, run: SyncRun, planned: PlannedLink[]): Promise<void> {
  if (!planned.length) return;
  const snapshots = new Map(rows<{ vendor_rule_id: string; latest_snapshot_id: string | null }>(
    await db.from('siem_remote_rules').select('vendor_rule_id,latest_snapshot_id')
      .eq('integration_id', run.integration_id).eq('provider_scope', run.provider_scope)
      .in('vendor_rule_id', planned.map(link => link.vendorRuleId))).map(row => [row.vendor_rule_id, row.latest_snapshot_id]));
  await Promise.all(planned.map(async link => {
    const snapshot = snapshots.get(link.vendorRuleId);
    if (!snapshot) return;
    const { error } = await db.rpc('siem_link_existing', {
      p_actor: run.actor_id, p_integration: run.integration_id, p_vendor_rule_id: link.vendorRuleId,
      p_detection: link.detectionId, p_query_id: link.queryId, p_detection_version: link.version, p_snapshot: snapshot,
    });
    if (error) console.warn(`Could not link ${link.vendorRuleId} automatically: ${error.message}`);
  }));
}

/** A link is a convenience: failing to make one must never fail the fetch it follows. */
export async function withoutFailing<T>(work: () => Promise<T>, fallback: T): Promise<T> {
  try { return await work(); } catch (error) {
    console.warn('Automatic linking skipped:', error instanceof Error ? error.message : error);
    return fallback;
  }
}
