"""The screen lock on a shared computer (Neil, 01/01/2027, screen_lock.py):
computers only, no PIN = no lock, the server holds it, a code before a PIN,
five tries, the person told, and no way round through signing in again.

Run alone (one file per process): python -m pytest test_screen_lock.py
"""
import base64
import json
import os
import tempfile
import time
import unittest
from datetime import datetime, timedelta, timezone
from unittest import mock

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"
os.environ["NEXUS_SKIP_AUTH"] = "true"
os.environ.setdefault("NEXUS_RATE_LIMIT", "off")

import atexit  # noqa: E402

from fastapi import HTTPException  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

import auth  # noqa: E402
import bff_session as bff  # noqa: E402
import cache  # noqa: E402
import database  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402
import screen_lock  # noqa: E402
import secret_box  # noqa: E402
import sign_in_watch  # noqa: E402
from routers import auth_bff, credvault  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)

ME = "desk@example.com"
OTHER = "other@example.com"
WINDOWS = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Safari/537.36"
MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15"
CHROMEBOOK = "Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Safari/537.36"
IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1"
IPAD = "Mozilla/5.0 (iPad; CPU OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1"
ANDROID = "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Mobile Safari/537.36"
ANDROID_TABLET = "Mozilla/5.0 (Linux; Android 14; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Safari/537.36"


@atexit.register
def _drop():
    database.engine.dispose()
    try:
        os.remove(_tmp.name)
    except OSError:
        pass


class Base(unittest.TestCase):
    def setUp(self):
        self._was = (auth.SKIP_AUTH, bff.CLIENT_SECRET, auth_bff.APP_URL)
        auth.SKIP_AUTH, bff.CLIENT_SECRET, auth_bff.APP_URL = False, "test-only-secret", "https://nexus.test"
        self.db = database.SessionLocal()
        for m in (models.ServerSession, models.NexusScreenPin, models.VaultOtpSession, models.VaultOtpChallenge,
                  models.NexusNotification, models.NexusSetting, models.TimePunch, models.NexusSignIn, models.AuditLog):
            self.db.query(m).delete(synchronize_session=False)
        self.db.query(models.NexusEmployee).execution_options(include_deleted=True).delete(synchronize_session=False)
        self.db.add(models.NexusEmployee(id="e1", first_name="Desk", last_name="Person", work_email=ME, phone="+15555550142", status="active"))
        self.db.commit()
        cache.settings_config.invalidate()
        auth._ext_cache.clear()
        self.sent = []
        self._mail = mock.patch.object(sign_in_watch, "_deliver", side_effect=lambda b: self.sent.extend(b))
        self._mail.start()

    def tearDown(self):
        self._mail.stop()
        self.db.close()
        auth.SKIP_AUTH, bff.CLIENT_SECRET, auth_bff.APP_URL = self._was

    def browser(self, ua=WINDOWS, email=ME, signed_in_ago=86400):
        """A signed-in browser: its own session, cookies and User-Agent."""
        sid, csrf = bff.create_passwordless_session(self.db, email)
        row = self.db.query(models.ServerSession).filter_by(id=sid).first()
        row.created_at = (datetime.now(timezone.utc) - timedelta(seconds=signed_in_ago)).isoformat()
        row.ua_summary, row.location = "Windows 10/11 - Chrome", "Irvine, CA"
        self.db.commit()
        c = TestClient(main.app, base_url="https://nexus.test", headers={"User-Agent": ua, "X-CSRF-Token": csrf}, follow_redirects=False)
        c.cookies.set(bff.SESSION_COOKIE, sid, domain="nexus.test", path="/")
        c.sid = sid
        return c

    def pin(self, pin="4829", email=ME):
        self.db.merge(models.NexusScreenPin(email=email, pin_enc=screen_lock._seal(pin)))
        self.db.commit()

    def row(self, c):
        self.db.expire_all()
        return self.db.query(models.ServerSession).filter_by(id=c.sid).first()

    def locked(self, ua=WINDOWS):
        self.pin()
        c = self.browser(ua)
        r = c.post("/screen-lock/lock")
        self.assertEqual(r.status_code, 200, r.text)
        return c


