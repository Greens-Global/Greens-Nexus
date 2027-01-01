"""The harness around the newer parts of the Nexus MCP server (Neil, 12/24/2026:
"activate more of nexus on the mcp ... control shifts and other aspects through
Claude or ChatGPT", and "harness it so people don't abuse it even
accidentally"; docs/Nexus-MCP.md, "The Harness").

Three AREAS ride the one server: `schedule` (the Shift Planner),
`approvals` (what waits on a person, and deciding time off) and
`operations` (facility counts). Each one:

  - is the person's own Nexus access and nothing more - every tool calls the
    module's own route function as the caller (nexus_mcp_schedule.py,
    nexus_mcp_approvals.py, nexus_mcp_operations.py);
  - can be turned off by itself, for everyone, without a deploy:
    `NEXUS_MCP_AREAS_OFF` = area names, comma separated (Azure app setting;
    the API restarts on save). An area that is off is not listed and answers
    nothing;
  - has its OWN daily limits, counted per person from the AuditLog rows each
    change leaves (`nexus_mcp_did_<tool>`, details.area), so a long schedule
    session never eats the limit for tasks and tickets, and the other way
    round.

The numbers below are the whole harness in one place. They are limits on an
ASSISTANT, not on the person: anything past them is done in Nexus itself.
"""
from __future__ import annotations

import json
import os
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from fastapi import HTTPException
from sqlalchemy.orm import Session

import models

SCHEDULE, APPROVALS, OPERATIONS = "schedule", "approvals", "operations"
# Accounting reports (Neil, 12/26/2026): read only, so it has no limits of its own - only the off switch.
ACCOUNTING = "accounting"
# Marking people out and correcting their Time Sheets (Neil, 12/31/2026).
TIME = "time"
AREAS = (SCHEDULE, APPROVALS, OPERATIONS, ACCOUNTING, TIME)
OFF_SAYS = {SCHEDULE: "The schedule is not reachable from an AI assistant right now. Use the Shift Planner in Nexus.",
            APPROVALS: "Approvals are not reachable from an AI assistant right now. Use Dashboard > Approvals in Nexus.",
            OPERATIONS: "Operations is not reachable from an AI assistant right now. Use Operations in Nexus.",
            ACCOUNTING: "Accounting is not reachable from an AI assistant right now. Use Accounting > Reports in Nexus.",
            TIME: "Time Sheets are not reachable from an AI assistant right now. Use People > Time in Nexus."}

# ── the limits ───────────────────────────────────────────────────────────────
READ_DAYS = 35            # a schedule read: five weeks at most
AHEAD_DAYS = 92           # a change lands today or later, at most this far out (the planner's own share limit)
SHIFTS_PER_CALL = 25      # shifts added or removed in one call
COPY_WEEKS = 4            # a week copied forward this many times at most
SHARE_DAYS = 14           # one share covers two weeks at most
SHARE_CHANGES = 100       # ... and this many changes; a bigger one is shared in Nexus
DRAFTS_DAILY = 300        # draft schedule changes a person may make in a day
SHARES_DAILY = 150        # shares a day (Neil, 12/29/2026: "Yes set the limit to 150" - a share of one person's shift is one)
DISCARDS_DAILY = 10       # discards a day: it followed the shares' number until that went to 150, and stays where it was
NOTICES_DAILY = 20        # day notes and confirm nudges a day
DECISIONS_DAILY = 20      # time-off decisions a day
TIME_DAILY = 60           # Mark Outs and Time Sheet corrections a day
TIME_DAYS = 31            # a Time Sheet read, and how far back a correction or a Mark Out reaches
SHARE_PEOPLE = 25         # people one share may be narrowed to
COVER_PEOPLE = 80         # people one "who can cover" answer weighs; a bigger roster is asked for a team at a time
HERE = ZoneInfo("America/Los_Angeles")   # the company's clock (Neil, Sep 28)


def off() -> set:
    return {a.strip().lower() for a in (os.getenv("NEXUS_MCP_AREAS_OFF") or "").split(",") if a.strip()}


def is_on(area: str) -> bool:
    return area not in off()


