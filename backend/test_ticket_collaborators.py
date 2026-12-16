"""
Collaborators on a ticket (Oct 14 2026, Sagar: "a collaborator option on the
tickets as in the task module"). They are the ticket's watcher_emails: they
can open it, reply and hear about it. Anyone who may edit the ticket at all
may add or remove them - the requester after it left Open, a desk agent
triaging it, even someone locked out of an in-progress ticket's fields - and
each one added gets a bell.

Uses a throwaway sqlite file. No network.
"""
import os
import tempfile
import unittest

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"

from fastapi import BackgroundTasks, HTTPException

import database
import models
from routers.task_util import now_iso
from routers import tickets as T

REQUESTER = {"email": "requester@greensglobal.com", "level": 1}
ASSIGNEE = {"email": "assignee@greensglobal.com", "level": 1}
AGENT = {"email": "agent@greensglobal.com", "level": 1}
NEW = "urmi@greensglobal.com"
# Addresses the picker never offers (12/16/2026): the field saved whatever
# it was sent, so a hand-made request could put any of them on a ticket.
OUTSIDE = "dispatch@acme-plumbing.example"
LEFT = "left.person@greensglobal.com"
GUEST = "guest.person@partner.example"
NOT_STAFF = "A collaborator must be someone on the Nexus People list."


class TicketCollaboratorTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        models.Base.metadata.create_all(bind=database.engine)

    @classmethod
    def tearDownClass(cls):
        database.engine.dispose()
        os.remove(_tmp_db.name)

    def setUp(self):
        import auth
        self._grants = auth._grants_for
        auth._grants_for = lambda email, db: ({"tickets": 99} if email in (ASSIGNEE["email"], AGENT["email"]) else {})
        self.db = database.SessionLocal()
        for m in (models.TaskTicket, models.TaskNotification, models.TaskActivity, models.NexusEmployee):
            self.db.query(m).delete()
        for i, (email, status, kind) in enumerate((
                (REQUESTER["email"], "active", "employee"), (ASSIGNEE["email"], "active", "employee"),
                (AGENT["email"], "active", "employee"), (NEW, "active", "employee"),
                (LEFT, "offboarded", "employee"), (GUEST, "active", "guest"))):
            self.db.add(models.NexusEmployee(id=f"e{i}", work_email=email, first_name=email.split("@")[0].title(),
                                             last_name="Person", status=status, identity_type=kind))
        self.db.commit()

    def tearDown(self):
        import auth
        auth._grants_for = self._grants
        self.db.close()

    def _ticket(self, status, assignee="", watchers=None):
        t = models.TaskTicket(id="t1", code="TIC-1", subject="Printer down", status=status,
                              priority="medium", requester_email=REQUESTER["email"],
                              assignee_email=assignee, watcher_emails=watchers or [],
                              created_at=now_iso(), modified_at=now_iso())
        self.db.add(t)
        self.db.commit()
        return t

    def _update(self, user, **fields):
        T.update_ticket("t1", T.TicketUpdate(**fields), BackgroundTasks(), user=user, db=self.db)
        self.db.expire_all()
        return self.db.get(models.TaskTicket, "t1")

    def test_the_requester_adds_one_after_the_ticket_left_open(self):
        self._ticket("waiting_user")
        t = self._update(REQUESTER, watcher_emails=[NEW])
        self.assertEqual(t.watcher_emails, [NEW])

    def test_a_desk_agent_adds_one_while_triaging(self):
        self._ticket("open")
        t = self._update(AGENT, watcher_emails=[NEW])
        self.assertEqual(t.watcher_emails, [NEW])

    def test_collaborators_stay_editable_while_it_is_locked_to_its_assignee(self):
        self._ticket("in_progress", assignee=ASSIGNEE["email"])
        t = self._update(REQUESTER, watcher_emails=[NEW])
        self.assertEqual(t.watcher_emails, [NEW])
        # ...but nothing else is, and the refusal still says why.
        with self.assertRaises(HTTPException) as ctx:
            self._update(REQUESTER, priority="high")
        self.assertIn("in progress and assigned", ctx.exception.detail)

    def test_addresses_are_cleaned_and_kept_once(self):
        self._ticket("open")
        t = self._update(AGENT, watcher_emails=[" Urmi@GreensGlobal.com ", NEW, ""])
        self.assertEqual(t.watcher_emails, [NEW])

    def test_each_one_added_gets_a_bell_and_the_trail_says_so(self):
        self._ticket("open", watchers=["old@greensglobal.com"])
        self._update(AGENT, watcher_emails=[NEW, AGENT["email"]])
        bells = self.db.query(models.TaskNotification).filter(models.TaskNotification.kind == "ticket_collaborator").all()
        self.assertEqual([b.for_email for b in bells], [NEW])   # not the agent who added themselves
        kinds = {a.type for a in self.db.query(models.TaskActivity).all()}
        self.assertTrue({"watcher_added", "watcher_removed"} <= kinds)

    # ── a collaborator is a person here (12/16/2026) ─────────────────────────
    def _refused(self, user, emails):
        with self.assertRaises(HTTPException) as ctx:
            self._update(user, watcher_emails=emails)
        self.assertEqual(ctx.exception.status_code, 400)
        self.assertEqual(ctx.exception.detail, NOT_STAFF)
        self.db.rollback()
        self.db.expire_all()
        t = self.db.get(models.TaskTicket, "t1")
        self.assertEqual(self.db.query(models.TaskNotification).count(), 0)
        return t

    def test_an_outside_address_is_not_added(self):
        self._ticket("open")
        t = self._refused(AGENT, [OUTSIDE])
        self.assertEqual(t.watcher_emails, [])

    def test_a_person_who_left_is_not_added(self):
        self._ticket("open")
        self._refused(AGENT, [LEFT])

    def test_an_outside_guest_is_not_added(self):
        self._ticket("open")
        self._refused(REQUESTER, [GUEST])

    def test_one_bad_address_refuses_the_whole_list(self):
        self._ticket("open")
        t = self._refused(AGENT, [NEW, OUTSIDE])
        self.assertEqual(t.watcher_emails, [])

    def test_someone_already_on_the_ticket_is_kept(self):
        """Only a NEW name is checked: a ticket that already carries an old
        address still saves, and that address can be taken off."""
        self._ticket("open", watchers=[OUTSIDE])
        t = self._update(AGENT, watcher_emails=[OUTSIDE, NEW])
        self.assertEqual(t.watcher_emails, [OUTSIDE, NEW])
        t = self._update(AGENT, watcher_emails=[NEW])
        self.assertEqual(t.watcher_emails, [NEW])

    def test_you_may_always_add_yourself(self):
        """Following a ticket you can already edit asks nothing of the People
        list - a role holder with no People row still can."""
        self.db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email == AGENT["email"]).delete()
        self.db.commit()
        self._ticket("open")
        t = self._update(AGENT, watcher_emails=[AGENT["email"]])
        self.assertEqual(t.watcher_emails, [AGENT["email"]])

    def test_a_new_ticket_refuses_one_too(self):
        body = T.TicketBody(subject="Gate will not open", description="", watcher_emails=[OUTSIDE])
        with self.assertRaises(HTTPException) as ctx:
            T.file_ticket(body, BackgroundTasks(), AGENT, self.db)
        self.assertEqual((ctx.exception.status_code, ctx.exception.detail), (400, NOT_STAFF))
        self.db.rollback()
        self.assertEqual(self.db.query(models.TaskTicket).count(), 0)

    def test_a_new_ticket_takes_a_colleague(self):
        body = T.TicketBody(subject="Gate will not open", description="", watcher_emails=[NEW])
        made = T.file_ticket(body, BackgroundTasks(), AGENT, self.db)
        self.assertEqual(made["watcherIds"], [NEW])


if __name__ == "__main__":
    unittest.main()
