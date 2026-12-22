"""Ask My Accountant: Who Should Answer (Neil, 12/21/2026, Charmi agreed:
"one more column that says who should answer. And then it gets literally
assigned to the individual"). PUT /accounting/ask/lines/answer-by names the
person for one line - only someone with AMA access to the line's entity -
keeps who set it and when, rides on every AMA row, never goes to Intacct, and
rings ONE bell per person per assigner, rewritten in place and settled once
none of that assigner's lines is left with them.

Throwaway sqlite.  python -m pytest test_ama_answer_by.py -q
"""
import json
import unittest
import uuid

import levels_testkit as kit

kit.bind_db()

from fastapi.testclient import TestClient  # noqa: E402

import accounting_assumptions as assumptions  # noqa: E402
import auth  # noqa: E402
import cache  # noqa: E402
import database  # noqa: E402
import intacct_client  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402
from bell_checks import accounting as BA  # noqa: E402
from routers import accounting  # noqa: E402
from routers import accounting_ask_review as R  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)

D = "@greensglobal.com"
CHARMI, RAJESH, DARSHANA, OUTSIDER, WALLED = (
    "ch.charmi" + D, "ra.rajesh" + D, "da.darshana" + D, "ou.outsider" + D, "wa.walled" + D)
ENTITIES = [{"code": "15000", "name": "Greens Escondido", "parent_code": None},
            {"code": "16000", "name": "Greens Austin", "parent_code": None}]
CHART = [("11000", "Chase Checking"), ("61000", "Repairs"), ("63501", "? Ask My Accountant")]
ENTRY = "IA-1294340"
ENTRY_ID = str(uuid.uuid5(uuid.NAMESPACE_URL, ENTRY))
N = models.NexusNotification


def ln(line_id, account="63501", debit=3000.0, credit=0.0):
    return {"line_id": line_id, "entry_id": ENTRY_ID, "entry_no": ENTRY, "entry_date": "2026-09-30",
            "location": "15000", "location_name": "15000", "gl_code": account, "account_name": dict(CHART).get(account, ""),
            "description": "DDA Withdrawal", "memo": "", "debit": debit, "credit": credit, "journal": "IA",
            "department": "4100", "department_name": "Storage"}


def line_body(line_id="L1", **extra):
    return {"entityCode": "15000", "entryId": ENTRY_ID, "entryNo": ENTRY, "lineId": line_id,
            "accountNo": "63501", "accountTitle": "? Ask My Accountant", "date": "2026-09-30", "amount": 3000.0, **extra}


