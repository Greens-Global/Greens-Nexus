"""
A phone is compared as a number in the Microsoft 365 contact sync (Neil,
12/29/2026) - m365_profile_sync.py with phone_format.py and phone_tidy.py.

  * after the one-time tidy, the next pass hands Microsoft the standard form
    in ONE PATCH and every pass after that sends and writes nothing;
  * an account that holds an Entra admin role refuses the phone: it is not
    asked again every 15 minutes and no "an admin's phones" note is raised
    for a dress-only difference - a really different number still raises it;
  * Microsoft keeping its own dress of the same number is not a move: nothing
    is pulled, no audit row, nobody's `updated_at`;
  * a truly different number in Microsoft comes in, stored in the standard
    form, and Microsoft is then handed that form once;
  * a number Microsoft really changed since the tidy is not pushed over;
  * a number with no code is read by the person's country, else their
    company's; a dress Nexus still holds as typed is not pushed;
  * where Microsoft is not written (dev), a tidy sends and writes nothing.

Graph is a recorder here - nothing leaves the machine. Throwaway sqlite file.
    python -m pytest test_phone_m365.py -q
"""
import copy
import os
import tempfile
import unittest
from types import SimpleNamespace
from unittest import mock

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

import database  # noqa: E402
import job_switch  # noqa: E402
import m365_profile_sync as sync  # noqa: E402
import models  # noqa: E402
import phone_tidy  # noqa: E402
from routers import hr  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)

STAMP = "2026-11-02T10:00:00+00:00"
STD = "+1 (949) 400-3330"


def tearDownModule():
    database.engine.dispose()
    try:
        os.remove(_tmp_db.name)
    except (FileNotFoundError, PermissionError):
        pass


def _graph(gid, **kw):
    g = {"id": gid, "mail": None, "userPrincipalName": None, "displayName": "Someone Here", "givenName": "Someone",
         "surname": "Here", "mobilePhone": None, "businessPhones": [], "officeLocation": None, "streetAddress": None,
         "city": None, "state": None, "postalCode": None, "country": None, "jobTitle": None, "department": None}
    g.update(kw)
    return g


class _Answer:
    def __init__(self, ok=True):
        self.is_success = ok
        self.status_code = 204 if ok else 403
        self.text = "" if ok else '{"error":{"code":"Authorization_RequestDenied"}}'


class Base(unittest.TestCase):
    """One linked person, `e1` on account G-1, and a Microsoft that records
    every PATCH. `admins` refuse a phone as Graph does; `redress` is a dress
    Microsoft keeps whatever it is sent."""

    def setUp(self):
        db = self.db = database.SessionLocal()
        for m in (models.AuditLog, models.AuditChange, models.HrEntity, models.NexusSetting):
            db.query(m).delete(synchronize_session=False)
        db.query(models.NexusEmployee).execution_options(include_deleted=True).delete(synchronize_session=False)
        db.add_all([models.HrEntity(id="us", name="Greens", country="US"),
                    models.HrEntity(id="in", name="Greens India", country="IN")])
        db.commit()
        self.remote, self.patches, self.admins, self.redress, self.writes = {}, [], set(), None, True

        def patch(url, headers=None, json=None, timeout=None):
            gid = url.rsplit("/", 1)[1].lower()
            self.patches.append((gid, dict(json)))
            if gid in self.admins and set(json) & set(sync.ADMIN_LOCKED):
                return _Answer(False)
            g = self.remote[gid]
            for attr, value in json.items():
                if self.redress and attr == "mobilePhone" and value:
                    value = self.redress
                g[attr] = value
            return _Answer()

        for obj, name, fn in ((hr, "_graph_token", lambda: "tok"),
                              (hr, "_entra_writes_enabled", lambda: self.writes),
                              (sync, "_fetch_all", lambda token: copy.deepcopy(self.remote)),
                              (sync, "photo_accounts", lambda db, people, remote: []),
                              (sync, "sync_photos", lambda *a, **k: 0),
                              (sync.httpx, "patch", patch),
                              (job_switch, "off", lambda key: False)):
            p = mock.patch.object(obj, name, fn)
            p.start()
            self.addCleanup(p.stop)

    def tearDown(self):
        self.db.rollback()
        self.db.close()

    def person(self, phone, remote_phone, eid="e1", gid="G-1", **kw):
        """A linked person whose number Microsoft holds as `remote_phone`,
        already in step (one pass run)."""
        kw.setdefault("company", "us")
        self.db.add(models.NexusEmployee(id=eid, first_name="Ada", last_name="T", work_email=f"{eid}@greensstorage.com",
                                         status="active", identity_type="internal", m365_id=gid, phone=phone,
                                         updated_at=STAMP, deleted_at="", **kw))
        self.db.commit()
        self.remote[gid.lower()] = _graph(gid, mobilePhone=remote_phone)
        sync.sync_all()
        self.patches.clear()

    def tidy(self):
        self.db.rollback()
        res = phone_tidy.apply_once(self.db)
        self.db.delete(self.db.get(models.NexusSetting, phone_tidy.MARK))   # so a test may tidy again
        self.db.commit()
        return res

    def emp(self, eid="e1"):
        self.db.rollback()
        self.db.expire_all()
        return self.db.get(models.NexusEmployee, eid)

    def pulls(self):
        return self.db.query(models.AuditLog).filter(models.AuditLog.action == "Updated from Microsoft 365").count()


