"""
Context beside a ticket and the assign picker's load (Neil, 12/05/2026).

GET /task-tickets/{id}/context - the same requester's other live tickets,
how many they raised in a year, and the last resolved ticket about the same
help topic that says what fixed it. Equal stored values only; every row is
one the caller's own ticket list would show, and never a confidential
(Ask HR) ticket.

GET /task-tickets/assignees/load - per person: live tickets held, how many
are their move, and the last day of approved time off covering today.

Uses a throwaway sqlite file. No network.
"""
import os
import tempfile
import unittest
from datetime import datetime, timedelta, timezone

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

import auth
import database
import models
import ticket_sla
from routers.task_util import gen_id, log_activity
from routers import tickets as T

ELENA = {"email": "elena.ruiz@greensglobal.com", "level": 1}      # the requester
SAM = {"email": "sam.lee@greensglobal.com", "level": 1}           # another requester
AGENT = {"email": "agent@greensglobal.com", "level": 3}
JORDAN = {"email": "jordan.blake@greensglobal.com", "level": 3}
STRANGER = {"email": "stranger@greensglobal.com", "level": 1}
DESK = {AGENT["email"], JORDAN["email"]}
NOW = datetime.now(timezone.utc)


def _ago(**kw):
    return (NOW - timedelta(**kw)).isoformat()


def tearDownModule():
    database.engine.dispose()
    os.remove(_tmp_db.name)


