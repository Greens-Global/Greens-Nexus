"""The construction review of 12/27/2026, scope A - one test a fix.

Run with: python -m pytest test_construction_review_a.py
"""
import os
import tempfile
import threading
import time
from datetime import date, datetime, timedelta, timezone
from unittest import mock

_fd, _DB = tempfile.mkstemp(suffix=".db")
os.close(_fd)
os.environ["DATABASE_URL"] = f"sqlite:///{_DB}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

from sqlalchemy import event

import bell_reconcile
import construction_company
import construction_labor
import construction_notify
import construction_tasks
import construction_worker as W
import database
import models
from construction_jobs_testkit import A, ADMIN, B, CREW, CREW2, MGR_A, MGR_A2, MGR_B, OUTSIDER, JobsBase, iso

GUEST = "guest@sub.example.com"
P = "/construction/projects"


class Base(JobsBase):
    tmp_db = _DB

    def setUp(self):
        super().setUp()
        # The kit does not know these tables.
        self.db.query(models.VendorCompliance).delete()
        self.db.commit()

    def add(self, *rows):
        self.db.add_all(rows)
        self.db.commit()

    def patch_job(self, body, who=MGR_A, pid="pa"):
        self.as_(who)
        return self.client.patch(f"{P}/{pid}", json=body)

    def statements(self, url):
        n = []

        def seen(*_a):
            n.append(1)
        self.client.get(url)
        event.listen(database.engine, "before_cursor_execute", seen)
        try:
            r = self.client.get(url)
        finally:
            event.remove(database.engine, "before_cursor_execute", seen)
        self.assertEqual(r.status_code, 200, r.text)
        return r, len(n)

    def punch(self, i, em, kind, at, day, **kw):
        return models.TimePunch(id=i, employee_email=em, kind=kind, at=at, local_date=day, voided=0, tz_offset_min=480,
                                jobsite=kw.get("jobsite", "project-pa" if kind == "in" else ""), category="", cost_code="")

    def bells(self, kind, open_only=True):
        self.db.expire_all()
        N = models.NexusNotification
        q = self.db.query(N).filter(N.type == f"construction_{kind}")
        return [b for b in q.all() if not (open_only and b.actioned)]


class LeavingTheJob(Base):
    """1 - off the job is off its task project."""

    def project(self):
        self.db.expire_all()
        job = self.db.get(models.ConstructionProject, "pa")
        return self.db.get(models.TaskProject, job.task_project_id)

    def test_someone_taken_off_the_job_leaves_its_task_project(self):
        self.add(models.NexusEmployee(id="g", first_name="G", last_name="S", work_email=GUEST, status="active",
                                      deleted_at="", company=A, identity_type="guest"))
        self.assertEqual(self.patch_job({"worker_emails": [CREW, GUEST]}).status_code, 200)
        self.client.post(f"{P}/pa/task-project", json={})
        tp = self.project()
        self.assertIn(GUEST, tp.member_emails)
        tp.member_emails = tp.member_emails + [OUTSIDER]      # added on Tasks, never on the job
        self.db.commit()
        self.assertEqual(self.patch_job({"worker_emails": [CREW]}).status_code, 200)
        tp = self.project()
        self.assertNotIn(GUEST, tp.member_emails)
        self.assertNotIn(GUEST, tp.member_roles)
        self.assertIn(OUTSIDER, tp.member_emails)
        self.assertIn(CREW, tp.member_emails)

    def test_a_manager_made_crew_stays_and_an_owner_hands_over(self):
        self.as_(MGR_A)
        self.client.post(f"{P}/pa/task-project", json={})
        self.assertEqual(self.project().owner_email, MGR_A)
        self.assertEqual(self.patch_job({"manager_emails": [MGR_A2], "worker_emails": [CREW]}, who=ADMIN).status_code, 200)
        tp = self.project()
        self.assertEqual(tp.owner_email, MGR_A2)
        self.assertEqual(tp.member_roles.get(MGR_A2), "owner")
        self.assertNotIn(MGR_A, tp.member_emails)

    def test_the_superintendent_is_somebody_on_the_job(self):
        self.assertEqual(self.patch_job({"superintendent_email": OUTSIDER}).status_code, 422)
        self.assertEqual(self.patch_job({"superintendent_email": CREW2}).json()["superintendentEmail"], CREW2)
        r = self.patch_job({"worker_emails": [CREW]})
        self.assertIsNone(r.json()["superintendentEmail"])
        # an older job whose superintendent was never on either list keeps them
        self.db.query(models.ConstructionProject).filter_by(id="pa").update({"superintendent_email": OUTSIDER})
        self.db.commit()
        self.assertEqual(self.patch_job({"worker_emails": [CREW, CREW2]}).json()["superintendentEmail"], OUTSIDER)
        self.assertEqual(self.patch_job({"superintendent_email": "", "worker_emails": [CREW]}).json()["superintendentEmail"], None)
        # an edit that touches nobody says nothing about the superintendent
        self.patch_job({"worker_emails": [CREW, CREW2]})
        act = self.db.query(models.ConstructionActivity).filter_by(type="edited").order_by(models.ConstructionActivity.at).all()
        self.assertEqual(act[-1].detail, "changed Crew")


