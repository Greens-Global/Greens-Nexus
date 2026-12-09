"""One-time codes and passwords hold under parallel requests (12/09/2026).

Every wrong-code counter is ONE conditional write before the compare, a
right code is consumed with a conditional write (one use), and every send
claims its row before it goes out - so a burst can neither overshoot the
5-try burn nor send more codes than the caps. Covers the guest sign-in
(external_auth), Nexus Sign codes (sign_otp), PFS file codes (pfs_access),
the Passwords codes (credvault, vault_share's claim) and the Personal Vault
password lockout. Threads run against a file-backed SQLite.

Runs on its own temporary database, one file per process:

    python -m pytest test_otp_attempt_atomic.py
"""
import os
import secrets
import tempfile
import threading
import unittest
import uuid
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest import mock

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")
os.environ.setdefault("NEXUS_RATE_LIMIT", "off")

from fastapi import BackgroundTasks, HTTPException  # noqa: E402

import database  # noqa: E402
import graph_mail  # noqa: E402
import bff_session  # noqa: E402
import models  # noqa: E402
import sentdm  # noqa: E402
import routers.credvault as CV  # noqa: E402
import routers.external_auth as EA  # noqa: E402
import routers.pfs_access as PA  # noqa: E402
from services import sign_otp  # noqa: E402

assert os.path.abspath(database.engine.url.database or "") == os.path.abspath(_tmp_db.name)
models.Base.metadata.create_all(bind=database.engine)

GUEST = "otp.atomic.guest@buildco.example"
STAFF = "otp.atomic.staff@greensglobal.com"


def _iso(dt=None):
    return (dt or datetime.now(timezone.utc)).isoformat()


