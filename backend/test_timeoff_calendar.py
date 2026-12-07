"""
Approved time off on Outlook calendars (timeoff_calendar.py, Neil 12/05/2026).

The Graph callable is a fake that records every call and answers what the
test says. Uses a throwaway sqlite file; nothing reaches Microsoft.

Run with: python -m unittest test_timeoff_calendar -v
"""
import json
import os
import tempfile
import unittest
from datetime import datetime, timedelta, timezone

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ["NEXUS_SKIP_AUTH"] = "true"

import database                                          # noqa: E402
import models                                            # noqa: E402
import scoped_settings                                   # noqa: E402
import shift_calendar                                    # noqa: E402
import timeoff_calendar as tc                            # noqa: E402

ENT, OTHER_ENT = "ent-on", "ent-off"
AMY, BOB, NOMAIL, ZOE = ("amy@greensglobal.com", "bob@greensglobal.com", "nomail@greensglobal.com",
                         "zoe@greensglobal.com")
NOW = datetime(2026, 12, 7, 18, 0, tzinfo=timezone.utc)
D = lambda n: (NOW.date() + timedelta(days=n)).isoformat()   # noqa: E731


class FakeGraph:
    """Answers (status, data) per method; records every call."""

    def __init__(self, create_status=201, patch_status=200, delete_status=204):
        self.calls = []
        self.create_status, self.patch_status, self.delete_status = create_status, patch_status, delete_status
        self.n = 0

    def __call__(self, method, path, body=None):
        self.calls.append((method, path, body))
        if method == "POST":
            self.n += 1
            return self.create_status, {"id": f"evt-{self.n}"} if self.create_status < 300 else {"error": {"message": "no"}}
        if method == "PATCH":
            return self.patch_status, {}
        return self.delete_status, {}

    def by(self, method):
        return [c for c in self.calls if c[0] == method]


class TimeOffCalendarTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        models.Base.metadata.create_all(bind=database.engine)

    @classmethod
    def tearDownClass(cls):
        database.engine.dispose()
        os.remove(_tmp_db.name)

    def setUp(self):
        self.db = database.SessionLocal()
        for m in (models.TimeOffCalendarEvent, models.TimeOffRequest, models.NexusEmployee, models.NexusSetting,
                  models.HrEntity):
            self.db.query(m).delete()
        self.db.add(models.HrEntity(id=ENT, name="Greens Storage"))
        self.db.add(models.HrEntity(id=OTHER_ENT, name="Greens Build"))
        for em, first, m365, ent in ((AMY, "Amy", "m365-amy", ENT), (BOB, "Bob", "m365-bob", ENT),
                                     (NOMAIL, "Nomail", "", ENT), (ZOE, "Zoe", "m365-zoe", OTHER_ENT)):
            self.db.add(models.NexusEmployee(id=f"emp-{em}", first_name=first, last_name="Lee", work_email=em,
                                             status="active", deleted_at="", company=ENT if ent == ENT else OTHER_ENT,
                                             m365_id=m365, time_zone="America/Los_Angeles"))
        self.db.commit()
        tc._disabled_until, tc._disabled_reason = 0.0, ""
        self._switch(True)   # off by default; most tests are about the sync

    def tearDown(self):
        self.db.rollback()
        self.db.close()

    def _switch(self, on, company=ENT):
        scoped_settings.save(self.db, tc.SETTING_KEY, company, {"on": on}, "test")
        self.db.commit()

    def _req(self, rid, email=AMY, start=None, end=None, status="approved", **kw):
        r = models.TimeOffRequest(id=rid, employee_email=email, type=kw.pop("type", "vacation"),
                                  start_date=start or D(3), end_date=end or start or D(3), status=status, **kw)
        self.db.add(r)
        self.db.commit()
        return r

    def _row(self, rid):
        self.db.expire_all()
        return self.db.get(models.TimeOffCalendarEvent, rid)

    def _run(self, g=None, now=NOW):
        g = g or FakeGraph()
        return tc.sync_once(self.db, now=now, graph=g), g

    # ── the switch ────────────────────────────────────────────────────────

    def test_off_by_default_nothing_is_written(self):
        self.db.query(models.NexusSetting).delete()
        self.db.commit()
        self.assertEqual(tc.setting(self.db, ENT), {"on": False})
        self._req("r1")
        out, g = self._run()
        self.assertEqual(g.calls, [])
        self.assertIsNone(self._row("r1"))
        self.assertEqual(out["created"], 0)

    def test_off_everywhere_never_asks_for_a_token(self):
        self.db.query(models.NexusSetting).delete()
        self.db.commit()
        self._req("r1")
        called = []
        real = shift_calendar._graph_call
        shift_calendar._graph_call = lambda *a, **k: called.append(a) or (500, {})
        try:
            out = tc.sync_once(self.db, now=NOW)   # graph=None: the real path
        finally:
            shift_calendar._graph_call = real
        self.assertEqual(called, [])
        self.assertEqual(out["disabled"], "")

    def test_only_the_company_that_turned_it_on(self):
        self._req("r-amy", AMY)
        self._req("r-zoe", ZOE)   # her company never turned it on
        out, g = self._run()
        self.assertEqual([c[1] for c in g.by("POST")], ["/users/m365-amy/events"])
        self.assertIsNone(self._row("r-zoe"))

    def test_the_default_for_every_company_and_a_company_that_says_no(self):
        self.db.query(models.NexusSetting).delete()
        self.db.commit()
        self._switch(True, "")            # every company
        self._switch(False, OTHER_ENT)    # ... but not this one
        self._req("r-amy", AMY)
        self._req("r-zoe", ZOE)
        out, g = self._run()
        self.assertEqual([c[1] for c in g.by("POST")], ["/users/m365-amy/events"])

    # ── the event ─────────────────────────────────────────────────────────

    def test_an_approved_request_is_one_all_day_out_of_office_event(self):
        self._req("r1", start=D(3), end=D(5))
        out, g = self._run()
        self.assertEqual(out["created"], 1)
        (method, path, body), = g.calls
        self.assertEqual((method, path), ("POST", "/users/m365-amy/events"))
        self.assertEqual(body["subject"], "Out of Office")
        self.assertEqual(body["showAs"], "oof")
        self.assertIs(body["isAllDay"], True)
        self.assertIs(body["isReminderOn"], False)
        self.assertEqual(body["start"], {"dateTime": f"{D(3)}T00:00:00", "timeZone": "America/Los_Angeles"})
        self.assertEqual(body["end"], {"dateTime": f"{D(6)}T00:00:00", "timeZone": "America/Los_Angeles"})   # exclusive
        self.assertEqual(body["categories"], ["Nexus Time Off"])
        row = self._row("r1")
        self.assertEqual((row.event_id, row.state, row.upn, row.end_date), ("evt-1", "ok", "m365-amy", D(5)))
        self.assertEqual(body["transactionId"], row.txn)

    def test_the_event_never_says_why(self):
        self._req("r-sick", AMY, type="sick", note="Flu, doctor's note attached", decide_note="Feel better")
        self._req("r-loss", BOB, type="Bereavement", note="My father passed", leave_kind="bereavement",
                  relationship="parent", loss_date=D(-2), confidential=1, protected=1, protected_why="Covered relative",
                  pay_with="vacation")
        self._req("r-vac", AMY, start=D(9), type="vacation", note="Tahoe")
        out, g = self._run()
        bodies = [c[2] for c in g.by("POST")]
        self.assertEqual(len(bodies), 3)
        strip = lambda b: {k: v for k, v in b.items() if k not in ("transactionId", "start", "end")}   # noqa: E731
        self.assertEqual(strip(bodies[0]), strip(bodies[1]))
        self.assertEqual(strip(bodies[0]), strip(bodies[2]))
        blob = json.dumps(bodies).lower()
        for word in ("sick", "flu", "bereavement", "father", "parent", "vacation", "tahoe", "feel better", "covered",
                     "doctor"):
            self.assertNotIn(word, blob)
        # ... and nothing of it is kept in the tracking table either.
        cols = {c.name for c in models.TimeOffCalendarEvent.__table__.columns}
        self.assertFalse(cols & {"type", "note", "relationship", "leave_kind", "loss_date", "decide_note"})

    def test_part_of_a_day_is_a_timed_event(self):
        self._req("r1", start=D(2), start_time="13:00", end_time="17:30")
        out, g = self._run()
        body = g.by("POST")[0][2]
        self.assertIs(body["isAllDay"], False)
        self.assertEqual(body["start"]["dateTime"], f"{D(2)}T13:00:00")
        self.assertEqual(body["end"]["dateTime"], f"{D(2)}T17:30:00")
        self.assertEqual(body["showAs"], "oof")

    def test_the_persons_own_time_zone(self):
        emp = self.db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email == BOB).one()
        emp.time_zone = "Asia/Kolkata"
        self.db.commit()
        self._req("r1", BOB)
        out, g = self._run()
        self.assertEqual(g.by("POST")[0][2]["start"]["timeZone"], "Asia/Kolkata")

    # ── what is not written ───────────────────────────────────────────────

    def test_only_approved_requests(self):
        self._req("r-pending", status="pending")
        self._req("r-hr", status="pending", approval_stage="hr", start=D(4))   # the manager said yes, HR has not
        self._req("r-no", status="rejected", start=D(5))
        self._req("r-gone", status="cancelled", start=D(6))
        out, g = self._run()
        self.assertEqual(g.calls, [])

    def test_a_request_long_over_is_left_alone_and_one_under_way_is_written(self):
        self._req("r-old", start=D(-20), end=D(-10))
        self._req("r-now", start=D(-1), end=D(2))
        out, g = self._run()
        self.assertEqual(len(g.by("POST")), 1)
        self.assertIsNotNone(self._row("r-now"))
        self.assertIsNone(self._row("r-old"))

    def test_no_microsoft_365_account_is_skipped(self):
        self._req("r1", NOMAIL)
        self._req("r2", "stranger@greensglobal.com")   # not in People
        out, g = self._run()
        self.assertEqual(g.calls, [])
        self.assertEqual(out["errors"], 0)

    # ── keeping it right ──────────────────────────────────────────────────

    def test_an_unchanged_request_is_never_sent_twice(self):
        self._req("r1")
        self._run()
        out, g = self._run()
        self.assertEqual(g.calls, [])

    def test_cancelling_takes_the_event_off(self):
        r = self._req("r1")
        self._run()
        r.status = "cancelled"
        self.db.commit()
        out, g = self._run()
        self.assertEqual(g.calls, [("DELETE", "/users/m365-amy/events/evt-1", None)])
        self.assertEqual(out["removed"], 1)
        self.assertIsNone(self._row("r1"))

    def test_an_event_already_deleted_in_outlook_is_fine(self):
        r = self._req("r1")
        self._run()
        r.status = "cancelled"
        self.db.commit()
        out, g = self._run(FakeGraph(delete_status=404))
        self.assertEqual(out["errors"], 0)
        self.assertIsNone(self._row("r1"))

    def test_a_leave_cut_short_moves_the_event(self):
        r = self._req("r1", start=D(-3), end=D(4))
        self._run()
        r.end_date = D(-1)   # manager-cancel on a leave already started
        self.db.commit()
        out, g = self._run()
        (method, path, body), = g.calls
        self.assertEqual((method, path), ("PATCH", "/users/m365-amy/events/evt-1"))
        self.assertEqual(body["end"]["dateTime"], f"{D(0)}T00:00:00")
        self.assertNotIn("transactionId", body)
        self.assertEqual(self._row("r1").end_date, D(-1))

    def test_cut_short_to_before_the_window_still_moves_it(self):
        r = self._req("r1", start=D(-9), end=D(4))
        self._run()
        r.end_date = D(-5)
        self.db.commit()
        out, g = self._run()
        self.assertEqual([c[0] for c in g.calls], ["PATCH"])   # moved, never deleted: the days were taken
        self.assertEqual(self._row("r1").end_date, D(-5))

    def test_turning_the_switch_off_takes_upcoming_events_off(self):
        self._req("r1")
        self._req("r2", BOB, start=D(8))
        self._run()
        self._switch(False)
        out, g = self._run()
        self.assertEqual(sorted(c[1] for c in g.by("DELETE")),
                         ["/users/m365-amy/events/evt-1", "/users/m365-bob/events/evt-2"])
        self.assertEqual(self.db.query(models.TimeOffCalendarEvent).count(), 0)
        # ... and on again puts them back as new events.
        self._switch(True)
        out, g = self._run()
        self.assertEqual(out["created"], 2)

    def test_a_person_who_deleted_the_event_themselves_is_left_alone(self):
        self._req("r1")
        self._run()
        out, g = self._run(FakeGraph(patch_status=404))   # nothing changed: Graph is not even asked
        self.assertEqual(g.calls, [])

    def test_changed_days_put_back_an_event_the_person_deleted(self):
        r = self._req("r1", start=D(3), end=D(4))
        self._run()
        first_txn = self._row("r1").txn
        r.end_date = D(5)
        self.db.commit()
        out, g = self._run(FakeGraph(patch_status=404))
        self.assertEqual([c[0] for c in g.calls], ["PATCH", "POST"])
        self.assertNotEqual(g.by("POST")[0][2]["transactionId"], first_txn)   # a new event, a new idempotency id
        self.assertEqual(self._row("r1").state, "ok")

    # ── when Microsoft says no ────────────────────────────────────────────

    def test_no_permission_waits_and_loses_nothing(self):
        self._req("r1")
        self._req("r2", BOB)
        out, g = self._run(FakeGraph(create_status=403))
        self.assertEqual(len(g.calls), 1)   # the tick stops at the first refusal
        self.assertIn("Calendars.ReadWrite", out["disabled"])
        self.assertEqual(out["errors"], 0)
        self.assertFalse(tc.status(self.db)["ready"])
        # Once consent is granted the same requests go out, once each.
        tc._disabled_until = 0.0
        out, g = self._run()
        self.assertEqual(out["created"], 2)
        self.assertEqual(len(g.by("POST")), 2)

    def test_a_create_that_was_not_recorded_is_retried_with_the_same_idempotency_id(self):
        self._req("r1")
        out, g1 = self._run(FakeGraph(create_status=503))   # busy: the tick stops, the row waits
        tc._disabled_until = 0.0
        out, g2 = self._run()
        self.assertEqual(g1.by("POST")[0][2]["transactionId"], g2.by("POST")[0][2]["transactionId"])

    def test_a_request_graph_refuses_is_tried_a_few_times_then_left(self):
        self._req("r1")
        self._req("r2", BOB)
        out, g = self._run(FakeGraph(create_status=500))
        self.assertEqual(out["errors"], 2)       # one bad request never stops the next
        row = self._row("r1")
        self.assertEqual((row.state, row.attempts), ("error", 1))
        out, g = self._run(FakeGraph(create_status=500))
        self.assertEqual(g.calls, [])            # too soon to try again
        later = NOW
        for _ in range(shift_calendar.MAX_ATTEMPTS + 2):
            later += timedelta(seconds=shift_calendar.ERROR_RETRY_SEC + 60)
            self._run(FakeGraph(create_status=500), now=later)
        self.assertEqual(self._row("r1").attempts, shift_calendar.MAX_ATTEMPTS)
        out, g = self._run(FakeGraph(create_status=500), now=later + timedelta(days=1))
        self.assertEqual(g.calls, [])            # left until the request changes
        r = self.db.get(models.TimeOffRequest, "r1")
        r.end_date = D(4)
        self.db.commit()
        out, g = self._run(now=later + timedelta(days=1))
        self.assertEqual(self._row("r1").state, "ok")

    def test_a_bad_mailbox_is_not_retried(self):
        self._req("r1")
        out, g = self._run(FakeGraph(create_status=404))
        row = self._row("r1")
        self.assertEqual((row.state, row.attempts), ("error", shift_calendar.MAX_ATTEMPTS))

    def test_the_automations_switch_stops_the_tick(self):
        import job_switch
        real = job_switch.off
        job_switch.off = lambda key: key == tc.JOB
        try:
            self.assertEqual(tc._tick(), {})
        finally:
            job_switch.off = real


if __name__ == "__main__":
    unittest.main()
