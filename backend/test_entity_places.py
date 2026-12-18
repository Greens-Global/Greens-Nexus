"""Entities and Asset Management are one link (Neil, 12/16/2026).

Pins:
  * an entity's properties are the ones Asset Management names it on
    (`entityCode`) - the old hand picks are no longer read for the page;
  * a link, an unlink and a books location go through Asset Management's own
    row save, each with an Activity Log line, and only for someone with the
    Editor level on Accounting AND on Asset Management;
  * an unlink only takes off a property that is this entity's; a books
    location must be one under this entity, on a property linked to it;
  * the books location fit (`place_links.location_fits`): the parcel number
    first, then the street, one answer or none;
  * the hand picks are handed to Link to the Ledger as hints only, for the
    entities the caller may read.

Throwaway sqlite file, no network. Run: python -m pytest test_entity_places.py -q
"""
import asyncio
import os
import tempfile
import unittest

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"
os.environ.pop("ANTHROPIC_API_KEY", None)

from fastapi import HTTPException  # noqa: E402

import cache  # noqa: E402
import database  # noqa: E402
import models  # noqa: E402
import place_links as PL  # noqa: E402
from routers import accounting  # noqa: E402
from routers import accounting_entities as R  # noqa: E402

SUPER = {"email": "neil@greensglobal.com", "role": "owner", "level": 5}
CLERK = {"email": "clerk@greensglobal.com", "role": "employee", "level": 1}

BOOKS = [
    {"code": "55000", "name": "Desai Holdings, LLC", "parent_code": None},
    {"code": "66000", "name": "Greens Bend, LLC", "parent_code": None},
    {"code": "66001", "name": "Bend (G)", "parent_code": "66000"},
    {"code": "66001-1", "name": "108 Boselli Rd", "parent_code": "66001"},
    {"code": "66001-2", "name": "R606430", "parent_code": "66001"},
    {"code": "67000", "name": "Greens Austin, LLC", "parent_code": None},
]


def run(coro):
    return asyncio.run(coro)


def _prop(pid, name, **payload):
    return models.PropertyAsset(id=pid, name=name, asset_type="Self-Storage", parent_id="",
                                payload={"kind": "property", "name": name, "parentId": "", **payload})


class EntityPlacesTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        models.Base.metadata.create_all(bind=database.engine)

    def setUp(self):
        self.db = database.SessionLocal()
        for m in (models.PropertyAsset, models.PropertyActivityLog, models.PropertyWorkspaceMeta, models.LegalEntity,
                  models.IrFund, models.NexusEmployee, models.NexusGroup, models.NexusGroupMember, models.NexusAccessScope):
            self.db.query(m).execution_options(include_deleted=True).delete()
        self.db.add(models.NexusEmployee(id=CLERK["email"], first_name="Clerk", last_name="Test", work_email=CLERK["email"],
                                         status="active", identity_type="internal"))
        self.db.add(models.NexusGroup(id="g-acct", name="Accounting Editors", allowed_modules="accounting:editor"))
        self.db.add(models.NexusGroupMember(group_id="g-acct", email=CLERK["email"]))
        self.db.add(_prop("bend", "Greens Storage Bend", address="108 Boselli Rd", city="Bend", entityCode="66000",
                          apn="R606430", nrsf=52000, acreage=5.3))
        self.db.add(_prop("bend-lot", "Bend Lot", apn="R606430", city="Bend"))
        self.db.add(_prop("chipotle", "Chipotle Chicago", city="Chicago"))
        self.db.add(_prop("austin", "Greens Storage Austin", city="Austin", entityCode="67000"))
        self.db.add(models.LegalEntity(code="55000", property_ids=["chipotle", "bend"]))
        self.db.commit()
        cache.module_grants.invalidate()

        async def fake_get(path, params):
            if path == "/api/internal/reports/locations":
                return {"ok": True, "entities": BOOKS}
            raise AssertionError(path)
        self._real = accounting._acct_get
        accounting._acct_get = fake_get

    def tearDown(self):
        accounting._acct_get = self._real
        self.db.close()

    def ctx(self, user=SUPER, allowed=None, **over):
        c = R._ctx({"user": user, "allowed": allowed}, self.db)
        c.update(over)
        return c

    def payload(self, pid):
        self.db.expire_all()
        return self.db.get(models.PropertyAsset, pid).payload or {}

    def places(self, code, body, ctx=None):
        return run(R.save_places(code, R.PlacesIn(**body), ctx or self.ctx()))

    def test_the_page_reads_asset_management_not_the_hand_picks(self):
        got = run(R.get_entity("66000", self.ctx()))
        self.assertEqual(got["propertyIds"], ["bend"])
        bend = got["properties"][0]
        self.assertEqual((bend["name"], bend["apn"], bend["acres"]), ("Greens Storage Bend", "R606430", "5.3 acres"))
        self.assertEqual(bend["suggested"]["code"], "66001-2")                    # the parcel number first
        # 55000 hand-picked Chipotle and Bend; neither names it in Asset Management.
        self.assertEqual(run(R.get_entity("55000", self.ctx()))["propertyIds"], [])

    def test_link_unlink_and_place_go_through_the_row_save(self):
        out = self.places("55000", {"link": ["chipotle"]})
        self.assertEqual((out["saved"], out["refused"]), (1, []))
        self.assertEqual(self.payload("chipotle")["entityCode"], "55000")
        log = self.db.query(models.PropertyActivityLog).all()
        self.assertEqual(len(log), 1)
        self.assertIn("Linked from Accounting > Entities", str(log[0].payload))
        # An unlink only takes off what is this entity's.
        self.places("55000", {"unlink": ["austin"]})
        self.assertEqual(self.payload("austin")["entityCode"], "67000")
        self.places("55000", {"unlink": ["chipotle"]})
        self.assertEqual(self.payload("chipotle").get("entityCode"), "")
        # A books location: under this entity, on a property linked to it.
        self.assertEqual(self.places("66000", {"locations": {"bend": "66001-2"}})["saved"], 1)
        self.assertEqual(self.payload("bend")["ledgerLocation"], "66001-2")
        with self.assertRaises(HTTPException) as e:
            self.places("66000", {"locations": {"bend": "67000"}})
        self.assertEqual(e.exception.status_code, 422)
        out = self.places("66000", {"locations": {"bend-lot": "66001-1"}})
        self.assertEqual((out["saved"], out["refused"][0]["message"]), (0, "Link it to this entity first."))

    def test_a_property_moved_to_another_entity_leaves_its_old_books_location(self):
        """The 12/17/2026 review: a books location is one under the entity it
        was confirmed for - linking the property to another entity drops it."""
        self.assertEqual(self.places("66000", {"locations": {"bend": "66001-2"}})["saved"], 1)
        self.assertEqual(self.places("67000", {"link": ["bend"]})["saved"], 1)
        self.assertEqual((self.payload("bend")["entityCode"], self.payload("bend").get("ledgerLocation")), ("67000", ""))
        # Linked again to the entity it already reads: the location stays.
        self.places("66000", {"link": ["bend"]})
        self.assertEqual(self.places("66000", {"locations": {"bend": "66001-1"}})["saved"], 1)
        self.places("66000", {"link": ["bend"]})
        self.assertEqual(self.payload("bend").get("ledgerLocation"), "66001-1")

    def test_one_books_location_is_one_property(self):
        """Neil, 12/17/2026: "Yes" - a books location confirmed for one
        property is refused for a second, naming the one that holds it."""
        self.assertEqual(self.places("66000", {"link": ["bend-lot"]})["saved"], 1)
        self.assertEqual(self.places("66000", {"locations": {"bend": "66001-2"}})["saved"], 1)
        out = self.places("66000", {"locations": {"bend-lot": "66001-2"}})
        self.assertEqual(out["saved"], 0)
        self.assertEqual(out["refused"][0]["message"],
                         "Books location 66001-2 is already confirmed for Greens Storage Bend - take it off there first.")
        self.assertEqual((self.payload("bend")["ledgerLocation"], self.payload("bend-lot").get("ledgerLocation", "")), ("66001-2", ""))
        # Taken off the first, it is free for the second; saving the holder again is no change.
        self.assertEqual(self.places("66000", {"locations": {"bend": "66001-1"}})["saved"], 1)
        self.assertEqual(self.places("66000", {"locations": {"bend-lot": "66001-2"}})["saved"], 1)
        self.assertEqual(self.places("66000", {"locations": {"bend-lot": "66001-2"}})["refused"], [])
        self.assertEqual(self.places("66000", {"link": ["bend"]})["refused"], [])

    def test_linking_takes_editor_on_both_modules(self):
        with self.assertRaises(HTTPException) as e:
            self.places("55000", {"link": ["chipotle"]}, self.ctx(edit=False))
        self.assertEqual(e.exception.status_code, 403)
        with self.assertRaises(HTTPException) as e:                              # Accounting yes, Asset Management no
            self.places("55000", {"link": ["chipotle"]}, self.ctx(user=CLERK, edit=True))
        self.assertIn("Asset Management", e.exception.detail)
        self.assertEqual(self.payload("chipotle").get("entityCode"), None)

    def test_the_hand_picks_are_hints_inside_the_callers_reach(self):
        picks = run(R.property_picks(self.ctx()))["picks"]
        self.assertEqual(picks["chipotle"], [{"code": "55000", "name": "Desai Holdings, LLC"}])
        self.assertEqual(run(R.property_picks(self.ctx(allowed={"67000"})))["picks"], {})

    def test_location_fits(self):
        locs = [{"code": c["code"], "name": c["name"]} for c in BOOKS if "-" in c["code"]]
        self.assertEqual(PL.location_fits(_prop("x", "X", apn="R606430"), locs), "66001-2")
        self.assertEqual(PL.location_fits(_prop("x", "X", address="108 Boselli Road"), locs), "66001-1")
        self.assertEqual(PL.location_fits(_prop("x", "X", address="108 Boselli Rd"), locs, taken={"66001-1"}), "")
        self.assertEqual(PL.location_fits(_prop("x", "X", address="9 Nowhere Ln"), locs), "")
        two = locs + [{"code": "66001-3", "name": "108 Boselli Rd Annex"}]
        self.assertEqual(PL.location_fits(_prop("x", "X", address="108 Boselli Rd"), two), "")   # two fits = no answer


if __name__ == "__main__":
    unittest.main()
