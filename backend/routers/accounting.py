from fastapi import APIRouter, Depends, HTTPException, Query
from auth import require_module_grant

# Grant-driven (Jun 17): a manager role no longer opens Accounting by itself -
# it needs an "accounting" Access Group grant (or IT Admin+). The router has no
# per-endpoint read/write split, so a grant = full accounting access; grant it
# only to finance people.
router = APIRouter(prefix="/accounting", tags=["Accounting"], dependencies=[Depends(require_module_grant("accounting", "viewer"))])

# The old mock endpoints (/transactions, /ramp, /ama - seeded demo rows, never
# real data) were removed Sep 8. Only ledger-backed reports live here now.

# ── Reports from Greens Accounting (Supabase mirror of the Intacct ledger) ──
# Nexus never talks to Intacct or to the accounting database directly: the
# accounting app exposes read-only /api/internal/reports/* behind a hashed
# x-internal-api-key, and this proxy calls it over HTTP (Egnyte/Ramp shape,
# NOT a second DB engine). Outbound HTTP runs in a thread so the event loop
# never blocks (see the Aug 2 freeze note in CLAUDE.md). 5-minute cache keyed
# by the query so a dashboard full of widgets costs one upstream call.
import asyncio
import contextvars
import hashlib
import json
import os
import re
import threading
import time

import httpx

import acct_store
import closed_books
import company_time

_ACCT_BASE = os.environ.get("ACCOUNTING_BASE_URL", "").rstrip("/")
_ACCT_KEY = os.environ.get("ACCOUNTING_INTERNAL_KEY", "")
_ACCT_CACHE: dict[str, tuple[float, dict]] = {}
_ACCT_TTL = 300.0
# Neil's review (Oct 20): entries expired but were never removed, and the keys
# carry free text (searches, column filters) - the cache only grew. Expired
# entries go on every insert and it holds at most this many, least recently
# used out first.
_ACCT_CACHE_MAX = 256


# One kept-open connection pool to the accounting app (11/11/2026, speed pass,
# Neil: "faster"): every read used to open a new TLS connection, and a General
# Ledger run makes up to 26 reads. httpx.Client is safe to share across the
# threads asyncio.to_thread runs these in. Reads only - writes keep httpx.post.
_ACCT_HTTP: httpx.Client | None = None
_ACCT_HTTP_LOCK = threading.Lock()


def _acct_http() -> httpx.Client:
    global _ACCT_HTTP
    if _ACCT_HTTP is None:
        with _ACCT_HTTP_LOCK:
            if _ACCT_HTTP is None:
                # Idle connections are dropped after 4s, before a Node server's
                # own 5s keep-alive timeout closes them under us.
                _ACCT_HTTP = httpx.Client(limits=httpx.Limits(max_connections=50, max_keepalive_connections=20, keepalive_expiry=4))
    return _ACCT_HTTP


def acct_timing(what: str, path: str, ms: float | None = None, status: int | None = None, size: int | None = None) -> None:
    """One line per read that reaches the accounting app (cache hits are not
    logged - they would bury everything else): which call, how long, how big.
    "kept" is a closed period answered from closed_books instead.
    Never a figure, a parameter or a name.
    shortcut: stdout timing lines for a day of measuring; remove once the
    server-side speed decisions are made (11/11/2026)."""
    extra = "" if ms is None else f" ms={ms:z.0f} status={status} kb={(size or 0) / 1024:z.0f}"
    print(f"[acct-timing] {what} pid={os.getpid()} path={path}{extra}", flush=True)


def acct_get(url: str, *, params=None, headers=None, timeout=30) -> httpx.Response:
    """GET on the shared pool, timed. A pooled connection the far end had
    already closed fails at once - on sending, or with no response at all -
    and is retried once on a new one. A read that failed while the server was
    working on it (ReadError, a timeout) is NOT sent again."""
    started = time.monotonic()
    try:
        r = _acct_http().get(url, params=params, headers=headers, timeout=timeout)
    except (httpx.RemoteProtocolError, httpx.WriteError):
        r = _acct_http().get(url, params=params, headers=headers, timeout=timeout)
    path = url[len(_ACCT_BASE):] if _ACCT_BASE and url.startswith(_ACCT_BASE) else httpx.URL(url).path
    op = (params or {}).get("op") if isinstance(params, dict) else None
    acct_timing("upstream", f"{path}{f'#{op}' if op else ''}", (time.monotonic() - started) * 1000, r.status_code, len(r.content))
    return r


def cache_put(store: dict, key, value, now: float, ttl: float, cap: int) -> None:
    """Store `(now, value)` under `key` in a {key: (stored_at, value)} cache:
    drop what has expired, then the least recently used entries (the front of
    the dict - a hit moves its entry to the back) until there is room."""
    for k in [k for k, (t, _) in store.items() if now - t >= ttl]:
        store.pop(k, None)
    store.pop(key, None)
    while store and len(store) >= cap:
        store.pop(next(iter(store)), None)
    store[key] = (now, value)


TOO_MANY_LINES = "That covers too many ledger lines to finish in time. Add a word, pick an entity, or narrow the dates."


def _upstream_detail(r) -> str:
    """Why the accounting app refused, in words. It answers errors as
    {"ok": false, "error": "..."}; a bare "returned 500" told nobody anything
    (Charmi, Sep 25: a search failed and the screen could not say why)."""
    try:
        msg = (r.json() or {}).get("error") or ""
    except Exception:  # noqa: BLE001 - the body may not be JSON
        msg = ""
    if "statement timeout" in msg or "canceling statement" in msg:
        return TOO_MANY_LINES
    if msg:
        return f"Accounting service: {msg}"[:300]
    return f"Accounting service returned {r.status_code}"


