"""The journal entry editor (Neil, 12/23/2026) - as tests.

The rules (entry_edit, pure), then the routes against StrictIntacct: the fake
the AMA push tests use, made to behave the way the real one did on 56 pushes -
a reconciled line may not be deleted, a line whose account changed may come
back with a new number, and an answer can be lost after the change went in.
Nothing leaves the process.

    python -m pytest test_accounting_entry_edit.py -q
"""
import os
import re
import unittest
from datetime import datetime, timedelta, timezone

import httpx

import accounting_assumptions as assumptions
import ama_review
import database
import entry_edit as ee
import intacct_client
import models
import test_accounting_ask_review as base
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
        self.batches["5001"]["head"]["TRANSACTIONSOURCE"] = ""
        self.batches["5001"]["lines"][1]["CLEARED"] = "T"

    def __call__(self, url, body):
        fn = re.search(r'<function controlid="[^"]+">(.*)</function>', body, re.S).group(1)
        write = fn.startswith("<update>") or fn.startswith("<update_cctransaction ")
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
            for m in (models.AccountingEntryDraft, models.AccountingEntryVersion):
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

    def test_it_can_be_on_for_the_person_testing_it_alone(self):
        assumptions.ENTRY_EDIT_BOOKS = frozenset({BOOK2})
        d = self.open()
        self.assertFalse(d["booksOn"])
        s = self.save(d, self.split(d))
        self.assertEqual([p["code"] for p in self.call(f"{d['id']}/review", rev=s["rev"])["problems"]], ["switched-off"])
        self.call(f"{d['id']}/cancel")
        _as(BOOK2)
        d = self.open()
        self.assertTrue(d["booksOn"])
        self.send(d, self.save(d, self.split(d))["rev"])
        self.assertEqual(len(self.fake.updates()), 1)

    def test_how_the_switch_is_read(self):
        was = os.environ.pop("NEXUS_ENTRY_EDIT_BOOKS", None)
        try:
            for raw, says in (("", False), ("false", False), ("true", True), (" Neil@x.com , b@x.com,", frozenset({"neil@x.com", "b@x.com"}))):
                os.environ["NEXUS_ENTRY_EDIT_BOOKS"] = raw
                self.assertEqual(assumptions._on_for("NEXUS_ENTRY_EDIT_BOOKS"), says)
        finally:
            os.environ.pop("NEXUS_ENTRY_EDIT_BOOKS", None)
            if was is not None:
                os.environ["NEXUS_ENTRY_EDIT_BOOKS"] = was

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
        _as(base.EDITOR)
        self.client.put("/accounting/ask/settings", json={"bookkeepers": [BOOK, BOOK2, base.LIMITED]})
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
        _as(base.EDITOR)
        self.client.put("/accounting/ask/settings", json={"bookkeepers": [BOOK, BOOK2, base.LIMITED]})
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
        _as(base.EDITOR)
        self.client.put("/accounting/ask/settings", json={"bookkeepers": [BOOK, BOOK2, base.LIMITED]})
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


if __name__ == "__main__":
    unittest.main()
