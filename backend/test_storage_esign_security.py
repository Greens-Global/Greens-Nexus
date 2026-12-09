"""Storage paths, Nexus Sign management and the file viewer (12/09/2026).

Pins the fixes from the storage / Nexus Sign security pass:

  - a receipt or Ask HR path is a plain key under the person's own folder -
    '..', '%', '//' and the rest are refused when saved AND when signed
    (a claim saved before the check still cannot sign another object);
  - an upload is stored under the type its BYTES are, never the client's;
  - a Files (Documents) grant holder reminds, voids, corrects and copies the
    signing link of only the envelopes they sent (404 for anyone else's);
  - a template attachment is a key under esign/templates/;
  - the access-code count runs under a row lock and locks out at the limit;
  - the audit address is client_ip's, never the first forwarded hop;
  - /files/view opens ir-documents and task-files/incidents/ only for the
    owning module's readers.

    python -m unittest test_storage_esign_security -v
"""
import io
import json
import os
import tempfile
import unittest
from unittest import mock

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

from fastapi import BackgroundTasks, HTTPException  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402
from sqlalchemy.orm import Query  # noqa: E402

import auth  # noqa: E402
import cache  # noqa: E402
import database  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402
import storage_paths  # noqa: E402
from routers import esign  # noqa: E402
from routers import files as files_router  # noqa: E402
from routers import reimbursements as reimb  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)

D = "@greensglobal.com"
SENDER = "sam.sender" + D       # People editor
FILES = "fay.files" + D         # Files editor only
FILES_FULL = "fred.files" + D   # Files full only (void, correct)
PLAIN = "pat.plain" + D         # an employee with no grant
REPORTER = "rita.reporter" + D
INVESTOR = "ivy.investor" + D
OWNER = "olive.owner" + D
CO = "co-sec"
BASE = "https://example.supabase.co"


def _pdf() -> bytes:
    from reportlab.pdfgen import canvas
    buf = io.BytesIO()
    c = canvas.Canvas(buf)
    c.drawString(100, 700, "Addendum")
    c.showPage()
    c.save()
    return buf.getvalue()


def U(email, level=1, **kw):
    return {"email": email, "role": "employee", "level": level, **kw}


class _Req:
    def __init__(self, headers=None):
        self.headers = headers or {}
        self.client = None


class _Resp:
    def __init__(self, ok=True, data=None):
        self.is_success = ok
        self.status_code = 200 if ok else 500
        self._data = data or {}
        self.text = ""

    def json(self):
        return self._data


def tearDownModule():
    database.engine.dispose()
    try:
        os.remove(_tmp_db.name)
    except (FileNotFoundError, PermissionError):
        pass


class Base(unittest.TestCase):
    pass


# ── storage_paths ───────────────────────────────────────────────────────────

class StoragePathTests(Base):
    def test_plain_keys_pass_and_walks_fail(self):
        mine = "reimbursements/pat.plain@greensglobal.com/"
        self.assertTrue(storage_paths.safe_object_path(mine + "abc-receipt..pdf", mine))
        for bad in ("reimbursements/pat.plain@greensglobal.com/../../esign/x/final.pdf",
                    mine + "../x", mine + "./x", mine + "a/../../b", mine + "%2e%2e/x",
                    mine + "a//b", mine + "a\\..\\b", "/" + mine + "x", mine + "x\x00",
                    mine + "x?y", mine, "reimbursements/someone.else@greensglobal.com/x", ""):
            self.assertFalse(storage_paths.safe_object_path(bad, mine), bad)

    def test_sniff_reads_the_bytes(self):
        self.assertEqual(storage_paths.sniff_upload_type(b"%PDF-1.7 ..."), "application/pdf")
        self.assertEqual(storage_paths.sniff_upload_type(b"\x89PNG\r\n\x1a\nxxxx"), "image/png")
        self.assertEqual(storage_paths.sniff_upload_type(b"\xff\xd8\xff\xe0xx"), "image/jpeg")
        self.assertEqual(storage_paths.sniff_upload_type(b"\x00\x00\x00\x18ftypheic"), "image/heic")
        for evil in (b"<html><script>alert(1)</script>", b"<svg xmlns='http://www.w3.org/2000/svg'/>", b""):
            self.assertEqual(storage_paths.sniff_upload_type(evil), "application/octet-stream")


