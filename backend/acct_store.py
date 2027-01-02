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
- AFTER EACH SYNC the reads people really use are done ahead (warm), the ones
  that take longest first. What is remembered for that is the question (path,
  dates, entity codes) and how long it took, never a figure. A date that means
  "today" or "this year" moves with the calendar.
- THE SCREENS MOVE TO A NEW LEDGER TOGETHER (12/29/2026): while the new
  answers are prepared everyone keeps reading the last ones, then the version
  changes. Before, it changed first, and whoever opened Accounting in that
  half minute waited for every read.
- A READ THAT KEEPS FAILING IS LEFT ALONE (01/02/2027). One report past the
  ledger's time limit was asked again, in its eight pieces, after every sync:
  sixteen eight-second failures an hour beside everyone else's reads. Failed
  for GIVE_UP syncs in a row, it is prepared no more until somebody asks for
  it again.
- A read that is one of a hundred behind one screen (the Income Roll's
  payments, which keep a copy of their own) is `quiet`: it is not remembered,
  or it would push the reports people wait for off the list.

A version that is not known, or not heard of for TRUST_SECONDS, keeps nothing:
reads then behave as they did before. Who may read what is decided in the
routes, before any of this (accounting._limit).
"""
import asyncio
import calendar
import contextvars
import hashlib
import json
import logging
import os
import re
import tempfile
import time
import zlib
from contextlib import contextmanager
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
# The dashboard's reads. `tables` is what the team clicks (close ticks, notes,
# views): kept for minutes, not until the next sync, and forgotten by a write.
DASH = "/api/internal/dashboard"
SHARED = "tables"
# The vendor and customer list (1.5 MB, two seconds): its own copy moves with the sync too.
PARTNERS = "/api/internal/partners"
DASH_OPS = {"monthly", "cash-entities", "budget", "noi", "entities", "recon-accounts", SHARED}

SOFT_SECONDS = 300.0
TRUST_SECONDS = 600.0           # the version was last confirmed longer ago than this: keep nothing
POLL_SECONDS = 60.0
MAX_FILES = 600
WARM_MAX = 120
WARM_AT_ONCE = 3
WARM_SECONDS = 90.0             # preparing stops here: what is left is read when asked for
SHARED_SOFT = 10.0              # the team's own tables: read again behind the answer after this
SHARED_KEEP = 600.0
USED_SECONDS = 3 * 24 * 3600    # a read nobody asked for in three days is not prepared
IDLE_SECONDS = 12 * 3600        # nobody in Accounting for half a day: prepare nothing
GIVE_UP = 2                     # failed this many syncs in a row: no longer prepared

_seen: tuple[float, dict] = (0.0, {})
_noted: dict[str, float] = {}
_behind: set[str] = set()
_tasks: set[asyncio.Task] = set()
_preparing: contextvars.ContextVar[str] = contextvars.ContextVar("acct_store_preparing", default="")
_quiet: contextvars.ContextVar[bool] = contextvars.ContextVar("acct_store_quiet", default=False)


def keeps(path: str, params: dict) -> bool:
    if path == PARTNERS:            # the whole list only - never what somebody searched for
        return {k for k, v in params.items() if v not in (None, "")} == {"kind"}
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


def sync_status() -> dict:
    """The accounting app's sync-status as the last tick read it, {} when that is too long ago."""
    d = _read_json(_p("status.json"))
    return d.get("status") or {} if time.time() - float(d.get("at") or 0) < TRUST_SECONDS else {}


# ── Read Intacct now ─────────────────────────────────────────────────────────
# The accounting app reads Intacct every half hour. A change made in between
# (Urmi, 12/29/2026: a memo changed in Intacct, "still not on Nexus") is asked
# for when Nexus itself has just written to Intacct: any worker leaves the ask,
# the one that keeps the version sends it. Somebody pressing Refresh asks at
# once (POST /accounting/ledger-sync) and only notes it here.
SYNC_GAP = 60.0


def want_sync() -> None:
    try:
        _write(_p("wanted"), b"1")
    except OSError:
        pass


def asked_now() -> None:
    """A sync was just asked for: look for its version sooner."""
    now = time.time()
    try:
        _write(_p("asked.json"), json.dumps({"at": now, "for": now}).encode())
    except OSError:
        pass


def _wanted() -> float:
    try:
        return os.path.getmtime(_p("wanted"))
    except OSError:
        return 0.0


async def _ask_for_sync(start) -> bool:
    """Send a waiting ask, one a minute at most. An ask made while a sync was
    already under way stays: that one may have read past the change."""
    wanted, asked = _wanted(), _read_json(_p("asked.json"))
    if not wanted or wanted <= float(asked.get("for") or 0) or time.time() - float(asked.get("at") or 0) < SYNC_GAP:
        return False
    try:
        started = bool((await start()).get("started"))
    except Exception as e:  # noqa: BLE001 - the half-hourly sync still comes
        log.info("accounting sync not asked for: %s", e)
        started = True      # not tried again until somebody asks again
    await asyncio.to_thread(_write, _p("asked.json"), json.dumps({"at": time.time(), "for": wanted if started else asked.get("for") or 0}).encode())
    return started


