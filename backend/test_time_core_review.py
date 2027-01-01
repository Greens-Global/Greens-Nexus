"""
The Workday review's core time fixes (12/31/2026).

A shift belongs to the day it started, across a pay period line too: no lone
clock-out on the next period's first day, and a finalized shift cannot be
changed through its clock-out after midnight. Plus who may finalize and take
back a sign-off, what an approver saw, a clear clock, and the lists' statements.

    python -m pytest test_time_core_review.py
"""
import csv
import io
from datetime import date, datetime, timedelta, timezone
from unittest import mock

from fastapi import HTTPException
from sqlalchemy import event

from test_timesheet_review_matrix import MatrixCase, EMP, MGR, HR, ADMIN, OTHER

import ca_breaks  # noqa: E402
import database  # noqa: E402
import models  # noqa: E402
import scoped_settings  # noqa: E402
import timesheet_review as tsr  # noqa: E402
from routers import timeclock as tc  # noqa: E402

MGR_U = {"email": MGR, "level": 3}
HR_U = {"email": HR, "level": 4}


def day(iso, n):
    return (date.fromisoformat(iso) + timedelta(days=n)).isoformat()


class Case(MatrixCase):
    def setUp(self):
        super().setUp()
        self.db.query(models.TimecardNote).delete()
        self.db.query(models.NexusSetting).filter(models.NexusSetting.key.like("timeclock_%")).delete(synchronize_session=False)
        self.db.add(models.PayrollRate(employee_email=EMP, hourly_rate=20, overtime_rule="federal"))
        self.db.commit()
        self.next = day(self.pe, 1)          # the next period's first day

    def _night(self, first):
        """10 PM on `first` to 6 AM, a break at 1 AM."""
        nx = day(first, 1)
        for d, kind, at in ((first, "in", "22:00:00"), (nx, "break_start", "01:00:00"), (nx, "break_end", "01:30:00"), (nx, "out", "06:00:00")):
            self._punch(d, kind, at)
        self.db.commit()
        return f"p-{nx}-out-06:00:00"

    def _finalize(self, s=None, e=None):
        tc.finalize_timecard(tc.FinalizeIn(email=EMP, start=s or self.ps, end=e or self.pe), user=HR_U, db=self.db)
        self.db.expire_all()

    def _card(self, s=None, e=None):
        self.db.expire_all()
        return tc._compute_timecard(self.db, EMP, s or self.ps, e or self.pe)

    def refused(self, code, fn, words=""):
        with self.assertRaises(HTTPException) as x:
            fn()
        self.assertEqual(x.exception.status_code, code, x.exception.detail)
        self.assertIn(words, str(x.exception.detail))
        self.db.rollback()
        return x.exception.detail


