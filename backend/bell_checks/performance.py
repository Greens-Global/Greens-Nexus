"""Performance's asks to managers, checked by bell_reconcile (Neil, 12/10/2026
- a notice that asks someone to act is settled once its record moves on).

Each is a notify_rollup bell whose ref_id names its record, so each check
reads the module's own rule:

  Goals to Approve             perf-goal-proposed:<day>  - a goal their
                               direct report proposed still waits on them
                               (performance.goals_waiting_on, the Approvals
                               source's rule);
  Bonus Review Open            perf-bonus-review:<run>   - the run is in
                               review with a line of theirs nobody marked
                               reviewed (perf_bonus.review_owed);
  Rate Your Team's Manual KPIs perf-ratings-due:<month>  - a manual KPI of
                               their reports is still unrated for that month
                               (perf_bonus.unrated_for, the reminder's rule).

  New Goal for You             perf-goal-new:<day>       - a goal set with
                               them waits on I'm In or Talk It Over;
  Let's Talk About a Goal      perf-goal-talk:<goal>     - not agreed yet;
  1:1 Requested                perf-1on1-ask:<person>    - none ahead yet.

A bonus run that cannot be found answers None. Nothing is settled because a
day or a month went by - only when nothing is left to do.
"""
from __future__ import annotations

import re

from bell_reconcile import _memo, check

_ALERT = "custom_alert"
_MONTH = re.compile(r"^\d{4}-\d{2}$")


def _where(prefix_of):
    def where(N):
        return (N.type == _ALERT) & N.ref_id.like(f"{prefix_of()}%")
    return where


def _goals_prefix():
    import performance
    return performance.GOALS_PROPOSED


def _bonus_prefix():
    import perf_bonus
    return perf_bonus.BONUS_REVIEW


def _ratings_prefix():
    import perf_bonus
    return perf_bonus.RATINGS_DUE


@check("perf_goals_to_approve", _where(_goals_prefix))
def _goals(db, row, memo):
    import performance
    return bool(_memo(memo, ("goals", row.recipient), lambda: performance.goals_waiting_on(db, row.recipient)))


@check("perf_bonus_review", _where(_bonus_prefix))
def _bonus_review(db, row, memo):
    import models
    import perf_bonus
    run = db.get(models.PerfBonusRun, (row.ref_id or "")[len(perf_bonus.BONUS_REVIEW):])
    if run is None:
        return None
    return perf_bonus.review_owed(db, run, row.recipient)


@check("perf_ratings_due", _where(_ratings_prefix))
def _ratings_due(db, row, memo):
    import perf_bonus
    period = (row.ref_id or "")[len(perf_bonus.RATINGS_DUE):]
    if not _MONTH.match(period):
        return None
    by = _memo(memo, "rated_by", lambda: perf_bonus._rated_by(db))
    return bool(perf_bonus.unrated_for(db, row.recipient, period, by))


def _ref(prefix: str):
    return (lambda N: (N.type == _ALERT) & N.ref_id.like(f"{prefix}%"))


@check("perf_goal_answer", _ref("perf-goal-new:"))
def _goal_answer(db, row, memo):
    """New Goal for You: a goal set with them still waits on their word."""
    import performance
    return bool(performance.goals_to_answer(db, row.recipient))


@check("perf_goal_talk", _ref("perf-goal-talk:"))
def _goal_talk(db, row, memo):
    """Let's Talk About a Goal: until they agree or the goal changes."""
    import models
    g = db.get(models.PerfGoal, (row.ref_id or "")[len("perf-goal-talk:"):])
    if g is None:
        return None
    return bool(g.talk_at) and not g.accepted_at and not g.archived_at and (g.asked_by or "") == row.recipient


@check("perf_one_on_one_ask", _ref("perf-1on1-ask:"))
def _one_on_one_ask(db, row, memo):
    """1:1 Requested: until one between the two of them is ahead."""
    import models
    import performance
    S, M = models.PerfOneOnOne, models.PerfMeeting
    who = (row.ref_id or "")[len("perf-1on1-ask:"):]
    if not performance.over(db, row.recipient, who):
        return False
    ids = [i for (i,) in db.query(S.id).filter(S.manager_email == row.recipient, S.report_email == who, S.status == "active").all()]
    now = performance.now_iso()[:19] + "Z"
    return db.query(M.id).filter(M.series_id.in_(ids or ["-"]), M.status == "scheduled", M.at > now).first() is None
