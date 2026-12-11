"""A notice that asks someone to act is settled once the thing it asks about
has moved on (Neil, 12/10/2026: "We don't want stale notifications").

Plan: https://claude.ai/artifact/9jMyb2Anwm4GsbekLNvpjt . Most action notices
were never marked done when the thing they asked about was decided,
canceled, voided, expired or signed some other way, so they stayed on the
yellow bar until someone clicked them off. Three parts, one meaning of
"settled" (close()): `actioned` true, priority back to 0 and, for a notice
with a recipient, into that person's Closed list (Neil, 12/11/2026: the bell
shows only what is live; Restore brings it back). notify_rollup.resolve_rollup
closes the same way. Nothing is ever deleted, and nothing is settled by age
(Neil, 12/11/2026: "I don't think anything should auto clear") - only when the
record says nobody owes a move any more.

  1. settle() - the one helper. A module calls it where the thing moves on.
  2. wire() - a before_flush hook on SessionLocal that settles, whichever path
     moved the record (the feature_request_sync pattern):
       - a Nexus Sign envelope that is no longer out (signed by everyone,
         voided, declined, expired) settles every "Signature Required" for
         it; a signer who signed, approved, acknowledged or declined settles
         their own;
       - a policy signature (KbSignature) settles that person's "Please Sign
         a Policy" for the page;
       - a reimbursement whose status changes settles the notices of the step
         before (the module rings the next step's in the same save);
       - an HR packet (life event) voided or expired settles its asks;
         completed settles its signing-stage asks only - completion itself
         asks for the next step ("Enter Pay", "Start the Hiring Packet").
  3. bell_reconcile.py - the half-hourly check behind both, for the paths
     that write with a bulk UPDATE (no hook sees those) and the kinds whose
     state is not one row.

The hook queries the DATABASE for open notices; notices added in the same
save are still in session.new, so the next step's notice is never settled by
the save that rang it.
"""
from __future__ import annotations

from sqlalchemy import event, inspect, or_

# A Nexus Sign party is done with the envelope once it is in one of these.
PARTY_DONE = ("signed", "approved", "acknowledged", "declined")
SIGN_TITLE = "Signature Required:"          # routers/esign._notify_party
# hr_life_events: the asks that belong to the signing stage of a packet.
LIFE_SIGNING_ASKS = ("Ready to Verify -", "Sign Once -", "Needs Attention -", "Details Received -")
LIFE_DEAD = ("voided", "expired")
NEW_SIGNER = "new-signer:"                  # leaver_asks: "Pick a New Signer"


def _open(q, N):
    return q.filter(or_(N.actioned == False, N.actioned.is_(None)))   # noqa: E712


def close(row) -> None:
    """One notice settled: actioned, off the bar, and into its recipient's
    Closed list (Neil, 12/11/2026: the bell shows only what is live) -
    Restore there brings it back, the 30-day retention still applies. A
    broadcast (no recipient) has no one person to close it for, so it is
    only actioned."""
    row.actioned, row.priority = True, 0
    who = (row.recipient or "").strip().lower()
    if who:
        closed = [x for x in (row.closed_by or "").split(",") if x]
        if who not in closed:
            row.closed_by = ",".join(closed + [who])


def settle(db, *, ref_id: str, recipients=None, types=None, title_prefixes=None) -> int:
    """Settle the open notices about `ref_id` - only `recipients` when
    given (emails), only of `types` (notification types) and only whose
    title starts with one of `title_prefixes` when given. Returns how many.
    Never raises: a notice must never cost the save it rides on."""
    if not ref_id:
        return 0
    from models import NexusNotification as N
    try:
        q = _open(db.query(N).filter(N.ref_id == ref_id), N)
        if recipients is not None:
            who = sorted({(e or "").strip().lower() for e in recipients} - {""})
            if not who:
                return 0
            q = q.filter(N.recipient.in_(who))
        if types:
            q = q.filter(N.type.in_(list(types)))
        if title_prefixes:
            q = q.filter(or_(*[N.title.like(f"{p}%") for p in title_prefixes]))
        n = 0
        for row in q.all():
            close(row)
            n += 1
        return n
    except Exception as e:   # noqa: BLE001
        print(f"[bell-settle] {ref_id}: {type(e).__name__}: {str(e)[:160]}")
        return 0


def _changed(obj, attr: str):
    """(old, new) when `attr` changed in this flush, else None."""
    hist = getattr(inspect(obj).attrs, attr).history
    if not hist.has_changes():
        return None
    old = hist.deleted[0] if hist.deleted else None
    new = getattr(obj, attr)
    return None if old == new else (old, new)


def settle_for_flush(session) -> int:
    """What the hook does - kept callable for the tests."""
    import models
    n = 0
    for obj in list(session.dirty):
        if isinstance(obj, models.HrSignRequest):
            ch = _changed(obj, "status")
            if ch and (obj.status or "") != "pending":
                n += settle(session, ref_id=obj.id, title_prefixes=(SIGN_TITLE,))
                n += settle(session, ref_id=NEW_SIGNER + obj.id)
        elif isinstance(obj, models.HrSignParty):
            ch = _changed(obj, "status")
            if ch and (obj.status or "") in PARTY_DONE and obj.email:
                n += settle(session, ref_id=obj.request_id, recipients=[obj.email], title_prefixes=(SIGN_TITLE,))
            moved = _changed(obj, "email")
            if moved and moved[0]:
                # Change Signer (esign.reroute_party): the old signer's ask
                # goes, and so does the sender's "Pick a New Signer".
                n += settle(session, ref_id=obj.request_id, recipients=[moved[0]], title_prefixes=(SIGN_TITLE,))
                n += settle(session, ref_id=NEW_SIGNER + obj.request_id)
        elif isinstance(obj, models.ExpenseReimbursement):
            if _changed(obj, "status"):
                from routers.reimbursements import NOTIFY_TYPE
                n += settle(session, ref_id=obj.id, types=(NOTIFY_TYPE,))
        elif isinstance(obj, models.HrLifeEvent):
            ch = _changed(obj, "status")
            if ch and obj.status in LIFE_DEAD:
                n += settle(session, ref_id=obj.id)
            elif ch and obj.status == "completed":
                n += settle(session, ref_id=obj.id, title_prefixes=LIFE_SIGNING_ASKS)
    for obj in list(session.new):
        if isinstance(obj, models.KbSignature) and obj.user_email:
            n += settle(session, ref_id=obj.doc_id, recipients=[obj.user_email], types=("kb_sign_required",))
    return n


def wire(session_factory):
    @event.listens_for(session_factory, "before_flush")
    def _settle_moved_on(session, _ctx, _instances):
        try:
            settle_for_flush(session)
        except Exception as e:   # noqa: BLE001 - a notice must never fail the save
            print(f"[bell-settle] hook: {type(e).__name__}: {str(e)[:160]}")
