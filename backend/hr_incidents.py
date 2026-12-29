"""Corrective Action - incidents, HR's review and the notice (Neil, 12/07/2026).

    HR > Incidents   (routers/hr_incidents.py, frontend/src/incidents/)

The manager runs it (Neil, 12/07/2026: "Managers will be using this and
they need to let HR have a copy but it all doesn't have to go first to HR"):

  draft -> Continue -> decided (Ready to Issue) -> issued -> acknowledged | refused -> closed
              +-> hold (With HR First) - only the exceptions below
              +-> closed (Not an Incident: sent home by the company, an approved punch)

The manager writes the report AND picks the level (Nexus suggests it from the
12 months before), the expectations and the follow-up date on one sheet, then
issues the notice. HR gets a copy - a bell when it is issued and when it is
signed or refused, and every case in their companies in HR > Incidents, where
HR adds a note or voids it. Nothing waits on HR.

The exceptions go to HR FIRST (Neil confirmed the list, 12/07/2026): an item
that always holds (harassment, threats, fitness for duty, honesty or falsified
time, a missing deposit, tenant data, side deals...), sick call-ins (the
protected paid sick balance), three days of no call / no show, a yes to the
screening question, and a Final Written Warning, a suspension or a
termination. HR does the protected-reason check on those, then hands it back
to the manager to issue (decide) or closes it; a suspension or termination
also needs a Super Administrator.

Records, so the employee's copy never carries the screening:

  Incident report   the manager's facts and level  reporter, manager line, HR
  HR review         protected reasons, HR's notes  HR only (never in a response
                                                   to anyone else, never printed)
  Notice            what the employee receives     employee, issuer, HR

Who: the reporter writes it; HR is hr_access.is_hr_for_company for the
employee's company (never on your own record); the manager line is the
employee's reporting line (routers.timeclock._reporting_line - manager, their
manager and up, and the backup manager). A case the caller has no part in is
"not found". Employees and contractors (Pranshu, 12/29/2026); externals and
guests are refused. A contractor's notice is titled "Notice" and worded for a
contract, and carries no wage notes.

Delivering the notice, the manager's choice each time:
  * Nexus Sign (optional): the employee signs FIRST, then the manager
    countersigns (Neil, 10/22/2026: the company never signs before the
    employee). link_kind "corrective_action"; esign._link_hook calls back here.
  * Paper: print the PDF (GET /hr-incidents/{id}/notice.pdf), meet, and record
    Signed or Refused to Sign (a witness is required for a refusal), with an
    optional scan of the signed page.

Pay is never worked out here. A case points at the Time Sheet, where the
engine and California Review price meal and rest premiums, overtime and
reporting time; nothing here deducts, fines or prices anything.
"""
from __future__ import annotations

import io
import uuid
from datetime import date, datetime, timedelta, timezone
from typing import Optional

from fastapi import HTTPException
from sqlalchemy import func
from sqlalchemy.orm import Session

import hr_incidents_catalog as cat
import models

LINK_KIND = "corrective_action"
LOOKBACK_DAYS = 365
FACTS_MIN = 40
RELATED_MAX = 2
UNSIGNED_NUDGE_DAYS = 3          # R14: a notice out this long asks for a refusal record
OPEN_STATUSES = ("submitted", "hold", "decided", "issued", "acknowledged", "refused")


# ── Small helpers ──────────────────────────────────────────────────────────

def _now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S")


def _low(s) -> str:
    return (s or "").strip().lower()


def us_date(iso: str) -> str:
    v = (iso or "")[:10]
    try:
        d = date.fromisoformat(v)
    except ValueError:
        return ""
    return f"{d.month:02d}/{d.day:02d}/{d.year}"


def _day(v, label: str, required: bool = False) -> str:
    s = (v or "").strip()[:10]
    if not s:
        if required:
            raise HTTPException(422, f"Pick the {label}.")
        return ""
    try:
        date.fromisoformat(s)
    except ValueError:
        raise HTTPException(422, f"Pick a valid {label}.")
    return s


def today_for(db: Session, company_id: str = "") -> str:
    """The company's own calendar day (its team zone)."""
    try:
        import shift_expect
        from zoneinfo import ZoneInfo
        return datetime.now(ZoneInfo(shift_expect.team_tz(db, company_id))).date().isoformat()
    except Exception:   # noqa: BLE001 - a zone problem never blocks a report
        return datetime.now(timezone.utc).date().isoformat()


def latest_today() -> str:
    """The date it already is somewhere: 9 AM in India is still yesterday at a
    California company, and that report is not "in the future". The screen's
    date box stops at the reader's own today."""
    return (datetime.now(timezone.utc) + timedelta(hours=14)).date().isoformat()


def business_days_after(a: str, b: str) -> int:
    """Working days (Mon-Fri) after day a, up to and including day b."""
    try:
        d0, d1 = date.fromisoformat(a[:10]), date.fromisoformat(b[:10])
    except ValueError:
        return 0
    n, d = 0, d0
    while d < d1:
        d += timedelta(days=1)
        if d.weekday() < 5:
            n += 1
    return n


def name_of(db: Session, email: str) -> str:
    em = _low(email)
    if not em:
        return ""
    e = db.query(models.NexusEmployee).filter(func.lower(models.NexusEmployee.work_email) == em).first()
    if e is not None:
        n = (e.display_name or "").strip() or f"{e.first_name or ''} {e.last_name or ''}".strip()
        if n:
            return n
    return em.split("@")[0].replace(".", " ").title()


def first_name(full: str) -> str:
    return (full or "").split(" ")[0] or full


def _emp(db: Session, eid: str):
    return db.get(models.NexusEmployee, eid) if eid else None


def _emp_by_email(db: Session, email: str):
    em = _low(email)
    return (db.query(models.NexusEmployee).filter(func.lower(models.NexusEmployee.work_email) == em).first()
            if em else None)


def ineligible(emp) -> str:
    """R1: why this person cannot have an incident report ('' = they can)."""
    if emp is None:
        return "Pick someone from People."
    if (emp.identity_type or "internal") != "internal":
        return "Incident reports are for employees and contractors, not for guests or outside users."
    if (getattr(emp, "deleted_at", "") or "") or (emp.status or "") == "offboarded":
        return "This person has left."
    if not _low(emp.work_email):
        return "This person has no work email in People yet."
    return ""


def is_contractor(db: Session, inc: models.HrIncident) -> bool:
    # shortcut: read from People today, so a notice reprinted after a contractor is hired says "Employee";
    # keep it on the case if that ever matters (the signed copy in Nexus Sign never changes).
    return (getattr(_emp(db, inc.employee_id), "employment_type", "") or "") == "contractor"


# ── Who may see and do what ────────────────────────────────────────────────

class Reach:
    """The caller's part in one case. `any` False = not found."""

    def __init__(self, db: Session, user: dict, inc: models.HrIncident, roster=None):
        import hr_access
        self.me = _low(user.get("email"))
        emp_em = _low(inc.employee_email)
        self.employee = bool(self.me) and self.me == emp_em
        self.reporter = bool(self.me) and self.me == _low(inc.reported_by)
        self.hr = (not self.employee and not user.get("external")
                   and hr_access.is_hr_for_company(db, user, inc.company_id or ""))
        self.line = (not self.employee and not user.get("external")
                     and self.me in reporting_line(db, emp_em, roster))
        notice = None
        self.issuer = False
        if inc.status not in ("draft", "submitted", "hold"):
            notice = notice_of(db, inc.id)
            self.issuer = notice is not None and _low(notice.issuer_email) == self.me
        self.level = int(user.get("level") or 0)
        # A draft is the reporter's alone until it is sent.
        if inc.status == "draft":
            self.any = self.reporter
        else:
            self.any = self.hr or self.line or self.reporter or self.issuer
        # Delivering the notice: HR, the manager line, the reporter or the named issuer.
        self.deliver = self.hr or self.line or self.reporter or self.issuer
        self.approver = self.level >= 5 and not self.employee


def reporting_line(db: Session, email: str, roster=None) -> list:
    """routers.timeclock._reporting_line, from a roster already in hand when
    the caller is walking a list."""
    em = _low(email)
    if not em:
        return []
    if roster is None:
        from routers.timeclock import _reporting_line
        return _reporting_line(db, em)
    import backup_manager
    people, hr = roster
    out = []
    bk = backup_manager.resolve(em, people, hr)[0]
    if bk:
        out.append(bk)
    seen, cur = {em}, people.get(em, ("", "", ""))[0]
    while cur and cur not in seen and len(seen) < 15:
        seen.add(cur)
        if cur not in out:
            out.append(cur)
        cur = people.get(cur, ("", "", ""))[0]
    return out


def reach_or_404(db: Session, user: dict, inc: Optional[models.HrIncident]) -> Reach:
    if inc is None:
        raise HTTPException(404, "Incident not found")
    r = Reach(db, user, inc)
    if not r.any:
        raise HTTPException(404, "Incident not found")
    return r


def may_report_on(db: Session, user: dict, emp, roster=None) -> bool:
    """HR for the person's company, or in their manager line. Never yourself."""
    import hr_access
    me = _low(user.get("email"))
    em = _low(getattr(emp, "work_email", ""))
    if not me or not em or me == em or user.get("external"):
        return False
    if hr_access.is_hr_for_company(db, user, getattr(emp, "company", "") or ""):
        return True
    return me in reporting_line(db, em, roster)


def people_for(db: Session, user: dict) -> list:
    """The people the caller may write a report about, for the New Incident picker."""
    import backup_manager
    import work_state
    roster = backup_manager.roster(db)
    out = []
    rows = (db.query(models.NexusEmployee)
            .filter(models.NexusEmployee.status.notin_(("offboarded",)),
                    models.NexusEmployee.work_email != "").all())
    ctx: dict = {}
    for e in rows:
        if (e.deleted_at or "") or (e.identity_type or "internal") != "internal":
            continue
        if not may_report_on(db, user, e, roster):
            continue
        name = (e.display_name or "").strip() or f"{e.first_name or ''} {e.last_name or ''}".strip()
        try:
            st = work_state.resolve(db, e, ctx).get("state", "")
        except Exception:   # noqa: BLE001
            st = ""
        out.append({"id": e.id, "name": name, "email": _low(e.work_email), "jobTitle": e.job_title or "",
                    "site": e.location or "", "state": st, "managerEmail": _low(e.manager_email),
                    "managerName": name_of(db, e.manager_email) if e.manager_email else "",
                    "startDate": e.start_date or "", "blocked": ineligible(e),
                    "contractor": (e.employment_type or "") == "contractor"})
    out.sort(key=lambda p: p["name"].lower())
    return out


# ── Records ────────────────────────────────────────────────────────────────

def notice_of(db: Session, iid: str) -> Optional[models.HrCorrectiveNotice]:
    return (db.query(models.HrCorrectiveNotice).filter(models.HrCorrectiveNotice.incident_id == iid)
            .order_by(models.HrCorrectiveNotice.issued_at.desc()).first())


def review_of(db: Session, iid: str, create: bool = False) -> Optional[models.HrIncidentReview]:
    r = db.get(models.HrIncidentReview, iid)
    if r is None and create:
        r = models.HrIncidentReview(incident_id=iid, protected=[], none_confirmed=False, counts=True)
        db.add(r)
        db.flush()
    return r


def items_of(db: Session, iid: str) -> list:
    return (db.query(models.HrIncidentItem).filter(models.HrIncidentItem.incident_id == iid)
            .order_by(models.HrIncidentItem.sort_order).all())


def evidence_of(db: Session, iid: str) -> list:
    return (db.query(models.HrIncidentEvidence)
            .filter(models.HrIncidentEvidence.incident_id == iid, models.HrIncidentEvidence.removed_at == "")
            .order_by(models.HrIncidentEvidence.added_at).all())


def log(db: Session, inc: models.HrIncident, by: str, action: str, note: str = "", *,
        to_status: str = "", hr_only: bool = False) -> None:
    frm = inc.status
    if to_status:
        inc.status = to_status
    inc.updated_at = _now()
    db.add(models.HrIncidentEvent(id=str(uuid.uuid4()), incident_id=inc.id, at=_now(), by=_low(by),
                                  action=action, from_status=frm, to_status=inc.status,
                                  note=(note or "")[:2000], hr_only=hr_only))


