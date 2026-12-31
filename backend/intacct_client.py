"""A small Sage Intacct Web Services client (Oct 21 2026). Reads only, but
for the switched-off-by-default AMA writes at the end (CR-13, Oct 23): the
edit of an original entry (update_gl_batch, the default) and the older new
reclass entry (create_gl_batch, only with AMA_RECLASS_MODE=new_entry); and
the vendor, customer, item, class and department changes at the very end
(12/29/2026, sent only by partner_push.py).

Used by People > Sync Employee Codes From Intacct (routers/hr_intacct_codes.py)
to read the EMPLOYEE list straight from Intacct - the accounting app is not
involved. The request shape mirrors the Greens Accounting client: a <control>
block with the Web Services sender, a <login> block for the API user, then one
function per request.

  1. getAPISession with the login block -> a session id (and the endpoint
     Intacct wants the session used on, always an *.intacct.com host).
  2. readByQuery on EMPLOYEE with that session, then readMore (resultId) until
     nothing remains.

Credentials come ONLY from the environment:
  INTACCT_SENDER_ID, INTACCT_SENDER_PASSWORD, INTACCT_USER_ID,
  INTACCT_USER_PASSWORD, INTACCT_COMPANY_ID (required) and INTACCT_ENTITY_ID
  (optional; empty = top level, every entity).

Never logs or echoes a credential, the session id or the request XML. Error
text is Intacct's own error description with every credential value scrubbed.
Blocking (httpx, 30 s per call) - callers run it in a thread.
"""
from __future__ import annotations

import os
import re
import threading
import time
import uuid
from decimal import Decimal, InvalidOperation
from typing import Callable, Optional
from urllib.parse import urlparse
from xml.sax.saxutils import escape

import httpx

try:   # defusedxml when present; otherwise the stdlib parser with DTDs refused below
    from defusedxml import ElementTree as _ET  # type: ignore
except ImportError:   # pragma: no cover - depends on the environment
    import xml.etree.ElementTree as _ET  # noqa: N814

DEFAULT_ENDPOINT = "https://api.intacct.com/ia/xml/xmlgw.phtml"
TIMEOUT_SEC = 30
PAGE_SIZE = 1000
MAX_PAGES = 200   # 200k employees - a runaway readMore loop stops here

REQUIRED_ENV = ("INTACCT_SENDER_ID", "INTACCT_SENDER_PASSWORD", "INTACCT_USER_ID",
                "INTACCT_USER_PASSWORD", "INTACCT_COMPANY_ID")
ENTITY_ENV = "INTACCT_ENTITY_ID"

EMPLOYEE_FIELDS = ["EMPLOYEEID", "PERSONALINFO.PRINTAS", "PERSONALINFO.FIRSTNAME", "PERSONALINFO.LASTNAME",
                   "PERSONALINFO.EMAIL1", "STATUS", "LOCATIONID", "LOCATIONNAME", "WHENMODIFIED"]
# Asked for when the company exposes it; dropped (one retry) when Intacct
# rejects the field list because of it.
OPTIONAL_FIELDS = ("LOCATIONNAME",)

# Tests swap this for a fake: (url, body) -> httpx.Response.
Poster = Callable[[str, str], httpx.Response]


class IntacctError(Exception):
    """Intacct could not be read. The message is safe to show to a user."""


class IntacctUnsure(IntacctError):
    """No answer that says what happened: a timeout, a dropped connection, an
    HTTP error or a page that is not Intacct's. A WRITE that ends this way may
    have gone through, so it is read back and never simply sent again."""


def _creds() -> dict:
    return {k: os.getenv(k, "").strip() for k in (*REQUIRED_ENV, ENTITY_ENV)}


def configured() -> bool:
    c = _creds()
    return all(c[k] for k in REQUIRED_ENV)


def _scrub(text: str, creds: dict) -> str:
    out = str(text or "")
    for v in creds.values():
        if isinstance(v, str) and len(v) >= 3:
            out = out.replace(v, "***")
    return " ".join(out.split())[:500]


def _allowed_endpoint(raw: str) -> str:
    u = urlparse(raw or "")
    host = (u.hostname or "").lower()
    if u.scheme != "https" or not (host == "api.intacct.com" or host.endswith(".intacct.com")):
        raise IntacctError("Intacct answered with an endpoint that is not an intacct.com address.")
    return raw


def _default_post(url: str, body: str) -> httpx.Response:
    return httpx.post(url, content=body.encode("utf-8"), timeout=TIMEOUT_SEC,
                      headers={"Content-Type": "application/xml; charset=utf-8"})


def _request(creds: dict, auth_xml: str, function_xml: str) -> str:
    return ("<?xml version=\"1.0\" encoding=\"UTF-8\"?>"
            "<request><control>"
            f"<senderid>{escape(creds['INTACCT_SENDER_ID'])}</senderid>"
            f"<password>{escape(creds['INTACCT_SENDER_PASSWORD'])}</password>"
            f"<controlid>nexus-{uuid.uuid4().hex[:12]}</controlid>"
            "<uniqueid>false</uniqueid><dtdversion>3.0</dtdversion><includewhitespace>false</includewhitespace>"
            "</control><operation>"
            f"<authentication>{auth_xml}</authentication>"
            f"<content><function controlid=\"f-{uuid.uuid4().hex[:8]}\">{function_xml}</function></content>"
            "</operation></request>")


def _login_xml(creds: dict) -> str:
    return ("<login>"
            f"<userid>{escape(creds['INTACCT_USER_ID'])}</userid>"
            f"<companyid>{escape(creds['INTACCT_COMPANY_ID'])}</companyid>"
            f"<password>{escape(creds['INTACCT_USER_PASSWORD'])}</password>"
            f"<locationid>{escape(creds.get(ENTITY_ENV) or '')}</locationid>"
            "</login>")


def _parse(text: str):
    # Intacct never sends a DTD; refusing one keeps entity expansion off even
    # when defusedxml is not installed.
    head = text[:4096].upper()
    if "<!DOCTYPE" in head or "<!ENTITY" in head:
        raise IntacctUnsure("Intacct answered with an unexpected document. Nothing was read.")
    try:
        return _ET.fromstring(text)
    except Exception as e:   # noqa: BLE001 - ParseError or a defusedxml refusal
        raise IntacctUnsure("Intacct answered with something that is not valid XML. Nothing was read.") from e


def _error_text(node, creds: dict) -> str:
    parts = []
    for err in node.iter("error"):
        for tag in ("description2", "description", "correction"):
            v = (err.findtext(tag) or "").strip()
            if v and v not in parts:
                parts.append(v)
    return _scrub(" - ".join(parts), creds) or "Intacct rejected the request"


def _call(post: Poster, url: str, creds: dict, auth_xml: str, function_xml: str):
    """POST one request; return the <result> element or raise IntacctError."""
    try:
        r = post(url, _request(creds, auth_xml, function_xml))
    except httpx.HTTPError as e:
        raise IntacctUnsure(f"Could not reach Intacct ({type(e).__name__}). Try again in a few minutes.") from e
    if r.status_code == 403 and "Refused on dev" in r.text:
        # dev_guard.py stopped it before it left: nothing was sent, so there is nothing to check.
        raise IntacctError("This is the dev site, and it never writes to Intacct. Nothing was sent.")
    if r.status_code != 200:
        raise IntacctUnsure(f"Intacct answered HTTP {r.status_code}. Try again in a few minutes.")
    root = _parse(r.text)
    control = root.find("control")
    if control is not None and (control.findtext("status") or "").strip().lower() == "failure":
        raise IntacctError(f"Intacct: {_error_text(root, creds)}")
    op = root.find("operation")
    if op is None:
        raise IntacctUnsure(f"Intacct: {_error_text(root, creds)}")
    auth = op.find("authentication")
    if auth is not None and (auth.findtext("status") or "").strip().lower() == "failure":
        if creds.get("_reused") and not creds.get("_retried"):
            # A kept session Intacct no longer takes: nothing ran - sign in
            # again and send the same request once.
            _forget_session()
            post2, url2, creds2, sess2 = _open(post, "sent", fresh=True)
            return _call(post2, url2, {**creds2, "_retried": True}, sess2, function_xml)
        raise IntacctError(f"Intacct sign-in failed: {_error_text(op, creds)}")
    result = op.find("result")
    if result is None:
        raise IntacctUnsure(f"Intacct: {_error_text(op, creds)}")
    if (result.findtext("status") or "").strip().lower() != "success":
        raise IntacctError(f"Intacct: {_error_text(result, creds)}")
    return result


def _flatten(el, prefix: str = "") -> dict:
    """<EMPLOYEE><PERSONALINFO><EMAIL1>x</EMAIL1></PERSONALINFO></EMPLOYEE> and
    <PERSONALINFO.EMAIL1>x</PERSONALINFO.EMAIL1> both become
    {'PERSONALINFO.EMAIL1': 'x'}."""
    out = {}
    for child in el:
        key = f"{prefix}{child.tag.upper()}"
        if len(child):
            out.update(_flatten(child, key + "."))
        else:
            out[key] = (child.text or "").strip()
    return out


def _rows(result) -> tuple[list, str, int]:
    data = result.find("data")
    if data is None:
        return [], "", 0
    rows = [_flatten(el) for el in data]
    try:
        remaining = int(data.get("numremaining") or 0)
    except ValueError:
        remaining = 0
    return rows, (data.get("resultId") or "").strip(), remaining