class UpstreamError(HTTPException):
    """The accounting app refused (424 to the screen); `upstream_status` is
    what it answered, so a route can tell "not built yet" (404) from a
    failure - the Journals filter says "Not available yet" on a 404 (Oct 2)."""

    def __init__(self, upstream_status: int, detail: str):
        super().__init__(status_code=424, detail=detail)
        self.upstream_status = upstream_status
        self.timed_out = detail == TOO_MANY_LINES     # the ledger's time limit: a smaller read may still answer


def _acct_get_sync(path: str, params: dict) -> dict:
    r = acct_get(
        f"{_ACCT_BASE}{path}",
        params=params,
        headers={"x-internal-api-key": _ACCT_KEY},
        timeout=30,
    )
    if r.status_code != 200:
        raise UpstreamError(r.status_code, _upstream_detail(r))
    data = r.json()
    # CONTRACT2 J1 shows a bare list; the existing routes answer {ok, ...}.
    if isinstance(data, list):
        return {"ok": True, "rows": data}
    if not data.get("ok"):
        raise HTTPException(status_code=424, detail=data.get("error") or "Accounting service error")
    return data


# Oct 24 (Neil, 10/23 meeting chat: "sync should be table level and not just
# overall"): a table's own Sync button sends fresh=1 on its reads (api.js
# withFreshReads). AccountingFreshReads marks such a request, and _acct_get
# then asks the accounting app again instead of answering from the 5-minute
# cache, and keeps the new answer for everyone. An answer younger than
# _FRESH_MIN_AGE is new enough, so a burst of clicks costs one upstream call.
# Reads only: nothing here writes to the accounting app or Intacct.
_ACCT_FRESH: contextvars.ContextVar[bool] = contextvars.ContextVar("acct_fresh", default=False)
_FRESH_MIN_AGE = 5.0
_FRESH_PREFIXES = ("/accounting", "/leasing", "/pfs")


def _asks_fresh(scope) -> bool:
    """A GET under the accounting routes with fresh=1 (or true) in its query."""
    if scope.get("type") != "http" or scope.get("method") != "GET":
        return False
    if not str(scope.get("path") or "").startswith(_FRESH_PREFIXES):
        return False
    from urllib.parse import parse_qs
    vals = parse_qs((scope.get("query_string") or b"").decode("latin-1")).get("fresh") or []
    return any(v.lower() in ("1", "true") for v in vals)


def start_sync() -> dict:
    """Ask the accounting app to read Intacct now: {started}. Only the lines
    changed since the last sync, and never two at once - its own rules."""
    r = httpx.post(f"{_ACCT_BASE}/api/internal/sync-status", headers={"x-internal-api-key": _ACCT_KEY}, timeout=20)
    if r.status_code != 202:
        raise HTTPException(status_code=424, detail=f"Accounting service returned {r.status_code}")
    return r.json()


def _sync_says() -> dict:
    # 424, never a 5xx: that would raise the "Service is reconnecting" banner over all of Nexus.
    try:
        d = _acct_get_sync("/api/internal/sync-status", {})
    except (httpx.HTTPError, httpx.InvalidURL, ValueError):
        raise HTTPException(status_code=424, detail="The accounting service did not answer")
    # Why it failed is Intacct's own reply (XML, record numbers): the log's, not the screen's.
    return {"lastSuccessAt": d.get("last_success_at") or "", "lastSyncAt": d.get("last_sync_at") or "",
            "ok": d.get("last_sync_ok") is not False, "running": bool(d.get("running")), "auto": d.get("auto_sync") is not False}


@router.get("/ledger-sync")
def ledger_sync_status():
    """How the last read of Intacct went and whether one is running - asked live, never kept."""
    return _sync_says()


@router.post("/ledger-sync")
def ledger_sync_start():
    """Refresh: read Intacct now. The answer is the state BEFORE it, so the
    screen can tell when a newer one lands. started False = one is under way."""
    before = _sync_says()
    started = False
    if before["auto"]:
        try:
            started = bool(start_sync().get("started"))
        except (httpx.HTTPError, ValueError):
            raise HTTPException(status_code=424, detail="The accounting service did not answer")
        acct_store.asked_now()
    return {**before, "started": started}


class LedgerVersion:
    """Pure ASGI middleware (main.py): every accounting answer says which sync
    of Intacct it was read from, so the browser knows when a report it already
    has is still the same one (frontend/src/lib/ledgerKeep.js). Taken before
    the answer is worked out: across a sync it says the older one."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http" or not scope.get("path", "").startswith(("/accounting", "/leasing")):
            await self.app(scope, receive, send)
            return
        ver = acct_store.version()
        mark = hashlib.sha256(ver.encode()).hexdigest()[:12].encode() if ver else b""

        async def marked(message):
            if mark and message["type"] == "http.response.start":
                message = {**message, "headers": [*message.get("headers", []), (b"x-ledger-version", mark)]}
            await send(message)
        await self.app(scope, receive, marked)


class AccountingFreshReads:
    """Pure ASGI middleware (main.py): marks a fresh=1 accounting read for _acct_get."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if not _asks_fresh(scope):
            await self.app(scope, receive, send)
            return
        token = _ACCT_FRESH.set(True)
        try:
            await self.app(scope, receive, send)
        finally:
            _ACCT_FRESH.reset(token)


def fresh_ttl(ttl: float) -> float:
    """How old a cached answer may be for this request: `ttl`, or only
    _FRESH_MIN_AGE when a table's Sync asked for fresh figures."""
    return _FRESH_MIN_AGE if _ACCT_FRESH.get() else ttl


