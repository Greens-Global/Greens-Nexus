"""Accounting -> Reporting -> AMA: the other side of each line, Notes, and the
GL reclass a bookkeeper approves and pushes (Charmi, Oct 22 call, change
request 13). The model and the rules are in ama_review.py; the defaults
still to be confirmed are in accounting_assumptions.py.

  - GET  /accounting/ask/offsets?entries=<entry uuids>  the other side of the
    entries on screen (each entry read from the ledger through the same proxy
    and entity limit as every Accounting read).
  - GET  /accounting/ask/gl-accounts  the chart for the GL picker (any viewer).
  - PUT  /accounting/ask/lines/note  Notes on one line.
  - PUT  /accounting/ask/lines/answer-by  Who Should Answer one line (Neil,
    12/21/2026): a person with AMA access, or nobody. Nexus only, never sent
    to Intacct; the person gets ONE bell per assigner, rewritten in place.
  - POST /accounting/ask/lines/reclass  pick the GL (and a vendor or
    customer): a pending reclass, Awaiting Bookkeeper. Anyone who reaches the
    entity proposes; from then on only a bookkeeper edits it.
  - POST /accounting/ask/reviews/{id}/send-back  a bookkeeper returns it.
  - POST /accounting/ask/reviews/preview  a bookkeeper sees exactly what a
    push of up to AMA_PUSH_BATCH_LIMIT lines would change on the ORIGINAL
    Intacct entries (Neil, 23 Oct: "The push should edit the original").
  - POST /accounting/ask/reviews/push  {previewId, ids}: the guarded push of
    that preview - edits the original entry in Intacct when
    AMA_PUSH_TO_INTACCT is on (intacct_client.update_gl_batch, read back to
    confirm), else logs what it would send. The approver and the time are
    kept, any question on the line is resolved and the line shows Resolved.
    POST /reviews/{id}/push is the same for one line ('new_entry' mode: the
    older NEW reclass entry, or recorded for the GL import file).
  - GET  /accounting/ask/push-log  the append-only push log (bookkeepers).
  - GET  /accounting/ask/reviews/export.csv  reclasses recorded for import in
    'new_entry' mode, as an Intacct GL import file (bookkeepers).

Notifications here only (CLAUDE.md), one per reclass per person, updated in
place: the bookkeepers when one is waiting, the proposer when it is sent
back or pushed.
"""
import asyncio
import logging
import os
import json
import re
import uuid
from datetime import datetime, timedelta, timezone
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import Response
from pydantic import BaseModel
from sqlalchemy import func, or_
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

import accounting_assumptions as assumptions
import acct_store
import ama_push_help
import ama_push_queue
import ama_review
import bell_settle
import intacct_client
import intacct_gl
import models
from auth import _LEVELS, _MODULE_LEVEL_RANK, _module_level, company_of, level_for, require_module_grant
from database import SessionLocal
from routers import accounting
from routers.accounting import _limit
from bell_checks import accounting as bell_accounting
from routers.accounting_ask import (_EMAIL, _GL, _ISO, NOTIFY_TYPE, _accounts, _chart, _load_settings, _names,
                                    _reach, _reach_fn, _r2, _short, _text, OUTSIDE, caller, line_is_in)

log = logging.getLogger(__name__)
router = APIRouter(prefix="/accounting/ask", tags=["Accounting"], dependencies=[Depends(require_module_grant("accounting", "viewer"))])

_UUID = re.compile(r"^[0-9a-fA-F-]{36}$")
# An Intacct record ID as picked (a vendor, an item, a department...). Intacct's
# own IDs carry more than letters and digits - its "Ask my Accountant" item is
# "?" (Vinod, 12/17/2026: "Even after entered the Item, it is showing Pick the
# Item"). Every ID is XML-escaped on its way to Intacct; only control
# characters and angle brackets are refused here.
_PARTY = re.compile(r"^[^\x00-\x1f\x7f<>]{1,40}$")
_READS = 6            # entry reads in flight at once
NOTIFY_ACTION = json.dumps({"view": "accounting", "sub": "ama", "label": "Open AMA"})


def reclass_action(r: models.AccountingAmaLineReview) -> str:
    """Where a reclass bell (and its Approvals row) goes: the AMA tab, opening
    that line's Change This Line (12/15/2026 - without the id the bell read
    its refId as a question's and showed "Question not found")."""
    return json.dumps({"view": "accounting", "sub": "ama", "label": "Open AMA", "amaReclassId": r.id,
                       "amaReclassDate": (r.entry_date or "")[:10]})


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


# ── The other side ──────────────────────────────────────────────────────────
async def _ama_codes(who: dict) -> set:
    settings = await asyncio.to_thread(_load_settings)
    return set(settings["accounts"]) or {a["code"] for a in (await _accounts(who, []))[0]}


@router.get("/offsets")
async def offsets(entries: str = Query(""), who: dict = Depends(caller)):
    """{offsets: {entryId: {offsets: [...], hidden}}, errors: {entryId: why}}
    for up to AMA_OFFSET_BATCH_MAX entries. An entry that cannot be read
    answers in `errors`, never a 500 for the rest."""
    ids = list(dict.fromkeys(x.strip() for x in (entries or "").split(",") if x.strip()))
    if len(ids) > assumptions.AMA_OFFSET_BATCH_MAX:
        raise HTTPException(status_code=400, detail=f"Ask for at most {assumptions.AMA_OFFSET_BATCH_MAX} entries at a time.")
    if any(not _UUID.match(i) for i in ids):
        raise HTTPException(status_code=400, detail="entries must be entry ids.")
    if not ids:
        return {"offsets": {}, "errors": {}}
    ama_codes = await _ama_codes(who)
    reach = await _reach(who)
    sem = asyncio.Semaphore(_READS)
    out, errors = {}, {}

    async def one(eid: str):
        async with sem:
            try:
                data = await accounting._acct_get("/api/internal/entry", {"id": eid})
            except HTTPException as e:
                errors[eid] = str(e.detail)
                return
        lines = data.get("lines") or []
        # An entry none of whose lines the caller reaches is not theirs to see.
        if reach is not None and not any((ln.get("location") or "") in reach for ln in lines):
            errors[eid] = "Outside your accounting access."
            return
        out[eid] = ama_review.entry_offsets(lines, ama_codes, reach)
    await asyncio.gather(*[one(i) for i in ids])
    return {"offsets": out, "errors": errors}


@router.get("/gl-accounts")
async def gl_accounts(who: dict = Depends(caller)):
    """The GL picker's list: every account on the ledger the caller reads,
    the AMA accounts left out (a reclass moves a line OFF them)."""
    ama_codes = await _ama_codes(who)
    return {"accounts": [a for a in await _chart(who) if a["code"] not in ama_codes]}


# ── Bodies ──────────────────────────────────────────────────────────────────
class LineBody(BaseModel):
    entityCode: str
    entryId: Optional[str] = ""
    entryNo: Optional[str] = ""
    lineId: Optional[str] = ""
    accountNo: Optional[str] = ""
    accountTitle: Optional[str] = ""
    date: Optional[str] = ""
    amount: Optional[float] = 0.0
    description: Optional[str] = ""
    departmentId: Optional[str] = ""


class NoteBody(LineBody):
    note: Optional[str] = ""


class AnswerByBody(LineBody):
    person: Optional[str] = ""             # a work email; '' = nobody yet


class ReclassBody(LineBody):
    toAccount: Optional[str] = ""          # '' = keep the account (a memo change alone)
    toAccountTitle: Optional[str] = ""
    partyKind: Optional[str] = ""          # '' | vendor | customer
    partyId: Optional[str] = ""
    partyName: Optional[str] = ""
    memo: Optional[str] = ""               # the NEW reclass entry's memo ('new_entry' mode only)
    newMemo: Optional[str] = ""            # the line's memo as it should read in Intacct ('' = as it is)
    fields: Optional[dict] = None          # {kind: {id, name}} for ama_review.LINE_FIELDS - the line's other fields to set


class SendBackBody(BaseModel):
    note: Optional[str] = ""


def _line_fields(b: LineBody) -> dict:
    entity = _text(b.entityCode, 40)
    if not entity:
        raise HTTPException(status_code=400, detail="The line has no entity.")
    day = _text(b.date, 10)
    if day and not _ISO.match(day):
        raise HTTPException(status_code=400, detail="The line's date must be a date (YYYY-MM-DD).")
    amount = _r2(b.amount)
    return {
        "line_ref": ama_review.line_ref(_text(b.lineId, 80), _text(b.entryNo, 80), _text(b.accountNo, 40), amount, day),
        "entity_code": entity, "entry_id": _text(b.entryId, 80), "entry_no": _text(b.entryNo, 80), "line_id": _text(b.lineId, 80),
        "account_no": _text(b.accountNo, 40), "account_title": _text(b.accountTitle, 200), "entry_date": day, "amount": amount,
        "description": _text(b.description, 1000), "department_id": _text(b.departmentId, 40),
    }


def _get_or_new(db: Session, fields: dict, lock: bool = True) -> models.AccountingAmaLineReview:
    q = db.query(models.AccountingAmaLineReview).filter(models.AccountingAmaLineReview.line_ref == fields["line_ref"])
    r = (q.with_for_update() if lock else q).first()
    if r is None:
        r = models.AccountingAmaLineReview(id=str(uuid.uuid4()), history=[], reclass_status="", note="", **fields)
        db.add(r)
    return r


async def _on_their_line(who: dict, fields: dict) -> Optional[set]:
    """403 unless the line is in an entity the caller reaches: the one sent, and
    the one the ledger has it in. Answers their reach, for the row kept on it."""
    await _limit(who, fields["entity_code"], None)
    await line_is_in(who, fields["entity_code"], fields["entry_id"], fields["line_id"], fields["account_no"])
    return await _reach(who)


def _kept_or_new(db: Session, fields: dict, reach: Optional[set]) -> models.AccountingAmaLineReview:
    """_get_or_new, and a row already kept on the line has to be theirs too."""
    r = _get_or_new(db, fields)
    if reach is not None and (r.entity_code or "") not in reach:
        raise HTTPException(status_code=403, detail=OUTSIDE)
    return r


def _commit(db: Session) -> None:
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        raise HTTPException(status_code=409, detail="Someone saved this line at the same moment. Reload and try again.")


def _detail(db: Session, r: models.AccountingAmaLineReview) -> dict:
    return ama_review.review_out(r, _names(db, ama_review.review_names(r)), ama_review.pushers(db))


def _get_review(db: Session, review_id: str, reach: Optional[set], lock: bool = False) -> models.AccountingAmaLineReview:
    q = db.query(models.AccountingAmaLineReview).filter(models.AccountingAmaLineReview.id == review_id)
    r = (q.with_for_update() if lock else q).first()
    if not r or (reach is not None and (r.entity_code or "") not in reach):
        raise HTTPException(status_code=404, detail="Reclass not found.")
    return r


def _label(r: models.AccountingAmaLineReview) -> str:
    parts = [f"Entry {r.entry_no}" if r.entry_no else "", f"${abs(_r2(r.amount)):z,.2f}" if r.amount else ""]
    return " · ".join(p for p in parts if p) or "a ledger line"


def _notify(db: Session, r: models.AccountingAmaLineReview, recipient: str, title: str, body: str, by: str) -> None:
    """One bell per reclass per person, updated in place (CLAUDE.md)."""
    recipient = (recipient or "").lower()
    if not recipient or recipient == (by or "").lower():
        return
    row = (db.query(models.NexusNotification)
           .filter(models.NexusNotification.type == NOTIFY_TYPE, models.NexusNotification.ref_id == r.id,
                   models.NexusNotification.recipient == recipient)
           .with_for_update().first())
    now = _now()
    if row:
        row.title, row.body, row.requested_by, row.created_at = title, body, by, now
        row.read_by, row.closed_by, row.actioned, row.action = "", "", False, reclass_action(r)
        return
    db.add(models.NexusNotification(
        id=str(uuid.uuid4()), type=NOTIFY_TYPE, recipient=recipient, title=title, body=body, ref_id=r.id,
        item_name=_label(r), requested_by=by, action=reclass_action(r), actioned=False, read_by="",
        company=company_of(recipient, db), created_at=now,
    ))


def _resolve_threads(db: Session, r: models.AccountingAmaLineReview, by: str, text: str, now: str) -> None:
    """A pushed reclass answers any open question on the same line."""
    q = db.query(models.AccountingAmaThread).filter(models.AccountingAmaThread.status != "Resolved")
    q = q.filter(models.AccountingAmaThread.line_id == r.line_id) if r.line_id else q.filter(
        models.AccountingAmaThread.entry_no == r.entry_no, models.AccountingAmaThread.account_no == r.account_no,
        models.AccountingAmaThread.entry_date == r.entry_date)
    for t in q.with_for_update().all():
        if not r.line_id and _r2((t.debit or 0) - (t.credit or 0)) != _r2(r.amount):
            continue
        t.status, t.moved_to_account, t.resolved_by, t.resolved_at, t.updated_at = "Resolved", r.to_account, by, now, now
        bell_accounting.settle_question(db, t.id)
        db.add(models.AccountingAmaMessage(id=str(uuid.uuid4()), thread_id=t.id, author_email=by, kind="event", body=text, created_at=now))


# ── Notes ───────────────────────────────────────────────────────────────────
@router.put("/lines/note")
async def save_note(body: NoteBody, who: dict = Depends(caller)):
    """Notes on one line - anyone who reaches its entity; the bookkeeper sees
    them in the grid and on the reclass."""
    fields = _line_fields(body)
    reach = await _on_their_line(who, fields)
    note = _text(body.note, 4000)
    me = who["email"]

    def work():
        db = SessionLocal()
        try:
            r = _kept_or_new(db, fields, reach)
            if (r.note or "") != note:
                now = _now()
                r.note, r.note_by, r.note_at, r.updated_at = note, me, now, now
            _commit(db)
            return _detail(db, r)
        finally:
            db.close()
    return await asyncio.to_thread(work)


