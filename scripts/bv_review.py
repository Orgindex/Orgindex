"""Bounded, explicitly queued reviews of retained Bolagsverket source documents.

Called only inside the existing authenticated cron handler and process lock.
Original archive diagnostics, companies and existing accounts are never changed.
"""
from __future__ import annotations

import base64
from datetime import date
import gzip
import hashlib
from io import BytesIO
import json
from pathlib import PurePosixPath
import re
import zipfile

from scripts.bv_memory import (
    CLAIM_LOCK, COMMIT_LOCK, MAX_CONCURRENT_IMPORTS, PARSER_VERSION,
    ImportFailure, URL_PATTERN, json_text,
)
from scripts.bv_parse import ParseError, parse_archive

TARGET_REASONS = frozenset(("missing_or_ambiguous_company_period",
                            "no_unambiguous_revenue_or_profit"))
MAX_ATTEMPTS = 3
MAX_ENTRIES = 256
MAX_MEMBERS = 128
MAX_ENCODED_BYTES = 32 * 1024 * 1024
MAX_DOCUMENT_BYTES = 16 * 1024 * 1024
MAX_DECODED_BYTES = 64 * 1024 * 1024
MEMBER_PATTERN = re.compile(r"([0-9]{10})_([0-9]{4}-[0-9]{2}-[0-9]{2})[.]zip\Z")


class ReviewFailure(ImportFailure):
    """A deterministic source/bound failure needs inspection, not blind retries."""


EXPIRE_SQL = """UPDATE public.orgindex_bv_quality_reviews
 SET status='failed',lease_until=NULL,next_attempt_at=NULL,updated_at=now(),
     last_error='review_lease_expired',needs_review=true
 WHERE parser_version=$1 AND status='running' AND lease_until<=now() AND attempts>=3
 RETURNING source_url"""

CLAIM_SQL = """WITH candidate AS (
 SELECT q.source_url,q.parser_version FROM public.orgindex_bv_quality_reviews q
 WHERE q.parser_version=$1 AND q.attempts<3 AND NOT q.needs_review
   AND ((q.status IN ('pending','failed')
         AND (q.next_attempt_at IS NULL OR q.next_attempt_at<=now()))
        OR (q.status='running' AND q.lease_until<=now()))
   AND NOT EXISTS (SELECT 1 FROM public.orgindex_bolagsverket_file_queue
                   WHERE status<>'completed')
   AND ((SELECT count(*) FROM public.orgindex_bv_quality_reviews
         WHERE status='running' AND lease_until>now())
        +(SELECT count(*) FROM public.orgindex_bolagsverket_file_queue
          WHERE status='running' AND lease_until>now()))<$2::int
 ORDER BY q.created_at,q.source_url
 FOR UPDATE OF q SKIP LOCKED LIMIT 1
) UPDATE public.orgindex_bv_quality_reviews q
 SET status='running',attempts=q.attempts+1,lease_until=now()+interval '5 minutes',
     started_at=coalesce(q.started_at,now()),updated_at=now(),last_error=NULL,
     next_attempt_at=NULL
 FROM candidate c WHERE q.source_url=c.source_url AND q.parser_version=c.parser_version
 RETURNING q.source_url,q.parser_version,q.archive_sha256,q.attempts,q.lease_until"""

# Limit the response before transferring raw document strings into the worker.
# Every retained companion of a targeted member is selected, whatever its reason.
LOAD_SQL = """WITH archive AS MATERIALIZED (
 SELECT sha256,diagnostics FROM public.orgindex_bv_archive_imports
 WHERE source_url=$1 AND sha256=$2
), targets AS MATERIALIZED (
 SELECT DISTINCT e.value->>'archive_member' AS archive_member FROM archive a
 CROSS JOIN LATERAL jsonb_array_elements(coalesce(a.diagnostics->'skipped','[]'::jsonb)) e(value)
 WHERE e.value->>'reason' IN ('missing_or_ambiguous_company_period','no_unambiguous_revenue_or_profit')
), entries AS MATERIALIZED (
 SELECT e.value FROM archive a
 CROSS JOIN LATERAL jsonb_array_elements(coalesce(a.diagnostics->'skipped','[]'::jsonb)) e(value)
 WHERE EXISTS (SELECT 1 FROM targets t
               WHERE t.archive_member IS NOT DISTINCT FROM e.value->>'archive_member')
), bounds AS (
 SELECT count(*)::int AS entry_count,
        coalesce(sum(octet_length(value->>'content')),0)::bigint AS encoded_bytes,
        (SELECT count(*)::int FROM targets) AS member_count FROM entries
) SELECT a.sha256,b.entry_count,b.encoded_bytes,b.member_count,
 CASE WHEN b.entry_count<=$3::int AND b.encoded_bytes<=$4::bigint AND b.member_count<=$5::int
      THEN coalesce((SELECT jsonb_agg(value) FROM entries),'[]'::jsonb)
      ELSE NULL END AS retained
 FROM archive a CROSS JOIN bounds b"""

