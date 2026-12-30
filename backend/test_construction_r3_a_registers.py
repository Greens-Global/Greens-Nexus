"""RFIs, submittals and the weekly report's bodies (12/29/2026; routers/construction.py).

Pins: a number is on one live row of a job (3, 003 and RFI-003 are the same
number), is never cleared, and continues after the highest in use; the person
named to answer writes only while the row still waits on them; a removed row's
id is not answered as "created"; every body is typed - a wrong type or a huge
text is a 422, never a server error - and a report's dollar lines and section
order are not a request's to break.

Run: python -m pytest test_construction_r3_a_registers.py -q -p no:cacheprovider
"""
import os
import tempfile

_fd, _DB = tempfile.mkstemp(suffix=".db")
os.close(_fd)
os.environ["DATABASE_URL"] = f"sqlite:///{_DB}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")
os.environ.pop("ANTHROPIC_API_KEY", None)

from unittest import mock  # noqa: E402

import construction_report  # noqa: E402
import models  # noqa: E402
from construction_jobs_testkit import CREW, MGR_A, JobsBase  # noqa: E402

P = "/construction/projects"
R = "/construction/register"


class Base(JobsBase):
    tmp_db = _DB

    def add_rfi(self, **body):
        self.as_(MGR_A)
        return self.client.post(f"{P}/pa/register/rfis", json={"subject": "s", **body})


class Numbers(Base):
    def test_one_number_one_row(self):
        got = [self.add_rfi(number=n) for n in ("1", "003", "004")]
        self.assertEqual([r.status_code for r in got], [201, 201, 201])
        for same in ("003", "3", "RFI-003", "rfi 3"):
            r = self.add_rfi(number=same)
            self.assertEqual(r.status_code, 409, same)
            self.assertEqual(r.json()["detail"], "RFI 003 is already on this job - give this one another number.")
        self.assertEqual(self.add_rfi().json()["number"], "RFI-005")              # continues after the highest
        self.assertEqual(self.add_rfi(number="ASI-2024").status_code, 201)       # the architect's own form
        self.assertEqual(self.add_rfi(number="asi-2024").status_code, 409)
        self.assertEqual(self.add_rfi().json()["number"], "RFI-006")              # ...which never moves the sequence
        self.assertEqual(self.add_rfi(number=7).json()["number"], "7")            # typed into a number box

    def test_a_number_is_never_cleared_and_an_edit_cannot_take_anothers(self):
        a, b = self.add_rfi().json(), self.add_rfi().json()
        r = self.client.patch(f"{R}/rfis/{a['id']}", json={"number": ""})
        self.assertEqual((r.status_code, r.json()["detail"]), (422, "An RFI keeps a number - type one."))
        self.assertEqual(self.client.patch(f"{R}/rfis/{a['id']}", json={"number": b["number"]}).status_code, 409)
        self.assertEqual(self.client.patch(f"{R}/rfis/{a['id']}", json={"number": "001"}).json()["number"], "001")   # its own, retyped
        self.assertEqual(self.client.patch(f"{R}/rfis/{a['id']}", json={"number": "A-17", "subject": "t"}).status_code, 200)
        # A removed row frees its number for typing; the next one given out still never reuses it.
        self.assertEqual(self.client.delete(f"{R}/rfis/{b['id']}").status_code, 204)
        self.assertEqual(self.add_rfi(number="RFI-002").status_code, 201)
        self.assertEqual(self.add_rfi().json()["number"], "RFI-003")

    def test_submittals_and_other_jobs_count_alone(self):
        self.add_rfi(number="5")
        self.as_(MGR_A)
        s = self.client.post(f"{P}/pa/register/submittals", json={"title": "Rebar shop drawings", "number": "5"})
        self.assertEqual(s.status_code, 201, s.text)
        self.assertEqual(self.client.post(f"{P}/pa/register/submittals", json={"title": "x", "number": "SUB-5"}).status_code, 409)
        self.assertEqual(self.client.patch(f"{R}/submittals/{s.json()['id']}", json={"number": " "}).status_code, 422)

    def test_a_removed_rows_id_is_not_answered_as_created(self):
        self.assertEqual(self.add_rfi(id="phone-made-id-1", subject="first").status_code, 201)
        again = self.add_rfi(id="phone-made-id-1", subject="first")
        self.assertEqual((again.status_code, again.json()["subject"]), (201, "first"))     # a resend: the row itself
        self.assertEqual(self.client.delete(f"{R}/rfis/phone-made-id-1").status_code, 204)
        self.assertEqual(self.add_rfi(id="phone-made-id-1", subject="second").status_code, 409)


