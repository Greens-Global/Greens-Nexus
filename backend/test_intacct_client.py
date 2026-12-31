"""intacct_client.py - Nexus's read-only Intacct Web Services client (Oct 21 2026).

A fake transport stands in for Intacct: nothing leaves the machine. Covers
the login -> getAPISession -> readByQuery -> readMore flow, field parsing
(nested and dotted tags), safe error messages (no credential text) and the
not-configured case. No database.

    python -m pytest test_intacct_client.py -q
"""
import os
import unittest
from xml.sax.saxutils import escape

import httpx

import intacct_client as ic

ENV = {
    "INTACCT_SENDER_ID": "SenderXYZ",
    "INTACCT_SENDER_PASSWORD": "sender-Secret-123",
    "INTACCT_USER_ID": "nexus_api_user",
    "INTACCT_USER_PASSWORD": "user-Secret-456",
    "INTACCT_COMPANY_ID": "GreensCoTest",
    "INTACCT_ENTITY_ID": "",
}
SESSION = "sess-ABCDEF-987654"


def _ok(result_xml: str, auth_ok: bool = True) -> str:
    auth = "<status>success</status>" if auth_ok else "<status>failure</status>"
    return ("<?xml version=\"1.0\" encoding=\"UTF-8\"?><response><control><status>success</status></control>"
            f"<operation><authentication>{auth}</authentication>{result_xml}</operation></response>")


def _session_result(endpoint="https://api.intacct.com/ia/xml/xmlgw.phtml"):
    return ("<result><status>success</status><function>getAPISession</function><data><api>"
            f"<sessionid>{SESSION}</sessionid><endpoint>{endpoint}</endpoint><locationid></locationid>"
            "</api></data></result>")


def _emp_dotted(eid, printas, email, loc="", locname=""):
    return (f"<employee><EMPLOYEEID>{eid}</EMPLOYEEID><PERSONALINFO.PRINTAS>{escape(printas)}</PERSONALINFO.PRINTAS>"
            f"<PERSONALINFO.EMAIL1>{email}</PERSONALINFO.EMAIL1><STATUS>active</STATUS>"
            f"<LOCATIONID>{loc}</LOCATIONID><LOCATIONNAME>{escape(locname)}</LOCATIONNAME>"
            "<WHENMODIFIED>10/01/2026 09:00:00</WHENMODIFIED></employee>")


def _emp_nested(eid, first, last, email):
    return (f"<EMPLOYEE><EMPLOYEEID>{eid}</EMPLOYEEID><PERSONALINFO><PRINTAS>{last}, {first}</PRINTAS>"
            f"<FIRSTNAME>{first}</FIRSTNAME><LASTNAME>{last}</LASTNAME><EMAIL1>{email}</EMAIL1></PERSONALINFO>"
            "<STATUS>inactive</STATUS><LOCATIONID>200</LOCATIONID></EMPLOYEE>")


def _data(fn, rows, remaining=0, result_id="RID-1"):
    return (f"<result><status>success</status><function>{fn}</function>"
            f"<data listtype=\"employee\" count=\"{len(rows)}\" numremaining=\"{remaining}\" resultId=\"{result_id}\">"
            f"{''.join(rows)}</data></result>")


def _failure(desc2, auth_ok=True):
    return _ok("<result><status>failure</status><function>readByQuery</function><errormessage><error>"
               f"<errorno>BL01001973</errorno><description></description><description2>{desc2}</description2>"
               "<correction></correction></error></errormessage></result>", auth_ok)


class FakeIntacct:
    """Answers each POST from a queue of (status, body) pairs, keeping the
    request bodies so tests can look at what was sent."""

    def __init__(self, answers):
        self.answers = list(answers)
        self.calls = []

    def __call__(self, url, body):
        self.calls.append((url, body))
        if not self.answers:
            raise AssertionError("unexpected extra Intacct call")
        status, text = self.answers.pop(0)
        if isinstance(text, Exception):
            raise text
        return httpx.Response(status, text=text, request=httpx.Request("POST", url))


class Base(unittest.TestCase):
    def setUp(self):
        self._saved = {k: os.environ.get(k) for k in ENV}
        os.environ.update(ENV)

    def tearDown(self):
        for k, v in self._saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v

    def assertNoSecrets(self, text):
        for k, v in ENV.items():
            if v:
                self.assertNotIn(v, text, k)
        self.assertNotIn(SESSION, text)


