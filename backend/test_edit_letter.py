"""Edit Letter and the raise letter's date (Pranshu, 12/29/2026): the letter
and the person's profile say the same - name, role, date and pay.

    python -m pytest test_edit_letter.py
"""
import copy
import unittest

import letter_parts
import models
from test_e2e_hr_dec15 import AMANDA, HR, PRIYA, ChangeLetterJourney


ADMIN = "ada.admin@greensglobal.com"


def _t(text):
    return {"type": "text", "text": text}


def _v(token):
    return {"type": "mergeField", "attrs": {"token": token}}


# The raise letter live today: it prints the pay, not the date.
RAISE = {"pages": [{"id": "p1", "json": {"type": "doc", "content": [
    {"type": "paragraph", "content": [_t("Dear "), _v("full_name"), _t(",")]},
    {"type": "paragraph", "content": [_t("Your wage will be increased by "), _v("pay_increase"),
                                      _t(" starting the next pay period. Your new wage will be "), _v("salary"), _t(".")]},
    {"type": "signatureBlock", "attrs": {"role": "employee", "label": ""}},
    {"type": "signatureBlock", "attrs": {"role": "company", "label": ""}}]}}]}


class EditLetterTests(ChangeLetterJourney):
    # The base's own journeys run in their file, on the starter letter.
    test_promotion_prints_both_sentences_then_the_new_job_description = None
    test_pay_change_same_role_half_pay = None
    test_role_change_without_pay_says_the_pay_stays = None
    test_pay_change_refusals = None

    def setUp(self):
        super().setUp()
        s = self.db.query(models.HrPacketSetting).filter_by(event="promotion").first()
        self.sid, self.tid = s.id, s.doc_template_ids[0]
        self.db.query(models.NexusSetting).filter_by(key=letter_parts.MARK).delete()
        self._put(RAISE)

    def _put(self, content):
        t = self.db.get(models.DocTemplate, self.tid)
        v = self.db.query(models.DocTemplateVersion).filter_by(template_id=self.tid, version_no=t.published_version).first()
        t.content, v.content = copy.deepcopy(content), copy.deepcopy(content)
        self.db.commit()

    def _letter(self):
        r = self.client.get(f"/documents/templates/{self.tid}/letter")
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()

    def _save(self, content, version=None):
        return self.client.put(f"/documents/templates/{self.tid}/letter",
                               json={"content": content, "version": version or self._letter()["version"]})

    def _admin(self):
        self.db.add(models.NexusRole(email=ADMIN, role="administrator"))
        self.db.commit()
        self._as(ADMIN)

    def test_the_raise_letter_gets_its_date_once_and_keeps_its_history(self):
        before = self.db.get(models.DocTemplate, self.tid).published_version
        out = letter_parts.apply_once(self.db)
        self.assertEqual((len(out["changed"]), out["left"]), (1, []))
        t = self.db.get(models.DocTemplate, self.tid)
        self.assertEqual(t.published_version, before + 1)
        self.assertIn("effective_date", letter_parts.tokens_of(t.content))
        self.assertNotIn("next pay period", str(t.content))
        old = self.db.query(models.DocTemplateVersion).filter_by(template_id=self.tid, version_no=before).one()
        self.assertIn("next pay period", str(old.content))
        self.assertIsNone(letter_parts.apply_once(self.db))

    def test_other_words_are_left_for_hr_and_the_packet_says_so(self):
        import hr_packet_docs as hpd
        self._put({"pages": [{"id": "p1", "json": {"type": "doc", "content": [
            {"type": "paragraph", "content": [_t("Soon you get "), _v("salary")]}]}}]})
        self.assertEqual(len(letter_parts.apply_once(self.db)["left"]), 1)
        check = next(c for c in hpd.readiness(self.db, self.db.get(models.HrPacketSetting, self.sid)) if c["key"] == "datePrints")
        self.assertEqual((check["ok"], check["severity"]), (False, "warn"))

    def test_a_raise_the_letter_and_the_profile_say_the_same(self):
        letter_parts.apply_once(self.db)
        # HR rewords it first: the new words go out, the values still come from the form.
        self._admin()
        doc = self._letter()
        doc["content"]["pages"][0]["json"]["content"].insert(1, {"type": "paragraph", "content": [_t("You have done great work.")]})
        r = self._save(doc["content"], doc["version"])
        self.assertEqual(r.status_code, 200, r.text)
        self._as(HR)
        r = self._start(PRIYA, "pay_change", pay={"base": 45, "payBasis": "hourly", "currency": "USD"})
        self.assertEqual(r.status_code, 200, r.text)
        review, text = self._letter_text(r.json()["id"])
        self.assertIn("You have done great work.", text)
        emp = self._emp(PRIYA)
        self.assertIn(f"{emp.first_name} {emp.last_name}", text)
        self.assertIn("effective 01/01/2027. Your new wage will be $45.00 per hour.", text)
        self._send_and_sign(r.json()["id"], review, PRIYA)
        emp = self._emp(PRIYA)
        self.assertEqual((float(emp.compensation["base"]), emp.compensation["effectiveDate"]), (45.0, "2027-01-01"))
        self.assertEqual(float(emp.compensation["history"][0]["base"]), 40.0)

    def test_a_promotion_the_letter_and_the_profile_say_the_same(self):
        self._put({"pages": [{"id": "p1", "json": {"type": "doc", "content": [
            {"type": "paragraph", "content": [_t("Dear "), _v("full_name"), _t(", you are now "), _v("new_title"),
                                              _t(" from "), _v("effective_date"), _t(" at "), _v("salary"), _t(".")]},
            *RAISE["pages"][0]["json"]["content"][2:]]}}]})
        r = self._start(AMANDA, "promotion", "jr-asm2", {"base": 24, "payBasis": "hourly", "currency": "USD"})
        self.assertEqual(r.status_code, 200, r.text)
        review, text = self._letter_text(r.json()["id"])
        self.assertIn("you are now ASM 2 from 01/01/2027 at $24.00 per hour.", text)
        self._send_and_sign(r.json()["id"], review, AMANDA)
        emp = self._emp(AMANDA)
        self.assertEqual((emp.job_title, float(emp.compensation["base"]), emp.compensation["effectiveDate"]),
                         ("ASM 2", 24.0, "2027-01-01"))

    def test_the_parts_that_match_the_profile_and_the_signatures_stay(self):
        self._admin()
        doc = self._letter()
        self.assertEqual([p["label"] for p in doc["parts"]], ["name", "pay"])
        typed = copy.deepcopy(doc["content"])
        typed["pages"][0]["json"]["content"][1]["content"][3] = _t("$45.00")
        r = self._save(typed)
        self.assertEqual(r.status_code, 400)
        self.assertIn("The pay must stay in the letter", r.json()["detail"])
        unsigned = copy.deepcopy(doc["content"])
        unsigned["pages"][0]["json"]["content"].pop()
        self.assertEqual(self._save(unsigned).status_code, 400)
        self.assertEqual(self._letter()["version"], doc["version"])          # nothing was kept

    def test_the_same_holds_for_one_persons_copy(self):
        r = self._start(PRIYA, "pay_change", pay={"base": 45, "payBasis": "hourly", "currency": "USD"})
        eid = r.json()["id"]
        did = self.client.get(f"/hr/life-events/{eid}/review").json()["documents"][0]["documentId"]
        mine = self.client.get(f"/hr/life-events/{eid}/documents/{did}/wording").json()
        self.assertEqual([p["label"] for p in mine["parts"]], ["name", "pay"])
        mine["content"]["pages"][0]["json"]["content"][1]["content"][3] = _t("$99.00")
        r = self.client.put(f"/hr/life-events/{eid}/documents/{did}/wording", json={"content": mine["content"]})
        self.assertEqual(r.status_code, 400, r.text)
        self.assertIn("The pay must stay", r.json()["detail"])

    def test_two_people_editing_and_a_draft_in_documents(self):
        self._admin()
        doc = self._letter()
        self.assertEqual(self._save(doc["content"], doc["version"]).status_code, 200)
        self.assertEqual(self._save(doc["content"], doc["version"]).status_code, 409)       # the second, still on the old one
        r = self.client.patch(f"/documents/templates/{self.tid}", json={"content": doc["content"]})
        self.assertEqual(r.status_code, 200, r.text)
        r = self.client.get(f"/documents/templates/{self.tid}/letter")                      # someone's draft is never released
        self.assertEqual(r.status_code, 409)
        self.assertIn("not published yet", r.json()["detail"])

    def test_only_who_may_change_the_template(self):
        self._admin()
        doc = self._letter()
        self._as(PRIYA)
        self.assertEqual(self.client.get(f"/documents/templates/{self.tid}/letter").status_code, 403)
        r = self.client.put(f"/documents/templates/{self.tid}/letter", json={"content": doc["content"], "version": doc["version"]})
        self.assertEqual(r.status_code, 403)


if __name__ == "__main__":
    unittest.main()
