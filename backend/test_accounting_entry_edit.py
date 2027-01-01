"""The journal entry editor (Neil, 12/23/2026) - as tests.

The rules (entry_edit, pure), then the routes against StrictIntacct: the fake
the AMA push tests use, made to behave the way the real one did on 56 pushes -
a reconciled line may not be deleted, a line whose account changed may come
back with a new number, and an answer can be lost after the change went in.
Nothing leaves the process.

    python -m pytest test_accounting_entry_edit.py -q
"""
import asyncio
import os
import re
import unittest
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import httpx

import accounting_assumptions as assumptions
import ama_review
import subprocess
import sys

import database
import entry_edit as ee
import intacct_client
import models
import test_accounting_ask_review as base
from routers import accounting_entry_edit as ed
from test_accounting_ask_review import ANSWER, BOOK, BOOK2, _as

PARENTS = {"15000": "", "15001": "15000", "30000": "", "30001": "30000", "32000": ""}


def gl(rec, account, side, cents_, loc="15000", cleared="F", **dims):
    carry = {"ACCOUNTNO": account, "TR_TYPE": str(side), "TRX_AMOUNT": ee.dollars(cents_), "CURRENCY": "USD", "LOCATION": loc, "BILLABLE": "false", **dims}
    return {"recordNo": str(rec), "lineNo": str(rec)[-1], "accountNo": account, "accountTitle": "", "trType": side, "amount": cents_ / 100, "location": loc,
            "department": dims.get("DEPARTMENT", ""), "memo": dims.get("DESCRIPTION", ""), "vendorId": dims.get("VENDORID", ""),
            "customerId": dims.get("CUSTOMERID", ""), "currency": "USD", "baseCurrency": "USD", "cleared": cleared, "carry": carry, "uncarried": []}


def entry(*lines, **kw):
    return {"recordNo": "5001", "batchNo": "1294340", "journal": "GJCA", "date": "2026-09-30", "title": "Paint", "state": "Posted", "module": "2.GL",
            "whenModified": "x", "transactionSource": "", "carry": {"JOURNAL": "GJCA", "BATCH_DATE": "09/30/2026", "BATCH_TITLE": "Paint"}, "uncarried": [],
            "source": "intacct", "lines": list(lines), **kw}


def two(**kw):
    return entry(gl(9001, "62410", 1, 100000, DEPARTMENT="4100", VENDORID="V1", DESCRIPTION="paint"), gl(9002, "11301", -1, 100000, cleared="T"), **kw)


def new(account="62411", side=1, cents_=0, loc="15000", lid="n1", **kw):
    return {"id": lid, "record": "", "account": account, "side": side, "cents": cents_, "memo": "", "location": loc, "department": "", "vendor": "",
            "customer": "", "employee": "", "project": "", "item": "", "removed": False, "ok": False, **kw}


def codes(batch, draft, **kw):
    args = {"closed_through": "", "kinds": {}, "parents": PARENTS, "reason": "Split by building", "books_on": True, **kw}
    return [p["code"] for p in ee.checks(batch, ee.clean(batch, draft), **args)]


