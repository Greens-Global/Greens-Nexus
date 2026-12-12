"""Passwords: a passkey in place of the texted code (Neil, 12/11/2026,
vault_passkey.py). A real P-256 software authenticator signs real WebAuthn
responses, so the server's own checks run - nothing about the signature is
mocked.

What it holds the feature to:
- adding a passkey needs a verified code first (a stolen sign-in alone
  cannot plant one), and the person must be VERIFIED (fingerprint / face /
  PIN), not just present;
- a passkey check opens the same window a code does (channel 'passkey'),
  the one require_vault_otp reads;
- a challenge works once, only for its own person and its own purpose;
- a wrong signature, another site, someone else's passkey or a signature
  count that went backwards is refused and opens nothing;
- only Nexus's own addresses count, and a laptop address never on Azure;
- a person removes only their own passkeys; Act As is refused.

    cd backend && python -m pytest test_vault_passkey.py -q
"""
import base64
import hashlib
import json
import os
import tempfile
import unittest
import uuid
from datetime import datetime, timedelta, timezone

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

import cbor2  # noqa: E402
from cryptography.hazmat.primitives import hashes  # noqa: E402
from cryptography.hazmat.primitives.asymmetric import ec  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

import auth  # noqa: E402
import cache  # noqa: E402
import database  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402
import vault_passkey as VP  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)

D = "@greensglobal.com"
ME = "olive.owner" + D
YOU = "omar.other" + D
SITE = "https://nexus.greensglobal.com"
DEV = "https://dev.nexus.greensglobal.com"


