"""Approvals (Neil, Oct 27 2026): one screen listing everything waiting on the
signed-in person's decision, across modules.

    GET /approvals/inbox   (routers/approvals.py)

NO NEW APPROVAL PATHS. Every row is found by the module's OWN "waiting on me"
rule - the same function or list route its screen uses, called with the same
permission dependency - and every action on a row calls the module's EXISTING
endpoint from the browser (frontend/src/lib/approvalActions.js), so the same
permission checks run. A row that needs more than one click (a time sheet to
read, a document to sign, a purchase that needs a buyer picked) only opens the
item in its module. The modules keep their own screens.

The sidebar's "waiting on you" counts (routers/action_counts.py, PR #795) read
the same registry, so a count there never disagrees with this list.

A source (one per kind of approval)
-----------------------------------
A function `fn(db, user, ctx) -> list[dict]`, registered with
`@source(key, label, group)`:

  key    stable id ("time_off"); the per-source count in collect()["counts"]
  label  what the inbox calls it when it fails: "Couldn't load <label>"
  group  the filter chip it lands under (GROUPS below)
  ctx    a dict shared by every source of ONE collect() call - a cache for
         lookups more than one source needs (the approver user, names)

It returns rows built with `row(...)`. The rules for a source:

  * Reuse the module's rule; never re-derive it. Call the list route function
    or the module's own helper, through the same dependency its route uses.
  * Raise HTTPException (or let the module's dependency raise it) when the
    caller has no access to that module's approvals: it means "nothing waits
    on you here" and is NOT shown as an error.
  * Any other exception is isolated by collect(): that source is reported as
    {"source", "label"} in `errors`, and every other source still shows.
  * Scoped queries only - no query per row of the whole table. The nav count
    polls this every minute.
  * One row per decision. `count` > 1 when one row stands for several items
    (one time sheet review row per period, "4 people"); counts sum `count`.
  * `actions` use the vocabulary the frontend knows (A_* below); `link` is a
    nexus:navigate target ({view, sub} plus the bell action keys such as
    taskId / punchRequestId / timecard, lib/openTarget.js).

HR's sources (Oct 27 2026): time off awaiting HR's second approval
(time_off_hr), salary advances to decide or pay out, probation
recommendations (past the end with none: passed by itself), HR letter requests, headcount
requests and India Contractor Extra Time claims - each the module's own
rule, decided through its own endpoint.

The rest (Oct 28 2026, "make sure all approvals go into that approval box"):
task approvals, ticket approvals, item checkouts / extensions / assignments /
returns, Tasks team and member requests, role changes, vendor and customer
changes, Credential Vault share requests, Knowledge Base reviews, construction
daily logs and HR packets to verify.

Two scopes (Pranshu, Oct 30 2026 - "approvals are for Managers++"): a row is
`scope="decide"` when someone else asked and the caller rules on it (the
default), or `scope="act"` when it is the caller's OWN to-do - a document or
Time Sheet to sign, an item to accept, a teammate's swap, their own review or
plan to acknowledge, a feedback ask. Dashboard > Approvals lists the first
as Approvals and the second under Yours To Do, so Neil's one-screen rule
(Oct 27) still holds and an employee with nothing to decide sees only their
own items. Every row also carries the requester's department and company
(enrich) so HR and administrators can group what they see; collect() sums
them in `departments` / `companies`, and `who` says what kind of approver
the caller is.

To add one: write the function here with @source, give its row
`kind` an entry in frontend/src/lib/approvalActions.js (which endpoint each
action key calls), and, if it should count on a module's tab too, read
collect()["counts"][key] in routers/action_counts.py. Add a test in
test_approvals_inbox.py.

Deliberately left out (the same choice the nav counts made): Time Sheet
review's never-submitted closed periods (timesheet_review.not_reviewed builds
a time card per person - too slow to poll). People > Time still lists them.
"""
from __future__ import annotations

import logging
from datetime import date, datetime, timedelta, timezone
from typing import Callable

from fastapi import HTTPException
from sqlalchemy import func, or_
from sqlalchemy.orm import Session

import models

log = logging.getLogger(__name__)


# ── Chips ────────────────────────────────────────────────────────────────────

# (key, label) in the order the chips show.
GROUPS = [
    ("timeoff", "Time Off"),
    ("timesheets", "Time Sheets"),
    ("shifts", "Shifts"),
    ("money", "Money"),
    ("hiring", "Hiring"),
    ("signatures", "Signatures"),
]

# ── Actions (the frontend maps each row kind + action key to an endpoint) ────
# note: "none" | "optional" | "required" - whether the browser asks for one
# first (the module's own rule: a reimbursement sent back needs a reason).

A_APPROVE = {"key": "approve", "label": "Approve", "tone": "primary", "note": "none"}
A_REJECT = {"key": "reject", "label": "Reject", "tone": "plain", "note": "optional"}
A_DECLINE = {"key": "decline", "label": "Decline", "tone": "plain", "note": "optional"}
A_ACCEPT = {"key": "accept", "label": "Accept", "tone": "primary", "note": "none"}
A_SEND_BACK = {"key": "send_back", "label": "Send Back", "tone": "plain", "note": "required"}
A_YES = {"key": "yes", "label": "Yes", "tone": "primary", "note": "required"}
A_NO = {"key": "no", "label": "No", "tone": "plain", "note": "required"}


def a_open(label: str = "Open") -> dict:
    return {"key": "open", "label": label, "tone": "plain", "note": "none"}


# ── Registry ─────────────────────────────────────────────────────────────────

class Source:
    __slots__ = ("key", "label", "group", "fn", "acts")

    def __init__(self, key: str, label: str, group: str, fn: Callable, acts: bool = False):
        self.key, self.label, self.group, self.fn, self.acts = key, label, group, fn, acts


SOURCES: list[Source] = []


def source(key: str, label: str, group: str, acts: bool = False):
    """Register a source. Order of registration = order of the per-source
    counts; rows are sorted by age whatever the order.

    `acts=True` says the source can make a row that is the caller's OWN to-do
    (scope="act"); yours_to_do() runs only those, so My Work never pays for
    the sources that only hold decisions. test_my_work_sources.py fails a
    source that builds an act row without the flag."""
    if group not in {g for g, _ in GROUPS}:
        raise ValueError(f"unknown approvals group {group!r}")

    def deco(fn):
        SOURCES[:] = [s for s in SOURCES if s.key != key] + [Source(key, label, group, fn, acts)]
        return fn
    return deco


def _iso(v) -> str:
    """Any stored timestamp as an aware UTC ISO string ('' when unreadable).
    Rows mix datetime.utcnow() (naive) and aware strings; the browser and the
    sort need one shape."""
    s = str(v or "").strip()
    if not s:
        return ""
    try:
        dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
    except ValueError:
        return ""
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc).isoformat()


def row(kind: str, rid: str, *, person_email: str = "", person_name: str = "", title: str, detail: str = "",
        created_at="", actions=(), link: dict | None = None, count: int = 1, for_name: str = "",
        facts=(), priority: str = "", due: str = "", scope: str = "decide") -> dict:
    """One inbox line, the same shape for every source.

    `facts` (Neil, 10/28/2026: Review "gives them additional detail") are
    ("Label", "value") pairs the row's Review panel lists in full - the
    reason, the amount, the dates - where `detail` is one shortened line.
    Empty values are dropped, so a source can pass what it has.

    `priority` (Neil, 10/28/2026: "allow a sort by priority") is the
    module's own urgent / high / medium / low where it has one (a task, a
    ticket); `due` is the day the decision matters by (leave starts, a
    document expires, a letter is needed). collect() turns what is missing
    into one priority for every row - see _priority."""
    return {"key": f"{kind}:{rid}", "kind": kind, "id": rid, "scope": "act" if scope == "act" else "decide",
            "priority": (priority or "").strip().lower(), "due": (due or "")[:10],
            "person": {"email": (person_email or "").lower(), "name": person_name or person_email or ""},
            "title": title, "detail": detail or "", "createdAt": _iso(created_at),
            "actions": [dict(a) for a in actions], "link": link or {}, "count": max(1, int(count or 1)),
            "forName": for_name or "",
            "facts": [{"label": str(k), "value": str(v).strip()} for k, v in facts
                      if v not in (None, "") and str(v).strip()]}


PRIORITIES = ("urgent", "high", "medium", "low")   # the Tasks scale, most pressing first


def _priority(r: dict, today: date | None = None) -> str:
    """One priority per row: the higher of the module's own (a task's, a
    ticket's) and what the dates say - the day it matters by passed or is
    tomorrow = Urgent, within 3 days = High; waiting a week or more = High.
    Everything else is Medium; a module's Low stays Low unless a date
    raises it."""
    today = today or datetime.now(timezone.utc).date()
    own = r.get("priority") if r.get("priority") in PRIORITIES else ""
    rank = {p: i for i, p in enumerate(PRIORITIES)}
    best = rank.get(own, rank["medium"])
    try:
        left = (date.fromisoformat(r.get("due") or "") - today).days
    except ValueError:
        left = None
    if left is not None:
        best = min(best, rank["urgent"] if left <= 1 else rank["high"] if left <= 3 else best)
    try:
        waited = (today - datetime.fromisoformat(r["createdAt"]).date()).days if r.get("createdAt") else 0
    except ValueError:
        waited = 0
    if waited >= 7:
        best = min(best, rank["high"])
    return PRIORITIES[best]


def collect(db: Session, user: dict, only=None, counts_only: bool = False) -> dict:
    """Every source's rows, oldest waiting first.

    {"rows": [...], "counts": {source key: n}, "groups": {chip: n},
     "errors": [{"source", "label"}], "total": n}

    A source the caller has no access to (HTTPException) counts 0 quietly; a
    source that fails is listed in `errors` and the rest still show.

    `counts_only` is the nav badge (routers/action_counts.py, asked every
    minute by every open tab): the same sources and the same rules, so the
    number is the one the inbox shows, but what only a row on screen needs -
    the recommendation, names, the summary - is not worked out."""
    ctx: dict = {"counts_only": counts_only}
    rows, counts, errors = [], {}, []
    for s in SOURCES:
        if only is not None and s.key not in only:
            continue
        try:
            got = list(s.fn(db, user, ctx) or [])
        except HTTPException:
            got = []
        except Exception:   # noqa: BLE001 - one module failing never blanks the inbox
            log.exception("approvals source %s failed", s.key)
            try:
                db.rollback()
            except Exception:   # noqa: BLE001
                pass
            errors.append({"source": s.key, "label": s.label})
            continue
        counts[s.key] = sum(r["count"] for r in got)
        if counts_only:
            continue
        for r in got:
            r["source"], r["group"] = s.key, s.group
            r["priority"] = _priority(r)
            enrich(db, ctx, user, r)
        rows += got
    if counts_only:
        return {"counts": counts, "errors": errors, "total": sum(counts.values())}
    # Oldest waiting first: an approval queue is first come, first served, and
    # the one waiting longest is the one most likely to be late (a leave that
    # starts soon, a pay period about to close). Undated rows go last.
    rows.sort(key=lambda r: (r["createdAt"] or "9999", r["key"]))
    groups: dict = {}
    scopes = {"decide": 0, "act": 0}
    departments: dict = {}
    companies: dict = {}
    for r in rows:
        groups[r["group"]] = groups.get(r["group"], 0) + r["count"]
        scopes[r["scope"]] += r["count"]
        if r["scope"] == "decide":
            departments[r["department"]] = departments.get(r["department"], 0) + r["count"]
            companies[r["company"]] = companies.get(r["company"], 0) + r["count"]
    return {"rows": rows, "counts": counts, "groups": groups, "scopes": scopes, "departments": departments,
            "companies": companies, "companyNames": _company_names(db, ctx), "errors": errors,
            "total": sum(counts.values()), "who": who(db, user, ctx, rows), "aging": aging(rows)}


def yours_to_do(db: Session, user: dict) -> dict:
    """The caller's own to-dos - the rows Dashboard > Approvals lists under
    Yours To Do (scope="act") - for My Work (my_work_sources, 11/13/2026).

    {"rows": [...], "errors": [{"source", "label"}]}

    The same source functions collect() runs, so the two never disagree; only
    the sources flagged `acts`, and none of collect()'s approver work (who,
    aging, departments), because My Work polls this for everyone. Each row
    carries its source's key and label."""
    ctx: dict = {}
    rows, errors = [], []
    for s in SOURCES:
        if not s.acts:
            continue
        try:
            got = list(s.fn(db, user, ctx) or [])
        except HTTPException:
            got = []
        except Exception:   # noqa: BLE001 - one module failing never blanks the list
            log.exception("approvals source %s failed", s.key)
            try:
                db.rollback()
            except Exception:   # noqa: BLE001
                pass
            errors.append({"source": s.key, "label": s.label})
            continue
        for r in got:
            if r.get("scope") != "act":
                continue
            r["source"], r["group"], r["sourceLabel"] = s.key, s.group, s.label
            r["priority"] = _priority(r)
            rows.append(r)
    rows.sort(key=lambda r: (r["createdAt"] or "9999", r["key"]))
    return {"rows": rows, "errors": errors}


# ── Who the caller is, and how long things wait ──────────────────────────────

def _people(db: Session, ctx: dict) -> dict:
    """{email: {name, department, company, title}} for everyone in People - one
    query per collect(), shared by every source (replaces the names-only map)."""
    if "people" not in ctx:
        out = {}
        for e in db.query(models.NexusEmployee).all():
            em = (e.work_email or "").lower()
            if em:
                out[em] = {"name": f"{e.first_name or ''} {e.last_name or ''}".strip() or em,
                           "department": (e.department or "").strip(), "company": (e.company or "").strip(),
                           "title": (e.job_title or "").strip(), "manager": (e.manager_email or "").lower(),
                           "active": (e.status or "active") not in ("inactive", "offboarded")}
        ctx["people"] = out
    return ctx["people"]


def _company_names(db: Session, ctx: dict) -> dict:
    if "company_names" not in ctx:
        ctx["company_names"] = {e.id: e.name or e.id for e in db.query(models.HrEntity).all()}
    return ctx["company_names"]


def enrich(db: Session, ctx: dict, user: dict, r: dict) -> None:
    """The requester's department and company on the row (the caller's own
    for a row with no one person, so grouping never loses a row)."""
    people = _people(db, ctx)
    p = people.get(r["person"]["email"]) or people.get(_me(user)) or {}
    r["department"] = p.get("department") or "No Department"
    r["company"] = p.get("company") or ""
    r["companyName"] = _company_names(db, ctx).get(r["company"], r["company"]) if r["company"] else "No Company"
    r["personTitle"] = p.get("title") or ""


def who(db: Session, user: dict, ctx: dict, rows: list) -> dict:
    """What kind of approver the caller is: a manager (people report to them),
    HR (performance.hr_reach - the HR contact, administrators and Full HR
    grants), a Global Admin, or named on a request (any `decide` row). The
    Approvals tab shows for anyone with canApprove; everyone else sees only
    Yours To Do when they have one."""
    import auth
    import performance as perf
    me = _me(user)
    people = _people(db, ctx)
    is_manager = any(p["manager"] == me and p["active"] for p in people.values() if me)
    reach = perf.hr_reach(db, user) if me else False
    is_admin = bool(me) and auth.is_global_admin(user, db)
    named = any(r["scope"] == "decide" for r in rows)
    return {"isManager": is_manager, "isHr": reach is not False, "hrEveryCompany": reach is None,
            "isAdmin": is_admin, "isNamedApprover": named,
            "canApprove": is_manager or reach is not False or is_admin or named,
            "department": (people.get(me) or {}).get("department") or "",
            "company": (people.get(me) or {}).get("company") or ""}


def aging(rows: list, today: date | None = None) -> dict:
    """How long the `decide` rows have waited: the oldest, the average, and how
    many are over 3 and over 7 days - the inbox's health strip."""
    today = today or datetime.now(timezone.utc).date()
    waits = []
    for r in rows:
        if r["scope"] != "decide" or not r.get("createdAt"):
            continue
        try:
            waits.append(max(0, (today - datetime.fromisoformat(r["createdAt"]).date()).days))
        except ValueError:
            continue
    return {"oldestDays": max(waits) if waits else 0, "avgDays": round(sum(waits) / len(waits), 1) if waits else 0,
            "over3": sum(1 for w in waits if w >= 3), "over7": sum(1 for w in waits if w >= 7), "counted": len(waits)}


