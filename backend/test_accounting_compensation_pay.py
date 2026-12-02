"""Compensation: hire date, tenure, the pay in force and every pay change
(Neil, 12/01/2026: "pull in employee rate history and tenure with the company
as well as current salary or pay details").

The read is the pay SETUP from People - PayrollRate and PayrollRateHistory
through Pay & Benefits' own history rule - under the report's own gate
(Accounting at Full, a fresh identity check, no entity limit). What these pin:
a rate is only compared with the same kind of pay in the same currency; the
pay "in force" is the timecard's rule; Annualized Base is hourly x 2,080 or
monthly x 12; nobody below Full reads any of it.

Binds its own throwaway SQLite. Run ONE file per process:
    python -m pytest test_accounting_compensation_pay.py -q
"""
import os
import tempfile
import unittest
import uuid

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

from fastapi.testclient import TestClient  # noqa: E402

import accounting_assumptions as A  # noqa: E402
import auth  # noqa: E402
import cache  # noqa: E402
import database  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402
from routers import hr  # noqa: E402
from routers.accounting_compensation import (CURRENCY_CHANGED, RULE_CHANGED, TYPE_CHANGED, _pay_sync, annual_base,  # noqa: E402
                                              pay_changes, pay_summary, tenure_months)

models.Base.metadata.create_all(bind=database.engine)

FULL = "full.pay.test@greensglobal.com"
VIEWER = "viewer.pay.test@greensglobal.com"
LIMITED = "limited.pay.test@greensglobal.com"
NOBODY = "nobody.pay.test@greensglobal.com"
GROUP_F, GROUP_V, ENTITY = "grp-pay-test-full", "grp-pay-test-viewer", "ent-pay-test"
RAISED, FLAT, SALARIED, GONE, BLANK = (f"{n}.pay.test@x.com" for n in ("raised", "flat", "salaried", "gone", "blank"))
PEOPLE = (RAISED, FLAT, SALARIED, GONE, BLANK)


def entry(day, basis, base, currency="USD", by="", at=""):
    return {"effectiveDate": day, "payBasis": basis, "base": base, "currency": currency, "changedBy": by, "changedAt": at}


def _as(email):
    os.environ["NEXUS_DEV_EMAIL"] = email
    cache.module_grants.invalidate()


class PureTests(unittest.TestCase):
    def test_a_change_is_measured_against_the_same_kind_of_pay(self):
        newest_first = [entry("2026-09-01", "salary", 4200), entry("2026-03-01", "salary", 4000),
                        entry("2025-10-15", "hourly", 19), entry("", "hourly", 18)]
        got = pay_changes(newest_first)
        self.assertEqual([e["effectiveDate"] for e in got], ["", "2025-10-15", "2026-03-01", "2026-09-01"], "oldest first")
        self.assertEqual((got[0]["change"], got[0]["note"]), (None, ""), "the first entry has nothing before it")
        self.assertEqual((got[1]["previous"], got[1]["change"], got[1]["pct"]), (18.0, 1.0, 5.56))
        self.assertEqual((got[2]["change"], got[2]["note"]), (None, TYPE_CHANGED), "an hourly rate is never compared with a salary")
        self.assertEqual((got[3]["change"], got[3]["pct"]), (200.0, 5.0))

    def test_currency_and_overtime_rule_changes_are_named_not_measured(self):
        got = pay_changes([entry("2026-06-01", "salary", 90000, "INR"), entry("2026-02-01", "salary", 1100), entry("2026-01-01", "salary", 1100)])
        self.assertEqual(got[1]["note"], RULE_CHANGED, "same pay on a new row: only the overtime rule moved")
        self.assertEqual((got[2]["change"], got[2]["note"]), (None, CURRENCY_CHANGED), "rupees are never compared with dollars")

    def test_a_cut_is_negative_and_a_zero_start_has_no_percent(self):
        got = pay_changes([entry("2026-05-01", "hourly", 20), entry("2026-01-01", "hourly", 22), entry("", "hourly", 0)])
        self.assertEqual((got[1]["change"], got[1]["pct"]), (22.0, None))
        self.assertEqual((got[2]["change"], got[2]["pct"]), (-2.0, -9.09))

    def test_annual_base(self):
        self.assertEqual(A.COMP_ANNUAL_HOURS, 2080)
        self.assertEqual(annual_base("hourly", 25), 52000.0)
        self.assertEqual(annual_base("salary", 6500), 78000.0)
        self.assertEqual(annual_base("", 0), 0.0)

    def test_summary_is_the_pay_in_force_today(self):
        changes = pay_changes([entry("2027-01-01", "hourly", 21), entry("2026-06-10", "hourly", 20), entry("2025-10-15", "hourly", 19), entry("", "hourly", 18)])
        got = pay_summary(changes, "2026-12-01")
        self.assertEqual((got["payType"], got["rate"], got["rateEffective"], got["annualBase"]), ("hourly", 20.0, "2026-06-10", 41600.0))
        self.assertEqual(got["lastChange"]["effectiveDate"], "2026-06-10")
        self.assertEqual((got["lastChange"]["previous"], got["lastChange"]["rate"], got["lastChange"]["change"]), (19.0, 20.0, 1.0))
        self.assertEqual(got["monthsSinceChange"], 5, "06/10 to 12/01 is five whole months")
        self.assertEqual((got["upcoming"]["effectiveDate"], got["upcoming"]["rate"]), ("2027-01-01", 21.0), "a raise already entered for later")

    def test_summary_edges(self):
        none = pay_summary([], "2026-12-01")
        self.assertEqual((none["rate"], none["lastChange"], none["upcoming"]), (0.0, None, None))
        only = pay_summary(pay_changes([entry("", "salary", 5000)]), "2026-12-01")
        self.assertEqual((only["rate"], only["rateEffective"], only["lastChange"], only["monthsSinceChange"]), (5000.0, "", None, None))
        # The timecard prices a person whose only entry is still ahead at that entry (timeclock._rate_on).
        ahead = pay_summary(pay_changes([entry("2027-02-01", "hourly", 30)]), "2026-12-01")
        self.assertEqual((ahead["rate"], ahead["upcoming"]), (30.0, None))
        # An overtime-rule row is not a pay change: the last change stays the raise before it.
        ruled = pay_summary(pay_changes([entry("2026-08-01", "hourly", 20), entry("2026-03-01", "hourly", 20), entry("", "hourly", 18)]), "2026-12-01")
        self.assertEqual(ruled["lastChange"]["effectiveDate"], "2026-03-01")

    def test_tenure(self):
        self.assertEqual(tenure_months("2024-12-01", "2026-12-01"), 24)
        self.assertEqual(tenure_months("2024-12-02", "2026-12-01"), 23, "the day of the month has not come yet")
        self.assertIsNone(tenure_months("", "2026-12-01"))
        self.assertIsNone(tenure_months("2027-01-04", "2026-12-01"), "has not started")


