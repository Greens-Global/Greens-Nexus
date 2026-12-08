"""Hiring Setup (Neil, 12/08/2026: "there's a lot of stuff that's been built,
but not correctly set up ... This is an issue with setup and not building").

One list, under Settings > Hiring & Onboarding, of what hiring needs and does
not have yet - read with hiring's OWN rules, never a second copy of them:

- who makes the final call: hiring_screening.department_head (the
  department's head, else its backup, else the role's default manager). When
  it finds nobody, the final call falls back to the company's HR contact
  (hiring_decision.decider) - the case Neil hit with Ops on 12/08/2026;
- an offer letter to send: hr_life_events.packet_choices(..., "offer");
- an interview questionnaire: the role's own, else the General one.

Only what hiring actually touches is checked - each company's own job roles,
and any role an open candidate or job opening uses there - so a company that
never hires is not a page of noise. Read only; the caller's People reach
(hr_scope) decides which companies it covers.
"""
from types import SimpleNamespace

from sqlalchemy.orm import Session

import models

_OPEN_OPENINGS = ("draft", "open", "paused")
_DONE = ("hired", "rejected")


def _in_use(db: Session, companies: dict) -> tuple:
    """(company, role id, department) pairs hiring touches, and the companies
    with a candidate or an opening in progress."""
    pairs, hiring = set(), set()
    for c in (db.query(models.HrCandidate.company, models.HrCandidate.role_id, models.HrCandidate.department)
              .filter(models.HrCandidate.stage.notin_(_DONE))):
        if c.company in companies:
            pairs.add((c.company, c.role_id or "", (c.department or "").strip()))
            hiring.add(c.company)
    for o in (db.query(models.HrJobOpening.company, models.HrJobOpening.role_id, models.HrJobOpening.department)
              .filter(models.HrJobOpening.status.in_(_OPEN_OPENINGS))):
        if o.company in companies:
            pairs.add((o.company, o.role_id or "", (o.department or "").strip()))
            hiring.add(o.company)
    return pairs, hiring


def check(db: Session, scope) -> list:
    """[{kind, companyId, companyName, department?, roles?}] - kind is
    department_head | offer_letter | questionnaire. `scope` = hr_scope
    (None = every company)."""
    from hiring_screening import department_head
    from hr_life_events import packet_choices
    companies = {e.id: e.name or "" for e in db.query(models.HrEntity).all()
                 if scope is None or e.id in scope}
    roles = {r.id: r for r in db.query(models.NexusGroup).filter(models.NexusGroup.is_job_role == 1).all()}
    pairs, hiring = _in_use(db, companies)
    pairs |= {(r.company_id, r.id, (r.department or "").strip()) for r in roles.values() if r.company_id in companies}

    items = []
    headless = {}                    # (company, department) -> role names
    for company, rid, dept in pairs:
        if department_head(db, SimpleNamespace(company=company, role_id=rid, department=dept)):
            continue
        role = roles.get(rid)
        d = ((role.department if role is not None else "") or dept).strip()
        headless.setdefault((company, d), set()).add(role.name if role is not None else "")
    for (company, d), names in sorted(headless.items(), key=lambda kv: (companies[kv[0][0]].lower(), kv[0][1].lower())):
        items.append({"kind": "department_head", "companyId": company, "companyName": companies[company],
                      "department": d, "roles": sorted(n for n in names if n)})

    for company in sorted(hiring, key=lambda c: companies[c].lower()):
        if not packet_choices(db, company, "offer"):
            items.append({"kind": "offer_letter", "companyId": company, "companyName": companies[company]})

    tpls = db.query(models.HrInterviewTemplate).all()
    if not any(t.is_general for t in tpls):
        linked = {rid for t in tpls for rid in (t.role_ids or [])}
        bare = {}
        for company, rid, _ in pairs:
            if rid in roles and rid not in linked:
                bare.setdefault(company, set()).add(roles[rid].name)
        for company, names in sorted(bare.items(), key=lambda kv: companies[kv[0]].lower()):
            items.append({"kind": "questionnaire", "companyId": company, "companyName": companies[company],
                          "roles": sorted(names)})
    return items