# ── Shared lookups ───────────────────────────────────────────────────────────

def _me(user: dict) -> str:
    return (user.get("email") or "").strip().lower()


def _approver(db: Session, user: dict, ctx: dict) -> dict:
    """The user the approval list routes see (require_approval_read): the
    team-read gate, plus a live approval delegation's people. Raises the
    gate's HTTPException for someone who approves nothing there."""
    if "approver" not in ctx:
        # The WRITE gate, the one every decision route takes
        # (require_approval_write: Manager and up, or an HR Editor grant).
        # Neil, 12/02/2026: a Supervisor whose job role carries an HR Viewer
        # grant saw another manager's team's requests in Approvals, with
        # Approve buttons the server then refused - a row here is one the
        # caller can decide.
        from routers.timeclock import require_approval_read, require_team_write
        try:
            ctx["approver"] = require_approval_read(user=require_team_write(user={**user}, db=db), db=db)
        except HTTPException as e:
            ctx["approver"] = e
    if isinstance(ctx["approver"], HTTPException):
        raise ctx["approver"]
    return ctx["approver"]


def _names(db: Session, ctx: dict) -> dict:
    if "names" not in ctx:
        ctx["names"] = {em: p["name"] for em, p in _people(db, ctx).items()}
    return ctx["names"]


def _name(db: Session, ctx: dict, email: str) -> str:
    em = (email or "").strip().lower()
    return _names(db, ctx).get(em) or em.split("@")[0].replace(".", " ").title()


def _us_day(iso: str) -> str:
    from routers.timeclock import _us_day as us_day
    return us_day(iso)


def _span(a: str, b: str) -> str:
    """'11/03/2026 to 11/05/2026', or one date when they are the same day."""
    return _us_day(a) if (a or "")[:10] == (b or "")[:10] else f"{_us_day(a)} to {_us_day(b)}"


def _plural(n: int, word: str) -> str:
    return f"{n} {word}{'' if n == 1 else 's'}"


def _short(text: str, n: int = 140) -> str:
    t = " ".join((text or "").split())
    return t if len(t) <= n else t[: n - 3].rstrip() + "..."


# ── Time off (Team > Requests, People > Time) ────────────────────────────────

@source("time_off", "Time Off", "timeoff")
def _time_off(db: Session, user: dict, ctx: dict) -> list:
    """The time-off list's pending rows the caller can decide (canDecide) -
    the same call and rule the nav count and Team > Requests use."""
    from routers.timeclock import _TIMEOFF_LIST_LIMIT, list_timeoff
    u = _approver(db, user, ctx)
    if ctx.get("counts_only"):
        u = {**u, "_counts_only": True}
    mine = [t for t in list_timeoff(status="pending", from_="", to="", limit=_TIMEOFF_LIST_LIMIT, user=u, db=db)
            # A request the manager already approved that now waits for HR
            # (Second Approval By HR) is the time_off_hr source's row - each once.
            if t.get("canDecide") is not False and not t.get("awaitingHr")]
    inside = _shared_shifts_inside(db, mine)
    return [_time_off_row("time_off", t, inside.get(t["id"], [])) for t in mine]


def _shared_shifts_inside(db: Session, reqs: list) -> dict:
    """{time-off id: [ScheduledShift]} - the person's PUBLISHED shifts inside
    each pending leave, by the same rule as timeclock._timeoff_shift_conflicts
    (whole days, or for part of a day only the shifts those hours overlap),
    in ONE query for every request (Team > Requests moved here, 11/04/2026:
    the approver sees them and may approve and remove them in one click)."""
    if not reqs:
        return {}
    from routers.timeclock import _interval
    S = models.ScheduledShift
    emails = sorted({(t.get("email") or "").lower() for t in reqs if t.get("email")})
    lo = min(t["startDate"][:10] for t in reqs)
    hi = max((t.get("endDate") or t["startDate"])[:10] for t in reqs)
    by_person: dict = {}
    for s in (db.query(S).filter(func.lower(S.employee_email).in_(emails), S.published == 1, S.pending_delete == 0,
                                 S.work_date >= lo, S.work_date <= hi)
              .order_by(S.work_date, S.start_hhmm).all()):
        by_person.setdefault((s.employee_email or "").lower(), []).append(s)
    out = {}
    for t in reqs:
        a, b = t["startDate"][:10], (t.get("endDate") or t["startDate"])[:10]
        rows = [s for s in by_person.get((t.get("email") or "").lower(), []) if a <= s.work_date <= b]
        st, et = t.get("startTime") or "", t.get("endTime") or ""
        if st and et and rows:
            off = _interval(a, st, et)
            rows = [s for s in rows if off and (iv := _interval(s.work_date, s.start_hhmm, s.end_hhmm))
                    and iv[0] < off[1] and off[0] < iv[1]]
        if rows:
            out[t["id"]] = rows
    return out


def _shift_line(s) -> str:
    """'Mon 11/09/2026 9:00 AM - 5:00 PM' for one placed shift."""
    from routers.shift_requests import _when
    try:
        day = date.fromisoformat(s.work_date[:10]).strftime("%a ")
    except (TypeError, ValueError):
        day = ""
    return day + _when(s.work_date, s.start_hhmm, s.end_hhmm)


A_APPROVE_REMOVE = {"key": "approve_remove", "label": "Approve And Remove Shifts", "tone": "plain", "note": "none"}
# Declining time off always says why (the Team > Requests rule, Oct 30 2026,
# kept when it moved here 11/04/2026): the employee reads the note.
A_REJECT_TIMEOFF = {"key": "reject", "label": "Decline", "tone": "plain", "note": "required"}
A_REJECT_WORK = {"key": "reject_work", "label": "Decline for Work Needs", "tone": "plain", "note": "required"}
A_REJECT_OTHER = {"key": "reject_other", "label": "Decline for Another Reason", "tone": "plain", "note": "required"}
# California protected leave is acknowledged, never approved or declined by
# a manager (bereavement.py) - the same "approve" keys underneath.
# (A name of its own: A_ACKNOWLEDGE further down is the schedule's and the
# announcement's, whose key no time-off route answers to.)
A_ACK_LEAVE = {"key": "approve", "label": "Acknowledge", "tone": "primary", "note": "none"}
A_ACKNOWLEDGE_REMOVE = {"key": "approve_remove", "label": "Acknowledge And Remove Shifts", "tone": "plain", "note": "none"}


def _us_date(iso: str) -> str:
    try:
        return date.fromisoformat((iso or "")[:10]).strftime("%m/%d/%Y")
    except ValueError:
        return ""


def _protected_fact(t: dict) -> str:
    if not t.get("leaveKind"):
        return ""
    if t["leaveKind"] == "family_medical":
        return "May be protected by law, ask HR before declining - the employee says it is for a serious health condition, theirs or a family member's"
    if t.get("protected"):
        return "Yes - California law protects it; it can't be declined"
    why = " ".join(t.get("protectedWhy") or [])
    return "No" + (f" - {why}" if why else "")


def _pay_with_fact(t: dict) -> str:
    if t.get("payLine"):
        return t["payLine"]
    if (t.get("leaveKind") or "family_medical") == "family_medical":
        return ""
    return {"vacation": "Their own Vacation hours", "sick": "Their own Sick hours"}.get(t.get("payWith") or "", "Unpaid")


def _time_off_row(kind_key: str, t: dict, inside: list = ()) -> dict:
    from routers.timeclock import _timeoff_window
    span = _span(t["startDate"], t["endDate"]) + _timeoff_window(t.get("startTime") or "", t.get("endTime") or "")
    try:
        days = (date.fromisoformat(t["endDate"][:10]) - date.fromisoformat(t["startDate"][:10])).days + 1
    except (TypeError, ValueError):
        days = 0
    title = f"Time Off - {span}" + (f" ({_plural(days, 'day')})" if days > 1 else "")
    kind = (t.get("type") or "time off").replace("_", " ").title()
    note = "" if t.get("redacted") else _short(t.get("note") or "")
    detail = f"{kind}{' - ' + t['payLine'] if t.get('payLine') else ''}{' - ' + note if note else ''}"
    if inside:
        detail = f"{detail} - {_plural(len(inside), 'shared shift')} inside"
    if kind_key == "time_off_hr":
        first = t.get("firstApproverName") or t.get("firstApprover") or "the manager"
        detail = f"{detail} - approved by {first}, waiting for HR"
    hr = kind_key == "time_off_hr"
    # A manager's decision (Team > Requests moved here, 11/04/2026): Approve
    # (one click, the bulk action), Approve And Remove Shifts when the leave
    # lands on shared shifts, and Decline with a reason. HR's second approval
    # keeps its own pair.
    actions = (A_APPROVE, A_REJECT) if hr else ((A_APPROVE,) + ((A_APPROVE_REMOVE,) if inside else ()) + (A_REJECT_TIMEOFF,))
    if t.get("leaveKind"):
        # Bereavement / Reproductive Loss (bereavement.py, Neil 12/03/2026):
        # protected leave is ACKNOWLEDGED, and only HR for the person is
        # offered Decline (with a reason) - the server refuses anyone else.
        if t.get("protected") and not hr:
            actions = (A_ACK_LEAVE,) + ((A_ACKNOWLEDGE_REMOVE,) if inside else ())
        else:
            actions = tuple(a for a in actions if a["key"] != "reject")
        if t.get("canRefuse"):
            actions = actions + (A_REJECT_TIMEOFF,)
    if t.get("asksWorkNeeds"):
        # California vacation (ca_vacation_flow.py): the decline says which.
        actions = tuple(x for a in actions for x in ((A_REJECT_WORK, A_REJECT_OTHER) if a["key"] == "reject" else (a,)))
    reason = "" if t.get("redacted") else (t.get("note") or "None given")
    out = row(kind_key, t["id"], person_email=t["email"], person_name=t.get("name") or "",
               title=title, detail=detail,
               # HR's wait starts when the manager said yes.
               created_at=(t.get("firstDecidedAt") if hr else "") or t.get("createdAt"),
               actions=actions, link={"view": "hr", "sub": "hr-time-off" if hr else "hr-time"},
               for_name=t.get("forName") or "", due=t.get("startDate") or "",
               facts=(("Type", kind), ("Dates", span), ("Days", str(days) if days else ""),
                      ("Confidential", "Yes - the reason is seen only by the employee and their approver" if t.get("confidential") else ""),
                      ("Who Died", t.get("relationshipLabel") or ""),
                      ("Date of the Loss", _us_date(t.get("lossDate") or "")),
                      ("Protected", _protected_fact(t)),
                      ("Paid With", _pay_with_fact(t)),
                      ("Reason", reason),
                      ("Shared Shifts Inside", "; ".join(_shift_line(s) for s in inside)),
                      ("First Approval", (t.get("firstApproverName") or t.get("firstApprover") or "") if hr else "")))
    # What the leave lands on - the person's shifts, their team on those days
    # and who else is off - is read by the Review panel when it opens
    # (approvals/ScheduleContext.jsx, one schedule read for that row), never
    # on the minute poll the nav counts share.
    # Bereavement / Reproductive Loss: Decline goes through HR's own route
    # (lib/approvalActions.js), the one door HR holds whatever its tier.
    out["leaveKind"] = t.get("leaveKind") or ""
    out["viewerIsHr"] = bool(t.get("viewerIsHr"))
    out["context"] = {"email": (t.get("email") or "").lower(), "from": t["startDate"][:10],
                      "to": (t.get("endDate") or t["startDate"])[:10]}
    # Time-off recommendation (Neil, 11/02/2026): the serializer's hint for
    # the decider - a soft chip on the row, never a decision; the actions
    # above are exactly what they were.
    rec = t.get("recommendation")
    if rec and rec.get("label"):
        out["hint"] = {"tone": rec.get("tone") or "", "text": rec["label"], "reasons": list(rec.get("reasons") or [])}
    return out


@source("time_off_hr", "Time Off Awaiting HR", "timeoff")
def _time_off_hr(db: Session, user: dict, ctx: dict) -> list:
    """Time off the manager approved that waits for the caller as HR (Second
    Approval By HR, leave depth Oct 27 2026) - routers/timeclock
    .timeoff_awaiting_hr, the People > Time > Time Off "Awaiting HR" list.
    Decided through POST /timeoff/{id}/hr-decision (HR need not hold the
    team approval rights the manager's PATCH asks for)."""
    from routers.timeclock import timeoff_awaiting_hr
    return [_time_off_row("time_off_hr", t) for t in timeoff_awaiting_hr(user=user, db=db)]


@source("vacation_waiver", "Vacation Waivers", "timeoff")
def _vacation_waivers(db: Session, user: dict, ctx: dict) -> list:
    """California vacation declined for work needs at or above the warning:
    HR starts a waiver or says why not (ca_vacation_flow.py), before that
    payroll closes."""
    import ca_vacation_flow
    from routers.timeclock import _pay_period
    out = []
    for w, emp, req in ca_vacation_flow.open_for(db, (user.get("email") or "").strip().lower()):
        span = _span(req.start_date, req.end_date) if req else ""
        out.append(row("vacation_waiver", w.id, person_email=w.employee_email, person_name=ca_vacation_flow._name(emp),
                       title="Vacation Waiver", detail=f"Vacation {span} was declined for work needs", created_at=w.created_at,
                       actions=(A_START_WAIVER, A_NO_WAIVER), link={"view": "hr", "sub": "hr-time-off"},
                       due=_pay_period(w.denied_on)[1],
                       facts=(("Vacation Declined", span), ("Declined On", _us_date(w.denied_on)),
                              ("Reason Given", (req.decide_note or "") if req else ""),
                              ("Start Waiver", "They keep earning past their limit until HR ends it"),
                              ("Payroll Closes", _us_date(_pay_period(w.denied_on)[1])))))
    return out


A_START_WAIVER = {"key": "start", "label": "Start Waiver", "tone": "primary", "note": "required"}
A_NO_WAIVER = {"key": "no_waiver", "label": "No Waiver", "tone": "plain", "note": "required"}


# ── Punch fixes and punch-time edits (People > Time > Punch requests) ────────

_KIND_WORD = {"in": "Clock-In", "out": "Clock-Out", "break_start": "Break Start", "break_end": "Break End"}


def _clock(at_utc: str, zone: str = "", offset_min: int | None = None) -> str:
    """A UTC punch time on the EMPLOYEE's clock, '6:15 PM' (Oct 19: the
    approver reads the time they asked for, not their own zone's)."""
    from routers.timeclock import _parse_iso, _us_time
    if offset_min is not None:
        return _us_time(at_utc, offset_min)
    dt = _parse_iso(at_utc)
    if not dt:
        return ""
    try:
        from zoneinfo import ZoneInfo
        local = dt.replace(tzinfo=timezone.utc).astimezone(ZoneInfo(zone)) if zone else dt
    except Exception:   # noqa: BLE001 - an unknown zone reads as UTC
        local = dt
    return local.strftime("%I:%M %p").lstrip("0")


def _time_sheet_link(db: Session, ctx: dict, email: str, day: str) -> dict:
    """Open on a punch fix: that person's Time Sheet, on the period it is in."""
    if ctx.get("counts_only"):
        return {}
    from routers.timeclock import _timecard_action
    return _timecard_action(db, email, day)


