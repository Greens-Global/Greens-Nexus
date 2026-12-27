"""Statement reads of a CLOSED period are kept, not read again (Neil,
12/2026: "locking that data down so that nexus never needs to re-retrieve
that data").

Nexus reads reports from the accounting app, which keeps its own copy of the
Intacct ledger, and routers/accounting.py used to forget every answer after 5
minutes. An answer whose last day is in a closed period cannot change while
the period stays closed, so it is kept here for up to a day.

- Closed is INTACCT'S OWN WORD: "Open books from" on every entity the read
  covers (accounting_entry_edit._opens). Not a number of days, and not the
  date typed in AMA Settings: Intacct still takes a posting in either. Not
  known is never closed.
- A period that was only just closed waits SETTLE_SECONDS, so the accounting
  app has the last entries before anything is kept.
- Any change to an open date (a period reopened, or closed) forgets every
  copy. KEEP_SECONDS bounds what nobody was looking at to notice, and an
  account moved to another section. A table's Refresh reads past the copy.
- Memory only, compressed, per worker: ledger figures are not written to the
  Nexus database.

Everything but the packing runs on the event loop, so nothing here locks.
"""
import asyncio
import json
import logging
import re
import time
import zlib
from typing import Optional

import ama_review
import intacct_client

log = logging.getLogger("nexus.accounting")

PATHS = {"/api/internal/reports/pnl", "/api/internal/reports/trial-balance", "/api/internal/reports/buckets",
         "/api/internal/reports/balance-sheet", "/api/internal/reports/cash-position"}
KEEP_SECONDS = 24 * 3600
KEEP_MAX = 512
SETTLE_SECONDS = 3600
ASK_AGAIN_SECONDS = 600         # how often Intacct is asked for its open dates
TRUST_SECONDS = 3600            # an older answer about them proves nothing
_DAY = re.compile(r"^\d{4}-\d{2}-\d{2}$")

_copies: dict[str, tuple[float, bytes]] = {}
_books: dict = {"at": None, "opens": {}, "since": {}, "parents": {}}
_task: Optional[asyncio.Task] = None


def clear() -> None:
    _copies.clear()
    _books.update({"at": None, "opens": {}, "since": {}, "parents": {}})


def learn(opens: dict, parents: dict, now: float) -> None:
    """What Intacct says now: {entity: the day its books are open from}, and
    the books' {location: parent}. No answer changes nothing (what was known
    goes stale by itself)."""
    if not opens or not parents:
        return
    old = _books["opens"]
    if old and old != opens:
        _copies.clear()
    since = {e: _books["since"][e] if old.get(e) == day else now for e, day in opens.items()}
    _books.update({"at": now, "opens": dict(opens), "since": since, "parents": dict(parents)})


async def _ask() -> None:
    from routers import accounting_ask_review, accounting_entry_edit
    try:
        opens = await accounting_entry_edit._opens()
        if opens:
            learn(opens, await accounting_ask_review._location_parents(), time.monotonic())
    except Exception as e:  # noqa: BLE001 - reports then read live, as before
        log.warning("closed periods not read: %s", e)


def _ask_if_due(now: float) -> None:
    """Ask Intacct beside the read, never in front of it."""
    global _task
    if not intacct_client.configured() or (_task is not None and not _task.done()):
        return
    if _books["at"] is None or now - _books["at"] >= ASK_AGAIN_SECONDS:
        _task = asyncio.get_running_loop().create_task(_ask())


def _covered(params: dict) -> set:
    """Every location the read adds up: those asked for and all under them,
    or the whole ledger."""
    parents = _books["parents"]
    asked = {c.strip() for c in f"{params.get('location') or ''},{params.get('locations') or ''}".split(",") if c.strip()}
    if not asked:
        return set(parents)
    out, grew = set(asked), True
    while grew:
        more = {c for c, p in parents.items() if c not in out and (p in out or any(c.startswith(f"{o}-") for o in asked))}
        out |= more
        grew = bool(more)
    return out


def is_closed(path: str, params: dict, now: float) -> bool:
    """Whether every entity in this read is closed through its last day."""
    last = str(params.get("to") or params.get("asof") or "")
    if path not in PATHS or not _DAY.match(last):
        return False
    _ask_if_due(now)
    if _books["at"] is None or now - _books["at"] >= TRUST_SECONDS:
        return False
    covered = _covered(params)
    if not covered:
        return False
    # A code that rolls up to no entity (a historical one) answers for itself.
    for ent in {ama_review.entity_of(c, _books["parents"]) or c for c in covered}:
        day = _books["opens"].get(ent)
        if not day or last >= day or now - _books["since"][ent] < SETTLE_SECONDS:
            return False
    return True


def _unpack(blob: bytes) -> dict:
    return json.loads(zlib.decompress(blob))


def _pack(data: dict) -> bytes:
    return zlib.compress(json.dumps(data).encode(), 6)


async def get(key: str, now: float) -> Optional[dict]:
    hit = _copies.get(key)
    if not hit or now - hit[0] >= KEEP_SECONDS:
        return None
    _copies[key] = _copies.pop(key)         # most recently used goes to the back
    return await asyncio.to_thread(_unpack, hit[1])


async def put(key: str, data: dict, now: float) -> None:
    opens = _books["opens"]
    blob = await asyncio.to_thread(_pack, data)
    if _books["opens"] != opens:            # a period changed meanwhile
        return
    for k in [k for k, (at, _) in _copies.items() if now - at >= KEEP_SECONDS]:
        _copies.pop(k, None)
    _copies.pop(key, None)
    while len(_copies) >= KEEP_MAX:
        _copies.pop(next(iter(_copies)), None)
    _copies[key] = (now, blob)
