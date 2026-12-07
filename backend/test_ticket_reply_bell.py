"""
Bells an assignee must not miss (Neil, 12/05/2026 - "Nothing Is Missed").

- The requester's public reply on a ticket somebody holds: ONE main-bell row
  to the assignee ("Elena Ruiz Replied", the ticket and the start of what was
  said), rewritten in place by the next reply. Never for a confidential
  (Ask HR) ticket, never to the author, and the module's own "New Comment on
  a Ticket" notice still goes out.
- A ticket moved away from someone: one bell to whoever had it - "Jordan
  Blake Took Over <subject>" or "<Actor> Handed <subject> to Jordan Blake".
- The hand-off note rides an assignee change: stored, shown to the desk
  only, carried by the new assignee's "You Were Assigned a Ticket" notice,
  and cleared by the next assignee change without one.

Uses a throwaway sqlite file. No network: BackgroundTasks are never run.
"""
import os
import tempfile
import unittest

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"

from fastapi import BackgroundTasks

import database
import models
from routers.task_util import now_iso
from routers import tickets as T

REQUESTER = {"email": "elena.ruiz@greensglobal.com", "level": 1}
AGENT = {"email": "agent@greensglobal.com", "level": 3}          # holds the ticket ("A")
JORDAN = {"email": "jordan.blake@greensglobal.com", "level": 3}   # the next assignee ("B")
LEAD = {"email": "lead@greensglobal.com", "level": 4}             # a third person
DESK = {AGENT["email"], JORDAN["email"], LEAD["email"]}
N = models.NexusNotification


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
        self._ticket()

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

    def _get(self, tid="t1"):
        self.db.expire_all()
        return (self.db.query(models.TaskTicket).execution_options(include_confidential=True)
                .filter(models.TaskTicket.id == tid).first())

    def _reply(self, user, text, internal=False, tid="t1"):
        t = T._conversation_ticket_or_404(self.db, tid, lock=True, confidential=True)
        return T.post_ticket_comment(self.db, t, user, text, internal, BackgroundTasks())

    def _save(self, user, tid="t1", **fields):
        return T.update_ticket(tid, T.TicketUpdate(**fields), BackgroundTasks(), user=user, db=self.db)

    def _bells(self, kind, who=None):
        q = self.db.query(N).filter(N.type == f"task_{kind}")
        if who:
            q = q.filter(N.recipient == who)
        return q.order_by(N.created_at).all()


class ReplyBellTests(_Base):
    def test_the_requesters_reply_bells_the_assignee_in_the_main_bell(self):
        self._reply(REQUESTER, "<p>Still jammed after the <b>restart</b>.</p>")
        [b] = self._bells("ticket_reply")
        self.assertEqual(b.recipient, AGENT["email"])
        self.assertEqual(b.title, "Elena Ruiz Replied")
        self.assertEqual(b.body, "Ticket #27 · Printer jam - Still jammed after the restart.")
        self.assertEqual(b.ref_id, "t1")
        self.assertIn('"ticketId": "t1"', b.action)
        self.assertIn('"view": "tickets"', b.action)
        self.assertNotIn("<", b.body)   # plain text, never the editor's markup

    def test_only_the_start_of_a_long_reply_rides(self):
        self._reply(REQUESTER, "<p>" + ("word " * 100) + "</p>")
        [b] = self._bells("ticket_reply")
        said = b.body.split(" - ", 1)[1]
        self.assertLessEqual(len(said), 140)

    def test_the_next_reply_rewrites_the_same_row(self):
        self._reply(REQUESTER, "<p>First answer.</p>")
        [first] = self._bells("ticket_reply")
        first.read_by, first.closed_by = AGENT["email"], AGENT["email"]
        self.db.commit()
        row_id = first.id
        self._reply(REQUESTER, "<p>Second answer.</p>")
        bells = self._bells("ticket_reply")
        self.assertEqual(len(bells), 1, [b.body for b in bells])
        self.assertEqual(bells[0].id, row_id)
        self.assertIn("Second answer.", bells[0].body)
        self.assertNotIn("First answer.", bells[0].body)
        self.assertEqual((bells[0].read_by, bells[0].closed_by), ("", ""))   # back in the bell, unread

    def test_another_ticket_gets_its_own_row(self):
        self._ticket("t2", code="000028", subject="Badge reader")
        self._reply(REQUESTER, "<p>One.</p>")
        self._reply(REQUESTER, "<p>Two.</p>", tid="t2")
        self.assertEqual(sorted(b.ref_id for b in self._bells("ticket_reply")), ["t1", "t2"])

    def test_a_reply_sent_with_a_save_bells_too(self):
        # Support's drawer: the requester's words ride update_ticket.
        self._save(REQUESTER, comment="<p>Any news?</p>")
        [b] = self._bells("ticket_reply")
        self.assertIn("Any news?", b.body)

    def test_the_modules_own_notice_still_goes_out(self):
        self._reply(REQUESTER, "<p>Still jammed.</p>")
        notices = (self.db.query(models.TaskNotification)
                   .filter(models.TaskNotification.for_email == AGENT["email"]).all())
        self.assertEqual([n.title for n in notices], ["New Comment on a Ticket"])

    def test_an_agents_reply_bells_nobody_this_way(self):
        self._reply(AGENT, "<p>Can you send a photo?</p>")
        self._reply(LEAD, "<p>Adding a note for everyone.</p>")
        self.assertEqual(self._bells("ticket_reply"), [])

    def test_an_unassigned_ticket_has_nobody_to_bell(self):
        t = self._get()
        t.assignee_email = ""
        self.db.commit()
        self._reply(REQUESTER, "<p>Hello?</p>")
        self.assertEqual(self._bells("ticket_reply"), [])

    def test_the_author_is_never_belled_about_their_own_reply(self):
        # A desk agent's own ticket that they also hold.
        t = self._get()
        t.requester_email = AGENT["email"]
        self.db.commit()
        self._reply(AGENT, "<p>Note to self.</p>")
        self.assertEqual(self._bells("ticket_reply"), [])

    def test_a_confidential_ticket_gets_no_reply_bell_at_all(self):
        self._ticket("hr1", code="000030", subject="Pay question", confidential_desk="hr", company_id="c1")
        self._reply(REQUESTER, "<p>My bank account number is 12345678.</p>", tid="hr1")
        self.assertEqual(self._bells("ticket_reply"), [])
        # Nothing of the reply reached ANY main-bell row.
        for b in self.db.query(N).all():
            self.assertNotIn("12345678", f"{b.title} {b.body}")

    def test_the_helper_refuses_a_confidential_ticket_itself(self):
        import ticket_bells
        self._ticket("hr2", code="000031", subject="Leave", confidential_desk="hr")
        out = ticket_bells.upsert(self.db, kind="ticket_reply", recipient=AGENT["email"], ticket=self._get("hr2"),
                                  title="X Replied", body="secret")
        self.db.commit()
        self.assertIsNone(out)
        self.assertEqual(self.db.query(N).count(), 0)


