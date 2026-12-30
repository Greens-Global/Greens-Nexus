"""Heavy equipment and vehicles on a job (Neil, 12/04/2026, plan
https://claude.ai/artifact/42b1pfYfdYoDoRzycPSDBX, Round Two item 7;
decision 3: "Yes" - the job's crew may log hours on a Fleet asset on their
job, through a narrow route).

A Fleet asset (Asset Management's vehicles and heavy equipment) goes on a
job as a ConstructionJobLink of kind `fleet` (ref_id = the asset id) - one
live job per machine; moving it ends the old link, which stays as history.
A job manager puts it on, picking from the assets they can see in Asset
Management; the asset's own page shows the job it is on (its Work rail reads
GET /construction/properties/{id}/jobs).

The crew logs the meter from the job: equipment's Hour Meter (the asset's
own `hours`) or a vehicle's Odometer Log row - the very readings
maintenance_services.asset_reading and the meter schedules already use, so
a 250-hour service ticket files itself through the daily scan. The write is
Asset Management's own save in its narrow job mode (post_job_meter): that
one reading and nothing else on the asset, as the person, with a line on
its Activity Log. Never a second meter store.

Equipment down: a machine's open tickets (TaskTicket.equipment_asset_id)
show on the job beside it, and Report a Problem opens the asset's own ticket
composer - the desk's own filing.
"""
from __future__ import annotations

import uuid
from datetime import datetime, timezone

from fastapi import HTTPException

import maintenance_services
import models
import property_links

KIND = "fleet"


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def meter_of(asset) -> str:
    return "odometer" if property_links.asset_kind(asset) == "vehicle" else "hours"


def live_links(db, job_id: str = "", asset_id: str = "") -> list:
    L = models.ConstructionJobLink
    q = db.query(L).filter(L.kind == KIND, L.ended_at == "")
    if job_id:
        q = q.filter(L.project_id == job_id)
    if asset_id:
        q = q.filter(L.ref_id == asset_id)
    return q.order_by(L.created_at).all()


def open_tickets(db, asset_ids) -> dict:
    """{asset id: count of open tickets on that machine}."""
    ids = [i for i in set(asset_ids or []) if i]
    out: dict = {}
    if not ids:
        return out
    T = models.TaskTicket
    for t in db.query(T).filter(T.equipment_asset_id.in_(ids)).all():
        if (t.status or "") not in property_links.CLOSED_STATES and not (getattr(t, "deleted_at", "") or ""):
            out[t.equipment_asset_id] = out.get(t.equipment_asset_id, 0) + 1
    return out


def card(db, lk, a, tickets: dict) -> dict:
    meter = meter_of(a)
    unit = maintenance_services.METERS[meter][1]
    reading = maintenance_services.asset_reading(db, a, meter)
    pl = a.payload or {}
    return {"linkId": lk.id, "assetId": a.id, "name": pl.get("name") or a.name or "", "kind": property_links.asset_kind(a),
            "meter": meter, "unit": unit, "meterLabel": maintenance_services.METERS[meter][2],
            "reading": reading, "openTickets": tickets.get(a.id, 0), "linkedAt": lk.created_at or ""}


def candidates(db, user: dict, job_id: str) -> list:
    """Vehicles and heavy equipment the caller can see in Asset Management,
    not already on this job."""
    on = {lk.ref_id for lk in live_links(db, job_id=job_id)}
    scope = property_links.asset_scope(db, user)
    out = []
    for a in db.query(models.PropertyAsset).all():
        if a.id in on or (a.payload or {}).get("deleted") or property_links.asset_kind(a) not in ("vehicle", "equipment"):
            continue
        if not property_links.viewable(a, user) or not property_links.in_scope(a, scope):
            continue
        out.append({"assetId": a.id, "name": (a.payload or {}).get("name") or a.name or "",
                    "kind": property_links.asset_kind(a)})
    return sorted(out, key=lambda x: x["name"].lower())


def link(db, user: dict, job, asset_id: str, link_id: str = "") -> models.ConstructionJobLink:
    L = models.ConstructionJobLink
    if link_id:
        was = db.get(L, link_id)
        if was is not None:
            if was.project_id != job.id:
                raise HTTPException(409, "That id is taken.")
            return was
    a = maintenance_services._equipment_or_400(db, user, asset_id)
    for old in live_links(db, asset_id=a.id):
        if old.project_id == job.id:
            return old
        old.ended_at = _now()
        old.note = f"moved to {job.name}"
    lk = L(id=(link_id or str(uuid.uuid4()))[:64], project_id=job.id, kind=KIND, ref_id=a.id,
           created_by=(user.get("email") or "").lower(), created_at=_now(), ended_at="", note="")
    db.add(lk)
    return lk


def log_reading(db, user: dict, job, lk, value: float, day: str, person: str) -> dict:
    """The meter reading, through Asset Management's narrow job mode."""
    from routers import property_assets as pa
    a = db.get(models.PropertyAsset, lk.ref_id)
    if a is None or (a.payload or {}).get("deleted"):
        raise HTTPException(409, "That machine is no longer in Asset Management.")
    meter = meter_of(a)
    label, unit = maintenance_services.METERS[meter][2], maintenance_services.METERS[meter][1]
    name = (a.payload or {}).get("name") or a.name or ""
    was = maintenance_services.asset_reading(db, a, meter)
    shown = f"{value:z,.1f}".rstrip("0").rstrip(".")
    note = f"From the job {job.name or ''}".strip()
    entry = {"id": f"cxlog-{uuid.uuid4().hex[:12]}", "ts": _now(), "user": person, "propertyId": a.id,
             "property": name, "item": name, "reason": note}
    rid = ""
    if meter == "hours":
        row = {**(a.payload or {}), "id": a.id, "hours": value, "_rev": a.updated_at or None}
        ch = pa.Changes(properties=pa.RowOps(upsert=[row]))
        entry.update(section="Property", action="edited",
                     changes=[{"field": label, "from": "" if was is None else f"{was:g}", "to": f"{value:g}"}])
    else:
        rid = f"cx-rd-{uuid.uuid4().hex[:12]}"
        ch = pa.Changes(odometer=pa.RowOps(upsert=[{"id": rid, "propertyId": a.id, "date": day, "mileage": value,
                                                    "notes": note}]))
        entry.update(section="Odometer Log", action="added", item=f"{name} - {shown} {unit}", changes=[])
    ch.logs = pa.LogOps(append=[entry])
    db.flush()
    out = pa.post_job_meter(ch, db, user, a.id, rid)
    if a.id in (out.get("conflicts") or []):
        raise HTTPException(409, "Someone changed this machine in Asset Management at the same time - log it again.")
    refused = [x for x in out.get("refused") or [] if x.get("id") in (a.id, rid)]
    if refused:
        raise HTTPException(409, refused[0].get("message") or "Asset Management did not take the reading.")
    # `lower`: under the last reading - a replaced meter reads lower on purpose,
    # so it is said, never refused (12/29/2026).
    return {"assetId": a.id, "meter": meter, "reading": value, "unit": unit, "was": was,
            "lower": was is not None and value < was}
