"""Underwriting: twelve months from our own books (Neil, 12/09/2026) -
routers/underwriting_books.py and underwriting_books.py on a throwaway
database, with the accounting app faked.

  * the window is the twelve whole months that ended before today;
  * income is the revenue accounts; depreciation, amortization, interest and
    the "other expense" section are left out of operating expenses and named
    in a note; a month with no revenue is called out; nothing is annualized;
  * who may pull it: Underwriting AND a property the caller could open AND
    the Accounting grant AND the entity in their entity access - anyone short
    of one gets `allowed: false` with a reason that names no entity, and a
    403 on the file route;
  * it is filed as a DRAFT reading with source `books`: no deal, scenario or
    market study changes, and asked for twice it is one reading;
  * a browser cannot file a `books` reading by the packages route;
  * the accounting app not answering is a 424, never a 401.

Run with: python -m pytest test_underwriting_books.py -q
"""
import os
import tempfile
import unittest
import uuid
from datetime import date
from unittest import mock

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

from fastapi import HTTPException  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

import cache  # noqa: E402
import database  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402
import underwriting_books as books  # noqa: E402
from auth import get_current_user  # noqa: E402
from routers import accounting as acct  # noqa: E402
from routers import underwriting_books as route  # noqa: E402

UW_ONLY, BOOKS, LIMITED, NO_ASSETS, VIEWER = (
    "uw.bk@example.com", "books.bk@example.com", "limited.bk@example.com", "noassets.bk@example.com",
    "viewer.bk@example.com")
ENTITY, OTHER = "67000", "56000"
TODAY = date(2026, 12, 9)


def _row(no, title, section, month, debit=0.0, credit=0.0):
    return {"account_no": no, "title": title, "section": section, "bucket": f"{month}-01", "debit": debit,
            "credit": credit}


LEDGER = (
    [_row("41101", "Rental Income", "revenue", f"2026-{m:02d}", credit=50_000) for m in range(1, 11)]   # no November
    + [_row("41101", "Rental Income", "revenue", "2025-12", credit=48_000),
       _row("41500", "Late Fees", "revenue", "2026-03", credit=1_250.5),
       _row("61101", "Property Tax", "expense", "2026-04", debit=36_000),
       _row("62200", "Utilities", "expense", "2026-02", debit=9_000, credit=500),
       _row("50100", "Cost of Goods Sold", "cogs", "2026-05", debit=2_000),
       _row("68000", "Depreciation Expense", "expense", "2026-06", debit=120_000),
       _row("69000", "Mortgage Interest", "expense", "2026-06", debit=80_000),
       _row("71000", "Loss on Disposal", "other_expense", "2026-07", debit=5_000),
       _row("10100", "Operating Bank", "asset", "2026-07", debit=900_000),
       _row("41101", "Rental Income", "revenue", "2026-12", credit=77_000),        # the month still running
       _row("41101", "Rental Income", "revenue", "2025-11", credit=66_000)])       # before the window
ENTITIES = {"entities": [{"code": ENTITY, "name": "Greens Austin, LLC", "parent_code": ""},
                         {"code": OTHER, "name": "Greens Reno, LLC", "parent_code": ""}]}


async def _fake_acct(path, params):
    if path.endswith("/reports/locations"):
        return ENTITIES
    if path.endswith("/reports/buckets"):
        assert params["by"] == "month" and params["location"] == ENTITY, params
        assert (params["from"], params["to"]) == ("2025-12-01", "2026-11-30"), params
        return {"rows": LEDGER}
    raise AssertionError(path)


