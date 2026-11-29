"""Member-review activation must not change ordinary Vercel cron imports."""
import os
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch
from scripts import bv_http


def request(path, token="Bearer unit-test"):
    responses = []
    obj = SimpleNamespace(
        path=path, headers={"Authorization":token},
        respond=lambda status,payload: responses.append((status,payload)),
    )
    return obj,responses


class FlagTests(unittest.TestCase):
    def test_member_worker_refuses_without_server_flag(self):
        req,responses=request("/api/bolagsverket-import?member_review=1")
        with patch.dict(os.environ,{"CRON_SECRET":"unit-test"},clear=True),\
             patch.object(bv_http,"Database",return_value=Mock()),\
             patch.object(bv_http,"run_member_one") as member:
            bv_http.ImportHandler.do_GET(req)
        self.assertEqual(responses,[(409,{"state":"member_review_disabled"})])
        member.assert_not_called()

    def test_ordinary_import_unchanged_even_if_flag_enabled(self):
        req,responses=request("/api/bolagsverket-import?worker=1")
        with patch.dict(os.environ,{"CRON_SECRET":"unit-test",
                                    "BV_MEMBER_REVIEW_ENABLED":"1"},clear=True),\
             patch.object(bv_http,"Database",return_value=Mock()),\
             patch.object(bv_http,"import_one",return_value={"state":"import_completed"}) as existing,\
             patch.object(bv_http,"run_member_one") as member:
            bv_http.ImportHandler.do_GET(req)
        self.assertEqual(responses[0][0],200)
        existing.assert_called_once()
        member.assert_not_called()

    def test_explicit_authenticated_pilot_only(self):
        req,responses=request("/api/bolagsverket-import?member_review=1")
        with patch.dict(os.environ,{"CRON_SECRET":"unit-test",
                                    "BV_MEMBER_REVIEW_ENABLED":"1"},clear=True),\
             patch.object(bv_http,"Database",return_value=Mock()),\
             patch.object(bv_http,"import_one") as original,\
             patch.object(bv_http,"run_member_one",return_value={"state":"member_idle"}) as member:
            bv_http.ImportHandler.do_GET(req)
        self.assertEqual(responses,[(200,{"state":"member_idle"})])
        member.assert_called_once()
        original.assert_not_called()

    def test_unauthorized_cannot_trigger_pilot(self):
        req,responses=request("/api/bolagsverket-import?member_review=1","Bearer wrong")
        with patch.dict(os.environ,{"CRON_SECRET":"unit-test",
                                    "BV_MEMBER_REVIEW_ENABLED":"1"},clear=True),\
             patch.object(bv_http,"Database") as db,\
             patch.object(bv_http,"run_member_one") as member:
            bv_http.ImportHandler.do_GET(req)
        self.assertEqual(responses[0][0],401)
        db.assert_not_called()
        member.assert_not_called()


if __name__=="__main__":
    unittest.main()
