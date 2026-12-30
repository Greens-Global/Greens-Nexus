"""Construction, the 12/29/2026 build - outside links (Neil, 12/29/2026).

Pins:
  * a made-up, expired or turned-off link, or one of the other kind, is
    answered BEFORE the upload's body is read (the form is never parsed);
  * a body with no Content-Length is counted as it arrives and refused past
    the cap; a small one is untouched;
  * a file is what its first bytes say it is: a program sent as a PDF is
    refused and nothing is stored; a JPEG mislabeled as a PDF is a JPEG;
  * each file of an RFI answer is a media row (kind `document`) queued for
    the Egnyte record copy under the job's RFIs folder;
  * link dicts and the public page carry the jobsite-local days
    (`expiresOn`, `doneOn`), not UTC's;
  * a second Done tapped while the first is landing is refused: the task is
    read again under its lock.

Run: python -m pytest test_construction_r3_d_outside.py -q -p no:cacheprovider
"""
import os
import tempfile
from unittest import mock

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"
os.environ["NEXUS_SKIP_AUTH"] = "true"
os.environ["SUPABASE_URL"] = "https://proj.supabase.co"
os.environ["SUPABASE_SERVICE_KEY"] = "service-key"
os.environ.pop("ANTHROPIC_API_KEY", None)

from starlette.requests import Request  # noqa: E402

import construction_worker   # noqa: E402
import database              # noqa: E402
import models                # noqa: E402
from construction_jobs_testkit import MGR_A, JobsBase, iso  # noqa: E402
from routers import construction_outside as co, esign  # noqa: E402
from services import construction_storage as storage  # noqa: E402

PNG = ("done.png", b"\x89PNG\r\n\x1a\n-fake-", "image/png")
BOUNDARY = "BOUND"


def multipart(mb: int):
    """A multipart body of about `mb` megabytes, as a generator: sent chunked,
    with no Content-Length."""
    def gen():
        yield (f"--{BOUNDARY}\r\nContent-Disposition: form-data; name=\"answer\"\r\n\r\nhi there\r\n"
               f"--{BOUNDARY}\r\nContent-Disposition: form-data; name=\"files\"; filename=\"a.pdf\"\r\n"
               "Content-Type: application/pdf\r\n\r\n%PDF-1.4 ").encode()
        for _ in range(mb):
            yield b"0" * (1024 * 1024)
        yield f"\r\n--{BOUNDARY}--\r\n".encode()
    return gen()


HEADERS = {"Content-Type": f"multipart/form-data; boundary={BOUNDARY}"}


class Base(JobsBase):
    tmp_db = _tmp.name

    def setUp(self):
        super().setUp()
        for m in (models.ConstructionOutsideLink, models.VendorCompliance):
            self.db.query(m).delete(synchronize_session=False)
        self.db.add(models.ConstructionRfi(id="r1", project_id="pa", number="RFI-001", subject="Footing depth",
                                           question="24 or 36 in?", status="open", document_urls=[], deleted_at="",
                                           created_at=iso()))
        self.db.add(models.ConstructionJobLink(id="lk1", project_id="pa", kind="sub", ref_id="V-100", created_at=iso(),
                                               ended_at="", note="Plumbing"))
        self.db.add(models.VendorCompliance(vendor_id="V-100", vendor_name="Acme Plumbing"))
        self.db.commit()
        self.puts = []
        self._p = [mock.patch.object(esign, "_storage_put",
                                     side_effect=lambda *a, **k: (self.puts.append(a[1]), esign._StorageResult(True))[1]),
                   mock.patch.object(storage, "fetch_url", side_effect=lambda u, pid=None: f"{u}?signed=1"),
                   mock.patch.object(co, "_mail", return_value=None)]
        for p in self._p:
            p.start()

    def tearDown(self):
        for p in self._p:
            p.stop()
        super().tearDown()

    def link(self, kind="rfi", ref="r1"):
        self.as_(MGR_A)
        r = self.client.post("/construction/projects/pa/outside-links",
                             json={"kind": kind, "ref_id": ref, "name": "Morgan Arch", "email": "morgan@archfirm.com"})
        self.assertEqual(r.status_code, 201, r.text)
        return r.json()["url"].rsplit("/", 1)[-1], r.json()

    def punch_item(self, tid="t1"):
        self.as_(MGR_A)
        r = self.client.post("/construction/projects/pa/punch", json={"id": tid, "title": "Fix the leak"})
        self.assertIn(r.status_code, (200, 201), r.text)
        tid = r.json().get("id") or tid
        self.assertEqual(self.client.post(f"/construction/punch/{tid}/sub", json={"vendor_id": "V-100"}).status_code, 200)
        return tid