class Rules(unittest.TestCase):
    def split(self, a=60000, b=40000):
        e = two()
        d = ee.base_draft(e)
        d["lines"][0]["cents"] = a
        d["lines"].insert(1, new(cents_=b))
        return e, d

    def test_money_is_whole_cents_never_a_float(self):
        self.assertEqual([ee.cents(v) for v in ("1000.10", "0.07", "1,234.50", "", None, "1.005", "abc", "nan")], [100010, 7, 123450, 0, 0, None, None, None])
        self.assertEqual([ee.dollars(c) for c in (0, 7, 100010, -5)], ["0.00", "0.07", "1000.10", "0.05"])
        for c in range(0, 200000, 37):
            self.assertEqual(ee.cents(ee.dollars(c)), c)

    def test_the_draft_that_changes_nothing_changes_nothing(self):
        e = two()
        d = ee.clean(e, ee.base_draft(e))
        self.assertFalse(ee.changes(e, d)["any"])
        up = ee.build_update(e, d, ref="E-1", by="Me", reason="")
        self.assertEqual(up["lines"], [ln["carry"] for ln in e["lines"]])       # byte for byte what Intacct holds
        self.assertEqual(up["lineRecords"], ["9001", "9002"])
        self.assertEqual(codes(e, d), ["nothing"])

    def test_a_split_keeps_every_line_already_there_and_adds_one(self):
        e, d = self.split()
        self.assertEqual(codes(e, d), [])
        up = ee.build_update(e, ee.clean(e, d), ref="E-1", by="Me", reason="Split by building")
        self.assertEqual(up["lineRecords"], ["9001", "", "9002"])
        xml = intacct_client.glbatch_update_xml(up)
        self.assertEqual(re.findall(r"<GLENTRY>(?:<RECORDNO>(\d+)</RECORDNO>)?", xml), ["9001", "", "9002"])
        self.assertIn("<TRX_AMOUNT>600.00</TRX_AMOUNT>", xml)
        self.assertIn("<TRX_AMOUNT>400.00</TRX_AMOUNT>", xml)
        self.assertIn("Nexus E-1: 1 line changed, 1 line added. Why: Split by building. Posted by Me.", xml)

    def test_one_cent_out_never_posts(self):
        for a, b in ((60000, 39999), (60001, 40000), (100000, 1)):
            self.assertIn("balance", codes(*self.split(a, b)))

    def test_every_entity_balances_by_itself(self):
        # Balanced in total, two entities, one moved: named, never sent.
        e = entry(gl(9001, "62410", 1, 5000, "15000"), gl(9002, "11301", -1, 5000, "15001"), gl(9003, "62410", 1, 700, "30000"), gl(9004, "21503", -1, 700, "30001"))
        d = ee.base_draft(e)
        d["lines"][0]["location"] = "30000"
        self.assertEqual(codes(e, d), ["entity"])
        d["lines"][1]["location"] = "30001"                                   # the other side goes with it
        self.assertEqual(codes(e, d), [])

    def test_a_move_out_of_one_entity_names_its_source(self):
        e = entry(gl(9001, "62410", 1, 5000), gl(9002, "11301", -1, 5000))
        d = ee.base_draft(e)
        d["lines"][0]["location"] = "32000"
        d = ee.clean(e, d)
        self.assertEqual(ee.source_entity(e, d, PARENTS), ("15000", []))
        self.assertIn("<BASELOCATION_NO>15000</BASELOCATION_NO>", intacct_client.glbatch_update_xml(ee.build_update(e, d, ref="E", by="M", reason="r", source="15000")))

    def test_a_reconciled_line_is_never_touched_or_taken_off(self):
        e = two()
        for change in ({"cents": 5}, {"account": "11302"}, {"memo": "x"}, {"removed": True}):
            d = ee.base_draft(e)
            d["lines"][1].update(change)
            self.assertIn("locked", codes(e, d), change)

    def test_the_banks_own_line_is_held_and_the_other_is_free(self):
        e = entry(gl(9001, "62410", 1, 5000), gl(9002, "22201", -1, 5000), transactionSource="BANK")
        self.assertEqual(ee.locks(e, {"22201": "card"}), {"r9002": "The bank's own line"})
        self.assertEqual({w for w in ee.locks(e, {}).values()}, {"Matched to the bank, and Nexus cannot tell which line is the bank's"})
        self.assertEqual(set(ee.locks(e, {})), {"r9001", "r9002"})            # nobody says which: hold both, never guess
        d = ee.base_draft(e)
        d["header"]["date"] = "2026-10-01"
        self.assertIn("date", codes(e, d, kinds={"22201": "card"}))

    def test_closed_periods_hold_the_old_day_and_the_new_one(self):
        e = entry(gl(9001, "62410", 1, 5000), gl(9002, "61000", -1, 5000))
        d = ee.base_draft(e)
        d["header"]["date"] = "2026-08-15"
        self.assertEqual(codes(e, d, closed_through="2026-08-31"), ["closed"])
        self.assertIn("entry", codes(e, d, closed_through="2026-09-30"))

    def test_other_modules_statistical_and_foreign_entries_are_refused(self):
        self.assertIn("Accounts Payable", ee.refusals(two(module="3.AP"), "")[0])
        self.assertIn("statistical", ee.refusals(entry(gl(9001, "90001", 1, 500), gl(9002, "90002", 1, 500)), "")[0])
        e = two()
        e["lines"][0]["carry"]["EXCHANGE_RATE"] = "0.0119"
        self.assertIn("foreign", ee.amounts_held(e))
        self.assertIn("reversing", ee.amounts_held(two(carry={"REVERSEDATE": "10/01/2026", "BATCH_DATE": "09/30/2026"})))

    def test_books_changes_are_drafted_but_not_posted_until_switched_on(self):
        e, d = self.split()
        self.assertEqual(codes(e, d, books_on=False), ["switched-off"])
        only = ee.base_draft(two())
        only["lines"][0].update(account="62411", department="4200", memo="Paint, building C")
        self.assertEqual(codes(two(), only, books_on=False, reason=""), [])    # what has posted since 12/15 posts without it
        only["lines"][0]["vendor"] = ""
        self.assertEqual(codes(two(), only, books_on=False), ["switched-off"])

    def test_an_emptied_field_goes_as_an_empty_element(self):
        d = ee.base_draft(two())
        d["lines"][0]["vendor"] = ""
        xml = intacct_client.glbatch_update_xml(ee.build_update(two(), ee.clean(two(), d), ref="E", by="M", reason="r"))
        self.assertIn("<VENDORID></VENDORID>", xml)

    def test_a_new_line_needs_an_account_an_amount_and_a_location(self):
        e, d = self.split()
        d["lines"][1].update(account="", location="")
        self.assertIn("incomplete", codes(e, d))

    def test_a_change_to_the_books_needs_a_reason(self):
        e, d = self.split()
        self.assertEqual(codes(e, d, reason="  x "), ["reason"])

    def test_a_draft_that_is_not_this_entry_is_refused_whole(self):
        e = two()
        good = ee.base_draft(e)
        for bad in ({"lines": good["lines"][:1]}, {"lines": [*good["lines"], {**good["lines"][0]}]}, {"lines": [{**good["lines"][0], "record": "77"}, good["lines"][1]]},
                    {"lines": [{**good["lines"][0], "cents": 10.5}, good["lines"][1]]}, {"lines": [{**good["lines"][0], "cents": -5}, good["lines"][1]]},
                    {"lines": [{**good["lines"][0], "cents": True}, good["lines"][1]]}, {"lines": [{**good["lines"][0], "side": 0}, good["lines"][1]]},
                    {"lines": [{**good["lines"][0], "vendor": "<x>"}, good["lines"][1]]}, {"lines": []}, {"lines": None}):
            with self.assertRaises(ee.DraftError):
                ee.clean(e, {"header": good["header"], **bad})
        with self.assertRaises(ee.DraftError):
            ee.clean(e, {**good, "header": {**good["header"], "date": "2026-02-31"}})

    def test_moves_say_what_each_account_and_location_gains(self):
        e, d = self.split()
        d["lines"][1]["location"] = "15001"
        m = ee.moves(e, ee.clean(e, d))
        self.assertEqual({x["code"]: x["change"] for x in m["account"]}, {"62410": -40000, "62411": 40000})
        self.assertEqual({x["code"]: x["change"] for x in m["location"]}, {"15000": -40000, "15001": 40000})
        self.assertEqual(sum(x["change"] for x in m["account"]), 0)

    # ── Reading it back ──
    def after(self, d, renumber=(), drop=(), **tweak):
        lines, n = [], 0
        for ln in ee.live(d):
            if ln["id"] in drop:
                continue
            n += 1
            rec = ln["record"] if ln["record"] and ln["id"] not in renumber else str(9900 + n)
            v = {**ln, **tweak.get(ln["id"], {})}
            lines.append(gl(rec, v["account"], v["side"], v["cents"], v["location"], **{f: v[k] for k, f in (("memo", "DESCRIPTION"), ("department", "DEPARTMENT"), ("vendor", "VENDORID")) if v[k]}))
        return entry(*lines)

    def test_exactly_what_was_sent_reads_as_posted_even_when_intacct_renumbers_the_changed_line(self):
        e, d = self.split()
        d = ee.clean(e, d)
        off, links = ee.verify(e, d, self.after(d, renumber=("r9001",)), PARENTS)
        self.assertEqual(off, [])
        self.assertEqual((links["r9001"], links["r9002"], links["n1"]), ("9901", "9002", "9902"))

    def test_every_difference_is_named(self):
        e, d = self.split()
        d = ee.clean(e, d)
        self.assertIn("was not changed, but Intacct wrote it again", ee.verify(e, d, self.after(d, renumber=("r9002",)), PARENTS)[0][0])
        self.assertTrue(ee.verify(e, d, self.after(d, drop=("n1",)), PARENTS)[0])
        for k, v in (("cents", 39999), ("account", "62412"), ("location", "15001"), ("memo", "other"), ("vendor", "V9"), ("department", "9")):
            self.assertTrue(ee.verify(e, d, self.after(d, n1={k: v}), PARENTS)[0], k)
        more = self.after(d)
        more["lines"].append(gl(9999, "1", 1, 5))
        self.assertIn("1 more line", ee.verify(e, d, more, PARENTS)[0][0])

    # ── Put Back ──
    def test_put_back_follows_each_line_by_its_number_not_its_place(self):
        e, d = self.split()
        d = ee.clean(e, d)
        now = self.after(d, renumber=("r9001",))
        now["lines"].reverse()                                                # Intacct may list them any way round
        links = {"9001": "9901", "9002": "9002"}
        back = ee.clean(now, ee.put_back(e, [links], now))
        self.assertEqual([(ln["record"], ln["account"], ln["cents"], ln["removed"]) for ln in back["lines"]],
                         [("9901", "62410", 100000, False), ("9002", "11301", 100000, False), ("9902", "62411", 40000, True)])
        self.assertEqual(codes(now, back), [])

    def test_put_back_brings_a_removed_line_back_as_a_new_one(self):
        e = entry(gl(9001, "62410", 1, 600), gl(9002, "62411", 1, 400), gl(9003, "61000", -1, 1000))
        now = entry(gl(9001, "62410", 1, 1000), gl(9003, "61000", -1, 1000))
        back = ee.clean(now, ee.put_back(e, [{"9001": "9001", "9003": "9003"}], now))
        self.assertEqual([(ln["record"], ln["account"], ln["cents"]) for ln in back["lines"]], [("9001", "62410", 600), ("", "62411", 400), ("9003", "61000", 1000)])

    # ── Cards ──
    def charge(self, cents_="86.40", state="Posted"):
        w = {"GLACCOUNTNO": "63501", "PAYMENTAMOUNT": cents_, "LOCATIONID": "15000", "DEPARTMENTID": "4100", "DESCRIPTION": "Knee brace"}
        ln = {"recordNo": "8011", "lineNo": "1", "accountNo": "63501", "amount": float(cents_), "write": w, "uncarried": [], "uncarriedValues": {}, "kept": {}}
        return {"charge": {"recordNo": "801", "recordId": "AMZ-1", "date": "2026-09-30", "state": state, "description": "Amazon", "card": "22204", "lines": [ln]}, "recordNo": "801"}

    def test_a_card_line_intacct_allocates_stays_as_it_is(self):
        c = self.charge()
        c["charge"]["lines"][0]["write"]["ALLOCATION"] = "50-50"
        d = ee.base_draft(c)
        d["lines"][0]["account"] = "62411"
        self.assertIn("card-split", codes(c, d))

    def test_a_day_after_the_closed_date_is_open_only_when_intacct_says(self):
        def state(opens):
            return ee.period("2026-12-15", ["15001"], "2026-11-30", PARENTS, opens)["state"]
        self.assertEqual([state({}), state({"15000": "2026-12-01"}), state({"15000": "2027-01-01"})], ["unknown", "open", "closed"])

    def test_a_card_charge_splits_but_always_adds_up_to_the_banks(self):
        c = self.charge()
        d = ee.base_draft(c)
        d["lines"][0]["cents"] = 5000
        d["lines"].append(new("61000", cents_=3640))
        self.assertEqual(codes(c, d), [])
        self.assertEqual(intacct_client.card_edit_xml(ee.build_update(c, ee.clean(c, d), ref="E", by="M", reason="r")),
                         '<update_cctransaction key="801"><updateccpayitems><updateccpayitem line_num="1"><glaccountno>63501</glaccountno><description>Knee brace</description>'
                         '<paymentamount>50.00</paymentamount><departmentid>4100</departmentid><locationid>15000</locationid></updateccpayitem>'
                         '<ccpayitem><glaccountno>61000</glaccountno><paymentamount>36.40</paymentamount><locationid>15000</locationid></ccpayitem>'
                         '</updateccpayitems></update_cctransaction>')
        d["lines"][1]["cents"] = 3639
        self.assertEqual(codes(c, d), ["total"])
        d["lines"][1]["cents"], d["header"]["date"] = 3640, "2026-10-01"
        self.assertIn("card-head", codes(c, d))

    def test_a_card_line_is_never_taken_off_and_a_reversal_is_refused(self):
        c = self.charge()
        d = ee.base_draft(c)
        d["lines"][0]["removed"] = True
        d["lines"].append(new("61000", cents_=8640))
        self.assertIn("card-remove", codes(c, d))
        self.assertIn("Reversal", ee.refusals(self.charge(state="Reversal"), "")[0])

    def test_a_card_refund_stays_a_credit(self):
        c = self.charge("-20.00")
        d = ee.base_draft(c)
        self.assertEqual((d["lines"][0]["side"], d["lines"][0]["cents"]), (-1, 2000))
        d["lines"][0]["cents"] = 1500
        d["lines"].append(new("61000", side=-1, cents_=500))
        self.assertEqual(codes(c, d), [])
        self.assertIn("<paymentamount>-5.00</paymentamount>", intacct_client.card_edit_xml(ee.build_update(c, ee.clean(c, d), ref="E", by="M", reason="r")))

    # ── Habits ──
    def test_the_usual_account_needs_five_and_no_exception(self):
        def rows(*accts):
            return [{"gl_code": a, "account_name": f"A{a}", "debit": 10.0, "credit": 0, "vendor_id": "V1", "location": "15000", "entry_no": f"IA-{i}", "entry_date": "2026-08-01"} for i, a in enumerate(accts)]
        ask = {"vendor": "V1", "location": "15000", "side": 1, "skip_accounts": {"63501"}, "entry_no": "IA-99"}
        self.assertEqual(ee.habits(rows(*["62410"] * 5), **ask)["usual"]["account"], "62410")
        self.assertIsNone(ee.habits(rows(*["62410"] * 4), **ask)["usual"])
        self.assertIsNone(ee.habits(rows(*["62410"] * 9), every=False, **ask)["usual"])          # part of the lines cannot say "always"
        self.assertIsNone(ee.habits(rows(*["62410"] * 9, "62411"), **ask)["usual"])
        self.assertEqual(ee.habits(rows(*["62410"] * 5, "63501"), **ask)["usual"]["count"], 5)      # Ask My Accountant is never an answer
        e = two()
        d = ee.base_draft(e)
        d["lines"][0]["account"] = "62411"
        self.assertEqual(codes(e, d, unusual={"r9001": "odd"}), ["unusual"])
        d["lines"][0]["ok"] = True
        self.assertEqual(codes(e, d, unusual={"r9001": "odd"}), [])


