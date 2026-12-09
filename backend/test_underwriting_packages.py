"""Underwriting: packages received and their readings (Neil, 12/09/2026) -
routers/underwriting_packages.py and underwriting_reading.py on a throwaway
database.

  * the door is Underwriting's own: no grant = 403, a Viewer reads and never
    files, an Editor files and decides;
  * a file must be one stored in the Underwriting folder of the private
    bucket - never another module's file, never a link;
  * a reading goes through ONE gate (`clean`): known keys, numbers in range,
    and whatever it took out is named;
  * a reading is a DRAFT: filing one changes no deal, no scenario and no
    market study; the same reading filed twice is one reading;
  * a package with no deal waits, and moves onto a deal; removed = it can
    come back; nothing is deleted;
  * the stored files read as text page by page and sheet by sheet;
  * Nexus AI's reading is dormant: 424 while AI is off, and with it on it
    returns a draft and saves nothing.

Run with: python -m pytest test_underwriting_packages.py -q
"""
import io
import os
import tempfile
import unittest

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

from unittest import mock  # noqa: E402

from fastapi.testclient import TestClient  # noqa: E402

import cache  # noqa: E402
import database  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402
import ticket_ai  # noqa: E402
import underwriting_reading as R  # noqa: E402
from auth import get_current_user  # noqa: E402
from routers import files as files_router  # noqa: E402
from routers import underwriting_packages as P  # noqa: E402

NOBODY, VIEWER, EDITOR = "nobody.pk@example.com", "viewer.pk@example.com", "editor.pk@example.com"
STORE = "https://store.example.co"
URL = f"{STORE}/storage/v1/object/public/task-files/underwriting/d1/om.pdf"
READING = {
    "summary": "A 61,000 square foot facility in Reno.", "files": ["OM.pdf"],
    "facts": [{"key": "price", "value": "$7,900,000", "source": "OM.pdf p. 2", "quote": "Asking Price: $7,900,000"},
              {"key": "physicalOccPct", "value": 88, "source": "OM.pdf p. 4"},
              {"key": "state", "value": "nv", "source": "OM.pdf p. 1"}],
    "units": [{"label": "10x10 Climate", "count": 120, "sf": 100, "occupied": 104, "rate": 165, "source": "Rent Roll.xlsx > Units"}],
    "notes": [{"text": "Two acres of expansion land.", "source": "OM.pdf p. 9"}],
}


def _xlsx() -> bytes:
    from openpyxl import Workbook
    wb = Workbook()
    ws = wb.active
    ws.title = "Rent Roll"
    ws.append(["Unit", "Size", "Rent"])
    ws.append(["101", "10x10", 95])
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


