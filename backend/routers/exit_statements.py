"""People > Offboarding (Exits until 12/28/2026): who is leaving, what is left
for each, and the final pay figures. The rules and the PDF are exit_statement.py.

    GET  /exit-statements                         offboardings in my People scope
    GET  /exit-statements/{employee_id}           the live figures + the saved PDF
    POST /exit-statements/{employee_id}/generate  HR: Save As PDF (optional) - freezes, prints, keeps, files
    POST /exit-statements/{employee_id}/egnyte    HR: Retry the Egnyte copy of the PDF
    POST /exit-statements/{employee_id}/close     HR: Finish Now - for one that will not finish by itself
    POST /exit-statements/{employee_id}/reopen    HR: one finished by hand, back where it was
    POST /exit-statements/{employee_id}/mailbox-handover          HR: the shared mailbox handover is done
    POST /exit-statements/{employee_id}/items/{kind}/{row}/{outcome}  HR: Received / Lost (Return Pending)

People access (the hr grant, within hr_scope) opens the list and the
statement; money (rates, amounts) only with the hr_comp grant or as an owner
(routers/hr._has_comp), and only those people save the PDF, finish by hand
and reopen - and nobody does it for their own. A manager (Neil, 11/14/2026) sees the exits of their own direct
reports and the people they back up - the tracker and the checklist only,
never pay, the settlement, the package's contents or HR's notes - checked
per person on every read.
"""
import uuid

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy.orm import Session

import exit_statement as xs
from auth import get_current_user, hr_team_limited
from database import get_db
from models import ExitStatement, HrChecklist, HrDocument, HrLifeEvent, NexusEmployee
from routers.hr import _assert_scope, _has_comp, hr_scope, require_hr_write

router = APIRouter(prefix="/exit-statements", tags=["Exit Statements"])


def _not_team(user: dict) -> None:
    if hr_team_limited(user):
        raise HTTPException(403, "Only HR can change an offboarding - your team view shows where it stands")


def _employee(db: Session, user: dict, eid: str) -> NexusEmployee:
    emp = db.query(NexusEmployee).filter(NexusEmployee.id == eid).first()
    if emp is None:
        raise HTTPException(404, "Employee not found")
    _assert_scope(emp, hr_scope(user, db))
    return emp


def _build(db: Session, user: dict, emp: NexusEmployee, money: bool) -> dict:
    try:
        return xs.build(db, user, emp, money)
    except ValueError as e:
        raise HTTPException(404, str(e))


def _row(db: Session, emp: NexusEmployee, last_day: str, lock: bool = False):
    q = (db.query(ExitStatement).filter(ExitStatement.employee_id == emp.id, ExitStatement.last_day == last_day)
         .order_by(ExitStatement.created_at.desc()))
    return (q.with_for_update() if lock else q).first()


def _need_comp(db: Session, user: dict) -> None:
    if not _has_comp(user, db):
        raise HTTPException(403, "The statement carries pay - Pay & Benefits access is needed")


def _not_own(user: dict, emp: NexusEmployee, what: str) -> str:
    me = (user.get("email") or "").lower()
    if me and me == (emp.work_email or "").lower():
        raise HTTPException(403, f"Your own offboarding is {what} by someone else.")
    return me


def _hr_reader(user: dict, db: Session) -> bool:
    """HR's view of Exits: the People grant (or an Administrator), outside
    the manager tier's team view."""
    from auth import _LEVELS, _module_level
    if hr_team_limited(user):
        return False
    return user.get("level", 0) >= _LEVELS["administrator"] or _module_level(user["email"], "hr", db) >= 1


def _may_edit(user: dict, db: Session) -> bool:
    """What require_hr_write lets through - the screen shows no button that would be refused."""
    try:
        require_hr_write(user=user, db=db)
        return True
    except HTTPException:
        return False


def _my_people(db: Session, user: dict) -> set:
    """A manager's own view (Neil, 11/14/2026): their DIRECT reports and the
    people they are Backup Manager for - nobody further down."""
    from sqlalchemy import func
    import backup_manager
    me = (user.get("email") or "").strip().lower()
    if not me:
        return set()
    direct = {(r[0] or "").strip().lower() for r in db.query(NexusEmployee.work_email)
              .filter(func.lower(NexusEmployee.manager_email) == me).all()}
    return (direct | backup_manager.backed_up_by(db, me)) - {"", me}


