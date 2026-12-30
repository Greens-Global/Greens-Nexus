"""California vacation, what people do with it (Part 2; ca_vacation.py is the
arithmetic, docs/CA-Vacation.md the policy). Nothing here runs until a policy
is saved, and only for the people and days it covers:

  - a vacation request may not go past the hours the person will have on those
    days (shortage);
  - declining one asks whether it was for work needs. If it was, and the
    person is at or above their warning, HR gets a task: start a waiver, so
    they keep earning past the cap, or say why not (denied, decide);
  - notices, one a crossing: warning, cap reached, earning again (notify). The
    bell is written with the balance; the email goes from the loop;
  - the monthly report (report);
  - final pay: what is owed and by when, the alert to payroll the moment HR
    records the exit, and the payout on the ledger (final_pay, pay_out).

A waiver is logged on the ledger too, as a permanent row of 0 hours.
"""
from __future__ import annotations

import uuid
from datetime import date, timedelta
from fractions import Fraction
from html import escape

from fastapi import HTTPException
from sqlalchemy.orm import Session

import ca_vacation as cav
import leave_balances as lb
import models

DESK = {"view": "hr", "sub": "hr-time-off"}
TASK_TITLE = "Vacation Waiver Needs a Decision"
EXITS = {"view": "hr", "sub": "hr-offboarding"}
FINAL_TITLE = "Final Pay Due"
DUE_TITLE = "Vacation Waiver Due Before Payroll Closes"
REPORT_KEY = "leave.caVacationReport"
MAX_EMAIL_TRIES = 3
PAYROLL = ["charmi@greensglobal.com"]     # with the company's HR contact (Neil, 12/29/2026)


def _name(emp) -> str:
    return f"{emp.first_name or ''} {emp.last_name or ''}".strip() or emp.work_email


def _covered(db: Session, emp, day: str) -> tuple:
    """(cap, warning, annual hours) on a day; zeros when the policy does not
    cover the person then, or they are in their first year."""
    cfg = cav.config_on(cav.configs(db), day)
    start = lb._start(emp) if emp is not None else None
    if not cfg or start is None or not cav.governed(db, emp.work_email, emp)(day):
        return Fraction(0), 0, 0
    said = cav._value_on(emp.vacation_class or [], "eligible", day)
    if not (cav._eligible_now(db, emp, day) if said is None else said):
        return Fraction(0), 0, 0
    level = cav.level_on(cfg, start, date.fromisoformat(day))
    return cav.cap_of(cfg, level), level["warningHours"], level["annualHours"]


# ── Requests ────────────────────────────────────────────────────────────────

def _vacation_days(db: Session, row, emp) -> dict:
    """{day: vacation hours} the request draws on days the policy decides."""
    if not cav.configs(db) or emp is None:
        return {}
    full = float(lb.policy_for(db, emp.work_email, emp).get("hoursPerDay") or 8)
    # The request alone: no statuses, so nothing else is read.
    vac, _unpaid = cav._requests(db, emp.work_email, row.start_date, full, (), row)
    on = cav.governed(db, emp.work_email, emp)
    return {d: h for d, h in vac.items() if h and on(d)}


def shortage(db: Session, row, statuses=("approved", "pending")) -> dict | None:
    """The first pay period in which this request spends more than the person
    will have: {have, need, by}. None = it fits, or is not ours to say.
    Time earned by then counts; time already booked does not."""
    email = (row.employee_email or "").strip().lower()
    emp = lb.employee(db, email) if cav.configs(db) else None
    mine = _vacation_days(db, row, emp)
    today = lb._today(db, email) if mine else None
    if not mine or today.isoformat() < cav.configs(db)[0]["effectiveDate"]:
        return None
    # Later bookings count too: this one may not spend the hours they hold.
    last = max([row.end_date, *(d for (d,) in db.query(models.TimeOffRequest.end_date)
                                .filter(models.TimeOffRequest.employee_email == email,
                                        models.TimeOffRequest.status.in_(statuses)).all())])
    st = cav.statement(db, email, today, emp, through=last, extra=row, statuses=statuses)
    if st is None or st["missing"]:
        return None
    need = sum(mine.values())
    for p in st["periods"]:
        if p["end"] >= min(mine) and p["short"] > cav._EPS:
            return {"have": float(max(Fraction(0), need - p["short"])), "need": float(need), "by": row.start_date}
    return None