COMMIT_SQL = """WITH owned AS MATERIALIZED (
 SELECT q.source_url,q.parser_version FROM public.orgindex_bv_quality_reviews q
 JOIN public.orgindex_bv_archive_imports a ON a.source_url=q.source_url
 WHERE q.source_url=$1 AND q.parser_version=$2 AND q.status='running'
   AND q.attempts=$3::int AND q.archive_sha256=$4 AND a.sha256=$4
   AND q.lease_until=$5::timestamptz AND q.lease_until>clock_timestamp()
 FOR UPDATE OF q FOR SHARE OF a
), staging AS MATERIALIZED (
 SELECT * FROM jsonb_to_recordset($6::jsonb) AS r(
   orgnr text,period_start date,period_end date,reporting_scope text,currency text,
   net_revenue numeric,operating_profit numeric,profit_after_financial_items numeric,
   net_profit numeric,total_assets numeric,equity numeric,employees numeric,source_document_id text)
), matched AS MATERIALIZED (
 SELECT s.* FROM staging s JOIN public.orgindex_companies c USING(orgnr)
 WHERE EXISTS(SELECT 1 FROM owned)
), inserted AS (
 INSERT INTO public.orgindex_annual_accounts
   (orgnr,period_start,period_end,reporting_scope,currency,net_revenue,operating_profit,
    profit_after_financial_items,net_profit,total_assets,equity,employees,source_document_id,source)
 SELECT orgnr,period_start,period_end,reporting_scope,currency,net_revenue,operating_profit,
    profit_after_financial_items,net_profit,total_assets,equity,employees,source_document_id,'Bolagsverket'
 FROM matched ORDER BY orgnr,period_start,period_end,reporting_scope
 ON CONFLICT(orgnr,period_start,period_end,reporting_scope) DO NOTHING
 RETURNING orgnr,period_start,period_end,reporting_scope,source_document_id
), unmatched AS MATERIALIZED (
 SELECT orgnr,period_start,period_end,reporting_scope,source_document_id FROM staging s
 WHERE NOT EXISTS(SELECT 1 FROM public.orgindex_companies c WHERE c.orgnr=s.orgnr)
), counts AS (
 SELECT (SELECT count(*)::int FROM inserted) AS added,
        (SELECT count(*)::int FROM matched)-(SELECT count(*)::int FROM inserted) AS already_present,
        (SELECT count(*)::int FROM unmatched) AS unmatched
) UPDATE public.orgindex_bv_quality_reviews q
 SET status='completed',lease_until=NULL,next_attempt_at=NULL,completed_at=now(),updated_at=now(),
     candidate_members=($7::jsonb->>'candidate_members')::int,
     source_documents=($7::jsonb->>'source_documents')::int,
     parsed_rows=jsonb_array_length($6::jsonb),inserted_rows=c.added,
     already_present_rows=c.already_present,unmatched_rows=c.unmatched,
     unresolved_documents=($7::jsonb->>'unresolved_documents')::int,
     conflict_entries=($7::jsonb->>'conflict_entries')::int,
     needs_review=(c.unmatched>0 OR ($7::jsonb->>'unresolved_documents')::int>0
                  OR ($7::jsonb->>'conflict_entries')::int>0),
     last_error=NULL,
     review_result=$7::jsonb || jsonb_build_object(
       'inserted_accounts',coalesce((SELECT jsonb_agg(to_jsonb(i)) FROM inserted i),'[]'::jsonb),
       'unmatched_accounts',coalesce((SELECT jsonb_agg(to_jsonb(u)) FROM unmatched u),'[]'::jsonb))
 FROM owned o,counts c WHERE q.source_url=o.source_url AND q.parser_version=o.parser_version
 RETURNING q.inserted_rows,q.already_present_rows,q.unmatched_rows,q.needs_review"""

