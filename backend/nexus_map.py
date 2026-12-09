"""The Nexus Map's server side (What's New > Map; Neil, 12/09/2026: "Add open
pull requests to the map", "Server side detail for IT").

The map itself is a public file the website's build writes
(frontend/scripts/nexus-map). Two things it must never carry live here,
behind sign-in:

  UNDER THE HOOD   the names behind a module - server files, routes, tables,
                   one example of why two modules are tied. The server's
                   deploy runs the same reader on the commit it ships
                   (frontend/scripts/nexus-map/detail.mjs) and keeps the
                   answer beside the code as nexus_map_detail.json - never
                   committed, never part of the website. Read by IT only
                   (`may_see_detail`). A server that shipped without the file
                   says so; nothing fails.

  BEING BUILT      the pull requests open on GitHub right now and the modules
                   each touches. Read with the token What's New already uses
                   (GITHUB_TOKEN, changelog_prs) - no new setting. A pull
                   request's changed files are matched to modules by `home_of`,
                   the SAME rule CI uses for the note on the pull request
                   (frontend/scripts/nexus-map/homes.mjs); both run
                   nexus_map_home_cases.json - change the rule, add the case,
                   change both.

GitHub is asked at most once every LIST_TTL seconds per worker, a pull
request's files once per commit, and always from the request's own thread
(the routes are sync - never on the event loop). No token, or GitHub not
answering, is not an error: the map simply shows no open work.
"""
import json
import threading
import time
from datetime import datetime, timezone
from pathlib import Path

import httpx

import auth
import changelog_prs

DETAIL_FILE = Path(__file__).with_name("nexus_map_detail.json")
SHELL = "nexus"
BUILD_MODE = "build-mode"       # the IT development team's own grant (routers/dev_notes.py)
ADMIN_LEVEL = 4

LIST_TTL = 120                  # seconds an answer is kept
MAX_PULLS = 100                 # one page of GitHub's list
MAX_FILE_PAGES = 3              # 300 changed files say where a pull request lives

_SRC = "frontend/src/"
_SERVER = "backend/"
_SITE_PARTS = ("frontend/public/", "frontend/functions/")


# ── Under the Hood ───────────────────────────────────────────────────────────

_detail = {"mtime": None, "raw": None, "data": None}
_detail_lock = threading.Lock()


def _load_detail():
    """(raw bytes, parsed) of the file the deploy wrote, or (None, None).
    Re-read only when the file changes."""
    try:
        mtime = DETAIL_FILE.stat().st_mtime
    except OSError:
        return None, None
    with _detail_lock:
        if _detail["mtime"] != mtime:
            try:
                raw = DETAIL_FILE.read_bytes()
                data = json.loads(raw)
            except (OSError, ValueError):
                raw, data = None, None
            if not isinstance(data, dict) or not isinstance(data.get("modules"), dict):
                raw, data = None, None
            _detail.update(mtime=mtime, raw=raw, data=data)
        return _detail["raw"], _detail["data"]


def detail_bytes():
    return _load_detail()[0]


def homes():
    data = _load_detail()[1]
    h = (data or {}).get("homes")
    return h if isinstance(h, dict) else None


def may_see_detail(user: dict, db) -> bool:
    """IT: an Administrator and above, or a holder of the Build Mode grant
    (the IT development team). Never an outside guest."""
    if not user or user.get("external"):
        return False
    if (user.get("level") or 0) >= ADMIN_LEVEL:
        return True
    email = (user.get("email") or "").lower()
    if not email or db is None:
        return False
    # Module attributes on purpose, like dev_notes._allowed: tests patch auth.*.
    return auth._module_level(email, BUILD_MODE, db) >= auth._MODULE_LEVEL_RANK["viewer"]


# ── Which module a changed file belongs to (homes.mjs, in Python) ────────────

def family_of(rel: str) -> str:
    parts = rel.split("/")
    stem = parts.pop()
    if stem.endswith(".py"):
        stem = stem[:-3]
    if stem.startswith("test_"):
        stem = stem[5:]
    folder = parts[0] if parts else ""
    head = (folder if folder and folder not in ("routers", "services") else stem.split("_")[0]).lower()
    return head[:-1] if len(head) > 3 and head.endswith("s") else head


def _strip_test(rel: str):
    """('tickets/Row.jsx', True) for 'tickets/Row.test.jsx'."""
    for ext in (".jsx", ".tsx", ".js", ".ts"):
        if rel.endswith(".test" + ext):
            return rel[: -len(".test" + ext)] + ext, True
    return rel, False


