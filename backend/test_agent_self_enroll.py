"""Self-enroll cannot take over a PC paired to a person (Neil, 12/09/2026).

The shared enroll key is in every install one-liner and a MAC is easy to read,
so a PC with an owner or a live binding is rotated only when the reinstall
sends that PC's current token. Refused: 403, nothing rotated, no new row. An
unpaired PC still rotates without one; a revoked row is ignored (IT's re-pair
path), so the install makes a new row.

    python -m unittest test_agent_self_enroll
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

KEY = "enroll-key-for-tests"
MAC = "aa:bb:cc:dd:ee:ff"


class SelfEnroll(unittest.TestCase):
    def setUp(self):
        self._key = tc._AGENT_ENROLL_KEY
        tc._AGENT_ENROLL_KEY = KEY
        db = database.SessionLocal()
        db.query(models.AgentDevice).delete()
        db.commit()
        db.close()
        app = FastAPI()
        app.include_router(tc.router)
        self.c = TestClient(app)

    def tearDown(self):
        tc._AGENT_ENROLL_KEY = self._key

    def _row(self, **kw):
        raw = uuid.uuid4().hex
        did = str(uuid.uuid4())
        db = database.SessionLocal()
        db.add(models.AgentDevice(id=did, token_hash=tc._hash_token(raw), mac=MAC,
                                  created_at=tc._now_iso(), **{"revoked": 0, **kw}))
        db.commit()
        db.close()
        return did, raw

    def _enroll(self, **kw):
        body = {"enroll_key": KEY, "hostname": "PC-1", "mac": MAC.upper(), "platform": "windows"}
        body.update(kw)
        return self.c.post("/timeclock/agent/self-enroll", json=body)

    def _rows(self):
        db = database.SessionLocal()
        rows = {d.id: d.token_hash for d in db.query(models.AgentDevice).all()}
        db.close()
        return rows

    def test_owned_pc_with_its_token_is_rotated(self):
        did, raw = self._row(employee_email="owner@greensglobal.com")
        r = self._enroll(current_token=raw)
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["deviceId"], did)
        rows = self._rows()
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[did], tc._hash_token(r.json()["token"]))

    def test_owned_pc_without_or_with_wrong_token_is_refused(self):
        did, raw = self._row(employee_email="owner@greensglobal.com")
        for extra in ({}, {"current_token": ""}, {"current_token": "not-the-token"}):
            r = self._enroll(**extra)
            self.assertEqual(r.status_code, 403, extra)
            self.assertIn("already paired to a person", r.json()["detail"])
        self.assertEqual(self._rows(), {did: tc._hash_token(raw)})

    def test_bound_pc_is_refused_without_its_token(self):
        did, raw = self._row(employee_email="", active_email="someone@greensglobal.com")
        self.assertEqual(self._enroll(current_token="nope").status_code, 403)
        self.assertEqual(self._rows(), {did: tc._hash_token(raw)})

    def test_unpaired_pc_rotates_without_a_token(self):
        did, raw = self._row(employee_email="", active_email="")
        r = self._enroll()
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["deviceId"], did)
        self.assertNotEqual(self._rows()[did], tc._hash_token(raw))

    def test_revoked_old_row_gives_a_new_row(self):
        old, raw = self._row(employee_email="owner@greensglobal.com", revoked=1)
        r = self._enroll()
        self.assertEqual(r.status_code, 200, r.text)
        self.assertNotEqual(r.json()["deviceId"], old)
        rows = self._rows()
        self.assertEqual(len(rows), 2)
        self.assertEqual(rows[old], tc._hash_token(raw))

    def test_unknown_mac_gives_a_new_unassigned_row(self):
        r = self._enroll(mac="11:22:33:44:55:66")
        self.assertEqual(r.status_code, 200, r.text)
        db = database.SessionLocal()
        d = db.query(models.AgentDevice).filter(models.AgentDevice.id == r.json()["deviceId"]).first()
        self.assertEqual(d.employee_email, "")
        db.close()

    def test_wrong_enroll_key_refused(self):
        self.assertEqual(self._enroll(enroll_key="bad").status_code, 403)


if __name__ == "__main__":
    unittest.main()
