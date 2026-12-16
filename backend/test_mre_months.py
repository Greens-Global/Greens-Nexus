"""Accounting > MRE: a note on one month, the Exceptions review and its task
(Neil, 12/02/2026 - routers/accounting_mre_months.py).

Run alone: python -m pytest test_mre_months.py
"""
import os
import tempfile
import unittest
import uuid

_DB = os.path.join(tempfile.mkdtemp(prefix="nexus-mre-months-"), "t.db")
os.environ.setdefault("DATABASE_URL", f"sqlite:///{_DB}")
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

from fastapi.testclient import TestClient  # noqa: E402

import auth  # noqa: E402
import cache  # noqa: E402
import database  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402
from routers import accounting, accounting_mre, accounting_mre_months  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)

EDITOR = "editor.mremonths.test@greensglobal.com"
VIEWER = "viewer.mremonths.test@greensglobal.com"
LIMITED = "limited.mremonths.test@greensglobal.com"     # editor, entity 56000 only
EVERYONE = (EDITOR, VIEWER, LIMITED)
GROUPS = {"grp-mremonths-e": ("accounting:editor", (EDITOR, LIMITED)), "grp-mremonths-v": ("accounting:viewer", (VIEWER,))}
ENTITIES = [{"code": "15000", "name": "Greens Escondido, LLC.", "parent_code": None}, {"code": "56000", "name": "MCD Services, Inc.", "parent_code": None}]


def _as(email):
    os.environ["NEXUS_DEV_EMAIL"] = email


