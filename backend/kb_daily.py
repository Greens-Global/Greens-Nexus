"""The Knowledge Base daily scan (Oct 2026 rebuild) - run from
reminders_loop in a thread, never from a page open.

  1. Assignment rules: every active rule's audience gets its course (or
     plan) assigned, due `due_days` after the person's start date (or
     today, if they started earlier).
  2. Renewals: a certificate that expires within 30 days, with no newer open
     assignment, gets the next assignment and the progress starts over.
  3. Learner reminders: training due in 7 days, due today, then weekly after;
     policies to sign on the same cadence. ONE bell and ONE email per person
     per day listing everything.
  4. Monday digests: each manager hears about direct reports who are behind;
     each collection owner hears about pages past review, open flags and
     page requests. One bell, one email.
Everything is deduped through kb_reminder_log, so the boot-time run after a
deploy is harmless.
"""
from __future__ import annotations

import json
from datetime import datetime, timezone

import graph_mail
import kb_access
import kb_audience
import kb_core
import kb_handbook
import kb_reminder_config
import models
from app_url import app_url
from database import SessionLocal
import job_switch

REMIND_BEFORE_DAYS = 7
RENEW_BEFORE_DAYS = 30


def _sent(db, kind: str, ref: str, recipient: str) -> bool:
    return db.query(models.KbReminderLog).filter(models.KbReminderLog.kind == kind, models.KbReminderLog.ref_id == ref,
                                                 models.KbReminderLog.recipient == recipient, models.KbReminderLog.day == kb_core.utc_day()).first() is not None


def _mark(db, kind: str, ref: str, recipient: str) -> None:
    db.add(models.KbReminderLog(id=kb_core.new_id("rl"), kind=kind, ref_id=ref, recipient=recipient, day=kb_core.utc_day(), created_at=kb_core.now()))   # a dedupe key: the UTC day


def _us(iso: str) -> str:
    try:
        d = datetime.fromisoformat(iso[:10])
        return f"{d.month:02d}/{d.day:02d}/{d.year}"
    except ValueError:
        return iso


def _mail(db, to: str, subject: str, lines: list[str], link_sub: str = "training") -> None:
    frm = (graph_mail.DEFAULT_FROM_EMAIL or "").strip()
    if not frm or not to:
        return
    # The website, not the API host: public_base() is the API's own address,
    # where /sop/... is a 404 page (Oct 28 2026).
    base = app_url()
    items = "".join(f"<li style='margin:4px 0'>{ln}</li>" for ln in lines)
    html = (f"<div style='font-family:Inter,Segoe UI,Arial,sans-serif;font-size:14px;color:#0f172a'>"
            f"<p>{subject}</p><ul>{items}</ul>"
            f"<p><a href='{base}/sop/{link_sub}' style='color:#1e7b4e;font-weight:600'>Open in Nexus</a></p>"
            f"<p style='color:#64748b;font-size:12px'>You get one of these a day at most.</p></div>")
    try:
        graph_mail.send_mail(from_email=frm, to=[to], cc=[], subject=subject, html=html)
    except graph_mail.GraphMailError as e:
        print(f"[kb] mail to {to} failed: {e}")
    except Exception as e:  # noqa: BLE001
        print(f"[kb] mail to {to} failed: {e}")


# ----------------------------------------------------------------- rules

def _assign_course(db, course: models.KbCourse, emp: models.NexusEmployee, *, due: str, source: str,
                   rule_id: str = "", plan_id: str = "", by: str = "rule", since: str = "") -> bool:
    """`since`: when the rule or the path first covered them. An assignment
    somebody took off after that stays off; it used to come back every night."""
    email = (emp.work_email or "").lower()
    have = db.query(models.KbCourseAssignment).filter(models.KbCourseAssignment.course_id == course.id,
                                                      models.KbCourseAssignment.user_email == email).first()
    if have:
        if due and not have.due_date:   # started on their own, now required: the date (and whose rule escalates it) lands on the copy they have
            have.due_date = due
            have.rule_id = have.rule_id or rule_id
        return False
    if since and db.query(models.KbEvent.id).filter(models.KbEvent.kind == "assignment_removed", models.KbEvent.course_id == course.id,
                                                    models.KbEvent.note == email, models.KbEvent.created_at > since).first():
        return False
    db.add(models.KbCourseAssignment(id=kb_core.new_id("asn"), course_id=course.id, user_email=email,
                                     user_name=(emp.display_name or f"{emp.first_name} {emp.last_name}").strip(),
                                     due_date=due, assigned_by=by, created_at=kb_core.now(), source=source, rule_id=rule_id, plan_id=plan_id))
    db.flush()   # autoflush is off: a second path or rule in the same pass must see this row, or the course is assigned twice (11/07/2026)
    kb_core.notify(db, recipient=email, ntype="kb_course_assigned", title="Training Assigned",
                   body=f"{course.title}" + (f" - due {_us(due)}" if due else ""), ref_id=course.id, item_name=course.title,
                   sub=f"course:{course.id}", dedupe_today=True)
    return True


