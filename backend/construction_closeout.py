"""Closeout that hands over (Neil, 11/03/2026, plan
https://claude.ai/artifact/B5jm924fPPQ85AEDjBoSHr, phase 3).

A job closes out with three things: the closeout checklist (the "Closeout"
section of its task project - the job type's template puts it there), the
structured records of what is handed over (ConstructionCloseoutRecord:
warranties, permits and inspections, as-built and O&M documents), and the
owner's or client's sign-off on substantial completion through Nexus Sign
(HrSignRequest link_kind "owner_signoff", link_id = the job id).

WRITING BACK TO ASSET MANAGEMENT (Neil's module). Choice made, and why: the
records are written as ORDINARY rows of the property's own collections -
warranties, inspections, Plans & Documents - through Asset Management's
existing per-row API (routers.property_assets.post_changes, the function
behind POST /property-assets/changes), AS THE ACTING USER, with that user's
Asset Management edit grant (require_asset_write) and the module's own
reach checks (private assets, scope rows). Never PUT /workspace. The other
option - a construction-owned table Asset Management's Records views merge
in, the TicketMaintenanceRecord pattern - was not chosen: a merged row is
read-only on the property, sits outside the module's search, CSV export,
expiry reminders (scan_reminders reads PropertyRecord) and Insights'
"Warranties Expiring", and would need Records-view changes in every
collection. The per-row API exists precisely so a writer cannot overwrite
anyone: each row has a fixed id (`cx-<record id>`) and is CREATED only - a
row already there is a conflict the module reports and this skips, never
an overwrite (no `_rev` is needed for a create; one that exists is never
written without its `_rev`). An Activity Log entry is appended in the same
call. Nothing is ever deleted by code.

ITEMS. A warranty on a piece of equipment (`item_id`) is written to the item
through the Items API's own update (routers.items.update_item, as the acting
user with their Items edit grant): custom fields warranty_start /
warranty_end / warranty_vendor and, when given, the maker's serial
(manufacturer_serial) - Items and assets are ONE concept (Neil), so the
item, not a parallel table, carries its warranty.

A record that cannot be written (no property on the job, no edit access
there) keeps the reason on `written.error`; Close Out still closes the job,
and "Send to Asset Management" tries again later (idempotent).
"""
from __future__ import annotations

import uuid
from datetime import date, datetime, timezone

from fastapi import HTTPException
from sqlalchemy.orm import Session

import models

KINDS = ("warranty", "permit", "inspection", "document")
RESULTS = ("passed", "failed", "partial", "pending", "")
DOC_CATEGORIES = {"as_built": "As-Built - Architectural", "om_manual": "O&M Manual",
                  "certificate": "Certificate of Occupancy", "permit": "Permit", "other": "Other"}
SIGNOFF_KIND = "owner_signoff"
SIGNOFF_DAYS = 30       # a sign-off nobody signed in a month is asked for again (12/29/2026)


def now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _us(iso: str) -> str:
    try:
        return date.fromisoformat(str(iso or "")[:10]).strftime("%m/%d/%Y")
    except ValueError:
        return str(iso or "")


def record_to_dict(r) -> dict:
    return {"id": r.id, "projectId": r.project_id, "kind": r.kind, "title": r.title or "", "itemId": r.item_id or "",
            "serial": r.serial or "", "vendor": r.vendor or "", "startOn": r.start_on or "", "endOn": r.end_on or "",
            "ahj": r.ahj or "", "number": r.number or "", "result": r.result or "", "dateOn": r.date_on or "",
            "dueOn": getattr(r, "due_on", "") or "",
            "category": r.category or "", "docUrl": r.doc_url or "", "docName": r.doc_name or "",
            "notes": r.notes or "", "written": dict(r.written or {}), "createdBy": r.created_by or "",
            "createdAt": r.created_at or "",
            "waitingOnUs": waiting_on_us(r)}