def _burst(n, fn):
    """Run fn(i) on n threads released together; returns the results (an
    exception is returned in place of a result)."""
    gate = threading.Barrier(n)
    out = [None] * n

    def run(i):
        gate.wait()
        try:
            out[i] = fn(i)
        except Exception as e:      # noqa: BLE001 - collected for the asserts
            out[i] = e
    threads = [threading.Thread(target=run, args=(i,)) for i in range(n)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(60)
    return out


class _Req:
    """Just enough of a Request for the routes called directly."""
    def __init__(self, headers=None, host="203.0.113.9"):
        self.headers = {k.lower(): v for k, v in (headers or {}).items()}
        self.client = SimpleNamespace(host=host)
        self.cookies = {}


class _Db(unittest.TestCase):
    def setUp(self):
        self.db = database.SessionLocal()
        for t in (models.ExternalLoginCode, models.HrSignOtpChallenge, models.PfsAccessChallenge,
                  models.PfsAccessLog, models.VaultOtpChallenge, models.VaultAccessLog,
                  models.VaultPersonalAuth, models.VaultPersonalUnlockSession, models.NexusEmployee,
                  models.AuditLog):
            self.db.query(t).delete()
        self.db.commit()

    def tearDown(self):
        self.db.close()

    def _with_db(self, fn):
        db = database.SessionLocal()
        try:
            return fn(db)
        finally:
            db.close()


# ── guest sign-in (external_auth) ─────────────────────────────────────────────
class GuestCodeTests(_Db):
    def _code_row(self, code="123456", purpose="login", attempts=0):
        rid = str(uuid.uuid4())
        self.db.add(models.ExternalLoginCode(
            id=rid, email=GUEST, code_hash=EA._hash_code(code), purpose=purpose, channel="email",
            expires_at=_iso(datetime.now(timezone.utc) + timedelta(minutes=10)), attempts=attempts,
            created_ip="", consumed_at="", created_at=_iso()))
        self.db.commit()
        return rid

    def _row(self, rid):
        self.db.expire_all()
        return self.db.get(models.ExternalLoginCode, rid)

    def test_counter_is_the_database_not_the_read(self):
        # Parallel wrong guesses already used every try after this request read
        # the row: even the RIGHT code is refused, never compared against a
        # stale count of 0.
        rid = self._code_row(attempts=EA._sec.get("guestMaxAttempts", self.db))
        out = self._with_db(lambda db: EA._verify_code(db, GUEST, "login", "123456", ""))
        self.assertIsNot(out, True)
        self.assertEqual(self._row(rid).attempts, EA._sec.get("guestMaxAttempts", self.db))

    def test_parallel_wrong_guesses_cannot_overshoot(self):
        rid = self._code_row()
        cap = EA._sec.get("guestMaxAttempts", self.db)
        compared = []
        real = EA._code_matches

        def counting(code, stored):
            compared.append(code)
            return real(code, stored)
        with mock.patch.object(EA, "_code_matches", side_effect=counting):
            out = _burst(20, lambda i: self._with_db(
                lambda db: EA._verify_code(db, GUEST, "login", f"{900000 + i:06d}", "")))
        self.assertFalse(any(o is True for o in out))
        self.assertFalse([o for o in out if isinstance(o, Exception)])
        self.assertLessEqual(len(compared), cap)
        row = self._row(rid)
        self.assertEqual(row.attempts, cap)
        self.assertTrue(row.consumed_at)            # dead, and the lockout window runs
        self.assertTrue(EA._locked_out(self.db, GUEST))

    def test_right_code_works_once_even_at_once(self):
        self._code_row()
        out = _burst(6, lambda i: self._with_db(lambda db: EA._verify_code(db, GUEST, "login", "123456", "")))
        self.assertEqual(sum(1 for o in out if o is True), 1, out)
        again = self._with_db(lambda db: EA._verify_code(db, GUEST, "login", "123456", ""))
        self.assertIsNot(again, True)

    def test_lockout_after_max(self):
        self._code_row()
        cap = EA._sec.get("guestMaxAttempts", self.db)
        codes = [self._with_db(lambda db: EA._verify_code(db, GUEST, "login", "000000", "")).status_code
                 for _ in range(cap)]
        self.assertEqual(codes[-1], 429)
        self.assertEqual(set(codes[:-1]), {400})
        out = self._with_db(lambda db: EA._verify_code(db, GUEST, "login", "123456", ""))
        self.assertEqual(out.status_code, 429)

    def test_send_burst_sends_one_code(self):
        sent = _burst(15, lambda i: self._with_db(
            lambda db: EA._issue_code(db, GUEST, "login", "email", "198.51.100.7", limited=True)))
        # At most one goes out (requests that lose the race are refused too,
        # never sent), and a refused request leaves no row behind.
        n = sum(1 for c in sent if isinstance(c, str))
        self.assertLessEqual(n, 1, sent)
        rows = self.db.query(models.ExternalLoginCode).filter(models.ExternalLoginCode.email == GUEST).count()
        self.assertEqual(rows, n)

    def test_hourly_cap_holds_under_burst(self):
        per_hour = EA._sec.get("guestRequestsPerHour", self.db)
        old = _iso(datetime.now(timezone.utc) - timedelta(minutes=5))
        for _ in range(per_hour - 1):
            self.db.add(models.ExternalLoginCode(
                id=str(uuid.uuid4()), email=GUEST, code_hash="x$y", purpose="login", channel="email",
                expires_at=old, attempts=0, created_ip="", consumed_at=old, created_at=old))
        self.db.commit()
        sent = _burst(10, lambda i: self._with_db(
            lambda db: EA._issue_code(db, GUEST, "login", "email", "", limited=True)))
        self.assertLessEqual(sum(1 for c in sent if isinstance(c, str)), 1)

    def test_client_ip_is_not_the_first_forwarded_hop(self):
        r = _Req({"x-forwarded-for": "1.2.3.4, 198.51.100.20"}, host="10.0.0.1")
        self.assertNotEqual(EA._client_ip(r), "1.2.3.4")
        self.assertNotEqual(PA._ip(r), "1.2.3.4")

    def _invite(self, phone, verified):
        self.db.add(models.NexusEmployee(
            id=str(uuid.uuid4()), work_email=GUEST, first_name="Pat", last_name="Partner",
            identity_type="guest", status="active", phone=phone,
            phone_verified_at=_iso() if verified else ""))
        token = secrets.token_urlsafe(48)
        self.db.add(models.ExternalLoginCode(
            id=str(uuid.uuid4()), email=GUEST, code_hash=EA._hash_token(token), purpose="invite",
            channel="email", expires_at=_iso(datetime.now(timezone.utc) + timedelta(days=7)), attempts=0,
            created_ip="", consumed_at="", created_at=_iso()))
        self.db.commit()
        return token

    def _phone(self):
        self.db.expire_all()
        return self.db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email == GUEST).first().phone

    def test_invite_cannot_replace_a_verified_phone(self):
        token = self._invite("+15550000001", verified=True)
        with mock.patch.object(sentdm, "send_code", return_value=(True, "")) as sms:
            r = EA.activate_send_code(EA.ActivateSendIn(token=token, phone="+15559999999"), _Req())
        self.assertEqual(r.status_code, 409)
        self.assertEqual(self._phone(), "+15550000001")
        sms.assert_not_called()

    def test_invite_may_set_an_unverified_phone(self):
        token = self._invite("", verified=False)
        with mock.patch.object(sentdm, "send_code", return_value=(True, "")) as sms:
            r = EA.activate_send_code(EA.ActivateSendIn(token=token, phone="+15559999999"), _Req())
        self.assertEqual(r["channel"], "sms")
        self.assertEqual(self._phone(), "+15559999999")
        self.assertEqual(sms.call_count, 1)

    def test_invite_send_burst_texts_once(self):
        token = self._invite("", verified=False)
        with mock.patch.object(sentdm, "send_code", return_value=(True, "")) as sms:
            _burst(10, lambda i: EA.activate_send_code(
                EA.ActivateSendIn(token=token, phone="+15559999999"), _Req()))
        self.assertLessEqual(sms.call_count, 1)