def _pdf(words: str) -> bytes:
    """A one-page PDF with a text layer, written by hand (pypdf reads it back)."""
    stream = f"BT /F1 12 Tf 72 720 Td ({words}) Tj ET".encode()
    objs = [b"<< /Type /Catalog /Pages 2 0 R >>", b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
            b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
            b"<< /Length " + str(len(stream)).encode() + b" >>\nstream\n" + stream + b"\nendstream",
            b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"]
    out, at = b"%PDF-1.4\n", []
    for n, body in enumerate(objs, start=1):
        at.append(len(out))
        out += str(n).encode() + b" 0 obj\n" + body + b"\nendobj\n"
    xref = len(out)
    out += b"xref\n0 6\n0000000000 65535 f \n" + b"".join(f"{a:010d} 00000 n \n".encode() for a in at)
    return out + b"trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n" + str(xref).encode() + b"\n%%EOF\n"


class Case(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        actual = database.engine.url.database or ""
        assert os.path.abspath(actual) == os.path.abspath(_tmp_db.name), actual
        models.Base.metadata.create_all(bind=database.engine)
        db = database.SessionLocal()
        try:
            for gid, level, email in (("pk-v", "viewer", VIEWER), ("pk-e", "editor", EDITOR)):
                db.add(models.NexusGroup(id=gid, name=gid, allowed_modules=f"underwriting:{level}"))
                db.add(models.NexusGroupMember(group_id=gid, email=email))
            db.commit()
        finally:
            db.close()
        cache.module_grants.invalidate()
        cls.client = TestClient(main.app)
        cls._store = mock.patch.object(files_router, "_SUPABASE_URL", STORE)
        cls._store.start()

    @classmethod
    def tearDownClass(cls):
        cls._store.stop()
        main.app.dependency_overrides.pop(get_current_user, None)
        try:
            os.unlink(_tmp_db.name)
        except OSError:
            pass

    def as_(self, email, level=1):
        user = {"email": email, "role": "employee", "level": level}
        main.app.dependency_overrides[get_current_user] = lambda: dict(user)
        return self.client

    def deal(self, name="Maple Street Storage"):
        r = self.as_(EDITOR).post("/underwriting/deals", json={"name": name, "kind": "acquisition", "model": {"v": 1},
                                                                "results": {}})
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()["deal"]["id"]

    def package(self, deal_id="", **extra):
        body = {"dealId": deal_id, "name": "Maple - Offering", "files": [{"name": "OM.pdf", "url": URL, "size": 10}], **extra}
        r = self.as_(EDITOR).post("/underwriting/packages", json=body)
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()["package"]

    # ── the door ────────────────────────────────────────────────────────────

    def test_the_door_is_underwritings_own(self):
        did = self.deal()
        pk = self.package(did)
        for email, read in ((NOBODY, 403), (VIEWER, 200)):
            c = self.as_(email)
            self.assertEqual(c.get(f"/underwriting/packages?deal_id={did}").status_code, read)
            self.assertEqual(c.get("/underwriting/packages").status_code, read)
            self.assertEqual(c.post("/underwriting/packages", json={"name": "X"}).status_code, 403)
            self.assertEqual(c.post(f"/underwriting/packages/{pk['id']}/readings", json={"data": READING}).status_code, 403)
            self.assertEqual(c.patch(f"/underwriting/packages/{pk['id']}", json={"name": "Y"}).status_code, 403)
            self.assertEqual(c.post(f"/underwriting/packages/{pk['id']}/remove").status_code, 403)
            self.assertEqual(c.post("/underwriting/ai/reading", json={"text": "x" * 60}).status_code, 403)

    def test_only_a_file_stored_in_the_underwriting_folder(self):
        c = self.as_(EDITOR)
        for bad in (f"{STORE}/storage/v1/object/public/task-files/tasks/other-module.pdf",
                    f"{STORE}/storage/v1/object/public/ir-documents/underwriting/x.pdf",
                    f"{STORE}/storage/v1/object/public/task-files/underwriting/../tasks/x.pdf",
                    "https://elsewhere.example.com/om.pdf", "data:application/pdf;base64,AAAA"):
            r = c.post("/underwriting/packages", json={"name": "X", "files": [{"name": "OM.pdf", "url": bad}]})
            self.assertEqual(r.status_code, 400, bad)
        pk = self.package()
        self.assertEqual(pk["files"][0]["name"], "OM.pdf")
        self.assertEqual(pk["files"][0]["addedBy"], EDITOR)
        more = c.post(f"/underwriting/packages/{pk['id']}/files", json={"files": [{"name": "Rent Roll.xlsx", "url": URL}]})
        self.assertEqual([f["name"] for f in more.json()["package"]["files"]], ["OM.pdf", "Rent Roll.xlsx"])

    # ── the one gate ────────────────────────────────────────────────────────

    def test_clean_keeps_what_is_known_and_names_what_it_dropped(self):
        got, dropped = R.clean({
            **READING,
            "facts": READING["facts"] + [{"key": "capRate", "value": 6}, {"key": "price", "value": 1},
                                         {"key": "yearBuilt", "value": 99999}, {"key": "acres", "value": float("nan")},
                                         {"key": "name", "value": {"$ne": ""}}],
            "units": READING["units"] + [{"label": "", "count": 4}, {"label": "5x5", "count": 20, "occupied": 99, "sf": -4}],
            "competitors": [{"name": "Lock Box", "rates": [{"label": "10x10", "rate": "$149"}, {"label": "", "rate": 5}],
                             "occupancyPct": 140}, {"name": ""}],
            "expenses": [{"label": "Payroll", "amount": "(84,000)"}, {"label": "No amount"}],
            "model": {"purchase": {"price": 1}}, "notes": ["Check the roof.", {"text": ""}],
        })
        facts = {f["key"]: f["value"] for f in got["facts"]}
        self.assertEqual(facts, {"price": 7_900_000, "physicalOccPct": 88, "state": "NV"})
        self.assertEqual(got["units"][1], {"label": "5x5", "count": 20, "sf": None, "occupied": 20, "rate": None,
                                           "streetRate": None, "source": ""})
        self.assertEqual(got["competitors"], [{"name": "Lock Box", "address": "", "operator": "", "distanceMiles": None,
                                               "nrsf": None, "yearBuilt": None, "occupancyPct": None, "special": "",
                                               "rates": [{"label": "10x10", "sf": None, "rate": 149}], "source": ""}])
        self.assertEqual(got["expenses"], [{"label": "Payroll", "amount": -84_000, "source": ""}])
        self.assertEqual([n["text"] for n in got["notes"]], ["Check the roof."])
        self.assertNotIn("model", got)
        words = " | ".join(dropped)
        for part in ('unknown key "capRate"', '"price" was given twice', '"yearBuilt" has no usable value',
                     "units[1]", "competitors[1]", "expenses[1]", '"model" is not part of a reading'):
            self.assertIn(part, words)

    def test_a_reading_is_a_draft_and_changes_nothing(self):
        did = self.deal()
        pk = self.package(did)
        c = self.as_(EDITOR)
        before = c.get(f"/underwriting/deals/{did}").json()
        self.assertEqual(before["received"], {"packages": 1, "drafts": 0})
        r = c.post(f"/underwriting/packages/{pk['id']}/readings", json={"source": "rules", "data": READING})
        self.assertEqual(r.status_code, 200, r.text)
        rd = r.json()["reading"]
        self.assertEqual((rd["status"], rd["source"], rd["reader"], rd["counts"]["facts"]), ("draft", "rules", EDITOR, 3))
        # The same reading sent again (a retry) is the same row.
        again = c.post(f"/underwriting/packages/{pk['id']}/readings", json={"source": "rules", "data": READING}).json()
        self.assertEqual((again["again"], again["reading"]["id"]), (True, rd["id"]))
        after = c.get(f"/underwriting/deals/{did}").json()
        self.assertEqual(after["received"], {"packages": 1, "drafts": 1})
        self.assertEqual((after["deal"]["rev"], after["scenarios"][0]["rev"], after["scenarios"][0]["model"], after["marketRev"]),
                         (before["deal"]["rev"], 1, {"v": 1}, 0))
        # An assistant's reading never comes in through the browser's route; nothing usable is refused in words.
        self.assertEqual(c.post(f"/underwriting/packages/{pk['id']}/readings",
                                json={"source": "assistant", "data": READING}).status_code, 422)
        empty = c.post(f"/underwriting/packages/{pk['id']}/readings", json={"data": {"facts": [{"key": "nope", "value": 1}]}})
        self.assertEqual(empty.status_code, 400)
        self.assertIn("unknown key", empty.json()["detail"])
        self.assertEqual(c.post(f"/underwriting/packages/{pk['id']}/readings",
                                json={"source": "nexus_ai", "data": READING}).status_code, 424)

    def test_deciding_records_who_and_what(self):
        did = self.deal()
        pk = self.package(did)
        c = self.as_(EDITOR)
        rid = c.post(f"/underwriting/packages/{pk['id']}/readings", json={"data": READING}).json()["reading"]["id"]
        self.assertEqual(self.as_(VIEWER).post(f"/underwriting/readings/{rid}/decide", json={"status": "kept"}).status_code, 403)
        c = self.as_(EDITOR)
        self.assertEqual(c.post(f"/underwriting/readings/{rid}/decide", json={"status": "done"}).status_code, 422)
        kept = c.post(f"/underwriting/readings/{rid}/decide", json={"status": "kept", "kept": {"facts": ["price"], "units": True}})
        self.assertEqual(kept.status_code, 200, kept.text)
        got = kept.json()["reading"]
        self.assertEqual((got["status"], got["decidedBy"], got["kept"]["facts"]), ("kept", EDITOR, ["price"]))
        full = c.get(f"/underwriting/deals/{did}").json()
        self.assertEqual(full["received"], {"packages": 1, "drafts": 0})
        self.assertIn("reading_kept", [a["action"] for a in full["activity"]])
        back = c.post(f"/underwriting/readings/{rid}/decide", json={"status": "draft"}).json()["reading"]
        self.assertEqual((back["status"], back["decidedBy"], back["kept"]), ("draft", "", {}))

    def test_a_package_waits_moves_and_comes_back(self):
        did = self.deal("Cedar Ridge")
        pk = self.package()                                   # on no deal yet
        c = self.as_(EDITOR)
        self.assertIn(pk["id"], [p["id"] for p in c.get("/underwriting/packages").json()["packages"]])
        self.assertEqual(c.patch(f"/underwriting/packages/{pk['id']}", json={"dealId": "no-such-deal"}).status_code, 404)
        moved = c.patch(f"/underwriting/packages/{pk['id']}", json={"dealId": did, "sender": "Avery Brokerage"}).json()["package"]
        self.assertEqual((moved["dealId"], moved["sender"]), (did, "Avery Brokerage"))
        self.assertNotIn(pk["id"], [p["id"] for p in c.get("/underwriting/packages").json()["packages"]])
        self.assertEqual([p["id"] for p in c.get(f"/underwriting/packages?deal_id={did}").json()["packages"]], [pk["id"]])
        self.assertEqual(c.post(f"/underwriting/packages/{pk['id']}/remove").status_code, 200)
        self.assertEqual(c.get(f"/underwriting/packages?deal_id={did}").json()["packages"], [])
        self.assertEqual(c.post(f"/underwriting/packages/{pk['id']}/readings", json={"data": READING}).status_code, 404)
        self.assertEqual(c.post(f"/underwriting/packages/{pk['id']}/restore").status_code, 200)
        self.assertEqual(len(c.get(f"/underwriting/packages?deal_id={did}").json()["packages"]), 1)
        db = database.SessionLocal()
        try:
            self.assertIsNotNone(db.get(models.UwPackage, pk["id"]))        # a row, all along
        finally:
            db.close()

    # ── a stored file, as words ──────────────────────────────────────────────

    def test_files_read_as_text_by_page_and_by_sheet(self):
        sheet = R.text_of("Rent Roll.xlsx", _xlsx())
        self.assertEqual((sheet["kind"], sheet["pictures"]), ("sheet", False))
        self.assertIn("[Sheet: Rent Roll]", sheet["text"])
        self.assertIn("row 2: 101 | 10x10 | 95", sheet["text"])
        csv = R.text_of("t12.csv", b"Line,Total\nRental Income,910000\n")
        self.assertIn("row 2: Rental Income | 910000", csv["text"])
        pdf = R.text_of("OM.pdf", _pdf("Asking Price: $7,900,000 for the 61,000 square foot facility"))
        self.assertEqual((pdf["kind"], pdf["pages"], pdf["pictures"]), ("pdf", 1, False))
        self.assertIn("[Page 1]", pdf["text"])
        self.assertIn("Asking Price", pdf["text"])
        self.assertIs(R.text_of("scan.pdf", _pdf(""))["pictures"], True)     # no words on the page = a scan
        self.assertEqual(R.text_of("site.jpg", b"\xff\xd8")["kind"], "image")
        self.assertEqual(R.text_of("model.zip", b"PK")["kind"], "other")
        from PIL import Image
        buf = io.BytesIO()
        Image.new("RGB", (3000, 2000), "white").save(buf, format="PNG")
        jpeg = R.picture("site.png", buf.getvalue())
        self.assertTrue(jpeg.startswith(b"\xff\xd8"))
        self.assertLessEqual(max(Image.open(io.BytesIO(jpeg)).size), R.PICTURE_EDGE)
        self.assertIsNone(R.picture("OM.pdf", _pdf("words only"), 1))
        self.assertIsNone(R.picture("notes.txt", b"hello"))

    def test_a_stored_file_is_fetched_once_for_paging(self):
        pk = self.package()
        db = database.SessionLocal()
        try:
            row = db.get(models.UwPackage, pk["id"])
            with mock.patch.object(P, "_fetch", return_value=_pdf("Asking Price: $7,900,000 is the number")) as fetch:
                first = P.file_text(row, pk["files"][0]["id"])
                P.file_text(row, pk["files"][0]["id"])
            self.assertEqual(fetch.call_count, 1)
            self.assertIn("Asking Price", first["text"])
            with self.assertRaises(Exception):
                P.file_of(row, "no-such-file")
        finally:
            db.close()

    # ── Nexus AI, dormant ────────────────────────────────────────────────────

    def test_nexus_ai_reading_is_dormant_and_saves_nothing(self):
        pk = self.package()
        c = self.as_(EDITOR)
        text = "Maple Street Storage. Asking $7,900,000. 61,000 rentable square feet, 88% occupied. " * 2
        self.assertEqual(c.post("/underwriting/ai/reading", json={"text": text}).status_code, 424)
        answer = {"name": "Maple Street Storage", "address": "", "city": "Reno", "state": "nv", "asking_price": 7_900_000,
                  "rentable_sq_ft": 61_000, "year_built": 2004, "acres": 3.1, "physical_occupancy_pct": 88,
                  "economic_occupancy_pct": None, "trailing_revenue": 910_000, "trailing_expenses": 330_000,
                  "broker_noi": 580_000, "notes": ["Two acres of expansion land."],
                  "units": [{"label": "10x10 Climate", "count": 120, "sq_ft": 100, "occupied": 104, "monthly_rate": 165}]}
        with mock.patch.object(ticket_ai, "configured", return_value=True), \
                mock.patch.object(ticket_ai, "_call", return_value=answer):
            r = c.post("/underwriting/ai/reading", json={"text": text, "files": ["OM.pdf"]})
            self.assertEqual(r.status_code, 200, r.text)
            got = r.json()["reading"]
            facts = {f["key"]: f for f in got["facts"]}
            self.assertEqual((facts["price"]["value"], facts["state"]["value"]), (7_900_000, "NV"))
            self.assertEqual(facts["price"]["source"], "Nexus AI, from OM.pdf")
            self.assertEqual(got["units"][0]["count"], 120)
            self.assertEqual(got["files"], ["OM.pdf"])
            # It saved nothing: the package still has no reading until the browser files this one.
            self.assertEqual(c.get("/underwriting/packages").json()["packages"][0]["readings"], [])
            filed = c.post(f"/underwriting/packages/{pk['id']}/readings", json={"source": "nexus_ai", "data": got})
            self.assertEqual(filed.json()["reading"]["source"], "nexus_ai")


if __name__ == "__main__":
    unittest.main()
