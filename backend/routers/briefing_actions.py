"""Daily Briefing decisions from an email (see briefing_mail_actions.py).

Three kinds exist - task_approval, timeoff_approval, ticket_approval - the
Action Required rows that are a plain yes/no decision on someone else's
request.

A DECISION NEEDS A MICROSOFT SIGN-IN (12/09/2026, Neil: "Yes"). Two ways in:

  POST /briefing-actions/card   The Outlook card. Outlook signs every click
                                with a Microsoft Entra token naming who
                                clicked (routers/mail_actions.am_performer) -
                                that IS a sign-in, so the card still decides
                                in place.
  GET  /briefing-actions/page   A plain link (every other client). It no
                                longer decides anything: a forwarded email or
                                a shared mailbox is not the approver. It
                                sends the browser to Dashboard > Approvals
                                (`?mailLink=<token>`), where the app's normal
                                sign-in runs; the app then asks GET
                                /briefing-actions/open, which answers only
                                the person the link was sent to (anyone else
                                a 403 that names them), and opens that
                                request in Approvals. Nothing is decided until
                                the person presses Approve or Decline there,
                                through Approvals' own checks. A link sent
                                before this lands the same way, and so does a
                                confirm page already open (its POST).
"""
import asyncio
from datetime import datetime, timedelta, timezone
from urllib.parse import urlencode

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Request
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse
from sqlalchemy import func
from sqlalchemy.orm import Session

import auth
import briefing_mail_actions
import models
import task_mail_actions
from database import SessionLocal, get_db
from routers.mail_actions import _page, _perform, _user_for, am_performer

router = APIRouter(prefix="/briefing-actions", tags=["Briefing Actions"])

_KIND_LABELS = {"task_approval": "task", "timeoff_approval": "time off request",
                "ticket_approval": "ticket"}


def _execute(db, bt: BackgroundTasks, *, user: dict, kind: str, entity_id: str, action: str,
            note: str = "") -> tuple:
    """Applies the decision through the SAME endpoint function the app itself
    calls, so permission checks, notifications and activity behave exactly as
    they do in Nexus. Returns (subject, status) for the confirmation line."""
    status = "approved" if action == "approve" else "rejected"
    if kind == "task_approval":
        from routers import tasks as tasks_router
        t = db.query(models.Task).filter(models.Task.id == entity_id).first()
        if not t:
            raise HTTPException(404, "This task no longer exists.")
        if t.approval_status != "pending":
            raise HTTPException(409, f"Already {t.approval_status}.")
        # bt must be the SAME BackgroundTasks the response ends up carrying -
        # update_task queues the approval/rejection notification onto it
        # rather than sending inline, and a discarded instance means the task
        # owner is never told the decision was made.
        tasks_router.update_task(entity_id, tasks_router.TaskUpdate(approval_status=status),
                                 bt, user=user, db=db)
        return t.title or "This task", status
    if kind == "timeoff_approval":
        from routers import timeclock as timeclock_router
        # decide_timeoff's own require_team_write dependency only runs through
        # FastAPI's DI, which a direct Python call bypasses - so the level/
        # module threshold has to be checked here explicitly, or a manager
        # below it (who never sees an Approve button in the app either) could
        # still approve from the email. decide_timeoff's OWN scope check
        # (direct-report/company scope) still runs unconditionally below.
        timeclock_router.require_team_write(user=user, db=db)
        r = db.query(models.TimeOffRequest).filter(models.TimeOffRequest.id == entity_id).first()
        if not r:
            raise HTTPException(404, "This request no longer exists.")
        if r.status != "pending":
            raise HTTPException(409, f"Already {r.status}.")
        # decide_timeoff also refuses self-approval and, for a confidential
        # request, anyone but its approvers - so the type below is only ever
        # shown to someone allowed to see it.
        timeclock_router.decide_timeoff(entity_id, timeclock_router.TimeOffDecision(status=status),
                                        user=user, db=db)
        label = "Confidential time off" if timeclock_router._is_confidential(r) else r.type
        return f"{label} request", status
    if kind == "ticket_approval":
        from routers import tickets as tickets_router
        t = db.query(models.TaskTicket).filter(models.TaskTicket.id == entity_id).first()
        if not t:
            raise HTTPException(404, "This ticket no longer exists.")
        if (t.approval_status or "none") != "pending":
            raise HTTPException(409, f"Already {t.approval_status}.")
        # decide_approval fully re-checks "only the named approver (or an
        # administrator) may decide" inside its own body, unlike decide_timeoff
        # above - it does not lean on its require_ticket_desk DI dependency for
        # anything the decision itself needs (that dependency gates general
        # ticket-board access, a different, broader question), so no extra
        # explicit gate is required here. decide_approval also independently
        # enforces the reason-required-on-reject rule if the confirm page's own
        # required-field check is ever bypassed.
        tickets_router.decide_approval(entity_id, tickets_router.ApprovalBody(decision=action, note=note),
                                       bt, user=user, db=db)
        return t.subject or "This ticket", status
    raise HTTPException(400, "Unknown action")