@source("punch_fix", "Punch Fixes", "timesheets")
def _punch_fixes(db: Session, user: dict, ctx: dict) -> list:
    """Punch-fix requests - one row per person + kind + minute, the copies of
    the same fix being one decision (the server closes them together, Oct 7)
    - and pending punch-time edits. The same two list routes People > Time
    uses."""
    from routers.timeclock import list_pending_punch_edits, list_punch_requests
    u = _approver(db, user, ctx)
    out, seen = [], {}
    # Oldest first, so the row kept for a set of copies is the first asked.
    for r in reversed(list_punch_requests(status="pending", user=u, db=db)):
        key = (f"{r['employeeEmail'].lower()}|{r['punchKind']}|{(r['at'] or '')[:16]}"
               if r["action"] == "add" and r["at"] else r["id"])
        if r.get("fixId"):
            key = r["fixId"]        # one break change, one decision (routers/shift_breaks.py)
        if key in seen:
            if isinstance(seen[key], dict):
                seen[key]["ids"].append(r["id"])     # a copy's bell opens this row too
            continue
        day = _us_day(r.get("localDate") or "")
        if r["action"] == "add":
            title = f"Punch Fix - {day} {_KIND_WORD.get(r['punchKind'], r['punchKind'])} {_clock(r['at'], r.get('timeZone') or '')}".rstrip()
            if r.get("category"):
                title += f" as {r['category']}"
        else:
            title = f"Punch Fix - Remove A Punch On {day}"
        if r.get("fixText"):
            title = f"Break Change - {day} {r['fixText']}"
        note = r.get("scheduleNote") or ""
        # The Action Log's list lives here now (Neil, 12/30/2026): the fix read
        # against the shift that day, and the Type the approver may change.
        kept = row("punch_fix", r["id"], person_email=r["employeeEmail"], person_name=r.get("employeeName") or "",
                   title=title, detail=" - ".join(x for x in (_short(r.get("reason") or ""), note) if x),
                   created_at=r.get("createdAt"), actions=(A_APPROVE, A_REJECT),
                   link=_time_sheet_link(db, ctx, r["employeeEmail"], r.get("localDate") or ""),
                   for_name=r.get("forName") or "",
                   facts=(("Day", day),
                              ("Punch", (f"{_KIND_WORD.get(r['punchKind'], r['punchKind'])} at {_clock(r['at'], r.get('timeZone') or '')}"
                                         if r["action"] == "add" else "Remove a punch")
                               if not r.get("fixText") else f"Breaks from {r['fixText']}"),
                              ("Schedule", note), ("Reason", r.get("reason") or "")))
        kept["ids"] = [r["id"]]
        kept["punchAt"] = r.get("at") or r.get("localDate") or ""     # several at once go in the order of the day
        if r["action"] == "add" and r["punchKind"] == "in" and not r.get("fixText"):
            kept["punchType"] = r.get("category") or "Regular"
        seen[key] = kept
        out.append(kept)
    for p in list_pending_punch_edits(user=u, db=db):
        if p.get("fixId"):
            if p["fixId"] in seen:
                continue
            seen[p["fixId"]] = True
        off = int(p.get("tzOffsetMin") or 0)
        title = (f"Punch Edit - {_us_day(p.get('localDate') or '')} {_KIND_WORD.get(p['kind'], p['kind'])} "
                 f"{_clock(p['at'], offset_min=off)} to {_clock(p['pendingAt'], offset_min=off)}")
        if p.get("fixText"):
            title = f"Break Change - {_us_day(p.get('localDate') or '')} {p['fixText']}"
        out.append({"pendingAt": p["pendingAt"] or "", **row("punch_edit", p["id"], person_email=p["email"], person_name=p.get("employeeName") or "",
                       title=title, detail=_short(p.get("editReason") or ""), created_at=p.get("editedAt"),
                       actions=(A_APPROVE, A_REJECT), link=_time_sheet_link(db, ctx, p["email"], p.get("localDate") or ""),
                       for_name=p.get("forName") or "",
                       facts=(("Day", _us_day(p.get("localDate") or "")),
                              ("Punch", _KIND_WORD.get(p["kind"], p["kind"])),
                              ("From", _clock(p["at"], offset_min=off)), ("To", _clock(p["pendingAt"], offset_min=off)),
                              ("Reason", p.get("editReason") or "")))})   # pendingAt: the time this row showed
    return out


# ── Time Sheets: review (People > Time) and signatures (Workday) ─────────────

@source("timesheet_review", "Time Sheet Reviews", "timesheets")
def _timesheet_reviews(db: Session, user: dict, ctx: dict) -> list:
    """Time sheets submitted to the caller (timesheet_review.waiting_on - the
    reviewer, the person's manager now, a Backup Manager, the Global Admin
    fallback and a live delegation), one row per pay period. Reviewing means
    reading the hours, so the row opens People > Time."""
    import approval_delegation
    import timesheet_review as tsr
    me = _me(user)
    reviews = tsr.waiting_on(db, me)
    if not reviews:
        return []
    if ctx.get("counts_only"):
        return [{"count": len(reviews)}]
    deleg = approval_delegation.delegated_people(db, me)
    emps = {(e.work_email or "").lower(): e for e in db.query(models.NexusEmployee)
            .filter(func.lower(models.NexusEmployee.work_email).in_(sorted({r.employee_email.lower() for r in reviews}))).all()}
    periods: dict = {}
    for r in reviews:
        periods.setdefault((r.period_start, r.period_end), []).append(r)
    import timesheet_approve_due
    due_cache: dict = {}
    out = []
    for (start, end), rs in periods.items():
        # When they must be approved by (12/02/2026): the earliest of the
        # period's people - the day the row matters by, and its words.
        dls = [d for d in (timesheet_approve_due.deadline(db, r.employee_email, end, due_cache) for r in rs) if d]
        first = min(dls, key=lambda d: d["dueAt"]) if dls else None
        sent = []
        for r in rs:
            last = next((e for e in reversed(r.rounds or []) if e.get("action") in ("submitted", "resubmitted")), {})
            sent.append(_iso(last.get("at") or r.updated_at) or "9999")
        fors = {deleg.get(r.employee_email.lower(), "") for r in rs}
        for_name = tsr.display_name(db, next(iter(fors))) if len(fors) == 1 and "" not in fors else ""
        span = _span(start, end)
        if len(rs) == 1:
            r = rs[0]
            person, email, link = tsr.display_name(db, r.employee_email), r.employee_email, tsr._reviewer_action(r)
            title = f"Time Sheet Review - {span}"
        else:
            places = {((emps.get(r.employee_email.lower()).location if emps.get(r.employee_email.lower()) else "") or "").strip()
                      for r in rs}
            person = places.pop() if len(places) == 1 and "" not in places else "Your Team"
            email, link = "", {"view": "hr", "sub": "hr-time"}
            title = f"Time Sheet Review - {span} ({len(rs)} people)"
        out.append(row("timesheet_review", f"{start}|{end}", person_email=email, person_name=person, title=title,
                       detail="Read the hours, then Review & Approve or Send Back.", created_at=min(sent),
                       actions=(a_open("Review"),), link=link, count=len(rs), for_name=for_name,
                       due=first["dueDay"] if first else "",
                       facts=(("Pay Period", span),
                              ("Approve By", first["dueWordsZone"] if first else ""),
                              ("People", ", ".join(sorted(tsr.display_name(db, r.employee_email) for r in rs))
                               if len(rs) > 1 else ""))))
    return out


@source("timesheet_sign", "Time Sheets To Sign", "timesheets", acts=True)
def _timesheets_to_sign(db: Session, user: dict, ctx: dict) -> list:
    """Time Sheet envelopes waiting on the caller's signature
    (timesheet_review.to_sign - the Workday > Time Sheet card)."""
    import timesheet_review as tsr
    me = _me(user)
    out = []
    for s in tsr.to_sign(db, me):
        own = (s["employeeEmail"] or "").lower() == me
        span = _span(s["periodStart"], s["periodEnd"])
        title = ("Sign Your Updated Time Sheet" if s.get("needsResign") else "Sign Time Sheet") + f" - {span}"
        detail = f"Approved by {s['agreedBy']}." if s.get("agreedBy") else ""
        out.append(row("timesheet_sign", s["partyId"] or s["id"], person_email=s["employeeEmail"],
                       person_name="You" if own else s.get("name") or "", title=title, detail=detail,
                       created_at=s.get("agreedAt"), actions=(a_open("Review & Sign"),), scope="act",
                       link={"view": "myhr", "sub": "timesheet"},
                       facts=(("Pay Period", span), ("Approved By", s.get("agreedBy") or ""))))
    return out


# ── Nexus Sign (Workday > Documents to Sign) ─────────────────────────────────

@source("nexus_sign", "Documents To Sign", "signatures", acts=True)
def _documents_to_sign(db: Session, user: dict, ctx: dict) -> list:
    """Nexus Sign documents where it is the caller's turn - Time Sheets left
    to their own source, the same filter the Documents to Sign card uses."""
    from routers.esign import my_signatures
    out = []
    for r in my_signatures(user=user, db=db):
        if not r["myTurn"] or r.get("linkKind") == "timesheet":
            continue
        sender = r.get("from") or ""
        out.append(row("nexus_sign", r["partyId"], person_email=sender, person_name=_name(db, ctx, sender) if sender else "",
                       title=r.get("title") or "Document To Sign",
                       detail=f"Expires {_us_day(r['expiresOn'])}." if r.get("expiresOn") else "",
                       created_at=r.get("createdAt"), actions=(a_open("Review & Sign"),), scope="act",
                       link={"view": "myhr", "sub": f"sign:{r['partyId']}"}, due=r.get("expiresOn") or "",
                       facts=(("Document", r.get("title") or ""),
                              ("Sent By", _name(db, ctx, sender) if sender else ""),
                              ("Expires", _us_day(r["expiresOn"]) if r.get("expiresOn") else ""))))
    return out


# ── Money: reimbursements and purchase requests (Workday) ────────────────────

@source("reimbursement", "Reimbursements", "money")
def _reimbursements(db: Session, user: dict, ctx: dict) -> list:
    """Claims waiting on the caller: as the chosen approver, or as HR once the
    approver said yes and the receipt is in (routers/reimbursements.waiting_on
    - the same gates the decide route checks)."""
    from routers.reimbursements import _money, waiting_on
    out = []
    for r, step in waiting_on(db, _me(user)):
        n = len(r.receipts or [])
        if step == "approver":
            sent = next((h.get("at") for h in reversed(r.history or []) if h.get("action") in ("submitted", "resubmitted")),
                        r.created_at)
            detail = _short(r.item or "")
        else:
            sent = r.approved_at or r.updated_at
            detail = _short(f"{r.item or ''} - approved by {_name(db, ctx, r.approved_by or r.approver_email)}, with HR")
        title = f"Reimbursement - {_money(float(r.amount or 0), r.currency or 'USD')}" + (f" ({_plural(n, 'receipt')})" if n else "")
        out.append(row("reimbursement", r.id, person_email=r.employee_email, person_name=r.employee_name or "",
                       title=title, detail=detail, created_at=sent, actions=(A_APPROVE, A_SEND_BACK),
                       link={"view": "myhr", "sub": "reimbursements"},
                       facts=(("Amount", _money(float(r.amount or 0), r.currency or "USD")), ("For", r.item or ""),
                              ("Receipts", str(n) if n else "None attached"),
                              ("Approved By", _name(db, ctx, r.approved_by or r.approver_email) if step != "approver" else ""),
                              ("Step", "Your approval" if step == "approver" else "HR, after the approver"))))
    return out


@source("purchase_request", "Purchase Requests", "money")
def _purchase_requests(db: Session, user: dict, ctx: dict) -> list:
    """Purchase requests waiting on the caller (routers/requisitions
    .waiting_on: the approver the request was sent to). Approving picks who
    buys it, so the row opens Workday > Purchase Requests."""
    from routers.requisitions import waiting_on
    out = []
    for r in waiting_on(db, user):
        qty = int(r.quantity or 1)
        out.append(row("purchase_request", r.id, person_email=r.employee_email, person_name=r.employee_name or "",
                       title=f"Purchase Request - {r.item}" + (f" ({qty})" if qty > 1 else ""),
                       detail=_short(r.reason or ""), created_at=r.created_at, actions=(a_open("Review"),),
                       link={"view": "myhr", "sub": "purchase"},
                       facts=(("Item", r.item or ""), ("Quantity", str(qty)), ("Reason", r.reason or ""))))
    return out


# ── Shifts: manager decisions and a teammate's yes (Team, Workday) ───────────

# Trading (swaps, offers, open-shift claims, releases) is switched on per
# company and OFF by default (Settings > Shifts & Scheduling): with a kind off
# nobody can MAKE such a request (shift_requests.create_request refuses it),
# so a company that never turned it on has none of these rows. One made
# before a switch-off stays decidable in Team > Requests and on the Workday
# card, so it stays here too - hiding it would leave the nav count and those
# screens disagreeing with this list.

def _shift_title(db: Session, ctx: dict, r: models.ShiftRequest, *, mine: bool = False) -> str:
    from routers.shift_requests import _when
    when = _when(r.shift_date, r.shift_start, r.shift_end)
    if r.kind == "open":
        return f"Open Shift - {when}"
    if r.kind == "release":
        return f"Release Shift - {when}"
    other = "your" if mine else f"{_name(db, ctx, r.target_email)}'s"
    if r.kind == "swap":
        return f"Shift Swap - {when} for {other} {_when(r.target_date, r.target_start, r.target_end)}"
    return f"Shift Offer - {when}" + ("" if mine else f" to {_name(db, ctx, r.target_email)}")


@source("shift_request", "Shift Requests", "shifts")
def _shift_requests(db: Session, user: dict, ctx: dict) -> list:
    """The Team > Requests inbox's `pending` rule (shift_requests.inbox /
    _decidable), never a request the caller is part of."""
    from routers.shift_requests import _decidable, _live_dicts, _team_names, _when
    from routers.timeclock import _visible_emails, require_schedule_write, can_manage_shifts
    u = require_schedule_write(user={**user}, db=db)
    if not can_manage_shifts(u):   # a Shift Planner Editor / Full decides nothing
        return []
    scope, me, cache = _visible_emails(db, u), u["email"].lower(), {}
    mine = [r for r in (db.query(models.ShiftRequest).filter(models.ShiftRequest.status == "pending_manager")
                        .order_by(models.ShiftRequest.created_at).all())
            if me not in (r.requester_email, r.target_email) and _decidable(db, r, scope, me, cache)]
    # The live shifts behind every request in one read (shift_requests'
    # own), so the decider sees whether each is still on the schedule.
    live = _live_dicts(db, mine) if mine else {}
    teams = _team_names(db) if mine else {}
    out = []
    for r in mine:
        who = _name(db, ctx, r.requester_email)
        mate = _name(db, ctx, r.target_email) if r.target_email else ""
        when = _when(r.shift_date, r.shift_start, r.shift_end)
        gone = " - no longer on the schedule"
        shift = live.get(r.shift_id)
        summary = {"open": f"{who} asked for the open shift {when}",
                   "release": f"{who} wants to release {when} to the open pool",
                   "swap": f"{who} wants to swap {when} for {mate}'s {_when(r.target_date, r.target_start, r.target_end)}",
                   }.get(r.kind, f"{who} offered {when} to {mate}")
        # Who would work the shift if it is approved - their week is what
        # the Review panel reads (approvals/ScheduleContext.jsx).
        taker = r.target_email if r.kind == "offer" else r.requester_email
        o = row("shift_request", r.id, person_email=r.requester_email, person_name=who,
                title=_shift_title(db, ctx, r), detail=summary,
                created_at=r.peer_decided_at or r.created_at, actions=(A_APPROVE, A_DECLINE_WHY),
                # The day on the Shift Planner (Team > Shift Planner, focused).
                link={"view": "shifts", "sub": f"schedule:{(r.shift_date or '')[:10]}"} if r.shift_date else {"view": "shifts", "sub": "schedule"},
                due=r.shift_date or "",
                facts=(("Request", {"open": "Open Shift", "release": "Release", "swap": "Swap", "offer": "Offer"}.get(r.kind, r.kind.title())),
                       ("Shift", when + ("" if shift else gone)),
                       ("Teammate", mate),
                       ("Teammate's Shift", (_when(r.target_date, r.target_start, r.target_end)
                                             + ("" if live.get(r.target_shift_id) else gone)) if r.kind == "swap" and r.target_shift_id else ""),
                       ("Team", teams.get((shift or {}).get("groupId") or "", "")),
                       (f"{who}'s Note", r.note or ""),
                       (f"{mate}'s Note" if mate else "Teammate's Note", r.peer_note or "")))
        o["context"] = {"email": "" if r.kind == "release" else (taker or "").lower(), "team": (r.requester_email or "").lower(),
                        "from": (r.shift_date or "")[:10], "to": (r.shift_date or "")[:10], "skip": r.shift_id or ""}
        out.append(o)
    return out