class AcrossThePeriodLine(Case):
    def test_the_next_period_has_no_lone_clock_out(self):
        self._night(self.pe)
        _s, nend = tc._pay_period(self.next)
        self.assertEqual(tc._period_exceptions(self.db, EMP, self.next, nend), [])
        after = self._card(self.next, nend)
        self.assertEqual((after["days"], after["totals"]["missingPunches"]), ([], 0))
        # ...and the hours are all on the period it started in, its break out.
        self.assertEqual(tc._period_exceptions(self.db, EMP, self.ps, self.pe), [])
        self.assertEqual(self._card()["totals"]["workedMin"], 7 * 60 + 450)

    def test_a_real_lone_clock_out_still_blocks(self):
        self._punch(self.next, "out", "06:00:00")
        self.db.commit()
        _s, nend = tc._pay_period(self.next)
        self.assertEqual([e["type"] for e in tc._period_exceptions(self.db, EMP, self.next, nend)], ["out_without_in"])
        # A clock-out too late to close the evening before's shift is one as well.
        self._punch(self.pe, "in", "10:00:00")
        self.db.commit()
        self.assertEqual([e["type"] for e in tc._period_exceptions(self.db, EMP, self.next, nend)], ["out_without_in"])
        self.assertEqual([e["type"] for e in tc._period_exceptions(self.db, EMP, self.ps, self.pe)], ["missing_out"])

    def test_a_clock_in_asked_for_the_evening_before_counts_when_submitting(self):
        self._punch(self.next, "out", "06:00:00")
        self.db.add(models.PunchRequest(id="r-in", employee_email=EMP, action="add", punch_kind="in", status="pending",
                                        at=f"{self.pe}T22:00:00", local_date=self.pe, tz_offset_min=0, created_at="x"))
        self.db.commit()
        _s, nend = tc._pay_period(self.next)
        self.assertTrue(tc._blocking_exceptions(self.db, EMP, self.next, nend))
        self.assertFalse(tc._blocking_exceptions(self.db, EMP, self.next, nend, with_pending=True))
        self.db.query(models.PunchRequest).delete()
        self.db.commit()

    def test_the_team_list_keeps_the_night_shift_on_its_own_period(self):
        self._night(self.pe)
        _s, nend = tc._pay_period(self.next)
        row = next(r for r in tc._team_rows(self.db, self.next, nend) if r["email"] == EMP)
        self.assertEqual((row["days"], row["workedMin"]), ({}, 0))
        row = next(r for r in tc._team_rows(self.db, self.ps, self.pe) if r["email"] == EMP)
        self.assertEqual(row["workedMin"], 7 * 60 + 450)
        self.assertEqual(row["days"][self.pe]["flags"], [])

    def test_the_day_after_is_not_in_the_counts(self):
        scoped_settings.save(self.db, tc._AUTOLUNCH_KEY, "", {"enabled": True, "afterMin": 360, "deductMin": 30}, "t")
        for kind, at in (("in", "08:00:00"), ("out", "16:00:00"), ("in", "17:00:00")):
            self._punch(self.next, kind, at)
        self.db.commit()
        p = self.db.query(models.TimePunch).filter_by(id=f"p-{self.next}-in-08:00:00").first()
        p.adjusted_by, p.edit_status = MGR, "pending"
        self.db.commit()
        t = self._card()["totals"]
        self.assertEqual((t["missingPunches"], t["editedPunches"], t["pendingEdits"], t["deductedMin"]), (0, 0, 0, 30))


class FinalizedNightShift(Case):
    def setUp(self):
        super().setUp()
        self.out = self._night(self.pe)
        self._finalize()
        self.was = self._card()["totals"]["workedMin"]

    def tearDown(self):
        self.assertEqual(self._card()["totals"]["workedMin"], self.was)      # nothing below moved a locked hour
        super().tearDown()

    def test_its_clock_out_cannot_be_moved_or_voided(self):
        for body in (tc.PunchAdjust(at=f"{self.next}T03:00:00"), tc.PunchAdjust(void=True)):
            self.refused(403, lambda b=body: tc.adjust_punch(self.out, b, user=MGR_U, db=self.db), "finalized")

    def test_nothing_is_added_inside_it(self):
        for kind in ("out", "in", "break_start"):
            self.refused(403, lambda k=kind: tc.manager_add_punch(tc.ManagerPunchIn(
                employee_email=EMP, kind=k, at=f"{self.next}T03:00:00"), user=MGR_U, db=self.db), "finalized")
        made = tc.manager_add_punch(tc.ManagerPunchIn(employee_email=EMP, kind="in", at=f"{self.next}T08:00:00"), user=MGR_U, db=self.db)
        self.assertEqual(made["localDate"], self.next)                       # the open day itself takes time

    def test_nor_asked_for_or_approved(self):
        e = {"email": EMP, "level": 1}
        self.refused(403, lambda: tc.request_punch_edit(tc.PunchEditIn(punch_id=self.out, at=f"{self.next}T05:00:00"), user=e, db=self.db), "finalized")
        self.refused(403, lambda: tc.create_punch_request(tc.PunchRequestIn(action="remove", target_punch_id=self.out, reason="wrong"),
                                                          user=e, db=self.db), "finalized")
        p = self.db.get(models.TimePunch, self.out)
        p.pending_at, p.edit_status = f"{self.next}T05:00:00", "pending"
        self.db.add(models.PunchRequest(id="r-rm", employee_email=EMP, action="remove", punch_kind="out", status="pending",
                                        target_punch_id=self.out, local_date=self.next, tz_offset_min=0, created_at="x"))
        self.db.commit()
        self.refused(403, lambda: tc.decide_punch_request("r-rm", tc.PunchRequestDecision(status="approved"), user=MGR_U, db=self.db), "finalized")
        self.refused(403, lambda: tc.decide_punch_edit(self.out, tc.PunchEditDecision(status="approved"), user=MGR_U, db=self.db), "finalized")
        # Saying no changes no hours, so it always goes through.
        out = tc.decide_punch_edit(self.out, tc.PunchEditDecision(status="rejected", note="No"), user=MGR_U, db=self.db)
        self.assertEqual(out["editStatus"], "rejected")

    def test_its_days_are_the_shift_s_and_its_own(self):
        self.assertEqual(tc._time_days(self.db, EMP, f"{self.next}T06:00:00", self.next), [self.pe, self.next])
        self.assertEqual(tc._time_days(self.db, EMP, f"{self.next}T09:00:00", self.next), [self.next])


