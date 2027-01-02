"""Accounting -> Trackers -> Reclassify Transactions (Neil, 12/18/2026;
Urmi, 12/22/2026: "Bulk Re-Classification on AMA, so the work is done
faster" - e.g. card charges booked to Fuel that are Car Rental).

QuickBooks' Reclassify Transactions in Nexus: pick any GL account, see its
lines for a period, tick many, and give all of them a new account,
department or location at once.

ONE write path. Each ticked line's change is an AccountingAmaLineReview -
the same record, preview and push as AMA's Change This Line
(routers/accounting_ask_review.py): the screen stages the lines here, then
calls AMA's POST /accounting/ask/reviews/preview and /reviews/push, which
edit the ORIGINAL Intacct entries, never an amount or a date, and read
Intacct back to confirm. Nothing is pushed from this file.

Neil's calls (12/18/2026): any GL account; no second approver (a
bookkeeper's own change needs none); at most AMA_PUSH_BATCH_LIMIT lines a
push (the setting, 200 at the most); every bulk change recorded - what, who,
when (accounting_reclass_batches); Controller and up may Undo it or Edit &
Push Again. Nexus has no Controller role: "Controller and up" is the people
AMA lets push (ama_review.pushers - Post To Intacct in Roles & Access).
Opening the screen takes Accounting at Full (Visesh, 12/22/2026); staging,
Undo and Edit take a pusher.

  - GET  /accounting/reclassify/accounts?from&to&entity   every account with
    activity in the period, with its total (debit - credit).
  - GET  /accounting/reclassify/lines?account&from&to&entity&q&offset&limit
    the account's lines (the ledger search, the caller's entity limit).
  - POST /accounting/reclassify/stage   {lines, to}: one change for every
    line, a batch; answers the review ids for AMA's preview.
  - GET  /accounting/reclassify/batches   the history, newest first.
  - GET  /accounting/reclassify/batches/{id}/lines-now   a batch's lines as
    the books hold them now (for Edit & Push Again).
  - POST /accounting/reclassify/batches/{id}/undo   a batch that puts the
    pushed lines back as they were, and withdraws lines not pushed yet.
"""
import asyncio
import re
import uuid
from datetime import datetime, timezone
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel
from sqlalchemy.orm import Session

import accounting_assumptions as assumptions
import ama_card_memos
import ama_review
import models
from auth import require_module_grant
from database import SessionLocal
from routers import accounting
from routers.accounting import _limit
from routers.accounting_ask import _GL, _ISO, _chart, _names, _r2, _reach, _text, caller, line_is_in
from routers.accounting_ask_review import _PARTY, _check_location, _get_or_new

router = APIRouter(prefix="/accounting/reclassify", tags=["Accounting"], dependencies=[Depends(require_module_grant("accounting", "full"))])

MAX_LINES = assumptions.AMA_PUSH_BATCH_MAX      # the most one batch may hold (Neil: 200)
_LINE_PAGE = 500
_UUID = re.compile(r"^[0-9a-fA-F-]{36}$")
_LIVE = (ama_review.PUSHING, ama_review.CHECK)  # mid-push: never restaged
_HISTORY = 100


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _dates(from_: Optional[str], to: Optional[str]) -> tuple[str, str]:
    f, t = _text(from_, 10), _text(to, 10)
    if not (_ISO.match(f) and _ISO.match(t)) or f > t:
        raise HTTPException(status_code=400, detail="Pick the period (from and to dates).")
    return f, t


def _must_push(db: Session, me: str) -> None:
    if not ama_review.may_push(db, me):
        raise HTTPException(status_code=403, detail="Only a bookkeeper (Post To Intacct in Roles & Access) can reclassify lines.")


def _may_push(me: str) -> bool:
    db = SessionLocal()
    try:
        return ama_review.may_push(db, me)
    finally:
        db.close()