@source("shift_peer", "Shift Swaps", "shifts", acts=True)
def _shift_swaps_for_me(db: Session, user: dict, ctx: dict) -> list:
    """A teammate's swap / offer waiting for the caller's yes - upcoming
    shifts only (Workday > Time Off's Shift Requests card)."""
    from routers import shift_requests
    me = _me(user)
    R = models.ShiftRequest
    out = []
    rows = (db.query(R).filter(R.target_email == me, R.status == "pending_peer",
                                 or_(R.shift_date == "", R.shift_date >= shift_requests.earliest_today()))
              .order_by(R.created_at).all())
    for r in shift_requests.still_ahead(db, rows):
        out.append(row("shift_peer", r.id, person_email=r.requester_email, person_name=_name(db, ctx, r.requester_email),
                       title=_shift_title(db, ctx, r, mine=True), detail=_short(r.note or ""),
                       created_at=r.created_at, actions=(A_ACCEPT, A_DECLINE), scope="act",
                       link={"view": "myhr", "sub": "timeoff"},
                       facts=(("Request", _shift_title(db, ctx, r, mine=True)), ("Note", r.note or ""),
                              ("Next", "A manager approves it after you accept."))))
    return out


# ── Hiring: screening and the decision vote (tasks, hiring_*.py) ─────────────

def _open_tasks_for(db: Session, me: str, task_ids: list) -> dict:
    """{task id: Task} for the open tasks among `task_ids` assigned to me."""
    if not task_ids:
        return {}
    out = {}
    for t in (db.query(models.Task).filter(models.Task.id.in_(task_ids),
                                           or_(models.Task.completed.is_(False), models.Task.completed.is_(None))).all()):
        who = {(e or "").strip().lower() for e in (t.assignee_emails or [])} | {(t.assignee_email or "").strip().lower()}
        if me in who:
            out[t.id] = t
    return out


@source("hiring_vote", "Hiring Votes", "hiring")
def _hiring_votes(db: Session, user: dict, ctx: dict) -> list:
    """Candidates in Decision whose "Decide on" task names the caller and who
    have no Yes / No from them yet this round (hiring_decision.summary - the
    candidate card's own "who has not answered"). Voting is a comment on that
    task that starts with Yes or No and says why - the module's only path."""
    import hiring_decision
    me = _me(user)
    C = models.HrCandidate
    cands = (db.query(C).filter(C.stage == "decision", or_(C.decision == "", C.decision.is_(None)),
                                C.decision_task_id != "").all())
    tasks = _open_tasks_for(db, me, [c.decision_task_id for c in cands])
    out = []
    for c in cands:
        t = tasks.get(c.decision_task_id)
        if t is None:
            continue
        s = hiring_decision.summary(db, c)
        mine = next((v for v in s["votes"] if v["email"] == me), None)
        if mine is not None and mine["vote"]:
            continue
        name = f"{c.first_name or ''} {c.last_name or ''}".strip()
        role = c.role_title or c.department or ""
        final = s["decider"] == me
        detail = (f"{role} - " if role else "") + ("you make the final call." if final else "say Yes or No and why.")
        out.append(row("hiring_vote", t.id, person_email="", person_name=role or "Hiring",
                       title=f"Hiring Vote - {name}", detail=detail[:1].upper() + detail[1:],
                       created_at=t.created_at, actions=(A_YES, A_NO),
                       link={"view": "tasks", "sub": "mine", "taskId": t.id},
                       facts=(("Candidate", name), ("Role", role),
                              ("Votes So Far", str(sum(1 for v in s["votes"] if v.get("vote")))),
                              ("Final Call", "You" if final else _name(db, ctx, s["decider"]) if s.get("decider") else ""))))
    return out


@source("hiring_screen", "Candidate Screening", "hiring")
def _hiring_screens(db: Session, user: dict, ctx: dict) -> list:
    """Screening tasks ("Screen <name>") still open and assigned to the
    caller (hiring_screening.start). Screening is reading the resume and
    writing notes on the task, so the row opens it."""
    me = _me(user)
    C = models.HrCandidate
    cands = (db.query(C).filter(C.screen_task_id != "", C.stage.notin_(("rejected", "hired"))).all())
    tasks = _open_tasks_for(db, me, [c.screen_task_id for c in cands])
    out = []
    for c in cands:
        t = tasks.get(c.screen_task_id)
        if t is None:
            continue
        name = f"{c.first_name or ''} {c.last_name or ''}".strip()
        role = c.role_title or c.department or ""
        out.append(row("hiring_screen", t.id, person_email="", person_name=role or "Hiring",
                       title=f"Screen Candidate - {name}",
                       detail=f"Due {_us_day(t.due_on)}." if t.due_on else "Read the resume and add your notes.",
                       created_at=t.created_at, actions=(a_open("Open Task"),),
                       link={"view": "tasks", "sub": "mine", "taskId": t.id},
                       facts=(("Candidate", name), ("Role", role), ("Due", _us_day(t.due_on) if t.due_on else ""))))
    return out


# ── HR (Oct 27 2026): salary advances, probation, HR letters, headcount ──────
# Each one reads its module's own "waiting on HR" rule (salary_advance
# .pending_for_hr, hr_probation.is_hr_plus, hr_letters.hr_companies,
# routers/hiring._can_decide) and decides through the module's existing
# endpoint. A step that needs more than a click (paying an advance out,
# reviewing a letter before it is issued, ending someone's employment) opens
# the module instead.

# A decline the module refuses without a reason.
A_DECLINE_WHY = {"key": "decline", "label": "Decline", "tone": "plain", "note": "required"}

GROUPS.append(("people", "People"))


def _hr_anywhere(db: Session, user: dict) -> bool:
    """Could the caller be HR (timesheet_review.is_hr's doors: administrator /
    owner, a Full HR grant, a company's HR contact) for anyone? A cheap gate
    so the per-person rules below only run for HR - the nav count polls."""
    from auth import _LEVELS, _MODULE_LEVEL_RANK, _module_level, hr_team_limited
    me = _me(user)
    if not me or user.get("external"):
        return False
    if int(user.get("level", 0)) >= _LEVELS["administrator"]:
        return True
    if not hr_team_limited(user) and _module_level(me, "hr", db) >= _MODULE_LEVEL_RANK["full"]:
        return True
    return db.query(models.HrEntity.id).filter(func.lower(models.HrEntity.hr_contact_email) == me).first() is not None


@source("salary_advance", "Salary Advances", "money")
def _salary_advances(db: Session, user: dict, ctx: dict) -> list:
    """Salary advances waiting on the caller as HR (salary_advance
    .pending_for_hr - GET /salary-advances/pending): a request to decide
    (Approve / Decline inline, POST /salary-advances/{id}/decide), or an
    approved advance to pay out (Mark Paid Out asks for the method and the
    reference, so it opens the person's Time Sheet, whose Salary Advances
    panel has it - Oct 29 2026)."""
    import salary_advance as sa
    if not _hr_anywhere(db, user):
        return []
    out = []
    for adv in sa.pending_for_hr(db, user):
        # An advance's amount is pay (sa.sees_pay); pending_for_hr already
        # keeps only what the caller can decide, which needs the pay grant.
        money = sa.money(adv.amount, adv.currency or "USD") if sa.sees_pay(db, user, adv.employee_email) else ""
        n = int(adv.installments or 1)
        link = sa.timesheet_link(adv.employee_email)
        who = adv.employee_name or _name(db, ctx, adv.employee_email)
        if adv.status == "requested":
            out.append(row("salary_advance", adv.id, person_email=adv.employee_email, person_name=who,
                           title=(f"Salary Advance - {money} ({_plural(n, 'pay period')})" if money
                                  else f"Salary Advance ({_plural(n, 'pay period')})"),
                           detail=_short(adv.reason or ""), created_at=adv.requested_at or adv.created_at,
                           actions=(A_APPROVE, A_DECLINE_WHY), link=link,
                           facts=(("Amount", money), ("Repaid Over", _plural(n, "pay period")), ("Reason", adv.reason or ""))))
        else:
            out.append(row("salary_advance_payout", adv.id, person_email=adv.employee_email, person_name=who,
                           title=f"Pay Out Salary Advance - {money}" if money else "Pay Out Salary Advance",
                           detail=f"Approved by {_name(db, ctx, adv.decided_by)}. Mark it Paid Out once it is paid.",
                           created_at=adv.decided_at or adv.updated_at, actions=(a_open("Pay Out"),), link=link,
                           facts=(("Amount", money), ("Repaid Over", _plural(n, "pay period")),
                                  ("Approved By", _name(db, ctx, adv.decided_by)), ("Reason", adv.reason or ""))))
    return out


@source("probation", "Probation", "people")
def _probation(db: Session, user: dict, ctx: dict) -> list:
    """Probation waiting on HR (hr_probation.is_hr_plus - the company's HR
    contact, an administrator / owner, a Full HR grant, in People scope): a
    manager's recommendation to finalize (Confirm / Extend: Approve inline,
    POST .../probation/approve, which also sends the letter; Decline with a
    note; End Employment opens the profile, where the Offboard flow starts).
    A probation past its end with nothing pending is no decision for HR any
    more: the daily pass makes it Passed Probation (Neil, Oct 29 2026), so
    only a recommendation - before or past the end - is a row here."""
    import hr_probation as hp
    if not _hr_anywhere(db, user):
        return []
    E = models.NexusEmployee
    out = []
    for emp in db.query(E).filter(E.status.in_(("active", "onboarding")), E.probation.isnot(None)).all():
        rec = hp.record(emp)
        if rec.get("status") not in hp.OPEN:
            continue
        pending = rec.get("pending") or {}
        if not pending or not hp.is_hr_plus(db, user, emp):
            continue
        name = hp.full_name(emp)
        link = {"view": "hr", "sub": f"hr-probation-{emp.id}"}
        what = hp.DECISION_LABELS.get(pending.get("decision"), "")
        to = f" To {_us_day(pending['newEndDate'])}" if pending.get("newEndDate") else ""
        reason = _short(pending.get("reason") or "")
        simple = pending.get("decision") in ("confirm", "extend")
        out.append(row("probation", emp.id, person_email=emp.work_email or "", person_name=name,
                       title=f"Probation - {what}{to}",
                       detail=f"Recommended by {_name(db, ctx, pending.get('by', ''))}" + (f": {reason}" if reason else "."),
                       created_at=pending.get("at"),
                       actions=(A_APPROVE, A_DECLINE_WHY) if simple else (a_open("Review"),), link=link,
                       facts=(("Recommendation", what), ("New End Date", _us_day(pending["newEndDate"]) if pending.get("newEndDate") else ""),
                              ("Probation Ends", _us_day(rec.get("endDate") or "") if rec.get("endDate") else ""),
                              ("Recommended By", _name(db, ctx, pending.get("by", ""))), ("Reason", pending.get("reason") or ""))))
    return out


@source("hr_letter", "HR Letters", "people")
def _hr_letters(db: Session, user: dict, ctx: dict) -> list:
    """Letters employees requested that wait on HR for their company
    (hr_letters.hr_companies - the GET /letter-requests/queue rule), Requested
    or In Review. Issuing means reading the letter first, so Review opens the
    HR Letters card; Decline (a reason is required) runs inline."""
    import hr_letters as hl
    comps = hl.hr_companies(db, user)
    if comps is not None and not comps:
        return []
    R = models.HrLetterRequest
    q = db.query(R).filter(R.status.in_(("requested", "in_review")))
    if comps is not None:
        q = q.filter(R.company_id.in_(sorted(comps)))
    me = _me(user)
    out = []
    for r in q.order_by(R.created_at).limit(200).all():
        if (r.employee_email or "").lower() == me:
            continue
        bits = [b for b in (f"Needed by {_us_day(r.needed_by)}" if r.needed_by else "", _short(r.purpose or "", 100)) if b]
        out.append(row("hr_letter", r.id, person_email=r.employee_email or "",
                       person_name=r.employee_name or _name(db, ctx, r.employee_email),
                       title=f"HR Letter - {hl.type_label(r.letter_type)}", detail=" - ".join(bits),
                       created_at=r.created_at, actions=(a_open("Review"), A_DECLINE_WHY),
                       link=hl._hr_action_for(r), due=r.needed_by or "",
                       facts=(("Letter", hl.type_label(r.letter_type)),
                              ("Needed By", _us_day(r.needed_by) if r.needed_by else ""), ("Purpose", r.purpose or ""))))
    return out


@source("headcount", "Headcount Requests", "hiring")
def _headcount(db: Session, user: dict, ctx: dict) -> list:
    """Headcount requests waiting on the caller (routers/hiring._can_decide):
    the department line's step, then HR's. Approve / Decline (a reason is
    required) through POST /hiring/headcount/{id}/decide."""
    from routers.hiring import _can_decide     # also False while the company has them off
    H = models.HrHeadcountRequest
    out = []
    for r in db.query(H).filter(H.status == "awaiting_approval").order_by(H.submitted_at).all():
        if not _can_decide(db, user, r):
            continue
        n = int(r.openings or 1)
        step = "Department approval" if r.step == "department" else "HR approval - the department approved it"
        where = " - ".join(b for b in (r.department or "", r.location or "") if b)
        out.append(row("headcount", r.id, person_email=r.requested_by or "", person_name=_name(db, ctx, r.requested_by),
                       title=f"Headcount Request - {r.role_title or 'New Role'}" + (f" ({n})" if n > 1 else ""),
                       detail=f"{step}." + (f" {where}." if where else ""),
                       created_at=r.submitted_at or r.created_at, actions=(A_APPROVE, A_DECLINE_WHY),
                       link={"view": "shifts", "sub": "headcount"},
                       facts=(("Role", r.role_title or ""), ("Openings", str(n)), ("Department", r.department or ""),
                              ("Location", r.location or ""), ("Target Start", _us_day(r.target_start) if r.target_start else ""),
                              ("Step", step), ("Justification", r.justification or ""))))
    return out


@source("extra_time", "Extra Time", "timesheets")
def _extra_time(db: Session, user: dict, ctx: dict) -> list:
    """India Contractor Extra Time claims waiting on the caller as a named
    approver (routers/extra_time.waiting_on - the company's HR contact, else
    the Global Admins; never their own). Approve takes every hour claimed
    (POST /extra-time/claims/{id}/decide - the server checks the day's
    limit); approving FEWER hours is done on People > Time > Extra Time, which
    Review opens. Decline needs a reason the contractor sees."""
    from routers.extra_time import _hm, waiting_on
    out = []
    for c in waiting_on(db, _me(user)):
        out.append(row("extra_time", c["id"], person_email=c["employeeEmail"], person_name=c.get("name") or "",
                       title=f"Extra Time - {_us_day(c['date'])} ({_hm(c['claimedMin'])})",
                       detail=_short(c.get("note") or ""), created_at=c.get("createdAt"),
                       actions=(A_APPROVE, A_DECLINE_WHY, a_open("Review")),
                       link={"view": "hr", "sub": "hr-time-extra"},
                       facts=(("Day", _us_day(c["date"])), ("Hours Claimed", _hm(c["claimedMin"])), ("Note", c.get("note") or ""))))
    return out


# ── Everything else that waits on a decision (Neil, 10/28/2026: "make sure
# all approvals go into that approval box") ──────────────────────────────────
# Each one is the module's own "waiting on me" rule, decided through the
# module's own endpoint (frontend/src/lib/approvalActions.js). A step that
# needs more than a note - an allocator to pick, a return photo to look at, a
# code to enter, a page or a log to read, a packet to check - opens the
# module instead.

GROUPS.append(("work", "Work"))
GROUPS.append(("equipment", "Equipment"))
GROUPS.append(("access", "Access"))

