"""Roles & Access redesign (Jul 2026) - Job Roles.

A Job Role is a reusable template driven by a person's job description. It is
stored as an Access Group (nexus_groups) flagged is_job_role=1 that ALSO carries
a seniority tier + a plain-language description. Assigning a job role to a person:

  * makes them the single member-of-one job-role group (their primary role) -
    reassigning removes them from any other job-role group, and
  * sets their tier (nexus_roles.role) from the job role's tier.

Module access still flows through ordinary group membership, so the resolver
(auth._module_level / _role_for) is UNCHANGED. Plain groups (is_job_role=0) stay
the additive layer on top. Effective access = union of the job-role bundle + all
additional groups, exactly as today.

Tier guardrails mirror roles.py / groups.assign_group_role: only IT/Global Admins
can assign, only below their own level (unless owner), and a non-owner can't
reassign someone who is already an admin.

Company roles (Sep 2026, Neil: "Roles should be given company-wise, whereas
Access should remain in Global Settings"): a job role may carry a company_id
(an HrEntity id). '' keeps it shared across every company, as before. Because
holding a company-scoped group places a person inside that company's wall
(auth.company_scope), a company role only ever goes to people of that company:
assigning someone from another company is refused, and so is moving a role
into a company while any member belongs elsewhere.
"""
import json
import re
from datetime import datetime, timezone
from fastapi import APIRouter, Depends, File, HTTPException, Response, UploadFile
from sqlalchemy import func, or_
from sqlalchemy.orm import Session
from pydantic import BaseModel
from typing import Optional

from database import get_db
from models import NexusGroup, NexusGroupMember, NexusRole, NexusEmployee, HrEntity, AuditLog
from auth import get_current_user, require_administrator, invalidate_role_cache, company_scope, _MODULE_LEVEL_RANK
from routers.roles import VALID_ROLES, ROLE_LEVEL, _get_role
from routers.groups import ModuleGrant, _parse_modules, _modules_csv, _guard_owner_only_grants
import auth

router = APIRouter(prefix="/jobroles", tags=["jobroles"])


def _ts() -> str:
    return datetime.utcnow().isoformat()


# Starter job-role templates so the screen opens with a usable reference matrix
# instead of a blank grid (mirrors groups._seed_if_empty). Module ids match
# RoleContext MODULES; levels ∈ viewer/editor/full.
STARTER_ROLES = [
    ("Crew Member", "employee", "Front-line site worker. Clocks in, works their own tasks, sees their own HR.",
     "dashboard:viewer,tasks:editor,myhr:viewer,timeclock:editor,sop:viewer"),
    ("Site Supervisor", "supervisor", "Runs day-to-day site operations, equipment and their crew.",
     "dashboard:viewer,tasks:editor,myhr:viewer,timeclock:full,hr:viewer,inventory:editor,property-asset:viewer,documents:viewer,sop:editor,manager-dashboard:viewer"),
    ("Project Manager", "manager", "Owns construction projects end to end, including budgets and vendors.",
     "dashboard:viewer,tasks:full,manager-dashboard:viewer,hr:viewer,inventory:editor,property-asset:editor,ops:full,operations:editor,documents:editor,timeclock:full,sop:editor,accounting:viewer"),
    ("Accountant", "supervisor", "Manages transactions, invoices and vendors day to day.",
     "dashboard:viewer,tasks:editor,accounting:full,investor-relations:viewer,documents:editor,myhr:viewer,sop:viewer"),
    ("HR Manager", "manager", "Owns the people lifecycle, time & attendance, and payroll data.",
     "dashboard:viewer,hr:full,myhr:viewer,timeclock:full,documents:full,manager-dashboard:viewer,tasks:editor,sop:editor"),
    ("Marketing Lead", "supervisor", "Runs campaigns, ads and online reputation.",
     "dashboard:viewer,marketing:full,tasks:editor,documents:viewer,sop:viewer"),
]


def _seed_if_empty(db: Session):
    if db.query(NexusGroup).filter(NexusGroup.is_job_role == 1).count() > 0:  # noqa: E712
        return
    now = _ts()
    stamp = now[:10].replace("-", "")
    for i, (name, tier, desc, mods) in enumerate(STARTER_ROLES):
        db.add(NexusGroup(id=f"JR{stamp}seed{i:02d}", name=name, is_job_role=1,
                          tier=tier, description=desc, allowed_modules=mods,
                          created_by="system", created_at=now))
    db.commit()


def _member_emails(db: Session, group_id: str) -> list[str]:
    return [m.email for m in db.query(NexusGroupMember).filter(NexusGroupMember.group_id == group_id).all()]


def _serialize(jr: NexusGroup, db: Session) -> dict:
    members = _member_emails(db, jr.id)
    return {
        "id": jr.id,
        "name": jr.name,
        "tier": (jr.tier or "employee"),
        "department": (jr.department or ""),
        "description": jr.description or "",
        "allowed_modules": _parse_modules(jr.allowed_modules or ""),
        "member_count": len(members),
        "members": members,
        "monitoring_exempt": bool(getattr(jr, "monitoring_exempt", False)),
        "bod_exempt": bool(getattr(jr, "bod_exempt", False)),
        "time_tracking_exempt": bool(getattr(jr, "time_tracking_exempt", False)),
        "default_manager_email": (getattr(jr, "default_manager_email", "") or ""),
        "job_description": getattr(jr, "job_description", "") or "",
        "hiring_docs": _ser_hiring_docs(db, getattr(jr, "hiring_docs", None) or []),
        "jd_file": _ser_jd_file(getattr(jr, "jd_file", None)),
        "jd_template": _ser_jd_template(db, getattr(jr, "jd_template_id", "") or ""),
        "offer_docs": _ser_offer_docs(db, getattr(jr, "offer_docs", None) or []),
        "teams": _teams_target(jr),
        "company_id": (jr.company_id or ""),
        "created_by": jr.created_by,
        "created_at": jr.created_at,
    }


