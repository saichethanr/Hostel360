-- Apply as the schema owner after the Hostel ID migration.
-- The admission register's class is year + department ("2 EC"); register
-- students are in the odd (first) semester of that year when uploaded.
-- Row-level security is forced, so update each community in turn.
BEGIN;
SET LOCAL search_path TO hostel360;
ALTER TABLE students ADD COLUMN semester INTEGER NOT NULL DEFAULT 0;
DO $$
DECLARE c integer;
BEGIN
  FOR c IN SELECT id FROM communities LOOP
    PERFORM set_config('app.community_id', c::text, true);
    UPDATE students SET semester = year * 2 - 1,
      admission_type = CASE WHEN year = 1 THEN 'Fresher' ELSE 'Existing' END
    WHERE code LIKE 'HST%' AND year BETWEEN 1 AND 6;
  END LOOP;
END $$;
INSERT INTO schema_migrations(version) VALUES ('20261201010000');
COMMIT;
