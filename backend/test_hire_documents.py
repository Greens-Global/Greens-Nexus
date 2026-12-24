"""Documents We Need From Them, Date of Birth and Gender, and Edit My Details
(Charmi and Neil, 12/22/2026).

    python -m pytest test_hire_documents.py
"""
import re
import types
import unittest
from unittest import mock
from contextlib import nullcontext

import egnyte_wiring
import hire_documents as hd
import hr_life_events as hle
import hr_packet_docs as hpd
import models
from routers import esign
from services import egnyte as svc
from test_hr_offer import HR, OfferCase

LICENSE = {"id": "dl_front", "label": "Driver's License - Front", "required": True, "swap": True}
CHECK = {"id": "voided_check", "label": "Voided Check", "required": True, "swap": False}
FORKLIFT = {"label": "Forklift License", "required": False}
PERSON = {"first_name": "Jane", "last_name": "Doe", "dob": "1990-04-12", "gender": "Female", "phone": "555-0100",
          "address": "12 Pine St", "emergency_name": "John Doe",
            "emergency_relationship": "Brother", "emergency_phone": "555-0199", "answers": {"pan_number": "ABCDE1234F"}}
PDF = b"%PDF-1.4 a scan"


class HireDocumentsCase(OfferCase):
    def setUp(self):
        super().setUp()
        # Signing the W-4 and I-9 is test_federal_forms_packets.py's.
        forms = mock.patch.object(hpd, "FEDERAL_ALWAYS", ())
        forms.start()
        self.addCleanup(forms.stop)

    def _hire(self, rows=(LICENSE, CHECK, FORKLIFT)):
        """Offer signed; returns (hire event id, details token)."""
        offer = self._offer(wanted_docs=list(rows)).json()
        self._send_and_sign(offer["id"])
        html = self._wait_for_mail()[2]
        self.mail = html
        self.token = re.search(r"/intake/([A-Za-z0-9_\-]+)", html).group(1)
        self.url = f"/hr/intake/public/{self.token}"
        self.eid = self.db.query(models.HrLifeEvent).filter_by(candidate_id="cand-1", kind="hire").one().id

    def _details(self, **kw):
        return self.client.post(self.url, json={"values": {**PERSON, **kw}})

    def _upload(self, doc_id, name="scan.pdf", blob=PDF):
        return self.client.post(f"{self.url}/files/{doc_id}", files={"file": (name, blob)})

    def _row(self, doc_id):
        self.db.expire_all()
        return self.db.query(models.HrHireFile).filter_by(event_id=self.eid, doc_id=doc_id).one()


