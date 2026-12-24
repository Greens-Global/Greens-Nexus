"""Time clock: the punch reminders (punch_reminders.py, Dec 2026).

"Time to clock in" (clock_in_reminder) and "Time to clock out"
(clock_out_reminder) go to the worker themself, ref_id
`<email>:<work date>:<start>`. The live punch route settles them
(punch_reminders.settle_on_punch); this check catches a punch that arrived
another way - a manager's Add Time, an approved missed-punch request, a
punch-out fix with the real (earlier) end time.

A clock-in reminder is answered by any live clock-in stamped or recorded
after the bell rang; a clock-out reminder once the person is no longer
clocked in (their newest live punch is an out), or by a live clock-out
recorded after the bell. Anything else is still owed.
"""
from bell_reconcile import check


def _where(N):
    import punch_reminders
    return N.type.in_((punch_reminders.NOTIF_IN, punch_reminders.NOTIF_OUT))


@check("punch_reminder", _where)
def _punch_reminder(db, row, memo):   # noqa: ARG001 - the check signature
    import models
    import punch_reminders
    em = (row.recipient or "").strip().lower()
    since = (row.created_at or "")[:19]
    if not em or not since:
        return None
    P = models.TimePunch
    kind = "in" if row.type == punch_reminders.NOTIF_IN else "out"
    answered = (db.query(P.id)
                .filter(P.employee_email == em, P.voided == 0, P.kind == kind,
                        (P.at >= since) | (P.created_at >= since)).first())
    if answered is not None:
        return False
    if kind == "out":
        last = (db.query(P).filter(P.employee_email == em, P.voided == 0)
                .order_by(P.at.desc()).first())
        if last is None or last.kind == "out":
            return False
    return True
