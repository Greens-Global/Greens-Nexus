"""Accounting > Vendors & Customers (Charmi and Neil, 10/01: "edit a vendor,
change all the details and get pushed to manager for approval").

The records are Intacct's, read through the accounting app's
/api/internal/partners (contract V1) - the same proxy shape as
routers/accounting.py, with every read held to the caller's entity limit
(a limited person sees the partners of their entities and those with no
entity). Nexus keeps only the CHANGE REQUESTS (accounting_partner_changes):
an edit on the screen becomes a pending row with {field: {from, to}}; a
manager who holds the Accounting grant (or anyone at the Full level on it)
approves or declines it, and the requester gets a bell either way. An
approved change shows on the record as its current values with an
"Awaiting Intacct" badge until Intacct holds it.

12/29/2026 (Neil: "edit vendors directly in nexus and push it back to
intacct"; "approvals ... just like editing intacct entries"):
- Who decides = who may push a journal entry (ama_review.may_push), inside
  their entities. Their own edit needs nobody else; what Claude proposed for
  them waits for them like anyone's. Everyone else asks.
- An approved change is WRITTEN to Intacct by partner_push.py (status
  `pushing`), while accounting_assumptions.PARTNER_PUSH is on. Off, it waits
  as before and leaves by the import file.
- Items, classes and departments are changed the same way (name and status);
  their lists are Intacct's own, read directly. New vendors and customers are
  a request with op `create`.
- Bank details are never here. A tax ID is kept encrypted until it is sent and
  shown by its last 4.

Until the accounting app ships the partners route it answers 404; that is
passed on as 501 so the screen can say "not available yet". The requests
list and export work regardless.

Nexus chat triage 10/27/2026, item 15 (Charmi: "we did an update to a vendor
in Intacct and use the Sync option but it still did not update on Nexus"):
- An approved change no longer covers Intacct forever. Every read of the
  Intacct record checks it (`_check_rows`): once Intacct holds the approved
  value the request closes itself as "In Intacct" and the badge goes; when
  Intacct holds a third value (someone changed it there since) Intacct's
  value shows, with a note, and the request closes as "Changed In Intacct".
  Nothing else closes an approved change - it stays "Approved - Awaiting
  Intacct" until the CSV is imported by hand and the next read sees it.
- The accounting app reads vendors and customers changed in Intacct on
  every 30-minute run (it was once a day); the list says how fresh its copy
  is ("Intacct data as of", from the accounting app's sync-status).
- Export Approved CSV for vendors is Intacct's vendor import file
  (INTACCT_VENDOR_TEMPLATE), one row per vendor.
"""
import asyncio
import csv
import io
import re
import time
import uuid
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import StreamingResponse
from pydantic import BaseModel
from sqlalchemy import text
from sqlalchemy.orm import Session

import accounting_assumptions as assumptions
import acct_store
import ama_review
import company_time
import intacct_client
import models
import partner_push
import secret_box
from auth import company_of, require_module_grant
from database import SessionLocal, get_db
from routers import accounting as acct
from routers.accounting import _display_name, _with_children, entity_scope

router = APIRouter(
    prefix="/accounting/partners",
    tags=["Accounting"],
    dependencies=[Depends(require_module_grant("accounting", "viewer"))],
)

_PATH = "/api/internal/partners"
_NOT_READY = "Not available yet - the accounting app needs its update."
_KINDS = ("vendor", "customer")
_LIST_KINDS = ("item", "class", "department")      # company-wide lists, read from Intacct itself
LABELS = {"vendor": "Vendor", "customer": "Customer", "item": "Item", "class": "Class", "department": "Department"}
_STATUSES = ("pending", "approved", "pushing", "check", "in_intacct", "intacct_changed", "declined", "failed")
# Nobody files a second change for a record while one of these stands.
_OPEN = ("pending", "pushing", "check")
_EMAIL = re.compile(r"^[^@\s,;]+@[^@\s,;]+\.[^@\s,;]+$")
# Approved and since seen in Intacct (item 15): still read for which change
# came last on a field, never laid over the record again.
_SEEN = ("in_intacct", "intacct_changed")
# The fields a request may change, in the order the export lists them.
FIELDS = ("displayName", "name", "email", "phone", "address.line1", "address.line2", "address.city", "address.state", "address.zip", "address.country", "terms", "status", "taxId")
_LIST_FIELDS = ("name", "status")
# Approved vendors checked against Intacct per requests read or export.
_SETTLE_MAX = 200

# ── Intacct's vendor import file (item 15, 10/27/2026) ──────────────────────
# Charmi: "the CSV export is not exactly matching the Intacct template so we
# were not able to do the import". Sage Intacct's standard vendor import
# template, header names in the template's order, from Intacct's field list
# for it (Accounts Payable > Vendors > Import > Download template):
# https://www.intacct.com/ia/docs/en_US/help_action/More/Uploading_Data/AP/import-vendors.htm
# (the page lists VENDOR_ACCTNO twice; the template has it once). This is
# the ONE place the columns live: to use Charmi's own template, replace this
# tuple with its header row - the file follows its names and order.
INTACCT_VENDOR_TEMPLATE = (
    "DONOTIMPORT", "VENDOR_ID", "NAME", "PARENT_ID", "TERM_NAME", "VENDTYPE_NAME", "TAX_ID", "TAXGROUP", "CREDIT_LIMIT",
    "VENDOR_ACCTNO", "ACCT_LABEL", "GL_ACCTNO", "BILLING_TYPE", "DISC_ON_CKSTUB", "ONHOLD", "COMMENTS", "FORM1099TYPE",
    "FORM1099BOX", "NAME1099", "CURRENCY", "PAYMENTPRIORITY", "HIDEDISPLAYCONTACT", "ACTIVE",
    "CONTACT_NAME", "COMPANY_NAME", "MRMS", "FIRST_NAME", "MI", "LAST_NAME", "PRINT_AS", "TAXABLE",
    "PHONE1", "PHONE2", "CELLPHONE", "PAGER", "FAX", "EMAIL1", "EMAIL2", "URL1", "URL2",
    "ADDRESS1", "ADDRESS2", "CITY", "STATE", "ZIP", "COUNTRY", "LATITUDE", "LONGITUDE",
    *(f"{p}_{f}" for p in ("R", "P") for f in (
        "CONTACT_NAME", "COMPANY_NAME", "MRMS", "FIRST_NAME", "MI", "LAST_NAME", "PRINT_AS", "TAXABLE", "PHONE1", "PHONE2",
        "CELLPHONE", "PAGER", "FAX", "EMAIL1", "EMAIL2", "URL1", "URL2", "ADDRESS1", "ADDRESS2", "CITY", "STATE", "ZIP", "COUNTRY")),
    "APACCOUNT", "MERGE_PAYMENT_REQUESTS", "DEFAULT_LEAD_TIME", "BILLAPPROVERID",
)
# What Nexus fills, by template header, from the Intacct record with the
# approved changes laid on. ONLY these columns go in the file: Intacct's
# import updates an existing vendor (matched on VENDOR_ID) with every column
# it is given, and a blank cell CLEARS that field on the vendor (Intacct:
# "if you leave a field blank in the import file, the blank entry will
# overwrite any existing information"). So a column Nexus does not hold in
# full - vendor type, 1099, GL group, credit limit, the pay-to and return-to
# contacts, the tax ID (Nexus sees its last 4 only) - is left out rather
# than sent blank, and every column sent carries the vendor's whole current
# value, not just the changed field. CONTACT_NAME is how Intacct finds the
# vendor's contact (the phone, email and address are the contact's).
INTACCT_VENDOR_SOURCES = {
    "DONOTIMPORT": lambda r: "",
    "VENDOR_ID": lambda r: r["id"],
    "NAME": lambda r: r["name"],
    "TERM_NAME": lambda r: r["terms"],
    "ACTIVE": lambda r: "F" if str(r["status"]).strip().lower().startswith("inactive") else "T",
    "CONTACT_NAME": lambda r: r.get("contactName") or "",
    "PRINT_AS": lambda r: r["displayName"],
    "PHONE1": lambda r: r["phone"],
    "EMAIL1": lambda r: r["email"],
    "ADDRESS1": lambda r: r["address"]["line1"],
    "ADDRESS2": lambda r: r["address"]["line2"],
    "CITY": lambda r: r["address"]["city"],
    "STATE": lambda r: r["address"]["state"],
    "ZIP": lambda r: r["address"]["zip"],
    "COUNTRY": lambda r: r["address"]["country"],
}
# The request fields the file carries (a tax ID change is keyed by hand).
_IMPORT_FIELDS = {"name", "terms", "status", "displayName", "phone", "email", "address.line1", "address.line2",
                  "address.city", "address.state", "address.zip", "address.country"}


