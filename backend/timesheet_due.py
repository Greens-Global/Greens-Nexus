"""A person's OWN Time Sheets that are not finalized yet (Neil, 11/12/2026).

"When a pay period has come to an end, people need to finalize their time
sheet and submit it for approval" - and the reminder stays in their Daily
Briefing until the time sheet is finalized. ONE rule, read by:

  - the Daily Briefing (daily_briefing._timecard_rows: Action Required, and
    _timecard_update_rows: Updates for You while it is with the manager),
  - the Weekly Digest (it reads the briefing's Action Required rows),
  - My Briefing (the same rows) and the dashboard's My Work
    (my_work_sources._timesheet - the action states, in the briefing's words),
  - the bell (reminders.run_daily_scan: the period's last day and the day
    after it closes).

Who: everyone who keeps a Time Sheet - hourly (bi-weekly), salaried on
bi-weekly or monthly pay, and contractors (India contractors included) on
the calendar month. The period is the one their own Time Sheet shows
(timesheet_review.period_for) and "today" is their own local date
(timeclock._employee_today), so an India contractor's month ends at IST
midnight. Never: time-tracking exempt people (Settings > Access), anyone not
active or onboarding, a period with no punch in it (the rule the manager's
Time Sheets to Review list uses - timesheet_review.not_reviewed), a period
ending before timesheet_review.REVIEW_LAUNCH, or a finalized period.

How far back: the period that just closed, and the current one on its last
day - never an older closed period (Neil, 11/12/2026: "don't make old
periods that are closed show up"). The period that just closed stays every
day until it is finalized or the next period closes.

States (one per period):
  closes_today  the current period's last day, not sent yet
  submit        over, not sent (blocker = what stops Submit, '' when nothing)
  resubmit      the manager sent it back
  with_manager  sent; the manager reviews it (an update, not an action)
  correcting    HR unlocked it to correct it (an update)
A review out for the employee's signature ("signing") is the Nexus Sign row
(daily_briefing._esign_action_rows) and one HR changed after approval
("approved") is "Sign Your Updated Time Sheet" (_timesheet_review_rows) -
not repeated here.

Waiting on the signature (Pranshu, 12/01/2026): `unsigned` is the ONE list of
approved Time Sheets their employee has not signed - read by the employee's
daily bell (sign_bell_for) and clock-in question (sign_waiting, on
/timeclock/status) and, through `unsigned_by_reader`, by the manager's and
HR's Daily Briefing item (daily_briefing._unsigned_rows) and priority notice
(timesheet_alerts).
Nothing here signs, finalizes or blocks a punch.

`due_cached` keeps one person's answer for a minute (cache.timesheet_due,
dropped by every commit to a time sheet table) because My Work reloads often
and the hours on each row cost a time card computation.
"""
from __future__ import annotations

from datetime import date, datetime, timedelta, timezone

from sqlalchemy import or_
from sqlalchemy.orm import Session

from models import NexusEmployee, NexusNotification, TimePunch, TimesheetReview

LOOKBACK = 1                # closed periods looked at: the one that just closed, never older (Neil, 11/12/2026)
BELL_TYPE = "timecard_sign"  # the bell's notification type (kept from before 11/12/2026)

ACTION_STATES = ("closes_today", "submit", "resubmit")
UPDATE_STATES = ("with_manager", "correcting")


def _tsr():
    import timesheet_review
    return timesheet_review


def _tc():
    from routers import timeclock
    return timeclock


def _keeps_time_sheet(db: Session, email: str) -> bool:
    emp = db.query(NexusEmployee).filter(NexusEmployee.work_email == email).first()
    if emp is None or (emp.status or "active") not in ("active", "onboarding"):
        return False
    return not _tc().is_time_tracking_exempt(db, email)


def _periods(db: Session, email: str, today: str, lookback: int = LOOKBACK) -> list:
    """[(start, end, pay_type, is_current)] - the current period, then every
    closed one back to the review launch (at most `lookback` of them), oldest first."""
    tsr = _tsr()
    s, e, pt = tsr.period_for(db, email, today)
    out = [(s, e, pt, True)]
    for _ in range(lookback):
        prev = (date.fromisoformat(s) - timedelta(days=1)).isoformat()
        s, e, pt = tsr.period_for(db, email, prev)
        if e < tsr.REVIEW_LAUNCH:
            break
        out.append((s, e, pt, False))
    return list(reversed(out))


def _reviews(db: Session, email: str, floor: str) -> dict:
    """period_start -> the review timesheet_review.active_review would pick."""
    tsr = _tsr()
    live = tsr.ACTIVE + ("completed",)
    best: dict = {}
    for r in (db.query(TimesheetReview)
              .filter(TimesheetReview.employee_email == email, TimesheetReview.period_start >= floor).all()):
        if r.status not in live:
            continue
        cur = best.get(r.period_start)
        if cur is None or (r.created_at or "") > (cur.created_at or ""):
            best[r.period_start] = r
    return best