def _key(path: str, params: dict) -> str:
    return path + "?" + "&".join(f"{k}={v}" for k, v in sorted(params.items()) if v is not None)


async def _acct_get(path: str, params: dict) -> dict:
    if not _ACCT_BASE or not _ACCT_KEY:
        raise HTTPException(status_code=503, detail="Accounting service is not configured (ACCOUNTING_BASE_URL / ACCOUNTING_INTERNAL_KEY)")
    key = _key(path, params)
    _drop_old_version()
    acct_store.note(path, params)
    hit = _ACCT_CACHE.get(key)
    now = time.monotonic()
    if hit and now - hit[0] < fresh_ttl(_ACCT_TTL):
        _ACCT_CACHE[key] = _ACCT_CACHE.pop(key, hit)      # most recently used goes to the back
        return hit[1]
    # A statement of a period Intacct has closed is kept for a day
    # (closed_books.py); a table's Refresh still reads it again.
    closed = closed_books.is_closed(path, params, now)
    data = await closed_books.get(key, now) if closed and not _ACCT_FRESH.get() else None
    if data is None and not _ACCT_FRESH.get():
        # The same ledger as when it was read (acct_store.py): answered at
        # once, and read again behind the answer when it is not new.
        kept = await acct_store.get(path, params)
        if kept:
            age, data = kept
            if age >= acct_store.soft_seconds(path, params):
                acct_store.behind(key, lambda: read_live(path, params))
    if data is None:
        return await read_live(path, params)
    acct_timing("kept", path, (time.monotonic() - now) * 1000, 200)
    cache_put(_ACCT_CACHE, key, data, now, _ACCT_TTL, _ACCT_CACHE_MAX)
    return data


_ACCT_SEEN_VERSION = ""


def _drop_old_version() -> None:
    """A sync finished: what this worker holds in memory is the ledger before it."""
    global _ACCT_SEEN_VERSION
    ver = acct_store.version()
    if ver and ver != _ACCT_SEEN_VERSION:
        if _ACCT_SEEN_VERSION:
            _ACCT_CACHE.clear()
        _ACCT_SEEN_VERSION = ver


async def read_live(path: str, params: dict) -> dict:
    """Ask the accounting app, and keep the answer for every worker."""
    key = _key(path, params)
    ver, now, seen = acct_store.writing(), time.monotonic(), acct_store.changes(path, params)
    closed = closed_books.is_closed(path, params, now)
    data = await asyncio.to_thread(_acct_get_sync, path, {k: v for k, v in params.items() if v is not None})
    acct_store.took(path, params, (time.monotonic() - now) * 1000)
    # Asked again: a period reopened while the read ran is not kept.
    if closed and closed_books.is_closed(path, params, time.monotonic()):
        await closed_books.put(key, data, now)
    await acct_store.put(path, params, ver, data, seen)
    if not acct_store.preparing():
        cache_put(_ACCT_CACHE, key, data, now, _ACCT_TTL, _ACCT_CACHE_MAX)
    return data


# ── Entity-level access (Neil, Sep 25) ──────────────────────────────────────
# The Accounting grant opens the screen; WHICH entities a person may read is a
# second, narrower question - family and personal entities must not be open to
# everyone on the accounting team. The limit is a set of nexus_access_scopes
# rows (module_id "accounting", scope_id = the Intacct entity code), the same
# table that limits People administration to certain companies. No rows =
# every entity. An entity brings its sub-entities with it. Administrators and
# owners are never limited.
#
# Enforced HERE, on every read, because hiding an entity in a picker is not a
# boundary: a limited caller who asks for nothing gets their own set, and one
# who asks for an entity outside it gets 403.
from sqlalchemy.orm import Session
from auth import _module_level, _LEVELS, _MODULE_LEVEL_RANK, scoped_ids
from database import get_db
import models

ACCOUNTING_SCOPE_MODULE = "accounting"
ACCOUNTING_SCOPE_TYPE = "ledger"


def allowed_entities(user: dict, db: Session):
    """The entity codes `user` ({email, level}) may read; None = every one.

    Tiers (Neil, 11/02/2026): only a Super Administrator (level 5, or a
    member of a group flagged is_global_admin) reads every entity by role.
    An Administrator is walled to their companies - and Nexus companies do
    not map to Intacct entities - so they read exactly the entities assigned
    to them on Accounting > Access, and nothing until some are (fail
    closed). Everyone else as before: their rows, none = every entity."""
    import auth
    if auth.is_global_admin(user, db):
        return None
    rows = scoped_ids(user["email"], ACCOUNTING_SCOPE_MODULE, db)
    if int(user.get("level", 0) or 0) >= _LEVELS["administrator"]:
        return rows if rows is not None else set()
    return rows


def entity_scope(user: dict = Depends(require_module_grant("accounting", "viewer")), db: Session = Depends(get_db)) -> dict:
    """The caller and the entity codes they are limited to (None = no limit).
    A sync dependency on purpose: FastAPI runs it in the threadpool, so the
    lookup never sits on the event loop."""
    return {"user": user, "allowed": allowed_entities(user, db)}


def require_unlimited(scope: dict = Depends(entity_scope)) -> dict:
    """For surfaces that only exist consolidated (the dashboard tabs, the
    accounting app itself): a person limited to certain entities cannot open
    them, because there is no way to show a part of a consolidated figure."""
    if scope["allowed"] is not None:
        raise HTTPException(status_code=403, detail="Your accounting access is limited to certain entities. This screen shows consolidated figures, so it is not available - use Reports.")
    return scope