class ComputersOnly(Base):
    def test_phones_and_tablets_never_lock(self):
        self.pin()
        for ua in (IPHONE, IPAD, ANDROID, ANDROID_TABLET, "", "NexusiOS/202612301553 CFNetwork/3860.600.12 Darwin/25.5.0"):
            c = self.browser(ua)
            self.assertFalse(c.get("/screen-lock").json()["on"], ua)
            self.assertEqual(c.post("/screen-lock/lock").status_code, 409, ua)
            self.assertEqual(self.row(c).locked_at, "", ua)
            self.assertEqual(c.get("/roles/me").status_code, 200, ua)

    def test_computers_do(self):
        for ua in (WINDOWS, MAC, CHROMEBOOK):
            self.assertTrue(screen_lock.is_computer(ua), ua)

    def test_locking_the_computer_leaves_the_phone_alone(self):
        phone = self.browser(IPHONE)
        desk = self.locked()
        self.assertEqual(desk.get("/roles/me").status_code, 423)
        self.assertEqual(phone.get("/roles/me").status_code, 200)
        self.assertFalse(phone.get("/auth/me").json()["screenLock"]["locked"])

    def test_a_bearer_or_a_token_client_has_no_lock(self):
        auth.SKIP_AUTH = True
        r = TestClient(main.app).get("/auth/me")
        self.assertEqual(r.status_code, 200)
        self.assertIsNone(r.json()["screenLock"])