def _last_round(r: TimesheetReview, actions: tuple) -> dict:
    return next((x for x in reversed(list(r.rounds or [])) if x.get("action") in actions), {})


def due(db: Session, email: str, *, figures: bool = True, lookback: int = LOOKBACK) -> list:
    """The person's Time Sheets waiting on something, oldest first - one dict
    per period (see the module docstring). `figures`: also the hours, what
    blocks Submit, the approver's name and the Extra Time count (the bell
    needs none of them). `lookback`: how many closed periods to look at."""
    email = (email or "").strip().lower()
    if not email:
        return []
    tsr, tc = _tsr(), _tc()
    # Nobody who has not punched since the review launch has a period to
    # list - the cheap question first (most of the people a scan meets).
    punched = sorted({d for (d,) in db.query(TimePunch.local_date).distinct()
                      .filter(TimePunch.employee_email == email, TimePunch.voided == 0,
                              TimePunch.local_date >= tsr._lookback_floor()).all() if d})
    if not punched or not _keeps_time_sheet(db, email):
        return []
    today = tc._employee_today(db, email)
    periods = _periods(db, email, today, lookback)
    floor = periods[0][0]
    reviews = _reviews(db, email, floor)
    approver = None
    out = []
    for start, end, pay_type, current in periods:
        if current and today != end:
            continue            # still running, and not its last day
        if not any(start <= d <= end for d in punched):
            continue
        r = reviews.get(start)
        status = r.status if r is not None else ""
        if status in ("completed", "signing", "approved"):
            continue            # finalized, or the signature rows cover it
        if status != tsr.CORRECTING and tc._finalized_row(db, email, start, end):
            continue
        if not status:
            state = "closes_today" if current else "submit"
        elif status == "with_employee":
            state = "resubmit"
        elif status == "with_manager":
            state = "with_manager"
        elif status == tsr.CORRECTING:
            state = "correcting"
        else:
            continue
        row = {"start": start, "end": end, "payType": pay_type, "state": state, "current": current,
               "today": today, "reviewId": r.id if r is not None else ""}
        if state == "closes_today":
            row["since"] = f"{end}T00:00:00"
        elif state == "submit":
            row["since"] = f"{(date.fromisoformat(end) + timedelta(days=1)).isoformat()}T00:00:00"
        elif state == "resubmit":
            back = _last_round(r, ("sent_back",))   # send_back is the one way in
            row["since"], row["note"] = back.get("at") or r.updated_at or "", back.get("note") or ""
            row["sentBackBy"] = tsr.display_name(db, back["by"]) if back.get("by") else ""
        elif state == "with_manager":
            sent = _last_round(r, ("submitted", "resubmitted"))
            row["since"] = sent.get("at") or r.updated_at or ""
        else:
            row["since"] = _last_round(r, ("unlocked",)).get("at") or r.updated_at or ""
        if figures:
            if approver is None:
                mgr = tsr.manager_of(db, email)
                approver = (mgr, tsr.display_name(db, mgr) if mgr else "")
            row["approverEmail"], row["approver"] = approver
            if state in ACTION_STATES:
                card = tsr.card_for(db, email, start, end, pay_type)
                row["workedMin"] = int((card.get("totals") or {}).get("workedMin") or 0)
                # What Submit would refuse with; never on the last day itself,
                # when a shift may still be running.
                row["blocker"] = "" if current else tsr.submit_blocker(db, email, start, end)
                try:
                    from routers import extra_time
                    row["extraTimePending"] = extra_time.pending_count(db, email, start, end)
                except Exception:   # noqa: BLE001 - a count must never cost the reminder
                    row["extraTimePending"] = 0
        out.append(row)
    return out


def due_cached(db: Session, email: str) -> list:
    """due() with figures, kept a minute per person (cache.timesheet_due)."""
    import cache
    key = (email or "").strip().lower()
    return cache.timesheet_due.get_or_load(key, lambda: due(db, key))


# ── The bell ─────────────────────────────────────────────────────────────────

