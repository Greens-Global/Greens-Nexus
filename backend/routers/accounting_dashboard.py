"""Accounting -> Dashboard (Overview / Cash / Performance / Close): the Nexus
face of the Finance Dashboard that lives in Nexus Accounting.

Nexus never touches the accounting database. The accounting app exposes
/api/internal/dashboard behind the hashed x-internal-api-key (reads by `op`,
writes by JSON action) and this router proxies it, same shape as
routers/accounting.py: outbound HTTP in a thread so the event loop never
blocks, 424 (never 502) when the upstream is unhappy so Cloudflare cannot
mask the reason. Reads are cached briefly per query; any write clears the
cache so a ticked close task shows for the next reader at once. The caller's
name rides along on writes ("Completed by Charmi Desai") - the accounting
app has no signed-in user on this path.
"""
import asyncio
import os
import time
from datetime import date
from typing import Any

import httpx
from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel
from sqlalchemy.orm import Session

import accounting_intercompany
import acct_store
import models
from auth import get_current_user, require_module_grant
from database import get_db
from routers import accounting
from routers.accounting import acct_get, require_unlimited

router = APIRouter(
    prefix="/accounting/dashboard",
    tags=["Accounting"],
    # Every figure here is consolidated or spans entities, so a person limited
    # to certain entities (Neil, Sep 25) cannot open these tabs - Reports only.
    dependencies=[Depends(require_module_grant("accounting", "viewer")), Depends(require_unlimited)],
)

_BASE = os.environ.get("ACCOUNTING_BASE_URL", "").rstrip("/")
_KEY = os.environ.get("ACCOUNTING_INTERNAL_KEY", "")
_PATH = "/api/internal/dashboard"
_CACHE: dict[str, tuple[float, dict]] = {}
# Ledger aggregates change only when the sync runs; the shared tables change
# whenever a teammate clicks, so they are cached for seconds, not minutes.
_TTL = {"monthly": 120.0, "cash-entities": 120.0, "budget": 300.0, "noi": 120.0, "entities": 300.0, "tables": 10.0}


def _require_configured() -> None:
    if not _BASE or not _KEY:
        raise HTTPException(status_code=503, detail="Accounting service is not configured (ACCOUNTING_BASE_URL / ACCOUNTING_INTERNAL_KEY)")


def _get_sync(params: dict) -> dict:
    try:
        r = acct_get(f"{_BASE}{_PATH}", params=params, headers={"x-internal-api-key": _KEY}, timeout=60)
    except httpx.HTTPError:             # a timeout or a dropped connection: said, never a 500
        raise HTTPException(status_code=424, detail="The accounting app did not answer. Try again in a moment.")
    if r.status_code != 200:
        try:
            detail = r.json().get("error") or f"Accounting service returned {r.status_code}"
        except Exception:  # noqa: BLE001 - upstream body may not be JSON
            detail = f"Accounting service returned {r.status_code}"
        raise HTTPException(status_code=424, detail=detail)
    data = r.json()
    if not data.get("ok"):
        raise HTTPException(status_code=424, detail=data.get("error") or "Accounting service error")
    return data


def _post_sync(body: dict) -> dict:
    try:
        r = httpx.post(f"{_BASE}{_PATH}", json=body, headers={"x-internal-api-key": _KEY}, timeout=60)
    except httpx.HTTPError:             # whether it was written is not known: say that, not "failed"
        raise HTTPException(status_code=424, detail="The accounting app did not answer, so this may or may not have been saved. Refresh to check before trying again.")
    try:
        data = r.json()
    except Exception:  # noqa: BLE001
        data = {}
    if r.status_code != 200 or not data.get("ok"):
        raise HTTPException(status_code=424, detail=data.get("error") or f"Accounting service returned {r.status_code}")
    return data


# Oct 7 (Priyanka: "Refresh does nothing"): the dashboard's Refresh button
# sends fresh=1, which skips the cached answer and replaces it. One caller's
# repeated fresh reads of the same query within this many seconds are served
# from the cache like any other read, so a stuck button cannot hammer the
# accounting app.
_FRESH_MIN_GAP = 10.0
_FRESH_SEEN: dict[tuple[str, str], float] = {}


