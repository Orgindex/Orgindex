-- Per-member resumable queue for Bolagsverket retained-source review.
-- This migration creates an unused queue; the existing production worker is unchanged.
-- A member's companion documents must be processed together.
CREATE TABLE IF NOT EXISTS public.orgindex_bv_member_reviews (
    source_url text NOT NULL,
    parser_version text NOT NULL,
    archive_sha256 text NOT NULL CHECK (archive_sha256 ~ '^[0-9a-f]{64}$'),
    archive_member text NOT NULL CHECK (length(archive_member) BETWEEN 15 AND 128),
    status text NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending','running','completed','blocked','failed')),
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 3),
    lease_until timestamptz,
    next_attempt_at timestamptz,
    encoded_bytes bigint NOT NULL CHECK (encoded_bytes >= 0),
    decoded_bytes bigint NOT NULL CHECK (decoded_bytes >= 0),
    source_documents integer NOT NULL CHECK (source_documents > 0),
    last_error text,
    inserted_rows integer NOT NULL DEFAULT 0 CHECK (inserted_rows >= 0),
    already_present_rows integer NOT NULL DEFAULT 0 CHECK (already_present_rows >= 0),
    unresolved_documents integer CHECK (unresolved_documents >= 0),
    conflict_entries integer CHECK (conflict_entries >= 0),
    updated_at timestamptz NOT NULL DEFAULT now(),
    completed_at timestamptz,
    PRIMARY KEY (source_url,parser_version,archive_member),
    FOREIGN KEY (source_url,parser_version)
        REFERENCES public.orgindex_bv_quality_reviews(source_url,parser_version),
    CHECK ((status = 'running') = (lease_until IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS orgindex_bv_member_reviews_pending_idx
    ON public.orgindex_bv_member_reviews
    (parser_version, next_attempt_at, source_url, archive_member)
    WHERE status IN ('pending','failed');