def intacct_vendor_columns() -> list[str]:
    """The import file's header row: the template's columns Nexus fills, in the template's order."""
    return [h for h in INTACCT_VENDOR_TEMPLATE if h in INTACCT_VENDOR_SOURCES]
_CACHE: dict[str, tuple[float, list]] = {}
_TTL = 120.0
_NOTE_MAX = 1000
_VALUE_MAX = 300
_LISTS: dict[str, tuple[float, list]] = {}
_COPY_AGE = timedelta(hours=26)        # the accounting app reads vendors and customers from Intacct once a day
_COPY_TAKES = timedelta(minutes=30)    # what was written while it was reading may not be in it


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _kind(v: str) -> str:
    k = (v or "vendor").strip().lower()
    if k not in LABELS:
        raise HTTPException(status_code=400, detail="kind must be vendor, customer, item, class or department")
    return k


def _must_decide(db: Session, email: str) -> None:
    if not ama_review.may_push(db, email):
        raise HTTPException(status_code=403, detail="Only the people who may push entries to Intacct approve these changes (Settings > People & Access > Roles & Access, Post To Intacct).")


# ── The records, from the accounting app ─────────────────────────────────────

def _get_sync(params: dict) -> list:
    r = acct.acct_get(f"{acct._ACCT_BASE}{_PATH}", params=params, headers={"x-internal-api-key": acct._ACCT_KEY}, timeout=30)
    if r.status_code == 404:
        raise HTTPException(status_code=501, detail=_NOT_READY)
    if r.status_code != 200:
        raise HTTPException(status_code=424, detail=acct._upstream_detail(r))
    data = r.json()
    if isinstance(data, dict):
        if not data.get("ok", True):
            raise HTTPException(status_code=424, detail=data.get("error") or "Accounting service error")
        data = data.get("partners") or data.get("rows") or data.get("items") or []
    return data if isinstance(data, list) else []


_APP_CAP = 5000         # the accounting app answers this many at most, and says nothing about the rest


def _get_all(clean: dict) -> list:
    """The whole list. Intacct holds 8,910 vendors and the accounting app stops
    at 5,000 (found 12/29/2026), so past its cap the rest is read a thousand
    numbers at a time: V00, V01 ... until a thousand is empty.
    shortcut: relies on ids being a letter and digits given out in order; the
    fix is paging in the accounting app."""
    rows = _get_sync(clean)
    if clean.get("q") or len(rows) < _APP_CAP:
        return rows
    letters = re.match(r"[A-Za-z]*", str(rows[0].get("id") or "")).group(0)
    got = {str(r.get("id") or ""): r for r in rows}
    for i in range(100):
        more = _get_sync({**clean, "q": f"{letters}{i:02d}"})
        if not more:
            break
        got.update({str(r.get("id") or ""): r for r in more})
    return list(got.values())


async def _get(params: dict) -> list:
    """The records as Intacct has them: the accounting app's copy, with what
    Nexus itself wrote to Intacct since that copy was read. Tests replace this."""
    rows, kind = await _copy(params), params.get("kind")
    if kind not in _KINDS:
        return rows
    try:
        read = datetime.fromisoformat((await _intacct_as_of()).replace("Z", "+00:00")) - _COPY_TAKES
    except (ValueError, TypeError):
        read = datetime.now(timezone.utc) - _COPY_AGE
    return await asyncio.to_thread(_with_pushed, rows, kind, str(params.get("q") or "").strip().lower(), read.astimezone(timezone.utc).isoformat())


def _with_pushed(rows: list, kind: str, q: str, since: str) -> list:
    """`rows` with each record Nexus wrote after `since` as Intacct answered
    when it was read back (push_log.after), and the ones it made there."""
    P = models.AccountingPartnerChange
    db = SessionLocal()
    try:
        done = (P.kind == kind, P.status == "in_intacct", P.push_at > since)
        ask = db.query(P.partner_id, P.op, P.push_log).filter(*done)
        if q:       # a new record with every later edit of it, not only the row that made it
            made_here = db.query(P.partner_id).filter(*done, P.op == "create")
            ask = ask.filter(P.partner_id.in_(made_here) | P.partner_id.in_([str(r.get("id") or "") for r in rows if isinstance(r, dict)]))
        pushed = ask.order_by(P.push_at).all()
    finally:
        db.close()
    held, made = {}, set()
    for pid, op, log in pushed:
        after = (log or {}).get("after")
        if pid and after:
            held[pid] = after
            if op == "create":
                made.add(pid)
    if not held:
        return rows
    out = [{**r, **_pushed_row(held.pop(r["id"]))} if isinstance(r, dict) and r.get("id") in held else r for r in rows]
    new = [{"kind": kind, **_pushed_row(held[pid])} for pid in held if pid in made]
    return out + [r for r in new if not q or any(q in r[f].lower() for f in ("id", "name", "email"))]


def _pushed_row(after: dict) -> dict:
    row = {f: str(after.get(f) or "") for f in ("id", "name", "displayName", "taxId", "email", "phone", "terms", "status", "contactName")}
    return {**row, "address": {k: str(after.get(f"address.{k}") or "") for k in ("line1", "line2", "city", "state", "zip", "country")}}


async def _copy(params: dict) -> list:
    """The accounting app's copy. Short cache per kind and search."""
    if params.get("kind") in _LIST_KINDS:
        return await _intacct_list(params["kind"], str(params.get("q") or ""))
    if not acct._ACCT_BASE or not acct._ACCT_KEY:
        raise HTTPException(status_code=503, detail="Accounting service is not configured (ACCOUNTING_BASE_URL / ACCOUNTING_INTERNAL_KEY)")
    clean = {k: v for k, v in params.items() if v not in (None, "")}
    key = "&".join(f"{k}={v}" for k, v in sorted(clean.items()))
    if acct._ACCT_FRESH.get():
        # A Sync also drops this kind's one-record reads, so Export Approved
        # CSV right after it reads each vendor fresh, not a copy up to 2 minutes old.
        kind_part = f"kind={clean.get('kind', '')}"
        for other in [c for c in _CACHE if c != key and kind_part in c.split("&")]:
            _CACHE.pop(other, None)
    hit = _CACHE.get(key)
    now = time.monotonic()
    if hit and now - hit[0] < acct.fresh_ttl(_TTL):    # the list's Sync reads past the cache (10/23 meeting, item 13)
        return hit[1]
    if not acct._ACCT_FRESH.get():
        # The same list for every worker until the next sync (acct_store.py).
        acct_store.note(_PATH, clean)
        kept = await acct_store.get(_PATH, clean)
        if kept:
            age, data = kept
            if age >= acct_store.soft_seconds(_PATH, clean):
                acct_store.behind(f"partners&{key}", lambda: read_live(clean))
            _CACHE[key] = (now, data)
            return data
    return await read_live(clean)