class Sweep(Base):
    """2, 3 and 12 - the Egnyte record copy."""

    def setUp(self):
        super().setUp()
        self.env = mock.patch.dict(os.environ, {"EGNYTE_DOMAIN": "x", "EGNYTE_TOKEN": "y"})
        self.env.start()
        self.addCleanup(self.env.stop)

    def photos(self, n):
        self.add(*[models.ConstructionMedia(id=f"m{i}", project_id="pa", kind="photo", egnyte_status="pending",
                                            deleted_at="", daily_log_id="", url="u", uploaded_at=str(i)) for i in range(n)])

    def states(self):
        self.db.expire_all()
        return [m.egnyte_status for m in self.db.query(models.ConstructionMedia).order_by(models.ConstructionMedia.id)]

    def fail_with(self, status):
        from services.egnyte import EgnyteError

        def boom(_db, _m):
            raise EgnyteError("no", status)
        return mock.patch.object(W, "_file_one", boom)

    def test_a_dead_token_stops_the_tick_and_costs_no_file_a_try(self):
        self.photos(3)
        for status in (401, 429):
            with self.fail_with(status):
                for _ in range(6):
                    self.assertEqual(W.sweep_once()["failed"], 1)     # one asked, the rest left alone
            self.assertEqual(self.states(), ["pending"] * 3)
        with mock.patch.object(W, "_file_one", lambda _db, m: setattr(m, "egnyte_status", "uploaded")):
            self.assertEqual(W.sweep_once()["filed"], 3)

    def test_a_file_set_aside_is_tried_again_the_next_day(self):
        self.photos(1)
        with self.fail_with(502):
            for _ in range(4):
                W.sweep_once()
            self.assertEqual(self.states(), ["failed"])
            self.assertEqual(W.sweep_once()["retried"], 0)            # not the same day
            job = self.db.query(models.ConstructionAIJob).one()
            job.finished_at = (datetime.now(timezone.utc) - timedelta(hours=25)).isoformat()
            self.db.commit()
            self.assertEqual(W.sweep_once()["retried"], 1)
            self.assertEqual(self.states(), ["failed"])               # one try, then tomorrow
        self.db.expire_all()
        job = self.db.query(models.ConstructionAIJob).one()
        job.finished_at = (datetime.now(timezone.utc) - timedelta(hours=25)).isoformat()
        self.db.commit()
        with mock.patch.object(W, "_file_one", lambda _db, m: setattr(m, "egnyte_status", "uploaded")):
            W.sweep_once()
        self.assertEqual(self.states(), ["uploaded"])

    def _two_workers(self, run, work_name, work):
        """Two workers, the lock as Postgres holds it: until the transaction ends."""
        held = {"by": None}

        def try_lock(db):
            if held["by"] not in (None, db):
                return False
            if held["by"] is None:
                held["by"] = db
                for ev in ("after_commit", "after_rollback"):
                    event.listen(db, ev, lambda s: held.update(by=None) if held["by"] is s else None)
            return True
        with mock.patch.object(W, "_try_sweep_lock", try_lock), mock.patch.object(W, work_name, work):
            a, b = threading.Thread(target=run), threading.Thread(target=run)
            a.start()
            time.sleep(0.45)
            b.start()
            a.join()
            b.join()

    def test_two_workers_never_file_the_same_photo(self):
        self.photos(5)
        self.db.close()
        seen = []

        def file(_db, m):
            seen.append(m.id)
            time.sleep(0.3)
            m.egnyte_status = "uploaded"
        self._two_workers(W.sweep_once, "_file_one", file)
        self.assertEqual(sorted(seen), sorted(set(seen)))

    def test_two_workers_never_run_the_same_job(self):
        self.add(*[models.ConstructionAIJob(id=f"j{i}", project_id="pa", kind="derive_rendition", subject_id=f"m{i}",
                                            status="queued", attempts=0, max_attempts=4, priority=i, depends_on=[],
                                            queued_at=str(i)) for i in range(5)])
        self.db.close()
        seen = []

        def run(_db, job):
            seen.append(job.id)
            time.sleep(0.3)
        with mock.patch.object(W, "_supabase_ready", lambda: True):
            self._two_workers(W.run_ai_jobs_once, "_run_ai_job", run)
        self.assertEqual(sorted(seen), [f"j{i}" for i in range(5)])

    def test_the_file_is_named_and_filed_on_the_jobsites_clock(self):
        # 5:30 PM on 12/10 in California is 1:30 AM on 12/11 UTC.
        m = models.ConstructionMedia(id="abcdef12", project_id="pa", kind="photo", daily_log_id="", uploaded_by=CREW,
                                     taken_at="2026-12-11T01:30:00.000Z", uploaded_at="", mime_type="image/jpeg")
        self.assertEqual(W._media_day(self.db, m), "2026-12-10")
        name = W.storage.media_filename(uploaded_by=CREW, taken_at=m.taken_at, uploaded_at="", kind="photo",
                                        mime_type="image/jpeg", media_id=m.id, zone=W._zone(self.db, "pa"))
        self.assertIn("-1730-", name)
        m.taken_at = "2026-12-10"                                     # a drawing's revision day stays that day
        self.assertEqual(W._media_day(self.db, m), "2026-12-10")
        self.assertIn("-0000-", W.storage.media_filename(uploaded_by=CREW, taken_at=m.taken_at, uploaded_at="", kind="photo",
                                                         mime_type="image/jpeg", media_id=m.id, zone=W._zone(self.db, "pa")))