# ── Who Should Answer ───────────────────────────────────────────────────────
# Neil, 12/21/2026 (Charmi agreed): "one more column that says who should
# answer. And then it gets literally assigned to the individual" - the lines
# Charmi cannot answer go to the person who can, and each person sees what is
# theirs. Kept in Nexus only: never sent to Intacct, never part of a push.
ANSWER_TYPE = "acct_ama_answer"
ANSWER_TITLE = "AMA Lines To Answer"


def answer_ref(assigner: str) -> str:
    """The one bell a person has from one assigner (ref_id)."""
    return f"ama-answer:{(assigner or '').lower()}"


def answer_action() -> str:
    """The bell opens AMA on the lines that are the reader's to answer."""
    return json.dumps({"view": "accounting", "sub": "ama", "label": "Open My Lines", "amaAnswerBy": "me"})


def _assigned_count(db: Session, recipient: str, assigner: str) -> int:
    return (db.query(models.AccountingAmaLineReview)
            .filter(models.AccountingAmaLineReview.answer_by == recipient,
                    models.AccountingAmaLineReview.answer_set_by == assigner).count())


def _answer_bell(db: Session, recipient: str, assigner: str, ring: bool) -> None:
    """ONE bell per person per assigner, rewritten in place (CLAUDE.md): it
    says how many lines that assigner has left for them. `ring` = a line was
    just given to them (the bell reopens, unread); otherwise only its count
    moves, and it is settled when none is left. Never to yourself."""
    recipient, assigner = (recipient or "").lower(), (assigner or "").lower()
    if not recipient or recipient == assigner:
        return
    db.flush()                                    # autoflush is off: the count must see this request's change
    n = _assigned_count(db, recipient, assigner)
    ref = answer_ref(assigner)
    row = (db.query(models.NexusNotification)
           .filter(models.NexusNotification.type == ANSWER_TYPE, models.NexusNotification.ref_id == ref,
                   models.NexusNotification.recipient == recipient)
           .with_for_update().first())
    if n == 0:
        if row:
            bell_settle.settle(db, ref_id=ref, recipients=[recipient], types=(ANSWER_TYPE,))
        return
    name = _names(db, [assigner]).get(assigner) or assigner
    lines = f"{n} {'line' if n == 1 else 'lines'}"
    title = f"{ANSWER_TITLE}: {lines}"
    body = f"{name} asked you to answer {lines} on Ask My Accountant."
    now = _now()
    if row:
        row.title, row.body, row.item_name, row.action = title, body, lines, answer_action()
        if ring:
            row.requested_by, row.created_at = assigner, now
            row.read_by, row.closed_by, row.actioned = "", "", False
        return
    if not ring:
        return
    db.add(models.NexusNotification(
        id=str(uuid.uuid4()), type=ANSWER_TYPE, recipient=recipient, title=title, body=body, ref_id=ref,
        item_name=lines, requested_by=assigner, action=answer_action(), actioned=False, read_by="",
        company=company_of(recipient, db), created_at=now,
    ))


def _may_answer(db: Session, email: str, entity: str, reach_of) -> None:
    """Who may be named: the AMA access rule - on the curated Nexus People
    list and working here, the Accounting grant (or an administrator), and
    Accounting access that reaches the line's entity. A plain 400 otherwise."""
    emp = db.query(models.NexusEmployee).filter(func.lower(models.NexusEmployee.work_email) == email).first()
    if not emp or (emp.deleted_at or "") or (emp.status or "active") in ("inactive", "offboarded", "left"):
        raise HTTPException(status_code=400, detail="Pick the person who should answer from the Nexus People list.")
    level = level_for(email, db)
    if level < _LEVELS["administrator"] and _module_level(email, "accounting", db) < _MODULE_LEVEL_RANK["viewer"]:
        raise HTTPException(status_code=400, detail="That person does not have Accounting access, so they could not see this line.")
    allowed = accounting.allowed_entities({"email": email, "level": level}, db)
    if allowed is not None and entity not in reach_of(allowed):
        raise HTTPException(status_code=400, detail="That person's Accounting access does not include this line's entity.")


@router.put("/lines/answer-by")
async def save_answer_by(body: AnswerByBody, who: dict = Depends(caller)):
    """Who Should Answer one line - anyone who reaches its entity sets it.
    Only a person on the Nexus People list with Accounting access that reaches
    the line's entity (the accountant rule, accounting_ask._accountant_ok) may
    be named; anyone else is a 400 with the reason."""
    fields = _line_fields(body)
    reach = await _on_their_line(who, fields)
    person = _text(body.person, 200).lower()
    if person and not _EMAIL.match(person):
        raise HTTPException(status_code=400, detail="Pick the person from the Nexus People list.")
    reach_of = await _reach_fn(person) if person else None
    me = who["email"]

    def work():
        db = SessionLocal()
        try:
            if person:
                _may_answer(db, person, fields["entity_code"], reach_of)
            r = _kept_or_new(db, fields, reach)
            was, was_by = (r.answer_by or "").lower(), (r.answer_set_by or "").lower()
            if was != person:
                now = _now()
                r.answer_by, r.answer_set_by, r.answer_set_at, r.updated_at = person, (me if person else ""), (now if person else ""), now
                if person:
                    _answer_bell(db, person, me, ring=True)
                if was:
                    _answer_bell(db, was, was_by, ring=False)
            _commit(db)
            return _detail(db, r)
        finally:
            db.close()
    return await asyncio.to_thread(work)


# ── The reclass ─────────────────────────────────────────────────────────────
async def _check_location(who: dict, pick: dict, entity: str) -> None:
    """A new location (Neil, 12/14/2026) is an entity on the ledger that the
    caller may read - the same refusal whether it is missing or not theirs -
    and not the one the line is already in. Its name is the ledger's."""
    code = pick["id"]
    if code == entity:
        raise HTTPException(status_code=400, detail="The line is already in that location.")
    reach = await _reach(who)
    try:
        data = await accounting._acct_get("/api/internal/reports/locations", {})
        names = {str(e.get("code") or ""): str(e.get("name") or "") for e in data.get("entities") or []}
    except HTTPException:
        names = None       # the ledger is not answering: the caller's reach still decides, the bookkeeper checks the rest
    if (reach is not None and code not in reach) or (names is not None and code not in names):
        raise HTTPException(status_code=400, detail=f"{code} is not a location you can move this line to.")
    if names:
        pick["name"] = names[code] or pick.get("name") or ""


def _must_reach_move(r: models.AccountingAmaLineReview, reach: Optional[set]) -> None:
    """A bookkeeper pushes a location change only into an entity they may read."""
    moved_to = str(((r.field_changes or {}).get("location") or {}).get("id") or "")
    if moved_to and reach is not None and moved_to not in reach:
        raise HTTPException(status_code=403, detail=f"{_label(r)} moves the line to location {moved_to}, which is outside your accounting access.")


@router.post("/lines/reclass")
async def propose(body: ReclassBody, who: dict = Depends(caller)):
    """Propose a change to a line: its GL (an AMA line only), its memo and any
    other field (ama_review.LINE_FIELDS) - one pending change, Awaiting
    Bookkeeper. Once it waits, only a bookkeeper changes it (the answerer can
    never push - Charmi, 34:42)."""
    fields = _line_fields(body)
    if ama_review.is_detail(fields["line_id"]):
        raise HTTPException(status_code=409, detail=ama_review.DETAIL_WHY)
    reach = await _on_their_line(who, fields)
    to = _text(body.toAccount, 40)
    memo_to = _text(body.newMemo, 1000)
    # Neil, 12/02/2026: "all fields can be edited and a proposed change can be
    # reviewed by the accountant and then made". The memo and the other
    # fields go back on the original entry - with the GL, or without it (the
    # line keeps its account) - so a server making new reclass entries
    # refuses them.
    picks: dict = {}
    for k, v in (body.fields or {}).items():
        k = str(k or "").strip().lower()
        if k not in ama_review.LINE_FIELDS:
            raise HTTPException(status_code=400, detail=f"{k or 'That field'} is not a field Nexus changes on a line.")
        if not isinstance(v, dict):
            raise HTTPException(status_code=400, detail=f"Pick the {ama_review.LINE_FIELDS[k][1].lower()}.")
        pid = _text(v.get("id"), 40)
        if not pid:
            continue
        if not _PARTY.match(pid):
            raise HTTPException(status_code=400, detail=f"Pick the {ama_review.LINE_FIELDS[k][1].lower()}.")
        picks[k] = {"id": pid, "name": _text(v.get("name"), 200)}
    if "location" in picks:
        await _check_location(who, picks["location"], fields["entity_code"])
    kind = (body.partyKind or "").strip().lower()
    if kind not in ("", "vendor", "customer"):
        raise HTTPException(status_code=400, detail="The counterparty is a vendor or a customer.")
    party = _text(body.partyId, 40) if kind else ""
    if kind and not _PARTY.match(party):
        raise HTTPException(status_code=400, detail=f"Pick the {kind}.")
    if kind and kind in picks:
        raise HTTPException(status_code=400, detail=f"The {kind} was picked twice.")
    new_entry = assumptions.AMA_RECLASS_MODE == "new_entry"
    if new_entry and (memo_to or picks or (kind and not to)):
        raise HTTPException(status_code=400, detail="This server makes new reclass entries, which cannot change the line's memo or its other fields. Change them in Intacct.")
    if not to and not memo_to and not picks and not kind:
        raise HTTPException(status_code=400, detail="Pick the GL account, type the new memo, or pick a field to change.")
    if to and not _GL.match(to):
        raise HTTPException(status_code=400, detail="Pick the GL account.")
    if not fields["amount"]:
        raise HTTPException(status_code=400, detail="The line has no amount to reclass.")
    ama_codes = await _ama_codes(who)
    # A GL move is for a line parked on an AMA account; the other fields and
    # the memo may be corrected on any line a question was asked on.
    if to and fields["account_no"] not in ama_codes:
        raise HTTPException(status_code=400, detail="Only a line on an Ask My Accountant account is moved to another GL here.")
    if to and to in ama_codes:
        raise HTTPException(status_code=400, detail="Pick the account the line belongs on, not an Ask My Accountant account.")
    title = _text(body.toAccountTitle, 200) if to else ""
    try:
        chart = {a["code"]: a["title"] for a in await _chart(who)} if to else None
    except HTTPException:
        chart = None       # the ledger is not answering: the number's shape is checked, the bookkeeper checks the rest
    if chart is not None:
        if to not in chart:
            raise HTTPException(status_code=400, detail=f"{to} is not an account on the ledger.")
        title = chart[to] or title
    me = who["email"]

    def work():
        db = SessionLocal()
        try:
            keeper = ama_review.may_push(db, me)
            r = _kept_or_new(db, fields, reach)
            status = r.reclass_status or ""
            # A memo change pushed by itself left the line where it was: a
            # new change on it starts afresh (with its own reference). A
            # pushed GL move is final.
            afresh = status == ama_review.PUSHED and not (r.to_account or "")
            if afresh:
                status = ""
            if status in (ama_review.PUSHING, ama_review.PUSHED, ama_review.CHECK):
                raise HTTPException(status_code=409, detail="This reclass has already gone to Intacct.")
            if status == ama_review.AWAITING and not keeper:
                raise HTTPException(status_code=403, detail="This reclass is with the bookkeeper. Only a bookkeeper can change it now.")
            now = _now()
            r.to_account, r.to_account_title = to, title
            r.party_kind, r.party_id, r.party_name = kind, party, _text(body.partyName, 200) if kind else ""
            r.reclass_memo = _text(body.memo, 1000)
            r.new_memo = memo_to
            r.field_changes = picks
            r.reclass_ref = ama_review.new_reclass_ref() if afresh or not r.reclass_ref else r.reclass_ref
            r.push_error, r.updated_at = "", now
            name = _names(db, [me]).get(me) or me
            party_txt = f", {kind} {party}" if kind else ""
            memo_txt = f'memo "{_short(memo_to, 80)}"' if memo_to else ""
            pick_txt = ", ".join(f"{ama_review.LINE_FIELDS[k][1].lower()} {v['id']}" for k, v in picks.items())
            what = ", ".join(x for x in (f"GL {to}{party_txt}" if to else party_txt.lstrip(", "), memo_txt, pick_txt) if x)
            if status == ama_review.AWAITING:
                ama_review.log(r, me, f"Changed to {what}", now)
            else:
                r.reclass_status, r.proposed_by, r.proposed_at, r.review_note = ama_review.AWAITING, me, now, ""
                bell_accounting.settle_sent_back(db, r.id)    # a new pick answers "Sent Back" - before the rewrite below
                r.approved_by, r.approved_at, r.push_mode, r.intacct_ref = "", "", "", ""
                r.undo_of = ""          # a change of its own is not an Undo
                ama_review.log(r, me, f"Proposed {what}", now)
                pick = f"GL {to}{(' ' + title) if title else ''}{party_txt}" if to else ""
                said = ", ".join(x for x in (pick or party_txt.lstrip(", "), "a new memo" if memo_to else "", pick_txt) if x)
                # A bookkeeper's own change needs no approval (Neil,
                # 12/17/2026): it is theirs to push - nobody is belled.
                for k in (ama_review.bookkeepers(db) if not keeper else ()):
                    _notify(db, r, k, f"AMA Change Awaiting Bookkeeper: {_label(r)}",
                            f"{name} picked {said}. Review and push it to Intacct.", me)
            _commit(db)
            return _detail(db, r)
        finally:
            db.close()
    return await asyncio.to_thread(work)