class SigningNightShift(Case):
    def test_changing_its_clock_out_brings_it_back_to_the_manager(self):
        out = self._night(self.pe)
        self._to("signing")
        tc.adjust_punch(out, tc.PunchAdjust(at=f"{self.next}T05:00:00"), user=MGR_U, db=self.db)
        self.assertEqual(self._status(), "with_manager")


class SignOffs(Case):
    def _final(self):
        return self.db.query(models.TimeApproval).filter_by(employee_email=EMP, kind="final", revoked=0).first()

    def test_a_finalized_sheet_is_opened_only_by_unlock(self):
        self._finalize()
        fid = self._final().id
        for who in (MGR_U, {"email": ADMIN, "level": 5}):
            self.refused(403, lambda w=who: tc.revoke_approval(fid, user=w, db=self.db), "Unlock")
        self.assertTrue(self._final())
        rows = tc.team_timesheet(self.ps, self.pe, user=MGR_U, db=self.db)["rows"]
        row = next(r for r in rows if r["email"] == EMP)
        self.assertTrue(row["finalized"])
        self.assertNotIn(fid, str(row))

    def test_a_manager_approval_is_taken_back_but_never_ones_own(self):
        a = tc.approve_timecard(tc.ApprovalIn(email=EMP, start=self.ps, end=self.pe), user=MGR_U, db=self.db)
        self.refused(403, lambda: tc.revoke_approval(a["id"], user={"email": EMP, "level": 4}, db=self.db))
        self.assertEqual(tc.revoke_approval(a["id"], user=MGR_U, db=self.db), {"ok": True})

    def test_a_voided_punch_makes_an_approval_stale(self):
        tc.approve_timecard(tc.ApprovalIn(email=EMP, start=self.ps, end=self.pe), user=MGR_U, db=self.db)
        self.assertFalse(tc._signoff_state(self.db, EMP, self.ps, self.pe)["approval"]["stale"])
        p = self.db.get(models.TimePunch, f"p-{self.ps}-out-23:00:00")
        p.voided, p.adjusted_at = 1, "2099-01-01T00:00:00"
        self.db.commit()
        self.assertTrue(tc._signoff_state(self.db, EMP, self.ps, self.pe)["approval"]["stale"])
        row = next(r for r in tc.team_timesheet(self.ps, self.pe, user=MGR_U, db=self.db)["rows"] if r["email"] == EMP)
        self.assertTrue(row["approval"]["stale"])

    def test_the_finalize_route_checks_who_asks(self):
        body = tc.FinalizeIn(email=EMP, start=self.ps, end=self.pe)
        with mock.patch.object(tc, "_visible_emails", return_value={OTHER}):
            self.refused(403, lambda: tc.finalize_route(body, user={"email": ADMIN, "level": 4}, db=self.db), "companies")
        self.refused(403, lambda: tc.finalize_route(body, user={"email": OTHER, "level": 4}, db=self.db), "Only HR")
        self.assertTrue(tc.finalize_route(body, user={"email": ADMIN, "level": 5}, db=self.db)["finalized"])

    def test_finalize_records_the_hours_paid(self):
        scoped_settings.save(self.db, tc._AUTOLUNCH_KEY, "", {"enabled": True, "afterMin": 360, "deductMin": 30}, "t")
        self.db.commit()
        self._finalize()
        self.assertEqual(self._final().worked_min, 390)
        self.assertEqual(self._card()["totals"]["workedMin"], 390)

    def test_a_finalized_sheet_keeps_its_company_rules(self):
        self._finalize()
        for key, cfg in ((tc._AUTOLUNCH_KEY, {"enabled": True, "afterMin": 360, "deductMin": 30}),
                         (tc._ROUNDING_KEY, {"enabled": True, "nearestMin": 15})):
            scoped_settings.save(self.db, key, "", cfg, "t")
        self.db.commit()
        card = self._card()
        self.assertEqual(card["totals"]["workedMin"], 420)
        self.assertFalse(card["autoLunch"]["enabled"])
        # One finalized before the rules were kept still reads today's.
        import json
        f = self._final()
        snap = json.loads(f.note)
        snap.pop("timeRules")
        f.note = json.dumps(snap)
        self.db.commit()
        self.assertEqual(self._card()["totals"]["workedMin"], 390)


