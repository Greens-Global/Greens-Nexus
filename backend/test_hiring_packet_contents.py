"""The hiring packet's contents page (Neil, 12/18/2026): made at send from
what the envelope carries - the packet's documents, the ones added for this
hire, the W-4 / I-9 / Direct Deposit forms - in order, with the packet's own
page numbers, as the first page. Nothing in a document changes.

    python -m pytest test_hiring_packet_contents.py
"""
import io
import unittest
from unittest import mock

from pypdf import PdfReader

import test_federal_forms_packets as base  # noqa: E402 - sets up its own throwaway database
from test_federal_forms_packets import CO, HR, FederalPacketCase, _doc, _fill, _p, _sig

import hr_life_email  # noqa: E402
import hr_packet_docs as hpd  # noqa: E402
import models  # noqa: E402
from routers import esign  # noqa: E402

META = {"fieldDefs": [], "signerRoles": [], "mergeOverrides": {}, "letterheadId": "", "requiresLetterhead": False}
HANDBOOK = _doc(*[_p(f"Handbook section {i}. " + "Our policies on time, pay, safety and conduct. " * 6)
                  for i in range(1, 91)])
REMOTE = _doc(_p("Remote work addendum for ", "{{full_name}}", "."), _sig("employee"))
CA_NOTICE = _doc(_p("California notice to employees - read and keep."))
NO_AUTO = mock.patch.object(hpd, "FEDERAL_ALWAYS", ())      # only the forms the packet lists


def _pdf(path):
    got = esign._storage_fetch(esign._DOC_BUCKET, path)
    assert got.is_success, path
    return PdfReader(io.BytesIO(got.content))


def _text(reader, i):
    return " ".join((reader.pages[i].extract_text() or "").split())


class ContentsCase(FederalPacketCase):
    def setUp(self):
        super().setUp()
        for tid, name, content in (("t-handbook", "Employee Handbook", HANDBOOK),
                                   ("t-remote", "Remote Work Addendum", REMOTE),
                                   ("t-ca", "California Notice", CA_NOTICE)):
            self.db.add(models.DocTemplate(id=tid, name=name, category="hr", status="active", version=1,
                                           content=content, department="", published_version=1, published_meta=META))
            self.db.add(models.DocTemplateVersion(id=f"v-{tid}", template_id=tid, version_no=1, content=content))
        # The role brings two documents of its own to THIS hire's packet.
        self.db.add(models.NexusGroup(id="r-analyst", name="Analyst", company_id=CO, is_job_role=1,
                                      hiring_docs=[{"templateId": "t-remote"}, {"templateId": "t-ca"}]))
        self.db.commit()

    def _send(self, **inputs):
        body = {"job_title": "Analyst", "start_date": "2030-11-04", "offer_expires": "2030-10-28",
                "manager_email": base.MGR, "employment_type": "full_time", **inputs}
        eid = self._start(inputs=body)["id"]
        r = self._verify(eid)
        self.assertEqual(r.status_code, 200, r.text)
        return eid, self._req(eid)

    def _expected(self, req):
        """[(number, name, first page, last page)] from the stored PDFs themselves."""
        out, at = [], 1 + len(_pdf(req.pdf_storage_path).pages)
        for n, d in enumerate(req.documents, 1):
            pages = len(_pdf(d["path"]).pages)
            out.append((n, d["name"][:-4].replace(" - Jane Doe", ""), at, at + pages - 1))
            at += pages
        return out

    def _assert_contents_lists(self, req, expected):
        contents = _pdf(req.pdf_storage_path)
        text = " ".join(_text(contents, i) for i in range(len(contents.pages)))
        self.assertIn("Hiring Packet Contents", text)
        self.assertIn("Jane Doe - Greens Test, LLC - Sent ", text)
        at = 0
        for n, name, first, last in expected:
            words = f"Page {first}" if first == last else f"Pages {first}-{last}"
            i = text.find(f"{n}. {name} {words}", at)
            self.assertGreaterEqual(i, 0, f"{n}. {name} {words} not in: {text}")
            at = i
        self.assertNotIn(f"{len(expected) + 1}.", text[at:])       # nothing listed that was not sent
        return text


