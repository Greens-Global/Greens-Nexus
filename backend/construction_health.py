"""Construction - a job's health at a glance (Neil, 11/03/2026, plan
https://claude.ai/artifact/B5jm924fPPQ85AEDjBoSHr, phase 1 item 15).

"Nothing answers what is late, blocked or needs me": a project 3 days past
due at 94% looked healthy, an RFI 14 days overdue showed nothing. Every
project card and the project page now carry one health row, and the
dashboard lists projects worst first. ONE calculation, here, from the rows
themselves - nothing is guessed:

  Late      past its target finish and not complete.
  At Risk   the next milestone is within 7 days while progress is behind
            where the schedule says it should be (percent complete below the
            share of start -> target finish already elapsed), or an RFI is
            past its response date.
  On Track  everything else (a project with no dates can only be at risk
            through an overdue RFI - its schedule is not known).

Plus the facts a manager acts on: the next milestone and the days to it,
how many RFIs are overdue, and the last daily log ("No log in 3 days").

No Property (Neil, 12/04/2026, construction plan
https://claude.ai/artifact/42b1pfYfdYoDoRzycPSDBX): a job that is not linked
to a property in Asset Management - or whose property is gone - says so on
the row from day one, long before Close Out refuses to write its records.
It is a fact to fix, not a schedule state: it never moves Late / At Risk.
Pure functions - the router passes the rows and the jobsite's today.
"""
from __future__ import annotations

from datetime import date

ORDER = {"late": 0, "at_risk": 1, "on_track": 2, "complete": 3}
RISK_DAYS = 7
BEHIND_POINTS = 10     # percent complete this far under the schedule is At Risk by itself
OPEN_SUBMITTALS = ("pending", "submitted")


def _day(v):
    try:
        return date.fromisoformat(str(v or "")[:10])
    except ValueError:
        return None


def counted(parent_task_id) -> bool:
    """THE rule for which of a job's tasks its health row and its needs
    count (12/29/2026): the top-level ones - a subtask reaches the schedule
    through its parent. Health counted subtask milestones the needs list
    left out; one rule, read by both.

    A task's access level is NOT part of it. The job's task project is
    private to the job's people (`restricted`, construction_tasks) and every
    task in it carries that level, so "not org" would leave out the whole
    schedule; and the needs list's old test for a level named "private"
    matched nothing Tasks can store (org | restricted). Whoever may read the
    job is, or stands with, the project's members - there is no task in it to
    hide from them, and only counts are said."""
    return not (parent_task_id or "")


def expected_progress(project, today: date):
    """Share (0-1) of the start -> target finish span already elapsed, or
    None when either date is missing or the span is empty."""
    start, finish = _day(project.start_on), _day(project.target_finish_on)
    if not start or not finish or finish <= start:
        return None
    return min(1.0, max(0.0, (today - start).days / (finish - start).days))


def health(project, *, milestones=(), rfis=(), last_log_date: str = "", today: date,
           property_ok: bool | None = None) -> dict:
    """The health row for one project (see the module docstring).
    `property_ok` is whether the job's property is live in Asset Management;
    left out, a job with a property id counts as linked."""
    complete = (project.status or "active") == "complete" or (project.percent_complete or 0) >= 100
    finish = _day(project.target_finish_on)
    upcoming = sorted((m for m in milestones
                       if (m.status or "upcoming") in ("upcoming", "at_risk") and _day(m.target_date)),
                      key=lambda m: m.target_date)
    nxt = next((m for m in upcoming if _day(m.target_date) >= today), None)
    overdue_rfis = [r for r in rfis if (r.status or "open") == "open" and _day(r.due_on) and _day(r.due_on) < today]
    exp = expected_progress(project, today)
    behind = exp is not None and (project.percent_complete or 0) / 100.0 < exp
    reasons = []
    slow, missed = "", []
    if complete:
        state = "complete"
    elif finish and finish < today:
        state = "late"
        reasons.append(f"{(today - finish).days} day{'s' if (today - finish).days != 1 else ''} past the target finish")
    else:
        soon = nxt is not None and (_day(nxt.target_date) - today).days <= RISK_DAYS
        missed = [m for m in milestones if (m.status or "") != "hit" and _day(m.target_date) and _day(m.target_date) < today]
        if missed:
            reasons.append(f"{len(missed)} milestone{'s' if len(missed) != 1 else ''} missed")
        if exp is not None and exp * 100 - (project.percent_complete or 0) >= BEHIND_POINTS:
            slow = f"{round(project.percent_complete or 0)}% done where the schedule expects {round(exp * 100)}%"
        elif soon and behind:
            slow = "the next milestone is close and progress is behind schedule"
        if slow:
            reasons.append(slow)
        if overdue_rfis:
            reasons.append(f"{len(overdue_rfis)} RFI{'s' if len(overdue_rfis) != 1 else ''} overdue")
        state = "at_risk" if reasons else "on_track"
    last = _day(last_log_date)
    if property_ok is None:
        property_ok = bool((getattr(project, "property_id", "") or "").strip())
    return {
        "state": state,
        "noProperty": not complete and not property_ok,
        "reasons": reasons,
        # Why it is At Risk, for the needs list (01/01/2027): a job read "At
        # Risk" beside "Nothing needs a look".
        "slow": slow,
        "missedMilestones": len(missed),
        "nextMilestone": ({"id": nxt.id, "name": nxt.name or "", "targetDate": nxt.target_date,
                           "days": (_day(nxt.target_date) - today).days} if nxt else None),
        "overdueRfis": len(overdue_rfis),
        "lastLogDate": last.isoformat() if last else "",
        "daysSinceLog": (today - last).days if last else None,
        "expectedPercent": round(exp * 100) if exp is not None else None,
        "daysPastTarget": (today - finish).days if (finish and finish < today and not complete) else 0,
        "today": today.isoformat(),
    }


def sort_key(project_dict: dict):
    """Worst first: Late, At Risk, On Track, Complete; then the job that needs
    the most; then by name."""
    h = project_dict.get("health") or {}
    return (ORDER.get(h.get("state"), 2), -len(project_dict.get("attention") or []), (project_dict.get("name") or "").lower())


def target_moves(db, project) -> list:
    """Every time the job's target finish moved (Round Two, 11/05/2026): the
    activity rows Edit Job writes with the reason it asked for - a baseline
    plus a logged reason for every slip. Oldest first."""
    import models
    A = models.ConstructionActivity
    rows = (db.query(A).filter(A.project_id == project.id, A.entity_kind == "project", A.type == "target_moved")
            .order_by(A.at).all())
    return [{"from": (r.before or {}).get("target_finish_on", ""), "to": (r.after or {}).get("target_finish_on", ""),
             "reason": (r.after or {}).get("reason", ""), "at": r.at or "", "by": r.actor_email or ""} for r in rows]