def check_request(db: Session, row, *, filing: bool = True) -> None:
    """Refuse a request that goes past the hours available on its days.
    Protected leave is never refused once filed (bereavement.py)."""
    if not filing and (row.leave_kind or ""):
        return
    got = shortage(db, row, ("approved", "pending") if filing else ("approved",))
    if got:
        raise HTTPException(400, f"Only {got['have']:.2f} vacation hours are free for {cav._us(got['by'])}, and this needs "
                                 f"{got['need']:.2f}. " + ("Shorten it, pick a later date or ask for unpaid time off."
                                                           if filing else "Decline it and ask them to shorten it."))


def asks_work_needs(db: Session, row) -> bool:
    """Must a decline say whether it was for work needs?"""
    if not cav.configs(db):
        return False
    emp = lb.employee(db, row.employee_email)
    today = lb._today(db, row.employee_email).isoformat()
    return bool(emp and _covered(db, emp, today)[2] and _vacation_days(db, row, emp))


def denied(db: Session, row, work_needs: bool | None, by: str) -> None:
    """Called with the decline, before it is saved: keeps the answer and gives
    HR the task when it was for work needs and the person is at or above their
    warning. Raises when the answer is missing."""
    if not asks_work_needs(db, row):
        return
    if work_needs is None:
        raise HTTPException(400, "Open this request in Nexus Approvals to decline it. It asks whether the reason is work needs.")
    row.denied_for_work = "yes" if work_needs else "no"
    if not work_needs:
        return
    email = row.employee_email.strip().lower()
    emp, today = lb.employee(db, email), lb._today(db, email)
    cap, warning, _annual = _covered(db, emp, today.isoformat())
    from routers import timeclock as tc
    # As things stand today: Time Sheets that wait to be finalized count.
    upto = (date.fromisoformat(tc._pay_period(today.isoformat())[0]) - timedelta(days=1)).isoformat()
    st = cav.statement(db, email, today, emp, through=upto, statuses=("approved",))
    if st is None or st["balance"] < warning or _live(db, email):
        return
    w = models.VacationWaiver(id=str(uuid.uuid4()), employee_email=email, status="open", request_id=row.id,
                              denied_on=today.isoformat(), created_by=by, created_at=lb._now())
    db.add(w)
    due = tc._pay_period(today.isoformat())[1]
    for to in _hr(db, email, by):
        tc._hr_notify(db, to, TASK_TITLE,
                      f"{_name(emp)}'s vacation {tc._when_of(row)} was declined for work needs. They have {float(st['balance']):.2f} hours "
                      f"and stop earning at {float(cap):g}. Decide by {cav._us(due)}, before this payroll closes: start a waiver so they "
                      "keep earning, or say why not.", ref_id=w.id, requested_by=by, action=DESK, priority=1)


# ── Waivers ─────────────────────────────────────────────────────────────────

def _hr(db: Session, email: str, actor: str = "") -> list:
    from routers import timeclock as tc
    return tc._hr_level_recipients(db, email, "") or tc._hr_level_recipients(db, email, actor)


def _live(db: Session, email: str):
    return (db.query(models.VacationWaiver).filter(models.VacationWaiver.employee_email == email,
                                                   models.VacationWaiver.status.in_(["open", "active"])).first())


def _log(db: Session, email: str, day: str, note: str, by: str) -> None:
    lb.add_entry(db, email, "vacation", 0, "waiver", day, note, by, sealed=True)


def _day(value: str, words: str) -> str:
    day = lb._valid_day(value)
    if not day:
        raise ValueError(words)
    return day


