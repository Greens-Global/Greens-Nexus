"""Construction's bell_reconcile checks (12/27/2026; construction_notify, bell_settle).

One question a kind - does this person still owe the move? None when the
record cannot be read: a job is never deleted from the database, so a missing
one is something this file does not understand.

  report_draft        the week's report is still a draft, for someone who
                      reviews the job, and the week holds something
                      (construction_worker.week_has_anything)
  log_submitted       the log is waiting for a decision and the person is
                      one of its reviewers (construction_notify.log_reviewers)
  log_needs_info      the log is still sent back, to its author
  log_missing         that day's log is still missing, the job is still open
                      and the person is still the one asked
  rfi_assigned        the RFI is open and theirs to answer
  submittal_assigned  the submittal is out and theirs to decide
  change_order        "to Approve": awaiting their approval; "Sent Back" and
                      "Needs an Approver": still a draft
  inspection_due      no result yet
  inspection_failed   failed, and no later day set for the re-inspection
  permit_expiring     a permit on the job still runs out that day - not
                      renewed, finaled or removed - and the person reviews it
  sub_papers          that paper still lapses within the warning days and the
                      sub is on a job the person runs
  job_done_ticket_open  the ticket a finished job left open is still open and
                      still the person's

The rest (approved, published, a revised drawing) is news - nobody owes a
move, so nothing here settles it.
"""
from __future__ import annotations

import models
from bell_reconcile import _memo, check


def _kind(*names):
    return lambda N: N.type.in_([f"construction_{n}" for n in names])


def _get(db, memo, model, rid):
    return _memo(memo, (model.__name__, rid), lambda: db.get(model, rid))


def _job(db, memo, pid):
    return _get(db, memo, models.ConstructionProject, pid)


def _reviews(db, memo, job, who: str) -> bool:
    import construction_notify
    return who in _memo(memo, ("reviewers", job.id), lambda: set(construction_notify.reviewers(db, job)))


@check("construction_report_draft", _kind("report_draft"))
def _report(db, row, memo):
    pid, _, week = (row.ref_id or "").rpartition(":")
    job = _job(db, memo, pid)
    if job is None or not week:
        return None
    if job.deleted_at or not _reviews(db, memo, job, row.recipient):
        return False
    W = models.ConstructionWeeklyReport
    last = _memo(memo, ("report", row.ref_id),
                 lambda: db.query(W).filter(W.project_id == pid, W.week_start == week, W.deleted_at == "")
                 .order_by(W.version.desc()).first())
    if last is None or (last.status or "draft") in ("published", "superseded"):
        return False
    import construction_worker
    return _memo(memo, ("week", row.ref_id), lambda: construction_worker.week_has_anything(db, job, week))


@check("construction_log", _kind("log_submitted", "log_needs_info"))
def _log(db, row, memo):
    lg = _get(db, memo, models.ConstructionDailyLog, row.ref_id)
    job = _job(db, memo, lg.project_id) if lg is not None else None
    if job is None:
        return None
    if lg.deleted_at or job.deleted_at:
        return False
    if row.type == "construction_log_needs_info":
        return lg.status == "needs_info" and row.recipient == (lg.author_email or "").lower()
    # The log's own reviewers (construction_notify.log_reviewers): the company's
    # manager tier when its author is the only one on the job's lists.
    import construction_notify
    asked = _memo(memo, ("log_reviewers", lg.id), lambda: set(construction_notify.log_reviewers(db, job, lg)))
    return lg.status in ("submitted", "processed") and row.recipient in asked


@check("construction_log_missing", _kind("log_missing"))
def _log_missing(db, row, memo):
    import construction_field
    job = _job(db, memo, (row.ref_id or "").partition(":")[2])
    # The day comes from the bell's link (12/29/2026), not from its words.
    day = construction_field.missing_day(row)
    if job is None or not day:
        return None
    if job.deleted_at or job.archived or (job.status or "active") != "active":
        return False
    if row.recipient not in construction_field.reminder_recipients(db, job):
        return False
    return construction_field.worked_day(db, job, day) and not construction_field.has_log(db, job, day)