class Case(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        actual = database.engine.url.database or ""
        assert os.path.abspath(actual) == os.path.abspath(_tmp_db.name), actual
        models.Base.metadata.create_all(bind=database.engine)
        db = database.SessionLocal()
        try:
            for gid, mods, email in (
                    ("bk-u", "underwriting:editor,property-asset:viewer", UW_ONLY),
                    ("bk-b", "underwriting:editor,property-asset:viewer,accounting:viewer", BOOKS),
                    ("bk-l", "underwriting:editor,property-asset:viewer,accounting:viewer", LIMITED),
                    ("bk-n", "underwriting:editor,accounting:viewer", NO_ASSETS),
                    ("bk-v", "underwriting:viewer,property-asset:viewer,accounting:viewer", VIEWER)):
                db.add(models.NexusGroup(id=gid, name=gid, allowed_modules=mods))
                db.add(models.NexusGroupMember(group_id=gid, email=email))
            db.add(models.NexusAccessScope(id=str(uuid.uuid4()), email=LIMITED, module_id="accounting",
                                           scope_type="ledger", scope_id=OTHER))
            db.add(models.PropertyAsset(id="austin", name="Greens Austin Storage", asset_type="Self Storage", parent_id="",
                                        payload={"address": "1 Congress Ave", "city": "Austin", "state": "TX",
                                                 "entityCode": ENTITY}))
            db.add(models.PropertyAsset(id="bare", name="Bare Land", asset_type="Land", parent_id="", payload={}))
            db.commit()
        finally:
            db.close()
        cache.module_grants.invalidate()
        cls.client = TestClient(main.app)
        cls.patches = [mock.patch.object(acct, "_acct_get", _fake_acct),
                       mock.patch.object(route.maintenance_services, "local_today", lambda db, company_id="": TODAY)]
        for p in cls.patches:
            p.start()

    @classmethod
    def tearDownClass(cls):
        for p in cls.patches:
            p.stop()
        main.app.dependency_overrides.pop(get_current_user, None)
        try:
            os.unlink(_tmp_db.name)
        except OSError:
            pass

    def as_(self, email, level=1, role="employee"):
        user = {"email": email, "role": role, "level": level}
        main.app.dependency_overrides[get_current_user] = lambda: dict(user)
        return self.client

    def deal(self, prop="austin"):
        db = database.SessionLocal()
        try:
            did = str(uuid.uuid4())
            db.add(models.UwDeal(id=did, name="Austin Expansion", kind="expansion", status="screening",
                                 property_asset_id=prop, facility_id="", base_scenario_id=f"s-{did}", deleted_at="",
                                 market={}, market_rev=0, rev=1))
            db.add(models.UwScenario(id=f"s-{did}", deal_id=did, name="Base Case", model={"v": 1, "inPlace": {}},
                                     results={}, rev=1))
            db.commit()
            return did
        finally:
            db.close()

    # ── the rules ───────────────────────────────────────────────────────────

    def test_the_window_is_twelve_whole_months(self):
        self.assertEqual(books.window(date(2026, 12, 9)), (date(2025, 12, 1), date(2026, 11, 30)))
        self.assertEqual(books.window(date(2026, 1, 1)), (date(2025, 1, 1), date(2025, 12, 31)))
        self.assertEqual(books.window(date(2026, 3, 31)), (date(2025, 3, 1), date(2026, 2, 28)))
        self.assertEqual(len(books.months(*books.window(date(2026, 12, 9)))), 12)

    def test_what_is_read_out_of_the_ledger(self):
        start, end = books.window(TODAY)
        r = books.reading(ENTITY, "Greens Austin, LLC", LEDGER, start, end)
        self.assertEqual([(x["label"], x["amount"]) for x in r["income"]],
                         [("41101 Rental Income", 548_000.0), ("41500 Late Fees", 1_250.5)])
        # Depreciation, interest and the other-expense section sit below NOI: not in the lines.
        self.assertEqual([(x["label"], x["amount"]) for x in r["expenses"]],
                         [("50100 Cost of Goods Sold", 2_000.0), ("61101 Property Tax", 36_000.0),
                          ("62200 Utilities", 8_500.0)])
        facts = {f["key"]: f["value"] for f in r["facts"]}
        self.assertEqual(facts, {"t12Revenue": 549_250.5, "t12Expenses": 46_500.0})      # never a worked-out NOI
        self.assertEqual(r["income"][0]["source"], "Intacct 67000, 12/01/2025 to 11/30/2026, account 41101")
        notes = " | ".join(n["text"] for n in r["notes"])
        self.assertIn("our own books for 67000 Greens Austin, LLC", notes)
        self.assertIn("not a seller's figures", notes)
        self.assertIn("No revenue is posted for November 2026", notes)
        self.assertIn("$205,000 over 3 accounts below net operating income", notes)
        self.assertIn("revenue $549,250 over 2 accounts, operating expenses $46,500 over 3 accounts", r["summary"])
        self.assertNotIn("—", r["summary"] + notes)
        self.assertEqual(r["units"], [])
        # Nothing posted: nothing to file. A short history says what posted and annualizes nothing.
        empty = books.reading(ENTITY, "X", [], start, end)
        self.assertEqual((empty["income"], empty["expenses"], empty["facts"], empty["notes"]), ([], [], [], []))
        short = books.reading(ENTITY, "X", [_row("41101", "Rental Income", "revenue", "2026-10", credit=10)], start, end)
        self.assertIn("Revenue is posted in 1 of the 12 months", short["notes"][1]["text"])
        # More accounts than a reading holds: the smallest are added up, so the total still holds.
        many = [_row(f"4{n:04d}", f"Line {n}", "revenue", "2026-05", credit=100 + n) for n in range(90)]
        fit = books.reading(ENTITY, "X", many, start, end)
        self.assertEqual(len(fit["income"]), 80)
        self.assertEqual(fit["income"][-1]["label"], "Other Accounts (11)")
        self.assertEqual(round(sum(x["amount"] for x in fit["income"]), 2), float(sum(100 + n for n in range(90))))

    # ── who may pull it ─────────────────────────────────────────────────────

    def test_each_gate_has_to_hold(self):
        did = self.deal()
        ok = self.as_(BOOKS).get(f"/underwriting/deals/{did}/books").json()
        self.assertEqual(ok, {"allowed": True, "entity": {"code": ENTITY, "name": "Greens Austin, LLC"},
                              "from": "2025-12-01", "to": "2026-11-30"})
        for email in (UW_ONLY, LIMITED, NO_ASSETS):        # no Accounting / entity not theirs / cannot open the property
            got = self.as_(email).get(f"/underwriting/deals/{did}/books")
            self.assertEqual(got.json(), {"allowed": False, "reason": route.NOT_YOURS}, email)
            self.assertNotIn("67000", got.text)
            self.assertNotIn("Austin", got.text)
            r = self.as_(email).post(f"/underwriting/deals/{did}/books/reading")
            self.assertEqual(r.status_code, 403, email)
            self.assertNotIn("67000", r.text)
        # A viewer may ask, and never files.
        self.assertTrue(self.as_(VIEWER).get(f"/underwriting/deals/{did}/books").json()["allowed"])
        self.assertEqual(self.as_(VIEWER).post(f"/underwriting/deals/{did}/books/reading").status_code, 403)
        # No place, and a place with no entity, say so plainly.
        self.assertEqual(self.as_(BOOKS).get(f"/underwriting/deals/{self.deal('')}/books").json(),
                         {"allowed": False, "reason": route.NO_PLACE})
        bare = self.deal("bare")
        self.assertEqual(self.as_(BOOKS).get(f"/underwriting/deals/{bare}/books").json(),
                         {"allowed": False, "reason": route.NO_ENTITY})
        self.assertEqual(self.as_(BOOKS).post(f"/underwriting/deals/{bare}/books/reading").status_code, 400)
        self.assertEqual(self.as_(BOOKS).get("/underwriting/deals/nope/books").status_code, 404)
        with database.SessionLocal() as db:
            self.assertEqual(db.query(models.UwReading).count(), 0)

    def test_filed_as_a_draft_once(self):
        did = self.deal()
        c = self.as_(BOOKS)
        before = c.get(f"/underwriting/deals/{did}").json()
        r = c.post(f"/underwriting/deals/{did}/books/reading")
        self.assertEqual(r.status_code, 200, r.text)
        out = r.json()
        self.assertEqual(out["package"]["name"], "Greens Austin, LLC - Books, 12/01/2025 to 11/30/2026")
        self.assertEqual((out["package"]["sender"], out["reading"]["source"], out["reading"]["status"], out["again"]),
                         ("Intacct", "books", "draft", False))
        again = c.post(f"/underwriting/deals/{did}/books/reading").json()
        self.assertTrue(again["again"])
        self.assertEqual(again["reading"]["id"], out["reading"]["id"])
        after = c.get(f"/underwriting/deals/{did}").json()
        self.assertEqual(after["scenarios"][0]["model"], before["scenarios"][0]["model"])
        self.assertEqual((after["deal"]["rev"], after["marketRev"]), (before["deal"]["rev"], before["marketRev"]))
        self.assertEqual(after["received"], {"packages": 1, "drafts": 1})
        # Not by the browser's own door: only the server reads the books.
        pid = out["package"]["id"]
        r = c.post(f"/underwriting/packages/{pid}/readings",
                   json={"source": "books", "data": {"facts": [{"key": "t12Revenue", "value": 1}]}})
        self.assertIn(r.status_code, (400, 422))

    def test_books_that_do_not_answer_are_never_a_401(self):
        did = self.deal()

        async def down(path, params):
            raise HTTPException(401, "bad key")

        with mock.patch.object(acct, "_acct_get", down):
            r = self.as_(BOOKS).post(f"/underwriting/deals/{did}/books/reading")
            self.assertEqual((r.status_code, r.json()["detail"]), (424, route.NO_ANSWER))
            self.assertEqual(self.as_(BOOKS).get(f"/underwriting/deals/{did}/books").json(),
                             {"allowed": False, "reason": route.NO_ANSWER})


if __name__ == "__main__":
    unittest.main()
