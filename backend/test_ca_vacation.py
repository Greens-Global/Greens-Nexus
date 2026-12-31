"""California vacation 2027 (Neil, 12/29/2026) - ca_vacation.py.

Neil's 28 tests (his correction of the same day: hours WORKED earn), each through the real path: punches, the Time Sheet, HR's
finalize row, the ledger. Prints expected and actual:
    python -m pytest test_ca_vacation.py -q -s
Binds its own throwaway SQLite. Run ONE file per process.
"""
import os
import tempfile
import unittest
import uuid
from datetime import date, datetime, timedelta
from fractions import Fraction
from unittest.mock import patch

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

from fastapi.testclient import TestClient  # noqa: E402
from sqlalchemy.exc import DatabaseError  # noqa: E402

import auth  # noqa: E402
import ca_vacation as cav  # noqa: E402
import cache  # noqa: E402
import database  # noqa: E402
import leave_balances as lb  # noqa: E402
import leave_year_end as lye  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402

E = "cav.emp@greensglobal.com"
BOSS = "cav.boss@greensglobal.com"
# The rates QuickBooks can hold (Neil, 12/30/2026): whole seconds an hour,
# whole minutes a paycheck for exempt people. His 28 results moved with them.
QB40, QB80, EX80 = 69 / 3600, 138 / 3600, 185 / 60
P1 = date(2027, 2, 7)              # the first pay period wholly after 02/01/2027
HIRED = {"first": "2026-09-01", "A": "2025-06-01", "B": "2023-06-01", "C": "2020-06-01"}


def d(n, day=0):
    """Day `day` of the n-th pay period."""
    return P1 + timedelta(days=14 * n + day)


