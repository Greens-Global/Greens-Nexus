"""Editing a shift's breaks (Neil, 12/23/2026: "Adjusting breaks in the time
card was not working properly and removing them. It kept bugging out").

PUT /timeclock/worked-shifts/{in_id}/breaks takes the breaks a shift should have and
saves them together; POST /timeclock/worked-shifts/{in_id}/delete takes a shift off
with its breaks; a typed break punch that would never count is refused.

Run with: python -m pytest test_shift_breaks.py
"""
import os
import tempfile
import unittest
import uuid

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"

from fastapi import HTTPException

import database
import models
from routers import shift_breaks as B
from routers import timeclock as T

if os.path.normcase(os.path.abspath(database.engine.url.database or "")) != os.path.normcase(os.path.abspath(_tmp_db.name)):
    raise RuntimeError(f"{__name__} deletes rows. Run it on its own.")

ADMIN = {"email": "hr@x.com", "level": 4}
EMP = "sam@x.com"
ME = {"email": EMP, "level": 1}
DAY = (T.date.today() - T.timedelta(days=10)).isoformat()   # past, and inside the 45 days an ask may reach; UTC-7
ON = T._us_day(DAY)


def utc(hhmm, day=DAY):
    """A Pacific wall time on DAY as the stored UTC."""
    h, m = map(int, hhmm.split(":"))
    return (T.datetime.fromisoformat(day) + T.timedelta(hours=h + 7, minutes=m)).strftime("%Y-%m-%dT%H:%M:%S")


