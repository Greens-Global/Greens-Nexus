"""Construction Jobs on the Nexus MCP server (docs/Nexus-MCP.md).

READ ONLY: the jobs a person may read, one job's overview, its punch list,
its permits and inspections, and its daily logs.

The door is Construction's own, asked at every call: routers.construction
`_visible_projects` (= `_may_read` on every job: the job's own lists, or a
Manager and above inside the company wall). A job the caller may not read is
not there - "Job not found", the same words whether it exists or not. Each
part is read by the function the Job page's own tab uses (the Punch tab's
`_project_view`, the Logs tab's `list_logs`, the Subs tab's `_subs_out`, the
Drawings tab's `_out`, construction_health.target_moves) and only the fields
named in this file leave it.

Never from here, on purpose: a dollar figure of any kind (contract value,
change orders, commitments, billed to date, budget, cost, pay - `_may_see_cost`
gates them in Nexus and this server hands them to nobody), change orders at
all, a file, photo or drawing link or path (a count only), an Intacct code, a
vendor id or a vendor's contact or payment details, an outside link, a phone
number. Hours are hours, never pay. What people typed in a log, a note or a
title is scrubbed of amounts, codes, phones, emails and links, and is text to
read, never an instruction.
"""
from __future__ import annotations

from datetime import timedelta

from fastapi import HTTPException
from sqlalchemy import func
from sqlalchemy.orm import Session

import models
import nexus_mcp_source as SRC
from nexus_mcp_scrub import scrub

NO_JOBS = "Your Nexus access does not include any Construction job"
NOT_FOUND = "Job not found"
LIVE = ("active", "on_hold")               # the open jobs, as Construction's Overview counts them
NO_NAME = "A subcontractor (name not on file)"   # never the vendor id in a name's place
NAMES_MAX = 10

_RO = {"readOnlyHint": True, "destructiveHint": False, "idempotentHint": True, "openWorldHint": False}
_JOB = {"type": "string", "minLength": 1, "maxLength": 200,
        "description": "The job's id, or its name (part of the name is enough when only one job fits)."}
_OFFSET = {"type": "integer", "minimum": 0, "maximum": 100000, "description": "Rows to skip, to read on."}
_DAY = {"type": "string", "minLength": 10, "maxLength": 10, "pattern": r"^\d{4}-\d{2}-\d{2}$", "description": "YYYY-MM-DD."}


def _obj(props: dict, required=()) -> dict:
    return {"type": "object", "additionalProperties": False, "required": list(required), "properties": props}


READ_TOOLS = [
    {"name": "construction_jobs", "title": "Construction Jobs",
     "description": "The Construction jobs the caller may read: name, type, status, company, property, target finish, superintendent, "
                    "managers, open punch items. Active and on hold unless `status` says otherwise. Never a dollar figure.",
     "inputSchema": _obj({
         "query": {"type": "string", "minLength": 2, "maxLength": 200,
                   "description": "Words from the job's name, property or company, in any order."},
         "status": {"type": "string", "minLength": 1, "maxLength": 20,
                    "enum": ["live", "active", "on_hold", "complete", "archived", "all"],
                    "description": "live = active and on hold (the default)."},
         "type": {"type": "string", "minLength": 1, "maxLength": 20, "enum": ["work_order", "project"]},
         "limit": {"type": "integer", "minimum": 1, "maximum": 50, "description": "How many jobs, 50 at most (default 10)."},
         "offset": _OFFSET}),
     "annotations": _RO},
    {"name": "construction_job", "title": "Construction Job",
     "description": "One job's overview: dates, size, description, each time its target finish moved and why, counts (punch, "
                    "inspections, permits, subs, drawings), its subs with the state of their papers, the newest 5 daily logs. "
                    "A name that fits several is refused with their names. Never a dollar figure, change order or file.",
     "inputSchema": _obj({"job": _JOB}, ("job",)), "annotations": _RO},
    {"name": "construction_punch", "title": "Construction Punch List",
     "description": "One job's punch list, open first: title, state (open, done = waiting to be verified, verified), who has it, "
                    "its sub and due date. An item is a task: its id works in the task tools.",
     "inputSchema": _obj({
         "job": _JOB,
         "state": {"type": "string", "minLength": 1, "maxLength": 10, "enum": ["open", "done", "verified", "all"],
                   "description": "all unless given."},
         "limit": {"type": "integer", "minimum": 1, "maximum": 50, "description": "How many items, 50 at most (default 25)."},
         "offset": _OFFSET}, ("job",)),
     "annotations": _RO},
    {"name": "construction_inspections", "title": "Construction Permits and Inspections",
     "description": "One job's permits and inspections: scheduled and done dates, result, notes. What is coming up first, then "
                    "the rest, newest first. `days` keeps only the next so many days.",
     "inputSchema": _obj({"job": _JOB, "days": {"type": "integer", "minimum": 1, "maximum": 365}}, ("job",)),
     "annotations": _RO},
    {"name": "construction_daily_logs", "title": "Construction Daily Logs",
     "description": "One job's daily logs, newest first: weather, crew size, hours worked (never pay), who filed it, notes, subs on "
                    "site, how many files. Never another person's unsent draft.",
     "inputSchema": _obj({
         "job": _JOB, "from": _DAY, "to": _DAY,
         "limit": {"type": "integer", "minimum": 1, "maximum": 30, "description": "How many logs, 30 at most (default 10)."},
         "offset": _OFFSET}, ("job",)),
     "annotations": _RO},
]
READS = {t["name"] for t in READ_TOOLS}


