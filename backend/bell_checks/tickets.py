"""Ticket asks settle once the ticket moves on (Neil, 12/10/2026, plan
https://claude.ai/artifact/9jMyb2Anwm4GsbekLNvpjt).

The asks, what names their record and when the person owes nothing more:

  task_ticket_reply      "Elena Ruiz Replied" (ticket_bells, `ref_id` = the
      ticket) - the desk answered: the server's needsReply
      (routers/tickets._needs_reply over the PUBLIC thread) is false - or the
      ticket is closed / gone, or no longer the recipient's. A reply written
      AFTER it was resolved is still owed (Neil, 12/31/2026).
  task_ticket_follow_up  "No Answer From ... in 2 Days" (ticket_bells, the
      ticket) - the ticket left waiting, its follow-up day moved ahead
      (ticket_followup.due), it is resolved / closed / gone, or no longer the
      recipient's.
  task_ticket_sla_breach "SLA Breached on 2 Tickets" (ticket_sla._upsert_bell,
      `ref_id` = ticket-sla-breach:<day>, one row a person a day) - every
      ticket it lists (`action.slaBreaches`) no longer applies to the
      recipient: resolved / closed / gone, its first reply given, its
      resolution deadline moved back into the future, or it is held by
      someone else (the recipient is neither its assignee nor its
      department lead).
  task_ticket_needs_assignment - three titles, one type (`ref_id` = the
      ticket): "New Ticket to Assign" ends once it has an owner, is done or
      waits for an approval; "Ticket Needs Approval Routing" once an approver
      is named or nothing waits for one; a batch's ("Batch at ...: 3 New
      Tickets", no single ticket) once every ticket of it is past both.
  task_ticket_needs_approval "A Ticket Needs Your Approval" - it was decided,
      or sent to someone else.
  task_ticket_overdue    the overdue reminder (`action.ticketIds`) - no
      listed ticket is still open with them, as its assignee or its lead.

"Took Over" / "Handed ... to" (task_ticket_handed_off) is news and is left.
NOTHING here changes a ticket - it never closes, resolves or reopens one.

The ticket is read with include_confidential=True: the check reads its own
record for a notice already sent to that person and shows nothing new. Ask
HR tickets never get a reply or follow-up bell (ticket_bells refuses one);
their SLA breach bell (assignee or HR) settles by the same rule.

A settled bell does not stop the next one: ticket_bells.upsert rewrites and
re-opens its one row, and the breach rollup starts a new row of the day once
the old one is actioned.
"""
from __future__ import annotations

import json
import re

from sqlalchemy.orm import object_session

import bell_settle
import ticket_bells
import ticket_sla
from bell_reconcile import _action, check

REPLY = ticket_bells.bell_type("ticket_reply")
FOLLOW_UP = ticket_bells.bell_type("ticket_follow_up")
BREACH = ticket_sla.BELL_TYPE
TO_ASSIGN = ticket_bells.bell_type("ticket_needs_assignment")
TO_APPROVE = ticket_bells.bell_type("ticket_needs_approval")
OVERDUE = ticket_bells.bell_type("ticket_overdue")
ROUTING_TITLE = "Ticket Needs Approval Routing"   # routers/tickets._notify_triage
DONE = ticket_sla.DONE_STATUSES


def _low(s) -> str:
    return (s or "").strip().lower()


def ticket(db, ticket_id: str):
    """The ticket, Ask HR ones included (see above); None when it is gone."""
    import models
    if not ticket_id:
        return None
    T = models.TaskTicket
    return db.query(T).execution_options(include_confidential=True).filter(T.id == ticket_id).first()


def _live(t) -> bool:
    return t is not None and (t.status or "open") not in DONE


# ── The asks, one rule each ──────────────────────────────────────────────────

def reply_owed(db, row, memo=None):
    from routers.tickets import _latest_comments, _needs_reply
    t = ticket(db, row.ref_id)
    if t is None or (t.status or "") == "closed":
        return False if row.ref_id else None
    if _low(t.assignee_email) != _low(row.recipient):
        return False                                  # handed to someone else
    latest = _latest_comments(db, False, ticket_id=t.id).get(t.id)
    return _needs_reply(t, latest)


