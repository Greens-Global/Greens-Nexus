"""Time Sheets as an outcome (Neil, 12/13/2026, timesheet_outcome.py).

  * the outcome per pay period: final, final on time (approval deadline + the
    signature wait), approved by the deadline, and where the rest wait -
    including people who punched and have no review yet;
  * Needs a Look: hours well past the schedule, punches someone other than
    the reader entered - rules only, and Approve is never blocked by them;
  * a punch fix read against the scheduled shift;
  * the approved Time Sheets not signed yet, with why the signature may not
    reach the person (their time is entered for them);
  * once the approval deadline passes, the backup manager gets the overdue
    bell too - never the due one.

On test_timesheet_approve_due's throwaway database:
    python -m unittest test_timesheet_outcome
"""
import unittest
from datetime import date
from unittest import mock

from test_timesheet_approve_due import _Case, EMP, EMP2, BOSS, ENT, START, END  # noqa: F401  (sets DATABASE_URL first)

import models  # noqa: E402
import shift_expect  # noqa: E402
import timesheet_approve_due as tad  # noqa: E402
import timesheet_outcome as tso  # noqa: E402
import timesheet_review as tsr  # noqa: E402

EMP3 = "sam.nosheet@greensglobal.com"
HRC = "hr.contact.late@greensglobal.com"
TODAY = date(2026, 11, 16)


def review(db, email, status, rounds, rid=None):
    r = models.TimesheetReview(id=rid or f"r-{email}", employee_email=email, period_start=START, period_end=END,
                               pay_type="hourly", status=status, manager_email=BOSS, rounds=rounds,
                               agreed_by=BOSS if any(x["action"] in ("agreed", "approved") for x in rounds) else "",
                               created_at="2026-11-15T00:00:00Z", updated_at="2026-11-15T00:00:00Z")
    db.add(r)
    db.commit()
    return r


class _OutcomeCase(_Case):
    def setUp(self):
        super().setUp()
        self.person(EMP, "Pat")
        self.person(EMP2, "Ana")
        self.person(EMP3, "Sam")

    def entered_by(self, email, who):
        for p in self.db.query(models.TimePunch).filter(models.TimePunch.employee_email == email).all():
            p.created_by, p.source = who, "manual"
        self.db.commit()


class OutcomeTests(_OutcomeCase):
    def setUp(self):
        super().setUp()
        # Pat: approved before the deadline (Mon 11/16 5:00 PM PST), signed two days later - final on time.
        review(self.db, EMP, "completed", [{"at": "2026-11-16T20:00:00Z", "action": "agreed", "by": BOSS},
                                           {"at": "2026-11-18T00:00:00Z", "action": "completed", "by": EMP}])
        # Ana: approved late, still out for her signature.
        review(self.db, EMP2, "signing", [{"at": "2026-11-18T00:00:00Z", "action": "agreed", "by": BOSS}])
        # Sam punched and has no review at all.

    def test_the_period_counts_final_on_time_and_where_the_rest_wait(self):
        [p] = tso.summary(self.db, None, today=TODAY)
        self.assertEqual((p["start"], p["end"]), (START, END))
        self.assertEqual((p["sheets"], p["final"], p["finalOnTime"], p["approvedOnTime"]), (3, 1, 1, 1))
        self.assertEqual(p["waiting"], {"approval": 1, "employee": 0, "signature": 1, "hr": 0})
        self.assertEqual(p["pastWait"], 1)
        self.assertEqual(p["dueAt"], "2026-11-17T01:00:00Z")
        self.assertEqual(p["sentence"],
                         "11/01/2026 - 11/14/2026: 1 of 3 final. 2 waiting - 1 on approval, 1 on a signature. "
                         "1 has waited past the 3-day signature wait, so HR may finalize it. 1 of 3 final on time.")

    def test_the_scope_is_only_the_people_given(self):
        [p] = tso.summary(self.db, {EMP}, today=TODAY)
        self.assertEqual((p["sheets"], p["final"]), (1, 1))
        self.assertEqual(tso.summary(self.db, set(), today=TODAY), [])

    def test_a_period_not_closed_yet_is_not_measured(self):
        self.assertEqual(tso.summary(self.db, None, today=date(2026, 11, 14)), [])

    def test_the_briefing_row_for_the_approver(self):
        with mock.patch.object(tso, "_today", lambda: TODAY):
            row = tso.briefing_row(self.db, BOSS, "https://nexus.example.com")
        self.assertEqual(row["title"], "Time Sheets for 11/01/2026 - 11/14/2026: 1 of 3 Final")
        self.assertTrue(row["detail"].startswith("1 of 3 final. 2 waiting"))
        self.assertEqual(row["url"], "https://nexus.example.com/hr/hr-time")
        with mock.patch.object(tso, "_today", lambda: TODAY):
            self.assertIsNone(tso.briefing_row(self.db, EMP, ""))     # nobody reports to Pat

    def test_nothing_is_changed_by_measuring(self):
        before = [(r.id, r.status, len(r.rounds or [])) for r in self.db.query(models.TimesheetReview).all()]
        tso.summary(self.db, None, today=TODAY)
        self.db.expire_all()
        self.assertEqual([(r.id, r.status, len(r.rounds or [])) for r in self.db.query(models.TimesheetReview).all()],
                         before)


