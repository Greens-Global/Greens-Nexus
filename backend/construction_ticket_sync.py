"""Tickets <-> Jobs, two-way status (Neil, 11/03/2026, plan
https://claude.ai/artifact/B5jm924fPPQ85AEDjBoSHr, phase 2): Tickets ARE the
maintenance work orders; a ticket gets a Job ("Start Job") when it needs a
crew, materials or more than a day. The link is a ConstructionJobLink row
(kind 'ticket'). The ticket keeps its SLA, its queue and its needs-reply
flag.

ONE place, wired in database.py like feature_request_sync and cubby_tasks,
so EVERY path that moves either record syncs - never a per-route call:

  job -> complete       each linked ticket still open is Resolved AFTER the
                        job's commit, through the desk's own Mark Resolved
                        path (routers.tickets.update_ticket, as the person
                        who completed the job): the resolution note naming
                        the job, the history line, the requester's bell
                        "Your Ticket Was Resolved", the unread dot
                        (requester_update_at), the resolved email and Teams
                        message (notify_ticket_event, sent off the request).
                        Only tickets that person may act on (the desk's
                        own _may_patch_ticket / edit scope - a refusal leaves
                        the ticket as it was and is printed); never an Ask HR
                        ticket; a Resolved / Closed one is left alone.
  ticket reopened       a linked job that was Complete goes back to Active
  (Resolved / Closed    inside the same flush (the job is Construction's own
   -> anything open)    row; its activity line names the ticket by number,
                        never its subject). A job On Hold or Archived stays.

Nothing else moves: a resolved ticket does not complete its job (Neil /
coordinator, 11/03/2026), and a job put back to Active reopens nothing.

Said out loud (12/29/2026). A ticket the completer could not resolve used to
stay open with only a line in the server log: the job now keeps a line, the
ticket's history says the job is done, and its assignee gets one bell. A
ticket that is also on another job still under way is left for that job. A
job a reopened ticket puts back to Active is no longer "closed out"
(construction_closeout.reopen) and its managers are told.

The same hook carries a job's own changes to its task project and meeting
notes (construction_tasks.carry_job_changes) - the one place every save of a
job passes through.

Why the resolve waits for the commit: inside a flush nothing may send mail
or open a second session, and the desk's path needs both. Because it runs
as an ordinary ticket save in its own session, every other hook - the
workflows observer, feature_request_sync, a maintenance PM sync - sees that
status change in that save's flush like any desk resolve, whatever order
the hooks are wired in.

Property tickets (property_links rule 5): resolving one makes it the
property's maintenance record, exactly like the desk's Mark Resolved; the
property link is never re-pointed and nothing is deleted. Errors are printed
and swallowed: a sync never fails the save that set it off.
"""
from __future__ import annotations

import threading
from datetime import datetime, timezone

from sqlalchemy import event, inspect

FROM_TICKET = "_nx_status_from_ticket"  # on a job this hook reopened
CLOSED = ("resolved", "closed")
_PENDING = "construction_ticket_sync_resolve"   # session.info: [(job id, job name, actor email)]
_MARKED = "construction_ticket_sync_marked"


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _old(obj, attr: str):
    hist = getattr(inspect(obj).attrs, attr).history
    if not hist.has_changes():
        return None
    return hist.deleted[0] if hist.deleted else ""


def _links(session, models, *, project_id: str = "", ticket_id: str = ""):
    L = models.ConstructionJobLink
    q = session.query(L).filter(L.kind == "ticket", L.ended_at == "")
    q = q.filter(L.project_id == project_id) if project_id else q.filter(L.ref_id == ticket_id)
    return q.all()


def _mark(session, obj, flag: str) -> None:
    """Flag a row this hook wrote (so its own change is not echoed back);
    the flag is cleared after the flush either way."""
    setattr(obj, flag, True)
    session.info.setdefault(_MARKED, []).append((obj, flag))


# ── job complete -> its tickets resolved (after the commit) ─────────────────

def _in_thread(fn, *a, **kw) -> None:
    """Run the email / Teams sends off the request (BackgroundTasks' job, but
    there is no response to hang them on here). Tests swap SEND for inline."""
    threading.Thread(target=fn, args=a, kwargs=kw, daemon=True).start()


SEND = _in_thread


class _Later:
    """BackgroundTasks for update_ticket: queued sends go to SEND."""
    def add_task(self, fn, *a, **kw):
        SEND(fn, *a, **kw)


