BEGIN;
DO $$ BEGIN
  IF current_database() <> 'palata' THEN RAISE EXCEPTION 'Run in palata only'; END IF;
END $$;
CREATE TABLE IF NOT EXISTS public.palata_expert_drafts (
  user_id uuid PRIMARY KEY REFERENCES public.palata_users(id) ON DELETE CASCADE,
  revision uuid NOT NULL DEFAULT gen_random_uuid(),
  answers jsonb CHECK (answers IS NULL OR jsonb_typeof(answers)='object'),
  updated_at timestamptz NOT NULL DEFAULT now()
);
COMMIT;
