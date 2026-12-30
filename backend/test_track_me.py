"""Live location for the signed-in iPhone app (Sagar, 12/30/2026).

routers/timeclock.py: /timeclock/track/me/{config,consent,start,ping,stop} are
the enrolled-device routes (/track/..., X-Agent-Token) for a person signed in
with their Microsoft login. Both run the same helpers, so the rules are one:
recorded consent first, only while clocked in, a session closed at
clock-out, by Stop, or after 30 minutes without a ping. App sessions carry
device_id TRACK_APP_DEVICE_ID. /track/live also lists who is clocked in with
no live session (`untracked`), for the map's "Location off".

Run with: python -m pytest test_track_me.py -q
"""
import os
import tempfile
import unittest
from datetime import datetime, timedelta, timezone

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

from fastapi.testclient import TestClient  # noqa: E402

import auth  # noqa: E402
import database  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402
from routers import timeclock as tc  # noqa: E402

EMP = "emp.trackme@greensglobal.com"      # reports to MGR
PAL = "pal.trackme@greensglobal.com"      # reports to MGR, clocked in, no session
MGR = "mgr.trackme@greensglobal.com"      # holds the Employee Tracking grant
OUT = "out.trackme@greensglobal.com"      # reports to MGR, clocked out
STALE = "stale.trackme@greensglobal.com"  # reports to MGR, left a shift open for days
FAR = "far.trackme@greensglobal.com"      # someone else's report, clocked in
CO = "ent-trackme"
DEV_ID, DEV_TOKEN = "dev-trackme", "token-trackme-123"
HERE = {"lat": "33.4936", "lng": "-117.1484", "accuracy_m": 12, "battery_pct": 80, "tz_offset_min": -480}


def _iso(dt):
    return dt.strftime("%Y-%m-%dT%H:%M:%S")