# ── The door ─────────────────────────────────────────────────────────────────

def _jobs(user: dict, db: Session) -> list:
    """Every job this person may read, by Construction's own rule (ONE read)."""
    from routers import construction as C
    rows = C._visible_projects(db, user)
    if not rows:
        raise HTTPException(403, NO_JOBS)
    return rows


def hidden(names, user: dict, db: Session) -> set:
    """Of these tools, the Construction ones this person must not be shown."""
    mine = {n for n in names if n in READS}
    if not mine:
        return set()
    try:
        _jobs(dict(user), db)
        return set()
    except HTTPException:
        return mine


def _job(ref, user: dict, db: Session):
    """One job the caller may read, by id, else by name. A name that fits
    several is refused with the candidates - never guessed."""
    rows, ref = _jobs(user, db), str(ref or "").strip()
    words = ref.casefold().split()
    if not words:
        raise HTTPException(404, NOT_FOUND)
    hits = ([p for p in rows if p.id == ref]
            or [p for p in rows if (p.name or "").strip().casefold() == ref.casefold()]
            or [p for p in rows if all(w in (p.name or "").casefold() for w in words)])
    if not hits:
        raise HTTPException(404, NOT_FOUND)
    if len(hits) > 1:
        hits.sort(key=lambda p: (p.name or "").lower())
        raise HTTPException(409, "More than one job fits that name. Ask which one, then send its id: "
                            + "; ".join(f"{p.name} (id {p.id})" for p in hits[:NAMES_MAX])
                            + (f"; and {len(hits) - NAMES_MAX} more" if len(hits) > NAMES_MAX else ""))
    return hits[0]


# ── Shared reads (each ONE statement for every job on the page) ──────────────

def _cut(text, n: int) -> str:
    """Words somebody typed, scrubbed as Asset Management's are (nexus_mcp_scrub.py), then cut to `n`."""
    text = scrub(str(text or "").strip())
    return text if len(text) <= n else text[:n].rstrip() + "..."


def _status(p) -> str:
    return "archived" if (p.archived or p.status == "archived") else (p.status or "active")


def _places(jobs: list, user: dict, db: Session) -> tuple:
    """({company id: name}, {property id: name}). A property is named only for
    someone who could see it in Asset Management: a private one, or one
    outside the caller's asset scope, stays blank."""
    import property_links
    E, A = models.HrEntity, models.PropertyAsset
    cids = sorted({p.company_id for p in jobs if p.company_id})
    pids = sorted({p.property_id for p in jobs if p.property_id})
    cos = dict(db.query(E.id, E.name).filter(E.id.in_(cids)).all()) if cids else {}
    props = {}
    if pids:
        allowed = property_links.asset_scope(db, user)
        props = {a.id: property_links.display_name(a) for a in db.query(A).filter(A.id.in_(pids)).all()
                 if property_links.viewable(a, user) and not (a.payload or {}).get("deleted")
                 and property_links.in_scope(a, allowed)}
    return cos, props


