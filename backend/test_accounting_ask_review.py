"""AMA - the other side of the entry, Notes and the bookkeeper's GL reclass
(Charmi, Oct 22 call, change request 13) - as tests.

The offsetting accounts from the entry, Notes saved per line, a GL pick that
waits for the bookkeeper, only a bookkeeper changing / sending back /
pushing it (an Accounting editor or administrator who is not one cannot),
the approver and time kept, the line and its question moving to Resolved,
the reclass entry's own AMA line shown Resolved, the push as a NEW entry
through intacct_client (mocked - nothing reaches Intacct) or recorded for
the import file while the switch is off, and the Bookkeepers setting.

    python -m pytest test_accounting_ask_review.py -q
"""
import csv
import io
import os
import unittest
import uuid

os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

import httpx
from fastapi.testclient import TestClient

import accounting_assumptions as assumptions
import ama_review
import auth
import cache
import database
import intacct_client
import intacct_gl
import main
import models
from routers import accounting, accounting_ask as ask

models.Base.metadata.create_all(bind=database.engine)

EDITOR = "editor.amarev.test@greensglobal.com"      # accounting:editor - NOT a bookkeeper
ANSWER = "answer.amarev.test@greensglobal.com"      # accounting:viewer - answers (Neil's seat)
BOOK = "book.amarev.test@greensglobal.com"          # accounting:viewer, bookkeeper
BOOK2 = "book2.amarev.test@greensglobal.com"        # accounting:viewer, bookkeeper
LIMITED = "limited.amarev.test@greensglobal.com"    # accounting:editor, entity 56000 only
EVERYONE = (EDITOR, ANSWER, BOOK, BOOK2, LIMITED)
GROUPS = {"grp-amarev-e": ("accounting:editor", (EDITOR, LIMITED)), "grp-amarev-v": ("accounting:viewer", (ANSWER, BOOK, BOOK2))}
ENTITIES = [{"code": "15000", "name": "Greens Escondido", "parent_code": None}, {"code": "56000", "name": "MCD Services", "parent_code": None},
            {"code": "15001", "name": "Greens Escondido Storage", "parent_code": "15000"}]
CHART = [("11000", "Chase Checking"), ("11050", "Wells Checking"), ("61000", "Repairs"), ("40100", "Rental Income"), ("63501", "? Ask My Accountant")]
ENTRY_A = str(uuid.uuid5(uuid.NAMESPACE_URL, "IA-1294340"))


def _as(email):
    os.environ["NEXUS_DEV_EMAIL"] = email


def ln(line_id, account="63501", debit=3000.0, credit=0.0, location="15000", entry="IA-1294340", day="2026-09-30", desc="DDA Withdrawal"):
    return {"line_id": line_id, "entry_id": str(uuid.uuid5(uuid.NAMESPACE_URL, entry)), "entry_no": entry, "entry_date": day,
            "location": location, "location_name": location, "gl_code": account, "account_name": dict(CHART).get(account, ""),
            "description": desc, "memo": "", "debit": debit, "credit": credit, "journal": "IA", "department": "4100", "department_name": "Storage"}


def body(line_id="L1", account="63501", amount=3000.0, entity="15000", entry="IA-1294340", **extra):
    return {"entityCode": entity, "entryId": str(uuid.uuid5(uuid.NAMESPACE_URL, entry)), "entryNo": entry, "lineId": line_id, "accountNo": account,
            "accountTitle": dict(CHART).get(account, ""), "date": "2026-09-30", "amount": amount, "description": "DDA Withdrawal",
            "departmentId": "4100", **extra}


class PureTests(unittest.TestCase):
    def test_offsets_are_the_other_lines_largest_first(self):
        lines = [ln("A1", debit=3000), ln("A2", account="11000", debit=0, credit=2500), ln("A3", account="11050", debit=0, credit=500),
                 ln("A4", account="11000", debit=0, credit=0), ln("A5", account="61000", location="56000", debit=0, credit=1)]
        got = ama_review.entry_offsets(lines, {"63501"}, None)
        self.assertEqual([(o["accountNo"], o["amount"]) for o in got["offsets"]], [("11000", -2500.0), ("11050", -500.0), ("61000", -1.0)])
        self.assertEqual(got["offsets"][0]["accountTitle"], "Chase Checking")
        limited = ama_review.entry_offsets(lines, {"63501"}, {"15000"})
        self.assertEqual((len(limited["offsets"]), limited["hidden"]), (2, 1))

    def test_line_ref(self):
        self.assertEqual(ama_review.line_ref("L1", "E", "63501", 1, "2026-01-01"), "L1")
        self.assertEqual(ama_review.line_ref("", "E-1", "63501", -12.5, "2026-01-01T00:00"), "k:E-1|63501|-12.50|2026-01-01")

    def test_reclass_entry_is_a_new_balanced_entry(self):
        rv = {"amount": 3000.0, "date": "2026-09-30", "reclassRef": "R-0a1b2c3d", "entryNo": "IA-1294340", "partyKind": "vendor", "partyId": "V01812",
              "entityCode": "12001", "departmentId": "4100", "toAccount": "61000", "accountNo": "63501"}
        e = ama_review.reclass_entry(rv)
        self.assertEqual((e["journal"], e["date"], e["reference_no"]), (assumptions.AMA_RECLASS_JOURNAL, "2026-09-30", "R-0a1b2c3d"))
        self.assertTrue(e["description"].startswith(assumptions.AMA_RECLASS_TAG))
        first, second = e["lines"]
        self.assertEqual((first["acct_no"], first["debit"], first["credit"], first["vendor_id"], first["location_id"], first["dept_id"]),
                         ("61000", 3000.0, None, "V01812", "12001", "4100"))
        self.assertEqual((second["acct_no"], second["debit"], second["credit"]), ("63501", None, 3000.0))
        self.assertTrue(intacct_gl.balanced([e]))
        income = ama_review.reclass_entry({**rv, "amount": -2000.0, "partyKind": "customer", "partyId": "C9", "toAccount": "40100"})
        self.assertEqual((income["lines"][0]["credit"], income["lines"][0]["customer_id"], income["lines"][1]["debit"]), (2000.0, "C9", 2000.0))
        self.assertNotIn("vendor_id", income["lines"][0])

    def test_reclass_date_follows_the_assumption(self):
        rv = {"amount": 1.0, "date": "2026-09-30", "reclassRef": "R-00000000", "toAccount": "61000", "accountNo": "63501"}
        keep = assumptions.AMA_RECLASS_DATE
        try:
            assumptions.AMA_RECLASS_DATE = "today"
            from datetime import date
            self.assertEqual(ama_review.reclass_entry(rv, today=date(2026, 10, 23))["date"], "2026-10-23")
        finally:
            assumptions.AMA_RECLASS_DATE = keep

    def test_the_reclass_entry_line_is_known(self):
        self.assertEqual(ama_review.reclass_ref_of({"description": f"{assumptions.AMA_RECLASS_TAG} R-0a1b2c3d of IA-1"}), "R-0a1b2c3d")
        self.assertIsNone(ama_review.reclass_ref_of({"description": "DDA Withdrawal", "memo": "R-0a1b2c3d"}))

    def test_import_file_carries_vendor_and_customer(self):
        rv = {"amount": 5.0, "date": "2026-09-30", "reclassRef": "R-00000001", "partyKind": "customer", "partyId": "C42", "toAccount": "40100", "accountNo": "63501"}
        rows = list(csv.reader(io.StringIO(intacct_gl.to_csv([ama_review.reclass_entry(rv)]))))
        head = rows[0]
        self.assertEqual(rows[1][head.index("GLENTRY_CUSTOMERID")], "C42")
        self.assertEqual(rows[1][head.index("GLENTRY_VENDORID")], "")
        self.assertEqual(rows[1][head.index("DATE")], "09-30-2026")


class IntacctWriteTests(unittest.TestCase):
    """create_gl_batch through a fake poster - nothing leaves the process."""

    def setUp(self):
        self._env = {k: os.environ.get(k) for k in intacct_client.REQUIRED_ENV}
        for k in intacct_client.REQUIRED_ENV:
            os.environ[k] = f"{k.lower()}-value"

    def tearDown(self):
        for k, v in self._env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v

    def _post(self, answers):
        sent = []

        def post(url, xml):
            sent.append((url, xml))
            return httpx.Response(200, text=answers[len(sent) - 1])
        return post, sent

    SESSION = ("<response><control><status>success</status></control><operation><authentication><status>success</status></authentication>"
               "<result><status>success</status><data><api><sessionid>sess123</sessionid><endpoint>https://api.intacct.com/ia/xml/xmlgw.phtml</endpoint></api></data></result></operation></response>")

    def test_creates_one_glbatch_and_returns_its_record(self):
        ok = ("<response><control><status>success</status></control><operation><authentication><status>success</status></authentication>"
              "<result><status>success</status><function>create</function><data><glbatch><RECORDNO>98765</RECORDNO></glbatch></data></result></operation></response>")
        post, sent = self._post([self.SESSION, ok])
        e = ama_review.reclass_entry({"amount": 3000.0, "date": "2026-09-30", "reclassRef": "R-0a1b2c3d", "entryNo": "IA-1", "partyKind": "vendor",
                                      "partyId": "V1&2", "entityCode": "12001", "toAccount": "61000", "accountNo": "63501"})
        self.assertEqual(intacct_client.create_gl_batch(e, post=post), "98765")
        xml = sent[1][1]
        self.assertIn("<create><GLBATCH><JOURNAL>", xml)
        self.assertIn("<BATCH_DATE>09/30/2026</BATCH_DATE>", xml)
        self.assertIn("<ACCOUNTNO>61000</ACCOUNTNO><LOCATION>12001</LOCATION><TR_TYPE>1</TR_TYPE><TRX_AMOUNT>3000.00</TRX_AMOUNT>", xml)
        self.assertIn("<ACCOUNTNO>63501</ACCOUNTNO><LOCATION>12001</LOCATION><TR_TYPE>-1</TR_TYPE>", xml)
        self.assertIn("<VENDORID>V1&amp;2</VENDORID>", xml)
        self.assertIn("<sessionid>sess123</sessionid>", xml)

    def test_a_refusal_is_an_intacct_error(self):
        bad = ("<response><control><status>success</status></control><operation><authentication><status>success</status></authentication>"
               "<result><status>failure</status><errormessage><error><description2>The period is closed</description2></error></errormessage></result></operation></response>")
        post, _ = self._post([self.SESSION, bad])
        e = ama_review.reclass_entry({"amount": 1.0, "date": "2026-01-31", "reclassRef": "R-00000002", "toAccount": "61000", "accountNo": "63501"})
        with self.assertRaises(intacct_client.IntacctError) as cm:
            intacct_client.create_gl_batch(e, post=post)
        self.assertIn("period is closed", str(cm.exception))

    def test_not_configured(self):
        os.environ.pop("INTACCT_COMPANY_ID")
        with self.assertRaises(intacct_client.IntacctError):
            intacct_client.create_gl_batch({"lines": [{}, {}]}, post=lambda u, x: self.fail("must not post"))


def posts(*emails, level="full"):
    """Exactly these people hold Post To Intacct (Roles & Access), at one level."""
    db = database.SessionLocal()
    try:
        db.query(models.NexusGroupMember).filter(models.NexusGroupMember.group_id == "g-post").delete(synchronize_session=False)
        db.merge(models.NexusGroup(id="g-post", name="Bookkeepers", allowed_modules=f"intacct-post:{level}"))
        for i, e in enumerate(emails):
            db.add(models.NexusGroupMember(group_id="g-post", email=e, added_at=f"{i:03d}"))
        db.commit()
    finally:
        db.close()


class _Base(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.client = TestClient(main.app)
        cls.client.__enter__()

    @classmethod
    def tearDownClass(cls):
        cls.client.__exit__(None, None, None)

    def setUp(self):
        self._skip, auth.SKIP_AUTH = auth.SKIP_AUTH, True
        self._email = os.environ.get("NEXUS_DEV_EMAIL")
        self._push, self._fallback = assumptions.AMA_PUSH_TO_INTACCT, assumptions.AMA_BOOKKEEPERS_FALLBACK
        self._mode, self._limit, self._closed = assumptions.AMA_RECLASS_MODE, assumptions.AMA_PUSH_BATCH_LIMIT, assumptions.AMA_BOOKS_CLOSED_THROUGH
        self._create, self._configured, self._post = intacct_client.create_gl_batch, intacct_client.configured, intacct_client._default_post
        assumptions.AMA_PUSH_TO_INTACCT = False
        assumptions.AMA_BOOKKEEPERS_FALLBACK = []
        intacct_client.create_gl_batch = lambda *a, **k: self.fail("Intacct must not be called")
        # Nothing in this file ever reaches Intacct: the HTTP layer itself fails the test.
        intacct_client._default_post = lambda *a, **k: self.fail("Intacct must not be called over the network")
        intacct_client.configured = lambda: False
        self._cleanup()
        db = database.SessionLocal()
        try:
            for gid, (mods, members) in GROUPS.items():
                db.add(models.NexusGroup(id=gid, name=gid, allowed_modules=mods))
                for em in members:
                    db.add(models.NexusGroupMember(group_id=gid, email=em))
            for em in EVERYONE:
                db.add(models.NexusEmployee(id=str(uuid.uuid4()), first_name=em.split(".")[0].title(), last_name="Test", work_email=em, status="active"))
            db.add(models.NexusAccessScope(id=str(uuid.uuid4()), email=LIMITED, module_id="accounting", scope_type="ledger", scope_id="56000"))
            db.commit()
        finally:
            db.close()
        cache.module_grants.invalidate()
        accounting._ACCT_CACHE.clear()
        self.lines = [ln("L1"), ln("L1b", account="11000", debit=0, credit=3000),
                      ln("L2", debit=0, credit=2000, entry="IA-1293973", desc="ZELLE from DINA"), ln("L2b", account="11050", debit=2000, credit=0, entry="IA-1293973"),
                      ln("L3", location="56000", entry="IA-9")]

        async def fake_get(path, params):
            clean = {k: v for k, v in params.items() if v is not None}
            if path.endswith("/reports/locations"):
                return {"ok": True, "entities": ENTITIES}
            if path.endswith("/reports/buckets"):
                return {"ok": True, "rows": [{"bucket": "total", "account_no": c, "title": t, "debit": 1, "credit": 0} for c, t in CHART]}
            if path.endswith("/search"):
                locs = {clean["location"]} if "location" in clean else set((clean.get("locations") or "").split(",")) - {""}
                rows = [r for r in self.lines if r["gl_code"] == clean.get("account") and (not locs or r["location"] in locs)]
                return {"ok": True, "rows": rows, "total": len(rows)}
            if path.endswith("/entry"):
                return {"ok": True, "entry": {"id": clean["id"]}, "lines": [r for r in self.lines if r["entry_id"] == clean["id"]]}
            return {"ok": True}

        self._get, accounting._acct_get = accounting._acct_get, fake_get
        self._base, self._key = accounting._ACCT_BASE, accounting._ACCT_KEY
        accounting._ACCT_BASE, accounting._ACCT_KEY = "http://accounting.invalid", "test-key"
        _as(EDITOR)
        posts(BOOK, BOOK2)

    def tearDown(self):
        accounting._acct_get = self._get
        accounting._ACCT_BASE, accounting._ACCT_KEY = self._base, self._key
        assumptions.AMA_PUSH_TO_INTACCT, assumptions.AMA_BOOKKEEPERS_FALLBACK = self._push, self._fallback
        assumptions.AMA_RECLASS_MODE, assumptions.AMA_PUSH_BATCH_LIMIT, assumptions.AMA_BOOKS_CLOSED_THROUGH = self._mode, self._limit, self._closed
        intacct_client.create_gl_batch, intacct_client.configured, intacct_client._default_post = self._create, self._configured, self._post
        self._cleanup()
        auth.SKIP_AUTH = self._skip
        if self._email is None:
            os.environ.pop("NEXUS_DEV_EMAIL", None)
        else:
            os.environ["NEXUS_DEV_EMAIL"] = self._email
        cache.module_grants.invalidate()

    def _cleanup(self):
        db = database.SessionLocal()
        try:
            db.query(models.AccountingAmaLineReview).delete(synchronize_session=False)
            db.query(models.AccountingAmaPushPreview).delete(synchronize_session=False)
            db.query(models.AccountingAmaPushLog).delete(synchronize_session=False)   # a throwaway test DB - the app never deletes it
            ids = [t.id for t in db.query(models.AccountingAmaThread).filter(models.AccountingAmaThread.asked_by.in_(EVERYONE)).all()]
            if ids:
                db.query(models.AccountingAmaMessage).filter(models.AccountingAmaMessage.thread_id.in_(ids)).delete(synchronize_session=False)
                db.query(models.AccountingAmaThread).filter(models.AccountingAmaThread.id.in_(ids)).delete(synchronize_session=False)
            db.query(models.NexusNotification).filter(models.NexusNotification.type == ask.NOTIFY_TYPE,
                                                      models.NexusNotification.recipient.in_(EVERYONE)).delete(synchronize_session=False)
            db.query(models.AccountingAmaSetting).filter(models.AccountingAmaSetting.updated_by.in_(EVERYONE)).delete(synchronize_session=False)
            db.query(models.NexusGroupMember).filter(models.NexusGroupMember.group_id.in_(tuple(GROUPS))).delete(synchronize_session=False)
            db.query(models.NexusGroup).filter(models.NexusGroup.id.in_(tuple(GROUPS))).delete(synchronize_session=False)
            db.query(models.NexusAccessScope).filter(models.NexusAccessScope.email.in_(EVERYONE)).delete(synchronize_session=False)
            db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email.in_(EVERYONE)).delete(synchronize_session=False)
            db.commit()
        finally:
            db.close()

    def _bells(self, recipient):
        db = database.SessionLocal()
        try:
            return [n.title for n in db.query(models.NexusNotification)
                    .filter(models.NexusNotification.type == ask.NOTIFY_TYPE, models.NexusNotification.recipient == recipient).all()]
        finally:
            db.close()

    def _items(self):
        r = self.client.get("/accounting/ask/items?from=2026-01-01&to=2026-12-31")
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()

    def _row(self, d, line_id):
        return next(x for x in d["rows"] if x["lineId"] == line_id)