# ── Outlook card (briefing_card.py) ──────────────────────────────────────
# Every button in the Outlook version of the briefing posts here: kind=decision
# (an Approve/Reject token from briefing_mail_actions) or kind=task (a task
# token from task_mail_actions, same actions as the task email card). The
# answer is the whole briefing card redrawn for the same window (d, s), so the
# email updates in place and everything else still pending stays in view.

def _card_error(message: str, status: int) -> JSONResponse:
    # Outlook shows CARD-ACTION-STATUS under the card when the call fails.
    return JSONResponse({"detail": message}, status_code=status,
                        headers={"CARD-ACTION-STATUS": message[:200]})


@router.post("/card")
async def card_action(request: Request, kind: str = "", token: str = "", action: str = "",
                      d: str = "", s: str = "", v: str = ""):
    if kind == "decision":
        info = briefing_mail_actions.verify_token(token)
        if info and info["kind"] == "refresh":
            info = None
    elif kind == "refresh":
        info = briefing_mail_actions.verify_token(token)
        if info and info["kind"] != "refresh":
            info = None
    elif kind == "task":
        info = task_mail_actions.verify_token(token)
    else:
        info = None
    if not info:
        return _card_error("This briefing's buttons have expired. Open Nexus to take this action instead.", 400)
    text = (await request.body()).decode("utf-8", "replace")
    # Everything below is blocking (JWKS fetch, DB, the routers it calls) -
    # off the event loop, per CLAUDE.md.
    if kind == "refresh":
        return await asyncio.to_thread(_card_refresh_sync, request, info, d, s, v)
    return await asyncio.to_thread(_card_action_sync, request, kind, info, action, text, d, s, v)


def _card_refresh_sync(request: Request, info: dict, briefing_date: str, since_iso: str, variant: str):
    """Outlook opening the email (autoInvokeAction - briefing_card.py): the
    card redrawn with only what still waits on its owner, nothing decided.
    Someone else opening a forwarded copy gets an error, so Outlook keeps the
    card it had - the owner's list is not theirs to see."""
    import daily_briefing
    db = SessionLocal()
    try:
        recipient = info["recipient"]
        if not auth.SKIP_AUTH:
            performer = am_performer(request.headers.get("authorization", ""), db)
            if (performer or "").lower() != (recipient or "").lower():
                return _card_error("This card belongs to someone else.", 403)
        card = _refreshed_card(db, daily_briefing, recipient, briefing_date, since_iso, "", variant,
                               always=True)
    except HTTPException as e:
        return _card_error(str(e.detail), e.status_code)
    finally:
        db.close()
    return JSONResponse(card, headers={"CARD-UPDATE-IN-BODY": "true"})


