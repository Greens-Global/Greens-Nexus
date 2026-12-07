"""One main-bell row per ticket, updated in place (Neil, 12/05/2026 - the
Tickets redesign, "Nothing Is Missed").

Three notices a ticket's assignee must not miss ride the MAIN bell (a
`nexus_notifications` row with a named recipient, so the phone push follows
by itself - push.py):

  ticket_reply       - the requester answered ("Elena Ruiz Replied")
  ticket_handed_off  - the ticket was taken over or handed to someone else
  ticket_follow_up   - a parked ticket's follow-up day came (ticket_followup.py)

CLAUDE.md: one notification per workflow, updated in place - never one per
event. `upsert` keeps ONE row per kind, ticket and person: the next reply
rewrites it, puts it back on top unread, and queues its push the way a new
row's is queued (google_ads' budget bell does the same - the after_insert
hook pushes new rows only). Callers hold the ticket's row lock
(`with_for_update`), which is what stops two requests racing the dedupe; the
bell row is locked as well.

Never called for a confidential (Ask HR) ticket - `upsert` refuses one
itself, so a caller that forgets sends nothing rather than someone's HR
request to a lock screen.
"""
import json

from sqlalchemy.orm import Session

import models

KINDS = ("ticket_reply", "ticket_handed_off", "ticket_follow_up")
TITLE_MAX = 160
BODY_MAX = 500


def bell_type(kind: str) -> str:
    """The row's `type`, spelled like every other ticket bell (task_util.
    task_notify writes f"task_{kind}")."""
    return f"task_{kind}"


def clip(text: str, limit: int) -> str:
    text = " ".join((text or "").split())
    return text if len(text) <= limit else text[:limit - 3].rstrip() + "..."


def upsert(db: Session, *, kind: str, recipient: str, ticket, title: str, body: str):
    """The one `kind` bell for `ticket` and `recipient`: made, or rewritten in
    place and shown again. Does not commit. Returns the row, or None when
    nothing was sent (no recipient, a confidential ticket)."""
    import ticket_confidential
    from routers.task_util import gen_id, now_iso

    who = (recipient or "").strip().lower()
    if not who or kind not in KINDS or ticket_confidential.is_confidential(ticket):
        return None
    N = models.NexusNotification
    ntype = bell_type(kind)
    title, body = clip(title, TITLE_MAX), clip(body, BODY_MAX)
    # A row added earlier in this same request is not flushed yet (autoflush
    # is off), so the query below would not see it.
    row = next((o for o in db.new if isinstance(o, N) and o.type == ntype
                and o.recipient == who and o.ref_id == ticket.id), None)
    fresh = row is not None
    if row is None:
        row = (db.query(N).filter(N.type == ntype, N.recipient == who, N.ref_id == ticket.id)
               .order_by(N.created_at.desc()).with_for_update().first())
    now = now_iso()
    if row is None:
        row = N(id=gen_id(), type=ntype, recipient=who, title=title, body=body, ref_id=ticket.id,
                item_name="", requested_by="",
                action=json.dumps({"view": "tickets", "label": "View Ticket", "ticketId": ticket.id}),
                actioned=False, read_by="", company=getattr(ticket, "company_id", "") or "",
                created_at=now)
        db.add(row)   # push.py's after_insert hook queues the phone push
        return row
    row.title, row.body, row.read_by, row.closed_by, row.actioned = title, body, "", "", False
    row.created_at = now
    if not fresh:
        try:
            import push
            push.queue_push(db, [who], title, body, push._url_for(row), push._tag_for(row))
        except Exception as e:   # never let push break the bell
            print(f"[ticket-bells] push skipped: {e}")
    return row
