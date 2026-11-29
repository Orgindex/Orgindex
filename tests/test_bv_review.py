"""Source-integrity, cross-document and stale-worker safeguards for quality review."""
import base64
from copy import deepcopy
from decimal import Decimal
import gzip
import hashlib
import json
from pathlib import Path
import re
import unittest
from unittest.mock import Mock, patch

from scripts.bv_memory import CLAIM_LOCK, COMMIT_LOCK, ImportFailure, PARSER_VERSION
from scripts import bv_review as review

URL = ("https://vardefulla-datamangder.bolagsverket.se/"
       "arsredovisningar-bulkfiler/arsredovisningar/2026/09_5.zip")
MEMBER = "5569765794_2025-12-31.zip"
SHA = "a" * 64


def document(value="100", field="Nettoomsattning", *, profit=True):
    extra = ('<ix:nonFraction name="s:AretsResultat" contextRef="p" unitRef="SEK" '
             'decimals="0">5</ix:nonFraction>') if profit else ""
    return f'''<html xmlns="http://www.w3.org/1999/xhtml"
      xmlns:ix="http://www.xbrl.org/2013/inlineXBRL"
      xmlns:xbrli="http://www.xbrl.org/2003/instance">
      <xbrli:context id="p"><xbrli:entity>
        <xbrli:identifier scheme="urn:org">556976-5794</xbrli:identifier>
      </xbrli:entity><xbrli:period><xbrli:startDate>2025-01-01</xbrli:startDate>
        <xbrli:endDate>2025-12-31</xbrli:endDate></xbrli:period></xbrli:context>
      <xbrli:unit id="SEK"><xbrli:measure>iso4217:SEK</xbrli:measure></xbrli:unit>
      <ix:nonFraction name="s:{field}" contextRef="p" unitRef="SEK" decimals="0">{value}</ix:nonFraction>
      {extra}</html>'''


def entry(content=None, *, name="report.xhtml", reason="no_unambiguous_revenue_or_profit",
          member=MEMBER):
    return dict(archive_member=member,document=name,reason=reason,
                content=document() if content is None else content)


def job(attempt=1):
    return dict(source_url=URL,parser_version=PARSER_VERSION,archive_sha256=SHA,
                attempts=attempt,lease_until="2026-11-29T06:05:00+00:00")


