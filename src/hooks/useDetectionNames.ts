import { useEffect, useMemo, useState } from 'react';
import { supabase } from '../lib/supabaseClient';
import type { DeploymentRecord } from '../types';

type NamedRecord = Pick<DeploymentRecord, 'detection_id' | 'rule_config'>;

/** Names for deployment records, which only store the detection's id. A detection that is no longer in the
 *  library keeps the name it was deployed with, and the short id is the last resort. */
export function useDetectionNames(records: NamedRecord[]): (record: NamedRecord) => string {
  const [names, setNames] = useState<ReadonlyMap<string, string>>(() => new Map());
  const key = useMemo(() => [...new Set(records.map((record) => record.detection_id))].sort().join(','), [records]);

  useEffect(() => {
    if (!key) return;
    let current = true;
    void supabase
      .from('detections')
      .select('id, name')
      .in('id', key.split(','))
      .then(({ data }) => {
        if (current && data) setNames(new Map(data.map(({ id, name }) => [id, name])));
      });
    return () => { current = false; };
  }, [key]);

  return (record) => {
    const deployedAs = (record.rule_config as { name?: unknown } | null)?.name;
    return names.get(record.detection_id)
      || (typeof deployedAs === 'string' && deployedAs)
      || record.detection_id.slice(0, 8);
  };
}
