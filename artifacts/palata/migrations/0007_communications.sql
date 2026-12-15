BEGIN;
CREATE TABLE pse_posts (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 author uuid NOT NULL REFERENCES palata_users(id),
 content jsonb NOT NULL,
 audience jsonb NOT NULL,
 published timestamptz, updated timestamptz NOT NULL DEFAULT now(),
 starts timestamptz, expires timestamptz, cancelled boolean NOT NULL DEFAULT false,
 revision integer NOT NULL DEFAULT 1
);
CREATE TABLE pse_inbox (
 post uuid NOT NULL REFERENCES pse_posts(id),
 recipient uuid NOT NULL REFERENCES palata_users(id),
 arrived timestamptz NOT NULL DEFAULT now(), opened timestamptz, hidden timestamptz,
 owner_id uuid REFERENCES palata_users(id), closed boolean NOT NULL DEFAULT false,
 PRIMARY KEY(post,recipient)
);
CREATE INDEX pse_received ON pse_inbox(recipient,arrived DESC);
CREATE TABLE pse_rsvp (
 post uuid NOT NULL, recipient uuid NOT NULL, attending boolean NOT NULL,
 changed timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(post,recipient), FOREIGN KEY(post,recipient) REFERENCES pse_inbox(post,recipient)
);
CREATE TABLE pse_history (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, post uuid NOT NULL REFERENCES pse_posts(id),
 recipient uuid, actor uuid NOT NULL REFERENCES palata_users(id),
 action text NOT NULL, body text NOT NULL DEFAULT '', created timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(post,recipient) REFERENCES pse_inbox(post,recipient)
);
CREATE INDEX pse_conversation ON pse_history(post,recipient,id);
CREATE TABLE pse_alerts (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), recipient uuid NOT NULL REFERENCES palata_users(id),
 topic text NOT NULL, title text NOT NULL, dedup text NOT NULL,
 post uuid REFERENCES pse_posts(id), peer uuid, job uuid REFERENCES palata_pilot_jobs(id),
 thread uuid REFERENCES palata_pilot_threads(id), created timestamptz NOT NULL DEFAULT now(), opened timestamptz,
 UNIQUE(recipient,dedup)
);
CREATE INDEX pse_notifications ON pse_alerts(recipient,created DESC);
CREATE TABLE pse_devices (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), recipient uuid NOT NULL REFERENCES palata_users(id),
 endpoint text NOT NULL UNIQUE, keys jsonb NOT NULL, topics text[] NOT NULL, added timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX pse_devices_user ON pse_devices(recipient);
CREATE TABLE pse_preferences (
 recipient uuid PRIMARY KEY REFERENCES palata_users(id), fallback boolean NOT NULL DEFAULT false
);
CREATE TABLE pse_queue (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 alert uuid NOT NULL REFERENCES pse_alerts(id), device uuid REFERENCES pse_devices(id) ON DELETE CASCADE,
 channel text NOT NULL CHECK(channel IN ('push','email-preview')),
 due timestamptz NOT NULL DEFAULT now(), attempts integer NOT NULL DEFAULT 0,
 status text NOT NULL DEFAULT 'waiting', finished timestamptz,
 UNIQUE(alert,device)
);
CREATE UNIQUE INDEX pse_email_once ON pse_queue(alert) WHERE device IS NULL;
CREATE INDEX pse_pending ON pse_queue(due) WHERE status='waiting';
COMMIT;