class TheLock(Base):
    def test_no_pin_no_lock(self):
        c = self.browser()
        r = c.post("/screen-lock/lock")
        self.assertEqual((r.status_code, r.json()["detail"]["code"]), (409, "no_pin"))
        self.assertEqual(c.get("/roles/me").status_code, 200)

    def test_locked_refuses_every_request_with_a_423_and_says_who_it_is(self):
        c = self.locked()
        for path in ("/roles/me", "/items", "/me/sessions", "/files/view?u=x"):
            r = c.get(path)
            self.assertEqual((r.status_code, r.json()["detail"]["code"]), (423, "screen_locked"), path)
        self.assertEqual(c.get("/roles/me", headers={"Authorization": "Bearer x"}).status_code, 423)
        me = c.get("/auth/me")
        self.assertEqual(me.status_code, 200)
        self.assertTrue(me.json()["screenLock"]["locked"])

    def test_the_right_pin_opens_it(self):
        c = self.locked()
        self.assertEqual(c.post("/screen-lock/unlock", json={"pin": "4829"}).json(), {"ok": True, "who": ME})
        self.assertEqual(c.get("/roles/me").status_code, 200)

    def test_a_pin_is_never_right_on_a_browser_that_is_not_locked(self):
        self.pin()
        for guess in ("0000", "4829"):
            r = self.browser().post("/screen-lock/unlock", json={"pin": guess})
            self.assertEqual((r.status_code, r.json()["detail"]["code"]), (409, "not_locked"))

    def test_nothing_about_the_pin_changes_while_locked(self):
        c = self.locked()
        for call in (lambda: c.put("/screen-lock/pin", json={"pin": "7391"}), lambda: c.post("/screen-lock/code", json={}),
                     lambda: c.get("/screen-lock/code"), lambda: c.put("/screen-lock/minutes", json={"minutes": None})):
            self.assertEqual(call().status_code, 423)

    def test_locking_again_does_not_give_the_tries_back(self):
        c = self.locked()
        c.post("/screen-lock/unlock", json={"pin": "0000"})
        c.post("/screen-lock/lock")
        self.assertEqual(self.row(c).lock_tries, 1)

    def test_five_wrong_pins_shut_it_and_tell_the_person_once(self):
        c = self.locked()
        left = []
        for _ in range(7):
            r = c.post("/screen-lock/unlock", json={"pin": "1357"})
            self.assertEqual(r.status_code, 400)          # never a 401: that reads as signed out
            left.append(r.json()["detail"]["triesLeft"])
        self.assertEqual(left, [4, 3, 2, 1, 0, 0, 0])
        r = c.post("/screen-lock/unlock", json={"pin": "4829"})   # the right one no longer opens it
        self.assertEqual(r.json()["detail"]["code"], "screen_lock_out")
        bells = self.db.query(models.NexusNotification).filter_by(recipient=ME).all()
        self.assertEqual([b.title for b in bells], ["Someone Tried to Unlock Your Nexus"])
        self.assertIn("Windows 10/11 - Chrome", bells[0].body)
        self.assertNotIn("Irvine, CA", bells[0].body)       # where it signed in, maybe weeks ago, is not where it is
        self.assertNotIn(c.sid, bells[0].body + bells[0].ref_id)
        self.assertEqual(len(self.sent), 1)
        self.assertIn("5 wrong PINs", self.sent[0][2])
        self.assertEqual(c.get("/screen-lock").json()["waiting"], 0)     # the alert is not "a new notification"

    def _tries(self, n):
        self.db.merge(models.NexusSetting(key="security_config", value=json.dumps({"screenLockTries": n})))
        self.db.commit()
        cache.settings_config.invalidate()

    def test_a_limit_changed_meanwhile_changes_nothing_for_who_is_locked(self):
        c = self.locked()
        for _ in range(3):
            c.post("/screen-lock/unlock", json={"pin": "1357"})
        self._tries(3)                                       # lowered: the right PIN still opens it
        self.assertEqual(c.post("/screen-lock/unlock", json={"pin": "4829"}).status_code, 200)
        c.post("/screen-lock/lock")
        for _ in range(3):
            c.post("/screen-lock/unlock", json={"pin": "1357"})
        self._tries(10)                                      # raised: shut is shut
        self.assertEqual(c.post("/screen-lock/unlock", json={"pin": "4829"}).status_code, 400)

    def _gone(self, c, hours, ready=True):
        row = self.row(c)
        row.last_seen = (datetime.now(timezone.utc) - timedelta(hours=hours)).isoformat()
        row.lock_ready = int(ready)
        self.db.commit()

    def test_with_no_page_open_the_next_request_finds_it_locked(self):
        self.pin()
        c = self.browser()
        c.post("/screen-lock/ready")
        self.assertEqual(self.row(c).lock_ready, 1)
        self._gone(c, 9)
        self.assertEqual(c.get("/files/view?u=x").status_code, 423)
        at = datetime.fromisoformat(self.row(c).locked_at)
        self.assertAlmostEqual((datetime.now(timezone.utc) - at).total_seconds() / 3600, 8, delta=0.1)   # an hour after they left

    def test_but_never_a_device_its_page_did_not_call_a_computer(self):
        self.pin()
        for ua, ready in ((MAC, False), (IPHONE, True), (IPAD, True)):       # an iPad can call itself a Mac
            c = self.browser(ua)
            c.post("/screen-lock/ready") if ready else None
            self._gone(c, 9, ready=bool(self.row(c).lock_ready))
            self.assertEqual(c.get("/roles/me").status_code, 200, ua)

    def test_somebody_working_with_a_five_minute_limit_never_meets_it(self):
        self.pin()
        c = self.browser()
        c.put("/screen-lock/minutes", json={"minutes": 5})
        for ago in (290, 301, 420):                          # "seen now" is written at most every 300 seconds
            self._gone(c, ago / 3600)
            self.assertEqual(c.get("/roles/me").status_code, 200, ago)
        self._gone(c, 11 / 60)
        self.assertEqual(c.get("/roles/me").status_code, 423)

    def test_a_failure_to_check_the_hour_never_signs_anybody_out(self):
        self.pin()
        c = self.browser()
        self._gone(c, 9)
        with mock.patch.object(screen_lock, "pin_row", side_effect=RuntimeError("no")):
            self.assertEqual(c.get("/roles/me").status_code, 200)

    def test_gone_less_than_the_hour_or_without_a_pin_is_open(self):
        c = self.browser()
        self._gone(c, 9)
        self.assertEqual(c.get("/roles/me").status_code, 200)
        self.pin()
        self._gone(c, 0.9)
        self.assertEqual(c.get("/roles/me").status_code, 200)

    def test_off_in_settings_means_off(self):
        self.pin()
        self.db.add(models.NexusSetting(key="security_config", value=json.dumps({"screenLock": False})))
        self.db.commit()
        cache.settings_config.invalidate()
        c = self.browser()
        self.assertFalse(c.get("/screen-lock").json()["on"])
        self.assertEqual(c.post("/screen-lock/lock").status_code, 409)

    def test_signed_out_is_a_401(self):
        self.assertEqual(TestClient(main.app).get("/screen-lock").status_code, 401)

    def test_an_hour_and_a_shorter_time_of_ones_own(self):
        self.pin()
        c = self.browser()
        s = c.get("/screen-lock").json()
        self.assertEqual((s["minutes"], s["maxMinutes"], s["choices"]), (60, 60, [5, 10, 15, 30]))
        self.assertEqual(c.put("/screen-lock/minutes", json={"minutes": 15}).json()["minutes"], 15)
        self.assertEqual(c.put("/screen-lock/minutes", json={"minutes": 120}).json()["minutes"], 60)   # never longer
        self.assertEqual(c.put("/screen-lock/minutes", json={"minutes": 7}).status_code, 400)
        self.assertEqual(c.put("/screen-lock/minutes", json={"minutes": None}).json()["minutes"], 60)