class StrictIntacct(base.FakeIntacct):
    def __init__(self):
        super().__init__()
        self.lose_answer = False       # the change goes in, the answer never comes
        self.never_arrives = False     # the request never gets there
        self.renumber_changed = False
        self.create_says = ""          # Intacct says yes to a new entry without naming it
        self.opens = {"15000": "09/01/2026", "30000": "01/01/2026"}     # LOCATIONENTITY's STARTOPEN
        self.no_opens = False
        self.batches["5001"]["head"]["TRANSACTIONSOURCE"] = ""
        self.batches["5001"]["lines"][1]["CLEARED"] = "T"

    def __call__(self, url, body):
        fn = re.search(r'<function controlid="[^"]+">(.*)</function>', body, re.S).group(1)
        write = fn.startswith(("<update>", "<update_cctransaction ", "<create>"))
        if fn.startswith("<readByQuery><object>LOCATIONENTITY</object>"):
            self.calls.append(fn)
            if self.no_opens:
                raise httpx.ReadTimeout("no answer")
            return httpx.Response(200, text=self._ok(self._data("LOCATIONENTITY", [{"LOCATIONID": k, "STARTOPEN": v} for k, v in self.opens.items()])))
        m = re.search(r"^<readByQuery><object>GLBATCH</object>.*JOURNAL = '(\w+)' AND BATCH_DATE = '([\d/]+)'", fn)
        if m:
            self.calls.append(fn)
            return httpx.Response(200, text=self._ok(self._data("GLBATCH", [b["head"] for b in self.batches.values() if (b["head"]["JOURNAL"], b["head"]["BATCH_DATE"]) == m.groups()])))
        if write and self.never_arrives:
            self.calls.append(fn)
            raise httpx.ReadTimeout("no answer")
        if fn.startswith("<update><GLBATCH>") and not self.fail_update and not self.ignore_update:
            key = re.search(r"<RECORDNO>(\d+)</RECORDNO>", fn).group(1)
            old = {ln["RECORDNO"]: ln for ln in self.batches[key]["lines"]}
            sent = set(re.findall(r"<GLENTRY><RECORDNO>(\d+)</RECORDNO>", fn))
            if any(ln.get("CLEARED") == "T" and r not in sent for r, ln in old.items()):
                self.calls.append(fn)
                return httpx.Response(200, text=("<response><control><status>success</status></control><operation><authentication><status>success</status></authentication><result>"
                                                 "<status>failure</status><errormessage><error><description2>You cannot delete a reconciled journal entry.</description2></error></errormessage></result></operation></response>"))
            nets = {}
            for g in re.findall(r"<GLENTRY>(.*?)</GLENTRY>", fn):
                x = dict(re.findall(r"<(\w+)>([^<]*)</\1>", g))
                nets[x["LOCATION"][:2]] = nets.get(x["LOCATION"][:2], 0) + int(x["TR_TYPE"]) * round(float(x["TRX_AMOUNT"]) * 100)
            if any(nets.values()) and "<BASELOCATION_NO>" not in fn:       # Intacct's own rule (entry 94919)
                self.calls.append(fn)
                return httpx.Response(200, text=("<response><control><status>success</status></control><operation><authentication><status>success</status></authentication><result>"
                                                 "<status>failure</status><errormessage><error><description2>Journal entries typically require a source entity, or must be balanced across entities.</description2></error></errormessage></result></operation></response>"))
            r = super().__call__(url, body)
            head = fn.split("<ENTRIES>")[0]
            for k in ("BATCH_DATE", "BATCH_TITLE", "REFERENCENO"):
                m = re.search(rf"<{k}>([^<]*)</{k}>", head)
                if m:
                    self.batches[key]["head"][k] = m.group(1)
            for n, ln in enumerate(self.batches[key]["lines"]):
                was = old.get(ln["RECORDNO"])
                if was:
                    ln["CLEARED"] = was.get("CLEARED", "F")
                    if self.renumber_changed and was["ACCOUNTNO"] != ln["ACCOUNTNO"]:
                        ln["RECORDNO"] = str(9700 + n)
                for k in [k for k, v in ln.items() if v == ""]:
                    ln.pop(k)
        elif fn.startswith("<create><GLBATCH>") and not self.fail_update:
            self.calls.append(fn)
            r = httpx.Response(200, text=self._ok("" if self.create_says == "nothing" else f"<data><glbatch><RECORDNO>{self.make(fn)}</RECORDNO></glbatch></data>"))
            if self.create_says == "nothing":
                self.make(fn)
        elif fn.startswith("<create><GLBATCH>"):
            self.calls.append(fn)
            r = httpx.Response(200, text=("<response><control><status>success</status></control><operation><authentication><status>success</status></authentication><result>"
                                          f"<status>failure</status><errormessage><error><description2>{self.fail_update}</description2></error></errormessage></result></operation></response>"))
        elif fn.startswith("<update_cctransaction "):
            r = super().__call__(url, body)
            key = re.search(r'key="(\d+)"', fn).group(1)
            for n, item in enumerate(re.findall(r"<ccpayitem>(.*?)</ccpayitem>", fn)):
                f = {k.upper(): v for k, v in re.findall(r"<(\w+)>([^<]*)</\1>", item)}
                self.cards[key]["lines"].append({"RECORDNO": str(8100 + n), "RECORDKEY": key, "LINE_NO": str(len(self.cards[key]["lines"]) + 1), "ACCOUNTNO": f.pop("GLACCOUNTNO"),
                                                 "TRX_AMOUNT": f.pop("PAYMENTAMOUNT"), **f})
        else:
            return super().__call__(url, body)
        if self.lose_answer:
            raise httpx.ReadTimeout("no answer")
        return r

    def make(self, fn):
        """A new entry as Intacct keeps it: its own number, its own line numbers."""
        head, rows = fn.split("<ENTRIES>")
        key = str(7000 + len(self.batches))
        fields = dict(re.findall(r"<(\w+)>([^<]*)</\1>", head))
        lines = [{"RECORDNO": f"{key}{n}", "BATCHNO": key, "LINE_NO": str(n), "CLEARED": "F", "BASECURR": "USD", **dict(re.findall(r"<(\w+)>([^<]*)</\1>", g))}
                 for n, g in enumerate(re.findall(r"<GLENTRY>(.*?)</GLENTRY>", rows), start=1)]
        source = fields.pop("BASELOCATION_NO", "")
        for x in [x for x in lines if source and x["LOCATION"][:2] != source[:2]]:
            back = "-1" if x["TR_TYPE"] == "1" else "1"
            for acct, tr, loc in (("21503", back, x["LOCATION"]), ("13517", x["TR_TYPE"], source)):
                lines.append({"RECORDNO": f"{key}{len(lines) + 1}", "BATCHNO": key, "LINE_NO": str(len(lines) + 1), "ACCOUNTNO": acct, "TR_TYPE": tr, "TRX_AMOUNT": x["TRX_AMOUNT"], "LOCATION": loc, "IETYPE": "1", "DESCRIPTION": f"Inter-entity due {'to' if tr == back else 'from'}: {source}"})
        self.batches[key] = {"head": {**fields, "RECORDNO": key, "BATCHNO": "99" + key, "MODULE": "2.GL", "WHENMODIFIED": "12/24/2026 09:00:00"}, "lines": lines}
        return key