class TokenFirst(Base):
    def test_a_bad_link_is_answered_before_the_upload_is_read(self):
        tok, made = self.link()
        sub_tok, _ = self.link("sub", "V-100")
        with mock.patch.object(Request, "form", side_effect=AssertionError("the body was read")) as form:
            r = self.client.post(f"/construction-outside/{'x' * 43}/answer", content=multipart(2), headers=HEADERS)
            self.assertEqual((r.status_code, r.json()["detail"]), (404, "This link is not valid."))
            # A link of the other kind is not this route's either.
            self.assertEqual(self.client.post(f"/construction-outside/{sub_tok}/answer", content=multipart(1),
                                              headers=HEADERS).status_code, 404)
            self.client.post(f"/construction/outside-links/{made['id']}/revoke")
            r = self.client.post(f"/construction-outside/{tok}/answer", content=multipart(1), headers=HEADERS)
            self.assertEqual(r.status_code, 410)
            self.assertFalse(form.called)
        self.assertEqual(self.puts, [])

    def test_a_good_link_still_answers(self):
        tok, _ = self.link()
        r = self.client.post(f"/construction-outside/{tok}/answer", data={"answer": "Go to 36 in."},
                             files=[("files", ("sketch.pdf", b"%PDF-1.4 x", "application/pdf"))])
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self.fresh(models.ConstructionRfi, "r1").status, "answered")


class BodyCap(Base):
    def test_a_body_with_no_length_is_counted_as_it_arrives(self):
        tok, _ = self.link()
        r = self.client.post(f"/construction-outside/{tok}/answer", content=multipart(62), headers=HEADERS)
        self.assertEqual((r.status_code, r.json()["detail"]), (413, "That upload is too large."))
        self.assertEqual(self.fresh(models.ConstructionRfi, "r1").status, "open")
        self.assertEqual(self.puts, [])
        # One under the cap goes through as before.
        r = self.client.post(f"/construction-outside/{tok}/answer", content=multipart(1), headers=HEADERS)
        self.assertEqual(r.status_code, 200, r.text)


