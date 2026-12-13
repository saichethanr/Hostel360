-- Apply as the schema owner after the admission heads migration.
-- Students uploaded from the hostel admission register carry gender,
-- disability, religion & caste, date of birth and reservation group, and get
-- a Hostel ID (HST...) as their student code. A student sets their password
-- with that Hostel ID after proving their phone with a one-time SMS code.
BEGIN;
SET LOCAL search_path TO hostel360;
ALTER TABLE students
  ADD COLUMN gender TEXT NOT NULL DEFAULT '',
  ADD COLUMN disability TEXT NOT NULL DEFAULT '',
  ADD COLUMN religion_caste TEXT NOT NULL DEFAULT '',
  ADD COLUMN dob TEXT NOT NULL DEFAULT '',
  ADD COLUMN caste_group TEXT NOT NULL DEFAULT '';

-- One pending phone code per student. code_hash holds the reference that checks
-- the code (Message Central's verification ID, or a salted hash), never the
-- code. After it is verified, a hash of a short-lived token allows setting the
-- password.
CREATE TABLE phone_codes (
  community_id INTEGER NOT NULL DEFAULT nullif(current_setting('app.community_id',true),'')::integer REFERENCES communities(id),
  student_id INTEGER NOT NULL,
  code_hash TEXT NOT NULL,
  sent_at BIGINT NOT NULL,
  expires BIGINT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  token_hash TEXT,
  PRIMARY KEY (community_id,student_id)
);
ALTER TABLE phone_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE phone_codes FORCE ROW LEVEL SECURITY;
CREATE POLICY community_isolation ON phone_codes
  USING (community_id=nullif(current_setting('app.community_id',true),'')::integer)
  WITH CHECK (community_id=nullif(current_setting('app.community_id',true),'')::integer);
REVOKE ALL ON phone_codes FROM PUBLIC;

DO $$
DECLARE r TEXT;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon','authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname=r) THEN
      EXECUTE format('REVOKE ALL ON phone_codes FROM %I',r);
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='hostel360_app') THEN
    GRANT SELECT,INSERT,UPDATE,DELETE ON phone_codes TO hostel360_app;
  END IF;
END $$;
INSERT INTO schema_migrations(version) VALUES ('20261130010000');
COMMIT;