def start(db: Session, email: str, reason: str, by: str, from_day: str = "", waiver=None) -> models.VacationWaiver:
    """HR turns a waiver on, for the open task or by itself. It counts from
    the day the request was declined; below the cap it changes nothing until
    the cap is reached, so that day needs no date of its own."""
    reason = (reason or "").strip()
    if not reason:
        raise ValueError("Add a reason.")
    emp = lb.employee(db, email)
    day = waiver.denied_on if waiver is not None else _day(from_day, "Pick the date it starts.")
    if not _covered(db, emp, day)[0]:
        raise ValueError("The California vacation policy has no cap for this person on that day.")
    if waiver is None:
        if _live(db, email):
            raise ValueError("They already have a waiver, or one waiting for a decision.")
        waiver = models.VacationWaiver(id=str(uuid.uuid4()), employee_email=email, created_by=by, created_at=lb._now())
        db.add(waiver)
    waiver.status, waiver.starts_on, waiver.reason, waiver.created_by = "active", day, reason[:500], by
    _log(db, email, day, f"Cap waiver on: {reason[:300]}", by)
    _settle(db, waiver)
    db.flush()
    cav.sync(db, email, by)
    return waiver


def dismiss(db: Session, waiver, reason: str, by: str) -> None:
    if not (reason or "").strip():
        raise ValueError("Say why no waiver is needed.")
    waiver.status, waiver.reason, waiver.ended_by, waiver.ended_at = "dismissed", reason.strip()[:500], by, lb._now()
    _log(db, waiver.employee_email, waiver.denied_on, f"No cap waiver: {reason.strip()[:300]}", by)
    _settle(db, waiver)


def end(db: Session, waiver, ends_on: str, offered_from: str, offered_to: str, reason: str, by: str) -> None:
    """HR ends it once time off was offered, with the dates offered. The hours
    earned stay; the pay period it ends in is covered whole."""
    first, last = _day(offered_from, "Enter the dates offered."), _day(offered_to or offered_from, "Enter the dates offered.")
    day = _day(ends_on, "Pick the date it ends.")
    if last < first:
        raise ValueError("The dates offered end before they start.")
    if day < waiver.starts_on or day > lb._today(db, waiver.employee_email).isoformat():
        raise ValueError("A waiver ends between the day it started and today.")
    if not (reason or "").strip():
        raise ValueError("Add a reason.")
    waiver.status, waiver.ends_on, waiver.offered_dates = "ended", day, f"{cav._us(first)} - {cav._us(last)}"
    waiver.ended_by, waiver.ended_at = by, lb._now()
    _log(db, waiver.employee_email, day, f"Cap waiver ended, offered {waiver.offered_dates}: {reason.strip()[:300]}", by)
    db.flush()
    cav.sync(db, waiver.employee_email, by)


def _settle(db: Session, waiver) -> None:
    import bell_settle
    bell_settle.settle(db, ref_id=waiver.id)


def open_for(db: Session, me: str) -> list:
    """The waiver decisions waiting on this HR person: [(waiver, employee, declined request)]."""
    if not cav.configs(db):
        return []
    out = []
    for w in db.query(models.VacationWaiver).filter(models.VacationWaiver.status == "open").all():
        emp = lb.employee(db, w.employee_email)
        if emp is not None and me in _hr(db, w.employee_email) and me != w.employee_email:
            out.append((w, emp, db.get(models.TimeOffRequest, w.request_id)))
    return out


# ── Notices ─────────────────────────────────────────────────────────────────