class WeeklyCut(Base):
    """4 - Friday from 5:00 PM on site, and never an empty week."""
    FRI_5PM = datetime(2026, 12, 19, 1, 5, tzinfo=timezone.utc)       # Friday 12/18, 5:05 PM in California

    def cut(self, now):
        return W.cut_due_drafts(now=now)["cut"]

    def test_it_waits_for_five_and_a_missed_hour_is_made_up(self):
        self.add(self.punch("w1", CREW, "in", "2026-12-15T15:00:00+00:00", "2026-12-15"))
        self.assertEqual(self.cut(datetime(2026, 12, 18, 8, 5, tzinfo=timezone.utc)), 0)     # midnight
        self.assertEqual(self.cut(datetime(2026, 12, 19, 0, 30, tzinfo=timezone.utc)), 0)    # 4:30 PM
        self.assertEqual(self.cut(self.FRI_5PM + timedelta(hours=4)), 1)                     # the server was down at 5
        self.assertEqual(self.cut(self.FRI_5PM + timedelta(hours=5)), 0)                     # once a week
        self.assertEqual(self.cut(self.FRI_5PM + timedelta(hours=8)), 0)                     # Saturday on site

    def test_a_week_with_nothing_in_it_is_not_cut_and_rings_nobody(self):
        out_of_week, draft_only = "2026-12-13", "2026-12-16"
        self.add(self.punch("w0", CREW, "in", "2026-12-13T15:00:00+00:00", out_of_week),
                 models.ConstructionDailyLog(id="d1", project_id="pa", log_date=draft_only, author_email=CREW,
                                             status="draft", deleted_at=""))
        r = W.cut_due_drafts(now=self.FRI_5PM)
        self.assertEqual((r["cut"], r["empty"]), (0, 2))
        self.assertEqual(self.db.query(models.ConstructionWeeklyReport).count(), 0)
        self.assertEqual(self.bells("report_draft"), [])

    def test_each_kind_of_work_makes_it_a_week(self):
        at = "2026-12-16T18:00:00+00:00"
        self.as_(MGR_A)
        punch_id = self.client.post(f"{P}/pa/punch", json={"title": "Paint"}).json()["id"]
        self.db.query(models.Task).filter(models.Task.id == punch_id).update({"modified_at": "2026-11-01T00:00:00+00:00"})
        self.db.commit()
        job = self.db.get(models.ConstructionProject, "pa")
        self.assertFalse(W.week_has_anything(self.db, job, "2026-12-14"))
        rows = [
            models.ConstructionDailyLog(id="k1", project_id="pa", log_date="2026-12-16", author_email=CREW, status="submitted", deleted_at=""),
            models.ConstructionMedia(id="k2", project_id="pa", kind="photo", daily_log_id="", uploaded_at=at, taken_at="", deleted_at=""),
            self.punch("k3", CREW, "in", at, "2026-12-16"),
            models.ConstructionChangeOrder(id="k4", project_id="pa", modified_at=at, deleted_at=""),
            models.ConstructionRfi(id="k5", project_id="pa", modified_at=at, deleted_at=""),
            models.ConstructionSubmittal(id="k6", project_id="pa", modified_at=at, deleted_at=""),
        ]
        for row in rows:
            self.add(row)
            self.assertTrue(W.week_has_anything(self.db, job, "2026-12-14"), type(row).__name__)
            self.assertFalse(W.week_has_anything(self.db, job, "2026-12-07"), type(row).__name__)
            self.db.delete(row)
            self.db.commit()
        self.db.query(models.Task).filter(models.Task.id == punch_id).update({"modified_at": at})
        self.db.commit()
        self.assertTrue(W.week_has_anything(self.db, job, "2026-12-14"))

    def test_the_old_draft_bells_are_settled_once_and_the_reports_stay(self):
        self.add(models.ConstructionWeeklyReport(id="r1", project_id="pa", week_start="2026-12-07", version=1,
                                                 status="draft", deleted_at=""))
        job, rep = self.db.get(models.ConstructionProject, "pa"), self.db.get(models.ConstructionWeeklyReport, "r1")
        construction_notify.draft_cut(self.db, job, rep)
        self.db.commit()
        self.assertEqual(W.settle_old_draft_bells_once(self.db), 1)
        self.assertEqual(self.bells("report_draft"), [])
        self.assertIn(MGR_A, self.bells("report_draft", open_only=False)[0].closed_by)
        self.assertEqual(self.fresh(models.ConstructionWeeklyReport, "r1").status, "draft")
        construction_notify.draft_cut(self.db, self.db.get(models.ConstructionProject, "pa"), rep)
        self.db.commit()
        self.assertIsNone(W.settle_old_draft_bells_once(self.db))
        self.assertEqual(len(self.bells("report_draft")), 1)          # a new one is live


