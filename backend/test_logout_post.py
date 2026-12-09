"""Sign-out is a POST with the CSRF secret (12/09/2026, routers/auth_bff.py).

A GET any site can point a browser at no longer signs anyone out: it answers
a page with one Sign Out button (a POST). The app's own pages - a tab still on
the old code - keep signing out by GET (same-origin Referer).

Run with: python -m pytest test_logout_post.py
"""
import os
import tempfile
import unittest

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ["NEXUS_APP_URL"] = "https://nexus.example.com"

from fastapi.testclient import TestClient  # noqa: E402

import bff_session as bff  # noqa: E402
import database  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402

ME = "ana.logout@greensglobal.com"


class LogoutPost(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        assert os.path.abspath(database.engine.url.database or "") == os.path.abspath(_tmp_db.name)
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
        self.db = database.SessionLocal()
        self.db.query(models.ServerSession).delete()
        self.db.commit()
        self.sid, self.csrf = bff.create_passwordless_session(self.db, ME)
        self.cookies = {bff.SESSION_COOKIE: self.sid, bff.CSRF_COOKIE: self.csrf}

    def tearDown(self):
        self.db.close()

    def _alive(self) -> bool:
        self.db.expire_all()
        return self.db.query(models.ServerSession).filter_by(id=bff.sid_key(self.sid)).first() is not None

    def test_a_cross_site_get_signs_nobody_out(self):
        for ref in ({}, {"Referer": "https://evil.example.net/page"}):
            r = self.client.get("/auth/logout", cookies=self.cookies, headers=ref, follow_redirects=False)
            self.assertEqual(r.status_code, 200)
            self.assertIn('method="post"', r.text)
            self.assertIn("Sign Out", r.text)
            self.assertEqual(r.headers.get("x-frame-options"), "DENY")
            self.assertTrue(self._alive())

    def test_a_post_without_the_secret_signs_nobody_out(self):
        for data in ({}, {"csrf": "wrong"}):
            r = self.client.post("/auth/logout", cookies=self.cookies, data=data, follow_redirects=False)
            self.assertEqual(r.status_code, 303)
            self.assertTrue(r.headers["location"].startswith("https://nexus.example.com"))
            self.assertTrue(self._alive())

    def test_a_post_with_the_secret_signs_out(self):
        r = self.client.post("/auth/logout", cookies=self.cookies, data={"csrf": self.csrf}, follow_redirects=False)
        self.assertEqual(r.status_code, 303)
        self.assertFalse(self._alive())
        self.assertIn(bff.SESSION_COOKIE, r.headers.get("set-cookie", ""))   # cleared

    def test_the_header_works_too(self):
        r = self.client.post("/auth/logout", cookies=self.cookies, headers={"X-CSRF-Token": self.csrf},
                             follow_redirects=False)
        self.assertEqual(r.status_code, 303)
        self.assertFalse(self._alive())

    def test_the_apps_own_get_still_signs_out(self):
        r = self.client.get("/auth/logout", cookies=self.cookies,
                            headers={"Referer": "https://nexus.example.com/dashboard"}, follow_redirects=False)
        self.assertEqual(r.status_code, 302)
        self.assertFalse(self._alive())


if __name__ == "__main__":
    unittest.main()
