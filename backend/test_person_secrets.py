"""A person's National ID and bank account numbers (Neil, 12/29/2026) -
person_secrets.py, pinned.

- Sealed where they are kept ("enc:" + secret_box), opened only on the
  server; a value not sealed yet reads as it is.
- A screen gets the last four only; a save keeps the number on file unless a
  new one is typed.
- Each Show writes one audit row that never carries the number.
- The one-time pass seals what is on file - removed people and the copy a
  contractor invoice froze included - once, and again safely if it died.

The numbers below are made up.

    python -m pytest test_person_secrets.py
"""
import contextlib
import io
import json
import os
import tempfile
import unittest
from unittest import mock

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"

import audit_capture  # noqa: E402
import database  # noqa: E402
import models  # noqa: E402
import person_secrets as ps  # noqa: E402
import secret_box  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)

SSN = "123-45-6789"
AADHAAR = "2345 6789 0123"
ACCOUNT = "000123456789"
ACCOUNT2 = "50100200300400"
D = "@greensglobal.com"


def _quiet_log():
    """Let the next failure be logged: the module says it at most once a minute."""
    for k in ps._last_logged:
        ps._last_logged[k] = 0.0


class SealAndOpen(unittest.TestCase):
    def setUp(self):
        _quiet_log()

    def test_a_round_trip(self):
        sealed = ps.seal(f"  {SSN} ")
        self.assertTrue(sealed.startswith("enc:"))
        self.assertNotIn(SSN, sealed)
        self.assertNotIn("6789", sealed[:8])
        self.assertEqual(ps.unseal(sealed), SSN)

    def test_nothing_stays_nothing(self):
        self.assertEqual((ps.seal(""), ps.seal(None), ps.seal("   ")), ("", "", ""))
        self.assertEqual((ps.unseal(""), ps.unseal(None)), ("", ""))

    def test_a_sealed_value_is_not_sealed_again(self):
        sealed = ps.seal(SSN)
        self.assertEqual(ps.seal(sealed), sealed)
        self.assertEqual(ps.unseal(ps.seal(ps.seal(sealed))), SSN)

    def test_sealing_twice_gives_two_forms_of_one_number(self):
        a, b = ps.seal(SSN), ps.seal(SSN)
        self.assertNotEqual(a, b)
        self.assertEqual((ps.unseal(a), ps.unseal(b)), (SSN, SSN))

    def test_a_plain_value_reads_as_it_is(self):
        # A row the one-time pass has not reached yet.
        self.assertEqual(ps.unseal(f" {SSN} "), SSN)
        self.assertEqual(ps.unseal(123456), "123456")

    def test_the_number_on_file_keeps_its_sealed_form(self):
        sealed = ps.seal(SSN)
        self.assertEqual(ps.keep_or_seal(sealed, SSN), sealed)
        other = ps.keep_or_seal(sealed, AADHAAR)
        self.assertNotEqual(other, sealed)
        self.assertEqual(ps.unseal(other), AADHAAR)
        self.assertTrue(ps.keep_or_seal(SSN, SSN).startswith("enc:"))       # one still plain is sealed
        self.assertEqual(ps.keep_or_seal(sealed, ""), "")

    def test_a_value_sealed_with_another_key_reads_as_nothing_and_says_so_once(self):
        from cryptography.fernet import Fernet
        foreign = "enc:" + Fernet(Fernet.generate_key()).encrypt(SSN.encode()).decode()
        with self.assertLogs("person_secrets", level="WARNING") as seen:
            self.assertEqual(ps.unseal(foreign), "")
            self.assertEqual(ps.unseal(foreign), "")          # a second one within the minute is not said again
            self.assertEqual(ps.last4(foreign), "")
        self.assertEqual(len(seen.output), 1)
        self.assertNotIn(SSN, seen.output[0])
        self.assertNotIn(foreign[4:], seen.output[0])

    def test_no_key_never_fails_a_save(self):
        # A deployed API never starts without the key (secret_box.require_key_on_azure);
        # anything else that gets here keeps the number as typed and says so, without it.
        with mock.patch.object(secret_box, "encrypt", side_effect=RuntimeError("no key")), \
                self.assertLogs("person_secrets", level="WARNING") as seen:
            self.assertEqual(ps.seal(SSN), SSN)
        self.assertEqual(len(seen.output), 1)
        self.assertNotIn(SSN, seen.output[0])
        with mock.patch.object(secret_box, "decrypt", side_effect=RuntimeError("no key")):
            self.assertEqual(ps.unseal("enc:" + "x" * 60), "")

    def test_a_laptop_seals_with_the_local_key(self):
        # With no NEXUS_VAULT_KEY secret_box uses its local key, as the federal forms do.
        self.assertEqual(ps.unseal(ps.seal(ACCOUNT)), ACCOUNT)
        self.assertEqual(secret_box.decrypt(ps.seal(ACCOUNT)[4:]), ACCOUNT)     # the federal forms' own form