def _employee(row: dict) -> dict:
    return {
        "employeeId": row.get("EMPLOYEEID", ""),
        "printAs": row.get("PERSONALINFO.PRINTAS", ""),
        "firstName": row.get("PERSONALINFO.FIRSTNAME", ""),
        "lastName": row.get("PERSONALINFO.LASTNAME", ""),
        "email": row.get("PERSONALINFO.EMAIL1", ""),
        "status": row.get("STATUS", ""),
        "locationId": row.get("LOCATIONID", ""),
        "locationName": row.get("LOCATIONNAME", "") or row.get("LOCATION.NAME", ""),
        "whenModified": row.get("WHENMODIFIED", ""),
    }


def _read_by_query(fields: list) -> str:
    return (f"<readByQuery><object>EMPLOYEE</object><fields>{escape(','.join(fields))}</fields>"
            f"<query></query><pagesize>{PAGE_SIZE}</pagesize></readByQuery>")


def fetch_employees(post: Optional[Poster] = None) -> list:
    """Every Intacct EMPLOYEE as plain dicts (employeeId, printAs, firstName,
    lastName, email, status, locationId, locationName, whenModified).
    Raises IntacctError with a user-safe message."""
    creds = _creds()
    if not all(creds[k] for k in REQUIRED_ENV):
        raise IntacctError("Intacct is not configured on this server.")
    post = post or _default_post

    session = _call(post, DEFAULT_ENDPOINT, creds, _login_xml(creds), "<getAPISession/>")
    api = session.find("data/api")
    sid = (api.findtext("sessionid") if api is not None else "") or ""
    if not sid.strip():
        raise IntacctError("Intacct did not open a session. Nothing was read.")
    url = _allowed_endpoint(((api.findtext("endpoint") or "").strip() if api is not None else "") or DEFAULT_ENDPOINT)
    creds = {**creds, "_session": sid.strip()}   # scrubbed from any error text too
    sess_xml = f"<sessionid>{escape(sid.strip())}</sessionid>"

    fields = list(EMPLOYEE_FIELDS)
    try:
        result = _call(post, url, creds, sess_xml, _read_by_query(fields))
    except IntacctError as e:
        dropped = [f for f in OPTIONAL_FIELDS if f in str(e).upper()]
        if not dropped:
            raise
        fields = [f for f in fields if f not in dropped]
        result = _call(post, url, creds, sess_xml, _read_by_query(fields))

    rows, result_id, remaining = _rows(result)
    out = [_employee(r) for r in rows]
    pages = 1
    while remaining > 0 and result_id:
        if pages >= MAX_PAGES:
            raise IntacctError("Intacct kept returning more employees than expected. Nothing was read.")
        result = _call(post, url, creds, sess_xml, f"<readMore><resultId>{escape(result_id)}</resultId></readMore>")
        rows, next_id, remaining = _rows(result)
        out.extend(_employee(r) for r in rows)
        result_id = next_id or result_id
        pages += 1
        if not rows:
            break
    return [e for e in out if e["employeeId"]]


# ── One write: a GL journal entry (AMA reclass, CR-13, Oct 23 2026) ─────────
# The only thing Nexus ever writes to Intacct, and only when the AMA push
# switch is on (accounting_assumptions.AMA_PUSH_TO_INTACCT). A NEW entry is
# created - an existing one is never edited. `batch` = {journal, date (ISO),
# description, reference_no, state, lines: [{acct_no, location_id, dept_id,
# memo, debit, credit, vendor_id, customer_id}]}.

def _amount(v) -> str:
    return f"{float(v or 0):.2f}"


def _glentry_xml(line: dict) -> str:
    debit, credit = float(line.get("debit") or 0), float(line.get("credit") or 0)
    tr_type, amount = ("1", debit) if debit else ("-1", credit)
    parts = [f"<ACCOUNTNO>{escape(str(line.get('acct_no') or ''))}</ACCOUNTNO>"]
    for tag, key in (("DEPARTMENT", "dept_id"), ("LOCATION", "location_id")):
        if line.get(key):
            parts.append(f"<{tag}>{escape(str(line[key]))}</{tag}>")
    parts.append(f"<TR_TYPE>{tr_type}</TR_TYPE><TRX_AMOUNT>{_amount(amount)}</TRX_AMOUNT>")
    if line.get("memo"):
        parts.append(f"<DESCRIPTION>{escape(str(line['memo'])[:1000])}</DESCRIPTION>")
    for tag, key in (("VENDORID", "vendor_id"), ("CUSTOMERID", "customer_id")):
        if line.get(key):
            parts.append(f"<{tag}>{escape(str(line[key]))}</{tag}>")
    return "<GLENTRY>" + "".join(parts) + "</GLENTRY>"


def glbatch_xml(batch: dict) -> str:
    """The <create><GLBATCH> function for one journal entry (pure)."""
    day = (batch.get("date") or "")[:10]
    us = f"{day[5:7]}/{day[8:10]}/{day[0:4]}" if len(day) == 10 else ""
    head = (f"<JOURNAL>{escape(batch.get('journal') or '')}</JOURNAL>"
            f"<BATCH_DATE>{escape(us)}</BATCH_DATE>"
            f"<BATCH_TITLE>{escape((batch.get('description') or '')[:80])}</BATCH_TITLE>")
    if batch.get("reference_no"):
        head += f"<REFERENCENO>{escape(str(batch['reference_no'])[:20])}</REFERENCENO>"
    if batch.get("state"):
        head += f"<STATE>{escape(batch['state'])}</STATE>"
    lines = "".join(_glentry_xml(ln) for ln in batch.get("lines") or [])
    return f"<create><GLBATCH>{head}<ENTRIES>{lines}</ENTRIES></GLBATCH></create>"


def create_gl_batch(batch: dict, post: Optional[Poster] = None) -> str:
    """Create one journal entry in Intacct; returns its RECORDNO. Raises
    IntacctError with a user-safe message."""
    creds = _creds()
    if not all(creds[k] for k in REQUIRED_ENV):
        raise IntacctError("Intacct is not configured on this server.")
    if len(batch.get("lines") or []) < 2:
        raise IntacctError("A journal entry needs at least two lines. Nothing was posted.")
    post = post or _default_post
    session = _call(post, DEFAULT_ENDPOINT, creds, _login_xml(creds), "<getAPISession/>")
    api = session.find("data/api")
    sid = (api.findtext("sessionid") if api is not None else "") or ""
    if not sid.strip():
        raise IntacctError("Intacct did not open a session. Nothing was posted.")
    url = _allowed_endpoint(((api.findtext("endpoint") or "").strip() if api is not None else "") or DEFAULT_ENDPOINT)
    creds = {**creds, "_session": sid.strip()}   # scrubbed from any error text too
    result = _call(post, url, creds, f"<sessionid>{escape(sid.strip())}</sessionid>", glbatch_xml(batch))
    data = result.find("data")
    if data is not None:
        for el in data.iter():
            if el.tag.upper() == "RECORDNO" and (el.text or "").strip():
                return el.text.strip()
    return ""


# ── Editing an existing entry (AMA, CR-13 rework, Oct 23 2026) ──────────────
# Neil (23 Oct): "The push should edit the original and the change should be
# visible on the other end. CAREFUL TO GET THIS RIGHT, WE DONT WANT TO SCREW
# UP INTACCT DATA." So an existing GLBATCH is read IN FULL, every line is sent
# back exactly as read but for the account (and the vendor / customer) of the
# AMA line(s), and the entry is read again afterwards to confirm. Anything on
# the entry this code does not know how to carry back (a custom field, a
# foreign currency, a reconciled line) is a refusal - never a silent drop.
# Intacct's GLBATCH update replaces ALL the entry's lines with the ones sent,
# which is why nothing may be left out.

# Header fields sent back on the update, as read.
BATCH_CARRY = ("JOURNAL", "BATCH_DATE", "REVERSEDATE", "BATCH_TITLE", "REFERENCENO", "SUPDOCID", "TAXIMPLICATIONS")
# Line fields sent back on the update, as read (the account, vendor and
# customer of the line being reclassed are the only ones that change).
ENTRY_CARRY = ("DOCUMENT", "ACCOUNTNO", "CURRENCY", "TRX_AMOUNT", "TR_TYPE", "DESCRIPTION", "ALLOCATION", "DEPARTMENT", "LOCATION",
               "PROJECTID", "CUSTOMERID", "VENDORID", "EMPLOYEEID", "ITEMID", "CLASSID", "CONTRACTID", "WAREHOUSEID", "BILLABLE",
               "EXCH_RATE_DATE", "EXCH_RATE_TYPE_ID", "EXCHANGE_RATE")
