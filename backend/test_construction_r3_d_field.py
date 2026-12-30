"""Construction, the 12/29/2026 build - the field side's background work and
its readers (Neil, 12/29/2026).

Pins:
  * a day that is over drafts its weather from what the day was (yesterday's
    log, the one the morning bell asks for), with the rain that fell;
  * the jobsite weather notice writes down what it sent BEFORE it sends, so a
    server restarted mid-send does not send it all again; a jobsite whose
    clock is known is not asked for a forecast outside its two windows;
  * the Photos tab asks the database the same number of questions however
    many daily logs the job has;
  * the Field tab's photo list includes the job photos that belong to no log;
  * a guest named only to receive the weekly reports reads no photos,
    drawings or subs;
  * a Mark Up's phone-made id is checked, and a resend answers with its row;
  * a thumbnail job cut off by a restart goes back to the queue; a picture
    too large to decode is refused before it is decoded.

Run: python -m pytest test_construction_r3_d_field.py -q -p no:cacheprovider
"""
import io
import os
import tempfile
from datetime import datetime, timedelta, timezone
from unittest import mock

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"
os.environ["NEXUS_SKIP_AUTH"] = "true"
os.environ.pop("ANTHROPIC_API_KEY", None)
os.environ.pop("SUPABASE_URL", None)

from sqlalchemy import event  # noqa: E402

import cache                 # noqa: E402
import construction_field    # noqa: E402
import construction_weather as cw   # noqa: E402
import construction_worker   # noqa: E402
import database              # noqa: E402
import models                # noqa: E402
from construction_jobs_testkit import A, CREW, MGR_A, JobsBase, iso  # noqa: E402
from routers import weather  # noqa: E402
from services import construction_storage as storage  # noqa: E402

DAY = "2026-11-02"
PIC = "data:image/png;base64,iVBORw0KGgo="
GUEST = "investor@fundpartners.com"


class Count:
    def __enter__(self):
        self.n = 0
        self.fn = lambda *a, **k: setattr(self, "n", self.n + 1)
        event.listen(database.engine, "before_cursor_execute", self.fn)
        return self

    def __exit__(self, *a):
        event.remove(database.engine, "before_cursor_execute", self.fn)


class Base(JobsBase):
    tmp_db = _tmp.name

    def setUp(self):
        super().setUp()
        for m in (models.ConstructionDrawing, models.NexusGroup, models.NexusGroupMember):
            self.db.query(m).delete(synchronize_session=False)
        self.db.commit()
        weather._cache.clear()

    def the_job(self):
        return self.fresh(models.ConstructionProject, "pa")

    def logs(self, n):
        self.db.query(models.ConstructionDailyLog).delete()
        self.db.query(models.ConstructionMedia).delete()
        for i in range(n):
            self.db.add(models.ConstructionDailyLog(id=f"l{i}", project_id="pa", log_date=f"2026-10-{i + 1:02d}",
                                                    author_email=CREW, status="submitted", deleted_at="",
                                                    created_at=iso(), modified_at=iso()))
            self.db.add(models.ConstructionMedia(id=f"m{i}", project_id="pa", daily_log_id=f"l{i}", kind="photo", url=PIC,
                                                 uploaded_at=f"2026-10-{i + 1:02d}T18:00:00+00:00", uploaded_by=CREW,
                                                 deleted_at="", egnyte_status="skipped"))
        self.db.commit()


class PastWeather(Base):
    def test_yesterdays_log_drafts_what_the_day_was(self):
        j = self.the_job()
        j.latitude, j.longitude = 33.5, -117.1
        self.db.commit()
        asked = {}

        def get(url, params, headers=None):
            asked.update(params)
            return {"daily": {"time": [DAY], "weather_code": [61], "temperature_2m_max": [68.4],
                              "temperature_2m_min": [51.0], "precipitation_sum": [0.42], "wind_speed_10m_max": [9]}}
        with mock.patch("construction_company.local_today", return_value=datetime(2026, 11, 3).date()), \
                mock.patch.object(weather, "_get", side_effect=get), \
                mock.patch.object(weather, "forecast_for", side_effect=AssertionError("the forecast starts today")):
            w = construction_field.weather_for(self.db, self.the_job(), DAY)
        self.assertEqual((asked["start_date"], asked["end_date"]), (DAY, DAY))
        self.assertEqual(w["text"], "Light Rain, high 68°F / low 51°F, 0.42 in of rain")
        self.assertEqual((w["temperatureF"], w["observedAt"], w["flag"]), (68, "", "rain"))

    def test_a_day_out_of_reach_leaves_the_box_empty(self):
        j = self.the_job()
        j.latitude, j.longitude = 33.5, -117.1
        self.db.commit()
        with mock.patch("construction_company.local_today", return_value=datetime(2026, 11, 3).date()), \
                mock.patch.object(weather, "_get", return_value={"daily": {"time": []}}):
            self.assertIsNone(construction_field.weather_for(self.db, self.the_job(), "2025-01-01"))