# ── Nexus Sign (sign_otp) ─────────────────────────────────────────────────────
class SignCodeTests(_Db):
    def _challenge(self, code="246810"):
        cid = str(uuid.uuid4())
        self.party = SimpleNamespace(id="party-" + cid[:8])
        self.db.add(models.HrSignOtpChallenge(
            id=cid, request_id="req-1", party_id=self.party.id, channel="email", target="s@example.com",
            code_hash=sign_otp._hash_code(cid, code), attempts=0, consumed_at="",
            expires_at=_iso(datetime.now(timezone.utc) + timedelta(minutes=10)), created_at=_iso()))
        self.db.commit()
        return cid

    def _verify(self, code):
        def run(db):
            row = sign_otp.verify_code(db, None, self.party, code)
            db.commit()
            return row.id
        return self._with_db(run)

    def test_parallel_wrong_codes_cannot_overshoot(self):
        cid = self._challenge()
        compared = []
        real = sign_otp._hash_code

        def counting(c, code):
            compared.append(code)
            return real(c, code)
        with mock.patch.object(sign_otp, "_hash_code", side_effect=counting):
            out = _burst(20, lambda i: self._verify(f"{100000 + i:06d}"))
        self.assertTrue(all(isinstance(o, HTTPException) for o in out), out)
        self.assertLessEqual(len(compared), sign_otp.MAX_ATTEMPTS)
        self.db.expire_all()
        self.assertEqual(self.db.get(models.HrSignOtpChallenge, cid).attempts, sign_otp.MAX_ATTEMPTS)
        with self.assertRaises(HTTPException) as e:
            self._verify("246810")
        self.assertEqual(e.exception.status_code, 429)

    def test_right_code_works_once(self):
        cid = self._challenge()
        out = _burst(6, lambda i: self._verify("246810"))
        self.assertEqual(sum(1 for o in out if o == cid), 1, out)
        with self.assertRaises(HTTPException):
            self._verify("246810")

    def test_code_is_not_in_the_subject(self):
        with mock.patch.object(graph_mail, "graph_configured", return_value=True), \
                mock.patch.object(graph_mail, "send_mail") as send:
            sign_otp._send_email("s@example.com", "135791", "Offer Letter", "Pat")
        kw = send.call_args.kwargs
        self.assertNotIn("135791", kw["subject"])
        self.assertIn("135791", kw["html"])

    def _party(self):
        return SimpleNamespace(id="party-send", email="s@example.com", phone="")

    def _request(self, party):
        req = SimpleNamespace(id="req-1", created_by="pat.sender@greensglobal.com", title="Offer Letter")
        return self._with_db(lambda db: sign_otp.request_code(db, req, party, "email"))

    def test_send_burst_sends_one_code(self):
        party, sent = self._party(), []
        with mock.patch.object(sign_otp, "_send_email", side_effect=lambda *a: sent.append(a) or ""):
            _burst(12, lambda i: self._request(party))
        self.assertLessEqual(len(sent), 1)
        rows = self.db.query(models.HrSignOtpChallenge).filter(models.HrSignOtpChallenge.party_id == party.id).count()
        self.assertEqual(rows, len(sent))      # a refused request leaves no row

    def test_failed_send_keeps_nothing(self):
        party = self._party()
        with mock.patch.object(sign_otp, "_send_email", side_effect=HTTPException(502, "down")):
            with self.assertRaises(HTTPException):
                self._request(party)
        self.assertEqual(self.db.query(models.HrSignOtpChallenge).count(), 0)
        with mock.patch.object(sign_otp, "_send_email", return_value=""):
            self.assertEqual(self._request(party)["channel"], "email")     # and asking again works at once

    def test_right_code_does_not_commit_the_callers_transaction(self):
        # Sign Once holds its packet row FOR UPDATE across verify_code: the
        # success path must leave the commit (and the lock) to the route.
        cid = self._challenge()
        db = database.SessionLocal()
        try:
            with mock.patch.object(db, "commit", wraps=db.commit) as commit:
                row = sign_otp.verify_code(db, None, self.party, "246810")
                self.assertEqual(row.id, cid)
                commit.assert_not_called()
            db.commit()
        finally:
            db.close()


