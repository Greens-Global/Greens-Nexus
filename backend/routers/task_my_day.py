"""Tasks > My Day (Neil, Oct 22 2026) - Microsoft Planner / To Do's "My Day".

A short, personal "what I'm doing today" list. Each day it starts with the
tasks assigned to the person that are due that day, plus anything they add.
It empties at midnight in THEIR local time: the picks do not carry over, and
the tasks themselves are never changed by any of this. Nobody else sees it.

Left From Last Time (Neil, 11/13/2026): the reset stays - nothing moves to a
new day by itself - but the picks the person made on the last day they
planned that are STILL OPEN are offered once ("3 still open from 11/12/2026 -
Add to Today / Not Today"). They ride in the document as
    "prev": {"day": "YYYY-MM-DD", "added": [task id, ...]}
from the first write of a new day until the person answers (POST /carry),
and are dropped unanswered after CARRY_DAYS. A due-yesterday task they never
picked is not part of it: it is already under Suggestions > Overdue.

Storage: one JSON document on the person's own task_table_prefs row
(models.TaskTablePref.my_day), never a table of its own -
    {"day": "YYYY-MM-DD", "added": [task id, ...], "dismissed": [task id, ...],
     "order": [task id, ...]}
Membership and order are kept apart:
- `added` is the person's PICKS - only what they put on the list themselves.
- The list's other members are worked out on every read: the person's tasks
  due that day ("due-today tasks"), less `dismissed` (the ones they took off
  today). A due-today task is never stored as a pick, so it leaves the list
  by itself when it is reassigned or its date moves.
- `order` is only for sorting. A reorder writes it and nothing else; the ids
  it names come first, in that order, and everything it does not name follows
  (picks newest first, then due-today tasks by priority).
The day is the person's local date, sent by the browser (tasks/lib.js
todayISO) and accepted only within a day of the server's UTC date. With no
usable date, and under Act As (the browser's date is the ACTOR's), it is the
day where the person works (item_due.zone_for). A stored day that is not the
requested one reads as an empty list: the reset is lazy, no job runs at
midnight. A list dated later than the person's own today (they flew west) is
read as today's, never a reason to lock today out (see _state).

Sight: the list only ever shows tasks the caller can see right now - the same
company wall (wall_tasks) and per-task rule (task_visible_to) every list and
the drawer apply - on read AND on add. Adding a task you can see but are not
assigned is fine (it is your list); a task that is deleted, restricted away
from you or walled off later simply drops out, silently.

Writes are one operation each (add / remove / reorder) applied to the row as
it stands under a row lock, so two tabs never lose each other's change.
"""
import re
from datetime import date, datetime, timedelta, timezone

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel
from sqlalchemy import String, cast, func, or_
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

import item_due
import models
from auth import company_scope, get_current_user, module_owner_acts_as, require_any_module_grant
from database import get_db
from routers.task_util import (
    _emp_company_map, gen_id, is_manager, now_iso, task_assignees, task_company, task_is_visible,
    task_visible_to, visible_project_ids, ParentSight, MAX_SUBTASK_DEPTH,
)

# The Tasks router's own gate: the same three dependencies, so My Day is
# reachable by exactly the people who can reach the task list.
router = APIRouter(prefix="/tasks/my-day", tags=["Tasks"],
                   dependencies=[Depends(get_current_user), Depends(require_any_module_grant("tasks", "tickets")),
                                 Depends(module_owner_acts_as("tasks", 3))])

MAX_ADDED = 200        # a day's picks - far above any real day
MAX_DISMISSED = 400
MAX_ORDER = 600        # ids a reorder may name (picks + due-today tasks)
CARRY_DAYS = 14        # how long last time's open picks stay on offer
CARRY_CAP = 50         # rows the offer lists
SUGGEST_CAP = 10       # per suggestion group
RECENT_DAYS = 7        # "Recently Assigned"
GROUPS = ("overdue", "dueTomorrow", "inProgress", "recentlyAssigned")
_PRIORITY_RANK = {"urgent": 0, "high": 1, "medium": 2, "low": 3}
_DAY = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def own_today(db: Session, email: str) -> str:
    """Today's date where this person works, YYYY-MM-DD."""
    return item_due.local_today(item_due.zone_for(db, email)).isoformat()