class WeatherNotice(Base):
    FC = {"timezone": "America/Los_Angeles", "units": {"temp": "°F", "wind": "mph"}, "current": {"temp": 60},
          "hourly": [], "daily": [{"date": "2026-11-03", "code": 1, "high": 70, "low": 50, "precipChance": 0,
                                   "precipSum": 0.0, "windMax": 5}]}
    EVENING = datetime(2026, 11, 3, 1, 5, tzinfo=timezone.utc)      # 5:05 PM Monday on site

    def setUp(self):
        super().setUp()
        j = self.the_job()
        j.latitude, j.longitude = 33.5, -117.1
        self.db.commit()
        self._p = [mock.patch("weather_scope.weather_people", side_effect=lambda db, people: set(people)),
                   mock.patch.object(cw, "_send_email", return_value=1)]
        for p in self._p:
            p.start()

    def tearDown(self):
        for p in self._p:
            p.stop()
        super().tearDown()

    def test_what_went_is_written_down_before_it_is_sent(self):
        class Restart(BaseException):
            pass
        with mock.patch.object(weather, "forecast_for", return_value=self.FC), \
                mock.patch.object(cw, "_deliver", side_effect=Restart()):
            with self.assertRaises(Restart):                     # the server goes down on the first email
                cw.tick(self.db, now=self.EVENING)
        self.db.rollback()
        other = database.SessionLocal()
        try:
            self.assertIn("evening", cw._sent(other)["pa"]["2026-11-03"])
            sent = []
            with mock.patch.object(weather, "forecast_for", return_value=self.FC), \
                    mock.patch.object(cw, "_deliver", side_effect=lambda *a: sent.append(a[1])):
                out = cw.tick(other, now=self.EVENING + timedelta(minutes=15))     # back up: nobody hears it twice
            self.assertEqual((out["notices"], sent), (0, []))
        finally:
            other.close()

    def test_a_site_whose_clock_is_known_is_not_read_outside_its_windows(self):
        noon = datetime(2026, 11, 2, 20, 0, tzinfo=timezone.utc)       # 12:00 PM on site
        with mock.patch.object(weather, "forecast_for", side_effect=AssertionError("not at noon")):
            self.assertEqual(cw.tick(self.db, now=noon)["notices"], 0)
        calls = []
        with mock.patch.object(weather, "forecast_for", side_effect=lambda *a, **k: calls.append(1) or self.FC):
            cw.tick(self.db, now=self.EVENING)
        self.assertEqual(len(calls), 1)


class Photos(Base):
    def test_the_photo_timeline_costs_the_same_whatever_the_number_of_logs(self):
        self.as_(CREW)
        took = {}
        for n in (2, 30):
            self.logs(n)
            self.client.get("/construction/projects/pa/timeline")           # warm what is cached
            with Count() as c:
                r = self.client.get("/construction/projects/pa/timeline")
            self.assertEqual(r.status_code, 200, r.text)
            self.assertEqual((len(r.json()["photos"]), len(r.json()["logs"])), (n, n))
            took[n] = c.n
        self.assertEqual(took[2], took[30], took)

    def test_the_timeline_keeps_the_logs_privacy(self):
        self.logs(2)
        lg = self.db.get(models.ConstructionDailyLog, "l0")
        lg.status, lg.author_email = "draft", MGR_A                         # someone else's draft
        self.db.commit()
        self.as_(CREW)
        d = self.client.get("/construction/projects/pa/timeline").json()
        self.assertEqual(([p["id"] for p in d["photos"]], [x["id"] for x in d["logs"]]), (["m1"], ["l1"]))
        self.as_(MGR_A)
        self.assertEqual(len(self.client.get("/construction/projects/pa/timeline").json()["photos"]), 2)

    def test_the_field_tabs_photos_include_the_job_photos(self):
        self.logs(1)
        self.db.add(models.ConstructionMedia(id="jp", project_id="pa", daily_log_id="", kind="photo", url=PIC,
                                             uploaded_at="2026-10-20T18:00:00+00:00", uploaded_by=CREW, deleted_at="",
                                             egnyte_status="skipped", caption="Punch item done"))
        self.db.commit()
        with Count() as c:
            rows = construction_field.newest_photos(self.db, {"email": CREW, "role": "employee", "level": 1},
                                                    self.the_job())
        self.assertEqual([(r["id"], r["logDate"], r["caption"]) for r in rows],
                         [("jp", "", "Punch item done"), ("m0", "2026-10-01", "")])        # newest first
        self.assertLessEqual(c.n, 3)

    def test_a_mark_ups_id_is_checked_and_a_resend_answers_with_its_row(self):
        self.logs(1)
        self.as_(CREW)
        body = {"url": PIC, "mime_type": "image/png", "size_bytes": 10, "name": "Mark Up"}
        self.assertEqual(self.client.post("/construction/media/m0/markup", json={**body, "id": "no"}).status_code, 422)
        r = self.client.post("/construction/media/m0/markup", json={**body, "id": "markup-0001"})
        self.assertEqual(r.status_code, 201, r.text)
        again = self.client.post("/construction/media/m0/markup", json={**body, "id": "markup-0001"})
        self.assertEqual((again.status_code, again.json()["id"]), (201, "markup-0001"))
        self.assertEqual(self.db.query(models.ConstructionMedia).filter_by(source_media_id="m0").count(), 1)
        # Someone else's id is never handed over.
        self.assertEqual(self.client.post("/construction/media/m0/markup", json={**body, "id": "m0-taken"}).status_code, 201)
        self.as_(MGR_A)
        self.assertEqual(self.client.post("/construction/media/m0/markup", json={**body, "id": "m0-taken"}).status_code, 409)