class _Base(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        models.Base.metadata.create_all(bind=database.engine)

    def setUp(self):
        self._grants = auth._grants_for
        auth._grants_for = lambda email, db: ({"tickets": 99} if email in DESK else {})
        self.db = database.SessionLocal()
        for m in (models.TaskTicket, models.TaskComment, models.TaskActivity, models.TimeOffRequest,
                  models.NexusNotification, models.TaskNotification, models.NexusEmployee):
            self.db.query(m).execution_options(include_confidential=True, include_deleted=True).delete()
        self.db.add(models.NexusEmployee(id="e-j", first_name="Jordan", last_name="Blake",
                                         work_email=JORDAN["email"], status="active", deleted_at=""))
        self.db.commit()
        self._n = 100

    def tearDown(self):
        auth._grants_for = self._grants
        self.db.close()

    def _ticket(self, tid, **over):
        self._n += 1
        base = dict(id=tid, code=f"{self._n:06d}", subject=f"Subject {tid}", status="in_progress",
                    priority="medium", requester_email=ELENA["email"], assignee_email=AGENT["email"],
                    first_response_at=_ago(hours=1), created_at=_ago(days=1), modified_at=_ago(days=1))
        base.update(over)
        self.db.add(models.TaskTicket(**base))
        self.db.commit()


class ContextTests(_Base):
    def _ctx(self, tid="t1", user=AGENT):
        return T.ticket_context(tid, user=user, db=self.db)

    def test_the_shape_with_nothing_else_around(self):
        self._ticket("t1")
        self.assertEqual(self._ctx(), {"otherOpen": [], "yearCount": 1, "solvedBefore": None})

    def test_other_open_is_the_same_requesters_live_tickets_newest_first_five_at_most(self):
        self._ticket("t1")
        for i in range(7):
            self._ticket(f"o{i}", created_at=_ago(days=10 - i), status="open")
        self._ticket("done", status="resolved", created_at=_ago(hours=2))
        self._ticket("sams", requester_email=SAM["email"], created_at=_ago(hours=1))
        out = self._ctx()
        self.assertEqual([r["id"] for r in out["otherOpen"]], ["o6", "o5", "o4", "o3", "o2"])
        self.assertEqual(set(out["otherOpen"][0]), {"id", "code", "subject", "status"})
        self.assertEqual(out["otherOpen"][0]["status"], "open")
        self.assertNotIn("t1", [r["id"] for r in out["otherOpen"]])

    def test_year_count_is_theirs_in_the_last_365_days_this_one_included(self):
        self._ticket("t1")
        self._ticket("recent", status="closed", created_at=_ago(days=200))
        self._ticket("old", status="closed", created_at=_ago(days=400))
        self._ticket("sams", requester_email=SAM["email"])
        self.assertEqual(self._ctx()["yearCount"], 2)

    def test_solved_before_is_the_newest_resolved_ticket_with_the_same_topic(self):
        topic = dict(application="Printer or Scanner", type_fields={"svc_helpSubtopic": "Front Office"})
        self._ticket("t1", **topic)
        self._ticket("older", status="closed", resolved_at=_ago(days=30), resolution_note="Cleared the feed tray.",
                     requester_email=SAM["email"], **topic)
        self._ticket("newer", status="resolved", resolved_at=_ago(days=3), resolution_note="Replaced the roller.",
                     requester_email=SAM["email"], assignee_email=JORDAN["email"], **topic)
        log_activity(self.db, type="status_changed", actor_email=JORDAN["email"], entity_kind="ticket",
                     entity_id="newer", detail="changed status to Resolved",
                     change={"field": "status", "label": "Status", "from": "in_progress", "to": "resolved"})
        self.db.commit()
        got = self._ctx()["solvedBefore"]
        self.assertEqual(set(got), {"id", "code", "subject", "resolvedAt", "resolvedById", "resolvedByName",
                                    "resolutionNote"})
        self.assertEqual(got["id"], "newer")
        self.assertEqual(got["resolutionNote"], "Replaced the roller.")
        self.assertEqual((got["resolvedById"], got["resolvedByName"]), (JORDAN["email"], "Jordan Blake"))
        self.assertTrue(got["resolvedAt"])

    def test_solved_before_needs_equal_stored_values_nothing_fuzzy(self):
        self._ticket("t1", application="Printer or Scanner", type_fields={"svc_helpSubtopic": "Front Office"})
        done = dict(status="resolved", resolved_at=_ago(days=3), resolution_note="Fixed.")
        self._ticket("other-topic", application="Printer", **done)
        self._ticket("other-sub", application="Printer or Scanner", type_fields={"svc_helpSubtopic": "Warehouse"}, **done)
        self._ticket("no-sub", application="Printer or Scanner", **done)
        self._ticket("no-note", application="Printer or Scanner", type_fields={"svc_helpSubtopic": "Front Office"},
                     status="resolved", resolved_at=_ago(days=1), resolution_note="")
        self._ticket("self", application="Printer or Scanner", type_fields={"svc_helpSubtopic": "Front Office"},
                     status="resolved", resolved_at=_ago(days=1), resolution_note="Resolved by the requester.")
        self._ticket("still-open", application="Printer or Scanner", type_fields={"svc_helpSubtopic": "Front Office"},
                     status="in_progress", resolution_note="Half way.")
        self.assertIsNone(self._ctx()["solvedBefore"])

    def test_a_ticket_with_no_topic_has_no_solved_before(self):
        self._ticket("t1", application="")
        self._ticket("x", application="", status="resolved", resolved_at=_ago(days=1), resolution_note="Fixed.")
        self.assertIsNone(self._ctx()["solvedBefore"])

    def test_a_confidential_ticket_never_shows_in_another_tickets_context(self):
        topic = dict(application="Payroll")
        self._ticket("t1", **topic)
        self._ticket("hr-open", confidential_desk="hr", status="open", subject="My pay is wrong", **topic)
        self._ticket("hr-done", confidential_desk="hr", status="resolved", resolved_at=_ago(days=1),
                     resolution_note="Corrected the salary.", subject="Salary correction", **topic)
        for user in (AGENT, ELENA):
            with self.subTest(user=user["email"]):
                out = self._ctx(user=user)
                self.assertEqual(out["otherOpen"], [])
                self.assertIsNone(out["solvedBefore"])
                self.assertEqual(out["yearCount"], 1)   # not even counted
                self.assertNotIn("pay", str(out).lower())
                self.assertNotIn("salary", str(out).lower())

    def test_off_the_desk_only_tickets_the_caller_could_open_are_named(self):
        topic = dict(application="Printer or Scanner")
        # Sam is on t1 as a collaborator; Elena's other tickets are not his to see.
        self._ticket("t1", watcher_emails=[SAM["email"]], **topic)
        self._ticket("elenas-other", status="open")
        self._ticket("shared", status="open", watcher_emails=[SAM["email"]])
        self._ticket("someone-elses-fix", requester_email="third@greensglobal.com", status="resolved",
                     resolved_at=_ago(days=1), resolution_note="Reseated the cable.", **topic)
        out = self._ctx(user=SAM)
        self.assertEqual([r["id"] for r in out["otherOpen"]], ["shared"])
        self.assertEqual(out["yearCount"], 2)          # t1 and the one he is on
        self.assertIsNone(out["solvedBefore"])
        # The desk sees them all.
        desk = self._ctx(user=AGENT)
        self.assertEqual(sorted(r["id"] for r in desk["otherOpen"]), ["elenas-other", "shared"])
        self.assertEqual(desk["solvedBefore"]["id"], "someone-elses-fix")

    def test_the_caller_must_be_able_to_read_the_ticket(self):
        self._ticket("t1")
        with self.assertRaises(HTTPException) as cm:
            self._ctx(user=STRANGER)
        self.assertEqual(cm.exception.status_code, 403)
        self._ticket("hr1", confidential_desk="hr", company_id="c1", assignee_email="",
                     requester_email=SAM["email"])
        with self.assertRaises(HTTPException) as cm:
            self._ctx("hr1", user=AGENT)
        self.assertEqual(cm.exception.status_code, 404)

    def test_the_route_changes_nothing(self):
        self._ticket("t1", application="Printer or Scanner")
        before = self.db.query(models.TaskActivity).count(), self.db.query(models.NexusNotification).count()
        self._ctx()
        self.assertFalse(self.db.dirty or self.db.new)
        self.assertEqual(before, (self.db.query(models.TaskActivity).count(),
                                  self.db.query(models.NexusNotification).count()))


class LoadTests(_Base):
    def _load(self, user=AGENT):
        return {p["email"]: p for p in T.assignee_load(user=user, db=self.db)}

    def _comment(self, tid, author, at):
        self.db.add(models.TaskComment(id=gen_id(), task_id=tid, author_email=author, body="<p>hi</p>",
                                       internal=False, created_at=at))
        self.db.commit()

    def test_open_and_yours_per_assignee(self):
        past, ahead = ticket_sla.iso(NOW - timedelta(hours=1)), ticket_sla.iso(NOW + timedelta(days=2))
        self._ticket("quiet")                                              # answered, in progress
        self._ticket("unanswered", first_response_at="")                    # needs a reply
        self._ticket("she-wrote")                                           # the requester wrote last
        self._comment("she-wrote", ELENA["email"], _ago(minutes=5))
        self._ticket("reopened", status="reopened")
        self._ticket("parked", status="waiting_user", sla_paused_at=_ago(days=1), follow_up_at=ahead)
        self._ticket("back", status="waiting_vendor", follow_up_at=past)    # its follow-up day came
        self._ticket("pending", status="reopened", approval_status="pending")
        self._ticket("done", status="resolved")
        self._ticket("jordans", assignee_email=JORDAN["email"])
        self._ticket("nobody", assignee_email="")
        self._ticket("hr", confidential_desk="hr", first_response_at="")    # never counted
        load = self._load()
        self.assertEqual(load[AGENT["email"]], {"email": AGENT["email"], "open": 7, "yours": 4, "offUntil": ""})
        self.assertEqual((load[JORDAN["email"]]["open"], load[JORDAN["email"]]["yours"]), (1, 0))
        self.assertNotIn("", load)

    def test_off_until_is_the_last_day_of_approved_time_off_covering_today(self):
        self._ticket("a")
        self._ticket("j", assignee_email=JORDAN["email"])
        import ticket_notify
        zone = ticket_notify._zone_for(self.db, JORDAN["email"])
        today = datetime.fromisoformat(ticket_sla.local_day(ticket_sla.iso(NOW), zone)).date()
        R = models.TimeOffRequest

        def off(email, start, end, status="approved", **kw):
            self.db.add(R(id=gen_id(), employee_email=email, type="vacation", status=status,
                          start_date=start.isoformat(), end_date=end.isoformat(), **kw))

        off(JORDAN["email"], today - timedelta(days=1), today + timedelta(days=3))
        off(JORDAN["email"], today + timedelta(days=10), today + timedelta(days=12))    # not today
        off(AGENT["email"], today, today + timedelta(days=5), status="pending")        # not approved
        off(AGENT["email"], today, today, start_time="14:00", end_time="16:00")        # two hours
        self.db.commit()
        load = self._load()
        self.assertEqual(load[JORDAN["email"]]["offUntil"], (today + timedelta(days=3)).isoformat())
        self.assertEqual(load[AGENT["email"]]["offUntil"], "")

    def test_the_numbers_are_the_callers_own_scope(self):
        # Off the desk, Sam's list holds only the ticket he is on.
        self._ticket("his", watcher_emails=[SAM["email"]], first_response_at="")
        self._ticket("not-his", first_response_at="")
        load = self._load(user=SAM)
        self.assertEqual(load, {AGENT["email"]: {"email": AGENT["email"], "open": 1, "yours": 1, "offUntil": ""}})

    def test_a_desk_caller_also_gets_the_roster_at_zero(self):
        import ticket_notify
        cfg = ticket_notify.get_settings(self.db)
        ticket_notify.save_settings(self.db, {"agentEmails": [JORDAN["email"]]}, AGENT["email"])
        try:
            self._ticket("a")
            load = self._load()
            self.assertEqual(load[JORDAN["email"]], {"email": JORDAN["email"], "open": 0, "yours": 0, "offUntil": ""})
            self.assertEqual(load[AGENT["email"]]["open"], 1)
        finally:
            ticket_notify.save_settings(self.db, {"agentEmails": cfg.get("agentEmails") or []}, AGENT["email"])

    def test_the_path_is_not_swallowed_by_a_ticket_id_route(self):
        from routers import property_tickets, ticket_items
        app = FastAPI()
        for r in (T.router, property_tickets.router, ticket_items.router):
            app.include_router(r)
        app.dependency_overrides[auth.get_current_user] = lambda: dict(AGENT)
        self._ticket("a")
        c = TestClient(app)
        r = c.get("/task-tickets/assignees/load")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json(), [{"email": AGENT["email"], "open": 1, "yours": 0, "offUntil": ""}])
        r = c.get("/task-tickets/a/context")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(set(r.json()), {"otherOpen", "yearCount", "solvedBefore"})
        # The save takes the payload's own names over the wire.
        r = c.patch("/task-tickets/a", json={"status": "on_hold", "followUpAt": "2027-01-05"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["followUpAt"], "2027-01-05T17:00:00+00:00")
        r = c.patch("/task-tickets/a", json={"assignee_email": JORDAN["email"], "handoffNote": "Call first."})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["handoffNote"], "Call first.")
        r = c.post("/task-tickets/a/seen")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertTrue(r.json()["seenAt"])


if __name__ == "__main__":
    unittest.main()
