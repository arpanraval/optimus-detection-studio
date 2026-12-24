-- AI fine-tuning now supports Elastic, whose rules use one of four query languages.
ALTER TABLE public.detection_finetune_runs ADD COLUMN IF NOT EXISTS query_language text;
ALTER TABLE public.detection_finetune_runs DROP CONSTRAINT IF EXISTS detection_finetune_runs_provider_check;
ALTER TABLE public.detection_finetune_runs ADD CONSTRAINT detection_finetune_runs_provider_check CHECK ((provider = ANY (ARRAY['defender_xdr'::text, 'sentinel'::text, 'elastic'::text])));