# ── Reading ─────────────────────────────────────────────────────────────────
@router.get("/accounts")
async def accounts(from_: Optional[str] = Query(None, alias="from"), to: Optional[str] = None, entity: Optional[str] = None,
                   who: dict = Depends(caller)):
    """Every account with activity in the period on the entities the caller
    reads, with its total - the left of the screen."""
    f, t = _dates(from_, to)
    location, locations = await _limit(who, _text(entity, 40) or None, None)
    data = await accounting._acct_get("/api/internal/reports/buckets", {"from": f, "to": t, "by": "total", "location": location, "locations": locations})
    out = []
    for r in data.get("rows") or []:
        code = str(r.get("account_no") or "").strip()
        debit, credit = _r2(r.get("debit")), _r2(r.get("credit"))
        if not code or (not debit and not credit):
            continue
        out.append({"accountNo": code, "title": str(r.get("title") or ""), "section": str(r.get("section") or ""),
                    "category": str(r.get("category") or ""), "total": _r2(debit - credit)})
    out.sort(key=lambda a: a["accountNo"])
    return {"from": f, "to": t, "accounts": out, "mayPush": await asyncio.to_thread(_may_push, who["email"]),
            "pushLimit": assumptions.AMA_PUSH_BATCH_LIMIT, "maxLines": MAX_LINES,
            "live": bool(assumptions.AMA_PUSH_TO_INTACCT), "editOriginal": assumptions.AMA_RECLASS_MODE == "edit_original"}


def _line_out(r: dict, account: str) -> dict:
    return {
        "id": str(r.get("line_id") or ""), "entryId": str(r.get("entry_id") or ""), "entryNo": str(r.get("entry_no") or ""),
        "date": str(r.get("entry_date") or "")[:10], "journal": str(r.get("journal") or ""),
        "accountNo": str(r.get("gl_code") or account), "accountTitle": str(r.get("account_name") or ""),
        "vendor": str(r.get("vendor_name") or ""), "vendorId": str(r.get("vendor_id") or ""),
        "customer": str(r.get("customer_name") or ""), "description": str(r.get("description") or ""), "memo": str(r.get("memo") or ""),
        "entity": str(r.get("location") or ""), "entityName": str(r.get("location_name") or ""),
        "department": str(r.get("department") or ""), "departmentName": str(r.get("department_name") or ""),
        "amount": _r2(_r2(r.get("debit")) - _r2(r.get("credit"))),
    }


@router.get("/lines")
async def lines(account: str, from_: Optional[str] = Query(None, alias="from"), to: Optional[str] = None, entity: Optional[str] = None,
                q: Optional[str] = None, offset: int = 0, limit: int = 200, who: dict = Depends(caller)):
    """One account's lines in the period, newest first. A statistical line
    holds no money and is left out."""
    acct = _text(account, 40)
    if not _GL.match(acct):
        raise HTTPException(status_code=400, detail="Pick the account.")
    f, t = _dates(from_, to)
    location, locations = await _limit(who, _text(entity, 40) or None, None)
    data = await accounting._acct_get("/api/internal/search", {
        "account": acct, "from": f, "to": t, "location": location, "locations": locations, "q": _text(q, 120) or None,
        "offset": max(0, offset), "limit": max(1, min(limit, _LINE_PAGE))})
    rows = [_line_out(r, acct) for r in data.get("rows") or [] if not r.get("statistical") and r.get("line_id")]
    # Charmi, 12/23/2026: a combined line is its charges here too. `next` = the
    # ledger lines read so far (a split adds rows, never ledger lines).
    named = [{**r, "lineId": r["id"]} for r in rows]
    reading = await ama_card_memos.attach(named)
    shown = [{**r, "id": r["lineId"], "description": r["memo"] or r.get("cardMemo") or r["description"]} if r.get("charge") else r
             for r in await ama_card_memos.split(named)]
    shown = await ama_review.show_pushed_memos(shown)
    return {"from": f, "to": t, "account": acct, "total": int(data.get("total") or len(rows)), "offset": max(0, offset),
            "next": max(0, offset) + len(data.get("rows") or []), "reading": reading, "lines": shown}


# ── Staging ─────────────────────────────────────────────────────────────────
class LinePick(BaseModel):
    id: str                                   # the ledger line id
    entryId: str
    entryNo: Optional[str] = ""
    accountNo: str
    accountTitle: Optional[str] = ""
    date: Optional[str] = ""
    amount: Optional[float] = 0.0
    description: Optional[str] = ""
    vendor: Optional[str] = ""
    entity: str
    department: Optional[str] = ""


