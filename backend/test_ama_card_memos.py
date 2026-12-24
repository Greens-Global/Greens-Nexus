"""A card charge's own words on the AMA list (Priyanka, 12/18/2026): read from
the credit card transaction behind Intacct's batch summary line, once, never
guessed and never as the line's memo.

    python -m pytest test_ama_card_memos.py -q
"""
import asyncio
import os
import unittest
from unittest import mock

os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

import ama_card_memos as cards
import ama_review
import database
import intacct_client
import models
from routers import accounting

models.Base.metadata.create_all(bind=database.engine)

SUMMARY = "Credit card transactions(Bank-AMEX Amazon): 2026/04/29 Batch Summary Entry"
AMAZON = "NEIL KADAKIA 1058 AMAZON MARKETPLACE NAMZN.COM/BILL WA"


def row(line_id="CM-L1", entry="CM-E1", **over):
    return {"lineId": line_id, "entryId": entry, "description": SUMMARY, "memo": "", **over}


def card(amount, words, account="63501", loc="12000", record="801"):
    return {"recordNo": record, "recordId": "", "date": "2026-04-29", "state": "", "description": "", "card": "",
            "lines": [{"recordNo": record + "1", "lineNo": "1", "accountNo": account, "amount": amount, "uncarried": [],
                       "write": {"GLACCOUNTNO": account, "PAYMENTAMOUNT": str(amount), "LOCATIONID": loc, "DESCRIPTION": words}}]}


def batch(module="11.CM"):
    return {"module": module, "prBatchKey": "777", "lines": [
        {"recordNo": "9001", "accountNo": "63501", "amount": 461.18, "location": "12000", "department": ""},
        {"recordNo": "9002", "accountNo": "63501", "amount": 20.0, "location": "12000", "department": ""}]}