def _next_case_no(db: Session) -> str:
    year = datetime.now(timezone.utc).year
    prefix = f"INC-{year}-"
    n = (db.query(func.count(models.HrIncident.id)).filter(models.HrIncident.case_no.like(f"{prefix}%")).scalar() or 0)
    while True:
        n += 1
        no = f"{prefix}{n:04d}"
        if not db.query(models.HrIncident.id).filter(models.HrIncident.case_no == no).first():
            return no


# ── Bells (server side, one per case and person, rewritten in place) ───────

def _bell(db: Session, to: str, inc: models.HrIncident, title: str, line: str) -> None:
    import notify_rollup
    to = _low(to)
    if not to or to == _low(inc.employee_email):
        return
    try:
        notify_rollup.upsert_rollup(db, recipient=to, key=f"hr-incident:{inc.id}", title=title, line=line,
                                    action={"view": "hr", "sub": f"hr-incidents:{inc.id}"},
                                    company=inc.company_id or "", replace=True)
    except Exception as e:   # noqa: BLE001 - a bell never costs the case its save
        print(f"[hr-incidents] bell failed: {type(e).__name__}: {e}")


def hr_recipients(db: Session, inc: models.HrIncident) -> list:
    """Who hears that a case waits on HR: the company's HR contact(s), else
    the Super Administrators."""
    import hr_access
    out = hr_access.hr_contacts(db, inc.company_id or "")
    if not out:
        import vault_head
        out = vault_head.super_admins(db)
    return [e for e in out if e and e != _low(inc.employee_email)]


def _tell_hr(db: Session, inc: models.HrIncident, title: str, line: str, skip: str = "") -> None:
    for to in hr_recipients(db, inc):
        if to != _low(skip):
            _bell(db, to, inc, title, line)


def _tell_line(db: Session, inc: models.HrIncident, n, title: str, line: str, skip: str = "") -> None:
    """A signature or a refusal reaches the employee's manager, whoever wrote
    the report and whoever delivered the notice - not only HR (12/09/2026
    call: "HR and the manager" hear when it is signed; before this a manager
    heard nothing when HR, or another manager, had filed or delivered it).
    Never whoever just recorded it (`skip`), never the employee (_bell)."""
    emp = _emp(db, inc.employee_id)
    to = {_low(getattr(emp, "manager_email", "")), _low(inc.reported_by), _low(getattr(n, "issuer_email", ""))}
    for em in sorted(to - {"", _low(skip)}):
        _bell(db, em, inc, title, line)


# ── Drafts ─────────────────────────────────────────────────────────────────

def _clean_details(item: dict, details) -> dict:
    out = {}
    raw = details if isinstance(details, dict) else {}
    for f in item.get("fields", []):
        v = raw.get(f["key"])
        if v is None:
            continue
        if f["type"] in ("number", "money"):
            try:
                v = round(float(v), 2) if str(v).strip() != "" else ""
            except (TypeError, ValueError):
                raise HTTPException(422, f"{f['label']}: enter a number.")
            if v != "" and v < 0:
                raise HTTPException(422, f"{f['label']}: enter a number of zero or more.")
        elif f["type"] == "choice":
            v = str(v).strip()
            if v and v not in f["options"]:
                raise HTTPException(422, f"{f['label']}: pick one of the choices.")
        elif f["type"] == "yesno":
            v = str(v).strip().lower()
            if v and v not in ("yes", "no"):
                raise HTTPException(422, f"{f['label']}: answer Yes or No.")
        else:
            v = str(v).strip()[:1000]
        out[f["key"]] = v
    return out


def _missing_details(item: dict, details: dict) -> list:
    return [f["label"] for f in item.get("fields", [])
            if f.get("required") and str((details or {}).get(f["key"], "")).strip() == ""]


def save_draft(db: Session, user: dict, inc: Optional[models.HrIncident], body: dict) -> models.HrIncident:
    """Create or update a draft. Nothing is checked for completeness here -
    that happens on Submit - only that every value is well formed."""
    me = _low(user.get("email"))
    if user.get("external"):
        raise HTTPException(403, "Incident reports are for Nexus staff.")
    if inc is None:
        emp = _emp(db, (body.get("employeeId") or "").strip())
        why = ineligible(emp)
        if why:
            raise HTTPException(409 if emp is not None else 422, why)
        if not may_report_on(db, user, emp):
            raise HTTPException(403, "You can report on the people in your reporting line. HR can report on anyone in "
                                     "their companies.")
        inc = models.HrIncident(id=str(uuid.uuid4()), case_no=_next_case_no(db), status="draft",
                                reported_by=me, created_at=_now(), hold_reasons=[], source="manual")
        _stamp_employee(db, inc, emp)
        db.add(inc)
        db.flush()
        log(db, inc, me, "created")
    else:
        if inc.status != "draft":
            raise HTTPException(409, "This report was already sent to HR.")
        if _low(inc.reported_by) != me:
            raise HTTPException(404, "Incident not found")
        new_emp = (body.get("employeeId") or "").strip()
        if new_emp and new_emp != inc.employee_id:
            emp = _emp(db, new_emp)
            why = ineligible(emp)
            if why:
                raise HTTPException(409 if emp is not None else 422, why)
            if not may_report_on(db, user, emp):
                raise HTTPException(403, "You can report on the people in your reporting line.")
            _stamp_employee(db, inc, emp)
    if "source" in body and body.get("source") in ("manual", "time"):
        inc.source = body["source"]
        inc.source_ref = (body.get("sourceRef") or "")[:200]
    for key, attr, label in (("incidentDate", "incident_date", "incident date"),
                             ("discoveredDate", "discovered_date", "date discovered"),
                             ("discussedDate", "discussed_date", "date you talked with the employee")):
        if key in body:
            setattr(inc, attr, _day(body.get(key), label))
    if "incidentTime" in body:
        t = (body.get("incidentTime") or "").strip()[:5]
        if t:
            try:
                datetime.strptime(t, "%H:%M")
            except ValueError:
                raise HTTPException(422, "Pick a valid time.")
        inc.incident_time = t
    for key, attr, n in (("facts", "facts", 6000), ("employeeReason", "employee_reason", 4000),
                         ("screenNote", "screen_note", 2000), ("levelReason", "level_reason", 2000),
                         ("expectations", "expectations", 4000)):
        if key in body:
            setattr(inc, attr, (body.get(key) or "").strip()[:n])
    if "employeeAsked" in body:
        inc.employee_asked = bool(body.get("employeeAsked"))
    if "screenAnswer" in body:
        a = (body.get("screenAnswer") or "").strip().lower()
        if a not in ("", "yes", "no"):
            raise HTTPException(422, "Answer the question Yes or No.")
        inc.screen_answer = a
    if "level" in body:
        lv = (body.get("level") or "").strip()
        if lv and lv not in cat.LEVEL:
            raise HTTPException(422, "Pick a level from the list.")
        inc.level = lv
    if "followUpDate" in body:
        inc.follow_up_date = _day(body.get("followUpDate"), "follow-up date")
    if "items" in body:
        _save_items(db, inc, body.get("items") or [])
    if "evidence" in body:
        _sync_evidence(db, inc, body.get("evidence") or [], me)
    inc.updated_at = _now()
    return inc


def _stamp_employee(db: Session, inc: models.HrIncident, emp) -> None:
    import work_state
    inc.employee_id = emp.id
    inc.employee_email = _low(emp.work_email)
    inc.employee_name = (emp.display_name or "").strip() or f"{emp.first_name or ''} {emp.last_name or ''}".strip()
    inc.job_title = emp.job_title or ""
    inc.site = emp.location or ""
    inc.company_id = emp.company or ""
    inc.manager_email = _low(emp.manager_email)
    try:
        inc.jurisdiction = work_state.resolve(db, emp).get("state", "") or ""
    except Exception:   # noqa: BLE001 - unknown is shown as unknown, never guessed
        inc.jurisdiction = ""


def _save_items(db: Session, inc: models.HrIncident, rows: list) -> None:
    rows = [r for r in rows if isinstance(r, dict) and (r.get("code") or "").strip()]
    if len(rows) > 1 + RELATED_MAX:
        raise HTTPException(422, "One main item and up to two related items.")
    codes = [r["code"].strip() for r in rows]
    if len(set(codes)) != len(codes):
        raise HTTPException(422, "Each item can be listed once.")
    cleaned = []
    for i, r in enumerate(rows):
        it = cat.ITEM.get(r["code"].strip())
        if it is None:
            raise HTTPException(422, "Pick an item from the list.")
        cleaned.append((it, _clean_details(it, r.get("details")), i))
    for old in items_of(db, inc.id):
        db.delete(old)
    db.flush()
    for it, details, i in cleaned:
        db.add(models.HrIncidentItem(id=str(uuid.uuid4()), incident_id=inc.id, item_code=it["code"],
                                     is_primary=(i == 0), details=details, sort_order=i))
    if cleaned:
        inc.item_code = cleaned[0][0]["code"]
        inc.category = cleaned[0][0]["category"]
    else:
        inc.item_code, inc.category = "", ""


def _evidence_row(raw: dict, iid: str, me: str) -> models.HrIncidentEvidence:
    kind = (raw.get("kind") or "observation").strip()
    if kind not in cat.EVIDENCE_KIND:
        raise HTTPException(422, "Pick the kind of evidence.")
    url = (raw.get("fileUrl") or "").strip()
    if url:
        _check_file_url(url, iid)
    row = models.HrIncidentEvidence(id=str(uuid.uuid4()), incident_id=iid, kind=kind,
                                    note=(raw.get("note") or "").strip()[:2000],
                                    reference=(raw.get("reference") or "").strip()[:300],
                                    witness=(raw.get("witness") or "").strip()[:200],
                                    file_url=url, file_name=(raw.get("fileName") or "").strip()[:200],
                                    added_by=me, added_at=_now(), removed_at="")
    if not (row.note or row.reference or row.witness or row.file_url):
        raise HTTPException(422, "Say what the evidence is - a note, a reference, a witness or a file.")
    return row


def _check_file_url(url: str, iid: str) -> None:
    """A file is one we stored: the private task-files bucket, under incidents/."""
    import os
    base = (os.getenv("SUPABASE_URL") or os.getenv("VITE_SUPABASE_URL") or "").rstrip("/")
    want = f"{base}/storage/v1/object/public/task-files/incidents/" if base else ""
    if want and not url.startswith(want):
        raise HTTPException(400, "Attach the file through Nexus.")


def _sync_evidence(db: Session, inc: models.HrIncident, rows: list, me: str) -> None:
    keep = {(r.get("id") or "") for r in rows if isinstance(r, dict) and r.get("id")}
    for ev in evidence_of(db, inc.id):
        if ev.id not in keep:
            ev.removed_at, ev.removed_by = _now(), me
    for r in rows:
        if isinstance(r, dict) and not r.get("id"):
            db.add(_evidence_row(r, inc.id, me))


def add_evidence(db: Session, user: dict, inc: models.HrIncident, raw: dict) -> models.HrIncidentEvidence:
    r = reach_or_404(db, user, inc)
    if inc.status in ("closed", "voided"):
        raise HTTPException(409, "This case is closed.")
    if not (r.hr or r.reporter or r.line):
        raise HTTPException(403, "Only the reporter, the manager line or HR add evidence.")
    row = _evidence_row(raw, inc.id, r.me)
    db.add(row)
    log(db, inc, r.me, "evidence_added", cat.EVIDENCE_KIND.get(row.kind, ""))
    return row


# ── Submit (R2, R3, R7, R16) ───────────────────────────────────────────────

class Problem(str):
    """One thing a report still needs, as words - and `field`, where on the
    New Incident sheet it is fixed (12/09/2026: "highlight what is missing so
    nobody hunts for it"). A plain string to everything that already reads it."""
    field = ""


def _p(field: str, text: str) -> Problem:
    out = Problem(text)
    out.field = field
    return out


def problem_fields(problems: list) -> list:
    """[{field, message}] for the screen, in the order the sheet asks."""
    return [{"field": getattr(p, "field", ""), "message": str(p)} for p in problems]