class AfterTheTidy(Base):
    def test_one_patch_then_steady(self):
        self.person("9494003330", "9494003330")
        self.assertEqual(self.emp().m365_sync["base"]["phone"], "9494003330")
        self.assertEqual(self.tidy()["changed"], 1)
        out = sync.sync_all()
        self.assertEqual(self.patches, [("g-1", {"mobilePhone": STD})])            # ONE patch, the phone alone
        self.assertEqual((out["pushed"], out["pulled"], out["failed"]), (1, 0, 0))
        state = self.emp().m365_sync
        self.assertEqual((state["base"]["phone"], state["error"]), (STD, ""))
        for _ in range(3):                                                         # every pass after: nothing
            out = sync.sync_all()
            self.assertEqual((out["pushed"], out["pulled"], out["failed"]), (0, 0, 0))
        e = self.emp()
        self.assertEqual(len(self.patches), 1)
        self.assertEqual((e.phone, e.updated_at, e.m365_sync), (STD, STAMP, state))  # not written again, never "edited"
        self.assertEqual(self.pulls(), 0)

    def test_an_admin_account_is_asked_once_and_raises_no_note(self):
        self.person("9494003330", "9494003330")
        self.admins.add("g-1")
        self.tidy()
        out = sync.sync_all()
        self.assertEqual(self.patches, [("g-1", {"mobilePhone": STD})])            # asked once, refused
        self.assertEqual(out["failed"], 0)
        state = self.emp().m365_sync
        self.assertEqual(state["error"], "")                                       # no "an admin's phones" note
        self.assertEqual(state["base"]["phone"], STD)                              # so it is not asked again
        for _ in range(3):
            sync.sync_all()
        e = self.emp()
        self.assertEqual(len(self.patches), 1)                                     # no retry every 15 minutes
        self.assertEqual((e.phone, e.updated_at, e.m365_sync), (STD, STAMP, state))
        self.assertEqual(self.remote["g-1"]["mobilePhone"], "9494003330")          # Microsoft keeps its own dress
        self.assertEqual(self.pulls(), 0)

    def test_an_admins_really_new_number_still_waits_with_the_reason(self):
        self.person(STD, STD)
        self.admins.add("g-1")
        e = self.emp()
        e.phone = "+1 (760) 555-0142"
        self.db.commit()
        sync.sync_all()
        state = self.emp().m365_sync
        self.assertEqual(state["error"], sync.ADMIN_LOCKED_NOTE)
        self.assertEqual(state["base"]["phone"], STD)                              # still waiting
        self.assertEqual(self.emp().phone, "+1 (760) 555-0142")                    # and never pulled back

    def test_microsoft_keeping_its_own_dress_is_not_a_move(self):
        self.person("9494003330", "9494003330")
        self.redress = "+1 949-400-3330"                                           # whatever it is sent
        self.tidy()
        sync.sync_all()
        self.assertEqual(len(self.patches), 1)
        self.assertEqual(self.remote["g-1"]["mobilePhone"], "+1 949-400-3330")
        for _ in range(3):
            out = sync.sync_all()
            self.assertEqual((out["pushed"], out["pulled"], out["failed"]), (0, 0, 0))
        e = self.emp()
        self.assertEqual((e.phone, e.updated_at), (STD, STAMP))                    # no pull
        self.assertEqual(self.pulls(), 0)                                          # no audit row
        self.assertEqual(len(self.patches), 1)                                     # and no second push

    def test_a_number_microsoft_really_changed_since_the_tidy_is_not_pushed_over(self):
        self.person("9494003330", "9494003330")
        self.tidy()
        self.remote["g-1"]["mobilePhone"] = "760-555-0142"                         # changed there before the next pass
        out = sync.sync_all()
        self.assertEqual(out["pulled"], 1)
        self.assertEqual(self.emp().phone, "+1 (760) 555-0142")
        self.assertNotIn(("g-1", {"mobilePhone": STD}), self.patches)

    def test_where_microsoft_is_not_written_a_tidy_sends_and_writes_nothing(self):
        self.person("9494003330", "9494003330")
        self.writes = False
        self.tidy()
        before = dict(self.emp().m365_sync)
        for _ in range(2):
            out = sync.sync_all()
            self.assertEqual((out["pushed"], out["pulled"], out["failed"]), (0, 0, 0))
        e = self.emp()
        self.assertEqual((self.patches, e.m365_sync, e.phone, e.updated_at), ([], before, STD, STAMP))