class LegacyNewEntryTests(_Base):
    """The older push (AMA_RECLASS_MODE=new_entry: a NEW reclass entry, or
    recorded for the import file) and everything the push mode does not touch."""

    def setUp(self):
        super().setUp()
        assumptions.AMA_RECLASS_MODE = "new_entry"

    # ── The other side ──
    def test_offsets_for_the_entries_on_screen(self):
        _as(ANSWER)
        e2 = str(uuid.uuid5(uuid.NAMESPACE_URL, "IA-1293973"))
        r = self.client.get(f"/accounting/ask/offsets?entries={ENTRY_A},{e2}")
        self.assertEqual(r.status_code, 200, r.text)
        got = r.json()["offsets"]
        self.assertEqual([(o["accountNo"], o["accountTitle"], o["amount"]) for o in got[ENTRY_A]["offsets"]], [("11000", "Chase Checking", -3000.0)])
        self.assertEqual(got[e2]["offsets"][0]["accountNo"], "11050")
        self.assertEqual(self.client.get("/accounting/ask/offsets?entries=nope").status_code, 400)
        many = ",".join(str(uuid.uuid4()) for _ in range(assumptions.AMA_OFFSET_BATCH_MAX + 1))
        self.assertEqual(self.client.get(f"/accounting/ask/offsets?entries={many}").status_code, 400)

    def test_offsets_keep_to_the_callers_entities(self):
        _as(LIMITED)
        r = self.client.get(f"/accounting/ask/offsets?entries={ENTRY_A}").json()
        self.assertEqual(r["offsets"], {})
        self.assertIn(ENTRY_A, r["errors"])

    def test_a_line_sent_as_another_entitys_is_refused(self):
        """Review, 01/01/2027: only the entity the browser sent was checked. L1 is 15000's."""
        _as(LIMITED)                                                    # entity 56000 only
        self.assertEqual(self.client.put("/accounting/ask/lines/note", json={**body(entity="56000"), "note": "x"}).status_code, 403)
        self.assertEqual(self.client.put("/accounting/ask/lines/answer-by", json={**body(entity="56000"), "person": ""}).status_code, 403)
        self.assertEqual(self.client.post("/accounting/ask/lines/reclass", json={**body(entity="56000"), "toAccount": "61000"}).status_code, 403)
        self.assertEqual(self.client.put("/accounting/ask/lines/note", json={**body("L3", entity="56000", entry="IA-9"), "note": "mine"}).status_code, 200)

    def test_an_answer_that_never_came_is_checked_never_pushed_again(self):
        _as(ANSWER)
        rv = self.client.post("/accounting/ask/lines/reclass", json={**body(), "toAccount": "61000"}).json()
        assumptions.AMA_PUSH_TO_INTACCT = True
        intacct_client.configured = lambda: True
        sent = []

        def lost(entry):
            sent.append(entry)
            raise intacct_client.IntacctUnsure("Intacct did not answer in time.")
        intacct_client.create_gl_batch = lost
        _as(BOOK)
        r = self.client.post(f"/accounting/ask/reviews/{rv['id']}/push", json={})
        self.assertEqual(r.status_code, 424, r.text)
        self.assertIn("Check In Intacct", r.json()["detail"])
        self.assertEqual(self.client.post(f"/accounting/ask/reviews/{rv['id']}/push", json={}).status_code, 409)
        self.assertEqual(len(sent), 1)

    def test_gl_accounts_leave_out_the_ama_account(self):
        _as(ANSWER)
        codes = [a["code"] for a in self.client.get("/accounting/ask/gl-accounts").json()["accounts"]]
        self.assertIn("61000", codes)
        self.assertNotIn("63501", codes)

    # ── Notes ──
    def test_notes_are_saved_per_line_and_listed(self):
        _as(ANSWER)
        r = self.client.put("/accounting/ask/lines/note", json={**body(), "note": "Paid the laborers in cash"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual((r.json()["note"], r.json()["noteBy"]), ("Paid the laborers in cash", ANSWER))
        _as(BOOK)
        d = self._items()
        self.assertEqual(self._row(d, "L1")["note"], "Paid the laborers in cash")
        self.assertEqual(self._row(d, "L2")["note"], "")
        self.assertEqual(self._row(d, "L1")["departmentId"], "4100")
        _as(LIMITED)
        self.assertEqual(self.client.put("/accounting/ask/lines/note", json={**body(), "note": "x"}).status_code, 403)

    # ── The reclass ──
    def test_the_answerer_proposes_and_only_a_bookkeeper_pushes(self):
        _as(ANSWER)
        r = self.client.post("/accounting/ask/lines/reclass", json={**body(), "toAccount": "61000", "partyKind": "vendor", "partyId": "V01812", "partyName": "Greens Global, Inc."})
        self.assertEqual(r.status_code, 200, r.text)
        rv = r.json()
        self.assertEqual((rv["status"], rv["toAccount"], rv["toAccountTitle"], rv["proposedBy"]), ("Awaiting Bookkeeper", "61000", "Repairs", ANSWER))
        self.assertTrue(rv["reclassRef"].startswith("R-"))
        self.assertEqual(len(self._bells(BOOK)), 1)
        self.assertEqual(len(self._bells(BOOK2)), 1)
        d = self._items()
        self.assertEqual((self._row(d, "L1")["reclass"]["status"], self._row(d, "L1")["status"], d["isBookkeeper"]), ("Awaiting Bookkeeper", "Open", False))

        # The answerer, an Accounting editor: no changes now, no push.
        self.assertEqual(self.client.post("/accounting/ask/lines/reclass", json={**body(), "toAccount": "11050"}).status_code, 403)
        self.assertEqual(self.client.post(f"/accounting/ask/reviews/{rv['id']}/push").status_code, 403)
        _as(EDITOR)
        self.assertEqual(self.client.post(f"/accounting/ask/reviews/{rv['id']}/push").status_code, 403)
        self.assertEqual(self.client.post(f"/accounting/ask/reviews/{rv['id']}/send-back", json={}).status_code, 403)

        # The bookkeeper changes it, then approves and pushes (switch off = recorded for import).
        _as(BOOK)
        r = self.client.post("/accounting/ask/lines/reclass", json={**body(), "toAccount": "61000", "partyKind": "vendor", "partyId": "V05126"})
        self.assertEqual((r.status_code, r.json()["partyId"], r.json()["proposedBy"]), (200, "V05126", ANSWER))
        r = self.client.post(f"/accounting/ask/reviews/{rv['id']}/push")
        self.assertEqual(r.status_code, 200, r.text)
        out = r.json()
        self.assertEqual((out["status"], out["pushMode"], out["approvedBy"]), ("Pushed", "import", BOOK))
        self.assertTrue(out["approvedAt"])
        self.assertTrue(any("recorded for the Intacct import file" in h["event"] for h in out["history"]))
        self.assertEqual(self._bells(ANSWER), ["AMA Reclass Pushed: Entry IA-1294340 · $3,000.00"])
        d = self._items()
        l1 = self._row(d, "L1")
        self.assertEqual((l1["status"], l1["movedToAccount"], l1["resolvedBy"]), ("Resolved", "61000", BOOK))
        self.assertEqual(d["counts"]["Resolved"], 1)
        self.assertEqual(self.client.post(f"/accounting/ask/reviews/{rv['id']}/push").status_code, 409)
        _as(ANSWER)
        self.assertEqual(self.client.post("/accounting/ask/lines/reclass", json={**body(), "toAccount": "11050"}).status_code, 409)

        # The import file.
        _as(BOOK)
        f = self.client.get("/accounting/ask/reviews/export.csv")
        self.assertEqual(f.status_code, 200, f.text)
        rows = list(csv.reader(io.StringIO(f.text)))
        self.assertEqual([r[7] for r in rows[1:]], ["61000", "63501"])
        self.assertEqual(rows[1][rows[0].index("GLENTRY_VENDORID")], "V05126")
        _as(ANSWER)
        self.assertEqual(self.client.get("/accounting/ask/reviews/export.csv").status_code, 403)

    def test_the_reclass_entrys_own_ama_line_shows_resolved(self):
        _as(BOOK)
        rv = self.client.post("/accounting/ask/lines/reclass", json={**body(), "toAccount": "61000"}).json()
        self.client.post(f"/accounting/ask/reviews/{rv['id']}/push")
        self.lines.append(ln("R1", debit=0, credit=3000, entry="GJ-555", desc=f"{assumptions.AMA_RECLASS_TAG} {rv['reclassRef']} of IA-1294340"))
        d = self._items()
        r1 = self._row(d, "R1")
        self.assertEqual((r1["status"], r1["reclassOf"]), ("Resolved", "IA-1294340"))

    def test_a_push_resolves_the_question_on_the_line(self):
        _as(ANSWER)
        t = self.client.post("/accounting/ask/threads", json={**{k: v for k, v in body().items() if k not in ("amount", "departmentId")},
                                                               "debit": 3000.0, "credit": 0.0, "question": "What is this?", "accountant": BOOK})
        self.assertEqual(t.status_code, 201, t.text)
        rv = self.client.post("/accounting/ask/lines/reclass", json={**body(), "toAccount": "61000"}).json()
        _as(BOOK)
        self.assertEqual(self.client.post(f"/accounting/ask/reviews/{rv['id']}/push").status_code, 200)
        thread = self.client.get(f"/accounting/ask/threads/{t.json()['id']}").json()
        self.assertEqual((thread["status"], thread["movedToAccount"], thread["resolvedBy"]), ("Resolved", "61000", BOOK))

    def test_send_back_then_the_answerer_picks_again(self):
        _as(ANSWER)
        rv = self.client.post("/accounting/ask/lines/reclass", json={**body(), "toAccount": "61000"}).json()
        _as(BOOK)
        r = self.client.post(f"/accounting/ask/reviews/{rv['id']}/send-back", json={"note": "This is rent income"})
        self.assertEqual((r.status_code, r.json()["status"], r.json()["reviewNote"]), (200, "Sent Back", "This is rent income"))
        self.assertEqual(self.client.post(f"/accounting/ask/reviews/{rv['id']}/push").status_code, 409)
        self.assertIn("AMA Reclass Sent Back: Entry IA-1294340 · $3,000.00", self._bells(ANSWER))
        _as(ANSWER)
        r = self.client.post("/accounting/ask/lines/reclass", json={**body(), "toAccount": "40100", "partyKind": "customer", "partyId": "C100"})
        self.assertEqual((r.status_code, r.json()["status"], r.json()["partyKind"]), (200, "Awaiting Bookkeeper", "customer"))

    def test_bad_picks_are_refused(self):
        _as(ANSWER)
        post = lambda **kw: self.client.post("/accounting/ask/lines/reclass", json={**body(), "toAccount": "61000", **kw})  # noqa: E731
        self.assertEqual(post(toAccount="99999").status_code, 400)                     # not on the ledger
        self.assertEqual(post(toAccount="63501").status_code, 400)                     # the AMA account itself
        self.assertEqual(post(accountNo="11000").status_code, 400)                     # not an AMA line
        self.assertEqual(post(partyKind="employee", partyId="E1").status_code, 400)
        self.assertEqual(post(partyKind="vendor", partyId="").status_code, 400)
        self.assertEqual(post(amount=0).status_code, 400)
        self.assertEqual(post(entityCode="56000").status_code, 200)                    # ANSWER reaches every entity

    def test_self_approval_follows_the_assumption(self):
        _as(BOOK)
        rv = self.client.post("/accounting/ask/lines/reclass", json={**body(), "toAccount": "61000"}).json()
        keep = assumptions.AMA_BOOKKEEPER_MAY_APPROVE_OWN
        try:
            assumptions.AMA_BOOKKEEPER_MAY_APPROVE_OWN = False
            self.assertEqual(self.client.post(f"/accounting/ask/reviews/{rv['id']}/push").status_code, 403)
            _as(BOOK2)
            self.assertEqual(self.client.post(f"/accounting/ask/reviews/{rv['id']}/push").json()["approvedBy"], BOOK2)
        finally:
            assumptions.AMA_BOOKKEEPER_MAY_APPROVE_OWN = keep

    def test_push_to_intacct_when_switched_on(self):
        sent = []

        def fake_create(entry, post=None):
            sent.append(entry)
            return "98765"
        assumptions.AMA_PUSH_TO_INTACCT = True
        intacct_client.configured = lambda: True
        intacct_client.create_gl_batch = fake_create
        _as(ANSWER)
        rv = self.client.post("/accounting/ask/lines/reclass", json={**body(), "toAccount": "61000"}).json()
        self.assertTrue(self._items()["pushToIntacct"])
        _as(BOOK)
        out = self.client.post(f"/accounting/ask/reviews/{rv['id']}/push").json()
        self.assertEqual((out["status"], out["pushMode"], out["intacctRef"], out["approvedBy"]), ("Pushed", "intacct", "98765", BOOK))
        self.assertEqual(len(sent), 1)
        self.assertEqual([x["acct_no"] for x in sent[0]["lines"]], ["61000", "63501"])
        self.assertEqual(sent[0]["reference_no"], rv["reclassRef"])

    def test_a_refused_push_stays_with_the_bookkeeper(self):
        def refuse(entry, post=None):
            raise intacct_client.IntacctError("Intacct: The period is closed")
        assumptions.AMA_PUSH_TO_INTACCT = True
        intacct_client.configured = lambda: True
        intacct_client.create_gl_batch = refuse
        _as(BOOK)
        rv = self.client.post("/accounting/ask/lines/reclass", json={**body(), "toAccount": "61000"}).json()
        r = self.client.post(f"/accounting/ask/reviews/{rv['id']}/push")
        self.assertEqual(r.status_code, 424)
        self.assertIn("period is closed", r.json()["detail"])
        l1 = self._row(self._items(), "L1")
        self.assertEqual((l1["status"], l1["reclass"]["status"], l1["reclass"]["approvedBy"]), ("Open", "Awaiting Bookkeeper", ""))
        self.assertIn("period is closed", l1["reclass"]["pushError"])

    def test_switched_on_but_not_configured(self):
        assumptions.AMA_PUSH_TO_INTACCT = True
        intacct_client.configured = lambda: False
        _as(BOOK)
        rv = self.client.post("/accounting/ask/lines/reclass", json={**body(), "toAccount": "61000"}).json()
        self.assertEqual(self.client.post(f"/accounting/ask/reviews/{rv['id']}/push").status_code, 503)

    # ── Who the bookkeepers are ──
    def test_who_may_post_comes_from_roles_and_access_alone(self):
        _as(BOOK)
        s = self.client.get("/accounting/ask/settings").json()
        self.assertEqual(([b["email"] for b in s["bookkeepers"]], s["isBookkeeper"]), ([BOOK, BOOK2], True))
        # The old way in is shut: an Accounting editor naming themself in AMA Settings changes nothing.
        _as(EDITOR)
        self.assertEqual(self.client.put("/accounting/ask/settings", json={"accounts": [], "bookkeepers": [EDITOR]}).status_code, 200)
        self.assertEqual([b["email"] for b in self.client.get("/accounting/ask/settings").json()["bookkeepers"]], [BOOK, BOOK2])
        posts(BOOK2)                                    # taken away in Roles & Access: gone at once
        _as(BOOK)
        rv = self.client.post("/accounting/ask/lines/reclass", json={**body(), "toAccount": "61000"}).json()
        self.assertEqual(self.client.post(f"/accounting/ask/reviews/{rv['id']}/push").status_code, 403)


# ── Edit the original (Neil, 23 Oct - the default AMA_RECLASS_MODE) ─────────
class FakeIntacct:
    """Intacct's Web Services, in memory: getAPISession, readByQuery on
    GLENTRY / GLBATCH, readMore and update GLBATCH. Every request body is
    kept in `calls`; nothing leaves the process."""
    SESSION = IntacctWriteTests.SESSION

    def __init__(self):
        self.calls, self.fail_update, self.ignore_update = [], "", False
        self.renumber = False      # True = Intacct makes new lines whatever RECORDNO it is sent
        self.inter_entity = True   # False = Intacct takes a source entity but adds no balancing lines
        self.cards = {}            # credit card transactions (CCTRANSACTION) by RECORDNO
        self.batches = {"5001": {
            "head": {"RECORDNO": "5001", "BATCHNO": "1294340", "JOURNAL": "IA", "BATCH_DATE": "09/30/2026", "BATCH_TITLE": "DDA Withdrawal",
                     "STATE": "Posted", "MODULE": "2.GL", "WHENMODIFIED": "10/01/2026 09:00:00", "CREATEDBY": "system"},
            "lines": [
                {"RECORDNO": "9001", "BATCHNO": "5001", "LINE_NO": "1", "ACCOUNTNO": "63501", "ACCOUNTTITLE": "? Ask My Accountant", "TR_TYPE": "1",
                 "TRX_AMOUNT": "3000.00", "AMOUNT": "3000.00", "LOCATION": "15000", "LOCATIONNAME": "Greens Escondido", "DEPARTMENT": "4100",
                 "DESCRIPTION": "DDA Withdrawal", "CURRENCY": "USD", "BASECURR": "USD", "CLEARED": "F"},
                {"RECORDNO": "9002", "BATCHNO": "5001", "LINE_NO": "2", "ACCOUNTNO": "11000", "ACCOUNTTITLE": "Chase Checking", "TR_TYPE": "-1",
                 "TRX_AMOUNT": "3000.00", "AMOUNT": "3000.00", "LOCATION": "15000", "DESCRIPTION": "DDA Withdrawal", "CURRENCY": "USD",
                 "BASECURR": "USD", "CLEARED": "F"},
            ]},
            "5002": {
            "head": {"RECORDNO": "5002", "BATCHNO": "1293973", "JOURNAL": "IA", "BATCH_DATE": "09/30/2026", "BATCH_TITLE": "ZELLE", "STATE": "Posted",
                     "MODULE": "2.GL", "WHENMODIFIED": "10/01/2026 09:00:00"},
            "lines": [
                {"RECORDNO": "9101", "BATCHNO": "5002", "LINE_NO": "1", "ACCOUNTNO": "63501", "TR_TYPE": "-1", "TRX_AMOUNT": "2000.00", "LOCATION": "15000"},
                {"RECORDNO": "9102", "BATCHNO": "5002", "LINE_NO": "2", "ACCOUNTNO": "11050", "TR_TYPE": "1", "TRX_AMOUNT": "2000.00", "LOCATION": "15000"},
            ]}}

    @staticmethod
    def _ok(inner: str) -> str:
        return ("<response><control><status>success</status></control><operation><authentication><status>success</status></authentication>"
                f"<result><status>success</status>{inner}</result></operation></response>")

    @staticmethod
    def _data(obj: str, rows: list) -> str:
        body = "".join(f"<{obj.lower()}>" + "".join(f"<{k}>{v}</{k}>" for k, v in r.items()) + f"</{obj.lower()}>" for r in rows)
        return f'<data listtype="{obj}" count="{len(rows)}" totalcount="{len(rows)}" numremaining="0" resultId="">{body}</data>'

    def __call__(self, url, body):
        import re as _re
        fn = _re.search(r'<function controlid="[^"]+">(.*)</function>', body, _re.S).group(1)
        self.calls.append(fn)
        if fn == "<getAPISession/>":
            return httpx.Response(200, text=self.SESSION)
        if fn.startswith("<readByQuery><object>GLENTRY</object>"):
            m = _re.search(r"RECORDNO = '(\d+)'", fn)
            if m:
                rows = [{"RECORDNO": ln["RECORDNO"], "BATCHNO": ln["BATCHNO"]} for b in self.batches.values() for ln in b["lines"] if ln["RECORDNO"] == m.group(1)]
                return httpx.Response(200, text=self._ok(self._data("GLENTRY", rows)))
            key = _re.search(r"BATCHNO = '(\d+)'", fn).group(1)
            return httpx.Response(200, text=self._ok(self._data("GLENTRY", self.batches[key]["lines"])))
        if fn.startswith("<readByQuery><object>GLBATCH</object>"):
            key = _re.search(r"RECORDNO = '(\d+)'", fn).group(1)
            return httpx.Response(200, text=self._ok(self._data("GLBATCH", [self.batches[key]["head"]] if key in self.batches else [])))
        if fn.startswith("<update><GLBATCH>"):
            if self.fail_update and (not getattr(self, "fail_only", "") or f"<RECORDNO>{self.fail_only}</RECORDNO>" in fn.split("<ENTRIES>")[0]):
                return httpx.Response(200, text=("<response><control><status>success</status></control><operation><authentication><status>success</status>"
                                                 f"</authentication><result><status>failure</status><errormessage><error><description2>{self.fail_update}</description2>"
                                                 "</error></errormessage></result></operation></response>"))
            key = _re.search(r"<RECORDNO>(\d+)</RECORDNO>", fn).group(1)
            if not self.ignore_update:
                b = self.batches[key]
                new = []
                for n, g in enumerate(_re.findall(r"<GLENTRY>(.*?)</GLENTRY>", fn), start=1):
                    fields = dict(_re.findall(r"<(\w+)>([^<]*)</\1>", g))
                    new.append({"RECORDNO": str(9900 + n), "BATCHNO": key, "LINE_NO": str(n), **fields,
                                **({"RECORDNO": str(9900 + n)} if self.renumber else {})})
                source = _re.search(r"<BASELOCATION_NO>(\d+)</BASELOCATION_NO>", fn)
                if source and self.inter_entity:      # Intacct's own due-to / due-from lines
                    s = source.group(1)
                    for x in [x for x in new if x["LOCATION"][:2] != s[:2]]:
                        back = "-1" if x["TR_TYPE"] == "1" else "1"
                        for acct, tr, loc in (("21503", back, x["LOCATION"]), ("13517", x["TR_TYPE"], s)):
                            new.append({"RECORDNO": str(9950 + len(new)), "BATCHNO": key, "LINE_NO": str(len(new) + 1), "ACCOUNTNO": acct,
                                        "TR_TYPE": tr, "TRX_AMOUNT": x["TRX_AMOUNT"], "LOCATION": loc, "IETYPE": "1", "DESCRIPTION": f"Inter-entity due {'to' if tr == back else 'from'}: {s}"})
                b["lines"] = new
                b["head"]["WHENMODIFIED"] = "10/23/2026 12:00:00"
            return httpx.Response(200, text=self._ok(f"<data><glbatch><RECORDNO>{key}</RECORDNO></glbatch></data>"))
        if fn.startswith("<readByQuery><object>CCTRANSACTION</object>"):
            m = _re.search(r"(PRBATCHKEY|RECORDNO) = '(\d+)'", fn)
            rows = [c["head"] for c in self.cards.values() if c["head"].get(m.group(1)) == m.group(2)]
            return httpx.Response(200, text=self._ok(self._data("CCTRANSACTION", rows)))
        if fn.startswith("<readByQuery><object>CCTRANSACTIONENTRY</object>"):
            one = _re.search(r"RECORDNO = '(\d+)'", fn)
            if one:
                rows = [ln for c in self.cards.values() for ln in c["lines"] if ln["RECORDNO"] == one.group(1)]
                return httpx.Response(200, text=self._ok(self._data("CCTRANSACTIONENTRY", rows)))
            key = _re.search(r"RECORDKEY = '(\d+)'", fn).group(1)
            return httpx.Response(200, text=self._ok(self._data("CCTRANSACTIONENTRY", self.cards[key]["lines"])))
        if fn.startswith("<update><CCTRANSACTION>"):
            # Intacct's real answer (12/23/2026, entry 4417).
            return httpx.Response(200, text=("<response><control><status>success</status></control><operation><authentication><status>success</status>"
                                             "</authentication><result><status>failure</status><errormessage><error><description2>API operation "
                                             "'UPDATE' cannot be performed on objects of type cctransaction</description2>"
                                             "</error></errormessage></result></operation></response>"))
        if fn.startswith("<update_cctransaction "):
            key = _re.search(r'key="(\d+)"', fn).group(1)
            c = self.cards[key]
            back = {"GLACCOUNTNO": "ACCOUNTNO", "PAYMENTAMOUNT": "TRX_AMOUNT"}
            for num, item in _re.findall(r'<updateccpayitem line_num="(\d+)">(.*?)</updateccpayitem>', fn):
                old_line = c["lines"][int(num) - 1]
                for k, v in _re.findall(r"<(\w+)>([^<]*)</\1>", item):
                    old_line[back.get(k.upper(), k.upper())] = v
            # Intacct makes the summary again from the card lines.
            for gl in self.batches["5001"]["lines"]:
                if gl["LINE_NO"] == "1":
                    gl["ACCOUNTNO"] = c["lines"][0]["ACCOUNTNO"]
            return httpx.Response(200, text=self._ok(f"<data><cctransaction><RECORDNO>{key}</RECORDNO></cctransaction></data>"))
        raise AssertionError(f"unexpected Intacct call: {fn[:80]}")

    def card_summary(self):
        """Entry 5001 as a credit card Batch Summary Entry (Cash Management),
        made from card transaction 801 (entries 4520 / IA-911841, 12/17/2026)."""
        self.batches["5001"]["head"].update({"MODULE": "11.CM", "PRBATCHKEY": "777", "PRBATCHRECTYPE": "cq"})
        self.cards["801"] = {
            "head": {"RECORDNO": "801", "RECORDID": "AMZ-1", "PRBATCHKEY": "777", "WHENCREATED": "09/30/2026", "STATE": "Posted",
                     "FINANCIALENTITY": "22204", "DESCRIPTION": "Amazon"},
            "lines": [
                {"RECORDNO": "8011", "RECORDKEY": "801", "LINE_NO": "1", "ACCOUNTNO": "63501", "ACCOUNTTITLE": "? Ask My Accountant",
                 "TRX_AMOUNT": "3000.00", "AMOUNT": "3000.00", "LOCATIONID": "15000", "DEPARTMENTID": "4100", "DESCRIPTION": "Knee brace"},
                {"RECORDNO": "8012", "RECORDKEY": "801", "LINE_NO": "2", "ACCOUNTNO": "61000", "TRX_AMOUNT": "20.00", "AMOUNT": "20.00",
                 "LOCATIONID": "15000", "DEPARTMENTID": "4100", "DESCRIPTION": "Tape"},
            ]}

    def updates(self):
        return [c for c in self.calls if c.startswith("<update>") or c.startswith("<update_cctransaction ")]

    def creates(self):
        return [c for c in self.calls if c.startswith("<create>")]


class EditOriginalTests(_Base):
    """The push edits the ORIGINAL entry (Neil, 23 Oct), one preview at a
    time, never more lines than AMA_PUSH_BATCH_LIMIT, logged before and after.
    Intacct is FakeIntacct behind intacct_client's own poster hook."""

    def setUp(self):
        super().setUp()
        assumptions.AMA_RECLASS_MODE = "edit_original"
        assumptions.AMA_PUSH_BATCH_LIMIT = 1
        assumptions.AMA_BOOKS_CLOSED_THROUGH = ""
        assumptions.AMA_CLOSED_PERIOD_ONLY = True
        assumptions.AMA_EDIT_CARD = True
        self._env = {k: os.environ.get(k) for k in intacct_client.REQUIRED_ENV}
        for k in intacct_client.REQUIRED_ENV:
            os.environ[k] = f"{k.lower()}-value"
        self.fake = FakeIntacct()
        intacct_client._default_post = self.fake
        intacct_client.configured = lambda: True
        for line in self.lines:
            line["intacct_record_no"] = {"L1": "9001", "L1b": "9002", "L2": "9101", "L2b": "9102"}.get(line["line_id"], "")

    def tearDown(self):
        for k, v in self._env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        super().tearDown()

    def _propose(self, line_id="L1", **kw):
        _as(ANSWER)
        b = body(line_id) if line_id == "L1" else body(line_id, amount=-2000.0, entry="IA-1293973")
        r = self.client.post("/accounting/ask/lines/reclass", json={**b, "toAccount": "61000", **kw})
        self.assertEqual(r.status_code, 200, r.text)
        _as(BOOK)
        return r.json()

    def _log(self):
        db = database.SessionLocal()
        try:
            return [(x.outcome, x.mode, x.entry_key, x.before, x.sent, x.sent_xml, x.after, x.response, x.by)
                    for x in db.query(models.AccountingAmaPushLog).order_by(models.AccountingAmaPushLog.at).all()]
        finally:
            db.close()

    def _review(self, rid):
        db = database.SessionLocal()
        try:
            return db.query(models.AccountingAmaLineReview).filter(models.AccountingAmaLineReview.id == rid).first()
        finally:
            db.close()

    def test_each_line_goes_back_with_its_own_record_number(self):
        # Neil, 12/17/2026 (entry 92764): Intacct refused to DELETE a reconciled
        # line - the lines are updated in place, each by its own RECORDNO.
        assumptions.AMA_PUSH_TO_INTACCT = True
        rv = self._propose()
        pv = self.client.post("/accounting/ask/reviews/preview", json={"ids": [rv["id"]]}).json()
        self.assertEqual(pv["entries"][0]["update"]["lineRecords"], ["9001", "9002"])
        r = self.client.post("/accounting/ask/reviews/push", json={"previewId": pv["previewId"], "ids": [rv["id"]]})
        self.assertEqual(r.json()["results"][0]["outcome"], "edited", r.text)
        sent = self.fake.updates()[0]
        self.assertIn("<GLENTRY><RECORDNO>9001</RECORDNO><ACCOUNTNO>61000</ACCOUNTNO>", sent)
        self.assertIn("<GLENTRY><RECORDNO>9002</RECORDNO><ACCOUNTNO>11000</ACCOUNTNO>", sent)
        self.assertEqual([x["RECORDNO"] for x in self.fake.batches["5001"]["lines"]], ["9001", "9002"])

    def test_line_record_numbers_can_be_switched_off(self):
        assumptions.AMA_PUSH_TO_INTACCT = True
        assumptions.AMA_KEEP_LINE_IDS = False
        try:
            rv = self._propose()
            pv = self.client.post("/accounting/ask/reviews/preview", json={"ids": [rv["id"]]}).json()
            self.assertNotIn("lineRecords", pv["entries"][0]["update"])
            self.assertNotIn("<GLENTRY><RECORDNO>", intacct_client.glbatch_update_xml(pv["entries"][0]["update"]))
        finally:
            assumptions.AMA_KEEP_LINE_IDS = True

    def test_preview_shows_exactly_what_the_push_sends_and_the_original_is_edited(self):
        assumptions.AMA_PUSH_TO_INTACCT = True
        rv = self._propose(partyKind="vendor", partyId="V05126", partyName="Home Depot")
        p = self.client.post("/accounting/ask/reviews/preview", json={"ids": [rv["id"]]})
        self.assertEqual(p.status_code, 200, p.text)
        pv = p.json()
        self.assertTrue(pv["ok"] and pv["previewId"] and pv["live"])
        self.assertEqual((pv["source"], pv["limit"]), ("intacct", 1))
        entry = pv["entries"][0]
        self.assertEqual((entry["key"], entry["entryNo"], entry["lineCount"], entry["problems"]), ("5001", "1294340", 2, []))
        ch = entry["changes"][0]
        self.assertEqual((ch["lineNo"], ch["accountBefore"], ch["accountAfter"], ch["vendorBefore"], ch["vendorAfter"], ch["amount"]),
                         ("1", "63501", "61000", "", "V05126", 3000.0))
        self.assertEqual(self.fake.updates(), [])                       # a preview never writes

        r = self.client.post("/accounting/ask/reviews/push", json={"previewId": pv["previewId"], "ids": [rv["id"]]})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["results"][0]["outcome"], "edited")
        # The ORIGINAL entry was updated - one update of record 5001, no new entry.
        self.assertEqual(len(self.fake.updates()), 1)
        self.assertEqual(self.fake.creates(), [])
        sent = self.fake.updates()[0]
        self.assertTrue(sent.startswith("<update><GLBATCH><RECORDNO>5001</RECORDNO>"))
        self.assertEqual(sent, intacct_client.glbatch_update_xml(entry["update"]))   # what was previewed is what was sent
        self.assertIn("<ACCOUNTNO>61000</ACCOUNTNO>", sent)
        self.assertIn("<VENDORID>V05126</VENDORID>", sent)
        self.assertIn("<ACCOUNTNO>11000</ACCOUNTNO>", sent)               # the other line goes back as it was
        self.assertEqual(sent.count("<TRX_AMOUNT>3000.00</TRX_AMOUNT>"), 2)
        self.assertIn("<HISTORY_COMMENT>Nexus AMA: R-", sent)
        self.assertNotIn("Approved in Nexus", sent)
        lines = self.fake.batches["5001"]["lines"]
        self.assertEqual([(x["ACCOUNTNO"], x["TR_TYPE"], x["TRX_AMOUNT"]) for x in lines], [("61000", "1", "3000.00"), ("11000", "-1", "3000.00")])
        # Logged before and after, with what Intacct answered.
        (outcome, mode, key, before, sent_upd, xml, after, response, by), = self._log()
        self.assertEqual((outcome, mode, key, by, response), ("edited", "live", "5001", BOOK, "5001"))
        self.assertEqual(before["lines"][0]["accountNo"], "63501")
        self.assertEqual(after["lines"][0]["accountNo"], "61000")
        self.assertEqual((sent_upd, xml), (entry["update"], sent))
        out = self._review(rv["id"])
        self.assertEqual((out.reclass_status, out.push_mode, out.intacct_ref, out.approved_by), ("Pushed", "edit", "5001", BOOK))
        self.assertEqual(self._row(self._items(), "L1")["status"], "Resolved")
        # The log reads back for a bookkeeper only.
        self.assertEqual(self.client.get(f"/accounting/ask/push-log?review={rv['id']}").json()["log"][0]["outcome"], "edited")
        _as(ANSWER)
        self.assertEqual(self.client.get("/accounting/ask/push-log").status_code, 403)

    # Neil, 12/22/2026: "When the journal entry opens it should be editable
    # also there" - the line and the entry read ONE set of changes, and a saved
    # change can be taken back before it is pushed.
    def test_an_entrys_changes_and_what_its_pushed_lines_held(self):
        assumptions.AMA_PUSH_TO_INTACCT = True
        url = f"/accounting/ask/entries/{ENTRY_A}/changes"
        _as(ANSWER)
        self.assertEqual(self.client.get(url).json(), {"changes": [], "mayStage": False})
        rv = self._propose(newMemo="Laborers paid in cash")
        got = self.client.get(url).json()["changes"]
        self.assertEqual([(c["id"], c["lineId"], c["status"], c["toAccount"], c["newMemo"], c["before"]) for c in got],
                         [(rv["id"], "L1", "Awaiting Bookkeeper", "61000", "Laborers paid in cash", {})])
        self.assertFalse(self.client.get(url).json()["mayStage"])       # a bookkeeper, but Accounting at Viewer
        self._push_one(rv)
        after = self.client.get(url).json()["changes"][0]
        self.assertEqual((after["status"], after["before"]["account"]["id"]), ("Pushed", "63501"))
        _as(LIMITED)                                                    # entity 56000 only: nothing of 15000's
        self.assertEqual(self.client.get(url).json()["changes"], [])
        self.assertEqual(self.client.get("/accounting/ask/entries/nope/changes").status_code, 400)

    def test_a_saved_change_can_be_taken_back_before_it_is_pushed(self):
        rv = self._propose(newMemo="Wrong words", fields={"vendor": {"id": "V05126", "name": "Home Depot"}})
        url = f"/accounting/ask/reviews/{rv['id']}/withdraw"
        _as(ANSWER)                                                     # with the bookkeeper now: not the proposer's to change
        self.assertEqual(self.client.post(url).status_code, 403)
        self.assertTrue(any(t.startswith("AMA Change Awaiting Bookkeeper") for t in self._bells(BOOK)))
        _as(BOOK)
        r = self.client.post(url)
        self.assertEqual(r.status_code, 200, r.text)
        out = r.json()
        self.assertEqual((out["status"], out["toAccount"], out["newMemo"], out["fields"]), ("", "", "", {}))
        self.assertEqual(out["history"][-1]["event"], "Taken back before it was pushed")
        self.assertEqual(self.client.post(url).status_code, 409)        # nothing left to take back
        self.assertEqual(self.client.post("/accounting/ask/reviews/preview", json={"ids": [rv["id"]]}).status_code, 409)
        self.assertEqual(self.fake.updates(), [])
        # The line may be changed again, and sent back it is the proposer's to take back.
        again = self._propose()
        self.client.post(f"/accounting/ask/reviews/{again['id']}/send-back", json={"note": "Not repairs"})
        _as(ANSWER)
        self.assertEqual(self.client.post(url).json()["status"], "")

    def test_a_pushed_change_is_never_taken_back(self):
        assumptions.AMA_PUSH_TO_INTACCT = True
        rv = self._propose()
        self._push_one(rv)
        self.assertEqual(self.client.post(f"/accounting/ask/reviews/{rv['id']}/withdraw").status_code, 409)

    # Neil, 12/02/2026: "the memo would be able to go back to Intacct" - the
    # Nexus Note never does. A new memo rides the same review and push.
    def _push_one(self, rv):
        pv = self.client.post("/accounting/ask/reviews/preview", json={"ids": [rv["id"]]}).json()
        self.assertTrue(pv["ok"], pv)
        r = self.client.post("/accounting/ask/reviews/push", json={"previewId": pv["previewId"], "ids": [rv["id"]]})
        self.assertEqual(r.status_code, 200, r.text)
        return pv["entries"][0], r.json()

    def test_a_new_memo_goes_to_the_original_line_with_the_gl(self):
        assumptions.AMA_PUSH_TO_INTACCT = True
        rv = self._propose(newMemo="Laborers paid in cash", memo="Asked Vinod first")
        self.assertEqual(rv["newMemo"], "Laborers paid in cash")
        entry, res = self._push_one(rv)
        ch = entry["changes"][0]
        self.assertEqual((ch["memoBefore"], ch["memoAfter"], ch["accountAfter"]), ("DDA Withdrawal", "Laborers paid in cash", "61000"))
        self.assertEqual(res["results"][0]["outcome"], "edited")
        sent = self.fake.updates()[0]
        self.assertEqual(sent.count("<DESCRIPTION>Laborers paid in cash</DESCRIPTION>"), 1)
        self.assertEqual(sent.count("<DESCRIPTION>DDA Withdrawal</DESCRIPTION>"), 1)   # the other line's memo as it was
        self.assertNotIn("Asked Vinod first", sent)                                     # the reclass memo never reaches the original
        lines = self.fake.batches["5001"]["lines"]
        self.assertEqual([(x["ACCOUNTNO"], x["DESCRIPTION"]) for x in lines], [("61000", "Laborers paid in cash"), ("11000", "DDA Withdrawal")])
        self.assertEqual(self._row(self._items(), "L1")["status"], "Resolved")

    def test_a_memo_alone_keeps_the_account_and_the_line_open(self):
        assumptions.AMA_PUSH_TO_INTACCT = True
        _as(ANSWER)
        r = self.client.post("/accounting/ask/lines/reclass", json={**body("L1"), "newMemo": "Zelle to the plumber"})
        self.assertEqual(r.status_code, 200, r.text)
        rv = r.json()
        self.assertEqual((rv["toAccount"], rv["status"]), ("", "Awaiting Bookkeeper"))
        _as(BOOK)
        entry, res = self._push_one(rv)
        ch = entry["changes"][0]
        self.assertEqual((ch["accountBefore"], ch["accountAfter"], ch["memoAfter"]), ("63501", "63501", "Zelle to the plumber"))
        self.assertEqual(res["results"][0]["outcome"], "edited")
        lines = self.fake.batches["5001"]["lines"]
        self.assertEqual([(x["ACCOUNTNO"], x["TRX_AMOUNT"], x["DESCRIPTION"]) for x in lines],
                         [("63501", "3000.00", "Zelle to the plumber"), ("11000", "3000.00", "DDA Withdrawal")])
        self.assertEqual(self._review(rv["id"]).reclass_status, "Pushed")
        self.assertEqual(self._row(self._items(), "L1")["status"], "Open")              # still on the AMA account
        # ... and the line can still be reclassed afterwards, with a fresh reference.
        again = self._propose()
        self.assertEqual((again["status"], again["toAccount"], again["newMemo"]), ("Awaiting Bookkeeper", "61000", ""))
        self.assertNotEqual(again["reclassRef"], rv["reclassRef"])

    # Urmi, 12/25/2026 (IA-1311494): a memo on an amortization entry was held
    # for the two links Intacct keeps on its header.
    LINKS = {"RPESENTRY": "4417", "RPESENTRYGLBATCH": "4417"}

    def _memo_on_a_scheduled_entry(self, **kw):
        assumptions.AMA_PUSH_TO_INTACCT = True
        self.fake.batches["5001"]["head"].update(self.LINKS)
        _as(ANSWER)
        r = self.client.post("/accounting/ask/lines/reclass", json={**body("L1"), "newMemo": "12/2026", **kw})
        self.assertEqual(r.status_code, 200, r.text)
        _as(BOOK)
        return r.json()

    def test_a_memo_alone_goes_to_an_entry_linked_to_a_schedule(self):
        rv = self._memo_on_a_scheduled_entry()
        _entry, res = self._push_one(rv)
        self.assertEqual(res["results"][0]["outcome"], "edited", res)
        sent = self.fake.updates()[0]
        self.assertNotIn("RPESENTRY", sent)                                             # never written by Nexus
        self.assertIn("<GLENTRY><RECORDNO>9001</RECORDNO>", sent)                        # changed in place
        self.assertEqual(self.fake.batches["5001"]["lines"][0]["DESCRIPTION"], "12/2026")
        self.assertEqual(self._log()[0][6]["links"], self.LINKS)                         # read back as they were

    def test_any_other_change_on_a_scheduled_entry_is_held(self):
        for kw in ({"toAccount": "61000"}, {"fields": {"vendor": {"id": "V01812", "name": "Greens Global, Inc."}}}):
            rv = self._memo_on_a_scheduled_entry(**kw)
            pv = self.client.post("/accounting/ask/reviews/preview", json={"ids": [rv["id"]]}).json()
            self.assertFalse(pv["ok"], kw)
            self.assertIn("Nexus can change only the memo", " ".join(pv["entries"][0]["problems"]))
            self.client.post(f"/accounting/ask/reviews/{rv['id']}/withdraw")
        # A header field Nexus does not know still holds a memo.
        self.fake.batches["5001"]["head"]["GLDIMFUND"] = "F-1"
        rv = self._memo_on_a_scheduled_entry()
        said = " ".join(self.client.post("/accounting/ask/reviews/preview", json={"ids": [rv["id"]]}).json()["entries"][0]["problems"])
        self.assertIn("GLDIMFUND", said)
        self.assertNotIn("RPESENTRY", said)
        self.assertEqual(self.fake.updates(), [])

    def test_a_schedule_link_that_moved_is_never_called_pushed(self):
        rv = self._memo_on_a_scheduled_entry()
        fake = self.fake

        def drop_link(url, xml):                  # Intacct takes the update but loses a link
            out = fake(url, xml)
            if "<update><GLBATCH>" in xml:
                fake.batches["5001"]["head"].pop("RPESENTRY")
            return out
        intacct_client._default_post = drop_link
        r = self.client.post("/accounting/ask/reviews/push-now", json={"ids": [rv["id"]]})
        self.assertEqual(r.json()["results"][0]["outcome"], "unconfirmed", r.text)
        out = self._review(rv["id"])
        self.assertEqual(out.reclass_status, "Check In Intacct")
        self.assertIn("RPESENTRY was 4417, Intacct now reads (none)", out.push_error)

    def test_a_memo_change_is_refused_where_it_cannot_go(self):
        _as(ANSWER)
        post = lambda **kw: self.client.post("/accounting/ask/lines/reclass", json={**body("L1"), **kw})  # noqa: E731
        self.assertEqual(post().status_code, 400)                                        # neither a GL nor a memo
        self.assertEqual(post(fields={"location": {"id": "99999"}}).status_code, 400)      # not a location on the ledger
        self.assertEqual(post(fields={"location": {"id": "15000"}}).status_code, 400)      # where the line already is
        self.assertEqual(post(fields={"vendor": {"id": "<bad>"}}).status_code, 400)
        # Intacct's own "Ask my Accountant" item is "?" - a real ID, not a bad one.
        r = post(fields={"item": {"id": "?", "name": "Ask my Accountant"}})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["fields"]["item"]["id"], "?")
        assumptions.AMA_RECLASS_MODE = "new_entry"
        r = post(newMemo="x")
        self.assertEqual(r.status_code, 400)
        self.assertIn("new reclass entries", r.json()["detail"])

    # Neil, 12/02/2026: "We are unable to change the vendor ... all fields can be
    # edited and a proposed change can be reviewed by the accountant and then made."
    def test_a_vendor_alone_goes_to_the_line_and_nothing_else_moves(self):
        assumptions.AMA_PUSH_TO_INTACCT = True
        _as(ANSWER)
        r = self.client.post("/accounting/ask/lines/reclass", json={**body("L1"), "fields": {"vendor": {"id": "V01812", "name": "Greens Global, Inc."}}})
        self.assertEqual(r.status_code, 200, r.text)
        rv = r.json()
        self.assertEqual((rv["toAccount"], rv["fields"]["vendor"]["id"]), ("", "V01812"))
        _as(BOOK)
        entry, res = self._push_one(rv)
        ch = entry["changes"][0]
        self.assertEqual((ch["vendorBefore"], ch["vendorAfter"], ch["accountAfter"]), ("", "V01812", "63501"))
        self.assertEqual(res["results"][0]["outcome"], "edited")
        lines = self.fake.batches["5001"]["lines"]
        self.assertEqual([(x["ACCOUNTNO"], x.get("VENDORID", ""), x["TRX_AMOUNT"]) for x in lines], [("63501", "V01812", "3000.00"), ("11000", "", "3000.00")])
        self.assertEqual(self._row(self._items(), "L1")["status"], "Open")

    # Neil, 12/14/2026: "In ask my accountant we don't get the option to change the location".
    def test_a_location_alone_goes_to_the_line_and_nothing_else_moves(self):
        assumptions.AMA_PUSH_TO_INTACCT = True
        _as(ANSWER)
        # 15001 is a location of entity 15000: the entry still balances within each entity.
        r = self.client.post("/accounting/ask/lines/reclass", json={**body("L1"), "fields": {"location": {"id": "15001", "name": "typed"}}})
        self.assertEqual(r.status_code, 200, r.text)
        rv = r.json()
        self.assertEqual((rv["toAccount"], rv["fields"]["location"]), ("", {"id": "15001", "name": "Greens Escondido Storage"}))   # the ledger's name
        _as(BOOK)
        entry, res = self._push_one(rv)
        ch = entry["changes"][0]
        self.assertEqual([(f["kind"], f["before"], f["after"]) for f in ch["fields"]], [("location", "15000", "15001")])
        self.assertEqual(res["results"][0]["outcome"], "edited", res)
        lines = self.fake.batches["5001"]["lines"]
        self.assertEqual([(x["ACCOUNTNO"], x["LOCATION"], x["TRX_AMOUNT"]) for x in lines], [("63501", "15001", "3000.00"), ("11000", "15000", "3000.00")])

    # Entry 94919 (Charmi, 12/18/2026): Intacct refused a line moved into
    # another entity - "add the missing source entity". 12/24/2026: "they
    # should be also be able to be pushed" - the update names it.
    def _to_another_entity(self):
        assumptions.AMA_PUSH_TO_INTACCT = True
        _as(ANSWER)
        r = self.client.post("/accounting/ask/lines/reclass", json={**body("L1"), "toAccount": "61000", "fields": {"location": {"id": "56000"}}})
        self.assertEqual(r.status_code, 200, r.text)
        _as(BOOK)
        return r.json()

    def test_a_line_moved_into_another_entity_goes_as_an_inter_entity_entry(self):
        rv = self._to_another_entity()
        entry, res = self._push_one(rv)
        self.assertEqual(entry["update"]["sourceEntity"], "15000")
        self.assertEqual(res["results"][0]["outcome"], "edited", res)
        sent = self.fake.updates()[0]
        self.assertIn("<BASELOCATION_NO>15000</BASELOCATION_NO>", sent.split("<ENTRIES>")[0])
        self.assertEqual(sent.count("<GLENTRY>"), 2)                                      # Intacct makes the other two
        self.assertEqual([(x["ACCOUNTNO"], x["LOCATION"], x["TR_TYPE"]) for x in self.fake.batches["5001"]["lines"]],
                         [("61000", "56000", "1"), ("11000", "15000", "-1"), ("21503", "56000", "-1"), ("13517", "15000", "1")])
        self.assertEqual(self._review(rv["id"]).reclass_status, "Pushed")

    def test_an_entry_already_across_entities_is_pushed_again(self):
        # IA-1296478 (12/24/2026): refused twice, "A line carries IETYPE", for the lines Intacct itself had added.
        self._push_one(self._to_another_entity())
        self.assertEqual(len(self.fake.batches["5001"]["lines"]), 4)
        self.fake.batches["5001"]["head"]["BASELOCATION_NO"] = "15000"
        before = ama_review.fingerprint(intacct_client.reread_gl_batch("5001"))
        batch = intacct_client.reread_gl_batch("5001")
        self.assertEqual((len(batch["lines"]), [ln["accountNo"] for ln in batch["interEntity"]]), (2, ["21503", "13517"]))
        self.assertEqual((ama_review.entry_problems(batch, ""), ama_review.own_source(batch, {})), ([], "15000"))
        rv = {"id": "r", "reclassRef": "R-2", "accountNo": "61000", "toAccount": "62410", "amount": 3000, "fields": {}}
        up = ama_review.edit_update(batch, [(0, rv)], "me")
        self.assertEqual(ama_review.inter_entity(batch, up, {}), ("15000", []))
        up["sourceEntity"] = "15000"
        intacct_client.update_gl_batch(up)
        after = intacct_client.reread_gl_batch("5001")
        self.assertEqual(ama_review.verify_after(up, after, set(), {0: {"ACCOUNTNO"}}, {}), [])
        self.assertEqual([x["ACCOUNTNO"] for x in self.fake.batches["5001"]["lines"]], ["62410", "11000", "21503", "13517"])       # two of Intacct's, never four
        self.assertNotEqual(before, ama_review.fingerprint(after))

    def test_a_changed_line_with_a_new_number_is_no_alarm_when_the_banks_line_kept_its_own(self):
        def ln(rec, acct, cleared="F"):
            return {"recordNo": rec, "accountNo": acct, "cleared": cleared}
        before = {"transactionSource": "BANK", "lines": [ln("1", "11301", "T"), ln("2", "63501")]}
        after = {"lines": [ln("1", "11301", "T"), ln("9", "71601")]}
        moved, banks, ch = ama_review.records_moved, {"11301"}, {1: {"ACCOUNTNO"}}
        self.assertEqual(moved(before, after, ch, banks), [])                                       # IA-1273253 and ten more
        self.assertTrue(moved(before, after, ch, None))                                             # the chart did not answer
        self.assertTrue(moved(before, after, ch, {"22201"}))                                        # no line known to be the bank's
        self.assertTrue(moved(before, after, {}, banks))                                            # a line nobody changed
        self.assertTrue(moved(before, {"lines": [ln("8", "11301"), ln("2", "63501")]}, {0: set()}, banks))      # the bank's own line
        cleared = {**before, "lines": [ln("1", "11301", "T"), ln("2", "63501", "T")]}
        self.assertTrue(moved(cleared, after, ch, banks))                                           # a reconciled line

    def test_the_source_of_an_entry_across_entities(self):
        def own(*locs):
            return {"lines": [], "interEntity": [{"carry": {"LOCATION": x}} for x in locs]}
        up = {"57001": "57000", "30001": "30000", "32001": "32000"}
        self.assertEqual(ama_review.own_source(own("12000", "57001"), up), "12000")
        self.assertEqual(ama_review.own_source(own("30000", "32001"), up), "30000")
        self.assertEqual(ama_review.own_source(own("57001", "12000", "30001", "12000"), up), "12000")      # the one in every pair
        self.assertEqual(ama_review.own_source({**own("57000", "12000"), "sourceEntity": "57000"}, up), "57000")   # Intacct's own word first
        self.assertEqual(ama_review.own_source(own("57001", "99-1"), up), "")
        self.assertEqual(ama_review.own_source(own("57000", "12000"), up), "")                             # either, and nothing says which

    def test_push_now_sends_it_the_same_way(self):
        rv = self._to_another_entity()
        r = self.client.post("/accounting/ask/reviews/push-now", json={"ids": [rv["id"]]})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["results"][0]["outcome"], "edited", r.text)
        self.assertIn("<BASELOCATION_NO>15000</BASELOCATION_NO>", self.fake.updates()[0])

    def test_without_the_balancing_lines_it_is_never_called_pushed(self):
        self.fake.inter_entity = False
        rv = self._to_another_entity()
        r = self.client.post("/accounting/ask/reviews/push-now", json={"ids": [rv["id"]]})
        self.assertEqual(r.json()["results"][0]["outcome"], "unconfirmed", r.text)
        out = self._review(rv["id"])
        self.assertEqual(out.reclass_status, "Check In Intacct")
        self.assertIn("entity 15000 is 3,000.00 out, entity 56000 is 3,000.00 out", out.push_error)

    def test_a_move_inside_one_entity_names_no_source_entity(self):
        assumptions.AMA_PUSH_TO_INTACCT = True
        rv = self._propose(fields={"location": {"id": "15001"}})
        self._push_one(rv)
        self.assertNotIn("BASELOCATION_NO", self.fake.updates()[0])

    def test_intacct_refusing_across_entities_reads_plainly(self):
        assumptions.AMA_PUSH_TO_INTACCT = True
        rv = self._propose()
        raw = ("Journal entries typically require a source entity, or must be balanced across entities. If you're processing an "
               "inter-entity transaction, add the missing source entity.")
        self.fake.fail_update = raw
        pv = self.client.post("/accounting/ask/reviews/preview", json={"ids": [rv["id"]]}).json()
        self.client.post("/accounting/ask/reviews/push", json={"previewId": pv["previewId"], "ids": [rv["id"]]})
        out = self._review(rv["id"])
        self.assertIn("typically require", out.push_error)                                # kept as Intacct said it
        said = next(r for r in self.client.get("/accounting/ask/push-ready").json()["rows"] if r["id"] == rv["id"])["pushHelp"]
        self.assertIn("out of balance between two entities", said["what"])
        self.assertIn("inter-entity entry", said["fix"])
        self.assertIn("typically require", said["raw"])
        hist = self.client.get("/accounting/ask/push-history").json()["rows"][0]
        self.assertEqual(hist["help"], said)                                              # one rule, both screens
        log = self._log()[0]
        self.assertEqual(log[0], "failed")
        self.assertIn("typically require a source entity", log[7])                       # Intacct's own words stay in the log

    def test_a_location_is_only_one_the_person_can_read(self):
        _as(LIMITED)                                                                      # 56000 only
        r = self.client.post("/accounting/ask/lines/reclass", json={**body("L3", entity="56000", entry="IA-9"), "fields": {"location": {"id": "15000"}}})
        self.assertEqual(r.status_code, 400)
        self.assertIn("not a location you can move this line to", r.json()["detail"])

    def test_entity_balance_of_entry_94919(self):
        # 1,200.00 debit in 30000, credit in 30001 (a location of 30000) - the reclass moved the credit to 32001 (entity 32000).
        parents = {"30001": "30000", "30002": "30000", "32001": "32000"}
        batch = ama_review.ledger_entry({"entry": {"id": "E", "entry_no": "94919"}, "lines": [
            {"id": "a", "gl_code": "11455", "debit": 1200, "location": "30000"}, {"id": "b", "gl_code": "63501", "credit": 1200, "location": "30001"}]})
        rv = {"id": "r", "reclassRef": "R-1", "accountNo": "63501", "toAccount": "40212", "amount": -1200, "fields": {"location": {"id": "32001"}}}
        self.assertTrue(ama_review.moves_location(batch, [(1, rv)]))
        upd = ama_review.edit_update(batch, [(1, rv)], "me")
        self.assertEqual(ama_review.inter_entity(batch, upd, parents), ("30000", []))
        same = {**rv, "fields": {"location": {"id": "30002"}}}                              # another location of 30000: fine
        self.assertEqual(ama_review.inter_entity(batch, ama_review.edit_update(batch, [(1, same)], "me"), parents), ("", []))
        # A location whose entity cannot be told is left to Intacct, which refuses an unbalanced entry whole (12/23/2026).
        self.assertEqual(ama_review.inter_entity(batch, ama_review.edit_update(batch, [(1, same)], "me"), {}), ("", []))
        # No location moved: the entry goes back as Intacct already holds it, nothing to check.
        plain = {**rv, "fields": {}}
        self.assertFalse(ama_review.moves_location(batch, [(1, plain)]))
        self.assertEqual(ama_review.inter_entity(batch, ama_review.edit_update(batch, [(1, plain)], "me"), {}), ("", []))

    def test_an_entry_already_across_entities_is_held(self):
        # It carries Intacct's own inter-entity lines: moving a line again would double them up.
        batch = ama_review.ledger_entry({"entry": {"id": "E", "entry_no": "1"}, "lines": [
            {"id": "a", "gl_code": "61000", "debit": 5, "location": "56000"}, {"id": "b", "gl_code": "11000", "credit": 5, "location": "15000"},
            {"id": "c", "gl_code": "21503", "credit": 5, "location": "56000"}, {"id": "d", "gl_code": "13517", "debit": 5, "location": "15000"}]})
        rv = {"id": "r", "reclassRef": "R-1", "accountNo": "61000", "toAccount": "", "amount": 5, "fields": {"location": {"id": "15000"}}}
        source, why = ama_review.inter_entity(batch, ama_review.edit_update(batch, [(0, rv)], "me"), {})
        self.assertEqual((source, len(why)), ("", 1))
        self.assertIn("Make this change in Intacct", why[0])
        self.assertNotIn("\u2014", why[0])

    def test_a_location_may_change_only_when_asked(self):
        batch = ama_review.ledger_entry({"entry": {"id": "E", "entry_no": "1"}, "lines": [
            {"id": "a", "gl_code": "63501", "debit": 5, "location": "15000"}, {"id": "b", "gl_code": "11000", "credit": 5, "location": "15000"}]})
        rv = {"id": "r", "reclassRef": "R-1", "accountNo": "63501", "toAccount": "", "amount": 5, "fields": {"location": {"id": "56000"}}}
        upd = ama_review.edit_update(batch, [(0, rv)], "me")
        self.assertEqual([x["LOCATION"] for x in upd["lines"]], ["56000", "15000"])
        self.assertTrue(ama_review.amounts_unchanged(batch, upd, set(), ama_review.changed_fields_of([(0, rv)])))
        plain = {**rv, "fields": {}, "toAccount": "61000"}
        upd = ama_review.edit_update(batch, [(0, plain)], "me")
        upd["lines"][0]["LOCATION"] = "56000"                                             # not asked for: refused
        self.assertFalse(ama_review.amounts_unchanged(batch, upd, set(), ama_review.changed_fields_of([(0, plain)])))
        self.assertFalse(ama_review.amounts_unchanged(batch, upd))

    def test_every_field_of_the_line_can_change_together(self):
        assumptions.AMA_PUSH_TO_INTACCT = True
        rv = self._propose(newMemo="Plumber, unit 14", fields={
            "department": {"id": "4200"}, "employee": {"id": "E104", "name": "Ana Ruiz"}, "project": {"id": "P7"}, "item": {"id": "LOCK"},
            "customer": {"id": "C0012"}})
        entry, res = self._push_one(rv)
        ch = entry["changes"][0]
        self.assertEqual({f["kind"]: (f["before"], f["after"]) for f in ch["fields"]},
                         {"department": ("4100", "4200"), "employee": ("", "E104"), "project": ("", "P7"), "item": ("", "LOCK")})
        self.assertEqual(res["results"][0]["outcome"], "edited", res)
        ln = self.fake.batches["5001"]["lines"][0]
        self.assertEqual((ln["ACCOUNTNO"], ln["DEPARTMENT"], ln["EMPLOYEEID"], ln["CLASSID"], ln["ITEMID"], ln["CUSTOMERID"], ln["DESCRIPTION"]),
                         ("61000", "4200", "E104", "P7", "LOCK", "C0012", "Plumber, unit 14"))
        other = self.fake.batches["5001"]["lines"][1]
        self.assertNotIn("DEPARTMENT", other)                                             # the other line exactly as read
        self.assertEqual(self._row(self._items(), "L1")["status"], "Resolved")

    def test_a_field_that_does_not_read_back_is_flagged(self):
        assumptions.AMA_PUSH_TO_INTACCT = True
        rv = self._propose(fields={"department": {"id": "4200"}})
        fake = self.fake

        def keep_old_department(url, body):       # Intacct takes the update but keeps the old department
            out = fake(url, body)
            if "<update><GLBATCH>" in body:
                fake.batches["5001"]["lines"][0]["DEPARTMENT"] = "4100"
            return out
        intacct_client._default_post = keep_old_department
        pv = self.client.post("/accounting/ask/reviews/preview", json={"ids": [rv["id"]]}).json()
        r = self.client.post("/accounting/ask/reviews/push", json={"previewId": pv["previewId"], "ids": [rv["id"]]})
        self.assertEqual((r.status_code, r.json()["results"][0]["outcome"]), (200, "unconfirmed"), r.text)
        self.assertIn("kept Department 4100 on line 1 (4200 was sent)", r.json()["results"][0]["help"]["what"])
        self.assertEqual(self._review(rv["id"]).reclass_status, "Check In Intacct")

    def test_only_the_asked_fields_may_change(self):
        batch = ama_review.ledger_entry({"entry": {"id": "E", "entry_no": "1"}, "lines": [
            {"id": "a", "gl_code": "63501", "debit": 5, "description": "one", "department": "4100"},
            {"id": "b", "gl_code": "11000", "credit": 5, "description": "two", "department": "4100"}]})
        rv = {"id": "r", "reclassRef": "R-1", "accountNo": "63501", "toAccount": "", "amount": 5, "fields": {"department": {"id": "4200"}}}
        upd = ama_review.edit_update(batch, [(0, rv)], "me")
        changed = ama_review.changed_fields_of([(0, rv)])
        self.assertEqual([x["DEPARTMENT"] for x in upd["lines"]], ["4200", "4100"])
        self.assertTrue(ama_review.amounts_unchanged(batch, upd, set(), changed))
        upd["lines"][0]["VENDORID"] = "V9"                                                # not asked for: refused
        self.assertFalse(ama_review.amounts_unchanged(batch, upd, set(), changed))
        del upd["lines"][0]["VENDORID"]
        upd["lines"][1]["DEPARTMENT"] = "4200"                                            # another line: refused
        self.assertFalse(ama_review.amounts_unchanged(batch, upd, set(), changed))

    def test_only_the_asked_lines_memo_may_change(self):
        batch = ama_review.ledger_entry({"entry": {"id": "E", "entry_no": "1"}, "lines": [
            {"id": "a", "gl_code": "63501", "debit": 5, "description": "one"}, {"id": "b", "gl_code": "11000", "credit": 5, "description": "two"}]})
        rv = {"id": "r", "reclassRef": "R-1", "accountNo": "63501", "toAccount": "", "amount": 5, "newMemo": "new"}
        upd = ama_review.edit_update(batch, [(0, rv)], "me")
        self.assertEqual([x["DESCRIPTION"] for x in upd["lines"]], ["new", "two"])
        self.assertTrue(ama_review.amounts_unchanged(batch, upd, {0}))
        self.assertFalse(ama_review.amounts_unchanged(batch, upd))                       # not asked: refused
        upd["lines"][1]["DESCRIPTION"] = "changed"
        self.assertFalse(ama_review.amounts_unchanged(batch, upd, {0}))                  # another line's memo: refused

    def test_the_batch_limit_is_enforced_by_the_server(self):
        a, b = self._propose("L1"), self._propose("L2")
        both = [a["id"], b["id"]]
        r = self.client.post("/accounting/ask/reviews/preview", json={"ids": both})
        self.assertEqual(r.status_code, 400)
        self.assertIn("At most 1 line per push", r.json()["detail"])
        self.assertEqual(self.client.post("/accounting/ask/reviews/push", json={"previewId": "x", "ids": both}).status_code, 400)
        assumptions.AMA_PUSH_BATCH_LIMIT = 4                               # the team's next step
        assumptions.AMA_PUSH_TO_INTACCT = True
        pv = self.client.post("/accounting/ask/reviews/preview", json={"ids": both}).json()
        self.assertTrue(pv["ok"], pv)
        self.assertEqual(sorted(e["key"] for e in pv["entries"]), ["5001", "5002"])
        # Lowered again after the preview: the push is refused, whatever was previewed.
        assumptions.AMA_PUSH_BATCH_LIMIT = 1
        self.assertEqual(self.client.post("/accounting/ask/reviews/push", json={"previewId": pv["previewId"], "ids": both}).status_code, 400)
        self.assertEqual(self.fake.updates(), [])
        assumptions.AMA_PUSH_BATCH_LIMIT = 4
        r = self.client.post("/accounting/ask/reviews/push", json={"previewId": pv["previewId"], "ids": both})
        self.assertEqual([x["outcome"] for x in r.json()["results"]], ["edited", "edited"])
        self.assertEqual(len(self.fake.updates()), 2)

    def test_push_needs_its_own_fresh_preview(self):
        assumptions.AMA_PUSH_TO_INTACCT = True
        rv = self._propose()
        self.assertEqual(self.client.post("/accounting/ask/reviews/push", json={"ids": [rv["id"]]}).status_code, 428)
        self.assertEqual(self.client.post(f"/accounting/ask/reviews/{rv['id']}/push").status_code, 428)
        pv = self.client.post("/accounting/ask/reviews/preview", json={"ids": [rv["id"]]}).json()
        _as(BOOK2)                                                          # another bookkeeper cannot use it
        self.assertEqual(self.client.post("/accounting/ask/reviews/push", json={"previewId": pv["previewId"], "ids": [rv["id"]]}).status_code, 428)
        _as(BOOK)
        assumptions.AMA_PUSH_TO_INTACCT = False                             # the switch moved since the preview
        self.assertEqual(self.client.post("/accounting/ask/reviews/push", json={"previewId": pv["previewId"], "ids": [rv["id"]]}).status_code, 409)
        self.assertEqual(self.fake.updates(), [])

    def test_a_stale_entry_is_refused_and_nothing_is_sent(self):
        assumptions.AMA_PUSH_TO_INTACCT = True
        rv = self._propose()
        pv = self.client.post("/accounting/ask/reviews/preview", json={"ids": [rv["id"]]}).json()
        # Someone edits the entry in Intacct after the preview.
        self.fake.batches["5001"]["lines"][1]["DESCRIPTION"] = "Changed in Intacct"
        self.fake.batches["5001"]["head"]["WHENMODIFIED"] = "10/23/2026 08:00:00"
        r = self.client.post(f"/accounting/ask/reviews/{rv['id']}/push", json={"previewId": pv["previewId"]})
        self.assertEqual(r.status_code, 409)
        self.assertIn("changed in Intacct after it was previewed", r.json()["detail"])
        self.assertEqual(self.fake.updates(), [])
        self.assertEqual(self._log()[0][0], "stale")
        out = self._review(rv["id"])
        self.assertEqual(out.reclass_status, "Awaiting Bookkeeper")
        self.assertIn("since the preview", out.push_error)

    def test_a_failed_update_leaves_the_line_retryable(self):
        assumptions.AMA_PUSH_TO_INTACCT = True
        rv = self._propose()
        self.fake.fail_update = "The period is closed"
        pv = self.client.post("/accounting/ask/reviews/preview", json={"ids": [rv["id"]]}).json()
        r = self.client.post("/accounting/ask/reviews/push", json={"previewId": pv["previewId"], "ids": [rv["id"]]})
        self.assertEqual(r.status_code, 424)
        self.assertIn("period is closed", r.json()["detail"])
        out = self._review(rv["id"])
        self.assertEqual((out.reclass_status, out.approved_by), ("Awaiting Bookkeeper", ""))
        self.assertIn("period is closed", out.push_error)
        self.assertEqual(self._log()[0][0], "failed")
        self.assertEqual(self.fake.batches["5001"]["lines"][0]["ACCOUNTNO"], "63501")
        # The preview was used up; a fresh one goes through.
        self.assertEqual(self.client.post("/accounting/ask/reviews/push", json={"previewId": pv["previewId"], "ids": [rv["id"]]}).status_code, 409)
        self.fake.fail_update = ""
        pv = self.client.post("/accounting/ask/reviews/preview", json={"ids": [rv["id"]]}).json()
        r = self.client.post("/accounting/ask/reviews/push", json={"previewId": pv["previewId"], "ids": [rv["id"]]})
        self.assertEqual((r.status_code, self._review(rv["id"]).reclass_status), (200, "Pushed"))

    def test_an_update_that_does_not_read_back_is_flagged(self):
        assumptions.AMA_PUSH_TO_INTACCT = True
        self.fake.ignore_update = True
        rv = self._propose()
        pv = self.client.post("/accounting/ask/reviews/preview", json={"ids": [rv["id"]]}).json()
        r = self.client.post("/accounting/ask/reviews/push", json={"previewId": pv["previewId"], "ids": [rv["id"]]})
        self.assertEqual((r.status_code, r.json()["results"][0]["outcome"]), (200, "unconfirmed"), r.text)
        self.assertEqual(self._review(rv["id"]).reclass_status, "Check In Intacct")
        self.assertEqual(self._log()[0][0], "unconfirmed")
        # Nothing more is picked or sent on it until it is previewed again.
        _as(ANSWER)
        self.assertEqual(self.client.post("/accounting/ask/lines/reclass", json={**body(), "toAccount": "11050"}).status_code, 409)

    def test_the_push_switch_off_records_what_it_would_send(self):
        rv = self._propose()
        pv = self.client.post("/accounting/ask/reviews/preview", json={"ids": [rv["id"]]}).json()
        self.assertFalse(pv["live"])
        r = self.client.post("/accounting/ask/reviews/push", json={"previewId": pv["previewId"], "ids": [rv["id"]]})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertTrue(r.json()["dryRun"])
        self.assertEqual(self.fake.updates(), [])
        outcome, mode, _key, _b, sent, xml, _a, _r, _by = self._log()[0]
        self.assertEqual((outcome, mode, sent), ("dry_run", "dry_run", pv["entries"][0]["update"]))
        self.assertTrue(xml.startswith("<update><GLBATCH><RECORDNO>5001"))
        out = self._review(rv["id"])
        self.assertEqual(out.reclass_status, "Awaiting Bookkeeper")
        self.assertIn("Dry run", out.history[-1]["event"])

    def test_dry_run_without_intacct_reads_the_ledger_copy(self):
        intacct_client.configured = lambda: False
        intacct_client._default_post = lambda *a, **k: self.fail("Intacct must not be called")
        rv = self._propose()
        pv = self.client.post("/accounting/ask/reviews/preview", json={"ids": [rv["id"]]}).json()
        self.assertEqual((pv["ok"], pv["source"]), (True, "ledger"), pv)
        self.assertEqual(pv["entries"][0]["changes"][0]["accountAfter"], "61000")
        r = self.client.post("/accounting/ask/reviews/push", json={"previewId": pv["previewId"], "ids": [rv["id"]]})
        self.assertTrue(r.json()["dryRun"])
        assumptions.AMA_PUSH_TO_INTACCT = True                              # live needs Intacct set up
        self.assertEqual(self.client.post("/accounting/ask/reviews/preview", json={"ids": [rv["id"]]}).status_code, 503)

    def test_closed_period_cleared_lines_and_amount_drift_are_refused(self):
        assumptions.AMA_PUSH_TO_INTACCT = True
        rv = self._propose()
        assumptions.AMA_BOOKS_CLOSED_THROUGH = "2026-09-30"
        pv = self.client.post("/accounting/ask/reviews/preview", json={"ids": [rv["id"]]}).json()
        self.assertFalse(pv["ok"])
        self.assertIsNone(pv["previewId"])
        self.assertIn("closed period", " ".join(pv["entries"][0]["problems"]))
        assumptions.AMA_BOOKS_CLOSED_THROUGH = ""
        _as(EDITOR)                                                          # the AMA Settings date wins over the default
        self.assertEqual(self.client.put("/accounting/ask/settings", json={"closedThrough": "2026-12-31"}).status_code, 200)
        _as(BOOK)
        self.assertIn("closed period", " ".join(self.client.post("/accounting/ask/reviews/preview", json={"ids": [rv["id"]]}).json()["entries"][0]["problems"]))
        _as(EDITOR)
        self.client.put("/accounting/ask/settings", json={"closedThrough": ""})
        _as(BOOK)
        self.fake.batches["5001"]["lines"][1]["CLEARED"] = "Cleared"
        # Neil, 12/17/2026: the closed period is the main control - a
        # reconciled line is Intacct's to accept or refuse ...
        self.assertTrue(self.client.post("/accounting/ask/reviews/preview", json={"ids": [rv["id"]]}).json()["ok"])
        # ... and the older refusals come back with the switch off.
        assumptions.AMA_CLOSED_PERIOD_ONLY = False
        try:
            self.assertIn("reconciled", " ".join(self.client.post("/accounting/ask/reviews/preview", json={"ids": [rv["id"]]}).json()["entries"][0]["problems"]))
        finally:
            assumptions.AMA_CLOSED_PERIOD_ONLY = True
        self.fake.batches["5001"]["lines"][1]["CLEARED"] = "F"
        self.fake.batches["5001"]["lines"][0]["TRX_AMOUNT"] = "2999.00"
        self.assertIn("amount", " ".join(self.client.post("/accounting/ask/reviews/preview", json={"ids": [rv["id"]]}).json()["entries"][0]["problems"]))
        self.fake.batches["5001"]["lines"][0]["TRX_AMOUNT"] = "3000.00"
        self.fake.batches["5001"]["lines"][0]["GLDIMFUND"] = "F-1"        # a custom field Nexus does not send back
        self.assertIn("GLDIMFUND", " ".join(self.client.post("/accounting/ask/reviews/preview", json={"ids": [rv["id"]]}).json()["entries"][0]["problems"]))
        self.assertEqual(self.fake.updates(), [])

    def test_intacct_system_fields_pass_and_a_bank_made_entry_is_held(self):
        # 12/15/2026: entry 96704 as Intacct read it - journal settings, stamps
        # and SELECTFORPBE=false are Intacct's own; TRANSACTIONSOURCE=BANK holds it.
        assumptions.AMA_PUSH_TO_INTACCT = True
        assumptions.AMA_EDIT_BANK_SOURCE = False
        head, lines = self.fake.batches["5001"]["head"], self.fake.batches["5001"]["lines"]
        head.update({"JOURNAL_BILLABLE": "F", "JOURNAL_ENABLEREPORTING": "T", "MODIFIED": "12/09/2026 17:29:06",
                     "USERINFO.LOGINID": "vinod.bhole"})
        for ln in lines:
            ln.update({"USERNO": "19", "SELECTFORPBE": "false"})
        rv = self._propose()
        pv = self.client.post("/accounting/ask/reviews/preview", json={"ids": [rv["id"]]}).json()
        self.assertEqual(pv["entries"][0]["problems"], [])
        self.assertTrue(pv["ok"])
        lines[0]["SELECTFORPBE"] = "true"                                   # selected for project billing: not Nexus's to resend
        self.assertIn("SELECTFORPBE", " ".join(self.client.post("/accounting/ask/reviews/preview", json={"ids": [rv["id"]]}).json()["entries"][0]["problems"]))
        lines[0]["SELECTFORPBE"] = "false"
        head["TRANSACTIONSOURCE"] = "BANK"
        self.assertTrue(self.client.post("/accounting/ask/reviews/preview", json={"ids": [rv["id"]]}).json()["ok"])   # closed period only
        assumptions.AMA_CLOSED_PERIOD_ONLY = False
        pv = self.client.post("/accounting/ask/reviews/preview", json={"ids": [rv["id"]]}).json()
        self.assertFalse(pv["ok"])
        self.assertIn("bank transaction", " ".join(pv["entries"][0]["problems"]))
        self.assertEqual(self.fake.updates(), [])
        # Switched on, the push may try; lines that come back with new record
        # numbers (the fake makes new ones) are flagged, never marked Pushed.
        assumptions.AMA_EDIT_BANK_SOURCE = True
        self.fake.renumber = True
        try:
            pv = self.client.post("/accounting/ask/reviews/preview", json={"ids": [rv["id"]]}).json()
            self.assertTrue(pv["ok"], pv)
            r = self.client.post("/accounting/ask/reviews/push", json={"previewId": pv["previewId"], "ids": [rv["id"]]})
            self.assertEqual(len(self.fake.updates()), 1)
            # The change is in Intacct: a result, never an error the screen calls "Did not go through".
            self.assertEqual((r.status_code, r.json()["results"][0]["outcome"]), (200, "unconfirmed"), r.text)
            self.assertIn("Intacct renumbered a line", r.text)
            self.assertEqual(r.json()["review"]["status"], "Check In Intacct")
            self.assertTrue(r.json()["review"]["pushHelp"]["inIntacct"])
            self.assertEqual(self._review(rv["id"]).reclass_status, "Check In Intacct")
        finally:
            assumptions.AMA_EDIT_BANK_SOURCE = False
            assumptions.AMA_CLOSED_PERIOD_ONLY = True

    # Neil, 12/17/2026 (entries 4520 and IA-1311170): a credit card summary
    # entry is changed on its card transaction - every card line goes back as
    # read, only the matched line's account changes, and Intacct is read back.
    def test_a_card_summary_entry_is_changed_on_its_card_transaction(self):
        assumptions.AMA_PUSH_TO_INTACCT = True
        self.fake.card_summary()
        rv = self._propose()
        pv = self.client.post("/accounting/ask/reviews/preview", json={"ids": [rv["id"]]}).json()
        self.assertTrue(pv["ok"], pv)
        up = pv["entries"][0]["update"]
        self.assertEqual((up["kind"], up["recordNo"], up["changed"]), ("card", "801", [0]))
        self.assertEqual([(ln["GLACCOUNTNO"], ln["PAYMENTAMOUNT"]) for ln in up["lines"]], [("61000", "3000.00"), ("61000", "20.00")])
        r = self.client.post("/accounting/ask/reviews/push", json={"previewId": pv["previewId"], "ids": [rv["id"]]})
        self.assertEqual(r.status_code, 200, r.text)
        sent = self.fake.updates()
        self.assertEqual(len(sent), 1)
        # 12/23/2026: Intacct changes a card transaction only through the legacy
        # update_cctransaction, a line by its number - and only the changed line goes.
        self.assertTrue(sent[0].startswith('<update_cctransaction key="801"><updateccpayitems><updateccpayitem line_num="1">'), sent[0])
        self.assertIn("<glaccountno>61000</glaccountno>", sent[0])
        self.assertNotIn('line_num="2"', sent[0])                       # the other line is left as it is
        self.assertNotIn("Tape", sent[0])
        self.assertNotIn("GLBATCH", sent[0])
        self.assertEqual(self._review(rv["id"]).reclass_status, "Pushed")
        self.assertEqual(self._log()[-1][0], "edited")

    # Charmi, 12/23/2026: every charge of a combined card entry is pushed on its own.
    def _charge(self, line_id, amount, **kw):
        _as(ANSWER)
        r = self.client.post("/accounting/ask/lines/reclass", json={**body(line_id, amount=amount), "toAccount": "61000", **kw})
        self.assertEqual(r.status_code, 200, r.text)
        _as(BOOK)
        return r.json()

    def test_each_charge_of_a_combined_card_entry_is_changed_on_its_own_line(self):
        assumptions.AMA_PUSH_TO_INTACCT = True
        assumptions.AMA_PUSH_BATCH_LIMIT = 5
        self.fake.card_summary()
        lines = self.fake.cards["801"]["lines"]
        lines[0].update(TRX_AMOUNT="1500.00", AMOUNT="1500.00")
        lines[1].update(ACCOUNTNO="63501", TRX_AMOUNT="1500.00", AMOUNT="1500.00")      # two charges alike: told apart by number
        rv = self._charge("cc:8012", 1500.0)
        pv = self.client.post("/accounting/ask/reviews/preview", json={"ids": [rv["id"]]}).json()
        self.assertTrue(pv["ok"], pv)
        up = pv["entries"][0]["update"]
        self.assertEqual((up["kind"], up["recordNo"], up["changed"]), ("card", "801", [1]))
        r = self.client.post("/accounting/ask/reviews/push", json={"previewId": pv["previewId"], "ids": [rv["id"]]})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual([ln["ACCOUNTNO"] for ln in lines], ["63501", "61000"])
        self.assertEqual([ln["TRX_AMOUNT"] for ln in lines], ["1500.00", "1500.00"])
        self.assertEqual((self._review(rv["id"]).reclass_status, self._log()[-1][0]), ("Pushed", "edited"))
        # ... and Undo puts that charge, and only it, back.
        log = self.client.get("/accounting/ask/push-history").json()["rows"][0]
        self.assertTrue(log["mayUndo"], log)
        u = self.client.post(f"/accounting/ask/push-log/{log['id']}/undo")
        self.assertEqual(u.status_code, 200, u.text)
        ids = u.json()["reviewIds"]
        pv = self.client.post("/accounting/ask/reviews/preview", json={"ids": ids}).json()
        self.assertTrue(pv["ok"], pv)
        self.client.post("/accounting/ask/reviews/push", json={"previewId": pv["previewId"], "ids": ids})
        self.assertEqual([ln["ACCOUNTNO"] for ln in lines], ["63501", "63501"])

    # Charmi and Priyanka, 12/24/2026 (IA-1056361, 2249): the refusal says what
    # Intacct held about the charge, on every screen, and nothing is pushed.
    def test_a_charge_intacct_edits_only_partly_says_its_state(self):
        assumptions.AMA_PUSH_TO_INTACCT = True
        self.fake.card_summary()
        self.fake.cards["801"]["head"]["STATE"] = "Paid"
        rv = self._charge("cc:8011", 3000.0, fields={"department": {"id": "4300", "name": "Operations"}})
        real_call = self.fake.__class__.__call__

        def refuse(url, body):
            if "<update_cctransaction " not in body:
                return real_call(self.fake, url, body)
            return httpx.Response(200, text=("<response><control><status>success</status></control><operation><authentication><status>success</status>"
                                             "</authentication><result><status>failure</status><errormessage><error><description2>Field Department key on "
                                             "line 1 is one of many fields that cannot be changed in a partially editable transaction."
                                             "</description2></error></errormessage></result></operation></response>"))
        intacct_client._default_post = refuse
        res = self.client.post("/accounting/ask/reviews/push-now", json={"ids": [rv["id"]]}).json()["results"][0]
        self.assertEqual(res["outcome"], "failed", res)
        self.assertIn("Department on line 1 (4100 to 4300)", res["help"]["what"])
        self.assertIn("shows it as Paid", res["help"]["what"])
        ready = next(r for r in self.client.get("/accounting/ask/push-ready").json()["rows"] if r["id"] == rv["id"])
        self.assertEqual(ready["pushHelp"], res["help"])
        self.assertEqual(self.client.get("/accounting/ask/push-history").json()["rows"][0]["help"], res["help"])
        self.assertEqual(self.fake.cards["801"]["lines"][0]["ACCOUNTNO"], "63501")

    def test_a_charge_that_changed_moved_or_is_gone_is_refused(self):
        assumptions.AMA_PUSH_TO_INTACCT = True
        self.fake.card_summary()
        line = self.fake.cards["801"]["lines"][0]
        rv = self._charge("cc:8011", 3000.0)
        problems = lambda: " ".join(self.client.post("/accounting/ask/reviews/preview", json={"ids": [rv["id"]]}).json()["entries"][0]["problems"])  # noqa: E731
        line["TRX_AMOUNT"] = "2999.00"
        self.assertIn("amount", problems())
        line.update(TRX_AMOUNT="3000.00", LOCATIONID="56000")
        self.assertIn("on entity 56000", problems())
        line.update(LOCATIONID="15000", ACCOUNTNO="70000")
        self.assertIn("changed elsewhere", problems())
        line["RECORDNO"] = "8099"
        self.assertIn("no longer has this card charge", problems())
        self.assertEqual(self.fake.updates(), [])

    def test_a_part_of_a_bill_is_not_changed_from_nexus(self):
        _as(ANSWER)
        r = self.client.post("/accounting/ask/lines/reclass", json={**body("gd:1"), "toAccount": "61000"})
        self.assertEqual(r.status_code, 409, r.text)
        self.assertIn("make this change in Intacct", r.json()["detail"])

    def test_a_card_summary_line_that_matches_no_or_two_card_lines_is_refused(self):
        assumptions.AMA_PUSH_TO_INTACCT = True
        self.fake.card_summary()
        rv = self._propose()
        self.fake.cards["801"]["lines"][0]["TRX_AMOUNT"] = "2999.00"
        pv = self.client.post("/accounting/ask/reviews/preview", json={"ids": [rv["id"]]}).json()
        self.assertFalse(pv["ok"])
        self.assertIn("No credit card transaction line matches", " ".join(pv["entries"][0]["problems"]))
        self.fake.cards["801"]["lines"][0]["TRX_AMOUNT"] = "3000.00"
        self.fake.cards["801"]["lines"][1].update({"ACCOUNTNO": "63501", "TRX_AMOUNT": "3000.00"})
        pv = self.client.post("/accounting/ask/reviews/preview", json={"ids": [rv["id"]]}).json()
        self.assertIn("2 credit card lines match", " ".join(pv["entries"][0]["problems"]))
        self.fake.cards["801"]["lines"][1].update({"ACCOUNTNO": "61000", "TRX_AMOUNT": "20.00", "GLDIMFUND": "F-1"})
        pv = self.client.post("/accounting/ask/reviews/preview", json={"ids": [rv["id"]]}).json()
        self.assertIn("GLDIMFUND", " ".join(pv["entries"][0]["problems"]))
        del self.fake.cards["801"]["lines"][1]["GLDIMFUND"]
        assumptions.AMA_BOOKS_CLOSED_THROUGH = "2026-09-30"                  # the main control holds here too
        pv = self.client.post("/accounting/ask/reviews/preview", json={"ids": [rv["id"]]}).json()
        self.assertIn("closed period", " ".join(pv["entries"][0]["problems"]))
        self.assertEqual(self.fake.updates(), [])

    # Vinod, IA-1213711: a card credit and a charge of the same amount.
    def test_a_card_credit_is_pushed_on_the_credit_not_the_charge_of_the_same_amount(self):
        assumptions.AMA_PUSH_TO_INTACCT = True
        self.fake.card_summary()
        self.fake.batches["5002"]["head"].update({"MODULE": "11.CM", "PRBATCHKEY": "777"})
        lines = self.fake.cards["801"]["lines"]
        lines[0].update(TRX_AMOUNT="2000.00", AMOUNT="2000.00")
        lines[1].update(ACCOUNTNO="63501", TRX_AMOUNT="-2000.00", AMOUNT="-2000.00")
        rv = self._propose("L2")                                             # the ledger line is a 2,000.00 credit
        pv = self.client.post("/accounting/ask/reviews/preview", json={"ids": [rv["id"]]}).json()
        self.assertTrue(pv["ok"], pv)
        self.assertEqual(pv["entries"][0]["update"]["changed"], [1])
        r = self.client.post("/accounting/ask/reviews/push", json={"previewId": pv["previewId"], "ids": [rv["id"]]})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual([(ln["ACCOUNTNO"], ln["TRX_AMOUNT"]) for ln in lines], [("63501", "2000.00"), ("61000", "-2000.00")])
        self.assertNotIn('line_num="1"', self.fake.updates()[0])
        self.assertEqual(self._review(rv["id"]).reclass_status, "Pushed")

    # 12/21/2026 (entries 4520, 4358, 4496, 4524 on production): Intacct answers
    # DEPT, FINANCIALENTITY, ISTAX and TOTALEXPENSED on every card line, and
    # every card summary was refused for them.
    def _real_card_fields(self, card="801"):
        for ln in self.fake.cards[card]["lines"]:
            ln.update({"DEPT": ln.get("DEPARTMENTID", ""), "FINANCIALENTITY": self.fake.cards[card]["head"]["FINANCIALENTITY"],
                       "ISTAX": "false", "TOTALEXPENSED": ln["TRX_AMOUNT"]})

    def test_the_four_fields_intacct_keeps_on_a_card_line_do_not_block_a_push(self):
        assumptions.AMA_PUSH_TO_INTACCT = True
        self.fake.card_summary()
        self._real_card_fields()
        rv = self._propose()
        pv = self.client.post("/accounting/ask/reviews/preview", json={"ids": [rv["id"]]}).json()
        self.assertTrue(pv["ok"], pv)
        self.assertEqual(pv["entries"][0]["update"]["kept"][1], {"DEPT": "4100", "FINANCIALENTITY": "22204", "ISTAX": "false"})
        r = self.client.post("/accounting/ask/reviews/push", json={"previewId": pv["previewId"], "ids": [rv["id"]]})
        self.assertEqual(r.json()["results"][0]["outcome"], "edited", r.text)
        sent = self.fake.updates()[0]
        for f in ("DEPT", "FINANCIALENTITY", "ISTAX", "TOTALEXPENSED"):
            self.assertNotIn(f"<{f}>", sent)                         # never written - Intacct keeps them
        self.assertEqual(self.fake.cards["801"]["lines"][1]["DEPT"], "4100")
        self.assertEqual(self._review(rv["id"]).reclass_status, "Pushed")

    def test_the_four_card_fields_still_refuse_where_leaving_them_off_could_change_the_line(self):
        assumptions.AMA_PUSH_TO_INTACCT = True
        self.fake.card_summary()
        self._real_card_fields()
        rv = self._propose()
        line = self.fake.cards["801"]["lines"][1]
        for field, value in (("ISTAX", "true"), ("FINANCIALENTITY", "22999")):
            keep = line[field]
            line[field] = value
            pv = self.client.post("/accounting/ask/reviews/preview", json={"ids": [rv["id"]]}).json()
            self.assertIsNone(pv["previewId"])
            self.assertIn(f"{field} ({value})", " ".join(pv["entries"][0]["problems"]))
            line[field] = keep
        del line["DEPARTMENTID"]                                       # Intacct's copy with nothing written back
        pv = self.client.post("/accounting/ask/reviews/preview", json={"ids": [rv["id"]]}).json()
        self.assertIn("DEPT (4100)", " ".join(pv["entries"][0]["problems"]))
        self.assertEqual(self.fake.updates(), [])

    def test_only_the_card_transaction_being_changed_is_checked(self):
        assumptions.AMA_PUSH_TO_INTACCT = True
        self.fake.card_summary()
        self._real_card_fields()
        self.fake.cards["802"] = {"head": {**self.fake.cards["801"]["head"], "RECORDNO": "802", "RECORDID": "AMZ-2"},
                                  "lines": [{"RECORDNO": "8021", "RECORDKEY": "802", "LINE_NO": "1", "ACCOUNTNO": "61000", "TRX_AMOUNT": "5.00",
                                             "GLDIMFUND": "F-1"}]}
        rv = self._propose()
        pv = self.client.post("/accounting/ask/reviews/preview", json={"ids": [rv["id"]]}).json()
        self.assertTrue(pv["ok"], pv)
        self.assertEqual(pv["entries"][0]["update"]["recordNo"], "801")

    def test_a_card_line_whose_kept_fields_move_on_the_push_is_unconfirmed(self):
        assumptions.AMA_PUSH_TO_INTACCT = True
        self.fake.card_summary()
        self._real_card_fields()
        rv = self._propose()
        pv = self.client.post("/accounting/ask/reviews/preview", json={"ids": [rv["id"]]}).json()
        real_call = self.fake.__class__.__call__

        def moved(fake, url, body):
            out = real_call(fake, url, body)
            if "<update_cctransaction " in body:
                fake.cards["801"]["lines"][1]["DEPT"] = "9999"           # Intacct's copy moved, nothing sent asked it to
            return out
        intacct_client._default_post = lambda url, body: moved(self.fake, url, body)
        r = self.client.post("/accounting/ask/reviews/push", json={"previewId": pv["previewId"], "ids": [rv["id"]]})
        self.assertEqual((r.status_code, r.json()["results"][0]["outcome"]), (200, "unconfirmed"), r.text)
        self.assertIn("Line 2: DEPT was 4100, Intacct now reads 9999.", r.text)
        self.assertEqual(self._log()[-1][0], "unconfirmed")
        self.assertNotEqual(self._review(rv["id"]).reclass_status, "Pushed")

    # 12/21/2026: one held entry among the picks greyed Push out for all of them.
    def test_the_clean_picks_push_and_the_held_ones_stay_waiting(self):
        assumptions.AMA_PUSH_TO_INTACCT = True
        assumptions.AMA_PUSH_BATCH_LIMIT = 4
        a, b = self._propose("L1"), self._propose("L2")
        self.fake.batches["5002"]["lines"][1]["GLDIMFUND"] = "F-1"     # entry 5002 cannot be sent back whole
        pv = self.client.post("/accounting/ask/reviews/preview", json={"ids": [a["id"], b["id"]]}).json()
        self.assertFalse(pv["ok"])
        self.assertTrue(pv["previewId"])
        self.assertEqual((pv["pushIds"], pv["heldIds"]), ([a["id"]], [b["id"]]))
        # The preview is for the clean lines only.
        self.assertEqual(self.client.post("/accounting/ask/reviews/push", json={"previewId": pv["previewId"], "ids": [a["id"], b["id"]]}).status_code, 409)
        r = self.client.post("/accounting/ask/reviews/push", json={"previewId": pv["previewId"], "ids": pv["pushIds"]})
        self.assertEqual([(x["key"], x["outcome"]) for x in r.json()["results"]], [("5001", "edited")])
        self.assertEqual(len(self.fake.updates()), 1)
        self.assertEqual(self._review(a["id"]).reclass_status, "Pushed")
        self.assertNotEqual(self._review(b["id"]).reclass_status, "Pushed")

    # 12/22/2026: "Accounting service: entry not found" named no entry and
    # stopped all five picks. The entry the ledger no longer holds is held,
    # named, and the others still preview and push.
    def test_an_entry_the_ledger_no_longer_has_is_named_and_the_rest_still_push(self):
        assumptions.AMA_PUSH_TO_INTACCT = True
        assumptions.AMA_PUSH_BATCH_LIMIT = 4
        a, b = self._propose("L1"), self._propose("L2")
        real = accounting._acct_get

        async def gone(path, params):
            if path.endswith("/entry") and params.get("id") == b["entryId"]:
                raise accounting.UpstreamError(404, "Accounting service: entry not found")
            return await real(path, params)
        accounting._acct_get = gone
        try:
            pv = self.client.post("/accounting/ask/reviews/preview", json={"ids": [a["id"], b["id"]]})
            self.assertEqual(pv.status_code, 200, pv.text)
            pv = pv.json()
            self.assertEqual((pv["pushIds"], pv["heldIds"]), ([a["id"]], [b["id"]]))
            held = next(e for e in pv["entries"] if b["id"] in e["ids"])
            self.assertIn("Entry IA-1293973: the ledger no longer has this entry", held["problems"][0])
            r = self.client.post("/accounting/ask/reviews/push", json={"previewId": pv["previewId"], "ids": pv["pushIds"]})
            self.assertEqual([x["outcome"] for x in r.json()["results"]], ["edited"])
            self.assertEqual(self._review(a["id"]).reclass_status, "Pushed")
            self.assertNotEqual(self._review(b["id"]).reclass_status, "Pushed")
        finally:
            accounting._acct_get = real

    # 12/23/2026 (Urmi, IA-1272689): the ledger copy had not caught up, so
    # the entry is read from Intacct by its own number instead.
    def test_an_entry_the_ledger_no_longer_has_is_read_from_intacct(self):
        import copy
        assumptions.AMA_PUSH_TO_INTACCT = True
        b = copy.deepcopy(self.fake.batches.pop("5002"))
        b["head"]["RECORDNO"] = "1293973"
        for ln in b["lines"]:
            ln["BATCHNO"] = "1293973"
        self.fake.batches["1293973"] = b
        rv = self._propose("L2")
        real = accounting._acct_get

        async def gone(path, params):
            if path.endswith("/entry") and params.get("id") == rv["entryId"]:
                raise accounting.UpstreamError(404, "Accounting service: entry not found")
            return await real(path, params)
        accounting._acct_get = gone
        try:
            pv = self.client.post("/accounting/ask/reviews/preview", json={"ids": [rv["id"]]}).json()
            self.assertEqual(pv["pushIds"], [rv["id"]], pv)
            r = self.client.post("/accounting/ask/reviews/push", json={"previewId": pv["previewId"], "ids": pv["pushIds"]})
            self.assertEqual([x["outcome"] for x in r.json()["results"]], ["edited"])
        finally:
            accounting._acct_get = real

    # 12/23/2026 (Urmi: rows full of "Not tried"): an entry Intacct refuses no
    # longer stops the others in the same push.
    def test_one_entry_refused_does_not_stop_the_others(self):
        assumptions.AMA_PUSH_TO_INTACCT = True
        assumptions.AMA_PUSH_BATCH_LIMIT = 4
        a, b = self._propose("L1"), self._propose("L2")
        pv = self.client.post("/accounting/ask/reviews/preview", json={"ids": [a["id"], b["id"]]}).json()
        self.assertEqual(sorted(pv["pushIds"]), sorted([a["id"], b["id"]]))
        self.fake.fail_update, self.fake.fail_only = "Refused", "5001"
        r = self.client.post("/accounting/ask/reviews/push", json={"previewId": pv["previewId"], "ids": pv["pushIds"]})
        got = sorted(x["outcome"] for x in r.json()["results"])
        self.assertEqual(got, ["edited", "failed"], r.json())
        self.assertNotEqual(self._review(a["id"]).reclass_status, "Pushed")
        self.assertEqual(self._review(b["id"]).reclass_status, "Pushed")

    def test_a_line_already_moved_in_intacct_is_marked_pushed_without_sending(self):
        assumptions.AMA_PUSH_TO_INTACCT = True
        rv = self._propose()
        self.fake.batches["5001"]["lines"][0]["ACCOUNTNO"] = "61000"        # someone did it in Intacct by hand
        pv = self.client.post("/accounting/ask/reviews/preview", json={"ids": [rv["id"]]}).json()
        self.assertTrue(pv["entries"][0]["alreadyDone"])
        r = self.client.post("/accounting/ask/reviews/push", json={"previewId": pv["previewId"], "ids": [rv["id"]]})
        self.assertEqual(r.json()["results"][0]["outcome"], "already_done")
        self.assertEqual(self.fake.updates(), [])
        self.assertEqual(self._review(rv["id"]).reclass_status, "Pushed")

    def test_only_a_bookkeeper_previews_or_pushes(self):
        rv = self._propose()
        for who in (ANSWER, EDITOR):
            _as(who)
            self.assertEqual(self.client.post("/accounting/ask/reviews/preview", json={"ids": [rv["id"]]}).status_code, 403)
            self.assertEqual(self.client.post("/accounting/ask/reviews/push", json={"previewId": "x", "ids": [rv["id"]]}).status_code, 403)
            self.assertEqual(self.client.post(f"/accounting/ask/reviews/{rv['id']}/push").status_code, 403)

    def test_a_change_waits_only_when_its_proposer_may_not_post(self):
        import ama_review
        self.assertTrue(ama_review.needs_review("someone@x.com", ["book@x.com"]))
        self.assertFalse(ama_review.needs_review("Book@X.com", ["book@x.com"]))