def _must_keep(db: Session, me: str) -> None:
    if not ama_review.may_push(db, me):
        raise HTTPException(status_code=403, detail="Only a bookkeeper can approve, send back or push a reclass.")


@router.post("/reviews/{review_id}/send-back")
async def send_back(review_id: str, body: SendBackBody, who: dict = Depends(caller)):
    reach = await _reach(who)
    me = who["email"]
    note = _text(body.note, 1000)

    def work():
        db = SessionLocal()
        try:
            _must_keep(db, me)
            r = _get_review(db, review_id, reach, lock=True)
            if r.reclass_status != ama_review.AWAITING:
                raise HTTPException(status_code=409, detail="Only a reclass awaiting the bookkeeper can be sent back.")
            now = _now()
            r.reclass_status, r.review_note, r.updated_at = ama_review.SENT_BACK, note, now
            bell_accounting.settle_reclass(db, r.id)          # every bookkeeper's ask - before the proposer's row is rewritten
            ama_review.log(r, me, "Sent back" + (f": {note}" if note else ""), now)
            name = _names(db, [me]).get(me) or me
            _notify(db, r, r.proposed_by, f"AMA Reclass Sent Back: {_label(r)}", f"{name} sent it back" + (f": {_short(note)}" if note else "."), me)
            db.commit()
            return _detail(db, r)
        finally:
            db.close()
    return await asyncio.to_thread(work)


# ── The entry editor (Neil, 12/22/2026) ─────────────────────────────────────
# "When the journal entry opens it should be editable also there": the line's
# slide-out and the whole entry show ONE set of changes, so both read it here.
# Nothing here writes a change: an AMA line still goes through /lines/reclass,
# any other line through Reclassify Transactions' /stage, and every push
# through the previews and pushes below.
@router.get("/entries/{entry_id}/changes")
async def entry_changes(entry_id: str, who: dict = Depends(caller)):
    """{changes: [the change Nexus keeps on each line of one entry, with
    `before` ({kind: {id, name}}, what a pushed line held)], mayStage: may the
    caller change a line that is not on an Ask My Accountant account (a
    bookkeeper with Accounting at Full - Reclassify Transactions' own rule)} -
    the lines whose entity the caller reaches, the ones with no change left out."""
    if not _UUID.match(entry_id or ""):
        raise HTTPException(status_code=400, detail="entry id must be an entry id.")
    reach = await _reach(who)
    me = who["email"]

    def work():
        from routers.accounting_reclassify import _befores_of
        db = SessionLocal()
        try:
            rows = [r for r in db.query(models.AccountingAmaLineReview)
                    .filter(models.AccountingAmaLineReview.entry_id == entry_id, models.AccountingAmaLineReview.reclass_status != "").all()
                    if reach is None or (r.entity_code or "") in reach]
            names = _names(db, [e for r in rows for e in ama_review.review_names(r)])
            pushers = ama_review.pushers(db)
            out = [ama_review.review_out(r, names, pushers) for r in rows]
            full = level_for(me, db) >= _LEVELS["administrator"] or _module_level(me, "accounting", db) >= _MODULE_LEVEL_RANK["full"]
            may_stage = full and ama_review.may_push(db, me)
        finally:
            db.close()
        befores = _befores_of([c["id"] for c in out if c["status"] == ama_review.PUSHED])
        for c in out:
            c["before"] = {k: {"id": v[0], "name": v[1]} for k, v in befores.get(c["id"], {}).items()}
        return {"changes": out, "mayStage": may_stage}
    return await asyncio.to_thread(work)


@router.post("/reviews/{review_id}/withdraw")
async def withdraw(review_id: str, who: dict = Depends(caller)):
    """Take a saved change back before it is pushed: the line reads as it is
    in Intacct again. While it waits only a bookkeeper may (the rule for
    changing it - Charmi, 34:42); once sent back, whoever proposed it may too.
    Nothing is sent to Intacct - nothing was."""
    reach = await _reach(who)
    me = who["email"]

    def work():
        db = SessionLocal()
        try:
            r = _get_review(db, review_id, reach, lock=True)
            status = r.reclass_status or ""
            if status not in (ama_review.AWAITING, ama_review.SENT_BACK):
                raise HTTPException(status_code=409, detail="Only a change that has not been pushed can be taken back.")
            if not ama_review.may_push(db, me) and not (status == ama_review.SENT_BACK and (r.proposed_by or "").lower() == me):
                raise HTTPException(status_code=403, detail="This change is with the bookkeeper. Only a bookkeeper can take it back now.")
            now = _now()
            bell_accounting.settle_reclass(db, r.id)
            bell_accounting.settle_sent_back(db, r.id)
            r.reclass_status, r.to_account, r.to_account_title = "", "", ""
            r.party_kind, r.party_id, r.party_name = "", "", ""
            r.new_memo, r.reclass_memo, r.field_changes, r.undo_of = "", "", {}, ""
            r.review_note, r.push_error, r.updated_at = "", "", now
            ama_review.log(r, me, "Taken back before it was pushed", now)
            _commit(db)
            return _detail(db, r)
        finally:
            db.close()
    return await asyncio.to_thread(work)


def _entry_of(r: models.AccountingAmaLineReview) -> dict:
    """The NEW reclass entry of 'new_entry' mode (and of every reclass
    recorded for the import file before the edit-the-original rework)."""
    return ama_review.reclass_entry({
        "amount": r.amount, "date": r.entry_date, "reclassRef": r.reclass_ref, "entryNo": r.entry_no, "reclassMemo": r.reclass_memo,
        "partyKind": r.party_kind, "partyId": r.party_id, "entityCode": r.entity_code, "departmentId": r.department_id,
        "toAccount": r.to_account, "accountNo": r.account_no,
    })


class PushBody(BaseModel):
    previewId: Optional[str] = ""
    ids: Optional[list[str]] = None
    background: bool = False        # answer at once; a push job finishes it (ama_push_queue)


@router.post("/reviews/{review_id}/push")
async def push(review_id: str, body: Optional[PushBody] = None, who: dict = Depends(caller)):
    """A bookkeeper approves the reclass and pushes it. 'edit_original' mode
    (the default, Neil 23 Oct): the same guarded push as /reviews/push for
    this one line - it takes the preview the bookkeeper looked at.
    'new_entry' mode: a NEW reclass entry, created in Intacct with
    AMA_PUSH_TO_INTACCT on, else recorded for the GL import file."""
    if assumptions.AMA_RECLASS_MODE != "new_entry":
        return await push_batch(PushBody(previewId=(body.previewId if body else "") or "", ids=[review_id]), who)
    return await _push_new_entry(review_id, who)


async def _push_new_entry(review_id: str, who: dict):
    reach = await _reach(who)
    me = who["email"]
    live = bool(assumptions.AMA_PUSH_TO_INTACCT)
    if live and not intacct_client.configured():
        raise HTTPException(status_code=503, detail="Pushing to Intacct is switched on, but Intacct is not configured on this server (INTACCT_* settings).")

    def claim():
        db = SessionLocal()
        try:
            _must_keep(db, me)
            r = _get_review(db, review_id, reach, lock=True)
            stale = _stale_push(db, r)
            if r.reclass_status != ama_review.AWAITING and not stale:
                raise HTTPException(status_code=409, detail={
                    ama_review.PUSHED: "This reclass was already pushed.", ama_review.PUSHING: "This reclass is being pushed right now.",
                    ama_review.SENT_BACK: "This reclass was sent back. It needs a new GL pick first."}.get(r.reclass_status, "There is no reclass to push."))
            _must_reach_move(r, reach)
            if not assumptions.AMA_BOOKKEEPER_MAY_APPROVE_OWN and (r.proposed_by or "").lower() == me:
                raise HTTPException(status_code=403, detail="Another bookkeeper has to approve a reclass you proposed.")
            if not (r.to_account or "") or (r.new_memo or "") or (r.field_changes or {}):
                raise HTTPException(status_code=409, detail="A new reclass entry cannot change the line's memo. Change the memo in Intacct, or switch the server back to editing the original entry.")
            entry = _entry_of(r)
            if not intacct_gl.balanced([entry]):
                raise HTTPException(status_code=400, detail="The reclass entry does not balance.")
            if live:
                r.reclass_status, r.push_started_at, r.push_error = ama_review.PUSHING, _now(), ""
                db.commit()
            return entry
        finally:
            db.close()
    entry = await asyncio.to_thread(claim)

    record, error, unsure = "", "", False
    if live:
        try:
            record = await asyncio.to_thread(intacct_client.create_gl_batch, entry)
        except intacct_client.IntacctError as e:
            # An answer that never came may be an entry that did: Check In
            # Intacct, never offered to push again.
            error, unsure = str(e), isinstance(e, intacct_client.IntacctUnsure)

    def finish():
        db = SessionLocal()
        try:
            r = _get_review(db, review_id, reach, lock=True)
            now = _now()
            if unsure:
                r.reclass_status, r.push_mode, r.push_error, r.push_started_at, r.updated_at = CHECK, "intacct", error[:500], "", now
                ama_review.log(r, me, f"Intacct did not answer - look for a reclass entry to GL {r.to_account} in Intacct before anything else: {error}", now)
                db.commit()
                return None
            if error:
                r.reclass_status, r.push_error, r.push_started_at, r.updated_at = ama_review.AWAITING, error[:500], "", now
                ama_review.log(r, me, f"Push failed: {error}", now)
                db.commit()
                return None
            r.reclass_status, r.approved_by, r.approved_at, r.updated_at = ama_review.PUSHED, me, now, now
            bell_accounting.settle_reclass(db, r.id)
            r.push_mode, r.intacct_ref, r.push_error = ("intacct" if live else "import"), record, ""
            what = (f"Pushed to Intacct as a new reclass entry{(' ' + record) if record else ''}" if live
                    else "Approved and recorded for the Intacct import file")
            ama_review.log(r, me, f"{what} - GL {r.to_account}", now)
            _resolve_threads(db, r, me, f"Resolved - reclassed to account {r.to_account} ({r.reclass_ref})", now)
            name = _names(db, [me]).get(me) or me
            _notify(db, r, r.proposed_by, f"AMA Reclass Pushed: {_label(r)}", f"{name} approved it - {what.lower()}, GL {r.to_account}.", me)
            db.commit()
            return _detail(db, r)
        finally:
            db.close()
    out = await asyncio.to_thread(finish)
    if out is None and unsure:
        raise HTTPException(status_code=424, detail=f"Intacct did not answer, so the entry may be there. The line reads Check In Intacct and is not sent again: {error}")
    if out is None:
        raise HTTPException(status_code=424, detail=f"Intacct did not take the reclass: {error}")
    return out


# ── Edit the original: preview, then push (Neil, 23 Oct, CR-13 rework) ──────
# "CAREFUL TO GET THIS RIGHT, WE DONT WANT TO SCREW UP INTACCT DATA ...
# validated with 1 entry at a time, then 4 at a time, then 10 at a time".
#   1. At most AMA_PUSH_BATCH_LIMIT lines per preview and per push (server-side).
#   2. A preview reads each entry IN FULL and shows exactly what would change
#      (entry, line, account and vendor / customer before -> after, amounts
#      unchanged); a push must name a fresh, unused preview of the same person
#      for the same lines.
#   3. Every entry a push touches is logged before and after, append-only
#      (accounting_ama_push_log), with what Intacct answered and the entry
#      read again after the update to confirm.
#   4. Nothing is sent when the entry reads differently from the preview, the
#      period is closed, or any amount would change.
#   5. NEXUS_AMA_INTACCT_PUSH off (the default): every check runs and the log
#      keeps what WOULD be sent - nothing reaches Intacct.
CHECK = ama_review.CHECK       # the update went through but the re-read did not match
_EDITABLE = (ama_review.AWAITING, CHECK)


class PreviewBody(BaseModel):
    ids: list[str]


def _ids(raw: Optional[list]) -> list[str]:
    ids = sorted({str(i or "").strip() for i in (raw or []) if str(i or "").strip()})
    if not ids:
        raise HTTPException(status_code=400, detail="Pick the reclasses to push.")
    if len(ids) > assumptions.AMA_PUSH_BATCH_LIMIT:
        raise HTTPException(status_code=400, detail=(
            f"At most {assumptions.AMA_PUSH_BATCH_LIMIT} line{'s' if assumptions.AMA_PUSH_BATCH_LIMIT != 1 else ''} per push "
            "(AMA_PUSH_BATCH_LIMIT) while pushes to Intacct are being validated."))
    if any(not _UUID.match(i) for i in ids):
        raise HTTPException(status_code=400, detail="ids must be reclass ids.")
    return ids


def _rv(r: models.AccountingAmaLineReview) -> dict:
    return {"id": r.id, "lineId": r.line_id or "", "entryId": r.entry_id or "", "entryNo": r.entry_no or "", "accountNo": r.account_no or "",
            "accountTitle": r.account_title or "", "toAccount": r.to_account or "", "toAccountTitle": r.to_account_title or "",
            "amount": _r2(r.amount), "partyKind": r.party_kind or "", "partyId": r.party_id or "", "reclassRef": r.reclass_ref or "",
            "date": r.entry_date or "", "proposedBy": r.proposed_by or "", "newMemo": r.new_memo or "",
            "partyName": r.party_name or "", "fields": dict(r.field_changes or {}), "entityCode": r.entity_code or ""}


def _closed_through(db: Session) -> str:
    row = db.query(models.AccountingAmaSetting).filter(models.AccountingAmaSetting.entity_code == "").first()
    return ((row.closed_through if row else "") or assumptions.AMA_BOOKS_CLOSED_THROUGH or "")[:10]


