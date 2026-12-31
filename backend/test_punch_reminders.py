"""Punch reminders + iPhone push (punch_reminders.py, apns.py, push.py,
routers/push.py; Neil, Dec 18 2026).

  - "Time to clock in" goes to the WORKER once, at start + 5 with no
    clock-in for the shift - not before, not again, not when they punched
    in, not on a full day off, a holiday, a day with no shift, for someone
    exempt from time tracking, nor once the two-hour window has passed.
  - "Time to clock out" at end + 30 while still clocked in - not when they
    clocked out.
  - The place is the shift's jobsite; with none, "at {place}" is dropped.
  - Punching settles the reminder (POST /timeclock/punch); a punch from
    another path (a punch-out fix) is caught by bell_checks/timeclock.py.
  - POST /push/apns upserts the caller's token, refuses an unknown app,
    environment or token; POST /push/apns/remove only removes the caller's.
  - The APNs sender is skipped unconfigured; configured (a throwaway P-256
    key), a bell to a person with an iPhone makes ONE HTTP/2 request with
    the right path, topic, headers, provider token and payload; a 410
    deletes the device.

Clock passed in, HTTP mocked, throwaway sqlite.
Run with: python -m pytest test_punch_reminders.py -q
"""
import json
import os
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from unittest import mock

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ["NEXUS_SKIP_AUTH"] = "true"
_APNS_ENV = ("APNS_KEY_ID", "APNS_TEAM_ID", "APNS_KEY", "APNS_KEY_PATH")
_VAPID_ENV = ("NEXUS_VAPID_PRIVATE_KEY", "NEXUS_VAPID_PUBLIC_KEY", "NEXUS_VAPID_SUBJECT")
for _k in _APNS_ENV + _VAPID_ENV:
    os.environ.pop(_k, None)

import httpx  # noqa: E402
import jwt  # noqa: E402
from cryptography.hazmat.primitives import serialization  # noqa: E402
from cryptography.hazmat.primitives.asymmetric import ec  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

import apns  # noqa: E402
import auth  # noqa: E402
import cache  # noqa: E402
import database  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402
import push  # noqa: E402
import punch_reminders as pr  # noqa: E402
from routers import timeclock  # noqa: E402

ENT, GROUP, SITE = "ent-pr", "grp-pr", "site-pr"
MGR = "pr.mgr@greensglobal.com"
AMY = "pr.amy@greensglobal.com"
BOB = "pr.bob@greensglobal.com"
CARA = "pr.cara@greensglobal.com"   # exempt from time tracking
TZ = "America/Chicago"               # CDT in October: UTC-5
DAY = "2026-10-15"                   # Thursday
START = datetime(2026, 10, 15, 12, 0, tzinfo=timezone.utc)    # 7:00 AM CDT
END = datetime(2026, 10, 15, 20, 30, tzinfo=timezone.utc)     # 3:30 PM CDT
REF = f"{AMY}:{DAY}:07:00"
TOKEN = "a1" * 32
OTHER_TOKEN = "b2" * 32

c = TestClient(main.app)


def _stamp(dt: datetime) -> str:
    return dt.strftime("%Y-%m-%dT%H:%M:%S")


def _p8() -> tuple:
    k = ec.generate_private_key(ec.SECP256R1())
    pem = k.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                          serialization.NoEncryption()).decode()
    return pem, k.public_key()


