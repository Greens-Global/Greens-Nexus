"""What is waiting on me (Oct 18 2026) - routers/action_counts.py.

The counts follow the screens' own rules: a manager's time off to decide, a
teammate's swap waiting on me, my checklist steps, KB sign-offs, a ticket
waiting on me - and a plain employee gets no approver counts.

    python -m pytest -q test_action_counts.py
"""
import os
import tempfile
import unittest
from datetime import date, timedelta

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

from fastapi.testclient import TestClient  # noqa: E402

import auth  # noqa: E402
import database  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402

EMP, MGR, MATE = "erin.ac@greensglobal.com", "max.ac@greensglobal.com", "mia.ac@greensglobal.com"
SOON = (date.today() + timedelta(days=3)).isoformat()


class ActionCountsCase(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        assert os.path.abspath(database.engine.url.database or "") == os.path.abspath(_tmp_db.name)
        models.Base.metadata.create_all(bind=database.engine)
        cls.client = TestClient(main.app)

    @classmethod
    def tearDownClass(cls):
        database.engine.dispose()
        try:
            os.remove(_tmp_db.name)
        except (FileNotFoundError, PermissionError):
            pass

    def setUp(self):
        self._skip, auth.SKIP_AUTH = auth.SKIP_AUTH, True
        self._prev = os.environ.get("NEXUS_DEV_EMAIL")
        self.db = database.SessionLocal()
        for m in (models.NexusEmployee, models.NexusRole, models.TimeOffRequest, models.ShiftRequest,
                  models.HrChecklist, models.HrChecklistItem, models.KbDocument, models.KbAcknowledgement,
                  models.TaskTicket):
            self.db.query(m).delete()
        for em, first, mgr in ((EMP, "Erin", MGR), (MGR, "Max", ""), (MATE, "Mia", MGR)):
            self.db.add(models.NexusEmployee(id=f"id-{first}", work_email=em, first_name=first, last_name="Test",
                                             manager_email=mgr, status="active"))
        self.db.add(models.NexusRole(email=MGR, role="manager", assigned_by="test"))
        self.db.commit()
        auth._role_cache.clear()

    def tearDown(self):
        if self._prev is None:
            os.environ.pop("NEXUS_DEV_EMAIL", None)
        else:
            os.environ["NEXUS_DEV_EMAIL"] = self._prev
        auth._role_cache.clear()
        auth.SKIP_AUTH = self._skip
        self.db.close()

    def _counts(self, who, fresh=True):
        os.environ["NEXUS_DEV_EMAIL"] = who
        auth._role_cache.clear()
        res = self.client.get("/me/action-counts" + ("?fresh=1" if fresh else ""))
        self.assertEqual(res.status_code, 200, res.text)
        return res.json()["counts"]

    def test_an_exempt_persons_stale_sent_back_sheet_is_not_a_count(self):
        # A review row of the person's OWN sheet left in "with_employee" from
        # before they became time-tracking exempt counted as a "1" on a Time
        # Sheet tab that lists nothing (Neil, Oct 21 2026).
        for m in (models.TimesheetReview, models.NexusGroupMember, models.NexusGroup):
            self.db.query(m).delete()
        self.db.add(models.TimesheetReview(id="r1", employee_email=MGR, period_start="2026-09-20", period_end="2026-10-03",
                                           status="with_employee", manager_email=""))
        self.db.commit()
        self.assertEqual(self._counts(MGR).get("myhr", {}).get("timesheet", 0), 1)   # tracked: it is theirs to fix
        self.db.add(models.NexusGroup(id="g-exec", name="Executives", time_tracking_exempt=1))
        self.db.add(models.NexusGroupMember(group_id="g-exec", email=MGR))
        self.db.commit()
        self.assertEqual(self._counts(MGR).get("myhr", {}).get("timesheet", 0), 0)   # exempt: no sheet, no count
        for m in (models.TimesheetReview, models.NexusGroupMember, models.NexusGroup):
            self.db.query(m).delete()
        self.db.commit()

    def test_a_time_sheet_to_review_counts_on_people_time_not_workday(self):
        # Oct 22: reviewing lives only in People > Time, so its count does too.
        self.db.query(models.TimesheetReview).delete()
        self.db.add(models.TimesheetReview(id="r2", employee_email=EMP, period_start="2026-09-20", period_end="2026-10-03",
                                           status="with_manager", manager_email=MGR))
        self.db.commit()
        mgr = self._counts(MGR)
        self.assertEqual(mgr.get("hr", {}).get("hr-time", 0), 1)
        self.assertEqual(mgr.get("myhr", {}).get("timesheet", 0), 0)
        self.db.query(models.TimesheetReview).delete()
        self.db.commit()

    def test_counts_are_cached_until_asked_fresh(self):
        """30 s per caller (11/05/2026); fresh=1 - what the app sends after its
        own writes - recounts at once."""
        from routers import action_counts as ac
        calls = []
        real = ac._action_counts
        ac._action_counts = lambda db, user: calls.append(1) or real(db, user)
        try:
            self._counts(EMP)
            self._counts(EMP, fresh=False)
            self.assertEqual(len(calls), 1)
            self._counts(EMP)
            self.assertEqual(len(calls), 2)
        finally:
            ac._action_counts = real

    def test_nothing_waiting_is_an_empty_map(self):
        self.assertEqual(self._counts(EMP), {})

    def test_time_off_waits_on_the_manager_not_the_employee(self):
        self.db.add(models.TimeOffRequest(id="t1", employee_email=EMP, type="vacation", start_date=SOON,
                                          end_date=SOON, status="pending", created_at="2026-10-18T00:00:00"))
        self.db.commit()
        mgr = self._counts(MGR)
        self.assertEqual(mgr["approvals"]["inbox"], 1)
        self.assertEqual(mgr["hr"]["hr-time"], 1)
        # Team > Requests moved into Approvals (11/04/2026): Team never counts it.
        self.assertNotIn("requests", mgr.get("shifts", {}))
        # The requester has nothing to do; nor does a teammate.
        self.assertNotIn("approvals", self._counts(EMP))
        self.assertNotIn("approvals", self._counts(MATE))

    def test_what_waits_on_an_employee(self):
        # A teammate's swap waiting for my yes (a past one no longer counts).
        self.db.add(models.ShiftRequest(id="s1", kind="swap", requester_email=MATE, target_email=EMP,
                                        status="pending_peer", shift_date=SOON))
        self.db.add(models.ShiftRequest(id="s2", kind="swap", requester_email=MATE, target_email=EMP,
                                        status="pending_peer", shift_date="2020-01-01"))
        # My checklist step, on an open checklist.
        self.db.add(models.HrChecklist(id="c1", employee_id="id-Mia", status="open"))
        self.db.add(models.HrChecklistItem(id="ci1", checklist_id="c1", owner_email=EMP, status="open"))
        # ...and one not due for weeks: on the card, not waiting on me yet.
        self.db.add(models.HrChecklistItem(id="ci2", checklist_id="c1", owner_email=EMP, status="open",
                                           due_date=(date.today() + timedelta(days=21)).isoformat()))
        # A KB document to sign off, and one I already signed.
        self.db.add(models.KbDocument(id="k1", title="Safety", status="approved", require_ack=True, version="1.0"))
        self.db.add(models.KbDocument(id="k2", title="Handbook", status="approved", require_ack=True, version="1.0"))
        self.db.add(models.KbAcknowledgement(id="a1", doc_id="k2", user_email=EMP, version="1.0"))
        # The desk asked me something on my ticket.
        self.db.add(models.TaskTicket(id="tk1", requester_email=EMP, status="waiting_user", subject="Laptop"))
        self.db.commit()
        c = self._counts(EMP)
        self.assertEqual(c["myhr"], {"timeoff": 1, "overview": 1})
        self.assertEqual(c["support"], {"kb": 1, "open": 1})
        # The teammate who asked has nothing waiting from it.
        self.assertNotIn("myhr", self._counts(MATE))

    def test_a_schedule_a_weather_call_and_an_announcement_are_yours_to_do(self):
        """12/05/2026: each had a count of its own and was in no list. They are
        Approvals sources now, so the Workday dot, Dashboard > Approvals and My
        Work count the same rows - and the Dashboard never counts one twice."""
        import json
        import approvals_inbox
        for m in (models.ShiftPublish, models.ShiftPublishConfirm, models.WeatherDecision, models.Announcement,
                  models.AnnouncementRead, models.ShiftRequest, models.HrChecklistItem, models.HrChecklist,
                  models.KbDocument, models.KbAcknowledgement, models.TaskTicket):
            self.db.query(m).execution_options(include_confidential=True, include_deleted=True).delete()
        self.db.add(models.ShiftPublish(id="pub1", by=MGR, at="2026-12-01T16:00:00+00:00", start_date=SOON, end_date=SOON, changes=2))
        self.db.add(models.ShiftPublishConfirm(id="pc1", publish_id="pub1", employee_email=EMP, confirmed_at=""))
        self.db.add(models.WeatherDecision(id="w1", group_id="", work_date=SOON, kind="cancel", status="active",
                                           reason="Heavy rain", decided_at="2026-12-01T17:00:00+00:00",
                                           people_json=json.dumps([{"email": EMP, "selected": True, "outcome": "cancel"}])))
        self.db.add(models.Announcement(id="an1", title="New Gate Hours", body="<p>Gates close at 9.</p>", author_email=MGR,
                                        audience="company", requires_ack=True, created_at="2026-12-01T18:00:00+00:00"))
        self.db.add(models.Announcement(id="an2", title="Potluck Friday", body="<p>Bring a dish.</p>", author_email=MGR,
                                        audience="company", requires_ack=False, created_at="2026-12-01T18:00:00+00:00"))
        self.db.commit()
        c = self._counts(EMP)
        self.assertEqual(c["myhr"], {"overview": 2})                         # the schedule and the weather call
        self.assertEqual(c["approvals"], {"inbox": 3})
        self.assertEqual(c["dashboard"], {"approvals": 3})                   # the announcement once, not twice
        user = {"email": EMP, "role": "employee", "level": 1}
        rows = {r["kind"]: r for r in approvals_inbox.yours_to_do(self.db, user)["rows"]}
        self.assertEqual(set(rows), {"schedule_confirm", "weather_ack", "announcement_ack"})
        self.assertEqual([a["key"] for a in rows["schedule_confirm"]["actions"]], ["confirm", "open"])
        self.assertEqual([a["key"] for a in rows["weather_ack"]["actions"]], ["acknowledge", "open"])
        self.assertEqual(rows["announcement_ack"]["title"], "New Gate Hours")
        self.assertEqual(rows["announcement_ack"]["detail"], "Gates close at 9.")
        self.assertTrue(all(r["scope"] == "act" for r in rows.values()))
        # The Daily Briefing reads the same registry, under each row's own part of the email.
        import daily_briefing
        todo = daily_briefing._yours_to_do_rows(self.db, EMP)
        self.assertEqual(sorted(r["module"] for r in todo), ["announcements", "shifts", "shifts"])
        self.assertEqual(sorted(r["title"] for r in todo), sorted(r["title"] for r in rows.values()))
        self.assertTrue(next(r for r in todo if r["module"] == "announcements")["url"].endswith("/dashboard"))
        red = [r["title"] for r in daily_briefing._red_rows(self.db, EMP, {})]
        self.assertTrue(all(r["title"] in red for r in todo))
        # Done by the module's own route, each leaves every list at once.
        self.assertEqual(self.client.post("/timeclock/schedule/confirm/pub1").status_code, 200)
        self.assertEqual(self.client.post("/weather-call/w1/ack").status_code, 200)
        self.assertEqual(self.client.post("/announcements/an1/ack", json={}).status_code, 200)
        self.assertEqual(self._counts(EMP), {})
        self.assertEqual(approvals_inbox.yours_to_do(self.db, user)["rows"], [])
        self.assertEqual(daily_briefing._yours_to_do_rows(self.db, EMP), [])
        for m in (models.ShiftPublish, models.ShiftPublishConfirm, models.WeatherDecision, models.Announcement, models.AnnouncementRead):
            self.db.query(m).delete()
        self.db.commit()

    def test_an_interview_today_is_the_interviewers_to_do(self):
        """12/05/2026: in neither list before. Today's, tomorrow's and one that
        was never ended; one next week is on the calendar, not waiting yet."""
        from datetime import datetime, timezone
        import approvals_inbox
        for m in (models.HrInterview, models.HrCandidate):
            self.db.query(m).delete()
        now = datetime.now(timezone.utc)
        self.db.add(models.HrCandidate(id="cand1", first_name="Priya", last_name="Shah"))
        for iid, at, status, who in (("iv-today", now, "scheduled", [EMP]),
                                     ("iv-late", now - timedelta(days=3), "live", [EMP, MATE]),
                                     ("iv-far", now + timedelta(days=8), "scheduled", [EMP]),
                                     ("iv-done", now - timedelta(days=1), "completed", [EMP]),
                                     ("iv-mates", now, "scheduled", [MATE])):
            self.db.add(models.HrInterview(id=iid, candidate_id="cand1", status=status, at=at.isoformat(),
                                           organizer_email=MGR, interviewer_emails=who, template_name="Site Manager",
                                           created_at=(now - timedelta(days=4)).isoformat()))
        self.db.add(models.HrInterview(id="iv-own", candidate_id="cand1", status="scheduled", at=now.isoformat(),
                                       organizer_email=MGR, interviewer_emails=[], created_at=now.isoformat()))
        self.db.commit()

        def mine(who):
            got = approvals_inbox.yours_to_do(self.db, {"email": who, "role": "employee", "level": 1})["rows"]
            return sorted(r["id"] for r in got if r["kind"] == "interview")
        self.assertEqual(mine(EMP), ["iv-late", "iv-today"])
        self.assertEqual(mine(MATE), ["iv-late", "iv-mates"])
        self.assertEqual(mine(MGR), ["iv-own"])                 # nobody named: the organizer gives it
        row = next(r for r in approvals_inbox.yours_to_do(self.db, {"email": EMP, "level": 1})["rows"] if r["id"] == "iv-today")
        self.assertTrue(row["title"].startswith("Interview Priya Shah - "))
        self.assertRegex(row["title"], r"\d\d/\d\d/\d{4}$")
        self.assertEqual(row["link"]["view"], "hr")
        self.assertEqual(self._counts(EMP)["approvals"], {"inbox": 2})
        for m in (models.HrInterview, models.HrCandidate):
            self.db.query(m).delete()
        self.db.commit()


if __name__ == "__main__":
    unittest.main()
