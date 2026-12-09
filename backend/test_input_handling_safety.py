"""Input handling (security review, 12/2026).

  * inbound email bodies and subjects clean up in linear time
    (task_inbound_parse / ticket_inbound_parse);
  * reply addresses carry a 64-bit signature, and the 32-bit ones already sent
    out still route;
  * spreadsheet exports write people's text as text, never a formula
    (spreadsheet_safe);
  * names, sites and notes in the QA and out-of-fence emails are escaped;
  * a meeting organizer is an email address or an object id before it goes
    into a Graph URL path, and an interview's join link is a quoted OData
    literal.

    python -m unittest test_input_handling_safety
"""
import hashlib
import hmac
import inspect
import time
import unittest
import uuid

import spreadsheet_safe
import task_inbound_parse as tp
import ticket_inbound_parse as kp

MAILBOX = "tasks@greensglobal.com"
SUPPORT = "support@greensglobal.com"


def _fast(test, fn, arg, limit=1.0):
    t = time.monotonic()
    out = fn(arg)
    test.assertLess(time.monotonic() - t, limit)
    return out


class LinearCleanupTests(unittest.TestCase):
    def test_trailing_blank_run_not_at_the_end(self):
        self.assertTrue(_fast(self, tp.sanitize_html, " " * 20000 + "x").endswith("x"))
        _fast(self, tp.sanitize_html, ("<br>" + " " * 50) * 2000 + "x")
        _fast(self, tp.sanitize_html, "&nbsp;" * 20000 + "x")

    def test_trailing_blank_lines_still_go(self):
        self.assertEqual(tp.sanitize_html("<p>hi</p><br> &nbsp;<br>\n "), "<p>hi</p>")
        self.assertEqual(tp.trim_trailing_blank("a <br>&nbsp; \n<br>"), "a")
        self.assertEqual(tp.trim_trailing_blank(""), "")

    def test_blank_lines_in_a_text_reply(self):
        self.assertEqual(_fast(self, tp.strip_quoted_text, "\n" * 20000 + "x"), "\n" * 20000 + "x")
        self.assertEqual(tp.strip_quoted_text("hello\n  -- \nBob"), "hello\n")
        self.assertEqual(tp.strip_quoted_text("hi\n\nOn Monday Bob wrote:\n> x"), "hi\n\n")

    def test_has_text_on_unclosed_angles(self):
        self.assertTrue(_fast(self, tp.has_text, "<" * 200000))
        self.assertFalse(tp.has_text("<p> &nbsp;</p><br>"))

    def test_a_huge_body_is_capped(self):
        out = _fast(self, lambda h: tp.clean_body(html=h), "<p>" + "a" * 3_000_000 + "</p>")
        self.assertIn("[This reply was truncated]", out)

    def test_subject_noise(self):
        self.assertEqual(_fast(self, kp.clean_subject, "re" + " " * 20000), "re")
        self.assertEqual(kp.clean_subject("RE: Fw[2] : FWD:Leaky roof"), "Leaky roof")


class ReplySignatureTests(unittest.TestCase):
    def test_task_address_is_64_bits_and_round_trips(self):
        tid = str(uuid.uuid4())
        addr = tp.reply_address(MAILBOX, tid)
        sig = addr.split("@")[0].split(".")[1]
        self.assertEqual(len(sig), 16)
        self.assertEqual(tp.task_id_from_recipients(MAILBOX, [addr]), tid)

    def test_an_older_32_bit_task_address_still_routes(self):
        tid = str(uuid.uuid4())
        hexid = tid.replace("-", "")
        old = hmac.new(tp._SIGNER._keys[0], hexid.encode(), hashlib.sha256).hexdigest()[:8]
        self.assertEqual(tp.task_id_from_recipients(MAILBOX, [f"tasks+{hexid}.{old}@greensglobal.com"]), tid)
        wrong = ("0" if old[0] != "0" else "1") + old[1:]
        self.assertEqual(tp.task_id_from_recipients(MAILBOX, [f"tasks+{hexid}.{wrong}@greensglobal.com"]), "")
        # Neither 12 digits nor a 16-digit signature of another length passes.
        self.assertEqual(tp.task_id_from_recipients(MAILBOX, [f"tasks+{hexid}.{tp._sign(hexid)[:12]}@greensglobal.com"]), "")

    def test_ticket_address_is_64_bits_and_old_ones_route(self):
        tid = str(uuid.uuid4())
        addr = kp.reply_address(SUPPORT, tid)
        self.assertEqual(len(addr.split("@")[0].split(".")[1]), 16)
        self.assertEqual(kp.ticket_id_from_recipients(SUPPORT, [addr]), tid)
        hexid = tid.replace("-", "")
        old = hmac.new(kp._SIGNER._keys[0], f"ticket:{hexid}".encode(), hashlib.sha256).hexdigest()[:8]
        self.assertEqual(kp.ticket_id_from_recipients(SUPPORT, [f"support+t{hexid}.{old}@greensglobal.com"]), tid)
        # A task's signature never opens a ticket.
        task_sig = tp._sign(hexid)
        self.assertEqual(kp.ticket_id_from_recipients(SUPPORT, [f"support+t{hexid}.{task_sig}@greensglobal.com"]), "")