class StoreTests(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(main.app)
        self._skip, auth.SKIP_AUTH = auth.SKIP_AUTH, True
        self._email = os.environ.get("NEXUS_DEV_EMAIL")
        self._cleanup()
        db = database.SessionLocal()
        try:
            db.add(models.NexusGroup(id=GROUP_F, name="Pay Test Full", allowed_modules="accounting:full"))
            db.add(models.NexusGroup(id=GROUP_V, name="Pay Test Viewers", allowed_modules="accounting:viewer"))
            db.add(models.NexusGroupMember(group_id=GROUP_F, email=FULL))
            db.add(models.NexusGroupMember(group_id=GROUP_F, email=LIMITED))
            db.add(models.NexusGroupMember(group_id=GROUP_V, email=VIEWER))
            db.add(models.NexusAccessScope(id=str(uuid.uuid4()), email=LIMITED, module_id="accounting", scope_type="ledger", scope_id="15000"))
            db.add(models.HrEntity(id=ENTITY, name="Pay Test Company"))

            def person(email, first, **kw):
                db.add(models.NexusEmployee(id=f"emp-{email}", first_name=first, last_name="Paytest", work_email=email, company=ENTITY,
                                            department="Storage", job_title="Site Manager", **{"status": "active", **kw}))

            def rate(email, **kw):
                db.add(models.PayrollRate(employee_email=email, **kw))

            def change(email, day, at, by="", **kw):
                db.add(models.PayrollRateHistory(id=str(uuid.uuid4()), employee_email=email, effective_date=day, created_at=at, created_by=by, **kw))

            # Two dated raises after the "since always" row; the newest was entered by FLAT.
            person(RAISED, "Raised", employee_code="E-9001", start_date="2023-04-17", employment_type="full_time")
            rate(RAISED, pay_type="hourly", hourly_rate=21.0, currency="USD")
            change(RAISED, "", "2025-10-10T00:00:00", pay_type="hourly", hourly_rate=18.0)
            change(RAISED, "2025-10-15", "2025-10-10T00:00:01", pay_type="hourly", hourly_rate=19.5)
            change(RAISED, "2026-07-01", "2026-06-20T00:00:00", by=FLAT, pay_type="hourly", hourly_rate=21.0)
            # A rate and no history rows: Pay & Benefits shows it as "since always".
            person(FLAT, "Flat", employee_code="E-9002", start_date="2026-02-02", employment_type="part_time")
            rate(FLAT, pay_type="hourly", hourly_rate=17.5, currency="USD")
            # Monthly salary in rupees, no start date.
            person(SALARIED, "Salaried", employee_code="GG-901", employment_type="contractor")
            rate(SALARIED, pay_type="fixed", monthly_salary=90000.0, currency="INR")
            # Left the company: no tenure, never a gap.
            person(GONE, "Gone", employee_code="E-9003", start_date="2020-01-06", status="offboarded")
            rate(GONE, pay_type="hourly", hourly_rate=16.0, currency="USD")
            # Active with no pay setup at all.
            person(BLANK, "Blank", employee_code="E-9004", start_date="2026-11-02")
            db.commit()
        finally:
            db.close()
        cache.module_grants.invalidate()

    def tearDown(self):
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
            db.query(models.NexusGroupMember).filter(models.NexusGroupMember.group_id.in_((GROUP_F, GROUP_V))).delete(synchronize_session=False)
            db.query(models.NexusGroup).filter(models.NexusGroup.id.in_((GROUP_F, GROUP_V))).delete(synchronize_session=False)
            db.query(models.NexusAccessScope).filter(models.NexusAccessScope.email == LIMITED).delete(synchronize_session=False)
            db.query(models.PayrollRateHistory).filter(models.PayrollRateHistory.employee_email.in_(PEOPLE)).delete(synchronize_session=False)
            db.query(models.PayrollRate).filter(models.PayrollRate.employee_email.in_(PEOPLE)).delete(synchronize_session=False)
            db.query(models.NexusEmployee).execution_options(include_deleted=True).filter(
                models.NexusEmployee.work_email.in_(PEOPLE)).delete(synchronize_session=False)
            db.query(models.HrEntity).filter(models.HrEntity.id == ENTITY).delete(synchronize_session=False)
            db.commit()
        finally:
            db.close()

    def _pay(self, today="2026-12-01"):
        db = database.SessionLocal()
        try:
            out = _pay_sync(db, today)
        finally:
            db.close()
        return out, {p["email"]: p for p in out["people"]}

    def test_each_person_carries_tenure_pay_and_history(self):
        out, by = self._pay()
        self.assertEqual((out["asOf"], out["annualHours"], out["historyFrom"]), ("2026-12-01", 2080, "2025-10-15"))
        r = by[RAISED]
        self.assertEqual((r["code"], r["companyName"], r["employmentType"], r["startDate"], r["tenureMonths"]),
                         ("E-9001", "Pay Test Company", "full_time", "2023-04-17", 43))
        self.assertEqual((r["payType"], r["rate"], r["currency"], r["rateEffective"], r["annualBase"]), ("hourly", 21.0, "USD", "2026-07-01", 43680.0))
        self.assertEqual((r["lastChange"]["previous"], r["lastChange"]["change"], r["lastChange"]["pct"], r["monthsSinceChange"]), (19.5, 1.5, 7.69, 5))
        self.assertEqual([h["effectiveDate"] for h in r["history"]], ["2026-07-01", "2025-10-15", ""], "newest first, as Pay & Benefits lists it")
        self.assertEqual(r["history"][0]["changedBy"], "Flat Paytest", "a name, never a raw email")

    def test_a_rate_with_no_history_is_one_since_always_entry(self):
        _out, by = self._pay()
        f = by[FLAT]
        self.assertEqual((f["rate"], f["rateEffective"], f["lastChange"], f["monthsSinceChange"], f["tenureMonths"]), (17.5, "", None, None, 9))
        self.assertEqual(len(f["history"]), 1)

    def test_salary_is_annualized_by_twelve_in_its_own_currency(self):
        _out, by = self._pay()
        s = by[SALARIED]
        self.assertEqual((s["payType"], s["rate"], s["currency"], s["annualBase"], s["startDate"], s["tenureMonths"]),
                         ("salary", 90000.0, "INR", 1080000.0, "", None))

    def test_gaps_name_only_people_working_here_today(self):
        out, by = self._pay()
        mine = lambda names: [n for n in names if n.endswith("Paytest")]   # noqa: E731 - other files' people may share the database
        self.assertEqual(mine(out["gaps"]["noStartDate"]), ["Salaried Paytest"])
        self.assertEqual(mine(out["gaps"]["noRate"]), ["Blank Paytest"])
        self.assertEqual((by[GONE]["active"], by[GONE]["tenureMonths"], by[GONE]["rate"]), (False, None, 16.0), "a leaver keeps the pay on record and has no tenure")
        self.assertEqual((by[BLANK]["rate"], by[BLANK]["history"]), (0.0, []))

    def test_pay_and_benefits_history_is_unchanged(self):
        db = database.SessionLocal()
        try:
            raised = db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email == RAISED).first()
            flat = db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email == FLAT).first()
            blank = db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email == BLANK).first()
            got = hr.rate_history_out(db, raised)
            self.assertEqual([(h["effectiveDate"], h["base"], h["payBasis"]) for h in got],
                             [("2026-07-01", 21.0, "hourly"), ("2025-10-15", 19.5, "hourly"), ("", 18.0, "hourly")])
            self.assertTrue(all(h["id"] for h in got))
            only = hr.rate_history_out(db, flat)
            self.assertEqual([(h["id"], h["effectiveDate"], h["base"]) for h in only], [("", "", 17.5)])
            self.assertEqual(hr.rate_history_out(db, blank), [])
        finally:
            db.close()

    def test_only_the_full_level_with_no_entity_limit_reads_pay(self):
        for who in (VIEWER, NOBODY, LIMITED):
            _as(who)
            self.assertEqual(self.client.get("/accounting/compensation/pay").status_code, 403, who)
        _as(FULL)
        r = self.client.get("/accounting/compensation/pay")
        self.assertEqual(r.status_code, 200, r.text)
        body = r.json()
        self.assertEqual(body["annualHours"], 2080)
        self.assertIn(RAISED, {p["email"] for p in body["people"]})


if __name__ == "__main__":
    unittest.main()
