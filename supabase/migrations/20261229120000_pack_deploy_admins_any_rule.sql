-- Three corrections to bulk deployment. No data changes.
--  1. Owners and admins may deploy a rule that a teammate owns, and a rule that is skipped never blocks the others.
--  2. When a claim ends a job because the worker stopped during the last rule, it says so, so the user is told.
--  3. Splunk reuses a rule's ID, so deploying again after a delete is a second successful create with the same ID.
--     The unique index refused to record it after the rule was already in Splunk.
DROP INDEX IF EXISTS public.idx_deployment_create_identity;
CREATE INDEX idx_deployment_create_identity
  ON public.deployment_history (detection_id, integration_id, vendor_rule_id)
  WHERE action = 'create' AND status = 'success';

CREATE OR REPLACE FUNCTION public.pack_deploy_create(p_actor uuid,p_integration uuid,p_pack uuid,
  p_request uuid,p_config jsonb,p_items jsonb) RETURNS uuid
LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE jid uuid;
BEGIN
  IF p_request IS NULL OR jsonb_typeof(p_items)<>'array' OR jsonb_array_length(p_items) NOT BETWEEN 1 AND 1000
    THEN RAISE EXCEPTION 'Invalid deployment request'; END IF;
  PERFORM 1 FROM integrations WHERE id=p_integration AND user_id=p_actor AND status='connected' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Connected integration not found'; END IF;
  SELECT id INTO jid FROM pack_deploy_jobs WHERE created_by=p_actor AND request_key=p_request;
  IF FOUND THEN RETURN jid; END IF;
  IF EXISTS(SELECT 1 FROM pack_deploy_jobs WHERE integration_id=p_integration AND
    (status IN ('queued','running') OR lease_expires_at>now())) THEN
    RAISE EXCEPTION 'A pack deployment is already active on this connection'; END IF;
  -- Admins deploy anyone's rules. A skipped item is only a record of why nothing was deployed.
  IF EXISTS(SELECT 1 FROM jsonb_array_elements(p_items) x LEFT JOIN detections d ON d.id=x->>'detection_id'
    WHERE x->>'reason' IS NULL AND (d.id IS NULL OR (d.user_id<>p_actor AND NOT is_global_admin(p_actor)))) THEN RAISE EXCEPTION 'Detection access denied'; END IF;
  INSERT INTO pack_deploy_jobs(pack_id,integration_id,created_by,request_key,rule_config,total_items)
    VALUES(p_pack,p_integration,p_actor,p_request,p_config,jsonb_array_length(p_items)) RETURNING id INTO jid;
  INSERT INTO pack_deploy_job_items(job_id,detection_id,detection_name,status,error_message,payload)
    SELECT jid,x->>'detection_id',x->>'detection_name',
      CASE WHEN x->>'reason' IS NULL THEN 'pending' ELSE 'skipped' END,x->>'reason',x->'payload'
      FROM jsonb_array_elements(p_items) x;
  PERFORM pack_deploy_recount(jid);
  RETURN jid;
END $$;

CREATE OR REPLACE FUNCTION public.pack_deploy_claim(p_job uuid DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE j pack_deploy_jobs; i pack_deploy_job_items;
BEGIN
  SELECT * INTO j FROM pack_deploy_jobs WHERE (p_job IS NULL OR id=p_job)
    AND status IN ('queued','running') AND next_attempt_at<=now()
    AND (lease_expires_at IS NULL OR lease_expires_at<now())
    ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN RETURN NULL; END IF;
  -- A worker can live for 400 seconds. The ten-minute lease outlives it. Never replay an uncertain write.
  UPDATE pack_deploy_job_items SET status=CASE WHEN write_started THEN 'failed' ELSE 'pending' END,
    needs_reconciliation=write_started,retryable=NOT write_started,
    error_message=CASE WHEN write_started THEN 'Worker interrupted after dispatch. Check the SIEM before deploying this rule again.' ELSE NULL END
    WHERE job_id=j.id AND status='running';
  -- Recover a committed result if the worker died after integration-ops recorded success.
  UPDATE pack_deploy_job_items recovered SET status='succeeded',needs_reconciliation=false,retryable=false,
    error_message=NULL,vendor_rule_id=h.vendor_rule_id
    FROM deployment_history h WHERE recovered.job_id=j.id AND recovered.needs_reconciliation
      AND h.pack_item_id=recovered.id AND h.status='success' AND h.vendor_rule_id IS NOT NULL;
  PERFORM pack_deploy_recount(j.id);
  SELECT * INTO i FROM pack_deploy_job_items WHERE job_id=j.id AND status='pending' ORDER BY id LIMIT 1;
  IF NOT FOUND THEN
    UPDATE pack_deploy_jobs SET lease_token=NULL,lease_expires_at=NULL,current_detection_id=NULL WHERE id=j.id RETURNING * INTO j;
    -- This claim ended the job, so the worker must report it.
    RETURN jsonb_build_object('job',to_jsonb(j),'item',NULL);
  END IF;
  UPDATE pack_deploy_jobs SET status='running',lease_token=gen_random_uuid(),lease_expires_at=now()+interval '10 minutes',
    started_at=coalesce(started_at,now()),current_detection_id=i.detection_id WHERE id=j.id RETURNING * INTO j;
  UPDATE pack_deploy_job_items SET status='running',attempted_at=now(),retry_count=retry_count+1,
    write_started=false,error_message=NULL WHERE id=i.id RETURNING * INTO i;
  RETURN jsonb_build_object('job',to_jsonb(j),'item',to_jsonb(i));
END $$;
