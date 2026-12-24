-- Pre-flight now runs against Elastic. Only widens the allowed providers.
ALTER TABLE public.detection_preflight_runs DROP CONSTRAINT IF EXISTS detection_preflight_runs_provider_check;
ALTER TABLE public.detection_preflight_runs ADD CONSTRAINT detection_preflight_runs_provider_check CHECK ((provider = ANY (ARRAY['defender_xdr'::text, 'crowdstrike'::text, 'sentinel'::text, 'elastic'::text])));