class MonthNotes(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.client = TestClient(main.app)
        cls.client.__enter__()

    @classmethod
    def tearDownClass(cls):
        cls.client.__exit__(None, None, None)

    def setUp(self):
        self._skip, auth.SKIP_AUTH = auth.SKIP_AUTH, True
        self._email = os.environ.get("NEXUS_DEV_EMAIL")
        self._cleanup()
        db = database.SessionLocal()
        try:
            for gid, (mods, members) in GROUPS.items():
                db.add(models.NexusGroup(id=gid, name=gid, allowed_modules=mods))
                for em in members:
                    db.add(models.NexusGroupMember(group_id=gid, email=em))
            db.add(models.NexusAccessScope(id=str(uuid.uuid4()), email=LIMITED, module_id="accounting", scope_type="ledger", scope_id="56000"))
            db.commit()
        finally:
            db.close()
        cache.module_grants.invalidate()
        accounting._ACCT_CACHE.clear()

        async def fake_get(path, params):
            if path.endswith("/reports/locations"):
                return {"ok": True, "entities": ENTITIES}
            return {"ok": True, "rows": []}
        self._get, accounting._acct_get = accounting._acct_get, fake_get
        self._base, self._key = accounting._ACCT_BASE, accounting._ACCT_KEY
        accounting._ACCT_BASE, accounting._ACCT_KEY = "http://accounting.invalid", "test-key"
        _as(EDITOR)
        self.line = self._new_line()
        self.url = f"/accounting/mre/lines/{self.line}"

    def tearDown(self):
        accounting._acct_get = self._get
        accounting._ACCT_BASE, accounting._ACCT_KEY = self._base, self._key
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
            ids = [r.id for r in db.query(models.RecurringExpense).filter(models.RecurringExpense.created_by.in_(EVERYONE)).all()]
            if ids:
                db.query(models.RecurringExpenseMonthNote).filter(models.RecurringExpenseMonthNote.line_id.in_(ids)).delete(synchronize_session=False)
            db.query(models.RecurringExpense).filter(models.RecurringExpense.created_by.in_(EVERYONE)).delete(synchronize_session=False)
            db.query(models.Task).filter(models.Task.created_by.in_(EVERYONE)).delete(synchronize_session=False)
            db.query(models.NexusGroupMember).filter(models.NexusGroupMember.group_id.in_(tuple(GROUPS))).delete(synchronize_session=False)
            db.query(models.NexusGroup).filter(models.NexusGroup.id.in_(tuple(GROUPS))).delete(synchronize_session=False)
            db.query(models.NexusAccessScope).filter(models.NexusAccessScope.email.in_(EVERYONE)).delete(synchronize_session=False)
            db.query(models.AccountingAmaSetting).filter(models.AccountingAmaSetting.updated_by.in_(EVERYONE)).delete(synchronize_session=False)
            db.commit()
        finally:
            db.close()

    def _new_line(self, entity="15000", **kw):
        body = {"entityCode": entity, "entityName": "Greens Escondido, LLC.", "vendorId": "V-COX", "vendorName": "Cox Communications",
                "expenseAccounts": ["62100"], "category": "utilities", "frequency": "monthly", "expectedAmount": 100, "variancePct": 10, "startDate": "2026-01-01"}
        body.update(kw)
        r = self.client.post("/accounting/mre/lines", json=body)
        self.assertEqual(r.status_code, 201, r.text)
        return r.json()["id"]

    def _task(self, by=EDITOR, **kw):
        db = database.SessionLocal()
        try:
            t = models.Task(id=str(uuid.uuid4()), code="TASK-9001", title="Cox Communications: Oct 2026 over", created_by=by, due_on="2026-12-09", completed=False, **kw)
            db.add(t)
            db.commit()
            return t.id
        finally:
            db.close()

    def _listed(self, year=2026, entities=""):
        r = self.client.get(f"/accounting/mre/months?year={year}{f'&entities={entities}' if entities else ''}")
        self.assertEqual(r.status_code, 200, r.text)
        return {(m["lineId"], m["month"]): m for m in r.json()["months"]}

    # ── the note ────────────────────────────────────────────────────────────
    def test_a_note_on_one_month_keeps_who_and_when(self):
        r = self.client.put(f"{self.url}/months", json={"months": ["2026-10"], "note": "  Modem replaced, one-time 50.00  ", "reason": "one_time"})
        self.assertEqual(r.status_code, 200, r.text)
        m = r.json()["months"][0]
        self.assertEqual((m["month"], m["note"], m["reason"]), ("2026-10", "Modem replaced, one-time 50.00", "one_time"))
        self.assertTrue(m["noteBy"] and m["noteAt"])
        self.assertEqual((m["reviewedAt"], m["reviewedPaid"], m["taskId"], m["task"]), ("", None, "", None))
        self.assertEqual(self._listed()[(self.line, "2026-10")]["note"], "Modem replaced, one-time 50.00")
        self.assertEqual(self._listed(year=2025), {})

    def test_one_note_goes_on_several_months_and_is_written_once_each(self):
        months = ["2026-06", "2026-07", "2026-08"]
        self.client.put(f"{self.url}/months", json={"months": months, "note": "Summer usage", "reason": "usage"})
        self.client.put(f"{self.url}/months", json={"months": months + ["2026-07"], "note": "Summer usage, AC", "reason": "usage"})
        got = self._listed()
        self.assertEqual(sorted(k[1] for k in got), months)
        self.assertEqual({m["note"] for m in got.values()}, {"Summer usage, AC"})

    def test_an_empty_note_takes_it_off_but_keeps_a_review(self):
        self.client.put(f"{self.url}/months", json={"months": ["2026-09", "2026-10"], "note": "Why"})
        self.client.post(f"{self.url}/months/review", json={"months": [{"month": "2026-10", "paid": 150}]})
        r = self.client.put(f"{self.url}/months", json={"months": ["2026-09", "2026-10"], "note": "", "reason": ""})
        self.assertEqual([m["month"] for m in r.json()["months"]], ["2026-10"])
        got = self._listed()
        self.assertEqual(list(got), [(self.line, "2026-10")])
        self.assertEqual((got[(self.line, "2026-10")]["note"], got[(self.line, "2026-10")]["noteBy"]), ("", ""))

    def test_what_is_refused(self):
        bad = [({"months": [], "note": "x"}, 400), ({"months": ["2026-13"], "note": "x"}, 400), ({"months": ["10/2026"], "note": "x"}, 400),
               ({"months": ["2026-10"], "note": "x", "reason": "weather"}, 400), ({"months": [f"20{y:02d}-01" for y in range(40)], "note": "x"}, 400)]
        for body, code in bad:
            self.assertEqual(self.client.put(f"{self.url}/months", json=body).status_code, code, body)
        self.assertEqual(self.client.put("/accounting/mre/lines/nope/months", json={"months": ["2026-10"], "note": "x"}).status_code, 404)
        long = self.client.put(f"{self.url}/months", json={"months": ["2026-10"], "note": "n" * 5000}).json()["months"][0]["note"]
        self.assertEqual(len(long), accounting_mre_months.NOTE_MAX)

    # ── who ─────────────────────────────────────────────────────────────────
    def test_a_viewer_reads_and_never_writes(self):
        self.client.put(f"{self.url}/months", json={"months": ["2026-10"], "note": "Why"})
        _as(VIEWER)
        self.assertIn((self.line, "2026-10"), self._listed())
        for call in (lambda: self.client.put(f"{self.url}/months", json={"months": ["2026-10"], "note": "x"}),
                     lambda: self.client.post(f"{self.url}/months/review", json={"months": [{"month": "2026-10", "paid": 1}]}),
                     lambda: self.client.post(f"{self.url}/months/task", json={"months": ["2026-10"], "taskId": "t"}),
                     lambda: self.client.post(f"{self.url}/fix", json={"variancePct": 20}),
                     lambda: self.client.get(f"{self.url}/assignees")):
            self.assertIn(call().status_code, (401, 403))

    def test_entity_access_holds_on_every_route(self):
        self.client.put(f"{self.url}/months", json={"months": ["2026-10"], "note": "Why"})
        mine = self._new_line(entity="56000", entityName="MCD Services, Inc.")
        self.client.put(f"/accounting/mre/lines/{mine}/months", json={"months": ["2026-10"], "note": "Mine"})
        _as(LIMITED)
        self.assertEqual(list(self._listed()), [(mine, "2026-10")])
        self.assertEqual(self.client.get("/accounting/mre/months?year=2026&entities=15000").status_code, 403)
        for call in (lambda: self.client.put(f"{self.url}/months", json={"months": ["2026-10"], "note": "x"}),
                     lambda: self.client.post(f"{self.url}/months/review", json={"months": [{"month": "2026-10", "paid": 1}]}),
                     lambda: self.client.post(f"{self.url}/months/task", json={"months": ["2026-10"], "taskId": "t"}),
                     lambda: self.client.post(f"{self.url}/fix", json={"variancePct": 20}),
                     lambda: self.client.get(f"{self.url}/assignees")):
            self.assertEqual(call().status_code, 403)
        self.assertEqual(self.client.put(f"/accounting/mre/lines/{mine}/months", json={"months": ["2026-11"], "note": "ok"}).status_code, 200)
        _as(EDITOR)
        self.assertEqual(list(self._listed(entities="56000")), [(mine, "2026-10"), (mine, "2026-11")])

    # ── reviewed ────────────────────────────────────────────────────────────
    def test_reviewed_keeps_who_when_and_the_figure_seen(self):
        r = self.client.post(f"{self.url}/months/review", json={"months": [{"month": "2026-10", "paid": 150.004}, {"month": "2026-11", "paid": 110}]})
        self.assertEqual(r.status_code, 200, r.text)
        got = self._listed()
        self.assertEqual(got[(self.line, "2026-10")]["reviewedPaid"], 150.0)
        self.assertTrue(got[(self.line, "2026-10")]["reviewedBy"] and got[(self.line, "2026-10")]["reviewedAt"])
        # Back to To Review: the mark goes, and a row with nothing else on it goes too.
        self.client.put(f"{self.url}/months", json={"months": ["2026-11"], "note": "Late bill", "reason": "timing"})
        self.client.post(f"{self.url}/months/review", json={"months": [{"month": "2026-10"}, {"month": "2026-11"}], "reviewed": False})
        got = self._listed()
        self.assertEqual(list(got), [(self.line, "2026-11")])
        self.assertEqual((got[(self.line, "2026-11")]["reviewedAt"], got[(self.line, "2026-11")]["reviewedPaid"], got[(self.line, "2026-11")]["note"]), ("", None, "Late bill"))

    # ── the task ────────────────────────────────────────────────────────────
    def test_a_task_the_person_made_is_kept_with_its_state(self):
        tid = self._task()
        r = self.client.post(f"{self.url}/months/task", json={"months": ["2026-10", "2026-11"], "taskId": tid})
        self.assertEqual(r.status_code, 200, r.text)
        m = self._listed()[(self.line, "2026-10")]
        self.assertEqual(m["task"], {"id": tid, "code": "TASK-9001", "done": False, "dueOn": "2026-12-09"})
        db = database.SessionLocal()
        try:
            t = db.query(models.Task).filter(models.Task.id == tid).first()
            t.completed = True
            db.commit()
        finally:
            db.close()
        self.assertTrue(self._listed()[(self.line, "2026-11")]["task"]["done"])
        # A task in the Trash reads as no task; the month keeps its id.
        db = database.SessionLocal()
        try:
            db.query(models.Task).filter(models.Task.id == tid).first().deleted_at = "2026-12-03T00:00:00+00:00"
            db.commit()
        finally:
            db.close()
        m = self._listed()[(self.line, "2026-10")]
        self.assertEqual((m["taskId"], m["task"]), (tid, None))

    def test_only_a_task_the_caller_made(self):
        other = self._task(by=VIEWER)
        self.assertEqual(self.client.post(f"{self.url}/months/task", json={"months": ["2026-10"], "taskId": other}).status_code, 404)
        self.assertEqual(self.client.post(f"{self.url}/months/task", json={"months": ["2026-10"], "taskId": "no-such-task"}).status_code, 404)
        self.assertEqual(self._listed(), {})

    def test_assignees_are_the_entitys_accountants(self):
        db = database.SessionLocal()
        try:
            db.query(models.AccountingAmaSetting).delete(synchronize_session=False)
            db.add(models.AccountingAmaSetting(entity_code="", accountants=["Default.Person@greensglobal.com"], updated_by=EDITOR))
            db.add(models.AccountingAmaSetting(entity_code="15000", accountants=["escondido.person@greensglobal.com"], updated_by=EDITOR))
            db.commit()
        finally:
            db.close()
        self.assertEqual(self.client.get(f"{self.url}/assignees").json(), {"emails": ["escondido.person@greensglobal.com"]})
        other = self._new_line(entity="56000")
        self.assertEqual(self.client.get(f"/accounting/mre/lines/{other}/assignees").json(), {"emails": ["default.person@greensglobal.com"]})

    # ── fix the line ────────────────────────────────────────────────────────
    def test_fix_changes_only_what_was_suggested(self):
        r = self.client.post(f"{self.url}/fix", json={"variancePct": 20})
        self.assertEqual(r.status_code, 200, r.text)
        line = r.json()
        self.assertEqual((line["variancePct"], line["expectedAmount"], line["vendorId"], line["amountChanges"]), (20, 100, "V-COX", []))
        r = self.client.post(f"{self.url}/fix", json={"amount": 80.25, "amountFrom": "2026-07-01"})
        self.assertEqual(r.json()["amountChanges"], [{"from": "2026-07-01", "amount": 80.25}])
        self.assertEqual(r.json()["variancePct"], 20)
        # A second amount is added beside the first; the same day replaces it.
        self.client.post(f"{self.url}/fix", json={"amount": 90, "amountFrom": "2026-10-01"})
        r = self.client.post(f"{self.url}/fix", json={"amount": 82, "amountFrom": "2026-07-01"})
        self.assertEqual(r.json()["amountChanges"], [{"from": "2026-07-01", "amount": 82.0}, {"from": "2026-10-01", "amount": 90.0}])
        self.assertEqual(accounting_mre.amount_in(r.json(), 2026, 6)[0], 100)
        self.assertEqual(accounting_mre.amount_in(r.json(), 2026, 8)[0], 82)
        for body in ({}, {"variancePct": 12}, {"variancePct": 55}, {"amount": 80}, {"amount": 0, "amountFrom": "2026-07-01"}, {"amount": 80, "amountFrom": "07/01/2026"}):
            self.assertEqual(self.client.post(f"{self.url}/fix", json=body).status_code, 400, body)

    def test_a_sixty_first_amount_change_is_refused_never_dropped(self):
        db = database.SessionLocal()
        try:
            row = db.query(models.RecurringExpense).filter(models.RecurringExpense.id == self.line).first()
            row.amount_changes = [{"from": f"{2020 + k // 12}-{k % 12 + 1:02d}-01", "amount": 100.0} for k in range(60)]
            db.commit()
        finally:
            db.close()
        r = self.client.post(f"{self.url}/fix", json={"amount": 80.25, "amountFrom": "2026-07-01"})
        self.assertEqual(r.status_code, 400)
        self.assertIn("60 amount changes", r.json()["detail"])
        # The same day as one already kept replaces it - still 60, so it saves.
        r = self.client.post(f"{self.url}/fix", json={"amount": 80.25, "amountFrom": "2024-12-01"})
        self.assertEqual(r.status_code, 200)
        self.assertEqual(len(r.json()["amountChanges"]), 60)
        self.assertIn({"from": "2024-12-01", "amount": 80.25}, r.json()["amountChanges"])

    def test_deleting_a_line_takes_its_month_notes(self):
        self.client.put(f"{self.url}/months", json={"months": ["2026-10"], "note": "Why"})
        db = database.SessionLocal()
        try:
            db.add(models.NexusGroup(id="grp-mremonths-f", name="f", allowed_modules="accounting:full"))
            db.add(models.NexusGroupMember(group_id="grp-mremonths-f", email=EDITOR))
            db.commit()
        finally:
            db.close()
        cache.module_grants.invalidate()
        try:
            self.assertEqual(self.client.delete(self.url).status_code, 204)
            db = database.SessionLocal()
            try:
                self.assertEqual(db.query(models.RecurringExpenseMonthNote).filter(models.RecurringExpenseMonthNote.line_id == self.line).count(), 0)
            finally:
                db.close()
        finally:
            db = database.SessionLocal()
            try:
                db.query(models.NexusGroupMember).filter(models.NexusGroupMember.group_id == "grp-mremonths-f").delete(synchronize_session=False)
                db.query(models.NexusGroup).filter(models.NexusGroup.id == "grp-mremonths-f").delete(synchronize_session=False)
                db.commit()
            finally:
                db.close()


if __name__ == "__main__":
    unittest.main()