class UploadTests(HireDocumentsCase):
    def test_the_packet_stays_locked_until_every_required_paper_is_in(self):
        self._hire()
        self.assertIn("Voided Check", self.mail)
        self.assertEqual(self._upload("voided_check").status_code, 409)       # details first
        self.assertEqual(self._details().status_code, 200)
        ev = self._ev(self.eid)
        self.assertEqual((ev.status, ev.documents), ("intake", []))           # nothing made yet
        page = self.client.get(self.url).json()
        self.assertTrue(page["detailsSaved"])
        self.assertEqual([d["required"] for d in page["documents"]], [True, True, False])
        self.assertEqual(page["savedPrivate"], ["pan_number"])                # named, never sent back
        self.assertNotIn("ABCDE1234F", str(page))
        r = self.client.post(f"{self.url}/finish")
        self.assertEqual(r.status_code, 400)
        self.assertIn("Voided Check", r.json()["detail"])

        self.assertEqual(self._upload("voided_check", "x.exe").status_code, 400)
        self.assertEqual(self._upload("nope").status_code, 409)
        out = self._upload("voided_check")
        self.assertEqual(out.status_code, 200, out.text)
        self.assertEqual(out.json()["documents"][1]["fileName"], "scan.pdf")
        self.assertNotIn("hire-docs", out.text)                                # where it is kept stays ours
        first = self._row("voided_check").storage_path
        self._upload("voided_check", "better.png", b"png")
        self.assertFalse(esign._storage_fetch(esign._DOC_BUCKET, first).is_success)      # the replaced one is gone

        # An ID may be swapped for another they will show; a voided check may not.
        self.assertEqual(self.client.post(f"{self.url}/another/voided_check").status_code, 400)
        self.assertEqual(self.client.post(f"{self.url}/another/dl_front").status_code, 200)
        r = self.client.post(f"{self.url}/finish")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertIn("/sign/", r.json()["signUrl"])
        ev = self._ev(self.eid)
        self.assertEqual((ev.status, ev.intake["answers"]["pan_number"]), ("sent", "ABCDE1234F"))
        self.assertEqual(self._upload("voided_check").status_code, 409)       # closed once sent
        self.assertEqual(self._row("voided_check").filing_status, "pending")
        self.assertEqual({d["id"]: d["state"] for d in hd.ser(self.db, ev)}["dl_front"], "another")

    def test_going_back_keeps_a_private_answer_left_empty(self):
        self._hire()
        self._details()
        self.assertEqual(self._details(first_name="Janet", answers={"pan_number": ""}).status_code, 200)
        ev = self._ev(self.eid)
        self.assertEqual((ev.intake["first_name"], ev.intake["answers"]["pan_number"]), ("Janet", "ABCDE1234F"))
        # ...and the corrected name is theirs on People as well.
        self.assertEqual(self.db.query(models.NexusEmployee).filter_by(id=ev.employee_id).one().first_name, "Janet")

    def test_a_used_link_names_nothing_and_a_name_is_no_path(self):
        self._hire(rows=())
        self._details(first_name="Jane Doe/x")
        self.assertEqual(self._ev(self.eid).intake["first_name"], "Jane Doe x")
        page = self.client.get(self.url).json()
        self.assertEqual((page["prefill"], page["answers"], page["savedPrivate"]), ({}, {}, []))

    def test_a_corrected_email_starts_clean(self):
        self._hire(rows=(CHECK,))
        self._details()
        self._upload("voided_check")
        path = self._row("voided_check").storage_path
        ev = self._ev(self.eid)
        hle._reroute_event(self.db, ev, "right@x.com", HR)
        self.db.commit()
        self.assertEqual((ev.intake, "details_saved_at" in ev.inputs, hd._files(self.db, ev.id)), ({}, False, {}))
        self.assertFalse(esign._storage_fetch(esign._DOC_BUCKET, path).is_success)

    def test_a_number_is_private_whatever_it_is_called(self):
        self.assertTrue(hle._private_answer({"key": "travel", "label": "Travel Doc", "type": "text"}, "Z1234567"))
        self.assertFalse(hle._private_answer({"key": "size", "label": "Shirt", "type": "text"}, "Medium"))

    def test_nothing_asked_is_no_step(self):
        self._hire(rows=())
        self.assertIn("/sign/", self._details().json()["signUrl"])

    def test_a_missing_birthday_or_gender_is_asked_for(self):
        self._hire(rows=())
        for kw, word in (({"dob": ""}, "Date of Birth"), ({"dob": "2999-01-01"}, "Date of Birth"), ({"gender": ""}, "Gender")):
            r = self._details(**kw)
            self.assertEqual(r.status_code, 400)
            self.assertIn(word, r.json()["detail"])

    def test_both_reach_the_profile_and_print(self):
        self._hire(rows=())
        self._details()
        ev = self._ev(self.eid)
        self.assertEqual(hpd.person_values(ev)["date_of_birth"], "04/12/1990")
        self._sign(self._party(ev.sign_request_id, ev.subject_email))
        self._sign(self._party(ev.sign_request_id, HR))
        emp = self.db.query(models.NexusEmployee).filter_by(id=ev.employee_id).one()
        self.db.refresh(emp)
        self.assertEqual((emp.personal["dob"], emp.personal["gender"]), ("1990-04-12", "Female"))

    def test_a_document_that_asks_for_the_birthday_is_the_only_one_that_does(self):
        form = [{"key": "birth", "label": "Date Of Birth", "type": "date", "required": False}]
        self.assertNotIn("dob", [f["key"] for f in hle.intake_standard_fields((), form)])
        self.assertTrue(hle.required_form(form)[0]["required"])