def notify(db: Session, emp, st: dict, today: date) -> None:
    """Send what the balance has crossed, once. A notice is out until the
    balance falls back under its line; then the next crossing sends again."""
    day, balance = today.isoformat(), st["balance"]
    cap, warning, _annual = _covered(db, emp, day)
    email = emp.work_email.strip().lower()
    out = {n.kind: n for n in db.query(models.VacationNotice)
           .filter(models.VacationNotice.employee_email == email, models.VacationNotice.cleared_at == "",
                   models.VacationNotice.kind.in_(["warning", "cap"])).all()}
    if (emp.status or "") == "offboarded" or not cap:
        for n in out.values():        # nothing to stop or start any more
            n.cleared_at = lb._now()
        return
    waived = (db.query(models.VacationWaiver.id)
              .filter(models.VacationWaiver.employee_email == email, models.VacationWaiver.status == "active",
                      models.VacationWaiver.starts_on <= day).first() is not None)
    boss = [(emp.manager_email or "").strip().lower()]
    full = balance >= cap - cav._EPS and not waived
    b, c = f"{float(balance):.2f}", f"{float(cap):g}"
    if "warning" in out and balance < warning:
        out["warning"].cleared_at = lb._now()
    if "cap" in out and not full:
        out["cap"].cleared_at = lb._now()
        _send(db, emp, "restart", balance, cap, "Earning Vacation Again",
              f"You are earning vacation again. Your balance is {b} hours.", [])
    if "warning" not in out and balance >= warning:
        text = f"You have {b} vacation hours. Please schedule time off. You stop earning at {c}."
        # Past both lines at once: the limit notice says it, two would contradict.
        _send(db, emp, "warning", balance, cap, "Vacation Is Close to Its Limit", text, boss, quiet=full or balance >= cap)
    if "cap" not in out and full:
        _send(db, emp, "cap", balance, cap, "Vacation Limit Reached",
              f"You have reached your {c}-hour limit and stopped earning vacation. You keep all your hours. "
              "Use some to start earning again.", [*boss, *_hr(db, email)])


def _send(db: Session, emp, kind: str, balance, cap, title: str, text: str, others: list, quiet: bool = False,
          them: bool = True) -> None:
    from routers import timeclock as tc
    email = emp.work_email.strip().lower()
    to = [*([email] if them else []), *dict.fromkeys(x for x in others if x and x != email)]
    row = models.VacationNotice(id=str(uuid.uuid4()), employee_email=email, kind=kind, balance=round(float(balance), 8),
                                cap=float(cap), body=text, recipients=[] if quiet else to, language="English",
                                method="Not sent: already past the limit" if quiet else "Nexus notice and email",
                                email_status="none" if quiet else "", email_tries=0, cleared_at="", created_at=lb._now())
    db.add(row)
    for who in ([] if quiet else to):
        mine = who == email
        tc._hr_notify(db, who, title if mine else f"{title}: {_name(emp)}", text if mine or not them else f"Sent to {_name(emp)}: {text}",
                      ref_id=row.id, action={"view": "timeclock", "sub": ""} if mine else DESK if them else EXITS, priority=0 if them else 1)


def _email_html(db: Session, to: str, heading: str, text: str) -> str:
    import email_theme
    from app_url import app_url
    theme = email_theme.current()
    return f"""<div style="background:#f3f4f6;padding:28px 12px;font-family:'Segoe UI',Arial,Helvetica,sans-serif">
  <table align="center" width="620" cellpadding="0" cellspacing="0" style="max-width:620px;width:100%;background:#ffffff;border-collapse:collapse">
    <tr><td style="{theme.band()};padding:16px 28px">{theme.logo_block(email_theme.logo_for(db, "", to))}</td></tr>
    <tr><td style="padding:24px 28px">
      <div style="font-size:20px;font-weight:600;color:#111827">{escape(heading)}</div>
      <div style="font-size:14px;line-height:1.55;color:#374151;margin:8px 0 20px">{escape(text)}</div>
      <a href="{escape(app_url())}" style="display:inline-block;padding:10px 22px;border-radius:4px;background:{theme.color("#0f3d2e")};color:#ffffff;text-decoration:none;font-weight:600;font-size:13px">Open Nexus</a>
    </td></tr>
    <tr><td style="padding:0 28px 20px;font-size:12px;line-height:1.6;color:#6b7280">{theme.footer_lines()}</td></tr>
  </table>
</div>"""


SUBJECTS = {"warning": "Vacation Is Close to Its Limit", "cap": "Vacation Limit Reached", "restart": "Earning Vacation Again",
            "final": FINAL_TITLE}


