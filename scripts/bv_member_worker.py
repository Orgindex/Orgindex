"""Opt-in, bounded worker for the per-member Bolagsverket quality-review queue.

Not wired into the production cron until SQL and integration tests pass.
One archive member includes all its companion documents. Existing accounts and
source archives are immutable. All account inserts and job completion are atomic.
"""
from __future__ import annotations

import json
import os
import re

from scripts.bv_memory import (
    CLAIM_LOCK, COMMIT_LOCK, MAX_CONCURRENT_IMPORTS, PARSER_VERSION,
    ImportFailure, URL_PATTERN, json_text,
)
from scripts.bv_review import (
    MAX_ENTRIES, MAX_ENCODED_BYTES, MAX_DOCUMENT_BYTES, MAX_DECODED_BYTES,
    ReviewFailure, parse_retained,
)
from scripts.bv_parse import ParseError

EXPIRE_SQL = """UPDATE public.orgindex_bv_member_reviews
SET status='failed',lease_until=NULL,next_attempt_at=NULL,
    last_error='member_lease_expired',updated_at=now()
WHERE status='running' AND lease_until<=now() AND attempts>=3
RETURNING archive_member"""

CLAIM_SQL = """WITH picked AS (
 SELECT m.source_url,m.parser_version,m.archive_member
 FROM public.orgindex_bv_member_reviews m
 JOIN public.orgindex_bv_archive_imports a USING(source_url)
 JOIN public.orgindex_bv_quality_reviews q
   ON (q.source_url=m.source_url AND q.parser_version=m.parser_version)
 WHERE m.parser_version=$1 AND m.attempts<3
   AND m.source_url=ANY($3::text[])
   AND m.archive_sha256=a.sha256 AND m.archive_sha256=q.archive_sha256
   AND (m.status='pending' OR
        (m.status='failed' AND (m.next_attempt_at IS NULL OR m.next_attempt_at<=now())) OR
        (m.status='running' AND m.lease_until<=now()))
   AND NOT EXISTS (SELECT 1 FROM public.orgindex_bolagsverket_file_queue
                   WHERE status<>'completed')
   AND ((SELECT count(*) FROM public.orgindex_bv_member_reviews
         WHERE status='running' AND lease_until>now())
        +(SELECT count(*) FROM public.orgindex_bv_quality_reviews
          WHERE status='running' AND lease_until>now())
        +(SELECT count(*) FROM public.orgindex_bolagsverket_file_queue
          WHERE status='running' AND lease_until>now()))<$2::int
 ORDER BY m.source_url,m.archive_member
 FOR UPDATE OF m SKIP LOCKED LIMIT 1
) UPDATE public.orgindex_bv_member_reviews m
SET status='running',attempts=m.attempts+1,
    lease_until=now()+interval '5 minutes',
    next_attempt_at=NULL,last_error=NULL,updated_at=now()
FROM picked p WHERE m.source_url=p.source_url
 AND m.parser_version=p.parser_version AND m.archive_member=p.archive_member
RETURNING m.source_url,m.parser_version,m.archive_sha256,
          m.archive_member,m.attempts,m.lease_until"""

# Enforce limits IN PostgreSQL before returning raw documents to Python.
# Every companion of this member is included, even if its skip reason differs.
LOAD_SQL = """WITH archive AS MATERIALIZED (
 SELECT sha256,diagnostics FROM public.orgindex_bv_archive_imports
 WHERE source_url=$1 AND sha256=$2
), docs AS MATERIALIZED (
 SELECT e.value FROM archive a CROSS JOIN LATERAL
 jsonb_array_elements(coalesce(a.diagnostics->'skipped','[]'::jsonb)) e(value)
 WHERE e.value->>'archive_member'=$3
), counts AS (
 SELECT count(*)::int entries,
        coalesce(sum(octet_length(value->>'content')),0)::bigint encoded
 FROM docs
)
SELECT a.sha256,c.entries,c.encoded,
 CASE WHEN c.entries BETWEEN 1 AND $4::int AND c.encoded<=$5::bigint
 THEN (SELECT jsonb_agg(value) FROM docs) ELSE NULL END AS retained
FROM archive a CROSS JOIN counts c"""

