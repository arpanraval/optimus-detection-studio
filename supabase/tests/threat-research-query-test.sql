-- Run only against an isolated test database after schema.sql. All fixture writes roll back.
BEGIN;
CREATE FUNCTION pg_temp.assert_true(value boolean, message text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN IF value IS DISTINCT FROM true THEN RAISE EXCEPTION 'Assertion failed: %', message; END IF; END $$;

-- The real function calls the edge worker through pg_net.
CREATE OR REPLACE FUNCTION public.threat_research_dispatch_job(p_job_id uuid) RETURNS bigint
  LANGUAGE sql SECURITY DEFINER AS $$ SELECT 1::bigint $$;

INSERT INTO auth.users(id,email) VALUES ('01000000-0000-0000-0000-0000000000a1','research-owner@example.test');
INSERT INTO public.profiles(id,role,status) VALUES ('01000000-0000-0000-0000-0000000000a1','admin','active')
  ON CONFLICT(id) DO UPDATE SET role='admin',status='active';
INSERT INTO public.integrations(id,user_id,name,provider,category,status,config,auth_type) VALUES
  ('02000000-0000-0000-0000-0000000000a1','01000000-0000-0000-0000-0000000000a1','Research Falcon fixture','crowdstrike','siem','connected','{}','oauth2_client_credentials'),
  ('02000000-0000-0000-0000-0000000000a2','01000000-0000-0000-0000-0000000000a1','Research Elastic fixture','elastic','siem','connected','{}','api_key');

CREATE FUNCTION pg_temp.new_session() RETURNS uuid LANGUAGE sql AS $$
  INSERT INTO public.threat_research_sessions(user_id,input_text,status)
  VALUES ('01000000-0000-0000-0000-0000000000a1','fixture','running') RETURNING id $$;
-- p_age is how long ago the worker started. Three attempts means there are no retries left.
CREATE FUNCTION pg_temp.add_job(p_session uuid, p_phase text, p_leaf text, p_status text, p_attempts integer DEFAULT 1, p_age interval DEFAULT '1 minute')
RETURNS uuid LANGUAGE sql AS $$
  INSERT INTO public.threat_research_jobs(session_id,phase,behaviour_id,status,attempt_count,started_at,completed_at,failure_reason)
  VALUES (p_session,p_phase,p_leaf,p_status,p_attempts,
    CASE WHEN p_status<>'pending' THEN now()-p_age END,
    CASE WHEN p_status IN ('completed','failed') THEN now() END,
    CASE WHEN p_status='failed' THEN p_phase || ' fixture failure' END) RETURNING id $$;
CREATE FUNCTION pg_temp.finalise_jobs(p_session uuid) RETURNS bigint LANGUAGE sql AS $$
  SELECT count(*) FROM public.threat_research_jobs WHERE session_id=p_session AND phase='finalise' $$;
CREATE FUNCTION pg_temp.session_status(p_session uuid) RETURNS text LANGUAGE sql AS $$
  SELECT status FROM public.threat_research_sessions WHERE id=p_session $$;
CREATE FUNCTION pg_temp.job_status(p_job uuid) RETURNS text LANGUAGE sql AS $$
  SELECT status FROM public.threat_research_jobs WHERE id=p_job $$;

-- The finalise gate waits for SIEM tests.
DO $$
DECLARE s uuid; test_job uuid; r jsonb;
BEGIN
  s:=pg_temp.new_session();
  PERFORM pg_temp.add_job(s,'detection','b1/o1','completed');
  test_job:=pg_temp.add_job(s,'siem_test','b1/o1','pending');
  r:=public.tr_promote_finalise_if_ready(s);
  PERFORM pg_temp.assert_true(r @> '{"fired":false,"reason":"blocked","siem_test_pending":1,"siem_test_total":1}','pending SIEM test blocks finalise');
  PERFORM pg_temp.assert_true(pg_temp.finalise_jobs(s)=0,'blocked gate creates no finalise job');

  UPDATE public.threat_research_jobs SET status='completed',completed_at=now() WHERE id=test_job;
  r:=public.tr_promote_finalise_if_ready(s);
  PERFORM pg_temp.assert_true(r @> '{"fired":true,"siem_test_total":1}','finished SIEM test clears the gate');
  PERFORM pg_temp.assert_true(pg_temp.finalise_jobs(s)=1,'cleared gate creates one finalise job');
  r:=public.tr_promote_finalise_if_ready(s);
  PERFORM pg_temp.assert_true(r @> '{"fired":false,"reason":"already_exists","siem_test_total":1}','second gate call reports the existing job');
  PERFORM pg_temp.assert_true(pg_temp.finalise_jobs(s)=1,'second gate call adds no finalise job');

  -- Sessions already running when this ships have no SIEM test jobs.
  s:=pg_temp.new_session();
  PERFORM pg_temp.add_job(s,'detection','b1/o1','completed');
  r:=public.tr_promote_finalise_if_ready(s);
  PERFORM pg_temp.assert_true(r @> '{"fired":true,"siem_test_total":0}','session without SIEM tests finalises');
END $$;

-- At most two SIEM tests run at once per session.
DO $$
DECLARE s uuid;
BEGIN
  s:=pg_temp.new_session();
  PERFORM pg_temp.add_job(s,'siem_test','b1/o'||n,'pending') FROM generate_series(1,3) n;
  PERFORM pg_temp.assert_true(public.threat_research_dispatch_next_in_phase(s,'siem_test') IS NOT NULL,'first SIEM test starts');
  PERFORM pg_temp.assert_true(public.threat_research_dispatch_next_in_phase(s,'siem_test') IS NOT NULL,'second SIEM test starts');
  PERFORM pg_temp.assert_true(public.threat_research_dispatch_next_in_phase(s,'siem_test') IS NULL,'third SIEM test waits');
END $$;

-- A dead SIEM test worker neither fails nor strands its session.
DO $$
DECLARE killed uuid; killed_job uuid; mixed uuid; silent uuid; retried uuid; retried_job uuid; no_query uuid;
BEGIN
  killed:=pg_temp.new_session();
  PERFORM pg_temp.add_job(killed,'detection','b1/o1','completed');
  killed_job:=pg_temp.add_job(killed,'siem_test','b1/o1','running',3,'10 minutes');

  mixed:=pg_temp.new_session();
  PERFORM pg_temp.add_job(mixed,'detection','b1/o1','failed');
  PERFORM pg_temp.add_job(mixed,'detection','b1/o2','completed');
  PERFORM pg_temp.add_job(mixed,'siem_test','b1/o2','running',3,'10 minutes');

  silent:=pg_temp.new_session();
  PERFORM pg_temp.add_job(silent,'detection','b1/o1','completed');
  PERFORM pg_temp.add_job(silent,'siem_test','b1/o1','completed');

  retried:=pg_temp.new_session();
  PERFORM pg_temp.add_job(retried,'detection','b1/o1','completed');
  retried_job:=pg_temp.add_job(retried,'siem_test','b1/o1','running',1,'460 seconds');

  no_query:=pg_temp.new_session();
  PERFORM pg_temp.add_job(no_query,'detection','b1/o1','failed');

  PERFORM public.threat_research_dispatcher();

  PERFORM pg_temp.assert_true(pg_temp.job_status(killed_job)='failed','exhausted SIEM test is hard-killed');
  PERFORM pg_temp.assert_true(pg_temp.session_status(killed)='running' AND pg_temp.finalise_jobs(killed)=1,'killed SIEM test still finalises');
  PERFORM pg_temp.assert_true(pg_temp.session_status(mixed)='running' AND pg_temp.finalise_jobs(mixed)=1,'killed SIEM test beside a failed detection still finalises');
  PERFORM pg_temp.assert_true(pg_temp.session_status(silent)='running' AND pg_temp.finalise_jobs(silent)=1,'completed SIEM test that never called the gate still finalises');
  PERFORM pg_temp.assert_true(pg_temp.job_status(retried_job)='pending' AND pg_temp.finalise_jobs(retried)=0,'stuck SIEM test with attempts left is retried');
  PERFORM pg_temp.assert_true(pg_temp.session_status(no_query)='failed' AND pg_temp.finalise_jobs(no_query)=0,'failed detection without a SIEM test fails the session');
  PERFORM pg_temp.assert_true((SELECT failure_reason='detection fixture failure' FROM public.threat_research_sessions WHERE id=no_query),'session reports the detection failure');
END $$;

-- A failed SIEM test is never what fails a session, nor the reason shown for it.
DO $$
DECLARE only_test uuid; two_failed uuid;
BEGIN
  only_test:=pg_temp.new_session();
  PERFORM pg_temp.add_job(only_test,'siem_test','b1/o1','failed');
  PERFORM pg_temp.add_job(only_test,'finalise',NULL,'completed');
  two_failed:=pg_temp.new_session();
  PERFORM pg_temp.add_job(two_failed,'siem_test','b1/o1','failed');
  PERFORM pg_temp.add_job(two_failed,'finalise',NULL,'failed');
  UPDATE public.threat_research_jobs SET completed_at=now()-interval '1 minute' WHERE session_id=two_failed AND phase='finalise';
  PERFORM public.threat_research_dispatcher();
  PERFORM pg_temp.assert_true(pg_temp.session_status(only_test)='running','failed SIEM test does not fail the session');
  PERFORM pg_temp.assert_true((SELECT status='failed' AND failure_reason='finalise fixture failure'
    FROM public.threat_research_sessions WHERE id=two_failed),'failure reason ignores the later SIEM test');
END $$;

-- One session that cannot start finalise must not undo the rest of the dispatcher run.
CREATE OR REPLACE FUNCTION public.threat_research_dispatch_job(p_job_id uuid) RETURNS bigint
  LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN RAISE EXCEPTION 'fixture dispatch failure'; END $$;
DO $$
DECLARE stuck uuid; stuck_job uuid; other uuid;
BEGIN
  stuck:=pg_temp.new_session();
  PERFORM pg_temp.add_job(stuck,'detection','b1/o1','failed');
  PERFORM pg_temp.add_job(stuck,'detection','b1/o2','completed');
  stuck_job:=pg_temp.add_job(stuck,'siem_test','b1/o2','running',3,'10 minutes');
  other:=pg_temp.new_session();
  PERFORM pg_temp.add_job(other,'detection','b1/o1','failed');
  PERFORM set_config('test.stuck_session',stuck::text,true);
  PERFORM public.threat_research_dispatcher();
  PERFORM pg_temp.assert_true(pg_temp.job_status(stuck_job)='failed','reaping survives a dispatch failure');
  PERFORM pg_temp.assert_true(pg_temp.session_status(other)='failed','other sessions are still handled');
  PERFORM pg_temp.assert_true(pg_temp.session_status(stuck)='running' AND pg_temp.finalise_jobs(stuck)=0,'session waits for the next run');
END $$;
CREATE OR REPLACE FUNCTION public.threat_research_dispatch_job(p_job_id uuid) RETURNS bigint
  LANGUAGE sql SECURITY DEFINER AS $$ SELECT 1::bigint $$;
DO $$
DECLARE stuck uuid := current_setting('test.stuck_session')::uuid;
BEGIN
  PERFORM public.threat_research_dispatcher();
  PERFORM pg_temp.assert_true(pg_temp.session_status(stuck)='running' AND pg_temp.finalise_jobs(stuck)=1,'next run finalises the session');
END $$;

-- A SIEM test can end between the dispatcher's look for sessions to finish and its look for failed ones. Here it ends
-- while the gate runs for another session.
DO $$
DECLARE silent uuid; late uuid; late_job uuid;
  gate text := pg_get_functiondef('public.tr_promote_finalise_if_ready(uuid)'::regprocedure);
BEGIN
  silent:=pg_temp.new_session();
  PERFORM pg_temp.add_job(silent,'siem_test','b1/o1','completed');
  late:=pg_temp.new_session();
  PERFORM pg_temp.add_job(late,'detection','b1/o1','failed');
  late_job:=pg_temp.add_job(late,'siem_test','b1/o2','running');
  EXECUTE format($f$CREATE OR REPLACE FUNCTION public.tr_promote_finalise_if_ready(p_session_id uuid) RETURNS jsonb
    LANGUAGE sql SECURITY DEFINER AS $b$
      UPDATE public.threat_research_jobs SET status='completed',completed_at=now() WHERE id=%L;
      SELECT '{}'::jsonb $b$ $f$,late_job);
  PERFORM public.threat_research_dispatcher();
  EXECUTE gate;
  PERFORM pg_temp.assert_true(pg_temp.job_status(late_job)='completed','fixture: the test ended during the run');
  PERFORM pg_temp.assert_true(pg_temp.session_status(late)='running','session whose test just ended is not failed');
  PERFORM public.threat_research_dispatcher();
  PERFORM pg_temp.assert_true(pg_temp.session_status(late)='running' AND pg_temp.finalise_jobs(late)=1,
    'next run finalises it');
END $$;

-- Deletes: test runs go with their session, sessions outlive their integration.
DO $$
DECLARE s uuid; actor uuid := '01000000-0000-0000-0000-0000000000a1';
  chosen uuid := '02000000-0000-0000-0000-0000000000a1'; kept uuid := '02000000-0000-0000-0000-0000000000a2';
BEGIN
  s:=pg_temp.new_session();
  UPDATE public.threat_research_sessions SET siem_integration_id=chosen WHERE id=s;
  INSERT INTO public.detection_preflight_runs(user_id,integration_id,detection_id,provider,window_days,research_session_id) VALUES
    (actor,kept,'research-fixture','elastic',7,s),(actor,kept,'library-fixture','elastic',7,NULL);
  DELETE FROM public.integrations WHERE id=chosen;
  PERFORM pg_temp.assert_true((SELECT siem_integration_id IS NULL FROM public.threat_research_sessions WHERE id=s),'deleting an integration keeps the session');
  DELETE FROM public.threat_research_sessions WHERE id=s;
  PERFORM pg_temp.assert_true((SELECT count(*)=0 FROM public.detection_preflight_runs WHERE detection_id='research-fixture'),'deleting a session deletes its test runs');
  PERFORM pg_temp.assert_true((SELECT count(*)=1 FROM public.detection_preflight_runs WHERE detection_id='library-fixture'),'other pre-flight runs stay');
END $$;
ROLLBACK;
