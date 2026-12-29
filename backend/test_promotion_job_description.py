"""The new role's job description after a promotion letter (Pranshu, 12/07/2026).

A promotion - never a role change - prints the new role's own job description
after the letter, then the read-it page with its required tick box, as an
offer does: the role's file, else its template in Documents, else its typed
duties. A role with no job description still promotes; the letter goes alone.

Binds its own throwaway SQLite. Run ONE file per process:
    python -m pytest test_promotion_job_description.py -q
"""
import io
import os
import tempfile
import unittest
import uuid

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

from pypdf import PdfReader  # noqa: E402
from reportlab.pdfgen import canvas  # noqa: E402

import database  # noqa: E402
import hr_life_events as hle  # noqa: E402
import hr_packet_docs as hpd  # noqa: E402
import models  # noqa: E402
from routers import esign  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)


def pdf_of(pages: int, text: str = "page") -> bytes:
    buf = io.BytesIO()
    c = canvas.Canvas(buf)
    for i in range(pages):
        c.drawString(72, 720, f"{text} {i + 1}")
        c.showPage()
    c.save()
    return buf.getvalue()


def ev(**d):
    return models.HrLifeEvent(id="e", kind="promotion",
                              inputs={"change_type": "promotion", "job_title": "Site Manager", **d})


def letter():
    return [(None, {"templateId": "t-letter"}, pdf_of(1, "promotion letter"), [])]


def text_of(pdf: bytes) -> list:
    return [p.extract_text() for p in PdfReader(io.BytesIO(pdf)).pages]


class FoldTests(unittest.TestCase):
    def setUp(self):
        self.store = {"esign/role-jd/r/1.pdf": pdf_of(2, "file duties")}
        self._fetch = esign._storage_fetch
        esign._storage_fetch = lambda bucket, path, timeout=60: esign._StorageResult(
            path in self.store, content=self.store.get(path, b""))

    def tearDown(self):
        esign._storage_fetch = self._fetch

    def test_role_file_follows_the_letter_with_no_tick_page(self):
        out = hpd.promotion_with_jd(ev(role_jd_file={"path": "esign/role-jd/r/1.pdf"}), letter())
        pages = text_of(out[0][2])
        self.assertEqual(len(pages), 3)            # the letter, then the role's two pages - no tick page (12/15/2026)
        self.assertIn("promotion letter", pages[0])
        self.assertIn("file duties 1", pages[1])
        self.assertFalse(any(f["type"] == "check" for f in out[0][3]))

    def test_template_document_is_folded_in_and_leaves_the_list(self):
        rendered = letter() + [(None, {"templateId": "t-jd"}, pdf_of(1, "template duties"), [])]
        out = hpd.promotion_with_jd(ev(jd_template_id="t-jd"), rendered)
        self.assertEqual(len(out), 1)
        self.assertIn("template duties", text_of(out[0][2])[1])

    def test_typed_duties_print_as_their_own_pages(self):
        out = hpd.promotion_with_jd(ev(role_description="Runs the site.\nOpens the gate."), letter())
        pages = text_of(out[0][2])
        self.assertEqual(len(pages), 2)            # letter + duties, no tick page (12/15/2026)
        self.assertIn("Runs the site.", pages[1])
        self.assertIn("Job Description - Site Manager", pages[1])

    def test_a_pasted_job_description_keeps_its_headings_and_bullets_and_every_line(self):
        text = "Site Manager\n\nWhat You Will Do:\n\u2022\tOpen the store\no\tCheck the gate\n- Walk units <daily> & log\n\nPAY\n1. Weekly report\nReports to the Area Manager."
        self.assertEqual(hpd.duties_lines(text), [
            ("heading", "Site Manager"), ("space", ""), ("heading", "What You Will Do:"), ("bullet", "Open the store"),
            ("bullet", "Check the gate"), ("bullet", "Walk units <daily> & log"), ("space", ""), ("heading", "PAY"),
            ("text", "1. Weekly report"), ("text", "Reports to the Area Manager.")])
        printed = " ".join(text_of(hpd.duties_pdf("Site Manager", text)))
        for words in ("Open the store", "Walk units <daily> & log", "Weekly report"):
            self.assertIn(words, printed)
        self.assertEqual(hpd.duties_lines("Runs the site - all of it.\n-5 is a number"),
                         [("text", "Runs the site - all of it."), ("bullet", "5 is a number")])

    def test_no_job_description_sends_the_letter_alone(self):
        rendered = letter()
        self.assertIs(hpd.promotion_with_jd(ev(), rendered), rendered)

    def test_a_role_change_never_carries_one(self):
        e = ev(change_type="role_change", role_description="Runs the site.")
        self.assertEqual(len(text_of(hpd.promotion_with_jd(e, letter())[0][2])), 1)


