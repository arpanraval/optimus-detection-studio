import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.39.3';
import type { Json } from './native-siem-model.ts';

interface AttackObject { mitre_id: string; name: string; stix_id: string }

const REFERENCE = 'https://attack.mitre.org';
/** ATT&CK renamed this tactic; libraries mapped before that still carry the old name. */
const RENAMED_TACTICS: Record<string, string> = { 'defense evasion': 'TA0005' };

/** Library ATT&CK mapping -> Elastic's `threat`, with each technique under a tactic it belongs to. */
export async function elasticThreat(db: SupabaseClient, tactics: unknown, techniqueIds: unknown): Promise<Json[]> {
  const strings = (value: unknown) => (Array.isArray(value) ? value : [])
    .filter((entry): entry is string => typeof entry === 'string' && !!entry.trim()).map(entry => entry.trim());
  const requested = strings(tactics);
  const ids = [...new Set(strings(techniqueIds).map(id => id.toUpperCase()).filter(id => /^T\d{4}(\.\d{3})?$/.test(id)))];
  if (!requested.length && !ids.length) return [];
  const rows = async <T>(query: PromiseLike<{ data: unknown; error: unknown }>): Promise<T[]> => {
    const { data, error } = await query;
    if (error) throw new Error('Could not read the ATT&CK mapping for this rule');
    return (data ?? []) as T[];
  };

  const columns = 'mitre_id,name,stix_id';
  const parents = [...new Set(ids.map(id => id.split('.')[0]))];
  const [allTactics, techniques] = await Promise.all([
    rows<AttackObject>(db.from('mitre_objects').select(columns).like('mitre_id', 'TA%')),
    ids.length ? rows<AttackObject>(db.from('mitre_objects').select(columns).in('mitre_id', [...new Set([...parents, ...ids])])) : [],
  ]);
  const links = techniques.length ? await rows<{ technique_stix_id: string; tactic_stix_id: string }>(
    db.from('mitre_technique_tactics').select('technique_stix_id,tactic_stix_id')
      .in('technique_stix_id', techniques.map(row => row.stix_id))) : [];

  const chosen = new Map<string, AttackObject>();
  for (const label of requested) {
    const id = RENAMED_TACTICS[label.toLowerCase()] ?? label.toUpperCase();
    const tactic = allTactics.find(row => row.mitre_id === id || row.name.toLowerCase() === label.toLowerCase());
    if (tactic) chosen.set(tactic.stix_id, tactic);
  }

  const placed = new Map<string, Json[]>();
  for (const parentId of parents) {
    const parent = techniques.find(row => row.mitre_id === parentId);
    if (!parent) continue;
    const own = links.filter(link => link.technique_stix_id === parent.stix_id).map(link => link.tactic_stix_id);
    let targets = own.filter(stixId => chosen.has(stixId));
    if (!targets.length) {
      const tactic = allTactics.find(row => row.stix_id === own[0]);
      if (!tactic) continue;
      chosen.set(tactic.stix_id, tactic);
      targets = [tactic.stix_id];
    }
    const entry = (row: AttackObject) => ({
      id: row.mitre_id, name: row.name, reference: `${REFERENCE}/techniques/${row.mitre_id.replace('.', '/')}/`,
    });
    const subtechnique = techniques.filter(row => row.mitre_id.startsWith(`${parentId}.`)).map(entry);
    const technique = { ...entry(parent), ...(subtechnique.length ? { subtechnique } : {}) };
    for (const stixId of targets) placed.set(stixId, [...(placed.get(stixId) ?? []), technique]);
  }

  return [...chosen.values()].map(tactic => ({
    framework: 'MITRE ATT&CK',
    tactic: { id: tactic.mitre_id, name: tactic.name, reference: `${REFERENCE}/tactics/${tactic.mitre_id}/` },
    technique: placed.get(tactic.stix_id) ?? [],
  }));
}
