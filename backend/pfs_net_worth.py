"""Net worth across the statement files (Neil, 11/28/2026) - the pure rules.

A personal financial statement already works out one guarantor's net worth:
everything they own and owe, from the books where a line reads the ledger and
by hand where it does not (real estate at fair market value, outside fund
interests, things of value). What was missing is the view ACROSS the files
and over time: where each file stands, what it is made of, how it moved, and
which hand-kept values have gone stale.

This reads only statements that were KEPT (pfs_statements - each one
"produced" by a person, exactly as it went out), never the ledger: the
roll-up is instant, costs the books nothing, and shows figures somebody
already stood behind. A file with no kept statement says so.

  LATEST     a file's newest kept statement by its as-of date (the newest
             produced one when a date was kept twice).
  CHANGE     against the newest kept statement with an EARLIER as-of date.
  MADE OF    the statement's own summary lines, as printed - never re-added.
  BY HAND    lines whose figure is kept by hand, and how many were last
             valued more than a year before the statement's date (or carry
             no date at all): a net worth is only as good as those.
  FAMILY     net worth across the files a person marks. Files overlap (a
             joint file and its two members' own files), so nothing is added
             up unless someone says which files do not. If a marked file is
             locked or has no statement, there is NO total - never a partial
             one called the total.

The routes (routers/pfs_net_worth.py) decide WHICH files a caller may read:
only files they are given and have opened with a code in this session.
"""
from __future__ import annotations

from datetime import date

STALE_DAYS = 365
SETTING_KEY = "pfs.family_total"


def _r2(v) -> float:
    try:
        return round(float(v or 0), 2)
    except (TypeError, ValueError):
        return 0.0


def _day(s) -> date | None:
    try:
        return date.fromisoformat(str(s or "")[:10])
    except ValueError:
        return None


def by_hand(payload: dict) -> dict:
    """{lines, stale, oldest} over the statement's hand-kept figures: asset
    and liability rows with source 'manual', and real estate rows whose
    market value is kept by hand."""
    as_of = _day(payload.get("asOf"))
    rows = []
    for key in ("assets", "liabilities"):
        for g in payload.get(key) or []:
            rows += [r for r in g.get("rows") or [] if r.get("source") == "manual"]
    for g in payload.get("realEstate") or []:
        rows += [r for r in g.get("rows") or [] if r.get("source") == "manual"]
    stale, oldest = 0, None
    for r in rows:
        d = _day(r.get("asOf"))
        if d is None or (as_of is not None and (as_of - d).days > STALE_DAYS):
            stale += 1
        if d is not None and (oldest is None or d < oldest):
            oldest = d
    return {"lines": len(rows), "stale": stale, "oldest": oldest.isoformat() if oldest else ""}


def of_statement(payload: dict, generated_at: str = "") -> dict:
    """What the roll-up shows of one kept statement."""
    totals = payload.get("totals") or {}
    summary = payload.get("summary") or {}
    lines = lambda rows: [{"label": str(x.get("label") or ""), "amount": _r2(x.get("amount"))}   # noqa: E731
                          for x in rows or [] if isinstance(x, dict) and _r2(x.get("amount"))]
    return {"asOf": str(payload.get("asOf") or "")[:10], "keptAt": generated_at or "",
            "assets": _r2(totals.get("assets")), "liabilities": _r2(totals.get("liabilities")), "netWorth": _r2(totals.get("netWorth")),
            "madeOf": lines(summary.get("assets")), "owed": lines(summary.get("liabilities")), "byHand": by_hand(payload)}


def latest_two(statements: list) -> tuple:
    """(latest, previous) of a file's kept statements, each {as_of, generated_at,
    payload}: the newest as-of date (newest produced within it), and the
    newest one dated earlier. Either may be None."""
    rows = sorted((s for s in statements or [] if _day(s.get("as_of"))),
                  key=lambda s: (str(s.get("as_of"))[:10], str(s.get("generated_at") or "")), reverse=True)
    if not rows:
        return None, None
    latest = rows[0]
    previous = next((s for s in rows[1:] if str(s.get("as_of"))[:10] < str(latest.get("as_of"))[:10]), None)
    return latest, previous


def file_row(profile: dict, statements: list | None, *, locked: bool, in_family: bool) -> dict:
    """One file on the roll-up. A locked file carries its name and nothing
    else - no figure, no date, not even whether a statement exists."""
    row = {"id": profile["id"], "name": profile.get("name") or "", "kind": profile.get("kind") or "individual",
           "locked": bool(locked), "inFamilyTotal": bool(in_family), "latest": None, "change": None, "kept": None}
    if locked:
        return row
    latest, previous = latest_two(statements or [])
    row["kept"] = len(statements or [])
    if latest is None:
        return row
    row["latest"] = of_statement(latest.get("payload") or {}, latest.get("generated_at") or "")
    if previous is not None:
        was = of_statement(previous.get("payload") or {}, previous.get("generated_at") or "")
        row["change"] = {"since": was["asOf"], "netWorth": _r2(row["latest"]["netWorth"] - was["netWorth"]),
                         "assets": _r2(row["latest"]["assets"] - was["assets"]),
                         "liabilities": _r2(row["latest"]["liabilities"] - was["liabilities"])}
    return row


def family_total(rows: list) -> dict:
    """The net worth across the marked files, or why there is none:
    {files, ready, why, assets, liabilities, netWorth, oldestAsOf, newestAsOf}."""
    marked = [r for r in rows or [] if r.get("inFamilyTotal")]
    out = {"files": len(marked), "ready": False, "why": "", "assets": None, "liabilities": None, "netWorth": None,
           "oldestAsOf": "", "newestAsOf": ""}
    if not marked:
        out["why"] = "No file is marked for the family total."
        return out
    locked = [r["name"] for r in marked if r.get("locked")]
    if locked:
        out["why"] = f"Open {', '.join(locked)} to see the family total."
        return out
    empty = [r["name"] for r in marked if not r.get("latest")]
    if empty:
        out["why"] = f"{', '.join(empty)} {'has' if len(empty) == 1 else 'have'} no statement kept yet."
        return out
    days = sorted(r["latest"]["asOf"] for r in marked)
    out.update({"ready": True, "assets": _r2(sum(r["latest"]["assets"] for r in marked)),
                "liabilities": _r2(sum(r["latest"]["liabilities"] for r in marked)),
                "netWorth": _r2(sum(r["latest"]["netWorth"] for r in marked)), "oldestAsOf": days[0], "newestAsOf": days[-1]})
    return out