def _load_for_push(ids: list[str], reach: Optional[set], me: str) -> tuple[list[dict], str]:
    db = SessionLocal()
    try:
        _must_keep(db, me)
        out = []
        for i in ids:
            r = _get_review(db, i, reach)
            if r.reclass_status not in _EDITABLE:
                raise HTTPException(status_code=409, detail={
                    ama_review.PUSHED: f"{_label(r)} was already pushed.", ama_review.PUSHING: f"{_label(r)} is being pushed right now.",
                    ama_review.SENT_BACK: f"{_label(r)} was sent back. It needs a new GL pick first."}.get(r.reclass_status, f"{_label(r)} has no reclass to push."))
            _must_reach_move(r, reach)
            if not assumptions.AMA_BOOKKEEPER_MAY_APPROVE_OWN and (r.proposed_by or "").lower() == me:
                raise HTTPException(status_code=403, detail="Another bookkeeper has to approve a reclass you proposed.")
            out.append(_rv(r))
        return out, _closed_through(db)
    finally:
        db.close()


# How many entries are read from, or pushed to, Intacct at the same time
# (12/23/2026). Intacct limits a company's requests at once; two stays under
# the lowest limit it sets.
READ_AT_ONCE = max(1, min(4, int(os.getenv("NEXUS_AMA_PUSH_AT_ONCE") or 2)))

ENTRY_GONE = ("the ledger no longer has this entry - it was changed in Intacct after this change was proposed. "
              "Nothing was sent. Check it in Intacct, and propose the change again if the line is still on Ask My Accountant.")


async def _read_one(rv: dict, use_intacct: bool) -> tuple[dict, Optional[int]]:
    """_read_entry, and the line is in the entity the change was made for: the
    push's reach was checked on that entity, so a line in another one is held
    (review, 01/01/2027; a card charge always was). A line already moved to the
    location picked is that change done."""
    batch, idx = await _read_entry(rv, use_intacct)
    at = str(batch["lines"][idx].get("location") or "") if idx is not None else ""
    if at and rv["entityCode"] and at not in (rv["entityCode"], ((rv["fields"] or {}).get("location") or {}).get("id")):
        what = "this card charge" if batch.get("charge") else "this line"
        raise HTTPException(status_code=409, detail=f"Entry {rv['entryNo'] or '?'}: {what} is on entity {at} in Intacct now, not {rv['entityCode']}. Nothing was sent. Refresh the list and look again.")
    return batch, idx


async def _read_entry(rv: dict, use_intacct: bool) -> tuple[dict, Optional[int]]:
    """The entry an AMA line sits on, read in full: from Intacct when it is
    set up on this server, else the Nexus ledger copy (a dry run only)."""
    if ama_review.is_detail(rv["lineId"]):
        raise HTTPException(status_code=409, detail=f"Entry {rv['entryNo'] or '?'}: {ama_review.DETAIL_WHY}")
    charge = ama_review.charge_no(rv["lineId"])
    if charge:
        # One charge of a combined line (Charmi, 12/23/2026): read by its own number.
        if not use_intacct or not assumptions.AMA_EDIT_CARD:
            raise HTTPException(status_code=409, detail=f"Entry {rv['entryNo'] or '?'}: a card charge is changed on its card transaction, which this server cannot do. Make this change in Intacct.")
        try:
            txn = await asyncio.to_thread(intacct_client.read_card_charge, charge)
        except intacct_client.IntacctError as e:
            raise HTTPException(status_code=424, detail=f"Entry {rv['entryNo'] or '?'}: {e}") from e
        batch = ama_review.charge_batch(txn, rv)
        return batch, ama_review.find_line(batch, rv, ama_review.CHARGE + charge)
    if not _UUID.match(rv["entryId"] or ""):
        raise HTTPException(status_code=409, detail=f"Entry {rv['entryNo'] or '?'}: the line has no ledger entry to read. Make this change in Intacct.")
    try:
        ledger = await accounting._acct_get("/api/internal/entry", {"id": rv["entryId"]})
    except accounting.UpstreamError as e:
        # 12/22/2026: "Accounting service: entry not found" named no entry. The
        # ledger copy no longer holds it when the entry was changed in Intacct
        # after the change was proposed (the sync stores it again).
        if e.upstream_status == 404:
            # 12/23/2026 (Urmi, IA-1272689): read the entry straight from
            # Intacct by its own number; the line is the ONE line on the AMA
            # account with the same amount (find_line), else it is held.
            got = await _read_from_intacct(rv) if use_intacct else None
            if got is not None:
                return got
            raise HTTPException(status_code=409, detail=f"Entry {rv['entryNo'] or '?'}: {ENTRY_GONE}") from e
        raise HTTPException(status_code=e.status_code, detail=f"Entry {rv['entryNo'] or '?'}: {e.detail}") from e
    if not use_intacct:
        batch = ama_review.ledger_entry(ledger)
        return batch, ama_review.find_line(batch, rv)
    line = next((ln for ln in ledger.get("lines") or [] if rv["lineId"] and str(ln.get("id") or ln.get("line_id") or "") == rv["lineId"]), None)
    rec = str((line or {}).get("intacct_record_no") or "").strip()
    if not rec:
        raise HTTPException(status_code=409, detail=f"Entry {rv['entryNo']}: the Nexus ledger has no Intacct record number for this line, so it cannot be found in Intacct safely. Make this change in Intacct.")
    try:
        # 12/23/2026 (speed): the entry is read by its own number (the ledger's
        # IA-<number>) - one call fewer than finding it from the line; the
        # line must be in it by its record number, else the line leads.
        batch = None
        m = _ENTRY_NO.match(str(rv.get("entryNo") or "").strip())
        if m:
            try:
                batch = await asyncio.to_thread(intacct_client.reread_gl_batch, m.group(1))
            except intacct_client.IntacctError:
                batch = None
            if batch is not None and ama_review.find_line(batch, rv, rec) is None:
                batch = None
        if batch is None:
            batch = await asyncio.to_thread(intacct_client.read_gl_batch_of_line, rec)
        # A credit card summary entry is changed on its card transaction
        # (Neil, 12/17/2026); its card transactions are read with it, so the
        # preview's fingerprint covers them too.
        if assumptions.AMA_EDIT_CARD and intacct_client.is_card_summary(batch):
            batch["card"] = await asyncio.to_thread(intacct_client.read_card_transactions, batch["prBatchKey"])
    except intacct_client.IntacctError as e:
        raise HTTPException(status_code=424, detail=f"Entry {rv['entryNo']}: {e}")
    return batch, ama_review.find_line(batch, rv, rec)


_ENTRY_NO = re.compile(r"^IA-(\d+)$")


async def _read_from_intacct(rv: dict) -> Optional[tuple[dict, Optional[int]]]:
    """The entry read from Intacct by its own record number (the ledger's
    IA-<number>) when the ledger copy has not caught up. None when it cannot
    be read or the AMA line is not exactly one line in it."""
    m = _ENTRY_NO.match(str(rv.get("entryNo") or "").strip())
    if not m:
        return None
    try:
        batch = await asyncio.to_thread(intacct_client.reread_gl_batch, m.group(1))
        if assumptions.AMA_EDIT_CARD and intacct_client.is_card_summary(batch):
            batch["card"] = await asyncio.to_thread(intacct_client.read_card_transactions, batch["prBatchKey"])
    except intacct_client.IntacctError:
        return None
    idx = ama_review.find_line(batch, rv)
    return (batch, idx) if idx is not None else None


def _display_name(me: str) -> str:
    """The approver's name for Intacct's History comment (their address when People has none)."""
    db = SessionLocal()
    try:
        return _names(db, [me]).get(me) or me
    finally:
        db.close()


def _xml(update: dict) -> str:
    if not update:
        return ""
    return intacct_client.cctransaction_update_xml(update) if update.get("kind") == "card" else intacct_client.glbatch_update_xml(update)


async def _location_parents() -> dict:
    """{location: parent} as the books keep them ({} when the ledger is not
    answering - a location under an entity then cannot be told, and the push
    stops rather than guess)."""
    try:
        data = await accounting._acct_get("/api/internal/reports/locations", {})
    except HTTPException:
        return {}
    return {str(e.get("code") or ""): str(e.get("parent_code") or "") for e in data.get("entities") or [] if e.get("code")}


async def _bank_accounts() -> Optional[set]:
    """The accounts a bank or card feeds, from the chart. None when it does
    not answer: nothing may then be taken for granted about a bank's line."""
    try:
        data = await accounting._acct_get("/api/internal/accounts", {"status": "all"})
    except Exception:   # noqa: BLE001 - asked after the change went in: it must still be written down
        return None
    rows = data.get("accounts") if isinstance(data.get("accounts"), list) else data.get("rows") or []
    return {str(r.get("account_no") or "") for r in rows if isinstance(r, dict)
            and (r.get("bank_kind") or str(r.get("category") or "").lower().startswith("cash and cash") or r.get("account_type") in ("cash_bank", "petty_cash"))} or None


async def _plan(rvs: list[dict], use_intacct: bool, closed: str, me: str) -> list[dict]:
    """Each entry the lines sit on, read, checked, with its one update."""
    groups: dict[str, dict] = {}
    unread: list[dict] = []
    # 12/23/2026 ("up the speed"): the lines are read READ_AT_ONCE at a time,
    # not one after another; what is made of them keeps the order picked.
    gate = asyncio.Semaphore(READ_AT_ONCE)

    async def read(rv):
        async with gate:
            try:
                return rv, await _read_one(rv, use_intacct), ""
            except HTTPException as e:
                return rv, None, str(e.detail)
    for rv, got, why in await asyncio.gather(*(read(rv) for rv in rvs)):
        # One entry that cannot be read is held with its reason; the others
        # still preview and push (12/22/2026: one changed entry stopped five).
        if got is None:
            unread.append({"rv": rv, "why": why})
            continue
        batch, idx = got
        key = str(batch.get("recordNo") or rv["entryId"])
        g = groups.get(key)
        if g is None:
            g = groups[key] = {"key": key, "batch": batch, "targets": [], "problems": list(ama_review.entry_problems(batch, closed, links_apart=True)), "done": [], "ids": []}
        elif ama_review.fingerprint(batch) != ama_review.fingerprint(g["batch"]):
            g["problems"].append("The entry changed while it was being read. Preview again.")
        g["ids"].append(rv["id"])
        why, done = ama_review.line_problem(g["batch"], idx, rv)
        if why:
            g["problems"].append(f"{rv['reclassRef']}: {why}")
        elif idx is not None:
            if any(i == idx for i, _ in g["targets"]):
                g["problems"].append(f"{rv['reclassRef']}: another reclass is on the same line.")
            g["targets"].append((idx, rv))
            if done:
                g["done"].append(rv["id"])
    by = await asyncio.to_thread(_display_name, me) if any(g["targets"] for g in groups.values()) else me
    parents: Optional[dict] = None
    out = []
    for g in groups.values():
        b = g["batch"]
        memo_lines = ama_review.memo_lines_of(g["targets"])
        changed = ama_review.changed_fields_of(g["targets"])
        if ama_review.card_route(b):
            todo = [(i, rv) for i, rv in g["targets"] if rv["id"] not in g["done"]]
            update, why = ama_review.card_update(b, todo, closed) if todo else ({}, [])
            g["problems"] += why
        else:
            update = ama_review.edit_update(b, g["targets"], by) if g["targets"] else {}
            g["problems"] += ama_review.link_problems(b, g["targets"], update)
            if update and not ama_review.amounts_unchanged(b, update, memo_lines, changed):
                g["problems"].append("The change would alter an amount or another field. Nothing was changed.")
            if update and (b.get("interEntity") or ama_review.moves_location(b, g["targets"])):
                # Entry 94919 (12/18/2026): a line moved into another entity needs
                # the entry's source entity, or Intacct refuses it.
                if parents is None:
                    parents = await _location_parents()
                source, why = ama_review.inter_entity(b, update, parents)
                g["problems"] += why
                if source:
                    update["sourceEntity"] = source
        out.append({
            "key": g["key"], "entryNo": b.get("batchNo") or next((rv["entryNo"] for _, rv in g["targets"]), ""), "journal": b.get("journal") or "",
            "date": b.get("date") or "", "state": b.get("state") or "", "title": b.get("title") or "", "source": b.get("source") or "",
            "fingerprint": ama_review.fingerprint(b), "before": b, "update": update, "xml": _xml(update),
            "changes": ama_review.changes_of(b, g["targets"]), "lineCount": len(b.get("lines") or []),
            "alreadyDone": len(g["done"]) == len(g["targets"]) and bool(g["targets"]), "problems": g["problems"],
            "reviewIds": sorted(rv["id"] for _, rv in g["targets"]), "memoLines": sorted(memo_lines),
            "changedFields": {str(i): sorted(f) for i, f in changed.items()},
            "ids": sorted(g["ids"]), "parents": parents or {},
        })
    for u in unread:
        rv = u["rv"]
        out.append({
            "key": f"unread:{rv['id']}", "entryNo": rv.get("entryNo") or "", "journal": "", "date": "", "state": "", "title": "", "source": "",
            "fingerprint": "", "before": {}, "update": {}, "xml": "", "changes": [], "lineCount": 0, "alreadyDone": False,
            "problems": [u["why"]], "reviewIds": [], "memoLines": [], "changedFields": {}, "ids": [rv["id"]],
        })
    return out


