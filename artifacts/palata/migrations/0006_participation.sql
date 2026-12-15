-- Preserve existing flags, contributions and topics when adding private answers.
BEGIN;
ALTER TABLE palata_pilot_profiles ADD COLUMN participation jsonb NOT NULL DEFAULT '{}'::jsonb,
 ADD CONSTRAINT pilot_participation_is_object CHECK (jsonb_typeof(participation)='object');
COMMIT;
