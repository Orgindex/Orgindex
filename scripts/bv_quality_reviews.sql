-- Jobs are seeded explicitly after reviewing their source and archive SHA.
-- Completion means the bounded review ran, not that every source issue is fixed.
CREATE TABLE IF NOT EXISTS public.orgindex_bv_quality_reviews (
    source_url text NOT NULL REFERENCES public.orgindex_bv_archive_imports(source_url),
    parser_version text NOT NULL,
    archive_sha256 text NOT NULL CHECK (archive_sha256 ~ '^[0-9a-f]{64}$'),
    status text NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending','running','completed','failed')),
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 3),
    lease_until timestamptz,
    next_attempt_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    started_at timestamptz,
    completed_at timestamptz,
    last_error text,
    needs_review boolean NOT NULL DEFAULT false,
    candidate_members integer CHECK (candidate_members >= 0),
    source_documents integer CHECK (source_documents >= 0),
    parsed_rows integer CHECK (parsed_rows >= 0),
    inserted_rows integer CHECK (inserted_rows >= 0),
    already_present_rows integer CHECK (already_present_rows >= 0),
    unmatched_rows integer CHECK (unmatched_rows >= 0),
    unresolved_documents integer CHECK (unresolved_documents >= 0),
    conflict_entries integer CHECK (conflict_entries >= 0),
    review_result jsonb,
    PRIMARY KEY (source_url, parser_version),
    CHECK ((status = 'running') = (lease_until IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS orgindex_bv_quality_reviews_pending_idx
ON public.orgindex_bv_quality_reviews (parser_version, next_attempt_at, created_at)
WHERE status <> 'completed' AND NOT needs_review;
