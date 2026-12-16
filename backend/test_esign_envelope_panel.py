"""The envelope panel (Neil, 12/01/2026): the document with every field marked,
Send Again and Change Expiration.

The panel showed who and when, never the document, and the only thing that
could be fixed on an envelope that was out was a recipient. These pin the three
routes behind the new panel:

  GET   /esign/requests/{rid}/document    the SOURCE pages and where each box
                                          sits - never a value written in one
  GET   /esign/requests/{rid}/again       what the Send wizard needs to start a
                                          new envelope from this one
  PATCH /esign/requests/{rid}/expiration  a new last day for one still out

    python -m unittest test_esign_envelope_panel -v
"""
import io
import json
import os
import tempfile
import unittest
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

from fastapi.testclient import TestClient  # noqa: E402

import auth  # noqa: E402
import cache  # noqa: E402
import database  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402
from routers import esign  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)

D = "@greensglobal.com"
SENDER = "sam.sender" + D      # People editor: sends, reminds, changes the date
READER = "rae.reader" + D      # People viewer: reads envelopes, sends nothing
FILES = "fay.files" + D        # Files editor only: her own envelopes and no others
OWNER = "olive.owner" + D
CO = "co-envelope-panel"


def _pdf() -> bytes:
    from reportlab.pdfgen import canvas
    buf = io.BytesIO()
    c = canvas.Canvas(buf)
    c.drawString(100, 700, "Rental Addendum")
    c.showPage()
    c.save()
    return buf.getvalue()


def _day(offset: int) -> str:
    return (datetime.now(ZoneInfo("America/Los_Angeles")) + timedelta(days=offset)).strftime("%Y-%m-%d")


