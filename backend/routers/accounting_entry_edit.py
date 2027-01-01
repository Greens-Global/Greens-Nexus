"""Accounting > a journal entry > Edit Entry (Neil, 12/23/2026).

"Make editing an entry feel like the Intacct standard journal entry ... change,
add lines, change amounts, everything, as long as it all remains in balance
and works with Intacct as intended. Absolute accuracy 100%."

The rules are entry_edit.py's (pure). This file reads, keeps and sends:

  - GET  /accounting/entry-editor/status          reconciled? closed? for an entry being read
  - POST /accounting/entry-editor/new             a new entry, or one of the caller's not posted yet
  - GET  /accounting/entry-editor/drafts          those
  - GET  /accounting/entry-editor/home            the Journal Entries page: drafts, templates, posted from here
  - POST /accounting/entry-editor/balances        what each account holds on the posting date
  - GET  /accounting/entry-editor/due-accounts    the due-to / due-from accounts Intacct uses for a company
  - POST /accounting/entry-editor/{id}/template   keep the draft as a template (PUT, DELETE /templates/{id})
  - POST /accounting/entry-editor/open            read the entry from Intacct, take it, answer its draft
  - PUT  /accounting/entry-editor/{id}            save as it is typed (rev guarded)
  - POST /accounting/entry-editor/{id}/ping       still open (keeps the entry theirs)
  - POST /accounting/entry-editor/{id}/close      let it go; the draft stays
  - POST /accounting/entry-editor/{id}/cancel     throw the draft away
  - POST /accounting/entry-editor/{id}/review     read again, every check, what moves
  - POST /accounting/entry-editor/{id}/post       send exactly what the review showed, read it back
  - POST /accounting/entry-editor/{id}/check      read Intacct after an answer that never came
  - POST /accounting/entry-editor/{id}/put-back   a draft that undoes a change and all after it
  - GET  /accounting/entry-editor/{id}/history
  - GET  /accounting/entry-editor/habits          where a vendor's lines went before

How a post cannot go wrong quietly:
  1. only the person holding the entry posts it, once: the row is claimed
     under a lock (editing -> posting) before anything is sent;
  2. the entry is read again and must be exactly the one that was opened, and
     the update exactly the one reviewed, or nothing is sent;
  3. an answer that never came is never taken for a refusal: the entry is
     read back, and it stays in `check` until Intacct has said what it holds;
  4. every line, amount, field and line number is compared after it lands;
  5. a new entry has no number until it exists, so what its journal held that
     day is noted first: a lost answer is settled by finding it, never by
     sending it again, and the same entry never goes in twice.

Who: the people who may push (ama_review.pushers), inside their entity access,
on every entity the entry touches. Amounts, lines, dates and emptied fields
are posted while assumptions.ENTRY_EDIT_BOOKS is on (Neil, 12/24/2026: it is).
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import time
import uuid
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from typing import Optional

import httpx
from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

import accounting_assumptions as assumptions
import acct_store
import ama_push_help
import ama_review
import company_time
import entry_edit
import entry_templates
import intacct_client
import models
from bell_checks import accounting as bell_accounting
from database import SessionLocal
from routers import accounting
from routers.accounting import _limit
from routers.accounting_ask import _accounts, _load_settings, _names, _reach, caller
from routers.accounting_ask_review import _closed_through, _get_or_new, _location_parents, _pacific_day, _resolve_threads

router = APIRouter(prefix="/accounting/entry-editor", tags=["accounting"])
log = logging.getLogger("nexus.accounting")

_UUID = re.compile(r"^[0-9a-fA-F-]{36}$")
_IA = re.compile(r"^IA-(\d{1,20})$")
_NUM = re.compile(r"^\d{1,20}$")
_STORAGE = f"{os.getenv('SUPABASE_URL', '')}/storage/v1/object/public/task-files/accounting/entries/"
EDITING, POSTING, CHECK, POSTED, CANCELLED = "editing", "posting", "check", "posted", "cancelled"
HABIT_DAYS = 900
HABIT_VENDORS = 25          # vendors looked up for one entry at most
_running: set = set()       # posts under way: kept so a closed browser never stops one half way


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _minutes_since(at: str) -> float:
    try:
        return (datetime.now(timezone.utc) - datetime.fromisoformat(at)).total_seconds() / 60
    except (TypeError, ValueError):
        return 1e9


def _no(status: int, text: str):
    raise HTTPException(status_code=status, detail=text)


# ── Reading ──────────────────────────────────────────────────────────────────
async def _in_thread(fn, *a):
    try:
        return await asyncio.to_thread(fn, *a)
    except intacct_client.IntacctError as e:
        raise HTTPException(status_code=424, detail=str(e)) from e


def _as_charge(txn: dict) -> dict:
    """One card transaction in the shape entry_edit reads (`charge`)."""
    return {"charge": txn, "recordNo": txn["recordNo"], "date": txn.get("date") or "", "title": txn.get("description") or "", "source": "intacct"}


async def _read(key: str, base: Optional[dict] = None) -> dict:
    """The entry or charge read again by its own Intacct number (one not
    written yet is what it was: nothing)."""
    if key.startswith("new:"):
        return base or {}
    kind, rec = key.split(":", 1)
    if kind == "card":
        return _as_charge(await _in_thread(intacct_client.reread_card_transaction, rec))
    if kind == "ledger":
        return ama_review.ledger_entry(await accounting._acct_get("/api/internal/entry", {"id": rec}))
    return await _in_thread(intacct_client.reread_gl_batch, rec)


def _in_reach(batch: dict, reach: Optional[set]) -> bool:
    if reach is None:
        return True
    return all(ln["location"] in reach for ln in entry_edit.base_draft(batch)["lines"])


def _must_reach(batch: dict, reach: Optional[set]) -> None:
    if not _in_reach(batch, reach):
        _no(403, "This entry includes an entity outside your accounting access.")


def _draft_in_reach(draft: dict, reach: Optional[set]) -> None:
    """No line goes to an entity the person cannot open, however it got there."""
    if reach is not None and any(ln["location"] and ln["location"] not in reach for ln in draft["lines"]):
        _no(403, "A line would go to an entity outside your accounting access.")


def _touches(base: dict, draft: dict) -> str:
    return ",".join(sorted({ln["location"] for ln in (*entry_edit.base_draft(base)["lines"], *draft["lines"]) if ln["location"]}))


async def _kinds(who: dict) -> dict:
    """{account: 'bank' | 'card' | 'sheet'}: which accounts a bank matches to,
    and which are on the balance sheet. {} when the chart does not answer -
    a bank entry then holds every line (entry_edit.bank_lines)."""
    try:
        rows = (await accounting.list_accounts(who)).get("accounts") or []
    except HTTPException:
        return {}
    out = {}
    for r in rows:
        kind, code = str(r.get("bank_kind") or ""), str(r.get("account_no") or "")
        cat = str(r.get("category") or "").lower()
        if kind:
            out[code] = "card" if kind == "card" else "bank"
        elif cat.startswith("cash and cash") or str(r.get("account_type") or "") in ("cash_bank", "petty_cash"):
            out[code] = "bank"
        elif str(r.get("section") or "").lower() in ("asset", "liability"):
            out[code] = "sheet"
    return out


async def _facts(who: dict) -> dict:
    """What every check needs besides the entry."""
    kinds, parents, closed, opens = await asyncio.gather(_kinds(who), _location_parents(), asyncio.to_thread(_closed), _opens())
    return {"kinds": kinds, "parents": parents, "closed_through": closed, "opens": opens}


_OPENS: dict = {"at": 0.0, "for": 0, "value": {}}


async def _opens() -> dict:
    """Intacct's "Open books from" of every entity, kept ten minutes. {} when
    Intacct does not answer: the screen then says it is not known."""
    if not intacct_client.configured():
        return {}
    if _OPENS["at"] and time.monotonic() - _OPENS["at"] < _OPENS["for"]:
        return _OPENS["value"]
    try:
        value, keep = await asyncio.to_thread(intacct_client.read_open_books), 600
    except intacct_client.IntacctError as e:
        log.warning("open books not read: %s", e)
        value, keep = {}, 60
    _OPENS.update({"at": time.monotonic(), "for": keep, "value": value})
    return value


_ALLOCATIONS: dict = {"at": 0.0, "value": None}


@router.get("/allocations")
async def allocations(who: dict = Depends(caller)):
    """Intacct's transaction allocations, for the Allocation column (Neil,
    12/31/2026). Picking one splits the line in Nexus, so every line is on
    screen before it is posted; Intacct is never asked to split. One that puts
    a share outside the caller's entities is not shown to them."""
    await asyncio.to_thread(_must_push, who["email"])
    if not intacct_client.configured():
        return {"allocations": [], "error": "Intacct is not connected here, so its allocations cannot be read."}
    if _ALLOCATIONS["value"] is None or time.monotonic() - _ALLOCATIONS["at"] > 600:
        try:
            _ALLOCATIONS.update({"value": await asyncio.to_thread(intacct_client.read_allocations), "at": time.monotonic()})
        except intacct_client.IntacctError as e:
            log.warning("allocations not read: %s", e)
            if _ALLOCATIONS["value"] is None:
                return {"allocations": [], "error": "Intacct did not give its allocations. Use Split on the line, or try again in a minute."}
    reach = await _reach(who)
    seen = [a for a in _ALLOCATIONS["value"] if reach is None or all(not p["location"] or p["location"] in reach for p in a["parts"])]
    return {"allocations": seen, "error": ""}


def _closed() -> str:
    db = SessionLocal()
    try:
        return _closed_through(db)
    finally:
        db.close()


def _must_push(me: str) -> None:
    db = SessionLocal()
    try:
        if not ama_review.may_push(db, me):
            _no(403, "Only a bookkeeper (Post To Intacct in Roles & Access) can edit an entry.")
    finally:
        db.close()


# ── The draft ────────────────────────────────────────────────────────────────
def _row(db: Session, draft_id: str, reach: Optional[set], lock: bool = False) -> models.AccountingEntryDraft:
    q = db.query(models.AccountingEntryDraft).filter(models.AccountingEntryDraft.id == draft_id)
    d = (q.with_for_update() if lock else q).first()
    if d is None or (reach is not None and any(e not in reach for e in (d.entities or "").split(",") if e)):
        _no(404, "This change is not there any more. Open the entry again.")
    return d


def _held_by_other(d: models.AccountingEntryDraft, me: str) -> bool:
    return bool(d.lock_by) and d.lock_by != me and _minutes_since(d.lock_at) < assumptions.ENTRY_LOCK_MINUTES


def _mine(d: models.AccountingEntryDraft, me: str) -> None:
    """The person holds the entry (or it is free), and it is still open."""
    if d.state in (POSTED, CANCELLED):
        _no(409, "This change is closed. Open the entry again.")
    if d.lock_by != me:
        _no(409, "Someone else opened this entry after you. Open it again to see where it stands.")


