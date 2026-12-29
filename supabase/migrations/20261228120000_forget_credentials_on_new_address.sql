-- Stored credentials belong to the address they were entered for. When a connection is pointed at another
-- server or provider, whoever makes the change, the credentials are deleted and must be entered again.
-- The keys and the ssl rule match needsCredentials in _shared/connection-draft.ts.
CREATE OR REPLACE FUNCTION public.forget_credentials_on_new_address()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  IF NEW.provider IS DISTINCT FROM OLD.provider
     OR (NEW.config -> 'ssl' IS DISTINCT FROM 'false'::jsonb) <> (OLD.config -> 'ssl' IS DISTINCT FROM 'false'::jsonb)
     OR EXISTS (
       SELECT 1
       FROM unnest(ARRAY['host', 'port', 'baseUrl', 'elasticsearchUrl', 'tenantId', 'region', 'cloudId']) AS key
       WHERE coalesce(NEW.config ->> key, '') <> coalesce(OLD.config ->> key, '')
     ) THEN
    DELETE FROM public.integration_credentials WHERE integration_id = NEW.id;
  END IF;
  RETURN NULL;
END;
$function$;

REVOKE ALL ON FUNCTION public.forget_credentials_on_new_address() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS integrations_forget_credentials ON public.integrations;
CREATE TRIGGER integrations_forget_credentials AFTER UPDATE OF provider, config ON public.integrations
  FOR EACH ROW EXECUTE FUNCTION public.forget_credentials_on_new_address();
