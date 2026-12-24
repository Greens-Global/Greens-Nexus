"""PDF templates (Pranshu, 12/18/2026): a PDF saved from PDF Tools as a
Documents template keeps its file byte for byte, and the boxes placed on it
reach the new hire in the hiring packet - theirs to fill while signing - with
the template variables printed from the packet.

    python -m pytest test_pdf_templates.py -q
"""
import io
import json
import re
import unittest
from unittest import mock

from pypdf import PdfReader

import auth
import hr_packet_docs as hpd
import models
import pdf_templates as pt
from federal_forms import formats
from routers import esign
from test_hr_offer import OfferCase
from test_hr_packet_review import CAND, CO, D, HR

ADMIN = "ada.admin" + D       # templates are an administrator's (or a department head's) to make

FILE = {"path": "esign/templates/0b6f3c2e-5d1a-4f0e-9a3b-7c2d1e4f5a6b-form.pdf", "name": "form.pdf", "pages": 2}


def _box(ftype, y, **more):
    return {"id": more.pop("id", f"{ftype}{int(y * 100)}"), "type": ftype, "page": 0, "x": 0.3, "y": y,
            "w": 0.3, "h": 0.03, **more}


FIELDS = [
    _box("text", 0.10, label="Home Address"),
    _box("text", 0.15, label="Allowances", format="number", required=False),
    _box("text", 0.20, label="Date Of Birth", format="date_mmddyyyy"),
    {**_box("check", 0.25, label="Single"), "w": 0.03},
    _box("dropdown", 0.30, label="Shift", options=["Day", "Night"]),
    _box("merge", 0.35, merge="full_name"),
    _box("merge", 0.40, merge="shirt_size"),
    _box("sign", 0.50),
    _box("date", 0.56),
]


def _pdf_bytes() -> bytes:
    from reportlab.pdfgen import canvas
    buf = io.BytesIO()
    c = canvas.Canvas(buf, pagesize=(612, 792))
    c.drawString(72, 740, "Withholding Certificate - sample form")
    c.showPage()
    c.save()
    return buf.getvalue()