class PushPageTests(_Base):
    """Push Reclasses as its own page (Neil, 12/21/2026): every waiting
    change, the push history to audit, Undo and Edit & Push Again - both
    only STAGE a change that then goes through the ordinary preview and push."""

    def setUp(self):
        super().setUp()
        assumptions.AMA_RECLASS_MODE = "edit_original"
        assumptions.AMA_PUSH_BATCH_LIMIT = 5
        assumptions.AMA_BOOKS_CLOSED_THROUGH = ""
        assumptions.AMA_CLOSED_PERIOD_ONLY = True
        self._env = {k: os.environ.get(k) for k in intacct_client.REQUIRED_ENV}
        for k in intacct_client.REQUIRED_ENV:
            os.environ[k] = f"{k.lower()}-value"
        self.fake = FakeIntacct()
        intacct_client._default_post = self.fake
        intacct_client.configured = lambda: True
        for line in self.lines:
            line["intacct_record_no"] = {"L1": "9001", "L1b": "9002", "L2": "9101", "L2b": "9102"}.get(line["line_id"], "")

    def tearDown(self):
        for k, v in self._env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        super().tearDown()

    def _propose(self, **kw):
        _as(ANSWER)
        r = self.client.post("/accounting/ask/lines/reclass", json={**body("L1"), "toAccount": "61000", **kw})
        self.assertEqual(r.status_code, 200, r.text)
        _as(BOOK)
        return r.json()

    def _push_now(self, ids):
        pv = self.client.post("/accounting/ask/reviews/preview", json={"ids": ids})
        self.assertEqual(pv.status_code, 200, pv.text)
        pv = pv.json()
        r = self.client.post("/accounting/ask/reviews/push", json={"previewId": pv["previewId"], "ids": pv["pushIds"]})
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()

    def _history(self, query=""):
        r = self.client.get(f"/accounting/ask/push-history{query}")
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()

    def test_ready_lists_every_waiting_change_before_and_after(self):
        rv = self._propose()
        d = self.client.get("/accounting/ask/push-ready").json()
        self.assertTrue(d["mayPush"])
        self.assertEqual(d["limit"], 5)
        row = next(x for x in d["rows"] if x["id"] == rv["id"])
        self.assertEqual(row["changes"], [{"label": "Account", "before": "63501 ? Ask My Accountant", "after": "61000 Repairs"}])
        self.assertEqual(row["proposedBy"], ANSWER)
        _as(EDITOR)             # not a bookkeeper: nothing to push
        d = self.client.get("/accounting/ask/push-ready").json()
        self.assertEqual((d["mayPush"], d["rows"]), (False, []))

    def test_preview_names_every_line_on_an_entry_held_or_not(self):
        rv = self._propose()
        pv = self.client.post("/accounting/ask/reviews/preview", json={"ids": [rv["id"]]}).json()
        self.assertEqual(pv["entries"][0]["ids"], [rv["id"]])

    def test_history_shows_what_changed_and_filters(self):
        assumptions.AMA_PUSH_TO_INTACCT = True
        rv = self._propose()
        self._push_now([rv["id"]])
        h = self._history()
        self.assertEqual(h["total"], 1)
        row = h["rows"][0]
        self.assertEqual((row["outcome"], row["group"], row["by"], row["entryNo"], row["entity"]), ("edited", "pushed", BOOK, "1294340", "15000"))
        self.assertEqual([(c["label"], c["before"], c["after"]) for c in row["lines"][0]["changes"]], [("Account", "63501", "61000")])
        self.assertTrue(row["mayUndo"] and row["mayEdit"])
        self.assertEqual(self._history("?outcome=failed")["total"], 0)
        self.assertEqual(self._history(f"?by={BOOK2}")["total"], 0)
        self.assertEqual(self._history("?q=61000")["total"], 1)
        self.assertEqual(self._history(f"?from={row['day']}&to={row['day']}")["total"], 1)
        self.assertEqual(self._history("?from=2020-01-01&to=2020-01-31")["total"], 0)

    def test_history_is_for_bookkeepers_and_their_entities(self):
        assumptions.AMA_PUSH_TO_INTACCT = True
        self._push_now([self._propose()["id"]])
        _as(EDITOR)
        self.assertEqual(self.client.get("/accounting/ask/push-history").status_code, 403)
        db = database.SessionLocal()
        try:
            db.add(models.NexusAccessScope(id=str(uuid.uuid4()), email=BOOK, module_id="accounting", scope_type="ledger", scope_id="56000"))
            db.commit()
        finally:
            db.close()
        _as(BOOK)               # now limited to 56000: the 15000 push is not theirs to see
        self.assertEqual(self._history()["total"], 0)

    def test_undo_puts_the_line_back_through_the_same_preview_and_push(self):
        assumptions.AMA_PUSH_TO_INTACCT = True
        rv = self._propose()
        self._push_now([rv["id"]])
        log_id = self._history()["rows"][0]["id"]
        next(x for x in self.lines if x["line_id"] == "L1").update(gl_code="61000", account_name="Repairs")   # the books caught up
        r = self.client.post(f"/accounting/ask/push-log/{log_id}/undo")
        self.assertEqual(r.status_code, 200, r.text)
        ids = r.json()["reviewIds"]
        self.assertEqual(len(ids), 1)
        # Staged only: nothing went to Intacct until the push.
        self.assertEqual(len(self.fake.updates()), 1)
        self.assertEqual(self._history()["rows"][0]["undo"]["state"], "waiting")
        res = self._push_now(ids)
        self.assertEqual(res["results"][0]["outcome"], "edited", res)
        self.assertIn("<RECORDNO>9001</RECORDNO><ACCOUNTNO>63501</ACCOUNTNO>", self.fake.updates()[-1])
        rows = self._history()["rows"]
        undo_row, orig = rows[0], rows[1]
        self.assertTrue(undo_row["isUndo"])
        self.assertFalse(undo_row["mayUndo"])
        self.assertEqual(orig["undo"]["state"], "pushed")
        self.assertFalse(orig["mayUndo"])
        self.assertEqual(self.client.post(f"/accounting/ask/push-log/{log_id}/undo").status_code, 409)

    def test_undo_waits_for_the_books_to_catch_up(self):
        assumptions.AMA_PUSH_TO_INTACCT = True
        self._push_now([self._propose()["id"]])
        log_id = self._history()["rows"][0]["id"]
        r = self.client.post(f"/accounting/ask/push-log/{log_id}/undo")      # the ledger still reads 63501
        self.assertEqual(r.status_code, 409, r.text)
        self.assertIn("caught up", r.json()["detail"])

    # 12/24/2026 (Priyanka: "is not working as expected"): a push edits the
    # entry, so the ledger drops its copy (a new id when it is stored again).
    # Undo and Edit & Push Again read the line from Intacct then.
    def _pushed_and_gone_from_the_ledger(self):
        assumptions.AMA_PUSH_TO_INTACCT = True
        b = self.fake.batches.pop("5001")
        b["head"]["RECORDNO"] = "1294340"
        for line in b["lines"]:
            line["BATCHNO"] = "1294340"
        self.fake.batches["1294340"] = b
        self._push_now([self._propose()["id"]])
        real = accounting._acct_get

        async def gone(path, params):
            if path.endswith("/entry") and params.get("id") == ENTRY_A:
                raise accounting.UpstreamError(404, "Accounting service: entry not found")
            return await real(path, params)
        accounting._acct_get = gone            # tearDown puts the real one back
        return self._history()["rows"][0]

    def _accounts_in_intacct(self):
        return [line["ACCOUNTNO"] for line in self.fake.batches["1294340"]["lines"]]

    def test_undo_when_the_ledger_no_longer_has_the_pushed_entry(self):
        log = self._pushed_and_gone_from_the_ledger()
        self.assertEqual(self._accounts_in_intacct(), ["61000", "11000"])
        r = self.client.post(f"/accounting/ask/push-log/{log['id']}/undo")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(len(self.fake.updates()), 1)       # staged only
        res = self.client.post("/accounting/ask/reviews/push-now", json={"ids": r.json()["reviewIds"]})
        self.assertEqual([x["outcome"] for x in res.json()["results"]], ["edited"], res.text)
        self.assertEqual(self._accounts_in_intacct(), ["63501", "11000"])
        self.assertEqual([x["TRX_AMOUNT"] for x in self.fake.batches["1294340"]["lines"]], ["3000.00", "3000.00"])
        self.assertEqual(self._history()["rows"][1]["undo"]["state"], "pushed")

    def test_edit_when_the_ledger_no_longer_has_the_pushed_entry(self):
        log = self._pushed_and_gone_from_the_ledger()
        r = self.client.post(f"/accounting/ask/push-log/{log['id']}/edit", json={"lines": [{"reviewId": log["lines"][0]["reviewId"], "account": {"id": "40100"}}]})
        self.assertEqual(r.status_code, 200, r.text)
        res = self.client.post("/accounting/ask/reviews/push-now", json={"ids": r.json()["reviewIds"]})
        self.assertEqual([x["outcome"] for x in res.json()["results"]], ["edited"], res.text)
        self.assertEqual(self._accounts_in_intacct(), ["40100", "11000"])

    def test_undo_is_refused_when_the_line_was_changed_again_in_intacct(self):
        log = self._pushed_and_gone_from_the_ledger()
        self.fake.batches["1294340"]["lines"][0]["ACCOUNTNO"] = "70000"
        r = self.client.post(f"/accounting/ask/push-log/{log['id']}/undo")
        self.assertEqual(r.status_code, 409, r.text)
        self.assertEqual(len(self.fake.updates()), 1)

    def test_a_held_entry_is_found_under_failed(self):
        assumptions.AMA_PUSH_TO_INTACCT = True
        assumptions.AMA_BOOKS_CLOSED_THROUGH = "2026-09-30"
        rv = self._propose()
        res = self.client.post("/accounting/ask/reviews/push-now", json={"ids": [rv["id"]]})
        self.assertEqual([x["outcome"] for x in res.json()["results"]], ["held"], res.text)
        h = self._history("?outcome=failed")
        self.assertEqual([(x["outcome"], x["group"], x["mayUndo"]) for x in h["rows"]], [("held", "failed", False)])

    def test_a_field_empty_before_cannot_be_undone_here(self):
        assumptions.AMA_PUSH_TO_INTACCT = True
        self._push_now([self._propose(partyKind="vendor", partyId="V05126", partyName="Home Depot")["id"]])
        next(x for x in self.lines if x["line_id"] == "L1").update(gl_code="61000")
        r = self.client.post(f"/accounting/ask/push-log/{self._history()['rows'][0]['id']}/undo")
        self.assertEqual(r.status_code, 409, r.text)
        self.assertIn("empty before", r.json()["detail"])

    def test_a_dry_run_is_not_undone(self):
        rv = self._propose()
        self._push_now([rv["id"]])          # the push switch is off: recorded only
        row = self._history()["rows"][0]
        self.assertEqual((row["group"], row["mayUndo"], row["mayEdit"]), ("dry_run", False, False))
        self.assertEqual(self.client.post(f"/accounting/ask/push-log/{row['id']}/undo").status_code, 409)

    def test_only_a_bookkeeper_undoes(self):
        assumptions.AMA_PUSH_TO_INTACCT = True
        self._push_now([self._propose()["id"]])
        log_id = self._history()["rows"][0]["id"]
        _as(EDITOR)
        self.assertEqual(self.client.post(f"/accounting/ask/push-log/{log_id}/undo").status_code, 403)

    def test_edit_and_push_again(self):
        assumptions.AMA_PUSH_TO_INTACCT = True
        rv = self._propose()
        self._push_now([rv["id"]])
        row = self._history()["rows"][0]
        next(x for x in self.lines if x["line_id"] == "L1").update(gl_code="61000", account_name="Repairs")
        bad = self.client.post(f"/accounting/ask/push-log/{row['id']}/edit", json={"lines": [{"reviewId": row["lines"][0]["reviewId"], "account": {"id": "99999"}}]})
        self.assertEqual(bad.status_code, 400, bad.text)
        r = self.client.post(f"/accounting/ask/push-log/{row['id']}/edit", json={"lines": [{"reviewId": row["lines"][0]["reviewId"], "account": {"id": "40100"}}]})
        self.assertEqual(r.status_code, 200, r.text)
        self._push_now(r.json()["reviewIds"])
        self.assertIn("<RECORDNO>9001</RECORDNO><ACCOUNTNO>40100</ACCOUNTNO>", self.fake.updates()[-1])


