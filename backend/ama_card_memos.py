"""What a credit card charge on the AMA list really was (Priyanka, 12/18/2026).

Intacct's Cash Management posts card charges to the ledger as a "Batch
Summary Entry": the ledger line has no memo of its own and its description is
the batch's title. The merchant's words ("NEIL KADAKIA 1058 AMAZON
MARKETPLACE ...") are only on the credit card transaction behind it.

The way back is the one a push already uses: the line's Intacct record number
-> its journal entry -> the card transactions sharing the entry's PRBATCHKEY
-> the ONE card line with the same account, amount, location and department
(ama_review.card_line_of). Reads only: nothing here writes to Intacct.

The words are kept in accounting_ama_card_memos, one row per ledger line, so
each entry is read once. The screen never waits for Intacct: list_items shows
what is kept and hands the rest to `fill`, one worker at a time. They travel
as `cardMemo`, never as `memo` - the memo is what a push compares and sends.

Every charge (Charmi, 12/23/2026): "If there are multiple entries in Credit
card transaction, all of them need to show up in AMA. We cannot do half in
Intacct and few in Nexus." The same read keeps every charge behind the line,
and `split` lists each as a row of its own in the line's place - only when
they add up to the line to the cent, so no total moves. A combined line made
from anything else (bills, checks, deposits, expense reports) is split the
same way from Intacct's own detail view, to read only: its parts are changed
in Intacct on the bill or check itself (ama_review.DETAIL). What a person had
put on the combined line - a note, who should answer, a change waiting for
the bookkeeper - goes to each of its charges (`_carry_over`); nothing is lost
and nothing is pushed by it.
"""
from __future__ import annotations

import asyncio
import logging
import uuid
from datetime import datetime, timedelta, timezone

import ama_review
import intacct_client
import models
from database import SessionLocal

log = logging.getLogger("nexus.ama_card_memos")

FOUND, NONE = "found", "none"
RETRY_NONE = timedelta(days=7)   # a line with no single match is looked at again after this
RETRY_MOVED = timedelta(minutes=10)   # a line whose amount is not the one its charges were read for
MAX_FAILS = 3                    # reads that fail in a row end the pass; the next look at the list starts another
_HINT = "batch summary entry"

_waiting: dict[str, dict] = {}   # {ledger line id: line} still to read, on this worker
_task: asyncio.Task | None = None


def wants(line: dict) -> bool:
    """A card summary line with no words of its own."""
    return bool(line.get("lineId") and line.get("entryId") and not line.get("charge")
                and not (line.get("memo") or "").strip() and _HINT in (line.get("description") or "").lower())


def words_for(batch: dict, record_no: str) -> str:
    """The card line's words behind the journal line `record_no`, or ''. Two
    charges alike in account and amount are told apart by nothing Intacct
    gives, so they answer only when both say the same."""
    idx = next((i for i, ln in enumerate(batch.get("lines") or []) if ln.get("recordNo") == record_no), None)
    if idx is None:
        return ""
    words = {_words(t, c) for t, c in ama_review.card_lines_of(batch, idx)}
    return words.pop() if len(words) == 1 else ""


def _words(transaction: dict, line: dict) -> str:
    return (line["write"].get("DESCRIPTION") or transaction.get("description") or "").strip()


_r2 = ama_review._r2
_DIMS = ("LOCATION", "DEPARTMENT", "VENDORID", "CUSTOMERID", "EMPLOYEEID", "CLASSID", "ITEMID")


