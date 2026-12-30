"""What a person holds (Neil, 12/05/2026, the integration pass, plan
https://claude.ai/artifact/2ATVB5Ee6F7EA7tSvCbeuz).

ONE list of what Nexus has handed a person, extending the 11/14/2026 list of
the settings that name them (hr_life_events.roles_held). Each module
registers what it hands a person with `@holds`, the way approvals register a
source - never a second "what does this person have" query somewhere else.
Read by the person's record in People, by Offboard's review and by the
person themselves.

A row is `{key, label, count, words, link, items, note}`:

  * `count` and `words` say how much ("4 open tickets assigned to them");
  * `items` NAME a thing only where the READER could open it in its own
    module (a job behind the wall, a private property, a ticket's subject are
    never named here) - a count is not a name;
  * `link` is the way in to the module, `note` what Offboard does with it.

Never counted: Ask HR tickets (hidden from every query by default), a
person's logins (Passwords - theirs alone), pay.

Who may read (`may_read`): the person, HR for the person, an Administrator
inside their company reach, and the person's manager line (Neil's call).

Nothing here changes anything. The one action beside it - Remove From Access
Groups, on Offboard - is the caller's own press and hold and runs the Roles
& Access route's own checks per group (`leave_groups`), for before the
last day; becoming Left removes them all (leaver_cleanup.drop_access,
12/22/2026).
"""
from __future__ import annotations

import logging
import re
from dataclasses import dataclass
from typing import Callable

from fastapi import HTTPException
from sqlalchemy import String, cast, func, or_
from sqlalchemy.orm import Session

import models

log = logging.getLogger(__name__)


@dataclass(frozen=True)
class Source:
    key: str
    label: str
    fn: Callable


SOURCES: list[Source] = []


def holds(key: str, label: str):
    def deco(fn):
        SOURCES.append(Source(key, label, fn))
        return fn
    return deco


_PLAIN_ADDRESS = re.compile(r"[a-z0-9@.+_-]+")


def _n(n: int, one: str, many: str) -> str:
    return f"{n} {one if n == 1 else many}"


def _name(emp) -> str:
    return (emp.display_name or f"{emp.first_name or ''} {emp.last_name or ''}").strip() or (emp.work_email or "")


def _email(emp) -> str:
    return (emp.work_email or "").strip().lower()


def _person_user(db: Session, emp) -> dict:
    import auth
    em = _email(emp)
    return {"email": em, "level": auth.level_for(em, db)}


# ── who may read ─────────────────────────────────────────────────────────────

def may_read(db: Session, user: dict, emp) -> bool:
    me, em = (user.get("email") or "").strip().lower(), _email(emp)
    if not me or emp is None:
        return False
    if me == em:
        return True
    import hr_access
    if hr_access.is_hr_for_company(db, user, emp.company or ""):
        return True
    if not em:
        return False
    from routers.timeclock import _reporting_line
    return me in _reporting_line(db, em)


# ── the sources ──────────────────────────────────────────────────────────────

@holds("reports", "Direct Reports")
def _reports(db, emp, reader):
    import hr_life_events as hle
    rows = [r for r in hle.direct_reports(db, emp) if r["kind"] == "manager"]
    return {"count": len(rows), "words": _n(len(rows), "person reports to them", "people report to them"),
            "items": [{"title": r["name"], "detail": r["jobTitle"], "ref": f"person:{r['id']}", "email": r["email"]} for r in rows],
            "link": {"view": "hr", "sub": "hr-people"},
            "note": "Offboard asks who they report to from then on."}


@holds("roles", "Settings That Name Them")
def _roles(db, emp, reader):
    import hr_life_events as hle
    rows = hle.roles_held(db, _email(emp))
    return {"count": len(rows), "words": _n(len(rows), "setting names them", "settings name them"),
            "items": [{"title": r["label"], "detail": r["where"], "link": r["link"]} for r in rows],
            "note": "Nexus does not change these by itself - open each and pick someone else."}


@holds("tasks", "Tasks")
def _tasks(db, emp, reader):
    from routers import my_work
    n = len(my_work.my_open_task_rows(db, _person_user(db, emp), _email(emp)))
    return {"count": n, "words": _n(n, "open task assigned to them", "open tasks assigned to them"),
            "link": {"view": "tasks", "sub": ""}, "note": "Offboard hands these to the person you pick."}


