"""
One Record Reference (Neil, 12/05/2026) - record_kinds.py and /records.

  * ONE list of kinds: the ref pattern, the Notes sanitizer and record links
    all read it, and the browser's list (frontend/src/lib/recordKinds.js)
    names the same kinds in the same order;
  * every kind answers through its own module's access rule - a property by
    Asset Management's gate, privacy and scope; a facility by Operations'
    door and the facility reach; a person by the curated directory and its
    company wall; a document by the library; a vendor by the Accounting grant
    and the caller's entity access; a deal by the Underwriting grant;
  * a record the caller could not open is never found, never named, and
    resolve says nothing about why one is missing;
  * a link to a new kind is kept by the sanitizer, written down, and listed
    under Mentioned In; an unknown kind is dropped;
  * one kind failing never blanks the others.

Throwaway sqlite file, no network. Run: python -m pytest test_record_kinds.py -q
"""
import os
import re
import tempfile
import unittest
from pathlib import Path

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"

from fastapi import FastAPI, HTTPException         # noqa: E402
from fastapi.testclient import TestClient          # noqa: E402

import cache                                       # noqa: E402
import database                                    # noqa: E402
import models                                      # noqa: E402
import record_kinds as RK                          # noqa: E402
import record_links                                # noqa: E402
import ticket_property_link as L                   # noqa: E402
from auth import get_current_user                  # noqa: E402
from routers import accounting_partners, notes, records  # noqa: E402

SUPER = {"email": "neil@greensglobal.com", "role": "owner", "level": 5}
ADMIN = {"email": "admin@greensglobal.com", "role": "administrator", "level": 4}
MANAGER = {"email": "manager@greensglobal.com", "role": "manager", "level": 3}
STAFF = {"email": "staff@greensglobal.com", "role": "employee", "level": 1}
ASSETS = {"email": "assets@greensglobal.com", "role": "employee", "level": 1}      # the Asset Management grant
BOOKS = {"email": "books@greensglobal.com", "role": "employee", "level": 1}        # the Accounting grant
GUEST = {"email": "guest@outside.test", "role": "employee", "level": 1, "external": True}
PEOPLE = (SUPER, ADMIN, MANAGER, STAFF, ASSETS, BOOKS)

VENDORS = [
    {"id": "V-1001", "name": "Elk Grove Roofing", "kind": "vendor", "entity": "61000"},
    {"id": "V-1002", "name": "Elkhorn Paving", "kind": "vendor", "entity": "62000"},
    {"id": "V-1003", "name": "Shared Pest Control", "kind": "vendor", "entity": ""},
    {"id": "bad id!", "name": "Elk Unlinkable", "kind": "vendor", "entity": ""},
]


def _prop(pid, name, **payload):
    return models.PropertyAsset(id=pid, name=name, asset_type="Self-Storage", parent_id="",
                                payload={"kind": "property", "name": name, **payload})


def _titles(groups, kind):
    return [r["title"] for g in groups if g["kind"] == kind for r in g["rows"]]


