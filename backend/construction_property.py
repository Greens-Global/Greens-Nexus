"""A job and its property, closer (Neil, 12/04/2026, plan
https://claude.ai/artifact/42b1pfYfdYoDoRzycPSDBX, Round One).

The property in Asset Management already knows where it is (its Google Maps
point, `geo`, placed by the server - asset_geocode), how big it is and which
ledger entity it books to (`entityCode`, Link to the Ledger). A job on it
should not ask for those again:

  place      A job made on a property, or linked to one, with no jobsite of
             its own (no address and no point) takes the property's address
             and point. A job that names its own jobsite (a pad down the road)
             keeps it. Filled once, never kept in step.
  facts      Units, square feet and the ledger entity are OFFERED on Edit Job
             ("Use the Property's 412") - never copied silently: a job's
             units can be an addition, not the whole property.
  activity   The job leaves one line on the property's Activity Log when it is
             made on (or linked to) the property, when its Target Finish moves
             (with the reason) and when it is closed out. Append only, written
             straight to the log as the person who did it - section
             "Construction", which Asset Management never offers to undo.

Nothing here writes the property itself.
"""
from __future__ import annotations

import re
import uuid
from datetime import datetime, timezone
from typing import Optional

import models

SECTION = "Construction"


def _num(v) -> int:
    """A whole number from a property field ('12,400', 412.0, '') or 0."""
    if v is None or isinstance(v, bool):
        return 0
    if isinstance(v, (int, float)):
        return int(v) if v > 0 else 0
    s = re.sub(r"[,\s]", "", str(v))
    try:
        n = float(s)
    except ValueError:
        return 0
    return int(n) if n > 0 else 0


def address_line(payload: dict) -> str:
    """'Street, City, ST ZIP' from the property's split address."""
    p = payload or {}
    street = str(p.get("address") or "").strip()
    city = str(p.get("city") or "").strip()
    st_zip = " ".join(x for x in (str(p.get("state") or "").strip(), str(p.get("zip") or "").strip()) if x)
    return ", ".join(x for x in (street, city, st_zip) if x)


def point_of(payload: dict) -> Optional[tuple]:
    geo = (payload or {}).get("geo") or {}
    lat, lng = geo.get("lat"), geo.get("lng")
    if isinstance(lat, (int, float)) and isinstance(lng, (int, float)) and (lat or lng):
        return float(lat), float(lng)
    return None


def units_of(payload: dict) -> int:
    p = payload or {}
    total = _num(p.get("unitsTotal"))
    if total:
        return total
    return sum(_num(p.get(k)) for k in ("unitsClimate", "unitsNonClimate"))


def square_feet_of(payload: dict) -> int:
    """Gross building area first (cost per square foot is on the building),
    else net rentable."""
    p = payload or {}
    return _num(p.get("gsf")) or _num(p.get("nrsf"))


def facts(prop) -> dict:
    """What a job may take from its property (GET .../properties/{id}/facts)."""
    payload = dict(getattr(prop, "payload", None) or {})
    pt = point_of(payload)
    return {
        "id": prop.id,
        "name": payload.get("name") or prop.name or "",
        "address": address_line(payload),
        "latitude": pt[0] if pt else None,
        "longitude": pt[1] if pt else None,
        "units": units_of(payload),
        "squareFeet": square_feet_of(payload),
        "entityCode": str(payload.get("entityCode") or "").strip(),
    }


def has_jobsite(p) -> bool:
    return bool((p.address or "").strip()) or bool((p.latitude or 0.0) or (p.longitude or 0.0))


def fill_place(db, p) -> bool:
    """Give a job with no jobsite its property's address and point. True when
    something was filled."""
    pid = (p.property_id or "").strip()
    if not pid or has_jobsite(p):
        return False
    prop = db.get(models.PropertyAsset, pid)
    if prop is None:
        return False
    payload = dict(prop.payload or {})
    if payload.get("deleted"):
        return False
    line, pt = address_line(payload), point_of(payload)
    if not line and not pt:
        return False
    if line:
        p.address = line
    if pt:
        p.latitude, p.longitude = pt
    return True


# ── The property's Activity Log ──────────────────────────────────────────────

def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _us(iso: str) -> str:
    try:
        d = datetime.fromisoformat(str(iso)[:10])
    except ValueError:
        return str(iso or "")
    return d.strftime("%m/%d/%Y")