async def _intacct_list(kind: str, q: str) -> list:
    """Items, classes or departments, from Intacct itself: the accounting app
    keeps no full list of them. Kept two minutes, like the vendor list."""
    hit, now = _LISTS.get(kind), time.monotonic()
    if not hit or now - hit[0] >= acct.fresh_ttl(_TTL):
        if not intacct_client.configured():
            raise HTTPException(status_code=503, detail=f"Intacct is not set up on this server, so the {LABELS[kind].lower()} list cannot be read.")
        try:
            hit = (now, await asyncio.to_thread(intacct_client.list_master, kind))
        except intacct_client.IntacctError as e:
            raise HTTPException(status_code=424, detail=str(e))
        _LISTS[kind] = hit
    needle = q.strip().lower()
    return [{"id": r["id"], "kind": kind, "name": r["name"], "status": r["status"]} for r in hit[1]
            if not needle or needle in r["id"].lower() or needle in r["name"].lower()]


async def read_live(clean: dict) -> list:
    """Ask the accounting app, and keep a whole list for every worker."""
    ver, now, seen = acct_store.writing(), time.monotonic(), acct_store.changes(_PATH, clean)
    data = await asyncio.to_thread(_get_all, clean)
    acct_store.took(_PATH, clean, (time.monotonic() - now) * 1000)
    await acct_store.put(_PATH, clean, ver, data, seen)
    if not acct_store.preparing():
        _CACHE["&".join(f"{k}={v}" for k, v in sorted(clean.items()))] = (now, data)
    return data


def _record(p: dict) -> dict:
    """One partner in the shape the screen reads (V1, camelCase)."""
    addr = p.get("address") or {}
    if not isinstance(addr, dict):
        addr = {}
    return {
        "id": str(p.get("id") or p.get("code") or ""),
        "kind": p.get("kind") or "",
        "name": p.get("name") or "",
        "displayName": p.get("displayName") or p.get("display_name") or p.get("name") or "",
        "taxId": p.get("taxId") or p.get("tax_id") or "",
        "email": p.get("email") or "",
        "phone": p.get("phone") or "",
        "address": {k: addr.get(k) or "" for k in ("line1", "line2", "city", "state", "zip", "country")},
        "terms": p.get("terms") or "",
        "status": p.get("status") or "",
        "contactName": p.get("contactName") or p.get("contact_name") or "",
        "entity": p.get("entity") or "",
        "updatedAt": p.get("updatedAt") or p.get("updated_at") or "",
    }


def _set_field(rec: dict, field: str, value) -> None:
    if field.startswith("address."):
        rec["address"][field[8:]] = value
    else:
        rec[field] = value


def _get_field(rec: dict, field: str):
    if field.startswith("address."):
        return (rec.get("address") or {}).get(field[8:], "")
    return rec.get(field, "")


def _norm(field: str, value) -> str:
    """A value as compared with Intacct's: spaces collapsed, case ignored; a
    phone by its digits ("(949)745-3900" is "(949) 745-3900"); the tax ID by
    its last 4 (Intacct's is served masked)."""
    s = " ".join(str(value if value is not None else "").split())
    if field == "phone":
        return re.sub(r"\D", "", s)
    if field == "taxId":
        return re.sub(r"[^0-9A-Za-z]", "", s)[-4:].upper()
    return s.casefold()


def _field_state(field: str, fx: dict, intacct) -> str:
    """One approved field against what Intacct holds now: "match" (Intacct
    has the approved value), "changed" (Intacct has a third value - someone
    changed it there since the request; never said of the masked tax ID),
    else "awaiting" (Intacct still has the old value)."""
    now = _norm(field, intacct)
    if now == _norm(field, fx.get("to")):
        return "match"
    if field != "taxId" and now and now != _norm(field, fx.get("from")):
        return "changed"
    return "awaiting"


def _check_rows(rec: dict, rows: list) -> dict[str, dict[str, dict]]:
    """Each approved or seen row's fields against the Intacct record `rec`
    (as Intacct has it - before any overlay): {row id: {field: {"state",
    "intacct", "latest"}}}. A field a LATER approved change also sets takes
    that change's state - the latest ask on a field is the one Intacct must
    hold (V00045: the 11:12 phone was restyled by the 11:21 one)."""
    out: dict[str, dict[str, dict]] = {}
    latest: dict[str, str] = {}
    for ch in sorted(rows, key=lambda r: r.requested_at or "", reverse=True):
        fields: dict[str, dict] = {}
        for field, fx in (ch.changes or {}).items():
            if field not in FIELDS or not isinstance(fx, dict):
                continue
            cur = _get_field(rec, field)
            if field in latest:
                fields[field] = {"state": latest[field], "intacct": cur, "latest": False}
            else:
                st = _field_state(field, fx, cur)
                latest[field] = st
                fields[field] = {"state": st, "intacct": cur, "latest": True}
        out[ch.id] = fields
    return out


def _settled(fields: dict[str, dict]) -> str:
    """What an approved row becomes once every field is seen: "in_intacct",
    "intacct_changed", or "" while any field still waits for Intacct."""
    states = {f["state"] for f in fields.values()}
    if not states or "awaiting" in states:
        return ""
    return "intacct_changed" if "changed" in states else "in_intacct"


def _overlay(records: list[dict], db: Session, kind: str, check: bool = True) -> list[dict]:
    """Approved changes not yet in Intacct become the record's current values
    (badge "Awaiting Intacct"); a pending one is flagged so nobody files a
    second ask for the same record.

    `check` (records read from Intacct, not the ledger's names-only list):
    each approved change is checked against the record first (item 15). One
    Intacct already holds closes as "in_intacct"; a field Intacct changed to
    something else since shows Intacct's value with a note
    (`intacctChanged`), and a change made only of such fields closes as
    "intacct_changed". Only fields still waiting are laid over the record.
    Closing writes the request row in Nexus - never anything in Intacct."""
    ids = [r["id"] for r in records if r["id"]]
    if not ids:
        return records
    wanted = (*_OPEN, "approved", *_SEEN) if check else (*_OPEN, "approved")
    rows = (db.query(models.AccountingPartnerChange)
            .filter(models.AccountingPartnerChange.kind == kind, models.AccountingPartnerChange.partner_id.in_(ids),
                    models.AccountingPartnerChange.status.in_(wanted))
            .order_by(models.AccountingPartnerChange.requested_at.asc()).all())
    by_id: dict[str, list] = {}
    for r in rows:
        by_id.setdefault(r.partner_id, []).append(r)
    closed = False
    for rec in records:
        changes = by_id.get(rec["id"]) or []
        rec["awaitingIntacct"] = False
        rec["pendingChange"] = any(ch.status in _OPEN for ch in changes)
        rec["openStatus"] = next((ch.status for ch in changes if ch.status in _OPEN), "")
        rec["intacctValues"] = {}
        rec["intacctChanged"] = {}
        live = [ch for ch in changes if ch.status not in _OPEN]
        checks = _check_rows(rec, live) if check else {}
        overlay: dict[str, str] = {}
        for ch in live:                                   # oldest first: a later change wins the field
            seen = checks.get(ch.id)
            if check and ch.status == "approved":
                to = _settled(seen or {})
                if to:
                    ch.status, ch.intacct_seen_at = to, _now()
                    ch.intacct_check = {f: {"state": v["state"], "intacct": v["intacct"]} for f, v in seen.items()}
                    closed = True
            for field, fx in (ch.changes or {}).items():
                if field not in FIELDS or not isinstance(fx, dict):
                    continue
                if not check:
                    if ch.status == "approved":
                        overlay[field] = fx.get("to", "")
                    continue
                f = (seen or {}).get(field) or {}
                if not f.get("latest"):
                    continue
                if f["state"] == "awaiting" and ch.status == "approved":
                    overlay[field] = fx.get("to", "")
                elif f["state"] == "changed" and ch.status in ("approved", "intacct_changed"):
                    rec["intacctChanged"][field] = {"intacct": f["intacct"], "approved": fx.get("to", ""), "approvedAt": ch.decided_at or ""}
        for field, value in overlay.items():
            rec["intacctValues"][field] = _get_field(rec, field)
            _set_field(rec, field, value)
            rec["awaitingIntacct"] = True
    if closed:
        db.commit()
    return records