def follow_up_owed(db, row, memo=None):
    import ticket_followup
    t = ticket(db, row.ref_id)
    if not _live(t):
        return False if row.ref_id else None
    if _low(t.assignee_email) != _low(row.recipient):
        return False
    if not ticket_followup.is_parked(t.status):
        return False                                  # back with the desk: its own clock now
    if (t.approval_status or "") == "pending":
        return None                                   # held for an approval - not ours to judge
    return ticket_followup.due(t)


def _breach_applies(db, t, kinds, me: str, memo: dict):
    """One listed ticket: still breached for this person? True / False / None."""
    import ticket_confidential
    import ticket_overdue
    if not _live(t):
        return False
    assignee = _low(t.assignee_email)
    if assignee and assignee != me:
        lead = ""
        if not ticket_confidential.is_confidential(t):
            key = ("lead", t.id)
            if key not in memo:
                memo[key] = ticket_overdue._lead_of(db, t)[0]
            lead = memo[key]
        if lead != me:
            return False                              # someone else holds it
    out = []
    for k in kinds or ():
        if k == "first_response":
            out.append(not (t.first_response_at or "") and ticket_sla.first_response_applies(t))
        elif k == "resolution":
            due = ticket_sla.parse(t.sla_due_at or "")
            out.append(None if due is None else due <= ticket_sla.utcnow())
    if any(x is True for x in out):
        return True
    return False if out and all(x is False for x in out) else None


def breach_owed(db, row, memo=None):
    memo = memo if memo is not None else {}
    listed = _action(row).get("slaBreaches")
    if not isinstance(listed, list) or not listed:
        return None
    me = _low(row.recipient)
    answers = []
    for e in listed:
        if not isinstance(e, dict) or not e.get("id"):
            answers.append(None)
            continue
        answers.append(_breach_applies(db, ticket(db, str(e["id"])), e.get("kinds") or [], me, memo))
    if any(a is True for a in answers):
        return True
    return False if all(a is False for a in answers) else None


def _to_assign(t) -> bool:
    return _live(t) and not _low(t.assignee_email) and (t.approval_status or "") != "pending"


def _to_route(t) -> bool:
    return _live(t) and (t.approval_status or "") == "pending" and not _low(t.approver_email)


def _batch_tickets(db, row) -> list | None:
    """The tickets of a Batch Create notice: by the batch its ref_id names,
    else (rows from before it did) by the numbers in its words - a batch's
    codes run on from first to last."""
    import models
    from ticket_code import normalize
    T = models.TaskTicket
    if row.ref_id:
        b = db.get(models.TicketBatch, row.ref_id)
        return db.query(T).filter(T.id.in_(b.ticket_ids or [])).all() if b is not None else None
    codes = [normalize(c) for c in re.findall(r"#(\d+)", (row.body or "").split(" - ")[0])]
    if not codes:
        return None
    return db.query(T).filter(T.code >= codes[0], T.code <= codes[-1]).all()


def assignment_owed(db, row, memo=None):
    if (row.title or "").startswith("Batch"):
        found = _batch_tickets(db, row)
        return None if found is None else any(_to_assign(t) or _to_route(t) for t in found)
    if not row.ref_id:
        return None
    t = ticket(db, row.ref_id)
    return _to_route(t) if row.title == ROUTING_TITLE else _to_assign(t)


def approval_owed(db, row, memo=None):
    if not row.ref_id:
        return None
    t = ticket(db, row.ref_id)
    return (_live(t) and (t.approval_status or "") == "pending"
            and _low(t.approver_email) == _low(row.recipient))


def overdue_owed(db, row, memo=None):
    import ticket_overdue
    ids = _action(row).get("ticketIds") or ([row.ref_id] if row.ref_id else [])
    if not ids:
        return None
    me = _low(row.recipient)
    for tid in ids:
        t = ticket(db, str(tid))
        if t is None or (t.status or "") in ticket_overdue.SKIP_STATUSES:
            continue
        if me in (_low(t.assignee_email), ticket_overdue._lead_of(db, t)[0]):
            return True
    return False


check("ticket_to_assign", lambda N: N.type == TO_ASSIGN)(assignment_owed)
check("ticket_to_approve", lambda N: N.type == TO_APPROVE)(approval_owed)
check("ticket_overdue", lambda N: N.type == OVERDUE)(overdue_owed)
check("ticket_reply", lambda N: N.type == REPLY)(reply_owed)
check("ticket_follow_up", lambda N: N.type == FOLLOW_UP)(follow_up_owed)
check("ticket_sla_breach", lambda N: N.type == BREACH)(breach_owed)