class ANumberFromMicrosoft(Base):
    def test_a_truly_different_number_comes_in_standard_and_is_handed_back_once(self):
        self.person(STD, STD)
        self.remote["g-1"]["mobilePhone"] = "760.555.0142"
        out = sync.sync_all()
        self.assertEqual(out["pulled"], 1)
        e = self.emp()
        self.assertEqual(e.phone, "+1 (760) 555-0142")                             # stored in the standard form
        self.assertNotEqual(e.updated_at, STAMP)
        self.assertEqual(self.pulls(), 1)
        row = self.db.query(models.AuditLog).filter(models.AuditLog.action == "Updated from Microsoft 365").one()
        self.assertIn('"phone": ["+1 (949) 400-3330", "+1 (760) 555-0142"]', row.details)
        sync.sync_all()                                                            # Microsoft gets the standard form, once
        self.assertEqual(self.patches, [("g-1", {"mobilePhone": "+1 (760) 555-0142"})])
        for _ in range(2):
            sync.sync_all()
        self.assertEqual((len(self.patches), self.pulls()), (1, 1))

    def test_the_first_sync_fills_an_empty_number_in_the_standard_form(self):
        self.db.add(models.NexusEmployee(id="e9", first_name="New", last_name="T", work_email="e9@greensstorage.com",
                                         status="active", identity_type="internal", m365_id="G-9", phone="",
                                         company="in", updated_at=STAMP, deleted_at=""))
        self.db.commit()
        self.remote["g-9"] = _graph("G-9", mobilePhone="9811122233", businessPhones=["+17605550142"])
        sync.sync_all()
        e = self.emp("e9")
        self.assertEqual((e.phone, e.office_phone), ("+91 98111 22233", "+1 (760) 555-0142"))   # the company's country reads the one with no code

    def test_a_number_with_no_code_is_read_by_the_companys_country(self):
        # Ten bare digits in Microsoft, the same Indian number tidied in Nexus:
        # one number, not two that both moved.
        self.person("9876543210", "9876543210", company="in")
        self.tidy()
        self.assertEqual(self.emp().phone, "+91 98765 43210")
        sync.sync_all()
        self.assertEqual(self.patches, [("g-1", {"mobilePhone": "+91 98765 43210"})])
        sync.sync_all()
        self.assertEqual((len(self.patches), self.pulls(), self.emp().phone), (1, 0, "+91 98765 43210"))

    def test_the_persons_own_country_needs_no_read_of_the_company(self):
        e = SimpleNamespace(country="in", company="us", phone="+91 98765 43210", office_phone="", m365_sync={})
        self.assertEqual(sync.phone_country(None, e, _graph("G-1", mobilePhone="9876543210")), "IN")
        # Every number carries its code: nothing to read, the company is not asked.
        e = SimpleNamespace(country="", company="us", phone=STD, office_phone="", m365_sync={"base": {"phone": STD}})
        self.assertEqual(sync.phone_country(None, e, _graph("G-1", mobilePhone="+1 949-400-3330")), "")