class RecordKindsTests(unittest.TestCase):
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
        self.db = db = database.SessionLocal()
        for m in (models.PropertyAsset, models.CubbyFacility, models.HrEntity, models.NexusSetting,
                  models.NexusEmployee, models.NexusRole, models.NexusGroup, models.NexusGroupMember,
                  models.OpsAccessRule, models.TaskTicket, models.NexusNote, models.NexusRecordLink,
                  models.Document, models.DocFolder, models.NexusAccessScope, models.ConstructionProject,
                  models.UwDeal):
            db.query(m).execution_options(include_deleted=True, include_confidential=True).delete()
        db.add(models.HrEntity(id="co-greens", name="Greens Storage, LLC"))
        for u in PEOPLE:
            db.add(models.NexusEmployee(id="emp-" + u["email"].split("@")[0], first_name=u["email"].split("@")[0].title(),
                                        last_name="Test", work_email=u["email"], status="active", identity_type="internal",
                                        company="co-greens", job_title="Site Manager", department="Operations"))
        db.add(models.NexusEmployee(id="emp-gone", first_name="Staffan", last_name="Left", work_email="gone@greensglobal.com",
                                    status="offboarded", identity_type="internal", company="co-greens"))
        db.add(models.NexusEmployee(id="emp-guest", first_name="Staffing", last_name="Agency", work_email=GUEST["email"],
                                    status="active", identity_type="external", company="co-greens"))
        for gid, mods, who in (("g-asset", "property-asset:viewer", [ASSETS["email"], GUEST["email"]]),
                               ("g-books", "accounting:viewer", [BOOKS["email"]]),
                               ("g-ops", "operations:viewer", [ASSETS["email"]])):
            db.add(models.NexusGroup(id=gid, name=gid, allowed_modules=mods))
            for em in who:
                db.add(models.NexusGroupMember(group_id=gid, email=em))
        db.add(_prop("elk", "Elk Grove Self Storage", city="Elk Grove", state="CA", address="8850 Elk Grove Blvd"))
        db.add(_prop("fol", "Folsom Self Storage", city="Folsom", state="CA"))
        db.add(_prop("vault", "Elk Hidden Hills", private=True))
        db.add(models.PropertyAsset(id="truck", name="Elk Hauler F-150", asset_type="Vehicle",
                                    payload={"kind": "vehicle", "name": "Elk Hauler F-150"}))
        db.add(models.CubbyFacility(facility_id="fac_ELK", name="Greens Storage Elk Grove", enabled=True, data={}))
        db.add(models.CubbyFacility(facility_id="fac_FOL", name="Greens Storage Folsom", enabled=True, data={}))
        db.add(models.CubbyFacility(facility_id="fac_OLD", name="Greens Storage Elk Old", enabled=False, data={}))
        db.commit()
        cache.module_grants.invalidate()
        cache.people_directory.invalidate()
        self._models, L._site_models = L._site_models, (lambda: [])
        self._get = accounting_partners._get
        self.books_down = False

        async def fake_get(params):
            if self.books_down:
                raise HTTPException(503, "Accounting service is not configured")
            q = (params.get("q") or "").lower()
            return [v for v in VENDORS if q in v["name"].lower() or q in v["id"].lower()]
        accounting_partners._get = fake_get

    def tearDown(self):
        L._site_models = self._models
        accounting_partners._get = self._get
        self.db.close()

    def _find(self, user, text, kinds=None):
        return RK.search(self.db, user, text, kinds)

    # ── the one list ──────────────────────────────────────────────────────

    def test_one_pattern_covers_every_kind_and_nothing_else(self):
        for k in RK.KINDS:
            self.assertTrue(RK.REF.match(f"{k}:abc-1_2.3"), k)
        for bad in ("invoice:1", "property:", "property:a b", "property:a/b", "javascript:alert(1)", "PROPERTY:x", "property:" + "x" * 101):
            self.assertIsNone(RK.REF.match(bad), bad)
        self.assertEqual(RK.split("vendor:V-1001"), ("vendor", "V-1001"))
        self.assertEqual(RK.split("nope:1"), ("", ""))
        # The sanitizer and the link table read this list, not their own.
        self.assertIs(notes._RECORD_REF, RK.REF)
        self.assertIs(record_links.RECORD_REF, RK.REF)

    def test_the_browser_keeps_the_same_kinds_in_the_same_order(self):
        src = (Path(__file__).resolve().parent.parent / "frontend" / "src" / "lib" / "recordKinds.js").read_text()
        keys = re.findall(r"^\s*\{ key: '([a-z]+)'", src, re.M)
        self.assertEqual(keys, list(RK.KINDS), "frontend/src/lib/recordKinds.js and record_kinds.py must list the same kinds")

    # ── a property ────────────────────────────────────────────────────────

    def test_a_property_is_found_by_someone_asset_management_lets_in(self):
        self.assertEqual(_titles(self._find(ASSETS, "elk"), "property"), ["Elk Grove Self Storage"])
        row = self._find(ASSETS, "8850")[0]["rows"][0]                      # the street finds it too
        self.assertEqual((row["id"], row["detail"]), ("elk", "Elk Grove, CA"))
        self.assertEqual(_titles(self._find(STAFF, "elk"), "property"), [])    # no grant
        self.assertEqual(_titles(self._find(MANAGER, "elk"), "property"), [])  # a manager's tier is not the grant
        # A vehicle is not a property; a private one is an officer's alone.
        self.assertEqual(_titles(self._find(ADMIN, "elk"), "property"), ["Elk Grove Self Storage", "Elk Hidden Hills"])
        self.assertIsNone(RK.resolve(self.db, ASSETS, ["property:vault"])["property:vault"])
        self.assertIsNone(RK.resolve(self.db, ASSETS, ["property:truck"])["property:truck"])
        self.assertEqual(RK.resolve(self.db, ASSETS, ["property:elk"])["property:elk"]["title"], "Elk Grove Self Storage")

    def test_a_property_outside_the_callers_scope_rows_is_not_found(self):
        self.db.add(models.NexusAccessScope(id="sc1", email=ASSETS["email"], module_id="property-asset",
                                            scope_type="property", scope_id="fol"))
        self.db.commit()
        cache.module_grants.invalidate()
        self.assertEqual(_titles(self._find(ASSETS, "storage"), "property"), ["Folsom Self Storage"])
        self.assertIsNone(RK.resolve(self.db, ASSETS, ["property:elk"])["property:elk"])

    def test_a_property_row_says_what_is_open_there(self):
        for i, status in enumerate(("open", "in_progress", "resolved")):
            self.db.add(models.TaskTicket(id=f"t{i}", code=f"TKT-{i}", subject=f"Leak {i}", status=status,
                                          property_asset_id="elk", requester_email=STAFF["email"], company_id=""))
        self.db.commit()
        row = self._find(ADMIN, "elk grove")[0]["rows"][0]
        self.assertEqual(row["detail"], "Elk Grove, CA · 2 open tickets")

    # ── a facility ────────────────────────────────────────────────────────

    def test_a_facility_follows_operations_door_and_the_facility_reach(self):
        self.assertEqual(_titles(self._find(ADMIN, "elk"), "facility"), ["Greens Storage Elk Grove"])   # never one Cubby dropped
        self.assertEqual(_titles(self._find(STAFF, "elk"), "facility"), [])
        self.assertEqual(_titles(self._find(ASSETS, "greens storage"), "facility"),
                         ["Greens Storage Elk Grove", "Greens Storage Folsom"])
        self.db.add(models.OpsAccessRule(id="r1", subject_type="person", subject_id=ASSETS["email"],
                                         facility_ids=["fac_FOL"], tenant_details=False))
        self.db.commit()
        self.assertEqual(_titles(self._find(ASSETS, "greens storage"), "facility"), ["Greens Storage Folsom"])
        got = RK.resolve(self.db, ASSETS, ["facility:fac_ELK", "facility:fac_FOL"])
        self.assertIsNone(got["facility:fac_ELK"])
        self.assertEqual(got["facility:fac_FOL"]["title"], "Greens Storage Folsom")

    # ── a person ──────────────────────────────────────────────────────────

    def test_a_person_comes_from_the_curated_directory(self):
        rows = self._find(STAFF, "staff", ["person"])[0]["rows"]
        # Not someone who left, not a guest.
        self.assertEqual([(r["id"], r["title"], r["email"]) for r in rows], [("emp-staff", "Staff Test", STAFF["email"])])
        self.assertEqual(rows[0]["detail"], "Site Manager · Operations")
        self.assertEqual(self._find(GUEST, "staff", ["person"]), [])         # an outside guest finds nobody
        got = RK.resolve(self.db, STAFF, ["person:emp-staff", "person:emp-gone", "person:emp-guest", "person:nobody"])
        self.assertEqual(got["person:emp-staff"]["email"], STAFF["email"])
        self.assertIsNone(got["person:emp-gone"])
        self.assertIsNone(got["person:emp-guest"])
        self.assertIsNone(got["person:nobody"])

    # ── a document ────────────────────────────────────────────────────────

    def test_a_document_follows_the_library(self):
        db = self.db
        db.add(models.DocFolder(id="f-staff", key="personal", name="Personal", owner_email=STAFF["email"]))
        db.add(models.Document(id="d-shared", title="Elk Grove Gate Procedure", owner_email=MANAGER["email"], status="draft",
                               source="", folder_id="", updated_at="2026-12-01T00:00:00Z"))
        db.add(models.Document(id="d-mine", title="Elk Grove Private Notes", owner_email=STAFF["email"], status="draft",
                               source="", folder_id="f-staff", updated_at="2026-12-02T00:00:00Z"))
        db.add(models.Document(id="d-sheet", title="Elk Grove Rent Sheet", owner_email=MANAGER["email"], status="draft",
                               source="", folder_id="", kind="sheet", updated_at="2026-12-03T00:00:00Z"))
        db.add(models.Document(id="d-hr", title="Elk Grove Offer Letter", owner_email=MANAGER["email"], status="draft",
                               source="hr-packet", folder_id="", updated_at="2026-12-03T00:00:00Z"))
        db.commit()
        mine = self._find(STAFF, "elk grove", ["document"])[0]["rows"]
        self.assertEqual([r["title"] for r in mine], ["Elk Grove Gate Procedure", "Elk Grove Private Notes", "Elk Grove Rent Sheet"])
        self.assertEqual({r["title"]: r["detail"] for r in mine}["Elk Grove Rent Sheet"], "Sheet")
        theirs = _titles(self._find(ASSETS, "elk grove", ["document"]), "document")
        self.assertEqual(theirs, ["Elk Grove Gate Procedure", "Elk Grove Rent Sheet"])       # never another person's Personal folder
        got = RK.resolve(db, ASSETS, ["document:d-shared", "document:d-mine", "document:d-hr"])
        self.assertEqual(got["document:d-shared"]["title"], "Elk Grove Gate Procedure")
        self.assertIsNone(got["document:d-mine"])
        self.assertIsNone(got["document:d-hr"])                                              # HR packets stay HR's

    # ── a vendor ──────────────────────────────────────────────────────────

    def test_a_vendor_needs_the_accounting_grant(self):
        self.assertEqual(_titles(self._find(BOOKS, "elk"), "vendor"), ["Elk Grove Roofing", "Elkhorn Paving"])   # never an id a link cannot hold
        self.assertEqual(self._find(BOOKS, "elk", ["vendor"])[0]["rows"][0]["detail"], "V-1001")
        self.assertEqual(_titles(self._find(STAFF, "elk"), "vendor"), [])
        self.assertEqual(_titles(self._find(MANAGER, "elk"), "vendor"), [])
        self.assertEqual(RK.resolve(self.db, BOOKS, ["vendor:V-1002"])["vendor:V-1002"]["title"], "Elkhorn Paving")
        self.assertIsNone(RK.resolve(self.db, STAFF, ["vendor:V-1002"])["vendor:V-1002"])
        self.assertIsNone(RK.resolve(self.db, BOOKS, ["vendor:V-9"])["vendor:V-9"])

    def test_a_vendor_stays_inside_the_callers_entity_access(self):
        from routers import accounting
        self.db.add(models.NexusAccessScope(id="sc2", email=BOOKS["email"], module_id="accounting",
                                            scope_type="entity", scope_id="61000"))
        self.db.commit()
        cache.module_grants.invalidate()
        if accounting.allowed_entities(BOOKS, self.db) is None:
            self.skipTest("entity limits are not armed in this configuration")
        was = accounting._with_children

        async def same(codes):
            return set(codes)
        accounting._with_children = same
        try:
            # Their entity's vendor and one that belongs to no entity; never another entity's.
            self.assertEqual(_titles(self._find(BOOKS, "v-10"), "vendor"), ["Elk Grove Roofing", "Shared Pest Control"])
            self.assertIsNone(RK.resolve(self.db, BOOKS, ["vendor:V-1002"])["vendor:V-1002"])
        finally:
            accounting._with_children = was

    def test_books_that_cannot_be_read_find_no_vendor_and_blank_nothing_else(self):
        self.books_down = True
        groups = self._find(ADMIN, "elk")
        self.assertEqual(_titles(groups, "vendor"), [])
        self.assertEqual(_titles(groups, "facility"), ["Greens Storage Elk Grove"])

    def test_one_kind_that_breaks_never_blanks_the_others(self):
        boom = RK.KINDS["facility"]
        RK.KINDS["facility"] = RK.Kind("facility", "Facility", "Facilities", boom.get, lambda *a: 1 / 0)
        try:
            groups = self._find(ADMIN, "elk")
        finally:
            RK.KINDS["facility"] = boom
        self.assertEqual(_titles(groups, "facility"), [])
        self.assertEqual(_titles(groups, "property"), ["Elk Grove Self Storage", "Elk Hidden Hills"])

    def test_a_kind_that_could_not_be_read_is_said_to_whoever_asks(self):
        """12/28/2026: an assistant was told "nothing matches" while the books were down."""
        self.books_down, failed = True, []
        RK.search(self.db, ADMIN, "elk", failed=failed)
        self.assertEqual(failed, ["vendor"])
        failed = []
        RK.search(self.db, STAFF, "elk", failed=failed)          # not theirs to open: refused is not broken
        self.assertEqual(failed, [])
        failed = []
        self.assertIsNone(RK.resolve(self.db, BOOKS, ["vendor:V-1001"], failed=failed)["vendor:V-1001"])
        self.assertEqual(failed, ["vendor:V-1001"])

    def test_a_statement_that_fails_leaves_the_session_usable_for_the_next_kind(self):
        from sqlalchemy import text as sql
        boom, rolled = RK.KINDS["facility"], []
        RK.KINDS["facility"] = RK.Kind("facility", "Facility", "Facilities", boom.get,
                                       lambda db, *a: db.execute(sql("select * from no_such_table")))
        was = self.db.rollback
        self.db.rollback = lambda: (rolled.append(1), was())
        failed = []
        try:
            groups = RK.search(self.db, SUPER, "elk", failed=failed)
        finally:
            RK.KINDS["facility"] = boom
            del self.db.rollback
        self.assertEqual((failed, rolled), (["facility"], [1]))          # Postgres refuses every statement until this
        self.assertEqual(_titles(groups, "vendor"), ["Elk Grove Roofing", "Elkhorn Paving"])

    def test_words_in_any_order_only_when_asked_for_and_only_after_the_phrase(self):
        self.assertEqual(RK.any_order("storage"), ())
        self.assertEqual(RK.any_order("the storage, in Folsom"), ("storage", "folsom"))
        self.assertEqual(RK.any_order("a/c"), ())
        for kind, asked, title in (("property", "ca folsom", "Folsom Self Storage"),
                                   ("facility", "folsom greens", "Greens Storage Folsom"),
                                   ("vendor", "paving elkhorn", "Elkhorn Paving")):
            self.assertEqual(_titles(self._find(SUPER, asked, [kind]), kind), [], kind)           # the screens' search is as it was
            self.assertEqual(_titles(RK.search(self.db, SUPER, asked, [kind], words=RK.any_order(asked)), kind), [title], kind)
        self.db.add(models.UwDeal(id="dw", name="Harbor Storage", kind="acquisition", city="Irvine", state="CA",
                                  created_by=ADMIN["email"], updated_at="2026-12-01"))
        self.db.commit()
        self.assertEqual(_titles(RK.search(self.db, ADMIN, "irvine harbor", ["deal"], words=("irvine", "harbor")), "deal"),
                         ["Harbor Storage"])

    def test_envelopes_never_crowd_a_document_out(self):
        self.db.query(models.HrSignRequest).delete()
        for i in range(21):
            self.db.add(models.HrSignRequest(id=f"lease-{i}", title=f"Lease {i:02d} addendum", created_by=STAFF["email"],
                                             created_at="2026-12-01", status="completed"))
        self.db.add(models.Document(id="d-lease", title="Lease template notes", owner_email=STAFF["email"], status="draft",
                                    source="", folder_id=""))
        self.db.commit()
        self.assertEqual(_titles(self._find(STAFF, "lease", ["document"]), "document"), ["Lease template notes"])
        self.db.query(models.HrSignRequest).delete()
        self.db.commit()

    # ── search and resolve ────────────────────────────────────────────────

    def test_search_wants_two_characters_and_keeps_the_lists_order(self):
        self.assertEqual(self._find(ADMIN, "e"), [])
        self.assertEqual(self._find(ADMIN, "  "), [])
        kinds = [g["kind"] for g in self._find(ADMIN, "elk")]
        self.assertEqual(kinds, [k for k in RK.KINDS if k in kinds])
        self.assertEqual([g["kind"] for g in self._find(ADMIN, "elk", ["facility"])], ["facility"])
        # A kind found by its module's own search route is not asked here.
        self.assertTrue(all(RK.KINDS[g["kind"]].find for g in self._find(ADMIN, "elk")))

    def test_resolve_says_nothing_about_a_bad_or_missing_ref(self):
        got = RK.resolve(self.db, ADMIN, ["property:elk", "nope:1", "property:missing", "", "property:elk"])
        self.assertEqual(set(got), {"property:elk", "nope:1", "property:missing", ""})
        self.assertEqual([k for k, v in got.items() if v], ["property:elk"])
        self.assertEqual(len(RK.resolve(self.db, ADMIN, [f"property:p{i}" for i in range(80)])), 50)

    def test_a_note_resolves_for_its_owner_only(self):
        self.db.add(models.NexusNote(id="note_a1", owner_email=STAFF["email"], kind="note", title="Gate Codes", body="", text=""))
        self.db.commit()
        self.assertEqual(RK.resolve(self.db, STAFF, ["note:note_a1"])["note:note_a1"]["title"], "Gate Codes")
        self.assertIsNone(RK.resolve(self.db, ASSETS, ["note:note_a1"])["note:note_a1"])

    # ── where a task came from ─────────────────────────────────────────────

    def test_a_form_entry_follows_the_one_form_reach_rule(self):
        self.db.add(models.DocFormEntry(id="en1", template_id="t1", title="Vehicle Check", entry_key="k-en1",
                                        answers={}, company="co-greens", submitted_by=STAFF["email"],
                                        submitted_at="2026-12-03T17:05:00+00:00", status="submitted"))
        self.db.commit()
        mine = RK.resolve(self.db, STAFF, ["entry:en1"])["entry:en1"]
        self.assertEqual((mine["title"], mine["detail"]), ("Vehicle Check", "Staff Test · 12/03/2026"))
        self.assertIsNotNone(RK.resolve(self.db, ADMIN, ["entry:en1"])["entry:en1"])
        self.assertIsNone(RK.resolve(self.db, ASSETS, ["entry:en1"])["entry:en1"])       # a colleague, not their manager
        self.assertEqual(self._find(ADMIN, "vehicle", ["entry"]), [])                    # not searched for, only named

    def test_a_recurring_expense_needs_the_accounting_grant_and_the_entity(self):
        from routers import accounting
        self.db.query(models.RecurringExpense).delete()
        self.db.add(models.RecurringExpense(id="mre1", entity_code="61000", entity_name="Greens Elk Grove", vendor_id="V-1001",
                                            vendor_name="Elk Grove Roofing", expense_accounts=["62100"]))
        self.db.commit()
        got = RK.resolve(self.db, BOOKS, ["expense:mre1"])["expense:mre1"]
        self.assertEqual((got["title"], got["detail"]), ("Elk Grove Roofing", "Greens Elk Grove · Expense Roll"))
        self.assertIsNone(RK.resolve(self.db, STAFF, ["expense:mre1"])["expense:mre1"])
        self.db.add(models.NexusAccessScope(id="sc3", email=BOOKS["email"], module_id="accounting",
                                            scope_type="entity", scope_id="62000"))
        self.db.commit()
        cache.module_grants.invalidate()
        if accounting.allowed_entities(BOOKS, self.db) is None:
            self.skipTest("entity limits are not armed in this configuration")
        was = accounting._with_children

        async def same(codes):
            return set(codes)
        accounting._with_children = same
        try:
            self.assertIsNone(RK.resolve(self.db, BOOKS, ["expense:mre1"])["expense:mre1"])   # another entity's books
        finally:
            accounting._with_children = was

    # ── an Underwriting deal ───────────────────────────────────────────────

    def test_a_deal_needs_the_underwriting_grant(self):
        db = self.db
        db.add(models.NexusGroup(id="g-uw", name="g-uw", allowed_modules="underwriting:viewer"))
        for em in (STAFF["email"], GUEST["email"]):
            db.add(models.NexusGroupMember(group_id="g-uw", email=em))
        db.add(models.UwDeal(id="deal-elk", name="Elk Ridge RV and Boat", kind="expansion", status="screening",
                             address="12 Marina Way", city="Elk Grove", state="CA", updated_at="2026-12-09T10:00:00"))
        db.add(models.UwDeal(id="deal-gone", name="Elk Passed On", kind="acquisition", city="Reno", state="NV",
                             updated_at="2026-12-08T10:00:00", deleted_at="2026-12-08T11:00:00", deleted_by=ADMIN["email"]))
        db.commit()
        cache.module_grants.invalidate()
        # The grant at Viewer finds and names it; an Administrator needs no grant.
        for who in (STAFF, ADMIN, SUPER):
            self.assertEqual(_titles(self._find(who, "elk", ["deal"]), "deal"), ["Elk Ridge RV and Boat"], who["email"])
            got = RK.resolve(db, who, ["deal:deal-elk", "deal:deal-gone", "deal:nope"])
            self.assertEqual((got["deal:deal-elk"]["title"], got["deal:deal-elk"]["detail"]),
                             ("Elk Ridge RV and Boat", "Expansion or Modification · Elk Grove, CA"))
            self.assertIsNone(got["deal:deal-gone"])            # in the Trash: not found, not named
            self.assertIsNone(got["deal:nope"])
        self.assertEqual(_titles(self._find(STAFF, "marina", ["deal"]), "deal"), ["Elk Ridge RV and Boat"])    # by its address
        # Nobody else, whatever else they hold - and never an outside guest, grant or not.
        for who in (MANAGER, ASSETS, BOOKS, GUEST):
            self.assertEqual(self._find(who, "elk", ["deal"]), [], who["email"])
            self.assertIsNone(RK.resolve(db, who, ["deal:deal-elk"])["deal:deal-elk"], who["email"])

    def test_a_new_task_keeps_a_ref_as_its_origin_and_never_free_text(self):
        from routers import tasks
        self.assertEqual(tasks._origin_ref("entry:en1"), "entry:en1")
        self.assertEqual(tasks._origin_ref(" kb:doc_1 "), "kb:doc_1")
        self.assertEqual(tasks._origin_ref("From the form"), "")
        self.assertEqual(tasks._origin_ref("invoice:9"), "")
        self.assertEqual(tasks._origin_ref(None), "")
        self.assertIn("origin_ref", tasks.TaskCreate.model_fields)
        self.assertNotIn("origin_ref", tasks.TaskUpdate.model_fields)      # set once, on create

    # ── links to the new kinds ────────────────────────────────────────────

    def test_a_link_to_a_new_kind_is_kept_written_down_and_listed(self):
        html = ('<p>Roof at <a data-type="recordLink" data-ref="property:elk" title="Elk Grove Self Storage">Elk Grove Self Storage</a> '
                'by <a data-type="recordLink" data-ref="vendor:V-1001" title="Elk Grove Roofing">Elk Grove Roofing</a> '
                '<a data-type="recordLink" data-ref="invoice:9" title="x">x</a></p>')
        clean = notes.sanitize_note(html)
        self.assertIn('data-ref="property:elk"', clean)
        self.assertIn('data-ref="vendor:V-1001"', clean)
        self.assertNotIn("invoice:9", clean)
        self.db.add(models.NexusNote(id="note_b2", owner_email=STAFF["email"], kind="note", title="Roof Walk", body=clean, text="Roof"))
        self.db.commit()
        refs = sorted(r.dst_ref for r in self.db.query(models.NexusRecordLink).filter(models.NexusRecordLink.src_ref == "note:note_b2"))
        self.assertEqual(refs, ["property:elk", "vendor:V-1001"])
        mine = record_links.mentions(self.db, STAFF, "property:elk")
        self.assertEqual([(i["kind"], i["title"]) for i in mine["items"]], [("note", "Roof Walk")])
        # Someone who cannot open the note is told of nothing.
        self.assertEqual(record_links.mentions(self.db, ASSETS, "property:elk"), {"items": [], "total": 0})

    # ── the routes ────────────────────────────────────────────────────────

    def _client(self, user):
        app = FastAPI()
        app.include_router(records.router)
        app.include_router(notes.router)
        app.dependency_overrides[get_current_user] = lambda: user
        app.dependency_overrides[database.get_db] = lambda: self.db
        return TestClient(app)

    def test_the_routes(self):
        c = self._client(ASSETS)
        r = c.get("/records/search", params={"q": "elk", "kinds": "property,nonsense"})
        self.assertEqual(r.status_code, 200)
        self.assertEqual([g["kind"] for g in r.json()["groups"]], ["property"])
        r = c.get("/records/resolve", params={"refs": "property:elk,property:vault"})
        self.assertEqual(r.json()["records"]["property:elk"]["title"], "Elk Grove Self Storage")
        self.assertIsNone(r.json()["records"]["property:vault"])
        kinds = c.get("/records/kinds").json()["kinds"]
        self.assertEqual([k["key"] for k in kinds], list(RK.KINDS))
        self.assertEqual({k["key"] for k in kinds if k["finds"]}, {"property", "facility", "person", "document", "vendor", "deal", "investment"})
        # Mentioned In takes a ref of any kind on the list, and no other.
        self.assertEqual(c.get("/notes/mentions", params={"ref": "vendor:V-1001"}).status_code, 200)
        self.assertEqual(c.get("/notes/mentions", params={"ref": "invoice:9"}).status_code, 400)


if __name__ == "__main__":
    unittest.main()
