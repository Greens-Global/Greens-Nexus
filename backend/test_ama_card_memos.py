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
        self.fail = False

        async def entry(path, params):
            self.entries.append(params["id"])
            if self.fail:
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

    def test_only_a_summary_line_with_no_words_is_looked_up(self):
        self.assertEqual(self.look([row(memo="Its own words"), row(description="Printer paper"), row(charge=True)]), 0)
        self.assertEqual(self.entries, [])
        self.batch = batch(module="2.GL")
        self.look([row()])
        self.assertNotIn("cardMemo", (lambda r: (self.look([r]), r)[1])(row()))

    def test_a_read_that_fails_keeps_nothing_and_is_tried_again(self):
        self.fail = True
        self.look([row(f"CM-L{i}", f"CM-E{i}") for i in range(10)])
        self.assertEqual(len(self.entries), cards.MAX_FAILS)     # it does not hammer a service that is down
        self.fail = False
        self.look([row()])
        again = [row()]
        self.look(again)
        self.assertEqual(again[0]["cardMemo"], AMAZON)

    def test_a_server_without_intacct_shows_the_list_as_before(self):
        with mock.patch.object(intacct_client, "configured", lambda: False):
            self.assertEqual(self.look([row()]), 0)
        self.assertEqual(self.entries, [])


if __name__ == "__main__":
    unittest.main()