class Correction(Case):
    def _unlock(self):
        tc.unfinalize_timecard(tc.FinalizeIn(email=EMP, start=self.ps, end=self.pe, reason="Wrong lunch"), user=HR_U, db=self.db)

    def test_a_pay_setting_or_a_rate_changed_since_needs_a_new_signature(self):
        self._to("completed")
        self._unlock()
        self.assertFalse(tsr.correction_changed(self.db, self._rv()))
        rate = self.db.query(models.PayrollRate).filter_by(employee_email=EMP).first()
        rate.hourly_rate = 25
        self.db.commit()
        self.assertTrue(tsr.correction_changed(self.db, self._rv()))
        self.refused(409, lambda: tsr.relock(self.db, self._rv(), HR), "must sign")
        rate = self.db.query(models.PayrollRate).filter_by(employee_email=EMP).first()
        rate.hourly_rate = 20
        self.db.commit()
        self.assertFalse(tsr.correction_changed(self.db, self._rv()))
        scoped_settings.save(self.db, tc._AUTOLUNCH_KEY, "", {"enabled": True, "afterMin": 360, "deductMin": 30}, "t")
        self.db.commit()
        self.assertTrue(tsr.correction_changed(self.db, self._rv()))

    def test_a_bonus_is_not_a_change(self):
        self._to("completed")
        self._unlock()
        self.db.add(models.TimecardBonus(id="b-1", employee_email=EMP, date=self.pe, description="Spot", amount=50,
                                         created_by=HR, created_at=tc._now_iso()))
        self.db.commit()
        self.db.info.pop("_bonus_emails", None)
        self.assertFalse(tsr.correction_changed(self.db, self._rv()))
        self.db.query(models.TimecardBonus).delete()
        self.db.commit()

    def test_an_early_close_ends_when_it_goes_back_to_the_manager(self):
        for back in (lambda r: tsr.reopen(self.db, r, MGR, "changed the hours"),
                     lambda r: tsr.recall_for_change(self.db, r, MGR, "fix approved")):
            self._fresh()
            self._to("signing")
            r = self._rv()
            r.closed_early = {"through": self.ps, "by": MGR, "how": "email"}
            self.db.commit()
            self.assertEqual(tsr.closed_through(self.db, EMP, self.ps), self.ps)
            back(self._rv())
            self.db.commit()
            self.assertEqual((self._status(), tsr.closed_through(self.db, EMP, self.ps)), ("with_manager", ""))

    def test_a_declined_early_close_ends_too(self):
        self._to("signing")
        r = self._rv()
        r.closed_early = {"through": self.ps, "by": MGR, "how": "email"}
        self.db.commit()
        self._decline(self._parties(r.sign_request_id)["employee"], "I worked Tuesday")
        self.assertEqual((self._status(), tsr.closed_through(self.db, EMP, self.ps)), ("with_manager", ""))