async def _with_children(codes: set[str]) -> set[str]:
    """`codes` plus every entity under them: the parent chain the accounting
    app keeps, and Intacct's "15001-1" child-code convention."""
    data = await _acct_get("/api/internal/reports/locations", {})
    out = set(codes)
    grew = True
    while grew:
        grew = False
        for e in data.get("entities") or []:
            code = e.get("code") or ""
            if code and code not in out and (e.get("parent_code") in out or any(code.startswith(f"{c}-") for c in out)):
                out.add(code)
                grew = True
    return out


async def _tops(codes: list[str]) -> list[str]:
    """`codes` without the ones under another of them, in the order given."""
    if len(codes) < 2:
        return codes
    under: set[str] = set()
    for c in codes:
        under |= await _with_children({c}) - {c}
    return [c for c in dict.fromkeys(codes) if c not in under]


def _csv(v: str | None) -> list[str]:
    return [x.strip() for x in (v or "").split(",") if x.strip()]


async def _limit(scope: dict, location: str | None, locations: str | None) -> tuple[str | None, str | None]:
    """What to ask the accounting app for, given what was asked and what the
    caller may read. One entity always travels as `location`: the accounting
    app reads `locations` only when there are several."""
    allowed = scope["allowed"]
    if allowed is None:
        return location, locations
    if not allowed:
        raise HTTPException(status_code=403, detail="No accounting entities have been assigned to you yet.")
    asked = list(dict.fromkeys(([location] if location else []) + _csv(locations)))
    if asked:
        reach = await _with_children(allowed)
        outside = [c for c in asked if c not in reach]
        if outside:
            raise HTTPException(status_code=403, detail=f"Your accounting access does not include entity {', '.join(outside)}.")
    else:
        asked = sorted(allowed)
    return (asked[0], None) if len(asked) == 1 else (None, ",".join(asked))


_BOOKS = ("accrual", "cash")
# A user-defined Intacct book (Charmi, item 35, 10/07: "Fair Market Journal",
# "KJECA - Greens Global") travels by the key the accounting app lists it under
# (GET /accounting/books): accrual plus that book's own journals.
_USER_BOOK = re.compile(r"^[a-z0-9_-]{1,24}$")


def _book(book: str | None) -> str | None:
    b = (book or "accrual").strip().lower()
    # "both" is the side-by-side view - two reads, never a book of its own.
    if b == "both" or (b not in _BOOKS and not _USER_BOOK.fullmatch(b)):
        raise HTTPException(status_code=400, detail="book must be accrual, cash or a book the accounting app lists")
    # The accounting app defaults to accrual; leaving it out keeps the cache key
    # the dashboard widgets already use.
    return None if b == "accrual" else b


# Every Intacct dimension as a report filter (Charmi, Sep 23): several
# entities / departments at once, plus vendor, customer, employee, Project-Job
# and item - each a comma-separated list of codes, passed through as is.
_DIM_KEYS = ("locations", "departments", "vendor", "customer", "employee", "project", "item")


def _dims(locations, departments, vendor, customer, employee, project, item) -> dict:
    vals = (locations, departments, vendor, customer, employee, project, item)
    return {k: v for k, v in zip(_DIM_KEYS, vals) if v}


# Journals (Neil, 10/02: "User Defined journals and statistical journals ...
# AP and AR as well"): a comma-separated list of journal symbols (APJ, ARJ,
# GJ, PRJ ...) passed through to the five report reads as `journals`
# (CONTRACT2 J2). Empty = every journal, as before. A statistical journal
# never adds into money totals - the accounting app leaves it out of sums
# and the drill-down shows its lines.
_JOURNAL = re.compile(r"^[A-Za-z0-9_.-]{1,24}$")


def _journals(v: str | None) -> str | None:
    codes = []
    for c in _csv(v):
        if not _JOURNAL.fullmatch(c):
            raise HTTPException(status_code=400, detail=f"journals: {c!r} is not a journal symbol")
        if c.upper() not in codes:
            codes.append(c.upper())
    return ",".join(codes) or None


_JOURNAL_KINDS = ("general", "ap", "ar", "payroll", "user", "statistical")


@router.get("/journals")
async def list_journals(scope: dict = Depends(entity_scope)):
    """Every journal on the ledger, with its kind, for the Journals filter on
    Reports (CONTRACT2 J1). The accounting app may not have the route yet:
    its 404 answers {available: false} and the screen says "Not available
    yet" instead of failing."""
    try:
        data = await _acct_get("/api/internal/journals", {})
    except HTTPException as e:
        if getattr(e, "upstream_status", None) == 404 or "returned 404" in str(e.detail):
            return {"available": False, "journals": []}
        raise
    raw = data.get("journals") if isinstance(data.get("journals"), list) else data.get("rows") or []
    out = []
    seen = set()
    for r in raw:
        if not isinstance(r, dict):
            continue
        symbol = str(r.get("symbol") or r.get("code") or "").strip().upper()
        if not symbol or symbol in seen:
            continue
        seen.add(symbol)
        kind = str(r.get("kind") or "").strip().lower()
        out.append({"symbol": symbol, "title": str(r.get("title") or r.get("name") or "").strip(), "kind": kind if kind in _JOURNAL_KINDS else "user"})
    out.sort(key=lambda j: (_JOURNAL_KINDS.index(j["kind"]), j["symbol"]))
    return {"available": True, "journals": out}


def _is_404(e: HTTPException) -> bool:
    return getattr(e, "upstream_status", None) == 404 or "returned 404" in str(e.detail)