# ── The choke points ─────────────────────────────────────────────────────────
# Each settles only what its step ended; the next step's bell rung in the same
# save is another type (or is upserted after) and is never touched.

def recheck_breaches(db, ticket_id: str, recipients=None) -> int:
    """The open SLA breach rollups that list this ticket, asked again now."""
    from models import NexusNotification as N
    from sqlalchemy import or_
    if not ticket_id:
        return 0
    n = 0
    try:
        q = (db.query(N).filter(N.type == BREACH, or_(N.actioned == False, N.actioned.is_(None)),   # noqa: E712
                                N.action.like(f"%{json.dumps(ticket_id)}%")))
        if recipients is not None:
            q = q.filter(N.recipient.in_(sorted({_low(e) for e in recipients} - {""})))
        memo: dict = {}
        for row in q.all():
            if breach_owed(db, row, memo) is False:
                bell_settle.close(row)
                n += 1
    except Exception as e:   # noqa: BLE001 - a notice never costs the save
        print(f"[bell-tickets] breach {ticket_id}: {type(e).__name__}: {str(e)[:120]}")
    return n


def on_status(t) -> int:
    """ticket_sla.set_status's hook - every status write passes here:
    resolved / closed ends every ask on the ticket; waiting on the requester
    stops the clock, so nobody owes a reply (needsReply is false); a ticket
    that is no longer parked has no follow-up day."""
    import ticket_followup
    db = object_session(t)
    if db is None or not getattr(t, "id", ""):
        return 0
    status = t.status or ""
    if status in DONE:
        return (bell_settle.settle(db, ref_id=t.id, types=(REPLY, FOLLOW_UP, TO_ASSIGN, TO_APPROVE))
                + recheck_breaches(db, t.id))
    n = 0
    if status in ticket_sla.WAITING_STATUSES:
        n += bell_settle.settle(db, ref_id=t.id, types=(REPLY,))
    if not ticket_followup.is_parked(status):
        n += bell_settle.settle(db, ref_id=t.id, types=(FOLLOW_UP,))
    return n


def handed_away(db, t, prev_assignee: str) -> int:
    """The ticket left `prev_assignee`: their asks on it, theirs only."""
    prev = _low(prev_assignee)
    if not prev or prev == _low(t.assignee_email):
        return 0
    return (bell_settle.settle(db, ref_id=t.id, recipients=[prev], types=(REPLY, FOLLOW_UP))
            + recheck_breaches(db, t.id, recipients=[prev]))


def answered(db, t, author: str, internal: bool) -> int:
    """A public reply from anyone but the requester, once the first response
    is on record, is what makes needsReply false (_needs_reply)."""
    if internal or not (t.first_response_at or ""):
        return 0
    if _low(author) == _low(t.requester_email):
        return 0
    return (bell_settle.settle(db, ref_id=t.id, types=(REPLY,))
            + recheck_breaches(db, t.id))


def _settle_ended(db, t, kinds: dict) -> int:
    """The open notices about `t` of these {type: rule} whose rule now says
    nobody owes them. Only rows already stored: one rung in this same save is
    the next step's."""
    from models import NexusNotification as N
    from sqlalchemy import or_
    n = 0
    try:
        for row in (db.query(N).filter(N.ref_id == t.id, N.type.in_(list(kinds)),
                                       or_(N.actioned == False, N.actioned.is_(None))).all()):   # noqa: E712
            if kinds[row.type](db, row) is False:
                bell_settle.close(row)
                n += 1
    except Exception as e:   # noqa: BLE001 - a notice never costs the save
        print(f"[bell-tickets] {t.id}: {type(e).__name__}: {str(e)[:120]}")
    return n


def assigned(db, t) -> int:
    """The ticket got an owner: the desk's "New Ticket to Assign" bells."""
    return _settle_ended(db, t, {TO_ASSIGN: assignment_owed})


def approval_moved(db, t) -> int:
    """An approver was named or changed, the request was decided, or it no
    longer needs one: the desk's routing bells, and the ask of an approver it
    is no longer waiting on."""
    return _settle_ended(db, t, {TO_ASSIGN: assignment_owed, TO_APPROVE: approval_owed})