class ShiftBreaks(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        models.Base.metadata.create_all(bind=database.engine)

    @classmethod
    def tearDownClass(cls):
        database.engine.dispose()
        os.remove(_tmp_db.name)

    def setUp(self):
        self.db = database.SessionLocal()
        for m in (models.TimePunch, models.TimeApproval, models.PunchRequest, models.NexusNotification,
                  models.PayrollRate, models.TimesheetReview):
            self.db.query(m).delete()
        self.db.query(models.NexusEmployee).execution_options(include_deleted=True).delete()
        self.db.add(models.NexusEmployee(id="e1", first_name="Sam", last_name="Test", work_email=EMP, company="co",
                                         country="US", status="active", deleted_at="", manager_email="boss@x.com"))
        self.db.add(models.PayrollRate(employee_email=EMP, hourly_rate=20, overtime_rule="ca", pay_type="hourly"))
        self.db.commit()

    def tearDown(self):
        self.db.close()

    def punch(self, kind, hhmm, **kw):
        p = models.TimePunch(id=str(uuid.uuid4()), employee_email=EMP, kind=kind, at=utc(hhmm), local_date=DAY,
                             tz_offset_min=420, voided=0, source=kw.pop("source", "web"), **kw)
        self.db.add(p)
        self.db.commit()
        return p.id

    def shift(self, *breaks, start="6:00", end="14:30"):
        ids = {"in": self.punch("in", start)}
        for i, (a, z) in enumerate(breaks):
            ids[f"s{i}"] = self.punch("break_start", a)
            if z:
                ids[f"e{i}"] = self.punch("break_end", z)
        if end:
            ids["out"] = self.punch("out", end)
        return ids

    def wins(self, rows):
        return [B.BreakWindowIn(start=utc(a), end=utc(z) if z else "", start_id=s, end_id=e) for a, z, s, e in rows]

    def save(self, in_id, *rows, note="", seen=None):
        return B.set_shift_breaks(in_id, B.ShiftBreaksIn(note=note, seen=seen, breaks=self.wins(rows)), user=dict(ADMIN), db=self.db)

    def ask(self, in_id, *rows, note="I was on a call", **kw):
        return B.request_shift_breaks(in_id, B.BreakRequestIn(note=note, breaks=self.wins(rows), **kw), user=dict(ME), db=self.db)

    def pending(self):
        reqs = [r for r in self.db.query(models.PunchRequest).all() if r.status == "pending"]
        edits = [p for p in self.db.query(models.TimePunch).all() if p.edit_status == "pending"]
        return reqs, edits

    def decide(self, status, note=""):
        """An approver presses the button on the first part they see."""
        reqs, edits = self.pending()
        if edits:
            return T.decide_punch_edit(edits[-1].id, T.PunchEditDecision(status=status, note=note), user=dict(ADMIN), db=self.db)
        return T.decide_punch_request(reqs[-1].id, T.PunchRequestDecision(status=status, note=note), user=dict(ADMIN), db=self.db)

    def breaks(self):
        return [(T._us_time(a, 420), T._us_time(z, 420) if z else "") for a, z in B._counted(
            [p for p in self.db.query(models.TimePunch).filter_by(voided=0).all() if p.kind.startswith("break")])]

    def live(self, kind="break"):
        return sorted((p.at[11:16], p.kind) for p in self.db.query(models.TimePunch).filter_by(voided=0).all() if p.kind.startswith(kind))

    def day(self):
        return next(d for d in T._compute_timecard(self.db, EMP, DAY, DAY)["days"] if d["date"] == DAY)

    def refused(self, fn, words, code=400):
        with self.assertRaises(HTTPException) as c:
            fn()
        self.db.rollback()
        self.assertEqual(c.exception.status_code, code)
        self.assertIn(words, str(c.exception.detail))

    # ── the reported problem ──
    def test_a_break_moves_instead_of_doubling(self):
        i = self.shift(("12:00", "12:30"))
        out = self.save(i["in"], ("11:00", "11:30", i["s0"], i["e0"]))
        self.assertEqual((out["moved"], out["added"], out["removed"]), (2, 0, 0))
        self.assertEqual(len(self.live()), 2)
        s = self.db.get(models.TimePunch, i["s0"])
        self.assertEqual((s.at, s.original_at, s.adjusted_by), (utc("11:00"), utc("12:00"), "hr@x.com"))
        self.assertEqual(self.day()["workedMin"], 480)

    def test_leftovers_nobody_could_see_come_off(self):
        # 12/22/2026 as it was left: an end with no start, no lunch, 8.5 hours.
        i = self.shift()
        stray = self.punch("break_end", "11:30", source="manual")
        self.assertEqual(self.day()["workedMin"], 510)
        out = self.save(i["in"], ("12:00", "12:30", "", ""))
        self.assertEqual((out["added"], out["removed"]), (2, 1))
        self.assertEqual(self.db.get(models.TimePunch, stray).voided, 1)
        self.assertEqual(self.day()["workedMin"], 480)

    def test_a_removed_break_stays_removed_with_its_double(self):
        i = self.shift(("12:00", "12:30"), ("12:00", "12:30"))
        self.save(i["in"])
        self.assertEqual(self.live(), [])
        self.assertEqual(self.day()["workedMin"], 510)

    def test_a_break_that_never_ended_gets_its_end(self):
        i = self.shift(("12:00", ""))
        self.save(i["in"], ("12:00", "12:45", i["s0"], ""), note="Back at 12:45")
        self.assertEqual(self.live(), [("19:00", "break_start"), ("19:45", "break_end")])
        self.assertEqual(self.day()["workedMin"], 465)
        self.assertIn("from 12:00 PM - not ended to 12:00 PM - 12:45 PM: Back at 12:45",
                      self.db.query(models.NexusNotification).filter_by(recipient=EMP).one().body)

    def test_two_breaks_at_once(self):
        i = self.shift(("12:00", "12:30"))
        self.save(i["in"], ("9:00", "9:10", "", ""), ("12:05", "12:30", i["s0"], i["e0"]))
        self.assertEqual(len(self.live()), 4)

    def test_nothing_changed_tells_nobody(self):
        i = self.shift(("12:00", "12:30"))
        self.assertFalse(self.save(i["in"], ("12:00", "12:30", i["s0"], i["e0"]))["changed"])
        self.assertEqual(self.db.query(models.NexusNotification).count(), 0)

    def test_one_notice_each_in_plain_words(self):
        i = self.shift(("12:00", "12:30"))
        self.save(i["in"], ("11:00", "11:30", i["s0"], i["e0"]))
        rows = self.db.query(models.NexusNotification).filter_by(recipient=EMP).all()
        self.assertEqual(len(rows), 1)
        self.assertIn(f"Your breaks were changed on {ON} from 12:00 PM - 12:30 PM to 11:00 AM - 11:30 AM.", rows[0].body)

    # ── refusals change nothing ──
    def test_refusals_leave_the_card_alone(self):
        i = self.shift(("12:00", "12:30"))
        ok = (i["s0"], i["e0"])
        for rows, words in (
            ([("12:30", "12:00", *ok)], "has to end after it starts"),
            ([("5:30", "6:30", *ok)], "after the clock-in at 6:00 AM"),
            ([("14:00", "14:30", *ok)], "before the clock-out at 2:30 PM"),
            ([("12:00", "", i["s0"], "")], "Say when the break that started at 12:00 PM ended"),
            ([("12:00", "12:30", *ok), ("12:15", "12:45", "", "")], "overlap"),
        ):
            self.refused(lambda r=rows: self.save(i["in"], *r), words)
        self.assertEqual(self.live(), [("19:00", "break_start"), ("19:30", "break_end")])

    def test_someone_else_changed_it_first(self):
        i = self.shift(("12:00", "12:30"))
        self.db.get(models.TimePunch, i["s0"]).voided = 1
        self.db.commit()
        self.refused(lambda: self.save(i["in"], ("12:00", "12:30", i["s0"], i["e0"])), "changed while you had them open", 409)

    def test_a_running_break_on_an_open_shift_may_have_no_end(self):
        i = self.shift(("12:00", ""), end="")
        self.save(i["in"], ("12:05", "", i["s0"], ""))
        self.assertEqual(self.live(), [("19:05", "break_start")])

    def test_another_shift_that_day_is_untouched(self):
        a = self.shift(("8:00", "8:10"), start="6:00", end="10:00")
        self.shift(("13:00", "13:10"), start="12:00", end="15:00")
        self.save(a["in"])
        self.assertEqual(self.live(), [("20:00", "break_start"), ("20:10", "break_end")])

    def test_walls(self):
        i = self.shift(("12:00", "12:30"))
        self.refused(lambda: B.set_shift_breaks(i["in"], B.ShiftBreaksIn(), user={"email": "x@x.com", "level": 3}, db=self.db),
                     "your own team", 403)
        self.refused(lambda: B.set_shift_breaks(i["in"], B.ShiftBreaksIn(), user={"email": EMP, "level": 4}, db=self.db), "", 403)
        self.db.add(models.TimeApproval(id="f", employee_email=EMP, period_start=DAY, period_end=DAY,
                                        kind="final", revoked=0, note="{}"))
        self.db.commit()
        self.refused(lambda: self.save(i["in"]), "finalized", 403)
        self.refused(lambda: B.delete_worked_shift(i["in"], user=dict(ADMIN), db=self.db), "finalized", 403)

    # ── what the review of 12/23/2026 found ──
    def test_a_punch_pressed_while_the_sheet_was_open_is_never_taken_off(self):
        i = self.shift(("12:00", ""), end="")
        end = self.punch("break_end", "12:30")          # they came back while the manager was typing
        self.refused(lambda: self.save(i["in"], ("12:05", "", i["s0"], ""), seen=[i["s0"]]), "changed while you had them open", 409)
        self.assertEqual(self.db.get(models.TimePunch, end).voided, 0)
        self.save(i["in"], ("12:05", "12:30", i["s0"], end), seen=[i["s0"], end])
        self.assertEqual(self.breaks(), [("12:05 PM", "12:30 PM")])

    def test_a_break_never_lands_in_the_next_shift(self):
        a = self.shift(end="", start="6:00")
        self.shift(start="16:00", end="20:00")
        self.refused(lambda: self.save(a["in"], ("17:00", "17:30", "", "")), "before the next shift at 4:00 PM")
        self.save(a["in"], ("12:00", "12:30", "", ""))
        self.assertEqual(self.breaks(), [("12:00 PM", "12:30 PM")])

    def test_a_break_days_after_a_missing_clock_out_is_refused(self):
        a = self.shift(end="")
        self.refused(lambda: self.save(a["in"], ("23:00", "23:30", "", "")), "Add the missing clock-out first")

    def test_a_break_the_clock_recorded_is_not_argued_with(self):
        i = self.shift(("12:00", "12:30"), ("14:10", "14:30"))    # back at 2:30 and straight out
        self.save(i["in"], ("11:00", "11:30", i["s0"], i["e0"]), ("14:10", "14:30", i["s1"], i["e1"]))
        self.assertEqual(self.breaks()[0], ("11:00 AM", "11:30 AM"))

    def test_a_managers_break_settles_what_was_asked(self):
        i = self.shift(("12:00", "12:30"))
        self.ask(i["in"], ("12:00", "13:30", i["s0"], i["e0"]))
        self.assertEqual(self.db.query(models.NexusNotification).filter_by(recipient="boss@x.com", actioned=False).count(), 1)
        self.save(i["in"], ("11:00", "11:30", i["s0"], i["e0"]))
        self.assertEqual(self.pending(), ([], []))
        self.assertEqual(self.db.get(models.TimePunch, i["e0"]).edit_status, "rejected")
        self.assertEqual(self.db.query(models.NexusNotification).filter(
            models.NexusNotification.recipient == "boss@x.com", models.NexusNotification.title == "Break Change Requested",
            models.NexusNotification.actioned == False).count(), 0)  # noqa: E712
        self.refused(lambda: T.decide_punch_edit(i["e0"], T.PunchEditDecision(status="approved"), user=dict(ADMIN), db=self.db), "no pending edit", 409)
        self.assertEqual(self.breaks(), [("11:00 AM", "11:30 AM")])

    def test_a_time_typed_on_the_sheet_settles_the_ask_too(self):
        i = self.shift(("12:00", "12:30"))
        self.ask(i["in"], ("13:00", "13:30", i["s0"], i["e0"]))
        T.adjust_punch(i["e0"], T.PunchAdjust(at=utc("12:40")), user=dict(ADMIN), db=self.db)
        self.assertEqual(self.pending(), ([], []))
        self.assertEqual(self.breaks(), [("12:00 PM", "12:40 PM")])

    # ── the employee asks ──
    def test_a_moved_break_goes_in_whole_from_either_half(self):
        for part in (0, -1):
            self.setUp()
            i = self.shift(("12:00", "12:30"))
            self.ask(i["in"], ("13:00", "13:30", i["s0"], i["e0"]))
            self.assertEqual(self.breaks(), [("12:00 PM", "12:30 PM")])    # nothing moves until it is approved
            edit = self.pending()[1][part]
            T.decide_punch_edit(edit.id, T.PunchEditDecision(status="approved"), user=dict(ADMIN), db=self.db)
            self.assertEqual(self.breaks(), [("1:00 PM", "1:30 PM")])
            self.assertEqual(self.pending(), ([], []))
            s = self.db.get(models.TimePunch, i["s0"])
            self.assertEqual((s.original_at, s.adjusted_by, s.edit_reviewed_by), (utc("12:00"), "", "hr@x.com"))
            # Approve Selected goes on to the other half: already done, no error.
            other = i["e0"] if edit.id == i["s0"] else i["s0"]
            T.decide_punch_edit(other, T.PunchEditDecision(status="approved"), user=dict(ADMIN), db=self.db)
            self.tearDown()
        self.setUp()

    def test_one_break_made_two_is_one_ask(self):
        i = self.shift(("12:00", "13:00"))
        self.ask(i["in"], ("12:00", "12:30", i["s0"], i["e0"]), ("12:45", "13:00", "", ""))
        self.decide("approved")
        self.assertEqual(self.breaks(), [("12:00 PM", "12:30 PM"), ("12:45 PM", "1:00 PM")])
        self.assertEqual(self.pending(), ([], []))

    def test_approving_from_the_request_side_moves_the_rest_too(self):
        i = self.shift(("12:00", "13:00"))
        self.ask(i["in"], ("12:00", "12:30", i["s0"], i["e0"]), ("12:45", "13:00", "", ""))
        T.decide_punch_request(self.pending()[0][0].id, T.PunchRequestDecision(status="approved"), user=dict(ADMIN), db=self.db)
        self.assertEqual(self.breaks(), [("12:00 PM", "12:30 PM"), ("12:45 PM", "1:00 PM")])

    def test_rejecting_one_part_rejects_all_and_changes_nothing(self):
        i = self.shift(("12:00", "13:00"))
        self.ask(i["in"], ("12:00", "12:30", i["s0"], i["e0"]), ("12:45", "13:00", "", ""))
        self.decide("rejected", note="The camera says 1:00")
        self.assertEqual(self.pending(), ([], []))
        self.assertEqual(self.breaks(), [("12:00 PM", "1:00 PM")])
        said = self.db.query(models.NexusNotification).filter_by(recipient=EMP, title="Break Change Rejected").all()
        self.assertEqual(len(said), 1)
        self.assertIn("Reason: The camera says 1:00", said[0].body)

    def test_a_removed_break_comes_off_whole(self):
        i = self.shift(("12:00", "12:30"))
        self.ask(i["in"])
        self.assertEqual(len(self.pending()[0]), 2)
        self.decide("approved")
        self.assertEqual(self.live(), [])

    def test_only_the_start_never_recorded(self):
        i = self.shift()
        end = self.punch("break_end", "12:30")
        self.ask(i["in"], ("12:00", "12:30", "", end))
        self.assertEqual([(r.action, r.punch_kind) for r in self.pending()[0]], [("add", "break_start")])
        self.decide("approved")
        self.assertEqual(self.breaks(), [("12:00 PM", "12:30 PM")])

    def test_asking_again_replaces_the_first_ask(self):
        i = self.shift(("12:00", "12:30"))
        self.ask(i["in"], ("13:00", "13:30", i["s0"], i["e0"]))
        self.ask(i["in"], ("12:00", "12:45", i["s0"], i["e0"]))
        self.assertEqual([p.id for p in self.pending()[1]], [i["e0"]])
        self.decide("approved")
        self.assertEqual(self.breaks(), [("12:00 PM", "12:45 PM")])

    def test_putting_it_back_takes_the_ask_back(self):
        i = self.shift(("12:00", "12:30"))
        self.ask(i["in"], ("13:00", "13:30", i["s0"], i["e0"]))
        self.assertTrue(self.ask(i["in"], ("12:00", "12:30", i["s0"], i["e0"]))["withdrawn"])
        self.assertEqual(self.pending(), ([], []))

    def test_cancelling_one_part_cancels_the_change(self):
        i = self.shift(("12:00", "13:00"))
        self.ask(i["in"], ("12:00", "12:30", i["s0"], i["e0"]), ("12:45", "13:00", "", ""))
        T.cancel_punch_request(self.pending()[0][0].id, user=dict(ME), db=self.db)
        self.assertEqual(self.pending(), ([], []))

    def test_an_ask_that_no_longer_fits_is_refused_in_words(self):
        i = self.shift(("12:00", "12:30"))
        self.ask(i["in"], ("14:00", "14:15", i["s0"], i["e0"]))
        self.db.get(models.TimePunch, i["out"]).at = utc("13:00")
        self.db.commit()
        self.refused(lambda: self.decide("approved"), "Sam's time sheet changed after they asked", 409)
        self.assertEqual(self.breaks(), [("12:00 PM", "12:30 PM")])
        self.decide("rejected")

    def test_a_long_day_can_be_confirmed(self):
        i = self.shift(("17:00", ""), start="6:00", end="")
        self.refused(lambda: self.ask(i["in"], ("17:00", "17:30", i["s0"], "")), "", 422)
        self.assertEqual(self.pending(), ([], []))
        self.ask(i["in"], ("17:00", "17:30", i["s0"], ""), confirm_long=True)
        self.decide("approved")
        self.assertEqual(self.breaks(), [("5:00 PM", "5:30 PM")])

    def test_a_break_inside_a_shift_still_waiting_for_approval(self):
        self.shift(start="6:00", end="10:00")
        for kind, at in (("in", "12:00"), ("out", "18:00")):
            T.create_punch_request(T.PunchRequestIn(action="add", punch_kind=kind, at=utc(at), reason="Forgot", tz_offset_min=420), user=dict(ME), db=self.db)
        ref = next(r.id for r in self.pending()[0] if r.punch_kind == "in")
        self.ask(ref, ("14:00", "14:30", "", ""))
        start = next(r for r in self.pending()[0] if r.punch_kind == "break_start")
        T.decide_punch_request(start.id, T.PunchRequestDecision(status="approved"), user=dict(ADMIN), db=self.db)
        self.assertEqual(self.pending(), ([], []))
        self.assertEqual(self.day()["workedMin"], 240 + 330)

    def test_an_ask_needs_a_reason_and_is_ones_own(self):
        i = self.shift(("12:00", "12:30"))
        self.refused(lambda: self.ask(i["in"], ("12:00", "12:45", i["s0"], i["e0"]), note=" "), "Please give a reason")
        self.refused(lambda: B.request_shift_breaks(i["in"], B.BreakRequestIn(note="x"), user={"email": "other@x.com", "level": 1}, db=self.db), "no longer on the time sheet", 404)

    def test_the_approver_sees_one_line(self):
        import approvals_inbox
        i = self.shift(("12:00", "13:00"))
        self.ask(i["in"], ("12:00", "12:30", i["s0"], i["e0"]), ("12:45", "13:00", "", ""))
        rows = approvals_inbox._punch_fixes(self.db, dict(ADMIN), {})
        self.assertEqual([r["title"] for r in rows], [f"Break Change - {ON} 12:00 PM - 1:00 PM to 12:00 PM - 12:30 PM and 12:45 PM - 1:00 PM"])
        self.assertEqual(self.db.query(models.NexusNotification).filter_by(recipient="boss@x.com").count(), 1)

    def test_the_card_carries_what_the_sheet_reads(self):
        """BreakEditor and shiftsWithAsks work from these keys."""
        i = self.shift(("12:00", "13:00"))
        self.ask(i["in"], ("12:00", "12:30", i["s0"], i["e0"]), ("12:45", "13:00", "", ""))
        card = T._compute_timecard(self.db, EMP, DAY, DAY)
        fix = {r["fixId"] for r in card["pendingRequests"]} | {card["punchMeta"][i["e0"]]["fixId"]}
        self.assertEqual(len(fix), 1)
        self.assertTrue(all(r["status"] == "pending" and r["fixText"] and r["punchKind"] and r["at"] for r in card["pendingRequests"]))
        m = card["punchMeta"][i["e0"]]
        self.assertEqual((m["editStatus"], m["pendingAt"], m["localDate"]), ("pending", utc("12:30"), DAY))
        self.assertIn("12:45 PM", m["fixText"])

    # ── what the second review found ──
    def test_back_to_back_shifts_keep_their_own_clock_out(self):
        a = self.shift(start="6:00", end="12:00")
        b = self.shift(("14:00", "14:10"), start="12:00", end="17:00")       # the same second
        self.save(b["in"], ("14:00", "14:20", b["s0"], b["e0"]))
        B.delete_worked_shift(b["in"], user=dict(ADMIN), db=self.db)
        self.assertEqual(self.db.get(models.TimePunch, a["out"]).voided, 0)
        self.assertEqual(self.live(), [])
        self.assertEqual(self.day()["workedMin"], 360)

    def test_a_shift_whose_times_changed_is_not_deleted_blind(self):
        a = self.shift(end="")
        out = self.punch("out", "14:30")
        self.refused(lambda: B.delete_worked_shift(a["in"], B.DeleteShiftIn(out_id=""), user=dict(ADMIN), db=self.db), "changed while you had it open", 409)
        self.assertEqual(B.delete_worked_shift(a["in"], B.DeleteShiftIn(out_id=out), user=dict(ADMIN), db=self.db)["removed"], 2)

    def ask_punch(self, kind, at, day=DAY):
        T.create_punch_request(T.PunchRequestIn(action="add", punch_kind=kind, at=utc(at, day), reason="Forgot", tz_offset_min=420), user=dict(ME), db=self.db)
        return next(r for r in self.pending()[0] if r.at == utc(at, day) and r.punch_kind == kind)

    def test_an_open_shift_leaves_another_days_asks_alone(self):
        a = self.shift(end="")
        later = (T.date.fromisoformat(DAY) + T.timedelta(days=4)).isoformat()
        for kind, at in (("in", "9:00"), ("break_start", "12:00"), ("break_end", "12:30"), ("out", "17:30")):
            self.ask_punch(kind, at, later)
        self.save(a["in"], ("10:00", "10:10", "", ""))
        self.assertEqual(len(self.pending()[0]), 4)
        self.ask(a["in"], ("10:00", "10:20", *[p.id for p in sorted(
            (p for p in self.db.query(models.TimePunch).all() if p.kind.startswith("break")), key=lambda p: p.at)]))
        self.assertEqual(len(self.pending()[0]), 4)

    def edit(self, pid, at):
        return T.request_punch_edit(T.PunchEditIn(punch_id=pid, at=utc(at), reason="Later than that"), user=dict(ME), db=self.db)

    def test_a_new_time_for_one_punch_replaces_the_whole_ask(self):
        i = self.shift(("12:00", "12:30"))
        self.ask(i["in"], ("11:00", "11:30", i["s0"], i["e0"]))
        self.edit(i["e0"], "12:50")
        self.assertEqual([p.id for p in self.pending()[1]], [i["e0"]])
        self.assertEqual(T._serialize(self.pending()[1][0])["fixText"], "")       # nobody reads 11:30 and approves 12:50
        self.decide("approved")
        self.assertEqual(self.breaks(), [("12:00 PM", "12:50 PM")])

    def test_a_decided_change_says_nothing_about_the_next_edit(self):
        i = self.shift(("12:00", "12:30"))
        self.ask(i["in"], ("13:00", "13:30", i["s0"], i["e0"]))
        self.decide("approved")
        self.edit(i["e0"], "13:10")
        p = self.db.get(models.TimePunch, i["e0"])
        self.assertEqual((p.fix_id, T._serialize(p)["fixText"]), ("", ""))
        self.decide("approved")
        self.assertEqual(self.breaks(), [("1:00 PM", "1:10 PM")])

    def test_a_break_start_cannot_be_proposed_past_its_own_end(self):
        i = self.shift(("12:00", "12:30"))
        self.refused(lambda: self.edit(i["s0"], "13:00"), "Use Edit Breaks")

    def test_an_added_break_is_refused_once_its_shift_is_shorter(self):
        i = self.shift()
        self.ask(i["in"], ("14:00", "14:15", "", ""))
        T.adjust_punch(i["out"], T.PunchAdjust(at=utc("13:00")), user=dict(ADMIN), db=self.db)
        self.refused(lambda: self.decide("approved"), "changed after they asked", 409)
        self.assertEqual(self.live(), [])

    def test_a_break_whose_shift_was_rejected_never_goes_in(self):
        a, z = self.ask_punch("in", "9:00"), self.ask_punch("out", "17:00")
        self.ask(a.id, ("12:00", "12:30", "", ""))
        for r in (a, z):
            T.decide_punch_request(r.id, T.PunchRequestDecision(status="rejected"), user=dict(ADMIN), db=self.db)
        self.refused(lambda: self.decide("approved"), "changed after they asked", 409)
        self.assertEqual(self.live(), [])

    def test_a_finalized_night_shift_is_closed_to_its_morning_break(self):
        i = self.shift(("25:00", "25:30"), start="22:00", end="30:00")
        nxt = (T.date.fromisoformat(DAY) + T.timedelta(days=1)).isoformat()
        for k in ("s0", "e0", "out"):
            self.db.get(models.TimePunch, i[k]).local_date = nxt
        self.db.commit()
        self.ask(i["in"], ("25:00", "26:00", i["s0"], i["e0"]))
        self.db.add(models.TimeApproval(id="f", employee_email=EMP, period_start=DAY, period_end=DAY, kind="final", revoked=0, note="{}"))
        self.db.commit()
        self.refused(lambda: self.decide("approved"), "finalized", 403)
        self.assertEqual(self.breaks(), [("1:00 AM", "1:30 AM")])

    def test_a_note_leaves_the_employees_ask_waiting(self):
        i = self.shift(("12:00", "12:30"))
        self.ask(i["in"], ("12:00", "12:45", i["s0"], i["e0"]))
        T.adjust_punch(i["e0"], T.PunchAdjust(at=utc("12:30"), adjust_note="Gate 2"), user=dict(ADMIN), db=self.db)
        self.assertEqual(len(self.pending()[1]), 1)

    def test_a_break_the_clock_out_closed_does_not_block_lunch(self):
        i = self.shift(("12:00", "12:30"), ("14:10", ""))
        self.save(i["in"], ("11:00", "11:30", i["s0"], i["e0"]), ("14:10", "", i["s1"], ""))
        self.assertEqual(self.breaks(), [("11:00 AM", "11:30 AM"), ("2:10 PM", "")])
        # ...but taking an end off is not the same as never having had one.
        self.refused(lambda: self.save(i["in"], ("11:00", "", i["s0"], "")), "Say when the break")

    def test_another_fix_never_pulls_half_a_break_change_along(self):
        i = self.shift(("10:00", "10:10"), end="")
        out = self.ask_punch("out", "14:30")
        self.ask(i["in"], ("9:00", "9:10", "", ""), ("10:00", "10:10", i["s0"], i["e0"]), ("12:00", "12:30", "", ""))
        T.decide_punch_request(out.id, T.PunchRequestDecision(status="approved"), user=dict(ADMIN), db=self.db)
        self.assertEqual(len(self.pending()[0]), 4)
        self.decide("approved")
        self.assertEqual(self.breaks(), [("9:00 AM", "9:10 AM"), ("10:00 AM", "10:10 AM"), ("12:00 PM", "12:30 PM")])

    # ── deleting a shift ──
    def test_delete_takes_the_breaks_too(self):
        i = self.shift(("12:00", "12:30"))
        self.punch("break_end", "11:30")
        self.assertEqual(B.delete_worked_shift(i["in"], user=dict(ADMIN), db=self.db)["removed"], 5)
        self.shift()
        self.assertEqual(self.day()["workedMin"], 510)   # the old lunch does not come back

    # ── the single-punch routes ──
    def add(self, kind, hhmm):
        return T.manager_add_punch(T.ManagerPunchIn(employee_email=EMP, kind=kind, at=utc(hhmm), tz_offset_min=420),
                                   user=dict(ADMIN), db=self.db)

    def test_a_punch_that_would_not_count_is_refused(self):
        self.shift(("12:00", "12:30"))
        self.refused(lambda: self.add("break_start", "12:10"), "already running at 12:10 PM")
        self.refused(lambda: self.add("break_start", "12:00"), "already running at 12:00 PM")
        self.refused(lambda: self.add("break_end", "9:00"), "No break is running at 9:00 AM")
        self.refused(lambda: self.add("break_start", "11:00"), "without its other half")   # it would swallow the 12:00 one
        self.refused(lambda: self.add("break_end", "12:10"), "without its other half")
        self.add("break_start", "13:00")
        self.add("break_end", "13:10")
        self.assertEqual(len(self.live()), 4)

    def test_a_move_may_not_strand_the_other_half(self):
        i = self.shift(("12:00", "12:30"))
        def go(t):
            return T.adjust_punch(i["s0"], T.PunchAdjust(at=utc(t)), user=dict(ADMIN), db=self.db)
        self.refused(lambda: go("13:00"), "Use Edit Breaks")
        go("11:45")
        self.assertEqual(self.day()["workedMin"], 465)


if __name__ == "__main__":
    unittest.main()