def _editing(d: models.AccountingEntryDraft, me: str, rev: Optional[int] = None) -> None:
    _mine(d, me)
    if d.state == POSTING:
        _no(409, "This change is being posted right now.")
    if d.state == CHECK:
        _no(409, "Intacct has not confirmed the last post. Press Check In Intacct first.")
    if rev is not None and rev != d.rev:
        _no(409, "This entry was changed in another window. Open it again.")


def _settle_stale_post(d: models.AccountingEntryDraft) -> None:
    """A post the server never finished (a restart) is one to check."""
    if d.state == POSTING and _minutes_since((d.plan or {}).get("at") or "") >= assumptions.AMA_PUSH_STALE_MINUTES:
        d.state, d.problem = CHECK, "Nexus stopped before Intacct answered. Check whether it went through."


def _own_lines(batch: dict) -> list:
    """The due-to / due-from lines Intacct added, to be read beside the entry's own."""
    return [{"record": str(ln["recordNo"]), "account": ln.get("accountNo") or "", "title": ln.get("accountTitle") or "", "location": ln.get("location") or "",
             "side": ln["trType"], "cents": entry_edit.cents(ln["amount"]) or 0, "memo": ln.get("memo") or ""} for ln in batch.get("interEntity") or []]


def _shown(d: models.AccountingEntryDraft, me: str, names: dict, facts: dict, extra: Optional[dict] = None) -> dict:
    batch, kinds = d.base, facts["kinds"]
    held = entry_edit.locks(batch, kinds)
    who = (d.lock_by or "").lower()
    charge = batch.get("charge") or {}
    return {
        "id": d.id, "rev": d.rev, "hold": d.lock_id if who == me else "", "state": d.state, "kind": d.kind, "ref": d.ref, "entryId": d.entry_id, "entryNo": d.entry_no,
        "mine": who == me, "lockedBy": names.get(who) or who, "lockedAt": d.lock_at, "savedAt": d.updated_at, "startedBy": names.get(d.created_by) or d.created_by,
        "base": entry_edit.base_draft(batch), "draft": d.draft, "reason": d.reason or "", "files": d.files or [], "restores": d.restores or "",
        "problem": d.problem or "", "journal": batch.get("journal") or "", "intacctState": batch.get("state") or charge.get("state") or "",
        "source": batch.get("source") or "", "fromBank": str(batch.get("transactionSource") or "").upper() == "BANK",
        "transactionNo": str(batch.get("batchNo") or "") if batch.get("source") == "intacct" else "", "interEntity": _own_lines(batch),
        "ownSource": ama_review.own_source(batch, facts["parents"]) if batch.get("interEntity") else "",
        "card": {"account": charge.get("card") or "", "total": sum(entry_edit.signed(x) for x in entry_edit.base_draft(batch)["lines"])} if d.kind == "card" else None,
        "refusals": entry_edit.refusals(batch, facts["closed_through"], facts["parents"], facts["opens"]), "locks": held, "status": entry_edit.status(batch, facts),
        "opens": facts["opens"], "dateHeld": entry_edit.fixed_date(batch, held),
        "amountsHeld": entry_edit.amounts_held(batch), "closedThrough": facts["closed_through"],
        "entities": {loc: ama_review.entity_of(loc, facts["parents"]) for loc in {ln["location"] for ln in entry_edit.base_draft(batch)["lines"]}},
        "parents": facts["parents"], "live": bool(assumptions.AMA_PUSH_TO_INTACCT), "booksOn": bool(assumptions.ENTRY_EDIT_BOOKS),
        **(extra or {}),
    }


def _name_map(ledger: dict) -> dict:
    """The names the ledger knows for this entry's codes, so the screen has
    them before its pick lists arrive."""
    out: dict = {}
    pairs = (("account", "gl_code", "account_name"), ("location", "location", "location_name"), ("department", "department", "department_name"),
             ("vendor", "vendor_id", "vendor_name"), ("customer", "customer_id", "customer_name"), ("employee", "employee_id", "employee_name"),
             ("project", "class_id", "class_name"), ("item", "item_id", "item_name"))
    for ln in ledger.get("lines") or []:
        for kind, code, name in pairs:
            if ln.get(code) and ln.get(name):
                out.setdefault(kind, {})[str(ln[code])] = str(ln[name])
    return out


class OpenBody(BaseModel):
    entryId: str
    entryNo: Optional[str] = ""               # finds it when the ledger has stored it again under a new id
    chargeLine: Optional[str] = ""            # one charge of a combined card line, by its own Intacct number
    charge: Optional[str] = ""                # the card transaction picked from `choose`
    fresh: Optional[bool] = False             # Start Over: read the entry again and drop what was typed


async def _find(body: OpenBody, who: dict) -> tuple[str, dict, dict, list]:
    """(key, the entry read live, the ledger's copy, charges to pick from)."""
    if not _UUID.match(body.entryId or ""):
        _no(400, "Pick the entry to edit.")
    try:
        ledger = await accounting.ledger_entry(body.entryId, who)     # 403 outside their entities
    except accounting.UpstreamError as e:
        # The sync stores an entry changed in Intacct again, under a new id. Its
        # own number finds it; open_entry still checks every entity it touches.
        if e.upstream_status != 404 or not _IA.match(body.entryNo or "") or not intacct_client.configured():
            raise
        ledger = {"entry": {"entry_no": body.entryNo}, "lines": []}
    entry_no = str((ledger.get("entry") or {}).get("entry_no") or "")
    if not intacct_client.configured():
        return f"ledger:{body.entryId}", ama_review.ledger_entry(ledger), ledger, []
    if body.chargeLine or body.charge:
        if not assumptions.AMA_EDIT_CARD:
            _no(409, "Changing a card charge from Nexus is switched off. Make this change in Intacct.")
        if not _NUM.match(str(body.chargeLine or body.charge)):
            _no(400, "Pick the charge to edit.")
        txn = await _in_thread(intacct_client.read_card_charge if body.chargeLine else intacct_client.reread_card_transaction, str(body.chargeLine or body.charge))
        return f"card:{txn['recordNo']}", _as_charge(txn), ledger, []
    records = {str(ln.get("intacct_record_no") or "") for ln in ledger.get("lines") or []} - {""}
    batch = None
    m = _IA.match(entry_no)
    if m:
        try:
            batch = await asyncio.to_thread(intacct_client.reread_gl_batch, m.group(1))
        except intacct_client.IntacctUnsure as e:
            raise HTTPException(status_code=424, detail=str(e)) from e
        except intacct_client.IntacctError:
            batch = None
        if batch is not None and records and not records & {str(ln["recordNo"]) for ln in batch["lines"]}:
            batch = None          # the number is another entry's
    if batch is None:
        if not records:
            _no(409, "The Nexus ledger has no Intacct number for this entry, so it cannot be found in Intacct safely. Make this change in Intacct.")
        batch = await _in_thread(intacct_client.read_gl_batch_of_line, sorted(records)[0])
    if intacct_client.is_card_summary(batch):
        if not assumptions.AMA_EDIT_CARD:
            _no(409, "Changing a card charge from Nexus is switched off. Make this change in Intacct.")
        txns = await _in_thread(intacct_client.read_card_transactions, batch["prBatchKey"])
        if len(txns) > 1:
            return "", batch, ledger, txns
        return f"card:{txns[0]['recordNo']}", _as_charge(txns[0]), ledger, []
    return f"gl:{batch['recordNo']}", batch, ledger, []


@router.get("/status")
async def entry_status(entryId: str = Query(max_length=64), entryNo: str = Query("", max_length=40), chargeLine: str = Query("", max_length=20), who: dict = Depends(caller)):
    """Reconciled? Closed? Asked of Intacct for an entry being READ, by anyone
    who may open it. Never an error on the screen: `known` false says Intacct
    did not answer, and the period is then judged by the ledger's own copy."""
    reach = await _reach(who)
    body = OpenBody(entryId=entryId, entryNo=entryNo, chargeLine=chargeLine)
    found, facts = await asyncio.gather(_find(body, who), _facts(who), return_exceptions=True)
    if isinstance(facts, BaseException):
        raise facts
    if isinstance(found, BaseException):
        if not isinstance(found, HTTPException) or found.status_code not in (409, 424):
            raise found
        ledger = await accounting.ledger_entry(entryId, who)
        batch = ama_review.ledger_entry(ledger)
    else:
        batch = found[1]
    _must_reach(batch, reach)
    why = entry_edit.refusals(batch, facts["closed_through"], facts["parents"], facts["opens"])
    return {**entry_edit.status(batch, facts), "canChange": not why, "why": " ".join(why), "transactionNo": str(batch.get("batchNo") or "") if batch.get("source") == "intacct" else ""}


@router.post("/open")
async def open_entry(body: OpenBody, who: dict = Depends(caller)):
    """The entry as Intacct holds it now and the draft on it, taken by the
    caller unless someone else has it open (then `mine` is false and it is
    only to read). A combined card entry answers `choose`: its charges."""
    me = who["email"]
    await asyncio.to_thread(_must_push, me)
    reach = await _reach(who)
    (key, batch, ledger, charges), facts = await asyncio.gather(_find(body, who), _facts(who))
    entry_no = str((ledger.get("entry") or {}).get("entry_no") or "")
    if charges:
        rows = [t for t in charges if _in_reach(_as_charge(t), reach)]
        return {"choose": [{"charge": t["recordNo"], "date": t["date"], "description": t["description"], "state": t["state"],
                            "cents": sum(entry_edit.signed(x) for x in entry_edit.base_draft(_as_charge(t))["lines"]),
                            "accounts": sorted({ln["accountNo"] for ln in t["lines"]})} for t in rows], "names": _name_map(ledger)}
    _must_reach(batch, reach)
    settings = await asyncio.to_thread(_load_settings)
    ama, _ = await _accounts(who, settings["accounts"])
    stamp, hold = entry_edit.fingerprint(batch), uuid.uuid4().hex

    def work():
        db = SessionLocal()
        try:
            for attempt in (1, 2):
                now = _now()
                d = db.query(models.AccountingEntryDraft).filter(models.AccountingEntryDraft.open_key == key).with_for_update().first()
                moved = False
                if d is not None:
                    _settle_stale_post(d)
                    if not _held_by_other(d, me):
                        d.lock_by, d.lock_at, d.lock_id = me, now, hold
                        if d.state == EDITING and d.base_print != stamp:
                            # Intacct holds something else than this draft started from.
                            untouched = not entry_edit.changes(d.base, d.draft)["any"]
                            if body.fresh or untouched:
                                _start(d, batch, stamp)
                            else:
                                moved = True
                        elif d.state == EDITING and body.fresh:
                            _start(d, batch, stamp)
                else:
                    d = models.AccountingEntryDraft(id=str(uuid.uuid4()), open_key=key, entry_key=key, kind="card" if key.startswith("card:") else "gl",
                                                    entry_id=body.entryId, entry_no=entry_no, ref="E-" + uuid.uuid4().hex[:8], state=EDITING,
                                                    lock_by=me, lock_at=now, lock_id=hold, rev=0, created_by=me, created_at=now, updated_at="")
                    _start(d, batch, stamp)
                    db.add(d)
                try:
                    db.commit()
                except IntegrityError:            # two people opened it in the same moment
                    db.rollback()
                    if attempt == 2:
                        _no(409, "Someone opened this entry at the same moment. Open it again.")
                    continue
                names = _names(db, [d.lock_by, d.created_by])
                R = models.AccountingAmaLineReview
                waiting = db.query(R).filter(R.entry_no == entry_no, R.reclass_status == ama_review.AWAITING).count() if entry_no else 0
                return _shown(d, me, names, facts, {"changedInIntacct": moved, "waiting": waiting, "amaAccounts": [a["code"] for a in ama], "names": _name_map(ledger),
                                                      "ledger": {ama_review.ledger_line_id(ln): str(ln.get("intacct_record_no") or "") for ln in ledger.get("lines") or []}})
        finally:
            db.close()
    return await asyncio.to_thread(work)