class EnvelopePanelTests(unittest.TestCase):
    @classmethod
    def tearDownClass(cls):
        database.engine.dispose()
        try:
            os.remove(_tmp_db.name)
        except (FileNotFoundError, PermissionError):
            pass

    def setUp(self):
        self.client = TestClient(main.app)
        self._skip, auth.SKIP_AUTH = auth.SKIP_AUTH, True
        self._email = os.environ.get("NEXUS_DEV_EMAIL")
        db = database.SessionLocal()
        for m in (models.HrSignRequest, models.HrSignParty, models.HrSignEvent, models.NexusRole,
                  models.NexusGroup, models.NexusGroupMember, models.HrEntity):
            db.query(m).delete()
        db.add(models.HrEntity(id=CO, name="Envelope Panel Co"))
        db.add(models.NexusRole(email=OWNER, role="owner"))
        db.add(models.NexusGroup(id="g-send", name="People Editors", allowed_modules="hr:editor"))
        db.add(models.NexusGroup(id="g-read", name="People Viewers", allowed_modules="hr:viewer"))
        db.add(models.NexusGroup(id="g-files", name="Files Editors", allowed_modules="documents:editor"))
        db.add(models.NexusGroupMember(group_id="g-send", email=SENDER))
        db.add(models.NexusGroupMember(group_id="g-read", email=READER))
        db.add(models.NexusGroupMember(group_id="g-files", email=FILES))
        db.commit()
        esign._ensure_document_classes(db)
        db.close()
        cache.module_grants.invalidate()
        auth._role_cache.clear()
        self._patched = [(esign, name, getattr(esign, name)) for name in
                         ("_storage_signed_url", "_storage_put", "_send_sign_email")]
        self.links = []

        def _signed(bucket, path, *a, **k):
            self.links.append(path)
            return esign._StorageResult(True, json_data={"url": f"http://storage/{path}", "expiresIn": 60})

        esign._storage_signed_url = _signed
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

    # ── helpers ──────────────────────────────────────────────────────────

    def _as(self, email):
        os.environ["NEXUS_DEV_EMAIL"] = email
        auth._role_cache.clear()

    def _send(self, by=SENDER, signers=1, expires=""):
        self._as(by)
        parties = [{"roleKey": f"p{i + 1}", "name": name, "email": mail, "kind": "external",
                    "ordinal": i + 1, "partyRole": "signer"}
                   for i, (name, mail) in enumerate([("Jordan Avery", "jordan@example.com"),
                                                     ("Dana Whitfield", "dana@example.com")][:signers])]
        fields = []
        for i in range(signers):
            fields += [{"id": f"sig{i + 1}", "role": f"p{i + 1}", "type": "sign", "page": 0,
                        "x": 0.1, "y": 0.6 + i * 0.1, "w": 0.3, "h": 0.05, "required": True},
                       {"id": f"date{i + 1}", "role": f"p{i + 1}", "type": "date", "page": 0,
                        "x": 0.5, "y": 0.6 + i * 0.1, "w": 0.15, "h": 0.04, "required": True}]
        payload = {"title": "Unit 214 Rental Addendum", "entityId": CO, "routing": "sequential",
                   "excludedAck": True, "documentClass": "subcontract", "governingLaw": "",
                   "message": "Please sign by Friday.", "expiresOn": expires,
                   "fields": fields, "parties": parties}
        r = self.client.post("/esign/requests/pdf", files={"file": ("Addendum.pdf", _pdf(), "application/pdf")},
                             data={"payload": json.dumps(payload)})
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()["id"]

    def _row(self, rid):
        db = database.SessionLocal()
        try:
            return db.query(models.HrSignRequest).filter(models.HrSignRequest.id == rid).first()
        finally:
            db.close()

    def _events(self, rid):
        db = database.SessionLocal()
        try:
            return [(e.type, e.detail) for e in db.query(models.HrSignEvent)
                    .filter(models.HrSignEvent.request_id == rid).order_by(models.HrSignEvent.seq).all()]
        finally:
            db.close()

    def _mark_signed(self, rid, role, values=None):
        db = database.SessionLocal()
        p = db.query(models.HrSignParty).filter(models.HrSignParty.request_id == rid,
                                                models.HrSignParty.role_key == role).first()
        p.status, p.signed_at, p.field_values = "signed", "2026-12-01T18:00:00+00:00", values or {}
        db.commit()
        db.close()

    # ── "1 party" ────────────────────────────────────────────────────────

    def test_the_trail_says_one_party_and_two_parties(self):
        one, two = self._send(signers=1), self._send(signers=2)
        self.assertIn("- 1 party (sequential)", dict(self._events(one))["created"])
        self.assertIn("- 2 parties (sequential)", dict(self._events(two))["created"])

    # ── the document ─────────────────────────────────────────────────────

    def test_the_document_comes_with_every_field_marked_and_no_values(self):
        rid = self._send(signers=2)
        self._mark_signed(rid, "p1", {"sig1": "Jordan Avery", "secret-note": "4111 1111 1111 1111"})
        self._as(READER)
        r = self.client.get(f"/esign/requests/{rid}/document")
        self.assertEqual(r.status_code, 200, r.text)
        out = r.json()
        self.assertEqual(out["source"], "pdf")
        self.assertEqual(len(out["documents"]), 1)
        doc = out["documents"][0]
        self.assertEqual(doc["url"], f"http://storage/{self._row(rid).pdf_storage_path}")
        self.assertEqual([(f["id"], f["type"], f["state"]) for f in doc["fields"]],
                         [("sig1", "sign", "signed"), ("date1", "date", "signed"),
                          ("sig2", "sign", "waiting"), ("date2", "date", "waiting")])
        first = doc["fields"][0]
        self.assertEqual((first["page"], first["x"], first["w"]), (0, 0.1, 0.3))
        self.assertTrue(first["partyId"])
        self.assertNotIn("4111 1111 1111 1111", r.text)
        self.assertNotIn("value", first)

    def test_the_source_is_linked_never_the_sealed_copy(self):
        rid = self._send()
        db = database.SessionLocal()
        db.query(models.HrSignRequest).filter(models.HrSignRequest.id == rid).update(
            {"final_pdf_path": "esign/final/sealed.pdf", "status": "completed"})
        db.commit()
        db.close()
        self.links.clear()
        self._as(SENDER)
        self.assertEqual(self.client.get(f"/esign/requests/{rid}/document").status_code, 200)
        self.assertEqual(self.links, [self._row(rid).pdf_storage_path])
        # Looking at the page is not a download: the legal trail gains nothing.
        self.assertNotIn("downloaded", [t for t, _ in self._events(rid)])

    def test_an_authored_template_comes_back_as_its_frozen_wording(self):
        db = database.SessionLocal()
        db.add(models.HrSignRequest(id="req-tpl", title="Policy", source="template", status="pending",
                                    entity_id=CO, created_by=SENDER, created_at="2026-12-01T00:00:00",
                                    body_snapshot=["I have read the gate policy.", "[[sign:employee]] [[date:employee]]"]))
        db.add(models.HrSignParty(id="p-tpl", request_id="req-tpl", role_key="employee", name="Priya Nair",
                                  email="priya" + D, kind="internal", ordinal=1, party_role="signer",
                                  status="notified", token="tok-tpl"))
        db.commit()
        db.close()
        self._as(SENDER)
        out = self.client.get("/esign/requests/req-tpl/document").json()
        self.assertEqual(out["documents"], [])
        self.assertEqual(out["body"][0], "I have read the gate policy.")
        self.assertEqual([(f["type"], f["role"], f["partyId"], f["state"]) for f in out["bodyFields"]],
                         [("sign", "employee", "p-tpl", "waiting"), ("date", "employee", "p-tpl", "waiting")])

    def test_a_pay_letter_keeps_its_gate(self):
        rid = self._send()
        db = database.SessionLocal()
        db.query(models.HrSignRequest).filter(models.HrSignRequest.id == rid).update({"prints_pay": 1})
        db.commit()
        db.close()
        self._as(SENDER)
        self.assertEqual(self.client.get(f"/esign/requests/{rid}/document").status_code, 403)
        self.assertEqual(self.client.get(f"/esign/requests/{rid}/again").status_code, 403)
        self._as(OWNER)
        self.assertEqual(self.client.get(f"/esign/requests/{rid}/document").status_code, 200)

    def test_a_files_editor_reaches_only_her_own_envelopes(self):
        hers, his = self._send(by=FILES), self._send(by=SENDER)
        self._as(FILES)
        self.assertEqual(self.client.get(f"/esign/requests/{hers}/document").status_code, 200)
        self.assertEqual(self.client.get(f"/esign/requests/{hers}/again").status_code, 200)
        self.assertEqual(self.client.patch(f"/esign/requests/{hers}/expiration",
                                           json={"expires_on": _day(5)}).status_code, 200)
        for call in (lambda: self.client.get(f"/esign/requests/{his}/document"),
                     lambda: self.client.get(f"/esign/requests/{his}/again"),
                     lambda: self.client.patch(f"/esign/requests/{his}/expiration", json={"expires_on": _day(5)})):
            self.assertEqual(call().status_code, 404)

    # ── Send Again ───────────────────────────────────────────────────────

    def test_send_again_hands_back_the_document_fields_and_people(self):
        rid = self._send(signers=2)
        db = database.SessionLocal()
        db.query(models.HrSignParty).filter(models.HrSignParty.request_id == rid).update({"access_code": "blue-heron"})
        db.commit()
        db.close()
        self._as(SENDER)
        r = self.client.get(f"/esign/requests/{rid}/again")
        self.assertEqual(r.status_code, 200, r.text)
        out = r.json()
        self.assertEqual((out["title"], out["source"], out["routing"], out["message"]),
                         ("Unit 214 Rental Addendum", "pdf", "sequential", "Please sign by Friday."))
        self.assertEqual(out["documentClass"], "subcontract")
        self.assertEqual(out["fileUrl"], f"http://storage/{self._row(rid).pdf_storage_path}")
        self.assertEqual([(p["roleKey"], p["name"], p["email"], p["kind"], p["partyRole"]) for p in out["parties"]],
                         [("p1", "Jordan Avery", "jordan@example.com", "external", "signer"),
                          ("p2", "Dana Whitfield", "dana@example.com", "external", "signer")])
        self.assertEqual([(f["id"], f["role"]) for f in out["fields"]],
                         [("sig1", "p1"), ("date1", "p1"), ("sig2", "p2"), ("date2", "p2")])
        # A code belongs to one envelope; the new one starts without it.
        self.assertNotIn("blue-heron", r.text)
        # Asking changes nothing on the envelope it came from.
        self.assertEqual(self._row(rid).status, "pending")
        self.assertEqual([t for t, _ in self._events(rid)].count("created"), 1)

    def test_send_again_is_for_senders_and_for_envelopes_nexus_sign_sent(self):
        rid = self._send()
        self._as(SENDER)
        mine = self.client.get(f"/esign/requests/{rid}").json()
        self.assertEqual((mine["canSend"], mine["canSendAgain"]), (True, True))
        self._as(READER)
        theirs = self.client.get(f"/esign/requests/{rid}").json()
        self.assertEqual((theirs["canSend"], theirs["canSendAgain"]), (False, False))
        self.assertEqual(self.client.get(f"/esign/requests/{rid}/again").status_code, 403)
        db = database.SessionLocal()
        db.query(models.HrSignRequest).filter(models.HrSignRequest.id == rid).update(
            {"link_kind": "hr_letter", "link_id": "x"})
        db.commit()
        db.close()
        self._as(SENDER)
        r = self.client.get(f"/esign/requests/{rid}/again")
        self.assertEqual(r.status_code, 409)
        self.assertIn("another part of Nexus", r.json()["detail"])
        linked = self.client.get(f"/esign/requests/{rid}").json()
        self.assertEqual((linked["canSend"], linked["canSendAgain"]), (True, False))

    def test_a_template_envelope_starts_again_from_its_template(self):
        db = database.SessionLocal()
        db.add(models.HrSignRequest(id="req-tpl2", title="Policy", source="template", status="voided",
                                    entity_id=CO, created_by=SENDER, created_at="2026-12-01T00:00:00",
                                    body_snapshot=["[[sign:employee]]"]))
        db.commit()
        db.close()
        self._as(SENDER)
        self.assertFalse(self.client.get("/esign/requests/req-tpl2").json()["canSendAgain"])
        r = self.client.get("/esign/requests/req-tpl2/again")
        self.assertEqual(r.status_code, 409)
        self.assertIn("from the template", r.json()["detail"])

    def test_send_again_says_so_when_the_file_is_gone(self):
        rid = self._send()
        esign._storage_signed_url = lambda *a, **k: esign._StorageResult(False, 404, text="gone")
        self._as(SENDER)
        r = self.client.get(f"/esign/requests/{rid}/again")
        self.assertEqual(r.status_code, 409)
        self.assertIn("no longer kept", r.json()["detail"])

    # ── Change Expiration ────────────────────────────────────────────────

    def test_a_new_last_day_is_kept_and_written_on_the_trail(self):
        rid = self._send(expires=_day(3))
        self._as(SENDER)
        r = self.client.patch(f"/esign/requests/{rid}/expiration", json={"expires_on": _day(10)})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["expiresOn"], _day(10))
        self.assertEqual(self._row(rid).expires_on, _day(10))
        us = lambda iso: datetime.strptime(iso, "%Y-%m-%d").strftime("%m/%d/%Y")  # noqa: E731
        kind, detail = self._events(rid)[-1]
        self.assertEqual(kind, "expiration_changed")
        self.assertEqual(detail, f"expires {us(_day(10))} (was {us(_day(3))}) - by {SENDER}")
        # The same day again is not news.
        self.client.patch(f"/esign/requests/{rid}/expiration", json={"expires_on": _day(10)})
        self.assertEqual([t for t, _ in self._events(rid)].count("expiration_changed"), 1)

    def test_the_date_can_be_taken_off_and_today_is_the_earliest(self):
        rid = self._send(expires=_day(3))
        self._as(SENDER)
        self.assertEqual(self.client.patch(f"/esign/requests/{rid}/expiration",
                                           json={"expires_on": _day(-1)}).status_code, 400)
        self.assertEqual(self.client.patch(f"/esign/requests/{rid}/expiration",
                                           json={"expires_on": "12/31/2026"}).status_code, 400)
        self.assertEqual(self._row(rid).expires_on, _day(3))
        self.assertEqual(self.client.patch(f"/esign/requests/{rid}/expiration",
                                           json={"expires_on": _day(0)}).status_code, 200)
        r = self.client.patch(f"/esign/requests/{rid}/expiration", json={"expires_on": ""})
        self.assertEqual(r.status_code, 200)
        self.assertEqual(self._row(rid).expires_on, "")
        self.assertIn("no expiration date (was ", self._events(rid)[-1][1])

    def test_only_an_envelope_still_out_takes_a_new_day(self):
        rid = self._send(expires=_day(3))
        self._as(READER)
        self.assertEqual(self.client.patch(f"/esign/requests/{rid}/expiration",
                                           json={"expires_on": _day(9)}).status_code, 403)
        db = database.SessionLocal()
        db.query(models.HrSignRequest).filter(models.HrSignRequest.id == rid).update({"expires_on": _day(-2)})
        db.commit()
        db.close()
        self._as(SENDER)
        # Past its day: it expires on this touch, and a new day does not bring it back.
        r = self.client.patch(f"/esign/requests/{rid}/expiration", json={"expires_on": _day(9)})
        self.assertEqual(r.status_code, 409)
        self.assertEqual(self._row(rid).status, "expired")
        self.assertEqual(self._row(rid).expires_on, _day(-2))

    def test_the_signer_history_names_the_change(self):
        self.assertEqual(esign._HISTORY_LABELS["expiration_changed"], "Expiration date changed")


if __name__ == "__main__":
    unittest.main()