def _due_for(db, emp: models.NexusEmployee, due_days: int, due_date: str = "") -> str:
    """When this person's copy is due. Two modes (Sagar, 11/03/2026):
      * within `due_days` of their start date (a future start) or of today;
      * by one calendar `due_date` for everyone - company-wide, department-wide -
        with `due_days` as the GRACE for someone who joins after it: their copy
        is due that many days from their start (or today), never on a date
        that was already past when they arrived.
    """
    start = (emp.start_date or "")[:10]
    day = kb_core.today_for(db, emp.work_email or "")
    base = start if start and start > day else day
    if due_date:
        if base <= due_date[:10]:
            return due_date[:10]
        return kb_core.add_days(base, int(due_days or 14))
    return kb_core.add_days(base, int(due_days or 0)) if due_days else ""


def _new_hire(emp: models.NexusEmployee, rule: models.KbAssignmentRule) -> bool:
    """An onboarding rule covers only people who started on or after the day
    the rule was made; someone with no start date is never a new hire."""
    start = (emp.start_date or "")[:10]
    return bool(start) and start >= (rule.created_at or "")[:10]


def _new_on_path(emp: models.NexusEmployee, plan: models.KbTrainingPlan) -> bool:
    """A path marked New Hires Only (Neil, 12/15/2026) covers only people who
    start on or after the day it was marked - nobody already here, and never
    someone with no start date. An unmarked path covers its whole audience."""
    since = (plan.new_hires_from or "")[:10]
    if not since:
        return True
    start = (emp.start_date or "")[:10]
    return bool(start) and start >= since


def run_rules(db) -> int:
    made = 0
    for rule in db.query(models.KbAssignmentRule).filter(models.KbAssignmentRule.active.is_(True)).all():
        # Only people the rule's maker could reach: a rule never crosses the company wall.
        members = kb_audience.members(db, kb_audience.loads(rule.audience), kb_access.scope_of_email(db, rule.created_by))
        if rule.kind == "course":
            c = db.query(models.KbCourse).filter(models.KbCourse.id == rule.target_id, models.KbCourse.status == "published").first()
            if not c:
                continue
            for emp in members:
                if rule.new_hires_only and not _new_hire(emp, rule):
                    continue
                if _assign_course(db, c, emp, due=_due_for(db, emp, rule.due_days, rule.due_date or ""), source="rule", rule_id=rule.id, since=rule.created_at or ""):
                    made += 1
        elif rule.kind == "plan":
            plan = db.query(models.KbTrainingPlan).filter(models.KbTrainingPlan.id == rule.target_id, models.KbTrainingPlan.active.is_(True)).first()
            if not plan:
                continue
            for emp in members:
                if rule.new_hires_only and not _new_hire(emp, rule):
                    continue
                if assign_plan(db, plan, emp, due_days=plan.due_days or rule.due_days, source="rule", by="rule",
                               due_date=rule.due_date or plan.due_date or "", rule_id=rule.id):
                    made += 1
        rule.last_run_at = kb_core.now()
    # plans with their own audience
    for plan in db.query(models.KbTrainingPlan).filter(models.KbTrainingPlan.active.is_(True)).all():
        if not plan.audience or kb_audience.is_everyone(kb_audience.loads(plan.audience)) and not plan.audience.strip("{} "):
            continue
        for emp in kb_audience.members(db, kb_audience.loads(plan.audience), kb_access.scope_of_email(db, plan.created_by)):
            if not _new_on_path(emp, plan):
                continue
            if assign_plan(db, plan, emp, due_days=plan.due_days, source="rule", by="rule", due_date=plan.due_date or ""):
                made += 1
    # a path whose last piece was done outside a quiz (a policy signed, everything done before it was given) is closed here at the latest
    from routers.kb_training import complete_plans
    for (email,) in db.query(models.KbPlanAssignment.user_email).filter(models.KbPlanAssignment.completed_at == "").distinct().all():
        complete_plans(db, email)
    db.commit()
    return made


