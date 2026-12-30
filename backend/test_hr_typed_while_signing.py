"""What a new hire types into the hiring packet reaches People (Pranshu,
12/16/2026), whether it was asked on the details form or while signing:

  - Routing / IFSC is one field: {{ifsc_code}}, {{routing_number}} and
    {{bank_routing_number}} all land in Pay & Benefits > Bank Accounts;
  - ZIP and PIN are one thing: {{zip_code}}, {{pin_code}}... with the city
    complete Current Address (never the work City / Postal Code kept with
    Microsoft 365);
  - a birthday typed the US way (04/12/1990) is kept, not dropped.

    python -m pytest test_hr_typed_while_signing.py -q
"""
import re
import unittest
from unittest import mock

import hr_life_events as hle
import hr_packet_docs as hpd
import models
import person_secrets
from test_hr_offer import OfferCase, _tpl
from test_hr_packet_review import CAND, CO, HR, _doc, _p, _sig

PACKET = _doc(_p("Birthday: ", "{{date_of_birth}}", " City: ", "{{city}}", " PIN: ", "{{pin_code}}"),
              _p("Bank: ", "{{bank_name}}", " Account: ", "{{bank_account_number}}"),
              _p("Routing: ", "{{ifsc_code}}", " Type: ", "{{type_of_account}}"),
              _sig("employee"), _sig("company"))


class ProfileFromAnswersTests(unittest.TestCase):
    def run_it(self, answers, personal=None):
        personal, bank = dict(personal or {}), []
        fields = [{"key": k, "label": k} for k in answers]
        hle._profile_from_answers(fields, answers, personal, bank, "Maya Torres", {})
        return personal, bank

    def test_zip_or_pin_and_city_complete_the_home_address(self):
        for key in ("zip_code", "pin_code", "zip", "postal_code"):
            personal, _ = self.run_it({"city": "San Clemente, CA", key: "92673"},
                                      {"currentAddress": "221 Avenida Del Mar"})
            self.assertEqual(personal["currentAddress"], "221 Avenida Del Mar, San Clemente, CA 92673", key)

    def test_an_address_that_already_says_them_is_left_alone(self):
        personal, _ = self.run_it({"city": "Irvine", "zip": "92618"}, {"currentAddress": "12 Pine St, Irvine, CA 92618"})
        self.assertEqual(personal["currentAddress"], "12 Pine St, Irvine, CA 92618")
        personal, _ = self.run_it({"pin_code": "400001"})
        self.assertEqual(personal["currentAddress"], "400001")

    def test_a_us_birthday_is_kept_as_a_date(self):
        for typed in ("04/12/1990", "4/12/1990", "1990-04-12"):
            self.assertEqual(self.run_it({"date_of_birth": typed})[0]["dob"], "1990-04-12", typed)
        self.assertNotIn("dob", self.run_it({"date_of_birth": "sometime in April"})[0])
        self.assertNotIn("dob", self.run_it({"date_of_birth": "13/40/1990"})[0])

    def test_the_national_id_and_the_account_are_sealed_once(self):
        # Neil, 12/29/2026 (person_secrets.py): both are kept sealed; the same answers read again
        # (a packet applied a second time) leave what is on file exactly as it is.
        answers = {"aadhaar_number": "2345 6789 0123", "bank_account_number": "000123456789", "bank_name": "Chase"}
        fields = [{"key": k, "label": k} for k in answers]
        personal, bank = {}, []
        hle._profile_from_answers(fields, answers, personal, bank, "Maya Torres", {})
        first_id, first_acc = personal["nationalId"], dict(bank[0])
        self.assertTrue(first_id.startswith("enc:") and first_acc["number"].startswith("enc:"))
        for never in ("2345 6789 0123", "000123456789"):
            self.assertNotIn(never, str(personal) + str(bank))
        hle._profile_from_answers(fields, answers, personal, bank, "Maya Torres", {})
        self.assertEqual((personal["nationalId"], bank), (first_id, [first_acc]))
        # One on file from before it was sealed is matched too, never added twice.
        legacy = [{"holder": "Maya Torres", "number": "000123456789"}]
        hle._profile_from_answers(fields, answers, {}, legacy, "Maya Torres", {})
        self.assertEqual(len(legacy), 1)

    def test_routing_and_ifsc_are_one_field(self):
        for key in ("ifsc_code", "routing_number", "bank_routing_number"):
            _, bank = self.run_it({"bank_name": "Chase", "bank_account_number": "000123456789", key: "021000021"})
            # The account number is kept sealed (Neil, 12/29/2026, person_secrets.py).
            self.assertTrue(bank[0]["number"].startswith("enc:"), key)
            self.assertEqual((bank[0]["routingOrIfsc"], person_secrets.unseal(bank[0]["number"]), bank[0]["bankName"]),
                             ("021000021", "000123456789", "Chase"), key)