def _public(entry: dict) -> dict:
    """A planned entry as the screen sees it (no raw read)."""
    # `ids`: every picked line on the entry, held or not - Push Reclasses
    # shows a held line's reasons from its own entry.
    return {k: entry[k] for k in ("key", "entryNo", "journal", "date", "state", "title", "source", "changes", "lineCount", "alreadyDone", "problems", "update", "ids")}


def _stale_push(db: Session, r: models.AccountingAmaLineReview) -> bool:
    """Marked Pushing long ago by a push that never finished. A line a push
    job still holds is never stale: that job finishes it."""
    return bool(r.reclass_status == ama_review.PUSHING and r.push_started_at
                and r.push_started_at < (datetime.now(timezone.utc) - timedelta(minutes=assumptions.AMA_PUSH_STALE_MINUTES)).isoformat()
                and r.id not in ama_push_queue.open_ids(db))


def _live_and_source() -> tuple[bool, bool]:
    live = bool(assumptions.AMA_PUSH_TO_INTACCT)
    use_intacct = intacct_client.configured()
    if live and not use_intacct:
        raise HTTPException(status_code=503, detail="Pushing to Intacct is switched on, but Intacct is not configured on this server (INTACCT_* settings).")
    if assumptions.AMA_RECLASS_MODE != "edit_original":
        raise HTTPException(status_code=409, detail="This server pushes reclasses as new entries (AMA_RECLASS_MODE=new_entry); there is nothing to preview.")
    return live, use_intacct


@router.post("/reviews/preview")
async def preview(body: PreviewBody, who: dict = Depends(caller)):
    """Exactly what a push of these lines would change in Intacct - read, not
    written. {previewId (null when no entry can go), live, source, limit,
    expiresAt, pushIds (the lines Push sends - every entry with no problem),
    heldIds (the lines that stay waiting), ok (nothing held), entries: [{entryNo, journal, date, changes: [{lineNo,
    accountBefore -> accountAfter, vendor / customer before -> after,
    amount}], problems, update}]}."""
    ids = _ids(body.ids)
    live, use_intacct = _live_and_source()
    reach = await _reach(who)
    me = who["email"]
    rvs, closed = await asyncio.to_thread(_load_for_push, ids, reach, me)
    plan = await _plan(rvs, use_intacct, closed, me)
    ok = all(not e["problems"] for e in plan)
    # The entries with nothing in the way go ahead; the others stay waiting
    # with their reasons (12/21/2026: one card summary among five picks
    # greyed Push out for all five, with nothing to say why).
    ready = [e for e in plan if not e["problems"]]
    push_ids = sorted(i for e in ready for i in e["reviewIds"])
    now = datetime.now(timezone.utc)
    expires = (now + timedelta(minutes=assumptions.AMA_PREVIEW_TTL_MINUTES)).isoformat()
    preview_id = None
    if push_ids:
        preview_id = str(uuid.uuid4())

        def save():
            db = SessionLocal()
            try:
                db.add(models.AccountingAmaPushPreview(
                    id=preview_id, created_by=me, created_at=now.isoformat(), expires_at=expires, review_ids=push_ids,
                    source="intacct" if use_intacct else "ledger", live=live,
                    entries=[{k: e[k] for k in ("key", "entryNo", "fingerprint", "before", "update", "changes", "reviewIds", "alreadyDone")} for e in ready]))
                db.commit()
            finally:
                db.close()
        await asyncio.to_thread(save)
    return {"previewId": preview_id, "ok": ok, "live": live, "source": "intacct" if use_intacct else "ledger",
            "limit": assumptions.AMA_PUSH_BATCH_LIMIT, "expiresAt": expires if preview_id else "", "pushIds": push_ids,
            "heldIds": sorted(set(ids) - set(push_ids)), "entries": [_public(e) for e in plan]}


def _help(outcome: str, error: str, row: Optional[dict], before: Optional[dict], sent: Optional[dict]) -> Optional[dict]:
    """What a push's error means and how to fix it (ama_push_help)."""
    return ama_push_help.explain(error, check=outcome == "unconfirmed", row=row, other=ama_push_help.other_side(before, row),
                                 charge=ama_push_help.charge_of(before, sent))


def _result(res: dict) -> dict:
    """One entry's answer as the screen reads it."""
    rv = (res["rvs"] or [{}])[0]
    row = {"amount": rv.get("amount"), "location": rv.get("entityCode") or "",
           "toLocation": (ama_review.field_changes(rv).get("LOCATION") or {}).get("id", "") if rv else ""}
    return {"entryNo": res["entry"].get("entryNo") or "", "key": res["entry"]["key"], "outcome": res["outcome"], "error": res["error"],
            "help": _help(res["outcome"], res["error"], row, res.get("before"), res.get("sent"))}


def _log(db: Session, **kw) -> None:
    """One append-only push-log row."""
    db.add(models.AccountingAmaPushLog(id=str(uuid.uuid4()), at=_now(), **kw))


def blank_result(entry: dict, rvs: list[dict]) -> dict:
    return {"entry": entry, "rvs": rvs, "outcome": "", "error": "", "response": "", "after": {}, "sent": {}, "xml": "", "before": {}}


async def _send_planned(f: dict, res: dict, live: bool, before=None) -> dict:
    """Send one planned entry (problems, already done, or the update) and
    read it back to confirm. Fills and returns `res`. `before(ids)` runs just
    before Intacct is called: a push job writes down what is being sent."""
    res["before"] = f["before"]
    if f["problems"]:
        res["outcome"], res["error"] = "failed", " ".join(f["problems"])
        return res
    if f["alreadyDone"]:
        res["outcome"] = "already_done"
        return res
    res["sent"], res["xml"] = f["update"], _xml(f["update"])
    if live and before:
        await before([rv["id"] for rv in res["rvs"]])
    # No answer from Intacct (a timeout) is not a no: the entry is read back,
    # and only what it holds says whether the change went through.
    unsure = ""
    if not live:
        res["outcome"] = "dry_run"
    elif f["update"].get("kind") == "card":
        try:
            res["response"] = await asyncio.to_thread(intacct_client.update_card_transaction, f["update"])
        except intacct_client.IntacctUnsure as e:
            unsure = res["response"] = str(e)
        except intacct_client.IntacctError as e:
            res["outcome"], res["error"], res["response"] = "failed", str(e), str(e)
        if not res["outcome"]:
            try:
                after = await asyncio.to_thread(intacct_client.reread_card_transaction, f["update"]["recordNo"])
                res["after"] = after
                off = ama_review.verify_card_after(f["update"], after)
                res["outcome"], res["error"] = ("unconfirmed", " ".join(off)) if off else ("edited", "")
            except intacct_client.IntacctError as e:
                res["outcome"], res["error"] = "unconfirmed", f"{'Intacct did not answer' if unsure else 'Intacct took the update'}, {'and' if unsure else 'but'} reading the card transaction back failed: {e}"
    else:
        try:
            res["response"] = await asyncio.to_thread(intacct_client.update_gl_batch, f["update"])
        except intacct_client.IntacctUnsure as e:
            unsure = res["response"] = str(e)
        except intacct_client.IntacctError as e:
            res["outcome"], res["error"], res["response"] = "failed", str(e), str(e)
        if not res["outcome"]:
            try:
                after = await asyncio.to_thread(intacct_client.reread_gl_batch, f["update"]["recordNo"])
                res["after"] = after
                if unsure and ama_review.fingerprint(after) == f["fingerprint"]:
                    res["outcome"], res["error"] = "failed", f"{unsure} The entry reads as it did before the push. Wait a minute, then push again."
                    return res
                changed = {int(i): set(v) for i, v in (f.get("changedFields") or {}).items()}
                off = ama_review.verify_after(f["update"], after, set(f.get("memoLines") or []), changed, f.get("parents"))
                if ama_review.records_moved(f["before"], after):       # only then is the chart asked which accounts are a bank's
                    off += ama_review.records_moved(f["before"], after, changed, await _bank_accounts())
                off += ama_review.links_moved(f["before"], after)
                res["outcome"], res["error"] = ("unconfirmed", " ".join(off)) if off else ("edited", "")
            except intacct_client.IntacctError as e:
                res["outcome"], res["error"] = "unconfirmed", f"{'Intacct did not answer' if unsure else 'Intacct took the update'}, {'and' if unsure else 'but'} reading the entry back failed: {e}"
    return res


async def _push_entry(entry: dict, group: list[dict], use_intacct: bool, closed: str, me: str, live: bool, before=None) -> dict:
    """One previewed entry: read again, sent only if it reads exactly as
    previewed, then read back to confirm."""
    res = blank_result(entry, group)
    try:
        fresh = await _plan(group, use_intacct, closed, me)
    except HTTPException as e:
        res["outcome"], res["error"] = "failed", str(e.detail)
        return res
    except Exception as e:   # noqa: BLE001 - one entry's fault never loses the others' answers
        log.exception("push: entry %s not read", entry.get("entryNo"))
        res["outcome"], res["error"] = "failed", f"The entry could not be read: {e.__class__.__name__}. Nothing was sent."
        return res
    f = fresh[0] if len(fresh) == 1 else None
    res["before"] = f["before"] if f else {}
    if f is not None and str(f["key"]).startswith("unread:"):
        res["outcome"], res["error"] = "failed", " ".join(f["problems"])
    elif f is None or f["fingerprint"] != entry["fingerprint"] or f["update"] != entry["update"]:
        res["outcome"], res["error"] = "stale", "The entry changed in Intacct since the preview. Nothing was sent - preview again."
    else:
        await _send_planned(f, res, live, before)
    return res


def _record(results: list, me: str, reach: Optional[set], preview_id: str, live: bool, use_intacct: bool) -> list[dict]:
    """Log each entry a push tried and move its lines on (pushed, waiting
    again with the reason, or Check In Intacct). Runs in a thread."""
    db = SessionLocal()
    try:
        name = _names(db, [me]).get(me) or me
        out = []
        for res in results:
            entry, why = res["entry"], ama_push_help.sentence(_result(res)["help"])
            if live and res["outcome"] in ("edited", "unconfirmed"):
                acct_store.want_sync()      # the reports read it now, not at the half hour
            if res["outcome"] != "not_tried":
                _log(db, by=me, preview_id=preview_id, review_ids=[rv["id"] for rv in res["rvs"]], entry_key=entry["key"], entry_no=entry.get("entryNo") or "",
                     mode="live" if live else "dry_run", source="intacct" if use_intacct else "ledger", before=res.get("before") or {},
                     sent=res.get("sent") or {}, sent_xml=res.get("xml") or "", response=str(res.get("response") or ""), after=res.get("after") or {},
                     outcome=res["outcome"], error=res["error"])
            for rv in res["rvs"]:
                r = _get_review(db, rv["id"], reach, lock=True)
                now = _now()
                change = next((c for c in entry.get("changes") or [] if c["reviewId"] == rv["id"]), {})
                what = f"entry {entry.get('entryNo') or entry['key']} line {change.get('lineNo', '?')}: {ama_review.change_words(rv)}"
                r.updated_at, r.push_started_at = now, ""
                if res["outcome"] in ("edited", "already_done"):
                    r.reclass_status, r.approved_by, r.approved_at = ama_review.PUSHED, me, now
                    bell_accounting.settle_reclass(db, r.id)
                    r.push_mode, r.intacct_ref, r.push_error = "edit", entry["key"], ""
                    event = (f"{ama_review.EDITED_EVENT} - {what}" if res["outcome"] == "edited"
                             else f"Already so in Intacct - {what}; marked pushed")
                    ama_review.log(r, me, event, now)
                    # A memo change alone does not answer the question: the line is still on the AMA account.
                    if r.to_account:
                        _resolve_threads(db, r, me, f"Resolved - moved to account {r.to_account} on the original entry ({r.reclass_ref})", now)
                    _notify(db, r, r.proposed_by, f"AMA Reclass Pushed: {_label(r)}", f"{name} approved it - {event[0].lower()}{event[1:]}.", me)
                elif res["outcome"] == "dry_run":
                    r.reclass_status, r.push_error = ama_review.AWAITING, ""
                    ama_review.log(r, me, f"Dry run (the Intacct push is switched off) - would change {what}; nothing was sent", now)
                elif res["outcome"] == "unconfirmed":
                    r.reclass_status, r.push_error = CHECK, res["error"][:500]
                    ama_review.log(r, me, f"{ama_review.TOOK_EVENT} but the entry read back differently - check entry {entry.get('entryNo') or entry['key']} in Intacct: {why}", now)
                elif res["outcome"] == "held":
                    r.reclass_status, r.push_error = rv.get("status") or ama_review.AWAITING, res["error"][:500]
                    ama_review.log(r, me, f"Held - nothing was sent: {why}", now)
                else:
                    r.reclass_status, r.push_error = ama_review.AWAITING, res["error"][:500]
                    ama_review.log(r, me, f"Push {'not tried' if res['outcome'] == 'not_tried' else 'stopped'}: {why}", now)
                out.append(r)
        db.commit()
        return [_detail(db, r) for r in out]
    finally:
        db.close()