class AllocationTests(Base):
    def test_reads_each_allocation_with_its_shares_in_order(self):
        heads = ["<allocation><RECORDNO>7</RECORDNO><ALLOCATIONID>INS</ALLOCATIONID><DESCRIPTION>Insurance</DESCRIPTION><TYPE>Percentage</TYPE><STATUS>active</STATUS></allocation>",
                 "<allocation><RECORDNO>8</RECORDNO><ALLOCATIONID>OLD</ALLOCATIONID><TYPE>Percentage</TYPE><STATUS>inactive</STATUS></allocation>",
                 "<allocation><RECORDNO>9</RECORDNO><ALLOCATIONID>BAD</ALLOCATIONID><TYPE>Percentage</TYPE><STATUS>active</STATUS></allocation>",
                 "<allocation><RECORDNO>10</RECORDNO><ALLOCATIONID>MIX</ALLOCATIONID><TYPE>Fixed amount with over/under logic</TYPE><STATUS>active</STATUS></allocation>",
                 "<allocation><RECORDNO>11</RECORDNO><ALLOCATIONID>EMPTY</ALLOCATIONID><TYPE>Absolute</TYPE><STATUS>active</STATUS></allocation>"]

        def e(rec, key, no, value, more=""):
            return f"<allocationentry><RECORDNO>{rec}</RECORDNO><ALLOCATIONKEY>{key}</ALLOCATIONKEY><LINE_NO>{no}</LINE_NO><VALUE>{value}</VALUE>{more}</allocationentry>"
        rows = [e(2, 7, 2, "66.6667", "<LOCATIONID>15002</LOCATIONID><CLASSID>J1</CLASSID>"), e(1, 7, 1, "33.3333", "<LOCATIONID>15001</LOCATIONID>"),
                e(3, 9, 1, "50", "<PROJECTID>P1</PROJECTID>"), e(4, 9, 2, "50"),
                e(5, 10, 1, "500", "<VALUETYPE>Amount</VALUETYPE>"), e(6, 10, 2, "90", "<VALUETYPE>Percent</VALUETYPE>")]
        fake = FakeIntacct([(200, _ok(_session_result())), (200, _ok(_data("readByQuery", heads))), (200, _ok(_data("readByQuery", rows)))])
        got = {a["id"]: a for a in ic.read_allocations(post=fake)}
        self.assertEqual(sorted(got), ["BAD", "EMPTY", "INS", "MIX"])              # an inactive one is not offered
        self.assertEqual([(p["location"], p["value"], p["project"]) for p in got["INS"]["parts"]], [("15001", "33.3333", ""), ("15002", "66.6667", "J1")])
        self.assertEqual((got["INS"]["kind"], got["INS"]["why"]), ("percent", ""))
        self.assertIn("It also sets Project", got["BAD"]["why"])
        self.assertIn("add up to 90%", got["MIX"]["why"])
        self.assertIn("did not say how it is split", got["EMPTY"]["why"])
        self.assertTrue(all("create" not in b and "update" not in b for _, b in fake.calls))   # reads only


class ConfiguredTests(Base):
    def test_required_five(self):
        self.assertTrue(ic.configured())
        os.environ["INTACCT_ENTITY_ID"] = ""
        self.assertTrue(ic.configured(), "the entity is optional")
        for k in ic.REQUIRED_ENV:
            v = os.environ.pop(k)
            self.assertFalse(ic.configured(), k)
            os.environ[k] = v

    def test_not_configured_reads_nothing(self):
        os.environ.pop("INTACCT_USER_PASSWORD")
        fake = FakeIntacct([])
        with self.assertRaises(ic.IntacctError) as e:
            ic.fetch_employees(post=fake)
        self.assertIn("not configured", str(e.exception))
        self.assertEqual(fake.calls, [])


