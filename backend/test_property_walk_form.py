"""The Property Walk form (12/09/2026, Storage Academy course 7).

Pins: seeded ONCE as a DRAFT (nothing published by code), every field kept
by the form cleaner (the Good / Watch / Needs Work radio, the photo and note
that show only when an area is not Good), and never re-created or
overwritten once the mark is written.

Run: python -m pytest test_property_walk_form.py -q
"""
import os
import tempfile
import unittest

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"
os.environ["NEXUS_SKIP_AUTH"] = "true"

import database          # noqa: E402
import models            # noqa: E402
import property_walk_form as pw  # noqa: E402


class PropertyWalkForm(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        database.Base.metadata.create_all(bind=database.engine)

    def setUp(self):
        self.db = database.SessionLocal()
        for m in (models.DocTemplate, models.NexusSetting):
            self.db.query(m).delete(synchronize_session=False)
        self.db.commit()

    def tearDown(self):
        self.db.close()

    def test_seeded_once_as_a_draft(self):
        self.assertIs(pw.apply_once(self.db), True)
        row = self.db.get(models.DocTemplate, pw.FORM_ID)
        self.assertEqual((row.doc_type, row.status, row.name), ("form", "draft", "Property Walk"))
        self.assertFalse(row.published_version)
        row.name = "Our Walk"
        self.db.commit()
        self.assertIsNone(pw.apply_once(self.db))          # the mark: never again
        self.assertEqual(self.db.get(models.DocTemplate, pw.FORM_ID).name, "Our Walk")
        self.assertEqual(self.db.query(models.DocTemplate).count(), 1)

    def test_an_existing_form_is_left_alone(self):
        self.db.add(models.DocTemplate(id=pw.FORM_ID, name="Kept", doc_type="form", status="active",
                                       field_defs=[], content={}, version=1))
        self.db.commit()
        self.assertIs(pw.apply_once(self.db), False)
        self.assertEqual(self.db.get(models.DocTemplate, pw.FORM_ID).name, "Kept")

    def test_every_field_survives_the_cleaner(self):
        pw.apply_once(self.db)
        defs = {d["token"]: d for d in self.db.get(models.DocTemplate, pw.FORM_ID).field_defs}
        self.assertEqual(len(defs), len(pw.fields()))
        for _section, token, _label, _hint in pw.AREAS:
            self.assertEqual(defs[token]["options"], ["Good", "Watch", "Needs Work"])
            self.assertTrue(defs[token]["required"])
            for extra in (f"{token}_photos", f"{token}_notes"):
                self.assertEqual(defs[extra]["showIf"], {"token": token, "op": "any", "value": ["Watch", "Needs Work"]})
        self.assertEqual(defs["drains"]["section"], "Water and Ground")
        self.assertEqual(defs["walk_kind"]["options"], ["Monthly Walk", "Before the Rains", "After a Storm"])

    def test_copy_follows_the_house_rules(self):
        for d in pw.fields():
            for text in (d["label"], d.get("description", "")):
                self.assertNotIn("—", text)
                self.assertNotIn("–", text)


if __name__ == "__main__":
    unittest.main()