def check_report(db: Session, inc: models.HrIncident) -> tuple:
    """(problems, warnings) - everything a report needs before HR sees it."""
    problems, warnings = [], []
    emp = _emp(db, inc.employee_id)
    why = ineligible(emp)
    if why:
        problems.append(_p("employee", why))
    if not inc.incident_date:
        problems.append(_p("incidentDate", "Pick the incident date."))
    elif inc.incident_date > latest_today():
        problems.append(_p("incidentDate", "The incident date cannot be in the future."))
    if inc.discovered_date and inc.incident_date and inc.discovered_date < inc.incident_date:
        problems.append(_p("discoveredDate", "The date discovered cannot be before the incident date."))
    items = items_of(db, inc.id)
    if not items:
        problems.append(_p("item", "Pick what happened."))
    for n_row, it_row in enumerate(items):
        it = cat.ITEM.get(it_row.item_code)
        missing = _missing_details(it or {}, it_row.details or {})
        if missing:
            problems.append(_p(f"details:{n_row}", f"{cat.item_label(it_row.item_code)}: fill in {', '.join(missing)}."))
    if len((inc.facts or "").strip()) < FACTS_MIN:
        problems.append(_p("facts", f"Describe what you saw or verified - who, what, when, where (at least {FACTS_MIN} "
                                    "characters)."))
    found = cat.labels_in(inc.facts)
    if found:
        warnings.append("Words like " + ", ".join(f'"{w}"' for w in found[:3])
                        + " describe the person. Say what they did instead.")
    always_hold = any(cat.ITEM.get(i.item_code, {}).get("hold") for i in items)
    if not inc.employee_asked and not always_hold:
        problems.append(_p("employeeAsked", "Ask the employee for their side and record what they said."))
    if inc.employee_asked:
        if not inc.discussed_date:
            problems.append(_p("discussedDate", "Pick the date you talked with the employee."))
        if inc.screen_answer not in ("yes", "no"):
            problems.append(_p("screenAnswer", "Answer the screening question."))
    if cat.needs_evidence(inc.category) and not evidence_of(db, inc.id):
        problems.append(_p("evidence", "Add at least one piece of evidence - what you saw, a witness, a reference or a file."))
    return problems, warnings


def hold_reasons(db: Session, inc: models.HrIncident) -> list:
    out = []
    for i in items_of(db, inc.id):
        it = cat.ITEM.get(i.item_code, {})
        if it.get("hold"):
            out.append(it["hold"])
        fn = it.get("hold_if")
        if fn:
            why = fn(i.details or {})
            if why:
                out.append(why)
    if inc.employee_asked and inc.screen_answer == "yes":
        out.append("The employee mentioned a reason the law may protect. HR checks it before anything else.")
    if is_sick_case(db, inc):
        out.append("Sick call-ins go to HR first: time within the protected paid sick balance can never count.")
    if (inc.level or "") in cat.HR_FIRST_LEVELS:
        out.append(f"A {cat.LEVEL[inc.level]} goes to HR first.")
    return list(dict.fromkeys(out))


def closes_as_not_incident(db: Session, inc: models.HrIncident) -> str:
    for i in items_of(db, inc.id):
        fn = cat.ITEM.get(i.item_code, {}).get("closes_if")
        if fn:
            why = fn(i.details or {})
            if why:
                return why
    return ""


def check_level(db: Session, inc: models.HrIncident, routed: bool) -> list:
    """The manager's notice choices. A case going to HR first needs none of
    them (the level the manager picked is then their recommendation)."""
    if routed:
        return []
    problems = []
    if not inc.level:
        problems.append(_p("level", "Pick the level."))
        return problems
    sug = suggest(priors_for(db, inc.employee_email, inc.category, inc.incident_date, inc.id))
    if inc.level != sug and len((inc.level_reason or "").strip()) < 5:
        problems.append(_p("levelReason", f"Nexus suggests {cat.LEVEL[sug]}. Say in a line why you chose {cat.LEVEL[inc.level]}."))
    if not (inc.expectations or "").strip():
        problems.append(_p("expectations", "Write what is expected from here on."))
    if inc.follow_up_date and inc.follow_up_date < today_for(db, inc.company_id):
        problems.append(_p("followUpDate", "The follow-up date cannot be in the past."))
    return problems


def submit(db: Session, user: dict, inc: models.HrIncident) -> dict:
    """Continue: check the report, then either close it (Not an Incident),
    send it to HR first (the exceptions), or make the notice Ready to Issue
    for the manager - no waiting on HR."""
    me = _low(user.get("email"))
    if inc.status != "draft" or _low(inc.reported_by) != me:
        raise HTTPException(409, "This report is not a draft of yours.")
    if not inc.discovered_date:
        inc.discovered_date = inc.incident_date
    problems, warnings = check_report(db, inc)
    closes = closes_as_not_incident(db, inc) if not problems else ""
    holds = hold_reasons(db, inc) if not problems and not closes else []
    if not closes:
        problems += check_level(db, inc, routed=bool(holds))
    if problems:
        raise HTTPException(422, {"message": problems[0], "problems": problems, "warnings": warnings,
                                  "fields": problem_fields(problems)})
    tday = today_for(db, inc.company_id)
    inc.submitted_at = _now()
    inc.is_late = business_days_after(inc.discovered_date or inc.incident_date, tday) > 1
    name = inc.employee_name or name_of(db, inc.employee_email)
    by = name_of(db, me)
    if closes:
        inc.outcome, inc.outcome_note = "not_incident", closes
        inc.closed_at, inc.closed_by = _now(), "nexus"
        log(db, inc, me, "closed", closes, to_status="closed")
        return {"status": inc.status, "message": closes}
    inc.hold_reasons = holds
    if holds:
        log(db, inc, me, "sent_to_hr", " ".join(holds), to_status="hold")
        _tell_hr(db, inc, "Corrective Action - HR First",
                 f"{by} wrote up {cat.item_label(inc.item_code).lower()} for {name} ({inc.case_no}). " + holds[0],
                 skip=me)
        return {"status": inc.status, "message": "This one goes to HR first. Do not discuss discipline with the "
                                                  "employee until HR has.", "warnings": warnings}
    rv = review_of(db, inc.id, create=True)
    rv.decision = inc.level
    rv.suggested = suggest(priors_for(db, inc.employee_email, inc.category, inc.incident_date, inc.id))
    rv.override_reason = inc.level_reason if inc.level != rv.suggested else ""
    rv.counts, rv.decided_by, rv.decided_at = True, me, _now()
    rv.approval_needed, rv.approved_by, rv.approved_at = False, "", ""
    n = _draft_notice(db, inc, inc.level, issuer=me)
    n.expectations = inc.expectations or n.expectations
    if inc.follow_up_date:
        n.follow_up_date = inc.follow_up_date
    log(db, inc, me, "ready", cat.LEVEL[inc.level] + (" - sent late" if inc.is_late else ""), to_status="decided")
    return {"status": inc.status, "message": "Ready to issue.", "warnings": warnings}


def reopen(db: Session, user: dict, inc: models.HrIncident) -> None:
    """The manager changes their mind before issuing: back to a draft. Only a
    notice the manager made themselves, never one HR decided or handed back."""
    r = reach_or_404(db, user, inc)
    rv = review_of(db, inc.id)
    n = notice_of(db, inc.id)
    if (inc.status != "decided" or not r.reporter or rv is None or _low(rv.decided_by) != r.me
            or (n is not None and n.delivery)):
        raise HTTPException(409, "Only a notice you made and have not issued can go back to a draft.")
    if n is not None:
        inc.expectations, inc.follow_up_date = n.expectations or inc.expectations, n.follow_up_date or inc.follow_up_date
        db.delete(n)
    rv.decision, rv.decided_by, rv.decided_at, rv.suggested, rv.override_reason = "", "", "", "", ""
    log(db, inc, r.me, "reopened", "Back to a draft", to_status="draft")


# ── HR review (R8, R10) ────────────────────────────────────────────────────

def _require_hr(r: Reach) -> None:
    if not r.hr:
        raise HTTPException(403, "Only HR for this person's company does this.")


def save_review(db: Session, user: dict, inc: models.HrIncident, body: dict) -> None:
    r = reach_or_404(db, user, inc)
    _require_hr(r)
    if inc.status in ("draft", "voided"):
        raise HTTPException(409, "There is nothing to review on this case.")
    rv = review_of(db, inc.id, create=True)
    if set(body) - {"notes"}:
        # The checklist is HR's only while the case is with HR first.
        if inc.status not in ("submitted", "hold", "decided"):
            raise HTTPException(409, "HR's review is closed for this case. Add a note instead.")
        _not_issued(db, inc)
    if "protected" in body:
        keys = [k for k in (body.get("protected") or []) if k in cat.PROTECTED_KEYS]
        rv.protected = list(dict.fromkeys(keys))
        if rv.protected:
            rv.none_confirmed = False
    if "noneConfirmed" in body:
        rv.none_confirmed = bool(body.get("noneConfirmed")) and not rv.protected
    if "sickBeyond" in body:
        v = (body.get("sickBeyond") or "").strip().lower()
        rv.sick_beyond = v if v in ("yes", "no") else ""
    if "notes" in body:
        rv.notes = (body.get("notes") or "").strip()[:4000]
        log(db, inc, r.me, "hr_note", "", hr_only=True)
    # HR may record the employee's side when HR met them.
    if "employeeAsked" in body:
        inc.employee_asked = bool(body.get("employeeAsked"))
    if "discussedDate" in body:
        inc.discussed_date = _day(body.get("discussedDate"), "date the employee was asked")
    if "employeeReason" in body:
        inc.employee_reason = (body.get("employeeReason") or "").strip()[:4000]
    if "summary" in body or "expectations" in body:
        pass   # the notice's words are saved through save_notice
    rv.updated_by, rv.updated_at = r.me, _now()
    inc.updated_at = _now()


def _not_issued(db: Session, inc: models.HrIncident) -> None:
    n = notice_of(db, inc.id)
    if n is not None and n.delivery:
        raise HTTPException(409, "The notice has been issued. Void the case to change the decision.")


def review_complete(rv: Optional[models.HrIncidentReview]) -> bool:
    return rv is not None and (bool(rv.protected) or bool(rv.none_confirmed))


def is_sick_case(db: Session, inc: models.HrIncident) -> bool:
    return any(cat.ITEM.get(i.item_code, {}).get("sick") for i in items_of(db, inc.id))


def discipline_blocked(db: Session, inc: models.HrIncident, rv) -> str:
    """Why no discipline level can be chosen right now ('' = it can)."""
    if not review_complete(rv):
        return "Mark each protected reason, or None of These, first."
    if rv.protected:
        return "A protected reason applies, so this cannot count against the employee."
    if is_sick_case(db, inc) and (rv.sick_beyond or "") != "yes":
        return ("Sick time within the protected paid sick balance cannot count. Confirm the call-ins went beyond "
                "the balance or came with no notice at all.")
    if not inc.employee_asked:
        return "The employee has not been asked for their side yet."
    return ""


def hold(db: Session, user: dict, inc: models.HrIncident, reason: str) -> None:
    r = reach_or_404(db, user, inc)
    _require_hr(r)
    if inc.status not in ("submitted", "decided"):
        raise HTTPException(409, "Only a case with HR can be put on hold.")
    _not_issued(db, inc)
    reason = (reason or "").strip()
    if len(reason) < 3:
        raise HTTPException(422, "Say why the case is on hold.")
    inc.hold_reasons = list(inc.hold_reasons or []) + [reason[:500]]
    log(db, inc, r.me, "hold", reason, to_status="hold", hr_only=True)


def release(db: Session, user: dict, inc: models.HrIncident, note: str) -> None:
    r = reach_or_404(db, user, inc)
    _require_hr(r)
    if inc.status != "hold":
        raise HTTPException(409, "This case is not on hold.")
    note = (note or "").strip()
    if len(note) < 3:
        raise HTTPException(422, "Say what the investigation found.")
    log(db, inc, r.me, "released", note, to_status="submitted", hr_only=True)


