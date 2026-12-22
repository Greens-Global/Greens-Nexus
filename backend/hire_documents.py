"""Documents We Need From Them (Charmi and Neil, 12/22/2026): the ID and bank
papers a new hire uploads between their details form and signing the hiring
packet.

  * WHAT is asked is picked on Make An Offer, pre-filled for the country they
    work in. The starting lists are a setting (Settings > Hiring & Onboarding >
    Documents We Need From Them), never code: DEFAULTS is only what a database
    with nothing saved reads. An offer keeps its own copy (`inputs.wanted_docs`),
    so changing the setting never changes an offer already made.
  * WHERE a file goes: the private Nexus Sign bucket the moment it is chosen,
    then the person's own Egnyte folder > Internal & Confidential once they
    press Continue. Never a public bucket, never an email, never in a bell.
  * WHO opens one: HR, through a signed five-minute link, audited. A manager
    who made the offer sees Received or Missing, never the file. The upload
    page itself never hands a file back.

`swap` marks a paper that proves identity or the right to work in the US: the
person may say they will show HR another one, because Form I-9 leaves that
choice to them. It counts as done.
"""
import hashlib
import re
import uuid
from datetime import datetime, timedelta, timezone

from sqlalchemy.orm import Session

import job_switch
import scoped_settings
from models import HrHireFile, HrLifeEvent, NexusEmployee

SETTING = "hiring.documents_wanted"
FOLDER = "Internal & Confidential"
KINDS = ("offer", "hire")
MAX_ROWS = 30
# Minutes until each retry; the last failure is HR's to retry.
BACKOFF_MIN = (2, 10, 30, 120, 360)


def _row(doc_id: str, label: str, required: bool = True, swap: bool = False) -> dict:
    return {"id": doc_id, "label": label, "required": required, "swap": swap}


DEFAULTS = {
    "US": [_row("dl_front", "Driver's License - Front", swap=True), _row("dl_back", "Driver's License - Back", swap=True),
           _row("ssn_front", "Social Security Card - Front", swap=True),
           _row("ssn_back", "Social Security Card - Back", swap=True), _row("voided_check", "Voided Check")],
    "IN": [_row("pan", "PAN Card"), _row("aadhaar", "Aadhaar Card"), _row("bank_proof", "Bank Proof"),
           _row("ssc", "SSC Certificate", False), _row("hsc", "HSC Certificate", False),
           _row("degree", "Degree Or Professional License", False)],
}


class DocumentsProblem(ValueError):
    """What the person (or HR) should read, and the status it goes with."""

    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.status = status


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


# ── what is asked ────────────────────────────────────────────────────────────

def clean_rows(rows) -> list:
    """A list as HR left it: names trimmed, each once, ids kept so a file stays
    with its row."""
    out, ids, names = [], set(), set()
    for r in rows or []:
        if not isinstance(r, dict):
            continue
        label = re.sub(r"\s+", " ", re.sub(r"[\x00-\x1f\x7f]", " ", str(r.get("label") or ""))).strip()[:80]
        if not label:
            raise DocumentsProblem("Name every document, or remove the empty row.")
        if label.lower() in names:
            raise DocumentsProblem(f'"{label}" is on the list twice.')
        doc_id = str(r.get("id") or "")
        if not re.fullmatch(r"[a-z0-9_]{1,40}", doc_id) or doc_id in ids:
            doc_id = uuid.uuid4().hex[:12]
        ids.add(doc_id)
        names.add(label.lower())
        out.append(_row(doc_id, label, bool(r.get("required")), bool(r.get("swap"))))
    if len(out) > MAX_ROWS:
        raise DocumentsProblem(f"A list holds at most {MAX_ROWS} documents.")
    return out


def lists(db: Session) -> dict:
    """{country code: rows} - what Settings shows and a new offer starts from."""
    saved = scoped_settings.saved(db, SETTING).get("lists")
    return saved if isinstance(saved, dict) else DEFAULTS


def save_lists(db: Session, new, actor: str) -> dict:
    out = {}
    for country, rows in (new or {}).items():
        if not re.fullmatch(r"[A-Z]{2}", str(country)):
            raise DocumentsProblem("Pick a country for every list.")
        out[country] = clean_rows(rows)
    scoped_settings.save(db, SETTING, "", {"lists": out}, actor)
    return out


def for_country(db: Session, country: str) -> list:
    return lists(db).get((country or "").upper(), [])


def wanted(ev: HrLifeEvent) -> list:
    """What this offer or hire asks for. One started before this existed asks nothing."""
    return list((ev.inputs or {}).get("wanted_docs") or [])