def _late_courses(db, plan: models.KbTrainingPlan, emp: models.NexusEmployee, have: models.KbPlanAssignment, *, by: str, rule_id: str) -> bool:
    """A course published after an onboarding path was assigned still reaches
    its new hires (Neil, 12/24/2026) - for their first 90 days, due the path's
    own number of days from today, never a date already past."""
    start, day = (emp.start_date or "")[:10], kb_core.today_for(db, emp.work_email or "")
    if plan.kind != "onboarding" or not start or start < kb_core.add_days(day, -90):
        return False
    try:
        items = json.loads(plan.items or "[]")
    except ValueError:
        return False
    due, made = kb_core.add_days(max(start, day), int(plan.due_days or 30)), False
    for it in items:
        c = (db.query(models.KbCourse).filter(models.KbCourse.id == it.get("id"), models.KbCourse.status == "published").first()
             if isinstance(it, dict) and it.get("kind") == "course" else None)
        if c and _assign_course(db, c, emp, due=due, source="plan", plan_id=plan.id, by=by, rule_id=rule_id, since=have.created_at or ""):
            made = True
    if made and have.completed_at:
        have.completed_at = ""
    return made


def _path_courses(db, plan: models.KbTrainingPlan) -> list[models.KbCourse]:
    """The path's published courses, in its order."""
    try:
        items = json.loads(plan.items or "[]")
    except ValueError:
        items = []
    ids = [it.get("id") for it in items if isinstance(it, dict) and it.get("kind") == "course"]
    rows = {c.id: c for c in db.query(models.KbCourse).filter(models.KbCourse.id.in_(ids), models.KbCourse.status == "published").all()} if ids else {}
    return [rows[i] for i in ids if i in rows]


def assign_plan(db, plan: models.KbTrainingPlan, emp: models.NexusEmployee, *, due_days: int, source: str, by: str,
                due_date: str = "", rule_id: str = "") -> bool:
    email = (emp.work_email or "").lower()
    have = db.query(models.KbPlanAssignment).filter(models.KbPlanAssignment.plan_id == plan.id, models.KbPlanAssignment.user_email == email).first()
    due = _due_for(db, emp, due_days, due_date)
    if have:
        if due and not have.due_date and not have.completed_at:   # they started it themselves; now it is required by a day
            have.due_date = due
            for c in _path_courses(db, plan):
                mine = db.query(models.KbCourseAssignment).filter(models.KbCourseAssignment.course_id == c.id, models.KbCourseAssignment.user_email == email).first()
                if mine:
                    _assign_course(db, c, emp, due=due, source="plan", plan_id=plan.id, by=by, rule_id=rule_id)
        return _late_courses(db, plan, emp, have, by=by, rule_id=rule_id)
    db.add(models.KbPlanAssignment(id=kb_core.new_id("pa"), plan_id=plan.id, user_email=email,
                                   user_name=(emp.display_name or f"{emp.first_name} {emp.last_name}").strip(), due_date=due,
                                   source=source, assigned_by=by, created_at=kb_core.now()))
    for c in _path_courses(db, plan):
        _assign_course(db, c, emp, due=due, source="plan", plan_id=plan.id, by=by, rule_id=rule_id)
    kb_core.notify(db, recipient=email, ntype="kb_plan_assigned", title="Training Plan Assigned",
                   body=f"{plan.name}" + (f" - due {_us(due)}" if due else ""), ref_id=plan.id, item_name=plan.name,
                   sub="training", dedupe_today=True)
    return True


# ----------------------------------------------------------------- renewals