# ── PFS file codes (pfs_access) ───────────────────────────────────────────────
class PfsCodeTests(_Db):
    def setUp(self):
        super().setUp()
        self._p = [mock.patch.object(PA, "check_file", return_value=None),
                   mock.patch.object(PA, "_profile", return_value=SimpleNamespace(name="File")),
                   mock.patch.object(PA, "notify_borrowers", return_value=None)]
        for p in self._p:
            p.start()

    def tearDown(self):
        for p in self._p:
            p.stop()
        super().tearDown()

    def _challenge(self, code="975310"):
        cid = str(uuid.uuid4())
        req = _Req({PA.SESSION_HEADER: "tab-x"})
        self.db.add(models.PfsAccessChallenge(
            id=cid, profile_id="pfs-1", email=STAFF, session_hash=PA.session_hash(req),
            code_hash=PA._hash_code(cid, code), attempts=0, created_at=_iso(),
            expires_at=_iso(datetime.now(timezone.utc) + timedelta(minutes=10)), consumed_at="",
            granted_until="", target=STAFF))
        self.db.commit()
        return cid

    def _verify(self, code):
        req = _Req({PA.SESSION_HEADER: "tab-x"})
        return self._with_db(lambda db: PA.verify("pfs-1", PA.VerifyBody(code=code), req, BackgroundTasks(),
                                                  {"email": STAFF}, db))

    def test_parallel_wrong_codes_cannot_overshoot(self):
        cid = self._challenge()
        out = _burst(20, lambda i: self._verify(f"{200000 + i:06d}"))
        self.assertTrue(all(isinstance(o, HTTPException) for o in out), out)
        failed = self.db.query(models.PfsAccessLog).filter(models.PfsAccessLog.action == "failed").count()
        self.assertLessEqual(failed, PA.MAX_ATTEMPTS)
        self.db.expire_all()
        self.assertEqual(self.db.get(models.PfsAccessChallenge, cid).attempts, PA.MAX_ATTEMPTS)
        with self.assertRaises(HTTPException) as e:
            self._verify("975310")
        self.assertEqual(e.exception.status_code, 429)

    def test_send_burst_sends_one_code(self):
        sent = []
        req = _Req({PA.SESSION_HEADER: "tab-x"})
        with mock.patch.object(PA, "_deliver_code", side_effect=lambda *a: sent.append(a)):
            _burst(12, lambda i: self._with_db(lambda db: PA.request_code("pfs-1", req, {"email": STAFF}, db)))
        self.assertLessEqual(len(sent), 1)
        self.assertEqual(self.db.query(models.PfsAccessChallenge).count(), len(sent))

    def test_hourly_cap_holds_under_burst(self):
        old = _iso(datetime.now(timezone.utc) - timedelta(minutes=5))
        for _ in range(PA.MAX_CODES_PER_HOUR - 1):
            self.db.add(models.PfsAccessChallenge(id=str(uuid.uuid4()), profile_id="pfs-1", email=STAFF, code_hash="x",
                                                  attempts=0, created_at=old, expires_at=old, consumed_at="",
                                                  granted_until="", target=STAFF))
        self.db.commit()
        sent = []
        req = _Req({PA.SESSION_HEADER: "tab-x"})
        with mock.patch.object(PA, "_deliver_code", side_effect=lambda *a: sent.append(a)):
            _burst(10, lambda i: self._with_db(lambda db: PA.request_code("pfs-1", req, {"email": STAFF}, db)))
        self.assertLessEqual(len(sent), 1)
        self.assertLessEqual(self.db.query(models.PfsAccessChallenge).count(), PA.MAX_CODES_PER_HOUR)

    def test_right_code_opens_once(self):
        self._challenge()
        out = _burst(6, lambda i: self._verify("975310"))
        self.assertEqual(sum(1 for o in out if isinstance(o, dict)), 1, out)
        with self.assertRaises(HTTPException):
            self._verify("975310")