def _files(db: Session, ev_id: str) -> dict:
    return {f.doc_id: f for f in db.query(HrHireFile).filter(HrHireFile.event_id == ev_id).all()}


def set_wanted(db: Session, ev: HrLifeEvent, rows) -> None:
    """HR changes the list until the new hire sends their documents. A paper
    already uploaded stays on it. The caller holds the row lock and commits."""
    if ev.kind not in KINDS or ev.status in ("voided", "declined", "expired") or (
            ev.kind == "offer" and ev.status == "completed") or (ev.kind == "hire" and ev.status != "intake"):
        raise DocumentsProblem("The documents were already sent or the packet is closed - ask them for anything else directly.", 409)
    new = clean_rows(rows)
    keep = {r["id"] for r in new}
    for r in wanted(ev):
        f = _files(db, ev.id).get(r["id"]) if r["id"] not in keep else None
        if f is not None and f.storage_path:
            raise DocumentsProblem(f'{r["label"]} was already uploaded, so it stays on the list.', 409)
    ev.inputs = {**(ev.inputs or {}), "wanted_docs": new}          # reassigned, never mutated (JSON column)
    ev.updated_at = _now()


# ── the upload step ──────────────────────────────────────────────────────────

def public_rows(db: Session, ev: HrLifeEvent) -> list:
    """The rows as the new hire sees them: their own file name, never the file."""
    want = wanted(ev)
    files = _files(db, ev.id) if want else {}
    out = []
    for r in want:
        f = files.get(r["id"])
        out.append({**r, "fileName": f.name if f is not None else "", "another": bool(f is not None and f.show_another)})
    return out


def missing(db: Session, ev: HrLifeEvent) -> list:
    return [r["label"] for r in public_rows(db, ev) if r["required"] and not r["fileName"] and not r["another"]]


def _asked(ev: HrLifeEvent, doc_id: str) -> dict:
    row = next((r for r in wanted(ev) if r["id"] == doc_id), None)
    if row is None:
        raise DocumentsProblem("HR no longer needs that document - refresh the page.", 409)
    return row


def _set(db: Session, ev: HrLifeEvent, row: dict, **values) -> str:
    """The one row of a document. Returns the stored file it replaces, if any."""
    f = db.query(HrHireFile).filter(HrHireFile.event_id == ev.id, HrHireFile.doc_id == row["id"]).first()
    old = f.storage_path if f is not None else ""
    if f is None:
        f = HrHireFile(id=str(uuid.uuid4()), event_id=ev.id, doc_id=row["id"])
        db.add(f)
    blank = {"name": "", "storage_path": "", "content_type": "", "size_bytes": 0, "sha256": "", "show_another": 0,
             "filing_status": "", "filing_path": "", "filing_error": "", "filing_next_at": "", "filing_attempts": 0}
    for k, v in {**blank, **values, "label": row["label"], "uploaded_at": _now()}.items():
        setattr(f, k, v)
    return old or ""


def _drop(path: str) -> None:
    if not path:
        return
    from routers import esign
    try:
        esign._storage_remove(esign._DOC_BUCKET, path)
    except Exception as e:   # noqa: BLE001 - the row no longer points at it; an orphan is not the person's problem
        print(f"[hire-documents] replaced file not removed: {type(e).__name__}")


def upload(db: Session, ev: HrLifeEvent, doc_id: str, name: str, blob: bytes) -> None:
    """Keep one file, replacing the one before it. Commits."""
    from routers import esign
    from services import sign_uploads
    row = _asked(ev, doc_id)
    safe, content_type = sign_uploads.check(name, blob)
    path = f"hire-docs/{ev.id}/{uuid.uuid4()}-{safe}"
    if not esign._storage_put(esign._DOC_BUCKET, path, blob, content_type).is_success:
        raise DocumentsProblem("Your file could not be saved - please try again in a minute.", 502)
    old = _set(db, ev, row, name=safe, storage_path=path, content_type=content_type, size_bytes=len(blob),
               sha256=hashlib.sha256(blob).hexdigest())
    db.commit()
    _drop(old)


def remove(db: Session, ev: HrLifeEvent, doc_id: str) -> None:
    old = _set(db, ev, _asked(ev, doc_id))
    db.commit()
    _drop(old)


def forget(db: Session, ev: HrLifeEvent) -> None:
    """The link went to the wrong person: nothing they sent counts. The caller commits."""
    for f in _files(db, ev.id).values():
        _drop(f.storage_path)
        db.delete(f)


def show_another(db: Session, ev: HrLifeEvent, doc_id: str) -> None:
    row = _asked(ev, doc_id)
    if not row.get("swap"):
        raise DocumentsProblem(f'{row["label"]} has to be uploaded.')
    old = _set(db, ev, row, show_another=1)
    db.commit()
    _drop(old)


