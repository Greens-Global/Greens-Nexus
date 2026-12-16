"""What's New > Builders (Neil, 12/16/2026): who built Nexus, for
Administrators.

  GET /whats-new/builders   the team's share of the code: who wrote the code
                            in Nexus today, lines added and removed, commits
                            and pull requests (all time, 90 and 30 days), the
                            last 12 weeks, and who wrote most of each module.

The figures are counted from git by the API deploy
(`frontend/scripts/builders/count.mjs`) on the commit it ships and kept beside
the server's code as `builders_stats.json` - never committed, never part of
the website. A server shipped without the file answers `available: false`.
Nothing here reads git or GitHub when a person opens the tab.

Administrators and above only (level 4), never an outside guest - a 403,
never a 401 (the app reads a 401 as a dead sign-in). A sync route: the file
is read in FastAPI's threadpool, off the event loop.
"""
import json
import threading
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException

import changelog_prs
from auth import get_current_user

router = APIRouter(prefix="/whats-new", tags=["What's New"])

STATS_FILE = Path(__file__).resolve().parent.parent / "builders_stats.json"
ADMIN_LEVEL = 4
NOT_MATCHED = "claude-not-matched"

_cache = {"mtime": None, "data": None}
_lock = threading.Lock()


def may_see(user: dict) -> bool:
    """An Administrator or a Super Administrator; never an outside guest."""
    return bool(user) and not user.get("external") and (user.get("level") or 0) >= ADMIN_LEVEL


def _load():
    """The parsed file, re-read only when the deploy wrote a new one."""
    try:
        mtime = STATS_FILE.stat().st_mtime
    except OSError:
        return None
    with _lock:
        if _cache["mtime"] != mtime:
            try:
                data = json.loads(STATS_FILE.read_bytes())
            except (OSError, ValueError):
                data = None
            if not isinstance(data, dict) or not isinstance(data.get("people"), list):
                data = None
            _cache.update(mtime=mtime, data=data)
        return _cache["data"]


def _named(row: dict) -> dict:
    """A row with the person's Nexus name and work email (the profile photo is
    keyed on it) when the login is one of ours; work Claude wrote that no pull
    request could be matched to says so; anyone else keeps their git name."""
    login = str(row.get("login") or "")
    if login == NOT_MATCHED:
        return {**row, "name": "Claude, Not Matched to a Pull Request", "email": "", "unmatched": True}
    dev = changelog_prs.known_developer({"login": login})
    if dev.get("email"):
        return {**row, "name": dev["name"], "email": dev["email"]}
    return {**row, "name": row.get("gitName") or login.split(":", 1)[-1], "email": ""}


@router.get("/builders")
def builders(user: dict = Depends(get_current_user)):
    if not may_see(user):
        raise HTTPException(403, "Builders is for Administrators.")
    data = _load()
    if data is None:
        return {"available": False}
    return {**data, "available": True, "people": [_named(r) for r in data.get("people") or [] if isinstance(r, dict)]}
