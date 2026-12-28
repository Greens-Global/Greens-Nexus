"""Accounting reads are ready before they are asked for (Visesh, 12/28/2026:
"make accounting super snappy").

The accounting app's copy of the ledger changes when its Intacct sync finishes,
every 30 minutes. A report between two syncs is the same report, yet every one
of the server's workers used to forget it after 5 minutes and work it out again
(2.2 seconds, measured). So:

- THE LEDGER'S VERSION is when the last sync finished (/sync-status). An answer
  is kept until the version changes, not for a number of minutes. One older
  than SOFT_SECONDS is handed out at once and read again behind it.
- ONE COPY FOR EVERY WORKER, as files in the server's own temporary folder.
  Never the Nexus database, never the shared /home drive; a new deploy starts
  with an empty folder.
- AFTER EACH SYNC the reads people really use are done ahead (warm). What is
  remembered for that is the question (path, dates, entity codes), never a
  figure. A date that means "today" or "this year" moves with the calendar.

A version that is not known, or not heard of for TRUST_SECONDS, keeps nothing:
reads then behave as they did before. Who may read what is decided in the
routes, before any of this (accounting._limit).
"""
import asyncio
import calendar
import hashlib
import json
import logging
import os
import re
import tempfile
import time
import zlib
from datetime import date, datetime
from zoneinfo import ZoneInfo

log = logging.getLogger("nexus.accounting")

DIR = os.environ.get("NEXUS_ACCT_STORE_DIR") or os.path.join(tempfile.gettempdir(), "nexus-acct-store")
# Outlives a deploy on Azure (/home is kept), so the first sync after one has a list to work from.
USED_FILE = os.path.join("/home/data" if os.environ.get("WEBSITE_SITE_NAME") else DIR, "nexus-acct-used.json")

_R = "/api/internal/reports/"
PATHS = {f"{_R}{p}" for p in ("pnl", "trial-balance", "buckets", "balance-sheet", "cash-position", "by-customer",
                              "party-months", "dimensions", "locations")} | {
    "/api/internal/accounts", "/api/internal/journals", "/api/internal/books"}
# The dashboard's ledger reads; its shared tables (`tables`) change with a click and are never kept.
DASH = "/api/internal/dashboard"
DASH_OPS = {"monthly", "cash-entities", "budget", "noi", "entities", "recon-accounts"}

SOFT_SECONDS = 300.0
TRUST_SECONDS = 600.0           # the version was last confirmed longer ago than this: keep nothing
POLL_SECONDS = 60.0
MAX_FILES = 600
WARM_MAX = 40
WARM_AT_ONCE = 2
USED_SECONDS = 3 * 24 * 3600    # a read nobody asked for in three days is not prepared
IDLE_SECONDS = 12 * 3600        # nobody in Accounting for half a day: prepare nothing

_seen: tuple[float, dict] = (0.0, {})
_noted: dict[str, float] = {}
_behind: set[str] = set()
_tasks: set[asyncio.Task] = set()


def keeps(path: str, params: dict) -> bool:
    return path in PATHS or (path == DASH and params.get("op") in DASH_OPS)


def _p(name: str) -> str:
    return os.path.join(DIR, name)


def _write(path: str, data: bytes) -> None:
    os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
    tmp = f"{path}.{os.getpid()}.{time.monotonic_ns()}.tmp"
    with open(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "wb") as f:
        f.write(data)
    os.replace(tmp, path)


def _read_json(path: str) -> dict:
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


# ── The ledger's version ────────────────────────────────────────────────────

def version() -> str:
    """The version every worker goes by, "" when it cannot be trusted. Looked
    up once a second at most (a few bytes on the local disk)."""
    global _seen
    now = time.time()
    if now - _seen[0] >= 1.0:
        _seen = (now, _read_json(_p("version.json")))
    v = _seen[1]
    return str(v.get("v") or "") if now - float(v.get("at") or 0) < TRUST_SECONDS else ""


def set_version(v: str) -> bool:
    """Confirm the version. True when it is a new one."""
    global _seen
    old = _read_json(_p("version.json")).get("v")
    row = {"v": v, "at": time.time()}
    _write(_p("version.json"), json.dumps(row).encode())
    _seen = (time.time(), row)
    return v != old


# ── The answers ─────────────────────────────────────────────────────────────

def _file(path: str, params: dict) -> str:
    slug = params["op"] if path == DASH else path.rsplit("/", 1)[-1]
    asked = json.dumps([path, sorted((k, str(v)) for k, v in params.items() if v is not None)])
    return _p(f"{slug}-{hashlib.sha256(asked.encode()).hexdigest()[:40]}.z")