class NeedsALookTests(_OutcomeCase):
    def test_punches_someone_else_entered_need_a_look_unless_the_reader_entered_them(self):
        self.entered_by(EMP, BOSS)
        flag = tso.needs_a_look(self.db, EMP, START, END, worked_min=479, reader=HRC)
        self.assertEqual(flag, "Look before approving - Maria Lopez entered punches on 1 day.")
        self.assertEqual(tso.needs_a_look(self.db, EMP, START, END, worked_min=479, reader=BOSS), "")

    def test_their_own_punches_need_nothing(self):
        self.assertEqual(tso.needs_a_look(self.db, EMP, START, END, worked_min=479, reader=BOSS), "")

    def test_hours_well_past_the_schedule_need_a_look(self):
        shifts = {date(2026, 11, 3): [{"start": "08:00", "end": "12:00", "tz": "UTC"}]}
        with mock.patch.object(shift_expect, "expected_shifts", lambda db, em, days: shifts):
            self.assertEqual(tso.needs_a_look(self.db, EMP, START, END, worked_min=479),
                             "Look before approving - worked 7h 59m, scheduled 4h 00m.")
            self.assertEqual(tso.needs_a_look(self.db, EMP, START, END, worked_min=290), "")   # within the hour

    def test_no_schedule_says_nothing(self):
        with mock.patch.object(shift_expect, "expected_shifts", lambda db, em, days: {d: [] for d in days}):
            self.assertEqual(tso.needs_a_look(self.db, EMP, START, END, worked_min=2000), "")

    def test_review_flag_reads_it_and_approve_is_not_blocked(self):
        self.entered_by(EMP, BOSS)
        flag = tsr.review_flag(self.db, EMP, START, END, worked_min=479, reader=HRC)
        self.assertIn("entered punches", flag)
        self.assertEqual(tsr.approve_blocker(self.db, EMP, START, END), "")


class FixReadingTests(_OutcomeCase):
    def _read(self, at, kind="in"):
        shifts = {date(2026, 11, 3): [{"start": "16:00", "end": "23:59", "tz": "UTC"}]}
        with mock.patch.object(shift_expect, "expected_shifts", lambda db, em, days: shifts):
            return tso.fix_reading(self.db, {"action": "add", "punchKind": kind, "at": at,
                                             "localDate": "2026-11-03", "employeeEmail": EMP})

    def test_a_fix_close_to_the_shift_matches(self):
        self.assertEqual(self._read("2026-11-03T16:04:00Z"), "Matches the scheduled 4:00 PM start.")
        self.assertEqual(self._read("2026-11-03T23:50:00Z", "out"), "Matches the scheduled 11:59 PM end.")

    def test_a_fix_far_from_the_shift_says_how_far(self):
        self.assertEqual(self._read("2026-11-03T17:10:00Z"),
                         "The scheduled start was 4:00 PM - this is 1h 10m later.")

    def test_a_day_with_no_shift_says_so_and_a_removal_says_nothing(self):
        with mock.patch.object(shift_expect, "expected_shifts", lambda db, em, days: {}):
            self.assertEqual(tso.fix_reading(self.db, {"action": "add", "punchKind": "in",
                                                       "at": "2026-11-03T16:00:00Z", "localDate": "2026-11-03",
                                                       "employeeEmail": EMP}), "No shift was scheduled that day.")
        self.assertEqual(tso.fix_reading(self.db, {"action": "remove", "punchKind": "in"}), "")


class WaitingSignatureTests(_OutcomeCase):
    def setUp(self):
        super().setUp()
        self.db.query(models.HrEntity).filter(models.HrEntity.id == ENT).update({"hr_contact_email": HRC})
        self.db.commit()
        review(self.db, EMP2, "signing", [{"at": "2026-11-18T00:00:00Z", "action": "agreed", "by": BOSS}])

    def test_the_manager_sees_who_has_not_signed_and_why(self):
        self.entered_by(EMP2, BOSS)
        [row] = tso.waiting_signature(self.db, BOSS)
        self.assertEqual((row["employeeEmail"], row["periodStart"], row["pastWait"]), (EMP2, START, True))
        self.assertFalse(row["clocksInThemselves"])
        self.assertIn("does not clock in - Maria Lopez enters their time", row["why"])

    def test_someone_who_clocks_in_has_no_why(self):
        [row] = tso.waiting_signature(self.db, BOSS)
        self.assertTrue(row["clocksInThemselves"])
        self.assertEqual(row["why"], "")

    def test_the_hr_contact_sees_it_and_others_do_not(self):
        [row] = tso.waiting_signature(self.db, HRC)
        self.assertTrue(row["isHr"])
        self.assertEqual(tso.waiting_signature(self.db, EMP), [])
        self.assertEqual(tso.waiting_signature(self.db, EMP2), [])      # never their own here


class BackupBellTests(_OutcomeCase):
    def setUp(self):
        super().setUp()
        # Maria has no manager, so the backup is the company's HR contact (backup_manager.resolve).
        self.db.query(models.HrEntity).filter(models.HrEntity.id == ENT).update({"hr_contact_email": HRC})
        self.db.add(models.NexusEmployee(id="e-hrc", work_email=HRC, first_name="Hana", last_name="Late",
                                         company=ENT, status="active"))
        self.db.commit()

    def test_the_backup_hears_only_once_it_is_overdue(self):
        self.run_at("2026-11-16T10:00:00Z")                       # the due window: the approver only
        self.assertEqual([b.type for b in self.bells(BOSS)], [tad.DUE_TYPE])
        self.assertEqual(self.bells(HRC), [])
        self.run_at("2026-11-17T02:00:00Z")                       # past 5:00 PM PST on 11/16
        self.assertEqual([b.type for b in self.bells(HRC)], [tad.OVERDUE_TYPE])
        self.assertIn(tad.OVERDUE_TYPE, [b.type for b in self.bells(BOSS)])

    def test_the_backup_is_never_sent_the_same_overdue_bell_twice(self):
        self.run_at("2026-11-17T02:00:00Z")
        self.run_at("2026-11-18T02:00:00Z")
        self.assertEqual(len(self.bells(HRC)), 1)


if __name__ == "__main__":
    unittest.main()
