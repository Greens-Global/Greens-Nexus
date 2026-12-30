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
    """A permit number as it is compared: letters and digits only. Words with
    no digit in them ("N/A", "TBD") are not a number and match nothing."""
    k = re.sub(r"[^a-z0-9]", "", str(v or "").lower())
    return k if re.search(r"\d", k) else ""


def numbers(rows: list) -> dict:
    """{number key: [row]}: the permit rows that carry a number, by it."""
    out: dict = {}
    for x in rows or []:
        if isinstance(x, dict):
            n = number_key(x.get(columns([x])["number"]))
            if n:
                out.setdefault(n, []).append(x)
    return out


def _says(row: dict) -> str:
    """One permit in words: "South Patio, Issued, expires 02/02/2027"."""
    cols = columns([row])
    end = _iso(row.get(cols["expiration"]))
    return ", ".join(x for x in (str(row.get(cols["type"]) or "").strip(), str(row.get(cols["status"]) or "").strip(),
                                 f"expires {_us(end)}" if end else "") if x)


def newly_doubled(before: list, after: list) -> str:
    """The permit a save would put on a property a second time, as typed; ""
    when it would not. Only a NEW double is caught: a list that already holds
    one can still be saved (Neil, 12/27/2026: "it should say this already
    exists")."""
    had = numbers(before)
    for n, rows in numbers(after).items():
        if len(rows) > max(1, len(had.get(n, []))):
            return str(rows[-1].get(columns([rows[-1]])["number"]) or "").strip()
    return ""


def already(db, user: dict, job, number: str, skip: str = "") -> str:
    """Why this permit may not be added to (or renumbered on) `job`: what is
    already there, in words. "" when it may. The property's own permit is no
    reason on an add - the job takes that row on (own_twin) - so the caller
    passes `skip` only when a record already on the job changes its number."""
    n = number_key(number)
    if not n:
        return ""
    C, P = models.ConstructionCloseoutRecord, models.ConstructionProject
    typed = str(number or "").strip()
    for x in db.query(C).filter(C.project_id == job.id, C.kind == "permit", C.deleted_at == "").all():
        if x.id != skip and number_key(x.number) == n:
            words = ", ".join(w for w in ((x.title or "").strip(), status_words(x),
                                          f"expires {_us(x.end_on)}" if (x.end_on or "").strip() else "") if w)
            return f"Permit {typed} is already on this job: {words}. Edit that one instead."
    pid = (job.property_id or "").strip()
    prop = db.get(models.PropertyAsset, pid) if pid else None
    rows = [x for x in numbers((prop.payload or {}).get("permits") or []).get(n, [])
            if x.get("id") != f"cx-{skip}"] if prop is not None else []
    for x in rows:
        if str(x.get("id") or "").startswith("cx-"):
            rec = db.get(C, str(x["id"])[3:])
            other = db.get(P, rec.project_id) if rec is not None else None
            from routers.construction import _may_read
            where = f"the job {other.name}" if other is not None and _may_read(db, user, other) else "another job"
            return f"Permit {typed} is already on this property, on {where}: {_says(x)}."
    if rows and (skip or len(rows) > 1):
        return (f"Permit {typed} is already on this property: {_says(rows[0])}." if skip else
                f"Permit {typed} is on this property's list {len(rows)} times. Remove the extra one in Asset Management first.")
    return ""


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


def known(r, cols: dict, had: dict | None = None) -> dict:
    """What the job's record SAYS about a permit the property already lists
    (12/29/2026: "Add to This Job" turned a Finaled permit to Pending, and a
    later save with the agency left blank erased the county). A blank on the
    job is not a statement, so it is left out - title, number, agency and
    expiration alike. The status is written only from something the job has
    of its own: a result always (Finaled, Failed, Partial, Pending); an
    issue date makes it "Issued" only where the property's row (`had`) has
    no status to lose."""
    out = {cols["number"]: (r.number or "").strip(), cols["type"]: (r.title or "").strip(),
           cols["agency"]: (r.ahj or "").strip(),
           cols["expiration"]: _us(r.end_on) if (r.end_on or "").strip() else ""}
    res = (r.result or "").strip()
    if res in STATUS:
        out[cols["status"]] = STATUS[res]
    elif (r.date_on or "").strip() and not str((had or {}).get(cols["status"]) or "").strip():
        out[cols["status"]] = "Issued"
    return {k: v for k, v in out.items() if v}