_ACCOUNT_FIELDS = ("account_no", "title", "section", "account_type", "normal_balance", "category", "group", "active", "statistical", "bank_kind")


@router.get("/accounts")
async def list_accounts(scope: dict = Depends(entity_scope)):
    """Records > General Ledger Accounts (Charmi, 10/22 call, CR-12: the
    chart of accounts under that name): every GL account, active or not,
    read-only. The accounting app's /api/internal/accounts when it has it;
    until then (a 404) the accounts posted to on the ledger up to today, from
    a buckets read, with `source: "ledger"` so the screen says so. The chart
    is the same for every entity, so no entity narrowing applies."""
    try:
        data = await _acct_get("/api/internal/accounts", {"status": "all"})
        raw = data.get("accounts") if isinstance(data.get("accounts"), list) else data.get("rows") or []
        rows = [{k: r.get(k) for k in _ACCOUNT_FIELDS} for r in raw if isinstance(r, dict) and r.get("account_no")]
        return {"source": "chart", "accounts": sorted(rows, key=lambda r: str(r["account_no"]))}
    except HTTPException as e:
        if not _is_404(e):
            raise
    location, locations = await _limit(scope, None, None)
    data = await _acct_get("/api/internal/reports/buckets", {"to": company_time.today().isoformat(), "by": "total", "location": location, "locations": locations})
    seen: dict = {}
    for r in data.get("rows") or []:
        code = str(r.get("account_no") or "").strip()
        if code and code not in seen:
            seen[code] = {"account_no": code, "title": str(r.get("title") or "").strip(), "section": r.get("section") or "", "active": True}
    return {"source": "ledger", "accounts": [seen[c] for c in sorted(seen)]}


@router.get("/reports/pnl")
async def report_pnl(
    from_: str = Query(alias="from"), to: str = Query(...), location: str | None = None,
    locations: str | None = None, departments: str | None = None, vendor: str | None = None, customer: str | None = None,
    employee: str | None = None, project: str | None = None, item: str | None = None,
    book: str | None = None, journals: str | None = None, scope: dict = Depends(entity_scope),
):
    """Income statement between two ISO dates, optionally for one Intacct
    location and any mix of dimensions, from the accrual or the cash book."""
    location, locations = await _limit(scope, location, locations)
    return await _acct_get("/api/internal/reports/pnl", {"from": from_, "to": to, "location": location, "book": _book(book), "journals": _journals(journals), **_dims(locations, departments, vendor, customer, employee, project, item)})


@router.get("/reports/locations")
async def report_locations(scope: dict = Depends(entity_scope)):
    """Entities (Intacct locations) on the ledger, with names - for report
    filters. A limited caller gets only the entities they may read."""
    data = await _acct_get("/api/internal/reports/locations", {})
    if scope["allowed"] is None:
        return data
    reach = await _with_children(scope["allowed"]) if scope["allowed"] else set()
    return {**data, "entities": [e for e in data.get("entities") or [] if e.get("code") in reach], "limited": True}


@router.get("/reports/dimensions")
async def report_dimensions(kind: str = Query(...), scope: dict = Depends(entity_scope)):
    """Values one dimension can be filtered by: vendor, customer, employee,
    project (Project-Job), item (codes on the ledger, with names) or department.
    The ledger kinds are every code on the WHOLE ledger with its line count -
    the accounting app keeps no entity against them, so there is no part of
    the list to give a person limited to certain entities: they get 403.
    Departments are the Intacct department list, not ledger rows, and stay
    open like the journals and the books."""
    if kind not in ("vendor", "customer", "employee", "project", "item", "department"):
        raise HTTPException(status_code=400, detail="kind must be vendor, customer, employee, project, item or department")
    if scope["allowed"] is not None and kind != "department":
        raise HTTPException(status_code=403, detail="Your accounting access is limited to certain entities. This list covers every entity, so it is not available - filter by entity or department.")
    return await _acct_get("/api/internal/reports/dimensions", {"kind": kind})


@router.get("/reports/balance-sheet")
async def report_balance_sheet(
    asof: str = Query(...), location: str | None = None,
    locations: str | None = None, departments: str | None = None, vendor: str | None = None, customer: str | None = None,
    employee: str | None = None, project: str | None = None, item: str | None = None,
    book: str | None = None, journals: str | None = None, scope: dict = Depends(entity_scope),
):
    """Balance sheet as of an ISO date, optionally for one entity and any mix of dimensions."""
    location, locations = await _limit(scope, location, locations)
    return await _acct_get("/api/internal/reports/balance-sheet", {"asof": asof, "location": location, "book": _book(book), "journals": _journals(journals), **_dims(locations, departments, vendor, customer, employee, project, item)})


@router.get("/reports/trial-balance")
async def report_trial_balance(
    from_: str = Query(alias="from"), to: str = Query(...), location: str | None = None,
    locations: str | None = None, departments: str | None = None, vendor: str | None = None, customer: str | None = None,
    employee: str | None = None, project: str | None = None, item: str | None = None,
    book: str | None = None, journals: str | None = None, scope: dict = Depends(entity_scope),
):
    """Trial balance for a date range, optionally for one entity and any mix of dimensions."""
    location, locations = await _limit(scope, location, locations)
    return await _acct_get("/api/internal/reports/trial-balance", {"from": from_, "to": to, "location": location, "book": _book(book), "journals": _journals(journals), **_dims(locations, departments, vendor, customer, employee, project, item)})