def _ser_hiring_docs(db: Session, rows: list) -> list:
    from models import DocTemplate
    ids = {x for r in rows if isinstance(r, dict) for x in (r.get("templateId"), r.get("replaces")) if x}
    names = {t.id: t.name for t in db.query(DocTemplate).filter(DocTemplate.id.in_(ids))} if ids else {}
    return [{"templateId": r.get("templateId", ""), "templateName": names.get(r.get("templateId", ""), "A template that no longer exists"),
             "replaces": r.get("replaces", "") or "", "replacesName": names.get(r.get("replaces", ""), "") if r.get("replaces") else "",
             "country": r.get("country", "") or "", "region": r.get("region", "") or ""}
            for r in rows if isinstance(r, dict) and r.get("templateId")]


def _clean_hiring_docs(db: Session, rows) -> list:
    """A role's own hiring documents (Neil, Oct 22): each a Documents template
    that exists, once, optionally replacing one of a packet's documents - and
    optionally kept for one place (12/08/2026): a country (ISO code), and
    inside it a state. No country = every hire of the role."""
    from models import DocTemplate
    out, seen = [], set()
    for r in rows or []:
        if not isinstance(r, dict):
            continue
        tid, rep = str(r.get("templateId") or "").strip(), str(r.get("replaces") or "").strip()
        if not tid or tid in seen:
            continue
        for x in (tid, rep):
            if x and not db.query(DocTemplate.id).filter(DocTemplate.id == x).first():
                raise HTTPException(status_code=400, detail="A role document points at a template that no longer exists - pick it again.")
        if rep == tid:
            rep = ""
        country = str(r.get("country") or "").strip().upper()
        region = str(r.get("region") or "").strip().upper()
        if country and not re.fullmatch(r"[A-Z]{2}", country):
            raise HTTPException(status_code=400, detail="Pick the country a role document is for from the list.")
        if region and (not country or not re.fullmatch(r"[A-Z]{2,3}", region)):
            raise HTTPException(status_code=400, detail="A state goes with a country - pick the country first.")
        seen.add(tid)
        out.append({"templateId": tid, "replaces": rep, "country": country, "region": region})
    return out[:20]


def _teams_target(jr: NexusGroup) -> dict:
    """Where this role's people post BOD / EOD / break messages in Teams
    (Neil, 10/07). {} when the role sets none."""
    cid = (getattr(jr, "bod_chat_id", "") or "").strip()
    if not cid:
        return {}
    channel = (getattr(jr, "bod_target", "") or "") == "channel"
    return {"type": "channel" if channel else "chat", "id": cid, "name": getattr(jr, "bod_chat_name", "") or "",
            "teamId": (getattr(jr, "bod_team_id", "") or "") if channel else "",
            "teamName": (getattr(jr, "bod_team_name", "") or "") if channel else ""}


class TeamsTarget(BaseModel):
    """A role's BOD/EOD destination. id '' clears it."""
    type: str = "chat"            # chat | channel
    id: str = ""                  # chat id, or the channel id
    name: Optional[str] = ""
    teamId: Optional[str] = ""    # channel only - the team that holds it
    teamName: Optional[str] = ""


def _apply_teams(jr: NexusGroup, t: "TeamsTarget") -> None:
    cid = (t.id or "").strip()[:200]
    if not cid:
        jr.bod_target, jr.bod_chat_id, jr.bod_chat_name, jr.bod_team_id, jr.bod_team_name = "chat", "", "", "", ""
        return
    channel = (t.type or "") == "channel"
    team = (t.teamId or "").strip()[:200]
    if channel and not team:
        raise HTTPException(status_code=400, detail="A Teams channel needs its team - pick the channel again.")
    jr.bod_target = "channel" if channel else "chat"
    jr.bod_chat_id = cid
    jr.bod_chat_name = (t.name or "").strip()[:200]
    jr.bod_team_id = team if channel else ""
    jr.bod_team_name = (t.teamName or "").strip()[:200] if channel else ""


# ── Schemas ──────────────────────────────────────────────────────────────────

class JobRoleBody(BaseModel):
    name: str
    tier: str = "employee"
    department: Optional[str] = ""
    description: Optional[str] = ""
    allowed_modules: Optional[list[ModuleGrant]] = []
    monitoring_exempt: Optional[bool] = False
    bod_exempt: Optional[bool] = False
    time_tracking_exempt: Optional[bool] = False
    default_manager_email: Optional[str] = ""
    job_description: Optional[str] = ""       # duties, printed by {{role_description}} (Oct 22)
    hiring_docs: Optional[list] = None        # [{templateId, replaces}] - the role's own paperwork
    company_id: Optional[str] = ""            # HrEntity.id, or '' = shared across companies
    teams: Optional[TeamsTarget] = None       # BOD/EOD destination (Oct 7)

class JobRoleUpdate(BaseModel):
    name: Optional[str] = None
    tier: Optional[str] = None
    department: Optional[str] = None
    description: Optional[str] = None
    allowed_modules: Optional[list[ModuleGrant]] = None
    monitoring_exempt: Optional[bool] = None
    bod_exempt: Optional[bool] = None
    time_tracking_exempt: Optional[bool] = None
    default_manager_email: Optional[str] = None
    job_description: Optional[str] = None
    hiring_docs: Optional[list] = None
    jd_template_id: Optional[str] = None      # a Documents template; '' unlinks (11/04/2026)
    offer_docs: Optional[list] = None         # sent with the offer letter, in order (11/04/2026)
    company_id: Optional[str] = None
    teams: Optional[TeamsTarget] = None       # BOD/EOD destination; {id: ''} clears it

class AssignBody(BaseModel):
    email: str
    reason: Optional[str] = ""   # required when it swaps an employee's role (assign_job_role) and on unassign

class ApplyManagerBody(BaseModel):
    manager_email: str


def _clean_tier(tier: str) -> str:
    t = (tier or "employee").lower().strip()
    return t if t in VALID_ROLES else "employee"


