"""
Ticket asks settle once the ticket moves on (Neil, 12/10/2026,
bell_checks/tickets.py): the requester's reply, a parked ticket's follow-up
day and an SLA breach leave the bar and go to the recipient's Closed list
when the ticket is resolved or closed, handed to someone else (theirs only),
answered (needsReply false) or no longer breached - on the save that moves it
and by the half-hourly check. Never the next step's notice, never deleted,
and the bell's own upsert still finds and re-opens (or starts) its row.

Throwaway sqlite.  ONE FILE PER PROCESS:  python -m pytest test_bell_tickets.py -q
"""
import json
import os
import tempfile
import unittest
from datetime import timedelta

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"

from fastapi import BackgroundTasks  # noqa: E402

import bell_reconcile  # noqa: E402
import database  # noqa: E402
import models  # noqa: E402
import ticket_followup  # noqa: E402
import ticket_sla  # noqa: E402
from bell_checks import tickets as asks  # noqa: E402
from routers import tickets as T  # noqa: E402
from routers.task_util import gen_id, now_iso  # noqa: E402

REQUESTER = {"email": "elena.ruiz@greensglobal.com", "level": 1}
AGENT = {"email": "agent@greensglobal.com", "level": 3}
JORDAN = {"email": "jordan.blake@greensglobal.com", "level": 3}
LEAD = {"email": "lead@greensglobal.com", "level": 4}
DESK = {AGENT["email"], JORDAN["email"], LEAD["email"]}
N = models.NexusNotification
REPLY, FOLLOW, BREACH = asks.REPLY, asks.FOLLOW_UP, asks.BREACH


def tearDownModule():
    database.engine.dispose()
    os.remove(_tmp_db.name)


def _ago(**kw) -> str:
    return ticket_sla.iso(ticket_sla.utcnow() - timedelta(**kw))


def _ahead(**kw) -> str:
    return ticket_sla.iso(ticket_sla.utcnow() + timedelta(**kw))