async def _intacct_record(kind: str, pid: str) -> dict | None:
    """One partner as Intacct has it (no overlay), or None when the
    accounting app does not have it. The accounting app not serving records
    yet (501) is passed on."""
    raw = await _get({"kind": kind, "q": pid})
    found = next((p for p in raw if isinstance(p, dict) and str(p.get("id") or p.get("code") or "") == pid), None)
    if not found:
        return None
    rec = _record(found)
    rec["kind"] = rec["kind"] or kind
    return rec


async def _settle(db: Session, kinds: tuple[str, ...]) -> None:
    """Close the approved changes Intacct now holds before the requests list
    or the export is read (the same check the record list makes), so neither
    offers a change that is already in Intacct. Best effort: while the
    accounting app cannot serve the records nothing is closed."""
    def pairs():
        return (db.query(models.AccountingPartnerChange.kind, models.AccountingPartnerChange.partner_id)
                .filter(models.AccountingPartnerChange.status == "approved", models.AccountingPartnerChange.kind.in_(kinds))
                .distinct().limit(_SETTLE_MAX).all())
    for k, pid in await asyncio.to_thread(pairs):
        try:
            rec = await _intacct_record(k, pid)
        except Exception:  # noqa: BLE001 - the list and the export never fail on the check
            return
        if rec:
            await asyncio.to_thread(_overlay, [rec], db, k)


async def _intacct_as_of() -> str:
    """When the accounting app's vendor and customer copy last caught up with
    Intacct (ISO, UTC): its every-run read of changed records, else its daily
    refresh. "" when it cannot say. Tests replace this."""
    try:
        # Asked once a minute for everyone (acct_store.tick); a Sync asks now.
        d = {} if acct._ACCT_FRESH.get() else await asyncio.to_thread(acct_store.sync_status)
        d = d or await acct._acct_get("/api/internal/sync-status", {})
    except Exception:  # noqa: BLE001 - a missing "as of" line never fails the list
        return ""
    return str(d.get("partners_synced_at") or d.get("last_dimensions_sync_at") or "")


async def _ledger_dimension(kind: str) -> list:
    """The vendor or customer codes on the ledger, with names and status
    (the Reports filter list). Tests replace this."""
    data = await acct._acct_get("/api/internal/reports/dimensions", {"kind": kind})
    return data.get("values") or data.get("rows") or []


async def _ledger_partners(kind: str, text: str, scope: dict, db: Session) -> dict:
    """Vendors or customers as the ledger knows them, when the accounting app
    does not serve the full Intacct record yet. The ledger keeps no entity
    against a vendor or customer, so - like the Reports filter list - the
    list is not open to a person limited to certain entities."""
    if scope["allowed"] is not None:
        raise HTTPException(status_code=403, detail="Your accounting access is limited to certain entities. The vendor and customer list covers every entity, so it is not available to you yet.")
    values = await _ledger_dimension(kind)
    needle = text.lower()
    records = []
    for v in values:
        if not isinstance(v, dict):
            continue
        code = str(v.get("code") or v.get("id") or "").strip()
        if not code:
            continue
        name = str(v.get("name") or "")
        if needle and needle not in code.lower() and needle not in name.lower():
            continue
        rec = _record({"id": code, "kind": kind, "name": name, "status": v.get("status") or ""})
        rec["lines"] = v.get("lines") if isinstance(v.get("lines"), int) else v.get("count")
        records.append(rec)
    records.sort(key=lambda r: (r["displayName"] or r["id"]).lower())
    return {"kind": kind, "source": "ledger", "partners": await asyncio.to_thread(_overlay, records, db, kind, False)}


@router.get("")
async def list_partners(kind: str = "vendor", q: str = "", scope: dict = Depends(entity_scope), db: Session = Depends(get_db)):
    """Vendors or customers as Intacct has them, searched by `q`, with the
    approved-but-not-yet-keyed changes shown as current values, and
    `intacctAsOf` - how fresh the accounting app's copy of Intacct is."""
    k = _kind(kind)
    text = (q or "").strip()[:120]
    _whole_list(k, scope)
    can = await asyncio.to_thread(_can, db, scope)
    try:
        raw = await _get({"kind": k, "q": text})
    except HTTPException as e:
        if e.status_code != 501:
            raise
        # Oct 14 (Neil: "Vendor and Customer, not working at all"): the
        # accounting app's partners route was reverted before it reached
        # production, so every read here was a 501 and the screen only said
        # "not available yet". Until it ships, the list is the ledger's own
        # vendor / customer codes (number, name, status) - read-only.
        return {**await _ledger_partners(k, text, scope, db), **can}
    records = [_record(p) for p in raw if isinstance(p, dict)]
    for r in records:
        r["kind"] = r["kind"] or k
    if scope["allowed"] is not None:
        reach = await _with_children(scope["allowed"]) if scope["allowed"] else set()
        records = [r for r in records if not r["entity"] or r["entity"] in reach]
    partners = await asyncio.to_thread(_overlay, records, db, k)
    return {"kind": k, "source": "intacct", "intacctAsOf": await _intacct_as_of() if k in _KINDS else "", "partners": partners, **can}


def _can(db: Session, scope: dict) -> dict:
    """What this person may do here, for the screen: the routes ask again."""
    return {"mayPush": ama_review.may_push(db, scope["user"]["email"]), "pushOn": partner_push.on()}


def _whole_list(kind: str, scope: dict) -> None:
    if kind in _LIST_KINDS and scope["allowed"] is not None:
        raise HTTPException(status_code=403, detail=f"Your accounting access is limited to certain entities. The {LABELS[kind].lower()} list covers every entity, so it is not available to you.")


# ── Change requests ──────────────────────────────────────────────────────────

class ChangeRequestBody(BaseModel):
    kind: str
    partnerId: str
    partnerName: str = ""
    changes: dict[str, dict]
    note: str = ""
    op: str = "edit"                    # edit | create (partnerId is left empty)
    duplicateOk: bool = False           # a new record whose name is already on the list


class BulkItem(BaseModel):
    partnerId: str = ""
    partnerName: str = ""
    changes: dict[str, dict]
    source: dict | None = None


class BulkBody(BaseModel):
    kind: str
    items: list[BulkItem]
    check: str = ""                     # the Clean Up check they came from
    note: str = ""


class DecisionBody(BaseModel):
    note: str = ""


class DecideBody(BaseModel):
    ids: list[str]
    decision: str                       # approve | decline
    note: str = ""


def _out(r: models.AccountingPartnerChange, db: Session) -> dict:
    return {"id": r.id, "kind": r.kind, "partnerId": r.partner_id, "partnerName": r.partner_name, "changes": r.changes or {},
            "status": r.status, "requestedBy": r.requested_by, "requestedByName": _display_name(r.requested_by, db), "requestedAt": r.requested_at,
            "decidedBy": r.decided_by, "decidedByName": _display_name(r.decided_by, db) if r.decided_by else "", "decidedAt": r.decided_at, "note": r.note or "",
            "intacctSeenAt": r.intacct_seen_at or "", "intacctCheck": r.intacct_check or {}, "op": r.op or "edit", "source": r.source or None,
            "pushError": r.push_error or "", "pushedAt": (r.push_at or "") if r.status == "in_intacct" else "",
            # An address is where a check goes (Neil's plan, 12/29/2026): said on every one, never a block.
            "callFirst": r.kind == "vendor" and (r.op or "edit") == "edit" and any(f.startswith("address.") for f in r.changes or {})}


def _notify(db: Session, *, type: str, recipient: str, title: str, body: str, ref_id: str, requested_by: str) -> None:
    db.add(models.NexusNotification(
        id=str(uuid.uuid4()), type=type, recipient=(recipient or "").lower(), title=title, body=body, ref_id=ref_id,
        item_name="", requested_by=requested_by, action="", actioned=False, read_by="",
        company=company_of(recipient or requested_by, db), created_at=_now(),
    ))