def _guard_can_assign_tier(user: dict, tier: str):
    """Same delegation rules as roles.PUT/{email}: need admin+, and (unless owner)
    can only grant a tier strictly below your own. Top tiers stay a deliberate act."""
    if user["level"] < ROLE_LEVEL["administrator"]:
        raise HTTPException(status_code=403, detail="Need Administrator or Super Administrator role to assign job roles")
    if user["role"] != "owner" and ROLE_LEVEL.get(tier, 1) >= user["level"]:
        raise HTTPException(status_code=403, detail="You can only assign roles below your own level")


# ── Company roles ────────────────────────────────────────────────────────────

def _company_name(db: Session, company_id: str) -> str:
    ent = db.query(HrEntity).filter(HrEntity.id == company_id).first() if company_id else None
    return (ent.name if ent else "") or "another company"


def _clean_company(db: Session, company_id: Optional[str]) -> str:
    """'' (shared) or the id of a company that exists - anything else is a 400,
    so a typo can never create a role nobody can be placed into."""
    cid = (company_id or "").strip()
    if cid and not db.query(HrEntity.id).filter(HrEntity.id == cid).first():
        raise HTTPException(status_code=400, detail="That company doesn't exist")
    return cid


def _guard_company_in_scope(user: dict, db: Session, company_id: str):
    """Once the company walls are armed, an admin confined to some companies can
    only create or move roles within those companies."""
    if not company_id:
        return
    scope = company_scope(user, db)
    if scope is not None and company_id not in scope:
        raise HTTPException(status_code=403, detail="You can only manage roles for your own company")


def _guard_existing_role(user: dict, db: Session, jr: NexusGroup) -> None:
    """Editing or deleting a job role (Neil, 11/02/2026): the caller must be
    able to grant the role's CURRENT tier, and a walled caller - an
    Administrator, always - works only on their own companies' roles: another
    company's is 404, and a SHARED role (company '') is used by every
    company, so changing it is a Super Administrator's."""
    _guard_can_assign_tier(user, _clean_tier(jr.tier or "employee"))
    scope = company_scope(user, db)
    if scope is None and not auth.bound_by_super_rules(user, db):
        return
    cid = (jr.company_id or "").strip()
    if not cid:
        raise HTTPException(status_code=403, detail="Only a Super Administrator can change a shared job role")
    if scope is not None and cid not in scope:
        raise HTTPException(status_code=404, detail="Job role not found")


def _employee_company(db: Session, email: str) -> Optional[str]:
    """The person's home company: an HrEntity id, '' when their People record
    has no company, or None when they have no People record at all."""
    emp = (db.query(NexusEmployee.company)
           .filter(func.lower(NexusEmployee.work_email) == email.lower()).first())
    return None if emp is None else (emp.company or "").strip()


# ── Routes ───────────────────────────────────────────────────────────────────

@router.get("")
def list_job_roles(company_id: Optional[str] = None, include_shared: bool = False,
                   user: dict = Depends(require_administrator), db: Session = Depends(get_db)):
    """Every job role, or with ?company_id= only that company's roles (an empty
    company_id= means only the shared ones). include_shared=true adds the shared
    roles to a company's list."""
    _seed_if_empty(db)
    q = db.query(NexusGroup).filter(NexusGroup.is_job_role == 1)  # noqa: E712
    if company_id is not None:
        cid = company_id.strip()
        shared = or_(NexusGroup.company_id == "", NexusGroup.company_id.is_(None))
        if not cid:
            q = q.filter(shared)
        elif include_shared:
            q = q.filter(or_(NexusGroup.company_id == cid, shared))
        else:
            q = q.filter(NexusGroup.company_id == cid)
    rows = q.order_by(NexusGroup.name).all()
    # A walled caller (an Administrator, always) sees their companies' roles
    # and the shared ones they may hand out - never another company's.
    scope = company_scope(user, db)
    if scope is not None:
        rows = [r for r in rows if auth.company_ok(r.company_id or "", scope, shared_when_blank=True)]
    return [_serialize(r, db) for r in rows]


@router.post("")
def create_job_role(body: JobRoleBody, user: dict = Depends(require_administrator), db: Session = Depends(get_db)):
    name = body.name.strip()
    if not name:
        raise HTTPException(status_code=400, detail="Job role name is required")
    tier = _clean_tier(body.tier)
    _guard_can_assign_tier(user, tier)  # can't create a role whose tier you couldn't grant
    company_id = _clean_company(db, body.company_id)
    _guard_company_in_scope(user, db, company_id)
    if not company_id and (company_scope(user, db) is not None or auth.bound_by_super_rules(user, db)):
        # A shared role is the organization's (every company hands it out).
        raise HTTPException(status_code=403, detail="Only a Super Administrator can create a shared job role - pick your company for it")
    _guard_owner_only_grants(user, db, body.allowed_modules)

    now = _ts()
    jr = NexusGroup(
        id=f"JR{now.replace('-', '').replace(':', '').replace('.', '')[:17]}",
        name=name,
        is_job_role=1,
        tier=tier,
        department=(body.department or "").strip(),
        description=(body.description or "").strip(),
        allowed_modules=_modules_csv(body.allowed_modules),
        monitoring_exempt=1 if body.monitoring_exempt else 0,
        bod_exempt=1 if body.bod_exempt else 0,
        time_tracking_exempt=1 if body.time_tracking_exempt else 0,
        default_manager_email=(body.default_manager_email or "").lower().strip(),
        job_description=(body.job_description or "").strip()[:20000],
        hiring_docs=_clean_hiring_docs(db, body.hiring_docs),
        company_id=company_id,
        created_by=user["email"],
        created_at=now,
    )
    if body.teams is not None:
        _apply_teams(jr, body.teams)
    db.add(jr)
    db.commit()
    return _serialize(jr, db)