def _start(d: models.AccountingEntryDraft, batch: dict, stamp: str) -> None:
    d.base, d.base_print, d.draft = batch, stamp, entry_edit.base_draft(batch)
    d.reason, d.files, d.restores, d.review_key, d.plan, d.problem = "", [], "", "", {}, ""
    d.entities = ",".join(sorted({ln["location"] for ln in d.draft["lines"] if ln["location"]}))
    d.rev = (d.rev or 0) + 1


class SaveBody(BaseModel):
    rev: int
    draft: dict
    reason: Optional[str] = ""
    files: Optional[list] = None


def _files(rows: Optional[list], kept: list) -> list:
    """Support files: only our own private bucket's, in this module's folder."""
    out = []
    for f in (kept if rows is None else rows)[:20]:
        url = str((f or {}).get("url") or "") if isinstance(f, dict) else ""
        if not url.startswith(_STORAGE) or ".." in url:
            _no(400, "A support file was not stored. Add it again.")
        out.append({"name": entry_edit._s(f.get("name"), 200) or "File", "url": url, "size": entry_edit._s(f.get("size"), 20)})
    return out


@router.put("/{draft_id}")
async def save(draft_id: str, body: SaveBody, who: dict = Depends(caller)):
    reach, me = await _reach(who), who["email"]

    def work():
        db = SessionLocal()
        try:
            d = _row(db, draft_id, reach, lock=True)
            _editing(d, me, body.rev)
            try:
                draft = entry_edit.clean(d.base, body.draft)
            except entry_edit.DraftError as e:
                _no(400, str(e))
            _draft_in_reach(draft, reach)
            d.draft, d.reason, d.files = draft, entry_edit._s(body.reason, 1000), _files(body.files, d.files or [])
            d.entities = _touches(d.base, draft)
            d.rev, d.updated_at, d.lock_at, d.review_key, d.problem = d.rev + 1, _now(), _now(), "", ""
            db.commit()
            return {"rev": d.rev, "savedAt": d.updated_at}
        finally:
            db.close()
    return await asyncio.to_thread(work)


class HoldBody(BaseModel):
    hold: Optional[str] = ""


@router.post("/{draft_id}/ping")
async def ping(draft_id: str, body: HoldBody, who: dict = Depends(caller)):
    reach, me = await _reach(who), who["email"]

    def work():
        db = SessionLocal()
        try:
            d = _row(db, draft_id, reach, lock=True)
            _mine(d, me)
            if body.hold != d.lock_id:
                _no(409, "You opened this entry in another window. Carry on there.")
            d.lock_at = _now()
            db.commit()
            return {"ok": True, "state": d.state}
        finally:
            db.close()
    return await asyncio.to_thread(work)


@router.post("/{draft_id}/close")
async def close(draft_id: str, body: HoldBody, who: dict = Depends(caller)):
    """Leave the entry to others. What was typed stays; an entry nobody
    changed leaves nothing behind. Only the window that holds it lets it go:
    one closed a moment before it was opened again changes nothing."""
    reach, me = await _reach(who), who["email"]

    def work():
        db = SessionLocal()
        try:
            d = _row(db, draft_id, reach, lock=True)
            if d.lock_by == me and body.hold == d.lock_id and d.state in (EDITING, CHECK):
                d.lock_by, d.lock_at, d.lock_id = "", "", ""
                if d.state == EDITING and not entry_edit.changes(d.base, d.draft)["any"] and not d.files and not d.reason:
                    d.state, d.open_key = CANCELLED, None
                db.commit()
            return {"ok": True}
        finally:
            db.close()
    return await asyncio.to_thread(work)


@router.post("/{draft_id}/cancel")
async def cancel(draft_id: str, who: dict = Depends(caller)):
    """Throw the draft away. One Intacct has not confirmed can only be let go
    after it has been checked (`check` clears it or says what differs)."""
    reach, me = await _reach(who), who["email"]

    def work():
        db = SessionLocal()
        try:
            d = _row(db, draft_id, reach, lock=True)
            _mine(d, me)
            if d.state == POSTING or (d.state == CHECK and not (d.plan or {}).get("checked")):
                _no(409, "Check this entry in Intacct first: the last post was not confirmed.")
            d.state, d.open_key, d.updated_at = CANCELLED, None, _now()
            bell_accounting.settle_entry_post(db, d.id)
            db.commit()
            return {"ok": True}
        finally:
            db.close()
    return await asyncio.to_thread(work)


# ── Where a vendor's lines went before ───────────────────────────────────────
async def _vendor_lines(who: dict, vendor: str, to: str) -> tuple[list, bool]:
    """(the vendor's ledger lines up to a day, are they all of them)."""
    location, locations = await _limit(who, None, None)
    frm = (datetime.fromisoformat(to) - timedelta(days=HABIT_DAYS)).date().isoformat()
    d = await accounting._acct_get("/api/internal/search", {"vendor": vendor, "from": frm, "to": to, "location": location, "locations": locations,
                                                           "book": "accrual", "offset": 0, "limit": 1000})
    rows = d.get("rows") or []
    return [r for r in rows if not r.get("statistical")], int(d.get("total") or 0) <= len(rows)


async def _ama_codes(who: dict) -> set:
    settings = await asyncio.to_thread(_load_settings)
    ama, _ = await _accounts(who, settings["accounts"])
    return {a["code"] for a in ama}


@router.get("/habits")
async def habits(vendor: str, location: str = "", side: int = 1, date: str = "", entryNo: str = "", who: dict = Depends(caller)):
    """Evidence, not a guess: the accounts this vendor's lines went to before
    this entry's day, with how many times."""
    if not re.fullmatch(r"[A-Za-z0-9 _.-]{1,40}", vendor or "") or side not in (1, -1):
        _no(400, "Pick the vendor.")
    to = date if entry_edit._DAY.match(date or "") else company_time.today().isoformat()
    (rows, every), skip = await asyncio.gather(_vendor_lines(who, vendor, to), _ama_codes(who))
    return entry_edit.habits(rows, vendor=vendor, location=location, side=side, skip_accounts=skip, entry_no=entryNo, every=every)


async def _unusual(who: dict, d_entry_no: str, draft: dict) -> dict:
    """{line id: why it looks odd} for the entry's lines with a vendor. A
    ledger that does not answer says nothing - this is advice, never a guess."""
    lines = [ln for ln in entry_edit.live(draft) if ln["vendor"] and ln["location"] and ln["account"]]
    vendors = list(dict.fromkeys(ln["vendor"] for ln in lines))[:HABIT_VENDORS]
    if not vendors:
        return {}
    to = draft["header"]["date"] if entry_edit._DAY.match(draft["header"]["date"] or "") else company_time.today().isoformat()
    got = await asyncio.gather(_ama_codes(who), *(_vendor_lines(who, v, to) for v in vendors), return_exceptions=True)
    if isinstance(got[0], Exception):
        return {}
    rows = {v: r for v, r in zip(vendors, got[1:]) if not isinstance(r, Exception)}
    out = {}
    for ln in lines:
        # A line left on Ask My Accountant is a question, not a mistake.
        if ln["vendor"] in rows and ln["account"] not in got[0]:
            seen, every = rows[ln["vendor"]]
            h = entry_edit.habits(seen, vendor=ln["vendor"], location=ln["location"], side=ln["side"], skip_accounts=got[0], entry_no=d_entry_no, every=every)
            said = entry_edit.unusual_words(h, ln["account"])
            if said:
                out[ln["id"]] = said
    return out


# ── Review and post ──────────────────────────────────────────────────────────
async def _plan(d: SimpleNamespace, who: dict) -> dict:
    """The entry read again, every check, and the one update it makes."""
    batch, facts, unusual, journals = await asyncio.gather(_read(d.entry_key, d.base), _facts(who), _unusual(who, d.entry_no, d.draft), _journals(who) if d.kind == "new" else _none())
    reach = await _reach(who)
    _must_reach(batch, reach)
    _draft_in_reach(d.draft, reach)
    stale = entry_edit.fingerprint(batch) != d.base_print
    problems = entry_edit.checks(d.base, d.draft, reason=d.reason, books_on=bool(assumptions.ENTRY_EDIT_BOOKS), unusual=unusual, **facts)
    if journals and d.draft["header"]["journal"] not in {j["symbol"] for j in journals}:
        problems.append({"code": "head", "text": "Pick a journal that takes journal entries.", "lines": []})
    if d.kind == "new" and not problems and assumptions.AMA_PUSH_TO_INTACCT and intacct_client.configured():
        # The same entry twice, or one whose answer was lost and came in late.
        twin, _ = await _look_for(d, None, facts["parents"], entry_edit.source_entity(d.base, d.draft, facts["parents"])[0])
        if twin:
            problems.append({"code": "twin", "text": f"Intacct already has this exact entry: IA-{twin['recordNo']}, with the same day, description and lines. Change the description if it is meant to be there twice.", "lines": []})
    if stale:
        problems = [{"code": "stale", "text": "This entry was changed in Intacct after you opened it. Start over from what Intacct has now.", "lines": []}]
    source = entry_edit.source_entity(d.base, d.draft, facts["parents"])[0]          # said on the review whatever else is still missing (a reason not typed yet)
    update = entry_edit.build_update(d.base, d.draft, ref=d.ref, by=d.name, reason=d.reason, source=source, files=d.files) if not problems else {}
    return {"batch": batch, "problems": problems, "unusual": unusual, "update": update, "source": source, "parents": facts["parents"],
            "key": entry_edit.update_key(batch, update, d.reason) if update else ""}


