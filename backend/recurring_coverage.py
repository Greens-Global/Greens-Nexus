"""Untracked Recurring - what posts to the ledger most months and has no line
on MRE or MRI (12/01/2026, Neil: "give it a full pass ... use production
data").

The production pass found MRE following about 30% of the vendor dollars that
recur: 135 vendor and entity pairs posted in nine or more of the last twelve
months with no line (internal rent, management fees, the Texas managers'
pass-through), and on the income side 52 customer and entity pairs. Nobody
had left them out on purpose - nothing on either screen said they were there.

This module is the arithmetic only, shared by both screens (accounting_mre
and accounting_leasing each read the ledger once, through the grouped
party-months op, and pass the rows here): a (entity, party) pair is RECURRING
when it posted in at least `min_months` of the window's months for at least
`min_amount` in all, and TRACKED when an active line names that party on the
same entity, on an entity above it or on one under it (a line on a parent
covers its parcels; a line on a parcel answers for the parent's roll-up).

Nothing here writes anything, and nothing is added by code: the screens show
the list and a person adds the line through the screen's own editor.
"""
import re
import time
from collections import Counter, defaultdict
from typing import Callable, Optional

POSTED = 0.5          # dollars: below this a month did not post
MIN_MONTHS = 9        # of the last twelve complete months
MIN_AMOUNT = 600.0    # in all, over the window
MAX_ROWS = 200        # the list a screen is given, largest first
CACHE_SEC = 600       # the grouped ledger read is kept this long per reach

_HISTORICAL_NAME = re.compile(r"\(\s*H\s*\)", re.I)
_HISTORICAL_CODE = re.compile(r"^H\d", re.I)


def _r2(v) -> float:
    return round(float(v or 0) + 0.0, 2)


def is_historical(e: dict) -> bool:
    """A historical entity: "(H)" in its name or an H before its number - the
    rule the Reports Entities picker and both scans use."""
    return bool(_HISTORICAL_NAME.search(e.get("name") or "") or _HISTORICAL_CODE.match(e.get("code") or ""))


def ancestors(code: str, parents: dict[str, str]) -> set[str]:
    """Every entity above this one: the parent chain, and Intacct's "15001-1"
    child codes (the part before the last dash)."""
    out: set[str] = set()
    todo = [code]
    while todo:
        c = todo.pop()
        for up in (parents.get(c) or "", c.rsplit("-", 1)[0] if "-" in c else ""):
            if up and up != c and up not in out:
                out.add(up)
                todo.append(up)
    return out


def typical(monthly: dict[str, float]) -> float:
    """The most common amount of the last three posted months, a tie going to
    the latest (accounting_mre.typical_amount - a price that just moved is
    the price now)."""
    posted = sorted((m, _r2(v)) for m, v in monthly.items() if v > POSTED)
    if not posted:
        return 0.0
    last = posted[-3:]
    counts = Counter(v for _m, v in last)
    best = max(counts.values())
    for _m, v in reversed(last):
        if counts[v] == best:
            return v
    return last[-1][1]


def untracked(rows: list[dict], entities: list[dict], covered: set[tuple[str, str]], *, amount: Callable[[dict], float], months: list[str],
              account_ok: Optional[Callable[[dict], bool]] = None, min_months: int = MIN_MONTHS, min_amount: float = MIN_AMOUNT) -> dict:
    """`rows` are acct_scan.party_months rows (entity, account_no, title,
    section, party, party_name, month, debit, credit); `entities` the ones
    the caller may read ({code, name, parent_code}); `covered` the (entity,
    party) pairs with an active line; `amount` a row's signed amount (debit
    less credit for a vendor, credit less debit for a customer)."""
    names = {e["code"]: e.get("name") or e["code"] for e in entities if e.get("code") and not is_historical(e)}
    parents = {e["code"]: str(e.get("parent_code") or "") for e in entities if e.get("code")}
    window = set(months)
    by_party: dict[str, set[str]] = defaultdict(set)
    for ent, party in covered:
        if ent and party:
            by_party[party].add(ent)
    pairs: dict[tuple[str, str], dict] = {}
    for r in rows:
        ent, party, month, gl = str(r.get("entity") or ""), str(r.get("party") or ""), str(r.get("month") or "")[:7], str(r.get("account_no") or "")
        if ent not in names or not party or not gl or month not in window or (account_ok and not account_ok(r)):
            continue
        p = pairs.setdefault((ent, party), {"monthly": defaultdict(float), "accounts": {}, "name": ""})
        p["monthly"][month] = _r2(p["monthly"][month] + amount(r))
        p["accounts"].setdefault(gl, r.get("title") or "")
        p["name"] = p["name"] or str(r.get("party_name") or "")
    tally = {True: [0, 0.0], False: [0, 0.0]}
    out = []
    for (ent, party), p in pairs.items():
        posted = sorted(m for m, v in p["monthly"].items() if v > POSTED)
        total = _r2(sum(p["monthly"].values()))
        if len(posted) < min_months or total < min_amount:
            continue
        lines_on = by_party.get(party, ())
        up = ancestors(ent, parents)
        tracked = any(c == ent or c in up or ent in ancestors(c, parents) for c in lines_on)
        tally[tracked][0] += 1
        tally[tracked][1] = _r2(tally[tracked][1] + total)
        if not tracked:
            out.append({"entityCode": ent, "entityName": names[ent], "partyId": party, "partyName": p["name"] or party,
                        "months": len(posted), "of": len(months), "amount": total, "typical": typical(p["monthly"]),
                        "firstMonth": posted[0], "lastMonth": posted[-1],
                        "accounts": [{"accountNo": gl, "title": t} for gl, t in sorted(p["accounts"].items())]})
    out.sort(key=lambda r: (-r["amount"], r["entityName"], r["partyName"]))
    return {"from": months[0] if months else "", "to": months[-1] if months else "", "minMonths": min_months,
            "tracked": {"count": tally[True][0], "amount": tally[True][1]},
            "untracked": {"count": tally[False][0], "amount": tally[False][1]},
            "rows": out[:MAX_ROWS]}


# The grouped ledger read, kept a few minutes for each reach: the line under a
# screen's toolbar asks on every open, and the lines (what is tracked) are
# read fresh each time, so a line just added leaves the list at once.
_READS: dict[tuple, tuple[float, list[dict]]] = {}


def cached(key: tuple) -> Optional[list[dict]]:
    hit = _READS.get(key)
    return hit[1] if hit and time.monotonic() - hit[0] < CACHE_SEC else None


def keep(key: tuple, rows: list[dict]) -> list[dict]:
    if len(_READS) > 64:      # a handful of reaches in practice; never grow without bound
        _READS.clear()
    _READS[key] = (time.monotonic(), rows)
    return rows