class RetainedSourceTests(unittest.TestCase):
    def test_all_companions_are_included_and_cross_document_conflict_is_not_hidden(self):
        entries = [entry(document("100"),name="first.xhtml"),
                   entry(document("200"),name="second.xhtml",reason="conflicting_facts"),
                   entry(document("999"),member="5591663702_2025-12-31.zip",
                         reason="conflicting_facts")]
        originals = deepcopy(entries)
        rows, result = review.parse_retained(entries)
        self.assertEqual(len(rows), 1)
        self.assertIsNone(rows[0]["net_revenue"])
        self.assertEqual(rows[0]["net_profit"], Decimal("5"))
        self.assertEqual(result["candidate_members"], 1)
        self.assertEqual(result["source_documents"], 2)
        self.assertEqual({x["document"] for x in result["sources"]}, {"first.xhtml", "second.xhtml"})
        self.assertGreater(result["conflict_entries"], 0)
        self.assertGreater(result["unresolved_documents"], 0)
        self.assertEqual(entries, originals)
        self.assertTrue(all("content" not in e for e in result["diagnostics"]["skipped"]))

    def test_partial_account_keeps_zero_and_missing_values_distinct(self):
        rows, result = review.parse_retained([
            entry(document("0", "ResultatEfterFinansiellaPoster", profit=False))])
        self.assertIsNone(rows[0]["net_revenue"])
        self.assertIsNone(rows[0]["net_profit"])
        self.assertEqual(rows[0]["profit_after_financial_items"], Decimal("0"))
        self.assertEqual(result["unresolved_documents"], 1)
        self.assertEqual(result["diagnostics"]["skipped"][0]["reason"], "partial_financial_facts")

    def test_gzip_source_is_verified_and_nested_document_identity_is_preserved(self):
        content = document().encode()
        saved = entry(name="package.zip/reports/filing.xhtml")
        saved.update(content=base64.b64encode(gzip.compress(content,mtime=0)).decode(),
                     content_encoding="gzip+base64",content_bytes=len(content),
                     content_sha256=hashlib.sha256(content).hexdigest())
        rows, result = review.parse_retained([saved])
        self.assertEqual(rows[0]["source_document_id"], "filing")
        self.assertEqual(result["sources"][0]["content_sha256"], saved["content_sha256"])
        for altered in (dict(saved,content_sha256="0"*64),dict(saved,content_bytes=len(content)-1)):
            with self.assertRaises(review.ReviewFailure):
                review.parse_retained([altered])

    def test_duplicate_source_is_deduplicated_but_conflicting_content_is_rejected(self):
        source = entry()
        rows, result = review.parse_retained([source,dict(source,reason="conflicting_documents")])
        self.assertEqual(len(rows), 1)
        self.assertEqual(result["source_documents"], 1)
        self.assertEqual(result["retained_entries"], 2)
        with self.assertRaisesRegex(review.ReviewFailure, "review_conflicting_duplicate_content"):
            review.parse_retained([source,entry(document("200"))])

    def test_invalid_identity_or_missing_content_cannot_be_treated_as_reviewed(self):
        cases = [entry(member="../"+MEMBER),entry(member="5569765794_2025-02-30.zip"),
                 entry(name="../report.xhtml"),entry(name="/report.xhtml"),
                 entry(name="C:\\report.xhtml"),entry(name="a//report.xhtml"),
                 entry(name=None),entry(content=""),dict(entry(),archive_member=None)]
        for source in cases:
            with self.subTest(source={k:v for k,v in source.items() if k != "content"}):
                with self.assertRaises(review.ReviewFailure):
                    review.parse_retained([source])

    def test_bounded_gzip_read_and_encoded_limits(self):
        source = entry(content=base64.b64encode(gzip.compress(b"x"*10000)).decode())
        source["content_encoding"] = "gzip+base64"
        with patch.object(review,"MAX_DOCUMENT_BYTES",128):
            with self.assertRaisesRegex(review.ReviewFailure,"review_decoded_limit"):
                review.parse_retained([source])
        with patch.object(review,"MAX_ENCODED_BYTES",16):
            with self.assertRaisesRegex(review.ReviewFailure,"review_encoded_limit"):
                review.parse_retained([entry()])

    def test_declared_content_size_errors_are_distinct(self):
        source = entry()
        with patch.object(review, "MAX_DOCUMENT_BYTES", 100):
            with self.assertRaisesRegex(review.ReviewFailure, "review_document_size_limit"):
                review.parse_retained([dict(source, content_bytes=101)])
        with patch.object(review, "MAX_DECODED_BYTES", 100):
            with self.assertRaisesRegex(review.ReviewFailure, "review_total_decoded_limit"):
                review.parse_retained([dict(source, content_bytes=101)])
        with self.assertRaisesRegex(review.ReviewFailure, "review_content_size_invalid"):
            review.parse_retained([dict(source, content_bytes="123")])

    def test_unrelated_reasons_do_not_start_an_implicit_global_review(self):
        rows, result = review.parse_retained([entry(reason="invalid_xml")])
        self.assertEqual(rows, [])
        self.assertEqual(result["candidate_members"], 0)