class Base(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        models.Base.metadata.create_all(bind=database.engine)

    def setUp(self):
        import auth
        self._grants = auth._grants_for
        auth._grants_for = lambda email, db: ({"tickets": 99} if email in DESK else {})
        self.db = database.SessionLocal()
        for m in (models.TaskTicket, models.TaskComment, models.TicketTeamsMessage, models.TaskActivity,
                  models.TaskAttachment, N, models.TaskNotification, models.NexusEmployee):
            self.db.query(m).execution_options(include_confidential=True, include_deleted=True).delete()
        for i, (first, last, user) in enumerate((("Elena", "Ruiz", REQUESTER), ("Avery", "Agent", AGENT),
                                                 ("Jordan", "Blake", JORDAN), ("Lee", "Lead", LEAD))):
            self.db.add(models.NexusEmployee(id=f"e{i}", first_name=first, last_name=last,
                                             work_email=user["email"], status="active", deleted_at=""))
        self.db.commit()

    def tearDown(self):
        import auth
        auth._grants_for = self._grants
        self.db.close()

    # ── helpers ──────────────────────────────────────────────────────────────
    def _ticket(self, tid="t1", **over):
        now = now_iso()
        base = dict(id=tid, code=f"0000{len(tid)}{tid[-1]}", subject="Printer jam", status="in_progress",
                    priority="medium", requester_email=REQUESTER["email"], assignee_email=AGENT["email"],
                    first_response_at=now, created_at=now, modified_at=now)
        base.update(over)
        self.db.add(models.TaskTicket(**base))
        self.db.commit()

    def _reply(self, user, text, internal=False, tid="t1"):
        t = T._conversation_ticket_or_404(self.db, tid, lock=True, confidential=True)
        out = T.post_ticket_comment(self.db, t, user, text, internal, BackgroundTasks())
        self.db.commit()
        return out

    def _save(self, user, tid="t1", **fields):
        out = T.update_ticket(tid, T.TicketUpdate(**fields), BackgroundTasks(), user=user, db=self.db)
        self.db.commit()
        return out

    def _bells(self, ntype, who=None):
        self.db.expire_all()
        q = self.db.query(N).filter(N.type == ntype)
        if who:
            q = q.filter(N.recipient == who)
        return q.order_by(N.created_at).all()

    def _one(self, ntype, who=None):
        rows = self._bells(ntype, who)
        self.assertEqual(len(rows), 1, [(r.recipient, r.title, r.actioned) for r in rows])
        return rows[0]

    def assertSettled(self, n):
        self.assertTrue(n.actioned, n.title)
        self.assertEqual(n.priority or 0, 0)
        self.assertIn(n.recipient, (n.closed_by or "").split(","))

    def assertLive(self, n):
        self.assertFalse(n.actioned, n.title)
        self.assertNotIn(n.recipient, (n.closed_by or "").split(","))

    def owed(self, fn, n):
        self.db.expire_all()
        return fn(self.db, self.db.get(N, n.id), {})

    def _park(self, tid="t1"):
        """A ticket parked on the requester whose follow-up day has come, and its bell."""
        self._ticket(tid, status="waiting_user", sla_paused_at=_ago(days=3), follow_up_at=_ago(hours=1))
        self.assertEqual(ticket_followup.scan(self.db), 1)
        return self._one(FOLLOW, AGENT["email"])


class ReplyTests(Base):
    def test_a_desk_answer_settles_the_reply_bell_and_the_next_reply_reopens_it(self):
        self._ticket()
        self._reply(REQUESTER, "<p>Still jammed.</p>")
        bell = self._one(REPLY, AGENT["email"])
        self.assertLive(bell)
        self.assertIs(self.owed(asks.reply_owed, bell), True)
        self._reply(AGENT, "<p>On my way.</p>")
        self.assertSettled(self._one(REPLY))
        self.assertIs(self.owed(asks.reply_owed, bell), False)
        self._reply(REQUESTER, "<p>Thanks, it jammed again.</p>")
        again = self._one(REPLY)                      # the same row, rewritten and open again
        self.assertEqual(again.id, bell.id)
        self.assertLive(again)
        self.assertIn("jammed again", again.body)

    def test_an_internal_note_answers_nobody(self):
        self._ticket()
        self._reply(REQUESTER, "<p>Still jammed.</p>")
        self._reply(AGENT, "<p>Ordering a part.</p>", internal=True)
        self.assertLive(self._one(REPLY))

    def test_resolving_settles_it(self):
        self._ticket()
        self._reply(REQUESTER, "<p>Still jammed.</p>")
        self._save(AGENT, status="resolved", resolution_note="Cleared the jam")
        self.assertSettled(self._one(REPLY))

    def test_send_and_wait_settles_it(self):
        self._ticket()
        self._reply(REQUESTER, "<p>Still jammed.</p>")
        self._save(AGENT, status="waiting_user")
        self.assertSettled(self._one(REPLY))

    def test_handed_away_settles_theirs_and_the_hand_off_news_stays(self):
        self._ticket()
        self._reply(REQUESTER, "<p>Still jammed.</p>")
        self._save(LEAD, assignee_email=JORDAN["email"])
        self.assertSettled(self._one(REPLY, AGENT["email"]))
        self.assertLive(self._one("task_ticket_handed_off", AGENT["email"]))
        self.assertLive(self._one("task_ticket_assigned", JORDAN["email"]))

    def test_the_pass_settles_what_a_bulk_write_moved(self):
        self._ticket()
        self._ticket("t2", subject="Badge reader")
        self._reply(REQUESTER, "<p>One.</p>")
        self._reply(REQUESTER, "<p>Two.</p>", tid="t2")
        self.db.query(models.TaskTicket).filter(models.TaskTicket.id == "t1").update({"status": "closed"})
        self.db.commit()
        out = bell_reconcile.reconcile(self.db)
        self.assertEqual(out.get("ticket_reply"), 1)
        rows = {r.ref_id: r for r in self._bells(REPLY)}
        self.assertSettled(rows["t1"])
        self.assertLive(rows["t2"])


class FollowUpTests(Base):
    def test_the_requester_answering_settles_the_follow_up_and_rings_the_reply(self):
        bell = self._park()
        self.assertIs(self.owed(asks.follow_up_owed, bell), True)
        self._reply(REQUESTER, "<p>Here is the photo.</p>")
        self.assertSettled(self._one(FOLLOW))
        self.assertLive(self._one(REPLY, AGENT["email"]))   # the next step's bell, same save

    def test_resolving_or_handing_it_away_settles_it(self):
        self._park()
        self._save(LEAD, assignee_email=JORDAN["email"])
        self.assertSettled(self._one(FOLLOW, AGENT["email"]))
        self._ticket("t2", status="waiting_user", sla_paused_at=_ago(days=3), follow_up_at=_ago(hours=1))
        self.assertEqual(ticket_followup.scan(self.db), 1)
        self.assertEqual(sum(1 for b in self._bells(FOLLOW) if not b.actioned), 1)
        self._save(AGENT, tid="t2", status="closed", resolution_note="Done")
        self.assertTrue(all(b.actioned for b in self._bells(FOLLOW)))

    def test_a_new_day_moved_ahead_is_not_owed_and_the_next_day_rings_again(self):
        bell = self._park()
        t = self.db.get(models.TaskTicket, "t1")
        t.follow_up_at = _ahead(days=2)
        self.db.commit()
        self.assertIs(self.owed(asks.follow_up_owed, bell), False)
        bell_reconcile.reconcile(self.db)
        self.assertSettled(self._one(FOLLOW))
        t = self.db.get(models.TaskTicket, "t1")
        t.follow_up_at = _ago(minutes=5)
        self.db.commit()
        self.assertEqual(ticket_followup.scan(self.db), 1)
        again = self._one(FOLLOW)
        self.assertEqual(again.id, bell.id)
        self.assertLive(again)


class BreachTests(Base):
    def _breach(self, tid="t1", **over):
        kw = dict(status="open", sla_due_at=_ago(hours=2), first_response_due_at=_ago(hours=5))
        kw.update(over)
        self._ticket(tid, **kw)

    def test_resolving_the_only_ticket_settles_the_rollup_and_a_new_breach_starts_a_row(self):
        self._breach()
        self.assertEqual(ticket_sla.scan_breaches(self.db), 1)
        bell = self._one(BREACH, AGENT["email"])
        self.assertIs(self.owed(asks.breach_owed, bell), True)
        self._save(AGENT, status="resolved", resolution_note="Cleared the jam")
        self.assertSettled(self._one(BREACH))
        self._breach("t2", subject="Badge reader")
        self.assertEqual(ticket_sla.scan_breaches(self.db), 1)
        rows = self._bells(BREACH, AGENT["email"])
        self.assertEqual([bool(r.actioned) for r in rows], [True, False])   # never swallowed
        self.assertIn("t2", rows[1].action)

    def test_a_rollup_stays_while_one_of_its_tickets_is_still_breached(self):
        self._breach()
        self._breach("t2", subject="Badge reader")
        ticket_sla.scan_breaches(self.db)
        bell = self._one(BREACH, AGENT["email"])
        self.assertEqual(len(json.loads(bell.action)["slaBreaches"]), 2)
        self._save(AGENT, status="closed", resolution_note="Done")
        self.assertLive(self._one(BREACH))
        self._save(AGENT, tid="t2", status="closed", resolution_note="Done")
        self.assertSettled(self._one(BREACH))

    def test_the_first_reply_settles_a_response_breach(self):
        self._breach(first_response_at="", sla_due_at=_ahead(hours=20))
        ticket_sla.scan_breaches(self.db)
        bell = self._one(BREACH, AGENT["email"])
        self.assertEqual(json.loads(bell.action)["slaBreaches"][0]["kinds"], ["first_response"])
        self._reply(AGENT, "<p>Looking now.</p>")
        self.assertSettled(self._one(BREACH))

    def test_handed_away_settles_the_old_holders_rollup(self):
        self._breach()
        ticket_sla.scan_breaches(self.db)
        self._save(LEAD, assignee_email=JORDAN["email"])
        self.assertSettled(self._one(BREACH, AGENT["email"]))

    def test_a_deadline_moved_ahead_no_longer_applies(self):
        self._breach(first_response_at=now_iso())
        ticket_sla.scan_breaches(self.db)
        bell = self._one(BREACH, AGENT["email"])
        t = self.db.get(models.TaskTicket, "t1")
        t.sla_due_at = _ahead(days=1)
        self.db.commit()
        self.assertIs(self.owed(asks.breach_owed, bell), False)

    def test_an_ask_hr_ticket_is_read_by_the_check(self):
        self._breach(confidential_desk="hr")
        ticket_sla.scan_breaches(self.db)
        bell = self._one(BREACH, AGENT["email"])
        self.assertIs(self.owed(asks.breach_owed, bell), True)
        t = (self.db.query(models.TaskTicket).execution_options(include_confidential=True)
             .filter(models.TaskTicket.id == "t1").first())
        ticket_sla.set_status(t, "closed")
        self.db.commit()
        self.assertSettled(self._one(BREACH))


class OldNoticeTests(Base):
    def _bell(self, ntype, ref, action=""):
        n = N(id=gen_id(), type=ntype, recipient=AGENT["email"], title="Old", body="", ref_id=ref, item_name="",
              requested_by="", action=action, actioned=False, read_by="", created_at=now_iso())
        self.db.add(n)
        self.db.commit()
        return n

    def test_a_notice_the_check_cannot_place_is_left(self):
        rows = [self._bell(REPLY, ""), self._bell(FOLLOW, ""),
                self._bell(BREACH, "ticket-sla-breach:2026-12-01", json.dumps({"view": "tickets"}))]
        self.assertIsNone(self.owed(asks.reply_owed, rows[0]))
        self.assertIsNone(self.owed(asks.follow_up_owed, rows[1]))
        self.assertIsNone(self.owed(asks.breach_owed, rows[2]))
        bell_reconcile.reconcile(self.db)
        for r in rows:
            self.db.refresh(r)
            self.assertLive(r)

    def test_a_ticket_that_is_gone_owes_nothing(self):
        n = self._bell(REPLY, "t-gone")
        self.assertIs(self.owed(asks.reply_owed, n), False)


class DeskAskTests(Base):
    """"New Ticket to Assign", "Ticket Needs Approval Routing" and "A Ticket
    Needs Your Approval" end once the ticket moved on (12/31/2026)."""
    ROUTING = asks.ROUTING_TITLE

    def _bell(self, kind, who, title, tid="t1", **kw):
        from routers.task_util import task_notify
        task_notify(self.db, kind=kind, for_email=who["email"], title=title, ticket_id=tid, **kw)
        self.db.commit()

    def _t(self, tid="t1"):
        self.db.expire_all()
        return self.db.get(models.TaskTicket, tid)

    def test_to_assign_ends_with_an_owner(self):
        self._ticket(status="open", assignee_email="")
        self._bell("ticket_needs_assignment", LEAD, "New Ticket to Assign")
        bell_reconcile.reconcile(self.db)
        self.assertLive(self._one(asks.TO_ASSIGN))
        t = self._t()
        t.assignee_email = AGENT["email"]
        self.assertEqual(asks.assigned(self.db, t), 1)
        self.db.commit()
        self.assertSettled(self._one(asks.TO_ASSIGN))

    def test_old_ones_settle_by_the_reconcile_pass(self):
        self._ticket("t1")                                         # has an owner
        self._ticket("t2", status="closed", assignee_email="")
        self._ticket("t3", status="open", assignee_email="")
        for tid in ("t1", "t2", "t3", "gone"):
            self._bell("ticket_needs_assignment", LEAD, "New Ticket to Assign", tid)
        self.assertEqual(bell_reconcile.reconcile(self.db).get("ticket_to_assign"), 3)
        self.assertEqual([n.ref_id for n in self._bells(asks.TO_ASSIGN) if not n.actioned], ["t3"])

    def test_resolving_an_unassigned_ticket_ends_them(self):
        self._ticket(status="open", assignee_email="")
        self._bell("ticket_needs_assignment", LEAD, "New Ticket to Assign")
        ticket_sla.set_status(self._t(), "resolved")
        self.db.commit()
        self.assertSettled(self._one(asks.TO_ASSIGN))

    def test_routing_ends_when_an_approver_is_named_and_the_ask_when_it_moves(self):
        self._ticket(status="open", assignee_email="", approval_status="pending", approver_email="")
        self._bell("ticket_needs_assignment", LEAD, self.ROUTING)
        t = self._t()
        self.assertEqual(asks.approval_moved(self.db, t), 0)
        t.approver_email = JORDAN["email"]
        self._bell("ticket_needs_approval", JORDAN, "A Ticket Needs Your Approval")
        t = self._t()
        self.assertEqual(asks.approval_moved(self.db, t), 1)       # the desk's; Jordan still owes
        self.db.commit()
        self.assertSettled(self._one(asks.TO_ASSIGN))
        self.assertLive(self._one(asks.TO_APPROVE))
        t.approver_email = LEAD["email"]                           # sent to someone else
        self.assertEqual(asks.approval_moved(self.db, t), 1)
        self.db.commit()
        self.assertSettled(self._one(asks.TO_APPROVE, JORDAN["email"]))

    def test_a_batch_ends_with_its_last_ticket(self):
        self._ticket("b1", code="000012", status="open", assignee_email="")
        self._ticket("b2", code="000013", status="open", assignee_email="")
        self._bell("ticket_needs_assignment", LEAD, "Batch at Temecula: 2 New Tickets", "",
                   body="Ticket #12 to Ticket #13 - 2 to assign. Filed by Sam.")
        for tid, left in (("b1", 1), ("b2", 0)):
            self._t(tid).assignee_email = AGENT["email"]
            self.db.commit()
            bell_reconcile.reconcile(self.db)
            self.assertEqual(len([n for n in self._bells(asks.TO_ASSIGN) if not n.actioned]), left)

    def test_a_reply_after_it_was_resolved_is_still_owed(self):
        self._ticket()
        self._save(AGENT, status="resolved", resolution_note="done")
        t = self._t()
        t.resolved_at = _ago(minutes=5)
        self.db.commit()
        self._reply(REQUESTER, "<p>It is still broken.</p>")
        bell_reconcile.reconcile(self.db)
        self.assertLive(self._one(REPLY))
        ticket_sla.set_status(self._t(), "resolved")               # saved again as it was
        self.db.commit()
        self.assertLive(self._one(REPLY))
        self._reply(AGENT, "<p>Looking again.</p>")
        self.assertSettled(self._one(REPLY))
        self._reply(REQUESTER, "<p>Thanks.</p>")
        ticket_sla.set_status(self._t(), "closed")
        self.db.commit()
        self.assertSettled(self._one(REPLY))

    def test_an_overdue_reminder_ends_when_none_of_its_tickets_is_theirs(self):
        self._ticket("t1")
        self._ticket("t2")
        self._bell("ticket_overdue", AGENT, "2 Tickets Not Closed", "", main_bell=True,
                   nexus_action={"view": "tickets", "ticketIds": ["t1", "t2"]})
        self._t("t1").status = "closed"
        self.db.commit()
        bell_reconcile.reconcile(self.db)
        self.assertLive(self._one(asks.OVERDUE))
        self._t("t2").assignee_email = JORDAN["email"]
        self.db.commit()
        bell_reconcile.reconcile(self.db)
        self.assertSettled(self._one(asks.OVERDUE))


if __name__ == "__main__":
    unittest.main()
