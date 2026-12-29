"""What a person closed on each day, for People > Work Logs (Neil, 12/27/2026:
"on top of their standard message show the tasks and tickets closed on that
day ... simply and in a good summary").

One read for a range of days:
  - a TASK is the person's when THEY ticked it (the task's own "completed"
    activity row, the rule Performance uses for a team's task - never every
    assignee), on the day it was on THEIR clock, and only while it is still
    completed;
  - a TICKET is theirs when they are its assignee and it is resolved or
    closed, on the day it was resolved.
A thing is NAMED only where the reader could open it in its own module (the
task walls, the ticket list's own scope); the rest are counted. An Ask HR
ticket is never here: the confidential hook hides it from this query.
"""
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from sqlalchemy import func

import models

NAMED_A_DAY = 40   # a day's names; the count says the rest


def _day(stamp: str, tz: str) -> str:
    raw = (stamp or "").strip()
    if len(raw) <= 10:
        return raw[:10]
    try:
        at = datetime.fromisoformat(raw.replace("Z", "+00:00"))
        if at.tzinfo is None:
            at = at.replace(tzinfo=timezone.utc)
        return at.astimezone(ZoneInfo(tz or "America/Los_Angeles")).date().isoformat()
    except (ValueError, KeyError):
        return raw[:10]


def closed_by_day(db, user: dict, email: str, start: str, end: str) -> dict:
    """{YYYY-MM-DD: {tasks: [{id, code, title}], taskCount, tickets: [{id, code, subject}], ticketCount}}"""
    from item_due import zone_for
    from routers.tasks import _openable_tasks
    from routers.tickets import ListScope

    email = (email or "").strip().lower()
    if not email or not start or not end:
        return {}
    tz = zone_for(db, email)
    # A local day can begin or end on the next UTC date: read a day either side.
    lo = (datetime.strptime(start, "%Y-%m-%d") - timedelta(days=1)).strftime("%Y-%m-%d")
    hi = (datetime.strptime(end, "%Y-%m-%d") + timedelta(days=2)).strftime("%Y-%m-%d")
    out = {}

    def slot(day):
        return out.setdefault(day, {"tasks": [], "taskCount": 0, "tickets": [], "ticketCount": 0})

    A, T = models.TaskActivity, models.Task
    ticks = (db.query(A.entity_id, A.at)
             .filter(A.entity_kind == "task", A.type == "completed", func.lower(A.actor_email) == email,
                     A.at >= lo, A.at < hi).order_by(A.at).all())
    last = {tid: at for tid, at in ticks}          # reopened and ticked again: the last time counts
    if last:
        rows = db.query(T).filter(T.id.in_(list(last)), T.completed.is_(True), func.coalesce(T.deleted_at, "") == "").all()
        may = {t.id for t in _openable_tasks(db, user, rows)}
        for t in sorted(rows, key=lambda t: last[t.id]):
            day = _day(last[t.id], tz)
            if not (start <= day <= end):
                continue
            s = slot(day)
            s["taskCount"] += 1
            if t.id in may and len(s["tasks"]) < NAMED_A_DAY:
                s["tasks"].append({"id": t.id, "code": t.code or "", "title": t.title or ""})

    K = models.TaskTicket
    scope = ListScope(db, user)
    tix = (db.query(K).filter(func.lower(func.coalesce(K.assignee_email, "")) == email,
                              K.status.in_(("resolved", "closed")), K.resolved_at >= lo, K.resolved_at < hi)
           .order_by(K.resolved_at).all())
    for k in tix:
        day = _day(k.resolved_at, tz)
        if not (start <= day <= end):
            continue
        s = slot(day)
        s["ticketCount"] += 1
        if scope.admits(k) and len(s["tickets"]) < NAMED_A_DAY:
            s["tickets"].append({"id": k.id, "code": k.code or "", "subject": k.subject or ""})
    return out
