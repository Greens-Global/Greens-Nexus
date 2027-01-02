"""The iPhone push settings are on both copies of the production server (01/01/2027;
docs/Deploy-Order.md, "Settings on Both Copies").

A release deploys to the staging slot and swaps it with production, and a setting
goes with the slot it was saved on. Apple's keys were on one slot only, so the
release of 01/01/2027 swapped them out and the iPhones stopped ringing. Before every
swap the deploy (.github/workflows/main_greens-nexus-api.yml) asks here:

    slot_settings.py <production.json> <staging.json> <out.json>

Both files are `az webapp config appsettings list`. <out.json> is what staging
lacks or has differently, for `az ... set --settings @out.json`; it is not written
when there is nothing to copy. A setting production does not have is left as
staging has it, never blanked: the swap then brings it back to production.

No value is ever printed. Standard library only.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

NAMES = ("APNS_KEY_ID", "APNS_TEAM_ID", "APNS_KEY", "APNS_KEY_PATH")      # apns.py


def _held(rows: list) -> dict:
    return {r["name"]: r["value"] for r in rows if r.get("name") in NAMES and (r.get("value") or "").strip()}


def to_copy(production: list, staging: list) -> tuple[dict, str, str]:
    """({name: value} to set on staging, notice | warning, what to say about it)."""
    live, next_up = _held(production), _held(staging)
    if not live and not next_up:
        return {}, "warning", "iPhone push is set up on neither copy of the server, so no iPhone rings."
    if not live:
        return {}, "warning", "Production has no iPhone push settings. This release brings back the ones on staging: " + ", ".join(next_up) + "."
    new = {n: v for n, v in live.items() if next_up.get(n) != v}
    if not new:
        return {}, "notice", "Both copies of the server have the same iPhone push settings."
    return new, "notice", "Copied from production to staging: " + ", ".join(new) + "."


def main(args: list[str]) -> int:
    if len(args) != 3:
        print("usage: slot_settings.py <production.json> <staging.json> <out.json>")
        return 2
    production, staging = (json.loads(Path(p).read_text(encoding="utf-8") or "[]") for p in args[:2])
    for value in {**_held(staging), **_held(production)}.values():
        for line in filter(None, map(str.strip, value.splitlines())):
            print(f"::add-mask::{line}")      # a key has many lines, and GitHub hides one line at a time
    new, level, words = to_copy(production, staging)
    if new:
        Path(args[2]).write_text(json.dumps(new), encoding="utf-8")
    print(f"::{level}::{words}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