def _get(path: str, params: dict, ver: str):
    try:
        with open(_file(path, params), "rb") as f:
            head, _, blob = f.read().partition(b"\n")
        meta = json.loads(head)
        if meta["v"] != ver:
            return None
        return time.time() - meta["at"], json.loads(zlib.decompress(blob))
    except (OSError, ValueError, KeyError, zlib.error):
        return None


def _put(path: str, params: dict, ver: str, data: dict) -> None:
    head = json.dumps({"v": ver, "at": time.time()}).encode()
    _write(_file(path, params), head + b"\n" + zlib.compress(json.dumps(data).encode(), 1))


async def get(path: str, params: dict):
    """(age in seconds, answer) or None."""
    ver = version()
    if not ver or not keeps(path, params):
        return None
    return await asyncio.to_thread(_get, path, params, ver)


async def put(path: str, params: dict, ver: str, data: dict) -> None:
    """Keep an answer read under `ver` - unless a sync finished meanwhile."""
    if not ver or ver != version() or not keeps(path, params):
        return
    try:
        await asyncio.to_thread(_put, path, params, ver, data)
    except OSError as e:                # a full disk never fails a report
        log.warning("accounting answer not kept: %s", e)


def forget(*slugs: str) -> None:
    """Drop every kept answer of these kinds: something they show was changed from Nexus."""
    try:
        for name in os.listdir(DIR):
            if name.endswith(".z") and name.rsplit("-", 1)[0] in slugs:
                os.remove(_p(name))
    except OSError:
        pass


def _prune(ver: str) -> None:
    kept = []
    for name in os.listdir(DIR):
        path = _p(name)
        try:
            if name.endswith(".tmp") and time.time() - os.path.getmtime(path) > 600:
                os.remove(path)
            if not name.endswith(".z"):
                continue
            with open(path, "rb") as f:
                old = json.loads(f.readline()).get("v") != ver
            if old:
                os.remove(path)
            else:
                kept.append((os.path.getmtime(path), path))
        except (OSError, ValueError):
            continue
    for _, path in sorted(kept)[:max(0, len(kept) - MAX_FILES)]:
        try:
            os.remove(path)
        except OSError:
            pass


def behind(key: str, read) -> None:
    """Read again after answering, once at a time per question."""
    if key in _behind:
        return
    _behind.add(key)

    async def run():
        try:
            await read()
        except Exception as e:  # noqa: BLE001 - the answer already given stands
            log.info("accounting read behind an answer failed: %s", e)
        finally:
            _behind.discard(key)
    t = asyncio.get_running_loop().create_task(run())
    _tasks.add(t)
    t.add_done_callback(_tasks.discard)


# ── What people ask for, so it can be ready ─────────────────────────────────

def _days() -> list[date]:
    """Today in California and in India: the two calendars Accounting is read on."""
    now = datetime.now(ZoneInfo("UTC"))
    return sorted({now.astimezone(ZoneInfo(z)).date() for z in ("America/Los_Angeles", "Asia/Kolkata")})


def _year_back(d: date) -> date:
    return d.replace(year=d.year - 1, day=min(d.day, calendar.monthrange(d.year - 1, d.month)[1]))


def _marks(d: date) -> dict[str, str]:
    base = {"today": d, "month": d.replace(day=1), "month_end": d.replace(day=calendar.monthrange(d.year, d.month)[1]),
            "year": date(d.year, 1, 1), "year_end": date(d.year, 12, 31)}
    return {**{k: v.isoformat() for k, v in base.items()}, **{f"{k}_ago": _year_back(v).isoformat() for k, v in base.items()}}


_START = ("year", "month", "year_ago", "month_ago", "today", "today_ago")
_END = ("today", "month_end", "year_end", "today_ago", "month_end_ago", "year_end_ago")
_MARK = re.compile(r"^\{(\w+)\}$")


def as_template(params: dict, days: list[date]) -> dict:
    """The question with its moving dates named: {"to": "{today}"}."""
    out = {}
    for k, v in params.items():
        if v is None:
            continue
        out[k] = v = str(v)
        if k in ("from", "to", "asof"):
            for d in reversed(days):
                m = _marks(d)
                hit = next((n for n in (_START if k == "from" else _END) if m[n] == v), None)
                if hit:
                    out[k] = "{%s}" % hit
                    break
    return out


def fill(template: dict, d: date) -> dict:
    m = _marks(d)
    return {k: m.get(_MARK.match(v)[1], v) if _MARK.match(v) else v for k, v in template.items()}


