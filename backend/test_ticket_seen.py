"""
Who last opened a ticket (Neil, 12/05/2026 - "Nothing Is Missed").

POST /task-tickets/{id}/seen stamps the CALLER's own row in task_ticket_seen
and every ticket the list hands back carries that caller's `seenAt` ("" when
they never opened it) - per person, one query for the whole list, nothing
under Act As, and a ticket the caller may not read answers 404 / 403 exactly
as its other routes do. The requester's unread dot on Support
(`requesterSeenAt`) keeps working.

Uses a throwaway sqlite file. No network.
"""
import os
import tempfile
import unittest

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"

from fastapi import BackgroundTasks, HTTPException
from sqlalchemy import event

import database
import models
from routers.task_util import now_iso
from routers import tickets as T

REQUESTER = {"email": "requester@greensglobal.com", "level": 1}
AGENT = {"email": "agent@greensglobal.com", "level": 3}
OTHER = {"email": "other.agent@greensglobal.com", "level": 3}
STRANGER = {"email": "stranger@greensglobal.com", "level": 1}
DESK = {AGENT["email"], OTHER["email"]}


def tearDownModule():
    database.engine.dispose()
    os.remove(_tmp_db.name)


class TicketSeenTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        models.Base.metadata.create_all(bind=database.engine)

    def setUp(self):
        import auth
        self._grants = auth._grants_for
        auth._grants_for = lambda email, db: ({"tickets": 99} if email in DESK else {})
        self.db = database.SessionLocal()
        for m in (models.TaskTicket, models.TaskTicketSeen, models.TaskComment, models.TaskActivity,
                  models.NexusNotification, models.TaskNotification):
            self.db.query(m).execution_options(include_confidential=True, include_deleted=True).delete()
        now = now_iso()
        for tid, code in (("t1", "000027"), ("t2", "000028")):
            self.db.add(models.TaskTicket(id=tid, code=code, subject=f"Printer jam {tid}", status="in_progress",
                                          priority="medium", requester_email=REQUESTER["email"],
                                          assignee_email=AGENT["email"], created_at=now, modified_at=now))
        self.db.commit()

    def tearDown(self):
        import auth
        auth._grants_for = self._grants
        self.db.close()

    def _row(self, rows, tid):
        return [r for r in rows if r["id"] == tid][0]

    def test_the_model_is_one_row_per_ticket_and_person(self):
        S = models.TaskTicketSeen
        self.assertEqual(S.__tablename__, "task_ticket_seen")
        self.assertTrue(S.__table__.c.email.index)
        self.assertTrue(S.__table__.c.ticket_id.index)
        uniques = [sorted(c.name for c in u.columns) for u in S.__table__.constraints
                   if u.__class__.__name__ == "UniqueConstraint"]
        self.assertIn(["email", "ticket_id"], uniques)

    def test_never_opened_reads_blank_on_every_row(self):
        rows = T.list_tickets(user=AGENT, db=self.db)
        self.assertEqual({r["seenAt"] for r in rows}, {""})

    def test_marking_returns_and_stores_the_callers_time(self):
        out = T.mark_ticket_seen("t1", user=AGENT, db=self.db)
        self.assertTrue(out["seenAt"])
        rows = T.list_tickets(user=AGENT, db=self.db)
        self.assertEqual(self._row(rows, "t1")["seenAt"], out["seenAt"])
        self.assertEqual(self._row(rows, "t2")["seenAt"], "")
        [stored] = self.db.query(models.TaskTicketSeen).all()
        self.assertEqual((stored.ticket_id, stored.email), ("t1", AGENT["email"]))

    def test_seen_is_per_person(self):
        T.mark_ticket_seen("t1", user=AGENT, db=self.db)
        self.assertEqual(self._row(T.list_tickets(user=OTHER, db=self.db), "t1")["seenAt"], "")
        mine = T.mark_ticket_seen("t1", user=OTHER, db=self.db)["seenAt"]
        self.assertEqual(self._row(T.list_tickets(user=OTHER, db=self.db), "t1")["seenAt"], mine)
        self.assertEqual(self.db.query(models.TaskTicketSeen).count(), 2)

    def test_the_email_is_stored_lowercased(self):
        T.mark_ticket_seen("t1", user={"email": "Agent@GreensGlobal.com", "level": 3}, db=self.db)
        [stored] = self.db.query(models.TaskTicketSeen).all()
        self.assertEqual(stored.email, AGENT["email"])
        self.assertTrue(self._row(T.list_tickets(user=AGENT, db=self.db), "t1")["seenAt"])

    def test_opening_it_again_moves_the_one_row(self):
        first = T.mark_ticket_seen("t1", user=AGENT, db=self.db)["seenAt"]
        second = T.mark_ticket_seen("t1", user=AGENT, db=self.db)["seenAt"]
        self.assertGreaterEqual(second, first)
        self.assertEqual(self.db.query(models.TaskTicketSeen).count(), 1)
        self.assertEqual(self.db.query(models.TaskTicketSeen).first().seen_at, second)

    def test_under_act_as_nothing_is_written(self):
        mine = T.mark_ticket_seen("t1", user=AGENT, db=self.db)["seenAt"]
        acting = dict(AGENT, acting_as=AGENT["email"], real_email="admin@greensglobal.com", real_level=5)
        again = T.mark_ticket_seen("t1", user=acting, db=self.db)
        self.assertEqual(again["seenAt"], mine)   # the current value, untouched
        # ...and a ticket the person never opened stays never opened.
        self.assertEqual(T.mark_ticket_seen("t2", user=acting, db=self.db)["seenAt"], "")
        self.assertEqual(self.db.query(models.TaskTicketSeen).count(), 1)
        # Nor does someone acting as the requester clear the requester's unread dot.
        as_requester = dict(REQUESTER, acting_as=REQUESTER["email"], real_email="admin@greensglobal.com")
        T.mark_ticket_seen("t2", user=as_requester, db=self.db)
        self.db.expire_all()
        self.assertEqual(self.db.get(models.TaskTicket, "t2").requester_seen_at or "", "")

    def test_the_requesters_unread_dot_still_clears(self):
        out = T.mark_ticket_seen("t1", user=REQUESTER, db=self.db)
        self.assertTrue(out["requesterSeenAt"])
        self.assertEqual(out["seenAt"], out["requesterSeenAt"])
        # The agent opening it never touches the requester's dot.
        self.db.expire_all()
        t2 = T.mark_ticket_seen("t2", user=AGENT, db=self.db)
        self.assertEqual(t2["requesterSeenAt"], "")

    def test_someone_who_may_not_read_it_cannot_mark_it(self):
        with self.assertRaises(HTTPException) as cm:
            T.mark_ticket_seen("t1", user=STRANGER, db=self.db)
        self.assertEqual(cm.exception.status_code, 403)
        with self.assertRaises(HTTPException) as cm:
            T.mark_ticket_seen("nope", user=AGENT, db=self.db)
        self.assertEqual(cm.exception.status_code, 404)
        self.assertEqual(self.db.query(models.TaskTicketSeen).count(), 0)

    def test_a_confidential_ticket_is_not_found_for_the_desk(self):
        now = now_iso()
        self.db.add(models.TaskTicket(id="hr1", code="000030", subject="Pay question", status="open",
                                      priority="medium", requester_email=REQUESTER["email"],
                                      confidential_desk="hr", company_id="c1", created_at=now, modified_at=now))
        self.db.commit()
        with self.assertRaises(HTTPException) as cm:
            T.mark_ticket_seen("hr1", user=AGENT, db=self.db)   # on the desk, not HR
        self.assertEqual(cm.exception.status_code, 404)
        self.assertEqual(self.db.query(models.TaskTicketSeen).count(), 0)
        # Its own requester may.
        self.assertTrue(T.mark_ticket_seen("hr1", user=REQUESTER, db=self.db)["seenAt"])

    def test_the_list_loads_every_seen_time_in_one_query(self):
        now = now_iso()
        for i in range(12):
            self.db.add(models.TaskTicket(id=f"m{i}", code=f"0001{i:02d}", subject=f"Ticket {i}", status="open",
                                          priority="medium", requester_email=REQUESTER["email"],
                                          created_at=now, modified_at=now))
        self.db.commit()
        for i in range(12):
            T.mark_ticket_seen(f"m{i}", user=AGENT, db=self.db)
        hits = []

        def _count(conn, cursor, statement, parameters, context, executemany):
            if "task_ticket_seen" in statement:
                hits.append(statement)

        event.listen(database.engine, "before_cursor_execute", _count)
        try:
            rows = T.list_tickets(user=AGENT, db=self.db)
        finally:
            event.remove(database.engine, "before_cursor_execute", _count)
        self.assertEqual(len(hits), 1, hits)
        self.assertEqual(len([r for r in rows if r["seenAt"]]), 12)

    def test_a_saves_reply_carries_it_too(self):
        mine = T.mark_ticket_seen("t1", user=AGENT, db=self.db)["seenAt"]
        out = T.update_ticket("t1", T.TicketUpdate(priority="high"), BackgroundTasks(), user=AGENT, db=self.db)
        self.assertEqual(out["seenAt"], mine)
        other = T.update_ticket("t1", T.TicketUpdate(priority="low"), BackgroundTasks(), user=OTHER, db=self.db)
        self.assertEqual(other["seenAt"], "")

    def test_the_requesters_own_list_carries_theirs(self):
        mine = T.mark_ticket_seen("t1", user=REQUESTER, db=self.db)["seenAt"]
        rows = T.list_tickets(mine=True, user=REQUESTER, db=self.db)
        self.assertEqual(self._row(rows, "t1")["seenAt"], mine)
        self.assertEqual(self._row(rows, "t2")["seenAt"], "")


if __name__ == "__main__":
    unittest.main()