class Hours(Base):
    """5 - one read, and a night shift is hours."""

    def test_a_long_job_costs_no_more_statements_than_a_short_one(self):
        self.as_(MGR_A)

        def days(a, b):
            for d in range(a, b):
                day = (date(2026, 6, 1) + timedelta(days=d)).isoformat()
                for em in (CREW, CREW2):
                    self.db.add(self.punch(f"{em}{day}i", em, "in", f"{day}T15:00:00+00:00", day))
                    self.db.add(self.punch(f"{em}{day}o", em, "out", f"{day}T23:00:00+00:00", day))
            self.db.commit()
        days(0, 2)
        _r, short = self.statements(f"{P}/pa/labor")
        days(2, 40)
        r, long = self.statements(f"{P}/pa/labor")
        self.assertEqual(long, short)
        self.assertEqual(r.json()["total"], 40 * 2 * 8)
        self.assertEqual(r.json()["byDay"]["2026-06-05"], 16)

    def test_a_night_shift_counts_on_the_day_it_was_clocked_in(self):
        self.add(self.punch("n1", CREW, "in", "2026-12-02T06:00:00+00:00", "2026-12-01"),          # 10 PM
                 self.punch("b1", CREW, "break_start", "2026-12-02T09:00:00+00:00", "2026-12-02"),
                 self.punch("b2", CREW, "break_end", "2026-12-02T09:30:00+00:00", "2026-12-02"),
                 self.punch("n2", CREW, "out", "2026-12-02T14:00:00+00:00", "2026-12-02"),         # 6 AM
                 self.punch("n3", CREW2, "in", "2026-12-01T15:00:00+00:00", "2026-12-01"),         # never clocked out...
                 self.punch("n4", CREW2, "out", "2026-12-02T20:00:00+00:00", "2026-12-02"))        # ...until 29 hours on
        job = self.db.get(models.ConstructionProject, "pa")
        got = construction_labor.hours(self.db, job, date_from="2026-12-01", date_to="2026-12-01")
        self.assertEqual(got["rows"], [{"date": "2026-12-01", "email": CREW, "hours": 7.5}])
        self.assertEqual(construction_labor.hours(self.db, job, date_from="2026-12-02", date_to="2026-12-02")["total"], 0)


class _At(datetime):
    """The server's clock at 5:30 PM on 08/10 in California."""
    @classmethod
    def now(cls, tz=None):
        at = datetime(2026, 8, 11, 0, 30, tzinfo=timezone.utc)
        return at.astimezone(tz) if tz else at.replace(tzinfo=None)


class SiteDay(Base):
    """6 - today is the jobsite's day."""

    def test_a_milestone_due_today_is_not_missed_in_the_evening(self):
        from routers.construction import health_for
        self.as_(MGR_A)
        self.client.post(f"{P}/pa/task-project", json={})
        job = self.fresh(models.ConstructionProject, "pa")
        self.db.query(models.Task).delete()
        self.add(models.Task(id="ms", title="Dried In", project_id=job.task_project_id, is_milestone=True,
                             due_on="2026-08-10", completed=False))
        with mock.patch.object(construction_company, "datetime", _At):
            self.assertEqual(health_for(self.db, [job])["pa"]["nextMilestone"]["days"], 0)
            self.assertEqual([m.status for m in construction_tasks.task_milestones(self.db, job)], ["upcoming"])

    def test_a_job_made_in_the_evening_starts_today_with_its_tasks(self):
        self.as_(MGR_A)
        with mock.patch.object(construction_company, "datetime", _At):
            ids = [self.client.post(P, json={"name": n, **b}).json()["id"]
                   for n, b in (("No start", {}), ("Starts today", {"start_on": "2026-08-10"}))]
        for pid in ids:
            job = self.fresh(models.ConstructionProject, pid)
            tp = self.db.get(models.TaskProject, job.task_project_id)
            self.assertEqual(tp.start_on, "2026-08-10")
            self.assertGreater(self.db.query(models.Task).filter(models.Task.project_id == tp.id).count(), 5)


