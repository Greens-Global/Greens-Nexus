"""When a Time Sheet must be approved by (Neil, 12/02/2026, timesheet_approve_due.py).

The deadline is the period's last day + N days at a time of day, on the
employee's company clock (a weekend moves to Monday); managers see it, the
employee does not; the approver gets one bell on the last scan before the
deadline and one once it is overdue, updated in place and settled when the
time sheet is approved or sent back.

Runs against its own throwaway SQLite database:
    python -m pytest test_timesheet_approve_due.py -q
"""
import json
import os
import tempfile
import unittest
from datetime import datetime
from unittest import mock

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")
os.environ.setdefault("NEXUS_APP_URL", "https://nexus.example.com")

import approvals_inbox  # noqa: E402
import cache  # noqa: E402
import database  # noqa: E402
import models  # noqa: E402
import scoped_settings  # noqa: E402
import timesheet_approve_due as tad  # noqa: E402
import timesheet_review as tsr  # noqa: E402

EMP = "pat.late@greensglobal.com"
EMP2 = "ana.late@greensglobal.com"
BOSS = "boss.late@greensglobal.com"
OWNER = "owner.late@greensglobal.com"
ENT = "ent-late"
START, END = "2026-11-01", "2026-11-14"          # a bi-weekly period, Sunday - Saturday


def at(iso):
    return datetime.fromisoformat(iso.replace("Z", "+00:00"))