def _poll_seconds() -> float:
    """The version is looked for sooner for a few minutes after a sync was asked for."""
    return 15.0 if time.time() - float(_read_json(_p("asked.json")).get("at") or 0) < 300 else POLL_SECONDS


def preparing() -> bool:
    """This read is done ahead for the next version: nobody is shown it yet."""
    return bool(_preparing.get())


def writing() -> str:
    """The version an answer read now belongs to."""
    return _preparing.get() or version()


@contextmanager
def quiet():
    """Reads inside are not remembered as something to prepare."""
    token = _quiet.set(True)
    try:
        yield
    finally:
        _quiet.reset(token)


def set_version(v: str) -> bool:
    """Confirm the version. True when it is a new one."""
    global _seen
    old = _read_json(_p("version.json")).get("v")
    row = {"v": v, "at": time.time()}
    _write(_p("version.json"), json.dumps(row).encode())
    _seen = (time.time(), row)
    return v != old


# ── The answers ─────────────────────────────────────────────────────────────

def _slug(path: str, params: dict) -> str:
    return params["op"] if path == DASH else path.rsplit("/", 1)[-1]


def soft_seconds(path: str, params: dict) -> float:
    """An answer older than this is handed out and read again behind."""
    return SHARED_SOFT if path == DASH and params.get("op") == SHARED else SOFT_SECONDS


def _file(path: str, params: dict, ver: str) -> str:
    """One file for a question AND a version: preparing the next never touches the one being read."""
    slug = _slug(path, params)
    asked = json.dumps([ver, path, sorted((k, str(v)) for k, v in params.items() if v is not None)])
    return _p(f"{slug}-{hashlib.sha256(asked.encode()).hexdigest()[:40]}.z")


def _get(path: str, params: dict, ver: str):
    try:
        with open(_file(path, params, ver), "rb") as f:
            head, _, blob = f.read().partition(b"\n")
        meta = json.loads(head)
        age = time.time() - meta["at"]
        if meta["v"] != ver or (_slug(path, params) == SHARED and age >= SHARED_KEEP):
            return None
        return age, json.loads(zlib.decompress(blob))
    except (OSError, ValueError, KeyError, zlib.error):
        return None


def _put(path: str, params: dict, ver: str, data: dict) -> None:
    head = json.dumps({"v": ver, "at": time.time()}).encode()
    _write(_file(path, params, ver), head + b"\n" + zlib.compress(json.dumps(data).encode(), 1))


async def get(path: str, params: dict):
    """(age in seconds, answer) or None."""
    ver = version()
    if not ver or not keeps(path, params):
        return None
    return await asyncio.to_thread(_get, path, params, ver)


def changes(path: str, params: dict) -> str:
    """Moves each time something this read shows is changed from Nexus (forget)."""
    try:
        with open(_p(f"{_slug(path, params)}.changed"), encoding="utf-8") as f:
            return f.read()
    except OSError:
        return ""


async def put(path: str, params: dict, ver: str, data: dict, seen: str = "") -> None:
    """Keep an answer read under `ver` - unless a sync finished meanwhile, or
    (`seen` = changes() before the read) someone changed what it shows."""
    if not ver or ver != writing() or not keeps(path, params) or seen != changes(path, params):
        return
    try:
        await asyncio.to_thread(_put, path, params, ver, data)
    except OSError as e:                # a full disk never fails a report
        log.warning("accounting answer not kept: %s", e)


def forget(*slugs: str) -> None:
    """Drop every kept answer of these kinds: something they show was changed from Nexus."""
    try:
        for slug in slugs:              # first: a read already on its way is then not kept
            _write(_p(f"{slug}.changed"), str(time.time_ns()).encode())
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
    if _quiet.get() or not keeps(path, params):
        return
    line = _line(path, params)
    now = time.time()
    if now - _noted.get(line, 0) < 600:
        return
    if len(_noted) > 2000:
        _noted.clear()
    _noted[line] = now
    _log_used(str(int(now)), line)


def _line(path: str, params: dict) -> str:
    return json.dumps([path, as_template(params, _days())], sort_keys=True)


def _log_used(what: str, line: str) -> None:
    try:
        os.makedirs(DIR, mode=0o700, exist_ok=True)
        with open(_p("used.log"), "a", encoding="utf-8") as f:
            f.write(f"{what}\t{line}\n")
    except OSError:
        pass


def took(path: str, params: dict, ms: float) -> None:
    """How long the accounting app needed for it: the slowest are prepared first."""
    if not _quiet.get() and keeps(path, params):
        _log_used(f"ms{int(ms)}", _line(path, params))