# Fields Intacct answers with that are computed or read-only - safe to leave
# off an update (Intacct fills them again). Anything else that comes back
# non-empty and is not carried makes the entry uneditable from Nexus.
_READ_ONLY = {
    "RECORDNO", "BATCHNO", "BATCH_NUMBER", "LINE_NO", "ENTRY_DATE", "STATE", "MODULE", "AMOUNT", "BASECURR",
    "CREATEDBY", "MODIFIEDBY", "USERID", "CLEARED", "CLRDATE", "RECON_DATE", "RECONDATE", "TIMEPERIOD", "BOOKID", "ADJ",
    "STATISTICAL", "JOURNAL", "BATCH_DATE", "BATCH_TITLE", "ACCOUNTTYPE", "NORMALBALANCE", "TRX_DEBITAMOUNT", "TRX_CREDITAMOUNT",
    "DEBITAMOUNT", "CREDITAMOUNT", "PARENTENTRY", "TOTAL", "HISTORY_COMMENT", "BILLED", "ISBILLED", "STATUS", "DOCNUMBER",
    # 12/15/2026 (entry 96704, read from Intacct): stamps of who and when, and
    # where the entry came from - Intacct keeps them itself on an update.
    # TRANSACTIONSOURCE is read into the entry (transactionSource) and checked
    # by ama_review.entry_problems: an entry made from a bank transaction is
    # held unless AMA_EDIT_BANK_SOURCE is on.
    "MODIFIED", "LOGINID", "USERNO", "TRANSACTIONSOURCE",
    # 12/18/2026: which kind of subledger summary the entry is (entry 4520,
    # Cash Management) - Intacct's own link, kept by Intacct.
    "PRBATCHRECTYPE",
}
# Fields read-only only while they hold these values (anything else is a
# refusal): SELECTFORPBE is Intacct's per-line flag for project billing.
_READ_ONLY_WHEN = {"SELECTFORPBE": {"", "false", "f"}}
_READ_ONLY_ENDINGS = ("NAME", "TITLE", "KEY", "DIMKEY", "_URL", "_NO")
# JOURNAL_*: the journal's own settings (JOURNAL_BILLABLE, ...), read along
# with the entry; the JOURNAL itself is carried.
_READ_ONLY_STARTS = ("MEGAENTITY", "WHEN", "CREATEDBY", "MODIFIEDBY", "BASE", "JOURNAL_")
_NUM = re.compile(r"^\d{1,20}$")
# Links Intacct keeps on an entry's HEADER to the schedule that made it
# (12/25/2026, IA-1311494, an amortization entry). They stay in `uncarried` -
# Nexus never writes them - and what they held is read into the entry's
# `links`, so a memo-only push can leave them off and read them back
# (ama_review.link_problems / links_moved).
BATCH_LINKS = ("RPESENTRY", "RPESENTRYGLBATCH")


def _uncarried(row: dict, carried: tuple) -> list:
    """The fields of one read row that are set but neither carried nor known
    to be read-only - the reasons an entry cannot be edited from Nexus."""
    out = []
    for k, v in row.items():
        name = k.split(".")[-1].upper()
        if not str(v or "").strip() or name in carried or name in _READ_ONLY:
            continue
        if name in _READ_ONLY_WHEN and str(v).strip().lower() in _READ_ONLY_WHEN[name]:
            continue
        if name.endswith(_READ_ONLY_ENDINGS) or name.startswith(_READ_ONLY_STARTS):
            continue
        out.append(k)
    return sorted(out)


# 12/23/2026 (Neil: "we need to up the speed"): every read and every update
# signed in to Intacct again - one extra round trip each, four or five a
# pushed entry. A session is kept for SESSION_KEEP_SECONDS and shared by the
# server's threads; one Intacct refuses is dropped and the request sent once
# more on a new one (a refused sign-in ran nothing). Only with the real
# poster - a test's own poster always signs in.
SESSION_KEEP_SECONDS = 300
_kept: dict = {}
_kept_lock = threading.Lock()


def _forget_session() -> None:
    with _kept_lock:
        _kept.clear()


def _open(post: Optional[Poster], verb: str, fresh: bool = False):
    creds = _creds()
    if not all(creds[k] for k in REQUIRED_ENV):
        raise IntacctError("Intacct is not configured on this server.")
    keep = post is None or post is _default_post
    post = post or _default_post
    who = tuple(creds.get(k) or "" for k in sorted(creds))
    if keep and not fresh:
        with _kept_lock:
            k = _kept.get("s")
            # The same sign-in through the same sender: a test that swaps the
            # sender (a fake Intacct) never reuses another one's session.
            if k and k["who"] == who and k.get("post") is post and time.monotonic() - k["at"] < SESSION_KEEP_SECONDS:
                return post, k["url"], {**creds, "_session": k["sid"], "_reused": True}, f"<sessionid>{escape(k['sid'])}</sessionid>"
    session = _call(post, DEFAULT_ENDPOINT, creds, _login_xml(creds), "<getAPISession/>")
    api = session.find("data/api")
    sid = (api.findtext("sessionid") if api is not None else "") or ""
    if not sid.strip():
        raise IntacctError(f"Intacct did not open a session. Nothing was {verb}.")
    url = _allowed_endpoint(((api.findtext("endpoint") or "").strip() if api is not None else "") or DEFAULT_ENDPOINT)
    if keep:
        with _kept_lock:
            _kept["s"] = {"who": who, "post": post, "sid": sid.strip(), "url": url, "at": time.monotonic()}
    creds = {**creds, "_session": sid.strip()}   # scrubbed from any error text too
    return post, url, creds, f"<sessionid>{escape(sid.strip())}</sessionid>"


def _query_all(conn, obj: str, query: str, fields: str = "*", max_pages: int = 20) -> list:
    post, url, creds, sess = conn
    result = _call(post, url, creds, sess, f"<readByQuery><object>{obj}</object><fields>{escape(fields)}</fields>"
                                           f"<query>{escape(query)}</query><pagesize>{PAGE_SIZE}</pagesize></readByQuery>")
    rows, result_id, remaining = _rows(result)
    pages = 1
    while remaining > 0 and result_id:
        if pages >= max_pages:
            raise IntacctError(f"Intacct kept returning more {obj} rows than expected. Nothing was changed.")
        result = _call(post, url, creds, sess, f"<readMore><resultId>{escape(result_id)}</resultId></readMore>")
        more, next_id, remaining = _rows(result)
        rows.extend(more)
        result_id = next_id or result_id
        pages += 1
        if not more:
            break
    return rows


def _iso_us(v: str) -> str:
    """Intacct's MM/DD/YYYY as YYYY-MM-DD (an ISO date passes through)."""
    s = (v or "").strip()
    m = re.match(r"^(\d{2})/(\d{2})/(\d{4})$", s)
    return f"{m.group(3)}-{m.group(1)}-{m.group(2)}" if m else s[:10]


def _gl_line(row: dict) -> dict:
    tr = str(row.get("TR_TYPE") or "").strip()
    try:
        amount = round(abs(float(row.get("TRX_AMOUNT") or row.get("AMOUNT") or 0)), 2)
    except ValueError:
        amount = 0.0
    return {
        "recordNo": row.get("RECORDNO", ""), "lineNo": row.get("LINE_NO", ""), "accountNo": row.get("ACCOUNTNO", ""),
        "accountTitle": row.get("ACCOUNTTITLE", ""), "trType": -1 if tr == "-1" else 1, "amount": amount,
        "location": row.get("LOCATION", ""), "department": row.get("DEPARTMENT", ""), "memo": row.get("DESCRIPTION", ""),
        "vendorId": row.get("VENDORID", ""), "customerId": row.get("CUSTOMERID", ""),
        "currency": row.get("CURRENCY", ""), "baseCurrency": row.get("BASECURR", ""), "cleared": row.get("CLEARED", ""),
        "clearedOn": _iso_us(row.get("RECON_DATE") or row.get("RECONDATE") or row.get("CLRDATE") or ""),
        "carry": {k: row[k] for k in ENTRY_CARRY if str(row.get(k) or "").strip()},
        "uncarried": _uncarried(row, ENTRY_CARRY),
    }


def is_inter_entity(ln: dict) -> bool:
    """A due-to / due-from line Intacct wrote by itself to balance an entry
    across entities (12/24/2026, entries 97445 and 97446: IETYPE is set and
    the memo is Intacct's own "Inter-entity due to: 57000"). A line that only
    half looks like one stays an ordinary line, and its IETYPE refuses the
    entry."""
    return ln["uncarried"] == ["IETYPE"] and str(ln["memo"]).startswith("Inter-entity due ")


def _line_sort(ln: dict):
    try:
        return (0, int(ln.get("lineNo") or 0), str(ln.get("recordNo")))
    except ValueError:
        return (1, 0, str(ln.get("recordNo")))