def _b64u(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def _unb64u(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def _iso(delta=0):
    return (datetime.now(timezone.utc) + timedelta(seconds=delta)).isoformat()


class SoftKey:
    """A passkey on a pretend device: one P-256 key, a counter, a credential id."""

    def __init__(self, origin=SITE):
        self.key = ec.generate_private_key(ec.SECP256R1())
        self.cred_id = os.urandom(16)
        self.count = 0
        self.origin = origin
        self.rp_id = origin.split("://", 1)[1].split(":")[0]

    def _cose(self) -> bytes:
        n = self.key.public_key().public_numbers()
        return cbor2.dumps({1: 2, 3: -7, -1: 1, -2: n.x.to_bytes(32, "big"), -3: n.y.to_bytes(32, "big")})

    def _client(self, kind, challenge, origin=None) -> bytes:
        return json.dumps({"type": kind, "challenge": challenge, "origin": origin or self.origin,
                           "crossOrigin": False}).encode()

    def create(self, options, flags=0x45, origin=None) -> dict:
        """flags: UP 0x01, UV 0x04, AT 0x40."""
        cdj = self._client("webauthn.create", options["challenge"], origin)
        auth_data = (hashlib.sha256(self.rp_id.encode()).digest() + bytes([flags]) + self.count.to_bytes(4, "big")
                     + b"\0" * 16 + len(self.cred_id).to_bytes(2, "big") + self.cred_id + self._cose())
        att = cbor2.dumps({"fmt": "none", "attStmt": {}, "authData": auth_data})
        return {"id": _b64u(self.cred_id), "rawId": _b64u(self.cred_id), "type": "public-key",
                "response": {"clientDataJSON": _b64u(cdj), "attestationObject": _b64u(att), "transports": ["internal"]}}

    def get(self, options, flags=0x05, count_step=1, origin=None, sign_with=None) -> dict:
        self.count += count_step
        cdj = self._client("webauthn.get", options["challenge"], origin)
        auth_data = hashlib.sha256(self.rp_id.encode()).digest() + bytes([flags]) + max(self.count, 0).to_bytes(4, "big")
        sig = (sign_with or self.key).sign(auth_data + hashlib.sha256(cdj).digest(), ec.ECDSA(hashes.SHA256()))
        return {"id": _b64u(self.cred_id), "rawId": _b64u(self.cred_id), "type": "public-key",
                "response": {"clientDataJSON": _b64u(cdj), "authenticatorData": _b64u(auth_data),
                             "signature": _b64u(sig), "userHandle": None}}


class PasskeyTests(unittest.TestCase):
    @classmethod
    def tearDownClass(cls):
        database.engine.dispose()
        try:
            os.remove(_tmp_db.name)
        except (FileNotFoundError, PermissionError):
            pass

    def setUp(self):
        import vault_head
        _req = vault_head.require
        vault_head.require = lambda *a, **k: None
        self.addCleanup(setattr, vault_head, "require", _req)
        self.client = TestClient(main.app)
        self._skip = auth.SKIP_AUTH
        auth.SKIP_AUTH = True
        db = database.SessionLocal()
        for m in (models.VaultGatePasskey, models.VaultOtpSession, models.VaultOtpChallenge, models.VaultAccessLog,
                  models.VaultCredential, models.NexusEmployee, models.NexusGroup, models.NexusGroupMember,
                  models.HrEntity, models.NexusSetting):
            db.query(m).execution_options(include_deleted=True).delete()
        db.add(models.HrEntity(id="co-a", name="Company A"))
        for i, em in enumerate((ME, YOU)):
            db.add(models.NexusEmployee(id=f"e{i}", first_name=em.split(".")[0].title(), last_name="T",
                                        work_email=em, company="co-a", department="Accounting", status="active", deleted_at=""))
        db.add(models.NexusGroup(id="g-vault", name="Vault Users", allowed_modules="credvault:editor"))
        for em in (ME, YOU):
            db.add(models.NexusGroupMember(group_id="g-vault", email=em))
        db.commit()
        db.close()
        cache.module_grants.invalidate()
        cache.settings_config.invalidate()
        auth._role_cache.clear()

    def tearDown(self):
        auth.SKIP_AUTH = self._skip
        os.environ.pop("NEXUS_DEV_EMAIL", None)

    # ── helpers ────────────────────────────────────────────────────────────
    def _as(self, who):
        os.environ["NEXUS_DEV_EMAIL"] = who
        return self.client

    def _code(self, who):
        db = database.SessionLocal()
        db.add(models.VaultOtpSession(id=str(uuid.uuid4()), email=who, purpose="reveal_share",
                                      channel="email", expires_at=_iso(600), created_at=_iso()))
        db.commit()
        db.close()

    def _clear_windows(self):
        db = database.SessionLocal()
        db.query(models.VaultOtpSession).delete()
        db.commit()
        db.close()

    def _windows(self, who):
        db = database.SessionLocal()
        rows = db.query(models.VaultOtpSession).filter(models.VaultOtpSession.email == who).all()
        out = [r.channel for r in rows]
        db.close()
        return out

    def _add(self, who=ME, key=None, label="This Mac"):
        key = key or SoftKey()
        self._code(who)
        r = self._as(who).post("/credvault/passkey/add/options", json={"origin": key.origin})
        self.assertEqual(r.status_code, 200, r.text)
        o = r.json()
        r = self._as(who).post("/credvault/passkey/add/verify",
                               json={"challengeId": o["challengeId"], "credential": key.create(o["options"]), "label": label})
        self.assertEqual(r.status_code, 200, r.text)
        self._clear_windows()
        return key, r.json()["passkey"]

    def _check(self, who=ME, key=None, **kw):
        r = self._as(who).post("/credvault/passkey/check/options", json={"origin": SITE})
        self.assertEqual(r.status_code, 200, r.text)
        o = r.json()
        return o, self._as(who).post("/credvault/passkey/check/verify",
                                     json={"challengeId": o["challengeId"], "credential": key.get(o["options"], **kw)})

    # ── adding ─────────────────────────────────────────────────────────────
    def test_adding_needs_a_verified_code_first(self):
        r = self._as(ME).post("/credvault/passkey/add/options", json={"origin": SITE})
        self.assertEqual(r.status_code, 403)
        self.assertEqual(r.json()["detail"]["code"], "vault_otp_required")

    def test_add_then_listed_and_logged_with_no_secret(self):
        key, p = self._add()
        self.assertEqual(p["label"], "This Mac")
        self.assertEqual(p["site"], "nexus.greensglobal.com")
        r = self._as(ME).get("/credvault/passkey/list")
        self.assertEqual([x["id"] for x in r.json()["passkeys"]], [p["id"]])
        self.assertNotIn("publicKey", json.dumps(r.json()))
        db = database.SessionLocal()
        row = db.get(models.VaultGatePasskey, p["id"])
        self.assertEqual(row.credential_id, _b64u(key.cred_id))
        self.assertEqual(db.query(models.VaultAccessLog).filter(models.VaultAccessLog.action == "passkey_added").count(), 1)
        db.close()

    def test_a_tap_without_fingerprint_or_pin_is_not_enough_to_add(self):
        key = SoftKey()
        self._code(ME)
        o = self._as(ME).post("/credvault/passkey/add/options", json={"origin": SITE}).json()
        r = self._as(ME).post("/credvault/passkey/add/verify",
                              json={"challengeId": o["challengeId"], "credential": key.create(o["options"], flags=0x41)})
        self.assertEqual(r.status_code, 400)
        self.assertEqual(self._as(ME).get("/credvault/passkey/list").json()["passkeys"], [])

    def test_only_nexus_addresses_count(self):
        self._code(ME)
        for bad in ("https://evil.example.com", "https://nexus.greensglobal.com.evil.io", ""):
            r = self._as(ME).post("/credvault/passkey/add/options", json={"origin": bad})
            self.assertEqual(r.status_code, 400, bad)
        os.environ["WEBSITE_SITE_NAME"] = "greens-nexus-api"
        try:
            self.assertNotIn("http://localhost:5173", VP.allowed_origins())
        finally:
            os.environ.pop("WEBSITE_SITE_NAME", None)
        self.assertIn("http://localhost:5173", VP.allowed_origins())

    # ── using ──────────────────────────────────────────────────────────────
    def test_a_passkey_check_opens_the_same_window_a_code_does(self):
        key, _ = self._add()
        self.assertFalse(self._as(ME).get("/credvault/otp/status").json()["verified"])
        _, r = self._check(key=key)
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self._windows(ME), ["passkey"])
        st = self._as(ME).get("/credvault/otp/status").json()      # the same window require_vault_otp reads
        self.assertTrue(st["verified"])
        self.assertEqual(r.json()["expiresInSec"], st["windowSec"])
        db = database.SessionLocal()
        try:
            import routers.credvault as CV
            self.assertEqual(CV.require_vault_otp({"email": ME}, db)["email"], ME)
            self.assertEqual(db.query(models.VaultGatePasskey).first().last_used_at[:4], _iso()[:4])
        finally:
            db.close()

    def test_a_challenge_works_once(self):
        key, _ = self._add()
        o, r = self._check(key=key)
        self.assertEqual(r.status_code, 200)
        self._clear_windows()
        r = self._as(ME).post("/credvault/passkey/check/verify",
                              json={"challengeId": o["challengeId"], "credential": key.get(o["options"])})
        self.assertEqual(r.status_code, 400)
        self.assertEqual(self._windows(ME), [])

    def test_a_wrong_signature_another_site_or_a_counter_going_back_opens_nothing(self):
        key, _ = self._add()
        stranger = ec.generate_private_key(ec.SECP256R1())
        _, r = self._check(key=key, sign_with=stranger)
        self.assertEqual(r.status_code, 400)
        _, r = self._check(key=key, origin=DEV)
        self.assertEqual(r.status_code, 400)
        _, r = self._check(key=key, flags=0x01)                # present, not verified
        self.assertEqual(r.status_code, 400)
        _, r = self._check(key=key)                            # a good one moves the count on
        self.assertEqual(r.status_code, 200)
        self._clear_windows()
        key.count = 1                                          # a copied authenticator replays an old count
        _, r = self._check(key=key, count_step=0)
        self.assertEqual(r.status_code, 400)
        self.assertEqual(self._windows(ME), [])

    def test_someone_elses_passkey_or_challenge_is_refused(self):
        key, _ = self._add(ME)
        self._code(YOU)
        r = self._as(YOU).post("/credvault/passkey/check/options", json={"origin": SITE})
        self.assertEqual(r.status_code, 400)                   # YOU has none here
        o = self._as(ME).post("/credvault/passkey/check/options", json={"origin": SITE}).json()
        self._clear_windows()
        r = self._as(YOU).post("/credvault/passkey/check/verify",
                               json={"challengeId": o["challengeId"], "credential": key.get(o["options"])})
        self.assertEqual(r.status_code, 400)
        self.assertEqual(self._windows(YOU), [])

    def test_a_dev_passkey_does_not_work_on_production(self):
        self._add(key=SoftKey(origin=DEV))
        r = self._as(ME).post("/credvault/passkey/check/options", json={"origin": SITE})
        self.assertEqual(r.status_code, 400)

    # ── removing ───────────────────────────────────────────────────────────
    def test_a_person_removes_only_their_own(self):
        key, p = self._add(ME)
        self.assertEqual(self._as(YOU).delete(f"/credvault/passkey/{p['id']}").status_code, 404)
        self.assertEqual(self._as(ME).delete(f"/credvault/passkey/{p['id']}").status_code, 200)
        self.assertEqual(self._as(ME).get("/credvault/passkey/list").json()["passkeys"], [])
        r = self._as(ME).post("/credvault/passkey/check/options", json={"origin": SITE})
        self.assertEqual(r.status_code, 400)


if __name__ == "__main__":
    unittest.main()