def resolve_tickets_for(job_id: str, job_name: str, actor_email: str) -> int:
    """Resolve the open tickets linked to a job that completed, each through
    the desk's update_ticket as `actor_email`, in a session of its own.
    Returns how many were resolved."""
    import models
    import task_automation
    from database import SessionLocal
    from fastapi import HTTPException
    from routers import tickets as tk
    db = SessionLocal()
    n = 0
    try:
        user = task_automation._person_user(db, actor_email) if actor_email else None
        if not user or user.get("external"):
            print(f"[construction-ticket-sync] job {job_id}: no person to resolve its tickets as ({actor_email!r})")
            return 0
        ids = [lk.ref_id for lk in _links(db, models, project_id=job_id)]
        for tid in ids:
            # No include_confidential: an Ask HR ticket is never in reach here.
            t = db.query(models.TaskTicket).filter(models.TaskTicket.id == tid).first()
            if t is None or (t.status or "") in CLOSED or (t.deleted_at or ""):
                continue
            other = _other_live_job(db, models, tid, job_id)
            if other is not None:
                # Also on a job still under way: that job's finish resolves it.
                _left_open(db, models, job_id, job_name, t, actor_email,
                           f"it is also on the job {other.name or ''}".rstrip(), tell=False)
                continue
            try:
                tk.update_ticket(t.id, tk.TicketUpdate(
                    status="resolved", resolution="done",
                    resolution_note=f"The job {job_name} was completed in Construction."[:2000]),
                    _Later(), user=user, db=db)
                n += 1
            except HTTPException as e:   # not this person's to resolve, or the desk refuses it
                db.rollback()
                print(f"[construction-ticket-sync] ticket {tid} left open: {e.detail}")
                _left_open(db, models, job_id, job_name, t, actor_email, "the ticket desk resolves it")
            except Exception as e:   # noqa: BLE001 - one ticket never stops the rest
                db.rollback()
                print(f"[construction-ticket-sync] ticket {tid}: {e}")
    finally:
        db.close()
    return n


def _other_live_job(db, models, ticket_id: str, job_id: str):
    """Another job this ticket is on that is not finished, or None."""
    P = models.ConstructionProject
    ids = [lk.project_id for lk in _links(db, models, ticket_id=ticket_id) if lk.project_id != job_id]
    if not ids:
        return None
    for j in db.query(P).filter(P.id.in_(ids), P.deleted_at == "").all():
        if (j.status or "active") in ("active", "on_hold") and not j.archived:
            return j
    return None


def _left_open(db, models, job_id: str, job_name: str, t, actor_email: str, why: str, tell: bool = True) -> None:
    """A ticket the finished job did not resolve, said where people look
    (12/29/2026): a line on the job, a line in the ticket's history and -
    `tell` - one bell for the ticket's assignee. News, not an ask of
    Construction's: the ticket is the desk's to close. Commits; never raises."""
    import uuid
    try:
        from routers.task_util import log_activity
        code = t.code or "the ticket"
        db.add(models.ConstructionActivity(
            id=str(uuid.uuid4()), project_id=job_id, entity_kind="project", entity_id=job_id,
            type="ticket_left_open", actor_email=actor_email or "", at=_now(),
            detail=f"ticket {code} was left open - {why}"))
        log_activity(db, type="job_completed", actor_email=actor_email or "", entity_kind="ticket", entity_id=t.id,
                     entity_code=t.code or "", entity_title=t.subject or "",
                     detail=f"The job {job_name} was completed in Construction. This ticket was left open - {why}.")
        who = (t.assignee_email or "").strip().lower()
        if tell and who and who != (actor_email or "").strip().lower():
            import construction_notify
            construction_notify.bell(
                db, kind="job_done_ticket_open", recipient=who, ref_id=f"{job_id}:{t.id}",
                title="Job Complete, Ticket Still Open", requested_by=actor_email or "",
                body=f"{job_name} is complete in Construction. Ticket {code} is still open - resolve it once the work is confirmed.",
                label="Open Job", sub=f"project:{job_id}", company=getattr(t, "company_id", "") or "")
        db.commit()
    except Exception as e:   # noqa: BLE001 - saying so never fails the job's own save
        db.rollback()
        print(f"[construction-ticket-sync] ticket {getattr(t, 'id', '')} left-open note: {e}")


# ── ticket reopened -> its Complete job back to Active (inside the flush) ───

def _no_longer_closed_out(job) -> None:
    """A job that leaves Complete is not closed out any more, so it can be
    closed out again (construction_closeout.reopen - the one rule; its two
    keys are cleared here only until that function is there to call)."""
    try:
        import construction_closeout
        fn = getattr(construction_closeout, "reopen", None)
    except Exception:   # noqa: BLE001
        fn = None
    if fn is not None:
        fn(job)
        return
    state = dict(getattr(job, "closeout", None) or {})
    if state.get("closedOutAt") or state.get("closedOutBy"):
        state.pop("closedOutAt", None)
        state.pop("closedOutBy", None)
        job.closeout = state


