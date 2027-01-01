"""What a Time Sheet says about a day somebody was out (Neil, 12/31/2026: "mark
this person as did not show today and it should show on their time card").

`DID_NOT_SHOW` is a Mark Out reason of its own: a manager or HR says the person
never came and nobody was told. It is stored like every other Mark Out (an
approved time off row, no punch, no pay), so the no-show alerts stop, but it is
NOT leave: attendance still counts the day as a no-show and the scorecard still
expects the hours (shift_attendance, workforce_scorecard). An employee can
never ask for it.
"""
from datetime import date, timedelta

import models

DID_NOT_SHOW = "Did Not Show"


def is_no_show(kind: str) -> bool:
    return (kind or "").strip().lower() == DID_NOT_SHOW.lower()


def is_mark_out(row) -> bool:
    """Filed as a Mark Out (timeclock._mark_out): one person filed and approved
    it in the same stroke. A request a manager filed and approved later is
    ordinary time off."""
    return (bool(row.requested_by) and row.requested_by == row.approver and bool(row.created_at)
            and row.created_at == row.decided_at and not (row.leave_kind or ""))


def by_day(db, email: str, start: str, end: str) -> dict:
    """{YYYY-MM-DD: label} for approved time off on [start, end]. Protected
    leave says only "Time Off"; a part of a day names its hours."""
    from routers.timeclock import _MISSED_LABELS, _hhmm12
    T = models.TimeOffRequest
    rows = (db.query(T).filter(T.employee_email == (email or "").strip().lower(), T.status == "approved",
                               T.start_date <= end, T.end_date >= start).order_by(T.start_date, T.created_at).all())
    out: dict = {}
    for r in rows:
        kind = (r.type or "other").strip()
        label = "Time Off" if (r.leave_kind or "") else _MISSED_LABELS.get(kind.lower(), kind.replace("_", " ").title())
        if r.start_time and r.end_time:
            label += f", {_hhmm12(r.start_time)} - {_hhmm12(r.end_time)}"
        d, last = date.fromisoformat(max(r.start_date, start)), date.fromisoformat(min(r.end_date, end))
        while d <= last:
            out[d.isoformat()] = f"{out[d.isoformat()]}; {label}" if d.isoformat() in out else label
            d += timedelta(days=1)
    return out
