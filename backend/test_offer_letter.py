"""One offer letter for employees and contractors (offer_letter.py), and Hide When Empty.

    python -m pytest test_offer_letter.py
"""
import io
import unittest

import _testdb  # noqa: F401

import hr_packet_docs as hpd
import offer_letter as ol
from database import Base, SessionLocal, engine
from models import DocTemplate, DocTemplateVersion, HrEntity, HrPacketSetting, NexusSetting
from services import doc_export

OLD = {"pages": [{"id": "p", "json": {"type": "doc", "content": [
    {"type": "paragraph", "content": [{"type": "text", "text": "Employee Signature:"}]},
    {"type": "signatureBlock", "attrs": {"role": "employee", "label": ""}}]}}]}
FLOW = [{"key": "employee", "role": "employee", "action": "sign"}]
CON = {"worker_type": "contractor", "employment_type": "contractor", "job_title": "Developer", "department": "IT",
       "start_date": "2027-01-04", "work_start": "09:00", "work_end": "17:00", "work_days": ["mon", "tue", "wed", "thu", "fri"]}


class OfferLetterTests(unittest.TestCase):
    def setUp(self):
        Base.metadata.create_all(engine)
        self.db = SessionLocal()
        for m in (DocTemplate, DocTemplateVersion, HrPacketSetting, NexusSetting, HrEntity):
            self.db.query(m).delete()
        for tid in ("emp", "con"):
            self.db.add(DocTemplate(id=tid, name=tid, content=OLD, status="active", version=4, field_defs=[], signer_roles=[],
                                    merge_overrides={}, published_version=4,
                                    published_meta={"fieldDefs": [], "signerRoles": [], "mergeOverrides": {}, "letterheadId": "", "requiresLetterhead": False}))
            self.db.add(DocTemplateVersion(id=f"v-{tid}", template_id=tid, version_no=4, content=OLD))
        self.db.add_all([HrPacketSetting(id="s1", event="offer", engine="documents", worker_type="contractor", doc_template_ids=["con"], flow=FLOW),
                         HrPacketSetting(id="s2", event="offer", engine="documents", worker_type="employee", doc_template_ids=["emp"], flow=FLOW),
                         HrEntity(id="in", name="GGCon", legal_name="GGCon Pvt. Ltd (India)"),
                         HrEntity(id="ov", name="Oversite", legal_name="Oversite Management, Inc.", physical_address="638 Camino, San Clemente")])
        self.db.commit()

    def tearDown(self):
        self.db.close()

    def printed(self, setting, entity, d, pay=None):
        from pypdf import PdfReader
        s = self.db.get(HrPacketSetting, setting)
        snap = hpd.signed_snaps(s, hpd.load_snaps(self.db, s.doc_template_ids)[0])[0]
        merge = hpd.full_merge(self.db, snap, entity_id=entity, pay=pay if pay is not None else {"salary": "$1,500.00 per month"},
                               overrides={**hpd.event_values(self.db, "offer", d), "full_name": "Ada Lee"})
        anchors = []
        pdf = hpd.render(self.db, snap, title="x", letterhead_id="", merge=merge, entity_id=entity, anchors=anchors)
        pages = PdfReader(io.BytesIO(pdf)).pages
        return " ".join(" ".join(p.extract_text() for p in pages).split()), len(pages), anchors, hpd.unresolved(snap, merge)

    def test_one_letter_for_both_only_once_and_with_its_history(self):
        out = ol.apply_once(self.db)
        self.assertEqual((len(out["changed"]), out["left"]), (2, []))
        self.assertEqual(self.db.get(HrPacketSetting, "s1").doc_template_ids, ["emp"])
        self.assertEqual(self.db.get(DocTemplate, "emp").version, 5)
        self.assertEqual(self.db.get(DocTemplateVersion, "v-emp").content, OLD)
        self.assertEqual(self.db.get(DocTemplate, "con").content, OLD)
        self.assertIsNone(ol.apply_once(self.db))

    def test_edits_nobody_published_are_left_for_hr(self):
        self.db.get(DocTemplate, "emp").version = 9
        self.db.commit()
        self.assertEqual(ol.apply_once(self.db)["left"], ["emp"])
        self.assertEqual(self.db.get(DocTemplate, "emp").content, OLD)

    def test_a_contractor_reads_fee_and_hours_and_never_employee(self):
        ol.apply_once(self.db)
        text, pages, anchors, missing = self.printed("s1", "in", CON)
        for words in ("Contractor Offer", "Fee $1,500.00 per month", "Working Hours 9:00 AM - 5:00 PM, Monday - Friday",
                      "standard engagement terms", "Contractor Signature", "GGCon Pvt. Ltd (India) is pleased"):
            self.assertIn(words, text)
        for words in ("mployee", "mployment", "Salary", "Base Pay", "{{", "Work Location", "Reporting Manager"):
            self.assertNotIn(words, text)
        self.assertEqual((pages, missing), (1, []))
        self.assertEqual({a["role"] for a in anchors}, {"employee"})             # who signs is unchanged

    def test_an_employee_reads_base_pay_and_the_same_hours(self):
        ol.apply_once(self.db)
        d = {**CON, "worker_type": "employee", "employment_type": "full_time", "work_location": "Remote",
             "timings_text": "Weekends, 8 hours a day", "role_offer_docs": [{"kind": "no_jd"}]}
        text, _pages, _anchors, _missing = self.printed("s2", "ov", d)
        for words in ("Offer of Employment", "Base Pay $1,500.00", "Full-Time Employee", "Employee Signature", "638 Camino",
                      "Working Hours Weekends, 8 hours a day", "Work Location Remote", "standard employment terms"):
            self.assertIn(words, text)
        for words in ("ontractor", "Fee", "Inc..", "Job Description"):
            self.assertNotIn(words, text)

    def test_missing_pay_still_stops_the_offer(self):
        ol.apply_once(self.db)
        self.assertEqual(self.printed("s1", "in", CON, pay={})[3], ["salary"])

    def test_the_letter_in_word(self):
        blocks = doc_export.tiptap_to_blocks(ol.letter()["pages"][0]["json"], {"company_legal": "GGCon", "job_title": "Dev", "salary": "$1"})
        self.assertEqual([len(b["rows"]) for b in blocks if b["type"] == "table"], [3, 1])      # Position, Start Date, Fee
        from docx import Document
        doc = Document(io.BytesIO(doc_export.render_docx("x", [], [blocks], [])))
        self.assertIn("w:tblBorders", doc.tables[0]._tbl.xml)


if __name__ == "__main__":
    unittest.main()
