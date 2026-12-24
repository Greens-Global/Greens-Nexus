"""HR packets: who fills each variable - the template says (Oct 14).

Neil: "Pranshu is going to let you fill in everything and the document will
make itself." A template variable is marked Ask The Person (asked on the
person's own form) or HR Answers (asked of HR when the offer is made). The
person's form is BUILT FROM the documents - each question once - so HR never
keeps a second list; a Private answer travels like pay. Builds on the review
tests' fixture (one temporary database for this run).

    python -m pytest test_hr_packet_sources.py
"""
import unittest

import database
import hr_packet_docs as hpd
import models
from routers.documents import _clean_field_defs
from test_hr_packet_review import CAND, ReviewCase, _doc, _p, _sig

PAN = {"token": "pan_number", "label": "PAN Number", "type": "text", "source": "person", "sensitive": True,
       "required": True}
BANK = {"token": "bank_name", "label": "Bank Name", "type": "text", "source": "person"}
PROBATION = {"token": "probation_period", "label": "Probation Period", "type": "text", "source": "hr"}
NDA2 = _doc(_p("PAN ", "{{pan_number}}", " at ", "{{bank_name}}", ". Probation: ", "{{probation_period}}", "."),
            _sig("employee"))


def _publish(db, tid, content, defs, version=2):
    t = db.query(models.DocTemplate).filter_by(id=tid).first()
    t.content, t.version, t.published_version = content, version, version
    t.published_meta = {**(t.published_meta or {}), "fieldDefs": _clean_field_defs(defs)}
    db.add(models.DocTemplateVersion(id=f"v-{tid}-{version}", template_id=tid, version_no=version, content=content))


