"""The training certificate: the one drawing of it, who may open it, and its
place in Egnyte (Neil, 01/01/2027: "certificates of completion should be
stored in the appropriate employees/contractors folder on Egnyte and
accessible by HR and their managers later if required").

A certificate is filed in the PERSON'S folder - Employees or Contractors, and
#Inactive for someone who left, wherever `egnyte_wiring` keeps theirs - in its
"Training and Certificates" subfolder, like every other paper about them
(hire_documents.py, timesheet_filing.py). Filing is a step of its own: passing
a course never waits on Egnyte. A try that fails comes again after
RETRY_AFTER_MIN and then once a day for GIVE_UP_DAYS; HR gets ONE bell when the quick tries
run out. Only production files - the dev site shares the real Egnyte. The
certificate itself is always in Nexus and can be drawn again at any time.

`filing_status`: '' not tried yet (every certificate issued before this too),
'failed' waiting for its next try, 'filed'. One imported from the old system
(`legacy`) and a revoked one are never filed.
"""
from __future__ import annotations

import io
from datetime import datetime, timedelta, timezone

from sqlalchemy.orm import Session

import job_switch
import kb_core
import models

FOLDER = "Training and Certificates"
RETRY_AFTER_MIN = (1, 10, 60)
DAILY_MIN = 24 * 60
GIVE_UP_DAYS = 60
PATIENCE_S = 45


# ── what it says ─────────────────────────────────────────────────────────────

def issued_day(db: Session, x: models.KbCertificate) -> str:
    """The day it was earned where the person was (YYYY-MM-DD): a course passed
    at 11:33 PM in California was dated the next day, which is UTC's."""
    raw = x.issued_at or ""
    if "T" not in raw:
        return raw[:10]   # a day kept as a day (an imported certificate)
    try:
        at = datetime.fromisoformat(raw)
    except ValueError:
        return raw[:10]
    return kb_core.day_in(kb_core.zone_for(db, x.user_email), at if at.tzinfo else at.replace(tzinfo=timezone.utc))


def us(iso: str) -> str:
    p = (iso or "")[:10].split("-")
    return f"{p[1]}/{p[2]}/{p[0]}" if len(p) == 3 else (iso or "")


def out(db: Session, x: models.KbCertificate) -> dict:
    return {"id": x.id, "serial": x.serial, "issued_on": issued_day(db, x), "course_id": x.course_id, "course_code": x.course_code, "course_title": x.course_title,
            "course_major": x.course_major, "user_email": x.user_email, "user_name": x.user_name or kb_core.person_name(db, x.user_email), "score": x.score,
            "issued_at": x.issued_at, "expires_at": x.expires_at, "expired": bool(x.expires_at and x.expires_at < kb_core.today_for(db, x.user_email)),
            "revoked": bool(x.revoked_at), "legacy": bool(x.legacy)}


def _fonts(text: str) -> tuple[str, str]:
    """(regular, bold): Helvetica, or DejaVu for a name it has no letters for."""
    try:
        text.encode("cp1252")
        return "Helvetica", "Helvetica-Bold"
    except UnicodeEncodeError:
        from routers.contractor_invoices import _FONT_DIR
        import os
        from reportlab.pdfbase import pdfmetrics
        from reportlab.pdfbase.ttfonts import TTFont
        for name, f in (("DejaVu", "DejaVuSans.ttf"), ("DejaVu-Bold", "DejaVuSans-Bold.ttf")):
            if name not in pdfmetrics.getRegisteredFontNames():
                pdfmetrics.registerFont(TTFont(name, os.path.join(_FONT_DIR, f)))
        return "DejaVu", "DejaVu-Bold"


def pdf(c: dict) -> bytes:
    """The certificate on a Letter page, from `out`. The screen draws the same
    page at the same places (frontend kb/training/Certificate.jsx)."""
    import math
    from reportlab.lib import colors
    from reportlab.lib.pagesizes import landscape, letter
    from reportlab.pdfbase.pdfmetrics import stringWidth
    from reportlab.pdfgen import canvas
    buf = io.BytesIO()
    W, H = landscape(letter)
    cv = canvas.Canvas(buf, pagesize=(W, H))
    cv.setTitle(f"Certificate {c['serial']}")
    green, ink, dim, line = (colors.HexColor(h) for h in ("#1e7b4e", "#0f172a", "#64748b", "#cbd5e1"))
    regular, bold = _fonts(f"{c['user_name']}{c['course_title']}")
    mid = W / 2

    def say(y, size, text, color=dim, font=regular, wide=640):
        while size > 8 and stringWidth(text, font, size) > wide:   # a long name or title gets smaller, never cut off
            size -= 1
        cv.setFillColor(color)
        cv.setFont(font, size)
        cv.drawCentredString(mid, H - y, text)

    cv.setStrokeColor(green)
    cv.setLineWidth(2)
    cv.rect(28, 28, W - 56, H - 56)
    cv.setStrokeColor(line)
    cv.setLineWidth(1)
    cv.rect(36, 36, W - 72, H - 72)
    say(92, 16, "Greens Global", green, bold)
    say(146, 34, "Certificate of Completion", ink, bold)
    say(186, 14, "This certifies that")
    say(232, 30, c["user_name"], ink, bold)
    cv.line(226, H - 248, 566, H - 248)
    say(276, 14, "completed the course")
    say(314, 22, c["course_title"], ink, bold)
    say(344, 14, f"Completed {us(c['issued_on'])}" + (f" with a score of {c['score']}%" if c["score"] else ""), colors.HexColor("#334155"))
    if c["expires_at"]:
        say(364, 12, f"Valid through {us(c['expires_at'])}")
    # the seal
    cv.saveState()
    cv.translate(mid, H - 436)
    cv.setFillColor(colors.HexColor("#a8cf45"))
    for s in (-1, 1):
        p = cv.beginPath()
        pts = [(22 * s, -26), (34 * s, -78), (17 * s, -68), (6 * s, -82), (-2 * s, -34)]
        p.moveTo(*pts[0])
        for pt in pts[1:]:
            p.lineTo(*pt)
        p.close()
        cv.drawPath(p, stroke=0, fill=1)
    cv.setFillColor(green)
    for i in range(18):
        cv.circle(38 * math.cos(i * math.pi / 9), 38 * math.sin(i * math.pi / 9), 8, stroke=0, fill=1)
    cv.circle(0, 0, 40, stroke=0, fill=1)
    cv.setStrokeColor(colors.white)
    cv.setLineWidth(1.5)
    cv.circle(0, 0, 32, stroke=1, fill=0)
    cv.setLineWidth(6)
    cv.setLineCap(1)
    cv.setLineJoin(1)
    p = cv.beginPath()
    p.moveTo(-15, -1)
    p.lineTo(-4, -12)
    p.lineTo(16, 11)
    cv.drawPath(p, stroke=1, fill=0)
    cv.restoreState()
    say(554, 11, f"Serial {c['serial']}. Check any certificate in Nexus under Training, Certificate Check.")
    cv.showPage()
    cv.save()
    return buf.getvalue()