class ReportsOnly(Base):
    def test_a_guest_who_only_receives_the_reports_reads_no_field_records(self):
        self.db.add(models.NexusEmployee(id="e-guest", first_name="Ivy", last_name="Investor", work_email=GUEST,
                                         status="active", deleted_at="", company=A, identity_type="guest"))
        self.db.add(models.NexusGroup(id="grp-guest-ops", name="Investors", allowed_modules="ops:viewer"))
        self.db.add(models.NexusGroupMember(group_id="grp-guest-ops", email=GUEST))
        j = self.the_job()
        j.executive_emails = [GUEST]
        self.db.commit()
        cache.module_grants.invalidate()
        self.as_(GUEST)
        for path in ("/construction/projects/pa/timeline", "/construction/projects/pa/drawings",
                     "/construction/projects/pa/subs"):
            r = self.client.get(path)
            self.assertEqual(r.status_code, 403, f"{path}: {r.text}")
            self.assertIn("published weekly reports", r.json()["detail"])
        r = self.client.post("/construction/projects/pa/photo-report", json={"media_ids": ["x"]})
        self.assertEqual(r.status_code, 403)
        # The crew still reads them.
        self.as_(CREW)
        for path in ("/construction/projects/pa/timeline", "/construction/projects/pa/drawings",
                     "/construction/projects/pa/subs"):
            self.assertEqual(self.client.get(path).status_code, 200, path)


class Worker(Base):
    def job_row(self, jid, status, beat, attempts=1, kind="derive_rendition"):
        self.db.add(models.ConstructionAIJob(id=jid, project_id="pa", kind=kind, subject_id="m", status=status,
                                             priority=25, depends_on=[], attempts=attempts, max_attempts=4,
                                             queued_at=iso(), heartbeat_at=beat))

    def test_a_job_cut_off_by_a_restart_goes_back_to_the_queue(self):
        self.db.query(models.ConstructionAIJob).delete()
        old = (datetime.now(timezone.utc) - timedelta(minutes=30)).isoformat()
        self.job_row("stuck", "running", old)
        self.job_row("spent", "running", old, attempts=4)
        self.job_row("busy", "running", iso())
        self.job_row("done", "done", old)
        self.db.commit()
        self.assertEqual(construction_worker.requeue_stale(self.db), 2)
        self.db.commit()
        got = {j.id: j.status for j in self.db.query(models.ConstructionAIJob).all()}
        self.assertEqual(got, {"stuck": "queued", "spent": "dead", "busy": "running", "done": "done"})

    def test_a_picture_too_large_to_decode_is_refused_before_it_is_decoded(self):
        from PIL import Image
        buf = io.BytesIO()
        Image.new("RGB", (40, 40), "white").save(buf, format="PNG")
        m = models.ConstructionMedia(id="big", project_id="pa", kind="photo", url="https://x/y.png", mime_type="image/png",
                                     storage_path="construction/pa/big.png")
        with mock.patch.object(storage, "fetch_url", return_value="https://signed"), \
                mock.patch.object(construction_worker.httpx, "Client") as client, \
                mock.patch.object(storage, "MAX_DECODE_PIXELS", 1000), \
                mock.patch.object(construction_worker, "_supabase_put", side_effect=AssertionError("never made")):
            client.return_value.__enter__.return_value.get.return_value = mock.Mock(content=buf.getvalue(),
                                                                                    raise_for_status=lambda: None)
            with self.assertRaisesRegex(ValueError, "too large"):
                construction_worker._derive_thumbnail(self.db, m)
        self.assertFalse(storage.too_many_pixels(Image.new("RGB", (4000, 3000))))      # a phone photo is fine
        self.assertEqual(storage.sniff(b"%PDF-1.7"), "application/pdf")
        self.assertEqual(storage.sniff(b"MZ\x90\x00"), "")
        self.assertEqual(storage.validate("document", 10, "application/pdf"), "")