def _card_action_sync(request: Request, kind: str, info: dict, action: str, text: str,
                      briefing_date: str, since_iso: str, variant: str = ""):
    import daily_briefing
    db = SessionLocal()
    bt = BackgroundTasks()
    try:
        recipient = info["recipient"]
        if auth.SKIP_AUTH:
            performer = recipient   # laptop only: no Outlook to sign the call
        else:
            performer = am_performer(request.headers.get("authorization", ""), db)
        user = _user_for(request, performer, db)
        if kind == "decision" and _is_bundle(info):
            raise HTTPException(400, "Open this link in a browser to choose which requests to decide.")
        if kind == "decision":
            subject, status = _execute(db, bt, user=user, kind=info["kind"], entity_id=info["id"],
                                       action=info["action"], note=text)
            outcome = f"{subject} {status}"
        else:
            outcome = _perform(request, db, user=user, task_id=info["task_id"], action=action,
                               text=text, bt=bt)
        outcome = f"{outcome}. Done by you."
        if (performer or "").lower() != (recipient or "").lower():
            # A forwarded copy: the action ran as the person who clicked, but
            # the briefing's owner's list is not theirs to see.
            import briefing_card
            from app_url import app_url
            card = briefing_card.outcome_only_card(outcome, app_url())
        else:
            card = _refreshed_card(db, daily_briefing, recipient, briefing_date, since_iso, outcome, variant)
    except HTTPException as e:
        return _card_error(str(e.detail), e.status_code)
    finally:
        db.close()
    return JSONResponse(card, background=bt, headers={
        "CARD-UPDATE-IN-BODY": "true", "CARD-ACTION-STATUS": outcome[:200]})


def _refreshed_card(db, daily_briefing, recipient: str, briefing_date: str, since_iso: str,
                    outcome: str, variant: str = "", always: bool = False) -> dict:
    if variant == "weekly":
        # The Weekly Digest's card: its own Needs Your Attention rows, as of now.
        import weekly_digest
        today = daily_briefing._recipient_local_now(db, recipient).date()
        sections = weekly_digest.build_sections(db, recipient, today)
        return weekly_digest.card(sections, recipient, today, outcome, always=True)
    try:
        datetime.strptime(briefing_date, "%Y-%m-%d")
    except ValueError:
        briefing_date = datetime.now(timezone.utc).date().isoformat()
    if not since_iso:
        # An empty cursor would match every row ever - fall back to the same
        # first-run window a brand-new employee gets.
        since_iso = (datetime.now(timezone.utc) - timedelta(hours=daily_briefing.LOOKBACK_HOURS_FIRST_RUN)
                     ).strftime("%Y-%m-%dT%H:%M:%S")
    sections = daily_briefing.build_sections(db, recipient, since_iso, briefing_date)
    if variant == "quick":
        # Clicked on the Quick Actions card: redraw that card, not the full one.
        return daily_briefing.quick_card(sections, briefing_date, since_iso, outcome, email=recipient,
                                         always=always)
    emp = (db.query(models.NexusEmployee)
           .filter(func.lower(models.NexusEmployee.work_email) == recipient.lower()).first())
    return daily_briefing.outlook_card(
        db, recipient, ((emp.first_name if emp else "") or "").strip(), sections, briefing_date, since_iso,
        greeting=daily_briefing._greeting(daily_briefing._recipient_local_now(db, recipient)),
        logo_url=daily_briefing._logo_url(db), outcome=outcome)


def _who(db, email: str) -> str:
    email = (email or "").lower()
    if not email:
        return ""
    emp = (db.query(models.NexusEmployee)
           .filter(func.lower(models.NexusEmployee.work_email) == email).first())
    return (f"{emp.first_name or ''} {emp.last_name or ''}".strip() if emp else "") or email


def _decided_line(db, kind: str, entity_id: str) -> str:
    """"" while the item still waits on a decision - else one sentence saying
    where it stands (Neil, Oct 26: an email cannot change after it is sent,
    so a link to an already-approved request still read "Reject this time
    off request?"). GET /open hands it to the app, which says it instead of
    opening a request that no longer waits."""
    import daily_briefing
    if kind == "timeoff_approval":
        r = db.query(models.TimeOffRequest).filter(models.TimeOffRequest.id == entity_id).first()
        if not r:
            return "This request no longer exists."
        status, by, at = r.status, r.approver, r.decided_at
    elif kind == "ticket_approval":
        t = db.query(models.TaskTicket).filter(models.TaskTicket.id == entity_id).first()
        if not t:
            return "This ticket no longer exists."
        status, by, at = t.approval_status or "none", "", t.approval_decided_at
        if status == "none":
            return "This ticket no longer needs approval."
    elif kind == "task_approval":
        t = db.query(models.Task).filter(models.Task.id == entity_id).first()
        if not t:
            return "This task no longer exists."
        status, by, at = t.approval_status or "none", "", ""
        if status == "none":
            return "This task no longer needs approval."
    else:
        return ""
    if status == "pending":
        return ""
    words = {"changes_requested": "sent back for changes"}.get(status, status)
    line = f"Already {words}"
    if by:
        line += f" by {_who(db, by)}"
    if at:
        line += f" on {daily_briefing._fmt_date(str(at)[:10])}"
    return line + "."