def note(path: str, params: dict) -> None:
    """Somebody asked this. One line in a log the preparing worker folds in."""
    if not keeps(path, params):
        return
    line = json.dumps([path, as_template(params, _days())], sort_keys=True)
    now = time.time()
    if now - _noted.get(line, 0) < 600:
        return
    if len(_noted) > 2000:
        _noted.clear()
    _noted[line] = now
    try:
        os.makedirs(DIR, mode=0o700, exist_ok=True)
        with open(_p("used.log"), "a", encoding="utf-8") as f:
            f.write(f"{int(now)}\t{line}\n")
    except OSError:
        pass


def _used() -> dict[str, int]:
    """{question: when last asked}, the log folded into the kept list."""
    used = {k: int(v) for k, v in _read_json(USED_FILE).items()}
    taken = _p("used.taken")
    try:
        os.replace(_p("used.log"), taken)
        with open(taken, encoding="utf-8") as f:
            for row in f:
                at, _, line = row.rstrip("\n").partition("\t")
                if at.isdigit() and line:
                    used[line] = max(used.get(line, 0), int(at))
    except OSError:
        pass
    now = time.time()
    used = dict(sorted(((k, v) for k, v in used.items() if now - v < USED_SECONDS), key=lambda x: -x[1])[:400])
    try:
        _write(USED_FILE, json.dumps(used).encode())
    except OSError:
        pass
    return used


def to_warm(used: dict[str, int], days: list[date]) -> list[tuple[str, dict]]:
    if not used or time.time() - max(used.values()) > IDLE_SECONDS:
        return []
    out, seen = [], set()
    for line in sorted(used, key=used.get, reverse=True)[:WARM_MAX]:
        path, template = json.loads(line)
        for d in days:
            params = fill(template, d)
            k = json.dumps([path, params], sort_keys=True)
            if k not in seen:
                seen.add(k)
                out.append((path, params))
    return out


async def warm(read) -> int:
    """Do the reads people use, newest first, two at a time. `read(path, params)` keeps its own answer."""
    todo = to_warm(await asyncio.to_thread(_used), _days())
    gate, done = asyncio.Semaphore(WARM_AT_ONCE), 0

    async def one(path, params):
        nonlocal done
        async with gate:
            try:
                await read(path, params)
                done += 1
            except Exception as e:  # noqa: BLE001 - it is simply read when asked for
                log.info("accounting read not prepared: %s", e)
    await asyncio.gather(*[one(*x) for x in todo])
    return done


# ── One worker per server keeps the version and prepares ────────────────────

def _claim() -> bool:
    lock = _p("lock")
    try:
        os.makedirs(DIR, mode=0o700, exist_ok=True)
        if time.time() - os.path.getmtime(lock) > TRUST_SECONDS:     # its worker died
            os.remove(lock)
    except OSError:
        pass
    try:
        os.close(os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600))
        return True
    except OSError:
        return False


def _release() -> None:
    try:
        os.remove(_p("lock"))
    except OSError:
        pass


async def tick(status, read) -> bool:
    """Ask for the version when it is due; on a new one, drop the old answers
    and prepare the new. `status()` is the accounting app's sync-status."""
    if time.time() - float(_read_json(_p("version.json")).get("at") or 0) < POLL_SECONDS:
        return False
    if not await asyncio.to_thread(_claim):
        return False
    try:
        ver = str((await status()).get("last_success_at") or "")
        if not ver or not await asyncio.to_thread(set_version, ver):
            return False
        await asyncio.to_thread(_prune, ver)
        started = time.monotonic()
        n = await warm(read)
        print(f"[acct-timing] prepared n={n} ms={(time.monotonic() - started) * 1000:.0f}", flush=True)
        return True
    finally:
        await asyncio.to_thread(_release)


async def loop() -> None:
    """Runs in every worker; the lock lets one do the work. Per server, not
    the leader's job (leader.py is one worker across every server)."""
    from routers import accounting, accounting_dashboard
    if not accounting._ACCT_BASE or not accounting._ACCT_KEY:
        return

    async def status():
        return await asyncio.to_thread(accounting._acct_get_sync, "/api/internal/sync-status", {})

    async def read(path, params):
        await (accounting_dashboard.read_live(params) if path == DASH else accounting.read_live(path, params))
    while True:
        try:
            await tick(status, read)
        except Exception as e:  # noqa: BLE001 - reports then read live
            log.warning("accounting version not read: %s", e)
        await asyncio.sleep(20)