def waiting_on_us(r) -> bool:
    """A failed inspection, or a permit that failed or partly passed: the
    next move is ours (a re-inspection, a correction) - the row offers Make a
    Task (Round Two, Tasks)."""
    res = (r.result or "")
    return (r.kind == "inspection" and res == "failed") or (r.kind == "permit" and res in ("failed", "partial"))


# ── Permits and inspections, live from day one (Round Two, 11/05/2026) ──────
_OPEN = ("", "pending")


def inspection_summary(db: Session, job, today: str) -> dict:
    """{next, open, failed}: the next scheduled inspection still to happen
    (the earliest with a scheduled day and no result, today or later), how
    many have no result yet, how many failed - the Overview's card."""
    R = models.ConstructionCloseoutRecord
    rows = db.query(R).filter(R.project_id == job.id, R.deleted_at == "", R.kind == "inspection").all()
    ahead = sorted((r for r in rows if (r.result or "") in _OPEN and (r.due_on or "") >= (today or "") and r.due_on),
                   key=lambda r: r.due_on)
    nxt = ahead[0] if ahead else None
    return {"next": ({"id": nxt.id, "title": nxt.title or "Inspection", "ahj": nxt.ahj or "", "dueOn": nxt.due_on}
                     if nxt else None),
            "open": len([r for r in rows if (r.result or "") in _OPEN]),
            "failed": len([r for r in rows if (r.result or "") == "failed"])}


def next_due(r) -> str:
    """The day the property should still expect this inspection (12/27/2026):
    its scheduled day while it has no result; after a failed or partly passed
    one only a later day (the re-inspection). A passed one-time inspection is
    due never again - it read "Inspection Overdue" on the property."""
    res, due = (r.result or ""), (getattr(r, "due_on", "") or "")
    if res in _OPEN:
        return due or (r.date_on or "")
    return due if res in ("failed", "partial") and due > (r.date_on or "") else ""


def settle_bells(db: Session, r, gone: bool = False) -> None:
    """An inspection's own bells once nobody owes the move they ask for: a
    result is in, or the record is off the job."""
    import construction_notify
    res = "gone" if gone else (r.result or "")
    if res not in _OPEN:
        construction_notify.settle(db, f"inspection:{r.id}", "inspection_due")
    if res not in _OPEN and res != "failed":
        construction_notify.settle(db, f"inspection:{r.id}", "inspection_failed")


def failed_bell(db: Session, job, r, actor: str) -> None:
    """An inspection marked Failed bells the job's managers (else the
    company's reviewers) - one per person and record, rewritten in place."""
    import construction_notify
    to = sorted({(e or "").strip().lower() for e in (job.manager_emails or []) if (e or "").strip()}) \
        or construction_notify.reviewers(db, job)
    for em in to:
        if em == (actor or "").lower():
            continue
        construction_notify.bell(
            db, kind="inspection_failed", family=("inspection_failed", "inspection_due"), recipient=em,
            ref_id=f"inspection:{r.id}", title="Inspection Failed",
            body=f"{r.title or 'Inspection'}{' with ' + r.ahj if r.ahj else ''} on {job.name} failed"
                 f"{' on ' + _us(r.date_on) if r.date_on else ''}. Schedule the re-inspection under Permits And Inspections.",
            label="Open Permits", sub=f"project:{job.id}:permits", requested_by=actor or "",
            company=getattr(job, "company_id", "") or "")