@router.post("/reviews/push")
async def push_batch(body: PushBody, who: dict = Depends(caller)):
    """Push the lines of one preview: each entry is read again and must match
    the preview exactly, then (switch on) the original entry is updated in
    Intacct and read back to confirm; (switch off) what would be sent is
    logged and nothing leaves Nexus. Each entry goes on its own: one that does
    not go through stays with the bookkeeper and the others still go."""
    ids = _ids(body.ids)
    live, use_intacct = _live_and_source()
    reach = await _reach(who)
    me = who["email"]
    preview_id = (body.previewId or "").strip()

    def keeper():
        db = SessionLocal()
        try:
            _must_keep(db, me)
        finally:
            db.close()
    await asyncio.to_thread(keeper)      # 403 for anyone else, before anything about previews
    if not preview_id:
        raise HTTPException(status_code=428, detail="Preview the change first - the push sends only what the preview showed.")

    def claim():
        db = SessionLocal()
        try:
            _must_keep(db, me)
            p = db.query(models.AccountingAmaPushPreview).filter(models.AccountingAmaPushPreview.id == preview_id).with_for_update().first()
            if not p or (p.created_by or "").lower() != me:
                raise HTTPException(status_code=428, detail="Preview the change first - this preview is not yours or does not exist.")
            if p.used_at:
                raise HTTPException(status_code=409, detail="This preview was already used. Preview again.")
            if (p.expires_at or "") < _now():
                raise HTTPException(status_code=409, detail="This preview is out of date. Preview again.")
            if sorted(p.review_ids or []) != ids:
                raise HTTPException(status_code=409, detail="The lines to push are not the ones previewed. Preview again.")
            if bool(p.live) != live or p.source != ("intacct" if use_intacct else "ledger"):
                raise HTTPException(status_code=409, detail="The push switch changed since the preview. Preview again.")
            rows = []
            for i in ids:
                r = _get_review(db, i, reach, lock=True)
                stale = _stale_push(db, r)
                if r.reclass_status not in _EDITABLE and not stale:
                    raise HTTPException(status_code=409, detail=f"{_label(r)} is {r.reclass_status or 'not waiting'} - only a reclass awaiting the bookkeeper is pushed.")
                _must_reach_move(r, reach)
                if not assumptions.AMA_BOOKKEEPER_MAY_APPROVE_OWN and (r.proposed_by or "").lower() == me:
                    raise HTTPException(status_code=403, detail="Another bookkeeper has to approve a reclass you proposed.")
                rows.append({**_rv(r), "status": r.reclass_status if r.reclass_status in _EDITABLE else ama_review.AWAITING})
                if live:
                    r.reclass_status, r.push_started_at, r.push_error = ama_review.PUSHING, _now(), ""
            p.used_at = _now()
            job = ama_push_queue.out(ama_push_queue.add(db, me, rows, reach, live, preview_id)) if body.background else None
            planned, closed = list(p.entries or []), _closed_through(db)
            db.commit()
            return rows, planned, closed, job
        finally:
            db.close()
    rvs, planned, closed, job = await asyncio.to_thread(claim)
    if job:
        ama_push_queue.start(job["id"])
        return {"job": job}
    by_id = {rv["id"]: rv for rv in rvs}

    # 12/23/2026 (Neil: "we need to up the speed"; Urmi's screens full of
    # "Not tried"): each entry is pushed on its own - read again, sent, read
    # back - READ_AT_ONCE at a time. One that does not go through no longer
    # stops the others: an entry is never sent unless it still reads exactly
    # as previewed, so the others do not depend on it.
    gate = asyncio.Semaphore(READ_AT_ONCE)

    async def push_one(entry):
        group = [by_id[i] for i in entry.get("reviewIds") or [] if i in by_id]
        async with gate:
            res = await _push_entry(entry, group, use_intacct, closed, me, live)
            # Written down entry by entry: a server that stops loses no answer it had.
            return res, await asyncio.to_thread(_record, [res], me, reach, preview_id, live, use_intacct)
    done = await asyncio.gather(*(push_one(e) for e in planned))
    results, reviews = [res for res, _ in done], [rv for _, said in done for rv in said]
    summary = [_result(res) for res in results]
    # An unconfirmed push is answered like any result, never as an error: Intacct
    # took it, and an error read "Did not go through" and left the line ready to
    # push again (Charmi, 12/23/2026, IA-1311080).
    if any(s["outcome"] in ("failed", "stale") for s in summary) and len(ids) == 1:
        bad = summary[0]
        raise HTTPException(status_code=424 if bad["outcome"] != "stale" else 409, detail=ama_push_help.sentence(bad["help"]) or "The push did not go through.")
    return {"dryRun": not live, "results": summary, "reviews": reviews, **({"review": reviews[0]} if len(reviews) == 1 else {})}



# Neil, 12/23/2026 ("Yes fold into push"; Visesh: "5 entries to 200 ... this
# needs to be fast"): ONE press. Each entry is read from Intacct, checked by
# the same rules a preview runs (entry_problems, line_problem, amounts and
# fields unchanged, the entities still balance) and, with nothing in the way,
# sent and read back - one read, not a preview's read and then a push's. An
# entry with a reason not to go is HELD: nothing is sent and its lines stay
# waiting with the reason. The screen sends the picked lines PUSH_NOW_MAX at a
# time and counts them as they land; at most AMA_PUSH_BATCH_LIMIT a press.
PUSH_NOW_MAX = 10


class PushNowBody(BaseModel):
    ids: list[str]
    background: bool = False        # answer at once; a push job finishes it (ama_push_queue)


@router.post("/reviews/push-now")
async def push_now(body: PushNowBody, who: dict = Depends(caller)):
    """Read, check and push these lines' entries in one step (no separate
    preview). {dryRun, results: [{entryNo, key, outcome, error}], reviews}.
    outcome: edited | already_done | dry_run | held | failed | unconfirmed."""
    ids = sorted({str(i or "").strip() for i in (body.ids or []) if str(i or "").strip()})
    if not ids:
        raise HTTPException(status_code=400, detail="Pick the reclasses to push.")
    if body.background and len(ids) > assumptions.AMA_PUSH_BATCH_LIMIT:
        raise HTTPException(status_code=400, detail=f"At most {assumptions.AMA_PUSH_BATCH_LIMIT} lines a push.")
    if not body.background and len(ids) > PUSH_NOW_MAX:
        raise HTTPException(status_code=400, detail=f"At most {PUSH_NOW_MAX} lines a call - the screen sends them in turns.")
    if any(not _UUID.match(i) for i in ids):
        raise HTTPException(status_code=400, detail="ids must be reclass ids.")
    live, use_intacct = _live_and_source()
    reach = await _reach(who)
    me = who["email"]

    def claim():
        db = SessionLocal()
        try:
            _must_keep(db, me)
            rows = []
            for i in ids:
                r = _get_review(db, i, reach, lock=True)
                stale = _stale_push(db, r)
                if r.reclass_status not in _EDITABLE and not stale:
                    raise HTTPException(status_code=409, detail=f"{_label(r)} is {r.reclass_status or 'not waiting'} - only a reclass awaiting the bookkeeper is pushed.")
                _must_reach_move(r, reach)
                if not assumptions.AMA_BOOKKEEPER_MAY_APPROVE_OWN and (r.proposed_by or "").lower() == me:
                    raise HTTPException(status_code=403, detail="Another bookkeeper has to approve a reclass you proposed.")
                rows.append({**_rv(r), "status": r.reclass_status if r.reclass_status in _EDITABLE else ama_review.AWAITING})
                if live:
                    r.reclass_status, r.push_started_at, r.push_error = ama_review.PUSHING, _now(), ""
            job = ama_push_queue.out(ama_push_queue.add(db, me, rows, reach, live)) if body.background else None
            db.commit()
            return rows, job
        finally:
            db.close()
    rvs, job = await asyncio.to_thread(claim)
    if job:
        ama_push_queue.start(job["id"])
        return {"job": job}
    results, reviews = await _send_now(rvs, me, reach, live, use_intacct)
    return {"dryRun": not live, "results": [_result(r) for r in results], "reviews": reviews}


async def _books_closed() -> str:
    def work():
        db = SessionLocal()
        try:
            return _closed_through(db)
        finally:
            db.close()
    return await asyncio.to_thread(work)


async def send_lines(rvs: list[dict], me: str, reach: Optional[set], live: bool, use_intacct: bool, preview_id: str, before, after) -> None:
    """A push job's lines (ama_push_queue), already marked Pushing: exactly
    what a push that is waited for does, each entry written down as it ends."""
    if not preview_id:
        for i in range(0, len(rvs), PUSH_NOW_MAX):
            await _send_now(rvs[i:i + PUSH_NOW_MAX], me, reach, live, use_intacct, before, after)
        return
    by_id = {rv["id"]: rv for rv in rvs}

    def entries():
        db = SessionLocal()
        try:
            p = db.get(models.AccountingAmaPushPreview, preview_id)
            return list((p.entries if p else None) or [])
        finally:
            db.close()
    closed, gate = await _books_closed(), asyncio.Semaphore(READ_AT_ONCE)

    async def one(entry):
        group = [by_id[i] for i in entry.get("reviewIds") or [] if i in by_id]
        if not group:
            return
        async with gate:
            res = await _push_entry(entry, group, use_intacct, closed, me, live, before)
            await asyncio.to_thread(_record, [res], me, reach, preview_id, live, use_intacct)
            await after(res)
    await asyncio.gather(*(one(e) for e in await asyncio.to_thread(entries)))


async def _send_now(rvs: list[dict], me: str, reach: Optional[set], live: bool, use_intacct: bool, before=None, after=None) -> tuple[list, list]:
    """Read, check, send and write down these lines' entries: (results, reviews)."""
    ids = sorted(rv["id"] for rv in rvs)
    by_id = {rv["id"]: rv for rv in rvs}
    plan = await _plan(rvs, use_intacct, await _books_closed(), me)
    # What each entry changes, kept as a preview already used: Push History,
    # its Undo and Edit & Push Again read a push's changes from it.
    preview_id = str(uuid.uuid4())

    def keep():
        db = SessionLocal()
        try:
            now = _now()
            db.add(models.AccountingAmaPushPreview(
                id=preview_id, created_by=me, created_at=now, expires_at=now, used_at=now, review_ids=ids,
                source="intacct" if use_intacct else "ledger", live=live,
                entries=[{k: e[k] for k in ("key", "entryNo", "fingerprint", "before", "update", "changes", "reviewIds", "alreadyDone")}
                         for e in plan if not e["problems"]]))
            db.commit()
        finally:
            db.close()
    await asyncio.to_thread(keep)
    gate = asyncio.Semaphore(READ_AT_ONCE)

    async def one(f):
        res = {**blank_result(f, [by_id[i] for i in f["ids"] if i in by_id]), "before": f["before"]}
        async with gate:
            if f["problems"]:
                res["outcome"], res["error"] = "held", " ".join(f["problems"])
            else:
                await _send_planned(f, res, live, before)
            # Written down entry by entry: a server that stops loses no answer it had.
            said = await asyncio.to_thread(_record, [res], me, reach, preview_id, live, use_intacct)
            if after:
                await after(res)
            return res, said
    done = await asyncio.gather(*(one(f) for f in plan))
    return [res for res, _ in done], [rv for _, said in done for rv in said]


@router.get("/push-jobs")
async def push_jobs(who: dict = Depends(caller)):
    """The caller's pushes under way, and the finished ones not put away yet."""
    def work():
        db = SessionLocal()
        try:
            jobs = ama_push_queue.mine(db, who["email"])
            for j in jobs:                  # a finished one brings its lines as they stand now
                rows = db.query(models.AccountingAmaLineReview).filter(models.AccountingAmaLineReview.id.in_(j["reviewIds"])).all() if j["state"] == ama_push_queue.DONE else []
                j["reviews"] = [_detail(db, r) for r in rows]
            return {"jobs": jobs}
        finally:
            db.close()
    return await asyncio.to_thread(work)


@router.post("/push-jobs/{job_id}/seen")
async def push_job_seen(job_id: str, who: dict = Depends(caller)):
    """The result was read: a finished push is not shown again."""
    def work():
        db = SessionLocal()
        try:
            j = db.query(models.AccountingAmaPushJob).filter(models.AccountingAmaPushJob.id == job_id, models.AccountingAmaPushJob.by == who["email"]).first()
            if j is None:
                raise HTTPException(status_code=404, detail="That push is not yours or does not exist.")
            if j.state == ama_push_queue.DONE and not j.seen_at:
                j.seen_at = _now()
                db.commit()
            return {"ok": True}
        finally:
            db.close()
    return await asyncio.to_thread(work)


@router.post("/reviews/{review_id}/checked")
async def mark_checked(review_id: str, who: dict = Depends(caller)):
    """Check In Intacct, settled by a person: the change is in Intacct and
    they looked (12/23/2026, IA-1304724 - Intacct gave the lines new record
    numbers, so Nexus asked for the bank match to be checked, with no way to
    say it was). The line is marked pushed; nothing is sent."""
    reach = await _reach(who)
    me = who["email"]

    def work():
        db = SessionLocal()
        try:
            _must_keep(db, me)
            r = _get_review(db, review_id, reach, lock=True)
            if r.reclass_status != CHECK:
                raise HTTPException(status_code=409, detail="Only a change waiting to be checked in Intacct is marked checked.")
            now = _now()
            r.reclass_status, r.approved_by, r.approved_at, r.push_error, r.updated_at = ama_review.PUSHED, me, now, "", now
            r.push_mode = r.push_mode or "edit"
            bell_accounting.settle_reclass(db, r.id)
            ama_review.log(r, me, "Checked in Intacct - the change is there; marked pushed", now)
            if r.to_account:
                _resolve_threads(db, r, me, f"Resolved - moved to account {r.to_account} on the original entry ({r.reclass_ref})", now)
            db.commit()
            return _detail(db, r)
        finally:
            db.close()
    return await asyncio.to_thread(work)