class LastFour(unittest.TestCase):
    def test_the_last_four(self):
        self.assertEqual(ps.last4(SSN), "6789")
        self.assertEqual(ps.last4(ps.seal(SSN)), "6789")
        self.assertEqual(ps.last4(AADHAAR), "0123")
        self.assertEqual(ps.last4("XXXX 9012"), "9012")
        self.assertEqual(ps.last4("AB-12 34.5"), "2345")       # letters and digits only

    def test_nothing_on_file(self):
        self.assertEqual((ps.last4(""), ps.last4(None), ps.last4("  ")), ("", "", ""))

    def test_a_short_number_shows_none_of_itself(self):
        for short in ("1", "12", "123", "1-2"):
            got = ps.last4(short)
            self.assertTrue(got, short)                         # something is on file
            self.assertFalse(any(c.isalnum() for c in got), short)
        self.assertEqual(ps.last4("123"), "\u2022\u2022\u2022")
        self.assertEqual(ps.last4("1234"), "1234")
        self.assertTrue(ps.looks_masked(ps.last4("123")))       # sent back, it changes nothing


class PersonalBlock(unittest.TestCase):
    def test_a_screen_gets_the_last_four_only(self):
        stored = {"dob": "1990-01-31", "nationalId": ps.seal(SSN), "nationalIdLast": "6789",
                  "emergency": {"name": "Al"}}
        before = json.dumps(stored, sort_keys=True)
        out = ps.personal_out(stored)
        self.assertEqual(out, {"dob": "1990-01-31", "emergency": {"name": "Al"}, "nationalIdLast4": "6789"})
        self.assertEqual(json.dumps(stored, sort_keys=True), before)        # the stored block is not touched
        self.assertNotIn(SSN, json.dumps(out))
        self.assertNotIn("enc:", json.dumps(out))

    def test_a_plain_one_is_masked_too(self):
        self.assertEqual(ps.personal_out({"nationalId": SSN}), {"nationalIdLast4": "6789"})

    def test_none_on_file(self):
        self.assertEqual(ps.personal_out(None), {"nationalIdLast4": ""})
        self.assertEqual(ps.personal_out({}), {"nationalIdLast4": ""})
        self.assertEqual(ps.personal_out({"nationalId": ""}), {"nationalIdLast4": ""})

    def test_a_new_number_is_sealed(self):
        got = ps.personal_in({"dob": "1990-01-31"}, {"nationalId": f" {SSN} ", "maritalStatus": "single"})
        self.assertEqual(set(got), {"nationalId", "maritalStatus"})
        self.assertTrue(got["nationalId"].startswith("enc:"))
        self.assertEqual(ps.unseal(got["nationalId"]), SSN)
        self.assertEqual(got["maritalStatus"], "single")

    def test_blank_clears_it(self):
        self.assertEqual(ps.personal_in({"nationalId": ps.seal(SSN)}, {"nationalId": ""}), {"nationalId": ""})
        self.assertEqual(ps.personal_in({"nationalId": ps.seal(SSN)}, {"nationalId": "   "}), {"nationalId": ""})

    def test_a_mask_changes_nothing(self):
        stored = {"nationalId": ps.seal(SSN)}
        for mask in ("\u2022\u2022\u2022\u2022 6789", "***-**-6789", "\u2022\u2022\u2022", stored["nationalId"]):
            self.assertEqual(ps.personal_in(stored, {"nationalId": mask, "dob": "1990-01-31"}), {"dob": "1990-01-31"})
        self.assertEqual(ps.personal_in(stored, {"nationalId": None}), {})

    def test_the_last_four_never_comes_back_in(self):
        got = ps.personal_in({}, {"nationalIdLast4": "6789", "nationalIdLast": "6789", "dob": "1990-01-31"})
        self.assertEqual(got, {"dob": "1990-01-31"})

    def test_the_same_number_again_is_no_change(self):
        stored = {"nationalId": ps.seal(SSN)}
        self.assertEqual(ps.personal_in(stored, {"nationalId": SSN}), {})
        # ...unless the one on file was still plain: then it is sealed on the way.
        got = ps.personal_in({"nationalId": SSN}, {"nationalId": SSN})
        self.assertEqual(ps.unseal(got["nationalId"]), SSN)
        self.assertTrue(got["nationalId"].startswith("enc:"))

    def test_other_keys_pass_through_untouched(self):
        em = {"name": "Al", "phone": "555-0100"}
        got = ps.personal_in({"dob": "x"}, {"emergency": em, "currentAddress": "1 Home St"})
        self.assertEqual(got, {"emergency": em, "currentAddress": "1 Home St"})

    def test_the_whole_number_for_the_server(self):
        emp = models.NexusEmployee(personal={"nationalId": ps.seal(AADHAAR)})
        self.assertEqual(ps.national_id(emp), AADHAAR)
        self.assertEqual(ps.national_id(models.NexusEmployee(personal={"nationalId": SSN})), SSN)   # not sealed yet
        self.assertEqual(ps.national_id(models.NexusEmployee(personal={})), "")
        self.assertEqual(ps.national_id(models.NexusEmployee(personal=None)), "")