class TheMergeItself(unittest.TestCase):
    def _emp(self, **kw):
        base = dict(id="e1", work_email="a@x.com", m365_id="g1", phone="", office_phone="", location="",
                    street_address="", city="", state="", postal_code="", country="", job_title="",
                    department="", m365_sync={}, status="active")
        base.update(kw)
        return SimpleNamespace(**base)

    def test_a_dress_nexus_still_holds_as_typed_is_nobodys_move(self):
        e = self._emp(phone="949-400-3330", m365_sync={"base": {"phone": "9494003330"}})
        pulled, push = sync.merge(e, _graph("g1", mobilePhone="9494003330"))
        self.assertEqual((pulled, push, e.phone), ({}, set(), "949-400-3330"))

    def test_the_standard_form_is_handed_over_once(self):
        e = self._emp(phone=STD, m365_sync={"base": {"phone": "9494003330"}})
        self.assertEqual(sync.merge(e, _graph("g1", mobilePhone="9494003330")), ({}, {"phone"}))
        e = self._emp(phone=STD, m365_sync={"base": {"phone": STD}})                # handed over; Microsoft kept its own
        self.assertEqual(sync.merge(e, _graph("g1", mobilePhone="949.400.3330")), ({}, set()))

    def test_both_sides_moving_to_different_numbers_nexus_still_wins(self):
        e = self._emp(phone="+1 (760) 555-0142", m365_sync={"base": {"phone": "9494003330"}})
        pulled, push = sync.merge(e, _graph("g1", mobilePhone="+1 (760) 555-0199"))
        self.assertEqual((pulled, push, e.phone), ({}, {"phone"}, "+1 (760) 555-0142"))

    def test_clearing_a_number_is_still_a_move_each_way(self):
        e = self._emp(phone="", m365_sync={"base": {"phone": STD}})                 # cleared in Nexus
        self.assertEqual(sync.merge(e, _graph("g1", mobilePhone=STD))[1], {"phone"})
        e = self._emp(phone=STD, m365_sync={"base": {"phone": STD}})                # cleared in Microsoft 365
        pulled, push = sync.merge(e, _graph("g1", mobilePhone=None))
        self.assertEqual((pulled, push, e.phone), ({"phone": (STD, "")}, set(), ""))

    def test_an_extension_is_compared_as_typed(self):
        e = self._emp(office_phone="949-400-3330 x12", m365_sync={"base": {"office_phone": "949-400-3330 x12"}})
        pulled, push = sync.merge(e, _graph("g1", businessPhones=["949-400-3330 x14"]))
        self.assertEqual((pulled, e.office_phone), ({"office_phone": ("949-400-3330 x12", "949-400-3330 x14")}, "949-400-3330 x14"))

    def test_other_fields_are_still_compared_as_strings(self):
        e = self._emp(city="San Clemente", m365_sync={"base": {"city": "San Clemente"}})
        pulled, push = sync.merge(e, _graph("g1", city="Irvine"))
        self.assertEqual((pulled, push), ({"city": ("San Clemente", "Irvine")}, set()))


if __name__ == "__main__":
    unittest.main()