@holds("teams", "Task Teams")
def _teams(db, emp, reader):
    em = _email(emp)
    T = models.TaskTeam
    # Three columns, and only the teams whose list could hold the address -
    # the exact match is still made below (People review, 12/29/2026). An
    # address with an unusual character is not narrowed: the stored list may
    # write it another way.
    q = db.query(T.name, T.member_emails, T.approval_status).order_by(T.name)
    if _PLAIN_ADDRESS.fullmatch(em):
        q = q.filter(func.lower(cast(T.member_emails, String)).like(f"%{em}%"))
    rows = [t for t in (q.all() if em else [])
            if em in {(m or "").strip().lower() for m in (t.member_emails or [])}]
    return {"count": len(rows), "words": _n(len(rows), "task team", "task teams"),
            # A personal team is its creator's alone: counted, never named.
            "items": [{"title": t.name or "Team", "detail": "Task Team"} for t in rows
                      if (t.approval_status or "approved") == "approved"],
            "link": {"view": "tasks", "sub": ""}, "note": "Becoming Left takes them off every task team."}


@holds("tickets", "Tickets")
def _tickets(db, emp, reader):
    import property_links
    T = models.TaskTicket
    # Assigned work only. Ask HR tickets never reach this query (database.py).
    n = (db.query(func.count(T.id)).filter(func.lower(T.assignee_email) == _email(emp),
                                           T.status.notin_(property_links.CLOSED_STATES)).scalar()) or 0
    return {"count": n, "words": _n(n, "open ticket assigned to them", "open tickets assigned to them"),
            "link": {"view": "tickets", "sub": ""}, "note": "Reassign these in Tickets."}


@holds("training", "Training")
def _training(db, emp, reader):
    from routers import kb_training
    n = sum(1 for c in kb_training.my_training_summary(db, _email(emp))["due"] if c.get("assigned"))
    return {"count": n, "words": _n(n, "assigned course not finished", "assigned courses not finished"),
            "link": {"view": "sop", "sub": "compliance"}}


def held_items(db: Session, email: str) -> list:
    """Every item still with the person, by name: assigned to them (Return
    Pending after Left included) or checked out and handed over. The ONE
    "what equipment do they hold" rule - the Items row here and the
    offboarding checklist's equipment steps both read it (12/14/2026).
    [{name, serial, kind: assigned|checked_out}]"""
    em = (email or "").strip().lower()
    if not em:
        return []
    Item, Co = models.Item, models.ItemCheckout
    kept = (db.query(Item.name, Item.serial_number)
            .filter(func.lower(Item.assigned_to_email) == em, Item.deleted_at == "").order_by(Item.name).all())
    out = (db.query(Item.name, Item.serial_number).join(Co, Co.item_id == Item.id)
           .filter(func.lower(Co.requested_by_email) == em, Co.status.in_(("pending_receipt", "allocated")))
           .order_by(Item.name).all())
    return ([{"name": n or "Item", "serial": s or "", "kind": "assigned"} for n, s in kept]
            + [{"name": n or "Item", "serial": s or "", "kind": "checked_out"} for n, s in out])


@holds("items", "Items")
def _items(db, emp, reader):
    held = held_items(db, _email(emp))
    kept = sum(1 for h in held if h["kind"] == "assigned")
    out = len(held) - kept
    parts = [p for p in (_n(kept, "item assigned to them", "items assigned to them") if kept else "",
                         _n(out, "item checked out", "items checked out") if out else "") if p]
    return {"count": kept + out, "words": ", ".join(parts), "link": {"view": "inventory", "sub": ""},
            "note": "Becoming Left moves their items to Return Pending."}


@holds("properties", "Properties")
def _properties(db, emp, reader):
    """The assets whose OWN row names them PM / Asset Manager (or Operator) -
    Asset Management's one rule (equipment_reminders.asset_manager_email: the
    contact's email, else the one person of that name). A parcel that only
    inherits its lead's manager is the lead's row, not a second one."""
    import auth
    import equipment_reminders as er
    import property_links
    em = _email(emp)
    people = er._People(db)
    allowed = property_links.asset_scope(db, reader)
    mine = [p for p in db.query(models.PropertyAsset).all()
            if not (p.payload or {}).get("deleted") and er.asset_manager_email(p, {}, people, 3) == em
            # A private asset, or one outside the reader's reach, is not there at all.
            and property_links.viewable(p, reader) and property_links.in_scope(p, allowed)]
    opens = (int(reader.get("level") or 0) >= auth._LEVELS["administrator"]
             or property_links.is_asset_reader(db, reader))
    mine.sort(key=lambda p: property_links.display_name(p).lower())
    return {"count": len(mine), "words": _n(len(mine), "asset names them Asset Manager", "assets name them Asset Manager"),
            "items": [{"title": property_links.display_name(p),
                       **({"ref": f"property:{p.id}"} if property_links.asset_kind(p) == "property" else {})}
                      for p in mine] if opens else [],
            "link": {"view": "property-asset", "sub": "asset-portfolio"},
            "note": "Pick a new Asset Manager on each asset's Details."}


