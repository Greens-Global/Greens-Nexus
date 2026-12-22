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

  TESTING          (Round 2) what is merged to dev and not on main yet, and
                   each update's modules and map changes, stamped when What's
                   New publishes it (`stamp`, `backfill_updates`).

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
            testing = testing_pulls()
            if testing is not None:
                # The list is capped; the count is every change (the dev bar's
                # "Not in Production", What's New).
                answer["testing"], answer["testingTotal"] = testing
        except (changelog_prs.GitHubError, httpx.HTTPError, ValueError) as exc:
            # Names the address and the status only - never the token.
            print(f"[nexus-map] open pull requests not read: {type(exc).__name__}: {exc}")
            answer = cached or {"enabled": True, "pulls": [], "unread": True}
        _state.update(at=time.time(), answer=answer)
        return answer
    finally:
        _lock.release()


# ── Testing: merged to the dev site, not in production yet (Round 2) ───────
#
# Round 2 of the Map (Neil, 12/09/2026, plan
# https://claude.ai/artifact/8VAedKnexrTivHk6dUpdcZ): Changes follows a change
# from being built to live, and the middle step is what is on `dev` and not on
# `main`. ONE compare call per refresh (with the list above, every two
# minutes) and dev's head; a merged pull request's files never change, so they
# are asked for once per number, at most FILES_PER_REFRESH new ones a time.

DEV_BRANCH = "dev"
MAIN_BRANCH = "main"
MAX_TESTING = 40
FILES_PER_REFRESH = 10
_merged_touched: dict = {}      # pull request number -> [{key, files}]


def _merge_title(ref: dict) -> str:
    """A merge commit says "Merge pull request #N from org/branch", then the
    pull request's title on its own line; a squash merge is "Title (#N)"."""
    if ref.get("title"):
        return ref["title"]
    lines = [ln.strip() for ln in (ref.get("message") or "").split("\n") if ln.strip()]
    if len(lines) > 1 and lines[0].startswith("Merge pull request"):
        return lines[1]
    subject = lines[0] if lines else ""
    return changelog_prs._SQUASH_RE.sub("", subject).strip() or subject


def _read_testing(client, table) -> tuple[list, int]:
    """The newest MAX_TESTING changes on dev and not in production, and how
    many there are in all."""
    head = ((changelog_prs._get(client, f"/branches/{DEV_BRANCH}") or {}).get("commit") or {}).get("sha") or ""
    cmp = changelog_prs._compare(client, MAIN_BRANCH, head or DEV_BRANCH)
    refs = changelog_prs._change_refs(changelog_prs._mainline(cmp.get("commits") or [], head))
    total = len(refs)
    refs = list(reversed(refs))[:MAX_TESTING]     # newest first
    asked = 0
    out = []
    for ref in refs:
        number = ref.get("number")
        if table and number and number not in _merged_touched and asked < FILES_PER_REFRESH:
            asked += 1
            try:
                _merged_touched[number] = touched_by(_changed_files(client, number), table)
            except (changelog_prs.GitHubError, httpx.HTTPError, ValueError):
                pass
        out.append({
            "number": number,
            "title": _merge_title(ref) or (f"Pull request {number}" if number else "A change"),
            "mergedAt": ref.get("date") or "",
            "url": (f"https://github.com/{changelog_prs._repo()}/pull/{number}" if number
                    else f"https://github.com/{changelog_prs._repo()}/commit/{ref.get('sha', '')}"),
            "modules": _merged_touched.get(number) if number else None,
        })
    return out, total


def testing_pulls() -> tuple[list, int] | None:
    """What is on the dev site and not in production, newest first, and how
    many in all; None when GitHub does not say (the map then counts the
    updates still on dev)."""
    try:
        with changelog_prs._client() as client:
            return _read_testing(client, homes())
    except (changelog_prs.GitHubError, httpx.HTTPError, ValueError) as exc:
        print(f"[nexus-map] testing not read: {type(exc).__name__}: {exc}")
        return None


