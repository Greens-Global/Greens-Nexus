"""Reclassify Transactions (Neil, 12/18/2026) - as tests.

Any account's lines, staged in one batch through AMA's own change record,
previewed and pushed by AMA's own routes onto the ORIGINAL Intacct entry
(FakeIntacct - nothing leaves the process), the batch kept in the history,
Undo putting the lines back, and who may do what: Accounting at Full opens
it, only a bookkeeper stages, a limited person never reaches another
entity's lines.

    python -m pytest test_accounting_reclassify.py -q
"""
import os
import unittest
from datetime import datetime, timedelta, timezone

import accounting_assumptions as assumptions
import acct_store
import ama_review
import database
import intacct_client
import models
import test_accounting_ask_review as base
from test_accounting_ask_review import BOOK, EDITOR, LIMITED, _as

FULL = {"grp-reclass-f": ("accounting:full", (BOOK, EDITOR, LIMITED))}
PERIOD = "from=2026-01-01&to=2026-12-31"


def pick(line):
    return {"id": line["line_id"], "entryId": line["entry_id"], "entryNo": line["entry_no"], "accountNo": line["gl_code"],
            "accountTitle": line["account_name"], "date": line["entry_date"], "amount": round(line["debit"] - line["credit"], 2),
            "description": line["description"], "entity": line["location"], "department": line["department"]}