NOTES = re.compile(r"^notes?$", re.I)


def own_twin(rows: list, r) -> Optional[int]:
    """Where the property's OWN row for this permit is, by permit number
    (12/27/2026: GS Temecula's eight permits were typed in again and stood on
    the list twice). None when there is none, or more than one - never a guess."""
    n = number_key(r.number)
    if not n:
        return None
    hits = [i for i, x in enumerate(rows) if not str(x.get("id") or "").startswith("cx-")
            and number_key(x.get(columns([x])["number"])) == n]
    return hits[0] if len(hits) == 1 else None


def merged(own: dict, r, prop_id: str) -> dict:
    """The property's own row carrying the job's permit: every column of its
    own stays, what the job knows wins (known()), a blank on the job erases
    nothing, and a note only the job has is added to the one that was there."""
    vals = known(r, columns([own]), own)
    out = {**own, **vals, "id": row_id(r), "propertyId": prop_id}
    note = " ".join((r.notes or "").split())
    key = next((k for k in own if NOTES.search(k)), "Notes")
    had = str(own.get(key) or "").strip()
    plain = lambda v: re.sub(r"[^a-z0-9]", "", v.lower())   # noqa: E731
    if note and plain(note) not in plain(had):
        out[key] = f"{had}; {note}" if had else note
    return out


def next_list(rows: list, r, prop_id: str, remove: bool = False) -> tuple[list, Optional[dict], Optional[dict]]:
    """(the list after this permit's change, the row before, the row after).
    A permit the property already lists by number is that row, never a second
    one; taken off the job, that row goes back to being the property's own."""
    rows = [dict(x) for x in (rows or []) if isinstance(x, dict)]
    rid = row_id(r)
    at = next((i for i, x in enumerate(rows) if x.get("id") == rid), None)
    was = rows[at] if at is not None else None
    if remove:
        if at is None:
            return rows, None, None
        mark = (r.written or {}).get("permitList") or {}
        if "ownId" in mark:
            back = {**was, "id": mark["ownId"]} if mark["ownId"] else {k: v for k, v in was.items() if k != "id"}
            rows[at] = back
            return rows, was, back
        return rows[:at] + rows[at + 1:], was, None
    if at is None:
        twin = own_twin(rows, r)
        if twin is not None:
            was, now = rows[twin], merged(rows[twin], r, prop_id)
            rows[twin] = now
            return rows, was, now
    cols = columns(rows if was is None else [was, *rows])
    if was is not None and "ownId" in ((r.written or {}).get("permitList") or {}):
        # The property's own row, carried by the job: the edit path keeps the
        # add path's rule - a blank on the job erases nothing of the property's.
        now = {**was, **known(r, cols, was), "id": rid, "propertyId": prop_id}
    else:
        # A row the job made: it mirrors the job's record, blanks and all.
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


INSPECTION_FIELDS = {"type": "Inspection", "vendor": "Agency / Vendor", "lastCompleted": "Last Completed",
                     "nextDue": "Next Due", "notes": "Notes", "ahjRequired": "Agency Required"}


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
    swap, keeps = None, {k: v for k, v in ((r.written or {}).get("permitList") or {}).items() if k == "ownId"}
    if kind == "permit":
        rows, was, now = next_list(payload.get("permits") or [], r, prop.id, remove=remove)
        changes = _changes(was, now)
        action = "removed" if now is None else ("added" if was is None else "edited")
        if was is not None and now is not None and was.get("id") != now.get("id"):
            # The property's own row taken onto the job, or handed back.
            swap = {"was": was, "now": now}
            keeps = {} if remove else {"ownId": str(was.get("id") or "")}
            changes = changes or [{"field": "Job", "from": (job.name or "") if remove else "", "to": "" if remove else (job.name or "")}]
        ch = pa.Changes(properties=pa.RowOps(upsert=[{**payload, "id": prop.id, "permits": rows,
                                                      "_rev": prop.updated_at or None}])) if changes else None
        section = "Permit"
        item = " ".join(x for x in ("Permit", (r.number or "").strip(), "-" if (r.title or "").strip() else "",
                                    (r.title or "").strip()) if x)
    else:
        ch, action, changes = _inspection_ops(db, pa, job, r, remove)
        section, item, target = "Inspections", (r.title or "Inspection"), row_id(r)
    if ch is None:
        mark = {"id": row_id(r), "at": _now(), "by": email, **keeps}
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
        out = pa.post_job_records(ch, db, user, prop.id, job_rows, swaps=[swap] if swap else [])
    except HTTPException as e:   # refused before anything changed
        mark = {"error": str(e.detail), **{k: v for k, v in keeps.items() if swap is None}}
        keep(mark)
        return mark
    if target in (out.get("conflicts") or []):
        mark = {"error": "Someone changed it in Asset Management at the same time - save it again.",
                **{k: v for k, v in keeps.items() if swap is None}}
    else:
        refused = [x for x in out.get("refused") or [] if x.get("id") == target]
        mark = ({"error": refused[0].get("message") or "Asset Management did not take the change."} if refused
                else {"id": row_id(r), "at": _now(), "by": email, **keeps})
    keep(mark)
    return mark


