"""The contractor offer letter's one-time wording fix (contractor_offer_wording.py).

    python -m pytest test_contractor_offer_wording.py
"""
import json
import unittest

import _testdb  # noqa: F401

import contractor_offer_wording as w
from database import Base, SessionLocal, engine
from models import DocTemplate, DocTemplateVersion, HrPacketSetting, NexusSetting
from routers.documents import published_snapshot

LETTER = {"pages": [{"id": "p", "json": {"type": "doc", "content": [
    {"type": "paragraph", "content": [{"type": "text", "text": "your acceptance of the Company's standard employment terms and policies."}]},
    {"type": "paragraph", "content": [{"type": "text", "marks": [{"type": "bold"}], "text": "Salary:"}, {"type": "mergeField", "attrs": {"token": "salary"}}]},
    {"type": "paragraph", "content": [{"type": "text", "marks": [{"type": "bold"}], "text": "Employee Signature:"}]},
    {"type": "signatureBlock", "attrs": {"role": "employee", "label": ""}}]}}]}


class WordingTests(unittest.TestCase):
    def setUp(self):
        Base.metadata.create_all(engine)
        self.db = SessionLocal()
        for m in (DocTemplate, DocTemplateVersion, HrPacketSetting, NexusSetting):
            self.db.query(m).delete()
        for tid, version in (("con", 6), ("emp", 4), ("edited", 3)):
            self.db.add(DocTemplate(id=tid, name=tid, category="offer", content=LETTER, status="active", version=version, field_defs=[], signer_roles=[],
                                    merge_overrides={}, published_version=version - (tid == "edited"),
                                    published_meta={"fieldDefs": [], "signerRoles": [], "mergeOverrides": {}, "letterheadId": "", "requiresLetterhead": False}))
            self.db.add(DocTemplateVersion(id=f"v-{tid}", template_id=tid, version_no=version - (tid == "edited"), content=LETTER))
        self.db.add_all([HrPacketSetting(id="s1", event="offer", worker_type="contractor", doc_template_ids=["con", "edited"]),
                         HrPacketSetting(id="s2", event="offer", worker_type="employee", doc_template_ids=["emp"])])
        self.db.commit()

    def tearDown(self):
        self.db.close()

    def printed(self, tid):
        return json.dumps(published_snapshot(self.db, self.db.get(DocTemplate, tid))[0])

    def test_the_contractor_letter_only_once_and_with_its_history(self):
        self.assertEqual(w.apply_once(self.db), {"changed": ["con"], "left": ["edited"]})
        self.assertIn("Contractor Signature:", self.printed("con"))
        self.assertIn("standard engagement terms and policies", self.printed("con"))
        self.assertIn('"Fee:"', self.printed("con"))
        self.assertIn('"token": "salary"', self.printed("con"))                   # the same figure, by its right name
        self.assertNotIn("Employee Signature", self.printed("con"))
        self.assertNotIn("employment", self.printed("con"))
        self.assertIn('"role": "employee"', self.printed("con"))                  # who signs is unchanged
        self.assertEqual(self.db.get(DocTemplateVersion, "v-con").content, LETTER)   # the old words stay in its history
        self.assertEqual(self.db.get(DocTemplate, "con").version, 7)
        for tid in ("emp", "edited"):                                             # an employee's letter, and an unpublished edit
            self.assertIn("Employee Signature:", self.printed(tid))
        self.assertIsNone(w.apply_once(self.db))


if __name__ == "__main__":
    unittest.main()