class SettingThePin(Base):
    def _code(self, c, channel="email"):
        with mock.patch.object(credvault, "_ON_AZURE", False):
            r = c.post("/screen-lock/code", json={"channel": channel})
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()

    def test_a_code_first(self):
        c = self.browser()
        self.assertTrue(c.get("/screen-lock/code").json()["needed"])
        r = c.put("/screen-lock/pin", json={"pin": "4829"})
        self.assertEqual((r.status_code, r.json()["detail"]["code"]), (403, "screen_pin_code_required"))
        code = self._code(c)
        self.assertEqual(c.post("/screen-lock/code/check", json={"challengeId": code["challengeId"], "code": "x"}).status_code, 400)
        self.assertEqual(c.post("/screen-lock/code/check", json={"challengeId": code["challengeId"], "code": code["devCode"]}).status_code, 200)
        self.assertTrue(c.put("/screen-lock/pin", json={"pin": "4829"}).json()["pinSet"])
        self.assertEqual(c.put("/screen-lock/pin", json={"pin": "7391"}).status_code, 403)   # one code, one PIN
        kept = self.db.query(models.NexusScreenPin).one().pin_enc
        self.assertNotIn("4829", kept + secret_box.decrypt(kept))

    def test_a_text_goes_to_the_phone_on_file(self):
        c = self.browser()
        self.assertTrue(self._code(c, "sms")["target"].endswith("0142"))

    def test_no_phone_on_file_still_has_email(self):
        self.db.query(models.NexusEmployee).filter_by(work_email=ME).update({"phone": None})
        self.db.commit()
        w = self.browser().get("/screen-lock/code").json()
        self.assertEqual((w["sms"]["available"], w["email"]["available"]), (False, True))

    def test_this_code_does_not_open_passwords(self):
        c = self.browser()
        code = self._code(c)
        c.post("/screen-lock/code/check", json={"challengeId": code["challengeId"], "code": code["devCode"]})
        with self.assertRaises(HTTPException):
            credvault.require_vault_otp({"email": ME}, self.db)

    def test_right_after_signing_in_a_first_pin_needs_no_code_but_a_change_does(self):
        c = self.browser(signed_in_ago=30)
        self.assertFalse(c.get("/screen-lock/code").json()["needed"])
        self.assertEqual(c.put("/screen-lock/pin", json={"pin": "4829"}).status_code, 200)
        self.assertEqual(c.put("/screen-lock/pin", json={"pin": "7391"}).status_code, 403)

    def test_easy_ones_and_wrong_shapes(self):
        c = self.browser(signed_in_ago=30)
        for bad in ("1111", "1234", "4321", "0987", "1212", "1122", "1987", "2024", "2580", "123", "12345", "12a4", "", "１２３５"):
            self.assertEqual(c.put("/screen-lock/pin", json={"pin": bad}).status_code, 400, bad)
        self.assertEqual(c.put("/screen-lock/pin", json={"pin": "4829"}).status_code, 200)

    def test_acting_as_someone_never_touches_their_pin(self):
        c = self.browser(signed_in_ago=30)
        c.headers["X-Act-As-Session"] = "anything"
        c.put("/screen-lock/pin", json={"pin": "4829"})
        self.assertEqual([r.email for r in self.db.query(models.NexusScreenPin).all()], [ME])