FAIL_SQL = """UPDATE public.orgindex_bv_quality_reviews
 SET status='failed',lease_until=NULL,updated_at=now(),last_error=$6,
     needs_review=($7::boolean OR attempts>=3),
     next_attempt_at=CASE WHEN $7::boolean OR attempts>=3 THEN NULL
       ELSE now()+(60*attempts)*interval '1 second' END
 WHERE source_url=$1 AND parser_version=$2 AND status='running' AND attempts=$3::int
   AND archive_sha256=$4 AND lease_until=$5::timestamptz AND lease_until>clock_timestamp()
 RETURNING source_url"""


def claim(db):
    _, rows = db.locked_transaction([
        (EXPIRE_SQL, [PARSER_VERSION]),
        (CLAIM_SQL, [PARSER_VERSION, MAX_CONCURRENT_IMPORTS]),
    ], CLAIM_LOCK)
    return rows[0] if rows else None


def _identity(entry):
    member, document = entry.get("archive_member"), entry.get("document")
    match = MEMBER_PATTERN.fullmatch(member) if isinstance(member, str) else None
    if not match:
        raise ReviewFailure("review_invalid_member")
    try:
        date.fromisoformat(match[2])
    except ValueError:
        raise ReviewFailure("review_invalid_member_period") from None
    if (not isinstance(document, str) or not document or len(document)>1024
            or "\\" in document or any(ord(c)<32 for c in document)
            or any(part in ("", ".", "..") or ":" in part for part in document.split("/"))
            or PurePosixPath(document).suffix.lower() not in (".html", ".xhtml", ".xml", ".xbrl")):
        raise ReviewFailure("review_invalid_document")
    return member, document


def _decode(entry, remaining):
    content, encoding = entry.get("content"), entry.get("content_encoding")
    if not isinstance(content, str) or not content:
        raise ReviewFailure("review_missing_content")
    maximum = min(MAX_DOCUMENT_BYTES, remaining)
    declared = entry.get("content_bytes")
    if declared is not None:
        if type(declared) is not int or declared <= 0:
            raise ReviewFailure("review_content_size_invalid")
        if declared > MAX_DOCUMENT_BYTES:
            raise ReviewFailure("review_document_size_limit")
        if declared > remaining:
            raise ReviewFailure("review_total_decoded_limit")
    try:
        if encoding == "gzip+base64":
            packed = base64.b64decode(content, validate=True)
            with gzip.GzipFile(fileobj=BytesIO(packed)) as stream:
                decoded = stream.read(maximum+1)
        elif not encoding:
            decoded = content.encode("utf-8")
        else:
            raise ReviewFailure("review_unknown_encoding")
    except (ValueError, OSError, EOFError, UnicodeError):
        raise ReviewFailure("review_invalid_encoding") from None
    if len(decoded)>maximum or not decoded:
        raise ReviewFailure("review_decoded_limit")
    if declared is not None and declared != len(decoded):
        raise ReviewFailure("review_content_size_mismatch")
    digest = hashlib.sha256(decoded).hexdigest()
    expected = entry.get("content_sha256")
    if expected is not None and expected != digest:
        raise ReviewFailure("review_content_hash_mismatch")
    return decoded, digest