class Asks(Base):
    """8 and 15 - a bell ends with what it asked for."""

    def rfi(self, **kw):
        self.as_(MGR_A)
        r = self.client.post(f"{P}/pa/register/rfis", json={"subject": "Slab depth", "responder_email": CREW, **kw})
        self.assertEqual(r.status_code, 201, r.text)
        return r.json()["id"]

    def set(self, kind, rid, body, who=MGR_A):
        self.as_(who)
        r = self.client.patch(f"/construction/register/{kind}/{rid}", json=body)
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()

    def test_an_answered_rfi_settles_its_bell_and_is_dated_on_site(self):
        rid = self.rfi()
        self.assertEqual([b.recipient for b in self.bells("rfi_assigned")], [CREW])
        with mock.patch.object(construction_company, "datetime", _At):
            got = self.set("rfis", rid, {"answer": "8 in", "status": "answered"}, who=CREW)
        self.assertEqual(got["answeredOn"], "2026-08-10")
        self.assertEqual(self.bells("rfi_assigned"), [])
        # Reopened: it is owed again, and the old day goes.
        got = self.set("rfis", rid, {"status": "open"})
        self.assertEqual(got["answeredOn"], "")
        self.assertEqual([b.recipient for b in self.bells("rfi_assigned")], [CREW])
        # A day somebody typed is theirs.
        self.assertEqual(self.set("rfis", rid, {"status": "answered", "answered_on": "2026-08-01"})["answeredOn"], "2026-08-01")

    def test_given_to_somebody_else_or_removed(self):
        rid = self.rfi()
        self.set("rfis", rid, {"responder_email": CREW2})
        self.assertEqual([b.recipient for b in self.bells("rfi_assigned")], [CREW2])
        self.assertEqual(self.client.delete(f"/construction/register/rfis/{rid}").status_code, 204)
        self.assertEqual(self.bells("rfi_assigned"), [])

    def test_a_decided_submittal(self):
        self.as_(MGR_A)
        sid = self.client.post(f"{P}/pa/register/submittals", json={"title": "Doors", "approver_email": CREW}).json()["id"]
        with mock.patch.object(construction_company, "datetime", _At):
            self.assertEqual(self.set("submittals", sid, {"status": "approved"}, who=CREW)["returnedOn"], "2026-08-10")
        self.assertEqual(self.bells("submittal_assigned"), [])
        self.assertEqual(self.set("submittals", sid, {"status": "submitted"})["returnedOn"], "")
        self.assertEqual(len(self.bells("submittal_assigned")), 1)

    def test_a_log_filed_again_settles_the_sent_back_bell(self):
        self.add(models.ConstructionDailyLog(id="l1", project_id="pa", log_date="2026-12-16", author_email=CREW,
                                             status="submitted", notes_raw="x", deleted_at=""))
        self.as_(MGR_A)
        self.client.post("/construction/logs/l1/review", json={"decision": "needs_info", "note": "Which wall?"})
        self.assertEqual([b.recipient for b in self.bells("log_needs_info")], [CREW])
        self.as_(CREW)
        self.assertEqual(self.client.post("/construction/logs/l1/submit").status_code, 200)
        self.assertEqual(self.bells("log_needs_info"), [])

    def test_a_published_report_settles_the_draft_bell(self):
        self.add(models.ConstructionWeeklyReport(id="r1", project_id="pa", week_start="2026-12-14", version=1,
                                                 status="draft", deleted_at=""))
        construction_notify.draft_cut(self.db, self.db.get(models.ConstructionProject, "pa"),
                                      self.db.get(models.ConstructionWeeklyReport, "r1"))
        self.db.commit()
        self.as_(MGR_A)
        with mock.patch.object(construction_notify, "deliver_published_report"):
            self.assertEqual(self.client.post("/construction/reports/r1/publish").status_code, 200)
        self.assertEqual(self.bells("report_draft"), [])