class SpreadsheetTests(unittest.TestCase):
    def test_csv_cells(self):
        for lead in ("=", "+", "-", "@", "\t", "\r"):
            self.assertEqual(spreadsheet_safe.cell(lead + "x"), "'" + lead + "x")
        self.assertEqual(spreadsheet_safe.cell("  =1+1"), "'  =1+1")
        self.assertEqual(spreadsheet_safe.cell("Fine"), "Fine")
        for v in (-5, 3.5, None, 0):
            self.assertEqual(spreadsheet_safe.cell(v), v)
        self.assertEqual(spreadsheet_safe.row(["=A1", 2, "ok"]), ["'=A1", 2, "ok"])

    def test_forms_csv_safe_is_the_one_rule(self):
        from routers import forms
        self.assertIs(forms.csv_safe, spreadsheet_safe.cell)

    def test_xlsx_rows_are_text(self):
        from io import BytesIO

        from openpyxl import Workbook, load_workbook
        wb = Workbook()
        ws = wb.active
        spreadsheet_safe.append(ws, ['=HYPERLINK("http://x","y")', "-plain", 5, -2.5])
        c = spreadsheet_safe.xlsx_text(ws.cell(row=2, column=1, value="=1+1"))
        self.assertEqual(c.data_type, "s")
        buf = BytesIO()
        wb.save(buf)
        back = load_workbook(BytesIO(buf.getvalue())).active
        self.assertEqual(back["A1"].data_type, "s")
        self.assertEqual(back["A1"].value, '=HYPERLINK("http://x","y")')
        self.assertEqual(back["B1"].value, "-plain")
        self.assertEqual((back["C1"].value, back["D1"].value), (5, -2.5))
        self.assertEqual(back["A2"].data_type, "s")

    def test_every_listed_export_uses_it(self):
        import importlib
        for mod in ("routers.tasks", "routers.requisitions", "routers.items", "routers.qa",
                    "routers.accounting_allocations", "routers.external_links", "routers.audit_events",
                    "routers.timeclock", "routers.accounting_partners", "routers.policy",
                    "routers.hr_checklists", "routers.unifi", "vault_template"):
            src = inspect.getsource(importlib.import_module(mod))
            self.assertIn("spreadsheet_safe.", src, mod)


class EmailEscapeTests(unittest.TestCase):
    def test_qa_assignment_email_escapes(self):
        from routers import qa
        src = inspect.getsource(qa)
        self.assertIn("html_lib.escape(run.name", src)
        self.assertIn("html_lib.escape(row.note)", src)

    def test_out_of_fence_email_escapes(self):
        from routers import timeclock
        src = inspect.getsource(timeclock._notify_out_of_fence)
        self.assertIn("_esc(who)", src)
        self.assertIn("_esc(site)", src)
        self.assertNotIn("<p>{who} <b>", src)


class GraphPathTests(unittest.TestCase):
    def test_organizer_must_be_an_address_or_an_id(self):
        from fastapi import HTTPException

        from routers import meeting_files as mf
        calls = []

        class _R:
            status_code, is_success = 200, True

            def json(self):
                return {"id": "11111111-2222-3333-4444-555555555555"}
        orig = mf.httpx.get
        mf.httpx.get = lambda url, **k: (calls.append(url), _R())[1]
        try:
            for bad in ("x/../../groups", "a@b.com/../x", "?$top=1", "a b@c.com", "nobody"):
                with self.assertRaises(HTTPException) as e:
                    mf._organizer_oid("https://teams.microsoft.com/l/meetup-join/x", bad, {})
                self.assertEqual(e.exception.status_code, 400)
            self.assertEqual(calls, [])
            self.assertEqual(mf._organizer_oid("https://teams.microsoft.com/l/x", "o'brien@greensglobal.com", {}),
                             "11111111-2222-3333-4444-555555555555")
        finally:
            mf.httpx.get = orig

    def test_interview_join_link_is_a_quoted_literal(self):
        from routers import hr_interviews
        src = inspect.getsource(hr_interviews)
        self.assertNotIn("f\"JoinWebUrl eq '{join_url}'\"", src)
        self.assertIn('.replace("\'", "\'\'")', src)


if __name__ == "__main__":
    unittest.main()
