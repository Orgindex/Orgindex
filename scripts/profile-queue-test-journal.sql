-- Test branch only. Do not execute against production until isolated tests pass.
-- A persistent journal is necessary because the existing backlog is a view.
CREATE TABLE IF NOT EXISTS orgindex_profile_queue_journal (
 orgnr text PRIMARY KEY,
 status text NOT NULL CHECK (status IN ('held','saved','verified')),
 expected_phone text,
 expected_website text,
 source_url text,
 next_attempt_at timestamptz,
 saved_at timestamptz,
 verified_at timestamptz,
 CHECK (orgnr ~ '^[0-9]{2}[2-9][0-9]{7}$')
);
CREATE INDEX IF NOT EXISTS orgindex_profile_queue_pending_idx
 ON orgindex_profile_queue_journal (status,next_attempt_at,orgnr);
-- No production data changes are performed by this file.