def require_on(area: str) -> None:
    if not is_on(area):
        raise HTTPException(403, OFF_SAYS[area])


def _limit(env: str, default: int) -> int:
    try:
        return max(1, int(os.getenv(env) or default))
    except ValueError:
        return default


def drafts_daily() -> int:
    return _limit("NEXUS_MCP_DRAFTS_DAILY", DRAFTS_DAILY)


def shares_daily() -> int:
    return _limit("NEXUS_MCP_SHARES_DAILY", SHARES_DAILY)


def discards_daily() -> int:
    return _limit("NEXUS_MCP_DISCARDS_DAILY", DISCARDS_DAILY)


def decisions_daily() -> int:
    return _limit("NEXUS_MCP_DECISIONS_DAILY", DECISIONS_DAILY)


# ── the count behind each limit ──────────────────────────────────────────────
def _day_start() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT00:00:00")


def area_of(details: str) -> str:
    """The area a `nexus_mcp_did_` row belongs to ('' = tasks, tickets and the rest)."""
    try:
        return str((json.loads(details or "{}") or {}).get("area") or "")
    except (ValueError, AttributeError):
        return ""


def used(db: Session, email: str, tools) -> int:
    """How many records this person changed today through these tools."""
    import nexus_mcp_write as W
    rows = (db.query(models.AuditLog.details)
            .filter(models.AuditLog.user_email == email, models.AuditLog.timestamp >= _day_start(),
                    models.AuditLog.action.in_([W.DID + t for t in tools])).all())
    total = 0
    for (details,) in rows:
        try:
            total += int(json.loads(details or "{}").get("n") or 1)
        except (ValueError, AttributeError):
            total += 1
    return total


def check(db: Session, email: str, tools, n: int, cap: int, what: str) -> None:
    left = cap - used(db, email, tools)
    if n > left:
        raise HTTPException(429, f"That is more than today's limit for {what} through an AI assistant "
                                 f"({cap} a day, {max(left, 0)} left). Do the rest in Nexus.")


# ── dates ────────────────────────────────────────────────────────────────────
def today() -> date:
    return datetime.now(HERE).date()


def day(text: str, what: str = "date") -> date:
    try:
        return date.fromisoformat((text or "").strip()[:10])
    except ValueError:
        raise HTTPException(422, f"The {what} must be YYYY-MM-DD.")


def span(start: str, end: str, most: int, what: str = "range") -> tuple[date, date]:
    """(first, last) of a range no longer than `most` days."""
    a, b = day(start, "start date"), day(end, "end date")
    if b < a:
        raise HTTPException(422, "The end date is before the start date.")
    if (b - a).days + 1 > most:
        raise HTTPException(422, f"That {what} is {(b - a).days + 1} days. Ask for {most} days at most at a time.")
    return a, b


def changeable_range(a: date, b: date, what: str = "share") -> None:
    """A range that shares or throws away never starts on a day that has passed (12/29/2026: the
    refusal says where to start instead, so the next call can be right)."""
    first = today()
    if a < first:
        raise HTTPException(422, f"That {what} starts on {us(a)}, which has passed. Start it today, {us(first)} "
                                 f"({first.isoformat()}), or later: a day that has passed is changed in Nexus, never "
                                 "through an AI assistant.")
    changeable(b, what)


def changeable(d: date, what: str = "shift") -> None:
    """A change through an assistant never rewrites the past and never
    reaches further ahead than the planner shares."""
    first = today()
    if d < first:
        raise HTTPException(422, f"That {what} is on {us(d)}, which has passed. A day that has passed is changed "
                                 "in Nexus, never through an AI assistant.")
    if d > first + timedelta(days=AHEAD_DAYS):
        raise HTTPException(422, f"That {what} is on {us(d)}, more than {AHEAD_DAYS} days ahead. Plan that far out in Nexus.")


def us(d) -> str:
    """MM/DD/YYYY with its weekday, as every Nexus notice writes a day."""
    if isinstance(d, str):
        try:
            d = date.fromisoformat(d[:10])
        except ValueError:
            return d
    return d.strftime("%a %m/%d/%Y")