class Target(BaseModel):
    account: Optional[str] = ""               # '' = the account stays
    accountTitle: Optional[str] = ""
    department: Optional[dict] = None         # {id, name}
    location: Optional[dict] = None           # {id, name}
    # Neil, 12/23/2026 ("without all dimensions it has no value"): every
    # field AMA's push changes on a line (ama_review.LINE_FIELDS) and the memo.
    vendor: Optional[dict] = None
    customer: Optional[dict] = None
    employee: Optional[dict] = None
    project: Optional[dict] = None
    item: Optional[dict] = None
    memo: Optional[str] = ""                  # '' = the memo stays


class StageBody(BaseModel):
    lines: list[LinePick]
    to: Target
    editOf: Optional[str] = ""                # Edit & Push Again: the batch it changes


def _pick(v: Optional[dict], what: str) -> Optional[dict]:
    if not v:
        return None
    pid = _text(str(v.get("id") or ""), 40)
    if not pid:
        return None
    if not _PARTY.match(pid):
        raise HTTPException(status_code=400, detail=f"Pick the {what}.")
    return {"id": pid, "name": _text(str(v.get("name") or ""), 200)}


def _clean_line(p: LinePick) -> dict:
    lid, eid = _text(p.id, 80), _text(p.entryId, 80)
    if not lid or not _UUID.match(eid):
        raise HTTPException(status_code=400, detail="A picked line has no ledger entry. Read the lines again.")
    day = _text(p.date, 10)
    if day and not _ISO.match(day):
        raise HTTPException(status_code=400, detail="A picked line's date must be a date (YYYY-MM-DD).")
    if ama_review.is_detail(lid):
        raise HTTPException(status_code=409, detail=f"Entry {p.entryNo or '?'}: {ama_review.DETAIL_WHY}")
    acct = _text(p.accountNo, 40)
    if not _GL.match(acct):
        raise HTTPException(status_code=400, detail="A picked line has no account.")
    entity = _text(p.entity, 40)
    if not entity:
        raise HTTPException(status_code=400, detail="A picked line has no entity.")
    amount = _r2(p.amount)
    if not amount:
        raise HTTPException(status_code=400, detail=f"Entry {p.entryNo or '?'}: the line has no amount to reclassify.")
    return {"line_ref": ama_review.line_ref(lid, _text(p.entryNo, 80), acct, amount, day), "entity_code": entity, "entry_id": eid,
            "entry_no": _text(p.entryNo, 80), "line_id": lid, "account_no": acct, "account_title": _text(p.accountTitle, 200),
            "entry_date": day, "amount": amount, "description": _text(p.description, 1000), "department_id": _text(p.department, 40),
            "_vendor": _text(p.vendor, 200)}


async def _target(who: dict, to: Target) -> tuple[str, str, dict]:
    """The new account (with the ledger's title) and the field picks, checked."""
    acct = _text(to.account, 40)
    title = _text(to.accountTitle, 200) if acct else ""
    if acct:
        if not _GL.match(acct):
            raise HTTPException(status_code=400, detail="Pick the account.")
        try:
            chart = {a["code"]: a["title"] for a in await _chart(who)}
        except HTTPException:
            chart = None   # the ledger is not answering: the preview reads Intacct before anything goes
        if chart is not None:
            if acct not in chart:
                raise HTTPException(status_code=400, detail=f"{acct} is not an account on the ledger.")
            title = chart[acct] or title
    picks = {}
    for k in ama_review.LINE_FIELDS:
        v = _pick(getattr(to, k, None), ama_review.LINE_FIELDS[k][1].lower())
        if v:
            picks[k] = v
    memo = _text(to.memo, 1000)
    if not acct and not picks and not memo:
        raise HTTPException(status_code=400, detail="Pick a new account, a field or a memo.")
    return acct, title, picks, memo


