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
"""
from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timedelta, timezone

import ama_review
import intacct_client
import models
from database import SessionLocal

log = logging.getLogger("nexus.ama_card_memos")

FOUND, NONE = "found", "none"
RETRY_NONE = timedelta(days=7)   # a line with no single match is looked at again after this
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


def _read(line_ids: dict[str, str]) -> dict[str, str]:
    """{ledger line id: words} for lines of ONE entry ({line id: record no})."""
    batch = intacct_client.read_gl_batch_of_line(next(iter(line_ids.values())))
    if not intacct_client.is_card_summary(batch):
        return {k: "" for k in line_ids}
    batch["card"] = intacct_client.read_card_transactions(batch["prBatchKey"])
    return {k: words_for(batch, rec) for k, rec in line_ids.items()}


def _kept(ids: list[str]) -> dict[str, tuple[str, str, str]]:
    db = SessionLocal()
    try:
        m = models.AccountingAmaCardMemo
        out = {}
        for i in range(0, len(ids), 500):
            for r in db.query(m).filter(m.line_id.in_(ids[i:i + 500])).all():
                out[r.line_id] = (r.status, r.memo or "", r.read_at or "")
        return out
    finally:
        db.close()


def _keep(words: dict[str, str]) -> None:
    db = SessionLocal()
    try:
        now = datetime.now(timezone.utc).isoformat()
        for line_id, memo in words.items():
            db.merge(models.AccountingAmaCardMemo(line_id=line_id, memo=memo, status=FOUND if memo else NONE, read_at=now))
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
    stale = (datetime.now(timezone.utc) - RETRY_NONE).isoformat()
    todo = []
    for ln in want:
        status, memo, read_at = kept.get(ln["lineId"], ("", "", ""))
        if status == FOUND:
            ln["cardMemo"] = memo
        elif status != NONE or read_at < stale:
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
            await asyncio.to_thread(_keep, {k: words.get(k, "") for k in mine})
            fails = 0
        except Exception as e:   # one entry that cannot be read never stops the others
            fails += 1
            log.warning("AMA card words: entry %s was not read (%s)", entry, type(e).__name__)
        for k in mine:
            _waiting.pop(k, None)
        if fails >= MAX_FAILS:
            _waiting.clear()
            return