class RoleJobDescriptionTests(unittest.TestCase):
    def setUp(self):
        self.db = database.SessionLocal()

    def tearDown(self):
        self.db.rollback()
        self.db.close()

    def role(self, **kw):
        return models.NexusGroup(id=str(uuid.uuid4()), name="Site Manager", is_job_role=1, **kw)

    def test_takes_the_roles_active_template(self):
        tid = str(uuid.uuid4())
        self.db.add(models.DocTemplate(id=tid, name="JD", status="active"))
        self.db.flush()
        got = hle._promotion_jd(self.db, self.role(jd_template_id=tid, job_description="duties"))
        self.assertEqual((got["jd_template_id"], hle.promotion_jd_kind({"change_type": "promotion", **got})),
                         (tid, "template"))

    def test_an_archived_template_falls_back_to_the_duties_not_a_refusal(self):
        tid = str(uuid.uuid4())
        self.db.add(models.DocTemplate(id=tid, name="JD", status="archived"))
        self.db.flush()
        got = hle._promotion_jd(self.db, self.role(jd_template_id=tid, job_description="duties"))
        self.assertEqual(hle.promotion_jd_kind({"change_type": "promotion", **got}), "duties")

    def test_a_role_with_nothing_has_no_job_description(self):
        got = hle._promotion_jd(self.db, self.role())
        self.assertEqual(hle.promotion_jd_kind({"change_type": "promotion", **got}), "")

    def test_the_job_description_kept_with_the_offer_follows_a_promotion(self):
        """12/16/2026: Area Manager II keeps its Job Description in The Offer list
        only (the white-label one taken off) - a promotion carries that document."""
        jd, nda, gone = (str(uuid.uuid4()) for _ in range(3))
        self.db.add(models.DocTemplate(id=jd, name="Area Manager Job Description", status="active"))
        self.db.add(models.DocTemplate(id=nda, name="NDA", status="active"))
        self.db.add(models.DocTemplate(id=gone, name="Old JD", status="archived"))
        self.db.flush()
        role = self.role(offer_docs=[{"kind": "no_jd"}, {"kind": "doc", "templateId": gone},
                                     {"kind": "doc", "templateId": jd}, {"kind": "doc", "templateId": nda}])
        got = hle._promotion_jd(self.db, role)
        self.assertEqual((got["jd_template_id"], hle.promotion_jd_kind({"change_type": "promotion", **got})),
                         (jd, "template"))

    def test_the_roles_own_job_description_wins_over_the_offer_list(self):
        own, offer = str(uuid.uuid4()), str(uuid.uuid4())
        for tid in (own, offer):
            self.db.add(models.DocTemplate(id=tid, name="JD", status="active"))
        self.db.flush()
        docs = [{"kind": "doc", "templateId": offer}]
        self.assertEqual(hle._promotion_jd(self.db, self.role(jd_template_id=own, offer_docs=docs))["jd_template_id"], own)
        duties = hle._promotion_jd(self.db, self.role(job_description="Opens the store.", offer_docs=docs))
        self.assertEqual((duties["jd_template_id"], duties["role_description"]), ("", "Opens the store."))


if __name__ == "__main__":
    unittest.main()