# Decisions the module takes without a note.
A_REJECT_PLAIN = {"key": "reject", "label": "Reject", "tone": "plain", "note": "none"}
A_REJECT_WHY = {"key": "reject", "label": "Reject", "tone": "plain", "note": "required"}
A_DENY = {"key": "deny", "label": "Deny", "tone": "plain", "note": "none"}
A_CHANGES = {"key": "changes", "label": "Request Changes", "tone": "plain", "note": "none"}
A_SEND_BACK_PLAIN = {"key": "send_back", "label": "Send Back", "tone": "plain", "note": "none"}


def _text(html: str) -> str:
    """A rich-text field (task / ticket description) as plain words."""
    from audit_capture import html_to_text
    return html_to_text(html or "") if "<" in (html or "") else (html or "").strip()


def _tasks_family(user: dict, db: Session) -> dict:
    """The Tasks routers' own dependencies, in their order: a Tasks or
    Tickets grant (require_any_module_grant), then a Tasks Owner counting as
    a manager inside the module (module_owner_acts_as). Raises 403 for
    someone who cannot open Tasks at all."""
    from auth import module_owner_acts_as, require_any_module_grant
    u = require_any_module_grant("tasks", "tickets")(user={**user}, db=db)
    return module_owner_acts_as("tasks", 3)(user=u, db=db)


@source("task_approval", "Task Approvals", "work")
def _task_approvals(db: Session, user: dict, ctx: dict) -> list:
    """Approval tasks waiting on the caller as an assignee (the Daily
    Briefing's rule, daily_briefing._red_rows: type "approval", approval
    pending, the caller among task_util.task_assignees). Decided the way the
    task drawer's Approval block does it - PATCH /tasks/{id} with the new
    approval_status, no note."""
    from routers.task_util import task_assignees
    me = _me(user)
    T = models.Task
    rows = [t for t in db.query(T).filter(T.type == "approval", T.approval_status == "pending",
                                          or_(T.deleted_at == "", T.deleted_at.is_(None))).all()
            if me in task_assignees(t)]
    if not rows:
        return []
    _tasks_family(user, db)
    out = []
    for t in rows:
        asker = (t.created_by or t.owner_email or "").lower()
        out.append(row("task_approval", t.id, person_email=asker, person_name=_name(db, ctx, asker) if asker else "",
                       title=f"Task Approval - {t.title or 'Untitled Task'}",
                       detail=_short(_text(t.description)) or (f"Due {_us_day(t.due_on)}." if t.due_on else ""),
                       created_at=t.created_at, actions=(A_APPROVE, A_CHANGES, A_REJECT_PLAIN),
                       priority=t.priority or "", due=t.due_on or "",
                       link={"view": "tasks", "sub": "mine", "taskId": t.id},
                       facts=(("Task", t.title or ""), ("Due", _us_day(t.due_on) if t.due_on else ""),
                              ("Created By", _name(db, ctx, asker) if asker else ""),
                              ("Description", _short(_text(t.description), 600)))))
    return out


@source("task_date_ask", "Due Date Requests", "work")
def _task_date_asks(db: Session, user: dict, ctx: dict) -> list:
    """Due-date asks put to the caller (task_due, Oct 13 / 21 2026 - the
    people the module's bell goes to, the Updates card's date_ask_for_me):
    an extension held for approval, where the caller is one of the
    proposal's approvers (the requester, an assignee's manager), or takes
    their place once all of them have left; or a new date an assignee
    proposed, where the caller answers for the work (task_due.deciders_of).
    Never the caller's own ask, and never an
    extension on their own task unless they are a manager (respond_due
    refuses it). Approve / Decline with an optional note through POST
    /tasks/{id}/due/respond; suggesting a third date is on the task.
    Somebody who may not open the task still gets the question (Neil,
    01/01/2027): who asks, its title and the two dates, no way in and nothing else."""
    import task_due
    from routers.task_util import task_assignees
    me = _me(user)
    if not me:
        return []
    T = models.Task
    cands = []
    asks = [t for t in (db.query(T).filter(T.due_agreement.in_((task_due.REQUESTED, "proposed")),
                                           or_(T.deleted_at == "", T.deleted_at.is_(None))).all())
            if isinstance(t.due_proposal, dict) and t.due_proposal
            and (t.due_proposal.get("by") or "").lower() != me]
    people = task_due.people_on(db, asks) if asks else {}
    for t in asks:
        p = t.due_proposal
        ext = t.due_agreement == task_due.REQUESTED
        if ext:
            named = [(x or "").lower() for x in (p.get("approvers") or [])]
            who = (named if any(not task_due.has_left(people, x) for x in named)
                   else task_due.approvers_of(db, t, people))
        else:
            who = task_due.deciders_of(db, t, people)
        if me not in who:
            continue
        cands.append((t, p, ext))
    if not cands:
        return []
    u = _tasks_family(user, db)
    from routers.task_util import assert_task_wall, task_visible_to
    out = []
    for t, p, ext in cands:
        if ext and me in task_assignees(t) and int(u.get("level", 0)) < 3:
            continue
        try:
            assert_task_wall(db, u, t)
        except HTTPException:
            continue
        asker = (p.get("by") or "").lower()
        now, wanted = _us_day(t.due_on or ""), _us_day(p.get("dueOn") or "")
        if not task_visible_to(db, u, t):
            if not u.get("external"):
                out.append(row("task_date_ask", t.id, person_email=asker,
                               person_name=_name(db, ctx, asker) if asker else "",
                               title=(f"Due Date Extension - {t.title or 'Task'}" if ext else f"New Due Date - {t.title or 'Task'}"),
                               detail=f"{now or 'No date'} to {wanted}", created_at=p.get("at") or "",
                               actions=(A_APPROVE, A_DECLINE), due=t.due_on or "",
                               facts=(("Task", t.title or ""), ("Current Due Date", now or "None"), ("Asked For", wanted))))
            continue
        why = task_due.extension_reason(int(p.get("number") or 0), bool(p.get("overMonth")), p.get("baseline") or "") if ext else ""
        why = why[:1].upper() + why[1:]
        out.append(row("task_date_ask", t.id, person_email=asker, person_name=_name(db, ctx, asker) if asker else "",
                       title=(f"Due Date Extension - {t.title or 'Task'}" if ext else f"New Due Date - {t.title or 'Task'}"),
                       detail=f"{now or 'No date'} to {wanted}" + (f" - {_short(p.get('note'), 100)}" if p.get("note") else ""),
                       created_at=p.get("at") or t.modified_at, actions=(A_APPROVE, A_DECLINE),
                       priority=t.priority or "", due=t.due_on or "",
                       link={"view": "tasks", "sub": "mine", "taskId": t.id},
                       facts=(("Task", t.title or ""), ("Current Due Date", now or "None"), ("Asked For", wanted),
                              ("Asked By", _name(db, ctx, asker) if asker else ""),
                              ("Reason", p.get("note") or ""), ("Why It Needs Approval", why),
                              ("Start Date Moves To", _us_day(p["startOn"]) if p.get("startOn") else ""))))
    return out


@source("ticket_approval", "Ticket Approvals", "work")
def _ticket_approvals(db: Session, user: dict, ctx: dict) -> list:
    """Tickets whose named approver is the caller (the Daily Briefing's rule,
    daily_briefing._ticket_action_rows), inside the tickets wall -
    decide_approval 404s on another company's ticket. A confidential HR
    ticket stays hidden (no include_confidential opt-in): decide_approval
    cannot load it either. Approve takes an optional note; a reject needs a
    reason (POST /task-tickets/{id}/approval)."""
    import auth
    import ticket_notify
    import ticket_roles
    from ticket_code import display_number
    me = _me(user)
    T = models.TaskTicket
    rows = (db.query(T).filter(T.approval_status == "pending", func.lower(T.approver_email) == me,
                               T.status.notin_(("resolved", "closed")))   # the requester no longer needs it
            .order_by(T.created_at).all())
    if not rows:
        return []
    # The TICKETS wall, which an Administrator passes - decide_approval's own.
    scope = ticket_roles.company_scope(user, db)
    # The approver's notice sends someone off the desk to Support, which
    # opens the same ticket (tickets.request_approval).
    view = "tickets" if ticket_notify.on_desk(db, me) else "support"
    out = []
    for t in rows:
        if not auth.company_ok(t.company_id or "", scope):
            continue
        num = display_number(t.code)
        who = (t.requester_email or "").lower()
        out.append(row("ticket_approval", t.id, person_email=who, person_name=_name(db, ctx, who) if who else "",
                       title=f"Ticket Approval - {'#' + num + ' ' if num else ''}{t.subject or 'Ticket'}",
                       detail=_short(_text(t.description)), created_at=t.created_at,
                       actions=(A_APPROVE, A_REJECT_WHY), priority=t.priority or "",
                       link={"view": view, "ticketId": t.id},
                       facts=(("Ticket", f"#{num}" if num else ""), ("Subject", t.subject or ""),
                              ("Type", (t.type or "").replace("_", " ").title()),
                              ("Priority", (t.priority or "").title()),
                              ("Requested By", _name(db, ctx, who) if who else ""),
                              ("Description", _short(_text(t.description), 600)))))
    return out


# ── Equipment (Item Management, routers/items.py) ────────────────────────────

def _items_manager(db: Session, user: dict, ctx: dict) -> bool:
    if "items_mgr" not in ctx:
        from routers.items import _is_items_manager
        ctx["items_mgr"] = bool(_me(user)) and not user.get("external") and _is_items_manager(user, db)
    return ctx["items_mgr"]


def _item_wall(db: Session, user: dict, ctx: dict):
    """The items the caller's company scope admits (routers.items.
    visible_item_ids - the same wall the Item Management routes apply), or
    None when the caller is unwalled. A row about an item outside it is the
    module's 404, so it never waits on this person (Nov 2026)."""
    if "item_wall" not in ctx:
        from routers.items import visible_item_ids
        ctx["item_wall"] = visible_item_ids(db, user)
    return ctx["item_wall"]


@source("item_checkout", "Checkout Requests", "equipment")
def _item_checkouts(db: Session, user: dict, ctx: dict) -> list:
    """Checkout requests waiting for an items manager (update_checkout's
    approve gate, _is_items_manager): sent to the caller, or to no one in
    particular (an empty approver reaches every manager). ONE row per order,
    the way the bell shows it, never the caller's own. Approving picks who
    allocates the items, so Review opens Item Management > Checkouts."""
    if not _items_manager(db, user, ctx):
        return []
    me = _me(user)
    C = models.ItemCheckout
    rows = (db.query(C).filter(C.status == "pending",
                               or_(func.lower(C.approver_email) == me, C.approver_email == "", C.approver_email.is_(None)))
            .order_by(C.created_at).all())
    wall = _item_wall(db, user, ctx)
    orders: dict = {}
    for c in rows:
        if (c.requested_by_email or "").lower() == me:
            continue
        if wall is not None and c.item_id not in wall:
            continue
        orders.setdefault(c.order_id or c.id, []).append(c)
    out = []
    for oid, cs in orders.items():
        first = cs[0]
        names = [c.item_name for c in cs]
        days = sorted({int(c.days or 1) for c in cs})
        title = (f"Checkout Request - {first.item_name}" if len(cs) == 1
                 else f"Checkout Request - {first.item_name} and {_plural(len(cs) - 1, 'more item')}")
        who = (first.requested_by_email or "").lower()
        out.append(row("item_checkout", oid, person_email=who, person_name=first.requested_by or _name(db, ctx, who),
                       title=title, detail=_short(first.reason or ""), created_at=first.created_at,
                       actions=(a_open("Review"),), link={"view": "inventory", "sub": "checkouts"}, count=len(cs),
                       facts=(("Items", ", ".join(names)),
                              ("Days", ", ".join(str(d) for d in days)),
                              ("Reason", first.reason or ""), ("Department", first.department or ""),
                              ("Requested For", first.raised_by if (first.raised_by or "") != (first.requested_by or "") else ""),
                              ("Next", "Approving asks who allocates the items."))))
    return out


@source("item_extension", "Checkout Extensions", "equipment")
def _item_extensions(db: Session, user: dict, ctx: dict) -> list:
    """More days asked for on an item in use (resolve_extension's gate: an
    items manager), never the caller's own. Approve / Reject with an optional
    note through POST /items/checkouts/{id}/extension/resolve. The ask keeps
    no time of its own, so the row is dated by the checkout."""
    if not _items_manager(db, user, ctx):
        return []
    me = _me(user)
    C = models.ItemCheckout
    out = []
    wall = _item_wall(db, user, ctx)
    for c in db.query(C).filter(C.extension_status == "pending").order_by(C.created_at).all():
        if (c.requested_by_email or "").lower() == me:
            continue
        if wall is not None and c.item_id not in wall:
            continue
        n = int(c.extension_days or 0)
        who = (c.requested_by_email or "").lower()
        out.append(row("item_extension", c.id, person_email=who, person_name=c.requested_by or _name(db, ctx, who),
                       title=f"Checkout Extension - {c.item_name} (+{_plural(n, 'day')})",
                       detail=_short(c.extension_reason or ""), created_at=c.allocated_at or c.created_at,
                       actions=(A_APPROVE, A_REJECT), link={"view": "inventory", "sub": "checkouts"},
                       facts=(("Item", c.item_name or ""), ("More Days", str(n)),
                              ("Checked Out For", _plural(int(c.days or 1), "day")),
                              ("Reason", c.extension_reason or ""))))
    return out


@source("assignment_accept", "Items Assigned To You", "equipment", acts=True)
def _assignments_to_accept(db: Session, user: dict, ctx: dict) -> list:
    """Items assigned to the caller to accept (accept_assignment: only the
    assignee). The photo is optional on acceptance (Neil, Jul 17), so Accept
    runs inline; Decline takes an optional note."""
    me = _me(user)
    if not me:
        return []
    A = models.ItemAssignment
    out = []
    for a in (db.query(A).filter(A.status == "pending_acceptance", func.lower(A.assignee_email) == me)
              .order_by(A.created_at).all()):
        by = (a.assigned_by_email or "").lower()
        out.append(row("assignment_accept", a.id, person_email=by, person_name=a.assigned_by or _name(db, ctx, by),
                       title=f"Accept Item - {a.item_name or 'Item'}",
                       detail=f"Assigned to you by {a.assigned_by or _name(db, ctx, by)}." if (a.assigned_by or by) else "",
                       created_at=a.created_at, actions=(A_ACCEPT, A_DECLINE), scope="act",
                       link={"view": "inventory", "sub": "permanent"},
                       facts=(("Item", a.item_name or ""), ("Assigned By", a.assigned_by or (_name(db, ctx, by) if by else "")),
                              ("Next", "It becomes yours to look after once you accept."))))
    return out


_RETURN_WORD = {"normal": "Normal Return", "dead": "Item Dead", "lost": "Item Lost", "reassign": "Reassignment"}


@source("assignment_return", "Item Returns", "equipment")
def _assignment_returns(db: Session, user: dict, ctx: dict) -> list:
    """Permanent-item returns waiting for an items manager to accept (the
    Checkouts > Assignments "Returns to Accept" list), never the caller's own.
    Accepting puts the item back in stock or retires it after a look at the
    return photo, so Review opens that list."""
    if not _items_manager(db, user, ctx):
        return []
    me = _me(user)
    A = models.ItemAssignment
    out = []
    wall = _item_wall(db, user, ctx)
    for a in db.query(A).filter(A.status == "return_initiated").order_by(A.return_initiated_at).all():
        if (a.assignee_email or "").lower() == me:
            continue
        if wall is not None and a.item_id not in wall:
            continue
        if a.return_reason == "reassign" and not (a.return_photo_url or "").strip():
            # A manager's Reassign the holder has not returned yet: accept-return
            # refuses it until the photo comes (or a manager uses Recover), so it
            # is not waiting on anyone's decision here.
            continue
        why = _RETURN_WORD.get(a.return_reason or "normal", (a.return_reason or "").title())
        who = (a.assignee_email or "").lower()
        out.append(row("assignment_return", a.id, person_email=who, person_name=a.assignee_name or _name(db, ctx, who),
                       title=f"Item Return - {a.item_name or 'Item'}" + (f" ({why})" if a.return_reason not in ("", "normal", None) else ""),
                       detail=_short(a.return_note or ""), created_at=a.return_initiated_at or a.created_at,
                       actions=(a_open("Review"),), link={"view": "inventory", "sub": "assignment-returns"},
                       facts=(("Item", a.item_name or ""), ("Reason", why), ("Note", a.return_note or ""),
                              ("Photo", "Attached" if a.return_photo_url else ("None (lost)" if a.return_reason == "lost" else "None")),
                              ("Next Assignee", a.next_assignee_name or a.next_assignee_email or ""))))
    return out