# ── Passwords codes (credvault / vault_share claim) ──────────────────────────
class VaultCodeTests(_Db):
    def test_burst_sends_one_code(self):
        sent = []
        with mock.patch.object(CV, "_send_email_otp", side_effect=lambda to, code: sent.append(code) or ""):
            _burst(15, lambda i: self._with_db(
                lambda db: CV._create_otp_challenge(db, STAFF, "reveal_share", "email")))
        self.assertLessEqual(len(sent), 1)
        self.assertEqual(self.db.query(models.VaultOtpChallenge).count(), len(sent))

    def test_hourly_cap_holds_under_burst(self):
        old = _iso(datetime.now(timezone.utc) - timedelta(minutes=5))
        for _ in range(CV.CODES_PER_HOUR - 1):
            self.db.add(models.VaultOtpChallenge(id=str(uuid.uuid4()), email=STAFF, purpose="reveal_share",
                                                 channel="email", code_hash="x", attempts=0, consumed_at=old,
                                                 expires_at=old, created_at=old))
        self.db.commit()
        sent = []
        with mock.patch.object(CV, "_send_email_otp", side_effect=lambda to, code: sent.append(code) or ""):
            _burst(10, lambda i: self._with_db(
                lambda db: CV._create_otp_challenge(db, STAFF, "reveal_share", "email")))
        self.assertLessEqual(len(sent), 1)
        hour = self.db.query(models.VaultOtpChallenge).filter(models.VaultOtpChallenge.email == STAFF).count()
        self.assertLessEqual(hour, CV.CODES_PER_HOUR)

    def test_failed_send_counts_but_never_verifies(self):
        codes = []

        def boom(to, code):
            codes.append(code)
            raise HTTPException(502, "down")
        with mock.patch.object(CV, "_send_email_otp", side_effect=boom):
            with self.assertRaises(HTTPException):
                self._with_db(lambda db: CV._create_otp_challenge(db, STAFF, "reveal_share", "email"))
        row = self.db.query(models.VaultOtpChallenge).one()
        self.assertTrue(row.consumed_at)
        with self.assertRaises(HTTPException):
            self._with_db(lambda db: CV._consume_otp_challenge(db, row.id, STAFF, "reveal_share", codes[0]))

    def test_outside_share_claim_reads_every_recent_row(self):
        key = "ext:share-1"
        recent = _iso(datetime.now(timezone.utc) - timedelta(seconds=5))
        self.db.add(models.VaultOtpChallenge(id=str(uuid.uuid4()), email=key, purpose="external_share",
                                             channel="email", code_hash="x", attempts=0, consumed_at=recent,
                                             expires_at=recent, created_at=recent))
        self.db.commit()
        with self.assertRaises(HTTPException) as e:
            self._with_db(lambda db: CV._claim_code(db, cid=str(uuid.uuid4()), email=key, purpose="external_share",
                                                    channel="email", target="x@example.com", code="111111",
                                                    any_recent=True))
        self.assertEqual(e.exception.status_code, 429)
        self.assertEqual(self.db.query(models.VaultOtpChallenge).filter(models.VaultOtpChallenge.email == key).count(), 1)