def _words(acct: str, title: str, picks: dict) -> str:
    """The change in words. `picks` may carry the memo under "memo" (a batch's
    changes keep it there)."""
    bits = [f"account {acct}{(' ' + title) if title else ''}" if acct else ""]
    for k, v in picks.items():
        if k == "memo":
            bits.append("memo as before" if v.get("id") == "(as before)" else f'memo "{v.get("name") or ""}"')
        elif k in ama_review.LINE_FIELDS:
            bits.append(f"{ama_review.LINE_FIELDS[k][1].lower()} {v['id']}{(' ' + v['name']) if v.get('name') else ''}")
    return ", ".join(b for b in bits if b)


def _stage_rows(db: Session, me: str, staged: list[tuple], now: str, note: str, undo_of: str = "") -> list[models.AccountingAmaLineReview]:
    """Each line's change on its AMA review: Awaiting Bookkeeper, theirs to
    push (a bookkeeper's own change needs no approval, so nobody is belled).
    `staged` = [(line fields, new account, its title, field picks[, new memo])].
    Push Reclasses' Undo and Edit (accounting_ask_review) stage here too;
    `undo_of` names the push-log row an Undo puts back."""
    out, busy = [], []
    for fields, acct, title, picks, *rest in staged:
        memo = rest[0] if rest else ""
        fields = {k: v for k, v in fields.items() if not k.startswith("_")}
        r = _get_or_new(db, fields)
        if (r.reclass_status or "") in _LIVE:
            busy.append(f"Entry {r.entry_no or fields['entry_no']}")
            continue
        # The line as the books hold it now (a line pushed before has moved).
        for k, v in fields.items():
            setattr(r, k, v)
        r.to_account, r.to_account_title = acct, title
        r.party_kind, r.party_id, r.party_name = "", "", ""
        r.reclass_memo, r.new_memo = "", memo
        r.field_changes = picks
        r.undo_of = undo_of
        # Always a new reference: a batch that held this line before sees it
        # as changed again later, never as its own.
        r.reclass_ref = ama_review.new_reclass_ref()
        r.reclass_status, r.proposed_by, r.proposed_at, r.review_note = ama_review.AWAITING, me, now, ""
        r.approved_by, r.approved_at, r.push_mode, r.intacct_ref, r.push_error = "", "", "", "", ""
        r.updated_at = now
        ama_review.log(r, me, f"{note}: {', '.join(x for x in (_words(acct, title, picks), 'memo changed' if memo else '') if x)}", now)
        out.append(r)
    if busy:
        raise HTTPException(status_code=409, detail=f"{', '.join(busy[:5])}{' and more' if len(busy) > 5 else ''} {'is' if len(busy) == 1 else 'are'} being pushed right now. Wait for it to finish.")
    return out


def _batch_line(fields: dict, r: models.AccountingAmaLineReview) -> dict:
    return {"reviewId": r.id, "reclassRef": r.reclass_ref, "lineId": fields["line_id"], "entryId": fields["entry_id"], "entryNo": fields["entry_no"],
            "date": fields["entry_date"], "amount": fields["amount"], "description": fields["description"], "vendor": fields.get("_vendor", ""),
            "entity": fields["entity_code"], "department": fields["department_id"], "account": fields["account_no"], "accountTitle": fields["account_title"]}


def _new_batch(db: Session, me: str, now: str, staged: list, rows: list, acct: str, title: str, picks: dict, **kw) -> models.AccountingReclassBatch:
    first = staged[0][0]
    froms = {f["account_no"] for f, *_ in staged}
    b = models.AccountingReclassBatch(
        id=str(uuid.uuid4()), ref="B-" + uuid.uuid4().hex[:8].upper(), created_by=me, created_at=now,
        from_account=first["account_no"] if len(froms) == 1 else "", from_title=first["account_title"] if len(froms) == 1 else "",
        to_account=acct, to_title=title, changes=picks, lines=[_batch_line(f, r) for (f, *_), r in zip(staged, rows)],
        line_count=len(rows), total=_r2(sum(f["amount"] for f, *_ in staged)),
        entities=",".join(sorted({f["entity_code"] for f, *_ in staged})), **kw)
    db.add(b)
    return b