def _deciders(db: Session) -> list[str]:
    """Who gets the bell for a new request: the bookkeepers, as for a journal
    entry somebody else changed (Neil, 12/17/2026; 12/29/2026)."""
    return ama_review.bookkeepers(db)


async def _visible_partners(scope: dict, kinds: tuple[str, ...]) -> set[tuple[str, str]] | None:
    """The (kind, partner id) pairs a change request may concern for this
    caller - the same reach list_partners gives: partners of their entities
    (and sub-entities) and partners with no entity. None = no limit (Neil's
    review, Oct 20: the requests list and export carried every entity's
    from/to values - tax ID, address, email - to any Accounting viewer).
    While the accounting app cannot serve the records (501) nothing is known
    about a partner's entity, so a limited caller sees none - the same
    answer the ledger fallback gives them."""
    if scope["allowed"] is None:
        return None
    reach = await _with_children(scope["allowed"]) if scope["allowed"] else set()
    out: set[tuple[str, str]] = set()
    for k in kinds:
        try:
            raw = await _get({"kind": k})
        except HTTPException as e:
            if e.status_code != 501:
                raise
            continue
        for p in raw:
            if not isinstance(p, dict):
                continue
            rec = _record(p)
            if rec["id"] and (not rec["entity"] or rec["entity"] in reach):
                out.add((rec["kind"] or k, rec["id"]))
    return out


def _within(rows: list, visible: set[tuple[str, str]] | None) -> list:
    if visible is None:
        return rows
    return [r for r in rows if (r.kind, r.partner_id) in visible]


@router.get("/changes")
async def list_changes(status: str = "", kind: str = "", scope: dict = Depends(entity_scope), db: Session = Depends(get_db)):
    """Change requests, newest first; `status` and `kind` narrow them. A
    caller limited to certain entities sees only the requests about partners
    within their reach. Approved ones Intacct now holds are closed first
    (item 15), so "Approved - Awaiting Intacct" means what it says."""
    if status and status not in _STATUSES:
        raise HTTPException(status_code=400, detail=f"status must be one of {', '.join(_STATUSES)}")
    k = _kind(kind) if kind else ""
    asked = (k,) if k in _KINDS else () if k else _KINDS
    await _settle(db, asked)
    visible = await _visible_partners(scope, asked)

    def _read() -> dict:
        P = models.AccountingPartnerChange
        q = db.query(P)
        if status:
            # One to check in Intacct waits on a person too: it stands with the pending ones.
            q = q.filter(P.status.in_(("pending", "check") if status == "pending" else (status,)))
        if k:
            q = q.filter(models.AccountingPartnerChange.kind == k)
        q = q.order_by(models.AccountingPartnerChange.requested_at.desc())
        rows = q.limit(500).all() if visible is None else _within(q.all(), visible)[:500]
        going = db.query(P).filter(P.status == "pushing", *((P.kind == k,) if k else ())).count()
        return {"changes": [_out(r, db) for r in rows], "pushing": going, **_can(db, scope)}
    out = await asyncio.to_thread(_read)
    out["intacctAsOf"] = await _intacct_as_of()
    return out


# Two-int-form advisory lock namespace for "one pending request per record"
# (its own keyspace; daily_briefing and the others use different ones).
_PENDING_LOCK_NS = 517309284


def _lock_partners(db: Session, kind: str, keys: list[str]) -> None:
    """Serialize creates for these records until this transaction ends, so two
    concurrent posts cannot both pass the one-open-change check - a row
    lock alone cannot cover a row that does not exist yet. One statement, in
    one order for everybody (two presses never wait on each other in a ring).
    No-op on SQLite (one writer)."""
    if keys and db.bind.dialect.name == "postgresql":
        db.execute(text("SELECT pg_advisory_xact_lock(CAST(:ns AS integer), hashtext(k)) FROM (SELECT unnest(CAST(:keys AS text[])) AS k ORDER BY 1) t"),
                   {"ns": _PENDING_LOCK_NS, "keys": sorted({f"{kind}:{k}" for k in keys})})


def _key_of(pid: str, name: str) -> str:
    return pid or f"new:{plain_name(name)}"


def _open_changes(db: Session, kind: str, keys: list[str]) -> dict:
    """{key: the open change} of these records, under their locks, in ONE read."""
    _lock_partners(db, kind, keys)
    P = models.AccountingPartnerChange
    q = db.query(P).filter(P.kind == kind, P.status.in_(_OPEN))
    if not any(k.startswith("new:") for k in keys):
        q = q.filter(P.partner_id.in_(keys))
    return {_key_of(r.partner_id, r.partner_name): r for r in q.with_for_update().all()}


def _clean(kind: str, op: str, changes: dict) -> tuple[dict, str]:
    """(the fields that differ, the tax ID encrypted). Refuses what Intacct could never take."""
    out, secret = {}, ""
    for field, fx in (changes or {}).items():
        if field not in (FIELDS if kind in _KINDS else _LIST_FIELDS) or not isinstance(fx, dict):
            continue
        frm = "" if op == "create" else str(fx.get("from") if fx.get("from") is not None else "")[:_VALUE_MAX]
        to = str(fx.get("to") if fx.get("to") is not None else "").strip()[:_VALUE_MAX]
        if frm.strip() == to:
            continue
        if field == "taxId":
            if len(re.sub(r"[^0-9A-Za-z]", "", to)) < 9:
                raise HTTPException(status_code=400, detail="Type the whole tax ID, all nine digits.")
            secret, to = secret_box.encrypt(to), f"*****{_norm('taxId', to)}"
            frm = f"*****{_norm('taxId', frm)}" if frm.strip() else ""
        out[field] = {"from": frm, "to": to}
    name, status, email = (out.get(f, {}).get("to") for f in ("name", "status", "email"))
    if name == "" or (op == "create" and not name):
        raise HTTPException(status_code=400, detail="The name cannot be empty.")
    if status is not None and status.lower() not in (("active", "inactive", "active non-posting") if kind == "department" else ("active", "inactive")):
        raise HTTPException(status_code=400, detail="The status is Active or Inactive.")
    if email and not _EMAIL.match(email):
        raise HTTPException(status_code=400, detail=f"{email} is not an email address.")
    return out, secret


def plain_name(name: str) -> str:
    """A name as compared for duplicates: Inc, LLC, "The" and punctuation set aside."""
    s = re.sub(r"\b(inc|llc|corp|corporation|co|company|ltd|the|lp)\b", " ", (name or "").lower().replace(".", ""))
    return re.sub(r"[^a-z0-9]", "", s)


def file_change(db: Session, user: dict, kind: str, pid: str, name: str, changes: dict, secret: str, taken: dict, *, op: str = "edit", note: str = "",
                source: dict | None = None, batch: str = "", direct: bool = False) -> models.AccountingPartnerChange:
    """One change row, in the caller's transaction; `taken` = _open_changes.
    `direct` = made by someone who may push, on the screen: it needs nobody
    else. 409 while another change for the same record is open."""
    open_row = taken.get(_key_of(pid, name))
    if open_row:
        raise HTTPException(status_code=409, detail="A change for this record is already waiting for approval." if open_row.status == "pending"
                            else "A change for this record is on its way to Intacct." if open_row.status == "pushing" else "The last change for this record still has to be checked in Intacct.")
    row = models.AccountingPartnerChange(
        id=str(uuid.uuid4()), kind=kind, partner_id=pid, partner_name=(name or "").strip()[:200], changes=changes, status="pending",
        requested_by=user["email"], requested_at=_now(), note=(note or "").strip()[:_NOTE_MAX], op=op, source=source, batch_id=batch, secret=secret,
        decided_by="", decided_at="", push_by="", push_at="", push_step="", push_error="")
    db.add(row)
    if direct:
        _approve(row, user["email"])
    taken[_key_of(pid, name)] = row
    return row


