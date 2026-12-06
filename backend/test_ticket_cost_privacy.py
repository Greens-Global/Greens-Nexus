"""What the work cost is the desk's (Neil, 12/06/2026: "Maintenance cost
should not be on the ticket for all").

A ticket's maintenance cost went out to every reader of the ticket - its
requester, a watcher, an outside guest - in the list, in the reply to an edit
and as an Activity line ("set the maintenance vendor / cost to ... / $300.00").

Pins:
  * the cost reaches whoever reads the ticket's internal notes (the desk) and
    the ticket's assignee, who keys it in on Resolve - nobody else;
  * a dict built anywhere else (ticket_to_dict alone) never carries it;
  * the Activity line that names the figure follows the same rule;
  * the vendor's NAME stays on the ticket for its readers, as before;
  * someone who cannot see the cost and saves another field does not wipe it.

Uses a throwaway sqlite file. No network: BackgroundTasks are never run.
Run on its own: python -m pytest test_ticket_cost_privacy.py
"""
import os
import tempfile
import unittest

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"

from fastapi import BackgroundTasks  # noqa: E402

import database  # noqa: E402
import models  # noqa: E402
from routers.task_util import now_iso  # noqa: E402
from routers import tickets as T  # noqa: E402

REQUESTER = {"email": "requester@greensglobal.com", "level": 1}
AGENT = {"email": "agent@greensglobal.com", "level": 1}          # on the desk
WATCHER = {"email": "watcher@greensglobal.com", "level": 1}      # cc'd, no desk grant
FIXER = {"email": "fixer@greensglobal.com", "level": 1}          # on the desk, and the assignee
HELPER = {"email": "helper@greensglobal.com", "level": 1}        # off the desk
DESK = {AGENT["email"], FIXER["email"]}


class WhoReadsTheCost(unittest.TestCase):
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
        auth._grants_for = lambda email, db: ({"tickets": 99} if (email or "").lower() in DESK else {})
        self.db = database.SessionLocal()
        for m in (models.TaskTicket, models.TaskComment, models.TaskActivity, models.NexusNotification,
                  models.TaskNotification):
            self.db.query(m).delete()
        self.db.add(models.TaskTicket(id="t1", code="000051", subject="Gate motor is stuck", status="in_progress",
                                      priority="medium", requester_email=REQUESTER["email"],
                                      assignee_email=FIXER["email"], watcher_emails=[WATCHER["email"]],
                                      created_at=now_iso(), modified_at=now_iso()))
        self.db.commit()
        T.update_ticket("t1", T.TicketUpdate(maintenance_vendor="Acme Gates", maintenance_cost="300"),
                        BackgroundTasks(), user=dict(FIXER), db=self.db)

    def tearDown(self):
        import auth
        auth._grants_for = self._grants
        self.db.close()

    def row(self, user, mine=False):
        return next(r for r in T.list_tickets(mine=mine, user=dict(user), db=self.db) if r["id"] == "t1")

    def kinds(self, user):
        return [a["type"] for a in T.list_ticket_activity("t1", user=dict(user), db=self.db)]

    def test_the_desk_and_the_assignee_read_it(self):
        self.assertEqual(self.row(AGENT)["maintenanceCost"], "300.00")
        self.assertEqual(self.row(FIXER)["maintenanceCost"], "300.00")
        self.assertIn("maintenance_changed", self.kinds(AGENT))
        self.assertIn("maintenance_changed", self.kinds(FIXER))

    def test_the_requester_and_a_watcher_do_not(self):
        for who in (REQUESTER, WATCHER):
            row = self.row(who, mine=True)
            self.assertIsNone(row["maintenanceCost"], who["email"])
            self.assertEqual(row["maintenanceVendor"], "Acme Gates")       # the name stays
            self.assertNotIn("maintenance_changed", self.kinds(who))
            for a in T.list_ticket_activity("t1", user=dict(who), db=self.db):
                self.assertNotIn("300", a["detail"] or "")

    def test_a_dict_built_anywhere_else_never_carries_it(self):
        t = self.db.get(models.TaskTicket, "t1")
        self.assertIsNone(T.ticket_to_dict(t)["maintenanceCost"])
        self.assertEqual(T._dict_for(self.db, t, dict(AGENT))["maintenanceCost"], "300.00")
        self.assertIsNone(T._dict_for(self.db, t, dict(REQUESTER))["maintenanceCost"])

    def test_an_assignee_off_the_desk_reads_it_too(self):
        t = self.db.get(models.TaskTicket, "t1")
        t.assignee_email = HELPER["email"]
        self.db.commit()
        self.assertEqual(self.row(HELPER, mine=False)["maintenanceCost"], "300.00")
        self.assertIn("maintenance_changed", self.kinds(HELPER))

    def test_the_reply_to_an_edit_follows_the_same_rule(self):
        out = T.update_ticket("t1", T.TicketUpdate(maintenance_cost="325"), BackgroundTasks(), user=FIXER, db=self.db)
        self.assertEqual(out["maintenanceCost"], "325.00")

    def test_a_desk_agent_who_raised_it_and_does_not_work_it_is_a_requester(self):
        # _sees_internal's own carve-out: on a ticket they raised, the desk
        # reads the desk side only when they work it or supervise.
        t = self.db.get(models.TaskTicket, "t1")
        t.requester_email = AGENT["email"]
        self.db.commit()
        self.assertEqual(T._sees_cost(t, dict(AGENT), T._sees_internal(self.db, t, dict(AGENT), True)),
                         T._sees_internal(self.db, t, dict(AGENT), True))

    def test_a_save_by_someone_who_cannot_see_it_does_not_wipe_it(self):
        T.add_ticket_comment("t1", T.TicketCommentBody(body="Any update?"), BackgroundTasks(),
                             user=dict(REQUESTER), db=self.db)
        self.assertEqual(self.db.get(models.TaskTicket, "t1").maintenance_cost, "300.00")


if __name__ == "__main__":
    unittest.main()