def send_emails() -> int:
    """The emails of notices already in the bell (the loop's thread). A
    failure is tried again, then left on the log as failed."""
    import database
    import graph_mail
    db, n = database.SessionLocal(), 0
    try:
        if not cav.configs(db):
            return 0
        for row in (db.query(models.VacationNotice).filter(models.VacationNotice.email_status == "")
                    .order_by(models.VacationNotice.created_at).limit(50).all()):
            emp = lb.employee(db, row.employee_email)
            who, left = _name(emp) if emp else row.employee_email, []
            row.email_tries = (row.email_tries or 0) + 1
            for to in row.recipients or []:
                mine = to == row.employee_email
                subject = SUBJECTS[row.kind] if mine else f"{SUBJECTS[row.kind]}: {who}"
                try:
                    graph_mail.send_mail(from_email=graph_mail.DEFAULT_FROM_EMAIL, to=[to], cc=None, subject=subject,
                                         html=_email_html(db, to, subject, row.body if mine or row.kind == "final" else f"Sent to {who}: {row.body}"))
                    n += 1
                except Exception as e:  # noqa: BLE001 - the bell is there either way
                    left.append(to)
                    print(f"[ca-vacation] email to {to} failed: {type(e).__name__}")
            if not left:
                row.email_status = "sent"
            elif row.email_tries >= MAX_EMAIL_TRIES:
                row.email_status = "failed: " + ", ".join(left)
            else:                     # those who have it are not written to twice
                row.email_status = ""
                row.recipients, row.method = left, f"{row.method.split(' (')[0]} (email still to: {', '.join(left)})"
            db.commit()
        return n
    finally:
        db.close()


# ── Final pay ───────────────────────────────────────────────────────────────

def final_due(exit_type: str, last_day: str, notice_on: str, recorded_on: str) -> str:
    """When California wants the last pay. Quitting (a retirement is one) with
    72 hours' notice: the last day; with less: within 72 hours of it. Let go
    or the contract ended: the last day. Stopped coming, or died: the day HR
    records it. No notice date given = the day HR recorded the exit."""
    if exit_type in ("resignation", "retirement"):
        last = date.fromisoformat(last_day)
        given = date.fromisoformat(notice_on or recorded_on or last_day)
        return last_day if (last - given).days >= 3 else (last + timedelta(days=3)).isoformat()
    if exit_type in ("resignation_no_notice", "death"):
        return max(last_day, recorded_on or last_day)
    return last_day


def final_pay(db: Session, emp, last_day: str) -> dict | None:
    """{hours, rate, currency, rateBasis, amount, dueOn, estimate}: the vacation
    owed at the end of `last_day`, unrounded until the cents. None = the policy
    does not decide it. `estimate`: a Time Sheet is not finalized yet, so what
    it earns is still worked out from the hours on it."""
    from routers import timeclock as tc
    email = (emp.work_email or "").strip().lower()
    if not email or not last_day or not cav.governed(db, email, emp)(last_day):
        return None
    st = cav.statement(db, email, lb._today(db, email), emp, final=True, through=last_day, statuses=("approved",))
    if st is None:
        return None
    seen = cav.statement(db, email, lb._today(db, email), emp, final=True)
    r = tc._rate_on(db, email, last_day)
    fixed = (r.get("payType") or "hourly") == "fixed"
    rate = cav._f(r.get("monthlySalary") or 0) * 12 / 2080 if fixed else cav._f(r.get("hourlyRate") or 0)
    ev = db.query(models.HrLifeEvent).filter(models.HrLifeEvent.employee_id == emp.id, models.HrLifeEvent.kind == "separation",
                                             models.HrLifeEvent.apply_status.in_(("scheduled", "applied"))) \
        .order_by(models.HrLifeEvent.created_at.desc()).first()
    d = (ev.inputs or {}) if ev is not None else {}
    return {"hours": max(Fraction(0), st["balance"]), "rate": rate, "currency": (r.get("currency") or "USD").upper(),
            "rateBasis": "Annual salary / 2,080 hours" if fixed else "Hourly rate", "amount": cav.payout(st["balance"], rate),
            "dueOn": final_due(d.get("exit_type", ""), last_day, d.get("notice_on", ""), (ev.created_at or "")[:10] if ev is not None else ""),
            "estimate": bool(st["missing"]) or any(p["pending"] for p in seen["periods"])}