def asset_row(job, r) -> tuple[str, dict]:
    """(collection, payload) - the Asset Management row a record becomes, in
    the field names of that collection (frontend/src/asset/lib/recordTypes.jsx)."""
    src = f"From the {job.name} closeout"
    base = {"id": f"cx-{r.id}", "propertyId": job.property_id}
    if r.kind == "warranty":
        return "warranties", {**base, "kind": "Manufacturer" if r.item_id else "Contractor",
                              "scope": r.title or "Warranty", "party": r.vendor or "", "startDate": r.start_on or "",
                              "expiration": r.end_on or "", "docFile": r.doc_url or "", "docFileName": r.doc_name or "",
                              "coverage": r.notes or r.title or "", "notes": src + (f" - serial {r.serial}" if r.serial else "")}
    if r.kind == "inspection":
        res = (r.result or "").title()
        return "inspections", {**base, "type": r.title or "Inspection", "frequency": "One-time",
                               "ahjRequired": "Yes" if r.ahj else "No", "vendor": r.ahj or "",
                               "lastCompleted": r.date_on or "", "nextDue": next_due(r),
                               "notes": " - ".join(x for x in (f"Result: {res}" if res else "", r.notes or "", src) if x)}
    if r.kind == "permit":
        title = " - ".join(x for x in (f"Permit {r.number}" if r.number else "Permit", r.title or "", r.ahj or "") if x)
        return "documents", {**base, "category": "Permit", "egnyteDest": "Permits & Approvals", "title": title,
                             "dateOf": r.date_on or "", "version": (r.result or "").title(), "location": "",
                             "docFile": r.doc_url or "", "docFileName": r.doc_name or "",
                             "notes": " - ".join(x for x in (r.notes or "", src) if x)}
    return "documents", {**base, "category": DOC_CATEGORIES.get(r.category or "other", "Other"),
                         "egnyteDest": "Closeout / O&M", "title": r.title or "Document", "dateOf": r.date_on or "",
                         "version": "", "location": "", "docFile": r.doc_url or "", "docFileName": r.doc_name or "",
                         "notes": " - ".join(x for x in (r.notes or "", src) if x)}


def _name(db: Session, email: str) -> str:
    import construction_company
    em = (email or "").lower()
    return construction_company.people_names(db, [em]).get(em, "") or em


def write_to_item(db: Session, user: dict, r) -> dict:
    """An equipment warranty onto its item, through the Items API's update."""
    from routers import items as items_router
    items_router.require_items_admin(user=user, db=db)
    item = db.get(models.Item, r.item_id)
    if item is None or (item.deleted_at or ""):
        raise HTTPException(409, "That item is not in Items any more.")
    fields = {"warranty_start": r.start_on or None, "warranty_end": r.end_on or None,
              "warranty_vendor": r.vendor or None}
    if r.serial:
        fields["manufacturer_serial"] = r.serial
    items_router.update_item(item.id, items_router.ItemUpdate(custom_fields={k: v for k, v in fields.items() if v}),
                             user=user, db=db)
    return {"id": item.id, "at": now(), "by": (user.get("email") or "").lower()}