@router.get("/reports/cash-position")
async def report_cash_position(asof: str | None = None, location: str | None = None, locations: str | None = None, scope: dict = Depends(entity_scope)):
    """Bank and cash account balances as of an ISO date (today by default),
    optionally for one entity. Several entities (a picked set, or a limited
    caller's own) are read one by one and added up account by account."""
    location, locations = await _limit(scope, location, locations)
    # An entity's answer already holds its sub-entities' cash: one whose parent
    # is read too would be counted twice.
    codes = await _tops(_csv(locations))
    if len(codes) == 1:
        location, codes = codes[0], []
    if not codes:
        return await _acct_get("/api/internal/reports/cash-position", {"asof": asof, "location": location})
    parts = await asyncio.gather(*[_acct_get("/api/internal/reports/cash-position", {"asof": asof, "location": c}) for c in codes])
    accounts: dict[str, dict] = {}
    for part in parts:
        for a in part.get("accounts") or []:
            cur = accounts.setdefault(a["gl_code"], {**a, "balance": 0})
            cur["balance"] = round(cur["balance"] + (a.get("balance") or 0), 2)
            if (a.get("last_activity") or "") > (cur.get("last_activity") or ""):
                cur["last_activity"] = a["last_activity"]
    rows = sorted(accounts.values(), key=lambda a: a["gl_code"])
    return {**parts[0], "location": None, "locations": codes, "accounts": rows, "total": round(sum(a["balance"] for a in rows), 2)}


_BUCKET_BY = ("total", "month", "quarter", "year", "entity", "department", "vendor", "customer", "employee", "project", "item")


@router.get("/reports/buckets")
async def report_buckets(
    to: str = Query(...), from_: str | None = Query(default=None, alias="from"), by: str = "total", location: str | None = None,
    locations: str | None = None, departments: str | None = None, vendor: str | None = None, customer: str | None = None,
    employee: str | None = None, project: str | None = None, item: str | None = None,
    book: str | None = None, journals: str | None = None, scope: dict = Depends(entity_scope),
):
    """Sums per account per COLUMN, for the Columns dropdown on Reports (Sep 29:
    the same layouts the accounting app's Reports page offers - By Month, By
    Quarter, By Year, By Entity, By Department, By Vendor ...). `from` left out
    reads from the start of the books, which is what a balance sheet column
    needs. The screen lays the statement out; this only adds up. A person
    limited to certain entities gets columns for those entities only."""
    if by not in _BUCKET_BY:
        raise HTTPException(status_code=400, detail=f"by must be one of {', '.join(_BUCKET_BY)}")
    location, locations = await _limit(scope, location, locations)
    params = {
        "from": from_, "to": to, "by": by, "location": location, "book": _book(book), "journals": _journals(journals),
        **_dims(locations, departments, vendor, customer, employee, project, item),
    }
    try:
        return await _acct_get("/api/internal/reports/buckets", params)
    except UpstreamError as e:
        # Payroll Summary for a year (12/29/2026): past the ledger's time limit
        # the dates are read in halves and added up, as Compensation does.
        if not (e.timed_out and from_):
            raise
    from routers.accounting_compensation import in_halves   # it imports this module
    return await in_halves(params)


_AMOUNT_OPS = ("eq", "gt", "lt", "gte", "lte", "between")
_COLUMN_KEYS = ("date", "entry", "doc", "description", "account", "entity", "department", "party", "vendor", "customer", "employee", "journal", "debit", "credit")


@router.get("/search")
async def search_ledger(
    q: str | None = None,
    location: str | None = None,
    locations: str | None = None,
    from_: str | None = Query(default=None, alias="from"),
    to: str | None = None,
    party_kind: str | None = None,
    party: str | None = None,
    account: str | None = None,
    journal: str | None = None,
    journals: str | None = None,
    departments: str | None = None,
    vendor: str | None = None,
    customer: str | None = None,
    employee: str | None = None,
    project: str | None = None,
    item: str | None = None,
    min_: str | None = Query(default=None, alias="min"),
    max_: str | None = Query(default=None, alias="max"),
    book: str | None = None,
    cols: str | None = None,
    debit_op: str | None = None,
    debit_v: float | None = None,
    debit_v2: float | None = None,
    credit_op: str | None = None,
    credit_v: float | None = None,
    credit_v2: float | None = None,
    offset: int = 0,
    limit: int = 100,
    scope: dict = Depends(entity_scope),
):
    """Global search over the posted ledger (Neil, Sep 17: type a vendor or a
    customer and see every line they are on; Charmi: anything that CONTAINS what
    was typed, then filter down). Every word must appear somewhere on the line -
    description, memo, entry / document number, account, entity, vendor,
    customer, employee or amount. The same call is the report drill-down: no
    words, one `account` (GL code), a period and an entity. `cols` is a JSON
    object of column -> text, one filter box per column (Charmi, Sep 25), and
    narrows the whole result. Returns one page of lines, the totals over the
    WHOLE result, and the facets to narrow it with.

    Oct 7 (Charmi, item 31): the report's dimension filters narrow the lines
    too - `departments`, `vendor`, `customer`, `employee`, `project`, `item`,
    each a comma-separated list of codes, the same params the report reads
    take. Before, a General Ledger with a vendor picked listed every line of
    the account (1,763 payments to other payees) and timed out on All
    entities.

    Debit / Credit compared with an operator (Charmi, 10/07): `debit_op` /
    `credit_op` one of eq gt lt gte lte between, with `_v` (and `_v2` for
    between). The ledger echoes the ones it applied in `cols` as
    `debit_cmp` / `credit_cmp`; the screen checks the rest itself."""
    amount_ops = {}
    for side, op, v, v2 in (("debit", debit_op, debit_v, debit_v2), ("credit", credit_op, credit_v, credit_v2)):
        if not op:
            continue
        if op not in _AMOUNT_OPS:
            raise HTTPException(status_code=400, detail=f"{side}_op must be eq, gt, lt, gte, lte or between")
        if v is None or (op == "between" and v2 is None):
            raise HTTPException(status_code=400, detail=f"{side}_op needs a value")
        amount_ops.update({f"{side}_op": op, f"{side}_v": v, **({f"{side}_v2": v2} if op == "between" else {})})
    location, locations = await _limit(scope, location, locations)
    col_filters = None
    if cols:
        try:
            parsed = json.loads(cols)
        except ValueError:
            raise HTTPException(status_code=400, detail="cols must be a JSON object")
        if not isinstance(parsed, dict):
            raise HTTPException(status_code=400, detail="cols must be a JSON object")
        kept = {k: str(parsed[k]).strip()[:120] for k in _COLUMN_KEYS if isinstance(parsed.get(k), str) and parsed[k].strip()}
        col_filters = json.dumps(kept, sort_keys=True) if kept else None
    data = await _acct_get("/api/internal/search", {
        "q": (q or "").strip() or None, "location": location, "locations": locations, "from": from_, "to": to,
        "party_kind": party_kind if party else None, "party": party,
        "account": account, "journal": journal, "journals": _journals(journals), "min": min_, "max": max_,
        "book": _search_book(book), "cols": col_filters, "offset": max(0, offset), "limit": max(1, min(limit, 1000)),
        **_dims(None, departments, vendor, customer, employee, project, item),
        **amount_ops,
    })
    if not data.get("rows"):
        return data
    import ama_review
    return {**data, "rows": await ama_review.show_pushed_memos(data["rows"])}     # a copy: `data` is the cached answer


