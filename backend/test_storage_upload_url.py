"""POST /storage/upload-url (security fix, 12/09/2026): the browser gets a
one-time signed upload token instead of writing to storage with the anon key.

  - signed in only; an unknown bucket is refused;
  - a path outside the bucket's folders, '..', a leading '/', a backslash or an
    empty segment is refused;
  - a type the bucket does not take (and HTML / SVG / script anywhere) is 415,
    an empty file 400, an oversize file 413;
  - a path that names a record is checked: a construction job the caller is not
    on, a board note they cannot edit, Build Mode, Investor Relations,
    Accounting and Asset Management grants;
  - the Supabase sign call is made with the service key and upsert off, and its
    token comes back.

Run with: python -m pytest test_storage_upload_url.py   (one file per process - CLAUDE.md)
"""
import os
import tempfile
import unittest
from unittest import mock

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ["SUPABASE_URL"] = "https://proj.supabase.co"
os.environ["SUPABASE_SERVICE_KEY"] = "service-key"

from fastapi import FastAPI, HTTPException                # noqa: E402
from fastapi.testclient import TestClient                # noqa: E402

import auth                                              # noqa: E402
import database                                          # noqa: E402
import models                                            # noqa: E402
from auth import get_current_user                        # noqa: E402
from routers import storage_uploads as su                # noqa: E402

AMY = "amy@greensglobal.com"
BOB = "bob@greensglobal.com"


class _Resp:
    def __init__(self, status=200, body=None):
        self.status_code = status
        self._body = body if body is not None else {"url": "/object/upload/sign/b/p?token=TOK123"}

    def json(self):
        return self._body


class _Client:
    calls = []
    resp = _Resp()

    def __init__(self, *a, **k):
        pass

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def post(self, url, headers=None, json=None):
        _Client.calls.append({"url": url, "headers": headers})
        return _Client.resp


class StorageUploadUrlTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        models.Base.metadata.create_all(bind=database.engine)
        db = database.SessionLocal()
        db.add(models.ConstructionProject(id="job1", name="Job", worker_emails=[AMY], manager_emails=[],
                                          executive_emails=[], deleted_at=""))
        db.add(models.NexusNote(id="note1", owner_email=AMY, kind="board", title="B"))
        db.commit()
        db.close()

    def setUp(self):
        _Client.calls = []
        _Client.resp = _Resp()
        self.user = {"email": AMY, "level": 1, "name": "Amy"}
        self.grants = {}
        app = FastAPI()
        app.include_router(su.router)
        app.dependency_overrides[get_current_user] = lambda: self.user
        self.client = TestClient(app)
        p1 = mock.patch.object(su.httpx, "Client", _Client)
        p2 = mock.patch.object(auth, "_module_level",
                               lambda email, mod, db: auth._MODULE_LEVEL_RANK[self.grants[mod]] if mod in self.grants else 0)
        p1.start()
        p2.start()
        self.addCleanup(p1.stop)
        self.addCleanup(p2.stop)

    def ask(self, bucket, path, ct="image/png", size=1000):
        return self.client.post("/storage/upload-url", json={"bucket": bucket, "path": path, "contentType": ct, "size": size})

    # ── the happy path and the Supabase call ──────────────────────────────
    def test_signs_with_service_key_and_returns_token(self):
        r = self.ask("ticket-evidence", "image-1733700000000-ab12cd.png")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["token"], "TOK123")
        self.assertEqual(r.json()["path"], "image-1733700000000-ab12cd.png")
        call = _Client.calls[0]
        self.assertEqual(call["url"], "https://proj.supabase.co/storage/v1/object/upload/sign/ticket-evidence/image-1733700000000-ab12cd.png")
        self.assertEqual(call["headers"]["Authorization"], "Bearer service-key")
        self.assertEqual(call["headers"]["x-upsert"], "false")

    def test_every_known_folder_is_taken(self):
        self.grants = {"accounting": "viewer", "investor-relations": "editor", "property-asset": "editor", "build-mode": "viewer"}
        ok = [
            ("item-photos", "item-photos/accept-a1-1733700000000-front.jpg", "image/jpeg"),
            ("item-photos", "items/_batch/1733700000000-x.png", "image/png"),
            ("item-photos", "items/it_9/1733700000000-x.png", "image/png"),
            ("checkout-photos", "checkout-photos/co1/1733700000000-x.png", "image/png"),
            ("checkout-photos", "receipt-photos/co1/1733700000000-x.png", "image/png"),
            ("return-photos", "co1/1733700000000.jpeg", "image/jpeg"),
            ("return-photos", "left/row1-1733700000000.png", "image/png"),
            ("qa-evidence", "rec-1733700000000-bug-recording.webm", "video/webm"),
            ("qa-evidence", "dev-notes/pin1/screenshot-1733700000000.png", "image/png"),
            ("task-files", "tasks/1733700000000-ab12cd.pdf", "application/pdf"),
            ("task-files", "whats-new/1733700000000-ab12cd.zip", "application/zip"),
            ("task-files", "notes/1733700000000-ab12cd.m4a", "audio/mp4"),
            ("task-files", "notes/boards/note1/1733700000000-ab12cd.png", "image/png"),
            ("task-files", "announcements/new/1733700000000-ab12cd.png", "image/png"),
            ("task-files", "forms/entry-key-1/1733700000000-ab12cd.jpg", "image/jpeg"),
            ("task-files", "incidents/new/1733700000000-scan.pdf", "application/pdf"),
            ("task-files", "accounting/loan-schedules/ln1/1733700000000-s.pdf", "application/pdf"),
            ("ir-documents", "commitments/f1/1733700000000-sub.pdf", "application/pdf"),
            ("ir-documents", "documents/general/1733700000000-k1.pdf", "application/pdf"),
            ("construction-media", "construction/job1/0b6f7c1e-1111-2222-3333-444455556666.jpg", "image/jpeg"),
            ("asset-files", "photos/gs-escondido/1733700000000-ab12cd.jpg", "image/jpeg"),
            ("asset-files", "documents/unfiled/1733700000000-ab12cd.pdf", "application/pdf"),
            ("document-images", "letterheads/1733700000000-logo.png", "image/png"),
            ("document-images", "doc1/imported-1733700000000-1.png", "image/png"),
            ("document-images", "email-theme/9a8b.png", "image/png"),
        ]
        for bucket, path, ct in ok:
            r = self.ask(bucket, path, ct)
            self.assertEqual(r.status_code, 200, f"{bucket}/{path}: {r.text}")

    # ── refusals ──────────────────────────────────────────────────────────
    def test_unauthenticated_refused(self):
        app = FastAPI()
        app.include_router(su.router)

        def nobody():
            raise HTTPException(401, "Not signed in")
        app.dependency_overrides[get_current_user] = nobody
        r = TestClient(app).post("/storage/upload-url", json={"bucket": "task-files", "path": "tasks/a.png", "contentType": "image/png", "size": 5})
        self.assertEqual(r.status_code, 401)
        self.assertEqual(_Client.calls, [])

    def test_unknown_bucket_refused(self):
        for b in ("avatars", "kb-media", "agent-dist", "", "task-files/../avatars"):
            self.assertEqual(self.ask(b, "tasks/a.png").status_code, 400, b)
        self.assertEqual(_Client.calls, [])

    def test_path_outside_the_folders_refused(self):
        for bucket, path in (("task-files", "other/a.png"), ("task-files", "a.png"),
                             ("ticket-evidence", "sub/a.png"), ("asset-files", "photos/a.png"),
                             ("construction-media", "elsewhere/job1/a.png"), ("item-photos", "x/y/z.png")):
            self.assertEqual(self.ask(bucket, path).status_code, 400, path)
        self.assertEqual(_Client.calls, [])

    def test_traversal_and_odd_paths_refused(self):
        for path in ("tasks/../avatars/a.png", "../a.png", "/tasks/a.png", "tasks//a.png", "tasks/./a.png",
                     "tasks/.hidden.png", "tasks\\a.png", "tasks/a b.png", "tasks/a%2e%2e.png", "tasks/a?.png",
                     "tasks/" + "a" * 600 + ".png", ""):
            self.assertEqual(self.ask("task-files", path).status_code, 400, path)
        self.assertEqual(_Client.calls, [])

    def test_type_caps(self):
        self.assertEqual(self.ask("item-photos", "items/i1/a.pdf", "application/pdf").status_code, 415)
        self.assertEqual(self.ask("document-images", "letterheads/a.html", "text/html").status_code, 415)
        for active in ("text/html", "image/svg+xml", "application/javascript", "application/xhtml+xml"):
            self.assertEqual(self.ask("task-files", "tasks/a.x", active).status_code, 415, active)
            self.assertEqual(self.ask("ticket-evidence", "a.x", active).status_code, 415, active)
        self.assertEqual(self.ask("task-files", "tasks/a.x", "not a type").status_code, 415)
        self.assertEqual(_Client.calls, [])

    def test_size_caps(self):
        self.assertEqual(self.ask("task-files", "tasks/a.png", size=0).status_code, 400)
        self.assertEqual(self.ask("task-files", "tasks/a.png", size=50 * su.MB + 1).status_code, 413)
        self.assertEqual(self.ask("document-images", "letterheads/a.png", size=10 * su.MB + 1).status_code, 413)
        self.assertEqual(self.ask("task-files", "tasks/a.png", size=50 * su.MB).status_code, 200)

    # ── record checks ─────────────────────────────────────────────────────
    def test_construction_job_must_be_yours(self):
        self.assertEqual(self.ask("construction-media", "construction/job1/a.jpg", "image/jpeg").status_code, 200)
        self.user = {"email": BOB, "level": 1}
        self.assertEqual(self.ask("construction-media", "construction/job1/a.jpg", "image/jpeg").status_code, 404)
        self.assertEqual(self.ask("construction-media", "construction/nojob/a.jpg", "image/jpeg").status_code, 404)

    def test_board_note_must_be_editable(self):
        self.assertEqual(self.ask("task-files", "notes/boards/note1/a.png").status_code, 200)
        self.user = {"email": BOB, "level": 5}
        self.assertEqual(self.ask("task-files", "notes/boards/note1/a.png").status_code, 404)

    def test_grants(self):
        cases = (("qa-evidence", "dev-notes/pin1/page-1.png", "image/png", "build-mode", "viewer"),
                 ("ir-documents", "commitments/f1/a.pdf", "application/pdf", "investor-relations", "editor"),
                 ("task-files", "accounting/liability-recons/l1/a.pdf", "application/pdf", "accounting", "viewer"),
                 ("asset-files", "documents/p1/a.pdf", "application/pdf", "property-asset", "editor"))
        for bucket, path, ct, mod, lvl in cases:
            self.grants = {}
            self.assertEqual(self.ask(bucket, path, ct).status_code, 403, path)
            self.grants = {mod: lvl}
            self.assertEqual(self.ask(bucket, path, ct).status_code, 200, path)

    def test_storage_refusal_is_not_a_token(self):
        _Client.resp = _Resp(400, {"error": "nope"})
        self.assertEqual(self.ask("task-files", "tasks/a.png").status_code, 502)
        _Client.resp = _Resp(200, {"url": "/object/upload/sign/x"})
        self.assertEqual(self.ask("task-files", "tasks/a.png").status_code, 502)

    def test_unconfigured_storage_is_503(self):
        with mock.patch.dict(os.environ, {"SUPABASE_SERVICE_KEY": ""}):
            self.assertEqual(self.ask("task-files", "tasks/a.png").status_code, 503)


if __name__ == "__main__":
    unittest.main()