def _ids(info: dict) -> list:
    """The request ids a token names - one, or several for a bundled row
    (daily_briefing._bundle_buttons joins them with commas)."""
    return [i for i in str(info.get("id") or "").split(",") if i]


def _is_bundle(info: dict) -> bool:
    return info["kind"] == "timeoff_approval" and len(_ids(info)) > 1


_EXPIRED = "<p>This link has expired. Open Nexus to take this action instead.</p>"


def _open_url(token: str) -> str:
    """Dashboard > Approvals in Nexus, carrying the link for the app to open
    once the person has signed in (frontend lib/mailLink.js)."""
    from app_url import app_url
    return f"{app_url()}/dashboard/approvals?{urlencode({'mailLink': token})}"


def _decision_token(token: str) -> dict | None:
    info = briefing_mail_actions.verify_token(token)
    return info if info and info["kind"] in _KIND_LABELS else None


@router.get("/page", response_class=HTMLResponse)
def action_page(token: str = ""):
    """The email's Approve / Reject link. It decides nothing (a link scanner,
    a forwarded copy and a shared mailbox all reach it): it opens the
    request in Nexus, behind the normal Microsoft sign-in."""
    if not _decision_token(token):
        return _page("Link Expired", _EXPIRED)
    return RedirectResponse(_open_url(token), status_code=302)


@router.post("/page", response_class=HTMLResponse)
async def action_page_submit(request: Request):
    """The old confirm page's button (a page opened before 12/09/2026): it
    no longer decides either - the same way into Nexus."""
    form = await request.form()
    token = str(form.get("token") or "")
    if not _decision_token(token):
        return _page("Link Expired", _EXPIRED)
    return RedirectResponse(_open_url(token), status_code=303)


# The Approvals rows (approvals_inbox.row keys) a decision link names.
_ROW_KINDS = {"task_approval": ("task_approval",), "ticket_approval": ("ticket_approval",),
              "timeoff_approval": ("time_off", "time_off_hr")}
_GROUPS = {"task_approval": "work", "ticket_approval": "work", "timeoff_approval": "timeoff"}


@router.get("/open")
def open_link(token: str = "", user: dict = Depends(auth.get_current_user), db: Session = Depends(get_db)):
    """Signed in: which request in Approvals the email's link names - only for
    the person it was sent to. Decides nothing; Approvals' own buttons do.
    A 403 (never a 401 - lib/session401.js) for anyone else."""
    info = _decision_token(token)
    if not info:
        raise HTTPException(410, "This link has expired. Open Approvals to find the request.")
    if user.get("real_email"):
        raise HTTPException(403, "Exit Act As, then open this link again.")
    recipient = (info["recipient"] or "").lower()
    if (user.get("email") or "").lower() != recipient:
        raise HTTPException(403, f"This link was sent to {_who(db, recipient)}. Sign in as them to act on it.")
    ids = _ids(info)
    kind = info["kind"]
    if kind == "timeoff_approval":
        reqs = db.query(models.TimeOffRequest).filter(models.TimeOffRequest.id.in_(ids)).all()
        reqs.sort(key=lambda r: r.start_date or "")
        pending = [r.id for r in reqs if r.status == "pending"]
        if not pending:
            decided = (_decided_line(db, kind, ids[0]) if len(ids) == 1 else
                       f"All {len(reqs)} requests have already been decided." if reqs else
                       "These requests no longer exist.")
        else:
            decided = ""
        ids = pending or ids
    else:
        decided = _decided_line(db, kind, ids[0]) if ids else "This request no longer exists."
    keys = [f"{rk}:{i}" for i in ids for rk in _ROW_KINDS[kind]]
    return {"kind": kind, "action": info["action"], "keys": keys, "group": _GROUPS[kind],
            "decided": decided, "label": _KIND_LABELS[kind]}


# Kept for main.py's CSRF exemption list.
PUBLIC_PATHS = ("/briefing-actions/page", "/briefing-actions/card")
