"""Task Module - core tasks router (rewritten Jul 2026).

Replaces the old flat demo endpoints. Covers tasks CRUD + subtasks/dependencies/
completion/approval + bulk edits, and the per-task sub-resources: comments,
attachments, activity, plus board sections and custom statuses. Identity is
email-keyed; the serialisers emit the export's runtime shape (assigneeId etc.,
with email used as the person id) so the ported frontend maps cleanly.
Reference implementation: routers/items.py.
"""
import calendar
import logging
import io
import json
import math
import re
import time
from datetime import date, datetime, timedelta, timezone
from urllib.parse import parse_qsl, quote, unquote, urlparse, urlsplit, urlunsplit

from fastapi import APIRouter, Depends, HTTPException, BackgroundTasks, Query
from fastapi.responses import StreamingResponse
from sqlalchemy import String, and_, case, cast, event, false, func, inspect as sa_inspect, or_
from sqlalchemy.exc import IntegrityError, InvalidRequestError
from sqlalchemy.orm import Session
from pydantic import BaseModel, ValidationError
from typing import Optional, Any
import models
from database import get_db
from auth import get_current_user, require_manager, require_any_module_grant, module_owner_acts_as, require_module_grant
from routers.task_util import (
    now_iso, gen_id, fire_task_event, task_notify, log_activity, email_list,
    is_manager, visible_project_ids, task_is_visible, wall_tasks,
    project_for_task, require_project_role, require_task_role, create_comment,
    task_assignees, set_task_assignees,
    purge_task_permanently, assert_person_on_task, COMMENT_REACTIONS,
    extract_mentions,
    assert_task_wall, require_project_access, wall_rows,
    config_admits, config_company_for_new, assert_config_editable,
    task_visible_to, assert_person_assignable, project_role_for, PROJECT_ROLE_RANK, row_company, ParentSight,
    inherits_privacy,
    split_people, note_dropped_people, require_task_creator,
)
from task_notify import notify_task_event
import item_due
import task_due
import task_automation
import task_schedule
import task_history
import code_sequence
import task_card_preview
from json_response import rendered_in_thread
from workflows.emit import write_buffered as wf_write_buffered
from task_files import data_url_to_storage
# Values are stored in the shape each field declares - see that function.
from routers.task_config import coerce_custom_field_values, missing_required_fields

router = APIRouter(prefix="/tasks", tags=["Tasks"],
                   dependencies=[Depends(get_current_user), Depends(require_any_module_grant("tasks", "tickets")),
                                 Depends(module_owner_acts_as("tasks", 3))])


def _origin_ref(raw) -> str:
    """A new task's origin as a record ref, or '' - never free text."""
    from record_kinds import REF
    ref = (raw or "").strip()
    return ref if REF.match(ref) else ""


# ── Serialisers (snake → export runtime camelCase; email used as person id) ──
def _nz(v):
    """Empty string → None, so the frontend's `x === null` checks match the export."""
    return v if v not in ("", None) else None


def task_to_dict(t: models.Task) -> dict:
    return {
        "id":               t.id,
        "code":             t.code or "",
        "title":            t.title,
        "description":      t.description or "",
        "type":             t.type or "task",
        "status":           t.status or "not_started",
        "priority":         t.priority or "medium",
        "position":         t.position if t.position is not None else 0.0,
        # assigneeId stays the PRIMARY assignee so every existing reader keeps
        # working unchanged; assigneeIds is the real answer (see models.Task).
        "assigneeId":       _nz(t.assignee_email),
        "assigneeIds":      task_assignees(t),
        "ownerId":          _nz(t.owner_email),
        "followerIds":      t.follower_emails or [],
        "likedByIds":       t.liked_by_emails or [],
        "reactions":        t.reactions if isinstance(t.reactions, dict) else {},
        "accessLevel":      t.access_level or "org",
        # Private only because of its parent (task_util.inherits_privacy):
        # the parent's id, else "". The Share popup counts these to say what
        # opening the parent brings back.
        "narrowedBy":       getattr(t, "narrowed_by", "") or "",
        "projectId":        _nz(t.project_id),
        "projectIds":       [p for p in (t.project_ids or []) if p],
        "sectionId":        _nz(t.section_id),
        "teamId":           _nz(t.team_id),
        "parentTaskId":     _nz(t.parent_task_id),
        "subtaskIds":       t.subtask_ids or [],
        "subtaskOrder":     t.subtask_order or "",
        "blockedByIds":     t.blocked_by_ids or [],
        "blockingIds":      t.blocking_ids or [],
        "dependencyTypes":  t.dependency_types if isinstance(t.dependency_types, dict) else {},
        "tags":             t.tags or [],
        "customFieldValues": t.custom_field_values if isinstance(t.custom_field_values, dict) else {},
        "startOn":          _nz(t.start_on),
        "dueOn":            _nz(t.due_on),
        "estimateHours":    t.estimate_hours,
        "actualHours":      t.actual_hours,
        "recurrence":       t.recurrence,
        "isMilestone":      bool(t.is_milestone),
        "approvalStatus":   t.approval_status or "none",
        "completed":        bool(t.completed),
        "completedAt":      _nz(t.completed_at),
        "commentIds":       t.comment_ids or [],
        "attachmentIds":    t.attachment_ids or [],
        "activityIds":      t.activity_ids or [],
        "createdAt":        t.created_at or "",
        "modifiedAt":       t.modified_at or "",
        "syncedWithAsana":  bool(t.synced_with_asana),
        "sourceTicketId":   _nz(t.source_ticket_id),
        # The record it was made from, as a ref (12/05/2026) - named by GET /records/resolve.
        "originRef":        _nz(getattr(t, "origin_ref", "")),
        # The Cubby task it mirrors (cubby_tasks.py); the drawer fetches the rest.
        "cubbyTaskId":      _nz(getattr(t, "cubby_task_id", "")),
        # Due-date accountability - see task_due.py.
        "dueExtensionCount": int(t.due_extension_count or 0),
        "dueHistory":       t.due_history if isinstance(t.due_history, list) else [],
        "dueAgreement":     t.due_agreement or "",
        "dueProposal":      t.due_proposal if isinstance(t.due_proposal, dict) else None,
        "requesterId":      _nz(task_due.requester_of(t)),
        # Checklist counters - see models.Task / _recount_checklist.
        "checklistTotal":   int(t.checklist_total or 0),
        "checklistDone":    int(t.checklist_done or 0),
        # An HR checklist's task: Move To is not offered (Oct 22 2026).
        "hrChecklist":      bool(getattr(t, "hr_checklist", False)),
        # Who raised it: with the owner, who may open a private task up -
        # Move To offers only moves the server takes (Oct 22 2026).
        "createdBy":        _nz(t.created_by),
        # Time entries - see models.TaskTimeEntry / _recount_time.
        "timeEntryCount":   int(t.time_entry_count or 0),
        # What its board card shows - the setting (task_card_preview.py). The
        # preview itself, `cardPreview`, rides on the task LIST (_with_previews).
        "cardPreviewMode":  t.card_preview or "",
        # Automatic scheduling (Neil, 11/08/2026) - see models.Task / task_schedule.py.
        "scheduleMode":     getattr(t, "schedule_mode", "") or "manual",
        "dependencyLags":   t.dependency_lags if isinstance(getattr(t, "dependency_lags", None), dict) else {},
    }


def _with_previews(db: Session, rows: list, user: dict) -> list:
    """task_to_dict for each row plus its board card's `cardPreview` (null
    when the card shows nothing), built for all of them at once - a fixed
    handful of queries however many rows (task_card_preview.card_previews).
    Only ever called with rows `user` may see, so a preview never leaks a
    file of a task that was filtered out; checklist lines show only where
    `user` may read the checklist.

    Built for every list answer: the store loads one task list for all of
    the module's views, so there is no request that is known never to reach
    a board."""
    previews = task_card_preview.card_previews(db, rows, user)
    # activityIds is left off the lists (11/05/2026): no screen reads it and it
    # was the biggest field in the payload (2 MB of 16); GET /tasks/{id} keeps it.
    return [{**{k: v for k, v in task_to_dict(t).items() if k != "activityIds"},
             "cardPreview": previews.get(t.id)} for t in rows]


def time_entry_to_dict(e: models.TaskTimeEntry) -> dict:
    return {"id": e.id, "taskId": e.task_id, "personId": _nz(e.person_email),
            "startedAt": e.started_at or "", "endedAt": _nz(e.ended_at), "running": not e.ended_at,
            "minutes": int(e.minutes or 0), "note": e.note or "", "billable": bool(e.billable),
            "source": e.source or "timer", "createdAt": e.created_at or ""}


def checklist_item_to_dict(i: models.TaskChecklistItem) -> dict:
    return {"id": i.id, "taskId": i.task_id, "title": i.title or "", "done": bool(i.done),
            "doneAt": i.done_at or "", "doneBy": _nz(i.done_by), "assigneeId": _nz(i.assignee_email),
            "position": i.position if i.position is not None else 0.0,
            "createdAt": i.created_at or "", "createdBy": _nz(i.created_by)}


def comment_to_dict(c: models.TaskComment) -> dict:
    return {
        "id": c.id, "taskId": c.task_id, "authorId": _nz(c.author_email),
        "body": c.body or "", "createdAt": c.created_at or "",
        "editedAt": _nz(c.edited_at), "pinned": bool(c.pinned),
        # Threads, reactions, action items (Oct 2026) - see models.TaskComment.
        "parentId": _nz(c.parent_id),
        "reactions": c.reactions if isinstance(c.reactions, dict) else {},
        "assigneeId": _nz(c.assignee_email),
        "resolvedAt": _nz(c.resolved_at), "resolvedBy": _nz(c.resolved_by),
    }


def attachment_to_dict(a: models.TaskAttachment) -> dict:
    return {
        "id": a.id, "taskId": a.task_id, "name": a.name, "size": a.size or "",
        "kind": a.kind or "other", "dataUrl": _nz(a.url), "url": _nz(a.url),
        "addedAt": a.added_at or "", "addedBy": _nz(a.added_by),
        "commentId": _nz(a.comment_id),
        # File versions + Egnyte links (Oct 22 2026) - see models.TaskAttachment.
        "version": a.version or 1, "versionGroup": a.version_group or a.id,
        "egnytePath": _nz(a.egnyte_path), "egnyteKind": _nz(a.egnyte_kind),
    }


def activity_to_dict(a: models.TaskActivity) -> dict:
    return {
        "id": a.id, "type": a.type or "", "actorId": _nz(a.actor_email),
        "at": a.at or "", "detail": a.detail or "",
        "entityKind": a.entity_kind or "task", "entityId": _nz(a.entity_id),
        "entityCode": _nz(a.entity_code), "entityTitle": _nz(a.entity_title),
        # Field history (Oct 22 2026) - see task_history.py. None on most rows.
        "change": dict(a.field_change) if isinstance(a.field_change, dict) else None,
    }


def section_to_dict(s: models.TaskSection) -> dict:
    return {"id": s.id, "projectId": _nz(s.project_id), "name": s.name,
            "position": s.position or 0, "createdAt": s.created_at or "",
            "custom": bool(getattr(s, "custom", False))}


def custom_status_to_dict(s: models.TaskCustomStatus) -> dict:
    return {"id": s.id, "label": s.label, "color": s.color or "", "position": s.position or 0,
            "projectIds": [p for p in (s.project_ids or []) if p]}


# ── Task CRUD ────────────────────────────────────────────────────────────────
class TaskCreate(BaseModel):
    id:               Optional[str] = None   # client-provided (optimistic) or server-generated
    code:             Optional[str] = None
    title:            str
    description:      Optional[str] = ""
    type:             Optional[str] = "task"
    status:           Optional[str] = "not_started"
    priority:         Optional[str] = "medium"
    position:         Optional[float] = None   # manual drag-order - see models.Task.position
    assignee_email:   Optional[str] = ""     # legacy single; folded into the list
    assignee_emails:  Optional[list] = None
    owner_email:      Optional[str] = ""
    follower_emails:  Optional[list] = None
    liked_by_emails:  Optional[list] = None
    # None (not "org") so create_task can tell "not specified" apart from an
    # explicit choice - an unspecified task inherits its project's visibility
    # instead of always defaulting to org-wide.
    access_level:     Optional[str] = None
    project_id:       Optional[str] = ""
    project_ids:      Optional[list] = None   # EXTRA projects beyond project_id - see models.Task
    section_id:       Optional[str] = ""
    team_id:          Optional[str] = ""
    parent_task_id:   Optional[str] = ""
    subtask_ids:      Optional[list] = None
    blocked_by_ids:   Optional[list] = None
    blocking_ids:     Optional[list] = None
    dependency_types: Optional[dict] = None
    tags:             Optional[list] = None
    custom_field_values: Optional[dict] = None
    start_on:         Optional[str] = ""
    due_on:           Optional[str] = ""
    estimate_hours:   Optional[float] = None
    actual_hours:     Optional[float] = None
    recurrence:       Optional[dict] = None
    is_milestone:     Optional[bool] = False
    approval_status:  Optional[str] = "none"
    # Show On Card (Oct 22 2026) - a copy's setting (duplicate, template). A
    # picked image is never taken here: a new task has no files yet.
    card_preview:     Optional[str] = ""
    # The record this task is made from (12/05/2026): `<kind>:<id>` from
    # record_kinds, kept only when it is a ref; create only, never changed after.
    origin_ref:       Optional[str] = ""


class TaskUpdate(BaseModel):
    code:             Optional[str] = None
    title:            Optional[str] = None
    description:      Optional[str] = None
    type:             Optional[str] = None
    status:           Optional[str] = None
    priority:         Optional[str] = None
    position:         Optional[float] = None   # manual drag-order - see models.Task.position
    assignee_email:   Optional[str] = None   # legacy single; folded into the list
    assignee_emails:  Optional[list] = None
    owner_email:      Optional[str] = None
    follower_emails:  Optional[list] = None
    liked_by_emails:  Optional[list] = None
    access_level:     Optional[str] = None
    project_id:       Optional[str] = None
    project_ids:      Optional[list] = None   # EXTRA projects beyond project_id - see models.Task
    section_id:       Optional[str] = None
    team_id:          Optional[str] = None
    parent_task_id:   Optional[str] = None
    subtask_ids:      Optional[list] = None
    subtask_order:    Optional[str] = None    # "" (due date, then priority) | "manual"
    # Opening a private task again: True keeps its subtasks that are private
    # only because of it private (Keep Them Private, Oct 23 2026 -
    # _cascade_level). Not a column; read and dropped by update_task.
    keep_subtasks_private: Optional[bool] = None
    blocked_by_ids:   Optional[list] = None
    blocking_ids:     Optional[list] = None
    dependency_types: Optional[dict] = None
    tags:             Optional[list] = None
    custom_field_values: Optional[dict] = None
    start_on:         Optional[str] = None
    due_on:           Optional[str] = None
    estimate_hours:   Optional[float] = None
    actual_hours:     Optional[float] = None
    recurrence:       Optional[dict] = None
    is_milestone:     Optional[bool] = None
    approval_status:  Optional[str] = None
    completed:        Optional[bool] = None
    # Show On Card (Oct 22 2026) - see task_card_preview.clean_mode.
    card_preview:     Optional[str] = None
    # Automatic scheduling (Neil, 11/08/2026): "manual" | "auto", and
    # {predecessor id: lag in working days} - task_schedule.py.
    schedule_mode:    Optional[str] = None
    dependency_lags:  Optional[dict] = None


def _next_code(db: Session) -> str:
    """The next task code, from the never-repeating counter in
    code_sequence.py.

    Was COUNT(*)+1 under pg_advisory_xact_lock. The lock stopped two creates
    racing (Sep 22), but a count is "how many", not "what comes next": with
    a task deleted - or just moved to Trash, which the soft-delete filter
    hides from the count - the next create reused a code still on a live or
    restorable task (Sep 30 review #5). The counter only ever goes up."""
    return code_sequence.next_task_code(db)


def _extra_project_ids(project_ids: Optional[list], project_id: str) -> list:
    """Clean a task's EXTRA project list: strip blanks, drop the primary
    project_id (it's not an "extra"), dedupe while preserving order."""
    seen, out = set(), []
    for p in (project_ids or []):
        p = (p or "").strip()
        if p and p != project_id and p not in seen:
            seen.add(p)
            out.append(p)
    return out


def _follow_as_actor(t, actor: str) -> None:
    """Put `actor` on the task as a collaborator unless they are already on it.

    Whoever puts work on someone else's plate almost always wants the comments
    and the completion (Sagar, Aug 27), and remembering to add yourself is
    exactly the step that gets skipped. Applied when a task is CREATED and
    whenever assignees are newly ADDED - never on an unassign, which is not a
    reason to subscribe anyone to anything.

    No-ops when the actor is an assignee (they are already on it, and a
    duplicate would show their own face twice in the Person cell) or already a
    follower. Deliberately never reached by the Asana sync, which builds rows
    directly in asana_sync.py - the sync worker must not subscribe itself to
    the entire workspace.
    """
    actor = (actor or "").strip().lower()
    if not actor or actor in task_assignees(t):
        return
    followers = list(t.follower_emails or [])
    if actor not in followers:
        t.follower_emails = followers + [actor]


def _assignees_from(data: dict, current: list) -> Optional[list]:
    """What a payload means for assignment, or None if it says nothing.

    Accepts both shapes so nothing has to migrate at once:
      • `assignee_emails` - the real field, wins when present.
      • `assignee_email`  - the legacy single. Treated as "this task is assigned
        to exactly this one person" (or to nobody, when blank), which is what it
        has always meant. It must NOT be merged into the existing list, or
        clearing an assignment the old way would silently leave the others on.
    """
    if "assignee_emails" in data and data.get("assignee_emails") is not None:
        return list(data.get("assignee_emails") or [])
    if "assignee_email" in data and data.get("assignee_email") is not None:
        one = (data.get("assignee_email") or "").strip().lower()
        return [one] if one else []
    return None


def _get_task(db: Session, task_id: str) -> models.Task:
    t = db.query(models.Task).filter(models.Task.id == task_id).first()
    if not t:
        raise HTTPException(404, "Task not found")
    return t


def _tasks_by_ids(db: Session, ids) -> list:
    """The live tasks with these ids, in the order given, read 500 at a time -
    for a reader that has already worked out which few rows it needs."""
    ids = list(dict.fromkeys(i for i in ids if i))
    rows: dict = {}
    for i in range(0, len(ids), 500):
        for t in db.query(models.Task).filter(models.Task.id.in_(ids[i:i + 500])).all():
            rows[t.id] = t
    return [rows[i] for i in ids if i in rows]


def _wall_task(db: Session, user: dict, task_id: str) -> models.Task:
    """Fetch a task by id, enforce the company wall, and require that the caller
    can see the task - 404 (never 403) on either, so a task the caller has no
    business with is indistinguishable from one that is not there. Use in every
    per-task endpoint (sub-resources included).

    The visibility half (Sep 30 review, item 2) is the same rule the task lists
    apply: managers see everything inside their wall, everybody else only what
    task_is_visible admits. Without it a task hidden from somebody's lists still
    gave up its comments, attachments and activity to anyone who had its id. A
    subtask carries no project of its own, so it is also admitted through the
    project its top-level ancestor sits in.
    """
    t = _get_task(db, task_id)
    assert_task_wall(db, user, t)
    if not task_visible_to(db, user, t):   # one rule with require_task_role
        raise HTTPException(404, "Task not found")
    return t


def _openable_tasks(db: Session, user: dict, rows: list) -> list:
    """The ones of `rows` the caller may open: _wall_task's rule for many
    tasks in a fixed handful of statements, for a feed that names tasks."""
    rows = wall_tasks(db, user, rows)
    if is_manager(user):
        return rows
    hidden = [t for t in rows if not task_is_visible(t, user, set())]
    if not hidden:
        return rows
    visible = visible_project_ids(db, user)
    parents = ParentSight(db, hidden, user=user)
    hidden = [t for t in hidden if not task_is_visible(t, user, visible, parents)]
    # A subtask with no project of its own is also seen through the project
    # its ancestors reach (task_visible_to): read them a level at a time.
    above = {t.id: t for t in rows}
    seen, need = set(), {t.parent_task_id for t in hidden if t.parent_task_id and not t.project_id}
    while need:
        above.update({p.id: p for p in _tasks_by_ids(db, sorted(need - set(above)))})
        seen |= need
        need = {above[i].parent_task_id for i in need
                if i in above and above[i].parent_task_id and not above[i].project_id} - seen

    def reached(t) -> bool:
        cur, walked = t, set()
        while cur is not None and not cur.project_id and cur.parent_task_id and cur.parent_task_id not in walked:
            walked.add(cur.parent_task_id)
            cur = above.get(cur.parent_task_id)
        return cur is not None and cur is not t and (cur.project_id or "") in visible
    out = {t.id for t in hidden if not reached(t)}
    return [t for t in rows if t.id not in out]


def _trash_retention_days() -> int:
    """Single source of truth for the Trash's grace window - GET /tasks/deleted
    reads it to show a countdown, task_trash.py reads its own copy (same env
    var) to decide when to actually purge."""
    from task_trash import _retention_days
    return _retention_days()


def _iso_plus_days(iso: str, days: int) -> str:
    """`iso` (an ISO timestamp) + N days, for "this gets purged on ___" -
    best-effort: an unparsable timestamp just returns "" rather than 500ing a
    list of otherwise-fine trashed tasks over one bad row."""
    try:
        dt = datetime.fromisoformat(iso.replace("Z", "+00:00"))
        return (dt + timedelta(days=days)).isoformat()
    except (ValueError, AttributeError):
        return ""


# ── Field validation ─────────────────────────────────────────────────────────
# Everything below rejects input the API used to store verbatim. Found by a QA
# audit (Aug 2026); each case had a real downstream effect rather than being
# merely untidy - see the individual notes.
#
# Only fields PRESENT in the payload are checked, so a task already holding a
# bad value from before this existed can still be patched on other fields
# instead of becoming uneditable.
BUILTIN_STATUSES = {"not_started", "in_progress", "completed", "recurring"}
# A recurring occurrence the system closed because the next one came due before
# it was done (Oct 2). Only the scheduler sets it: it is NOT in BUILTIN_STATUSES,
# so _valid_statuses refuses it on create / update and nobody can pick it by
# hand; the frontend shows its chip but never offers it in a status picker.
MISSED = "missed"
PRIORITIES = {"urgent", "high", "medium", "low"}
ACCESS_LEVELS = {"org", "restricted"}
# Deliberately permissive - the job is to catch "not-an-address-at-all", not to
# adjudicate RFC 5322.
_EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
_MAX_DEPENDENCY_WALK = 10_000   # cycle walks are bounded by `seen`; this is belt-and-braces


def _valid_statuses(db: Session) -> set:
    """Built-ins plus whatever custom statuses the workspace defines. Board and
    list views GROUP by status, so an unknown value silently creates a phantom
    column and misses every statusMeta lookup."""
    custom = {s.id for s in db.query(models.TaskCustomStatus).all()}
    return BUILTIN_STATUSES | custom


def _check_iso_date(value, field: str):
    """`value` as the plain YYYY-MM-DD it is stored as (blank stays as it is):
    a time behind it, or the digits alone, sort and compare wrongly.
    due_on/start_on are plain YYYY-MM-DD strings. A malformed one used to be
    stored happily, and the due-date reminder scan parses with
    date.fromisoformat inside a try/except that CONTINUES on failure - so a
    typo'd date silently disabled reminders for that task forever."""
    if value in ("", None):
        return value
    try:
        return date.fromisoformat(str(value)[:10]).isoformat()
    except ValueError:
        raise HTTPException(422, f"{field} must be a date in YYYY-MM-DD format (got {value!r}).")


_REPEAT_FREQS = {"daily", "weekly", "monthly", "yearly", "custom", "periodic"}
# The numbers a repeat rule may hold: what it is called, the least and the most.
_REPEAT_NUMBERS = {
    "interval": ("The repeat interval", 1, 365), "dayOfWeek": ("The day of the week", 0, 6),
    "weekday": ("The day of the week", 0, 6), "weekOfMonth": ("The week of the month", -1, 5),
    "dayOfMonth": ("The day of the month", -1, 31), "monthOfYear": ("The month", 1, 12),
    "daysAfterCompletion": ("The days after completion", 1, 3650), "count": ("The number of occurrences", 1, 9999),
}


def _whole_number(v, name: str, lo: int, hi: int) -> None:
    try:
        ok = not isinstance(v, bool) and float(v) == int(v) and lo <= int(v) <= hi
    except (TypeError, ValueError, OverflowError):
        ok = False
    if not ok:
        raise HTTPException(422, f"{name} must be a whole number from {lo} to {hi}.")


def _check_recurrence(rec: dict) -> dict:
    """A repeat rule as sent, refused when the schedule could not work its
    next date out (12/31/2026): a rule nobody could read failed when the task
    was completed, and stopped the hourly scan for every series after it. A
    blank part is no part, and a key this does not know is kept. The
    schedule's own keys (_MOVE_KEYS) are never the sender's."""
    rec = {k: v for k, v in rec.items() if k not in _MOVE_KEYS}
    freq = rec.get("freq")
    if freq not in (None, "") and (not isinstance(freq, str) or freq not in _REPEAT_FREQS):
        raise HTTPException(422, f"Unknown repeat {freq!r}.")
    if rec.get("unit") not in (None, "", "day", "week", "month", "year"):
        raise HTTPException(422, f"Unknown repeat unit {rec['unit']!r}.")
    for key, (name, lo, hi) in _REPEAT_NUMBERS.items():
        if rec.get(key) not in (None, ""):
            _whole_number(rec[key], name, lo, hi)
    days = rec.get("daysOfWeek")
    if days is not None and not isinstance(days, list):
        raise HTTPException(422, "The days of the week must be a list.")
    for d in days or []:
        _whole_number(d, "The day of the week", 0, 6)
    until = rec.get("until")
    if until not in (None, ""):
        try:
            ok = date.fromisoformat(str(until)[:10]).isoformat() == str(until)[:10]
        except ValueError:
            ok = False
        if not ok:
            raise HTTPException(422, f"The repeat's end date must be in YYYY-MM-DD format (got {until!r}).")
    return rec


def _walk_reaches(db: Session, start_ids: list, target_id: str, column) -> bool:
    """True if following `column` (a list-of-ids field) from any of start_ids
    reaches target_id. Used for both the parent chain and the dependency graph;
    `seen` makes it terminate even on data that is already cyclic."""
    seen, stack, steps = set(), [i for i in (start_ids or []) if i], 0
    while stack and steps < _MAX_DEPENDENCY_WALK:
        steps += 1
        cur = stack.pop()
        if cur == target_id:
            return True
        if cur in seen:
            continue
        seen.add(cur)
        row = db.query(column).filter(models.Task.id == cur).first()
        nxt = row[0] if row else None
        if isinstance(nxt, list):
            stack.extend(i for i in nxt if i)
        elif nxt:
            stack.append(nxt)
    return False


def validate_task_payload(db: Session, data: dict, task_id: str = "") -> dict:
    """Validate + normalize a create/update/bulk payload in place. Returns the
    same dict so callers can use it directly."""
    if "title" in data and not str(data["title"] or "").strip():
        raise HTTPException(422, "Title is required.")

    if "status" in data and data["status"] is not None:
        allowed = _valid_statuses(db)
        if data["status"] not in allowed:
            raise HTTPException(422, f"Unknown status {data['status']!r}.")

    if "priority" in data and data["priority"] is not None and data["priority"] not in PRIORITIES:
        raise HTTPException(422, f"Unknown priority {data['priority']!r}. "
                                 f"Expected one of: {', '.join(sorted(PRIORITIES))}.")

    if data.get("access_level") and data["access_level"] not in ACCESS_LEVELS:
        raise HTTPException(422, f"Unknown access level {data['access_level']!r}. "
                                 f"Expected one of: {', '.join(sorted(ACCESS_LEVELS))}.")

    for field in ("due_on", "start_on"):
        if field in data:
            data[field] = _check_iso_date(data[field], field)

    # Negative hours silently REDUCE a person's apparent load in the Workload
    # rollup, which sums estimate/actual per assignee.
    # Infinity and NaN are numbers to Python and not to JSON: one stored made
    # every list that holds the task fail for whoever could see it.
    for field in ("estimate_hours", "actual_hours", "position"):
        if field in data and data[field] is not None:
            try:
                n = float(data[field])
            except (TypeError, ValueError, OverflowError):
                raise HTTPException(422, f"{field} must be a number.")
            if not math.isfinite(n):
                raise HTTPException(422, f"{field} must be a number.")
            if n < 0 and field != "position":
                raise HTTPException(422, f"{field} cannot be negative.")

    if data.get("recurrence") is not None:
        if not isinstance(data["recurrence"], dict):
            raise HTTPException(422, "The repeat rule is not valid.")
        data["recurrence"] = _check_recurrence(data["recurrence"])

    # Automatic scheduling (11/08/2026): the mode is one of two words; a lag
    # is a whole number of working days per predecessor, a year at most, and
    # a zero lag is simply left out (absent = 0).
    if data.get("schedule_mode") is not None and data["schedule_mode"] not in ("manual", task_schedule.AUTO):
        raise HTTPException(422, "schedule_mode must be manual or auto.")
    if data.get("dependency_lags") is not None:
        if not isinstance(data["dependency_lags"], dict):
            raise HTTPException(422, "dependency_lags must be a map of task id to working days.")
        lags = {}
        for k, v in data["dependency_lags"].items():
            try:
                n = int(v or 0)
            except (TypeError, ValueError):
                raise HTTPException(422, "A lag is a whole number of working days.")
            if abs(n) > 365:
                raise HTTPException(422, "A lag is at most a year of working days either way.")
            if n:
                lags[str(k)] = n
        data["dependency_lags"] = lags

    # Normalize rather than reject: blank/duplicate entries are a UI slip, not
    # something worth failing a save over. Blank tags rendered as empty pills and
    # duplicates appeared twice in the filter list; duplicate collaborators drew
    # the same avatar repeatedly.
    # Labels (Oct 22 2026) are merged by their key, as every label screen
    # and route reads them (task_labels.label_key: "Q4  launch" is "Q4
    # launch"), and a label new to the task AND not in use anywhere keeps the
    # label rules (length, how many) - one rule with Manage > Labels and the
    # batch bar (task_labels.check_new_tags); judged against the task's own
    # labels by `task_id` (bulk_update checks each of its rows itself).
    if "tags" in data and isinstance(data["tags"], list):
        import task_labels
        current = ()
        if task_id:
            row = db.query(models.Task.tags).filter(models.Task.id == task_id).first()
            current = (row[0] or []) if row else ()
        data["tags"] = task_labels.check_new_tags(data["tags"], current, db)

    # assignee_emails rides the same normaliser as the collaborator lists: an
    # assignee is a person too, and a non-address there is worse than a bad
    # follower - it is work nobody can be notified about or find in My Tasks.
    for field in ("assignee_emails", "follower_emails", "liked_by_emails"):
        if field in data and isinstance(data[field], list):
            seen, out = set(), []
            for em in data[field]:
                v = str(em or "").strip().lower()
                if not v or v in seen:
                    continue
                # A collaborator is a person, and every downstream use assumes an
                # address: the notification fan-out mails it and the avatar
                # derives initials from it. A non-address just silently never
                # gets notified.
                if not _EMAIL_RE.match(v):
                    raise HTTPException(422, f"{v!r} is not a valid email address.")
                seen.add(v)
                out.append(v)
            data[field] = out

    # ── structural cycles ────────────────────────────────────────────────
    # A task that is its own parent disappears from the UI entirely: topLevel()
    # drops anything with a parentTaskId, and its "parent" is itself, so it
    # never nests under anything either.
    if task_id and data.get("parent_task_id"):
        parent = data["parent_task_id"]
        if parent == task_id:
            raise HTTPException(422, "A task cannot be its own parent.")
        if _walk_reaches(db, [parent], task_id, models.Task.parent_task_id):
            raise HTTPException(422, "That parent would create a circular subtask chain.")

    # A dependency cycle is worse than untidy: _check_dependency_gate refuses
    # completion while a blocker is open, so two tasks blocking each other can
    # NEVER be completed by anyone.
    if task_id and data.get("blocked_by_ids"):
        ids = [i for i in data["blocked_by_ids"] if i]
        if task_id in ids:
            raise HTTPException(422, "A task cannot block itself.")
        ids = data["blocked_by_ids"] = _live_dependencies(db, task_id, ids, models.Task.blocked_by_ids)
        if _walk_reaches(db, ids, task_id, models.Task.blocked_by_ids):
            raise HTTPException(422, "That dependency would create a circular chain, "
                                     "leaving both tasks permanently uncompletable.")

    if task_id and data.get("blocking_ids"):
        ids = [i for i in data["blocking_ids"] if i]
        if task_id in ids:
            raise HTTPException(422, "A task cannot block itself.")
        ids = data["blocking_ids"] = _live_dependencies(db, task_id, ids, models.Task.blocking_ids)
        if _walk_reaches(db, ids, task_id, models.Task.blocking_ids):
            raise HTTPException(422, "That dependency would create a circular chain.")
        # Both ends named at once: each walk above is fine alone, but a task
        # that waits on one it also holds up can never be finished.
        before = [i for i in (data.get("blocked_by_ids") or []) if i]
        if before and any(_walk_reaches(db, before, i, models.Task.blocked_by_ids) for i in ids):
            raise HTTPException(422, "That dependency would create a circular chain.")

    return data


def _require_dependency_targets(db: Session, user: dict, t, data: dict, task_id: str = "") -> None:
    """The other end of every dependency edge this payload changes must be a
    task the caller can see AND edit (Oct 21 2026). Writing blocked_by_ids
    writes the other task's blocking_ids, and writing blocking_ids writes the
    other task's blocked_by_ids - the side the completion gate reads - so it
    could stall (or release) somebody else's work, or probe for tasks by id.

    blocked_by_ids: each ADDED blocker is checked. Removing one only ever
    un-gates your own task, and must stay possible even when the blocker has
    since moved out of your sight - otherwise a task could be left gated
    forever by something nobody on it can open.
    blocking_ids: added AND removed ids are checked - either way it changes
    the other task's own gate.

    require_task_role does the work: company wall (404), role (403), sight
    (404). `t` is None on create, where every id is new. The cycle guard in
    validate_task_payload is unchanged and runs first."""
    for field, check_removed in (("blocked_by_ids", False), ("blocking_ids", True)):
        if field not in data or data[field] is None:
            continue
        before = {i for i in ((getattr(t, field) or []) if t is not None else []) if i}
        after = {i for i in (data[field] or []) if i}
        changed = (after - before) | ((before - after) if check_removed else set())
        changed.discard(task_id or (t.id if t is not None else ""))
        if not changed:
            continue
        for other in db.query(models.Task).filter(models.Task.id.in_(changed)).all():
            require_task_role(db, user, other, "editor")


def _require_people(db: Session, t, emails, actor: str = "", user=None, emp_map: dict | None = None) -> None:
    """For an EDIT (PATCH, bulk): every NEWLY added assignee / collaborator
    must be in the Nexus directory and not offboarded - and, behind the
    company wall only, on the task's side of it (task_util.person_problem);
    422 naming them otherwise. People already on the task are never
    re-checked, so a task still holding somebody who has since left stays
    editable. The caller themselves is not checked - they are signed in, and
    following or taking a task you can already edit must keep working for an
    account the People list does not carry. Create paths drop instead of
    refusing (split_people)."""
    me = (actor or "").strip().lower()
    names = [w for w in (str(x or "").strip().lower() for x in (emails or [])) if w and w != me]
    if not names:
        return
    # No directory-wide map here: person_problem gets it once per request,
    # and only when the company wall applies (task_util.people_wall).
    for w in names:
        assert_person_assignable(db, t, w, user=user, emp_map=emp_map)


def _may_open_up(db: Session, user: dict, t) -> bool:
    """Who may widen a task from restricted to org-wide (Oct 21 2026): a
    manager, the task's owner or creator, or an editor-or-better of its
    project by the project's OWN roles. Not an assignee as such - an
    assignee is handed editor on their one task by require_task_role (being
    given the work is the grant), and that grant is for doing the work, not
    for publishing a restricted task to the whole organization. A task with
    no project has no project roles: owner, creator or manager only."""
    if is_manager(user):
        return True
    me = (user.get("email") or "").lower()
    if me and me in ((t.owner_email or "").lower(), (t.created_by or "").lower()):
        return True
    project = project_for_task(db, t)
    if project is None:
        return False
    return PROJECT_ROLE_RANK.get(project_role_for(db, me, project), 0) >= PROJECT_ROLE_RANK["editor"]


_PRIVATE_MOVE_REFUSED = ("You can't move private tasks into a project where more people can see "
                         "them - ask their owner or a project editor.")


def _require_open_up_for_refile(db: Session, user: dict, t, dest) -> None:
    """A PRIVATE task filed in another project - as its project or as an extra
    one - is shown to everyone who sees that project (task_util._own_sight),
    so it takes the same person who may open it up (_may_open_up; 12/16/2026).
    The rule was only applied when the task's PARENT changed
    (_require_open_up_for_move): a plain change of project, the Project cell
    in a list and bulk Move To asked for editor on the destination alone, and
    everyone is an editor of an org-wide project - so an assignee who was
    refused "make this visible to everyone" could publish the same task by
    picking a project. Taking a task OUT of a project shows it to nobody new
    and asks nothing here."""
    if not any(dest or []) or (t.access_level or "org") == "org":
        return
    if not _may_open_up(db, user, t):
        raise HTTPException(403, _PRIVATE_MOVE_REFUSED)


def _require_destination_projects(db: Session, user: dict, ids) -> None:
    """Moving or linking a task INTO a project takes editor on that project
    (Oct 21 2026), the bar for creating a task there - otherwise anyone who
    could edit a task could drop it into a restricted project they have no
    role on. The company wall comes first, managers included. An id that is
    no project is refused rather than stored as a dangling pointer."""
    for pid in dict.fromkeys(i for i in (ids or []) if i):
        project = db.query(models.TaskProject).filter(models.TaskProject.id == pid).first()
        if project is None:
            raise HTTPException(404, "Project not found")
        require_project_access(db, user, project, "editor")


def _newly_missing_required(db: Session, t, project_before: str, values_before, project_after: str,
                            values_after, fields: list | None = None) -> list:
    """The required custom fields an edit would leave empty (Oct 21 2026).

    Only what the EDIT causes: a value cleared that a required field held. A task
    that was already missing a required value (created before the field was
    required, or by an import) is not refused for an unrelated edit - that
    would make every older task uneditable until somebody filled it in.
    Top-level tasks only, like create_task: a subtask is part of its parent.
    A company's own field binds only that company's tasks. `fields`: the
    definitions when the caller already loaded them (a batch)."""
    if t.parent_task_id or not project_after:
        return []
    company = row_company(db, t)
    after = missing_required_fields(db, project_after, values_after, task_company=company, fields=fields)
    # Judged in the project the task ends up in: a field the task HAD a value
    # for and no longer does. Moving into a project where a required field is
    # empty is not refused - the drawer can only show that project's fields
    # once the task is in it, so refusing the move left no way to fill them.
    was = {f.id for f in missing_required_fields(db, project_after, values_before, task_company=company,
                                                 fields=fields)}
    return [f for f in after if f.id not in was]


def _required_message(db: Session, missing: list, project_id: str) -> str:
    """create_task's wording for missing required fields."""
    project = db.query(models.TaskProject).filter(models.TaskProject.id == project_id).first() if project_id else None
    names = ", ".join(f.name for f in missing)
    where = f" in {project.name}" if project and project.name else " in this project"
    return f"{names} {'is' if len(missing) == 1 else 'are'} required for tasks{where}."


def _check_update_access(db: Session, user: dict, t, data: dict) -> None:
    """Everything a single PATCH must clear beyond editor on the task itself
    (Oct 21 2026), checked before anything is written: dependency targets,
    destination projects, widening restricted -> org, newly added people,
    and required custom fields the edit itself would leave empty."""
    _require_dependency_targets(db, user, t, data, t.id)
    current_extras = {p for p in (t.project_ids or []) if p}
    dest = []
    if "project_id" in data and (data["project_id"] or "") != (t.project_id or ""):
        dest.append(data["project_id"] or "")
    if data.get("project_ids") is not None:
        dest += [p for p in data["project_ids"] if p and p not in current_extras and p != (t.project_id or "")]
    _require_destination_projects(db, user, dest)
    _require_open_up_for_refile(db, user, t, dest)
    if (data.get("access_level") == "org" and (t.access_level or "org") != "org"
            and not _may_open_up(db, user, t)):
        raise HTTPException(403, "Only the task's owner, its creator, a project editor or a manager can make "
                                 "this task visible to everyone.")
    # A subtask is never more visible than its parent (Oct 22 2026,
    # _narrow_to_parent): under a private task it cannot be opened up to
    # everyone - open the parent instead. The parent named in this same edit
    # (a move) is the one that counts.
    if data.get("access_level") == "org" and (t.access_level or "org") != "org":
        pid = data["parent_task_id"] if "parent_task_id" in data else t.parent_task_id
        parent = db.query(models.Task).filter(models.Task.id == pid).first() if pid else None
        if _narrow_to_parent("org", parent) != "org":
            raise HTTPException(422, "This subtask stays private while the task it is under is private.")
    if "owner_email" in data:
        # The owner sees the task and may open it up (_may_open_up), so on a
        # private one naming the owner takes the same person.
        owner = (data["owner_email"] or "").strip().lower()
        if owner != (t.owner_email or "").strip().lower():
            if (t.access_level or "org") != "org" and not _may_open_up(db, user, t):
                raise HTTPException(403, "Only the task's owner, its creator, a project editor or a manager can "
                                         "change who owns this private task.")
            _require_people(db, t, [owner], actor=user.get("email") or "", user=user)
    prev = set(task_assignees(t))
    wanted = _assignees_from(data, list(prev))
    added = [w for w in (wanted or []) if (w or "").strip().lower() not in prev]
    if data.get("follower_emails") is not None:
        had = set(email_list(t.follower_emails))
        added += [f for f in data["follower_emails"] if (f or "").strip().lower() not in had]
    _require_people(db, t, added, actor=user.get("email") or "", user=user)
    if "custom_field_values" in data or "project_id" in data:
        project_after = (data["project_id"] if "project_id" in data else t.project_id) or ""
        values_after = data["custom_field_values"] if "custom_field_values" in data else (t.custom_field_values or {})
        missing = _newly_missing_required(db, t, t.project_id or "", t.custom_field_values or {},
                                          project_after, values_after)
        if missing:
            raise HTTPException(422, _required_message(db, missing, project_after))


def _require_tasks_exist(db: Session, ids: list) -> None:
    """A dependency on an id that doesn't resolve is invisible: the drawer's
    blockedBy lookup silently drops it and the completion gate ignores it, so
    the task LOOKS blocked in the payload while behaving as if it isn't."""
    found = {r[0] for r in db.query(models.Task.id).filter(models.Task.id.in_(ids)).all()}
    missing = [i for i in ids if i not in found]
    if missing:
        raise HTTPException(422, f"Unknown task id(s): {', '.join(missing[:5])}.")


def _live_dependencies(db: Session, task_id: str, ids: list, column) -> list:
    """`ids` checked as _require_tasks_exist does, less the ones already
    stored on the task that are gone (01/01/2027): the drawer sends the whole
    list back, and a blocker in the Recycle Bin that nobody can see or take
    off refused every other change to it."""
    found = {r[0] for r in db.query(models.Task.id).filter(models.Task.id.in_(ids)).all()}
    if any(i not in found for i in ids):
        row = db.query(column).filter(models.Task.id == task_id).first()
        stored = set((row[0] if row else None) or [])
        ids = [i for i in ids if i in found or i not in stored]
        _require_tasks_exist(db, ids)
    return ids


def _sync_reciprocal_dependencies(db: Session, t: models.Task, data: dict) -> None:
    """Keep the other end of a dependency pointing back.

    blocked_by_ids and blocking_ids are two views of one edge, and only the
    first is authoritative - _check_dependency_gate reads blocked_by_ids, so
    that side alone decides whether a task may start or finish. blocking_ids is
    what the drawer's "Blocking" panel lists.

    The reciprocal used to be written by the browser, as a SECOND request right
    after this one (TaskDetailDrawer's addDep/removeDep). Any other route to the
    same edge - the bulk endpoint, a script, or simply that second call failing
    - left the graph one-sided and the panel under-reporting. Doing it here puts
    both ends in the same transaction, and the client's now-redundant second
    call is idempotent against it.

    Only edges this payload actually changed are touched, so a task that merely
    had its title edited never rewrites its neighbours."""
    for field, mirror in (("blocked_by_ids", "blocking_ids"),
                          ("blocking_ids", "blocked_by_ids")):
        if field not in data:
            continue
        now = {i for i in (getattr(t, field) or []) if i}
        # The pre-patch value is gone from `t` by the time this runs, so the
        # other end is the source of truth for what the edge used to be: every
        # task whose mirror list still names this one.
        # Read from that one column (12/16/2026), not from every task row.
        was = {r[0] for r in db.query(models.Task.id, getattr(models.Task, mirror)).all()
               if t.id in (r[1] or [])}
        for other in db.query(models.Task).filter(
                models.Task.id.in_((now | was) - {t.id})).all():
            cur = [i for i in (getattr(other, mirror) or []) if i]
            want = sorted(set(cur) | {t.id}) if other.id in now else [i for i in cur if i != t.id]
            if want != cur:
                setattr(other, mirror, want)
                other.modified_at = now_iso()


def _require_may_move(db: Session, user: dict, task_id: str) -> None:
    """The caller may put this task into (or take it out of) a parent/subtask
    link: same company wall and visibility as opening it (_wall_task - 404 if
    not), and editor on it (require_task_role - 403 if not). Without this a
    subtask_ids PATCH could pull anyone's task, or another company's, under a
    task of the caller's own."""
    other = _wall_task(db, user, task_id)
    require_task_role(db, user, other, "editor")


def _check_hierarchy_patch(db: Session, user: dict, t: models.Task, data: dict) -> dict:
    """Refuse a PATCH that would break the subtask tree (Oct 21 2026). The
    parent half of the cycle guard is validate_task_payload's; this adds:
      * a new parent must be a live task - one that is not there leaves the
        task out of every list (a subtask is drawn under its parent only);
      * `subtask_ids` may name only live tasks, never the task itself or one
        of its own ancestors (that would make a loop);
      * the caller must be able to edit the new parent and every task newly
        listed as a subtask (_require_may_move);
      * a task newly listed as a subtask is MOVED here (Oct 22 2026): depth,
        wall and both projects as _plan_move checks them. Returns those
        plans by task id, for _apply_move once the pointers are written."""
    plans: dict = {}
    if data.get("parent_task_id") and (data["parent_task_id"] or "") != (t.parent_task_id or ""):
        if not db.query(models.Task.id).filter(models.Task.id == data["parent_task_id"]).first():
            raise HTTPException(422, _PARENT_GONE)
        _require_may_move(db, user, data["parent_task_id"])
    if "subtask_ids" in data and isinstance(data["subtask_ids"], list):
        ids = [i for i in data["subtask_ids"] if i]
        if t.id in ids:
            raise HTTPException(422, "A task cannot be its own subtask.")
        current = set(t.subtask_ids or [])
        added = [i for i in ids if i not in current]
        if added:
            _require_tasks_exist(db, added)
            parent = data["parent_task_id"] if "parent_task_id" in data else (t.parent_task_id or "")
            for child in added:
                if parent and _walk_reaches(db, [parent], child, models.Task.parent_task_id):
                    raise HTTPException(422, "That subtask would create a circular subtask chain.")
            for child in added:
                _require_may_move(db, user, child)
                row = db.query(models.Task).filter(models.Task.id == child).first()
                if row is not None and (row.parent_task_id or "") != t.id:
                    plan = _plan_move(db, user, row, t.id)
                    if plan["dest"] != plan["src"]:
                        _require_destination_projects(db, user, [plan["dest"]])
                    plans[child] = plan
        # A task taken off the list is changed too (it becomes top-level).
        listed = set(ids)
        for child in [i for i in current if i and i not in listed]:
            row = db.query(models.Task).filter(models.Task.id == child).first()
            if row is not None and (row.parent_task_id or "") == t.id:
                _require_may_move(db, user, child)
                if _is_hr_checklist_task(db, row):
                    raise HTTPException(422, "HR checklist tasks stay where the checklist puts them.")
    return plans


def _sync_hierarchy(db: Session, t: models.Task, data: dict, prev_parent: str, prev_subtasks: list) -> None:
    """Keep both ends of a parent/subtask link in step after a PATCH (Oct 21
    2026). parent_task_id is the authoritative pointer (purge, trash, the
    project walk all read it); subtask_ids is the parent's ordered list.

      * parent_task_id changed: the task leaves its old parent's list and
        joins the end of its new parent's.
      * subtask_ids changed: every task newly listed moves under this one
        (leaving its old parent's list); every task taken off the list that
        still points here becomes a top-level task.
    Only the ends this PATCH moved are touched."""
    now = now_iso()

    def _parent_now(pid):
        """The parent with its list as it is now: update_task has locked the
        row, but may have read it before waiting for the lock, and a subtask
        added meanwhile would be written over. One already changed in this
        request is current and is left alone."""
        row = db.query(models.Task).filter(models.Task.id == pid).first()
        if row is not None and not db.is_modified(row):
            db.refresh(row, ["subtask_ids"])
        return row
    if "parent_task_id" in data and (t.parent_task_id or "") != prev_parent:
        if prev_parent:
            old = _parent_now(prev_parent)
            if old is not None and t.id in (old.subtask_ids or []):
                old.subtask_ids = [x for x in old.subtask_ids if x != t.id]
                old.modified_at = now
        if t.parent_task_id:
            new = _parent_now(t.parent_task_id)
            if new is not None and t.id not in (new.subtask_ids or []):
                new.subtask_ids = list(new.subtask_ids or []) + [t.id]
                new.modified_at = now
    if "subtask_ids" in data and isinstance(data["subtask_ids"], list):
        wanted = [i for i in (t.subtask_ids or []) if i]
        before, after = set(prev_subtasks), set(wanted)
        added = [i for i in wanted if i not in before]
        removed = [i for i in prev_subtasks if i not in after]
        for child in (db.query(models.Task).filter(models.Task.id.in_(added)).all() if added else []):
            if (child.parent_task_id or "") == t.id:
                continue
            if child.parent_task_id:
                old = _parent_now(child.parent_task_id)
                if old is not None and child.id in (old.subtask_ids or []):
                    old.subtask_ids = [x for x in old.subtask_ids if x != child.id]
                    old.modified_at = now
            # Re-attached through a parent's list, not a move: whatever the
            # old parent's marker said no longer holds (task_util.inherits_privacy).
            child.parent_task_id, child.narrowed_by, child.modified_at = t.id, "", now
        for child in (db.query(models.Task).filter(models.Task.id.in_(removed)).all() if removed else []):
            if (child.parent_task_id or "") == t.id:
                # It keeps the project it reached through this task, written
                # out now that it stands on its own (Oct 22 2026).
                if not child.project_id:
                    home = project_for_task(db, child)
                    child.project_id = home.id if home is not None else ""
                child.parent_task_id, child.narrowed_by, child.modified_at = "", "", now


# ── Moving a task in the subtask tree (Neil, Oct 22 2026) ────────────────────
# "Move To..." in the drawer and the list: a subtask goes under another task
# or becomes a top-level task, and a top-level task becomes a subtask. It is
# an ordinary PATCH of parent_task_id (the hierarchy guards above) plus what a
# move means beyond the two pointers - the whole subtree goes with it into the
# destination's project, and it lands last among its new siblings.
#
# The browser walks a parent chain at most 20 levels (lib.js effectiveProjectId,
# rootParent, taskRoleFor), so a deeper tree would lose its project there.
# One number with the private-parent sight walk (task_util).
from routers.task_util import MAX_SUBTASK_DEPTH   # noqa: E402,F401


def _tree_depth(db: Session, task_id: str) -> int:
    """How many tasks sit above `task_id` (0 = top-level). Cycle-safe."""
    depth, seen, cur = 0, set(), task_id
    while cur and cur not in seen and depth <= MAX_SUBTASK_DEPTH:
        seen.add(cur)
        row = db.query(models.Task.parent_task_id).filter(models.Task.id == cur).first()
        cur = (row[0] or "") if row else ""
        if cur:
            depth += 1
    return depth


def _subtree_rows(db: Session, root_id, fresh: bool = False) -> tuple:
    """Every task under `root_id` - trashed ones too, so a subtask binned
    before the move comes back (restore_task_tree) in the project its parent
    is in by then - and how many levels deep the live part goes. `root_id`
    may be a list (bulk Move To): the rows under any of them, the roots
    themselves left out. `fresh`: re-read rows this session already holds."""
    roots = [root_id] if isinstance(root_id, str) else list(root_id)
    seen, frontier, out, height = set(roots), roots, [], 0
    q = db.query(models.Task).execution_options(include_deleted=True)
    if fresh:
        q = q.populate_existing()
    while frontier:
        kids = [k for k in q.filter(models.Task.parent_task_id.in_(frontier)).all() if k.id not in seen]
        if any(not k.deleted_at for k in kids):
            height += 1
        frontier = []
        for k in kids:
            seen.add(k.id)
            out.append(k)
            frontier.append(k.id)
    return out, height


def _is_hr_checklist_task(db: Session, t) -> bool:
    """An HR checklist's task (Oct 22 2026): a step's subtask (linked from
    HrChecklistItem.task_id) or the parent task the checklist sync keeps over
    those steps. The sync owns where they sit - Move To never moves one, nor
    puts anything under one."""
    if t is None:
        return False
    if getattr(t, "hr_checklist", False):
        return True
    kids = [r[0] for r in db.query(models.Task.id).filter(models.Task.parent_task_id == t.id).all()]
    return db.query(models.HrChecklistItem.id).filter(
        models.HrChecklistItem.task_id.in_([t.id, *kids])).first() is not None


def _require_open_up_for_move(db: Session, user: dict, rows: list, dest_id: str,
                              new_parent=None, check_dest: bool = True) -> tuple:
    """A move never makes a restricted row more visible than it was (Oct 22
    2026). Into another project, a restricted row becomes visible to that
    project's people - the same widening as opening it to the organization,
    so it takes the same person (_may_open_up: a manager, its owner or
    creator, or an editor of the project it is in now) for EVERY restricted
    row that goes, or the whole move is refused (`check_dest`: the move
    changes project).
    Under a private parent - with or without a project - a row private only
    because of the task above it (task_util.inherits_privacy) would be seen
    by the NEW parent's people through the chain. That is the same widening,
    judged row by row the same way: returns (follows, clear) - whether the
    moved task's marker may follow it to the new parent, and the ids of the
    subtree rows whose marker must go because the mover may not open them up
    (each then stays private to its own people). Never skipped for a parent
    with no project."""
    moved = rows[0] if rows else None
    private_dest = new_parent is not None and (new_parent.access_level or "org") != "org"
    follows = bool(moved is not None and private_dest
                   and (moved.access_level or "org") != "org"
                   and (moved.narrowed_by or "") and _may_open_up(db, user, moved))
    clear = set()
    if private_dest:
        for row in rows[1:]:
            if not row.deleted_at and inherits_privacy(row) and not _may_open_up(db, user, row):
                clear.add(row.id)
    if check_dest and dest_id:
        for row in rows:
            if row.deleted_at or (row.access_level or "org") == "org":
                continue
            if not _may_open_up(db, user, row):
                raise HTTPException(403, _PRIVATE_MOVE_REFUSED)
    return follows, clear


def _plan_move(db: Session, user: dict, t: models.Task, new_parent_id: str, project_hint=None) -> dict:
    """Check a move of `t` - and everything under it - to `new_parent_id`
    ('' = a top-level task), and say what it changes. The new parent's own
    checks (live, the caller can see and edit it, no loop) are
    _check_hierarchy_patch's and validate_task_payload's; this adds:
      * HR checklist tasks are the checklist sync's - never moved, never a
        new parent;
      * depth and loops (_check_move_shape - run again once the rows are
        locked, as two crossing moves could otherwise make a loop);
      * the company wall: while it is up a task moves only under a task of
        its own company, so a subtree never straddles two tenants;
      * leaving a project takes editor on it by the project's own roles -
        being assigned a task is a grant to do the work, not to take it out
        of its project. Editor on the project it joins is checked by the
        caller (_check_update_access / _require_destination_projects);
      * no restricted row becomes more visible (_require_open_up_for_move).
    `project_hint`: where a task made top-level lands (default: the project
    it is in now). Returns {parent, src, dest, subtree, new_parent}."""
    if _is_hr_checklist_task(db, t):
        raise HTTPException(422, "HR checklist tasks stay where the checklist puts them.")
    src = project_for_task(db, t)
    src_id = src.id if src is not None else ""
    parent = None
    if new_parent_id:
        parent = db.query(models.Task).filter(models.Task.id == new_parent_id).first()
        if parent is None:
            raise HTTPException(422, _PARENT_GONE)
        if _is_hr_checklist_task(db, parent):
            raise HTTPException(422, "A task cannot move under an HR checklist task.")
        import auth
        if auth._company_walls_on(db) and row_company(db, parent) != row_company(db, t):
            raise HTTPException(422, "A task can only move under a task of the same company.")
        dest = project_for_task(db, parent)
        dest_id = dest.id if dest is not None else ""
    else:
        dest_id = src_id if project_hint is None else (project_hint or "")
    plan = {"parent": parent, "src": src_id, "dest": dest_id, "new_parent": new_parent_id or ""}
    _check_move_shape(db, t, plan)
    if dest_id != src_id and src is not None:
        require_project_access(db, user, src, "editor")
    # A punch item never leaves its job's list this way without a job manager
    # (01/01/2027): a parent's subtask list could pull one off, and so could
    # moving the task above it to another project.
    import construction_tasks
    for row in ([t] if plan["new_parent"] else []) + (plan["subtree"] if dest_id != src_id else []):
        if not row.deleted_at:
            construction_tasks.guard_task_change(db, row, user, {"section_id": ""})
    plan["old_parent"] = t.parent_task_id or ""
    plan["marker_follows"], plan["clear_markers"] = _require_open_up_for_move(
        db, user, [t, *plan["subtree"]], dest_id, new_parent=parent, check_dest=dest_id != src_id)
    return plan


def _check_move_shape(db: Session, t: models.Task, plan: dict) -> None:
    """The move's loop and depth checks, against the rows as stored right now
    (column reads, so a row changed by another request since this session
    loaded it is seen as it is). Run when the move is planned and again once
    its rows are locked: X-under-P and P-under-X landing together would
    otherwise both pass and leave a loop nobody can see. Refreshes
    plan["subtree"]."""
    subtree, height = _subtree_rows(db, t.id)
    plan["subtree"] = subtree
    pid = plan["new_parent"]
    if not pid:
        return
    if pid == t.id or pid in {r.id for r in subtree} or _walk_reaches(db, [pid], t.id, models.Task.parent_task_id):
        raise HTTPException(422, "A task cannot move under itself or one of its own subtasks.")
    if _tree_depth(db, pid) + 1 + height > MAX_SUBTASK_DEPTH:
        raise HTTPException(422, f"Subtasks can nest at most {MAX_SUBTASK_DEPTH} levels deep.")


def _check_move_section(db: Session, section_id: str, project_id: str) -> None:
    """A task made top-level is filed into a section of its own project only."""
    if not section_id:
        return
    sec = db.query(models.TaskSection).filter(models.TaskSection.id == section_id).first()
    if sec is None or (sec.project_id or "") != (project_id or ""):
        raise HTTPException(422, "That section is not in this task's project.")


def _check_own_section(db: Session, t: models.Task, data: dict) -> None:
    """A section named in an edit belongs to the task's own project, or to
    one the task is also in (01/01/2027: another project's was stored, and
    the task stood in a group no screen shows)."""
    sid = data.get("section_id") or ""
    if not sid or sid == (t.section_id or ""):
        return
    home = (data["project_id"] if "project_id" in data else t.project_id) or ""
    if not home and t.parent_task_id:
        p = project_for_task(db, t)
        home = p.id if p is not None else ""
    extras = data["project_ids"] if data.get("project_ids") is not None else t.project_ids
    sec = db.query(models.TaskSection.project_id).filter(models.TaskSection.id == sid).first()
    if sec is None or (sec[0] or "") not in {home, *(extras or [])}:
        raise HTTPException(422, "That section is not in this task's project.")


def _narrow_to_parent(level, parent) -> str:
    """A subtask is never more visible than its parent (Oct 22 2026): an
    org-wide (or unset) level under a private parent becomes the parent's
    level; anything else stays as it is. Used by _create_task and moves."""
    mine = level or "org"
    theirs = (getattr(parent, "access_level", None) or "org") if parent is not None else "org"
    return theirs if (mine == "org" and theirs != "org") else mine


def _cascade_level(db: Session, user: dict, t: models.Task, prev_level: str,
                   keep_private: bool = False) -> list:
    """What `t`'s own level change does to the tasks under it (Oct 22 2026).

    Made private (org -> restricted): every org-wide row of its subtree goes
    private too - a subtask is never more visible than its parent
    (_narrow_to_parent) - and is marked private BECAUSE of the task right
    above it (narrowed_by = its parent; task_util.inherits_privacy), so the
    people who see `t` still see it. A row already private keeps its level
    and its own marker.
    Opened again (restricted -> org): the rows private only because of the
    task above them come back, top down - never one somebody made private by
    hand (that clears the marker), never one under a task still private.
    The subtree is read, then `t` and it are locked in ONE id-ordered call
    (_lock_task_rows), and read again under the lock (a subtask added
    meanwhile is locked as well), so a concurrent edit of one of them is
    seen, never overwritten. One activity row on `t` says how many
    went (their ids in its field_change). Returns the ids changed (the caller
    fires one realtime event for them).
    `keep_private` (opening again only - "Keep Them Private", Oct 23 2026):
    the rows that would come back stay private instead and become private by
    hand (the marker cleared - _pin_private), so a later change of `t`
    leaves them alone; the rows under them keep following them."""
    now_level = t.access_level or "org"
    if prev_level == now_level or "org" not in (prev_level, now_level):
        return []
    # Keeping them private is a choice about OPENING again only; sent with a
    # make-private edit it is ignored (that edit narrows the subtree the
    # usual way - ignoring the flag never widens anything).
    keep_private = keep_private and now_level == "org"
    ids = [r.id for r in _subtree_rows(db, t.id)[0]]
    if not ids:
        return []
    _lock_task_rows(db, [t.id, *ids])          # one call: every row in id order
    # Read again under the lock; a subtask added meanwhile is locked too.
    now_ids = [r.id for r in _subtree_rows(db, t.id)[0]]
    fresh = [i for i in now_ids if i not in set(ids)]
    if fresh:
        _lock_task_rows(db, fresh)
    ids = now_ids
    rows = (db.query(models.Task).execution_options(include_deleted=True)
            .filter(models.Task.id.in_(ids)).populate_existing().all())
    by_id = {r.id: r for r in rows}
    stamp = now_iso()
    changed = []
    if now_level != "org":
        for r in rows:
            if (r.access_level or "org") == "org":
                r.access_level, r.narrowed_by = now_level, (r.parent_task_id or "")
                changed.append(r)
        what = "made private too"
    else:
        level = {t.id: "org"}
        for rid in ids:                       # _subtree_rows is top down
            r = by_id.get(rid)
            if r is None:
                continue
            pid = r.parent_task_id or ""
            above = level.get(pid) or ((by_id[pid].access_level or "org") if pid in by_id else "restricted")
            if keep_private and r.deleted_at:
                # A trashed row is left as it is - it follows the usual rules
                # when restored - and so is everything under it.
                level[r.id] = r.access_level or "org"
                continue
            if inherits_privacy(r) and above == "org":
                if keep_private:
                    r.narrowed_by = ""
                else:
                    r.access_level, r.narrowed_by = "org", ""
                changed.append(r)
            level[r.id] = r.access_level or "org"
        what = "kept private" if keep_private else "opened to everyone again"
    if not changed:
        return []
    joined = _pin_private(db, user, changed) if keep_private else []
    for r in changed:
        if not r.deleted_at:
            r.modified_at = stamp
    n = len(changed)
    t.activity_ids = list(t.activity_ids or []) + [log_activity(
        db, type="subtasks_access", actor_email=user["email"], entity_id=t.id, entity_code=t.code,
        entity_title=t.title, detail=f"{n} subtask{'s' if n != 1 else ''} {what}"
        + (f", joined {len(joined)} as a collaborator" if joined else ""),
        change={"subtaskIds": [r.id for r in changed], "to": now_level if not keep_private else "restricted",
                **({"kept": True} if keep_private else {})})]
    return [r.id for r in changed]


def _pin_private(db: Session, user: dict, rows: list) -> list:
    """Keep these subtasks private by hand (Oct 23 2026, Keep Private): the
    caller has already cleared each one's narrowed_by, so the people who saw
    it only through the task above it (task_util.inherits_privacy) lose that
    sight - the point of the choice. The person making it never does: one who
    would no longer see a row by its own grants (task_is_visible - the rule
    the lists apply, never the project hop a single read allows) is added to
    its collaborators, so nobody locks themselves out of what they just
    protected - never on a row over their company wall. A manager sees
    everything and is never added; nor is an
    external, who never saw a row through the task above it (task_is_visible)
    and so loses nothing - adding one would hand a guest rows they never
    had. Returns the rows they were added to."""
    if is_manager(user) or user.get("external"):
        return []
    me = (user.get("email") or "").strip().lower()
    if not me:
        return []
    # Never across the company wall: a row the person's company scope does not
    # admit is not theirs to join (wall_tasks; a no-op with the walls off).
    inside = {r.id for r in wall_tasks(db, user, rows)}
    visible = None
    added = []
    for r in rows:
        if r.id not in inside:
            continue
        if task_is_visible(r, user, set()):
            continue
        if visible is None:
            visible = visible_project_ids(db, user)
        if task_is_visible(r, user, visible):
            continue
        r.follower_emails = list(r.follower_emails or []) + [me]
        added.append(r)
    return added


def _copy_level(src, new_parent) -> tuple:
    """(level, narrowed_by) for a COPY of `src` made under `new_parent` (the
    next occurrence of a repeating task, its carried subtasks): never wider
    than the new parent (_narrow_to_parent), and private-because-of-the-parent
    (task_util.inherits_privacy) when that is why it is private - narrowed
    here, or the source already was."""
    level = _narrow_to_parent(src.access_level, new_parent)
    inherited = (new_parent is not None and level != "org"
                 and ((src.access_level or "org") == "org" or inherits_privacy(src)))
    return level, (new_parent.id if inherited else "")


def _project_changes(db: Session, t: models.Task, dest: str) -> bool:
    """Does filing `t` in project `dest` really change its project? A subtask
    with none of its own is already in its parent's."""
    if (t.project_id or "") == dest:
        return False
    if t.project_id or not t.parent_task_id:
        return True
    home = project_for_task(db, t)
    return (home.id if home is not None else "") != dest


def _refiled_with(db: Session, user: dict, moving: list, dest: str) -> list:
    """The rows under `moving` that a plain change of project (the Project
    cell, bulk Move To) takes along, locked in id order and checked before
    anything is written: the caller must be allowed to open up every
    restricted one, as for a move to a new parent (_require_open_up_for_move)."""
    ids = [t.id for t in moving]
    rows = _subtree_rows(db, ids)[0] if ids else []
    if not rows:
        return []
    _lock_task_rows(db, ids + [r.id for r in rows])
    rows = _subtree_rows(db, ids, fresh=True)[0]   # as they are under the lock
    _require_open_up_for_move(db, user, [r for r in rows if r.project_id != dest], dest)
    return rows


def _refile_subtree(db: Session, user: dict, rows: list, dest: str, now: str) -> None:
    """Take a task's subtree into the project the task went to: every row that
    names a project names the new one (a blank one keeps reaching it through
    its parent) and leaves the old project's section and team, on its own
    field history. A row already in `dest` stays as it is."""
    for row in rows:
        if dest and row.project_id == dest:
            continue
        before = task_history.snapshot(row)
        if row.project_id:
            row.project_id = dest
            row.project_ids = _extra_project_ids(row.project_ids, dest)
        row.section_id = ""
        row.team_id = ""
        if not row.deleted_at:
            row.modified_at = now
        task_history.record(db, row, before, user["email"], only={"projectId", "sectionId"})


def _apply_move(db: Session, user: dict, t: models.Task, plan: dict, now: str,
                section_id=None, keep_team: bool = False, place: bool = True,
                history_self: bool = False) -> str:
    """What a move does beyond the parent pointers (_sync_hierarchy keeps
    those), on rows already locked:
      * `t` lands LAST among its new siblings, or at the end of its
        project's manual order as a top-level task (`place`; an Undo sends
        the position it had instead);
      * a subtask carries no section; a top-level task goes into `section_id`
        (or none, when it changed project), and names its project outright -
        a subtask that only reached it through its parent fills it in here,
        after the checks, as no project changes;
      * into another project, the whole subtree goes with it - every row that
        names a project names the new one (a blank one keeps reaching it
        through its parent), and leaves the old project's section and team;
      * a "skip this occurrence" rule only means something under a repeating
        parent, so a task made top-level drops it.
    A move never leaves a row more visible than the task it now sits under
    (Oct 22 2026): under a private parent, `t` and every row of its subtree
    that was org-wide take the parent's level (_narrow_to_parent); a row
    already private keeps its own, and nothing is ever widened. Each row it
    touches is stamped modified, so GET /tasks/delta hands it to every other
    open client. Each subtree row's project / section move goes into its
    field history (Oct 22 2026) - `t`'s own is recorded by the edit that moved
    it, unless `history_self` (a child moved by its parent's edit).
    Returns the activity id."""
    parent, src, dest = plan["parent"], plan["src"], plan["dest"]
    moved_project = dest != src
    tracked = {"projectId", "sectionId"}
    self_before = task_history.snapshot(t) if history_self else None
    if parent is not None:
        if place:
            sibs = [r[0] for r in db.query(models.Task.position)
                    .filter(models.Task.parent_task_id == parent.id, models.Task.id != t.id).all()]
            t.position = max([float(p or 0) for p in sibs] + [0.0]) + 1
        t.section_id = ""
    else:
        if place:
            t.position = time.time()
        if section_id is not None:
            t.section_id = section_id or ""
        elif moved_project:
            t.section_id = ""
        rec = t.recurrence if isinstance(t.recurrence, dict) else None
        if rec and rec.get("skip") and not rec.get("freq"):
            t.recurrence = None
        if not moved_project and not t.project_id and dest:
            t.project_id = dest
            t.project_ids = _extra_project_ids(t.project_ids, dest)
    if moved_project:
        t.project_id = dest
        t.project_ids = _extra_project_ids(t.project_ids, dest)
        if not keep_team:
            t.team_id = ""
        _refile_subtree(db, user, plan["subtree"], dest, now)
    if self_before is not None:
        task_history.record(db, t, self_before, user["email"], only=tracked)
    narrowed = False
    # A new parent: the moved task's "private because of its parent" marker
    # (task_util.inherits_privacy) is judged again - whatever it names, even
    # the new parent itself (a stale one). It follows only when _plan_move
    # allowed it (_require_open_up_for_move), else it is cleared and the task
    # stays private to its own people. Rows below that the mover may not
    # open up lose theirs the same way.
    if plan.get("old_parent", t.parent_task_id or "") != (parent.id if parent is not None else ""):
        if t.narrowed_by or "":
            t.narrowed_by = parent.id if (parent is not None and plan.get("marker_follows")) else ""
        for row in plan["subtree"]:
            if row.id in (plan.get("clear_markers") or ()):
                row.narrowed_by = ""
    if parent is not None:
        for row in [t, *plan["subtree"]]:
            level = _narrow_to_parent(row.access_level, parent)
            if level != (row.access_level or "org"):
                # Made private by this move: private because of the task
                # above it - `parent` for `t`, its own parent below.
                row.access_level, narrowed = level, True
                row.narrowed_by = parent.id if row is t else (row.parent_task_id or "")
                if row is not t and not row.deleted_at:
                    row.modified_at = now
    # The parent is named only when everybody who sees this task's history
    # may see it: a private parent's code is not this task's to give away.
    if parent is None:
        detail = "made this a top-level task"
    elif (parent.access_level or "org") == "org" and parent.code:
        detail = f"moved this task under {parent.code}"
    else:
        detail = "moved this task under another task"
    if narrowed:
        detail += " - now private, like the task it is under"
    return log_activity(db, type="moved", actor_email=user["email"], entity_id=t.id,
                        entity_code=t.code, entity_title=t.title, detail=detail)


def _is_starting(prev_status: str, new_status: str) -> bool:
    """Has the task just LEFT Not Started - i.e. did work begin on it?

    One definition, shared by the dependency gate below (FS/SS block a task from
    starting) and the automatic start date in _autostamp_start. They were about
    to be two copies of the same comparison, and a module where "started" means
    one thing to dependencies and another to the timeline is a module where the
    Gantt and the blockers disagree about the same task."""
    return prev_status == "not_started" and new_status != "not_started"


def _today_for(db: Session, email: str, at: str = "") -> str:
    """The date (YYYY-MM-DD) on this person's own clock - now, or at the stored
    UTC instant `at`. The zone is item_due.zone_for's (the one they set, else
    their shift's, else their company's, else California), read once a
    request. A start date and a "30 days after it was finished" are days a
    person reads off their own calendar: the UTC date is tomorrow's from
    4:00 PM in California (12/16/2026)."""
    import item_due
    import request_memo
    em = (email or "").strip().lower()
    tz = request_memo.get(db, f"task_zone:{em}", lambda: item_due.zone_for(db, em))
    when = None
    if at:
        try:
            when = datetime.fromisoformat(str(at).replace("Z", "+00:00"))
        except ValueError:
            when = None
    return item_due.local_today(tz, when).isoformat()


def _autostamp_start(t: models.Task, prev_status: str, new_status: str, today) -> bool:
    """Stamp today as the start date the first time a task leaves Not Started.
    `today` is asked for the date only when one is written (_today_for).

    The Timeline column is a start->due range, but until now the ONLY way to get
    a start date was to open that cell and type one, so in practice nothing had
    one and every Gantt bar was a one-day stub (Sagar, Sept 7). Moving a task off
    Not Started is the moment work began, so that is when the date is recorded.

    Never overwrites: a date somebody set by hand - or one that came in from
    Asana, or one this function stamped on an earlier trip through Not Started -
    is the truth about when the work started, and a re-open must not rewrite it.

    Deliberately NOT clamped to the due date. A task started after it was due
    gets a range that reads backwards, and that is exactly what happened; hiding
    it behind a "sensible" date would be inventing history.

    Runs on every path that writes a status - single PATCH and bulk - because a
    board drag and a checkbox are the same event to the person doing it."""
    if t.start_on or not _is_starting(prev_status, new_status):
        return False
    # The day on the clock of the person who moved it (_today_for) - NOT
    # date.today(), which is server-LOCAL, and not the UTC date, which is
    # already tomorrow's from 4:00 PM in California. create_task writes the
    # same day the same way, so a task created In Progress and a task moved to
    # In Progress a second apart get one start date (caught at 02:52 IST on
    # 2026-09-08, when the two used different clocks).
    t.start_on = today()
    return True


def _check_dependency_gate(db: Session, t: models.Task, prev_status: str, prev_completed: bool,
                            new_status: str, new_completed: bool,
                            assume_done: frozenset = frozenset()) -> None:
    """Enforce blockedBy relationship types before a status/completion change lands.
    FS/SS gate the task *starting* (leaving not_started); FF/SF gate it *finishing*
    (completed). 'Started' on the blocker means it has left not_started OR is
    completed. Raises 400 with a message naming the still-blocking task.
    `assume_done`: blockers being completed in the same bulk call that have
    passed their own gate - they count as completed (bulk_update only)."""
    if not t.blocked_by_ids:
        return
    starting_now = _is_starting(prev_status, new_status)
    completing_now = (not prev_completed) and new_completed
    if not (starting_now or completing_now):
        return
    dep_types = t.dependency_types or {}
    blockers = {b.id: b for b in db.query(models.Task).filter(models.Task.id.in_(t.blocked_by_ids)).all()}
    for blocker_id in t.blocked_by_ids:
        blocker = blockers.get(blocker_id)
        if not blocker:
            continue
        dep_type = dep_types.get(blocker_id, "FS")
        blocker_started = blocker.status != "not_started" or blocker.completed or blocker_id in assume_done
        blocker_completed = bool(blocker.completed) or blocker_id in assume_done
        # Title, never the code: task numbers are not shown anywhere in the
        # module, so "Blocked by TASK-1983" would name something the reader
        # has no way to find.
        name = blocker.title or "another task"
        if dep_type == "FS" and (starting_now or completing_now) and not blocker_completed:
            raise HTTPException(400, f"Blocked by {name}: finish it before starting or completing this task (Finish → Start).")
        if dep_type == "SS" and starting_now and not blocker_started:
            raise HTTPException(400, f"Blocked by {name}: start it before starting this task (Start → Start).")
        if dep_type == "FF" and completing_now and not blocker_completed:
            raise HTTPException(400, f"Blocked by {name}: finish it before completing this task (Finish → Finish).")
        if dep_type == "SF" and completing_now and not blocker_started:
            raise HTTPException(400, f"Blocked by {name}: start it before completing this task (Start → Finish).")


# ── Completion: `status` and `completed` are one fact in two columns ─────────
# They must never disagree. A task whose status is "completed" while its
# `completed` flag is False renders with an empty circle and no strikethrough
# while sitting in the Completed group - and, worse, task_notify's due scan
# filters on `completed`, so it keeps sending "this task is overdue" about work
# that is finished.
#
# update_task got this right and was the only one that did. create_task hardcoded
# completed=False next to whatever status it was handed, and bulk_update wrote
# `status` through a plain setattr. Both were reachable from the UI: the
# "+ Add task…" row inside a group inherits that group's status, so adding a task
# under the Completed heading created exactly this state, as did the multi-select
# Status dropdown. One rule, three callers, no room to drift.

def _resolve_completed(data: dict, prev_completed: bool) -> bool:
    """What `completed` should become, given a payload and the current value.

    A status set to anything OTHER than completed, with no explicit `completed`
    in the same payload, means the task is being reopened - otherwise the flag
    stuck True and list/board views kept the task parked in Completed."""
    if "status" in data and data["status"] != "completed" and "completed" not in data:
        return False
    return bool(data.get("completed", prev_completed)) or (data.get("status") == "completed")


def _apply_completion(t: models.Task, new_completed: bool, prev_completed: bool,
                      prev_status: str = "") -> None:
    """Land `completed` on the task and drag `status` and `completed_at` with it.
    `prev_status`, when the caller has it, is the status before this edit."""
    if new_completed == prev_completed:
        # A Missed occurrence marked Completed is finished late (12/16/2026):
        # Missed already carries completed = True with NO completion time
        # (_close_as_missed), so the flag does not move and nothing stamped
        # when it was done - it read Completed and was never counted as work.
        if new_completed and prev_status == MISSED and t.status == "completed" and not t.completed_at:
            t.completed_at = now_iso()
        return
    t.completed = new_completed
    if new_completed:
        t.completed_at = now_iso()
        if t.status != "completed":
            t.status = "completed"
    else:
        t.completed_at = ""
        if t.status in ("completed", MISSED):
            t.status = "not_started"
        # An occurrence that already made its next copy is an older open copy
        # once it is reopened, which the hourly scan closes as Missed. Someone
        # wants this one open: the same marker a reopened Missed copy carries.
        rec = t.recurrence if isinstance(t.recurrence, dict) else {}
        if rec.get("nextOccurrenceId") and not rec.get("closedAsMissed"):
            t.recurrence = {**rec, "closedAsMissed": now_iso()}


# ── The completion path, shared ──────────────────────────────────────────────
# A person ticking a task done (update_task) and an automation rule closing it
# on its due date (task_automation.run_scheduled) are the same event, so they
# run the same three steps: land the flag (+ the HR checklist), log it, then
# roll the series forward and tell the ticket. None of them fires automation
# rules - the engine never chains (task_automation.py).

def _land_completion(db: Session, t: models.Task, new_completed: bool, prev_completed: bool,
                     actor_email: str, exclude_ids=None, prev_status: str = "") -> None:
    """_apply_completion, plus the HR checklist steps that follow the task:
    an HR checklist task closes (or reopens) its checklist steps (Oct 20).
    `exclude_ids`: the tasks whose field history the caller records itself
    (default: `t`) - the checklist sync records only the others.
    A construction punch item needs its Done photo first, whichever door
    closes it (construction_tasks.punch_needs_photo, 12/04/2026) - 422."""
    if new_completed and not prev_completed:
        import construction_tasks
        if construction_tasks.punch_needs_photo(db, t):
            raise HTTPException(status_code=422, detail=construction_tasks.PUNCH_PHOTO_NEEDED)
    elif prev_completed and not new_completed:
        import construction_tasks
        construction_tasks.punch_reopened(db, t)   # the next Done needs a new photo (12/29/2026)
    _apply_completion(t, new_completed, prev_completed, prev_status)
    if bool(new_completed) != bool(prev_completed):
        import hr_checklists
        hr_checklists.task_completed(db, t, bool(new_completed), actor_email, exclude_ids=exclude_ids)


def _log_completed(db: Session, t: models.Task, actor_email: str) -> str:
    """The "completed this task" activity row. Returns its id for the caller
    to put on t.activity_ids (update_task rebuilds that list itself)."""
    return log_activity(db, type="completed", actor_email=actor_email,
                        entity_id=t.id, entity_code=t.code, entity_title=t.title,
                        detail="completed this task")


def _after_completed(db: Session, t: models.Task, user: dict, prev_completed: bool,
                     spawn_as: Optional[dict] = None, notify: bool = True,
                     carry_open=frozenset(), pending: Optional[dict] = None) -> Optional[models.Task]:
    """What a completion sets off once it has landed: a recurring task rolls
    forward to its next occurrence, and a ticket's task tells its ticket.
    `spawn_as` is who the next occurrence is created by when that is not the
    person who completed it (an automation rule has no person). `notify`
    False leaves the bells to the caller - bulk_update sends the "Recurring
    Task Due" bell once per person and the ticket's "All Tasks ... Done" once
    per ticket for the whole batch. `carry_open`: see _carry_subtasks;
    `pending`: see _task_by_id.
    Returns the new occurrence, if any. Does not commit."""
    if not (t.completed and not prev_completed):
        return None
    spawned = _spawn_next_occurrence(db, t, spawn_as or user, notify=notify, carry_open=carry_open,
                                     pending=pending)
    if t.source_ticket_id:
        _tell_ticket_task_done(db, t, user, notify=notify)
    return spawned


# ── Recurrence: occurrence generation ────────────────────────────────────────
# recurrence = {freq, interval, daysOfWeek?, dayOfMonth?, weekOfMonth?, weekday?,
#               monthOfYear?, unit?, daysAfterCompletion?, until?, count?}
#   freq: daily | weekly | monthly | yearly | periodic | custom
#   daysOfWeek: frontend-index list (0=Sunday..6=Saturday) - weekly, and custom
#               with unit='week'. `dayOfWeek` (singular) is read as a one-item
#               fallback for series created before multi-day weekly existed.
#   unit: day|week|month|year - custom only, borrows the matching freq's cadence.
#   dayOfMonth: 1-31, or -1 for the last day of the month (monthly / custom
#               month). A day past the month's end lands on its last day.
#   weekOfMonth + weekday: "the 4th Friday", "the last Wednesday" (Oct 13 2026,
#               Asana parity) - weekOfMonth 1-5 or -1 for the last one, weekday
#               0=Sunday..6=Saturday. Wins over dayOfMonth when both are set.
#               Monthly / custom month, and yearly / custom year, where
#               monthOfYear (1-12, else the due date's month) says which month:
#               "the 4th Thursday of November".
#   periodic ignores everything above except daysAfterCompletion: the next due
#   date is N days after THIS occurrence's completed_at, not a calendar date -
#   see the base_iso branch in _spawn_next_occurrence below.
# until/count are the end condition. `count` on an instance means "occurrences
# remaining, this one inclusive" - decremented each time the next occurrence is
# spawned, so a series with count=N produces exactly N tasks.
# Two more keys are the server's own (_MOVE_KEYS, 12/31/2026), never the
# sender's, and go when the rule itself changes (_same_rule):
#   scheduledOn: the date this occurrence had before somebody moved it
#               (_keep_schedule). The next one is counted from it.
#   anchorDay:  the day a month or year rule that names none began on, when a
#               short month may cut it off (02/29, the 31st).
def _add_months(d: date, n: int) -> date:
    m = d.month - 1 + n
    y = d.year + m // 12
    m = m % 12 + 1
    return date(y, m, min(d.day, calendar.monthrange(y, m)[1]))


def _nth_weekday(year: int, month: int, week: int, weekday: int) -> date:
    """The `week`-th `weekday` of a month: week 1-5, or -1 for the last one;
    weekday 0=Sunday..6=Saturday (the frontend's numbering). A 5th that the
    month does not have falls back to its last one, the way Asana does."""
    target = (int(weekday) - 1) % 7                 # Sun=0 -> Python Mon=0
    last = calendar.monthrange(year, month)[1]
    if int(week) < 0:
        d = date(year, month, last)
        return d - timedelta(days=(d.weekday() - target) % 7)
    d = date(year, month, 1)
    d += timedelta(days=(target - d.weekday()) % 7)
    d += timedelta(weeks=max(1, int(week)) - 1)
    return d if d.month == month else d - timedelta(weeks=1)


def _weekday_rule(rec: dict):
    """(weekOfMonth, weekday) when the rule is an nth-weekday one, else None."""
    wk, wd = rec.get("weekOfMonth"), rec.get("weekday")
    if wk in (None, "") or wd in (None, ""):
        return None
    try:
        return int(wk), int(wd)
    except (TypeError, ValueError):
        return None


def _next_monthly_due(base: date, rec: dict, interval: int) -> date:
    rule = _weekday_rule(rec)
    if rule:
        # This month's date first, when it is still ahead: a task due 10/01
        # set to "the 4th Friday" next falls on 10/23, not in November. Then
        # `interval` months on. Always after `base`, so the daily roll-forward
        # (which steps this until it passes today) always moves.
        here = _nth_weekday(base.year, base.month, *rule)
        if here > base:
            return here
        m = _add_months(base.replace(day=1), interval)
        return _nth_weekday(m.year, m.month, *rule)
    nxt = _add_months(base, interval)
    dom = rec.get("dayOfMonth") or rec.get("anchorDay")
    if dom:
        last = calendar.monthrange(nxt.year, nxt.month)[1]
        day = last if int(dom) < 0 else min(int(dom), last)
        nxt = date(nxt.year, nxt.month, day)
    return nxt


def _next_yearly_due(base: date, rec: dict, interval: int) -> date:
    rule = _weekday_rule(rec)
    if rule:
        month = int(rec.get("monthOfYear") or base.month)
        here = _nth_weekday(base.year, month, *rule)
        if here > base:
            return here
        return _nth_weekday(base.year + interval, month, *rule)
    nxt = _add_months(base, 12 * interval)
    day = rec.get("anchorDay")
    return nxt.replace(day=min(int(day), calendar.monthrange(nxt.year, nxt.month)[1])) if day else nxt


def _next_weekly_due(base: date, rec: dict, interval: int) -> date:
    """The next selected weekday after `base` for an "every N weeks on these
    days" rule. The rest of `base`'s own week comes first; once its days are
    used up the rule jumps `interval` weeks to the first selected day of that
    week. Weeks run Sunday-Saturday, the order of the S M T W T F S picker.

    It used to take the nearest selected day and THEN add (interval - 1)
    weeks, which is right for one day but drifts with several: "every 2 weeks
    on Mon and Thu" went Mon 10/19 -> Thu 10/29 -> Mon 11/09 instead of
    Mon 10/19 -> Thu 10/22 -> Mon 11/02 (Oct 13 2026)."""
    days = rec.get("daysOfWeek")
    if not days and rec.get("dayOfWeek") is not None:
        days = [rec.get("dayOfWeek")]           # legacy single-day series
    if not days:
        return base + timedelta(weeks=interval)
    picked = sorted({int(d) % 7 for d in days})   # frontend Sun=0..Sat=6
    sun_index = (base.weekday() + 1) % 7          # Python Mon=0 -> Sun=0
    week_start = base - timedelta(days=sun_index)
    later = [d for d in picked if d > sun_index]
    if later:
        return week_start + timedelta(days=later[0])
    return week_start + timedelta(weeks=interval, days=picked[0])


def _next_due(base_iso: str, rec: dict) -> str:
    """Next due date (YYYY-MM-DD) after `base_iso`, per the recurrence rule.
    Never called for freq='periodic' - that one has no calendar cadence to
    compute here (see _spawn_next_occurrence). "" at the end of the calendar:
    a task due 12/31/9999 has no next date."""
    try:
        base = datetime.strptime((base_iso or "")[:10], "%Y-%m-%d").date()
    except ValueError:
        base = date.today()
    if base.year >= 9000:
        return ""
    freq = rec.get("freq")
    interval = max(1, int(rec.get("interval") or 1))
    # Custom borrows day/week/month/year cadence from `unit` instead of `freq`.
    cadence = rec.get("unit") or "day" if freq == "custom" else freq
    if cadence in ("weekly", "week"):
        return _next_weekly_due(base, rec, interval).isoformat()
    if cadence in ("monthly", "month"):
        return _next_monthly_due(base, rec, interval).isoformat()
    if cadence in ("yearly", "year"):
        return _next_yearly_due(base, rec, interval).isoformat()
    # daily/day (and any unknown cadence) → advance whole days
    return (base + timedelta(days=interval)).isoformat()


# ── Moving one date never moves the schedule (Neil, 12/31/2026) ──────────────
# "The series keeps its original schedule": a Friday task moved up to Thursday
# is next due the Friday of the week after, and the 15th's task pushed to
# 11/02 is next due 11/15. The date an occurrence had before its first move is
# kept on its rule (scheduledOn) by ONE listener on the due date, whichever
# path moves it (the drawer, a drag, a batch, a rule, an approval); a row with
# none has not been moved. A new rule starts from the date the task has.
_MOVE_KEYS = ("scheduledOn", "anchorDay")
_MAX_STEPS = 20_000   # a daily rule moved 50 years on; then it restarts from the new date


@event.listens_for(models.Task.due_on, "set", active_history=True)
def _keep_schedule(t, new, old, _initiator):
    rec = t.recurrence
    if (not isinstance(rec, dict) or rec.get("freq") not in _SCHEDULED_FREQS or not isinstance(old, str)
            or not sa_inspect(t).persistent):
        return   # no calendar rule, or a task still being made: its first date, not a move
    was, now = old[:10], (new or "")[:10]
    if not now:
        if rec.get("scheduledOn"):
            t.recurrence = {k: v for k, v in rec.items() if k != "scheduledOn"}
    elif was and now != was and not rec.get("scheduledOn"):
        t.recurrence = {**rec, "scheduledOn": was}


def _scheduled_on(t: models.Task) -> str:
    """The date the schedule gave this occurrence: its due date unless moved."""
    rec = t.recurrence if isinstance(t.recurrence, dict) else {}
    return str(rec.get("scheduledOn") or t.due_on or "")[:10]


def _rule_from(at: str, rec: dict) -> dict:
    """`rec` as it is counted on from `at`: a month or year rule that names no
    day keeps the day it is on, where a short month could cut it off."""
    cadence = (rec.get("unit") or "day") if rec.get("freq") == "custom" else rec.get("freq")
    if (cadence not in ("monthly", "month", "yearly", "year") or rec.get("anchorDay") or _weekday_rule(rec)
            or (cadence in ("monthly", "month") and rec.get("dayOfMonth")) or not at[8:10].isdigit()
            or int(at[8:10]) <= 28):
        return rec
    return {**rec, "anchorDay": int(at[8:10])}


def _next_scheduled(due: str, rec: dict) -> tuple:
    """(the date after an occurrence due on `due`, the rule from there on).
    Counted from the date the schedule gave it, and always after the date it
    was moved to - so never the same week's work again and never two copies on
    one date. Brought forward by more than a whole round (a first date of
    10/23 put on 10/05), the series starts from the new date instead."""
    due = (due or "")[:10]
    at = str(rec.get("scheduledOn") or "")[:10] or due
    here = _rule_from(due, rec)
    if due < at:
        early = _next_due(due, here)
        if early and early < at:
            return early, here
    rule, nd = _rule_from(at, rec), at
    for _ in range(_MAX_STEPS):
        nd = _next_due(nd, rule)
        if not nd or nd > due:
            return nd, rule
    return _next_due(due, here), here


def _same_rule(a, b) -> bool:
    """Do two rules land on the same days? Ends and the server's own keys
    aside, and read as _next_due reads them: no interval is 1, `dayOfWeek` is
    a one-day `daysOfWeek`."""
    def read(r):
        r = r if isinstance(r, dict) else {}

        def n(k):
            return None if r.get(k) in (None, "") else int(r[k])
        days = r.get("daysOfWeek") or ([r["dayOfWeek"]] if r.get("dayOfWeek") is not None else [])
        unit = (r.get("unit") or "day") if r.get("freq") == "custom" else ""
        return (r.get("freq"), unit, n("interval") or 1, sorted({int(d) % 7 for d in days}), n("dayOfMonth") or None,
                _weekday_rule(r), n("monthOfYear") if _weekday_rule(r) else None)
    try:
        return read(a) == read(b)
    except (TypeError, ValueError):
        return False


def _raised_by(t: models.Task, user: dict) -> str:
    """Who a repeating task's next copy names as its creator: whoever raised
    the work, never the person who happened to tick this one done - the
    creator is who the due-date rules treat as the requester
    (task_due.requester_of)."""
    return t.created_by or t.owner_email or user["email"]


def _spawn_next_occurrence(db: Session, t: models.Task, user: dict,
                           next_due_override: str = "", skip_locked: bool = False,
                           notify: bool = True, carry_open=frozenset(),
                           pending: Optional[dict] = None) -> Optional[models.Task]:
    """Create the occurrence after `t` (unless the end condition - `until` date
    or `count` - is reached). Returns the new task, or None if the series has
    ended or `t` already rolled forward.

    A subtask recurs only on a schedule of its OWN (`freq` on its rule, Oct 14
    2026); one that simply repeats with its main task is copied by
    _carry_subtasks instead. Its next copy goes under the main task's CURRENT
    occurrence (_current_occurrence), so it is always found with the live one.

    Two callers, one roll-forward each (Sept 2026): completing an occurrence
    (update_task), and the daily schedule (spawn_scheduled_occurrences) - a
    calendar series now produces its next occurrence ON its date even if this
    one is still open. Whichever gets there first stamps `nextOccurrenceId` on
    `t`, and the other then does nothing - so completing Monday's task after
    Tuesday's already appeared cannot create a second Tuesday."""
    rec = t.recurrence
    if not isinstance(rec, dict) or not rec.get("freq"):
        return None
    if rec.get("nextOccurrenceId"):
        return None  # already rolled forward (by the schedule or a completion)

    count = rec.get("count")
    if count is not None and int(count) <= 1:
        return None  # this was the final occurrence

    rule = rec
    if rec.get("freq") == "periodic":
        # Completion-relative by definition: the next occurrence is N days
        # after THIS one was finished, not N days after its (possibly much
        # earlier) due date - due_on would defeat the whole point of
        # "Periodically" existing as separate from a calendar-based freq.
        # Any whole number of days (presets to 240 plus "Other" in the UI);
        # capped at ten years so a typo cannot push a date out of range.
        days = min(3650, max(1, int(rec.get("daysAfterCompletion") or 1)))
        # The day it was finished on the clock of whoever finished it.
        base = date.fromisoformat(_today_for(db, (user or {}).get("email"), t.completed_at))
        next_due = (base + timedelta(days=days)).isoformat()
    else:
        base_iso = t.due_on or _today_for(db, (user or {}).get("email"), t.completed_at)
        next_due, rule = _next_scheduled(base_iso, rec)
        next_due = next_due_override or next_due
    if not next_due:
        return None  # the end of the calendar
    until = rec.get("until")
    if until and next_due > until:
        return None  # past the series end date

    # Two people completing the same occurrence at once (or a completion
    # racing the daily schedule) both get here with a rule that has no
    # marker yet. Re-read the stored rule under a row lock: the second one
    # waits for the first to commit and then sees its `nextOccurrenceId`.
    # A column read, not the entity, so the caller's unflushed edits on `t`
    # are left alone (autoflush is off). Taken only once a copy is really
    # about to be made, so every caller that gets here commits soon after.
    # Every other existing row this roll-forward writes is locked with it, in
    # id order, BEFORE _next_code takes the counter (_lock_task_rows).
    # `skip_locked` is the daily schedule's (spawn_scheduled_occurrences): it
    # never WAITS for a row somebody holds, it leaves the task for the next
    # tick instead. FOR UPDATE (and SKIP LOCKED) is a no-op on SQLite.
    want = [t.id] + _spawn_write_ids(db, t, pending)
    got = _lock_task_rows(db, want, skip_locked=skip_locked)
    if skip_locked and db.bind.dialect.name == "postgresql" and len(got) < len(set(want)):
        return None   # somebody holds one of them right now - next tick
    stored_rec = got.get(t.id)
    if isinstance(stored_rec, dict) and stored_rec.get("nextOccurrenceId"):
        t.recurrence = {**rec, "nextOccurrenceId": stored_rec["nextOccurrenceId"]}
        return None

    new_rec = {k: v for k, v in rule.items() if k not in ("nextOccurrenceId", "closedAsMissed", "scheduledOn")}
    if count is not None:
        new_rec["count"] = int(count) - 1
    # The series travels with every copy (see _series_key). A series that
    # began before series ids existed is named after the occurrence it rolls
    # forward from; that row itself is left as it was (_series_groups links
    # it to the new copy through nextOccurrenceId).
    new_rec["seriesId"] = rec.get("seriesId") or t.id

    parent = _current_occurrence(db, t.parent_task_id, pending) if t.parent_task_id else None
    now = now_iso()
    nid = gen_id()
    nxt = models.Task(
        id=nid,
        company_id=getattr(t, "company_id", "") or "",   # inherit the parent's company
        code=_next_code(db),
        title=t.title,
        description=t.description or "",
        type=t.type or "task",
        status="recurring",
        priority=t.priority or "medium",
        assignee_email=t.assignee_email or "",
        assignee_emails=list(task_assignees(t)),
        owner_email=t.owner_email or "",
        follower_emails=list(t.follower_emails or []),
        liked_by_emails=[],
        # Never wider than the parent occurrence it goes under (_copy_level).
        access_level=_copy_level(t, parent)[0], narrowed_by=_copy_level(t, parent)[1],
        project_id=t.project_id or "",
        # The "also in" projects too - without them the next occurrence
        # silently dropped out of every project but the primary one.
        project_ids=list(t.project_ids or []),
        section_id=t.section_id or "",
        team_id=t.team_id or "",
        parent_task_id=parent.id if parent is not None else "",
        # Right after the one it follows in a list ordered by hand (at 0 they
        # all stood on one spot); one that never had a place goes last, like
        # any new task.
        position=((t.position or 0.0) if parent is not None
                  else t.position + 0.001 if t.position else time.time()),
        subtask_ids=[], blocked_by_ids=[], blocking_ids=[], dependency_types={},
        tags=list(t.tags or []),
        custom_field_values=dict(t.custom_field_values or {}),
        start_on="",
        due_on=next_due,
        estimate_hours=t.estimate_hours,
        actual_hours=None,
        recurrence=new_rec,
        is_milestone=bool(t.is_milestone),
        approval_status="none",
        completed=False,
        completed_at="",
        comment_ids=[], attachment_ids=[], activity_ids=[],
        created_at=now, modified_at=now, created_by=_raised_by(t, user),
        # Its board card shows the same kind of thing - not a picked image,
        # which stays with this occurrence's files.
        card_preview=task_card_preview.copyable(getattr(t, "card_preview", "")),
    )
    db.add(nxt)
    # The checklist travels with the series, every line unticked: a recurring
    # "monthly close" is the same steps each month.
    _copy_checklist(db, t.id, nxt, user, now)
    nxt.subtask_ids = _carry_subtasks(db, t, nxt, user, carry_open, pending)
    nxt.subtask_order = t.subtask_order or ""
    if parent is not None:
        parent.subtask_ids = list(parent.subtask_ids or []) + [nid]
    # Reassigned (not mutated in place) so SQLAlchemy sees the JSON change.
    t.recurrence = {**rec, "nextOccurrenceId": nid}
    aid = log_activity(db, type="created", actor_email=user["email"], entity_id=nid,
                       entity_code=nxt.code, entity_title=nxt.title,
                       detail=f"recurring occurrence generated from {t.title}")
    nxt.activity_ids = [aid]
    if notify:
        for _who in task_assignees(nxt):
            if _who == user["email"].lower():
                continue
            _recurring_due_bell(db, _who, [nxt])
    return nxt


def _recurring_due_bell(db: Session, who: str, occurrences: list) -> None:
    """The bell that tells an assignee their next occurrence is out: one
    task reads exactly as it always has, several (a bulk completion) are ONE
    bell - one notification per action, never one per task."""
    if len(occurrences) == 1:
        nxt = occurrences[0]
        task_notify(db, kind="task_assigned", for_email=who,
                    title="Recurring Task Due",
                    body=f"{nxt.title} (due {_us(nxt.due_on)})", task_id=nxt.id,
                    nexus_action={"view": "tasks", "sub": "mine", "label": "View task"})
        return
    task_notify(db, kind="task_assigned", for_email=who,
                title=f"{len(occurrences)} Recurring Tasks Due",
                body=", ".join(f"{o.title or 'Untitled task'} (due {_us(o.due_on)})" for o in occurrences[:5])
                     + (f" and {len(occurrences) - 5} more" if len(occurrences) > 5 else ""),
                nexus_action={"view": "tasks", "sub": "mine", "label": "View tasks"})


def _tell_ticket_task_done(db: Session, t: models.Task, user: dict, notify: bool = True):
    """A task from a ticket was completed (Oct 14 2026): the ticket's history
    says so, and once the LAST of its open tasks is done, whoever works the
    ticket is told it may be ready to resolve. Told, never resolved for them -
    the task being done is not the same as the requester's problem being
    fixed. `notify` False writes only the history line and returns the
    ticket, for the caller to tell once (_tell_ticket_all_done)."""
    tk = db.query(models.TaskTicket).filter(models.TaskTicket.id == t.source_ticket_id).first()
    # The task a ticket was CONVERTED from is closed because its work moved
    # onto the ticket - that is not work done for it.
    if tk is None or tk.linked_task_id == t.id:
        return None
    actor = user["email"].lower()
    log_activity(db, type="task_completed", actor_email=actor, entity_kind="ticket", entity_id=tk.id,
                 entity_code=tk.code, entity_title=tk.subject, detail=f"completed task {t.code} · {t.title}")
    if notify:
        _tell_ticket_all_done(db, tk, actor, {t.id})
    return tk


def _tell_ticket_all_done(db: Session, tk, actor: str, done_ids: set) -> None:
    """Once every task of `tk` is done (`done_ids` are the ones just
    completed), tell whoever works the ticket it may be ready to resolve -
    one bell per ticket however many of its tasks were completed together."""
    from ticket_code import ticket_no
    if tk.status in ("resolved", "closed"):
        return
    ids = [i for i in (tk.task_ids or []) if i]
    others = (db.query(models.Task).filter(models.Task.id.in_(ids), models.Task.id.notin_(list(done_ids))).all()
              if ids else [])
    if any(not o.completed for o in others):
        return
    who = (tk.assignee_email or "").lower()
    if who and who != actor:
        task_notify(db, kind="ticket_tasks_done", for_email=who,
                    title="All Tasks for a Ticket Are Done",
                    body=f"{ticket_no(tk.code)} · {tk.subject} - it may be ready to resolve", ticket_id=tk.id,
                    nexus_action={"view": "tickets", "label": "View ticket"})


def _copy_checklist(db: Session, src_id: str, dst: models.Task, user: dict, now: str) -> None:
    items = (db.query(models.TaskChecklistItem).filter(models.TaskChecklistItem.task_id == src_id)
             .order_by(models.TaskChecklistItem.position).all())
    for i, item in enumerate(items):
        db.add(models.TaskChecklistItem(id=gen_id(), task_id=dst.id, title=item.title, done=False,
                                        assignee_email=item.assignee_email or "", position=float(i),
                                        created_at=now, created_by=user["email"]))
    dst.checklist_total, dst.checklist_done = len(items), 0


def _task_by_id(db: Session, task_id: str, pending: Optional[dict] = None) -> Optional[models.Task]:
    """A live task by id. `pending` ({id: task}) holds occurrences made
    earlier in the SAME request and not yet written (autoflush is off, so a
    query cannot see them): a bulk completion rolls a main task forward and
    then its subtask, whose next copy belongs under the main task's brand-new
    occurrence. bulk_update keeps that index as it goes."""
    if pending and task_id in pending:
        return pending[task_id]
    return db.query(models.Task).filter(models.Task.id == task_id).first()


def _lock_task_rows(db: Session, ids, skip_locked: bool = False) -> dict:
    """Row-lock these tasks (FOR UPDATE, in id order) and return {id:
    stored recurrence} for the rows locked. The lock order for task writes
    that also take the task-code counter (Oct 21 2026): the existing task rows
    are locked FIRST, in id order, and the counter (code_sequence) after.
    Creating a subtask (its parent), rolling a series forward (the task, its
    parent occurrence, its subtasks), a bulk completion (those, for every row
    that will roll - none otherwise) and the daily schedule follow it.
    Not covered: an HR
    checklist sync that creates a new task while a completion lands takes the
    counter before the roll-forward's locks. A column read, so unflushed
    edits on the rows in hand are left alone. `skip_locked` returns without
    the rows somebody else holds instead of waiting. A no-op lock on SQLite."""
    ids = sorted({i for i in (ids or []) if i})
    if not ids:
        return {}
    rows = (db.query(models.Task.id, models.Task.recurrence).filter(models.Task.id.in_(ids))
            .order_by(models.Task.id).with_for_update(skip_locked=skip_locked).all())
    return {r[0]: r[1] for r in rows}


def _spawn_write_ids(db: Session, t: models.Task, pending: Optional[dict] = None) -> list:
    """The existing task rows rolling `t` forward writes besides `t`: the
    parent occurrence a subtask's copy is listed under, and `t`'s own live
    subtasks at every level (moved to the new occurrence, or closed with a
    Missed one) - see _travels. Ids only, so the rows themselves are first
    read after the lock.
    Rows only added in this request are not in the database to lock."""
    ids = []
    if t.parent_task_id:
        parent = _current_occurrence(db, t.parent_task_id, pending)
        if parent is not None and sa_inspect(parent).persistent:
            ids.append(parent.id)
    frontier, seen = [t.id], {t.id}
    for _ in range(MAX_SUBTASK_DEPTH):
        if not frontier:
            break
        rows = [r for r in db.query(models.Task.id, models.Task.recurrence)
                .filter(models.Task.parent_task_id.in_(frontier)).all() if r[0] not in seen]
        seen.update(r[0] for r in rows)
        ids += [r[0] for r in rows]
        frontier = [r[0] for r in rows if not (isinstance(r[1], dict) and r[1].get("freq"))]
    return ids


def _travels(db: Session, t: models.Task) -> dict:
    """{parent id: its live subtasks, in order} at every level under `t` -
    what goes with a repeating task. Nothing below a subtask on a schedule of
    its own (`freq`): that branch is its own series'."""
    kids: dict = {}
    frontier, seen = [t.id], {t.id}
    for _ in range(MAX_SUBTASK_DEPTH):
        if not frontier:
            break
        rows = [s for s in db.query(models.Task)
                .filter(models.Task.parent_task_id.in_(frontier),
                        (models.Task.deleted_at == "") | (models.Task.deleted_at.is_(None)))
                .order_by(models.Task.position).all() if s.id not in seen]
        seen.update(s.id for s in rows)
        for s in rows:
            kids.setdefault(s.parent_task_id, []).append(s)
        frontier = [s.id for s in rows if not (isinstance(s.recurrence, dict) and s.recurrence.get("freq"))]
    return kids


def _current_occurrence(db: Session, task_id: str, pending: Optional[dict] = None) -> Optional[models.Task]:
    """The live occurrence of the series `task_id` belongs to: follow the
    nextOccurrenceId links forward (skipping the Recycle Bin). A task that does
    not repeat is its own current occurrence. `pending`: see _task_by_id."""
    cur = _task_by_id(db, task_id, pending)
    seen = set()
    while cur is not None and cur.id not in seen:
        seen.add(cur.id)
        nid = (cur.recurrence or {}).get("nextOccurrenceId") if isinstance(cur.recurrence, dict) else None
        nxt = _task_by_id(db, nid, pending) if nid else None
        if nxt is None or nxt.deleted_at:
            break
        cur = nxt
    return cur


def _carry_subtasks(db: Session, t: models.Task, nxt: models.Task, user: dict, carry_open=frozenset(),
                    pending: Optional[dict] = None, tree: Optional[dict] = None,
                    shift: Optional[tuple] = None) -> list:
    """The subtasks of a recurring task come along to its next occurrence
    (Neil, Oct 14 2026: a yearly tax return is the same eleven steps every
    year - they had to be typed in again each time). Each one starts open
    again, keeps its place, people, priority and fields, and its due date
    moves by as much as the main task's did. A subtask switched off on its
    own Recurrence row ({"skip": true}) stays behind. One on a schedule of its
    own (`freq`) is not copied: while open it MOVES to the new occurrence, and
    it makes its own next copies (_spawn_next_occurrence). "As much as the main
    task's" is measured from the main task's SCHEDULED date, so a main task
    moved by itself leaves its steps where they belong; a step moved by the
    same days along with it goes back with it. `carry_open` are
    subtasks completed in the SAME bulk call as the main task: they count as
    open, as they were when it rolled - the result matches completing the
    main task first and the subtask after. `pending`: the copies made here are
    added to it (see _task_by_id). Returns the ids now under `nxt`.

    The subtasks of a subtask come along the same way, every level by the
    same rules: `tree` (_travels) and `shift` (the days the MAIN task moved)
    are this function's own, handed down to each level."""
    if tree is None:
        tree = _travels(db, t)
        if t.due_on and nxt.due_on:
            try:
                was, at, to = (datetime.strptime(x[:10], "%Y-%m-%d")
                               for x in (t.due_on, _scheduled_on(t), nxt.due_on))
                shift = ((to - at).days, (was - at).days)
            except ValueError:
                shift = None
    subs = tree.get(t.id, [])
    now = nxt.created_at or now_iso()
    ids = []
    moved = []
    for s in subs:
        if isinstance(s.recurrence, dict) and s.recurrence.get("skip"):
            continue
        if isinstance(s.recurrence, dict) and s.recurrence.get("freq"):
            if not s.completed or s.id in carry_open:
                # Private because of the old occurrence = because of the new one.
                if inherits_privacy(s):
                    s.narrowed_by = nxt.id if (nxt.access_level or "org") != "org" else ""
                s.parent_task_id, s.modified_at = nxt.id, now
                moved.append(s.id)
                ids.append(s.id)
            continue
        due = ""
        if s.due_on and shift is not None:
            try:
                days, off = shift
                here = datetime.strptime(s.due_on[:10], "%Y-%m-%d")
                back = (here - timedelta(days=off)).date().isoformat()
                if off and any(isinstance(h, dict) and (h.get("from") or "")[:10] == back for h in (s.due_history or [])):
                    days -= off
                due = (here + timedelta(days=days)).date().isoformat()
            except ValueError:
                due = ""
        sid = gen_id()
        sub = models.Task(
            id=sid, company_id=getattr(nxt, "company_id", "") or "", code=_next_code(db),
            title=s.title, description=s.description or "", type=s.type or "task",
            status="not_started", priority=s.priority or "medium",
            assignee_email=s.assignee_email or "", assignee_emails=list(task_assignees(s)),
            owner_email=s.owner_email or "", follower_emails=list(s.follower_emails or []),
            liked_by_emails=[], access_level=_copy_level(s, nxt)[0], narrowed_by=_copy_level(s, nxt)[1],
            project_id=s.project_id or "", project_ids=list(s.project_ids or []),
            section_id=s.section_id or "", team_id=s.team_id or "",
            parent_task_id=nxt.id, position=s.position or 0.0,
            subtask_ids=[], blocked_by_ids=[], blocking_ids=[], dependency_types={},
            tags=list(s.tags or []), custom_field_values=dict(s.custom_field_values or {}),
            start_on="", due_on=due, estimate_hours=s.estimate_hours, actual_hours=None,
            recurrence=dict(s.recurrence) if isinstance(s.recurrence, dict) else None,
            is_milestone=bool(s.is_milestone), approval_status="none",
            completed=False, completed_at="",
            comment_ids=[], attachment_ids=[], activity_ids=[],
            created_at=now, modified_at=now, created_by=_raised_by(s, user),
        )
        db.add(sub)
        if pending is not None:
            pending[sid] = sub
        _copy_checklist(db, s.id, sub, user, now)
        if tree.get(s.id):
            sub.subtask_ids = _carry_subtasks(db, s, sub, user, carry_open, pending, tree, shift)
            sub.subtask_order = s.subtask_order or ""
        ids.append(sid)
    if moved:
        t.subtask_ids = [x for x in (t.subtask_ids or []) if x not in moved]
    return ids


def _close_as_missed(db: Session, t: models.Task, why: str) -> None:
    """Close an occurrence nobody finished: Missed, not Completed. completed is
    set so it leaves every open list and stops the overdue emails; completed_at
    stays EMPTY, so no "completed since ..." count, briefing or dashboard ever
    reports it as done work. Stamped on the rule (closedAsMissed) so a person
    who reopens it to finish it late is not closed again by the next scan."""
    before = task_history.snapshot(t)
    t.completed, t.completed_at, t.status = True, "", MISSED
    t.recurrence = {**(t.recurrence or {}), "closedAsMissed": now_iso()}
    t.modified_at = now_iso()
    log_activity(db, type="closed_missed", actor_email="system", entity_id=t.id, entity_code=t.code,
                 entity_title=t.title, detail=f"Closed as Missed - {why}")
    # The status move lands on the closed_missed row just written.
    task_history.record(db, t, before, "system", only={"status"})
    # A date asked for on it is not a question any more (01/01/2027): a yes
    # later on made the closed copy the newest one, and the series stopped.
    task_due.drop_ask(db, t, "system", "this occurrence was closed as Missed")
    # Its open subtasks go with it, every level - the next occurrence brought
    # fresh copies (_carry_subtasks), and the old ones would otherwise sit open
    # beside them.
    for s in [s for level in _travels(db, t).values() for s in level if not s.completed]:
        if isinstance(s.recurrence, dict) and s.recurrence.get("freq"):
            continue  # on a schedule of its own - it closes by its own dates
        sub_before = task_history.snapshot(s)
        s.completed, s.completed_at, s.status, s.modified_at = True, "", MISSED, now_iso()
        task_history.record(db, s, sub_before, "system", only={"status"})
        task_due.drop_ask(db, s, "system", "this occurrence was closed as Missed")


def _us(iso: str) -> str:
    try:
        return datetime.strptime((iso or "")[:10], "%Y-%m-%d").strftime("%m/%d/%Y")
    except ValueError:
        return iso or ""


# Series whose next date comes from the calendar. `periodic` is excluded on
# purpose: its next date is N days after THIS one is completed, so it cannot
# be scheduled ahead - it keeps rolling forward on completion only.
_SCHEDULED_FREQS = {"daily", "weekly", "monthly", "yearly", "custom"}


def _has_recurrence():
    """Tasks that carry a repeat rule. `recurrence` is a JSON column, and a
    task saved with no rule holds the JSON value null - which IS NOT NULL is
    true for. On 11/29/2026 that was 2,211 of the 3,248 rows the hourly scan
    loaded on production, each a whole task and none with a rule to read.
    Compared as text, so it reads the same on SQLite, json and jsonb."""
    return and_(models.Task.recurrence.isnot(None), cast(models.Task.recurrence, String) != "null")


def spawn_scheduled_occurrences(db: Session, today_iso: str) -> list[models.Task]:
    """Daily roll-forward for calendar recurrences: every series whose next
    date has arrived gets that occurrence now, whether or not the current one
    was completed. Called from task_notify's hourly scan; idempotent through
    `nextOccurrenceId` (see _spawn_next_occurrence), so re-running the same day
    creates nothing.

    A series that fell behind (the scan was down, or nobody touched it for
    weeks) jumps to its most recent date on or before today rather than
    back-filling one stale task per missed day - the missed dates are not work
    anyone can still do on time.

    ONE occurrence per series per date (Sep 28 fix). `nextOccurrenceId` only
    guards a single row, and a series can hold several unmarked rows: every
    occurrence completed before Sep 18 kept its rule with no marker (the
    marker did not exist yet), so the first scheduled scan spawned a copy from
    EACH of them - all on the same latest date - and every copy then carried
    the series on as a chain of its own ("Take out all Trash" x13 on 09/28).
    So rows are grouped by series (_series_groups), only the series' newest
    occurrence may roll forward, a date the series already has is never
    created again, and every other unmarked row is stamped as rolled forward
    so it can never start a chain. Tasks in the Recycle Bin never spawn."""
    spawned: list[models.Task] = []
    rows = (db.query(models.Task)
            .filter(_has_recurrence(),
                    (models.Task.deleted_at == "") | (models.Task.deleted_at.is_(None)))
            .all())
    # Subtasks on a schedule of their own roll forward here too (Oct 14 2026).
    by_id = {t.id: t for t in rows}
    scheduled = [t for t in rows
                 if isinstance(t.recurrence, dict) and t.recurrence.get("freq") in _SCHEDULED_FREQS and t.due_on]
    # Each series on its own (12/31/2026): one that fails is rolled back, named
    # in the log, and never stops the others - nor takes what they did with it,
    # as each commits before the next begins. The ids are read up front: after
    # a commit or a rollback every row in hand is read again when it is used.
    groups = [([m.id for m in members], members) for members in _series_groups(scheduled, by_id)]
    for ids, members in groups:
        try:
            nxt, closed = _roll_series(db, members, today_iso)
        except Exception as e:  # noqa: BLE001 - this series' own problem
            db.rollback()
            print(f"[recurrence] series skipped ({', '.join(ids[:5])}): {type(e).__name__}: {str(e)[:200]}")
            continue
        if nxt is not None:
            spawned.append(nxt)
        for tid in closed:
            fire_task_event(tid, "updated")
    return spawned


def _roll_series(db: Session, members: list, today_iso: str) -> tuple:
    """One series' turn in spawn_scheduled_occurrences: (the occurrence it
    made or None, the ids it closed as Missed). Commits what it writes."""
    touched = False
    closed: list[str] = []
    dates = {(m.due_on or "")[:10]: m for m in members}
    # The series' newest occurrence carries it forward; among several on
    # that date, an open one first, then the oldest-created (stable).
    latest_due = max((m.due_on or "")[:10] for m in members)
    heads = sorted((m for m in members if (m.due_on or "")[:10] == latest_due),
                   key=lambda m: (bool(m.completed), m.created_at or "", m.id))
    head = heads[0]
    # Everyone else is history - or a duplicate - and must never spawn.
    for m in members:
        if m is not head and not (m.recurrence or {}).get("nextOccurrenceId"):
            m.recurrence = {**m.recurrence, "nextOccurrenceId": head.id}
            touched = True
        # ONE open occurrence per series (Oct 2): an older copy still open -
        # the stacks of overdue duplicates - closes as Missed. Once only: a
        # copy someone reopened to finish late stays open.
        if (m is not head and not m.completed and (m.due_on or "")[:10] < latest_due
                and not (m.recurrence or {}).get("closedAsMissed")):
            _close_as_missed(db, m, f"a newer occurrence of this task is due {_us(latest_due)}")
            closed.append(m.id)
            touched = True
    # ONE transaction per new occurrence (Oct 21 2026). A spawn locks the
    # rows it writes (the head, its parent occurrence, its subtasks) and
    # then takes the task-code counter - the order every other writer
    # follows (_lock_task_rows). Committing what came before releases
    # every earlier lock first, and committing right after releases these
    # - so the schedule never sits on the counter while asking for another
    # row. Rows somebody holds are skipped, never waited for (skip_locked).
    if touched:
        db.commit()
    rec = head.recurrence
    if rec.get("nextOccurrenceId"):
        return None, closed
    nd, rule = _next_scheduled(head.due_on, rec)
    if not nd or nd > today_iso:
        return None, closed
    while True:
        after = _next_due(nd, rule)
        if not after or after > today_iso or after == nd:
            break
        nd = after
    if nd in dates:
        # The series already has this date - link to it instead of copying it.
        head.recurrence = {**rec, "nextOccurrenceId": dates[nd].id}
        db.commit()
        return None, closed
    owner = head.owner_email or head.created_by or head.assignee_email or "system"
    nxt = _spawn_next_occurrence(db, head, {"email": owner}, next_due_override=nd, skip_locked=True)
    # The next date arrived before this one was done: it closes as
    # Missed and the series carries on from the new occurrence (Oct 2:
    # "jump to the next date anyway", one open copy at a time).
    if nxt is not None and not head.completed and not (head.recurrence or {}).get("closedAsMissed"):
        _close_as_missed(db, head, f"the next occurrence {nxt.code} is due {_us(nd)}")
        closed.append(head.id)
    db.commit()
    return nxt, closed


def _series_members(db: Session, t: models.Task, cache: Optional[dict] = None) -> list:
    """`t`'s series (itself included), grouped exactly as the daily scan
    groups one (spawn_scheduled_occurrences / _series_groups), or [] for a
    task without a calendar schedule or a due date. Only the series'
    candidates are read: the same series id, or the legacy fingerprint's
    title, project and company. `cache` keeps them for a batch."""
    rec = t.recurrence if isinstance(t.recurrence, dict) else {}
    if rec.get("freq") not in _SCHEDULED_FREQS or not (t.due_on or "")[:10]:
        return []
    sid = str(rec.get("seriesId") or "")
    company = getattr(t, "company_id", "") or ""
    # The title as _legacy_series_key compares it: trimmed, any case.
    title = (t.title or "").strip().lower()
    key = ("series", sid) if sid else ("print", title, t.project_id or "", company)
    cache = {} if cache is None else cache
    if key not in cache:
        same = [and_(func.lower(func.trim(func.coalesce(models.Task.title, ""))) == title,
                     func.coalesce(models.Task.project_id, "") == (t.project_id or ""),
                     func.coalesce(models.Task.company_id, "") == company)]
        if sid:
            same.append(models.Task.recurrence["seriesId"].as_string() == sid)
        rows = (db.query(models.Task)
                .filter(_has_recurrence(),
                        (models.Task.deleted_at == "") | (models.Task.deleted_at.is_(None)), or_(*same))
                .all())
        by_id = {r.id: r for r in rows}
        scheduled = [r for r in rows
                     if isinstance(r.recurrence, dict) and r.recurrence.get("freq") in _SCHEDULED_FREQS and r.due_on]
        cache[key] = {m.id: g for g in _series_groups(scheduled, by_id) for m in g}
    return cache[key].get(t.id, [])


SERIES_NEEDS_DUE = "A repeating task needs a due date - stop the repeat first or complete it."


def _clearing_stops_series(t: models.Task) -> bool:
    """Whether clearing `t`'s due date would stop its series (Oct 22 2026):
    the daily scan only carries forward occurrences that HAVE a due date, so
    the live occurrence of a calendar series - open, not yet rolled forward,
    not a reopened Missed copy - must keep one."""
    rec = t.recurrence if isinstance(t.recurrence, dict) else {}
    return (rec.get("freq") in _SCHEDULED_FREQS and bool((t.due_on or "")[:10]) and not t.completed
            and not rec.get("nextOccurrenceId") and not rec.get("closedAsMissed"))


def _series_order_problem(db: Session, t: models.Task, new_due: str, cache: Optional[dict] = None,
                          moving: Optional[dict] = None) -> str:
    """Why an occurrence may not move to `new_due`, or "" (Oct 22 2026).
    The daily scan carries a series forward from its LATEST-due occurrence,
    so a move that changes which one that is stops the series silently:
      - an OPEN occurrence moved on or before the one before it - the older
        one (already rolled forward) becomes the head and this one is closed
        as Missed. A reopened late copy (closedAsMissed) is history, not the
        head, and may move.
      - an earlier occurrence (a completed one, say) moved on or after the
        next one - it becomes the head, has already rolled forward, and the
        live occurrence is closed as Missed.
    Refused here rather than changing the scan. `moving` = {task id: new due}
    for siblings moved in the same batch: each is judged against their NEW
    dates, so shifting a whole series together is fine."""
    new_due = (new_due or "")[:10]
    mine = (t.due_on or "")[:10]
    if not new_due or new_due == mine:
        return ""
    others = [m for m in _series_members(db, t, cache) if m.id != t.id]
    if not others:
        return ""
    moving = moving or {}

    def due_of(m):
        return (moving.get(m.id) or m.due_on or "")[:10]
    later = [due_of(m) for m in others if (m.due_on or "")[:10] > mine]
    if later and new_due >= max(later):
        return (f"An earlier occurrence of a repeating task can't move on or after its next one "
                f"({task_due.us_date(max(later))}).")
    rec = t.recurrence if isinstance(t.recurrence, dict) else {}
    if t.completed or rec.get("closedAsMissed"):
        return ""
    earlier = [due_of(m) for m in others if (m.due_on or "")[:10] <= mine]
    if earlier and new_due <= max(earlier):
        return f"A repeating task can't move on or before its previous occurrence ({task_due.us_date(max(earlier))})."
    return ""


# Server-side keys on a rule that are not part of WHAT the rule says: the
# roll-forward and Missed markers, `count` (it counts down along the series),
# where a moved occurrence was scheduled and the series id itself.
_SERIES_MARKERS = ("nextOccurrenceId", "count", "closedAsMissed", "seriesId", *_MOVE_KEYS)


def _with_series_id(rec, task_id: str):
    """A rule as a NEW series starts it: its own task id as the series id
    (Oct 21 2026). Whatever series id the caller sent is replaced - a
    duplicate or a template copy carries the original's rule, and keeping its
    id would make two separate tasks one series again."""
    if isinstance(rec, dict) and rec.get("freq"):
        return {**{k: v for k, v in rec.items() if k not in _MOVE_KEYS}, "seriesId": task_id}
    return rec


def _series_key(t: models.Task, by_id: Optional[dict] = None) -> tuple:
    """What makes two tasks occurrences of the same recurring series.

    Since Oct 21 2026 a series carries its own id: `seriesId` on the rule, set
    when the series starts (create_task, a rule switched on, a template) and
    copied to every occurrence by _spawn_next_occurrence. Before that there
    was no id, and two INDEPENDENT tasks with the same title, project,
    assignees and rule were taken for one series - all but one were closed as
    Missed and stopped repeating.

    Rows from before then (no `seriesId`) keep the old fingerprint, now with
    the company in it - see _legacy_series_key. _series_groups also joins a
    series' last id-less occurrence to its first copy with an id, through
    that row's nextOccurrenceId."""
    sid = t.recurrence.get("seriesId") if isinstance(t.recurrence, dict) else None
    if sid:
        return ("series", str(sid))
    return _legacy_series_key(t, by_id)


def _legacy_series_key(t: models.Task, by_id: Optional[dict] = None) -> tuple:
    """The pre-series-id fingerprint: every occurrence is a copy of the one
    before it (_spawn_next_occurrence) - same company, title, project,
    assignees and rule. The rule is compared without its server-side markers
    (_SERIES_MARKERS)."""
    rec = {k: v for k, v in (t.recurrence or {}).items() if k not in _SERIES_MARKERS}
    key = ((getattr(t, "company_id", "") or ""), (t.title or "").strip().lower(), t.project_id or "",
           tuple(sorted(task_assignees(t))), json.dumps(rec, sort_keys=True, default=str))
    if t.parent_task_id:
        # A subtask on its own schedule: the same step under two different
        # main tasks is two series. Its copies move from occurrence to
        # occurrence of the main task, so the main task's own series - not its
        # id - is what they share; a main task that does not repeat is known
        # by its id. (`by_id` holds only rows with a rule, which every main
        # task that repeats has.) The main task's FINGERPRINT, even once it
        # has a series id: copies of this step already sit under its older,
        # id-less occurrences, and those must keep matching.
        parent = (by_id or {}).get(t.parent_task_id)
        if parent is None or not (parent.recurrence or {}).get("freq"):
            return ("sub", t.parent_task_id) + key
        return ("sub", _legacy_series_key(parent, by_id)) + key
    return key


def _series_groups(rows: list, by_id: Optional[dict] = None) -> list[list[models.Task]]:
    """Split recurring rows into series. Two rows are one series when
      * they carry the same `seriesId`, or
      * one's `nextOccurrenceId` names the other AND that other carries a
        series id - the bridge from a series' last id-less occurrence to the
        first copy made after series ids existed, or
      * NEITHER has a series id and their legacy fingerprints match - exactly
        the grouping the scan has always used for rows from before series ids.
    Connected through any mix of those (union-find). A link between two
    id-less rows is NOT followed: those rows group exactly as they always
    have (by fingerprint), so a legacy chain whose title, assignee or rule
    was edited along the way is not suddenly merged and closed as Missed.
    A series started after Oct 21 2026 is never merged with another by its
    title."""
    ids = [t.id for t in rows]
    root = {i: i for i in ids}
    by_row = {t.id: t for t in rows}

    def find(i):
        while root[i] != i:
            root[i] = root[root[i]]
            i = root[i]
        return i

    def union(a, b):
        ra, rb = find(a), find(b)
        if ra != rb:
            root[rb] = ra

    first: dict[tuple, str] = {}
    for t in rows:
        rec = t.recurrence if isinstance(t.recurrence, dict) else {}
        key = _series_key(t, by_id)   # ("series", id), or the legacy fingerprint
        if key in first:
            union(first[key], t.id)
        else:
            first[key] = t.id
        nxt = rec.get("nextOccurrenceId")
        if nxt and nxt in root and isinstance(by_row[nxt].recurrence, dict) \
                and by_row[nxt].recurrence.get("seriesId"):
            union(t.id, nxt)
    groups: dict[str, list[models.Task]] = {}
    for t in rows:
        groups.setdefault(find(t.id), []).append(t)
    return list(groups.values())


def list_tasks(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    rows = wall_tasks(db, user, db.query(models.Task).all())   # company wall first
    if is_manager(user):
        return _with_previews(db, rows, user)
    # Pass the USER dict, not just the email: the helpers scope external
    # (B2B guest) callers to explicit participation only (Aug 17).
    visible_projects = visible_project_ids(db, user)
    # A private subtask is seen by whoever sees its private parent
    # (task_util.ParentSight): the parents come from these same rows.
    parents = ParentSight(db, rows, user=user)
    return _with_previews(db, [t for t in rows if task_is_visible(t, user, visible_projects, parents)], user)


# Several MB of JSON: rendered in the route's thread, never on the event loop
# (json_response.py). The plain function stays callable from Python.
router.get("")(rendered_in_thread(list_tasks))


def _csv_set(value: str) -> set:
    """`?status=a,b,c` -> {"a","b","c"}. Blank/absent -> empty set, which every
    filter below reads as "no constraint" rather than "match nothing"."""
    return {v.strip() for v in (value or "").split(",") if v.strip()}


@router.get("/export/excel")
def export_tasks_excel(
    project_id: str = "",
    status: str = "",
    priority: str = "",
    assignee: str = "",
    due_from: str = "",
    due_to: str = "",
    include_completed: bool = True,
    today: str = "",
    user: dict = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Tasks as a real .xlsx - one row per task, collaborators collapsed into a
    single cell so the sheet stays one-task-per-line and pivots cleanly.

    project_id/status/priority/assignee each take a COMMA-SEPARATED list and
    match on ANY of the values (an OR within a filter, AND across filters) -
    the same "pick none to include everything" shape the custom-field project
    picker uses. Every person column is paired with an "Enterprise Id" column
    carrying the work email, so the sheet stays joinable against other systems
    even though people are displayed by name (CLAUDE.md).

    The FILENAME describes what is in the sheet rather than being a fixed
    string - "2026-08-21 - Test Project Task Export.xlsx", "2026-08-21 - Sagar
    Shoundik's Tasks.xlsx" - so a folder of these stays readable months later.
    `today` is the CALLER's local date: the server runs UTC, which names an
    evening export in India after the day it was actually taken.

    Visibility is the SAME rule list_tasks applies (task_is_visible against
    visible_project_ids), so an export can never hand someone a task they
    cannot already open - filters narrow that set, they never widen it.
    Reference implementation for the workbook itself: requisitions.py.
    """
    try:
        from openpyxl import Workbook
        from openpyxl.styles import Font, PatternFill, Alignment
        from openpyxl.cell.cell import ILLEGAL_CHARACTERS_RE
    except ImportError:
        raise HTTPException(500, "openpyxl not installed - run: pip install openpyxl")

    rows = wall_tasks(db, user, db.query(models.Task).all())   # company wall first
    if not is_manager(user):
        visible = visible_project_ids(db, user)
        parents = ParentSight(db, rows, user=user)
        rows = [t for t in rows if task_is_visible(t, user, visible, parents)]

    # A parent is named, and a subtask's project read, from what the caller
    # can see only: someone holding a subtask of a private task must not read
    # that task's title here.
    seen_rows = {t.id: t for t in rows}

    def _home(t):
        """The row whose project this one is in: its top-level task's, as the
        screens read it (lib.js effectiveProjectId) - an imported subtask has
        no project of its own. Its own when the task above has none."""
        top = t
        for _ in range(MAX_SUBTASK_DEPTH):
            up = seen_rows.get(top.parent_task_id or "")
            if up is None:
                break
            top = up
        return top if top.project_id or any(top.project_ids or []) else t
    home = {t.id: _home(t) for t in rows}

    # -- Filters (empty = no constraint; several values = match ANY) ----------
    want_projects = _csv_set(project_id)
    want_statuses = _csv_set(status)
    want_priorities = _csv_set(priority)
    want_assignees = {a.lower() for a in _csv_set(assignee)}

    if want_projects:
        rows = [t for t in rows
                if home[t.id].project_id in want_projects
                or want_projects & set(home[t.id].project_ids or [])]
    if want_statuses:
        rows = [t for t in rows if (t.status or "not_started") in want_statuses]
    if want_priorities:
        rows = [t for t in rows if (t.priority or "medium") in want_priorities]
    if want_assignees:
        rows = [t for t in rows if want_assignees & set(task_assignees(t))]
    if due_from:
        rows = [t for t in rows if t.due_on and t.due_on >= due_from]
    if due_to:
        rows = [t for t in rows if t.due_on and t.due_on <= due_to]
    if not include_completed:
        rows = [t for t in rows if not t.completed]

    # -- Label lookups -------------------------------------------------------
    # Same precedence the frontend's useNameResolver applies, so a sheet and the
    # screen it was exported from never disagree about someone's name: curated
    # People directory first, the older roles directory as the fallback for
    # people no longer in People, then the email itself. People must always show
    # as first + last name, never a raw email (CLAUDE.md) - the paired
    # Enterprise Id column is where the email belongs.
    people = {}
    for r in db.query(models.NexusRole).all():
        if r.email and (r.display_name or "").strip():
            people[r.email.lower()] = r.display_name.strip()
    for e in db.query(models.NexusEmployee).all():
        full = f"{e.first_name or ''} {e.last_name or ''}".strip()
        if e.work_email and full:
            people[e.work_email.lower()] = full

    def person(email):
        if not email:
            return ""
        hit = people.get(email.lower())
        if hit:
            return hit
        local = email.split("@")[0]
        parts = [p for p in re.split(r"[._-]+", local) if p]
        return " ".join(p[:1].upper() + p[1:] for p in parts) or email

    projects = {p.id: p.name for p in db.query(models.TaskProject).all()}
    status_label = {"not_started": "Not Started", "in_progress": "In Progress",
                    "completed": "Completed", "recurring": "Recurring", MISSED: "Missed"}
    for s in db.query(models.TaskCustomStatus).all():
        status_label[s.id] = s.label
    priority_label = {"low": "Low", "medium": "Medium", "high": "High", "urgent": "Urgent"}

    def us_date(iso):
        """MM/DD/YYYY - US format everywhere in user-facing output (CLAUDE.md)."""
        if not iso:
            return ""
        try:
            return datetime.strptime(iso[:10], "%Y-%m-%d").strftime("%m/%d/%Y")
        except ValueError:
            return iso

    # Grouped by project, then due date - blank dues last rather than first.
    rows.sort(key=lambda t: (projects.get(home[t.id].project_id or "", "zzz").lower(),
                             t.due_on or "9999-99-99", (t.title or "").lower()))

    wb = Workbook()
    ws = wb.active
    ws.title = "Tasks"

    headers = ["Task ID", "Task", "Parent Task", "Project",
               "Assignee", "Assignee Enterprise Id",
               "Collaborators", "Collaborators Enterprise Id",
               "Start Date", "Due Date", "Priority", "Status", "Completed",
               "Created On", "Modified On"]
    header_fill = PatternFill(start_color="1A1A2E", end_color="1A1A2E", fill_type="solid")
    header_font = Font(bold=True, color="FFFFFF")
    for col, h in enumerate(headers, 1):
        cell = ws.cell(row=1, column=col, value=h)
        cell.font = header_font
        cell.fill = header_fill
        cell.alignment = Alignment(horizontal="center")

    for t in rows:
        at = home[t.id]
        extra = [projects.get(p, "") for p in (at.project_ids or []) if p and p != at.project_id]
        project_cell = ", ".join(x for x in [projects.get(at.project_id or "", "")] + extra if x)
        parent = seen_rows.get(t.parent_task_id or "")
        collaborators = [e for e in (t.follower_emails or []) if e]
        cells = [
            t.code or t.id,
            t.title or "",
            (parent.title or "") if parent is not None else "",
            project_cell,
            ", ".join(person(a) or a for a in task_assignees(t)) or "Unassigned",
            ", ".join(task_assignees(t)),
            ", ".join(person(e) for e in collaborators),
            ", ".join(collaborators),
            us_date(t.start_on),
            us_date(t.due_on),
            priority_label.get(t.priority or "medium", t.priority or ""),
            status_label.get(t.status or "not_started", t.status or ""),
            "Yes" if t.completed and t.status != MISSED else "No",
            us_date(t.created_at),
            us_date(t.modified_at),
        ]
        # What people typed is text and only text: one control character (a
        # line break pasted from Word) fails the whole file, and a title that
        # starts with "=" would be written as a live formula.
        ws.append([ILLEGAL_CHARACTERS_RE.sub("", str(c or "")) for c in cells])
        for cell in ws[ws.max_row]:
            cell.data_type = "s"

    ws.freeze_panes = "A2"
    ws.auto_filter.ref = f"A1:{ws.cell(row=1, column=len(headers)).column_letter}{max(ws.max_row, 1)}"
    for col in ws.columns:
        max_len = max((len(str(cell.value or "")) for cell in col), default=0)
        ws.column_dimensions[col[0].column_letter].width = min(max_len + 4, 45)

    buf = io.BytesIO()
    wb.save(buf)
    buf.seek(0)

    # -- Filename: say what is in the sheet ----------------------------------
    # "08-21-2026 - Task Export"                      (no filters)
    # "08-21-2026 - Test Project Task Export"         (one project)
    # "08-21-2026 - Sagar Shoundik's Tasks"           (one person)
    # "08-21-2026 - Test Project - Sagar Shoundik's Tasks"  (both)
    # Several of either collapse to a count ("3 Projects", "4 People's Tasks")
    # rather than running the name past what a file manager will show.
    # The date is US order (MM-DD-YYYY) like every date a person reads; hyphens
    # because a slash cannot go in a filename.
    iso_day = today if re.fullmatch(r"\d{4}-\d{2}-\d{2}", today or "") else datetime.utcnow().strftime("%Y-%m-%d")
    stamp = f"{iso_day[5:7]}-{iso_day[8:10]}-{iso_day[:4]}"

    picked_projects = [projects[p] for p in sorted(want_projects) if projects.get(p)]
    picked_people = [person(a) for a in sorted(want_assignees)]

    if len(picked_people) == 1:
        who = picked_people[0]
        # "Chris' Tasks", not "Chris's Tasks".
        whose = f"{who}'" if who.endswith("s") else f"{who}'s"
        label = f"{whose} Tasks"
    elif picked_people:
        label = f"{len(picked_people)} People's Tasks"
    else:
        label = "Task Export"

    if len(picked_projects) == 1:
        scope = picked_projects[0]
    elif picked_projects:
        scope = f"{len(picked_projects)} Projects"
    else:
        scope = ""

    if scope and picked_people:
        name = f"{stamp} - {scope} - {label}"
    elif scope:
        name = f"{stamp} - {scope} {label}"
    else:
        name = f"{stamp} - {label}"

    # A project name is free text, so strip what Windows/macOS reject in a
    # filename before it reaches a download folder.
    name = re.sub(r'[\\/:*?"<>|\r\n\t]', " ", name)
    name = re.sub(r"\s+", " ", name).strip()[:120]
    filename = f"{name}.xlsx"

    # Quoted (it has spaces) plus RFC 5987 for names that leave ASCII - an
    # accented person or project name would otherwise arrive mangled.
    ascii_name = filename.encode("ascii", "ignore").decode() or "Task Export.xlsx"
    return StreamingResponse(
        buf,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition":
                 f'attachment; filename="{ascii_name}"; '
                 f"filename*=UTF-8''{quote(filename)}"},
    )


def _is_external(e) -> bool:
    """A guest / external identity (their org is external_company, not one of
    our companies) - see models.NexusEmployee.identity_type."""
    return (getattr(e, "identity_type", "") or "") in ("guest", "external")


@router.get("/states")
def task_states(ids: str = "", user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Title and done-ness of up to 50 tasks by id, for record links that show
    a task's state where they sit (a ticked checklist line in a note, a task
    card on a board - Neil, 11/07/2026). A task the caller may not open is
    left out, exactly as GET /tasks/{id}/comments would 404 it."""
    wanted = [i.strip() for i in (ids or "").split(",") if i.strip()][:50]
    return {"tasks": {t.id: {"title": t.title or "", "code": t.code or "", "done": bool(t.completed),
                             "status": t.status or "", "dueOn": t.due_on or ""}
                      for t in _openable_tasks(db, user, _tasks_by_ids(db, wanted))}}


@router.get("/embed")
def task_list_embed(source: str = "mine", show: str = "open", limit: int = 25,
                    user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """A live task list inside a note (Neil, 11/07/2026, notes/liveList.jsx):
    `source` = `mine` (tasks assigned to the reader) or `project:<id>`;
    `show` = `open` or `all`. Read fresh for each reader with the task lists'
    own rule - the company wall, then task_is_visible - so a note shared with
    someone shows them only what they could already open, and a project they
    cannot see is an empty list, never its name."""
    me = (user.get("email") or "").lower()
    limit = max(1, min(int(limit or 25), 50))
    T = models.Task
    q = db.query(T)
    project_name = ""
    if source == "mine":
        q = q.filter(cast(T.assignee_emails, String).like(f'%"{me}"%'))
    elif source.startswith("project:") and 0 < len(source) - 8 <= 100:
        pid = source[8:]
        manager = is_manager(user)
        if not manager and pid not in visible_project_ids(db, user):
            return {"tasks": [], "total": 0, "projectName": "", "visible": False}
        proj = next(iter(wall_rows(db, user, db.query(models.TaskProject).filter(models.TaskProject.id == pid).all())), None)
        if proj is None:
            return {"tasks": [], "total": 0, "projectName": "", "visible": False}
        project_name = proj.name or ""
        q = q.filter(or_(T.project_id == pid, cast(T.project_ids, String).like(f'%"{pid}"%')))
    else:
        raise HTTPException(400, "Unknown list")
    if show != "all":
        q = q.filter(or_(T.completed.is_(False), T.completed.is_(None)))
    manager = is_manager(user)
    visible = None if manager else visible_project_ids(db, user)
    rows = wall_tasks(db, user, q.all())
    parents = None if manager else ParentSight(db, rows, user=user)
    if source == "mine":
        rows = [t for t in rows if me in [(e or "").lower() for e in (t.assignee_emails or [])]]
    else:
        rows = [t for t in rows if t.project_id == source[8:] or source[8:] in (t.project_ids or [])]
    rows = [t for t in rows if manager or task_is_visible(t, user, visible, parents)]
    rows.sort(key=lambda t: (bool(t.completed), t.due_on or "9999", (t.title or "").lower()))
    return {"tasks": [{"id": t.id, "title": t.title or "", "code": t.code or "", "done": bool(t.completed),
                       "dueOn": t.due_on or "", "assignees": list(t.assignee_emails or [])} for t in rows[:limit]],
            "total": len(rows), "projectName": project_name, "visible": True}


@router.get("/search")
def search_everything(q: str = "", limit: int = 6,
                      user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """One query, results grouped by what they are - the shape Asana's own
    search offers, and the shape people expect from a magnifier in a header.

    The header's search used to match MODULE NAMES only, so typing the title of
    a task you were looking at returned nothing at all.

    Visibility is the same rule the task list applies (task_is_visible against
    visible_project_ids), so search can never surface a task someone cannot
    already open. People come from the curated Nexus directory, never a
    M365/GAL-derived list (CLAUDE.md).

    Ranking is deliberately dumb and predictable: a prefix match sorts above a
    match anywhere, then alphabetical. Anything cleverer here is a scoring
    system nobody can explain when it puts the wrong row first."""
    term = (q or "").strip().lower()
    if len(term) < 2:
        return {"tasks": [], "projects": [], "portfolios": [], "teams": [], "people": [], "totals": {}}
    limit = max(1, min(limit, 20))

    def rank(text: str) -> tuple:
        t = (text or "").lower()
        return (0 if t.startswith(term) else 1, t)

    def top(rows, text_of):
        return sorted(rows, key=lambda r: rank(text_of(r)))[:limit]

    manager = is_manager(user)
    visible = None if manager else visible_project_ids(db, user)

    # Only the tasks the words match are read in full (12/16/2026): the
    # header asks this for every term typed, and it used to read every task
    # row to answer. The match itself is the same test on the same words, in
    # the same order.
    hits = [r.id for r in db.query(models.Task.id, models.Task.title, models.Task.code,
                                   models.Task.completed).all()
            if (term in (r.title or "").lower() or term in (r.code or "").lower()) and not r.completed]
    walled = wall_tasks(db, user, _tasks_by_ids(db, hits))
    parents = None if manager else ParentSight(db, walled, user=user)
    tasks = [t for t in walled if manager or task_is_visible(t, user, visible, parents)]
    # The company wall applies to every group, not only tasks (Oct 21 2026):
    # a project, portfolio or team name - and the people list - from another
    # company is as much a leak as a task title. Walled before the per-group
    # cap, so a capped list is never short because the cap ate admitted rows.
    import auth
    scope = auth.company_scope(user, db)
    all_projects = wall_rows(db, user, db.query(models.TaskProject).all(), scope=scope)
    project_names = {p.id: p.name for p in all_projects}
    # Archived projects DO appear here. Archiving hides a project from the
    # active list and from task pickers - it is not deletion, and search is how
    # you get back to finished work. The result carries `archived` so the UI can
    # mark it rather than pass it off as live.
    projects = [p for p in all_projects
                if term in (p.name or "").lower()
                and (manager or p.id in visible)]
    portfolios = [p for p in wall_rows(db, user, db.query(models.TaskPortfolio).all(), scope=scope)
                  if term in (p.name or "").lower()]
    from routers.task_projects import guest_portfolios, listed_teams
    if user.get("external"):
        portfolios = guest_portfolios(db, user, portfolios, visible)
    teams = [t for t in listed_teams(db, user, scope=scope) if term in (t.name or "").lower()]

    people = []
    hide_externals = None   # asked for only when one matches
    for e in db.query(models.NexusEmployee).all():
        if (e.status or "") in ("inactive", "offboarded"):
            continue
        # An external (guest / external identity) belongs to a partner org -
        # external_company is its free-text name, never one of our companies -
        # so the company wall does not hide them; they are found as before.
        if not _is_external(e) and not auth.company_ok((e.company or "").strip(), scope):
            continue
        name = f"{e.first_name or ''} {e.last_name or ''}".strip()
        if term in name.lower() or term in (e.work_email or "").lower():
            # An external's address is a personal one: the directory's rule
            # (myhr.may_see_externals), found by its exact address otherwise.
            if _is_external(e) and term != (e.work_email or "").lower():
                if hide_externals is None:
                    from routers.myhr import may_see_externals
                    hide_externals = not may_see_externals(user, db)
                if hide_externals:
                    continue
            # jobTitle, not "title" - a task's title is also `title`, and one
            # dict key meaning two different things across the same response is
            # how a renderer ends up printing someone's job where their name goes.
            people.append({"email": e.work_email, "name": name or e.work_email,
                           "jobTitle": e.job_title or ""})

    # A subtask carries project_id "" - its project is its parent's. Without
    # the walk, 92 same-titled "Finish all Books for Current Year" subtasks
    # (one per company's Tax Return) rendered as six identical bare lines and
    # read as duplicates of nothing. parentTitle is what tells them apart.
    # Only the tasks above the rows shown are read, a level at a time.
    shown = top(tasks, lambda t: t.title)
    by_id: dict = {}
    need = {t.parent_task_id for t in shown if t.parent_task_id}
    for _ in range(20):
        need -= set(by_id)
        if not need:
            break
        got = _tasks_by_ids(db, sorted(need))
        by_id.update({p.id: p for p in got})
        need = {p.parent_task_id for p in got if p.parent_task_id}

    def shape_task(t):
        parent = by_id.get(t.parent_task_id or "") if t.parent_task_id else None
        proj_id = t.project_id or ""
        cur, depth = t, 0
        while not proj_id and cur is not None and cur.parent_task_id and depth < 20:
            cur = by_id.get(cur.parent_task_id)
            proj_id = (cur.project_id or "") if cur else ""
            depth += 1
        return {"id": t.id, "code": t.code or "", "title": t.title,
                "completed": bool(t.completed), "assigneeId": _nz(t.assignee_email),
                "projectId": _nz(t.project_id),
                "projectName": project_names.get(proj_id, ""),
                # Only a parent the caller may see is named (Oct 22 2026): a
                # subtask can sit under a private task its viewer cannot open.
                "parentTitle": (parent.title if parent is not None
                                and (manager or task_visible_to(db, user, parent, visible, parents)) else "")}

    return {
        "tasks": [shape_task(t) for t in shown],
        # Archived projects stay FINDABLE - archiving hides a project from the
        # active list and from task pickers, it does not hide its history. The
        # flag rides along so the result can be marked as archived rather than
        # looking like live work.
        "projects": [{"id": p.id, "name": p.name, "color": p.color or "", "icon": p.icon or "",
                      "archived": bool(p.archived)}
                     for p in top(projects, lambda p: p.name)],
        "portfolios": [{"id": p.id, "name": p.name} for p in top(portfolios, lambda p: p.name)],
        "teams": [{"id": t.id, "name": t.name, "color": t.color or ""}
                  for t in top(teams, lambda t: t.name)],
        "people": top(people, lambda p: p["name"]),
        # How many matched in total, so a capped list can say "and N more"
        # instead of passing itself off as everything there is.
        "totals": {"tasks": len(tasks), "projects": len(projects), "portfolios": len(portfolios),
                   "teams": len(teams), "people": len(people)},
    }


@router.get("/people/{email}")
def person_profile(email: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Everything one person's page shows, in one call: who they are, the work
    they hold, and where they belong.

    Four task buckets, matching how people actually ask about a colleague:
    everything they hold (`assigned`), what YOU gave them (`assignedByYou`),
    what they handed out (`created` - they made it, somebody else holds it),
    and where the two of you overlap (`collaboratingWithYou`). Two of those are
    relative to the VIEWER, which is the point: "what did I give this person"
    is a different question from "what are they doing", and a page that only
    answered the second made you go and work the first out by eye.

    All four go through the same visibility rule as the task list, so this page
    can never become a way to read work you could not otherwise open.

    The person comes from the curated Nexus directory (nexus_employees), never
    a M365/GAL list - CLAUDE.md. An address with no directory row still gets a
    page: Asana guests sync in as collaborators long before HR has a record,
    and their work is real even when their profile is thin."""
    email = (email or "").strip().lower()
    if not email:
        raise HTTPException(404, "Person not found")
    emp = db.query(models.NexusEmployee).filter(
        models.NexusEmployee.work_email == email).first()
    # Somebody in another company is not on this side of the wall (Oct 21
    # 2026): their directory card is as walled as their work. No-op while the
    # walls are off and for a Global Admin.
    import auth
    if (emp is not None and not _is_external(emp)
            and not auth.company_ok((emp.company or "").strip(), auth.company_scope(user, db))):
        raise HTTPException(404, "Person not found")

    manager = is_manager(user)
    visible = None if manager else visible_project_ids(db, user)
    # Only the tasks this person is on are read in full (12/16/2026) - every
    # bucket below is a task they are assigned, made or follow - instead of
    # every task row. Found from the people columns alone, by the same tests.
    theirs = [r.id for r in db.query(models.Task.id, models.Task.assignee_emails, models.Task.assignee_email,
                                     models.Task.created_by, models.Task.follower_emails).all()
              if (email in task_assignees(r) or (r.created_by or "").lower() == email
                  or email in email_list(r.follower_emails))]
    walled = wall_tasks(db, user, _tasks_by_ids(db, theirs))
    parents = None if manager else ParentSight(db, walled, user=user)
    rows = [t for t in walled if manager or task_is_visible(t, user, visible, parents)]
    walled_projects = wall_rows(db, user, db.query(models.TaskProject).all())
    project_names = {p.id: p.name for p in walled_projects}

    def shape(t):
        return {"id": t.id, "code": t.code or "", "title": t.title,
                "completed": bool(t.completed), "status": t.status,
                "dueOn": _nz(t.due_on), "assigneeId": _nz(t.assignee_email),
                "dueExtensionCount": int(t.due_extension_count or 0),
                "projectId": _nz(t.project_id), "cubbyTaskId": _nz(t.cubby_task_id),
                "teamsWork": email in others.get(t.id, set()),     # listed, never in their figures
                "projectName": project_names.get(t.project_id or "", "")}

    def newest(items):
        # Open work first, then nearest due date - a page that opened on
        # something finished last March would bury what the person is on now.
        # The WHOLE bucket (Oct 27 2026): it used to stop at 25, so someone
        # with 16 open tasks showed 9 of their 150 completed ones, and the tab
        # counts said 25. The page shows 25 at a time with Show More instead.
        return [shape(t) for t in sorted(
            items, key=lambda t: (bool(t.completed), t.due_on or "9999", t.title.lower()))]

    me = (user.get("email") or "").strip().lower()

    def on_it(t, who):
        """Everyone a task visibly involves - its assignee and its followers."""
        return who and (who in task_assignees(t)
                        or who in email_list(t.follower_emails))

    assigned = [t for t in rows if email in task_assignees(t)]
    assigned_by_you = [t for t in assigned if (t.created_by or "").lower() == me]
    created = [t for t in rows if (t.created_by or "").lower() == email
               and email not in task_assignees(t)]
    # Both of you on the same task. Empty on your OWN page, where "collaborating
    # with you" would otherwise match every task you touch and mean nothing.
    collaborating = ([] if me == email else
                     [t for t in rows if on_it(t, email) and on_it(t, me)])

    today = _today_for(db, email)     # overdue on the person's own day, not the server's
    # The figures count the person's OWN work: a Cubby team's task is its
    # finisher's, and while it is open nobody's yet. The lists show them all.
    import cubby_tasks
    others = cubby_tasks.not_their_work(db, assigned)
    own = [t for t in assigned if email not in others.get(t.id, set())]
    open_assigned = [t for t in own if not t.completed]
    projects = [p for p in walled_projects
                if (manager or p.id in visible) and not p.archived
                and (email in email_list(p.member_emails)
                     or (p.owner_email or "").lower() == email
                     or p.id in {t.project_id for t in assigned if t.project_id})]
    from routers.task_projects import listed_teams
    teams = [t for t in listed_teams(db, user) if email in email_list(t.member_emails)]

    return {
        "person": {
            "email": email,
            "name": (f"{emp.first_name or ''} {emp.last_name or ''}".strip() or email) if emp else email,
            "displayName": (emp.display_name or "") if emp else "",
            "jobTitle": (emp.job_title or "") if emp else "",
            "department": (emp.department or "") if emp else "",
            "location": (emp.location or "") if emp else "",
            "photoUrl": (emp.photo_url or "") if emp else "",
            "identityType": (emp.identity_type or "internal") if emp else "external",
            "status": (emp.status or "active") if emp else "",
            "inDirectory": bool(emp),
        },
        "stats": {
            "open": len(open_assigned),
            # A Missed occurrence is closed, not done (_close_as_missed).
            "completed": len([t for t in own if t.completed and t.status != MISSED]),
            "overdue": len([t for t in open_assigned if t.due_on and t.due_on[:10] < today]),
        },
        "tasks": {"assigned": newest(assigned), "assignedByYou": newest(assigned_by_you),
                  "created": newest(created), "collaboratingWithYou": newest(collaborating)},
        "projects": [{"id": p.id, "name": p.name, "color": p.color or "", "icon": p.icon or ""}
                     for p in projects],
        "teams": [{"id": t.id, "name": t.name, "color": t.color or ""} for t in teams],
        # How they do against deadlines (task_due.person_record). Only for a
        # manager or the person themselves - a colleague's lateness is not
        # something every peer should be able to read.
        "deadlineRecord": (task_due.person_record(own, email, tz=item_due.zone_for(db, email))
                           if (manager or me == email) else None),
    }


# Completed tasks older than this are left out of the first load
# (`part=recent`) and fetched behind it (`part=older`) - Neil, 11/05/2026:
# the whole workspace was 9,559 tasks / 16 MB, ~7,000 of them long done.
RECENT_COMPLETED_DAYS = 60


def _completed_cutoff() -> str:
    # Date prefix: compares right against every stored ISO stamp shape.
    return (datetime.now(timezone.utc) - timedelta(days=RECENT_COMPLETED_DAYS)).date().isoformat()


def _long_done(cutoff: str):
    return and_(models.Task.completed.is_(True), models.Task.completed_at != "",
                models.Task.completed_at < cutoff)


def _not_long_done(cutoff: str):
    # Spelled out rather than ~_long_done: NOT over a NULL column drops the row.
    T = models.Task
    return or_(T.completed.isnot(True), T.completed_at.is_(None), T.completed_at == "",
               T.completed_at >= cutoff)


# How far back of `since` a poll looks (12/16/2026). A writer stamps
# `modified_at` when it starts and commits later - a second after for one
# edit with its recurrence and notices, several for a bulk edit - so a row
# stamped just BEFORE a poll's `serverTime` could commit just AFTER that poll
# read, and the next poll (rows newer than that serverTime) never sent it:
# every other open tab kept the old row until the task changed again. The
# overlap sends such a row on the next poll. A row sent twice is the same row
# twice - the client keeps tasks by id.
DELTA_OVERLAP_SECONDS = 30


def _delta_floor(since: str) -> str:
    """`since` moved back by the overlap, in the same ISO shape; a `since`
    that is not a full timestamp (a bare date) is used as it is."""
    try:
        at = datetime.fromisoformat(since)
    except (TypeError, ValueError):
        return since
    if "T" not in since:
        return since
    return (at - timedelta(seconds=DELTA_OVERLAP_SECONDS)).isoformat()


def list_tasks_delta(since: str = "", part: str = "", user: dict = Depends(get_current_user),
                     db: Session = Depends(get_db)):
    """Incremental fetch for TasksContext's mount load + repeated refresh
    (45s poll, realtime ping) - GET /tasks ships the full ~2,400-task
    workspace every call even when nothing changed. `since=""` (the mount
    case) naturally returns everything with no deletions, so this serves
    both the initial and incremental load through one path.

    `server_time` is captured BEFORE the query runs, not after - same
    reasoning as asana_sync._pull_window's "stamped from when the fetch
    STARTED": a task edited mid-query must fall in the NEXT delta window,
    never be missed because it looked "already covered" by this one. A poll
    also looks DELTA_OVERLAP_SECONDS back of `since`, for the row stamped
    before a poll and committed after it.

    `deletedIds` (Oct 21 2026) is every id the caller's copy must DROP, not
    only the trashed ones: a task changed in this window that the caller can
    no longer see - made private, moved to a project they are not in, behind
    the company wall - is in it too, as is one binned in the window without a
    tombstone (a project's tasks go to the bin with it). Only rows changed
    since `since` are looked at, the same rows the query already reads, so
    the call costs what it did. A task that went out of sight WITHOUT being
    touched (the caller was taken off its project) is not caught here; the
    next full load drops it. An id that is in `tasks` is never in
    `deletedIds` (a task binned and restored inside one window is live)."""
    server_time = now_iso()
    floor = _delta_floor(since) if since else ""
    q = db.query(models.Task)
    if not since and part in ("recent", "older"):
        # A first load in two parts (`part`, 11/05/2026): `recent` is every
        # task except those completed over RECENT_COMPLETED_DAYS ago, `older`
        # is exactly those. Polls (`since`) ignore it - a changed task comes
        # through whenever it was completed.
        cutoff = _completed_cutoff()
        q = q.filter(_long_done(cutoff) if part == "older" else _not_long_done(cutoff))
    if since:
        # Trashed rows too (their deleted_at is set): they leave the caller's
        # list like any other row they can no longer see.
        q = q.execution_options(include_deleted=True).filter(models.Task.modified_at > floor)
    fetched = q.all()
    live = [t for t in fetched if not t.deleted_at]
    manager = is_manager(user)
    # A private task that changed decides the sight of the subtasks that are
    # private only because of it (task_util.inherits_privacy) - a follower
    # taken off, a parent made private: they are judged again here although
    # they did not change themselves, so they join the caller's list or
    # leave it with their parent.
    riders = _inherited_below(db, [t for t in live if (t.access_level or "org") != "org"],
                              {t.id for t in fetched}) if (since and not manager) else []
    live = live + riders
    rows = wall_tasks(db, user, live)   # company wall first
    if not manager:
        visible_projects = visible_project_ids(db, user)
        # The changed rows' private parents in one batch (ParentSight), not
        # one read per row.
        parents = ParentSight(db, rows, user=user)
        rows = [t for t in rows if task_is_visible(t, user, visible_projects, parents)]
    kept = {t.id for t in rows}
    fetched = fetched + riders
    gone: list[str] = []
    if since:
        logged = (db.query(models.TaskDeleteLog.task_id)
                  .filter(models.TaskDeleteLog.deleted_at > floor).all())
        gone = [d.task_id for d in logged] + [t.id for t in fetched if t.id not in kept]
    seen: set = set()
    deleted_ids = []
    for i in gone:
        if i and i not in kept and i not in seen:
            seen.add(i)
            deleted_ids.append(i)
    return {"tasks": _with_previews(db, rows, user),
            "deletedIds": deleted_ids,
            "serverTime": server_time}


# ~11 MB on dev for the mount load: rendered off the event loop (json_response.py).
router.get("/delta")(rendered_in_thread(list_tasks_delta))


def _inherited_below(db: Session, tops: list, skip: set) -> list:
    """The live subtasks private only because of a task in `tops`, down the
    tree (task_util.inherits_privacy: narrowed_by is its parent) - one query
    per level, at most MAX_SUBTASK_DEPTH levels; rows in `skip` are left out
    (the caller has them already)."""
    out, seen = [], set(skip)
    frontier = sorted({t.id for t in tops})
    for _ in range(MAX_SUBTASK_DEPTH):
        if not frontier:
            break
        kids = []
        for i in range(0, len(frontier), 500):
            kids += (db.query(models.Task)
                     .filter(models.Task.parent_task_id.in_(frontier[i:i + 500]),
                             models.Task.narrowed_by == models.Task.parent_task_id).all())
        frontier = []
        for k in kids:
            if k.id in seen or (k.access_level or "org") == "org":
                continue
            seen.add(k.id)
            frontier.append(k.id)
            out.append(k)
        frontier.sort()
    return out


def _new_task_row(db: Session, body: TaskCreate, *, tid: str, code: str, company_id: str,
                  access_level: str, user: dict, now: str, field_defs: dict | None = None) -> models.Task:
    """The new Task row create_task writes, from its body - shared with the
    task import (task_import.py, Oct 22 2026) so an imported task is built
    field for field like a typed one. Assignees are set by the caller
    (set_task_assignees), as before. `field_defs` ({id: TaskCustomField}) is
    the custom-field definitions when the caller already loaded them."""
    return models.Task(
        id=tid,
        company_id=company_id,
        code=code,
        title=body.title,
        description=body.description or "",
        type=body.type or "task",
        status=body.status or "not_started",
        priority=body.priority or "medium",
        # Defaults to "now" (epoch seconds) rather than 0 so a freshly created
        # task lands at the END of manual order, after everything dragged
        # before it - not shuffled to the front of every group.
        position=body.position if body.position is not None else time.time(),
        # Set below via set_task_assignees, which writes both columns.
        assignee_email="",
        owner_email=(body.owner_email or "").strip().lower(),
        follower_emails=body.follower_emails or [],
        liked_by_emails=body.liked_by_emails or [],
        access_level=access_level,
        project_id=body.project_id or "",
        project_ids=_extra_project_ids(body.project_ids, body.project_id or ""),
        section_id=body.section_id or "",
        team_id=body.team_id or "",
        parent_task_id=body.parent_task_id or "",
        subtask_ids=body.subtask_ids or [],
        blocked_by_ids=body.blocked_by_ids or [],
        blocking_ids=body.blocking_ids or [],
        dependency_types=body.dependency_types or {},
        tags=body.tags or [],
        custom_field_values=coerce_custom_field_values(db, body.custom_field_values, defs=field_defs),
        # A task created straight INTO a started column began today, by
        # definition - there is no move off Not Started for _autostamp_start to
        # catch, so the created date IS the start date. Same reasoning as
        # `completed` just below: the group a task is added to states its
        # status, and the fields that follow from that status have to be set
        # here or nothing ever sets them. An explicit start_on still wins.
        # The created day on the creator's own clock, as a move off Not
        # Started stamps it (_today_for).
        start_on=body.start_on or ("" if (body.status or "not_started") == "not_started"
                                   else _today_for(db, (user or {}).get("email"), now)),
        due_on=body.due_on or "",
        estimate_hours=body.estimate_hours,
        actual_hours=body.actual_hours,
        # A repeating task starts its own series - see _with_series_id.
        recurrence=_with_series_id(body.recurrence, tid),
        is_milestone=bool(body.is_milestone),
        approval_status=body.approval_status or "none",
        # Not hardcoded False any more: a task created straight INTO the
        # Completed group (the "+ Add task…" row inherits its group's status)
        # arrived with status "completed" and this flag off, so it showed no
        # strikethrough and kept drawing overdue emails. TaskCreate has no
        # `completed` field, so status is the only thing that can say so here.
        completed=(body.status == "completed"),
        completed_at=(now if body.status == "completed" else ""),
        comment_ids=[], attachment_ids=[], activity_ids=[],
        created_at=now, modified_at=now, created_by=user["email"],
        card_preview=task_card_preview.copyable(body.card_preview),
        origin_ref=_origin_ref(body.origin_ref),
    )


@router.post("", status_code=201)
def create_task(body: TaskCreate, background_tasks: BackgroundTasks,
                user: dict = Depends(require_task_creator), db: Session = Depends(get_db)):
    return _create_task(body, background_tasks, user, db, check_people=True)


_ID_TAKEN = "A task with this id already exists."
_PARENT_GONE = "That parent task does not exist or is in the Recycle Bin."


def _id_taken(db: Session, task_id: str) -> bool:
    return (db.query(models.Task.id).execution_options(include_deleted=True)
            .filter(models.Task.id == task_id).first()) is not None


def _create_task(body: TaskCreate, background_tasks: BackgroundTasks, user: dict, db: Session,
                 before_commit=None, check_people: bool = False, quiet: bool = False,
                 created_by: str = ""):
    """create_task's body. `before_commit(task)` runs on the new row just
    before the one commit, so a caller's own writes land in the same
    transaction - a ticket's "Create Task from Ticket" links both sides there,
    and a task can never exist without its link (routers/tickets.py).

    `check_people` (the HTTP create and Use Template, Oct 21 2026): every
    assignee and collaborator named in the body must be a current directory
    person on the task's side of the company wall. Off for the in-process
    callers that bring their own people rules (a ticket's desk assignee and
    watchers, a Knowledge Base SOP task).

    `quiet` (a task an automation rule makes during a task import, Oct 22
    2026): nobody is told - no assignment bell, no "created" email, no
    project-follower notice. The import tells people once for the lot
    (task_automation.run_after_commit).

    `created_by` (a Cubby task, 12/09/2026): who the task names as its
    creator when that is not the caller - the person who made it in Cubby,
    or Cubby itself (cubby@nexus). `user` still passes every permission and
    company-wall check; the creator is who the row, its "created" history
    line, its first date and its bells say raised it (Neil: "I don't need
    hundreds of tasks assigned by Rajesh Kadakia to everyone")."""
    now = now_iso()
    tid = body.id or gen_id()
    creator = (created_by or user["email"]).strip().lower()
    if body.id and _id_taken(db, tid):
        raise HTTPException(409, _ID_TAKEN)
    # No explicit access_level -> inherit the project's (so a task in a
    # restricted project doesn't leak org-wide by default); no project either
    # -> falls back to org, same as before.
    project = (db.query(models.TaskProject).filter(models.TaskProject.id == body.project_id).first()
               if body.project_id else None)
    parent = (db.query(models.Task).filter(models.Task.id == body.parent_task_id).first()
              if body.parent_task_id else None)
    # One that is not there, or is in the Recycle Bin, is refused as an edit
    # refuses it (01/01/2027): every check below was skipped for it, and the
    # task was stored where no list shows it, open to everyone.
    if body.parent_task_id and parent is None:
        raise HTTPException(422, _PARENT_GONE)
    if body.project_id and project is None:
        raise HTTPException(404, "Project not found")
    if parent is not None:
        # A subtask goes under a task on the caller's side of the company
        # wall only (Oct 21 2026) - 404, as for any task over it - and one
        # the caller can see: a restricted standalone parent has no project
        # role to refuse anybody, so sight is the check.
        assert_task_wall(db, user, parent)
        if not task_visible_to(db, user, parent):
            raise HTTPException(404, "Task not found")
        if 1 + (_tree_depth(db, parent.id) if parent.parent_task_id else 0) > MAX_SUBTASK_DEPTH:
            raise HTTPException(422, f"Subtasks can nest at most {MAX_SUBTASK_DEPTH} levels deep.")
    if not project and parent is not None:
        project = project_for_task(db, parent)
    if user.get("external") and parent is not None and project is project_for_task(db, parent):
        # A guest adding a subtask to a task they are on: the task, checked
        # just above, is their way in - they need not be on its whole project.
        require_project_role(db, user, project, "editor")
    else:
        # The company wall on the project too: a manager clears the role check, so
        # without it a task could be created inside another company's project.
        require_project_access(db, user, project, "editor")
    # Normalizes tags/followers in place too, so the row is written clean rather
    # than needing a later PATCH to tidy it.
    validate_task_payload(db, body.__dict__, task_id=tid)
    # Dependencies and extra projects named at create answer to the same
    # rules as an edit (Oct 21 2026): the other task must be the caller's to
    # see and edit, an extra project theirs to add work to.
    _require_dependency_targets(db, user, None, body.__dict__, tid)
    _require_destination_projects(db, user, _extra_project_ids(body.project_ids, body.project_id or ""))
    import construction_tasks
    construction_tasks.guard_new_task(db, user, body.project_id or "", body.section_id or "", body.status or "")
    if project is not None:
        # Held against delete_project (which locks the project, then bins its
        # tasks): a project binned while this request was on its way is not
        # there now, and one being binned waits and takes this task along.
        # Before the task rows - the order delete_project takes them in.
        if (db.query(models.TaskProject.id).filter(models.TaskProject.id == project.id)
                .with_for_update(read=True).first()) is None:
            raise HTTPException(404, "Project not found")
    links = {k: getattr(body, k) for k in ("blocked_by_ids", "blocking_ids") if getattr(body, k)}
    if parent is not None or links:
        # The parent's row is written (its subtask list), and the other end of
        # a dependency - lock them now, before the task-code counter below:
        # task rows are always locked before the counter, never after (see
        # _lock_task_rows).
        _lock_task_rows(db, [parent.id if parent is not None else "", *(i for v in links.values() for i in v)])
    if parent is not None:
        # Its level as it is now, under the lock: a parent made private while
        # this request was on its way makes a private subtask. Its list too,
        # or a subtask added at the same moment is written off it.
        db.refresh(parent, ["access_level", "subtask_ids", "deleted_at"])
        if parent.deleted_at:
            raise HTTPException(422, _PARENT_GONE)
    for other in _tasks_by_ids(db, [i for v in links.values() for i in v]):
        db.refresh(other, ["blocked_by_ids", "blocking_ids"])
    # Company wall: stamp the creator's company so the task is fixed on their side
    # of the wall even if they later change companies (task_util.task_company falls
    # back to deriving it for legacy/sync rows that were never stamped).
    _creator = (db.query(models.NexusEmployee.company)
                .filter(func.lower(models.NexusEmployee.work_email) == user["email"].lower()).first())
    company_id = (_creator.company if _creator else "") or ""
    # A project's required custom fields (Oct 13 2026: "no one can create a
    # task in that project without" them). Checked here, not just in the
    # forms, so the quick-add rows, request forms and anything else that
    # creates a task cannot slip past. Top-level tasks in a project only: a
    # subtask is part of its parent, and a task with no project has no
    # project to require anything.
    if body.project_id and not body.parent_task_id:
        # A field that belongs to one company binds only that company's tasks
        # (Oct 21 2026); a shared field binds every task, as before.
        missing = missing_required_fields(db, body.project_id,
                                          coerce_custom_field_values(db, body.custom_field_values),
                                          task_company=company_id)
        if missing:
            names = ", ".join(f.name for f in missing)
            where = f" in {project.name}" if project and project.name else " in this project"
            raise HTTPException(422, f"{names} {'is' if len(missing) == 1 else 'are'} required for tasks{where}.")
    access_level = body.access_level or (project.access_level if project else None) or "org"
    # Under a private parent the subtask is private too (Oct 22 2026): an
    # unset level takes the parent's ahead of the project's, and an explicit
    # "org" is narrowed to it - a subtask is never wider than its parent.
    # Narrowed that way it is private BECAUSE of the parent, and says so
    # (narrowed_by - task_util.inherits_privacy): the parent's people see it.
    narrowed = _narrow_to_parent(access_level, parent)
    inherited = narrowed != access_level
    access_level = narrowed
    t = _new_task_row(db, body, tid=tid, code=_next_code(db), company_id=company_id,
                      access_level=access_level, user=user, now=now)
    t.narrowed_by = parent.id if inherited else ""
    set_task_assignees(t, _assignees_from(body.__dict__, []) or [])
    dropped_people: list = []
    if check_people:
        # People who may not be put on it (not in the directory, offboarded,
        # or - behind the wall - another company) are LEFT OFF, not refused:
        # Add Subtask, Duplicate and Use Template carry people over from a
        # source task, and one departed collaborator must not fail the whole
        # create. The task's history says who was not added and why, and the
        # response lists them (droppedPeople). Oct 21 2026.
        kept_a, gone_a = split_people(db, t, task_assignees(t), user, user["email"])
        kept_f, gone_f = split_people(db, t, t.follower_emails or [], user, user["email"])
        set_task_assignees(t, kept_a)
        t.follower_emails = kept_f
        dropped_people = gone_a + gone_f
    if created_by:
        t.created_by = creator
    # Whoever raised the task follows it - see _follow_as_actor. A system
    # creator (cubby@nexus) is nobody to follow anything.
    if not creator.endswith("@nexus"):
        _follow_as_actor(t, creator)
    # A date set for somebody else is a target they still have to confirm.
    task_due.init_due(t, creator)
    db.add(t)
    # link into parent
    if t.parent_task_id:
        parent = db.query(models.Task).filter(models.Task.id == t.parent_task_id).first()
        if parent:
            parent.subtask_ids = list(parent.subtask_ids or []) + [tid]
            parent.modified_at = now
    if links:
        _sync_reciprocal_dependencies(db, t, links)   # the other end, as an edit writes it
    aid = log_activity(db, type="created", actor_email=creator, entity_id=tid,
                       entity_code=t.code, entity_title=t.title, detail="created this task")
    t.activity_ids = [aid]
    note_dropped_people(db, t, dropped_people, user["email"])
    # Automation rules that fire on creation (task_automation.py) write onto
    # this same row before anyone is told about it, so a rule that assigns or
    # re-dates the task notifies exactly as a person doing it would.
    auto_before = task_automation.snapshot(t)
    auto = task_automation.run_for_change(db, t, event="created", before=auto_before, actor=user["email"])
    if "status" in auto.changed:
        # Same rule as update_task: a rule that sets Completed closes the task,
        # one that sets anything else on a task created as Completed reopens it.
        _apply_completion(t, _resolve_completed({"status": auto.changed["status"]}, bool(t.completed)), bool(t.completed))
    if "due_on" in auto.changed:
        task_due.record_due_change(db, t, auto_before["due_on"], t.due_on or "",
                                   actor=task_automation.AUTOMATION_ACTOR, source="automation")
    # Everyone assigned gets told, not just the first - the others would
    # otherwise carry work they were never notified about.
    for who in ([] if quiet else task_assignees(t)):
        if who != creator:
            task_notify(db, kind="task_assigned", for_email=who,
                        title="You Were Assigned a Task",
                        body=f"{t.title}", task_id=tid,
                        nexus_action={"view": "tasks", "sub": "mine", "label": "View task"})
    try:
        if before_commit is not None:
            before_commit(t)
        # A new predecessor or subtask places the auto tasks after / above it
        # (task_schedule, 11/08/2026); the new task itself starts manual.
        auto_moves = task_schedule.reschedule_successors(db, t, actor=user["email"], can_edit=_auto_gates(db, user)[0])
        db.commit()
    except IntegrityError:
        db.rollback()
        if body.id and _id_taken(db, tid):   # the same create sent twice, and the other one committed first
            raise HTTPException(409, _ID_TAKEN)
        raise
    db.refresh(t)
    fire_task_event(tid, "created")
    if not quiet:
        background_tasks.add_task(notify_task_event, tid, "created", creator)
    task_automation.run_after_commit(db, auto, background_tasks.add_task, notify=not quiet)
    _announce_auto_moves(auto_moves, user["email"], background_tasks.add_task)
    out = task_to_dict(t)
    if dropped_people:
        out["droppedPeople"] = [{**d, "taskId": t.id} for d in dropped_people]
    return out


# What the date rules read and write on a task (task_due) - read again under
# the row lock before any of it is moved.
_DUE_STATE = ["due_on", "start_on", "due_history", "due_extension_count", "due_agreement", "due_proposal"]
_MODIFIED_FIELD_LABELS = {"title": "Title changed", "description": "Description changed",
                         "due_on": "Due date changed", "start_on": "Start date changed",
                         "priority": "Priority changed"}


@router.post("/{task_id}/keep-private")
def keep_task_private(task_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Keep Private (Oct 23 2026): a subtask private only because of the task
    above it (task_util.inherits_privacy) becomes private by hand - it stays
    private when that task is shared with everyone again (_cascade_level
    leaves it), and the people who saw it only through that task no longer
    do. It cuts people out, so the bar is the one for opening a task up
    (_may_open_up): the subtask's owner or creator, an editor of its project
    by the project's own roles, or a manager - never an assignee as such, and
    never a guest. The person keeping it never loses it (_pin_private).
    Answers the task."""
    t = _get_task(db, task_id)
    assert_task_wall(db, user, t)
    require_task_role(db, user, t, "editor")
    if user.get("external") or not _may_open_up(db, user, t):
        raise HTTPException(403, "Only the subtask's owner, its creator, a project editor or a manager can "
                                 "keep it private.")
    _lock_task_rows(db, [t.id])
    db.refresh(t)
    if not inherits_privacy(t):
        if t.parent_task_id and (t.access_level or "org") != "org":
            return task_to_dict(t)          # already private by hand: nothing to do
        raise HTTPException(422, "Only a subtask that is private because of its main task can be kept private.")
    t.narrowed_by = ""
    joined = bool(_pin_private(db, user, [t]))
    t.modified_at = now_iso()
    t.activity_ids = list(t.activity_ids or []) + [log_activity(
        db, type="access_kept_private", actor_email=user["email"], entity_id=t.id, entity_code=t.code,
        entity_title=t.title,
        detail="kept this subtask private when its main task is shared"
               + (" and joined it as a collaborator" if joined else ""))]
    db.commit()
    db.refresh(t)
    fire_task_event(t.id, "updated")
    return task_to_dict(t)


@router.patch("/{task_id}")
def update_task(task_id: str, upd: TaskUpdate, background_tasks: BackgroundTasks,
                user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    t = _get_task(db, task_id)
    # Company wall: another company's task is 404 (before the role check).
    assert_task_wall(db, user, t)
    # The assignee counts on their OWN task - see require_task_role.
    require_task_role(db, user, t, "editor")
    data = upd.model_dump(exclude_unset=True)
    keep_subtasks_private = bool(data.pop("keep_subtasks_private", None))
    if "access_level" in data:
        # Every reader takes a blank level as org, so the checks must too.
        data["access_level"] = data["access_level"] or "org"
    validate_task_payload(db, data, task_id=task_id)
    # A construction job's punch list keeps its two rules from this door too
    # (12/29/2026): Verified is the job manager's, and an item leaves the
    # punch list only by one. Nothing is asked for any other task.
    import construction_tasks
    construction_tasks.guard_task_change(db, t, user, data)
    if "subtask_order" in data and data["subtask_order"] not in ("", "manual"):
        data["subtask_order"] = ""
    # Show On Card (Oct 22 2026): a picked image must be one of THIS task's
    # image files (422 otherwise). Editors only - the role check above.
    if "card_preview" in data:
        data["card_preview"] = task_card_preview.clean_mode(db, t, data["card_preview"])
    # A section belongs to one project (the Custom grouping, Oct 13 2026), so a
    # task moved to another project leaves its old section behind - the same
    # rule bulk_update applies to Move To.
    if "project_id" in data and (data["project_id"] or "") != (t.project_id or "") and "section_id" not in data:
        data["section_id"] = ""
    if "custom_field_values" in data:
        if set(data) == {"custom_field_values"}:
            # A cell or the task sheet saving one field: read the values again
            # under the row lock, so two people setting two fields at once
            # both land. Never with other fields in the edit - those may lock
            # more rows, and rows are locked in id order (_lock_task_rows).
            _lock_task_rows(db, [t.id])
            db.refresh(t, ["custom_field_values"])
        # Merged, as bulk_update does: the browser sends every value it holds,
        # and one somebody else set meanwhile is not in it. A field is cleared
        # by sending it empty, never by leaving it out.
        data["custom_field_values"] = _merge_custom_field_values(db, t.custom_field_values,
                                                                 data["custom_field_values"])
    if "actual_hours" in data and int(t.time_entry_count or 0) > 0:
        raise HTTPException(409, "This task's time comes from its time entries - add or edit an entry instead.")
    prev_parent = t.parent_task_id or ""
    prev_subtasks = [i for i in (t.subtask_ids or []) if i]
    # The tree first (Oct 22 2026): a move decides the project the task ends
    # up in, which the project checks in _check_update_access then judge.
    child_moves = _check_hierarchy_patch(db, user, t, data)
    move = None
    if "parent_task_id" in data and (data["parent_task_id"] or "") != prev_parent:
        new_parent = data["parent_task_id"] or ""
        move = _plan_move(db, user, t, new_parent, data.get("project_id") if "project_id" in data else None)
        # Only a real change of project goes through `data`, where
        # _check_update_access judges the project it joins. Staying in the
        # same project asks nothing more: a subtask that reached its project
        # only through its parent has it filled in by _apply_move (a viewer
        # of the project who is assigned the subtask may still lift it out).
        if move["dest"] != move["src"]:
            data["project_id"] = move["dest"]
        else:
            data.pop("project_id", None)
        if new_parent:
            data["section_id"] = ""
        elif "section_id" in data:
            _check_move_section(db, data["section_id"] or "", move["dest"])
        elif move["dest"] != move["src"]:
            data["section_id"] = ""
    else:
        _check_own_section(db, t, data)
    if move is not None or child_moves:
        # Every row the move writes - both parents, the subtree(s) - locked
        # in id order before anything is written (_lock_task_rows).
        lock = [t.id, prev_parent, data.get("parent_task_id") or ""]
        for plan, row_id in [(move, t.id)] + [(p, cid) for cid, p in child_moves.items()]:
            if plan is None:
                continue
            lock += [row_id] + [r.id for r in plan["subtree"]]
            row = db.query(models.Task.parent_task_id).filter(models.Task.id == row_id).first()
            lock.append(row[0] if row else "")
        _lock_task_rows(db, lock)
        # Again now that nobody else can move these rows: a crossing move
        # that committed while this one was being checked is seen here.
        if move is not None:
            _check_move_shape(db, t, move)
        for cid, plan in child_moves.items():
            _check_move_shape(db, db.query(models.Task).filter(models.Task.id == cid).first(), plan)
    _check_update_access(db, user, t, data)
    # A plain change of project takes the subtree too: left behind, the
    # subtasks stayed with the old project's people and went to the Recycle
    # Bin with it when that project was deleted.
    refiled = (_refiled_with(db, user, [t], data["project_id"] or "")
               if move is None and "project_id" in data and _project_changes(db, t, data["project_id"] or "")
               else [])
    if "due_on" in data and (data["due_on"] or "") != (t.due_on or "")[:10]:
        # Two moves of one date at once (01/01/2027): the second is read from
        # where the first left it, or one history line and its count were
        # lost. The rows this same edit may lock further down go in this one
        # call, in id order (_lock_task_rows).
        also = []
        if data.get("access_level") and data["access_level"] != (t.access_level or "org"):
            also = [r.id for r in _subtree_rows(db, t.id)[0]]
        if isinstance(t.recurrence, dict) and t.recurrence.get("freq") and _resolve_completed(data, bool(t.completed)):
            also += _spawn_write_ids(db, t)
        _lock_task_rows(db, [t.id, *also])
        db.refresh(t, _DUE_STATE)
    prev_level = t.access_level or "org"
    prev_assignees = set(task_assignees(t))
    prev_status = t.status
    prev_completed = bool(t.completed)
    prev_followers = set((t.follower_emails or []))
    prev_due = (t.due_on or "")[:10]
    prev_start = t.start_on or ""
    # Where the negotiation stood, for an Undo of this move (due_undo).
    prev_agreement = t.due_agreement or ""
    prev_proposal = dict(t.due_proposal) if isinstance(t.due_proposal, dict) else None
    if "due_on" in data and (data.get("due_on") or "")[:10] != prev_due:
        problem = _series_order_problem(db, t, data.get("due_on") or "")
        if problem:
            raise HTTPException(422, problem)
        # Clearing the live occurrence's date stops the series - unless this
        # same edit stops the repeat or completes the task.
        stops_repeat = ("recurrence" in data
                        and (data["recurrence"] or {}).get("freq") not in _SCHEDULED_FREQS)
        if (not (data.get("due_on") or "")[:10] and _clearing_stops_series(t) and not stops_repeat
                and not _resolve_completed(data, prev_completed)):
            raise HTTPException(422, SERIES_NEEDS_DUE)
    auto_before = task_automation.snapshot(t)
    hist_before = task_history.snapshot(t)   # field history - recorded with the activity below
    modified_kinds = [label for field, label in _MODIFIED_FIELD_LABELS.items() if field in data]

    new_status = data.get("status", prev_status)
    # See _resolve_completed: `completed` and `status` are two columns for one
    # user-facing concept, and this rule is now shared with create and bulk so
    # the three cannot disagree about what "done" means.
    new_completed = _resolve_completed(data, prev_completed)
    _check_dependency_gate(db, t, prev_status, prev_completed, new_status, new_completed)
    # Opening up / making private a repeating task AND completing it in one
    # edit would lock its subtree (_cascade_level) and then the next
    # occurrence's rows out of id order (_lock_task_rows) - two steps instead.
    if (data.get("access_level") and (data["access_level"] or "org") != prev_level
            and new_completed and not prev_completed
            and isinstance(t.recurrence, dict) and t.recurrence.get("freq")):
        raise HTTPException(422, "Change who can see this repeating task first, then complete it.")

    for field, val in data.items():
        if field == "completed":
            continue  # handled below
        if field in ("assignee_email", "assignee_emails"):
            continue  # both are applied together, below
        if field == "owner_email":
            # strip() as well as lower(): a padded address is stored verbatim and
            # then never equals the same person anywhere else, so the task is
            # assigned to somebody who never sees it in My Tasks.
            val = (val or "").strip().lower()
        if field == "recurrence" and isinstance(val, dict):
            # The editor sends the rule back without the server-only
            # `nextOccurrenceId` marker. Dropping it would let the daily
            # schedule spawn this occurrence's successor a second time.
            nxt_id = (t.recurrence or {}).get("nextOccurrenceId") if isinstance(t.recurrence, dict) else None
            if nxt_id and "nextOccurrenceId" not in val:
                val = {**val, "nextOccurrenceId": nxt_id}
            # Same for closedAsMissed: without it a reopened Missed copy would be
            # closed again by the next scan after any edit to its rule.
            missed_at = (t.recurrence or {}).get("closedAsMissed") if isinstance(t.recurrence, dict) else None
            if missed_at and "closedAsMissed" not in val:
                val = {**val, "closedAsMissed": missed_at}
            # The series id is the server's, never the editor's: kept as it
            # was; a rule switched on here starts a series of its own; a
            # series from before series ids stays without one, so it keeps
            # matching its older occurrences (_series_groups).
            old_rule = t.recurrence if isinstance(t.recurrence, dict) else {}
            val = {k: v for k, v in val.items() if k != "seriesId"}
            if old_rule.get("seriesId"):
                val["seriesId"] = old_rule["seriesId"]
            elif val.get("freq") and not old_rule.get("freq"):
                val["seriesId"] = t.id
            # Where a moved occurrence was scheduled stays while the rule
            # does; a new rule starts from the date the task has now.
            if _same_rule(old_rule, val):
                val.update({k: old_rule[k] for k in _MOVE_KEYS if k in old_rule})
        setattr(t, field, val)

    # Assignment goes through the setter so the legacy mirror can never drift
    # from the list, whichever field the caller sent.
    wanted = _assignees_from(data, list(prev_assignees))
    if wanted is not None:
        set_task_assignees(t, wanted)

    # Re-clean the extra list whenever either side of the project pair moved -
    # a caller can PATCH project_id alone (e.g. the primary Project picker) or
    # project_ids alone (the "also in" multi-select), and either one can leave
    # the primary duplicated inside the extras or a since-removed blank behind.
    if "project_id" in data or "project_ids" in data:
        t.project_ids = _extra_project_ids(t.project_ids, t.project_id or "")

    # Both ends of a parent/subtask link move together - see _sync_hierarchy.
    _sync_hierarchy(db, t, data, prev_parent, prev_subtasks)
    # ...and what a move means beyond the pointers: its subtree, its place,
    # its activity line (Oct 22 2026).
    if move is not None:
        t.activity_ids = list(t.activity_ids or []) + [_apply_move(
            db, user, t, move, now_iso(),
            section_id=(data.get("section_id") if "section_id" in data else None) if not move["parent"] else None,
            keep_team="team_id" in data, place="position" not in data)]
    for cid, plan in child_moves.items():
        child = db.query(models.Task).filter(models.Task.id == cid).first()
        if child is not None:
            child.activity_ids = list(child.activity_ids or []) + [
                _apply_move(db, user, child, plan, now_iso(), place=False, history_self=True)]
    # A level CHANGED by hand is the person's own: no longer private because
    # of the parent (task_util.inherits_privacy), so the parent's people lose
    # the sight it gave and a later "open again" of the parent leaves it
    # alone. The same level re-sent (a full form) changes nothing.
    if "access_level" in data and (t.access_level or "org") != prev_level:
        t.narrowed_by = ""
    # Made private / opened again (Oct 22 2026): the subtree follows - see
    # _cascade_level.
    cascaded = _cascade_level(db, user, t, prev_level, keep_private=keep_subtasks_private)
    # After the cascade, which reads the subtree again from the database.
    _refile_subtree(db, user, refiled, t.project_id or "", now_iso())

    # APPROVAL BEFORE AUTOMATION (Oct 22 2026, automation gaps review). The
    # person's own due-date move is decided HERE, before the rules run: the
    # 3rd+ extension, or one more than a month out, waits for approval
    # (task_due.needs_approval) and the task keeps its date meanwhile. Holding
    # it now means the rules see the REAL date - "When the due date changes"
    # does not fire on a move that has not happened, and a rule's
    # shift_due_days moves the approved date, never the person's unapproved
    # one. The hold is filed (request_extension) further down, after the
    # activity list is rebuilt, where it always was. Only the person's part
    # is decided here; a rule's own move off the real date is privileged.
    # A start date sent in the same edit moves WITH the due date (a Calendar
    # or Timeline drag keeps the task's length, Oct 22 2026), so it waits
    # with it - put back here too, so the rules and the field history see
    # the real start, never the held one (the approval moves it and records
    # it, task_due._answer_extension).
    held_due, person_ask, wanted_start = "", [], ""
    if "due_on" in data and (t.due_on or "")[:10] != prev_due:
        person_ask = task_due.needs_approval(db, t, prev_due, t.due_on or "", user["email"],
                                             privileged=is_manager(user))
        if person_ask:
            held_due = (t.due_on or "")[:10]
            t.due_on = prev_due
            if "start_on" in data:
                if (t.start_on or "") != prev_start:
                    wanted_start = t.start_on or ""
                t.start_on = prev_start

    # Automation rules (task_automation.py) see the row as this edit leaves it
    # and write onto the same row. Whatever they changed is merged into `data`
    # so the completion, activity, due-history and notification logic below
    # treats it as part of this edit: one commit, one realtime ping, and the
    # person a rule assigns is told the same way as one a colleague assigns.
    auto = task_automation.run_for_change(
        db, t, event="updated", before=auto_before, completed=new_completed,
        gate=lambda ps, pc, ns, nc: _check_dependency_gate(db, t, ps, pc, ns, nc), actor=user["email"])
    auto_moved_due = "due_on" in auto.changed
    if auto.changed:
        data.update(auto.changed)
        if "assignee_emails" in auto.changed:
            wanted = task_assignees(t)
        new_completed = _resolve_completed(data, prev_completed)
        modified_kinds = [label for field, label in _MODIFIED_FIELD_LABELS.items() if field in data]

    # After the field loop, so a start_on sent in this same PATCH wins over the
    # stamp - the caller stating a date is better information than "today".
    _autostamp_start(t, prev_status, t.status or "", lambda: _today_for(db, user.get("email")))

    # Keeps `completed`, its timestamp and `status` in step regardless of which
    # one the caller actually sent.
    _land_completion(db, t, new_completed, prev_completed, user["email"], prev_status=prev_status)

    _sync_reciprocal_dependencies(db, t, data)

    t.modified_at = now_iso()

    # activity + notifications for meaningful changes. The status and assignee
    # rows are written by task_history.record_edit below, with what each moved
    # from and to - and a rule's own change under the rule's name.
    acts = list(t.activity_ids or [])
    now_assignees = set(task_assignees(t))
    if wanted is not None and now_assignees != prev_assignees:
        # Assigning somebody LATER follows the task for you too, same as
        # creating it did. Only when people were actually added - taking an
        # assignee off is no reason to subscribe anyone. Skipped when this same
        # PATCH states the collaborator list explicitly: that is the caller
        # saying who is on it, including deciding it is not them.
        if (now_assignees - prev_assignees) and "follower_emails" not in data:
            _follow_as_actor(t, user["email"])
        # Only people newly ADDED are notified. Re-notifying everyone whenever a
        # third assignee joins would mail the original two about a task they
        # already hold.
        for who in (now_assignees - prev_assignees):
            if who != user["email"].lower():
                task_notify(db, kind="task_assigned", for_email=who,
                            title="You Were Assigned a Task",
                            body=f"{t.title}", task_id=t.id,
                            nexus_action={"view": "tasks", "sub": "mine", "label": "View task"})
    if t.completed and not prev_completed:
        acts.append(_log_completed(db, t, user["email"]))
    # Field history (Oct 22 2026): one row per field that really moved. After
    # the "completed" row, which a completion's status move is recorded on.
    acts += task_history.record_edit(db, t, hist_before, user["email"], auto)
    t.activity_ids = acts

    # After activity_ids is rebuilt above - task_due appends its own entries.
    due_entry = None
    # The approval was decided BEFORE the rules ran (held_due / person_ask,
    # above). A date that moved now is either the person's own cleared move
    # or a rule's move off the real date - neither needs asking. A held move
    # is filed after any rule move is recorded, so the task ends Requested.
    if "due_on" in data and (t.due_on or "")[:10] != prev_due:
        due_entry = task_due.record_due_change(
            db, t, prev_due, t.due_on or "",
            actor=task_automation.AUTOMATION_ACTOR if auto_moved_due else user["email"],
            source="automation" if auto_moved_due else "app")
        if due_entry is not None and not auto_moved_due:
            # What an Undo of this move puts back (POST /tasks/{id}/due/undo).
            due_entry["undo"] = {"agreement": prev_agreement, "proposal": prev_proposal}
            if (t.start_on or "") != prev_start:
                due_entry["undo"].update(startFrom=prev_start, startTo=t.start_on or "")
        # The generic "Due date changed" becomes the actual story.
        modified_kinds = [k for k in modified_kinds if k != "Due date changed"]
        modified_kinds.insert(0, _due_change_label(t, due_entry))
        req = task_due.requester_of(t)
        if req and req != user["email"].lower():
            task_notify(db, kind="task_due_changed", for_email=req,
                        title="Due Date Extended" if due_entry["extension"] else "Due Date Changed",
                        body=f"{t.title} - {_due_change_label(t, due_entry)}", task_id=t.id,
                        nexus_action={"view": "tasks", "sub": "mine", "label": "View task"})
    elif "due_on" in data:
        modified_kinds = [k for k in modified_kinds if k != "Due date changed"]
    elif wanted is not None and set(task_assignees(t)) != prev_assignees and t.due_on:
        # A new holder did not agree to the old holder's date.
        task_due.settle_agreement(t, user["email"])
    if person_ask:
        # The person's held move (decided before the rules, above). A start
        # date sent in the same edit waits with it (put back above, with the
        # due date): moving the start alone would stretch or squash the task
        # while the due date is still being asked about.
        held = {"Due date changed"}
        if "start_on" in data:
            held.add("Start date changed")
        task_due.request_extension(db, t, user["email"], held_due, person_ask, start_on=wanted_start)
        modified_kinds = [k for k in modified_kinds if k not in held]

    # A checklist subtask's new due date moves its step (Oct 20) - after the
    # approval decision above, so a held date moves nothing (Oct 22 2026).
    if (t.due_on or "")[:10] != (auto_before.get("due_on") or ""):
        import hr_checklists
        hr_checklists.task_due_changed(db, t, user["email"])
    if t.hr_checklist and ("assignee_email" in data or "assignee_emails" in data):
        import hr_checklists
        hr_checklists.task_reassigned(db, t, user["email"])

    # Completing a recurring task rolls the series forward to the next occurrence.
    spawned = _after_completed(db, t, user, prev_completed)

    # Automatic scheduling (Neil, 11/08/2026): the task itself when it is
    # auto, the tasks that follow it and its parent (the one it just left
    # too) are placed again - task_schedule.reschedule_successors, in this
    # same transaction. A manual task is never moved by it.
    auto_can_edit, auto_can_see = _auto_gates(db, user)
    auto_moves = task_schedule.reschedule_successors(
        db, t, actor=user["email"], can_edit=auto_can_edit,
        also=[prev_parent] if prev_parent and prev_parent != (t.parent_task_id or "") else ())

    db.commit()
    db.refresh(t)
    fire_task_event(t.id, "updated")
    if cascaded or refiled:
        fire_task_event("", "bulk")   # the subtasks it took along, as other multi-row writes do
    if spawned is not None:
        fire_task_event(spawned.id, "created")
    task_automation.run_after_commit(db, auto, background_tasks.add_task)
    _announce_auto_moves(auto_moves, user["email"], background_tasks.add_task)

    if wanted is not None and (set(task_assignees(t)) - prev_assignees):
        background_tasks.add_task(notify_task_event, t.id, "assigned", user["email"],
                                  new_assignees=sorted(set(task_assignees(t)) - prev_assignees))
    if t.completed and not prev_completed:
        background_tasks.add_task(notify_task_event, t.id, "completed", user["email"])
    for f in (set(t.follower_emails or []) - prev_followers):
        background_tasks.add_task(notify_task_event, t.id, "follower_added", user["email"], new_follower=f)
    if modified_kinds:
        # due_changed puts the requester on this email too (task_notify
        # _recipients_for) - Neil: "if a task changes due date it will notify
        # the requester".
        background_tasks.add_task(notify_task_event, t.id, "modified", user["email"],
                                  update_kind=", ".join(modified_kinds),
                                  due_changed=due_entry is not None,
                                  due_entry_at=(due_entry or {}).get("at") or "")
    # With its card preview: the client puts this copy in place of its own,
    # so a task without one would lose its cover until the next refresh.
    out = _with_previews(db, [t], user)[0]
    if auto_moves:
        # What automatic scheduling moved with this edit, each with its row,
        # so the screen can put them in place and say what moved.
        out["moved"] = _moved_payload(db, auto_moves, auto_can_see)
    return out


def _auto_gates(db: Session, user: dict):
    """(can_edit, can_see) for automatic scheduling: the same editor check
    the Timeline cascade uses (require_task_role - wall, role, sight) decides
    what the engine may move; `can_see` what the response may name."""
    def can_edit(d) -> bool:
        try:
            require_task_role(db, user, d, "editor")
            return True
        except HTTPException:
            return False

    def can_see(d) -> bool:
        try:
            assert_task_wall(db, user, d)
        except HTTPException:
            return False
        return task_visible_to(db, user, d)
    return can_edit, can_see


def _moved_payload(db: Session, moves: list, can_see=None) -> list:
    """The engine's moves for a response: each task's full row when the
    caller may see it (after the commit), else only {id, from, to}."""
    if not moves:
        return []
    rows = {r.id: r for r in db.query(models.Task).filter(models.Task.id.in_([m["id"] for m in moves])).all()}
    out = []
    for m in moves:
        row = rows.get(m["id"])
        if row is not None and (can_see is None or can_see(row)):
            out.append({**m, "task": task_to_dict(row)})
        else:
            out.append({"id": m["id"], "from": m["from"], "to": m["to"]})
    return out


def _announce_auto_moves(moves: list, actor: str, add_task=None) -> None:
    """After the commit: the realtime ping and ONE batched email per task
    automatic scheduling moved (notify_task_event batches it with the rest;
    mentions, urgent and due-today rules are its own). `add_task` is the
    request's BackgroundTasks.add_task; a sync endpoint without one sends
    inline, off the event loop."""
    for m in moves:
        fire_task_event(m["id"], "updated")
        kw = dict(update_kind=f"Rescheduled automatically after \"{m['cause']}\" moved", due_changed=True)
        if add_task is not None:
            add_task(notify_task_event, m["id"], "modified", actor, **kw)
        else:
            notify_task_event(m["id"], "modified", actor, **kw)


class SchedulePreviewBody(BaseModel):
    schedule_mode:   Optional[str] = None
    dependency_lags: Optional[dict] = None
    blocked_by_ids:  Optional[list] = None


@router.post("/{task_id}/schedule-preview")
def schedule_preview(task_id: str, body: SchedulePreviewBody, user: dict = Depends(get_current_user),
                     db: Session = Depends(get_db)):
    """What automatic scheduling WOULD move if this task were saved with
    these fields (the drawer asks before switching a task to Automatic, Neil
    11/08/2026). The engine runs on the row inside the transaction and the
    transaction is rolled back: nothing is written, nobody is told."""
    t = _get_task(db, task_id)
    assert_task_wall(db, user, t)
    require_task_role(db, user, t, "editor")
    data = validate_task_payload(db, body.model_dump(exclude_unset=True), task_id=task_id)
    # As the save itself asks: a task the caller may not see must not be read
    # through the dates it would give this one.
    _require_dependency_targets(db, user, t, data, t.id)
    can_edit, can_see = _auto_gates(db, user)
    try:
        for k, v in data.items():
            if v is not None:
                setattr(t, k, v)
        moves = task_schedule.reschedule_successors(db, t, actor=user["email"], can_edit=can_edit)
        rows = {r.id: r for r in db.query(models.Task).filter(models.Task.id.in_([m["id"] for m in moves])).all()} if moves else {}
        return {"moved": [{k: m[k] for k in ("id", "title", "from", "to")} if m["id"] in rows and can_see(rows[m["id"]])
                          else {k: m[k] for k in ("id", "from", "to")} for m in moves]}
    finally:
        db.rollback()


class RescheduleBody(BaseModel):
    start_on: Optional[str] = None
    due_on: Optional[str] = None
    cascade: Optional[bool] = True


@router.post("/{task_id}/reschedule")
def reschedule_task(task_id: str, body: RescheduleBody, background_tasks: BackgroundTasks,
                    user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Move a task's dates and push whatever waits on it (task_schedule.py).
    The Timeline's drag lands here. The task itself goes through update_task,
    so validation, roles, automation rules and the usual notifications all
    apply; the dependents are then shifted only as far as their dependency
    type demands, each with its own due-history line, event and email.
    Answers {task, moved: [tasks], skipped: [{id, title}]} - `skipped` are
    dependents the caller may not edit, left where they were. The task's own
    move is committed by update_task before the cascade runs, so a cascade
    that fails answers 200 with `cascadeError` and nothing moved: the drag DID
    save, and a 500 would have had the UI say it did not."""
    fields = {k: v for k, v in (("start_on", body.start_on), ("due_on", body.due_on)) if v is not None}
    if not fields:
        raise HTTPException(422, "Nothing to move: send start_on and/or due_on")
    before = _get_task(db, task_id).due_history
    entries_before = len(before) if isinstance(before, list) else 0
    primary = update_task(task_id, TaskUpdate(**fields), background_tasks, user=user, db=db)
    # The auto tasks that followed this move (task_schedule, 11/08/2026) ride
    # in `moved` with the cascade's, so the Timeline puts every bar in place
    # (only the rows the caller may see carry a task).
    auto_moved = [m["task"] for m in primary.pop("moved", []) if m.get("task")]
    t = _get_task(db, task_id)
    # A Timeline move may push other tasks, which the due-date Undo cannot
    # take back - the entry this move added says where it came from (undo_due).
    hist = list(t.due_history) if isinstance(t.due_history, list) else []
    if len(hist) > entries_before and isinstance(hist[-1], dict) and isinstance(hist[-1].get("undo"), dict):
        hist[-1] = {**hist[-1], "undo": {**hist[-1]["undo"], "via": "reschedule"}}
        t.due_history = hist
        db.commit()
        primary["dueHistory"] = hist
    prop = t.due_proposal if isinstance(t.due_proposal, dict) else {}
    wanted = (fields.get("due_on") or "")[:10]
    held = bool(wanted) and (t.due_agreement or "") == task_due.REQUESTED \
        and (t.due_on or "")[:10] != wanted and prop.get("dueOn") == wanted
    moved, skipped = [], []
    if body.cascade and held:
        # The move waits for approval, so nothing that waits on this task has
        # to move yet (01/01/2027): the approval pushes them (respond_due).
        t.due_proposal = {**prop, "cascade": True}
        db.commit()
        primary["dueProposal"] = t.due_proposal
    elif body.cascade:
        moved, skipped, auto_after, error = _push_waiting(db, t, user["email"], _auto_gates(db, user)[0],
                                                          background_tasks.add_task)
        if error:
            return {"task": primary, "moved": [], "skipped": [], "cascadeError": error}
        _, can_see = _auto_gates(db, user)
        auto_moved += [m["task"] for m in _moved_payload(db, auto_after, can_see) if m.get("task")]
    return {"task": primary, "moved": auto_moved + [task_to_dict(d) for d in moved],
            "skipped": [{"id": d.id, "title": d.title} for d in skipped]}


def _push_waiting(db: Session, t: models.Task, actor: str, can_edit, add_task=None) -> tuple:
    """Push what waits on `t` after its own move is committed - a Timeline
    drag, or the approval of one that was held - commit, and tell people.
    (moved, skipped, what automatic scheduling moved after them, error): a
    push that fails moves nothing and says why; `t`'s own move stands.
    `add_task`: see _announce_auto_moves."""
    auto_after = []
    try:
        # `can_edit` applies the company wall first (Oct 12 review): a manager
        # clears every role check, so without it a link to another company's
        # task would let this drag move that task. Reported as skipped.
        moved, skipped = task_schedule.push_dependents(db, t, actor=actor, can_edit=can_edit)
        for d in moved:
            req = task_due.requester_of(d)
            if req and req != actor.lower():
                task_notify(db, kind="task_due_changed", for_email=req,
                            title="Due Date Moved", body=f"{d.title} - moved with {t.title}", task_id=d.id,
                            nexus_action={"view": "tasks", "sub": "mine", "label": "View task"})
            # A pushed task may itself be followed by auto tasks (11/08/2026).
            auto_after += task_schedule.reschedule_successors(db, d, actor=actor, can_edit=can_edit)
        if moved:
            db.commit()
    except Exception as e:   # the dependents' rows are uncommitted; the task's own move stands
        db.rollback()
        if not isinstance(e, HTTPException):
            logging.getLogger(__name__).exception("reschedule cascade failed for task %s", t.id)
        return [], [], [], e.detail if isinstance(e, HTTPException) else "The tasks waiting on it could not be moved."
    _announce_auto_moves(auto_after, actor, add_task)
    for d in moved:
        db.refresh(d)
        fire_task_event(d.id, "updated")
        (add_task or (lambda fn, *a, **k: fn(*a, **k)))(
            notify_task_event, d.id, "modified", actor,
            update_kind=f"Rescheduled after \"{t.title}\" moved", due_changed=True)
    return moved, skipped, auto_after, ""


def _due_change_label(t: models.Task, entry: dict) -> str:
    frm, to = entry.get("from") or "", entry.get("to") or ""
    if not frm:
        label = f"Due date set to {task_due.us_date(to)}"
    elif not to:
        label = f"Due date removed (was {task_due.us_date(frm)})"
    else:
        label = f"Due date changed from {task_due.us_date(frm)} to {task_due.us_date(to)}"
    n = int(t.due_extension_count or 0)
    if entry.get("extension"):
        label += f" (extended {n} time{'s' if n != 1 else ''})"
    return label


# ── Due-date negotiation (Neil, Sep 24) ─────────────────────────────────────
# "The requester can set a target date. It is up to the assignee to confirm it,
# or push it out if they deny the timeline, and the two can hash it out." The
# state machine lives in task_due.py; these only check who may do what.
class DueProposal(BaseModel):
    due_on: str
    note: Optional[str] = ""


class DueAnswer(BaseModel):
    accept: bool = False
    note: Optional[str] = ""
    counter_on: Optional[str] = ""   # the requester's own suggestion instead


def _require_assignee(t: models.Task, user: dict) -> str:
    me = (user.get("email") or "").strip().lower()
    if me not in task_assignees(t):
        raise HTTPException(403, "Only the person assigned to this task can answer its due date.")
    if not t.due_on:
        raise HTTPException(409, "This task has no due date.")
    return me


def _under_lock(db: Session, t: models.Task) -> models.Task:
    """`t` as it stands once its row is ours (01/01/2027): two people acting
    on one date at once - one approves while another declines - take turns,
    and the second is judged on what the first left."""
    _lock_task_rows(db, [t.id])
    db.refresh(t)
    if t.deleted_at:
        raise HTTPException(404, "Task not found")
    return t


def _check_series_date(db: Session, t: models.Task, new_due: str) -> None:
    """A date proposed, suggested or approved keeps a repeating task's place
    in its series, as an edit of the date does (_series_order_problem)."""
    problem = _series_order_problem(db, t, new_due)
    if problem:
        raise HTTPException(422, problem)


def _due_done(db: Session, t: models.Task, moves: list = (), actor: str = "") -> dict:
    """Commit a due-negotiation step. `moves`: what automatic scheduling moved
    with it (task_schedule, 11/08/2026), told after the commit."""
    t.modified_at = now_iso()
    db.commit()
    db.refresh(t)
    fire_task_event(t.id, "updated")
    _announce_auto_moves(moves, actor)
    return task_to_dict(t)


@router.post("/{task_id}/due/confirm")
def confirm_due(task_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    t = _under_lock(db, _wall_task(db, user, task_id))
    me = _require_assignee(t, user)
    if (t.due_agreement or "") != "pending":
        raise HTTPException(409, "There is no due date waiting for you to confirm.")
    task_due.confirm(db, t, me)
    return _due_done(db, t)


# The start of a date question's history line (task_due.request_extension,
# propose): the two dates, before the reason and the note.
_ASKED_DATES = re.compile(r"asked to (?:extend|move) the due date from \S* ?to \d\d/\d\d/\d{4}")


@router.post("/{task_id}/due/propose")
def propose_due(body: DueProposal, task_id: str, user: dict = Depends(get_current_user),
                db: Session = Depends(get_db)):
    t = _under_lock(db, _wall_task(db, user, task_id))
    me = _require_assignee(t, user)
    # Negotiating is for a target you have not agreed to yet. Once it is yours,
    # moving it is an extension - change the date and it is counted.
    if (t.due_agreement or "") not in ("pending", "proposed"):
        raise HTTPException(409, "This due date is already agreed - change it directly instead.")
    due_on = _check_iso_date(body.due_on, "due_on")
    if not due_on or due_on == (t.due_on or "")[:10]:
        raise HTTPException(422, "Pick a date different from the current one.")
    _check_series_date(db, t, due_on)
    task_due.propose(db, t, me, due_on, (body.note or "").strip())
    return _due_done(db, t)


@router.post("/{task_id}/due/respond")
def respond_due(body: DueAnswer, task_id: str, user: dict = Depends(get_current_user),
                db: Session = Depends(get_db)):
    """Answer a date somebody asked for. Neil, 01/01/2027: the person it was
    put to may answer even when the task is private to others - that one
    question, without opening the task: they are told the title and the date
    and nothing else. For everybody else it stays a task that is not there."""
    t = _get_task(db, task_id)
    assert_task_wall(db, user, t)
    _under_lock(db, t)
    me = (user.get("email") or "").strip().lower()
    seen = task_visible_to(db, user, t)
    prop = t.due_proposal if isinstance(t.due_proposal, dict) else None
    if (t.due_agreement or "") == task_due.REQUESTED and prop is not None:
        # An extension waiting for approval (Oct 13 2026): the requester, an
        # assignee's manager, or a manager can say yes or no - no third date.
        allowed = set(prop.get("approvers") or []) | set(task_due.approvers_of(db, t))
        if not seen and (me not in allowed or user.get("external")):
            raise HTTPException(404, "Task not found")
        if me not in allowed and not is_manager(user):
            raise HTTPException(403, "Only whoever requested this task, or a manager, can approve this extension.")
        if me in task_assignees(t) and not is_manager(user):
            raise HTTPException(403, "You cannot approve an extension on your own task.")
        counter = ""
    else:
        asked = (t.due_agreement or "") == "proposed" and prop is not None
        deciders = task_due.deciders_of(db, t) if asked else []
        if not seen and (me not in deciders or user.get("external")):
            raise HTTPException(404, "Task not found")
        if not asked:
            raise HTTPException(409, "There is no proposed date to answer.")
        if me not in deciders and not is_manager(user):
            raise HTTPException(403, "Only whoever requested this task, or a manager, can answer the proposal.")
        counter = _check_iso_date(body.counter_on or "", "counter_on")
        if counter and counter in ((t.due_on or "")[:10], (prop.get("dueOn") or "")[:10]):
            raise HTTPException(422, "Suggest a date different from both the current and the proposed one.")
    if counter or body.accept:
        _check_series_date(db, t, counter or prop.get("dueOn") or "")
    moves = _respond_and_sync(db, t, me, body.accept, (body.note or "").strip(), counter_on=counter, user=user)
    out = _due_done(db, t, moves, me)
    if body.accept and prop.get("cascade") and not counter:
        # The Timeline drag it was asked with (reschedule_task) pushes what
        # waits on the task now - only what the person who dragged may edit.
        from task_project_follow import person_user
        asker = person_user(db, (prop.get("by") or "").lower())
        _push_waiting(db, t, me, _auto_gates(db, asker)[0])
    return out if seen else {"id": t.id, "title": t.title or "", "dueOn": (t.due_on or "")[:10], "answered": True}


def _respond_and_sync(db: Session, t: models.Task, me: str, accept: bool, note: str, counter_on: str = "",
                      user: dict | None = None) -> list:
    """task_due.respond, and a date it moved (an approved extension, an
    accepted proposal, a counter) moves a checklist subtask's step too -
    otherwise the step keeps the old date and its next sync moves the task
    back (Oct 22 2026) - and the auto tasks that follow it (11/08/2026).
    Returns the engine's moves for _due_done."""
    before = (t.due_on or "")[:10]
    task_due.respond(db, t, me, accept, note, counter_on=counter_on)
    if (t.due_on or "")[:10] != before:
        import hr_checklists
        hr_checklists.task_due_changed(db, t, me)
        return task_schedule.reschedule_successors(db, t, actor=me, can_edit=_auto_gates(db, user or {"email": me})[0])
    return []


class DueUndo(BaseModel):
    at: str     # the due_history entry being undone (its "at")


UNDO_WINDOW_MIN = 10


@router.post("/{task_id}/due/undo")
def undo_due(task_id: str, body: DueUndo, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Undo the caller's own due-date move (Oct 22 2026 - the Calendar drag's
    Undo). A second PATCH back would count the return trip as a move of its
    own (an extension, when the first one moved the date earlier) and bell
    the requester again; this takes the move OUT instead: the dates and the
    negotiation go back to how they were, its history entry and any extension
    it counted are removed, and the bells it raised and its still-queued
    email are withdrawn. Nothing new is sent. Only the latest move, made by
    the caller in the app within UNDO_WINDOW_MIN minutes, with the date
    unchanged since - otherwise 409. A move held for approval is a request;
    Withdraw (/due/withdraw) takes that back."""
    t = _get_task(db, task_id)
    assert_task_wall(db, user, t)
    require_task_role(db, user, t, "editor")
    # Read the history under the row lock: two Undos (or an Undo racing a
    # new move) must not both take the same entry out.
    _lock_task_rows(db, [t.id])
    db.refresh(t)
    me = (user.get("email") or "").strip().lower()
    hist = list(t.due_history) if isinstance(t.due_history, list) else []
    last = hist[-1] if hist and isinstance(hist[-1], dict) else {}
    undo = last.get("undo") if isinstance(last.get("undo"), dict) else None
    try:
        age = datetime.now(timezone.utc) - datetime.fromisoformat(last.get("at") or "")
    except ValueError:
        age = None
    if (not undo or last.get("at") != body.at or (last.get("by") or "").lower() != me
            or age is None or age > timedelta(minutes=UNDO_WINDOW_MIN)
            or (t.due_on or "")[:10] != (last.get("to") or "")[:10]
            or (t.due_agreement or "") == task_due.REQUESTED):
        raise HTTPException(409, "That change can no longer be undone - set the date again instead.")
    if undo.get("via") == "reschedule":
        # A Timeline move may have pushed the tasks waiting on it; taking
        # back only this one would leave them where it pushed them.
        raise HTTPException(409, "A move made on the Timeline can't be undone here - drag it back instead.")
    at = last["at"]
    # The field history tells the Undo too (the move's own rows stay - it
    # happened): the due date back, and the start date it took with it.
    hist_before = task_history.snapshot(t)
    undone_from = (t.due_on or "")[:10]
    t.due_on = (last.get("from") or "")[:10]
    if "startTo" in undo and (t.start_on or "") == undo.get("startTo"):
        t.start_on = undo.get("startFrom") or ""
    t.due_agreement = undo.get("agreement") or ""
    t.due_proposal = undo.get("proposal")
    t.due_history = hist[:-1]
    if last.get("extension"):
        t.due_extension_count = max(0, int(t.due_extension_count or 0) - 1)
    task_due._log(db, t, "due_changed", me, f"undid the due date change (back to {task_due.us_date(t.due_on)})"
                  if t.due_on else "undid the due date change (no due date again)",
                  change=task_history.due_change(undone_from, t.due_on or ""))
    task_history.record(db, t, hist_before, me, only={"startOn"})
    # Withdraw what the move told people: the requester's bell, a manager's
    # extension alert, and the "updated" email still waiting in the batch.
    kinds = ("task_due_changed", "task_due_extended")
    db.query(models.TaskNotification).filter(
        models.TaskNotification.task_id == t.id, models.TaskNotification.kind.in_(kinds),
        models.TaskNotification.created_at >= at).delete(synchronize_session=False)
    db.query(models.NexusNotification).filter(
        models.NexusNotification.ref_id == t.id, models.NexusNotification.type.in_([f"task_{k}" for k in kinds]),
        models.NexusNotification.created_at >= at).delete(synchronize_session=False)
    # Only the email that reports THIS move (it carries the entry's "at") -
    # another change the same person made meanwhile keeps its own.
    for q in (db.query(models.TaskEmailQueue)
              .filter(models.TaskEmailQueue.task_id == t.id, models.TaskEmailQueue.event_type == "modified",
                      models.TaskEmailQueue.actor_email == me, models.TaskEmailQueue.status == "pending").all()):
        if isinstance(q.payload, dict) and q.payload.get("due_entry_at") == at:
            q.status, q.drop_reason, q.updated_at = "dropped", "undone", now_iso()
    import hr_checklists
    hr_checklists.task_due_changed(db, t, me)
    # The auto tasks that followed the undone move follow it back (11/08/2026).
    moves = task_schedule.reschedule_successors(db, t, actor=me, can_edit=_auto_gates(db, user)[0])
    return _due_done(db, t, moves, me)


@router.post("/{task_id}/due/withdraw")
def withdraw_due(task_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Take back an extension request - whoever asked, or an assignee."""
    t = _under_lock(db, _wall_task(db, user, task_id))
    me = (user.get("email") or "").strip().lower()
    if (t.due_agreement or "") != task_due.REQUESTED:
        raise HTTPException(409, "There is no extension request to withdraw.")
    if me != ((t.due_proposal or {}).get("by") or "").lower() and me not in task_assignees(t):
        raise HTTPException(403, "Only whoever asked for this extension can withdraw it.")
    task_due.withdraw_extension(db, t, me)
    return _due_done(db, t)


def _live_descendants(db: Session, root_ids: list) -> list[models.Task]:
    """Every LIVE task under `root_ids` - subtasks, their subtasks, and so on -
    walking parent_task_id down a level at a time. The roots themselves are
    not included. Cycle-safe: a task is visited once however the data loops.
    Trashed rows are invisible to the query, so a branch already in the bin
    is not walked into."""
    seen = set(i for i in root_ids if i)
    frontier = list(seen)
    out: list[models.Task] = []
    while frontier:
        kids = db.query(models.Task).filter(models.Task.parent_task_id.in_(frontier)).all()
        frontier = []
        for k in kids:
            if k.id in seen:
                continue
            seen.add(k.id)
            out.append(k)
            frontier.append(k.id)
    return out


def relink_dependencies(db: Session, restored: list, now: str) -> None:
    """The dependencies of tasks just taken out of the Recycle Bin - a task
    with its subtasks, or a project's."""
    # Dependencies (12/16/2026). delete_task took the task off the OTHER
    # tasks' lists and kept its own, so a restore brought back links only one
    # side knew about. The gate reads a task's own Blocked By, so that side
    # is followed: whatever a restored task is still blocked by lists it
    # under Blocking again, and it stops listing a task that is no longer
    # blocked by it - that one was released at the delete and is not gated
    # again here.
    in_hand = {row.id: row for row in restored}
    named = {i for row in restored for i in [*(row.blocked_by_ids or []), *(row.blocking_ids or [])] if i}
    if named:
        live = {**{r.id: r for r in _tasks_by_ids(db, sorted(named - set(in_hand)))}, **in_hand}
        for row in restored:
            for blocker in (live.get(i) for i in (row.blocked_by_ids or [])):
                if blocker is not None and row.id not in (blocker.blocking_ids or []):
                    blocker.blocking_ids = sorted({i for i in (blocker.blocking_ids or []) if i} | {row.id})
                    blocker.modified_at = now
            still = [i for i in (row.blocking_ids or []) if i in live and row.id in (live[i].blocked_by_ids or [])]
            if still != list(row.blocking_ids or []):
                row.blocking_ids = still


def restore_task_tree(db: Session, t: models.Task, now: str) -> list[models.Task]:
    """Take a trashed task out of the Recycle Bin with exactly what was binned
    WITH it (Oct 21 2026) - shared by POST /tasks/{id}/restore and the
    Recycle Bin's restore (routers/task_projects.py), so the two cannot drift.

    "With it" is deleted_with == this task (delete_task stamps its whole
    subtree). A direct subtask binned before that stamp existed counts when it
    went in the very same delete - its deleted_at is the identical stamp.
    A subtask somebody deleted separately earlier stays in the bin.

    The task goes back into its parent's subtask list if that parent is live
    (delete_task cut it out), and each restored subtask is back on its own
    parent's list. Returns the restored rows other than `t`. Does not commit.

    A subtask whose parent is itself still in the Recycle Bin is refused
    (409): brought back alone it would be live under a parent nobody can see,
    so it would show up nowhere. One whose parent is gone for good (purged)
    comes back as a top-level task for the same reason."""
    parent_gone = False
    if t.parent_task_id:
        parent_row = (db.query(models.Task).execution_options(include_deleted=True)
                      .filter(models.Task.id == t.parent_task_id).first())
        if parent_row is not None and parent_row.deleted_at:
            raise HTTPException(409, "Restore its parent task first - it is in the Recycle Bin.")
        parent_gone = parent_row is None
    stamp = t.deleted_at or ""
    q = db.query(models.Task).execution_options(include_deleted=True)
    rows = q.filter(models.Task.deleted_with == t.id, models.Task.deleted_at != "").all()
    if stamp:
        rows += q.filter(models.Task.parent_task_id == t.id, models.Task.deleted_at == stamp,
                         (models.Task.deleted_with == "") | (models.Task.deleted_with.is_(None))).all()
    back = {r.id: r for r in rows if r.id != t.id}
    # The live rows this restore writes - the parent, the tasks named in a
    # dependency - are locked first, in id order (_lock_task_rows,
    # 12/16/2026): restores that land together each added to the parent's
    # list from the copy it had read. The binned rows themselves are out of
    # that query's sight and are written at the flush, as before.
    _lock_task_rows(db, [i for row in [t, *back.values()]
                         for i in (row.id, row.parent_task_id, *(row.blocked_by_ids or []),
                                   *(row.blocking_ids or []))])
    for row in [t, *back.values()]:
        row.deleted_at = ""
        row.deleted_by = ""
        row.deleted_with = ""
        row.modified_at = now
    if parent_gone:
        t.parent_task_id, t.narrowed_by = "", ""
    # Re-link each one into its parent's list. A parent restored in this same
    # call is still binned in the database (nothing is flushed yet), so the
    # rows in hand are looked at first.
    in_hand = {t.id: t, **back}
    for row in [t, *back.values()]:
        if not row.parent_task_id:
            continue
        parent = in_hand.get(row.parent_task_id)
        if parent is None:
            parent = db.query(models.Task).filter(models.Task.id == row.parent_task_id).first()
            if parent is not None and not db.is_modified(parent):
                db.refresh(parent, ["subtask_ids"])      # its list as it is now, under the lock
        if parent is not None and row.id not in (parent.subtask_ids or []):
            parent.subtask_ids = list(parent.subtask_ids or []) + [row.id]
            parent.modified_at = now
    relink_dependencies(db, [t, *back.values()], now)
    return list(back.values())


def _linked_outside(db: Session, gone: set) -> list:
    """Ids of the tasks outside `gone` that name one of them in a dependency,
    found from the two id lists alone (12/16/2026), so only those rows are
    read in full."""
    return [r[0] for r in db.query(models.Task.id, models.Task.blocked_by_ids, models.Task.blocking_ids).all()
            if r[0] not in gone and (gone.intersection(r[1] or []) or gone.intersection(r[2] or []))]


def _release_links(db: Session, naming: list, gone: set) -> None:
    """Take the binned tasks `gone` off the dependency lists of the tasks left
    behind (`naming`, _linked_outside - already locked). Every task of the
    binned tree (01/01/2027 - only the top one's links went, and a task kept a
    blocker nobody could see or take off). Links between two binned tasks
    stay: they go and come back together."""
    for other in _tasks_by_ids(db, naming):
        db.refresh(other, ["blocked_by_ids", "blocking_ids"])
        for field in ("blocked_by_ids", "blocking_ids"):
            kept = [x for x in (getattr(other, field) or []) if x not in gone]
            if len(kept) != len(getattr(other, field) or []):
                setattr(other, field, kept)
                other.modified_at = now_iso()


@router.delete("/{task_id}", status_code=204)
def delete_task(task_id: str, background_tasks: BackgroundTasks,
                user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Move to Trash - REVERSIBLE (Aug 27). Marks the task instead of dropping
    the row, so POST /tasks/{id}/restore can bring it back exactly as it was
    for NEXUS_TASK_TRASH_RETENTION_DAYS (default 90) - see GET /tasks/deleted
    and task_util.purge_task_permanently for what happens after that window.

    Parent/dependency links still detach immediately, same as before soft
    delete existed: a trashed task is invisible to every query (the
    do_orm_execute hook in database.py), so a dangling blockedByIds/
    subtaskIds entry left pointing at it would read as a broken reference on
    the tasks LEFT BEHIND, not as "this one's in the trash". Restore brings
    the task back into its parent's subtask list and shows it again under
    whatever it is still blocked by (restore_task_tree); the tasks it was
    blocking were released here and stay released."""
    t = _get_task(db, task_id)
    # company wall: another company's task is 404
    assert_task_wall(db, user, t)
    # The assignee counts on their own task here too. Note this cascade takes
    # the task's SUBTASKS with it (below), which may be assigned to other
    # people - deleting your own task can therefore remove someone else's.
    require_task_role(db, user, t, "editor")
    # Captured before the row is hidden - notify_task_event("deleted") runs in
    # the background AFTER this response, by which point the global
    # soft-delete filter already hides it, so there'd be nothing left to
    # look up.
    deleted_snapshot = {
        "code": t.code, "title": t.title, "status": t.status, "priority": t.priority,
        "assignee_email": t.assignee_email or "", "assignee_emails": task_assignees(t),
        "follower_emails": list(t.follower_emails or []),
        "created_by": t.created_by or "", "project_id": t.project_id or "", "due_on": t.due_on or "",
    }
    subs = _live_descendants(db, [task_id])
    gone = {task_id, *(sub.id for sub in subs)}
    naming = _linked_outside(db, gone)
    # Every row this delete writes is locked first, in id order
    # (_lock_task_rows, 12/16/2026): three subtasks deleted together from the
    # batch bar each rewrote the parent's list from the copy it had read, and
    # the last one to commit put the other two back on it.
    _lock_task_rows(db, [t.parent_task_id, task_id, *naming, *[sub.id for sub in subs]])
    # Again under the lock (01/01/2027): a subtask added while this waited goes
    # too, or it was left live under a binned parent. One added after waits for
    # this delete, and is refused (_create_task).
    late = [sub for sub in _live_descendants(db, [task_id]) if sub.id not in gone]
    if late:
        _lock_task_rows(db, [sub.id for sub in late])
        subs += late
        gone |= {sub.id for sub in late}
        naming = _linked_outside(db, gone)
    # A job's punch list keeps its rules here too (01/01/2027).
    import construction_tasks
    construction_tasks.guard_task_delete(db, [t, *subs], user)
    # detach from parent - from its list as it is now, under the lock
    if t.parent_task_id:
        parent = db.query(models.Task).filter(models.Task.id == t.parent_task_id).first()
        if parent:
            db.refresh(parent, ["subtask_ids"])
            parent.subtask_ids = [x for x in (parent.subtask_ids or []) if x != task_id]
            parent.modified_at = now_iso()   # so a delta fetch tells the other screens
    _release_links(db, naming, gone)
    # Trash the WHOLE subtree with it (Oct 21 2026 - only the direct subtasks
    # went before, leaving grandchildren live under a binned parent, where no
    # list can show them). Each one is stamped deleted_with = this task, the
    # way a project bins its tasks: restore brings back exactly that set, and
    # the Recycle Bin lists only this task, not every step under it. A
    # subtask trashed on its own earlier is already gone from the live tree,
    # so it is not swept in and keeps its own bin entry. trash_purge_loop
    # still purges each row independently.
    gone_ids = [task_id] + [sub.id for sub in subs]      # `subs`: read above, before the lock
    # Tombstone every id going to trash, in this same transaction - a delta
    # fetch (GET /tasks/delta) otherwise can't tell "gone" apart from
    # "unchanged, just not modified in this window".
    deleted_stamp = now_iso()
    for gid in gone_ids:
        db.add(models.TaskDeleteLog(id=gen_id(), task_id=gid, deleted_at=deleted_stamp))
    for row in [t, *subs]:
        row.deleted_at = deleted_stamp
        row.deleted_by = user["email"]
        row.modified_at = deleted_stamp
        row.deleted_with = task_id if row is not t else ""   # the task itself is its own bin entry
    # A timer still running on a trashed task would otherwise sit there
    # unstoppable and block that person's next Start; close it with the trash.
    for e in (db.query(models.TaskTimeEntry)
                .filter(models.TaskTimeEntry.task_id.in_(gone_ids), models.TaskTimeEntry.ended_at == "").all()):
        _stop_entry(db, e)
    log_activity(db, type="deleted", actor_email=user["email"], entity_id=task_id,
                 entity_code=t.code, entity_title=t.title, detail="moved this task to Trash")
    db.commit()
    fire_task_event(task_id, "deleted")
    background_tasks.add_task(notify_task_event, task_id, "deleted", user["email"], snapshot=deleted_snapshot)


# Manager = role level 3+, the same bar auth.require_manager enforces as a
# dependency. Needed as a plain predicate here because these endpoints admit
# TWO kinds of caller and so cannot gate at the signature.
def _is_manager_user(user: dict) -> bool:
    return (user.get("level") or 0) >= 3


def _may_untrash(user: dict, t: models.Task) -> bool:
    """Who can restore or permanently delete THIS trashed task.

    A manager, workspace-wide - or the person who deleted it. That second case
    is the point (Neil, Sept 8): the undo toast is gone within seconds, and a
    mistake you made yourself should not need somebody else's permission to fix.

    The direct ASSIGNEE counts too (Neil, Sept 9): somebody else deleting a task
    off your plate is precisely when you need it back, and having to find a
    manager for that is the friction this exists to remove. Followers and
    project members do not - "on my list" is the line, not "can see it".
    """
    me = (user.get("email") or "").lower()
    return (_is_manager_user(user)
            or (t.deleted_by or "").lower() == me
            or me in task_assignees(t))


@router.get("/deleted")
def list_deleted_tasks(scope: str = "", user: dict = Depends(get_current_user),
                       db: Session = Depends(get_db)):
    """The Recycle Bin.

    `scope=mine` is the surface OUTSIDE Manage: what YOU deleted, plus anything
    you were the direct assignee of. Deliberately NOT widened for managers
    (Neil, Sept 9) - a Global Admin opening their own bin was handed the whole
    company's deletions, which is the Manage view wearing the wrong name. Role
    decides what Manage shows; it does not decide what "mine" means.

    No scope = the Manage view: the whole workspace, manager-only.

    Assignee as well as deleter, because the person whose work it was is the one
    who notices it has gone - somebody else deleting a task off your plate is
    exactly the case where you need to get it back. Direct assignee only: a
    follower or a project member is not "their" task in the sense that matters
    here. Newest-deleted first."""
    days = _trash_retention_days()
    q = (db.query(models.Task).execution_options(include_deleted=True)
         .filter(models.Task.deleted_at != ""))
    mine = (scope or "").lower() == "mine"
    if not mine and not _is_manager_user(user):
        raise HTTPException(403, "Only a manager can see the whole workspace's Recycle Bin.")
    rows = q.order_by(models.Task.deleted_at.desc()).all()
    if mine:
        me = (user.get("email") or "").lower()
        rows = [t for t in rows
                if (t.deleted_by or "").lower() == me or me in task_assignees(t)]
    rows = wall_tasks(db, user, rows)   # company wall first
    out = []
    for t in rows:
        d = task_to_dict(t)
        d["deletedAt"] = t.deleted_at or ""
        d["deletedBy"] = t.deleted_by or ""
        purge_at = _iso_plus_days(t.deleted_at, days) if t.deleted_at else ""
        d["purgeAt"] = purge_at
        out.append(d)
    return out


@router.post("/{task_id}/restore")
def restore_task(task_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Put a trashed task - and the subtasks trashed alongside it - back,
    exactly as they were (restore_task_tree). The task rejoins its parent's
    subtask list when that parent is live, and what it is blocked by lists it
    under Blocking again. The tasks it was blocking were released when it was
    deleted (delete_task's docstring explains why) and are NOT gated again -
    reconnect them by hand if they need to wait for it."""
    t = (db.query(models.Task).execution_options(include_deleted=True)
           .filter(models.Task.id == task_id).first())
    if not t:
        raise HTTPException(404, "Task not found")
    # company wall: another company's trashed task is 404
    assert_task_wall(db, user, t)
    if not _may_untrash(user, t):
        raise HTTPException(403, "Only a manager, or whoever deleted it, can restore this task.")
    if not t.deleted_at:
        return task_to_dict(t)
    restore_task_tree(db, t, now_iso())
    log_activity(db, type="restored", actor_email=user["email"], entity_id=task_id,
                 entity_code=t.code, entity_title=t.title, detail="restored this task from Trash")
    db.commit()
    db.refresh(t)
    # A restore reappears in the next delta fetch the same way any other
    # update does (modified_at just moved past `since`) - no special-cased
    # "undelete" event for clients to handle.
    fire_task_event(task_id, "restored")
    return task_to_dict(t)


@router.delete("/{task_id}/permanent", status_code=204)
def delete_task_permanent(task_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Empty one item from Trash early, instead of waiting out the retention
    window. Irreversible - unlike DELETE /tasks/{id}, there is no undo."""
    t = (db.query(models.Task).execution_options(include_deleted=True)
           .filter(models.Task.id == task_id).first())
    if t:
        # company wall: another company's trashed task is 404
        assert_task_wall(db, user, t)
        if not _may_untrash(user, t):
            raise HTTPException(403, "Only a manager, or whoever deleted it, can permanently delete this task.")
    if not purge_task_permanently(db, task_id, actor_email=user["email"]):
        raise HTTPException(404, "That task isn't in the trash")
    db.commit()


class BulkDates(BaseModel):
    """A date change worked out PER TASK on the server (Oct 22 2026, the
    batch bar's Dates action): each task moves from its own stored date, read
    under the row lock, never from what the browser last saw.
      shift      `days` whole days (+/-) on both start and due; with
                 `skip_weekends` they are business days and land on a weekday.
                 A task without a due date is skipped.
      set_due    due date = `on`        set_start  start date = `on`
      clear_due  no due date"""
    op: str
    days: int = 0
    skip_weekends: bool = False
    on: str = ""


class TaskPosition(BaseModel):
    id: str
    position: float


class TaskOrder(BaseModel):
    positions: list[TaskPosition] = []


_MAX_ORDER = 2000


@router.put("/order")
def order_tasks(body: TaskOrder, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """New places in the manual order for several tasks at once (01/01/2027):
    a task dropped between two that share a position needs the ones beside it
    spaced out first (lib.js placedPositions). Each is checked as a PATCH of
    its position is; one the caller may not change keeps its place and the
    rest still move. One UPDATE for the lot."""
    want = {p.id: p.position for p in body.positions if p.id}
    if len(want) > _MAX_ORDER or not all(math.isfinite(v) for v in want.values()):
        raise HTTPException(422, "That order cannot be saved.")
    _lock_task_rows(db, want)
    import auth
    scope = auth.company_scope(user, db)
    rows = wall_tasks(db, user, db.query(models.Task).filter(models.Task.id.in_(list(want))).all(), scope=scope)
    inside: dict = {}   # project id -> is the caller an editor of it (worked out once each)
    seen: dict = {}

    def may_move(t) -> bool:
        pid = t.project_id or ""
        if pid and not user.get("external"):
            if pid not in inside:
                try:
                    require_project_role(db, user, project_for_task(db, t), "editor")
                    inside[pid] = True
                except HTTPException:
                    inside[pid] = False
            if inside[pid]:
                return True
        try:
            require_task_role(db, user, t, "editor", scope=scope, visible_cache=seen)
            return True
        except HTTPException:
            return False
    moved = {t.id: want[t.id] for t in rows if (t.position or 0.0) != want[t.id] and may_move(t)}
    if moved:
        db.query(models.Task).filter(models.Task.id.in_(list(moved))).update(
            {models.Task.position: case(moved, value=models.Task.id, else_=models.Task.position),
             models.Task.modified_at: now_iso()}, synchronize_session=False)
        db.commit()
        fire_task_event("", "bulk")
    return {"moved": len(moved)}


class BulkUpdate(BaseModel):
    ids: list[str]
    patch: dict[str, Any] = {}
    # Sent instead of `patch`. The answer is then {tasks, changed, skipped,
    # sentForApproval} - `tasks` is the list every other bulk call answers with.
    dates: Optional[BulkDates] = None
    # Add Label / Remove Label (Oct 22 2026): MERGED into each task's own
    # labels under the row lock (task_labels.merge_tags, by key - "urgent"
    # is "Urgent"), where patch["tags"] replaces them. Sent on their own.
    tags_add: Optional[list[str]] = None
    tags_remove: Optional[list[str]] = None


_BULK_DATE_OPS = ("shift", "set_due", "set_start", "clear_due")
_MAX_SHIFT_DAYS = 3650


def _shift_day(iso: str, days: int, skip_weekends: bool) -> str:
    """`iso` moved `days` days. With `skip_weekends`, `days` counts weekdays
    only, so the result is always a Monday-Friday (a Saturday +1 is Monday)."""
    d = date.fromisoformat(iso[:10])
    if not skip_weekends:
        return (d + timedelta(days=days)).isoformat()
    step = 1 if days > 0 else -1
    left = abs(days)
    while left:
        d += timedelta(days=step)
        if d.weekday() < 5:
            left -= 1
    return d.isoformat()


def _check_bulk_dates(dates: BulkDates) -> None:
    if dates.op not in _BULK_DATE_OPS:
        raise HTTPException(422, f"Unknown date change {dates.op!r}.")
    if dates.op == "shift" and not (0 < abs(dates.days) <= _MAX_SHIFT_DAYS):
        raise HTTPException(422, f"Shift by 1 to {_MAX_SHIFT_DAYS} days, earlier or later.")
    if dates.op in ("set_due", "set_start"):
        if not dates.on:
            raise HTTPException(422, "Pick a date.")
        _check_iso_date(dates.on, "on")


def _bulk_date_changes(db: Session, dates: BulkDates, rows: list) -> tuple[dict, int, list]:
    """{task id: {field: new value}} for the rows the change moves, how many a
    shift skipped for having no due date, and the rows left alone for a
    reason ([{id, title, code, reason}]): a repeating task that would land on
    or before its previous occurrence (_series_order_problem), or a stored due
    date that cannot be read. A start date that cannot be read is treated as
    no start - the due date still moves."""
    out, skipped, blocked = {}, 0, []
    series: dict = {}   # the recurring rows, loaded once for the batch

    def _shift(iso: str) -> str:
        try:
            return _shift_day(iso, dates.days, dates.skip_weekends)
        except OverflowError:
            raise HTTPException(422, f"{t.title}: that shift goes past the end of the calendar.")

    for t in rows:
        due, start = (t.due_on or "")[:10], (t.start_on or "")[:10]
        if dates.op == "shift":
            if not due:
                skipped += 1
                continue
            try:
                ch = {"due_on": _shift(due)}
            except ValueError:
                blocked.append({"id": t.id, "title": t.title or "", "code": "unreadable",
                                "reason": "Its due date could not be read."})
                continue
            if start:
                try:
                    ch["start_on"] = _shift(start)
                except ValueError:
                    pass        # an unreadable start: treated as no start
        elif dates.op == "set_due":
            ch = {"due_on": dates.on[:10]} if due != dates.on[:10] else {}
        elif dates.op == "set_start":
            ch = {"start_on": dates.on[:10]} if start != dates.on[:10] else {}
        else:   # clear_due
            if due and _clearing_stops_series(t):
                blocked.append({"id": t.id, "title": t.title or "", "code": "series", "reason": SERIES_NEEDS_DUE})
                continue
            ch = {"due_on": ""} if due else {}
        if ch:
            out[t.id] = ch
    # A repeating task must keep its place in its series - judged against
    # the NEW dates of its siblings in this batch. Leaving one out changes
    # what the others are judged against, so it runs until nothing new is
    # left out (each round leaves at least one out, or stops).
    by_id = {t.id: t for t in rows}
    while True:
        moving = {i: ch["due_on"] for i, ch in out.items() if ch.get("due_on")}
        stuck = []
        for i, nd in moving.items():
            problem = _series_order_problem(db, by_id[i], nd, series, moving)
            if problem:
                stuck.append({"id": i, "title": by_id[i].title or "", "code": "series", "reason": problem})
        if not stuck:
            break
        for b in stuck:
            out.pop(b["id"], None)
        blocked += stuck
    return out, skipped, blocked


_BULK_ALLOWED = {"status", "priority", "assignee_email", "assignee_emails", "team_id", "project_id",
                 "completed", "tags", "due_on", "start_on", "is_milestone", "custom_field_values",
                 # A project's own sections (Custom grouping, Oct 13 2026): the
                 # batch bar's Move to Section.
                 "section_id"}


def _bulk_label_change(body: "BulkUpdate", patch: dict) -> tuple[list, list]:
    """The batch bar's Add Label / Remove Label, cleaned: names trimmed,
    blanks dropped, each label once. Refused alongside any patch field
    (patch["tags"] replaces the labels outright; anything else is a second
    edit) - the same rule the Dates action keeps."""
    if body.tags_add is None and body.tags_remove is None:
        return [], []
    import task_labels
    if patch:
        # One kind of change per batch, the rule the Dates action keeps.
        raise HTTPException(422, "Add or remove labels on their own, not together with other fields.")

    def _clean(names, new: bool) -> list:
        out, seen = [], set()
        for n in names or []:
            v = task_labels.clean_name(n)
            if v and task_labels.label_key(v) not in seen:
                # Only a label being ADDED keeps the length rule; one being
                # removed already exists and must stay removable.
                if new and len(v) > task_labels.MAX_NAME:
                    raise HTTPException(422, f"A label can be at most {task_labels.MAX_NAME} characters.")
                seen.add(task_labels.label_key(v))
                out.append(v)
        return out
    add, remove = _clean(body.tags_add, True), _clean(body.tags_remove, False)
    if not add and not remove:
        raise HTTPException(422, "Pick a label to add or remove.")
    return add, remove


def _merge_custom_field_values(db: Session, current, change, defs: dict | None = None) -> dict:
    """A task's custom-field values after a bulk edit (Oct 13 2026: Property
    and the other custom columns could not be set on several tasks at once).

    `change` is {field_id: value} for just the fields being set - it is MERGED
    into each task's own values, never written over them, so setting Property
    on twenty tasks keeps whatever else each one carries. An empty value ("",
    None, []) clears that field. The rest goes through the same coercion a
    single edit does, so a bulk value lands in the same shape. `defs`: the
    definitions when the caller already loaded them (a batch)."""
    merged = dict(current or {}) if isinstance(current, dict) else {}
    if not isinstance(change, dict):
        return merged
    clears = [fid for fid, v in change.items() if v in ("", None) or v == []]
    for fid in clears:
        merged.pop(fid, None)
    merged.update(coerce_custom_field_values(db, {k: v for k, v in change.items() if k not in clears}, defs=defs))
    return merged


def _blockers_first(rows: list, completing) -> list:
    """`rows` with every task after the in-batch tasks that block it
    (Kahn's algorithm over blocked_by_ids edges whose blocker is in the batch
    and being completed - `completing(row)` says which), otherwise in their
    given order. Tasks caught in a loop among themselves come last: none of
    them can be assumed done first, so the gate refuses them. Linear in the
    batch and its edges."""
    by_id = {t.id: t for t in rows}
    done_ids = {t.id for t in rows if completing(t)}
    waits: dict = {t.id: 0 for t in rows}
    unblocks: dict = {t.id: [] for t in rows}
    for t in rows:
        for b in dict.fromkeys(i for i in (t.blocked_by_ids or []) if i):
            if b in done_ids and b != t.id:
                waits[t.id] += 1
                unblocks[b].append(t.id)
    ready = [t.id for t in rows if waits[t.id] == 0]
    order, i = [], 0
    while i < len(ready):
        tid = ready[i]
        i += 1
        order.append(tid)
        for d in unblocks[tid]:
            waits[d] -= 1
            if waits[d] == 0:
                ready.append(d)
    placed = set(order)
    order += [t.id for t in rows if t.id not in placed]
    return [by_id[x] for x in order]


def _typed_patch(patch: dict) -> dict:
    """A bulk patch held to the types a single PATCH is (01/01/2027: it is a
    free dict, and a list for a status was a 500, a word for the labels was
    stored). 422 names the field. An empty place or date may come as null."""
    try:
        data = TaskUpdate(**patch).model_dump(exclude_unset=True)
    except ValidationError as e:
        first = e.errors()[0]
        raise HTTPException(422, f"{first['loc'][0]}: {first['msg']}")
    for k, v in data.items():
        if v is None:
            if k in ("project_id", "section_id", "team_id", "due_on", "start_on"):
                data[k] = ""
            elif k not in ("assignee_email", "assignee_emails"):   # null there says nothing (_assignees_from)
                raise HTTPException(422, f"{k}: a value is needed.")
    return data


@router.post("/bulk")
def bulk_update(body: BulkUpdate, user: dict = Depends(get_current_user), db: Session = Depends(get_db),
                background_tasks: BackgroundTasks = None):
    # One workflow event per task and change is held and written as ONE insert
    # before the commit (workflows.emit.batched, as the task import does).
    from workflows.emit import batched
    with batched(db):
        return _bulk_update(body, user, db, background_tasks.add_task if background_tasks is not None else None)


def _bulk_update(body: BulkUpdate, user: dict, db: Session, add_task=None):
    patch = _typed_patch({k: v for k, v in (body.patch or {}).items() if k in _BULK_ALLOWED})
    # Same validation update_task applies. Without it bulk was a way around it:
    # an arbitrary status set here still created a phantom board column. A
    # labels replace is judged against what EACH row carries now, with the
    # labels in use read once (task_labels.check_new_tags / known_keys).
    if isinstance(patch.get("tags"), list) and body.ids:
        import task_labels
        tags = task_labels.merge_tags(patch["tags"])
        known = task_labels.known_keys(db, tags) if any(
            len(x) > task_labels.MAX_NAME for x in tags) or len(tags) > task_labels.MAX_PER_TASK else set()
        for (row_tags,) in db.query(models.Task.tags).filter(models.Task.id.in_(body.ids)).all():
            task_labels.check_new_tags(tags, row_tags or [], db, known)
        rest = {k: v for k, v in patch.items() if k != "tags"}
        patch.update(validate_task_payload(db, rest), tags=tags)
    else:
        validate_task_payload(db, patch)
    dates = body.dates
    locked: set = set()
    if dates is not None:
        if patch or body.tags_add or body.tags_remove:
            raise HTTPException(422, "Change dates on their own, not together with other fields.")
        _check_bulk_dates(dates)
    tags_add, tags_remove = _bulk_label_change(body, patch)
    rows = db.query(models.Task).filter(models.Task.id.in_(body.ids)).all()
    # The company wall, all-or-nothing like the editor check below (Oct 21
    # 2026). A manager clears every role check, so without this one batch
    # could reassign or close another company's tasks by id. 404, as for one
    # task: the caller learns nothing about which ids exist over the wall.
    import auth
    scope = auth.company_scope(user, db)   # once for the batch
    if len(wall_tasks(db, user, rows, scope=scope)) != len(rows):
        raise HTTPException(404, "Task not found")
    # Same editor requirement update_task enforces per task. Without this, bulk
    # was a straight bypass of it: _BULK_ALLOWED covers assignee, project,
    # completed and due date, so anyone who could merely VIEW a task could
    # reassign or close it by routing through here instead of PATCH.
    # All-or-nothing on purpose - a partial apply would leave the caller with no
    # way to tell which ids were silently skipped.
    seen: dict = {}   # an external's visible projects, worked out once for the batch
    for t in rows:
        require_task_role(db, user, t, "editor", scope=scope, visible_cache=seen)
    # The rest of what a single PATCH checks (Oct 21 2026), all before any row
    # is written so the batch stays all-or-nothing: editor on the project the
    # tasks are moved into, newly added assignees are directory people on each
    # task's side of the wall, and no required custom field is left empty by
    # this edit (see _newly_missing_required for what is NOT refused).
    dest = (patch.get("project_id") or "") if "project_id" in patch else ""
    if dest and any((t.project_id or "") != dest for t in rows):
        _require_destination_projects(db, user, [dest])
    if patch.get("section_id"):
        if "project_id" in patch:
            _check_move_section(db, patch["section_id"], dest)
        else:
            sec = db.query(models.TaskSection.project_id).filter(models.TaskSection.id == patch["section_id"]).first()
            # A row already filed in a project the section is in (its own, or
            # one it is also in) needs no second look; _check_own_section
            # answers for the rest (a subtask reaches its project by its parent).
            for t in rows:
                if sec is None or (sec[0] or "") not in {t.project_id or "", *(t.project_ids or [])}:
                    _check_own_section(db, t, patch)
    import construction_tasks
    # The field definitions, read once for the batch.
    fields = (db.query(models.TaskCustomField).all()
              if "custom_field_values" in patch or "project_id" in patch else [])
    defs = {f.id: f for f in fields}
    for t in rows:
        construction_tasks.guard_task_change(db, t, user, patch)   # a job's punch list, as update_task asks
        if dest and (t.project_id or "") != dest:
            _require_open_up_for_refile(db, user, t, [dest])
        current = task_assignees(t)
        wanted = _assignees_from(patch, list(current))
        _require_people(db, t, [w for w in (wanted or []) if w not in current], actor=user["email"],
                        user=user)
        if "custom_field_values" in patch or "project_id" in patch:
            project_after = (patch["project_id"] if "project_id" in patch else t.project_id) or ""
            values_after = (_merge_custom_field_values(db, t.custom_field_values, patch["custom_field_values"], defs)
                            if "custom_field_values" in patch else (t.custom_field_values or {}))
            missing = _newly_missing_required(db, t, t.project_id or "", t.custom_field_values or {},
                                              project_after, values_after, fields)
            if missing:
                raise HTTPException(422, f"{t.title}: {_required_message(db, missing, project_after)}")
    if dates is not None or tags_add or tags_remove or {"due_on", "start_on", "custom_field_values"} & set(patch):
        # Each task moves from ITS OWN date, so once the walls and roles have
        # passed the rows are locked (id order, the module's lock order -
        # _lock_task_rows; nothing is locked or written before it) and read
        # again under the lock: two shifts at once queue up instead of both
        # starting from the same old date. A date change takes no code counter.
        # Adding / removing labels merges into each task's own labels the same
        # way, so two batches at once never drop each other's labels - and so
        # do custom fields and a plain due date (01/01/2027: a field somebody
        # saved meanwhile was written over). The rows a project change or a
        # roll-forward in the same call locks below go in this one call too.
        also = []
        if "project_id" in patch:
            also = [r.id for r in _subtree_rows(db, body.ids)[0]]
        for t in rows:
            if (isinstance(t.recurrence, dict) and t.recurrence.get("freq") and not t.completed
                    and _resolve_completed(patch, False)):
                also += _spawn_write_ids(db, t)
        locked.update(_lock_task_rows(db, [*body.ids, *also]))
        rows = db.query(models.Task).filter(models.Task.id.in_(body.ids)).populate_existing().all()
    if "due_on" in patch:
        # The single edit's guards for a repeating task (12/16/2026) - a
        # batch that sends the date as a plain field skipped them, so an
        # earlier occurrence could pass the live one and stop the series.
        # Judged against the batch's own new date, refused like one task is.
        new_due = (patch.get("due_on") or "")[:10]
        series: dict = {}
        moving = {t.id: new_due for t in rows} if new_due else {}
        for t in rows:
            if new_due == (t.due_on or "")[:10]:
                continue
            problem = _series_order_problem(db, t, new_due, series, moving)
            if (not problem and not new_due and _clearing_stops_series(t)
                    and not _resolve_completed(patch, bool(t.completed))):
                problem = SERIES_NEEDS_DUE
            if problem:
                raise HTTPException(422, f"{t.title}: {problem}")
    if tags_add or tags_remove:
        import task_labels
        new_tags = {t.id: task_labels.merge_tags(t.tags, tags_add, tags_remove) for t in rows}
        for t in rows:
            if len(new_tags[t.id]) > task_labels.MAX_PER_TASK and len(new_tags[t.id]) > len(t.tags or []):
                raise HTTPException(422, f"{t.title}: a task can carry at most {task_labels.MAX_PER_TASK} labels.")
    if "status" in patch or "completed" in patch:
        # Same-batch dependencies (Oct 21 2026): when A blocks B and both are
        # completed in this one call, A counts as done for B's gate once A has
        # passed its OWN gate. The batch is put in blocker-first order over
        # its in-batch edges (_blockers_first) and gated in one pass; a task
        # whose in-batch blocker has not passed - a loop among them included -
        # refuses the whole batch with the usual 400. A single PATCH is
        # unchanged.
        done_in_batch: set = set()
        for t in _blockers_first(rows, lambda r: _resolve_completed(patch, bool(r.completed)) and not r.completed):
            prev_status, prev_completed = t.status, bool(t.completed)
            new_status = patch.get("status", prev_status)
            new_completed = bool(patch.get("completed", prev_completed)) or (patch.get("status") == "completed")
            _check_dependency_gate(db, t, prev_status, prev_completed, new_status, new_completed,
                                   assume_done=frozenset(done_in_batch))
            if new_completed and not prev_completed:
                done_in_batch.add(t.id)
    # The tasks whose project this call really changes, and the subtasks that
    # go with them (_refiled_with) - locked before anything is written.
    moving = [t for t in rows if _project_changes(db, t, dest)] if "project_id" in patch else []
    refiled = _refiled_with(db, user, moving, dest)
    moving_ids = {t.id for t in moving}
    # Lock order (Oct 21 2026, see _lock_task_rows). Only when this call will
    # roll a series forward: the rows that will roll and the rows each one
    # writes besides itself (its parent occurrence, its subtasks) are locked
    # HERE, in id order, before the HR checklist landing below writes rows and
    # before any next occurrence takes the task-code counter. A patch that
    # completes nothing recurring takes no locks up front, as before.
    def _will_roll(r, completing: bool) -> bool:
        rec = r.recurrence if isinstance(r.recurrence, dict) else {}
        return bool(completing and rec.get("freq") and not rec.get("nextOccurrenceId"))

    def _lock_rolling(heads) -> None:
        ids = set()
        for h in heads:
            ids |= {h.id, *_spawn_write_ids(db, h)}
        if ids - locked:
            _lock_task_rows(db, ids - locked)
            locked.update(ids)
    _lock_rolling([t for t in rows if _will_roll(t, _resolve_completed(patch, bool(t.completed)) and not t.completed)])
    # Captured before the patch lands so the activity entries below can say what
    # actually changed rather than restating the new value for every row.
    before = {t.id: (t.status, bool(t.completed), tuple(task_assignees(t))) for t in rows}
    before_due = {t.id: (t.due_on or "")[:10] for t in rows}
    before_start = {t.id: t.start_on or "" for t in rows}
    # The Dates action's per-task values (only the moved rows have an entry).
    # A recurring occurrence moves alone: its rule is never touched.
    row_dates, skipped, blocked = _bulk_date_changes(db, dates, rows) if dates is not None else ({}, 0, [])
    held_count = 0
    auto_before = {t.id: task_automation.snapshot(t) for t in rows}
    hist_before = {t.id: task_history.snapshot(t) for t in rows}   # field history
    batch_ids_set = set(hist_before)   # recorded by record_edit - the HR checklist sync skips them
    rules = task_automation._enabled_rules(db)   # read once for the batch, as the task import does
    asked_people = None      # task_due.people_on for the batch, read when a date first needs it
    auto_by_id: dict = {}
    auto_results: list = []
    auto_changed: dict[str, dict] = {}   # task id -> fields the rules wrote on that row
    auto_budget: dict = {}   # create_task caps for the whole batch (task_automation.MAX_CREATES_PER_REQUEST)
    held_due: dict = {}      # task id -> (wanted date, approvers, wanted start): a due move held for approval
    actor = (user["email"] or "").lower()
    _refile_subtree(db, user, refiled, dest, now_iso())
    for t in rows:
        prev_status, prev_completed, _ = before[t.id]
        # Decided BEFORE the loop writes anything, from the payload and the
        # previous value - the same call update_task makes. `status` used to
        # fall through to the setattr below, so bulk-setting it to "completed"
        # left the flag off (no strikethrough, still emailed as overdue), and
        # bulk-setting it to anything else left a completed task stuck in the
        # Completed bucket. Which of the two won even depended on dict order.
        new_completed = _resolve_completed(patch, prev_completed)
        for k, v in patch.items():
            if k == "completed":
                continue    # handled by _apply_completion below
            if k in ("assignee_email", "assignee_emails"):
                continue    # applied together, below
            if k == "custom_field_values":
                # Merged into this task's own values - see
                # _merge_custom_field_values. A new dict, so the JSON column
                # registers the change.
                t.custom_field_values = _merge_custom_field_values(db, t.custom_field_values, v, defs)
                continue
            setattr(t, k, v)
        for k, v in row_dates.get(t.id, {}).items():
            setattr(t, k, v)
        if (tags_add or tags_remove) and new_tags[t.id] != list(t.tags or []):
            t.tags = new_tags[t.id]   # a new list, so the JSON column registers it
        bulk_assignees = _assignees_from(patch, list(before[t.id][2]))
        if bulk_assignees is not None:
            set_task_assignees(t, bulk_assignees)
        # A section and a team both belong to ONE project, so carrying either
        # across a move leaves the task pointing at a section the destination
        # does not have - it then renders under a phantom group that no board
        # can show or clear. Done here rather than in the client so no caller
        # can skip it (the drawer's single-task picker clears team_id by hand;
        # bulk moves 31 rows at a time and must not depend on remembering).
        # An explicit team_id or section_id in the same patch still wins, and a
        # task already in the destination keeps the ones it has.
        if t.id in moving_ids:
            if "section_id" not in patch:
                t.section_id = ""
            if "team_id" not in patch:
                t.team_id = ""
        if "project_id" in patch:
            # Same re-clean update_task does: the primary must never also sit
            # in the "also in" extras list.
            t.project_ids = _extra_project_ids(t.project_ids, t.project_id or "")
        # APPROVAL BEFORE AUTOMATION (Oct 22 2026), as in update_task: a due
        # move that needs approval is held NOW, so the rules see the real
        # date and never move (or fire on) an unapproved one. Filed below,
        # after the activity list, where it always was. The Dates action's
        # per-task values (row_dates, the calendar's shift) count as sent.
        if (("due_on" in patch or "due_on" in row_dates.get(t.id, {}))
                and (t.due_on or "")[:10] != before_due[t.id]):
            if asked_people is None:
                asked_people = {} if is_manager(user) else task_due.people_on(db, rows)
            ask = task_due.needs_approval(db, t, before_due[t.id], t.due_on or "", actor,
                                          privileged=is_manager(user),
                                          # New people on it in this same call are not in that read.
                                          people=None if bulk_assignees is not None else asked_people)
            if ask:
                # A start date moved with it waits too (see update_task) -
                # put back now, so the rules and the field history see the
                # real start; it moves on approval.
                wanted_start = ""
                if "start_on" in {**patch, **row_dates.get(t.id, {})}:
                    if (t.start_on or "") != before_start[t.id]:
                        wanted_start = t.start_on or ""
                    t.start_on = before_start[t.id]
                held_due[t.id] = ((t.due_on or "")[:10], ask, wanted_start)
                t.due_on = before_due[t.id]
        # Same rule as the single PATCH: dragging 20 cards out of Not Started on
        # the board is 20 tasks starting today, and they must not need a second
        # pass through the Timeline cell to say so. After the approval hold,
        # as there: a start held with the due date is put back first, so a
        # task with no start of its own is stamped today (Oct 22 2026).
        _autostamp_start(t, prev_status, t.status or "", lambda: _today_for(db, user.get("email")))
        # Same engine pass update_task makes, per row - a rule on "status
        # changes to X" fires whether twenty cards were dragged or one.
        auto = task_automation.run_for_change(
            db, t, event="bulk", before=auto_before[t.id], completed=new_completed,
            gate=lambda ps, pc, ns, nc, _t=t: _check_dependency_gate(db, _t, ps, pc, ns, nc),
            actor=user["email"], budget=auto_budget, rules=rules)
        auto_by_id[t.id] = auto
        if auto.changed:
            auto_changed[t.id] = auto.changed
            new_completed = _resolve_completed({**patch, **auto.changed}, prev_completed)
        if auto.after_commit:
            auto_results.append(auto)
        # The shared completion path (flag + HR checklist), as update_task.
        _land_completion(db, t, new_completed, prev_completed, user["email"], exclude_ids=batch_ids_set,
                         prev_status=prev_status)
        t.modified_at = now_iso()

    # The FINAL state, after the automation rules (Oct 21 2026). A rule may
    # have reopened a task the gate above counted as done for its dependent,
    # or completed one nobody asked for: every row whose status or completion
    # moved is gated again against what the batch now really holds (rows in
    # the batch read back as they stand in this request). Still all or
    # nothing - the raise drops the whole uncommitted batch.
    for t in rows:
        prev_status, prev_completed, _ = before[t.id]
        if t.status != prev_status or bool(t.completed) != prev_completed:
            _check_dependency_gate(db, t, prev_status, prev_completed, t.status or "", bool(t.completed))
    # ...and a recurring row a rule completed is locked (with its extra rows)
    # now, before any next occurrence below takes the task-code counter.
    _lock_rolling([t for t in rows if _will_roll(t, bool(t.completed) and not before[t.id][1])])

    # Activity + notifications. Bulk previously did NEITHER: reassigning fifty
    # tasks told nobody and left no audit trail, while the same edit made one at
    # a time through PATCH did both.
    #
    # Activity is per task (it's an audit trail - one row per thing that
    # changed), but the bell notification is AGGREGATED per person: fifty
    # separate "you were assigned a task" pings for one action is the failure
    # mode CLAUDE.md warns about ("one notification per workflow, never one per
    # item"). Email goes through the batch queue only - see the end of this function.
    actor = (user["email"] or "").lower()
    newly_assigned: dict[str, list] = {}
    ext_asks: dict[str, list] = {}
    due_moved_for: dict[str, list] = {}   # requester -> tasks whose due date moved
    for t in rows:
        prev_status, prev_completed, prev_assignees = before[t.id]
        acts = list(t.activity_ids or [])
        # The status and assignee rows come from task_history.record_edit
        # below, as in update_task.
        now_assignees = set(task_assignees(t))
        if now_assignees != set(prev_assignees):
            # Only the people newly added, and still aggregated per person, so a
            # fifty-task reassignment is one ping each rather than fifty.
            for who in (now_assignees - set(prev_assignees)):
                if who != actor:
                    newly_assigned.setdefault(who, []).append(t)
            # Bulk-assigning is assigning: the person who did it follows each
            # task they put on someone else's plate, exactly as PATCH does.
            if (now_assignees - set(prev_assignees)) and "follower_emails" not in patch:
                _follow_as_actor(t, actor)
        if t.completed and not prev_completed:
            acts.append(_log_completed(db, t, user["email"]))
        acts += task_history.record_edit(db, t, hist_before[t.id], user["email"], auto_by_id.get(t.id))
        t.activity_ids = acts
        # After activity_ids is rebuilt - task_due appends its own entries.
        # Logged and counted like a single edit, but no per-row email (see above).
        # The approval was decided before the rules ran (held_due, above); a
        # rule's move is off the real date and lands as the automation's.
        auto_due = "due_on" in auto_changed.get(t.id, {})
        sent = {**patch, **row_dates.get(t.id, {})}
        wanted_due, ask, wanted_start = held_due.get(t.id, ("", [], ""))
        if ask:
            # Held for approval like a single edit (decided before the rules
            # ran, held_due above); the approvers get one bell for the whole
            # batch, below. A rule's own move off the real date is recorded
            # first. A start date moved with it waits too (put back with the
            # due date, above), and moves on approval (see update_task).
            if auto_due:
                task_due.record_due_change(db, t, before_due[t.id], t.due_on or "",
                                           actor=task_automation.AUTOMATION_ACTOR, source="automation")
            task_due.request_extension(db, t, actor, wanted_due, ask, notify=False, start_on=wanted_start)
            held_count += 1
            for who in ask:
                ext_asks.setdefault(who, []).append(t)
        elif auto_due:
            task_due.record_due_change(db, t, before_due[t.id], t.due_on or "",
                                       actor=task_automation.AUTOMATION_ACTOR, source="automation")
        elif "due_on" in sent:
            entry = task_due.record_due_change(db, t, before_due[t.id], t.due_on or "", actor=actor,
                                               source="bulk")
            req = task_due.requester_of(t)
            if entry is not None and req and req != actor:
                due_moved_for.setdefault(req, []).append((t, entry))
        elif now_assignees != set(prev_assignees) and t.due_on:
            task_due.settle_agreement(t, actor)
        # A checklist subtask's step follows its due date - after the approval
        # decision, so a held date moves nothing (Oct 22 2026).
        if (t.due_on or "")[:10] != (auto_before[t.id].get("due_on") or ""):
            import hr_checklists
            hr_checklists.task_due_changed(db, t, user["email"], exclude_ids=batch_ids_set)
        if t.hr_checklist and now_assignees != set(prev_assignees):
            import hr_checklists
            hr_checklists.task_reassigned(db, t, user["email"], exclude_ids=batch_ids_set)

    # Completing in bulk is completing (Oct 21 2026): each recurring task rolls
    # forward and each ticket's task tells its ticket, through the same
    # _after_completed a single completion runs - before, a periodic task
    # completed here simply ended its series. Every check above already
    # passed, so nothing here can refuse part of the batch. The rows were
    # locked above, before any write.
    #
    # Main tasks before their subtasks: a subtask's next copy belongs under
    # the main task's NEW occurrence, and one completed alongside it moves
    # there as an open subtask would - the same result as completing the main
    # task first and the subtask after (carry_open).
    #
    # Bells once for the batch: "Recurring Task Due" one per person, a
    # ticket's "All Tasks ... Done" one per ticket.
    completing = [t for t in rows if t.completed and not before[t.id][1]]
    batch_ids = {t.id for t in completing}
    # The steps between a main task and a subtask further down may not be in
    # the batch, so the tasks above are read too (only when something repeats).
    parent_of = {t.id: t.parent_task_id or "" for t in completing}
    for _ in range(MAX_SUBTASK_DEPTH if any(_will_roll(t, True) for t in completing) else 0):
        above = {p for p in parent_of.values() if p and p not in parent_of}
        if not above:
            break
        parent_of.update({i: "" for i in above})
        parent_of.update({r[0]: r[1] or "" for r in db.query(models.Task.id, models.Task.parent_task_id)
                          .filter(models.Task.id.in_(above)).all()})

    def _depth(t):
        d, seen, cur = 0, {t.id}, parent_of.get(t.id)
        while cur and cur not in seen:
            seen.add(cur)
            cur = parent_of.get(cur)
            d += 1
        return d
    completing.sort(key=lambda t: (_depth(t), t.id))
    next_due_for: dict[str, list] = {}
    made: dict = {}   # occurrences (and their subtasks) made in this call, for the subtasks after them (_task_by_id)
    for t in completing:
        nxt = _after_completed(db, t, user, before[t.id][1], notify=False, carry_open=frozenset(batch_ids),
                               pending=made)
        if nxt is not None:
            made[nxt.id] = nxt
            for who in task_assignees(nxt):
                if who != actor:
                    next_due_for.setdefault(who, []).append(nxt)
    for who, occurrences in next_due_for.items():
        _recurring_due_bell(db, who, occurrences)
    tickets = {t.source_ticket_id for t in completing if t.source_ticket_id}
    for tk in (db.query(models.TaskTicket).filter(models.TaskTicket.id.in_(tickets)).all() if tickets else []):
        if any(t.source_ticket_id == tk.id and tk.linked_task_id != t.id for t in completing):
            _tell_ticket_all_done(db, tk, actor, batch_ids)

    for email, assigned in newly_assigned.items():
        # One task through bulk is the same action as one through PATCH, so it
        # reads identically; more than one collapses into a single ping.
        if len(assigned) == 1:
            one = assigned[0]
            task_notify(db, kind="task_assigned", for_email=email,
                        title="You Were Assigned a Task",
                        body=f"{one.title}", task_id=one.id,
                        nexus_action={"view": "tasks", "sub": "mine", "label": "View task"})
        else:
            task_notify(db, kind="task_assigned", for_email=email,
                        title=f"You Were Assigned {len(assigned)} Tasks",
                        body=", ".join(t.title or "Untitled task" for t in assigned[:5])
                             + (f" and {len(assigned) - 5} more" if len(assigned) > 5 else ""),
                        nexus_action={"view": "tasks", "sub": "mine", "label": "View tasks"})
    for email, asked in ext_asks.items():
        if email == actor:
            continue
        one = asked[0] if len(asked) == 1 else None
        seen = all(task_due.may_open(db, t, email) for t in asked)
        task_notify(db, kind="task_due_extension_requested", for_email=email,
                    title="Extension Needs Your Approval" if one else f"{len(asked)} Extensions Need Your Approval",
                    body=(f"{one.title} - {task_due.us_date(one.due_on)} → "
                          f"{task_due.us_date((one.due_proposal or {}).get('dueOn') or '')}") if one
                         else ", ".join(t.title or "Untitled task" for t in asked[:5])
                              + (f" and {len(asked) - 5} more" if len(asked) > 5 else ""),
                    task_id=one.id if one else "", nexus_action=task_due.ask_action(seen))
    # The requester hears about a moved due date as on a single edit - once
    # per person for the whole batch (Oct 22 2026).
    for email, moved in due_moved_for.items():
        extended = all(e.get("extension") for _, e in moved)
        if len(moved) == 1:
            one, entry = moved[0]
            title = "Due Date Extended" if entry.get("extension") else "Due Date Changed"
            text = f"{one.title} - {_due_change_label(one, entry)}"
        else:
            one = None
            title = f"{len(moved)} Due Dates {'Extended' if extended else 'Changed'}"
            text = (", ".join(t.title or "Untitled task" for t, _ in moved[:5])
                    + (f" and {len(moved) - 5} more" if len(moved) > 5 else ""))
        task_notify(db, kind="task_due_changed", for_email=email, title=title, body=text,
                    task_id=one.id if one else "",
                    nexus_action={"view": "tasks", "sub": "mine", "label": "View task" if one else "View tasks"})

    # Bulk writes dates on its own rows, not through update_task, so it calls
    # the automatic scheduling engine itself for every row whose dates moved
    # (task_schedule, 11/08/2026) - still inside this one transaction.
    auto_moves = []
    auto_can_edit = _auto_gates(db, user)[0]
    for t in rows:
        if (t.due_on or "")[:10] != before_due[t.id] or (t.start_on or "") != before_start[t.id]:
            auto_moves += task_schedule.reschedule_successors(db, t, actor=actor, can_edit=auto_can_edit)

    order, finished = [t.id for t in rows], [t.id for t in completing]
    wf_write_buffered(db)
    db.commit()
    import task_notify as task_mail
    # A commit expires every row, and each one read after it is a statement of
    # its own: they are read again together.
    rows = _tasks_by_ids(db, order)
    _announce_auto_moves(auto_moves, actor, add_task)
    # With batching on (task_notify.flush_batches), each newly assigned person
    # now gets ONE email for the whole bulk assignment instead of none at all.
    if newly_assigned:
        task_mail.queue_bulk_assignments(db, actor, newly_assigned)
    # ...and each person who hears that a task is done, one for the lot (Neil,
    # 01/01/2027).
    if finished:
        (add_task or (lambda fn, *a: fn(*a)))(task_mail.notify_bulk_completed, finished, actor)
    # Comments and emails the rules asked for.
    for auto in auto_results:
        task_automation.run_after_commit(db, auto, add_task)
    fire_task_event("", "bulk")
    if newly_assigned or auto_results:
        rows = _tasks_by_ids(db, order)   # those committed too
    # With their card previews: the client swaps these copies in for its own.
    out = _with_previews(db, rows, user)
    if dates is None:
        return out
    changed = sum(1 for t in rows if (t.due_on or "")[:10] != before_due[t.id]
                  or (t.start_on or "") != before_start[t.id])
    return {"tasks": out, "changed": changed, "skipped": skipped, "sentForApproval": held_count,
            "blocked": len(blocked), "blockedTasks": blocked}


# ── Comments ─────────────────────────────────────────────────────────────────
class CommentCreate(BaseModel):
    body: str
    parent_id: Optional[str] = ""        # reply in this comment's thread (Oct 2026)
    assignee_email: Optional[str] = ""   # make the comment an action item for this person
    # No author_email. create_comment() accepts one so the Asana importer and the
    # inbound-email ingester can attribute a backfilled comment to whoever
    # actually wrote it - but both call that function in-process. Exposing it on
    # the HTTP body let any signed-in caller post a comment signed as a colleague,
    # in a thread that is used as a record of who said what. Nothing ever sent it.


class CommentUpdate(BaseModel):
    body: Optional[str] = None
    pinned: Optional[bool] = None
    resolved: Optional[bool] = None          # close / reopen an action item (Oct 2026)
    assignee_email: Optional[str] = None     # hand the comment to someone ("" = nobody)


class ReactionBody(BaseModel):
    emoji: str


@router.get("/{task_id}/comments")
def list_comments(task_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    # 404 rather than an empty list for a task that isn't there: "no comments"
    # and "no such task" are different answers, and returning the first for the
    # second made a drawer left open on a deleted task look merely empty. POST
    # and PATCH on the same id already 404.
    _wall_task(db, user, task_id)   # company wall
    # Oldest first, like a chat log - the drawer renders them in the order they
    # arrive here. Without an ORDER BY this was whatever the database handed
    # back: on Postgres that is heap order, so editing or pinning a comment
    # rewrote the row and moved it to the END of the thread, and an Asana-pulled
    # comment landed wherever its row happened to sit. created_at is an ISO-8601
    # UTC string, so it sorts chronologically as text; id breaks ties for two
    # comments written inside the same tick.
    rows = (db.query(models.TaskComment)
              .filter(models.TaskComment.task_id == task_id)
              .order_by(models.TaskComment.created_at.asc(), models.TaskComment.id.asc())
              .all())
    return [comment_to_dict(c) for c in rows]


@router.post("/{task_id}/comments", status_code=201)
def add_comment(task_id: str, body: CommentCreate, background_tasks: BackgroundTasks, notify: bool = True,
                user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    # `notify=false` (query param) posts silently - used by the Asana importer to
    # backfill historical comments without pinging assignees/followers. Defaults
    # to true, so normal in-app commenting is unchanged.
    t = _get_task(db, task_id)
    require_task_role(db, user, t, "commenter")
    # The comment itself and all six of its side effects live in create_comment
    # (routers/task_util.py) - see that docstring for why this endpoint is only
    # a wrapper. `defer` keeps the notification emails off the response path.
    # author_email is deliberately NOT passed through from the request - it
    # defaults to the actor. See CommentCreate.
    c = create_comment(db, t, actor_email=user["email"],
                       body=body.body or "", notify=notify, defer=background_tasks.add_task,
                       parent_id=body.parent_id or "",
                       assignee_email=assert_person_on_task(db, t, body.assignee_email or ""))
    # A comment on a candidate's screening task is a screening note (Oct 15);
    # on their "Decide on" task it is a vote and maybe the final call (Oct 19).
    import hiring_screening
    import hiring_decision
    if (hiring_screening.note_from_comment(db, t.id, user["email"], c.body or "")
            or hiring_decision.vote_from_comment(db, t.id, user["email"], c.body or "")):
        db.commit()
    out = comment_to_dict(c)
    if getattr(c, "not_reached", None):
        out["notReached"] = c.not_reached   # mentioned, but they cannot open the task: not told
    return out


@router.patch("/comments/{comment_id}")
def edit_comment(comment_id: str, upd: CommentUpdate, background_tasks: BackgroundTasks,
                 user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Editing the TEXT is author-only; pinning is a curation action any project
    editor may take. Before this, neither was checked at all (the handler took no
    `user`), so any signed-in person could rewrite anyone's comment on any task,
    including in a project they can't otherwise see. Every branch sits behind
    the company wall and the task's viewer role first."""
    c = db.query(models.TaskComment).filter(models.TaskComment.id == comment_id).first()
    if not c:
        raise HTTPException(404, "Comment not found")
    t = _wall_task(db, user, c.task_id)
    require_task_role(db, user, t, "viewer")
    project = project_for_task(db, t)
    if upd.body is not None:
        # Managers bypass every other project-role check in this module, but
        # rewriting someone else's words is different in kind from access - so
        # the author check is absolute.
        if (c.author_email or "").lower() != (user["email"] or "").lower():
            raise HTTPException(403, "Only the author can edit a comment.")
        c.body = upd.body
        c.edited_at = now_iso()
    if upd.pinned is not None:
        require_project_role(db, user, project, "editor")
        c.pinned = bool(upd.pinned)
    me = (user["email"] or "").lower()
    if upd.assignee_email is not None:
        # The author hands their own comment on; an editor can route anyone's.
        if (c.author_email or "").lower() != me:
            require_project_role(db, user, project, "editor")
        who = assert_person_on_task(db, t, upd.assignee_email or "")
        if who != (c.assignee_email or ""):
            # A hand-off reopens the item: the new person has not acted on it
            # yet, and a cleared one is no longer anybody's to resolve.
            c.resolved_at, c.resolved_by = "", ""
            if who and who != me:
                task_notify(db, kind="task_activity", for_email=who, main_bell=True,
                            title="A Comment Was Assigned to You", body=f"{t.title}", task_id=t.id,
                            nexus_action={"view": "tasks", "sub": "mine", "label": "View task"})
                # Same email the person gets when the comment is posted to them.
                background_tasks.add_task(notify_task_event, t.id, "comment_assigned", me,
                                          comment_body=c.body or "", comment_assignee=who)
            t.activity_ids = list(t.activity_ids or []) + [log_activity(
                db, type="comment_assigned", actor_email=me, entity_id=t.id, entity_code=t.code,
                entity_title=t.title, detail=f"assigned a comment to {who}" if who else "cleared a comment's assignee")]
        c.assignee_email = who
    if upd.resolved is not None:
        # The author, the person it was assigned to, or a project editor.
        if me not in ((c.author_email or "").lower(), (c.assignee_email or "").lower()):
            require_project_role(db, user, project, "editor")
        if bool(upd.resolved) != bool(c.resolved_at):
            c.resolved_at = now_iso() if upd.resolved else ""
            c.resolved_by = me if upd.resolved else ""
            if t is not None:
                t.activity_ids = list(t.activity_ids or []) + [log_activity(
                    db, type="comment_resolved" if upd.resolved else "comment_reopened", actor_email=me,
                    entity_id=t.id, entity_code=t.code, entity_title=t.title,
                    detail="resolved a comment" if upd.resolved else "reopened a comment")]
                author = (c.author_email or "").lower()
                if upd.resolved and author and author != me:
                    task_notify(db, kind="task_activity", for_email=author,
                                title="Your Comment Was Resolved", body=f"{t.title}", task_id=t.id,
                                nexus_action={"view": "tasks", "sub": "mine", "label": "View task"})
    if t:
        t.modified_at = now_iso()   # so a delta fetch (GET /tasks/delta) picks this task up
    db.commit()
    db.refresh(c)
    fire_task_event(c.task_id, "comment")
    return comment_to_dict(c)


@router.post("/comments/{comment_id}/reactions")
def react_to_comment(comment_id: str, body: ReactionBody, user: dict = Depends(get_current_user),
                     db: Session = Depends(get_db)):
    """Toggle one of COMMENT_REACTIONS for the caller. Anyone who can see the
    task may react - a reaction is the lightest possible acknowledgment, which
    is the point of it. The author gets a bell when a reaction goes on; a
    toggle off is silent. The row is locked for the toggle: two people
    reacting at the same moment must not read the same dict and have the
    later write drop the earlier reaction (no-op on SQLite)."""
    emoji = (body.emoji or "").strip()
    if emoji not in COMMENT_REACTIONS:
        raise HTTPException(422, "That reaction is not offered here")
    c = db.query(models.TaskComment).filter(models.TaskComment.id == comment_id).with_for_update().first()
    if not c:
        raise HTTPException(404, "Comment not found")
    t = _wall_task(db, user, c.task_id)
    require_task_role(db, user, t, "viewer")
    me = (user["email"] or "").lower()
    reactions = {k: list(v) for k, v in (c.reactions or {}).items() if isinstance(v, list)}
    people = reactions.get(emoji, [])
    if me in people:
        people = [p for p in people if p != me]
    else:
        people = people + [me]
        author = (c.author_email or "").lower()
        if author and author != me:
            task_notify(db, kind="task_activity", for_email=author,
                        title=f"{emoji} on Your Comment", body=f"{t.title}", task_id=t.id,
                        nexus_action={"view": "tasks", "sub": "mine", "label": "View task"})
    if people:
        reactions[emoji] = people
    else:
        reactions.pop(emoji, None)
    c.reactions = reactions   # reassigned, not mutated, so SQLAlchemy sees the JSON change
    t.modified_at = now_iso()
    db.commit()
    db.refresh(c)
    fire_task_event(c.task_id, "comment")
    return comment_to_dict(c)


@router.delete("/comments/{comment_id}", status_code=204)
def delete_comment(comment_id: str, user: dict = Depends(get_current_user),
                   db: Session = Depends(get_db)):
    """The author, or a manager moderating the thread. Previously unguarded
    entirely - see edit_comment.

    "Project editor" was too weak a bar. On a task with no project, or one in an
    org-level project, every signed-in employee is an editor - so anyone could
    delete a colleague's comment out of a thread that is used as the record of
    who said what, leaving nothing behind to show it happened. edit_comment
    already treats rewriting someone's words as different in kind from access
    and makes the author check absolute; deleting them is not a smaller act.
    Moderation stays possible, but it takes manager+."""
    c = db.query(models.TaskComment).filter(models.TaskComment.id == comment_id).first()
    if not c:
        raise HTTPException(404, "Comment not found")
    # The task even when it is in the Trash, as delete_attachment reads it
    # (12/16/2026): the default query hides a trashed task, so the wall and
    # sight checks below were skipped for it and its comment list kept the id.
    t = (db.query(models.Task).execution_options(include_deleted=True)
         .filter(models.Task.id == c.task_id).first())
    # Tickets keep their replies in this table too: those answer to the
    # ticket's own route and rules, never this one.
    if t is None:
        raise HTTPException(404, "Comment not found")
    assert_task_wall(db, user, t)   # company wall first (Oct 21 2026)
    if (c.author_email or "").lower() != (user["email"] or "").lower():
        require_project_role(db, user, project_for_task(db, t), "editor")
        if user.get("level", 1) < 3:
            raise HTTPException(403, "Only the author or a manager can delete a comment.")
    if not task_visible_to(db, user, t):
        # ...and sight of the task, the author included (as edit_comment):
        # "no project" reads as editor for everybody, so on a restricted
        # standalone task the role check above admitted anyone. After the
        # role checks so their 403s stand.
        raise HTTPException(404, "Task not found")
    # Locked and read again before its list is rebuilt: a comment posted at the
    # same moment (create_comment takes the same lock) was dropped from it.
    try:
        db.refresh(t, with_for_update=True)
    except InvalidRequestError:        # purged while we waited
        raise HTTPException(404, "Task not found")
    # A thread's root holds other people's replies. Its author cannot take
    # those down with it; a manager moderating the thread removes the lot.
    replies = db.query(models.TaskComment).filter(models.TaskComment.parent_id == comment_id).all()
    if replies and user.get("level", 1) < 3:
        raise HTTPException(409, "This comment has replies. Delete the replies first, or ask a manager.")
    gone = [comment_id] + [r.id for r in replies]
    t.comment_ids = [x for x in (t.comment_ids or []) if x not in gone]
    t.modified_at = now_iso()   # so a delta fetch (GET /tasks/delta) picks this task up
    for r in replies:
        db.delete(r)
    # Files attached while composing these comments stay on the task as plain
    # attachments instead of pointing at a comment that is gone.
    (db.query(models.TaskAttachment).filter(models.TaskAttachment.comment_id.in_(gone))
       .update({"comment_id": ""}, synchronize_session=False))
    db.delete(c)
    db.commit()
    fire_task_event(c.task_id, "comment")


# ── Attachments (bytes live in Supabase storage; `url` points there) ─────────
class AttachmentCreate(BaseModel):
    name: str
    size: Optional[str] = ""
    kind: Optional[str] = "other"
    url: Optional[str] = ""
    comment_id: Optional[str] = ""   # set only when attached while composing a comment


# ── Time entries (Oct 2026) ───────────────────────────────────────────────────
# A timer per person (one running at a time, on any task) and typed-in
# minutes. Entries roll up into the task's actual_hours. Not Time Clock:
# punches are attendance and payroll; this is effort against a task.
class TimeEntryCreate(BaseModel):
    minutes: int
    note: Optional[str] = ""
    billable: Optional[bool] = False
    on: Optional[str] = ""        # YYYY-MM-DD the time was for; default today


class TimeEntryUpdate(BaseModel):
    minutes: Optional[int] = None
    note: Optional[str] = None
    billable: Optional[bool] = None


class TimerStop(BaseModel):
    note: Optional[str] = ""
    billable: Optional[bool] = None


MAX_ENTRY_MINUTES = 24 * 60


def _recount_time(db: Session, t: models.Task) -> None:
    """actual_hours and time_entry_count from the CLOSED entries. autoflush is
    off, so pending rows are flushed first - then the task is locked and read
    again, so two people logging time at once wait for each other and the
    second counts the first (each used to miss the other's, and the last save
    won). The lock holds for a task in the Trash too."""
    db.flush()
    try:
        db.refresh(t, with_for_update=True)
    except InvalidRequestError:        # purged while we waited
        raise HTTPException(404, "Task not found")
    rows = (db.query(models.TaskTimeEntry.minutes)
            .filter(models.TaskTimeEntry.task_id == t.id, models.TaskTimeEntry.ended_at != "").all())
    had_entries = (t.time_entry_count or 0) > 0
    t.time_entry_count = len(rows)
    if rows:
        t.actual_hours = round(sum(int(m or 0) for (m,) in rows) / 60.0, 2)
    elif had_entries:
        # The last entry went: the rollup goes with it rather than surviving
        # as a typed-in number nobody typed.
        t.actual_hours = None
    t.modified_at = now_iso()


def _running_for(db: Session, email: str) -> Optional[models.TaskTimeEntry]:
    return (db.query(models.TaskTimeEntry)
            .filter(models.TaskTimeEntry.person_email == email, models.TaskTimeEntry.ended_at == "")
            .order_by(models.TaskTimeEntry.started_at.desc()).first())


def _utc(stamp: str) -> datetime:
    at = datetime.fromisoformat((stamp or "").replace("Z", "+00:00"))
    return at if at.tzinfo else at.replace(tzinfo=timezone.utc)


def _stop_entry(db: Session, e: models.TaskTimeEntry, *, note: str = "", billable: Optional[bool] = None,
                at: Optional[datetime] = None) -> models.Task:
    """Close a running entry at now (or at `at`, never before it started),
    rounding UP to the minute (a 20-second timer is a minute, not nothing).
    A timer somebody forgot logs no more than a typed entry may hold
    (MAX_ENTRY_MINUTES), and its note says so. One stopped at a clock-out
    (`at`) keeps the shift's own time."""
    start = _utc(e.started_at)
    end = max(start, at or datetime.now(timezone.utc))
    e.minutes = max(1, int(-(-(end - start).total_seconds() // 60)))
    e.ended_at = end.isoformat()
    if note:
        e.note = (note or "")[:1000]
    if at is None and e.minutes > MAX_ENTRY_MINUTES:
        said = (f"The timer was left running for {_fmt_minutes(e.minutes).strip()}. "
                f"{_fmt_minutes(MAX_ENTRY_MINUTES).strip()} was logged - change it to the time you worked.")
        e.minutes = MAX_ENTRY_MINUTES
        e.note = f"{(e.note or '')[:1000 - len(said) - 1]} {said}".strip()
    if billable is not None:
        e.billable = bool(billable)
    # Through the soft-delete filter: a timer left running on a task that was
    # then trashed must still stop (and must not block the person's next
    # Start). A task purged underneath it leaves nothing to roll into.
    t = (db.query(models.Task).execution_options(include_deleted=True)
           .filter(models.Task.id == e.task_id).first())
    if t is None:
        return None
    _recount_time(db, t)
    t.activity_ids = list(t.activity_ids or []) + [log_activity(
        db, type="time_logged", actor_email=e.person_email, entity_id=t.id, entity_code=t.code,
        entity_title=t.title, detail=f"tracked {_fmt_minutes(e.minutes)}")]
    return t


def stop_timer_at_clock_out(db: Session, email: str, at: str) -> None:
    """A task timer never outlives the shift (Neil, 12/07/2026): stop the
    person's running timer at the clock-out's own time (`at`, a punch's UTC
    stamp). The one helper for every clock-out. Called AFTER the punch is
    committed and in a transaction of its own, so a timer problem - or a task
    row somebody else holds - can never fail or hold up a punch."""
    try:
        me = (email or "").strip().lower()
        e = _running_for(db, me)
        if e is None:
            return
        out = _utc(at)
        # A clock-out that arrives late (the phone's offline queue) says
        # nothing about a timer started on the next shift.
        if _utc(e.started_at) > out and _clocked_in(db, me):
            return
        t = _stop_entry(db, e, note="Stopped at clock-out", at=out)
        db.commit()
        if t is not None:
            fire_task_event(t.id, "updated")
    except Exception as err:   # noqa: BLE001 - the punch already landed
        db.rollback()
        logging.getLogger(__name__).warning("timer stop at clock-out skipped: %s", err)


def _fmt_minutes(m: int) -> str:
    h, mm = divmod(int(m or 0), 60)
    return (f"{h}h " if h else "") + (f"{mm}m" if mm or not h else "").strip() or "0m"


@router.get("/time/running")
def my_running_timer(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The caller's running timer, with the task it is on, or null."""
    e = _running_for(db, user["email"].lower())
    if not e:
        return None
    t = db.query(models.Task).filter(models.Task.id == e.task_id).first()
    return {"entry": time_entry_to_dict(e), "task": task_to_dict(t) if t else None}


@router.get("/time/report")
def time_on_tasks(start: str = "", end: str = "", user: dict = Depends(get_current_user),
                  db: Session = Depends(get_db)):
    """Time on Tasks (Neil, 12/07/2026): the timers and typed-in minutes over
    [start, end] by project, by who the project is billed to, and by person
    - with each person's clocked minutes and the part of them on no task.
    You see yourself; a Manager and above sees the people their team scope
    already shows them on the Time Sheets (timeclock._visible_emails). A
    project the caller could not open is named "A private project"."""
    from routers.timeclock import _day_summaries, _visible_emails
    from datetime import date as _date
    today = task_automation.business_today()
    try:
        d1 = _date.fromisoformat(end[:10]) if end else today
        d0 = _date.fromisoformat(start[:10]) if start else d1 - timedelta(days=6)
    except ValueError:
        raise HTTPException(422, "Dates are YYYY-MM-DD")
    if d0 > d1 or (d1 - d0).days > 92:
        raise HTTPException(422, "Pick a range of 93 days or less")
    me = (user["email"] or "").lower()
    scope = _visible_emails(db, user) if int(user.get("level") or 0) >= 3 else {me}
    q = db.query(models.TaskTimeEntry).filter(
        models.TaskTimeEntry.ended_at != "",
        # A day wider on each side: the stamp is UTC, the days are the person's.
        models.TaskTimeEntry.started_at >= (d0 - timedelta(days=1)).isoformat(),
        models.TaskTimeEntry.started_at < (d1 + timedelta(days=2)).isoformat())
    if scope is not None:
        q = q.filter(models.TaskTimeEntry.person_email.in_(list(scope)))
    entries = q.all()
    zones = item_due.Zones(db).expect({e.person_email for e in entries})

    def _day_of(e) -> str:
        """The day on the person's own clock, as the punches beside it are
        dated. A typed entry already names its day."""
        if (e.source or "") == "manual":
            return e.started_at[:10]
        try:
            return item_due.local_today(zones.get(e.person_email), datetime.fromisoformat(e.started_at)).isoformat()
        except ValueError:
            return e.started_at[:10]
    entries = [e for e in entries if d0.isoformat() <= _day_of(e) <= d1.isoformat()]
    tasks = {t.id: t for t in (db.query(models.Task).execution_options(include_deleted=True)
             .filter(models.Task.id.in_({e.task_id for e in entries})).all() if entries else [])}
    pids = {(t.project_id or "") for t in tasks.values()}
    projects = {p.id: p for p in db.query(models.TaskProject).filter(models.TaskProject.id.in_(pids)).all()} if pids else {}
    names = {(e.work_email or "").lower(): f"{e.first_name or ''} {e.last_name or ''}".strip()
             for e in db.query(models.NexusEmployee).all() if e.work_email}

    def _may_name(p) -> bool:
        return (int(user.get("level") or 0) >= 4 or (p.access_level or "org") == "org"
                or me == (p.owner_email or "").lower() or me in [x.lower() for x in (p.member_emails or [])])

    by_project, by_billed, by_person = {}, {}, {}
    for e in entries:
        t = tasks.get(e.task_id)
        p = projects.get((t.project_id or "") if t else "")
        pid = p.id if p else ""
        label = (p.name if _may_name(p) else "A private project") if p else "No project"
        billed = ((p.billed_to or "") if p and _may_name(p) else "") or "Not billed"
        mins = int(e.minutes or 0)
        row = by_project.setdefault(pid, {"projectId": pid, "name": label, "billedTo": billed, "minutes": 0, "billableMinutes": 0})
        row["minutes"] += mins
        if e.billable:
            row["billableMinutes"] += mins
        by_billed[billed] = by_billed.get(billed, 0) + mins
        pr = by_person.setdefault(e.person_email, {"email": e.person_email, "name": names.get(e.person_email, e.person_email),
                                                   "taskMinutes": 0, "clockMinutes": 0})
        pr["taskMinutes"] += mins
    # What the clock says for the same people and days, so "on the clock but
    # on no task" is a figure, not a guess.
    people = set(by_person) | ({me} if scope is None or me in scope else set())
    if scope is not None:
        people |= set(scope)
    if people:
        punches = (db.query(models.TimePunch)
                   .filter(models.TimePunch.employee_email.in_(list(people)), models.TimePunch.voided == 0,
                           models.TimePunch.local_date >= d0.isoformat(), models.TimePunch.local_date <= d1.isoformat())
                   .order_by(models.TimePunch.at).all())
        per = {}
        for pu in punches:
            per.setdefault(pu.employee_email, []).append(pu)
        for em, rows in per.items():
            worked = sum(int(v.get("workedMin") or 0) for v in _day_summaries(rows).values())
            if worked <= 0:
                continue
            pr = by_person.setdefault(em, {"email": em, "name": names.get(em, em), "taskMinutes": 0, "clockMinutes": 0})
            pr["clockMinutes"] = worked
    for pr in by_person.values():
        pr["noTaskMinutes"] = max(0, pr["clockMinutes"] - pr["taskMinutes"]) if pr["clockMinutes"] else 0
    return {
        "start": d0.isoformat(), "end": d1.isoformat(),
        "totalMinutes": sum(r["minutes"] for r in by_project.values()),
        "byProject": sorted(by_project.values(), key=lambda r: -r["minutes"]),
        "byBilledTo": [{"billedTo": k, "minutes": v} for k, v in sorted(by_billed.items(), key=lambda x: -x[1])],
        "byPerson": sorted(by_person.values(), key=lambda r: (-(r["taskMinutes"] + r["clockMinutes"]), r["name"])),
    }


@router.get("/time/mine")
def my_time_entries(from_: str = Query("", alias="from"), to: str = "",
                    user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The caller's closed entries between two days (inclusive) - the weekly
    sheet. Defaults to the last 7 days."""
    from datetime import date, timedelta
    try:
        end = date.fromisoformat(to) if to else date.today()
        start = date.fromisoformat(from_) if from_ else end - timedelta(days=6)
    except ValueError:
        raise HTTPException(422, "from/to must be YYYY-MM-DD")
    rows = (db.query(models.TaskTimeEntry)
            .filter(models.TaskTimeEntry.person_email == user["email"].lower(),
                    models.TaskTimeEntry.ended_at != "",
                    models.TaskTimeEntry.started_at >= start.isoformat(),
                    models.TaskTimeEntry.started_at < (end + timedelta(days=1)).isoformat())
            .order_by(models.TaskTimeEntry.started_at.desc()).all())
    ids = {r.task_id for r in rows}
    titles = {t.id: t.title for t in db.query(models.Task).filter(models.Task.id.in_(list(ids))).all()} if ids else {}
    return [{**time_entry_to_dict(r), "taskTitle": titles.get(r.task_id, "")} for r in rows]


@router.post("/time/stop")
def stop_my_timer(body: TimerStop, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Stop whatever the caller has running. Answers {entry, task} or null."""
    e = _running_for(db, user["email"].lower())
    if not e:
        return None
    t = _stop_entry(db, e, note=body.note or "", billable=body.billable)
    db.commit()
    db.refresh(e)
    if t is not None:
        db.refresh(t)
        fire_task_event(t.id, "updated")
    return {"entry": time_entry_to_dict(e), "task": task_to_dict(t) if t is not None else None}


@router.get("/{task_id}/time")
def list_time_entries(task_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    t = _wall_task(db, user, task_id)
    require_task_role(db, user, t, "viewer")
    rows = (db.query(models.TaskTimeEntry).filter(models.TaskTimeEntry.task_id == task_id)
            .order_by(models.TaskTimeEntry.started_at.desc()).all())
    return [time_entry_to_dict(e) for e in rows]


@router.post("/{task_id}/time", status_code=201)
def add_time_entry(task_id: str, body: TimeEntryCreate, user: dict = Depends(get_current_user),
                   db: Session = Depends(get_db)):
    """Typed-in time. Anyone who can comment on the task may log time on it -
    logging effort is not editing the task."""
    t = _wall_task(db, user, task_id)
    require_task_role(db, user, t, "commenter")
    if not (1 <= int(body.minutes) <= MAX_ENTRY_MINUTES):
        raise HTTPException(422, "Minutes must be between 1 and 1440")
    on = (body.on or "")[:10] or now_iso()[:10]
    _check_iso_date(on, "on")
    if on > (task_automation.business_today() + timedelta(days=1)).isoformat():
        raise HTTPException(422, "That day has not happened yet")
    me = user["email"].lower()
    e = models.TaskTimeEntry(id=gen_id(), task_id=task_id, person_email=me, started_at=f"{on}T12:00:00+00:00",
                             ended_at=now_iso(), minutes=int(body.minutes), note=(body.note or "")[:1000],
                             billable=bool(body.billable), source="manual", created_at=now_iso())
    db.add(e)
    _recount_time(db, t)
    t.activity_ids = list(t.activity_ids or []) + [log_activity(
        db, type="time_logged", actor_email=me, entity_id=t.id, entity_code=t.code,
        entity_title=t.title, detail=f"logged {_fmt_minutes(e.minutes)}")]
    db.commit()
    db.refresh(e)
    db.refresh(t)
    fire_task_event(t.id, "updated")
    return {"entry": time_entry_to_dict(e), "task": task_to_dict(t)}


@router.post("/{task_id}/time/start")
def start_timer(task_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Start the caller's timer on this task. A timer already running on
    another task is stopped first and comes back as `stopped`."""
    t = _wall_task(db, user, task_id)
    require_task_role(db, user, t, "commenter")
    me = user["email"].lower()
    stopped = None
    prev = _running_for(db, me)
    if prev is not None:
        if prev.task_id == task_id:
            return {"entry": time_entry_to_dict(prev), "task": task_to_dict(t), "stopped": None}
        pt = _stop_entry(db, prev)
        stopped = {"entry": time_entry_to_dict(prev), "task": task_to_dict(pt) if pt is not None else None}
    e = models.TaskTimeEntry(id=gen_id(), task_id=task_id, person_email=me, started_at=now_iso(), ended_at="",
                             minutes=0, note="", billable=False, source="timer", created_at=now_iso())
    db.add(e)
    try:
        db.commit()
    except IntegrityError:
        # ux_task_time_running: a double-click or a second tab started one at
        # the same moment. One running entry per person is the rule.
        db.rollback()
        raise HTTPException(409, "Your timer is already running. Stop it first.")
    db.refresh(e)
    if stopped and stopped["task"]:
        fire_task_event(stopped["task"]["id"], "updated")
    return {"entry": time_entry_to_dict(e), "task": task_to_dict(t), "stopped": stopped,
            "clockedIn": _clocked_in(db, me)}


def _clocked_in(db: Session, email: str) -> Optional[bool]:
    """Is the person clocked in? A timer runs on the shift (Neil, 12/07/2026):
    the screen asks them to clock in when this is False; None = they keep no
    time clock (time-tracking exempt), so nothing is asked."""
    try:
        from routers.timeclock import _punch_state, is_time_tracking_exempt
        if is_time_tracking_exempt(db, email):
            return None
        return bool(_punch_state(db, email)[0])
    except Exception:   # noqa: BLE001 - a hint, never a reason to fail the start
        return None


@router.patch("/time/{entry_id}")
def update_time_entry(entry_id: str, upd: TimeEntryUpdate, user: dict = Depends(get_current_user),
                      db: Session = Depends(get_db)):
    """Your own entry, or any entry as a manager."""
    e = db.query(models.TaskTimeEntry).filter(models.TaskTimeEntry.id == entry_id).first()
    if not e:
        raise HTTPException(404, "Time entry not found")
    # The wall before the owner check (Oct 12 review): another company's entry
    # is 404, never a 403 that confirms it exists.
    t = _wall_task(db, user, e.task_id)
    me = user["email"].lower()
    if e.person_email != me and not _is_manager_user(user):
        raise HTTPException(403, "Only the person who logged this time, or a manager, can change it.")
    if not e.ended_at:
        raise HTTPException(409, "Stop the timer before editing this entry.")
    data = upd.model_dump(exclude_unset=True)
    if "minutes" in data:
        if not (1 <= int(data["minutes"]) <= MAX_ENTRY_MINUTES):
            raise HTTPException(422, "Minutes must be between 1 and 1440")
        e.minutes = int(data["minutes"])
    if "note" in data:
        e.note = (data["note"] or "")[:1000]
    if "billable" in data:
        e.billable = bool(data["billable"])
    _recount_time(db, t)
    db.commit()
    db.refresh(e)
    db.refresh(t)
    fire_task_event(t.id, "updated")
    return {"entry": time_entry_to_dict(e), "task": task_to_dict(t)}


@router.delete("/time/{entry_id}")
def delete_time_entry(entry_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    e = db.query(models.TaskTimeEntry).filter(models.TaskTimeEntry.id == entry_id).first()
    if not e:
        raise HTTPException(404, "Time entry not found")
    # The wall before the owner check (Oct 12 review): another company's entry
    # is 404, never a 403 that confirms it exists.
    t = _wall_task(db, user, e.task_id)
    me = user["email"].lower()
    if e.person_email != me and not _is_manager_user(user):
        raise HTTPException(403, "Only the person who logged this time, or a manager, can remove it.")
    db.delete(e)
    _recount_time(db, t)
    db.commit()
    db.refresh(t)
    fire_task_event(t.id, "updated")
    return {"task": task_to_dict(t)}


# ── Checklist (Oct 2026) ──────────────────────────────────────────────────────
# The small steps inside a task. Editors add, rename, reorder and remove
# lines; ticking a line is open to any editor AND to the person the line
# names, so someone handed one step of a task they can otherwise only read
# can still say it is done. Counters on the task row keep lists and boards
# free of a query per task.
class ChecklistItemCreate(BaseModel):
    title: str
    assignee_email: Optional[str] = ""
    # Several lines at once (pasting a list into the add box) - ONE request,
    # one recount, one realtime ping.
    titles: Optional[list] = None


class ChecklistItemUpdate(BaseModel):
    title: Optional[str] = None
    done: Optional[bool] = None
    assignee_email: Optional[str] = None
    position: Optional[float] = None


class ChecklistOrder(BaseModel):
    ids: list[str]


def _recount_checklist(db: Session, t: models.Task) -> None:
    """Task.checklist_total / checklist_done from the rows. autoflush is off,
    so the caller's pending adds/deletes are flushed first or the count would
    be one step behind the change that caused it."""
    db.flush()
    rows = db.query(models.TaskChecklistItem.done).filter(models.TaskChecklistItem.task_id == t.id).all()
    t.checklist_total = len(rows)
    t.checklist_done = sum(1 for (d,) in rows if d)
    t.modified_at = now_iso()   # so a delta fetch picks the counters up


def _checklist_item(db: Session, item_id: str) -> tuple:
    i = db.query(models.TaskChecklistItem).filter(models.TaskChecklistItem.id == item_id).first()
    if not i:
        raise HTTPException(404, "Checklist item not found")
    t = _get_task(db, i.task_id)
    return i, t


def _lock_checklist(db: Session, t: models.Task) -> None:
    """Every checklist write takes the TASK row first (Oct 22 2026), after
    its access checks and before it touches a line: then the task's
    counters, and only then any line (_relock_line). One order for every
    writer - add, tick / rename, remove, reorder, Convert to Subtask - so
    two of them on one task wait for each other instead of deadlocking (a
    tick used to take the line first and the task second, a convert the
    reverse). The task is re-read after the wait, so counters and activity
    lists are rebuilt from what the other request committed. A no-op lock
    on SQLite (its database-wide write lock serializes writers)."""
    _lock_task_rows(db, [t.id])
    try:
        db.refresh(t)
    except InvalidRequestError:        # purged while we waited
        raise HTTPException(404, "Task not found")
    if t.deleted_at:
        raise HTTPException(409, "This task is in the Trash. Restore it to change its checklist.")


def _relock_line(db: Session, t: models.Task, item_id: str):
    """The line as it is now, locked (FOR UPDATE) - after _lock_checklist.
    None when it went while we waited (removed, or converted)."""
    return (db.query(models.TaskChecklistItem)
            .filter(models.TaskChecklistItem.id == item_id, models.TaskChecklistItem.task_id == t.id)
            .populate_existing().with_for_update().first())


@router.get("/{task_id}/checklist")
def list_checklist(task_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    t = _wall_task(db, user, task_id)
    require_task_role(db, user, t, "viewer")
    rows = (db.query(models.TaskChecklistItem).filter(models.TaskChecklistItem.task_id == task_id)
            .order_by(models.TaskChecklistItem.position, models.TaskChecklistItem.created_at).all())
    return [checklist_item_to_dict(i) for i in rows]


@router.post("/{task_id}/checklist", status_code=201)
def add_checklist_items(task_id: str, body: ChecklistItemCreate, user: dict = Depends(get_current_user),
                        db: Session = Depends(get_db)):
    """Returns {items: [the new lines], task: the task with fresh counters}."""
    t = _wall_task(db, user, task_id)
    require_task_role(db, user, t, "editor")
    titles = [str(x).strip() for x in (body.titles if body.titles is not None else [body.title]) if str(x or "").strip()]
    if not titles:
        raise HTTPException(422, "A checklist item needs a title")
    if len(titles) > 100:
        raise HTTPException(422, "At most 100 items at a time")
    _lock_checklist(db, t)
    last = (db.query(func.max(models.TaskChecklistItem.position))
            .filter(models.TaskChecklistItem.task_id == task_id).scalar()) or 0.0
    who = assert_person_on_task(db, t, body.assignee_email or "")
    now = now_iso()
    made = []
    for n, title in enumerate(titles, start=1):
        i = models.TaskChecklistItem(id=gen_id(), task_id=task_id, title=title[:500], done=False,
                                     assignee_email=who, position=float(last) + n,
                                     created_at=now, created_by=user["email"])
        db.add(i)
        made.append(i)
    _recount_checklist(db, t)
    if who and who != user["email"].lower():
        task_notify(db, kind="task_activity", for_email=who, main_bell=True,
                    title="You Were Given a Checklist Item",
                    body=f"{titles[0]} - {t.title}" if len(titles) == 1 else f"{len(titles)} items - {t.title}",
                    task_id=t.id, nexus_action={"view": "tasks", "sub": "mine", "label": "View task"})
    db.commit()
    for i in made:
        db.refresh(i)
    db.refresh(t)
    fire_task_event(t.id, "updated")
    return {"items": [checklist_item_to_dict(i) for i in made], "task": task_to_dict(t)}


@router.patch("/checklist/{item_id}")
def update_checklist_item(item_id: str, upd: ChecklistItemUpdate, user: dict = Depends(get_current_user),
                          db: Session = Depends(get_db)):
    i, t = _checklist_item(db, item_id)
    assert_task_wall(db, user, t)
    data = upd.model_dump(exclude_unset=True)
    me = (user["email"] or "").lower()
    only_ticking = set(data) <= {"done"}

    def check(line):
        if only_ticking and (line.assignee_email or "").lower() == me:
            require_task_role(db, user, t, "viewer")   # the line names them: ticking it is theirs to do
        else:
            require_task_role(db, user, t, "editor")
    check(i)
    # The task first, then the line (_lock_checklist); the line as it is now,
    # checked again - it may have been handed to someone else meanwhile.
    _lock_checklist(db, t)
    i = _relock_line(db, t, item_id)
    if i is None:
        raise HTTPException(404, "Checklist item not found")
    check(i)
    if "title" in data:
        title = (data["title"] or "").strip()
        if not title:
            raise HTTPException(422, "A checklist item needs a title")
        i.title = title[:500]
    if "assignee_email" in data:
        who = assert_person_on_task(db, t, data["assignee_email"] or "")
        if who and who != (i.assignee_email or "") and who != me:
            task_notify(db, kind="task_activity", for_email=who, main_bell=True,
                        title="You Were Given a Checklist Item", body=f"{i.title} - {t.title}",
                        task_id=t.id, nexus_action={"view": "tasks", "sub": "mine", "label": "View task"})
        i.assignee_email = who
    if "position" in data and data["position"] is not None:
        i.position = float(data["position"])
    if "done" in data and bool(data["done"]) != bool(i.done):
        i.done = bool(data["done"])
        i.done_at = now_iso() if i.done else ""
        i.done_by = me if i.done else ""
        if i.done:
            t.activity_ids = list(t.activity_ids or []) + [log_activity(
                db, type="checklist_done", actor_email=me, entity_id=t.id, entity_code=t.code,
                entity_title=t.title, detail=f"checked off \"{i.title}\"")]
    _recount_checklist(db, t)
    db.commit()
    db.refresh(i)
    db.refresh(t)
    fire_task_event(t.id, "updated")
    return {"item": checklist_item_to_dict(i), "task": task_to_dict(t)}


@router.delete("/checklist/{item_id}")
def delete_checklist_item(item_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    i, t = _checklist_item(db, item_id)
    assert_task_wall(db, user, t)
    require_task_role(db, user, t, "editor")
    _lock_checklist(db, t)             # the task first, then the line
    i = _relock_line(db, t, item_id)
    if i is None:
        raise HTTPException(404, "Checklist item not found")
    db.delete(i)
    _recount_checklist(db, t)
    db.commit()
    db.refresh(t)
    fire_task_event(t.id, "updated")
    return {"task": task_to_dict(t)}


@router.put("/{task_id}/checklist/order")
def reorder_checklist(task_id: str, body: ChecklistOrder, user: dict = Depends(get_current_user),
                      db: Session = Depends(get_db)):
    """The whole order at once, as dragged. Ids not in the list keep their
    place after the listed ones; ids of other tasks are ignored."""
    t = _wall_task(db, user, task_id)
    require_task_role(db, user, t, "editor")
    _lock_checklist(db, t)             # the task first, then the lines
    rows = {i.id: i for i in db.query(models.TaskChecklistItem).filter(models.TaskChecklistItem.task_id == task_id)
            .order_by(models.TaskChecklistItem.id).populate_existing().with_for_update().all()}
    n = 0
    for n, iid in enumerate([x for x in body.ids if x in rows], start=1):
        rows[iid].position = float(n)
    rest = sorted((i for i in rows.values() if i.id not in set(body.ids)), key=lambda i: (i.position or 0, i.created_at or ""))
    for k, i in enumerate(rest, start=n + 1):
        i.position = float(k)
    t.modified_at = now_iso()
    db.commit()
    fire_task_event(t.id, "updated")
    return [checklist_item_to_dict(i) for i in sorted(rows.values(), key=lambda i: i.position or 0)]


# Convert to Subtask (Neil, Oct 22 2026): a checklist line that turned out
# to need its own date, owner or discussion becomes a subtask of the task,
# in one commit. The subtask is made by _create_task - the path Add Subtask
# takes - so the project's rules, people checks, automation, history and
# the batched "created" email (notify_task_event) are exactly a new
# subtask's. It starts the way the drawer's Add Subtask starts one (the
# parent's project, team, collaborators, priority and field values), with
# the line's text as its title and the line's person as its assignee - the
# parent's assignees when the line names nobody, as Add Subtask defaults.
# A person who may no longer hold work is left off and said so
# (droppedPeople), never refused. A line already ticked becomes a completed
# subtask, quietly (no bell, no email). It is never more visible than the
# parent: under a private task the subtask is private too. HR checklist tasks are refused: their
# subtasks ARE the HR checklist's steps (hr_checklists.sync_tasks), which
# nothing else goes under (_plan_move's rule).
_ITEM_GONE = "That checklist item is no longer there - someone removed it or already made it a subtask."


@router.post("/checklist/{item_id}/convert", status_code=201)
def convert_checklist_item(item_id: str, background_tasks: BackgroundTasks,
                           user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Returns {subtask: the new subtask, task: the parent with fresh
    counters}. 409 when the line has gone (removed, or converted already)."""
    i = db.query(models.TaskChecklistItem).filter(models.TaskChecklistItem.id == item_id).first()
    if i is None:
        raise HTTPException(409, _ITEM_GONE)
    t = _get_task(db, i.task_id)
    assert_task_wall(db, user, t)
    # Changing the checklist takes editor (delete_checklist_item); making the
    # subtask takes the project's editor too, which _create_task checks.
    require_task_role(db, user, t, "editor")
    if _is_hr_checklist_task(db, t):
        raise HTTPException(422, "This is an HR checklist task. Its subtasks come from the HR checklist, "
                                 "so this item stays on the checklist.")
    # The task, then the line - the order every checklist write takes them
    # in (_lock_checklist), so a tick or a removal landing at the same moment
    # waits rather than deadlocks. The line is re-read under its lock: one
    # removed or converted while we waited is gone here (409). _create_task
    # locks the task again below (already held) and then the code counter.
    _lock_checklist(db, t)
    i = _relock_line(db, t, item_id)
    if i is None:
        raise HTTPException(409, _ITEM_GONE)
    who = (i.assignee_email or "").strip().lower()
    title = (i.title or "").strip()[:500] or "Subtask"
    body = TaskCreate(
        title=title, parent_task_id=t.id, type="task",
        status="completed" if i.done else "not_started", priority=t.priority or "medium",
        project_id=t.project_id or "", team_id=t.team_id or "",
        follower_emails=list(t.follower_emails or []),
        custom_field_values=dict(t.custom_field_values or {}),
        assignee_emails=[who] if who else task_assignees(t),
        # No level of its own: the project's, as for any subtask - and under a
        # private task a private one (_create_task, _narrow_to_parent).
    )
    line_id, line_title = i.id, i.title or title

    def finish(sub: models.Task) -> None:
        # The line goes in the same commit as the subtask arrives, and the
        # parent's History says where it went.
        gone = db.query(models.TaskChecklistItem).filter(models.TaskChecklistItem.id == line_id).first()
        if gone is not None:
            db.delete(gone)
        _recount_checklist(db, t)
        t.activity_ids = list(t.activity_ids or []) + [log_activity(
            db, type="checklist_converted", actor_email=user["email"], entity_id=t.id,
            entity_code=t.code, entity_title=t.title,
            detail=f'made checklist item "{line_title}" a subtask')]

    # A line already ticked is born completed: nothing to do, so nobody is
    # told (no assignment bell, no "created" email) - `quiet`.
    out = _create_task(body, background_tasks, user, db, before_commit=finish, check_people=True,
                       quiet=bool(i.done))
    db.refresh(t)
    fire_task_event(t.id, "updated")
    # With its card preview, as a PATCH answers (_with_previews): the line
    # just converted leaves a Checklist / Automatic board card at once.
    return {"subtask": out, "task": _with_previews(db, [t], user)[0]}


def _version_key(a: models.TaskAttachment) -> tuple:
    return (a.version or 1, a.added_at or "", a.id)


def current_versions(rows) -> list[tuple]:
    """[(current row, version count, first row)] - one per version group, the highest
    version standing for the file (Oct 22 2026). Groups keep the place their
    FIRST version had (oldest first), so a file does not jump around the list
    when someone uploads a new version of it. Rows older than versions are
    each their own group of one, exactly as before."""
    groups: dict[str, list] = {}
    for r in rows:
        groups.setdefault(r.version_group or r.id, []).append(r)
    out = []
    for rs in groups.values():
        rs.sort(key=_version_key)
        out.append((rs[0].added_at or "", rs[0].id, rs[-1], len(rs), rs[0]))
    out.sort(key=lambda x: (x[0], x[1]))
    return [(cur, n, first) for _, _, cur, n, first in out]


@router.get("/{task_id}/attachments")
def list_attachments(task_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The task's files - the CURRENT version of each (Oct 22 2026). Older
    versions are GET /tasks/attachments/{id}/versions; `versionCount` says
    whether there are any."""
    _wall_task(db, user, task_id)   # company wall
    return _files_out(db.query(models.TaskAttachment).filter(models.TaskAttachment.task_id == task_id).all())


def _files_out(rows) -> list:
    # groupAddedBy: who uploaded the file's FIRST version - with an editor,
    # the only one who may upload a new version (add_attachment_version).
    return [{**attachment_to_dict(a), "versionCount": n, "groupAddedBy": _nz(first.added_by)}
            for a, n, first in current_versions(rows)]


MAX_FILE_LISTS = 500   # tasks one POST /tasks/attachments/list answers for


class AttachmentListBody(BaseModel):
    taskIds: list[str] = []


@router.post("/attachments/list")
def list_attachments_of(body: AttachmentListBody, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The files of many tasks in one read, for the Files view (it used to ask
    task by task, on every refresh). A POST only because the ids do not fit an
    address; it writes nothing. The same tasks list_attachments answers for: one
    the caller cannot see, or that is gone, is left out."""
    ids = list(dict.fromkeys(i for i in body.taskIds if i))
    if len(ids) > MAX_FILE_LISTS:
        raise HTTPException(422, f"At most {MAX_FILE_LISTS} tasks at a time.")
    tasks = wall_tasks(db, user, _tasks_by_ids(db, ids))
    if tasks and not is_manager(user):
        visible, parents = visible_project_ids(db, user), ParentSight(db, tasks, user=user)
        # The lists' rule first (no read per task), then the rest of _wall_task's.
        tasks = [t for t in tasks if task_is_visible(t, user, visible, parents)
                 or task_visible_to(db, user, t, visible, parents)]
    if not tasks:
        return []
    return _files_out(db.query(models.TaskAttachment)
                      .filter(models.TaskAttachment.task_id.in_([t.id for t in tasks])).all())


_URL_SCHEME_RE = re.compile(r"^https?://", re.I)


def _check_attachment_url(url) -> None:
    """What an UPLOADED attachment may point at (Oct 21 2026; links Oct 22).
    This route and Upload New Version take files only: the canonical
    Supabase storage URL of a file the screen just stored, or, with no
    storage configured, the file inline as a data: URL (stored below, or
    kept inline). Anything else is refused here: a javascript: / vbscript: /
    file: URL would run or open from the Attachments list, and an outside
    https URL is not our evidence. Outside web pages and Egnyte items ARE
    attachable, but only as LINKS, through their own routes and rules -
    POST /{task_id}/links (kind "link", _check_web_link) and
    POST /{task_id}/egnyte-links (kind "egnyte", _check_egnyte_url) - and
    neither is ever fetched or stored by the server.
    Non-data URLs go through the app's own _validate_photo_url (Supabase
    storage only, 400) after an http(s) scheme check that holds even where
    storage is not configured (local dev, where that check is a no-op).
    Blank stays allowed (a failed upload still records the file's name)."""
    u = (url or "").strip()
    if not u or u.lower().startswith("data:"):
        return
    if not _URL_SCHEME_RE.match(u):
        raise HTTPException(400, "Attachment must be a file uploaded to Nexus.")
    from routers.items import _validate_photo_url
    _validate_photo_url(u, "Attachment")


def _check_attachment_kind(kind) -> None:
    """An uploaded file never claims to be a link (Oct 22 2026): kind
    "egnyte" rows render as "Open In Egnyte" links and are made ONLY by
    POST /{task_id}/egnyte-links, which checks the link is on the company's
    Egnyte domain; kind "link" rows open an outside web page and are made
    ONLY by POST /{task_id}/links (_check_web_link)."""
    k = (kind or "").strip().lower()
    if k == "egnyte":
        raise HTTPException(422, "Add an Egnyte link with Add From Egnyte, not as a file.")
    if k == "link":
        raise HTTPException(422, "Add a web link with Add Link, not as a file.")


@router.post("/{task_id}/attachments", status_code=201)
def add_attachment(task_id: str, body: AttachmentCreate, user: dict = Depends(get_current_user),
                   db: Session = Depends(get_db)):
    t = _get_task(db, task_id)
    # "commenter", not "editor", and deliberately: a commenter may attach a file
    # while composing a comment (see AttachmentCreate.comment_id), so requiring
    # editor here would 403 exactly the people that flow exists for. Matches
    # add_comment's own threshold.
    require_task_role(db, user, t, "commenter")
    _check_attachment_kind(body.kind)
    _check_attachment_url(body.url)
    # An attachment tagged with a comment from a DIFFERENT task is incoherent:
    # the comment view groups by comment id within one task, so the file would
    # simply never render, while the row claims an association that isn't real.
    if body.comment_id:
        parent = db.query(models.TaskComment).filter(
            models.TaskComment.id == body.comment_id).first()
        if not parent or parent.task_id != task_id:
            raise HTTPException(422, "comment_id must be a comment on this task.")
    aid = gen_id()
    # Small files arrive from the composer as base64 data: URLs. Store the bytes
    # in Supabase Storage and keep only the link - inline bytes in this column
    # once grew the prod DB to 5.9 GB (see task_files.py). Falls back to the
    # inline URL if storage is unreachable, which is never worse than before.
    url = body.url or ""
    if url.startswith("data:"):
        url = data_url_to_storage(body.name, url) or url
    # After the upload, so the row is never held while the bytes travel: two
    # files dropped at once each appended to the lists it had read and the
    # last commit won (12/16/2026).
    _lock_task_files(db, t)
    a = models.TaskAttachment(id=aid, task_id=task_id, name=body.name, size=body.size or "",
                              kind=body.kind or "other", url=url,
                              added_at=now_iso(), added_by=user["email"],
                              comment_id=body.comment_id or "")
    db.add(a)
    t.attachment_ids = list(t.attachment_ids or []) + [aid]
    act = log_activity(db, type="attached", actor_email=user["email"], entity_id=task_id,
                       entity_code=t.code, entity_title=t.title,
                       detail=f'attached "{a.name}"')
    t.activity_ids = list(t.activity_ids or []) + [act]
    t.modified_at = now_iso()   # so a delta fetch (GET /tasks/delta) picks this task up
    db.commit()
    db.refresh(a)
    fire_task_event(task_id, "attachment")
    return attachment_to_dict(a)


@router.delete("/attachments/{attachment_id}", status_code=204)
def delete_attachment(attachment_id: str, user: dict = Depends(get_current_user),
                      db: Session = Depends(get_db)):
    a = db.query(models.TaskAttachment).filter(models.TaskAttachment.id == attachment_id).first()
    if not a:
        raise HTTPException(404, "Attachment not found")
    # The task even when it is in the Trash (Oct 22 2026): the default query
    # hides a trashed task, and the checks below were skipped for it. No task
    # at all means the file is not a task's - a ticket's goes through the
    # ticket routes and their rules (delete_ticket_attachment), never here.
    t = (db.query(models.Task).execution_options(include_deleted=True)
         .filter(models.Task.id == a.task_id).first())
    if t is None:
        raise HTTPException(404, "Attachment not found")
    assert_task_wall(db, user, t)   # company wall first (Oct 21 2026)
    # Whoever uploaded it can remove it; otherwise it takes an editor. Removing
    # someone else's evidence from a task shouldn't be open to every viewer.
    if (a.added_by or "").lower() != (user["email"] or "").lower():
        require_project_role(db, user, project_for_task(db, t), "editor")
    if not task_visible_to(db, user, t):
        # Sight of the task too, the uploader included (Oct 21 2026): a file
        # on a task you can no longer open is not yours to reach by id, and
        # the editor check above reads "no project" as editor for everybody.
        # After the role check so its 403 stands.
        raise HTTPException(404, "Task not found")
    if t.deleted_at:
        raise HTTPException(409, "This task is in the Trash. Restore it to change its files.")
    # A file with versions (Oct 22 2026): removing the CURRENT one hands the
    # file back to the version before it, which takes its place in the task's
    # list; removing an older one changes nothing on show.
    _lock_task_files(db, t)
    rows = _version_rows(db, a, lock=True)
    if a.id not in {r.id for r in rows}:
        raise HTTPException(404, "Attachment not found")   # removed while we waited
    siblings = [r for r in rows if r.id != a.id]
    old_ids = list(t.attachment_ids or [])
    ids = [x for x in old_ids if x != attachment_id]
    if siblings and _version_key(a) > _version_key(siblings[-1]):
        prev = siblings[-1]
        at = old_ids.index(attachment_id) if attachment_id in old_ids else len(ids)
        ids = [x for x in ids if x != prev.id]
        ids.insert(min(at, len(ids)), prev.id)
    t.attachment_ids = ids
    detail = (f'removed version {a.version or 1} of "{a.name}"' if siblings
              else f'removed link "{_link_label(a)}"' if (a.kind or "") == "link"
              else f'removed attachment "{a.name}"')
    act = log_activity(db, type="attachment_removed", actor_email=user["email"], entity_id=t.id,
                       entity_code=t.code, entity_title=t.title, detail=detail)
    t.activity_ids = list(t.activity_ids or []) + [act]
    t.modified_at = now_iso()   # so a delta fetch (GET /tasks/delta) picks this task up
    db.delete(a)
    db.commit()
    fire_task_event(a.task_id, "attachment")


# ── File versions (Neil, Oct 22 2026) ────────────────────────────────────────
# "Upload New Version" on a task file: the new file becomes the current one
# and every earlier version is kept (see models.TaskAttachment.version_group).
# Adding a version takes the attachment right (commenter, add_attachment)
# AND, because it replaces the file everyone sees, the right to remove that
# file: the uploader of its first version, else an editor (delete_attachment's
# rule). Removing a version is removing a file. Comment files, Egnyte links
# and web links are not versioned. Nothing here notifies: a new file does not today.

def _version_rows(db: Session, a: models.TaskAttachment, lock: bool = False) -> list:
    """Every version of `a`'s file on its task, oldest first. With `lock` the
    rows are locked (FOR UPDATE, id order) on Postgres."""
    g = a.version_group or a.id
    q = db.query(models.TaskAttachment).filter(
        models.TaskAttachment.task_id == a.task_id,
        or_(models.TaskAttachment.id == g, models.TaskAttachment.version_group == g))
    if lock:
        q = q.order_by(models.TaskAttachment.id).with_for_update()
    return sorted(q.all(), key=_version_key)


def _lock_task_files(db: Session, t: models.Task) -> None:
    """Before a write that rebuilds the task's attachment_ids / activity_ids.

    On Postgres this waits on the task row (FOR UPDATE, _lock_task_rows), so
    two such writes to one task go one at a time; SQLite has no row locks
    and relies on its database-wide write lock instead. The lock alone does
    NOT make the waiting request's copy of the task current - _lock_task_rows
    reads two columns only - so the row is re-read here, after the lock, and
    the lists are rebuilt from what the other request committed rather than
    from the copy read before waiting. Called after the access checks; the
    file's version rows are locked after this (task first, then versions),
    the same order everywhere, so these writes cannot deadlock each other.
    Used by add_attachment, delete_attachment, the version routes and
    add_egnyte_link."""
    _lock_task_rows(db, [t.id])
    try:
        db.refresh(t)
    except InvalidRequestError:        # purged while we waited
        raise HTTPException(404, "Task not found")
    # Trashed while we waited: refresh reads the row whatever its deleted_at
    # (the soft-delete filter is not applied to it), so check it here.
    if t.deleted_at:
        raise HTTPException(409, "This task is in the Trash. Restore it to change its files.")


def _attachment_and_task(db: Session, attachment_id: str):
    """The attachment and the TASK it is on - 404 when either is missing (a
    ticket's or another module's file is not a task file, and a task in the
    Trash takes no file changes)."""
    a = db.query(models.TaskAttachment).filter(models.TaskAttachment.id == attachment_id).first()
    if not a:
        raise HTTPException(404, "Attachment not found")
    t = db.query(models.Task).filter(models.Task.id == a.task_id).first()
    if t is None:
        raise HTTPException(404, "Attachment not found")
    return a, t


def _may_replace(db: Session, user: dict, t: models.Task, rows: list) -> None:
    """A new version replaces the file everyone sees, so it takes the right
    to remove that file: the uploader of its FIRST version, else an editor
    (the same check delete_attachment makes). 403 otherwise."""
    me = (user.get("email") or "").lower()
    if not rows or not me or (rows[0].added_by or "").lower() != me:
        require_project_role(db, user, project_for_task(db, t), "editor")


class AttachmentVersionCreate(BaseModel):
    name: str
    size: Optional[str] = ""
    kind: Optional[str] = "other"
    url: Optional[str] = ""


@router.get("/attachments/{attachment_id}/versions")
def list_attachment_versions(attachment_id: str, user: dict = Depends(get_current_user),
                             db: Session = Depends(get_db)):
    """Every version of a file, newest first. Reading them is reading the
    task's files (list_attachments): the wall and sight of the task."""
    a, t = _attachment_and_task(db, attachment_id)
    _wall_task(db, user, t.id)
    rows = _version_rows(db, a)
    first = rows[0].added_by if rows else ""
    return [{**attachment_to_dict(r), "versionCount": len(rows), "groupAddedBy": _nz(first)}
            for r in reversed(rows)]


@router.post("/attachments/{attachment_id}/versions", status_code=201)
def add_attachment_version(attachment_id: str, body: AttachmentVersionCreate,
                           user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    a, t = _attachment_and_task(db, attachment_id)
    require_task_role(db, user, t, "commenter")    # = add_attachment
    if (a.kind or "") == "egnyte":
        raise HTTPException(422, "An Egnyte link has no versions here - Egnyte keeps its own.")
    if (a.kind or "") == "link":
        raise HTTPException(422, "A web link has no versions. Edit the link to point it somewhere else.")
    if a.comment_id:
        raise HTTPException(422, "A file attached to a comment cannot take new versions. Attach the new file to the task instead.")
    _may_replace(db, user, t, _version_rows(db, a))
    if not (body.name or "").strip():
        raise HTTPException(422, "The new version needs a file name.")
    _check_attachment_kind(body.kind)
    # The same check as a new attachment, and never blank: a new version
    # with no file behind it would hide the good one before it.
    if not (body.url or "").strip():
        raise HTTPException(400, "The new version must be a file uploaded to Nexus.")
    _check_attachment_url(body.url)
    _lock_task_files(db, t)
    rows = _version_rows(db, a, lock=True)     # as they are now, after the wait
    if not rows:
        raise HTTPException(404, "Attachment not found")
    _may_replace(db, user, t, rows)            # the first version may have changed
    cur = rows[-1]
    n = max((r.version or 1) for r in rows) + 1
    url = body.url or ""
    if url.startswith("data:"):
        url = data_url_to_storage(body.name, url) or url
    new = models.TaskAttachment(id=gen_id(), task_id=t.id, name=body.name, size=body.size or "",
                                kind=body.kind or "other", url=url, added_at=now_iso(),
                                added_by=user["email"], comment_id="",
                                version_group=a.version_group or a.id, version=n)
    db.add(new)
    # The task lists its CURRENT files: the new version takes the place of
    # the one it replaces (the badge counts files, not uploads).
    ids = list(t.attachment_ids or [])
    t.attachment_ids = [new.id if x == cur.id else x for x in ids] if cur.id in ids else ids + [new.id]
    act = log_activity(db, type="attached", actor_email=user["email"], entity_id=t.id,
                       entity_code=t.code, entity_title=t.title,
                       detail=f'uploaded version {n} of "{cur.name}"')
    t.activity_ids = list(t.activity_ids or []) + [act]
    t.modified_at = now_iso()
    first = rows[0].added_by
    db.commit()
    db.refresh(new)
    fire_task_event(t.id, "attachment")
    return {**attachment_to_dict(new), "versionCount": len(rows) + 1, "groupAddedBy": _nz(first)}


@router.delete("/attachments/{attachment_id}/versions", status_code=204)
def delete_attachment_versions(attachment_id: str, user: dict = Depends(get_current_user),
                               db: Session = Depends(get_db)):
    """Delete All Versions: the whole file. The rule for removing one file,
    applied to every version: all of them yours, or an editor."""
    a, t = _attachment_and_task(db, attachment_id)
    assert_task_wall(db, user, t)
    me = (user["email"] or "").lower()

    def check(rows):
        if any((r.added_by or "").lower() != me for r in rows):
            require_project_role(db, user, project_for_task(db, t), "editor")

    check(_version_rows(db, a))
    if not task_visible_to(db, user, t):
        raise HTTPException(404, "Task not found")
    _lock_task_files(db, t)
    rows = _version_rows(db, a, lock=True)     # as they are now, after the wait
    if not rows:
        raise HTTPException(404, "Attachment not found")
    check(rows)
    gone = {r.id for r in rows}
    t.attachment_ids = [x for x in (t.attachment_ids or []) if x not in gone]
    name = rows[-1].name
    detail = (f'removed "{name}" and all {len(rows)} versions' if len(rows) > 1
              else f'removed attachment "{name}"')
    act = log_activity(db, type="attachment_removed", actor_email=user["email"], entity_id=t.id,
                       entity_code=t.code, entity_title=t.title, detail=detail)
    t.activity_ids = list(t.activity_ids or []) + [act]
    t.modified_at = now_iso()
    for r in rows:
        db.delete(r)
    db.commit()
    fire_task_event(t.id, "attachment")


# ── Egnyte links (Neil, Oct 22 2026) ─────────────────────────────────────────
# A file or folder in the company Egnyte, attached as a LINK: no bytes come
# to Nexus or Supabase, and opening it goes to Egnyte, which applies each
# viewer's own permissions - Nexus never fetches the file for anyone. The
# picker browses with the existing /egnyte routes (the caller's own Egnyte
# connection); this route only records what was picked, so it makes no
# Egnyte call at all. Adding one is adding a file (commenter); removing one
# is DELETE /attachments/{id} like any file. Not versioned. One item is
# linked once per task (409 on a repeat).

_EGNYTE_ROOTS = {"shared": "Shared", "private": "Private"}


def egnyte_link_host() -> str:
    """The company Egnyte's host (EGNYTE_DOMAIN, derived exactly as
    egnyte_oauth._domain_base does), or "" when Egnyte is not set up."""
    import egnyte_oauth
    return (urlparse(egnyte_oauth._domain_base()).hostname or "").lower()


def _check_egnyte_url(url) -> str:
    """The link must be https on the company's own Egnyte host - exactly that
    host as typed, ASCII only (so egnyte.com.evil.com, greens.egnyte.com.evil.com,
    a trailing dot, full-width dots, IDN look-alikes and user@host tricks
    are refused), on the
    default port. javascript:, data: and every other scheme fail the https
    check. Returns the link, trimmed. frontend/src/tasks/egnyteLinks.js
    (egnyteLinkProblem) applies the same rule before sending."""
    u = (url or "").strip()
    host = egnyte_link_host()
    if not host:
        raise HTTPException(400, "Egnyte is not connected to Nexus, so Egnyte links cannot be added yet.")
    if not u or len(u) > 2000 or any(c.isspace() or ord(c) < 32 or ord(c) == 127 for c in u):
        raise HTTPException(400, "Paste the Egnyte link exactly as Egnyte shows it.")
    try:
        p = urlparse(u)
        port = p.port
    except ValueError:
        raise HTTPException(400, "That is not a valid link.")
    if (p.scheme.lower() != "https" or (p.hostname or "").lower() != host
            or p.username is not None or p.password is not None or port not in (None, 443)
            or "\\" in p.netloc or not p.netloc.isascii()):
        raise HTTPException(400, f"Only links to the company Egnyte ({host}) can be added.")
    return u


def _egnyte_path_from(url: str, path: str) -> str:
    """The /Shared/... path shown as a breadcrumb: the picker's, else the one
    in an Egnyte address-bar link (...#storage/files/1/Shared/...). A plain
    display string: duplicate slashes and "." collapse, control characters
    go, and a path with ".." in it is refused (400) - an Egnyte path never
    has one. "" when nothing says (a share link) or it is not an Egnyte
    path - it is only a label."""
    p = (path or "").strip()
    if not p:
        m = re.search(r"#storage/files/1(/[^?]*)", url or "")
        p = unquote(m.group(1)) if m else ""
    p = "".join(c for c in p.replace("\\", "/") if ord(c) >= 32 and ord(c) != 127)
    parts = [s.strip() for s in p.split("/")]
    parts = [s for s in parts if s and s != "."]
    if any(s == ".." for s in parts):
        raise HTTPException(400, "That Egnyte path is not valid.")
    if not parts or parts[0].lower() not in _EGNYTE_ROOTS:
        return ""
    parts[0] = _EGNYTE_ROOTS[parts[0].lower()]
    return ("/" + "/".join(parts))[:1000]


class EgnyteLinkCreate(BaseModel):
    url: str
    path: Optional[str] = ""
    name: Optional[str] = ""
    is_folder: Optional[bool] = None


@router.post("/{task_id}/egnyte-links", status_code=201)
def add_egnyte_link(task_id: str, body: EgnyteLinkCreate, user: dict = Depends(get_current_user),
                    db: Session = Depends(get_db)):
    t = _get_task(db, task_id)
    require_task_role(db, user, t, "commenter")    # = add_attachment
    url = _check_egnyte_url(body.url)
    path = _egnyte_path_from(url, body.path or "")
    is_folder = body.is_folder
    if is_folder is None:
        is_folder = "/navigate/folder/" in url or "#storage/files/" in url
    # One Egnyte item is linked once per task: the same link, or the same
    # path picked again (a file's link and its path can differ in form).
    _lock_task_files(db, t)
    for r in (db.query(models.TaskAttachment)
              .filter(models.TaskAttachment.task_id == t.id, models.TaskAttachment.kind == "egnyte").all()):
        if r.url == url or (path and (r.egnyte_path or "").lower() == path.lower()):
            raise HTTPException(409, f'"{r.name}" is already linked to this task.')
    name = ((body.name or "").strip() or (path.rsplit("/", 1)[-1] if path else "")
            or ("Egnyte Folder" if is_folder else "Egnyte File"))[:250]
    a = models.TaskAttachment(id=gen_id(), task_id=t.id, name=name, size="", kind="egnyte", url=url,
                              added_at=now_iso(), added_by=user["email"], comment_id="",
                              egnyte_path=path, egnyte_kind="folder" if is_folder else "file")
    db.add(a)
    t.attachment_ids = list(t.attachment_ids or []) + [a.id]
    act = log_activity(db, type="attached", actor_email=user["email"], entity_id=t.id,
                       entity_code=t.code, entity_title=t.title,
                       detail=f'linked Egnyte {"folder" if is_folder else "file"} "{name}"')
    t.activity_ids = list(t.activity_ids or []) + [act]
    t.modified_at = now_iso()
    db.commit()
    db.refresh(a)
    fire_task_event(t.id, "attachment")
    return {**attachment_to_dict(a), "versionCount": 1}


# ── Web links (Neil, Oct 22 2026 - Microsoft Planner parity) ─────────────────
# Any web page attached to a task as a LINK: a kind "link" row whose `url`
# is the page's address, normalized (_check_web_link) - nothing is uploaded,
# and the server NEVER fetches, previews or unfurls the address (no request
# to an outside or internal host can be made through this). The screens open
# it in a new tab with rel="noopener noreferrer"; api.js's storage-URL
# rewriting and the /files viewer never touch it, because a link to our own
# storage is refused here (attach the file instead) and so no stored link
# ever carries a storage or viewer URL. Rights are the attachment rights:
# adding one is adding a file (commenter); changing or removing one takes
# the person who added it, or an editor (delete_attachment's rule) - and
# changing one also takes commenter, so a viewer never edits. Not
# versioned. One address is linked once per task (409 on a repeat). Like a
# new file, a link notifies nobody; adding it logs "attached".

_LINK_MAX = 2000
# How an added link's "attached" activity row starts - the Updates card reads
# it to say "added a link" rather than "attached a file".
_LINK_ADDED = "added link "
# What stays as typed in the path / query / fragment: the reserved and
# unreserved characters and "%" (an escape already in the link). Spaces and
# anything outside ASCII are percent-encoded, the way a browser sends them.
_LINK_SAFE = "!#$&'()*+,/:;=?@[]~-._%"
_LINK_SCHEME_RE = re.compile(r"^([A-Za-z][A-Za-z0-9+.-]*):")
# One DNS label: 1-63 letters, digits and hyphens, no hyphen at either end.
_LINK_LABEL_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")
# The authenticated file viewer, wherever it sits in a link (path, a query
# value, a fragment): ".../files/view?u=..." - lib/storageView.js VIEW_PREFIX.
_VIEWER_RE = re.compile(r"/files/view/?\?(?:[^#]*&)?u=", re.I)


def _hidden_char(c: str) -> bool:
    """Control, format (zero-width, right-to-left overrides...), surrogate,
    private-use, unassigned and line/paragraph separator characters - none
    belongs in a link or a label, and several make one read as another."""
    import unicodedata
    cat = unicodedata.category(c)
    return cat[0] == "C" or cat in ("Zl", "Zp")


def _unquoted(text: str) -> str:
    """`text` with percent-escapes undone, lower-cased - repeatedly (at most
    three rounds), so %2F and a double-encoded %252F read as "/" too."""
    out = text or ""
    for _ in range(3):
        nxt = unquote(out)
        if nxt == out:
            break
        out = nxt
    return out.lower()


def _own_file_url(u: str) -> bool:
    """A link into Nexus's own file storage or its /files/view viewer: a file
    stored in Nexus is attached as a file (its access rules apply), never
    linked - and a stored link must never look like a storage URL, which
    api.js would rewrite and the viewer would serve. Read from the parsed
    link, not the raw text: the host compared as a host (http or https, a
    trailing dot, any port) with the storage path read unquoted, and the
    query and the fragment searched for a storage or viewer address carried
    inside them (?next=..., #...). frontend/src/tasks/webLinks.js says the
    same before sending."""
    import os
    p = urlsplit(u)
    base = (urlsplit(os.getenv("SUPABASE_URL", "").strip()).hostname or "").rstrip(".").lower()
    if base:
        host = (p.hostname or "").rstrip(".").lower()
        if host == base and "/storage/v1/" in _unquoted(p.path):
            return True
        carried = re.compile(re.escape(base) + r"\.?(?::\d+)?/storage/v1/")
        if any(carried.search(_unquoted(part)) for part in (p.query, p.fragment)):
            return True
    if p.path.rstrip("/").lower().endswith("/files/view") and any(
            k.lower() == "u" for k, _ in parse_qsl(p.query or "", keep_blank_values=True)):
        return True
    return any(_VIEWER_RE.search(_unquoted(part)) for part in (p.query, p.fragment))


def _check_host(host: str) -> str:
    """The link's host as stored, or 400. A name: labels of 1-63 letters,
    digits and hyphens, no hyphen at either end, no empty label (so no
    leading, trailing or doubled dot), 253 characters at most. A name whose
    last label is all digits is read as an IPv4 address, as a browser reads
    it, and must then be a plain dotted quad (no 0x7f.1, no 2130706433). An
    IPv6 address must parse (no zone id) and is stored compressed."""
    import ipaddress
    bad = HTTPException(400, "That link's website name is not valid.")
    if ":" in host:
        if "%" in host:
            raise bad
        try:
            return f"[{ipaddress.IPv6Address(host).compressed}]"
        except ValueError:
            raise bad
    labels = host.split(".")
    if len(host) > 253 or not all(_LINK_LABEL_RE.match(x) for x in labels):
        raise bad
    if labels[-1].isdigit():
        try:
            return str(ipaddress.IPv4Address(host))
        except ValueError:
            raise bad
    return host


def _check_web_link(url) -> str:
    """The web address a link may hold, normalized - or 400 with what is
    wrong. http(s) only (a bare "example.com/page" is taken as https); a
    host is required; no user name or password in it; no control or
    invisible characters, no backslash; at most 2,000 characters. The
    scheme and host are lower-cased, an international host is stored in its
    ASCII (punycode) form so a look-alike shows as what it is, the default
    port is dropped, and spaces and non-ASCII characters in the rest are
    percent-encoded. A link into Nexus's own storage is refused (attach the
    file). Nothing is fetched. frontend/src/tasks/webLinks.js (webLinkProblem)
    says the same things before sending."""
    u = (url or "").strip()
    if not u:
        raise HTTPException(400, "Paste the web address to link.")
    if len(u) > _LINK_MAX:
        raise HTTPException(400, "That link is too long - 2,000 characters at most.")
    if any(_hidden_char(c) for c in u):
        raise HTTPException(400, "That link has hidden characters in it. Copy it again and paste it here.")
    if "\\" in u:
        raise HTTPException(400, "That link has a backslash in it. Copy it again and paste it here.")
    m = _LINK_SCHEME_RE.match(u)
    if m and not u[m.end():].startswith("//") and "." in m.group(1) and m.group(1).lower() not in ("http", "https"):
        m = None        # "example.com:8080/x" - a host and port, not a scheme
    if not m:
        if u.startswith("/"):
            raise HTTPException(400, "Paste the full link, starting with https://")
        u = f"https://{u}"
    elif m.group(1).lower() not in ("http", "https"):
        raise HTTPException(400, "Only web links (http or https) can be added.")
    try:
        p = urlsplit(u)
        port = p.port
    except ValueError:
        raise HTTPException(400, "That is not a valid link.")
    scheme = p.scheme.lower()
    if not u[len(p.scheme) + 1:].startswith("//"):
        raise HTTPException(400, "That is not a valid link.")
    if p.username is not None or p.password is not None or "@" in p.netloc:
        raise HTTPException(400, "Links with a user name or password in them cannot be added.")
    host = (p.hostname or "").strip()
    if not host:
        raise HTTPException(400, "That link has no website in it.")
    if not host.isascii():
        try:
            host = host.encode("idna").decode("ascii").lower()
        except UnicodeError:
            raise HTTPException(400, "That link's website name is not valid.")
    netloc = _check_host(host.lower())
    if port is not None and port != (443 if scheme == "https" else 80):
        netloc += f":{port}"
    out = urlunsplit((scheme, netloc, quote(p.path, safe=_LINK_SAFE), quote(p.query, safe=_LINK_SAFE),
                      quote(p.fragment, safe=_LINK_SAFE)))
    if len(out) > _LINK_MAX:
        raise HTTPException(400, "That link is too long - 2,000 characters at most.")
    if _own_file_url(out):
        raise HTTPException(400, "That is a file stored in Nexus. Attach the file instead of linking to it.")
    return out


def _link_name(name) -> str:
    """A link's display name: trimmed, hidden characters dropped, 250 at most."""
    return "".join(c for c in (name or "") if not _hidden_char(c)).strip()[:250]


def _link_label(a: models.TaskAttachment) -> str:
    """What the History calls a link: its display name, else its website."""
    if (a.name or "") and a.name != a.url:
        return a.name
    return (urlsplit(a.url or "").hostname or a.url or "link")[:250]


def _link_taken(db: Session, t: models.Task, url: str, except_id: str = "") -> None:
    """One address once per task: 409, naming the link it already is."""
    for r in (db.query(models.TaskAttachment)
              .filter(models.TaskAttachment.task_id == t.id, models.TaskAttachment.kind == "link").all()):
        if r.id != except_id and r.url == url:
            raise HTTPException(409, f'That link is already on this task as "{_link_label(r)}".')


class WebLinkCreate(BaseModel):
    url: str
    name: Optional[str] = ""


class WebLinkUpdate(BaseModel):
    url: Optional[str] = None
    name: Optional[str] = None


@router.post("/{task_id}/links", status_code=201)
def add_web_link(task_id: str, body: WebLinkCreate, user: dict = Depends(get_current_user),
                 db: Session = Depends(get_db)):
    t = _get_task(db, task_id)
    require_task_role(db, user, t, "commenter")    # = add_attachment
    url = _check_web_link(body.url)
    # The display name is optional; without one the row's name is the
    # address itself, so every list that shows `name` shows something real.
    name = _link_name(body.name) or url
    _lock_task_files(db, t)
    _link_taken(db, t, url)
    a = models.TaskAttachment(id=gen_id(), task_id=t.id, name=name, size="", kind="link", url=url,
                              added_at=now_iso(), added_by=user["email"], comment_id="")
    db.add(a)
    t.attachment_ids = list(t.attachment_ids or []) + [a.id]
    act = log_activity(db, type="attached", actor_email=user["email"], entity_id=t.id,
                       entity_code=t.code, entity_title=t.title, detail=f'{_LINK_ADDED}"{_link_label(a)}"')
    t.activity_ids = list(t.activity_ids or []) + [act]
    t.modified_at = now_iso()
    db.commit()
    db.refresh(a)
    fire_task_event(t.id, "attachment")
    return {**attachment_to_dict(a), "versionCount": 1, "groupAddedBy": _nz(a.added_by)}


@router.patch("/attachments/{attachment_id}/link")
def update_web_link(attachment_id: str, body: WebLinkUpdate, user: dict = Depends(get_current_user),
                    db: Session = Depends(get_db)):
    """Change a link's address or display name. The person who added it, or
    an editor (delete_attachment's rule), and never a viewer: it takes the
    attachment right (commenter) too. A name left out is kept; sent blank,
    the link shows its address again."""
    a, t = _attachment_and_task(db, attachment_id)
    # Sight of the task first: somebody who cannot see it learns nothing
    # about the row - not even whether it is a link (404 before 422).
    assert_task_wall(db, user, t)
    if not task_visible_to(db, user, t):
        raise HTTPException(404, "Task not found")
    if (a.kind or "") != "link":
        raise HTTPException(422, "Only a web link can be edited here.")
    require_task_role(db, user, t, "commenter")
    if (a.added_by or "").lower() != (user["email"] or "").lower():
        require_project_role(db, user, project_for_task(db, t), "editor")
    url = _check_web_link(body.url) if body.url is not None else None
    _lock_task_files(db, t)
    row = (db.query(models.TaskAttachment).filter(models.TaskAttachment.id == attachment_id)
           .populate_existing().first())
    if row is None or row.task_id != t.id:
        raise HTTPException(404, "Attachment not found")   # removed while we waited
    before = _link_label(row)
    custom = (row.name or "") != (row.url or "")
    new_url = url if url is not None else row.url
    if new_url != row.url:
        _link_taken(db, t, new_url, except_id=row.id)
    if body.name is not None:
        new_name = _link_name(body.name) or new_url
    else:
        new_name = row.name if custom else new_url
    if (new_url, new_name) == (row.url, row.name):
        return {**attachment_to_dict(row), "versionCount": 1, "groupAddedBy": _nz(row.added_by)}
    row.url, row.name = new_url, new_name
    after = _link_label(row)
    detail = f'changed link "{before}" to "{after}"' if after != before else f'changed the address of link "{after}"'
    act = log_activity(db, type="attachment_changed", actor_email=user["email"], entity_id=t.id,
                       entity_code=t.code, entity_title=t.title, detail=detail)
    t.activity_ids = list(t.activity_ids or []) + [act]
    t.modified_at = now_iso()
    db.commit()
    db.refresh(row)
    fire_task_event(t.id, "attachment")
    return {**attachment_to_dict(row), "versionCount": 1, "groupAddedBy": _nz(row.added_by)}


# ── Activity ─────────────────────────────────────────────────────────────────
def global_activity(limit: int = 500, db: Session = Depends(get_db)):
    # Tasks and projects only. Ticket rows are not this feed's business, and
    # carried every ticket's subject - and previews of internal desk notes -
    # to anyone holding a tasks grant; a ticket's own activity is
    # GET /task-tickets/{id}/activity, which applies the ticket's access rules.
    rows = (db.query(models.TaskActivity)
            .filter(or_(models.TaskActivity.entity_kind.is_(None),
                        models.TaskActivity.entity_kind != "ticket"))
            .order_by(models.TaskActivity.at.desc()).limit(max(1, min(limit, 2000))).all())
    return [activity_to_dict(a) for a in rows]


@router.get("/activity", dependencies=[Depends(require_module_grant("tasks")), Depends(require_manager)])
def global_activity_feed(limit: int = 500, user: dict = Depends(get_current_user),
                         db: Session = Depends(get_db)):
    """The workspace Activity Log (Manage > Activity Log, a manager-only tab).
    It is every task's titles, status changes and assignments, so it takes the
    Tasks grant and manager level (Sep 30 review: the route took no user at
    all), and a manager behind a company wall sees only the task rows on their
    side of it. global_activity above builds the rows."""
    import auth
    if auth.company_scope(user, db) is None:
        return global_activity(limit=limit, db=db)   # walls off, or a Global Admin
    # Behind a wall (Oct 21 2026): project rows are walled as well as task
    # rows (a project's name is as much a leak as a task's title), anything
    # whose task or project cannot be placed is left out, and the wall is
    # applied BEFORE the limit - filtering the newest `limit` rows afterwards
    # handed a walled manager a short, arbitrarily truncated page. Scans in
    # pages, newest first, up to a bounded depth.
    want = max(1, min(limit, 2000))
    page, scanned, out = 2000, 0, []
    while len(out) < want and scanned < 50_000:
        chunk = (db.query(models.TaskActivity)
                 .filter(or_(models.TaskActivity.entity_kind.is_(None),
                             models.TaskActivity.entity_kind != "ticket"))
                 .order_by(models.TaskActivity.at.desc(), models.TaskActivity.id)
                 .offset(scanned).limit(page).all())
        if not chunk:
            break
        scanned += len(chunk)
        task_ids = {a.entity_id for a in chunk if (a.entity_kind or "task") == "task" and a.entity_id}
        proj_ids = {a.entity_id for a in chunk if a.entity_kind == "project" and a.entity_id}
        tasks = (db.query(models.Task).execution_options(include_deleted=True)
                 .filter(models.Task.id.in_(task_ids)).all()) if task_ids else []
        projs = (db.query(models.TaskProject).execution_options(include_deleted=True)
                 .filter(models.TaskProject.id.in_(proj_ids)).all()) if proj_ids else []
        admitted = {("task", t.id) for t in wall_tasks(db, user, tasks)} \
            | {("project", p.id) for p in wall_rows(db, user, projs)}
        for a in chunk:
            if ((a.entity_kind or "task"), a.entity_id) in admitted:
                out.append(activity_to_dict(a))
                if len(out) >= want:
                    break
    return out


@router.get("/{task_id}/activity")
def task_activity(task_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    _wall_task(db, user, task_id)   # company wall
    # "Created from Asana" / "Updated from Asana" are the sync's own bookkeeping,
    # logged once per inbound apply. On a task's own timeline they say nothing a
    # reader wants: the very next row is the real story ("changed the due date to
    # Aug 22", by the person who did it), so the marker just doubles the length
    # of the list with a robot's name against every entry. Still written, and
    # still shown in the workspace-wide feed (GET /tasks/activity), where "where
    # did this change come from" is the actual question being asked.
    rows = (db.query(models.TaskActivity)
            .filter(models.TaskActivity.entity_id == task_id,
                    models.TaskActivity.type != "synced_from_asana")
            .order_by(models.TaskActivity.at.desc()).all())
    out = [activity_to_dict(a) for a in rows]
    # Field history the caller may not read (task_history.Redactor): a
    # restricted project's or section's name comes off, and a change to a
    # field only such a project uses is told without saying which.
    changes = [d["change"] for d in out if d["change"]]
    hidden = task_history.Redactor(db, user).apply(changes)
    for d in out:
        if d["change"] is not None:
            if id(d["change"]) in hidden:
                d["change"], d["detail"] = None, "changed a field"
            else:
                d["change"].pop("scope", None)
    return out


# Rows read per pass of the history scan (task_field_history).
_HISTORY_CHUNK = 500


@router.get("/{task_id}/history")
def task_field_history(task_id: str, field: str = "", limit: int = 50, offset: int = 0,
                       user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Field history (Neil, Oct 22 2026): who changed which field, when, from
    what to what - newest first. `field` narrows it: a core key ("status",
    "priority", "dueOn", "assigneeIds"...), "customField" for every custom
    field, or a custom field's id - several comma-separated. Same gate as the
    task's own activity (_wall_task): another company's task, or one the
    caller cannot see, is a 404 - its history is as private as the task, and
    what the caller may not read inside it is taken off (task_history.Redactor).
    Values are raw (ids, emails, ISO dates); `labels` holds the names the ids
    had when the change was made. Answers {items, more}.

    The field narrows the query to the activity types that can hold it
    (task_history.types_for); the rest of the match is read in chunks, newest
    first, until the page is full - so every page, the oldest included, is
    reachable however long the task's history is."""
    _wall_task(db, user, task_id)
    limit = max(1, min(int(limit or 50), 200))
    offset = max(0, int(offset or 0))
    q = (db.query(models.TaskActivity)
         .filter(models.TaskActivity.entity_id == task_id,
                 or_(models.TaskActivity.entity_kind.is_(None), models.TaskActivity.entity_kind == "task"),
                 models.TaskActivity.type.in_(task_history.types_for(field)))
         .order_by(models.TaskActivity.at.desc(), models.TaskActivity.id.desc()))
    redactor = task_history.Redactor(db, user)
    want, scanned, matched = offset + limit + 1, 0, []
    while len(matched) < want:
        chunk = q.offset(scanned).limit(_HISTORY_CHUNK).all()
        if not chunk:
            break
        scanned += len(chunk)
        pairs = [(a, dict(a.field_change)) for a in chunk if isinstance(a.field_change, dict)]
        hidden = redactor.apply([ch for _, ch in pairs])
        for a, ch in pairs:
            if id(ch) in hidden:
                continue
            e = task_history.to_dict(a, ch)
            if e and task_history.matches(e, field):
                matched.append(e)
    return {"items": matched[offset:offset + limit], "more": len(matched) > offset + limit}


# ── The Updates card (Tasks Home) ────────────────────────────────────────────
# Which events are worth telling someone about a task they are ON. The
# activity table also carries the machinery: email receipts ("Recurring email
# sent to priyanka@..." - someone else's address, in my feed), the scheduler's
# "occurrence created", the closed-as-missed of a recurring cycle, logged
# time, files taken off. Those stay on the task's own History; this card is
# for what a person did that changes what I should do (Neil, Oct 15 2026: "a
# bit spammy - it should think about what is relevant").
_UPDATE_TYPES = {
    "commented", "completed", "task_completed", "status_changed", "due_changed",
    "assignee_changed", "created", "attached", "checklist_done",
    "comment_assigned", "comment_resolved", "restored",
    # Date asks (Oct 21 2026): an extension that needs approval, a new date
    # proposed to whoever asked for the work.
    "due_extension_requested", "due_proposed",
}
# On a task I only FOLLOW, the headline changes - not every file and tick.
_FOLLOWING_TYPES = {"commented", "completed", "task_completed", "status_changed", "due_changed", "restored"}
# One person's run of edits on one task inside this window is ONE update:
# "attached 2 files and changed the status to In Progress", not three rows.
_UPDATE_BURST = timedelta(minutes=60)
# Rows to scan for the card. Bounded so the query stays a slice of the
# activity table rather than a walk over all of it.
_UPDATE_SCAN = 3000
_BLOCK_END_RE = re.compile(r"<(?:br|/p|/div|/li|/h\d|/blockquote)\b[^>]*>", re.I)
_TAG_RE = re.compile(r"<[^>]+>")


def _when(at: str):
    """An activity/comment timestamp as an aware datetime (None if unreadable)."""
    try:
        d = datetime.fromisoformat((at or "").replace("Z", "+00:00"))
    except ValueError:
        return None
    return d if d.tzinfo else d.replace(tzinfo=timezone.utc)


def _plain(body: str, limit: int = 180) -> str:
    """A comment's rich text as one plain line for a preview."""
    import html as html_lib
    # Paragraph and line breaks become spaces; inline tags (a mention's link,
    # bold) vanish without one, so "@Neil?" does not read "@Neil ?".
    text = _TAG_RE.sub("", _BLOCK_END_RE.sub(" ", body or ""))
    text = re.sub(r"\s+", " ", html_lib.unescape(text)).strip()
    return text if len(text) <= limit else text[:limit - 1].rstrip() + "…"


def _update_row(a: models.TaskActivity) -> dict:
    """An activity row for the Updates card - without its field-history
    `change`: the card reads none of it, and the change can carry names
    (a restricted project's, its sections' and fields') that only the
    task's own history, through task_history.Redactor, may hand out."""
    out = activity_to_dict(a)
    out.pop("change", None)
    return out


def _is_person(actor: str) -> bool:
    """A real colleague, not the scheduler, the mailer, the Asana sync or a
    rule ("system", "asana-sync", automation@nexus)."""
    a = (actor or "").lower()
    return "@" in a and a != task_automation.AUTOMATION_ACTOR


@router.get("/activity/mine")
def my_task_activity(limit: int = 30, days: int = 14, user: dict = Depends(get_current_user),
                     db: Session = Depends(get_db)):
    """The Updates card on the Tasks Home (Neil, Oct 14 2026; reworked Oct 15
    and Oct 21): what OTHER PEOPLE did lately that changes what I do next,
    newest first, as UPDATES rather than raw activity rows.

    - Whose tasks: assigned to me (everything worth telling), mine as OWNER
      but handed to somebody else, or followed as a collaborator (those two:
      headline changes only - completion, status, due date, comments).
    - Asks aimed at me reach me on any task: an @mention, a comment written
      or handed to me, an extension waiting on my approval, a new date
      proposed to me (relation "mentioned" when I am not otherwise on the task).
      Each ask says whether it is still open (`ask`: "open") or how it was
      answered ("Replied", "Resolved", "Answered", "Started", "Completed").
    - "You're unblocked": a task blocking one of my open tasks was completed
      (kind "unblocked", with how many blockers are left).
    - Only people: my own actions, the Asana sync, the scheduler, the mailer
      and automation rules stay out (see _UPDATE_TYPES / _is_person).
    - Grouped: one person's edits to one task within an hour are one update,
      its `parts` saying everything that happened ({kind, count, detail}).
      An update that is only files and checklist ticks is progress, not
      news, and drops.

    Each update also keeps the newest event's own fields (id, type, detail,
    actorId, at, entity*) so an older tab still renders a sentence.

    Declared as /activity/mine, which the /{task_id}/activity route cannot
    capture (its second segment is the literal "activity")."""
    me = (user.get("email") or "").lower()
    if not me:
        return []
    limit = max(1, min(int(limit or 30), 100))
    days = max(1, min(int(days or 14), 90))
    since = (datetime.now(timezone.utc) - timedelta(days=days)).isoformat()
    rows = (db.query(models.TaskActivity)
            .filter(models.TaskActivity.entity_kind == "task",
                    models.TaskActivity.at >= since,
                    models.TaskActivity.type.in_(_UPDATE_TYPES),
                    func.lower(func.coalesce(models.TaskActivity.actor_email, "")) != me)
            .order_by(models.TaskActivity.at.desc()).limit(_UPDATE_SCAN).all())
    rows = [a for a in rows if a.entity_id and _is_person(a.actor_email)]
    ids = list({a.entity_id for a in rows})
    if not ids:
        return []
    # Which of those tasks I am on, read only for the tasks the slice names, in
    # chunks that stay under SQLite's bound-parameter limit. The default
    # soft-delete filter drops a task in the Trash.
    mine, state = {}, {}
    for i in range(0, len(ids), 500):
        for t in db.query(models.Task.id, models.Task.assignee_email, models.Task.assignee_emails,
                          models.Task.follower_emails, models.Task.owner_email, models.Task.created_by,
                          models.Task.completed, models.Task.due_agreement,
                          models.Task.due_proposal).filter(models.Task.id.in_(ids[i:i + 500])).all():
            state[t.id] = t
            if me in task_assignees(t):
                mine[t.id] = "assignee"
            elif (t.owner_email or "").strip().lower() == me:
                # I handed it to somebody: its outcome is my news (Neil, Oct 21).
                mine[t.id] = "owner"
            elif me in email_list(t.follower_emails):
                mine[t.id] = "collaborator"

    # The bells sent to ME about these tasks: "assigned you" (the activity row
    # only says "reassigned this task") and the date asks put to me.
    asked = {}
    for i in range(0, len(ids), 500):
        for n in (db.query(models.TaskNotification.task_id, models.TaskNotification.kind,
                           models.TaskNotification.created_at)
                  .filter(models.TaskNotification.kind.in_(_ASK_BELLS),
                          models.TaskNotification.for_email == me,
                          models.TaskNotification.created_at >= since,
                          models.TaskNotification.task_id.in_(ids[i:i + 500])).all()):
            w = _when(n.created_at)
            if w:
                asked.setdefault((n.task_id, n.kind), []).append(w)

    # Date asks I answered (approved / declined / countered): once answered
    # the proposal is gone, and with it the list of who could approve - my
    # own answer still says it was put to me.
    i_answered = {}
    for i in range(0, len(ids), 500):
        for m in (db.query(models.TaskActivity.entity_id, models.TaskActivity.at)
                  .filter(models.TaskActivity.entity_kind == "task",
                          models.TaskActivity.type == "due_answered",
                          models.TaskActivity.entity_id.in_(ids[i:i + 500]),
                          models.TaskActivity.at >= since,
                          func.lower(func.coalesce(models.TaskActivity.actor_email, "")) == me).all()):
            w = _when(m.at)
            if w:
                i_answered.setdefault(m.entity_id, []).append(w)

    def bell_near(task_id, kind, at):
        return at is not None and any(abs((w - at).total_seconds()) <= 120 for w in asked.get((task_id, kind), []))

    def proposal_of(task_id, at):
        """The task's pending date ask, when it is the one this row raised."""
        t = state.get(task_id)
        p = (t.due_proposal if t is not None else None) or {}
        w = _when(p.get("at") or "")
        if not p or at is None or w is None or abs((w - at).total_seconds()) > 120:
            return None
        return p

    def date_ask_for_me(a, at):
        """An extension waiting on my approval, or a date proposed to me."""
        if a.type in ("due_extension_requested", "due_proposed") and at is not None \
                and any(w >= at for w in i_answered.get(a.entity_id, [])):
            return True
        if a.type == "due_extension_requested":
            p = proposal_of(a.entity_id, at)
            return bell_near(a.entity_id, "task_due_extension_requested", at) \
                or bool(p and me in [x.lower() for x in (p.get("approvers") or [])])
        if a.type == "due_proposed":
            t = state.get(a.entity_id)
            return bell_near(a.entity_id, "task_due_proposed", at) \
                or bool(t is not None and proposal_of(a.entity_id, at)
                        and task_due.requester_of(t) == me)
        return False

    # A comment AIMED at me reaches me even on a task I only follow or am not
    # on at all (Neil, Oct 18 2026): one that @mentions me, one written to me,
    # or one handed to me later - that event only, not the task's other
    # events. So does a date ask put to me (Oct 21). Such a task's relation is
    # "mentioned".
    handed_to_me = f"assigned a comment to {me}"
    # "commented" rows on tasks I am not on, by (task, author), so each comment
    # finds its row without a walk over the whole slice.
    by_author = {}
    for a in rows:
        if a.type == "commented" and a.entity_id not in mine:
            by_author.setdefault((a.entity_id, (a.actor_email or "").lower()), []).append(a)
    direct_rows = set()
    aimed_rows: dict = {}   # task I am not on -> rows of comments aimed at me
    for a in rows:
        if mine.get(a.entity_id) == "assignee":
            continue
        if date_ask_for_me(a, _when(a.at)):
            direct_rows.add(a.id)
            mine.setdefault(a.entity_id, "mentioned")
        elif a.type == "comment_assigned" and (a.detail or "").strip().lower() == handed_to_me:
            aimed_rows.setdefault(a.entity_id, set()).add(a.id)
    others = list({k[0] for k in by_author})
    for i in range(0, len(others), 500):
        # SQL keeps only comments that could be aimed at me; extract_mentions
        # then confirms a mention (the LIKE is a coarse prefilter).
        for c in (db.query(models.TaskComment.task_id, models.TaskComment.author_email,
                           models.TaskComment.created_at, models.TaskComment.body,
                           models.TaskComment.assignee_email)
                  .filter(models.TaskComment.task_id.in_(others[i:i + 500]),
                          models.TaskComment.created_at >= since,
                          or_(func.lower(func.coalesce(models.TaskComment.assignee_email, "")) == me,
                              models.TaskComment.body.ilike(f"%{me}%"))).all()):
            if (c.assignee_email or "").lower() != me and me not in extract_mentions(c.body or ""):
                continue
            w = _when(c.created_at)
            for a in by_author.get((c.task_id, (c.author_email or "").lower()), []):
                at = _when(a.at)
                if w is not None and at is not None and abs((w - at).total_seconds()) <= 120:
                    aimed_rows.setdefault(a.entity_id, set()).add(a.id)
    # Its title and words are shown only for a task I may open: naming
    # somebody in a comment gives them no sight of a private task.
    off = [i for i in aimed_rows if mine.get(i, "mentioned") == "mentioned"]
    off = list({*off, *(a.entity_id for a in rows if a.id in direct_rows)})
    shut = (set(off) - {t.id for t in _openable_tasks(db, user, _tasks_by_ids(db, off))}) if off else set()
    for tid in set(aimed_rows) - shut:
        direct_rows |= aimed_rows[tid]
        mine.setdefault(tid, "mentioned")
    completions = {}   # task id -> its newest completion row, for "unblocked"
    for a in rows:
        if a.type in ("completed", "task_completed"):
            completions.setdefault(a.entity_id, a)
    rows = [a for a in rows if a.id in direct_rows
            or mine.get(a.entity_id) == "assignee"
            or (mine.get(a.entity_id) in ("owner", "collaborator") and a.type in _FOLLOWING_TYPES)]
    my_ids = list({a.entity_id for a in rows})

    # The comments behind "commented" and hand-off rows, for the preview, for
    # whether the comment mentions me or was assigned to me, and whether it
    # has been resolved since. What I did on these tasks since, for whether
    # an ask has been answered.
    comments, comments_on = {}, {}
    my_moves = {}
    for i in range(0, len(my_ids), 500):
        chunk = my_ids[i:i + 500]
        if any(a.type in ("commented", "comment_assigned") for a in rows):
            for c in (db.query(models.TaskComment)
                      .filter(models.TaskComment.task_id.in_(chunk),
                              models.TaskComment.created_at >= since).all()):
                comments.setdefault((c.task_id, (c.author_email or "").lower()), []).append(c)
                comments_on.setdefault(c.task_id, []).append(c)
        for m in (db.query(models.TaskActivity.entity_id, models.TaskActivity.type, models.TaskActivity.at)
                  .filter(models.TaskActivity.entity_kind == "task",
                          models.TaskActivity.entity_id.in_(chunk),
                          models.TaskActivity.at >= since,
                          func.lower(func.coalesce(models.TaskActivity.actor_email, "")) == me).all()):
            w = _when(m.at)
            if w:
                my_moves.setdefault(m.entity_id, []).append((m.type, w))

    def assigned_me(a, at):
        return mine.get(a.entity_id) == "assignee" and bell_near(a.entity_id, "task_assigned", at)

    def comment_for(a, at):
        best, gap = None, 121.0
        for c in comments.get((a.entity_id, (a.actor_email or "").lower()), []):
            w = _when(c.created_at)
            if w is not None and at is not None and abs((w - at).total_seconds()) < gap:
                best, gap = c, abs((w - at).total_seconds())
        return best

    def handed_comment(a, at):
        """The comment a "handed you a comment" row is about: the newest one
        on the task assigned to me, written no later than the hand-off."""
        best = None
        for c in comments_on.get(a.entity_id, []):
            w = _when(c.created_at)
            if (c.assignee_email or "").lower() == me and w is not None and at is not None \
                    and w <= at + timedelta(seconds=120) and (best is None or w > _when(best.created_at)):
                best = c
        return best

    def i_did_since(task_id, at, types=None):
        return at is not None and any(w > at and (types is None or t in types)
                                      for t, w in my_moves.get(task_id, []))

    def done(task_id):
        t = state.get(task_id)
        return bool(t is not None and t.completed)

    def comment_ask(task_id, c, at):
        if c is not None and c.resolved_at:
            return "Resolved"
        if i_did_since(task_id, at, ("commented",)):
            return "Replied"
        return "Completed" if done(task_id) else "open"

    def ask_words(a):
        """A date question's line - for somebody who may answer it and not
        open the task (Neil, 01/01/2027) the two dates, never the note."""
        if a.entity_id not in shut:
            return a.detail or ""
        dates = _ASKED_DATES.match(a.detail or "")
        return dates.group(0) if dates else ""

    updates, open_groups = [], {}
    for a in rows:   # newest first
        at = _when(a.at)
        key = (a.entity_id, (a.actor_email or "").lower())
        g = open_groups.get(key)
        if g is None or at is None or g["_oldest"] is None or g["_oldest"] - at > _UPDATE_BURST:
            g = {**_update_row(a), "detail": ask_words(a), "taskId": a.entity_id, "relation": mine[a.entity_id],
                 "forYou": False, "ask": "", "preview": "", "_events": [], "_oldest": at}
            open_groups[key] = g
            updates.append(g)
        g["_oldest"] = at
        g["_events"].append((a, at))

    for g in updates:
        parts, asks = {}, []

        def add(kind, detail=""):
            p = parts.setdefault(kind, {"kind": kind, "count": 0, "detail": ""})
            p["count"] += 1
            if not p["detail"] and detail:
                p["detail"] = detail   # events are newest first: the latest wins
        aimed_at, said = None, None   # the comment the row is about (an ask's first)
        for a, at in g.pop("_events"):
            t = a.type
            if t in ("created", "assignee_changed"):
                if assigned_me(a, at):
                    add("assigned_you")
                    asks.append("Completed" if done(a.entity_id)
                                else "Started" if i_did_since(a.entity_id, at) else "open")
                elif t == "assignee_changed":
                    add("assignees")
            elif t in ("completed", "task_completed"):
                add("completed")
            elif t == "status_changed":
                add("status", a.detail or "")
            elif t == "due_changed":
                add("due", a.detail or "")
            elif t in ("due_extension_requested", "due_proposed"):
                if date_ask_for_me(a, at):
                    add("extension_ask" if t == "due_extension_requested" else "date_ask", ask_words(a))
                    asks.append("open" if proposal_of(a.entity_id, at) else "Answered")
                else:
                    add("date_request", a.detail or "")
            elif t == "commented":
                c = comment_for(a, at)
                if c is not None:
                    aimed = False
                    if me in extract_mentions(c.body or ""):
                        add("mentioned_you")
                        aimed = True
                    if (c.assignee_email or "").lower() == me:
                        add("comment_for_you")
                        aimed = True
                    if aimed:
                        asks.append(comment_ask(a.entity_id, c, at))
                        aimed_at = aimed_at or c
                    said = said or c
                    if not g["preview"]:
                        g["preview"] = _plain(c.body or "")
                add("commented")
            elif t == "comment_assigned":
                if (a.detail or "").strip().lower() == handed_to_me:
                    add("comment_for_you")
                    hc = handed_comment(a, at)
                    asks.append(comment_ask(a.entity_id, hc, at))
                    aimed_at = aimed_at or hc
                    if hc is not None and not g["preview"]:
                        g["preview"] = _plain(hc.body or "")
            elif t == "comment_resolved":
                add("resolved")
            elif t == "attached":
                # A web link is told as a link, not a file (Oct 22 2026).
                add("linked" if (a.detail or "").startswith(_LINK_ADDED) else "attached")
            elif t == "checklist_done":
                add("checklist", a.detail or "")
            elif t == "restored":
                add("restored")
        # Completing a task also logs its status change; "completed" says it.
        if "completed" in parts:
            parts.pop("status", None)
        g.pop("_oldest", None)
        g["parts"] = [parts[k] for k in _PART_ORDER if k in parts]
        g["forYou"] = bool(asks)
        # Still waiting on me if any of its asks is; else how it was answered.
        g["ask"] = "open" if "open" in asks else (asks[0] if asks else "")
        # What the row's buttons act on (Oct 21 2026): open the task at this
        # comment, reply in its thread, a thumbs up, resolve one handed to me.
        c = aimed_at or said
        g["comment"] = None if c is None else {
            "id": c.id, "threadId": c.parent_id or c.id,
            "liked": me in [e.lower() for e in ((c.reactions or {}).get("👍") or [])],
            "canResolve": not c.parent_id and (c.assignee_email or "").lower() == me and not c.resolved_at,
        }

    updates += _unblocked_updates(db, user, me, completions)
    updates.sort(key=lambda u: _when(u.get("at")) or datetime.min.replace(tzinfo=timezone.utc), reverse=True)
    # Nothing to tell (an assignment of somebody else), or only files and
    # checklist ticks: dropped before the limit, so it never takes the place
    # of a real update.
    return [g for g in updates
            if g["parts"] and not all(p["kind"] in _PROGRESS_ONLY for p in g["parts"])][:limit]


def _unblocked_updates(db: Session, user: dict, me: str, completions: dict) -> list:
    """"You're unblocked" (Neil, Oct 21 2026): for each of my OPEN tasks, a
    blocker somebody else completed inside the window. The blocker need not
    be a task I am on - one I may not open is not named. Says how many of my
    task's blockers are still open."""
    if not completions:
        return []
    needle = f'%"{me}"%'
    mine = [t for t in (db.query(models.Task.id, models.Task.code, models.Task.title, models.Task.assignee_email,
                                 models.Task.assignee_emails, models.Task.blocked_by_ids)
                        .filter(models.Task.completed == False,  # noqa: E712
                                or_(func.lower(models.Task.assignee_email) == me,
                                    func.lower(cast(models.Task.assignee_emails, String)).like(needle))).all())
            if me in task_assignees(t) and any(b in completions for b in (t.blocked_by_ids or []))]
    if not mine:
        return []
    blocker_ids = list({b for t in mine for b in (t.blocked_by_ids or [])})
    blockers = {}
    for i in range(0, len(blocker_ids), 500):
        for b in (db.query(models.Task.id, models.Task.title, models.Task.completed)
                  .filter(models.Task.id.in_(blocker_ids[i:i + 500])).all()):
            blockers[b.id] = b
    named = {t.id for t in _openable_tasks(db, user, _tasks_by_ids(
        db, [b for b in blocker_ids if b in completions and b in blockers]))}
    # Started since (anything I did on my task after the unblock): answered.
    moves = {}
    my_task_ids = [t.id for t in mine]
    for i in range(0, len(my_task_ids), 500):
        for m in (db.query(models.TaskActivity.entity_id, models.TaskActivity.at)
                  .filter(models.TaskActivity.entity_kind == "task",
                          models.TaskActivity.entity_id.in_(my_task_ids[i:i + 500]),
                          func.lower(func.coalesce(models.TaskActivity.actor_email, "")) == me).all()):
            w = _when(m.at)
            if w:
                moves.setdefault(m.entity_id, []).append(w)
    out = []
    for t in mine:
        ids = [b for b in (t.blocked_by_ids or []) if b in blockers]
        left = sum(1 for b in ids if not blockers[b].completed)
        for b in ids:
            a = completions.get(b)
            if a is None or not blockers[b].completed:
                continue
            out.append({**_update_row(a), "id": f"unblocked:{a.id}:{t.id}", "type": "unblocked",
                        "detail": "", "entityId": t.id, "entityCode": t.code or "",
                        "entityTitle": t.title or "", "taskId": t.id, "relation": "assignee",
                        "forYou": True, "preview": "", "comment": None,
                        "ask": "Started" if any(w > (_when(a.at) or w) for w in moves.get(t.id, [])) else "",
                        "parts": [{"kind": "unblocked", "count": 1,
                                   "detail": (blockers[b].title or "") if b in named else "", "left": left}]})
    return out


@router.post("/activity/mine/seen")
def mark_updates_seen(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The Updates card was looked at: stamp now, and hand back the stamp it
    replaces so the card can mark what arrived since (Neil, Oct 21 2026).
    Kept on the server so a phone and a desktop agree."""
    me = (user.get("email") or "").lower()
    if not me:
        return {"seenAt": ""}
    now = now_iso()
    for _ in range(2):
        row = db.query(models.NexusPersonPref).filter(models.NexusPersonPref.email == me).first()
        before = (row.updates_seen_at or "") if row is not None else ""
        if row is None:
            row = models.NexusPersonPref(email=me)
            db.add(row)
        row.updates_seen_at = now
        row.updated_at = now
        try:
            db.commit()
            return {"seenAt": before}
        except IntegrityError:   # another tab made the row first
            db.rollback()
    return {"seenAt": ""}


# What an update says first: what is asked of me, then what happened.
_PART_ORDER = ["unblocked", "assigned_you", "extension_ask", "date_ask", "mentioned_you", "comment_for_you",
               "completed", "restored", "status", "due", "date_request", "assignees", "commented",
               "resolved", "attached", "linked", "checklist"]
# The bells that say something was put to ME (assigned, a date ask).
_ASK_BELLS = ("task_assigned", "task_due_extension_requested", "task_due_proposed")
# Progress, not news: an update made only of these drops.
_PROGRESS_ONLY = {"attached", "linked", "checklist"}


# ── Sections & custom statuses (board columns) ───────────────────────────────
class SectionBody(BaseModel):
    id: Optional[str] = None
    project_id: Optional[str] = ""
    custom: Optional[bool] = None   # made for the Custom grouping - models.TaskSection.custom
    # Optional so a PATCH can send only what it changes - a drag-to-reorder
    # carries a position and no name, and a required `name` here rejected it
    # with "name Field required" for a field it was not touching. Create still
    # demands one (guarded in create_section), so a nameless section is
    # impossible either way. Same shape RuleBody already uses.
    name: Optional[str] = None
    position: Optional[int] = 0


@router.get("/meta/sections")
def list_sections(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The sections of the projects GET /task-projects hands this caller (its
    own rule: the company wall, then a manager's reach or the projects a
    person can see), and the ones on no project. It took no caller at all
    before (12/16/2026), so every project's section names - another
    company's and a restricted project's included - went to anyone signed in."""
    projects = {p.id for p in wall_rows(db, user, db.query(models.TaskProject).all())}
    if not is_manager(user):
        projects &= visible_project_ids(db, user)
    return [section_to_dict(s) for s in db.query(models.TaskSection).all()
            if not s.project_id or s.project_id in projects]


def _require_section_editor(db: Session, user: dict, project_id: str) -> None:
    """Sections are a project's board columns, so editing them is an editor
    action on that project. A section with no project (project_id "") is
    workspace-level and stays unrestricted, matching how project_role_for
    already treats a task with no project.

    All three section endpoints previously took no `user` at all - anyone
    signed in could rename or delete another project's board columns."""
    if not project_id:
        return
    project = db.query(models.TaskProject).filter(models.TaskProject.id == project_id).first()
    require_project_access(db, user, project, "editor")   # company wall, then the role


@router.post("/meta/sections", status_code=201)
def create_section(body: SectionBody, user: dict = Depends(get_current_user),
                   db: Session = Depends(get_db)):
    _require_section_editor(db, user, body.project_id or "")
    if not (body.name or "").strip():
        raise HTTPException(422, "A section needs a name.")
    s = models.TaskSection(id=body.id or gen_id(), project_id=body.project_id or "",
                           name=body.name.strip(), position=body.position or 0, created_at=now_iso(),
                           custom=bool(body.custom))
    db.add(s)
    db.commit()
    db.refresh(s)
    return section_to_dict(s)


@router.patch("/meta/sections/{section_id}")
def update_section(section_id: str, body: SectionBody, user: dict = Depends(get_current_user),
                   db: Session = Depends(get_db)):
    s = db.query(models.TaskSection).filter(models.TaskSection.id == section_id).first()
    if not s:
        raise HTTPException(404, "Section not found")
    _require_section_editor(db, user, s.project_id or "")
    if body.name:
        import construction_tasks
        construction_tasks.guard_section(db, s, body.name)   # a job's punch list keeps its name (12/29/2026)
        s.name = body.name
    # Only a position that was sent: the default would put a rename first.
    if "position" in body.model_fields_set and body.position is not None:
        s.position = body.position
    db.commit()
    db.refresh(s)
    return section_to_dict(s)


@router.delete("/meta/sections/{section_id}", status_code=204)
def delete_section(section_id: str, user: dict = Depends(get_current_user),
                   db: Session = Depends(get_db)):
    s = db.query(models.TaskSection).filter(models.TaskSection.id == section_id).first()
    if not s:
        return
    _require_section_editor(db, user, s.project_id or "")
    import construction_tasks
    construction_tasks.guard_section(db, s)   # a job's punch list is never deleted (12/29/2026)
    # Release the tasks that were filed here. Deleting the row alone left them
    # pointing at a section that no longer resolves, so they vanished from any
    # view that groups by a known section - present in the data, invisible in
    # the UI. modified_at is bumped so GET /tasks/delta carries the change.
    # The ones in the Trash too: a restored task came back to a section that
    # was gone. Locked, as delete_custom_status does, and the workflow events
    # written as one insert - the statements do not grow with the section.
    from workflows.emit import batched as wf_batched, write_buffered as wf_write_buffered
    orphaned = (db.query(models.Task).execution_options(include_deleted=True)
                .filter(models.Task.section_id == section_id)
                .order_by(models.Task.id).with_for_update().all())
    with wf_batched(db):
        for t in orphaned:
            before = task_history.snapshot(t)   # the section's name is kept on the change
            t.section_id = ""
            t.modified_at = now_iso()
            task_history.record(db, t, before, user["email"], only={"sectionId"})
        db.delete(s)
        wf_write_buffered(db)
        db.commit()
    if orphaned:
        fire_task_event("", "bulk")   # one ping for the lot, as delete_custom_status


class CustomStatusBody(BaseModel):
    id: Optional[str] = None
    label: Optional[str] = None
    color: Optional[str] = ""
    position: Optional[int] = 0
    project_ids: Optional[list] = None


@router.post("/meta/custom-statuses/dedupe", dependencies=[Depends(require_manager)])
def dedupe_custom_statuses(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Collapse same-named statuses onto one row scoped to every project that
    used them.

    Repairs databases seeded before the Asana sync matched on label: Asana's
    "Task Progress" is usually a PER-PROJECT custom field, so each project's
    "Waiting" carried its own option gid and minted its own row.

    Safe to run repeatedly - a no-op once there is nothing to merge. It remaps
    Task.status off every row it deletes, so no task is left pointing at a
    status that no longer exists.

    Behind a company wall (Oct 21 2026) a manager merges only their own
    companies' statuses; the shared ones are a Global Admin's.
    """
    import auth
    import task_status_dedupe
    scope = auth.company_scope(user, db) if isinstance(user, dict) else None
    result = task_status_dedupe.dedupe_custom_statuses(db, companies=scope)
    db.commit()
    return result


@router.get("/meta/custom-statuses")
def list_custom_statuses(project_id: str = "", user: dict = Depends(get_current_user),
                         db: Session = Depends(get_db)):
    """`project_id` narrows to the statuses that project actually uses (its own
    plus any global one). Omitted returns every status, which is what Manage
    needs - the board passes it so a stage invented for one project stops
    appearing as a column on every other.

    Behind a company wall (Oct 21 2026) a company's own statuses are its own;
    shared ('') ones are everybody's, as every status was before."""
    import auth
    scope = auth.company_scope(user, db)
    rows = [s for s in db.query(models.TaskCustomStatus).all()
            if config_admits(getattr(s, "company_id", "") or "", scope)]
    if project_id:
        rows = [s for s in rows
                if not [p for p in (s.project_ids or []) if p]
                or project_id in (s.project_ids or [])]
    return [custom_status_to_dict(s) for s in rows]


@router.post("/meta/custom-statuses", status_code=201, dependencies=[Depends(require_manager)])
def create_custom_status(body: CustomStatusBody, user: dict = Depends(get_current_user),
                         db: Session = Depends(get_db)):
    s = models.TaskCustomStatus(id=body.id or gen_id(), label=body.label or "",
                                color=body.color or "", position=body.position or 0,
                                project_ids=[p for p in (body.project_ids or []) if p],
                                company_id=config_company_for_new(db, user, body.project_ids or []))
    db.add(s)
    db.commit()
    db.refresh(s)
    return custom_status_to_dict(s)


@router.patch("/meta/custom-statuses/{status_id}", dependencies=[Depends(require_manager)])
def update_custom_status(status_id: str, body: CustomStatusBody, user: dict = Depends(get_current_user),
                         db: Session = Depends(get_db)):
    s = db.query(models.TaskCustomStatus).filter(models.TaskCustomStatus.id == status_id).first()
    if not s:
        raise HTTPException(404, "Custom status not found")
    assert_config_editable(db, user, getattr(s, "company_id", "") or "")
    data = body.model_dump(exclude_unset=True, exclude={"id"})
    if "project_ids" in data:
        data["project_ids"] = [p for p in (data["project_ids"] or []) if p]
    for k, v in data.items():
        setattr(s, k, v)
    db.commit()
    db.refresh(s)
    return custom_status_to_dict(s)


@router.delete("/meta/custom-statuses/{status_id}", status_code=204, dependencies=[Depends(require_manager)])
def delete_custom_status(status_id: str, user: dict = Depends(get_current_user),
                         db: Session = Depends(get_db)):
    """Delete a status and move every task still in it back to Not Started -
    in the same transaction (Oct 21 2026).

    Deleting the row alone left those tasks holding an id nothing resolves:
    a phantom board column, every statusMeta lookup missing, and a PATCH of
    any other field refused by _valid_statuses only if it resent the status.
    The board's own Delete Column already promised "Tasks in it move back to
    Not Started", but did it from the browser for the tasks it could see,
    racing this call - so tasks in other projects, hidden by a filter, or in
    the Trash were left behind. Moving them here rather than refusing the
    delete keeps that promise for all of them; refusing would have broken the
    board's flow, which fires the delete without waiting for its moves."""
    s = db.query(models.TaskCustomStatus).filter(models.TaskCustomStatus.id == status_id).first()
    if not s:
        return
    assert_config_editable(db, user, getattr(s, "company_id", "") or "")
    now = now_iso()
    # Locked: a concurrent edit of one of these tasks must not write the
    # deleted status back after this moves it (no-op on SQLite).
    moved = (db.query(models.Task).execution_options(include_deleted=True)
             .filter(models.Task.status == status_id).with_for_update().all())
    # One history line per moved task, Trash included - a restored task should
    # still say why its status changed.
    # The labels travel with the change (task_history): the status is gone
    # after this, and its history should still say what it was called.
    gone_label = {status_id: {"label": s.label or status_id, "color": s.color or ""},
                  "not_started": {"label": "Not Started"}}
    for t in moved:
        t.status = "not_started"
        t.modified_at = now
        t.activity_ids = list(t.activity_ids or []) + [
            log_activity(db, type="status_changed", actor_email=user["email"], entity_id=t.id,
                         entity_code=t.code, entity_title=t.title,
                         detail=f'changed status to not_started ("{s.label}" was deleted)',
                         change={"field": "status", "fieldId": "", "label": "Status",
                                 "from": status_id, "to": "not_started", "labels": gone_label})]
    db.delete(s)
    db.commit()
    if moved:
        # ONE ping for the batch, as bulk_update sends - a ping per task is a
        # thread and an HTTP call each.
        fire_task_event("", "bulk")


# ── Task email notification settings (admin) ─────────────────────────────────
from task_notify import get_settings as _get_task_notify_settings, save_settings as _save_task_notify_settings


@router.get("/notify/settings")
def get_task_notify_settings(user: dict = Depends(require_manager), db: Session = Depends(get_db)):
    return _get_task_notify_settings(db)


@router.put("/notify/settings")
def put_task_notify_settings(patch: dict, user: dict = Depends(require_manager), db: Session = Depends(get_db)):
    # The mail plumbing is the Super Administrators' (Neil, 11/02/2026) -
    # task_notify.save_settings refuses a CHANGE to it from anyone else.
    try:
        return _save_task_notify_settings(db, patch, user["email"], user)
    except PermissionError as e:
        raise HTTPException(403, str(e))
    except ValueError as e:
        raise HTTPException(400, str(e))


# ── My own task email preferences (every user) ──────────────────────────────
def _my_notify_payload(db: Session, user: dict, prefs: dict) -> dict:
    import task_notify_prefs as tnp
    cfg = _get_task_notify_settings(db)
    # The ids are stored as sent, so only what the caller may see is named.
    muted_tasks = (_openable_tasks(db, user, db.query(models.Task)
                                   .filter(models.Task.id.in_(prefs["mutedTaskIds"])).all())
                   if prefs["mutedTaskIds"] else [])
    muted_projects = (wall_rows(db, user, db.query(models.TaskProject)
                                .filter(models.TaskProject.id.in_(prefs["mutedProjectIds"])).all())
                      if prefs["mutedProjectIds"] else [])
    if muted_projects and not is_manager(user):
        visible = visible_project_ids(db, user)
        muted_projects = [p for p in muted_projects if p.id in visible]
    return {
        "prefs": prefs,
        "company": {"dueSoonDays": int(cfg.get("dueSoonDays") or 0),
                    "overdueRepeatDays": int(cfg.get("overdueRepeatDays") or 0),
                    "allowUserOverdueOff": bool(cfg.get("allowUserOverdueOff")),
                    "enabledEvents": cfg.get("enabledEvents") or {}},
        "lockedEvents": list(tnp.LOCKED_EVENTS),
        "optionalEvents": list(tnp.OPTIONAL_EVENTS),
        "mutedTasks": [{"id": t.id, "title": t.title} for t in muted_tasks],
        "mutedProjects": [{"id": p.id, "name": p.name} for p in muted_projects],
    }


@router.get("/notify/me")
def get_my_task_notify_prefs(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    import task_notify_prefs as tnp
    return _my_notify_payload(db, user, tnp.load(db, user["email"]))


@router.put("/notify/me")
def put_my_task_notify_prefs(body: dict, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Replaces the caller's own preferences - only ever their own row, keyed on
    the authenticated email, never an address from the body."""
    import task_notify_prefs as tnp
    return _my_notify_payload(db, user, tnp.save(db, user["email"], body or {}))


def _walled_email_log(db: Session, user: dict, q, task_id=models.TaskEmailLog.task_id):
    """The delivery log as `user` may read it (11/02/2026): every row names
    a task and carries its subject line, so a caller sees only the rows of
    tasks inside their company wall. The route is the manager tier's, which
    sees every task inside its wall (task_visible_to), so the wall is the
    whole rule. A row whose task no longer exists is a Super Administrator's
    alone. Done in SQL - the task's company is task_util.task_company's
    rule (its stamped company, else its owner's, else its creator's) - so
    the count and the page stay in the database."""
    import auth
    from sqlalchemy.orm import aliased
    if auth.is_global_admin(user, db):
        return q
    q = q.join(models.Task, models.Task.id == task_id)
    scope = auth.company_scope(user, db)
    if scope is None:
        return q
    if not scope:
        return q.filter(false())
    owner = aliased(models.NexusEmployee)
    creator = aliased(models.NexusEmployee)
    q = (q.outerjoin(owner, and_(models.Task.owner_email != "",
                                 func.lower(owner.work_email) == func.lower(models.Task.owner_email)))
          .outerjoin(creator, and_(models.Task.created_by != "",
                                   func.lower(creator.work_email) == func.lower(models.Task.created_by))))
    company = func.coalesce(func.nullif(func.trim(models.Task.company_id), ""), func.nullif(owner.company, ""),
                            func.nullif(creator.company, ""), "")
    return q.filter(company.in_(sorted(scope)))


@router.get("/notify/log")
def get_task_notify_log(task_id: str = "", status: str = "", limit: int = 20, offset: int = 0,
                        user: dict = Depends(require_manager), db: Session = Depends(get_db)):
    q = db.query(models.TaskEmailLog)
    if task_id:
        q = q.filter(models.TaskEmailLog.task_id == task_id)
    if status:
        q = q.filter(models.TaskEmailLog.status == status)
    q = _walled_email_log(db, user, q)
    total = q.count()
    rows = (q.order_by(models.TaskEmailLog.created_at.desc())
            .offset(max(0, offset)).limit(max(1, min(limit, 500))).all())
    return {"rows": [{
        "id": r.id, "taskId": r.task_id, "taskCode": r.task_code, "eventType": r.event_type,
        "eventVersion": r.event_version, "recipient": r.recipient, "recipientRole": r.recipient_role,
        "subject": r.subject, "status": r.status, "graphMessageId": r.graph_message_id,
        "conversationId": r.conversation_id, "attempts": r.attempts, "error": r.error,
        "createdAt": r.created_at, "updatedAt": r.updated_at,
    } for r in rows], "total": total}


# ── Inbound email (replies -> comments) ──────────────────────────────────────
@router.get("/inbound/log")
def get_task_inbound_log(task_id: str = "", status: str = "", limit: int = 20, offset: int = 0,
                         user: dict = Depends(require_manager), db: Session = Depends(get_db)):
    """What the task mailbox has handed us and what became of it. The answer to
    "I replied and nothing happened" - `reason` says which check refused it."""
    q = db.query(models.TaskInboundEmail)
    if task_id:
        q = q.filter(models.TaskInboundEmail.task_id == task_id)
    if status:
        q = q.filter(models.TaskInboundEmail.status == status)
    # Behind a company wall, the delivery log's rule: a message that matched
    # no task is then a Super Administrator's. With no wall nothing is hidden -
    # an unmatched reply is what a manager comes here to find.
    import auth
    if auth.company_scope(user, db) is not None:
        q = _walled_email_log(db, user, q, models.TaskInboundEmail.task_id)
    total = q.count()
    rows = (q.order_by(models.TaskInboundEmail.processed_at.desc())
            .offset(max(0, offset)).limit(max(1, min(limit, 500))).all())
    return {"rows": [{
        "id": r.id, "taskId": r.task_id, "commentId": r.comment_id, "from": r.from_email,
        "subject": r.subject, "status": r.status, "reason": r.reason, "matchedBy": r.matched_by,
        "attachmentCount": r.attachment_count, "receivedAt": r.received_at,
        "processedAt": r.processed_at,
    } for r in rows], "total": total}


@router.post("/inbound/drain")
def drain_task_inbox(user: dict = Depends(require_manager), db: Session = Depends(get_db)):
    """Run one pass now instead of waiting for the 60s loop - the manual
    counterpart to Asana's Pull, and the only way to exercise this on an
    instance that isn't the sync worker. A plain `def` endpoint, so FastAPI
    runs its blocking Graph calls in a threadpool rather than on the event
    loop."""
    from task_inbound import drain_once
    import leader
    # Only the deployed API reads the mailbox: a laptop pointed at the shared
    # database must never mark the live mailbox's mail read.
    if not leader.is_deployed_worker():
        raise HTTPException(409, "Only the deployed Nexus API reads the task mailbox.")
    try:
        return drain_once(db)
    except Exception as e:
        # Surfaced, not swallowed: the first thing this hits on a new mailbox is
        # a missing Mail.ReadWrite grant, and "500" would not say so.
        raise HTTPException(502, f"Could not read the task mailbox: {e}")


# ── Import from CSV / Excel (Neil, Oct 22 2026) ──────────────────────────────
class TaskImportBody(BaseModel):
    """The rows of one file, already mapped to fields by the import wizard -
    raw cell values, re-checked from scratch here (task_import.py)."""
    project_id: Optional[str] = ""          # "" = personal tasks, no project (a pasted list, Oct 31 2026)
    section_id: Optional[str] = ""          # default section for rows that name none
    file_name: Optional[str] = ""           # for the project's "imported N tasks from ..." entry
    source: Optional[str] = "file"          # "paste" / "typed" (the add rows, Add Several): "added N tasks"
    # source "copy" (Duplicate in the batch bar, 01/01/2027): the tasks to copy,
    # read by the server itself - `rows` and `project_id` are not used.
    copy_ids: list[str] = []
    dry_run: bool = True                    # report only; nothing is written
    notify_assignees: bool = False          # one bell + one batched email per person, or nothing
    create_sections: bool = False           # make the Section values the project lacks
    add_missing_options: bool = False       # managers: add select options the file uses
    import_id: Optional[str] = ""           # one per submit - a repeat of it is refused (409), in a project or personal
    # [{row, title, description, assignees, due, start, priority, status,
    #   tags, section, parent, custom: {fieldId: value}}]
    rows: list = []


@router.post("/import")
def import_tasks(body: TaskImportBody, background_tasks: BackgroundTasks,
                 user: dict = Depends(require_task_creator), db: Session = Depends(get_db)):
    """Dry run -> the per-row report the wizard previews; otherwise create
    every row without an error in one transaction. See task_import.py."""
    import task_import   # lazy: task_import imports this module
    return task_import.run_import(db, user, body, background_tasks.add_task)