def _take_fresh(who: str, key: str, now: float) -> bool:
    """True when this caller may bypass the cache for this query now."""
    if len(_FRESH_SEEN) > 2000:
        for k in [k for k, t in _FRESH_SEEN.items() if now - t >= _FRESH_MIN_GAP]:
            _FRESH_SEEN.pop(k, None)
    last = _FRESH_SEEN.get((who, key))
    if last is not None and now - last < _FRESH_MIN_GAP:
        return False
    _FRESH_SEEN[(who, key)] = now
    return True


def fresh_caller(fresh: bool = False, user: dict = Depends(get_current_user)) -> str | None:
    """The caller's email when the read asked for fresh figures (fresh=1), else None."""
    if not fresh:
        return None
    return (user.get("email") or "").lower() or "?"


async def _get(op: str, params: dict, fresh_by: str | None = None) -> dict:
    _require_configured()
    clean = {"op": op, **{k: v for k, v in params.items() if v not in (None, "")}}
    key = _mem_key(clean)
    _drop_old_version()
    hit = _CACHE.get(key)
    now = time.monotonic()
    if hit and now - hit[0] < _TTL.get(op, 60.0) and not (fresh_by and _take_fresh(fresh_by, key, now)):
        return hit[1]
    acct_store.note(_PATH, clean)
    if not fresh_by:
        # The same ledger as when it was read, for every worker (acct_store.py).
        kept = await acct_store.get(_PATH, clean)
        if kept:
            age, data = kept
            if age >= acct_store.soft_seconds(_PATH, clean):
                acct_store.behind(key, lambda: read_live(clean))
            _CACHE[key] = (now, data)
            return data
    return await read_live(clean)


def _mem_key(clean: dict) -> str:
    """The question, and for what the team clicks when it last changed: a tick
    made through one worker is not read back from another's older memory."""
    asked = "&".join(f"{k}={v}" for k, v in sorted(clean.items()))
    changed = acct_store.changes(_PATH, clean) if clean["op"] in _CLICKED else ""
    return f"{asked}&~={changed}" if changed else asked


_CLICKED = ("tables", "entities", "budget")
_SEEN_VERSION = ""


def _drop_old_version() -> None:
    """A sync finished: what this worker holds in memory is the ledger before it."""
    global _SEEN_VERSION
    ver = acct_store.version()
    if ver and ver != _SEEN_VERSION:
        if _SEEN_VERSION:
            _CACHE.clear()
        _SEEN_VERSION = ver


async def read_live(clean: dict) -> dict:
    """Ask the accounting app, and keep the answer for every worker."""
    ver, now, seen = acct_store.writing(), time.monotonic(), acct_store.changes(_PATH, clean)
    data = await asyncio.to_thread(_get_sync, clean)
    acct_store.took(_PATH, clean, (time.monotonic() - now) * 1000)
    await acct_store.put(_PATH, clean, ver, data, seen)
    if not acct_store.preparing() and seen == acct_store.changes(_PATH, clean):
        _CACHE[_mem_key(clean)] = (now, data)
    return data


def _display_name(db: Session, email: str) -> str:
    emp = db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email == email).first()
    if emp and (emp.first_name or emp.last_name):
        return f"{emp.first_name or ''} {emp.last_name or ''}".strip()
    return email.split("@")[0].replace(".", " ").title()


@router.get("/ledger")
async def ledger(scope: str = "ALL", from_: str = Query(alias="from"), to: str = Query(...), book: str = "accrual", fresh_by: str | None = Depends(fresh_caller)):
    """Per account per month activity plus opening balances - the one aggregate every widget derives from."""
    return await _get("monthly", {"scope": scope, "from": from_, "to": to, "book": book}, fresh_by)


@router.get("/cash-entities")
async def cash_entities(scope: str = "ALL", asof: str = Query(...), book: str = "accrual", fresh_by: str | None = Depends(fresh_caller)):
    """Cash on hand per top-level entity with the partner flag."""
    return await _get("cash-entities", {"scope": scope, "asof": asof, "book": book}, fresh_by)