def day_for(db: Session, email: str) -> str:
    """The day to use when no browser of theirs says it: their own today, or
    the later day their own browser already started a list on - the zone on
    file may be behind the one they are in."""
    own = own_today(db, email)
    row = _row(db, email)
    raw = row.my_day if row is not None and isinstance(row.my_day, dict) else {}
    return max(own, str(raw.get("day") or ""))


def _check_day(db: Session, user: dict, day) -> str:
    """The person's local date, as their browser says it: YYYY-MM-DD, within a
    day of the server's UTC date - every time zone's today is one of those
    three days. Anything else, and every request under Act As, is worked out
    here (day_for)."""
    s = (day or "").strip()
    if not user.get("acting_as") and _DAY.match(s):
        try:
            if abs((date.fromisoformat(s) - datetime.now(timezone.utc).date()).days) <= 1:
                return s
        except ValueError:
            pass
    return day_for(db, user["email"].lower())


def _ids(raw, cap: int) -> list[str]:
    out, seen = [], set()
    for v in raw if isinstance(raw, list) else []:
        s = str(v or "").strip()
        if s and len(s) <= 64 and s not in seen:
            seen.add(s)
            out.append(s)
    return out[:cap]


def _prev(raw: dict, day: str) -> dict | None:
    """Last time's picks, still on offer for `day`: the document itself while
    it is an earlier day's with picks, else the `prev` it kept when it began
    (a day with no picks of its own never uses up an unanswered offer). None
    when there is none, it has no picks, or it is older than CARRY_DAYS."""
    stored = str(raw.get("day") or "")
    picks = _ids(raw.get("added"), MAX_ADDED)
    if stored and _DAY.match(stored) and stored < day and picks:
        cand = {"day": stored, "added": picks}
    elif stored <= day and isinstance(raw.get("prev"), dict):
        cand = {"day": str(raw["prev"].get("day") or ""), "added": _ids(raw["prev"].get("added"), MAX_ADDED)}
    else:
        return None
    if not cand["added"] or not _DAY.match(cand["day"]) or cand["day"] >= day:
        return None
    try:
        if (date.fromisoformat(day) - date.fromisoformat(cand["day"])).days > CARRY_DAYS:
            return None
    except ValueError:
        return None
    return cand


def _dated_ahead(db: Session, email: str, raw: dict, day: str) -> bool:
    """The stored list is later than `day` AND than the person's own today -
    not a stale tab, but a list started on tomorrow's date."""
    stored = str(raw.get("day") or "")
    return stored > day and stored > own_today(db, email)


def _state(db: Session, email: str, row, day: str) -> dict:
    """Today's list from the row. Another day's document is an empty list -
    its picks are only kept aside as `prev` (see _prev). One dated ahead is
    today's list under the wrong date: its picks, with those today already
    had (they sit in its `prev`) after them."""
    raw = row.my_day if row is not None and isinstance(row.my_day, dict) else {}
    if _dated_ahead(db, email, raw, day):
        had = raw["prev"] if isinstance(raw.get("prev"), dict) else {}
        same = _ids(had.get("added"), MAX_ADDED) if had.get("day") == day else []
        raw = {**raw, "day": day, "added": _ids(_ids(raw.get("added"), MAX_ADDED) + same, MAX_ADDED)}
    prev = _prev(raw, day)
    if raw.get("day") != day:
        return {"day": day, "added": [], "dismissed": [], "order": [], "prev": prev}
    return {"day": day, "added": _ids(raw.get("added"), MAX_ADDED),
            "dismissed": _ids(raw.get("dismissed"), MAX_DISMISSED),
            "order": _ids(raw.get("order"), MAX_ORDER), "prev": prev}


def _row(db: Session, email: str, lock: bool = False):
    q = db.query(models.TaskTablePref).filter(models.TaskTablePref.owner_email == email)
    if lock:
        # populate_existing: a row this session already holds is re-read
        # under the lock, never trusted from before it.
        q = q.with_for_update().populate_existing()
    return q.first()