class Base(unittest.TestCase):
    effective = P1.isoformat()

    @classmethod
    def setUpClass(cls):
        assert os.path.abspath(database.engine.url.database) == os.path.abspath(_tmp_db.name)
        models.Base.metadata.create_all(bind=database.engine)
        main._run_migrations()     # the triggers that make a sealed row permanent
        cls.client = TestClient(main.app)

    def setUp(self):
        self._skip, auth.SKIP_AUTH = auth.SKIP_AUTH, True
        os.environ["NEXUS_DEV_EMAIL"] = BOSS
        with database.engine.begin() as c:      # a permanent row can only go with its table
            c.exec_driver_sql("DROP TABLE leave_ledger")
        models.LeaveLedgerEntry.__table__.create(database.engine)
        main._run_migrations()
        self.db = db = database.SessionLocal()
        for m in (models.TimePunch, models.PayrollRate, models.PayrollRateHistory, models.TimeApproval,
                  models.NexusSetting, models.TimeOffRequest, models.HrCompanyHoliday, models.VacationWaiver, models.VacationPeriodHours,
                  models.HrLifeEvent, models.NexusRole):
            db.query(m).delete(synchronize_session=False)
        db.query(models.NexusEmployee).execution_options(include_deleted=True).delete(synchronize_session=False)
        db.add(models.NexusEmployee(id="emp-boss", first_name="Hana", work_email=BOSS, status="active", deleted_at=""))
        db.add(models.NexusRole(email=BOSS, role="owner"))
        lb.set_cutover(db, "2026-10-17", BOSS)
        # Neil's tests are one whole pay period, so the policy starts with one.
        cav.save_config(db, {**cav.TEMPLATE, "effectiveDate": self.effective}, BOSS, "2026-12-29")
        db.commit()
        cache.module_grants.invalidate()

    def tearDown(self):
        self.db.close()
        auth.SKIP_AUTH = self._skip

    # ── a person and their time ──
    def person(self, level="A", start="", exempt=False, opening=0.0, salary=104000, **kw):
        self.emp = models.NexusEmployee(**{**dict(
            id="emp-cav", first_name="Alex", last_name="Test", work_email=E, status="active", deleted_at="",
            start_date=start or HIRED[level], employment_type="full_time", country="US", state="CA"), **kw})
        self.db.add(self.emp)
        self.db.add(models.PayrollRate(employee_email=E, pay_type="fixed" if exempt else "hourly", hourly_rate=0 if exempt else 30,
                                       monthly_salary=salary / 12 if exempt else 0, overtime_rule="ca", currency="USD"))
        if exempt:
            cav.set_class(self.emp, "exempt", True, "", BOSS, "payroll")
        if opening:
            self.db.flush()
            lb.add_entry(self.db, E, "vacation", opening, "opening", "2026-10-17", "import", BOSS)
        self.db.commit()

    def punch(self, day, hours, cat="", at=8):
        for kind, h in (("in", at), ("out", at + hours)):
            t = datetime(day.year, day.month, day.day) + timedelta(hours=h + 8)
            self.db.add(models.TimePunch(id=str(uuid.uuid4()), employee_email=E, kind=kind, at=t.strftime("%Y-%m-%dT%H:%M:%S"),
                                         local_date=day.isoformat(), tz_offset_min=480, voided=0, source="web",
                                         created_at="x", geo_status="", category=cat if kind == "in" else ""))

    def work(self, n=0, days=10, vacation=0, ot=0):
        """`days` 8-hour weekdays of the n-th period, the first ones vacation."""
        wk = [d(n, i) for i in range(14) if d(n, i).weekday() < 5][:days]
        for i, day in enumerate(wk):
            self.punch(day, 8 + ot / len(wk), "Vacation" if i < vacation / 8 else "")
        self.finalize(n)

    def finalize(self, n=0):
        row = models.TimeApproval(id=str(uuid.uuid4()), employee_email=E, period_start=d(n).isoformat(),
                                  period_end=d(n, 13).isoformat(), approved_by=BOSS, kind="final", revoked=0, note="")
        self.db.add(row)
        self.db.commit()
        return row

    def sync(self, n=0):
        """The day after the n-th period ends."""
        got = cav.sync(self.db, E, "test", today=d(n + 1))
        self.db.commit()
        return got

    def balance(self):
        return sum(r.hours for r in self.db.query(models.LeaveLedgerEntry).filter_by(employee_email=E, bucket="vacation"))

    def st(self, n=0, **kw):
        return cav.statement(self.db, E, d(n + 1), **kw)

    def leave_on(self, day):
        self.db.add(models.HrLifeEvent(id="ev", employee_id="emp-cav", kind="separation", apply_status="applied",
                                       effective_date=day.isoformat(), inputs={"exit_type": "resignation"}, created_at="x"))
        self.db.commit()

    def off(self, first, last, kind="vacation", st="", et=""):
        self.db.add(models.TimeOffRequest(id=str(uuid.uuid4()), employee_email=E, type=kind, status="approved",
                                          start_date=first.isoformat(), end_date=last.isoformat(), start_time=st, end_time=et))
        self.db.commit()

    def waive(self, start, end=""):
        self.db.add(models.VacationWaiver(id=str(uuid.uuid4()), employee_email=E, starts_on=start.isoformat(),
                                          ends_on=end and end.isoformat(), reason="busy"))
        self.db.commit()

    def check(self, no, what, expected, actual=None):
        actual = f"{self.balance() + 0:.4f}" if actual is None else actual
        print(f"\n  {no:>2}. {what:<58} expected {expected:>10}  actual {actual:>10}", end="")
        self.assertEqual(actual, expected, f"test {no}")