class Reconcile(Base):
    """8 - the half-hourly check asks each record who still owes the move."""

    def ring(self, kind, ref, to=MGR_A, title="Title", body="b"):
        construction_notify.bell(self.db, kind=kind, recipient=to, title=title, body=body, ref_id=ref, family=(kind,))
        self.db.commit()

    def owed(self, kind, ref, to=MGR_A, **kw):
        """True when a fresh bell of this kind survives a pass."""
        self.db.query(models.NexusNotification).delete()
        self.db.commit()
        self.ring(kind, ref, to, **kw)
        bell_reconcile.reconcile(self.db)
        return len(self.bells(kind)) == 1

    def set(self, row, **kw):
        for k, v in kw.items():
            setattr(row, k, v)
        self.db.commit()

    def test_the_weekly_report(self):
        rep = models.ConstructionWeeklyReport(id="r1", project_id="pa", week_start="2026-12-14", version=1, status="draft", deleted_at="")
        self.add(rep)
        self.assertFalse(self.owed("report_draft", "pa:2026-12-14"))                    # nothing in the week
        self.add(self.punch("p1", CREW, "in", "2026-12-15T15:00:00+00:00", "2026-12-15"))
        self.assertTrue(self.owed("report_draft", "pa:2026-12-14"))
        self.assertFalse(self.owed("report_draft", "pa:2026-12-14", to=MGR_B))          # no longer theirs
        self.set(rep, status="published")
        self.assertFalse(self.owed("report_draft", "pa:2026-12-14"))
        self.assertTrue(self.owed("report_draft", "nobody-knows:2026-12-14"))           # cannot tell

    def test_the_daily_log(self):
        lg = models.ConstructionDailyLog(id="l1", project_id="pa", log_date="2026-12-15", author_email=CREW, status="submitted", deleted_at="")
        self.add(lg)
        self.assertTrue(self.owed("log_submitted", "l1"))
        self.assertFalse(self.owed("log_needs_info", "l1", to=CREW))
        self.set(lg, status="needs_info")
        self.assertFalse(self.owed("log_submitted", "l1"))
        self.assertTrue(self.owed("log_needs_info", "l1", to=CREW))
        self.assertTrue(self.owed("log_submitted", "gone"))

    def test_the_missing_log(self):
        job = self.db.get(models.ConstructionProject, "pa")
        words = {"body": "No daily log was filed for Job A on 12/15/2026. Open the job to file it."}
        self.add(self.punch("p1", CREW, "in", "2026-12-15T15:00:00+00:00", "2026-12-15"))
        self.assertTrue(self.owed("log_missing", "log-missing:pa", **words))
        self.assertFalse(self.owed("log_missing", "log-missing:pa", to=CREW, **words))   # not who is asked
        self.assertTrue(self.owed("log_missing", "log-missing:pa", body="no day in it"))
        self.set(job, status="complete")
        self.assertFalse(self.owed("log_missing", "log-missing:pa", **words))
        self.set(job, status="active")
        self.add(models.ConstructionDailyLog(id="l1", project_id="pa", log_date="2026-12-15", author_email=CREW, status="submitted", deleted_at=""))
        self.assertFalse(self.owed("log_missing", "log-missing:pa", **words))

    def test_the_registers(self):
        r = models.ConstructionRfi(id="q1", project_id="pa", status="open", responder_email=CREW, deleted_at="")
        s = models.ConstructionSubmittal(id="s1", project_id="pa", status="pending", approver_email=CREW, deleted_at="")
        self.add(r, s)
        self.assertTrue(self.owed("rfi_assigned", "q1", to=CREW))
        self.assertFalse(self.owed("rfi_assigned", "q1", to=CREW2))
        self.assertTrue(self.owed("submittal_assigned", "s1", to=CREW))
        self.set(r, status="answered")
        self.set(s, status="rejected")
        self.assertFalse(self.owed("rfi_assigned", "q1", to=CREW))
        self.assertFalse(self.owed("submittal_assigned", "s1", to=CREW))

    def test_the_change_order(self):
        c = models.ConstructionChangeOrder(id="c1", project_id="pa", status="awaiting_approval", approver_email=MGR_A2,
                                           created_by=MGR_A, deleted_at="")
        self.add(c)
        ask = {"title": "Change Order to Approve"}
        self.assertTrue(self.owed("change_order", "co:c1", to=MGR_A2, **ask))
        self.assertFalse(self.owed("change_order", "co:c1", to=MGR_A, **ask))
        self.assertFalse(self.owed("change_order", "co:c1", title="Change Order Sent Back"))
        self.set(c, status="draft")
        self.assertFalse(self.owed("change_order", "co:c1", to=MGR_A2, **ask))
        self.assertTrue(self.owed("change_order", "co:c1", title="Change Order Sent Back"))
        self.assertTrue(self.owed("change_order", "co:c1", title="Something new"))

    def test_the_inspection(self):
        r = models.ConstructionCloseoutRecord(id="i1", project_id="pa", kind="inspection", result="", due_on="2026-12-20", date_on="", deleted_at="")
        self.add(r)
        self.assertTrue(self.owed("inspection_due", "inspection:i1"))
        self.set(r, result="failed", date_on="2026-12-20")
        self.assertFalse(self.owed("inspection_due", "inspection:i1"))
        self.assertTrue(self.owed("inspection_failed", "inspection:i1"))
        self.set(r, due_on="2026-12-28")                                                 # the re-inspection is set
        self.assertFalse(self.owed("inspection_failed", "inspection:i1"))

    def test_the_subs_papers(self):
        today = construction_company.local_today(self.db, self.db.get(models.ConstructionProject, "pa"))
        v = models.VendorCompliance(vendor_id="V-1", vendor_name="Ace", coi_expires_on=(today + timedelta(days=7)).isoformat())
        lk = models.ConstructionJobLink(id="k1", project_id="pa", kind="sub", ref_id="V-1", ended_at="", created_at=iso())
        self.add(v, lk)
        ref = "sub-papers:V-1:coi_expires_on"
        self.assertTrue(self.owed("sub_papers", ref))
        self.assertFalse(self.owed("sub_papers", ref, to=MGR_B))
        self.set(v, coi_expires_on=(today + timedelta(days=300)).isoformat())
        self.assertFalse(self.owed("sub_papers", ref))
        self.set(v, coi_expires_on="")
        self.assertTrue(self.owed("sub_papers", ref))                                    # cannot tell
        self.set(v, coi_expires_on=(today - timedelta(days=1)).isoformat())
        self.assertTrue(self.owed("sub_papers", ref))
        self.set(lk, ended_at=iso())
        self.assertFalse(self.owed("sub_papers", ref))


class StartJob(Base):
    """9 - the ticket's own wall, and one job a ticket."""

    def ticket(self, company=A, requester=MGR_A):
        self.add(models.TaskTicket(id="tk", code="T-1", subject="Leak", company_id=company, status="open",
                                   requester_email=requester, created_at=iso()))

    def test_an_administrator_works_another_companys_ticket(self):
        it = "it@greensglobal.com"
        self.add(models.NexusEmployee(id="it", first_name="I", last_name="T", work_email=it, status="active", deleted_at="", company=A),
                 models.NexusRole(email=it, role="administrator", assigned_by="test"))
        self.ticket(B, MGR_B)
        self.as_(it)
        r = self.client.post("/construction/tickets/tk/start-job", json={})
        self.assertEqual(r.status_code, 201, r.text)
        self.assertEqual(r.json()["job"]["companyId"], B)

    def test_start_job_is_offered_only_to_someone_it_would_let_through(self):
        self.ticket()
        self.as_(MGR_A)
        with mock.patch("routers.tickets._may_patch_ticket", lambda *_a: False):
            self.assertFalse(self.client.get("/construction/tickets/tk/jobs").json()["canStart"])
        self.assertTrue(self.client.get("/construction/tickets/tk/jobs").json()["canStart"])

    def test_two_presses_at_once_make_one_job(self):
        """The other press lands between this one's first look and its save."""
        import construction_property
        self.ticket()
        real = construction_property.fill_place

        def someone_else(db, p):
            other = database.SessionLocal()
            try:
                other.add(self.job("first", "First", A, managers=[MGR_A2]))
                other.add(models.ConstructionJobLink(id="lk", project_id="first", kind="ticket", ref_id="tk",
                                                     created_at=iso(), ended_at=""))
                other.commit()
            finally:
                other.close()
            return real(db, p)
        self.as_(MGR_A)
        with mock.patch.object(construction_property, "fill_place", someone_else):
            r = self.client.post("/construction/tickets/tk/start-job", json={}).json()
        self.assertEqual((r["job"]["id"], r["created"]), ("first", False))
        self.db.expire_all()
        self.assertEqual(self.db.query(models.ConstructionJobLink).filter_by(ref_id="tk").count(), 1)
        self.assertEqual(self.db.query(models.ConstructionProject).filter_by(job_type="work_order").count(), 0)


