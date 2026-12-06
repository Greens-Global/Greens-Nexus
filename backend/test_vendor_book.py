"""One Vendor (Neil, 12/05/2026, the integration pass) - routers/vendor_book.py.

Pins:
  * the picker is for the people who already send a vendor somewhere (a
    Manager and above, Accounting, a desk agent, an Asset Management editor);
    everyone else is refused and keeps typing a name;
  * a row is a name, an id, active or not, and the papers in WORDS by the one
    rule (vendor_compliance.state) - never a date field, a contact or a
    payment detail;
  * books that do not answer find nothing - the picker never fails a form;
  * a save keeps the VENDORID only with a name, only in the id's shape, only
    from someone who may pick (clean_pick);
  * a vendor's work lists tickets, jobs and properties each by its own
    module's rule: a job behind the wall, a ticket the caller could not open
    and a property outside Asset Management are simply not there;
  * a purchase request takes an optional amount, vendor and property.

Run: python -m pytest test_vendor_book.py -q
"""
import os
import tempfile
from datetime import timedelta

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"
os.environ["NEXUS_SKIP_AUTH"] = "true"
os.environ.pop("ANTHROPIC_API_KEY", None)
os.environ.pop("SUPABASE_URL", None)

from fastapi import HTTPException               # noqa: E402

import construction_company                     # noqa: E402
import models                                   # noqa: E402
from construction_jobs_testkit import A, ADMIN, CREW, MGR_A, MGR_B, OUTSIDER, JobsBase, iso  # noqa: E402
from routers import accounting_partners, vendor_book   # noqa: E402

VENDORS = [{"id": "V-100", "name": "Acme Plumbing", "status": "active"},
           {"id": "V-200", "name": "Bolt Electric", "status": "inactive"},
           {"id": "bad id!", "name": "Acme Broken", "status": "active"}]


async def fake_get(params):
    q = (params.get("q") or "").lower()
    return [v for v in VENDORS if q in v["id"].lower() or q in v["name"].lower()]


async def books_down(params):
    raise HTTPException(424, "Accounting is not answering.")


class Base(JobsBase):
    tmp_db = _tmp.name

    def setUp(self):
        super().setUp()
        self._get, accounting_partners._get = accounting_partners._get, fake_get
        for m in (models.VendorCompliance, models.ConstructionCommitment, models.Requisition):
            self.db.query(m).delete()
        self.db.commit()

    def tearDown(self):
        accounting_partners._get = self._get
        super().tearDown()

    def user(self, email, level):
        return {"email": email, "level": level, "role": "x"}

    def papers(self, vid, **kw):
        self.db.add(models.VendorCompliance(vendor_id=vid, updated_at=iso(), updated_by=MGR_A, **kw))
        self.db.commit()


class ThePicker(Base):
    def test_a_manager_finds_vendors_by_name_with_the_papers_in_words(self):
        today = construction_company.local_today(self.db, None)
        self.papers("V-100", coi_expires_on=(today - timedelta(days=3)).isoformat())
        self.as_(MGR_A)
        r = self.client.get("/vendor-book/find?q=acme")
        self.assertEqual(r.status_code, 200, r.text)
        rows = r.json()["vendors"]
        self.assertEqual([v["id"] for v in rows], ["V-100"])          # an id that is not an id is left out
        self.assertEqual(set(rows[0]), {"id", "name", "inactive", "papers"})
        self.assertEqual(rows[0]["papers"]["state"], "expired")
        self.assertTrue(rows[0]["papers"]["issues"])
        bolt = self.client.get("/vendor-book/find?q=bolt").json()["vendors"][0]
        self.assertTrue(bolt["inactive"])
        self.assertEqual(bolt["papers"]["state"], "missing")           # nothing on file is said, not hidden

    def test_one_letter_asks_nobody_and_books_that_do_not_answer_find_nothing(self):
        self.as_(MGR_A)
        self.assertEqual(self.client.get("/vendor-book/find?q=a").json(), {"vendors": []})
        accounting_partners._get = books_down
        r = self.client.get("/vendor-book/find?q=acme")
        self.assertEqual((r.status_code, r.json()), (200, {"vendors": []}))

    def test_an_employee_is_refused_and_keeps_typing(self):
        self.as_(MGR_A)
        self.assertEqual(self.client.get("/vendor-book/me").json(), {"mayPick": True})
        self.as_(CREW)
        self.assertEqual(self.client.get("/vendor-book/me").json(), {"mayPick": False})
        self.assertEqual(self.client.get("/vendor-book/find?q=acme").status_code, 403)
        self.assertEqual(self.client.get("/vendor-book/papers?ids=V-100").status_code, 403)
        self.assertEqual(self.client.get("/vendor-book/V-100/work").status_code, 403)

    def test_papers_for_vendors_already_picked(self):
        self.as_(MGR_A)
        r = self.client.get("/vendor-book/papers?ids=V-100,nope nope,V-200")
        self.assertEqual(sorted(r.json()["papers"]), ["V-100", "V-200"])

    def test_a_save_keeps_the_id_only_with_a_name_from_someone_who_may_pick(self):
        mgr, crew = self.user(MGR_A, 3), self.user(CREW, 1)
        self.assertEqual(vendor_book.clean_pick(self.db, mgr, " V-100 ", "Acme Plumbing"), "V-100")
        self.assertEqual(vendor_book.clean_pick(self.db, mgr, "V-100", ""), "")
        self.assertEqual(vendor_book.clean_pick(self.db, mgr, "V 100; drop", "Acme"), "")
        self.assertEqual(vendor_book.clean_pick(self.db, mgr, None, "Acme"), "")
        self.assertEqual(vendor_book.clean_pick(self.db, crew, "V-100", "Acme Plumbing"), "")


