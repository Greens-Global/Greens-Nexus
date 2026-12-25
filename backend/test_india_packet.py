"""Exhibit A of the India contractor packet prints the role's own terms (india_packet.py).

    python -m pytest test_india_packet.py
"""
import copy
import io
import unittest

import _testdb  # noqa: F401

import hr_packet_docs as hpd
import india_packet as ip
from database import Base, SessionLocal, engine
from models import DocTemplate, DocTemplateVersion, HrEntity, NexusSetting


def _p(text, bold=False):
    marks = [{"type": "textStyle", "attrs": {"fontSize": "11pt"}}] + ([{"type": "bold"}] if bold else [])
    return {"type": "paragraph", "attrs": {"textAlign": None}, "content": [{"type": "text", "marks": marks, "text": text}]}


def _list(*items):
    return {"type": "bulletList", "content": [{"type": "listItem", "content": [_p(i)]} for i in items]}


BLANK = {"type": "paragraph", "attrs": {}}
EXHIBIT = [_p("EXHIBIT A - SCOPE OF WORK", True), BLANK, _p("AVAILABILITY", True), BLANK,
           _list("Monday to Friday, 6:00 PM - 2:00 AM IST.", "Fully remote position based in Hyderabad, India."), BLANK,
           _p("RESPONSIBILITIES AND DUTIES", True), BLANK,
           {"type": "table", "content": [{"type": "tableRow", "content": [{"type": "tableCell", "attrs": {"colspan": 1, "rowspan": 1}, "content": [
               _list("Maintain filing systems."), _p("WORK SKILLS, EXPERIENCE, AND QUALIFICATIONS", True), _list("Proficient in Excel.")]}]}]}, BLANK]
OLD = {"pages": [{"id": "p1", "json": {"type": "doc", "content": [_p("AGREEMENT", True)]}},
                 {"id": "p2", "json": {"type": "doc", "content": EXHIBIT}},
                 {"id": "p3", "json": {"type": "doc", "content": [_p("WORK PRODUCT", True), _p("Owned by Company.")]}}]}
HIRE = {"worker_type": "contractor", "employment_type": "contractor", "job_title": "Architect", "department": "Construction",
        "start_date": "2027-01-04", "work_start": "18:30", "work_end": "02:30", "work_days": ["mon", "tue", "wed", "thu", "fri"],
        "work_location": "Remote"}


class IndiaPacketTests(unittest.TestCase):
    def setUp(self):
        Base.metadata.create_all(engine)
        self.db = SessionLocal()
        for m in (DocTemplate, DocTemplateVersion, NexusSetting, HrEntity):
            self.db.query(m).delete()
        self.add(OLD)

    def tearDown(self):
        self.db.close()

    def add(self, content, published=7):
        self.db.query(DocTemplate).delete()
        self.db.query(DocTemplateVersion).delete()
        self.db.add(DocTemplate(id="t", name=ip.NAME, content=copy.deepcopy(content), status="active", version=7, field_defs=[], signer_roles=[],
                                merge_overrides={}, published_version=published,
                                published_meta={"fieldDefs": [], "signerRoles": [], "mergeOverrides": {}, "letterheadId": "", "requiresLetterhead": False}))
        self.db.add(DocTemplateVersion(id="v", template_id="t", version_no=7, content=copy.deepcopy(content)))
        self.db.commit()

    def printed(self, d):
        from pypdf import PdfReader
        snap = hpd.load_snaps(self.db, ["t"])[0][0]
        merge = hpd.full_merge(self.db, snap, entity_id="", pay={}, overrides=hpd.event_values(self.db, "hire", d))
        pdf = hpd.render(self.db, snap, title="x", letterhead_id="", merge=merge, entity_id="")
        return " ".join(" ".join(p.extract_text() for p in PdfReader(io.BytesIO(pdf)).pages).split()), hpd.unresolved(snap, merge)

    def test_the_exhibit_prints_the_roles_own_terms(self):
        self.assertEqual(ip.apply_once(self.db), "changed")
        self.assertIsNone(ip.apply_once(self.db))
        t = self.db.get(DocTemplate, "t")
        self.assertEqual((t.version, t.published_version), (8, 8))
        self.assertEqual(self.db.get(DocTemplateVersion, "v").content, OLD)      # the one before is kept
        text, missing = self.printed(HIRE)
        self.assertEqual(missing, [])
        for want in ("Position: Architect", "Working Hours: 6:30 PM - 2:30 AM, Monday - Friday", "Work Location: Remote",
                     "described in the Job Description for Architect that Company provided", "Owned by Company."):
            self.assertIn(want, text)
        for gone in ("Hyderabad", "6:00 PM", "Maintain filing", "WORK SKILLS", "Excel"):
            self.assertNotIn(gone, text)

    def test_a_hire_with_no_hours_or_place_prints_no_empty_line(self):
        ip.apply_once(self.db)
        text, missing = self.printed({k: v for k, v in HIRE.items() if not k.startswith("work_")})
        self.assertEqual(missing, [])
        self.assertIn("Position: Architect", text)
        self.assertNotIn("Working Hours", text)
        self.assertNotIn("Work Location", text)

    def test_a_template_hr_changed_is_left_alone(self):
        mine = copy.deepcopy(OLD)
        mine["pages"][1]["json"]["content"][4] = _list("Hours agreed with the manager.")
        for content, published in ((mine, 7), (OLD, 6)):
            self.db.query(NexusSetting).delete()
            self.add(content, published)
            self.assertEqual(ip.apply_once(self.db), "left as it is")
            self.assertEqual(self.db.get(DocTemplate, "t").content, content)


if __name__ == "__main__":
    unittest.main()