def write_back(db: Session, user: dict, job) -> list:
    """Write every live, not yet written record. Each row lands or carries
    its reason; one failure never stops the rest. Returns the records.

    The Asset Management rows go in ONE save (12/29/2026: one save and one
    commit a record was about seven statements each, 58 for eight records):
    what is already there is read in one statement, the new rows and their
    Activity Log lines go through post_changes together, and each record
    then keeps its own mark or its own reason. Still created only, with the
    fixed `cx-<record id>` ids - a row already there is never written."""
    from routers import property_assets as pa
    R = models.ConstructionCloseoutRecord
    recs = db.query(R).filter(R.project_id == job.id, R.deleted_at == "").order_by(R.created_at).all()
    me = (user.get("email") or "").lower()
    marks: dict = {}       # record id -> the `written.asset` mark
    errors: dict = {}      # record id -> [reasons]
    todo = [r for r in recs if not (r.written or {}).get("asset")]
    rows: dict = {}        # record id -> (collection, row)
    if todo and not job.property_id:
        for r in todo:
            errors.setdefault(r.id, []).append("The job is not linked to a property - link one on Edit Job first.")
        todo = []
    if todo:
        for r in todo:
            # Already there (12/04/2026): a permit on the property's permit list
            # with no paper to file (construction_permits.py) - nothing to write.
            listed = (r.written or {}).get("permitList") or {}
            if r.kind == "permit" and listed.get("id") and not (r.doc_url or "").strip():
                marks[r.id] = {"collection": "permits", "id": listed["id"], "at": now(), "by": me, "already": True}
            else:
                rows[r.id] = asset_row(job, r)
        PR = models.PropertyRecord
        ids = [row["id"] for _c, row in rows.values()]
        there = {i for (i,) in db.query(PR.id).filter(PR.id.in_(ids)).all()} if ids else set()
        for rid, (coll, row) in list(rows.items()):
            if row["id"] in there:      # an inspection kept on the property from day one
                marks[rid] = {"collection": coll, "id": row["id"], "at": now(), "by": me, "already": True}
                del rows[rid]
    if rows:
        try:
            pa.require_asset_write(user=user, db=db)   # the module's own grant: editor or administrator
            prop = db.get(models.PropertyAsset, job.property_id)
            if prop is None:
                raise HTTPException(409, "The job's property is not in Asset Management.")
            ops: dict = {}
            logs = []
            who = _name(db, me)
            for coll, row in rows.values():
                ops.setdefault(coll, []).append(row)
                logs.append({"id": f"cxlog-{uuid.uuid4().hex[:12]}", "ts": now(), "user": who,
                             "section": {"warranties": "Warranties", "inspections": "Inspections"}.get(coll, "Plans & Documents"),
                             "property": prop.name or "", "propertyId": prop.id, "action": "added",
                             "item": row.get("scope") or row.get("type") or row.get("title") or "Closeout record", "changes": [],
                             "reason": f"Construction closeout: {job.name}"})
            ch = pa.Changes(**{coll: pa.RowOps(upsert=upserts) for coll, upserts in ops.items()}, logs=pa.LogOps(append=logs))
            out = pa.post_changes(ch, db, user)
            lost = set(out.get("conflicts") or [])
            refused = {x.get("id"): x.get("message") or "Asset Management did not take this row." for x in out.get("refused") or []}
            for rid, (coll, row) in rows.items():
                if row["id"] in lost:
                    errors.setdefault(rid, []).append("Asset Management already has a newer copy of this row.")
                elif row["id"] in refused:
                    errors.setdefault(rid, []).append(refused[row["id"]])
                else:
                    marks[rid] = {"collection": coll, "id": row["id"], "at": now(), "by": me}
        except HTTPException as e:
            db.rollback()
            why = (e.detail if e.status_code not in (401, 403) else
                   "You do not have edit access to Asset Management - an editor there can send it.")
            for rid in rows:
                errors.setdefault(rid, []).append(why)
    def live() -> list:
        # One statement for every record: the save above committed, and a row
        # read one at a time after a commit is a statement each.
        return db.query(R).filter(R.project_id == job.id, R.deleted_at == "").order_by(R.created_at).all()

    for r in live():
        rid = r.id
        w = dict(r.written or {})
        if rid in marks:
            w["asset"] = marks[rid]
        if r.kind == "warranty" and r.item_id and not w.get("item"):
            try:
                w["item"] = write_to_item(db, user, r)
            except HTTPException as e:
                db.rollback()
                errors.setdefault(rid, []).append(
                    e.detail if e.status_code not in (401, 403) else
                    "You do not have edit access to Items - an Items manager can send the warranty.")
            r = db.get(R, rid)          # the Items save committed or rolled back: this row as it is now
        w["error"] = " ".join(str(x) for x in errors.get(rid, []))
        if w != (r.written or {}):
            r.written = w
            r.modified_at = now()
    db.commit()
    return live()


def reopen(job) -> bool:
    """The job left Complete (Edit Job, or a reopened ticket): it is not
    closed out any more (12/29/2026: it read "Closed out" for good and could
    not be closed out again). Who closed it and when is kept under
    `lastClosedOut`. The caller commits. True when something changed."""
    co = dict(getattr(job, "closeout", None) or {})
    if not co.get("closedOutAt"):
        return False
    co["lastClosedOut"] = {"at": co.pop("closedOutAt"), "by": co.pop("closedOutBy", "")}
    job.closeout = co
    return True


