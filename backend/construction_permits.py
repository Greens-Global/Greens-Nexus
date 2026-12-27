"""A job's permits ARE the property's permit list (Neil, 12/04/2026, plan
https://claude.ai/artifact/42b1pfYfdYoDoRzycPSDBX, Round Two item 6 -
decision 1: "Yes", one list, owned by the property in Asset Management).

A permit added or changed on a job's Permits And Inspections tab is written,
as the person who saved it, into its property's permit matrix (the property
row's `permits` list in Asset Management, the rows the Development tab, the
Overview and Critical Items read) - one row per job permit, id
`cx-<record id>`, through Asset Management's own per-row save (post_changes,
the property row with its _rev, one "Permit" Activity Log line). Nothing
else in that list is touched: the matrix keeps its own columns, and the job
writes only the five it owns (what it is, its number, the authority, the
status and the expiration), under the column names the property's list
already uses (the same patterns as criticalItems.js PERMIT_KEYS), else the
defaults below. A column the job does not own ("Ball in court", notes) is
the property's and is kept as it stands.

Who: anyone who may add records on the job (Neil, 12/04/2026: "Construction
should be able to add and edit permits that's fine") - no Asset Management
edit grant needed. The write is Asset Management's own save in a narrow mode
(property_assets.post_job_records): the job's own property row, changed only
in its own cx- permit rows, and its own cx- rows in the property's
Inspections - nothing else. Inspections go the same way: each inspection
on the job is the row closeout always wrote (construction_closeout.asset_row),
now from day one, kept in step with its result. When it cannot land - someone
changed the row at the same moment - the job keeps the permit and says why
on it (`written.permitList.error`); the next save tries again. Taking a permit off the job takes
its row off the property's list. Nothing here is AI, and nothing writes the
list by itself.
"""
from __future__ import annotations

import re
import uuid
from datetime import datetime, timezone
from typing import Optional

from fastapi import HTTPException

import models

# Asset Management's own column patterns (frontend/src/asset/lib/criticalItems.js PERMIT_KEYS).
PATTERNS = {
    "type": re.compile(r"^(permit\s*/\s*approval(\s*type)?|permit type|type)$", re.I),
    "number": re.compile(r"^permit\s*(no|number|#)\.?$", re.I),
    # Never "Agency Contact": production kept a phone number there and the
    # county was written over it (12/27/2026).
    "agency": re.compile(r"^(?!.*contact).*(jurisdiction|agency)", re.I),
    "status": re.compile(r"^(permit\s*)?status$", re.I),
    "expiration": re.compile(r"expir", re.I),
}
DEFAULTS = {"type": "Permit / Approval Type", "number": "Permit No.", "agency": "Jurisdiction / Agency",
            "status": "Permit Status", "expiration": "Permit Expiration Date"}
STATUS = {"passed": "Finaled", "failed": "Failed", "partial": "Partial", "pending": "Pending"}


def row_id(r) -> str:
    return f"cx-{r.id}"


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _us(day: str) -> str:
    try:
        return datetime.fromisoformat(str(day)[:10]).strftime("%m/%d/%Y")
    except ValueError:
        return str(day or "")


def columns(rows: list) -> dict:
    """{part: column name}: the list's own column for each part the job owns,
    else the default. The first column (in list order) that matches wins."""
    keys: list = []
    for row in rows or []:
        for k in (row or {}):
            if k not in ("id", "propertyId") and k not in keys:
                keys.append(k)
    out = {}
    for part, rx in PATTERNS.items():
        out[part] = next((k for k in keys if rx.search(k) and k not in out.values()), DEFAULTS[part])
    return out


def number_key(v) -> str:
    """A permit number as it is compared: letters and digits only."""
    return re.sub(r"[^a-z0-9]", "", str(v or "").lower())


def _iso(v) -> str:
    text = str(v or "").strip()
    for fmt, cut in (("%Y-%m-%d", 10), ("%m/%d/%Y", 10)):
        try:
            return datetime.strptime(text[:cut], fmt).date().isoformat()
        except ValueError:
            continue
    return ""


