"""Required courses for a new person, by department (Neil, 12/24/2026).

The onboarding LEARNING PATHS are the one list of who takes what: Training
assigns from them, the onboarding checklist shows one step per course
(`checklist_rows`), and the setup guide email names them. Change a path in
Manage > Learning Paths and all three follow - never a second list.

A step belongs to the person, is due with the path, and ticks when they pass
the course (the "course" signal), so a checklist cannot finish with a required
course open. HR can still mark one N/A. A course nobody has published yet is
never shown or asked for; it joins open checklists the day it is published.

`seed_paths` writes Neil's list once: it makes the paths and an empty DRAFT for
each course that does not exist yet.
"""
import json

import kb_audience
import kb_core
from models import KbCourse, KbCourseAssignment, KbCourseProgress, KbTrainingPlan, NexusEmployee, NexusSetting

SEED_MARK = "hr.onboarding_training_paths"
EVERYONE = {"everyone": True}


def _for(*departments) -> dict:
    return {"departments": list(departments)}


# (path, audience, due days after the start date, courses). New hires only.
PATHS = [
    ("New Hire: Everyone", EVERYONE, 7, ["Nexus Fundamentals", "Nexus Tasks", "Nexus Tickets"]),
    ("New Hire: Egnyte", _for("Administration", "IT", "Accounting"), 30, ["Egnyte"]),
    ("New Hire: Facility Team", _for("Operations"), 30,
     ["Self-Storage Fundamentals", "Cubby Fundamentals", "RV & Boat Storage Fundamentals", "Nexus Operations"]),
    ("New Hire: IT", _for("IT"), 30, ["IT Fundamentals", "Networking Fundamentals", "Nexus IT"]),
    ("New Hire: Accounting", _for("Accounting"), 30, ["Intacct Fundamentals at Greens", "Nexus Accounting"]),
]
SHELF = {"Egnyte": "Administration, IT, Accounting", "Nexus Operations": "Operations", "IT Fundamentals": "IT",
         "Networking Fundamentals": "IT", "Nexus IT": "IT", "Nexus Accounting": "Accounting"}


def _items(plan) -> list:
    try:
        return [i for i in json.loads(plan.items or "[]") if isinstance(i, dict)]
    except ValueError:
        return []


def _covers(emp: NexusEmployee, plan: KbTrainingPlan) -> bool:
    from kb_daily import _new_on_path
    return bool((plan.audience or "").strip("{} ")) and kb_audience.matches(emp, plan.audience) and _new_on_path(emp, plan)


def required(db, emp: NexusEmployee) -> list:
    """The published courses this person must take, everyone's first:
    [{id, title, minutes, path, due, days}], each course once."""
    email = (emp.work_email or "").lower()
    plans = (db.query(KbTrainingPlan)
             .filter(KbTrainingPlan.active.is_(True), KbTrainingPlan.kind == "onboarding").all())
    plans = [p for p in plans if _covers(emp, p)]
    plans.sort(key=lambda p: (not kb_audience.loads(p.audience)["everyone"], p.created_at or "", p.name))
    given = {a.course_id: a.due_date for a in db.query(KbCourseAssignment).filter(KbCourseAssignment.user_email == email).all()} if email else {}
    out, seen = [], set()
    for p in plans:
        for it in _items(p):
            c = (db.query(KbCourse).filter(KbCourse.id == it.get("id"), KbCourse.status == "published").first()
                 if it.get("kind") == "course" else None)
            if c is None or c.id in seen:
                continue
            seen.add(c.id)
            days = int(p.due_days or 30)
            start = (emp.start_date or "")[:10]
            out.append({"id": c.id, "title": c.title, "minutes": int(c.est_minutes or 0), "path": p.name, "days": days,
                        "everyone": kb_audience.loads(p.audience)["everyone"],
                        "due": given.get(c.id) or (kb_core.add_days(start, days) if start else "")})
    return out


def checklist_rows(db, emp: NexusEmployee) -> list:
    return [{"key": f"TR-{c['id']}", "phase": "Required Training", "title": f"Course: {c['title']}",
             "hint": f"In Help Center, Knowledge Base & Training{', about ' + length(c['minutes']) if c['minutes'] else ''}. "
                     "This step ticks itself when the course is passed.",
             "owner": "employee", "anchor": "S", "offset": c["days"], "bd": False, "applies": {}, "signal": f"course:{c['id']}"}
            for c in required(db, emp)]


def passed(db, emp: NexusEmployee, course_id: str) -> bool:
    email = (emp.work_email or "").lower()
    p = (db.query(KbCourseProgress)
         .filter(KbCourseProgress.course_id == course_id, KbCourseProgress.user_email == email).first()) if email else None
    return bool(p and p.completed_at)