def _read_batch(conn, batch_key: str) -> dict:
    heads = _query_all(conn, "GLBATCH", f"RECORDNO = '{batch_key}'")
    if len(heads) != 1:
        raise IntacctError(f"Intacct has no single journal entry with record number {batch_key}. Nothing was changed.")
    head = heads[0]
    lines = sorted((_gl_line(r) for r in _query_all(conn, "GLENTRY", f"BATCHNO = '{batch_key}'")), key=_line_sort)
    # Intacct's own inter-entity lines stand apart: an update leaves them out
    # and names the source entity, and Intacct writes them again.
    own = [ln for ln in lines if is_inter_entity(ln)]
    lines = [ln for ln in lines if not is_inter_entity(ln)]
    carry = {k: head[k] for k in BATCH_CARRY if str(head.get(k) or "").strip()}
    links = {k: str(head[k]).strip() for k in BATCH_LINKS if str(head.get(k) or "").strip()}
    return {
        **({"links": links} if links else {}),
        "recordNo": head.get("RECORDNO", "") or batch_key, "batchNo": head.get("BATCHNO", "") or head.get("BATCH_NUMBER", ""),
        "journal": head.get("JOURNAL", ""), "date": _iso_us(head.get("BATCH_DATE", "")), "title": head.get("BATCH_TITLE", ""),
        "state": head.get("STATE", ""), "module": head.get("MODULE", ""), "whenModified": head.get("WHENMODIFIED", ""),
        "modifiedBy": head.get("MODIFIEDBY", ""), "transactionSource": str(head.get("TRANSACTIONSOURCE") or "").strip(),
        "prBatchKey": str(head.get("PRBATCHKEY") or "").strip(), "carry": carry,
        "uncarried": _uncarried(head, BATCH_CARRY), "lines": lines, "source": "intacct",
        **({"interEntity": own, "sourceEntity": str(head.get("BASELOCATION_NO") or "").strip()} if own else {}),
    }


def read_gl_batch_of_line(glentry_record: str, post: Optional[Poster] = None) -> dict:
    """The whole journal entry (header and EVERY line, as read) that the
    GLENTRY with this RECORDNO belongs to. Reads only."""
    rec = str(glentry_record or "").strip()
    if not _NUM.match(rec):
        raise IntacctError("The line has no Intacct record number. Nothing was read.")
    conn = _open(post, "read")
    found = _query_all(conn, "GLENTRY", f"RECORDNO = '{rec}'", "RECORDNO,BATCHNO")
    if len(found) != 1 or not _NUM.match(str(found[0].get("BATCHNO") or "")):
        raise IntacctError(f"Intacct has no journal line with record number {rec}. Nothing was read.")
    batch = _read_batch(conn, found[0]["BATCHNO"])
    if not any(ln["recordNo"] == rec for ln in (*batch["lines"], *batch.get("interEntity", []))):
        raise IntacctError(f"Intacct's entry {batch['recordNo']} does not hold line {rec}. Nothing was read.")
    return batch


def reread_gl_batch(batch_key: str, post: Optional[Poster] = None) -> dict:
    """The entry read again by its own RECORDNO (after an update)."""
    if not _NUM.match(str(batch_key or "")):
        raise IntacctError("The entry has no Intacct record number. Nothing was read.")
    return _read_batch(_open(post, "read"), str(batch_key))


def _carry_xml(fields: dict, order: tuple, empty: tuple = ()) -> str:
    """`empty` names the fields a person emptied: they go as an empty element,
    because Intacct keeps a field that is only left out."""
    out = []
    for k in order:
        v = fields.get(k)
        if k in empty:
            out.append(f"<{k}></{k}>")
            continue
        if v is None or not str(v).strip():
            continue
        if k == "TRX_AMOUNT":
            v = _amount(v)
        out.append(f"<{k}>{escape(str(v))}</{k}>")
    return "".join(out)


def glbatch_update_xml(update: dict) -> str:
    """The <update><GLBATCH> function (pure). `update` = {recordNo, header:
    {carried header fields as read}, state, historyComment, lines: [{carried
    line fields}]} - built by ama_review.edit_update and shown to the
    bookkeeper as the preview before it is ever sent."""
    head = f"<RECORDNO>{escape(str(update['recordNo']))}</RECORDNO>" + _carry_xml(update.get("header") or {}, BATCH_CARRY, tuple(update.get("headerEmpty") or ()))
    if update.get("sourceEntity"):
        # An entry across two entities (Charmi, 12/24/2026): with its source
        # entity named, Intacct adds the inter-entity lines itself.
        head += f"<BASELOCATION_NO>{escape(str(update['sourceEntity']))}</BASELOCATION_NO>"
    if update.get("state"):
        head += f"<STATE>{escape(update['state'])}</STATE>"
    if update.get("historyComment"):
        head += f"<HISTORY_COMMENT>{escape(update['historyComment'][:1000])}</HISTORY_COMMENT>"
    ids = update.get("lineRecords") or []
    rows = update.get("lines") or []
    # The entry editor (Neil, 12/23/2026) adds lines: a new one has '' for its
    # record and goes without one, while EVERY line already there still names
    # its own - dropping them all would make Intacct write the whole entry
    # again, reconciled lines included.
    keep = len(ids) == len(rows) and any(ids) and all(i == "" or _NUM.match(str(i)) for i in ids)
    empty = update.get("lineEmpty") or []
    lines = "".join("<GLENTRY>" + (f"<RECORDNO>{escape(str(ids[n]))}</RECORDNO>" if keep and ids[n] else "")
                    + _carry_xml(_written(ln), ENTRY_CARRY, tuple(empty[n]) if n < len(empty) else ()) + "</GLENTRY>" for n, ln in enumerate(rows))
    return f"<update><GLBATCH>{head}<ENTRIES>{lines}</ENTRIES></GLBATCH></update>"


def glbatch_create_xml(entry: dict) -> str:
    """The <create><GLBATCH> function for a new entry from the entry editor
    (Neil, 12/24/2026; pure). Its lines are written exactly as an update
    writes a new line, the form 103 confirmed updates went through in."""
    head = _carry_xml(entry.get("header") or {}, BATCH_CARRY)
    if entry.get("sourceEntity"):
        head += f"<BASELOCATION_NO>{escape(str(entry['sourceEntity']))}</BASELOCATION_NO>"
    head += f"<STATE>{escape(entry['state'])}</STATE>"
    if entry.get("historyComment"):
        head += f"<HISTORY_COMMENT>{escape(entry['historyComment'][:1000])}</HISTORY_COMMENT>"
    lines = "".join("<GLENTRY>" + _carry_xml(ln, ENTRY_CARRY) + "</GLENTRY>" for ln in entry.get("lines") or [])
    return f"<create><GLBATCH>{head}<ENTRIES>{lines}</ENTRIES></GLBATCH></create>"


def create_entry(entry: dict, post: Optional[Poster] = None) -> str:
    """Create the entry and return its RECORDNO ('' when Intacct said yes
    without naming it). IntacctUnsure = it may exist: look for it with
    find_entries, never send it again."""
    if len(entry.get("lines") or []) < 2:
        raise IntacctError("A journal entry needs at least two lines. Nothing was sent.")
    post_, url, creds, sess = _open(post, "changed")
    data = _call(post_, url, creds, sess, glbatch_create_xml(entry)).find("data")
    for el in data.iter() if data is not None else ():
        if el.tag.upper() == "RECORDNO" and _NUM.match((el.text or "").strip()):
            return el.text.strip()
    return ""


def find_entries(journal: str, day: str, post: Optional[Poster] = None) -> list:
    """[{recordNo, title, reference}] of one journal's entries on one day:
    what was there before a new entry was sent, and after. Reads only."""
    if not _SYMBOL.match(journal or ""):
        raise IntacctError("Pick the journal.")
    rows = _query_all(_open(post, "read"), "GLBATCH", f"JOURNAL = '{journal}' AND BATCH_DATE = '{_us_day(day)}'", "RECORDNO,BATCH_TITLE,REFERENCENO")
    return [{"recordNo": str(r.get("RECORDNO") or "").strip(), "title": str(r.get("BATCH_TITLE") or ""), "reference": str(r.get("REFERENCENO") or "")} for r in rows]


def find_reversals(journal: str, since: str, post: Optional[Poster] = None) -> list:
    """[{recordNo, title, date}] of the "Reversed - ..." entries on a journal
    from a day on. Intacct writes one the moment an entry with a reversal date
    is posted, or when somebody presses its own Reverse. Reads only."""
    if not _SYMBOL.match(journal or ""):
        raise IntacctError("Pick the journal.")
    rows = _query_all(_open(post, "read"), "GLBATCH", f"JOURNAL = '{journal}' AND BATCH_TITLE like 'Reversed%' AND BATCH_DATE >= '{_us_day(since)}'", "RECORDNO,BATCH_TITLE,BATCH_DATE")
    return [{"recordNo": str(r.get("RECORDNO") or "").strip(), "title": str(r.get("BATCH_TITLE") or ""), "date": _iso_us(str(r.get("BATCH_DATE") or ""))} for r in rows]


# ── Attachments (Neil, 12/30/2026) ───────────────────────────────────────────
# An entry's support files, as Intacct keeps them: one attachments record
# ("supdoc") holding the files, named on the entry by SUPDOCID. It is made
# BEFORE the entry, so an entry never goes in without the files it was meant
# to carry.
ATTACH_FOLDER = "Nexus"
_folder_made = False


def attachments_xml(supdoc: str, name: str, files: list) -> str:
    """`files` = [(file name, bytes)]. Pure."""
    import base64
    rows = []
    for title, data in files:
        stem, dot, ext = str(title or "File").rpartition(".")
        stem, ext = (stem, ext) if dot and stem and re.match(r"^[A-Za-z0-9]{1,8}$", ext) else (str(title or "File"), "txt")
        rows.append(f"<attachment><attachmentname>{escape(re.sub(r'[^A-Za-z0-9 _()-]+', ' ', stem).strip()[:80] or 'File')}</attachmentname>"
                    f"<attachmenttype>{escape(ext.lower())}</attachmenttype><attachmentdata>{base64.b64encode(data).decode('ascii')}</attachmentdata></attachment>")
    return (f"<create_supdoc><supdocid>{escape(supdoc)}</supdocid><supdocname>{escape(name[:80] or supdoc)}</supdocname>"
            f"<supdocfoldername>{ATTACH_FOLDER}</supdocfoldername><supdocdescription>{escape(name[:200])}</supdocdescription>"
            f"<attachments>{''.join(rows)}</attachments></create_supdoc>")


