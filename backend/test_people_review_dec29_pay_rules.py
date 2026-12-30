"""People review (12/29/2026) - pay, pinned.

- Pay is not opened through Act As (Neil, 12/29/2026): the Pay & Benefits
  read and save and the workers' comp read and add answer 403 while the
  caller is acting as someone; the same person signed in as themselves gets in.
- "Nobody sets their own pay" holds under Act As too: the record is yours
  when it is the real person's or the one acted as.
- Once pay is on file, Pay Basis, Pay Frequency and Currency lock with the
  amount (Neil, 12/29/2026): a save that changes one answers 409 and points
  to Change Pay. A key the save leaves out keeps its stored value, and one
  the record never had is not a change.
- Pay history is the server's: a `history` in the save is ignored.
- The first pay ever entered is still typed here, and a correction saved for
  the same effective date corrects that day's row in place.

Binds its own throwaway SQLite. Run ONE file per process:
    python -m pytest test_people_review_dec29_pay_rules.py -q
"""
import os
import tempfile
import unittest
from datetime import datetime, timedelta, timezone

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")
os.environ.setdefault("NEXUS_RATE_LIMIT", "off")

from fastapi import HTTPException  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

import act_as  # noqa: E402
import auth  # noqa: E402
import cache  # noqa: E402
import database  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402
import own_pay  # noqa: E402
from routers import hr  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)

D = "@greensglobal.com"
SUPER, SUPER2, PAYHR, BEN, NEW = f"super{D}", f"super2{D}", f"pat.pay{D}", f"ben{D}", f"nina.new{D}"
CO = "co-pay"
ON_FILE = {"base": "85000", "payBasis": "salary", "frequency": "monthly", "currency": "USD",
           "effectiveDate": "2026-01-01", "history": [{"base": "80000", "changedBy": SUPER2}],
           "benefits": [{"plan": "Gold"}]}


def tearDownModule():
    database.engine.dispose()
    try:
        os.remove(_tmp_db.name)
    except (FileNotFoundError, PermissionError):
        pass