@holds("jobs", "Construction Jobs")
def _jobs(db, emp, reader):
    from routers import construction
    em = _email(emp)
    P = models.ConstructionProject
    rows = []
    # Only what is read below and by the job's own read rule, and only the
    # live jobs (People review, 12/29/2026).
    for p in (db.query(P.id, P.name, P.manager_emails, P.executive_emails, P.worker_emails, P.company_id)
              .filter(P.deleted_at == "", P.archived == False,  # noqa: E712
                      or_(P.status.is_(None), P.status.notin_(("complete", "archived")))).all()):
        role = next((word for word, lst in (("Manager", p.manager_emails), ("Executive", p.executive_emails),
                                            ("Crew", p.worker_emails))
                     if em in [str(x).strip().lower() for x in (lst or [])]), "")
        if role:
            rows.append((p, role))
    rows.sort(key=lambda r: (r[0].name or "").lower())
    return {"count": len(rows), "words": _n(len(rows), "live job they are on", "live jobs they are on"),
            "items": [{"title": p.name or "Job", "detail": role, "ref": f"job:{p.id}"}
                      for p, role in rows if construction._may_read(db, reader, p)],
            "link": {"view": "ops", "sub": ""},
            "note": "A job's managers and crew are changed under Edit Job."}


@holds("workflows", "Workflows")
def _workflows(db, emp, reader):
    W = models.Workflow
    n = (db.query(func.count(W.id)).filter(func.lower(W.owner_email) == _email(emp),
                                           W.status.in_(("active", "paused", "needs_attention"))).scalar()) or 0
    return {"count": n, "words": _n(n, "workflow runs as them", "workflows run as them"),
            "link": {"view": "workflows", "sub": ""},
            "note": "A workflow's steps run as its owner - give each a new owner in Workflows."}


@holds("pages", "Knowledge Base")
def _pages(db, emp, reader):
    D = models.KbDocument
    n = (db.query(func.count(D.id)).filter(func.lower(D.owner_email) == _email(emp),
                                           D.status != "archived").scalar()) or 0
    return {"count": n, "words": _n(n, "page they own", "pages they own"), "link": {"view": "sop", "sub": ""},
            "note": "Reviews of a page go to its owner - pick a new one on each page."}


def group_rows(db: Session, email: str) -> list:
    """The person's access groups and job roles. Read once a request: the
    Access Groups row and the Remove From Access Groups control both ask."""
    import request_memo
    G, M = models.NexusGroup, models.NexusGroupMember
    em = (email or "").strip().lower()
    return list(request_memo.get(db, f"person_holds.groups:{em}", lambda: (
        db.query(G).join(M, M.group_id == G.id).filter(func.lower(M.email) == em).order_by(G.name).all())))


@holds("groups", "Access Groups")
def _groups(db, emp, reader):
    rows = group_rows(db, _email(emp))
    return {"count": len(rows), "words": _n(len(rows), "access group or job role", "access groups and job roles"),
            "items": [{"title": g.name or "Group", "detail": "Job Role" if g.is_job_role else "Access Group"} for g in rows],
            "link": {"view": "admin-console", "sub": "access"},
            "note": "Becoming Left takes them out of all of these. The exit record keeps the names."}


# ── the one read ─────────────────────────────────────────────────────────────

def for_person(db: Session, reader: dict, emp) -> dict:
    """{name, left, rows, errors, canLeaveGroups}. `rows` lists only what
    there is, in registration order; a source that fails is named in
    `errors` ("Couldn't load Tickets") - never read as "nothing"."""
    rows, errors = [], []
    for s in SOURCES:
        # A source that answers with a refusal has failed like any other: none
        # of them refuses to say "not yours to see", so it is named, never
        # read as "nothing" (People review, 12/29/2026).
        try:
            got = s.fn(db, emp, reader) or {}
        except Exception:   # noqa: BLE001 - one module failing never blanks the list
            log.exception("person holds source %s failed", s.key)
            try:
                db.rollback()
            except Exception:   # noqa: BLE001
                pass
            errors.append({"source": s.key, "label": s.label})
            continue
        if int(got.get("count") or 0) <= 0:
            continue
        rows.append({"key": s.key, "label": s.label, "count": int(got["count"]), "words": got.get("words") or "",
                     "items": (got.get("items") or [])[:40], "link": got.get("link"), "note": got.get("note") or ""})
    import auth
    plain = [g for g in group_rows(db, _email(emp)) if not g.is_job_role]
    return {"name": _name(emp), "left": (emp.status or "") == "offboarded", "rows": rows, "errors": errors,
            # Never offered under Act As: the route refuses it there.
            "canLeaveGroups": bool(plain) and int(reader.get("level") or 0) >= auth._LEVELS["administrator"]
            and (reader.get("email") or "").strip().lower() != _email(emp) and not reader.get("acting_as")}