# ── reimbursements and Ask HR ───────────────────────────────────────────────

class ReceiptTests(Base):
    def setUp(self):
        self.db = database.SessionLocal()
        self.db.query(models.ExpenseReimbursement).delete()
        self.db.commit()
        self._saved = (reimb._SUPABASE_URL, reimb._storage_headers)
        reimb._SUPABASE_URL, reimb._storage_headers = BASE, (lambda: {"apikey": "k"})

    def tearDown(self):
        reimb._SUPABASE_URL, reimb._storage_headers = self._saved
        self.db.close()

    def test_own_receipts_refuses_a_walk_and_keeps_a_real_one(self):
        me = U(PLAIN)
        ok = reimb._own_receipts(me, [reimb.ReceiptRef(path=f"reimbursements/{PLAIN}/u-1-r.pdf", name="r.pdf")])
        self.assertEqual(ok[0]["path"], f"reimbursements/{PLAIN}/u-1-r.pdf")
        for bad in (f"reimbursements/{PLAIN}/../../esign/rid/final.pdf",
                    f"reimbursements/{PLAIN}/%2e%2e/%2e%2e/esign/rid/final.pdf",
                    f"reimbursements/{PLAIN}//x"):
            with self.assertRaises(HTTPException) as cm:
                reimb._own_receipts(me, [reimb.ReceiptRef(path=bad)])
            self.assertEqual(cm.exception.status_code, 400)

    def _claim(self, path):
        r = models.ExpenseReimbursement(id="r-1", employee_email=PLAIN, approver_email=OWNER,
                                        receipts=[{"path": path, "name": "r"}], status="submitted",
                                        history=[], created_at="", updated_at="")
        self.db.add(r)
        self.db.commit()
        return r

    def test_a_saved_walk_never_signs(self):
        self._claim(f"reimbursements/{PLAIN}/../../esign/rid/final.pdf")
        with mock.patch.object(reimb.httpx, "post") as post:
            with self.assertRaises(HTTPException) as cm:
                reimb.receipt_url("r-1", 0, U(PLAIN), self.db)
        self.assertEqual(cm.exception.status_code, 404)
        post.assert_not_called()

    def test_a_real_receipt_signs_quoted(self):
        self._claim(f"reimbursements/{PLAIN}/u-1-r.pdf")
        seen = []

        def _post(url, **kw):
            seen.append(url)
            return _Resp(True, {"signedURL": "/object/sign/hr-docs/x?token=t"})
        with mock.patch.object(reimb.httpx, "post", _post):
            out = reimb.receipt_url("r-1", 0, U(PLAIN), self.db)
        self.assertIn("token=t", out["url"])
        self.assertTrue(seen[0].endswith("/reimbursements/pat.plain%40greensglobal.com/u-1-r.pdf"), seen[0])

    def test_upload_is_stored_under_the_sniffed_type(self):
        seen = {}

        def _post(url, headers=None, **kw):
            seen["ctype"] = headers.get("Content-Type")
            return _Resp(True)

        class _F:
            content_type = "image/svg+xml"
            filename = "receipt.svg"
            file = io.BytesIO(b"<svg xmlns='http://www.w3.org/2000/svg'><script>x</script></svg>")
        with mock.patch.object(reimb.httpx, "post", _post):
            reimb.upload_receipt(_F(), U(PLAIN))
        self.assertEqual(seen["ctype"], "application/octet-stream")

        class _P(_F):
            content_type = "application/pdf"
            file = io.BytesIO(b"%PDF-1.4 body")
        with mock.patch.object(reimb.httpx, "post", _post):
            reimb.upload_receipt(_P(), U(PLAIN))
        self.assertEqual(seen["ctype"], "application/pdf")

    def test_ask_hr_refuses_a_walk_before_filing(self):
        import hr_tickets
        with mock.patch("routers.tickets.file_ticket") as filed:
            with self.assertRaises(HTTPException) as cm:
                hr_tickets.file_ask_hr(self.db, U(PLAIN), hr_tickets.KINDS[0], "Need a letter", BackgroundTasks(),
                                       attachment_path=f"self-requests/{PLAIN}/../../esign/rid/final.pdf")
        self.assertEqual(cm.exception.status_code, 400)
        filed.assert_not_called()