class Lists(Base):
    """10 - a list costs the same however many jobs are on it."""

    def test_the_statements_do_not_grow_with_the_jobs(self):
        self.as_(ADMIN)
        urls = (P, "/construction/overview", "/construction/my-jobs")
        before = {u: self.statements(u)[1] for u in urls}
        self.add(*[self.job(f"x{i}", f"X{i}", A, managers=[MGR_A], workers=[CREW], time_zone="") for i in range(12)])
        for u in urls:
            # one settings read for the company's zone, however many jobs lean on it
            self.assertLessEqual(self.statements(u)[1], before[u] + 4, u)

    def test_the_answer_is_what_the_single_job_says(self):
        self.add(models.ConstructionActivity(id="a1", project_id="pa", entity_kind="project", entity_id="pa", type="target_moved",
                                             actor_email=MGR_A, at="2026-12-01T00:00:00+00:00", before={"target_finish_on": "2026-12-01"},
                                             after={"target_finish_on": "2027-01-15", "reason": "Rain"}),
                 models.ConstructionCloseoutRecord(id="i0", project_id="pa", kind="inspection", title="Old", due_on="2020-01-01", deleted_at="", result=""),
                 models.ConstructionCloseoutRecord(id="i1", project_id="pa", kind="inspection", title="Final", due_on="2099-01-02", deleted_at="", result=""),
                 models.ConstructionCloseoutRecord(id="i2", project_id="pa", kind="inspection", title="Slab", due_on="2099-01-01", deleted_at="", result="passed"))
        self.as_(MGR_A)
        import construction_closeout
        import construction_health
        job = self.db.get(models.ConstructionProject, "pa")
        row = next(x for x in self.client.get(P).json() if x["id"] == "pa")
        self.assertEqual(row["targetMoves"], construction_health.target_moves(self.db, job))
        self.assertEqual(row["nextInspection"], construction_closeout.inspection_summary(self.db, job, row["today"])["next"])
        self.assertEqual(row["nextInspection"]["title"], "Final")
        one = self.client.get(f"{P}/pa").json()
        self.assertEqual({k: one[k] for k in ("timeZone", "today", "weekStart", "targetMoves", "nextInspection")},
                         {k: row[k] for k in ("timeZone", "today", "weekStart", "targetMoves", "nextInspection")})

    def test_the_overview_counts_logs_as_before(self):
        today = construction_company.local_today(self.db, self.db.get(models.ConstructionProject, "pa"))
        old = (today - timedelta(days=30)).isoformat()
        L = models.ConstructionDailyLog
        self.add(L(id="a", project_id="pa", log_date=today.isoformat(), author_email=CREW, status="submitted", tags=["safety"], deleted_at=""),
                 L(id="b", project_id="pa", log_date=old, author_email=CREW, status="submitted", tags=["safety"], deleted_at=""),
                 L(id="c", project_id="pa", log_date=today.isoformat(), author_email=MGR_A, status="submitted", tags=[], deleted_at=""),
                 L(id="d", project_id="pa", log_date=today.isoformat(), author_email=CREW2, status="draft", tags=["delay"], deleted_at=""))
        self.as_(MGR_A)
        o = self.client.get("/construction/overview").json()
        self.assertEqual((o["pendingReview"], o["logsThisWeek"], o["tagCounts"]["safety"], o["tagCounts"]["delay"], o["safetyFlags"]),
                         (2, 2, 1, 0, 1))


