"""Hiring Setup (Neil, 12/08/2026: "there's a lot of stuff that's been built,
but not correctly set up ... This is an issue with setup and not building").

One list, under Settings > Hiring & Onboarding, of what hiring needs and does
not have yet - read with hiring's OWN rules, never a second copy of them:

- who makes the final call: hiring_screening.department_head (the
  department's head, else its backup, else the role's default manager). When
  it finds nobody, the final call falls back to the company's HR contact
  (hiring_decision.decider) - the case Neil hit with Ops on 12/08/2026;
- an offer letter to send: hr_life_events.packet_choices(..., "offer");
- an interview questionnaire: the role's own, else the General one;
- someone to sign for the company: a role's own document (its NDA) that has
  a company signature spot, joining a hiring packet whose signing order has
  nobody for it. Without this HR finds out when a new hire is waiting - the
  packet refuses to send (hr_packet_docs.config_problems says the same).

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
    department_head | offer_letter | questionnaire | document_signer (with
    document, packet, signer). `scope` = hr_scope (None = every company)."""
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
    items += _unsigned_role_docs(db, companies, roles, pairs)
    return items


def _unsigned_role_docs(db: Session, companies: dict, roles: dict, pairs: set) -> list:
    """A role's document with a signature spot nobody in the packet signs.
    Each of the company's hiring packets the document would join - by the
    place it is kept for, and the packet's own roles - is checked."""
    import hr_packet_docs as hpd
    from hr_life_events import is_documents, packet_choices
    spots, found = {}, {}        # template id -> (name, signature keys);  (company, doc, packet, key) -> role names
    for company, rid in sorted({(c, r) for c, r, _ in pairs if r in roles}):
        for row in roles[rid].hiring_docs or []:
            tid = row.get("templateId") if isinstance(row, dict) else ""
            if not tid:
                continue
            if tid not in spots:
                snaps, _ = hpd.load_snaps(db, [tid])
                spots[tid] = (snaps[0].name, set(snaps[0].signature_roles)) if snaps else ("", set())
            name, keys = spots[tid]
            for p in packet_choices(db, company, "hire") if keys else []:
                if (not is_documents(p) or not hpd.role_doc_applies(row, p.country or "", p.region or "")
                        or (p.role_ids and rid not in p.role_ids)):
                    continue
                signers = {s["key"] for s in hpd.signing_flow(p) if s["action"] == "sign"}
                for key in sorted(keys - signers):
                    found.setdefault((company, name, p.name or "Unnamed", key), set()).add(roles[rid].name)
    return [{"kind": "document_signer", "companyId": c, "companyName": companies[c], "document": doc,
             "packet": packet, "signer": key, "roles": sorted(names)}
            for (c, doc, packet, key), names in sorted(found.items(), key=lambda kv: (companies[kv[0][0]].lower(),) + kv[0][1:])]