def alert_payroll(db: Session, emp, last_day: str) -> None:
    """The moment HR records an exit or moves its last day: payroll hears what
    is due and when. The amount stays on the statement, behind its own gate."""
    got = final_pay(db, emp, last_day)
    if got is None:
        return
    email = emp.work_email.strip().lower()
    text = (f"{_name(emp)}'s last day is {cav._us(last_day)}. California wants their final pay by {cav._us(got['dueOn'])}, with "
            f"{float(got['hours']):.2f} hours of unused vacation{' so far' if got['estimate'] else ''}. The figures are on their Final Settlement Statement.")
    N = models.VacationNotice
    old = db.query(N).filter(N.employee_email == email, N.kind == "final", N.cleared_at == "").all()
    if any(n.body == text for n in old):
        return
    import bell_settle
    for n in old:                 # the last day moved: the old date is no longer the one
        n.cleared_at = lb._now()
        n.email_status = n.email_status or "replaced"
        bell_settle.settle(db, ref_id=n.id)
    _send(db, emp, "final", got["hours"], 0, f"{FINAL_TITLE} {cav._us(got['dueOn'])}", text, [*PAYROLL, *_hr(db, email)], them=False)


def pay_out(db: Session, emp, last_day: str, by: str) -> dict:
    """Record that the vacation was paid with the final pay: the balance goes
    to zero on a permanent row, and payroll's notice is done."""
    got = final_pay(db, emp, last_day)
    if got is None:
        raise ValueError("The California vacation policy does not decide this person's final pay.")
    if last_day > lb._today(db, emp.work_email).isoformat():
        raise ValueError("They still work here. Record it after the last day.")
    if got["estimate"]:
        raise ValueError("Finalize their last Time Sheet first, so every hour is counted.")
    if got["hours"] <= cav._EPS:
        raise ValueError("There is no unused vacation left to pay.")
    cav.sync(db, emp.work_email, by)
    lb.add_entry(db, emp.work_email, "vacation", -float(got["hours"]), "payout", last_day,
                 f"Paid with final pay: {float(got['hours']):.4f} hours", by, sealed=True)
    import bell_settle
    for n in db.query(models.VacationNotice).filter(models.VacationNotice.employee_email == emp.work_email.strip().lower(),
                                                    models.VacationNotice.kind == "final", models.VacationNotice.cleared_at == "").all():
        n.cleared_at = lb._now()
        bell_settle.settle(db, ref_id=n.id)
    return got


# ── What the person sees ────────────────────────────────────────────────────

def card(db: Session, emp, balance: float) -> dict | None:
    """The line under their vacation hours. None = the policy is not theirs."""
    if emp is None or not cav.configs(db):
        return None
    today = lb._today(db, emp.work_email)
    day, start_on = today.isoformat(), lb._start(emp)
    if start_on is None or not cav.governed(db, emp.work_email, emp)(day):
        return None
    cap, warning, annual = _covered(db, emp, day)
    if annual:
        w = _live(db, emp.work_email.strip().lower())
        return {"annual": annual, "cap": float(cap), "left": round(max(0.0, float(cap) - balance), 2), "near": balance >= warning,
                "waiver": bool(w is not None and w.status == "active")}
    cfg = cav.config_on(cav.configs(db), day)
    first = next((a for a in (lb._anniversary(start_on, n) for n in range(1, 11)) if a > today and cav.level_on(cfg, start_on, a)["annualHours"]), None)
    said = cav._value_on(emp.vacation_class or [], "eligible", day)
    on = cav._eligible_now(db, emp, day) if said is None else said
    return {"annual": 0, "startsOn": first.isoformat() if on and first else ""}


# ── Daily and monthly ───────────────────────────────────────────────────────

