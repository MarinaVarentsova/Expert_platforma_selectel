BEGIN;
-- NULL preserves previous invite-only preferences. Empty array is an explicit opt-out.
ALTER TABLE pse_preferences ADD COLUMN IF NOT EXISTS email_topics text[];
COMMIT;
