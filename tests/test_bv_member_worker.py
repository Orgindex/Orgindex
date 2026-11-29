"""Safety tests for the opt-in Bolagsverket archive-member worker."""
import os
import unittest
from unittest.mock import Mock, patch
from scripts import bv_member_worker as worker
from scripts.bv_memory import PARSER_VERSION, ImportFailure
from tests.test_bv_review import entry, SHA, URL


def job():
    return dict(source_url=URL, parser_version=PARSER_VERSION, archive_sha256=SHA,
                archive_member="5569765794_2025-12-31.zip", attempts=1,
                lease_until="2099-01-01T00:00:00+00:00")


class WorkerTests(unittest.TestCase):
    def setUp(self):
        self.pilot = patch.dict(os.environ, {"BV_MEMBER_REVIEW_PILOT_URLS": URL})
        self.pilot.start()
        self.addCleanup(self.pilot.stop)

    def test_no_allowlist_means_no_claim(self):
        db = Mock()
        with patch.dict(os.environ, {"BV_MEMBER_REVIEW_PILOT_URLS": ""}):
            self.assertIsNone(worker.claim(db))
        db.locked_transaction.assert_not_called()

    def test_claim_uses_one_locked_transaction_and_limits_parallelism(self):
        db = Mock()
        db.locked_transaction.return_value = [[], [job()]]
        self.assertEqual(worker.claim(db), job())
        db.locked_transaction.assert_called_once()
        calls, lock = db.locked_transaction.call_args.args
        self.assertEqual(len(calls), 2)
        self.assertIn("SKIP LOCKED", calls[1][0])
        self.assertIn("m.source_url=ANY($3::text[])", calls[1][0])
        self.assertEqual(calls[1][1][2], [URL])
        self.assertIn("m.archive_sha256=a.sha256", calls[1][0])
        self.assertIn("status<>'completed'", calls[1][0])

    def test_idle_does_not_read_source_or_write_account(self):
        db = Mock()
        db.locked_transaction.return_value = [[], []]
        self.assertEqual(worker.run_one(db), {"state":"member_idle"})
        db.sql.assert_not_called()

    def test_account_commit_is_lease_guarded_and_idempotent(self):
        db = Mock()
        db.sql.return_value = [dict(sha256=SHA, entries=1,
                                    retained=[entry()])]
        db.locked_transaction.side_effect = [
            [[], [job()]],
            [[dict(inserted_rows=1,already_present_rows=0)]],
        ]
        outcome = worker.run_one(db)
        self.assertEqual(outcome["state"], "member_completed")
        queries,lock = db.locked_transaction.call_args.args
        sql,params = queries[0]
        self.assertIn("ON CONFLICT(orgnr,period_start,period_end,reporting_scope) DO NOTHING",sql)
        self.assertIn("m.lease_until>clock_timestamp()",sql)
        self.assertIn("a.sha256=$5",sql)
        self.assertIn("FOR UPDATE OF m",sql)
        self.assertIn("unresolved_documents",sql)
        self.assertEqual(params[:6], [URL,PARSER_VERSION,job()["archive_member"],1,SHA,job()["lease_until"]])

    def test_oversized_member_never_commits_accounts(self):
        db=Mock()
        db.sql.side_effect=[
            [dict(sha256=SHA,entries=1,encoded=worker.MAX_ENCODED_BYTES+1,retained=None)],
            [dict(archive_member=job()["archive_member"])],
        ]
        db.locked_transaction.return_value=[[],[job()]]
        with self.assertRaisesRegex(ImportFailure,"member_encoded_limit"):
            worker.run_one(db)
        self.assertEqual(db.locked_transaction.call_count,1)
        self.assertIn("THEN 'blocked'",worker.FAIL_SQL)

    def test_load_is_bounded_and_selects_all_companions(self):
        self.assertIn("jsonb_array_elements",worker.LOAD_SQL)
        self.assertIn("e.value->>'archive_member'=$3",worker.LOAD_SQL)
        self.assertIn("c.encoded<=$5",worker.LOAD_SQL)
        self.assertIn("c.entries BETWEEN 1 AND $4",worker.LOAD_SQL)


if __name__=="__main__":
    unittest.main()