class AnswerByTests(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(main.app)
        self._skip, auth.SKIP_AUTH = auth.SKIP_AUTH, True
        self.addCleanup(setattr, auth, "SKIP_AUTH", self._skip)
        db = database.SessionLocal()
        try:
            kit.reset(db, models.AccountingAmaThread, models.AccountingAmaMessage, models.AccountingAmaLineReview,
                      models.AccountingAmaSetting, models.NexusAccessScope)
            for em in (CHARMI, RAJESH, DARSHANA, OUTSIDER, WALLED):
                kit.person(db, em)
            for em in (CHARMI, RAJESH, DARSHANA, WALLED):
                kit.grant(db, em, "accounting:editor" if em == CHARMI else "accounting:viewer")
            # Walled to another entity: has Accounting, but not this line's.
            db.add(models.NexusAccessScope(id=str(uuid.uuid4()), email=WALLED, module_id=accounting.ACCOUNTING_SCOPE_MODULE,
                                           scope_type="entity", scope_id="16000"))
            db.commit()
        finally:
            db.close()
        kit.refresh()
        cache.module_grants.invalidate()
        self.lines = [ln("L1"), ln("L1b", account="11000", debit=0, credit=3000), ln("L2", debit=120.0)]

        async def fake_get(path, params):
            clean = {k: v for k, v in params.items() if v is not None}
            if path.endswith("/reports/locations"):
                return {"ok": True, "entities": ENTITIES}
            if path.endswith("/reports/buckets"):
                return {"ok": True, "rows": [{"bucket": "total", "account_no": c, "title": t, "debit": 1, "credit": 0} for c, t in CHART]}
            if path.endswith("/search"):
                rows = [r for r in self.lines if r["gl_code"] == clean.get("account")]
                return {"ok": True, "rows": rows, "total": len(rows)}
            if path.endswith("/entry"):
                return {"ok": True, "entry": {"id": clean["id"]}, "lines": [r for r in self.lines if r["entry_id"] == clean["id"]]}
            return {"ok": True}

        keep = (accounting._acct_get, accounting._ACCT_BASE, accounting._ACCT_KEY, assumptions.AMA_PUSH_TO_INTACCT,
                intacct_client.update_gl_batch, intacct_client.create_gl_batch, intacct_client._default_post)

        def restore():
            (accounting._acct_get, accounting._ACCT_BASE, accounting._ACCT_KEY, assumptions.AMA_PUSH_TO_INTACCT,
             intacct_client.update_gl_batch, intacct_client.create_gl_batch, intacct_client._default_post) = keep
        self.addCleanup(restore)
        accounting._acct_get = fake_get
        accounting._ACCT_BASE, accounting._ACCT_KEY = "http://accounting.invalid", "test-key"
        assumptions.AMA_PUSH_TO_INTACCT = False
        never = lambda *a, **k: self.fail("Who Should Answer never reaches Intacct")  # noqa: E731
        intacct_client.update_gl_batch = intacct_client.create_gl_batch = intacct_client._default_post = never
        accounting._ACCT_CACHE.clear()

    # helpers
    def put(self, who, person, line="L1"):
        kit.as_(who)
        return self.client.put("/accounting/ask/lines/answer-by", json={**line_body(line), "person": person})

    def db(self):
        db = database.SessionLocal()
        self.addCleanup(db.close)
        return db

    def bells(self, recipient):
        return self.db().query(N).filter(N.type == R.ANSWER_TYPE, N.recipient == recipient).all()

    # tests
    def test_naming_a_person_keeps_who_and_when_and_rings_one_bell(self):
        r = self.put(CHARMI, RAJESH)
        self.assertEqual(r.status_code, 200, r.text)
        rv = r.json()
        self.assertEqual((rv["answerBy"], rv["answerSetBy"]), (RAJESH, CHARMI))
        self.assertTrue(rv["answerSetAt"])
        self.assertEqual(rv["answerByName"], "ra.rajesh Test")
        self.assertEqual(rv["status"], "", "naming a person proposes no change for Intacct")
        [b] = self.bells(RAJESH)
        self.assertEqual(b.title, "AMA Lines To Answer: 1 line")
        self.assertIn("asked you to answer 1 line", b.body)
        self.assertEqual(b.ref_id, R.answer_ref(CHARMI))
        self.assertEqual(json.loads(b.action)["amaAnswerBy"], "me")
        self.assertFalse(b.actioned)

    def test_a_second_line_rewrites_the_same_bell(self):
        self.assertEqual(self.put(CHARMI, RAJESH).status_code, 200)
        db = self.db()
        b = db.query(N).filter(N.type == R.ANSWER_TYPE, N.recipient == RAJESH).one()
        b.read_by = RAJESH
        db.commit()
        self.assertEqual(self.put(CHARMI, RAJESH, line="L2").status_code, 200)
        [b] = self.bells(RAJESH)
        self.assertEqual(b.title, "AMA Lines To Answer: 2 lines")
        self.assertEqual(b.read_by, "", "a new line makes it unread again")
        # Another assigner is another bell.
        self.assertEqual(self.put(DARSHANA, RAJESH, line="L3").status_code, 200)
        self.assertEqual(len(self.bells(RAJESH)), 2)

    def test_handing_it_over_settles_the_old_persons_bell(self):
        self.put(CHARMI, RAJESH)
        self.assertEqual(self.put(CHARMI, DARSHANA).status_code, 200)
        [old] = self.bells(RAJESH)
        self.assertTrue(old.actioned, "nothing of Charmi's is left with Rajesh")
        [new] = self.bells(DARSHANA)
        self.assertFalse(new.actioned)
        # Cleared: nobody yet, and Darshana's bell settles too.
        r = self.put(CHARMI, "")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual((r.json()["answerBy"], r.json()["answerSetBy"], r.json()["answerSetAt"]), ("", "", ""))
        self.assertTrue(self.bells(DARSHANA)[0].actioned)
        self.assertEqual(self.db().query(N).count(), 2, "a settled bell is never deleted")

    def test_one_line_handed_over_leaves_the_rest_rung(self):
        self.put(CHARMI, RAJESH)
        self.put(CHARMI, RAJESH, line="L2")
        self.put(CHARMI, DARSHANA, line="L2")
        [b] = self.bells(RAJESH)
        self.assertEqual((b.title, b.actioned), ("AMA Lines To Answer: 1 line", False))

    def test_naming_yourself_rings_nobody(self):
        self.assertEqual(self.put(RAJESH, RAJESH).status_code, 200)
        self.assertEqual(self.bells(RAJESH), [])

    def test_only_people_with_ama_access_to_the_entity(self):
        r = self.put(CHARMI, "nobody" + D)
        self.assertEqual(r.status_code, 400)
        self.assertIn("Nexus People list", r.json()["detail"])
        r = self.put(CHARMI, OUTSIDER)
        self.assertEqual(r.status_code, 400)
        self.assertIn("does not have Accounting access", r.json()["detail"])
        r = self.put(CHARMI, WALLED)
        self.assertEqual(r.status_code, 400)
        self.assertIn("does not include this line's entity", r.json()["detail"])
        self.assertEqual(self.put(CHARMI, "not an email").status_code, 400)
        self.assertEqual(self.db().query(N).count(), 0)
        self.assertEqual(self.db().query(models.AccountingAmaLineReview).filter(models.AccountingAmaLineReview.answer_by != "").count(), 0)

    def test_every_ama_row_carries_it(self):
        self.put(CHARMI, RAJESH)
        kit.as_(RAJESH)
        r = self.client.get("/accounting/ask/items", params={"from": "2026-09-01", "to": "2026-09-30"})
        self.assertEqual(r.status_code, 200, r.text)
        rows = {x["lineId"]: x for x in r.json()["rows"]}
        self.assertEqual((rows["L1"]["answerBy"], rows["L1"]["answerSetBy"], rows["L1"]["answerByName"]), (RAJESH, CHARMI, "ra.rajesh Test"))
        self.assertEqual(rows["L2"]["answerBy"], "")

    def test_the_pass_settles_a_bell_with_nothing_left(self):
        self.put(CHARMI, RAJESH)
        [b] = self.bells(RAJESH)
        db = self.db()
        self.assertIsNone(BA._ama_answer(db, db.get(N, b.id), {}), "still named: cannot tell whether it is answered")
        db.query(models.AccountingAmaLineReview).update({"answer_by": ""})     # a write no route made
        db.commit()
        self.assertIs(BA._ama_answer(db, db.get(N, b.id), {}), False)


if __name__ == "__main__":
    unittest.main()
