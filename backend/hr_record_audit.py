"""Records Audit (Pranshu, Oct 23 2026, after Neil's Colin case on Oct 22: a
full onboarding packet but no picture ID on file, found only when an attorney
asked): "NEXUS should auto audit the details if something is missing for an
employee or any documents got expired then it should notify us".

Every morning (reminders_loop, in a thread) each active or onboarding
person's record is checked for what HR must have on file and for documents
past their expiry date - the same evidence the checklist signals read, so a
gap here is a step a checklist would not tick. HR hears once per company:
ONE bell per recipient, rewritten in place (CLAUDE.md), raised again when the
list changes or a week after it was last raised, and closed when the company
is complete. Recipients are the HR department's head and backup, else the
company's HR contact, else the Global Admins - the checklist owner chain.

People > Records Audit lists the same gaps (gaps() is the one calculation);
the bell and the screen never disagree. Off switch: Global Settings >
Notifications & Communications > HR & Compliance Reminders > Records Audit.
"""
import json
import uuid
from datetime import date, datetime, timedelta, timezone

from sqlalchemy import func

import hr_checklists as hc
from models import HrDocument, HrEntity, NexusEmployee, NexusNotification
import job_switch

NTYPE = "hr_record_audit"
STATUSES = ("active", "onboarding")
RAISE_AGAIN_DAYS = 7
ACTION = {"view": "hr", "sub": "hr-people"}
_KIND_NAMES = {"id": "Picture ID", "contract": "Contract", "certificate": "Certificate", "resume": "Resume"}


def _today() -> date:
    return datetime.now(timezone.utc).date()


def _expired(d: str, today: str) -> bool:
    return bool(d) and d[:10] < today


def gaps(db, emp: NexusEmployee, docs: list = None) -> list:
    """What is missing or expired on this person's record, as HR reads it."""
    return [words for _, words in gap_items(db, emp, docs)]


# Each gap's kind (People > Tools > Records Audit, Neil 12/16/2026: counts by
# kind, a filter per kind and a way to the tab that fixes it). The words are
# the bell's, unchanged.
KINDS = {
    "manager": "No manager", "start_date": "No start date", "worker_type": "No worker type",
    "personal_email": "No personal email", "emergency": "No emergency contact",
    "picture_id": "No picture ID on file", "picture_id_expired": "Picture ID expired",
    "work_auth_expired": "Work authorization expired", "work_auth": "Work authorization not verified",
    "certification": "Certification expired", "document": "Document expired", "contract": "Contract ended",
}


def gap_items(db, emp: NexusEmployee, docs: list = None) -> list:
    """[(kind, words)] - gaps() with each gap's KINDS key."""
    today = _today().isoformat()
    docs = docs if docs is not None else db.query(HrDocument).filter(HrDocument.employee_id == emp.id).all()
    out = []
    # The top of the org (Neil Kadakia) manages others and has nobody above.
    if not emp.manager_email and not (emp.work_email and db.query(NexusEmployee.id).filter(
            NexusEmployee.status.in_(STATUSES),
            func.lower(NexusEmployee.manager_email) == emp.work_email.lower()).first()):
        out.append(("manager", "No manager"))
    if not emp.start_date:
        out.append(("start_date", "No start date"))
    if not emp.employment_type:
        out.append(("worker_type", "No worker type"))
    if not emp.personal_email:
        out.append(("personal_email", "No personal email"))
    if not hc._sig_personal_details(db, emp, ""):
        out.append(("emergency", "No emergency contact"))
    ids = [d for d in docs if d.kind == "id"]
    # An ID HR saw in Egnyte closes the gap until the date it expires
    # (hc.egnyte_id, Neil 12/16/2026).
    seen = hc.egnyte_id(emp)
    seen_until = (seen.get("expiresOn") or "")[:10]
    if seen and not _expired(seen_until, today):
        pass
    elif not ids and seen:
        out.append(("picture_id_expired", f"Picture ID expired {hc.us_date(seen_until)}"))
    elif not ids:
        out.append(("picture_id", "No picture ID on file"))
    elif all(_expired(d.expires_on or "", today) for d in ids):
        last = max(d.expires_on for d in ids)
        out.append(("picture_id_expired", f"Picture ID expired {hc.us_date(last)}"))
    c = emp.compliance or {}
    exp = str(c.get("expiryDate") or "")[:10]
    if _expired(exp, today):
        out.append(("work_auth_expired", f"Work authorization expired {hc.us_date(exp)}"))
    elif (hc.person_country(db, emp) == "US" and c.get("status") != "verified"
          and (emp.employment_type or "") != "contractor"):   # no I-9 for an independent contractor
        out.append(("work_auth", "Work authorization not verified"))
    # Any other dated document: expired unless a newer one of the same kind
    # (other than "other", which is per file) is still good. A certification
    # is matched by its NAME, not its kind (12/10/2026, hr_certifications):
    # a renewed forklift card clears the old one, a new CPR card does not.
    import hr_certifications
    replaced = hr_certifications.replaced_ids(docs)
    for d in docs:
        if d.kind == "id" or not _expired(d.expires_on or "", today):
            continue
        if d.kind == hr_certifications.KIND:
            if d.id not in replaced:
                out.append(("certification", f"Certification \"{hr_certifications.name_of(d)}\" expired {hc.us_date(d.expires_on)}"))
            continue
        if d.kind != "other" and any(x is not d and x.kind == d.kind and (x.created_at or "") > (d.created_at or "")
                                     and not _expired(x.expires_on or "", today) for x in docs):
            continue
        out.append(("document", f"{_KIND_NAMES.get(d.kind) or 'Document'} \"{d.file_name}\" expired {hc.us_date(d.expires_on)}"))
    end = str((emp.contractor or {}).get("contract_end") or "")[:10]
    if _expired(end, today):
        out.append(("contract", f"Contract ended {hc.us_date(end)}"))
    return out