class CardMemoTests(unittest.TestCase):
    def setUp(self):
        self._clean()
        cards._waiting.clear()
        cards._task = None
        self.entries = []
        self.batch, self.cards = batch(), [card(461.18, AMAZON), card(75.0, "SOMETHING ELSE", record="802")]
        self.down = False

        async def entry(path, params):
            self.entries.append(params["id"])
            if self.down:
                raise RuntimeError("no answer")
            return {"lines": [{"id": "CM-L1", "intacct_record_no": "9001"}, {"id": "CM-L2", "intacct_record_no": "9002"}]}
        for p in (mock.patch.object(accounting, "_acct_get", entry), mock.patch.object(intacct_client, "configured", lambda: True),
                  mock.patch.object(intacct_client, "read_gl_batch_of_line", lambda rec: self.batch),
                  mock.patch.object(intacct_client, "read_card_transactions", lambda key: self.cards)):
            p.start()
            self.addCleanup(p.stop)
        self.addCleanup(self._clean)

    def _clean(self):
        db = database.SessionLocal()
        try:
            db.query(models.AccountingAmaCardMemo).filter(models.AccountingAmaCardMemo.line_id.like("CM-%")).delete(synchronize_session=False)
            db.query(models.AccountingAmaLineReview).filter(models.AccountingAmaLineReview.entry_no == "CM-NO").delete(synchronize_session=False)
            db.commit()
        finally:
            db.close()

    def look(self, rows):
        """The list opened once, and what it started read to the end."""
        async def go():
            n = await cards.attach(rows)
            if cards._task:
                await cards._task
            return n
        return asyncio.run(go())

    def test_the_charge_is_read_once_and_shown_the_next_time(self):
        first = [row()]
        self.assertEqual(self.look(first), 1)
        self.assertNotIn("cardMemo", first[0])          # the screen never waited for Intacct
        again = [row()]
        self.assertEqual(self.look(again), 0)
        self.assertEqual((again[0]["cardMemo"], again[0]["memo"]), (AMAZON, ""))   # never the memo a push would send
        self.assertEqual(self.entries, ["CM-E1"])

    def test_two_lines_of_one_entry_are_one_read_and_no_match_stays_the_summary(self):
        self.look([row(), row("CM-L2")])
        again = [row(), row("CM-L2")]
        self.assertEqual(self.look(again), 0)           # nothing matched 20.00: not asked again on every look
        self.assertEqual(again[0]["cardMemo"], AMAZON)
        self.assertNotIn("cardMemo", again[1])
        self.assertEqual(self.entries, ["CM-E1"])

    def test_two_charges_alike_answer_only_when_they_say_the_same(self):
        b = {**self.batch, "card": [card(461.18, AMAZON), card(461.18, "HOME DEPOT", record="803")]}
        self.assertEqual(cards.words_for(b, "9001"), "")
        b["card"][1] = card(461.18, AMAZON, record="803")
        self.assertEqual(cards.words_for(b, "9001"), AMAZON)
        self.assertIsNone(ama_review.card_line_of(b, 0)[0])      # a push still refuses to pick between them

    def test_a_charge_and_a_credit_of_the_same_amount_are_told_apart_by_their_side(self):
        """IA-1213711: 60.23 of charges, one of them 0.99, and a 0.99 credit."""
        b = {"module": "11.CM", "prBatchKey": "777", "lines": [
            {"recordNo": "9001", "accountNo": "63501", "trType": 1, "amount": 60.23, "location": "30001", "department": "1000"},
            {"recordNo": "9002", "accountNo": "63501", "trType": -1, "amount": 0.99, "location": "30001", "department": "1000"}]}
        charge, credit = card(0.99, "KINDLE", loc="30001", record="841"), card(-0.99, "POINTS", loc="30001", record="842")
        b["card"] = [card(59.24, "OTHER", loc="30001", record="840"), charge, credit]
        self.assertEqual(ama_review.card_line_of(b, 1), ((2, 0), ""))
        self.assertEqual(cards.words_for(b, "9002"), "POINTS")
        self.assertEqual([c["id"] for c in cards.charges_of(b, "9002")["list"]], ["cc:8421"])   # the list names the same one
        b["lines"][1]["trType"] = 1
        self.assertEqual(ama_review.card_line_of(b, 1), ((1, 0), ""))
        # Alike on the same side, or no side to read: never a guess.
        b["lines"][1]["trType"] = -1
        b["card"] = [credit, card(-0.99, "POINTS", loc="30001", record="843"), charge]
        self.assertIsNone(ama_review.card_line_of(b, 1)[0])
        b["card"] = [charge, card(0.99, "KINDLE", loc="30001", record="844")]
        self.assertIsNone(ama_review.card_line_of(b, 1)[0])

    def test_only_a_summary_line_with_no_words_is_looked_up(self):
        self.assertEqual(self.look([row(memo="Its own words"), row(description="Printer paper"), row(charge=True)]), 0)
        self.assertEqual(self.entries, [])
        self.batch = batch(module="2.GL")
        self.look([row()])
        self.assertNotIn("cardMemo", (lambda r: (self.look([r]), r)[1])(row()))

    def test_a_read_that_fails_keeps_nothing_and_is_tried_again(self):
        self.down = True
        self.look([row(f"CM-L{i}", f"CM-E{i}") for i in range(10)])
        self.assertEqual(len(self.entries), cards.MAX_FAILS)     # it does not hammer a service that is down
        self.down = False
        self.look([row()])
        again = [row()]
        self.look(again)
        self.assertEqual(again[0]["cardMemo"], AMAZON)

    # ── Every charge (Charmi, 12/23/2026) ──
    def split(self, rows):
        return asyncio.run(cards.split(rows))

    def two(self):
        """Entry 2306: 38.75 is 9.67 + 29.08, on two card transactions."""
        self.batch["lines"][0]["amount"] = 38.75
        self.cards = [card(9.67, "SHOWER GASKETS", record="811"), card(29.08, "DESCALER", record="812"), card(5.0, "OTHER GL", account="61000", record="813")]

    def review(self, **over):
        db = database.SessionLocal()
        try:
            r = models.AccountingAmaLineReview(**{**dict(id="CM-R1", line_ref="CM-L1", line_id="CM-L1", entity_code="12000", entry_id="CM-E1", entry_no="CM-NO",
                                                         account_no="63501", amount=38.75, note="Home supplies", reclass_status=ama_review.AWAITING, reclass_ref="R-1",
                                                         to_account="63106", new_memo="Home Supplies", proposed_by="a@b.c", history=[{"at": "x", "by": "a", "event": "Proposed"}]), **over})
            db.add(r)
            db.commit()
        finally:
            db.close()

    def reviews(self):
        db = database.SessionLocal()
        try:
            rows = db.query(models.AccountingAmaLineReview).filter(models.AccountingAmaLineReview.entry_no == "CM-NO").all()
            db.expunge_all()
            return sorted(rows, key=lambda r: r.line_ref)
        finally:
            db.close()

    def test_every_charge_of_a_combined_line_is_a_row_and_the_total_does_not_move(self):
        self.two()
        first = [row(amount=38.75)]
        self.look(first)
        out = self.split([row(amount=38.75, accountNo="63501"), row("CM-X", description="Paper", amount=1.0)])
        self.assertEqual([(r["lineId"], r["amount"], r["memo"]) for r in out[:2]], [("cc:8111", 9.67, "SHOWER GASKETS"), ("cc:8121", 29.08, "DESCALER")])
        self.assertEqual({(r["summaryLineId"], r["chargeCount"], r["charge"], r["readOnly"]) for r in out[:2]}, {("CM-L1", 2, True, "")})
        self.assertEqual((len(out), round(sum(r["amount"] for r in out), 2)), (3, 39.75))
        self.assertEqual(self.look(out[:2]), 0)

    def test_charges_that_do_not_add_up_or_a_line_that_changed_stay_whole(self):
        self.two()
        self.look([row(amount=38.75)])
        self.assertEqual(len(self.split([row(amount=29.08)])), 1)      # changed since: read again, never stale charges
        self.cards.pop(0)
        self._clean()
        self.look([row(amount=38.75)])
        self.assertEqual([r["lineId"] for r in self.split([row(amount=38.75)])], ["CM-L1"])

    def test_a_line_of_one_charge_keeps_its_own_row(self):
        self.look([row(amount=461.18)])
        self.assertEqual([r["lineId"] for r in self.split([row(amount=461.18)])], ["CM-L1"])
        # ... unless something was put on the charge itself (the other one was pushed, and the books caught up).
        self.review(line_ref="cc:8011", line_id="cc:8011", amount=461.18)
        self.assertEqual([r["lineId"] for r in self.split([row(amount=461.18)])], ["cc:8011"])

    def test_two_charges_alike_and_a_refund_are_all_listed(self):
        self.batch["lines"][0].update(amount=30.0)
        self.cards = [card(20.0, "A", record="821"), card(20.0, "B", record="822"), card(-10.0, "BACK", record="823")]
        self.look([row(amount=30.0)])
        self.assertEqual([r["amount"] for r in self.split([row(amount=30.0)])], [20.0, 20.0, -10.0])
        self._clean()
        self.batch["lines"][0].update(amount=68.54, trType=-1)
        self.cards = [card(-60.0, "R1", record="831"), card(-8.54, "R2", record="832")]
        self.look([row(amount=-68.54)])
        self.assertEqual([(r["amount"], r["credit"], r["debit"]) for r in self.split([row(amount=-68.54)])], [(-60.0, 60.0, 0.0), (-8.54, 8.54, 0.0)])

    def test_what_was_put_on_the_combined_line_goes_to_every_charge(self):
        self.two()
        self.review()
        self.look([row(amount=38.75)])
        got = self.reviews()
        self.assertEqual([(r.line_ref, r.line_id, r.amount, r.to_account, r.note, r.new_memo, r.reclass_status) for r in got],
                         [(k, k, a, "63106", "Home supplies", "Home Supplies", ama_review.AWAITING) for k, a in (("cc:8111", 9.67), ("cc:8121", 29.08))])
        self.assertEqual(got[0].id, "CM-R1")                          # its bell and history stay with it
        self.assertEqual(len({r.reclass_ref for r in got}), 2)
        self.assertTrue(all(len(r.history) == 2 and "Carried over" in r.history[-1]["event"] for r in got))
        self.look([row(amount=38.75)])
        self.assertEqual(len(self.reviews()), 2)

    def test_a_line_on_its_way_to_intacct_is_left_whole(self):
        self.two()
        self.review(reclass_status=ama_review.PUSHING)
        self.look([row(amount=38.75)])
        self.assertEqual([r.line_ref for r in self.reviews()], ["CM-L1"])
        self.assertEqual(len(self.split([row(amount=38.75)])), 1)

    def test_a_combined_line_of_bills_shows_its_parts_to_read_only(self):
        self.batch = batch(module="3.AP")
        self.batch["lines"][0]["amount"] = 100.0
        gl = [{"RECORDNO": "1", "GLENTRYKEY": "9001", "AMOUNT": "60", "TR_TYPE": "1", "DESCRIPTION": "Bill 1"},
              {"RECORDNO": "1", "GLENTRYKEY": "9001", "AMOUNT": "60", "TR_TYPE": "1", "DESCRIPTION": "Bill 1"},
              {"RECORDNO": "2", "GLENTRYKEY": "9001", "DEBITAMOUNT": "40", "CREDITAMOUNT": "0", "ENTRYDESCRIPTION": "Bill 2"}]
        with mock.patch.object(intacct_client, "read_gl_details", lambda nos: gl):
            self.look([row(amount=100.0)])
        out = self.split([row(amount=100.0)])
        self.assertEqual([(r["lineId"], r["amount"], r["memo"]) for r in out], [("gd:1", 60.0, "Bill 1"), ("gd:2", 40.0, "Bill 2")])
        self.assertTrue(all("make this change in Intacct" in r["readOnly"] for r in out))

    def test_a_server_without_intacct_shows_the_list_as_before(self):
        with mock.patch.object(intacct_client, "configured", lambda: False):
            self.assertEqual(self.look([row()]), 0)
        self.assertEqual(self.entries, [])


if __name__ == "__main__":
    unittest.main()