# ── Tasks > Teams (routers/task_projects.py) ─────────────────────────────────

@source("task_member_request", "Team Member Requests", "work")
def _task_member_requests(db: Session, user: dict, ctx: dict) -> list:
    """Requests to add someone to a team or take them off (decide_member
    _request: administrators only), from the same list route the Teams screen
    reads (its company wall included), never the caller's own ask."""
    if int(user.get("level", 0)) < 4:
        return []
    from routers.task_projects import list_member_requests
    u = _tasks_family(user, db)
    me = _me(user)
    pending = [m for m in list_member_requests(user=u, db=db)
               if m.get("status") == "pending" and (m.get("requestedById") or "").lower() != me]
    if not pending:
        return []
    teams = {t.id: t.name for t in db.query(models.TaskTeam.id, models.TaskTeam.name)
             .filter(models.TaskTeam.id.in_(sorted({m["teamId"] for m in pending}))).all()}
    out = []
    for m in pending:
        who = (m.get("userId") or "").lower()
        team = teams.get(m["teamId"]) or "a team"
        remove = m.get("kind") == "remove"
        asker = (m.get("requestedById") or "").lower()
        out.append(row("task_member_request", m["id"], person_email=asker, person_name=_name(db, ctx, asker) if asker else "",
                       title=f"{'Remove From' if remove else 'Add To'} Team - {_name(db, ctx, who)} ({team})",
                       detail=f"{'Take' if remove else 'Add'} {_name(db, ctx, who)} {'off' if remove else 'to'} {team}.",
                       created_at=m.get("createdAt"), actions=(A_APPROVE, A_DENY), link={"view": "tasks", "sub": "teams"},
                       facts=(("Team", team), ("Person", _name(db, ctx, who)), ("Change", "Remove" if remove else "Add"),
                              ("Requested By", _name(db, ctx, asker) if asker else ""))))
    return out


@source("task_team_approval", "Team Approvals", "work")
def _task_team_approvals(db: Session, user: dict, ctx: dict) -> list:
    """Personal teams their creators asked to make workspace teams
    (decide_team_approval: require_manager inside the Tasks routers, where a
    Tasks Owner counts as a manager), from list_teams, never the caller's own
    team. Send Back leaves it the creator's personal team - no note."""
    u = _tasks_family(user, db)
    if int(u.get("level", 0)) < 3:
        return []
    from routers.task_projects import list_teams
    me = _me(user)
    out = []
    for t in list_teams(user=u, db=db):
        if t.get("approvalStatus") != "pending" or (t.get("createdById") or "").lower() == me:
            continue
        by = (t.get("createdById") or "").lower()
        n = len(t.get("memberIds") or [])
        out.append(row("task_team_approval", t["id"], person_email=by, person_name=_name(db, ctx, by) if by else "",
                       title=f"Team Approval - {t.get('name') or 'Team'}",
                       detail=f"{_plural(n, 'member')}, {_plural(len(t.get('projectIds') or []), 'project')}. "
                              "Approving makes it a workspace team.",
                       created_at=t.get("requestedAt") or t.get("createdAt"),
                       actions=(A_APPROVE, A_SEND_BACK_PLAIN), link={"view": "tasks", "sub": "teams"},
                       facts=(("Team", t.get("name") or ""), ("Members", str(n)),
                              ("Projects", str(len(t.get("projectIds") or []))),
                              ("Created By", _name(db, ctx, by) if by else ""),
                              ("Send Back", "It stays the creator's personal team."))))
    return out


# ── People: role changes (routers/hr_life_events.py, role_change.py) ─────────

@source("role_change", "Role Changes", "people")
def _role_changes(db: Session, user: dict, ctx: dict) -> list:
    """Role change requests from before Oct 22 still pending: the People
    list route's rows the caller can decide (canDecide = role_change
    .can_change_roles), never one about the caller (decide refuses it).
    Approve / Decline (an optional note) through the request's own routes."""
    import role_change as rc
    if not rc.can_change_roles(db, user):
        return []
    from routers.hr_life_events import list_role_change_requests
    me = _me(user)
    out = []
    for r in list_role_change_requests(employee_id="", email="", user=user, db=db):
        if not r.get("canDecide") or (r.get("employeeEmail") or "").lower() == me:
            continue
        asker = r.get("requestedByName") or _name(db, ctx, r.get("requestedBy") or "")
        out.append(row("role_change", r["id"], person_email=r.get("employeeEmail") or "",
                       person_name=r.get("employeeName") or "",
                       title=f"Role Change - {r.get('toRoleName') or 'New Role'}",
                       detail=_short(r.get("reason") or ""), created_at=r.get("createdAt"),
                       actions=(A_APPROVE, A_DECLINE), link={"view": "hr", "sub": rc.deep_link_sub(r["id"])},
                       facts=(("From", r.get("fromTitle") or ""), ("To", r.get("toRoleName") or ""),
                              ("Reason", r.get("reason") or ""), ("Requested By", asker))))
    return out


# ── Money: vendor and customer changes (routers/accounting_partners.py) ──────

_PARTNER_FIELDS = {"displayName": "Print As", "name": "Name", "email": "Email", "phone": "Phone",
                   "address.line1": "Address Line 1", "address.line2": "Address Line 2", "address.city": "City",
                   "address.state": "State", "address.zip": "ZIP", "address.country": "Country",
                   "terms": "Terms", "status": "Status", "taxId": "Tax ID"}


@source("accounting_partner_change", "Vendor And Customer Changes", "money")
def _partner_changes(db: Session, user: dict, ctx: dict) -> list:
    """Vendor, customer, item, class and department changes to approve, by the
    journal entry rule (Neil, 12/29/2026: "just like editing intacct
    entries"): a bookkeeper's to decide, and one an accountant had Claude
    propose stands for that accountant alone. Only for a caller with NO entity
    limit (entity_scope's allowed is None): a limited person decides on the
    Accounting screen, which reads the records. Asked for together = ONE row,
    opened there."""
    import ama_review
    from auth import require_module_grant
    from routers.accounting import entity_scope
    from routers.accounting_partners import LABELS
    me = _me(user)
    if not ama_review.may_push(db, me):
        return []
    scope = entity_scope(user=require_module_grant("accounting", "viewer")(user={**user}, db=db), db=db)
    if scope["allowed"] is not None:
        return []
    keeper, who_push = ama_review.is_bookkeeper(db, me), {e.lower() for e in ama_review.pushers(db)}
    P = models.AccountingPartnerChange
    groups: dict[str, list] = {}
    for r in db.query(P).filter(P.status == "pending").order_by(P.requested_at).limit(2000).all():
        by = (r.requested_by or "").lower()
        if by == me or (keeper and by not in who_push):
            groups.setdefault(r.batch_id or r.id, []).append(r)
    out = []
    for rows in groups.values():
        r, label = rows[0], LABELS.get(rows[0].kind, "Record")
        who = (r.requested_by or "").lower()
        link = {"view": "accounting", "sub": "customers" if r.kind == "customer" else "partners"}
        if len(rows) > 1:
            out.append(row("accounting_partner_change", r.batch_id, person_email=who, person_name=_name(db, ctx, who) if who else "",
                           title=f"{len(rows)} {label} Changes", detail=_short(", ".join(x.partner_name or x.partner_id for x in rows[:6])),
                           created_at=r.requested_at, actions=(a_open("Review"),), link=link, facts=(("Records", str(len(rows))), ("Note", r.note or ""))))
            continue
        changes = r.changes if isinstance(r.changes, dict) else {}
        names = [_PARTNER_FIELDS.get(f, f) for f in changes]
        # The from -> to values are what the Accounting screen's requests list
        # shows the same (unlimited) people; the tax ID only ever by name.
        values = [(f"{_PARTNER_FIELDS.get(f, f)}", f"{(v or {}).get('from') or '(blank)'} to {(v or {}).get('to') or '(blank)'}")
                  for f, v in changes.items() if f != "taxId" and isinstance(v, dict)]
        call = r.kind == "vendor" and r.op != "create" and any(f.startswith("address.") for f in changes)
        out.append(row("accounting_partner_change", r.id, person_email=who, person_name=_name(db, ctx, who) if who else "",
                       title=f"New {label} - {r.partner_name}" if r.op == "create" else f"{label} Change - {r.partner_name or r.partner_id}",
                       detail=_short(", ".join(names)), created_at=r.requested_at,
                       actions=(A_APPROVE, A_DECLINE), link=link,
                       facts=((label, f"{r.partner_name or ''} ({r.partner_id})" if r.partner_id else r.partner_name or ""),
                              ("Fields", ", ".join(names)), *values, ("Before You Approve", "Call them first, on a number already on file" if call else ""),
                              ("Last Push", r.push_error or ""), ("Note", r.note or ""))))
    return out


@source("ama_reclass", "Bookkeeper Approvals", "money")
def _ama_reclasses(db: Session, user: dict, ctx: dict) -> list:
    """Ask My Accountant changes waiting on a bookkeeper (Charmi, 12/15/2026:
    "approvals should also be linked to this section as bookkeeper
    approvals"): Awaiting Bookkeeper, and Check In Intacct (a push Intacct
    took that read back differently). For a bookkeeper (ama_review.
    is_bookkeeper) holding the Accounting grant with NO entity limit - a
    limited bookkeeper decides on the AMA screen, as for vendor changes.
    Review opens the line's Change This Line on Accounting > AMA, where the
    preview and the held Push live; nothing is pushed from this list."""
    import json
    import ama_push_help
    import ama_review
    from auth import require_module_grant
    from routers.accounting import entity_scope
    from routers.accounting_ask_review import reclass_action
    me = _me(user)
    if not ama_review.may_push(db, me):
        return []
    # Neil, 12/17/2026: "We don't need accountants approving other
    # accountants." A change proposed by someone who may push is theirs to
    # push and never stands here; one proposed by anyone else waits on the
    # bookkeepers. Check In Intacct stands for the bookkeepers when the
    # change needed review, else for whoever pushed it.
    keeper = ama_review.is_bookkeeper(db, me)
    who_push = ama_review.pushers(db)
    scope = entity_scope(user=require_module_grant("accounting", "viewer")(user={**user}, db=db), db=db)
    if scope["allowed"] is not None:
        return []
    R = models.AccountingAmaLineReview
    out = []
    for r in (db.query(R).filter(R.reclass_status.in_((ama_review.AWAITING, ama_review.CHECK)))
              .order_by(R.proposed_at).limit(500).all()):
        reviewed = ama_review.needs_review(r.proposed_by, who_push)
        if r.reclass_status == ama_review.CHECK:
            if not ((keeper and reviewed) or (r.approved_by or "").lower() == me):
                continue
        elif not (keeper and reviewed):
            continue
        rv = {"accountNo": r.account_no or "", "toAccount": r.to_account or "", "newMemo": r.new_memo or "",
              "partyKind": r.party_kind or "", "partyId": r.party_id or "", "fields": dict(r.field_changes or {})}
        what = ama_review.change_words(rv)
        who = (r.proposed_by or "").lower()
        check = r.reclass_status == ama_review.CHECK
        amount = f"${abs(float(r.amount or 0)):,.2f}"
        title = f"AMA Change - Entry {r.entry_no or '?'}" + (" - Check In Intacct" if check else "")
        out.append(row("ama_reclass", r.id, person_email=who, person_name=_name(db, ctx, who) if who else "",
                       title=title, detail=_short(f"{amount} - {what}"), created_at=r.proposed_at or r.updated_at,
                       actions=(a_open("Review"),), link=json.loads(reclass_action(r)),
                       priority="high" if check else "",
                       facts=(("Entry", r.entry_no or ""), ("Entity", r.entity_code or ""),
                              ("Date", _us_day(r.entry_date) if r.entry_date else ""), ("Amount", amount),
                              ("Change", what), ("To Account", f"{r.to_account} {r.to_account_title or ''}".strip() if r.to_account else ""),
                              ("Status", r.reclass_status or ""), ("Last Push", ama_push_help.sentence(ama_push_help.explain(r.push_error, check=check, row=ama_push_help.row_of(r)))),
                              ("Reference", r.reclass_ref or ""))))
    return out

# ── Access: requests for a login (Passwords, routers/credvault.py) ───────────

@source("credvault_request", "Password Requests", "access")
def _credvault_requests(db: Session, user: dict, ctx: dict) -> list:
    """Share requests the caller may decide (credvault.list_requests: the
    login's owner or backup owner, or an admin, inside the company wall),
    behind the vault's own grant. Decided HERE since 11/18/2026 (Neil): the
    vault's own Approvals tab is gone. Approve runs in place - the screen
    asks for the vault's code first (lib/approvalActions.js PREFLIGHT) and
    the vault's approve route checks it too (require_vault_otp); Deny runs in place too. The
    row's link opens the login itself."""
    from auth import require_module_grant
    from routers.credvault import list_requests
    if user.get("acting_as"):            # Passwords refuses Act As (credvault._not_acting)
        return []
    u = require_module_grant("credvault")(user={**user}, db=db)
    me = _me(user)
    out = []
    for r in list_requests(user=u, db=db):
        who = (r.get("requestedByEmail") or "").lower()
        if who == me:
            continue
        to = (r.get("sharedToEmail") or "").lower()
        when = (datetime.fromtimestamp(r["ts"] / 1000, tz=timezone.utc).isoformat() if r.get("ts") else "")
        out.append(row("credvault_request", r["id"], person_email=who, person_name=r.get("requestedBy") or "",
                       title=f"Password Access - {r.get('cred') or 'Login'} ({r.get('duration') or '1 Hour'})",
                       detail=f"For {_name(db, ctx, to)}." if to and to != who else "",
                       created_at=when, actions=(A_APPROVE, A_DENY),
                       link={"view": "credvault", "sub": f"cred-{r['credId']}" if r.get("credId") else ""},
                       facts=(("Login", r.get("cred") or ""), ("Department", r.get("dept") or ""),
                              ("Duration", r.get("duration") or ""),
                              ("Access For", _name(db, ctx, to) if to and to != who else ""))))
    return out


# ── Help Center: Knowledge Base reviews (routers/kb.py) ──────────────────────