def _approve(row: models.AccountingPartnerChange, email: str) -> None:
    row.decided_by, row.decided_at, row.push_error, row.push_step = email, _now(), "", ""
    row.status, row.push_by = ("pushing", email) if partner_push.on() else ("approved", "")


def ring_deciders(db: Session, user: dict, rows: list, ref: str) -> None:
    """ONE bell a decider for what was asked in one press."""
    if not rows:
        return
    first, label, who = rows[0], LABELS[rows[0].kind], _display_name(user["email"], db)
    if len(rows) == 1:
        title = f"{'New ' + label if first.op == 'create' else label + ' Change'} to Approve: {first.partner_name or first.partner_id}"
        what = f"add {first.partner_name}" if first.op == "create" else f"change {', '.join((first.changes or {}).keys())}"
    else:
        title, what = f"{len(rows)} {label} Changes to Approve", f"change {len(rows)} records"
    for em in _deciders(db):
        if em != user["email"].lower():
            _notify(db, type="acct_partner_change", recipient=em, title=title, ref_id=ref, requested_by=user["email"],
                    body=f"{who} asked to {what}. Approve or decline under Accounting > Vendors & Customers > Requests.")


async def _reachable(scope: dict, kind: str):
    """What this caller may ask about or decide: a set of (kind, id), None = everything."""
    _whole_list(kind, scope)
    return await _visible_partners(scope, (kind,) if kind in _KINDS else ())


@router.post("/changes", status_code=201)
async def create_change(body: ChangeRequestBody, scope: dict = Depends(entity_scope), db: Session = Depends(get_db)):
    """An edit, or a new vendor or customer: only the fields that differ, each
    with the value Intacct has and the value asked for. From someone who may
    push it goes to Intacct at once and the answer says what came of it; from
    anyone else it waits for approval. One open change per record at a time
    (_open_changes: a row lock under an advisory lock). A caller limited
    to certain entities may only ask about a partner within their reach."""
    user, kind, op = scope["user"], _kind(body.kind), "create" if body.op == "create" else "edit"
    pid = "" if op == "create" else (body.partnerId or "").strip()[:60]
    if op == "create" and kind not in _KINDS:
        raise HTTPException(status_code=400, detail="New items, classes and departments are made in Intacct.")
    if not pid and op == "edit":
        raise HTTPException(status_code=400, detail="Which vendor or customer?")
    changes, secret = _clean(kind, op, body.changes)
    if not changes:
        raise HTTPException(status_code=400, detail="Nothing changed.")
    visible = await _reachable(scope, kind)
    if visible is not None and pid and (kind, pid) not in visible:
        raise HTTPException(status_code=403, detail="Your accounting access does not include this vendor or customer's entity.")
    name = changes["name"]["to"] if op == "create" else body.partnerName
    if op == "create" and not body.duplicateOk:
        same = await already_there(kind, name)
        if same:
            raise HTTPException(status_code=409, detail=f"Already on the list: {', '.join(same[:3])}.")

    def _write() -> dict:
        direct = ama_review.may_push(db, user["email"])
        row = file_change(db, user, kind, pid, name, changes, secret, _open_changes(db, kind, [_key_of(pid, name)]), op=op, note=body.note, direct=direct)
        if not direct:
            ring_deciders(db, user, [row], row.id)
        db.commit()
        return _out(row, db)
    out = await asyncio.to_thread(_write)
    if out["status"] != "pushing":
        return out
    # On its own task: a browser that closes never leaves it sent and not written down.
    await asyncio.shield(asyncio.create_task(partner_push.process(out["id"])))
    return await asyncio.to_thread(_read_again, db, out["id"])


def _read_again(db: Session, change_id: str) -> dict:
    db.expire_all()
    row = db.query(models.AccountingPartnerChange).filter(models.AccountingPartnerChange.id == change_id).first()
    if not row:
        raise HTTPException(status_code=404, detail="That request is gone.")
    return _out(row, db)


async def already_there(kind: str, name: str) -> list[str]:
    """The records on the list whose name is this one, once Inc, LLC and punctuation are set aside."""
    want = plain_name(name)
    return [f"{r['id']} {r['name']}" for r in (_record(p) for p in await _get({"kind": kind}) if isinstance(p, dict)) if want and plain_name(r["name"]) == want]


@router.post("/changes/bulk", status_code=201)
async def create_changes(body: BulkBody, scope: dict = Depends(entity_scope), db: Session = Depends(get_db)):
    """Many records in one press (Clean Up). A record that cannot take one now is left out and named."""
    user, kind = scope["user"], _kind(body.kind)
    if not body.items or len(body.items) > assumptions.PARTNER_BULK_MAX:
        raise HTTPException(status_code=400, detail=f"Pick between 1 and {assumptions.PARTNER_BULK_MAX} records.")
    visible = await _reachable(scope, kind)
    source = {"via": "clean-up", "check": body.check[:80]} if body.check else None
    out = await asyncio.to_thread(file_many, db, user, kind, [i.model_dump() for i in body.items], visible, body.note, source, True)
    if partner_push.on():
        partner_push.kick()
    return out


def file_many(db: Session, user: dict, kind: str, items: list, visible, note: str, source: dict | None, own: bool) -> dict:
    """`own` = made on the screen, so it needs nobody else when they may push.
    False for what an assistant proposes: that ALWAYS waits for a person (Neil,
    12/29/2026: "claude can propose")."""
    direct, batch = own and ama_review.may_push(db, user["email"]), str(uuid.uuid4())
    rows, skipped = [], []
    taken = _open_changes(db, kind, [_key_of((i.get("partnerId") or "").strip()[:60], i.get("partnerName") or "") for i in items])
    for i in items:
        pid, name = (i.get("partnerId") or "").strip()[:60], i.get("partnerName") or ""
        op = i.get("op") or "edit"
        try:
            changes, secret = _clean(kind, op, i["changes"])
            if not changes or (op == "edit" and not pid):
                raise HTTPException(status_code=400, detail="Nothing changed.")
            if visible is not None and pid and (kind, pid) not in visible:
                raise HTTPException(status_code=403, detail="Not one of your entities.")
            rows.append(file_change(db, user, kind, pid, name, changes, secret, taken, op=op, note=note, source=i.get("source") or source, batch=batch, direct=direct))
        except HTTPException as e:
            skipped.append({"partnerId": pid, "partnerName": name, "why": str(e.detail)})
    out = {"batchId": batch, "filed": len(rows), "ids": [r.id for r in rows], "status": rows[0].status if rows else "", "skipped": skipped}
    if rows and not direct and not ama_review.may_push(db, user["email"]):
        ring_deciders(db, user, rows, batch)
    db.commit()
    return out


def tell_requester(db: Session, rows: list, status: str, by: dict | None = None, note: str = "") -> None:
    """ONE bell a requester for what was decided in one press, or reached Intacct."""
    for email in {(r.requested_by or "").lower() for r in rows}:
        mine = [r for r in rows if (r.requested_by or "").lower() == email]
        first, label = mine[0], LABELS[mine[0].kind]
        who = _display_name(by["email"], db) if by else ""
        if not email or email == ((by or {}).get("email") or first.push_by or "").lower():
            continue
        name = f"{len(mine)} Records" if len(mine) > 1 else first.partner_name or first.partner_id
        if status == "in_intacct":
            if first.batch_id:
                continue                        # a batch's news is its approval, never one bell a record
            title, body = f"{label} Change Is In Intacct: {name}", "Your change was approved and Intacct holds it now."
        elif status == "declined":
            title, body = f"{label} Change Declined: {name}", f"{who} declined it." + (f" Note: {note[:300]}" if note else "")
        elif status == "pushing":
            title, body = f"{label} Change Approved: {name}", f"{who} approved it. It is on its way to Intacct."
        else:
            title, body = f"{label} Change Approved: {name}", f"{who} approved it. It shows as the record's current values until it is keyed into Intacct."
        _notify(db, type="acct_partner_decision", recipient=email, title=title, body=body, ref_id=first.id, requested_by=(by or {}).get("email") or "")


