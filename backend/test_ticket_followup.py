"""
A parked ticket's follow-up day (Neil, 12/05/2026 - "Nothing Rots",
ticket_followup.py).

A ticket moved to Waiting for User / Waiting for Vendor / On Hold gets the
moment it comes back to its assignee: two business days later at 9:00 AM on
the ticket company's clock unless the save picked a day. Leaving those states
by any path clears it. The scan bells the assignee ONCE per follow-up day, in
one row updated in place, and never changes a status.

Uses a throwaway sqlite file. No network: BackgroundTasks are never run.
"""
import os
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"

from fastapi import BackgroundTasks, HTTPException

import database
import models
import ticket_followup
import ticket_sla
from routers.task_util import now_iso
from routers import tickets as T

REQUESTER = {"email": "elena.ruiz@greensglobal.com", "level": 1}
AGENT = {"email": "agent@greensglobal.com", "level": 3}
PT = ZoneInfo("America/Los_Angeles")


def _utc(y, mo, d, h=0, mi=0):
    return datetime(y, mo, d, h, mi, tzinfo=timezone.utc)


def tearDownModule():
    database.engine.dispose()
    os.remove(_tmp_db.name)


class _Base(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        models.Base.metadata.create_all(bind=database.engine)

    def setUp(self):
        import auth
        self._grants = auth._grants_for
        auth._grants_for = lambda email, db: ({"tickets": 99} if email == AGENT["email"] else {})
        self.db = database.SessionLocal()
        for m in (models.TaskTicket, models.TaskComment, models.TicketTeamsMessage, models.TaskActivity,
                  models.NexusNotification, models.TaskNotification, models.NexusEmployee):
            self.db.query(m).execution_options(include_confidential=True, include_deleted=True).delete()
        self.db.add(models.NexusEmployee(id="e-req", first_name="Elena", last_name="Ruiz",
                                         work_email=REQUESTER["email"], status="active", deleted_at=""))
        self.db.commit()

    def tearDown(self):
        import auth
        auth._grants_for = self._grants
        self.db.close()

    def _ticket(self, tid="t1", **over):
        now = now_iso()
        base = dict(id=tid, code="000027", subject="Printer jam", status="in_progress", priority="medium",
                    requester_email=REQUESTER["email"], assignee_email=AGENT["email"],
                    first_response_at=now, created_at=now, modified_at=now)
        base.update(over)
        self.db.add(models.TaskTicket(**base))
        self.db.commit()
        return self._get(tid)

    def _get(self, tid="t1"):
        self.db.expire_all()
        return (self.db.query(models.TaskTicket).execution_options(include_confidential=True)
                .filter(models.TaskTicket.id == tid).first())

    def _save(self, user=AGENT, tid="t1", **fields):
        return T.update_ticket(tid, T.TicketUpdate(**fields), BackgroundTasks(), user=user, db=self.db)

    def _bells(self, who=AGENT["email"]):
        return (self.db.query(models.NexusNotification)
                .filter(models.NexusNotification.recipient == who,
                        models.NexusNotification.type == "task_ticket_follow_up").all())


class DefaultDayTests(_Base):
    def test_two_business_days_at_nine_on_the_company_clock(self):
        t = self._ticket()
        # Tuesday 12/01/2026, 10:00 AM in California.
        at = ticket_sla.parse(ticket_followup.default_at(self.db, t, _utc(2026, 12, 1, 18)))
        local = at.astimezone(PT)
        self.assertEqual((local.year, local.month, local.day, local.hour, local.minute), (2026, 12, 3, 9, 0))

    def test_the_default_day_skips_a_weekend(self):
        t = self._ticket()
        # Thursday 12/03/2026 -> Friday is one, Saturday and Sunday do not count, Monday is two.
        thu = ticket_sla.parse(ticket_followup.default_at(self.db, t, _utc(2026, 12, 3, 18))).astimezone(PT)
        self.assertEqual((thu.month, thu.day, thu.weekday(), thu.hour), (12, 7, 0, 9))
        # Friday 12/04/2026 -> Tuesday.
        fri = ticket_sla.parse(ticket_followup.default_at(self.db, t, _utc(2026, 12, 4, 18))).astimezone(PT)
        self.assertEqual((fri.month, fri.day, fri.weekday()), (12, 8, 1))
        # Saturday 12/05/2026 -> Tuesday as well (Monday is one, Tuesday is two).
        sat = ticket_sla.parse(ticket_followup.default_at(self.db, t, _utc(2026, 12, 5, 18))).astimezone(PT)
        self.assertEqual((sat.month, sat.day), (12, 8))

    def test_the_constant_is_two(self):
        self.assertEqual(ticket_followup.FOLLOW_UP_BUSINESS_DAYS, 2)

    def test_the_day_is_read_on_california_time_not_utc(self):
        t = self._ticket()
        # 2:00 AM UTC on Wednesday 12/02 is still Tuesday 12/01 in California.
        at = ticket_sla.parse(ticket_followup.default_at(self.db, t, _utc(2026, 12, 2, 2))).astimezone(PT)
        self.assertEqual((at.month, at.day), (12, 3))


class SaveTests(_Base):
    def test_parking_a_ticket_sets_the_default_day(self):
        self._ticket()
        for status in ("waiting_user", "waiting_vendor", "on_hold"):
            with self.subTest(status=status):
                t = self._get()
                t.status, t.follow_up_at = "in_progress", ""
                self.db.commit()
                out = self._save(status=status)
                t = self._get()
                at = ticket_sla.parse(t.follow_up_at)
                self.assertIsNotNone(at)
                local = at.astimezone(PT)
                self.assertEqual((local.hour, local.minute), (9, 0))
                self.assertLess(local.weekday(), 5)
                self.assertGreater(at, datetime.now(timezone.utc))
                self.assertEqual(out["followUpAt"], t.follow_up_at)
                self.assertFalse(out["followUpDue"])
                self.assertEqual(t.status, status)

    def test_a_day_sent_with_the_save_wins(self):
        self._ticket()
        out = self._save(status="waiting_user", followUpAt="2026-12-15")
        # 9:00 AM Pacific Standard Time on 12/15 is 5:00 PM UTC.
        self.assertEqual(self._get().follow_up_at, "2026-12-15T17:00:00+00:00")
        self.assertEqual(out["followUpAt"], "2026-12-15T17:00:00+00:00")

    def test_a_datetime_is_kept_as_that_moment(self):
        self._ticket(status="on_hold", follow_up_at="2026-12-15T17:00:00+00:00")
        self._save(followUpAt="2027-01-04T20:30:00Z")
        self.assertEqual(self._get().follow_up_at, "2027-01-04T20:30:00+00:00")

    def test_a_day_that_is_not_a_day_is_refused(self):
        self._ticket(status="on_hold", follow_up_at="2026-12-15T17:00:00+00:00")
        with self.assertRaises(HTTPException) as cm:
            self._save(followUpAt="next week")
        self.assertEqual(cm.exception.status_code, 400)

    def test_blank_on_a_parked_ticket_takes_the_day_off(self):
        self._ticket(status="waiting_vendor", follow_up_at="2026-12-15T17:00:00+00:00",
                     follow_up_notified_for="2026-12-15T17:00:00+00:00")
        out = self._save(followUpAt="")
        t = self._get()
        self.assertEqual((t.follow_up_at, t.follow_up_notified_for), ("", ""))
        self.assertEqual(out["followUpAt"], "")
        self.assertFalse(out["followUpDue"])
        self.assertEqual(t.status, "waiting_vendor")

    def test_leaving_waiting_clears_it(self):
        self._ticket(status="waiting_user", follow_up_at="2026-12-15T17:00:00+00:00",
                     follow_up_notified_for="2026-12-15T17:00:00+00:00")
        out = self._save(status="in_progress")
        t = self._get()
        self.assertEqual((t.follow_up_at, t.follow_up_notified_for), ("", ""))
        self.assertEqual(out["followUpAt"], "")

    def test_a_day_sent_while_leaving_is_not_kept(self):
        self._ticket(status="waiting_user", follow_up_at="2026-12-15T17:00:00+00:00")
        self._save(status="in_progress", followUpAt="2026-12-20")
        self.assertEqual(self._get().follow_up_at, "")

    def test_resolving_clears_it(self):
        self._ticket(status="on_hold", follow_up_at="2026-12-15T17:00:00+00:00")
        self._save(status="resolved", resolution_note="Replaced the toner.")
        self.assertEqual(self._get().follow_up_at, "")

    def test_the_requesters_reply_that_reopens_it_clears_it(self):
        self._ticket(status="waiting_user", follow_up_at="2026-12-15T17:00:00+00:00",
                     follow_up_notified_for="2026-12-15T17:00:00+00:00")
        t = T._conversation_ticket_or_404(self.db, "t1", lock=True, confidential=True)
        T.post_ticket_comment(self.db, t, REQUESTER, "<p>Here is the photo.</p>", False, BackgroundTasks())
        t = self._get()
        self.assertEqual(t.status, "in_progress")
        self.assertEqual((t.follow_up_at, t.follow_up_notified_for), ("", ""))

    def test_any_status_write_clears_it(self):
        # ticket_sla.set_status is THE way a status changes - auto-close, a
        # feature request's sync, an approval - so the rule lives there.
        t = self._ticket(status="on_hold", follow_up_at="2026-12-15T17:00:00+00:00",
                         follow_up_notified_for="2026-12-15T17:00:00+00:00")
        ticket_sla.set_status(t, "closed")
        self.assertEqual((t.follow_up_at, t.follow_up_notified_for), ("", ""))

    def test_between_two_parked_states_a_day_still_ahead_is_kept(self):
        ahead = ticket_sla.iso(datetime.now(timezone.utc) + timedelta(days=20))
        self._ticket(status="waiting_user", follow_up_at=ahead)
        self._save(status="waiting_vendor")
        self.assertEqual(self._get().follow_up_at, ahead)

    def test_between_two_parked_states_a_day_already_past_starts_over(self):
        past = ticket_sla.iso(datetime.now(timezone.utc) - timedelta(days=3))
        self._ticket(status="waiting_user", follow_up_at=past, follow_up_notified_for=past)
        self._save(status="on_hold")
        at = ticket_sla.parse(self._get().follow_up_at)
        self.assertGreater(at, datetime.now(timezone.utc))

    def test_sending_back_the_same_day_is_not_a_change(self):
        self._ticket(status="waiting_user", follow_up_at="2026-12-15T17:00:00+00:00")
        self._save(priority="high", followUpAt="2026-12-15T17:00:00+00:00")
        self.assertEqual(self._get().follow_up_at, "2026-12-15T17:00:00+00:00")
        kinds = [a.type for a in self.db.query(models.TaskActivity).all()]
        self.assertNotIn("follow_up_changed", kinds)

    def test_the_requester_may_not_set_it(self):
        self._ticket(status="open", assignee_email="")
        with self.assertRaises(HTTPException) as cm:
            self._save(user=REQUESTER, followUpAt="2026-12-15")
        self.assertEqual(cm.exception.status_code, 403)
        self.assertEqual(self._get().follow_up_at, "")

    def test_a_picked_day_is_in_the_history_in_us_format_for_the_desk_only(self):
        self._ticket()
        self._save(status="waiting_user", followUpAt="2026-12-15")
        rows = T.list_ticket_activity("t1", user=AGENT, db=self.db)
        mine = [r for r in rows if r["type"] == "follow_up_changed"]
        self.assertEqual(len(mine), 1)
        self.assertEqual(mine[0]["detail"], "set the follow-up day to 12/15/2026 at 9:00 AM")
        theirs = T.list_ticket_activity("t1", user=REQUESTER, db=self.db)
        self.assertEqual([r for r in theirs if r["type"] == "follow_up_changed"], [])

    def test_a_ticket_filed_already_waiting_gets_a_day(self):
        body = T.TicketBody(subject="Badge reader offline", status="waiting_vendor", priority="medium")
        out = T.file_ticket(body, BackgroundTasks(), AGENT, self.db)
        self.assertTrue(out["followUpAt"])
        self.assertFalse(out["followUpDue"])

    def test_the_payload_carries_both_fields(self):
        past = ticket_sla.iso(datetime.now(timezone.utc) - timedelta(hours=1))
        t = self._ticket(status="waiting_user", follow_up_at=past)
        d = T.ticket_to_dict(t)
        self.assertEqual(d["followUpAt"], past)
        self.assertTrue(d["followUpDue"])
        # Not parked: never due, whatever is left on the row.
        t.status = "in_progress"
        self.assertFalse(T.ticket_to_dict(t)["followUpDue"])
        row = [r for r in T.list_tickets(user=AGENT, db=self.db) if r["id"] == "t1"][0]
        self.assertIn("followUpAt", row)
        self.assertIn("followUpDue", row)


class ScanTests(_Base):
    def _due(self, tid="t1", days_ago=6, **over):
        now = datetime.now(timezone.utc)
        past = ticket_sla.iso(now - timedelta(hours=2))
        base = dict(status="waiting_user", follow_up_at=past,
                    sla_paused_at=ticket_sla.iso(now - timedelta(days=days_ago, hours=1)))
        base.update(over)
        return self._ticket(tid, **base)

    def test_the_scan_bells_the_assignee_once_and_changes_no_status(self):
        self._due()
        self.assertEqual(ticket_followup.scan(self.db), 1)
        [b] = self._bells()
        self.assertEqual(b.title, "No Answer From Elena Ruiz in 6 Days")
        self.assertEqual(b.body, "Ticket #27 · Printer jam")
        self.assertIn('"ticketId": "t1"', b.action)
        self.assertIn('"view": "tickets"', b.action)
        t = self._get()
        self.assertEqual(t.status, "waiting_user")
        self.assertEqual(t.follow_up_notified_for, t.follow_up_at)
        self.assertEqual(t.resolved_at or "", "")
        # The next pass has nothing to say.
        self.assertEqual(ticket_followup.scan(self.db), 0)
        self.assertEqual(len(self._bells()), 1)
        self.assertEqual(self._get().status, "waiting_user")

    def test_a_new_day_is_told_again_in_the_same_row(self):
        self._due()
        ticket_followup.scan(self.db)
        t = self._get()
        t.follow_up_at = ticket_sla.iso(datetime.now(timezone.utc) - timedelta(minutes=5))
        self.db.commit()
        self.assertEqual(ticket_followup.scan(self.db), 1)
        self.assertEqual(len(self._bells()), 1)

    def test_a_day_still_ahead_is_not_told(self):
        self._due(follow_up_at=ticket_sla.iso(datetime.now(timezone.utc) + timedelta(days=1)))
        self.assertEqual(ticket_followup.scan(self.db), 0)
        self.assertEqual(self._bells(), [])

    def test_the_words_for_a_vendor_and_a_hold(self):
        self._due("t-v", status="waiting_vendor", code="000028", sla_paused_at="",
                  last_comment_at=ticket_sla.iso(datetime.now(timezone.utc) - timedelta(days=1, hours=2)))
        self._due("t-h", status="on_hold", code="000029")
        self.assertEqual(ticket_followup.scan(self.db), 2)
        titles = sorted(b.title for b in self._bells())
        self.assertEqual(titles, ["No Word From the Vendor in 1 Day", "On Hold Until Today"])

    def test_an_unassigned_ticket_is_skipped(self):
        self._due(assignee_email="")
        self.assertEqual(ticket_followup.scan(self.db), 0)
        self.assertEqual(self.db.query(models.NexusNotification).count(), 0)

    def test_a_ticket_that_left_waiting_is_never_told(self):
        self._due(status="in_progress")
        self.assertEqual(ticket_followup.scan(self.db), 0)
        self.assertEqual(self.db.query(models.NexusNotification).count(), 0)

    def test_a_confidential_ticket_is_never_told(self):
        self._due(confidential_desk="hr")
        self.assertEqual(ticket_followup.scan(self.db), 0)
        self.assertEqual(self.db.query(models.NexusNotification).count(), 0)
        self.assertEqual(self._get().status, "waiting_user")

    def test_a_ticket_waiting_for_approval_is_not_told_yet(self):
        self._due(approval_status="pending")
        self.assertEqual(ticket_followup.scan(self.db), 0)
        self.assertEqual(self._get().follow_up_notified_for or "", "")

    def test_the_scan_is_part_of_the_ticket_loop(self):
        import inspect
        import ticket_notify
        src = inspect.getsource(ticket_notify._ticket_scan_once)
        self.assertIn("ticket_followup.scan(db)", src)
        # ...which the loop runs in a worker thread, never on the event loop.
        self.assertIn("asyncio.to_thread(_ticket_scan_once)", inspect.getsource(ticket_notify.ticket_notify_loop))


class BackfillTests(_Base):
    """The tickets that were already waiting when the follow-up day arrived."""

    def setUp(self):
        super().setUp()
        self.db.query(models.NexusSetting).filter(models.NexusSetting.key == ticket_followup.BACKFILL_MARK).delete()
        self.db.commit()

    def test_once_every_parked_ticket_gets_a_day_and_no_bell(self):
        now = _utc(2026, 12, 7, 18)                               # a Monday
        self._ticket("old", status="waiting_user")                # parked before the day existed
        self._ticket("held", status="on_hold")
        picked = ticket_sla.iso(now + timedelta(days=9))
        self._ticket("picked", status="waiting_vendor", follow_up_at=picked)
        self._ticket("live", status="in_progress")
        self.assertEqual(ticket_followup.backfill_once(self.db, now=now), 2)
        old = self._get("old")
        # Two business days from the pass, 9:00 AM California: Wednesday.
        self.assertEqual(ticket_sla.parse(old.follow_up_at).astimezone(ZoneInfo("America/Los_Angeles")).strftime("%m/%d/%Y %H:%M"),
                         "12/09/2026 09:00")
        self.assertEqual(self._get("held").follow_up_at, old.follow_up_at)
        self.assertEqual(self._get("picked").follow_up_at, picked)      # somebody's own day is kept
        self.assertEqual(self._get("live").follow_up_at or "", "")
        self.assertEqual((old.status, self._get("held").status), ("waiting_user", "on_hold"))
        # The day comes: it is due (Your Move), and nobody is belled for it.
        after = ticket_sla.parse(old.follow_up_at) + timedelta(hours=1)
        self.assertTrue(ticket_followup.due(old, after))
        self.assertEqual(ticket_followup.scan(self.db, now=after), 0)
        self.assertEqual(self._bells(), [])
        # Once: a second boot does nothing, even with a new parked ticket about.
        self._ticket("later", status="waiting_user")
        self.assertIsNone(ticket_followup.backfill_once(self.db, now=now))
        self.assertEqual(self._get("later").follow_up_at or "", "")

    def test_a_day_picked_after_the_pass_is_told_as_usual(self):
        self._ticket("old", status="waiting_user",
                     sla_paused_at=ticket_sla.iso(datetime.now(timezone.utc) - timedelta(days=3)))
        ticket_followup.backfill_once(self.db)
        t = self._get("old")
        t.follow_up_at = ticket_sla.iso(datetime.now(timezone.utc) - timedelta(minutes=5))
        self.db.commit()
        self.assertEqual(ticket_followup.scan(self.db), 1)
        self.assertEqual(len(self._bells()), 1)


if __name__ == "__main__":
    unittest.main()