def state_of(job) -> dict:
    """The job's closeout as it reads now: one that is not Complete is not
    closed out, whatever an earlier Close Out left on the row."""
    co = dict(getattr(job, "closeout", None) or {})
    if (job.status or "active") != "complete" and co.get("closedOutAt"):
        co["lastClosedOut"] = {"at": co.pop("closedOutAt"), "by": co.pop("closedOutBy", "")}
    return co


def open_items(db: Session, job, recs: list, signoff: dict) -> list:
    """[{key, text, tab}] - what is still open on a job about to be closed
    out, in words (12/29/2026): open punch items, permits not finaled, failed
    inspections, the owner's sign-off. Close Out still closes on the hold;
    this is what the person is told first."""
    def n(count: int, one: str, many: str) -> str:
        return f"1 {one}" if count == 1 else f"{count} {many}"
    out = []
    try:
        import construction_report
        pc = construction_report._punch(db, job)
    except Exception:   # noqa: BLE001 - a count that cannot be read is not a reason to hide the rest
        pc = {}
    if pc.get("open"):
        out.append({"key": "punch", "tab": "punch", "text": n(pc["open"], "punch item is open", "punch items are open")})
    if pc.get("done"):
        out.append({"key": "punch-verify", "tab": "punch",
                    "text": n(pc["done"], "punch item waits to be verified", "punch items wait to be verified")})
    permits = [r for r in recs if r.kind == "permit" and (r.result or "") != "passed"]
    if permits:
        out.append({"key": "permits", "tab": "permits", "text": n(len(permits), "permit is not finaled", "permits are not finaled")})
    failed = [r for r in recs if r.kind == "inspection" and (r.result or "") == "failed"]
    if failed:
        out.append({"key": "inspections", "tab": "permits", "text": n(len(failed), "inspection failed", "inspections failed")})
    st = (signoff or {}).get("status") or ""
    if st != "signed":
        words = {"sent": "The owner's sign-off is out and not signed yet", "sending": "The owner's sign-off is being sent",
                 "declined": "The owner declined the sign-off", "expired": "The owner's sign-off ran out unsigned",
                 "void": "The owner's sign-off was voided"}.get(st, "The owner's sign-off has not been sent")
        out.append({"key": "signoff", "tab": "closeout", "text": words})
    return out


def checklist(db: Session, job) -> list:
    """The task project's Closeout section, as rows."""
    import construction_tasks
    tp = construction_tasks.task_project(db, job)
    if tp is None:
        return []
    S, T = models.TaskSection, models.Task
    sec = next((s for s in db.query(S).filter(S.project_id == tp.id).all()
                if (s.name or "").strip().lower() == "closeout"), None)
    if sec is None:
        return []
    from routers.tasks import task_to_dict
    return [task_to_dict(t) for t in db.query(T).filter(T.project_id == tp.id, T.section_id == sec.id).all()]


# ── The owner's sign-off on substantial completion ───────────────────────────

