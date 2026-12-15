BEGIN;
ALTER TABLE palata_pilot_profiles
 ADD COLUMN other_direction text NOT NULL DEFAULT '' CHECK (length(other_direction)<=240),
 ADD COLUMN extra_directions uuid[] NOT NULL DEFAULT '{}';
ALTER TABLE palata_pilot_jobs ADD COLUMN other_direction text NOT NULL DEFAULT '' CHECK (length(other_direction)<=240);
-- Never replay historical test messages after switching on the mail channel.
UPDATE pse_queue SET status='skipped',finished=now() WHERE channel='email-preview' AND status='waiting';
ALTER TABLE pse_queue DROP CONSTRAINT pse_queue_channel_check;
ALTER TABLE pse_queue ADD CONSTRAINT pse_queue_channel_check CHECK(channel IN ('push','email-preview','email'));
COMMIT;
