"""Is dev ready to go to production (Neil, 12/21/2026: "how far behind PROD
we are ... an enterprise grade setup"). What's New > Release reads it.

READ ONLY, on purpose. Nexus never releases itself: the release is a pull
request from `dev` into `main`, merged by a person ON GITHUB, where `main` is
protected and GitHub keeps the record. The dev site is the thing being tested,
so it never holds a key that can change production - never add a merge, a
"sync" or a token that can write here (Build Mode's Merge To Dev is `dev` only
for the same reason). It uses the read token What's New already has.

  waiting   what is on `dev` and not on `main`: the Map's own list and count
            (nexus_map.testing_pulls) - never a second count
  onlyMain  a hotfix that went to `main` and is not on `dev` yet: releasing
            without it on dev first is how a fix gets undone
  checks    the automatic checks on dev's newest commit
  tables    tables models.py declares on dev and not on main. The server makes
            them and turns row security on at its first start (main.py
            _enable_rls_everywhere); the page says to run the security check.

Each part fails by itself: a part GitHub would not answer is None and named in
`unread`, and `ready` is True only when every part was read and is clean -
a page that could not look never says ready.
"""
import re
import threading
import time
from datetime import datetime, timezone

import httpx

import changelog_prs
import nexus_map

TTL = 60
GREEN = {"success", "neutral", "skipped"}
_TABLE_RE = re.compile(r"""^\s+__tablename__\s*=\s*["'](\w+)["']""", re.M)
_ERRORS = (changelog_prs.GitHubError, httpx.HTTPError, ValueError, KeyError, TypeError)

_lock = threading.Lock()
_state: dict = {"at": 0.0, "answer": None}


def _checks(client, sha: str) -> dict:
    """The newest run of each named check on a commit (dev runs CI for the
    push and again for an open release: the last one is the answer)."""
    latest: dict = {}
    runs = changelog_prs._get(client, f"/commits/{sha}/check-runs", per_page=100).get("check_runs") or []
    for r in runs:
        name = str(r.get("name") or "A check")
        if name not in latest or str(r.get("started_at") or "") >= str(latest[name].get("started_at") or ""):
            latest[name] = r
    out = {"passed": [], "failed": [], "running": []}
    for name, r in sorted(latest.items()):
        if r.get("status") != "completed":
            out["running"].append({"name": name, "url": r.get("html_url") or ""})
        elif r.get("conclusion") in GREEN:
            out["passed"].append({"name": name, "url": r.get("html_url") or ""})
        else:
            out["failed"].append({"name": name, "url": r.get("html_url") or ""})
    return out


def _waiting(client) -> dict:
    rows, total = nexus_map._read_testing(client, nexus_map.homes())
    merged = changelog_prs._get(client, "/pulls", state="closed", base=nexus_map.DEV_BRANCH,
                                sort="updated", direction="desc", per_page=100)
    who = {p.get("number"): nexus_map._author(p) for p in merged if isinstance(p, dict)}
    return {"total": total, "rows": [{**r, "author": who.get(r["number"], "")} for r in rows]}


def _tables(client, ref: str) -> set:
    r = client.get(f"{changelog_prs.GITHUB_API}/repos/{changelog_prs._repo()}/contents/backend/models.py",
                   params={"ref": ref}, headers={"Accept": "application/vnd.github.raw+json"})
    if r.status_code >= 400:
        raise changelog_prs.GitHubError(f"GitHub models.py - HTTP {r.status_code}")
    names = set(_TABLE_RE.findall(r.text))
    if not names:
        raise ValueError("no tables read from models.py")
    return names


def _only_main(client) -> list:
    cmp = changelog_prs._compare(client, nexus_map.DEV_BRANCH, nexus_map.MAIN_BRANCH)
    commits = cmp.get("commits") or []
    if not commits:
        return []
    head = commits[-1].get("sha") or ""
    refs = changelog_prs._change_refs(changelog_prs._mainline(commits, head))
    return [{"number": r.get("number"), "title": nexus_map._merge_title(r)} for r in refs]


def _release_pull(client) -> dict | None:
    owner = changelog_prs._repo().split("/")[0]
    rows = changelog_prs._get(client, "/pulls", state="open", base=nexus_map.MAIN_BRANCH,
                              head=f"{owner}:{nexus_map.DEV_BRANCH}", per_page=1)
    if not rows:
        return None
    return {"number": rows[0].get("number"), "title": rows[0].get("title") or "", "url": rows[0].get("html_url") or ""}


def _last_release(client) -> str:
    head = changelog_prs._get(client, f"/commits/{nexus_map.MAIN_BRANCH}")
    return ((head.get("commit") or {}).get("committer") or {}).get("date") or ""


def _read() -> dict:
    out: dict = {"enabled": True, "unread": [],
                 "asOf": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")}

    def part(name, load):
        try:
            out[name] = load()
        except _ERRORS as exc:
            # The address and the status only - never the token.
            print(f"[release] {name} not read: {type(exc).__name__}: {exc}")
            out[name] = None
            out["unread"].append(name)

    with changelog_prs._client() as client:
        part("waiting", lambda: _waiting(client))
        part("onlyMain", lambda: _only_main(client))
        part("checks", lambda: _checks(
            client, changelog_prs._get(client, f"/branches/{nexus_map.DEV_BRANCH}")["commit"]["sha"]))
        part("tables", lambda: sorted(_tables(client, nexus_map.DEV_BRANCH) - _tables(client, nexus_map.MAIN_BRANCH)))
        part("pull", lambda: _release_pull(client))
        part("lastRelease", lambda: _last_release(client))
    checks = out["checks"]
    out["ready"] = bool(
        not out["unread"] and out["waiting"]["total"] and not out["onlyMain"]
        and checks["passed"] and not checks["failed"] and not checks["running"])
    out["github"] = ((out["pull"] or {}).get("url")
                     or f"https://github.com/{changelog_prs._repo()}/compare/"
                        f"{nexus_map.MAIN_BRANCH}...{nexus_map.DEV_BRANCH}?expand=1")
    return out


def readiness() -> dict:
    """The page's answer, a minute old at most. No GitHub token on this server
    = `enabled: false`, never an error."""
    if not nexus_map.enabled():
        return {"enabled": False}
    with _lock:
        if _state["answer"] is None or time.time() - _state["at"] >= TTL:
            _state.update(answer=_read(), at=time.time())
        return _state["answer"]


def _reset_for_tests():
    _state.update(at=0.0, answer=None)