MERGED_MARK = "construction.doubled_permits_merged_2026_12_27"


def merge_doubled_once(db) -> Optional[int]:
    """The permits that stand on a property twice - the property's own row
    and the one a job added - become one row (Neil, 12/27/2026: "Yes", keeping
    every note and date). Through Asset Management's own save, one Activity Log
    line per permit with each value before and after; a permit whose number
    matches more than one row is left alone. Runs once; None after that."""
    if db.query(models.NexusSetting).filter(models.NexusSetting.key == MERGED_MARK).first() is not None:
        return None
    from routers import property_assets as pa
    C, P = models.ConstructionCloseoutRecord, models.ConstructionProject
    by_prop: dict = {}
    for r, pid, job in (db.query(C, P.property_id, P.name).join(P, P.id == C.project_id)
                        .filter(C.kind == "permit", C.deleted_at == "", P.property_id != "").order_by(C.created_at).all()):
        by_prop.setdefault(pid, []).append((r, job or ""))
    done = 0
    for pid, recs in by_prop.items():
        prop = db.get(models.PropertyAsset, pid)
        payload = dict(prop.payload or {}) if prop is not None else {}
        if prop is None or payload.get("deleted"):
            continue
        rows = [dict(x) for x in payload.get("permits") or [] if isinstance(x, dict)]
        swaps, logs, marks = [], [], []
        for r, job in recs:
            at = next((i for i, x in enumerate(rows) if x.get("id") == row_id(r)), None)
            twin = own_twin(rows, r)
            if at is None or twin is None:
                continue
            own, now = rows[twin], merged(rows[twin], r, pid)
            rows[twin] = now
            del rows[at]
            swaps.append({"was": own, "now": now})
            marks.append((r.id, str(own.get("id") or "")))
            logs.append({"id": f"cxmerge-{r.id}", "ts": _now(), "user": "Nexus", "section": "Permit",
                         "property": payload.get("name") or prop.name or "", "propertyId": pid, "action": "edited",
                         "item": f"Permit {r.number}", "changes": _changes(own, now),
                         "reason": f"Two rows for one permit made one, from the job {job}".strip()})
        if not swaps:
            continue
        by = (recs[0][0].created_by or "").lower()
        ch = pa.Changes(properties=pa.RowOps(upsert=[{**payload, "id": pid, "permits": rows, "_rev": prop.updated_at or None}]),
                        logs=pa.LogOps(append=logs))
        out = pa.post_job_records(ch, db, {"email": by}, pid, {row_id(r) for r, _j in recs}, swaps=swaps)
        if pid in (out.get("conflicts") or []) or any(x.get("id") == pid for x in out.get("refused") or []):
            print(f"[construction-permits] {pid}: not merged, tried again at the next start")
            return done
        for rid, own_id in marks:
            r = db.get(C, rid)
            _mark(r, {"id": row_id(r), "at": _now(), "by": by, "ownId": own_id})
        done += len(marks)
    db.add(models.NexusSetting(key=MERGED_MARK, value=str(done)))
    db.commit()
    return done
