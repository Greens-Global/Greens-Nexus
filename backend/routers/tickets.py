"""Ticket Module - router.

Split out of `task_config.py` (Jul 2026) so tickets own their own file. Routes,
payloads and behaviour are unchanged - only the file they live in moved.

Covers: tickets CRUD, per-ticket conversation/attachments/activity, saved ticket
views, components, ticket-to-ticket links, escalation, the company/department
lookups used at intake, the approval gate, and the triage routing that notifies
the IT Admin desk when an unassigned ticket arrives.

Ticket conversation/attachments/activity deliberately reuse the task comment and
attachment tables, keyed by ticket id - same storage, separate router.
"""
import json
import re
import html as html_lib
from datetime import datetime, timedelta, timezone
from fastapi import APIRouter, Depends, HTTPException, BackgroundTasks
from sqlalchemy import String, cast, func, or_, text
from sqlalchemy.orm import Session, defer
from pydantic import BaseModel, ConfigDict, Field
from typing import Optional, Any

import models
from database import get_db
from task_due import us_date
from auth import get_current_user, require_manager
from routers.task_util import now_iso, gen_id, log_activity, task_notify, extract_mentions
from ticket_code import ticket_no
import code_sequence
from ticket_notify import (notify_ticket_event, get_settings as get_notify_settings,
                           save_settings as save_notify_settings, ticket_agents, all_agents,
                           _name_of)
import ticket_notify
import ticket_taxonomy
import ticket_roles
import ticket_sla
import ticket_auto_assign
from ticket_roles import require_ticket_agent, require_ticket_supervisor
import ticket_mail_templates as tmpl
import property_links
import ticket_property_link
import ticket_confidential
import ticket_property_company
import ticket_followup
import ticket_bells
from app_url import app_url
from bell_checks import tickets as ticket_asks

router = APIRouter(tags=["Tickets"], dependencies=[Depends(get_current_user)])

# The service desk - working the queue, editing anyone's ticket, running the
# desk's settings - is grant-driven like every other module (503f052).
#
# It is NOT the whole router, though, and that is the distinction this file has
# to keep. Support is a company-wide self-service surface: raising a ticket,
# reading your own, and filling in the form that submits one. An Access Group
# decides who WORKS the queue, not who may ASK for help - a help desk an
# employee cannot file a ticket with is the one thing it must never be. Put
# behind the whole router, the grant 403'd /task-tickets?mine=true ("You don't
# have access to this screen" on the Support page) and /ticket-departments ("No
# departments to choose from" in the submit form) for every employee without a
# tasks or tickets grant.
#
# So: agent endpoints carry `require_ticket_desk` explicitly, and the
# requester-facing ones stay open to any signed-in user and are SCOPED
# server-side instead - see list_tickets and _require_ticket_participant. Scoped,
# not trusted: `mine=true` decided in the browser would be one query parameter
# away from the whole company's queue.
#
# Desk roles (Oct 2026, ticket_roles.py): WHO is on the desk, and whether as an
# agent or a supervisor, is decided there - from the tickets/tasks module
# grants and the company's deskAccess setting (legacy / explicit). Endpoints
# that work the queue carry require_ticket_desk (= agent or above); deleting
# and running the desk carry require_ticket_supervisor. In code, ask the named
# checks (ticket_roles.can_work_queue / can_read_internal / can_delete /
# can_manage_desk), never a raw grant lookup.
require_ticket_desk = require_ticket_agent


# ── SLA policy - the due date is DERIVED from priority, not chosen freely.
# Target hours are admin-configurable (ticket_taxonomy.py, Sep 2026 - was a
# hardcoded dict here, mirrored by a second hardcoded copy in
# frontend/src/tickets/ticketMeta.js that the two had to be kept in step by
# hand). The server is authoritative and there is no override path at all
# (Sep 17 2026 - there used to be one, via the drawer's own DateField editor):
# create_ticket always computes its own value, never trusting body.sla_due_on,
# and update_ticket recomputes it whenever priority changes to a new value,
# full stop. See main.py's startup backfill for tickets that predate this
# column ever being populated. ──

def _sla_due_from_priority(db: Session, created_at_iso: str, priority: str) -> str:
    """created_at + the priority's target hours, as the YYYY-MM-DD UTC date
    kept in sla_due_on for back-compat. The real deadline is the datetime
    sla_due_at (Honest SLA, Oct 2026) - ticket_sla.start / recompute set both;
    nothing compares sla_due_on as the deadline any more."""
    try:
        start = datetime.fromisoformat((created_at_iso or now_iso()).replace("Z", "+00:00"))
    except ValueError:
        start = datetime.fromisoformat(now_iso())
    hours = ticket_taxonomy.sla_hours(db, priority)
    return (start + timedelta(hours=hours)).date().isoformat()


def _has_desk_grant(user: dict, db: Session) -> bool:
    """Whether this caller may see the desk side - an agent or supervisor
    (ticket_roles.can_work_queue). The dependency form raises; this is the
    boolean the scoped endpoints branch on. Kept under its old name for the
    call sites that read internal notes through _sees_internal.

    External (B2B guest) users are NEVER desk agents, whatever their grant
    level says - ticket_role answers "requester" for them."""
    return ticket_roles.can_work_queue(user, db)


def _require_ticket_participant(db: Session, user: dict, t) -> None:
    """A ticket's own requester/watchers/assignee may read and comment on it
    without any module grant - it is their support request. So may whoever
    filed it for someone else, and the person it is waiting on for approval
    (_ticket_readers). Everyone else needs the desk grant."""
    # A confidential (Ask HR) ticket: its own people and HR for its company
    # only - the desk grant does not open it, and its existence does not leak
    # (404, like the company wall). ticket_confidential.py. Asked BEFORE the
    # wall: an HR contact may work at another company than the one they serve.
    if ticket_confidential.is_confidential(t):
        if not ticket_confidential.may_read(db, user, t):
            raise HTTPException(404, "Ticket not found")
        return
    ticket_roles.assert_company(getattr(t, "company_id", "") or "", user, db)
    if _has_desk_grant(user, db):
        return
    if (user.get("email") or "").lower() in _ticket_readers(t):
        return
    raise HTTPException(403, "You don't have access to this ticket")


def _ticket_readers(t) -> set:
    """Who may open a ticket without the desk grant: its participants
    (requester, assignee, watchers), whoever FILED it - a ticket raised on a
    colleague's behalf shows under the filer's Support > Following, so it
    must open for them even after they leave the collaborators - and the
    named approver while their decision is pending (they could not see what
    they were asked to approve). Not who is NOTIFIED - that stays
    _ticket_participants."""
    people = _ticket_participants(t)
    creator = (t.created_by_email or "").strip().lower()
    if creator:
        people.add(creator)
    approver = (t.approver_email or "").strip().lower()
    if approver and (t.approval_status or "none") == "pending":
        people.add(approver)
    return people


def active_person(db: Session, email: str) -> bool:
    """On the curated Nexus People list: a record, not offboarded, not
    deleted. The one check for a person named in a ticket payload (an
    assignee at intake, a walkthrough line's assignee, an approver)."""
    email = (email or "").strip().lower()
    if not email:
        return False
    emp = (db.query(models.NexusEmployee)
           .filter(func.lower(models.NexusEmployee.work_email) == email).first())
    return (emp is not None and (emp.status or "") != "offboarded"
            and not (getattr(emp, "deleted_at", "") or ""))


def _internal_person(db: Session, email: str) -> bool:
    """active_person, and a member of staff - not a guest or external
    identity (an approver signs off for the company)."""
    if not active_person(db, email):
        return False
    emp = (db.query(models.NexusEmployee)
           .filter(func.lower(models.NexusEmployee.work_email) == (email or "").strip().lower()).first())
    return (emp.identity_type or "") not in ("guest", "external")


def require_collaborators(db: Session, added, on_already=()) -> None:
    """Refuse a collaborator who is nobody to put on a ticket (12/16/2026).
    A collaborator opens the ticket, replies and is told about it, and the
    field saved whatever address it was sent - the picker offers staff only,
    so it took a hand-made request, but then any address worked: an outside
    one, a person who left, a guest. `added`: the names a save or a new
    ticket brings; `on_already`: people it need not ask about - whoever is
    on the ticket now (an old address still saves, and can be taken off)
    and the caller (following a ticket you may edit asks nothing). Everyone
    else is a member of staff on the Nexus People list - the same test a
    mention passes (_mention_reaches)."""
    known = {(e or "").strip().lower() for e in on_already}
    for e in added or []:
        e = (e or "").strip().lower() if isinstance(e, str) else ""
        if e and e not in known and not _internal_person(db, e):
            raise HTTPException(400, "A collaborator must be someone on the Nexus People list.")


def _nz(v):
    return v if v not in ("", None) else None


# Saved ticket views reuse the task saved-view table (scope='ticket'). The body
# model is defined here rather than imported so this router has no dependency on
# the task module.
class SavedViewBody(BaseModel):
    id: Optional[str] = None           # accepted for old clients, never used - ids are the server's
    name: str
    filters: Optional[Any] = None
    view: Optional[str] = None
    sort: Optional[Any] = None
    group: Optional[str] = None


def saved_view_to_dict(s: models.TaskSavedView) -> dict:
    return {"id": s.id, "name": s.name, "ownerEmail": s.owner_email or "",
            "scope": s.scope or "task", "filters": s.filters or {},
            "createdAt": s.created_at or ""}