def create_attachments(supdoc: str, name: str, files: list, post: Optional[Poster] = None) -> str:
    """Put the files in Intacct; returns the id the entry names them by."""
    global _folder_made
    conn = _open(post, "sent")
    if not _folder_made:
        try:
            _call(*conn, f"<create_supdocfolder><supdocfoldername>{ATTACH_FOLDER}</supdocfoldername></create_supdocfolder>")
        except IntacctUnsure:
            raise
        except IntacctError:
            pass                    # it is there already; if it is not, the files below say so
    result = _call(*conn, attachments_xml(supdoc, name, files))
    _folder_made = True
    return (result.findtext("key") or "").strip() or supdoc      # Intacct's own number where it numbers them itself


_EXCH = ("EXCH_RATE_DATE", "EXCH_RATE_TYPE_ID", "EXCHANGE_RATE")


def _written(line: dict) -> dict:
    """A line as an update writes it. 12/23/2026 (entries 89993 and 92557, Neil
    and Urmi): Intacct READS a line in the books' own currency with rate type
    -1 and rate 1, and REFUSES -1 on a write ("Exchange Rate Type is not
    valid"). A line at a rate of 1 leaves the three exchange fields off -
    Intacct keeps them as they are; every one of the 21 journal edits that went
    through was sent without them. A line at any other rate is a real foreign
    currency and keeps them, as read."""
    rate = str(line.get("EXCHANGE_RATE") or "").strip()
    try:
        at_one = rate == "" or float(rate) == 1.0
    except ValueError:
        at_one = False
    if not at_one:
        return line
    return {k: v for k, v in line.items() if k not in _EXCH}


def update_gl_batch(update: dict, post: Optional[Poster] = None) -> str:
    """Send one GLBATCH update (the original entry, edited) and return what
    Intacct answered (its RECORDNO, else 'success'). Raises IntacctError with
    a user-safe message. Callers re-read the entry afterwards to confirm."""
    if not _NUM.match(str(update.get("recordNo") or "")):
        raise IntacctError("The entry has no Intacct record number. Nothing was changed.")
    if len(update.get("lines") or []) < 2:
        raise IntacctError("A journal entry needs at least two lines. Nothing was changed.")
    post_, url, creds, sess = _open(post, "changed")
    result = _call(post_, url, creds, sess, glbatch_update_xml(update))
    data = result.find("data")
    if data is not None:
        for el in data.iter():
            if el.tag.upper() == "RECORDNO" and (el.text or "").strip():
                return el.text.strip()
    return "success"


# ── A credit card summary entry: change the card transaction (Neil, 12/18/2026) ──
# Intacct's Cash Management posts credit card charges to the books as a
# "Batch Summary Entry" (GLBATCH, MODULE 11.CM). The real record is the
# credit card transaction (CCTRANSACTION) and its lines; the summary is made
# from it. Neil (12/17/2026: "we need to find a way to get these done", the
# original edited, never a new entry): Nexus changes the account and fields
# of the card transaction's line, and Intacct makes the summary again.
# The card transactions behind a summary share its PRBATCHKEY. Read in full,
# every line sent back as read but for the fields being changed - the same
# rule as a GLBATCH update - and anything that is not carried is a refusal.

# Card transaction line fields: as Intacct reads them -> as an update writes
# them (CCPAYITEM). A read field missing here and not read-only refuses.
CC_LINE_FIELDS = {
    "ACCOUNTNO": "GLACCOUNTNO", "GLACCOUNTNO": "GLACCOUNTNO", "TRX_AMOUNT": "PAYMENTAMOUNT", "DESCRIPTION": "DESCRIPTION",
    "ENTRYDESCRIPTION": "DESCRIPTION", "LOCATIONID": "LOCATIONID", "LOCATION": "LOCATIONID", "DEPARTMENTID": "DEPARTMENTID",
    "DEPARTMENT": "DEPARTMENTID", "PROJECTID": "PROJECTID", "CUSTOMERID": "CUSTOMERID", "VENDORID": "VENDORID",
    "EMPLOYEEID": "EMPLOYEEID", "ITEMID": "ITEMID", "CLASSID": "CLASSID", "CONTRACTID": "CONTRACTID",
    "WAREHOUSEID": "WAREHOUSEID", "BILLABLE": "BILLABLE", "ALLOCATION": "ALLOCATION",
}
# The order a CCPAYITEM is written in.
CC_WRITE_ORDER = ("GLACCOUNTNO", "DESCRIPTION", "PAYMENTAMOUNT", "LOCATIONID", "DEPARTMENTID", "PROJECTID", "CUSTOMERID",
                  "VENDORID", "EMPLOYEEID", "ITEMID", "CLASSID", "CONTRACTID", "WAREHOUSEID", "BILLABLE", "ALLOCATION")
# Read on a card line, worked out or kept by Intacct itself.
_CC_READ_ONLY = _READ_ONLY | {
    "AMOUNT", "TOTALPAID", "TOTALSELECTED", "TRX_TOTALPAID", "TRX_TOTALSELECTED", "TOTALDUE", "TRX_TOTALDUE",
    "CURRENCY", "EXCH_RATE_DATE", "EXCH_RATE_TYPE_ID", "EXCHANGE_RATE", "RECORDTYPE", "ENTRYDATE", "LINEITEM",
    "RELEASETOPAY", "PAYMENTPRIORITY", "SUBTOTAL", "PRENTRYKEY", "OFFSETACCOUNTNO", "OFFSETGLACCOUNTNO",
}
_CC_MODULES = ("11.CM", "CM", "CASH MANAGEMENT")
# Four more fields Intacct answers on EVERY card line (12/21/2026, entries
# 4520, 4358, 4496 and 4524: every card summary was refused for them). None
# is written on an update, so each is let through only where leaving it off
# cannot change the line - otherwise it still refuses, with its value:
#   TOTALEXPENSED   Intacct's own running total of the line - always.
#   ISTAX           the "tax line" flag - only while it is false.
#   FINANCIALENTITY the card account - only when it is the transaction's own
#                   card (the update never touches the transaction's card).
#   DEPT            Intacct's copy of the department - only when the line
#                   also reads a DEPARTMENTID, which is written back.
# What they held is kept on the line (`kept`) and read back after a push:
# a card line whose kept fields moved is Unconfirmed, never Edited.
_CC_KEPT = ("DEPT", "FINANCIALENTITY", "ISTAX", "TOTALEXPENSED")
_FALSE = {"", "false", "f", "0", "no", "n"}


def _cc_kept_ok(name: str, value: str, write: dict, card: str) -> bool:
    v = str(value or "").strip()
    if name == "TOTALEXPENSED":
        return True
    if name == "ISTAX":
        return v.lower() in _FALSE
    if name == "FINANCIALENTITY":
        return bool(card) and v == card
    if name == "DEPT":
        return bool(write.get("DEPARTMENTID"))
    return False


def is_card_summary(batch: dict) -> bool:
    """A Cash Management summary entry with its subledger link."""
    return str(batch.get("module") or "").strip().upper() in _CC_MODULES and _NUM.match(str(batch.get("prBatchKey") or "")) is not None


def _cc_line(row: dict, card: str = "") -> dict:
    write = {}
    for k, w in CC_LINE_FIELDS.items():
        v = row.get(k)
        if v is not None and str(v).strip() and w not in write:
            write[w] = str(v).strip()
    if "PAYMENTAMOUNT" not in write and str(row.get("AMOUNT") or "").strip():
        write["PAYMENTAMOUNT"] = str(row["AMOUNT"]).strip()
    try:
        amount = round(float(write.get("PAYMENTAMOUNT") or 0), 2)
    except ValueError:
        amount = 0.0
    card = str(card or "").strip()
    odd, values, kept = [], {}, {}
    for k in _uncarried(row, tuple(CC_LINE_FIELDS)):
        name = k.split(".")[-1].upper()
        if name in _CC_READ_ONLY:
            continue
        if name in _CC_KEPT and _cc_kept_ok(name, row.get(k), write, card):
            if name != "TOTALEXPENSED":          # a total Intacct works out again - not compared
                kept[name] = str(row.get(k) or "").strip()
            continue
        odd.append(k)
        values[k] = str(row.get(k) or "").strip()[:40]
    return {"recordNo": str(row.get("RECORDNO") or ""), "lineNo": str(row.get("LINE_NO") or ""), "accountNo": write.get("GLACCOUNTNO", ""),
            "amount": amount, "write": write, "uncarried": odd, "uncarriedValues": values, "kept": kept}