def _copy(db: Session, d: models.AccountingEntryDraft, me: str) -> SimpleNamespace:
    return SimpleNamespace(id=d.id, entry_key=d.entry_key, entry_id=d.entry_id, entry_no=d.entry_no, entities=d.entities, ref=d.ref, kind=d.kind, base=d.base,
                           base_print=d.base_print, draft=d.draft, reason=d.reason or "", files=list(d.files or []), restores=d.restores or "", rev=d.rev,
                           plan=dict(d.plan or {}), origin=dict(d.origin or {}), name=_names(db, [me]).get(me) or me)


class RevBody(BaseModel):
    rev: int


@router.post("/{draft_id}/review")
async def review(draft_id: str, body: RevBody, who: dict = Depends(caller)):
    """What posting would do: what changed, what moves on the books, every
    reason it cannot go. `key` names exactly this, for the post."""
    reach, me = await _reach(who), who["email"]

    def take():
        db = SessionLocal()
        try:
            d = _row(db, draft_id, reach, lock=True)
            _editing(d, me, body.rev)
            d.lock_at = _now()
            c = _copy(db, d, me)
            db.commit()
            return c
        finally:
            db.close()
    c = await asyncio.to_thread(take)
    plan = await _plan(c, who)

    def keep():
        db = SessionLocal()
        try:
            d = _row(db, draft_id, reach, lock=True)
            _editing(d, me, body.rev)
            d.review_key, d.review_at = plan["key"], _now()
            db.commit()
        finally:
            db.close()
    await asyncio.to_thread(keep)
    return {"key": plan["key"], "problems": plan["problems"], "unusual": plan["unusual"], "changes": entry_edit.changes(c.base, c.draft),
            "moves": entry_edit.moves(c.base, c.draft), "sourceEntity": plan["source"], "live": bool(assumptions.AMA_PUSH_TO_INTACCT),
            "booksOn": bool(assumptions.ENTRY_EDIT_BOOKS), "goodFor": assumptions.AMA_PREVIEW_TTL_MINUTES}


class PostBody(BaseModel):
    rev: int
    key: str
    background: bool = False      # answer as soon as the entry is claimed; the screen reads /post-state


@router.post("/{draft_id}/post")
async def post(draft_id: str, body: PostBody, who: dict = Depends(caller)):
    """Send what the review showed, once, and read it back. With `background`
    the person is not kept waiting: the entry is claimed, the same work goes
    on, and what came of it is read at /post-state - with a bell when it did
    not go through (12/29/2026)."""
    reach, me = await _reach(who), who["email"]
    await asyncio.to_thread(_must_push, me)

    def claim():
        db = SessionLocal()
        try:
            d = _row(db, draft_id, reach, lock=True)
            _editing(d, me, body.rev)
            if not body.key or body.key != d.review_key or _minutes_since(d.review_at) > assumptions.AMA_PREVIEW_TTL_MINUTES:
                _no(428, "Review the change again first. Only what the review showed is posted.")
            R = models.AccountingAmaLineReview
            if d.entry_no and db.query(R).filter(R.entry_no == d.entry_no, R.reclass_status == ama_review.PUSHING).count():
                _no(409, "A change to a line of this entry is being pushed right now. Try again in a minute.")
            d.state, d.lock_at, d.plan, d.problem = POSTING, _now(), {"at": _now(), "background": body.background}, ""
            bell_accounting.settle_entry_post(db, d.id)
            c = _copy(db, d, me)
            db.commit()
            return c
        finally:
            db.close()
    c = await asyncio.to_thread(claim)
    # On its own task: a browser that closes, or a request cut off, never
    # leaves an entry sent and not written down.
    task = asyncio.create_task(_run(c, body.key, who, me))
    _running.add(task)
    task.add_done_callback(_running.discard)
    if body.background:
        return {"outcome": "posting", "error": "", "help": None, "version": "", "state": POSTING, "rev": c.rev, "entryNo": c.entry_no}
    return await asyncio.shield(task)


@router.get("/{draft_id}/post-state")
async def post_state(draft_id: str, who: dict = Depends(caller)):
    """Where a post stands, from the draft alone: Intacct is not asked."""
    reach = await _reach(who)

    def work():
        db = SessionLocal()
        try:
            d = _row(db, draft_id, reach, lock=True)
            _settle_stale_post(d)
            last = (d.plan or {}).get("result") or {}
            out = {"outcome": POSTING if d.state == POSTING else "posted" if d.state == POSTED else "check" if d.state == CHECK else last.get("outcome") or "failed",
                   "error": d.problem or "", "help": last.get("help"), "version": last.get("version") or "", "note": last.get("note") or "", "state": d.state, "rev": d.rev, "entryNo": d.entry_no}
            db.commit()
            return out
        finally:
            db.close()
    return await asyncio.to_thread(work)


def _ring(db: Session, d: models.AccountingEntryDraft, to: str, outcome: str, why: str) -> None:
    """One bell for a post nobody waited for that did not go through."""
    from auth import company_of
    from routers.accounting_ask import NOTIFY_TYPE
    name = d.entry_no or ((d.draft or {}).get("header") or {}).get("description") or "New Entry"
    page, where = ("write-entries", f"draft:{d.id}") if d.kind == "new" and (d.open_key or "").startswith("new:") else ("manual-je", f"entry:{d.entry_id}~{d.entry_no}")
    db.add(models.NexusNotification(
        id=str(uuid.uuid4()), type=NOTIFY_TYPE, recipient=to, ref_id=d.id, item_name="",
        title=f"{bell_accounting.ENTRY_POST} {name}{' - Check It In Intacct' if outcome == 'check' else ' Was Not Posted'}",
        body=(why or "It did not go through.")[:500], requested_by=to,
        action=json.dumps({"view": "accounting", "sub": f"{page}:{where}", "label": "Open the Entry"}),
        actioned=False, read_by="", company=company_of(to, db), created_at=_now()))


def settle_stopped_posts() -> int:
    """Posts whose server stopped before it wrote down what happened: each
    becomes one to check, and the person who pressed Post is told."""
    db = SessionLocal()
    try:
        D, n = models.AccountingEntryDraft, 0
        for d in db.query(D).filter(D.state == POSTING).with_for_update().all():
            _settle_stale_post(d)
            if d.state == CHECK and d.lock_by:
                _ring(db, d, d.lock_by, "check", d.problem)
                n += 1
        db.commit()
        return n
    finally:
        db.close()


async def _run(c: SimpleNamespace, key: str, who: dict, me: str) -> dict:
    res = {"outcome": "", "error": "", "sent": {}, "xml": "", "response": "", "after": {}, "links": {}, "note": ""}
    try:
        plan = await _plan(c, who)
        if plan["problems"] or plan["key"] != key:
            res["outcome"], res["error"] = "held", " ".join(p["text"] for p in plan["problems"]) or "The change is not the one you reviewed. Review it again."
        else:
            card = c.kind == "card"
            live = assumptions.AMA_PUSH_TO_INTACCT and not c.entry_key.startswith("ledger:")
            if live and plan["update"].get("files"):
                supdoc, why = await _attach(c, plan["update"])       # before the entry: it never goes in without them
                if why:
                    res["outcome"], res["error"] = "failed", why
                    return await asyncio.to_thread(_finish, c, res, me, [], set())
                plan["update"]["header"]["SUPDOCID"] = supdoc
            seen = await _there(c) if live and c.kind == "new" else []          # before anything is sent
            res["sent"], res["parents"] = plan["update"], plan["parents"]
            res["xml"] = (intacct_client.card_edit_xml if card else intacct_client.glbatch_create_xml if c.kind == "new" else intacct_client.glbatch_update_xml)(plan["update"])
            if not live:
                res["outcome"] = "dry_run"
            else:
                await asyncio.to_thread(_note_plan, c.id, {"update": plan["update"], "parents": plan["parents"], "by": me, "seen": seen})
                await (_make(c, plan, res, seen) if c.kind == "new" else _send(c, plan, res, card))
    except HTTPException as e:
        res["outcome"], res["error"] = res["outcome"] or ("check" if res["sent"] else "held"), str(e.detail)
    except Exception:   # noqa: BLE001 - whatever happened, the entry must not be left posting
        res["outcome"], res["error"] = "check" if res["sent"] else "held", "Something went wrong in Nexus. " + ("Check the entry in Intacct." if res["sent"] else "Nothing was sent.")
        log.exception("entry editor post %s", c.id)
    ledger = await _ledger_lines(c)
    return await asyncio.to_thread(_finish, c, res, me, ledger, await _ama_or_none(who))


async def _ama_or_none(who: dict) -> set:
    try:
        return await _ama_codes(who)
    except Exception:   # noqa: BLE001 - asked after a post: nothing here may stop it being written down
        return set()


async def _ledger_lines(c: SimpleNamespace) -> list:
    try:
        return (await accounting._acct_get("/api/internal/entry", {"id": c.entry_id})).get("lines") or []
    except Exception:   # noqa: BLE001 - as above
        return []


def _note_plan(draft_id: str, plan: dict) -> None:
    db = SessionLocal()
    try:
        d = db.query(models.AccountingEntryDraft).filter(models.AccountingEntryDraft.id == draft_id).with_for_update().first()
        d.plan = {**(d.plan or {}), **plan}
        db.commit()
    finally:
        db.close()


async def _send(c: SimpleNamespace, plan: dict, res: dict, card: bool) -> None:
    unsure = ""
    try:
        res["response"] = await asyncio.to_thread(intacct_client.update_card_transaction if card else intacct_client.update_gl_batch, plan["update"])
    except intacct_client.IntacctUnsure as e:
        unsure = res["response"] = str(e)
    except intacct_client.IntacctError as e:          # Intacct said no: it changes nothing when it refuses
        res["outcome"], res["error"], res["response"] = "failed", str(e), str(e)
        return
    try:
        after = await _read(c.entry_key)
    except HTTPException as e:
        res["outcome"], res["error"] = "check", f"{'Intacct did not answer' if unsure else 'Intacct took the change'}, and reading it back failed: {e.detail}"
        return
    res["after"] = after
    if unsure and entry_edit.fingerprint(after) == c.base_print:
        res["outcome"], res["error"] = "check", "Intacct did not answer, and the entry reads as it did before. Wait a minute, then check again."
        return
    off, res["links"] = entry_edit.verify(c.base, c.draft, after, plan["parents"], plan["source"])
    res["outcome"], res["error"] = ("check", " ".join(off)) if off else ("posted", "")


# ── A new entry (Neil, 12/24/2026) ───────────────────────────────────────────
# Intacct names an entry only once it exists, so an answer that never came
# leaves nothing to read back by number. What the journal held that day is
# therefore noted BEFORE the entry is sent: afterwards, the one entry that was
# not there and holds exactly these lines is ours. It is never sent twice.
LOOK_AT = 60          # entries made on one journal while one post was under way, at most


