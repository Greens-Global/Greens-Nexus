"""Accounting -> Loans: amortization schedules and stress scenarios per loan
(Charmi and Neil, 10/06) - as tests. A schedule is kept per loan, built or
uploaded; rows are dated, sorted and rounded; the bank's file must sit in our
private task-files storage; the expected balance for a month is the one
after the last payment in it; a person limited to certain entities can
neither read nor write the schedule of a loan outside them (404, like no
loan); viewers read, editors write. The loans come from a stand-in for the
accounting app - nothing leaves the machine.

    python -m pytest test_accounting_loan_plans.py -q      (one file per process)
"""
import os
import unittest
import uuid

os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

from fastapi import HTTPException
from fastapi.testclient import TestClient

import auth
import cache
import database
import main
import models
from routers import accounting, accounting_loan_plans, accounting_loans

models.Base.metadata.create_all(bind=database.engine)

EDITOR = "editor.loanplans.test@greensglobal.com"
VIEWER = "viewer.loanplans.test@greensglobal.com"
LIMITED = "limited.loanplans.test@greensglobal.com"     # editor, entity 15000 only
EVERYONE = (EDITOR, VIEWER, LIMITED)
GROUPS = {"grp-loanplans-test-e": ("accounting:editor", (EDITOR, LIMITED)), "grp-loanplans-test-v": ("accounting:viewer", (VIEWER,))}
LOANS = [
    {"id": "LP-T1", "lender": "F&M Bank", "entity_code": "15000", "is_active": True},
    {"id": "LP-T2", "lender": "Golden 1", "entity_code": "12000", "is_active": True},
]
ROWS = [
    {"date": "2026-11-01", "payment": 1000, "interest": 400, "principal": 600, "balance": 99400},
    {"date": "2026-10-01", "payment": 1000, "interest": 500.004, "principal": 499.996, "balance": 100000},
]


def _as(email):
    os.environ["NEXUS_DEV_EMAIL"] = email


class PureTests(unittest.TestCase):
    def test_clean_rows_sorts_numbers_and_rounds(self):
        rows = accounting_loan_plans.clean_rows(ROWS)
        self.assertEqual([r["date"] for r in rows], ["2026-10-01", "2026-11-01"])
        self.assertEqual([r["n"] for r in rows], [1, 2])
        self.assertEqual(rows[0]["interest"], 500.0)
        self.assertEqual(rows[0]["balloon"], 0.0)

    def test_clean_rows_refuses_bad_input(self):
        for bad in ([], [{"date": "10/01/2026"}], [{"date": "2026-02-30"}], [{"date": "2026-10-01", "payment": "abc"}], "x"):
            with self.assertRaises(HTTPException):
                accounting_loan_plans.clean_rows(bad)
        with self.assertRaises(HTTPException):
            accounting_loan_plans.clean_rows([{"date": "2026-10-01"}] * (accounting_loan_plans.MAX_ROWS + 1))

    def test_expected_balance(self):
        rows = accounting_loan_plans.clean_rows(ROWS)
        self.assertEqual(accounting_loan_plans.expected_balance(rows, "2026-09"), {"balance": 100500.0, "asOf": None, "n": 0})   # before the first payment: its balance + principal
        self.assertEqual(accounting_loan_plans.expected_balance(rows, "2026-10")["balance"], 100000)
        self.assertEqual(accounting_loan_plans.expected_balance(rows, "2027-03"), {"balance": 99400, "asOf": "2026-11-01", "n": 2})
        self.assertIsNone(accounting_loan_plans.expected_balance([], "2026-10"))

    def test_file_url(self):
        old = accounting_loan_plans._SUPABASE_URL
        try:
            accounting_loan_plans._SUPABASE_URL = "https://abc.supabase.co"
            ok = "https://abc.supabase.co/storage/v1/object/public/task-files/accounting/loan-schedules/LP-T1/x.xlsx"
            self.assertEqual(accounting_loan_plans.check_file_url(ok), ok)
            self.assertEqual(accounting_loan_plans.check_file_url(""), "")
            for bad in ("https://evil.example/x.xlsx", "https://abc.supabase.co/storage/v1/object/public/document-images/x.pdf"):
                with self.assertRaises(HTTPException):
                    accounting_loan_plans.check_file_url(bad)
        finally:
            accounting_loan_plans._SUPABASE_URL = old


