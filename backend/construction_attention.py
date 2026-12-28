"""What a construction job needs (Construction, the 12/27/2026 pass).

GS Temecula read "On Track" with two milestones missed, 75% done where its
own dates expect 87%, and seven permits about to lapse: health only looked
AHEAD (the next milestone, RFIs), and nothing on the jobs list or a job's
Overview said the rest. ONE list, by rules (no AI), read by both: each line
is words, how bad it is, and the job tab that fixes it. The router passes
the jobs it already let the caller see; counts only, never a private task's
name. Batched - a fixed number of statements however many jobs.

Also who has been on site: the people whose Time Clock punches carry the job
in the last 7 days (hours stay on the Field tab).
"""
from __future__ import annotations

from datetime import date, timedelta

import models

PERMIT_DAYS = 60        # a permit is worth a line this long before it lapses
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


def permit_lines(permits: list, today: date) -> list:
    """The permits a manager acts on: lapsed, and lapsing within PERMIT_DAYS.
    `permits` is [(name, expires_on)] with the finaled ones left out."""
    out = []
    dated = [(n, _day(e)) for n, e in permits if _day(e)]
    gone = [x for x in dated if x[1] < today]
    if gone:
        out.append({"key": "permits_expired", "tone": "bad", "tab": "permits",
                    "text": f"{_n(len(gone), 'permit')} expired" if len(gone) > 1 else f"{gone[0][0] or 'A'} permit expired {_us(gone[0][1])}"})
    soon = sorted((x for x in dated if today <= x[1] <= today + timedelta(days=PERMIT_DAYS)), key=lambda x: x[1])
    if soon:
        first = soon[0][1]
        same = [x for x in soon if x[1] == first]
        days = (first - today).days
        when = f"{_us(first)}, {'today' if days == 0 else 'in ' + _n(days, 'day')}"
        out.append({"key": "permits_soon", "tone": "bad" if days <= 14 else "warn", "tab": "permits",
                    "text": f"{_n(len(same), 'permit expires', 'permits expire')} {when}"})
    return out


def for_jobs(db, jobs: list, today_of, health: dict) -> dict:
    """{job id: {"items": [{key, text, tone, tab}], "onSite": {people, last}}}"""
    ids = [p.id for p in jobs]
    if not ids:
        return {}
    T, C, L, V, TP = (models.Task, models.ConstructionCloseoutRecord, models.ConstructionJobLink,
                      models.VendorCompliance, models.TimePunch)
    by_tp = {p.task_project_id: p.id for p in jobs if (p.task_project_id or "")}
    todays = {p.id: today_of(p) for p in jobs}
    late, missed = {}, {}
    if by_tp:
        rows = (db.query(T.project_id, T.due_on, T.is_milestone, T.access_level)
                .filter(T.project_id.in_(sorted(by_tp)), T.completed.is_(False), T.due_on != "",
                        (T.parent_task_id == "") | (T.parent_task_id.is_(None))).all())
        for tp, due, ms, access in rows:
            pid, d = by_tp[tp], _day(due)
            if d is None or d >= todays[pid] or (access or "") == "private":
                continue
            side = missed if ms else late
            side[pid] = side.get(pid, 0) + 1
    permits, failed = {}, {}
    for r in db.query(C).filter(C.project_id.in_(ids), C.deleted_at == "", C.kind.in_(("permit", "inspection"))).all():
        if r.kind == "permit" and (r.result or "") != "passed":
            permits.setdefault(r.project_id, []).append((r.title or r.number or "", r.end_on or ""))
        elif r.kind == "inspection" and r.result == "failed":
            failed[r.project_id] = failed.get(r.project_id, 0) + 1
    import vendor_compliance
    links = db.query(L.project_id, L.ref_id).filter(L.project_id.in_(ids), L.kind == "sub", L.ended_at == "").all()
    papers = ({v.vendor_id: v for v in db.query(V).filter(V.vendor_id.in_(sorted({x[1] for x in links}))).all()}
              if links else {})
    lapsed = {}
    for pid, vendor in links:
        if vendor_compliance.state(papers.get(vendor), todays[pid])[0] in ("missing", "expired"):
            lapsed[pid] = lapsed.get(pid, 0) + 1
    since = min(todays.values()) - timedelta(days=6)
    crew: dict = {}
    for site, em, d in (db.query(TP.jobsite, TP.employee_email, TP.local_date)
                        .filter(TP.jobsite.in_([f"project-{i}" for i in ids]), TP.kind == "in",
                                TP.local_date >= since.isoformat(), (TP.voided == 0) | (TP.voided.is_(None))).all()):
        pid = site[len("project-"):]
        if d >= (todays[pid] - timedelta(days=6)).isoformat():
            crew.setdefault(pid, []).append(((em or "").lower(), d))
    out = {}
    for p in jobs:
        h, items = health.get(p.id) or {}, []
        if h.get("daysPastTarget"):
            items.append({"key": "late", "tone": "bad", "tab": "schedule", "text": f"{_n(h['daysPastTarget'], 'day')} past the target finish"})
        if missed.get(p.id):
            items.append({"key": "missed", "tone": "bad", "tab": "schedule", "text": f"{_n(missed[p.id], 'milestone')} missed"})
        items += permit_lines(permits.get(p.id, []), todays[p.id])
        if failed.get(p.id):
            items.append({"key": "failed", "tone": "bad", "tab": "permits", "text": f"{_n(failed[p.id], 'failed inspection')} to schedule again"})
        if h.get("overdueRfis"):
            items.append({"key": "rfis", "tone": "bad", "tab": "rfis", "text": f"{_n(h['overdueRfis'], 'RFI')} overdue"})
        if late.get(p.id):
            items.append({"key": "tasks", "tone": "warn", "tab": "schedule", "text": f"{_n(late[p.id], 'task')} overdue"})
        if lapsed.get(p.id):
            items.append({"key": "papers", "tone": "warn", "tab": "subs", "text": f"{_n(lapsed[p.id], 'sub')} with no current insurance on file"})
        here = crew.get(p.id, [])
        people, last = sorted({e for e, _d in here}), max((d for _e, d in here), default="")
        if here and (h.get("lastLogDate") or "") < last:
            days = len({d for _e, d in here if d > (h.get("lastLogDate") or "")})
            items.append({"key": "log", "tone": "warn", "tab": "log", "text": f"{_n(days, 'work day')} with no daily log in the last 7 days"})
        if h.get("noProperty"):
            items.append({"key": "property", "tone": "warn", "tab": "edit", "text": "Not linked to a property"})
        items.sort(key=lambda x: ORDER.get(x["tone"], 2))
        out[p.id] = {"items": items, "onSite": {"people": people, "last": last}}
    return out