class BankAccounts(unittest.TestCase):
    def stored(self):
        return [{"id": "a1", "holder": "Ada T", "bankName": "Chase", "routingOrIfsc": "021000021",
                 "type": "checking", "number": ps.seal(ACCOUNT), "source": "direct_deposit"},
                {"id": "a2", "holder": "Ada T", "bankName": "HDFC", "routingOrIfsc": "HDFC0000001",
                 "type": "savings", "number": ps.seal(ACCOUNT2), "percent": "20"}]

    def test_a_screen_never_gets_the_number(self):
        out = ps.bank_out(self.stored())
        self.assertEqual(out[0], {"id": "a1", "bankName": "Chase", "holder": "Ada T", "routingOrIfsc": "021000021",
                                  "type": "checking", "source": "direct_deposit", "numberLast4": "6789"})
        self.assertEqual((out[1]["numberLast4"], out[1]["percent"]), ("0400", "20"))
        blob = json.dumps(out)
        for never in (ACCOUNT, ACCOUNT2, "enc:", '"number"'):
            self.assertNotIn(never, blob)

    def test_nothing_on_file(self):
        self.assertEqual((ps.bank_out(None), ps.bank_out([]), ps.bank_out("junk")), ([], [], []))
        self.assertEqual(ps.bank_out([{"holder": "Ada T"}])[0]["numberLast4"], "")

    def test_an_account_with_no_id_gets_the_same_one_on_every_read(self):
        legacy = [{"holder": "Ada T", "bankName": "Chase", "routingOrIfsc": "021000021", "number": ACCOUNT},
                  {"holder": "Ada T", "bankName": "Chase", "routingOrIfsc": "021000021", "number": ACCOUNT2}]
        first, again = ps.bank_out(legacy), ps.bank_out([dict(a) for a in legacy])
        self.assertEqual([a["id"] for a in first], [a["id"] for a in again])
        self.assertNotEqual(first[0]["id"], first[1]["id"])               # two alike are still two
        # Made from where it stands, never from the number.
        other = ps.bank_out([{**legacy[0], "number": "999999999999"}])
        self.assertEqual(other[0]["id"], first[0]["id"])
        emp = models.NexusEmployee(bank=legacy)
        self.assertEqual(ps.bank_number(emp, first[1]["id"]), ACCOUNT2)

    def test_a_save_with_no_number_keeps_the_one_on_file(self):
        stored = self.stored()
        got = ps.bank_in(stored, [{"id": "a1", "holder": "Ada Lovelace", "bankName": "Chase",
                                   "routingOrIfsc": "021000021", "type": "checking", "numberLast4": "6789"}])
        self.assertEqual(len(got), 1)                                     # the account left out is removed
        self.assertEqual(got[0]["number"], stored[0]["number"])           # the very sealed form: no change
        self.assertEqual((got[0]["id"], got[0]["holder"], got[0]["source"]), ("a1", "Ada Lovelace", "direct_deposit"))
        self.assertNotIn("numberLast4", got[0])

    def test_a_mask_sent_back_keeps_the_one_on_file(self):
        stored = self.stored()
        for mask in ("\u2022\u2022\u2022\u2022 6789", "********6789", stored[1]["number"]):
            got = ps.bank_in(stored, [{"id": "a1", "number": mask}])
            self.assertEqual(got[0]["number"], stored[0]["number"], mask)

    def test_a_new_number_is_sealed(self):
        stored = self.stored()
        got = ps.bank_in(stored, [{"id": "a1", "number": f" {ACCOUNT2} "}, {"id": "a2"}])
        self.assertTrue(got[0]["number"].startswith("enc:"))
        self.assertEqual(ps.unseal(got[0]["number"]), ACCOUNT2)
        self.assertEqual(got[1]["number"], stored[1]["number"])
        # The number already on file, typed again, is no change.
        self.assertEqual(ps.bank_in(stored, [{"id": "a1", "number": ACCOUNT}])[0]["number"], stored[0]["number"])

    def test_a_new_account_needs_its_number(self):
        with self.assertRaises(ValueError) as e:
            ps.bank_in(self.stored(), [{"id": "a1"}, {"holder": "Ada T", "bankName": "Wells Fargo"}])
        self.assertEqual(str(e.exception), "Enter the account number.")
        for junk in ({"id": "nobody"}, {"id": "nobody", "number": "\u2022\u2022\u2022\u2022 1234"}, {"number": "  "}):
            with self.assertRaises(ValueError):
                ps.bank_in(self.stored(), [junk])

    def test_a_new_account_is_sealed_and_given_an_id(self):
        got = ps.bank_in(self.stored(), [{"holder": "Ada T", "bankName": "Wells Fargo", "number": "777700001111",
                                          "numberLast4": "9999"}, {"id": "a2"}])
        self.assertEqual([a.get("bankName") for a in got], ["Wells Fargo", "HDFC"])    # the request's order
        self.assertEqual(len(got[0]["id"]), 32)
        self.assertEqual(ps.unseal(got[0]["number"]), "777700001111")
        self.assertNotIn("numberLast4", got[0])
        self.assertEqual(got[1]["id"], "a2")

    def test_an_account_on_file_with_no_id_is_matched_and_given_one(self):
        legacy = [{"holder": "Ada T", "bankName": "Chase", "routingOrIfsc": "021000021", "number": ACCOUNT}]
        shown = ps.bank_out(legacy)[0]["id"]
        got = ps.bank_in(legacy, [{"id": shown, "holder": "Ada T", "bankName": "Chase", "routingOrIfsc": "021000021"}])
        self.assertEqual(ps.unseal(got[0]["number"]), ACCOUNT)
        self.assertTrue(got[0]["number"].startswith("enc:"))              # the plain one is sealed on the way
        self.assertEqual(len(got[0]["id"]), 32)
        self.assertNotEqual(got[0]["id"], shown)

    def test_one_id_sent_twice_is_one_account(self):
        with self.assertRaises(ValueError):
            ps.bank_in(self.stored(), [{"id": "a1"}, {"id": "a1"}])

    def test_an_empty_save_removes_them_all(self):
        self.assertEqual(ps.bank_in(self.stored(), []), [])
        self.assertEqual(ps.bank_in(self.stored(), None), [])

    def test_the_stored_list_is_not_touched(self):
        stored = self.stored()
        before = json.dumps(stored)
        ps.bank_in(stored, [{"id": "a1", "holder": "Changed"}])
        ps.bank_out(stored)
        self.assertEqual(json.dumps(stored), before)

    def test_adding_one_from_a_signed_packet(self):
        bank = [{"number": ACCOUNT, "bankName": "Old"}]                   # one still plain
        self.assertFalse(ps.bank_add(bank, {"holder": "Ada T", "number": ACCOUNT}))    # the same account never twice
        self.assertTrue(ps.bank_add(bank, {"holder": "Ada T", "number": ACCOUNT2, "type": "savings"}))
        self.assertFalse(ps.bank_add(bank, {"holder": "Ada T", "number": ACCOUNT2}))   # ...against a sealed one too
        self.assertFalse(ps.bank_add(bank, {"holder": "Ada T", "number": ""}))
        self.assertEqual(len(bank), 2)
        self.assertTrue(bank[1]["number"].startswith("enc:"))
        self.assertEqual((ps.unseal(bank[1]["number"]), len(bank[1]["id"])), (ACCOUNT2, 32))

    def test_the_whole_number_of_one_account(self):
        emp = models.NexusEmployee(bank=self.stored())
        self.assertEqual(ps.bank_number(emp, "a2"), ACCOUNT2)
        self.assertEqual((ps.bank_number(emp, "nobody"), ps.bank_number(emp, ""), ps.bank_number(emp, None)),
                         ("", "", ""))
        self.assertEqual(ps.bank_number(models.NexusEmployee(bank=None), "a1"), "")