class EndpointTests(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(main.app)
        self._skip, auth.SKIP_AUTH = auth.SKIP_AUTH, True
        self._email = os.environ.get("NEXUS_DEV_EMAIL")
        self._cleanup()
        db = database.SessionLocal()
        try:
            for gid, (mods, members) in GROUPS.items():
                db.add(models.NexusGroup(id=gid, name=gid, allowed_modules=mods))
                for em in members:
                    db.add(models.NexusGroupMember(group_id=gid, email=em))
            db.add(models.NexusAccessScope(id=str(uuid.uuid4()), email=LIMITED, module_id="accounting", scope_type="ledger", scope_id="15000"))
            db.commit()
        finally:
            db.close()
        cache.module_grants.invalidate()

        async def fake_rows(scope, month):
            if scope["allowed"] is None:
                return list(LOANS)
            return [r for r in LOANS if r["entity_code"] in scope["allowed"]]

        async def fake_children(codes):
            return set(codes)

        self._rows, accounting_loans._loan_rows = accounting_loans._loan_rows, fake_rows
        self._kids, accounting._with_children = accounting._with_children, fake_children
        self._url, accounting_loan_plans._SUPABASE_URL = accounting_loan_plans._SUPABASE_URL, "https://abc.supabase.co"

    def tearDown(self):
        accounting_loans._loan_rows, accounting._with_children = self._rows, self._kids
        accounting_loan_plans._SUPABASE_URL = self._url
        self._cleanup()
        auth.SKIP_AUTH = self._skip
        if self._email is None:
            os.environ.pop("NEXUS_DEV_EMAIL", None)
        else:
            os.environ["NEXUS_DEV_EMAIL"] = self._email
        cache.module_grants.invalidate()

    def _cleanup(self):
        db = database.SessionLocal()
        try:
            ids = tuple(r["id"] for r in LOANS)
            db.query(models.AccountingLoanSchedule).filter(models.AccountingLoanSchedule.loan_id.in_(ids)).delete(synchronize_session=False)
            db.query(models.AccountingLoanStressScenario).filter(models.AccountingLoanStressScenario.loan_id.in_(ids)).delete(synchronize_session=False)
            db.query(models.AccountingLoanStressScenario).filter(models.AccountingLoanStressScenario.loan_id == accounting_loan_plans.PLANNED,
                                                                 models.AccountingLoanStressScenario.saved_by.in_(EVERYONE)).delete(synchronize_session=False)
            db.query(models.AccountingLoanSetting).filter(models.AccountingLoanSetting.loan_id.in_(ids)).delete(synchronize_session=False)
            db.query(models.AccountingLoanStressEntity).filter(models.AccountingLoanStressEntity.updated_by.in_(EVERYONE)).delete(synchronize_session=False)
            db.query(models.AuditLog).filter(models.AuditLog.user_email.in_(EVERYONE)).delete(synchronize_session=False)
            db.query(models.NexusGroupMember).filter(models.NexusGroupMember.group_id.in_(tuple(GROUPS))).delete(synchronize_session=False)
            db.query(models.NexusGroup).filter(models.NexusGroup.id.in_(tuple(GROUPS))).delete(synchronize_session=False)
            db.query(models.NexusAccessScope).filter(models.NexusAccessScope.email.in_(EVERYONE)).delete(synchronize_session=False)
            db.commit()
        finally:
            db.close()

    def test_build_save_read_replace_delete(self):
        _as(EDITOR)
        self.assertIsNone(self.client.get("/accounting/loan-plans/LP-T1/schedule").json()["schedule"])
        r = self.client.put("/accounting/loan-plans/LP-T1/schedule", json={"source": "build", "params": {"principal": 100500, "ratePct": 6}, "rows": ROWS})
        self.assertEqual(r.status_code, 200, r.text)
        s = r.json()["schedule"]
        self.assertEqual((s["entityCode"], s["source"], len(s["rows"]), s["by"]), ("15000", "build", 2, EDITOR))
        # The lender's own schedule stands beside it (Neil, 12/31/2026): neither replaces the other.
        url = "https://abc.supabase.co/storage/v1/object/public/task-files/accounting/loan-schedules/LP-T1/bank.pdf"
        lender = [{"date": "2026-10-01", "payment": 1000, "interest": 500, "principal": 500, "balance": 98000}]
        r = self.client.put("/accounting/loan-plans/LP-T1/schedule", json={"source": "upload", "rows": lender, "fileUrl": url, "fileName": "bank.pdf", "terms": {"ratePct": 4.55}})
        self.assertEqual(r.status_code, 200, r.text)
        got = self.client.get("/accounting/loan-plans/LP-T1/schedule").json()
        self.assertEqual((got["lender"]["fileUrl"], got["lender"]["fileName"], got["lender"]["terms"], len(got["lender"]["rows"]), got["lender"]["by"]), (url, "bank.pdf", {"ratePct": 4.55}, 1, EDITOR))
        self.assertEqual((got["schedule"]["source"], got["schedule"]["params"]["ratePct"], len(got["schedule"]["rows"])), ("build", 6, 2))
        db = database.SessionLocal()
        try:
            self.assertEqual(db.query(models.AccountingLoanSchedule).filter(models.AccountingLoanSchedule.loan_id == "LP-T1").count(), 1)
        finally:
            db.close()
        # What the lender says is owed is what the ledger is compared with; the built one when they sent no payments.
        def exp():
            return self.client.get("/accounting/loan-plans/expected?month=2026-12").json()["loans"]["LP-T1"]
        self.assertEqual((exp()["balance"], exp()["source"]), (98000, "upload"))
        # A scan is kept with no payments; no file and no payments is nothing to keep.
        self.assertEqual(self.client.put("/accounting/loan-plans/LP-T1/schedule", json={"source": "upload", "rows": [], "fileUrl": url, "fileName": "scan.pdf"}).json()["lender"]["rows"], [])
        self.assertEqual((exp()["balance"], exp()["source"]), (99400, "build"))
        self.assertEqual(self.client.put("/accounting/loan-plans/LP-T1/schedule", json={"source": "upload", "rows": []}).status_code, 400)
        self.assertEqual(self.client.put("/accounting/loan-plans/LP-T1/schedule", json={"source": "upload", "rows": ROWS, "fileUrl": "https://evil.example/x.pdf"}).status_code, 400)
        left = self.client.delete("/accounting/loan-plans/LP-T1/schedule").json()
        self.assertEqual((left["deleted"], left["schedule"], left["lender"]["fileName"]), (1, None, "scan.pdf"))
        self.assertEqual(self.client.delete("/accounting/loan-plans/LP-T1/schedule?which=lender").json(), {"deleted": 1, "schedule": None, "lender": None})
        self.assertEqual(self.client.delete("/accounting/loan-plans/LP-T1/schedule?which=x").status_code, 400)

    def test_a_lender_schedule_saved_before_it_had_its_own_place(self):
        db = database.SessionLocal()
        try:
            db.add(models.AccountingLoanSchedule(id=str(uuid.uuid4()), loan_id="LP-T1", entity_code="15000", source="upload", rows=accounting_loan_plans.clean_rows(ROWS), file_name="old.xlsx", saved_by=EDITOR, saved_at="2026-10-06"))
            db.commit()
        finally:
            db.close()
        _as(EDITOR)
        got = self.client.get("/accounting/loan-plans/LP-T1/schedule").json()
        self.assertEqual((got["schedule"], got["lender"]["fileName"], len(got["lender"]["rows"])), (None, "old.xlsx", 2))
        got = self.client.put("/accounting/loan-plans/LP-T1/schedule", json={"source": "build", "rows": ROWS[:1]}).json()
        self.assertEqual((len(got["schedule"]["rows"]), got["lender"]["fileName"], len(got["lender"]["rows"])), (1, "old.xlsx", 2))

    def test_unknown_loan_is_404(self):
        _as(EDITOR)
        self.assertEqual(self.client.get("/accounting/loan-plans/NOPE/schedule").status_code, 404)

    def test_viewer_reads_but_cannot_write(self):
        _as(EDITOR)
        self.client.put("/accounting/loan-plans/LP-T2/schedule", json={"source": "build", "rows": ROWS})
        _as(VIEWER)
        self.assertEqual(len(self.client.get("/accounting/loan-plans/LP-T2/schedule").json()["schedule"]["rows"]), 2)
        self.assertEqual(self.client.put("/accounting/loan-plans/LP-T2/schedule", json={"source": "build", "rows": ROWS}).status_code, 403)
        self.assertEqual(self.client.post("/accounting/loan-plans/LP-T2/scenarios", json={"name": "x"}).status_code, 403)

    def test_limited_person_stays_in_their_entities(self):
        _as(EDITOR)
        self.client.put("/accounting/loan-plans/LP-T2/schedule", json={"source": "build", "rows": ROWS})
        _as(LIMITED)
        self.assertEqual(self.client.get("/accounting/loan-plans/LP-T2/schedule").status_code, 404)
        self.assertEqual(self.client.put("/accounting/loan-plans/LP-T2/schedule", json={"source": "build", "rows": ROWS}).status_code, 404)
        self.assertEqual(self.client.put("/accounting/loan-plans/LP-T1/schedule", json={"source": "build", "rows": ROWS}).status_code, 200)
        self.assertEqual(set(self.client.get("/accounting/loan-plans/expected?month=2026-12").json()["loans"]), {"LP-T1"})

    def test_scenarios(self):
        _as(EDITOR)
        self.assertEqual(self.client.post("/accounting/loan-plans/LP-T1/scenarios", json={"name": "  "}).status_code, 400)
        r = self.client.post("/accounting/loan-plans/LP-T1/scenarios", json={"name": "+200 bps", "params": {"shockBps": 200, "noi": 300000}})
        self.assertEqual(r.status_code, 201, r.text)
        sid = r.json()["scenario"]["id"]
        got = self.client.get("/accounting/loan-plans/LP-T1/scenarios").json()["scenarios"]
        self.assertEqual([(s["name"], s["params"]["shockBps"]) for s in got], [("+200 bps", 200)])
        self.assertEqual(self.client.delete(f"/accounting/loan-plans/LP-T1/scenarios/{sid}").status_code, 200)
        self.assertEqual(self.client.delete(f"/accounting/loan-plans/LP-T1/scenarios/{sid}").status_code, 404)

    # ── Stress Test page (Charmi, Oct 7) ────────────────────────────────────
    def _audits(self, action):
        db = database.SessionLocal()
        try:
            return db.query(models.AuditLog).filter(models.AuditLog.action == action, models.AuditLog.user_email.in_(EVERYONE)).count()
        finally:
            db.close()

    def test_addback_and_noi_basis_are_kept_per_entity_and_audited(self):
        _as(EDITOR)
        r = self.client.put("/accounting/loan-plans/stress-settings/15000", json={"addback": 25000.456, "addbackNote": "  Depreciation add-back  ", "noiBasis": "ytd"})
        self.assertEqual(r.status_code, 200, r.text)
        e = r.json()["entity"]
        self.assertEqual((e["addback"], e["addbackNote"], e["noiBasis"], e["noiManual"], e["by"]), (25000.46, "Depreciation add-back", "ytd", None, EDITOR))
        # Only the fields sent change; null clears a figure.
        self.client.put("/accounting/loan-plans/stress-settings/15000", json={"noiBasis": "manual", "noiManual": 310000})
        got = self.client.get("/accounting/loan-plans/stress-settings").json()
        self.assertEqual({k: got["entities"]["15000"][k] for k in ("addback", "addbackNote", "noiBasis", "noiManual")},
                         {"addback": 25000.46, "addbackNote": "Depreciation add-back", "noiBasis": "manual", "noiManual": 310000.0})
        self.client.put("/accounting/loan-plans/stress-settings/15000", json={"addback": None})
        self.assertIsNone(self.client.get("/accounting/loan-plans/stress-settings").json()["entities"]["15000"]["addback"])
        self.assertEqual(self._audits("accounting_loan_stress_entity_saved"), 3)
        self.assertEqual(self.client.put("/accounting/loan-plans/stress-settings/15000", json={"noiBasis": "budget"}).status_code, 400)
        # Viewers read, never write; a limited person only their entities.
        _as(VIEWER)
        self.assertEqual(self.client.put("/accounting/loan-plans/stress-settings/15000", json={"addback": 1}).status_code, 403)
        self.assertIn("15000", self.client.get("/accounting/loan-plans/stress-settings").json()["entities"])
        _as(EDITOR)
        self.client.put("/accounting/loan-plans/stress-settings/12000", json={"addback": 5})
        _as(LIMITED)
        self.assertEqual(self.client.put("/accounting/loan-plans/stress-settings/12000", json={"addback": 1}).status_code, 403)
        self.assertEqual(set(self.client.get("/accounting/loan-plans/stress-settings").json()["entities"]), {"15000"})

    def test_a_loan_is_left_out_of_the_stress_run_and_restored(self):
        _as(EDITOR)
        r = self.client.put("/accounting/loan-plans/LP-T1/stress-excluded", json={"excluded": True})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self.client.get("/accounting/loan-plans/stress-settings").json()["excluded"], ["LP-T1"])
        self.client.put("/accounting/loan-plans/LP-T1/stress-excluded", json={"excluded": False})
        self.assertEqual(self.client.get("/accounting/loan-plans/stress-settings").json()["excluded"], [])
        self.assertEqual((self._audits("accounting_loan_stress_excluded"), self._audits("accounting_loan_stress_restored")), (1, 1))
        self.assertEqual(self.client.put("/accounting/loan-plans/NOPE/stress-excluded", json={"excluded": True}).status_code, 404)
        _as(LIMITED)
        self.assertEqual(self.client.put("/accounting/loan-plans/LP-T2/stress-excluded", json={"excluded": True}).status_code, 404)

    # ── Loan Planning (Charmi, item 25, Oct 15) ─────────────────────────────
    PLAN = {"lender": "  Chase  ", "loanAmount": 1000000, "ratePct": 6, "amortYears": 30, "termYears": 10, "ioMonths": 12,
            "frequency": "monthly", "closeDate": "2026-12-15", "notes": "Refi of the F&M note", "junk": "dropped"}

    def test_planned_loans_crud_and_audit(self):
        _as(EDITOR)
        for bad in ({"name": " "}, {"params": {**self.PLAN, "ratePct": 90}}, {"params": {**self.PLAN, "closeDate": "12/15/2026"}},
                    {"params": {**self.PLAN, "frequency": "weekly"}}, {"entityCode": ""}):
            body = {"name": "A", "entityCode": "15000", "params": self.PLAN, **bad}
            self.assertEqual(self.client.post("/accounting/loan-plans/planned", json=body).status_code, 400, bad)
        r = self.client.post("/accounting/loan-plans/planned", json={"name": "Chase 10/30", "entityCode": "15000", "params": self.PLAN})
        self.assertEqual(r.status_code, 201, r.text)
        p = r.json()["planned"]
        self.assertEqual((p["name"], p["entityCode"], p["params"]["lender"], p["params"]["loanAmount"], p["by"]), ("Chase 10/30", "15000", "Chase", 1000000, EDITOR))
        self.assertNotIn("junk", p["params"])
        got = self.client.get("/accounting/loan-plans/planned").json()["planned"]
        self.assertEqual([x["id"] for x in got], [p["id"]])
        r = self.client.put(f"/accounting/loan-plans/planned/{p['id']}", json={"name": "Chase 10/25", "entityCode": "15000", "params": {**self.PLAN, "amortYears": 25}})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["planned"]["params"]["amortYears"], 25)
        # Planned loans never leak into a real loan's stress scenarios.
        self.assertEqual(self.client.get("/accounting/loan-plans/LP-T1/scenarios").json()["scenarios"], [])
        self.assertEqual(self.client.get(f"/accounting/loan-plans/{accounting_loan_plans.PLANNED}/scenarios").status_code, 404)
        self.assertEqual(self.client.delete(f"/accounting/loan-plans/planned/{p['id']}").status_code, 200)
        self.assertEqual(self.client.delete(f"/accounting/loan-plans/planned/{p['id']}").status_code, 404)
        self.assertEqual((self._audits("accounting_loan_planned_created"), self._audits("accounting_loan_planned_saved"),
                          self._audits("accounting_loan_planned_deleted")), (1, 1, 1))

    def test_planned_loans_viewer_and_limited(self):
        _as(EDITOR)
        a = self.client.post("/accounting/loan-plans/planned", json={"name": "Escondido", "entityCode": "15000", "params": self.PLAN}).json()["planned"]
        b = self.client.post("/accounting/loan-plans/planned", json={"name": "Golden", "entityCode": "12000", "params": self.PLAN}).json()["planned"]
        _as(VIEWER)
        self.assertEqual(len(self.client.get("/accounting/loan-plans/planned").json()["planned"]), 2)
        self.assertEqual(self.client.post("/accounting/loan-plans/planned", json={"name": "x", "entityCode": "15000", "params": {}}).status_code, 403)
        self.assertEqual(self.client.delete(f"/accounting/loan-plans/planned/{a['id']}").status_code, 403)
        _as(LIMITED)
        self.assertEqual([x["id"] for x in self.client.get("/accounting/loan-plans/planned").json()["planned"]], [a["id"]])
        self.assertEqual(self.client.post("/accounting/loan-plans/planned", json={"name": "x", "entityCode": "12000", "params": {}}).status_code, 403)
        self.assertEqual(self.client.put(f"/accounting/loan-plans/planned/{b['id']}", json={"name": "x", "entityCode": "15000", "params": {}}).status_code, 404)
        self.assertEqual(self.client.put(f"/accounting/loan-plans/planned/{a['id']}", json={"name": "x", "entityCode": "12000", "params": {}}).status_code, 403)
        self.assertEqual(self.client.delete(f"/accounting/loan-plans/planned/{b['id']}").status_code, 404)
        self.assertEqual(self.client.put(f"/accounting/loan-plans/planned/{a['id']}", json={"name": "Mine", "entityCode": "15000", "params": {}}).status_code, 200)

    # ── Loan Calculator (Neil, Oct 16): sections, variable rate, live index ──
    def test_calculator_params_are_kept_and_checked(self):
        _as(EDITOR)
        params = {**self.PLAN, "kind": "commercial", "rateType": "variable", "index": "sofr", "indexRatePct": 4.31, "marginPct": 2.75, "indexAsOf": "2026-10-20",
                  "extraPayment": 500, "extraPayments": [{"n": 12, "amount": 25000}], "ratePeriods": [{"fromPayment": 61, "ratePct": 7.5}]}
        r = self.client.post("/accounting/loan-plans/planned", json={"name": "SOFR + 275", "entityCode": "15000", "params": params})
        self.assertEqual(r.status_code, 201, r.text)
        p = r.json()["planned"]["params"]
        self.assertEqual({k: p[k] for k in ("kind", "rateType", "index", "indexRatePct", "marginPct", "indexAsOf", "extraPayment")},
                         {"kind": "commercial", "rateType": "variable", "index": "sofr", "indexRatePct": 4.31, "marginPct": 2.75, "indexAsOf": "2026-10-20", "extraPayment": 500})
        self.assertEqual((p["extraPayments"], p["ratePeriods"]), ([{"n": 12, "amount": 25000}], [{"fromPayment": 61, "ratePct": 7.5}]))
        for bad in ({"kind": "jumbo"}, {"rateType": "floating"}, {"index": "libor"}, {"extraPayments": "x"}, {"ratePeriods": [{"fromPayment": 0, "ratePct": 5}]},
                    {"extraPayments": [{"n": 1, "amount": 1}] * (accounting_loan_plans.MAX_PLAN_LIST + 1)}):
            self.assertEqual(self.client.post("/accounting/loan-plans/planned", json={"name": "x", "entityCode": "15000", "params": {**self.PLAN, **bad}}).status_code, 400, bad)
        # A plan saved before the sections still saves as it was (no kind).
        r = self.client.post("/accounting/loan-plans/planned", json={"name": "Old", "entityCode": "15000", "params": self.PLAN})
        self.assertNotIn("kind", r.json()["planned"]["params"])

    def test_live_index_rate_is_read_once_and_kept(self):
        calls = []

        def fake_fetch(index, today=None):
            calls.append(index)
            if index == "prime":
                raise OSError("network down")
            return {"ratePct": 4.31, "asOf": "2026-10-20", "source": "test", "sourceUrl": ""}

        old, accounting_loan_plans.fetch_index = accounting_loan_plans.fetch_index, fake_fetch
        accounting_loan_plans._INDEX_CACHE.clear()
        try:
            _as(VIEWER)
            r = self.client.get("/accounting/loan-plans/index-rate?index=sofr")
            self.assertEqual(r.status_code, 200, r.text)
            self.assertEqual({k: r.json()[k] for k in ("index", "label", "ratePct", "asOf")}, {"index": "sofr", "label": "SOFR", "ratePct": 4.31, "asOf": "2026-10-20"})
            self.client.get("/accounting/loan-plans/index-rate?index=sofr")
            self.assertEqual(calls, ["sofr"])                                  # kept: one read serves the next
            r = self.client.get("/accounting/loan-plans/index-rate?index=prime")
            self.assertEqual(r.status_code, 424)                               # never a 5xx (the "reconnecting" banner)
            self.assertIn("Type the rate instead", r.json()["detail"])
            self.assertEqual(self.client.get("/accounting/loan-plans/index-rate?index=libor").status_code, 400)
            # A failed refresh answers the last rate read, marked stale.
            t, data = accounting_loan_plans._INDEX_CACHE["sofr"]
            accounting_loan_plans._INDEX_CACHE["sofr"] = (t - accounting_loan_plans.INDEX_TTL - 1, data)
            accounting_loan_plans.fetch_index = lambda index, today=None: (_ for _ in ()).throw(OSError("down"))
            r = self.client.get("/accounting/loan-plans/index-rate?index=sofr")
            self.assertEqual((r.status_code, r.json()["stale"], r.json()["ratePct"]), (200, True, 4.31))
        finally:
            accounting_loan_plans.fetch_index = old
            accounting_loan_plans._INDEX_CACHE.clear()