async def _none() -> list:
    return []


async def _journals(who: dict) -> list:
    """The journals an entry can be written on (assumptions.ENTRY_JOURNALS), by
    the names the ledger has for them."""
    try:
        rows = {r["symbol"]: r["title"] for r in (await accounting.list_journals(who)).get("journals") or []}
    except HTTPException:
        rows = {}
    return [{"symbol": s, "title": rows.get(s, "")} for s in assumptions.ENTRY_JOURNALS if s in rows or not rows]


async def _there(c: SimpleNamespace) -> list:
    h = c.draft["header"]
    return [x["recordNo"] for x in await _in_thread(intacct_client.find_entries, h["journal"], h["date"])]


def _same(a: str, b: str) -> bool:
    return " ".join(str(a or "").split()) == " ".join(str(b or "").split())


async def _look_for(c: SimpleNamespace, seen: Optional[list], parents: dict, source: str) -> tuple[Optional[dict], list]:
    """(the entry on the journal that holds exactly this, how each other one
    that could be it differs). With `seen`, every entry that was not there
    before the post is read, whatever it is called: one with our lines and
    another description is still ours to look at, never "it was not made"."""
    h = c.draft["header"]
    rows = [(x, _same(x["title"], h["description"]) and _same(x["reference"], h["reference"]))
            for x in await _in_thread(intacct_client.find_entries, h["journal"], h["date"]) if x["recordNo"] not in set(seen or [])]
    ours, odd = [], []
    for x, named in [r for r in rows if r[1] or seen is not None][-LOOK_AT:]:
        after = await _in_thread(intacct_client.reread_gl_batch, x["recordNo"])
        off, _ = entry_edit.verify(c.base, c.draft, after, parents, source)
        if not off:
            ours.append(after)
        elif named or all(o.startswith(("Description", "Reference")) for o in off):
            odd.append(f"IA-{x['recordNo']}: {' '.join(off)}")
    if len(ours) > 1 and seen is not None:
        return None, [f"Intacct has {len(ours)} new entries exactly like this one ({', '.join('IA-' + str(a['recordNo']) for a in ours)}). Reverse the extra ones in Intacct."]
    return (ours[0], []) if ours else (None, odd)


def _born(c: SimpleNamespace, after: dict) -> None:
    c.entry_key, c.entry_no = f"gl:{after['recordNo']}", f"IA-{after['recordNo']}"


async def _make(c: SimpleNamespace, plan: dict, res: dict, seen: list) -> None:
    rec = ""
    try:
        rec = res["response"] = await asyncio.to_thread(intacct_client.create_entry, plan["update"])
    except intacct_client.IntacctUnsure as e:
        res["response"] = str(e)
    except intacct_client.IntacctError as e:
        res["outcome"], res["error"], res["response"] = "failed", str(e), str(e)
        return
    if rec:
        await asyncio.to_thread(_note_plan, c.id, {"record": rec})
    try:
        if rec:
            after = await _read(f"gl:{rec}")
            _born(c, after)
            res["after"] = after
            off, res["links"] = entry_edit.verify(c.base, c.draft, after, plan["parents"], plan["source"])
            res["outcome"], res["error"] = ("check", " ".join(off)) if off else ("posted", "")
            if not off:
                await _look_beside(c, after, res)
            return
        after, odd = await _look_for(c, seen, plan["parents"], plan["source"])
    except HTTPException as e:
        res["outcome"], res["error"] = "check", f"{'Intacct made the entry' if rec else 'Intacct did not answer'}, and reading it back failed: {e.detail}"
        return
    if after:
        _born(c, after)
        res["after"], res["outcome"] = after, "posted"
        await _look_beside(c, after, res)
    else:
        res["outcome"], res["error"] = "check", " ".join(odd) or "Intacct did not answer, and it does not show the entry yet. Wait a minute, then check again."


async def _check_new(c: SimpleNamespace, res: dict) -> None:
    """Did the entry get made? Settled by what Intacct holds, never by sending again."""
    parents, source, rec = c.plan.get("parents") or await _location_parents(), res["sent"].get("sourceEntity") or "", c.plan.get("record") or ""
    if not res["sent"]:                       # Nexus stopped before anything was noted, and it is noted before it is sent
        res["outcome"], res["error"] = "failed", "Nexus stopped before the entry was sent. You can post it again."
        return
    if rec:
        after = await _read(f"gl:{rec}")
        off, res["links"] = entry_edit.verify(c.base, c.draft, after, parents, source)
        odd = [" ".join(off)] if off else []
    else:
        after, odd = await _look_for(c, c.plan.get("seen") or [], parents, source)
    if after:
        _born(c, after)
        res["after"] = after
    if odd or after:
        res["outcome"], res["error"] = ("check", " ".join(odd)) if odd else ("posted", "")
        if after and not odd:
            await _look_beside(c, after, res)
    elif _minutes_since(c.plan.get("at") or "") * 60 < assumptions.ENTRY_CHECK_WAIT_SECONDS:
        _no(409, "Intacct may still be working on it: it does not show the entry yet. Check again in a minute.")
    else:
        res["outcome"], res["error"] = "failed", "Intacct did not make the entry. You can post it again."


def _file_bytes(url: str, room: int) -> Optional[bytes]:
    """One support file from our own private storage; None when it is more
    than `room` bytes. A failure never repeats the signed address."""
    from routers import files as F
    if not url.startswith(_STORAGE) or not F.parse_public_url(url):
        _no(400, "it is not in this module's storage")
    got = bytearray()
    try:
        with httpx.stream("GET", F.fetchable_url(url), timeout=40) as r:      # no redirects: storage answers with the file
            if r.status_code != 200:
                _no(424, "storage did not open it")
            for chunk in r.iter_bytes():
                got += chunk
                if len(got) > room:
                    return None
    except httpx.HTTPError:
        _no(424, "storage did not answer")
    return bytes(got)


async def _attach(c: SimpleNamespace, update: dict) -> tuple[str, str]:
    """(the id the entry names its files by, why they could not go). The same
    files are never sent twice: a post tried again uses what is there."""
    urls = [f["url"] for f in update["files"]]
    held = c.origin.get("supdoc") or {}
    if held.get("id") and held.get("urls") == urls:
        return held["id"], ""
    tries = int(held.get("tries") or 0) + 1
    name = f"NX-{c.id[:8]}" + (f"-{tries}" if tries > 1 else "")      # a try that got no answer may be there: never the same name again
    await asyncio.to_thread(_note_origin, c, {"supdoc": {"tries": tries}})
    how = "To post it with the files in Nexus only, open Attachments and turn off Attach In Intacct Too."
    try:
        files, total = [], 0
        for f in update["files"]:
            data = await asyncio.to_thread(_file_bytes, f["url"], ATTACH_MAX - total)
            if data is None:
                return "", f"The files are more than {ATTACH_MAX // 1048576} MB together, the most Nexus sends Intacct. The entry was not sent. {how}"
            total += len(data)
            files.append((f["name"], data))
        supdoc = await asyncio.to_thread(intacct_client.create_attachments, name, update["header"]["BATCH_TITLE"], files)
    except HTTPException as e:
        return "", f"A support file could not be read: {e.detail}. The entry was not sent. {how}"
    except intacct_client.IntacctError as e:          # unsure too: the entry has not gone, so nothing is on the books
        return "", f"Intacct did not take the support files, so the entry was not sent. {e} {how}"
    await asyncio.to_thread(_note_origin, c, {"supdoc": {"id": supdoc, "urls": urls, "tries": tries}})
    return supdoc, ""


def _note_origin(c: SimpleNamespace, more: dict) -> None:
    db = SessionLocal()
    try:
        d = db.query(models.AccountingEntryDraft).filter(models.AccountingEntryDraft.id == c.id).with_for_update().first()
        c.origin = d.origin = {**(d.origin or {}), **more}
        db.commit()
    finally:
        db.close()


async def _look_beside(c: SimpleNamespace, after: dict, res: dict) -> None:
    """What Intacct wrote beside the entry, read once it is in: the reversing
    entry, its files and the due-to / due-from accounts. The entry itself is
    right, so what is off here is SAID with it and never holds it."""
    notes, h = [], c.draft["header"]
    carry = after.get("carry") or {}
    want = (res["sent"].get("header") or {}).get("SUPDOCID") or ""
    if want and str(carry.get("SUPDOCID") or "") != want:
        notes.append("Intacct does not show the support files on the entry. They are in Nexus; attach them in Intacct.")
    if h.get("reverse"):
        try:
            title = f"Reversed - {h['description']}"
            rows = [x for x in await _in_thread(intacct_client.find_reversals, h["journal"], h["reverse"]) if x["date"] == h["reverse"] and _same(x["title"], title)]
            found = [b for b in [await _in_thread(intacct_client.reread_gl_batch, x["recordNo"]) for x in rows[:20]] if entry_edit.opposite(after, b)]
            if found:
                after["reversal"] = {"recordNo": found[-1]["recordNo"], "number": found[-1].get("batchNo") or "", "date": h["reverse"]}
            else:
                notes.append(f"Intacct does not show the reversing entry for {entry_edit.us_day(h['reverse'])}. Check in Intacct that this one reverses.")
        except HTTPException:
            notes.append(f"The entry is in, and Intacct did not answer about its reversing entry for {entry_edit.us_day(h['reverse'])}. Check it in Intacct.")
    if after.get("interEntity"):
        ents = {m.group(2) for m in (entry_edit._IE.match(str(x.get("memo") or "").strip()) for x in after["interEntity"]) if m}
        try:
            notes += entry_edit.due_accounts_moved(after, await _due_accounts(ents))
        except Exception:   # noqa: BLE001 - what the ledger remembers is a comparison, never a reason to stop
            log.info("due accounts not read after %s", c.ref)
    res["note"] = " ".join(notes)
    if res["note"]:
        after["note"] = res["note"]


# ── The due-to / due-from accounts ───────────────────────────────────────────
# Intacct posts each side on the OTHER company's own account: due to 12000 is
# 21503, Greens Global (AP). Measured 12/30/2026 on all 10,804 of its lines in
# our ledger: 99.7%, and every one since 09/09/2024. So the last line it wrote
# for a company says which account comes next.
_DUE: dict = {}
DUE_KEEP = 6 * 3600
ATTACH_MAX = 25 * 1024 * 1024


