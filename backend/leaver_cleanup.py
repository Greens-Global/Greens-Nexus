"""What still named a person after Offboard (Pranshu, 12/22/2026: people who
left were still on projects, a shift team and a portfolio).

Offboard (routers/hr.apply_status_change) calls `clear` in its own session,
after the task handover. NOT here, on purpose:
  - job roles and Access Groups: an Administrator's own press and hold
    (Neil, 12/05/2026, person_holds.leave_groups);
  - usual hours (shift_assignments): the last Time Sheet is often finished
    after they left and reads them - the briefing skips leavers instead;
  - asana_* rows, finished tasks, punches, comments: the record.

People who left before this existed are cleaned by hand, once:

    python leaver_cleanup.py            # dry run: prints what it would do
    python leaver_cleanup.py --apply    # writes it

Uses DATABASE_URL like the app. Take a backup first.
"""
import argparse

from sqlalchemy import String, cast, func

import database
import models


def _low(v) -> str:
    return v.strip().lower() if isinstance(v, str) else ""


def _without(values, email: str) -> list:
    return [v for v in (values or []) if _low(v) != email]


def clear(db, email: str, to_email: str = "") -> dict:
    """Take `email` off shift teams, projects and open tasks they follow, end
    their Egnyte sign-in, and give the portfolios and open tasks they own to
    `to_email` (nobody = those stay). The caller commits. Counts only: a
    private project is never named on the person's record."""
    em, to = _low(email), _low(to_email)
    out = {"shiftTeams": 0, "projects": 0, "portfolios": 0, "tasksOwned": 0, "tasksFollowed": 0, "egnyte": 0}
    if not em:
        return out
    from routers.task_util import now_iso
    now = now_iso()
    M, P, F, T, E = (models.ShiftGroupMember, models.TaskProject, models.TaskPortfolio, models.Task,
                     models.EgnyteUserToken)
    out["shiftTeams"] = db.query(M).filter(func.lower(M.employee_email) == em).delete(synchronize_session="fetch")
    out["egnyte"] = db.query(E).filter(func.lower(E.email) == em).delete(synchronize_session="fetch")

    for p in db.query(P).all():      # JSON rosters: compared here, whatever their case
        members, followers = _without(p.member_emails, em), _without(p.follower_emails, em)
        roles = {k: v for k, v in (p.member_roles or {}).items() if _low(k) != em}
        if (len(members), len(followers), len(roles)) == (
                len(p.member_emails or []), len(p.follower_emails or []), len(p.member_roles or {})):
            continue
        p.member_emails, p.follower_emails, p.member_roles, p.modified_at = members, followers, roles, now
        out["projects"] += 1

    if to and to != em:
        for f in db.query(F).filter(func.lower(F.owner_email) == em).all():
            f.owner_email, f.modified_at = to, now
            out["portfolios"] += 1
        for t in db.query(T).filter(func.lower(T.owner_email) == em, T.completed.isnot(True)).all():
            t.owner_email, t.modified_at = to, now
            out["tasksOwned"] += 1
    for t in (db.query(T).filter(T.completed.isnot(True),
                                 func.lower(cast(T.follower_emails, String)).contains(em, autoescape=True)).all()):
        keep = _without(t.follower_emails, em)
        if len(keep) != len(t.follower_emails or []):
            t.follower_emails = keep
            out["tasksFollowed"] += 1
    return out


def words(done: dict) -> str:
    """'4 project(s), 1 shift team(s)' - '' when there was nothing."""
    names = {"shiftTeams": "shift team(s)", "projects": "project(s)", "portfolios": "portfolio(s) handed over",
             "tasksOwned": "open task(s) they owned handed over", "tasksFollowed": "open task(s) they followed",
             "egnyte": "Egnyte sign-in ended"}
    return ", ".join(f"{done[k]} {w}" for k, w in names.items() if done.get(k))


def run(db, apply: bool = False) -> list:
    """[(email, given to, what)] for everyone who has left. A dry run does the
    same work and rolls it back, so it prints exactly what --apply would do."""
    from routers.hr import leave_task_teams
    from routers.task_projects import resolve_handover_target
    E = models.NexusEmployee
    rows: dict = {}
    for e in db.query(E).filter(E.work_email != "").order_by(E.id).all():
        rows.setdefault(_low(e.work_email), []).append(e)
    out = []
    for em, people in sorted(rows.items()):
        if not em or any((e.status or "") != "offboarded" for e in people):    # a rehire is not a leaver
            continue
        log = next((x for e in people for x in (e.status_log or [])
                    if isinstance(x, dict) and x.get("to") == "offboarded"), {})
        to = resolve_handover_target(db, em, (log.get("offboarding") or {}).get("handoverTo") or "")
        teams = leave_task_teams(db, em)
        done = clear(db, em, to)
        what = ", ".join(x for x in (f"task teams: {'; '.join(teams)}" if teams else "", words(done)) if x)
        if what:
            out.append((em, to, what))
        db.flush()
    db.commit() if apply else db.rollback()
    return out


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--apply", action="store_true", help="write it (default: dry run)")
    args = ap.parse_args()
    db = database.SessionLocal()
    try:
        rows = run(db, args.apply)
        print(f"{len(rows)} person(s) {'cleaned' if args.apply else 'to clean (dry run)'}:")
        for em, to, what in rows:
            print(f"  {em} -> {to or 'nobody'}: {what}")
    finally:
        db.close()


if __name__ == "__main__":
    main()
