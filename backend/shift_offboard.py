"""When People offboards someone, their shifts AFTER THEIR LAST DAY leave
the schedule (hardening pass, Oct 15 2026; the cutoff is the last day, not
the server's date - 11/14/2026): published placements after it are marked
for removal (pending_delete - the team sees them go at the next share, like
any removal), drafts after it are deleted outright, and each is logged as
'removed' with the reason "offboarded" (shift_log). The last day and earlier
stay as the record of what was scheduled. Offboarding applies the morning
AFTER the last day, so cutting at "today" kept that morning's shift. Called from
routers/hr.apply_status_change in the same session as the items force-
return and the task handover; it never commits and never raises.

A Discard never brings them back (`after_they_left`, 12/30/2026).
"""
from datetime import date

from sqlalchemy import func

import models
import shift_log


def remove_future_shifts(db, email: str, actor: str, today: date = None, last_day: str = "") -> dict:
    """{pendingDelete, deleted} - what left the schedule for `email`: every
    shift after `last_day` (YYYY-MM-DD), else after `today`."""
    em = (email or "").strip().lower()
    out = {"pendingDelete": 0, "deleted": 0}
    if not em:
        return out
    cutoff = (last_day or "")[:10] if len(last_day or "") >= 10 else (today or date.today()).isoformat()
    rows = (db.query(models.ScheduledShift)
            .filter(func.lower(models.ScheduledShift.employee_email) == em,
                    models.ScheduledShift.work_date > cutoff)
            # Locked, as they are now (12/29/2026): a Share in flight published a draft that this then deleted outright.
            .order_by(models.ScheduledShift.id).populate_existing().with_for_update().all())
    for r in rows:
        if r.published:
            if r.pending_delete:
                continue
            r.pending_delete = 1
            shift_log.record(db, "removed", r, actor, before=shift_log.snapshot(r), reason="offboarded")
            out["pendingDelete"] += 1
        else:
            shift_log.record(db, "removed", r, actor, before=shift_log.snapshot(r), reason="offboarded")
            db.delete(r)
            out["deleted"] += 1
    return out


def after_they_left(db, rows) -> set:
    """Ids of the shifts in `rows` waiting to be removed that a Discard must
    not put back: the person has left and the day is after their last one.
    Discarding used to return them to the live schedule, where people who had
    left stood for weeks (12/30/2026). Only when EVERY People record for the
    address is Left - a rehire's shifts go back like anyone's."""
    from exit_statement import _left_entry
    marked = [r for r in rows if r.pending_delete and r.employee_email]
    if not marked:
        return set()
    E = models.NexusEmployee
    people: dict = {}
    for e in db.query(E).filter(func.lower(E.work_email).in_({r.employee_email.lower() for r in marked})).all():
        people.setdefault(e.work_email.lower(), []).append(e)
    last_day = {}
    for em, records in people.items():
        if all((e.status or "") == "offboarded" for e in records):
            left = [_left_entry(e) for e in records]
            last_day[em] = max((x.get("effectiveDate") or x.get("at") or "")[:10] for x in left) or date.today().isoformat()
    return {r.id for r in marked
            if r.employee_email.lower() in last_day and r.work_date > last_day[r.employee_email.lower()]}