def run_renewals(db) -> int:
    """Everyone whose completion stops counting within RENEW_BEFORE_DAYS starts
    the course over. Worked out from the course as it is now (kb_core.expiry_of,
    what their screen says), not the date printed on the certificate: a renewal
    period added later used to leave past finishers Expired with no way to
    retake it, and one taken off kept renewing them."""
    made = 0
    horizon = kb_core.add_days(kb_core.today(), RENEW_BEFORE_DAYS)
    courses = {c.id: c for c in db.query(models.KbCourse).filter(models.KbCourse.status == "published", models.KbCourse.recert_months > 0).all()}
    rows = db.query(models.KbCourseProgress).filter(models.KbCourseProgress.course_id.in_(list(courses)), models.KbCourseProgress.completed_at != "").all() if courses else []
    for prog in rows:
        c, email = courses[prog.course_id], prog.user_email
        expires = kb_core.expiry_of(db, c, prog)
        if not expires or expires > horizon:
            continue
        cert = db.get(models.KbCertificate, prog.certificate_id) if prog.certificate_id else None
        if cert is not None and cert.revoked_at:
            continue
        emp = db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email == email,
                                                    models.NexusEmployee.status.in_(("onboarding", "active"))).first()
        if not emp:
            continue
        due = expires if expires >= kb_core.today() else horizon   # long past when the period was added: a month to do it, not overdue at once
        asn = db.query(models.KbCourseAssignment).filter(models.KbCourseAssignment.course_id == c.id, models.KbCourseAssignment.user_email == email).first()
        if asn:
            asn.due_date, asn.source, asn.created_at, asn.escalated_at = due, "renewal", kb_core.now(), ""
        else:
            db.add(models.KbCourseAssignment(id=kb_core.new_id("asn"), course_id=c.id, user_email=email, user_name=kb_core.person_name(db, email),
                                             due_date=due, assigned_by="renewal", created_at=kb_core.now(), source="renewal"))
        # progress starts over; the certificate row stays as the record
        prog.lessons_done, prog.quiz_score, prog.passed, prog.started_at, prog.completed_at = "[]", None, False, "", ""
        prog.certificate_id = ""
        prog.course_major = c.major or 0
        prog.unlock_rounds = 0
        kb_core.notify(db, recipient=email, ntype="kb_course_recert", title="Training Renewal Due",
                       body=f"{c.title} expires {_us(expires)}. Take it again by {_us(due)} to stay current.", ref_id=c.id,
                       item_name=c.title, sub=f"course:{c.id}", dedupe_today=True)
        made += 1
    db.commit()
    return made


# ----------------------------------------------------------------- reminders

def _cadence_hit(due: str, day: str) -> bool:
    """7 days before, the due day, then every 7 days after - on the person's own `day`."""
    if not due:
        return False
    delta = kb_core.days_between(day, due)   # positive = still ahead
    if delta == REMIND_BEFORE_DAYS or delta == 0:
        return True
    return delta < 0 and (-delta) % 7 == 0


def learner_items(db, email: str) -> list[dict]:
    """Everything one person owes: [{kind: course|policy, id, title, due, days_overdue, status}]."""
    out = []
    for a in db.query(models.KbCourseAssignment).filter(models.KbCourseAssignment.user_email == email).all():
        c = db.query(models.KbCourse).filter(models.KbCourse.id == a.course_id, models.KbCourse.status == "published").first()
        if not c:
            continue
        st = kb_core.training_status(db, c, kb_core.progress_of(db, c, email), a.due_date, email)
        if st["status"] in ("Completed",):
            continue
        out.append({"kind": "course", "id": c.id, "title": c.title, "due": a.due_date or "", "days_overdue": st["days_overdue"], "status": st["status"]})
    emp = db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email == email).first()
    day = kb_core.today_for(db, email)
    for d in db.query(models.KbDocument).filter(models.KbDocument.status == "approved", models.KbDocument.require_ack.is_(True)).all():
        if email not in kb_core.policy_audience_emails(db, d):
            continue
        if kb_core.signature_for(db, d, email) or not kb_core.is_live(d):   # scheduled pages ask nobody yet (WP 5.8)
            continue
        due = kb_core.signature_due(db, d, emp)
        out.append({"kind": "policy", "id": d.id, "title": d.title, "due": due, "days_overdue": max(0, kb_core.days_between(due, day)), "status": "Overdue" if due < day else "To Sign"})
    return out


