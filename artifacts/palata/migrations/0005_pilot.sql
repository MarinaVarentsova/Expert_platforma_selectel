-- Apply explicitly to a staging database first. No changes to historical orders.
BEGIN;
CREATE TABLE palata_pilot_profiles (
  user_id uuid PRIMARY KEY REFERENCES palata_users(id),
  public_no bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  formats text[] NOT NULL DEFAULT '{}',
  remote boolean NOT NULL DEFAULT true,
  topics text NOT NULL DEFAULT '',
  contributions text[] NOT NULL DEFAULT '{}',
  sro_checked_by uuid REFERENCES palata_users(id),
  sro_checked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE palata_pilot_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  author_id uuid NOT NULL REFERENCES palata_users(id),
  source text NOT NULL CHECK (source IN ('external','chamber','expert')),
  kind text NOT NULL CHECK (kind IN ('exam','review','transfer','joint','court','corporate')),
  scope text NOT NULL CHECK (scope IN ('market','direct','closed')),
  target_id uuid REFERENCES palata_users(id),
  parent_id uuid REFERENCES palata_pilot_jobs(id),
  directions uuid[] NOT NULL DEFAULT '{}',
  region_id uuid REFERENCES palata_regions(id),
  summary text NOT NULL,
  budget integer CHECK (budget>=0),
  due date,
  review_author uuid REFERENCES palata_users(id),
  allow_market boolean NOT NULL DEFAULT false,
  nonce uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (author_id,nonce),
  CHECK ((scope='direct')=(target_id IS NOT NULL)),
  CHECK (author_id IS DISTINCT FROM target_id),
  CHECK (kind NOT IN ('court','corporate') OR scope='closed'),
  CHECK (scope<>'market' OR cardinality(directions)>0)
);
CREATE TABLE palata_pilot_cases (
  job_id uuid PRIMARY KEY REFERENCES palata_pilot_jobs(id),
  owner_id uuid NOT NULL REFERENCES palata_users(id),
  candidates bigint[] NOT NULL DEFAULT '{}',
  stage text NOT NULL CHECK (stage IN ('selection','approval','answered','closed')),
  note text NOT NULL DEFAULT '',
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE palata_pilot_threads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id uuid NOT NULL REFERENCES palata_pilot_jobs(id),
  expert_id uuid NOT NULL REFERENCES palata_users(id),
  state text NOT NULL DEFAULT 'talk' CHECK (state IN ('talk','declined','active','delivered','done','cancelled')),
  price integer CHECK(price>=0),
  due date,
  author_ok boolean NOT NULL DEFAULT false,
  expert_ok boolean NOT NULL DEFAULT false,
  revision integer NOT NULL DEFAULT 0,
  opened_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(job_id,expert_id)
);
CREATE UNIQUE INDEX pilot_one_winner ON palata_pilot_threads(job_id) WHERE opened_at IS NOT NULL;
CREATE TABLE palata_pilot_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  job_id uuid NOT NULL REFERENCES palata_pilot_jobs(id),
  thread_id uuid REFERENCES palata_pilot_threads(id),
  actor uuid NOT NULL REFERENCES palata_users(id),
  action text NOT NULL,
  body text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX pilot_thread_history ON palata_pilot_events(thread_id,id);
CREATE TABLE palata_pilot_stars (
  thread_id uuid NOT NULL REFERENCES palata_pilot_threads(id),
  reviewer uuid NOT NULL REFERENCES palata_users(id),
  recipient uuid NOT NULL REFERENCES palata_users(id),
  as_expert boolean NOT NULL,
  score smallint NOT NULL CHECK(score BETWEEN 1 AND 5),
  feedback text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(thread_id,reviewer),
  CHECK(reviewer<>recipient)
);
CREATE INDEX pilot_threads_expert ON palata_pilot_threads(expert_id);
CREATE INDEX pilot_jobs_author ON palata_pilot_jobs(author_id);
-- The pilot never treats a self-declared SRO flag as confirmation.
-- Derive eligible directions from the issuer's active registry, not posted profile fields.
CREATE VIEW palata_pilot_eligible AS
SELECT u.id, p.experience_years, p.business_trip_ready, p.accepts_requests,
       array_agg(DISTINCT d.id) AS directions,
       ARRAY(SELECT region_id FROM palata_expert_regions WHERE expert_id=u.id) AS regions
FROM palata_users u
JOIN palata_expert_profiles p ON p.user_id=u.id
JOIN palata_expert_certificates ec ON ec.expert_id=u.id AND ec.status='verified'
JOIN palata_certificates c ON
  upper(regexp_replace(c.certificate_number,'[№#[:space:]]','','g')) =
  upper(regexp_replace(ec.certificate_number,'[№#[:space:]]','','g'))
  AND lower(regexp_replace(trim(c.expert_full_name),'[[:space:]]+',' ','g')) =
      lower(regexp_replace(trim(u.full_name),'[[:space:]]+',' ','g'))
JOIN palata_specialty_codes sc ON sc.is_active AND
  sc.code=ANY(regexp_split_to_array(trim(c.specialty_code),'[[:space:]]*[,;][[:space:]]*'))
JOIN palata_expertise_directions d ON d.id=sc.expertise_direction_id AND d.is_active
WHERE u.role='expert' AND u.is_active AND c.is_active
 AND (now() AT TIME ZONE 'Europe/Moscow')::date BETWEEN c.valid_from AND c.valid_to
GROUP BY u.id,p.user_id,p.experience_years,p.business_trip_ready,p.accepts_requests;
COMMIT;