class PunchRules(Case):
    def test_a_punch_is_never_moved_into_the_future(self):
        t = (datetime.now(timezone.utc) + timedelta(days=3)).strftime("%Y-%m-%dT%H:%M:%S")
        self.refused(400, lambda: tc.adjust_punch(f"p-{self.ps}-out-23:00:00", tc.PunchAdjust(at=t), user=MGR_U, db=self.db), "future")

    def test_only_the_time_that_was_read_is_approved(self):
        pid = f"p-{self.ps}-out-23:00:00"
        p = self.db.get(models.TimePunch, pid)
        p.pending_at, p.edit_status = f"{self.ps}T21:00:00", "pending"
        self.db.commit()
        seen = f"{self.ps}T17:00:00"
        self.refused(409, lambda: tc.decide_punch_edit(pid, tc.PunchEditDecision(status="approved", pending_at=seen), user=MGR_U, db=self.db), "9:00 PM")
        out = tc.decide_punch_edit(pid, tc.PunchEditDecision(status="approved", pending_at=f"{self.ps}T21:00:00"), user=MGR_U, db=self.db)
        self.assertEqual(out["at"], f"{self.ps}T21:00:00")

    def test_a_refused_offline_punch_becomes_a_request(self):
        now = datetime.now(timezone.utc).replace(microsecond=0) - timedelta(minutes=30)
        at, today = now.strftime("%Y-%m-%dT%H:%M:%S"), now.strftime("%Y-%m-%d")
        s, e, pt = tsr.period_for(self.db, EMP, today)
        self.db.add(models.TimesheetReview(id="rv-now", employee_email=EMP, period_start=s, period_end=e, pay_type=pt,
                                           manager_email=MGR, rounds=[], last_snapshot={}, status="with_manager", created_at=at))
        self.db.commit()
        body = tc.SelfPunchIn(kind="in", at=at, note="Recorded offline", offline_queue=True, queued_at=at)
        for _ in range(2):                                 # a second replay files no second copy
            d = self.refused(400, lambda: tc.self_manual_punch(body, user={"email": EMP, "level": 1}, db=self.db), "sent to your manager")
            self.assertEqual(d["code"], "sent_as_request")
        reqs = self.db.query(models.PunchRequest).filter_by(employee_email=EMP, status="pending").all()
        self.assertEqual([(r.punch_kind, r.at) for r in reqs], [("in", at)])
        self.assertTrue(self.db.query(models.NexusNotification).filter_by(recipient=MGR, ref_id=reqs[0].id).first())

    def test_the_team_list_keeps_to_the_period_and_to_the_rules_it_was_finalized_with(self):
        self._night(self.pe)                                # 10 PM on the last day to 6 AM after it
        row = next(r for r in tc._team_rows(self.db, self.ps, self.pe) if r["email"] == EMP)
        self.assertEqual(max(row["days"]), self.pe)
        d = day(self.ps, 5)
        self.db.query(models.TimePunch).filter_by(employee_email=EMP, local_date=d).delete()
        self._punch(d, "in", "08:02:00")
        self._punch(d, "out", "16:09:00")
        self.db.commit()
        self._finalize()
        before = (self._card()["totals"]["workedMin"], next(r for r in tc._team_rows(self.db, self.ps, self.pe) if r["email"] == EMP)["workedMin"])
        scoped_settings.save(self.db, tc._ROUNDING_KEY, "", {"enabled": True, "nearestMin": 30}, "t")
        self.db.commit()
        after = (self._card()["totals"]["workedMin"], next(r for r in tc._team_rows(self.db, self.ps, self.pe) if r["email"] == EMP)["workedMin"])
        self.assertEqual(before, after)

    def test_clear_all_keeps_the_other_periods(self):
        for rid, d in (("r-now", self.ps), ("r-old", day(self.ps, -3))):
            self.db.add(models.PunchRequest(id=rid, employee_email=EMP, action="add", punch_kind="in", status="rejected",
                                            at=f"{d}T08:00:00", local_date=d, tz_offset_min=0, created_at="x"))
        self.db.commit()
        self._as(EMP)
        r = self.client.post(f"/timeclock/punch-requests/dismiss-decided?from={self.ps}&to={self.pe}")
        self.assertEqual(r.json(), {"cleared": 1})
        self.assertEqual(self.client.post("/timeclock/punch-requests/dismiss-decided").json(), {"cleared": 1})


