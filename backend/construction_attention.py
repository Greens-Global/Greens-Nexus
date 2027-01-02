"""What a construction job needs (Construction, the 12/27/2026 pass).

GS Temecula read "On Track" with two milestones missed, 75% done where its
own dates expect 87%, and seven permits about to lapse: health only looked
AHEAD (the next milestone, RFIs), and nothing on the jobs list or a job's
Overview said the rest. ONE list, by rules (no AI), read by both: each line
is words, how bad it is, and the job tab that fixes it. The router passes
the jobs it already let the caller see; counts only, never a task's name.
Which tasks count is construction_health.counted, the one rule health reads
too (top-level tasks). Batched - a fixed number of statements however many
jobs.

Also who has been on site: the people whose Time Clock punches carry the job
in the last 7 days (hours stay on the Field tab).

THE DAILY LOG LINE (12/29/2026) is the work days BEFORE the jobsite's today,
in the last 7, on which somebody clocked in at the job and no daily log was
submitted - each day named (`days`, newest first) so the screens can offer
"File 12/28/2026". Today never counts: the log is written at the end of the
day, and every job read "1 work day with no daily log" from its first punch
each morning. A day missed before a later log is still owed.
"""
from __future__ import annotations

from datetime import date, timedelta

import construction_health
import models

PERMIT_DAYS = 60        # a permit is worth a line this long before it lapses
LOG_DAYS = 7            # how far back a work day with no daily log is still said
ORDER = {"bad": 0, "warn": 1}


def _n(n: int, word: str, many: str = "") -> str:
    return f"{n} {word if n == 1 else (many or word + 's')}"


def _day(v):
    try:
        return date.fromisoformat(str(v or "")[:10])
    except ValueError:
        return None


def _us(d: date) -> str:
    return d.strftime("%m/%d/%Y")


def _permit_name(name: str) -> str:
    """'North Patio' -> 'North Patio permit'; 'Building Permit' stays as it is;
    no name -> 'A permit'."""
    name = " ".join((name or "").split())
    if not name:
        return "A permit"
    return name if name.lower().endswith("permit") else f"{name} permit"


def permit_lines(permits: list, today: date) -> list:
    """The permits a manager acts on: lapsed, and lapsing within PERMIT_DAYS.
    `permits` is [(name, expires_on)] with the finaled ones left out."""
    out = []
    dated = [(n, _day(e)) for n, e in permits if _day(e)]
    gone = [x for x in dated if x[1] < today]
    if gone:
        out.append({"key": "permits_expired", "tone": "bad", "tab": "permits",
                    "text": f"{_n(len(gone), 'permit')} expired" if len(gone) > 1
                    else f"{_permit_name(gone[0][0])} expired {_us(gone[0][1])}"})
    soon = sorted((x for x in dated if today <= x[1] <= today + timedelta(days=PERMIT_DAYS)), key=lambda x: x[1])
    if soon:
        first = soon[0][1]
        same = [x for x in soon if x[1] == first]
        days = (first - today).days
        when = f"{_us(first)}, {'today' if days == 0 else 'in ' + _n(days, 'day')}"
        out.append({"key": "permits_soon", "tone": "bad" if days <= 14 else "warn", "tab": "permits",
                    "text": f"{_n(len(same), 'permit expires', 'permits expire')} {when}"})
    return out


def log_line(worked: set, logged: set, today: date):
    """The daily log line for one job, or None. `worked` / `logged` are the
    ISO days somebody clocked in at the job / a log was submitted for."""
    first = (today - timedelta(days=LOG_DAYS)).isoformat()
    owed = sorted((d for d in worked if first <= d < today.isoformat() and d not in logged), reverse=True)
    if not owed:
        return None
    return {"key": "log", "tone": "warn", "tab": "log", "days": owed,
            "text": f"{_n(len(owed), 'work day')} with no daily log in the last {LOG_DAYS} days"}


