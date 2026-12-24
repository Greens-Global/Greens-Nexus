"""Accounting > a journal entry > Edit Entry (Neil, 12/23/2026).

"Make editing an entry feel like the Intacct standard journal entry ... change,
add lines, change amounts, everything, as long as it all remains in balance
and works with Intacct as intended. Absolute accuracy 100%."

The rules are entry_edit.py's (pure). This file reads, keeps and sends:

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
  4. every line, amount, field and line number is compared after it lands.

Who: the people who may push (ama_review.pushers), inside their entity access,
on every entity the entry touches. Amounts, lines, dates and emptied fields
are not posted until assumptions.ENTRY_EDIT_BOOKS is on (for everyone, or for the person testing it).
"""
from __future__ import annotations

import asyncio
import os
import re
import uuid
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

import accounting_assumptions as assumptions
import ama_push_help
import ama_review
import entry_edit
import intacct_client
import models
from bell_checks import accounting as bell_accounting
from database import SessionLocal
from routers import accounting
from routers.accounting import _limit
from routers.accounting_ask import _accounts, _load_settings, _names, _reach, caller
from routers.accounting_ask_review import _closed_through, _get_or_new, _location_parents, _pacific_day, _resolve_threads

router = APIRouter(prefix="/accounting/entry-editor", tags=["accounting"])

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


async def _read(key: str) -> dict:
    """The entry or charge read again by its own Intacct number."""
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
    kinds, parents, closed = await asyncio.gather(_kinds(who), _location_parents(), asyncio.to_thread(_closed))
    return {"kinds": kinds, "parents": parents, "closed_through": closed}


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
            _no(403, "Only a bookkeeper (the Bookkeepers list in AMA Settings) can edit an entry.")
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
        "card": {"account": charge.get("card") or "", "total": sum(entry_edit.signed(x) for x in entry_edit.base_draft(batch)["lines"])} if d.kind == "card" else None,
        "refusals": entry_edit.refusals(batch, facts["closed_through"]), "locks": held, "dateHeld": entry_edit.fixed_date(batch, held),
        "amountsHeld": entry_edit.amounts_held(batch), "closedThrough": facts["closed_through"],
        "entities": {loc: ama_review.entity_of(loc, facts["parents"]) for loc in {ln["location"] for ln in entry_edit.base_draft(batch)["lines"]}},
        "parents": facts["parents"], "live": bool(assumptions.AMA_PUSH_TO_INTACCT), "booksOn": assumptions.entry_books_on(me),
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
    to = date if entry_edit._DAY.match(date or "") else datetime.now(timezone.utc).date().isoformat()
    (rows, every), skip = await asyncio.gather(_vendor_lines(who, vendor, to), _ama_codes(who))
    return entry_edit.habits(rows, vendor=vendor, location=location, side=side, skip_accounts=skip, entry_no=entryNo, every=every)


async def _unusual(who: dict, d_entry_no: str, draft: dict) -> dict:
    """{line id: why it looks odd} for the entry's lines with a vendor. A
    ledger that does not answer says nothing - this is advice, never a guess."""
    lines = [ln for ln in entry_edit.live(draft) if ln["vendor"] and ln["location"] and ln["account"]]
    vendors = list(dict.fromkeys(ln["vendor"] for ln in lines))[:HABIT_VENDORS]
    if not vendors:
        return {}
    to = draft["header"]["date"] if entry_edit._DAY.match(draft["header"]["date"] or "") else datetime.now(timezone.utc).date().isoformat()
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
    batch, facts, unusual = await asyncio.gather(_read(d.entry_key), _facts(who), _unusual(who, d.entry_no, d.draft))
    reach = await _reach(who)
    _must_reach(batch, reach)
    _draft_in_reach(d.draft, reach)
    stale = entry_edit.fingerprint(batch) != d.base_print
    problems = entry_edit.checks(d.base, d.draft, reason=d.reason, books_on=assumptions.entry_books_on(who["email"]), unusual=unusual, **facts)
    if stale:
        problems = [{"code": "stale", "text": "This entry was changed in Intacct after you opened it. Start over from what Intacct has now.", "lines": []}]
    source = entry_edit.source_entity(d.base, d.draft, facts["parents"])[0] if not problems else ""
    update = entry_edit.build_update(d.base, d.draft, ref=d.ref, by=d.name, reason=d.reason, source=source) if not problems else {}
    return {"batch": batch, "problems": problems, "unusual": unusual, "update": update, "source": source, "parents": facts["parents"],
            "key": entry_edit.update_key(batch, update, d.reason) if update else ""}