def _person(db, email: str) -> str:
    import construction_company
    em = (email or "").strip().lower()
    return construction_company.people_names(db, [em]).get(em, "") or em


def log(db, p, actor_email: str, action: str, changes: Optional[list] = None, reason: str = "",
        property_id: str = "") -> Optional[str]:
    """One Activity Log line on the job's property. Never raises: the job's
    own change stands whatever happens here. Returns the entry id."""
    pid = (property_id or p.property_id or "").strip()
    if not pid:
        return None
    try:
        prop = db.get(models.PropertyAsset, pid)
        if prop is None:
            return None
        lid = f"cxlog-{uuid.uuid4().hex[:12]}"
        ts = _now()
        entry = {"id": lid, "ts": ts, "user": _person(db, actor_email), "section": SECTION,
                 "property": (prop.payload or {}).get("name") or prop.name or "", "propertyId": pid,
                 "action": action, "item": f"Job: {p.name or 'Untitled'}", "changes": changes or [],
                 "jobId": p.id}
        if reason:
            entry["reason"] = reason[:300]
        db.add(models.PropertyActivityLog(id=lid, property_id=pid, payload=entry, created_at=ts))
        return lid
    except Exception as e:  # noqa: BLE001 - a log line never undoes the job's change
        print(f"[construction] property activity for {getattr(p, 'id', '?')}: {e}")
        return None


def log_linked(db, p, actor_email: str, how: str = "Started in Construction") -> Optional[str]:
    return log(db, p, actor_email, "added", reason=how)


def log_target_moved(db, p, actor_email: str, was: str, now: str, reason: str) -> Optional[str]:
    return log(db, p, actor_email, "edited",
               changes=[{"field": "Job Target Finish", "from": _us(was), "to": _us(now)}], reason=reason)


def log_closed_out(db, p, actor_email: str, records: int) -> Optional[str]:
    import construction_company
    words = f"{records} record{'s' if records != 1 else ''} handed over to Asset Management" if records else ""
    try:
        day = construction_company.local_today(db, p).isoformat()   # the jobsite's own today
    except Exception:  # noqa: BLE001
        day = _now()[:10]
    return log(db, p, actor_email, "edited",
               changes=[{"field": "Job Closed Out", "from": "", "to": _us(day)}], reason=words)


# ── The property's stage (Round Two, item 5; Neil, 12/04/2026: "Offered") ───
# A project job's start and its close-out are the two moments a property's
# Development Stage usually moves. Nexus OFFERS the move on the job's Overview
# to someone who may edit Asset Management - it never moves the stage by
# itself. The move goes through Asset Management's own per-row save
# (post_changes, the property row with its _rev) as that person, with a
# "Property" line on the Activity Log, so Asset Management's Undo works on it.
# Work orders never offer a stage: a gate repair does not change what a
# property is. "Not Now" is kept on the job (a stage_declined activity row)
# for that exact move; a different move is offered again.

EARLY_STAGES = ("In Escrow", "Entitlement", "Construction Drawings")
STAGE_FIELD = "Development Stage"


def base_stage(stage: str) -> str:
    """'Stabilized - Renovation' -> 'Stabilized' (hyphen, en or em dash)."""
    return re.split(r"\s+[-–—]\s+", str(stage or "").strip(), maxsplit=1)[0]


def closed_out(p) -> bool:
    return bool((getattr(p, "closeout", None) or {}).get("closedOutAt"))


def stage_suggestion(p, prop) -> Optional[str]:
    """The stage the job suggests for its property now, or None."""
    if prop is None or (p.job_type or "project") != "project":
        return None
    payload = dict(prop.payload or {})
    if payload.get("deleted"):
        return None
    stage = str(payload.get("devStage") or "").strip()
    base = base_stage(stage)
    if closed_out(p):
        if stage == "Construction":
            return "Lease-Up"
        if base == "Stabilized" and stage != "Stabilized":
            return "Stabilized"
        return None
    if (p.status or "active") == "active" and not getattr(p, "archived", False) and base in EARLY_STAGES:
        return "Construction"
    return None


def stage_declined(db, p, stage_from: str, stage_to: str) -> bool:
    A = models.ConstructionActivity
    rows = db.query(A).filter(A.project_id == p.id, A.type == "stage_declined").all()
    return any((r.after or {}).get("from") == stage_from and (r.after or {}).get("to") == stage_to for r in rows)