# ── Saved TICKET views (same table, scope='ticket'; filters hold the ticket
#    filter set: {scope,status,priority,type,component,serviceArea,sla,search,
#    groupBy,view}) - a free-form JSON blob, so a new filter needs no migration ──
@router.get("/task-ticket-views", dependencies=[Depends(require_ticket_desk)])
def list_ticket_views(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    rows = (db.query(models.TaskSavedView)
            .filter(models.TaskSavedView.owner_email == user["email"].lower(),
                    models.TaskSavedView.scope == "ticket").all())
    return [saved_view_to_dict(s) for s in rows]


@router.post("/task-ticket-views", status_code=201, dependencies=[Depends(require_ticket_desk)])
def create_ticket_view(body: SavedViewBody, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    s = models.TaskSavedView(id=gen_id(), owner_email=user["email"].lower(), name=body.name,
                             view=body.view or "list", filters=body.filters or {}, sort=body.sort or {},
                             group=body.group or "none", scope="ticket", created_at=now_iso())
    db.add(s)
    db.commit()
    db.refresh(s)
    return saved_view_to_dict(s)


@router.delete("/task-ticket-views/{view_id}", status_code=204, dependencies=[Depends(require_ticket_desk)])
def delete_ticket_view(view_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    # A saved view is its owner's. This used to delete any row by id - any
    # desk agent could remove a colleague's views, or a TASK saved view (same
    # table) - so it is now confined to the caller's own ticket views. Someone
    # else's view, or one that is not a ticket view, reads as not found.
    v = (db.query(models.TaskSavedView)
         .filter(models.TaskSavedView.id == view_id,
                 models.TaskSavedView.owner_email == (user.get("email") or "").lower(),
                 models.TaskSavedView.scope == "ticket").first())
    if not v:
        raise HTTPException(404, "Saved view not found")
    db.delete(v)
    db.commit()



# ── Tickets ──────────────────────────────────────────────────────────────────
def ticket_to_dict(t: models.TaskTicket) -> dict:
    return {"id": t.id, "code": t.code or "", "subject": t.subject, "description": t.description or "",
            "type": t.type or "request",
            "status": t.status if (t.status and t.status != "new") else "open", "priority": t.priority or "medium",
            "requesterId": _nz(t.requester_email), "assigneeId": _nz(t.assignee_email),
            "createdById": _nz(t.created_by_email),
            "assignedById": _nz(t.assigned_by_email),
            "departmentId": _nz(t.department_id), "companyId": _nz(t.company_id), "hrDepartmentId": _nz(t.hr_department_id),
            "linkedTaskId": _nz(t.linked_task_id),
            "tags": t.tags or [], "images": t.images or [], "watcherIds": t.watcher_emails or [],
            "resolution": _nz(t.resolution),
            "customFieldValues": t.custom_field_values if isinstance(t.custom_field_values, dict) else {},
            "typeFields": t.type_fields if isinstance(t.type_fields, dict) else {},
            "links": t.links if isinstance(t.links, list) else [],
            "taskIds": t.task_ids if isinstance(t.task_ids, list) else [],
            "component": _nz(t.component),
            "application": _nz(t.application), "serviceArea": _nz(t.service_area),
            "csatRating": t.csat_rating or 0, "csatComment": _nz(t.csat_comment),
            "approvalStatus": t.approval_status or "none", "approverId": _nz(t.approver_email),
            "approvalNote": _nz(t.approval_note), "approvalDecidedAt": _nz(t.approval_decided_at),
            "slaDueOn": _nz(t.sla_due_on), "resolvedAt": _nz(t.resolved_at),
            # Honest SLA (Oct 2026, ticket_sla.py): datetimes, the pause and
            # the first response. slaDueOn above is the old date, kept for
            # rows (and readers) that predate these.
            "slaDueAt": _nz(t.sla_due_at), "firstResponseDueAt": _nz(t.first_response_due_at),
            "firstResponseAt": _nz(t.first_response_at),
            "slaPaused": bool(t.sla_paused_at), "slaPausedAt": _nz(t.sla_paused_at),
            "slaPausedMin": int(t.sla_paused_min or 0),
            "lastCommentAt": _nz(t.last_comment_at),
            "requesterUpdateAt": _nz(t.requester_update_at), "requesterSeenAt": _nz(t.requester_seen_at),
            "resolutionNote": _nz(t.resolution_note),
            # Property Tickets (Oct 2026) - see property_links.py.
            "propertyAssetId": _nz(t.property_asset_id), "propertyName": _nz(t.property_name),
            "batchId": _nz(t.batch_id),
            # What the work cost is the desk's and the assignee's (Neil,
            # 12/06/2026: "Maintenance cost should not be on the ticket for
            # all"): blank here and filled by _desk_side for someone who
            # _sees_cost, so a dict built anywhere else never carries it.
            "maintenanceVendor": _nz(t.maintenance_vendor), "maintenanceCost": None,
            "maintenanceVendorId": _nz(t.maintenance_vendor_id),
            "propertyLocked": bool(t.property_locked), "parentTicketId": _nz(t.parent_ticket_id),
            "serviceId": _nz(t.service_id),
            "propertyUnit": _nz(getattr(t, "property_unit", "")),
            # How it arrived (Oct 2026): "email" = raised by email (ticket_inbound.py).
            "source": _nz(getattr(t, "source", "")),
            # Confidential desk (Oct 27 2026): "hr" = an Ask HR request.
            "confidentialDesk": _nz(getattr(t, "confidential_desk", "")),
            # Preventive maintenance (11/03/2026, maintenance_services.py):
            # the day a preventive ticket is due, and the equipment it is about.
            "pmDueOn": _nz(getattr(t, "pm_due_on", "")),
            "equipmentAssetId": _nz(getattr(t, "equipment_asset_id", "")),
            # Follow-up day (12/05/2026, ticket_followup.py): when a parked
            # ticket comes back as its assignee's move, and whether it has.
            "followUpAt": getattr(t, "follow_up_at", "") or "",
            "followUpDue": ticket_followup.due(t),
            # Hand-off note: desk-side words, like an internal note - blank
            # here and filled only for a viewer who reads internal notes
            # (_desk_side), so a dict built anywhere else never carries it.
            "handoffNote": "", "handoffById": "", "handoffAt": "",
            "createdAt": t.created_at or "", "modifiedAt": t.modified_at or ""}


def _desk_side(t: models.TaskTicket, d: dict, sees_internal: bool, sees_cost: bool = False) -> dict:
    """The hand-off note (what the last person told the next assignee), only
    for a viewer who may read the ticket's internal notes (_sees_internal),
    and the maintenance cost, only for one who _sees_cost."""
    if sees_internal and (getattr(t, "handoff_note", "") or ""):
        d["handoffNote"] = t.handoff_note or ""
        d["handoffById"] = (getattr(t, "handoff_by_email", "") or "").lower()
        d["handoffAt"] = getattr(t, "handoff_at", "") or ""
    if sees_cost:
        d["maintenanceCost"] = _nz(t.maintenance_cost)
    return d


def _sees_cost(t: models.TaskTicket, user: dict, sees_internal: bool) -> bool:
    """Who reads what the work cost (Neil, 12/06/2026: "Maintenance cost
    should not be on the ticket for all"): whoever reads the ticket's
    internal notes (the desk) and its assignee, who keys it in on Resolve.
    Never its requester, a watcher, a pending approver or an outside guest.
    Asset Management has its own rule (property_tickets: the desk and the
    asset's managers) and the vendor's Work tab its own (vendor_book)."""
    if sees_internal:
        return True
    email = (user.get("email") or "").strip().lower()
    return bool(email) and email == (t.assignee_email or "").strip().lower()


def _dict_for(db: Session, t: models.TaskTicket, user: dict) -> dict:
    """ticket_to_dict with the caller's desk side - for a route that hands one
    ticket back outside the list and the PATCH reply."""
    sees = _sees_internal(db, t, user, _has_desk_grant(user, db))
    return _desk_side(t, ticket_to_dict(t), sees, _sees_cost(t, user, sees))


# ── Latest comment (the list's last column - Neil, Oct 1 2026) ───────────────
# The most recent reply on each ticket, so the queue can be read without
# opening every row. ONE query for the whole list, never one per ticket: the
# newest created_at per ticket in a grouped subquery, joined back for the row.
# Joined to task_tickets because the comment table is shared with tasks.
#
# Internal notes never leave the desk. `internal_ok=False` drops them BEFORE
# the "newest" is picked (so a public reply older than an internal note still
# shows, rather than nothing); list_tickets only asks for internal ones for a
# caller who would see them in the drawer too (same rule as
# list_ticket_comments) - a requester always gets the public thread only.
_LATEST_IN_MAX = 1000   # past this many ids an IN list costs more than the join


# ── Who last opened it (12/05/2026 - "Nothing Is Missed") ────────────────────
# task_ticket_seen: one row per ticket and person, stamped by POST
# /task-tickets/{id}/seen. Every dict the list (and a save's reply) hands back
# carries the CALLER's own `seenAt` ("" = never opened) - never anyone else's.
def _seen_map(db: Session, email: str, ticket_ids: list | None = None) -> dict:
    """{ticket id: seen_at} for one person - ONE query for a whole list.
    `ticket_ids` None (or more than an IN list should carry) = every ticket
    they ever opened; the caller reads only the ids it returns."""
    email = (email or "").strip().lower()
    if not email or (ticket_ids is not None and not ticket_ids):
        return {}
    S = models.TaskTicketSeen
    q = db.query(S.ticket_id, S.seen_at).filter(S.email == email)
    if ticket_ids is not None and len(ticket_ids) <= _LATEST_IN_MAX:
        q = q.filter(S.ticket_id.in_(list(ticket_ids)))
    return {tid: at or "" for tid, at in q.all()}


def _latest_comments(db: Session, internal_ok: bool, ticket_id: str | None = None,
                     ticket_ids: list | None = None) -> dict:
    """`ticket_ids`: only these tickets (a scoped list) - not the latest reply
    on every ticket in the database."""
    C = models.TaskComment
    if ticket_ids is not None and not ticket_ids:
        return {}
    ids = list(ticket_ids) if ticket_ids is not None and len(ticket_ids) <= _LATEST_IN_MAX else None

    def _scoped(q):
        if not internal_ok:
            q = q.filter((C.internal.is_(False)) | (C.internal.is_(None)))
        if ticket_id is not None:
            q = q.filter(C.task_id == ticket_id)
        if ids is not None:
            q = q.filter(C.task_id.in_(ids))
        return q

    # Confidential tickets included: every caller hands in tickets it already
    # scoped (or reads only the ones it returns - list_tickets).
    newest = _scoped(db.query(C.task_id.label("tid"), func.max(C.created_at).label("mx"))
                     .join(models.TaskTicket, models.TaskTicket.id == C.task_id)
                     ).group_by(C.task_id).subquery()
    rows = ticket_confidential.include(
        _scoped(db.query(C.task_id, C.author_email, C.body, C.created_at, C.internal)
                .join(newest, (C.task_id == newest.c.tid) & (C.created_at == newest.c.mx)))).all()
    # A ticket sharing a task's id has the task's thread - never shown as its own.
    clash = ticket_notify.clashing_ids(db, ids if ids is not None else ([ticket_id] if ticket_id else None))
    out: dict = {}
    for tid, author, body, created, internal in rows:
        if tid in out or tid in clash:   # two replies in the same instant - either is "the latest"
            continue
        out[tid] = {"authorId": _nz((author or "").lower()), "preview": _comment_preview(body or "", 160),
                    "createdAt": created or "", "internal": bool(internal)}
    return out


def _sees_internal(db: Session, t: models.TaskTicket, user: dict, desk: bool) -> bool:
    """list_ticket_comments' rule, per ticket: the desk sees internal notes,
    except on a ticket they raised themselves (unless they work it or are a
    manager)."""
    if ticket_confidential.is_confidential(t):
        # HR's own notes: whoever works it (the assignee, HR for the company),
        # never its requester - whatever desk role anyone holds.
        email = (user.get("email") or "").lower()
        return (email != (t.requester_email or "").lower()
                and ticket_confidential.may_work(db, user, t))
    if not desk:
        return False
    email = (user.get("email") or "").lower()
    return (email != (t.requester_email or "").lower()
            or email == (t.assignee_email or "").lower()
            or _ticket_privileged(db, t, user))


def _would_see_internal(db: Session, t: models.TaskTicket, email: str) -> bool:
    """_sees_internal for someone who is not the caller (a bell recipient, an
    @mentioned colleague) - built from their stored role and identity the
    same way get_current_user builds a signed-in user."""
    import auth
    email = (email or "").strip().lower()
    if not email:
        return False
    rec = auth._external_record(email) or {}
    who = {"email": email, "level": auth.level_for(email, db), "external": bool(rec.get("external"))}
    return _sees_internal(db, t, who, _has_desk_grant(who, db))


def _is_internal_activity(detail) -> bool:
    """True for an activity row logged from an internal note - its detail is
    the JSON {"internal": true, ...} that _record_ticket_comment writes. A
    plain-text detail (every other row, and comments logged before the JSON
    detail existed) is not internal."""
    if not isinstance(detail, str) or not detail.lstrip().startswith("{"):
        return False
    try:
        parsed = json.loads(detail)
    except (ValueError, TypeError):
        return False
    return isinstance(parsed, dict) and parsed.get("internal") is True


def _with_latest_comment(db: Session, t: models.TaskTicket, user: dict, d: dict) -> dict:
    """One ticket's dict with its latestComment - for update_ticket's reply,
    which replaces the row in the list (it would otherwise blank the column)."""
    internal_ok = _sees_internal(db, t, user, _has_desk_grant(user, db))
    d["latestComment"] = _latest_comments(db, internal_ok, ticket_id=t.id).get(t.id)
    if not internal_ok:
        _public_last_comment(d)
    # The Needs Reply flag the list carries (list_tickets), from the PUBLIC
    # thread: this dict replaces the row in the browser's list, and a row
    # without the flag would fall back on latestComment - the internal-
    # inclusive one for the desk, which an internal note would then "answer".
    public_latest = d["latestComment"] if not internal_ok else _latest_comments(db, False, ticket_id=t.id).get(t.id)
    d["needsReply"] = _needs_reply(t, public_latest)
    d["seenAt"] = _seen_map(db, user.get("email"), [t.id]).get(t.id, "")
    _desk_side(t, d, internal_ok, _sees_cost(t, user, internal_ok))
    return _for_viewer(db, t, user, d)


def _public_last_comment(d: dict) -> None:
    """An internal note stamps last_comment_at (the desk's "nobody has said
    anything" clock), so for someone who may not read internal notes the
    field is the time of the newest reply they CAN see - the dict's own
    latestComment, already the public one for them - never a note's time."""
    d["lastCommentAt"] = (d.get("latestComment") or {}).get("createdAt") or ""


def _for_viewer(db: Session, t: models.TaskTicket, user: dict, d: dict) -> dict:
    """The caller's own rights on an Ask HR ticket, which no role in the
    browser can work out (HR for that company, or its assignee): `hrCanWork`
    lets the drawer offer the working controls. UI only - every write is
    checked again (ticket_confidential.may_work)."""
    if ticket_confidential.is_confidential(t):
        d["hrCanWork"] = ticket_confidential.may_work(db, user, t)
    return d


# ── Approval workflow rules ──────────────────────────────────────────────────
# Which types are gated is an admin switch per type (Sep 2026) - the
# `requiresApproval` flag in the ticket taxonomy config, read through
# ticket_taxonomy.requires_approval(). It used to be a hardcoded set here; the
# defaults (ticket_taxonomy.DEFAULT_APPROVAL_TYPES) are exactly that old set,
# so nothing changed on deploy. Everything not gated goes straight to the
# fulfillment queue.
#
# The switch is consulted ONLY where the gate is decided - create_ticket, and
# update_ticket when a ticket is re-typed. The decision lands on the ticket as
# approval_status, and everything downstream (request_approval,
# decide_approval, the assignment block, the "To Route" / "To Approve" queues,
# ticket_notify, the daily briefing) keys off that stored status, never off
# the type. So flipping the switch affects new tickets only: one already
# waiting for approval stays pending, one already approved/rejected keeps its
# decision, and one that was never gated stays ungated.

# Legacy: tickets raised before the IT Admin flow captured an approver in a
# per-type intake field. Nothing writes or reads these now - the fields are
# retired (ticketMeta.intakeFields) and an IT Admin names the approver instead.
# Kept only so the historical values on old tickets stay identifiable.
APPROVER_FIELD_BY_TYPE = {
    "service_request": "approver",
    "change_request":  "approver",
    "access_request":  "managerApproval",
}


def _type_label(type_: str) -> str:
    """"access_request" -> "Access Request", for activity-log copy."""
    return (type_ or "").replace("_", " ").title() or "-"


# ── Audit snapshot ───────────────────────────────────────────────────────────
# The "created" activity entry's `detail` holds a JSON snapshot of exactly what
# was submitted, instead of a plain "created this ticket" line - Pranshu, Sept 8
# 2026: once a requester's mistake gets corrected by whoever picks the ticket
# up, there is otherwise no record of what the ORIGINAL submission actually
# said. Kept as raw values, not pre-formatted text - the frontend already owns
# every label lookup this needs (type/priority names, department/company
# names, per-field question labels) and re-derives them the same way the
# Overview tab does, so the two can never drift onto different wording. A row
# logged before this change just has the old plain-text detail; the frontend
# falls back to showing that verbatim when it isn't valid JSON.
def _ticket_snapshot(t: "models.TaskTicket") -> dict:
    return {
        "subject": t.subject or "", "description": t.description or "",
        "type": t.type or "", "priority": t.priority or "",
        "application": t.application or "", "serviceArea": t.service_area or "",
        "hrDepartmentId": t.hr_department_id or "", "companyId": t.company_id or "",
        "typeFields": t.type_fields or {},
    }


def _sla_breached(t: "models.TaskTicket") -> bool:
    """Mirrors slaState() in ticketMeta.js: the clock is running (not paused
    waiting on the requester, not resolved/closed) and now is past
    sla_due_at - to the minute (Honest SLA, Oct 2026). A row with no
    datetime yet falls back to its old due DATE."""
    return ticket_sla.breached(t)


def _fmt_audit_value(v: Any) -> str:
    """Stringifies a field-change value for the activity log - lists/dicts
    (multiselect, checklist answers) get a compact readable form rather than
    Python's repr, and everything is capped so one huge free-text answer can't
    dwarf the rest of the feed."""
    if v is None or v == "":
        return "(blank)"
    if isinstance(v, list):
        s = ", ".join(str(x) for x in v) if v else "(blank)"
    elif isinstance(v, dict):
        s = ", ".join(f"{k}: {x}" for k, x in v.items()) if v else "(blank)"
    else:
        s = str(v)
    return s if len(s) <= 140 else s[:137] + "…"


_HTML_TAG_RE = re.compile(r"<[^>]+>")


def _comment_preview(body: str, limit: int = 140) -> str:
    """Plain-text teaser of a rich-text comment body for the activity feed -
    tags stripped, entities unescaped, collapsed to one line, capped the same
    way _fmt_audit_value caps a field-change value. Without this the activity
    row just said "commented" with no way to tell what was said short of
    opening the Conversation tab separately (Pranshu, Sept 8 2026)."""
    text = re.sub(r"\s+", " ", html_lib.unescape(_HTML_TAG_RE.sub(" ", body or ""))).strip()
    if not text:
        return "(no text)"
    return text if len(text) <= limit else text[:limit - 1] + "…"


def service_area_for(db: Session, application: str) -> str:
    """The service area a ticket about `application` belongs to.

    Looked up on the External Links directory (the rebuilt start.greensglobal
    .com), which is where an admin classifies an app - once, on the same screen
    where the app is added. Matched on the link NAME because that is what the
    ticket stores; a name that matches nothing (including the intake form's
    "Other / not listed") is General, never blank, so every ticket is
    reportable and none of them fall out of a service-area breakdown.

    Blank application -> blank area: a ticket that never named an app has no
    area to speak of, and "general" would claim it had been categorised.
    """
    name = (application or "").strip()
    if not name:
        return ""
    # The curated "What do you need help with?" topics (ticket_taxonomy
    # helpTopics) carry their own area - Plumbing is Buildings & Maintenance
    # whether or not anything in External Links is called that.
    topic_area = ticket_taxonomy.topic_area(db, name)
    if topic_area:
        return topic_area
    row = (db.query(models.ExternalLink.service_area)
           .filter(func.lower(models.ExternalLink.name) == name.lower())
           .first())
    return (row[0] or "general") if row else "general"


def _it_admins(db: Session, company_id: str | None = None) -> list:
    """The service desk - who new tickets are announced to.

    Chosen in Ticket -> Manage (ticket_agents). Multi-company desks (Aug 2026):
    pass a ticket's `company_id` to scope to that company's roster (falling
    back to the flat list, then administrators - see ticket_agents). Without
    one, "irrespective of departments" still holds within whichever roster
    applies: one desk per company sees everything that comes in for it,
    decides what needs approval, and hands the work out."""
    return [e for e in (ticket_agents(db, company_id=company_id) or []) if e]


def _on_desk(db: Session, user: dict) -> bool:
    """Is this person actually ON the service desk roster - any company's?

    Membership, nothing else - an administrator who was not picked in Manage is
    not on the desk. This is what decides whether the desk QUEUES are somebody's
    work, and it has to agree with who gets the bells: an off-desk admin who
    stops being notified about new tickets must also stop being shown a queue
    telling them to assign those tickets.

    Deliberately the UNION across every company's roster (all_agents), not one
    company's: this check has no single ticket to scope to, and queues are not
    filtered by company - a Greens India agent still needs the desk queues
    visible to reach the India tickets in them, even though per-ticket EMAIL
    routing (ticket_agents with a company_id) would not page them for a
    Greens US ticket."""
    email = (user.get("email") or "").strip().lower()
    return email in {e.lower() for e in all_agents(db)}


def _is_agent(db: Session, user: dict) -> bool:
    """May this person ACT on the desk - route a ticket for approval?

    On the roster, OR an administrator. Administrators are kept in deliberately:
    they are the people who edit the roster, and a desk configured with a typo
    (or staffed by someone who has since left) must not lock the ticket system
    away from the only people who can fix it.

    Deliberately NOT the same question as _on_desk. Permission is "may you step
    in", membership is "is this your queue" - using one boolean for both put the
    desk queues back in front of every administrator the moment a roster was
    configured, which is the opposite of what configuring one is for."""
    if user.get("level", 1) >= 4:                       # administrator/owner
        return True
    return _on_desk(db, user)


def _notify_triage(db: Session, t: models.TaskTicket, actor: str,
                   title: str = "New Ticket to Assign") -> None:
    """Tell the IT Admin pool an unassigned ticket is waiting to be handed out.

    Called at creation for tickets needing no approval, and again once an
    approval is granted - without this an unassigned ticket notifies nobody who
    can act on it and simply sits."""
    if t.assignee_email:
        return
    tk_action = {"view": "tickets", "label": "View Ticket"}
    # A confidential (Ask HR) ticket waits for HR, not the service desk.
    pool = (ticket_confidential.hr_audience(db, t) if ticket_confidential.is_confidential(t)
            else _it_admins(db, t.company_id))
    for em in dict.fromkeys(e.lower() for e in pool):
        if em == actor:
            continue   # they raised/approved it themselves; they can already see it
        task_notify(db, kind="ticket_needs_assignment", for_email=em,
                    title=title, body=f"{ticket_no(t.code)} · {t.subject}", ticket_id=t.id, nexus_action=tk_action)


class TicketBody(BaseModel):
    id: Optional[str] = None
    code: Optional[str] = None
    subject: str
    description: Optional[str] = ""
    type: Optional[str] = "request"
    status: Optional[str] = "open"
    priority: Optional[str] = "medium"
    requester_email: Optional[str] = ""
    assignee_email: Optional[str] = ""
    department_id: Optional[str] = ""
    company_id: Optional[str] = ""
    hr_department_id: Optional[str] = ""
    linked_task_id: Optional[str] = ""
    tags: Optional[list] = None
    images: Optional[list] = None
    watcher_emails: Optional[list] = None
    resolution: Optional[str] = ""
    custom_field_values: Optional[dict] = None
    type_fields: Optional[dict] = None
    component: Optional[str] = ""
    # What the ticket is about. `service_area` is NOT accepted here - it is
    # derived from this application server-side, so a client cannot file a
    # ticket into a category its application does not belong to.
    application: Optional[str] = ""
    # Accepted for backward compatibility but ignored - see create_ticket,
    # which always derives it from priority server-side now.
    sla_due_on: Optional[str] = ""
    # Convert to Ticket (Neil, 10/05): the task this ticket was raised from.
    # The ticket links back to it and takes its files; the task gets a note
    # pointing at the ticket, and is closed when close_source_task is set.
    from_task_id: Optional[str] = ""
    close_source_task: Optional[bool] = False
    # Property Tickets (Neil, 10/05): the Asset Management property this is
    # about. Validated by property_links.require_linkable; the name is
    # snapshotted server-side, never taken from the client.
    property_asset_id: Optional[str] = ""
    # Raised from the property itself in Asset Management: the property is
    # then fixed for the ticket's life (Pranshu, 10/06). Only ever restricts.
    property_locked: Optional[bool] = False
    # The unit (or "Common Area") - ticket_property_link.clean_unit.
    property_unit: Optional[str] = ""
    # "None / Other" picked on purpose (Neil, Oct 28 2026): a maintenance
    # ticket must name its property, or say it is not at one of ours.
    property_none: Optional[bool] = False
    # Equipment (items) the ticket is about - checked by ticket_items.check_items.
    item_ids: Optional[list] = None
    # Mark an Issue on the Map (Charmi, Oct 20 2026): the spot on the
    # property's site map - checked and stored by ticket_map_spot.py.
    map_spot: Optional[dict] = None
    # Scan to Request (11/03/2026): the vehicle / equipment asset at the
    # property this is about - checked by maintenance_services.check_equipment.
    equipment_asset_id: Optional[str] = ""


class TicketUpdate(BaseModel):
    # The follow-up day and the hand-off note arrive under the names the
    # payload uses (followUpAt / handoffNote); server code may pass the field
    # names as before.
    model_config = ConfigDict(populate_by_name=True)
    subject: Optional[str] = None
    description: Optional[str] = None
    type: Optional[str] = None
    status: Optional[str] = None
    priority: Optional[str] = None
    assignee_email: Optional[str] = None
    department_id: Optional[str] = None
    company_id: Optional[str] = None
    hr_department_id: Optional[str] = None
    linked_task_id: Optional[str] = None
    tags: Optional[list] = None
    images: Optional[list] = None
    watcher_emails: Optional[list] = None
    resolution: Optional[str] = None
    custom_field_values: Optional[dict] = None
    type_fields: Optional[dict] = None
    task_ids: Optional[list] = None
    component: Optional[str] = None
    # Re-picking the application on an existing ticket re-derives the service
    # area (see update_ticket); service_area is also settable on its own so the
    # desk can correct a mis-mapped app without changing what the ticket is about.
    application: Optional[str] = None
    service_area: Optional[str] = None
    csat_rating: Optional[int] = None
    csat_comment: Optional[str] = None
    # What was done - required whenever a ticket moves into Resolved/Closed
    # (see update_ticket).
    resolution_note: Optional[str] = None
    sla_due_on: Optional[str] = None
    resolved_at: Optional[str] = None
    # Not a ticket column - used only to build the "Reopened" notification's
    # "Reason" line and its activity-log entry, then discarded.
    reopen_reason: Optional[str] = None
    # A reply written in the drawer alongside the field edits. The drawer holds
    # every change until Done and sends them as ONE save (Pranshu, Oct 1: "till
    # the time I click on Done it should not update the ticket, nor post the
    # mail or message to the requester") - so the requester gets one email and
    # one Teams message for the whole visit, not one per field and a second one
    # for the reply. Not columns: recorded as a comment row, then discarded.
    comment: Optional[str] = None
    comment_internal: Optional[bool] = None
    # Property Tickets: re-point or unlink ("") the property, and the
    # maintenance record's vendor and cost (set at Resolve, editable after).
    property_asset_id: Optional[str] = None
    maintenance_vendor: Optional[str] = None
    maintenance_cost: Optional[str] = None
    # The vendor's Intacct VENDORID when it was picked from the books (One
    # Vendor, 12/05/2026). It only ever travels with maintenance_vendor.
    maintenance_vendor_id: Optional[str] = None
    property_unit: Optional[str] = None
    # Follow-up day (12/05/2026, ticket_followup.py): when a ticket parked in
    # Waiting for User / Waiting for Vendor / On Hold comes back as its
    # assignee's move. An ISO date (9:00 AM that day on the ticket company's
    # clock) or datetime; "" / null takes it off. Whoever may change the
    # status may set it.
    follow_up_at: Optional[str] = Field(default=None, alias="followUpAt")
    # Hand-off note: plain text for the next assignee, kept only when the same
    # save changes the assignee (update_ticket).
    handoff_note: Optional[str] = Field(default=None, alias="handoffNote")


def _next_ticket_code(db: Session) -> str:
    """The next ticket number, from the never-repeating counter in
    code_sequence.py.

    Was "one past the highest code on a ticket row" (and before that
    `count() + 1`): two tickets filed at the same moment both read the same
    highest and got the same number. The counter row is bumped atomically
    inside this transaction, so concurrent creates cannot share one, and a
    deleted ticket's number is never issued again."""
    return code_sequence.next_ticket_code(db)


# Codes now come from the never-repeating counter (code_sequence.py), whose
# atomic UPDATE needs no lock. This lock is kept for one job only: a Property
# Walkthrough re-checks its batch id under it, so a retried submit racing its
# own first attempt replays instead of filing the tickets twice. Held to the
# request's commit/rollback.
#   Postgres: a transaction-scoped advisory lock.
#   SQLite (local dev, tests): a deferred transaction reads BEFORE it holds
#   the write lock, so two creates can both read 000041. A zero-row UPDATE
#   makes this connection take SQLite's write lock now; a second writer then
#   waits (busy timeout) until this one commits, and only then reads max(code).
_TICKET_CODE_LOCK = 7310052


def _lock_ticket_codes(db: Session) -> None:
    dialect = db.get_bind().dialect.name
    if dialect == "postgresql":
        db.execute(text("SELECT pg_advisory_xact_lock(:k)"), {"k": _TICKET_CODE_LOCK})
    elif dialect == "sqlite":
        db.execute(text("UPDATE task_tickets SET code = code WHERE 1 = 0"))


def _intake_company(db: Session, user: dict, requested: str | None, requester_email: str) -> str:
    """The company a new ticket files under - moved out of create_ticket
    unchanged so a Property Walkthrough applies the identical rule.

    Company on intake (Sep 19, Pranshu: "End user don't have the ability to
    choose company but here it is showing the ticket is raised for GGcon
    company"). A desk-grant caller (raising on someone else's behalf, or an
    agent correcting it) keeps the existing unrestricted override. A plain
    requester's own choice is only honoured when an admin has actually
    turned the company field on AND picked that exact company to offer -
    otherwise (the setting is off, or off a stray/manipulated value) it
    silently falls back to their own People-record company. A requester with
    no company (most externals) files under the filer's, never under none."""
    company_id = (requested or "").strip()
    if company_id and not _has_desk_grant(user, db):
        cfg = ticket_taxonomy.company_field(db)
        if not (cfg.get("enabled") and company_id in (cfg.get("companyIds") or [])):
            company_id = ""
    return company_id or company_for(db, requester_email) or company_for(db, user.get("email") or "")


def _tell_asset_manager(db: Session, t: models.TaskTicket, manager: str, actor: str) -> None:
    """The property's asset manager hears about a new ticket at their property
    (Neil, 10/05: "it should be here for the asset manager to see"). This is
    their one "new ticket" bell - they are deliberately NOT made a watcher
    (every later status move would bell them; property_links rule 6) - and
    it opens the property's Open Tickets in Asset Management. No ticket_id on
    purpose: that would make the bell also fire nexus:open-ticket into the
    Tickets module (NotificationBell), which they may not even open."""
    m = (manager or "").strip().lower()
    if not m or m in ((actor or "").lower(), (t.requester_email or "").lower()):
        return
    task_notify(db, kind="ticket_property", for_email=m, title=f"New Ticket at {t.property_name}",
                body=f"{ticket_no(t.code)} · {t.subject}"[:500],
                nexus_action={"view": "property-asset", "sub": f"tickets:{t.property_asset_id}:{t.id}",
                              "label": "View Property"})


def _ticket_participants(t: models.TaskTicket) -> set:
    """Everyone who should hear about ticket activity: watchers + assignee +
    requester (all lower-cased, empties dropped)."""
    people = set(e.lower() for e in (t.watcher_emails or []) if e)
    for e in (t.assignee_email, t.requester_email):
        if e:
            people.add(e.lower())
    return people


# What a requester's bell names when a save changes these (update_ticket's
# audit kinds -> plain words).
_REQUESTER_FIELD_LABELS = (
    ("subject_changed", "title"), ("description_changed", "description"),
    ("department_changed", "department"), ("company_changed", "company"),
    ("application_changed", "application"), ("service_area_changed", "service area"),
    ("field_changed", "request details"), ("resolution_changed", "resolution"),
    ("resolution_note", "resolution"),
    ("property_changed", "property"),
)


def _and_list(words: list) -> str:
    """["title", "department"] -> "title and department"."""
    return words[0] if len(words) == 1 else ", ".join(words[:-1]) + " and " + words[-1]


def _tell_requester(db: Session, t: models.TaskTicket, actor_email: str, what: str) -> None:
    """One bell to the requester about a change someone else made (Oct 1:
    "any update on their tickets"). Their own changes never bell them."""
    requester = (t.requester_email or "").lower()
    if requester and requester != (actor_email or "").lower():
        task_notify(db, kind="ticket_updated", for_email=requester, title="Your Ticket Was Updated",
                    body=f"{ticket_no(t.code)} · {t.subject} - {what}"[:500], ticket_id=t.id,
                    nexus_action={"view": "tickets", "label": "View Ticket"})


def _notify_participants(db: Session, t: models.TaskTicket, actor_email: str, kind: str,
                         title: str, body: str, exclude: set | None = None):
    """Notify a ticket's participants (watchers/assignee/requester) except the actor
    and anyone in `exclude` (e.g. the requester, for internal notes)."""
    action = {"view": "tickets", "label": "View Ticket"}
    skip = {(actor_email or "").lower()} | {e.lower() for e in (exclude or set())}
    for email in _ticket_participants(t):
        if email in skip:
            continue
        task_notify(db, kind=kind, for_email=email, title=title, body=body, ticket_id=t.id, nexus_action=action)


def _deliver_teams_dm(row_id: str) -> None:
    """One delivery attempt for a queued ticket DM, run as a background task
    (after the response) on its own session. Failures stay queued for
    ticket_teams_post_loop's sweep."""
    from database import SessionLocal
    db = SessionLocal()
    try:
        row = db.query(models.TicketTeamsMessage).filter(models.TicketTeamsMessage.id == row_id).first()
        if row is not None and not row.sent:
            import teams_post
            teams_post.deliver_ticket_row(db, row)
    except Exception:
        pass   # queued; the sweep owns it now
    finally:
        db.close()


def _queue_requester_teams_dm(db: Session, t: models.TaskTicket, actor_email: str, *,
                              closed: bool = False,
                              comment: str = "") -> "models.TicketTeamsMessage | None":
    """Queue a Teams DM to the ticket's requester - same guaranteed-delivery
    queue TimeBod posts use (teams_post.py), posted AS the agent who made the
    change into a 1:1 chat Graph creates on first contact.

    Only three things are worth a Teams message (Neil, Oct 1 2026, after
    Ankush's requester got one every time he touched her ticket): the ticket
    was ASSIGNED (sent by the assignees - _queue_assignment_dms), a public REPLY from
    someone else (`comment` - the text itself, not "your ticket was
    updated"), or it was RESOLVED / CLOSED (`closed` - with the resolution
    note). Status moves, priority, field edits and opening the ticket send
    nothing. A save carrying several of them is ONE message
    (tmpl.requester_teams_dm_html), and nothing to say queues nothing.
    Skipped when the actor IS the requester (their own change needs no DM) or
    there's no requester on file (never happens in practice, but a queued row
    with an empty requester_email would just fail Graph forever).

    Returns the queued row (or None if skipped) so the caller can make the
    same inline delivery attempt the BOD/EOD queue makes in timeclock.py's
    /bod endpoint - without it, a DM only goes out on ticket_teams_post_loop's
    sweep, which skips rows younger than SWEEP_MIN_AGE_SEC and only runs every
    RETRY_EVERY_SEC (3 min) - a 2-5 minute delay on every ticket update
    instead of landing with the update (Pranshu, Sep 17 2026)."""
    requester = (t.requester_email or "").strip().lower()
    actor = (actor_email or "").strip().lower()
    if not requester or requester == actor:
        return None
    html = tmpl.requester_teams_dm_html(
        code=t.code, subject=t.subject, link=tmpl._ticket_url(app_url(), t.id, for_requester=True),
        actor_name=_name_of(db, actor),
        closed_status=t.status if (closed and t.status in ("resolved", "closed")) else "",
        resolution_note=t.resolution_note or "", comment=comment or "")
    if not html:
        return None
    row = models.TicketTeamsMessage(id=gen_id(), ticket_id=t.id, agent_email=actor,
                                     requester_email=requester, html=html, created_at=now_iso())
    db.add(row)
    return row


def _queue_assignment_dms(db: Session, t: models.TaskTicket, prev_assignee: str) -> list:
    """Assignment DMs come from the assignees, never from whoever clicked
    Assign (Neil, 10/14: "the administrator should not be involved in this
    at all"). First assignment: the assignee tells the requester it is being
    worked on. A -> B: A says it was reassigned to B, and B says it is theirs
    now. Nobody messages themselves."""
    requester = (t.requester_email or "").strip().lower()
    new, old = (t.assignee_email or "").strip().lower(), (prev_assignee or "").strip().lower()
    common = dict(code=t.code, subject=t.subject, link=tmpl._ticket_url(app_url(), t.id, for_requester=True))
    sends = [(new, tmpl.assignment_teams_dm_html(**common, reassigned=bool(old)))]
    if old and old != new:
        sends.insert(0, (old, tmpl.assignment_teams_dm_html(**common, handed_to=_name_of(db, new))))
    rows = []
    for sender, html in sends:
        if not requester or not sender or sender == requester:
            continue
        row = models.TicketTeamsMessage(id=gen_id(), ticket_id=t.id, agent_email=sender,
                                         requester_email=requester, html=html, created_at=now_iso())
        db.add(row)
        rows.append(row)
    return rows


class ListScope:
    """What the unscoped ticket list (GET /task-tickets without `mine`) lets
    this caller see - the ONE definition, shared with the Ticket Reports
    (ticket_reports.py) so a report can never show a ticket the list hides.

    `apply(q)` narrows any query over task_tickets in SQL: the company wall,
    and - off the desk - a loose participant match. `admits(row)` is the exact
    final guard (the watcher match in SQL is a LIKE on the JSON text, never
    the decision). A row only needs the columns _ticket_readers reads, so a
    column-only query works as well as full ORM rows."""

    def __init__(self, db: Session, user: dict):
        self.me = (user.get("email") or "").lower()
        # Company wall (Aug 2026): once armed, the desk queue is confined to the
        # caller's own companies - a ticket carries the requester's company_id, and a
        # Global Admin (scope None) still sees them all. Off = unchanged.
        self.company = ticket_roles.company_scope(user, db)
        self.desk = _has_desk_grant(user, db)
        self.db, self.user = db, user

    def _person_sql(self, *cols):
        T_ = models.TaskTicket
        conds = [func.lower(func.coalesce(c, "")) == self.me for c in cols]
        conds.append(func.lower(cast(T_.watcher_emails, String)).like(f'%"{self.me}"%'))
        return or_(*conds)

    def apply(self, q, *, people: bool = True):
        T_ = models.TaskTicket
        if self.company is not None:
            q = q.filter(func.coalesce(T_.company_id, "").in_(sorted(self.company)))
        # Without the desk grant the scope is forced, not requested: the unscoped
        # list IS the agent queue. Forced scope = exactly who may open a ticket
        # (_ticket_readers): a ticket filed for a colleague, or waiting on my
        # approval, opens from here too.
        if people and not self.desk:
            # ...or a confidential (Ask HR) ticket: only ever present when the
            # query opted in through confidential(), which already narrowed
            # those to the ones this caller reads as HR - and without that the
            # global hook removes them first.
            q = q.filter(or_(self._person_sql(T_.requester_email, T_.created_by_email, T_.assignee_email),
                             func.lower(func.coalesce(T_.approver_email, "")) == self.me,
                             func.coalesce(T_.confidential_desk, "") != ""))
        return q

    def admits(self, t) -> bool:
        if ticket_confidential.is_confidential(t):
            return ticket_confidential.may_read(self.db, self.user, t)
        return self.desk or self.me in _ticket_readers(t)

    def confidential(self, q):
        """`q` with the confidential (Ask HR) tickets this caller may read let
        through the global hook - their own, and their HR companies'. The
        ticket LIST only; reports and every other reader leave them out.
        admits() stays the exact final guard."""
        return ticket_confidential.include(q).filter(ticket_confidential.visible_filter(self.db, self.user))


@router.get("/task-tickets/search")
def search_tickets(q: str = "", limit: int = 6, header: bool = False,
                   user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Tickets whose subject or code holds `q`, for the [[ record link picker
    (Neil, 11/07/2026). Exactly who sees what in the list above: the company
    wall, the confidential rule, and for a caller off the desk only the
    tickets they are part of (ListScope) - so a search never names a ticket
    the caller could not open.

    `header=true` is the header search (11/13/2026): the same ListScope, so
    it finds what the list shows this caller and nothing else, with three
    differences. The caller's OWN Ask HR tickets are found - the ones they
    raised or filed, as Support lists them; never HR's reading of someone
    else's. A typed number ("#41", "41") matches the ticket's code. And rows
    are ranked the search's way - that number exactly, then a subject that
    starts with the words, then alphabetical - each saying where it opens
    for this caller (`view`: the desk, or Support)."""
    term = (q or "").strip().lower()
    if len(term) < 2:
        return {"tickets": []}
    limit = max(1, min(int(limit or 6), 20))
    T_ = models.TaskTicket
    scope = ListScope(db, user)
    # Never a confidential (Ask HR) ticket, even for HR: a link copies the
    # subject into a task, note or board other people read (the global hook
    # leaves them out of this query; is_confidential below is the backstop).
    qy = scope.apply(db.query(T_), people=False)
    if header:
        # The list's own opt-in (the ones this caller may read); _own_ask_hr
        # below keeps only the caller's own - nothing HR reads by role.
        qy = scope.confidential(qy)
    if not scope.desk:
        qy = scope.apply(qy)
    like = f"%{term}%"
    conds = [func.lower(T_.subject).like(like), func.lower(func.coalesce(T_.code, "")).like(like)]
    number = term.lstrip("#").strip() if header else ""
    if number and number != term:
        conds.append(func.coalesce(T_.code, "").like(f"%{number}%"))
    qy = qy.filter(or_(*conds))
    if not header:
        rows = []
        for t in qy.order_by(T_.created_at.desc()).limit(200).all():
            if scope.admits(t) and not ticket_confidential.is_confidential(t) and term in f"{(t.subject or '').lower()} {(t.code or '').lower()}":
                rows.append(t)
            if len(rows) >= limit:
                break
        return {"tickets": [{"id": t.id, "code": t.code or "", "subject": t.subject or "", "status": t.status or ""}
                            for t in rows]}

    def _own_ask_hr(t) -> bool:
        return scope.me in ((t.requester_email or "").strip().lower(), (t.created_by_email or "").strip().lower())

    def _exact(t) -> bool:
        return number.isdigit() and (t.code or "").lstrip("0") == number.lstrip("0")

    def _rank(t) -> tuple:
        subject = (t.subject or "").lower()
        return (0 if _exact(t) else 1 if subject.startswith(term) else 2, subject, t.code or "")

    hits = []
    for t in qy.order_by(T_.created_at.desc()).limit(500).all():
        if not scope.admits(t):
            continue
        if ticket_confidential.is_confidential(t) and not _own_ask_hr(t):
            continue
        if term in (t.subject or "").lower() or term in (t.code or "").lower() or (number and number in (t.code or "")):
            hits.append(t)
    hits.sort(key=_rank)
    return {"tickets": [{"id": t.id, "code": t.code or "", "subject": t.subject or "", "status": t.status or "",
                         "exact": _exact(t),
                         # An Ask HR ticket (the caller's own): the search opens
                         # it and keeps no copy of its subject (Favorites, Recent).
                         "confidential": ticket_confidential.is_confidential(t),
                         # Where it opens (my_work's rule): the desk for an agent,
                         # Support for everyone else - and for an Ask HR ticket,
                         # which is the requester's own (MyHR opens it there too).
                         "view": "tickets" if scope.desk and not ticket_confidential.is_confidential(t) else "support"}
                        for t in hits[:limit]]}


@router.get("/task-tickets")
def list_tickets(mine: bool = False, user: dict = Depends(get_current_user),
                 db: Session = Depends(get_db)):
    """`mine=true` is the Support page's list: the tickets THIS person is
    part of - raised for them, raised BY them for someone else, or that they
    watch. The page sorts them itself (Neil, Oct 12 2026): only a ticket FOR
    the person is under Open Tickets; one they filed for a colleague or were
    added to sits under "Tickets I'm Following". (Pranshu, Sep 10 2026, had a
    watched ticket showing under "My Open Tickets" and called it a scoping
    gap - the Following tab is what keeps that true while still letting the
    person reach what they follow.)

    Without `mine`, an employee who lacks the desk grant still gets scoped
    automatically rather than seeing the whole company's queue - but a little
    more generously, raised OR watching, so they can still reach a ticket
    they're only mentioned on from wherever their own Tickets/Tasks context
    surfaces it.

    Scoped server-side rather than filtered in the browser: the unscoped list is
    the agent queue and carries every ticket in the company, so a client-side
    filter would still ship all of them to an employee's browser. Default is
    unchanged, so the Tickets module is unaffected."""
    # Scoped in SQL (Oct 18 2026 review: this read every ticket in the
    # database and filtered in Python), with the Python checks below kept as
    # the exact final guard - the watcher match in SQL is a text match on the
    # JSON list, deliberately loose (LIKE wildcards), never the decision.
    T_ = models.TaskTicket
    scope = ListScope(db, user)
    _cscope, me, desk = scope.company, scope.me, scope.desk
    _person_sql = scope._person_sql
    # Company wall only here; the participant filter for an off-desk caller
    # is scope.apply's own (the not-desk branch below). The confidential
    # (Ask HR) tickets this caller may read come along - HR's own desk view
    # and the requester's Support list; nobody else's (ticket_confidential).
    q = scope.confidential(scope.apply(db.query(T_), people=False))

    def _watching(t) -> bool:
        return me in [(w or "").lower() for w in (t.watcher_emails or [])]

    if mine:
        # For me, filed by me on someone else's behalf (Oct 1), or watched by
        # me (Oct 12) - the page puts the last two under Following.
        # ...and a request waiting on MY approval: an approver without the
        # desk has only Support to find it in.
        q = q.filter(or_(_person_sql(T_.requester_email, T_.created_by_email),
                         func.lower(func.coalesce(T_.approver_email, "")) == me))
        rows = [t for t in q.all() if ((t.requester_email or "").lower() == me
                or (t.created_by_email or "").lower() == me or _watching(t)
                or ((t.approval_status or "none") == "pending" and (t.approver_email or "").lower() == me))
                and scope.admits(t)]
    # Without the desk grant the scope is forced, not requested: the unscoped
    # list IS the agent queue, so honouring `mine` only when asked would leave
    # the whole company's tickets one query parameter away from any employee.
    # Forced scope = exactly who may open a ticket (_ticket_readers): a ticket
    # filed for a colleague, or waiting on my approval, opens from here too.
    elif not desk:
        q = scope.apply(q)
        rows = [t for t in q.all() if scope.admits(t)]
    else:
        rows = [t for t in q.all() if not ticket_confidential.is_confidential(t) or scope.admits(t)]
    # Latest comment per ticket - at most two queries for the whole list (the
    # public thread, plus the full one only when the caller is on the desk),
    # limited to the tickets actually being returned.
    ids = [t.id for t in rows] if (_cscope is not None or mine or not desk) else None
    public_latest = _latest_comments(db, internal_ok=False, ticket_ids=ids)
    any_latest = _latest_comments(db, internal_ok=True, ticket_ids=ids) if desk else public_latest
    # When the caller last opened each one - one query for the whole list.
    seen = _seen_map(db, me, ids)
    out = []
    import maintenance_services   # the Preventive queue's Overdue, on each company's calendar
    pm_today = maintenance_services.TodayCache(db)
    for t in rows:
        d = ticket_to_dict(t)
        sees = _sees_internal(db, t, user, desk)
        d["latestComment"] = (any_latest if sees else public_latest).get(t.id)
        if not sees:
            _public_last_comment(d)
        # The desk's Needs Reply queue (Neil, 10/31/2026) - from the PUBLIC
        # thread for everyone, so an internal note never reads as an answer.
        d["needsReply"] = _needs_reply(t, public_latest.get(t.id))
        d["pmOverdue"] = maintenance_services.pm_overdue(t, pm_today)
        d["seenAt"] = seen.get(t.id, "")
        _desk_side(t, d, sees, _sees_cost(t, user, sees))
        out.append(_for_viewer(db, t, user, d))
    return out


def _needs_reply(t: "models.TaskTicket", latest_public: dict | None) -> bool:
    """Does the desk owe this ticket an answer? Live (or resolved, and the
    requester has written since), not paused, not waiting
    for an approval, not something its own assignee filed for themselves, and
    either nobody has answered yet (no first response) or the requester wrote
    the last PUBLIC comment. One rule, read by the Tickets main page's Needs
    Reply tab (frontend tickets/queues.js) - the client only falls back to its
    own copy for a row that lacks the flag."""
    status = t.status or "open"
    if status == "closed" or (t.approval_status or "none") == "pending":
        return False
    req = (t.requester_email or "").lower()
    if req and req == (t.assignee_email or "").lower():
        return False
    if status == "resolved":
        # "It is still broken" (Neil, 12/31/2026): the requester wrote after
        # it was resolved. Nothing reopens it; the desk is told it is owed.
        at = ticket_sla.parse((latest_public or {}).get("createdAt"))
        done = ticket_sla.parse(t.resolved_at)
        return bool(req and at and done and at > done
                    and ((latest_public or {}).get("authorId") or "") == req)
    if t.sla_paused_at:
        return False
    if not t.first_response_at:
        return True
    # `req and`: a mail-in or guest row with no requester, whose last public
    # comment carries no author, must not read "" == "" as the requester.
    return bool(req) and bool(latest_public) and (latest_public.get("authorId") or "") == req


# ── Whose move, per assignee (the assign picker - Neil, 12/05/2026) ──────────
def _is_their_move(t: "models.TaskTicket", latest_public: dict | None) -> bool:
    """A live ticket that is its assignee's move: the desk owes an answer
    (_needs_reply - a reply after it was resolved included), it was reopened,
    or it is parked and its follow-up day
    has come. Never while an approval is pending. The server's reading of
    frontend/src/tickets/move.js `moveOf(t) === 'yours'` - change both."""
    if (t.status or "open") == "closed" or (t.approval_status or "none") == "pending":
        return False
    if t.status == "resolved":
        return _needs_reply(t, latest_public)
    if ticket_followup.is_parked(t.status):
        return ticket_followup.due(t)
    return (t.status or "") == "reopened" or _needs_reply(t, latest_public)


def _off_until(db: Session, emails: list) -> dict:
    """{email: "YYYY-MM-DD"} - the last day of an APPROVED full-day time-off
    request that covers the person's own today. Dates only: the kind of
    leave never leaves the Time module. Two queries, whatever the list."""
    emails = sorted({(e or "").strip().lower() for e in emails if (e or "").strip()})
    if not emails:
        return {}
    R = models.TimeOffRequest
    utc_today = datetime.now(timezone.utc).date()
    lo, hi = (utc_today - timedelta(days=1)).isoformat(), (utc_today + timedelta(days=1)).isoformat()
    rows = (db.query(R.employee_email, R.start_date, R.end_date, R.start_time, R.end_time)
            .filter(func.lower(R.employee_email).in_(emails), R.status == "approved",
                    R.start_date != "", R.start_date <= hi, R.end_date >= lo).all())
    out: dict = {}
    zones: dict = {}
    for email, start, end, t_from, t_to in rows:
        if (t_from or "") or (t_to or ""):
            continue   # a few hours off is not a day off
        email = (email or "").strip().lower()
        if email not in zones:
            zones[email] = ticket_sla.local_day(ticket_sla.iso(ticket_sla.utcnow()),
                                                ticket_notify._zone_for(db, email))
        today = zones[email]
        end = (end or start or "")[:10]
        if today and (start or "")[:10] <= today <= end:
            out[email] = max(out.get(email, ""), end)
    return out


@router.get("/task-tickets/assignees/load")
def assignee_load(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """What each person is carrying, for the assign picker: `open` = the live
    tickets assigned to them, `yours` = how many of those are their move
    (_is_their_move), `offUntil` = the last day of approved time off covering
    today ("" = at work, or not known).

    Counted over what THIS caller's ticket list holds (ListScope - the
    company wall; off the desk, only the tickets they are part of), so the
    numbers never count a ticket the caller could not open. Confidential
    (Ask HR) tickets are not counted for anyone. Listed: everyone holding a
    live ticket in that scope, plus - for a desk caller - the desk's roster
    for the companies they reach, at zero."""
    T_ = models.TaskTicket
    scope = ListScope(db, user)
    q = scope.apply(db.query(T_).options(defer(T_.description), defer(T_.images)))
    # Resolved ones too: a reply after it is the assignee's move (_needs_reply).
    q = q.filter(func.coalesce(T_.status, "open") != "closed", func.coalesce(T_.assignee_email, "") != "")
    rows = [t for t in q.all() if scope.admits(t) and not ticket_confidential.is_confidential(t)]
    public_latest = _latest_comments(db, internal_ok=False, ticket_ids=[t.id for t in rows])
    load: dict = {}
    for t in rows:
        who = (t.assignee_email or "").strip().lower()
        if not who:
            continue
        yours = _is_their_move(t, public_latest.get(t.id))
        if (t.status or "") == "resolved" and not yours:
            continue
        mine = load.setdefault(who, {"email": who, "open": 0, "yours": 0, "offUntil": ""})
        mine["open"] += (t.status or "") != "resolved"
        mine["yours"] += yours
    if scope.desk:
        roster = (all_agents(db) if scope.company is None
                  else [e for cid in sorted(scope.company) if cid for e in _it_admins(db, cid)])
        for who in dict.fromkeys((e or "").strip().lower() for e in roster):
            if who:
                load.setdefault(who, {"email": who, "open": 0, "yours": 0, "offUntil": ""})
    for who, until in _off_until(db, list(load)).items():
        load[who]["offUntil"] = until
    return sorted(load.values(), key=lambda p: p["email"])


# ── Context beside a ticket (read-only - Neil, 12/05/2026) ───────────────────
HELP_SUBTOPIC_KEY = "svc_helpSubtopic"       # ticketMeta.js HELP_SUBTOPIC_KEY
CONTEXT_OTHER_OPEN = 5
_SELF_RESOLVED_NOTE = "Resolved by the requester."   # update_ticket's stand-in for "no note"


def _help_topic(t) -> tuple:
    """What the ticket is about, as ticketMeta.js helpWithLabel reads it:
    the application (the help topic) and its "Which One?" sub-option."""
    fields = t.type_fields if isinstance(t.type_fields, dict) else {}
    return ((t.application or "").strip(), str(fields.get(HELP_SUBTOPIC_KEY) or "").strip())


def _resolver_of(db: Session, t: "models.TaskTicket") -> str:
    """Who resolved it: the actor of the newest move to Resolved in its
    history (else to Closed), else whoever holds it."""
    A = models.TaskActivity
    moves = (db.query(A.actor_email, A.field_change, A.detail)
             .filter(A.entity_kind == "ticket", A.entity_id == t.id, A.type == "status_changed")
             .order_by(A.at.desc()).all())

    def _to(change, detail) -> str:
        if isinstance(change, dict) and change.get("to"):
            return str(change.get("to"))
        low = (detail or "").strip().lower()   # a row older than the from / to
        return "resolved" if low.endswith("to resolved") else "closed" if low.endswith("to closed") else ""

    for want in ("resolved", "closed"):
        for actor, change, detail in moves:
            actor = (actor or "").strip().lower()
            if actor and actor != "system" and _to(change, detail) == want:
                return actor
    return (t.assignee_email or "").strip().lower()


@router.get("/task-tickets/{ticket_id}/context")
def ticket_context(ticket_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """What helps while working one ticket, read-only: the same requester's
    OTHER live tickets (newest first, CONTEXT_OTHER_OPEN at most), how many
    tickets they raised in the last 365 days (this one included), and the
    most recently resolved OTHER ticket about the same help topic that says
    what fixed it.

    Rules, not AI: "the same help topic" is the stored application and
    "Which One?" being EQUAL to this ticket's - nothing fuzzy; a ticket with
    no topic has no `solvedBefore`. Every row named, and every ticket counted,
    is one this caller's own ticket list would show them (ListScope and its
    exact `admits`), and never a confidential (Ask HR) ticket - the queries
    here do not opt in, so the global hook leaves those out for everyone."""
    t = _ticket_or_404(db, ticket_id, confidential=True)
    _require_ticket_participant(db, user, t)
    T_ = models.TaskTicket
    scope = ListScope(db, user)

    def _ok(row) -> bool:
        return row.id != t.id and not ticket_confidential.is_confidential(row) and scope.admits(row)

    def _status(row) -> str:
        return row.status if (row.status and row.status != "new") else "open"

    other_open, year_ids = [], {t.id}
    requester = (t.requester_email or "").strip().lower()
    if requester:
        cutoff = (datetime.now(timezone.utc) - timedelta(days=365)).isoformat()
        theirs = (scope.apply(db.query(T_).options(defer(T_.description), defer(T_.images)))
                  .filter(func.lower(func.coalesce(T_.requester_email, "")) == requester)
                  .order_by(T_.created_at.desc()).all())
        for row in theirs:
            if not _ok(row):
                continue
            if (row.created_at or "") >= cutoff:
                year_ids.add(row.id)
            if _status(row) not in ("resolved", "closed") and len(other_open) < CONTEXT_OTHER_OPEN:
                other_open.append({"id": row.id, "code": row.code or "", "subject": row.subject or "",
                                   "status": _status(row)})

    solved = None
    topic = _help_topic(t)
    if topic[0]:
        candidates = (scope.apply(db.query(T_).options(defer(T_.description), defer(T_.images)))
                      .filter(T_.application == t.application, T_.id != t.id,
                              T_.status.in_(("resolved", "closed")),
                              func.coalesce(T_.resolution_note, "") != "")
                      .order_by(T_.resolved_at.desc()).limit(200).all())
        for row in candidates:
            note = (row.resolution_note or "").strip()
            if not note or note == _SELF_RESOLVED_NOTE or _help_topic(row) != topic or not _ok(row):
                continue
            by = _resolver_of(db, row)
            solved = {"id": row.id, "code": row.code or "", "subject": row.subject or "",
                      "resolvedAt": row.resolved_at or "", "resolvedById": by,
                      "resolvedByName": _name_of(db, by) if by else "", "resolutionNote": note}
            break
    return {"otherOpen": other_open, "yearCount": len(year_ids), "solvedBefore": solved}


def _valid_requester(db: Session, user: dict, requested: str | None) -> str:
    """Who a new ticket is for: the caller, unless they named someone else.

    Someone else must be a real person on the Nexus People list - the same
    rule /myhr/directory (the picker the form offers) applies: a work mailbox,
    not offboarded, and inside the caller's companies once the company walls
    are armed. A guest or external (Neil, 12/31/2026) may be named by the desk
    and by whoever the directory shows them to (myhr.may_see_externals) - the
    same people the form's picker offers them to.
    A typo or a made-up address is refused rather than silently swapped for
    the caller: the person filing meant somebody, and quietly filing it as
    their own would send every update to the wrong inbox."""
    me = (user.get("email") or "").strip().lower()
    email = (requested or "").strip().lower()
    if not email or email == me:
        return me
    emp = (db.query(models.NexusEmployee)
           .filter(func.lower(models.NexusEmployee.work_email) == email).first())
    ok = (emp is not None and (emp.status or "") != "offboarded"
          and not (getattr(emp, "deleted_at", "") or ""))
    if ok and (emp.identity_type or "") in ("guest", "external") and not _has_desk_grant(user, db):
        from routers.myhr import may_see_externals
        ok = may_see_externals(user, db)
    if ok:
        import auth
        scope = auth.company_scope(user, db)
        if scope is not None and (emp.company or "") not in scope:
            ok = not emp.company and auth.admits_blank(scope)   # as the directory
    if not ok:
        raise HTTPException(400, "The requester must be someone on the Nexus People list.")
    return email


# Every status a ticket can hold ("new" reads as Open - ticket_to_dict).
TICKET_STATUSES = tuple(k for k in tmpl.TICKET_STATUS_META if k != "new")


def _clean_intake(db: Session, user: dict, body: "TicketBody") -> None:
    """The intake fields as the server will store them, refused when they are
    not something the form could have offered:
      - status: always Open for a requester (a ticket filed Closed or
        Resolved skipped the desk entirely); the desk may file it in any real
        status;
      - type: one the desk knows (ticket_taxonomy.valid_type);
      - priority: urgent / high / medium / low;
      - assignee: the desk only, and only someone on the Nexus People list -
        the same rule a walkthrough line follows (active_person);
      - images: our storage only (items._validate_photo_url)."""
    desk = _has_desk_grant(user, db)
    if not desk:
        body.status = "open"
    else:
        st = (body.status or "open").strip().lower()
        st = "open" if st == "new" else st
        if st not in TICKET_STATUSES:
            raise HTTPException(422, "Unknown ticket status.")
        body.status = st
    typ = (body.type or "").strip() or "request"
    if not ticket_taxonomy.valid_type(db, typ):
        raise HTTPException(422, "Unknown ticket type.")
    body.type = typ
    pr = (body.priority or "").strip().lower() or "medium"
    if pr not in ticket_taxonomy.PRIORITIES:
        raise HTTPException(422, "Unknown priority - use Urgent, High, Medium or Low.")
    body.priority = pr
    assignee = (body.assignee_email or "").strip().lower()
    if assignee:
        if not desk:
            raise HTTPException(403, "Only the service desk can assign a ticket while filing it.")
        if not active_person(db, assignee):
            raise HTTPException(400, "The assignee must be someone on the Nexus People list.")
    body.assignee_email = assignee
    require_collaborators(db, body.watcher_emails,
                          on_already=(user.get("email"), body.requester_email))
    from routers.items import _validate_photo_url
    images = []
    for u in body.images or []:
        if not isinstance(u, str):
            raise HTTPException(422, "Images must be links to uploaded files.")
        _validate_photo_url(u, "Ticket image")
        if u.strip():
            images.append(u.strip())
    body.images = images


def _with_creator(watchers: list | None, requester: str | None, creator: str) -> list:
    """The payload's watchers, plus whoever filed the ticket when it is for
    somebody else - so the person who raised it on a colleague's behalf can
    still open it, follow the thread and hear about it (a watcher is a
    participant: _require_ticket_participant, list_tickets). One spelling per
    person, so "is X on it" checks always match."""
    out = list(dict.fromkeys(e for e in ((w or "").strip().lower() for w in (watchers or [])) if e))
    me = (creator or "").strip().lower()
    if me and me != (requester or "").strip().lower() and me not in out:
        out.append(me)
    return out


def _assign_hr_default(db: Session, t: models.TaskTicket, actor: str) -> str:
    """An Ask HR ticket's default assignee - the company's HR contact still on
    the People list (ticket_confidential.default_assignee). Same writes as
    ticket_auto_assign.apply: the assignment, In Progress, the history line.
    "" (and a gap line) when the company has no HR contact - HR's fallback
    (its administrators) is told to pick it up instead."""
    email = ticket_confidential.default_assignee(db, t.company_id or "", t.requester_email or "")
    if not email:
        log_activity(db, type="auto_assign_gap", actor_email=actor, entity_kind="ticket",
                     entity_id=t.id, entity_code=t.code, entity_title=t.subject,
                     detail="No HR contact is set for this company - set one in Settings > Companies.")
        return ""
    t.assignee_email = email
    t.assigned_by_email = ""
    ticket_sla.set_status(t, "in_progress")
    log_activity(db, type="auto_assigned", actor_email=actor, entity_kind="ticket",
                 entity_id=t.id, entity_code=t.code, entity_title=t.subject,
                 detail=f"Assigned to {_name_of(db, email) or email} automatically (HR contact)")
    return email


def _send_auto_assignment(background_tasks: BackgroundTasks, t: models.TaskTicket, actor: str,
                          dm_rows: list, only_roles: tuple | None = None) -> None:
    """After the commit: the same "assigned" email and Teams messages a
    manual assignment sends (update_ticket), for a ticket that just went to
    its default assignee (ticket_auto_assign)."""
    extra = {"only_roles": only_roles} if only_roles else {}
    background_tasks.add_task(notify_ticket_event, t.id, "assigned", actor, **extra)
    for r in dm_rows or []:
        if r is not None:
            background_tasks.add_task(_deliver_teams_dm, r.id)


@router.post("/task-tickets", status_code=201)
def create_ticket(body: TicketBody, background_tasks: BackgroundTasks,
                  user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    return file_ticket(body, background_tasks, user, db)


def file_ticket(body: TicketBody, background_tasks: BackgroundTasks, user: dict, db: Session,
                arrived_by: str = "", whats_new: dict | None = None, confidential_desk: str = "",
                server_fields=None, trusted_company: str = "") -> dict:
    """Everything POST /task-tickets does - THE way a ticket is created, so
    one that arrives by email (ticket_inbound.py, `source="email"`) goes
    through the same checks, approval gate, default assignee, SLA, receipts
    and desk notices as one filed in the app. `arrived_by` (stored as
    TaskTicket.source) is the server's, never the payload's. Raises
    HTTPException like the route.

    `confidential_desk` ("hr" - hr_tickets.file_ask_hr, never the payload):
    an Ask HR request (ticket_confidential.py). It files into the requester's
    company's HR desk - no approval gate, the company's HR contact as its
    default assignee, HR (not the service desk) told when nobody holds it.

    `server_fields(t)` (server code only, never a route's payload): called on
    the new row before it is written, so server-owned columns - a preventive
    ticket's schedule and due day (maintenance_services.file_preventive) -
    land in the same transaction as the ticket."""
    if confidential_desk and confidential_desk not in ticket_confidential.DESKS:
        raise HTTPException(422, "Unknown confidential desk.")
    # The ticket's channel is named `arrived_by` here only because `source`
    # below is the task a ticket is converted from.
    now = now_iso()
    # Anyone signed in may raise a ticket - that is the whole point of a help
    # desk - and, since Oct 1 2026, on someone else's behalf (Neil: the intake
    # form's Requester field, "who is this for", defaults to you and can be
    # anyone on the People list). The requester is who the ticket is FOR: they
    # are notified, see it as theirs, rate and reopen it. The caller is stamped
    # as created_by_email and kept on as a watcher so they can follow it too.
    # It used to be a desk-only move (the requester was silently forced to the
    # caller for everyone else); now it is open to all, so the address is
    # checked against the curated People list instead - see _valid_requester.
    body.requester_email = _valid_requester(db, user, body.requester_email)
    # Never trust the form (Oct 18 2026 review): the status, type, priority,
    # assignee and images are checked here, not taken as sent.
    _clean_intake(db, user, body)
    source = _source_task(db, user, body.from_task_id) if body.from_task_id else None
    if source is not None:
        body.linked_task_id = source.id
    # Property Tickets (Neil, 10/05): only building tickets reach the asset
    # team (property_links rule 4). Validated before anything is written.
    prop = (property_links.require_linkable(db, body.property_asset_id, user)
            if (body.property_asset_id or "").strip() else None)
    # Ops review (Oct 20): a facilities-topic ticket may link whatever team it
    # is filed under, must name its property, and may name its unit.
    unit = ticket_property_link.check_intake(db, user, body, prop, service_area_for(db, body.application or ""),
                                             _has_desk_grant(user, db))
    import ticket_map_spot   # Mark an Issue on the Map: checked before anything is written
    spot = ticket_map_spot.clean(db, body.map_spot, prop)
    import maintenance_services   # Scan to Request: the equipment, checked before anything is written
    equipment = maintenance_services.check_equipment(db, user, body.equipment_asset_id, prop)
    prop_manager = property_links.manager_email(db, prop) if prop is not None else ""
    # Same never-trust-the-client-alone posture requester_email just got above.
    # `trusted_company` (server code only - a preventive schedule's team company,
    # maintenance_services.file_preventive): the company the server already
    # decided, never re-derived from the run-as person (review H1).
    company_id = trusted_company or _intake_company(db, user, body.company_id, (body.requester_email or user["email"]))
    if prop is not None and not trusted_company and not confidential_desk:
        # A ticket on a property files under the property's company (Neil,
        # 11/03/2026) - its team swapped for that company's team of the same
        # name - when everyone on it stays inside the wall; else as above.
        company_id, body.hr_department_id = ticket_property_company.resolve(
            db, user, prop, company_id, body.hr_department_id or "",
            people=((body.requester_email or user["email"]), body.assignee_email), item_ids=body.item_ids)
    from routers import ticket_items   # Equipment: validated before anything is written
    linked_items = ticket_items.check_items(db, user, body.item_ids, ticket_company=company_id,
                                            requester_email=(body.requester_email or user["email"]))
    t = models.TaskTicket(
        # Always the server's. Comments and files share the task tables, keyed
        # only by id - a ticket created with a task's id read that task's
        # thread and files. body.id is accepted (old clients) and ignored.
        id=gen_id(), code=_next_ticket_code(db), subject=body.subject,
        description=body.description or "", type=body.type or "request",
        status=(body.status if (body.status and body.status != "new") else "open"), priority=body.priority or "medium",
        requester_email=(body.requester_email or user["email"]).strip().lower(),
        created_by_email=(user["email"] or "").strip().lower(),
        assignee_email=(body.assignee_email or "").strip().lower(), department_id=body.department_id or "",
        company_id=company_id,
        hr_department_id=body.hr_department_id or "",
        linked_task_id=body.linked_task_id or "", tags=body.tags or [], images=body.images or [],
        watcher_emails=_with_creator(body.watcher_emails, body.requester_email, user["email"]),
        resolution=body.resolution or "",
        custom_field_values=body.custom_field_values or {}, type_fields=body.type_fields or {}, links=[], task_ids=[],
        component=body.component or "", csat_rating=0, csat_comment="",
        application=(body.application or "").strip(),
        # Derived, never taken from the payload - see TicketBody.application.
        service_area=service_area_for(db, body.application or ""),
        # Always derived from priority, never taken from the payload - set
        # by ticket_sla.start just below (sla_due_at + sla_due_on).
        sla_due_on="", resolved_at="", created_at=now, modified_at=now,
        source=arrived_by or "",
        confidential_desk=confidential_desk or "",
    )
    if confidential_desk:
        # Filed where HR works it (ticket_confidential): HR's service area, no
        # property / items / map spot (hr_tickets builds the body, none set).
        t.service_area = ticket_confidential.DESK_HR
    ticket_sla.start(t, ticket_sla.targets(db, t.priority))
    # The asset manager is TOLD (one bell below), not made a watcher: every
    # later status move / comment bells every watcher (property_links rule 6).
    if prop is not None:
        t.property_asset_id, t.property_name = prop.id, property_links.display_name(prop)
        t.property_locked = 1 if body.property_locked else 0
        t.property_unit = unit
        t.equipment_asset_id = equipment
    # Approval gate, decided by the TYPE's admin switch (requiresApproval in the
    # ticket taxonomy, read at this moment) and never trusted from the client, so a
    # caller cannot post approval_status="approved" to skip it.
    #
    # No approver is named here. A gated ticket parks as pending with the
    # approver still blank: it goes to the IT Admin pool first, and an admin
    # sends it on to whoever should sign it off (request_approval below). The
    # requester never chooses their own approver, and neither does the server
    # guess - the desk that sees the request decides who it needs.
    t.approver_email = ""
    t.approval_status = ("none" if confidential_desk   # HR's own request: nobody else signs it off
                         else "pending" if ticket_taxonomy.requires_approval(db, t.type or "") else "none")
    if t.approval_status == "pending" and t.assignee_email:
        # Same rule update_ticket enforces, applied at the door: a request cannot
        # be born already assigned, or the gate is skippable by whoever files it.
        raise HTTPException(409, "This request needs approval - it can be assigned once approved.")
    if t.assignee_email and t.status == "open":
        ticket_sla.set_status(t, "in_progress")   # born assigned = already being worked (see update_ticket)
    ticket_sla.sync(t)   # awaiting approval = the SLA clock waits too
    ticket_followup.apply(db, t, "")   # filed already waiting / on hold: its follow-up day
    if server_fields is not None:
        server_fields(t)
    db.add(t)
    log_activity(db, type="created", actor_email=user["email"], entity_kind="ticket",
                 entity_id=t.id, entity_code=t.code, entity_title=t.subject,
                 detail=json.dumps(_ticket_snapshot(t)))
    ticket_items.link_at_intake(db, t, user, linked_items)
    ticket_map_spot.attach(db, t, spot, user["email"])
    # Default assignee (Oct 2026, ticket_auto_assign.py): nobody chose one and
    # nothing gates it - the help topic's, else the department's default takes
    # it. A gated ticket gets its default at approval (decide_approval).
    if confidential_desk:
        # The HR desk's default: the company's HR contact (not a ticket desk
        # agent - ticket_auto_assign's rule is for the service desk).
        auto_assigned = _assign_hr_default(db, t, user["email"])
    else:
        auto_assigned = (ticket_auto_assign.apply(db, t, user["email"])
                         if not t.assignee_email and t.approval_status == "none" else "")
    if source is not None:
        _copy_task_files(db, source, t, user["email"])
        # The converted task points back at its ticket - its drawer's "From
        # Ticket" and the From Ticket filter - and both histories say so
        # (Oct 14 2026). A task already tied to another ticket keeps that one.
        if not source.source_ticket_id:
            source.source_ticket_id = t.id
        _log_task_link(db, t, source, user["email"].lower(), "task_converted",
                       "converted from task", "converted this task into")
    tk_action = {"view": "tickets", "label": "View Ticket"}
    if t.assignee_email and t.assignee_email != user["email"].lower():
        task_notify(db, kind="ticket_assigned", for_email=t.assignee_email,
                    title="New HR Request Assigned to You" if confidential_desk else "You Were Assigned a Ticket",
                    body=f"{ticket_no(t.code)} · {t.subject}", ticket_id=t.id, nexus_action=tk_action)
    elif confidential_desk:
        _notify_triage(db, t, user["email"].lower(), title="New HR Request to Assign")
    elif t.approval_status == "pending":
        # Gated: the IT Admins are told it needs sending for approval, not that
        # it needs assigning. Nobody can action it until it has been approved,
        # and a queue that says "assign me" about a ticket that cannot be
        # assigned yet trains people to ignore it.
        _notify_triage(db, t, user["email"].lower(), title="Ticket Needs Approval Routing")
    else:
        _notify_triage(db, t, user["email"].lower())
    # Intake acknowledgment - let the requester know their request landed (e.g. when a
    # manager logs it on their behalf; if they raised it themselves they're the actor).
    if t.requester_email and t.requester_email != user["email"].lower():
        task_notify(db, kind="ticket_received", for_email=t.requester_email,
                    title="We Received Your Ticket", body=f"{ticket_no(t.code)} · {t.subject}", ticket_id=t.id, nexus_action=tk_action)
    # Collaborators picked on the form (Oct 14 2026) hear they were added -
    # not the person filing it, nor the requester or assignee told above.
    told = {user["email"].lower(), (t.requester_email or "").lower(), (t.assignee_email or "").lower()}
    for who in (t.watcher_emails or []):
        if who not in told:
            task_notify(db, kind="ticket_collaborator", for_email=who,
                        title="You Were Added to a Ticket", body=f"{ticket_no(t.code)} · {t.subject}",
                        ticket_id=t.id, nexus_action=tk_action)
    if prop is not None:
        _tell_asset_manager(db, t, prop_manager, user["email"])
    # Auto-assigned: the bell went out above like any assignment at intake;
    # the "assigned" email and the assignee's Teams message follow, and the
    # desk is not asked to assign what already has an owner.
    auto_dms = _queue_assignment_dms(db, t, "") if auto_assigned else []
    db.commit()
    db.refresh(t)
    if auto_assigned:
        background_tasks.add_task(notify_ticket_event, t.id, "created", user["email"], only_roles=("requester",))
        _send_auto_assignment(background_tasks, t, user["email"], auto_dms, only_roles=("it_admin", "assignee"))
    else:
        background_tasks.add_task(notify_ticket_event, t.id, "created", user["email"])
    # No approval email here: a gated ticket has no approver yet, so there is
    # nobody to send one to. request_approval sends it once an IT Admin names one.
    if t.type == "feature_request":
        # One record per request (Oct 23 2026): its What's New card and its
        # post to the Nexus - Feedback and Bugs Teams chat. `whats_new` is
        # what the What's New form sent, when it came from there.
        import feature_requests
        feature_requests.after_filed(db, t, background_tasks, whats_new)
        db.refresh(t)
    out = ticket_to_dict(t)
    out["seenAt"] = ""   # nobody has opened it yet - the list's field, so the row is whole
    if source is not None:
        out["sourceTaskClosed"] = _finish_source_task(db, source, t, user, bool(body.close_source_task),
                                                      background_tasks)
    return out


# ── Convert to Ticket (Neil, 10/05) ─────────────────────────────────────────
# "There should be a button that says convert to ticket ... it's extracting the
# title, extracting the detail ... you still have to fill in all the different
# missing fields." The ticket form opens pre-filled from the task and the
# person completes what a task does not have; on create, the ticket links
# back to the task (linked_task_id - the drawer's Linked Tasks) and takes its
# files, and the task says where the work went.

def _source_task(db: Session, user: dict, task_id: str):
    """The task being converted - live, and one the caller can at least see."""
    from routers.task_util import require_task_role
    task = (db.query(models.Task).filter(models.Task.id == task_id,
                                         (models.Task.deleted_at == "") | (models.Task.deleted_at.is_(None)))
            .first())
    if not task:
        raise HTTPException(404, "The task to convert no longer exists.")
    require_task_role(db, user, task, "viewer")
    return task


def _copy_task_files(db: Session, task, t: models.TaskTicket, actor: str) -> None:
    """The task's files, filed on the ticket too - the same stored copies
    (each row points at the existing storage URL, nothing is re-uploaded).
    One activity line for the lot, not one per file."""
    from routers.tasks import current_versions
    rows = (db.query(models.TaskAttachment).filter(models.TaskAttachment.task_id == task.id)
            .order_by(models.TaskAttachment.added_at).all())
    # The CURRENT version of each file only, and no Egnyte or web links (Oct
    # 22 2026): a ticket keeps files in our storage, never links out.
    files = [a for a, _, _ in current_versions(rows) if (a.kind or "") not in ("egnyte", "link")]
    for a in files:
        db.add(models.TaskAttachment(id=gen_id(), task_id=t.id, name=a.name, size=a.size or "",
                                     kind=a.kind or "other", url=a.url or "", added_at=now_iso(), added_by=actor))
    if files:
        log_activity(db, type="attached", actor_email=actor, entity_kind="ticket", entity_id=t.id,
                     entity_code=t.code, entity_title=t.subject,
                     detail=f"attached {len(files)} file{'' if len(files) == 1 else 's'} from the task")


def _finish_source_task(db: Session, task, t: models.TaskTicket, user: dict, close: bool,
                        background_tasks: BackgroundTasks) -> bool:
    """A note on the task pointing at the new ticket, then - when asked - the
    task closed, so the work is not tracked twice. Both go through the Tasks
    module's own code (comment and completion side effects included). Closing
    needs edit rights on the task; someone who can only see it still gets the
    note, and the ticket is never undone over it. Returns whether it closed."""
    from routers.task_util import create_comment, require_task_role
    link = f"{app_url()}/tickets?ticket={t.id}"
    note = (f'<p>Converted to <a href="{html_lib.escape(link)}">{html_lib.escape(ticket_no(t.code))}</a>'
            + (" - this task is closed; follow the work on the ticket.</p>" if close else ".</p>"))
    closed = False
    if close:
        try:
            from routers import tasks as tasks_router
            require_task_role(db, user, task, "editor")
            if not task.completed:
                tasks_router.update_task(task.id, tasks_router.TaskUpdate(completed=True), background_tasks,
                                         user=user, db=db)
            closed = True
        except HTTPException:
            db.rollback()
            note = note.replace(" - this task is closed; follow the work on the ticket.", ".")
    try:
        require_task_role(db, user, task, "commenter")
        db.refresh(task)
        create_comment(db, task, actor_email=user["email"], body=note, notify=False,
                       defer=background_tasks.add_task)
    except HTTPException:
        db.rollback()
    return closed


# Fields left open to whoever is just working a ticket (the assignee, or
# anyone else without ownership of it) - enough to triage, reassign and close
# it out, not to rewrite what it is or who it's for. Everyone else (the
# requester, or a manager+) gets the full field set. Mirrors the drawer's field
# gating in TicketsView.jsx - keep the two in step.
_WORKING_FIELDS = {"type", "status", "priority", "assignee_email", "hr_department_id", "resolution",
                   "watcher_emails",
                   # They ride the status and the assignee (12/05/2026).
                   "follow_up_at", "handoff_note",
                   # Resolving needs its note, and a repair its vendor and cost:
                   # without them an agent could move the status but never resolve.
                   "resolution_note", "maintenance_vendor", "maintenance_cost"}
# Every field an unrestricted caller may touch, minus reopen_reason (not a
# column - see TicketUpdate).
_ALL_TICKET_FIELDS = set(TicketUpdate.model_fields.keys()) - {"reopen_reason"}
# What the requester may still send once their ticket has left Open: the
# confirm / reopen move and the rating that goes with confirming.
_REQUESTER_AFTER_OPEN_FIELDS = {"status", "csat_rating", "csat_comment", "watcher_emails"}
# Collaborators (watcher_emails, Oct 14 2026 - "a collaborator option on the
# tickets as in the task module"): who else is on the ticket is not the
# ticket's content, so anyone who may edit it at all may add or remove them -
# including while it is locked to its assignee.
_COLLABORATOR_FIELDS = {"watcher_emails"}
# What a requester resolving their own ticket may send (Neil, Oct 1 2026: "a
# colleague helped me" - they can mark it Resolved while it is still Open or
# being worked). The status itself and the note; the optional "What fixed it?"
# rides as the save's `comment`, which only ever needs participation.
_REQUESTER_RESOLVE_FIELDS = {"status", "resolution_note"}


def _is_requester_only(db: Session, t: models.TaskTicket, user: dict) -> bool:
    """The person who raised it - and nothing more: not also its assignee, not
    a manager. This is who the narrower status rules in update_ticket apply to."""
    email = (user.get("email") or "").lower()
    return ((t.requester_email or "").lower() == email
            and email != (t.assignee_email or "").lower()
            and not _ticket_privileged(db, t, user))


def _requester_self_resolve(db: Session, t: models.TaskTicket, user: dict, data: dict) -> bool:
    """Is this save the requester marking their own still-active ticket
    Resolved? Only that move - an already resolved/closed ticket has its own
    Confirm / Reopen flow.

    Whoever raised it and is not working it - a manager or desk agent who
    raised their own ticket included: they are its requester, and the screen
    offers them the requester's Mark Resolved, not the desk's write-up."""
    email = (user.get("email") or "").lower()
    return (data.get("status") == "resolved" and (t.status or "open") not in ("resolved", "closed")
            and (t.requester_email or "").lower() == email
            and email != (t.assignee_email or "").lower())


def _may_patch_ticket(db: Session, t: models.TaskTicket, user: dict) -> bool:
    """The desk (same test require_ticket_desk applies) or the ticket's own
    requester. A plain employee has no desk role, and without this they could
    not edit their open ticket, confirm a resolution or reopen it from
    Support - _ticket_edit_scope still decides WHAT they may change. So may
    its assignee, on the desk or not: they were handed the work.

    A confidential (Ask HR) ticket: whoever works it (its assignee, HR for its
    company) or its requester - never the desk for being the desk."""
    if ticket_confidential.is_confidential(t):
        return (ticket_confidential.may_work(db, user, t)
                or (t.requester_email or "").lower() == (user.get("email") or "").lower())
    if ticket_roles.can_work_queue(user, db):
        return True
    email = (user.get("email") or "").strip().lower()
    return bool(email) and email in ((t.requester_email or "").strip().lower(),
                                     (t.assignee_email or "").strip().lower())


def _ticket_privileged(db: Session, t: models.TaskTicket, user: dict) -> bool:
    """Manager+ - full access regardless of ticket state; they own the queue,
    not just this one ticket.

    The ticket's department lead/backup used to qualify too. Dropped with the
    rest of the department-head routing: a ticket is filed against the
    department it is ABOUT, so that handed silent full edit rights over other
    people's requests to whoever happened to lead the named department - who is
    no longer notified about them and never owned them. The IT Admin desk owns
    tickets, and administrators clear the manager+ bar already.

    Global Admins count too, whatever their role (Pranshu, Oct 15 2026).

    A confidential (Ask HR) ticket is HR's: HR for its company, not every
    manager (ticket_confidential.is_hr_for)."""
    if ticket_confidential.is_confidential(t):
        return ticket_confidential.is_hr_for(db, user, t.company_id or "")
    if user.get("level", 1) >= 3:
        return True
    if "_ticket_global_admin" not in user:   # once per request - list paths call this per row
        import auth
        user["_ticket_global_admin"] = auth.is_global_admin(user, db)
    return user["_ticket_global_admin"]


# ── Tasks from tickets (Oct 14 2026) ────────────────────────────────────────
# A ticket's Tasks list is task_ids (plus the older single linked_task_id). A
# task on it carries the ticket back as source_ticket_id - the task drawer's
# "From Ticket" and the task lists' From Ticket filter - and every task made,
# linked, unlinked or completed is in BOTH histories.
def _ticket_task_ids(t: models.TaskTicket) -> list:
    ids = [i for i in (t.task_ids or []) if i] if isinstance(t.task_ids, list) else []
    if t.linked_task_id and t.linked_task_id not in ids:
        ids.append(t.linked_task_id)
    return ids


def _log_task_link(db: Session, tk: models.TaskTicket, task: models.Task, actor: str, kind: str, ticket_says: str,
                   task_says: str) -> None:
    log_activity(db, type=kind, actor_email=actor, entity_kind="ticket", entity_id=tk.id,
                 entity_code=tk.code, entity_title=tk.subject, detail=f"{ticket_says} {task.code} · {task.title}")
    log_activity(db, type=kind, actor_email=actor, entity_id=task.id, entity_code=task.code,
                 entity_title=task.title, detail=f"{task_says} {ticket_no(tk.code)} · {tk.subject}")


def _require_linkable_tasks(db: Session, user: dict, task_ids: list) -> None:
    """Every task being ADDED to a ticket's Tasks must be one the caller can
    see (Oct 18 2026 review: a requester could link any task by id, and the
    ticket then showed its title and wrote into its history). A task already
    on the ticket is not re-checked."""
    from routers.task_util import require_task_role
    for tid in dict.fromkeys(i for i in task_ids if i):
        task = db.query(models.Task).filter(models.Task.id == tid).first()
        if task is None:
            raise HTTPException(404, "That task doesn't exist (or was deleted) - remove it and save again.")
        require_task_role(db, user, task, "viewer")


def _sync_ticket_tasks(db: Session, tk: models.TaskTicket, before: list, actor: str) -> None:
    after = _ticket_task_ids(tk)
    added = [i for i in after if i not in before]
    removed = [i for i in before if i not in after]
    for tid in added:
        task = db.query(models.Task).filter(models.Task.id == tid).first()
        if task is None:
            continue
        if not task.source_ticket_id:
            task.source_ticket_id = tk.id
        _log_task_link(db, tk, task, actor, "task_linked", "linked task", "linked this task to")
    for tid in removed:
        task = db.query(models.Task).filter(models.Task.id == tid).first()
        if task is None:
            continue
        if task.source_ticket_id == tk.id:
            task.source_ticket_id = ""
        _log_task_link(db, tk, task, actor, "task_unlinked", "unlinked task", "unlinked this task from")


@router.post("/task-tickets/{ticket_id}/tasks", status_code=201)
def create_task_from_ticket(ticket_id: str, background_tasks: BackgroundTasks,
                            user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """"Create Task from Ticket", made here rather than as two saves from the
    browser (a task, then a PATCH adding it to the ticket - a failed second
    save left a task nobody could trace back). One transaction: the task, its
    source_ticket_id, the ticket's task_ids, and a line in both histories.

    The task takes the ticket's subject, description, assignee, priority and
    SLA date, and its collaborators as the task's. Not the requester: a task
    is the desk's own work, and they hear about the ticket, not the task."""
    t = db.query(models.TaskTicket).filter(models.TaskTicket.id == ticket_id).first()
    if not t:
        raise HTTPException(404, "Ticket not found")
    ticket_roles.assert_company(t.company_id or "", user, db)
    if not _may_patch_ticket(db, t, user):
        raise HTTPException(403, "You don't have access to this screen")
    scope = _ticket_edit_scope(db, t, user)
    if scope is not None and "task_ids" not in scope:
        raise HTTPException(403, "Only whoever is working this ticket (or a manager) can add tasks to it right now.")
    from routers import tasks as tasks_router
    actor = user["email"].lower()
    assignee = (t.assignee_email or "").lower()
    body = tasks_router.TaskCreate(
        title=t.subject or "Ticket task", description=t.description or "",
        priority=t.priority if t.priority in ("low", "medium", "high", "urgent") else "medium",
        assignee_emails=[assignee] if assignee else [],
        follower_emails=[w for w in (t.watcher_emails or []) if w and w != assignee],
        # The deadline's day in the actor's own clock (a task is due on a date).
        due_on=(ticket_sla.local_day(t.sla_due_at, ticket_notify._zone_for(db, actor)) if t.sla_due_at
                else (t.sla_due_on or "")[:10]),
    )

    def link(task: models.Task) -> None:
        task.source_ticket_id = t.id
        t.task_ids = [*(t.task_ids if isinstance(t.task_ids, list) else []), task.id]
        t.modified_at = now_iso()
        _log_task_link(db, t, task, actor, "task_created", "created task", "created this task from")

    task = tasks_router._create_task(body, background_tasks, user, db, before_commit=link)
    db.refresh(t)
    # Whole, as a save's reply: it replaces the row in the list.
    return {"task": task, "ticket": _with_latest_comment(db, t, user, ticket_to_dict(t))}


def _ticket_edit_scope(db: Session, t: models.TaskTicket, user: dict) -> set | None:
    """None = unrestricted. A set = the only TicketUpdate keys this caller may
    send (empty set = no edits at all right now).

    Once a ticket is "in_progress" and assigned, it becomes the assignee's to
    work: they get full access EXCEPT company_id - which stays with the
    requester (pre-lock) or a manager, never the working assignee (Jul 28
    policy). Everyone else - including the requester - is locked out entirely
    once locked (Jul 27 policy). Before that point the requester has full
    access; anyone else gets the working-field subset (self-assign, triage).
    Manager+ is unrestricted throughout, including company_id.

    "Full access" here is field-level, not value-level - the requester's
    `status` moves specifically are narrowed further, right after this scope
    check is applied, in update_ticket itself (see the comment there)."""
    email = user["email"].lower()
    if _ticket_privileged(db, t, user):
        return None
    if t.status == "in_progress" and t.assignee_email:
        return (_ALL_TICKET_FIELDS - {"company_id"}) if email == t.assignee_email.lower() else set(_COLLABORATOR_FIELDS)
    if (t.requester_email or "").lower() == email:                   # who raised it, pre-in_progress
        # Editable while it is still Open and nobody has picked it up (Neil,
        # Sep 30: "edit should only come up if it's still open"). After that
        # the requester's moves are confirming (with a rating) or reopening -
        # update_ticket narrows the status values further.
        if t.status != "open" and email != (t.assignee_email or "").lower():
            return _REQUESTER_AFTER_OPEN_FIELDS
        return None
    if email and email == (t.assignee_email or "").strip().lower():
        return _ALL_TICKET_FIELDS - {"company_id"}   # theirs while it waits, too
    return _WORKING_FIELDS


# What an Ask HR (confidential) ticket may change - the work itself, never
# where it lives: no company, department, type, property, unit, items or
# tasks (each of those would carry the request to people outside HR - a
# department head, an asset manager, a task's followers).
_CONFIDENTIAL_FIELDS = {"subject", "description", "status", "priority", "assignee_email", "watcher_emails",
                        "resolution", "resolution_note", "csat_rating", "csat_comment", "application",
                        "sla_due_on", "resolved_at", "follow_up_at", "handoff_note"}


def _guard_confidential_patch(db: Session, t: models.TaskTicket, data: dict) -> None:
    """Refuse a save that would move an Ask HR ticket out of HR's hands, and
    check its assignee is on the People list (they can read it). A
    collaborator is checked for every ticket (require_collaborators, in
    update_ticket)."""
    def _same(k):   # a drawer save sends fields it did not change - only a change counts
        cur, v = getattr(t, k, None), data[k]
        return (cur or None) == (v or None) or (isinstance(v, str) and (cur or "") == v.strip())
    blocked = sorted(k for k in set(data) - _CONFIDENTIAL_FIELDS if not _same(k))
    if not blocked:
        for k in set(data) - _CONFIDENTIAL_FIELDS:
            data.pop(k)   # carried along unchanged - nothing to apply
    if blocked:
        raise HTTPException(400, "This is a confidential HR request - only its status, priority, assignee, "
                                 f"collaborators and details can change (not: {', '.join(blocked)}).")
    who = (data.get("assignee_email") or "").strip().lower()
    if who and who != (t.assignee_email or "").strip().lower() and not active_person(db, who):
        raise HTTPException(400, "The assignee must be someone on the Nexus People list.")


def _clean_patch(db: Session, t: models.TaskTicket, data: dict) -> None:
    """An edit's values, held to what filing accepts (_clean_intake): only a
    CHANGED value is asked about, so an old ticket still saves. A null for a
    field that always has one is no change. In place."""
    data.pop("resolved_at", None)   # the server's own stamp, never the payload's
    for k in ("status", "type", "priority", "subject"):
        if k in data and data[k] is None:
            data.pop(k)
    if "status" in data:
        st = data["status"].strip().lower()
        st = "open" if st == "new" else st
        if st not in TICKET_STATUSES and st != (t.status or ""):
            raise HTTPException(422, "Unknown ticket status.")
        data["status"] = st
    if "type" in data and data["type"] != (t.type or "") and not ticket_taxonomy.valid_type(db, data["type"]):
        raise HTTPException(422, "Unknown ticket type.")
    if "priority" in data:
        pr = data["priority"].strip().lower()
        if pr not in ticket_taxonomy.PRIORITIES and pr != (t.priority or ""):
            raise HTTPException(422, "Unknown priority - use Urgent, High, Medium or Low.")
        data["priority"] = pr
    if "subject" in data and not data["subject"].strip():
        raise HTTPException(400, "A ticket needs a title.")
    if data.get("images"):
        from routers.items import _validate_photo_url
        for u in data["images"]:
            if u in (t.images or []):
                continue
            if not isinstance(u, str):
                raise HTTPException(422, "Images must be links to uploaded files.")
            _validate_photo_url(u, "Ticket image")


def _guard_patch_people(db: Session, t: models.TaskTicket, user: dict, data: dict) -> None:
    """Who may hand a ticket over, and who may rate it. A requester cannot
    assign their own ticket (filing refuses it too), an assignee is someone on
    the Nexus People list, and the stars are the requester's word on somebody
    else's work once it is done - they count in Reports."""
    me = (user.get("email") or "").strip().lower()
    holder = (t.assignee_email or "").strip().lower()
    requester = (t.requester_email or "").strip().lower()
    if "assignee_email" in data:
        who = (data["assignee_email"] or "").strip().lower()
        if who != holder:
            if not (me == holder or _has_desk_grant(user, db) or _ticket_privileged(db, t, user)):
                raise HTTPException(403, "Only the service desk can assign a ticket.")
            if who and not active_person(db, who):
                raise HTTPException(400, "The assignee must be someone on the Nexus People list.")
    rating, said = data.get("csat_rating"), data.get("csat_comment")
    rated = rating is not None and rating != (t.csat_rating or 0)
    worded = said is not None and said != (t.csat_comment or "")
    if not rated and not worded:
        data.pop("csat_rating", None)
        data.pop("csat_comment", None)
    else:
        if me != requester or me == holder:
            raise HTTPException(403, "Only the person who raised a ticket can rate how it was handled.")
        if (data.get("status") or t.status) not in ("resolved", "closed"):
            raise HTTPException(400, "A ticket can be rated once it is resolved.")


HANDOFF_NOTE_MAX = 500
# History lines that are the desk talking to itself (12/05/2026): shown only
# to a viewer who reads the ticket's internal notes (list_ticket_activity).
_DESK_ONLY_ACTIVITY = ("handoff_note", "follow_up_changed")


def _tell_previous_assignee(db: Session, t: models.TaskTicket, prev_assignee: str, actor: str) -> None:
    """A ticket moved AWAY from someone - by a third person, or by the next
    assignee taking it - is one main-bell notice to whoever had it (Neil,
    12/05/2026): "Jordan Blake Took Over <subject>" or "<Actor> Handed
    <subject> to Jordan Blake". Not when they handed it over themselves, not
    when it went to nobody, and never for a confidential (Ask HR) ticket.
    One row per ticket and person, updated in place (ticket_bells). The
    caller holds the ticket's row lock. Does not commit."""
    prev = (prev_assignee or "").strip().lower()
    new = (t.assignee_email or "").strip().lower()
    if not prev or not new or prev in (new, actor) or ticket_confidential.is_confidential(t):
        return
    subject = ticket_bells.clip(t.subject or "a Ticket", 80)
    title = (f"{_name_of(db, new)} Took Over {subject}" if new == actor
             else f"{_name_of(db, actor)} Handed {subject} to {_name_of(db, new)}")
    ticket_bells.upsert(db, kind="ticket_handed_off", recipient=prev, ticket=t, title=title,
                        body=f"{ticket_no(t.code)} · {t.subject}")


@router.patch("/task-tickets/{ticket_id}")
def update_ticket(ticket_id: str, body: TicketUpdate, background_tasks: BackgroundTasks,
                  user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    # Row-locked: every field below is a read-modify-write (watchers and task
    # ids are JSON lists), and two saves at once used to drop one's changes -
    # or both bell "You Were Assigned" off the same stale assignee.
    t = (ticket_confidential.include(db.query(models.TaskTicket))
         .filter(models.TaskTicket.id == ticket_id).with_for_update().first())
    if not t:
        raise HTTPException(404, "Ticket not found")
    if not ticket_confidential.is_confidential(t):
        ticket_roles.assert_company(t.company_id or "", user, db)
    elif not ticket_confidential.may_read(db, user, t):
        raise HTTPException(404, "Ticket not found")   # an Ask HR ticket is not the desk's
    data = body.model_dump(exclude_unset=True)
    if not _may_patch_ticket(db, t, user):
        # A reply alone needs only participation, as the comments route does:
        # a collaborator, whoever filed it, or a pending approver.
        if set(data) - {"comment", "comment_internal"} or _blank_comment(data.get("comment") or ""):
            raise HTTPException(403, "You don't have access to this screen")
        _require_ticket_participant(db, user, t)
    _clean_patch(db, t, data)
    # Not a field of its own: it rides with the vendor's name (below), so the
    # edit scope asks about the name only.
    vendor_pick = data.pop("maintenance_vendor_id", None)
    reopen_reason = data.pop("reopen_reason", "") or ""   # not a column - see TicketUpdate
    comment_body = data.pop("comment", None) or ""         # nor these - see TicketUpdate
    comment_internal = bool(data.pop("comment_internal", None))
    if _blank_comment(comment_body):
        comment_body = ""
    # The hand-off note is kept only with an assignee change (below), and who
    # may change the assignee is the scope check's `assignee_email` - so the
    # note itself needs no key of its own there.
    handoff_note = " ".join((data.pop("handoff_note", None) or "").split())[:HANDOFF_NOTE_MAX]
    # The follow-up day as it will be stored. A save that only sends back the
    # day the ticket already has (the drawer sends fields it did not change)
    # is not a change and asks for nothing.
    follow_req = ticket_followup.UNSET
    if "follow_up_at" in data:
        try:
            follow_req = ticket_followup.clean(db, t, data["follow_up_at"])
        except ValueError as e:
            raise HTTPException(400, str(e))
        if follow_req == (t.follow_up_at or ""):
            follow_req = ticket_followup.UNSET
            data.pop("follow_up_at")
        else:
            data["follow_up_at"] = follow_req
    if comment_body:
        # Replying needs only participation, the same rule as the comments
        # endpoint - never the field-edit scope below.
        _require_ticket_participant(db, user, t)
    if ticket_confidential.is_confidential(t):
        _guard_confidential_patch(db, t, data)
    scope = _ticket_edit_scope(db, t, user)
    # A requester marking their own ticket Resolved may do so whatever state
    # it is in and whoever holds it - but only that: the status and its note
    # widen the scope, nothing else does (an in-progress ticket still refuses
    # every other field from them).
    self_resolve = _requester_self_resolve(db, t, user, data)
    if self_resolve and scope is not None:
        scope = scope | _REQUESTER_RESOLVE_FIELDS
    if scope is not None:
        blocked = sorted(set(data.keys()) - scope)
        if blocked:
            if not scope or scope == _COLLABORATOR_FIELDS:
                raise HTTPException(403, f"This ticket is in progress and assigned to {t.assignee_email or 'someone else'} - only they (or a manager) can edit it right now.")
            if blocked == ["company_id"]:
                raise HTTPException(403, "Only the requester (before the ticket is picked up) or a manager can change the company on a ticket.")
            raise HTTPException(403, f"You can only update {', '.join(sorted(scope))} on a ticket you're not the requester/owner of - not: {', '.join(blocked)}")
    _guard_patch_people(db, t, user, data)
    if "watcher_emails" in data:
        # Only a NEW name is asked about - on an Ask HR ticket too, where a
        # collaborator reads the request.
        require_collaborators(db, data.get("watcher_emails"),
                              on_already=_ticket_participants(t) | {(user.get("email") or "").lower()})
    # Same allow-list gate as create_ticket (Sep 19, Pranshu) - a desk-grant
    # caller (a manager correcting it) is unrestricted; a plain requester
    # re-picking company_id in the pre-pickup window _ticket_edit_scope opens
    # to them may only choose a company the admin has actually turned on for
    # self-service, never an arbitrary id.
    if "company_id" in data and not _has_desk_grant(user, db):
        cid = (data["company_id"] or "").strip()
        cfg = ticket_taxonomy.company_field(db)
        if not (cid and cfg.get("enabled") and cid in (cfg.get("companyIds") or [])):
            raise HTTPException(400, "That company isn't offered for self-service ticket intake.")
    # The requester's OWN status transitions are narrower than the field-level
    # scope above can express: pre-in_progress they otherwise have unrestricted
    # access (see _ticket_edit_scope), which let them set status to anything -
    # "In Progress" or "Resolved" with nobody actually working it, skipping the
    # Mark Resolved/Reopen flows that capture a resolution or a reason (Pranshu,
    # Sep 10 2026). Once it IS resolved, their whole workflow is exactly two
    # moves: confirm it (close) or reopen it - never any other jump. Mirrors
    # canEditStatus in TicketsView.jsx, which hides the raw dropdown for them
    # the same way - keep the two in step. Privileged/assignee callers are
    # untouched; this only narrows the pure requester.
    # The one exception (Neil, Oct 1 2026): they may mark their own still-active
    # ticket Resolved (self_resolve, above) - "a colleague helped me".
    is_requester_only = _is_requester_only(db, t, user)
    # The follow-up day is the desk's: whoever may move the status freely, not
    # a requester whose only status moves are resolve, confirm and reopen.
    if is_requester_only and "follow_up_at" in data:
        raise HTTPException(403, "Only the person working a ticket can set its follow-up day.")
    data.pop("follow_up_at", None)   # applied by ticket_followup.apply, not the field loop
    if is_requester_only and "status" in data and not self_resolve:
        # Reopen is for a RESOLVED ticket only (Pranshu, Oct 1): once the
        # requester has confirmed it - or it auto-closed - it is closed for
        # good, and a problem that comes back is a new ticket. The desk can
        # still reopen a closed one.
        if t.status == "closed" and data["status"] == "reopened":
            raise HTTPException(403, "This ticket is closed. If the problem is back, submit a new ticket.")
        allowed_transitions = {("resolved", "closed"), ("resolved", "reopened")}
        if (t.status, data["status"]) not in allowed_transitions:
            raise HTTPException(403, "You can only resolve, close or reopen your ticket from here - other status changes are the desk's to make.")
        # Confirming a resolution rates the person who handled it, 1-5 stars
        # (Neil, Sep 30: "you need to give them stars... comments are
        # optional") - that rating is how the desk's work gets tracked.
        if (t.status, data["status"]) == ("resolved", "closed"):
            rating = data.get("csat_rating") or t.csat_rating or 0
            if not 1 <= int(rating) <= 5:
                raise HTTPException(400, "Rate how your ticket was handled (1 to 5 stars) to confirm the resolution.")
    if data.get("csat_rating") is not None and not 0 <= int(data["csat_rating"]) <= 5:
        raise HTTPException(400, "Rating must be between 1 and 5 stars.")
    # Resolving or closing a ticket that is still being worked needs a written
    # resolution (Neil, Sep 30: "when you close a ticket, you need to put in
    # what the resolution of the ticket is") - it is the record of what fixed
    # it the next time the same issue comes in. Resolved -> Closed (the
    # requester confirming) is not a new resolution, so it is not asked again.
    # A requester resolving their own ticket is not asked for a write-up (the
    # "What fixed it?" comment is optional); the note records that it was
    # them, and what they said when they said anything.
    if self_resolve and not (data.get("resolution_note") or "").strip():
        said = _comment_preview(comment_body, 1900) if comment_body else ""
        data["resolution_note"] = (f"Resolved by the requester: {said}" if said and said != "(no text)"
                                   else "Resolved by the requester.")
    note = data["resolution_note"] if "resolution_note" in data else t.resolution_note
    if (data.get("status") in ("resolved", "closed") and t.status not in ("resolved", "closed")
            and not (note or "").strip()):
        raise HTTPException(400, "Describe the resolution - what was done to fix it - before resolving this ticket.")
    # A preventive ticket is resolved with a photo of the finished work, on
    # every path - the drawer, a bulk edit, My Work (maintenance_services).
    import maintenance_services
    maintenance_services.require_finish_photo(db, t, data)
    if "resolution_note" in data:
        data["resolution_note"] = (data["resolution_note"] or "").strip()[:2000]
    # Work does not start before the sign-off. Assigning a ticket that is still
    # awaiting approval hands someone work the approver has not sanctioned, and
    # once it is in an assignee's queue it gets done - the gate is then decoration.
    # "rejected" blocks too: a refused request that gets reopened must not become
    # workable just because it is no longer closed (the reopen path below sends it
    # back for a fresh decision).
    if (data.get("assignee_email") or "") and (t.approval_status or "none") in ("pending", "rejected"):
        raise HTTPException(409, "This request is awaiting approval - it can be assigned once approved.")
    # Property link (Property Tickets, Oct 2026): validated like create, name
    # snapshotted here. Field-level permission is the same _ticket_edit_scope
    # every other field went through above.
    new_prop = None
    if "property_asset_id" in data:
        pid = (data["property_asset_id"] or "").strip()
        if pid == (t.property_asset_id or ""):
            data.pop("property_asset_id")      # unchanged - nothing to check or log
        elif t.property_locked:
            # Raised from the property in Asset Management (or opened by its
            # recurring service): the property is part of what the ticket is.
            raise HTTPException(409, f"This ticket was raised from {t.property_name or 'its property'} in "
                                     "Asset Management - its property can't be changed.")
        else:
            # A closed property ticket is that property's maintenance record:
            # it moves only after a (logged) reopen. Also refused in the same
            # patch that closes it, so the record is born where it stays.
            property_links.guard_record(t, "repoint")
            if (data.get("status") or "") in property_links.CLOSED_STATES:
                raise HTTPException(409, "Change the property first, then resolve the ticket.")
            data["property_asset_id"] = pid
            if pid:
                new_prop = property_links.require_linkable(db, pid, user)
                data["property_name"] = property_links.display_name(new_prop)
            else:
                data["property_name"] = ""
    # Only building tickets may sit on a property - also when the DEPARTMENT
    # changes under an existing link (moved from Maintenance to HR).
    final_pid = data.get("property_asset_id", t.property_asset_id or "")
    if final_pid and ("property_asset_id" in data or "hr_department_id" in data):
        ticket_property_link.require_takes_property(
            db, data.get("hr_department_id", t.hr_department_id),
            data.get("service_area") or (service_area_for(db, data["application"] or "") if "application" in data
                                         else t.service_area))
    # The unit follows its property: checked against it, cleared with it.
    ticket_property_link.check_update(db, t, data, new_prop)
    # A ticket that sat under its old property's company follows the new
    # property's (ticket_property_company.on_repoint) - only for an editor who
    # may change the company and the team, never out of anyone's sight.
    ticket_property_company.on_repoint(db, user, t, new_prop, data,
                                       may_set=scope is None or {"company_id", "hr_department_id"} <= scope)
    if "maintenance_cost" in data:
        data["maintenance_cost"] = property_links.normalize_cost(data["maintenance_cost"])
    if "maintenance_vendor" in data:
        data["maintenance_vendor"] = " ".join((data["maintenance_vendor"] or "").split())[:200]
        # Older resolution forms echo the existing name with no vendor ID.
        # Only a new name or an explicit pick changes the link to the books.
        if vendor_pick is not None or data["maintenance_vendor"] != (t.maintenance_vendor or ""):
            from routers import vendor_book
            data["maintenance_vendor_id"] = vendor_book.clean_pick(db, user, vendor_pick, data["maintenance_vendor"])
    prev_property = t.property_asset_id or ""
    prev_vendor, prev_cost = (t.maintenance_vendor or ""), (t.maintenance_cost or "")
    prev_status, prev_assignee, prev_priority = t.status, (t.assignee_email or "").strip().lower(), t.priority
    prev_type, prev_approval = (t.type or ""), (t.approval_status or "none")
    prev_due = (t.sla_due_at or "", t.sla_due_on or "")
    prev_follow_up, prev_assigned_by = t.follow_up_at or "", t.assigned_by_email or ""
    # Captured for the audit trail below (_log_field_changes) - BEFORE the
    # mutation loop, and compared against the field's value after every
    # server-side re-derivation below has also run (service_area from a
    # re-picked application, resolution cleared on a status move, etc.), so a
    # change nobody explicitly asked for in this payload still gets logged if
    # it actually happened.
    prev_subject, prev_description = t.subject, (t.description or "")
    prev_dept, prev_company = t.hr_department_id, t.company_id
    prev_application, prev_service_area = t.application, t.service_area
    prev_resolution, prev_resolution_note = t.resolution, (t.resolution_note or "")
    prev_type_fields = dict(t.type_fields or {})
    prev_watchers = [(e or "").lower() for e in (t.watcher_emails or []) if e]
    prev_task_ids = _ticket_task_ids(t)
    if "task_ids" in data or "linked_task_id" in data:
        next_ids = data.get("task_ids", t.task_ids)
        next_ids = [i for i in (next_ids or []) if i] if isinstance(next_ids, list) else []
        linked = data.get("linked_task_id", t.linked_task_id) or ""
        if linked and linked not in next_ids:
            next_ids.append(linked)
        _require_linkable_tasks(db, user, [i for i in next_ids if i not in prev_task_ids])
    # sla_due_on is never applied from the payload directly - it is derived
    # from priority a few lines down, same as create_ticket never trusting
    # body.sla_due_on. Still accepted on the model for backward-compat
    # payloads that include it; just ignored.
    data.pop("sla_due_on", None)
    for k, v in data.items():
        if k in ("assignee_email",) and v is not None:
            # strip() too - a padded address never matches the same person again,
            # so the ticket is assigned to somebody who never sees it.
            v = (v or "").strip().lower()
        if k == "watcher_emails":
            # One spelling per person, in the order added, so "is X on it"
            # checks (participants, mentions) always match.
            v = list(dict.fromkeys(e for e in ((x or "").strip().lower() for x in (v or [])) if e))
        if k == "status":
            ticket_sla.set_status(t, v)   # pauses / resumes the SLA clock
            continue
        setattr(t, k, v)
    # Re-picking the application re-derives the service area, so the two can
    # never disagree - unless the caller set an area explicitly in the same
    # request, which is the desk correcting a mis-mapped app by hand.
    if "application" in data and "service_area" not in data:
        t.application = (t.application or "").strip()
        t.service_area = service_area_for(db, t.application)
    # SLA due date follows priority automatically, full stop - the drawer's
    # manual DateField editor that let a caller override it in the same
    # request is gone (Pranshu, Sep 17 2026: "if priority changes the SLA due
    # date changes"). Mirrors create_ticket, which never trusts body.sla_due_on
    # either - any sla_due_on a caller sends is ignored; it is ALWAYS
    # recomputed from priority.
    # Honest SLA (Oct 2026): both deadlines (resolution and first response),
    # from created_at + the new targets + every completed pause - a paused
    # ticket stays paused (ticket_sla.recompute).
    if "priority" in data and t.priority != prev_priority:
        ticket_sla.recompute(t, ticket_sla.targets(db, t.priority))
    if data.get("status") in ("resolved", "closed") and not t.resolved_at:
        t.resolved_at = now_iso()
    if data.get("status") not in ("resolved", "closed") and "status" in data:
        t.resolved_at = ""
        t.resolution = ""
        t.resolution_note = ""
    # Assigning an Open (or Reopened) ticket starts the work (Neil, Sep 30:
    # "if I assign it, it should automatically change the status from open to
    # in progress"). Only when the same request did not set a status itself.
    if ("assignee_email" in data and (t.assignee_email or "") and (t.assignee_email or "").lower() != prev_assignee
            and "status" not in data and t.status in ("open", "reopened")):
        ticket_sla.set_status(t, "in_progress")

    # ── Keep the approval gate in step with the ticket ────────────────────────
    # The gate is decided by the TYPE, so re-typing a ticket has to re-decide it.
    # Without this a request raised as a Bug Report (ungated) and then re-typed to
    # an Access Request kept approval_status "none" - it read as an access request
    # everywhere while never having been approved by anyone, which is precisely
    # the thing the gate exists to prevent.
    #
    # Re-typing is a new decision, so it reads the type's CURRENT switch
    # (ticket_taxonomy.requires_approval). A ticket that is not re-typed is
    # never re-evaluated here, which is what keeps a switch flip from
    # touching existing tickets.
    if (t.type or "") != prev_type:
        now_gated = ticket_taxonomy.requires_approval(db, t.type or "")
        if now_gated and prev_approval == "none":
            t.approval_status = "pending"
            t.approver_email = ""
            # Anyone already holding it loses it: they were handed work on a
            # ticket that had not been through approval.
            t.assignee_email = ""
            t.assigned_by_email = ""
            t.handoff_note, t.handoff_by_email, t.handoff_at = "", "", ""
            if t.status == "in_progress":
                ticket_sla.set_status(t, "open")   # nobody is working it any more
            data.pop("assignee_email", None)   # don't log/notify an assignment that just went away
        elif not now_gated and prev_approval == "pending":
            # Re-classified out of the gated types before anyone decided. Clearing
            # it stops a mis-typed ticket sitting "awaiting approval" forever with
            # nothing left to approve. A decision already made is history and stays.
            t.approval_status = "none"
            t.approver_email = ""

    # A refused request that is reopened goes back for a fresh decision rather
    # than resuming as though it had been approved. Reopening is a request to
    # reconsider - it is not itself the reconsideration.
    if data.get("status") == "reopened" and prev_approval == "rejected":
        t.approval_status = "pending"
        t.approver_email = ""
        t.approval_note = ""
        t.approval_decided_at = ""
    # Awaiting approval holds the SLA clock (ticket_sla.held) - start or end
    # that pause for whatever the gate decided above.
    ticket_sla.sync(t)
    # The follow-up day (ticket_followup.py): two business days out when the
    # ticket was just parked with none picked, the day this save picked, and
    # nothing at all on a ticket that is not parked.
    ticket_followup.apply(db, t, prev_status, follow_req)

    # activity trail + notifications for meaningful changes
    changed = []

    def _log(kind, detail, change=None):
        # `change` (status / assignee moves): the from / to the Workflows
        # outbox carries (task_util._emit_workflow_event), as a field-history
        # entry on the row like a task's.
        log_activity(db, type=kind, actor_email=user["email"], entity_kind="ticket",
                     entity_id=t.id, entity_code=t.code, entity_title=t.subject, detail=detail, change=change)
        changed.append(kind)
    tk_action = {"view": "tickets", "label": "View Ticket"}
    status_changed = t.status != prev_status   # includes the assignment's auto In Progress
    assignee_changed = "assignee_email" in data and (t.assignee_email or "").strip().lower() != prev_assignee
    if (t.assignee_email or "").strip().lower() != prev_assignee:
        ticket_asks.handed_away(db, t, prev_assignee)   # their asks on it, theirs only
    # The requester hears about EVERY change someone else makes to their
    # ticket, in their bell (Oct 1) - one notice per save, built after the
    # audit lines below so it can say what changed.
    requester = (t.requester_email or "").lower()
    tell_requester = bool(requester) and requester != user["email"].lower()
    if status_changed:
        _log("status_changed", f"changed status to {tmpl.status_label(t.status)}",
             change={"field": "status", "label": "Status", "from": prev_status or "", "to": t.status or ""})
        if not (t.status in ("resolved", "closed") and tell_requester):
            # keep watchers and the assignee in the loop on any status move
            _notify_participants(db, t, user["email"], kind="ticket_status",
                                 title=f"Ticket Moved to {tmpl.status_label(t.status)}", body=f"{ticket_no(t.code)} · {t.subject}",
                                 exclude={requester} if tell_requester else None)
    if assignee_changed:
        # Stamped from the actor, never from the payload: the field records WHO
        # handed the ticket over, and a value the caller could set records
        # nothing. Cleared on unassignment so it never credits someone with an
        # assignment that no longer exists.
        t.assigned_by_email = user["email"].lower() if t.assignee_email else ""
        _log("assigned", f"assigned to {t.assignee_email or 'nobody'}"
                         + (f" by {t.assigned_by_email}" if t.assigned_by_email else ""),
             change={"field": "assignee", "label": "Assignee", "from": prev_assignee,
                     "to": (t.assignee_email or "").strip().lower(),
                     # What undo_ticket_assign puts back, and the state it must find.
                     "statusFrom": prev_status or "open", "statusTo": t.status or "",
                     "byFrom": prev_assigned_by})
        # The hand-off note belongs to THIS hand-over: a later assignee
        # change without one clears it, and nobody is left to read one on a
        # ticket handed to nobody.
        note = handoff_note if t.assignee_email else ""
        t.handoff_note = note
        t.handoff_by_email = user["email"].lower() if note else ""
        t.handoff_at = now_iso() if note else ""
        if note:
            # Desk-side words, like an internal note: its own history line,
            # which list_ticket_activity shows only to those who read
            # internal notes - and never the requester's unread dot.
            log_activity(db, type="handoff_note", actor_email=user["email"], entity_kind="ticket",
                         entity_id=t.id, entity_code=t.code, entity_title=t.subject,
                         detail=f'left a hand-off note for {_name_of(db, t.assignee_email)}: "{note}"')
        if t.assignee_email and t.assignee_email != user["email"].lower():
            assigned_body = f"{ticket_no(t.code)} · {t.subject}"
            if note:
                assigned_body = f"{assigned_body} - {_name_of(db, user['email'].lower())}: {note}"[:500]
            task_notify(db, kind="ticket_assigned", for_email=t.assignee_email,
                        title="You Were Assigned a Ticket", body=assigned_body, ticket_id=t.id, nexus_action=tk_action)
        _tell_previous_assignee(db, t, prev_assignee, user["email"].lower())
        ticket_asks.assigned(db, t)   # nobody need assign it now
    if follow_req is not ticket_followup.UNSET and (t.follow_up_at or "") != prev_follow_up:
        # Only a day a person picked or took off - the default that comes
        # with parking a ticket is the status line's news. Desk-side, like
        # the hand-off note.
        log_activity(db, type="follow_up_changed", actor_email=user["email"], entity_kind="ticket",
                     entity_id=t.id, entity_code=t.code, entity_title=t.subject,
                     detail=(f"set the follow-up day to {ticket_followup.words(db, t)}" if t.follow_up_at
                             else "took the follow-up day off"))
    if "task_ids" in data or "linked_task_id" in data:
        _sync_ticket_tasks(db, t, prev_task_ids, user["email"].lower())
    if "watcher_emails" in data:
        now_on = list(t.watcher_emails or [])
        added = [e for e in now_on if e not in prev_watchers]
        removed = [e for e in prev_watchers if e not in now_on]
        if added:
            _log("watcher_added", f"added {', '.join(added)} as collaborator{'s' if len(added) > 1 else ''}")
        if removed:
            _log("watcher_removed", f"removed {', '.join(removed)} as collaborator{'s' if len(removed) > 1 else ''}")
        for who in added:
            if who != user["email"].lower():
                task_notify(db, kind="ticket_collaborator", for_email=who,
                            title="You Were Added to a Ticket", body=f"{ticket_no(t.code)} · {t.subject}",
                            ticket_id=t.id, nexus_action=tk_action)
    if "priority" in data and t.priority != prev_priority:
        _log("priority_changed", f"set priority to {t.priority}")
    if t.subject != prev_subject:
        _log("subject_changed", f'changed the title to "{t.subject}"')
    if (t.description or "") != prev_description:
        _log("description_changed", "updated the description")
    if t.hr_department_id != prev_dept:
        _log("department_changed", f"changed department to {dept_name(db, t.hr_department_id) or '-'}")
    if t.company_id != prev_company:
        c = db.query(models.HrEntity).filter(models.HrEntity.id == t.company_id).first() if t.company_id else None
        _log("company_changed", f"changed company to {c.name if c else '-'}")
    if t.application != prev_application:
        _log("application_changed", f"changed application to {t.application or '-'}")
    if t.service_area != prev_service_area:
        _log("service_area_changed", f"changed service area to {t.service_area or '-'}")
    if "priority" in data and (t.sla_due_at or "", t.sla_due_on or "") != prev_due:
        # The deadline is never in the payload (see the pop() above); it
        # moves as a side effect of a priority change, and that is worth a
        # line in the audit trail. A pause ending also moves sla_due_at -
        # the status line already says so, so it is not repeated here. Shown
        # in the actor's own clock (date AND time - the deadline is a moment).
        when = (ticket_notify._fmt(t.sla_due_at, ticket_notify._zone_for(db, user["email"])) if t.sla_due_at
                else us_date(t.sla_due_on) if t.sla_due_on else "-")
        _log("sla_changed", f"changed the SLA due date to {when}")
    if t.resolution != prev_resolution:
        _log("resolution_changed", f"set resolution to {_type_label(t.resolution) if t.resolution else '-'}")
    if (t.resolution_note or "") != prev_resolution_note and t.resolution_note:
        _log("resolution_note", f"resolution: {_comment_preview(t.resolution_note)}")
    if (t.property_asset_id or "") != prev_property:
        _log("property_changed", f"linked the ticket to {t.property_name}" if t.property_asset_id
             else "removed the property link")
        if new_prop is not None:
            _tell_asset_manager(db, t, property_links.manager_email(db, new_prop), user["email"])
    # Resolved (or closed) after real work at a property: its asset manager
    # reviews it and adds it to the maintenance record (Pranshu, 10/06) - one
    # bell, straight to the property's Maintenance > Needs Action.
    if (t.property_asset_id and prev_status not in property_links.CLOSED_STATES
            and t.status in property_links.CLOSED_STATES and property_links.is_maintenance_record(t)
            and not db.query(models.TicketMaintenanceRecord)
                     .filter(models.TicketMaintenanceRecord.ticket_id == t.id).first()):
        prop_row = db.get(models.PropertyAsset, t.property_asset_id)
        mgr = property_links.manager_email(db, prop_row) if prop_row is not None else ""
        if mgr and mgr != user["email"].lower():
            task_notify(db, kind="ticket_property", for_email=mgr,
                        title=f"{ticket_no(t.code)} at {t.property_name} Is Resolved",
                        body=f"{t.subject} - add it to the maintenance record (Maintenance > Needs Action)."[:500],
                        nexus_action={"view": "property-asset", "sub": f"needs-action:{t.property_asset_id}:{t.id}",
                                      "label": "Review"})
    if (t.maintenance_vendor or "") != prev_vendor or (t.maintenance_cost or "") != prev_cost:
        _log("maintenance_changed", "set the maintenance vendor / cost to "
             f"{t.maintenance_vendor or '-'} / {('$' + t.maintenance_cost) if t.maintenance_cost else '-'}")
    # Per-question diff, not "type fields updated" - a requester's wrong answer
    # getting corrected is exactly the kind of change this audit trail exists
    # to make provable (Pranshu, Sept 8 2026), so which question and what it
    # changed to/from both need to be legible in the feed, not just the fact
    # that SOMETHING under the type-specific section moved.
    new_type_fields = t.type_fields or {}
    for key in set(prev_type_fields) | set(new_type_fields):
        ov, nv = prev_type_fields.get(key), new_type_fields.get(key)
        if ov != nv:
            # The help topic's "Which One?" reads by its on-screen name, not its key.
            label = ("Which One?" if key == "svc_helpSubtopic"
                     else ticket_taxonomy.question_label(db, key) or key)
            _log("field_changed", f'changed "{label}" from {_fmt_audit_value(ov)} to {_fmt_audit_value(nv)}')
    # The gate moving is a fact about the ticket, not a side effect to hide: log
    # it, and put a re-gated ticket back in front of the desk that has to route it.
    if (t.approval_status or "none") != prev_approval:
        if t.approval_status == "pending":
            _log("approval_reset",
                 "sent back for approval - " + ("re-typed as " + _type_label(t.type)
                                                if (t.type or "") != prev_type else "reopened after being rejected"))
            _notify_triage(db, t, user["email"].lower(), title="Ticket Needs Approval Routing")
        elif t.approval_status == "none":
            _log("approval_cleared", f"no longer needs approval - re-typed as {_type_label(t.type)}")

    if status_changed and t.status in ("resolved", "closed"):
        ticket_asks.assigned(db, t)
        ticket_asks.approval_moved(db, t)   # done: nobody is asked to sign it off
    requester_told = False
    if tell_requester:
        news = []
        if assignee_changed:
            news.append(f"assigned to {_name_of(db, t.assignee_email)}" if t.assignee_email else "unassigned")
        if "priority_changed" in changed:
            news.append(f"priority set to {(t.priority or '').title()}")
        resolving = status_changed and t.status in ("resolved", "closed")
        edited = [label for kind, label in _REQUESTER_FIELD_LABELS
                  if kind in changed and not (resolving and label == "resolution")]
        if (t.type or "") != prev_type:
            edited.append("type")
        if edited:
            news.append("updated the " + _and_list(list(dict.fromkeys(edited))))
        if "approval_reset" in changed:
            news.append("sent back for approval")
        public_reply = comment_body and not comment_internal
        if public_reply and (status_changed or news):
            # One bell for the whole save: the reply rides along here and the
            # comment's own bell skips the requester (below).
            news.append("new reply")
        if status_changed or news:
            label = tmpl.status_label(t.status)
            title = (f"Your Ticket Was {label}" if resolving
                     else f"Your Ticket Moved to {label}" if status_changed else "Your Ticket Was Updated")
            what = "; ".join(news)
            body = f"{ticket_no(t.code)} · {t.subject}" + (f" - {what[:1].upper()}{what[1:]}" if what else "")
            task_notify(db, kind="ticket_resolved" if resolving else "ticket_status" if status_changed else "ticket_updated",
                        for_email=requester, title=title, body=body[:500], ticket_id=t.id, nexus_action=tk_action)
            requester_told = True

    t.modified_at = now_iso()
    # Anything someone else changed is news to the requester - the unread dot
    # on their Support list. Their own edits never light it.
    if changed and (user["email"] or "").lower() != (t.requester_email or "").lower():
        t.requester_update_at = t.modified_at
    public_comment = ""
    if comment_body:
        _c, was_internal = _record_ticket_comment(db, t, user, comment_body, comment_internal,
                                                  quiet={requester} if requester_told else None)
        # Closing a ticket that was already resolved never moves the day it was resolved.
        if status_changed and t.status in ("resolved", "closed") and prev_status not in ("resolved", "closed"):
            t.resolved_at = _c.created_at   # words sent with the resolve are not a reply after it
        if not was_internal and get_notify_settings(db).get("commentsTrigger", True):
            public_comment = comment_body
        # The drawer's reply rides on this save: a requester answering a
        # ticket Waiting for User hands it back - unless this same save set
        # the status itself.
        if not was_internal and "status" not in data:
            _resume_on_requester_reply(db, t, user)
    db.commit()
    db.refresh(t)

    # ── Outlook notifications (best-effort, after commit - see ticket_notify.py) ──
    # ONE email per save, whatever it carried: the drawer batches a whole visit
    # (fields + a reply) into this one call, and the reply rides along in the
    # email picked for the fields rather than arriving as a second one.
    # Requester emails and Teams follow one policy (Neil, Oct 1 2026): ASSIGNED,
    # a public REPLY (with its text) and RESOLVED / CLOSED - nothing for status
    # moves, priority or field edits ("we don't need any other Teams spam"; the
    # bell above still carries every update). ticket_notify.notify_ticket_event
    # also drops the requester from any event they caused themselves.
    actor = user["email"]
    extra = {"latest_comment": public_comment} if public_comment else {}
    assigned_now = assignee_changed and bool(t.assignee_email)
    closing = status_changed and t.status in ("resolved", "closed") and prev_status not in ("resolved", "closed")
    if closing:
        # Resolved outranks an assignment made in the same save - the resolved
        # email reaches the requester, the desk and the (new) assignee anyway.
        background_tasks.add_task(notify_ticket_event, t.id, "resolved", actor, **extra)
    elif assigned_now:
        # Reassignment uses the "assigned" flow exclusively - spec lists reassignment
        # under both "assigned" (§2) and generic "update" (§3) triggers, but firing
        # both would double-email the same change; §2's is the richer one.
        background_tasks.add_task(notify_ticket_event, t.id, "assigned", actor, **extra)
    elif status_changed and t.status == "reopened":
        # The desk and assignee hear about a reopen; the requester only when it
        # carried a reply for them (notify_ticket_event decides).
        background_tasks.add_task(notify_ticket_event, t.id, "reopened", actor, reopen_reason=reopen_reason, **extra)
    elif public_comment:
        # A reply (alone, or alongside a status/priority/field change that is
        # not news on its own) - the conversation-thread email.
        background_tasks.add_task(notify_ticket_event, t.id, "updated", actor,
                                   update_kind="New comment added", latest_comment=public_comment)

    # Teams DM - the same three events. An assignment is told by the assignees
    # (_queue_assignment_dms); a reply / close by the actor, in ONE message per
    # save, never one per change (see _queue_requester_teams_dm).
    dm_rows = _queue_assignment_dms(db, t, prev_assignee) if assigned_now else []
    if closing or public_comment:
        dm_rows.append(_queue_requester_teams_dm(db, t, actor, closed=closing, comment=public_comment))
    dm_rows = [r for r in dm_rows if r is not None]
    if dm_rows:
        db.commit()
        # One delivery attempt right away so the common case lands in Teams
        # without waiting for ticket_teams_post_loop's next sweep (up to ~5
        # min later) - but AFTER the response: it is a Graph round trip (two
        # when the chat has to be created) and running it inline held every
        # status change open until Teams answered (Neil, Sep 30: clicking
        # Resolved "is lagging a lot"). Anything that fails stays queued for
        # the sweep to retry.
        for r in dm_rows:
            background_tasks.add_task(_deliver_teams_dm, r.id)

    # With its latest comment: this reply replaces the row in the list, and a
    # reply sent with the save is the newest comment now.
    return _with_latest_comment(db, t, user, ticket_to_dict(t))


UNDO_ASSIGN_MIN = 10


@router.post("/task-tickets/{ticket_id}/undo-assign")
def undo_ticket_assign(ticket_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Undo on "Ticket assigned": whoever just made the assignment takes it
    back, for UNDO_ASSIGN_MIN minutes. Its own route because a plain save
    cannot: assigning also moved Open / Reopened to In Progress, and that
    locks the ticket to the new assignee, so the save undoing it was refused.
    Both go back together and quietly - no email, no "Reopened" notice."""
    t = _ticket_or_404(db, ticket_id, lock=True, confidential=True)
    _require_ticket_participant(db, user, t)
    me = (user.get("email") or "").strip().lower()
    last = (db.query(models.TaskActivity)
            .filter(models.TaskActivity.entity_kind == "ticket", models.TaskActivity.entity_id == t.id,
                    models.TaskActivity.type.in_(("assigned", "auto_assigned", "assign_undone")))
            .order_by(models.TaskActivity.at.desc()).first())
    was = last.field_change if last is not None and isinstance(last.field_change, dict) else {}
    made = ticket_sla.parse(last.at) if last is not None else None
    if (last is None or last.type != "assigned" or "statusFrom" not in was or made is None
            or (last.actor_email or "").strip().lower() != me
            or ticket_sla.utcnow() - made > timedelta(minutes=UNDO_ASSIGN_MIN)
            or (was.get("to") or "") != (t.assignee_email or "").strip().lower()
            or (was.get("statusTo") or "") != (t.status or "")):
        raise HTTPException(409, "This ticket has moved on since you assigned it, so there is nothing to undo.")
    had, back = (t.assignee_email or "").strip().lower(), was.get("from") or ""
    t.assignee_email = back
    t.assigned_by_email = (was.get("byFrom") or "") if back else ""
    t.handoff_note, t.handoff_by_email, t.handoff_at = "", "", ""
    if (t.status or "") != was["statusFrom"]:
        ticket_sla.set_status(t, was["statusFrom"])
    t.modified_at = now_iso()
    log_activity(db, type="assign_undone", actor_email=user["email"], entity_kind="ticket",
                 entity_id=t.id, entity_code=t.code, entity_title=t.subject,
                 detail=f"took back the assignment to {_name_of(db, had) or had}" if had else "took back unassigning it")
    ticket_asks.handed_away(db, t, had)
    import bell_settle
    bell_settle.settle(db, ref_id=t.id, recipients=[had], types=("task_ticket_assigned",))
    db.commit()
    db.refresh(t)
    return _with_latest_comment(db, t, user, ticket_to_dict(t))


@router.delete("/task-tickets/{ticket_id}", status_code=204, dependencies=[Depends(require_ticket_supervisor)])
def delete_ticket(ticket_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Soft delete (Oct 2026). The ticket is marked, not dropped: it vanishes
    from every list, count and notification scan (the hook in database.py),
    while its conversation, files and activity stay exactly as they were so
    POST /task-tickets/{id}/restore can put it back. This used to hard-delete
    the comments, attachment rows and the whole activity trail with it - the
    one record of who did what to the ticket was the first thing to go.
    Storage objects are left alone for the same reason (restore needs them)."""
    t = _ticket_or_404(db, ticket_id)
    ticket_roles.assert_company(getattr(t, "company_id", "") or "", user, db)
    if not _may_delete_ticket(db, t, user):
        raise HTTPException(403, "Only the requester or a manager can delete a ticket")
    # Property Tickets: a closed property ticket is that property's maintenance
    # record - deleting it would erase the repair from the history and Total
    # Spend. Open ones soft-delete as below.
    property_links.guard_record(t, "delete")
    t.deleted_at = now_iso()
    t.deleted_by = (user.get("email") or "").lower()
    log_activity(db, type="deleted", actor_email=user["email"], entity_kind="ticket",
                 entity_id=t.id, entity_code=t.code, entity_title=t.subject,
                 detail="deleted this ticket")
    db.commit()


def _may_delete_ticket(db: Session, t: models.TaskTicket, user: dict) -> bool:
    """Who may delete - and so restore - a ticket. Independent of the
    in_progress/assignee edit lock above - deleting stays with whoever raised
    it or owns the queue, never just the assignee."""
    is_requester = (t.requester_email or "").lower() == (user.get("email") or "").lower()
    return _ticket_privileged(db, t, user) or is_requester


def _deleted_ticket_or_404(db: Session, ticket_id: str) -> models.TaskTicket:
    t = (db.query(models.TaskTicket).execution_options(include_deleted=True)
         .filter(models.TaskTicket.id == ticket_id).first())
    if not t or not (t.deleted_at or ""):
        raise HTTPException(404, "That ticket isn't deleted")
    return t


@router.get("/task-tickets/deleted", dependencies=[Depends(require_ticket_desk)])
def list_deleted_tickets(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Deleted tickets the caller could restore, newest-deleted first: every
    one in their companies for a manager, otherwise the ones they raised."""
    rows = (db.query(models.TaskTicket).execution_options(include_deleted=True)
            .filter(models.TaskTicket.deleted_at != "", models.TaskTicket.deleted_at.isnot(None))
            .order_by(models.TaskTicket.deleted_at.desc()).all())
    cscope = ticket_roles.company_scope(user, db)
    if cscope is not None:
        rows = [t for t in rows if (t.company_id or "") in cscope]
    out = []
    for t in rows:
        if not _may_delete_ticket(db, t, user):
            continue
        d = ticket_to_dict(t)
        d["deletedAt"] = t.deleted_at or ""
        d["deletedBy"] = _nz(t.deleted_by)
        out.append(d)
    return out


@router.post("/task-tickets/{ticket_id}/restore", dependencies=[Depends(require_ticket_desk)])
def restore_ticket(ticket_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Put a deleted ticket back exactly as it was - conversation, files and
    activity never left. Same people who may delete it: the requester or a
    manager, inside the company wall."""
    t = _deleted_ticket_or_404(db, ticket_id)
    ticket_roles.assert_company(getattr(t, "company_id", "") or "", user, db)
    if not _may_delete_ticket(db, t, user):
        raise HTTPException(403, "Only the requester or a manager can restore a ticket")
    t.deleted_at = ""
    t.deleted_by = ""
    log_activity(db, type="restored", actor_email=user["email"], entity_kind="ticket",
                 entity_id=t.id, entity_code=t.code, entity_title=t.subject,
                 detail="restored this ticket")
    db.commit()
    db.refresh(t)
    return _with_latest_comment(db, t, user, ticket_to_dict(t))


# ── Ticket conversation / attachments / activity (reuse the task tables, keyed
#    by the ticket id; ids are globally unique so tasks and tickets never collide) ──
def _ticket_or_404(db: Session, ticket_id: str, lock: bool = False,
                   confidential: bool = False) -> models.TaskTicket:
    """`lock`: SELECT ... FOR UPDATE, for a read-modify-write of the ticket
    (watchers, links, approval) - two requests at once otherwise drop one.
    `confidential`: an Ask HR ticket may be found too - ONLY for a caller that
    runs _require_ticket_participant on it next (which applies may_read).
    Everything else (delete, approval, links, tasks from a ticket) 404s on one."""
    q = db.query(models.TaskTicket).filter(models.TaskTicket.id == ticket_id)
    if confidential:
        q = ticket_confidential.include(q)
    t = (q.with_for_update() if lock else q).first()
    if not t:
        raise HTTPException(404, "Ticket not found")
    return t


def _conversation_ticket_or_404(db: Session, ticket_id: str, lock: bool = False,
                                confidential: bool = False) -> models.TaskTicket:
    """The ticket whose comments / attachments are being read or written.
    Those rows live in the TASK tables, keyed only by id, so an id that is
    also a task's (a ticket created with a task's id before ids became the
    server's, Oct 18 2026) would read or write that task's thread and files.
    Such an id is refused outright, live or trashed task alike."""
    t = _ticket_or_404(db, ticket_id, lock=lock, confidential=confidential)
    clash = (db.query(models.Task.id).execution_options(include_deleted=True)
             .filter(models.Task.id == ticket_id).first())
    if clash is not None:
        raise HTTPException(404, "Ticket not found")
    return t


def _tcomment(c) -> dict:
    return {"id": c.id, "ticketId": c.task_id, "authorId": _nz(c.author_email), "body": c.body or "",
            "internal": bool(getattr(c, "internal", False)),
            "createdAt": c.created_at or "", "editedAt": _nz(c.edited_at)}


def _tattachment(a) -> dict:
    return {"id": a.id, "ticketId": a.task_id, "name": a.name, "size": a.size or "",
            "kind": a.kind or "other", "url": _nz(a.url), "dataUrl": _nz(a.url),
            "addedAt": a.added_at or "", "addedBy": _nz(a.added_by),
            "internal": bool(getattr(a, "internal", False))}


class TicketCommentBody(BaseModel):
    body: str
    internal: Optional[bool] = False


class TicketAttachmentBody(BaseModel):
    name: str
    size: Optional[str] = ""
    kind: Optional[str] = "other"
    url: Optional[str] = ""
    # Added with an internal note: the desk's, like the note.
    internal: Optional[bool] = False


@router.get("/task-tickets/{ticket_id}/summary")
def ticket_summary(ticket_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Just enough to name a ticket - a task drawer's "From Ticket" (Oct 14
    2026). Same reader rule as the conversation: a participant or the desk."""
    t = _ticket_or_404(db, ticket_id)
    ticket_roles.assert_company(t.company_id or "", user, db)
    _require_ticket_participant(db, user, t)
    return {"id": t.id, "code": t.code or "", "subject": t.subject or "", "status": t.status or ""}


@router.get("/task-tickets/{ticket_id}/comments")
def list_ticket_comments(ticket_id: str, user: dict = Depends(get_current_user),
                         db: Session = Depends(get_db)):
    # Their own support request is readable without a desk grant.
    t = _conversation_ticket_or_404(db, ticket_id, confidential=True)
    _require_ticket_participant(db, user, t)
    rows = db.query(models.TaskComment).filter(models.TaskComment.task_id == ticket_id).order_by(models.TaskComment.created_at).all()
    # Internal notes are the desk talking among themselves - never shown to
    # the person who raised the ticket, even one who also has a desk grant
    # (unless they are working it themselves, or a manager).
    sees_internal = _sees_internal(db, t, user, _has_desk_grant(user, db))
    return [_tcomment(c) for c in rows if sees_internal or not getattr(c, "internal", False)]


def _blank_comment(text: str) -> bool:
    """A reply needs words or a pasted image with a source."""
    if re.search(r"""<img\b[^>]*?\ssrc\s*=\s*(?:["']\s*)?[^"'\s>]""", text or "", re.I):
        return False
    return not re.sub(r"<[^>]*>|&nbsp;|\s", "", text or "")


def _mention_reaches(db: Session, t: models.TaskTicket, email: str) -> bool:
    """Is this mailto link in a reply a mention of someone - or only an
    address? (12/16/2026.) The editor makes a mailto link of EVERY email
    address typed, and a mention puts its person on the ticket and tells
    them: "call dispatch@vendor.com" made the vendor a collaborator and
    mailed them the ticket's subject. A mention reaches someone already on
    the ticket (they can open it, whoever they are), or a member of staff on
    the Nexus People list - the people the reply box offers after "@", and
    the same test an emailed reply's mentions pass
    (ticket_inbound.unwrap_mailtos). Anyone else - an outside address, a
    person who left, a guest not on the ticket - is a plain link: the words
    stay as written, nobody is added and nobody is told."""
    email = (email or "").strip().lower()
    return bool(email) and (email in _ticket_participants(t) or _internal_person(db, email))


def _may_write_internal(db: Session, t: models.TaskTicket, user: dict) -> bool:
    """Internal notes are the desk's - on an Ask HR ticket HR's (its assignee,
    HR for its company), whatever desk role anyone holds."""
    if ticket_confidential.is_confidential(t):
        return _sees_internal(db, t, user, False)
    return ticket_roles.can_read_internal(user, db, company=getattr(t, "company_id", "") or "")


def _record_ticket_comment(db: Session, t: models.TaskTicket, user: dict, text: str,
                           internal: bool, quiet: set | None = None) -> tuple:
    """Add one comment to a ticket: the row, the staleness clock, the activity
    line, @mention watchers and the bell notices. Emails and the Teams DM are
    the caller's (the comments endpoint sends its own; update_ticket folds the
    reply into the one email it sends for the whole save). Does not commit.
    Returns (comment, internal). An internal note from someone who may not
    write one is a 403.
    `quiet`: people already told about this save in another bell (update_ticket's
    requester notice), so the reply does not reach them twice."""
    internal = bool(internal)
    if internal and not _may_write_internal(db, t, user):
        # Refused, never posted as a public reply: those words were meant for
        # the desk, and a public reply is mailed to the requester.
        raise HTTPException(403, "Only the service desk can add an internal note. Nothing was posted.")
    if not internal:
        # A [[ record link belongs to internal notes only (11/07/2026): a public
        # reply is mailed to the requester, so a chip becomes its plain words
        # whatever composer, paste or client sent it.
        import record_links
        text = record_links.unlink(text)
    c = models.TaskComment(id=gen_id(), task_id=t.id, author_email=user["email"], body=text,
                           internal=internal, created_at=now_iso())
    db.add(c)
    # Honest SLA: the first reply the requester can see, from someone other
    # than them (or whoever filed it for them), stops the first-response clock.
    ticket_sla.note_comment(db, t, user, internal, c.created_at)
    # Resets the "needs a comment" staleness clock - internal notes count too,
    # any human touching the ticket is evidence someone's paying attention.
    t.last_comment_at = now_iso()
    if not internal:
        # A reply is an update: it moves the ticket's Last Updated, and one
        # from anyone but the requester lights their unread dot on Support.
        t.modified_at = t.last_comment_at
        if (user["email"] or "").lower() != (t.requester_email or "").lower():
            t.requester_update_at = t.last_comment_at
    # JSON, not a plain string - same "structured detail" trick the "created"
    # snapshot uses (see _ticket_snapshot) - so the activity feed can show what
    # was actually said instead of just the word "commented", while still
    # tagging internal notes the same way the Conversation tab does. A row
    # logged before this change is plain text and the frontend falls back to
    # rendering it as-is.
    log_activity(db, type="commented", actor_email=user["email"], entity_kind="ticket",
                 entity_id=t.id, entity_code=t.code, entity_title=t.subject,
                 detail=json.dumps({"internal": internal, "preview": _comment_preview(text)}))
    # @mentions, read from the mailto links the editor writes - the same
    # convention and the same parser the task comments use, so the two threads
    # can't drift (Sagar, Sept 2 2026: "@ should work here like it does on tasks").
    actor = (user["email"] or "").lower()
    mentioned = [e for e in extract_mentions(text) if e != actor and _mention_reaches(db, t, e)]
    if internal:
        # An internal note is for the desk only: someone who could not read
        # it (the requester, a cc'd employee, a guest) is neither pulled onto
        # the ticket nor told they were mentioned in it.
        mentioned = [e for e in mentioned if _would_see_internal(db, t, e)]
    if mentioned:
        # Being mentioned puts you ON the ticket. A participant may read and
        # reply without a desk grant (_require_ticket_participant), so without
        # this the bell would open a 403 for anyone not already involved - and
        # they would hear nothing about the reply they were pulled in for.
        known = {e.lower() for e in (t.watcher_emails or []) if e}
        known |= {(t.requester_email or "").lower(), (t.assignee_email or "").lower()}
        added = [e for e in mentioned if e not in known]
        if added:
            t.watcher_emails = [e for e in (t.watcher_emails or []) if e] + added
    # Internal notes stay with the agents - don't ping the requester. Anyone
    # mentioned is excluded here and told by name below instead, so a mention
    # doesn't arrive as two bells about the same comment.
    _skip = set(mentioned) | set(quiet or ())
    if internal:
        # Only the people who can open the note hear about it - never the
        # requester, nor a watcher without the desk view.
        _skip.add((t.requester_email or "").lower())
        _skip |= {e for e in _ticket_participants(t) if e not in _skip
                  and e != actor and not _would_see_internal(db, t, e)}
    _notify_participants(db, t, user["email"], kind="ticket_comment",
                         title="Internal Note on a Ticket" if internal else "New Comment on a Ticket",
                         body=f"{ticket_no(t.code)} · {t.subject}",
                         exclude=_skip or None)
    for who in mentioned:
        task_notify(db, kind="ticket_comment", for_email=who, main_bell=True,
                    title="You Were Mentioned in a Ticket Comment",
                    body=f"{ticket_no(t.code)} · {t.subject}", ticket_id=t.id,
                    nexus_action={"view": "tickets", "label": "View Ticket"})
    if not internal:
        ticket_asks.answered(db, t, actor, internal)
        _tell_assignee_of_reply(db, t, actor, text)
    return c, internal


REPLY_BELL_WORDS = 140
# Bold, a link, a mention: marks inside a sentence, taken out without leaving
# a gap (_comment_preview turns every tag into a space - "restart .").
_INLINE_TAG_RE = re.compile(r"</?(?:a|b|i|u|s|em|strong|span|code|mark|sub|sup)\b[^>]*>", re.I)


def _tell_assignee_of_reply(db: Session, t: models.TaskTicket, author: str, text: str) -> None:
    """The requester answered a ticket somebody holds: ONE main-bell notice to
    the assignee - "Elena Ruiz Replied", the ticket and the start of what was
    said - so the phone hears it too (Neil, 12/05/2026). One row per ticket,
    rewritten in place by the next reply (ticket_bells.upsert; every caller
    holds the ticket's row lock). The module's own "New Comment on a Ticket"
    notice above is unchanged. Never for a confidential (Ask HR) ticket - no
    bell at all, so nothing of an HR request reaches a lock screen - and
    never to the author about their own reply. Does not commit."""
    assignee = (t.assignee_email or "").strip().lower()
    requester = (t.requester_email or "").strip().lower()
    if (not assignee or not requester or author != requester or assignee == author
            or ticket_confidential.is_confidential(t)):
        return
    said = _comment_preview(_INLINE_TAG_RE.sub("", text or ""), REPLY_BELL_WORDS)
    body = f"{ticket_no(t.code)} · {t.subject}" + ("" if said == "(no text)" else f" - {said}")
    ticket_bells.upsert(db, kind="ticket_reply", recipient=assignee, ticket=t,
                        title=f"{_name_of(db, requester)} Replied", body=body)


@router.post("/task-tickets/{ticket_id}/comments", status_code=201)
def add_ticket_comment(ticket_id: str, body: TicketCommentBody, background_tasks: BackgroundTasks,
                       user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    # Locked: an @mention adds watchers (a JSON read-modify-write).
    t = _conversation_ticket_or_404(db, ticket_id, lock=True, confidential=True)
    # Replying on your own ticket needs no grant; an internal note does, since
    # those are the desk talking among themselves and are hidden from the
    # requester.
    _require_ticket_participant(db, user, t)
    return _tcomment(post_ticket_comment(db, t, user, body.body or "", bool(body.internal),
                                         background_tasks))


def _resume_on_requester_reply(db: Session, t: models.TaskTicket, user: dict) -> bool:
    """The requester (or whoever filed it for them) answered a ticket that was
    Waiting for User: the ball is back with the desk. In Progress when someone
    has it, else Open - through ticket_sla.set_status, so the SLA clock
    resumes - with the history line and the participants' "Ticket Moved"
    bell a status change in the drawer sends. Only the requester's side: the
    assignee's own reply never moves it (a desk agent's OWN ticket, though,
    resumes like anyone's). Does not commit. True when the status moved."""
    if (t.status or "") not in ticket_sla.WAITING_STATUSES:
        return False
    me = (user.get("email") or "").strip().lower()
    if me not in {(t.requester_email or "").strip().lower(), (t.created_by_email or "").strip().lower()} - {""}:
        return False
    if me == (t.assignee_email or "").strip().lower():
        return False
    ticket_sla.set_status(t, "in_progress" if (t.assignee_email or "").strip() else "open")
    t.modified_at = now_iso()
    label = tmpl.status_label(t.status)
    log_activity(db, type="status_changed", actor_email=user["email"], entity_kind="ticket",
                 entity_id=t.id, entity_code=t.code, entity_title=t.subject,
                 detail=f"changed status to {label}")
    _notify_participants(db, t, user["email"], kind="ticket_status",
                         title=f"Ticket Moved to {label}", body=f"{ticket_no(t.code)} · {t.subject}")
    return True


def post_ticket_comment(db: Session, t: models.TaskTicket, user: dict, text: str, internal: bool,
                        background_tasks: BackgroundTasks) -> models.TaskComment:
    """Everything POST /task-tickets/{id}/comments does once the caller is
    allowed to comment (_require_ticket_participant) - THE way a reply is
    posted, so one that arrives by email (ticket_inbound.py) brings the same
    bells, mentions, history, first-response stamp, email and Teams message
    as one typed in the drawer - and a requester's reply to a ticket Waiting
    for User resumes it (_resume_on_requester_reply). Commits."""
    c, internal = _record_ticket_comment(db, t, user, text or "", bool(internal))
    if not internal:
        _resume_on_requester_reply(db, t, user)
    db.commit()
    db.refresh(c)
    if not internal and get_notify_settings(db).get("commentsTrigger", True):
        background_tasks.add_task(notify_ticket_event, t.id, "updated", user["email"],
                                   # Full comment text - the email renders it in its own
                                   # quote block, so no truncation (was capped at 280).
                                   update_kind="New comment added", latest_comment=text or "")
        # Teams DM too, carrying the reply itself (Neil, Oct 1: "whatever
        # comments got added, that comment should come out"). Without this, a
        # requester who only watches Teams never heard about a reply at all
        # (Pranshu, Sep 17 2026). Same inline-attempt-then-sweep-fallback
        # shape as update_ticket's block. Their own reply sends nothing.
        dm_row = _queue_requester_teams_dm(db, t, user["email"], comment=text or "")
        db.commit()
        if dm_row is not None:
            background_tasks.add_task(_deliver_teams_dm, dm_row.id)
    return c


@router.delete("/task-tickets/comments/{comment_id}", status_code=204, dependencies=[Depends(require_ticket_supervisor)])
def delete_ticket_comment(comment_id: str, user: dict = Depends(get_current_user),
                          db: Session = Depends(get_db)):
    """The author, or a manager moderating the thread - the same bar the task
    thread uses (routers/tasks.delete_comment). This used to delete any row in
    the shared comment table by id: another company's ticket, a colleague's
    reply, even a TASK comment, with nothing left to show it had happened.
    The comment must belong to a live ticket the caller can reach, and the
    removal is logged - without the text, so an internal note's words never
    reach the activity feed.

    Deleting the reply that stamped first_response_at keeps the stamp (Honest
    SLA): the requester was responded to, whatever happened to the text."""
    c = db.query(models.TaskComment).filter(models.TaskComment.id == comment_id).first()
    if not c:
        raise HTTPException(404, "Comment not found")
    t = _conversation_ticket_or_404(db, c.task_id)   # a task's comment is not this endpoint's
    _require_ticket_participant(db, user, t)   # company wall (404) + access
    me = (user.get("email") or "").lower()
    if (c.author_email or "").lower() != me and not _ticket_privileged(db, t, user):
        raise HTTPException(403, "Only the author or a manager can delete a comment")
    internal = bool(getattr(c, "internal", False))
    # JSON detail, like the "commented" row: `internal` keeps the line on the
    # desk side of the internal-note rule, `text` is what the feed shows.
    log_activity(db, type="comment_deleted", actor_email=user["email"], entity_kind="ticket",
                 entity_id=t.id, entity_code=t.code, entity_title=t.subject,
                 detail=json.dumps({"internal": internal,
                                    "text": "deleted an internal note" if internal else "deleted a comment",
                                    "author": (c.author_email or "").lower(),
                                    "createdAt": c.created_at or ""}))
    db.delete(c)
    # A cached AI Summary may quote the deleted words (routers/ticket_ai.py).
    db.query(models.TicketAiSummary).filter(models.TicketAiSummary.ticket_id == t.id).delete()
    db.commit()


@router.post("/task-tickets/{ticket_id}/seen")
def mark_ticket_seen(ticket_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The caller opened this ticket: their own task_ticket_seen row is
    stamped now (12/05/2026 - the list's `seenAt`, per person), and for the
    requester the unread dot on Support clears as before (`requesterSeenAt`).
    Whoever may read the ticket may mark it (_require_ticket_participant: the
    company wall and the confidential rule answer 404).

    Under Act As nothing is written - somebody looking as you has not shown
    YOU the ticket - and the current values come back."""
    from sqlalchemy.exc import IntegrityError
    t = _ticket_or_404(db, ticket_id, confidential=True)
    _require_ticket_participant(db, user, t)
    me = (user.get("email") or "").strip().lower()
    S = models.TaskTicketSeen

    def _mine():
        return db.query(S).filter(S.ticket_id == t.id, S.email == me).first()

    row = _mine()
    if user.get("acting_as") or not me:
        return {"seenAt": (row.seen_at or "") if row else "", "requesterSeenAt": t.requester_seen_at or ""}
    now = now_iso()
    is_requester = me == (t.requester_email or "").lower()
    if is_requester:
        t.requester_seen_at = now
    if row is None:
        db.add(S(id=gen_id(), ticket_id=t.id, email=me, seen_at=now))
    else:
        row.seen_at = now
    try:
        db.commit()
    except IntegrityError:
        # Two tabs opened it in the same instant and the other one's row
        # landed first (ticket + person is unique): stamp that row instead.
        db.rollback()
        t = _ticket_or_404(db, ticket_id, confidential=True)
        if is_requester:
            t.requester_seen_at = now
        row = _mine()
        if row is not None:
            row.seen_at = now
        db.commit()
    return {"seenAt": now, "requesterSeenAt": t.requester_seen_at or ""}


@router.get("/task-tickets/{ticket_id}/attachments")
def list_ticket_attachments(ticket_id: str, user: dict = Depends(get_current_user),
                            db: Session = Depends(get_db)):
    t = _conversation_ticket_or_404(db, ticket_id, confidential=True)
    _require_ticket_participant(db, user, t)
    rows = (db.query(models.TaskAttachment).filter(models.TaskAttachment.task_id == ticket_id)
            .order_by(models.TaskAttachment.added_at).all())
    if rows and not _sees_internal(db, t, user, _has_desk_grant(user, db)):
        # A file of an internal note, and a repair's invoice (the cost is the
        # desk's - Neil, 12/06/2026), follow the note: not the requester's.
        import ticket_files
        desk_only = ticket_files.desk_side(db, t)
        me = (user.get("email") or "").strip().lower()
        rows = [a for a in rows if (a.added_by or "").strip().lower() == me or not desk_only(ticket_files.of(a))]
    return [_tattachment(a) for a in rows]


@router.post("/task-tickets/{ticket_id}/attachments", status_code=201)
def add_ticket_attachment(ticket_id: str, body: TicketAttachmentBody, background_tasks: BackgroundTasks,
                          user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    t = _conversation_ticket_or_404(db, ticket_id, confidential=True)
    _require_ticket_participant(db, user, t)
    # Our storage only - the same rule as every other evidence upload.
    from routers.items import _validate_photo_url
    _validate_photo_url(body.url, "Attachment url")
    if body.internal and not _may_write_internal(db, t, user):
        raise HTTPException(403, "Only the service desk can add a file to an internal note.")
    a = record_ticket_attachment(db, t, user, name=body.name, size=body.size or "",
                                 kind=body.kind or "other", url=body.url or "", internal=bool(body.internal))
    db.commit()
    db.refresh(a)
    # No email or Teams message: an attachment is not one of the three things
    # a requester is messaged about (Neil, Oct 1 2026 - assigned, a reply,
    # resolved/closed). The bell above still tells them. This used to send
    # the requester an "updated" email, so the old attachmentsTrigger setting
    # no longer drives anything.
    return _tattachment(a)


def record_ticket_attachment(db: Session, t: models.TaskTicket, user: dict, *, name: str,
                             size: str, kind: str, url: str, internal: bool = False) -> models.TaskAttachment:
    """One file on a ticket - the row, the history line and the requester's
    bell, exactly as POST /task-tickets/{id}/attachments records it (the url
    already checked as our storage). Shared with ticket_inbound.py, so an
    emailed file lands like one added in the drawer. Does not commit."""
    a = models.TaskAttachment(id=gen_id(), task_id=t.id, name=name, size=size or "",
                              kind=kind or "other", url=url or "", added_at=now_iso(), added_by=user["email"],
                              internal=internal)
    db.add(a)
    log_activity(db, type="attached", actor_email=user["email"], entity_kind="ticket",
                 entity_id=t.id, entity_code=t.code, entity_title=t.subject,
                 detail=(json.dumps({"internal": True, "text": f'attached "{a.name}"'}) if internal
                         else f'attached "{a.name}"'))
    if internal:
        return a   # the desk's: its history line is hidden too (_is_internal_activity), and no bell
    _tell_requester(db, t, user["email"], f'File attached: "{a.name}"')
    return a


@router.delete("/task-tickets/attachments/{attachment_id}", status_code=204, dependencies=[Depends(require_ticket_supervisor)])
def delete_ticket_attachment(attachment_id: str, user: dict = Depends(get_current_user),
                             db: Session = Depends(get_db)):
    """Whoever attached it, or a manager. Was unguarded: any desk agent could
    remove any row in the shared attachment table by id (another company's
    ticket, a task's evidence). The row goes; the stored file is left in place
    (purging orphaned files is a separate, deliberate job) and the removal is
    logged on the ticket."""
    a = db.query(models.TaskAttachment).filter(models.TaskAttachment.id == attachment_id).first()
    if not a:
        raise HTTPException(404, "Attachment not found")
    t = _conversation_ticket_or_404(db, a.task_id)   # a task's attachment is not this endpoint's
    _require_ticket_participant(db, user, t)   # company wall (404) + access
    me = (user.get("email") or "").lower()
    if (a.added_by or "").lower() != me and not _ticket_privileged(db, t, user):
        raise HTTPException(403, "Only whoever attached it or a manager can remove an attachment")
    log_activity(db, type="attachment_removed", actor_email=user["email"], entity_kind="ticket",
                 entity_id=t.id, entity_code=t.code, entity_title=t.subject,
                 detail=(json.dumps({"internal": True, "text": f'removed attachment "{a.name}"'})
                         if getattr(a, "internal", False) else f'removed attachment "{a.name}"'))
    db.delete(a)
    db.commit()


@router.get("/task-tickets/{ticket_id}/activity")
def list_ticket_activity(ticket_id: str, user: dict = Depends(get_current_user),
                         db: Session = Depends(get_db)):
    t = _ticket_or_404(db, ticket_id, confidential=True)
    _require_ticket_participant(db, user, t)
    rows = (db.query(models.TaskActivity)
            # actor_email="system" is the automated notify/auto-close machinery
            # (ticket_notify.py) - notification-delivery bookkeeping, not
            # anything a requester or agent DID to the ticket. Excluded here,
            # at the source, rather than filtered per-caller in the frontend,
            # so every consumer of this endpoint gets the same "useful
            # activity only" feed (Pranshu, Sept 8 2026).
            .filter(models.TaskActivity.entity_kind == "ticket", models.TaskActivity.entity_id == ticket_id,
                    models.TaskActivity.actor_email != "system")
            .order_by(models.TaskActivity.at.desc()).all())
    # An internal note's "commented" row carries a preview of the note, so it
    # follows the Conversation tab's rule (list_ticket_comments): whoever may
    # not read internal notes does not get their activity lines either.
    desk = _has_desk_grant(user, db)
    sees = _sees_internal(db, t, user, desk)
    if not sees:
        rows = [a for a in rows if not _is_internal_activity(a.detail) and a.type not in _DESK_ONLY_ACTIVITY]
    if not _sees_cost(t, user, sees):
        # "set the maintenance vendor / cost to ..." names the figure.
        rows = [a for a in rows if a.type != "maintenance_changed"]
    if not desk:
        # A default assignee that no longer qualifies is the desk's to fix.
        rows = [a for a in rows if a.type != "auto_assign_gap"]
    return [{"id": a.id, "type": a.type or "", "actorId": _nz(a.actor_email), "at": a.at or "", "detail": a.detail or ""} for a in rows]


# ── Org lookups for tickets - company + department from the People module.
#    Read-only id+name lists, available to any authenticated user (the /hr
#    endpoints are permission-gated, which a plain ticket requester may lack). ──
@router.get("/ticket-companies")
def list_ticket_companies(db: Session = Depends(get_db)):
    rows = db.query(models.HrEntity).order_by(models.HrEntity.name).all()
    return [{"id": e.id, "name": e.name} for e in rows]


def company_for(db: Session, email: str) -> str:
    """The HrEntity a person belongs to, from their People record, or "".

    The one answer both the department list and ticket creation use, so the
    departments someone is offered can never belong to a different company than
    the one their ticket is filed under."""
    emp = (db.query(models.NexusEmployee)
           .filter(models.NexusEmployee.work_email == (email or "").lower()).first())
    return (emp.company or "") if emp else ""


# ── Ticket departments = the company's GLOBAL departments (Neil, Oct 1 2026) ──
# "The departments should come from global. It can't be that tasks have
# different departments and tickets have different. We need to be able to set
# the company, then import the departments into each module, and then have the
# option of turning it off. Like, I don't want a construction ticket."
#
# So the LIST - which departments a company has, and what they are called -
# comes only from HrDepartment (Settings -> Company Settings -> the company ->
# Departments), the same rows the Task module reads. Adding, renaming and
# deleting a department happens there and nowhere else. ticket_departments
# survives as the Tickets module's per-department SETTINGS, keyed by the same
# id: `enabled` (offered at intake or not), the escalation lead/backup, and the
# intake order. A department added globally appears here on the next read,
# enabled; a rename shows here on the next read (the global name wins).
#
# Legacy rows - departments created in the ticket desk between the Sept 13
# split and this merge, which never existed globally - are PROMOTED once into
# HrDepartment with the same id (_unify_legacy_departments), so no department
# and no ticket's hr_department_id disappears. Where the company already has a
# global department of that name, the two are merged instead: tickets are
# re-pointed to the global id and the routing lead/backup carried over.
_UNIFIED_KEY = "ticket_departments_unified_v1"


def _dept_key(name: str) -> str:
    return (name or "").strip().lower()


def _unify_legacy_departments(db: Session) -> None:
    """One-time promotion of ticket-only departments into the global list.

    Guarded by a NexusSetting marker so it runs exactly once per database: after
    the merge, a settings row whose department was deleted globally is a
    deletion to respect, not a legacy row to bring back."""
    if db.query(models.NexusSetting).filter(models.NexusSetting.key == _UNIFIED_KEY).first():
        return
    try:
        hr_rows = db.query(models.HrDepartment).all()
        hr_ids = {d.id for d in hr_rows}
        by_name = {(d.company_id, _dept_key(d.name)): d for d in hr_rows}
        next_sort: dict[str, int] = {}
        for d in hr_rows:
            next_sort[d.company_id] = max(next_sort.get(d.company_id, -1), d.sort_order or 0)
        settings = {s.id: s for s in db.query(models.TicketDepartment).all()}
        promoted, merged = [], []
        for s in list(settings.values()):
            if s.id in hr_ids:
                continue
            match = by_name.get((s.company_id, _dept_key(s.name)))
            if match is not None and match.id != s.id:
                # The same department twice (made in both places). Keep the
                # global one; move the tickets and the routing over to it.
                (db.query(models.TaskTicket).filter(models.TaskTicket.hr_department_id == s.id)
                 .update({models.TaskTicket.hr_department_id: match.id}, synchronize_session=False))
                keep = settings.get(match.id)
                if keep is None:
                    keep = models.TicketDepartment(id=match.id, company_id=match.company_id, name=match.name,
                                                   sort_order=s.sort_order, enabled=True,
                                                   created_by=s.created_by or "", created_at=s.created_at or now_iso())
                    db.add(keep)
                    settings[match.id] = keep
                keep.lead_email = keep.lead_email or s.lead_email or ""
                keep.backup_email = keep.backup_email or s.backup_email or ""
                db.delete(s)
                merged.append(s.name)
                continue
            nxt = next_sort.get(s.company_id, -1) + 1
            next_sort[s.company_id] = nxt
            g = models.HrDepartment(id=s.id, company_id=s.company_id, name=s.name, sort_order=nxt,
                                    created_by=s.created_by or "tickets", created_at=s.created_at or now_iso())
            db.add(g)
            by_name[(s.company_id, _dept_key(s.name))] = g
            promoted.append(s.name)
        db.add(models.NexusSetting(key=_UNIFIED_KEY, updated_by="system", updated_at=now_iso(),
                                   value=json.dumps({"promoted": promoted, "merged": merged})))
        db.commit()
    except Exception:
        # Another worker got there first (both insert the marker) - its
        # result stands, nothing to redo.
        db.rollback()


_HEADS_KEY = "department_heads_global_v1"


def adopt_ticket_heads(db: Session) -> int:
    """One department head (Pranshu, Oct 15 2026): the head set on the ticket
    desk since the Sep 13 split is the newest one anyone kept, so it becomes
    the department's own. Runs once per database (NexusSetting marker); after
    that the department's head is the only one. Returns how many it moved."""
    if db.query(models.NexusSetting).filter(models.NexusSetting.key == _HEADS_KEY).first():
        return 0
    live = {d.id: d for d in db.query(models.HrDepartment).all()}
    moved = 0
    for s in db.query(models.TicketDepartment).all():
        g = live.get(s.id)
        head = (s.lead_email or "").strip().lower()
        if g is not None and head and head != (g.lead_email or "").strip().lower():
            g.lead_email, moved = head, moved + 1
    db.add(models.NexusSetting(key=_HEADS_KEY, updated_by="system", updated_at=now_iso(),
                               value=json.dumps({"moved": moved})))
    db.commit()
    return moved


def _sync_ticket_departments(db: Session, company_id: Optional[str] = None) -> None:
    """Give every global department a ticket settings row, and mirror its
    current name/company onto it. Idempotent; commits only when something
    changed."""
    hq = db.query(models.HrDepartment)
    sq = db.query(models.TicketDepartment)
    if company_id is not None:
        hq = hq.filter(models.HrDepartment.company_id == company_id)
        sq = sq.filter(models.TicketDepartment.company_id == company_id)
    settings = {s.id: s for s in sq.all()}
    hr_rows = hq.all()
    # A department moved between companies has its settings row under the old
    # company - look it up by id, not through the company filter.
    missing = [d.id for d in hr_rows if d.id not in settings]
    if missing:
        for s in db.query(models.TicketDepartment).filter(models.TicketDepartment.id.in_(missing)).all():
            settings[s.id] = s
    next_sort: dict[str, int] = {}
    for s in settings.values():
        next_sort[s.company_id] = max(next_sort.get(s.company_id, -1), s.sort_order or 0)
    changed = False
    for d in sorted(hr_rows, key=lambda d: (d.sort_order or 0, d.name or "")):
        s = settings.get(d.id)
        if s is None:
            nxt = next_sort.get(d.company_id, -1) + 1
            next_sort[d.company_id] = nxt
            db.add(models.TicketDepartment(id=d.id, company_id=d.company_id, name=d.name, sort_order=nxt,
                                           enabled=True, created_by="system", created_at=now_iso()))
            changed = True
        elif s.name != d.name or s.company_id != d.company_id:
            s.name, s.company_id = d.name, d.company_id
            changed = True
    if changed:
        try:
            db.commit()
        except Exception:
            db.rollback()   # a concurrent read inserted the same row - fine


def _dept_dict(s: models.TicketDepartment, live: Optional[models.HrDepartment]) -> dict:
    return {"id": s.id, "name": live.name if live else s.name, "companyId": s.company_id,
            # The head is the department's own (global since Oct 15 2026); s.lead_email is history.
            "leadEmail": (live.lead_email if live else s.lead_email) or "", "backupEmail": s.backup_email or "",
            "enabled": s.enabled is not False,
            # Who a new unassigned ticket filed here goes to (ticket_auto_assign).
            "defaultAssigneeEmail": (getattr(s, "default_assignee_email", "") or ""),
            # Deleted from the company's department list: kept in the full
            # list only so tickets filed against it still show its name.
            "removed": live is None}


def _ticket_depts(db: Session, company_id: Optional[str] = None, *, enabled_only: bool = False,
                  include_removed: bool = False) -> list[dict]:
    _unify_legacy_departments(db)
    _sync_ticket_departments(db, company_id)
    hq = db.query(models.HrDepartment)
    sq = db.query(models.TicketDepartment)
    if company_id is not None:
        hq = hq.filter(models.HrDepartment.company_id == company_id)
        sq = sq.filter(models.TicketDepartment.company_id == company_id)
    live = {d.id: d for d in hq.all()}
    out = []
    for s in sq.order_by(models.TicketDepartment.sort_order, models.TicketDepartment.name).all():
        g = live.get(s.id)
        if g is None and not include_removed:
            continue
        if enabled_only and (g is None or s.enabled is False):
            continue
        out.append(_dept_dict(s, g))
    return out


def dept_name(db: Session, dept_id: str) -> str:
    """A ticket's department name: the global name, else the last name the
    ticket desk knew it by (a department since deleted globally)."""
    if not dept_id:
        return ""
    d = db.query(models.HrDepartment).filter(models.HrDepartment.id == dept_id).first()
    if d:
        return d.name or ""
    s = db.query(models.TicketDepartment).filter(models.TicketDepartment.id == dept_id).first()
    return (s.name or "") if s else ""


@router.get("/ticket-departments")
def list_ticket_departments(mine: bool = False, user: dict = Depends(get_current_user),
                            db: Session = Depends(get_db)):
    """`mine=true` is what Submit a Ticket offers: the ENABLED departments of
    the requester's own company. Intake no longer asks which company a ticket
    belongs to - a person works for one, and the server knows which.

    The default (every company's, enabled or not, plus departments since
    deleted globally, flagged `removed`) is for the agent queue, Manage and
    every screen that has to name a department an existing ticket was filed
    under."""
    if mine:
        company = company_for(db, user.get("email") or "")
        # No People record -> no company -> no departments to offer. The ticket
        # is still valid without one; triage routes it.
        if not company:
            return []
        return _ticket_depts(db, company, enabled_only=True)
    # Every company's departments stay listed (a ticket filed against one has
    # to show its name anywhere), but who heads another company's
    # departments is that company's business, not every employee's.
    import auth
    scope = auth.company_scope(user, db)
    out = _ticket_depts(db, include_removed=True)
    if scope is not None:
        for d in out:
            if not auth.company_ok(d.get("companyId") or "", scope):
                d["leadEmail"] = d["backupEmail"] = d["defaultAssigneeEmail"] = ""
    return out


def _dept_list(db: Session, company_id: str) -> list[dict]:
    """One company's departments as the settings screen shows them - every
    global department, enabled or not."""
    return _ticket_depts(db, company_id)


_MANAGED_GLOBALLY = ("Departments are managed in Settings > Company Settings - add, rename or "
                     "delete them there. Here you can only turn one on or off for tickets.")


class TicketDepartmentIn(BaseModel):
    company_id: str
    name: str


# Adding, renaming and deleting moved to the global list (see the section
# comment above). The routes stay, answering 410 with where to go instead, so
# an old open tab gets a sentence rather than a 404/405.
@router.post("/ticket-departments", status_code=201, dependencies=[Depends(require_ticket_supervisor)])
def add_ticket_department(body: TicketDepartmentIn, user: dict = Depends(require_manager), db: Session = Depends(get_db)):
    raise HTTPException(410, _MANAGED_GLOBALLY)


class TicketDepartmentUpdate(BaseModel):
    name:         Optional[str] = None
    lead_email:   Optional[str] = None
    backup_email: Optional[str] = None
    enabled:      Optional[bool] = None
    # Default assignee (Oct 2026): "" clears it.
    default_assignee_email: Optional[str] = None


@router.patch("/ticket-departments/{dept_id}", dependencies=[Depends(require_ticket_supervisor)])
def update_ticket_department(dept_id: str, body: TicketDepartmentUpdate,
                             user: dict = Depends(require_manager), db: Session = Depends(get_db)):
    """The Tickets module's settings for one global department: who gets the
    escalation email for it (see escalate_ticket) and whether intake offers it.
    The name is the global one and cannot be changed from here."""
    if body.name is not None:
        raise HTTPException(410, _MANAGED_GLOBALLY)
    g = db.query(models.HrDepartment).filter(models.HrDepartment.id == dept_id).first()
    if not g:
        raise HTTPException(404, "Department not found")
    import auth   # company wall: another company's department is 404
    auth.assert_company(g.company_id or "", user, db)
    _sync_ticket_departments(db, g.company_id)
    row = db.query(models.TicketDepartment).filter(models.TicketDepartment.id == dept_id).first()
    if not row:
        raise HTTPException(404, "Department not found")
    if body.lead_email is not None:
        g.lead_email = (body.lead_email or "").strip().lower()     # the one global head
    if body.backup_email is not None:
        row.backup_email = (body.backup_email or "").strip().lower()
    if body.enabled is not None:
        row.enabled = bool(body.enabled)
    if body.default_assignee_email is not None:
        email = (body.default_assignee_email or "").strip().lower()
        if email and email != (row.default_assignee_email or "") \
                and not ticket_auto_assign.desk_agent_for(db, email, g.company_id or ""):
            raise HTTPException(400, ticket_auto_assign.not_agent_reason(db, email, _company_name(db, g.company_id)))
        row.default_assignee_email = email
    db.commit()
    return _dept_list(db, g.company_id)


def _company_name(db: Session, company_id: str) -> str:
    e = db.query(models.HrEntity).filter(models.HrEntity.id == company_id).first() if company_id else None
    return (e.name or "") if e else ""


class TicketDepartmentOrder(BaseModel):
    company_id: str
    ids: list[str]


@router.put("/ticket-departments/order", dependencies=[Depends(require_ticket_supervisor)])
def reorder_ticket_departments(body: TicketDepartmentOrder, user: dict = Depends(require_manager),
                               db: Session = Depends(get_db)):
    """Saves a company's department order, as dragged in Settings - the order
    the Submit a Ticket dropdown lists them in (Neil, Sep 30: IT first, then
    Construction, Admin, Operations). Ids missing from the list (a department
    added in another tab meanwhile) keep their relative order after the rest;
    ids from another company are ignored."""
    import auth   # company wall: another company's departments are 404
    auth.assert_company(body.company_id or "", user, db)
    _sync_ticket_departments(db, body.company_id)
    rows = (db.query(models.TicketDepartment).filter(models.TicketDepartment.company_id == body.company_id)
            .order_by(models.TicketDepartment.sort_order, models.TicketDepartment.name).all())
    pos = {dept_id: n for n, dept_id in enumerate(body.ids)}
    rows.sort(key=lambda d: (pos.get(d.id, len(pos)), d.sort_order or 0))
    for n, d in enumerate(rows):
        d.sort_order = n
    db.commit()
    return _dept_list(db, body.company_id)


@router.delete("/ticket-departments/{dept_id}", dependencies=[Depends(require_ticket_supervisor)])
def delete_ticket_department(dept_id: str, user: dict = Depends(require_manager), db: Session = Depends(get_db)):
    """Gone with the merge - turn the department off for tickets instead, or
    delete it from the company's global list."""
    raise HTTPException(410, _MANAGED_GLOBALLY)



@router.get("/ticket-sites")
def list_ticket_sites(db: Session = Depends(get_db)):
    """Work sites, for the intake form's Facility / Site questions.

    A ticket-scoped mirror of /hr/work-sites, which sits behind an HR module
    grant - the person reporting a camera down at a storage facility is
    exactly the person who does not have one, and a picker they cannot load
    is a required field they cannot answer. Names only: no address, no
    coordinates, no geofence radius, so this exposes nothing beyond the list
    of places the company operates. Same reason /ticket-companies and
    /ticket-departments exist rather than the modules' own endpoints."""
    rows = db.query(models.HrWorkSite).order_by(models.HrWorkSite.name).all()
    return [{"id": s.id, "name": s.name} for s in rows]


# ── Ticket components / categories ───────────────────────────────────────────
class ComponentBody(BaseModel):
    id: Optional[str] = None
    name: str


@router.get("/task-ticket-components")
def list_ticket_components(db: Session = Depends(get_db)):
    return [{"id": c.id, "name": c.name} for c in db.query(models.TaskTicketComponent).order_by(models.TaskTicketComponent.name).all()]


@router.post("/task-ticket-components", status_code=201, dependencies=[Depends(require_ticket_supervisor)])
def create_ticket_component(body: ComponentBody, db: Session = Depends(get_db)):
    if not (body.name or "").strip():
        raise HTTPException(422, "Component name is required")
    c = models.TaskTicketComponent(id=gen_id(), name=body.name.strip(), created_at=now_iso())
    db.add(c)
    db.commit()
    db.refresh(c)
    return {"id": c.id, "name": c.name}


@router.delete("/task-ticket-components/{component_id}", status_code=204, dependencies=[Depends(require_ticket_supervisor)])
def delete_ticket_component(component_id: str, user: dict = Depends(get_current_user),
                            db: Session = Depends(get_db)):
    # Components are desk-wide configuration with no owner, so removing one
    # takes a manager (the same manager+ bar as _ticket_privileged) - not any
    # agent with a tickets grant. Tickets filed under it keep the name.
    if (user.get("level") or 0) < 3:
        raise HTTPException(403, "Only a manager can delete a component")
    c = db.query(models.TaskTicketComponent).filter(models.TaskTicketComponent.id == component_id).first()
    if not c:
        raise HTTPException(404, "Component not found")
    db.delete(c)
    db.commit()


# ── Approvals ────────────────────────────────────────────────────────────────
# Service and access requests are parked the moment they are raised: pending,
# with no approver named. They go to the IT Admin pool, an admin sends the
# ticket to whoever should sign it off (request_approval), and only once that
# person approves can the ticket be assigned. Rejecting closes it. Every step
# lands on the ticket and in the activity log.
#
# The requester never names their own approver and the server never guesses one.
class ApprovalRequestBody(BaseModel):
    approver_email: str
    note: Optional[str] = ""


@router.post("/task-tickets/{ticket_id}/request-approval", dependencies=[Depends(require_ticket_supervisor)])
def request_approval(ticket_id: str, body: ApprovalRequestBody, background_tasks: BackgroundTasks,
                     user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """IT Admin routes a parked request to the person who signs it off."""
    t = _ticket_or_404(db, ticket_id, lock=True)
    import auth   # company wall: another company's ticket is 404
    ticket_roles.assert_company(t.company_id or "", user, db)
    actor = user["email"].lower()
    # Desk only. This is the control itself - if the requester could pick who
    # approves their own request, there is no approval.
    if not _is_agent(db, user):
        raise HTTPException(403, "Only a ticket agent can send a ticket for approval.")
    if (t.approval_status or "none") == "none":
        raise HTTPException(409, "This ticket does not require approval.")
    if t.approval_status != "pending":
        raise HTTPException(409, f"This ticket was already {t.approval_status}.")
    if t.status in ("resolved", "closed"):
        raise HTTPException(409, "This request is already resolved - there is nothing to approve.")

    approver = (body.approver_email or "").strip().lower()
    if not approver:
        raise HTTPException(422, "An approver is required.")
    if approver == (t.requester_email or "").lower():
        raise HTTPException(422, "A request cannot be approved by the person who raised it.")
    # A person on the Nexus People list, staff - the approver can open the
    # ticket from here on (_ticket_readers), so a typo or an outside address
    # would hand the request to whoever owns that mailbox.
    if not _internal_person(db, approver):
        raise HTTPException(422, "The approver must be a member of staff on the Nexus People list.")
    # ...and able to reach this ticket through the company wall, or they could
    # neither open it nor decide it (both 404 for another company's ticket).
    approver_user = {"email": approver, "level": auth.level_for(approver, db)}
    if not auth.company_ok(t.company_id or "", auth.company_scope(approver_user, db)):
        raise HTTPException(422, "The approver must work for this ticket's company.")

    resent = bool(t.approver_email) and t.approver_email != approver
    t.approver_email = approver
    ticket_asks.approval_moved(db, t)   # routed: the desk's ask ends, and the last approver's
    t.modified_at = now_iso()
    note = (body.note or "").strip()
    log_activity(db, type="approval_requested", actor_email=user["email"], entity_kind="ticket",
                 entity_id=t.id, entity_code=t.code, entity_title=t.subject,
                 detail=("re-routed" if resent else "sent") + f" for approval to {approver}"
                        + (f": {note}" if note else ""))
    tk_action = {"view": "tickets", "label": "View Ticket"}
    # An approver off the desk cannot use the Tickets module; Support opens
    # the same ticket (nexus:open-ticket via the action's ticketId).
    approver_action = (tk_action if ticket_notify.on_desk(db, approver)
                       else {"view": "support", "label": "View Ticket"})
    if approver != actor:
        task_notify(db, kind="ticket_needs_approval", for_email=approver,
                    title="A Ticket Needs Your Approval",
                    body=f"{ticket_no(t.code)} · {t.subject}", ticket_id=t.id, nexus_action=approver_action)
    _tell_requester(db, t, user["email"], f"Sent to {_name_of(db, approver)} for approval")
    db.commit()
    db.refresh(t)
    background_tasks.add_task(notify_ticket_event, t.id, "approval_required", user["email"])
    return _with_latest_comment(db, t, user, ticket_to_dict(t))


class ApprovalBody(BaseModel):
    decision: str                      # approve | reject
    note: Optional[str] = ""


# No desk dependency: the named approver is usually NOT on the desk (a
# manager signing off an access request), and the route's desk gate locked
# them out of the very decision they were asked for (Oct 18 2026 review). The
# approver-or-administrator check below is the gate.
@router.post("/task-tickets/{ticket_id}/approval")
def decide_approval(ticket_id: str, body: ApprovalBody, background_tasks: BackgroundTasks,
                    user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    t = _ticket_or_404(db, ticket_id, lock=True)   # two decisions at once must not both land
    ticket_roles.assert_company(t.company_id or "", user, db)
    actor = user["email"].lower()
    decision = (body.decision or "").strip().lower()
    if decision not in ("approve", "reject"):
        raise HTTPException(422, "decision must be 'approve' or 'reject'")
    if (t.approval_status or "none") == "none":
        raise HTTPException(409, "This ticket does not require approval.")
    if t.approval_status != "pending":
        raise HTTPException(409, f"This ticket was already {t.approval_status}.")
    if t.status in ("resolved", "closed"):
        raise HTTPException(409, "This request is already resolved - there is nothing to approve.")
    # Nobody signs off their own request - an Administrator asks another one.
    if actor == (t.requester_email or "").strip().lower():
        raise HTTPException(403, "A request cannot be approved by the person who raised it.")
    # Only the named approver decides. Administrators can act too, so a departed or
    # unavailable approver can't deadlock a request forever.
    if actor != (t.approver_email or "").strip().lower() and user.get("level", 1) < 4:
        raise HTTPException(403, "Only the named approver can decide this ticket.")

    note = (body.note or "").strip()
    if decision == "reject" and not note:
        raise HTTPException(422, "A reason is required when rejecting.")

    t.approval_status = "approved" if decision == "approve" else "rejected"
    t.approval_note = note
    t.approval_decided_at = now_iso()
    ticket_sla.sync(t)   # approved: the clock resumes with the wait added
    ticket_asks.approval_moved(db, t)
    t.modified_at = now_iso()

    tk_action = {"view": "tickets", "label": "View Ticket"}
    auto_assigned, auto_dms = "", []
    if decision == "approve":
        log_activity(db, type="approved", actor_email=user["email"], entity_kind="ticket",
                     entity_id=t.id, entity_code=t.code, entity_title=t.subject,
                     detail="approved this request" + (f": {note}" if note else ""))
        # Released: an unassigned ticket now goes to its default assignee
        # (ticket_auto_assign) - held until here, since a ticket awaiting
        # approval can never be assigned - with the notice a manual
        # assignment sends. Otherwise it enters the normal triage queue.
        auto_assigned = ticket_auto_assign.apply(db, t, actor) if not t.assignee_email else ""
        if auto_assigned:
            if auto_assigned != actor:
                task_notify(db, kind="ticket_assigned", for_email=auto_assigned,
                            title="You Were Assigned a Ticket", body=f"{ticket_no(t.code)} · {t.subject}",
                            ticket_id=t.id, nexus_action=tk_action)
            auto_dms = _queue_assignment_dms(db, t, "")
        _notify_triage(db, t, actor)
        if t.requester_email and t.requester_email != actor:
            task_notify(db, kind="ticket_approved", for_email=t.requester_email,
                        title="Your Request Was Approved",
                        body=f"{ticket_no(t.code)} · {t.subject}", ticket_id=t.id, nexus_action=tk_action)
    else:
        # Rejected requests are closed - nothing downstream should act on them.
        ticket_sla.set_status(t, "closed")
        t.resolution = "wont_fix"
        t.resolved_at = now_iso()
        log_activity(db, type="rejected", actor_email=user["email"], entity_kind="ticket",
                     entity_id=t.id, entity_code=t.code, entity_title=t.subject,
                     detail=f"rejected this request: {note}")
        if t.requester_email and t.requester_email != actor:
            task_notify(db, kind="ticket_rejected", for_email=t.requester_email,
                        title="Your Request Was Rejected",
                        body=f"{ticket_no(t.code)} · {t.subject} - {note}", ticket_id=t.id, nexus_action=tk_action)
    db.commit()
    db.refresh(t)
    # Approved → the dept head now gets the "needs assignment" email that was
    # held back at creation while the ticket sat behind the approval gate -
    # or, when it went to its default assignee, the "assigned" email instead.
    # The requester is mailed the decision they were waiting for, as well as
    # belled - unless it went straight to an assignee, whose "assigned" email
    # says so: one email per save.
    if not auto_assigned:
        background_tasks.add_task(notify_ticket_event, t.id, "approved" if decision == "approve" else "rejected", actor)
    if decision == "approve" and auto_assigned:
        _send_auto_assignment(background_tasks, t, actor, auto_dms)
    elif decision == "approve":
        background_tasks.add_task(notify_ticket_event, t.id, "created", actor, only_roles=("it_admin",))
    return _with_latest_comment(db, t, user, ticket_to_dict(t))


# ── Ticket ↔ ticket links (adds the inverse link on the other ticket too) ─────
_LINK_INVERSE = {"relates": "relates", "duplicate": "duplicate", "blocks": "blocked_by", "blocked_by": "blocks"}


class TicketLinkBody(BaseModel):
    ticket_id: str
    type: Optional[str] = "relates"


@router.post("/task-tickets/{ticket_id}/links", status_code=201, dependencies=[Depends(require_ticket_desk)])
def add_ticket_link(ticket_id: str, body: TicketLinkBody, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    if body.ticket_id == ticket_id:
        raise HTTPException(422, "A ticket cannot be linked to itself")
    # Both rows locked (links are JSON lists on BOTH tickets), always in id
    # order so two links between the same pair cannot deadlock.
    for tid in sorted((ticket_id, body.ticket_id)):
        _ticket_or_404(db, tid, lock=True)
    t = _ticket_or_404(db, ticket_id)
    _require_ticket_participant(db, user, t)       # company wall: another company's ticket is 404
    other = _ticket_or_404(db, body.ticket_id)
    _require_ticket_participant(db, user, other)   # a link writes to BOTH tickets
    typ = body.type if body.type in _LINK_INVERSE else "relates"
    t.links = [l for l in (t.links or []) if l.get("ticketId") != other.id] + [{"ticketId": other.id, "type": typ}]
    other.links = [l for l in (other.links or []) if l.get("ticketId") != t.id] + [{"ticketId": t.id, "type": _LINK_INVERSE[typ]}]
    log_activity(db, type="linked", actor_email=user["email"], entity_kind="ticket",
                 entity_id=t.id, entity_code=t.code, entity_title=t.subject, detail=f"linked {other.code} ({typ.replace('_', ' ')})")
    db.commit()
    db.refresh(t)
    return _with_latest_comment(db, t, user, ticket_to_dict(t))


@router.delete("/task-tickets/{ticket_id}/links/{target_id}", dependencies=[Depends(require_ticket_desk)])
def remove_ticket_link(ticket_id: str, target_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    # Sep 30 review: this took no user, so the desk grant alone let anyone
    # unlink tickets in another company, and nothing recorded who did it.
    # Both rows locked in id order, like add_ticket_link - two unlinks of the
    # same pair from either end cannot deadlock.
    locked = {}
    for tid in sorted({ticket_id, target_id}):
        locked[tid] = (db.query(models.TaskTicket).filter(models.TaskTicket.id == tid)
                       .with_for_update().first())
    t = locked.get(ticket_id)
    if t is None:
        raise HTTPException(404, "Ticket not found")
    _require_ticket_participant(db, user, t)
    had = any(l.get("ticketId") == target_id for l in (t.links or []))
    t.links = [l for l in (t.links or []) if l.get("ticketId") != target_id]
    other = locked.get(target_id) if target_id != ticket_id else None
    if other:
        _require_ticket_participant(db, user, other)
        other.links = [l for l in (other.links or []) if l.get("ticketId") != ticket_id]
    if had:
        log_activity(db, type="unlinked", actor_email=user["email"], entity_kind="ticket",
                     entity_id=t.id, entity_code=t.code, entity_title=t.subject,
                     detail=f"unlinked {other.code if other else target_id}")
    db.commit()
    db.refresh(t)
    return _with_latest_comment(db, t, user, ticket_to_dict(t))


ESCALATE_COOLDOWN_MIN = 30


def _company_admins(db: Session, company_id: str) -> list:
    """Administrators whose company scope admits this company (a Global Admin
    always does) - the escalation bell's audience."""
    import auth
    from routers.task_util import admin_emails
    out = []
    for e in dict.fromkeys((x or "").strip().lower() for x in admin_emails(db)):
        if not e:
            continue
        who = {"email": e, "level": auth.level_for(e, db)}
        if auth.company_ok(company_id, auth.company_scope(who, db)):
            out.append(e)
    return out


# ── Escalate - a distress flare, not a priority bump: alerts the department
#    head that this ticket needs instant care (Pranshu, Sep 8 2026) ───────────
@router.post("/task-tickets/{ticket_id}/escalate")
def escalate_ticket(ticket_id: str, background_tasks: BackgroundTasks,
                    user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The assignee or a manager - whoever is actually working the ticket -
    can raise this any time it's open. The requester is different: escalating
    before the SLA is even due would just be "I'm impatient," not "this is
    overdue" - so for them it's gated on the SLA actually being breached
    (Pranshu, Sep 10 2026, reinstating that carve-out). It no longer touches
    priority; it mails the department the ticket is ABOUT
    (the department's head, HrDepartment.lead_email, and the desk's backup,
    TicketDepartment.backup_email) that the ticket needs urgent attention. A department with no
    head on file falls back to the company's ticket agents via
    notify_ticket_event's own recipient resolution, so it's never emailed to
    nobody."""
    t = _ticket_or_404(db, ticket_id, lock=True, confidential=True)   # the cooldown check is a read-then-write
    _require_ticket_participant(db, user, t)
    email = (user["email"] or "").lower()
    is_requester = (t.requester_email or "").lower() == email
    is_assignee = (t.assignee_email or "").lower() == email
    privileged = _ticket_privileged(db, t, user)
    # Closed-status check first: a requester hitting this on a closed ticket
    # should hear "already closed," not a confusing SLA-gate 403 - and
    # _sla_breached itself always reads a closed ticket as never breached, so
    # checking access first would never let them reach this message at all.
    if t.status in ("resolved", "closed"):
        raise HTTPException(400, "This ticket is already closed out - nothing to escalate")
    if not (is_assignee or privileged or (is_requester and _sla_breached(t))):
        if is_requester:
            raise HTTPException(403, "You can escalate once the SLA due date has passed - it hasn't yet.")
        raise HTTPException(403, "Only the requester or assignee can escalate this ticket")
    # One flare per ticket per ESCALATE_COOLDOWN_MIN: every escalation mails
    # the department head and bells the company's administrators, and a
    # repeated click was a spam cannon.
    since = (datetime.now(timezone.utc) - timedelta(minutes=ESCALATE_COOLDOWN_MIN)).isoformat()
    recent = (db.query(models.TaskActivity.id)
              .filter(models.TaskActivity.entity_kind == "ticket", models.TaskActivity.entity_id == t.id,
                      models.TaskActivity.type == "escalated", models.TaskActivity.at >= since).first())
    if recent is not None:
        raise HTTPException(429, f"This ticket was escalated in the last {ESCALATE_COOLDOWN_MIN} minutes - "
                                 "the department head has already been alerted.")

    t.modified_at = now_iso()
    log_activity(db, type="escalated", actor_email=user["email"], entity_kind="ticket",
                 entity_id=t.id, entity_code=t.code, entity_title=t.subject,
                 detail="Escalated - flagged for the department head's urgent attention")
    _notify_participants(db, t, user["email"], kind="ticket_escalated",
                         title="Ticket Escalated", body=f"{ticket_no(t.code)} · {t.subject} needs urgent attention")
    # The administrators of THIS ticket's company - not every company's
    # ("admins" fanned out across the company wall).
    told = _ticket_participants(t) | {email}
    for admin in _company_admins(db, t.company_id or ""):
        if admin not in told:
            task_notify(db, kind="ticket_escalated", for_email=admin, title="A Ticket Was Escalated",
                        body=f"{ticket_no(t.code)} · {t.subject}",
                        ticket_id=t.id, nexus_action={"view": "tickets", "label": "View Ticket"})
    db.commit()
    db.refresh(t)
    background_tasks.add_task(notify_ticket_event, t.id, "escalated", user["email"])
    return _with_latest_comment(db, t, user, ticket_to_dict(t))


@router.get("/task-tickets/my-access")
def my_ticket_access(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Is the caller on the service desk? Drives whether the UI offers the desk
    queues and Send for Approval.

    Its own endpoint because the desk list lives in the notification settings,
    and those are manager+ only - an agent who is not a manager could not read
    their own membership from there. Returns booleans rather than the roster:
    knowing whether YOU are on it is not the same as being handed everyone who
    is. The backend re-checks on every action regardless; this only decides what
    to render.

    `onDesk`  - the queues are your work (drives To Route / To Assign).
    `canAct`  - you may step in on a ticket (drives Send for Approval).

    They differ for an administrator who is not on the roster: they can still
    unstick a ticket, but the desk's queues are not their inbox.

    Plus the caller's desk ROLE and its named capabilities (ticket_roles.py) -
    `role`, `deskAccess`, `canWorkQueue`, `canReadInternal`, `canAssign`,
    `canDelete`, `canManageDesk` - so the screens show exactly what the server
    will allow instead of re-deriving it from the module grants."""
    return {"onDesk": _on_desk(db, user), "canAct": _is_agent(db, user),
            "privileged": _ticket_privileged(db, None, user),
            **ticket_roles.capabilities(user, db)}


# ── Desk access rule (admin): legacy / explicit - see ticket_roles.py ─────────
class DeskAccessBody(BaseModel):
    deskAccess: str


def _require_administrator(user: dict) -> None:
    import auth
    if user.get("level", 0) < auth._LEVELS["administrator"]:
        raise HTTPException(403, "Only an administrator can change who works the service desk.")


@router.get("/task-tickets/desk-access")
def get_desk_access(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The current rule, and who would lose desk access (or drop from
    supervisor to agent) if it were switched to explicit."""
    _require_administrator(user)
    mode = ticket_roles.desk_access_mode(db)
    changes = ticket_roles.access_changes(db, ticket_roles.EXPLICIT) if mode != ticket_roles.EXPLICIT else []
    return {"deskAccess": mode, "explicitChanges": changes}


@router.put("/task-tickets/desk-access")
def put_desk_access(body: DeskAccessBody, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    _require_administrator(user)
    try:
        ticket_roles.set_desk_access_mode(db, body.deskAccess, user["email"])
    except ValueError as e:
        raise HTTPException(400, str(e))
    return get_desk_access(user=user, db=db)


# ── Notification settings + delivery log (admin) ──────────────────────────────
@router.get("/task-tickets/notify/settings", dependencies=[Depends(require_ticket_supervisor)])
def get_ticket_notify_settings(user: dict = Depends(require_manager), db: Session = Depends(get_db)):
    return get_notify_settings(db)


@router.put("/task-tickets/notify/settings", dependencies=[Depends(require_ticket_supervisor)])
def put_ticket_notify_settings(patch: dict, user: dict = Depends(require_manager), db: Session = Depends(get_db)):
    # Email to ticket (Oct 2026): the support mailbox is never the Tasks one,
    # and a default department must be one of that company's.
    import auth
    import scoped_settings
    import ticket_inbound
    import ticket_notify
    # The row lock first (11/02/2026): every read below - the change check,
    # the stored default departments merged in - sees the current value, so
    # two supervisors saving at once never lose each other's changes.
    ticket_notify.lock(db)
    try:
        patch = ticket_notify.clean(patch)
        # The mail plumbing is the Super Administrators' (Neil, 11/02/2026);
        # the form sends its whole copy back, so only a CHANGE is refused.
        if (scoped_settings.changed_keys(get_notify_settings(db), patch, ("fromMailbox", "replyTo", "defaultCc"))
                and not auth.is_global_admin(user, db)):
            raise PermissionError("Only a Super Administrator can change the sending mailbox, the reply-to "
                                  "address or Always CC.")
        # Who new tickets go to: other companies' desks kept as stored, the
        # fallback desk and the ticket admin a Super Administrator's, and
        # only Nexus People on a roster.
        patch = ticket_notify.wall_rosters(db, user, patch, get_notify_settings(db))
        patch = ticket_inbound.clean_settings_patch(db, patch, user)
        return save_notify_settings(db, patch, user["email"])
    except PermissionError as e:
        raise HTTPException(403, str(e))
    except ValueError as e:
        raise HTTPException(400, str(e))


# ── Taxonomy settings (admin): SLA target hours + per-type intake fields ──────
# GET is read-only config every ticket submitter needs (ticketConfig.js's
# useTicketConfig runs for any employee opening the create-ticket form, not
# just managers) - gating it behind require_manager 401'd employees there,
# and api.js treats a 401 as a dead session and force-redirects to login,
# which looked like Nexus randomly logging people out (Sep 17 2026).
@router.get("/task-tickets/taxonomy/settings")
def get_ticket_taxonomy_settings(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    return _walled_taxonomy(db, user, ticket_taxonomy.get_config(db))


def _walled_taxonomy(db: Session, user: dict, cfg: dict) -> dict:
    """The config as this caller may see it. Who a topic's tickets go to is
    the desk's business: a caller off the desk sees no default assignees at
    all, and a desk caller none for a company outside their company wall."""
    import auth
    desk = _has_desk_grant(user, db)
    scope = auth.company_scope(user, db) if desk else set()
    if desk and scope is None:
        return cfg
    for g in cfg.get("helpTopics") or []:
        for tp in g.get("topics") or []:
            if tp.get("defaultAssignees"):
                kept = ({c: e for c, e in tp["defaultAssignees"].items() if auth.company_ok(c, scope)}
                        if desk else {})
                if kept:
                    tp["defaultAssignees"] = kept
                else:
                    tp.pop("defaultAssignees", None)
    return cfg


def _guard_topic_assignees(db: Session, user: dict, patch: dict) -> None:
    """Help-topic default assignees in a taxonomy save (Oct 2026).

    Another company's entries can never be dropped by this caller's save:
    they were never shown (_walled_taxonomy), so they are put back onto the
    topic they belong to - found by ticket_taxonomy.match_stored_topics,
    which follows a topic through a rename and through the Help Topics
    screen re-sending "orphan" groups with some department names filtered
    out. Only a topic removed outright takes them with it (there is nothing
    left for them to assign).

    A person newly named must be an active desk agent of that company. An
    unchanged entry is not re-checked: someone who left is caught when a
    ticket arrives (ticket_auto_assign logs the gap), and must not block
    every other edit to the topics until it is fixed."""
    import auth
    # `helpTopicsFor`: the changed departments only, the same group shape.
    groups = patch.get("helpTopicsFor") if "helpTopicsFor" in patch else patch.get("helpTopics")
    if not isinstance(groups, list):
        return
    # Off the desk: nothing was shown, so nothing may be set or cleared.
    scope = auth.company_scope(user, db) if _has_desk_grant(user, db) else set()
    stored = ticket_taxonomy.get_config(db).get("helpTopics") or []
    matches = ticket_taxonomy.match_stored_topics(stored, groups)
    for gi, g in enumerate(groups):
        if not isinstance(g, dict):
            continue
        for ti, tp in enumerate(g.get("topics") or []):
            if not isinstance(tp, dict):
                continue
            before = dict((matches.get((gi, ti)) or {}).get("defaultAssignees") or {})
            incoming = tp.get("defaultAssignees")
            incoming = dict(incoming) if isinstance(incoming, dict) else {}
            out = {}
            for cid, email in incoming.items():
                cid = str(cid or "").strip()
                email = str(email or "").strip().lower()
                if not cid or not email:
                    continue
                if not auth.company_ok(cid, scope):
                    continue   # not theirs to set - restored from `before` below
                if email != before.get(cid) and not ticket_auto_assign.desk_agent_for(db, email, cid):
                    raise HTTPException(400, ticket_auto_assign.not_agent_reason(db, email, _company_name(db, cid)))
                out[cid] = email
            for cid, email in before.items():
                if not auth.company_ok(cid, scope):
                    out[cid] = email
            if out:
                tp["defaultAssignees"] = out
            else:
                tp.pop("defaultAssignees", None)


@router.get("/task-tickets/desk-agents")
def list_desk_agents(company_id: str = "", user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Who may be a default assignee for `company_id` (Oct 2026): the active
    desk agents of that company, exactly as ticket_auto_assign.desk_agent_for
    judges them - so the settings pickers offer nobody a save would refuse.
    Manager+, like the screens that set a default; a 403 (not
    require_manager's 401, which api.js reads as a dead session)."""
    import auth   # company wall: another company's desk is 404
    if user.get("level", 0) < 3:
        raise HTTPException(403, "Manager access or above is required.")
    if not company_id:
        raise HTTPException(422, "company_id is required.")
    auth.assert_company(company_id, user, db)
    # Only people who could hold a desk role are checked: a tasks / tickets
    # grant through an Access Group, or an administrator role.
    emails = {r.email for r in db.query(models.NexusRole)
              .filter(models.NexusRole.role.in_(["administrator", "owner"])).all() if r.email}
    rows = (db.query(models.NexusGroupMember.email, models.NexusGroup.allowed_modules)
            .join(models.NexusGroup, models.NexusGroup.id == models.NexusGroupMember.group_id).all())
    for email, mods in rows:
        if any(p.strip().partition(":")[0] in ("tasks", "tickets") for p in (mods or "").split(",")):
            emails.add(email)
    out = []
    for email in {(e or "").strip().lower() for e in emails if e}:
        if ticket_auto_assign.desk_agent_for(db, email, company_id):
            out.append({"email": email, "name": _name_of(db, email)})
    return sorted(out, key=lambda p: (p["name"].lower(), p["email"]))


@router.put("/task-tickets/taxonomy/settings")
def put_ticket_taxonomy_settings(patch: dict, user: dict = Depends(require_manager), db: Session = Depends(get_db)):
    # Desk settings belong to supervisors. Under the legacy rule this stays
    # what it always was (any manager); under explicit the manager must also
    # supervise the desk.
    if (ticket_roles.desk_access_mode(db) == ticket_roles.EXPLICIT
            and not ticket_roles.can_manage_desk(user, db)):
        raise HTTPException(403, "Only a ticket supervisor can change the desk's settings.")
    ticket_taxonomy.lock(db)   # the guard reads the same stored topics the save merges into
    _guard_topic_assignees(db, user, patch)
    try:
        return _walled_taxonomy(db, user, ticket_taxonomy.save_config(db, patch, user["email"]))
    except ticket_taxonomy.SlaHoursError as e:
        raise HTTPException(422, str(e))
    except ticket_taxonomy.TaxonomyError as e:
        raise HTTPException(400, str(e))


def _log_scope(db: Session, user: dict, q, ticket_col):
    """A delivery log confined to the caller's companies: rows about tickets
    (deleted ones included - the log outlives them) inside the wall. A
    Global Admin, or walls off, sees every row.

    Never a row about a confidential (Ask HR) ticket: its email subjects and
    Teams messages are HR's, not the desk's (ticket_confidential)."""
    hidden = ticket_confidential.confidential_ids(db)
    if hidden:
        q = q.filter(~ticket_col.in_(sorted(hidden)))
    scope = ticket_roles.company_scope(user, db)
    if scope is None:
        return q
    T_ = models.TaskTicket
    return (q.execution_options(include_deleted=True)
            .join(T_, T_.id == ticket_col)
            .filter(func.coalesce(T_.company_id, "").in_(sorted(scope))))


@router.get("/task-tickets/notify/log", dependencies=[Depends(require_ticket_supervisor)])
def get_ticket_notify_log(ticket_id: str = "", status: str = "", limit: int = 20, offset: int = 0,
                          user: dict = Depends(require_manager), db: Session = Depends(get_db)):
    # The stored email bodies are for retries, not this list - never loaded here.
    q = _log_scope(db, user, db.query(models.TicketEmailLog).options(defer(models.TicketEmailLog.html)),
                   models.TicketEmailLog.ticket_id)
    if ticket_id:
        q = q.filter(models.TicketEmailLog.ticket_id == ticket_id)
    if status:
        q = q.filter(models.TicketEmailLog.status == status)
    total = q.count()
    rows = q.order_by(models.TicketEmailLog.created_at.desc()).offset(offset).limit(min(limit, 500)).all()
    return {"rows": [{
        "id": r.id, "ticketId": r.ticket_id, "ticketCode": r.ticket_code, "eventType": r.event_type,
        "eventVersion": r.event_version, "recipient": r.recipient, "recipientRole": r.recipient_role,
        "subject": r.subject, "status": r.status, "graphMessageId": r.graph_message_id,
        "conversationId": r.conversation_id, "attempts": r.attempts, "error": r.error,
        "createdAt": r.created_at, "updatedAt": r.updated_at,
    } for r in rows], "total": total}


@router.get("/task-tickets/notify/teams-log", dependencies=[Depends(require_ticket_supervisor)])
def get_ticket_teams_dm_log(ticket_id: str = "", sent: str = "", limit: int = 200,
                            user: dict = Depends(require_manager), db: Session = Depends(get_db)):
    """Same shape as get_ticket_notify_log, for the Teams DM queue
    (_queue_requester_teams_dm / teams_post.py) - lets the desk see whether a
    queued row delivered, and if not, why (send_error), without DB access.
    `sent`: "1" or "0" to filter, blank for both."""
    q = _log_scope(db, user, db.query(models.TicketTeamsMessage), models.TicketTeamsMessage.ticket_id)
    if ticket_id:
        q = q.filter(models.TicketTeamsMessage.ticket_id == ticket_id)
    if sent in ("0", "1"):
        q = q.filter(models.TicketTeamsMessage.sent == int(sent))
    rows = q.order_by(models.TicketTeamsMessage.created_at.desc()).limit(min(limit, 500)).all()
    return [{
        "id": r.id, "ticketId": r.ticket_id, "agentEmail": r.agent_email, "requesterEmail": r.requester_email,
        "chatId": r.chat_id, "sent": bool(r.sent), "attempts": r.attempts, "lastTryAt": r.last_try_at,
        "sendError": r.send_error, "createdAt": r.created_at, "kind": r.kind or "dm",
    } for r in rows]


# ── Email to ticket: the inbound log (Oct 2026, ticket_inbound.py) ────────────
@router.get("/task-tickets/inbound/log", dependencies=[Depends(require_ticket_supervisor)])
def get_ticket_inbound_log(outcome: str = "", limit: int = 100, offset: int = 0,
                           user: dict = Depends(require_manager), db: Session = Depends(get_db)):
    """What the support mailbox has handed us and what became of it - the
    answer to "I emailed support and nothing happened": `reason` says which
    check refused it. Supervisors only, inside their company wall: a row about
    a ticket follows that ticket's company, a row that became nothing follows
    the sender's company (an unknown sender's row is a Global Admin's)."""
    E = models.TicketInboundEmail
    q = db.query(E)
    hidden = ticket_confidential.confidential_ids(db)   # a reply to an Ask HR ticket is HR's
    if hidden:
        q = q.filter(~func.coalesce(E.ticket_id, "").in_(sorted(hidden)))
    scope = ticket_roles.company_scope(user, db)
    if scope is not None:
        T_ = models.TaskTicket
        people = [e.lower() for (e,) in db.query(models.NexusEmployee.work_email)
                  .filter(func.coalesce(models.NexusEmployee.company, "").in_(sorted(scope))).all() if e]
        q = (q.execution_options(include_deleted=True)
             .outerjoin(T_, T_.id == E.ticket_id)
             .filter(or_(func.coalesce(T_.company_id, "").in_(sorted(scope)) & (E.ticket_id != ""),
                         (func.coalesce(E.ticket_id, "") == "") & func.lower(E.from_email).in_(people))))
    if outcome:
        q = q.filter(E.outcome == outcome)
    total = q.count()
    rows = q.order_by(E.processed_at.desc()).offset(max(0, offset)).limit(max(1, min(limit, 100))).all()
    codes = {}
    ids = [r.ticket_id for r in rows if r.ticket_id]
    if ids:
        codes = {i: c for i, c in db.query(models.TaskTicket.id, models.TaskTicket.code)
                 .execution_options(include_deleted=True).filter(models.TaskTicket.id.in_(ids)).all()}
    return {"rows": [{
        "id": r.id, "ticketId": _nz(r.ticket_id), "ticketCode": codes.get(r.ticket_id, "") if r.ticket_id else "",
        "commentId": _nz(r.comment_id), "from": r.from_email, "subject": r.subject,
        "status": r.status, "outcome": r.outcome, "reason": r.reason, "matchedBy": r.matched_by,
        "attachmentCount": r.attachment_count or 0, "receivedAt": r.received_at,
        "processedAt": r.processed_at, "authSummary": r.auth_summary or "",
    } for r in rows], "total": total}


@router.post("/task-tickets/inbound/drain", dependencies=[Depends(require_ticket_supervisor)])
def drain_ticket_inbox(user: dict = Depends(require_manager), db: Session = Depends(get_db)):
    """One pass now instead of waiting for the minute loop - how a supervisor
    checks a new mailbox works. A plain `def`, so FastAPI runs its blocking
    Graph calls in a threadpool, never on the event loop. Uses the saved
    settings and the same switch and lock as the loop."""
    import leader
    import ticket_inbound
    # Only the deployed API reads the mailbox (a laptop must never take the
    # live support mailbox's mail).
    if not leader.is_deployed_worker():
        raise HTTPException(409, "Only the deployed Nexus API reads the support mailbox.")
    try:
        return ticket_inbound.drain_once(db)
    except Exception as e:
        # Surfaced, not swallowed: on a new mailbox this is usually a missing
        # Mail.ReadWrite grant, and "500" would not say so.
        raise HTTPException(502, f"Could not read the support mailbox: {e}")