class _Db(unittest.TestCase):
    @classmethod
    def tearDownClass(cls):
        database.engine.dispose()

    def setUp(self):
        _quiet_log()
        db = database.SessionLocal()
        for m in (models.NexusEmployee, models.AuditLog, models.AuditChange, models.NexusSetting,
                  models.ContractorInvoice):
            db.query(m).execution_options(include_deleted=True).delete()
        db.commit()
        db.close()

    def db(self):
        return database.SessionLocal()

    def person(self, eid, **kw):
        db = self.db()
        db.add(models.NexusEmployee(id=eid, first_name=eid.title(), last_name="T", work_email=f"{eid}{D}",
                                    status=kw.pop("status", "active"), deleted_at=kw.pop("deleted_at", ""),
                                    updated_at="2026-11-01T00:00:00+00:00", **kw))
        db.commit()
        db.close()

    def read(self, eid):
        db = self.db()
        try:
            e = (db.query(models.NexusEmployee).filter_by(id=eid)
                 .execution_options(include_deleted=True).one())
            return {"personal": e.personal, "bank": e.bank, "updated_at": e.updated_at}
        finally:
            db.close()


class Shown(_Db):
    def test_one_row_a_show_and_never_the_number(self):
        self.person("ada", personal={"nationalId": ps.seal(SSN)},
                    bank=[{"id": "a1", "number": ps.seal(ACCOUNT)}])
        db = self.db()
        emp = db.query(models.NexusEmployee).filter_by(id="ada").one()
        user = {"email": f"hr{D}", "role": "administrator"}
        ps.note_shown(db, user, emp, "nationalId")
        ps.note_shown(db, user, emp, "bank")
        db.close()
        db = self.db()                                              # committed: another session sees them
        rows = db.query(models.AuditLog).order_by(models.AuditLog.id).all()
        db.close()
        self.assertEqual([r.action for r in rows], ["Showed a National ID", "Showed a bank account number"])
        for r in rows:
            self.assertEqual((r.user_email, r.user_role, r.resource_type, r.resource_id, r.module, r.kind, r.acting_as),
                             (f"hr{D}", "administrator", "employee", "ada", "people", "view", ""))
            self.assertEqual(json.loads(r.details), {"employee": f"ada{D}"})
            blob = " ".join(str(getattr(r, c.name)) for c in models.AuditLog.__table__.columns)
            for never in (SSN, "6789", ACCOUNT, "enc:"):
                self.assertNotIn(never, blob)

    def test_under_act_as_the_row_names_the_real_person(self):
        self.person("ada")
        db = self.db()
        emp = db.query(models.NexusEmployee).filter_by(id="ada").one()
        ps.note_shown(db, {"email": f"hr{D}", "role": "manager", "acting_as": True, "real_email": f"Super{D}"},
                      emp, "bank")
        row = db.query(models.AuditLog).one()
        db.close()
        self.assertEqual((row.user_email, row.acting_as), (f"super{D}", f"hr{D}"))
        self.assertEqual(json.loads(row.details), {"employee": f"ada{D}", "acting_as": f"hr{D}"})

    def test_inside_a_request_the_row_names_who_the_sign_in_check_found(self):
        self.person("ada")
        _ctx, token = audit_capture.begin_request("/hr/employees/ada/reveal", "POST", "127.0.0.1")
        audit_capture.note_identity(f"super{D}", f"hr{D}")
        try:
            db = self.db()
            emp = db.query(models.NexusEmployee).filter_by(id="ada").one()
            ps.note_shown(db, {"email": f"hr{D}", "role": "manager"}, emp, "nationalId")
            row = db.query(models.AuditLog).one()
            db.close()
        finally:
            audit_capture.end_request(token)
        self.assertEqual((row.user_email, row.acting_as), (f"super{D}", f"hr{D}"))

    def test_only_the_two_kinds(self):
        self.person("ada")
        db = self.db()
        emp = db.query(models.NexusEmployee).filter_by(id="ada").one()
        with self.assertRaises(ValueError):
            ps.note_shown(db, {"email": f"hr{D}"}, emp, "pan")
        self.assertEqual(db.query(models.AuditLog).count(), 0)
        db.close()


