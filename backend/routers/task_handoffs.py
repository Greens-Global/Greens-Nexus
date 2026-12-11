"""Tasks > Recently Assigned (Neil, 12/11/2026): the tasks I handed to someone
else lately, and whether they have picked them up.

Waiting On Others answers "what that I own is still with someone"; this
answers "what did I just hand out, and has anyone moved on it" - so it counts
an assignment on a task I do not own, keeps a task that is already done, and
says whether the person has done anything with it since.

A handoff is MY OWN action, read from the activity log:
- a task I created with someone other than me on it - never a recurring
  task's next occurrence (the schedule makes it, nobody hands it over) and
  never a row with no "created" entry of mine (carried subtasks);
- an assignee change I made whose recorded change (field history) shows
  someone other than me ADDED. A change with no recorded change cannot say
  who was added, so it does not count (the rule My Day's Recently Assigned
  reads the other way round).

One row a task: everyone I gave it to in the window and did not take off
again myself, at my latest handoff - three statements in all.
The answer carries ids, emails and times only - the screen joins them with
the tasks it already holds, so a task the caller can no longer open simply is
not shown.
"""
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import func, or_
from sqlalchemy.orm import Session

import models
from auth import get_current_user, module_owner_acts_as, require_any_module_grant
from database import get_db
from routers.task_util import task_assignees

# The Tasks router's own gate, as My Day has it.
router = APIRouter(prefix="/tasks/handoffs", tags=["Tasks"],
                   dependencies=[Depends(get_current_user), Depends(require_any_module_grant("tasks", "tickets")),
                                 Depends(module_owner_acts_as("tasks", 3))])

MAX_DAYS = 14          # the furthest back a caller may ask
OCCURRENCE = "recurring occurrence generated"
_CHUNK = 500


def _since(raw: str) -> str:
    """The window's start as a UTC ISO string, clamped to MAX_DAYS."""
    try:
        at = datetime.fromisoformat((raw or "").strip().replace("Z", "+00:00"))
    except ValueError:
        raise HTTPException(400, "since must be a date and time")
    if at.tzinfo is None:
        at = at.replace(tzinfo=timezone.utc)
    floor = datetime.now(timezone.utc) - timedelta(days=MAX_DAYS)
    return max(at.astimezone(timezone.utc), floor).isoformat()


def _emails(v) -> set:
    return {str(e).strip().lower() for e in (v or []) if str(e or "").strip()}


def recent(db: Session, me: str, since: str) -> list[dict]:
    """My handoffs since `since`, newest first."""
    me = (me or "").lower()
    A, T = models.TaskActivity, models.Task
    mine_changes = (db.query(A.entity_id, A.at, A.field_change)
                    .filter(A.entity_kind == "task", A.type == "assignee_changed",
                            A.at >= since, func.lower(A.actor_email) == me).all())
    changed_ids = sorted({r.entity_id for r in mine_changes})
    created_by_me = (func.lower(T.created_by) == me) & (T.created_at >= since)
    cond = or_(created_by_me, T.id.in_(changed_ids)) if changed_ids else created_by_me
    tasks = {t.id: t for t in db.query(T).filter(cond, T.type != "section").all()}
    if not tasks:
        return []

    events: dict = {}   # task id -> its activity since `since`, oldest first
    ids = list(tasks)
    for i in range(0, len(ids), _CHUNK):
        for a in (db.query(A.entity_id, A.type, A.actor_email, A.at, A.detail, A.field_change)
                  .filter(A.entity_kind == "task", A.at >= since, A.entity_id.in_(ids[i:i + _CHUNK])).all()):
            events.setdefault(a.entity_id, []).append(a)
    for rows in events.values():
        rows.sort(key=lambda a: a.at or "")

    # Per task, what I gave and took back, in order: a picker writes one row
    # per click (add Ana, add Ben, take Cal off within seconds), so the people
    # I handed it to are everyone I added that I did not take off again - a
    # handoff I undid is no handoff.
    given: dict = {}   # task id -> {"at", "how", "people"}

    for tid, t in tasks.items():
        if (t.created_by or "").lower() != me or (t.created_at or "") < since:
            continue
        rows = events.get(tid, [])
        made = [a for a in rows if a.type == "created"]
        if not made or any(OCCURRENCE in (a.detail or "") for a in made):
            continue
        if not any((a.actor_email or "").lower() == me for a in made):
            continue
        # Who was on it when it was made: the first recorded reassignment's
        # "from", else who is on it now (nobody has moved it since).
        first = next((a for a in rows if a.type == "assignee_changed" and isinstance(a.field_change, dict)), None)
        people = _emails(first.field_change.get("from")) if first is not None else set(task_assignees(t))
        given[tid] = {"at": t.created_at or "", "how": "created", "people": people - {me}}

    for r in sorted(mine_changes, key=lambda r: r.at or ""):
        if r.entity_id not in tasks or not isinstance(r.field_change, dict):
            continue
        frm, to = _emails(r.field_change.get("from")), _emails(r.field_change.get("to"))
        added, removed = to - frm - {me}, frm - to
        g = given.setdefault(r.entity_id, {"at": "", "how": "assigned", "people": set()})
        g["people"] = (g["people"] - removed) | added
        if added:
            g["at"] = r.at or ""

    best = {tid: (g["at"], g["how"], sorted(g["people"])) for tid, g in given.items() if g["people"] and g["at"]}

    out = []
    for tid, (at, how, people) in best.items():
        heard = next((a for a in events.get(tid, [])
                      if (a.at or "") > at and (a.actor_email or "").lower() in people), None)
        out.append({
            "taskId": tid, "at": at, "how": how, "to": people,
            "heardAt": heard.at if heard is not None else "",
            "heardBy": (heard.actor_email or "").lower() if heard is not None else "",
        })
    out.sort(key=lambda r: r["at"], reverse=True)
    return out


@router.get("/recent")
def recently_assigned(since: str = Query(...), user: dict = Depends(get_current_user),
                      db: Session = Depends(get_db)):
    """The tasks the caller handed to someone else since `since` (at most
    MAX_DAYS back): `{items: [{taskId, at, how, to, heardAt, heardBy}]}`."""
    return {"items": recent(db, user["email"], _since(since))}