def _ser_offer_docs(db: Session, rows: list) -> list:
    """The role's documents sent with the offer, in order, the job description
    once among them (first when it was never placed)."""
    from models import DocTemplate
    import hr_packet_docs as hpd
    names = {t.id: t.name for t in db.query(DocTemplate).filter(
        DocTemplate.id.in_([i for i in hpd.offer_order({"role_offer_docs": rows}) if i != "jd"] or ["-"])).all()}
    return [{"kind": "jd"} if i == "jd" else {"kind": "doc", "templateId": i, "name": names.get(i, "")}
            for i in hpd.offer_order({"role_offer_docs": rows})]


def _clean_offer_docs(db: Session, rows) -> list:
    """An ordered list a screen sent: the job description once (or a `no_jd`
    row when the role took it off - 12/06/2026), each other document an
    active Documents template, once - ten at most."""
    from models import DocTemplate
    out, seen = [], set()
    rows = [r for r in (rows or []) if isinstance(r, dict)]
    off = not any(r.get("kind") == "jd" for r in rows) and any(r.get("kind") == "no_jd" for r in rows)
    for r in rows:
        if r.get("kind") == "no_jd":
            continue
        if r.get("kind") == "jd":
            if "jd" not in seen:
                seen.add("jd")
                out.append({"kind": "jd"})
            continue
        tid = str(r.get("templateId") or "").strip()
        if not tid or tid in seen:
            continue
        t = db.query(DocTemplate).filter(DocTemplate.id == tid).first()
        if t is None or (t.status or "") != "active":
            raise HTTPException(400, "A document sent with the offer is archived or gone - pick it again.")
        seen.add(tid)
        out.append({"kind": "doc", "templateId": tid})
    if off:
        return [{"kind": "no_jd"}] + out[:10]
    if "jd" not in seen:
        out.insert(0, {"kind": "jd"})
    return out[:11]


def _ser_jd_template(db: Session, tid: str) -> dict:
    """The Documents template the role's job description is (11/04/2026)."""
    if not tid:
        return {}
    from models import DocTemplate
    t = db.query(DocTemplate).filter(DocTemplate.id == tid).first()
    if t is None:
        return {"id": tid, "name": "", "missing": True}
    return {"id": t.id, "name": t.name or "", "publishedVersion": t.published_version or 0,
            "active": (t.status or "") == "active"}


def _clean_jd_template(db: Session, tid: str) -> str:
    """A Documents template - any category (Pranshu, 12/06/2026) - or '' to unlink."""
    tid = (tid or "").strip()
    if not tid:
        return ""
    from models import DocTemplate
    t = db.query(DocTemplate).filter(DocTemplate.id == tid).first()
    if t is None or (t.status or "") != "active":
        raise HTTPException(400, "That template is archived or gone - pick another from Documents > Templates.")
    return t.id


def _ser_jd_file(f) -> dict:
    """What a screen may know of the role's job description file - never the path."""
    f = f if isinstance(f, dict) else {}
    if not f.get("path"):
        return {}
    return {k: f.get(k) for k in ("name", "pages", "size", "uploadedAt", "uploadedBy")}


def jd_pdf_from_upload(name: str, blob: bytes) -> tuple:
    """(pdf bytes, page count) for an uploaded job description: a PDF as it
    is, a Word file through the same exact converter Nexus Sign uses
    (services/docx_convert - never a re-flow). Raises HTTPException."""
    import io
    from routers.esign import _MAX_PDF_BYTES
    low = (name or "").lower()
    if not blob:
        raise HTTPException(400, "That file is empty.")
    if low.endswith(".doc"):
        raise HTTPException(400, 'Old .doc files are not supported - open it in Word, "Save As" .docx or PDF, and upload that.')
    if low.endswith(".docx"):
        import services.docx_convert as docx_convert
        if len(blob) > 40 * 1024 * 1024:
            raise HTTPException(413, "That Word file is too large - save it as PDF in Word and upload the PDF.")
        if not docx_convert.available()["ok"]:
            raise HTTPException(501, "Word files cannot be converted on this server yet - save it as PDF in Word "
                                     "(File - Save As - PDF) and upload the PDF.")
        try:
            blob = docx_convert.convert(blob, name)
        except Exception as e:     # noqa: BLE001 - the converter's own failure, said plainly
            print(f"[jobroles] job description docx conversion failed: {type(e).__name__}: {e}")
            raise HTTPException(502, "That Word file could not be converted - save it as PDF in Word and upload the PDF.")
    elif not low.endswith(".pdf"):
        raise HTTPException(400, "Upload the job description as a PDF or a Word (.docx) file.")
    if len(blob) > _MAX_PDF_BYTES:
        raise HTTPException(413, "Keep the job description under 15 MB.")
    try:
        from pypdf import PdfReader
        reader = PdfReader(io.BytesIO(blob))
        if reader.is_encrypted:
            raise ValueError("encrypted")
        pages = len(reader.pages)
        if pages == 0:
            raise ValueError("no pages")
    except Exception:
        raise HTTPException(400, "This PDF can't be used - it may be damaged or password-protected.")
    return blob, pages


def _role_for_edit(db: Session, user: dict, jr_id: str) -> NexusGroup:
    jr = db.query(NexusGroup).filter(NexusGroup.id == jr_id, NexusGroup.is_job_role == 1).first()  # noqa: E712
    if not jr:
        raise HTTPException(status_code=404, detail="Job role not found")
    _guard_existing_role(user, db, jr)
    return jr


def _has_jd(r: NexusGroup) -> bool:
    return bool((r.job_description or "").strip() or (r.jd_file or {}).get("path") or (r.jd_template_id or ""))


@router.get("/jd-sources")
def jd_sources(user: dict = Depends(require_administrator), db: Session = Depends(get_db)):
    """Roles whose job description can be copied (Pranshu, 11/03/2026: the same
    role in another company): every role the caller can see that has typed
    duties or a file, with its company's name ('' = shared)."""
    scope = company_scope(user, db)
    names = {e.id: e.name for e in db.query(HrEntity).all()}
    out = []
    for r in db.query(NexusGroup).filter(NexusGroup.is_job_role == 1).order_by(NexusGroup.name).all():  # noqa: E712
        cid = (r.company_id or "").strip()
        if (scope is not None and cid and cid not in scope) or not _has_jd(r):
            continue
        f = r.jd_file or {}
        out.append({"id": r.id, "name": r.name, "companyId": cid, "companyName": names.get(cid, "") if cid else "",
                    "file": f.get("name", "") if f.get("path") else "",
                    "hasDuties": bool((r.job_description or "").strip())})
    return out