@source("kb_review", "Page Reviews", "work")
def _kb_reviews(db: Session, user: dict, ctx: dict) -> list:
    """Pages and revisions waiting for the caller's approval (kb._review_queue
    - kb_access.can_approve: the named reviewer, the collection owner or a
    Knowledge Base manager, never the author unless a Super Administrator) that were SENT to the caller:
    the named reviewer, else the collection's owner - the person the "Waiting
    for Your Review" bell goes to. Any manager may approve any page, but the
    queue in Help Center > Manage is where they do that; listing every page
    for every manager here would bury their own approvals. Reviewing means
    reading the page, so Review opens it."""
    import kb_access
    import kb_handbook
    from routers.kb import _review_queue
    me = _me(user)
    if not me:
        return []
    D, R = models.KbDocument, models.KbRevision
    owned = {c.id for c in db.query(models.KbCollection.id).filter(func.lower(models.KbCollection.owner_email) == me).all()}
    pages = db.query(D.id, D.reviewer_email, D.collection_id).filter(D.status == "in_review").all()
    revs = db.query(R.id, R.doc_id, R.reviewer_email).filter(R.status == "in_review").all()
    if not pages and not revs:
        return []
    doc_cols = dict(db.query(D.id, D.collection_id).filter(D.id.in_(sorted({r.doc_id for r in revs}))).all()) if revs else {}

    def sent_to_me(reviewer: str, cid: str) -> bool:
        reviewer = (reviewer or "").strip().lower()
        if reviewer:
            return reviewer == me
        return bool(cid) and (cid in owned or kb_access.collection_owner(db, cid) == me)
    mine = ({("page", p.id) for p in pages if sent_to_me(p.reviewer_email, p.collection_id)}
            | {("revision", r.id) for r in revs if r.doc_id == kb_handbook.PAGE_ID or sent_to_me(r.reviewer_email, doc_cols.get(r.doc_id, ""))})   # the handbook: every Super Administrator, narrowed by _review_queue
    if not mine:
        return []
    out = []
    for p in _review_queue(db, user):
        rev = p.get("kind") == "revision"
        rid = p.get("revision_id") if rev else p["id"]
        if ("revision" if rev else "page", rid) not in mine:
            continue
        where = " / ".join(c.get("name", "") for c in (p.get("collection") or []) if isinstance(c, dict))
        out.append(row("kb_review", f"{'revision' if rev else 'page'}:{rid}", person_email=p.get("author_email") or "",
                       person_name=p.get("author_name") or "",
                       title=f"{'Revision Review' if rev else 'Page Review'} - {p.get('title') or 'Page'}",
                       detail=_short(p.get("change_note") or p.get("summary") or ""),
                       created_at=p.get("submitted_at"), actions=(a_open("Review"),),
                       link={"view": "sop", "sub": f"{'revision' if rev else 'review'}:{rid}"},
                       facts=(("Page", p.get("title") or ""), ("Type", p.get("type_label") or ""),
                              ("Collection", where), ("Change", (p.get("change_kind") or "").title() if rev else "New page"),
                              ("Note", p.get("change_note") or ""))))
    return out


# ── Operations: construction daily logs (routers/construction.py) ────────────

@source("construction_log_review", "Daily Log Reviews", "work")
def _construction_logs(db: Session, user: dict, ctx: dict) -> list:
    """Daily logs waiting for a decision that the caller is asked to review
    (construction_notify.log_reviewers - the job's named managers who are
    still here, else the manager tier of its company, and that tier too when
    the log's author is the only one on the job's lists, 12/29/2026: exactly
    who the "Daily Log Ready to Review" bell goes to) - the review queue's
    statuses, and only jobs the caller may review (_may_review, inside their
    company wall). Never the caller's own log. A manager by role reviews any
    job of their company on the review queue; only the reviewers are asked,
    so only theirs wait here. The reviewers are worked out for the jobs that
    HAVE a log waiting, once a job and author - not for every job there is."""
    import construction_ai
    import construction_field
    from construction_notify import log_reviewers
    from routers.construction import _may_review, _tags, _visible_projects
    me = _me(user)
    if not me:
        return []
    L = models.ConstructionDailyLog
    projects = {p.id: p for p in _visible_projects(db, user) if _may_review(db, user, p)}
    if not projects:
        return []
    asked: dict = {}

    def mine(lg) -> bool:
        key = (lg.project_id, (lg.author_email or "").lower())
        if key not in asked:
            asked[key] = me in log_reviewers(db, projects[lg.project_id], lg)
        return asked[key]
    ai_on = construction_ai.configured()
    out = []
    for lg in (db.query(L).filter(L.project_id.in_(sorted(projects)), L.status.in_(("submitted", "processed")),
                                  L.deleted_at == "").order_by(L.log_date).all()):
        if (lg.author_email or "").lower() == me or not mine(lg):
            continue
        p = projects[lg.project_id]
        who = (lg.author_email or "").lower()
        # The crew's own tags (11/03/2026); the AI's words only while AI is on.
        tags = ", ".join(t.title() for t in _tags(getattr(lg, "tags", None)))
        flags = len(lg.ai_safety_flags or []) if ai_on else 0
        out.append(row("construction_log_review", lg.id, person_email=who, person_name=_name(db, ctx, who) if who else "",
                       title=f"Daily Log - {p.name} ({_us_day(lg.log_date)})",
                       detail=_short((lg.ai_summary if ai_on else "") or lg.notes_raw or "")
                       or "Read the log, then approve it or ask for more.",
                       created_at=lg.submitted_at or lg.created_at, actions=(a_open("Review"),),
                       link={"view": "ops", "sub": f"activity:{p.id}"},
                       facts=(("Jobsite", p.name or ""), ("Day", _us_day(lg.log_date)),
                              ("Crew", str(lg.crew_size) if lg.crew_size else ""),
                              # Hours and minutes, never 7.5 (Neil, 11/04/2026).
                              ("Hours", construction_field.hours_words(lg.hours_worked) if lg.hours_worked else ""),
                              ("Weather", lg.weather or ""),
                              ("Flagged", tags),
                              ("Safety Flags", str(flags) if flags else ""),
                              ("AI Summary", "Still being read" if ai_on and not lg.ai_processed_at else ""))))
    return out


@source("construction_rfi_response", "RFI Responses", "work", acts=True)
def _construction_rfis(db: Session, user: dict, ctx: dict) -> list:
    """Open RFIs whose answer is owed by the caller (construction_rfis.
    responder_email - Neil, 11/03/2026), on jobs they may still read
    (routers.construction._may_read: the job's people, or a manager inside
    its company). Due date first: an RFI's lag costs schedule."""
    from routers.construction import _may_read
    me = _me(user)
    if not me:
        return []
    R, P = models.ConstructionRfi, models.ConstructionProject
    rows = db.query(R).filter(R.responder_email == me, R.status == "open", R.deleted_at == "").all()
    jobs = {p.id: p for p in db.query(P).filter(P.id.in_(sorted({r.project_id for r in rows}) or [""]),
                                                 P.deleted_at == "").all()}
    out = []
    for r in rows:
        p = jobs.get(r.project_id)
        if p is None or not _may_read(db, user, p):
            continue
        out.append(row("construction_rfi_response", r.id,
                       title=" - ".join(x for x in ("RFI", r.number or "", r.subject or "Needs an Answer") if x),
                       detail=_short(r.question or "") or f"Answer it on {p.name}.",
                       created_at=r.created_at, due=r.due_on or "", actions=(a_open("Answer"),),
                       link={"view": "ops", "sub": f"project:{p.id}:rfis"}, scope="act",
                       facts=(("Job", p.name or ""), ("Ball In Court", r.ball_in_court or ""),
                              ("Response Due", _us_day(r.due_on) if r.due_on else ""),
                              ("Schedule Impact", f"{r.schedule_impact_days} days" if r.schedule_impact_days else ""))))
    return out


@source("construction_submittal_decision", "Submittal Decisions", "work")
def _construction_submittals(db: Session, user: dict, ctx: dict) -> list:
    """Submittals waiting on the caller's decision (construction_submittals.
    approver_email, pending or submitted - Neil, 11/03/2026), on jobs they
    may still read. Decided on the job's RFIs and Submittals tab."""
    from routers.construction import _may_read
    me = _me(user)
    if not me:
        return []
    S, P = models.ConstructionSubmittal, models.ConstructionProject
    rows = (db.query(S).filter(S.approver_email == me, S.status.in_(("pending", "submitted")),
                               S.deleted_at == "").all())
    jobs = {p.id: p for p in db.query(P).filter(P.id.in_(sorted({s.project_id for s in rows}) or [""]),
                                                 P.deleted_at == "").all()}
    out = []
    for s in rows:
        p = jobs.get(s.project_id)
        if p is None or not _may_read(db, user, p):
            continue
        out.append(row("construction_submittal_decision", s.id,
                       title=" - ".join(x for x in ("Submittal", s.number or "", s.title or "Needs a Decision") if x),
                       detail=f"Approve, approve as noted, send back or reject it on {p.name}.",
                       created_at=s.submitted_on or s.created_at, due=s.due_on or "", actions=(a_open("Decide"),),
                       link={"view": "ops", "sub": f"project:{p.id}:rfis"},
                       facts=(("Job", p.name or ""), ("Spec Section", s.spec_section or ""),
                              ("Revision", str(s.revision) if s.revision else ""),
                              ("Due", _us_day(s.due_on) if s.due_on else ""))))
    return out


@source("construction_change_order", "Change Orders", "work")
def _construction_change_orders(db: Session, user: dict, ctx: dict) -> list:
    """Change orders waiting on the caller's internal approval before they go
    to the owner or client (construction_change_orders.approver_email,
    Awaiting Approval - Neil, 11/03/2026, phase 3), on jobs they may still
    read. Approved or sent back on the job's Changes tab (the approve call
    sends the Nexus Sign envelope)."""
    from routers.construction import _may_read, _may_review, _may_see_cost
    me = _me(user)
    if not me:
        return []
    C, P = models.ConstructionChangeOrder, models.ConstructionProject
    rows = db.query(C).filter(C.approver_email == me, C.status == "awaiting_approval", C.deleted_at == "").all()
    jobs = {p.id: p for p in db.query(P).filter(P.id.in_(sorted({c.project_id for c in rows}) or [""]),
                                                 P.deleted_at == "").all()}
    # A change order against a sub's commitment (12/29/2026) goes to nobody
    # for a signature: approving it raises that commitment. Its card names the
    # sub and says so - never "the owner", never a signer. One read for all.
    K = models.ConstructionCommitment
    with_sub = sorted({getattr(c, "commitment_id", "") or "" for c in rows} - {""})
    subs = ({k.id: (k.vendor_name or "") for k in db.query(K.id, K.vendor_name).filter(K.id.in_(with_sub)).all()}
            if with_sub else {})
    out = []
    for c in rows:
        p = jobs.get(c.project_id)
        # The amount is shown: only to an approver who may still see money (review M2).
        if p is None or not _may_read(db, user, p) or not _may_review(db, user, p) or not _may_see_cost(db, user, p):
            continue
        who = (c.created_by or "").lower()
        body = f"{abs(c.amount or 0):,.2f}"
        amount = f"{minus(c.amount, body)}${body}"
        kid = getattr(c, "commitment_id", "") or ""
        if kid:
            sub = subs.get(kid) or "the sub"
            detail = f"{amount} on {p.name}. Approve it to add it to the commitment with {sub}."
            with_whom = ("Sub", subs.get(kid) or "")
        else:
            detail = f"{amount} on {p.name}. Approve it to send it to {c.signer_name or 'the owner'} for signature."
            with_whom = ("Signer", c.signer_name or "")
        out.append(row("construction_change_order", c.id, person_email=who,
                       person_name=_name(db, ctx, who) if who else "",
                       title=" - ".join(x for x in ("Change Order", c.number or "", c.title or "") if x),
                       detail=detail,
                       created_at=c.modified_at or c.created_at, actions=(a_open("Review"),),
                       link={"view": "ops", "sub": f"project:{p.id}:changes"},
                       facts=(("Job", p.name or ""), ("Amount", amount),
                              ("Schedule Impact", f"{c.schedule_impact_days:+d} days" if c.schedule_impact_days else ""),
                              with_whom, ("Reason", (c.reason or "").replace("_", " ").title()))))
    return out


# ── People: HR packets to verify (hr_packet_docs.py) ─────────────────────────

def _packet_verifier(db: Session, ev, setting, cache: dict) -> str:
    """Who verifies this packet today - hr_packet_docs.resolve_role on the
    verify role, with the parts of event_ctx a verify role reads (the
    company, its role owners, the manager). event_ctx itself also renders
    the Details Form for pay values, too heavy to poll every minute;
    test_approvals_inbox checks both answer the same."""
    import hr_checklists as hc
    import hr_life_events as hle
    import hr_packet_docs as hpd
    d = ev.inputs or {}
    vrole = d.get("verifier_role") or setting.verify_role or "hr"
    eid = ev.entity_id or ""
    if ("entity", eid) not in cache:
        cache[("entity", eid)] = db.query(models.HrEntity).filter(models.HrEntity.id == eid).first() if eid else None
    entity = cache[("entity", eid)]
    if ev.kind in hle.CANDIDATE_KINDS:
        cand = db.query(models.HrCandidate).filter(models.HrCandidate.id == ev.candidate_id).first()
        ctx = hle.hire_ctx(db, cand, d, entity, ev.created_by or "") if cand else {"entity": entity, "owners": {}}
    else:
        if ("owners", eid) not in cache:
            cache[("owners", eid)] = hc.role_owners(db, eid)
        emp = db.query(models.NexusEmployee).filter(models.NexusEmployee.id == ev.employee_id).first()
        ctx = {"entity": entity, "owners": cache[("owners", eid)],
               "manager_email": ((emp.manager_email if emp else "") or "").lower()}
    return hpd.resolve_role(db, vrole, ctx)


def _verify_label(db: Session, role: str) -> str:
    import hr_checklists as hc
    import hr_packet_docs as hpd
    return hpd.ROLE_LABELS.get(role) or hc.role_label(db, role)


@source("hr_packet_verify", "Packets To Verify", "people")
def _hr_packets_to_verify(db: Session, user: dict, ctx: dict) -> list:
    """HR packets (offer, hiring packet, promotion, separation, probation
    letter) generated and waiting for the caller as their verifier - the
    person the packet's Verified By role resolves to today (verify_and_send's
    own rule), never one the caller started when the packet asks for a
    second person. Verifying means checking every document, so Verify And
    Send opens the packet. No pay is shown here."""
    import hr_life_events as hle
    me = _me(user)
    if not me or user.get("external"):
        return []
    E = models.HrLifeEvent
    events = db.query(E).filter(E.status == "review").order_by(E.created_at).all()
    if not events:
        return []
    settings = {s.id: s for s in db.query(models.HrPacketSetting)
                .filter(models.HrPacketSetting.id.in_(sorted({e.setting_id for e in events if e.setting_id}))).all()}
    cache: dict = {}
    out = []
    for ev in events:
        setting = settings.get(ev.setting_id)
        if setting is None or _packet_verifier(db, ev, setting, cache) != me:
            continue
        if setting.verify_distinct and (ev.created_by or "").lower() == me:
            continue
        what = hle.event_title(ev)
        d = ev.inputs or {}
        company = cache.get(("entity", ev.entity_id or ""))
        out.append(row("hr_packet_verify", ev.id, person_email="" if ev.kind in hle.CANDIDATE_KINDS else ev.subject_email or "",
                       person_name=ev.subject_name or "",
                       title=f"Verify {what} - {ev.subject_name or 'Packet'}",
                       detail="Check the documents, then Verify And Send - nothing goes out until you do.",
                       created_at=ev.updated_at or ev.created_at, actions=(a_open("Verify And Send"),),
                       link={"view": "hr", "sub": hle.review_sub(ev)},
                       facts=(("Packet", setting.name or what), ("Person", ev.subject_name or ""),
                              ("Company", company.name if company else ""),
                              ("Role", d.get("job_title") or ""),
                              ("Effective", _us_day(ev.effective_date) if ev.effective_date else ""),
                              ("Started By", _name(db, ctx, ev.created_by) if ev.created_by else ""),
                              ("Verified By", _verify_label(db, d.get("verifier_role") or setting.verify_role or "hr")))))
    return out


# Workflows (Oct 28 2026): an Ask For Approval step's question, with the
# step's own options as buttons. The source lives with the engine
# (workflows/approvals.py) and registers itself on import.
GROUPS.append(("workflows", "Workflows"))
import workflows.approvals  # noqa: E402,F401 - registers the "workflow" source
from number_text import minus



# Performance (Oct 29 2026, performance-simple-design.md): reviews waiting on
# the caller - their own self review or acknowledgement, the reviews they
# write, and, as HR, the ones ready to share (perf_reviews.waiting_on) - and
# goals the caller's direct reports proposed for themselves.

_PERF_REVIEW_WORDS = {
    "self": ("Write Your Self Review", "Three short questions - your manager reads them before writing theirs.", "Write It"),
    "write": ("Write a Review", "Their numbers and goals are on the form beside the questions.", "Write It"),
    "share": ("Review Ready to Share", "Read it, then Share it with them - or send it back to the manager.", "Open"),
    "acknowledge": ("Acknowledge Your Review", "Read your review, add your comments if you wish, and sign to say you received it.", "Read It"),
}


