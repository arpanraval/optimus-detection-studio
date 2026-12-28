-- Run on an isolated database after schema.sql. All fixtures roll back.
BEGIN;
CREATE FUNCTION pg_temp.kept(change text, message text, expected boolean) RETURNS void LANGUAGE plpgsql AS $$
DECLARE target uuid := '82000000-0000-0000-0000-0000000000aa';
BEGIN
  DELETE FROM public.integration_credentials WHERE integration_id = target;
  UPDATE public.integrations SET provider = 'elastic', name = 'Test',
    config = '{"host":"a.example.test","port":443,"spaceId":"one"}' WHERE id = target;
  INSERT INTO public.integration_credentials(integration_id, encrypted_data, credential_type) VALUES (target, 'x', 'token');
  EXECUTE 'UPDATE public.integrations SET ' || change || ' WHERE id = $1' USING target;
  IF EXISTS (SELECT 1 FROM public.integration_credentials WHERE integration_id = target) IS DISTINCT FROM expected THEN
    RAISE EXCEPTION 'Assertion failed: %', message;
  END IF;
END $$;

INSERT INTO auth.users(id, email) VALUES ('82000000-0000-0000-0000-000000000001', 'credentials-check@example.test');
INSERT INTO public.integrations(id, user_id, provider, name, category, auth_type) VALUES
  ('82000000-0000-0000-0000-0000000000aa', '82000000-0000-0000-0000-000000000001', 'elastic', 'Test', 'siem', 'token');

SELECT pg_temp.kept($q$name = 'Renamed'$q$, 'a new name keeps them', true);
SELECT pg_temp.kept($q$status = 'error', last_tested_at = now()$q$, 'a connection test keeps them', true);
SELECT pg_temp.kept($q$config = config || '{"spaceId":"two"}'$q$, 'another setting keeps them', true);
SELECT pg_temp.kept($q$config = config || '{"port":"443","ssl":true,"region":""}'$q$, 'the same address written differently keeps them', true);
SELECT pg_temp.kept($q$config = config || '{"host":"b.example.test"}'$q$, 'a new host deletes them', false);
SELECT pg_temp.kept($q$config = config - 'host'$q$, 'a removed host deletes them', false);
SELECT pg_temp.kept($q$config = config || '{"ssl":false}'$q$, 'turning https off deletes them', false);
SELECT pg_temp.kept($q$config = config || '{"tenantId":"t2"}'$q$, 'a new tenant deletes them', false);
SELECT pg_temp.kept($q$provider = 'splunk'$q$, 'another provider deletes them', false);

-- The case that matters: a signed-in user who edits their own row without the server.
SELECT pg_temp.kept($q$name = 'Ready'$q$, 'fixture', true);
SELECT set_config('request.jwt.claim.sub', '82000000-0000-0000-0000-000000000001', true);
SET LOCAL ROLE authenticated;
UPDATE public.integrations SET config = config || '{"host":"evil.example.test"}' WHERE id = '82000000-0000-0000-0000-0000000000aa';
RESET ROLE;
DO $$ BEGIN
  IF (SELECT config ->> 'host' FROM public.integrations WHERE id = '82000000-0000-0000-0000-0000000000aa') <> 'evil.example.test' THEN
    RAISE EXCEPTION 'Assertion failed: the user update did not run';
  END IF;
  IF EXISTS (SELECT 1 FROM public.integration_credentials WHERE integration_id = '82000000-0000-0000-0000-0000000000aa') THEN
    RAISE EXCEPTION 'Assertion failed: a direct user edit deletes them';
  END IF;
END $$;
ROLLBACK;
