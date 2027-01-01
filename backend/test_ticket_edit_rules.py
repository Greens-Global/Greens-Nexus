"""What an edit to a ticket accepts, who may reply, whose files are shown, and
Undo on an assignment (the ticket review, 12/31/2026).

Uses a throwaway sqlite file. No network.
"""
import os
import tempfile
import unittest
from datetime import timedelta
from unittest import mock

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"

from fastapi import BackgroundTasks, HTTPException

import database
import models
import ticket_roles
import ticket_sla
from routers import tickets as T
from routers.task_util import gen_id, now_iso

EMP = {"email": "emp@greensglobal.com", "level": 1}
PLAIN = {"email": "plain@greensglobal.com", "level": 1}      # a Tasks grant only
AGENT = {"email": "agent@greensglobal.com", "level": 1}
AGENT2 = {"email": "agent2@greensglobal.com", "level": 1}
ADMIN = {"email": "admin@greensglobal.com", "level": 4}
OURS = "https://x.supabase.co/storage/v1/object/public/ticket-evidence/"


class TicketEditRules(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        models.Base.metadata.create_all(bind=database.engine)

    @classmethod
    def tearDownClass(cls):
        database.engine.dispose()
        os.remove(_tmp_db.name)

    def setUp(self):
        self.db = database.SessionLocal()
        for m in (models.TaskTicket, models.TaskComment, models.TaskActivity, models.TaskAttachment,
                  models.NexusGroup, models.NexusGroupMember, models.NexusEmployee, models.NexusNotification,
                  models.NexusSetting, models.NexusRole):
            self.db.query(m).delete()
        self.db.add(models.NexusGroup(id="desk", name="Desk", allowed_modules="tickets:editor"))
        self.db.add(models.NexusGroup(id="tasks", name="Tasks", allowed_modules="tasks:full"))
        for u in (AGENT, AGENT2):
            self.db.add(models.NexusGroupMember(group_id="desk", email=u["email"]))
        self.db.add(models.NexusGroupMember(group_id="tasks", email=PLAIN["email"]))
        for u in (EMP, PLAIN, AGENT, AGENT2, ADMIN):
            self.db.add(models.NexusEmployee(id=gen_id(), work_email=u["email"], first_name="A",
                                             last_name="B", status="active"))
        self.db.commit()
        ticket_roles.set_desk_access_mode(self.db, ticket_roles.EXPLICIT, "test")

    def tearDown(self):
        self.db.close()

    def ticket(self, **k):
        d = dict(id=gen_id(), code=gen_id()[:6], subject="Gate", status="open", priority="medium", type="request",
                 requester_email=EMP["email"], watcher_emails=[], created_at=now_iso(), modified_at=now_iso())
        d.update(k)
        self.db.add(models.TaskTicket(**d))
        self.db.commit()
        return d["id"]

    def patch(self, tid, user, bg=None, **k):
        return T.update_ticket(tid, T.TicketUpdate(**k), bg or BackgroundTasks(), user=dict(user), db=self.db)

    def refused(self, code, fn, *a, **k):
        with self.assertRaises(HTTPException) as e:
            fn(*a, **k)
        self.db.rollback()
        self.assertEqual(e.exception.status_code, code, e.exception.detail)
        return e.exception.detail

    # ── Values ───────────────────────────────────────────────────────────────
    def test_an_edit_takes_only_real_values(self):
        tid = self.ticket()
        self.refused(422, self.patch, tid, AGENT, status="banana")
        self.refused(422, self.patch, tid, EMP, priority="asap")
        self.refused(422, self.patch, tid, EMP, type="zzz")
        self.refused(400, self.patch, tid, EMP, subject="  ")
        from routers import items
        with mock.patch.object(items, "_STORAGE_PREFIX", OURS):
            self.refused(400, self.patch, tid, EMP, images=["https://elsewhere.example/x.png"])

    def test_a_null_is_no_change(self):
        out = self.patch(self.ticket(), AGENT, status=None, priority=None, type=None, subject=None)
        self.assertEqual((out["status"], out["priority"], out["subject"]), ("open", "medium", "Gate"))

    def test_the_resolved_date_is_the_servers(self):
        out = self.patch(self.ticket(), AGENT, status="resolved", resolution_note="x", resolved_at="2020-01-01")
        self.assertGreater(out["resolvedAt"], "2026")

    # ── People ───────────────────────────────────────────────────────────────
    def test_a_requester_never_assigns_their_own_ticket(self):
        tid = self.ticket()
        self.refused(403, self.patch, tid, EMP, assignee_email=EMP["email"])
        self.refused(403, self.patch, tid, EMP, assignee_email="stranger@example.com")

    def test_an_assignee_is_on_the_people_list(self):
        self.refused(400, self.patch, self.ticket(), AGENT, assignee_email="stranger@example.com")

    def test_only_the_requester_rates_and_only_finished_work(self):
        working = self.ticket(status="in_progress", assignee_email=AGENT["email"])
        self.refused(403, self.patch, working, AGENT, csat_rating=5)
        self.refused(400, self.patch, self.ticket(), EMP, csat_rating=5)
        done = self.ticket(status="resolved", resolved_at=now_iso(), assignee_email=AGENT["email"])
        self.assertEqual(self.patch(done, EMP, status="closed", csat_rating=4)["csatRating"], 4)

    def test_the_assignee_works_their_ticket_without_desk_access(self):
        tid = self.ticket(status="in_progress", assignee_email=PLAIN["email"])
        self.assertEqual(self.patch(tid, PLAIN, status="resolved", resolution_note="done")["status"], "resolved")

    def test_a_type_that_needs_approval_stops_the_work(self):
        tid = self.ticket(status="in_progress", assignee_email=AGENT["email"])
        out = self.patch(tid, AGENT, type="access_request")
        self.assertEqual((out["status"], out["assigneeId"], out["approvalStatus"]), ("open", None, "pending"))

    # ── Replies ──────────────────────────────────────────────────────────────
    def test_a_collaborator_replies_and_changes_nothing_else(self):
        tid = self.ticket(watcher_emails=[PLAIN["email"]])
        self.patch(tid, PLAIN, comment="<p>hi</p>", comment_internal=False)
        self.assertEqual(self.db.query(models.TaskComment).count(), 1)
        self.refused(403, self.patch, tid, PLAIN, comment="<p>hi</p>", status="on_hold")
        self.refused(403, self.patch, self.ticket(), PLAIN, comment="<p>hi</p>")   # not on this one

    def test_a_refused_internal_note_is_never_a_public_reply(self):
        tid = self.ticket(watcher_emails=[PLAIN["email"]])
        self.refused(403, self.patch, tid, PLAIN, comment="<p>secret</p>", comment_internal=True)
        self.refused(403, T.add_ticket_comment, tid, T.TicketCommentBody(body="<p>secret</p>", internal=True),
                     BackgroundTasks(), user=dict(PLAIN), db=self.db)
        self.assertEqual(self.db.query(models.TaskComment).count(), 0)

    def test_a_reply_after_resolved_is_owed_an_answer(self):
        tid = self.ticket(status="in_progress", assignee_email=AGENT["email"], first_response_at=now_iso())
        row = lambda: next(r for r in T.list_tickets(user=dict(AGENT), db=self.db) if r["id"] == tid)  # noqa: E731
        self.patch(tid, AGENT, status="resolved", resolution_note="fixed", comment="<p>Done</p>")
        self.assertFalse(row()["needsReply"])
        T.add_ticket_comment(tid, T.TicketCommentBody(body="<p>Still broken</p>"), BackgroundTasks(),
                             user=dict(EMP), db=self.db)
        got = row()
        self.assertTrue(got["needsReply"])
        self.assertEqual(got["status"], "resolved")   # nothing reopens it
        load = {p["email"]: p for p in T.assignee_load(user=dict(AGENT), db=self.db)}[AGENT["email"]]
        self.assertEqual((load["open"], load["yours"]), (0, 1))

    def test_a_requester_resolving_with_words_owes_nobody_a_reply(self):
        tid = self.ticket(status="in_progress", assignee_email=AGENT["email"], first_response_at=now_iso())
        self.assertFalse(self.patch(tid, EMP, status="resolved", comment="<p>A restart did it</p>")["needsReply"])

    # ── Files ────────────────────────────────────────────────────────────────
    def test_a_note_file_stays_with_the_desk(self):
        tid = self.ticket(assignee_email=AGENT["email"], status="in_progress")
        for name, internal in (("private.png", True), ("public.png", False)):
            T.add_ticket_attachment(tid, T.TicketAttachmentBody(name=name, url=OURS + name, internal=internal),
                                    BackgroundTasks(), user=dict(AGENT), db=self.db)
        names = lambda u: [a["name"] for a in T.list_ticket_attachments(tid, user=dict(u), db=self.db)]  # noqa: E731
        self.assertEqual(names(AGENT), ["private.png", "public.png"])
        self.assertEqual(names(EMP), ["public.png"])
        self.assertNotIn("private", str(T.list_ticket_activity(tid, user=dict(EMP), db=self.db)))
        self.assertFalse([n for n in self.db.query(models.NexusNotification).all() if "private" in (n.body or "")])
        self.refused(403, T.add_ticket_attachment, tid, T.TicketAttachmentBody(name="x", url=OURS + "x", internal=True),
                     BackgroundTasks(), user=dict(EMP), db=self.db)

    # ── Approval ─────────────────────────────────────────────────────────────
    def decide(self, tid, user, decision="approve", note="", bg=None):
        return T.decide_approval(tid, T.ApprovalBody(decision=decision, note=note), bg or BackgroundTasks(),
                                 user=dict(user), db=self.db)

    def test_nobody_approves_their_own_request(self):
        tid = self.ticket(requester_email=ADMIN["email"], type="access_request", approval_status="pending")
        self.refused(403, self.decide, tid, ADMIN)

    def test_a_resolved_request_is_not_decided(self):
        tid = self.ticket(type="access_request", approval_status="pending", approver_email=AGENT["email"])
        self.patch(tid, EMP, status="resolved")
        self.refused(409, self.decide, tid, AGENT)

    def test_the_requester_is_mailed_the_decision(self):
        for decision, event in (("approve", "approved"), ("reject", "rejected")):
            bg = BackgroundTasks()
            tid = self.ticket(type="access_request", approval_status="pending", approver_email=AGENT["email"])
            self.decide(tid, AGENT, decision, "because", bg)
            self.assertIn(event, [t.args[1] for t in bg.tasks if len(t.args) > 1])

    # ── Undo ─────────────────────────────────────────────────────────────────
    def undo(self, tid, user):
        return T.undo_ticket_assign(tid, user=dict(user), db=self.db)

    def test_undo_puts_back_the_owner_and_the_status(self):
        tid = self.ticket(status="reopened")
        self.assertEqual(self.patch(tid, AGENT, assignee_email=AGENT2["email"])["status"], "in_progress")
        self.refused(409, self.undo, tid, AGENT2)            # only whoever assigned it
        out = self.undo(tid, AGENT)
        self.assertEqual((out["status"], out["assigneeId"]), ("reopened", None))
        self.refused(409, self.undo, tid, AGENT)             # once
        left = self.db.query(models.NexusNotification).filter_by(recipient=AGENT2["email"],
                                                                 type="task_ticket_assigned").all()
        self.assertTrue(all(n.actioned for n in left))

    def test_undo_is_refused_once_the_ticket_moved_on(self):
        tid = self.ticket()
        self.patch(tid, AGENT, assignee_email=AGENT2["email"])
        self.patch(tid, AGENT2, status="waiting_user")
        self.refused(409, self.undo, tid, AGENT)
        late = self.ticket()
        self.patch(late, AGENT, assignee_email=AGENT2["email"])
        for a in self.db.query(models.TaskActivity).filter_by(entity_id=late, type="assigned"):
            a.at = ticket_sla.iso(ticket_sla.utcnow() - timedelta(minutes=T.UNDO_ASSIGN_MIN + 1))
        self.db.commit()
        self.refused(409, self.undo, late, AGENT)

    # ── Who works the desk ───────────────────────────────────────────────────
    def test_a_tasks_grant_alone_no_longer_opens_the_desk_and_it_is_set_once(self):
        ticket_roles.set_desk_access_mode(self.db, ticket_roles.LEGACY, "test")
        self.assertTrue(ticket_roles.can_work_queue(dict(PLAIN), self.db))
        self.assertTrue(ticket_roles.tickets_access_only_once(self.db))
        self.assertFalse(ticket_roles.can_work_queue(dict(PLAIN), self.db))
        self.assertTrue(ticket_roles.can_work_queue(dict(AGENT), self.db))
        ticket_roles.set_desk_access_mode(self.db, ticket_roles.LEGACY, "an administrator")
        self.assertFalse(ticket_roles.tickets_access_only_once(self.db))
        self.assertEqual(ticket_roles.desk_access_mode(self.db), ticket_roles.LEGACY)


if __name__ == "__main__":
    unittest.main()
