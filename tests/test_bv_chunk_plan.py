"""Tests for metadata-only chunk planning and intact companion groups."""
import unittest
from unittest.mock import patch
from scripts import bv_chunk_plan as plan


def row(member, reason, encoded=10, decoded=20, document="report.xhtml"):
    return dict(archive_member=member,reason=reason,document=document,
                encoded_bytes=encoded,content_bytes=decoded)


class BatchPlanningTests(unittest.TestCase):
    def test_companions_stay_together_and_unrelated_members_are_excluded(self):
        source = [row("a","no_unambiguous_revenue_or_profit"),
                  row("a","conflicting_facts",document="notes.xml"),
                  row("b","irrelevant")]
        batches,blocked = plan.plan_members(source)
        self.assertEqual(blocked,[])
        self.assertEqual([[m["archive_member"] for m in batch] for batch in batches],[["a"]])
        self.assertEqual(batches[0][0]["source_documents"],2)

    def test_batches_split_without_splitting_members(self):
        source = [row("a","no_unambiguous_revenue_or_profit",encoded=8),
                  row("b","no_unambiguous_revenue_or_profit",encoded=8),
                  row("b","other",encoded=8,document="companion.xml")]
        with patch.object(plan,"MAX_ENCODED_BYTES",16):
            batches,blocked = plan.plan_members(source)
        self.assertEqual(blocked,[])
        self.assertEqual(len(batches),2)
        self.assertEqual([m["archive_member"] for m in batches[1]],["b"])

    def test_oversized_document_is_blocked_not_silently_skipped(self):
        with patch.object(plan,"MAX_DOCUMENT_BYTES",16):
            batches,blocked=plan.plan_members([
                row("a","no_unambiguous_revenue_or_profit",decoded=17),
                row("b","no_unambiguous_revenue_or_profit",decoded=10)])
        self.assertEqual(blocked[0]["archive_member"],"a")
        self.assertEqual(blocked[0]["reason"],"document_size_limit")
        self.assertEqual(batches[0][0]["archive_member"],"b")

    def test_unknown_size_is_blocked(self):
        source=row("a","no_unambiguous_revenue_or_profit")
        source["content_bytes"]=None
        batches,blocked=plan.plan_members([source])
        self.assertEqual(batches,[])
        self.assertEqual(blocked[0]["reason"],"unknown_or_invalid_size")

    def test_queue_payload_preserves_blocked_and_pending(self):
        batches, blocked = plan.plan_members([
            row("a","no_unambiguous_revenue_or_profit",decoded=10),
            row("b","no_unambiguous_revenue_or_profit",decoded=1000)])
        with patch.object(plan,"MAX_DOCUMENT_BYTES",20):
            batches, blocked = plan.plan_members([
                row("a","no_unambiguous_revenue_or_profit",decoded=10),
                row("b","no_unambiguous_revenue_or_profit",decoded=1000)])
        records = plan.queue_records(batches,blocked)
        self.assertEqual([r["status"] for r in records],["pending","blocked"])
        self.assertEqual(records[1]["last_error"],"document_size_limit")
        self.assertEqual(records[1]["source_documents"],1)
        self.assertTrue(all("content" not in r for r in records))

    def test_seed_sql_is_idempotent_and_sha_guarded(self):
        self.assertIn("a.sha256=$3", plan.SEED_SQL)
        self.assertIn("q.archive_sha256=$3", plan.SEED_SQL)
        self.assertIn("ON CONFLICT", plan.SEED_SQL)
        self.assertIn("DO NOTHING", plan.SEED_SQL)
        self.assertNotIn("UPDATE public.orgindex_annual_accounts",plan.SEED_SQL)

    def test_sql_never_returns_content(self):
        self.assertIn("octet_length",plan.METADATA_SQL)
        self.assertIn("sha256=$2",plan.METADATA_SQL)
        self.assertNotIn("AS content,",plan.METADATA_SQL)


if __name__=="__main__":
    unittest.main()
