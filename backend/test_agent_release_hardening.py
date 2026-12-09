"""Desktop-agent release and punch hardening (12/09/2026 security pass).

- POST /timeclock/agent/release takes only a 64-hex sha256 and a bundle that
  is https on this deployment's own Supabase storage (agent-dist bucket); with
  SUPABASE_URL unset nothing is accepted.
- GET /timeclock/agent/manifest never offers a release that fails those checks
  (an older row or env fallback reads as "no target").
- POST /timeclock/track/clock punches for the field phone only; a desktop-agent
  identity (self-enrolled, or reporting an OS / build) is refused.

    python -m unittest test_agent_release_hardening
"""
import os
import tempfile
import unittest
import uuid

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

from fastapi import FastAPI  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

import database  # noqa: E402
import models  # noqa: E402
from routers import timeclock as tc  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)

OWN = "https://abcdefghijklmnopqrst.supabase.co"
GOOD_URL = OWN + "/storage/v1/object/public/agent-dist/agent-bundle-1.2.3.zip"
GOOD_SHA = "ab" * 32
KEY = "publish-key-for-tests"


def _client():
    app = FastAPI()
    app.include_router(tc.router)
    return TestClient(app)


class _Base(unittest.TestCase):
    def setUp(self):
        self._env = os.environ.get("SUPABASE_URL")
        os.environ["SUPABASE_URL"] = OWN
        self._key = tc._AGENT_PUBLISH_KEY
        tc._AGENT_PUBLISH_KEY = KEY
        db = database.SessionLocal()
        db.query(models.AgentRelease).delete()
        db.query(models.AgentDevice).delete()
        db.query(models.TimePunch).delete()
        db.commit()
        db.close()
        self.c = _client()

    def tearDown(self):
        tc._AGENT_PUBLISH_KEY = self._key
        if self._env is None:
            os.environ.pop("SUPABASE_URL", None)
        else:
            os.environ["SUPABASE_URL"] = self._env

    def _device(self, **kw):
        raw = uuid.uuid4().hex
        db = database.SessionLocal()
        d = models.AgentDevice(id=str(uuid.uuid4()), token_hash=tc._hash_token(raw), revoked=0,
                               created_at=tc._now_iso(), **kw)
        db.add(d)
        db.commit()
        db.close()
        return raw


class ReleaseValidation(_Base):
    def _publish(self, **kw):
        body = {"version": "1.2.3", "bundle_url": GOOD_URL, "sha256": GOOD_SHA, "publish_key": KEY}
        body.update(kw)
        return self.c.post("/timeclock/agent/release", json=body)

    def test_valid_release_is_published_and_served(self):
        r = self._publish()
        self.assertEqual(r.status_code, 200, r.text)
        tok = self._device(employee_email="pc.owner@greensglobal.com", platform="win32")
        m = self.c.get("/timeclock/agent/manifest", headers={"X-Agent-Token": tok}).json()
        self.assertEqual(m["version"], "1.2.3")
        self.assertEqual(m["bundleUrl"], GOOD_URL)
        self.assertEqual(m["sha256"], GOOD_SHA)

    def test_bad_sha_refused(self):
        for sha in ("", "abc", "zz" * 32, GOOD_SHA + "0"):
            self.assertEqual(self._publish(sha256=sha).status_code, 400, sha)

    def test_foreign_or_plain_http_bundle_refused(self):
        for url in (
            GOOD_URL.replace("https://", "http://"),
            "https://evil.example/storage/v1/object/public/agent-dist/x.zip",
            "https://abcdefghijklmnopqrst.supabase.co.evil.example/storage/v1/object/public/agent-dist/x.zip",
            "https://zzzzzzzzzzzzzzzzzzzz.supabase.co/storage/v1/object/public/agent-dist/x.zip",
            OWN + "/storage/v1/object/public/avatars/x.zip",
            OWN + "/storage/v1/object/public/agent-dist/",
            OWN + "/storage/v1/object/public/agent-dist/../hr-docs/x.zip",
            OWN + ":8443/storage/v1/object/public/agent-dist/x.zip",
            "https://user:pw@abcdefghijklmnopqrst.supabase.co/storage/v1/object/public/agent-dist/x.zip",
            "",
        ):
            self.assertEqual(self._publish(bundle_url=url).status_code, 400, url)

    def test_no_supabase_url_refuses_everything(self):
        os.environ.pop("SUPABASE_URL", None)
        self.assertEqual(self._publish().status_code, 400)

    def test_manifest_hides_an_unvalidated_row(self):
        db = database.SessionLocal()
        db.add(models.AgentRelease(id=str(uuid.uuid4()), version="9.9.9",
                                   bundle_url="https://evil.example/agent.zip", sha256="",
                                   is_current=1, published_by="ci", published_at=tc._now_iso()))
        db.commit()
        db.close()
        tok = self._device(employee_email="pc.owner@greensglobal.com", platform="win32")
        m = self.c.get("/timeclock/agent/manifest", headers={"X-Agent-Token": tok}).json()
        self.assertEqual(m["version"], "")
        self.assertEqual(m["bundleUrl"], "")


class TrackClockDesktopRefused(_Base):
    def _clock(self, tok):
        return self.c.post("/timeclock/track/clock", json={"kind": "in"}, headers={"X-Agent-Token": tok})

    def test_self_enrolled_pc_cannot_punch(self):
        tok = self._device(employee_email="coworker@greensglobal.com", created_by="self-enroll", platform="windows")
        self.assertEqual(self._clock(tok).status_code, 403)

    def test_pc_reporting_os_or_build_cannot_punch(self):
        tok = self._device(employee_email="coworker@greensglobal.com", created_by="admin@greensglobal.com",
                           platform="win32")
        self.assertEqual(self._clock(tok).status_code, 403)
        tok2 = self._device(employee_email="coworker2@greensglobal.com", created_by="admin@greensglobal.com",
                            platform="android", agent_version="0.9.1")
        self.assertEqual(self._clock(tok2).status_code, 403)

    def test_unlinked_device_cannot_punch(self):
        tok = self._device(employee_email="", created_by="admin@greensglobal.com", label="Field phone")
        self.assertEqual(self._clock(tok).status_code, 403)

    def test_field_phone_still_punches(self):
        tok = self._device(employee_email="field.worker@greensglobal.com",
                           created_by="admin@greensglobal.com", label="Field phone")
        r = self._clock(tok)
        self.assertEqual(r.status_code, 200, r.text)
        self.assertTrue(r.json()["clockedIn"])


if __name__ == "__main__":
    unittest.main()