def send_back(db: Session, user: dict, inc: models.HrIncident, note: str) -> None:
    r = reach_or_404(db, user, inc)
    _require_hr(r)
    if inc.status not in ("submitted", "hold"):
        raise HTTPException(409, "Only a report with HR can be sent back.")
    note = (note or "").strip()
    if len(note) < 3:
        raise HTTPException(422, "Say what the reporter should add or fix.")
    log(db, inc, r.me, "sent_back", note, to_status="draft")
    inc.submitted_at = ""
    _bell(db, inc.reported_by, inc, "Incident Report Sent Back",
          f"HR sent back your report on {inc.employee_name} ({inc.case_no}): \"{note[:160]}\"")


# ── Prior incidents and the suggestion (R11) ───────────────────────────────

def priors(db: Session, inc: models.HrIncident) -> list:
    return priors_for(db, inc.employee_email, inc.category, inc.incident_date, inc.id)


def priors_for(db: Session, email: str, category: str, incident_date: str, exclude_id: str = "") -> list:
    """Same employee, same category, the 12 months up to this incident.
    Cases closed as Not an Incident, voided ones and ones HR said do not
    count are left out."""
    if not incident_date or not category or not email:
        return []
    try:
        start = (date.fromisoformat(incident_date) - timedelta(days=LOOKBACK_DAYS)).isoformat()
    except ValueError:
        return []
    rows = (db.query(models.HrIncident)
            .filter(models.HrIncident.employee_email == _low(email),
                    models.HrIncident.category == category,
                    models.HrIncident.id != (exclude_id or ""),
                    # Undecided cases (still with HR first) do not count yet.
                    models.HrIncident.status.notin_(("draft", "voided", "hold", "submitted")),
                    models.HrIncident.incident_date >= start,
                    models.HrIncident.incident_date <= incident_date)
            .order_by(models.HrIncident.incident_date.desc()).all())
    out = []
    for p in rows:
        if p.outcome == "not_incident":
            continue
        rv = review_of(db, p.id)
        if rv is not None and rv.decided_at and not rv.counts:
            continue
        n = notice_of(db, p.id)
        issued = n is not None and bool(n.delivery) and p.status != "voided"
        out.append({"id": p.id, "caseNo": p.case_no, "date": p.incident_date, "item": cat.item_label(p.item_code),
                    "level": (n.level if issued else ""), "levelLabel": cat.LEVEL.get(n.level, "") if issued else "",
                    "state": state_words(db, p)["text"]})
    return out


def suggestion(db: Session, user: dict, employee_id: str, category: str, incident_date: str,
               exclude_id: str = "") -> dict:
    """What the manager's sheet shows while it is filled in: the earlier
    incidents in the category (dates and levels only) and the suggested level."""
    emp = _emp(db, employee_id)
    if emp is None or not may_report_on(db, user, emp):
        raise HTTPException(404, "Not found")
    if category not in cat.CATEGORY:
        return {"priors": [], "suggested": "coaching"}
    prior = priors_for(db, emp.work_email, category, _day(incident_date, "incident date") or today_for(db, emp.company),
                       exclude_id)
    return {"priors": [{k: p[k] for k in ("date", "item", "level", "levelLabel", "caseNo")} for p in prior],
            "suggested": suggest(prior)}


def suggest(prior: list) -> str:
    issued = [p["level"] for p in prior if p.get("level")]
    if issued:
        idx = max(cat.RANK.get(lv, 0) for lv in issued) + 1
        return cat.LADDER[min(idx, len(cat.LADDER) - 1)]
    return "verbal" if len(prior) >= 2 else "coaching"


# ── The decision (R11, R12) ────────────────────────────────────────────────

def decide(db: Session, user: dict, inc: models.HrIncident, body: dict) -> dict:
    r = reach_or_404(db, user, inc)
    _require_hr(r)
    if inc.status not in ("submitted", "hold", "decided"):
        raise HTTPException(409, "This case is past the decision.")
    _not_issued(db, inc)
    rv = review_of(db, inc.id, create=True)
    decision = (body.get("decision") or "").strip()
    closing = dict(cat.CLOSE_DECISIONS)
    if decision not in cat.LEVEL and decision not in closing:
        raise HTTPException(422, "Pick a decision.")
    if not review_complete(rv):
        raise HTTPException(422, "Mark each protected reason, or None of These, first.")
    rationale = (body.get("rationale") or "").strip()[:4000]
    if decision in closing:
        rv.decision, rv.counts = decision, (decision == "no_action" and not rv.protected
                                             and not (is_sick_case(db, inc) and rv.sick_beyond != "yes"))
        if "counts" in body and decision == "no_action" and not rv.protected:
            rv.counts = bool(body.get("counts"))
        rv.rationale, rv.decided_by, rv.decided_at = rationale, r.me, _now()
        rv.approval_needed, rv.approved_by, rv.approved_at = False, "", ""
        inc.outcome, inc.outcome_note = decision, rationale
        inc.closed_at, inc.closed_by = _now(), r.me
        log(db, inc, r.me, "decided", closing[decision], to_status="closed")
        _bell(db, inc.reported_by, inc, "Incident Closed",
              f"HR closed your report on {inc.employee_name} ({inc.case_no}): {closing[decision]}.")
        return {"status": inc.status}
    blocked = discipline_blocked(db, inc, rv)
    if blocked:
        raise HTTPException(422, blocked)
    prior = priors(db, inc)
    suggested = suggest(prior)
    override = (body.get("overrideReason") or "").strip()
    if decision != suggested and len(override) < 5:
        raise HTTPException(422, f"Nexus suggests {cat.LEVEL[suggested]}. Say why you chose "
                                 f"{cat.LEVEL[decision]} instead.")
    rv.decision, rv.suggested, rv.override_reason = decision, suggested, (override if decision != suggested else "")
    rv.counts, rv.rationale, rv.decided_by, rv.decided_at = True, rationale, r.me, _now()
    rv.approval_needed = decision in cat.NEEDS_APPROVAL
    if rv.approval_needed and r.approver:
        rv.approved_by, rv.approved_at = r.me, _now()
    else:
        rv.approved_by, rv.approved_at = "", ""
    label = cat.LEVEL[decision]
    if decision == "termination" and rv.approved_at:
        return _termination_approved(db, inc, r.me, rationale)
    log(db, inc, r.me, "decided", label, to_status="decided")
    if decision in cat.NOTICE_LEVELS:
        _draft_notice(db, inc, decision, issuer=body.get("issuerEmail") or "")
    if decision in cat.NOTICE_LEVELS:
        n = notice_of(db, inc.id)
        if n is not None and inc.expectations and not n.delivery and n.expectations == cat.CATEGORY.get(
                inc.category, {}).get("expect", ""):
            n.expectations = inc.expectations
    if rv.approval_needed and not rv.approved_at:
        import vault_head
        for to in vault_head.super_admins(db):
            if to != r.me:
                _bell(db, to, inc, "Corrective Action to Approve",
                      f"HR chose {label} for {inc.employee_name} ({inc.case_no}). It needs a Super Administrator's "
                      "approval before it is issued.")
    else:
        _tell_ready(db, inc, label)
    return {"status": inc.status}


def _tell_ready(db: Session, inc: models.HrIncident, label: str) -> None:
    n = notice_of(db, inc.id)
    to = (n.issuer_email if n else "") or inc.reported_by
    _bell(db, to, inc, "Corrective Action Ready to Issue",
          f"HR reviewed it: {label} for {inc.employee_name} ({inc.case_no}) is ready for you to issue. Meet with them, "
          "then send it in Nexus Sign or print it for signature.")


def _termination_approved(db: Session, inc: models.HrIncident, by: str, note: str) -> dict:
    inc.outcome = "termination"
    inc.outcome_note = note or "Termination approved - start the separation from Offboard on the person's record."
    inc.closed_at, inc.closed_by = _now(), by
    log(db, inc, by, "decided", "Termination Review approved", to_status="closed")
    _tell_hr(db, inc, "Termination Approved",
             f"Termination for {inc.employee_name} ({inc.case_no}) was approved. Start the separation from Offboard "
             "on their People record - final pay is due on the last day.", skip=by)
    return {"status": inc.status}


def approve(db: Session, user: dict, inc: models.HrIncident, ok: bool, note: str) -> dict:
    r = reach_or_404(db, user, inc) if not int(user.get("level") or 0) >= 5 else Reach(db, user, inc)
    if not r.approver:
        raise HTTPException(403, "A Super Administrator approves a suspension or a termination.")
    rv = review_of(db, inc.id)
    if inc.status != "decided" or rv is None or not rv.approval_needed or rv.approved_at:
        raise HTTPException(409, "Nothing here waits on an approval.")
    note = (note or "").strip()
    if ok:
        rv.approved_by, rv.approved_at = r.me, _now()
        if rv.decision == "termination":
            return _termination_approved(db, inc, r.me, note)
        log(db, inc, r.me, "approved", cat.LEVEL.get(rv.decision, "") + (f": {note}" if note else ""))
        _tell_ready(db, inc, cat.LEVEL.get(rv.decision, ""))
        _tell_hr(db, inc, "Corrective Action Approved",
                 f"{cat.LEVEL.get(rv.decision, '')} for {inc.employee_name} ({inc.case_no}) was approved.", skip=r.me)
    else:
        if len(note) < 3:
            raise HTTPException(422, "Say why it is not approved.")
        rv.decision, rv.decided_at, rv.approval_needed = "", "", False
        for n in db.query(models.HrCorrectiveNotice).filter(models.HrCorrectiveNotice.incident_id == inc.id).all():
            if not n.delivery:
                db.delete(n)
        log(db, inc, r.me, "not_approved", note, to_status="submitted")
        _tell_hr(db, inc, "Corrective Action Not Approved",
                 f"The decision for {inc.employee_name} ({inc.case_no}) was not approved: \"{note[:160]}\"", skip=r.me)
    return {"status": inc.status}


# ── The notice ─────────────────────────────────────────────────────────────

def default_summary(db: Session, inc: models.HrIncident) -> str:
    items = items_of(db, inc.id)
    what = cat.item_words(inc.item_code, items[0].details if items else None)
    rel = [cat.item_words(i.item_code, i.details).lower() for i in items[1:]]
    when = us_date(inc.incident_date)
    lead = f"{what} on {when}" + (f", with {' and '.join(rel)}" if rel else "") + "."
    return f"{lead} {(inc.facts or '').strip()}".strip()


def _draft_notice(db: Session, inc: models.HrIncident, level: str, issuer: str = "") -> models.HrCorrectiveNotice:
    n = notice_of(db, inc.id)
    if n is None:
        n = models.HrCorrectiveNotice(id=str(uuid.uuid4()), incident_id=inc.id)
        db.add(n)
        n.summary = default_summary(db, inc)
        n.expectations = cat.CATEGORY.get(inc.category, {}).get("expect", "")
        n.issuer_email = _low(issuer) or _low(inc.reported_by)
    n.level = level
    if not n.follow_up_date:
        base = date.fromisoformat(today_for(db, inc.company_id))
        n.follow_up_date = (base + timedelta(days=cat.FOLLOW_UP_DAYS.get(level, 30))).isoformat()
    n.updated_at = _now()
    db.flush()
    return n


def save_notice(db: Session, user: dict, inc: models.HrIncident, body: dict) -> models.HrCorrectiveNotice:
    r = reach_or_404(db, user, inc)
    if not (r.hr or r.deliver):
        raise HTTPException(403, "HR or the employee's manager line edits the notice.")
    n = notice_of(db, inc.id)
    if inc.status != "decided" or n is None:
        raise HTTPException(409, "There is no notice to edit.")
    if n.delivery:
        raise HTTPException(409, "The notice has been issued.")
    if "summary" in body:
        n.summary = (body.get("summary") or "").strip()[:6000]
    if "expectations" in body:
        n.expectations = (body.get("expectations") or "").strip()[:4000]
    if "followUpDate" in body:
        n.follow_up_date = _day(body.get("followUpDate"), "follow-up date")
    if "suspensionFrom" in body:
        n.suspension_from = _day(body.get("suspensionFrom"), "first day of the suspension")
    if "suspensionTo" in body:
        n.suspension_to = _day(body.get("suspensionTo"), "last day of the suspension")
    if "issuerEmail" in body and r.hr:
        em = _low(body.get("issuerEmail"))
        if em:
            who = _emp_by_email(db, em)
            if who is None or ineligible(who):
                raise HTTPException(422, "The person delivering the notice must be on the People list.")
            if em == _low(inc.employee_email):
                raise HTTPException(422, "The employee cannot deliver their own notice.")
        n.issuer_email = em
    n.updated_at = _now()
    return n