def _locked_row(db: Session, email: str):
    """The caller's prefs row, locked for this transaction - created when they
    have none. Two first writes racing on the unique owner_email: the loser
    rolls back and takes the winner's row."""
    row = _row(db, email, lock=True)
    if row is not None:
        return row
    now = now_iso()
    db.add(models.TaskTablePref(id=gen_id(), owner_email=email, prefs={}, created_at=now, updated_at=now))
    try:
        db.flush()
    except IntegrityError:
        db.rollback()
    row = _row(db, email, lock=True)
    if row is None:   # pragma: no cover - the insert above either stood or lost to one that did
        raise HTTPException(409, "Please try again")
    return row


def _save(db: Session, row, state: dict) -> None:
    # Callers build their answer BEFORE this: the commit expires every row the
    # session holds, and reading them afterwards would reload them one by one.
    doc = {"day": state["day"], "added": state["added"][:MAX_ADDED],
           "dismissed": state["dismissed"][-MAX_DISMISSED:],
           "order": state["order"][:MAX_ORDER]}
    if state.get("prev"):   # last time's picks, until the person answers the offer
        doc["prev"] = {"day": state["prev"]["day"], "added": state["prev"]["added"][:MAX_ADDED]}
    row.my_day = doc   # reassigned, never mutated
    row.updated_at = now_iso()
    db.commit()


def _today_state_for_write(db: Session, email: str, row, day: str) -> dict:
    """The stored list for `day`, refusing a write from a tab still on
    yesterday once another tab has started today - it would wipe today's
    list. The browser reloads on 409."""
    raw = row.my_day if isinstance(row.my_day, dict) else {}
    if str(raw.get("day") or "") > day and not _dated_ahead(db, email, raw, day):
        raise HTTPException(409, "Your day has already moved on. Reload My Day.")
    return _state(db, email, row, day)


def _due(t) -> str:
    return (t.due_on or "")[:10]


def _mine_filter(me: str):
    """SQL half of "assigned to me" - task_assignees confirms each row."""
    return or_(func.lower(models.Task.assignee_email) == me,
               func.lower(cast(models.Task.assignee_emails, String)).like(f'%"{me}"%'))


class _Sight:
    """Who-can-see-what for ONE request, each part worked out at most once
    and shared by every check the request makes: the company scope and the
    employee -> company map (the wall, as wall_tasks applies it), and the
    caller's visible projects (task_visible_to) - built only for a row the
    cheap checks (manager, org task, owner / creator / assignee / follower)
    do not settle."""
    def __init__(self, db: Session, user: dict):
        self.db, self.user = db, user
        self.scope = company_scope(user, db)
        self.manager = is_manager(user)
        self._emp = None
        self._visible = None
        # Private parents for a private subtask's sight (task_util.ParentSight),
        # primed in one batch with the rows _gather read.
        self.parents = ParentSight(db, user=user)

    def walled_in(self, t) -> bool:
        if self.scope is None:
            return True
        if self._emp is None:
            self._emp = _emp_company_map(self.db)
        return task_company(t, self._emp) in self.scope

    def __call__(self, t) -> bool:
        if t is None or t.deleted_at or not self.walled_in(t):
            return False
        if self.manager or task_is_visible(t, self.user, set()):
            return True
        if self._visible is None:
            self._visible = visible_project_ids(self.db, self.user)
        return task_visible_to(self.db, self.user, t, self._visible, self.parents)


def _gather(db: Session, sight: _Sight, me: str, day: str, added: list) -> dict:
    """Every row today's list and its suggestions can draw on, in a constant
    number of queries: my work (open, or due today - a finished due-today task
    stays for the day) and the picks; `seen` = the ones the caller may see."""
    mine = [t for t in (db.query(models.Task)
                        .filter(_mine_filter(me),
                                or_(models.Task.completed == False,  # noqa: E712
                                    models.Task.due_on.like(f"{day}%")))
                        .all())
            if me in task_assignees(t)]
    by_id = {t.id: t for t in mine}
    want = [i for i in added if i not in by_id]
    if want:
        # Live rows only - the default query leaves the bin out.
        for t in db.query(models.Task).filter(models.Task.id.in_(want)).all():
            by_id[t.id] = t
    sight.parents.prime(by_id.values())
    return {"mine": mine, "by_id": by_id, "seen": {i for i, t in by_id.items() if sight(t)}}