async def _due_accounts(entities: set) -> dict:
    """{entity: {"to": {account, title}, "from": {...}}}, from the newest line of each kind."""
    async def last(ent: str, way: str):
        hit = _DUE.get((ent, way))
        if hit and time.monotonic() - hit[0] < DUE_KEEP:
            return hit[1]
        memo = f"Inter-entity due {way}: {ent}"
        d = await accounting._acct_get("/api/internal/search", {"q": memo, "location": None, "locations": None, "book": None, "offset": 0, "limit": 25})
        rows = [r for r in d.get("rows") or [] if memo in (str(r.get("memo") or "").strip(), str(r.get("description") or "").strip()) and r.get("gl_code")]
        rows.sort(key=lambda r: str(r.get("entry_date") or ""), reverse=True)
        got = {"account": str(rows[0]["gl_code"]), "title": str(rows[0].get("account_name") or "")} if rows else None
        _DUE[(ent, way)] = (time.monotonic(), got)
        return got
    want = [(e, w) for e in sorted(entities) for w in ("to", "from")]
    out: dict = {}
    for (e, w), got in zip(want, await asyncio.gather(*(last(e, w) for e, w in want))):
        if got:
            out.setdefault(e, {})[w] = got
    return out


@router.get("/due-accounts")
async def due_accounts(entities: str = Query("", max_length=400), who: dict = Depends(caller)):
    """Said before the post, so nobody finds out after it. {} for a company
    Intacct has not posted between yet."""
    await asyncio.to_thread(_must_push, who["email"])
    reach = await _reach(who)
    asked = {e for e in accounting._csv(entities) if _NUM.match(e) and (reach is None or e in reach)}
    return {"accounts": await _due_accounts(set(sorted(asked)[:20]))}


class BalancesBody(BaseModel):
    date: str
    pairs: str                    # "61601|12001,21503|56001"


BALANCE_LOCATIONS = 24


@router.post("/balances")
async def balances(body: BalancesBody, who: dict = Depends(caller)):
    """What each account of the entry holds at its location on the posting
    date, in the accrual book (whole cents, debits positive): a profit and loss
    account for the year so far. A bank or card account is one balance, not
    one per location: it is not split here."""
    await asyncio.to_thread(_must_push, who["email"])
    if not entry_edit.is_day(body.date):
        _no(400, "Pick the posting date.")
    pairs = {(a.strip(), loc.strip()) for a, loc in (p.split("|", 1) for p in accounting._csv(body.pairs) if "|" in p)}
    # A blank location reads as every entity's ledger: refused, never sent on.
    if any(not a or not loc for a, loc in pairs):
        _no(400, "Each account needs its location.")
    places = sorted({loc for _, loc in pairs})
    if len(places) > BALANCE_LOCATIONS:
        return {"balances": {}, "bank": [], "tooMany": True}
    for loc in places:
        await _limit(who, loc, None)          # 403 outside their entities
    kinds = await _kinds(who)
    bank = sorted({a for a, _ in pairs if kinds.get(a) in ("bank", "card")})

    async def at(loc: str) -> dict:
        d = await accounting._acct_get("/api/internal/reports/trial-balance", {"from": f"{body.date[:4]}-01-01", "to": body.date, "location": loc})
        return {str(r.get("account_no") or ""): r for r in d.get("rows") or []}
    held = dict(zip(places, await asyncio.gather(*(at(loc) for loc in places))))
    out = {}
    for a, loc in pairs:
        if a in bank:
            continue
        r = held[loc].get(a)
        # A sheet account carries its opening; an income or expense one starts the year at nothing.
        sheet = kinds.get(a) == "sheet" or str((r or {}).get("section") or "").lower() in ("asset", "liability", "equity")
        value = 0 if r is None else (r.get("closing") if sheet else float(r.get("debit") or 0) - float(r.get("credit") or 0))
        out[f"{a}|{loc}"] = entry_edit.cents(round(float(value or 0), 2)) or 0
    return {"balances": out, "bank": bank}


class NewBody(BaseModel):
    draftId: Optional[str] = ""
    journal: Optional[str] = ""               # the one it was started from
    copyOf: Optional[str] = ""                # the same lines again: a ledger entry's id ...
    reverseOf: Optional[str] = ""             # the opposite entry
    entryNo: Optional[str] = ""               # ... and its number, for one the ledger does not have yet
    templateId: Optional[str] = ""


@router.post("/new")
async def new_entry(body: NewBody, who: dict = Depends(caller)):
    """A new journal entry, or one of the caller's own not posted yet. It
    belongs to the person writing it; Intacct hears of it when it is posted."""
    me = who["email"]
    await asyncio.to_thread(_must_push, me)
    reach = await _reach(who)
    facts, settings, journals = await asyncio.gather(_facts(who), asyncio.to_thread(_load_settings), _journals(who))
    ama, _ = await _accounts(who, settings["accounts"])
    known = [j["symbol"] for j in journals]
    first = body.journal if body.journal in known else known[0] if known else ""
    start, origin, said = None, {}, ""
    if not body.draftId and (body.copyOf or body.reverseOf):
        start, origin, said = await _start_from(body, who, reach, known, first)
        if origin.get("draftId"):
            body.draftId = origin["draftId"]

    def work():
        db = SessionLocal()
        try:
            now, hold = _now(), uuid.uuid4().hex
            if body.draftId:
                d = _row(db, body.draftId, reach, lock=True)
                if d.created_by != me or not d.open_key or not d.open_key.startswith("new:"):
                    _no(404, "This draft is not there any more.")
                _settle_stale_post(d)
                d.lock_by, d.lock_at, d.lock_id = me, now, hold
            elif start is not None or body.templateId:
                made, kept = (start, origin) if start is not None else _from_template(db, body.templateId, reach, known, _pacific_day(now))
                try:
                    d = entry_templates.new_row(me, made["header"]["journal"] or first, made["header"]["date"], made, kept)
                except entry_edit.DraftError as e:
                    _no(409, str(e))
                _draft_in_reach(d.draft, reach)
                d.lock_by, d.lock_at, d.lock_id = me, now, hold
                db.add(d)
            else:
                did = str(uuid.uuid4())
                batch = entry_edit.new_batch(first, _pacific_day(now))
                d = models.AccountingEntryDraft(id=did, open_key=f"new:{did}", entry_key=f"new:{did}", kind="new", entry_id=did, entry_no="", ref="E-" + did[:8], state=EDITING,
                                                lock_by=me, lock_at=now, lock_id=hold, rev=0, created_by=me, created_at=now, updated_at="")
                _start(d, batch, entry_edit.fingerprint(batch))
                db.add(d)
            db.commit()
            return _shown(d, me, _names(db, [me]), facts, {"changedInIntacct": False, "waiting": 0, "amaAccounts": [a["code"] for a in ama], "names": {}, "ledger": {}, "journals": journals, "origin": _origin_shown(d), "said": said})
        finally:
            db.close()
    return await asyncio.to_thread(work)


@router.get("/drafts")
async def drafts(who: dict = Depends(caller)):
    """May the caller write entries, and their own new ones not posted yet."""
    me = who["email"]

    def work():
        db = SessionLocal()
        try:
            D = models.AccountingEntryDraft
            rows = db.query(D).filter(D.created_by == me, D.kind == "new", D.state.in_((EDITING, POSTING, CHECK)), D.open_key.isnot(None)).order_by(D.created_at.desc()).limit(30).all()
            return {"may": ama_review.may_push(db, me), "journals": list(assumptions.ENTRY_JOURNALS), "drafts": [
                {"id": d.id, "description": d.draft["header"]["description"], "date": d.draft["header"]["date"], "state": d.state, "savedAt": d.updated_at or d.created_at,
                 "cents": sum(ln["cents"] for ln in entry_edit.live(d.draft) if ln["side"] > 0)} for d in rows]}
        finally:
            db.close()
    return await asyncio.to_thread(work)


# ── Starting from another entry, and templates (12/30/2026) ──────────────────
def _origin_shown(d: models.AccountingEntryDraft) -> dict:
    o = d.origin or {}
    return {k: o[k] for k in ("kind", "entryNo", "number", "name") if o.get(k)}


async def _start_from(body: NewBody, who: dict, reach: Optional[set], known: list, first: str) -> tuple[dict, dict, str]:
    """(the draft it starts as, where it came from, a word for the screen).
    The entry is read from Intacct as it is now. One that was reversed is not
    reversed again: Nexus's own reversals are remembered, and the ones made in
    Intacct are looked for."""
    what = "Reverse" if body.reverseOf else "Copy"
    key, batch, _, charges = await _find(OpenBody(entryId=body.reverseOf or body.copyOf, entryNo=body.entryNo), who)
    if charges or key.startswith("card:"):
        _no(409, f"This is a card charge. {what} works on a journal entry; change a charge where it is.")
    _must_reach(batch, reach)
    why = entry_edit.start_refusal(batch, what)
    if why:
        _no(409, why)
    journal = batch["journal"] if batch.get("journal") in known else first
    number = str(batch.get("batchNo") or "")
    origin = {"kind": what.lower(), "entryKey": key, "entryNo": f"IA-{batch['recordNo']}" if key.startswith("gl:") else body.entryNo or "", "number": number}
    if what == "Copy":
        day = _pacific_day(_now())
        return entry_edit.copy_draft(batch, journal, day), origin, "" if journal == batch.get("journal") else f"Entry {number} is on {batch.get('journal')}, which takes no entry by hand. This one is on {journal}."
    if journal != batch.get("journal"):
        _no(409, f"Entry {number} is on {batch.get('journal')}, which takes no entry by hand. Reverse it in Intacct.")
    draft = entry_edit.reverse_draft(batch, journal)
    kept = await asyncio.to_thread(_reversal_here, key, who["email"])
    if kept:
        return draft, {**origin, **kept}, ""
    if key.startswith("gl:"):
        title = f"Reversed - {batch.get('title') or ''}"
        for x in [x for x in await _in_thread(intacct_client.find_reversals, batch["journal"], batch["date"]) if _same(x["title"], title)][:20]:
            if entry_edit.opposite(batch, await _in_thread(intacct_client.reread_gl_batch, x["recordNo"])):
                _no(409, f"Entry {number} is already reversed in Intacct, on {entry_edit.us_day(x['date'])} (IA-{x['recordNo']}).")
    return draft, origin, ""


def _reversal_here(key: str, me: str) -> dict:
    """{draftId} of the caller's own reversal of this entry still being written, {} when nobody has one. 409 when it was posted, or is somebody else's."""
    db = SessionLocal()
    try:
        D = models.AccountingEntryDraft
        for d in db.query(D.id, D.origin, D.state, D.created_by, D.open_key, D.entry_no).filter(D.kind == "new", D.state != CANCELLED).order_by(D.created_at.desc()).all():
            if (d.origin or {}).get("kind") != "reverse" or d.origin.get("entryKey") != key:
                continue
            if d.state == POSTED:
                _no(409, f"This entry was already reversed from Nexus: {d.entry_no}.")
            if d.created_by != me:
                _no(409, f"{_names(db, [d.created_by]).get(d.created_by) or d.created_by} is already reversing this entry.")
            if d.open_key:
                return {"draftId": d.id}
        return {}
    finally:
        db.close()