class TrackMe(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        actual = database.engine.url.database or ""
        assert os.path.abspath(actual) == os.path.abspath(_tmp_db.name), actual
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
        auth.invalidate_role_cache()
        self.db = database.SessionLocal()
        for m in (models.TimePunch, models.NexusEmployee, models.HrEntity, models.NexusRole, models.AgentDevice,
                  models.TrackPing, models.TrackSession, models.TrackConsent,
                  models.NexusGroupMember, models.NexusGroup, models.HrWorkSite):
            self.db.query(m).delete()
        self.db.add(models.HrEntity(id=CO, name="Track Co"))
        people = ((EMP, MGR), (PAL, MGR), (MGR, ""), (OUT, MGR), (STALE, MGR), (FAR, "someone.else@greensglobal.com"))
        for i, (email, boss) in enumerate(people):
            self.db.add(models.NexusEmployee(id=f"id-trackme-{i}", work_email=email, first_name="Tm",
                                             last_name=str(i), company=CO, status="active", manager_email=boss))
        self.db.add(models.NexusRole(email=MGR, role="manager", assigned_by="test"))
        self.db.add(models.NexusGroup(id="trackme-wa", name="Track WA", allowed_modules="employee-tracking:viewer"))
        self.db.add(models.NexusGroupMember(group_id="trackme-wa", email=MGR))
        self.db.add(models.AgentDevice(id=DEV_ID, employee_email=EMP, token_hash=tc._hash_token(DEV_TOKEN), revoked=0))
        self.db.commit()
        auth.invalidate_role_cache()
        self._as(EMP)

    def tearDown(self):
        if self._prev is None:
            os.environ.pop("NEXUS_DEV_EMAIL", None)
        else:
            os.environ["NEXUS_DEV_EMAIL"] = self._prev
        auth.SKIP_AUTH = self._skip
        self.db.close()

    # ── helpers ──────────────────────────────────────────────────────────────

    def _as(self, email):
        os.environ["NEXUS_DEV_EMAIL"] = email

    def _punch(self, email, kind, minutes_ago=30):
        at = datetime.now(timezone.utc) - timedelta(minutes=minutes_ago)
        self.db.add(models.TimePunch(id=f"p-{email}-{kind}-{minutes_ago}", employee_email=email, kind=kind,
                                     at=_iso(at), local_date=at.strftime("%Y-%m-%d"), tz_offset_min=0,
                                     voided=0, source="web", created_by=email, created_at=_iso(at)))
        self.db.commit()
        return _iso(at)

    def _sessions(self, email=EMP):
        self.db.expire_all()
        return self.db.query(models.TrackSession).filter(models.TrackSession.employee_email == email).all()

    # ── the app's own routes ─────────────────────────────────────────────────

    def test_config_says_consent_clock_and_whether_the_crew_map_opens(self):
        r = self.client.get("/timeclock/track/me/config")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json(), {"intervalSec": tc._TRACK_INTERVAL_SEC, "distanceM": tc._TRACK_DISTANCE_M,
                                    "consentVersion": tc._CONSENT_VERSION, "hasConsent": False,
                                    "clockedIn": False, "email": EMP, "canViewCrew": False})
        self._as(MGR)
        self.assertTrue(self.client.get("/timeclock/track/me/config").json()["canViewCrew"])

    def test_consent_start_ping_stop_mirror_the_device(self):
        # No consent: start and ping are refused, nothing is stored.
        self._punch(EMP, "in")
        self.assertEqual(self.client.post("/timeclock/track/me/start").status_code, 403)
        self.assertEqual(self.client.post("/timeclock/track/me/ping", json={"pings": [HERE]}).status_code, 403)
        r = self.client.post("/timeclock/track/me/consent", json={"granted": True},
                             headers={"user-agent": "NexusiOS/1.0"})
        self.assertEqual(r.status_code, 200, r.text)
        body = r.json()
        self.assertEqual((body["granted"], body["version"]), (True, tc._CONSENT_VERSION))
        row = self.db.query(models.TrackConsent).filter(models.TrackConsent.id == body["consentId"]).one()
        self.assertEqual((row.employee_email, row.user_agent), (EMP, "NexusiOS/1.0"))
        self.assertTrue(self.client.get("/timeclock/track/me/config").json()["hasConsent"])

        r = self.client.post("/timeclock/track/me/start")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(set(r.json()), {"sessionId", "intervalSec", "distanceM"})
        sess, = self._sessions()
        self.assertEqual((sess.id, sess.device_id, sess.consent_id), (r.json()["sessionId"], tc.TRACK_APP_DEVICE_ID, row.id))
        # Start again: the same session, never a second one.
        self.assertEqual(self.client.post("/timeclock/track/me/start").json()["sessionId"], sess.id)

        r = self.client.post("/timeclock/track/me/ping", json={"pings": [HERE, {**HERE, "lat": ""}]})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json(), {"stored": 1, "sessionId": sess.id, "intervalSec": tc._TRACK_INTERVAL_SEC})
        ping, = self.db.query(models.TrackPing).filter(models.TrackPing.employee_email == EMP).all()
        self.assertEqual((ping.lat, ping.accuracy_m, ping.battery_pct, ping.source), ("33.4936", 12, 80, "mobile"))

        self.assertEqual(self.client.post("/timeclock/track/me/stop").json(), {"ok": True})
        sess, = self._sessions()
        self.assertEqual(sess.ended_reason, "manual")

    def test_not_clocked_in_is_409_and_a_late_ping_closes_the_session(self):
        self.client.post("/timeclock/track/me/consent", json={"granted": True})
        self.assertEqual(self.client.post("/timeclock/track/me/start").status_code, 409)
        self._punch(EMP, "in", minutes_ago=60)
        self.client.post("/timeclock/track/me/start")
        self._punch(EMP, "out", minutes_ago=1)
        r = self.client.post("/timeclock/track/me/ping", json={"pings": [HERE]})
        self.assertEqual(r.status_code, 409)
        sess, = self._sessions()
        self.assertEqual(sess.ended_reason, "clock_out")
        self.assertEqual(self.db.query(models.TrackPing).count(), 0)   # off-shift location is never stored

    def test_revoking_consent_stops_the_running_session(self):
        self._punch(EMP, "in")
        self.client.post("/timeclock/track/me/consent", json={"granted": True})
        self.client.post("/timeclock/track/me/start")
        self.assertEqual(self.client.post("/timeclock/track/me/consent", json={"granted": False}).json(), {"granted": False})
        sess, = self._sessions()
        self.assertEqual(sess.ended_reason, "manual")
        self.assertFalse(self.client.get("/timeclock/track/me/config").json()["hasConsent"])

    def test_clock_out_closes_an_app_session(self):
        self._punch(EMP, "in")
        self.client.post("/timeclock/track/me/consent", json={"granted": True})
        self.client.post("/timeclock/track/me/start")
        tc.close_track_session(self.db, EMP, "clock_out")   # what every clock-out path calls
        self.db.commit()
        sess, = self._sessions()
        self.assertEqual(sess.ended_reason, "clock_out")

    def test_needs_a_login(self):
        auth.SKIP_AUTH = False
        for method, path in (("get", "config"), ("post", "consent"), ("post", "start"), ("post", "ping"), ("post", "stop")):
            r = getattr(self.client, method)(f"/timeclock/track/me/{path}", **({"json": {}} if method == "post" else {}))
            self.assertIn(r.status_code, (401, 403), path)

    # ── the device routes behave as before ───────────────────────────────────

    def test_device_routes_still_run_on_the_token(self):
        h = {"X-Agent-Token": DEV_TOKEN}
        self.assertEqual(self.client.get("/timeclock/track/config", headers=h).json(),
                         {"intervalSec": tc._TRACK_INTERVAL_SEC, "distanceM": tc._TRACK_DISTANCE_M,
                          "consentVersion": tc._CONSENT_VERSION, "hasConsent": False, "clockedIn": False, "email": EMP})
        self.assertEqual(self.client.post("/timeclock/track/start", headers=h).status_code, 403)
        self.assertTrue(self.client.post("/timeclock/track/consent", json={"granted": True}, headers=h).json()["granted"])
        self.assertEqual(self.client.post("/timeclock/track/start", headers=h).status_code, 409)
        self._punch(EMP, "in")
        sid = self.client.post("/timeclock/track/start", headers=h).json()["sessionId"]
        r = self.client.post("/timeclock/track/ping", json={"pings": [HERE]}, headers=h)
        self.assertEqual(r.json(), {"stored": 1, "sessionId": sid, "intervalSec": tc._TRACK_INTERVAL_SEC})
        sess, = self._sessions()
        self.assertEqual(sess.device_id, DEV_ID)
        self.assertEqual(self.client.post("/timeclock/track/stop", headers=h).json(), {"ok": True})
        self.assertEqual(self._sessions()[0].ended_reason, "manual")
        self.assertEqual(self.client.get("/timeclock/track/config").status_code, 401)   # no token

    # ── the crew map ─────────────────────────────────────────────────────────

    def test_live_lists_clocked_in_people_without_a_session_as_untracked(self):
        clocked = self._punch(PAL, "in", minutes_ago=90)
        self._punch(PAL, "break_start", minutes_ago=20)   # on a break is still clocked in
        self._punch(OUT, "in", minutes_ago=120)
        self._punch(OUT, "out", minutes_ago=10)
        self._punch(STALE, "in", minutes_ago=20 * 60)      # past the 16-hour guard: not "now"
        self._punch(FAR, "in", minutes_ago=30)             # outside MGR's scope
        self._punch(EMP, "in", minutes_ago=40)
        self.client.post("/timeclock/track/me/consent", json={"granted": True})
        self.client.post("/timeclock/track/me/ping", json={"pings": [HERE]})
        self._as(MGR)
        r = self.client.get("/timeclock/track/live")
        self.assertEqual(r.status_code, 200, r.text)
        body = r.json()
        self.assertEqual([c["email"] for c in body["crew"]], [EMP])
        self.assertEqual(body["untracked"], [{"email": PAL, "name": "Tm 1", "clockedInAt": clocked}])

    def test_an_app_session_gone_quiet_is_closed_idle_and_listed_untracked(self):
        self._punch(EMP, "in", minutes_ago=120)
        self.client.post("/timeclock/track/me/consent", json={"granted": True})
        self.client.post("/timeclock/track/me/ping", json={"pings": [HERE]})
        old = _iso(datetime.now(timezone.utc) - timedelta(seconds=tc._TRACK_IDLE_STOP_SEC + 60))
        self.db.query(models.TrackPing).update({models.TrackPing.received_at: old, models.TrackPing.at: old})
        self.db.commit()
        self._as(MGR)
        body = self.client.get("/timeclock/track/live").json()
        self.assertEqual(body["crew"], [])
        self.assertEqual([u["email"] for u in body["untracked"]], [EMP])
        sess, = self._sessions()
        self.assertEqual((sess.device_id, sess.ended_reason), (tc.TRACK_APP_DEVICE_ID, "idle"))

    # ── the crew map's site fence and "Location limited" ────────────────────

    def _live_row(self, ping):
        self._punch(EMP, "in", minutes_ago=40)
        self.client.post("/timeclock/track/me/consent", json={"granted": True})
        r = self.client.post("/timeclock/track/me/ping", json={"pings": [ping]})
        self.assertEqual(r.status_code, 200, r.text)
        self._as(MGR)
        row, = self.client.get("/timeclock/track/live").json()["crew"]
        return row

    def test_live_carries_the_work_sites_real_centre_and_fence(self):
        self.db.add(models.HrWorkSite(id="site-trackme", name="Murrieta Yard", latitude="33.4940",
                                      longitude="-117.1480", radius_m=220))
        self.db.commit()
        row = self._live_row(HERE)
        self.assertEqual(row["geoStatus"], "in_fence")
        self.assertEqual((row["workSiteName"], row["workSiteLat"], row["workSiteLng"], row["workSiteRadiusM"]),
                         ("Murrieta Yard", "33.4940", "-117.1480", 220))

    def test_a_tiny_or_unset_fence_reads_as_the_judged_radius(self):
        self.db.add(models.HrWorkSite(id="site-trackme", name="Tiny", latitude="33.4936",
                                      longitude="-117.1484", radius_m=0))
        self.db.commit()
        self.assertEqual(self._live_row(HERE)["workSiteRadiusM"], 150)

    def test_no_site_means_blank_fence_fields(self):
        row = self._live_row(HERE)
        self.assertEqual((row["workSiteName"], row["workSiteLat"], row["workSiteLng"], row["workSiteRadiusM"]),
                         ("", "", "", None))

    def test_the_site_is_read_once_for_the_whole_crew(self):
        from sqlalchemy import event
        self.db.add(models.HrWorkSite(id="site-trackme", name="Yard", latitude="33.4936", longitude="-117.1484"))
        self._punch(EMP, "in", minutes_ago=40)
        self._punch(PAL, "in", minutes_ago=40)
        for who in (EMP, PAL):
            self._as(who)
            self.client.post("/timeclock/track/me/consent", json={"granted": True})
            self.client.post("/timeclock/track/me/ping", json={"pings": [HERE]})
        self._as(MGR)
        seen = []

        def count(conn, cursor, statement, *a):
            if "FROM hr_work_sites" in statement:
                seen.append(statement)
        event.listen(database.engine, "before_cursor_execute", count)
        try:
            crew = self.client.get("/timeclock/track/live").json()["crew"]
        finally:
            event.remove(database.engine, "before_cursor_execute", count)
        self.assertEqual(sorted(c["email"] for c in crew), sorted([EMP, PAL]))
        self.assertTrue(all(c["workSiteRadiusM"] == 150 for c in crew))
        self.assertEqual(len(seen), 1, seen)

    def test_the_ping_permission_is_stored_and_the_latest_shows_on_the_map(self):
        row = self._live_row({**HERE, "permission": "when_in_use"})
        self.assertEqual(row["permission"], "when_in_use")
        ping, = self.db.query(models.TrackPing).all()
        self.assertEqual(ping.permission, "when_in_use")
        # Granted Always later: the newest ping wins.
        later = _iso(datetime.now(timezone.utc) + timedelta(seconds=5))
        self._as(EMP)
        self.client.post("/timeclock/track/me/ping", json={"pings": [{**HERE, "at": later, "permission": "always"}]})
        self._as(MGR)
        self.assertEqual(self.client.get("/timeclock/track/live").json()["crew"][0]["permission"], "always")

    def test_permission_is_optional_and_unknown_values_are_blank(self):
        self.assertEqual(self._live_row(HERE)["permission"], "")   # older apps send none
        self._as(EMP)
        r = self.client.post("/timeclock/track/me/ping", json={"pings": [{**HERE, "permission": "sometimes"}]})
        self.assertEqual(r.json()["stored"], 1)
        self.assertEqual({p.permission for p in self.db.query(models.TrackPing).all()}, {""})
        # The device route takes it too, unchanged otherwise.
        h = {"X-Agent-Token": DEV_TOKEN}
        r = self.client.post("/timeclock/track/ping", json={"pings": [{**HERE, "permission": "always"}]}, headers=h)
        self.assertEqual(r.json()["stored"], 1)


    # ── the Locations map (/timeclock/locations) ─────────────────────────────

    def _locate(self, email, kind, minutes_ago, lat="33.0000", lng="-117.0000"):
        at = datetime.now(timezone.utc) - timedelta(minutes=minutes_ago)
        self.db.add(models.TimePunch(id=f"pl-{email}-{kind}-{minutes_ago}", employee_email=email, kind=kind,
                                     at=_iso(at), local_date=at.strftime("%Y-%m-%d"), tz_offset_min=0,
                                     voided=0, source="web", created_by=email, created_at=_iso(at),
                                     lat=lat, lng=lng, accuracy_m=30))
        self.db.commit()

    def _locations(self):
        self._as(MGR)
        return {p["email"]: p for p in self.client.get("/timeclock/locations").json()["people"]}

    def _share(self, ping):
        self._as(EMP)
        self.client.post("/timeclock/track/me/consent", json={"granted": True})
        r = self.client.post("/timeclock/track/me/ping", json={"pings": [ping]})
        self.assertEqual(r.json()["stored"], 1, r.text)

    def test_locations_shows_the_phones_live_point_over_an_older_punch(self):
        self._locate(EMP, "in", 300)             # this morning, with a location
        self._punch(EMP, "out", minutes_ago=200)
        self._punch(EMP, "in", minutes_ago=40)   # clocked in again from a desktop, no location
        self.assertTrue(self._locations()[EMP]["locStale"])
        self._share({**HERE, "permission": "always"})
        row = self._locations()[EMP]
        self.assertEqual((row["lat"], row["lng"], row["accuracyM"]), (HERE["lat"], HERE["lng"], 12))
        self.assertEqual((row["live"], row["locStale"], row["device"], row["permission"]),
                         (True, False, "mobile", "always"))
        self.assertEqual(row["status"], "working")

    def test_locations_lists_a_sharing_person_with_no_located_punch(self):
        self._punch(EMP, "in", minutes_ago=40)
        self.assertNotIn(EMP, self._locations())
        self._share(HERE)
        self.assertTrue(self._locations()[EMP]["live"])

    def test_a_newer_located_punch_beats_the_live_point(self):
        self._punch(EMP, "in", minutes_ago=40)
        self._share({**HERE, "at": _iso(datetime.now(timezone.utc) - timedelta(minutes=20))})
        self._locate(EMP, "break_start", 5)
        row = self._locations()[EMP]
        self.assertEqual((row["lat"], row["live"]), ("33.0000", False))

    def test_clocked_out_or_quiet_sessions_never_read_live(self):
        self._locate(EMP, "in", 300)
        self._share(HERE)
        self.assertTrue(self._locations()[EMP]["live"])
        # Gone quiet past the idle window: back to the punch spot.
        old = _iso(datetime.now(timezone.utc) - timedelta(seconds=tc._TRACK_IDLE_STOP_SEC + 60))
        self.db.query(models.TrackPing).update({models.TrackPing.received_at: old})
        self.db.commit()
        self.assertFalse(self._locations()[EMP]["live"])
        # Clocked out: never live, whatever the session says.
        self.db.query(models.TrackPing).update({models.TrackPing.received_at: _iso(datetime.now(timezone.utc))})
        self.db.commit()
        self._locate(EMP, "out", 1)
        self.assertFalse(self._locations()[EMP]["live"])

    def test_live_points_stay_inside_the_viewers_team(self):
        self._as(FAR)
        self._punch(FAR, "in", minutes_ago=40)
        self.client.post("/timeclock/track/me/consent", json={"granted": True})
        self.client.post("/timeclock/track/me/ping", json={"pings": [HERE]})
        self.assertNotIn(FAR, self._locations())


if __name__ == "__main__":
    unittest.main()