class FlowTests(Base):
    def test_login_then_query_then_read_more(self):
        fake = FakeIntacct([
            (200, _ok(_session_result("https://api.intacct.com/ia/xml/xmlgw.phtml"))),
            (200, _ok(_data("readByQuery", [_emp_dotted("E100", "Bolanos, Amy", "amy@greensglobal.com", "15000", "Greens & Co"),
                                             _emp_dotted("E101", "Raj Patel", "raj@greensglobal.com")],
                            remaining=1, result_id="RID-77"))),
            (200, _ok(_data("readMore", [_emp_nested("E102", "Sam", "Lee", "sam@greensglobal.com")],
                            remaining=0, result_id="RID-77"))),
        ])
        out = ic.fetch_employees(post=fake)
        self.assertEqual([e["employeeId"] for e in out], ["E100", "E101", "E102"])

        login_body = fake.calls[0][1]
        self.assertIn("<senderid>SenderXYZ</senderid>", login_body)
        self.assertIn("<login><userid>nexus_api_user</userid><companyid>GreensCoTest</companyid>", login_body)
        self.assertIn("<locationid></locationid>", login_body)
        self.assertIn("<getAPISession/>", login_body)

        query_body = fake.calls[1][1]
        self.assertIn(f"<sessionid>{SESSION}</sessionid>", query_body)
        self.assertNotIn("<login>", query_body)
        self.assertIn("<readByQuery><object>EMPLOYEE</object>", query_body)
        for f in ("EMPLOYEEID", "PERSONALINFO.PRINTAS", "PERSONALINFO.EMAIL1", "STATUS", "LOCATIONID", "WHENMODIFIED"):
            self.assertIn(f, query_body)
        self.assertIn("<readMore><resultId>RID-77</resultId></readMore>", fake.calls[2][1])

        amy = out[0]
        self.assertEqual((amy["printAs"], amy["email"], amy["status"], amy["locationId"], amy["locationName"]),
                         ("Bolanos, Amy", "amy@greensglobal.com", "active", "15000", "Greens & Co"))
        self.assertEqual(amy["whenModified"], "10/01/2026 09:00:00")
        sam = out[2]   # nested <PERSONALINFO> form parses to the same keys
        self.assertEqual((sam["firstName"], sam["lastName"], sam["printAs"], sam["email"], sam["status"]),
                         ("Sam", "Lee", "Lee, Sam", "sam@greensglobal.com", "inactive"))

    def test_entity_goes_in_the_login(self):
        os.environ["INTACCT_ENTITY_ID"] = "ENT-200"
        fake = FakeIntacct([(200, _ok(_session_result())), (200, _ok(_data("readByQuery", [])))])
        self.assertEqual(ic.fetch_employees(post=fake), [])
        self.assertIn("<locationid>ENT-200</locationid>", fake.calls[0][1])

    def test_session_endpoint_must_be_intacct(self):
        fake = FakeIntacct([(200, _ok(_session_result("https://evil.example.com/xmlgw.phtml")))])
        with self.assertRaises(ic.IntacctError):
            ic.fetch_employees(post=fake)
        self.assertEqual(len(fake.calls), 1)

    def test_session_endpoint_is_used(self):
        ep = "https://na2.intacct.com/ia/xml/xmlgw.phtml"
        fake = FakeIntacct([(200, _ok(_session_result(ep))), (200, _ok(_data("readByQuery", [])))])
        ic.fetch_employees(post=fake)
        self.assertEqual(fake.calls[1][0], ep)

    def test_unknown_location_name_field_is_dropped_once(self):
        fake = FakeIntacct([
            (200, _ok(_session_result())),
            (200, _failure("Invalid field LOCATIONNAME for object EMPLOYEE")),
            (200, _ok(_data("readByQuery", [_emp_dotted("E100", "Amy Bolanos", "amy@greensglobal.com")]))),
        ])
        out = ic.fetch_employees(post=fake)
        self.assertEqual([e["employeeId"] for e in out], ["E100"])
        self.assertNotIn("LOCATIONNAME", fake.calls[2][1])

    def test_rows_without_an_id_are_dropped(self):
        fake = FakeIntacct([(200, _ok(_session_result())),
                            (200, _ok(_data("readByQuery", [_emp_dotted("", "Ghost", ""), _emp_dotted("E1", "A B", "")])))])
        self.assertEqual([e["employeeId"] for e in ic.fetch_employees(post=fake)], ["E1"])