def build_signoff_pdf(db: Session, job) -> tuple[bytes, dict]:
    from reportlab.lib.pagesizes import letter
    from reportlab.lib.utils import simpleSplit
    from reportlab.pdfgen import canvas as rl_canvas
    W, H = letter
    m = 0.08 * W
    buf = io_bytes()
    c = rl_canvas.Canvas(buf, pagesize=letter)
    c.setTitle(f"Substantial Completion - {job.name}")
    st = {"y": H - m, "page": 0}

    def line(s, font="Helvetica", size=10, gap=13):
        for part in simpleSplit(str(s or ""), font, size, W - 2 * m) or [""]:
            if st["y"] - gap < m:
                c.showPage()
                st["y"], st["page"] = H - m, st["page"] + 1
            c.setFont(font, size)
            c.drawString(m, st["y"], part)
            st["y"] -= gap

    line("Certificate of Substantial Completion", "Helvetica-Bold", 16, 21)
    line(" · ".join(x for x in (job.name or "", job.code or "", job.address or "") if x), size=9)
    st["y"] -= 8
    import construction_company
    line(f"Date: {_us(construction_company.local_today(db, job).isoformat())}")   # the jobsite's day, not UTC's
    if job.start_on:
        line(f"Work started: {_us(job.start_on)}")
    R = models.ConstructionCloseoutRecord
    recs = db.query(R).filter(R.project_id == job.id, R.deleted_at == "").all()
    counts = {k: len([r for r in recs if r.kind == k]) for k in KINDS}
    line(f"Handed over: {counts['warranty']} warranties, {counts['permit']} permits, "
         f"{counts['inspection']} inspections, {counts['document']} documents.")
    import construction_report
    pc = construction_report._punch(db, job)
    if pc.get("total"):
        line(f"Punch list: {pc.get('verified', 0)} verified, {pc.get('done', 0)} done, {pc.get('open', 0)} open.")
    st["y"] -= 10
    line("By signing, the owner or client accepts that the work is substantially complete and may be used for "
         "its intended purpose. Open punch items and warranty obligations continue.", size=9.5, gap=12)
    st["y"] -= 40
    base = st["y"]
    c.setFont("Helvetica-Bold", 9)
    c.drawString(m, base + 12, "Owner or Client")
    c.line(0.20 * W, base, 0.62 * W, base)
    c.line(0.70 * W, base, 0.88 * W, base)
    c.setFont("Helvetica", 7)
    c.drawString(0.20 * W, base - 9, "Signature")
    c.drawString(0.70 * W, base - 9, "Date")
    c.save()
    top = (H - (base + 0.05 * H)) / H
    return buf.getvalue(), {"page": st["page"], "sign": (0.20, top, 0.42, 0.05),
                            "date": (0.70, (H - (base + 0.03 * H)) / H, 0.18, 0.03)}


def io_bytes():
    import io
    return io.BytesIO()


def signoff_of(job, today: str = "") -> dict:
    """The job's sign-off as it stands: one left "sending" by a server that
    died mid-send never happened (12/27/2026), and one still out past its
    last day (`expiresOn`, against the jobsite's `today` when given) reads
    Expired, so it can be sent again (12/29/2026)."""
    import construction_changes as cc
    so = dict((job.closeout or {}).get("signoff") or {})
    if so.get("status") == "sending" and cc.is_stale(so.get("claimedAt") or ""):
        return {}
    if so.get("status") == "sent" and today and (so.get("expiresOn") or "") and today > so["expiresOn"]:
        so["status"] = "expired"
    return so


def claim_signoff(db: Session, job_id: str) -> tuple:
    """(the sign-off already out, '') or ({}, claim id): one Send at a time,
    decided under the job row's lock (12/27/2026: two presses put two
    certificates in front of the owner, and one signature was ignored)."""
    import construction_company
    P = models.ConstructionProject
    job = db.query(P).filter(P.id == job_id).with_for_update().populate_existing().first()
    so = signoff_of(job, construction_company.local_today(db, job).isoformat())
    raw = dict((job.closeout or {}).get("signoff") or {})
    if raw.get("status") == "sent" and so.get("status") == "expired":
        # Past its last day and nobody opened it in Nexus Sign: that envelope
        # is over before another goes out, so the owner never holds two.
        _end_envelope(db, raw.get("requestId") or "", "expired", "the sign-off ran out and was sent again")
    if raw.get("status") == "sending" and not so:
        # The server died mid-send. If its envelope got out, that is the one.
        import construction_changes as cc
        rid = cc.live_envelope(db, SIGNOFF_KIND, job_id)
        party = db.query(models.HrSignParty).filter(models.HrSignParty.request_id == rid).first() if rid else None
        if party is not None:
            return keep_signoff(db, {"email": ""}, job_id, rid, party.name or "", party.email or ""), ""
    if so.get("status") in ("sending", "sent", "signed"):
        db.rollback()
        return so, ""
    claim = str(uuid.uuid4())
    job.closeout = {**(job.closeout or {}), "signoff": {**so, "status": "sending", "claim": claim, "claimedAt": now(),
                                                        "was": so.get("status") or ""}}
    db.commit()
    return {}, claim