def _cc_read(conn, query: str) -> list:
    heads = _query_all(conn, "CCTRANSACTION", query)
    out = []
    for h in heads:
        rec = str(h.get("RECORDNO") or "").strip()
        if not _NUM.match(rec):
            raise IntacctError("Intacct answered a card transaction without its record number. Nothing was changed.")
        card = str(h.get("FINANCIALENTITY") or "").strip()
        lines = sorted((_cc_line(r, card) for r in _query_all(conn, "CCTRANSACTIONENTRY", f"RECORDKEY = '{rec}'")), key=_line_sort)
        out.append({"recordNo": rec, "recordId": str(h.get("RECORDID") or ""), "date": _iso_us(h.get("WHENCREATED", "")),
                    "state": str(h.get("STATE") or ""), "description": str(h.get("DESCRIPTION") or ""),
                    "card": str(h.get("FINANCIALENTITY") or ""), "lines": lines,
                    "cleared": str(h.get("CLEARED") or "").strip(), "clearedOn": _iso_us(h.get("CLRDATE") or h.get("RECON_DATE") or "")})
    return out


def read_open_books(post: Optional[Poster] = None) -> dict:
    """{entity: the day its books are open from, YYYY-MM-DD}: Intacct's own
    "Open books from" on each entity. An earlier day is in a closed period. An
    entity Intacct gives no day for is left out: not known is never the same
    as open. Reads only."""
    out = {}
    for r in _query_all(_open(post, "read"), "LOCATIONENTITY", ""):
        code = str(r.get("LOCATIONID") or "").strip()
        day = _iso_us(r.get("STARTOPEN") or "")
        if code and re.match(r"^\d{4}-\d{2}-\d{2}$", day):
            out[code] = day
    return out


# The dimensions an allocation may put on its shares that a journal entry line in
# Nexus has, as the editor names them; the others it can carry are read so that
# an allocation using one is refused, never split without it.
# Our Project-Job is Intacct's CLASS (ama_review.LINE_FIELDS), never its PROJECT.
_ALLOCATION_DIMS = {"LOCATIONID": "location", "DEPARTMENTID": "department", "CLASSID": "project", "CUSTOMERID": "customer",
                    "VENDORID": "vendor", "EMPLOYEEID": "employee", "ITEMID": "item"}
_ALLOCATION_OTHER = {"PROJECTID": "Project", "CONTRACTID": "Contract", "WAREHOUSEID": "Warehouse", "TASKID": "Task", "COSTTYPEID": "Cost Type"}


def _allocation_why(kind: str, parts: list, other: list) -> str:
    """Why Nexus cannot split by this allocation ('' = it can). Nothing is guessed."""
    if not parts:
        return "Intacct did not say how it is split"
    if other:
        return f"It also sets {' and '.join(other)}, which a line in Nexus does not have"
    if not kind:
        return "It is a kind of split Nexus does not know"
    if any(p["value"] is None for p in parts):
        return "One of its shares could not be read"
    whole = sum((Decimal(p["value"]) for p in parts if p["by"] == "percent"), Decimal(0))
    if kind != "amount" and whole != 100:
        return f"Its percentages add up to {whole.normalize():f}%, not 100%"
    return ""


def read_allocations(post: Optional[Poster] = None) -> list:
    """Intacct's own transaction allocations (General Ledger > Allocations),
    the active ones, each with its shares in order: [{id, name, kind: percent |
    amount | mixed, why, parts: [{by: percent | amount, value, <dimension>}]}].
    `why` says what keeps Nexus from using one. Reads only."""
    conn = _open(post, "read")
    heads = _query_all(conn, "ALLOCATION", "")
    shares: dict = {}
    for r in _query_all(conn, "ALLOCATIONENTRY", "") if heads else []:
        shares.setdefault(str(r.get("ALLOCATIONKEY") or "").strip(), []).append(r)
    out = []
    for h in heads:
        code = str(h.get("ALLOCATIONID") or "").strip()
        if not code or str(h.get("STATUS") or "active").strip().lower() not in ("active", "t", "true"):
            continue
        said = str(h.get("TYPE") or "Percentage").strip().lower()
        kind = "percent" if said.startswith("percent") else "amount" if said.startswith(("absolute", "exact")) else "mixed" if said.startswith("fixed") else ""
        parts, other = [], []
        rows = shares.get(str(h.get("RECORDNO") or "").strip(), [])
        for r in sorted(rows, key=lambda x: (int(x["LINE_NO"]) if str(x.get("LINE_NO") or "").isdigit() else 0, int(x["RECORDNO"]) if str(x.get("RECORDNO") or "").isdigit() else 0)):
            try:
                value = Decimal(str(r.get("VALUE") or "").replace(",", ""))
                value = f"{value:f}" if value.is_finite() and value >= 0 else None
            except (InvalidOperation, ValueError):
                value = None
            by = kind if kind != "mixed" else "amount" if str(r.get("VALUETYPE") or "").strip().lower().startswith("amount") else "percent"
            parts.append({"by": by or "percent", "value": value, **{k: str(r.get(f) or "").strip() for f, k in _ALLOCATION_DIMS.items()}})
            other += [w for f, w in _ALLOCATION_OTHER.items() if str(r.get(f) or "").strip() and w not in other]
        out.append({"id": code, "name": str(h.get("DESCRIPTION") or "").strip(), "kind": kind, "parts": parts, "why": _allocation_why(kind, parts, other)})
    return sorted(out, key=lambda a: a["id"].lower())


def read_card_transactions(pr_batch_key: str, post: Optional[Poster] = None) -> list:
    """The credit card transactions (each with every line, as read) behind a
    Cash Management summary entry. Reads only."""
    key = str(pr_batch_key or "").strip()
    if not _NUM.match(key):
        raise IntacctError("The summary entry has no link to its card transactions. Nothing was read.")
    found = _cc_read(_open(post, "read"), f"PRBATCHKEY = '{key}'")
    if not found:
        raise IntacctError("Intacct has no credit card transaction behind this summary entry. Make this change in Intacct.")
    return found


def reread_card_transaction(record_no: str, post: Optional[Poster] = None) -> dict:
    if not _NUM.match(str(record_no or "")):
        raise IntacctError("The card transaction has no Intacct record number. Nothing was read.")
    found = _cc_read(_open(post, "read"), f"RECORDNO = '{record_no}'")
    if len(found) != 1:
        raise IntacctError(f"Intacct has no single card transaction {record_no}.")
    return found[0]


def read_card_charge(line_no: str, post: Optional[Poster] = None) -> dict:
    """The one card transaction (every line, as read) that card line
    `line_no` - its own Intacct record number - is on. Reads only."""
    if not _NUM.match(str(line_no or "")):
        raise IntacctError("The card charge has no Intacct record number. Nothing was read.")
    conn = _open(post, "read")
    rows = _query_all(conn, "CCTRANSACTIONENTRY", f"RECORDNO = '{line_no}'")
    key = str(rows[0].get("RECORDKEY") or "").strip() if len(rows) == 1 else ""
    if not _NUM.match(key):
        raise IntacctError("Intacct no longer has this card charge. Refresh the list and look again.")
    found = _cc_read(conn, f"RECORDNO = '{key}'")
    if len(found) != 1:
        raise IntacctError(f"Intacct has no single card transaction {key}.")
    return found[0]


def read_gl_details(line_nos: list, post: Optional[Poster] = None) -> list:
    """The GLDETAIL rows behind journal lines (GLENTRY record numbers): one per
    bill, check, deposit or charge a summary line was made from. Reads only."""
    nums = [str(n) for n in line_nos if _NUM.match(str(n or ""))]
    if not nums:
        return []
    return _query_all(_open(post, "read"), "GLDETAIL", f"GLENTRYKEY IN ({','.join(nums)})")


def cctransaction_update_xml(update: dict) -> str:
    """The legacy <update_cctransaction> function (pure). 12/23/2026: Intacct
    refuses the generic <update><CCTRANSACTION> ("API operation 'UPDATE'
    cannot be performed on objects of type cctransaction", entry 4417) - a
    card transaction is changed only through update_cctransaction, its lines
    by line number (updateccpayitem line_num, 1 = the first line). Only the
    CHANGED lines are sent, each with every field it was read with; the lines
    left out stay as they are, and the push reads every line back."""
    lines = update.get("lines") or []
    changed = update.get("changed")
    picks = range(len(lines)) if changed is None else sorted(int(i) for i in changed)
    items = "".join(f'<updateccpayitem line_num="{i + 1}">' + _cc_item_xml(lines[i]) + "</updateccpayitem>" for i in picks)
    return (f'<update_cctransaction key="{escape(str(update["recordNo"]), {chr(34): "&quot;"})}">'
            f"<updateccpayitems>{items}</updateccpayitems></update_cctransaction>")


# The legacy update writes these, lower case, in this order (no allocation).
CC_LEGACY_ORDER = ("GLACCOUNTNO", "DESCRIPTION", "PAYMENTAMOUNT", "DEPARTMENTID", "LOCATIONID", "CUSTOMERID", "VENDORID",
                   "EMPLOYEEID", "PROJECTID", "ITEMID", "CLASSID", "CONTRACTID", "WAREHOUSEID", "BILLABLE")


def _cc_item_xml(line: dict, empty: tuple = ()) -> str:
    out = []
    for k in CC_LEGACY_ORDER:
        v = line.get(k)
        if k in empty:
            out.append(f"<{k.lower()}></{k.lower()}>")
            continue
        if v is None or not str(v).strip():
            continue
        if k == "PAYMENTAMOUNT":
            v = _amount(v)
        out.append(f"<{k.lower()}>{escape(str(v))}</{k.lower()}>")
    return "".join(out)