class _Case(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        actual = database.engine.url.database or ""
        assert os.path.abspath(actual) == os.path.abspath(_tmp_db.name), actual
        models.Base.metadata.create_all(bind=database.engine)

    @classmethod
    def tearDownClass(cls):
        database.engine.dispose()
        try:
            os.remove(_tmp_db.name)
        except (FileNotFoundError, PermissionError):
            pass

    def setUp(self):
        self.db = database.SessionLocal()
        for m in (models.NexusEmployee, models.PayrollRate, models.TimePunch, models.TimesheetReview,
                  models.TimeApproval, models.NexusNotification, models.HrEntity, models.NexusSetting,
                  models.NexusRole, models.PunchRequest, models.HrSignRequest, models.HrSignParty):
            self.db.query(m).delete()
        self.db.add(models.HrEntity(id=ENT, name="Late Co"))
        self.db.add(models.NexusEmployee(id="e-boss", work_email=BOSS, first_name="Maria", last_name="Lopez",
                                         company=ENT, status="active"))
        self.db.commit()
        self.today = "2026-11-16"
        p = mock.patch("routers.timeclock._employee_today", lambda db, email: self.today)
        p.start()
        self.addCleanup(p.stop)
        cache.timesheet_due.invalidate()

    def tearDown(self):
        self.db.rollback()
        self.db.close()

    def person(self, email=EMP, first="Pat", manager=BOSS):
        self.db.add(models.NexusEmployee(id=f"e-{email}", work_email=email, first_name=first, last_name="Late",
                                         company=ENT, status="active", manager_email=manager))
        self.db.add(models.PayrollRate(employee_email=email, pay_type="hourly", hourly_rate=20,
                                       monthly_salary=3000, full_day_hours=8, overtime_rule="federal"))
        self.db.commit()
        self.shift("2026-11-03", email)

    def shift(self, day, email=EMP):
        n = self.db.query(models.TimePunch).count()
        self.db.add(models.TimePunch(id=f"p{n}", employee_email=email, kind="in", at=f"{day}T16:00:00",
                                     local_date=day, tz_offset_min=-480, created_at=f"{day}T16:00:00"))
        self.db.add(models.TimePunch(id=f"p{n}o", employee_email=email, kind="out", at=f"{day}T23:59:00",
                                     local_date=day, tz_offset_min=-480, created_at=f"{day}T23:59:00"))
        self.db.commit()

    def run_at(self, iso):
        cache.timesheet_due.invalidate()
        n = tad.run(self.db, now=at(iso))
        self.db.commit()
        return n

    def bells(self, recipient=BOSS, live_only=False):
        q = self.db.query(models.NexusNotification).filter(models.NexusNotification.recipient == recipient,
                                                           models.NexusNotification.type.in_(tad.TYPES))
        rows = q.order_by(models.NexusNotification.created_at).all()
        return [b for b in rows if not b.actioned] if live_only else rows


class DeadlineTests(_Case):
    def test_default_is_two_days_after_at_five_pm_on_the_company_clock(self):
        d = tad.deadline_for(self.db, ENT, END)
        self.assertEqual(d["dueDay"], "2026-11-16")
        self.assertEqual(d["dueAt"], "2026-11-17T01:00:00Z")       # 5:00 PM Pacific
        self.assertEqual(d["dueWords"], "Monday, 11/16/2026 at 5:00 PM")
        self.assertEqual(d["dueWordsZone"], "Monday, 11/16/2026 at 5:00 PM PST")

    def test_a_weekend_moves_to_monday(self):
        self.assertEqual(tad.due_day("2026-12-31", 2).isoformat(), "2027-01-04")   # Saturday -> Monday
        self.assertEqual(tad.due_day("2027-01-01", 2).isoformat(), "2027-01-04")   # Sunday -> Monday
        self.assertEqual(tad.due_day("2026-11-14", 0).isoformat(), "2026-11-16")   # the Saturday itself
        self.assertEqual(tad.due_day("2026-11-30", 2).isoformat(), "2026-12-02")   # a weekday stays

    def test_a_company_keeps_its_own_days_time_and_clock(self):
        scoped_settings.save(self.db, tad.KEY, ENT, {"days": 3, "time": "09:30"}, "admin@x.com")
        self.db.commit()
        with mock.patch("shift_expect.team_tz", lambda db, cid="": "America/New_York" if cid == ENT else ""):
            d = tad.deadline_for(self.db, ENT, END)
            other = tad.deadline_for(self.db, "", END)
        self.assertEqual(d["dueDay"], "2026-11-17")
        self.assertEqual(d["dueAt"], "2026-11-17T14:30:00Z")        # 9:30 AM Eastern
        self.assertEqual(other["dueAt"], "2026-11-17T01:00:00Z")    # everyone else: the default

    def test_clean_keeps_the_setting_in_bounds(self):
        self.assertEqual(tad.clean({"days": "3", "time": "9:30"}), {"days": 3, "time": "09:30"})
        self.assertEqual(tad.clean({"days": 99, "time": "25:00"}), {"days": 14, "time": "17:00"})
        self.assertEqual(tad.clean({"days": -1, "time": ""}), {"days": 0, "time": "17:00"})
        self.assertEqual(tad.clean(None), tad.DEFAULTS)


class ScreenTests(_Case):
    def test_the_manager_sees_it_and_the_employee_does_not(self):
        self.person()
        self.today = "2026-11-15"
        mgr = tsr.state_for(self.db, EMP, START, BOSS, True)
        self.assertEqual(mgr["approveDue"]["dueAt"], "2026-11-17T01:00:00Z")
        own = tsr.state_for(self.db, EMP, START, EMP, False)
        self.assertNotIn("approveDue", own)

    def test_submitted_ones_carry_it_on_the_review_list_and_in_approvals(self):
        self.person()
        self.today = "2026-11-15"
        tsr.submit(self.db, EMP, START)
        [row] = [tsr.queue_row(self.db, r) for r in tsr.waiting_on(self.db, BOSS)]
        self.assertEqual(row["approveDue"]["dueDay"], "2026-11-16")
        self.assertEqual(tsr.state_for(self.db, EMP, START, BOSS, True)["approveDue"]["dueDay"], "2026-11-16")
        self.assertNotIn("approveDue", tsr.state_for(self.db, EMP, START, EMP, False))
        [inbox] = approvals_inbox._timesheet_reviews(self.db, {"email": BOSS}, {})
        self.assertEqual(inbox["due"], "2026-11-16")
        self.assertIn({"label": "Approve By", "value": "Monday, 11/16/2026 at 5:00 PM PST"}, inbox["facts"])

    def test_never_submitted_ones_carry_it_too(self):
        self.person()
        self.today = "2026-11-15"
        [row] = tsr.not_reviewed(self.db, BOSS)
        self.assertEqual(row["approveDue"]["dueAt"], "2026-11-17T01:00:00Z")


class BellTests(_Case):
    def test_one_due_bell_on_the_last_scan_before_the_deadline(self):
        self.person()
        self.today = "2026-11-15"
        self.assertEqual(self.run_at("2026-11-15T13:00:00Z"), 0)      # two days out: nothing yet
        self.today = "2026-11-16"
        self.assertEqual(self.run_at("2026-11-16T13:00:00Z"), 1)      # due today, 6 AM Pacific
        [b] = self.bells()
        self.assertEqual(b.type, tad.DUE_TYPE)
        self.assertEqual(b.title, "Time Sheet Due for Approval")
        self.assertEqual(b.body, "Pat Late's time sheet for 11/01/2026 - 11/14/2026 is due for your approval "
                                 "by Monday, 11/16/2026 at 5:00 PM PST.")
        self.assertEqual(b.priority, 1)
        act = json.loads(b.action)
        self.assertEqual((act["view"], act["sub"], act["timecard"], act["start"]), ("hr", "hr-time", EMP, START))
        self.assertEqual(self.run_at("2026-11-16T20:00:00Z"), 0)      # a restart's scan: once only
        self.assertEqual(len(self.bells()), 1)

    def test_one_bell_per_approver_rewritten_in_place_as_people_join(self):
        self.person()
        self.today = "2026-11-16"
        self.run_at("2026-11-16T13:00:00Z")
        self.person(EMP2, first="Ana")
        self.assertEqual(self.run_at("2026-11-16T14:00:00Z"), 0)
        [b] = self.bells()
        self.assertEqual(b.title, "Time Sheets Due for Approval")
        self.assertIn("2 time sheets for 11/01/2026 - 11/14/2026 are due for your approval", b.body)
        self.assertIn("Ana Late and Pat Late", b.body)
        self.assertEqual(json.loads(b.action), {"view": "hr", "sub": "hr-time", tad.PEOPLE_KEY: [EMP2, EMP]})

    def test_the_overdue_bell_takes_the_due_bells_place_once(self):
        self.person()
        self.today = "2026-11-16"
        self.run_at("2026-11-16T13:00:00Z")
        self.today = "2026-11-17"
        self.assertEqual(self.run_at("2026-11-17T13:00:00Z"), 1)
        due, over = self.bells()
        self.assertTrue(due.actioned)
        self.assertEqual((over.type, over.title, over.actioned), (tad.OVERDUE_TYPE, "Time Sheet Overdue for Approval", False))
        self.assertIn("was due for your approval by Monday, 11/16/2026 at 5:00 PM PST", over.body)
        self.today = "2026-11-18"
        self.assertEqual(self.run_at("2026-11-18T13:00:00Z"), 0)      # no daily nagging
        self.assertEqual(len(self.bells()), 2)

    def test_a_missed_due_scan_still_sends_the_overdue_bell(self):
        self.person()
        self.today = "2026-11-17"
        self.assertEqual(self.run_at("2026-11-17T13:00:00Z"), 1)
        [b] = self.bells()
        self.assertEqual(b.type, tad.OVERDUE_TYPE)

    def test_settle_takes_a_person_off_and_ends_the_bell_when_nobody_is_left(self):
        self.person()
        self.person(EMP2, first="Ana")
        self.today = "2026-11-16"
        self.run_at("2026-11-16T13:00:00Z")
        tad.settle(self.db, EMP2, START)
        self.db.commit()
        [b] = self.bells(live_only=True)
        self.assertEqual(b.title, "Time Sheet Due for Approval")
        self.assertTrue(b.body.startswith("Pat Late's time sheet"))
        self.assertEqual(json.loads(b.action)[tad.PEOPLE_KEY], [EMP])
        tad.settle(self.db, EMP, START)
        self.db.commit()
        self.assertEqual(self.bells(live_only=True), [])

    def test_approving_settles_the_bell(self):
        self.person()
        self.today = "2026-11-16"
        self.run_at("2026-11-16T13:00:00Z")
        with mock.patch("timesheet_review._send_envelope", lambda *a, **k: "env-1"):
            tsr.approve_period(self.db, EMP, START, BOSS)
        self.assertEqual(self.bells(live_only=True), [])
        self.assertEqual(self.run_at("2026-11-17T13:00:00Z"), 0)      # approved: no overdue bell

    def test_sending_back_settles_the_bell(self):
        self.person()
        self.today = "2026-11-16"
        r = tsr.submit(self.db, EMP, START)
        self.run_at("2026-11-16T13:00:00Z")
        tsr.send_back(self.db, r, BOSS, "Add the Tuesday lunch.")
        self.assertEqual(self.bells(live_only=True), [])

    def test_a_bell_left_with_nobody_waiting_is_closed_by_the_next_scan(self):
        self.person()
        self.today = "2026-11-16"
        self.run_at("2026-11-16T13:00:00Z")
        self.db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email == EMP).update({"status": "inactive"})
        self.db.commit()
        self.run_at("2026-11-16T14:00:00Z")
        self.assertEqual(self.bells(live_only=True), [])

    def test_nobody_set_goes_to_the_super_administrators(self):
        self.person(manager="")
        self.db.add(models.NexusRole(email=OWNER, role="owner"))
        self.db.commit()
        self.today = "2026-11-16"
        self.assertEqual(self.run_at("2026-11-16T13:00:00Z"), 1)
        self.assertEqual(len(self.bells(OWNER)), 1)
        self.assertEqual(self.bells(BOSS), [])

    def test_the_employee_never_gets_it_and_outside_review_is_left_out(self):
        self.person()
        self.today = "2026-11-16"
        with mock.patch("timesheet_review.outside_review", lambda *a, **k: True):
            self.assertEqual(self.run_at("2026-11-16T13:00:00Z"), 0)
        self.run_at("2026-11-16T13:00:00Z")
        self.assertEqual(self.bells(EMP), [])

    def test_an_india_period_is_belled_only_from_the_date_india_is_reviewed(self):
        # 11/01 - 11/14/2026 ended before 12/01/2026 (REVIEW_INDIA_FROM): paid outside Nexus, nobody is asked.
        self.person()
        self.db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email == EMP).update({"country": "IN"})
        self.db.commit()
        self.today = "2026-11-16"
        self.assertEqual(self.run_at("2026-11-16T13:00:00Z"), 0)
        self.assertEqual(self.bells(), [])
        # The same period once the date covers it: reviewed like anyone's, so its approver is belled.
        with mock.patch.object(tsr, "REVIEW_INDIA_FROM", END):
            self.assertEqual(self.run_at("2026-11-16T13:00:00Z"), 1)
        self.assertEqual([b.type for b in self.bells()], [tad.DUE_TYPE])


if __name__ == "__main__":
    unittest.main()