@router.post("/stage")
async def stage(body: StageBody, who: dict = Depends(caller)):
    """Give every picked line the same change. Answers the batch and the
    review ids to preview (AMA's /reviews/preview, then /reviews/push)."""
    if not body.lines:
        raise HTTPException(status_code=400, detail="Tick the lines to reclassify.")
    if len(body.lines) > MAX_LINES:
        raise HTTPException(status_code=400, detail=f"At most {MAX_LINES} lines at a time.")
    picked = [_clean_line(p) for p in body.lines]
    if len({f["line_ref"] for f in picked}) != len(picked):
        raise HTTPException(status_code=400, detail="A line was picked twice.")
    for code in sorted({f["entity_code"] for f in picked}):
        await _limit(who, code, None)                 # 403 outside the caller's entity access
    gate = asyncio.Semaphore(6)

    async def theirs(f):                              # ... and the ledger has the line there
        async with gate:
            await line_is_in(who, f["entity_code"], f["entry_id"], f["line_id"], f["account_no"])
    await asyncio.gather(*(theirs(f) for f in picked))
    acct, title, picks, memo = await _target(who, body.to)
    if "location" in picks:
        name = dict(picks["location"])
        await _check_location(who, name, "")          # an entity the caller reads; its name is the ledger's
        picks["location"] = name
        same = [f["entry_no"] for f in picked if f["entity_code"] == name["id"]]
        if same:
            raise HTTPException(status_code=400, detail=f"Entry {same[0]} is already in location {name['id']}. Untick it or pick another location.")
    if acct:
        same = [f["entry_no"] for f in picked if f["account_no"] == acct]
        if same:
            raise HTTPException(status_code=400, detail=f"Entry {same[0]} is already on {acct}. Untick it or pick another account.")
    me = who["email"]
    edit_of = _text(body.editOf, 40)
    reach = await _reach(who)

    def work():
        db = SessionLocal()
        try:
            _must_push(db, me)
            if edit_of:
                _batch_or_404(db, edit_of, reach)
            now = _now()
            staged = [(f, acct, title, picks, memo) for f in picked]
            rows = _stage_rows(db, me, staged, now, "Reclassify")
            kept = {**picks, **({"memo": {"id": "", "name": memo}} if memo else {})}
            b = _new_batch(db, me, now, staged, rows, acct, title, kept, edit_of=edit_of)
            for r in rows:
                ama_review.log(r, me, f"In batch {b.ref}", now)
            db.commit()
            return {"batch": _batch_out(db, b, {r.id: r for r in rows}), "reviewIds": [r.id for r in rows],
                    "pushLimit": assumptions.AMA_PUSH_BATCH_LIMIT}
        finally:
            db.close()
    return await asyncio.to_thread(work)


# ── The history ─────────────────────────────────────────────────────────────
def _reaches(b: models.AccountingReclassBatch, reach: Optional[set]) -> bool:
    return reach is None or all(e in reach for e in (b.entities or "").split(",") if e)


def _batch_or_404(db: Session, batch_id: str, reach: Optional[set], lock: bool = False) -> models.AccountingReclassBatch:
    q = db.query(models.AccountingReclassBatch).filter(models.AccountingReclassBatch.id == batch_id)
    b = (q.with_for_update() if lock else q).first()
    if b is None or not _reaches(b, reach):
        raise HTTPException(status_code=404, detail="That reclassify batch is not there.")
    return b


def _line_states(b: models.AccountingReclassBatch, reviews: dict) -> list[str]:
    """Each line's state in THIS batch: a line changed again later (another
    batch, Change This Line) has moved on and is 'later'."""
    out = []
    for ln in b.lines or []:
        r = reviews.get(ln.get("reviewId"))
        if r is None or (r.reclass_ref or "") != ln.get("reclassRef"):
            out.append("later")
        else:
            out.append({ama_review.PUSHED: "pushed", ama_review.AWAITING: "waiting", ama_review.CHECK: "check",
                        ama_review.PUSHING: "pushing"}.get(r.reclass_status or "", "withdrawn"))
    return out