class ReviewWorkerTests(unittest.TestCase):
    def database(self):
        db = Mock()
        db.sql.return_value = [dict(sha256=SHA,retained=[entry()])]
        db.locked_transaction.return_value = [[dict(inserted_rows=1,already_present_rows=0,
                                                   unmatched_rows=0,needs_review=False)]]
        return db

    def test_completion_uses_one_guarded_transaction_and_keeps_original_sources_untouched(self):
        db = self.database()
        current = job()
        with patch.object(review,"claim",return_value=current):
            result = review.review_one(db)
        self.assertEqual(result["state"], "review_completed")
        queries, lock = db.locked_transaction.call_args.args
        self.assertEqual(lock, COMMIT_LOCK)
        self.assertEqual(len(queries), 1)
        query, params = queries[0]
        self.assertEqual(params[:5], [URL,PARSER_VERSION,1,SHA,current["lease_until"]])
        self.assertEqual(json.loads(params[5])[0]["net_revenue"], "100")
        self.assertEqual(json.loads(params[6])["source_documents"], 1)
        self.assertIn("ON CONFLICT(orgnr,period_start,period_end,reporting_scope) DO NOTHING", query)
        self.assertIn("JOIN public.orgindex_companies", query)
        self.assertIn("q.attempts=$3::int", query)
        self.assertIn("q.lease_until=$5::timestamptz", query)
        self.assertIn("q.lease_until>clock_timestamp()", query)
        self.assertIn("q.archive_sha256=$4 AND a.sha256=$4", query)
        self.assertNotIn("UPDATE public.orgindex_bv_archive_imports", query)
        self.assertNotIn("INSERT INTO public.orgindex_companies", query)
        self.assertNotIn("UPDATE public.orgindex_annual_accounts", query)
        self.assertEqual(db.sql.call_count, 1)  # Source read only; completion stays atomic.

    def test_claim_uses_shared_lock_blocks_import_backlog_and_caps_attempts(self):
        db = Mock()
        db.locked_transaction.return_value = [[],[job()]]
        self.assertEqual(review.claim(db), job())
        queries, lock = db.locked_transaction.call_args.args
        self.assertEqual(lock, CLAIM_LOCK)
        self.assertIn("attempts>=3", queries[0][0])
        self.assertIn("q.attempts<3", queries[1][0])
        self.assertIn("WHERE status<>'completed'", queries[1][0])
        self.assertIn("orgindex_bolagsverket_file_queue", queries[1][0])
        self.assertIn("orgindex_bv_quality_reviews", queries[1][0])
        self.assertEqual(queries[1][1][1], review.MAX_CONCURRENT_IMPORTS)

    def test_idle_queue_does_not_load_or_scan_archive_sources(self):
        db = self.database()
        with patch.object(review,"claim",return_value=None):
            self.assertEqual(review.review_one(db), {"state":"review_idle"})
        db.sql.assert_not_called()
        db.locked_transaction.assert_not_called()

    def test_hash_change_and_preflight_limit_never_attempt_account_commit(self):
        for sources in ([],[dict(sha256="b"*64,retained=[])],[dict(sha256=SHA,retained=None)]):
            db = self.database()
            db.sql.return_value = sources
            with patch.object(review,"claim",return_value=job()):
                with self.assertRaises(ImportFailure):
                    review.review_one(db)
            db.locked_transaction.assert_not_called()
            self.assertEqual(db.sql.call_args.args[0], review.FAIL_SQL)
            self.assertTrue(db.sql.call_args.args[1][-1])

    def test_preflight_limit_names_the_offending_bound(self):
        cases = [
            (dict(entry_count=review.MAX_ENTRIES + 1, member_count=0, encoded_bytes=0),
             "review_source_entries_limit"),
            (dict(entry_count=0, member_count=review.MAX_MEMBERS + 1, encoded_bytes=0),
             "review_source_members_limit"),
            (dict(entry_count=0, member_count=0,
                  encoded_bytes=review.MAX_ENCODED_BYTES + 1),
             "review_source_encoded_limit"),
        ]
        for bounds, error in cases:
            with self.subTest(error=error):
                db = self.database()
                db.sql.return_value = [dict(sha256=SHA, retained=None, **bounds)]
                with patch.object(review, "claim", return_value=job()):
                    with self.assertRaisesRegex(ImportFailure, error):
                        review.review_one(db)
                db.locked_transaction.assert_not_called()
                self.assertEqual(db.sql.call_args.args[1][-2], error)

    def test_stale_completion_never_claims_success_and_failure_uses_same_lease(self):
        db = self.database()
        db.locked_transaction.return_value = [[]]
        current = job(2)
        with patch.object(review,"claim",return_value=current):
            with self.assertRaisesRegex(ImportFailure,"review_lease_or_source_changed"):
                review.review_one(db)
        self.assertEqual(db.sql.call_args.args[1][:5],
                         [URL,PARSER_VERSION,2,SHA,current["lease_until"]])
        self.assertIn("attempts=$3::int", review.FAIL_SQL)
        self.assertIn("lease_until=$5::timestamptz", review.FAIL_SQL)

    def test_ambiguous_commit_is_not_replayed_and_errors_do_not_expose_source_or_credentials(self):
        db = self.database()
        db.locked_transaction.side_effect = ImportFailure("database_connection_failed")
        with patch.object(review,"claim",return_value=job(3)):
            with self.assertRaisesRegex(ImportFailure,"database_connection_failed"):
                review.review_one(db)
        self.assertEqual(db.locked_transaction.call_count, 1)
        self.assertFalse(db.sql.call_args.args[1][-1])  # SQL itself stops retries at attempt 3.
        self.assertIn("attempts>=3", review.FAIL_SQL)
        db = self.database()
        db.sql.side_effect = [RuntimeError("password=secret and private report"),[]]
        with patch.object(review,"claim",return_value=job()):
            with self.assertRaisesRegex(ImportFailure,"^RuntimeError$"):
                review.review_one(db)
        self.assertEqual(db.sql.call_args.args[1][-2], "RuntimeError")