class IndexParseTests(unittest.TestCase):
    """The public sources' answers, as they come (no network in tests)."""

    def test_sofr(self):
        d = accounting_loan_plans.parse_sofr({"refRates": [{"effectiveDate": "2026-10-20", "type": "SOFR", "percentRate": 4.31, "volumeInBillions": 2400}]})
        self.assertEqual((d["ratePct"], d["asOf"]), (4.31, "2026-10-20"))

    def test_prime_is_fed_funds_upper_plus_three(self):
        d = accounting_loan_plans.parse_prime({"refRates": [{"effectiveDate": "2026-10-20", "type": "EFFR", "percentRate": 4.33, "targetRateFrom": 4.25, "targetRateTo": 4.5}]})
        self.assertEqual((d["ratePct"], d["asOf"]), (7.5, "2026-10-20"))
        self.assertIn("+ 3.00%", d["source"])

    def test_treasury_csv_takes_the_newest_day(self):
        text = ("﻿Date,1 Mo,2 Mo,3 Mo,10 Yr,30 Yr\n"
                "10/17/2026,4.20,4.18,4.10,4.02,4.55\n"
                "10/20/2026,4.21,4.19,4.11,4.05,4.57\n"
                "10/16/2026,4.20,4.18,4.10,,4.55\n")
        d = accounting_loan_plans.parse_treasury_csv(text)
        self.assertEqual((d["ratePct"], d["asOf"]), (4.05, "2026-10-20"))
        self.assertIsNone(accounting_loan_plans.parse_treasury_csv("Date,10 Yr\n"))

    def test_fetch_index_reads_last_year_in_early_january(self):
        from datetime import date as _d

        class R:
            def __init__(self, text):
                self.text = text

        urls = []

        def fake_get(url):
            urls.append(url)
            return R("Date,10 Yr\n" if "/2027/" in url else "Date,10 Yr\n12/31/2026,4.40\n")

        old, accounting_loan_plans._get = accounting_loan_plans._get, fake_get
        try:
            d = accounting_loan_plans.fetch_index("treasury10", today=_d(2027, 1, 1))
        finally:
            accounting_loan_plans._get = old
        self.assertEqual((d["ratePct"], d["asOf"], len(urls)), (4.4, "2026-12-31", 2))


if __name__ == "__main__":
    unittest.main()