# ── who may see someone's training ───────────────────────────────────────────

def may_see(db: Session, user: dict, email: str) -> bool:
    """Their own; HR for the person; anyone in their line of managers; an
    Administrator inside their companies."""
    import hr_access
    import kb_access
    me, email = (user.get("email") or "").lower(), (email or "").lower()
    if not me or not email or user.get("external"):
        return bool(me) and me == email
    if me == email or hr_access.is_hr_for(db, user, email):
        return True
    if user.get("level", 0) >= 4 and kb_access.in_scope(db, email, kb_access.scope(user, db)):
        return True
    at = email
    for _ in range(6):
        at = kb_access.manager_of(db, at)
        if not at or at == email:
            return False
        if at == me:
            return True
    return False


# ── Egnyte ───────────────────────────────────────────────────────────────────

def _now() -> datetime:
    return datetime.now(timezone.utc)


def file_name(c: dict) -> str:
    """"AI Fundamentals - Claude - Jane Doe - 01-02-2027.pdf"; the serial keeps a
    renewal passed the same day from replacing the first."""
    from hr_life_events import _safe_name
    return f"{_safe_name(f'''{c['course_title']} - {c['user_name']} - {us(c['issued_on']).replace('/', '-')} - {c['serial']}''', 180)}.pdf"


def file_one(db: Session, x: models.KbCertificate) -> bool:
    """One try. Never raises; the caller commits."""
    import egnyte_wiring
    from services import egnyte as svc
    emp = None
    try:
        emp = (db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email == x.user_email)
               .order_by(models.NexusEmployee.deleted_at, models.NexusEmployee.created_at.desc()).first())
        if emp is None:
            raise ValueError("They have no record in People, so there is no folder to file it in.")
        with svc.patient(PATIENCE_S):
            folder = egnyte_wiring.person_subfolder(egnyte_wiring.provision_person_folder(emp, db), FOLDER)
            c = out(db, x)
            path = f"{folder}/{file_name(c)}"
            svc.upload_file(path, pdf(c))
        x.filing_status, x.filing_path, x.filing_error, x.filing_next_at = "filed", path, "", ""
        return True
    except Exception as e:   # noqa: BLE001 - Egnyte busy, or nowhere to file it: kept and tried again
        x.filing_attempts = (x.filing_attempts or 0) + 1
        x.filing_status, x.filing_error = "failed", (str(e) or type(e).__name__)[:300]
        n = x.filing_attempts
        wait = RETRY_AFTER_MIN[n - 1] if n <= len(RETRY_AFTER_MIN) else DAILY_MIN
        x.filing_next_at = (_now() + timedelta(minutes=wait)).isoformat() if n <= len(RETRY_AFTER_MIN) + GIVE_UP_DAYS else "never"
        if n == len(RETRY_AFTER_MIN) + 1 and emp is not None:
            db.commit()   # _tell_hr reads on a session of its own
            egnyte_wiring._tell_hr(emp.id, "Training Certificate Not Filed",
                                   f"{{name}} finished {x.course_title}, but the certificate could not be filed in Egnyte: {x.filing_error} "
                                   "It is safe in Nexus, on their Performance tab under Training, and Nexus keeps trying every day.")
        return False


def process_filing(limit: int = 5) -> int:
    """The filing pass (hr_life_events.life_events_loop), in a worker thread."""
    if job_switch.off("kb_certificate_filing"):
        return 0
    import timesheet_filing
    from database import SessionLocal
    from services import egnyte as svc
    if not timesheet_filing._production() or not svc.configured():
        return 0
    X = models.KbCertificate
    db = SessionLocal()
    done = 0
    try:
        now = _now().isoformat()
        ids = [r[0] for r in db.query(X.id).filter(X.filing_status != "filed", X.filing_next_at <= now, X.revoked_at == "", X.legacy.is_(False))
               .order_by(X.filing_next_at, X.issued_at).limit(limit).all()]
        for cid in ids:
            x = db.query(X).filter(X.id == cid, X.filing_status != "filed").with_for_update(skip_locked=True).first()
            if x is not None:
                done += file_one(db, x)
                db.commit()
        return done
    finally:
        db.close()