class HandedAwayTests(_Base):
    def test_a_third_person_handing_it_on_bells_whoever_had_it(self):
        self._save(LEAD, assignee_email=JORDAN["email"])
        [b] = self._bells("ticket_handed_off")
        self.assertEqual(b.recipient, AGENT["email"])
        self.assertEqual(b.title, "Lee Lead Handed Printer jam to Jordan Blake")
        self.assertEqual(b.body, "Ticket #27 · Printer jam")
        self.assertIn('"ticketId": "t1"', b.action)

    def test_the_next_assignee_taking_it_says_took_over(self):
        self._save(JORDAN, assignee_email=JORDAN["email"])
        [b] = self._bells("ticket_handed_off")
        self.assertEqual(b.recipient, AGENT["email"])
        self.assertEqual(b.title, "Jordan Blake Took Over Printer jam")

    def test_handing_it_over_yourself_bells_you_nothing(self):
        self._save(AGENT, assignee_email=JORDAN["email"])
        self.assertEqual(self._bells("ticket_handed_off"), [])

    def test_a_first_assignment_has_nobody_to_tell(self):
        t = self._get()
        t.assignee_email, t.status = "", "open"
        self.db.commit()
        self._save(LEAD, assignee_email=JORDAN["email"])
        self.assertEqual(self._bells("ticket_handed_off"), [])

    def test_a_confidential_ticket_sends_no_handed_away_bell(self):
        import ticket_confidential
        self._ticket("hr1", code="000030", subject="Pay question", confidential_desk="hr", company_id="c1")
        real = ticket_confidential._is_hr_for
        ticket_confidential._is_hr_for = lambda db, who, company_id: (who.get("email") == LEAD["email"])
        try:
            self._save(LEAD, tid="hr1", assignee_email=JORDAN["email"])
        finally:
            ticket_confidential._is_hr_for = real
        self.assertEqual(self._get("hr1").assignee_email, JORDAN["email"])
        self.assertEqual(self._bells("ticket_handed_off"), [])

    def test_handed_back_and_forth_is_one_row_a_person(self):
        self._save(LEAD, assignee_email=JORDAN["email"])
        self._save(LEAD, assignee_email=AGENT["email"])
        self._save(LEAD, assignee_email=JORDAN["email"])
        self.assertEqual(len(self._bells("ticket_handed_off", AGENT["email"])), 1)
        self.assertEqual(len(self._bells("ticket_handed_off", JORDAN["email"])), 1)