class SourceTests(ReviewCase):
    def setUp(self):
        super().setUp()
        db = database.SessionLocal()
        _publish(db, "t-nda", NDA2, [PAN, BANK, PROBATION])
        db.commit()
        db.close()

    def test_the_source_survives_a_template_save(self):
        out = {d["token"]: d for d in _clean_field_defs([PAN, PROBATION, {**BANK, "source": "robot"}])}
        self.assertEqual((out["pan_number"]["source"], out["pan_number"]["sensitive"]), ("person", True))
        self.assertEqual(out["probation_period"]["source"], "hr")
        self.assertEqual(out["bank_name"]["source"], "")                  # unknown source dropped

    def test_a_contractors_fee_is_pay(self):
        for token in ("monthly_contractual_fee", "contractual_monthly_payment", "retainer"):
            self.assertTrue(hpd.is_pay_token(token), token)

    def test_the_packet_lists_what_the_documents_ask_and_nothing_is_unfilled(self):
        hire = next(s for s in self.client.get("/hr/packets").json()["settings"] if s["id"] == "s-hire")
        self.assertEqual([f["key"] for f in hire["templateForm"]], ["pan_number", "bank_name"])
        self.assertTrue(hire["templateForm"][0]["sensitive"])
        # A HIRING packet never asks HR at the offer (Pranshu, 11/03/2026): the
        # template's HR Answers variable is typed by the new hire while signing.
        self.assertEqual(hire["hrQuestions"], [])
        checks = {c["key"]: c for c in hire["readiness"]}
        self.assertTrue(checks["variables"]["ok"], checks["variables"])

    def test_the_persons_answers_fill_the_documents_and_a_private_one_never_lands_on_a_row(self):
        r = self.client.post("/hr/candidates/cand-1/hiring-packet/start", json={
            "inputs": {"job_title": "Analyst", "start_date": "2030-11-02", "offer_expires": "2030-10-28",
                       "employment_type": "full_time", "extra": {}, "merge": {"probation_period": "90 days"}},
            "pay": {"base": 85000, "payBasis": "salary", "frequency": "annual", "currency": "USD"},
            "details": {"first_name": "Jane", "last_name": "Doe", "phone": "555-0100", "address": "12 Pine St",
                        "answers": {"pan_number": "ABCDE1234F", "bank_name": "HDFC"}}})
        self.assertEqual(r.status_code, 200, r.text)
        eid = r.json()["id"]
        rows = self.db.query(models.Document).filter_by(life_event_id=eid).all()
        nda = next(x for x in rows if x.template_id == "t-nda")
        self.assertEqual(nda.merge_overrides.get("bank_name"), "HDFC")
        self.assertNotIn("pan_number", nda.merge_overrides)             # Private - merged at render only
        review = self.client.get(f"/hr/life-events/{eid}/review").json()
        self.assertEqual([a["key"] for a in review["answers"]], ["pan_number", "bank_name"])
        nda_doc = next(d for d in review["documents"] if d["templateId"] == "t-nda")
        self.assertTrue(nda_doc["printsPay"])
        self.assertEqual(nda_doc["unresolved"], [])

    def test_the_person_is_asked_every_question_once_on_their_link(self):
        r = self.client.post("/hr/candidates/cand-1/hiring-packet/start", json={
            "intake": "candidate",
            "inputs": {"job_title": "Analyst", "start_date": "2030-11-02", "offer_expires": "2030-10-28",
                       "employment_type": "full_time", "merge": {"probation_period": "90 days"}}})
        self.assertEqual(r.status_code, 200, r.text)
        token = r.json()["intakeUrl"].rsplit("/", 1)[-1]
        page = self.client.get(f"/hr/intake/public/{token}").json()
        self.assertEqual([f["key"] for f in page["form"]], ["pan_number", "bank_name"])
        # a required question from the documents must be answered
        values = {"first_name": "Jane", "last_name": "Doe", "dob": "1990-04-12", "gender": "Female", "phone": "555-0100", "address": "12 Pine St", "emergency_name": "John Doe",
            "emergency_relationship": "Brother", "emergency_phone": "555-0199",
                  "answers": {"bank_name": "HDFC"}}
        self.assertEqual(self.client.post(f"/hr/intake/public/{token}", json={"values": values}).status_code, 400)
        values["answers"]["pan_number"] = "ABCDE1234F"
        r = self.client.post(f"/hr/intake/public/{token}", json={"values": values})
        self.assertEqual(r.status_code, 200, r.text)
        ev = self.db.query(models.HrLifeEvent).filter_by(subject_email=CAND).first()
        self.db.refresh(ev)
        self.assertEqual(ev.status, "review")
        self.assertEqual(ev.intake["answers"]["pan_number"], "ABCDE1234F")

    def test_what_the_new_hire_will_be_asked_is_the_intake_pages_own_list(self):
        # The editor's unsaved state: a document twice, a team document, and
        # packet-only fields - one of them a variable the NDA also asks for.
        r = self.client.post("/hr/packets/intake-preview", json={
            "doc_template_ids": ["t-offer", "t-nda"], "extra_docs": [{"templateIds": ["t-nda"]}],
            "details_form": [{"label": "Nationality", "type": "text", "required": True},
                             {"label": "Bank Name", "type": "text"}]})
        self.assertEqual(r.status_code, 200, r.text)
        out = r.json()
        self.assertEqual([f["key"] for f in out["standard"]][:4], ["first_name", "last_name", "preferred_name", "dob"])
        self.assertTrue(next(f for f in out["standard"] if f["key"] == "street")["required"])
        by = {f["key"]: f for f in out["form"]}
        self.assertEqual(list(by), ["nationality", "bank_name", "pan_number"])        # each once
        self.assertEqual((by["pan_number"]["documents"], by["pan_number"]["packetOnly"]), (["NDA"], False))
        self.assertTrue(by["pan_number"]["sensitive"])                                 # Private kept
        self.assertEqual((by["nationality"]["documents"], by["nationality"]["packetOnly"]), ([], True))
        self.assertEqual(by["bank_name"]["documents"], ["NDA"])
        self.assertEqual(out["hrAtOffer"], [])                     # hiring packet: nothing at the offer
        # With no extra fields it is exactly the form the saved packet's link shows.
        bare = self.client.post("/hr/packets/intake-preview", json={"doc_template_ids": ["t-offer", "t-nda"]}).json()
        self.assertEqual([f["key"] for f in bare["form"]], ["pan_number", "bank_name"])

    def test_an_optional_answer_left_empty_is_named_before_send(self):
        # Neil, 10/22 56:42 - the verifier sees what prints blank before Verify And Send.
        r = self.client.post("/hr/candidates/cand-1/hiring-packet/start", json={
            "inputs": {"job_title": "Analyst", "start_date": "2030-11-02", "offer_expires": "2030-10-28",
                       "employment_type": "full_time", "merge": {"probation_period": "90 days"},
                       "work_start": "09:00", "work_end": "17:30", "work_days": ["mon", "tue", "wed", "thu", "fri"]},
            "pay": {"base": 85000, "payBasis": "salary", "frequency": "annual", "currency": "USD"},
            "details": {"first_name": "Jane", "last_name": "Doe", "phone": "555-0100", "address": "12 Pine St",
                        "answers": {"pan_number": "ABCDE1234F"}}})
        self.assertEqual(r.status_code, 200, r.text)
        review = self.client.get(f"/hr/life-events/{r.json()['id']}/review").json()
        self.assertEqual(review["warnings"], ["Prints blank: Bank Name (NDA) - Jane left it empty. "
                                              "Click Edit to fill it in, or send as is."])
        self.assertTrue(review["canVerify"], review["problems"])        # a warning, never a block

    def test_an_empty_answer_with_a_default_is_not_called_blank(self):
        db = database.SessionLocal()
        _publish(db, "t-nda", NDA2, [PAN, {**BANK, "default": "HDFC"}, PROBATION], version=3)
        db.commit()
        db.close()
        r = self.client.post("/hr/candidates/cand-1/hiring-packet/start", json={
            "inputs": {"job_title": "Analyst", "start_date": "2030-11-02", "offer_expires": "2030-10-28",
                       "employment_type": "full_time", "merge": {"probation_period": "90 days"},
                       "work_start": "09:00", "work_end": "17:30", "work_days": ["mon", "tue", "wed", "thu", "fri"]},
            "pay": {"base": 85000, "payBasis": "salary", "frequency": "annual", "currency": "USD"},
            "details": {"first_name": "Jane", "last_name": "Doe", "phone": "555-0100", "address": "12 Pine St",
                        "answers": {"pan_number": "ABCDE1234F"}}})
        self.assertEqual(r.status_code, 200, r.text)
        review = self.client.get(f"/hr/life-events/{r.json()['id']}/review").json()
        self.assertEqual(review["warnings"], [])                        # it prints HDFC, not a blank

    def test_the_preview_lists_what_each_roles_own_documents_add(self):
        db = database.SessionLocal()
        content = _doc(_p("Safety card ", "{{safety_card}}", " for ", "{{full_name}}"), _sig("employee"))
        db.add(models.DocTemplate(id="t-site", name="Site NDA", category="hr", status="active", version=1, content=content,
                                  department="", published_version=1,
                                  published_meta={"fieldDefs": _clean_field_defs([{"token": "safety_card", "label": "Safety Card",
                                                                                   "type": "text", "source": "person"}])}))
        db.add(models.DocTemplateVersion(id="v-site", template_id="t-site", version_no=1, content=content))
        for gid, name, company, docs in (("r-site", "Site Associate", "co-review", [{"templateId": "t-site", "replaces": "t-nda"}]),
                                         ("r-desk", "Desk Associate", "co-review", []),
                                         ("r-away", "Away Associate", "co-other", [{"templateId": "t-site"}])):
            db.add(models.NexusGroup(id=gid, name=name, is_job_role=1, company_id=company, hiring_docs=docs))
        db.commit()
        db.close()
        body = {"doc_template_ids": ["t-offer", "t-nda"], "entity_id": "co-review"}
        roles = self.client.post("/hr/packets/intake-preview", json=body).json()["roles"]
        self.assertEqual(roles, [{"id": "r-site", "name": "Site Associate", "documents": ["Site NDA"],
                                  "replaces": ["NDA"], "asks": ["Safety Card"]}])
        only = self.client.post("/hr/packets/intake-preview", json={**body, "role_ids": ["r-desk"]}).json()["roles"]
        self.assertEqual(only, [])

    def test_a_field_that_would_not_save_says_why(self):
        r = self.client.post("/hr/packets/intake-preview", json={"doc_template_ids": ["t-nda"],
                                                                 "details_form": [{"label": "Phone"}]})
        self.assertEqual(r.status_code, 400)
        self.assertIn("already fills", r.json()["detail"])


if __name__ == "__main__":
    unittest.main()