def bell_for(db: Session, email: str) -> dict | None:
    """The one Submit Your Time Sheet bell due for this person today, or None:
    on the period's last day ("closes today") and on the first day after it
    closed, while it has not been sent. ref_id is the period start (the last
    day) or `<start>:closed` (the day after), so each is sent once."""
    tsr = _tsr()
    for row in due(db, email, figures=False):
        today = row["today"]
        label = f"{tsr.us_date(row['start'])} - {tsr.us_date(row['end'])}"
        action = {"view": "timeclock", "sub": "timesheet", "email": (email or "").lower(),
                  "start": row["start"], "payType": row["payType"]}
        if row["state"] == "closes_today":
            return {"ref_id": row["start"], "action": action,
                    "body": f"Your time sheet for {label} closes today. After your last shift, review your "
                            "hours and submit it to your manager for approval."}
        day_after = (date.fromisoformat(row["end"]) + timedelta(days=1)).isoformat()
        if row["state"] == "submit" and today == day_after:
            return {"ref_id": f"{row['start']}:closed", "action": action,
                    "body": f"Your time sheet for {label} has closed. Review your hours and submit it to your "
                            "manager for approval so you are paid on time."}
    return None


def settle_bells(db: Session, email: str, start: str) -> int:
    """The Submit Your Time Sheet bells of one period are done once it is sent
    (or approved without being sent): the priority bar across the top of the
    screen goes away. Never raises (a savepoint, so a failed read cannot
    abort the caller's transaction); the caller commits."""
    try:
        sp = db.begin_nested()
    except Exception:   # noqa: BLE001
        return 0
    try:
        n = 0
        for row in (db.query(NexusNotification)
                    .filter(NexusNotification.type == BELL_TYPE,
                            NexusNotification.recipient == (email or "").lower(),
                            NexusNotification.ref_id.in_([start, f"{start}:closed"]),
                            or_(NexusNotification.actioned == False,  # noqa: E712
                                NexusNotification.actioned.is_(None))).all()):
            row.actioned = True
            n += 1
        sp.commit()
        return n
    except Exception:   # noqa: BLE001 - a bell must never cost a submission
        sp.rollback()
        return 0


# ── Waiting on the employee's signature ──────────────────────────────────────
# A Time Sheet the manager approved is final only once its employee signs it;
# unsigned, the signed copy is never made or filed (Pranshu, 12/01/2026).

SIGN_REF = ":sign"          # the daily Sign Your Time Sheet bell: ref_id = <period start>:sign


def _days_since(iso: str) -> int:
    try:
        at = datetime.fromisoformat((iso or "").replace("Z", "+00:00"))
    except ValueError:
        return 0
    if at.tzinfo is None:
        at = at.replace(tzinfo=timezone.utc)
    return max(0, (datetime.now(timezone.utc) - at).days)


def unsigned(db: Session, employee: str = "", *, paper: bool = False) -> list:
    """Approved Time Sheets their employee has not signed, longest wait first
    (everyone's, or one person's). `days` = whole days since it went to them.
    A card HR corrected is left out: it is accepted by itself after the wait
    (timesheet_review.accept_unsigned_corrections). `paper`: also the ones
    closed early to sign on paper, which HR finalizes."""
    tsr = _tsr()
    q = db.query(TimesheetReview).filter(TimesheetReview.status.in_(("signing", "approved")))
    if employee:
        q = q.filter(TimesheetReview.employee_email == employee.strip().lower())
    out = []
    for r in q.all():
        if tsr.in_correction(r):
            continue
        on_paper = tsr.closed_early_of(r).get("how") == "paper"
        if on_paper and not paper:
            continue    # closed early to sign on paper: nothing to sign in Nexus (12/16/2026)
        since = tsr._waiting_since(r)
        out.append({"reviewId": r.id, "email": (r.employee_email or "").lower(), "start": r.period_start,
                    "end": r.period_end, "payType": r.pay_type, "since": since, "days": _days_since(since), "paper": on_paper,
                    "managerEmail": (r.manager_email or "").lower(), "approvedBy": (r.agreed_by or "").lower()})
    return sorted(out, key=lambda u: u["since"])