@router.get("/recon-accounts")
async def recon_accounts(scope: str = "ALL", asof: str = Query(...), book: str = "accrual", fresh_by: str | None = Depends(fresh_caller)):
    """Bank and card GL accounts per entity with their balance as of a date -
    the bookkeeper's reconciliation list (Charmi, Sep 23)."""
    return await _get("recon-accounts", {"scope": scope, "asof": asof, "book": book}, fresh_by)


@router.get("/budget")
async def budget(scope: str = "ALL", from_: str = Query(alias="from"), to: str = Query(...), book: str = "accrual", fresh_by: str | None = Depends(fresh_caller)):
    """Budget per account per month for the scope's entities (Trackers > Budgets)."""
    return await _get("budget", {"scope": scope, "from": from_, "to": to, "book": book}, fresh_by)


@router.get("/noi")
async def noi(from_: str = Query(alias="from"), to: str = Query(...), book: str = "accrual", fresh_by: str | None = Depends(fresh_caller)):
    """Revenue and operating cost per top-level entity for a window."""
    return await _get("noi", {"from": from_, "to": to, "book": book}, fresh_by)


@router.get("/entities")
async def entities(fresh_by: str | None = Depends(fresh_caller)):
    """Entities with the dashboard flags (partner, investors, currency, asset type)."""
    return await _get("entities", {}, fresh_by)


@router.get("/tables")
async def tables(period: str = Query(...), fresh_by: str | None = Depends(fresh_caller)):
    """Reference and team tables for one month: loans, intercompany, holdings, close plan and ticks, marks, notes, views, packages, bank recs, feed lines."""
    return await _get("tables", {"period": period}, fresh_by)


@router.get("/intercompany")
async def intercompany(asof: str = Query(...)):
    """What the entities owe each other through a day, both sides from the ledger (accounting_intercompany.py)."""
    try:
        asof = date.fromisoformat(asof).isoformat()
    except ValueError:
        raise HTTPException(status_code=400, detail="asof must be a date")
    sums, places = await asyncio.gather(
        accounting._acct_get("/api/internal/reports/buckets", {"to": asof, "by": "entity"}),
        accounting._acct_get("/api/internal/reports/locations", {}),
    )
    names = {e["code"]: e.get("name") or e["code"] for e in places.get("entities") or [] if not e.get("parent_code")}
    return {"ok": True, "asof": asof, **accounting_intercompany.pair_up(sums.get("rows") or [], names)}


class Action(BaseModel):
    op: str
    payload: dict[str, Any] = {}


# Writes the accounting app accepts on this path. Anything else is rejected
# here so a typo can never reach it. "recon-mark" is deliberately absent
# (Neil, Oct 7): reconciling is an Intacct function only, never Nexus.
_WRITE_OPS = {"close-task", "note", "close-day", "view-save", "view-delete", "package-save", "package-delete", "seed"}
_EDIT_OPS = {"row-save", "row-delete"}
# The four Overview role views (Oct 7): they reset, they never delete.
_ROLE_VIEWS = {"principal", "cfo", "controller", "bookkeeper"}


@router.post("/action")
async def action(body: Action, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """One write: tick a close task, save a note or a view, edit reference data. Every one needs the editor level."""
    if body.op not in _WRITE_OPS | _EDIT_OPS:
        raise HTTPException(status_code=400, detail="Unknown dashboard action")
    # A viewer reads (01/01/2027: they could tick close tasks and change the shared views).
    # Sync DB lookups run in a thread, never on the event loop (Neil's review, Oct 20).
    await asyncio.to_thread(require_module_grant("accounting", "editor"), user=user, db=db)
    if body.op == "view-delete" and str(body.payload.get("id") or "") in _ROLE_VIEWS:
        raise HTTPException(status_code=400, detail="Role views cannot be deleted - reset one to its default widgets instead")
    _require_configured()
    payload = {**body.payload, "op": body.op, "by": await asyncio.to_thread(_display_name, db, user["email"])}
    data = await asyncio.to_thread(_post_sync, payload)
    # The next read must see this write (forgotten first: a read on its way is then not kept).
    await asyncio.to_thread(acct_store.forget, "entities", "tables")
    for k in [k for k in _CACHE if "op=tables" in k.split("&") or "op=entities" in k.split("&")]:
        _CACHE.pop(k, None)
    return data