class Verified(Base):
    """11 - whoever verified it last is who the record names."""

    def test_an_item_reopened_from_tasks_and_verified_again(self):
        self.as_(MGR_A)
        t = self.client.post(f"{P}/pa/punch", json={"title": "Paint"}).json()["id"]
        self.add(models.ConstructionPunchMeta(task_id=t, project_id="pa", done_media_id="x", done_photo_url="u"))
        self.client.post(f"/construction/punch/{t}/done", json={"done": True})
        self.client.post(f"/construction/punch/{t}/verify", json={"verified": True})
        self.db.query(models.ConstructionPunchMeta).update({"verified_at": "2026-01-01T00:00:00+00:00"})
        self.db.commit()
        self.as_(ADMIN)
        self.assertEqual(self.client.patch(f"/tasks/{t}", json={"completed": False}).status_code, 200)
        meta = self.client.get(f"{P}/pa/schedule").json()["punchMeta"][t]
        self.assertEqual((meta["verifiedBy"], meta["verifiedAt"]), ("", ""))
        counts = self.client.get(f"{P}/pa/schedule").json()["punch"]
        self.assertEqual((counts["open"], counts["verified"]), (1, 0))
        # Done again needs a new photo (12/29/2026): reopening took the old one off the item.
        photo = {"url": "data:image/png;base64,iVBORw0KGgo=", "mime_type": "image/png", "size_bytes": 8}
        self.assertEqual(self.client.post(f"/construction/punch/{t}/done", json={"done": True, "photo": photo}).status_code, 200)
        before = self.db.query(models.WorkflowEvent).count()
        self.assertEqual(self.client.post(f"/construction/punch/{t}/verify", json={"verified": True}).status_code, 200)
        m = self.fresh(models.ConstructionPunchMeta, t)
        self.assertEqual(m.verified_by, ADMIN)
        self.assertGreater(m.verified_at, "2026-12-01")
        # Pressed twice: still the one who verified it.
        self.as_(MGR_A)
        self.client.post(f"/construction/punch/{t}/verify", json={"verified": True})
        self.assertEqual(self.fresh(models.ConstructionPunchMeta, t).verified_by, ADMIN)
        self.assertGreaterEqual(self.db.query(models.WorkflowEvent).count(), before)
        # Done taken back on the job: neither Done nor Verified any more.
        got = self.client.post(f"/construction/punch/{t}/done", json={"done": False}).json()
        self.assertEqual((got["completed"], got["status"]), (False, "not_started"))


class Reports(Base):
    """13 - a replaced report is the record, and one press publishes."""

    def test_a_superseded_report_is_neither_edited_nor_published(self):
        self.add(*[models.ConstructionWeeklyReport(id=f"r{v}", project_id="pa", week_start="2026-12-14", version=v, status=s,
                                                   title=f"v{v}", deleted_at="") for v, s in ((1, "superseded"), (2, "published"))])
        self.as_(MGR_A)
        self.assertEqual(self.client.patch("/construction/reports/r1", json={"title": "x"}).status_code, 409)
        with mock.patch.object(construction_notify, "deliver_published_report") as sent:
            self.assertEqual(self.client.post("/construction/reports/r1/publish").status_code, 409)
            self.assertEqual(self.client.post("/construction/reports/r2/publish").status_code, 200)   # already out
        self.assertEqual(sent.call_count, 0)
        self.assertEqual(self.fresh(models.ConstructionWeeklyReport, "r2").status, "published")

    def test_two_presses_send_one_email(self):
        """The other manager publishes between this request's read and its save."""
        import routers.construction as RC
        self.add(models.ConstructionWeeklyReport(id="r1", project_id="pa", week_start="2026-12-14", version=1, status="draft", deleted_at=""))
        real = RC._may_review

        def beaten(db, user, p):
            other = database.SessionLocal()
            try:
                other.query(models.ConstructionWeeklyReport).filter_by(id="r1", status="draft").update(
                    {"status": "published", "approved_by": MGR_A2})
                other.commit()
            finally:
                other.close()
            return real(db, user, p)
        self.as_(MGR_A)
        with mock.patch.object(construction_notify, "deliver_published_report") as sent, mock.patch.object(RC, "_may_review", beaten):
            r = self.client.post("/construction/reports/r1/publish")
        self.assertEqual((r.status_code, sent.call_count), (200, 0))
        self.assertEqual(self.fresh(models.ConstructionWeeklyReport, "r1").approved_by, MGR_A2)


class EditJob(Base):
    """14 and the smaller ones."""

    def test_a_stale_edit_is_refused(self):
        self.as_(MGR_A)
        opened = self.client.get(f"{P}/pa").json()["modifiedAt"]
        self.assertTrue(opened)
        r = self.patch_job({"worker_emails": [CREW, CREW2, OUTSIDER], "expected_modified_at": opened}, who=ADMIN)
        self.assertEqual(r.status_code, 200, r.text)
        stale = self.patch_job({"worker_emails": [CREW], "expected_modified_at": opened})
        self.assertEqual(stale.status_code, 409)
        self.assertIn("Someone else changed this job", stale.json()["detail"])
        self.assertIn(OUTSIDER, self.fresh(models.ConstructionProject, "pa").worker_emails)
        self.assertEqual(self.patch_job({"phase": "Framing", "expected_modified_at": r.json()["modifiedAt"]}).status_code, 200)
        self.assertEqual(self.patch_job({"phase": "Roof"}).status_code, 200)       # nothing sent: as before

    def test_dates_are_real_and_in_order(self):
        self.assertEqual(self.patch_job({"start_on": "2026-13-45"}).status_code, 422)
        self.assertEqual(self.patch_job({"start_on": "2026-06-01"}).status_code, 200)
        self.assertEqual(self.patch_job({"target_finish_on": "2026-05-01"}).status_code, 422)
        self.assertEqual(self.patch_job({"target_finish_on": "2026-07-01"}).status_code, 200)
        self.assertEqual(self.patch_job({"start_on": "2026-08-01"}).status_code, 422)
        self.assertEqual(self.patch_job({"start_on": ""}).status_code, 200)
        self.as_(CREW)
        self.assertEqual(self.client.post(f"{P}/pa/logs", json={"log_date": "2026-02-30"}).status_code, 422)
        self.as_(MGR_A)
        self.assertEqual(self.client.post(f"{P}/pa/register/rfis", json={"subject": "x", "due_on": "2026-02-30"}).status_code, 422)


if __name__ == "__main__":
    import unittest
    unittest.main()
