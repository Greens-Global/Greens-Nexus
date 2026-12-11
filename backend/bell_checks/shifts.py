"""Shifts: the asks a shift request rings (routers/shift_requests.py).

"Shift Request to Approve" goes to the deciders while a request is
pending_manager; "Shift Swap Request" / "Shift Offer Request" goes to the
teammate while it is pending_peer. Both carry `shift-request:<request id>`.
The module settles them where the request moves on (decide, the teammate's
answer, cancel, another request filling the shift, a publish or weather call
that changed the shift - shift_requests._settle_asks); this check catches
what those paths missed. Any other bell about a request is news.

A request still on the ask's step is owed (the Team > Requests inbox and
the Workday card keep it too); one past it, or gone, owes nothing. A
request whose shift day has passed owes nothing either (Neil, 12/11/2026):
there is no shift left to trade, and the approvals badge already leaves
it out (`approvals_inbox`, `shift_date >= today`) - the same rule here.
"""
from datetime import date

from bell_reconcile import _memo, check

_STEP = {}   # ask title -> the status the request holds while the ask is live


def _step_for(title: str) -> str:
    if not _STEP:
        from routers.shift_requests import APPROVE_ASK, PEER_ASKS
        _STEP[APPROVE_ASK] = "pending_manager"
        for t in PEER_ASKS:
            _STEP[t] = "pending_peer"
    return _STEP.get(title or "", "")


def _where(N):
    from routers.shift_requests import APPROVE_ASK, PEER_ASKS, REF_PREFIX
    return N.ref_id.like(f"{REF_PREFIX}%") & N.title.in_((APPROVE_ASK, *PEER_ASKS))


@check("shift_request", _where)
def _shift_request(db, row, memo):
    import models
    from routers.shift_requests import REF_PREFIX
    rid = (row.ref_id or "")[len(REF_PREFIX):]
    step = _step_for(row.title)
    if not rid or not step:
        return None
    r = _memo(memo, ("shift-request", rid),
              lambda: db.query(models.ShiftRequest).filter(models.ShiftRequest.id == rid).first())
    if r is None:
        return False                                  # the request is gone - nothing left to decide
    if (r.status or "") != step:
        return False                                  # decided, answered, canceled or ended by another
    if r.shift_date and r.shift_date < date.today().isoformat():
        return False                                  # the shift has passed - nothing left to trade
    if step == "pending_peer" and (r.target_email or "").lower() != (row.recipient or ""):
        return None                                   # not the teammate it waits on - not ours to judge
    return True