def not_on_job(rows: list, recs: list) -> list:
    """The property's permits the job does not carry, by permit number:
    [{number, title, ahj, dateOn, endOn, status, notes}], for Add to This Job."""
    have = {number_key(r.number) for r in recs if r.kind == "permit" and number_key(r.number)}
    out, seen = [], set()
    for x in rows or []:
        if not isinstance(x, dict) or str(x.get("id") or "").startswith("cx-"):
            continue
        cols = columns([x])
        n = number_key(x.get(cols["number"]))
        if not n or n in have or n in seen:
            continue
        seen.add(n)
        issued = next((v for k, v in x.items() if re.search(r"issu", k, re.I)), "")
        note = next((v for k, v in x.items() if re.search(r"^notes?$", k, re.I)), "")
        out.append({"number": str(x.get(cols["number"]) or "").strip(), "title": str(x.get(cols["type"]) or "").strip(),
                    "ahj": str(x.get(cols["agency"]) or "").strip(), "dateOn": _iso(issued),
                    "endOn": _iso(x.get(cols["expiration"])), "status": str(x.get(cols["status"]) or "").strip(),
                    "notes": str(note or "").strip()})
    return out


def status_words(r) -> str:
    res = (r.result or "").strip()
    if res in STATUS:
        return STATUS[res]
    return "Issued" if (r.date_on or "").strip() else "Pending"


def values(r, cols: dict) -> dict:
    return {cols["type"]: (r.title or "").strip() or "Permit", cols["number"]: (r.number or "").strip(),
            cols["agency"]: (r.ahj or "").strip(), cols["status"]: status_words(r),
            cols["expiration"]: _us(r.end_on) if (r.end_on or "").strip() else ""}


def next_list(rows: list, r, prop_id: str, remove: bool = False) -> tuple[list, Optional[dict], Optional[dict]]:
    """(the list after this permit's change, the row before, the row after)."""
    rows = [dict(x) for x in (rows or []) if isinstance(x, dict)]
    rid = row_id(r)
    at = next((i for i, x in enumerate(rows) if x.get("id") == rid), None)
    was = rows[at] if at is not None else None
    if remove:
        if at is None:
            return rows, None, None
        return rows[:at] + rows[at + 1:], was, None
    cols = columns(rows)
    now = {**(was or {}), **values(r, cols), "id": rid, "propertyId": prop_id}
    if at is None:
        rows.append(now)
    else:
        rows[at] = now
    return rows, was, now


def _changes(was: Optional[dict], now: Optional[dict]) -> list:
    keys = [k for k in {**(was or {}), **(now or {})} if k not in ("id", "propertyId")]
    return [{"field": k, "from": str((was or {}).get(k) or ""), "to": str((now or {}).get(k) or "")}
            for k in keys if str((was or {}).get(k) or "") != str((now or {}).get(k) or "")]


def _mark(r, mark: dict) -> None:
    w = dict(r.written or {})
    w["permitList"] = mark
    r.written = w


INSPECTION_FIELDS = {"type": "Inspection", "vendor": "Authority / Vendor", "lastCompleted": "Last Completed",
                     "nextDue": "Next Due", "notes": "Notes", "ahjRequired": "AHJ Required"}


def _inspection_ops(db, pa, job, r, remove: bool):
    """(Changes, log action, changes) for this inspection's row in the
    property's Inspections - the same row closeout writes (asset_row)."""
    import construction_closeout as cx
    rid = row_id(r)
    cur = db.get(models.PropertyRecord, rid)
    was = dict(cur.payload or {}) if cur is not None else None
    if remove:
        if cur is None:
            return None, "", []
        return (pa.Changes(inspections=pa.RowOps(delete=[rid], deleteRevs={rid: cur.updated_at or ""})),
                "removed", [{"field": "Inspection", "from": was.get("type") or "", "to": ""}])
    _, now = cx.asset_row(job, r)
    if was is not None:
        now = {**was, **now}
    changes = [{"field": INSPECTION_FIELDS.get(k, k), "from": str((was or {}).get(k) or ""), "to": str(now.get(k) or "")}
               for k in INSPECTION_FIELDS if str((was or {}).get(k) or "") != str(now.get(k) or "")]
    if not changes:
        return None, "", []
    row = {**now, "_rev": (cur.updated_at or None) if cur is not None else None}
    return pa.Changes(inspections=pa.RowOps(upsert=[row])), ("added" if was is None else "edited"), changes


