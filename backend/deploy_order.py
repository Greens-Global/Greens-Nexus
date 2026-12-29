"""An older version never replaces a newer one (Neil, 12/28/2026; docs/Deploy-Order.md).

On 12/28/2026 a build that hung for 21 minutes finished after the merge that came
later, and put the older code back on dev. The two server deploys (.github/workflows,
dev and production) now run one at a time, and ask here first:

    stamp       (build)   write which commit this code is, beside the code
    may-go      (deploy)  go=true unless what is LIVE is newer than this commit
    wait-live   (deploy)  until the server itself says it runs this commit

Newer means LIVE, never "waiting": a newer one that then failed to build would leave
nothing deployed. Somebody who starts or re-runs a deploy by hand means it - that is
how a release is rolled back - so it is never stopped. When it cannot be told what is
live, the deploy goes ahead and says so: a broken check never holds a fix back.

Standard library only: it runs on GitHub's machine before anything is installed, and
GET /version reads the stamp through `commit()`.
"""
from __future__ import annotations

import json
import os
import re
import sys
import time
import urllib.request
from pathlib import Path

STAMP = Path(__file__).resolve().parent / "deployed_commit.json"
_SHA = re.compile(r"^[0-9a-f]{40}$")


def commit() -> str:
    """The commit this code was built from; '' on a computer, or built before 12/28/2026."""
    try:
        sha = str(json.loads(STAMP.read_text(encoding="utf-8")).get("commit") or "")
    except (OSError, ValueError, AttributeError):
        return ""
    return sha if _SHA.match(sha) else ""


def _get(url: str, headers: dict | None = None) -> dict:
    with urllib.request.urlopen(urllib.request.Request(url, headers=headers or {}), timeout=20) as r:   # noqa: S310 - our own addresses
        got = json.loads(r.read().decode())
    return got if isinstance(got, dict) else {}


def live_commit(base: str) -> str:
    """What the server at `base` says it runs. '' = it does not say; raises when it does not answer."""
    sha = str(_get(base.rstrip("/") + "/version").get("commit") or "")
    return sha if _SHA.match(sha) else ""


def compared(repo: str, mine: str, live: str, token: str) -> str:
    """GitHub's word for where `live` stands against `mine`: ahead, behind, identical or diverged."""
    api = os.environ.get("GITHUB_API_URL") or "https://api.github.com"
    return str(_get(f"{api}/repos/{repo}/compare/{mine}...{live}?per_page=1",
                    {"Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json"}).get("status") or "")


def may_go(event: str, attempt: int, mine: str, read_live, compare) -> tuple[bool, str, str]:
    """(go, "notice" | "warning", why)."""
    if event != "push" or attempt > 1:
        return True, "notice", "Started by hand, so it goes whatever is live."
    try:
        live = read_live()
    except Exception as e:  # noqa: BLE001 - whatever it is, it never holds a deploy back
        return True, "warning", f"The server did not say what it runs ({type(e).__name__}), so this goes ahead unchecked."
    if not live:
        return True, "warning", "The server does not say which commit it runs yet, so this goes ahead unchecked."
    if live == mine:
        return True, "notice", "This commit is already live."
    try:
        said = compare(live)
    except Exception as e:  # noqa: BLE001
        return True, "warning", f"GitHub could not compare this with {live[:7]} ({type(e).__name__}), so it goes ahead unchecked."
    if said == "ahead":
        return False, "notice", (f"Skipped: {live[:7]} is live and newer, and holds this commit already. "
                                 "To put this one back on purpose, re-run this deploy.")
    return True, "notice", f"{live[:7]} is live; this one is not older."


def wait_live(mine: str, read_live, minutes: float, pause: float = 10, clock=time.monotonic, sleep=time.sleep) -> bool:
    """True once the server says it runs `mine`. A deploy that "succeeded" was seen four minutes
    before the new code answered, and the next deploy would have read the old one as live."""
    end = clock() + minutes * 60
    while True:
        try:
            if read_live() == mine:
                return True
        except Exception:  # noqa: BLE001 - it is restarting
            pass
        if clock() >= end:
            return False
        sleep(pause)


def _output(go: bool) -> None:
    if os.environ.get("GITHUB_OUTPUT"):
        with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as f:
            f.write(f"go={'true' if go else 'false'}\n")


def main(argv: list) -> int:
    mine, what = os.environ.get("GITHUB_SHA") or "", argv[0] if argv else ""
    if what == "stamp" and _SHA.match(mine):
        STAMP.write_text(json.dumps({"commit": mine}), encoding="utf-8")
        print(f"This is {mine[:7]}.")
        return 0
    if what == "may-go" and len(argv) == 2:
        go, level, why = may_go(os.environ.get("GITHUB_EVENT_NAME") or "", int(os.environ.get("GITHUB_RUN_ATTEMPT") or 1), mine,
                                lambda: live_commit(argv[1]),
                                lambda live: compared(os.environ.get("GITHUB_REPOSITORY") or "", mine, live, os.environ.get("GITHUB_TOKEN") or ""))
        print(f"::{level}::{why}")
        _output(go)
        return 0
    if what == "wait-live" and len(argv) >= 3:
        if wait_live(mine, lambda: live_commit(argv[1]), float(argv[2])):
            print(f"{mine[:7]} is live.")
            return 0
        only_say = "--only-say" in argv
        print(f"::{'warning' if only_say else 'error'}::The deploy finished, but after {argv[2]} minutes the server does not say it runs {mine[:7]}.")
        return 0 if only_say else 1
    print("Usage: deploy_order.py stamp | may-go <server> | wait-live <server> <minutes> [--only-say]")
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