if __name__ == "__main__":
    unittest.main()


class CardUpdateXmlTest(unittest.TestCase):
    """12/23/2026: the legacy update_cctransaction, only the changed lines, numbered from 1."""

    def test_only_the_changed_line_goes_by_its_number(self):
        xml = intacct_client.cctransaction_update_xml({"recordNo": "801", "changed": [1], "lines": [
            {"GLACCOUNTNO": "63501", "PAYMENTAMOUNT": "5.00", "LOCATIONID": "10001"},
            {"GLACCOUNTNO": "63203", "PAYMENTAMOUNT": "93.01", "LOCATIONID": "12001", "DEPARTMENTID": "1000", "ALLOCATION": ""}]})
        self.assertEqual(xml, '<update_cctransaction key="801"><updateccpayitems><updateccpayitem line_num="2">'
                              "<glaccountno>63203</glaccountno><paymentamount>93.01</paymentamount><departmentid>1000</departmentid>"
                              "<locationid>12001</locationid></updateccpayitem></updateccpayitems></update_cctransaction>")


class ExchangeRateOnUpdateTest(unittest.TestCase):
    """12/23/2026 (entries 89993, 92557): Intacct refuses its own rate type -1 on a write."""

    def _xml(self, rate, rtype):
        line = {"ACCOUNTNO": "11301", "CURRENCY": "USD", "TRX_AMOUNT": "650.00", "TR_TYPE": "-1", "LOCATION": "30000",
                "EXCH_RATE_DATE": "06/08/2026", "EXCH_RATE_TYPE_ID": rtype, "EXCHANGE_RATE": rate}
        other = dict(line, ACCOUNTNO="71101", TR_TYPE="1")
        return intacct_client.glbatch_update_xml({"recordNo": "1252601", "lines": [line, other]})

    def test_a_line_at_a_rate_of_one_goes_without_the_exchange_fields(self):
        xml = self._xml("1", "-1")
        self.assertNotIn("EXCH_RATE_TYPE_ID", xml)
        self.assertNotIn("EXCHANGE_RATE", xml)
        self.assertNotIn("EXCH_RATE_DATE", xml)
        self.assertIn("<CURRENCY>USD</CURRENCY>", xml)

    def test_a_real_foreign_rate_keeps_them(self):
        xml = self._xml("83.12", "Intacct Daily Rate")
        self.assertIn("<EXCHANGE_RATE>83.12</EXCHANGE_RATE>", xml)
        self.assertIn("<EXCH_RATE_TYPE_ID>Intacct Daily Rate</EXCH_RATE_TYPE_ID>", xml)