class JdCopyIn(BaseModel):
    from_role_id: str


@router.post("/{jr_id}/jd-copy")
def copy_jd(jr_id: str, body: JdCopyIn, user: dict = Depends(require_administrator), db: Session = Depends(get_db)):
    """Copy another role's job description - its typed duties AND its file -
    onto this one, replacing what it had. The file is shared by path: a
    stored job description file is never deleted, so removing it from one
    role never takes it from the other."""
    jr = _role_for_edit(db, user, jr_id)
    src = db.query(NexusGroup).filter(NexusGroup.id == body.from_role_id, NexusGroup.is_job_role == 1).first()  # noqa: E712
    scope = company_scope(user, db)
    if src is None or src.id == jr.id or (scope is not None and (src.company_id or "") and src.company_id not in scope):
        raise HTTPException(404, "That role was not found.")
    if not _has_jd(src):
        raise HTTPException(400, f"{src.name} has no job description to copy.")
    f = src.jd_file or {}
    jr.job_description = src.job_description or ""
    jr.jd_file = dict(f) if f.get("path") else {}
    jr.jd_template_id = src.jd_template_id or ""
    jr.offer_docs = list(src.offer_docs or [])
    db.commit()
    return _serialize(jr, db)


@router.post("/{jr_id}/jd-file")
def upload_jd_file(jr_id: str, file: UploadFile = File(...), user: dict = Depends(require_administrator),
                   db: Session = Depends(get_db)):
    """The role's job description as a file (Neil, 11/03/2026): stored as a PDF
    in the private HR documents bucket and sent after the offer letter
    instead of the typed duties. A replaced file is kept - an offer already
    made points at its own copy."""
    import uuid
    from routers.esign import _DOC_BUCKET, _storage_put
    jr = _role_for_edit(db, user, jr_id)
    name = (file.filename or "job-description.pdf").strip()[:160]
    pdf, pages = jd_pdf_from_upload(name, file.file.read())
    path = f"esign/role-jd/{jr.id}/{uuid.uuid4()}.pdf"
    if not _storage_put(_DOC_BUCKET, path, pdf, "application/pdf").is_success:
        raise HTTPException(502, "Could not store the file - try again in a minute.")
    jr.jd_file = {"path": path, "name": name, "pages": pages, "size": len(pdf),
                  "uploadedAt": datetime.now(timezone.utc).isoformat(), "uploadedBy": (user.get("email") or "").lower()}
    jr.jd_template_id = ""                      # a file replaces a linked Documents template
    db.commit()
    return _serialize(jr, db)


@router.delete("/{jr_id}/jd-file")
def remove_jd_file(jr_id: str, user: dict = Depends(require_administrator), db: Session = Depends(get_db)):
    """Back to the typed duties. The stored file stays (offers made with it keep it)."""
    jr = _role_for_edit(db, user, jr_id)
    jr.jd_file = {}
    db.commit()
    return _serialize(jr, db)


@router.get("/{jr_id}/jd-file")
def view_jd_file(jr_id: str, user: dict = Depends(require_administrator), db: Session = Depends(get_db)):
    """The role's job description file, as it will be sent."""
    from routers.esign import _DOC_BUCKET, _storage_fetch
    jr = _role_for_edit(db, user, jr_id)
    f = jr.jd_file or {}
    if not f.get("path"):
        raise HTTPException(404, "This role has no job description file.")
    got = _storage_fetch(_DOC_BUCKET, f["path"])
    if not got.is_success:
        raise HTTPException(502, "Could not open the file - try again in a minute.")
    return Response(content=got.content, media_type="application/pdf",
                    headers={"Content-Disposition": 'inline; filename="job-description.pdf"'})


