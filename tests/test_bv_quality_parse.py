"""Keep legal-entity recovery separate from group facts and missing amounts."""
import sys
import unittest
import zipfile
from decimal import Decimal
from io import BytesIO
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_bv_parse import archive, fact
from bv_parse import parse_archive


SCOPE_NS = "http://www.taxonomier.se/se/fr/gen-base/2021-10-31"
LEGAL_MARKERS = (
    "RedovisningInformationJuridiskPersonSegment",
    "redovisninginformationjuridiskpersonsegment",
)


def marker(name=LEGAL_MARKERS[0], *, namespace=SCOPE_NS, attributes="", body=""):
    return (f'<scope:{name} xmlns:scope="{namespace}"{attributes}>'
            f'{body}</scope:{name}>')


def scoped_archive(facts, *, entity_extra=None, outside_entity="", extra=""):
    """Add a reporting scope to the two base contexts in the shared fixture."""
    if entity_extra is None:
        entity_extra = "<xbrli:segment>" + marker() + "</xbrli:segment>"
    source = archive(facts, extra=extra)
    with zipfile.ZipFile(source) as outer:
        report_name = outer.namelist()[0]
        with zipfile.ZipFile(BytesIO(outer.read(report_name))) as inner:
            document = inner.read("filing.xhtml").decode("utf-8")
    document = document.replace(
        "</xbrli:entity>", entity_extra + "</xbrli:entity>" + outside_entity, 2)
    inner_bytes = BytesIO()
    with zipfile.ZipFile(inner_bytes, "w", zipfile.ZIP_DEFLATED) as inner:
        inner.writestr("filing.xhtml", document)
    result = BytesIO()
    with zipfile.ZipFile(result, "w", zipfile.ZIP_DEFLATED) as outer:
        outer.writestr(report_name, inner_bytes.getvalue())
    result.seek(0)
    return result


def group_context(context_id="group"):
    return (
        f'<xbrli:context id="{context_id}"><xbrli:entity>'
        '<xbrli:identifier scheme="urn:org">556976-5794</xbrli:identifier>'
        '<xbrli:segment>' + marker("RedovisningInformationKoncernSegment")
        + '</xbrli:segment></xbrli:entity><xbrli:period>'
        '<xbrli:startDate>2025-01-01</xbrli:startDate>'
        '<xbrli:endDate>2025-12-31</xbrli:endDate>'
        '</xbrli:period></xbrli:context>'
    )


def two_documents(first_facts, second_facts):
    second = archive(second_facts)
    with zipfile.ZipFile(second) as outer:
        with zipfile.ZipFile(BytesIO(outer.read(outer.namelist()[0]))) as inner:
            second_document = inner.read("filing.xhtml")
    return archive(first_facts, attachments=[("second.xhtml", second_document)])