def _notice_ready(db: Session, inc: models.HrIncident, n: Optional[models.HrCorrectiveNotice]) -> str:
    rv = review_of(db, inc.id)
    if inc.status != "decided" or n is None or rv is None or rv.decision not in cat.NOTICE_LEVELS:
        return "There is no notice ready to issue."
    if rv.approval_needed and not rv.approved_at:
        return "This needs a Super Administrator's approval first."
    if not inc.employee_asked:
        return "The employee has not been asked for their side yet."
    hr_decided = _low(rv.decided_by) != _low(inc.reported_by)
    if hr_decided and not review_complete(rv):
        return "HR's protected-reason check is not done."
    if not hr_decided and inc.screen_answer != "no":
        return "The screening question needs a No, or the case goes to HR first."
    if not (n.summary or "").strip():
        return "Write what happened on the notice."
    if not (n.expectations or "").strip():
        return "Write what is expected on the notice."
    if n.level == "suspension" and not (n.suspension_from and n.suspension_to):
        return "Pick the suspension days."
    if n.suspension_from and n.suspension_to and n.suspension_to < n.suspension_from:
        return "The suspension ends before it starts."
    if not n.issuer_email:
        return "Name who delivers the notice."
    return ""


def issue(db: Session, user: dict, inc: models.HrIncident, mode: str, meeting_date: str = "", *,
          ip: str = "", user_agent: str = "") -> dict:
    """Deliver the notice: `sign` sends it in Nexus Sign (the employee signs
    first, then the issuer); `paper` records that it was printed for a
    meeting - the signature or refusal is recorded after. A notice out in
    Nexus Sign may be switched to paper (the envelope is voided)."""
    r = reach_or_404(db, user, inc)
    if not r.deliver:
        raise HTTPException(403, "HR or the employee's manager line delivers the notice.")
    n = notice_of(db, inc.id)
    if mode not in ("sign", "paper"):
        raise HTTPException(422, "Send it in Nexus Sign or print it.")
    switching = (inc.status == "issued" and n is not None and n.delivery == "sign"
                 and n.sign_state in ("out", "declined") and mode == "paper")
    if not switching:
        why = _notice_ready(db, inc, n)
        if why:
            raise HTTPException(409, why)
    meeting = _day(meeting_date, "meeting date") or today_for(db, inc.company_id)
    if switching:
        _void_envelope(db, n, r.me, "printed for signature instead")
    if mode == "paper":
        n.delivery, n.meeting_date, n.issued_at, n.issued_by = "paper", meeting, _now(), r.me
        n.sign_state = ""
        log(db, inc, r.me, "issued", "Printed for signature", to_status="issued")
        if not switching:
            _copy_hr(db, inc, n, r.me)
        return {"status": inc.status}
    req_id = _send_for_signature(db, inc, n, r.me, ip=ip, user_agent=user_agent)
    n = notice_of(db, inc.id)
    inc = db.get(models.HrIncident, inc.id)
    n.delivery, n.meeting_date, n.issued_at, n.issued_by = "sign", meeting, _now(), r.me
    n.sign_request_id, n.sign_state = req_id, "out"
    log(db, inc, r.me, "issued", f"Sent to {first_name(inc.employee_name)} in Nexus Sign", to_status="issued")
    _copy_hr(db, inc, n, r.me)
    return {"status": inc.status, "signRequestId": req_id}


def _copy_hr(db: Session, inc: models.HrIncident, n: models.HrCorrectiveNotice, by: str) -> None:
    """HR's copy (Neil, 12/07/2026): one bell per case, rewritten as it moves."""
    how = "in Nexus Sign" if n.delivery == "sign" else "on paper"
    _tell_hr(db, inc, "Corrective Action Issued",
             f"{name_of(db, by)} issued a {cat.LEVEL.get(n.level, 'notice').lower()} to {inc.employee_name} "
             f"({inc.case_no}) {how}: {cat.item_label(inc.item_code).lower()} on {us_date(inc.incident_date)}.",
             skip=by)


def _send_for_signature(db: Session, inc: models.HrIncident, n: models.HrCorrectiveNotice, actor: str, *,
                        ip: str, user_agent: str) -> str:
    from routers import esign
    pdf, spots = notice_pdf(db, inc, n, for_sign=True)
    title_name = inc.employee_name or name_of(db, inc.employee_email)
    lead = "Notice" if is_contractor(db, inc) else "Corrective Action"
    safe_name = esign._safe_filename(f"{lead} {title_name} {inc.case_no}")
    path = f"esign/{uuid.uuid4()}/{safe_name}.pdf"
    up = esign._storage_put(esign._DOC_BUCKET, path, pdf, "application/pdf")
    if not up.is_success:
        raise HTTPException(502, "The notice could not be stored for signing. Try again, or print it instead.")
    issuer = _low(n.issuer_email) or actor
    fields = []
    for role, spot in (("employee", spots["employee"]), ("issuer", spots["issuer"])):
        fields.append({"id": f"{role}_sign", "role": role, "type": "sign", "page": spot["page"],
                       "x": spot["sign"][0], "y": spot["sign"][1], "w": spot["sign"][2], "h": spot["sign"][3],
                       "required": True})
        fields.append({"id": f"{role}_date", "role": role, "type": "date", "page": spot["page"],
                       "x": spot["date"][0], "y": spot["date"][1], "w": spot["date"][2], "h": spot["date"][3],
                       "required": True})
    if spots.get("comments"):
        c = spots["comments"]
        fields.append({"id": "employee_comments", "role": "employee", "type": "text", "page": c["page"],
                       "x": c["box"][0], "y": c["box"][1], "w": c["box"][2], "h": c["box"][3], "required": False})
    parties = [esign.PartyIn(role_key="employee", name=title_name, email=_low(inc.employee_email),
                             kind="internal", ordinal=1, party_role="signer"),
               esign.PartyIn(role_key="issuer", name=name_of(db, issuer), email=issuer,
                             kind="internal", ordinal=2, party_role="signer")]
    level = cat.LEVEL.get(n.level, "Corrective Action")
    out = esign._create_request(
        db, {"email": actor}, title=f"{level} - {title_name} - {inc.case_no}", source="pdf",
        template_id="", employee_id=inc.employee_id or "", candidate_id="", entity_id=inc.company_id or "",
        body_snapshot=[], pdf_storage_path=path, fields=esign._clean_fields(fields),
        message=(f"Your {level.lower()} from the meeting on {us_date(n.meeting_date) or 'today'}. Please read it, add "
                 "any comments, and sign to confirm you received it. Signing does not mean you agree."),
        expires_on="", parties=parties, ip=ip, user_agent=user_agent, routing="sequential",
        excluded_ack=True, document_class="employment", link_kind=LINK_KIND, link_id=inc.id)
    return out["id"]


def _void_envelope(db: Session, n: models.HrCorrectiveNotice, by: str, why: str) -> None:
    if not n.sign_request_id:
        return
    req = db.get(models.HrSignRequest, n.sign_request_id)
    if req is not None and req.status == "pending":
        from routers.esign import _log
        req.status = "voided"
        _log(db, req.id, "voided", f"by {by}: {why}")
    n.sign_request_id, n.sign_state = "", ""


def record_result(db: Session, user: dict, inc: models.HrIncident, body: dict) -> dict:
    """The meeting's outcome: Signed (on paper) or Refused to Sign (a
    witness is required). A refusal may also be recorded while the notice is
    out in Nexus Sign or after the employee declined there."""
    r = reach_or_404(db, user, inc)
    if not r.deliver:
        raise HTTPException(403, "HR or the employee's manager line records this.")
    n = notice_of(db, inc.id)
    if inc.status != "issued" or n is None:
        raise HTTPException(409, "The notice is not out for a signature.")
    result = (body.get("result") or "").strip()
    on = _day(body.get("on"), "date") or today_for(db, inc.company_id)
    if on > latest_today():
        raise HTTPException(422, "The date cannot be in the future.")
    statement = (body.get("statement") or "").strip()[:4000]
    url = (body.get("fileUrl") or "").strip()
    if url:
        _check_file_url(url, inc.id)
    if result == "signed":
        if n.delivery != "paper":
            raise HTTPException(409, "A notice out in Nexus Sign is signed there. Print it first to record a paper "
                                     "signature.")
        n.acknowledged_at, n.employee_statement = on, statement
        n.signed_copy_url, n.signed_copy_name = url, (body.get("fileName") or "").strip()[:200]
        log(db, inc, r.me, "signed", f"Signed on paper on {us_date(on)}", to_status="acknowledged")
        line = f"{inc.employee_name} signed their {cat.LEVEL.get(n.level, 'notice').lower()} ({inc.case_no})."
        _tell_hr(db, inc, "Corrective Action Signed", line, skip=r.me)
        _tell_line(db, inc, n, "Corrective Action Signed", line, skip=r.me)
    elif result == "refused":
        witness = (body.get("witness") or "").strip()[:200]
        if len(witness) < 3:
            raise HTTPException(422, "Name the witness who saw the employee decline to sign.")
        if n.delivery == "sign":
            _void_envelope(db, n, r.me, "employee declined to sign; refusal recorded with a witness")
        n.refused, n.refused_on, n.witness_name, n.employee_statement = True, on, witness, statement
        if url:
            n.signed_copy_url, n.signed_copy_name = url, (body.get("fileName") or "").strip()[:200]
        log(db, inc, r.me, "refused", f"Declined to sign on {us_date(on)} - witness: {witness}", to_status="refused")
        line = (f"{inc.employee_name} declined to sign their {cat.LEVEL.get(n.level, 'notice').lower()} "
                f"({inc.case_no}). Witness: {witness}.")
        _tell_hr(db, inc, "Corrective Action Not Signed", line, skip=r.me)
        _tell_line(db, inc, n, "Corrective Action Not Signed", line, skip=r.me)
    else:
        raise HTTPException(422, "Record Signed or Refused to Sign.")
    n.updated_at = _now()
    return {"status": inc.status}


def attach_copy(db: Session, user: dict, inc: models.HrIncident, url: str, name: str) -> None:
    r = reach_or_404(db, user, inc)
    if not r.deliver:
        raise HTTPException(403, "HR or the employee's manager line attaches the signed copy.")
    n = notice_of(db, inc.id)
    if n is None or inc.status not in ("issued", "acknowledged", "refused", "closed"):
        raise HTTPException(409, "There is no issued notice to attach it to.")
    _check_file_url((url or "").strip(), inc.id)
    n.signed_copy_url, n.signed_copy_name, n.updated_at = (url or "").strip(), (name or "").strip()[:200], _now()
    log(db, inc, r.me, "copy_attached", n.signed_copy_name)


# ── Follow-up (R15), close and void ────────────────────────────────────────

def follow_up(db: Session, user: dict, inc: models.HrIncident, result: str, note: str) -> dict:
    r = reach_or_404(db, user, inc)
    if not r.deliver:
        raise HTTPException(403, "HR or the employee's manager line records the follow-up.")
    n = notice_of(db, inc.id)
    if inc.status not in ("acknowledged", "refused") or n is None:
        raise HTTPException(409, "There is no follow-up waiting on this case.")
    note = (note or "").strip()[:2000]
    if result not in ("met", "not_met"):
        raise HTTPException(422, "Record Met or Not Met.")
    if result == "not_met" and len(note) < 10:
        raise HTTPException(422, "Say what was not met - it starts the next report.")
    n.follow_up_result, n.follow_up_note, n.follow_up_by, n.follow_up_at = result, note, r.me, _now()
    inc.outcome, inc.outcome_note = result, note
    inc.closed_at, inc.closed_by = _now(), r.me
    log(db, inc, r.me, "follow_up", ("Expectations met" if result == "met" else "Not met") + (f": {note}" if note else ""),
        to_status="closed")
    out = {"status": inc.status}
    if result == "not_met":
        nxt = models.HrIncident(id=str(uuid.uuid4()), case_no=_next_case_no(db), status="draft", reported_by=r.me,
                                created_at=_now(), hold_reasons=[], source="manual", linked_from_id=inc.id,
                                facts=f"Follow-up on {inc.case_no}: {note}")
        emp = _emp(db, inc.employee_id)
        if emp is not None:
            _stamp_employee(db, nxt, emp)
        else:
            nxt.employee_id, nxt.employee_email, nxt.employee_name = inc.employee_id, inc.employee_email, inc.employee_name
            nxt.company_id = inc.company_id
        nxt.incident_date = today_for(db, inc.company_id)
        db.add(nxt)
        db.flush()
        db.add(models.HrIncidentItem(id=str(uuid.uuid4()), incident_id=nxt.id, item_code=inc.item_code,
                                     is_primary=True, details={}, sort_order=0))
        nxt.item_code, nxt.category = inc.item_code, inc.category
        log(db, nxt, r.me, "created", f"Opened from the follow-up on {inc.case_no}")
        out["nextId"] = nxt.id
        _tell_hr(db, inc, "Follow-Up Not Met",
                 f"The follow-up on {inc.employee_name}'s {inc.case_no} was not met. A new report was started.",
                 skip=r.me)
    return out