class ReclassifyTests(base._Base):
    def setUp(self):
        super().setUp()
        assumptions.AMA_RECLASS_MODE = "edit_original"
        assumptions.AMA_PUSH_BATCH_LIMIT = 5
        assumptions.AMA_BOOKS_CLOSED_THROUGH = ""
        assumptions.AMA_CLOSED_PERIOD_ONLY = True
        self._env = {k: os.environ.get(k) for k in intacct_client.REQUIRED_ENV}
        for k in intacct_client.REQUIRED_ENV:
            os.environ[k] = f"{k.lower()}-value"
        self.fake = base.FakeIntacct()
        intacct_client._default_post = self.fake
        intacct_client.configured = lambda: True
        for line in self.lines:
            line["intacct_record_no"] = {"L1": "9001", "L1b": "9002", "L2": "9101", "L2b": "9102"}.get(line["line_id"], "")
        db = database.SessionLocal()
        try:
            for gid, (mods, members) in FULL.items():
                db.add(models.NexusGroup(id=gid, name=gid, allowed_modules=mods))
                for em in members:
                    db.add(models.NexusGroupMember(group_id=gid, email=em))
            db.commit()
        finally:
            db.close()
        base.cache.module_grants.invalidate()
        _as(BOOK)

    def tearDown(self):
        for k, v in self._env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        db = database.SessionLocal()
        try:
            db.query(models.AccountingReclassBatch).delete(synchronize_session=False)   # a throwaway test DB
            db.query(models.NexusGroupMember).filter(models.NexusGroupMember.group_id.in_(tuple(FULL))).delete(synchronize_session=False)
            db.query(models.NexusGroup).filter(models.NexusGroup.id.in_(tuple(FULL))).delete(synchronize_session=False)
            db.commit()
        finally:
            db.close()
        super().tearDown()

    def _line(self, line_id):
        return next(x for x in self.lines if x["line_id"] == line_id)

    def _stage(self, line_ids, to, expect=200):
        r = self.client.post("/accounting/reclassify/stage", json={"lines": [pick(self._line(i)) for i in line_ids], "to": to})
        self.assertEqual(r.status_code, expect, r.text)
        return r.json()

    def _push_now(self, ids):
        pv = self.client.post("/accounting/ask/reviews/preview", json={"ids": ids})
        self.assertEqual(pv.status_code, 200, pv.text)
        pv = pv.json()
        self.assertTrue(pv["ok"], pv)
        r = self.client.post("/accounting/ask/reviews/push", json={"previewId": pv["previewId"], "ids": pv["pushIds"]})
        self.assertEqual(r.status_code, 200, r.text)
        return pv, r.json()

    def _batches(self):
        r = self.client.get("/accounting/reclassify/batches")
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()

    # ── Reading ──
    def test_accounts_and_lines_of_any_account(self):
        d = self.client.get(f"/accounting/reclassify/accounts?{PERIOD}").json()
        self.assertIn("11000", [a["accountNo"] for a in d["accounts"]])
        self.assertTrue(d["mayPush"])
        lines = self.client.get(f"/accounting/reclassify/lines?account=11000&{PERIOD}").json()
        self.assertEqual([(x["id"], x["amount"], x["entity"]) for x in lines["lines"]], [("L1b", -3000.0, "15000")])

    def test_the_screen_needs_accounting_at_full(self):
        _as(base.ANSWER)        # accounting:viewer
        self.assertEqual(self.client.get(f"/accounting/reclassify/accounts?{PERIOD}").status_code, 403)

    def test_a_limited_person_sees_only_their_entities_and_cannot_stage_others(self):
        _as(LIMITED)            # entity 56000 only
        lines = self.client.get(f"/accounting/reclassify/lines?account=63501&{PERIOD}").json()["lines"]
        self.assertEqual([x["id"] for x in lines], ["L3"])
        self.assertEqual(self._stage(["L1b"], {"account": "11050"}, expect=403)["detail"] != "", True)

    # ── Staging ──
    def test_only_a_bookkeeper_stages(self):
        _as(EDITOR)             # Accounting Full, without Post To Intacct
        self._stage(["L1b"], {"account": "11050"}, expect=403)

    def test_a_line_already_on_the_account_is_refused(self):
        d = self._stage(["L1b"], {"account": "11000"}, expect=400)
        self.assertIn("already on 11000", d["detail"])

    def test_nothing_to_change_is_refused(self):
        self._stage(["L1b"], {}, expect=400)

    def test_stage_preview_push_edits_the_original_entry(self):
        assumptions.AMA_PUSH_TO_INTACCT = True
        st = self._stage(["L1b"], {"account": "11050", "department": {"id": "4500", "name": "Construction"}})
        self.assertEqual(st["batch"]["state"], "Waiting to push")
        self.assertEqual(st["batch"]["change"], "11000 Chase Checking: account 11050 Wells Checking, department 4500 Construction")
        pv, res = self._push_now(st["reviewIds"])
        self.assertEqual(res["results"][0]["outcome"], "edited", res)
        sent = self.fake.updates()[0]
        self.assertIn("<RECORDNO>9002</RECORDNO><ACCOUNTNO>11050</ACCOUNTNO>", sent)
        self.assertIn("<RECORDNO>9001</RECORDNO><ACCOUNTNO>63501</ACCOUNTNO>", sent)     # the other line as it was
        h = self._batches()["batches"][0]
        self.assertEqual((h["ref"], h["state"], h["count"], h["total"]), (st["batch"]["ref"], "Pushed - confirmed in Intacct", 1, -3000.0))

    def test_the_entry_says_who_changed_it_from_nexus(self):
        # Urmi, 12/24/2026: Intacct's Modified By only says "nexus".
        assumptions.AMA_PUSH_TO_INTACCT = True
        url = f"/accounting/entry/{self._line('L1b')['entry_id']}"
        st = self._stage(["L1b"], {"account": "11050"})
        self.assertEqual(self.client.get(url).json()["nexusChanges"], [])      # staged is not changed
        self._push_now(st["reviewIds"])
        got = self.client.get(url).json()["nexusChanges"]
        self.assertEqual([(c["by"], c["byName"]) for c in got], [(BOOK, "Book Test")])
        self.assertTrue(got[0]["at"])
        self.assertIn("Approved by Book Test.</HISTORY_COMMENT>", self.fake.updates()[0])     # and Intacct's own History names them
        db = database.SessionLocal()
        try:      # the sync stored the entry again under a new id: found by its Intacct number
            self.assertEqual([c["by"] for c in ama_review.changed_by(db, "another-id", "IA-1294340")], [BOOK])
            self.assertEqual(ama_review.changed_by(db, "another-id", "IA-9"), [])
        finally:
            db.close()

    def test_staging_never_bells_anyone(self):
        self._stage(["L1b"], {"account": "11050"})
        self.assertEqual(self._bells(base.BOOK2), [])

    def test_a_line_staged_again_shows_changed_later_in_the_first_batch(self):
        self._stage(["L1b"], {"account": "11050"})
        self._stage(["L1b"], {"account": "61000"})
        first, second = self._batches()["batches"][1], self._batches()["batches"][0]
        self.assertEqual((first["state"], second["state"]), ("1 changed again later", "Waiting to push"))

    # ── Undo ──
    def test_undo_of_a_batch_not_pushed_withdraws_it(self):
        st = self._stage(["L1b"], {"account": "11050"})
        r = self.client.post(f"/accounting/reclassify/batches/{st['batch']['id']}/undo")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual((r.json()["withdrawn"], r.json()["reviewIds"]), (1, []))
        self.assertEqual(self._batches()["batches"][0]["state"], "Withdrawn - nothing was pushed")

    def test_undo_puts_a_pushed_batch_back_through_the_same_push(self):
        assumptions.AMA_PUSH_TO_INTACCT = True
        st = self._stage(["L1b"], {"account": "11050"})
        self._push_now(st["reviewIds"])
        self._line("L1b").update(gl_code="11050", account_name="Wells Checking")   # the books caught up with Intacct
        r = self.client.post(f"/accounting/reclassify/batches/{st['batch']['id']}/undo")
        self.assertEqual(r.status_code, 200, r.text)
        u = r.json()
        self.assertEqual(u["batch"]["change"], "11050 Wells Checking: account (as before)")
        self._push_now(u["reviewIds"])
        self.assertIn("<RECORDNO>9002</RECORDNO><ACCOUNTNO>11000</ACCOUNTNO>", self.fake.updates()[-1])
        orig = next(b for b in self._batches()["batches"] if b["id"] == st["batch"]["id"])
        self.assertEqual(orig["undoneBy"]["state"], "Pushed - confirmed in Intacct")
        self.assertEqual(self.client.post(f"/accounting/reclassify/batches/{st['batch']['id']}/undo").status_code, 409)  # it already has an Undo

    def test_undo_says_when_a_department_was_empty_before(self):
        # A push cannot empty a field: said, never an Undo that changes nothing (review, 01/01/2027).
        assumptions.AMA_PUSH_TO_INTACCT = True
        line = self._line("L1b")
        line["department"] = ""
        st = self._stage(["L1b"], {"department": {"id": "4500", "name": "Storage"}})
        self._push_now(st["reviewIds"])
        line["department"] = "4500"
        sent = len(self.fake.updates())
        r = self.client.post(f"/accounting/reclassify/batches/{st['batch']['id']}/undo")
        self.assertEqual(r.status_code, 409, r.text)
        self.assertIn("Department on entry", r.json()["detail"])
        self.assertEqual(len(self.fake.updates()), sent)

    def test_undo_waits_when_the_books_have_not_caught_up(self):
        assumptions.AMA_PUSH_TO_INTACCT = True
        st = self._stage(["L1b"], {"account": "11050"})
        self._push_now(st["reviewIds"])
        self._line("L1b")["line_id"] = "L1b-new"         # the line is not where the batch left it
        r = self.client.post(f"/accounting/reclassify/batches/{st['batch']['id']}/undo")
        self.assertEqual(r.status_code, 409, r.text)
        self.assertIn("caught up", r.json()["detail"])

    # ── One press (Neil, 12/23/2026: "fold into push"), every field ──
    def _one_press(self, ids, expect=200):
        r = self.client.post("/accounting/ask/reviews/push-now", json={"ids": ids})
        self.assertEqual(r.status_code, expect, r.text)
        return r.json()

    def test_one_press_reads_and_pushes_every_field_and_the_memo(self):
        assumptions.AMA_PUSH_TO_INTACCT = True
        st = self._stage(["L1b"], {"account": "11050", "vendor": {"id": "V100", "name": "Acme"}, "item": {"id": "HC01", "name": ""},
                                   "memo": "Moved to Wells"})
        self.assertIn('memo "Moved to Wells"', st["batch"]["change"])
        res = self._one_press(st["reviewIds"])
        self.assertEqual([x["outcome"] for x in res["results"]], ["edited"], res)
        sent = self.fake.updates()[0]
        for bit in ("<ACCOUNTNO>11050</ACCOUNTNO>", "<VENDORID>V100</VENDORID>", "<ITEMID>HC01</ITEMID>", "Moved to Wells"):
            self.assertIn(bit, sent)
        self.assertEqual(self._batches()["batches"][0]["state"], "Pushed - confirmed in Intacct")

    def test_a_pushed_memo_shows_before_the_ledger_copy_catches_up(self):
        # Urmi, 12/29/2026 (IA-1311867): Intacct had the new memo, Nexus kept the old one.
        assumptions.AMA_PUSH_TO_INTACCT = True
        other = self._line("L1")["description"]
        self._line("L1b")["memo"] = "Period 4"
        entry = self._line("L1b")["entry_id"]

        def memos():
            line = self.client.get(f"/accounting/reclassify/lines?account=11000&{PERIOD}").json()["lines"][0]
            found = self.client.get("/accounting/search?account=11000").json()["rows"][0]
            opened = {x["line_id"]: x["description"] for x in self.client.get(f"/accounting/entry/{entry}").json()["lines"]}
            return line["memo"], found["memo"], opened["L1b"], opened["L1"]
        keep = acct_store.version
        now = datetime.now(timezone.utc)
        try:
            acct_store.version = lambda: (now - timedelta(minutes=20)).isoformat()      # the last sync was before the push
            st = self._stage(["L1b"], {"memo": "10/2026"})
            self.assertEqual(memos()[0], "Period 4")                                    # staged is not pushed
            self._one_press(st["reviewIds"])
            self.assertEqual(memos(), ("10/2026", "10/2026", "10/2026", other))         # the entry's other line keeps its own
            self.assertEqual(self._line("L1b")["memo"], "Period 4")                     # the kept answer is never changed
            acct_store.version = lambda: ""                                             # the last sync is not known
            self.assertEqual(memos()[0], "10/2026")
            acct_store.version = lambda: (now + timedelta(minutes=40)).isoformat()      # synced since: the ledger speaks for itself
            self.assertEqual(memos()[0], "Period 4")
        finally:
            acct_store.version = keep

    def test_one_press_holds_an_entry_with_a_reason_and_sends_nothing(self):
        assumptions.AMA_PUSH_TO_INTACCT = True
        st = self._stage(["L1b"], {"account": "11050"})
        assumptions.AMA_BOOKS_CLOSED_THROUGH = "2026-12-31"
        res = self._one_press(st["reviewIds"])
        self.assertEqual(res["results"][0]["outcome"], "held", res)
        self.assertEqual(self.fake.updates(), [])
        self.assertEqual(self._batches()["batches"][0]["state"], "Waiting to push")

    def test_one_press_takes_ten_lines_a_call(self):
        self._one_press([f"00000000-0000-4000-8000-{i:012d}" for i in range(11)], expect=400)

    def test_undo_puts_the_memo_back_from_the_push(self):
        assumptions.AMA_PUSH_TO_INTACCT = True
        st = self._stage(["L1b"], {"memo": "Moved to Wells"})
        self._one_press(st["reviewIds"])
        r = self.client.post(f"/accounting/reclassify/batches/{st['batch']['id']}/undo")
        self.assertEqual(r.status_code, 200, r.text)
        self._one_press(r.json()["reviewIds"])
        self.assertIn("DDA Withdrawal", self.fake.updates()[-1])

    def test_undo_refuses_a_field_that_was_empty_before(self):
        assumptions.AMA_PUSH_TO_INTACCT = True
        st = self._stage(["L1b"], {"vendor": {"id": "V100", "name": "Acme"}})
        self._one_press(st["reviewIds"])
        r = self.client.post(f"/accounting/reclassify/batches/{st['batch']['id']}/undo")
        self.assertEqual(r.status_code, 409, r.text)
        self.assertIn("Vendor on entry", r.json()["detail"])

    def test_checked_in_intacct_marks_it_pushed(self):
        st = self._stage(["L1b"], {"account": "11050"})
        rid = st["reviewIds"][0]
        self.assertEqual(self.client.post(f"/accounting/ask/reviews/{rid}/checked").status_code, 409)   # not waiting on a check
        db = database.SessionLocal()
        try:
            db.query(models.AccountingAmaLineReview).filter(models.AccountingAmaLineReview.id == rid).update({"reclass_status": "Check In Intacct"})
            db.commit()
        finally:
            db.close()
        r = self.client.post(f"/accounting/ask/reviews/{rid}/checked")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self._batches()["batches"][0]["state"], "Pushed - confirmed in Intacct")

    def test_lines_now_for_edit_and_push_again(self):
        assumptions.AMA_PUSH_TO_INTACCT = True
        st = self._stage(["L1b"], {"account": "11050"})
        self._push_now(st["reviewIds"])
        self._line("L1b")["gl_code"] = "11050"
        d = self.client.get(f"/accounting/reclassify/batches/{st['batch']['id']}/lines-now").json()
        self.assertEqual([(x["id"], x["accountNo"]) for x in d["lines"]], [("L1b", "11050")])


if __name__ == "__main__":
    unittest.main()