def charges_of(batch: dict, record_no: str) -> dict:
    """Every card charge behind the journal line `record_no`: {"of": the
    line's amount, "list": [...]}. The card lines on the same account, location
    and department that add up to the line to the cent - told apart by the
    other dimensions when they are needed - else an empty list: never a guess."""
    ln = next((x for x in batch.get("lines") or [] if x.get("recordNo") == record_no), None)
    if ln is None:
        return {"of": None, "list": []}
    total = ama_review.signed(ln)
    every = [(t, c, _r2(c["write"].get("PAYMENTAMOUNT"))) for t in batch.get("card") or [] for c in t.get("lines") or []
             if c["write"].get("GLACCOUNTNO") == ln.get("accountNo")]
    every = [x for x in every if x[2]]

    def same(c: dict, dims: tuple, strict: bool) -> bool:
        for d in dims:
            want, got = ama_review.line_value(ln, d), str(c["write"].get(ama_review._CARD_FIELD[d]) or "").strip()
            if want != got and (strict or (want and got)):
                return False
        return True
    side = 1 if total > 0 else -1
    tries = [[x for x in every if same(x[1], dims, strict)] for dims, strict in ((_DIMS, True), (_DIMS[:2], True), (_DIMS[:2], False))]
    # Else the one charge that is the line by itself (a push finds it the same way).
    alone = [x for x in tries[-1] if abs(abs(x[2]) - abs(total)) < 0.005]
    tries.append(alone if len(alone) == 1 else [])
    for mine in tries:
        for pick, sign in ((mine, 1), ([x for x in mine if x[2] * side > 0], 1), (mine if all(x[2] > 0 for x in mine) else [], side)):
            if pick and abs(_r2(sum(x[2] for x in pick)) * sign - total) < 0.005:
                return {"of": total, "list": [{
                    "id": ama_review.CHARGE + str(c.get("recordNo") or ""), "amount": _r2(a * sign), "memo": c["write"].get("DESCRIPTION") or "",
                    "words": _words(t, c), "vendorId": c["write"].get("VENDORID") or ""} for t, c, a in pick]}
    return {"of": total, "list": []}


def details_of(batch: dict, record_no: str, rows: list) -> dict:
    """The parts of a combined line that is not a card one (GLDETAIL rows of
    its journal line), by the same rule: they add up to it, or none."""
    ln = next((x for x in batch.get("lines") or [] if x.get("recordNo") == record_no), None)
    if ln is None:
        return {"of": None, "list": []}
    total, parts = ama_review.signed(ln), {}
    for r in rows:
        if str(r.get("GLENTRYKEY") or "").strip() != record_no or not str(r.get("RECORDNO") or "").strip():
            continue
        try:
            debit, credit = float(r.get("DEBITAMOUNT") or 0), float(r.get("CREDITAMOUNT") or 0)
            amount = abs(debit) - abs(credit) if debit or credit else abs(float(r.get("AMOUNT") or 0)) * (-1 if str(r.get("TR_TYPE")) == "-1" else 1)
        except ValueError:
            return {"of": total, "list": []}
        words = str(r.get("ENTRYDESCRIPTION") or r.get("DESCRIPTION") or "").strip()
        # By its own number: the cash and accrual books repeat a row.
        parts[str(r["RECORDNO"]).strip()] = {"id": ama_review.DETAIL + str(r["RECORDNO"]).strip(), "amount": _r2(amount), "memo": words, "words": words,
                                             "vendorId": str(r.get("VENDORID") or "").strip()}
    kept = [p for p in parts.values() if p["amount"]]
    return {"of": total, "list": kept if abs(_r2(sum(p["amount"] for p in kept)) - total) < 0.005 else []}


def _read(line_ids: dict[str, str]) -> dict[str, tuple[str, dict]]:
    """{ledger line id: (its words, its charges)} for lines of ONE entry ({line id: record no})."""
    batch = intacct_client.read_gl_batch_of_line(next(iter(line_ids.values())))
    if intacct_client.is_card_summary(batch):
        batch["card"] = intacct_client.read_card_transactions(batch["prBatchKey"])
        return {k: (words_for(batch, rec), charges_of(batch, rec)) for k, rec in line_ids.items()}
    if str(batch.get("module") or "").strip().upper() in ("", "GL", "2.GL"):
        return {k: ("", {"of": None, "list": []}) for k in line_ids}
    rows = intacct_client.read_gl_details(list(line_ids.values()))
    out = {}
    for k, rec in line_ids.items():
        got = details_of(batch, rec, rows)
        out[k] = (got["list"][0]["words"] if len(got["list"]) == 1 else "", got)
    return out


def _cut(charges, amount) -> list:
    """The kept charges, only while they are this line's."""
    got = charges or {}
    return (got.get("list") or []) if got.get("of") is not None and abs(_r2(got["of"]) - _r2(amount)) < 0.005 else []


