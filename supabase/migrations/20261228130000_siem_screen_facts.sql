-- Clearer facts on the SIEM screens. No data changes.
--  1. A delete that was verified counts as a check, so "Last checked" moves with it.
--  2. The reason shown for a possible library match is plain wording.
--  3. The inventory counts say how many rules are no longer in the SIEM.
CREATE OR REPLACE FUNCTION public.siem_finish_deployment(p_operation uuid,p_actor uuid,p_content jsonb,p_raw jsonb,p_hash text,p_raw_hash text,p_adapter text)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE op deployment_history; b siem_rule_bindings; snap uuid;
BEGIN
  SELECT * INTO op FROM deployment_history WHERE id=p_operation AND user_id=p_actor AND status='in_progress' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Operation no longer active'; END IF;
  SELECT * INTO b FROM siem_rule_bindings WHERE id=op.native_binding_id AND pending_operation_id=op.id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Operation superseded'; END IF;
  IF p_content IS NOT NULL THEN
    INSERT INTO siem_rule_snapshots(binding_id,adapter_version,content_hash,raw_hash,content,raw_payload)
      VALUES(b.id,p_adapter,p_hash,p_raw_hash,p_content,p_raw) ON CONFLICT DO NOTHING;
    SELECT id INTO snap FROM siem_rule_snapshots WHERE binding_id=b.id AND adapter_version=p_adapter AND content_hash=p_hash AND raw_hash=p_raw_hash;
    UPDATE siem_rule_bindings SET baseline_snapshot_id=snap,latest_remote_snapshot_id=snap,desired_content=p_content,
      observed_enabled=(p_content->>'enabled')::boolean,last_seen_at=now(),pending_operation_id=NULL WHERE id=b.id;
  ELSE
    UPDATE siem_rule_bindings SET availability='missing',last_seen_at=now(),pending_operation_id=NULL WHERE id=b.id;
  END IF;
  UPDATE deployment_history SET status='success',completed_at=now(),response=jsonb_build_object('verification','verified'),detection_hash=p_hash WHERE id=op.id;
  INSERT INTO siem_rule_events(binding_id,actor_id,action,detail) VALUES(b.id,p_actor,op.action,jsonb_build_object('deployment_id',op.id,'verification','verified'));
END $$;

CREATE OR REPLACE FUNCTION public.siem_match_candidates(p_actor uuid, p_integration uuid, p_vendor_rule_id text)
RETURNS TABLE(detection_id text, detection_name text, evidence text, query_id text, query_language text,
  query_text text, detection_version integer)
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = public AS $$
DECLARE prov text; qlang text; rule_content jsonb; rule_raw jsonb; legacy_id text;
BEGIN
  IF NOT (siem_can_import(p_actor, p_integration) AND siem_can_edit(p_actor)) THEN
    RETURN;
  END IF;
  SELECT provider INTO prov FROM integrations WHERE id = p_integration;
  SELECT s.content,s.raw_payload INTO rule_content,rule_raw
    FROM siem_remote_rules rr
    JOIN siem_remote_rule_snapshots s ON s.id = rr.latest_snapshot_id
   WHERE rr.integration_id = p_integration AND rr.vendor_rule_id = p_vendor_rule_id
   ORDER BY rr.last_seen_at DESC LIMIT 1;
  qlang := siem_rule_query_language(prov, coalesce(rule_content, '{}'::jsonb));
  legacy_id := siem_legacy_rule_id(prov,rule_raw);
  RETURN QUERY
  WITH deployed AS (
    SELECT DISTINCT h.detection_id
      FROM deployment_history h
      JOIN detections x ON x.id = h.detection_id
     WHERE h.integration_id = p_integration AND h.vendor_rule_id IN (p_vendor_rule_id,legacy_id)
       AND h.status = 'success' AND h.action <> 'delete' AND x.user_id = p_actor
       AND NOT EXISTS (
         SELECT 1 FROM deployment_history later
          WHERE later.integration_id = h.integration_id AND later.vendor_rule_id = h.vendor_rule_id
            AND later.status = 'success' AND later.action = 'delete' AND later.created_at > h.created_at)
  ),
  legacy AS (
    SELECT d.id AS detection_id
      FROM detections d
     WHERE d.user_id = p_actor AND (d.external_id = p_vendor_rule_id OR (d.external_id=legacy_id AND d.source=prov)) AND d.native_provenance IS NULL
       AND d.id NOT IN (SELECT deployed.detection_id FROM deployed)
  ),
  evidenced AS (
    SELECT deployed.detection_id, 'Optimus deployed this rule to this connection.'::text AS evidence FROM deployed
    UNION ALL
    SELECT legacy.detection_id, 'The ID saved in your library matches this rule.'::text FROM legacy
  )
  SELECT d.id, d.name, e.evidence, q ->> 'id', q ->> 'language', q ->> 'query', d.version
    FROM evidenced e
    JOIN detections d ON d.id = e.detection_id AND d.user_id = p_actor AND d.library_type = 'production'
    CROSS JOIN LATERAL jsonb_array_elements(d.queries) q
   WHERE q ->> 'language' = qlang AND length(trim(q ->> 'query')) > 0;
END;
$$;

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
     AND v.remote_changed
  UNION ALL
  -- Also not a relationship: rules the last full check no longer found.
  SELECT 'missing', count(*)
    FROM siem_inventory_rows v
   WHERE v.integration_id = p_integration
     AND (p_search IS NULL OR p_search = ''
          OR v.display_name ILIKE '%' || p_search || '%'
          OR v.vendor_rule_id ILIKE '%' || p_search || '%')
     AND v.availability = 'missing';
$$;