def close(db: Session, user: dict, inc: models.HrIncident, note: str) -> None:
    r = reach_or_404(db, user, inc)
    _require_hr(r)
    if inc.status not in ("acknowledged", "refused"):
        raise HTTPException(409, "Only a delivered notice can be closed this way.")
    inc.outcome, inc.outcome_note = "closed", (note or "").strip()[:2000]
    inc.closed_at, inc.closed_by = _now(), r.me
    log(db, inc, r.me, "closed", inc.outcome_note, to_status="closed")


def void(db: Session, user: dict, inc: models.HrIncident, reason: str) -> None:
    r = reach_or_404(db, user, inc)
    me = r.me
    if inc.status == "draft":
        if not r.reporter:
            raise HTTPException(404, "Incident not found")
    else:
        _require_hr(r)
    if inc.status == "voided":
        raise HTTPException(409, "This case is already voided.")
    reason = (reason or "").strip()
    if inc.status != "draft" and len(reason) < 5:
        raise HTTPException(422, "Say why the case is voided.")
    n = notice_of(db, inc.id)
    if n is not None and n.delivery == "sign":
        _void_envelope(db, n, me, "case voided")
    inc.outcome_note = reason[:2000]
    inc.closed_at, inc.closed_by = _now(), me
    log(db, inc, me, "voided", reason or "Draft discarded", to_status="voided")


# ── Nexus Sign callbacks (esign._link_hook, link_kind "corrective_action") ─

def _for(db: Session, req):
    if (getattr(req, "link_kind", "") or "") != LINK_KIND:
        return None, None
    inc = db.get(models.HrIncident, getattr(req, "link_id", "") or "")
    if inc is None or inc.status != "issued":
        return None, None
    n = notice_of(db, inc.id)
    if n is None or n.sign_request_id != req.id:
        return None, None
    return inc, n


def on_completed(db: Session, req) -> None:
    inc, n = _for(db, req)
    if inc is None:
        return
    n.sign_state, n.acknowledged_at = "signed", today_for(db, inc.company_id)
    n.updated_at = _now()
    log(db, inc, "nexus", "signed", "Signed in Nexus Sign by the employee and countersigned",
        to_status="acknowledged")
    _tell_hr(db, inc, "Corrective Action Signed",
             f"{inc.employee_name} signed their {cat.LEVEL.get(n.level, 'notice').lower()} ({inc.case_no}).")
    _tell_line(db, inc, n, "Corrective Action Signed",
               f"{inc.employee_name} signed their notice ({inc.case_no}). "
               + (f"Follow-up on {us_date(n.follow_up_date)}." if n.follow_up_date else ""))


def on_progress(db: Session, req, *_a) -> None:
    inc, n = _for(db, req)
    if inc is None:
        return
    emp_party = (db.query(models.HrSignParty)
                 .filter(models.HrSignParty.request_id == req.id,
                         func.lower(models.HrSignParty.email) == _low(inc.employee_email)).first())
    if emp_party is not None and (emp_party.status or "") == "signed" and n.sign_state == "out":
        n.sign_state = "employee_signed"
        log(db, inc, "nexus", "employee_signed", f"{first_name(inc.employee_name)} signed - waiting on the countersignature")


def on_declined(db: Session, req, party=None, reason: str = "") -> None:
    inc, n = _for(db, req)
    if inc is None:
        return
    n.sign_state, n.sign_note = "declined", (reason or "").strip()[:1000]
    who = getattr(party, "email", "") or ""
    log(db, inc, who or "nexus", "declined_in_sign", (reason or "").strip()[:500])
    line = (f"{inc.employee_name} declined to sign the notice in Nexus Sign ({inc.case_no}). Record the refusal "
            "with a witness, or print it for signature.")
    _tell_hr(db, inc, "Notice Not Signed", line)
    _tell_line(db, inc, n, "Notice Not Signed", line)


def on_voided(db: Session, req, actor: str = "") -> None:
    """Voided from Nexus Sign itself: the notice goes back to Ready to Issue."""
    inc, n = _for(db, req)
    if inc is None:
        return
    n.sign_request_id, n.sign_state, n.delivery, n.issued_at = "", "", "", ""
    log(db, inc, actor or "nexus", "sign_canceled", "Signing was canceled in Nexus Sign", to_status="decided")


def on_expired(db: Session, req, *_a) -> None:
    inc, n = _for(db, req)
    if inc is None:
        return
    n.sign_state = "declined"
    n.sign_note = "The signing link expired."
    log(db, inc, "nexus", "sign_expired", "The signing link expired")


def safe(fn, *a, **kw) -> None:
    """A problem here must never cost anyone their signature."""
    try:
        fn(*a, **kw)
    except Exception as e:   # pragma: no cover - logged, never raised
        print(f"[hr-incidents] {getattr(fn, '__name__', fn)} failed: {type(e).__name__}: {e}")


def can_view_envelope(db: Session, req, user: dict) -> bool:
    """Nexus Sign's own screens open a notice's envelope for HR for the
    company, the manager line, the issuer and the employee it is for."""
    inc = db.get(models.HrIncident, getattr(req, "link_id", "") or "")
    if inc is None:
        return False
    r = Reach(db, user, inc)
    return r.any or r.employee


def can_manage_envelope(db: Session, req, user: dict) -> bool:
    inc = db.get(models.HrIncident, getattr(req, "link_id", "") or "")
    if inc is None:
        return False
    r = Reach(db, user, inc)
    return r.hr or r.issuer


# ── Words ──────────────────────────────────────────────────────────────────

OUTCOME_WORDS = {"met": "Closed - Expectations Met", "not_met": "Closed - Not Met, Next Report Started",
                 "no_action": "Closed - No Action", "not_incident": "Closed - Not an Incident",
                 "termination": "Closed - Termination Approved", "closed": "Closed"}


def follow_up_due(n, today: str) -> bool:
    return (n is not None and bool(n.follow_up_date) and not n.follow_up_result and n.follow_up_date <= today)


def state_words(db: Session, inc: models.HrIncident, today: str = "") -> dict:
    """The case's state as words in the row's own line, and its tone:
    warn (someone must act), late (overdue), done, neutral."""
    s = inc.status
    first = first_name(inc.employee_name)
    if s == "draft":
        return {"text": "Draft", "tone": "neutral"}
    if s == "submitted":
        return {"text": "With HR for Review" + (" - sent late" if inc.is_late else ""), "tone": "warn"}
    if s == "hold":
        return {"text": "With HR First", "tone": "warn"}
    if s == "decided":
        rv = review_of(db, inc.id)
        if rv is not None and rv.approval_needed and not rv.approved_at:
            return {"text": f"{cat.LEVEL.get(rv.decision, '')} - Waiting on Approval", "tone": "warn"}
        return {"text": f"{cat.LEVEL.get(rv.decision, '') if rv else ''} - Ready to Issue".strip(" -"), "tone": "warn"}
    n = notice_of(db, inc.id)
    today = today or today_for(db, inc.company_id)
    if s == "issued":
        if n is not None and n.delivery == "sign":
            if n.sign_state == "declined":
                return {"text": f"{first} Did Not Sign in Nexus Sign", "tone": "late"}
            if n.sign_state == "employee_signed":
                return {"text": "Waiting on the Countersignature", "tone": "warn"}
            days = business_days_after((n.issued_at or "")[:10], today)
            return {"text": f"Waiting on {first} to Sign", "tone": "late" if days >= UNSIGNED_NUDGE_DAYS else "warn"}
        return {"text": "Printed - Record the Signature", "tone": "warn"}
    if s in ("acknowledged", "refused"):
        lead = (f"Signed {us_date(n.acknowledged_at)}" if s == "acknowledged" and n is not None
                else f"Refused to Sign - Witness: {n.witness_name}" if n is not None else "Refused to Sign")
        if follow_up_due(n, today):
            return {"text": f"{lead} - Follow-Up Due {us_date(n.follow_up_date)}", "tone": "late"}
        if n is not None and n.follow_up_date:
            return {"text": f"{lead} - Follow-Up {us_date(n.follow_up_date)}", "tone": "done"}
        return {"text": lead, "tone": "done"}
    if s == "closed":
        return {"text": OUTCOME_WORDS.get(inc.outcome or "closed", "Closed"), "tone": "neutral"}
    if s == "voided":
        return {"text": "Voided", "tone": "neutral"}
    return {"text": s.title(), "tone": "neutral"}


def queue_of(db: Session, inc: models.HrIncident, today: str) -> str:
    s = inc.status
    if s == "draft":
        return "drafts"
    if s == "submitted":
        return "review"
    if s == "hold":
        return "hold"
    if s == "decided":
        return "ready"
    if s == "issued":
        return "out"
    if s in ("acknowledged", "refused"):
        return "followup" if follow_up_due(notice_of(db, inc.id), today) else "active"
    return "closed"


PAY_WORDS = {
    "meal": ("California: a short, late or missed meal period is owed one hour of pay at the regular rate. The "
             "Time Sheet prices it - if it is not there, add it with Report a Missed Break."),
    "rest": ("California: a short or missed rest break is owed one hour of pay at the regular rate. The Time "
             "Sheet prices it - if it is not there, add it with Report a Missed Break."),
    "overtime": "Every hour worked is paid, approved or not. The Time Sheet prices the overtime.",
    "reporting": ("California: an employee sent home early may be owed reporting time pay. California Review "
                  "flags it on the Time Sheet."),
    "punch": ("Fix the punch on the Time Sheet from the gate log, Cubby login or video. The original punch is kept, "
              "and all time worked is paid."),
}
NO_DEDUCTION = "Pay all time worked. Never fine an employee or take a shortage out of their pay."
CA_ONLY = ("meal", "rest", "reporting")


def pay_notes(db: Session, inc: models.HrIncident) -> list:
    if is_contractor(db, inc):          # meal, rest and overtime premiums are an employee's
        return []
    out = []
    ca = (inc.jurisdiction or "") == "CA"
    for i in items_of(db, inc.id):
        it = cat.ITEM.get(i.item_code, {})
        kinds = [it.get("pay", "")]
        fn = it.get("pay_if")
        if fn:
            kinds.append(fn(i.details or {}))
        for k in kinds:
            if k and (ca or k not in CA_ONLY) and PAY_WORDS[k] not in out:
                out.append(PAY_WORDS[k])
    if inc.category == "cash" or inc.item_code in ("late_arrival", "left_early", "long_meal", "long_rest"):
        out.append(NO_DEDUCTION)
    if inc.category == "dress":
        out.append("The company provides and keeps up any required uniform at no cost to the employee.")
    return out


# ── The day's time (attendance items) ──────────────────────────────────────

def _clock(iso_utc: str, offset_min: int) -> str:
    try:
        t = datetime.fromisoformat((iso_utc or "").replace("Z", "")[:19]) - timedelta(minutes=offset_min or 0)
    except ValueError:
        return ""
    h = t.hour % 12 or 12
    return f"{h}:{t.minute:02d} {'AM' if t.hour < 12 else 'PM'}"


def _hhmm_words(hhmm: str) -> str:
    try:
        t = datetime.strptime((hhmm or "")[:5], "%H:%M")
    except ValueError:
        return ""
    h = t.hour % 12 or 12
    return f"{h}:{t.minute:02d} {'AM' if t.hour < 12 else 'PM'}"