class HandoffNoteTests(_Base):
    NOTE = "She is on site until 3:00 PM - call, do not email."

    def test_the_note_is_stored_with_who_and_when(self):
        out = self._save(LEAD, assignee_email=JORDAN["email"], handoffNote=self.NOTE)
        t = self._get()
        self.assertEqual(t.handoff_note, self.NOTE)
        self.assertEqual(t.handoff_by_email, LEAD["email"])
        self.assertTrue(t.handoff_at)
        self.assertEqual((out["handoffNote"], out["handoffById"], out["handoffAt"]),
                         (self.NOTE, LEAD["email"], t.handoff_at))

    def test_it_is_capped_at_500_characters_of_plain_text(self):
        self._save(LEAD, assignee_email=JORDAN["email"], handoffNote="  spaced \n out  " + "x" * 600)
        note = self._get().handoff_note
        self.assertEqual(len(note), 500)
        self.assertTrue(note.startswith("spaced out x"))

    def test_the_new_assignees_notice_carries_it(self):
        self._save(LEAD, assignee_email=JORDAN["email"], handoffNote=self.NOTE)
        [b] = [b for b in self.db.query(N).filter(N.recipient == JORDAN["email"]).all()
               if b.title == "You Were Assigned a Ticket"]
        self.assertEqual(b.body, f"Ticket #27 · Printer jam - Lee Lead: {self.NOTE}")
        notice = (self.db.query(models.TaskNotification)
                  .filter(models.TaskNotification.for_email == JORDAN["email"],
                          models.TaskNotification.kind == "ticket_assigned").one())
        self.assertIn(self.NOTE, notice.body)

    def test_without_a_note_the_notice_reads_as_before(self):
        self._save(LEAD, assignee_email=JORDAN["email"])
        [b] = [b for b in self.db.query(N).filter(N.recipient == JORDAN["email"]).all()
               if b.title == "You Were Assigned a Ticket"]
        self.assertEqual(b.body, "Ticket #27 · Printer jam")

    def test_a_later_assignee_change_without_a_note_clears_it(self):
        self._save(LEAD, assignee_email=JORDAN["email"], handoffNote=self.NOTE)
        out = self._save(LEAD, assignee_email=AGENT["email"])
        t = self._get()
        self.assertEqual((t.handoff_note, t.handoff_by_email, t.handoff_at), ("", "", ""))
        self.assertEqual((out["handoffNote"], out["handoffById"], out["handoffAt"]), ("", "", ""))

    def test_a_note_without_an_assignee_change_is_not_kept(self):
        self._save(LEAD, priority="high", handoffNote=self.NOTE)
        self.assertEqual(self._get().handoff_note or "", "")

    def test_another_edit_leaves_the_note_alone(self):
        self._save(LEAD, assignee_email=JORDAN["email"], handoffNote=self.NOTE)
        self._save(LEAD, priority="high")
        self.assertEqual(self._get().handoff_note, self.NOTE)

    def test_it_is_in_the_history_for_the_desk_and_not_for_the_requester(self):
        self._save(LEAD, assignee_email=JORDAN["email"], handoffNote=self.NOTE)
        desk = [r for r in T.list_ticket_activity("t1", user=JORDAN, db=self.db) if r["type"] == "handoff_note"]
        self.assertEqual(len(desk), 1)
        self.assertEqual(desk[0]["detail"], f'left a hand-off note for Jordan Blake: "{self.NOTE}"')
        theirs = T.list_ticket_activity("t1", user=REQUESTER, db=self.db)
        self.assertEqual([r for r in theirs if r["type"] == "handoff_note"], [])
        self.assertFalse(any(self.NOTE in (r["detail"] or "") for r in theirs))
        # The assignment itself is still recorded the way it always was.
        self.assertTrue(any(r["type"] == "assigned" for r in theirs))

    def test_the_requester_never_receives_the_note(self):
        self._save(LEAD, assignee_email=JORDAN["email"], handoffNote=self.NOTE)
        mine = [r for r in T.list_tickets(mine=True, user=REQUESTER, db=self.db) if r["id"] == "t1"][0]
        self.assertEqual((mine["handoffNote"], mine["handoffById"], mine["handoffAt"]), ("", "", ""))
        for b in self.db.query(N).filter(N.recipient == REQUESTER["email"]).all():
            self.assertNotIn(self.NOTE, b.body)
        # The desk's list carries it.
        desk = [r for r in T.list_tickets(user=JORDAN, db=self.db) if r["id"] == "t1"][0]
        self.assertEqual(desk["handoffNote"], self.NOTE)
        # A dict built anywhere else never does.
        self.assertEqual(T.ticket_to_dict(self._get())["handoffNote"], "")

    def test_every_ticket_dict_has_the_three_fields(self):
        d = T.ticket_to_dict(self._get())
        for key in ("handoffNote", "handoffById", "handoffAt", "followUpAt", "followUpDue"):
            self.assertIn(key, d)


if __name__ == "__main__":
    unittest.main()
