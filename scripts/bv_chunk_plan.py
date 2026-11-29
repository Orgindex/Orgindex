"""Bounded, metadata-only planning for retained Bolagsverket review members.

No source bytes are loaded, decoded or written here. A member is indivisible:
its targeted documents and *all* companion documents must stay together.
Oversized/unknown members remain blocked until a separate safe parser exists.
"""
from __future__ import annotations

from collections import defaultdict
from scripts.bv_review import (
    MAX_DOCUMENT_BYTES, MAX_DECODED_BYTES, MAX_ENCODED_BYTES,
    MAX_ENTRIES, MAX_MEMBERS, TARGET_REASONS,
)


class InvalidPlan(ValueError):
    pass


def plan_members(metadata: list[dict]) -> tuple[list[list[dict]], list[dict]]:
    """Return bounded batches plus members requiring separate oversized processing.

    Metadata rows require archive_member, document, reason, encoded_bytes and
    content_bytes. encoded_bytes is the UTF-8 byte length of retained content.
    Missing or malformed size metadata is always blocked, never guessed.
    """
    selected = {r["archive_member"] for r in metadata
                if r.get("reason") in TARGET_REASONS and isinstance(r.get("archive_member"), str)}
    grouped = defaultdict(list)
    for row in metadata:
        member = row.get("archive_member")
        if member in selected:
            grouped[member].append(row)
    batches, blocked, current = [], [], []
    encoded_total = decoded_total = entries_total = 0

    def finish():
        nonlocal current, encoded_total, decoded_total, entries_total
        if current:
            batches.append(current)
        current = []
        encoded_total = decoded_total = entries_total = 0

    for member in sorted(grouped):
        rows = grouped[member]
        valid = all(isinstance(r.get("document"), str) and
                    type(r.get("encoded_bytes")) is int and r["encoded_bytes"] >= 0 and
                    type(r.get("content_bytes")) is int and r["content_bytes"] > 0
                    for r in rows)
        if not valid:
            blocked.append(dict(archive_member=member, reason="unknown_or_invalid_size", source_documents=len(rows)))
            continue
        size = sum(r["encoded_bytes"] for r in rows)
        decoded = sum(r["content_bytes"] for r in rows)
        reason = None
        if any(r["content_bytes"] > MAX_DOCUMENT_BYTES for r in rows):
            reason = "document_size_limit"
        elif size > MAX_ENCODED_BYTES:
            reason = "member_encoded_limit"
        elif decoded > MAX_DECODED_BYTES:
            reason = "member_decoded_limit"
        elif len(rows) > MAX_ENTRIES:
            reason = "member_entry_limit"
        if reason:
            blocked.append(dict(archive_member=member, reason=reason,
                                encoded_bytes=size, decoded_bytes=decoded, source_documents=len(rows)))
            continue
        if (current and (encoded_total + size > MAX_ENCODED_BYTES or
                         decoded_total + decoded > MAX_DECODED_BYTES or
                         entries_total + len(rows) > MAX_ENTRIES or
                         len(current) >= MAX_MEMBERS)):
            finish()
        current.append(dict(archive_member=member, encoded_bytes=size,
                            decoded_bytes=decoded, source_documents=len(rows)))
        encoded_total += size
        decoded_total += decoded
        entries_total += len(rows)
    finish()
    return batches, blocked


# PostgreSQL response includes sizes only, never diagnostic document bodies.
# The member selection includes all companion rows regardless of skip reason.
METADATA_SQL = """WITH archive AS MATERIALIZED (
 SELECT diagnostics FROM public.orgindex_bv_archive_imports
 WHERE source_url=$1 AND sha256=$2
), entries AS MATERIALIZED (
 SELECT e.value FROM archive a
 CROSS JOIN LATERAL jsonb_array_elements(coalesce(a.diagnostics->'skipped','[]'::jsonb)) e(value)
), targets AS (
 SELECT DISTINCT value->>'archive_member' AS member FROM entries
 WHERE value->>'reason' IN ('missing_or_ambiguous_company_period',
                           'no_unambiguous_revenue_or_profit')
)
SELECT e.value->>'archive_member' AS archive_member,
       e.value->>'document' AS document,
       e.value->>'reason' AS reason,
       CASE WHEN jsonb_typeof(e.value->'content')='string'
         THEN octet_length(e.value->>'content') ELSE NULL END AS encoded_bytes,
       CASE WHEN jsonb_typeof(e.value->'content_bytes')='number'
         THEN (e.value->>'content_bytes')::bigint
         WHEN e.value->>'content_encoding' IS NULL
              AND jsonb_typeof(e.value->'content')='string'
         THEN octet_length(e.value->>'content')::bigint
         ELSE NULL END AS content_bytes
FROM entries e JOIN targets t
  ON e.value->>'archive_member' IS NOT DISTINCT FROM t.member
ORDER BY archive_member,document"""

def queue_records(batches: list[list[dict]], blocked: list[dict]) -> list[dict]:
    """Produce immutable, retry-safe queue rows without document contents."""
    ready = [dict(member, status="pending", last_error=None)
             for batch in batches for member in batch]
    excluded = [dict(archive_member=member["archive_member"],
                     encoded_bytes=member.get("encoded_bytes", 0),
                     decoded_bytes=member.get("decoded_bytes", 0),
                     source_documents=member.get("source_documents", 1),
                     status="blocked", last_error=member["reason"])
                for member in blocked]
    return ready + excluded


# Require the matching review job and archive SHA; never override already queued
# or completed members on repeated calls. Only bounded metadata is transmitted.
SEED_SQL = """WITH owned AS (
 SELECT q.source_url FROM public.orgindex_bv_quality_reviews q
 JOIN public.orgindex_bv_archive_imports a USING(source_url)
 WHERE q.source_url=$1 AND q.parser_version=$2
   AND q.archive_sha256=$3 AND a.sha256=$3
), added AS (
 INSERT INTO public.orgindex_bv_member_reviews
 (source_url,parser_version,archive_sha256,archive_member,status,
  encoded_bytes,decoded_bytes,source_documents,last_error)
 SELECT $1,$2,$3,r.archive_member,r.status,r.encoded_bytes,
        r.decoded_bytes,r.source_documents,r.last_error
 FROM jsonb_to_recordset($4::jsonb) AS r(
   archive_member text,status text,encoded_bytes bigint,
   decoded_bytes bigint,source_documents integer,last_error text)
 WHERE EXISTS (SELECT 1 FROM owned)
 ON CONFLICT (source_url,parser_version,archive_member) DO NOTHING
 RETURNING 1
) SELECT count(*)::int AS seeded FROM added"""