def for_jobs(db, jobs: list, today_of, health: dict, reviewable=None, *, tasks=None, closeout=None,
             sub_links=None, papers=None, punches=None, logged=None, punch_waiting=None) -> dict:
    """{job id: {"items": [{key, text, tone, tab}], "onSite": {people, last}}}

    `reviewable` - the ids of the jobs the caller may review: only they are
    told how many punch items wait to be verified (it is theirs to do).

    A caller that already holds the rows passes them and that read is not
    made again (a job's own page has most of them in hand):
      tasks          the Task rows of these jobs' task projects
      closeout       the jobs' live ConstructionCloseoutRecord rows (any kind)
      sub_links      the jobs' live sub links (ConstructionJobLink rows, or
                     (job id, vendor id) pairs)
      papers         {vendor id: its VendorCompliance row} for those subs
      punches        [(jobsite key, email, local day)] - the live IN punches
                     at these jobsites over the last LOG_DAYS days and today
      logged         {job id: the days a log was submitted for} over the same days
      punch_waiting  {job id: punch items Done and not yet Verified}"""
    ids = [p.id for p in jobs]
    if not ids:
        return {}
    T, C, L, V, TP, DL = (models.Task, models.ConstructionCloseoutRecord, models.ConstructionJobLink,
                          models.VendorCompliance, models.TimePunch, models.ConstructionDailyLog)
    by_tp = {p.task_project_id: p.id for p in jobs if (p.task_project_id or "")}
    todays = {p.id: today_of(p) for p in jobs}
    late, missed = {}, {}
    if by_tp:
        if tasks is not None:
            rows = [(t.project_id, t.due_on, t.is_milestone, t.parent_task_id)
                    for t in tasks if not t.completed and (t.due_on or "") and t.project_id in by_tp]
        else:
            rows = (db.query(T.project_id, T.due_on, T.is_milestone, T.parent_task_id)
                    .filter(T.project_id.in_(sorted(by_tp)), T.completed.is_(False), T.due_on != "").all())
        for tp, due, ms, parent in rows:
            pid, d = by_tp[tp], _day(due)
            if d is None or d >= todays[pid] or not construction_health.counted(parent):
                continue
            side = missed if ms else late
            side[pid] = side.get(pid, 0) + 1
    permits, failed = {}, {}
    records = closeout if closeout is not None else (
        db.query(C).filter(C.project_id.in_(ids), C.deleted_at == "", C.kind.in_(("permit", "inspection"))).all())
    for r in records:
        if (getattr(r, "deleted_at", "") or "") or r.project_id not in todays:
            continue
        if r.kind == "permit" and (r.result or "") != "passed":
            permits.setdefault(r.project_id, []).append((r.title or r.number or "", r.end_on or ""))
        elif r.kind == "inspection" and r.result == "failed":
            failed[r.project_id] = failed.get(r.project_id, 0) + 1
    import vendor_compliance
    if sub_links is not None:
        links = [x if isinstance(x, tuple) else (x.project_id, x.ref_id) for x in sub_links
                 if isinstance(x, tuple) or ((x.kind or "") == "sub" and not (x.ended_at or ""))]
        links = [x for x in links if x[0] in todays]
    else:
        links = db.query(L.project_id, L.ref_id).filter(L.project_id.in_(ids), L.kind == "sub", L.ended_at == "").all()
    if papers is None:
        papers = ({v.vendor_id: v for v in db.query(V).filter(V.vendor_id.in_(sorted({x[1] for x in links}))).all()}
                  if links else {})
    lapsed = {}
    for pid, vendor in links:
        if vendor_compliance.state(papers.get(vendor), todays[pid])[0] in ("missing", "expired"):
            lapsed[pid] = lapsed.get(pid, 0) + 1
    since = (min(todays.values()) - timedelta(days=LOG_DAYS)).isoformat()
    crew: dict = {}
    if punches is None:
        punches = (db.query(TP.jobsite, TP.employee_email, TP.local_date)
                   .filter(TP.jobsite.in_([f"project-{i}" for i in ids]), TP.kind == "in",
                           TP.local_date >= since, (TP.voided == 0) | (TP.voided.is_(None))).all())
    for site, em, d in punches:
        if (d or "") >= since:
            crew.setdefault((site or "")[len("project-"):], []).append(((em or "").lower(), d or ""))
    if logged is None:
        logged = {}
        for pid, d in (db.query(DL.project_id, DL.log_date)
                       .filter(DL.project_id.in_(ids), DL.deleted_at == "", DL.status != "draft",
                               DL.log_date >= since).distinct().all()):
            logged.setdefault(pid, set()).add(d or "")
    waiting = dict(punch_waiting or {})
    mine = [p for p in jobs if p.id in set(reviewable or ())]
    if punch_waiting is not None:
        waiting = {k: v for k, v in waiting.items() if k in {p.id for p in mine}}
    elif mine:
        try:
            import construction_tasks
            waiting = construction_tasks.punch_waiting(db, mine) or {}
        except Exception as e:   # noqa: BLE001 - a count never stops the jobs list
            print(f"[construction] punch waiting: {e}")
    out = {}
    for p in jobs:
        h, items, today = health.get(p.id) or {}, [], todays[p.id]
        if h.get("daysPastTarget"):
            items.append({"key": "late", "tone": "bad", "tab": "schedule", "text": f"{_n(h['daysPastTarget'], 'day')} past the target finish"})
        # A job with no task project keeps its milestones in the old register,
        # which only health reads: whichever list holds them, they are said.
        gone = max(missed.get(p.id, 0), h.get("missedMilestones") or 0)
        if gone:
            items.append({"key": "missed", "tone": "bad", "tab": "schedule", "text": f"{_n(gone, 'milestone')} missed"})
        if h.get("slow"):
            items.append({"key": "slow", "tone": "warn", "tab": "schedule", "text": h["slow"][:1].upper() + h["slow"][1:]})
        items += permit_lines(permits.get(p.id, []), today)
        if failed.get(p.id):
            items.append({"key": "failed", "tone": "bad", "tab": "permits", "text": f"{_n(failed[p.id], 'failed inspection')} to schedule again"})
        if h.get("overdueRfis"):
            items.append({"key": "rfis", "tone": "bad", "tab": "rfis", "text": f"{_n(h['overdueRfis'], 'RFI')} overdue"})
        if late.get(p.id):
            items.append({"key": "tasks", "tone": "warn", "tab": "schedule", "text": f"{_n(late[p.id], 'task')} overdue"})
        if waiting.get(p.id):
            n = int(waiting[p.id])
            items.append({"key": "punch", "tone": "warn", "tab": "punch",
                          "text": f"{_n(n, 'punch item waits', 'punch items wait')} to be verified"})
        if lapsed.get(p.id):
            items.append({"key": "papers", "tone": "warn", "tab": "subs", "text": f"{_n(lapsed[p.id], 'sub')} with papers out of date"})
        week = (today - timedelta(days=LOG_DAYS - 1)).isoformat()      # who was on site: 7 days, today included
        here = [(e, d) for e, d in crew.get(p.id, []) if week <= d <= today.isoformat()]
        people, last = sorted({e for e, _d in here}), max((d for _e, d in here), default="")
        owed = log_line({d for _e, d in crew.get(p.id, [])}, set(logged.get(p.id) or ()), today)
        if owed:
            items.append(owed)
        if h.get("noProperty"):
            items.append({"key": "property", "tone": "warn", "tab": "edit", "text": "Not linked to a property"})
        items.sort(key=lambda x: ORDER.get(x["tone"], 2))
        out[p.id] = {"items": items, "onSite": {"people": people, "last": last}}
    return out
