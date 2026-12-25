-- Mark tracked rules that were edited in the SIEM, in the rules list and in the filter counts.
-- remote_changed: the tracked rule was edited in the SIEM. The latest observed content differs from the
-- agreed baseline and from what the library wants in production; accepting, reconciling or deploying
-- moves the baseline and clears it. A link without a baseline is never "changed". Appended last because
-- CREATE OR REPLACE VIEW cannot reorder columns.
CREATE OR REPLACE VIEW public.siem_inventory_rows WITH (security_invoker = true) AS
SELECT r.id, r.integration_id, r.provider_scope, r.vendor_rule_id, r.rule_family, r.display_name,
       r.observed_enabled, r.availability, r.normalization_error, r.match_candidate_count,
       r.latest_snapshot_id, r.last_seen_at, r.first_seen_at,
       b.id AS binding_id, b.binding_status, b.detection_id,
       public.siem_inventory_relationship(b.binding_status, r.normalization_error,
         r.match_candidate_count) AS relationship,
       coalesce(b.binding_status = 'active' AND b.availability = 'present' AND r.availability = 'present'
         AND b.latest_remote_snapshot_id <> b.baseline_snapshot_id
         AND latest.content IS DISTINCT FROM baseline.content
         AND latest.content IS DISTINCT FROM b.desired_content, false) AS remote_changed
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