# ── what HR sees ─────────────────────────────────────────────────────────────

def ser(db: Session, ev: HrLifeEvent) -> list:
    want = wanted(ev) if ev.kind in KINDS else []
    files = _files(db, ev.id) if want and ev.kind == "hire" else {}
    out = []
    for r in want:
        f = files.get(r["id"])
        state = "missing" if f is None else "received" if f.storage_path else "another" if f.show_another else "missing"
        out.append({**r, "state": state, "fileId": f.id if state == "received" else "",
                    "uploadedAt": f.uploaded_at if state != "missing" else "",
                    "filing": f.filing_status if f is not None else "", "filingError": f.filing_error if f is not None else ""})
    return out


# ── Egnyte ───────────────────────────────────────────────────────────────────

def queue(db: Session, ev: HrLifeEvent, retry: bool = False) -> int:
    """File everything they sent, once there is a person to file it under. The caller commits."""
    if not ev.employee_id:
        return 0
    states = ("", "failed") if retry else ("",)
    rows = [f for f in _files(db, ev.id).values() if f.storage_path and (f.filing_status or "") in states]
    for f in rows:
        f.filing_status, f.filing_next_at, f.filing_attempts, f.filing_error = "pending", _now(), 0, ""
    return len(rows)


def file_event(db: Session, ev_id: str) -> None:
    """One try at every due file of one hire. Commits."""
    import egnyte_wiring
    from routers import esign
    from services import egnyte as svc
    due = (db.query(HrHireFile).filter(HrHireFile.event_id == ev_id, HrHireFile.filing_status == "pending",
                                       HrHireFile.filing_next_at <= _now()).with_for_update().all())
    ev = db.query(HrLifeEvent).filter(HrLifeEvent.id == ev_id).first()
    emp = db.query(NexusEmployee).filter(NexusEmployee.id == ev.employee_id).first() if ev is not None else None
    if not due:
        return
    target, trouble = "", ""
    try:
        if emp is None:
            raise ValueError("There is no employee record to file this under.")
        if not svc.configured():
            raise ValueError("Egnyte is not connected.")
        with svc.patient(60):
            target = egnyte_wiring.person_subfolder(egnyte_wiring.provision_person_folder(emp, db, new_hire=True), FOLDER)
    except Exception as e:   # noqa: BLE001 - busy or not set up: kept, tried again, then HR's
        trouble = str(e)[:300] or type(e).__name__
    gave_up = []
    for f in due:
        try:
            if trouble:
                raise ValueError(trouble)
            blob = esign._storage_fetch(esign._DOC_BUCKET, f.storage_path)
            if not blob.is_success:
                raise ValueError("Could not read the file from storage.")
            from hr_life_events import _safe_name
            path = f"{target}/{_safe_name(f'{f.label} - {ev.subject_name}', 150)}.{f.storage_path.rsplit('.', 1)[-1]}"
            svc.upload_file(path, blob.content)
            f.filing_status, f.filing_path, f.filing_error, f.filing_next_at = "filed", path, "", ""
        except Exception as e:   # noqa: BLE001 - one file never costs the others
            f.filing_attempts = (f.filing_attempts or 0) + 1
            f.filing_error = str(e)[:300] or type(e).__name__
            if f.filing_attempts > len(BACKOFF_MIN):
                f.filing_status, f.filing_next_at = "failed", ""
                gave_up.append(f.label)
            else:
                f.filing_next_at = (datetime.now(timezone.utc)
                                    + timedelta(minutes=BACKOFF_MIN[f.filing_attempts - 1])).isoformat()
    if gave_up:
        import hr_probation
        from hr_life_events import _notify
        for to in sorted({(ev.created_by or "").strip().lower(), *(hr_probation.hr_recipients(db, emp) if emp else [])} - {""}):
            _notify(db, to, f"Not Filed in Egnyte - {ev.subject_name}",
                    f"{', '.join(gave_up)} could not be filed in Egnyte. They are safe in Nexus: open the hire's card "
                    f"and use Retry Filing.", ev, priority=1)
    db.commit()


def process_filing(limit: int = 5) -> int:
    """The filing pass (hr_life_events.life_events_loop), in a worker thread."""
    if job_switch.off("life_events"):
        return 0
    from database import SessionLocal
    db = SessionLocal()
    try:
        ids = [r[0] for r in db.query(HrHireFile.event_id).filter(
            HrHireFile.filing_status == "pending", HrHireFile.filing_next_at <= _now()).distinct().limit(limit).all()]
        for eid in ids:
            file_event(db, eid)
        return len(ids)
    finally:
        db.close()