def _state_words(states: list[str]) -> str:
    n = len(states)
    c = {k: states.count(k) for k in ("pushed", "waiting", "check", "pushing", "withdrawn", "later")}
    if n and c["pushed"] == n:
        return "Pushed - confirmed in Intacct"
    if n and c["waiting"] == n:
        return "Waiting to push"
    if n and c["withdrawn"] == n:
        return "Withdrawn - nothing was pushed"
    parts = [f"{c['pushed']} pushed" if c["pushed"] else "", f"{c['waiting']} waiting" if c["waiting"] else "",
             f"{c['check']} to check in Intacct" if c["check"] else "", f"{c['pushing']} pushing" if c["pushing"] else "",
             f"{c['withdrawn']} withdrawn" if c["withdrawn"] else "", f"{c['later']} changed again later" if c["later"] else ""]
    return ", ".join(p for p in parts if p)


def _batch_out(db: Session, b: models.AccountingReclassBatch, reviews: dict, names: Optional[dict] = None, undone_by: Optional[dict] = None) -> dict:
    states = _line_states(b, reviews)
    names = names if names is not None else _names(db, [b.created_by])
    change = _words(b.to_account, b.to_title, dict(b.changes or {}))
    frm = f"{b.from_account} {b.from_title}".strip() if b.from_account else "several accounts"
    return {"id": b.id, "ref": b.ref, "by": names.get(b.created_by) or b.created_by, "byEmail": b.created_by, "at": b.created_at,
            "fromAccount": b.from_account, "fromTitle": b.from_title, "toAccount": b.to_account, "toTitle": b.to_title,
            "changes": dict(b.changes or {}), "change": f"{frm}: {change}" if change else frm, "count": b.line_count, "total": _r2(b.total),
            "state": _state_words(states), "counts": {k: states.count(k) for k in set(states)},
            "waitingIds": [ln["reviewId"] for ln, s in zip(b.lines or [], states) if s == "waiting"],
            "undoOf": b.undo_of or "", "editOf": b.edit_of or "", "undoneBy": undone_by,
            "lines": [{**{k: ln.get(k) for k in ("entryNo", "date", "amount", "vendor", "description", "entity", "department", "account", "accountTitle")}, "state": s}
                      for ln, s in zip(b.lines or [], states)]}


def _reviews_for(db: Session, batches: list) -> dict:
    ids = {ln.get("reviewId") for b in batches for ln in (b.lines or []) if ln.get("reviewId")}
    if not ids:
        return {}
    return {r.id: r for r in db.query(models.AccountingAmaLineReview).filter(models.AccountingAmaLineReview.id.in_(ids)).all()}


@router.get("/batches")
async def batches(who: dict = Depends(caller)):
    """Every reclassify batch the caller reaches (all its entities), newest
    first; whether the caller may Undo / Edit (`mayPush`)."""
    reach = await _reach(who)
    me = who["email"]

    def work():
        db = SessionLocal()
        try:
            rows = [b for b in db.query(models.AccountingReclassBatch).order_by(models.AccountingReclassBatch.created_at.desc()).limit(_HISTORY * 2).all()
                    if _reaches(b, reach)][:_HISTORY]
            reviews = _reviews_for(db, rows)
            names = _names(db, [b.created_by for b in rows])
            undos = {b.undo_of: b for b in rows if b.undo_of}
            out = []
            for b in rows:
                u = undos.get(b.id)
                undone = {"ref": u.ref, "by": names.get(u.created_by) or u.created_by, "at": u.created_at, "state": _state_words(_line_states(u, reviews))} if u else None
                out.append(_batch_out(db, b, reviews, names, undone))
            return {"batches": out, "mayPush": ama_review.may_push(db, me), "pushLimit": assumptions.AMA_PUSH_BATCH_LIMIT}
        finally:
            db.close()
    return await asyncio.to_thread(work)


_lid = ama_review.ledger_line_id