def _template(db: Session, tid: str, reach: Optional[set], lock: bool = False) -> models.AccountingEntryTemplate:
    T = models.AccountingEntryTemplate
    q = db.query(T).filter(T.id == tid, T.deleted_at == "")
    t = (q.with_for_update() if lock else q).first()
    if t is None or (reach is not None and any(e not in reach for e in (t.entities or "").split(",") if e)):
        _no(404, "This template is not there any more.")
    return t


def _from_template(db: Session, tid: str, reach: Optional[set], known: list, day: str) -> tuple[dict, dict]:
    t = _template(db, tid, reach, lock=True)
    draft = entry_templates.make_draft(t, day)
    if draft["header"]["journal"] not in known:
        draft["header"]["journal"] = ""
    t.last_used = day
    return draft, {"kind": "template", "templateId": t.id, "name": t.name}


class TemplateBody(BaseModel):
    name: str
    amounts: bool = True
    repeats: str = ""


def _template_words(body: TemplateBody) -> str:
    name = entry_edit._s(body.name, 100)
    if not name:
        _no(400, "Give the template a name.")
    if body.repeats not in entry_templates.STEPS:
        _no(400, "Pick how often it repeats.")
    return name


@router.post("/{draft_id}/template")
async def save_template(draft_id: str, body: TemplateBody, who: dict = Depends(caller)):
    """Keep a new entry's draft as a template. The draft itself goes on as it is."""
    reach, me = await _reach(who), who["email"]
    await asyncio.to_thread(_must_push, me)
    name = _template_words(body)

    def work():
        db = SessionLocal()
        try:
            d = _row(db, draft_id, reach)
            if d.kind != "new" or d.created_by != me or not d.draft["lines"]:
                _no(409, "Only a new entry with lines is kept as a template.")
            h, anchor = d.draft["header"], d.draft["header"]["date"]
            t = models.AccountingEntryTemplate(
                id=str(uuid.uuid4()), name=name, owner=me, header={k: h.get(k) or "" for k in ("journal", "description", "reverse", "source")}, lines=d.draft["lines"], amounts=body.amounts,
                entities=d.entities or "", anchor=anchor, repeats=body.repeats, next_on=entry_templates.next_due(anchor, body.repeats, max(anchor, entry_templates.today())),
                last_used="", created_at=_now(), updated_at=_now(), deleted_at="")
            db.add(t)
            db.commit()
            return entry_templates.shown(t, _names(db, [me]))
        finally:
            db.close()
    return await asyncio.to_thread(work)


@router.put("/templates/{tid}")
async def change_template(tid: str, body: TemplateBody, who: dict = Depends(caller)):
    """Its name, whether the amounts come along, and how often it repeats. Its owner's only."""
    reach, me = await _reach(who), who["email"]
    await asyncio.to_thread(_must_push, me)
    name = _template_words(body)

    def work():
        db = SessionLocal()
        try:
            t = _template(db, tid, reach, lock=True)
            if t.owner != me:
                _no(403, "Only the person who saved a template changes it.")
            if body.repeats != (t.repeats or ""):
                t.repeats, t.next_on = body.repeats, entry_templates.next_due(t.anchor, body.repeats, max(t.anchor, entry_templates.today()))
            t.name, t.amounts, t.updated_at = name, body.amounts, _now()
            db.commit()
            return entry_templates.shown(t, _names(db, [me]))
        finally:
            db.close()
    return await asyncio.to_thread(work)


@router.delete("/templates/{tid}")
async def delete_template(tid: str, who: dict = Depends(caller)):
    """It stops and leaves the list. Drafts and entries made from it stay."""
    reach, me = await _reach(who), who["email"]
    await asyncio.to_thread(_must_push, me)

    def work():
        db = SessionLocal()
        try:
            t = _template(db, tid, reach, lock=True)
            if t.owner != me:
                _no(403, "Only the person who saved a template removes it.")
            t.deleted_at, t.next_on = _now(), ""
            db.commit()
            return {"ok": True}
        finally:
            db.close()
    return await asyncio.to_thread(work)


HOME_POSTED = 200


@router.get("/home")
async def home(who: dict = Depends(caller)):
    """Accounting > Tools > Journal Entries: the caller's drafts, the templates
    and what was posted from Nexus, each inside the caller's entities."""
    reach, me = await _reach(who), who["email"]
    await asyncio.to_thread(_must_push, me)

    def inside(x) -> bool:
        return reach is None or all(e in reach for e in (x.entities or "").split(",") if e)

    def work():
        db = SessionLocal()
        try:
            D, T = models.AccountingEntryDraft, models.AccountingEntryTemplate
            mine = db.query(D).filter(D.created_by == me, D.kind == "new", D.state.in_((EDITING, POSTING, CHECK)), D.open_key.isnot(None)).order_by(D.updated_at.desc()).limit(100).all()
            # One opened and never typed in is nobody's work yet (a window that was not closed).
            mine = [d for d in mine if d.state != EDITING or d.files or entry_edit.changes(d.base, d.draft)["any"]]
            posted = [d for d in db.query(D).filter(D.kind == "new", D.state == POSTED).order_by(D.updated_at.desc()).limit(HOME_POSTED).all() if inside(d)]
            temps = [t for t in db.query(T).filter(T.deleted_at == "").order_by(T.name).all() if inside(t)]
            back = {(d.origin or {}).get("entryKey"): d for d in posted if (d.origin or {}).get("kind") == "reverse"}
            names = _names(db, [d.created_by for d in posted] + [t.owner for t in temps])

            def total(d):
                return sum(ln["cents"] for ln in entry_edit.live(d.draft) if ln["side"] > 0)
            out = []
            for d in posted:
                a, h, rev = (d.origin or {}).get("posted") or {}, d.draft["header"], back.get(d.entry_key)
                out.append({"id": d.id, "entryId": d.entry_id, "entryNo": d.entry_no, "number": a.get("number") or d.entry_no, "description": h["description"], "journal": h["journal"],
                            "date": h["date"], "cents": total(d), "byName": names.get(d.created_by) or d.created_by, "at": d.updated_at, "reverseOn": h.get("reverse") or "",
                            "reversedBy": rev.entry_no if rev else "", "crosses": bool(a.get("crosses")), "note": a.get("note") or ""})
            return {"drafts": [{"id": d.id, "description": d.draft["header"]["description"], "journal": d.draft["header"]["journal"], "date": d.draft["header"]["date"], "state": d.state,
                                "savedAt": d.updated_at or d.created_at, "cents": total(d), "owed": entry_edit.off_by(d.draft), "origin": _origin_shown(d)} for d in mine],
                    "templates": [{**entry_templates.shown(t, names), "mine": t.owner == me} for t in temps], "posted": out}
        finally:
            db.close()
    return await asyncio.to_thread(work)


def _links(c: SimpleNamespace, links: dict) -> dict:
    """{the line's Intacct number before: after} for the lines that were there."""
    return {ln["record"]: links[ln["id"]] for ln in c.draft["lines"] if ln["record"] and links.get(ln["id"])}


def _version(db: Session, c: SimpleNamespace, res: dict, me: str) -> models.AccountingEntryVersion:
    v = models.AccountingEntryVersion(
        id=str(uuid.uuid4()), at=_now(), by=me, draft_id=c.id, ref=c.ref, entry_key=c.entry_key, entry_id=c.entry_id, entry_no=c.entry_no, entities=c.entities,
        outcome=res["outcome"], reason=c.reason, changes=entry_edit.changes(c.base, c.draft), files=c.files, restores=c.restores, before=c.base,
        sent=res["sent"], sent_xml=res["xml"], response=str(res["response"] or "")[:20000], after=res["after"], links=_links(c, res["links"]), error=res["error"])
    db.add(v)
    return v


def _help(res: dict, base: dict) -> Optional[dict]:
    if not res["error"] or res["outcome"] == "held":
        return None
    if re.search(r"no longer active|only edit active accounts", res["error"], re.I):
        m = re.search(r"Account (\S+) on line", res["error"])
        return {"what": f"{f'Account {m.group(1)}' if m else 'An account'} on this entry is not active in Intacct any more, and Intacct takes no change to the entry while it is there.",
                "fix": "Make the account active in Intacct, or move that line to another account, then post again.", "raw": res["error"]}
    return ama_push_help.explain(res["error"], check=res["outcome"] == "check", row=None, other="",
                                 charge=ama_push_help.charge_of(base, res["sent"]) if (base or {}).get("charge") else None)


def _finish(c: SimpleNamespace, res: dict, me: str, ledger: list, ama: set, was: str = POSTING) -> dict:
    """Write down what happened, in one transaction with the draft's state.
    `was` = the state this answers: one already settled is not written twice."""
    db = SessionLocal()
    try:
        d = db.query(models.AccountingEntryDraft).filter(models.AccountingEntryDraft.id == c.id).with_for_update().first()
        if d.state != was:
            return {"outcome": "posted" if d.state == POSTED else "check" if d.state == CHECK else "failed", "error": d.problem or "", "help": None, "version": "", "state": d.state, "rev": d.rev}
        out, vid = res["outcome"], ""
        if out != "held":
            vid = _version(db, c, res, me).id
        d.review_key, d.updated_at, d.problem = "", _now(), res["error"][:2000]
        d.entry_key, d.entry_no = c.entry_key, c.entry_no          # a new entry has its Intacct number from here on
        if out in ("posted", "check"):
            acct_store.want_sync()      # the reports read it now, not at the half hour
        if out == "posted":
            d.state, d.open_key, d.lock_by, d.lock_at, d.lock_id = POSTED, None, "", "", ""
            if c.kind == "new":          # what the Journal Entries page says of it, so the page never reads whole versions
                a = res["after"] or {}
                d.origin = {**(d.origin or {}), "posted": {"number": str(a.get("batchNo") or ""), "crosses": bool(a.get("interEntity")), "note": res.get("note") or "",
                                                           "reversal": a.get("reversal") or None}}
            _settle_ama(db, c, me, ledger, ama)
        elif out == "check":
            d.state = CHECK
        else:
            d.state, d.plan = EDITING, {}
        said = _help(res, c.base)
        note = res.get("note") or ""
        d.plan = {**(d.plan or {}), "result": {"outcome": out, "help": said, "version": vid, "note": note}}
        bell_accounting.settle_entry_post(db, d.id)
        if was == POSTING and c.plan.get("background") and out not in ("posted", "dry_run"):
            _ring(db, d, me, out, (said or {}).get("what") or res["error"])
        db.commit()
        return {"outcome": out, "error": res["error"], "help": said, "version": vid, "state": d.state, "rev": d.rev, "entryNo": d.entry_no, "note": note}
    finally:
        db.close()