def parse_retained(entries):
    """Rebuild selected members without extracting paths or concealing companions."""
    if not isinstance(entries, list) or len(entries)>MAX_ENTRIES:
        raise ReviewFailure("review_entry_limit")
    if any(not isinstance(e, dict) for e in entries):
        raise ReviewFailure("review_invalid_entry")
    targeted = [e for e in entries if isinstance(e.get("reason"), str)
                and e["reason"] in TARGET_REASONS]
    targets = {_identity(e)[0] for e in targeted}
    if len(targets)>MAX_MEMBERS:
        raise ReviewFailure("review_member_limit")
    selected = [e for e in entries if isinstance(e.get("archive_member"), str)
                and e["archive_member"] in targets]
    encoded = sum(len(e.get("content", "").encode("utf-8"))
                  for e in selected if isinstance(e.get("content"), str))
    if encoded>MAX_ENCODED_BYTES:
        raise ReviewFailure("review_encoded_limit")
    documents, identities, decoded_bytes = {}, {}, 0
    for entry in selected:
        key = _identity(entry)
        content, digest = _decode(entry, MAX_DECODED_BYTES-decoded_bytes)
        decoded_bytes += len(content)
        if key in documents:
            if documents[key] != content:
                raise ReviewFailure("review_conflicting_duplicate_content")
            identities[key]["original_reasons"] = sorted(set(
                identities[key]["original_reasons"]+[str(entry.get("reason") or "unknown")]))
            continue
        documents[key] = content
        identities[key] = dict(archive_member=key[0],document=key[1],content_sha256=digest,
                               content_bytes=len(content),original_reasons=[str(entry.get("reason") or "unknown")])
    with BytesIO() as outer:
        with zipfile.ZipFile(outer, "w", zipfile.ZIP_STORED) as archive:
            for member in sorted(targets):
                with BytesIO() as inner:
                    with zipfile.ZipFile(inner, "w", zipfile.ZIP_STORED) as report:
                        for (current, document), content in sorted(documents.items()):
                            if current == member:
                                report.writestr(document, content)
                    archive.writestr(member, inner.getvalue())
        outer.seek(0)
        parsed = parse_archive(outer)
    # Sources remain in the original archive record; store only bounded review metadata.
    skipped = [{key: value for key, value in entry.items() if key != "content"}
               for entry in parsed["skipped"]]
    result = dict(scope="missing_accounts_from_retained_documents_only",
                  target_reasons=sorted(TARGET_REASONS),candidate_members=len(targets),
                  source_documents=len(documents),retained_entries=len(selected),decoded_bytes=decoded_bytes,
                  sources=[identities[key] for key in sorted(identities)],
                  unresolved_documents=len({(e.get("archive_member"),e.get("document")) for e in skipped}),
                  conflict_entries=len(parsed["conflicts"]),
                  diagnostics=dict(skipped=skipped,conflicts=parsed["conflicts"],
                                   ignored_attachments=parsed["ignored_attachments"]),
                  extracted_accounts=[{k: row[k] for k in ("orgnr", "period_start", "period_end",
                      "reporting_scope", "source_document_id")} for row in parsed["rows"]])
    return parsed["rows"], result


def review_one(db):
    job = claim(db)
    if not job:
        return {"state": "review_idle"}
    guards = [job["source_url"], job["parser_version"], int(job["attempts"]),
              job["archive_sha256"], job["lease_until"]]
    try:
        if not URL_PATTERN.fullmatch(job["source_url"]) or job["parser_version"] != PARSER_VERSION:
            raise ReviewFailure("review_invalid_job")
        sources = db.sql(LOAD_SQL, [guards[0],guards[3],MAX_ENTRIES,MAX_ENCODED_BYTES,MAX_MEMBERS])
        if not sources or sources[0]["sha256"] != guards[3]:
            raise ReviewFailure("review_archive_changed")
        retained = sources[0].get("retained")
        if retained is None:
            bounds = sources[0]
            if int(bounds.get("entry_count") or 0) > MAX_ENTRIES:
                raise ReviewFailure("review_source_entries_limit")
            if int(bounds.get("member_count") or 0) > MAX_MEMBERS:
                raise ReviewFailure("review_source_members_limit")
            if int(bounds.get("encoded_bytes") or 0) > MAX_ENCODED_BYTES:
                raise ReviewFailure("review_source_encoded_limit")
            raise ReviewFailure("review_source_limit")
        if isinstance(retained, str):
            retained = json.loads(retained)
        rows, summary = parse_retained(retained)
        del sources, retained
        summary.update(archive_sha256=guards[3],parser_version=PARSER_VERSION)
        result = db.locked_transaction([
            (COMMIT_SQL, guards+[json_text(rows),json_text(summary)]),
        ], COMMIT_LOCK)[0]
        if not result:
            raise ReviewFailure("review_lease_or_source_changed")
        return dict(state="review_completed",file="/".join(guards[0].split("/")[-2:]),
                    parsed_rows=len(rows),unresolved_documents=summary["unresolved_documents"],
                    conflict_entries=summary["conflict_entries"],**result[0])
    except Exception as exc:
        terminal = isinstance(exc, (ReviewFailure, ParseError))
        message = (str(exc) if isinstance(exc, ImportFailure) else
                   "review_parse_failed" if isinstance(exc, ParseError) else type(exc).__name__)
        message = re.sub(r"[^A-Za-z0-9_:.-]", "_", message)[:200]
        db.sql(FAIL_SQL, guards+[message,terminal])
        raise ImportFailure(message) from None