def _list_ids(state: dict, g: dict) -> list[str]:
    """Today's list, in display order (see the module docstring)."""
    day, seen = state["day"], g["seen"]
    dismissed = set(state["dismissed"])
    picks = [i for i in state["added"] if i in seen]
    pick_set = set(picks)
    auto = sorted((t for t in g["mine"]
                   if t.id in seen and _due(t) == day and t.id not in dismissed and t.id not in pick_set),
                  key=lambda t: (_PRIORITY_RANK.get(t.priority or "medium", 2), (t.title or "").lower()))
    base = picks + [t.id for t in auto]
    on = set(base)
    first = [i for i in state["order"] if i in on]
    first_set = set(first)
    return first + [i for i in base if i not in first_set]


def _want(state: dict) -> list:
    """The ids _gather must read: today's picks and last time's."""
    return state["added"] + ((state.get("prev") or {}).get("added") or [])


def _carry_ids(state: dict, g: dict, in_list: set) -> list[str]:
    """Last time's picks that are still open, still visible to the caller and
    not on today's list already (nor taken off it today)."""
    prev = state.get("prev")
    if not prev:
        return []
    dismissed = set(state["dismissed"])
    out = []
    for i in prev["added"]:
        t = g["by_id"].get(i)
        if t is None or i not in g["seen"] or t.completed or i in in_list or i in dismissed:
            continue
        out.append(i)
    return out


def _payload(db: Session, me: str, state: dict, g: dict) -> dict:
    """Today's list and the suggestions, from what _gather read."""
    from routers.tasks import task_to_dict   # the list views' own shape
    day = state["day"]
    tomorrow = (date.fromisoformat(day) + timedelta(days=1)).isoformat()
    shown = _list_ids(state, g)
    in_list = set(shown)
    seen = g["seen"]

    # Suggestions: my open work outside today's list, each task in one group.
    open_mine = [t for t in g["mine"] if not t.completed and t.id in seen and t.id not in in_list]
    recent = _recently_assigned(db, me, open_mine)
    pools = {
        "overdue": sorted((t for t in open_mine if _due(t) and _due(t) < day),
                          key=lambda t: (_due(t), _PRIORITY_RANK.get(t.priority or "medium", 2))),
        "dueTomorrow": sorted((t for t in open_mine if _due(t) == tomorrow),
                              key=lambda t: (_PRIORITY_RANK.get(t.priority or "medium", 2), (t.title or "").lower())),
        "inProgress": sorted((t for t in open_mine if (t.status or "") == "in_progress"),
                             key=lambda t: t.modified_at or "", reverse=True),
        "recentlyAssigned": sorted((t for t in open_mine if t.id in recent),
                                   key=lambda t: recent[t.id], reverse=True),
    }
    taken: set = set()
    suggestions = []
    for key in GROUPS:
        rows = []
        for t in pools[key]:
            if t.id in taken:
                continue
            taken.add(t.id)
            rows.append(task_to_dict(t))
            if len(rows) >= SUGGEST_CAP:
                break
        suggestions.append({"key": key, "tasks": rows})

    return {
        "day": day,
        "tasks": [task_to_dict(g["by_id"][i]) for i in shown],
        "addedIds": [i for i in state["added"] if i in seen],
        "dismissedIds": sorted(state["dismissed"]),
        "orderIds": [i for i in state["order"] if i in in_list],
        "suggestions": suggestions,
        # Last time's open picks, offered once (None = nothing to offer).
        "carryOver": _carry_payload(state, g, in_list, task_to_dict),
    }


def _carry_payload(state: dict, g: dict, in_list: set, to_dict) -> dict | None:
    ids = _carry_ids(state, g, in_list)
    if not ids:
        return None
    return {"day": state["prev"]["day"], "count": len(ids),
            "tasks": [to_dict(g["by_id"][i]) for i in ids[:CARRY_CAP]]}