class LegalEntityScopeTests(unittest.TestCase):
    def test_official_and_observed_legal_entity_markers_recover_company_values(self):
        for name in LEGAL_MARKERS:
            with self.subTest(marker=name):
                source = scoped_archive(
                    fact("Nettoomsattning", "8 991 858", decimals="INF")
                    + fact("AretsResultat", "12 741 962", decimals="INF")
                    + fact("EgetKapital", "61 414 747", context="balance"),
                    entity_extra="<xbrli:segment>" + marker(name) + "</xbrli:segment>")
                result = parse_archive(source)
                self.assertEqual(len(result["rows"]), 1)
                row = result["rows"][0]
                self.assertEqual(row["reporting_scope"], "company")
                self.assertEqual(row["orgnr"], "5569765794")
                self.assertEqual(row["period_start"], "2025-01-01")
                self.assertEqual(row["period_end"], "2025-12-31")
                self.assertEqual(row["net_revenue"], Decimal("8991858"))
                self.assertEqual(row["net_profit"], Decimal("12741962"))
                self.assertEqual(row["equity"], Decimal("61414747"))
                self.assertEqual(result["skipped"], [])
                self.assertEqual(result["conflicts"], [])

    def test_group_general_and_unknown_markers_are_not_company_accounts(self):
        rejected = [
            marker("RedovisningInformationKoncernSegment"),
            marker("redovisninginformationkoncernsegment"),
            marker("RedovisningInformationGenerellSegment"),
            marker("redovisninginformationgenerellsegment"),
            marker(namespace="urn:untrusted-taxonomy"),
            marker(namespace="http://www.taxonomier.se/se/fr/gen-base/unverified"),
            marker("RedovisningInformationJURIDISKPERSONSegment"),
        ]
        for scope in rejected:
            with self.subTest(scope=scope):
                result = parse_archive(scoped_archive(
                    fact("Nettoomsattning", "999 999"),
                    entity_extra="<xbrli:segment>" + scope + "</xbrli:segment>"))
                self.assertEqual(result["rows"], [])
                self.assertEqual(result["skipped"][0]["reason"],
                                 "missing_or_ambiguous_company_period")

    def test_unknown_dimensions_and_mixed_scope_are_not_silently_discarded(self):
        dimension = ('<xbrldi:explicitMember xmlns:xbrldi="http://xbrl.org/2006/xbrldi" '
                     'dimension="scope:DivisionAxis">scope:DivisionA</xbrldi:explicitMember>')
        rejected = [
            "<xbrli:segment>" + marker() + dimension + "</xbrli:segment>",
            "<xbrli:segment>" + marker()
            + marker("RedovisningInformationKoncernSegment") + "</xbrli:segment>",
            "<xbrli:segment>" + marker() + marker() + "</xbrli:segment>",
            "<xbrli:segment>" + marker() + "</xbrli:segment><xbrli:segment/>",
            '<xbrli:segment custom="dimension">' + marker() + "</xbrli:segment>",
            "<xbrli:segment>division A" + marker() + "</xbrli:segment>",
            "<xbrli:segment>" + marker() + "division A</xbrli:segment>",
            "<xbrli:segment>" + marker(attributes=' custom="dimension"')
            + "</xbrli:segment>",
            "<xbrli:segment>" + marker(body="division A") + "</xbrli:segment>",
            "<xbrli:segment>" + marker(body=dimension) + "</xbrli:segment>",
        ]
        for scope in rejected:
            with self.subTest(scope=scope):
                result = parse_archive(scoped_archive(
                    fact("Nettoomsattning", "123"), entity_extra=scope))
                self.assertEqual(result["rows"], [])
                self.assertIn("Nettoomsattning", result["skipped"][0]["content"])

    def test_scenarios_and_segments_outside_entity_remain_rejected(self):
        cases = [
            ("", "<xbrli:scenario>" + marker() + "</xbrli:scenario>"),
            ("<xbrli:segment>" + marker() + "</xbrli:segment>",
             "<xbrli:scenario/>"),
            ("", "<xbrli:segment>" + marker() + "</xbrli:segment>"),
        ]
        for entity_extra, outside_entity in cases:
            with self.subTest(entity=entity_extra, outside=outside_entity):
                result = parse_archive(scoped_archive(
                    fact("Nettoomsattning", "123"), entity_extra=entity_extra,
                    outside_entity=outside_entity))
                self.assertEqual(result["rows"], [])
                self.assertEqual(result["skipped"][0]["reason"],
                                 "missing_or_ambiguous_company_period")

    def test_company_values_do_not_merge_with_group_using_same_org_and_period(self):
        # The deceptive context ID also guards against inferring scope from "_jp".
        other = group_context("group_jp")
        other += fact("Nettoomsattning", "157 083 111", context="group_jp", decimals="INF")
        other += fact("AretsResultat", "18 904 805", context="group_jp", decimals="INF")
        other += ('<ix:nonNumeric name="se-cd:ForetagetsNamn" contextRef="group_jp">'
                  'Group name must not replace company</ix:nonNumeric>')
        result = parse_archive(scoped_archive(
            fact("Nettoomsattning", "8 991 858", decimals="INF")
            + fact("AretsResultat", "12 741 962", decimals="INF"), extra=other))
        row = result["rows"][0]
        self.assertEqual(row["net_revenue"], Decimal("8991858"))
        self.assertEqual(row["net_profit"], Decimal("12741962"))
        self.assertEqual(row["company_name"], "Reporting company AB")
        self.assertEqual(result["conflicts"], [])

    def test_parent_and_subsidiary_tuple_facts_stay_excluded(self):
        tuple_facts = fact("Nettoomsattning", "999 999", decimals="INF", tupleRef="Parent")
        tuple_facts += ('<ix:nonNumeric name="se-cd:ForetagetsNamn" contextRef="period" '
                        'tupleRef="Parent">Parent company AB</ix:nonNumeric>')
        tuple_facts += ('<ix:tuple name="se-gen:Subsidiary">'
                        + fact("Nettoomsattning", "888 888", decimals="INF")
                        + fact("AretsResultat", "777 777", decimals="INF")
                        + '</ix:tuple>')
        result = parse_archive(scoped_archive(
            fact("Nettoomsattning", "100", decimals="INF"), extra=tuple_facts))
        self.assertEqual(result["rows"][0]["net_revenue"], Decimal("100"))
        self.assertIsNone(result["rows"][0]["net_profit"])
        self.assertEqual(result["rows"][0]["company_name"], "Reporting company AB")
        self.assertEqual(result["conflicts"], [])