class Responder(Base):
    def test_the_responder_writes_only_while_it_waits_on_them(self):
        for state in ("closed", "void", "answered"):
            rid = self.add_rfi(responder_email=CREW).json()["id"]
            self.assertEqual(self.client.patch(f"{R}/rfis/{rid}", json={"status": state}).status_code, 200)
            self.as_(CREW)
            r = self.client.patch(f"{R}/rfis/{rid}", json={"status": "answered", "answer": "late words"})
            self.assertEqual(r.status_code, 409, state)
            self.assertIn("no longer waiting on you", r.json()["detail"])
            self.assertEqual(self.fresh(models.ConstructionRfi, rid).status, state)
        rid = self.add_rfi(responder_email=CREW).json()["id"]
        self.as_(CREW)
        ok = self.client.patch(f"{R}/rfis/{rid}", json={"status": "answered", "answer": "10 in. slab"})
        self.assertEqual((ok.status_code, ok.json()["status"]), (200, "answered"))
        self.assertEqual(self.client.patch(f"{R}/rfis/{rid}", json={"subject": "mine now"}).status_code, 403)

    def test_a_submittals_approver_too(self):
        self.as_(MGR_A)
        sid = self.client.post(f"{P}/pa/register/submittals", json={"title": "Doors", "approver_email": CREW}).json()["id"]
        self.client.patch(f"{R}/submittals/{sid}", json={"status": "rejected"})
        self.as_(CREW)
        self.assertEqual(self.client.patch(f"{R}/submittals/{sid}", json={"status": "approved"}).status_code, 409)


class TypedBodies(Base):
    def test_a_wrong_type_or_a_huge_text_is_refused(self):
        for body in ({"subject": {"a": 1}}, {"schedule_impact_days": "soon"}, {"subject": "s" * 301},
                     {"question": "q" * 20_001}, {"cost_impact": "a lot"}, {"document_urls": "one"},
                     {"schedule_impact_days": 99999}, {"cost_impact": 1e15}):
            r = self.add_rfi(**body)
            self.assertEqual(r.status_code, 422, body)
        r = self.client.post(f"{P}/pa/register/rfis", content='{"subject": "s", "cost_impact": Infinity}',
                             headers={"content-type": "application/json"})
        self.assertEqual(r.status_code, 422)
        ok = self.add_rfi(number=12, responder_email=CREW, schedule_impact_days=3, cost_impact=1500.5)
        self.assertEqual(ok.status_code, 201, ok.text)
        self.assertEqual(self.client.get(f"{P}/pa/register/rfis").status_code, 200)
        self.assertEqual(self.client.post(f"{P}/pa/register/milestones", json={"name": "  "}).status_code, 422)
        self.assertEqual(self.client.post(f"{P}/pa/register/milestones", json={"name": "Dried In", "critical": "maybe"}).status_code, 422)


class ReportBodies(Base):
    def setUp(self):
        super().setUp()
        self.db.add(models.ConstructionWeeklyReport(
            id="r1", project_id="pa", week_start="2026-12-21", version=1, status="draft", deleted_at="",
            sections={"summary_of_progress": {"ai_text": "a", "text": "a", "sources": []}},
            section_order=["summary_of_progress"],
            cost_exposure=[{"kind": "change_orders", "plain": "p", "money": "CO-001 - $9,000.00"}]))
        self.db.commit()
        self.as_(MGR_A)

    def test_a_reports_dollar_lines_and_order_are_not_a_requests_to_break(self):
        for body in ({"sections": ["x"]}, {"sections": {"summary_of_progress": {"nested": 1}}}, {"section_order": 5},
                     {"section_order": [1, 2]}, {"risks": "x"}, {"title": "t" * 301}, {"sections": {"k": "x" * 40_001}}):
            self.assertEqual(self.client.patch("/construction/reports/r1", json=body).status_code, 422, body)
        r = self.client.patch("/construction/reports/r1", json={"cost_exposure": "gone", "title": None,
                                                                "sections": {"summary_of_progress": "typed"}})
        self.assertEqual(r.status_code, 200, r.text)
        row = self.fresh(models.ConstructionWeeklyReport, "r1")
        self.assertEqual(row.cost_exposure[0]["money"], "CO-001 - $9,000.00")
        self.assertEqual((row.section_order, row.sections["summary_of_progress"]["text"]), (["summary_of_progress"], "typed"))
        self.assertEqual(self.client.get(f"{P}/pa/reports").status_code, 200)

    def test_a_model_that_fails_still_gets_the_week_drafted(self):
        real = construction_report.generate
        calls = []

        def flaky(db, project, week_start, actor, use_ai=True):
            calls.append(use_ai)
            if use_ai:
                raise RuntimeError("Anthropic 529: overloaded")
            return real(db, project, week_start, actor, use_ai=False)
        with mock.patch.object(construction_report, "generate", flaky), \
                mock.patch.object(construction_report, "configured", return_value=True):
            r = self.client.post(f"{P}/pa/reports/generate", json={})
        self.assertEqual((r.status_code, calls), (201, [True, False]), r.text)
        with mock.patch.object(construction_report, "generate", side_effect=RuntimeError("secret table name")):
            r = self.client.post(f"{P}/pa/reports/generate", json={})
        self.assertEqual(r.status_code, 502)
        self.assertNotIn("secret", r.text)
        self.assertEqual(self.client.post(f"{P}/pa/reports/generate", json={"week_start": "soon"}).status_code, 422)


if __name__ == "__main__":
    import unittest
    unittest.main()
