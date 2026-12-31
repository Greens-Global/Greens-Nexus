"""Accounting > Tools > Journal Entries (Neil, 12/30/2026): a reversal date,
support files in Intacct, Copy, Reverse, templates and the balances - against
the same strict fake Intacct the entry editor's tests use. Nothing leaves the
process.

    python -m pytest test_accounting_journal_entries.py -q
"""
import base64
import re
import subprocess
import sys
import unittest

import httpx

import accounting_assumptions as assumptions
import database
import entry_edit as ee
import entry_templates as et
import intacct_client
import models
import test_accounting_entry_edit as base
from routers import accounting, accounting_entry_edit as ed
from test_accounting_ask_review import ANSWER, BOOK, BOOK2, LIMITED, _as

new, PARENTS = base.new, base.PARENTS
FILE = {"name": "Oncor bill.pdf", "url": f"{ed._STORAGE}oncor.pdf", "size": "2 KB"}


class Words(unittest.TestCase):
    def test_the_last_day_stays_the_last_day(self):
        self.assertEqual([et.due_day("2026-12-31", "month", n) for n in (1, 2, 4)], ["2027-01-31", "2027-02-28", "2027-04-30"])
        self.assertEqual([et.due_day("2026-01-30", "month", n) for n in (1, 2)], ["2026-02-28", "2026-03-30"])
        self.assertEqual((et.due_day("2026-12-15", "quarter", 1), et.due_day("2024-02-29", "year", 1)), ("2027-03-15", "2025-02-28"))
        self.assertEqual((et.next_due("2026-12-31", "month", "2027-02-28"), et.next_due("2026-12-31", "", "2026-12-31")), ("2027-03-31", ""))

    def test_the_month_in_the_words_moves_and_any_other_date_does_not(self):
        for was, now in (("Accrued Electricity - December 2026", "Accrued Electricity - January 2027"), ("ACCR DEC 2026", "ACCR JAN 2027"), ("Rent 12/2026", "Rent 01/2027"),
                         ("FMV as of 12/31/2026", "FMV as of 01/31/2027"), ("2026 Depreciation", "2027 Depreciation"), ("Fix May 2026", "Fix May 2026"), ("Bill of 03/04/2026", "Bill of 03/04/2026"),
                         ("Office supplies", "Office supplies")):
            self.assertEqual(et.move_words(was, "2026-12-31", "2027-01-31"), now)

    def test_the_reversal_follows_the_day(self):
        self.assertEqual(et.reverse_day("2026-12-31", "2027-01-01", "2027-01-31"), "2027-02-01")
        self.assertEqual(et.reverse_day("2026-12-10", "2026-12-20", "2027-01-10"), "2027-01-20")
        self.assertEqual(et.reverse_day("2026-12-31", "", "2027-01-31"), "")

    def test_an_opposite_entry_is_told_by_its_lines_not_its_words(self):
        a = base.entry(base.gl(1, "62410", 1, 500, DESCRIPTION="paint"), base.gl(2, "11301", -1, 500))
        b = base.entry(base.gl(3, "11301", 1, 500), base.gl(4, "62410", -1, 500, DESCRIPTION="Reversed - paint"))
        self.assertTrue(ee.opposite(a, b))
        self.assertFalse(ee.opposite(a, a))
        self.assertFalse(ee.opposite(a, base.entry(base.gl(3, "11301", 1, 500), base.gl(4, "62410", -1, 499))))

    def test_a_moved_due_account_is_said(self):
        after = {"interEntity": [{"memo": "Inter-entity due to: 12000", "accountNo": "21505"}, {"memo": "Inter-entity due from: 56000", "accountNo": "13516"}]}
        known = {"12000": {"to": {"account": "21503"}}, "56000": {"from": {"account": "13516"}}}
        self.assertEqual(ee.due_accounts_moved(after, known), ["Intacct put the due to 12000 line on account 21505, not 21503 as before."])
        self.assertEqual(ee.due_accounts_moved(after, {}), [])

    def test_the_files_go_as_intacct_asks(self):
        xml = intacct_client.attachments_xml("NX-1", "Accrual & more", [("Oncor bill.final.PDF", b"%PDF"), ("notes", b"hi")])
        self.assertIn("<supdocid>NX-1</supdocid><supdocname>Accrual &amp; more</supdocname><supdocfoldername>Nexus</supdocfoldername>", xml)
        self.assertEqual(re.findall(r"<attachmentname>(.*?)</attachmentname><attachmenttype>(.*?)</attachmenttype><attachmentdata>(.*?)</attachmentdata>", xml),
                         [("Oncor bill final", "pdf", base64.b64encode(b"%PDF").decode()), ("notes", "txt", base64.b64encode(b"hi").decode())])