class HrTests(HireDocumentsCase):
    def test_the_starting_lists_are_a_setting(self):
        got = self.client.get("/hr/documents-wanted").json()["lists"]
        self.assertEqual([r["label"] for r in got["IN"] if r["required"]], ["PAN Card", "Aadhaar Card", "Bank Proof"])
        us = [*got["US"], {"label": "  Forklift   License ", "required": False}]
        with mock.patch("routers.hire_documents._can_edit", return_value=True):
            r = self.client.put("/hr/documents-wanted", json={"lists": {**got, "US": us}})
            self.assertEqual(r.status_code, 200, r.text)
            self.assertEqual(self.client.put("/hr/documents-wanted", json={"lists": {"US": [{"label": ""}]}}).status_code, 400)
            twice = [{"label": "Visa"}, {"label": "visa"}]
            self.assertEqual(self.client.put("/hr/documents-wanted", json={"lists": {"US": twice}}).status_code, 400)
        opts = self.client.get("/hr/candidates/cand-1/offer/options", params={"worker_type": "employee"}).json()
        self.assertEqual(opts["documentsWanted"][-1]["label"], "Forklift License")
        with mock.patch("routers.hire_documents._can_edit", return_value=False):
            self.assertEqual(self.client.put("/hr/documents-wanted", json={"lists": {}}).status_code, 403)

    def test_hr_changes_one_hires_list_until_they_send_it(self):
        self._hire(rows=(LICENSE, CHECK))
        put = lambda rows: self.client.put(f"/hr/life-events/{self.eid}/wanted-docs", json={"rows": rows})   # noqa: E731
        self._details()
        self._upload("voided_check")
        self.assertEqual(put([LICENSE]).status_code, 409)                      # already uploaded
        r = put([{**LICENSE, "required": False}, CHECK])
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual([d["state"] for d in r.json()["documentsWanted"]], ["missing", "received"])
        self.assertEqual(self.client.post(f"{self.url}/finish").status_code, 200)
        self.assertEqual(put([CHECK]).status_code, 409)                        # sent

    def test_only_hr_opens_a_file(self):
        self._hire(rows=(CHECK,))
        self._details()
        self._upload("voided_check")
        fid = self._row("voided_check").id
        ok = types.SimpleNamespace(is_success=True, json=lambda: {"url": "https://signed"})
        with mock.patch.object(esign, "_storage_signed_url", return_value=ok):
            self.assertEqual(self.client.get(f"/hr/hire-files/{fid}/url").json()["url"], "https://signed")
            with mock.patch("routers.hire_documents.hr_team_limited", return_value=True):
                self.assertEqual(self.client.get(f"/hr/hire-files/{fid}/url").status_code, 403)
            with mock.patch("routers.hire_documents.hr_scope", return_value=["another-company"]):
                self.assertEqual(self.client.get(f"/hr/hire-files/{fid}/url").status_code, 404)
        self.assertEqual(self.db.query(models.AuditLog).filter_by(resource_id=fid).count(), 1)


class FilingTests(HireDocumentsCase):
    def _ready(self):
        self._hire(rows=(CHECK,))
        self._details()
        self._upload("voided_check")
        self.client.post(f"{self.url}/finish")

    def test_a_paper_lands_in_internal_and_confidential(self):
        self._ready()
        put = []
        with mock.patch.multiple(svc, configured=lambda: True, patient=lambda s: nullcontext(),
                                 upload_file=lambda path, blob: put.append((path, blob))), \
                mock.patch.multiple(egnyte_wiring, provision_person_folder=lambda e, db, new_hire: "/Shared/Jane Doe",
                                    person_subfolder=lambda f, n: f"{f}/6. {n}"):
            hd.process_filing()
        self.assertEqual(put, [("/Shared/Jane Doe/6. Internal & Confidential/Voided Check - Jane Doe.pdf", PDF)])
        self.assertEqual(self._row("voided_check").filing_status, "filed")

    def test_a_busy_egnyte_is_tried_again_then_hr_is_told_once(self):
        self._ready()
        with mock.patch.object(svc, "configured", return_value=False):
            for _ in range(len(hd.BACKOFF_MIN) + 1):
                self._row("voided_check").filing_next_at = "2020-01-01"
                self.db.commit()
                hd.process_filing()
        self.assertEqual(self._row("voided_check").filing_status, "failed")
        bells = self.db.query(models.NexusNotification).filter(models.NexusNotification.title.like("Not Filed in Egnyte%"),
                                                               models.NexusNotification.recipient == HR).all()
        self.assertEqual(len(bells), 1)
        self.assertEqual(self.client.post(f"/hr/life-events/{self.eid}/hire-files/retry").status_code, 200)
        self.assertEqual(self._row("voided_check").filing_status, "pending")