def leave_groups(db: Session, user: dict, emp) -> dict:
    """Take the person out of their access groups - the caller's own press
    and hold, one group at a time through Roles & Access's own route, so its
    checks (a flagged group is a Super Administrator's, the company wall, the
    Administrator limits) decide each one. A job role is never touched here.
    {removed: [names], kept: [{name, why}]}."""
    import auth
    from routers import groups
    if int(user.get("level") or 0) < auth._LEVELS["administrator"]:
        raise HTTPException(403, "Only an Administrator changes who is in an access group.")
    em = _email(emp)
    if not em or em == (user.get("email") or "").strip().lower():
        raise HTTPException(400, "Your own access groups are changed by someone else.")
    removed, kept = [], []
    for g in group_rows(db, em):
        name = g.name or "Group"
        if g.is_job_role:
            kept.append({"name": name, "why": "A job role - use Change Role."})
            continue
        try:
            groups.remove_member(g.id, em, user=user, db=db)
            removed.append(name)
        except HTTPException as e:
            db.rollback()
            kept.append({"name": name, "why": str(e.detail)})
    return {"removed": removed, "kept": kept}


# ── away over a date ─────────────────────────────────────────────────────────

def _inside_wall(db: Session, reader: dict, emails: list) -> list:
    """The addresses the reader's company wall lets them see - the people
    directory's own rule (/myhr/directory): their companies, and for an
    Administrator the people with no company. Walls off = all of them."""
    import auth
    scope = auth.company_scope(reader, db)
    if scope is None:
        return emails
    blank_ok = auth.admits_blank(scope)
    E = models.NexusEmployee
    seen = set()
    for em, company in (db.query(func.lower(E.work_email), E.company)
                        .filter(func.lower(E.work_email).in_(emails)).all()):
        if (company or "") in scope or (blank_ok and not (company or "")):
            seen.add(em)
    return [e for e in emails if e in seen]


def away_on(db: Session, emails: list, day: str, reader: dict | None = None) -> dict:
    """{email: {from, to}} for the people with APPROVED whole-day time off or
    leave covering `day` (YYYY-MM-DD) - the quiet line under an assignee
    ("away 12/08 to 12/12"). Like the Contact Directory, it only ever says
    away and the dates: never the type, the note or who decided it. A
    part-day request is not "away". With a `reader`, someone their company
    wall hides is left out, as in every people picker (People review,
    12/29/2026)."""
    emails = sorted({(e or "").strip().lower() for e in emails if (e or "").strip()})[:25]
    if emails and reader is not None:
        emails = _inside_wall(db, reader, emails)
    if not emails or not day:
        return {}
    out: dict = {}

    def keep(email: str, start: str, end: str):
        cur = out.get(email)
        if cur is None or start < cur["from"]:
            out[email] = {"from": start, "to": max(end, cur["to"]) if cur else end}
        elif end > cur["to"]:
            cur["to"] = end

    T = models.TimeOffRequest
    for r in (db.query(T).filter(T.status == "approved", T.start_date <= day, T.end_date >= day,
                                 func.lower(T.employee_email).in_(emails)).all()):
        if r.start_time and r.end_time and r.start_date == r.end_date:
            continue
        keep((r.employee_email or "").lower(), r.start_date, r.end_date)
    E, L = models.NexusEmployee, models.HrLeaveRequest
    ids = {e.id: (e.work_email or "").lower() for e in db.query(E).filter(func.lower(E.work_email).in_(emails)).all()}
    if ids:
        for r in (db.query(L).filter(L.status == "approved", L.start_date <= day, L.end_date >= day,
                                     L.employee_id.in_(list(ids))).all()):
            keep(ids[r.employee_id], r.start_date, r.end_date)
    return out