class ContentsTests(ContentsCase):
    def test_hire_with_added_documents_and_forms_gets_a_contents_page_that_matches_the_signed_copy(self):
        self._setting(doc_template_ids=["t-nda", "t-handbook"])
        eid, req = self._send(role_id="r-analyst")
        # The contents page is the envelope's first document, with nothing on it to sign.
        self.assertTrue(req.pdf_storage_path.endswith("/Contents.pdf"))
        self.assertEqual(req.fields or [], [])
        # Every document goes exactly as before, after it: the packet's, the role's for this hire, the forms.
        self.assertEqual([d["name"] for d in req.documents],
                         ["Employee Details.pdf", "NDA - Jane Doe.pdf", "Employee Handbook - Jane Doe.pdf", "Remote Work Addendum - Jane Doe.pdf", "California Notice - Jane Doe.pdf"]
                         + [d["name"] for d in req.documents if d.get("formKind")])
        self.assertEqual([d.get("formKind") for d in req.documents][-3:], ["w4", "i9", "direct_deposit"])
        expected = self._expected(req)
        self.assertEqual(expected[0][2], 2)                          # the documents start on page 2
        self.assertGreater(expected[2][3] - expected[2][2], 0)        # the handbook runs several pages
        self._assert_contents_lists(req, expected)
        # Page 2 lists what she answered, section by section.
        details = _text(_pdf(req.documents[0]["path"]), 0)
        for words in ("Employee Details", "About You", "Legal First Name Jane", "Address"):
            self.assertIn(words, details)
        # The signing email lists the documents, not the contents page.
        self.assertNotIn("Contents.pdf", hr_life_email._docs_of(req))
        self.assertEqual(hr_life_email._docs_of(req)[:2], ["Employee Details.pdf", "NDA - Jane Doe.pdf"])

        # Jane signs everything, HR signs Section 2: the sealed copy keeps the same page numbers.
        parties = self._parties(req.id)
        jane = parties[0]
        self._gates(jane)
        values = {}
        for d in req.documents:
            values.update(_fill(d["fields"], "employee"))
        r = self._sign(jane, {**values, "w4-filing_single": "true", "i9-citizen_us": "true",
                              "direct_deposit-dd1_type_checking": "true", "direct_deposit-dd1_bank": "Chase"})
        self.assertEqual(r.status_code, 200, r.text)
        charmi = self._parties(req.id)[1]
        self.assertEqual(charmi.email, HR)
        self._gates(charmi)
        i9 = next(d for d in req.documents if d.get("formKind") == "i9")
        r = self._sign(charmi, {**_fill(i9["fields"], "hr"), "i9-a1_title": "U.S. Passport",
                                "i9-a1_authority": "U.S. Department of State", "i9-a1_number": "123456789",
                                "i9-a1_expiry": "05/31/2032"})
        self.assertEqual(r.status_code, 200, r.text)
        req = self._req(eid)
        self.assertEqual(req.status, "completed")
        sealed = _pdf(req.final_pdf_path)
        self.assertEqual(req.content_pages, expected[-1][3])          # every page counted, nothing extra
        self.assertIn("Hiring Packet Contents", _text(sealed, 0))
        marks = {"NDA": "Confidentiality for Jane Doe", "Employee Handbook": "Handbook section 1.",
                 "Remote Work Addendum": "Remote work addendum for Jane Doe",
                 "California Notice": "California notice to employees"}
        for n, name, first, last in expected:
            if name in marks:
                self.assertIn(marks[name], _text(sealed, first - 1), f"{name} should start on page {first}")
        self.assertIn("Handbook section 90.", _text(sealed, expected[2][3] - 1))   # and end where it says
        # The forms start where the contents says, too: the same page as the form sent.
        for n, name, first, last in expected[5:]:
            sent = _pdf(next(d["path"] for d in req.documents if d["name"][:-4] == name))   # forms carry no name
            self.assertEqual(len(sent.pages), last - first + 1)
            head = _text(sent, 0)[:40]
            self.assertIn(head, _text(sealed, first - 1), f"{name} should start on page {first}")

    @NO_AUTO
    def test_the_list_follows_what_this_hire_is_sent(self):
        # No role documents, only the W-4: those are all it lists.
        self._setting(doc_template_ids=["t-nda"], forms=("w4",))
        _eid, req = self._send()
        self.assertEqual([d["name"].split(" (")[0] for d in req.documents], ["Employee Details.pdf", "NDA - Jane Doe.pdf", "Form W-4"])
        expected = self._expected(req)
        text = self._assert_contents_lists(req, expected)
        for gone in ("Employee Handbook", "Remote Work Addendum", "California Notice", "Form I-9", "Direct Deposit"):
            self.assertNotIn(gone, text)

    @NO_AUTO
    def test_no_forms_still_lists_the_documents(self):
        self._setting(doc_template_ids=["t-nda", "t-ca"], forms=())
        _eid, req = self._send()
        self.assertEqual([d["name"] for d in req.documents], ["Employee Details.pdf", "NDA - Jane Doe.pdf", "California Notice - Jane Doe.pdf"])
        self._assert_contents_lists(req, self._expected(req))


class ContentsPageTests(unittest.TestCase):
    def test_a_list_past_one_page_numbers_from_after_its_own_pages(self):
        docs = [{"name": f"Policy {i}.pdf", "pages": 2} for i in range(1, 81)]
        pdf = hpd.contents_pdf(docs, person="Jane Doe", company="Greens Test, LLC", day="12/20/2026")
        own = hpd.page_count(pdf)
        self.assertGreater(own, 1)
        reader = PdfReader(io.BytesIO(pdf))
        text = " ".join(_text(reader, i) for i in range(own))
        self.assertIn(f"1. Policy 1 Pages {own + 1}-{own + 2}", text)
        self.assertIn(f"80. Policy 80 Pages {own + 159}-{own + 160}", text)

    def test_entries(self):
        self.assertEqual(hpd.contents_entries([{"name": "Offer Letter.pdf", "pages": 3},
                                               {"name": "Form W-4 (2026).pdf", "pages": 1}], 2),
                         [(1, "Offer Letter", "Pages 2-4"), (2, "Form W-4 (2026)", "Page 5")])


if __name__ == "__main__":
    unittest.main()