class Base(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(main.app)
        self._skip, auth.SKIP_AUTH = auth.SKIP_AUTH, True
        db = database.SessionLocal()
        for m in (models.NexusEmployee, models.AuditLog, models.NexusRole, models.NexusGroup, models.NexusGroupMember,
                  models.HrEntity, models.ActAsSession, models.PayrollRate, models.PayrollRateHistory,
                  models.WorkersCompRate):
            db.query(m).execution_options(include_deleted=True).delete()
        db.add(models.HrEntity(id=CO, name="Pay Co", country="US"))
        for i, (eid, em) in enumerate((("e-super", SUPER), ("e-super2", SUPER2), ("e-pay", PAYHR), ("e-ben", BEN),
                                       ("e-new", NEW))):
            db.add(models.NexusEmployee(id=eid, first_name=em.split("@")[0].split(".")[0].title(), last_name="T",
                                        work_email=em, company=CO, employee_code=f"GG-{i:03d}", status="active",
                                        identity_type="internal", deleted_at="",
                                        compensation=dict(ON_FILE) if em == BEN else {}))
        db.add(models.PayrollRate(employee_email=BEN, pay_type="fixed", monthly_salary=85000, hourly_rate=0,
                                  currency="USD", overtime_rule="ca"))
        db.add(models.PayrollRateHistory(id="h-1", employee_email=BEN, effective_date="2026-01-01", pay_type="fixed",
                                         hourly_rate=0, monthly_salary=85000, currency="USD", overtime_rule="ca",
                                         created_by=SUPER2, created_at="2026-01-01T00:00:00+00:00"))
        db.add(models.NexusRole(email=SUPER, role="owner"))
        db.add(models.NexusRole(email=SUPER2, role="owner"))
        db.add(models.NexusGroup(id="g-pay", name="People And Pay", allowed_modules="hr:editor,hr_comp:editor"))
        db.add(models.NexusGroupMember(group_id="g-pay", email=PAYHR))
        # The Super Administrator acting as Pat, who holds People and Pay & Benefits.
        now = datetime.now(timezone.utc)
        db.add(models.ActAsSession(id="act-1", real_email=SUPER, target_email=PAYHR,
                                   started_at=now.strftime("%Y-%m-%dT%H:%M:%SZ"),
                                   expires_at=(now + timedelta(hours=1)).strftime("%Y-%m-%dT%H:%M:%SZ")))
        db.commit()
        db.close()
        self._clear()
        self.acting = {"X-Act-As-Session": "act-1"}
        self.as_(SUPER)

    def tearDown(self):
        auth.SKIP_AUTH = self._skip
        os.environ.pop("NEXUS_DEV_EMAIL", None)
        self._clear()

    def _clear(self):
        cache.module_grants.invalidate()
        auth._role_cache.clear()
        act_as._session_cache.clear()

    def as_(self, email):
        os.environ["NEXUS_DEV_EMAIL"] = email

    def _db(self):
        return database.SessionLocal()

    def _comp(self, eid="e-ben"):
        db = self._db()
        try:
            return dict(db.query(models.NexusEmployee).filter_by(id=eid).one().compensation or {})
        finally:
            db.close()

    def _history(self, email=BEN):
        db = self._db()
        try:
            return [(r.effective_date, r.pay_type, r.monthly_salary, r.hourly_rate, r.overtime_rule) for r in
                    db.query(models.PayrollRateHistory).filter_by(employee_email=email)
                    .order_by(models.PayrollRateHistory.effective_date).all()]
        finally:
            db.close()

    def _save(self, comp, eid="e-ben", **kw):
        return self.client.put(f"/hr/employees/{eid}/compensation", json={"compensation": comp}, **kw)


class PayIsNotOpenedThroughActAs(Base):
    def _refused(self, r):
        self.assertEqual(r.status_code, 403, r.text)
        self.assertEqual(r.json()["detail"], "Pay is not available while acting as someone.")

    def test_the_pay_routes_refuse_a_caller_acting_as_someone(self):
        h = self.acting
        self._refused(self.client.get("/hr/employees/e-ben/compensation", headers=h))
        self._refused(self._save({**ON_FILE, "benefits": []}, headers=h))
        self._refused(self.client.get("/hr/employees/e-ben/workers-comp", headers=h))
        self._refused(self.client.post("/hr/employees/e-ben/workers-comp", headers=h,
                                       json={"year": 2026, "ratePct": 1.5}))
        self.assertEqual(self._comp()["benefits"], [{"plan": "Gold"}])              # nothing was saved
        db = self._db()
        self.assertEqual(db.query(models.WorkersCompRate).count(), 0)
        db.close()

    def test_the_same_person_signed_in_as_themselves_gets_in(self):
        self.as_(PAYHR)
        self.assertEqual(self.client.get("/hr/employees/e-ben/compensation").status_code, 200)
        self.assertEqual(self._save({**ON_FILE, "benefits": []}).status_code, 200)
        self.assertEqual(self.client.get("/hr/employees/e-ben/workers-comp").status_code, 200)
        self.assertEqual(self.client.post("/hr/employees/e-ben/workers-comp",
                                          json={"year": 2026, "ratePct": 1.5}).status_code, 200)

    def test_your_own_pay_is_yours_under_act_as_too(self):
        db = self._db()
        try:
            acting = {"email": PAYHR, "real_email": SUPER, "acting_as": PAYHR, "level": 1}
            kw = {"min_level": 5, "module_id": "hr_comp"}
            self.assertTrue(own_pay.own_pay_locked(db, acting, SUPER, **kw))     # the real person's record
            self.assertTrue(own_pay.own_pay_locked(db, acting, PAYHR, **kw))     # the one acted as
            self.assertFalse(own_pay.own_pay_locked(db, acting, BEN, **kw))      # anyone else's
            self.assertFalse(own_pay.own_pay_locked(db, acting, "", **kw))       # a record with no address
            with self.assertRaises(HTTPException) as cm:
                own_pay.refuse_own_pay(db, acting, SUPER.upper(), **kw)
            self.assertEqual((cm.exception.status_code, cm.exception.detail), (403, own_pay.OWN_PAY))
            # Not acting: as before - your own record only.
            me = {"email": SUPER, "level": 5}
            self.assertTrue(own_pay.own_pay_locked(db, me, SUPER, **kw))
            self.assertFalse(own_pay.own_pay_locked(db, me, PAYHR, **kw))
        finally:
            db.close()


class PayOnFileLocks(Base):
    def _is_409(self, r):
        self.assertEqual(r.status_code, 409, r.text)
        self.assertEqual(r.json()["detail"], hr.PAY_ON_FILE)

    def test_basis_frequency_and_currency_lock_with_the_amount(self):
        before, rate_history = self._comp(), self._history()
        for key, value in (("payBasis", "hourly"), ("frequency", "biweekly"), ("currency", "INR"),
                           ("frequency", ""), ("base", "90000")):
            self._is_409(self._save({**ON_FILE, key: value}))
            self.assertEqual(self._comp(), before, key)                             # nothing was saved
        self.assertEqual(self._history(), rate_history)

    def test_everything_else_still_saves_and_a_key_left_out_keeps_its_stored_value(self):
        r = self._save({"base": "85000", "effectiveDate": "2026-01-01", "benefits": [{"plan": "Silver"}]})
        self.assertEqual(r.status_code, 200, r.text)
        comp = self._comp()
        self.assertEqual(comp["benefits"], [{"plan": "Silver"}])
        self.assertEqual((comp["payBasis"], comp["frequency"], comp["currency"]), ("salary", "monthly", "USD"))
        # The same values in other letters are the same values - and what is stored stays as it was.
        self.assertEqual(self._save({**ON_FILE, "currency": "usd", "payBasis": " Salary "}).status_code, 200)
        comp = self._comp()
        self.assertEqual((comp["payBasis"], comp["frequency"], comp["currency"]), ("salary", "monthly", "USD"))
        self.assertEqual(self._history(), [("2026-01-01", "fixed", 85000.0, 0.0, "ca")])   # the Time Sheet's rate too
        # 85000 and 85000.00 are one pay.
        self.assertEqual(self._save({**ON_FILE, "base": "85000.00"}).status_code, 200)

    def test_a_key_the_record_never_had_is_not_a_change(self):
        db = self._db()
        db.query(models.NexusEmployee).filter_by(id="e-ben").update(
            {"compensation": {"base": "85000", "payBasis": "salary", "currency": "USD"}})   # a salary with no frequency
        db.commit()
        db.close()
        # The screen leaves it out; an older build sends the default it drew.
        self.assertEqual(self._save({"base": "85000", "payBasis": "salary", "currency": "USD"}).status_code, 200)
        self.assertNotIn("frequency", self._comp())
        self.assertEqual(self._save({"base": "85000", "payBasis": "salary", "currency": "USD",
                                     "frequency": "monthly"}).status_code, 200)

    def test_pay_history_in_the_save_is_ignored(self):
        r = self._save({**ON_FILE, "history": [{"base": "1", "changedBy": "someone@else.test"}], "benefits": []})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self._comp()["history"], ON_FILE["history"])               # the stored one, untouched
        r = self._save({k: v for k, v in ON_FILE.items() if k != "history"})        # the screen sends none
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self._comp()["history"], ON_FILE["history"])
        self.assertEqual(self._save({**ON_FILE, "history": []}).status_code, 200)   # nor can it be emptied
        self.assertEqual(self._comp()["history"], ON_FILE["history"])

    def test_the_first_pay_is_still_typed_here(self):
        first = {"base": "30", "payBasis": "hourly", "frequency": "biweekly", "currency": "USD",
                 "effectiveDate": "12/01/2026", "history": [{"base": "999"}]}
        r = self._save(first, eid="e-new")
        self.assertEqual(r.status_code, 200, r.text)
        comp = self._comp("e-new")
        self.assertEqual((comp["base"], comp["payBasis"], comp["frequency"], comp["currency"], comp["effectiveDate"]),
                         ("30", "hourly", "biweekly", "USD", "2026-12-01"))
        self.assertEqual(comp["history"], [])                                       # never the one that was sent
        self.assertEqual(self._history(NEW), [("2026-12-01", "hourly", 0.0, 30.0, "ca")])
        # From here it is on file: the amount and the three keys are locked.
        self._is_409(self._save({**first, "payBasis": "salary"}, eid="e-new"))
        self._is_409(self._save({**first, "base": "31"}, eid="e-new"))

    def test_a_same_day_correction_corrects_that_days_row_in_place(self):
        # Pay on file: only what is not locked can still change the rate row -
        # the overtime rule - and the same effective date corrects its own row.
        r = self._save({**ON_FILE, "overtimeRule": "federal"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self._history(), [("2026-01-01", "fixed", 85000.0, 0.0, "federal")])


if __name__ == "__main__":
    unittest.main()