class OwnCard(Case):
    def test_the_managers_note_never_reaches_the_person(self):
        self.db.add(models.TimecardNote(id=f"{EMP}|{self.ps}", employee_email=EMP, date=self.ps, note="Watch lunches",
                                        updated_by=MGR, updated_at="x"))
        self.db.commit()
        for custom in (False, True):
            mine = tc.payroll_timecard(EMP, self.ps, self.pe, custom, user={"email": EMP, "level": 4}, _su={}, db=self.db)
            theirs = tc.payroll_timecard(EMP, self.ps, self.pe, custom, user=HR_U, _su={}, db=self.db)
            self.assertEqual((mine["notes"], theirs["notes"][self.ps]["note"]), ({}, "Watch lunches"))

    def test_the_default_period_is_the_persons_own_today(self):
        with mock.patch.object(tc, "_employee_today", return_value=self.pe):
            self.assertEqual(tc.my_payroll("", user={"email": EMP, "level": 1}, db=self.db)["periodEnd"], self.pe)

    def test_the_export_prints_the_punch_on_its_own_clock(self):
        for p in self.db.query(models.TimePunch).all():
            p.tz_offset_min = 480
        self.db.commit()
        with mock.patch.object(tc, "_visible_emails", return_value={EMP}):
            res = tc.export_csv(self.ps, self.pe, "summary", user=HR_U, _su={}, db=self.db)

        async def read():
            return "".join([c async for c in res.body_iterator])
        import asyncio
        row = next(r for r in csv.DictReader(io.StringIO(asyncio.run(read()))) if r["Date"] == self.ps)
        self.assertEqual((row["First In"], row["Last Out"]), ("8:00 AM", "3:00 PM"))


class MealCheck(Case):
    def test_a_paid_rest_break_is_time_worked(self):
        seg = {"in": "2026-12-01T08:00:00", "out": "2026-12-01T13:05:00", "flags": [],
               "breaks": [{"start": "2026-12-01T10:00:00", "end": "2026-12-01T10:10:00", "min": 10, "paidMin": 10}]}
        self.assertEqual(ca_breaks.detect_day([seg])["status"], "missed")
        seg["breaks"][0]["paidMin"] = 0
        self.assertIsNone(ca_breaks.detect_day([seg]))


class Statements(Case):
    def _count(self, fn):
        n = []
        hook = lambda *a: n.append(1)   # noqa: E731
        event.listen(database.engine, "before_cursor_execute", hook)
        try:
            self.db.expire_all()
            self.db.info.clear()
            fn()
        finally:
            event.remove(database.engine, "before_cursor_execute", hook)
        return len(n)

    def _people(self, a, b):
        for i in range(a, b):
            em = f"p{i}@greensglobal.com"
            self.db.add(models.NexusEmployee(id=f"id-p{i}", work_email=em, first_name=f"P{i}", last_name="T", company="ent-ts-review",
                                             manager_email=MGR, status="active", identity_type="internal"))
            self.db.add(models.TimePunch(id=f"pp{i}", employee_email=em, kind="in", at=f"{self.ps}T16:00:00", local_date=self.ps,
                                         tz_offset_min=480, lat="33.1", lng="-117.1", accuracy_m=10, created_at="x"))
            self.db.add(models.PunchRequest(id=f"rq{i}", employee_email=em, action="add", punch_kind="out", status="pending",
                                            at=f"{self.ps}T23:00:00", local_date=self.ps, tz_offset_min=480, created_at="x"))
        self.db.commit()

    def test_the_lists_cost_the_same_for_more_people(self):
        calls = {"requests": lambda: tc.list_punch_requests("pending", user=MGR_U, db=self.db),
                 "team": lambda: tc.team_timesheet(self.ps, self.pe, user=MGR_U, db=self.db),
                 "exceptions": lambda: tc.list_exceptions(self.ps, self.pe, user=MGR_U, db=self.db)}
        self._people(0, 3)
        few = {k: self._count(f) for k, f in calls.items()}
        self._people(3, 12)
        many = {k: self._count(f) for k, f in calls.items()}
        for k in calls:
            self.assertLessEqual(many[k], few[k], k)
        self.assertEqual(len(calls["exceptions"]()), 12)
        rows = calls["requests"]()
        self.assertEqual({(r["timeZone"], r["scheduleNote"]) for r in rows}, {("America/Los_Angeles", "No shift was scheduled that day.")})

    def tearDown(self):
        self.db.query(models.PunchRequest).delete()
        self.db.commit()
        super().tearDown()


del MatrixCase