async def _lines_now(b: models.AccountingReclassBatch, reviews: dict) -> list[tuple[dict, dict]]:
    """The batch's PUSHED lines as the books hold them now: (batch line, the
    line read from its entry). Found by its line id, else - a push can give
    the line a new id - the one line on the entry in the batch's new account
    (or the old one) with the same amount. A line not found is left out and
    named by the caller."""
    out = []
    for ln, s in zip(b.lines or [], _line_states(b, reviews)):
        if s != "pushed":
            continue
        if ama_review.charge_no(ln["lineId"]):
            out.append((ln, ama_review.charge_now(ln["lineId"], b.to_account or ln["account"], ln["amount"], ln["entity"], ln["department"], b.changes)))
            continue
        try:
            data = await accounting._acct_get("/api/internal/entry", {"id": ln["entryId"]})
        except HTTPException:
            out.append((ln, {}))
            continue
        hit = ama_review.line_now(data.get("lines") or [], ln["lineId"], b.to_account or ln["account"], ln["amount"])
        out.append((ln, hit or {}))
    return out


def _now_line(ln: dict, hit: dict) -> dict:
    return {"id": _lid(hit), "entryId": ln["entryId"], "entryNo": ln["entryNo"], "date": ln["date"],
            "accountNo": str(hit.get("gl_code") or ""), "accountTitle": str(hit.get("account_name") or ""),
            "vendor": ln.get("vendor", ""), "description": str(hit.get("description") or ln.get("description") or ""), "memo": "",
            "entity": str(hit.get("location") or ""), "entityName": str(hit.get("location_name") or ""),
            "department": str(hit.get("department") or ""), "departmentName": str(hit.get("department_name") or ""),
            "amount": _r2(_r2(hit.get("debit")) - _r2(hit.get("credit")))}


def _load_batch(batch_id: str, reach: Optional[set], me: str) -> tuple[models.AccountingReclassBatch, dict]:
    db = SessionLocal()
    try:
        _must_push(db, me)
        b = _batch_or_404(db, batch_id, reach)
        reviews = _reviews_for(db, [b])
        db.expunge_all()
        return b, reviews
    finally:
        db.close()


@router.get("/batches/{batch_id}/lines-now")
async def lines_now(batch_id: str, who: dict = Depends(caller)):
    """Edit & Push Again: the batch's pushed lines as the books hold them
    now, to tick and change again (a new batch, `editOf`)."""
    b, reviews = await asyncio.to_thread(_load_batch, batch_id, await _reach(who), who["email"])
    found = await _lines_now(b, reviews)
    return {"batch": {"id": b.id, "ref": b.ref, "toAccount": b.to_account, "toTitle": b.to_title, "changes": dict(b.changes or {}), "undoOf": b.undo_of or ""},
            "lines": [_now_line(ln, hit) for ln, hit in found if hit],
            "missing": [ln["entryNo"] for ln, hit in found if not hit]}


def _befores_of(review_ids: list[str]) -> dict:
    """{review id: {kind: (value before, its name)}} from the newest push
    that edited each line in Intacct - the preview it pushed showed both."""
    from routers.accounting_ask_review import _history_rows
    want = set(review_ids)
    if not want:
        return {}
    db = SessionLocal()
    try:
        logs = (db.query(models.AccountingAmaPushLog).filter(models.AccountingAmaPushLog.outcome == "edited", models.AccountingAmaPushLog.mode == "live")
                .order_by(models.AccountingAmaPushLog.at.desc()).limit(5000).all())
        logs = [x for x in logs if want & set(x.review_ids or [])]
        out: dict = {}
        for row in _history_rows(db, logs, None):
            for ln in row["lines"]:
                rid = ln.get("reviewId")
                if rid in want and rid not in out:
                    out[rid] = {c["kind"]: (c["before"], c.get("beforeName") or "") for c in ln["changes"]}
        return out
    finally:
        db.close()