def card_edit_xml(update: dict) -> str:
    """The entry editor's change to one card charge (entry_edit.build_update,
    pure): update_cctransaction with the charge's description when it changed,
    each changed line by its number (updateccpayitem) and each new line as a
    ccpayitem - the two may stand in one list (developer.intacct.com, Charge
    Card Transactions). Lines left out stay as they are."""
    items = []
    for it in update.get("items") or []:
        inner = _cc_item_xml(it["fields"], tuple(it.get("empty") or ()))
        items.append(f'<updateccpayitem line_num="{int(it["line"])}">{inner}</updateccpayitem>' if it.get("line") else f"<ccpayitem>{inner}</ccpayitem>")
    said = "" if update.get("description") is None else f"<description>{escape(update['description'])}</description>"
    body = f"<updateccpayitems>{''.join(items)}</updateccpayitems>" if items else ""
    return f'<update_cctransaction key="{escape(str(update["recordNo"]), {chr(34): "&quot;"})}">{said}{body}</update_cctransaction>'


def update_card_transaction(update: dict, post: Optional[Poster] = None) -> str:
    """Send one CCTRANSACTION update and return Intacct's answer. Callers read
    the transaction again afterwards to confirm."""
    if not _NUM.match(str(update.get("recordNo") or "")):
        raise IntacctError("The card transaction has no Intacct record number. Nothing was changed.")
    edit = update.get("kind") == "card-edit"
    if not (update.get("lines") or (edit and (update.get("items") or update.get("description") is not None))):
        raise IntacctError("The card transaction has no lines to send. Nothing was changed.")
    post_, url, creds, sess = _open(post, "changed")
    result = _call(post_, url, creds, sess, card_edit_xml(update) if edit else cctransaction_update_xml(update))
    data = result.find("data")
    if data is not None:
        for el in data.iter():
            if el.tag.upper() == "RECORDNO" and (el.text or "").strip():
                return el.text.strip()
    return "success"


# ── Who keyed an entry (CR-10, Oct 23) ───────────────────────────────────────
# Reports > Audit & Insights > Manual Journal Entries. Neither the Nexus
# Accounting ledger copy nor its sync keeps who created an entry, so the
# journal entry headers (GLBATCH) are read here, READ ONLY, for a date range:
# every field ("*"), so CREATEDBY, MODIFIEDBY, WHENCREATED, WHENMODIFIED and
# whatever source / rule fields the company exposes come back. Intacct
# answers CREATEDBY / MODIFIEDBY as a user's record number; USERINFO turns
# those into login IDs ("vinod.bhole", "system"). Lines (GLENTRY) are read
# only for the entries a caller keeps, for their amount and entities.
_ISO_DAY = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_SYMBOL = re.compile(r"^[A-Za-z0-9_-]{1,20}$")
AUDIT_MAX_PAGES = 100      # 100,000 entry headers in one range at most
_LINE_CHUNK = 100          # BATCHNO IN (...) values per GLENTRY read


def _us_day(iso: str) -> str:
    if not _ISO_DAY.match(iso or ""):
        raise IntacctError("Pick a from and a to date. Nothing was read.")
    return f"{iso[5:7]}/{iso[8:10]}/{iso[0:4]}"


def _audit_head(row: dict) -> dict:
    """A GLBATCH row as the audit read keeps it; `sourceFields` = every
    header field whose name speaks of a source or a rule (as read)."""
    return {
        "recordNo": row.get("RECORDNO", ""), "batchNo": row.get("BATCHNO", "") or row.get("BATCH_NUMBER", ""),
        "journal": row.get("JOURNAL", ""), "date": _iso_us(row.get("BATCH_DATE", "")), "title": row.get("BATCH_TITLE", ""),
        "state": row.get("STATE", ""), "module": row.get("MODULE", ""),
        "createdBy": row.get("CREATEDBY", ""), "modifiedBy": row.get("MODIFIEDBY", ""),
        "whenCreated": row.get("WHENCREATED", ""), "whenModified": row.get("WHENMODIFIED", ""),
        "sourceFields": {k: v for k, v in row.items() if ("SOURCE" in k or "RULE" in k) and str(v or "").strip()},
    }


def _quoted(values) -> str:
    return ",".join(f"'{v}'" for v in values)


def read_entry_audit(from_iso: str, to_iso: str, journals=None, keep=None, post: Optional[Poster] = None) -> dict:
    """{entries, users}: the journal entry headers dated from..to (optionally
    of some journals) with who created and last changed each one, as login
    IDs; for the entries `keep(entry)` accepts (all when None), `amount` (the
    debits) and `locations` (the entities of its lines). Reads only."""
    syms = [str(s).strip().upper() for s in (journals or []) if str(s or "").strip()]
    if any(not _SYMBOL.match(s) for s in syms):
        raise IntacctError("A journal symbol is letters and numbers only. Nothing was read.")
    query = f"BATCH_DATE >= '{_us_day(from_iso)}' AND BATCH_DATE <= '{_us_day(to_iso)}'"
    if syms:
        query += f" AND JOURNAL IN ({_quoted(syms)})"
    conn = _open(post, "read")
    heads = [_audit_head(r) for r in _query_all(conn, "GLBATCH", query, max_pages=AUDIT_MAX_PAGES)]
    users = {}
    for u in _query_all(conn, "USERINFO", "", "RECORDNO,LOGINID,DESCRIPTION", max_pages=AUDIT_MAX_PAGES):
        login = str(u.get("LOGINID") or "").strip()
        if login:
            users[str(u.get("RECORDNO") or "").strip()] = login
    for h in heads:
        for k in ("createdBy", "modifiedBy"):
            v = str(h[k] or "").strip()
            h[k] = users.get(v, v)
    kept = [h for h in heads if keep is None or keep(h)]
    keys = [str(h["recordNo"]) for h in kept if _NUM.match(str(h["recordNo"] or ""))]
    totals: dict = {}
    for i in range(0, len(keys), _LINE_CHUNK):
        chunk = keys[i:i + _LINE_CHUNK]
        for ln in _query_all(conn, "GLENTRY", f"BATCHNO IN ({_quoted(chunk)})", "BATCHNO,TR_TYPE,AMOUNT,TRX_AMOUNT,LOCATION", max_pages=AUDIT_MAX_PAGES):
            t = totals.setdefault(str(ln.get("BATCHNO") or ""), {"amount": 0.0, "locations": set()})
            if str(ln.get("TR_TYPE") or "").strip() != "-1":
                try:
                    t["amount"] += abs(float(ln.get("AMOUNT") or ln.get("TRX_AMOUNT") or 0))
                except ValueError:
                    pass
            if str(ln.get("LOCATION") or "").strip():
                t["locations"].add(str(ln["LOCATION"]).strip())
    for h in kept:
        t = totals.get(str(h["recordNo"]), {"amount": 0.0, "locations": set()})
        h["amount"] = round(t["amount"], 2)
        h["locations"] = sorted(t["locations"])
    return {"entries": kept, "users": users}

# ── Vendors, customers, items, classes and departments (Neil, 12/29/2026) ────
# "Edit vendors directly in nexus and push it back to intacct." Only the
# fields named here are ever read or written: a vendor's bank and payment
# details are not among them, so no path in Nexus can show or change them.
# Email, phone, print-as and address are the record's display CONTACT in
# Intacct, and a contact can stand behind more than one record - the caller
# checks that (partner_push.py) before it is changed.
MASTER = {  # kind: (object, its id field, its name field)
    "vendor": ("VENDOR", "VENDORID", "NAME"), "customer": ("CUSTOMER", "CUSTOMERID", "NAME"),
    "item": ("ITEM", "ITEMID", "NAME"), "class": ("CLASS", "CLASSID", "NAME"), "department": ("DEPARTMENT", "DEPARTMENTID", "TITLE"),
}
WITH_CONTACT = ("vendor", "customer")
_CONTACT = {"displayName": "PRINTAS", "phone": "PHONE1", "email": "EMAIL1"}
_ADDRESS = {"address.line1": "ADDRESS1", "address.line2": "ADDRESS2", "address.city": "CITY", "address.state": "STATE",
            "address.zip": "ZIP", "address.country": "COUNTRY"}
_COUNTRY_CODE = "DISPLAYCONTACT.MAILADDRESS.COUNTRYCODE"
CONTACT_FIELDS = (*_CONTACT, *_ADDRESS)
_US = {"us", "usa", "united states", "united states of america"}


def _master(kind: str) -> tuple:
    if kind not in MASTER:
        raise IntacctError("Nexus does not change this kind of record in Intacct.")
    return MASTER[kind]


def _said(v) -> str:
    """A value inside a query's quotes (Intacct escapes a quote with a backslash)."""
    return str(v or "").replace("\\", "\\\\").replace("'", "\\'")


def _master_fields(kind: str) -> list:
    _, id_field, name_field = _master(kind)
    out = ["RECORDNO", id_field, name_field, "STATUS"]
    if kind in WITH_CONTACT:
        out += ["TERMNAME", "TAXID", "TOTALDUE", "DISPLAYCONTACT.CONTACTNAME", *(f"DISPLAYCONTACT.{t}" for t in _CONTACT.values()),
                *(f"DISPLAYCONTACT.MAILADDRESS.{t}" for t in _ADDRESS.values()), _COUNTRY_CODE]
    return out


