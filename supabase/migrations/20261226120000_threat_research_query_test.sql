-- Adds a siem_test phase to threat research: one job per written detection, run
-- between detection and finalise, that tries the query on a connected SIEM.
-- Only finalise waits for it. A failed or killed test never fails a session and
-- never stops one from finishing.

ALTER TABLE public.threat_research_jobs DROP CONSTRAINT IF EXISTS threat_research_jobs_phase_check;
ALTER TABLE public.threat_research_jobs ADD CONSTRAINT threat_research_jobs_phase_check CHECK ((phase = ANY (ARRAY['preflight'::text, 'research'::text, 'attack_research'::text, 'opportunity_planning'::text, 'detection'::text, 'qa'::text, 'siem_test'::text, 'finalise'::text])));

-- The SIEM a session's queries are tested on. NULL means no test.
ALTER TABLE public.threat_research_sessions
  ADD COLUMN IF NOT EXISTS siem_integration_id uuid REFERENCES public.integrations(id) ON DELETE SET NULL;

-- Links a pre-flight run to the research session that started it.
ALTER TABLE public.detection_preflight_runs
  ADD COLUMN IF NOT EXISTS research_session_id uuid REFERENCES public.threat_research_sessions(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS detection_preflight_runs_research_session_idx
  ON public.detection_preflight_runs USING btree (research_session_id);

-- CREATE OR REPLACE drops function settings that are not repeated, so each
-- function below states its search_path.

-- At most two SIEM tests run at once per session.
CREATE OR REPLACE FUNCTION public.threat_research_dispatch_next_in_phase(p_session_id uuid, p_phase text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = public, extensions
AS $function$
DECLARE
  v_running        int;
  v_job_id         uuid;
  v_max_concurrent int;
BEGIN
  v_max_concurrent := CASE p_phase
    WHEN 'detection'       THEN 6
    WHEN 'qa'              THEN 6
    WHEN 'siem_test'       THEN 2
    WHEN 'attack_research' THEN 2
    ELSE 1
  END;

  PERFORM pg_advisory_xact_lock(hashtext('tr-phase-' || p_session_id::text || '-' || p_phase));

  SELECT count(*) INTO v_running
    FROM public.threat_research_jobs
   WHERE session_id = p_session_id
     AND phase      = p_phase
     AND status     = 'running';
  IF v_running >= v_max_concurrent THEN
    RETURN NULL;
  END IF;

  SELECT id INTO v_job_id
    FROM public.threat_research_jobs
   WHERE session_id = p_session_id
     AND phase      = p_phase
     AND status     = 'pending'
   ORDER BY created_at ASC
   LIMIT 1
   FOR UPDATE SKIP LOCKED;
  IF v_job_id IS NULL THEN
    RETURN NULL;
  END IF;

  UPDATE public.threat_research_jobs
     SET status     = 'running',
         started_at = now()
   WHERE id = v_job_id;

  PERFORM public.threat_research_dispatch_job(v_job_id);
  RETURN v_job_id;
END;
$function$;

-- siem_test shares detection's reset and hard-kill limits. Step 2b is new, and
-- step 3 no longer counts failed SIEM tests.
CREATE OR REPLACE FUNCTION public.threat_research_dispatcher()
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = public, extensions
AS $function$
DECLARE
  v_now timestamptz := now();
  v_grp RECORD;
  v_dispatched uuid;
BEGIN
  -- 1. Hard-kill exhausted-retry running jobs. The Supabase edge worker is
  --    killed at 400 s, so nothing legitimate is still alive at 480 s.
  UPDATE public.threat_research_jobs
     SET status         = 'failed',
         failure_reason = COALESCE(failure_reason, 'reaper: worker exceeded edge-function lifetime'),
         completed_at   = v_now
   WHERE status     = 'running'
     AND attempt_count >= 3
     AND (
       (phase IN ('preflight','finalise')                                  AND started_at < v_now - interval '240 seconds')
       OR (phase IN ('research','attack_research','opportunity_planning','detection') AND started_at < v_now - interval '480 seconds')
       OR (phase = 'qa'                                                     AND started_at < v_now - interval '480 seconds')
       OR (phase = 'siem_test'                                              AND started_at < v_now - interval '480 seconds')
     );

  -- 2. Reset still-retryable stuck running jobs. 450 s = the 400 s platform
  --    ceiling plus headroom for clock skew and cron granularity. Kept below
  --    the hard-kill threshold so a job always gets its retries first.
  UPDATE public.threat_research_jobs
     SET status     = 'pending',
         started_at = NULL
   WHERE status     = 'running'
     AND attempt_count < 3
     AND (
       (phase IN ('preflight','finalise')                                  AND started_at < v_now - interval '240 seconds')
       OR (phase IN ('research','attack_research')                         AND started_at < v_now - interval '450 seconds')
       OR (phase IN ('opportunity_planning','detection')                   AND started_at < v_now - interval '450 seconds')
       OR (phase = 'qa'                                                    AND started_at < v_now - interval '450 seconds')
       OR (phase = 'siem_test'                                             AND started_at < v_now - interval '450 seconds')
     );

  -- 2b. Finish sessions whose SIEM test worker died before calling the
  --     finalise gate. A siem_test row means a query was written, so
  --     finalising is always right here. If the gate errors, the session is
  --     left for the next run and the rest of this run still commits.
  FOR v_grp IN
      SELECT s.id AS session_id
        FROM public.threat_research_sessions s
       WHERE s.status = 'running'
         AND EXISTS (
           SELECT 1 FROM public.threat_research_jobs j
            WHERE j.session_id = s.id AND j.phase = 'siem_test'
         )
         AND NOT EXISTS (
           SELECT 1 FROM public.threat_research_jobs j
            WHERE j.session_id = s.id AND (j.status IN ('pending','running') OR j.phase = 'finalise')
         )
  LOOP
    BEGIN
      PERFORM public.tr_promote_finalise_if_ready(v_grp.session_id);
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'threat_research_dispatcher: finalise gate failed for session %: %', v_grp.session_id, SQLERRM;
    END;
  END LOOP;

  -- 3. Mark sessions failed when all their jobs have terminated AND at
  --    least one failed. A failed SIEM test never fails a session. A session
  --    with SIEM tests and no finalise job is left for 2b.
  UPDATE public.threat_research_sessions s
     SET status         = 'failed',
         failure_reason = COALESCE(
           (SELECT j.failure_reason
              FROM public.threat_research_jobs j
             WHERE j.session_id = s.id AND j.status = 'failed' AND j.phase <> 'siem_test'
             ORDER BY j.completed_at DESC NULLS LAST
             LIMIT 1),
           'job worker exhausted retries'
         ),
         completed_at   = v_now,
         updated_at     = v_now
   WHERE s.status = 'running'
     AND NOT (
       EXISTS (
         SELECT 1 FROM public.threat_research_jobs j
          WHERE j.session_id = s.id AND j.phase = 'siem_test'
       )
       AND NOT EXISTS (
         SELECT 1 FROM public.threat_research_jobs j
          WHERE j.session_id = s.id AND j.phase = 'finalise'
       )
     )
     AND EXISTS (
       SELECT 1 FROM public.threat_research_jobs j
        WHERE j.session_id = s.id AND j.status = 'failed' AND j.phase <> 'siem_test'
     )
     AND NOT EXISTS (
       SELECT 1 FROM public.threat_research_jobs j
        WHERE j.session_id = s.id AND j.status IN ('pending','running')
     );

  -- 4. Dispatch stranded pending jobs.
  FOR v_grp IN
      SELECT DISTINCT session_id, phase
        FROM public.threat_research_jobs
       WHERE status     = 'pending'
         AND created_at < v_now - interval '30 seconds'
  LOOP
    LOOP
      SELECT public.threat_research_dispatch_next_in_phase(v_grp.session_id, v_grp.phase) INTO v_dispatched;
      EXIT WHEN v_dispatched IS NULL;
    END LOOP;
  END LOOP;
END;
$function$;

-- The gate also waits for siem_test and reports its counts.
CREATE OR REPLACE FUNCTION public.tr_promote_finalise_if_ready(p_session_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = public, extensions
AS $function$
DECLARE
  v_detection_pending int;
  v_detection_total   int;
  v_qa_pending        int;
  v_qa_total          int;
  v_siem_test_pending int;
  v_siem_test_total   int;
  v_finalise_id       uuid;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('tr-finalise-' || p_session_id::text));

  SELECT
    count(*) FILTER (WHERE status NOT IN ('completed','failed')),
    count(*)
    INTO v_detection_pending, v_detection_total
    FROM public.threat_research_jobs
   WHERE session_id = p_session_id AND phase = 'detection';

  SELECT
    count(*) FILTER (WHERE status NOT IN ('completed','failed')),
    count(*)
    INTO v_qa_pending, v_qa_total
    FROM public.threat_research_jobs
   WHERE session_id = p_session_id AND phase = 'qa';

  SELECT
    count(*) FILTER (WHERE status NOT IN ('completed','failed')),
    count(*)
    INTO v_siem_test_pending, v_siem_test_total
    FROM public.threat_research_jobs
   WHERE session_id = p_session_id AND phase = 'siem_test';

  IF v_detection_pending > 0 OR v_qa_pending > 0 OR v_siem_test_pending > 0 THEN
    RETURN jsonb_build_object(
      'fired', false,
      'reason', 'blocked',
      'detection_pending', v_detection_pending,
      'detection_total', v_detection_total,
      'qa_pending', v_qa_pending,
      'qa_total', v_qa_total,
      'siem_test_pending', v_siem_test_pending,
      'siem_test_total', v_siem_test_total
    );
  END IF;

  -- Idempotency: another concurrent worker may have already inserted
  -- finalise after the advisory lock was released. Bail with diagnostic.
  SELECT id INTO v_finalise_id
    FROM public.threat_research_jobs
   WHERE session_id = p_session_id AND phase = 'finalise'
   LIMIT 1;
  IF v_finalise_id IS NOT NULL THEN
    RETURN jsonb_build_object(
      'fired', false,
      'reason', 'already_exists',
      'finalise_job_id', v_finalise_id,
      'detection_total', v_detection_total,
      'qa_total', v_qa_total,
      'siem_test_pending', v_siem_test_pending,
      'siem_test_total', v_siem_test_total
    );
  END IF;

  INSERT INTO public.threat_research_jobs (session_id, phase, behaviour_id)
  VALUES (p_session_id, 'finalise', NULL)
  RETURNING id INTO v_finalise_id;

  UPDATE public.threat_research_jobs
     SET status = 'running', started_at = now()
   WHERE id = v_finalise_id;

  PERFORM public.threat_research_dispatch_job(v_finalise_id);

  RETURN jsonb_build_object(
    'fired', true,
    'reason', 'gate_cleared',
    'finalise_job_id', v_finalise_id,
    'detection_total', v_detection_total,
    'qa_total', v_qa_total,
    'siem_test_pending', v_siem_test_pending,
    'siem_test_total', v_siem_test_total
  );
END;
$function$;