# ── Nexus Sign ──────────────────────────────────────────────────────────────

class EsignTests(Base):
    def setUp(self):
        self.client = TestClient(main.app)
        self._skip, auth.SKIP_AUTH = auth.SKIP_AUTH, True
        self._email = os.environ.get("NEXUS_DEV_EMAIL")
        db = database.SessionLocal()
        for m in (models.HrSignRequest, models.HrSignParty, models.HrSignEvent, models.NexusRole,
                  models.NexusGroup, models.NexusGroupMember, models.HrEntity, models.HrSignTemplate):
            db.query(m).delete()
        db.add(models.HrEntity(id=CO, name="Security Co"))
        db.add(models.NexusRole(email=OWNER, role="owner"))
        for gid, mods, who in (("g-send", "hr:editor", SENDER), ("g-files", "documents:editor", FILES),
                               ("g-full", "documents:full", FILES_FULL)):
            db.add(models.NexusGroup(id=gid, name=gid, allowed_modules=mods))
            db.add(models.NexusGroupMember(group_id=gid, email=who))
        db.commit()
        esign._ensure_document_classes(db)
        db.close()
        cache.module_grants.invalidate()
        auth._role_cache.clear()
        self._patched = [(esign, n, getattr(esign, n)) for n in
                         ("_storage_signed_url", "_storage_put", "_send_sign_email")]
        esign._storage_signed_url = lambda b, p, *a, **k: esign._StorageResult(
            True, json_data={"url": f"http://storage/{p}", "expiresIn": 60})
        esign._storage_put = lambda *a, **k: esign._StorageResult(True, json_data={})
        esign._send_sign_email = lambda *a, **k: (True, "")

    def tearDown(self):
        for obj, name, orig in self._patched:
            setattr(obj, name, orig)
        auth.SKIP_AUTH = self._skip
        if self._email is None:
            os.environ.pop("NEXUS_DEV_EMAIL", None)
        else:
            os.environ["NEXUS_DEV_EMAIL"] = self._email

    def _as(self, email):
        os.environ["NEXUS_DEV_EMAIL"] = email
        auth._role_cache.clear()

    def _send(self, by):
        self._as(by)
        payload = {"title": "Addendum", "entityId": CO, "routing": "sequential", "excludedAck": True,
                   "documentClass": "subcontract", "governingLaw": "", "message": "", "expiresOn": "",
                   "fields": [{"id": "sig1", "role": "p1", "type": "sign", "page": 0, "x": 0.1, "y": 0.6,
                               "w": 0.3, "h": 0.05, "required": True}],
                   "parties": [{"roleKey": "p1", "name": "Jordan Avery", "email": "jordan@example.com",
                                "kind": "external", "ordinal": 1, "partyRole": "signer"}]}
        r = self.client.post("/esign/requests/pdf", files={"file": ("A.pdf", _pdf(), "application/pdf")},
                             data={"payload": json.dumps(payload)})
        self.assertEqual(r.status_code, 200, r.text)
        rid = r.json()["id"]
        db = database.SessionLocal()
        pid = db.query(models.HrSignParty).filter(models.HrSignParty.request_id == rid).first().id
        db.close()
        return rid, pid

    def test_files_editor_manages_only_their_own_envelopes(self):
        theirs, tpid = self._send(SENDER)
        own, opid = self._send(FILES)
        self._as(FILES)
        self.assertEqual(self.client.post(f"/esign/requests/{theirs}/remind").status_code, 404)
        self.assertEqual(self.client.get(f"/esign/requests/{theirs}/parties/{tpid}/link").status_code, 404)
        self.assertEqual(self.client.post(f"/esign/requests/{own}/remind").status_code, 200)
        self.assertEqual(self.client.get(f"/esign/requests/{own}/parties/{opid}/link").status_code, 200)

    def test_files_full_voids_and_corrects_only_their_own(self):
        theirs, tpid = self._send(SENDER)
        own, opid = self._send(FILES_FULL)
        self._as(FILES_FULL)
        fix = {"email": "fred.files" + D}
        self.assertEqual(self.client.patch(f"/esign/requests/{theirs}/parties/{tpid}", json=fix).status_code, 404)
        self.assertEqual(self.client.post(f"/esign/requests/{theirs}/void").status_code, 404)
        self.assertEqual(self.client.patch(f"/esign/requests/{own}/parties/{opid}",
                                           json={"name": "Jordan A. Avery"}).status_code, 200)
        self.assertEqual(self.client.post(f"/esign/requests/{own}/void").status_code, 200)
        db = database.SessionLocal()
        self.assertEqual(db.get(models.HrSignRequest, theirs).status, "pending")
        db.close()

    def test_people_sender_still_manages_any_envelope(self):
        theirs, _ = self._send(FILES)
        self._as(SENDER)
        self.assertEqual(self.client.post(f"/esign/requests/{theirs}/remind").status_code, 200)

    def test_template_attachments_stay_under_esign_templates(self):
        self._as(SENDER)
        for bad in ("esign/some-rid/final.pdf", "esign/templates/../some-rid/final.pdf",
                    "reimbursements/x/y.pdf"):
            r = self.client.get("/esign/templates/attachment-url", params={"path": bad})
            self.assertEqual(r.status_code, 400, bad)
            r = self.client.post("/esign/templates", json={"name": "T", "attachments": [{"name": "a", "path": bad}]})
            self.assertEqual(r.status_code, 400, bad)
        self.assertEqual(self.client.get("/esign/templates/attachment-url",
                                         params={"path": "esign/templates/u-1-a.pdf"}).status_code, 200)
        r = self.client.post("/esign/templates", json={"name": "T", "attachments": [
            {"name": "a", "path": "esign/templates/u-1-a.pdf"}]})
        self.assertEqual(r.status_code, 200, r.text)

    def test_access_code_locks_the_party_and_locks_out(self):
        rid, pid = self._send(SENDER)
        db = database.SessionLocal()
        db.query(models.HrSignParty).filter(models.HrSignParty.id == pid).update({"access_code": "blue-heron"})
        db.commit()
        req = db.get(models.HrSignRequest, rid)
        party = db.get(models.HrSignParty, pid)
        locks = []
        orig = Query.with_for_update

        def _spy(self_q, *a, **k):
            locks.append(1)
            return orig(self_q, *a, **k)
        with mock.patch.object(Query, "with_for_update", _spy):
            for _ in range(esign._CODE_LOCKOUT_ATTEMPTS):
                self.assertFalse(esign._check_access_code(db, req, party, "wrong", _Req()))
            with self.assertRaises(HTTPException) as cm:
                esign._check_access_code(db, req, party, "blue-heron", _Req())
        self.assertEqual(cm.exception.status_code, 429)
        self.assertGreaterEqual(len(locks), esign._CODE_LOCKOUT_ATTEMPTS + 1)
        db.refresh(party)
        self.assertEqual(party.failed_auth_count, esign._CODE_LOCKOUT_ATTEMPTS)
        db.close()

    def test_the_audit_address_is_not_the_callers_first_hop(self):
        ip, _ = esign._client_meta(_Req({"x-forwarded-for": "6.6.6.6, 20.30.40.50:4431"}))
        self.assertEqual(ip, "20.30.40.50")

    def test_public_uploads_read_no_more_than_the_cap(self):
        asked = []

        class _F:
            filename = "x.pdf"

            class file:
                @staticmethod
                def read(n=-1):
                    asked.append(n)
                    return b""
        with self.assertRaises(HTTPException):
            esign._record_paper(None, mock.Mock(id="r"), mock.Mock(id="p"), _F(), "", "", how="", check="")
        self.assertEqual(asked, [esign.sign_uploads.MAX_BYTES + 1])