def _master_row(kind: str, row: dict) -> dict:
    _, id_field, name_field = _master(kind)
    c = "DISPLAYCONTACT."
    out = {"recordNo": row.get("RECORDNO", ""), "id": row.get(id_field, ""), "name": row.get(name_field, ""), "status": row.get("STATUS", "")}
    if kind in WITH_CONTACT:
        out.update({"terms": row.get("TERMNAME", ""), "taxId": row.get("TAXID", ""), "totalDue": row.get("TOTALDUE", ""),
                    "contactName": row.get(f"{c}CONTACTNAME", ""), "countryCode": row.get(f"{c}MAILADDRESS.COUNTRYCODE", ""),
                    **{f: row.get(c + t, "") for f, t in _CONTACT.items()}, **{f: row.get(f"{c}MAILADDRESS.{t}", "") for f, t in _ADDRESS.items()}})
    return out


def _master_query(conn, kind: str, query: str) -> list:
    fields = _master_fields(kind)
    try:
        rows = _query_all(conn, _master(kind)[0], query, ",".join(fields))
    except IntacctError:
        if fields[-1] != _COUNTRY_CODE:
            raise
        rows = _query_all(conn, _master(kind)[0], query, ",".join(fields[:-1]))     # only a company with ISO country codes on has it
    return [_master_row(kind, r) for r in rows]


def list_master(kind: str, post: Optional[Poster] = None) -> list:
    """Every item, class or department: [{recordNo, id, name, status}]."""
    return [r for r in _master_query(_open(post, "read"), kind, "") if r["id"]]


def read_master(kind: str, record_id: str = "", record_no: str = "", post: Optional[Poster] = None) -> Optional[dict]:
    """One record as Intacct holds it now, None when it is not there."""
    _, id_field, _ = _master(kind)
    if record_no and not _NUM.match(str(record_no)):
        raise IntacctError("The record has no Intacct record number. Nothing was read.")
    if not (record_id or record_no):
        raise IntacctError("Which record? Nothing was read.")
    rows = _master_query(_open(post, "read"), kind, f"RECORDNO = {record_no}" if record_no else f"{id_field} = '{_said(record_id)}'")
    return next((r for r in rows if (str(r["recordNo"]) == str(record_no) if record_no else r["id"] == record_id)), None)


def find_master(kind: str, name: str, post: Optional[Poster] = None) -> list:
    """The records with exactly this name: what was there before a new one was sent, and after."""
    _, _, name_field = _master(kind)
    return _master_query(_open(post, "read"), kind, f"{name_field} = '{_said(name)}'")


def contact_users(contact: str, post: Optional[Poster] = None) -> list:
    """Every vendor and customer whose display contact is this one: [(kind, id, name)].

    Asked with Intacct's newer `query`: readByQuery takes no field of a linked
    record in its filter ("Joins are not supported"; refused 12/29/2026)."""
    conn = _open(post, "read")

    def look(equal: tuple) -> list:
        out = []
        for kind in WITH_CONTACT:
            obj, id_field, name_field = MASTER[kind]
            out += [(kind, r[id_field], r.get(name_field, "")) for r in _query_linked(conn, obj, [id_field, name_field, _CONTACT_NAME], equal)
                    if r.get(id_field) and r.get(_CONTACT_NAME, "").casefold() == contact.strip().casefold()]
        return out
    try:
        found = look((_CONTACT_NAME, contact))
    except IntacctUnsure:
        raise
    except IntacctError:
        found = []
    return found or look(())        # refused, or not even the record that asked: read every contact name and look here


_CONTACT_NAME = "DISPLAYCONTACT.CONTACTNAME"
_LINKED_PAGE = 2000     # the most `query` gives at once


def _query_linked(conn, obj: str, fields: list, equal: tuple = ()) -> list:
    """`query` (offset pages), whose select and filter take a linked record's fields."""
    post, url, creds, sess = conn
    where = f"<filter><equalto>{_tag('field', equal[0])}{_tag('value', equal[1])}</equalto></filter>" if equal else ""
    rows = []
    while True:
        more, _, left = _rows(_call(post, url, creds, sess, f"<query><object>{obj}</object><select>{''.join(_tag('field', f) for f in fields)}</select>{where}"
                                                             f"<orderby><order>{_tag('field', fields[0])}<ascending/></order></orderby><pagesize>{_LINKED_PAGE}</pagesize><offset>{len(rows)}</offset></query>"))
        if left > 0 and not more:
            raise IntacctError(f"Intacct stopped before the end of its {obj} list.")
        rows += more
        if left <= 0 and len(more) < _LINKED_PAGE:      # both: a sharer on a page never read would be missed in silence
            return rows


def _tag(tag: str, value) -> str:
    # An emptied field goes as an empty element: Intacct keeps one that is only left out.
    return f"<{tag}>{escape(str(value or '').strip())}</{tag}>"


def _address_xml(now: dict, country_code: str) -> str:
    """The WHOLE address, never one line of it: Intacct checks its parts together."""
    parts = "".join(_tag(t, now.get(f)) for f, t in _ADDRESS.items() if t != "COUNTRY" or str(now.get(f) or "").strip())
    return f"<MAILADDRESS>{parts}{_tag('COUNTRYCODE', country_code) if country_code else ''}</MAILADDRESS>"


def master_update_xml(kind: str, live: dict, to: dict) -> list:
    """The <update> functions for one record (pure): its contact card first,
    then the record's own fields. `live` = as just read; `to` = {field: value},
    only what changes."""
    obj, _, name_field = _master(kind)
    out = []
    contact = {f: v for f, v in to.items() if f in CONTACT_FIELDS}
    if contact:
        if kind not in WITH_CONTACT or not live.get("contactName"):
            raise IntacctError("This record has no contact card in Intacct to change. Nothing was sent.")
        xml = _tag("CONTACTNAME", live["contactName"]) + "".join(_tag(t, contact[f]) for f, t in _CONTACT.items() if f in contact)
        if any(f in contact for f in _ADDRESS):
            now = {f: contact.get(f, live.get(f, "")) for f in _ADDRESS}
            code = live.get("countryCode") or ""
            if "address.country" in contact:
                code = "US" if contact["address.country"].strip().lower() in _US else ""
            xml += _address_xml(now, code)
        out.append(f"<update><CONTACT>{xml}</CONTACT></update>")
    own = {"name": name_field, "status": "STATUS"}
    if kind in WITH_CONTACT:
        own.update({"terms": "TERMNAME", "taxId": "TAXID"})
    changed = [(t, to[f]) for f, t in own.items() if f in to]
    if changed:
        if not _NUM.match(str(live.get("recordNo") or "")):
            raise IntacctError("The record has no Intacct record number. Nothing was sent.")
        out.append(f"<update><{obj}>{_tag('RECORDNO', live['recordNo'])}{''.join(_tag(t, v) for t, v in changed)}</{obj}></update>")
    unknown = [f for f in to if f not in contact and f not in own]
    if unknown or not out:
        raise IntacctError("Nexus does not change this field in Intacct. Nothing was sent.")
    return out


def update_master(kind: str, live: dict, to: dict, post: Optional[Poster] = None) -> None:
    """Send the change once. IntacctUnsure = it may have gone through; an
    IntacctError on the second part leaves the first one done. The caller
    reads the record back either way."""
    functions = master_update_xml(kind, live, to)
    post_, url, creds, sess = _open(post, "changed")
    for xml in functions:
        _call(post_, url, creds, sess, xml)


def master_create_xml(kind: str, fields: dict) -> str:
    """A new vendor or customer (pure). Intacct gives it the next number and names its contact."""
    if kind not in WITH_CONTACT:
        raise IntacctError("New records of this kind are made in Intacct. Nothing was sent.")
    if not str(fields.get("name") or "").strip():
        raise IntacctError("A new record needs a name. Nothing was sent.")
    given = {f: v for f, v in fields.items() if str(v or "").strip()}
    contact = _tag("PRINTAS", given.get("displayName") or given["name"]) + "".join(_tag(t, given[f]) for f, t in _CONTACT.items() if f in given and f != "displayName")
    if any(f in given for f in _ADDRESS):
        contact += _address_xml(given, "US" if str(given.get("address.country") or "").strip().lower() in _US else "")
    own = "".join(_tag(t, given[f]) for f, t in (("terms", "TERMNAME"), ("taxId", "TAXID")) if f in given)
    obj = _master(kind)[0]
    return f"<create><{obj}>{_tag('NAME', given['name'])}<DISPLAYCONTACT>{contact}</DISPLAYCONTACT>{own}</{obj}></create>"


def create_master(kind: str, fields: dict, post: Optional[Poster] = None) -> str:
    """Create it and return its RECORDNO ('' when Intacct said yes without
    naming it). IntacctUnsure = it may exist: look for it, never send again."""
    xml = master_create_xml(kind, fields)
    post_, url, creds, sess = _open(post, "changed")
    data = _call(post_, url, creds, sess, xml).find("data")
    for el in data.iter() if data is not None else ():
        if el.tag.upper() == "RECORDNO" and _NUM.match((el.text or "").strip()):
            return el.text.strip()
    return ""