# ── An update's place on the map, stored when What's New publishes it ───────
#
# What's New publishes an update per change that landed (task_config
# generate_changelog_from_commits) and already holds that change's files. The
# same rule as the pull request note says which modules they belong to
# (`mapModules`), and the note itself says what the change did to the map
# (`mapChanges`: its lines, read back from the comment CI wrote). Both are
# extras: no detail file, no note or GitHub not answering leaves the update
# exactly as before.

NOTE_MARK = "<!-- nexus-map-note -->"
DATA_MARK = "<!-- nexus-map-data "
BACKFILL_DAYS = 90
BACKFILL_PER_RUN = 10


def modules_of_files(files) -> list | None:
    table = homes()
    if not table:
        return None
    return touched_by([f for f in (files or []) if f], table)


def _note_data(body: str) -> dict | None:
    """The data CI writes at the end of its note: `<!-- nexus-map-data {...} -->`."""
    start = (body or "").find(DATA_MARK)
    if start < 0:
        return None
    end = body.find("-->", start)
    try:
        data = json.loads(body[start + len(DATA_MARK):end].strip())
    except ValueError:
        return None
    return data if isinstance(data, dict) else None


def map_changes_of(number) -> list | None:
    """The map note's own lines for one pull request ("Tickets now works with
    Tasks."), or None when there is no note to read."""
    if not number or not enabled():
        return None
    try:
        with changelog_prs._client() as client:
            rows = changelog_prs._get(client, f"/issues/{number}/comments", per_page=100)
    except (changelog_prs.GitHubError, httpx.HTTPError, ValueError):
        return None
    for row in rows if isinstance(rows, list) else []:
        body = row.get("body") or ""
        if not body.startswith(NOTE_MARK):
            continue
        data = _note_data(body)
        if data is None:
            return None
        return [str(c)[:200] for c in (data.get("changes") or []) if isinstance(c, str) and c.strip()][:12]
    return None


def stamp(payload: dict, change: dict) -> dict:
    """`mapModules` and `mapChanges` for an update made from `change` (a dict
    of changelog_prs `_details`). Never raises."""
    out = {}
    try:
        mods = modules_of_files(change.get("files"))
        if mods:
            out["mapModules"] = mods[:12]
        if change.get("kind", "pr") == "pr" and change.get("number"):
            changes = map_changes_of(change["number"])
            if changes:
                out["mapChanges"] = changes
    except Exception as exc:  # noqa: BLE001 - a map extra never fails a publish
        print(f"[nexus-map] update not stamped: {type(exc).__name__}: {exc}")
    return {**payload, **out}


def backfill_updates(db, models, now=None) -> int:
    """Stamp a few recent updates published before Round 2 (from a pull
    request, the last BACKFILL_DAYS days, no `mapModules` yet): their files
    from GitHub, BACKFILL_PER_RUN a run. Returns how many were stamped."""
    if not enabled() or not homes():
        return 0
    now = now or datetime.now(timezone.utc)
    since = (now.timestamp() - BACKFILL_DAYS * 86400)
    done = 0
    rows = db.query(models.TaskChangelogEntry).all()
    try:
        client = changelog_prs._client()
    except Exception:  # noqa: BLE001
        return 0
    with client:
        for e in rows:
            if done >= BACKFILL_PER_RUN:
                break
            p = e.payload if isinstance(e.payload, dict) else {}
            number = p.get("prNumber")
            if p.get("origin") != "pr" or "mapModules" in p or not isinstance(number, int):
                continue
            try:
                when = datetime.fromisoformat(str(p.get("releasedAt") or e.created_at or "").replace("Z", "+00:00")).timestamp()
            except ValueError:
                continue
            if when < since:
                continue
            try:
                files = _changed_files(client, number)
            except (changelog_prs.GitHubError, httpx.HTTPError, ValueError):
                continue
            stamped = stamp(p, {"kind": "pr", "number": number, "files": files})
            # Asked once: an update with no module to name says so with [].
            stamped.setdefault("mapModules", [])
            e.payload = stamped
            done += 1
    if done:
        db.commit()
    return done


def _reset_for_tests():
    _state.update(at=0.0, answer=None)
    _touched.clear()
    _merged_touched.clear()
    _detail.update(mtime=None, raw=None, data=None)