def _tell_managers(session, models, job, ticket, actor_email: str) -> None:
    """One bell for each of the job's reviewers: their finished job is Active
    again and why. Rows are added to the flush under way (construction_notify
    .bell flushes, which a flush cannot do); a person's earlier one for this
    job is rewritten in place."""
    import uuid
    import construction_notify
    N = models.NexusNotification
    code = ticket.code or "its ticket"
    title = "Job Is Active Again"
    body = f"{job.name or 'A job'} went back to Active: ticket {code} was reopened."[:500]
    skip = (actor_email or "").strip().lower()
    for who in construction_notify.reviewers(session, job):
        who = (who or "").strip().lower()
        if not who or who == skip:
            continue
        row = (session.query(N).filter(N.recipient == who, N.ref_id == job.id,
                                       N.type == "construction_job_reopened").first())
        if row is None:
            session.add(N(id=str(uuid.uuid4()), type="construction_job_reopened", recipient=who, title=title,
                          body=body, ref_id=job.id, item_name="", requested_by=actor_email or "",
                          action=construction_notify._open_action("Open Job", f"project:{job.id}"),
                          actioned=False, read_by="", company=getattr(job, "company_id", "") or "",
                          created_at=_now()))
        else:
            row.title, row.body, row.read_by, row.closed_by, row.actioned, row.created_at = title, body, "", "", False, _now()


def reopen_jobs_for(session, ticket, actor_email: str = "") -> int:
    """Put a Complete job back to Active when its ticket is reopened."""
    import models
    import uuid
    if (getattr(ticket, "confidential_desk", "") or ""):
        return 0
    P = models.ConstructionProject
    n = 0
    ids = [lk.project_id for lk in _links(session, models, ticket_id=ticket.id)]
    for job in (session.query(P).filter(P.id.in_(ids), P.deleted_at == "").all() if ids else []):
        if (job.status or "active") != "complete":
            continue
        _mark(session, job, FROM_TICKET)
        job.status = "active"
        job.modified_at = _now()
        _no_longer_closed_out(job)
        try:
            _tell_managers(session, models, job, ticket, actor_email)
        except Exception as e:   # noqa: BLE001 - a bell never fails the ticket's save
            print(f"[construction-ticket-sync] job {job.id} reopened, managers not told: {e}")
        # The ticket by its number only - the job's readers may not see the ticket.
        session.add(models.ConstructionActivity(
            id=str(uuid.uuid4()), project_id=job.id, entity_kind="project", entity_id=job.id,
            type="reopened", actor_email=actor_email or "", at=_now(),
            detail=f"back to Active - its ticket {ticket.code or ''} was reopened".replace("  ", " ")))
        try:
            import workflows
            workflows.emit(session, "job.status_changed", subject=job, actor=actor_email or "",
                           changes={"status": ("complete", "active")}, extra={"reason": "ticket_reopened"})
        except Exception:   # noqa: BLE001 - emit never raises; belt and braces
            pass
        n += 1
    return n


def wire(session_factory) -> None:
    @event.listens_for(session_factory, "before_flush")
    def _job_ticket_status(session, _ctx, _instances):
        import models
        for obj in list(session.dirty):
            try:
                if isinstance(obj, models.ConstructionProject):
                    try:
                        import construction_tasks
                        with session.no_autoflush:
                            construction_tasks.carry_job_changes(session, obj)
                    except Exception as e:   # noqa: BLE001 - the job's own save stands
                        print(f"[construction-ticket-sync] job {getattr(obj, 'id', '')} not carried to Tasks: {e}")
                    if getattr(obj, FROM_TICKET, False):
                        continue
                    old = _old(obj, "status")
                    if old is None or old == obj.status or (obj.status or "") != "complete":
                        continue
                    session.info.setdefault(_PENDING, []).append(
                        (obj.id, obj.name or "", getattr(obj, "_nx_actor", "") or ""))
                elif isinstance(obj, models.TaskTicket):
                    old = _old(obj, "status")
                    if old is None or old == obj.status:
                        continue
                    if (old or "") in CLOSED and (obj.status or "") not in CLOSED:
                        with session.no_autoflush:
                            reopen_jobs_for(session, obj, getattr(obj, "_nx_actor", "") or "")
            except Exception as e:   # noqa: BLE001 - a status sync must never fail the save
                print(f"[construction-ticket-sync] {type(obj).__name__} {getattr(obj, 'id', '')}: {e}")

    @event.listens_for(session_factory, "after_flush_postexec")
    def _clear_marks(session, _ctx):
        for obj, flag in session.info.pop(_MARKED, []):
            try:
                setattr(obj, flag, False)
            except Exception:   # noqa: BLE001
                pass

    @event.listens_for(session_factory, "after_commit")
    def _resolve_after_commit(session):
        pending = session.info.pop(_PENDING, [])
        seen = set()
        for job_id, name, actor in pending:
            if job_id in seen:
                continue
            seen.add(job_id)
            try:
                resolve_tickets_for(job_id, name, actor)
            except Exception as e:   # noqa: BLE001 - never fail the job's own save
                print(f"[construction-ticket-sync] job {job_id}: {e}")

    @event.listens_for(session_factory, "after_rollback")
    def _forget(session):
        session.info.pop(_PENDING, None)