@router.get("/push-log")
async def push_log(review: Optional[str] = None, who: dict = Depends(caller)):
    """The push log (newest first) - bookkeepers. `review` narrows it to one
    reclass. Read-only: the log is never changed."""
    reach = await _reach(who)
    me = who["email"]

    def work():
        db = SessionLocal()
        try:
            _must_keep(db, me)
            if review:
                _get_review(db, review, reach)
            q = db.query(models.AccountingAmaPushLog).order_by(models.AccountingAmaPushLog.at.desc())
            rows = [x for x in q.limit(500).all() if not review or review in (x.review_ids or [])]
            # Only the pushes whose every line they reach, as Push History shows them.
            ids = {i for x in rows for i in (x.review_ids or [])} if reach is not None else set()
            reviews = {r.id: r for r in db.query(models.AccountingAmaLineReview).filter(models.AccountingAmaLineReview.id.in_(ids)).all()} if ids else {}
            rows = [x for x in rows if _log_visible(x, reviews, reach)][:100]
            names = _names(db, [x.by for x in rows])
            return [{"at": x.at, "by": x.by, "byName": names.get((x.by or "").lower(), ""), "entryKey": x.entry_key, "entryNo": x.entry_no,
                     "mode": x.mode, "source": x.source, "outcome": x.outcome, "error": x.error, "response": x.response,
                     "sent": x.sent or {}, "reviewIds": x.review_ids or []} for x in rows]
        finally:
            db.close()
    return {"log": await asyncio.to_thread(work)}


@router.get("/reviews/export.csv")
async def export_csv(id: Optional[str] = None, who: dict = Depends(caller)):
    """The approved reclasses recorded for import (or one, by id, whatever
    how it was pushed) as an Intacct GL import file - bookkeepers."""
    reach = await _reach(who)
    me = who["email"]

    def work():
        db = SessionLocal()
        try:
            _must_keep(db, me)
            if id:
                rows = [_get_review(db, id, reach)]
                if rows[0].reclass_status != ama_review.PUSHED:
                    raise HTTPException(status_code=409, detail="Only an approved reclass goes into the import file.")
            else:
                rows = [r for r in db.query(models.AccountingAmaLineReview)
                        .filter(models.AccountingAmaLineReview.reclass_status == ama_review.PUSHED,
                                models.AccountingAmaLineReview.push_mode == "import")
                        .order_by(models.AccountingAmaLineReview.approved_at).all()
                        if reach is None or (r.entity_code or "") in reach]
            return intacct_gl.to_csv([_entry_of(r) for r in rows])
        finally:
            db.close()
    text = await asyncio.to_thread(work)
    return Response(content=text, media_type="text/csv",
                    headers={"Content-Disposition": 'attachment; filename="ama-reclasses-intacct-gl.csv"'})


# ── Push Reclasses: its own page (Neil, 12/21/2026) ──────────────────────────
# "instead of making this pop up, you should turn this into a totally
# different page, so we still have the option to filter ... we might be
# doing hundreds at the same time"; "is there a history anywhere? ... we need
# to see so that we can audit that"; "we need an option for undo and edit".
# Read-only lists here; Undo and Edit & Push Again only STAGE a change (the
# same AMA change record, through Reclassify's _stage_rows) - it then goes
# through the ordinary POST /reviews/preview and /reviews/push, so the closed
# period, the entity checks and the read-back are the ones every push takes.
#
#   - GET  /accounting/ask/push-ready     every change waiting to be pushed.
#   - GET  /accounting/ask/push-history   the push log, filtered and paged.
#   - POST /accounting/ask/push-log/{id}/undo   stage the lines back as the log's before.
#   - POST /accounting/ask/push-log/{id}/edit   stage a new change on the lines as pushed.
_PACIFIC = "America/Los_Angeles"
_HISTORY_PAGE = 100
# What a log row's outcome reads as, and the filter it answers to.
OUTCOME_GROUP = {"edited": "pushed", "already_done": "pushed", "failed": "failed", "stale": "failed", "held": "failed",
                 "unconfirmed": "check", "dry_run": "dry_run"}


def _pacific_day(at: str) -> str:
    """A UTC stamp's day on the company's clock (YYYY-MM-DD)."""
    from zoneinfo import ZoneInfo
    try:
        return datetime.fromisoformat((at or "").replace("Z", "+00:00")).astimezone(ZoneInfo(_PACIFIC)).date().isoformat()
    except ValueError:
        return (at or "")[:10]


def _ready_changes(r: models.AccountingAmaLineReview) -> list[dict]:
    """A waiting change, field by field: what the line holds as Nexus last
    read it (when Nexus knows) and what it becomes. The preview reads the
    real before from Intacct."""
    out = []
    if r.to_account:
        out.append({"label": "Account", "before": " ".join(x for x in (r.account_no, r.account_title) if x),
                    "after": " ".join(x for x in (r.to_account, r.to_account_title) if x)})
    known = {"location": r.entity_code or "", "department": r.department_id or ""}
    for f, v in ama_review.field_changes(_rv(r)).items():
        kind = v["kind"]
        out.append({"label": ama_review.LINE_FIELDS[kind][1], "before": known.get(kind, ""),
                    "after": " ".join(x for x in (v["id"], v.get("name") or "") if x)})
    if r.new_memo:
        out.append({"label": "Memo", "before": "", "after": r.new_memo})
    return out


def _last_read(db: Session, rows: list) -> dict:
    """{review id: (its entry as the last push read it, what that push sent)},
    for the changes whose last push did not go through (it names the entry's
    other side and what Intacct held about a card charge). A charge pushed on
    its own is logged under its card transaction, so its entry number is
    looked for too."""
    keys = {re.sub(r"^IA-", "", r.entry_no or "") for r in rows} - {""}
    numbers = {r.entry_no for r in rows if r.entry_no}
    if not keys:
        return {}
    out: dict = {}
    want = {r.id for r in rows}
    for x in (db.query(models.AccountingAmaPushLog)
              .filter(or_(models.AccountingAmaPushLog.entry_key.in_(keys), models.AccountingAmaPushLog.entry_no.in_(numbers)))
              .order_by(models.AccountingAmaPushLog.at.desc()).all()):
        for i in x.review_ids or []:
            if i in want:
                out.setdefault(i, (x.before or {}, x.sent or {}))
    return out


@router.get("/push-ready")
async def push_ready(who: dict = Depends(caller)):
    """Every change waiting to be pushed that the caller reaches (Awaiting
    Bookkeeper or Check In Intacct - the ones the push takes), newest first.
    A person who may not push gets `mayPush: false` and no rows."""
    reach = await _reach(who)
    me = who["email"]

    def work():
        db = SessionLocal()
        try:
            who_push = ama_review.pushers(db)
            base = {"limit": assumptions.AMA_PUSH_BATCH_LIMIT, "live": bool(assumptions.AMA_PUSH_TO_INTACCT),
                    "mode": assumptions.AMA_RECLASS_MODE, "me": me}
            if me not in who_push:
                return {**base, "mayPush": False, "rows": []}
            pushing = ama_push_queue.open_ids(db)      # still listed, as Pushing, until Intacct confirms
            rows = [r for r in db.query(models.AccountingAmaLineReview)
                    .filter(or_(models.AccountingAmaLineReview.reclass_status.in_(_EDITABLE), models.AccountingAmaLineReview.id.in_(pushing))).all()
                    if reach is None or (r.entity_code or "") in reach]
            rows.sort(key=lambda r: (r.proposed_at or "", r.id), reverse=True)
            names = _names(db, [e for r in rows for e in (r.proposed_by,)])
            own_blocked = not assumptions.AMA_BOOKKEEPER_MAY_APPROVE_OWN
            read = _last_read(db, [r for r in rows if r.push_error])
            out = []
            for r in rows:
                o = ama_review.review_out(r, names, who_push)
                o.pop("history", None)
                if r.id in read:
                    o["pushHelp"] = _help("unconfirmed" if r.reclass_status == CHECK else "", r.push_error, ama_push_help.row_of(r), *read[r.id])
                o["changes"] = _ready_changes(r)
                o["undoOf"] = r.undo_of or ""
                o["pushing"] = r.id in pushing
                o["blocked"] = "Another bookkeeper has to approve a change you proposed." if own_blocked and (r.proposed_by or "").lower() == me else ""
                out.append(o)
            return {**base, "mayPush": True, "rows": out}
        finally:
            db.close()
    return await asyncio.to_thread(work)


def _change_rows(c: dict) -> list[dict]:
    """One preview change (ama_review.changes_of) as {label, before, after} rows."""
    out = []
    if (c.get("accountAfter") or "") != (c.get("accountBefore") or ""):
        out.append({"kind": "account", "label": "Account", "before": c.get("accountBefore") or "", "beforeName": c.get("accountBeforeTitle") or "",
                    "after": c.get("accountAfter") or "", "afterName": c.get("accountAfterTitle") or ""})
    for kind, label in (("vendor", "Vendor"), ("customer", "Customer")):
        b, a = c.get(f"{kind}Before") or "", c.get(f"{kind}After") or ""
        if a != b:
            out.append({"kind": kind, "label": label, "before": b, "beforeName": "", "after": a, "afterName": ""})
    for f in c.get("fields") or []:
        out.append({"kind": f.get("kind") or "", "label": f.get("label") or "", "before": f.get("before") or "", "beforeName": "",
                    "after": f.get("after") or "", "afterName": f.get("afterName") or ""})
    mb, ma = c.get("memoBefore") or "", c.get("memoAfter") or ""
    if ma != mb:
        out.append({"kind": "memo", "label": "Memo", "before": mb, "beforeName": "", "after": ma, "afterName": ""})
    return out


def _log_changes(x: models.AccountingAmaPushLog, previews: dict) -> list[dict]:
    """What a push changed, line by line, as the preview it pushed showed it
    (the push sends only a preview whose entry still read the same)."""
    p = previews.get(x.preview_id or "")
    entry = next((e for e in (p.entries if p else None) or [] if str(e.get("key")) == str(x.entry_key)), None)
    return list((entry or {}).get("changes") or [])


def _log_visible(x: models.AccountingAmaPushLog, reviews: dict, reach: Optional[set]) -> bool:
    """A log row is shown to someone who reaches every line it pushed."""
    if reach is None:
        return True
    ids = list(x.review_ids or [])
    return bool(ids) and all(i in reviews and (reviews[i].entity_code or "") in reach for i in ids)


def _undo_state(x: models.AccountingAmaPushLog, undos: list) -> Optional[dict]:
    """The Undo staged for a log row: waiting, being pushed, or done."""
    if not undos:
        return None
    states = {u.reclass_status or "" for u in undos}
    state = ("pushed" if states <= {ama_review.PUSHED} else "check" if ama_review.CHECK in states
             else "pushing" if ama_review.PUSHING in states else "waiting" if states & {ama_review.AWAITING} else "withdrawn")
    return {"state": state, "ids": sorted(u.id for u in undos if (u.reclass_status or "") in _EDITABLE),
            "by": undos[0].proposed_by or "", "at": max(u.proposed_at or "" for u in undos)}


def _is_undo(x: models.AccountingAmaPushLog, reviews: dict) -> bool:
    return any((r.undo_of or "") and (r.proposed_at or "") <= (x.at or "") for r in (reviews.get(i) for i in x.review_ids or []) if r)


def _why_not_undo(x: models.AccountingAmaPushLog, changes: list, is_undo: bool, undo: Optional[dict]) -> str:
    if x.outcome != "edited" or x.mode != "live":
        return "Only a push that edited Intacct can be undone."
    if is_undo:
        return "This push was itself an Undo. Change the line again instead."
    if not changes:
        return "Nexus does not have this push's preview, so it cannot tell what to put back."
    if undo and undo["state"] in ("pushed", "pushing", "check"):
        return "This push has already been undone."
    return ""


def _history_rows(db: Session, logs: list, reach: Optional[set]) -> list[dict]:
    ids = {i for x in logs for i in (x.review_ids or [])}
    reviews = {r.id: r for r in db.query(models.AccountingAmaLineReview).filter(models.AccountingAmaLineReview.id.in_(ids)).all()} if ids else {}
    logs = [x for x in logs if _log_visible(x, reviews, reach)]
    pids = {x.preview_id for x in logs if x.preview_id}
    previews = {p.id: p for p in db.query(models.AccountingAmaPushPreview).filter(models.AccountingAmaPushPreview.id.in_(pids)).all()} if pids else {}
    log_ids = [x.id for x in logs]
    undos: dict = {}
    if log_ids:
        for u in db.query(models.AccountingAmaLineReview).filter(models.AccountingAmaLineReview.undo_of.in_(log_ids)).all():
            undos.setdefault(u.undo_of, []).append(u)
    out = []
    for x in logs:
        changes = _log_changes(x, previews)
        is_undo = _is_undo(x, reviews)
        undo = _undo_state(x, undos.get(x.id, []))
        why = _why_not_undo(x, changes, is_undo, undo)
        first = reviews.get((x.review_ids or [""])[0])
        out.append({
            "id": x.id, "at": x.at, "day": _pacific_day(x.at), "by": x.by, "entryKey": x.entry_key, "entryNo": x.entry_no,
            "mode": x.mode, "source": x.source, "outcome": x.outcome, "group": OUTCOME_GROUP.get(x.outcome, x.outcome), "error": x.error or "",
            "help": _help(x.outcome, x.error, ama_push_help.row_of(first) if first else None, x.before, x.sent),
            "reviewIds": list(x.review_ids or []), "entity": (first.entity_code if first else "") or "",
            "description": (first.description if first else "") or "", "date": (first.entry_date if first else "") or "",
            "lines": [{"reviewId": c.get("reviewId") or "", "lineNo": c.get("lineNo") or "", "amount": c.get("amount") or 0,
                       "reclassRef": c.get("reclassRef") or "", "changes": _change_rows(c)} for c in changes],
            "isUndo": is_undo, "undo": undo, "mayUndo": not why and not (undo and undo["state"] == "waiting"), "whyNotUndo": why,
            "mayEdit": x.outcome in ("edited", "already_done") and x.mode == "live" and bool(changes),
        })
    return out