PUNCH_WORDS = {"in": "Clock In", "out": "Clock Out", "break_start": "Start Break", "break_end": "End Break"}


def time_detail(db: Session, inc: models.HrIncident) -> Optional[dict]:
    """Scheduled shift and the punches for the incident day, read from Time
    Clock - shown, never edited here."""
    if (cat.CATEGORY.get(inc.category, {}).get("group") != "attendance") or not inc.incident_date:
        return None
    try:
        dd = date.fromisoformat(inc.incident_date)
    except ValueError:
        return None
    sched = []
    try:
        import shift_expect
        for s in (shift_expect.expected_shifts(db, inc.employee_email, [dd]).get(dd) or []):
            if s:
                sched.append({"start": _hhmm_words(s.get("start", "")), "end": _hhmm_words(s.get("end", ""))})
    except Exception:   # noqa: BLE001 - the schedule is a help, never a blocker
        sched = []
    punches = (db.query(models.TimePunch)
               .filter(models.TimePunch.employee_email == _low(inc.employee_email),
                       models.TimePunch.local_date == inc.incident_date,
                       models.TimePunch.voided == 0)
               .order_by(models.TimePunch.at).all())
    return {"date": inc.incident_date, "schedule": sched,
            "punches": [{"kind": PUNCH_WORDS.get(p.kind, p.kind), "at": _clock(p.at, p.tz_offset_min),
                         "site": p.work_site_name or "", "edited": bool(p.adjusted_at), "source": p.source or ""}
                        for p in punches]}


# ── Shapes ─────────────────────────────────────────────────────────────────

def _item_out(i: models.HrIncidentItem) -> dict:
    it = cat.ITEM.get(i.item_code, {})
    rows = []
    for f in it.get("fields", []):
        v = (i.details or {}).get(f["key"], "")
        if str(v).strip() == "":
            continue
        if f["type"] == "money":
            try:
                v = f"${float(v):z,.2f}"
            except (TypeError, ValueError):
                pass
        elif f["type"] == "number":
            v = (f"{v:g}" if isinstance(v, float) else str(v)) + (f" {f['unit']}" if f.get("unit") else "")
        elif f["type"] == "yesno":
            v = "Yes" if v == "yes" else "No"
        rows.append({"label": f["label"], "value": str(v)})
    return {"code": i.item_code, "label": it.get("label", i.item_code), "primary": bool(i.is_primary),
            "details": i.details or {}, "detailWords": rows}


def _event_out(db: Session, e: models.HrIncidentEvent) -> dict:
    return {"at": e.at, "by": e.by, "byName": "Nexus" if e.by == "nexus" else name_of(db, e.by),
            "action": e.action, "to": e.to_status, "note": e.note}


def notice_out(db: Session, n: Optional[models.HrCorrectiveNotice]) -> Optional[dict]:
    if n is None:
        return None
    return {"id": n.id, "level": n.level, "levelLabel": cat.LEVEL.get(n.level, ""), "summary": n.summary or "",
            "expectations": n.expectations or "", "followUpDate": n.follow_up_date or "",
            "suspensionFrom": n.suspension_from or "", "suspensionTo": n.suspension_to or "",
            "issuerEmail": n.issuer_email or "", "issuerName": name_of(db, n.issuer_email) if n.issuer_email else "",
            "delivery": n.delivery or "", "issuedAt": n.issued_at or "", "meetingDate": n.meeting_date or "",
            "signRequestId": n.sign_request_id or "", "signState": n.sign_state or "", "signNote": n.sign_note or "",
            "acknowledgedAt": n.acknowledged_at or "", "statement": n.employee_statement or "",
            "refused": bool(n.refused), "refusedOn": n.refused_on or "", "witness": n.witness_name or "",
            "signedCopyUrl": n.signed_copy_url or "", "signedCopyName": n.signed_copy_name or "",
            "followUpResult": n.follow_up_result or "", "followUpNote": n.follow_up_note or "",
            "followUpAt": n.follow_up_at or ""}


def case_out(db: Session, user: dict, inc: models.HrIncident, r: Optional[Reach] = None) -> dict:
    r = r or reach_or_404(db, user, inc)
    today = today_for(db, inc.company_id)
    items = items_of(db, inc.id)
    rv = review_of(db, inc.id)
    n = notice_of(db, inc.id)
    primary = cat.ITEM.get(inc.item_code, {})
    events = (db.query(models.HrIncidentEvent).filter(models.HrIncidentEvent.incident_id == inc.id)
              .order_by(models.HrIncidentEvent.at).all())
    decided = rv is not None and bool(rv.decided_at)
    approved = decided and (not rv.approval_needed or bool(rv.approved_at))
    out = {
        "id": inc.id, "caseNo": inc.case_no, "status": inc.status, "state": state_words(db, inc, today),
        "queue": queue_of(db, inc, today), "today": today,
        "employee": {"id": inc.employee_id, "email": inc.employee_email, "name": inc.employee_name,
                     "jobTitle": inc.job_title, "site": inc.site,
                     "managerName": name_of(db, inc.manager_email) if inc.manager_email else ""},
        "companyId": inc.company_id, "jurisdiction": inc.jurisdiction or "",
        "reportedBy": inc.reported_by, "reportedByName": name_of(db, inc.reported_by),
        "incidentDate": inc.incident_date, "incidentTime": inc.incident_time or "",
        "discoveredDate": inc.discovered_date or "", "discussedDate": inc.discussed_date or "",
        "category": inc.category, "categoryLabel": cat.CATEGORY.get(inc.category, {}).get("label", ""),
        "itemCode": inc.item_code, "itemLabel": primary.get("label", ""),
        "items": [_item_out(i) for i in items], "facts": inc.facts or "",
        "employeeAsked": bool(inc.employee_asked), "employeeReason": inc.employee_reason or "",
        "screenAnswer": inc.screen_answer or "", "screenNote": inc.screen_note or "",
        "level": inc.level or "", "levelLabel": cat.LEVEL.get(inc.level or "", ""),
        "levelReason": inc.level_reason or "", "expectations": inc.expectations or "",
        "followUpDate": inc.follow_up_date or "",
        "submittedAt": inc.submitted_at or "", "late": bool(inc.is_late),
        "outcome": inc.outcome or "", "outcomeNote": inc.outcome_note or "", "closedAt": inc.closed_at or "",
        "linkedFromId": inc.linked_from_id or "", "source": inc.source or "manual",
        "evidence": [{"id": e.id, "kind": e.kind, "kindLabel": cat.EVIDENCE_KIND.get(e.kind, e.kind), "note": e.note,
                      "reference": e.reference, "witness": e.witness, "fileUrl": e.file_url, "fileName": e.file_name,
                      "addedBy": name_of(db, e.added_by), "addedAt": e.added_at} for e in evidence_of(db, inc.id)],
        "guidance": primary.get("guidance", []),
        "payNotes": pay_notes(db, inc),
        "time": time_detail(db, inc),
        "decision": ({"level": rv.decision, "label": cat.LEVEL.get(rv.decision) or dict(cat.CLOSE_DECISIONS).get(
            rv.decision, ""), "approvalNeeded": bool(rv.approval_needed), "approved": bool(rv.approved_at)}
                     if decided else None),
        "notice": notice_out(db, n) if decided and rv.decision in cat.NOTICE_LEVELS else None,
        "trail": [_event_out(db, e) for e in events if r.hr or not e.hr_only],
        "you": {"hr": r.hr, "line": r.line, "reporter": r.reporter, "issuer": r.issuer, "approver": r.approver},
    }
    if inc.status == "hold" and not r.hr:
        out["holdMessage"] = ("This one went to HR first. Do not discuss discipline with the employee until HR "
                              "hands it back to you.")
    can = {
        "edit": inc.status == "draft" and r.reporter,
        "submit": inc.status == "draft" and r.reporter,
        "review": r.hr and inc.status in ("submitted", "hold", "decided") and not (n is not None and n.delivery),
        "addEvidence": inc.status not in ("closed", "voided") and (r.hr or r.reporter or r.line),
        "approve": (r.approver and inc.status == "decided" and rv is not None and rv.approval_needed
                    and not rv.approved_at),
        "editNotice": (r.hr or r.deliver) and inc.status == "decided" and n is not None and not n.delivery,
        "reopen": (r.reporter and inc.status == "decided" and rv is not None and _low(rv.decided_by) == r.me
                   and not (n is not None and n.delivery)),
        "hrNote": r.hr and inc.status not in ("draft", "voided"),
        "issue": (r.deliver and inc.status == "decided" and n is not None and approved and not n.delivery
                  and rv.decision in cat.NOTICE_LEVELS),
        "print": (n is not None and decided and rv.decision in cat.NOTICE_LEVELS and (r.deliver or r.hr)
                  and inc.status not in ("voided",)),
        "recordResult": r.deliver and inc.status == "issued",
        "switchToPaper": (r.deliver and inc.status == "issued" and n is not None and n.delivery == "sign"
                          and n.sign_state in ("out", "declined")),
        "attachCopy": r.deliver and inc.status in ("issued", "acknowledged", "refused", "closed") and n is not None,
        "followUp": r.deliver and inc.status in ("acknowledged", "refused"),
        "close": r.hr and inc.status in ("acknowledged", "refused"),
        "void": (r.reporter and inc.status == "draft") or (r.hr and inc.status not in ("voided", "draft")),
        "sendBack": r.hr and inc.status in ("submitted", "hold"),
        "hold": r.hr and inc.status in ("submitted", "decided") and not (n is not None and n.delivery),
        "release": r.hr and inc.status == "hold",
    }
    out["can"] = can
    if r.hr:
        prior = priors(db, inc)
        out["hr"] = {
            "holdReasons": list(inc.hold_reasons or []),
            "review": {"protected": list(rv.protected or []) if rv else [],
                       "noneConfirmed": bool(rv.none_confirmed) if rv else False,
                       "sickBeyond": (rv.sick_beyond or "") if rv else "",
                       "notes": (rv.notes or "") if rv else "",
                       "decision": (rv.decision or "") if rv else "",
                       "suggested": (rv.suggested or "") if rv else "",
                       "overrideReason": (rv.override_reason or "") if rv else "",
                       "rationale": (rv.rationale or "") if rv else "",
                       "decidedBy": name_of(db, rv.decided_by) if rv and rv.decided_by else "",
                       "decidedAt": (rv.decided_at or "") if rv else "",
                       "approvedBy": name_of(db, rv.approved_by) if rv and rv.approved_by else "",
                       "counts": bool(rv.counts) if rv else True},
            "priors": prior,
            "suggested": suggest(prior),
            "sickCase": is_sick_case(db, inc),
            "blocked": discipline_blocked(db, inc, rv),
        }
    return out


def row_out(db: Session, inc: models.HrIncident, today: str, r: Reach) -> dict:
    n = notice_of(db, inc.id) if inc.status not in ("draft", "submitted", "hold") else None
    rv = review_of(db, inc.id) if inc.status not in ("draft",) else None
    return {"id": inc.id, "caseNo": inc.case_no, "status": inc.status, "queue": queue_of(db, inc, today),
            "state": state_words(db, inc, today),
            "employee": {"id": inc.employee_id, "email": inc.employee_email, "name": inc.employee_name,
                         "jobTitle": inc.job_title, "site": inc.site},
            "incidentDate": inc.incident_date, "itemLabel": cat.item_label(inc.item_code) if inc.item_code else "",
            "categoryLabel": cat.CATEGORY.get(inc.category, {}).get("label", ""),
            "reportedByName": name_of(db, inc.reported_by), "reportedBy": inc.reported_by,
            "level": (rv.decision if rv is not None and rv.decision in cat.LEVEL else ""),
            "levelLabel": (cat.LEVEL.get(rv.decision, "") if rv is not None else ""),
            "followUpDate": (n.follow_up_date if n is not None else ""),
            "late": bool(inc.is_late), "updatedAt": inc.updated_at or inc.created_at,
            "mine": r.reporter, "hr": r.hr,
            "waitsOnMe": _waits_on(db, inc, r, n, rv, today)}