class WhereAVendorWorked(Base):
    def setUp(self):
        super().setUp()
        self.db.add(models.PropertyAsset(id="gst", name="Greens Storage Temecula", asset_type="Self Storage",
                                         payload={"name": "Greens Storage Temecula"}))
        self.db.add(models.PropertyRecord(id="r1", property_id="gst", collection="vendors",
                                          payload={"company": "Acme Plumbing", "vendorId": "V-100"}))
        self.db.add(models.PropertyRecord(id="r2", property_id="gst", collection="vendors",
                                          payload={"company": "Somebody Else", "vendorId": "V-200"}))
        for tid, co, who in (("t1", A, CREW), ("t2", "co-b", MGR_B)):
            self.db.add(models.TaskTicket(id=tid, code=tid.upper(), subject=f"Leak ({tid})", status="resolved",
                                          requester_email=who, company_id=co, created_at=iso(), modified_at=iso(),
                                          property_asset_id="gst", property_name="Greens Storage Temecula",
                                          maintenance_vendor="Acme Plumbing", maintenance_vendor_id="V-100",
                                          maintenance_cost="300.00"))
        self.db.add(models.ConstructionJobLink(id="l1", project_id="pa", kind="sub", ref_id="V-100", note="Plumbing",
                                               created_by=MGR_A, created_at=iso(), ended_at=""))
        self.db.add(models.ConstructionJobLink(id="l2", project_id="pb", kind="sub", ref_id="V-100", note="Plumbing",
                                               created_by=MGR_B, created_at=iso(), ended_at=""))
        self.db.commit()

    def test_a_super_administrator_reads_every_side(self):
        self.as_(ADMIN)
        r = self.client.get("/vendor-book/V-100/work")
        self.assertEqual(r.status_code, 200, r.text)
        out = r.json()
        self.assertEqual(sorted(t["id"] for t in out["tickets"]), ["t1", "t2"])
        self.assertEqual(sorted(j["id"] for j in out["jobs"]), ["pa", "pb"])
        self.assertEqual(out["properties"], [{"id": "gst", "name": "Greens Storage Temecula",
                                              "why": ["On File", "Tickets"]}])
        self.assertEqual(out["papers"]["state"], "missing")

    def test_a_walled_manager_reads_only_their_own_side(self):
        self.as_(MGR_A)
        out = self.client.get("/vendor-book/V-100/work").json()
        self.assertEqual([j["id"] for j in out["jobs"]], ["pa"])                 # the other company's job is not there
        self.assertNotIn("t2", [t["id"] for t in out["tickets"]])                # nor its ticket
        self.assertIsNone(out["properties"])                                     # no Asset Management = not drawn

    def test_an_id_that_is_not_an_id_is_not_found(self):
        self.as_(ADMIN)
        self.assertEqual(self.client.get("/vendor-book/bad%20id!/work").status_code, 404)


class APurchaseRequest(Base):
    BODY = {"employee_name": "Other Person", "employee_dept": "Operations", "item": "Gate Motor", "quantity": 1}

    def setUp(self):
        super().setUp()
        self.db.add(models.PropertyAsset(id="gst", name="Greens Storage Temecula", asset_type="Self Storage",
                                         payload={"name": "Greens Storage Temecula"}))
        self.db.add(models.PropertyAsset(id="truck", name="Truck 4", asset_type="Vehicle", payload={"kind": "vehicle"}))
        self.db.commit()

    def test_it_takes_an_amount_a_vendor_and_a_property(self):
        self.as_(MGR_A)
        r = self.client.post("/requisitions", json={**self.BODY, "est_amount": "$1,250.5", "vendor_name": " Acme  Plumbing ",
                                                    "vendor_id": "V-100", "property_asset_id": "gst"})
        self.assertEqual(r.status_code, 201, r.text)
        row = self.db.query(models.Requisition).one()
        self.assertEqual((row.est_amount, row.vendor_name, row.vendor_id, row.property_asset_id, row.property_name),
                         ("1250.50", "Acme Plumbing", "V-100", "gst", "Greens Storage Temecula"))

    def test_an_employee_types_the_vendor_and_all_three_are_optional(self):
        self.as_(OUTSIDER)
        r = self.client.post("/requisitions", json={**self.BODY, "vendor_name": "Acme Plumbing", "vendor_id": "V-100"})
        self.assertEqual(r.status_code, 201, r.text)
        row = self.db.query(models.Requisition).one()
        self.assertEqual((row.est_amount, row.vendor_name, row.vendor_id, row.property_asset_id),
                         ("", "Acme Plumbing", "", ""))

    def test_a_figure_that_is_not_one_and_a_place_that_is_not_a_property_are_refused(self):
        self.as_(MGR_A)
        self.assertEqual(self.client.post("/requisitions", json={**self.BODY, "est_amount": "about 300"}).status_code, 400)
        self.assertEqual(self.client.post("/requisitions", json={**self.BODY, "property_asset_id": "truck"}).status_code, 400)
        self.assertEqual(self.db.query(models.Requisition).count(), 0)