class NeilsTests(Base):
    """The 28, by number."""

    def one(self, no, what, expected, level, opening=0.0, vacation=0, ot=0, exempt=False):
        self.person(level, opening=opening, exempt=exempt)
        if not exempt:
            self.work(vacation=vacation, ot=ot)
        self.sync()
        self.check(no, what, expected)

    def test_01(self): self.one(1, "First year, normal", "0.0000", "first")
    def test_02(self): self.one(2, "First year, exempt", "0.0000", "first", exempt=True)

    def test_03(self):
        self.person(start="2026-04-01")
        self.work()
        self.leave_on(date(2027, 3, 1))
        self.sync(1)
        self.check(3, "First year, leaves after 11 months, paid", "0.00", str(cav.payout(self.balance(), 30)))

    def test_04(self):
        self.person(start="2026-02-14")      # the period's second Sunday
        self.work()
        self.sync()
        self.check(4, "First year to A, 40 hours before and 40 after", "0.7667")

    def test_05(self): self.one(5, "A, normal", "1.5333", "A")
    def test_06(self): self.one(6, "B, normal", "3.0667", "B")
    def test_07(self): self.one(7, "C, normal", "4.6222", "C")
    def test_08(self): self.one(8, "B, plus overtime hours", "3.0667", "B", ot=15)

    def many(self, no, what, start, expected):
        self.person(start=start)
        for n in range(39):
            self.work(n)
        self.sync(38)
        self.check(no, f"{what}, 39 periods in a row", expected)

    # Hired so that no anniversary falls inside the 39 periods.
    def test_09(self): self.many(9, "A", "2026-02-07", "59.8000")
    def test_10(self): self.many(10, "B", "2024-02-07", "119.6000")
    def test_11(self): self.many(11, "C", HIRED["C"], "180.0000")
    def test_12(self): self.one(12, "A, close to cap", "60.0000", "A", 59)
    def test_13(self): self.one(13, "B, at cap", "120.0000", "B", 120)
    def test_14(self): self.one(14, "B, at cap, uses 8 vacation hours, works 72", "114.7600", "B", 120, vacation=8)
    def test_15(self): self.one(15, "B, over cap at launch", "150.0000", "B", 150)
    def test_16(self): self.one(16, "B, over cap at launch, uses 40, works 40", "111.5333", "B", 150, vacation=40)

    def test_17_and_18(self):
        self.person("B", opening=120)
        self.waive(d(0, 13), d(0, 13))       # one day of the period is enough
        self.work()
        self.sync()
        self.check(17, "B, at cap, waiver active", "123.0667")
        self.work(1)
        self.sync(1)
        self.check(18, "B, the next period, waiver ended", "123.0667")

    def test_19(self):
        self.person(start="2024-02-07", opening=60)
        self.work()
        self.sync()
        self.check(19, "A to B, first full period in B", "63.0667")

    def test_20(self):
        self.person(start="2024-02-14", opening=30)
        self.work()
        self.sync()
        self.check(20, "A to B, 40 hours before and 40 after", "32.3000")

    def test_21(self):
        self.person("A", opening=49)
        self.work()
        self.work(1)
        self.sync(1)
        ps = self.st(1)["periods"]
        self.check(21, "A, crosses 50", "50.5333", f"{float(next(p for p in ps if p['start'] == '2027-02-07')['closing']):.4f}")
        self.assertEqual([c for p in ps for c in p["crossed"]], ["warning"])      # one, not one a period

    def test_22(self):
        self.person("B", opening=95)
        self.assertEqual(cav.sync(self.db, E, today=date(2028, 1, 20)), 0)
        self.assertEqual(lye.plan(self.db, E, today=date(2028, 1, 20))["buckets"]["vacation"]["expired"], 0)
        self.check(22, "B, December 31 to January 1, no hours paid", "95.0000")

    def test_23(self):
        self.person("B", exempt=True)
        for i in range(14):
            if d(0, i).weekday() < 5:
                self.punch(d(0, i), 10)
        self.finalize()
        self.sync()
        self.check(23, "B, exempt, works 100 hours", "3.0833")

    def test_24(self):
        self.person("C", opening=50, exempt=True)
        self.off(d(0, 3), d(0, 3), st="14:00", et="17:00")
        self.sync()
        self.check(24, "C, exempt, leaves 3 hours early", "51.6167")

    def test_25(self):
        self.person("B", exempt=True)
        self.off(d(0, 1), d(0, 5), kind="Unpaid")
        self.sync()
        self.check(25, "B, exempt, half the period unpaid leave", "1.5417")

    def test_28(self):
        """The holiday is on the company calendar and not worked."""
        self.person("B", company="co1")
        wk = [d(0, i) for i in range(14) if d(0, i).weekday() < 5]
        for day in wk[2:]:
            self.punch(day, 8)
        self.punch(wk[0], 8, "Sick Day")
        self.db.add(models.HrCompanyHoliday(id="hol", date=wk[1].isoformat(), name="Holiday", company_id="co1"))
        self.finalize()
        self.sync()
        self.check(28, "B, works 64, plus 8 holiday and 8 sick hours", "2.4533")

    def test_26(self):
        self.person("B", opening=115)
        self.work(days=5)
        self.leave_on(d(0, 5))
        self.sync()
        self.check(26, "B, leaves after 40 regular hours", "116.5333")
        self.check(26, "   paid at $30", "3496.00", str(cav.payout(self.balance(), 30)))

    def test_27(self):
        self.person("C", opening=120, exempt=True)
        self.check(27, "C, exempt, $104,000, leaves with 120 hours, paid", "6000.00",
                   str(cav.payout(self.balance(), Fraction(104000, 2080))))