COMMIT_SQL = """WITH owned AS MATERIALIZED (
 SELECT m.source_url,m.parser_version,m.archive_member
 FROM public.orgindex_bv_member_reviews m
 JOIN public.orgindex_bv_archive_imports a USING(source_url)
 WHERE m.source_url=$1 AND m.parser_version=$2
   AND m.archive_member=$3 AND m.status='running'
   AND m.attempts=$4::int AND m.archive_sha256=$5 AND a.sha256=$5
   AND m.lease_until=$6::timestamptz AND m.lease_until>clock_timestamp()
 FOR UPDATE OF m FOR SHARE OF a
), staging AS MATERIALIZED (
 SELECT * FROM jsonb_to_recordset($7::jsonb) AS r(
   orgnr text,period_start date,period_end date,reporting_scope text,currency text,
   net_revenue numeric,operating_profit numeric,profit_after_financial_items numeric,
   net_profit numeric,total_assets numeric,equity numeric,employees numeric,
   source_document_id text)
), matched AS MATERIALIZED (
 SELECT s.* FROM staging s JOIN public.orgindex_companies c USING(orgnr)
 WHERE EXISTS(SELECT 1 FROM owned)
), inserted AS (
 INSERT INTO public.orgindex_annual_accounts
 (orgnr,period_start,period_end,reporting_scope,currency,net_revenue,
  operating_profit,profit_after_financial_items,net_profit,total_assets,
  equity,employees,source_document_id,source)
 SELECT orgnr,period_start,period_end,reporting_scope,currency,net_revenue,
  operating_profit,profit_after_financial_items,net_profit,total_assets,
  equity,employees,source_document_id,'Bolagsverket'
 FROM matched ORDER BY orgnr,period_start,period_end,reporting_scope
 ON CONFLICT(orgnr,period_start,period_end,reporting_scope) DO NOTHING
 RETURNING orgnr
), totals AS (
 SELECT (SELECT count(*)::int FROM inserted) added,
        (SELECT count(*)::int FROM matched)-(SELECT count(*)::int FROM inserted) existing
)
UPDATE public.orgindex_bv_member_reviews m
SET status='completed',lease_until=NULL,next_attempt_at=NULL,
    inserted_rows=t.added,already_present_rows=t.existing,
    completed_at=now(),updated_at=now(),last_error=NULL,
    unresolved_documents=($8::jsonb->>'unresolved_documents')::int,
    conflict_entries=($8::jsonb->>'conflict_entries')::int
FROM owned o,totals t
WHERE m.source_url=o.source_url AND m.parser_version=o.parser_version
 AND m.archive_member=o.archive_member
RETURNING m.inserted_rows,m.already_present_rows"""

FAIL_SQL = """UPDATE public.orgindex_bv_member_reviews
SET status=CASE WHEN $8::boolean THEN 'blocked' ELSE 'failed' END,
    lease_until=NULL,updated_at=now(),last_error=$7,
    next_attempt_at=CASE WHEN $8::boolean OR attempts>=3 THEN NULL
      ELSE now()+(60*attempts)*interval '1 second' END
WHERE source_url=$1 AND parser_version=$2 AND archive_member=$3
 AND attempts=$4::int AND archive_sha256=$5
 AND lease_until=$6::timestamptz AND status='running'
 AND lease_until>clock_timestamp()
RETURNING archive_member"""


def claim(db):
    # Explicit pilot scope; an unset or invalid allowlist must never run work.
    allowed = [url.strip() for url in os.environ.get("BV_MEMBER_REVIEW_PILOT_URLS", "").split(",")
               if url.strip()]
    if not allowed or len(allowed) > 5 or any(not URL_PATTERN.fullmatch(url) for url in allowed):
        return None
    # Expire exhausted leases and claim one member under the same lock.
    _, rows = db.locked_transaction([(EXPIRE_SQL, []),
                                      (CLAIM_SQL, [PARSER_VERSION, MAX_CONCURRENT_IMPORTS, allowed])],
                                     CLAIM_LOCK)
    return rows[0] if rows else None


def run_one(db):
    job = claim(db)
    if job is None:
        return {"state": "member_idle"}
    guards = [job["source_url"], job["parser_version"], job["archive_member"],
              int(job["attempts"]), job["archive_sha256"], job["lease_until"]]
    try:
        if not URL_PATTERN.fullmatch(guards[0]) or guards[1] != PARSER_VERSION:
            raise ReviewFailure("member_invalid_job")
        source = db.sql(LOAD_SQL, [guards[0], guards[4], guards[2],
                                   MAX_ENTRIES, MAX_ENCODED_BYTES])
        if not source or source[0]["sha256"] != guards[4]:
            raise ReviewFailure("member_archive_changed")
        payload = source[0].get("retained")
        if payload is None:
            reason = ("member_entries_limit" if int(source[0].get("entries") or 0)>MAX_ENTRIES
                      else "member_encoded_limit")
            raise ReviewFailure(reason)
        if isinstance(payload, str):
            payload = json.loads(payload)
        if not payload or any(e.get("archive_member") != guards[2] for e in payload):
            raise ReviewFailure("member_source_mismatch")
        rows, summary = parse_retained(payload)
        del payload, source
        saved = db.locked_transaction(
            [(COMMIT_SQL, guards + [json_text(rows), json_text(summary)])], COMMIT_LOCK)[0]
        if not saved:
            raise ReviewFailure("member_lease_or_source_changed")
        return dict(state="member_completed", archive_member=guards[2],
                    parsed_rows=len(rows), unresolved_documents=summary["unresolved_documents"],
                    conflict_entries=summary["conflict_entries"], **saved[0])
    except Exception as exc:
        terminal = isinstance(exc, (ReviewFailure, ParseError))
        message = (str(exc) if isinstance(exc, ImportFailure) else
                   "member_parse_failed" if isinstance(exc, ParseError) else type(exc).__name__)
        message = re.sub(r"[^A-Za-z0-9_:.-]", "_", message)[:200]
        db.sql(FAIL_SQL, guards + [message, terminal])
        raise ImportFailure(message) from None