@router.put("/{jr_id}")
def update_job_role(jr_id: str, body: JobRoleUpdate, user: dict = Depends(require_administrator), db: Session = Depends(get_db)):
    jr = db.query(NexusGroup).filter(NexusGroup.id == jr_id, NexusGroup.is_job_role == 1).first()  # noqa: E712
    if not jr:
        raise HTTPException(status_code=404, detail="Job role not found")
    _guard_existing_role(user, db, jr)
    if body.allowed_modules is not None:
        _guard_owner_only_grants(user, db, body.allowed_modules, before=jr.allowed_modules or "")

    if body.name is not None:
        name = body.name.strip()
        if not name:
            raise HTTPException(status_code=400, detail="Job role name is required")
        jr.name = name
    if body.department is not None:
        jr.department = body.department.strip()
    if body.description is not None:
        jr.description = body.description.strip()
    if body.allowed_modules is not None:
        jr.allowed_modules = _modules_csv(body.allowed_modules)
    if body.monitoring_exempt is not None:
        jr.monitoring_exempt = 1 if body.monitoring_exempt else 0
    if body.bod_exempt is not None:
        jr.bod_exempt = 1 if body.bod_exempt else 0
    if body.time_tracking_exempt is not None:
        jr.time_tracking_exempt = 1 if body.time_tracking_exempt else 0
    if body.default_manager_email is not None:
        jr.default_manager_email = body.default_manager_email.lower().strip()
    if body.job_description is not None:
        jr.job_description = body.job_description.strip()[:20000]
    if body.hiring_docs is not None:
        jr.hiring_docs = _clean_hiring_docs(db, body.hiring_docs)
    if body.offer_docs is not None:
        jr.offer_docs = _clean_offer_docs(db, body.offer_docs)
    if body.jd_template_id is not None:
        # One job description at a time: picking a Documents template lets go of the file.
        jr.jd_template_id = _clean_jd_template(db, body.jd_template_id)
        if jr.jd_template_id:
            jr.jd_file = {}
    if body.teams is not None:
        _apply_teams(jr, body.teams)

    if body.company_id is not None:
        new_company = _clean_company(db, body.company_id)
        old_company = (jr.company_id or "").strip()
        if new_company != old_company:
            # Moving a role between companies moves every holder across the
            # company wall, so it takes what reassigning them would take: the
            # right to grant this role's tier, and both companies in the
            # caller's scope. Nobody is carried into a company they don't
            # belong to - members from elsewhere must come off the role first.
            _guard_can_assign_tier(user, _clean_tier(jr.tier or "employee"))
            _guard_company_in_scope(user, db, old_company)
            _guard_company_in_scope(user, db, new_company)
            members = _member_emails(db, jr.id)
            if new_company:
                outsiders = [e for e in members if _employee_company(db, e) not in (None, "", new_company)]
                if outsiders:
                    n = len(outsiders)
                    raise HTTPException(status_code=400, detail=(
                        f"{n} {'person' if n == 1 else 'people'} in this role "
                        f"{'belongs' if n == 1 else 'belong'} to another company, so it can't move to "
                        f"{_company_name(db, new_company)}. Duplicate it for that company instead."))
            jr.company_id = new_company
            for email in members:
                invalidate_role_cache(email)

    tier_changed = False
    if body.tier is not None:
        new_tier = _clean_tier(body.tier)
        _guard_can_assign_tier(user, new_tier)
        tier_changed = new_tier != (jr.tier or "employee")
        jr.tier = new_tier

    db.flush()

    # Editing a job-role template is a live reference: if the tier changed, every
    # current holder's tier moves with it (module edits already propagate because
    # access reads the group's allowed_modules live).
    if tier_changed:
        for email in _member_emails(db, jr.id):
            row = db.query(NexusRole).filter(NexusRole.email == email).first()
            if row:
                # A per-person tier override (tier_pinned) is deliberately kept: the
                # admin promoted/demoted this individual apart from the role, so the
                # role's tier change does not re-stamp them.
                if getattr(row, "tier_pinned", False):
                    continue
                row.role = jr.tier
            else:
                db.add(NexusRole(email=email, role=jr.tier, assigned_by=user["email"]))
            invalidate_role_cache(email)

    db.commit()
    return _serialize(jr, db)


@router.delete("/{jr_id}")
def delete_job_role(jr_id: str, user: dict = Depends(require_administrator), db: Session = Depends(get_db)):
    jr = db.query(NexusGroup).filter(NexusGroup.id == jr_id, NexusGroup.is_job_role == 1).first()  # noqa: E712
    if not jr:
        raise HTTPException(status_code=404, detail="Job role not found")
    _guard_existing_role(user, db, jr)
    members = _member_emails(db, jr_id)
    if members:
        raise HTTPException(status_code=409, detail=f"Reassign {len(members)} people off this job role before deleting it")
    db.delete(jr)
    db.commit()
    return {"deleted": jr_id}


def _guard_role_grants(db: Session, user: dict, jr: NexusGroup, hr_path: bool) -> None:
    """A job role carries its Access Group grants, so assigning one hands
    them over - the same rules as adding someone to a group (groups.py
    _guard_holds_owner_only / _require_super_for_flagged): a role flagged to
    see every company, or carrying a Super-only grant (Personal Financial
    Statements...), is a Super Administrator's to give. A People editor below
    Administrator (hr_path) gives only grants they hold themselves, at no
    higher a level - a promotion never opens more than the person moving
    them could open."""
    if getattr(jr, "is_global_admin", 0) and int(user.get("level", 0) or 0) < ROLE_LEVEL["owner"]:
        raise HTTPException(status_code=403, detail="Only a Super Administrator can assign a role that sees every company.")
    grants = _parse_modules(jr.allowed_modules or "")
    if auth.owner_only_grants_in(grants) and not auth.is_global_admin(user, db):
        raise HTTPException(status_code=403, detail="Only a Super Administrator can assign a role with this access.")
    if hr_path and user["level"] < ROLE_LEVEL["administrator"]:
        for g in grants:
            if auth._module_level(user["email"], g["id"], db) < _MODULE_LEVEL_RANK.get(g["level"], 1):
                raise HTTPException(status_code=403, detail=(
                    "This role opens access you do not have yourself - an Administrator or a Super Administrator assigns it."))


def check_can_assign(db: Session, user: dict, jr: NexusGroup, email: str, hr_path: bool = False) -> str:
    """The checks a role assignment must pass FOR THIS ACTOR (tier ceiling,
    admin protection, company walls). Returns a warning ('' if none). Split
    out so an HR promotion checks them when HR sends the letter and applies
    the role when it is signed (hr_life_events.py).

    hr_path: promotions are HR's job (Neil, Oct 8), and HR is not always an
    IT/Global Admin - People editors may move someone between roles up to
    the Manager tier. Administrator/owner tiers stay an admin's decision."""
    tier = _clean_tier(jr.tier or "employee")
    # Nobody hands themselves a role - it is their access (12/09/2026; a
    # People editor or an Administrator with no role could self-assign).
    if (email or "").strip().lower() == (user.get("email") or "").strip().lower():
        raise HTTPException(status_code=403, detail="Someone else in HR, an Administrator or a Super Administrator changes your own role.")
    _guard_role_grants(db, user, jr, hr_path)
    # The company wall (Neil, 11/02/2026): a walled caller assigns only to
    # people inside their companies (or with no company), and only their
    # companies' roles or the shared ones - anything else is 404.
    scope = company_scope(user, db)
    if scope is not None:
        if not auth.person_in_scope(email, scope, db):
            raise HTTPException(status_code=404, detail="Not found")
        if not auth.company_ok(jr.company_id or "", scope, shared_when_blank=True):
            raise HTTPException(status_code=404, detail="Job role not found")
    if hr_path and user["level"] < ROLE_LEVEL["administrator"]:
        if ROLE_LEVEL.get(tier, 1) >= ROLE_LEVEL["administrator"]:
            raise HTTPException(status_code=403, detail="Only an Administrator or Super Administrator can move someone into an administrator role.")
    else:
        _guard_can_assign_tier(user, tier)
    # A non-owner cannot reassign someone who is already an admin/owner.
    if user["role"] != "owner" and ROLE_LEVEL.get(_get_role(email, db), 1) >= ROLE_LEVEL["administrator"]:
        raise HTTPException(status_code=403, detail="Only a Super Administrator can change another admin's access")

    # Company roles stay inside their company. Holding one places the person in
    # that company's wall (auth.company_scope), so handing it to someone from
    # another company would quietly open that company to them - refuse it.
    # Someone with no company on record is allowed (people are often set up
    # before their People record is complete), but the caller is told, since
    # the role is now what places them.
    role_company = (jr.company_id or "").strip()
    if role_company:
        person_company = _employee_company(db, email)
        if person_company and person_company != role_company:
            raise HTTPException(status_code=400, detail=(
                f"This role belongs to {_company_name(db, role_company)} and this person works for "
                f"{_company_name(db, person_company)}. Pick one of their company's roles or a shared role."))
        if not person_company:
            return (f"This person has no company on their People record. Holding this role "
                    f"places them in {_company_name(db, role_company)}.")
    return ""


