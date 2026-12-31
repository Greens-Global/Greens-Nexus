"""Benefit eligibility (Neil, 12/30/2026: "auto create a task for HR when an
employee becomes eligible for vacation so that the hr can update their settings
in quickbooks and they can start accruing ... also a reminder when the employee
becomes eligible for 401K ... health insurance. Should be an email also").

Every morning (reminders_loop, in a thread) each US employee's dates are worked
out from their start date, and HR gets a TASK, a bell and an email ahead of
each one - and the email once more on the day while the task is still open:

  vacation   the first anniversary the leave policy pays from, and every later
             step (3 and 5 years). QuickBooks holds a rate typed per person and
             never raises it by itself, so a step nobody types is hours lost.
             The dates and rates are the leave engine's own (leave_balances, and
             ca_vacation for California) - never a second rule here.
  health     the first of the month after the 60th day of employment, 30 or
             more hours a week (Employee Handbook, January 2027, "Healthcare
             Benefits"). Day 1 is the start date: hired 01/15/2027, day 60 is
             03/15 and coverage starts 04/01/2027.
  k401       the first day of the plan quarter on or after the day they are 21
             AND have a year of service with 1,000 hours (Oversite Management
             401(k) Plan, Summary Plan Description, "Eligibility"; the handbook
             gives the year and the age but not the entry date). Under 1,000
             hours the plan counts by calendar year from there, so HR is asked
             to check the hours and Nexus looks again the next January 1.

And on EVERY work anniversary the person gets a short congratulation, an email
and a bell, that says their new vacation when it goes up (Neil, 12/30/2026:
"congratulate the staff member on their anniversary"). A start date of January 1
is People's "some time that year" (occasions.py), so it is never congratulated.

Who: California employees only (Neil, 12/30/2026: "this only applies to CA
employees"; employee_handbook.works_in_ca, the one rule for where), full or part
time, active or onboarding, with a start date. NOT by identity type: several of
our employees sign in as guests. Contractors and interns never. A person's task
goes to the company's head of HR (hr_checklists.hr_lead), where HR's checklist
tasks live.

What was asked is kept on the person (`nexus_employees.benefit_marks`):
{"<key>": {"for": day, "taskId", "at", "dayOf": bool, ...}}, so nothing is
asked twice, a task HR deleted stays deleted, and a start date that is
corrected moves the open task instead of adding one. Someone who leaves, or
stops being covered, takes their open tasks to the Recycle Bin.

Nothing here enrolls anyone, changes pay or writes to QuickBooks.
"""
import json
import uuid
from datetime import date, datetime, timedelta, timezone
from html import escape
from types import SimpleNamespace

from sqlalchemy.orm import Session
from sqlalchemy.orm.attributes import flag_modified

import job_switch
import models

JOB = "benefit_eligibility"
NTYPE = "benefit_eligible"
KINDS = ("vacation", "k401", "health")
SETTING = {"vacation": "vacationEligible", "k401": "k401Eligible", "health": "healthEligible"}
NOTE = "anniversaryNote"
EMPLOYED = ("full_time", "part_time")
LIVE = ("active", "onboarding")
# A date this far back is still asked about: a hire typed into People late, a
# morning the server was down. Older ones are history HR has already dealt with.
LOOK_BACK_DAYS = 45
DUE_AHEAD_DAYS = 7          # enrollment papers go in before the day, not on it
HEALTH_DAY = 60
HEALTH_HOURS = 30
K401_AGE = 21
K401_HOURS = 1000


# ── The dates ────────────────────────────────────────────────────────────────

def _us(d) -> str:
    return d.strftime("%m/%d/%Y")


def _day(v):
    try:
        return date.fromisoformat(str(v or "")[:10])
    except ValueError:
        return None


