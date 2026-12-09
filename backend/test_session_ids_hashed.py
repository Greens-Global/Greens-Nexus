"""Session ids and CSRF secrets are kept as hashes (12/09/2026, bff_session).

The cookie carries the random id; server_sessions keeps "s256:<sha256>". A
row stored under its raw id before this change is found once by that id and
re-keyed (and so are its sign-in rows); the startup pass re-keys the rest.
A stored id presented as a cookie never opens anything.

Run with: python -m pytest test_session_ids_hashed.py
"""
import os
import tempfile
import unittest
from datetime import datetime, timezone

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

import bff_session as bff  # noqa: E402
import database  # noqa: E402
import models  # noqa: E402

ME = "ana.hash@greensglobal.com"


class SessionIds(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        assert os.path.abspath(database.engine.url.database or "") == os.path.abspath(_tmp_db.name)
        models.Base.metadata.create_all(bind=database.engine)

    @classmethod
    def tearDownClass(cls):
        database.engine.dispose()
        try:
            os.remove(_tmp_db.name)
        except (FileNotFoundError, PermissionError):
            pass

    def setUp(self):
        self.db = database.SessionLocal()
        self.db.query(models.ServerSession).delete()
        self.db.query(models.NexusSignIn).delete()
        self.db.commit()

    def tearDown(self):
        self.db.close()

    def test_new_session_is_stored_by_hash_and_found_by_cookie(self):
        sid, csrf = bff.create_passwordless_session(self.db, ME)
        row = self.db.query(models.ServerSession).one()
        self.assertEqual(row.id, bff.sid_key(sid))
        self.assertNotIn(sid, row.id)
        self.assertNotEqual(row.csrf_token, csrf)
        self.assertTrue(row.csrf_token.startswith("s256:"))
        self.assertEqual(bff.get_session(self.db, sid).user_email, ME)
        self.assertTrue(bff.csrf_matches(row, csrf))
        self.assertFalse(bff.csrf_matches(row, "wrong"))
        self.assertFalse(bff.csrf_matches(row, row.csrf_token))     # the stored hash is not the secret
        # the stored id, presented as a cookie, opens nothing
        self.assertIsNone(bff.find_session(self.db, row.id))
        self.assertIsNone(bff.find_session(self.db, row.id[5:]))
        bff.delete_session(self.db, sid)
        self.assertEqual(self.db.query(models.ServerSession).count(), 0)

    def _legacy(self, sid="LegacySid_abcdefghijklmnopqrstuvwxyz012345", csrf="legacy-csrf-value-123"):
        now = datetime.now(timezone.utc).isoformat()
        self.db.add(models.ServerSession(id=sid, user_email=ME, csrf_token=csrf, access_expires_at=9e12,
                                         created_at=now, last_seen=now))
        self.db.add(models.NexusSignIn(id="si_1", email=ME, session_id=sid, at=now))
        self.db.commit()
        return sid, csrf

    def test_legacy_row_is_found_once_and_rekeyed(self):
        sid, csrf = self._legacy()
        self.assertTrue(bff.csrf_matches(self.db.get(models.ServerSession, sid), csrf))   # plain legacy compare
        row = bff.get_session(self.db, sid)
        self.assertEqual((row.id, row.user_email), (bff.sid_key(sid), ME))
        self.assertIsNone(self.db.get(models.ServerSession, sid))
        self.assertTrue(bff.csrf_matches(row, csrf))
        self.assertTrue(row.csrf_token.startswith("s256:"))
        self.assertEqual(self.db.get(models.NexusSignIn, "si_1").session_id, bff.sid_key(sid))
        self.assertEqual(bff.find_session(self.db, sid).id, bff.sid_key(sid))   # and again, by hash

    def test_startup_pass_rekeys_and_is_idempotent(self):
        sid, csrf = self._legacy()
        new_sid, _ = bff.create_passwordless_session(self.db, ME)
        self.assertEqual(bff.migrate_legacy_sessions(self.db), 1)
        self.assertEqual(bff.migrate_legacy_sessions(self.db), 0)
        self.db.expire_all()
        ids = {r.id for r in self.db.query(models.ServerSession).all()}
        self.assertEqual(ids, {bff.sid_key(sid), bff.sid_key(new_sid)})
        self.assertEqual(bff.find_session(self.db, sid).user_email, ME)


if __name__ == "__main__":
    unittest.main()
