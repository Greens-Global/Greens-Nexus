"""Compensation: the one-time import of pay history from before Nexus (Neil,
12/01/2026, decision 1 of the approved plan).

It writes the table every Time Sheet is priced from, so the test that matters
is `test_no_day_nexus_prices_changes`: every punch day and today read exactly
the rate they read before the import. The rest pin who may import, that a
person's rows go in whole or not at all, that a dry run writes nothing, and
that each refusal says what to fix.

Binds its own throwaway SQLite. Run ONE file per process:
    python -m pytest test_accounting_compensation_pay_import.py -q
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

import auth  # noqa: E402
import cache  # noqa: E402
import database  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402
from routers import hr, timeclock  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)

PAYROLL = "payroll.imp.test@greensglobal.com"     # accounting:full + hr_comp:editor - may import
OTHER = "other.imp.test@greensglobal.com"         # the same grants: somebody else who can set PAYROLL's pay
LEDGER = "ledger.imp.test@greensglobal.com"       # accounting:full only - reads the report, never writes pay
GROUP_P, GROUP_L = "grp-imp-test-pay", "grp-imp-test-ledger"
ANA, BEN, CAL, DEE = (f"{n}.imp.test@x.com" for n in ("ana", "ben", "cal", "dee"))
PEOPLE = (ANA, BEN, CAL, DEE, PAYROLL, OTHER)
URL = "/accounting/compensation/pay-history/import"


def _as(email):
    os.environ["NEXUS_DEV_EMAIL"] = email
    cache.module_grants.invalidate()


def row(employee, day, kind, rate):
    return {"employee": employee, "effectiveDate": day, "payType": kind, "rate": str(rate)}


class ImportTests(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(main.app)
        self._skip, auth.SKIP_AUTH = auth.SKIP_AUTH, True
        self._email = os.environ.get("NEXUS_DEV_EMAIL")
        self._cleanup()
        db = database.SessionLocal()
        try:
            db.add(models.NexusGroup(id=GROUP_P, name="Import Test Payroll", allowed_modules="accounting:full,hr_comp:editor"))
            db.add(models.NexusGroup(id=GROUP_L, name="Import Test Ledger", allowed_modules="accounting:full"))
            for em in (PAYROLL, OTHER):
                db.add(models.NexusGroupMember(group_id=GROUP_P, email=em))
            db.add(models.NexusGroupMember(group_id=GROUP_L, email=LEDGER))

            def person(email, first, code, created="2026-06-01T00:00:00"):
                db.add(models.NexusEmployee(id=f"emp-{email}", first_name=first, last_name="Imptest", work_email=email, employee_code=code,
                                            status="active", start_date="2019-03-04", created_at=created))

            def punch(email, day):
                db.add(models.TimePunch(id=str(uuid.uuid4()), employee_email=email, local_date=day, kind="in", at=f"{day}T16:00:00"))

            # Ana: "since always" 18.00, a raise to 19.50 from 10/15/2025, punches on both sides of it.
            person(ANA, "Ana", "E-8001")
            db.add(models.PayrollRate(employee_email=ANA, pay_type="hourly", hourly_rate=19.5, currency="USD", overtime_rule="ca"))
            db.add(models.PayrollRateHistory(id="h-ana-0", employee_email=ANA, effective_date="", pay_type="hourly", hourly_rate=18.0, overtime_rule="ca", created_at="2025-10-10T00:00:00"))
            db.add(models.PayrollRateHistory(id="h-ana-1", employee_email=ANA, effective_date="2025-10-15", pay_type="hourly", hourly_rate=19.5, overtime_rule="ca", created_at="2025-10-10T00:00:01"))
            for day in ("2025-03-03", "2025-10-14", "2025-10-15", "2026-11-20"):
                punch(ANA, day)
            # Ben: a salary and no history rows at all; first punch 01/05/2026.
            person(BEN, "Ben", "E-8002")
            db.add(models.PayrollRate(employee_email=BEN, pay_type="fixed", monthly_salary=5000.0, currency="USD", overtime_rule="federal"))
            punch(BEN, "2026-01-05")
            # Cal: in People with no pay at all.
            person(CAL, "Cal", "E-8003")
            # Dee: no punches, no history - only today's rate and the day her record was made.
            person(DEE, "Dee", "E-8004", created="2026-08-10T00:00:00")
            db.add(models.PayrollRate(employee_email=DEE, pay_type="hourly", hourly_rate=25.0, currency="USD", overtime_rule="ca"))
            # The importer's own record, with pay.
            person(PAYROLL, "Pat", "E-8005")
            db.add(models.PayrollRate(employee_email=PAYROLL, pay_type="hourly", hourly_rate=40.0, currency="USD"))
            db.commit()
        finally:
            db.close()
        _as(PAYROLL)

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
            db.query(models.NexusGroupMember).filter(models.NexusGroupMember.group_id.in_((GROUP_P, GROUP_L))).delete(synchronize_session=False)
            db.query(models.NexusGroup).filter(models.NexusGroup.id.in_((GROUP_P, GROUP_L))).delete(synchronize_session=False)
            db.query(models.TimePunch).filter(models.TimePunch.employee_email.in_(PEOPLE)).delete(synchronize_session=False)
            db.query(models.PayrollRateHistory).filter(models.PayrollRateHistory.employee_email.in_(PEOPLE)).delete(synchronize_session=False)
            db.query(models.PayrollRate).filter(models.PayrollRate.employee_email.in_(PEOPLE)).delete(synchronize_session=False)
            db.query(models.NexusEmployee).execution_options(include_deleted=True).filter(
                models.NexusEmployee.work_email.in_(PEOPLE)).delete(synchronize_session=False)
            db.commit()
        finally:
            db.close()

    def _post(self, rows, dry=True):
        return self.client.post(URL, json={"rows": rows, "dryRun": dry})

    def _history(self, email):
        db = database.SessionLocal()
        try:
            return [(h.effective_date, h.pay_type, h.hourly_rate or h.monthly_salary) for h in timeclock._rate_history(db, email)]
        finally:
            db.close()

    def _priced(self, email, days):
        db = database.SessionLocal()
        try:
            return {d: timeclock._rate_on(db, email, d) for d in days}
        finally:
            db.close()

    ANA_FILE = [row("E-8001", "03/04/2019", "Hourly", "15.00"), row("E-8001", "06/01/2022", "Hourly", "16.50"), row("E-8001", "01/01/2024", "Hourly", "18")]
    ANA_DAYS = ("2025-03-03", "2025-10-14", "2025-10-15", "2026-11-20", "2026-12-01")

    def test_no_day_nexus_prices_changes(self):
        before = self._priced(ANA, self.ANA_DAYS)
        r = self._post(self.ANA_FILE, dry=False)
        self.assertEqual(r.status_code, 200, r.text)
        body = r.json()
        self.assertEqual((body["imported"], body["people"], body["ready"], body["refused"]), (3, 1, 3, 0))
        self.assertEqual(self._priced(ANA, self.ANA_DAYS), before, "every punch day and today keep the rate they had")
        # "Since always" became the earliest entry, now dated; nothing was deleted.
        self.assertEqual(self._history(ANA), [("2019-03-04", "hourly", 15.0), ("2022-06-01", "hourly", 16.5), ("2024-01-01", "hourly", 18.0), ("2025-10-15", "hourly", 19.5)])
        db = database.SessionLocal()
        try:
            first = db.query(models.PayrollRateHistory).filter(models.PayrollRateHistory.id == "h-ana-0").first()
            self.assertEqual((first.effective_date, first.hourly_rate, first.created_by), ("2019-03-04", 15.0, PAYROLL))
            # Pay & Benefits lists the same four, newest first, each measured against the one before.
            ana = db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email == ANA).first()
            self.assertEqual([h["base"] for h in hr.rate_history_out(db, ana)], [19.5, 18.0, 16.5, 15.0])
        finally:
            db.close()

    def test_a_dry_run_writes_nothing(self):
        r = self._post(self.ANA_FILE)
        self.assertEqual(r.status_code, 200, r.text)
        body = r.json()
        self.assertEqual((body["dryRun"], body["imported"], body["ready"]), (True, 0, 3))
        self.assertTrue(all(x["ok"] and x["name"] == "Ana Imptest" for x in body["rows"]))
        self.assertEqual(self._history(ANA), [("", "hourly", 18.0), ("2025-10-15", "hourly", 19.5)])

    def test_the_last_rate_must_be_the_one_nexus_has(self):
        r = self._post([row("E-8001", "03/04/2019", "Hourly", "15"), row("E-8001", "01/01/2024", "Hourly", "17.25")], dry=False)
        body = r.json()
        self.assertEqual((body["imported"], body["refused"]), (0, 2))
        self.assertIn("must be the one Nexus has from 03/03/2025: 18.00 per hour", body["rows"][0]["reason"])
        self.assertIn("The file ends at 17.25 per hour", body["rows"][1]["reason"])
        self.assertEqual(self._history(ANA), [("", "hourly", 18.0), ("2025-10-15", "hourly", 19.5)])

    def test_a_day_nexus_already_has_is_refused(self):
        # 03/03/2025 is Ana's first punch: a change from then on belongs to Pay & Benefits.
        r = self._post([row("E-8001", "03/04/2019", "Hourly", "15"), row("E-8001", "03/03/2025", "Hourly", "18")], dry=False)
        body = r.json()
        self.assertEqual(body["imported"], 0)
        self.assertIn("Must be before 03/03/2025, the first day Nexus has on record for Ana Imptest", body["rows"][1]["reason"])
        self.assertIn("another row for Ana Imptest has to be fixed first", body["rows"][0]["reason"])

    def test_a_person_with_only_todays_rate(self):
        days = ("2026-01-05", "2026-12-01")
        before = self._priced(BEN, days)
        ok = [row(BEN, "2019-03-04", "Salary", "4,200"), row(BEN, "07/01/2023", "salary", "$5,000.00")]
        r = self._post(ok, dry=False)
        self.assertEqual(r.json()["imported"], 2, r.text)
        self.assertEqual(self._history(BEN), [("2019-03-04", "fixed", 4200.0), ("2023-07-01", "fixed", 5000.0)])
        after = self._priced(BEN, days)
        self.assertEqual(after, before)
        self.assertEqual(after["2026-01-05"]["overtimeRule"], "federal", "the rows carry the person's own overtime rule")
        # Dee has no punch: the day her record was made is the first day Nexus has for her.
        r = self._post([row("E-8004", "08/10/2026", "Hourly", "25")])
        self.assertIn("Must be before 08/10/2026", r.json()["rows"][0]["reason"])
        r = self._post([row("E-8004", "08/09/2026", "Hourly", "25"), row("E-8004", "05/01/2021", "Hourly", "20")])
        self.assertEqual(r.json()["ready"], 2)

    def test_each_refusal_says_what_to_fix_and_one_bad_row_holds_only_its_person(self):
        rows = [
            row("E-8001", "03/04/2019", "Hourly", "15"), row("E-8001", "01/01/2024", "Hourly", "18"),   # Ana: fine
            row("E-8002", "not a date", "Salary", "5000"), row("E-8002", "01/01/2020", "Salary", "5000"),  # Ben: one bad date
            row("E-0000", "01/01/2020", "Hourly", "20"), row("", "01/01/2020", "Hourly", "20"),
            row("E-8003", "01/01/2020", "Hourly", "20"),            # Cal: no pay in People
            row("E-8004", "01/01/2020", "Weekly", "20"), row("E-8004", "01/01/2021", "Hourly", "0"),
        ]
        body = self._post(rows, dry=False).json()
        reasons = [x["reason"] for x in body["rows"]]
        self.assertEqual((body["imported"], body["people"], body["ready"], body["refused"]), (2, 1, 2, 7))
        self.assertEqual(reasons[:2], ["", ""])
        self.assertEqual(reasons[2], "Effective Date must be a date, e.g. 03/15/2023.")
        self.assertEqual(reasons[3], "Not imported: another row for Ben Imptest has to be fixed first.")
        self.assertEqual(reasons[4], "Nobody in People has the employee ID or work email E-0000.")
        self.assertEqual(reasons[5], "No employee. Give the employee ID (E-0084) or the work email.")
        self.assertEqual(reasons[6], "Cal Imptest has no pay rate in People yet. Set today's pay on People > Pay & Benefits first.")
        self.assertEqual(reasons[7], "Pay Type must be Hourly or Salary.")
        self.assertEqual(reasons[8], "Rate must be a number above zero - the hourly rate, or the salary per month.")
        self.assertEqual(self._history(BEN), [], "Ben's good row waits for his bad one")
        self.assertEqual(len(self._history(ANA)), 3)
        dup = self._post([row("E-8004", "01/01/2020", "Hourly", "20"), row("E-8004", "2020-01-01", "Hourly", "25")]).json()
        self.assertTrue(all("the same Effective Date" in x["reason"] for x in dup["rows"]))

    def test_who_may_import(self):
        _as(LEDGER)   # reads the report, has no Pay & Benefits write
        self.assertEqual(self._post(self.ANA_FILE, dry=False).status_code, 403)
        self.assertEqual(self._history(ANA), [("", "hourly", 18.0), ("2025-10-15", "hourly", 19.5)])
        _as(PAYROLL)   # nobody sets their own pay while somebody else can
        mine = self._post([row(PAYROLL, "01/01/2020", "Hourly", "40")], dry=False).json()
        self.assertEqual(mine["imported"], 0)
        self.assertIn("can't change your own pay", mine["rows"][0]["reason"])
        self.assertEqual(self._post([], dry=True).status_code, 400)


if __name__ == "__main__":
    unittest.main()