def wants_due_soon_email(db, email: str) -> bool:
    """The person's own switch (nexus_person_prefs.kb_due_soon_email); on unless they turned it off."""
    row = db.query(models.NexusPersonPref.kb_due_soon_email).filter(models.NexusPersonPref.email == (email or "").lower()).first()
    return not row or row[0] is None or bool(row[0])


def run_learner_reminders(db) -> int:
    cfg = kb_reminder_config.get_config(db)["learners"]   # Settings > Emails & Reminders > Training Reminders
    if not cfg["enabled"]:
        return 0
    sent = 0
    emails = {a.user_email.lower() for a in db.query(models.KbCourseAssignment).all()}
    for d in db.query(models.KbDocument).filter(models.KbDocument.status == "approved", models.KbDocument.require_ack.is_(True)).all():
        emails |= kb_core.policy_audience_emails(db, d)
    active = {(e.work_email or "").lower() for e in db.query(models.NexusEmployee).filter(models.NexusEmployee.status.in_(("onboarding", "active"))).all()}
    for email in sorted(emails & active):
        if _sent(db, "learner_digest", "", email):
            continue
        day = kb_core.today_for(db, email)
        items = [i for i in learner_items(db, email) if _cadence_hit(i["due"], day)]
        if not items:
            continue
        lines = [f"{i['title']} - " + (f"{i['days_overdue']} days overdue" if i["days_overdue"] else f"due {_us(i['due'])}") for i in items]
        overdue = [i for i in items if i["days_overdue"]]
        title = "Training Overdue" if overdue else "Training Due Soon"
        kb_core.notify(db, recipient=email, ntype="kb_training_reminder", title=title, body="; ".join(lines)[:900],
                       ref_id="training", item_name=title, sub="training", dedupe_today=True, priority=1 if overdue else 0)
        # A person may turn off due-soon emails (Profile > Email Settings, WP 2.4);
        # anything overdue or a policy to sign still emails. The bell always rings.
        must = any(i["days_overdue"] or i["kind"] == "policy" for i in items)
        if cfg["email"] and (must or wants_due_soon_email(db, email)):
            _mail(db, email, f"{title}: {len(items)} item{'s' if len(items) != 1 else ''}", lines)
        _mark(db, "learner_digest", "", email)
        sent += 1
    db.commit()
    return sent


def run_manager_digests(db) -> int:
    if datetime.now(timezone.utc).weekday() != 0:   # Monday
        return 0
    cfg = kb_reminder_config.get_config(db)["managers"]
    if not cfg["enabled"]:
        return 0
    sent = 0
    managers = {(e.manager_email or "").lower() for e in db.query(models.NexusEmployee).filter(models.NexusEmployee.manager_email != "").all()}
    for m in sorted(managers):
        if not m or _sent(db, "manager_digest", "", m):
            continue
        behind = []
        for emp in kb_access.direct_reports(db, m):
            email = (emp.work_email or "").lower()
            items = [i for i in learner_items(db, email) if i["days_overdue"] > 0 and i["id"] != kb_handbook.PAGE_ID]   # HR follows up on the handbook
            if items:
                behind.append(f"{(emp.display_name or (emp.first_name + ' ' + emp.last_name)).strip()}: {len(items)} overdue ({items[0]['title']}" + (f" and {len(items) - 1} more" if len(items) > 1 else "") + ")")
        if not behind:
            continue
        kb_core.notify(db, recipient=m, ntype="kb_team_training", title="Team Training Behind", body="; ".join(behind)[:900],
                       ref_id="compliance", item_name="Compliance", sub="compliance", dedupe_today=True)
        if cfg["email"]:
            _mail(db, m, f"Team training: {len(behind)} of your direct reports are behind", behind, link_sub="compliance")
        _mark(db, "manager_digest", "", m)
        sent += 1
    db.commit()
    return sent


def _askers(db, d) -> list[str]:
    if kb_handbook.is_handbook(d):
        return kb_handbook.keepers(db)
    who = (d.owner_email or kb_access.collection_owner(db, d.collection_id) or "").lower()
    return [who] if who else []