def stage_offer(db, p, prop) -> Optional[dict]:
    """{propertyId, propertyName, stage, suggest} - or None when there is
    nothing to offer, or this job was told Not Now for this move."""
    to = stage_suggestion(p, prop)
    if not to:
        return None
    payload = dict(prop.payload or {})
    stage = str(payload.get("devStage") or "").strip()
    if stage_declined(db, p, stage, to):
        return None
    return {"propertyId": prop.id, "propertyName": payload.get("name") or prop.name or "",
            "stage": stage, "suggest": to, "closedOut": closed_out(p)}


def stage_row(prop, to: str) -> tuple[dict, dict]:
    """(the whole property row with its _rev and the new stage, the Activity
    Log entry) for post_changes."""
    payload = dict(prop.payload or {})
    was = str(payload.get("devStage") or "").strip()
    row = {**payload, "id": prop.id, "devStage": to, "_rev": prop.updated_at or None}
    name = payload.get("name") or prop.name or ""
    entry = {"id": f"cxlog-{uuid.uuid4().hex[:12]}", "ts": _now(), "section": "Property", "property": name,
             "propertyId": prop.id, "action": "edited", "item": name,
             "changes": [{"field": STAGE_FIELD, "from": was, "to": to}]}
    return row, entry


# ── The property's new size, offered at close out (Neil, 12/04/2026, plan
# Round Three item 9) ────────────────────────────────────────────────────────
# A project that added units or building area offers them to its property
# once it is closed out: "Units 412 to 520?" - a form the job manager may
# change before saving (a job's units can be the whole building or an
# addition, so the suggestion says which it assumed), saved through Asset
# Management's own per-row save as that person, with one "Property" line on
# its Activity Log (so its Undo works). Not Now holds for that offer. Never
# written by itself.

FACT_FIELDS = {"units": ("unitsTotal", "Total Units"), "squareFeet": ("gsf", "GSF")}


def _suggest(now: int, job: int) -> tuple[int, str]:
    """(the figure to offer, how it was reached). An empty property takes the
    job's; a job bigger than the property is the whole building; a smaller
    one is an addition."""
    if not now:
        return job, "the job's"
    if job > now:
        return job, "the job's - the whole building"
    return now + job, f"{now:,} plus the job's {job:,}"


def facts_offer(db, p, prop) -> Optional[dict]:
    """{propertyId, propertyName, units?, squareFeet?} - each part {now, job,
    suggest, how} - or None: only a closed-out project with a size of its
    own, on a property that does not already say so, not told Not Now."""
    if prop is None or (p.job_type or "project") != "project" or not closed_out(p):
        return None
    payload = dict(prop.payload or {})
    if payload.get("deleted"):
        return None
    A = models.ConstructionActivity
    if db.query(A.id).filter(A.project_id == p.id, A.type.in_(("facts_declined", "facts_moved"))).first():
        return None
    out = {"propertyId": prop.id, "propertyName": payload.get("name") or prop.name or ""}
    for part, job, now in (("units", _num(getattr(p, "units", 0)), units_of(payload)),
                           ("squareFeet", _num(getattr(p, "square_feet", 0)), square_feet_of(payload))):
        if not job:
            continue
        suggest, how = _suggest(now, job)
        if suggest != now:
            out[part] = {"now": now, "job": job, "suggest": suggest, "how": how}
    return out if ("units" in out or "squareFeet" in out) else None


def facts_row(prop, values: dict) -> tuple[dict, dict]:
    """(the property row with its _rev and the new figures, the Activity Log
    entry). `values` is {units?, squareFeet?} as whole numbers."""
    payload = dict(prop.payload or {})
    row = {**payload, "id": prop.id, "_rev": prop.updated_at or None}
    changes = []
    for part, v in values.items():
        key, label = FACT_FIELDS[part]
        was = payload.get(key)
        row[key] = f"{v:,}" if isinstance(was, str) else v      # the field keeps its own form
        changes.append({"field": label, "from": "" if was in (None, "") else str(was), "to": str(row[key])})
    name = payload.get("name") or prop.name or ""
    entry = {"id": f"cxlog-{uuid.uuid4().hex[:12]}", "ts": _now(), "section": "Property", "property": name,
             "propertyId": prop.id, "action": "edited", "item": name, "changes": changes}
    return row, entry
