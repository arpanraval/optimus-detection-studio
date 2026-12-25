-- Mark tracked rules that were edited in the SIEM, in the rules list and in the filter counts.
-- remote_changed: the tracked rule was edited in the SIEM. True when the latest observed content differs
-- from the agreed baseline AND from what the library would send now, which is what the comparison panel
-- compares: localContent (the detection's current name, description, severity and bound query over
-- desired_content), severity in the panel's letter case for every provider but CrowdStrike, and for
-- CrowdStrike the library's ATT&CK mapping (attackIds in native-siem-service.ts). A link without a
-- baseline, or whose bound query is gone, is never "changed". The catalog row's availability is not used:
-- only a full fetch moves it, while the binding is what the panel reads. Appended last because
-- CREATE OR REPLACE VIEW cannot reorder columns.
CREATE OR REPLACE VIEW public.siem_inventory_rows WITH (security_invoker = true) AS
SELECT r.id, r.integration_id, r.provider_scope, r.vendor_rule_id, r.rule_family, r.display_name,
       r.observed_enabled, r.availability, r.normalization_error, r.match_candidate_count,
       r.latest_snapshot_id, r.last_seen_at, r.first_seen_at,
       b.id AS binding_id, b.binding_status, b.detection_id,
       public.siem_inventory_relationship(b.binding_status, r.normalization_error,
         r.match_candidate_count) AS relationship,
       -- CASE keeps the content comparison and the detection lookup to rules with a newer snapshot.
       CASE WHEN b.binding_status = 'active' AND b.availability = 'present'
              AND b.latest_remote_snapshot_id <> b.baseline_snapshot_id THEN
         latest.content IS DISTINCT FROM baseline.content AND coalesce((
           SELECT latest.content IS DISTINCT FROM CASE WHEN attack.tactic IS NULL THEN library.content
                    ELSE jsonb_set(library.content, '{config}', coalesce(library.content->'config', '{}')
                      || jsonb_build_object('tactic', attack.tactic, 'technique', coalesce(attack.technique, '')))
                  END
             FROM public.detections d
            CROSS JOIN LATERAL (
              SELECT jsonb_agg(q) AS queries
                FROM jsonb_array_elements(CASE WHEN jsonb_typeof(d.queries) = 'array' THEN d.queries ELSE '[]' END) q
               WHERE q->>'id' = b.selected_query_id) bound
            CROSS JOIN LATERAL (
              SELECT b.desired_content || jsonb_build_object('name', d.name, 'description', d.description,
                'severity', CASE WHEN b.provider = 'crowdstrike' THEN d.severity
                                 ELSE upper(left(d.severity, 1)) || lower(substr(d.severity, 2)) END,
                'query', bound.queries->0->'query') AS content) library
            CROSS JOIN LATERAL (
              SELECT (SELECT o.mitre_id
                        FROM unnest(d."mitreTactics") WITH ORDINALITY n(name, position)
                        JOIN public.mitre_objects o ON o.name = n.name AND o.mitre_id LIKE 'TA%'
                       WHERE b.provider = 'crowdstrike'
                       ORDER BY n.position LIMIT 1) AS tactic,
                     (SELECT found.mitre_id
                        FROM unnest(d."mitreTechniques") WITH ORDINALITY n(name, position)
                       CROSS JOIN LATERAL (SELECT coalesce(
                         (SELECT t.mitre_id FROM public.mitre_techniques t WHERE t.name = n.name LIMIT 1),
                         (SELECT t.mitre_id FROM public.mitre_techniques t
                           WHERE strpos(n.name, ':') > 0 AND t.name = btrim(regexp_replace(n.name, '^.*:', ''))
                           LIMIT 1)) AS mitre_id) found
                       WHERE b.provider = 'crowdstrike' AND found.mitre_id IS NOT NULL
                       ORDER BY n.position LIMIT 1) AS technique) attack
            WHERE d.id = b.detection_id AND jsonb_array_length(bound.queries) = 1
              AND bound.queries->0->'language' IS NOT DISTINCT FROM b.desired_content->'language'
              AND jsonb_typeof(bound.queries->0->'query') = 'string'
              AND bound.queries->0->>'query' ~ '[^[:space:]]'
         ), false)
       ELSE false END AS remote_changed
  FROM public.siem_remote_rules r
  LEFT JOIN public.siem_rule_bindings b
    ON b.integration_id = r.integration_id
   AND b.provider_scope = r.provider_scope
   AND b.vendor_rule_id = r.vendor_rule_id
  LEFT JOIN public.siem_rule_snapshots baseline ON baseline.id = b.baseline_snapshot_id
  LEFT JOIN public.siem_rule_snapshots latest ON latest.id = b.latest_remote_snapshot_id;
REVOKE ALL ON public.siem_inventory_rows FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.siem_inventory_rows TO authenticated;

CREATE OR REPLACE FUNCTION public.siem_inventory_counts(p_integration uuid, p_search text DEFAULT NULL)
RETURNS TABLE(relationship text, rules bigint) LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = public AS $$
  SELECT v.relationship, count(*)
    FROM siem_inventory_rows v
   WHERE v.integration_id = p_integration
     AND (p_search IS NULL OR p_search = ''
          OR v.display_name ILIKE '%' || p_search || '%'
          OR v.vendor_rule_id ILIKE '%' || p_search || '%')
   GROUP BY v.relationship
  UNION ALL
  -- Not a relationship: the count the SELECTION BAR needs. The chips answer "what is this rule's
  -- relationship to the library", so not_in_library is the wrong number there -- a rule the last
  -- scan could not read, or one since deleted in CrowdStrike, is not_in_library but not
  -- importable. These are the same three conditions siem_start_import requires to freeze a row.
  SELECT 'importable', count(*)
    FROM siem_inventory_rows v
   WHERE v.integration_id = p_integration
     AND (p_search IS NULL OR p_search = ''
          OR v.display_name ILIKE '%' || p_search || '%'
          OR v.vendor_rule_id ILIKE '%' || p_search || '%')
     AND v.relationship = 'not_in_library'
     AND v.availability = 'present'
     AND v.latest_snapshot_id IS NOT NULL
  UNION ALL
  -- Also not a relationship: a changed rule stays in already_in_library as well.
  SELECT 'changed', count(*)
    FROM siem_inventory_rows v
   WHERE v.integration_id = p_integration
     AND (p_search IS NULL OR p_search = ''
          OR v.display_name ILIKE '%' || p_search || '%'
          OR v.vendor_rule_id ILIKE '%' || p_search || '%')
     AND v.remote_changed;
$$;
REVOKE ALL ON FUNCTION public.siem_inventory_counts(uuid,text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.siem_inventory_counts(uuid,text) TO authenticated, service_role;