@router.post("/batches/{batch_id}/undo")
async def undo(batch_id: str, who: dict = Depends(caller)):
    """Put a batch back: its pushed lines get a new batch that changes back
    exactly the fields it changed (account, department, location) to what
    the line held before - previewed and pushed like any other - and its
    lines not pushed yet are withdrawn. A line changed again since is left
    alone and named."""
    reach = await _reach(who)
    me = who["email"]
    b, reviews = await asyncio.to_thread(_load_batch, batch_id, reach, me)
    if b.undo_of:
        raise HTTPException(status_code=400, detail="This batch is itself an Undo. Reclassify the lines again instead.")
    found = await _lines_now(b, reviews)
    missing = [ln["entryNo"] for ln, hit in found if not hit]
    if missing:
        raise HTTPException(status_code=409, detail=(
            f"Entr{'y' if len(missing) == 1 else 'ies'} {', '.join(missing[:5])}{' and more' if len(missing) > 5 else ''} could not be found in the books as "
            "pushed - the books may not have caught up with Intacct yet. Try again in a few minutes, or put them back in Intacct."))
    changes = dict(b.changes or {})
    # Vendor, customer, employee, project, item and the memo (12/23/2026):
    # what the line held before is the push's own preview (the push log), as
    # Push History's Undo reads it. A field empty before cannot be emptied.
    others = [k for k in changes if k not in ("department", "location")]
    befores = await asyncio.to_thread(_befores_of, [ln["reviewId"] for ln, _ in found]) if others else {}
    staged, empty = [], []
    for ln, hit in found:
        now_line = _now_line(ln, hit)
        f = _clean_line(LinePick(id=now_line["id"], entryId=ln["entryId"], entryNo=ln["entryNo"], accountNo=now_line["accountNo"],
                                 accountTitle=now_line["accountTitle"], date=ln["date"], amount=now_line["amount"],
                                 description=now_line["description"], vendor=ln.get("vendor", ""), entity=now_line["entity"],
                                 department=now_line["department"]))
        acct = ln["account"] if b.to_account else ""
        picks = {}
        for k, before in (("department", ln.get("department")), ("location", ln.get("entity"))):
            if k in changes and before:
                picks[k] = {"id": before, "name": ""}
            elif k in changes:
                empty.append(f"{ama_review.LINE_FIELDS[k][1]} on entry {ln['entryNo']}")
        memo = ""
        had = befores.get(ln["reviewId"], {})
        for k in others:
            before = had.get(k)
            if not before or not before[0]:
                empty.append(f"{'Memo' if k == 'memo' else ama_review.LINE_FIELDS[k][1]} on entry {ln['entryNo']}")
            elif k == "memo":
                memo = before[0][:1000]
            else:
                picks[k] = {"id": before[0], "name": before[1]}
        staged.append((f, acct, ln.get("accountTitle", "") if acct else "", picks, memo))
    if empty:
        raise HTTPException(status_code=409, detail=(
            f"{'; '.join(empty[:5])}{' and more' if len(empty) > 5 else ''} {'was' if len(empty) == 1 else 'were'} empty before this batch "
            "or Nexus has no record of it, and a push cannot empty a field. Put it back in Intacct."))

    def work():
        db = SessionLocal()
        try:
            _must_push(db, me)
            orig = _batch_or_404(db, batch_id, reach, lock=True)
            if db.query(models.AccountingReclassBatch).filter(models.AccountingReclassBatch.undo_of == orig.id).first():
                raise HTTPException(status_code=409, detail="This batch already has an Undo. Open the history to push it.")
            now = _now()
            withdrawn = 0
            current = _reviews_for(db, [orig])
            for ln, s in zip(orig.lines or [], _line_states(orig, current)):
                if s == "waiting":
                    r = current[ln["reviewId"]]
                    r.reclass_status, r.updated_at = "", now
                    ama_review.log(r, me, f"Withdrawn by Undo of {orig.ref}", now)
                    withdrawn += 1
            rows = _stage_rows(db, me, staged, now, f"Undo of {orig.ref}") if staged else []
            u = None
            if rows:
                # The history reads "account (as before)": each line goes back to its own.
                u = _new_batch(db, me, now, staged, rows, "(as before)" if b.to_account else "", "",
                               {k: {"id": "(as before)", "name": ""} for k in changes}, undo_of=orig.id)
            if not rows and not withdrawn:
                raise HTTPException(status_code=400, detail="Nothing in this batch to put back: its lines were changed again since, or never pushed.")
            db.commit()
            return {"batch": _batch_out(db, u, {r.id: r for r in rows}) if u else None, "reviewIds": [r.id for r in rows],
                    "withdrawn": withdrawn, "pushLimit": assumptions.AMA_PUSH_BATCH_LIMIT}
        finally:
            db.close()
    return await asyncio.to_thread(work)