def _decidable() -> tuple:
    """Pending - and, once the push is on, what was approved while it was off and still waits to be keyed."""
    return ("pending", "approved") if partner_push.on() else ("pending",)


def _decide_rows(db: Session, ids: list[str], decision: str, note: str, user: dict, visible=None) -> list[dict]:
    """Approve or decline what is still pending, in one transaction."""
    from bell_checks import accounting as bell_accounting
    P = models.AccountingPartnerChange
    rows = _within(db.query(P).filter(P.id.in_(ids), P.status.in_(_decidable())).order_by(P.id).with_for_update().all(), visible)
    pushed_by = {r.push_by for r in rows if r.push_error and r.push_by}
    for row in rows:
        if decision == "declined":
            row.status, row.decided_by, row.decided_at, row.secret, row.push_error = "declined", user["email"], _now(), "", ""
        else:
            _approve(row, user["email"])
        if note:
            row.note = ((row.note + "\n") if row.note else "") + f"Decision: {note[:_NOTE_MAX]}"
    db.flush()
    left = {b for (b,) in db.query(P.batch_id).filter(P.batch_id.in_({r.batch_id for r in rows if r.batch_id}), P.status == "pending").distinct()}
    for ref in {r.batch_id or r.id for r in rows} - left:
        bell_accounting.settle_partner_change(db, ref)           # every decider's ask; the requester's news below stays
    for em in pushed_by:
        partner_push._bell(db, em)
    if rows:
        tell_requester(db, rows, rows[0].status, user, note)
    out = [{"id": r.id, "status": r.status} for r in rows]
    db.commit()
    return out


def _decide_row(db: Session, change_id: str, status: str, note: str, user: dict, visible=None) -> dict:
    row = db.query(models.AccountingPartnerChange).filter(models.AccountingPartnerChange.id == change_id).first()
    if not row or not _within([row], visible):
        raise HTTPException(status_code=404, detail="That request is gone.")
    if row.status not in _decidable() or not _decide_rows(db, [change_id], status, note, user, visible):
        raise HTTPException(status_code=409, detail=f"Already {row.status.replace('_', ' ')}.")
    return _out(row, db)


async def _decide(scope: dict, db: Session, ids: list[str], decision: str, note: str) -> list[dict]:
    """The one door for a decision: who may push, inside their entities; then the push starts behind them."""
    user = scope["user"]
    await asyncio.to_thread(_must_decide, db, user["email"])
    visible = await _visible_partners(scope, _KINDS)

    def work():
        if len(ids) == 1:
            return [_decide_row(db, ids[0], decision, note, user, visible)]
        return _decide_rows(db, ids, decision, note, user, visible)
    out = await asyncio.to_thread(work)
    if any(r["status"] == "pushing" for r in out):
        partner_push.kick()
    return out


@router.post("/changes/decide")
async def decide_changes(body: DecideBody, scope: dict = Depends(entity_scope), db: Session = Depends(get_db)):
    if body.decision not in ("approve", "decline"):
        raise HTTPException(status_code=400, detail="decision must be approve or decline")
    ids = list(dict.fromkeys(body.ids))
    if not ids or len(ids) > assumptions.PARTNER_BULK_MAX:
        raise HTTPException(status_code=400, detail=f"Pick between 1 and {assumptions.PARTNER_BULK_MAX} requests.")
    rows = await _decide(scope, db, ids, "approved" if body.decision == "approve" else "declined", (body.note or "").strip())
    return {"decided": len(rows), "status": rows[0]["status"] if rows else ""}


@router.post("/changes/{change_id}/approve")
async def approve_change(change_id: str, body: DecisionBody, scope: dict = Depends(entity_scope), db: Session = Depends(get_db)):
    return (await _decide(scope, db, [change_id], "approved", (body.note or "").strip()))[0]


@router.post("/changes/{change_id}/decline")
async def decline_change(change_id: str, body: DecisionBody, scope: dict = Depends(entity_scope), db: Session = Depends(get_db)):
    return (await _decide(scope, db, [change_id], "declined", (body.note or "").strip()))[0]


@router.post("/changes/{change_id}/check")
async def check_change(change_id: str, scope: dict = Depends(entity_scope), db: Session = Depends(get_db)):
    """Check In Intacct: read the record again. Nothing is sent."""
    await asyncio.to_thread(_must_decide, db, scope["user"]["email"])
    visible = await _visible_partners(scope, _KINDS)
    row = await asyncio.to_thread(lambda: db.query(models.AccountingPartnerChange).filter(models.AccountingPartnerChange.id == change_id).first())
    if not row or not _within([row], visible):
        raise HTTPException(status_code=404, detail="That request is gone.")
    try:
        await partner_push.look_again(change_id)
    except intacct_client.IntacctError as e:
        raise HTTPException(status_code=424, detail=str(e))
    return await asyncio.to_thread(_read_again, db, change_id)


@router.get("/changes/export.csv")
async def export_changes(status: str = Query("approved"), kind: str = "", format: str = Query("review"),
                         scope: dict = Depends(entity_scope), db: Session = Depends(get_db)):
    """`format=review`: the changes as a CSV, one row per field, with who
    asked and who decided. Dates are MM/DD/YYYY. `format=intacct`: the
    approved vendor changes as Intacct's vendor import file
    (`_intacct_vendor_csv`). Held to the caller's entity reach, like the
    list."""
    if status not in _STATUSES:
        raise HTTPException(status_code=400, detail=f"status must be one of {', '.join(_STATUSES)}")
    if format not in ("review", "intacct"):
        raise HTTPException(status_code=400, detail="format must be review or intacct")
    k = _kind(kind) if kind else ""
    asked = (k,) if k in _KINDS else () if k else _KINDS
    await _settle(db, asked)
    visible = await _visible_partners(scope, asked)
    if format == "intacct":
        if k != "vendor" or status != "approved":
            raise HTTPException(status_code=400, detail="The Intacct import file is for approved vendor changes. Customer changes export as the change list until Intacct's customer template is set up.")
        return await _intacct_vendor_csv(db, visible)
    whole = await asyncio.to_thread(ama_review.may_push, db, scope["user"]["email"])
    return await asyncio.to_thread(_export_csv, db, status, k, visible, whole)


async def _intacct_vendor_csv(db: Session, visible: set[tuple[str, str]] | None) -> StreamingResponse:
    """Approved vendor changes still waiting for Intacct as Intacct's vendor
    import file (INTACCT_VENDOR_TEMPLATE / INTACCT_VENDOR_SOURCES): one row
    per vendor, every column carrying the vendor's whole value - Intacct's
    record with the waiting changes laid on - so the import changes what was
    approved and blanks nothing. Changed-in-Intacct fields keep Intacct's
    value. A vendor whose approved changes are only to the tax ID is not in
    the file (Nexus sees its last 4 only - keyed by hand). Refused (409)
    when a record cannot be read whole: a guessed or blank cell would
    overwrite Intacct. Nothing is sent to Intacct; the file is imported by
    hand (Accounts Payable > Vendors > Import), and each change closes as
    "In Intacct" once the next sync shows it there."""
    def waiting() -> list:
        q = (db.query(models.AccountingPartnerChange)
             .filter(models.AccountingPartnerChange.kind == "vendor", models.AccountingPartnerChange.status == "approved")
             .order_by(models.AccountingPartnerChange.decided_at.asc()))
        return _within(q.all(), visible)
    rows = await asyncio.to_thread(waiting)
    pids = list(dict.fromkeys(r.partner_id for r in rows if r.partner_id and _IMPORT_FIELDS & set((r.changes or {}).keys())))
    records, missing = [], []
    for pid in pids:
        try:
            rec = await _intacct_record("vendor", pid)
        except HTTPException as e:
            if e.status_code == 501:
                raise HTTPException(status_code=409, detail="The Intacct import file needs each vendor's full Intacct record, which the accounting app does not serve yet.")
            raise
        if rec is None:
            missing.append(pid)
        else:
            records.append(rec)
    if missing:
        raise HTTPException(status_code=409, detail=f"Could not read the Intacct record of {', '.join(missing)}. The import file needs each vendor's current values so nothing in Intacct is blanked - press Sync and try again.")
    records = await asyncio.to_thread(_overlay, records, db, "vendor")
    records = [r for r in records if r.get("awaitingIntacct")]
    no_contact = [r["id"] for r in records if not r.get("contactName")]
    if no_contact:
        raise HTTPException(status_code=409, detail=f"Intacct's contact name for {', '.join(no_contact)} has not reached Nexus yet, and Intacct's import needs it to update the phone, email and address. It arrives with the accounting app's next vendor sync.")
    columns = intacct_vendor_columns()
    buf = io.StringIO()
    w = csv.writer(buf, lineterminator="\r\n")
    w.writerow(columns)
    for r in sorted(records, key=lambda x: x["id"]):
        w.writerow([INTACCT_VENDOR_SOURCES[c](r) for c in columns])
    fname = f"intacct-vendor-import-{datetime.now(timezone.utc).strftime('%Y%m%d')}.csv"
    return StreamingResponse(iter([buf.getvalue()]), media_type="text/csv", headers={"Content-Disposition": f"attachment; filename={fname}"})