def apply_job_role(db: Session, jr: NexusGroup, email: str, by: str) -> str:
    """Make `jr` the person's one job role: membership, title, default
    manager, tier. Not committed; the caller has run check_can_assign."""
    tier = _clean_tier(jr.tier or "employee")
    now = _ts()
    # single primary: drop membership in every OTHER job-role group
    other_ids = [g.id for g in db.query(NexusGroup.id).filter(
        NexusGroup.is_job_role == 1, NexusGroup.id != jr.id).all()]  # noqa: E712
    if other_ids:
        db.query(NexusGroupMember).filter(
            NexusGroupMember.email == email,
            NexusGroupMember.group_id.in_(other_ids),
        ).delete(synchronize_session=False)

    if not db.query(NexusGroupMember).filter(
        NexusGroupMember.group_id == jr.id, NexusGroupMember.email == email).first():
        db.add(NexusGroupMember(group_id=jr.id, email=email, added_by=by, added_at=now))

    emp = db.query(NexusEmployee).filter(NexusEmployee.work_email == email).first()
    # The job role IS the person's title now (Visesh, Jul 28): the card header
    # showed a stale M365-imported title ("Construction Associate") while the
    # role said "Marketing Lead". Overwrite deliberately - the M365 sync only
    # backfills an EMPTY job_title, so this assignment survives future syncs;
    # "Push to M365" carries it back to Entra when wanted.
    # Tiers (Neil, 11/02/2026): an Administrator- or Super Administrator-tier
    # role is an ACCESS role, not a job - its name ("Super Administrators")
    # never goes under anyone's name, so their own title stays.
    if emp and (jr.name or "").strip() and ROLE_LEVEL.get(tier, 1) < ROLE_LEVEL["administrator"]:
        emp.job_title = jr.name.strip()

    # Role's default manager/approver: copy onto the person's card ONLY if they
    # have no manager yet - per-person Manager stays the source of truth, so an
    # existing (deliberate) assignment is never clobbered by a role change.
    default_mgr = (getattr(jr, "default_manager_email", "") or "").strip()
    if default_mgr and default_mgr != email:
        if emp and not (emp.manager_email or "").strip():
            emp.manager_email = default_mgr

    row = db.query(NexusRole).filter(NexusRole.email == email).first()
    if row:
        # (Re)assigning a job role means "follow this role's tier" - clear any prior
        # per-person override so future role-tier edits track again.
        row.role = tier
        row.assigned_by = by
        row.tier_pinned = False
    else:
        db.add(NexusRole(email=email, role=tier, assigned_by=by))
    invalidate_role_cache(email)
    return tier


