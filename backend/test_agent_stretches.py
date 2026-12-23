"""Desktop agent upgrade (Neil, 12/07/2026 - the Time Doctor gap review):
sites by hostname only, idle / unusual / offline stretches, the idle bell,
Monitoring Alerts flags, company ratings, Time on Tasks and the
Scorecard's work patterns. Hours are never changed by any of it.

Uses a throwaway sqlite file.

    python -m unittest test_agent_stretches
"""
import os
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from unittest import mock

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

import database  # noqa: E402
import models  # noqa: E402
import agent_stretches  # noqa: E402
import work_patterns  # noqa: E402
from routers import timeclock, tasks  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)

ADMIN = {"email": "admin@greensglobal.com", "level": 4}
PRIYA, MGR, BACKUP = "priya@greensglobal.com", "mgr@greensglobal.com", "backup@greensglobal.com"


def _iso(dt):
    return dt.strftime("%Y-%m-%dT%H:%M:%S+00:00")


class _Stretch:
    def __init__(self, **kw):
        self.__dict__.update({"closed": False, "detail": None, **kw})


class AgentStretchTests(unittest.TestCase):
    @classmethod
    def tearDownClass(cls):
        database.engine.dispose()
        os.remove(_tmp_db.name)

    def setUp(self):
        self.db = database.SessionLocal()
        for m in (models.TimePunch, models.AgentDevice, models.NexusEmployee, models.MonitoringPolicy,
                  models.AgentActivity, models.AgentStretch, models.NexusNotification, models.AppRating,
                  models.AppRatingCompany, models.TaskTimeEntry, models.Task, models.TaskProject,
                  models.NexusGroup, models.NexusGroupMember, models.NexusRole):
            self.db.query(m).delete()
        self.now = datetime.now(timezone.utc)
        self.db.add(models.NexusEmployee(id="e1", first_name="Priya", last_name="Shah", work_email=PRIYA,
                                         status="active", company="co1", manager_email=MGR,
                                         backup_manager_email=BACKUP))
        self.db.add(models.NexusEmployee(id="e2", first_name="Mia", last_name="Manager", work_email=MGR,
                                         status="active", company="co1"))
        # The manager holds the Employee Tracking grant; the backup does not.
        self.db.add(models.NexusGroup(id="g1", name="Analytics", allowed_modules="employee-tracking:viewer"))
        self.db.add(models.NexusGroupMember(group_id="g1", email=MGR))
        self.dev = models.AgentDevice(id="dev1", employee_email=PRIYA, revoked=0, last_seen_at=_iso(self.now))
        self.db.add(self.dev)
        self.db.commit()
        from auth import invalidate_role_cache
        import cache
        invalidate_role_cache()
        cache.module_grants.invalidate()

    def tearDown(self):
        self.db.close()

    def _clock_in(self, minutes_ago=180):
        at = self.now - timedelta(minutes=minutes_ago)
        self.db.add(models.TimePunch(id=f"in-{minutes_ago}", employee_email=PRIYA, kind="in", at=_iso(at),
                                     local_date=at.strftime("%Y-%m-%d"), tz_offset_min=0, created_at=_iso(at)))
        self.db.commit()

    def _post(self, **kw):
        body = timeclock.ActivityIn(**{"tz_offset_min": 0, **kw})
        return timeclock.agent_activity(body=body, dev=self.dev, db=self.db)

    # ── sites ────────────────────────────────────────────────────────────
    def test_only_a_bare_host_is_ever_kept(self):
        h = agent_stretches.clean_host
        self.assertEqual(h("https://www.YouTube.com/watch?v=abc"), "youtube.com")
        self.assertEqual(h("mail.google.com/mail/u/0/#inbox"), "mail.google.com")
        self.assertEqual(h("https://user:pw@intranet.example.com:8443/x"), "intranet.example.com")
        self.assertEqual(h("how to quit my job"), "")          # a search being typed
        self.assertEqual(h("chrome://settings"), "")
        self.assertEqual(h("localhost:5173/app"), "localhost")
        self.assertEqual(h(""), "")

    def test_activity_keeps_the_host_rates_it_by_company_and_tags_the_running_task(self):
        self._clock_in()
        self.db.add(models.AppRating(key="youtube.com", kind="domain", rating="unproductive"))
        self.db.add(models.AppRatingCompany(id="co1:youtube.com", company_id="co1", key="youtube.com",
                                            kind="domain", rating="productive"))
        self.db.add(models.TaskTimeEntry(id="t1", task_id="task-9", person_email=PRIYA,
                                         started_at=_iso(self.now), ended_at="", source="timer"))
        self.db.commit()
        out = self._post(segments=[{"app": "Google Chrome", "title": "Video", "domain": "https://www.youtube.com/watch?v=1",
                                    "seconds": 60}], active_pct=90)
        self.assertEqual(out["segments"], 1)
        row = self.db.query(models.AgentActivity).one()
        self.assertEqual((row.domain, row.category, row.task_id, row.app), ("youtube.com", "productive", "task-9", "Google Chrome"))

    def test_sites_off_keeps_the_app_but_never_the_host(self):
        self._clock_in()
        pol = timeclock._get_policy(self.db, "co1")
        pol.track_sites = 0
        self.db.commit()
        self._post(segments=[{"app": "Edge", "title": "x", "domain": "news.example.com", "seconds": 30}])
        self.assertEqual(self.db.query(models.AgentActivity).one().domain, "")

    def test_nothing_is_kept_off_the_clock(self):
        out = self._post(segments=[{"app": "Excel", "seconds": 60}],
                         stretches=[{"id": "s1", "kind": "idle", "started_at": _iso(self.now - timedelta(minutes=20)),
                                     "ended_at": _iso(self.now)}])
        self.assertEqual(out.get("skipped"), "not on a live shift")
        self.assertEqual(self.db.query(models.AgentStretch).count(), 0)

    # ── stretches and the bell ───────────────────────────────────────────
    def test_a_stretch_is_one_row_clipped_to_the_clock_in(self):
        self._clock_in(30)
        start = _iso(self.now - timedelta(minutes=50))        # before the clock-in
        self._post(stretches=[{"id": "s1", "kind": "idle", "started_at": start,
                               "ended_at": _iso(self.now - timedelta(minutes=10))}])
        self._post(stretches=[{"id": "s1", "kind": "idle", "started_at": start, "ended_at": _iso(self.now),
                               "closed": True}])
        row = self.db.query(models.AgentStretch).one()
        self.assertAlmostEqual(row.seconds, 30 * 60, delta=5)
        self.assertEqual(row.open, 0)
        self.assertEqual(row.id, "dev1:s1")

    def test_idle_past_the_alert_bells_the_manager_with_the_grant_once_and_never_the_backup(self):
        self._clock_in(300)
        # 30 + 20 = 50 minutes > 45, both on ONE day: the day is the stretch's
        # own, so a pair straddling midnight would be two days of 30 and 20
        # (CI ran this at 02:55 UTC once). Shortly after midnight, use the
        # last hour of yesterday instead.
        midnight = self.now.replace(hour=0, minute=0, second=0, microsecond=0)
        anchor = self.now if self.now - midnight >= timedelta(minutes=215) else midnight
        for i, (a, b) in enumerate(((200, 170), (160, 140)) if anchor is self.now else ((60, 30), (25, 5))):
            self._post(stretches=[{"id": f"s{i}", "kind": "idle", "closed": True,
                                   "started_at": _iso(anchor - timedelta(minutes=a)),
                                   "ended_at": _iso(anchor - timedelta(minutes=b))}])
        bells = self.db.query(models.NexusNotification).all()
        self.assertEqual([b.recipient for b in bells], [MGR])
        self.assertIn("50 minutes", bells[0].body)
        self.assertIn("Hours are unchanged", bells[0].body)
        # Hours untouched: still just the one clock-in punch.
        self.assertEqual(self.db.query(models.TimePunch).count(), 1)

    def test_alerts_carry_idle_and_unusual_flags(self):
        self._clock_in(240)
        self._post(stretches=[
            {"id": "i1", "kind": "idle", "started_at": _iso(self.now - timedelta(minutes=200)),
             "ended_at": _iso(self.now - timedelta(minutes=140)), "closed": True},
            {"id": "u1", "kind": "unusual", "started_at": _iso(self.now - timedelta(minutes=40)),
             "ended_at": _iso(self.now), "detail": {"regularity": 0.02, "secret": "x"}},
        ])
        flags = timeclock.monitoring_alerts(user=dict(ADMIN), db=self.db)["flags"]
        kinds = sorted(f["kind"] for f in flags)
        self.assertEqual(kinds, ["idle", "unusual"])
        u = self.db.query(models.AgentStretch).filter_by(kind="unusual").one()
        self.assertEqual(u.detail, {"regularity": 0.02})          # only known counts survive

    # ── No self-view of monitoring data, ever (Neil, 12/07/2026) ──────────
    def test_nobody_sees_their_own_monitoring_data(self):
        """Neil: "I do not want each person to see their own activity ... Remove
        and never let that happen." No route serves a person their own
        activity, sites, stretches or screenshots, and every monitoring read
        stays behind the Employee Tracking grant."""
        import main
        paths = [getattr(r, "path", "") for r in main.app.routes]
        for bad in ("my-activity", "my-screenshots", "my-monitoring", "me/activity"):
            self.assertFalse([p for p in paths if bad in p], bad)
        gated = {"/timeclock/insights", "/timeclock/screenshots", "/timeclock/team-screenshots",
                 "/timeclock/monitoring/alerts", "/timeclock/ratings"}
        for r in main.app.routes:
            if getattr(r, "path", "") in gated and "GET" in getattr(r, "methods", set()):
                calls = repr([d.call for d in r.dependant.dependencies])
                self.assertIn("require_tracking", calls, r.path)

    def test_unrated_list_leads_with_the_most_time(self):
        self._clock_in()
        self._post(segments=[{"app": "Figma", "seconds": 600}, {"app": "Slack", "seconds": 60}])
        out = timeclock.insights(email=PRIYA, user=dict(ADMIN), db=self.db)
        self.assertEqual([u["label"] for u in out["unrated"]], ["Figma", "Slack"])

    def test_a_company_rating_wins_and_can_be_cleared(self):
        timeclock.set_rating(body=timeclock.RatingIn(key="Figma", rating="productive", company_id="co1"),
                             user=dict(ADMIN), db=self.db)
        rows = {r["key"]: r for r in timeclock.list_ratings(company_id="co1", user=dict(ADMIN), db=self.db)}
        self.assertTrue(rows["figma"]["own"])
        timeclock.clear_company_rating(company_id="co1", key="figma", user=dict(ADMIN), db=self.db)
        self.assertEqual(self.db.query(models.AppRatingCompany).count(), 0)

    # ── Time on Tasks ────────────────────────────────────────────────────
    def test_time_on_tasks_totals_by_project_billed_to_and_no_task(self):
        self._clock_in(240)
        out_at = self.now - timedelta(minutes=0)
        self.db.add(models.TimePunch(id="out", employee_email=PRIYA, kind="out", at=_iso(out_at),
                                     local_date=(self.now - timedelta(minutes=240)).strftime("%Y-%m-%d"),
                                     tz_offset_min=0, created_at=_iso(out_at)))
        self.db.add(models.TaskProject(id="p1", name="Fairfield build", owner_email=MGR, access_level="org",
                                       billed_to="Greens Fairfield LLC"))
        self.db.add(models.Task(id="task-1", title="Plans", project_id="p1"))
        day = self.now.strftime("%Y-%m-%d")
        self.db.add(models.TaskTimeEntry(id="te1", task_id="task-1", person_email=PRIYA, started_at=f"{day}T12:00:00+00:00",
                                         ended_at=_iso(self.now), minutes=90, billable=True, source="manual"))
        self.db.commit()
        first = (self.now - timedelta(minutes=240)).strftime("%Y-%m-%d")
        rep = tasks.time_on_tasks(start=min(first, day), end=day, user={"email": PRIYA, "level": 1}, db=self.db)
        self.assertEqual(rep["byProject"][0]["billedTo"], "Greens Fairfield LLC")
        self.assertEqual(rep["byProject"][0]["billableMinutes"], 90)
        me = rep["byPerson"][0]
        self.assertEqual(me["taskMinutes"], 90)
        self.assertGreater(me["clockMinutes"], 200)
        self.assertEqual(me["noTaskMinutes"], me["clockMinutes"] - 90)

    def test_time_on_tasks_counts_the_persons_own_days(self):
        # 5:00 PM Pacific on Sunday 12/06 is already Monday in UTC. A typed
        # entry names its day and stays on it.
        self.db.query(models.TaskTimeEntry).delete()
        for eid, at, source in (("sun", "2026-12-07T01:00:00+00:00", "timer"),
                                ("next", "2026-12-08T03:00:00+00:00", "timer"),
                                ("typed", "2026-12-07T12:00:00+00:00", "manual")):
            self.db.add(models.TaskTimeEntry(id=eid, task_id="x", person_email=PRIYA, started_at=at, ended_at=at,
                                             minutes={"sun": 60, "next": 30, "typed": 5}[eid], source=source))
        self.db.commit()

        def total(a, b):
            return tasks.time_on_tasks(start=a, end=b, user={"email": PRIYA, "level": 1}, db=self.db)["totalMinutes"]
        with mock.patch("item_due.zones_for", lambda db, emails: {e: "America/Los_Angeles" for e in emails}):
            self.assertEqual(total("2026-11-30", "2026-12-06"), 60)
            self.assertEqual(total("2026-12-07", "2026-12-13"), 35)

    # ── work patterns ────────────────────────────────────────────────────
    def test_meeting_rule_and_pattern_words(self):
        self.assertTrue(work_patterns.is_meeting("Microsoft Teams", "Weekly meeting | Microsoft Teams", ""))
        self.assertTrue(work_patterns.is_meeting("Google Chrome", "abc-defg-hij", "meet.google.com"))
        self.assertFalse(work_patterns.is_meeting("Microsoft Teams", "Chat | Microsoft Teams", ""))
        self.assertEqual(work_patterns.words({"afterHoursMin": 150, "offlineMin": 40}),
                         "2.5h after hours - 40m offline")


if __name__ == "__main__":
    unittest.main()