def daily(db: Session, today: date) -> None:
    """Remind HR on the last day of the pay period a waiver is still open in,
    and send the report on the first run of a month."""
    from routers import timeclock as tc
    N = models.NexusNotification
    for w in db.query(models.VacationWaiver).filter(models.VacationWaiver.status == "open").all():
        due = tc._pay_period(w.denied_on)[1]
        if today.isoformat() < due or db.query(N.id).filter(N.ref_id == w.id, N.title == DUE_TITLE).first():
            continue
        emp = lb.employee(db, w.employee_email)
        for to in _hr(db, w.employee_email):
            tc._hr_notify(db, to, DUE_TITLE, f"{_name(emp) if emp else w.employee_email}'s vacation waiver is still open. "
                          f"The pay period ends {cav._us(due)}. Start it or say why not.", ref_id=w.id, action=DESK, priority=1)
    month = today.isoformat()[:7]
    if today.isoformat() < cav.configs(db)[0]["effectiveDate"] or (lb._setting(db, REPORT_KEY) or "") >= month:
        return
    lb._put_setting(db, REPORT_KEY, month, "system")
    import leave_year_end
    by_hr: dict = {}
    for emp in leave_year_end.people(db):
        for to in _hr(db, emp.work_email):
            by_hr.setdefault(to, []).append(emp)
    for to, emps in by_hr.items():
        rep = report(db, emps, today)
        if rep["people"] or rep["denied"] or rep["waivers"]:
            tc._hr_notify(db, to, "California Vacation Report", rep["summary"], ref_id=f"{REPORT_KEY}:{month}", action=DESK)


def _plural(n: int, one: str, many: str) -> str:
    return f"{n} {one if n == 1 else many}"


def report(db: Session, emps: list, today: date) -> dict:
    """Who is at or above their warning with no vacation booked, vacation
    declined since the first of last month, and waivers open or active. Read
    in a handful of statements however many people: balances are the ledger's."""
    day = today.isoformat()
    by_email = {(e.work_email or "").strip().lower(): e for e in emps}
    held: dict = {}
    for r in db.query(models.LeaveLedgerEntry).filter(models.LeaveLedgerEntry.bucket == "vacation").all():
        if r.employee_email in by_email:
            held.setdefault(r.employee_email, []).append(r)
    asks: dict = {}
    since = (today.replace(day=1) - timedelta(days=1)).replace(day=1).isoformat()
    R = models.TimeOffRequest
    for r in db.query(R).filter((R.end_date >= day) | (R.decided_at >= since)).all():
        if r.employee_email in by_email:
            asks.setdefault(r.employee_email, []).append(r)
    live = {w.employee_email: w for w in db.query(models.VacationWaiver)
            .filter(models.VacationWaiver.status.in_(["open", "active"])).all() if w.employee_email in by_email}
    people, denials, waivers, cuts = [], [], [], {}
    for em, emp in by_email.items():
        cap, warning, _annual = _covered(db, emp, day) if em in held or em in live else (Fraction(0), 0, 0)
        if emp.company not in cuts:
            cuts[emp.company] = lb.cutover_for(db, em, emp)
        cut = cuts[emp.company]
        balance = sum(float(r.hours or 0) for r in held.get(em, []) if cut and lb._after_cut(r, cut))
        base = {"email": em, "name": _name(emp), "company": emp.company or "", "balance": round(balance, 2), "cap": float(cap)}
        for r in asks.get(em, []):
            if r.status == "rejected" and r.denied_for_work and r.decided_at >= since:
                denials.append({**base, "requestId": r.id, "from": r.start_date, "to": r.end_date, "deniedOn": r.decided_at[:10],
                                "workNeeds": r.denied_for_work == "yes", "note": r.decide_note or ""})
        w = live.get(em)
        if w is not None:
            waivers.append({**base, "id": w.id, "status": w.status, "startsOn": w.starts_on or "", "deniedOn": w.denied_on or "",
                            "reason": w.reason or ""})
        booked = any(r.status in ("approved", "pending") and r.end_date >= day and _vacation_days(db, r, emp) for r in asks.get(em, []))
        if cap and balance >= warning and not booked:
            people.append({**base, "warning": warning, "left": round(max(0.0, float(cap) - balance), 2)})
    people.sort(key=lambda x: x["left"])
    n_open = sum(1 for w in waivers if w["status"] == "open")
    n_on = len(waivers) - n_open
    return {"asOf": day, "people": people, "denied": denials, "waivers": waivers, "summary": " ".join([
        f"{_plural(len(people), 'person is', 'people are')} at or above their warning with no vacation booked.",
        f"{_plural(len(denials), 'request was', 'requests were')} declined since {cav._us(since)}.",
        f"{_plural(n_on, 'waiver is', 'waivers are')} active and {_plural(n_open, 'needs', 'need')} a decision."])}