class ErrorTests(Base):
    def _err(self, answers):
        fake = FakeIntacct(answers)
        with self.assertRaises(ic.IntacctError) as e:
            ic.fetch_employees(post=fake)
        msg = str(e.exception)
        self.assertNoSecrets(msg)
        return msg

    def test_sign_in_failure_scrubs_credentials(self):
        body = ("<response><control><status>success</status></control><operation><authentication>"
                "<status>failure</status></authentication><errormessage><error><errorno>XL03000006</errorno>"
                "<description></description><description2>Sign-in information is incorrect for user nexus_api_user "
                "in company GreensCoTest (password user-Secret-456)</description2></error></errormessage></operation></response>")
        msg = self._err([(200, body)])
        self.assertIn("sign-in failed", msg)
        self.assertIn("Sign-in information is incorrect", msg)

    def test_control_failure_scrubs_sender(self):
        body = ("<response><control><status>failure</status></control><errormessage><error><errorno>XL03000006</errorno>"
                "<description>Invalid Web Services Authorization</description><description2>The sender ID SenderXYZ "
                "is not authorized for company GreensCoTest</description2></error></errormessage></response>")
        msg = self._err([(200, body)])
        self.assertIn("not authorized", msg)

    def test_query_failure_scrubs_session(self):
        msg = self._err([(200, _ok(_session_result())),
                         (200, _failure(f"Session {SESSION} expired"))])
        self.assertIn("expired", msg)

    def test_http_error_and_network_error(self):
        msg = self._err([(503, "<html>down</html>")])
        self.assertIn("HTTP 503", msg)
        msg = self._err([(200, httpx.ConnectTimeout("timed out"))])
        self.assertIn("Could not reach Intacct", msg)

    def test_not_xml_and_doctype_refused(self):
        self.assertIn("not valid XML", self._err([(200, "not xml at all <")]))
        evil = ("<?xml version=\"1.0\"?><!DOCTYPE r [<!ENTITY a \"aaaa\"><!ENTITY b \"&a;&a;&a;\">]>"
                "<response><control><status>&b;</status></control></response>")
        self.assertIn("unexpected document", self._err([(200, evil)]))

    def test_no_session_id(self):
        body = _ok("<result><status>success</status><function>getAPISession</function><data><api>"
                   "<sessionid></sessionid></api></data></result>")
        self.assertIn("did not open a session", self._err([(200, body)]))


class RefusedOnDevTest(unittest.TestCase):
    def test_a_write_stopped_on_dev_was_never_sent(self):
        import dev_guard

        def stopped(url, body):
            return httpx.Response(403, json=dev_guard._REFUSED)
        with self.assertRaises(ic.IntacctError) as cm:
            ic._call(stopped, "https://api.intacct.com/x", ENV, "", "<update/>")
        self.assertNotIsInstance(cm.exception, ic.IntacctUnsure)          # nothing to check in Intacct
        self.assertIn("Nothing was sent", str(cm.exception))
        with self.assertRaises(ic.IntacctUnsure):
            ic._call(lambda url, body: httpx.Response(403, text="no"), "https://api.intacct.com/x", ENV, "", "<update/>")