class RealFiles(Base):
    def test_a_file_is_what_its_first_bytes_say(self):
        tok, _ = self.link()
        r = self.client.post(f"/construction-outside/{tok}/answer", data={"answer": "see the file"},
                             files=[("files", ("x.pdf", b"MZ\x90\x00 not a pdf", "application/pdf"))])
        self.assertEqual(r.status_code, 422, r.text)
        self.assertIn("PDF or a photo", r.json()["detail"])
        self.assertEqual(self.puts, [])                                        # nothing stored
        self.assertEqual(self.fresh(models.ConstructionRfi, "r1").status, "open")
        # A photo sent under the wrong label is filed as the photo it is.
        r = self.client.post(f"/construction-outside/{tok}/answer", data={"answer": "see the photo"},
                             files=[("files", ("x.pdf", b"\xff\xd8\xff\xe0 jpeg bytes", "application/pdf"))])
        self.assertEqual(r.status_code, 200, r.text)
        self.assertTrue(self.puts[0].endswith(".jpg"), self.puts)

    def test_each_answer_file_is_a_record_the_sweep_files_under_rfis(self):
        tok, _ = self.link()
        r = self.client.post(f"/construction-outside/{tok}/answer", data={"answer": "Go to 36 in."},
                             files=[("files", ("sketch.pdf", b"%PDF-1.4 x", "application/pdf")),
                                    ("files", PNG)])
        self.assertEqual(r.status_code, 200, r.text)
        rows = self.db.query(models.ConstructionMedia).filter_by(project_id="pa", kind="document").all()
        self.assertEqual(sorted(m.mime_type for m in rows), ["application/pdf", "image/png"])
        self.assertEqual({m.egnyte_status for m in rows}, {"pending"})
        self.assertEqual({m.url for m in rows}, set(self.fresh(models.ConstructionRfi, "r1").document_urls))
        jobs = self.db.query(models.ConstructionAIJob).filter(
            models.ConstructionAIJob.subject_id.in_([m.id for m in rows])).all()
        self.assertEqual({j.kind for j in jobs}, {"egnyte_sync"})              # never a thumbnail job: not a job photo
        # ... and never on the photo timeline.
        self.as_(MGR_A)
        self.assertEqual(self.client.get("/construction/projects/pa/timeline?kind=all").json()["photos"], [])
        # Where the sweep files it.
        sent = {}
        m = rows[0]
        with mock.patch.object(construction_worker, "media_folder", return_value="/Shared/P/Construction/J/Daily Logs/2026-11/2026-11-03"), \
                mock.patch.object(construction_worker.egnyte_svc, "create_folder", side_effect=lambda f: sent.setdefault("folder", f)), \
                mock.patch.object(construction_worker.egnyte_svc, "upload_file"), \
                mock.patch.object(construction_worker.egnyte_svc, "web_url", return_value="https://e/x"), \
                mock.patch.object(construction_worker.httpx, "Client") as client:
            client.return_value.__enter__.return_value.get.return_value = mock.Mock(content=b"%PDF-1.4 x", raise_for_status=lambda: None)
            construction_worker._file_one(self.db, m)
        self.assertEqual(sent["folder"], "/Shared/P/Construction/J/RFIs")


class LocalDays(Base):
    def test_the_days_shown_are_the_jobsites_own(self):
        tok, made = self.link("sub", "V-100")
        link = self.db.get(models.ConstructionOutsideLink, made["id"])
        link.expires_at = "2099-01-11T01:00:00+00:00"            # 5:00 PM on 01/10 on site (Pacific)
        self.db.commit()
        listed = self.client.get("/construction/projects/pa/outside-links").json()["links"][0]
        self.assertEqual(listed["expiresOn"], "2099-01-10")
        self.assertEqual(made["expiresOn"][:4], made["expiresAt"][:4])
        page = self.client.get(f"/construction-outside/{tok}").json()
        self.assertEqual(page["expiresOn"], "2099-01-10")
        tid = self.punch_item()
        r = self.client.post(f"/construction-outside/{tok}/done/{tid}", files={"photo": PNG})
        self.assertEqual(r.status_code, 200, r.text)
        meta = self.db.query(models.ConstructionPunchMeta).filter_by(task_id=tid).one()
        meta.done_at = "2026-11-04T02:00:00+00:00"               # 6:00 PM on 11/03 on site
        self.db.commit()
        item = self.client.get(f"/construction-outside/{tok}").json()["items"][0]
        self.assertEqual((item["done"], item["doneOn"]), (True, "2026-11-03"))


class DoneOnce(Base):
    def test_a_second_done_landing_at_the_same_moment_is_refused(self):
        tok, _ = self.link("sub", "V-100")
        tid = self.punch_item()
        real = co._punch_items

        def then_another_request_finishes(db, p, vendor_id):
            out = real(db, p, vendor_id)                         # this request has the task in hand, not done ...
            other = database.SessionLocal()
            try:
                t = other.get(models.Task, tid)
                t.completed = True                               # ... and the first tap lands meanwhile
                other.commit()
            finally:
                other.close()
            return out
        with mock.patch.object(co, "_punch_items", side_effect=then_another_request_finishes):
            r = self.client.post(f"/construction-outside/{tok}/done/{tid}", files={"photo": PNG})
        self.assertEqual((r.status_code, r.json()["detail"]), (409, "That punch item is already done."))
        self.assertEqual(self.puts, [])                          # no second photo