def _waits_on(db: Session, inc, r: Reach, n, rv, today: str) -> str:
    """What this case waits on the caller for ('' = nothing)."""
    s = inc.status
    if s == "draft" and r.reporter:
        return "Finish and send to HR"
    if s in ("submitted", "hold") and r.hr:
        return "Review"
    if s == "decided" and rv is not None:
        if rv.approval_needed and not rv.approved_at:
            return "Approve" if r.approver else ""
        if r.issuer or (r.hr and not (n and n.issuer_email)):
            return "Issue the notice"
    if s == "issued" and (r.issuer or r.reporter) and n is not None:
        if n.delivery == "paper":
            return "Record the signature"
        if n.sign_state == "declined" or business_days_after((n.issued_at or "")[:10], today) >= UNSIGNED_NUDGE_DAYS:
            return "Record the refusal"
    if s in ("acknowledged", "refused") and follow_up_due(n, today) and (r.issuer or r.reporter or r.hr):
        return "Record the follow-up"
    return ""


def list_for(db: Session, user: dict, person: str = "", live_only: bool = False) -> list:
    """Every case the caller has a part in, newest first. HR reach is
    memoized per company and the reporting line comes from one roster, read
    only when there is a case to check. `live_only`: the cases still moving
    (the badge and Approvals poll this - closed and voided ones are skipped
    before anything else is read)."""
    import backup_manager
    import hr_access
    if user.get("external"):
        return []
    me = _low(user.get("email"))
    q = db.query(models.HrIncident)
    if person:
        q = q.filter(models.HrIncident.employee_id == person)
    if live_only:
        q = q.filter(models.HrIncident.status.in_(("draft",) + OPEN_STATUSES))
    rows = q.order_by(models.HrIncident.updated_at.desc()).all()
    if not rows:
        return []
    roster = backup_manager.roster(db)
    hr_memo: dict = {}
    out = []
    for inc in rows:
        if _low(inc.employee_email) == me:
            continue
        cid = inc.company_id or ""
        if cid not in hr_memo:
            hr_memo[cid] = hr_access.is_hr_for_company(db, user, cid)
        if inc.status == "draft" and _low(inc.reported_by) != me:
            continue
        if not (hr_memo[cid] or _low(inc.reported_by) == me
                or me in reporting_line(db, inc.employee_email, roster)):
            n = notice_of(db, inc.id)
            if not (n is not None and _low(n.issuer_email) == me):
                continue
        r = Reach(db, user, inc, roster)
        if not r.any:
            continue
        cache_today = today_for(db, cid)
        out.append(row_out(db, inc, cache_today, r))
    return out


def person_summary(db: Session, user: dict, emp) -> Optional[dict]:
    """The Job tab's one line: incidents in the last 12 months (not drafts,
    voided or Not an Incident), for HR and the manager line only."""
    if emp is None or not may_report_on(db, user, emp):
        return None
    start = (date.fromisoformat(today_for(db, emp.company or "")) - timedelta(days=LOOKBACK_DAYS)).isoformat()
    rows = (db.query(models.HrIncident)
            .filter(models.HrIncident.employee_id == emp.id,
                    models.HrIncident.status.notin_(("draft", "voided")),
                    models.HrIncident.incident_date >= start).all())
    rows = [x for x in rows if x.outcome != "not_incident"]
    open_n = sum(1 for x in rows if x.status in OPEN_STATUSES)
    return {"count": len(rows), "open": open_n}


# ── Approvals and My Work (approvals_inbox sources) ────────────────────────

def waiting_for(db: Session, user: dict) -> list:
    """(kind, case, words) for everything that waits on the caller: HR's
    reviews, a Super Administrator's approval, and the deliverer's own steps
    (issue, record the signature or refusal, the follow-up)."""
    out = []
    for row in list_for(db, user, live_only=True):
        w = row["waitsOnMe"]
        if not w or row["status"] == "draft":
            continue
        out.append((row, w))
    return out


# ── The notice PDF ─────────────────────────────────────────────────────────

def notice_pdf(db: Session, inc: models.HrIncident, n: models.HrCorrectiveNotice, for_sign: bool = False) -> tuple:
    """The Corrective Action Notice: one to two pages, letter size. Never on
    it: the protected-reason check, the pay notes, the evidence list, the
    recommendation or HR's rationale. `for_sign` leaves the comment box and
    signature lines for Nexus Sign's fields; the paper copy adds ruled lines
    and the declined-to-sign block for a witness. Returns (bytes, spots) -
    spots are the Nexus Sign field boxes as page fractions."""
    from reportlab.lib.colors import HexColor
    from reportlab.lib.pagesizes import letter
    from reportlab.lib.utils import simpleSplit
    from reportlab.pdfgen import canvas
    buf = io.BytesIO()
    W, H = letter
    c = canvas.Canvas(buf, pagesize=letter)
    contractor = is_contractor(db, inc)
    title = "Notice" if contractor else "Corrective Action Notice"
    person = "Contractor" if contractor else "Employee"
    c.setTitle(f"{title} {inc.case_no}")
    ink, muted, hair = HexColor("#111827"), HexColor("#6b7280"), HexColor("#d1d5db")
    m = 54
    st = {"y": H - m, "page": 0}
    ent = db.get(models.HrEntity, inc.company_id) if inc.company_id else None
    company = (getattr(ent, "name", "") or "").strip() if ent else ""

    def footer():
        c.setFont("Helvetica", 7.5)
        c.setFillColor(muted)
        c.drawString(m, 30, f"Confidential - {'Contractor' if contractor else 'Personnel'} Record - {inc.case_no}")
        c.drawRightString(W - m, 30, f"Page {st['page'] + 1}")
        c.setFillColor(ink)

    def new_page():
        footer()
        c.showPage()
        st["page"] += 1
        st["y"] = H - m

    def need(h):
        if st["y"] - h < m + 10:
            new_page()

    def text(t, font="Helvetica", size=10, gap=13.5, indent=0, color=None):
        for ln in simpleSplit(t or "", font, size, W - 2 * m - indent) or [""]:
            need(gap)
            c.setFont(font, size)
            c.setFillColor(color or ink)
            c.drawString(m + indent, st["y"], ln)
            st["y"] -= gap
        c.setFillColor(ink)

    def space(h=8):
        st["y"] -= h

    def rule():
        c.setStrokeColor(hair)
        c.setLineWidth(0.6)
        c.line(m, st["y"], W - m, st["y"])
        st["y"] -= 12

    def heading(t):
        need(40)
        space(3)
        text(t, "Helvetica-Bold", 11, 14)
        space(1)

    level = cat.LEVEL.get(n.level, "Corrective Action")
    # Title block
    if company:
        text(company, "Helvetica", 9.5, 22, color=muted)
    text(title, "Helvetica-Bold", 18, 22)
    issued_on = us_date(n.meeting_date) or us_date(today_for(db, inc.company_id))
    text(f"{level}  -  {inc.case_no}  -  {issued_on}", "Helvetica", 10, 14, color=muted)
    space(6)
    rule()
    # Who and what, two columns of label / value
    items = items_of(db, inc.id)
    issue_words = cat.item_words(inc.item_code, items[0].details if items else None)
    pairs = [(person, inc.employee_name), ("Job Title", inc.job_title or "-"),
             ("Work Site", inc.site or "-"), ("Supervisor", name_of(db, inc.manager_email) if inc.manager_email else "-"),
             ("Incident Date", us_date(inc.incident_date)),
             ("Type of Issue", f"{cat.CATEGORY.get(inc.category, {}).get('label', '')} - {issue_words}")]
    col = (W - 2 * m) / 2
    for i in range(0, len(pairs), 2):
        need(28)
        y = st["y"]
        for j, (lbl, val) in enumerate(pairs[i:i + 2]):
            x = m + j * col
            c.setFont("Helvetica", 8)
            c.setFillColor(muted)
            c.drawString(x, y, lbl)
            c.setFillColor(ink)
            c.setFont("Helvetica-Bold" if lbl == person else "Helvetica", 10)
            for k, ln in enumerate(simpleSplit(val or "-", "Helvetica", 10, col - 12)[:2]):
                c.drawString(x, y - 12 - k * 12, ln)
        st["y"] -= 30
    space(2)
    rule()
    # Action taken: every level, the chosen one marked
    heading("Action Taken")
    need(32)
    x = m
    for key in cat.NOTICE_LEVELS:
        label = cat.LEVEL[key]
        wide = 13 + c.stringWidth(label, "Helvetica-Bold", 9.5) + 14
        if x + wide > W - m:          # wrap rather than run past the margin
            x, st["y"] = m, st["y"] - 15
        c.setStrokeColor(ink)
        c.rect(x, st["y"] - 2, 9, 9, stroke=1, fill=0)
        if key == n.level:
            c.setFont("Helvetica-Bold", 9)
            c.drawString(x + 1.6, st["y"] - 0.5, "X")
        c.setFont("Helvetica-Bold" if key == n.level else "Helvetica", 9.5)
        c.drawString(x + 13, st["y"], label)
        x += wide
    st["y"] -= 18
    if n.level == "suspension" and n.suspension_from:
        text(f"Suspension: {us_date(n.suspension_from)} through {us_date(n.suspension_to)}.", size=10)
    heading("What Happened")
    text(n.summary or "", size=10)
    prior = [p for p in priors(db, inc) if p.get("level")]
    if prior:
        heading("Earlier Notices on This Issue (Last 12 Months)")
        for p in prior:
            text(f"{us_date(p['date'])}  -  {p['levelLabel']}  -  {p['item']}  ({p['caseNo']})", size=10, indent=6)
    else:
        space(3)
        text("Earlier notices on this issue in the last 12 months: none.", size=10, color=muted)
    heading("What Is Expected")
    text(n.expectations or "", size=10)
    if n.follow_up_date:
        space(2)
        text(f"Follow-up review on or about {us_date(n.follow_up_date)}.", "Helvetica-Bold", 10)
    space(2)
    text(cat.CONTRACTOR_CONSEQUENCE if contractor else cat.CONSEQUENCE, size=10)
    # Comments
    heading(f"{person} Comments (Optional)")
    spots: dict = {}
    box_h = 60
    need(box_h + 14)
    top = st["y"] + 4
    if for_sign:
        c.setStrokeColor(hair)
        c.rect(m, top - box_h, W - 2 * m, box_h, stroke=1, fill=0)
        spots["comments"] = {"page": st["page"], "box": (m / W, (H - top) / H, (W - 2 * m) / W, box_h / H)}
    else:
        c.setStrokeColor(hair)
        for k in range(1, 4):
            yy = top - k * 19
            c.line(m, yy, W - m, yy)
    st["y"] = top - box_h - 14
    # Acknowledgment and signatures - kept together on one page
    need(130 if for_sign else 200)
    text("Acknowledgment", "Helvetica-Bold", 11, 15)
    text(cat.CONTRACTOR_ACKNOWLEDGMENT if contractor else cat.ACKNOWLEDGMENT, size=9.5, gap=12.5)
    space(18)

    def sign_row(label: str, who: str, role: str):
        base = st["y"]
        c.setStrokeColor(ink)
        c.setLineWidth(0.8)
        c.line(m, base, m + 0.52 * (W - 2 * m), base)
        dx0 = m + 0.62 * (W - 2 * m)
        c.line(dx0, base, W - m, base)
        c.setFont("Helvetica", 7.5)
        c.setFillColor(muted)
        c.drawString(m, base - 10, label + (f"  -  {who}" if who else ""))
        c.drawString(dx0, base - 10, "Date")
        c.setFillColor(ink)
        box_h = 0.045 * H
        spots[role] = {"page": st["page"],
                       "sign": (m / W, (H - (base + box_h)) / H, 0.52 * (W - 2 * m) / W, box_h / H),
                       "date": (dx0 / W, (H - (base + 0.028 * H)) / H, (W - m - dx0) / W, 0.028 * H / H)}
        st["y"] = base - 34

    sign_row(f"{person} signature", inc.employee_name, "employee")
    issuer = n.issuer_email or inc.reported_by
    sign_row("Issued by", name_of(db, issuer), "issuer")
    if not for_sign:
        need(64)
        text(f"If the {person.lower()} declines to sign", "Helvetica-Bold", 10, 14)
        text(f"The {person.lower()} was given this notice and declined to sign it. Witness:", size=9.5, gap=12.5)
        space(18)
        sign_row("Witness signature", "", "witness")
    footer()
    c.save()
    return buf.getvalue(), spots
