"""The Employee Handbook in the Knowledge Base (Pranshu, 12/31/2026).

ONE fixed policy page, `PAGE_ID`, with rules of its own:

  Read      California employees, those who sign in as guests included
            (employee_handbook.sees), and the people who edit it. Never the
            whole company, and never a manager because they are a manager.
  Edit      HR editors and administrators whose People access covers every
            company (routers/hr_handbook._can_edit), and Super Administrators.
  Approve   any Super Administrator, their own change included (Pranshu,
            12/31/2026) - unlike other pages, which need a second person.
  Print     HR, the principals and Super Administrators (Neil, 12/31/2026).
            Everyone else reads it on the screen.
  Change    always a revision: staff read the old text until it is approved.
            Save = a minor revision, nobody is asked. Save and Get
            Acknowledged = a major one: once approved, everyone the handbook
            is for gets a bell (the yellow bar) and an email, and signs again.

The wording is never in this repository: HR loads it once from a file
(POST /kb/handbook) and edits it in Nexus from then on.

The Egnyte folder in Workday > My Documents (employee_handbook.py) stays as it
is beside this page.
"""
from __future__ import annotations

import json
from html import escape

from fastapi import HTTPException
from sqlalchemy import func
from sqlalchemy.orm import Session

import employee_handbook
import kb_core
import models
import request_memo

PAGE_ID = "kb_employee_handbook"
SIGN_BELL = "kb_sign_required"
SUPER_LEVEL = 5
DUE_DAYS = 14
FOR = "California"                               # the subtitle: one handbook for the State, whatever the company
AUDIENCE_TEXT = "California employees"
OWNER_NAME = "Human Resources"
_LOG_BELL, _LOG_EMAIL = "handbook_bell", "handbook_email"


def is_handbook(d) -> bool:
    return getattr(d, "id", "") == PAGE_ID


def _email(user: dict) -> str:
    return (user.get("email") or "").strip().lower()


# ----------------------------------------------------------------- who

def is_editor(user: dict, db: Session) -> bool:
    from routers.hr_handbook import _can_edit
    return user.get("level", 0) >= SUPER_LEVEL or _can_edit(db, user)


def must_sign(db: Session, email: str) -> bool:
    """Is this person one of the employees the handbook is for?"""
    email = (email or "").strip().lower()
    if not email:
        return False

    def load() -> bool:
        emp = (db.query(models.NexusEmployee)
               .filter(func.lower(models.NexusEmployee.work_email) == email, models.NexusEmployee.deleted_at == "",
                       models.NexusEmployee.status.in_(("onboarding", "active"))).first())
        return employee_handbook.sees(db, emp)
    return request_memo.get(db, f"kb.handbook_applies:{email}", load)


def signers(db: Session) -> set[str]:
    """Everyone the handbook is for: who is asked, and who the list names."""
    def load() -> frozenset:
        import work_state
        E = models.NexusEmployee   # not kb_audience._active_people: that one leaves guests out
        people = db.query(E).filter(E.status.in_(("onboarding", "active")), E.deleted_at == "", E.work_email != "").all()
        ctx = work_state.preload(db, [p.work_email for p in people])
        return frozenset((p.work_email or "").strip().lower() for p in people if employee_handbook.sees(db, p, ctx))
    return set(request_memo.get(db, "kb.handbook_signers", load))


def may_read(user: dict, db: Session) -> bool:
    if user.get("acting_as") and user.get("real_email"):   # Act As never opens it to someone who may not read it as themselves
        if not may_read({"email": user["real_email"], "level": user.get("real_level", 0)}, db):
            return False
    return must_sign(db, _email(user)) or is_editor(user, db)


def may_print(user: dict, db: Session) -> bool:
    """HR (their own People grant, not an Administrator's tier), the principals
    and Super Administrators - and under Act As, only what both may do."""
    if user.get("acting_as") and user.get("real_email"):
        if not may_print({"email": user["real_email"], "level": user.get("real_level", 0)}, db):
            return False
    if not may_read(user, db):
        return False
    import performance
    from auth import _MODULE_LEVEL_RANK, _module_level
    me = _email(user)
    return (user.get("level", 0) >= SUPER_LEVEL or performance.principal(db, me)
            or (is_editor(user, db) and _module_level(me, "hr", db) >= _MODULE_LEVEL_RANK["editor"]))


def refuse_acting(d, user: dict) -> None:
    """Under Act As the change or its approval would carry the other person's name."""
    if is_handbook(d) and user.get("acting_as"):
        raise HTTPException(403, "The Employee Handbook is changed and approved as yourself. End Act As first.")