def sql_smoke_statements():
    """Return one-transaction PostgreSQL checks using TEMP tables exclusively.

    Execute the returned statements as one transaction. No production test rows
    or production table writes are needed; all temporary tables drop on commit.
    """
    def literal(value):
        if value is None:
            return "NULL"
        if isinstance(value, bool):
            return "true" if value else "false"
        if isinstance(value, int):
            return str(value)
        return "'"+str(value).replace("'", "''")+"'"

    def bound(sql, params):
        sql = sql.replace("public.orgindex_", "pg_temp.orgindex_")
        return re.sub(r"\$([0-9]+)", lambda match: literal(params[int(match[1])-1]), sql)

    migration = (Path(__file__).resolve().parents[1]/"scripts"/"bv_quality_reviews.sql").read_text()
    migration = migration.split("\nCREATE INDEX",1)[0].strip()
    migration = migration.replace("CREATE TABLE IF NOT EXISTS public.orgindex_bv_quality_reviews",
                                  "CREATE TEMP TABLE orgindex_bv_quality_reviews")
    migration = migration.replace("REFERENCES public.orgindex_", "REFERENCES pg_temp.orgindex_")
    migration = migration.removesuffix(");")+") ON COMMIT DROP;"
    statements = [
        "CREATE TEMP TABLE orgindex_bolagsverket_file_queue (source_url text PRIMARY KEY, status text NOT NULL, lease_until timestamptz) ON COMMIT DROP",
        "CREATE TEMP TABLE orgindex_bv_archive_imports (source_url text PRIMARY KEY, sha256 text NOT NULL, diagnostics jsonb NOT NULL) ON COMMIT DROP",
        "CREATE TEMP TABLE orgindex_companies (orgnr text PRIMARY KEY, name text NOT NULL) ON COMMIT DROP",
        """CREATE TEMP TABLE orgindex_annual_accounts (
          orgnr text,period_start date,period_end date,reporting_scope text,currency text,
          net_revenue numeric,operating_profit numeric,profit_after_financial_items numeric,
          net_profit numeric,total_assets numeric,equity numeric,employees numeric,
          source_document_id text,source text,imported_at timestamptz DEFAULT now(),
          PRIMARY KEY(orgnr,period_start,period_end,reporting_scope)) ON COMMIT DROP""",
        migration,
    ]
    urls = [URL.rsplit("/",1)[0]+f"/09_{number}.zip" for number in range(5,9)]
    statements.append("INSERT INTO pg_temp.orgindex_bv_archive_imports VALUES "+",".join(
        "("+literal(url)+","+literal(SHA)+",'{\"sentinel\":\"unchanged\"}'::jsonb)" for url in urls))
    statements.append("INSERT INTO pg_temp.orgindex_bv_quality_reviews (source_url,parser_version,archive_sha256) "
                      "SELECT source_url,"+literal(PARSER_VERSION)+",sha256 FROM pg_temp.orgindex_bv_archive_imports")
    statements.append("INSERT INTO pg_temp.orgindex_bolagsverket_file_queue VALUES ("+literal(URL)+",'pending',NULL)")
    body = ["DECLARE outcome record; touched integer; BEGIN"]

    def execute(sql, params, count, label):
        body.append("EXECUTE "+literal(bound(sql,params))+" INTO outcome; GET DIAGNOSTICS touched=ROW_COUNT;")
        body.append("IF touched<>"+str(count)+" THEN RAISE EXCEPTION "+literal(label)+"; END IF;")

    def check(condition, label):
        body.append("IF ("+condition+") IS DISTINCT FROM TRUE THEN RAISE EXCEPTION "+literal(label)+"; END IF;")

    execute(review.CLAIM_SQL,[PARSER_VERSION,3],0,"review must wait for file backlog")
    body.append("UPDATE pg_temp.orgindex_bolagsverket_file_queue SET status='completed';")
    for slot in range(3):
        execute(review.CLAIM_SQL,[PARSER_VERSION,3],1,f"review slot {slot+1} missing")
    execute(review.CLAIM_SQL,[PARSER_VERSION,3],0,"review concurrency exceeded three")
    body.append("UPDATE pg_temp.orgindex_bv_quality_reviews SET status='completed',lease_until=NULL;")
    future, expired = "2099-01-01T00:00:00+00:00", "2000-01-01T00:00:00+00:00"

    def owner(attempt=1, lease=future):
        body.append("UPDATE pg_temp.orgindex_bv_quality_reviews SET status='running',needs_review=false,"
                    "attempts="+str(attempt)+",lease_until="+literal(lease)+"::timestamptz "
                    "WHERE source_url="+literal(URL)+";")

    owner()
    body.append("INSERT INTO pg_temp.orgindex_companies VALUES ('5569765794','Fixture AB');")
    body.append("""INSERT INTO pg_temp.orgindex_annual_accounts
      (orgnr,period_start,period_end,reporting_scope,currency,net_revenue,net_profit,source_document_id,source)
      VALUES ('5569765794','2025-01-01','2025-12-31','company','SEK',777,888,'keep-original','Existing');""")
    rows = [
        dict(orgnr="5569765794",period_start="2025-01-01",period_end="2025-12-31",
             reporting_scope="company",currency="SEK",net_revenue=100,net_profit=5,source_document_id="existing-candidate"),
        dict(orgnr="5569765794",period_start="2024-01-01",period_end="2024-12-31",
             reporting_scope="company",currency="SEK",net_revenue=None,net_profit=0,source_document_id="new-candidate"),
        dict(orgnr="5590000000",period_start="2025-01-01",period_end="2025-12-31",
             reporting_scope="company",currency="SEK",net_revenue=100,net_profit=5,source_document_id="unmatched-candidate"),
    ]
    summary = dict(candidate_members=2,source_documents=2,unresolved_documents=0,conflict_entries=0)

    def commit(attempt=1, lease=future, count=0, label="stale commit changed data"):
        execute(review.COMMIT_SQL,[URL,PARSER_VERSION,attempt,SHA,lease,
                                  json.dumps(rows),json.dumps(summary)],count,label)

    commit(count=1,label="guarded account commit failed")
    check("(SELECT count(*)=2 FROM pg_temp.orgindex_annual_accounts)","wrong account insert count")
    check("(SELECT net_revenue=777 AND net_profit=888 AND source='Existing' AND source_document_id='keep-original' "
          "FROM pg_temp.orgindex_annual_accounts WHERE period_end='2025-12-31')", "existing account overwritten")
    check("(SELECT net_revenue IS NULL AND net_profit=0 AND source='Bolagsverket' "
          "FROM pg_temp.orgindex_annual_accounts WHERE period_end='2024-12-31')", "NULL or zero corrupted")
    check("(SELECT count(*)=1 FROM pg_temp.orgindex_companies)","company inserted by review")
    check("(SELECT inserted_rows=1 AND already_present_rows=1 AND unmatched_rows=1 AND needs_review "
          "AND status='completed' FROM pg_temp.orgindex_bv_quality_reviews WHERE source_url="+literal(URL)+")",
          "review counts or outcome incorrect")
    check("(SELECT bool_and(diagnostics='{"+'"sentinel":"unchanged"'+"}'::jsonb) "
          "FROM pg_temp.orgindex_bv_archive_imports)","original diagnostics changed")
    commit(label="idempotent replay changed completed job")
    owner(2)
    commit(label="old attempt committed against a newer owner")
    commit(2,lease="2099-01-02T00:00:00+00:00",label="wrong exact lease committed")
    owner(2,expired)
    commit(2,expired,label="expired lease committed")
    owner(2)
    body.append("UPDATE pg_temp.orgindex_bv_archive_imports SET sha256="+literal("b"*64)+
                " WHERE source_url="+literal(URL)+";")
    commit(2,label="changed archive SHA committed")
    check("(SELECT count(*)=2 FROM pg_temp.orgindex_annual_accounts)","stale commits added accounts")
    body.append("UPDATE pg_temp.orgindex_bv_archive_imports SET sha256="+literal(SHA)+
                " WHERE source_url="+literal(URL)+";")
    owner(3,expired)
    execute(review.EXPIRE_SQL,[PARSER_VERSION],1,"third expired lease was not stopped")
    execute(review.CLAIM_SQL,[PARSER_VERSION,3],0,"exhausted review was claimed again")
    check("(SELECT status='failed' AND needs_review AND attempts=3 AND next_attempt_at IS NULL "
          "FROM pg_temp.orgindex_bv_quality_reviews WHERE source_url="+literal(URL)+")",
          "retry exhaustion not recorded")
    body.append("END;")
    statements.append("DO $review_smoke$\n"+"\n".join(body)+"\n$review_smoke$")
    statements.append("""SELECT 'passed' AS review_sql_smoke,
       (SELECT count(*) FROM pg_temp.orgindex_annual_accounts) AS accounts_after_checks,
       (SELECT count(*) FROM pg_temp.orgindex_companies) AS companies_after_checks,
       (SELECT count(*) FROM pg_temp.orgindex_bv_quality_reviews WHERE needs_review) AS jobs_needing_review""")
    if any("public." in sql for sql in statements):
        raise AssertionError("smoke test must use temporary copies exclusively")
    return statements


class SmokeGeneratorTests(unittest.TestCase):
    def test_postgres_smoke_targets_temporary_copies_only(self):
        statements = sql_smoke_statements()
        self.assertGreater(len(statements), 5)
        self.assertTrue(any("ON COMMIT DROP" in sql for sql in statements))
        self.assertTrue(any("existing account overwritten" in sql for sql in statements))
        self.assertTrue(any("changed archive SHA committed" in sql for sql in statements))
        self.assertFalse(any("public." in sql for sql in statements))


if __name__ == "__main__":
    unittest.main()