def _is_occurrence(t) -> bool:
    """A recurring task's occurrence: made by the schedule, not handed to me."""
    rec = t.recurrence if isinstance(t.recurrence, dict) else None
    return bool(rec) or (t.status or "") == "recurring"


def _under_an_occurrence(db: Session, rows: list) -> set:
    """The ids in `rows` that sit, at any depth, under a repeating task made
    at the same moment: the subtasks its next occurrence brought along
    (tasks._carry_subtasks). They name whoever raised them as creator, so they
    would read as handed over each time the task is ticked done."""
    T = models.Task
    at = {t.id: t.created_at or "" for t in rows}
    above = {t.id: t.parent_task_id for t in rows if t.parent_task_id}
    out: set = set()
    for _ in range(MAX_SUBTASK_DEPTH):
        if not above:
            break
        up = {r.id: r for r in db.query(T.id, T.parent_task_id, T.recurrence, T.created_at)
              .filter(T.id.in_(set(above.values()))).all()}
        nxt = {}
        for tid, pid in above.items():
            p = up.get(pid)
            if p is None or (p.created_at or "") != at[tid]:
                continue
            if isinstance(p.recurrence, dict) and p.recurrence.get("freq"):
                out.add(tid)
            elif p.parent_task_id:
                nxt[tid] = p.parent_task_id
        above = nxt
    return out


def _recently_assigned(db: Session, me: str, rows: list) -> dict:
    """{task id: when} for my open tasks somebody else put me on in the last
    RECENT_DAYS:
    - created for me by someone else - not a recurring task's next occurrence
      or a subtask it brought along, which nobody hands over;
    - or an assignee change by someone else whose recorded change (field
      history) shows me ADDED. A row with no recorded change cannot say who
      was added, so it does not count."""
    if not rows:
        return {}
    cutoff = (datetime.now(timezone.utc) - timedelta(days=RECENT_DAYS)).isoformat()
    out: dict = {}
    new = [t for t in rows if (t.created_at or "") >= cutoff and (t.created_by or "").lower() != me
           and not _is_occurrence(t)]
    came_along = _under_an_occurrence(db, new)
    for t in new:
        if t.id not in came_along:
            out[t.id] = t.created_at
    ids = [t.id for t in rows]
    for i in range(0, len(ids), 500):
        for a in (db.query(models.TaskActivity.entity_id, models.TaskActivity.at,
                           models.TaskActivity.actor_email, models.TaskActivity.field_change)
                  .filter(models.TaskActivity.entity_kind == "task",
                          models.TaskActivity.type == "assignee_changed",
                          models.TaskActivity.at >= cutoff,
                          models.TaskActivity.entity_id.in_(ids[i:i + 500])).all()):
            if (a.actor_email or "").lower() == me:
                continue
            ch = a.field_change if isinstance(a.field_change, dict) else None
            if ch is None:
                continue
            to = {str(e).lower() for e in (ch.get("to") or [])}
            frm = {str(e).lower() for e in (ch.get("from") or [])}
            if me not in to or me in frm:
                continue
            if (a.at or "") > (out.get(a.entity_id) or ""):
                out[a.entity_id] = a.at
    return out


# ── Endpoints ────────────────────────────────────────────────────────────────
class MyDayTask(BaseModel):
    day: str = ""
    task_id: str
    # False: only take the task off `dismissed` - a due-today task put back
    # (Undo) returns as a due-today task, not as a pick.
    pick: bool = True


class MyDayOrder(BaseModel):
    day: str = ""
    task_ids: list[str]