@router.post("/{jr_id}/assign")
def assign_job_role(jr_id: str, body: AssignBody, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Set a person's primary job role: enforce single-membership across job-role
    groups, add them to this one, and set their tier from the role."""
    jr = db.query(NexusGroup).filter(NexusGroup.id == jr_id, NexusGroup.is_job_role == 1).first()  # noqa: E712
    if not jr:
        raise HTTPException(status_code=404, detail="Job role not found")

    email = body.email.lower().strip()
    if not email:
        raise HTTPException(status_code=400, detail="Email is required")
    # Swapping an employee's role is HR's, IT's or a Global Admin's, with a
    # reason, and is logged (Neil, Oct 22 - role_change.change_now does all
    # three, and runs check_can_assign on the HR path, so an HR editor below
    # IT Admin may swap here as in People). A first role, re-applying the same
    # role (reset to the role's tier) and external users are unchanged.
    from hr_life_events import current_job_role
    cur = current_job_role(db, email)
    emp = db.query(NexusEmployee).filter(NexusEmployee.work_email == email).first()
    if cur and cur.id != jr.id and emp and (emp.identity_type or "internal") == "internal":
        import role_change as rc
        if not rc.can_change_roles(db, user):
            raise HTTPException(status_code=403, detail="Only HR, an Administrator or a Super Administrator can change someone's role.")
        try:
            jr, warning = rc.change_now(db, user, emp, jr.id, body.reason)
        except rc.RoleChangeError as e:
            db.rollback()
            raise HTTPException(status_code=e.status, detail=str(e))
        db.commit()
        return {"assigned": email, "job_role": jr.name, "tier": _clean_tier(jr.tier or "employee"),
                "company_id": (jr.company_id or "").strip(), "warning": warning}
    warning = check_can_assign(db, user, jr, email)
    tier = apply_job_role(db, jr, email, user["email"])
    db.commit()
    return {"assigned": email, "job_role": jr.name, "tier": tier,
            "company_id": (jr.company_id or "").strip(), "warning": warning}


@router.post("/{jr_id}/unassign")
def unassign_job_role(jr_id: str, body: AssignBody, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Remove a person from a job role. Since a job role is their single primary
    role, this also resets their tier to employee (a lingering tier would keep
    them over-privileged). Their additive groups are untouched."""
    jr = db.query(NexusGroup).filter(NexusGroup.id == jr_id, NexusGroup.is_job_role == 1).first()  # noqa: E712
    if not jr:
        raise HTTPException(status_code=404, detail="Job role not found")
    email = body.email.lower().strip()
    _guard_can_assign_tier(user, _clean_tier(jr.tier or "employee"))
    auth.assert_person_in_scope(email, user, db)
    if user["role"] != "owner" and ROLE_LEVEL.get(_get_role(email, db), 1) >= ROLE_LEVEL["administrator"]:
        raise HTTPException(status_code=403, detail="Only a Super Administrator can change another admin's access")
    # Taking a role away is a role change too - same reason and log as a swap
    # (Neil, Oct 22), so the Role tab history shows it.
    reason = (body.reason or "").strip()[:1000]
    if not reason:
        raise HTTPException(status_code=400, detail="Add the reason - it is kept in their role history.")

    removed = db.query(NexusGroupMember).filter(
        NexusGroupMember.group_id == jr_id, NexusGroupMember.email == email).delete(synchronize_session=False)
    if not removed:
        # Not their role (a stale screen, or two people at once): nothing to
        # take away - never drop the tier of a role they still hold
        # (People review, 11/11/2026).
        db.rollback()
        raise HTTPException(status_code=409, detail="They no longer hold this job role - refresh to see their current role.")
    row = db.query(NexusRole).filter(NexusRole.email == email).first()
    if row:
        row.role = "employee"
        row.assigned_by = user["email"]
    emp = db.query(NexusEmployee).filter(func.lower(NexusEmployee.work_email) == email).first()
    if removed:
        db.add(AuditLog(timestamp=datetime.now(timezone.utc).isoformat(), user_email=user["email"].lower(), user_role=str(user.get("role") or ""),
                        action="Changed role", resource_type="employee" if emp else "user",
                        resource_id=emp.id if emp else email,
                        details=json.dumps({"employee": email, "from": (emp.job_title if emp else "") or jr.name,
                                            "to": "No role", "reason": reason, "via": "access"})[:4000]))
    invalidate_role_cache(email)
    db.commit()
    return {"unassigned": email}


@router.post("/{jr_id}/apply-manager")
def apply_role_manager(jr_id: str, body: ApplyManagerBody,
                       user: dict = Depends(require_administrator), db: Session = Depends(get_db)):
    """Bulk backfill: set `manager_email` (the timesheet approver) on EVERY current
    member of this job role - the "ten people in one click" path. Overwrites
    existing managers by design (that's what a backfill is for); individual cards
    can still be changed afterwards, per-person Manager remains the truth."""
    jr = db.query(NexusGroup).filter(NexusGroup.id == jr_id, NexusGroup.is_job_role == 1).first()  # noqa: E712
    if not jr:
        raise HTTPException(status_code=404, detail="Job role not found")
    if not auth.company_ok(jr.company_id or "", company_scope(user, db), shared_when_blank=True):
        raise HTTPException(status_code=404, detail="Job role not found")
    mgr = (body.manager_email or "").lower().strip()
    if not mgr:
        raise HTTPException(status_code=400, detail="Manager email is required")
    if not db.query(NexusEmployee).filter(NexusEmployee.work_email == mgr).first():
        raise HTTPException(status_code=400, detail="That manager isn't in the People directory")
    auth.assert_person_in_scope(mgr, user, db)
    scope = company_scope(user, db)
    changed = 0
    for email in _member_emails(db, jr_id):
        if not auth.person_in_scope(email, scope, db):
            continue    # a holder from another company is not this caller's to change
        if email == mgr:
            continue    # a person can't be their own approver
        emp = db.query(NexusEmployee).filter(NexusEmployee.work_email == email).first()
        if emp and (emp.manager_email or "").lower().strip() != mgr:
            emp.manager_email = mgr
            changed += 1
    db.commit()
    return {"roleId": jr_id, "manager": mgr, "updated": changed}


@router.get("/effective/{email}")
def effective_access(email: str, user: dict = Depends(require_administrator), db: Session = Depends(get_db)):
    """Resolve a person's effective access for the on-card Access tab: their tier,
    primary job role, additional groups, and the winning per-module level with
    provenance (via the job role vs. added manually via a group)."""
    email = email.lower().strip()
    auth.assert_person_in_scope(email, user, db)
    groups = (
        db.query(NexusGroup)
        .join(NexusGroupMember, NexusGroupMember.group_id == NexusGroup.id)
        .filter(NexusGroupMember.email == email)
        .all()
    )
    job_role = None
    extra_groups = []
    modules: dict[str, dict] = {}
    for g in groups:
        is_role = bool(g.is_job_role)
        if is_role:
            job_role = {"id": g.id, "name": g.name, "tier": (g.tier or "employee"),
                        "description": g.description or "", "company_id": g.company_id or ""}
        else:
            extra_groups.append({"id": g.id, "name": g.name})
        for grant in _parse_modules(g.allowed_modules or ""):
            rank = _MODULE_LEVEL_RANK.get(grant["level"], 1)
            cur = modules.get(grant["id"])
            if not cur or rank > cur["rank"]:
                modules[grant["id"]] = {"level": grant["level"], "rank": rank, "source": g.name, "via_role": is_role}

    resolved = [
        {"module": mid, "level": m["level"], "source": m["source"], "manual": not m["via_role"]}
        for mid, m in sorted(modules.items())
    ]
    role_row = db.query(NexusRole).filter(NexusRole.email == email).first()
    return {
        "email": email,
        "tier": _get_role(email, db),
        # True when this person's tier was set directly (a per-person override) and
        # so won't be re-stamped by a job-role tier edit. Drives the card's control.
        "tier_pinned": bool(getattr(role_row, "tier_pinned", False)) if role_row else False,
        "job_role": job_role,
        "extra_groups": extra_groups,
        "modules": resolved,
    }