# ── The reveal / share window belongs to one session (credvault) ─────────────
class VaultWindowSessionTests(_Db):
    def setUp(self):
        super().setUp()
        self.db.query(models.VaultOtpSession).delete()
        self.db.query(models.ServerSession).delete()
        for sid in ("cookie-a-0123456789abcdef", "cookie-b-0123456789abcdef"):
            self.db.add(models.ServerSession(id=bff_session.sid_key(sid), user_email=STAFF))
        self.db.commit()

    def _as(self, sid="", tok=""):
        return CV._SESS.set((sid, tok))

    def _open(self):
        self.db.add(models.VaultOtpSession(
            id=str(uuid.uuid4()), email=STAFF, purpose="reveal_share", channel="email",
            expires_at=_iso(datetime.now(timezone.utc) + timedelta(minutes=5)), created_at=_iso(),
            session_key=CV._otp_session_key(self.db, STAFF)))
        self.db.commit()

    def _admitted(self):
        try:
            CV.require_vault_otp({"email": STAFF}, self.db)
            return True
        except HTTPException:
            return False

    def test_a_code_opens_only_the_session_that_verified_it(self):
        t = self._as("cookie-a-0123456789abcdef")
        self._open()
        self.assertTrue(self._admitted())
        CV._SESS.reset(t)
        t = self._as("cookie-b-0123456789abcdef")
        self.assertFalse(self._admitted())          # another (say, stolen) session of the same person
        CV._SESS.reset(t)

    def test_a_cookie_that_is_not_theirs_binds_nothing(self):
        self.db.add(models.ServerSession(id=bff_session.sid_key("cookie-other-0123456789abcdef"), user_email="someone.else@greensglobal.com"))
        self.db.commit()
        t = self._as("cookie-other-0123456789abcdef")
        self.assertEqual(CV._otp_session_key(self.db, STAFF), "")
        CV._SESS.reset(t)

    def test_a_window_from_before_asks_a_signed_in_session_once(self):
        t = self._as("")
        self._open()                                 # the old shape: no session key
        self.assertTrue(self._admitted())            # a caller with no session to bind to: as before
        CV._SESS.reset(t)
        t = self._as("cookie-a-0123456789abcdef")
        self.assertFalse(self._admitted())           # one more code, nobody locked out
        CV._SESS.reset(t)

    def test_bearer_binds_to_its_session_claim(self):
        import jwt
        one = jwt.encode({"iss": "https://login.example/t", "sid": "s-1"}, "k" * 32, algorithm="HS256")
        two = jwt.encode({"iss": "https://login.example/t", "sid": "s-2"}, "k" * 32, algorithm="HS256")
        sid, tok = CV._session_parts(_Req({"authorization": f"Bearer {one}"}))
        self.assertEqual((sid, tok), ("", "https://login.example/t|s-1"))
        t = self._as("", tok)
        self._open()
        self.assertTrue(self._admitted())
        CV._SESS.reset(t)
        t = self._as("", CV._session_parts(_Req({"authorization": f"Bearer {two}"}))[1])
        self.assertFalse(self._admitted())
        CV._SESS.reset(t)


# ── Personal Vault password (credvault /personal/lock/verify) ─────────────────
class PersonalUnlockTests(_Db):
    def _legacy(self, password="correct horse battery", rounds=100_000):
        self.db.add(models.VaultPersonalAuth(email=STAFF, password_hash=CV._hash_password(password, rounds)))
        self.db.commit()

    def _try(self, password):
        user = {"email": STAFF, "level": 1}
        return self._with_db(lambda db: CV.personal_lock_verify(CV.PersonalAuthIn(password=password), user, db))

    def _wrong_rows(self):
        L = models.VaultAccessLog
        return self.db.query(L).filter(L.actor_email == STAFF, L.cred_name == CV._UNLOCK_WRONG).count()

    def test_lockout_after_ten_wrong_and_audited(self):
        self._legacy()
        for _ in range(CV.UNLOCK_FAIL_MAX):
            with self.assertRaises(HTTPException) as e:
                self._try("nope")
            self.assertEqual(e.exception.status_code, 400)
        with self.assertRaises(HTTPException) as e:
            self._try("correct horse battery")
        self.assertEqual(e.exception.status_code, 429)
        self.assertEqual(self._wrong_rows(), CV.UNLOCK_FAIL_MAX)

    def test_parallel_wrong_tries_hold_the_limit(self):
        self._legacy()
        out = _burst(25, lambda i: self._try(f"nope-{i}"))
        compared = [o for o in out if isinstance(o, HTTPException) and o.status_code == 400]
        self.assertLessEqual(len(compared), CV.UNLOCK_FAIL_MAX)
        self.assertLessEqual(self._wrong_rows(), CV.UNLOCK_FAIL_MAX)

    def test_a_right_password_resets_and_leaves_no_try_row(self):
        self._legacy()
        for _ in range(3):
            with self.assertRaises(HTTPException):
                self._try("nope")
        self.assertTrue(self._try("correct horse battery")["ok"])
        L = models.VaultAccessLog
        self.assertEqual(self.db.query(L).filter(L.cred_name == CV._UNLOCK_TRY).count(), 0)

    def test_old_hash_is_redone_at_600k(self):
        self._legacy(rounds=100_000)
        self.assertTrue(self._try("correct horse battery")["ok"])
        self.db.expire_all()
        stored = self.db.get(models.VaultPersonalAuth, STAFF).password_hash
        self.assertEqual(CV._hash_rounds(stored), CV.LEGACY_PW_ITER)
        self.assertTrue(CV._verify_password("correct horse battery", stored))
        self.assertFalse(CV._verify_password("nope", stored))


if __name__ == "__main__":
    unittest.main()
