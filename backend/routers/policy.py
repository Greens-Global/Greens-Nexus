"""Company-policy & monitoring acknowledgment shown at sign-in.

A standing, portal-wide gate (distinct from the per-day clock-in MonitoringConsent):
the first time a person signs in - and again whenever the policy VERSION changes -
they must accept the company policies + employee-monitoring disclosure before the
app loads. The acceptance is recorded (who/when/version/ip/ua) so it's provable.

Editable since Sep 26, 2026 (Settings > Global Settings > Branding & Policies >
Sign-In Policy). The title, text and version live in NexusSetting key
"signin_policy_config":

    {"published": {"title", "body", "version", "publishedAt", "publishedBy"},
     "draft":     {"title", "body", "savedAt", "savedBy"} | null}

With no row saved, the published policy is DEFAULT_POLICY below. Until
11/02/2026 that was word for word the text PolicyGate.jsx used to hardcode, at
version 2026-07-21. The legal compliance pass (11/02/2026) added a notice at
collection (what is collected, why, how long, not sold, the Privacy Policy
link) and a location section to the default text WITHOUT changing the version
(Neil, 11/02/2026: "Update text, no re-accept") - nobody is asked to accept
again; people on the default simply read the fuller text. A saved policy is never
overwritten: when it lacks a REQUIRED_SECTIONS heading, GET /policy/config
says `outOfDate` and the Settings panel offers the new default as a draft for
the administrator to review and publish. Saving a draft never touches the
version; only Publish New Version does, and that re-prompts everyone at their
next sign-in.

The body is plain text with a tiny markdown subset ("## " headings, "- "
bullets, blank-line paragraphs). The frontend renders it as React text nodes,
never as HTML, so nothing typed here can inject markup.
"""
import csv
import io
import json
import uuid
from datetime import datetime, timezone
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import Response
from pydantic import BaseModel
from sqlalchemy.orm import Session

from database import get_db
from auth import get_current_user, require_administrator
import models
import scoped_settings
import settings_walls
from models import PolicyAcknowledgment

router = APIRouter(prefix="/policy", tags=["policy"],
                   dependencies=[Depends(get_current_user)])

SETTINGS_KEY = "signin_policy_config"
TITLE_MAX = 200
BODY_MAX = 20_000

# The default's version: the one everyone accepted before the policy became
# editable. The legal pass's added sections (notice at collection, location)
# keep it on purpose - Neil, 11/02/2026: "Update text, no re-accept". Do not
# bump it for a text change without his say.
POLICY_VERSION = "2026-07-21"

# Headings a sign-in policy must carry (the legal compliance pass). A saved
# policy without one is reported Out of Date to administrators - never
# rewritten. Matched case-insensitively against its "## " lines.
REQUIRED_SECTIONS = ("Employee monitoring", "Location", "Notice at collection")

DEFAULT_POLICY = {
    "title": "Company Policies & Monitoring",
    "body": (
        "## Acceptable use\n"
        "Nexus and the devices you use to access it are company property, provided for work. "
        "Use them in line with your organization’s policies. Do not share your access or use "
        "the portal for anything unlawful.\n\n"
        "## Employee monitoring (please read)\n"
        "On company-managed devices, while you are clocked in, Nexus may capture periodic "
        "screenshots of your work screen(s), record which applications and window titles are "
        "active, record the name of the website open in your browser (the site's name only - never "
        "the page, a search or what is on it), measure your overall activity level, and note idle "
        "stretches when there is no keyboard or mouse activity for a while; a manager may also open "
        "a live view of the screen during that time. This is to verify worked time and "
        "support performance review. Idle stretches never change your recorded hours. It does NOT "
        "capture your keystrokes, and it stops when you "
        "clock out. Capture never runs on a personal device unless you explicitly share your screen.\n\n"
        "## Location\n"
        "When a punch screen asks for your location, your device's position is recorded with the punch "
        "and checked against the work site's area (a punch outside it is flagged, never blocked). "
        "Continuous location is collected only through the field app, only after you consent in it, and "
        "only while you are clocked in.\n\n"
        "## Notice at collection\n"
        "Nexus collects personal information about you: identifiers and account details, employment and "
        "HR records, pay, tax and bank details, time records, location, work monitoring, sign-in and "
        "device records, and what you create or upload. It is used to run your employment and the "
        "organization's operations, to pay you, for security, and to keep the records the law requires. "
        "It is kept as long as the law and your organization's records schedule require, and it is not "
        "sold or shared for advertising. The Privacy Policy lists every category, purpose, retention "
        "period and service provider, explains the AI features (off unless your organization turns "
        "them on), and says how to use your privacy rights.\n\n"
        "## How the data is used\n"
        "Monitoring data is visible to your manager and HR for time-verification, performance, and "
        "payroll purposes, and is retained per company policy. It is not sold or shared outside the "
        "company.\n\n"
        "## Your acknowledgment\n"
        "By accepting, you confirm you have read and understood these policies and the monitoring "
        "described above, and you agree to comply while using Nexus on company devices. You can "
        "review the policies you have accepted at any time from your profile."
    ),
    "version": POLICY_VERSION,
    "publishedAt": "",
    "publishedBy": "",
}