class Rules(unittest.TestCase):
    def test_fields_are_cleaned_and_bad_ones_refused(self):
        got = pt.clean_content({"fields": FIELDS}, FILE)
        self.assertEqual(got["file"], FILE)
        by = {f["label"] or f["type"]: f for f in got["fields"]}
        self.assertTrue(by["Home Address"]["required"])
        self.assertFalse(by["Allowances"]["required"])
        self.assertFalse(by["Single"]["required"])          # a checkbox is optional unless said otherwise
        self.assertFalse(by["date"]["required"])            # the date signed fills itself
        self.assertEqual(by["Home Address"]["role"], "employee")
        self.assertEqual(pt.tokens(got), {"full_name", "shirt_size"})
        self.assertEqual(pt.roles(got), {"employee"})
        for bad, why in (({"type": "video"}, "type"), (_box("text", 0.1, page=7), "page"),
                         (_box("dropdown", 0.1, options=["One"]), "two choices"),
                         (_box("merge", 0.1, merge="Not A Token"), "variable"),
                         (_box("text", 0.1, format="iban"), "format")):
            with self.assertRaises(pt.PdfTemplateProblem, msg=why):
                pt.clean_fields([bad], 2)

    def test_the_file_is_the_servers_never_the_clients(self):
        with self.assertRaises(pt.PdfTemplateProblem):
            pt.clean_content({"fields": []}, {"path": "hr-docs/someone-elses.pdf", "pages": 1})
        sent = {"fields": [], "file": {"path": "esign/other.pdf"}}
        self.assertEqual(pt.clean_content(sent, FILE)["file"]["path"], FILE["path"])
        # Read only where store() wrote it: never a sealed envelope reached by climbing out of the folder.
        for path in ("esign/templates/../abc/final.pdf", "esign/templates/x.pdf", "esign/abc/final.pdf",
                     FILE["path"].replace("-form.pdf", "-..-form.pdf"), FILE["path"] + "/../../x"):
            self.assertEqual(pt.own_path(path), "", path)
            with self.assertRaises(pt.PdfTemplateProblem):
                pt.fetch({"type": pt.TYPE, "file": {"path": path}, "fields": []})
        self.assertEqual(pt.own_path(FILE["path"]), FILE["path"])

    def test_only_a_real_pdf_of_a_sane_size_is_kept(self):
        with self.assertRaises(pt.PdfTemplateProblem):
            pt.page_count(b"MZ this is not a pdf")
        self.assertEqual(pt.page_count(_pdf_bytes()), 1)

    def test_a_private_number_is_marked_sensitive(self):
        got = pt.clean_fields([_box("text", 0.1, format="ssn")], 1)[0]
        self.assertTrue(got["sensitive"])

    def test_an_offer_keeps_only_the_persons_boxes(self):
        content = pt.clean_content({"fields": FIELDS + [_box("sign", 0.7, role="company", id="co")]}, FILE)
        self.assertEqual(pt.roles(content), {"employee", "company"})
        kept = pt.keep_roles(content, {"employee"})
        self.assertEqual(pt.roles(kept), {"employee"})
        self.assertEqual(pt.tokens(kept), {"full_name", "shirt_size"})     # variables belong to no signer

    def test_envelope_fields(self):
        import hr_packet_docs as hpd
        content = pt.clean_content({"fields": FIELDS}, FILE)
        blanks = {"shirt_size": hpd.FillBox("shirt_size", "Shirt Size", True, False)}
        fields, private = pt.envelope_fields(content, {"full_name": "Jane Doe", **blanks}, blanks,
                                             subject_key="employee", remap={})
        self.assertFalse(private)
        esign._clean_fields([dict(f) for f in fields], allow_merge=True)      # what Nexus Sign accepts
        by = {f.get("label") or f.get("merge") or f["type"]: f for f in fields}
        self.assertEqual(by["full_name"]["value"], "Jane Doe")
        self.assertEqual((by["Shirt Size"]["type"], by["Shirt Size"]["role"], by["Shirt Size"]["token"]),
                         ("text", "employee", "shirt_size"))
        self.assertEqual(by["Single"]["mark"], "x")
        self.assertEqual(by["Allowances"]["format"], "number")
        self.assertEqual(by["Shift"]["options"], ["Day", "Night"])
        self.assertEqual(len({f["id"] for f in fields}), len(fields))

    def test_number_format(self):
        for ok in ("2", "-3", "1,250.50", "0.5"):
            self.assertEqual(formats.check("number", ok), "", ok)
        for bad in ("two", "1.2.3", "12abc"):
            self.assertTrue(formats.check("number", bad), bad)

    def test_a_ticked_box_prints_an_x_and_an_empty_one_nothing(self):
        class Party:
            role_key, name, signed_at, signature_kind, signature_data, id = "employee", "Jane", "", "typed", "Jane", "p1"
            field_values = {"on": True, "off": False}
        boxes = [{"id": "on", "type": "check", "mark": "x", "role": "employee", "page": 0, "x": .1, "y": .1, "w": .03, "h": .02},
                 {"id": "off", "type": "check", "mark": "x", "role": "employee", "page": 0, "x": .1, "y": .2, "w": .03, "h": .02}]
        out = esign._stamp_pdf(_pdf_bytes(), boxes, [Party()])
        text = PdfReader(io.BytesIO(out)).pages[0].extract_text()
        self.assertEqual(text.count("X"), 1, text)
        self.assertNotIn("[", text)