class SigningInAgain(Base):
    def _token(self, email=ME, auth_time=None):
        claims = {"email": email, "preferred_username": email, **({"auth_time": auth_time} if auth_time else {})}
        return {"id_token": "h." + base64.urlsafe_b64encode(json.dumps(claims).encode()).decode().rstrip("=") + ".s",
                "access_token": "a", "refresh_token": "r", "expires_in": 3600}

    def _second(self, c, done, **token):
        """Sent back to type the password: the address we give, then the callback."""
        self.assertIn("/api/auth/login?again=1", done.headers["location"])
        self.assertNotIn("%40", done.headers["location"])                # nobody's address in a web address
        r = c.get("/auth/login", params={"again": 1})
        saved = json.loads(secret_box.decrypt(r.cookies.get(bff.LOGIN_COOKIE).strip('"')))
        with mock.patch.object(bff, "exchange_code", return_value=self._token(**token)):
            return r.headers["location"], c.get("/auth/callback", params={"code": "x", "state": saved["s"]})

    def _round(self, c, **token):
        """Login then callback, with the cookies a browser would carry."""
        r = c.get("/auth/login")
        self.assertEqual(r.status_code, 302, r.text)
        saved = json.loads(secret_box.decrypt(r.cookies.get(bff.LOGIN_COOKIE).strip('"')))
        with mock.patch.object(bff, "exchange_code", return_value=self._token(**token)):
            return r.headers["location"], c.get("/auth/callback", params={"code": "x", "state": saved["s"]})

    def test_a_locked_browser_must_type_the_password(self):
        where, done = self._round(self.locked(), auth_time=time.time())
        self.assertIn("prompt=login", where)
        self.assertNotIn("auth_error", done.headers["location"])

    def test_an_old_microsoft_sign_in_does_not_pass(self):
        c = self.locked()
        _, done = self._round(c, auth_time=time.time() - 7200)
        self.assertIn("auth_error", done.headers["location"])
        self.assertTrue(self.row(c).locked_at)

    def _old(self):
        return time.time() - 7200

    def test_signing_out_of_the_lock_does_not_walk_past_it(self):
        c = self.locked()
        c.get("/auth/logout")
        where, done = self._round(c, auth_time=self._old())
        where, done = self._second(c, done, auth_time=self._old())
        self.assertIn("prompt=login", where)
        self.assertIn("auth_error", done.headers["location"])

    def test_nor_do_cleared_cookies_or_another_browser_on_a_computer(self):
        self.locked()
        other = self._fresh(CHROMEBOOK)
        _, done = self._round(other, auth_time=self._old())
        _, done = self._second(other, done, auth_time=time.time())
        self.assertIn("nexus.test/", done.headers["location"])
        self.assertIn(bff.SESSION_COOKIE, done.cookies)

    def test_nor_does_somebody_else_signing_in_first(self):
        c = self.locked()
        _, done = self._round(c, email=OTHER, auth_time=time.time())
        self.assertIn(bff.SESSION_COOKIE, done.cookies)                   # they may use the computer
        _, done = self._round(c, auth_time=self._old())                   # and the first person's name is one click
        self.assertNotIn(bff.SESSION_COOKIE, done.cookies)
        self._second(c, done, auth_time=self._old())

    def test_nor_does_signing_that_computer_out_from_a_phone(self):
        c = self.locked()
        phone = self.browser(IPHONE)
        self.assertEqual(len(phone.get("/me/sessions").json()["sessions"]), 2)
        phone.post("/me/sessions/others")
        self.assertEqual(c.get("/roles/me").status_code, 401)
        self.assertEqual(len(phone.get("/me/sessions").json()["sessions"]), 1)
        where, done = self._round(c, auth_time=self._old())
        self.assertIn("prompt=login", where)
        self.assertNotIn(bff.SESSION_COOKIE, done.cookies)

    def test_a_phone_signs_in_as_ever_while_the_desk_is_locked(self):
        self.locked()
        for ua in (IPHONE, IPAD, ANDROID, ANDROID_TABLET):
            phone = TestClient(main.app, base_url="https://nexus.test", headers={"User-Agent": ua}, follow_redirects=False)
            where, done = self._round(phone, auth_time=self._old())
            self.assertIn("prompt=select_account", where)
            self.assertIn(bff.SESSION_COOKIE, done.cookies, ua)

    def _fresh(self, ua):
        return TestClient(main.app, base_url="https://nexus.test", headers={"User-Agent": ua}, follow_redirects=False)

    def test_an_ipad_that_calls_itself_a_mac_is_not_asked_while_a_windows_desk_is_locked(self):
        c = self.locked()
        _, done = self._round(self._fresh(MAC), auth_time=self._old())
        self.assertIn(bff.SESSION_COOKIE, done.cookies)
        row = self.row(c)
        row.ua_summary = "macOS - Chrome"                                  # the locked computer is a Mac: it might be this one
        self.db.commit()
        _, done = self._round(self._fresh(MAC), auth_time=self._old())
        self.assertNotIn(bff.SESSION_COOKIE, done.cookies)

    def test_a_computer_left_with_no_page_open_counts_before_anything_asked(self):
        self.pin()
        c = self.browser()
        row = self.row(c)
        row.last_seen, row.lock_ready = (datetime.now(timezone.utc) - timedelta(hours=1, minutes=30)).isoformat(), 1
        self.db.commit()
        _, done = self._round(self._fresh(WINDOWS), auth_time=self._old())
        self.assertIn("again=1", done.headers["location"])

    def test_turning_the_lock_off_lets_everybody_sign_in(self):
        self.locked()
        self.db.add(models.NexusSetting(key="security_config", value=json.dumps({"screenLock": False})))
        self.db.commit()
        cache.settings_config.invalidate()
        _, done = self._round(self._fresh(WINDOWS), auth_time=self._old())
        self.assertIn(bff.SESSION_COOKIE, done.cookies)

    def test_a_token_without_the_time_is_asked_once_and_let_in(self):
        c = self.locked()
        _, done = self._round(c)
        self.assertIn(bff.SESSION_COOKIE, done.cookies)

    def test_login_still_goes_to_microsoft_when_the_database_does_not_answer(self):
        c = self.browser()
        with mock.patch.object(screen_lock, "locked_session", side_effect=RuntimeError("down")):
            r = c.get("/auth/login")
        self.assertEqual(r.status_code, 302)

    def test_the_new_sign_in_replaces_the_locked_one_and_may_pick_a_new_pin(self):
        c = self.locked()
        c.post("/screen-lock/unlock", json={"pin": "1357"})
        old = c.sid
        _, done = self._round(c, auth_time=time.time())
        new = done.cookies.get(bff.SESSION_COOKIE)
        self.db.expire_all()
        self.assertIsNone(self.db.query(models.ServerSession).filter_by(id=old).first())
        fresh = self.db.query(models.ServerSession).filter_by(id=new).first()
        self.assertEqual(fresh.locked_at, "")
        self.assertEqual(screen_lock.state(self.db, fresh, WINDOWS)["resetPin"], {"wrongTries": 1})
        self.assertTrue(screen_lock.verified(self.db, fresh))

    def test_somebody_else_signing_in_gets_nothing_from_it(self):
        c = self.locked()
        _, done = self._round(c, email=OTHER, auth_time=time.time())
        fresh = self.db.query(models.ServerSession).filter_by(id=done.cookies.get(bff.SESSION_COOKIE)).first()
        self.assertEqual((fresh.user_email, fresh.pin_reset_at or ""), (OTHER, ""))

    def test_an_ordinary_sign_in_is_as_before(self):
        where, done = self._round(self.browser(), auth_time=time.time() - 7200)
        self.assertIn("prompt=select_account", where)
        self.assertNotIn("auth_error", done.headers["location"])

    def test_after_the_pin_the_next_sign_in_is_ordinary(self):
        c = self.locked()
        c.post("/screen-lock/unlock", json={"pin": "4829"})
        self.assertIn("prompt=select_account", self._round(c)[0])