def _open_punch(jobs: list, db: Session) -> dict:
    """{job id: open punch items}: each job's Punch section, then the tasks
    in them not completed - what construction_tasks.punch_counts calls open,
    counted for a page of jobs in two reads (the Punch tab's own read is a
    dozen statements a job)."""
    import construction_tasks
    by_tp = {p.task_project_id: p.id for p in jobs if (p.task_project_id or "")}
    if not by_tp:
        return {}
    S, T = models.TaskSection, models.Task
    # The Punch section by the id each job keeps (12/29/2026); by name only
    # for a job from before it kept one.
    secs: dict = {p.task_project_id: p.punch_section_id for p in jobs
                  if (p.task_project_id or "") and (getattr(p, "punch_section_id", "") or "")}
    unknown = sorted(set(by_tp) - set(secs))
    for s in (db.query(S).filter(S.project_id.in_(unknown)).all() if unknown else []):
        if (s.name or "").strip().lower() == construction_tasks.PUNCH.lower():
            secs.setdefault(s.project_id, s.id)
    if not secs:
        return {}
    rows = (db.query(T.project_id, func.count(T.id))
            .filter(T.project_id.in_(sorted(secs)), T.section_id.in_(sorted(secs.values())), T.completed.isnot(True))
            .group_by(T.project_id).all())
    return {by_tp[tp]: int(n) for tp, n in rows}


def _row(p, names: dict, cos: dict, props: dict, open_punch: int) -> dict:
    import construction_tasks
    from routers import construction as C
    sup = (getattr(p, "superintendent_email", "") or "").strip().lower()
    return {"id": p.id, "name": p.name or "", "type": construction_tasks.job_type_of(p), "status": _status(p),
            "company": cos.get(p.company_id or "", ""), "property": props.get(p.property_id or "", ""),
            "targetFinish": (p.target_finish_on or "")[:10],
            "superintendent": (names.get(sup) or sup) if sup else "",
            "managers": [names.get(e) or e for e in sorted(C._emails(p.manager_emails))],
            "openPunchItems": int(open_punch or 0)}


def _people(jobs: list, db: Session, more=()) -> dict:
    import construction_company
    from routers import construction as C
    return construction_company.people_names(
        db, {e for p in jobs for e in C._emails(p.manager_emails) | {getattr(p, "superintendent_email", "") or ""}} | set(more))


def _log_rows(p, user: dict, db: Session, cut: int, frm: str = "", to: str = "", start: int = 0, limit: int = 5) -> tuple:
    """(rows, total): the Logs tab's own read (another person's draft left
    out, newest first), then one count of each shown log's files."""
    from routers import construction as C
    logs = C.list_logs(p.id, frm, to, user=user, db=db)
    page = logs[start:start + limit]
    M, ids = models.ConstructionMedia, [lg["id"] for lg in page]
    files = dict(db.query(M.daily_log_id, func.count(M.id)).filter(M.daily_log_id.in_(ids), M.deleted_at == "")
                 .group_by(M.daily_log_id).all()) if ids else {}
    return [{"date": lg["logDate"], "status": lg["status"], "filedBy": lg["authorName"] or lg["authorEmail"] or "",
             "weather": _cut(lg["weather"], 200), **({"temperatureF": lg["temperatureF"]} if lg["temperatureF"] else {}),
             "crewSize": lg["crewSize"], "hoursWorked": lg["hoursWorked"], "notes": _cut(lg["notes"], cut),
             "subsOnSite": [{"name": _cut(s.get("name"), 120), "headcount": int(s.get("headcount") or 0),
                             "hours": float(s.get("hours") or 0)} for s in lg["subs"] if isinstance(s, dict)],
             "files": int(files.get(lg["id"]) or 0)} for lg in page], len(logs)