class Intacct(base.StrictIntacct):
    """What the ledger shows of the real one (12/30/2026): a reversal date makes
    the opposite entry at once, right after it, "Reversed - ..." on that day."""
    def __init__(self):
        super().__init__()
        self.reverses = True
        self.docs, self.refuse_files, self.lose_files, self.keeps_files = {}, "", False, True

    def _no(self, words):
        return httpx.Response(200, text=("<response><control><status>success</status></control><operation><authentication><status>success</status></authentication><result>"
                                         f"<status>failure</status><errormessage><error><description2>{words}</description2></error></errormessage></result></operation></response>"))

    def __call__(self, url, body):
        fn = re.search(r'<function controlid="[^"]+">(.*)</function>', body, re.S).group(1)
        m = re.search(r"JOURNAL = '(\w+)' AND BATCH_TITLE like 'Reversed%' AND BATCH_DATE &gt;= '(\d\d)/(\d\d)/(\d{4})'", fn)
        if m:
            self.calls.append(fn)
            since = f"{m[4]}-{m[2]}-{m[3]}"
            rows = [b["head"] for b in self.batches.values() if b["head"]["JOURNAL"] == m[1] and b["head"]["BATCH_TITLE"].startswith("Reversed") and ed.intacct_client._iso_us(b["head"]["BATCH_DATE"]) >= since]
            return httpx.Response(200, text=self._ok(self._data("GLBATCH", rows)))
        if fn.startswith("<create_supdocfolder>"):
            self.calls.append(fn)
            return self._no("The folder is there already")
        if fn.startswith("<create_supdoc>"):
            self.calls.append(fn)
            if self.lose_files:
                raise httpx.ReadTimeout("no answer")
            if self.refuse_files:
                return self._no(self.refuse_files)
            key = re.search(r"<supdocid>(.*?)</supdocid>", fn).group(1)
            self.docs[key] = fn.count("<attachment>")
            return httpx.Response(200, text=self._ok(f"<key>{key}</key>"))
        return super().__call__(url, body)

    def make(self, fn):
        key = super().make(fn)
        b = self.batches[key]
        if not self.keeps_files:
            b["head"].pop("SUPDOCID", None)
        day = b["head"].pop("REVERSEDATE", "")
        if day and self.reverses:
            k = str(int(key) + 1)
            self.batches[k] = {"head": {**b["head"], "RECORDNO": k, "BATCHNO": "99" + k, "BATCH_DATE": day, "BATCH_TITLE": f"Reversed - {b['head']['BATCH_TITLE']}"},
                               "lines": [{**x, "RECORDNO": f"{k}{n}", "BATCHNO": k, "TR_TYPE": "-1" if x["TR_TYPE"] == "1" else "1"} for n, x in enumerate(b["lines"], start=1)]}
        return key

    def sent(self, start):
        return [c for c in self.calls if c.startswith(start)]