def _register(db, row, memo, model, person: str, waiting: tuple):
    r = _get(db, memo, model, row.ref_id)
    job = _job(db, memo, r.project_id) if r is not None else None
    if job is None:
        return None
    return (not r.deleted_at and not job.deleted_at and (r.status or waiting[0]) in waiting
            and (getattr(r, person) or "").lower() == row.recipient)


@check("construction_rfi", _kind("rfi_assigned"))
def _rfi(db, row, memo):
    return _register(db, row, memo, models.ConstructionRfi, "responder_email", ("open",))


@check("construction_submittal", _kind("submittal_assigned"))
def _submittal(db, row, memo):
    return _register(db, row, memo, models.ConstructionSubmittal, "approver_email", ("pending", "submitted"))


@check("construction_change_order", _kind("change_order"))
def _change_order(db, row, memo):
    c = _get(db, memo, models.ConstructionChangeOrder, (row.ref_id or "").partition(":")[2])
    if c is None:
        return None
    if c.deleted_at:
        return False
    if row.title == "Change Order to Approve":
        return c.status == "awaiting_approval" and (c.approver_email or "").lower() == row.recipient
    if row.title in ("Change Order Sent Back", "Change Order Needs an Approver"):
        return (c.status or "draft") == "draft"
    return None


@check("construction_inspection", _kind("inspection_due", "inspection_failed"))
def _inspection(db, row, memo):
    r = _get(db, memo, models.ConstructionCloseoutRecord, (row.ref_id or "").partition(":")[2])
    if r is None:
        return None
    if r.deleted_at:
        return False
    if row.type == "construction_inspection_due":
        return (r.result or "") in ("", "pending")
    again = bool(r.date_on) and (r.due_on or "") > r.date_on
    return r.result == "failed" and not again


@check("construction_permits", _kind("permit_expiring"))
def _permits(db, row, memo):
    import construction_field as cf
    jid, _, day = (row.ref_id or "").removeprefix(f"{cf.PERMIT_REF}:").rpartition(":")
    job = _job(db, memo, jid)
    if job is None or not cf.is_day(day):
        return None
    if not cf._live_job(job) or not _reviews(db, memo, job, row.recipient):
        return False
    return (jid, day) in _memo(memo, ("permits", jid), lambda: cf.permits_due(db, [jid]))


@check("construction_sub_papers", _kind("sub_papers"))
def _sub_papers(db, row, memo):
    import construction_company
    import vendor_compliance as vc
    vid, _, field = (row.ref_id or "").removeprefix("sub-papers:").rpartition(":")
    paper = _get(db, memo, models.VendorCompliance, vid) if field in vc.FIELDS else None
    day = vc.paper_day(paper, field) if paper is not None else None
    if day is None:
        return None

    def jobs():
        P = models.ConstructionProject
        live = {p.id: p for p in db.query(P).filter(P.deleted_at == "", P.status == "active").all()}
        out = {}
        for lk in vc.live_subs(db, list(live)):
            out.setdefault(lk.ref_id, []).append(live[lk.project_id])
        return out
    mine = [p for p in _memo(memo, "subs", jobs).get(vid, []) if _reviews(db, memo, p, row.recipient)]
    if not mine:
        return False
    return (day - construction_company.local_today(db, mine[0])).days <= max(vc.WARN_DAYS)


@check("construction_job_done_ticket_open", _kind("job_done_ticket_open"))
def _ticket_left_open(db, row, memo):
    """A finished job could not resolve its ticket (12/29/2026,
    construction_ticket_sync._left_open; ref `<job id>:<ticket id>`): the
    ticket's assignee owes the close until it is resolved or closed, or it is
    no longer theirs. A confidential ticket is not read here (None)."""
    tid = (row.ref_id or "").rpartition(":")[2]
    t = _get(db, memo, models.TaskTicket, tid) if tid else None
    if t is None:
        return None
    if (t.status or "") in ("resolved", "closed"):
        return False
    return (t.assignee_email or "").strip().lower() == row.recipient