class PayWordsTests(unittest.TestCase):
    """Existing Pay replaced Increase By (Neil, 12/10/2026): HR types only the
    new pay and the letter's {{previous_salary}} / {{pay_increase}} are worked out."""

    def test_increase_on_the_same_footing(self):
        out = hle._pay_words({"base": 20, "payBasis": "hourly", "currency": "USD"},
                             {"base": 30, "payBasis": "hourly", "currency": "USD"})
        self.assertEqual(out, {"previous_salary": "$20.00 per hour", "pay_increase": "$10.00 per hour",
                               "pay_change_line": "Your pay changes from $20.00 per hour to $30.00 per hour."})

    def test_no_increase_across_pay_types_only_the_previous_pay(self):
        out = hle._pay_words({"base": 20, "payBasis": "hourly", "currency": "USD"},
                             {"base": 60000, "payBasis": "salary", "frequency": "annual", "currency": "USD"})
        self.assertEqual(set(out), {"previous_salary", "pay_change_line"})

    def test_a_cut_is_said_as_plainly_as_a_raise(self):
        # Neil, 12/15/2026: half time, half the pay - no "increase" for a cut.
        out = hle._pay_words({"base": 40, "payBasis": "hourly", "currency": "USD"},
                             {"base": 20, "payBasis": "hourly", "currency": "USD"})
        self.assertNotIn("pay_increase", out)
        self.assertEqual(out["pay_change_line"], "Your pay changes from $40.00 per hour to $20.00 per hour.")

    def test_only_the_sentence_without_a_new_pay_or_a_pay_on_file(self):
        self.assertEqual(hle._pay_words({"base": 20, "payBasis": "hourly"}, None),
                         {"pay_change_line": "Your pay does not change."})
        self.assertEqual(hle._pay_words({}, {"base": 30, "payBasis": "hourly"}),
                         {"pay_change_line": "Your pay is $30.00 per hour."})
        self.assertEqual(hle._pay_words({}, None, "$95,000 per year")["pay_change_line"], "Your pay is $95,000 per year.")


class ChangeLineTests(unittest.TestCase):
    """{{change_line}}: one letter for every kind of change (Neil, 12/15/2026)."""

    def test_each_kind_reads_as_itself(self):
        d = {"old_title": "ASM 1", "job_title": "ASM 2"}
        self.assertEqual(hle.change_line({**d, "change_type": "promotion"}), "You have been promoted from ASM 1 to ASM 2.")
        self.assertEqual(hle.change_line({**d, "change_type": "role_change"}), "Your role changes from ASM 1 to ASM 2.")
        self.assertEqual(hle.change_line({"old_title": "ASM 1", "job_title": "ASM 1", "change_type": "pay_change"}),
                         "Your role as ASM 1 stays the same.")
        self.assertEqual(hle.change_line({"job_title": "ASM 2", "change_type": "promotion"}), "You have been promoted to ASM 2.")

    def test_documents_letters_get_it_and_pay_prints_only_through_event_pay(self):
        e = models.HrLifeEvent(id="e2", kind="promotion", pay={"base": 22, "payBasis": "hourly", "currency": "USD"},
                               inputs={"change_type": "pay_change", "old_title": "ASM 1", "job_title": "ASM 1",
                                       "old_pay": {"base": 20, "payBasis": "hourly", "currency": "USD"}})
        self.assertEqual(hpd.event_values(None, "promotion", e.inputs)["change_line"], "Your role as ASM 1 stays the same.")
        self.assertNotIn("pay_change_line", hpd.event_values(None, "promotion", e.inputs))
        self.assertTrue(hpd.is_pay_token("pay_change_line") and hpd.is_pay_token("previous_salary"))
        db = database.SessionLocal()
        try:
            pay = hpd.event_pay(db, e, setting=None)
        finally:
            db.close()
        self.assertEqual(pay["pay_change_line"], "Your pay changes from $20.00 per hour to $22.00 per hour.")
        self.assertEqual(pay["previous_salary"], "$20.00 per hour")


class PromotionStarterTests(unittest.TestCase):
    def test_the_starter_promotion_letter_is_countersigned_and_prints_the_change(self):
        from routers import documents as docs
        db = database.SessionLocal()
        try:
            docs.seed_starter_templates(user={"email": "admin@greensglobal.com", "level": 5}, db=db)
            t = db.query(models.DocTemplate).filter_by(name="Promotion Letter").one()
            self.assertEqual(docs.signature_roles(t.content), {"employee", "company"})
            self.assertTrue({"change_line", "pay_change_line", "effective_date"} <= set(docs._template_tokens(t)))
        finally:
            db.rollback()
            db.close()