async def split(lines: list[dict]) -> list[dict]:
    """The list with each combined line's charges in its place. A line whose
    charges are not read yet, or do not add up to it, stays as it is; so does
    one with a change on its way to Intacct or just pushed (the books have not
    caught up). A line of one charge keeps its own row, unless something was
    already put on the charge itself."""
    want = [ln for ln in lines if wants(ln)]
    if not want:
        return lines
    kept, held, own = await asyncio.to_thread(_for_split, want)
    out = []
    for ln in lines:
        parts = _cut(kept.get(ln.get("lineId")), ln.get("amount")) if wants(ln) and ln["lineId"] not in held else []
        if len(parts) < 2 and not (parts and parts[0]["id"] in own):
            out.append(ln)
            continue
        for p in parts:
            amount = _r2(p["amount"])
            out.append({**ln, "lineId": p["id"], "memo": p["memo"], "cardMemo": p["words"], "vendor": p["vendorId"] or ln.get("vendor", ""),
                        "party": p["vendorId"] or ln.get("party", ""), "amount": amount, "debit": max(amount, 0.0), "credit": max(-amount, 0.0),
                        "charge": True, "readOnly": ama_review.DETAIL_WHY if ama_review.is_detail(p["id"]) else "",
                        "summaryLineId": ln["lineId"], "summaryAmount": _r2(ln.get("amount")), "chargeCount": len(parts)})
    return out


def _for_split(want: list[dict]) -> tuple[dict, set, set]:
    """({line id: charges}, the line ids to leave whole, the charge ids with a review of their own)."""
    R = models.AccountingAmaLineReview
    db = SessionLocal()
    try:
        kept = _rows(db, [ln["lineId"] for ln in want])
        amounts = {ln["lineId"]: _r2(ln.get("amount")) for ln in want}
        ids = [k for k, r in kept.items() if (r.charges or {}).get("list")]
        charge_ids = [c["id"] for k in ids for c in kept[k].charges["list"]]
        held, own = set(), set()
        for some in _hundreds(ids):
            for r in db.query(R).filter(R.line_ref.in_(some)).all():
                s = r.reclass_status or ""
                if s in (ama_review.PUSHING, ama_review.CHECK) or (s == ama_review.PUSHED and r.to_account and _r2(r.amount) == amounts.get(r.line_ref)):
                    held.add(r.line_ref)
                elif s and any(ama_review.is_detail(c["id"]) for c in kept[r.line_ref].charges["list"]):
                    held.add(r.line_ref)          # its parts cannot take the change that waits on it
        for some in _hundreds(charge_ids):
            own |= {x for x, in db.query(R.line_ref).filter(R.line_ref.in_(some)).all()}
        return {k: r.charges for k, r in kept.items()}, held, own
    finally:
        db.close()


def _hundreds(ids: list) -> list[list]:
    return [ids[i:i + 500] for i in range(0, len(ids), 500)]


def _rows(db, ids: list[str]) -> dict:
    m = models.AccountingAmaCardMemo
    return {r.line_id: r for some in _hundreds(ids) for r in db.query(m).filter(m.line_id.in_(some)).all()}


_COPIED = ("entity_code", "entry_id", "entry_no", "account_no", "account_title", "entry_date", "department_id", "note", "note_by", "note_at",
           "reclass_status", "to_account", "to_account_title", "party_kind", "party_id", "party_name", "reclass_memo", "proposed_by", "proposed_at",
           "review_note", "new_memo", "field_changes", "answer_by", "answer_set_by", "answer_set_at")