@source("perf_review", "Performance Reviews", "people", acts=True)
def _perf_reviews(db: Session, user: dict, ctx: dict) -> list:
    import perf_reviews as pr
    if user.get("external"):
        return []
    out = []
    for kind, r, c in pr.waiting_on(db, user):
        title, detail, label = _PERF_REVIEW_WORDS[kind]
        due = c.self_due if kind == "self" else c.manager_due if kind == "write" else ""
        mine = kind in ("self", "acknowledge")
        created = r.shared_at if kind == "acknowledge" else r.manager_submitted_at if kind == "share" else r.created_at
        out.append(row("perf_review", f"{r.id}:{kind}", person_email="" if mine else r.employee_email,
                       person_name="" if mine else _name(db, ctx, r.employee_email),
                       title=f"{title} - {c.name}", detail=detail, created_at=created, scope="act" if mine else "decide",
                       actions=(a_open(label),), link={"view": "myhr", "sub": f"performance:review:{r.id}"},
                       due=due, facts=(("Review", c.name), ("Due", _us_day(due) if due else ""))))
    return out


@source("perf_goal", "Goals to Approve", "people")
def _perf_goals(db: Session, user: dict, ctx: dict) -> list:
    """Personal goals a direct report proposed for themselves, waiting on the
    caller's Approve (performance.can_approve_goal - the same rule the
    Approve button and POST /performance/goals/{id}/approve use)."""
    import performance as perf
    if user.get("external"):
        return []
    me = (user.get("email") or "").lower()
    reports = {(e.work_email or "").lower() for e in perf.direct_reports(db, me)}
    if not reports:
        return []
    rows = (db.query(models.PerfGoal).filter(models.PerfGoal.owner_email.in_(sorted(reports)),
                                             models.PerfGoal.level == "personal", models.PerfGoal.archived_at == "",
                                             models.PerfGoal.approved_at == "").all())
    out = []
    for g in rows:
        if not perf.can_approve_goal(db, user, g):
            continue
        due = g.period_end or g.due_on or ""
        out.append(row("perf_goal", g.id, person_email=g.owner_email, person_name=_name(db, ctx, g.owner_email),
                       title=f"Goal to Approve - {g.title}", detail=_short(g.description or ""),
                       created_at=g.created_at, actions=(A_APPROVE, a_open("Open")),
                       link={"view": "myhr", "sub": f"performance:goal:{g.id}"}, due=due,
                       facts=(("Goal", g.title), ("Due", _us_day(due) if due else ""))))
    return out


@source("perf_goal_answer", "Goals Set With You", "people", acts=True)
def _perf_goal_answer(db: Session, user: dict, ctx: dict) -> list:
    """A goal somebody set with the caller, waiting on I'm In or Talk It Over
    (Neil, 12/21/2026 - performance.goals_to_answer)."""
    import performance as perf
    if user.get("external"):
        return []
    out = []
    for g in perf.goals_to_answer(db, user.get("email")):
        due = g.period_end or g.due_on or ""
        by = _name(db, ctx, g.asked_by)
        out.append(row("perf_goal_answer", g.id, title="A Goal Set With You", for_name=by, detail=f"{by}: {_short(g.title)}",
                       created_at=g.updated_at or g.created_at, actions=(a_open("Answer"),), scope="act",
                       link={"view": "myhr", "sub": "performance"}, facts=(("Goal", g.title), ("Due", _us_day(due) if due else ""))))
    return out


# Performance feedback and improvement plans (Neil, Oct 29 2026): asks for
# feedback waiting on the caller (perf_feedback.waiting_feedback), and plans
# waiting on them (perf_plans.waiting_on) - their own to acknowledge, and as
# HR the ones a manager sent to start and active ones past their end date.

@source("perf_feedback", "Feedback Requests", "people", acts=True)
def _perf_feedback(db: Session, user: dict, ctx: dict) -> list:
    import perf_feedback as pf
    if user.get("external"):
        return []
    out = []
    for f in pf.waiting_feedback(db, user):
        about = "themselves" if not f.private else _name(db, ctx, f.subject_email)
        out.append(row("perf_feedback", f.id, person_email=f.subject_email, person_name=_name(db, ctx, f.subject_email),
                       title="Feedback Requested", for_name=_name(db, ctx, f.requested_by),
                       detail=f"{_name(db, ctx, f.requested_by)} asked for your feedback about {about}.",
                       created_at=f.requested_at, actions=(a_open("Answer"),), scope="act",
                       link={"view": "myhr", "sub": f"performance:feedback:{f.id}"},
                       facts=(("Asked By", _name(db, ctx, f.requested_by)), ("Note", f.note or ""))))
    return out


_PERF_PLAN_WORDS = {
    "acknowledge": ("Acknowledge Your Improvement Plan", "Read the plan your manager and HR set up, and acknowledge it.", "Read It"),
    "start": ("Improvement Plan to Start", "A manager sent this plan to HR. Read it, then Start it with the employee.", "Review"),
    "close": ("Improvement Plan Past Its End", "The end date has passed. Close it with an outcome, or extend it.", "Review"),
}


@source("perf_plan", "Improvement Plans", "people", acts=True)
def _perf_plans(db: Session, user: dict, ctx: dict) -> list:
    import perf_plans as pp
    if user.get("external"):
        return []
    out = []
    for kind, p in pp.waiting_on(db, user):
        title, detail, label = _PERF_PLAN_WORDS[kind]
        mine = kind == "acknowledge"
        out.append(row("perf_plan", f"{p.id}:{kind}", person_email="" if mine else p.employee_email,
                       person_name="" if mine else _name(db, ctx, p.employee_email), title=title, detail=detail,
                       created_at=p.started_at if kind == "acknowledge" else p.updated_at, scope="act" if mine else "decide",
                       actions=(a_open(label),), link={"view": "myhr", "sub": f"performance:plan:{p.id}"},
                       due=p.end_on if kind == "close" else "",
                       facts=(("Plan", p.title or ""), ("Ends", _us_day(p.end_on) if p.end_on else ""))))
    return out


# ── Yours to do, counted outside this registry until 12/05/2026 ──────────────
# One Record Reference, round two (Neil, 12/05/2026): a schedule to confirm, a
# weather call to acknowledge and an announcement to acknowledge each had a
# count of its own in routers/action_counts.py and were in no list. They are
# sources now - the module's own rule, the module's own one-click route - so
# the badge, Dashboard > Approvals, My Work and the briefing say the same.
# (An HR checklist step is already a task, so My Work has it as one.)

A_CONFIRM = {"key": "confirm", "label": "Confirm", "tone": "primary", "note": "none"}
A_ACKNOWLEDGE = {"key": "acknowledge", "label": "Acknowledge", "tone": "primary", "note": "none"}


@source("schedule_confirm", "Schedules To Confirm", "shifts", acts=True)
def _schedules_to_confirm(db: Session, user: dict, ctx: dict) -> list:
    """Shared schedules still waiting on the caller's "I have seen it"
    (shift_confirm.my_unconfirmed - the card on Workday > My Shifts)."""
    import shift_confirm
    out = []
    for p in shift_confirm.my_unconfirmed(db, _me(user)):
        span = _span(p["start"], p["end"])
        n = int(p.get("changes") or 0)
        out.append(row("schedule_confirm", p["publishId"], person_email=p.get("by") or "", person_name=p.get("byName") or "",
                       title=f"Confirm Your Schedule - {span}",
                       detail=f"{_plural(n, 'shift')} of yours changed." if n else "",
                       created_at=p.get("at"), actions=(A_CONFIRM, a_open("Open My Shifts")), scope="act",
                       link={"view": "myhr", "sub": "overview"}, due=p.get("start") or "",
                       facts=(("Schedule", span), ("Shared By", p.get("byName") or ""),
                              ("Your Shifts Changed", str(n) if n else ""))))
    return out


@source("weather_ack", "Weather Calls", "shifts", acts=True)
def _weather_calls_to_acknowledge(db: Session, user: dict, ctx: dict) -> list:
    """Weather calls on the caller's days that still want an acknowledgment
    (routers/weather_call.my_calls - the button on My Shifts)."""
    from routers.weather_call import my_calls
    out = []
    for c in my_calls(user=user, db=db)["calls"]:
        if c.get("ackAt"):
            continue
        day = _us_day(c.get("date") or "")
        out.append(row("weather_ack", c["id"], title=f"{c.get('headline') or 'Weather Call'} - {day}",
                       detail=_short(c.get("reason") or ""), created_at=c.get("decidedAt"),
                       actions=(A_ACKNOWLEDGE, a_open("Open My Shifts")), scope="act",
                       link={"view": "myhr", "sub": "overview"}, due=c.get("date") or "",
                       facts=(("Day", day), ("Team", c.get("groupName") or ""), ("Reason", c.get("reason") or ""))))
    return out


@source("announcement_ack", "Announcements To Acknowledge", "people", acts=True)
def _announcements_to_acknowledge(db: Session, user: dict, ctx: dict) -> list:
    """Announcements that ask for an acknowledgment the caller has not given
    (routers/announcements.list_announcements - the list's own reach rule)."""
    from routers.announcements import list_announcements
    out = []
    for a in list_announcements(user=user, db=db):
        if not a.get("requires_ack") or a.get("acknowledged_at"):
            continue
        out.append(row("announcement_ack", a["id"], person_email=a.get("author_email") or "",
                       person_name=a.get("author_name") or "", title=a.get("title") or "Announcement",
                       detail=_short(_text(a.get("body") or "")), created_at=a.get("created_at"),
                       actions=(A_ACKNOWLEDGE, a_open("Open")), scope="act", link={"view": "dashboard"},
                       facts=(("From", a.get("author_name") or ""), ("Posted", _us_day(a.get("created_at") or "")),
                              ("Announcement", _text(a.get("body") or "")))))
    return out


# ── In neither list until 12/05/2026 ─────────────────────────────────────────

@source("interview", "Interviews To Give", "hiring", acts=True)
def _interviews_to_give(db: Session, user: dict, ctx: dict) -> list:
    """Interviews the caller is giving - named on the interview, or its
    organizer when nobody is - that are today, tomorrow, or past and never
    ended (routers/hr_interviews: scheduled | live). One further out is on
    the calendar, not waiting on anyone yet. Opens where the hiring bell
    would (routers.hr.hiring_bell_action)."""
    from routers.hr import hiring_bell_action
    me = _me(user)
    if not me or user.get("external"):
        return []
    I, C = models.HrInterview, models.HrCandidate
    horizon = (datetime.now(timezone.utc) + timedelta(days=2)).date().isoformat()
    rows = [iv for iv in db.query(I).filter(I.status.in_(("scheduled", "live")), I.at != "", I.at < horizon).all()
            if me in {(e or "").lower() for e in (iv.interviewer_emails or [])}
            or (not (iv.interviewer_emails or []) and (iv.organizer_email or "").lower() == me)]
    if not rows:
        return []
    cands = {c.id: c for c in db.query(C).filter(C.id.in_(sorted({iv.candidate_id for iv in rows}))).all()}
    out = []
    for iv in rows:
        c = cands.get(iv.candidate_id)
        if c is None or (c.stage or "") in ("hired", "rejected"):      # nobody left to interview, as the bell's check
            continue
        name = f"{c.first_name or ''} {c.last_name or ''}".strip() or "Candidate"
        day = _us_day(iv.at)
        out.append(row("interview", iv.id, person_name=name, title=f"Interview {name} - {day}",
                       detail=" - ".join(x for x in (iv.template_name or "", f"{iv.duration_min or 45} minutes") if x),
                       created_at=iv.created_at or iv.at, due=iv.at[:10], actions=(a_open("Open Interview"),), scope="act",
                       link=hiring_bell_action(db, me, c),
                       facts=(("Candidate", name), ("Day", day), ("Questions", iv.template_name or ""),
                              ("Organized By", _name(db, ctx, iv.organizer_email) if iv.organizer_email else ""))))
    return out


@source("vendor_paper", "Sub Papers", "work", acts=True)
def _vendor_papers(db: Session, user: dict, ctx: dict) -> list:
    """A subcontractor's insurance, workers comp or license that has expired
    or expires within 30 days, for the people the expiry bell goes to - the
    managers of the active jobs the sub is on (vendor_compliance.expiry_tick,
    construction_notify.reviewers). The words are vendor_compliance.state's,
    the one rule; one row per sub."""
    import construction_notify
    import vendor_compliance as vc
    from construction_field import _zone
    me = _me(user)
    if not me:
        return []
    P = models.ConstructionProject
    jobs = {p.id: p for p in db.query(P).filter(P.deleted_at == "", P.status == "active").all()}
    mine: dict = {}
    for lk in vc.live_subs(db, list(jobs)):
        p = jobs[lk.project_id]
        if me in {(e or "").lower() for e in construction_notify.reviewers(db, p)}:
            mine.setdefault(lk.ref_id, []).append(p)
    if not mine:
        return []
    papers = {r.vendor_id: r for r in db.query(models.VendorCompliance)
              .filter(models.VendorCompliance.vendor_id.in_(sorted(mine))).all()}
    out = []
    for vid, on_jobs in sorted(mine.items()):
        paper = papers.get(vid)
        if paper is None:
            continue                  # nothing on file is the Subs tab's own line, never a daily to-do
        today = datetime.now(timezone.utc).astimezone(_zone(db, on_jobs[0])).date()
        state, issues = vc.state(paper, today)
        if state not in ("expired", "expiring"):
            continue
        name = paper.vendor_name or vid
        dates = sorted(d for d in ((getattr(paper, f, "") or "") for f in vc.FIELDS) if d)
        out.append(row("vendor_paper", vid, person_name=name,
                       title=f"{name} - {'Papers Expired' if state == 'expired' else 'Papers Expiring'}",
                       detail=" ".join(issues), created_at=paper.updated_at or "", due=dates[0] if dates else "",
                       actions=(a_open("Open Subs"),), scope="act",
                       link={"view": "ops", "sub": f"project:{on_jobs[0].id}:subs"},
                       facts=(("Subcontractor", name), ("On", ", ".join(sorted(p.name or "" for p in on_jobs))),
                              ("Papers", " ".join(issues)))))
    return out


# Corrective Action (Neil, 12/07/2026, hr_incidents.py): an incident report
# waiting on HR's review, a suspension or termination waiting on a Super
# Administrator, and - the deliverer's own - a notice to issue, a signature or
# refusal to record and a follow-up that has come due. The words and the rule
# are hr_incidents._waits_on, the case list's own.

def _incident_kw(r: dict, why: str) -> dict:
    emp = r.get("employee") or {}
    title = {"Review": "Incident to Review", "Approve": "Corrective Action to Approve",
             "Issue the notice": "Issue a Corrective Action", "Record the signature": "Record the Signature",
             "Record the refusal": "Notice Not Signed", "Record the follow-up": "Follow-Up Due",
             "Finish and send to HR": "Finish Your Incident Report"}.get(why, why)
    return dict(person_email=emp.get("email", ""), person_name=emp.get("name", ""),
                title=f"{title} - {r.get('itemLabel') or 'Incident'}", detail=r["state"]["text"],
                created_at=r.get("updatedAt") or "", actions=(a_open(why),),
                link={"view": "hr", "sub": f"hr-incidents:{r['id']}"},
                due=r.get("followUpDate") if why == "Record the follow-up" else "",
                facts=(("Case", r.get("caseNo")), ("Incident Date", _us_day(r.get("incidentDate") or "")),
                       ("Reported By", r.get("reportedByName")), ("Where It Stands", r["state"]["text"])))


@source("hr_incident", "Incidents to Review", "people")
def _hr_incidents(db: Session, user: dict, ctx: dict) -> list:
    import hr_incidents
    if user.get("external"):
        return []
    return [row("hr_incident", r["id"], **_incident_kw(r, why))
            for r, why in hr_incidents.waiting_for(db, user) if why in ("Review", "Approve")]


@source("hr_incident_step", "Corrective Action Steps", "people", acts=True)
def _hr_incident_steps(db: Session, user: dict, ctx: dict) -> list:
    import hr_incidents
    if user.get("external"):
        return []
    return [row("hr_incident_step", r["id"], scope="act", **_incident_kw(r, why))
            for r, why in hr_incidents.waiting_for(db, user) if why not in ("Review", "Approve")]
