"""Workday's My Documents kept in the database (12/02/2026, egnyte_docs_cache).

Egnyte's 1,000 calls a day ran out: every Workday visit walked the tree and
listed every subfolder, kept three minutes in one worker. These pin:
  * a second visit from ANY worker (the in-process cache emptied) reads the
    database, not Egnyte;
  * an answer made while Egnyte was throttled or broken is never kept - a
    quota error must not read as "no folder" for twelve hours;
  * a 404 ("not there") is an answer and is kept;
  * Nexus writing a file into a person's folder drops that listing only;
  * old answers are not served.

Run alone: python -m pytest -q test_egnyte_docs_cache.py
"""
import os
import tempfile
import time
import unittest
from unittest import mock

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"
os.environ["NEXUS_SKIP_AUTH"] = "true"

import httpx  # noqa: E402

import cache  # noqa: E402
import database  # noqa: E402
import egnyte_docs_cache as dc  # noqa: E402
import egnyte_wiring as wiring  # noqa: E402
import models  # noqa: E402
from services import egnyte as svc  # noqa: E402

FOLDER = "/Shared/#Entities/Greens Test Co/Human Resources/Employees/Erin Test"


def _resp(status: int) -> httpx.Response:
    return httpx.Response(status, text="x", request=httpx.Request("GET", "https://x.test/"))


class DocsCache(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        assert os.path.abspath(database.engine.url.database or "") == os.path.abspath(_tmp.name)
        models.Base.metadata.create_all(bind=database.engine)

    @classmethod
    def tearDownClass(cls):
        database.engine.dispose()
        try:
            os.remove(_tmp.name)
        except (FileNotFoundError, PermissionError):
            pass

    def setUp(self):
        db = database.SessionLocal()
        db.query(models.NexusSetting).delete()
        db.commit()
        db.close()
        cache.myhr_egnyte_docs.invalidate()

    def _visit(self, email, resolve, groups):
        from routers import myhr
        with mock.patch.object(svc, "configured", return_value=True), \
             mock.patch.object(myhr, "_me", return_value=object()), \
             mock.patch.object(wiring, "resolve_person_folder", side_effect=resolve), \
             mock.patch.object(wiring, "list_person_document_groups", side_effect=groups):
            return myhr.my_egnyte_documents(user={"email": email}, db=None)

    def test_another_worker_reads_the_database_not_egnyte(self):
        walks = []

        def resolve(slot, emp, db):
            walks.append(1)
            return {"folder": FOLDER, "source": "override", "proposed": FOLDER}
        groups = lambda root: {"rootFiles": [], "folders": [{"name": "3. Timesheets & Attendance", "files": []}]}  # noqa: E731
        first = self._visit("erin.test@example.com", resolve, groups)
        cache.myhr_egnyte_docs.invalidate()            # the next visit lands on another worker
        second = self._visit("erin.test@example.com", resolve, groups)
        self.assertEqual(first, second)
        self.assertTrue(second["available"])
        self.assertEqual(len(walks), 1)

    def test_a_throttled_answer_is_not_kept(self):
        def resolve(slot, emp, db):
            svc._note(_resp(429))                       # Egnyte: quota used up
            return {"folder": None}
        self.assertEqual(self._visit("gina.guest@example.com", resolve, lambda r: None), {"available": False})
        self.assertIsNone(dc.get("gina.guest@example.com"))

    def test_not_there_is_an_answer(self):
        def resolve(slot, emp, db):
            svc._note(_resp(404))
            return {"folder": None}
        self._visit("new.hire@example.com", resolve, lambda r: None)
        self.assertEqual(dc.get("new.hire@example.com"), {"available": False})

    def test_filing_into_the_folder_drops_only_that_listing(self):
        dc.put("a@x.com", {"available": True, "folder": FOLDER, "rootFiles": [], "folders": []})
        dc.put("b@x.com", {"available": True, "folder": FOLDER + " Two", "rootFiles": [], "folders": []})
        self.assertEqual(dc.written(FOLDER + "/3. Timesheets & Attendance/Time Sheet.pdf"), 1)
        self.assertIsNone(dc.get("a@x.com"))
        self.assertIsNotNone(dc.get("b@x.com"))       # "Erin Test Two" is another folder

    def test_upload_drops_the_listing(self):
        dc.put("a@x.com", {"available": True, "folder": FOLDER, "rootFiles": [], "folders": []})
        with mock.patch.object(svc, "_send", return_value=_resp(200)), \
             mock.patch.object(svc, "base_url", return_value="https://x.test"):
            svc.upload_file(FOLDER + "/x.pdf", b"%PDF")
        self.assertIsNone(dc.get("a@x.com"))

    def test_old_answers_are_not_served(self):
        dc.put("a@x.com", {"available": True, "folder": FOLDER, "rootFiles": [], "folders": []})
        dc.put("m@x.com", {"available": False})
        with mock.patch.object(time, "time", return_value=time.time() + dc.FRESH_S + 5):
            self.assertIsNone(dc.get("a@x.com"))
            self.assertEqual(dc.get("m@x.com"), {"available": False})   # a miss keeps longer
        with mock.patch.object(time, "time", return_value=time.time() + dc.MISS_S + 5):
            self.assertIsNone(dc.get("m@x.com"))

    def test_watch_counts_pool_threads(self):
        from concurrent.futures import ThreadPoolExecutor
        with svc.watch() as seen:
            with ThreadPoolExecutor(max_workers=2) as pool:
                list(pool.map(svc.run_in_context(lambda s: svc._note(_resp(s))), [200, 503]))
        self.assertEqual(seen, {"calls": 2, "trouble": True, "statuses": [503]})


if __name__ == "__main__":
    unittest.main()