def _carry_over(db, line_id: str, charges: list[dict]) -> None:
    """What a person had put on the combined line goes to each of its card
    charges: its row becomes the first charge's (so its bell and history stay
    with it) and the others get a copy. Only while the line stands whole and
    nothing of it is on its way to Intacct."""
    if len(charges) < 2 or any(not ama_review.charge_no(c["id"]) for c in charges):
        return
    R = models.AccountingAmaLineReview
    r = db.query(R).filter(R.line_ref == line_id).with_for_update().first()
    if r is None or (r.reclass_status or "") not in ("", ama_review.AWAITING, ama_review.SENT_BACK):
        return
    if abs(_r2(sum(c["amount"] for c in charges)) - _r2(r.amount)) >= 0.005 or db.query(R).filter(R.line_ref.in_([c["id"] for c in charges])).first():
        return
    now = datetime.now(timezone.utc).isoformat()
    whole, words, past = _r2(r.amount), r.description or "", list(r.history or [])
    said = {k: getattr(r, k) for k in _COPIED}
    for n, c in enumerate(charges):
        x = r if n == 0 else R(id=str(uuid.uuid4()), history=past, **said)
        x.line_ref = x.line_id = c["id"]
        x.amount, x.description, x.push_error, x.updated_at = c["amount"], words, "", now
        if n:
            x.reclass_ref = ama_review.new_reclass_ref() if r.reclass_ref else ""
            db.add(x)
        ama_review.log(x, r.proposed_by or r.note_by or "", f"Carried over from Intacct's combined line ({whole:z,.2f}), now listed as its {len(charges)} card charges", now)


def _kept(ids: list[str]) -> dict[str, tuple]:
    db = SessionLocal()
    try:
        return {k: (r.status, r.memo or "", r.read_at or "", r.charges) for k, r in _rows(db, ids).items()}
    finally:
        db.close()


def _keep(words: dict[str, tuple[str, dict]]) -> None:
    db = SessionLocal()
    try:
        now = datetime.now(timezone.utc).isoformat()
        for line_id, (memo, charges) in words.items():
            db.merge(models.AccountingAmaCardMemo(line_id=line_id, memo=memo, status=FOUND if memo else NONE, read_at=now, charges=charges))
            _carry_over(db, line_id, charges["list"])
        db.commit()
    finally:
        db.close()


async def attach(lines: list[dict]) -> int:
    """Put the kept words on the lines as `cardMemo`, queue the ones not read
    yet, and say how many of these are still on their way."""
    want = [ln for ln in lines if wants(ln)]
    if not want:
        return 0
    kept = await asyncio.to_thread(_kept, [ln["lineId"] for ln in want])
    now = datetime.now(timezone.utc)
    stale, moved = (now - RETRY_NONE).isoformat(), (now - RETRY_MOVED).isoformat()
    todo = []
    for ln in want:
        status, memo, read_at, charges = kept.get(ln["lineId"], ("", "", "", None))
        if status == FOUND:
            ln["cardMemo"] = memo
        # Read before its charges were kept, never matched, or changed since.
        # A question keeps the amount it was asked at, so only a line moves.
        of = (charges or {}).get("of")
        if (charges is None or (status != FOUND and not charges.get("list") and read_at < stale)
                or (of is not None and "amount" in ln and ln.get("kind") != "thread" and abs(_r2(of) - _r2(ln["amount"])) >= 0.005 and read_at < moved)):
            todo.append(ln)
    if not todo or not intacct_client.configured():
        return 0
    global _task
    for ln in todo:
        _waiting.setdefault(ln["lineId"], ln)
    if _task is None or _task.done():
        _task = asyncio.create_task(fill())
    return len(todo)


async def fill() -> None:
    """Read the waiting lines, one entry at a time."""
    from routers import accounting
    fails = 0
    while _waiting:
        entry = next(iter(_waiting.values()))["entryId"]
        mine = {k for k, ln in _waiting.items() if ln["entryId"] == entry}
        try:
            ledger = await accounting._acct_get("/api/internal/entry", {"id": entry})
            recs = {str(x.get("id") or x.get("line_id") or ""): str(x.get("intacct_record_no") or "").strip() for x in ledger.get("lines") or []}
            found = {k: recs[k] for k in mine if recs.get(k)}
            words = await asyncio.to_thread(_read, found) if found else {}
            await asyncio.to_thread(_keep, {k: words.get(k, ("", {"of": None, "list": []})) for k in mine})
            fails = 0
        except Exception as e:   # one entry that cannot be read never stops the others
            fails += 1
            log.warning("AMA card words: entry %s was not read (%s)", entry, type(e).__name__)
        for k in mine:
            _waiting.pop(k, None)
        if fails >= MAX_FAILS:
            _waiting.clear()
            return