class _Case(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        models.Base.metadata.create_all(bind=database.engine)

    def setUp(self):
        for k in _APNS_ENV + _VAPID_ENV:
            os.environ.pop(k, None)
        apns.reset_token()
        self.db = database.SessionLocal()
        for m in (models.NexusRole, models.NexusEmployee, models.ShiftGroup, models.ShiftGroupMember, models.HrEntity,
                  models.Shift, models.ShiftAssignment, models.ScheduledShift, models.NexusNotification,
                  models.NexusSetting, models.TimePunch, models.TimeOffRequest, models.HrCompanyHoliday,
                  models.NexusGroup, models.NexusGroupMember, models.HrWorkSite, models.NexusApnsDevice,
                  models.NexusPushOutbox, models.NexusPushSubscription, models.TimeBod):
            self.db.query(m).delete()
        for em, first, mgr in ((MGR, "Mia", ""), (AMY, "Amy", MGR), (BOB, "Bob", MGR), (CARA, "Cara", MGR)):
            self.db.add(models.NexusEmployee(id=f"emp-{em}", first_name=first, last_name="X", work_email=em,
                                             manager_email=mgr, status="active", deleted_at="", company=ENT,
                                             country="US"))
        self.db.add(models.NexusRole(email=MGR, role="manager", assigned_by="test"))
        self.db.add(models.HrEntity(id=ENT, name="Greens", hr_contact_email=MGR))
        self.db.add(models.ShiftGroup(id=GROUP, name="Austin Crew", scheduler_emails="[]", company_id=ENT,
                                      created_by=MGR))
        self.db.add(models.HrWorkSite(id=SITE, name="Austin Yard"))
        self.db.add(models.NexusGroup(id="g-exempt", name="Leadership", time_tracking_exempt=1))
        self.db.add(models.NexusGroupMember(group_id="g-exempt", email=CARA))
        self.db.commit()
        cache.module_grants.invalidate()
        auth.invalidate_role_cache()

    def tearDown(self):
        self.db.rollback()
        self.db.close()
        for k in _APNS_ENV + _VAPID_ENV:
            os.environ.pop(k, None)
        apns.reset_token()

    # ── fixtures ────────────────────────────────────────────────────────
    def _shift(self, email, start="07:00", end="15:30", day=DAY, **kw):
        self.db.add(models.ScheduledShift(id=kw.pop("id", f"s-{email}-{day}-{start}"), employee_email=email,
                                          work_date=day, start_hhmm=start, end_hhmm=end, published=1,
                                          group_id=GROUP, timezone=TZ, created_by=MGR, **kw))
        self.db.commit()

    def _punch(self, email, kind, at, category=""):
        self.db.add(models.TimePunch(id=f"p-{email}-{kind}-{_stamp(at)}", employee_email=email, kind=kind,
                                     at=_stamp(at), local_date=DAY, created_at=_stamp(at), category=category))
        self.db.commit()

    def _bells(self, em=AMY, ntype=None):
        self.db.expire_all()
        q = self.db.query(models.NexusNotification).filter(models.NexusNotification.recipient == em)
        if ntype:
            q = q.filter(models.NexusNotification.type == ntype)
        return q.all()

    def _scan(self, at):
        return pr.scan(self.db, at)


class ClockInReminder(_Case):
    def test_sent_once_at_start_plus_five_to_the_worker(self):
        self._shift(AMY)
        self.assertEqual(self._scan(START + timedelta(minutes=4))["clockIn"], 0)
        self.assertEqual(self._bells(), [])
        self.assertEqual(self._scan(START + timedelta(minutes=5))["clockIn"], 1)
        [b] = self._bells()
        self.assertEqual((b.type, b.recipient, b.ref_id), (pr.NOTIF_IN, AMY, REF))
        self.assertEqual(b.title, "Time to clock in")
        self.assertEqual(b.body, "Your shift started 5 minutes ago. Tap to clock in.")
        self.assertEqual(json.loads(b.action)["url"], "/timeclock")
        self.assertEqual(push._url_for(b), "/timeclock")
        self.assertEqual(self._bells(MGR), [])            # the worker, never the manager
        # not again
        self.assertEqual(self._scan(START + timedelta(minutes=6))["clockIn"], 0)
        self.assertEqual(self._scan(START + timedelta(minutes=30))["clockIn"], 0)
        self.assertEqual(len(self._bells()), 1)

    def test_names_the_jobsite(self):
        self._shift(AMY, jobsite=f"site-{SITE}")
        self._scan(START + timedelta(minutes=5))
        [b] = self._bells()
        self.assertEqual(b.body, "Your shift at Austin Yard started 5 minutes ago. Tap to clock in.")

    def test_not_sent_when_punched_in(self):
        self._shift(AMY)
        self._punch(AMY, "in", START - timedelta(minutes=2))
        self.assertEqual(self._scan(START + timedelta(minutes=5))["clockIn"], 0)
        # clocked in and out again before the start counts too (an early bird)
        self._shift(BOB)
        self._punch(BOB, "in", START - timedelta(minutes=30))
        self._punch(BOB, "out", START - timedelta(minutes=10))
        self.assertEqual(self._scan(START + timedelta(minutes=5))["clockIn"], 0)
        self.assertEqual(self._bells(BOB), [])

    def test_not_sent_on_a_full_day_off(self):
        self._shift(AMY)
        self.db.add(models.TimeOffRequest(id="to-1", employee_email=AMY, type="vacation", start_date=DAY,
                                          end_date=DAY, status="approved"))
        self.db.commit()
        self.assertEqual(self._scan(START + timedelta(minutes=5))["clockIn"], 0)
        self.assertEqual(self._bells(), [])

    def test_pending_time_off_does_not_excuse(self):
        self._shift(AMY)
        self.db.add(models.TimeOffRequest(id="to-2", employee_email=AMY, type="vacation", start_date=DAY,
                                          end_date=DAY, status="pending"))
        self.db.commit()
        self.assertEqual(self._scan(START + timedelta(minutes=5))["clockIn"], 1)

    def test_not_sent_on_a_holiday(self):
        self._shift(AMY)
        self.db.add(models.HrCompanyHoliday(id="h-1", company_id=ENT, date=DAY, name="Founders Day",
                                            source="public", country_code="US"))
        self.db.commit()
        self.assertEqual(self._scan(START + timedelta(minutes=5))["clockIn"], 0)
        self.assertEqual(self._bells(), [])

    def test_not_sent_with_no_shift(self):
        self.assertEqual(self._scan(START + timedelta(minutes=5)), {"candidates": 0, "clockIn": 0, "clockOut": 0})
        self._shift(BOB, day="2026-10-16")   # someone else's shift, another day
        self._scan(START + timedelta(minutes=5))
        self.assertEqual(self._bells(), [])
        self.assertEqual(self._bells(BOB), [])

    def test_not_sent_to_the_exempt(self):
        self._shift(CARA)
        self.assertEqual(self._scan(START + timedelta(minutes=5))["clockIn"], 0)
        self.assertEqual(self._bells(CARA), [])

    def test_not_sent_after_the_stale_window(self):
        self._shift(AMY)
        late = START + timedelta(hours=pr.IN_STALE_HOURS)
        self.assertEqual(self._scan(late)["clockIn"], 0)
        self.assertEqual(self._scan(late + timedelta(hours=1))["clockIn"], 0)
        self.assertEqual(self._bells(), [])
        # inside the window (a restart at 1:30 in) it still goes, with the real minutes
        self.assertEqual(self._scan(START + timedelta(minutes=90))["clockIn"], 1)
        self.assertIn("started 1 hour 30 minutes ago", self._bells()[0].body)


class ClockOutReminder(_Case):
    def test_sent_at_end_plus_thirty_when_still_clocked_in(self):
        self._shift(AMY)
        self._punch(AMY, "in", START - timedelta(minutes=2))
        self.assertEqual(self._scan(END + timedelta(minutes=29))["clockOut"], 0)
        self.assertEqual(self._scan(END + timedelta(minutes=30))["clockOut"], 1)
        [b] = self._bells(ntype=pr.NOTIF_OUT)
        self.assertEqual((b.recipient, b.ref_id, b.title), (AMY, REF, "Time to clock out"))
        self.assertEqual(b.body, "Your shift ended 30 minutes ago and you're still clocked in. Tap to clock out.")
        self.assertEqual(json.loads(b.action)["url"], "/timeclock")
        self.assertEqual(self._scan(END + timedelta(minutes=45))["clockOut"], 0)   # once
        self.assertEqual(self._bells(ntype=pr.NOTIF_IN), [])

    def test_not_sent_when_clocked_out(self):
        self._shift(AMY)
        self._punch(AMY, "in", START - timedelta(minutes=2))
        self._punch(AMY, "out", END - timedelta(minutes=1))
        self.assertEqual(self._scan(END + timedelta(minutes=30))["clockOut"], 0)
        self.assertEqual(self._bells(), [])

    def test_not_sent_after_the_stale_window(self):
        self._shift(AMY)
        self._punch(AMY, "in", START - timedelta(minutes=2))
        self.assertEqual(self._scan(END + timedelta(hours=pr.OUT_STALE_HOURS))["clockOut"], 0)


class SettledByThePunch(_Case):
    def _punch_route(self, kind):
        with mock.patch.dict(os.environ, {"NEXUS_DEV_EMAIL": AMY}), \
                mock.patch.object(timeclock, "_is_bod_exempt", return_value=True):
            r = c.post("/timeclock/punch", json={"kind": kind, "tz_offset_min": 300, "location_off": True})
        self.assertEqual(r.status_code, 200, r.text)

    def test_clock_in_settles_the_clock_in_reminder(self):
        self._shift(AMY)
        self._scan(START + timedelta(minutes=5))
        [b] = self._bells()
        self.assertFalse(b.actioned)
        self._punch_route("in")
        [b] = self._bells()
        self.assertTrue(b.actioned)
        self.assertIn(AMY, (b.read_by or "").split(","))
        self.assertIn(AMY, (b.closed_by or "").split(","))

    def test_clock_out_settles_only_the_clock_out_reminder(self):
        self.db.add_all([
            models.NexusNotification(id="n-in", type=pr.NOTIF_IN, recipient=AMY, title="t", body="b",
                                     ref_id="x", created_at=_stamp(START)),
            models.NexusNotification(id="n-out", type=pr.NOTIF_OUT, recipient=AMY, title="t", body="b",
                                     ref_id="x", created_at=_stamp(START))])
        self.db.commit()
        self.assertEqual(pr.settle_on_punch(self.db, AMY, "out"), 1)
        self.db.commit()
        self.db.expire_all()
        self.assertFalse(self.db.get(models.NexusNotification, "n-in").actioned)
        self.assertTrue(self.db.get(models.NexusNotification, "n-out").actioned)


    def test_the_reconcile_check_settles_a_punch_from_another_path(self):
        import bell_reconcile
        self._shift(AMY)
        self._punch(AMY, "in", START - timedelta(minutes=2))
        self._scan(END + timedelta(minutes=30))
        [b] = self._bells(ntype=pr.NOTIF_OUT)
        bell_reconcile.reconcile(self.db)
        self.assertFalse(self._bells(ntype=pr.NOTIF_OUT)[0].actioned)   # still clocked in: still owed
        # a punch-out fix with the real (earlier) end time, recorded after the bell
        self.db.add(models.TimePunch(id="p-fix", employee_email=AMY, kind="out", at=_stamp(END), local_date=DAY,
                                     created_at=_stamp(END + timedelta(minutes=40)), source="self_manual"))
        self.db.commit()
        bell_reconcile.reconcile(self.db)
        self.assertTrue(self._bells(ntype=pr.NOTIF_OUT)[0].actioned)


class ApnsKeyPasting(unittest.TestCase):
    """The .p8 pasted into an Azure app setting: one line, escapes or bare."""

    def test_every_paste_shape_loads_and_signs(self):
        pem, pub = _p8()
        middle = pem.split("-----")[2]
        shapes = {
            "as is": pem,
            "spaces": " ".join(pem.splitlines()),
            "escapes": "\\n".join(pem.splitlines()),
            "middle only": middle,
        }
        for name, value in shapes.items():
            with self.subTest(name), mock.patch.dict(os.environ, {
                    "APNS_KEY_ID": "KEY123ABCD", "APNS_TEAM_ID": "TEAM987XYZ", "APNS_KEY": value}):
                apns.reset_token()
                token = apns.provider_token()
                jwt.decode(token, pub, algorithms=["ES256"])
        apns.reset_token()


class ApnsRoutes(_Case):
    ME = os.environ.get("NEXUS_DEV_EMAIL", "dev@localhost").lower()

    def _devices(self):
        self.db.expire_all()
        return [(d.email, d.token, d.bundle_id, d.environment) for d in self.db.query(models.NexusApnsDevice).all()]

    def test_register_upserts_by_token(self):
        r = c.post("/push/apns", json={"token": TOKEN.upper(), "bundle_id": "com.greensglobal.nexus.beta",
                                       "environment": "sandbox"})
        self.assertEqual((r.status_code, r.json()), (200, {"ok": True}))
        self.assertEqual(self._devices(), [(self.ME, TOKEN, "com.greensglobal.nexus.beta", "sandbox")])
        r = c.post("/push/apns", json={"token": TOKEN, "bundle_id": "com.greensglobal.nexus",
                                       "environment": "production"})
        self.assertEqual(r.status_code, 200)
        self.assertEqual(self._devices(), [(self.ME, TOKEN, "com.greensglobal.nexus", "production")])

    def test_a_token_registered_by_someone_else_moves_to_the_caller(self):
        self.db.add(models.NexusApnsDevice(id="ad-x", email=BOB, token=TOKEN, bundle_id="com.greensglobal.nexus",
                                           environment="production"))
        self.db.commit()
        c.post("/push/apns", json={"token": TOKEN, "bundle_id": "com.greensglobal.nexus.dev",
                                   "environment": "sandbox"})
        self.assertEqual(self._devices(), [(self.ME, TOKEN, "com.greensglobal.nexus.dev", "sandbox")])

    def test_bad_bundle_environment_or_token_is_refused(self):
        for body in ({"token": TOKEN, "bundle_id": "com.evil.app", "environment": "sandbox"},
                     {"token": TOKEN, "bundle_id": "com.greensglobal.nexus", "environment": "staging"},
                     {"token": "not-hex", "bundle_id": "com.greensglobal.nexus", "environment": "sandbox"}):
            self.assertEqual(c.post("/push/apns", json=body).status_code, 400, body)
        self.assertEqual(self._devices(), [])

    def test_remove_takes_only_the_callers_own(self):
        c.post("/push/apns", json={"token": TOKEN, "bundle_id": "com.greensglobal.nexus", "environment": "sandbox"})
        self.db.add(models.NexusApnsDevice(id="ad-bob", email=BOB, token=OTHER_TOKEN,
                                           bundle_id="com.greensglobal.nexus", environment="production"))
        self.db.commit()
        self.assertEqual(c.post("/push/apns/remove", json={"token": OTHER_TOKEN}).json(), {"ok": True})
        self.assertEqual(len(self._devices()), 2)            # Bob's phone is not the caller's to remove
        self.assertEqual(c.post("/push/apns/remove", json={"token": TOKEN}).json(), {"ok": True})
        self.assertEqual(self._devices(), [(BOB, OTHER_TOKEN, "com.greensglobal.nexus", "production")])
        self.assertEqual(c.post("/push/apns/remove", json={"token": TOKEN}).status_code, 200)   # already gone


class ApnsSender(_Case):
    def _device(self, email=AMY, token=TOKEN, env="sandbox"):
        self.db.add(models.NexusApnsDevice(id=f"ad-{token[:6]}", email=email, token=token,
                                           bundle_id="com.greensglobal.nexus.beta", environment=env))
        self.db.commit()

    def _configure(self):
        pem, pub = _p8()
        os.environ.update({"APNS_KEY_ID": "KEY123ABCD", "APNS_TEAM_ID": "TEAM987XYZ", "APNS_KEY": pem})
        return pub

    def _mock_client(self, status=200, reason=""):
        seen = []

        def handler(request):
            seen.append(request)
            if status == 200:
                return httpx.Response(200)
            return httpx.Response(status, json={"reason": reason})
        return seen, mock.patch.object(apns, "make_client",
                                       side_effect=lambda: httpx.Client(transport=httpx.MockTransport(handler)))

    def test_skipped_when_unconfigured(self):
        self._device()
        self._shift(AMY)
        self._scan(START + timedelta(minutes=5))
        self.assertEqual(len(self._bells()), 1)              # the bell still rings
        self.db.expire_all()
        self.assertEqual(self.db.query(models.NexusPushOutbox).count(), 0)
        seen, patch = self._mock_client()
        with patch:
            self.assertEqual(push._send_batch(), 0)
        self.assertEqual(seen, [])
        self.assertFalse(apns.configured())

    def test_a_bell_sends_one_http2_request_to_the_iphone(self):
        pub = self._configure()
        self._device()
        self._shift(AMY)
        self._scan(START + timedelta(minutes=5))
        seen, patch = self._mock_client()
        with patch:
            self.assertEqual(push._send_batch(), 1)
        self.assertEqual(len(seen), 1)
        req = seen[0]
        self.assertEqual(req.method, "POST")
        self.assertEqual(str(req.url), f"https://api.sandbox.push.apple.com/3/device/{TOKEN}")
        self.assertEqual(req.headers["apns-topic"], "com.greensglobal.nexus.beta")
        self.assertEqual(req.headers["apns-push-type"], "alert")
        self.assertEqual(req.headers["apns-priority"], "10")
        scheme, tok = req.headers["authorization"].split(" ", 1)
        self.assertEqual(scheme, "bearer")
        self.assertEqual(jwt.get_unverified_header(tok)["kid"], "KEY123ABCD")
        claims = jwt.decode(tok, pub, algorithms=["ES256"])
        self.assertEqual(claims["iss"], "TEAM987XYZ")
        self.assertIn("iat", claims)
        self.assertEqual(json.loads(req.content), {
            "aps": {"alert": {"title": "Time to clock in",
                              "body": "Your shift started 5 minutes ago. Tap to clock in."},
                    "sound": "default", "thread-id": pr.NOTIF_IN},
            "url": "/timeclock", "type": pr.NOTIF_IN, "ref_id": REF})
        self.db.expire_all()
        [row] = self.db.query(models.NexusPushOutbox).all()
        self.assertTrue(row.sent_at)
        self.assertEqual(row.error, "")
        # nothing left to send
        with patch:
            self.assertEqual(push._send_batch(), 0)
        self.assertEqual(len(seen), 1)

    def test_provider_token_is_cached(self):
        self._configure()
        a = apns.provider_token(now=1_000_000)
        self.assertEqual(apns.provider_token(now=1_000_000 + 49 * 60), a)
        self.assertNotEqual(apns.provider_token(now=1_000_000 + 51 * 60), a)

    def test_production_host_for_a_production_device(self):
        self._configure()
        self._device(env="production")
        self.db.add(models.NexusNotification(id="n-1", type="shift", recipient=AMY, title="Shift published", priority=1,
                                             body="Your week is up.", action='{"url": "/shifts"}', ref_id="wk",
                                             created_at=_stamp(START)))
        self.db.commit()
        seen, patch = self._mock_client()
        with patch:
            push._send_batch()
        self.assertEqual(str(seen[0].url), f"https://api.push.apple.com/3/device/{TOKEN}")
        body = json.loads(seen[0].content)
        self.assertEqual((body["url"], body["type"], body["ref_id"]), ("/shifts", "shift", "wk"))

    def test_410_deletes_the_device(self):
        self._configure()
        self._device()
        self._shift(AMY)
        self._scan(START + timedelta(minutes=5))
        seen, patch = self._mock_client(status=410, reason="Unregistered")
        with patch:
            self.assertEqual(push._send_batch(), 1)
        self.assertEqual(len(seen), 1)
        self.db.expire_all()
        self.assertEqual(self.db.query(models.NexusApnsDevice).count(), 0)

    def test_bad_device_token_deletes_other_errors_keep(self):
        self._configure()
        self._device()
        self._device(token=OTHER_TOKEN)
        self.db.add(models.NexusNotification(id="n-2", type="shift", recipient=AMY, title="t", body="b", priority=1,
                                             created_at=_stamp(START)))
        self.db.commit()
        calls = []

        def handler(request):
            calls.append(request)
            if TOKEN in str(request.url):
                return httpx.Response(400, json={"reason": "BadDeviceToken"})
            return httpx.Response(500, json={"reason": "InternalServerError"})
        with mock.patch.object(apns, "make_client",
                               side_effect=lambda: httpx.Client(transport=httpx.MockTransport(handler))):
            push._send_batch()
        self.assertEqual(len(calls), 2)
        self.db.expire_all()
        [left] = self.db.query(models.NexusApnsDevice).all()
        self.assertEqual(left.token, OTHER_TOKEN)
        self.assertIn("500", left.last_error)

    def test_the_real_client_speaks_http2(self):
        client = apns.make_client()
        try:
            self.assertTrue(client._transport._pool._http2)
        finally:
            client.close()


class AutomationRegister(_Case):
    def test_the_switch_is_listed(self):
        from workflows import automations
        self.assertIn("punch_reminders", [j["key"] for j in automations.jobs()])


if __name__ == "__main__":
    unittest.main()