def _search_book(book: str | None) -> str | None:
    """The search's own `book` (all | accrual | cash, or a user book key);
    anything else is refused rather than passed through."""
    if not book:
        return None
    b = book.strip().lower()
    # "both" is the side-by-side statement view - never a book of its own,
    # here either (10/15: it used to slip through as a user book key).
    if b == "all" or b in _BOOKS or (b != "both" and _USER_BOOK.fullmatch(b)):
        return b
    raise HTTPException(status_code=400, detail="book must be all, accrual, cash or a book the accounting app lists")


@router.get("/reports/budget")
async def report_budget(
    from_: str = Query(alias="from"), to: str = Query(...), location: str | None = None, locations: str | None = None,
    budget_id: str | None = None, scope: dict = Depends(entity_scope),
):
    """The Intacct budget by account and month for a period (Charmi, item
    43: "Actual vs Budget" on the Income Statement). Answers
    {available, budget_id, budgets, rows: [{account_no, title, section, month,
    amount}], total}; {available: false} while the accounting app has no such
    route, and the screen falls back to the budget saved in Nexus."""
    location, locations = await _limit(scope, location, locations)
    if budget_id is not None and not re.fullmatch(r"[A-Za-z0-9 _.-]{1,40}", budget_id):
        raise HTTPException(status_code=400, detail="budget_id is not a budget ID")
    try:
        data = await _acct_get("/api/internal/reports/budget", {"from": from_, "to": to, "location": location, "locations": locations, "budget_id": budget_id})
    except HTTPException as e:
        if getattr(e, "upstream_status", None) == 404 or "returned 404" in str(e.detail):
            return {"available": False, "rows": [], "budgets": []}
        raise
    return {**data, "available": True}


@router.get("/books")
async def list_books(scope: dict = Depends(entity_scope)):
    """The books a report can read, for the Book selector (Charmi, item 35):
    Accrual, Cash and the user-defined Intacct books (FMV, KJE ...). The
    accounting app may not have the route yet: its 404 answers
    {available: false} and the selector keeps Accrual / Cash."""
    try:
        data = await _acct_get("/api/internal/books", {})
    except HTTPException as e:
        if getattr(e, "upstream_status", None) == 404 or "returned 404" in str(e.detail):
            return {"available": False, "books": []}
        raise
    out = []
    seen = set()
    for b in data.get("books") or []:
        if not isinstance(b, dict):
            continue
        key = str(b.get("id") or "").strip().lower()
        if not key or key in seen or not (key in _BOOKS or _USER_BOOK.fullmatch(key)):
            continue
        seen.add(key)
        out.append({
            "key": key, "label": str(b.get("title") or b.get("code") or key).strip()[:80],
            "kind": "user" if b.get("kind") == "user" else "standard",
            "journals": [str(j).upper() for j in (b.get("journals") or []) if isinstance(j, str)],
        })
    return {"available": bool(out), "books": out}