class RuleTests(Base):
    """The rules around the 28."""
    effective = "2027-02-01"

    def rows(self):
        return (self.db.query(models.LeaveLedgerEntry).filter_by(employee_email=E, bucket="vacation")
                .order_by(models.LeaveLedgerEntry.created_at).all())

    def test_the_period_that_holds_the_effective_date(self):
        """01/24 - 02/06: the old rules through 01/31, the new ones after,
        no day twice. Overtime counts under neither."""
        self.person("B")
        self.work(-1)
        final = self.db.query(models.TimeApproval).one()
        lb.record_period(self.db, E, final.period_start, final.period_end, final.id, BOSS)
        self.db.commit()
        self.sync(-1)
        old, new = [r for r in self.rows() if not r.sealed], [r for r in self.rows() if r.sealed]
        self.assertAlmostEqual(sum(r.hours for r in old), 40 * QB80, 3)
        self.assertAlmostEqual(sum(r.hours for r in new), 40 * QB80, 6)
        self.assertTrue(all(r.effective_date < "2027-02-01" for r in old))

    def test_a_sheet_finalized_under_the_old_rules_is_not_counted_twice(self):
        self.person("B", state="TX", location="Austin, TX")
        self.work()
        final = self.db.query(models.TimeApproval).one()
        lb.record_period(self.db, E, final.period_start, final.period_end, final.id, BOSS)
        self.db.commit()
        self.emp.state = "CA"
        self.sync()
        self.assertAlmostEqual(self.balance(), 80 * QB80, 6)
        self.assertTrue(all(r.sealed for r in self.rows()))

    def test_only_california_full_time_employees(self):
        for kw in ({"state": "TX"}, {"country": "IN", "state": ""}, {"employment_type": "contractor"}, {"employment_type": "part_time"}):
            with self.subTest(**kw):
                self.setUp()
                self.person("B", **kw)
                self.work()
                self.assertEqual(self.sync(), 0)

    def test_how_they_sign_in_does_not_matter(self):
        """Neil, 12/31/2026: "it doesn't matter that they are external"."""
        for kind in ("guest", "external"):
            with self.subTest(kind):
                self.setUp()
                self.person("B", identity_type=kind)
                self.work()
                self.sync()
                self.assertAlmostEqual(self.balance(), 80 * QB80, 6)
        self.setUp()
        self.person("B", identity_type="guest", employment_type="contractor")
        self.work()
        self.assertEqual(self.sync(), 0)

    def test_a_guest_first_written_down_as_not_california_loses_nothing(self):
        self.person("B", identity_type="guest")
        cav.set_class(self.emp, "ca", False, "", "system")            # what the first days of 2027 recorded
        self.db.commit()
        self.work()
        self.sync()
        self.assertAlmostEqual(self.balance(), 80 * QB80, 6)          # from the first day, not from the fix
        # A real move is still a change from that day on.
        self.setUp()
        self.person("B", identity_type="guest", state="TX")
        self.work()
        self.sync()
        self.emp.state = "CA"
        self.assertEqual(self.sync(), 0)

    def test_nothing_runs_until_a_policy_is_saved(self):
        lb._put_setting(self.db, cav.KEY, "[]", BOSS)
        self.person("B")
        self.work()
        self.assertEqual(self.sync(), 0)
        final = self.db.query(models.TimeApproval).one()
        got = lb.period_entries(self.db, E, final.period_start, final.period_end)
        self.assertEqual([(e["kind"], e["hours"]) for e in got], [("accrual", 3.0667)])

    def test_sick_time_stays_on_the_old_ledger(self):
        self.person("B")
        self.punch(d(0, 1), 8, "Sick Day")
        final = self.finalize()
        lb.record_period(self.db, E, final.period_start, final.period_end, final.id, BOSS)
        self.db.commit()
        self.sync()
        sick = self.db.query(models.LeaveLedgerEntry).filter_by(employee_email=E, bucket="sick").one()
        self.assertEqual((sick.hours, sick.sealed), (-8.0, 0))
        self.assertEqual(self.balance(), 0)      # sick hours are not worked, so they earn nothing

    def test_running_again_adds_nothing(self):
        self.person("B", opening=10)
        self.work()
        self.assertEqual(self.sync(), 1)
        self.assertEqual(self.sync(), 0)

    def test_a_corrected_sheet_recalculates_forward_and_keeps_every_row(self):
        """At the cap in the 2nd period; 8 vacation hours turn up in the 1st."""
        self.person("B", opening=120)
        first = [d(0, i) for i in range(14) if d(0, i).weekday() < 5]
        for day in first:
            self.punch(day, 8)
        row = self.finalize()
        self.work(1)
        self.sync(1)
        self.assertAlmostEqual(self.balance(), 120, 6)
        row.revoked = 1
        self.db.commit()
        self.assertEqual(self.sync(1), 0)         # unlocked: what it posted stands
        self.db.query(models.TimePunch).filter_by(local_date=first[0].isoformat(), kind="in").one().category = "Vacation"
        self.finalize()
        before = [r.id for r in self.rows()]
        self.sync(1)
        self.assertAlmostEqual(self.balance(), 112 + (72 + 80) * QB80, 6)
        self.assertEqual([r.id for r in self.rows()][:len(before)], before)

    def test_a_corrected_hire_date(self):
        self.person("A")
        self.work()
        self.sync()
        self.emp.start_date = HIRED["B"]
        self.sync()
        self.assertAlmostEqual(self.balance(), 80 * QB80, 6)
        self.assertIn("Correction", self.rows()[-1].note)

    def test_a_posted_row_cannot_be_changed_or_deleted(self):
        self.person("B")
        self.work()
        self.sync()
        rid = self.rows()[0].id
        q = self.db.query(models.LeaveLedgerEntry).filter_by(id=rid)
        for change in (lambda: q.update({"hours": 99}), lambda: q.delete()):
            with self.assertRaises(DatabaseError):
                change()
            self.db.rollback()
        self.assertEqual(self.balance() > 3, True)

    def test_leaving_full_time_stops_earning_and_keeps_the_balance(self):
        self.person("B", opening=20)
        self.work()
        self.sync()
        self.emp.employment_type = "part_time"
        self.db.commit()
        cav.sync(self.db, E, today=d(1))
        self.work(1)
        self.sync(1)
        self.assertAlmostEqual(self.balance(), 20 + 80 * QB80, 6)

    def test_a_salary_with_no_exempt_answer_waits(self):
        self.person("B", exempt=True)
        self.emp.vacation_class = []
        self.db.commit()
        self.assertEqual(self.sync(), 0)
        self.assertEqual(self.st()["missing"], "exempt")
        r = [p for p in cav.readiness(self.db) if p["email"] == E][0]
        self.assertEqual(r["missing"], ["exempt"])

    def test_an_overtime_rule_that_would_count_overtime_is_listed(self):
        self.person("B")
        self.db.query(models.PayrollRate).one().overtime_rule = "none"
        self.db.commit()
        r = [p for p in cav.readiness(self.db) if p["email"] == E][0]
        self.assertEqual(r["missing"], ["overtimeRule"])

    def test_a_salaried_non_exempt_person_earns_on_regular_hours_only(self):
        self.person("B", exempt=True)
        self.emp.vacation_class = []
        cav.set_class(self.emp, "exempt", False, "", BOSS, "payroll")
        self.work(ot=15)
        self.sync()
        self.assertAlmostEqual(self.balance(), 80 * QB80, 6)

    def test_hr_adds_hours_for_leave_the_law_counts(self):
        self.person("B")
        self.work(days=9)
        self.sync()
        body = {"email": E, "date": d(0, 12).isoformat(), "hours": 8, "note": "bone marrow donor"}
        with patch.object(lb, "_today", lambda *_a, **_k: d(1)):
            for bad in ({"note": " "}, {"hours": 80}, {"date": "2027-01-15"}, {"date": "soon"}):
                self.assertEqual(self.client.post("/leave-balances/ca-vacation/hours", json={**body, **bad}).status_code, 400, bad)
            self.assertAlmostEqual(self.balance(), 72 * QB80, 6)
            ok = self.client.post("/leave-balances/ca-vacation/hours", json=body)
            self.assertEqual(ok.status_code, 200, ok.text)
            self.db.expire_all()
            self.assertAlmostEqual(self.balance(), 80 * QB80, 6)
            self.client.post("/leave-balances/ca-vacation/hours", json={**body, "hours": -8, "note": "wrong person"})
            self.db.expire_all()
            self.assertAlmostEqual(self.balance(), 72 * QB80, 6)
            self.client.put("/leave-balances/ca-vacation/exempt", json={"email": E, "exempt": True, "note": "payroll"})
            self.assertEqual(self.client.post("/leave-balances/ca-vacation/hours", json=body).status_code, 400)

    def test_the_forty_hour_schedule_decides(self):
        """Full Time means 40 hours until HR says otherwise, from a date."""
        self.person("B")
        self.work()
        self.work(1)
        body = {"email": E, "forty_hours": False, "from_date": d(1).isoformat(), "note": "32 hours a week"}
        with patch.object(lb, "_today", lambda *_a, **_k: d(2)):
            self.assertEqual(self.client.put("/leave-balances/ca-vacation/schedule", json=body).status_code, 200)
        self.db.expire_all()
        self.assertAlmostEqual(self.balance(), 80 * QB80, 6)

    def test_part_time_on_the_record_but_scheduled_forty(self):
        self.person("B", employment_type="part_time")
        cav.set_schedule(self.db, self.emp, True, "", BOSS, "works 40")
        self.work()
        self.sync()
        self.assertAlmostEqual(self.balance(), 80 * QB80, 6)
        self.assertIn(E, [p["email"] for p in cav.readiness(self.db)])

    def test_a_split_request_draws_and_docks_only_its_own_parts(self):
        """Personal time over three days: 4 h sick, 12 h vacation, 8 h unpaid
        (the third day). Vacation loses 12 h; one of ten days is unpaid."""
        self.person("B", opening=50, exempt=True)
        self.off(d(0, 1), d(0, 3), kind="Personal")
        self.db.query(models.TimeOffRequest).one().pay_split = '{"sick": 4, "vacation": 12, "unpaid": 8}'
        self.db.commit()
        self.sync()
        self.assertAlmostEqual(self.balance(), 50 - 12 + EX80 * (0.5 + 0.9), 6)      # 02/01 - 02/06 is half a period

    def test_an_exempt_person_never_goes_below_zero(self):
        self.person("first", exempt=True)
        self.off(d(0, 3), d(0, 3), st="13:00", et="17:00")
        self.sync()
        self.assertEqual(self.balance(), 0)

    def test_an_exempt_new_hire_and_leaver_earn_the_days_employed(self):
        self.person("B", exempt=True)
        self.leave_on(d(0, 5))              # five of ten weekdays
        st = self.st(-1, final=True)
        p = next(p for p in st["periods"] if p["start"] == P1.isoformat())
        self.assertAlmostEqual(float(p["earned"]), EX80 / 2, 6)

    def test_an_adjustment_is_permanent_and_never_capped(self):
        self.person("B", opening=118)
        self.work()
        self.sync()
        row = lb.add_entry(self.db, E, "vacation", 10, "adjust", d(1, 1).isoformat(), "missed", BOSS)
        self.db.commit()
        self.assertEqual(row.sealed, 1)
        self.work(1)
        self.sync(1)
        self.assertAlmostEqual(self.balance(), 130, 6)

    def test_the_policy_is_dated_and_one_in_force_is_never_rewritten(self):
        with self.assertRaises(ValueError):
            cav.save_config(self.db, cav.TEMPLATE, BOSS, "2027-02-01")
        richer = {**cav.TEMPLATE, "effectiveDate": d(1).isoformat(),
                  "levels": [{"fromYears": 1, "annualHours": 104, "warningHours": 100}]}
        cav.save_config(self.db, richer, BOSS, "2027-02-10")
        self.person("A")
        self.work()
        self.work(1)
        self.sync(1)
        self.assertAlmostEqual(self.balance(), 80 * QB40 + 4, 6)

    def test_the_routes(self):
        self.person("B", exempt=True)
        got = self.client.get("/leave-balances/ca-vacation")
        self.assertEqual(got.status_code, 200, got.text)
        self.assertEqual(got.json()["policies"][0]["effectiveDate"], "2027-02-01")
        bad = self.client.put("/leave-balances/ca-vacation/exempt", json={"email": E, "exempt": False, "note": " "})
        self.assertEqual(bad.status_code, 400)
        ok = self.client.put("/leave-balances/ca-vacation/exempt", json={"email": E, "exempt": False, "note": "payroll"})
        self.assertEqual(ok.status_code, 200, ok.text)
        self.db.refresh(self.emp)
        self.assertEqual(cav._value_on(self.emp.vacation_class, "exempt", "2027-03-01"), False)
        os.environ["NEXUS_DEV_EMAIL"] = E
        self.assertEqual(self.client.put("/leave-balances/ca-vacation", json=cav.TEMPLATE).status_code, 403)
        self.assertEqual(self.client.put("/leave-balances/ca-vacation/exempt",
                                         json={"email": E, "exempt": True, "note": "me"}).status_code, 403)


if __name__ == "__main__":
    unittest.main()
