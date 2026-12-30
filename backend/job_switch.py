"""The per-job off switch for the built-in background automations (Neil,
Oct 28 2026: "automations should be managed ... a good ability to turn
these off"; spec 6.9 item 6, the follow-up the Workflows release left open).

ONE organization-wide list: the NexusSetting ``automations.off`` holds a JSON
list of job keys (the keys of ``workflows.automations.jobs()``), written by
a Global Admin from Workflows > Automations. Every loop's synchronous tick
starts with ``if job_switch.off("<key>"): return <empty>`` - the loop keeps
ticking and sleeping, it just does nothing while its key is in the list, so
switching back on needs no restart.

``off()`` reads through a process cache refreshed at most every 30 seconds
from its own short-lived session, so forty loops asking every minute cost
one query per half minute. It never raises: a list that cannot be read (no
database, no table yet) leaves the last list read standing, and a process
that has never read one runs every job - the switch can only ever turn work
off, never break it, and a database hiccup never turns work back ON.
Dependency-free on purpose: ``database`` and ``models`` are imported inside
the functions so every loop module can import this at the top without a cycle.
"""
from __future__ import annotations

import json
import threading
import time
from datetime import datetime, timezone

KEY = "automations.off"
CACHE_SEC = 30.0

_lock = threading.Lock()
_cache: dict = {"at": None, "keys": frozenset()}


def _parse(value) -> list[str]:
    """The stored list, as a list of distinct non-empty strings in order."""
    try:
        raw = json.loads(value) if isinstance(value, str) and value else []
    except (TypeError, ValueError):
        return []
    if not isinstance(raw, list):
        return []
    out: list[str] = []
    for k in raw:
        if isinstance(k, str) and k.strip() and k.strip() not in out:
            out.append(k.strip())
    return out


def _read_keys() -> frozenset:
    import database
    import models
    db = database.SessionLocal()
    try:
        row = db.get(models.NexusSetting, KEY)
        return frozenset(_parse(row.value if row is not None else ""))
    finally:
        db.close()


def invalidate() -> None:
    """Forget how fresh the cache is; the next ``off()`` reads the database.
    The list last read is kept until that read answers: a read that fails
    right after a change must not switch every job back on."""
    with _lock:
        _cache["at"] = None


def off(key: str) -> bool:
    """True when the job is switched off. Never raises.
    On dev, the jobs that drain production's mailboxes or write people's
    Microsoft accounts are off whatever the list says (dev_guard.FORCED_OFF).

    A list that cannot be read (an unreachable database, a pool with no
    connection to give) leaves the LAST list read standing (12/29/2026): it
    used to answer with an empty one, so a job somebody had switched off ran
    again for the next half minute of every database hiccup. Only a process
    that has never read the list treats an error as "on". The read is made
    outside the lock - one slow query no longer holds every loop's thread."""
    try:
        import dev_guard
        if dev_guard.forced_off(str(key or "")):
            return True
    except Exception:
        pass
    try:
        now = time.monotonic()
        with _lock:
            at = _cache["at"]
            if at is not None and now - at < CACHE_SEC:
                return str(key or "") in _cache["keys"]
            # This thread reads; the others keep the list they have meanwhile,
            # and a dead database is asked once a window, not on every tick.
            _cache["at"] = now
        try:
            keys = _read_keys()
        except Exception:
            keys = None
        with _lock:
            if keys is not None:
                _cache["keys"] = keys
            return str(key or "") in _cache["keys"]
    except Exception:
        return False


def off_keys(db) -> list[str]:
    """The keys switched off, read from the caller's session (no cache)."""
    import models
    row = db.get(models.NexusSetting, KEY)
    return _parse(row.value if row is not None else "")


def set_off(db, key: str, off_now: bool, actor: str = "") -> list[str]:
    """Add or remove one key; the caller commits. Returns the new list."""
    import models
    key = str(key or "").strip()
    keys = off_keys(db)
    if off_now and key and key not in keys:
        keys.append(key)
    elif not off_now and key in keys:
        keys = [k for k in keys if k != key]
    row = db.get(models.NexusSetting, KEY)
    if row is None:
        row = models.NexusSetting(key=KEY)
        db.add(row)
    row.value = json.dumps(keys)
    row.updated_by = (actor or "").lower()
    row.updated_at = datetime.now(timezone.utc).isoformat()
    invalidate()
    return keys


# ── The last run of a job (Oct 29 2026, Knowledge Base WP 4.1) ────────────────
# A job that wants Workflows > Automations to say when it last ran and what
# it did calls record_run() at the end of its pass. One NexusSetting row per
# job ("job_run.<key>"), overwritten each run - a summary, not a history.

RUN_PREFIX = "job_run."


def record_run(key: str, items: list[dict], errors: list[str] | None = None) -> None:
    """Store {at, items: [{label, count}], errors} for the job. Never raises -
    a job is never stopped by its own report."""
    try:
        import database
        import models
        db = database.SessionLocal()
        try:
            row = db.get(models.NexusSetting, RUN_PREFIX + key)
            if row is None:
                row = models.NexusSetting(key=RUN_PREFIX + key)
                db.add(row)
            row.value = json.dumps({"at": datetime.now(timezone.utc).isoformat(),
                                    "items": [{"label": str(i.get("label") or ""), "count": int(i.get("count") or 0)} for i in items],
                                    "errors": [str(e)[:300] for e in (errors or [])][:10]})
            row.updated_by = "nexus"
            row.updated_at = datetime.now(timezone.utc).isoformat()
            db.commit()
        finally:
            db.close()
    except Exception as e:  # noqa: BLE001
        print(f"[job-switch] could not record the {key} run: {type(e).__name__}: {e}")


def last_runs(db) -> dict:
    """{key: {at, items, errors}} for every job that has reported a run."""
    import models
    out = {}
    for row in db.query(models.NexusSetting).filter(models.NexusSetting.key.like(RUN_PREFIX + "%")).all():
        try:
            out[row.key[len(RUN_PREFIX):]] = json.loads(row.value or "{}")
        except (TypeError, ValueError):
            continue
    return out