# ── config ────────────────────────────────────────────────────────────────

def _load(db: Session) -> dict:
    row = db.query(models.NexusSetting).filter(models.NexusSetting.key == SETTINGS_KEY).first()
    return _parsed(scoped_settings._loads(row.value) if row else {})


def _parsed(raw: dict) -> dict:
    pub = raw.get("published") if isinstance(raw.get("published"), dict) else {}
    published = {**DEFAULT_POLICY, **{k: v for k, v in pub.items() if k in DEFAULT_POLICY and v}}
    draft = raw.get("draft") if isinstance(raw.get("draft"), dict) else None
    return {"published": published, "draft": draft}


def missing_sections(body: str) -> list:
    """The REQUIRED_SECTIONS headings a policy body lacks."""
    heads = [ln[3:].strip().lower() for ln in (body or "").splitlines() if ln.startswith("## ")]
    return [r for r in REQUIRED_SECTIONS if not any(h.startswith(r.lower()) for h in heads)]


def out_of_date(cfg: dict) -> dict | None:
    """A SAVED published policy missing a required section -> what to tell
    the administrator; None when it is complete or the default is in use."""
    pub = cfg["published"]
    if not pub.get("publishedAt"):
        return None   # the default text, always complete
    missing = missing_sections(pub.get("body", ""))
    if not missing:
        return None
    return {"missing": missing, "defaultVersion": POLICY_VERSION}


def get_config(db: Session) -> dict:
    """Cached like every other NexusSetting-backed config: /policy/status is
    called on every app load by every person."""
    import cache
    return cache.settings_config.get_or_load(SETTINGS_KEY, lambda: _load(db))


def current_version(db: Session) -> str:
    return get_config(db)["published"]["version"]


def _save(db: Session, user: dict, change) -> dict:
    """Store `change(what is stored now)` under the row lock: a draft saved
    while another person publishes keeps what they published."""
    return scoped_settings.merge_save(db, SETTINGS_KEY, lambda stored: {**_parsed(stored), **change(_parsed(stored))},
                                      user["email"])


def _next_version(current: str, today: str) -> str:
    """Date-based: '2026-09-26', then '2026-09-26.2', '.3' for further
    publishes the same day, so every publish is a new version."""
    if current == today or current.startswith(today + "."):
        n = 1
        if "." in current:
            try:
                n = int(current.rsplit(".", 1)[1])
            except ValueError:
                n = 1
        return f"{today}.{n + 1}"
    return today


class PolicyTextIn(BaseModel):
    title: str = ""
    body: str = ""


def _clean_text(body: PolicyTextIn) -> tuple[str, str]:
    title = (body.title or "").strip()
    text = (body.body or "").replace("\r\n", "\n").strip()
    if not title:
        raise HTTPException(400, "The policy needs a title")
    if not text:
        raise HTTPException(400, "The policy text cannot be empty")
    if len(title) > TITLE_MAX:
        raise HTTPException(400, f"Title must be {TITLE_MAX} characters or fewer")
    if len(text) > BODY_MAX:
        raise HTTPException(400, f"Policy text must be {BODY_MAX} characters or fewer")
    return title, text


def _audit(db: Session, user: dict, action: str, details: dict) -> None:
    db.add(models.AuditLog(timestamp=datetime.now(timezone.utc).isoformat(), user_email=user["email"],
                           user_role=user.get("role", ""), action=action, resource_type="policy",
                           resource_id=SETTINGS_KEY, details=json.dumps(details)))


# ── everyone ──────────────────────────────────────────────────────────────