def length(minutes: int) -> str:
    h, m = divmod(int(minutes or 0), 60)
    return " ".join(x for x in (f"{h} hr" if h else "", f"{m} min" if m else "") if x)


def seed_paths(db, by: str) -> dict:
    """Write PATHS once (commits). `by` must be a Super Administrator who
    reaches every company: a path never covers people its maker cannot see.
    A path that exists keeps its own courses and gains the listed ones; the
    everyone courses leave the department paths. Returns what it made."""
    if db.get(NexusSetting, SEED_MARK):
        return {"paths": [], "drafts": []}
    now, day, made = kb_core.now(), kb_core.today(), {"paths": [], "drafts": []}
    everyone = set()
    for name, audience, days, titles in PATHS:
        ids = []
        for title in titles:
            c = db.query(KbCourse).filter(KbCourse.title == title).first()
            if c is None:
                c = KbCourse(id=kb_core.new_id("crs"), course_code="", title=title, description="", status="draft", est_minutes=0, lessons="[]", quiz="{}",
                             departments=SHELF.get(title, ""), owner_email=by, created_at=now, updated_at=now)
                db.add(c)
                made["drafts"].append(title)
            ids.append(c.id)
        plan = db.query(KbTrainingPlan).filter(KbTrainingPlan.name == name).first()
        if plan is None:
            plan = KbTrainingPlan(id=kb_core.new_id("plan"), name=name, kind="onboarding", items="[]", stages="", due_days=days, active=True,
                                  audience=kb_audience.dumps(audience), new_hires_from=day, open_enrollment=True, created_by=by, created_at=now)
            db.add(plan)
            made["paths"].append(name)
        keep = [i for i in _items(plan) if i.get("id") not in everyone]
        have = {i.get("id") for i in keep}
        plan.items = json.dumps(keep + [{"kind": "course", "id": i, "stage": 0} for i in ids if i not in have])
        plan.updated_at = now
        if audience is EVERYONE:
            everyone = set(ids)
        db.flush()
    db.add(NexusSetting(key=SEED_MARK, value=now, updated_by=by, updated_at=now))
    db.commit()
    return made


# AI Fundamentals - Claude (Neil, 12/30/2026): everyone in Administration,
# Accounting, IT and Development, managers in the other departments, and
# principals. Two paths because an audience ANDs its lists; they never overlap,
# so nobody is asked twice. Unlike the New Hire paths they cover people already
# here, and anyone who joins or is promoted later.
AI_COURSE, AI_MARK = "AI Fundamentals - Claude", "hr.ai_fundamentals_paths"
AI_OFFICES = ["Administration", "Accounting", "IT", "Development"]
AI_OTHERS = ["Operations", "Construction", "Education"]
AI_TITLES = ["Principal", "Managing Principal", "Founding Principal",
             "Area Manager I", "Area Manager II", "Area Manager III", "Regional Manager",
             "Site Manager I", "Site Manager II", "Site Manager III", "Technical Manager",
             "Construction Manager", "Project Manager", "Operations Manager"]


def seed_ai_paths_once(db, by: str) -> list | None:
    """Write the two paths once the course is live (commits); Training assigns
    and rings from its own daily pass. Changed later in Manage > Learning Paths."""
    course = db.query(KbCourse).filter(KbCourse.title == AI_COURSE, KbCourse.status == "published").first()
    if course is None or db.get(NexusSetting, AI_MARK):
        return None
    now = kb_core.now()
    # a principal with no department (or one not listed) is named, or no list would reach them
    known = {d.lower() for d in AI_OFFICES + AI_OTHERS}
    named = [e.work_email.lower() for e in kb_audience._active_people(db)
             if "principal" in (e.job_title or "").lower() and (e.department or "").strip().lower() not in known]
    paths = [("AI Fundamentals: Office Teams", {"departments": AI_OFFICES}),
             ("AI Fundamentals: Managers and Principals", {"departments": AI_OTHERS, "job_titles": AI_TITLES, "people": named})]
    for name, audience in paths:
        db.add(KbTrainingPlan(id=kb_core.new_id("plan"), name=name, kind="onboarding", stages="", due_days=30, active=True,
                              items=json.dumps([{"kind": "course", "id": course.id, "stage": 0}]), audience=kb_audience.dumps(audience),
                              open_enrollment=True, created_by=by, created_at=now, updated_at=now))
    db.add(NexusSetting(key=AI_MARK, value=now, updated_by=by, updated_at=now))
    db.commit()
    return [name for name, _ in paths]