class EditTests(HireDocumentsCase):
    def _signing(self):
        self._hire(rows=(CHECK,))
        self._details(last_name="Do")
        self._upload("voided_check")
        self.sign = self.client.post(f"{self.url}/finish").json()["signUrl"].rsplit("/", 1)[-1]
        self.edit = f"/hr/intake/public/{self.sign}/edit"
        return self._ev(self.eid).sign_request_id

    def test_a_correction_makes_the_packet_again(self):
        old = self._signing()
        self.assertEqual(self.client.get(self.edit).status_code, 409)         # before consent and the code
        with mock.patch.object(esign, "_gate_state", return_value=""):
            signing = self.client.get(f"/esign/public/{self.sign}").json()
            self.assertTrue(signing["canEditDetails"])
            # Their answers are the packet's page 2, drawn as a form they can correct in place.
            self.assertEqual([(d["name"], d["details"], d["pages"]) for d in signing["documents"]][0], ("Employee Details.pdf", True, 1))
            self.assertFalse(any(d["details"] for d in signing["documents"][1:]))
            page = self.client.get(self.edit).json()
            self.assertEqual((page["state"], page["prefill"]["last_name"]), ("open", "Do"))
            self.assertNotIn("ABCDE1234F", str(page))
            self.assertEqual(self.client.post(self.edit, json={"values": {**PERSON, "phone": ""}}).status_code, 400)
            self.assertEqual(self._ev(self.eid).sign_request_id, old)          # refused = nothing touched
            r = self.client.post(self.edit, json={"values": {**PERSON, "answers": {}}})
        self.assertEqual(r.status_code, 200, r.text)
        ev = self._ev(self.eid)
        self.assertIn("/sign/", r.json()["signUrl"])
        self.assertNotIn(self.sign, r.json()["signUrl"])
        self.assertNotEqual(ev.sign_request_id, old)
        self.assertEqual((ev.status, ev.subject_name, ev.intake["answers"]["pan_number"]), ("sent", "Jane Doe", "ABCDE1234F"))
        self.assertEqual(self.db.query(models.HrSignRequest).filter_by(id=old).one().status, "voided")
        self.assertEqual(self.db.query(models.NexusEmployee).filter_by(id=ev.employee_id).one().last_name, "Doe")
        self.assertTrue(self._row("voided_check").storage_path)                # what they uploaded stays
        with mock.patch.object(esign, "_gate_state", return_value=""):
            self.assertEqual(self.client.get(self.edit).status_code, 409)      # the old link is done

    def test_not_once_it_is_signed(self):
        rid = self._signing()
        self._sign(self._party(rid, self._ev(self.eid).subject_email))
        with mock.patch.object(esign, "_gate_state", return_value=""):
            self.assertEqual(self.client.post(self.edit, json={"values": PERSON}).status_code, 409)
        self.assertEqual(self._ev(self.eid).sign_request_id, rid)

    def test_the_folder_follows_the_name(self):
        self._signing()
        eid = self._ev(self.eid).employee_id
        self.db.query(models.NexusEmployee).filter_by(id=eid).update({"first_name": "Jane", "last_name": "Doe", "display_name": ""})
        self.db.commit()
        moves = []
        found = {"folder": "/Shared/HR/Employees/Jane Do", "source": "template"}
        with mock.patch.multiple(svc, configured=lambda: True, move_item=lambda a, b: moves.append((a, b))), \
                mock.patch.multiple(egnyte_wiring, resolve_person_folder=lambda s, e, db: found, _exists=lambda p: False):
            egnyte_wiring.rename_person_folder(eid, "Jane Do")
            found["folder"] = "/Shared/HR/Employees/Jane Dorsey"
            egnyte_wiring.rename_person_folder(eid, "Jane Do")                 # someone else's
        self.assertEqual(moves, [("/Shared/HR/Employees/Jane Do", "/Shared/HR/Employees/Jane Doe")])


if __name__ == "__main__":
    unittest.main()