class Page(base.Editor):
    """The page's own tests; the editor's stay in their file."""
    def setUp(self):
        super().setUp()
        self.fake = Intacct()
        intacct_client._default_post = self.fake
        intacct_client._folder_made = False
        self._bytes, ed._file_bytes = ed._file_bytes, lambda url, room: b"%PDF-1.4"
        ed._DUE.clear()
        self._parents = ed._location_parents

        async def parents():
            return PARENTS
        ed._location_parents = parents

    def tearDown(self):
        ed._file_bytes, ed._location_parents = self._bytes, self._parents
        super().tearDown()

    def _wipe(self):
        super()._wipe()
        db = database.SessionLocal()
        try:
            db.query(models.AccountingEntryTemplate).delete(synchronize_session=False)
            db.commit()
        finally:
            db.close()

    def codes(self, d, rev):
        return [p["code"] for p in self.call(f"{d['id']}/review", rev=rev)["problems"]]

    def home(self):
        return self.client.get("/accounting/entry-editor/home").json()

    # ── A reversal date ──
    def test_an_accrual_goes_in_with_its_reversal_and_both_are_read_back(self):
        d, s = self.fresh(reverse="2026-10-01")
        got = self.send(d, s["rev"])
        self.assertEqual((got["entryNo"], got["note"]), ("IA-7002", ""))
        self.assertIn("<REVERSEDATE>10/01/2026</REVERSEDATE>", self.fake.creates()[0])
        p, = self.home()["posted"]
        self.assertEqual((p["entryNo"], p["number"], p["reverseOn"], p["note"], p["cents"]), ("IA-7002", "997002", "2026-10-01", "", 100))

    def test_a_reversal_intacct_did_not_make_is_said_and_the_entry_stays_posted(self):
        self.fake.reverses = False
        d, s = self.fresh(reverse="2026-10-01")
        got = self.send(d, s["rev"])
        self.assertIn("does not show the reversing entry for 10/01/2026", got["note"])
        self.assertIn("reversing entry", self.home()["posted"][0]["note"])
        self.assertEqual(len(self.fake.creates()), 1)

    def test_a_reversal_that_is_not_the_opposite_is_never_taken_for_it(self):
        d, s = self.fresh(reverse="2026-10-01")
        make = self.fake.make

        def wrong(fn):
            key = make(fn)
            self.fake.batches[str(int(key) + 1)]["lines"][0]["TRX_AMOUNT"] = "9.00"
            return key
        self.fake.make = wrong
        self.assertIn("reversing entry", self.send(d, s["rev"])["note"])

    def test_the_reversal_day_is_after_the_entry_open_and_inside_one_entity(self):
        for day, more in (("2026-09-30", {}), ("2026-09-01", {})):
            d, s = self.fresh(reverse=day, **more)
            self.assertEqual(self.codes(d, s["rev"]), ["reverse"], day)
        d, s = self.fresh(new("61000", cents_=100, lid="n1"), new("62411", side=-1, cents_=100, lid="n2", loc="30000"), reverse="2026-10-01")
        rv = self.call(f"{d['id']}/review", rev=s["rev"])
        self.assertEqual([p["code"] for p in rv["problems"]], ["reverse"])
        self.assertIn("crosses entities", rv["problems"][0]["text"])
        self.assertEqual(self.fake.creates(), [])
        # Two entities that each balance do not cross: nothing is due either way.
        d, s = self.fresh(new("61000", cents_=100, lid="n1"), new("62411", side=-1, cents_=100, lid="n2"), new("61000", cents_=5, lid="n3", loc="30000"),
                          new("62411", side=-1, cents_=5, lid="n4", loc="30000"), reverse="2026-10-01")
        self.assertEqual(self.codes(d, s["rev"]), [])
        d = self.call("new")
        d["draft"]["header"]["reverse"] = "13/45"
        self.save(d, d["draft"], expect=400)

    def test_a_draft_begun_before_the_release_still_posts(self):
        d, s = self.fresh()
        db = database.SessionLocal()
        row = db.get(models.AccountingEntryDraft, d["id"])
        row.draft = {**row.draft, "header": {k: v for k, v in row.draft["header"].items() if k not in ("reverse", "attach")}}
        row.origin = None
        db.commit()
        db.close()
        self.assertEqual(len(self.home()["drafts"]), 1)
        self.send(d, s["rev"])
        self.assertEqual(self.home()["posted"][0]["reverseOn"], "")

    # ── Support files ──
    def with_file(self, **head):
        d, s = self.fresh(**head)
        return d, self.save(d, d["draft"], reason="", rev=s["rev"], files=[FILE])

    def test_the_files_go_to_intacct_before_the_entry_and_the_entry_names_them(self):
        d, s = self.with_file()
        self.assertEqual(self.send(d, s["rev"])["note"], "")
        doc = f"NX-{d['id'][:8]}"
        self.assertEqual(self.fake.docs, {doc: 1})
        self.assertIn(f"<SUPDOCID>{doc}</SUPDOCID>", self.fake.creates()[0])
        order = [c.split(">")[0] for c in self.fake.calls if c.startswith("<create")]
        self.assertEqual(order, ["<create_supdocfolder", "<create_supdoc", "<create"])

    def test_files_intacct_refuses_send_no_entry_and_say_what_to_do(self):
        self.fake.refuse_files = "You do not have permission to add attachments"
        d, s = self.with_file()
        got = self.send(d, s["rev"], outcome="failed")
        self.assertEqual((got["state"], self.fake.creates()), ("editing", []))
        self.assertIn("so the entry was not sent", got["error"])
        self.assertIn("turn off Attach In Intacct Too", got["error"])
        d["draft"]["header"]["attach"] = False                 # kept in Nexus only: the entry goes in by itself
        s = self.save(d, d["draft"], reason="", rev=got["rev"], files=[FILE])
        self.send(d, s["rev"])
        self.assertNotIn("SUPDOCID", self.fake.creates()[0])
        self.assertEqual(self.versions()[-1].files, [FILE])

    def test_files_too_big_or_not_opened_send_nothing(self):
        d, s = self.with_file()
        ed._file_bytes = lambda url, room: None
        got = self.send(d, s["rev"], outcome="failed")
        self.assertIn("more than 25 MB together", got["error"])
        keep, ed.httpx.stream = ed.httpx.stream, lambda *a, **k: (_ for _ in ()).throw(httpx.ConnectError("https://signed?token=secret"))
        ed._file_bytes = self._bytes                            # the real one, with storage not answering
        try:
            got = self.send(d, got["rev"], outcome="failed")
        finally:
            ed.httpx.stream = keep
        self.assertIn("could not be read", got["error"])
        self.assertNotIn("token", got["error"])
        self.assertEqual((self.fake.creates(), self.fake.docs), ([], {}))

    def test_files_that_got_no_answer_never_go_twice_under_one_name(self):
        self.fake.lose_files = True
        d, s = self.with_file()
        got = self.send(d, s["rev"], outcome="failed")
        self.assertEqual(self.fake.creates(), [])
        self.fake.lose_files = False
        self.send(d, got["rev"])
        self.assertEqual(list(self.fake.docs), [f"NX-{d['id'][:8]}-2"])

    def test_files_already_there_are_used_when_the_entry_is_tried_again(self):
        self.fake.fail_update = "Location 15000 is not allowed"
        d, s = self.with_file()
        got = self.send(d, s["rev"], outcome="failed")
        self.fake.fail_update = ""
        self.send(d, got["rev"])
        self.assertEqual((len(self.fake.docs), len(self.fake.sent("<create_supdoc>"))), (1, 1))

    def test_an_entry_that_came_back_without_its_files_says_so(self):
        self.fake.keeps_files = False
        d, s = self.with_file()
        self.assertIn("does not show the support files", self.send(d, s["rev"])["note"])

    def test_with_the_push_off_no_file_leaves(self):
        assumptions.AMA_PUSH_TO_INTACCT = False
        d, s = self.with_file()
        self.send(d, s["rev"], outcome="dry_run")
        self.assertEqual((self.fake.docs, self.fake.sent("<create")), ({}, []))

    # ── Copy and Reverse ──
    def posted(self, *lines, **head):
        d, s = self.fresh(*lines, **head)
        self.send(d, s["rev"])
        return self.home()["posted"][0]

    def again(self, kind, p, expect=200, **kw):
        return self.call("new", expect, entryNo=p["entryNo"], **{kind: p["entryId"]}, **kw)

    def upstream_gone(self):
        """The ledger does not have it yet: it is found by its number."""
        keep = base.base.accounting._acct_get

        async def get(path, params):
            if path.endswith("/entry"):
                raise accounting.UpstreamError(404, "gone")
            return await keep(path, params)
        accounting._acct_get = get
        self.addCleanup(setattr, accounting, "_acct_get", keep)

    def test_a_copy_is_the_same_lines_today_with_none_of_intaccts_numbers(self):
        self.upstream_gone()
        p = self.posted(reference="ACCR-1")
        c = self.again("copyOf", p)
        self.assertEqual((c["kind"], c["origin"]["kind"], c["draft"]["header"]["description"], c["draft"]["header"]["reference"], c["draft"]["header"]["journal"]),
                         ("new", "copy", "Nexus test entry", "", "GJCA"))
        self.assertEqual([(ln["record"], ln["account"], ln["side"] * ln["cents"]) for ln in c["draft"]["lines"]], [("", "61000", 100), ("", "62411", -100)])
        self.assertEqual(c["draft"]["header"]["date"], ed._pacific_day(ed._now()))

    def test_reverse_is_the_opposite_entry_the_next_day_and_only_once(self):
        self.upstream_gone()
        p = self.posted()
        r = self.again("reverseOf", p)
        h = r["draft"]["header"]
        self.assertEqual((h["date"], h["description"], h["reference"], h["journal"]), ("2026-10-01", "Reversed - Nexus test entry", "Reversed-997002", "GJCA"))
        self.assertEqual([(ln["account"], ln["side"] * ln["cents"]) for ln in r["draft"]["lines"]], [("61000", -100), ("62411", 100)])
        self.assertEqual(self.again("reverseOf", p)["id"], r["id"])              # pressed twice: the one already begun
        _as(BOOK2)
        self.assertIn("already reversing", self.again("reverseOf", p, 409)["detail"])
        _as(BOOK)
        self.send(r, self.call("new", draftId=r["id"])["rev"])
        self.assertIn("already reversed from Nexus", self.again("reverseOf", p, 409)["detail"])
        self.assertEqual([x["reversedBy"] for x in self.home()["posted"] if x["id"] == p["id"]], ["IA-7003"])

    def test_an_entry_intacct_reversed_itself_is_not_reversed_again(self):
        self.upstream_gone()
        p = self.posted(reverse="2026-10-01")
        self.assertIn("already reversed in Intacct, on 10/01/2026 (IA-7003)", self.again("reverseOf", p, 409)["detail"])

    def test_an_entry_across_entities_is_copied_with_its_source_and_never_reversed(self):
        self.upstream_gone()
        p = self.posted(new("61000", cents_=100, lid="n1"), new("62411", side=-1, cents_=100, lid="n2", loc="30000"))
        self.assertTrue(p["crosses"])
        self.assertIn("crosses entities", self.again("reverseOf", p, 409)["detail"])
        c = self.again("copyOf", p)
        self.assertEqual(len(c["draft"]["lines"]), 2)                             # Intacct's own lines stay behind: it writes them again
        self.assertEqual(self.call(f"{c['id']}/review", rev=c["rev"])["sourceEntity"], "15000")

    def test_only_a_bookkeeper_inside_their_entities_starts_from_an_entry(self):
        self.upstream_gone()
        p = self.posted()
        for who in (ANSWER, LIMITED):
            _as(who)
            self.again("copyOf", p, 403)
            self.assertEqual(self.client.get("/accounting/entry-editor/home").status_code, 403)
            self.assertFalse(self.client.get("/accounting/access/me").json()["mayPost"])
        _as(BOOK)
        self.assertTrue(self.client.get("/accounting/access/me").json()["mayPost"])

    # ── Templates ──
    def template(self, expect=200, **kw):
        d, s = self.fresh(day="2026-09-30", description="Accrued Electricity - September 2026", reverse="2026-10-01")
        return self.call(f"{d['id']}/template", expect, **{"name": "Accrued Electricity", "amounts": True, "repeats": "month", **kw})

    def drafts(self):
        return [(x["description"], x["date"], x["cents"], x["origin"].get("kind")) for x in self.home()["drafts"] if x["origin"].get("kind") == "template"]

    def test_a_repeating_template_leaves_a_draft_on_the_day_once_and_posts_nothing(self):
        self.addCleanup(setattr, et, "today", et.today)
        et.today = lambda: "2026-09-30"
        t = self.template()
        self.assertEqual((t["next"], t["lines"], t["journal"]), ("2026-10-31", 2, "GJCA"))
        self.assertEqual((et.make_due("2026-10-30"), et.make_due("2026-10-31"), et.make_due("2026-10-31")), (0, 1, 0))
        self.assertEqual(self.drafts(), [("Accrued Electricity - October 2026", "2026-10-31", 100, "template")])
        d = self.call("new", draftId=self.home()["drafts"][0]["id"])
        self.assertEqual(d["draft"]["header"]["reverse"], "2026-11-01")
        self.assertEqual([(b[0], b[1], b[2]) for b in self.bells()], [(BOOK, "Journal Entry: Accrued Electricity Is Ready To Post", False)])
        self.assertIn(f"write-entries:draft:{d['id']}", self.bells()[0][3])
        self.assertEqual(self.home()["templates"][0]["next"], "2026-11-30")
        self.assertEqual(self.fake.creates(), [])                                 # a person posts it
        self.call(f"{d['id']}/cancel")
        self.assertEqual([b[2] for b in self.bells()], [True])

    def test_days_missed_are_all_there_and_a_person_who_may_not_post_gets_none(self):
        self.addCleanup(setattr, et, "today", et.today)
        et.today = lambda: "2026-09-30"
        self.template()
        self.addCleanup(setattr, base.ama_review, "pushers", base.ama_review.pushers)
        keep, base.ama_review.pushers = base.ama_review.pushers, lambda db: []
        self.assertEqual(et.make_due("2026-12-31"), 0)
        base.ama_review.pushers = keep
        self.assertEqual(et.make_due("2026-12-31"), 3)
        self.assertEqual(sorted(x[1] for x in self.drafts()), ["2026-10-31", "2026-11-30", "2026-12-31"])

    def test_a_template_is_used_changed_and_removed(self):
        t = self.template(amounts=False, repeats="")
        d = self.call("new", templateId=t["id"])
        self.assertEqual([(ln["account"], ln["side"], ln["cents"]) for ln in d["draft"]["lines"]], [("61000", 1, 0), ("62411", -1, 0)])
        self.assertEqual((t["next"], et.make_due("2030-01-01")), ("", 0))
        _as(BOOK2)                                                                 # another bookkeeper may use it, not change it
        self.assertEqual([(x["name"], x["mine"]) for x in self.home()["templates"]], [("Accrued Electricity", False)])
        self.call(f"templates/{t['id']}", 403, method="put", name="Mine", amounts=True, repeats="")
        self.assertEqual(self.client.delete(f"/accounting/entry-editor/templates/{t['id']}").status_code, 403)
        _as(BOOK)
        got = self.call(f"templates/{t['id']}", method="put", name="Electricity", amounts=True, repeats="year")
        self.assertEqual((got["name"], got["next"][5:]), ("Electricity", "09-30"))
        self.call(f"templates/{t['id']}", 400, method="put", name=" ", amounts=True, repeats="year")
        self.call(f"templates/{t['id']}", 400, method="put", name="x", amounts=True, repeats="hourly")
        self.assertEqual(self.client.delete(f"/accounting/entry-editor/templates/{t['id']}").status_code, 200)
        self.assertEqual(self.home()["templates"], [])
        self.call("new", 404, templateId=t["id"])

    def test_an_entry_opened_and_never_typed_in_is_not_listed(self):
        self.call("new")
        self.assertEqual(self.home()["drafts"], [])
        d, _ = self.fresh()
        self.assertEqual([x["id"] for x in self.home()["drafts"]], [d["id"]])

    # ── What it does to each account ──
    def test_the_balances_are_the_ledgers_on_the_posting_date(self):
        asked = []
        keep = accounting._acct_get

        async def get(path, params):
            if path.endswith("/trial-balance"):
                asked.append((params["location"], params["from"], params["to"]))
                return {"rows": [{"account_no": "61000", "section": "expense", "closing": 900, "opening": 700, "debit": 250.10, "credit": 50}, {"account_no": "21503", "section": "liability", "closing": -1438.23},
                                 {"account_no": "11000", "section": "asset", "closing": 5}]}
            if path.endswith("/internal/accounts"):
                return {"accounts": [{"account_no": "11000", "bank_kind": "checking", "section": "asset"}, {"account_no": "21503", "section": "liability"}]}
            return await keep(path, params)
        accounting._acct_get = get
        try:
            got = self.call("balances", date="2026-12-31", pairs="61000|15000,21503|15000,62411|15000,11000|15000")
        finally:
            accounting._acct_get = keep
        self.assertEqual(got["balances"], {"61000|15000": 20010, "21503|15000": -143823, "62411|15000": 0})
        self.assertEqual((got["bank"], asked), (["11000"], [("15000", "2026-01-01", "2026-12-31")]))
        self.call("balances", 400, date="soon", pairs="")

    def test_the_due_accounts_come_from_the_newest_line_intacct_wrote(self):
        keep = accounting._acct_get

        async def get(path, params):
            if path.endswith("/search") and str(params.get("q") or "").startswith("Inter-entity"):
                if params["q"] != "Inter-entity due to: 15000":
                    return {"rows": []}
                return {"rows": [{"memo": "Inter-entity due to: 15000", "gl_code": "21501", "account_name": "Old", "entry_date": "2024-05-03"},
                                 {"memo": "Inter-entity due to: 15000", "gl_code": "21503", "account_name": "Escondido (AP)", "entry_date": "2026-12-01"},
                                 {"memo": "Paid Inter-entity due to: 15000 twice", "gl_code": "1", "entry_date": "2026-12-30"}]}
            return await keep(path, params)
        accounting._acct_get = get
        self.addCleanup(setattr, accounting, "_acct_get", keep)
        got = self.client.get("/accounting/entry-editor/due-accounts?entities=15000,30000,bad").json()
        self.assertEqual(got["accounts"], {"15000": {"to": {"account": "21503", "title": "Escondido (AP)"}}})
        d, s = self.fresh(new("61000", cents_=100, lid="n1"), new("62411", side=-1, cents_=100, lid="n2", loc="30000"))
        self.assertEqual(self.send(d, s["rev"])["note"], "")


# The editor's own tests run in their file, not again here.
for _name in [n for n in dir(base.Editor) if n.startswith("test_")]:
    setattr(Page, _name, None)

if __name__ == "__main__":
    sys.exit(subprocess.call([sys.executable, "-m", "pytest", "-q", __file__]))