def sync(db, user: dict, job, r, remove: bool = False) -> dict:
    """Write (or take off) this permit's row on the job's property permit
    list, or this inspection's row in the property's Inspections, as `user`.
    Never raises: returns and keeps the mark on the record - {id, at, by}
    when it landed, {error} when it did not. Commits through Asset
    Management's save when it writes."""
    kind = r.kind or ""
    if kind not in ("permit", "inspection"):
        return {}
    email = (user.get("email") or "").lower()
    pid = (job.property_id or "").strip()
    keep = (lambda m: None) if remove else (lambda m: _mark(db.get(models.ConstructionCloseoutRecord, r.id) or r, m))
    if not pid:
        mark = {"error": f"The job is not linked to a property - link one on Edit Job and its {kind}s go to the property."}
        keep(mark)
        return mark
    from routers import property_assets as pa
    import construction_property
    prop = db.get(models.PropertyAsset, pid)
    if prop is None or (prop.payload or {}).get("deleted"):
        mark = {"error": "The job's property is not in Asset Management."}
        keep(mark)
        return mark
    payload = dict(prop.payload or {})
    name = payload.get("name") or prop.name or ""
    target = prop.id
    if kind == "permit":
        rows, was, now = next_list(payload.get("permits") or [], r, prop.id, remove=remove)
        changes = _changes(was, now)
        action = "removed" if now is None else ("added" if was is None else "edited")
        ch = pa.Changes(properties=pa.RowOps(upsert=[{**payload, "id": prop.id, "permits": rows,
                                                      "_rev": prop.updated_at or None}])) if changes else None
        section = "Permit"
        item = " ".join(x for x in ("Permit", (r.number or "").strip(), "-" if (r.title or "").strip() else "",
                                    (r.title or "").strip()) if x)
    else:
        ch, action, changes = _inspection_ops(db, pa, job, r, remove)
        section, item, target = "Inspections", (r.title or "Inspection"), row_id(r)
    if ch is None:
        mark = {"id": row_id(r), "at": _now(), "by": email}
        keep(mark)
        return mark
    ch.logs = pa.LogOps(append=[{"id": f"cxlog-{uuid.uuid4().hex[:12]}", "ts": _now(),
                                 "user": construction_property._person(db, email), "section": section,
                                 "property": name, "propertyId": prop.id, "action": action, "item": item,
                                 "changes": changes, "reason": f"From the job {job.name or ''}".strip()}])
    db.flush()   # the save re-reads every row under its lock (expire_all): the job's own change goes first
    try:
        # The job is the authority (Neil, 12/04/2026: "Construction should be
        # able to add and edit permits"): anyone who may add records on the
        # job, through Asset Management's own save, its own rows only.
        job_rows = {row_id(x) for x in db.query(models.ConstructionCloseoutRecord).filter(
            models.ConstructionCloseoutRecord.project_id == job.id).all()} | {row_id(r)}
        out = pa.post_job_records(ch, db, user, prop.id, job_rows)
    except HTTPException as e:   # refused before anything changed
        mark = {"error": str(e.detail)}
        keep(mark)
        return mark
    if target in (out.get("conflicts") or []):
        mark = {"error": "Someone changed it in Asset Management at the same time - save it again."}
    else:
        refused = [x for x in out.get("refused") or [] if x.get("id") == target]
        mark = ({"error": refused[0].get("message") or "Asset Management did not take the change."} if refused
                else {"id": row_id(r), "at": _now(), "by": email})
    keep(mark)
    return mark