def may_approve(user: dict) -> tuple[bool, str]:
    if user.get("level", 0) < SUPER_LEVEL:
        return False, "Only a Super Administrator can approve the Employee Handbook."
    return True, ""


def approvers(db: Session) -> list[str]:
    rows = db.query(models.NexusRole.email).filter(models.NexusRole.role == "owner").all()
    return sorted({(e or "").strip().lower() for (e,) in rows} - {""})


def keepers(db: Session) -> list[str]:
    """Who hears that a reader reported a problem or a review is due: whoever
    sent the version that is live while they still edit it, else the Super
    Administrators. Never the managers an ordinary page falls back to."""
    from auth import _role_for
    R = models.KbRevision
    last = db.query(R.author_email).filter(R.doc_id == PAGE_ID, R.status == "merged").order_by(R.decided_at.desc()).first()
    who = (last[0] or "").strip().lower() if last else ""
    if who and is_editor({"email": who, "level": _role_for(who, db)[1]}, db):
        return [who]
    return approvers(db)


def refuse_direct_change(d) -> None:
    """The handbook has one way to change: a revision a Super Administrator approves."""
    if is_handbook(d):
        raise HTTPException(409, "The Employee Handbook changes through its own editor: edit it, then Save or Save and Get Acknowledged.")


# ----------------------------------------------------------------- history

def history(db: Session) -> list[dict]:
    """Every published version, the newest first, with what it changed.
    shortcut: reads every version's text on each call, fine for a few a year."""
    import kb_blocks
    import kb_handbook_changes as kc
    V = models.KbPageVersion
    out, before = [], None
    for v in db.query(V).filter(V.doc_id == PAGE_ID).order_by(V.major, V.minor, V.published_at).all():
        blocks = kb_blocks.loads(v.blocks)
        rows = []
        if before is not None:
            rows = kc.heading_changes(before[0].title, v.title, before[0].summary, v.summary) + kc.changes(before[1], blocks)
        out.append({"id": v.id, "version": v.version, "published_at": v.published_at, "change_note": v.change_note or "",
                    "author_email": v.author_email or "", "approved_by": v.approved_by or "", "signed_again": v.change_kind == "major",
                    "first": before is None, "changes": rows})
        before = (v, blocks)
    return out[::-1]


# ----------------------------------------------------------------- load

def shelve(db: Session, d: models.KbDocument) -> None:
    """Into HR's collection, whatever the department is called there. One filed already stays put."""
    if d.collection_id:
        return
    C = models.KbCollection
    names = {"human resources"} | {k.lower() for k, abbr in kb_core.DEPT_ABBR.items() if abbr == "HR"}
    shelf = (db.query(C).filter(func.lower(C.department).in_(sorted(names)), C.active.is_(True)).order_by(C.parent_id, C.sort_order).first())
    if shelf:
        d.collection_id, d.departments = shelf.id, shelf.department


def load_page(db: Session, *, title: str, summary: str, blocks: dict) -> models.KbDocument:
    """The page from HR's file, as a draft nobody but its editors sees. A
    handbook that was never published may be loaded again."""
    d = db.get(models.KbDocument, PAGE_ID)
    if d is not None and d.status != "draft":
        raise HTTPException(409, "The Employee Handbook is already in Nexus. Edit it there.")
    if d is None:
        d = models.KbDocument(id=PAGE_ID, doc_type="SOP", page_type="policy", status="draft", version="0.1", major=0, minor=1,
                              owner_email="", owner_name=OWNER_NAME, require_ack=False, signing="in_page",
                              audience=json.dumps({"everyone": False, "due_days": DUE_DAYS}, separators=(",", ":")),
                              collection_id="", departments="Human Resources",
                              review_every_months=12, created_at=kb_core.now())
        db.add(d)
    shelve(db, d)
    d.title, d.summary = title, summary
    d.migrated_at = kb_core.now()   # never one of the old pages kb_migrate rebuilds
    kb_core.set_content(d, blocks)
    d.updated_at = kb_core.now()
    return d


# ----------------------------------------------------------------- ask

