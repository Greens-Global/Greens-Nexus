"""What still named a person after Offboard (Pranshu, 12/22/2026: people who
left were still on projects, a shift team and a portfolio) - and, since the
same day, their job role and Access Groups (`drop_access`; replaces "nothing
is removed by itself" of 12/05/2026 for someone who becomes Left).

Offboard (routers/hr.apply_status_change) calls both in its own session,
after the task handover. NOT here, on purpose:
  - usual hours (shift_assignments): the last Time Sheet is often finished
    after they left and reads them - the briefing skips leavers instead;
  - asana_* rows, finished tasks, punches, comments: the record.

People who left before this existed are cleaned by hand, once:

    python leaver_cleanup.py            # dry run: prints what it would do
    python leaver_cleanup.py --apply    # writes it

Uses DATABASE_URL like the app. Take a backup first.
"""
import argparse
import json

from sqlalchemy import String, and_, cast, func, or_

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


def works_elsewhere(db, emp) -> bool:
    """Another People record with this email that has not left: the address is still someone's."""
    E = models.NexusEmployee
    return db.query(E.id).filter(func.lower(E.work_email) == _low(emp.work_email), E.id != emp.id,
                                 E.status != "offboarded").first() is not None


def account_in_use(db, emp) -> bool:
    """Is this record's Microsoft 365 account somebody's who still works here? The
    other record at the address uses it - unless that one is linked to an account
    of its own, and this is an older, separate one. Nothing is blocked, renamed or
    released on an account in use (People review, 01/01/2027)."""
    E, mine = models.NexusEmployee, _low(emp.m365_id)
    em = _low(emp.work_email)
    here = db.query(E.work_email, E.m365_id).filter(
        E.id != emp.id, E.status != "offboarded",
        or_(and_(em != "", func.lower(E.work_email) == em), and_(mine != "", func.lower(E.m365_id) == mine))).all()
    return any(not mine or not _low(m) or _low(m) == mine for _, m in here)


def drop_access(db, emp, actor: str = "", reason: str = "Left the company", via: str = "offboard") -> dict:
    """Take a leaver - or someone removed from Nexus - out of their job role and every Access Group. What they
    held is returned for the status entry (a rehire is set up again by hand,
    the checklist and the last Time Sheet still read it); {} = nothing held.
    The tier goes back to Employee, as Remove From Role does
    (jobroles.unassign_job_role). The caller commits, then clears the caches."""
    from routers.task_util import now_iso
    em = _low(emp.work_email)
    G, M, R = models.NexusGroup, models.NexusGroupMember, models.NexusRole
    held = (db.query(G).join(M, M.group_id == G.id).filter(func.lower(M.email) == em).order_by(G.name).all()
            if em else [])
    tier = db.query(R).filter(func.lower(R.email) == em).first() if em else None
    above = tier is not None and tier.role != "employee"
    if not held and not above:
        return {}
    role = next((g for g in held if g.is_job_role), None)
    out = {"jobRoleId": role.id if role else "", "jobRole": role.name if role else "",
           "groups": [g.name or "Group" for g in held if not g.is_job_role],
           "noTimeClock": next((g.name or "a role" for g in held if g.time_tracking_exempt == 1), "")}
    db.query(M).filter(func.lower(M.email) == em).delete(synchronize_session="fetch")
    if above:      # set by hand too, with no job role behind it
        out["tier"] = tier.role
        tier.role, tier.assigned_by, tier.tier_pinned = "employee", actor or "offboard", False
    db.add(models.AuditLog(timestamp=now_iso(), user_email=_low(actor), user_role="", action="Changed role",
                           resource_type="employee", resource_id=emp.id,
                           details=json.dumps({"employee": em, "from": out["jobRole"] or "No role", "to": "No role",
                                               "groups": out["groups"], "tier": out.get("tier", ""),
                                               "reason": reason, "via": via})))
    return out


def forget(emails) -> None:
    """Drop the cached roles and grants, once the change is committed."""
    import auth
    import cache
    for em in emails:
        auth.invalidate_role_cache(_low(em))
    cache.module_grants.invalidate()


def access_held(status: str, status_log) -> dict:
    """What `drop_access` recorded for someone who is Left now, else {}."""
    if status != "offboarded":
        return {}
    entry = next((x for x in (status_log or []) if isinstance(x, dict) and x.get("to") == "offboarded"), {})
    return entry.get("access") or {}


def access_words(done: dict) -> str:
    bits = [f"the {done['jobRole']} job role"] if done.get("jobRole") else []
    if done.get("groups"):
        bits.append(f"{len(done['groups'])} access group(s)")
    return " and ".join(bits)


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
        access = drop_access(db, people[-1], "leaver_cleanup")
        if access:      # on every record of theirs, so whichever is read knows
            for e in people:
                log, first = [], True
                for x in (e.status_log or []):
                    mine = first and isinstance(x, dict) and x.get("to") == "offboarded"
                    log.append({**x, "access": access} if mine else x)
                    first = first and not mine
                e.status_log = log
        what = ", ".join(x for x in (f"task teams: {'; '.join(teams)}" if teams else "", words(done),
                                     access_words(access)) if x)
        if what:
            out.append((em, to, what))
        db.flush()
    if not apply:
        db.rollback()
        return out
    db.commit()
    forget([em for em, _to, _what in out])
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