@router.get("")
def get_my_day(day: str = Query(""), user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Today's list (`tasks`, in order) and `suggestions` (Overdue, Due
    Tomorrow, In Progress, Recently Assigned; ten each)."""
    day = _check_day(db, user, day)
    me = user["email"].lower()
    state = _state(db, me, _row(db, me), day)
    sight = _Sight(db, user)
    return _payload(db, me, state, _gather(db, sight, me, day, _want(state)))


@router.post("/add")
def add_to_my_day(body: MyDayTask, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Put a task at the top of today's list. Any task the caller can see -
    it is their own list, so being assigned is not required. 404 (never 403)
    for one they cannot, like every per-task route."""
    day = _check_day(db, user, body.day)
    me = user["email"].lower()
    sight = _Sight(db, user)
    tid = (body.task_id or "").strip()
    t = db.query(models.Task).filter(models.Task.id == tid).first() if tid else None
    if not sight(t):
        raise HTTPException(404, "Task not found")
    row = _locked_row(db, me)
    state = _today_state_for_write(db, me, row, day)
    dismissed = [i for i in state["dismissed"] if i != tid]
    if body.pick:
        added = [tid] + [i for i in state["added"] if i != tid]
        if len(added) > MAX_ADDED:
            raise HTTPException(400, f"My Day holds up to {MAX_ADDED} tasks")
        state = {**state, "added": added, "dismissed": dismissed,
                 "order": [tid] + [i for i in state["order"] if i != tid]}
    else:
        state = {**state, "dismissed": dismissed}
    out = _payload(db, me, state, _gather(db, sight, me, day, _want(state)))
    _save(db, row, state)
    return out


@router.post("/remove")
def remove_from_my_day(body: MyDayTask, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Take a task off today's list. The task is not touched. A due-today
    task is remembered as dismissed so it does not come straight back."""
    day = _check_day(db, user, body.day)
    me = user["email"].lower()
    tid = (body.task_id or "").strip()
    if not tid or len(tid) > 64:
        raise HTTPException(400, "Which task?")
    row = _locked_row(db, me)
    state = _today_state_for_write(db, me, row, day)
    state = {**state, "added": [i for i in state["added"] if i != tid],
             "dismissed": [i for i in state["dismissed"] if i != tid] + [tid],
             "order": [i for i in state["order"] if i != tid]}
    out = _payload(db, me, state, _gather(db, _Sight(db, user), me, day, _want(state)))
    _save(db, row, state)
    return out


@router.put("/order")
def reorder_my_day(body: MyDayOrder, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Put today's list in the order given. Only the ORDER changes: nothing
    becomes a pick, nothing leaves. Ids not on the list right now are ignored
    (one removed in another tab is not brought back); ids the order does not
    name keep their place after it, so a stale tab never drops one."""
    day = _check_day(db, user, body.day)
    me = user["email"].lower()
    if len(body.task_ids or []) > MAX_ORDER:
        raise HTTPException(400, "That is too many tasks to order")
    sight = _Sight(db, user)
    row = _locked_row(db, me)
    state = _today_state_for_write(db, me, row, day)
    g = _gather(db, sight, me, day, _want(state))
    on_list = set(_list_ids(state, g))
    named = [i for i in _ids(body.task_ids, MAX_ORDER) if i in on_list]
    named_set = set(named)
    state = {**state, "order": named + [i for i in state["order"] if i not in named_set]}
    out = _payload(db, me, state, g)
    _save(db, row, state)
    return out


class MyDayCarry(BaseModel):
    day: str = ""
    accept: bool = True


@router.post("/carry")
def carry_my_day(body: MyDayCarry, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Answer the Left From Last Time offer. `accept`: the picks still open
    go on today's list, under what is already there; either way the offer is
    over - it is asked once. Nothing ever moves to a new day by itself."""
    day = _check_day(db, user, body.day)
    me = user["email"].lower()
    sight = _Sight(db, user)
    row = _locked_row(db, me)
    state = _today_state_for_write(db, me, row, day)
    g = _gather(db, sight, me, day, _want(state))
    if body.accept:
        bring = _carry_ids(state, g, set(_list_ids(state, g)))
        have = set(state["added"])
        added = state["added"] + [i for i in bring if i not in have]
        if len(added) > MAX_ADDED:
            raise HTTPException(400, f"My Day holds up to {MAX_ADDED} tasks")
        state = {**state, "added": added}
    state = {**state, "prev": None}
    out = _payload(db, me, state, g)
    _save(db, row, state)
    return out