# ── /files/view ─────────────────────────────────────────────────────────────

class FileViewTests(Base):
    def setUp(self):
        self._saved = (files_router._SUPABASE_URL, files_router._SERVICE_KEY, files_router._sign)
        files_router._SUPABASE_URL, files_router._SERVICE_KEY = BASE, "k"
        files_router._sign = lambda b, p: f"{BASE}/signed/{b}/{p}"
        self.db = database.SessionLocal()
        for m in (models.IrInvestor, models.IrCommitment, models.IrDocument, models.NexusGroup,
                  models.NexusGroupMember, models.NexusAccessScope, models.NexusRole, models.HrIncident,
                  models.HrIncidentEvidence):
            self.db.query(m).delete()
        self.db.add(models.NexusRole(email=OWNER, role="owner"))
        self.db.add(models.NexusGroup(id="g-inv", name="Investor", allowed_modules="investor-relations:viewer"))
        self.db.add(models.NexusGroupMember(group_id="g-inv", email=INVESTOR))
        self.db.add(models.NexusAccessScope(id="s1", email=INVESTOR, module_id="investor-relations",
                                            scope_id="fund-1"))
        self.db.add(models.IrInvestor(id="inv-1", display_name="Ivy", email=INVESTOR))
        self.db.add(models.IrCommitment(id="c-1", fund_id="fund-1", investor_id="inv-1"))
        self.k1 = f"{BASE}/storage/v1/object/public/ir-documents/documents/fund-1/1-k1.pdf"
        self.other = f"{BASE}/storage/v1/object/public/ir-documents/documents/fund-1/2-other-k1.pdf"
        self.db.add(models.IrDocument(id="d-1", fund_id="fund-1", investor_id="inv-1", title="K-1",
                                      file_url=self.k1))
        self.db.add(models.IrDocument(id="d-2", fund_id="fund-1", investor_id="inv-2", title="K-1",
                                      file_url=self.other))
        self.ev = f"{BASE}/storage/v1/object/public/task-files/incidents/new/1-photo.jpg"
        self.db.add(models.HrIncident(id="i-1", case_no="INC-1", employee_email="ed.employee" + D,
                                      reported_by=REPORTER, status="submitted"))
        self.db.add(models.HrIncidentEvidence(id="e-1", incident_id="i-1", file_url=self.ev))
        self.db.commit()
        cache.module_grants.invalidate()
        auth._role_cache.clear()

    def tearDown(self):
        files_router._SUPABASE_URL, files_router._SERVICE_KEY, files_router._sign = self._saved
        self.db.close()

    def _view(self, u, user):
        return files_router.view_file(u=u, download=0, user=user, db=self.db)

    def _refused(self, u, user):
        with self.assertRaises(HTTPException) as cm:
            self._view(u, user)
        self.assertEqual(cm.exception.status_code, 404)

    def test_ir_documents_open_for_ir_readers_only(self):
        self._refused(self.k1, U(PLAIN))
        self.assertEqual(self._view(self.k1, U(OWNER, level=5)).status_code, 302)
        self.assertEqual(self._view(self.k1, U(INVESTOR)).status_code, 302)      # their own K-1
        self._refused(self.other, U(INVESTOR))                                   # another member's

    def test_incident_files_open_for_the_case_only(self):
        self._refused(self.ev, U(PLAIN))
        self.assertEqual(self._view(self.ev, U(REPORTER)).status_code, 302)
        self._refused(f"{BASE}/storage/v1/object/public/task-files/incidents/new/9-unlinked.jpg", U(REPORTER))

    def test_other_buckets_are_unchanged(self):
        u = f"{BASE}/storage/v1/object/public/task-files/tasks/t-1/a.png"
        self.assertEqual(self._view(u, U(PLAIN)).status_code, 302)


if __name__ == "__main__":
    unittest.main()