def company_report(db, entity_id: str = None, scope=None, checked: list = None) -> list:
    """[{id, name, company, gaps, items}] for everyone with a gap, by company
    then name. `scope` is hr_scope(): None = every company. `checked`, when
    given, is filled with how many people were checked (the page's "of N")."""
    from routers.hr import _scoped
    from sqlalchemy import or_
    q = db.query(NexusEmployee).filter(NexusEmployee.status.in_(STATUSES))
    # Guests, investors and other externals are not employees: no manager,
    # start date or picture ID is owed for them (People review, 11/11/2026).
    q = q.filter(or_(NexusEmployee.identity_type.is_(None),
                     NexusEmployee.identity_type.notin_(("guest", "external"))))
    if entity_id is not None:
        q = q.filter(NexusEmployee.company == entity_id)
    people = _scoped(q, scope).all()
    if checked is not None:
        checked.append(len(people))
    docs = {}
    if people:
        for d in db.query(HrDocument).filter(HrDocument.employee_id.in_([p.id for p in people])).all():
            docs.setdefault(d.employee_id, []).append(d)
    out = []
    for p in people:
        g = gap_items(db, p, docs.get(p.id, []))
        if g:
            out.append({"id": p.id, "name": hc.full_name(p), "company": p.company or "",
                        "jobTitle": p.job_title or "", "gaps": [w for _, w in g],
                        "items": [{"kind": k, "words": w} for k, w in g]})
    out.sort(key=lambda x: (x["company"], x["name"].lower()))
    return out


def recipients(db, entity: HrEntity) -> list:
    """The HR department's head and backup, else the HR contact, else the Global Admins."""
    stand_in = NexusEmployee(company=entity.id, work_email="", manager_email="")
    return hc.resolve_owners(db, "hr", stand_in, hc.role_owners(db, entity.id, with_backup=True), entity)


def _text(company: str, rows: list) -> tuple:
    n = len(rows)
    title = f"Records Audit: {company} - {n} {'Person Needs' if n == 1 else 'People Need'} Attention"
    lines = [f"- {r['name']}: {', '.join(r['gaps'])}" for r in rows[:8]]
    if n > 8:
        lines.append(f"- and {n - 8} more - open People > Records Audit")
    return title, "\n".join(lines)


def _upsert(db, recipient: str, entity: HrEntity, title: str, body: str, done: bool) -> bool:
    row = (db.query(NexusNotification)
           .filter(NexusNotification.type == NTYPE, NexusNotification.ref_id == entity.id,
                   NexusNotification.recipient == recipient)
           .with_for_update().first())
    now = datetime.now(timezone.utc)
    if row is None:
        if done:
            return False
        db.add(NexusNotification(
            id=str(uuid.uuid4()), type=NTYPE, recipient=recipient, title=title, body=body, ref_id=entity.id,
            item_name="", requested_by="", action=json.dumps(ACTION), actioned=False, read_by="",
            company=entity.id, created_at=now.isoformat()))
        return True
    if done:
        if row.actioned:
            return False
        row.title, row.body, row.actioned = title, body, True
        return True
    stale = (row.created_at or "")[:10] <= (now.date() - timedelta(days=RAISE_AGAIN_DAYS)).isoformat()
    if row.title == title and row.body == body and not row.actioned and not stale:
        return False
    row.title, row.body, row.read_by, row.actioned = title, body, "", False
    row.created_at = now.isoformat()
    return True


def run_daily() -> int:
    """The morning pass. Own session and commit, like hr_checklists.run_daily."""
    if job_switch.off("hr_record_audit"):   # Workflows > Automations switch
        return 0
    import hr_reminder_config
    from database import SessionLocal
    db = SessionLocal()
    sent = 0
    try:
        if not hr_reminder_config.get_config(db)["recordAudit"]["enabled"]:
            return 0
        report = company_report(db)
        by_co = {}
        for r in report:
            by_co.setdefault(r["company"], []).append(r)
        open_cos = {x.ref_id for x in db.query(NexusNotification.ref_id)
                    .filter(NexusNotification.type == NTYPE, NexusNotification.actioned.is_(False))}
        for entity in db.query(HrEntity).filter(HrEntity.id.in_(set(by_co) | open_cos)).all():
            rows = by_co.get(entity.id, [])
            name = entity.name or "Company"
            title, body = _text(name, rows) if rows else (
                f"Records Audit: {name} - All Records Complete", "Everyone's record is complete and nothing has expired.")
            for r in recipients(db, entity):
                sent += _upsert(db, r.lower(), entity, title, body, done=not rows)
        db.commit()
        print(f"[records-audit] {len(report)} people with gaps, {sent} bell(s) raised or closed")
        return sent
    except Exception as e:   # noqa: BLE001 - the audit never stops the morning loop
        db.rollback()
        print(f"[records-audit] pass failed: {e}")
        return 0
    finally:
        db.close()