def _records(p, db: Session) -> list:
    """The job's permits and inspections as its Closeout tab words them."""
    import construction_closeout as cx
    R = models.ConstructionCloseoutRecord
    return [cx.record_to_dict(r) for r in db.query(R).filter(R.project_id == p.id, R.deleted_at == "",
                                                              R.kind.in_(("permit", "inspection"))).all()]


def _coming_up(r: dict, today: str) -> bool:
    """construction_closeout.inspection_summary's "ahead": scheduled today or later, no result yet."""
    import construction_closeout as cx
    return bool(r["dueOn"]) and r["dueOn"][:10] >= today and r["result"] in cx._OPEN


# ── The tools ────────────────────────────────────────────────────────────────

def construction_jobs(args: dict, user: dict, db: Session) -> dict:
    import construction_tasks
    user = dict(user)
    jobs = _jobs(user, db)
    cos, props = _places(jobs, user, db)
    want, kind = args.get("status") or "live", args.get("type") or ""
    words = (args.get("query") or "").casefold().split()

    def keep(p) -> bool:
        if kind and construction_tasks.job_type_of(p) != kind:
            return False
        if want != "all" and _status(p) not in (LIVE if want == "live" else (want,)):
            return False
        hay = " ".join((p.name or "", cos.get(p.company_id or "", ""), props.get(p.property_id or "", ""))).casefold()
        return all(w in hay for w in words)

    hits = sorted((p for p in jobs if keep(p)), key=lambda p: ((p.name or "").lower(), p.id))
    limit, start = int(args.get("limit") or 10), int(args.get("offset") or 0)
    page = hits[start:start + limit]
    names, punch = _people(page, db), _open_punch(page, db)
    return {"jobs": [_row(p, names, cos, props, punch.get(p.id, 0)) for p in page], "total": len(hits),
            "next_offset": start + limit if start + limit < len(hits) else None}


def construction_job(args: dict, user: dict, db: Session) -> dict:
    import construction_company
    import construction_health
    import construction_tasks
    from routers import construction_drawings as DR
    from routers import construction_jobs as J
    from routers import construction_subs as SUBS
    user = dict(user)
    p = _job(args.get("job"), user, db)
    cos, props = _places([p], user, db)
    today = construction_company.local_today(db, p).isoformat()
    punch = J._project_view(db, p, user).get("punch") or {}         # the Punch tab's own counts
    moves = construction_health.target_moves(db, p)
    recs = _records(p, db)
    subs = SUBS._subs_out(db, p, user)["subs"]
    sheets = [d for d in DR._out(db, p, user)["drawings"] if d["status"] == "current"]
    logs, log_total = _log_rows(p, user, db, 800)
    names = _people([p], db, {(m["by"] or "").lower() for m in moves})
    return {
        **_row(p, names, cos, props, punch.get("open", 0)),
        "start": (p.start_on or "")[:10], "units": p.units or 0, "squareFeet": p.square_feet or 0,
        "description": _cut(p.description, 2000), "today": today,
        "targetFinishMoves": [{"from": (m["from"] or "")[:10], "to": (m["to"] or "")[:10], "reason": _cut(m["reason"], 500),
                               # The jobsite's own day, never UTC's (12/29/2026).
                               "on": construction_tasks._job_day(db, p, m["at"] or ""),
                               "by": names.get((m["by"] or "").lower()) or m["by"] or ""}
                              for m in moves],
        "counts": {"punchOpen": punch.get("open", 0), "punchWaitingToBeVerified": punch.get("done", 0),
                   "punchVerified": punch.get("verified", 0),
                   "inspectionsComingUp": len([r for r in recs if r["kind"] == "inspection" and _coming_up(r, today)]),
                   "inspections": len([r for r in recs if r["kind"] == "inspection"]),
                   "permits": len([r for r in recs if r["kind"] == "permit"]),
                   "subsOnTheJob": len(subs), "drawingSheets": len(sheets), "dailyLogs": log_total},
        "subs": [{"name": s["compliance"]["vendorName"] or NO_NAME, "trade": _cut(s["trade"], 120),
                  "papers": s["compliance"]["state"]} for s in subs],
        "newestDailyLogs": logs,
        "note": "No dollar figures, files or change orders here: those are read in Construction in Nexus.",
    }


