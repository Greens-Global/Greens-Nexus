"""
Every stored phone number written the one way, once (Neil, 12/29/2026) -
phone_tidy.py.

  * each shape production holds ends in the standard form, a number with no
    code taken as a US one unless its record says India (the person's own
    country, else their company's);
  * removed and offboarded people are included;
  * a number it does not understand, or whose country is in doubt, is left
    exactly as typed;
  * nobody is un-verified, a verified mobile keeps the code its texts use,
    and nobody's `updated_at` moves;
  * JSON columns (other numbers, the emergency contact, a loan's officer) are
    really saved, their other keys kept;
  * the mark is written last: a second run does nothing, and a pass that died
    halfway finishes on the next run;
  * one AuditLog row for the whole pass, with counts and no number in it;
  * what is mirrored from outside, a Google listing, Passwords, a signing
    party and a personal financial statement are never touched;
  * `preview` counts and writes nothing, and prints no real number.

Throwaway sqlite file, no network. Run: python -m pytest test_phone_tidy.py -q
"""
import asyncio
import json
import os
import tempfile
import unittest
from unittest import mock

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.pop("NEXUS_SMS_DEFAULT_COUNTRY", None)   # texts take +1 for a number with no code

import database        # noqa: E402
import leader          # noqa: E402
import models          # noqa: E402
import phone_tidy      # noqa: E402

WIPED = ("NexusEmployee", "HrCandidate", "HrEntity", "IrInvestor", "Lease", "OpsCompetitor",
         "AccountingLoanSetting", "MarketingGbpLocation", "OpsTenant", "OpsLeaseExtra", "VaultExternalShare",
         "HrSignParty", "PfsProfile", "AuditLog", "AuditChange", "NexusSetting")
STAMP = "2026-11-02T10:00:00+00:00"


def _person(pid, **kw):
    kw.setdefault("updated_at", STAMP)
    return models.NexusEmployee(id=pid, first_name=pid, **kw)


class PhoneTidyTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        models.Base.metadata.create_all(bind=database.engine)

    @classmethod
    def tearDownClass(cls):
        database.engine.dispose()
        try:
            os.remove(_tmp_db.name)
        except OSError:
            pass

    def setUp(self):
        self.db = database.SessionLocal()
        for name in WIPED:
            self.db.execute(getattr(models, name).__table__.delete())
        self.db.add_all([models.HrEntity(id="us", name="Greens", country="US"),
                         models.HrEntity(id="in", name="Greens India", country="IN")])
        self.db.commit()

    def tearDown(self):
        self.db.rollback()
        self.db.close()

    def _add(self, *rows):
        self.db.add_all(rows)
        self.db.commit()

    def _get(self, pid):
        """The person as a new session reads them, removed or not."""
        db = database.SessionLocal()
        try:
            return (db.query(models.NexusEmployee).filter(models.NexusEmployee.id == pid)
                    .execution_options(include_deleted=True).one())
        finally:
            db.close()

    def _phone(self, pid):
        return self._get(pid).phone

    # ── people ────────────────────────────────────────────────────────────

    def test_each_shape_ends_in_the_standard_form(self):
        shapes = {"bare": "9494003330", "dashes": "949-400-3330", "brackets": "(949) 400-3330",
                  "with1": "19494003330", "plus": "+17605550142", "plus_spaced": "+1 949 400 3330",
                  "plus91": "+919876543210", "plus91_spaced": "+91 9876543210", "uk": "+44 20 7946 0000",
                  "done": "+1 (949) 400-3330", "done91": "+91 98765 43210"}
        self._add(*[_person(k, phone=v, company="us") for k, v in shapes.items()])
        res = phone_tidy.apply_once(self.db)
        want = {"bare": "+1 (949) 400-3330", "dashes": "+1 (949) 400-3330", "brackets": "+1 (949) 400-3330",
                "with1": "+1 (949) 400-3330", "plus": "+1 (760) 555-0142", "plus_spaced": "+1 (949) 400-3330",
                "plus91": "+91 98765 43210", "plus91_spaced": "+91 98765 43210", "uk": "+44 2079460000",
                "done": "+1 (949) 400-3330", "done91": "+91 98765 43210"}
        self.assertEqual({k: self._phone(k) for k in shapes}, want)
        self.assertEqual((res["changed"], res["left"]), (9, 0))
        self.assertEqual(res["summary"], "Standardized 9 phone numbers; 0 left as typed")

    def test_the_record_says_india_by_the_person_or_their_company(self):
        self.db.add(models.HrEntity(id="named", name="Greens India Pvt", country="India"))
        self._add(_person("own", phone="9876543210", country="IN", company="us"),       # their own country wins
                  _person("lower", phone="9876543210", country="in"),
                  _person("company", phone="9876543210", company="in"),                # else their company's
                  _person("named", phone="9876543210", company="named"),               # a company's country typed as a name
                  _person("twelve", phone="919876543210", company="in"),               # written with its 91
                  _person("us_own", phone="9494003330", country="US", company="in"),   # in the US, at the India company
                  _person("nothing", phone="7605550142"),                              # no country anywhere: a US number
                  _person("twelve_us", phone="919876543210", company="us"))            # not understood there: left
        phone_tidy.apply_once(self.db)
        self.assertEqual({k: self._phone(k) for k in ("own", "lower", "company", "named", "twelve")},
                         dict.fromkeys(("own", "lower", "company", "named", "twelve"), "+91 98765 43210"))
        self.assertEqual(self._phone("us_own"), "+1 (949) 400-3330")
        self.assertEqual(self._phone("nothing"), "+1 (760) 555-0142")
        self.assertEqual(self._phone("twelve_us"), "919876543210")

    def test_every_number_a_person_holds(self):
        self._add(_person("p", phone="9494003330", office_phone="760.555.0142", signature_phone="+17605550199",
                          other_phones=[{"kind": "Home", "number": "9495550111", "hrOnly": True},
                                        {"kind": "Direct Line", "number": "949-555-0122 x9", "hrOnly": False},
                                        {"kind": "WhatsApp", "number": "+91 98765 43210", "hrOnly": False}],
                          personal={"dob": "1990-01-02", "emergency": {"name": "Sam Lee", "relationship": "Spouse",
                                                                       "phone": "(949) 555-0133", "email": "sam@example.com"}}))
        phone_tidy.apply_once(self.db)
        p = self._get("p")
        self.assertEqual((p.phone, p.office_phone, p.signature_phone),
                         ("+1 (949) 400-3330", "+1 (760) 555-0142", "+1 (760) 555-0199"))
        # A JSON column is really saved, and everything else in it is kept.
        self.assertEqual(p.other_phones, [{"kind": "Home", "number": "+1 (949) 555-0111", "hrOnly": True},
                                          {"kind": "Direct Line", "number": "949-555-0122 x9", "hrOnly": False},
                                          {"kind": "WhatsApp", "number": "+91 98765 43210", "hrOnly": False}])
        self.assertEqual(p.personal, {"dob": "1990-01-02", "emergency": {"name": "Sam Lee", "relationship": "Spouse",
                                                                         "phone": "+1 (949) 555-0133", "email": "sam@example.com"}})

    def test_removed_and_offboarded_people_are_included(self):
        self._add(_person("gone", phone="9494003330", deleted_at="2026-12-01T00:00:00+00:00", deleted_by="hr@x.test"),
                  _person("left", phone="9494003331", status="offboarded"),
                  _person("guest", phone="+17605550142", identity_type="external"))
        self.assertIsNone(self.db.query(models.NexusEmployee).filter(models.NexusEmployee.id == "gone").first())
        phone_tidy.apply_once(self.db)
        self.assertEqual((self._phone("gone"), self._phone("left"), self._phone("guest")),
                         ("+1 (949) 400-3330", "+1 (949) 400-3331", "+1 (760) 555-0142"))
        self.assertEqual(self._get("gone").deleted_at, "2026-12-01T00:00:00+00:00")     # still removed

    def test_nobody_is_unverified_and_nobody_was_edited(self):
        state = {"base": {"phone": "9494003330"}, "at": STAMP, "error": ""}
        self._add(_person("v", phone="+19494003330", phone_verified_at="2026-10-01T09:00:00+00:00", identity_type="external"),
                  _person("m", phone="9494003330", m365_id="abc", m365_sync=state))
        phone_tidy.apply_once(self.db)
        v, m = self._get("v"), self._get("m")
        self.assertEqual((v.phone, v.phone_verified_at), ("+1 (949) 400-3330", "2026-10-01T09:00:00+00:00"))
        self.assertEqual((v.updated_at, m.updated_at), (STAMP, STAMP))
        self.assertEqual(m.m365_sync, state)      # what Microsoft 365 last had is the sync's to move, not this pass's

    def test_a_verified_mobile_keeps_the_code_its_texts_use(self):
        import sentdm
        # Ten bare digits on an India record, verified by a text: that text
        # went to +1, so the number is a US one whatever the record says.
        self._add(_person("v", phone="9494003330", country="IN", phone_verified_at=STAMP, office_phone="9876543210"),
                  _person("u", phone="9876543210", country="IN"))
        before = sentdm.normalize_phone("9494003330")
        pre = phone_tidy.preview(self.db)
        phone_tidy.apply_once(self.db)
        v = self._get("v")
        self.assertEqual(v.phone, "+1 (949) 400-3330")
        self.assertEqual(sentdm.normalize_phone(v.phone), before)
        self.assertEqual(v.phone_verified_at, STAMP)
        self.assertEqual(v.office_phone, "+91 98765 43210")     # their other numbers follow the record
        # An unverified one follows the record: its texts move to India, and the preview says so.
        self.assertEqual(self._phone("u"), "+91 98765 43210")
        self.assertEqual((pre["verified_mobiles_kept_on_their_code"], pre["mobiles_whose_texts_move"]), (1, 1))
        self.assertTrue(pre["in_one_line"].endswith("1 mobile whose texts move"), pre["in_one_line"])

    def test_what_it_does_not_understand_is_left_exactly_as_typed(self):
        odd = {"ext": "949-400-3330 x204", "words": "call the front desk", "short": "400-3330",
               "two": "949-400-3330 / 949-400-3331", "wrong": "+1 949 400 333", "code": "+999 1234567"}
        self._add(*[_person(k, phone=v) for k, v in odd.items()])
        res = phone_tidy.apply_once(self.db)
        self.assertEqual({k: self._phone(k) for k in odd}, odd)
        self.assertEqual((res["changed"], res["left"]), (0, 6))

    def test_a_number_whose_country_is_in_doubt_is_left_for_a_person(self):
        self._add(_person("us_way", phone="951-633-4334", company="in"),            # an India record, written the US way
                  _person("indian", phone="+91 98765 43210", company="in"),
                  _person("same", phone="9876543210", company="us"),                # a US record, somebody's Indian number
                  _person("zone", phone="9000012345", company="us", time_zone="Asia/Kolkata"),      # their zone says India
                  _person("zone_us", phone="7605550142", company="in", time_zone="America/Chicago"),  # and the other way
                  _person("fine", phone="9494003330", company="us", time_zone="America/Los_Angeles"),
                  _person("fine_in", phone="9811122233", company="in", time_zone="Asia/Kolkata"),
                  _person("coded", phone="+17605550199", company="in", time_zone="Asia/Kolkata"))    # its own code: no doubt
        res = phone_tidy.apply_once(self.db)
        self.assertEqual((self._phone("us_way"), self._phone("same"), self._phone("zone"), self._phone("zone_us")),
                         ("951-633-4334", "9876543210", "9000012345", "7605550142"))
        self.assertEqual((self._phone("fine"), self._phone("fine_in"), self._phone("coded")),
                         ("+1 (949) 400-3330", "+91 98111 22233", "+1 (760) 555-0199"))
        self.assertEqual((res["changed"], res["left"]), (3, 4))
        self.assertEqual(phone_tidy.preview(self.db)["fields"]["nexus_employees.phone"]["country_in_doubt"], 4)

    # ── the other stores ──────────────────────────────────────────────────

    def test_candidates_companies_investors_leases_competitors_and_loan_officers(self):
        self._add(models.HrCandidate(id="c1", first_name="Ada", phone="9494003330", company="us"),
                  models.HrCandidate(id="c2", first_name="Ravi", phone="9876543210", company="in"),
                  models.HrEntity(id="e1", name="Oversite", country="US", main_phone="+1 7003313331"),
                  models.HrEntity(id="e2", name="MCD India", country="IN", main_phone="9876500000", main_phone_type="telephone"),
                  models.IrInvestor(id="i1", display_name="A Trust", phone="949.400.3330", address="1 Main St, Irvine, CA 92602"),
                  models.IrInvestor(id="i2", display_name="B Family", phone="9876543211", address="4 MG Road, Mumbai 400001, India"),
                  models.IrInvestor(id="i3", display_name="C LLC", phone="9494003332", address="100 India St, San Diego, CA 92101"),
                  models.Lease(id="l1", property_name="910 SECR - Ste 100", phone="(949) 400-3333"),
                  models.OpsCompetitor(id="k1", facility_id="f1", name="Store It", phone="760-555-0142"),
                  models.AccountingLoanSetting(loan_id="n1", loan_officer={"name": "Pat Kim", "phone": "9494003334", "email": "pat@bank.test"}),
                  models.AccountingLoanSetting(loan_id="n2", loan_officer=None))
        res = phone_tidy.apply_once(self.db)
        db = database.SessionLocal()
        try:
            got = {
                "c1": db.get(models.HrCandidate, "c1").phone, "c2": db.get(models.HrCandidate, "c2").phone,
                "e1": db.get(models.HrEntity, "e1").main_phone, "e2": db.get(models.HrEntity, "e2").main_phone,
                "i1": db.get(models.IrInvestor, "i1").phone, "i2": db.get(models.IrInvestor, "i2").phone,
                "i3": db.get(models.IrInvestor, "i3").phone, "l1": db.get(models.Lease, "l1").phone,
                "k1": db.get(models.OpsCompetitor, "k1").phone,
            }
            officer = db.get(models.AccountingLoanSetting, "n1").loan_officer
            self.assertIsNone(db.get(models.AccountingLoanSetting, "n2").loan_officer)
        finally:
            db.close()
        self.assertEqual(got, {"c1": "+1 (949) 400-3330", "c2": "+91 98765 43210",
                               "e1": "+1 (700) 331-3331", "e2": "+91 98765 00000",
                               "i1": "+1 (949) 400-3330", "i2": "+91 98765 43211",     # an address that ends in India
                               "i3": "+1 (949) 400-3332",                              # India St is a street
                               "l1": "+1 (949) 400-3333", "k1": "+1 (760) 555-0142"})
        self.assertEqual(officer, {"name": "Pat Kim", "phone": "+1 (949) 400-3334", "email": "pat@bank.test"})
        self.assertEqual(res["changed"], 10)

    def test_what_it_never_touches(self):
        self._add(models.MarketingGbpLocation(id="g1", phone="9494003330"),                        # must match Google
                  models.OpsTenant(id="t1", facility_id="f1", phone="9494003330", phone_digits="9494003330"),   # Cubby's
                  models.OpsLeaseExtra(id="x1", facility_id="f1", alt_contacts=[{"name": "A", "phone": "9494003330", "email": ""}]),
                  models.VaultExternalShare(id="s1", phone="9494003330"),                          # Passwords
                  models.HrSignParty(id="h1", request_id="r1", phone="9494003330"),                # a signing record
                  models.PfsProfile(id="f1", name="A Person", details={"phone": "9494003330"}))
        self.assertIsNone(phone_tidy.preview(self.db)["fields"].get("ops_tenants.phone"))
        res = phone_tidy.apply_once(self.db)
        self.assertEqual(res["changed"], 0)
        db = database.SessionLocal()
        try:
            self.assertEqual(db.get(models.MarketingGbpLocation, "g1").phone, "9494003330")
            self.assertEqual(db.get(models.OpsTenant, "t1").phone, "9494003330")
            self.assertEqual(db.get(models.OpsLeaseExtra, "x1").alt_contacts[0]["phone"], "9494003330")
            self.assertEqual(db.get(models.VaultExternalShare, "s1").phone, "9494003330")
            self.assertEqual(db.get(models.HrSignParty, "h1").phone, "9494003330")
            self.assertEqual(db.get(models.PfsProfile, "f1").details, {"phone": "9494003330"})
        finally:
            db.close()

    # ── once ──────────────────────────────────────────────────────────────

    def test_the_mark_is_written_and_a_second_run_does_nothing(self):
        self._add(_person("a", phone="9494003330"))
        self.assertIsNone(self.db.get(models.NexusSetting, phone_tidy.MARK))
        self.assertIsNotNone(phone_tidy.apply_once(self.db))
        mark = self.db.get(models.NexusSetting, phone_tidy.MARK)
        self.assertEqual(mark.updated_by, "startup")
        # A number typed the old way after the pass is a save's to standardize, not this pass's.
        self._add(_person("b", phone="9494003331"))
        self.assertIsNone(phone_tidy.apply_once(self.db))
        self.assertEqual(self._phone("b"), "9494003331")

    def test_running_it_again_changes_nothing_already_standard(self):
        self._add(_person("a", phone="9494003330", other_phones=[{"kind": "Home", "number": "9495550111", "hrOnly": False}]),
                  _person("x", phone="949-400-3330 x204"))
        first = phone_tidy.apply_once(self.db)
        self.db.delete(self.db.get(models.NexusSetting, phone_tidy.MARK))
        self.db.commit()
        logs = self.db.query(models.AuditLog).count()
        changes = self.db.query(models.AuditChange).filter(models.AuditChange.table_name == "nexus_employees").count()
        again = phone_tidy.apply_once(self.db)
        self.assertEqual((first["changed"], first["left"]), (2, 1))
        self.assertEqual((again["changed"], again["left"]), (0, 1))
        self.assertEqual(self.db.query(models.AuditLog).count(), logs)        # nothing moved: no second row
        self.assertEqual(self.db.query(models.AuditChange).filter(models.AuditChange.table_name == "nexus_employees").count(), changes)
        self.assertEqual(self._phone("a"), "+1 (949) 400-3330")

    def test_a_pass_that_dies_halfway_finishes_on_the_next_run(self):
        self._add(*[_person(f"p{i}", phone=f"949400{i:04d}") for i in range(7)])
        commits = []
        real = self.db.commit

        def dies_on_the_third():
            commits.append(1)
            if len(commits) == 3:
                raise RuntimeError("the database went away")
            real()
        with mock.patch.object(phone_tidy, "BATCH", 2), mock.patch.object(self.db, "commit", dies_on_the_third):
            with self.assertRaises(RuntimeError):
                phone_tidy.apply_once(self.db)
        self.db.rollback()
        done = [self._phone(f"p{i}").startswith("+1 (949) 400-") for i in range(7)]
        self.assertEqual(sum(done), 4)                                         # two batches landed
        self.assertIsNone(self.db.get(models.NexusSetting, phone_tidy.MARK))   # the mark is written last
        self.assertEqual(self.db.query(models.AuditLog).count(), 0)
        res = phone_tidy.apply_once(self.db)
        self.assertEqual(res["changed"], 3)
        self.assertTrue(all(self._phone(f"p{i}") == f"+1 (949) 400-{i:04d}" for i in range(7)))
        self.assertIsNotNone(self.db.get(models.NexusSetting, phone_tidy.MARK))

    def test_one_audit_row_for_the_whole_pass(self):
        self._add(_person("a", phone="9494003330", office_phone="7605550142"), _person("b", phone="9494003331"),
                  _person("x", phone="949-400-3330 x204"), models.HrCandidate(id="c", first_name="Ada", phone="9494003332"))
        phone_tidy.apply_once(self.db)
        rows = self.db.query(models.AuditLog).all()
        self.assertEqual(len(rows), 1)
        row = rows[0]
        self.assertEqual(row.action, "Standardized 4 phone numbers; 1 left as typed")
        self.assertEqual((row.user_email, row.user_role, row.module, row.kind), ("phone-tidy", "system", "people", "update"))
        details = json.loads(row.details)
        self.assertEqual((details["changed"], details["left"]), (4, 1))
        self.assertEqual(details["fields"]["nexus_employees.phone"], {"changed": 2, "left": 1})
        self.assertEqual(details["fields"]["hr_candidates.phone"], {"changed": 1, "left": 0})
        self.assertNotIn("949", row.details)                                   # counts, never a number

    def test_no_audit_row_when_there_was_nothing_to_tidy(self):
        self._add(_person("a", phone="+1 (949) 400-3330"))
        res = phone_tidy.apply_once(self.db)
        self.assertEqual(res["summary"], "Standardized 0 phone numbers; 0 left as typed")
        self.assertEqual(self.db.query(models.AuditLog).count(), 0)
        self.assertIsNotNone(self.db.get(models.NexusSetting, phone_tidy.MARK))

    def test_one_number_is_said_as_one(self):
        self._add(_person("a", phone="9494003330"))
        self.assertEqual(phone_tidy.apply_once(self.db)["summary"], "Standardized 1 phone number; 0 left as typed")

    # ── the preview ───────────────────────────────────────────────────────

    def test_the_preview_counts_and_writes_nothing(self):
        self._add(_person("a", phone="9494003330", office_phone="+1 (760) 555-0142",
                          other_phones=[{"kind": "Home", "number": "9495550111", "hrOnly": True}],
                          personal={"emergency": {"name": "Sam", "phone": "949-555-0133 ext. 7"}}),
                  _person("b", phone="949-400-3330 x204"), _person("c", phone="Ask Priya 400-3330"),
                  _person("d", phone="951-633-4334", company="in"),
                  models.HrCandidate(id="k", first_name="Ada", phone="+17605550142"))
        audited = self.db.query(models.AuditLog).count() + self.db.query(models.AuditChange).count()
        out = phone_tidy.preview(self.db)
        self.assertEqual((out["already_run"], out["would_change"], out["already_standard"], out["left_as_typed"]),
                         (False, 3, 1, 4))
        self.assertEqual((out["total"], out["country_in_doubt"], out["mobiles_whose_texts_move"]), (8, 1, 0))
        self.assertEqual(out["in_one_line"], "8 phone numbers: 3 would change, 1 already standard, 4 left as typed "
                                             "(of which 1 with the country in doubt); 0 mobiles whose texts move")
        self.assertEqual(out["fields"]["nexus_employees.phone"],
                         {"would_change": 1, "already_standard": 0, "left_as_typed": 3, "country_in_doubt": 1,
                          "examples_left_as_typed": ["999-999-9999 a999", "aaa aaaaa 999-9999", "999-999-9999"]})
        self.assertEqual(out["fields"]["nexus_employees.office_phone"]["already_standard"], 1)
        self.assertEqual(out["fields"]["nexus_employees.other_phones"]["would_change"], 1)
        self.assertEqual(out["fields"]["nexus_employees.personal.emergency.phone"]["examples_left_as_typed"], ["999-999-9999 aaa. 9"])
        self.assertEqual(out["fields"]["hr_candidates.phone"]["would_change"], 1)
        # No real number or name in it, and nothing written.
        text = json.dumps(out)
        for real in ("949", "3330", "633", "Priya", "Sam"):
            self.assertNotIn(real, text)
        self.assertEqual(self._phone("a"), "9494003330")
        self.assertEqual(self._get("a").other_phones[0]["number"], "9495550111")
        self.assertIsNone(self.db.get(models.NexusSetting, phone_tidy.MARK))
        self.assertEqual(self.db.query(models.AuditLog).count() + self.db.query(models.AuditChange).count(), audited)
        # What the preview says is what the pass does.
        res = phone_tidy.apply_once(self.db)
        self.assertEqual((res["changed"], res["left"]), (out["would_change"], out["left_as_typed"]))
        self.assertTrue(phone_tidy.preview(self.db)["already_run"])

    def test_no_more_than_five_example_shapes_a_field(self):
        self._add(*[_person(f"p{i}", phone="9" * (i + 1) + " x1") for i in range(8)])
        self.assertEqual(len(phone_tidy.preview(self.db)["fields"]["nexus_employees.phone"]["examples_left_as_typed"]), 5)

    # ── how the server starts it ──────────────────────────────────────────

    def test_the_server_runs_it_in_a_thread_with_its_own_session(self):
        self._add(_person("a", phone="9494003330"))
        asyncio.run(phone_tidy.tidy_once())
        self.assertEqual(self._phone("a"), "+1 (949) 400-3330")
        self.assertEqual(self._get("a").updated_at, STAMP)
        self.db.rollback()
        self.assertIsNotNone(self.db.get(models.NexusSetting, phone_tidy.MARK))
        # The field-level audit keeps each number's before and after, under the job's name.
        change = (self.db.query(models.AuditChange).filter(models.AuditChange.table_name == "nexus_employees",
                                                           models.AuditChange.op == "update").one())
        self.assertEqual(change.record_id, "a")
        self.assertEqual(json.loads(change.changes)["phone"] if isinstance(change.changes, str) else change.changes["phone"],
                         {"b": "9494003330", "a": "+1 (949) 400-3330"})
        self.assertEqual((change.actor, change.source), ("system", "phone_tidy"))
        # ... and they hang under the pass's one AuditLog row.
        log = self.db.query(models.AuditLog).one()
        self.assertEqual(log.request_id, change.request_id)
        self.assertIsNone(phone_tidy.run())                                    # and once only

    def test_a_laptop_pointed_at_a_shared_database_tidies_nothing(self):
        self._add(_person("a", phone="9494003330"))
        with mock.patch.object(database, "DATABASE_URL", "postgresql://shared/dev"), \
                mock.patch.object(leader, "is_deployed_worker", return_value=False):
            self.assertIsNone(phone_tidy.run())
        self.assertEqual(self._phone("a"), "9494003330")
        self.db.rollback()
        self.assertIsNone(self.db.get(models.NexusSetting, phone_tidy.MARK))

    def test_a_pass_that_fails_at_startup_is_said_and_never_raises(self):
        with mock.patch.object(phone_tidy, "run", side_effect=RuntimeError("no database")):
            asyncio.run(phone_tidy.tidy_once())                                # one log line, nothing thrown


if __name__ == "__main__":
    unittest.main()