def _copy(db: Session, d: models.AccountingEntryDraft, me: str) -> SimpleNamespace:
    return SimpleNamespace(id=d.id, entry_key=d.entry_key, entry_id=d.entry_id, entry_no=d.entry_no, entities=d.entities, ref=d.ref, kind=d.kind, base=d.base,
                           base_print=d.base_print, draft=d.draft, reason=d.reason or "", files=list(d.files or []), restores=d.restores or "", rev=d.rev,
                           plan=dict(d.plan or {}), name=_names(db, [me]).get(me) or me)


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
            "booksOn": assumptions.entry_books_on(me), "goodFor": assumptions.AMA_PREVIEW_TTL_MINUTES}


class PostBody(BaseModel):
    rev: int
    key: str


@router.post("/{draft_id}/post")
async def post(draft_id: str, body: PostBody, who: dict = Depends(caller)):
    """Send what the review showed, once, and read it back."""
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
            d.state, d.lock_at, d.plan, d.problem = POSTING, _now(), {"at": _now()}, ""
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
    return await asyncio.shield(task)


async def _run(c: SimpleNamespace, key: str, who: dict, me: str) -> dict:
    res = {"outcome": "", "error": "", "sent": {}, "xml": "", "response": "", "after": {}, "links": {}}
    try:
        plan = await _plan(c, who)
        if plan["problems"] or plan["key"] != key:
            res["outcome"], res["error"] = "held", " ".join(p["text"] for p in plan["problems"]) or "The change is not the one you reviewed. Review it again."
        else:
            res["sent"], res["parents"] = plan["update"], plan["parents"]
            card = c.kind == "card"
            res["xml"] = intacct_client.card_edit_xml(plan["update"]) if card else intacct_client.glbatch_update_xml(plan["update"])
            if not assumptions.AMA_PUSH_TO_INTACCT or c.entry_key.startswith("ledger:"):
                res["outcome"] = "dry_run"
            else:
                await asyncio.to_thread(_note_plan, c.id, {"update": plan["update"], "parents": plan["parents"], "by": me})
                await _send(c, plan, res, card)
    except HTTPException as e:
        res["outcome"], res["error"] = res["outcome"] or ("check" if res["sent"] else "held"), str(e.detail)
    except Exception:   # noqa: BLE001 - whatever happened, the entry must not be left posting
        res["outcome"], res["error"] = "check" if res["sent"] else "held", "Something went wrong in Nexus. " + ("Check the entry in Intacct." if res["sent"] else "Nothing was sent.")
        import logging
        logging.getLogger("nexus.accounting").exception("entry editor post %s", c.id)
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


def _help(res: dict) -> Optional[dict]:
    if not res["error"] or res["outcome"] == "held":
        return None
    if re.search(r"partially editable transaction", res["error"], re.I):
        return {"what": "Intacct has this charge paid or reconciled, so it only lets the account and the memo change here.",
                "fix": "Put the other fields back and post again, or reopen the reconciliation in Intacct first.", "raw": res["error"]}
    if re.search(r"no longer active|only edit active accounts", res["error"], re.I):
        m = re.search(r"Account (\S+) on line", res["error"])
        return {"what": f"{f'Account {m.group(1)}' if m else 'An account'} on this entry is not active in Intacct any more, and Intacct takes no change to the entry while it is there.",
                "fix": "Make the account active in Intacct, or move that line to another account, then post again.", "raw": res["error"]}
    return ama_push_help.explain(res["error"], check=res["outcome"] == "check", row=None, other="")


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
        if out == "posted":
            d.state, d.open_key, d.lock_by, d.lock_at, d.lock_id = POSTED, None, "", "", ""
            _settle_ama(db, c, me, ledger, ama)
        elif out == "check":
            d.state = CHECK
        else:
            d.state, d.plan = EDITING, {}
        db.commit()
        return {"outcome": out, "error": res["error"], "help": _help(res), "version": vid, "state": d.state, "rev": d.rev}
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
    after = await _read(c.entry_key)
    res = {"outcome": "", "error": "", "sent": c.plan.get("update") or {}, "xml": "", "response": "Read again in Intacct.", "after": after, "links": {}}
    if entry_edit.fingerprint(after) == c.base_print:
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
             "before": v.before or {}, "links": v.links or {}, "entities": v.entities or "", "restores": v.restores or "", "error": v.error or "", "draft": v.draft_id}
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
                              "byName": names.get(r["by"]) or r["by"], "canPutBack": r["outcome"] == "posted"} for r in reversed(rows)]}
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
            at = next((i for i, r in enumerate(rows) if r["id"] == body.versionId and r["outcome"] == "posted"), None)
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