class TheOneTimePass(_Db):
    def seed(self):
        self.person("ada", personal={"dob": "1990-01-31", "nationalId": SSN, "emergency": {"name": "Al"}},
                    bank=[{"holder": "Ada T", "bankName": "Chase", "routingOrIfsc": "021000021",
                           "type": "checking", "number": ACCOUNT}])
        # Removed: hidden from every ordinary read, still sealed.
        self.person("gone", deleted_at="2026-10-01T00:00:00+00:00", status="offboarded",
                    personal={"nationalId": AADHAAR},
                    bank=[{"id": "kept", "holder": "Gone T", "number": ACCOUNT2}, {"holder": "Gone T", "number": ""}])
        # Already sealed, already has an id: skipped.
        self.person("done", personal={"nationalId": ps.seal(SSN)}, bank=[{"id": "d1", "number": ps.seal(ACCOUNT)}])
        self.person("none", personal={"dob": "1985-05-05"}, bank=[])
        db = self.db()
        db.add(models.ContractorInvoice(id="inv-1", employee_email=f"ada{D}", number=7, period_start="2026-11-01",
                                        period_end="2026-11-30", status="sent", created_at="2026-12-01",
                                        snapshot={"number": 7, "billedBy": {"name": "Ada T"},
                                                  "bank": {"holder": "Ada T", "number": ACCOUNT, "ifsc": "HDFC0000001"}}))
        db.add(models.ContractorInvoice(id="inv-2", employee_email=f"ada{D}", number=8, period_start="2026-12-01",
                                        period_end="2026-12-31", status="draft", created_at="2026-12-29",
                                        snapshot={"number": 8, "bank": {"holder": "Ada T", "number": ""}}))
        db.commit()
        db.close()

    def run_it(self):
        said = io.StringIO()
        with contextlib.redirect_stdout(said), contextlib.redirect_stderr(said):
            out = ps.seal_existing_once()
        for never in (SSN, AADHAAR, ACCOUNT, ACCOUNT2, "enc:"):
            self.assertNotIn(never, said.getvalue())
            self.assertNotIn(never, json.dumps(out))
        return out

    def test_what_it_would_find(self):
        self.seed()
        db = self.db()
        got = ps.preview(db)
        db.close()
        self.assertEqual(got, {"done": False, "mayRun": True, "nationalIdsPlain": 2, "nationalIdsSealed": 1,
                               "accountsPlain": 2, "accountsSealed": 1, "accountsWithNoNumber": 1,
                               "accountsWithNoId": 2, "invoicesPlain": 1, "invoicesSealed": 0})
        self.assertEqual(self.read("ada")["personal"]["nationalId"], SSN)        # nothing written

    def test_it_seals_what_is_on_file(self):
        self.seed()
        done_before = self.read("done")
        out = self.run_it()
        self.assertEqual(out, {"ran": True, "why": "", "people": 2, "nationalIds": 2, "accounts": 2, "ids": 2,
                               "invoices": 1, "failed": 0})
        ada, gone = self.read("ada"), self.read("gone")              # read back in a new session: really saved
        self.assertTrue(ada["personal"]["nationalId"].startswith("enc:"))
        self.assertEqual(ps.unseal(ada["personal"]["nationalId"]), SSN)
        self.assertEqual((ada["personal"]["dob"], ada["personal"]["emergency"]), ("1990-01-31", {"name": "Al"}))
        self.assertEqual(ps.unseal(ada["bank"][0]["number"]), ACCOUNT)
        self.assertTrue(ada["bank"][0]["number"].startswith("enc:"))
        self.assertEqual(len(ada["bank"][0]["id"]), 32)
        self.assertEqual((ada["bank"][0]["bankName"], ada["bank"][0]["routingOrIfsc"]), ("Chase", "021000021"))
        # The removed person too.
        self.assertEqual(ps.unseal(gone["personal"]["nationalId"]), AADHAAR)
        self.assertTrue(gone["personal"]["nationalId"].startswith("enc:"))
        self.assertEqual((gone["bank"][0]["id"], ps.unseal(gone["bank"][0]["number"])), ("kept", ACCOUNT2))
        self.assertEqual((gone["bank"][1]["number"], len(gone["bank"][1]["id"])), ("", 32))
        # Nobody edited these records.
        for who in (ada, gone):
            self.assertEqual(who["updated_at"], "2026-11-01T00:00:00+00:00")
        self.assertEqual(self.read("done"), done_before)             # already sealed: left exactly as it was
        self.assertEqual(self.read("none")["bank"], [])
        # The copy a contractor invoice froze.
        db = self.db()
        snaps = {i.id: i.snapshot for i in db.query(models.ContractorInvoice).all()}
        mark = db.get(models.NexusSetting, ps.MARK)
        audits = db.query(models.AuditLog).all()
        changes = " ".join(c.changes for c in db.query(models.AuditChange).all())
        after = ps.preview(db)
        db.close()
        self.assertEqual(ps.unseal(snaps["inv-1"]["bank"]["number"]), ACCOUNT)
        self.assertTrue(snaps["inv-1"]["bank"]["number"].startswith("enc:"))
        self.assertEqual((snaps["inv-1"]["bank"]["ifsc"], snaps["inv-1"]["billedBy"]), ("HDFC0000001", {"name": "Ada T"}))
        self.assertEqual(snaps["inv-2"]["bank"]["number"], "")
        self.assertIsNotNone(mark)
        # One audit row, counts only.
        self.assertEqual(len(audits), 1)
        self.assertEqual((audits[0].action, audits[0].user_email, audits[0].module),
                         ("Sealed National IDs and bank account numbers", "system", "people"))
        self.assertEqual(json.loads(audits[0].details),
                         {"people": 2, "nationalIds": 2, "accounts": 2, "ids": 2, "invoices": 1})
        # The change log took neither the numbers nor their sealed forms.
        self.assertTrue(changes)
        for never in (SSN, AADHAAR, ACCOUNT, ACCOUNT2, "enc:"):
            self.assertNotIn(never, changes)
        self.assertEqual((after["done"], after["nationalIdsPlain"], after["accountsPlain"], after["accountsWithNoId"],
                          after["invoicesPlain"]), (True, 0, 0, 0, 0))

    def test_a_second_run_does_nothing(self):
        self.seed()
        self.run_it()
        first = {eid: self.read(eid) for eid in ("ada", "gone", "done")}
        out = self.run_it()
        self.assertEqual((out["ran"], out["why"], out["people"]), (False, "already done", 0))
        self.assertEqual({eid: self.read(eid) for eid in ("ada", "gone", "done")}, first)
        db = self.db()
        self.assertEqual(db.query(models.AuditLog).count(), 1)
        db.close()

    def test_a_pass_that_died_halfway_finishes_on_the_next_run(self):
        self.seed()
        real = ps._sealed_bank

        def dies_on_gone(bank):
            if any(isinstance(a, dict) and a.get("id") == "kept" for a in bank or []):
                raise RuntimeError("the database went away")
            return real(bank)
        with mock.patch.object(ps, "_sealed_bank", side_effect=dies_on_gone):
            out = self.run_it()
        self.assertEqual((out["ran"], out["failed"], out["people"]), (True, 1, 1))
        self.assertEqual(out["why"], "some records could not be sealed")
        db = self.db()
        self.assertIsNone(db.get(models.NexusSetting, ps.MARK))      # no mark: it runs again
        self.assertEqual(db.query(models.AuditLog).count(), 0)
        db.close()
        sealed_first = self.read("ada")
        self.assertEqual(self.read("gone")["personal"]["nationalId"], AADHAAR)   # all of that person waits
        out = self.run_it()
        self.assertEqual((out["ran"], out["failed"], out["people"], out["nationalIds"], out["accounts"]),
                         (True, 0, 1, 1, 1))
        self.assertEqual(self.read("ada"), sealed_first)             # what was sealed is not sealed again
        self.assertEqual(ps.unseal(self.read("gone")["bank"][0]["number"]), ACCOUNT2)
        db = self.db()
        self.assertIsNotNone(db.get(models.NexusSetting, ps.MARK))
        self.assertEqual(db.query(models.AuditLog).count(), 1)
        db.close()

    def test_with_no_key_nothing_is_marked_done(self):
        self.seed()
        with mock.patch.object(secret_box, "encrypt", side_effect=RuntimeError("no key")):
            with self.assertLogs("person_secrets", level="WARNING"):
                out = self.run_it()
        self.assertEqual((out["people"], out["nationalIds"], out["accounts"], out["invoices"]), (0, 0, 0, 0))
        self.assertGreater(out["failed"], 0)
        self.assertEqual(self.read("ada")["personal"]["nationalId"], SSN)
        db = self.db()
        self.assertIsNone(db.get(models.NexusSetting, ps.MARK))
        db.close()

    def test_a_laptop_with_no_key_never_seals_a_shared_database(self):
        shared = mock.Mock()
        shared.get_bind.return_value.dialect.name = "postgresql"
        with mock.patch.object(secret_box, "KEY_CONFIGURED", False):
            self.assertEqual(ps._may_seal_here(shared), "no vault key on a shared database")
            db = self.db()
            self.assertEqual(ps._may_seal_here(db), "")              # its own SQLite
            db.close()
        with mock.patch.object(secret_box, "KEY_CONFIGURED", True):
            self.assertEqual(ps._may_seal_here(shared), "")
        self.seed()
        with mock.patch.object(ps, "_may_seal_here", return_value="no vault key on a shared database"):
            out = self.run_it()
        self.assertEqual((out["ran"], out["why"]), (False, "no vault key on a shared database"))
        self.assertEqual(self.read("ada")["personal"]["nationalId"], SSN)
        db = self.db()
        self.assertIsNone(db.get(models.NexusSetting, ps.MARK))
        db.close()

    def test_more_people_than_one_batch(self):
        for i in range(ps._BATCH * 2 + 3):
            self.person(f"p{i:03d}", personal={"nationalId": f"900-00-{i:04d}"})
        out = self.run_it()
        self.assertEqual((out["people"], out["nationalIds"], out["failed"]), (ps._BATCH * 2 + 3, ps._BATCH * 2 + 3, 0))
        self.assertEqual(ps.unseal(self.read("p101")["personal"]["nationalId"]), "900-00-0101")


if __name__ == "__main__":
    unittest.main()