def _used() -> dict[str, list]:
    """{question: [when last asked, how long it takes in ms, syncs it has failed
    in a row]}, the log folded into the kept list in the order it was written.
    (An older list has the time only, or no failures.)"""
    used = {k: ([int(x) for x in v] + [0, 0])[:3] if isinstance(v, list) else [int(v), 0, 0] for k, v in _read_json(USED_FILE).items()}
    taken = _p("used.taken")
    try:
        os.replace(_p("used.log"), taken)
        with open(taken, encoding="utf-8") as f:
            for row in f:
                at, _, line = row.rstrip("\n").partition("\t")
                if at.isdigit() and line:
                    was = used.setdefault(line, [0, 0, 0])
                    was[0], was[2] = max(was[0], int(at)), 0       # asked again: worth another try
                elif at.startswith("ms") and at[2:].isdigit() and line in used:
                    used[line][1:] = [int(at[2:]), 0]
                elif at == "failed" and line in used:
                    used[line][2] += 1
    except OSError:
        pass
    now = time.time()
    used = dict(sorted(((k, v) for k, v in used.items() if now - v[0] < USED_SECONDS), key=lambda x: -x[1][0])[:400])
    try:
        _write(USED_FILE, json.dumps(used).encode())
    except OSError:
        pass
    return used


def to_warm(used: dict[str, list], days: list[date]) -> list[tuple[str, dict]]:
    """The reads asked for last, the slowest of them first. One nobody has
    timed yet counts as a second."""
    if not used or time.time() - max(v[0] for v in used.values()) > IDLE_SECONDS:
        return []
    out, seen = [], set()
    last = sorted((k for k, v in used.items() if sum(v[2:]) < GIVE_UP), key=lambda k: used[k][0], reverse=True)[:WARM_MAX]
    for line in sorted(last, key=lambda k: used[k][1] or 1000, reverse=True):
        path, template = json.loads(line)
        for d in days:
            params = fill(template, d)
            k = json.dumps([path, params], sort_keys=True)
            if k not in seen:
                seen.add(k)
                out.append((path, params))
    return out


async def warm(read) -> int:
    """Do the reads people use, a few at a time, for WARM_SECONDS at most.
    `read(path, params)` keeps its own answer."""
    todo = to_warm(await asyncio.to_thread(_used), _days())
    gate, done, until = asyncio.Semaphore(WARM_AT_ONCE), 0, time.monotonic() + WARM_SECONDS
    failed: set[str] = set()        # counted once a sync, though one question may be read for two days

    async def one(path, params):
        nonlocal done
        async with gate:
            if time.monotonic() >= until:
                return
            try:
                await read(path, params)
                done += 1
            except Exception as e:  # noqa: BLE001 - it is simply read when asked for
                failed.add(_line(path, params))
                log.info("accounting read not prepared: %s", e)
    await asyncio.gather(*[one(*x) for x in todo])
    for line in failed:
        await asyncio.to_thread(_log_used, "failed", line)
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


async def tick(status, read, start=None) -> bool:
    """Ask for the version when it is due; on a new one, prepare its answers,
    then move everyone to it and drop the old ones. `status()` is the
    accounting app's sync-status."""
    asking = start is not None and _wanted() > float(_read_json(_p("asked.json")).get("for") or 0)
    if not asking and time.time() - float(_read_json(_p("version.json")).get("at") or 0) < _poll_seconds():
        return False
    if not await asyncio.to_thread(_claim):
        return False
    try:
        if start is not None:
            await _ask_for_sync(start)
        said = await status()
        await asyncio.to_thread(_write, _p("status.json"), json.dumps({"at": time.time(), "status": said}).encode())
        ver = str(said.get("last_success_at") or "")
        now = version()
        if not ver or now == ver or not now:
            # Nothing new - or nothing known, and then there is nothing to keep showing.
            if not ver or not await asyncio.to_thread(set_version, ver):
                return False
            now = ""
        else:
            await asyncio.to_thread(set_version, now)      # still what everyone reads, for as long as this takes
        started = time.monotonic()
        token = _preparing.set(ver)
        try:
            n = await warm(read)
        finally:
            _preparing.reset(token)
        if now:
            await asyncio.to_thread(set_version, ver)
        await asyncio.to_thread(_prune, ver)
        print(f"[acct-timing] prepared n={n} ms={(time.monotonic() - started) * 1000:.0f}", flush=True)
        return True
    finally:
        await asyncio.to_thread(_release)


async def loop() -> None:
    """Runs in every worker; the lock lets one do the work. Per server, not
    the leader's job (leader.py is one worker across every server)."""
    from routers import accounting, accounting_dashboard, accounting_partners
    if not accounting._ACCT_BASE or not accounting._ACCT_KEY:
        return

    async def status():
        return await asyncio.to_thread(accounting._acct_get_sync, "/api/internal/sync-status", {})

    async def start():
        return await asyncio.to_thread(accounting.start_sync)

    async def read(path, params):
        if path == DASH:
            await accounting_dashboard.read_live(params)
        elif path == PARTNERS:
            await accounting_partners.read_live(params)
        else:
            await accounting.read_live(path, params)
    while True:
        try:
            await tick(status, read, start)
        except Exception as e:  # noqa: BLE001 - reports then read live
            log.warning("accounting version not read: %s", e)
        await asyncio.sleep(20)