def unsigned_by_reader(db: Session, *, reader: str = "", manager_days: int | None = None,
                       now: datetime | None = None, paper: bool = False) -> dict:
    """{reader's email: [their unsigned Time Sheets, longest wait first]} - ONE
    rule for who is told that somebody else has not signed (Neil, 12/28/2026),
    read by the Daily Briefing and the priority notice:

      - the employee's manager, `manager_days` after the approval (default
        UNSIGNED_WAIT_DAYS; the briefing asks from the day after). Not once
        the employee left - only HR can finish that one;
      - the company's HR contacts once they may finalize it without the
        signature (UNSIGNED_WAIT_DAYS, at once for someone who left), else
        the Super Administrators. `forHr` marks these.

    Never the person's own. `reader`: only theirs."""
    tsr, tc = _tsr(), _tc()
    from hr_access import hr_contacts
    reader = (reader or "").strip().lower()
    manager_days = tsr.UNSIGNED_WAIT_DAYS if manager_days is None else manager_days
    rows = unsigned(db, paper=paper)
    people = {(e.work_email or "").lower(): e for e in db.query(NexusEmployee).filter(
        NexusEmployee.work_email.in_({u["email"] for u in rows})).all()} if rows else {}
    hr_of: dict = {}

    def hr_for(company: str) -> list:
        if company not in hr_of:
            here = [e for e in hr_contacts(db, company) if not tsr._has_left(db, e)]
            if not here:
                from models import NexusRole
                here = sorted({(r.email or "").strip().lower() for r in
                               db.query(NexusRole).filter(NexusRole.role == "owner").all() if r.email})
            hr_of[company] = here
        return hr_of[company]

    out: dict = {}
    for u in rows:
        em, emp = u["email"], people.get(u["email"])
        if now is not None:
            try:
                at = datetime.fromisoformat((u["since"] or "").replace("Z", "+00:00"))
                at = at if at.tzinfo else at.replace(tzinfo=timezone.utc)
                u = {**u, "days": max(0, (now - at).days)}
            except ValueError:
                pass
        left = emp is not None and (emp.status or "active") not in ("active", "onboarding")
        told: dict = {}
        if not left and not u["paper"] and u["days"] >= manager_days:
            mgr = u["managerEmail"]
            if not mgr or tsr._has_left(db, mgr):
                mgr = tsr.manager_of(db, em)
            if mgr:
                told[mgr] = False
        if left or u["days"] >= tsr.UNSIGNED_WAIT_DAYS:
            told.update({h: True for h in hr_for((emp.company if emp is not None else "") or "")})
        told.pop(em, None)
        if reader:
            told = {r: v for r, v in told.items() if r == reader}
        if not told or tc._finalized_row(db, em, u["start"], u["end"]):
            continue
        for r, for_hr in told.items():
            out.setdefault(r, []).append({**u, "forHr": for_hr, "left": left})
    return out


def by_person(db: Session, rows: list) -> list:
    """One reader's rows (unsigned_by_reader) as one entry a person, longest
    wait first: {email, name, days, count, start, end, payType, since, left,
    what} - `what` = the period, or how many and the oldest."""
    tsr = _tsr()
    people: dict = {}
    for u in rows:
        people.setdefault(u["email"], []).append(u)
    out = []
    for em, us in people.items():
        u = us[0]
        span = f"{tsr.us_date(u['start'])} - {tsr.us_date(u['end'])}"
        out.append({**{k: u[k] for k in ("email", "days", "start", "end", "payType", "since", "left")},
                    "name": tsr.display_name(db, em), "count": len(us),
                    "what": span if len(us) == 1 else f"{len(us)} Time Sheets, the oldest {span}"})
    return out


def sign_waiting(db: Session, email: str) -> dict | None:
    """The person's own approved Time Sheet waiting on their signature (the
    longest wait), with the words a screen needs, or None."""
    email = (email or "").strip().lower()
    rows = unsigned(db, email) if email else []
    if not rows:
        return None
    tsr, u = _tsr(), rows[0]
    return {**u, "label": f"{tsr.us_date(u['start'])} - {tsr.us_date(u['end'])}",
            "approver": tsr.display_name(db, u["approvedBy"]) if u["approvedBy"] else ""}


def sign_bell_for(db: Session, email: str) -> dict | None:
    """The Sign Your Time Sheet bell due for this person today, or None: one a
    day from the day after it was approved until it is signed (the scan sends
    a ref_id once a day and ends yesterday's first - end_sign_bells)."""
    u = sign_waiting(db, email)
    if not u or u["days"] < 1:
        return None
    days = "1 day" if u["days"] == 1 else f"{u['days']} days"
    return {"ref_id": f"{u['start']}{SIGN_REF}", "start": u["start"],
            "action": {"view": "timeclock", "sub": "timesheet", "email": u["email"],
                       "start": u["start"], "payType": u["payType"]},
            "body": f"{u['approver'] or 'Your manager'} approved your time sheet for {u['label']} {days} ago and it "
                    "is still waiting for your signature. Sign it so it is final and your signed copy is filed."}


def end_sign_bells(db: Session, email: str, start: str) -> int:
    """The Sign Your Time Sheet bells of one period are done: a newer one is
    about to go out, or the card moved on (signed, sent back, finalized - every
    round, timesheet_review._round). No savepoint, so nothing is flushed: a
    round is recorded mid-change. The caller commits."""
    n = 0
    for row in (db.query(NexusNotification)
                .filter(NexusNotification.type == BELL_TYPE,
                        NexusNotification.recipient == (email or "").lower(),
                        NexusNotification.ref_id == f"{start}{SIGN_REF}",
                        or_(NexusNotification.actioned == False,  # noqa: E712
                            NexusNotification.actioned.is_(None))).all()):
        row.actioned = True
        n += 1
    return n