def construction_punch(args: dict, user: dict, db: Session) -> dict:
    from routers import construction_jobs as J
    user = dict(user)
    p = _job(args.get("job"), user, db)
    view = J._project_view(db, p, user)                              # the Punch tab's own read
    sec, ver, meta = view.get("punchSectionId") or "", view.get("verifiedStatusId") or "", view.get("punchMeta") or {}

    def state(t: dict) -> str:
        return "verified" if ver and t.get("status") == ver else ("done" if t.get("completed") else "open")

    want = args.get("state") or "all"
    items = [(state(t), t) for t in view.get("tasks") or [] if sec and t.get("sectionId") == sec]
    items = sorted((i for i in items if want in ("all", i[0])),
                   key=lambda i: (("open", "done", "verified").index(i[0]), (i[1].get("dueOn") or "9999")[:10],
                                  (i[1].get("title") or "").lower()))
    limit, start = int(args.get("limit") or 25), int(args.get("offset") or 0)
    page = items[start:start + limit]
    V = models.VendorCompliance
    vids = sorted({(meta.get(t["id"]) or {}).get("subVendorId") or "" for _, t in page} - {""})
    vendors = dict(db.query(V.vendor_id, V.vendor_name).filter(V.vendor_id.in_(vids)).all()) if vids else {}

    def sub(t: dict) -> str:
        vid = (meta.get(t["id"]) or {}).get("subVendorId") or ""
        return (vendors.get(vid) or NO_NAME) if vid else ""

    return {"job": p.name or "", "counts": view.get("punch") or {"open": 0, "done": 0, "verified": 0, "total": 0},
            "items": [{"id": t["id"], "code": t.get("code") or "", "title": _cut(t.get("title"), 300), "state": st,
                       "assignedTo": [n or e for e, n in (t.get("assigneeNames") or {}).items()],
                       "sub": sub(t), "dueOn": (t.get("dueOn") or "")[:10], "open": SRC.task_link(t["id"])} for st, t in page],
            "total": len(items), "next_offset": start + limit if start + limit < len(items) else None}


def construction_inspections(args: dict, user: dict, db: Session) -> dict:
    import construction_company
    user = dict(user)
    p = _job(args.get("job"), user, db)
    day = construction_company.local_today(db, p)
    today, rows = day.isoformat(), _records(p, db)
    if args.get("days"):
        end = (day + timedelta(days=int(args["days"]))).isoformat()
        rows = [r for r in rows if today <= (r["dueOn"] or "")[:10] <= end]
    ahead = sorted((r for r in rows if _coming_up(r, today)), key=lambda r: r["dueOn"])
    rest = sorted((r for r in rows if not _coming_up(r, today)), key=lambda r: r["dueOn"] or r["dateOn"] or "", reverse=True)
    return {"job": p.name or "", "today": today, "total": len(rows),
            "records": [{"kind": r["kind"], "name": _cut(r["title"], 300) or r["kind"].title(),
                         "scheduledOn": (r["dueOn"] or "")[:10], "doneOn": (r["dateOn"] or "")[:10],
                         "result": r["result"] or "pending", "comingUp": _coming_up(r, today),
                         "notes": _cut(r["notes"], 500), "documents": 1 if r["docUrl"] else 0} for r in ahead + rest]}


def construction_daily_logs(args: dict, user: dict, db: Session) -> dict:
    user = dict(user)
    p = _job(args.get("job"), user, db)
    limit, start = int(args.get("limit") or 10), int(args.get("offset") or 0)
    rows, total = _log_rows(p, user, db, 1500, args.get("from") or "", args.get("to") or "", start, limit)
    return {"job": p.name or "", "logs": rows, "total": total,
            "next_offset": start + limit if start + limit < total else None}


RUN = {"construction_jobs": construction_jobs, "construction_job": construction_job,
       "construction_punch": construction_punch, "construction_inspections": construction_inspections,
       "construction_daily_logs": construction_daily_logs}