class WhatItShows(Base):
    def _punch(self, kind, minutes_ago, pid):
        at = datetime.now(timezone.utc) - timedelta(minutes=minutes_ago)
        self.db.add(models.TimePunch(id=pid, employee_email=ME, kind=kind, at=at.strftime("%Y-%m-%dT%H:%M:%S"), local_date="2027-01-01", voided=0))
        self.db.commit()

    def test_the_clock(self):
        c = self.locked()
        clock = lambda: c.get("/screen-lock").json()["clock"]  # noqa: E731
        self.assertEqual(clock()["state"], "out")
        self._punch("in", 300, "a")
        self._punch("break_start", 120, "b")
        self.assertEqual((clock()["state"], clock()["minutes"]), ("break", 120))
        self._punch("break_end", 90, "c")
        self.assertEqual((clock()["state"], clock()["minutes"]), ("in", 270))
        self._punch("out", 10, "d")
        self.assertEqual(clock()["state"], "out")

    def test_nothing_for_someone_who_keeps_no_time(self):
        self.db.query(models.NexusEmployee).filter_by(work_email=ME).update({"time_tracking_exempt": True})
        self.db.commit()
        self.assertIsNone(self.locked().get("/screen-lock").json()["clock"])

    def test_only_a_count_of_what_rang_since(self):
        def bell(i, at):
            self.db.add(models.NexusNotification(id=i, type="custom_alert", recipient=ME, title="Secret", body="Secret", created_at=at))
        bell("old", (datetime.now(timezone.utc) - timedelta(hours=1)).isoformat())
        self.db.commit()
        c = self.locked()
        for i in ("n1", "n2"):
            bell(i, datetime.now(timezone.utc).isoformat())
        self.db.commit()
        r = c.get("/screen-lock")
        self.assertEqual(r.json()["waiting"], 2)
        self.assertNotIn("Secret", r.text)


if __name__ == "__main__":
    unittest.main()