@router.get("/status")
def policy_status(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Has the current user accepted the CURRENT policy version? Also carries
    the text itself, so the sign-in gate needs one request, not two."""
    pub = get_config(db)["published"]
    row = (db.query(PolicyAcknowledgment)
           .filter(PolicyAcknowledgment.email == user["email"].lower(),
                   PolicyAcknowledgment.version == pub["version"])
           .first())
    import crisis_support
    return {"version": pub["version"],
            "title": pub["title"],
            "body": pub["body"],
            "accepted": row is not None,
            "acceptedAt": row.accepted_at if row else "",
            # The person's country (US / IN / ''), for the crisis support
            # card's resource list (crisis_support.py). Carried on this call,
            # which every app load makes anyway, so showing the card never
            # needs a request of its own - nothing on the server can tell a
            # card was shown.
            "country": crisis_support.country_of(db, user["email"])}


class AcceptIn(BaseModel):
    version: Optional[str] = None


@router.post("/accept")
def policy_accept(request: Request, body: Optional[AcceptIn] = None,
                  user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Record acceptance of the current policy version (idempotent per
    person+version). The gate sends the version it showed; if a new one was
    published in between, 409 so the person reads the new text first - an
    acceptance must always be of the words that were on screen."""
    version = current_version(db)
    if body is not None and body.version and body.version != version:
        raise HTTPException(409, "The policy was just updated. Please review the new version.")
    email = user["email"].lower()
    existing = (db.query(PolicyAcknowledgment)
                .filter(PolicyAcknowledgment.email == email,
                        PolicyAcknowledgment.version == version)
                .first())
    if existing:
        return {"ok": True, "acceptedAt": existing.accepted_at}
    now = datetime.now(timezone.utc).isoformat()
    db.add(PolicyAcknowledgment(
        id=str(uuid.uuid4()), email=email, version=version, accepted_at=now,
        ip=(request.client.host if request.client else "")[:64],
        user_agent=request.headers.get("user-agent", "")[:300]))
    db.commit()
    return {"ok": True, "acceptedAt": now}


@router.get("/acknowledgments")
def my_acknowledgments(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The caller's own acceptance history - lets them keep a copy of what they signed."""
    rows = (db.query(PolicyAcknowledgment)
            .filter(PolicyAcknowledgment.email == user["email"].lower())
            .order_by(PolicyAcknowledgment.accepted_at.desc()).all())
    return [{"version": r.version, "acceptedAt": r.accepted_at} for r in rows]


# ── administrators read, a Super Administrator writes (Settings > Branding & Policies > Sign-In Policy) ─────

@router.get("/config")
def admin_get_config(user: dict = Depends(require_administrator), db: Session = Depends(get_db)):
    return _admin_config(db, user, get_config(db))


def _admin_config(db: Session, user: dict, cfg: dict) -> dict:
    """What the panel shows - the same after a save as on load. Every write is
    a Super Administrator's (Neil, 01/01/2027): every company accepts this one
    policy. Other Administrators read it (`canEdit` false)."""
    # outOfDate / default: the Settings panel's "Out of Date" notice and its
    # "Start a Draft From the New Default" (the saved text is never touched).
    return {"published": cfg["published"], "draft": cfg["draft"], "outOfDate": out_of_date(cfg),
            "default": {"title": DEFAULT_POLICY["title"], "body": DEFAULT_POLICY["body"],
                        "version": POLICY_VERSION},
            # Shown to administrators only: the default text is a draft for counsel review.
            "counselReview": True, "canEdit": settings_walls.is_super_admin(db, user)}


@router.put("/draft")
def admin_save_draft(body: PolicyTextIn, user: dict = Depends(require_administrator),
                     db: Session = Depends(get_db)):
    """Save work in progress. The published text and version do not change,
    so nobody is re-prompted."""
    import cache
    settings_walls.require_super_admin_for_org(db, user, "Changing the sign-in policy")
    title, text = _clean_text(body)
    draft = {"title": title, "body": text,
             "savedAt": datetime.now(timezone.utc).isoformat(), "savedBy": user["email"]}
    cfg = _save(db, user, lambda _stored: {"draft": draft})
    db.commit()
    cache.settings_config.invalidate()
    return _admin_config(db, user, cfg)


@router.delete("/draft")
def admin_discard_draft(user: dict = Depends(require_administrator), db: Session = Depends(get_db)):
    import cache
    settings_walls.require_super_admin_for_org(db, user, "Changing the sign-in policy")
    cfg = _save(db, user, lambda _stored: {"draft": None})
    db.commit()
    cache.settings_config.invalidate()
    return _admin_config(db, user, cfg)


@router.post("/publish")
def admin_publish(body: PolicyTextIn, user: dict = Depends(require_administrator),
                  db: Session = Depends(get_db)):
    """Make this text the policy everyone must accept. Sets a new version, so
    everyone (including people who accepted the old one) is asked again at
    their next sign-in. Clears the draft."""
    import cache
    settings_walls.require_super_admin_for_org(db, user, "Publishing the sign-in policy")
    title, text = _clean_text(body)
    now = datetime.now(timezone.utc)
    was = {}

    def publish(stored: dict) -> dict:
        was["version"] = stored["published"]["version"]
        return {"draft": None, "published": {
            "title": title, "body": text, "version": _next_version(was["version"], now.date().isoformat()),
            "publishedAt": now.isoformat(), "publishedBy": user["email"]}}
    cfg = _save(db, user, publish)
    old, version = was["version"], cfg["published"]["version"]
    _audit(db, user, f"Published sign-in policy version {version}",
           {"previousVersion": old, "version": version, "title": title})
    db.commit()
    cache.settings_config.invalidate()
    return _admin_config(db, user, cfg)


def _report(db: Session, scope=None) -> dict:
    """Active internal employees vs acceptances of the CURRENT version. With
    `scope` (a company_scope() set - an Administrator, Neil 11/02/2026)
    only those companies' people and the people with no company; None =
    everyone."""
    import auth
    version = current_version(db)
    emps = (db.query(models.NexusEmployee)
            .filter(models.NexusEmployee.status == "active",
                    models.NexusEmployee.work_email != "")
            .all())
    people = {}
    for e in emps:
        if (e.identity_type or "internal") != "internal" or (e.deleted_at or ""):
            continue
        if not auth.company_ok(e.company or "", scope, shared_when_blank=True):
            continue   # people with no company are shared - every Administrator follows them up
        email = (e.work_email or "").strip().lower()
        if email:
            people[email] = e
    accepted = {}
    if people:
        for r in (db.query(PolicyAcknowledgment)
                  .filter(PolicyAcknowledgment.version == version).all()):
            if r.email in people:
                accepted[r.email] = r.accepted_at
    entity_names = {h.id: h.name for h in db.query(models.HrEntity).all()}

    def person(email, e):
        name = (e.display_name or f"{e.first_name or ''} {e.last_name or ''}").strip() or email
        return {"name": name, "email": email, "department": e.department or "",
                "company": entity_names.get(e.company or "", "")}

    pending = sorted((person(em, e) for em, e in people.items() if em not in accepted),
                     key=lambda p: p["name"].lower())
    # Newest acceptance first - the question is usually "who just did it".
    done = sorted(({**person(em, people[em]), "acceptedAt": at} for em, at in accepted.items()),
                  key=lambda p: p["acceptedAt"] or "", reverse=True)
    return {"version": version, "total": len(people), "accepted": len(accepted),
            "pending": pending, "acceptedPeople": done}


@router.get("/report")
def admin_report(user: dict = Depends(require_administrator), db: Session = Depends(get_db)):
    import auth
    return _report(db, auth.company_scope(user, db))


def _us_datetime_utc(iso: str) -> str:
    """ISO timestamp -> '09/26/2026 5:04 PM' in UTC (the column header says so)."""
    try:
        d = datetime.fromisoformat((iso or "").replace("Z", "+00:00")).astimezone(timezone.utc)
    except ValueError:
        return iso or ""
    return f"{d:%m/%d/%Y} {d.hour % 12 or 12}:{d:%M} {'AM' if d.hour < 12 else 'PM'}"


@router.get("/report.csv")
def admin_report_csv(status: str = "not_accepted", user: dict = Depends(require_administrator),
                     db: Session = Depends(get_db)):
    """One list of the report, for follow-up: ?status=not_accepted (the
    default, what this export always returned) or ?status=accepted."""
    if status not in ("accepted", "not_accepted"):
        raise HTTPException(400, "status must be accepted or not_accepted")
    import auth
    rep = _report(db, auth.company_scope(user, db))
    buf = io.StringIO()
    w = csv.writer(buf)
    if status == "accepted":
        w.writerow(["Name", "Email", "Department", "Company", "Policy Version", "Accepted (UTC)"])
        for p in rep["acceptedPeople"]:
            w.writerow([p["name"], p["email"], p["department"], p["company"], rep["version"],
                        _us_datetime_utc(p["acceptedAt"])])
    else:
        w.writerow(["Name", "Email", "Department", "Company", "Policy Version"])
        for p in rep["pending"]:
            w.writerow([p["name"], p["email"], p["department"], p["company"], rep["version"]])
    name = "policy-accepted.csv" if status == "accepted" else "policy-not-accepted.csv"
    return Response(buf.getvalue(), media_type="text/csv",
                    headers={"Content-Disposition": f'attachment; filename="{name}"'})