class MasterRecordTests(Base):
    """Vendors, customers, items, classes and departments (12/29/2026)."""
    LIVE = {"recordNo": "77", "id": "V1", "name": "Acme", "contactName": "Acme(V1)", "countryCode": "US", "address.line1": "1 Main St", "address.city": "Escondido", "address.country": "United States"}

    def test_only_what_changes_is_sent_and_a_line_takes_its_whole_address(self):
        contact, vendor = ic.master_update_xml("vendor", self.LIVE, {"address.line1": "9 Oak & Elm", "email": "", "terms": "Net 30"})
        self.assertIn("<CONTACTNAME>Acme(V1)</CONTACTNAME><EMAIL1></EMAIL1><MAILADDRESS><ADDRESS1>9 Oak &amp; Elm</ADDRESS1>", contact)
        self.assertIn("<CITY>Escondido</CITY>", contact)
        self.assertIn("<COUNTRYCODE>US</COUNTRYCODE>", contact)
        self.assertNotIn("PHONE1", contact)
        self.assertEqual(vendor, "<update><VENDOR><RECORDNO>77</RECORDNO><TERMNAME>Net 30</TERMNAME></VENDOR></update>")
        self.assertEqual(ic.master_update_xml("department", {"recordNo": "5"}, {"name": "Field"}), ["<update><DEPARTMENT><RECORDNO>5</RECORDNO><TITLE>Field</TITLE></DEPARTMENT></update>"])

    def test_what_it_never_sends(self):
        for kind, live, to in (("vendor", self.LIVE, {"bankAccount": "1"}), ("vendor", {"recordNo": "77"}, {"email": "a@b.co"}), ("vendor", {**self.LIVE, "recordNo": ""}, {"name": "B"}),
                               ("class", {"recordNo": "5"}, {"email": "a@b.co"}), ("employee", self.LIVE, {"name": "B"}), ("vendor", self.LIVE, {})):
            with self.assertRaises(ic.IntacctError):
                ic.master_update_xml(kind, live, to)
        asked = ",".join(ic._master_fields("vendor"))
        for word in ("BANK", "ACH", "PAYMETHOD", "ACCOUNTNO"):
            self.assertNotIn(word, asked)

    def test_the_calls_themselves(self):
        row = "<vendor><RECORDNO>77</RECORDNO><VENDORID>V00077</VENDORID><NAME>Acme</NAME><STATUS>active</STATUS><DISPLAYCONTACT.EMAIL1>a@b.co</DISPLAYCONTACT.EMAIL1></vendor>"
        login = (200, _ok(_session_result()))
        fake = FakeIntacct([login, (200, _failure("bad field")), (200, _ok(_data("readByQuery", [row])))])
        got = ic.read_master("vendor", "V00077", post=fake)
        self.assertEqual((got["recordNo"], got["email"]), ("77", "a@b.co"))
        self.assertIn("COUNTRYCODE", fake.calls[1][1])
        self.assertNotIn("COUNTRYCODE", fake.calls[2][1])         # refused with it: asked again without
        made = "<result><status>success</status><function>create</function><data><vendor><RECORDNO>901</RECORDNO><VENDORID>V09001</VENDORID></vendor></data></result>"
        fake = FakeIntacct([login, (200, _ok(made))])
        self.assertEqual(ic.create_master("vendor", {"name": "Cove", "email": "hi@cove.com"}, post=fake), "901")
        self.assertIn("<create><VENDOR><NAME>Cove</NAME><DISPLAYCONTACT><PRINTAS>Cove</PRINTAS><EMAIL1>hi@cove.com</EMAIL1></DISPLAYCONTACT></VENDOR></create>", fake.calls[1][1])

    def test_who_else_is_on_a_contact_card(self):
        def row(i, contact, tag="vendor"):
            return f"<{tag.upper()}><{tag.upper()}ID>{i}</{tag.upper()}ID><NAME>N{i}</NAME><DISPLAYCONTACT.CONTACTNAME>{contact}</DISPLAYCONTACT.CONTACTNAME></{tag.upper()}>"
        login, both = (200, _ok(_session_result())), [("vendor", "V1", "NV1"), ("customer", "C1", "NC1")]
        fake = FakeIntacct([login, (200, _ok(_data("query", [row("V1", "O'Hara &amp; Co(V1)")]))), (200, _ok(_data("query", [row("C1", "O'Hara &amp; Co(V1)", "customer")])))])
        self.assertEqual(ic.contact_users("O'Hara & Co(V1)", post=fake), both)
        self.assertIn("<filter><equalto><field>DISPLAYCONTACT.CONTACTNAME</field><value>O'Hara &amp; Co(V1)</value></equalto></filter>", fake.calls[1][1])
        self.assertNotIn("readByQuery", fake.calls[1][1])         # it refuses a linked record's field (live, 12/29/2026)
        # The filter refused: every record is read, to the last page, and compared here.
        nobody = (200, _ok(_data("query", [])))
        for first in ([(200, _failure("no"))], [nobody, nobody]):
            fake = FakeIntacct([login, *first, (200, _ok(_data("query", [row("V0", "Other")], remaining=1))), (200, _ok(_data("query", [row("V1", "O'Hara &amp; Co(V1)")]))),
                                (200, _ok(_data("query", [row("C1", "O'Hara &amp; Co(V1)", "customer")])))])
            self.assertEqual(ic.contact_users("O'Hara & Co(V1)", post=fake), both)
            self.assertIn("<offset>1</offset>", fake.calls[-2][1])
        # Not the whole list, or no answer: never "nobody else".
        for bad in ((200, _ok(_data("query", [], remaining=5))), (500, "")):
            with self.assertRaises(ic.IntacctError):
                ic.contact_users("X", post=FakeIntacct([login, bad, bad, bad]))

    def test_a_quote_never_ends_the_query(self):
        self.assertEqual(ic._said("O'Brien \\"), "O\\'Brien \\\\")


if __name__ == "__main__":
    unittest.main()