def ask(db: Session) -> int:
    """One bell and one email to everyone who has not signed the current
    handbook, once per major version. Runs when a new one is approved and again
    every day (kb_daily), so an email that failed is retried and a new
    California hire is asked too. Commits per person."""
    d = db.get(models.KbDocument, PAGE_ID)
    if d is None or not d.require_ack or not kb_core.is_live(d):
        return 0
    ref = f"{PAGE_ID}:{d.major or 0}"
    done = {(k, r) for k, r in db.query(models.KbReminderLog.kind, models.KbReminderLog.recipient)
            .filter(models.KbReminderLog.ref_id == ref).all()}
    waiting = [e for e in sorted(signers(db)) if (_LOG_BELL, e) not in done or (_LOG_EMAIL, e) not in done]
    asked = 0
    for email in waiting:
        if kb_core.signature_for(db, d, email):
            continue
        due = _due(db, d, email)
        if (_LOG_BELL, email) not in done:
            kb_core.notify(db, recipient=email, ntype=SIGN_BELL, title="Please Sign the Employee Handbook",
                           body=f"There is a new {d.title}. Please read it and sign it by {_us(due)}.",
                           ref_id=d.id, item_name=d.title, sub=f"page:{d.id}", priority=1)
            _mark(db, _LOG_BELL, ref, email)
            db.commit()
        if (_LOG_EMAIL, email) not in done and _send_email(db, d, email, due):
            _mark(db, _LOG_EMAIL, ref, email)
            db.commit()
        asked += 1
    return asked


def ask_in_background() -> None:
    """After the approval's own response: the emails take a second each."""
    from database import SessionLocal
    db = SessionLocal()
    try:
        print(f"[handbook] asked {ask(db)}")
    except Exception as e:  # noqa: BLE001 - the daily pass asks whoever is left
        db.rollback()
        print(f"[handbook] asking failed: {type(e).__name__}: {e}")
    finally:
        db.close()


def asked_on(db: Session, d: models.KbDocument) -> str:
    """The day this major version went out. A small Save after it never moves
    anyone's due date."""
    def load() -> str:
        V = models.KbPageVersion
        row = db.query(V.published_at).filter(V.doc_id == d.id, V.major == (d.major or 0)).order_by(V.minor).first()
        return (row[0] or "")[:10] if row else ""
    return request_memo.get(db, f"kb.handbook_asked:{d.major}", load)


def _due(db: Session, d: models.KbDocument, email: str) -> str:
    emp = db.query(models.NexusEmployee).filter(func.lower(models.NexusEmployee.work_email) == email).first()
    return kb_core.signature_due(db, d, emp)


def _mark(db: Session, kind: str, ref: str, email: str) -> None:
    import kb_daily
    kb_daily._mark(db, kind, ref, email)


def _us(iso: str) -> str:
    import kb_daily
    return kb_daily._us(iso)


def _send_email(db: Session, d: models.KbDocument, to: str, due: str) -> bool:
    import graph_mail
    sender = (graph_mail.DEFAULT_FROM_EMAIL or "").strip()
    if not sender:
        return False
    try:
        graph_mail.send_mail(from_email=sender, to=[to], cc=[], subject="Please Sign the Employee Handbook", html=email_html(db, d, to, due))
        return True
    except Exception as e:  # noqa: BLE001 - not marked as sent, so tomorrow's pass tries again
        print(f"[handbook] email failed: {type(e).__name__}: {e}")
        return False


def email_html(db: Session, d: models.KbDocument, to: str, due: str) -> str:
    import email_theme
    from app_url import app_url
    th = email_theme.current()
    font = "Inter, -apple-system, Segoe UI, Roboto, Helvetica, Arial, sans-serif"
    link = escape(f"{app_url()}/sop/page:{d.id}")
    return (
        f'<div style="background:#ffffff;padding:24px 12px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" '
        f'style="max-width:600px;margin:0 auto"><tr><td style="padding:0 0 22px">{th.logo_block(email_theme.logo_for(db, "", to))}</td></tr>'
        f'<tr><td style="font-family:{font};font-size:22px;line-height:1.3;font-weight:700;color:#111827">Please sign the Employee Handbook</td></tr>'
        f'<tr><td style="padding:12px 0 0;font-family:{font};font-size:15px;line-height:1.6;color:#1f2937">'
        f'There is a new {escape(d.title or "Employee Handbook")}. Please read it, then sign it by <b>{escape(_us(due))}</b>. '
        f'There is one place to sign, at the end.</td></tr>'
        f'<tr><td style="padding:22px 0 26px"><a href="{link}" style="display:inline-block;background:{th.color("#166534")};color:#ffffff;'
        f'text-decoration:none;font-family:{font};font-size:14px;font-weight:600;padding:11px 20px;border-radius:8px">Read and Sign</a></td></tr>'
        f'<tr><td>{th.footer_lines("#6b7280")}</td></tr></table></div>')