class Editor(base._Base):
    def setUp(self):
        super().setUp()
        self._mode2 = (assumptions.ENTRY_EDIT_BOOKS, assumptions.AMA_EDIT_CARD)
        assumptions.AMA_PUSH_TO_INTACCT = assumptions.ENTRY_EDIT_BOOKS = assumptions.AMA_EDIT_CARD = True
        assumptions.AMA_BOOKS_CLOSED_THROUGH = ""
        self._env = {k: os.environ.get(k) for k in intacct_client.REQUIRED_ENV}
        for k in intacct_client.REQUIRED_ENV:
            os.environ[k] = f"{k.lower()}-value"
        self.fake = StrictIntacct()
        intacct_client._default_post = self.fake
        intacct_client.configured = lambda: True
        for line in self.lines:
            line["intacct_record_no"] = {"L1": "9001", "L1b": "9002"}.get(line["line_id"], "")
        get = base.accounting._acct_get
        self.extra = []

        async def fake_get(path, params):
            if path.endswith("/entry"):
                rows = [r for r in self.lines if r["entry_id"] == params["id"]]
                return {"ok": True, "entry": {"id": params["id"], "entry_no": "IA-5001"}, "lines": rows}
            if path.endswith("/search") and params.get("vendor"):
                return {"ok": True, "rows": self.extra}
            return await get(path, params)
        base.accounting._acct_get = fake_get
        self.eid = next(x for x in self.lines if x["line_id"] == "L1")["entry_id"]
        self._wipe()
        ed._OPENS.update({"at": 0.0, "value": {}})
        _as(BOOK)

    def tearDown(self):
        assumptions.ENTRY_EDIT_BOOKS, assumptions.AMA_EDIT_CARD = self._mode2
        for k, v in self._env.items():
            os.environ.pop(k, None) if v is None else os.environ.__setitem__(k, v)
        self._wipe()
        super().tearDown()

    def _wipe(self):
        db = database.SessionLocal()
        try:
            for m in (models.AccountingEntryDraft, models.AccountingEntryVersion, models.NexusNotification):
                db.query(m).delete(synchronize_session=False)       # a throwaway test DB - the app never deletes a version
            db.commit()
        finally:
            db.close()

    def call(self, path, expect=200, method="post", **json):
        r = getattr(self.client, method)(f"/accounting/entry-editor/{path}", **({"json": json} if method != "get" else {}))
        self.assertEqual(r.status_code, expect, r.text)
        return r.json()

    def open(self, expect=200, **kw):
        return self.call("open", expect, entryId=self.eid, **kw)

    def save(self, d, draft, reason="Split by building", expect=200, **kw):
        return self.call(d["id"], expect, method="put", rev=kw.pop("rev", d["rev"]), draft=draft, reason=reason, **kw)

    def send(self, d, rev, outcome="posted"):
        rv = self.call(f"{d['id']}/review", rev=rev)
        self.assertEqual(rv["problems"], [])
        got = self.call(f"{d['id']}/post", rev=rev, key=rv["key"])
        self.assertEqual(got["outcome"], outcome, got)
        return got

    def split(self, d):
        dr = d["draft"]
        dr["lines"][0]["cents"] = 180000
        dr["lines"].insert(1, new("61000", cents_=120000, memo="Building C"))
        return dr

    def versions(self):
        db = database.SessionLocal()
        try:
            return db.query(models.AccountingEntryVersion).order_by(models.AccountingEntryVersion.at).all()
        finally:
            db.close()

    def test_a_split_posts_and_the_reconciled_line_is_the_same_line(self):
        d = self.open()
        self.assertEqual((d["mine"], d["kind"], d["locks"]), (True, "gl", {"r9002": "Reconciled in Intacct"}))
        s = self.save(d, self.split(d))
        self.assertEqual(self.fake.updates(), [])                           # nothing is sent by typing
        self.send(d, s["rev"])
        self.assertEqual(len(self.fake.updates()), 1)
        lines = self.fake.batches["5001"]["lines"]
        self.assertEqual([(ln["ACCOUNTNO"], ln["TRX_AMOUNT"]) for ln in lines], [("63501", "1800.00"), ("61000", "1200.00"), ("11000", "3000.00")])
        self.assertEqual((lines[2]["RECORDNO"], lines[2]["CLEARED"]), ("9002", "T"))
        v = self.versions()[0]
        self.assertEqual((v.outcome, v.by, v.reason, v.links), ("posted", BOOK, "Split by building", {"9001": "9001", "9002": "9002"}))
        self.assertEqual(self.open()["rev"], 1)                              # the next change starts from what Intacct holds now

    def test_an_allocation_is_split_here_and_never_sent_to_intacct(self):
        # Neil, 12/31/2026: every share is a line on screen, and posts as the plain line it is.
        d = self.open()
        dr = self.split(d)
        for ln in dr["lines"][:2]:
            ln["allocation"] = "BLDG"
        s = self.save(d, dr)
        self.assertEqual([ln["allocation"] for ln in self.open()["draft"]["lines"]], ["BLDG", "BLDG", ""])
        self.send(d, s["rev"])
        self.assertNotIn("ALLOCATION", self.fake.updates()[0])
        self.assertEqual([ln["TRX_AMOUNT"] for ln in self.fake.batches["5001"]["lines"]], ["1800.00", "1200.00", "3000.00"])

    def test_the_allocations_offered_stay_inside_the_callers_entities(self):
        def part(loc):
            return {"by": "percent", "value": "100", "location": loc}
        held, read = dict(ed._ALLOCATIONS), intacct_client.read_allocations
        both = [{"id": "A", "name": "", "kind": "percent", "why": "", "parts": [part("15000")]}, {"id": "B", "name": "", "kind": "percent", "why": "", "parts": [part("30000")]}]
        reach = ed._reach
        try:
            ed._ALLOCATIONS.update({"at": 0.0, "value": None})
            intacct_client.read_allocations = lambda: both
            self.assertEqual([a["id"] for a in self.call("allocations", method="get")["allocations"]], ["A", "B"])

            async def only(_who):
                return {"15000"}
            ed._reach = only
            self.assertEqual([a["id"] for a in self.call("allocations", method="get")["allocations"]], ["A"])

            def down():
                raise intacct_client.IntacctError("no answer")
            ed._ALLOCATIONS.update({"at": 0.0, "value": None})
            intacct_client.read_allocations = down
            got = self.call("allocations", method="get")
            self.assertEqual((got["allocations"], "did not give its allocations" in got["error"]), ([], True))
        finally:
            ed._reach, intacct_client.read_allocations = reach, read
            ed._ALLOCATIONS.update(held)

    def test_amounts_are_not_posted_while_switched_off_but_accounts_are(self):
        assumptions.ENTRY_EDIT_BOOKS = False
        d = self.open()
        s = self.save(d, self.split(d))
        rv = self.call(f"{d['id']}/review", rev=s["rev"])
        self.assertEqual(([p["code"] for p in rv["problems"]], rv["key"]), (["switched-off"], ""))
        self.call(f"{d['id']}/post", 428, rev=s["rev"], key="")
        self.assertEqual(self.fake.updates(), [])
        d = self.open(fresh=True)
        d["draft"]["lines"][0]["account"] = "61000"
        self.send(d, self.save(d, d["draft"], reason="")["rev"])
        self.assertEqual(self.fake.batches["5001"]["lines"][0]["ACCOUNTNO"], "61000")

    def test_the_switch_is_on_for_every_bookkeeper_unless_the_server_says_no(self):
        # Neil, 12/24/2026: "turn it on in prod for those who should be able to edit anyways".
        code = "import accounting_assumptions as a; print(a.ENTRY_EDIT_BOOKS)"
        for raw, says in ((None, "True"), ("false", "False"), ("true", "True")):
            env = {k: v for k, v in os.environ.items() if k != "NEXUS_ENTRY_EDIT_BOOKS"} | ({"NEXUS_ENTRY_EDIT_BOOKS": raw} if raw else {})
            self.assertEqual(subprocess.run([sys.executable, "-c", code], env=env, capture_output=True, text=True, cwd=os.path.dirname(os.path.abspath(__file__))).stdout.strip(), says)

    def test_a_line_off_ask_my_accountant_is_answered(self):
        _as(ANSWER)
        rv = self.client.post("/accounting/ask/lines/reclass", json={**base.body("L1", entry="IA-5001"), "toAccount": "61000"})
        self.assertEqual(rv.status_code, 200, rv.text)
        _as(BOOK)
        self.fake.renumber_changed = True
        d = self.open()
        self.assertEqual(d["waiting"], 1)
        d["draft"]["lines"][0]["account"] = "61000"
        self.send(d, self.save(d, d["draft"])["rev"])
        db = database.SessionLocal()
        try:
            r = db.query(models.AccountingAmaLineReview).filter(models.AccountingAmaLineReview.id == rv.json()["id"]).one()
            self.assertEqual((r.reclass_status, r.to_account), (ama_review.PUSHED, "61000"))
            self.assertEqual([c["by"] for c in ama_review.changed_by(db, "gone", "IA-5001")], [BOOK])
        finally:
            db.close()

    def test_only_bookkeepers_edit_and_one_at_a_time(self):
        _as(ANSWER)
        self.open(403)
        _as(BOOK)
        d = self.open()
        _as(BOOK2)
        other = self.open()
        self.assertEqual((other["mine"], other["id"], other["lockedBy"]), (False, d["id"], "Book Test"))
        self.save(d, d["draft"], expect=409)
        self.call(f"{d['id']}/review", 409, rev=d["rev"])
        self.call(f"{d['id']}/cancel", 409)
        _as(BOOK)
        self.call(f"{d['id']}/close", hold="an older window")
        _as(BOOK2)
        self.assertFalse(self.open()["mine"])
        _as(BOOK)
        self.call(f"{d['id']}/ping", hold=d["hold"])
        self.call(f"{d['id']}/ping", 409, hold="an older window")
        self.call(f"{d['id']}/close", hold=d["hold"])
        _as(BOOK2)
        self.assertTrue(self.open()["mine"])

    def test_a_lock_nobody_is_behind_lets_go_and_the_draft_is_kept(self):
        d = self.open()
        self.save(d, self.split(d))
        db = database.SessionLocal()
        db.query(models.AccountingEntryDraft).update({"lock_at": (datetime.now(timezone.utc) - timedelta(minutes=11)).isoformat()})
        db.commit()
        db.close()
        _as(BOOK2)
        got = self.open()
        self.assertEqual((got["mine"], len(got["draft"]["lines"]), got["startedBy"]), (True, 3, "Book Test"))
        _as(BOOK)
        self.save(d, d["draft"], expect=409)

    def test_two_windows_never_overwrite_each_other(self):
        d = self.open()
        self.save(d, d["draft"])
        self.save(d, d["draft"], expect=409)

    def test_an_entry_changed_in_intacct_meanwhile_sends_nothing(self):
        d = self.open()
        s = self.save(d, self.split(d))
        rv = self.call(f"{d['id']}/review", rev=s["rev"])
        self.fake.batches["5001"]["lines"][0]["DESCRIPTION"] = "changed by hand"
        got = self.call(f"{d['id']}/post", rev=s["rev"], key=rv["key"])
        self.assertEqual((got["outcome"], got["state"]), ("held", "editing"))
        self.assertEqual((self.fake.updates(), self.versions()), ([], []))
        self.assertTrue(self.open()["changedInIntacct"])
        self.assertEqual(self.open(fresh=True)["draft"]["lines"][0]["memo"], "changed by hand")

    def test_only_what_the_review_showed_is_posted_and_only_once(self):
        d = self.open()
        s = self.save(d, self.split(d))
        self.call(f"{d['id']}/post", 428, rev=s["rev"], key="made-up")
        rv = self.call(f"{d['id']}/review", rev=s["rev"])
        s2 = self.save(d, {**d["draft"]}, reason="Other", rev=s["rev"])
        self.call(f"{d['id']}/post", 428, rev=s2["rev"], key=rv["key"])       # typed on after the review
        got = self.send(d, s2["rev"])
        self.call(f"{d['id']}/post", 409, rev=got["rev"], key=rv["key"])      # pressed twice
        self.assertEqual(len(self.fake.updates()), 1)

    def test_a_lost_answer_is_read_back_and_never_sent_again(self):
        d = self.open()
        s = self.save(d, self.split(d))
        self.fake.lose_answer = True
        self.send(d, s["rev"], "posted")                                      # it went in: the read says so
        self.assertEqual(len(self.fake.updates()), 1)

    def test_a_request_that_never_arrived_waits_to_be_checked(self):
        d = self.open()
        s = self.save(d, self.split(d))
        self.fake.never_arrives = True
        got = self.send(d, s["rev"], "check")
        self.save(d, d["draft"], rev=got["rev"], expect=409)
        self.call(f"{d['id']}/cancel", 409)
        self.fake.never_arrives = False
        self.call(f"{d['id']}/check", 409)                                    # too soon to say it was not taken
        assumptions.ENTRY_CHECK_WAIT_SECONDS, was = 0, assumptions.ENTRY_CHECK_WAIT_SECONDS
        try:
            got = self.call(f"{d['id']}/check")
        finally:
            assumptions.ENTRY_CHECK_WAIT_SECONDS = was
        self.assertEqual((got["outcome"], got["state"]), ("failed", "editing"))
        self.send(d, got["rev"])
        self.assertEqual([v.outcome for v in self.versions()], ["check", "failed", "posted"])

    def test_a_refusal_keeps_the_draft_and_says_why(self):
        d = self.open()
        s = self.save(d, self.split(d))
        self.fake.fail_update = "You can only edit active accounts. Account 61000 on line no. 2 is no longer active."
        got = self.send(d, s["rev"], "failed")
        self.assertIn("no longer active", got["error"])
        self.assertIn("Account 61000 on this entry is not active in Intacct", got["help"]["what"])
        again = self.open()
        self.assertEqual((again["state"], len(again["draft"]["lines"])), ("editing", 3))

    def test_an_entry_that_reads_back_wrong_is_never_called_posted(self):
        d = self.open()
        s = self.save(d, self.split(d))
        self.fake.ignore_update = True
        got = self.send(d, s["rev"], "check")
        self.assertIn("Line 1: 3,000.00 debit in Intacct, 1,800.00 debit sent.", got["error"])

    def test_put_back_returns_the_entry_exactly(self):
        was = [(ln["ACCOUNTNO"], ln["TR_TYPE"], ln["TRX_AMOUNT"]) for ln in self.fake.batches["5001"]["lines"]]
        self.fake.renumber_changed = True
        d = self.open()
        dr = self.split(d)
        dr["lines"][0]["account"] = "61500"
        self.send(d, self.save(d, dr)["rev"])
        d = self.open()
        h = self.call(f"{d['id']}/history", method="get")["rows"]
        self.assertEqual((len(h), h[0]["byName"], h[0]["canPutBack"]), (1, "Book Test", True))
        b = self.call(f"{d['id']}/put-back", rev=d["rev"], versionId=h[0]["id"])
        self.assertIn("Put back as it was", b["reason"])
        self.send(d, b["rev"])
        self.assertEqual([(ln["ACCOUNTNO"], ln["TR_TYPE"], ln["TRX_AMOUNT"]) for ln in self.fake.batches["5001"]["lines"]], was)
        self.assertEqual(self.fake.batches["5001"]["lines"][1]["RECORDNO"], "9002")

    def test_put_back_after_a_post_that_had_to_be_checked(self):
        was = [(ln["ACCOUNTNO"], ln["TRX_AMOUNT"]) for ln in self.fake.batches["5001"]["lines"]]
        self.fake.renumber_changed = True
        d = self.open()
        dr = d["draft"]
        dr["lines"][0]["account"] = "61000"
        rev = self.save(d, dr)["rev"]
        read, broke = intacct_client.reread_gl_batch, []

        def flaky(key, *a):          # Intacct takes it, and reading it back fails once
            if self.fake.updates() and not broke:
                broke.append(1)
                raise intacct_client.IntacctUnsure("no answer")
            return read(key, *a)
        intacct_client.reread_gl_batch = flaky
        try:
            self.send(d, rev, "check")
            self.assertEqual(self.call(f"{d['id']}/check")["outcome"], "posted")
        finally:
            intacct_client.reread_gl_batch = read
        self.call(f"{d['id']}/check", 409)                          # settled once
        self.assertEqual([v.outcome for v in self.versions()], ["check", "posted"])
        d = self.open()
        h = self.call(f"{d['id']}/history", method="get")["rows"]
        b = self.call(f"{d['id']}/put-back", rev=d["rev"], versionId=next(r["id"] for r in h if r["canPutBack"]))
        self.assertEqual([(ln["record"] != "", ln["removed"]) for ln in b["draft"]["lines"]], [(True, False), (True, False)])      # the same lines, not new ones
        self.send(d, b["rev"])
        self.assertEqual([(ln["ACCOUNTNO"], ln["TRX_AMOUNT"]) for ln in self.fake.batches["5001"]["lines"]], was)

    def test_an_entry_the_ledger_stored_again_is_found_by_its_number(self):
        get = base.accounting._acct_get

        async def gone(path, params):
            if path.endswith("/entry"):
                raise base.accounting.UpstreamError(404, "entry not found")
            return await get(path, params)
        base.accounting._acct_get = gone
        self.open(424)
        self.assertEqual(self.open(entryNo="IA-5001")["base"]["lines"][0]["record"], "9001")
        base.posts(BOOK, BOOK2, base.LIMITED)
        _as(base.LIMITED)
        self.open(403, entryNo="IA-5001")

    def test_a_push_from_ask_my_accountant_can_be_put_back_too(self):
        _as(ANSWER)
        rv = self.client.post("/accounting/ask/lines/reclass", json={**base.body("L1", entry="IA-5001"), "entryId": self.eid, "toAccount": "61000"}).json()
        _as(BOOK)
        assumptions.AMA_RECLASS_MODE = "edit_original"
        r = self.client.post("/accounting/ask/reviews/push-now", json={"ids": [rv["id"]]})
        self.assertEqual(r.json()["results"][0]["outcome"], "edited", r.text)
        d = self.open()
        h = self.call(f"{d['id']}/history", method="get")["rows"]
        self.assertEqual([f["key"] for f in h[0]["changes"]["lines"][0]["fields"]], ["account"])
        b = self.call(f"{d['id']}/put-back", rev=d["rev"], versionId=h[0]["id"])
        self.assertEqual(b["draft"]["lines"][0]["account"], "63501")

    def test_balances_need_a_location(self):
        # A blank one reads as every entity's ledger (review, 01/01/2027).
        for pairs in ("61000|", "|15000", "61000|15000,61000|"):
            r = self.client.post("/accounting/entry-editor/balances", json={"date": "2026-12-31", "pairs": pairs})
            self.assertEqual(r.status_code, 400, r.text)
        self.assertEqual(self.client.post("/accounting/entry-editor/balances", json={"date": "2026-12-31", "pairs": "61000|15000"}).status_code, 200)
        _as(ANSWER)                                   # may not post
        self.assertEqual(self.client.post("/accounting/entry-editor/balances", json={"date": "2026-12-31", "pairs": "61000|15000"}).status_code, 403)

    def test_a_card_charge_is_split_on_its_transaction(self):
        self.fake.card_summary()
        self.fake.cards["801"]["lines"].pop()
        d = self.open()
        self.assertEqual((d["kind"], d["card"]["total"]), ("card", 300000))
        dr = d["draft"]
        dr["lines"][0]["cents"] = 100000
        dr["lines"].append(new("61000", cents_=200000))
        self.send(d, self.save(d, dr)["rev"])
        self.assertEqual([(ln["ACCOUNTNO"], ln["TRX_AMOUNT"]) for ln in self.fake.cards["801"]["lines"]], [("63501", "1000.00"), ("61000", "2000.00")])

    def test_a_combined_card_entry_asks_which_charge(self):
        self.fake.card_summary()
        self.fake.cards["802"] = {"head": {**self.fake.cards["801"]["head"], "RECORDNO": "802"}, "lines": [{**self.fake.cards["801"]["lines"][0], "RECORDNO": "8021", "RECORDKEY": "802"}]}
        got = self.open()
        self.assertEqual([c["charge"] for c in got["choose"]], ["801", "802"])
        self.assertEqual(self.open(charge="802")["kind"], "card")

    def test_a_person_limited_to_other_entities_cannot_open_it(self):
        base.posts(BOOK, BOOK2, base.LIMITED)
        _as(base.LIMITED)
        self.open(403)

    def test_put_back_never_reaches_an_entity_the_person_cannot_open(self):
        for x in self.fake.batches["5001"]["lines"]:
            x["CLEARED"] = ""
        d = self.open()
        dr = d["draft"]
        for x in dr["lines"]:
            x["location"] = "56000"
        self.send(d, self.save(d, dr)["rev"])
        for x in self.lines:
            x["location"] = "56000" if x["entry_id"] == self.eid else x["location"]
        vid = self.versions()[0].id
        base.posts(BOOK, BOOK2, base.LIMITED)
        _as(base.LIMITED)
        d = self.open()
        self.assertEqual(self.call(f"{d['id']}/history", method="get")["rows"], [])          # it was another entity's then
        self.call(f"{d['id']}/put-back", 403, rev=d["rev"], versionId=vid)
        self.assertEqual({x["location"] for x in self.open()["draft"]["lines"]}, {"56000"})
        d["draft"]["lines"][0]["location"] = "15000"
        self.save(d, d["draft"], rev=self.open()["rev"], expect=403)

    def test_a_support_file_is_only_ever_our_own_private_one(self):
        d = self.open()
        self.save(d, d["draft"], files=[{"name": "x", "url": "https://evil.example/x.pdf"}], expect=400)

    def test_the_entry_says_who_may_edit_it(self):
        self.assertTrue(self.client.get(f"/accounting/entry/{self.eid}").json()["mayEdit"])
        _as(ANSWER)
        self.assertFalse(self.client.get(f"/accounting/entry/{self.eid}").json()["mayEdit"])

    def test_with_the_push_off_it_says_what_it_would_send_and_sends_nothing(self):
        assumptions.AMA_PUSH_TO_INTACCT = False
        d = self.open()
        self.send(d, self.save(d, self.split(d))["rev"], "dry_run")
        self.assertEqual(self.fake.updates(), [])
        self.assertIn("<GLBATCH>", self.versions()[0].sent_xml)

    # ── Reconciled and closed, said plainly (Neil, 12/24/2026) ──
    def status(self, expect=200, **kw):
        r = self.client.get("/accounting/entry-editor/status", params={"entryId": self.eid, **kw})
        self.assertEqual(r.status_code, expect, r.text)
        return r.json()

    def test_the_entry_says_what_is_reconciled_and_that_its_period_is_open(self):
        self.fake.batches["5001"]["lines"][1]["CLRDATE"] = "10/31/2026"
        _as(ANSWER)                                   # anyone who may open it, not only a bookkeeper
        st = self.status()
        self.assertEqual((st["known"], st["canChange"], st["period"]["state"]), (True, True, "open"))
        self.assertEqual({k: (v["kind"], v["on"]) for k, v in st["lines"].items()}, {"9002": ("reconciled", "2026-10-31")})

    def test_a_closed_period_is_said_and_holds_the_entry(self):
        self.fake.opens["15000"] = "10/01/2026"
        st = self.status()
        self.assertEqual((st["period"]["state"], st["canChange"]), ("closed", False))
        self.assertIn("closed before 10/01/2026", st["period"]["text"])
        d = self.open()
        self.assertEqual((len(d["refusals"]), d["status"]["period"]["state"]), (1, "closed"))
        s = self.save(d, self.split(d))
        self.assertEqual(self.call(f"{d['id']}/review", rev=s["rev"])["key"], "")
        self.assertEqual(self.fake.updates(), [])

    def test_a_period_intacct_does_not_answer_for_is_never_called_open(self):
        self.fake.no_opens = True
        st = self.status()
        self.assertEqual((st["period"]["state"], st["canChange"]), ("unknown", True))
        ed._OPENS.update({"at": 0.0})
        self.fake.no_opens, self.fake.opens = False, {"15000": "", "30000": "01/01/2026"}      # no day given for the entry's own entity
        self.assertEqual(self.status()["period"]["state"], "unknown")

    def test_an_entry_never_moves_into_a_closed_period(self):
        d = self.open()
        d["draft"]["header"]["date"] = "2026-08-31"
        rv = self.call(f"{d['id']}/review", rev=self.save(d, d["draft"])["rev"])
        self.assertIn("closed", [p["code"] for p in rv["problems"]])

    # ── A new entry (Neil, 12/24/2026) ──
    def fresh(self, *lines, day="2026-09-30", **head):
        d = self.call("new")
        d["draft"]["header"].update({"date": day, "description": "Nexus test entry", **head})
        d["draft"]["lines"] = list(lines) or [new("61000", cents_=100, lid="n1", memo="test"), new("62411", side=-1, cents_=100, lid="n2", memo="test")]
        return d, self.save(d, d["draft"], reason="")

    def test_a_new_entry_goes_in_once_and_is_read_back(self):
        d, s = self.fresh()
        self.assertEqual((d["kind"], d["base"]["lines"], d["draft"]["header"]["journal"], d["status"]["lines"]), ("new", [], "GJCA", {}))
        got = self.send(d, s["rev"])
        self.assertEqual((got["entryNo"], got["state"], len(self.fake.creates()), self.fake.updates()), ("IA-7002", "posted", 1, []))
        b = self.fake.batches["7002"]
        self.assertEqual((b["head"]["JOURNAL"], b["head"]["BATCH_DATE"], b["head"]["BATCH_TITLE"], b["head"]["STATE"]), ("GJCA", "09/30/2026", "Nexus test entry", "Posted"))
        self.assertIn(f"Nexus {d['ref']}: entry made in Nexus by ", b["head"]["HISTORY_COMMENT"])
        self.assertEqual([(x["ACCOUNTNO"], x["TR_TYPE"], x["TRX_AMOUNT"], x["CURRENCY"], x["LOCATION"]) for x in b["lines"]],
                         [("61000", "1", "1.00", "USD", "15000"), ("62411", "-1", "1.00", "USD", "15000")])
        v = self.versions()[0]
        self.assertEqual((v.outcome, v.by, v.entry_key, v.entry_no, v.before["lines"]), ("posted", BOOK, "gl:7002", "IA-7002", []))
        self.assertEqual(self.client.get("/accounting/entry-editor/drafts").json()["drafts"], [])

    def test_once_made_it_is_an_entry_like_any_other(self):
        d, s = self.fresh()
        self.send(d, s["rev"])
        keep = base.accounting._acct_get                       # Nexus's own copy has it after its next sync; it opens by its number now

        async def not_yet(path, params):
            if path.endswith("/entry"):
                raise base.accounting.UpstreamError(404, "gone")
            return await keep(path, params)
        base.accounting._acct_get = not_yet
        try:
            e = self.call("open", entryId=d["id"], entryNo="IA-7002")
        finally:
            base.accounting._acct_get = keep
        self.assertEqual((e["kind"], [ln["cents"] for ln in e["draft"]["lines"]]), ("gl", [100, 100]))
        rows = self.client.get(f"/accounting/entry-editor/{e['id']}/history").json()["rows"]
        self.assertEqual([(r["made"], r["canPutBack"]) for r in rows], [(True, False)])
        self.call(f"{e['id']}/put-back", 404, rev=e["rev"], versionId=rows[0]["id"])

    def test_a_new_entry_needs_everything_an_entry_needs(self):
        d = self.call("new")
        rv = self.call(f"{d['id']}/review", rev=self.save(d, d["draft"], reason="")["rev"])
        self.assertEqual({p["code"] for p in rv["problems"]}, {"nothing", "head", "lines"})
        d, s = self.fresh(new("61000", cents_=101, lid="n1"), new("62411", side=-1, cents_=100, lid="n2"))
        self.assertIn("balance", [p["code"] for p in self.call(f"{d['id']}/review", rev=s["rev"])["problems"]])
        d, s = self.fresh(day="2026-08-31")
        self.assertIn("closed", [p["code"] for p in self.call(f"{d['id']}/review", rev=s["rev"])["problems"]])
        d, s = self.fresh(journal="")
        self.assertIn("head", [p["code"] for p in self.call(f"{d['id']}/review", rev=s["rev"])["problems"]])
        self.assertEqual(self.fake.creates(), [])

    def test_a_lost_answer_finds_the_new_entry_and_never_makes_a_second(self):
        self.fake.lose_answer = True
        d, s = self.fresh()
        self.assertEqual(self.send(d, s["rev"])["entryNo"], "IA-7002")
        self.assertEqual(len(self.fake.creates()), 1)

    def test_a_yes_without_a_number_is_found_too(self):
        self.fake.create_says = "nothing"
        d, s = self.fresh()
        self.assertEqual(self.send(d, s["rev"])["entryNo"], "IA-7002")

    def test_a_new_entry_that_never_arrived_can_be_posted_again(self):
        self.fake.never_arrives = True
        d, s = self.fresh()
        self.assertEqual(self.send(d, s["rev"], outcome="check")["state"], "check")
        self.call(f"{d['id']}/check", 409)                     # too soon to say
        self._age_plan(d["id"])
        self.fake.never_arrives = False
        got = self.call(f"{d['id']}/check")
        self.assertEqual((got["outcome"], got["state"]), ("failed", "editing"))
        self.assertEqual(self.send(d, got["rev"])["entryNo"], "IA-7002")
        self.assertEqual(sum(1 for b in self.fake.batches.values() if b["head"]["BATCH_TITLE"] == "Nexus test entry"), 1)

    def test_an_entry_made_under_another_name_is_never_called_not_made(self):
        # Intacct cuts the description short and the answer is lost: it is there, so it may not be sent again.
        self.fake.never_arrives = True
        d, s = self.fresh()
        self.send(d, s["rev"], outcome="check")
        self.fake.never_arrives = False
        key = self.fake.make(self.fake.creates()[0])
        self.fake.batches[key]["head"]["BATCH_TITLE"] = "Nexus test"
        self._age_plan(d["id"])
        got = self.call(f"{d['id']}/check")
        self.assertEqual(got["outcome"], "check")
        self.assertIn("IA-7002: Description: Nexus test in Intacct, Nexus test entry sent.", got["error"])

    def test_an_answer_that_comes_in_late_never_makes_the_entry_twice(self):
        self.fake.never_arrives = True
        d, s = self.fresh()
        self.send(d, s["rev"], outcome="check")
        self._age_plan(d["id"])
        self.fake.never_arrives = False
        rev = self.call(f"{d['id']}/check")["rev"]
        self.fake.make(self.fake.creates()[0])                 # only now does Intacct finish it
        rv = self.call(f"{d['id']}/review", rev=rev)
        self.assertEqual(([p["code"] for p in rv["problems"]], rv["key"]), (["twin"], ""))
        self.assertIn("IA-7002", rv["problems"][0]["text"])

    def test_a_new_entry_intacct_refuses_stays_a_draft(self):
        self.fake.fail_update = "Location 15000 is not allowed"
        d, s = self.fresh()
        got = self.send(d, s["rev"], outcome="failed")
        self.assertEqual((got["state"], got["entryNo"]), ("editing", ""))
        mine = self.client.get("/accounting/entry-editor/drafts").json()
        self.assertEqual((mine["may"], [(x["id"], x["cents"]) for x in mine["drafts"]]), (True, [(d["id"], 100)]))
        self.assertEqual(self.call("new", draftId=d["id"])["draft"]["lines"][0]["account"], "61000")
        _as(BOOK2)                                             # another bookkeeper's draft is theirs
        self.call("new", 404, draftId=d["id"])
        self.assertEqual(self.client.get("/accounting/entry-editor/drafts").json()["drafts"], [])
        _as(ANSWER)
        self.call("new", 403)
        self.assertFalse(self.client.get("/accounting/entry-editor/drafts").json()["may"])

    # ── Nobody waits for the post (12/29/2026) ──
    def later(self, d, rev):
        """Post with `background`: (the answer given at once, what it came to)."""
        key = self.call(f"{d['id']}/review", rev=rev)["key"]

        async def go():
            who = {"email": BOOK, "allowed": None, "editor": True, "user": {"email": BOOK, "level": 5}}
            first = await ed.post(d["id"], ed.PostBody(rev=rev, key=key, background=True), who)
            await asyncio.gather(*list(ed._running))
            return first
        first = asyncio.run(go())
        self.assertEqual((first["outcome"], first["state"]), ("posting", "posting"))
        return self.client.get(f"/accounting/entry-editor/{d['id']}/post-state").json()

    def bells(self):
        db = database.SessionLocal()
        try:
            N = models.NexusNotification
            return [(n.recipient, n.title, bool(n.actioned), n.action) for n in db.query(N).filter(N.title.like("Journal Entry:%")).order_by(N.created_at).all()]
        finally:
            db.close()

    def test_a_post_nobody_waits_for_goes_in_once_and_rings_nobody(self):
        d, s = self.fresh()
        got = self.later(d, s["rev"])
        self.assertEqual((got["outcome"], got["state"], got["entryNo"][:3]), ("posted", "posted", "IA-"))
        self.assertEqual(self.bells(), [])
        self.call(f"{d['id']}/post", 409, rev=s["rev"], key="k")          # pressed again: it is closed

    def test_a_post_that_is_refused_later_rings_whoever_pressed_it(self):
        self.fake.fail_update = "Location 15000 is not allowed"
        d, s = self.fresh()
        got = self.later(d, s["rev"])
        self.assertEqual((got["outcome"], got["state"]), ("failed", "editing"))
        self.assertIn("not allowed", got["error"])
        (to, title, done, action), = self.bells()
        self.assertEqual((to, title, done), (BOOK, "Journal Entry: Nexus test entry Was Not Posted", False))
        self.assertIn(f"write-entries:draft:{d['id']}", action)
        self.assertTrue(self.owed(d["id"]))
        self.fake.fail_update = ""
        self.later(d, self.call("new", draftId=d["id"])["rev"])           # posted again: the bell is settled
        self.assertEqual([b[2] for b in self.bells()], [True])

    def owed(self, draft_id):
        db = database.SessionLocal()
        try:
            return ed.bell_accounting._entry_post(db, SimpleNamespace(ref_id=draft_id), {})
        finally:
            db.close()

    def test_a_post_cut_off_by_a_restart_becomes_one_to_check(self):
        d, s = self.fresh()
        db = database.SessionLocal()
        row = db.get(models.AccountingEntryDraft, d["id"])
        row.state, row.plan = "posting", {"at": datetime.now(timezone.utc).isoformat()}
        db.commit()
        self.assertEqual(ed.settle_stopped_posts(), 0)                    # still under way
        row = db.get(models.AccountingEntryDraft, d["id"])
        row.plan = {"at": (datetime.now(timezone.utc) - timedelta(hours=1)).isoformat()}
        db.commit()
        db.close()
        self.assertEqual((ed.settle_stopped_posts(), ed.settle_stopped_posts()), (1, 0))
        self.assertEqual([b[1] for b in self.bells()], ["Journal Entry: Nexus test entry - Check It In Intacct"])
        self.assertTrue(self.owed(d["id"]))
        self.assertEqual(self.fake.updates(), [])                         # nothing is sent by itself

    def test_a_new_entry_across_entities_names_the_first_lines_entity(self):
        d, s = self.fresh(new("61000", cents_=100, lid="n1"), new("62411", side=-1, cents_=100, lid="n2", loc="30000"))
        rv = self.call(f"{d['id']}/review", rev=s["rev"])
        self.assertEqual((rv["problems"], rv["sourceEntity"]), ([], "15000"))
        self.send(d, s["rev"])
        self.assertEqual(len(self.fake.batches["7002"]["lines"]), 4)

    def crossed(self):
        """The live test of 12/24/2026 (entry 97445): an entry whose one line went to another entity, opened again."""
        async def parents():
            return PARENTS
        self.addCleanup(setattr, ed, "_location_parents", ed._location_parents)
        ed._location_parents = parents
        for x in self.fake.batches["5001"]["lines"]:
            x["CLEARED"] = "F"
        d = self.open()
        dr = d["draft"]
        dr["lines"][0]["location"] = "30001"
        self.send(d, self.save(d, dr)["rev"])
        self.assertEqual([(x["ACCOUNTNO"], x.get("IETYPE", "")) for x in self.fake.batches["5001"]["lines"]], [("63501", ""), ("11000", ""), ("21503", "1"), ("13517", "1")])
        return self.open()

    def test_an_entry_across_entities_is_edited_again_and_intacct_writes_its_own_lines(self):
        d = self.crossed()
        self.assertEqual((d["refusals"], len(d["draft"]["lines"])), ([], 2))                  # it read "A line carries IETYPE" and could only be looked at
        self.assertEqual([(x["account"], x["side"], x["cents"], x["location"]) for x in d["interEntity"]], [("21503", -1, 300000, "30001"), ("13517", 1, 300000, "15000")])
        dr = d["draft"]
        dr["lines"][0]["cents"] = dr["lines"][1]["cents"] = 250000
        s = self.save(d, dr)
        self.assertEqual(self.call(f"{d['id']}/review", rev=s["rev"])["sourceEntity"], "15000")
        self.send(d, s["rev"])
        sent = self.fake.updates()[-1]
        self.assertEqual((sent.count("<GLENTRY>"), "21503" in sent, "<BASELOCATION_NO>15000</BASELOCATION_NO>" in sent), (2, False, True))
        self.assertEqual([(x["ACCOUNTNO"], x["TRX_AMOUNT"]) for x in self.fake.batches["5001"]["lines"]],
                         [("63501", "2500.00"), ("11000", "2500.00"), ("21503", "2500.00"), ("13517", "2500.00")])

    def test_the_source_entity_is_the_persons_to_pick_as_in_intacct(self):
        async def parents():
            return PARENTS
        self.addCleanup(setattr, ed, "_location_parents", ed._location_parents)
        ed._location_parents = parents
        # One company paid for two others, but its line was typed last.
        d, s = self.fresh(new("61000", cents_=100, lid="n1", loc="32000"), new("62411", cents_=300, lid="n2", loc="30001"), new("11000", side=-1, cents_=400, lid="n3"))
        self.assertEqual(self.call(f"{d['id']}/review", rev=s["rev"])["sourceEntity"], "32000")          # the rule: the first line's
        d2 = self.call("new", draftId=d["id"])
        d2["draft"]["header"]["source"] = "57000"
        s = self.save(d2, d2["draft"], reason="")
        self.assertEqual([p["code"] for p in self.call(f"{d['id']}/review", rev=s["rev"])["problems"]], ["entity"])
        d2["draft"]["header"]["source"] = "15000"
        s = self.save(d2, d2["draft"], reason="", rev=s["rev"])
        self.assertEqual(self.call(f"{d['id']}/review", rev=s["rev"])["sourceEntity"], "15000")
        self.send(d, s["rev"])
        got = next(b for k, b in self.fake.batches.items() if k.startswith("7"))["lines"]
        self.assertEqual([(x["LOCATION"], x["TR_TYPE"], x["TRX_AMOUNT"], x["DESCRIPTION"]) for x in got if x.get("IETYPE")],
                         [("32000", "-1", "1.00", "Inter-entity due to: 15000"), ("15000", "1", "1.00", "Inter-entity due from: 15000"),
                          ("30001", "-1", "3.00", "Inter-entity due to: 15000"), ("15000", "1", "3.00", "Inter-entity due from: 15000")])

    def test_every_line_intacct_adds_is_checked_not_only_that_the_entities_balance(self):
        lines = [("12000", -400), ("32000", 100), ("30001", 300)]
        good = [("32000", -100), ("12000", 100), ("30001", -300), ("12000", 300)]
        p = {"30001": "30000", "12001": "12000"}
        self.assertEqual(ama_review.pair_problems(lines, good, "12000", p), [])
        self.assertEqual(ama_review.pair_problems([*lines, ("30001", 50), ("30001", -50)], [*good, ("30001", -50), ("12000", 50), ("30001", 50), ("12000", -50)], "12000", p), [])
        # Balanced in every entity, but owed through the wrong one: 30000 owes 32000 instead of 12000.
        wrong = [("12000", 400), ("30001", -400), ("30001", 100), ("32000", -100)]
        self.assertEqual({e: sum(c for loc, c in [*lines, *wrong] if ama_review.entity_of(loc, p) == e) for e in ("12000", "30000", "32000")}, {"12000": 0, "30000": 0, "32000": 0})
        self.assertIn("not the ones this entry needs", ama_review.pair_problems(lines, wrong, "12000", p)[0])

    def test_entities_that_were_balanced_by_hand_can_be_given_a_source(self):
        e = entry(gl(9001, "62410", 1, 5000, "15000"), gl(9002, "11301", -1, 5000, "15001"), gl(9003, "62410", 1, 700, "30000"), gl(9004, "21503", -1, 700, "30001"))
        d = ee.base_draft(e)
        d["lines"][0]["location"] = "30000"
        self.assertEqual(codes(e, d), ["entity"])
        d["header"]["source"] = "15000"
        self.assertEqual(codes(e, d), [])
        self.assertEqual(ee.source_entity(e, ee.clean(e, d), PARENTS), ("15000", []))

    def test_an_entry_across_entities_goes_back_into_one(self):
        d = self.crossed()
        v = self.client.get(f"/accounting/entry-editor/{d['id']}/history").json()["rows"][-1]
        got = self.call(f"{d['id']}/put-back", rev=d["rev"], versionId=v["id"])
        s = self.save({**d, "rev": got["rev"]}, got["draft"], reason="Put it back")
        self.assertEqual(self.call(f"{d['id']}/review", rev=s["rev"])["sourceEntity"], "")
        self.send(d, s["rev"])
        self.assertEqual([(x["ACCOUNTNO"], x["LOCATION"]) for x in self.fake.batches["5001"]["lines"]], [("63501", "15000"), ("11000", "15000")])

    def test_the_review_names_the_source_before_a_reason_is_typed(self):
        d = self.crossed()
        for ln in d["draft"]["lines"]:
            ln["cents"] += 100
        s = self.save(d, d["draft"], reason="")
        rv = self.call(f"{d['id']}/review", rev=s["rev"])
        self.assertEqual(([p["code"] for p in rv["problems"]], rv["sourceEntity"], rv["key"]), (["reason"], "15000", ""))

    def test_what_intacct_leaves_between_entities_is_never_called_posted(self):
        d = self.crossed()
        e = intacct_client.reread_gl_batch("5001")
        dr = d["draft"]
        dr["lines"][0]["location"] = "15000"
        back = {**e, "lines": [{**e["lines"][0], "carry": {**e["lines"][0]["carry"], "LOCATION": "15000"}, "location": "15000"}, e["lines"][1]]}
        self.assertEqual(ee.verify(e, ee.clean(e, dr), back, PARENTS)[0], [ama_review.LEFT_OVER])
        self.assertEqual(ee.verify(e, ee.clean(e, dr), {k: v for k, v in back.items() if k != "interEntity"}, PARENTS)[0], [])
        # Intacct's lines the wrong way round: the entities do not balance, and it says so.
        odd = {**e, "interEntity": [{**x, "carry": {**x["carry"], "TR_TYPE": str(-x["trType"])}} for x in e["interEntity"]]}
        self.assertIn("could not be confirmed", ee.verify(e, ee.clean(e, ee.base_draft(e)), odd, PARENTS, "15000")[0][0])

    def test_a_line_that_only_half_looks_like_intacct_s_own_still_refuses(self):
        self.crossed()
        self.fake.batches["5001"]["lines"][2]["DESCRIPTION"] = "Typed by a person"
        self.assertIn("IETYPE", self.open()["refusals"][0])

    def test_intacct_s_own_line_reconciled_holds_the_entry(self):
        self.crossed()
        self.fake.batches["5001"]["lines"][2]["CLEARED"] = "T"
        self.assertIn("added to balance the entities is reconciled", self.open()["refusals"][0])

    def test_an_entry_from_another_module_says_why_it_is_only_read(self):
        self.fake.batches["5001"]["head"]["MODULE"] = "3.AP"
        st = self.client.get("/accounting/entry-editor/status", params={"entryId": self.eid}).json()
        self.assertEqual((st["canChange"], st["transactionNo"]), (False, "1294340"))
        self.assertIn("Accounts Payable", st["why"])

    def test_a_missing_dimension_says_which_line_needs_what(self):
        self.fake.fail_update = "This transaction is missing the Department dimension for the Account 61601 on line no. 1 [Support ID: x] - Select a Department dimension and save your transaction."
        d = self.open()
        got = self.send(d, self.save(d, self.split(d))["rev"], "failed")
        self.assertEqual(got["help"]["fix"], "Pick the Department on line 1, then send it again.")

    def test_a_new_entry_takes_only_a_journal_that_is_there(self):
        keep = base.accounting._acct_get

        async def journals(path, params):
            if path.endswith("/journals"):
                return {"ok": True, "journals": [{"symbol": "GJ", "title": "General Journal", "kind": "accrual"}, {"symbol": "GJCA", "title": "Cash and Accrual", "kind": "both"},
                                                 {"symbol": "STAT", "title": "Statistical", "kind": "statistical"}]}
            return await keep(path, params)
        base.accounting._acct_get = journals
        try:
            d, s = self.fresh(journal="STAT")
            self.assertEqual([j["symbol"] for j in d["journals"]], ["GJCA", "GJ"])
            self.assertEqual([p["code"] for p in self.call(f"{d['id']}/review", rev=s["rev"])["problems"]], ["head"])
        finally:
            base.accounting._acct_get = keep

    def test_a_new_entry_left_empty_leaves_nothing_behind(self):
        d = self.call("new")
        self.call(f"{d['id']}/close", hold=d["hold"])
        self.assertEqual(self.client.get("/accounting/entry-editor/drafts").json()["drafts"], [])

    def test_a_new_entry_is_on_the_manual_list_under_the_person(self):
        from routers import accounting_manual_je as mje
        d, s = self.fresh()
        self.send(d, s["rev"])
        self.assertEqual(mje._made_in_nexus(), {"7002": BOOK})

    def _age_plan(self, did):
        db = database.SessionLocal()
        try:
            d = db.query(models.AccountingEntryDraft).filter(models.AccountingEntryDraft.id == did).first()
            d.plan = {**d.plan, "at": "2026-12-01T00:00:00+00:00"}
            db.commit()
        finally:
            db.close()


if __name__ == "__main__":
    unittest.main()