class TypedWhileSigningTests(OfferCase):
    def setUp(self):
        super().setUp()
        _tpl(self.db, "t-us", "California Hiring Packet", PACKET, category="hr")
        self.db.commit()
        hire = next(s for s in self.client.get("/hr/packets").json()["settings"] if s["id"] == "s-hire")
        r = self.client.put("/hr/packets/documents", json={
            "id": "s-hire", "entity_id": CO, "event": "hire", "name": hire["name"], "flow": hire["flow"],
            "doc_template_ids": ["t-us"], "verify_role": "hr", "country": hire["country"] or "US",
            "field_sources": {
                "date_of_birth": {"source": "person"}, "city": {"source": "person"},
                "pin_code": {"source": "person"},
                "bank_name": {"source": "signing", "required": True},
                "bank_account_number": {"source": "signing", "required": True, "sensitive": True},
                "ifsc_code": {"source": "signing", "required": True},
                "type_of_account": {"source": "signing", "required": True}}})
        self.assertEqual(r.status_code, 200, r.text)

    def _to_signing(self, answers):
        self._send_and_sign(self._offer().json()["id"])
        packet = self.db.query(models.HrLifeEvent).filter_by(candidate_id="cand-1", kind="hire").one()
        token = re.search(r"/intake/([A-Za-z0-9_\-]+)", self._wait_for_mail()[2]).group(1)
        r = self.client.post(f"/hr/intake/public/{token}", json={"values": {
            "first_name": "Jane", "last_name": "Doe", "dob": "1990-04-12", "gender": "Female", "phone": "555-0100", "address": "12 Pine St", "emergency_name": "John Doe",
            "emergency_relationship": "Brother", "emergency_phone": "555-0199",
            "answers": answers}})
        self.assertEqual(r.status_code, 200, r.text)
        self.db.expire_all()
        return packet, self.db.query(models.HrSignRequest).filter_by(id=self._ev(packet.id).sign_request_id).first()

    @mock.patch.object(hpd, "FEDERAL_ALWAYS", ())   # signing the W-4 and I-9 is test_federal_forms_packets.py's
    def test_details_form_and_signing_answers_land_on_the_profile(self):
        packet, req = self._to_signing({"date_of_birth": "04/12/1990", "city": "Irvine, CA", "pin_code": "92618"})
        # The packet's first document follows its contents and Employee Details pages.
        boxes = {f["label"]: f for f in req.documents[1]["fields"] if f.get("type") == "text"}
        self.assertEqual(boxes["Ifsc Code"]["token"], "ifsc_code")        # each box knows its variable
        party = self._party(req.id, CAND)
        c = self.client
        c.post(f"/esign/public/{party.token}/consent", json={"agreed": True})
        c.post(f"/esign/public/{party.token}/otp/request", json={"channel": "email"})
        c.post(f"/esign/public/{party.token}/otp/verify", json={"code": self.codes[party.email]})
        typed = {"Bank Name": "Wells Fargo", "Bank Account Number": "555000111222", "Ifsc Code": "121000248",
                 "Type Of Account": "Savings"}
        r = c.post(f"/esign/public/{party.token}/sign", json={
            "consent": True, "signature_kind": "typed", "signature_data": party.name,
            "format_demonstrated": "pdf_rendered_in_session", "pages_viewed": 1, "pages_total": 1,
            "field_values": {boxes[k]["id"]: v for k, v in typed.items()}})
        self.assertEqual(r.status_code, 200, r.text)
        self._sign(self._party(req.id, HR))
        packet = self._ev(packet.id)
        self.assertEqual(packet.status, "completed", packet.apply_note)

        self.db.expire_all()
        emp = self.db.query(models.NexusEmployee).filter_by(id=packet.employee_id).one()
        self.assertEqual(emp.personal["dob"], "1990-04-12")
        self.assertEqual(emp.personal["currentAddress"], "12 Pine St, Irvine, CA 92618")
        self.assertEqual((emp.city or "", emp.postal_code or ""), ("", ""))     # the work address is untouched
        self.assertEqual([(b["bankName"], person_secrets.unseal(b["number"]), b["routingOrIfsc"], b["type"])
                          for b in emp.bank],
                         [("Wells Fargo", "555000111222", "121000248", "savings")])
        self.assertNotIn("555000111222", str(emp.bank))                       # sealed where it is kept
        self.assertEqual(len(emp.bank[0]["id"]), 32)                          # and the account has its id
        self.assertNotIn("555000111222", str(emp.personal))                   # never on Personal Details

    def test_an_envelope_sent_before_boxes_knew_their_variable_is_read_by_label(self):
        """Packets already out on 12/16/2026 carry no token - the label still matches."""
        packet, req = self._to_signing({"date_of_birth": "04/12/1990"})
        first = req.documents[1]           # the first document, after the contents and Employee Details pages
        first = {**first, "fields": [{k: v for k, v in f.items() if k != "token"} for f in first["fields"]]}
        req.documents = [req.documents[0], first] + list(req.documents[2:])
        party = self._party(req.id, CAND)
        boxes = {f["label"]: f["id"] for f in first["fields"] if f.get("type") == "text"}
        party.field_values = {boxes["Bank Account Number"]: "777", boxes["Ifsc Code"]: "021000021"}
        self.db.commit()
        fields, answers = hle._typed_while_signing(self.db, self._ev(packet.id))
        self.assertEqual(answers, {"bank_account_number": "777", "ifsc_code": "021000021"})
        self.assertEqual({f["key"] for f in fields}, {"bank_account_number", "ifsc_code"})


if __name__ == "__main__":
    unittest.main()