def _end_envelope(db: Session, rid: str, status: str, words: str) -> None:
    """A sign-off's open envelope is over (voided here, or run out): Nexus
    Sign's own row and trail say so. A signed one is left alone."""
    from routers.esign import _log
    R = models.HrSignRequest
    req = db.query(R).filter(R.id == rid).with_for_update().populate_existing().first() if rid else None
    if req is not None and req.status == "completed":
        raise HTTPException(409, "The owner has just signed it - reload the page.")
    if req is not None and req.status == "pending":
        req.status = status
        db.query(models.HrSignParty).filter(models.HrSignParty.request_id == req.id).update(
            {models.HrSignParty.draft_values: {}})
        _log(db, req.id, status, words[:500])


def release_signoff(db: Session, job_id: str) -> None:
    """The send failed: the sign-off is as it was before the press."""
    db.rollback()
    P = models.ConstructionProject
    job = db.query(P).filter(P.id == job_id).with_for_update().populate_existing().first()
    co = dict(job.closeout or {})
    so = dict(co.pop("signoff", None) or {})
    was = so.pop("was", "")
    for k in ("claim", "claimedAt"):
        so.pop(k, None)
    if was:
        co["signoff"] = {**so, "status": was}
    job.closeout = co
    db.commit()


def send_signoff(db: Session, user: dict, job, signer_name: str, signer_email: str) -> dict:
    import construction_changes as cc
    import construction_company
    from datetime import timedelta
    pdf, spot = build_signoff_pdf(db, job)
    last = (construction_company.local_today(db, job) + timedelta(days=SIGNOFF_DAYS)).isoformat()
    rid = cc.send_envelope(db, user, job, None, title=f"Substantial Completion - {job.name}", pdf=pdf, spot=spot,
                           link_kind=SIGNOFF_KIND, link_id=job.id, signer_name=signer_name, signer_email=signer_email,
                           message=f"Please review and sign the substantial completion of {job.name}.",
                           internal_emails=cc._internal(db, [signer_email]), expires_on=last)
    return keep_signoff(db, user, job.id, rid, signer_name, signer_email, expires_on=last)


def keep_signoff(db: Session, user: dict, job_id: str, rid: str, signer_name: str, signer_email: str,
                 expires_on: str = "") -> dict:
    """The envelope is out: the sign-off on the job is that one."""
    P = models.ConstructionProject
    job = db.query(P).filter(P.id == job_id).with_for_update().populate_existing().first()
    if not expires_on:      # an envelope found after a failed send: its own last day
        req = db.get(models.HrSignRequest, rid)
        expires_on = str(getattr(req, "expires_on", "") or "")[:10]
    co = dict(job.closeout or {})
    co["signoff"] = {"requestId": rid, "status": "sent", "signerName": signer_name, "signerEmail": signer_email,
                     "sentAt": now(), "signedAt": "", "sentBy": (user.get("email") or "").lower(),
                     "expiresOn": expires_on}
    job.closeout = co
    db.add(models.ConstructionActivity(id=str(uuid.uuid4()), project_id=job.id, entity_kind="project",
                                       entity_id=job.id, type="signoff_sent",
                                       actor_email=(user.get("email") or "").lower(), at=now(),
                                       detail=f"sent the substantial completion to {signer_name} for signature"))
    db.commit()
    return co["signoff"]


def _signoff_job(db: Session, req):
    if (getattr(req, "link_kind", "") or "") != SIGNOFF_KIND:
        return None
    P = models.ConstructionProject
    job = db.query(P).filter(P.id == (req.link_id or "")).with_for_update().populate_existing().first()
    if job is None or ((job.closeout or {}).get("signoff") or {}).get("requestId") != req.id:
        return None
    return job


