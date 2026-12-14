CREATE TABLE IF NOT EXISTS orgindex_profile_queue_state (
 job text PRIMARY KEY,
 cursor text NOT NULL DEFAULT '0000000000' CHECK(cursor ~ '^[0-9]{10}$'),
 last_step integer NOT NULL DEFAULT 0 CHECK(last_step>=0),
 enabled boolean NOT NULL DEFAULT false,
 next_due_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 receipt jsonb NOT NULL DEFAULT '{}'::jsonb
);