def _settle_ama(db: Session, c: SimpleNamespace, me: str, ledger: list, ama: set) -> None:
    """A line this change took off an Ask My Accountant account is answered:
    its row reads Pushed, its question resolves and nobody is asked again."""
    was = {ln["record"]: ln for ln in entry_edit.base_draft(c.base)["lines"]}
    by_rec = {str(ln.get("intacct_record_no") or ""): ln for ln in ledger}
    now = _now()
    for ln in c.draft["lines"]:
        b = was.get(ln["record"])
        if b is None or b["account"] not in ama or ln["account"] in ama or ln["removed"]:
            continue
        x = by_rec.get(ln["record"])
        amount = round(entry_edit.signed(b) / 100, 2)
        day = c.base.get("date") or ""
        if x is not None:
            lid = ama_review.ledger_line_id(x)
            r = _get_or_new(db, {"line_ref": ama_review.line_ref(lid, c.entry_no, b["account"], amount, day), "entity_code": b["location"], "entry_id": c.entry_id,
                                 "entry_no": c.entry_no, "line_id": lid, "account_no": b["account"], "account_title": str(x.get("account_name") or ""),
                                 "entry_date": day, "amount": amount, "description": b["memo"], "department_id": b["department"]})
            if r.reclass_status == ama_review.PUSHING:
                continue
            bell_accounting.settle_reclass(db, r.id)
            bell_accounting.settle_sent_back(db, r.id)
            if not r.reclass_ref:
                r.reclass_ref = ama_review.new_reclass_ref()
            r.to_account, r.to_account_title, r.reclass_status, r.push_mode = ln["account"], "", ama_review.PUSHED, "edit"
            r.proposed_by, r.proposed_at = r.proposed_by or me, r.proposed_at or now
            r.approved_by, r.approved_at, r.push_error, r.review_note, r.undo_of, r.updated_at = me, now, "", "", "", now
            r.intacct_ref = c.entry_key.split(":", 1)[1]
            ama_review.log(r, me, f"{ama_review.EDITED_EVENT} - in the entry editor ({c.ref}): {b['account']} to {ln['account']}", now)
        else:
            r = SimpleNamespace(line_id="", entry_no=c.entry_no, account_no=b["account"], entry_date=day, amount=amount, to_account=ln["account"])
        _resolve_threads(db, r, me, f"Resolved - moved to account {ln['account']} on the original entry ({c.ref})", now)


@router.post("/{draft_id}/check")
async def check(draft_id: str, who: dict = Depends(caller)):
    """After a post Intacct did not confirm: read the entry and settle it.
    Exactly as sent = posted. Exactly as before = nothing was changed, and the
    draft opens again. Anything else = say what differs, and send nothing."""
    reach, me = await _reach(who), who["email"]

    def take():
        db = SessionLocal()
        try:
            d = _row(db, draft_id, reach, lock=True)
            _settle_stale_post(d)
            _mine(d, me)
            if d.state != CHECK:
                _no(409, "There is nothing to check on this entry.")
            d.lock_at = _now()
            c = _copy(db, d, me)
            db.commit()
            return c
        finally:
            db.close()
    c = await asyncio.to_thread(take)
    res = {"outcome": "", "error": "", "sent": c.plan.get("update") or {}, "xml": "", "response": "Read again in Intacct.", "after": {}, "links": {}, "note": ""}
    if c.kind != "new":
        after = res["after"] = await _read(c.entry_key)
    if c.kind == "new":
        await _check_new(c, res)
    elif entry_edit.fingerprint(after) == c.base_print:
        if _minutes_since(c.plan.get("at") or "") * 60 < assumptions.ENTRY_CHECK_WAIT_SECONDS:
            _no(409, "Intacct may still be working on it: the entry reads as it did before. Check again in a minute.")
        res["outcome"], res["error"] = "failed", "Intacct did not take the change: the entry reads exactly as it did before. You can post it again."
    else:
        off, res["links"] = entry_edit.verify(c.base, c.draft, after, c.plan.get("parents") or await _location_parents(), res["sent"].get("sourceEntity") or "")
        res["outcome"], res["error"] = ("check", " ".join(off)) if off else ("posted", "")
    if res["outcome"] == "check":
        await asyncio.to_thread(_note_plan, c.id, {"checked": _now()})
    return await asyncio.to_thread(_finish, c, res, me, await _ledger_lines(c), await _ama_or_none(who), CHECK)


# ── History and Put Back ─────────────────────────────────────────────────────
def _push_versions(db: Session, d: models.AccountingEntryDraft) -> list[dict]:
    """The changes AMA's push made to the same entry (from 12/15/2026), in the
    editor's shape, so the history is whole."""
    m = _IA.match(d.entry_no or "")
    rec = m.group(1) if m else d.entry_key.split(":", 1)[1]
    L = models.AccountingAmaPushLog
    out = []
    for x in db.query(L).filter(L.entry_key == rec, L.source == "intacct", L.outcome.in_(("edited", "unconfirmed"))).all():
        before, after = x.before or {}, x.after or {}
        if d.kind == "card":
            charge = next((t for t in before.get("card") or [] if str(t.get("recordNo")) == str((x.sent or {}).get("recordNo"))), None)
            if charge is None or f"card:{charge['recordNo']}" != d.entry_key or not after.get("lines"):
                continue
            before, after = _as_charge(charge), _as_charge(after)
        if not before.get("lines") and not before.get("charge"):
            continue
        a, b = entry_edit.base_draft(before)["lines"], entry_edit.base_draft(after)["lines"]
        if len(a) != len(b):
            continue
        # A push never adds, removes or moves a line, so the lines stand in the same order.
        links = {p["record"]: q["record"] for p, q in zip(a, b)}
        then = {"header": entry_edit.base_draft(before)["header"], "lines": [{**q, "id": p["id"], "record": p["record"]} for p, q in zip(a, b)]}
        out.append({"id": x.id, "at": x.at, "by": x.by, "outcome": "posted" if x.outcome == "edited" else "check", "reason": "", "ref": "", "files": [],
                    "changes": entry_edit.changes(before, then), "before": before, "links": links, "restores": "", "error": x.error or "", "draft": ""})
    return out


def _timeline(db: Session, d: models.AccountingEntryDraft) -> list[dict]:
    V = models.AccountingEntryVersion
    rows = [{"id": v.id, "at": v.at, "by": v.by, "outcome": v.outcome, "reason": v.reason or "", "ref": v.ref, "files": v.files or [], "changes": v.changes or {},
             "before": v.before or {}, "links": v.links or {}, "entities": v.entities or "", "restores": v.restores or "", "error": v.error or "", "note": (v.after or {}).get("note") or "", "draft": v.draft_id}
            for v in db.query(V).filter(V.entry_key == d.entry_key).all()]
    return sorted([*rows, *_push_versions(db, d)], key=lambda r: r["at"])


def _may_read(r: dict, reach: Optional[set]) -> bool:
    """A change that touched an entity the person cannot open is not shown."""
    held = {e for e in r.get("entities", "").split(",") if e} | {ln["location"] for ln in entry_edit.base_draft(r["before"])["lines"] if ln["location"]}
    return reach is None or held <= reach


@router.get("/{draft_id}/history")
async def history(draft_id: str, who: dict = Depends(caller)):
    reach = await _reach(who)

    def work():
        db = SessionLocal()
        try:
            d = _row(db, draft_id, reach)
            rows = [r for r in _timeline(db, d) if _may_read(r, reach)]
            T, M = models.AccountingAmaThread, models.AccountingAmaMessage
            asked = db.query(T).filter(T.entry_no == d.entry_no).order_by(T.asked_at.desc()).limit(50).all() if d.entry_no else []
            if reach is not None:
                asked = [t for t in asked if (t.entity_code or "") in reach]
            said: dict = {}
            if asked:
                for m in db.query(M).filter(M.thread_id.in_([t.id for t in asked]), M.kind == "reply").order_by(M.created_at).all():
                    said[m.thread_id] = m          # the latest reply
            names = _names(db, [r["by"] for r in rows] + [t.asked_by for t in asked] + [m.author_email for m in said.values()])
            questions = [{"id": t.id, "question": t.question or "", "at": t.asked_at or "", "by": names.get((t.asked_by or "").lower()) or t.asked_by or "",
                          "status": t.status or "", "accountNo": t.account_no or "", "reply": (said[t.id].body or "") if t.id in said else "",
                          "replyBy": (names.get((said[t.id].author_email or "").lower()) or said[t.id].author_email or "") if t.id in said else ""} for t in asked]
            # A failed or dry post changed nothing, so there is nothing to put back.
            return {"questions": questions, "rows": [{**{k: r[k] for k in ("id", "at", "by", "outcome", "reason", "ref", "files", "changes", "restores", "error")},
                              "byName": names.get(r["by"]) or r["by"], "note": r.get("note") or "", "made": entry_edit.is_new(r["before"]), "canPutBack": r["outcome"] == "posted" and not entry_edit.is_new(r["before"])} for r in reversed(rows)]}
        finally:
            db.close()
    return await asyncio.to_thread(work)


class PutBackBody(BaseModel):
    rev: int
    versionId: str


@router.post("/{draft_id}/put-back")
async def put_back(draft_id: str, body: PutBackBody, who: dict = Depends(caller)):
    """Fill the draft with the entry as it read BEFORE the picked change. It is
    a new correction like any other: reviewed, given a reason and posted."""
    reach, me = await _reach(who), who["email"]

    def work():
        db = SessionLocal()
        try:
            d = _row(db, draft_id, reach, lock=True)
            _editing(d, me, body.rev)
            rows = _timeline(db, d)
            at = next((i for i, r in enumerate(rows) if r["id"] == body.versionId and r["outcome"] == "posted" and not entry_edit.is_new(r["before"])), None)
            if at is None:
                _no(404, "That change is not in this entry's history.")
            # One change, one step: a post that had to be checked stands twice in
            # the history (check, then posted), and a line is followed through it once.
            steps = {r["draft"] or r["id"]: r["links"] for r in rows[at:] if r["outcome"] in ("posted", "check") and r["links"]}
            chain = list(steps.values())
            try:
                back = entry_edit.clean(d.base, entry_edit.put_back(rows[at]["before"], chain, d.base))
            except entry_edit.DraftError as e:
                _no(409, str(e))
            _draft_in_reach(back, reach)
            d.draft, d.entities = back, _touches(d.base, back)
            if d.kind == "card" and any(ln["removed"] for ln in d.draft["lines"]):
                _no(409, "Intacct does not take a line off a card charge, so this one cannot be put back from Nexus. Change its lines instead.")
            when = entry_edit.us_day(_pacific_day(rows[at]["at"]))
            d.restores, d.reason, d.review_key = body.versionId, f"Put back as it was before the change on {when}.", ""
            d.rev, d.updated_at, d.lock_at = d.rev + 1, _now(), _now()
            db.commit()
            return {"draft": d.draft, "reason": d.reason, "rev": d.rev, "savedAt": d.updated_at, "restores": d.restores}
        finally:
            db.close()
    return await asyncio.to_thread(work)