def health_on(start: date) -> date:
    """The first of the month after the 60th day of employment."""
    day60 = start + timedelta(days=HEALTH_DAY - 1)
    return date(day60.year + day60.month // 12, day60.month % 12 + 1, 1)


def quarter_from(d: date) -> date:
    """The first day of a plan quarter on or after `d`."""
    q = date(d.year, (d.month - 1) // 3 * 3 + 1, 1)
    if q == d:
        return d
    return date(d.year + (q.month == 10), (q.month + 2) % 12 + 1, 1)


def year_done(start: date) -> date:
    """The day a year of service is complete, as the plan's administrator
    counts it: hired 07/19/2024, met 07/18/2025."""
    from leave_balances import _anniversary
    return _anniversary(start, 1) - timedelta(days=1)


def k401_on(start: date, born: date | None) -> date:
    from leave_balances import _anniversary
    met = year_done(start)
    return quarter_from(max(met, _anniversary(born, K401_AGE)) if born else met)


def _vacation_steps(db: Session, emp, start: date) -> list:
    """[{key, on, years, annual, first, rate, cap}] - the leave engine's levels."""
    import ca_vacation as ca
    import leave_balances as lb
    cfgs = ca.configs(db)
    vp = lb.policy_for(db, emp.work_email, emp).get("vacation") or {}
    out, before = [], 0.0
    years = sorted({int(t.get("fromYears", 0)) for t in vp.get("tiers") or []}
                   | {x["fromYears"] for c in cfgs for x in c["levels"]})
    for n in years:
        on = lb._anniversary(start, n)
        cfg = ca.config_on(cfgs, on.isoformat())
        if cfg:
            lv = ca.level_on(cfg, start, on)
            annual, base = float(lv["annualHours"]), cfg["annualRegularHours"]
        else:
            annual, base = lb._tier(vp.get("tiers"), n), vp.get("baseHoursPerYear")
        cap = annual * float((cfg or cfgs[0])["capMultiplier"]) if cfgs else 0.0
        if annual <= before or not ca._eligible_now(db, emp, on.isoformat()):
            before = max(before, annual)
            continue
        if cfg and ca._value_on(emp.vacation_class or [], "exempt", on.isoformat()):
            mins = round(ca.per_paycheck(annual, cfg["payPeriodsPerYear"]) * 60)
            rate = f"{mins // 60}:{mins % 60:02d} every paycheck"
        else:
            sec = round(lb.qb_hourly(annual, base) * 3600)
            rate = f"{sec // 3600}:{sec % 3600 // 60:02d}:{sec % 60:02d} for every hour"
        out.append({"key": f"vacation:{n}", "kind": "vacation", "on": on, "years": n, "annual": annual,
                    "first": before == 0, "rate": rate, "cap": cap})
        before = annual
    return out


def covered(db: Session, emp) -> bool:
    import employee_handbook
    return bool(emp.status in LIVE and not (emp.deleted_at or "") and emp.company and _day(emp.start_date)
                and (emp.employment_type or "full_time") in EMPLOYED
                and employee_handbook.works_in_ca(db, emp))


def events(db: Session, emp) -> list:
    """Everything this person becomes eligible for, with its day."""
    if not covered(db, emp):
        return []
    start = _day(emp.start_date)
    born = _day((emp.personal or {}).get("dob"))
    out = [*_vacation_steps(db, emp, start),
           {"key": "health", "kind": "health", "on": health_on(start)},
           {"key": "k401", "kind": "k401", "on": k401_on(start, born), "again": False, "born": born}]
    marks, seen = emp.benefit_marks or {}, out[-1]
    while True:         # short of hours: another look, each January 1 (its own mark, so the first keeps its task)
        m = marks.get(seen["key"]) or {}
        nxt = _day(m.get("next")) if m.get("for") == seen["on"].isoformat() else None
        if nxt is None:
            return out
        seen = {"key": f"k401:{nxt.year}", "kind": "k401", "on": nxt, "again": True, "born": born}
        out.append(seen)


# ── The 401(k)'s hours ───────────────────────────────────────────────────────

def hours_in(db: Session, emp, first: date, last: date):
    """Hours on their Time Sheets from `first` through `last`, paid leave
    included (the plan counts paid hours); None = they keep no Time Sheet, and
    the plan credits 190 hours a month."""
    from routers.timeclock import _day_summaries, _live_punches
    if emp.time_tracking_exempt:
        return None
    punches = _live_punches(db, (emp.work_email or "").lower(), first.isoformat(), (last + timedelta(days=1)).isoformat())
    if not punches:
        return None
    days = _day_summaries(punches)
    return sum(int(v.get("workedMin") or 0) for d, v in days.items() if first.isoformat() <= d <= last.isoformat()) / 60


def _k401_hours(db: Session, emp, ev: dict, today: date) -> dict:
    """{hours, first, last, under} for the year that decides this entry date."""
    if ev["again"]:
        first, last = date(ev["on"].year - 1, 1, 1), date(ev["on"].year - 1, 12, 31)
    else:
        first = _day(emp.start_date)
        last = year_done(first)
    hours = hours_in(db, emp, first, min(last, today))
    # Short of hours: the plan counts by calendar year from there.
    return {"hours": hours, "first": first, "last": last, "under": hours is not None and hours < K401_HOURS,
            "next": date(ev["on"].year + 1, 1, 1)}


# ── The words ────────────────────────────────────────────────────────────────

def _name(emp) -> str:
    return (emp.display_name or f"{emp.first_name} {emp.last_name or ''}").strip()


def _num(v: float) -> str:
    return f"{v:,.0f}"


def words(emp, ev: dict, hrs: dict | None = None, today: date | None = None) -> dict:
    """{title, line, steps} - the task, the bell and the email all say this."""
    name, on, part = _name(emp), _us(ev["on"]), (emp.employment_type or "") == "part_time"
    started = _us(_day(emp.start_date))
    past = today is not None and ev["on"] < today
    if ev["kind"] == "vacation":
        yrs = f"{ev['years']} year{'' if ev['years'] == 1 else 's'}"
        steps = [f"In QuickBooks, open {name} > Payroll Info > Sick/Vacation.",
                 f"Set vacation to earn {ev['rate']} ({_num(ev['annual'])} hours a year)."]
        if ev["cap"]:
            steps.append(f"Set the maximum to {_num(ev['cap'])} hours.")
        steps.append(f"It applies to hours worked from {on}. Nexus {'has changed' if past else 'changes'} over by itself.")
        if ev["first"]:
            return {"title": f"Start Vacation in QuickBooks - {name}", "steps": steps,
                    "line": f"{name} {'started' if past else 'starts'} earning vacation on {on}, after {yrs} (started {started})."}
        return {"title": f"Raise Vacation in QuickBooks - {name}", "steps": steps,
                "line": f"{name} {'reached' if past else 'reaches'} {yrs} on {on} and earns {_num(ev['annual'])} hours a year from then. "
                        "QuickBooks does not raise the rate by itself."}
    if ev["kind"] == "health":
        return {"title": f"Offer Health Insurance - {name}",
                "line": f"{name} can be covered from {on}, the first of the month after 60 days (started {started}).",
                "steps": [*([f"They are part time: offer it only if they work {HEALTH_HOURS} or more hours a week."] if part else []),
                          "Give them the plan choices and the enrollment form.",
                          (f"Send the form to the insurance company now - {on} has passed - or keep their signed waiver." if past
                           else f"Send the form to the insurance company before {on}, or keep their signed waiver."),
                          "Once enrolled, add their share as a deduction in QuickBooks."]}
    if hrs and hrs["under"]:
        return {"title": f"Check 401(k) Hours - {name}",
                "line": f"{name} would enter the 401(k) on {on}, but Nexus shows {_num(hrs['hours'])} hours from "
                        f"{_us(hrs['first'])} to {_us(hrs['last'])} and the plan asks for {_num(K401_HOURS)}.",
                "steps": ["Check the hours with the plan administrator, long-term part-time rules included.",
                          "If they qualify, give them the enrollment package and add the deduction in QuickBooks.",
                          f"If not, complete this task. Nexus looks again for {_us(hrs['next'])}."]}
    known = (f"Nexus shows {_num(hrs['hours'])} hours in the year that counts; the plan asks for {_num(K401_HOURS)}."
             if hrs and hrs["hours"] is not None else
             f"They keep no Time Sheet, so check that they work {_num(K401_HOURS)} hours a year.")
    return {"title": f"Offer 401(k) - {name}",
            "line": f"{name} can join the 401(k) on {on}, the first plan quarter after a year of service (started {started}).",
            "steps": [known, *([] if ev["born"] else [f"No date of birth is on file: check that they are {K401_AGE} or older."]),
                      "Give them the enrollment package and the Summary Plan Description.",
                      f"Add their contribution and the company match in QuickBooks, from the first paycheck on or after {on}."]}


# ── The task ─────────────────────────────────────────────────────────────────

def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _due(ev: dict, today: date) -> date:
    want = ev["on"] if ev["kind"] == "vacation" else ev["on"] - timedelta(days=DUE_AHEAD_DAYS)
    return max(want, today)


def _describe(w: dict) -> str:
    return w["line"] + "\n\n" + "\n".join(f"- {s}" for s in w["steps"])


def _make_task(db: Session, emp, w: dict, due: date) -> models.Task:
    import hr_checklists as hc
    from routers.task_util import set_task_assignees
    from routers.tasks import _next_code
    who = hc.hr_lead(db, SimpleNamespace(company=emp.company), emp)
    place = hc.task_place(db, emp.company, "default")
    now = _now()
    t = models.Task(
        id=str(uuid.uuid4()), code=_next_code(db), company_id=emp.company or "", title=w["title"],
        description=_describe(w), type="task", status="not_started", priority="high",
        position=datetime.now().timestamp(), assignee_email="", assignee_emails=[],
        owner_email=(who[0] if who else "nexus"), follower_emails=[], liked_by_emails=[], access_level="restricted",
        project_id=place["projectId"], project_ids=[], section_id=place["sectionId"], team_id="", parent_task_id="",
        subtask_ids=[], blocked_by_ids=[], blocking_ids=[], dependency_types={}, tags=[], custom_field_values={},
        start_on="", due_on=due.isoformat(), approval_status="none", completed=False, completed_at="", comment_ids=[],
        attachment_ids=[], activity_ids=[], created_at=now, modified_at=now, created_by="nexus",
        origin_ref=f"person:{emp.id}")
    set_task_assignees(t, who)
    db.add(t)
    db.flush()
    return t


def _open_task(db: Session, mark: dict):
    """The mark's task while HR still owes it; a completed or deleted one is
    HR's answer."""
    t = db.query(models.Task).filter(models.Task.id == (mark.get("taskId") or "-")).with_for_update().first()
    return t if t is not None and not t.completed and not (t.deleted_at or "") else None


def _bin(db: Session, t) -> None:
    from routers.task_util import log_activity
    now = _now()
    t.deleted_at, t.deleted_by, t.deleted_with, t.modified_at = now, "nexus", "", now
    db.add(models.TaskDeleteLog(id=str(uuid.uuid4()), task_id=t.id, deleted_at=now))
    log_activity(db, type="deleted", actor_email="nexus", entity_id=t.id, entity_code=t.code, entity_title=t.title,
                 detail="this person is no longer due for it: moved to Trash")
    db.flush()


def _bell(db: Session, to: str, w: dict, emp, task) -> None:
    from notify_company import notification_company
    db.add(models.NexusNotification(
        id=str(uuid.uuid4()), type=NTYPE, recipient=to, title=w["title"], body=w["line"], ref_id=task.id, item_name="",
        requested_by="", action=json.dumps({"view": "tasks", "sub": "mine", "taskId": task.id}), actioned=False,
        read_by="", company=notification_company(db, emp.work_email, to), created_at=_now()))


def owed(db: Session, row) -> bool:
    """bell_checks: is the notice's task still open?"""
    t = db.query(models.Task.completed, models.Task.deleted_at).filter(models.Task.id == row.ref_id).first()
    return bool(t is not None and not t[0] and not (t[1] or ""))


# ── The anniversary ──────────────────────────────────────────────────────────

NOTE_LATE_DAYS = 2           # a morning the server was down
_WORDS = ("", "one year", "two years", "three years", "four years", "five years", "six years", "seven years",
          "eight years", "nine years", "ten years")


def anniversary(db: Session, emp, today: date) -> dict | None:
    """{years, on, more} when the person's work anniversary is due a note."""
    from leave_balances import _anniversary, _years_on
    start = _day(emp.start_date)
    if not covered(db, emp) or not (emp.work_email or "").strip() or (start.month, start.day) == (1, 1):
        return None
    years = _years_on(start, today)
    on = _anniversary(start, years)
    if years < 1 or (today - on).days > NOTE_LATE_DAYS or \
            ((emp.benefit_marks or {}).get("anniversary") or {}).get("for") == on.isoformat():
        return None
    return {"years": years, "on": on, "more": next((v for v in _vacation_steps(db, emp, start) if v["years"] == years), None)}


def congratulate(db: Session, emp, today: date) -> dict | None:
    """The person's bell, and the email to send once it is saved."""
    a = anniversary(db, emp, today)
    if a is None:
        return None
    import hr_life_email as mail
    from hr_setup_email import TEAM
    from notify_company import notification_company
    ent = db.get(models.HrEntity, emp.company)
    sender = mail.hr_sender(ent, True, {})
    team = TEAM.get((ent.name if ent else "", emp.department or ""))
    if team:
        sender = {**sender, "entity": team, "from": f"Human Resources, {team}"}
    n, first = a["years"], (emp.first_name or "").strip() or _name(emp)
    long = _WORDS[n] if n < len(_WORDS) else f"{n} years"
    title = f"Happy {n}-Year Work Anniversary, {first}!"
    thanks = f"Congratulations on {long} with {sender['entity']}. Thank you for everything you do."
    v = a["more"]
    more = "" if v is None else (
        f"You now start earning vacation: up to {_num(v['annual'])} hours a year." if v["first"] else
        f"Your vacation goes up too: you now earn up to {_num(v['annual'])} hours a year.")
    db.add(models.NexusNotification(
        id=str(uuid.uuid4()), type="work_anniversary", recipient=emp.work_email.lower(), title=title,
        body=f"{thanks} {more}".strip(), ref_id=f"anniversary:{emp.id}:{n}", item_name="", requested_by="", action="",
        actioned=False, read_by="", company=notification_company(db, emp.work_email, emp.work_email), created_at=_now()))
    emp.benefit_marks = {**(emp.benefit_marks or {}), "anniversary": {"for": a["on"].isoformat(), "at": today.isoformat()}}
    flag_modified(emp, "benefit_marks")
    return {"to": emp.work_email.lower(), "subject": title, "sender": sender,
            "html": note_html(db, emp.work_email, title, thanks, more, sender)}


def note_html(db: Session, to: str, title: str, thanks: str, more: str, sender: dict) -> str:
    import email_theme
    theme = email_theme.current()
    para = "font-size:15px;line-height:1.6;color:#374151;margin-top:12px"
    return f"""<div style="background:#f3f4f6;padding:28px 12px;font-family:'Segoe UI',Arial,Helvetica,sans-serif">
  <table align="center" width="620" cellpadding="0" cellspacing="0" style="max-width:620px;width:100%;background:#ffffff;border:1px solid #e5e7eb;border-collapse:collapse">
    <tr><td style="{theme.band()};padding:16px 28px">{theme.logo_block(email_theme.logo_for(db, "", to))}</td></tr>
    <tr><td style="padding:32px 28px">
      <div style="font-size:24px;font-weight:600;line-height:1.3;color:#111827">{escape(title)}</div>
      <div style="{para}">{escape(thanks)}</div>
      {f'<div style="{para}">{escape(more)}</div>' if more else ''}
      <div style="{para}">{escape(sender["name"])}<br>{escape(sender["entity"])}</div>
    </td></tr>
  </table>
</div>"""


# ── The pass ─────────────────────────────────────────────────────────────────

def _on(cfg: dict, kind: str):
    """Days ahead for a kind, or None when HR switched it off."""
    row = cfg[SETTING[kind]]
    return int(row["leadDays"]) if row["enabled"] else None


def needs(db: Session, emp, cfg: dict, today: date) -> bool:
    """Is there anything to do for them today? Read before the row is locked:
    on most mornings the answer is no for everyone."""
    marks, evs = emp.benefit_marks or {}, events(db, emp)
    if cfg[NOTE]["enabled"] and anniversary(db, emp, today):
        return True
    if set(marks) - {e["key"] for e in evs} - {"anniversary"}:
        return True
    for ev in evs:
        lead, m = _on(cfg, ev["kind"]), marks.get(ev["key"]) or {}
        if lead is None or (m.get("for") == ev["on"].isoformat() and (m.get("dayOf") or today < ev["on"])):
            continue
        if m or ev["on"] - timedelta(days=lead) <= today <= ev["on"] + timedelta(days=LOOK_BACK_DAYS):
            return True
    return False


def sync_person(db: Session, emp, cfg: dict, today: date) -> list:
    """Bring one person's tasks in line with their dates. Returns what HR is
    told: [{to, words, task, on, dayOf}]. The caller commits."""
    marks = dict(emp.benefit_marks or {})
    evs = {e["key"]: e for e in events(db, emp)}
    if not evs and not marks:
        return []
    said, kept = [], json.dumps(marks, sort_keys=True)
    for key in [k for k in marks if k not in evs and k != "anniversary"]:      # left, moved, or the policy changed
        t = _open_task(db, marks[key])
        if t is not None:
            _bin(db, t)
            del marks[key]
    for key, ev in evs.items():
        lead = _on(cfg, ev["kind"])
        mark = marks.get(key)
        if lead is None:
            continue
        due_now = ev["on"] - timedelta(days=lead) <= today <= ev["on"] + timedelta(days=LOOK_BACK_DAYS)
        same = bool(mark) and mark.get("for") == ev["on"].isoformat()
        if same and (mark.get("dayOf") or today < ev["on"]):
            continue
        task = _open_task(db, mark) if mark else None
        if same and task is None:                        # done or deleted: HR has answered
            marks[key] = {**mark, "dayOf": True}
            continue
        if not due_now:
            if same:
                marks[key] = {**mark, "dayOf": True}
            elif task is not None:                       # the start date moved it out of reach
                _bin(db, task)
                del marks[key]
            continue
        hrs = _k401_hours(db, emp, ev, today) if ev["kind"] == "k401" else None
        if hrs and hrs["under"] and today <= hrs["last"] and not same:
            continue                                     # the year is still running: their hours may get there
        w = words(emp, ev, hrs, today)
        if task is None:
            task = _make_task(db, emp, w, _due(ev, today))
        elif not same:
            task.title, task.description, task.due_on, task.modified_at = w["title"], _describe(w), _due(ev, today).isoformat(), _now()
        new = {"for": ev["on"].isoformat(), "taskId": task.id, "at": today.isoformat(), "dayOf": today >= ev["on"]}
        if hrs and hrs["under"]:
            new["next"] = hrs["next"].isoformat()
        marks[key] = new
        for to in task.assignee_emails or []:
            if not same:
                _bell(db, to, w, emp, task)
            said.append({"to": to, "words": w, "task": task.id, "on": ev["on"], "due": task.due_on, "dayOf": same})
    if json.dumps(marks, sort_keys=True) != kept:
        emp.benefit_marks = marks
        flag_modified(emp, "benefit_marks")
    return said


def email_html(db: Session, to: str, items: list) -> str:
    """One email a morning, however many people are on it."""
    import email_theme
    from app_url import app_url
    theme, many = email_theme.current(), len(items) > 1
    rows = "".join(
        f'<tr><td style="padding:18px 28px 0"><div style="{"" if i == 0 else "border-top:1px solid #e5e7eb;padding-top:18px"}">'
        + (f'<div style="font-size:16px;font-weight:600;color:#111827">{escape(x["words"]["title"])}</div>' if many else "") +
        f'<div style="font-size:14px;line-height:1.55;color:#374151;margin-top:4px">{escape(x["words"]["line"])}</div>'
        f'<ul style="margin:8px 0 0;padding-left:20px;font-size:14px;line-height:1.6;color:#374151">'
        + "".join(f"<li>{escape(s)}</li>" for s in x["words"]["steps"]) + "</ul>"
        f'<div style="font-size:13px;color:#6b7280;margin-top:8px">'
        f'{"Eligible now and still open" if x["dayOf"] else "Due " + _us(date.fromisoformat(x["due"]))} - '
        f'<a href="{escape(app_url())}/tasks/mine?task={x["task"]}" style="color:{theme.color("#0f3d2e")};font-weight:600">Open the Task</a></div>'
        "</div></td></tr>" for i, x in enumerate(items))
    return f"""<div style="background:#f3f4f6;padding:28px 12px;font-family:'Segoe UI',Arial,Helvetica,sans-serif">
  <table align="center" width="620" cellpadding="0" cellspacing="0" style="max-width:620px;width:100%;background:#ffffff;border:1px solid #e5e7eb;border-collapse:collapse">
    <tr><td style="{theme.band()};padding:16px 28px">{theme.logo_block(email_theme.logo_for(db, "", to))}</td></tr>
    <tr><td style="padding:24px 28px 0">
      <div style="font-size:20px;font-weight:600;color:#111827">{escape(heading(items))}</div>
      <div style="font-size:14px;line-height:1.55;color:#374151;margin-top:8px">{'Each one is' if many else 'This is'} a task on your list in Nexus. Complete it once it is done.</div>
    </td></tr>
    {rows}
    <tr><td style="padding:24px 28px 0"></td></tr>
    <tr><td style="background:#f9fafb;border-top:1px solid #e5e7eb;padding:14px 28px;font-size:11.5px;line-height:1.6;color:#6b7280">
      You get this because you head HR for their company.{theme.footer_lines()}
    </td></tr>
  </table>
</div>"""


def heading(items: list) -> str:
    if len(items) == 1:
        return items[0]["words"]["title"]
    return f"{len(items)} Benefit Steps for HR"


def run_daily() -> int:
    """From reminders_loop, already in a worker thread. Own session; the emails
    go after the commit, so nobody is emailed about a task that was not made."""
    if job_switch.off(JOB):      # Workflows > Automations switch
        return 0
    import graph_mail
    import hr_reminder_config
    from database import SessionLocal
    from hr_probation import _today
    db = SessionLocal()
    said, notes = [], []
    try:
        cfg, today = hr_reminder_config.get_config(db), _today()
        E = models.NexusEmployee
        people = (db.query(E).execution_options(include_deleted=True).order_by(E.start_date, E.id).all())
        todo = [e.id for e in people if needs(db, e, cfg, today)]
        for eid in todo:
            try:
                emp = (db.query(E).execution_options(include_deleted=True, populate_existing=True)
                       .filter(E.id == eid).with_for_update().first())
                got = sync_person(db, emp, cfg, today) if emp is not None else []
                note = congratulate(db, emp, today) if emp is not None and cfg[NOTE]["enabled"] else None
                db.commit()              # per person: nobody's record stays locked for the whole pass
                said += got
                notes += [note] if note else []
            except Exception as e:   # noqa: BLE001 - one person never stops the pass
                db.rollback()
                print(f"[benefits] {eid} skipped: {type(e).__name__}: {e}")
        by: dict = {}
        for x in said:
            by.setdefault(x["to"], []).append(x)
        mails = [(to, heading(items), email_html(db, to, items)) for to, items in by.items()]
    except Exception as e:   # noqa: BLE001 - never stops the morning loop
        db.rollback()
        print(f"[benefits] daily pass failed: {e}")
        return 0
    finally:
        db.close()
    for to, subject, html in mails:
        try:
            graph_mail.send_mail(from_email=graph_mail.DEFAULT_FROM_EMAIL, to=[to], cc=None, subject=subject, html=html)
        except Exception as e:   # noqa: BLE001 - the task and the bell are there either way
            print(f"[benefits] email to {to} failed: {type(e).__name__}: {e}")
    if notes:
        from routers import esign
    for n in notes:
        try:
            esign._graph_send_mail(from_addr=graph_mail.DEFAULT_FROM_EMAIL, display_name=n["sender"]["from"], to_email=n["to"],
                                   subject=n["subject"], html=n["html"], reply_to=n["sender"]["email"])
        except Exception as e:   # noqa: BLE001 - the bell is there either way
            print(f"[benefits] anniversary email failed: {type(e).__name__}: {e}")
    print(f"[benefits] daily pass complete - {len(said)} step(s) told, {len(notes)} anniversary note(s)")
    return len(said)
