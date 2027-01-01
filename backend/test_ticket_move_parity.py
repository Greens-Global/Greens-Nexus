"""
Whose move a ticket is - the server and the browser read it the same way
(Neil, 12/05/2026).

The rule lives in the browser (frontend/src/tickets/move.js `moveOf`): the
Mine list, the ticket's header line and My Work read it. The server needs it
in ONE place, the assign picker's "1 needs a move" count
(routers.tickets._is_their_move). Both sides run the cases in
ticket_move_cases.json - this file here, move.parity.test.js there - so a
change to one that is not made in the other fails a test.

Uses a throwaway sqlite file. No network.
"""
import json
import os
import tempfile
import unittest
from datetime import timedelta

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"

import models
import ticket_sla
from routers import tickets as T

HERE = os.path.dirname(os.path.abspath(__file__))
with open(os.path.join(HERE, "ticket_move_cases.json"), encoding="utf-8") as f:
    CASES = json.load(f)["cases"]


def _ticket(case) -> models.TaskTicket:
    now = ticket_sla.utcnow()
    follow = {"past": ticket_sla.iso(now - timedelta(hours=3)),
              "future": ticket_sla.iso(now + timedelta(days=2))}.get(case["followUp"], "")
    parked = case["status"] in ("waiting_user", "waiting_vendor", "on_hold", "waiting")
    return models.TaskTicket(
        status=case["status"], approval_status=case["approval"],
        requester_email=case["requester"], assignee_email=case["assignee"],
        first_response_at=ticket_sla.iso(now - timedelta(days=1)) if case["answered"] else "",
        # A parked ticket's clock is stopped, as ticket_sla.set_status leaves it.
        sla_paused_at=ticket_sla.iso(now - timedelta(days=1)) if parked else "",
        resolved_at=ticket_sla.iso(now - timedelta(days=1)) if case["status"] in ("resolved", "closed") else "",
        follow_up_at=follow)


class MoveParityTests(unittest.TestCase):
    def test_the_list_is_not_empty(self):
        self.assertGreaterEqual(len(CASES), 15)

    def test_every_case_reads_as_the_list_says(self):
        for case in CASES:
            with self.subTest(case["name"]):
                said = ticket_sla.utcnow() - timedelta(days=0 if case.get("saidAfterResolved") else 2)
                latest = ({"authorId": case["lastPublicBy"], "createdAt": ticket_sla.iso(said)}
                          if case["lastPublicBy"] else None)
                self.assertEqual(T._is_their_move(_ticket(case), latest), case["yours"])


if __name__ == "__main__":
    unittest.main()