def _set_signoff(db: Session, job, status: str, actor: str = "", **extra) -> None:
    co = dict(job.closeout or {})
    so = dict(co.get("signoff") or {})
    so.update({"status": status, **extra})
    co["signoff"] = so
    job.closeout = co
    db.add(models.ConstructionActivity(id=str(uuid.uuid4()), project_id=job.id, entity_kind="project",
                                       entity_id=job.id, type=f"signoff_{status}", actor_email=actor or "", at=now(),
                                       detail=f"substantial completion {status}"))


def _tell_managers(db: Session, job, title: str, body: str) -> None:
    """One notice a manager, rewritten in place: what became of the sign-off.
    Nothing here asks for a move the record could settle, so it is said and
    done (`done`)."""
    import construction_notify
    for em in sorted({(e or "").lower() for e in (job.manager_emails or [])} - {""}):
        construction_notify.bell(db, kind="signoff", family=("signoff",), recipient=em, ref_id=f"signoff:{job.id}",
                                 title=title, body=body, label="Open Closeout", sub=f"project:{job.id}:closeout", done=True,
                                 company=job.company_id or "")


def on_completed(db: Session, req) -> None:
    job = _signoff_job(db, req)
    if job is None:
        return
    _set_signoff(db, job, "signed", signedAt=now())
    _tell_managers(db, job, "Substantial Completion Signed", f"The owner signed the substantial completion of {job.name}.")


def on_declined(db: Session, req, party=None, reason: str = "") -> None:
    job = _signoff_job(db, req)
    if job is None:
        return
    why = (reason or "").strip()[:300]
    _set_signoff(db, job, "declined", declineReason=why)
    # 12/29/2026: the job's managers hear a no, not only whoever pressed Send.
    who = getattr(party, "name", "") or ((job.closeout or {}).get("signoff") or {}).get("signerName") or "The owner"
    _tell_managers(db, job, "Substantial Completion Declined",
                   f"{who} declined the substantial completion of {job.name}" + (f": {why}" if why else ".")
                   + " Send it again from Closeout once it is settled.")


def on_expired(db: Session, req) -> None:
    """Its last day passed unsigned (12/29/2026): it can be sent again."""
    job = _signoff_job(db, req)
    if job is None:
        return
    _set_signoff(db, job, "expired")
    _tell_managers(db, job, "Substantial Completion Not Signed",
                   f"The sign-off for {job.name} ran out before the owner signed it. Send it again from Closeout.")


def on_voided(db: Session, req, actor: str = "") -> None:
    job = _signoff_job(db, req)
    if job is not None:
        _set_signoff(db, job, "void", actor=actor)


def void_signoff(db: Session, user: dict, job_id: str) -> dict:
    """A job manager takes back a sign-off that is still out (12/29/2026: one
    sent to the wrong address could only be voided by someone with Nexus
    Sign's own void right). Its envelope is voided in Nexus Sign, with a row
    on its trail; the sign-off reads Void and can be sent again."""
    import construction_company
    P = models.ConstructionProject
    job = db.query(P).filter(P.id == job_id).with_for_update().populate_existing().first()
    so = signoff_of(job, construction_company.local_today(db, job).isoformat())
    if so.get("status") not in ("sent", "expired"):
        raise HTTPException(409, {"signed": "The owner already signed it.", "sending": "It is being sent right now - try again in a minute."}
                            .get(so.get("status") or "", "There is no sign-off out to void."))
    me = (user.get("email") or "").lower()
    _end_envelope(db, so.get("requestId") or "", "voided", f"by {me}: the sign-off was voided from the job's Closeout")
    _set_signoff(db, job, "void", actor=me, voidedAt=now(), voidedBy=me)
    db.commit()
    return dict((job.closeout or {}).get("signoff") or {})


def safe(fn, *a, **kw) -> None:
    try:
        fn(*a, **kw)
    except Exception as e:   # pragma: no cover - logged, never raised
        print(f"[construction-closeout] {getattr(fn, '__name__', fn)} failed: {type(e).__name__}: {e}")