def owner_asks(db) -> dict[str, list[str]]:
    """What the Pages That Need You digest asks each owner for, by email:
    pages due for review, open reader reports and open page requests. The
    digest and its bell check (bell_checks/kb.py) read this one rule."""
    owners: dict[str, list[str]] = {}
    for d in db.query(models.KbDocument).filter(models.KbDocument.status == "approved").all():
        st = kb_core.review_state(db, d)
        for who in _askers(db, d) if st["stale"] else []:
            owners.setdefault(who, []).append(f"{d.title} - review was due {_us(st['next_review'])}" if st["next_review"] else f"{d.title} - never verified")
    for f in db.query(models.KbFlag).filter(models.KbFlag.status == "open").all():
        d = db.query(models.KbDocument).filter(models.KbDocument.id == f.doc_id).first()
        for who in _askers(db, d) if d else []:
            owners.setdefault(who, []).append(f"{d.title} - a reader reported: {f.text[:80]}")
    for r in db.query(models.KbPageRequest).filter(models.KbPageRequest.status == "open").all():
        # An assigned request goes to its writer (WP 4.3), else the collection owner, else Manage.
        who = (r.assigned_to or "").lower() or (kb_access.collection_owner(db, r.collection_id) if r.collection_id else "")
        for m in ([who] if who else kb_access.kb_managers(db)):
            owners.setdefault(m, []).append(f"Page requested: \"{r.query}\"")
    return owners


def run_owner_digests(db) -> int:
    if datetime.now(timezone.utc).weekday() != 0:
        return 0
    cfg = kb_reminder_config.get_config(db)["owners"]
    if not cfg["enabled"]:
        return 0
    sent = 0
    owners = owner_asks(db)
    # The first Monday of the month: the searches that found nothing good, to
    # each collection owner (else Manage), only their own company's (WP 4.4).
    if datetime.now(timezone.utc).day <= 7:
        import kb_search
        heads = {(c.owner_email or "").lower() for c in db.query(models.KbCollection).filter(models.KbCollection.active.is_(True)).all()} - {""}
        for m in sorted(heads or set(kb_access.kb_managers(db))):
            # Knowledge Base searches only: what people typed into Help is not theirs to read.
            for x in kb_search.misses(db, days=30, limit=5, sources=("kb",), scope=kb_access.scope_of_email(db, m)):
                owners.setdefault(m, []).append(f"Searched {x['count']} time{'s' if x['count'] != 1 else ''} with no good answer: \"{x['query']}\"")
    for who, lines in owners.items():
        if _sent(db, "owner_digest", "", who):
            continue
        kb_core.notify(db, recipient=who, ntype="kb_owner_digest", title="Pages That Need You", body="; ".join(lines)[:900],
                       ref_id="health", item_name="Health", sub="health", dedupe_today=True)
        if cfg["email"]:
            _mail(db, who, f"Knowledge Base: {len(lines)} thing{'s' if len(lines) != 1 else ''} need you", lines, link_sub="health")
        _mark(db, "owner_digest", "", who)
        sent += 1
    db.commit()
    return sent


# What each pass is called on Workflows > Automations (WP 4.1).
PASS_LABELS = {"rules": "Assigned by rules", "renewals": "Renewals", "policy_envelopes": "Signing requests sent",
               "handbook": "Asked to sign the Employee Handbook",
               "currency": "Courses flagged for review",
               "learners": "Training reminders", "escalations": "Escalated to supervisors", "managers": "Manager digests", "owners": "Owner digests"}


# ----------------------------------------------------------------- escalations

def _hr_contact_for(db, emp: models.NexusEmployee) -> str:
    ent = db.query(models.HrEntity).filter(models.HrEntity.id == (emp.company or "")).first() if emp.company else None
    return ((ent.hr_contact_email if ent else "") or "").strip().lower()


def _sent_within(db, kind: str, ref: str, recipient: str, days: int) -> bool:
    since = kb_core.add_days(kb_core.utc_day(), -days)
    return db.query(models.KbReminderLog).filter(models.KbReminderLog.kind == kind, models.KbReminderLog.ref_id == ref,
                                                 models.KbReminderLog.recipient == recipient, models.KbReminderLog.day > since).first() is not None