class PartialFinancialFactsTests(unittest.TestCase):
    def test_zero_financial_result_is_published_without_inventing_revenue_or_profit(self):
        result = parse_archive(archive(fact("ResultatEfterFinansiellaPoster", "0")))
        self.assertEqual(len(result["rows"]), 1)
        row = result["rows"][0]
        self.assertEqual(row["profit_after_financial_items"], Decimal("0"))
        self.assertIsNone(row["net_revenue"])
        self.assertIsNone(row["net_profit"])
        self.assertEqual(result["skipped"][0]["reason"], "partial_financial_facts")
        self.assertIn("ResultatEfterFinansiellaPoster", result["skipped"][0]["content"])

    def test_balance_only_partial_row_preserves_zero_and_negative_amounts(self):
        result = parse_archive(archive(
            fact("Tillgangar", "0", context="balance")
            + fact("EgetKapital", "10", context="balance", sign="-")))
        self.assertEqual(result["rows"][0]["total_assets"], Decimal("0"))
        self.assertEqual(result["rows"][0]["equity"], Decimal("-10"))
        self.assertIsNone(result["rows"][0]["net_revenue"])
        self.assertIsNone(result["rows"][0]["net_profit"])
        self.assertEqual(result["skipped"][0]["reason"], "partial_financial_facts")

    def test_employee_only_document_does_not_become_an_empty_financial_row(self):
        for amount in ("0", "6"):
            with self.subTest(employees=amount):
                result = parse_archive(archive(fact("MedelantaletAnstallda", amount)))
                self.assertEqual(result["rows"], [])
                self.assertEqual(result["skipped"][0]["reason"],
                                 "no_unambiguous_revenue_or_profit")

    def test_conflicting_core_amounts_stay_null_when_other_fields_are_recovered(self):
        result = parse_archive(archive(
            fact("Nettoomsattning", "0", decimals="INF")
            + fact("Nettoomsattning", "137", decimals="INF")
            + fact("AretsResultat", "10", decimals="INF")
            + fact("AretsResultat", "20", decimals="INF")
            + fact("ResultatEfterFinansiellaPoster", "0")))
        row = result["rows"][0]
        self.assertIsNone(row["net_revenue"])
        self.assertIsNone(row["net_profit"])
        self.assertEqual(row["profit_after_financial_items"], Decimal("0"))
        self.assertEqual({c["field"] for c in result["conflicts"]},
                         {"net_revenue", "net_profit"})
        self.assertEqual(result["skipped"][0]["reason"], "conflicting_facts")
        self.assertIn("137", result["skipped"][0]["content"])

    def test_conflicts_without_an_unambiguous_financial_value_stay_unpublished(self):
        result = parse_archive(archive(
            fact("Nettoomsattning", "0", decimals="INF")
            + fact("Nettoomsattning", "137", decimals="INF")
            + fact("MedelantaletAnstallda", "6")))
        self.assertEqual(result["rows"], [])
        self.assertEqual(result["conflicts"][0]["values"], ["0", "137"])
        self.assertEqual(result["skipped"][0]["reason"], "conflicting_facts")
        self.assertIn("137", result["skipped"][0]["content"])

    def assert_evidence_only_conflict_preserved(self, *, conflict_first):
        # The ambiguous document deliberately has no unique financial scalar.
        ambiguous = (fact("Nettoomsattning", "100", decimals="INF")
                     + fact("Nettoomsattning", "200", decimals="INF"))
        for other_financial_value in ("", fact("AretsResultat", "10")):
            with self.subTest(has_other_financial_value=bool(other_financial_value)):
                single = fact("Nettoomsattning", "100", decimals="INF") + other_financial_value
                ordered = (ambiguous, single) if conflict_first else (single, ambiguous)
                result = parse_archive(two_documents(*ordered))
                if other_financial_value:
                    self.assertEqual(len(result["rows"]), 1)
                    self.assertIsNone(result["rows"][0]["net_revenue"])
                    self.assertEqual(result["rows"][0]["net_profit"], Decimal("10"))
                else:
                    # Once the sole financial field is ambiguous, no empty row publishes.
                    self.assertEqual(result["rows"], [])
                self.assertTrue(any(c["field"] == "net_revenue" and c["values"] == ["100", "200"]
                                    for c in result["conflicts"]))
                retained = {s["document"] for s in result["skipped"]
                            if s["reason"] == "conflicting_documents"}
                self.assertEqual(retained, {"filing.xhtml", "second.xhtml"})
                original_conflict = [s for s in result["skipped"]
                                     if s["reason"] == "conflicting_facts"]
                self.assertEqual(len(original_conflict), 1)
                self.assertIn("200", original_conflict[0]["content"])

    def test_later_evidence_only_document_can_invalidate_earlier_unique_value(self):
        self.assert_evidence_only_conflict_preserved(conflict_first=False)

    def test_earlier_evidence_only_document_cannot_be_discarded_during_merge(self):
        self.assert_evidence_only_conflict_preserved(conflict_first=True)

    def test_conflicting_only_report_is_retained_without_publishing_an_empty_row(self):
        result = parse_archive(archive(
            fact("Nettoomsattning", "100", decimals="INF")
            + fact("Nettoomsattning", "200", decimals="INF")
            + fact("AretsResultat", "10", decimals="INF")
            + fact("AretsResultat", "20", decimals="INF")))
        self.assertEqual(result["rows"], [])
        self.assertEqual(result["report_count"], 1)
        self.assertEqual({c["field"] for c in result["conflicts"]},
                         {"net_revenue", "net_profit"})
        self.assertEqual(len(result["skipped"]), 1)
        self.assertEqual(result["skipped"][0]["reason"], "conflicting_facts")
        self.assertIn("Nettoomsattning", result["skipped"][0]["content"])
        self.assertIn("AretsResultat", result["skipped"][0]["content"])

    def assert_cross_document_conflict_preserved(self, *, conflict_first):
        single = fact("Nettoomsattning", "100", decimals="INF")
        conflicting = (single + fact("Nettoomsattning", "200", decimals="INF")
                       + fact("ResultatEfterFinansiellaPoster", "0"))
        ordered = (conflicting, single) if conflict_first else (single, conflicting)
        result = parse_archive(two_documents(*ordered))
        self.assertEqual(len(result["rows"]), 1)
        self.assertIsNone(result["rows"][0]["net_revenue"])
        self.assertEqual(result["rows"][0]["profit_after_financial_items"], Decimal("0"))
        self.assertTrue(any(c["field"] == "net_revenue" and c["values"] == ["100", "200"]
                            for c in result["conflicts"]))
        retained = {s["document"] for s in result["skipped"]
                    if s["reason"] == "conflicting_documents"}
        self.assertEqual(retained, {"filing.xhtml", "second.xhtml"})

    def test_later_conflicting_document_cannot_leave_earlier_amount_published(self):
        self.assert_cross_document_conflict_preserved(conflict_first=False)

    def test_earlier_conflicting_document_is_not_resolved_by_matching_one_candidate(self):
        self.assert_cross_document_conflict_preserved(conflict_first=True)

    def test_higher_precision_supersedes_lower_precision_conflicts_in_either_order(self):
        lower = (fact("Nettoomsattning", "100", decimals="-3", scale="3")
                 + fact("Nettoomsattning", "101", decimals="-3", scale="3")
                 + fact("ResultatEfterFinansiellaPoster", "0"))
        higher = fact("Nettoomsattning", "100 123", decimals="INF")
        for first, second in ((lower, higher), (higher, lower)):
            with self.subTest(higher_first=first == higher):
                result = parse_archive(two_documents(first, second))
                self.assertEqual(result["rows"][0]["net_revenue"], Decimal("100123"))
                # The rejected lower-precision evidence remains available for review.
                self.assertTrue(any(c["values"] == ["1.00E+5", "1.01E+5"]
                                    for c in result["conflicts"]))
                self.assertTrue(any(s["reason"] == "conflicting_facts"
                                    for s in result["skipped"]))


if __name__ == "__main__":
    unittest.main()