def _export_csv(db: Session, status: str, kind: str, visible: set[tuple[str, str]] | None, whole: bool = False) -> StreamingResponse:
    """`whole` = a new tax ID in full, for whoever keys it into Intacct by hand; everyone else gets its last 4."""
    q = db.query(models.AccountingPartnerChange).filter(models.AccountingPartnerChange.status == status)
    if kind:
        q = q.filter(models.AccountingPartnerChange.kind == kind)
    rows = _within(q.order_by(models.AccountingPartnerChange.decided_at.asc(), models.AccountingPartnerChange.requested_at.asc()).all(), visible)

    def _mdy(iso: str) -> str:
        s = (iso or "")[:10]
        return f"{s[5:7]}/{s[8:10]}/{s[0:4]}" if len(s) == 10 else ""

    buf = io.StringIO()
    w = csv.writer(buf, lineterminator="\r\n")
    w.writerow(["Kind", "Intacct ID", "Name", "Field", "Intacct Value", "New Value", "Requested By", "Requested On", "Decided By", "Decided On", "Status", "Note"])
    for r in rows:
        for field in FIELDS:
            fx = (r.changes or {}).get(field)
            if not isinstance(fx, dict):
                continue
            w.writerow([r.kind, r.partner_id, r.partner_name, field, fx.get("from", ""), secret_box.decrypt(r.secret) if whole and field == "taxId" and r.secret else fx.get("to", ""),
                        _display_name(r.requested_by, db), _mdy(r.requested_at), _display_name(r.decided_by, db) if r.decided_by else "",
                        _mdy(r.decided_at), r.status, (r.note or "").replace("\n", " ")])
    fname = f"partner-changes-{status}{('-' + kind) if kind else ''}-{datetime.now(timezone.utc).strftime('%Y%m%d')}.csv"
    return StreamingResponse(iter([buf.getvalue()]), media_type="text/csv", headers={"Content-Disposition": f"attachment; filename={fname}"})


# ── One vendor or customer, drilled into (Charmi, 10/16) ───────────────────

_ACTIVITY_LINES = 25


def _history(db: Session, kind: str, pid: str) -> list[dict]:
    rows = (db.query(models.AccountingPartnerChange)
            .filter(models.AccountingPartnerChange.kind == kind, models.AccountingPartnerChange.partner_id == pid)
            .order_by(models.AccountingPartnerChange.requested_at.desc()).limit(200).all())
    return [_out(r, db) for r in rows]


def _activity_line(r: dict) -> dict:
    return {"lineId": str(r.get("line_id") or ""), "entryId": r.get("entry_id") or "", "entryNo": r.get("entry_no") or "",
            "date": str(r.get("entry_date") or "")[:10], "entity": r.get("location") or "", "entityName": r.get("location_name") or "",
            "account": str(r.get("gl_code") or ""), "accountName": r.get("account_name") or "",
            "memo": r.get("memo") or r.get("description") or "", "debit": r.get("debit") or 0, "credit": r.get("credit") or 0}


async def _activity(kind: str, pid: str, scope: dict) -> dict:
    """The record's ledger lines, every date, held to the caller's entities:
    how many, the totals, the entities and accounts they post to, and the
    latest few lines. Read through the accounting app's search, never the
    accounting database."""
    location, locations = await acct._limit(scope, None, None)
    d = await acct._acct_get("/api/internal/search", {
        "q": None, "location": location, "locations": locations, "from": None, "to": company_time.today().isoformat(),
        "party_kind": kind, "party": pid, "offset": 0, "limit": _ACTIVITY_LINES})
    facets = d.get("facets") or {}

    def pick(key: str) -> list[dict]:
        return [{"code": f.get("code") or "", "name": f.get("name") or "", "lines": f.get("lines") or 0, "net": f.get("net") or 0}
                for f in (facets.get(key) or []) if isinstance(f, dict)]
    return {"total": int(d.get("total") or 0), "debit": d.get("debit") or 0, "credit": d.get("credit") or 0,
            "entities": pick("entities"), "accounts": pick("accounts"),
            "lines": [_activity_line(r) for r in (d.get("rows") or []) if isinstance(r, dict)]}


@router.get("/record/{kind}/{partner_id}")
async def partner_record(kind: str, partner_id: str, scope: dict = Depends(entity_scope), db: Session = Depends(get_db)):
    """One vendor or customer (Charmi, 10/16: "drill down into a vendor - still
    can't"): its fields as the list has them (approved changes overlaid), its
    entity and status, every change request filed on it, and its ledger
    activity. Read-only. Held to the same entity limit as the list: a record
    of another entity is a 404, and the ledger-only list stays closed to a
    person limited to certain entities."""
    k = _kind(kind)
    pid = (partner_id or "").strip()[:60]
    if not pid:
        raise HTTPException(status_code=400, detail="Which vendor or customer?")
    _whole_list(k, scope)
    source = "intacct"
    try:
        raw = await _get({"kind": k, "q": pid})
        found = next((p for p in raw if isinstance(p, dict) and str(p.get("id") or p.get("code") or "") == pid), None)
        rec = _record(found) if found else None
        if rec and scope["allowed"] is not None:
            reach = await _with_children(scope["allowed"]) if scope["allowed"] else set()
            if rec["entity"] and rec["entity"] not in reach:
                rec = None
    except HTTPException as e:
        if e.status_code != 501:
            raise
        source = "ledger"
        if scope["allowed"] is not None:
            raise HTTPException(status_code=403, detail="Your accounting access is limited to certain entities. The vendor and customer list covers every entity, so it is not available to you yet.")
        values = await _ledger_dimension(k)
        v = next((x for x in values if isinstance(x, dict) and str(x.get("code") or x.get("id") or "").strip() == pid), None)
        rec = _record({"id": pid, "kind": k, "name": str(v.get("name") or ""), "status": v.get("status") or ""}) if v else None
        if rec:
            rec["lines"] = v.get("lines") if isinstance(v.get("lines"), int) else v.get("count")
    if not rec:
        raise HTTPException(status_code=404, detail=f"No {k} {pid} on the records you can read.")
    rec["kind"] = rec["kind"] or k

    def work():
        return _overlay([rec], db, k, source == "intacct")[0], _history(db, k, pid)
    rec, history = await asyncio.to_thread(work)
    activity, activity_error = None, ""
    try:
        if k in _KINDS:
            activity = await _activity(k, pid, scope)
    except HTTPException as e:
        activity_error = str(e.detail)
    return {"kind": k, "source": source, "record": rec, "history": history, "activity": activity, "activityError": activity_error}