def home_of(path: str, table: dict):
    """The module a path belongs to; the shell for a shared file; None for a
    file that is no part of the app (docs, CI, a seed, a picture)."""
    p = str(path or "")
    if not table:
        return None
    shell = table.get("shell") or SHELL
    if p.startswith(_SRC):
        rel, is_test = _strip_test(p[len(_SRC):])
        tries = [rel]
        if is_test:      # "Thing.phone.test.jsx" stands with Thing.jsx
            stem, dot, ext = rel.rpartition(".")
            if dot and "." in stem.rsplit("/", 1)[-1]:
                tries.append(stem.rpartition(".")[0] + "." + ext)
        screens = table.get("screens") or {}
        for r in tries:
            known = screens.get(r) or (screens.get(r + "x") if r.endswith(".js") else None)
            if known:
                return known
        top = rel.split("/")[0] if "/" in rel else ""
        return (top and (table.get("dirs") or {}).get(top)) or shell
    if p.startswith(_SERVER):
        if not p.endswith(".py"):
            return None
        rel = p[len(_SERVER):]
        server = table.get("server") or {}
        if server.get(rel):
            return server[rel]
        name = rel.rsplit("/", 1)[-1]
        if name.startswith("test_"):
            for c in (name[5:], "routers/" + name[5:]):
                if server.get(c):
                    return server[c]
        return (table.get("families") or {}).get(family_of(rel)) or shell
    if p.startswith(_SITE_PARTS):
        return shell
    return None


def touched_by(paths, table) -> list:
    """[{key, files}] - the modules a list of changed paths touches, most files first."""
    count: dict = {}
    for p in paths:
        home = home_of(p, table)
        if home:
            count[home] = count.get(home, 0) + 1
    return [{"key": k, "files": n} for k, n in sorted(count.items(), key=lambda kv: (-kv[1], kv[0]))]


# ── Being Built: the open pull requests ──────────────────────────────────────

_lock = threading.Lock()
_state = {"at": 0.0, "answer": None}
_touched: dict = {}             # "<number>:<head sha>" -> [{key, files}]


def enabled() -> bool:
    return bool(changelog_prs._token())


def _author(pr: dict) -> str:
    login = ((pr.get("user") or {}).get("login") or "").strip()
    who = changelog_prs.GITHUB_PEOPLE.get(login.lower())
    return who[0] if who else login.removesuffix("[bot]")


def _changed_files(client, number) -> list:
    out: list = []
    for page in range(1, MAX_FILE_PAGES + 1):
        rows = changelog_prs._get(client, f"/pulls/{number}/files", per_page=100, page=page)
        out += [r.get("filename") or "" for r in rows]
        # A file that was renamed counts where it came from too.
        out += [r["previous_filename"] for r in rows if r.get("previous_filename")]
        if len(rows) < 100:
            break
    return out


def _read_pulls() -> list:
    table = homes()
    out, live = [], set()
    with changelog_prs._client() as client:
        rows = changelog_prs._get(client, "/pulls", state="open", sort="updated", direction="desc",
                                  per_page=MAX_PULLS)
        for pr in rows if isinstance(rows, list) else []:
            number = pr.get("number")
            key = f"{number}:{(pr.get('head') or {}).get('sha') or ''}"
            live.add(key)
            if table and key not in _touched:
                try:
                    _touched[key] = touched_by(_changed_files(client, number), table)
                except (changelog_prs.GitHubError, httpx.HTTPError, ValueError):
                    pass            # asked again next time; the pull request is still listed
            out.append({
                "number": number,
                "title": (pr.get("title") or "").strip() or f"Pull request {number}",
                "author": _author(pr),
                "draft": bool(pr.get("draft")),
                "openedAt": pr.get("created_at") or "",
                "updatedAt": pr.get("updated_at") or "",
                "base": (pr.get("base") or {}).get("ref") or "",
                "url": pr.get("html_url") or "",
                "modules": _touched.get(key),      # None = not worked out (no detail file, or GitHub did not say)
            })
    for stale in [k for k in _touched if k not in live]:
        del _touched[stale]
    return out


def open_pulls() -> dict:
    """{enabled, pulls, asOf}. `enabled: false` = no GitHub token on this
    server: the map shows no open work and never treats that as an error."""
    if not enabled():
        return {"enabled": False, "pulls": []}
    cached = _state["answer"]
    if cached is not None and time.time() - _state["at"] < LIST_TTL:
        return cached
    # One reader at a time; whoever else asks meanwhile gets the last answer.
    if not _lock.acquire(blocking=cached is None):
        return cached
    try:
        cached = _state["answer"]
        if cached is not None and time.time() - _state["at"] < LIST_TTL:
            return cached
        try:
            answer = {"enabled": True, "pulls": _read_pulls(),
                      "asOf": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")}
        except (changelog_prs.GitHubError, httpx.HTTPError, ValueError) as exc:
            # Names the address and the status only - never the token.
            print(f"[nexus-map] open pull requests not read: {type(exc).__name__}: {exc}")
            answer = cached or {"enabled": True, "pulls": [], "unread": True}
        _state.update(at=time.time(), answer=answer)
        return answer
    finally:
        _lock.release()


def _reset_for_tests():
    _state.update(at=0.0, answer=None)
    _touched.clear()
    _detail.update(mtime=None, raw=None, data=None)