class InAHiringPacket(OfferCase):
    def setUp(self):
        super().setUp()
        self.source = _pdf_bytes()
        self.db.add(models.NexusRole(email=ADMIN, role="administrator"))
        self.db.commit()
        auth.invalidate_role_cache()
        r = self._save(HR)
        self.assertEqual(r.status_code, 403, r.text)          # not anyone's to make
        r = self._save(ADMIN)
        self.assertEqual(r.status_code, 200, r.text)
        self.tpl = r.json()
        hire = next(s for s in self.client.get("/hr/packets").json()["settings"] if s["id"] == "s-hire")
        r = self.client.put("/hr/packets/documents", json={
            "id": "s-hire", "entity_id": CO, "event": "hire", "name": hire["name"],
            "flow": [{"key": "employee", "role": "employee", "action": "sign"}],
            "doc_template_ids": [self.tpl["id"]], "verify_role": "hr", "country": hire["country"] or "US",
            "field_sources": {"shirt_size": {"source": "signing", "required": True}}})
        self.assertEqual(r.status_code, 200, r.text)

    def _save(self, who):
        self._as(who)
        try:
            return self.client.post("/documents/templates/pdf", files={"file": ("w4.pdf", self.source, "application/pdf")},
                                    data={"name": "Withholding Form", "category": "hr", "fields": json.dumps(FIELDS)})
        finally:
            self._as(HR)

    def test_the_template_is_the_pdf_itself(self):
        t = self.tpl
        self._as(ADMIN)
        self.assertTrue(t["isPdf"])
        self.assertEqual((t["state"], t["publishedVersion"]), ("published", 1))
        self.assertEqual(t["tokens"], ["full_name", "shirt_size"])
        self.assertEqual(t["signatureRoles"], ["employee"])
        # Byte for byte: nothing re-types the page.
        plain = self.client.get(f"/documents/templates/{t['id']}/preview", params={"plain": 1})
        self.assertEqual(plain.content, self.source)
        shown = self.client.get(f"/documents/templates/{t['id']}/preview")
        self.assertIn("Home Address", PdfReader(io.BytesIO(shown.content)).pages[0].extract_text())
        # The packet's picker lists it like any other template.
        listed = next(d for d in self.client.get("/hr/packets").json()["docTemplates"] if d["id"] == t["id"])
        self.assertEqual(listed["signs"], ["employee"])
        self.assertEqual([v["token"] for v in listed["variables"]], ["shirt_size"])
        # Nobody types a document from it, and its fields are edited as fields.
        r = self.client.post("/documents", json={"title": "x", "templateId": t["id"]})
        self.assertEqual(r.status_code, 409, r.text)
        # A document cannot be handed a PDF form's content (it would name any stored file), new or by an edit.
        forged = {"type": "nexus-pdf", "file": {"path": "esign/templates/../x/final.pdf", "pages": 1}, "fields": []}
        r = self.client.post("/documents", json={"title": "x", "content": forged})
        self.assertEqual(r.status_code, 400, r.text)
        plain = self.client.post("/documents", json={"title": "Plain"}).json()
        r = self.client.patch(f"/documents/{plain['id']}", json={"content": forged})
        self.assertEqual(r.status_code, 400, r.text)
        # A file name with dots in a row still saves (it is stored under a safe name).
        self._as(ADMIN)
        r = self.client.post("/documents/templates/pdf", files={"file": ("w..4.pdf", self.source, "application/pdf")},
                             data={"name": "Dots", "fields": "[]"})
        self.assertEqual(r.status_code, 200, r.text)
        r = self.client.post("/documents/templates/pdf", files={"file": ("x.pdf", b"not a pdf", "application/pdf")},
                             data={"name": "Bad", "fields": "[]"})
        self.assertEqual(r.status_code, 400, r.text)
        r = self.client.patch(f"/documents/templates/{t['id']}", json={"content": {"type": "doc", "content": []}})
        self.assertEqual(r.status_code, 400, r.text)
        fewer = {**t["content"], "file": {"path": "esign/someone-elses.pdf"}, "fields": t["content"]["fields"][:3]}
        r = self.client.patch(f"/documents/templates/{t['id']}", json={"content": fewer})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["content"]["file"], t["content"]["file"])
        self.assertEqual(len(r.json()["content"]["fields"]), 3)
        # It stays a document template: never a form or an email.
        r = self.client.patch(f"/documents/templates/{t['id']}", json={"docType": "form"})
        self.assertEqual(r.status_code, 400, r.text)

    @mock.patch.object(hpd, "FEDERAL_ALWAYS", ())   # signing the W-4 and I-9 is test_federal_forms_packets.py's
    def test_the_new_hire_fills_the_fields_while_signing(self):
        eid = self._offer().json()["id"]
        self._send_and_sign(eid)
        packet = self.db.query(models.HrLifeEvent).filter_by(candidate_id="cand-1", kind="hire").one()
        token = re.search(r"/intake/([A-Za-z0-9_\-]+)", self._wait_for_mail()[2]).group(1)
        r = self.client.post(f"/hr/intake/public/{token}", json={"values": {
            "first_name": "Jane", "last_name": "Doe", "dob": "1990-04-12", "gender": "Female", "phone": "555-0100", "address": "12 Pine St",
            "emergency_name": "John Doe", "emergency_relationship": "Brother", "emergency_phone": "555-0199"}})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertIn("/sign/", r.json()["signUrl"])
        self.assertEqual(self._ev(packet.id).status, "sent", self._review(packet.id)["problems"])

        req = self.db.query(models.HrSignRequest).filter_by(id=self._ev(packet.id).sign_request_id).first()
        party = self._party(req.id, CAND)
        first = req.documents[1]            # the PDF template, after the contents page and Employee Details
        got = esign._storage_fetch(esign._DOC_BUCKET, first["path"])
        self.assertEqual(got.content, self.source)            # the format cannot break: it is the same file
        by = {f.get("label") or f.get("merge") or f["type"]: f for f in first["fields"]}
        self.assertEqual(by["full_name"]["value"], "Jane Doe")
        mine = [f for f in first["fields"] if f["type"] != "merge"]
        self.assertTrue(all(f["role"] == party.role_key for f in mine))
        self.assertEqual(sorted(f["label"] for f in mine if f["type"] == "text"),
                         ["Allowances", "Date Of Birth", "Home Address", "Shirt Size"])

        # The packet's own copy is not a library document: it cannot be opened, downloaded or copied from there.
        made = next(e["documentId"] for e in self._ev(packet.id).documents if e["templateId"] == self.tpl["id"])
        self.assertEqual(self.client.get(f"/documents/{made}/export/pdf").status_code, 404)
        self.assertEqual(self.client.post(f"/documents/{made}/duplicate").status_code, 404)

        c = self.client
        c.post(f"/esign/public/{party.token}/consent", json={"agreed": True})
        c.post(f"/esign/public/{party.token}/otp/request", json={"channel": "email"})
        c.post(f"/esign/public/{party.token}/otp/verify", json={"code": self.codes[party.email]})
        shown = c.get(f"/esign/public/{party.token}").json()
        self.assertEqual(len(shown["documents"][1]["fields"]), len(first["fields"]))
        sign = {"consent": True, "signature_kind": "typed", "signature_data": party.name,
                "format_demonstrated": "pdf_rendered_in_session", "pages_viewed": 1, "pages_total": 1}
        # A required box left empty stops the signature; so does a number that is not one.
        self.assertEqual(c.post(f"/esign/public/{party.token}/sign", json=sign).status_code, 400)
        ids = {f["label"]: f["id"] for f in mine}
        values = {ids["Home Address"]: "12 Pine St, Irvine", ids["Date Of Birth"]: "04/09/1990",
                  ids["Shift"]: "Night", ids["Shirt Size"]: "Medium", ids["Single"]: True}
        r = c.post(f"/esign/public/{party.token}/sign", json={**sign, "field_values": {**values, ids["Allowances"]: "two"}})
        self.assertEqual(r.status_code, 422, r.text)
        r = c.post(f"/esign/public/{party.token}/sign", json={**sign, "field_values": {**values, ids["Allowances"]: "2"}})
        self.assertEqual(r.status_code, 200, r.text)

        self.assertEqual(self._ev(packet.id).status, "completed", self._ev(packet.id).apply_note)
        self.db.expire_all()
        req = self.db.query(models.HrSignRequest).filter_by(id=req.id).first()
        sealed = esign._storage_fetch(esign._DOC_BUCKET, req.final_pdf_path).content
        pages = PdfReader(io.BytesIO(sealed)).pages
        self.assertIn("2. Withholding Form Page 3", " ".join(pages[0].extract_text().split()))   # the contents page
        text = " ".join(pages[2].extract_text().split())
        for want in ("Withholding Certificate", "Jane Doe", "12 Pine St, Irvine", "04/09/1990", "Night", "Medium", "X"):
            self.assertIn(want, text)

    def test_an_offer_carries_it_too(self):
        # A PDF form in the OFFER (Pranshu, 12/18/2026: "hiring packet or offer documents"): it goes out with
        # the letter, the candidate fills it while accepting, and it is never reworded as typed text.
        self.db.query(models.HrPacketSetting).filter_by(id="s-offer").update(
            {"doc_template_ids": ["t-letter", self.tpl["id"]],
             "field_sources": {"shirt_size": {"source": "hr", "required": True}}})
        self.db.commit()
        eid = self._offer(merge={"probation_period": "90 days", "shirt_size": "Large"}).json()["id"]
        review = self._review(eid)
        self.assertTrue(review["canVerify"], review["problems"])
        mine = next(d for d in review["documents"] if d["templateId"] == self.tpl["id"])
        self.assertFalse(mine["canReword"])
        self.assertEqual(self.client.get(f"/hr/life-events/{eid}/documents/{mine['documentId']}/wording").status_code, 409)
        self.assertEqual(self._verify(eid, review).status_code, 200)
        req = self.db.query(models.HrSignRequest).filter_by(id=self._ev(eid).sign_request_id).first()
        every = list(req.fields or []) + [f for d in (req.documents or []) for f in d.get("fields") or []]
        printed = {f["merge"]: f.get("value") for f in every if f["type"] == "merge"}
        self.assertEqual((printed["full_name"], printed["shirt_size"]), ("Jen Doe", "Large"))
        party = self._party(req.id, CAND)
        boxes = {f["label"]: f for f in every if f["type"] in ("text", "dropdown", "check") and f.get("role") == party.role_key}
        self.assertTrue({"Home Address", "Date Of Birth", "Shift", "Single"} <= set(boxes))
        c = self.client
        c.post(f"/esign/public/{party.token}/consent", json={"agreed": True})
        c.post(f"/esign/public/{party.token}/otp/request", json={"channel": "email"})
        c.post(f"/esign/public/{party.token}/otp/verify", json={"code": self.codes[party.email]})
        ticks = {f["id"]: True for f in every if f["type"] == "check" and f.get("role") == party.role_key}
        r = c.post(f"/esign/public/{party.token}/sign", json={
            "consent": True, "signature_kind": "typed", "signature_data": party.name,
            "format_demonstrated": "pdf_rendered_in_session", "pages_viewed": 1, "pages_total": 1,
            "field_values": {**ticks, boxes["Home Address"]["id"]: "5 Oak Ave", boxes["Date Of Birth"]["id"]: "01/02/1991",
                             boxes["Shift"]["id"]: "Day"}})
        self.assertEqual(r.status_code, 200, r.text)
        self.db.expire_all()
        req = self.db.query(models.HrSignRequest).filter_by(id=req.id).first()
        self.assertEqual(req.status, "completed")
        sealed = esign._storage_fetch(esign._DOC_BUCKET, req.final_pdf_path).content
        text = " ".join(" ".join(p.extract_text() or "" for p in PdfReader(io.BytesIO(sealed)).pages).split())
        for want in ("Withholding Certificate", "5 Oak Ave", "01/02/1991", "Large"):
            self.assertIn(want, text)


if __name__ == "__main__":
    unittest.main()