@router.get("/push-history")
async def push_history(from_: Optional[str] = Query(None, alias="from"), to: Optional[str] = None, by: Optional[str] = None,
                       outcome: Optional[str] = None, q: Optional[str] = None, offset: int = 0, limit: int = _HISTORY_PAGE,
                       who: dict = Depends(caller)):
    """Every push-log row the caller reaches (bookkeepers, as GET /push-log),
    newest first: when, who, the entry, what changed line by line (before ->
    after), the outcome, and whether it may be undone. `from` / `to` are
    Pacific days; `outcome` = pushed | failed | check | dry_run. Read-only."""
    reach = await _reach(who)
    me = who["email"]
    f, t = _text(from_, 10), _text(to, 10)
    if (f and not _ISO.match(f)) or (t and not _ISO.match(t)):
        raise HTTPException(status_code=400, detail="Dates must be dates (YYYY-MM-DD).")
    who_by = (_text(by, 200) or "").lower()
    group = _text(outcome, 20)
    words = [w for w in (_text(q, 200) or "").lower().split() if w]
    offset, limit = max(0, int(offset or 0)), max(1, min(int(limit or _HISTORY_PAGE), 500))

    def work():
        db = SessionLocal()
        try:
            _must_keep(db, me)
            qy = db.query(models.AccountingAmaPushLog)
            # A day's stamps run from about 08:00 UTC that day to 08:00 the next: widen, then cut by the Pacific day.
            if f:
                qy = qy.filter(models.AccountingAmaPushLog.at >= (datetime.fromisoformat(f) - timedelta(days=1)).date().isoformat())
            if t:
                qy = qy.filter(models.AccountingAmaPushLog.at < (datetime.fromisoformat(t) + timedelta(days=2)).date().isoformat())
            if who_by:
                qy = qy.filter(models.AccountingAmaPushLog.by == who_by)
            logs = qy.order_by(models.AccountingAmaPushLog.at.desc(), models.AccountingAmaPushLog.id).all()
            logs = [x for x in logs if (not f or _pacific_day(x.at) >= f) and (not t or _pacific_day(x.at) <= t)
                    and (not group or OUTCOME_GROUP.get(x.outcome, x.outcome) == group)]
            rows = _history_rows(db, logs, reach)
            if words:
                rows = [r for r in rows if all(w in " ".join([r["entryNo"], r["description"], r["entity"], r["error"]]
                                                             + [f"{c['before']} {c['beforeName']} {c['after']} {c['afterName']}" for ln in r["lines"] for c in ln["changes"]]).lower()
                                               for w in words)]
            people = sorted({x.by for x in db.query(models.AccountingAmaPushLog.by).distinct().all() if x.by})
            names = _names(db, [*people, *(r["by"] for r in rows), *((r["undo"] or {}).get("by", "") for r in rows)])
            page = rows[offset:offset + limit]
            for r in page:
                r["byName"] = names.get((r["by"] or "").lower(), "")
                if r["undo"]:
                    r["undo"]["byName"] = names.get((r["undo"]["by"] or "").lower(), "")
            return {"total": len(rows), "offset": offset, "limit": limit, "rows": page, "limitPerPush": assumptions.AMA_PUSH_BATCH_LIMIT,
                    "live": bool(assumptions.AMA_PUSH_TO_INTACCT),
                    "people": [{"email": e, "name": names.get(e, "")} for e in people]}
        finally:
            db.close()
    return await asyncio.to_thread(work)


class EditLine(BaseModel):
    reviewId: str
    account: Optional[dict] = None            # {id, name}: the line's account as it should be
    fields: Optional[dict] = None             # {kind: {id, name}} for ama_review.LINE_FIELDS
    memo: Optional[str] = ""


class EditBody(BaseModel):
    lines: list[EditLine]


def _load_log(log_id: str, reach: Optional[set], me: str) -> tuple:
    db = SessionLocal()
    try:
        _must_keep(db, me)
        x = db.query(models.AccountingAmaPushLog).filter(models.AccountingAmaPushLog.id == log_id).first()
        if not x:
            raise HTTPException(status_code=404, detail="That push is not in the log.")
        row = next(iter(_history_rows(db, [x], reach)), None)
        if row is None:
            raise HTTPException(status_code=404, detail="That push is not in the log.")
        reviews = {r.id: r for r in db.query(models.AccountingAmaLineReview).filter(models.AccountingAmaLineReview.id.in_(x.review_ids or [])).all()}
        db.expunge_all()
        return x, row, reviews
    finally:
        db.close()


async def _pushed_line_in_intacct(r: models.AccountingAmaLineReview, account: str) -> Optional[dict]:
    """A pushed line read from Intacct itself, shaped as a ledger line, when
    the ledger copy cannot show it (12/24/2026, Priyanka: Undo and Edit & Push
    Again refused). A push edits the entry, so the ledger drops its copy and
    stores it again under a new id, or still holds the old one - the same gap
    a push reads around (_read_one). Only the ONE line on `account` with the
    same amount counts; None when it cannot be told. Reads only."""
    if not intacct_client.configured():
        return None
    got = await _read_from_intacct({**_rv(r), "accountNo": account, "toAccount": account})
    if got is None:
        return None
    batch, idx = got
    line = batch["lines"][idx]
    amount = ama_review.signed(line)
    return {"id": r.line_id, "gl_code": account, "account_name": line.get("accountTitle") or "", "description": line.get("memo") or "",
            "location": line.get("location") or r.entity_code or "", "department": line.get("department") or "",
            "debit": max(amount, 0.0), "credit": max(-amount, 0.0)}


async def _lines_now_of(row: dict, reviews: dict) -> list[tuple[dict, dict, dict]]:
    """Each line of a push as the books hold it now: (its log line, its
    review, the staged line fields). The line must still read as the push
    left it, in the ledger copy or in Intacct - else it was changed since."""
    from routers.accounting_reclassify import LinePick, _clean_line, _now_line
    out, behind = [], []
    for ln in row["lines"]:
        r = reviews.get(ln["reviewId"])
        if r is None:
            behind.append(row["entryNo"])
            continue
        acct_after = next((c["after"] for c in ln["changes"] if c["kind"] == "account"), "") or r.to_account or r.account_no
        if ama_review.charge_no(r.line_id):
            # A charge is not a ledger line: it is read again, by its own number, when it is pushed.
            data = {"lines": [ama_review.charge_now(r.line_id, acct_after, r.amount, r.entity_code or "", r.department_id or "", r.field_changes)]}
        else:
            try:
                data = await accounting._acct_get("/api/internal/entry", {"id": r.entry_id})
            except HTTPException:
                data = {}
        hit = ama_review.line_now(data.get("lines") or [], r.line_id, acct_after, r.amount)
        if not hit or str(hit.get("gl_code") or "") != acct_after:
            hit = await _pushed_line_in_intacct(r, acct_after)
        if not hit:
            behind.append(r.entry_no or row["entryNo"])
            continue
        base = {"entryId": r.entry_id, "entryNo": r.entry_no, "date": r.entry_date, "vendor": "", "description": r.description or ""}
        now = _now_line(base, hit)
        fields = _clean_line(LinePick(id=now["id"], entryId=r.entry_id, entryNo=r.entry_no, accountNo=now["accountNo"], accountTitle=now["accountTitle"],
                                      date=r.entry_date, amount=now["amount"], description=now["description"], entity=now["entity"],
                                      department=now["department"]))
        out.append((ln, r, fields))
    if behind:
        names = sorted(set(behind))
        raise HTTPException(status_code=409, detail=(
            f"Entr{'y' if len(names) == 1 else 'ies'} {', '.join(names[:5])}{' and more' if len(names) > 5 else ''} could not be found in the books as "
            "pushed - the books may not have caught up with Intacct yet, or the line was changed again since. Try again in a few minutes, or change it in Intacct."))
    return out


def _stage_now(log_id: str, reach: Optional[set], me: str, staged: list, note: str, undo: bool) -> dict:
    from routers.accounting_reclassify import _stage_rows
    db = SessionLocal()
    try:
        _must_keep(db, me)
        if undo:
            # Checked again inside the write: two presses never stage two Undos.
            x = db.query(models.AccountingAmaPushLog).filter(models.AccountingAmaPushLog.id == log_id).first()
            again = _undo_state(x, db.query(models.AccountingAmaLineReview).filter(models.AccountingAmaLineReview.undo_of == log_id).all())
            if again and again["state"] != "withdrawn":
                raise HTTPException(status_code=409, detail="This push already has an Undo. Push it from the history.")
        now = _now()
        rows = _stage_rows(db, me, staged, now, note, undo_of=log_id if undo else "")
        for r in rows:
            _must_reach_move(r, reach)
        db.commit()
        return {"reviewIds": [r.id for r in rows], "pushLimit": assumptions.AMA_PUSH_BATCH_LIMIT}
    finally:
        db.close()


@router.post("/push-log/{log_id}/undo")
async def undo_push(log_id: str, who: dict = Depends(caller)):
    """Put a push back: each line it changed gets a change to what the line
    held before (the preview the push sent), staged on AMA's change record -
    then previewed and pushed like any other (POST /reviews/preview,
    /reviews/push). Nothing goes to Intacct from here. Who: the people who
    may push. A field that was empty before cannot be emptied by a push, so
    such a push is refused with the reason (put it back in Intacct)."""
    reach = await _reach(who)
    me = who["email"]
    x, row, reviews = await asyncio.to_thread(_load_log, log_id, reach, me)
    if row["whyNotUndo"]:
        raise HTTPException(status_code=409, detail=row["whyNotUndo"])
    if row["undo"] and row["undo"]["state"] == "waiting":
        return {"reviewIds": row["undo"]["ids"], "pushLimit": assumptions.AMA_PUSH_BATCH_LIMIT, "existing": True}
    found = await _lines_now_of(row, reviews)
    staged, empty = [], []
    for ln, r, fields in found:
        acct, title, picks, memo = "", "", {}, ""
        for c in ln["changes"]:
            if not c["before"]:
                empty.append(f"{c['label']} on entry {r.entry_no or row['entryNo']}")
            elif c["kind"] == "account":
                acct, title = c["before"], c["beforeName"]
            elif c["kind"] == "memo":
                memo = c["before"][:1000]
            elif c["kind"] in ama_review.LINE_FIELDS:
                picks[c["kind"]] = {"id": c["before"], "name": c["beforeName"]}
        if acct or picks or memo:
            staged.append((fields, acct, title, picks, memo))
    if empty:
        raise HTTPException(status_code=409, detail=(
            f"{'; '.join(empty[:5])} {'was' if len(empty) == 1 else 'were'} empty before this push, and a push cannot empty a field. "
            "Put it back in Intacct."))
    if not staged:
        raise HTTPException(status_code=400, detail="Nothing in this push to put back.")
    return await asyncio.to_thread(_stage_now, log_id, reach, me, staged, f"Undo of the push of entry {row['entryNo'] or row['entryKey']}", True)


@router.post("/push-log/{log_id}/edit")
async def edit_push(log_id: str, body: EditBody, who: dict = Depends(caller)):
    """Edit & Push Again: a new change on the lines of a push, as the books
    hold them now (each line's account, its other fields, its memo), staged
    on AMA's change record and then previewed and pushed like any other."""
    reach = await _reach(who)
    me = who["email"]
    x, row, reviews = await asyncio.to_thread(_load_log, log_id, reach, me)
    if not row["mayEdit"]:
        raise HTTPException(status_code=409, detail="Only a push that edited Intacct can be edited and pushed again.")
    want = {ln.reviewId: ln for ln in body.lines}
    if not want or set(want) - {ln["reviewId"] for ln in row["lines"]}:
        raise HTTPException(status_code=400, detail="Pick the lines of this push to change.")
    try:
        chart = {a["code"]: a["title"] for a in await _chart(who)}
    except HTTPException:
        chart = None
    found = await _lines_now_of({**row, "lines": [ln for ln in row["lines"] if ln["reviewId"] in want]}, reviews)
    staged = []
    for ln, r, fields in found:
        w = want[ln["reviewId"]]
        acct = _text(str((w.account or {}).get("id") or ""), 40)
        title = _text(str((w.account or {}).get("name") or ""), 200)
        if acct:
            if not _GL.match(acct):
                raise HTTPException(status_code=400, detail="Pick the account.")
            if chart is not None:
                if acct not in chart:
                    raise HTTPException(status_code=400, detail=f"{acct} is not an account on the ledger.")
                title = chart[acct] or title
            if acct == fields["account_no"]:
                acct, title = "", ""
        picks = {}
        for k, v in (w.fields or {}).items():
            k = str(k or "").strip().lower()
            if k not in ama_review.LINE_FIELDS or not isinstance(v, dict):
                raise HTTPException(status_code=400, detail=f"{k or 'That field'} is not a field Nexus changes on a line.")
            pid = _text(str(v.get("id") or ""), 40)
            if not pid:
                continue
            if not _PARTY.match(pid):
                raise HTTPException(status_code=400, detail=f"Pick the {ama_review.LINE_FIELDS[k][1].lower()}.")
            picks[k] = {"id": pid, "name": _text(str(v.get("name") or ""), 200)}
        if "location" in picks:
            if picks["location"]["id"] == fields["entity_code"]:
                picks.pop("location")
            else:
                await _check_location(who, picks["location"], fields["entity_code"])
        memo = _text(w.memo, 1000)
        if acct or picks or memo:
            staged.append((fields, acct, title, picks, memo))
    if not staged:
        raise HTTPException(status_code=400, detail="Pick what the lines should change to.")
    return await asyncio.to_thread(_stage_now, log_id, reach, me, staged, f"Edit & Push Again of entry {row['entryNo'] or row['entryKey']}", False)