def run_escalations(db) -> int:
    """A course assigned by a rule with `escalate_days` that is still not done
    that many days after its due date is raised to the person's supervisor
    (their manager; nobody = the company's HR contact): one bell and email
    when it first crosses the line, then once a week while it stays open
    (Sagar, 11/03/2026: "otherwise escalation to supervisor"). The first
    escalation is stamped on the assignment so Compliance can show it."""
    cfg = kb_reminder_config.get_config(db)["managers"]
    rules = {r.id: r for r in db.query(models.KbAssignmentRule).filter(models.KbAssignmentRule.escalate_days > 0, models.KbAssignmentRule.active.is_(True)).all()}
    if not rules:
        return 0
    sent = 0
    for asn in db.query(models.KbCourseAssignment).filter(models.KbCourseAssignment.rule_id.in_(list(rules)),
                                                          models.KbCourseAssignment.due_date != "").all():
        rule = rules[asn.rule_id]
        c = db.query(models.KbCourse).filter(models.KbCourse.id == asn.course_id, models.KbCourse.status == "published").first()
        emp = db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email == asn.user_email,
                                                    models.NexusEmployee.status.in_(("onboarding", "active"))).first()
        if not c or not emp:
            continue
        st = kb_core.training_status(db, c, kb_core.progress_of(db, c, asn.user_email), asn.due_date, asn.user_email)
        if st["status"] == "Completed" or st["days_overdue"] < int(rule.escalate_days):
            continue
        to = (emp.manager_email or "").strip().lower() or _hr_contact_for(db, emp)
        if not to or to == asn.user_email or _sent_within(db, "escalation", asn.id, to, 7):
            continue
        who = (emp.display_name or f"{emp.first_name} {emp.last_name}").strip()
        line = f"{who}: {c.title} was due {_us(asn.due_date)}, {st['days_overdue']} days ago"
        # the Team Training bell type (its icon lives in NotificationBell, Visesh's
        # file); ref_id = the assignment, so it never dedupes against the Monday digest
        kb_core.notify(db, recipient=to, ntype="kb_team_training", title="Training Escalated to You",
                       body=line + (". Second notice." if asn.escalated_at else "."), ref_id=asn.id, item_name=c.title,
                       sub="compliance", dedupe_today=True)
        if cfg["email"]:
            _mail(db, to, f"Overdue training: {who}", [line, "It was escalated to you because it is past the rule's limit. Open Compliance to nudge or reassign."], link_sub="compliance")
        if not asn.escalated_at:
            asn.escalated_at = kb_core.now()
        _mark(db, "escalation", asn.id, to)
        sent += 1
    db.commit()
    return sent


def run_daily() -> dict:
    """Every pass runs even when one before it fails; the run's counts and
    errors are kept for Workflows > Automations (job_switch.record_run)."""
    import kb_currency
    import kb_handbook
    import kb_policy_sign
    db = SessionLocal()
    out: dict = {}
    errors: list[str] = []
    passes = [("rules", run_rules), ("renewals", run_renewals),
              # Policies signed through Nexus Sign: envelopes owed, in batches (an
              # envelope is the requirement itself, not a reminder, so it ignores the switch).
              ("policy_envelopes", kb_policy_sign.run),
              # The Employee Handbook: whoever has not been asked to sign it yet (new hires, a failed email).
              ("handbook", kb_handbook.ask),
              # Keeps Up (11/07/2026): a course a What's New release touches is flagged for its owner.
              ("currency", kb_currency.run)]
    if not job_switch.off("kb_daily"):   # Workflows > Automations switch: the reminders and digests only
        passes += [("learners", run_learner_reminders), ("escalations", run_escalations), ("managers", run_manager_digests), ("owners", run_owner_digests)]
    try:
        for key, fn in passes:
            try:
                out[key] = fn(db)
            except Exception as e:  # noqa: BLE001 - one pass never stops the others
                db.rollback()
                errors.append(f"{PASS_LABELS[key]}: {type(e).__name__}: {e}")
                print(f"[kb] daily scan: {key} failed: {type(e).__name__}: {e}")
        print(f"[kb] daily scan: {out}" + (f" errors: {errors}" if errors else ""))
        job_switch.record_run("kb_daily", [{"label": PASS_LABELS[k], "count": v} for k, v in out.items()], errors)
        return out
    finally:
        db.close()