@router.get("/entry/{entry_id}")
async def ledger_entry(entry_id: str, scope: dict = Depends(entity_scope)):
    """One journal entry - header, every line, the Intacct records behind it -
    for the entry number on a search result or drill-down (Charmi, Sep 24:
    click the entry after pulling a report). `path` in the answer is where the
    accounting app shows the same entry, for "Open in Nexus Accounting". A
    caller limited to certain entities can open an entry only when every line
    of it sits in them - an entry between two entities shows both sides."""
    if not re.fullmatch(r"[0-9a-fA-F-]{36}", entry_id or ""):
        raise HTTPException(status_code=400, detail="entry id must be a uuid")
    data = await _acct_get("/api/internal/entry", {"id": entry_id})
    if scope["allowed"] is not None:
        reach = await _with_children(scope["allowed"]) if scope["allowed"] else set()
        if any((line.get("location") or "") not in reach for line in data.get("lines") or []):
            raise HTTPException(status_code=403, detail="This entry includes an entity outside your accounting access.")

    may_edit, shown = {}, {}

    def changed():
        # `nexusChanges`: who changed the entry in Intacct from Nexus (Urmi,
        # 12/24/2026) - Intacct itself only says "nexus".
        import ama_review
        from database import SessionLocal
        from routers.accounting_ask import _names
        s = SessionLocal()
        try:
            rows = ama_review.changed_by(s, entry_id, (data.get("entry") or {}).get("entry_no") or "")
            names = _names(s, [r["by"] for r in rows])
            # Edit Entry (Neil, 12/23/2026): for the people who may push, as ever.
            may_edit["may"] = ama_review.may_push(s, scope["user"].get("email") or "")
            # An entry's line carries its memo as `description` (EntryGrid.jsx).
            if data.get("lines"):
                shown["lines"] = ama_review.put_memos(data["lines"], ama_review.pushed_memos(s), "description")
            return [{**r, "byName": names.get(r["by"], "")} for r in rows]
        finally:
            s.close()
    rows = await asyncio.to_thread(changed)
    return {**data, **shown, "nexusChanges": rows, "mayEdit": bool(may_edit.get("may"))}     # a copy: `data` is the cached answer


@router.get("/access/me")
async def my_entity_access(scope: dict = Depends(entity_scope)):
    """Whether the caller is limited to certain entities, and which. The screen
    uses it to show only what will answer; the limit itself is enforced on
    every read above."""
    allowed = scope["allowed"]

    def may_post() -> bool:          # Tools > Journal Entries is there only for the people who may post (12/30/2026)
        import ama_review
        from database import SessionLocal
        db = SessionLocal()
        try:
            return ama_review.may_push(db, (scope["user"].get("email") or "").lower())
        finally:
            db.close()
    return {"limited": allowed is not None, "entities": sorted(allowed) if allowed else [], "mayPost": await asyncio.to_thread(may_post)}


# ── Single sign-on into the accounting app (Nexus is the access authority) ──
# Nobody gets a password on accounting.greensglobal.com. Holding the Nexus
# "accounting" grant (or an administrator+ role, which bypasses grants app-wide)
# is the only way in: this endpoint asks the accounting app to provision the
# caller and mint a one-time handoff link, and the browser opens it. Losing the
# grant is enforced by accounting_sso.accounting_sso_sync_loop, which posts the
# full list of grant holders every few minutes so the accounting app can
# deactivate anyone who dropped off it. The grant is its own module,
# "accounting-app" ("Nexus Accounting App" in Roles & Access), separate from
# the read-only Accounting screen in Nexus. Full/owner level -> accounting
# "admin"; viewer/editor -> "member".
# Upstream failures are 424 (Failed Dependency), NEVER 502: Cloudflare replaces
# an origin 502 with its own HTML error page, so the UI showed a bare "API
# error 502" and hid the real reason (Sep 14 - Priyanka/Pranshu could not open
# the accounting app and nobody could see why; same lesson as egnyte.py, Aug 10).
# 424 is not retried by api.js and its detail reaches the screen verbatim.
def _acct_post_sync(path: str, payload: dict) -> dict:
    r = httpx.post(
        f"{_ACCT_BASE}{path}",
        json=payload,
        headers={"x-internal-api-key": _ACCT_KEY},
        timeout=30,
    )
    if r.status_code != 200:
        raise HTTPException(status_code=424, detail=_upstream_detail(r))
    data = r.json()
    if not data.get("ok"):
        raise HTTPException(status_code=424, detail=data.get("error") or "Accounting service error")
    return data


def _display_name(email: str, db: Session) -> str:
    key = (email or "").lower()
    e = db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email == key).first()
    if e:
        name = (e.display_name or "").strip() or f"{e.first_name} {e.last_name}".strip()
        if name:
            return name
    r = db.query(models.NexusRole).filter(models.NexusRole.email == key).first()
    if r and (r.display_name or "").strip():
        return r.display_name.strip()
    return email


def accounting_role_for(user: dict, db: Session) -> str:
    """Map the caller's Nexus standing onto the accounting app's role."""
    if user["level"] >= _LEVELS["administrator"] or _module_level(user["email"], "accounting-app", db) >= _MODULE_LEVEL_RANK["full"]:
        return "admin"
    return "member"


@router.post("/launch")
async def launch_accounting(next: str | None = None, user: dict = Depends(require_module_grant("accounting-app", "viewer")), db: Session = Depends(get_db)):
    """Provision the caller in the accounting app and return a one-time URL that
    signs them in there. The URL is single-use and short-lived; the browser
    must open it immediately. Refused for anyone limited to certain entities:
    the accounting app shows every entity to everyone it lets in."""
    if allowed_entities(user, db) is not None:
        raise HTTPException(status_code=403, detail="Your accounting access is limited to certain entities, and the accounting app shows all of them. Use Reports in Nexus.")
    if not _ACCT_BASE or not _ACCT_KEY:
        raise HTTPException(status_code=503, detail="Accounting service is not configured (ACCOUNTING_BASE_URL / ACCOUNTING_INTERNAL_KEY)")
    payload = {
        "email": user["email"],
        "full_name": _display_name(user["email"], db),
        "role": accounting_role_for(user, db),
    }
    if next and next.startswith("/") and not next.startswith("//"):
        payload["next"] = next
    data = await asyncio.to_thread(_acct_post_sync, "/api/internal/sso/launch", payload)
    return {"url": data["url"], "role": payload["role"]}