@router.get("")
def list_exits(include_closed: bool = False, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    if _hr_reader(user, db):
        money = _has_comp(user, db)
        return {"exits": xs.exits_in_progress(db, hr_scope(user, db), include_closed, money=money),
                "canSeeMoney": money, "canEdit": _may_edit(user, db), "managerView": False, "today": xs._today()}
    # A manager sees the exits of their own people - the tracker only, never
    # pay, the settlement or the package's contents.
    mine = _my_people(db, user)
    if not mine:
        raise HTTPException(403, "Offboarding is HR's - you have no direct reports leaving")
    return {"exits": xs.exits_in_progress(db, None, include_closed, money=False, only_emails=mine),
            "canSeeMoney": False, "canEdit": False, "managerView": True, "today": xs._today()}


def _tracker_row(db: Session, emp: NexusEmployee, money: bool) -> dict:
    em = (emp.work_email or "").strip().lower()
    rows = xs.exits_in_progress(db, None, True, money=money, only_emails={em}) if em else []
    return next((r for r in rows if r["employeeId"] == emp.id), None) or {}


@router.get("/{eid}")
def get_statement(eid: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    if not _hr_reader(user, db):
        # A manager's own people only - checked here per person, never
        # trusted from the list: the tracker and the checklist, nothing more.
        emp = db.query(NexusEmployee).filter(NexusEmployee.id == eid).first()
        if emp is None or (emp.work_email or "").strip().lower() not in _my_people(db, user):
            raise HTTPException(404, "Not found")
        tracker = _tracker_row(db, emp, False)
        if not tracker:
            raise HTTPException(404, "No exit in progress for this person.")
        return {"statement": None, "tracker": tracker, "checklist": xs._checklist(db, emp, (user.get("email") or "").lower()),
                "review": None, "canSeeMoney": False, "managerView": True}
    emp = _employee(db, user, eid)
    money = _has_comp(user, db)
    st = _build(db, user, emp, money)
    # The fingerprint is always of the full figures, so a stale review shows
    # to everyone, money or not.
    fp = xs.fingerprint(st if money else _build(db, user, emp, True))
    return {"statement": st, "tracker": _tracker_row(db, emp, money), "checklist": xs._checklist(db, emp, (user.get("email") or "").lower(), hr=True),
            "review": xs.ser_row(db, _row(db, emp, st["lastDay"]), fp, money),
            # What is on the screen: Save As PDF sends it back, so nobody saves figures they did not see.
            "figures": fp if money else "",
            "canSeeMoney": money, "canEdit": _may_edit(user, db), "managerView": False}


class NoteIn(BaseModel):
    note: str = ""


def _file(db: Session, row: ExitStatement, emp: NexusEmployee, blob: bytes, name: str, me: str) -> None:
    """Filed only once the Egnyte copy is in (11/14/2026). Egnyte not
    connected = the copy in Nexus is the filing."""
    from services import egnyte as svc
    try:
        configured = svc.configured()
    except Exception:  # noqa: BLE001
        configured = False
    if not configured:
        row.status = "filed"
        return
    ok, got = xs.file_to_egnyte(db, row, emp, blob, name)
    if ok:
        row.status = "filed"
        xs.log(row, me, "egnyte_filed", got)
    else:
        row.status = "reviewed"
        xs.log(row, me, "egnyte_failed", got)


class FiguresIn(BaseModel):
    figures: str = ""       # the fingerprint of the figures on the screen


@router.post("/{eid}/generate")
def generate(eid: str, body: FiguresIn | None = None, user: dict = Depends(require_hr_write),
             db: Session = Depends(get_db)):
    """Save As PDF (one press since 12/28/2026; it was Mark Reviewed, then
    Generate): the figures on the screen are frozen under the name of whoever
    pressed it and printed on the company letterhead, kept in the person's HR
    documents (kind 'settlement', comp-gated) and copied to their Egnyte
    folder. One document per statement: saving again replaces the PDF in the
    SAME document and writes over the same Egnyte file - never a second copy."""
    from routers.esign import _DOC_BUCKET, _storage_put
    _not_team(user)
    _need_comp(db, user)
    emp = _employee(db, user, eid)
    me = _not_own(user, emp, "saved")
    live = _build(db, user, emp, True)
    fp = xs.fingerprint(live)
    if body is not None and body.figures and body.figures != fp:
        raise HTTPException(409, "The figures changed while you were looking at them - check them again, then save")
    row = _row(db, emp, live["lastDay"], lock=True)
    if row is None:
        row = xs.new_row(emp, live)
        db.add(row)
    if row.status == "closed":
        raise HTTPException(409, "This offboarding was finished by hand - Reopen it first")
    row.status, row.snapshot, row.fingerprint = "reviewed", live, fp
    row.reviewed_by, row.reviewed_at = me, xs._now()
    from routers.reimbursements import _name as name_of
    blob = xs.render_pdf(db, row.snapshot or live, name_of(db, row.reviewed_by), row.reviewed_at)
    doc = db.query(HrDocument).filter(HrDocument.id == row.document_id).first() if row.document_id else None
    name = doc.file_name if doc is not None else xs.file_name(row.snapshot or live)
    path = (doc.storage_path if doc is not None else "") or row.pdf_path or f"{emp.id}/settlement-{uuid.uuid4()}.pdf"
    put = _storage_put(_DOC_BUCKET, path, blob, "application/pdf", upsert=True)
    if not put.is_success:
        raise HTTPException(502, "The PDF could not be stored - try again")
    if doc is None:
        doc = HrDocument(id=str(uuid.uuid4()), employee_id=emp.id, kind="settlement", file_name=name,
                         storage_path=path, size_bytes=len(blob), uploaded_by=me, created_at=xs._now())
        db.add(doc)
    else:
        doc.size_bytes, doc.uploaded_by = len(blob), me
    row.document_id, row.pdf_path = doc.id, path
    row.generated_by, row.generated_at = me, xs._now()
    xs.log(row, me, "generated", name)
    _file(db, row, emp, blob, name, me)
    db.commit()
    return {"review": xs.ser_row(db, row, row.fingerprint, True), "documentId": doc.id, "fileName": name}


@router.post("/{eid}/egnyte")
def retry_egnyte(eid: str, user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    """Retry: the PDF already kept in Nexus goes to Egnyte (same file)."""
    from routers.esign import _DOC_BUCKET, _storage_fetch
    _not_team(user)
    _need_comp(db, user)
    emp = _employee(db, user, eid)
    me = _not_own(user, emp, "filed")
    st = _build(db, user, emp, False)
    row = _row(db, emp, st["lastDay"], lock=True)
    doc = db.query(HrDocument).filter(HrDocument.id == row.document_id).first() if row and row.document_id else None
    if row is None or doc is None or row.status == "closed":
        raise HTTPException(409, "Save the PDF first")
    got = _storage_fetch(_DOC_BUCKET, doc.storage_path)
    if not got.is_success:
        raise HTTPException(502, "The PDF could not be read from storage - save it again")
    _file(db, row, emp, got.content, doc.file_name, me)
    db.commit()
    out = xs.ser_row(db, row, row.fingerprint, True)
    if row.status != "filed":
        raise HTTPException(502, f"Still not copied to Egnyte: {out['egnyteError'] or 'try again later'}")
    return out


@router.post("/{eid}/close")
def close(eid: str, body: NoteIn, user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    """Finish Now: an offboarding that will not finish by itself. A note says
    why while anything is still open; the steps left are nobody's any more, so
    the checklist is canceled the way HR cancels one (its open tasks to the
    Recycle Bin, the steps really done kept). Pay & Benefits holders only,
    never their own."""
    import hr_checklists as hc
    from routers.task_util import fire_task_event
    _not_team(user)
    _need_comp(db, user)
    emp = _employee(db, user, eid)
    me = _not_own(user, emp, "finished")
    st = _build(db, user, emp, False)
    if st["stage"] != "Left":
        raise HTTPException(409, f"{emp.first_name or 'They'} still work here - an offboarding finishes after the last day")
    row = _row(db, emp, st["lastDay"], lock=True)
    if row is not None and row.status == "closed":
        raise HTTPException(409, "Already finished")
    stand = _tracker_row(db, emp, False)
    note = (body.note or "").strip()[:500]
    if (not stand or stand["steps"]["left"] or stand["facts"]) and len(note) < 3:
        raise HTTPException(400, "Something is still open - add a note saying why this is finished")
    if row is None:
        row = xs.new_row(emp, st)
        db.add(row)
    before = row.status
    row.status, row.closed_by, row.closed_at = "closed", me, xs._now()
    cl = xs.offboarding_list(db, emp)
    took = cl.id if cl is not None and cl.status == "open" else ""
    if took:
        hc.cancel_list(db, cl, emp, by=me)
    xs.log(row, me, "closed", note, before=before, checklistId=took)
    db.commit()
    if took:
        fire_task_event("", "bulk")           # open task lists drop them now
    return xs.ser_row(db, row, row.fingerprint, True)


@router.post("/{eid}/reopen")
def reopen(eid: str, body: NoteIn, user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    """Reopen one finished by hand: the record goes back to the status it had,
    and the checklist Finish Now canceled comes back with its tasks."""
    import hr_checklists as hc
    from routers.task_util import fire_task_event
    _not_team(user)
    _need_comp(db, user)
    emp = _employee(db, user, eid)
    me = _not_own(user, emp, "reopened")
    st = _build(db, user, emp, False)
    row = _row(db, emp, st["lastDay"], lock=True)
    if row is None or row.status != "closed":
        raise HTTPException(409, "This offboarding was not finished by hand")
    last = next((h for h in reversed(row.history or []) if h.get("action") == "closed"), {})
    back = last.get("before") or ("filed" if row.document_id and row.egnyte_path else
                                  "reviewed" if row.fingerprint else "open")
    if back not in ("open", "reviewed", "filed"):
        back = "open"
    row.status, row.closed_by, row.closed_at = back, "", ""
    new_tasks, cl = [], None
    if last.get("checklistId"):
        hc.one_at_a_time(db, emp.id)
        cl = (db.query(HrChecklist).filter(HrChecklist.id == last["checklistId"], HrChecklist.employee_id == emp.id,
                                           HrChecklist.status == "cancelled").first())
        if cl is not None and hc.open_checklist(db, emp.id, "offboarding") is None:
            cl.status, cl.closed_at = "open", ""
            hc.unbin_tasks(db, cl)
            new_tasks = hc.sync_tasks(db, cl, emp, by=me)
            hc.email_tasks_after_commit(db, new_tasks, me)
    xs.log(row, me, "reopened", (body.note or "").strip()[:500])
    db.commit()
    if cl is not None:
        fire_task_event("", "bulk")
    return xs.ser_row(db, row, row.fingerprint, True)


class HandoverIn(BaseModel):
    done: bool = True


@router.post("/{eid}/mailbox-handover")
def mailbox_handover(eid: str, body: HandoverIn, user: dict = Depends(require_hr_write),
                     db: Session = Depends(get_db)):
    """Mailbox Handover Pending (Neil, 11/14/2026): their mailbox is kept as
    a shared mailbox - the Exchange steps are done by hand in the admin
    center, and HR ticks them done here. Kept on the separation event."""
    _not_team(user)
    emp = _employee(db, user, eid)
    ex = xs.exit_of(db, emp)
    ev = (db.query(HrLifeEvent).filter(HrLifeEvent.id == ex["eventId"]).with_for_update().first()
          if ex and ex.get("eventId") else None)
    if ev is None or ((ev.inputs or {}).get("offboarding") or {}).get("mailboxAction") != "share":
        raise HTTPException(409, "Their mailbox is not being kept as a shared mailbox")
    me = (user.get("email") or "").lower()
    import routers.hr as hr
    if body.done and emp.m365_id and (ev.inputs["offboarding"].get("releaseWhenShared")) and hr._entra_writes_enabled():
        try:
            purpose = hr._graph_mailbox_purpose(hr._graph_token(), emp.m365_id)
        except Exception:   # noqa: BLE001 - no answer: the tick is kept, the hourly pass asks again before releasing
            purpose = "unknown"
        if purpose == "user":
            raise HTTPException(409, hr.STILL_A_USER)
    ev.inputs = {**(ev.inputs or {}), "mailbox_handover_done": bool(body.done),
                 "mailbox_handover_by": me if body.done else "", "mailbox_handover_at": xs._now() if body.done else ""}
    db.flush()
    xs.record(db, emp, me, "mailbox_handover_done" if body.done else "mailbox_handover_reopened",
              "Shared mailbox handover done" if body.done else "Shared mailbox handover marked not done")
    # The checklist's own mailbox step is the same job: ticked once, here (12/28/2026).
    xs.tick_step(db, emp, xs.MAILBOX_STEP, bool(body.done), me)
    db.commit()
    if body.done:
        try:
            hr.finish_shared_mailbox(db, ev)
            db.commit()
        except Exception as e:   # noqa: BLE001 - the hourly pass tries again
            db.rollback()
            print(f"[exit] shared mailbox not finished for {emp.id}: {e}")
    return {"mailboxHandover": xs.mailbox_handover(ev, xs.steps_of(db, xs.offboarding_list(db, emp)))}


class ItemOutcomeIn(BaseModel):
    photo_url:  str = ""
    photo_name: str = ""
    note:       str = ""


@router.post("/{eid}/items/{kind}/{row_id}/{outcome}")
def item_outcome(eid: str, kind: str, row_id: str, outcome: str, body: ItemOutcomeIn,
                 user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    """Received / Lost for an item still out with someone who left (Return
    Pending) - from their offboarding. Items' own rules (routers/items.settle_return_pending)."""
    from routers.items import settle_return_pending
    _not_team(user)
    emp = _employee(db, user, eid)
    if not (emp.work_email or "").strip():
        raise HTTPException(404, "Not found")
    out = settle_return_pending(db, kind, row_id, outcome=outcome, actor_email=user["email"],
                                photo_url=body.photo_url, photo_name=body.photo_name, note=body.note,
                                holder=emp.work_email)
    # The checklist's equipment steps read Item Management: tick them now, not at the overnight pass.
    import hr_checklists as hc
    db.flush()
    cl = xs.offboarding_list(db, emp)
    if cl is not None and cl.status == "open" and hc.sync(db, cl, emp):
        db.flush()
        hc.sync_tasks(db, cl, emp, by=(user.get("email") or "").lower())
    db.commit()
    return out
