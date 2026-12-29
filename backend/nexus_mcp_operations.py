"""Operations on the Nexus MCP server (Neil, 12/24/2026: "build all the
steps"; docs/Nexus-MCP.md, "Operations").

READ ONLY, and counts only: `facility_numbers` hands over each storage
facility's units, how full it is, how many tenants are past due, the share on
autopay, and its move-ins and move-outs - the same daily counts Operations
and the site KPIs read (`cubby_daily_snapshots`, written by cubby.py, and the
dates on `cubby_rentals`).

The doors are Operations' own, asked at every call: the module's door
(supervisors and above, or an Operations grant) and `ops_access.reach` for
which facilities. A facility outside a person's reach is not there.

Never from here, on purpose: a tenant (no name, unit, contact detail, gate
code or balance), a dollar figure from THIS tool (the reports with dollars are nexus_mcp_ops_reports.py),
leads, pricing, anything that writes to Cubby. A maintenance ticket is a
ticket: search_tickets and get_ticket already read those by the ticket
module's own rules.
"""
from __future__ import annotations

from datetime import timedelta

from fastapi import HTTPException
from sqlalchemy import func
from sqlalchemy.orm import Session

import models
import nexus_mcp_areas as H

AREA = H.OPERATIONS
NO_OPERATIONS = "Your Nexus access does not include Operations"
STALE_DAYS = 10               # a count older than this is no reading (perf_kpis.STALE_DAYS)
DAYS_MAX = 90

READ_TOOLS = [{
    "name": "facility_numbers", "title": "Facility Numbers",
    "description": "For the storage facilities the caller may see in Operations: units in total, rented, vacant and "
                   "unavailable, how full each is (by units and by square feet), tenants past due (a count), the "
                   "share of renters on autopay, the change in rented units and the move-ins and move-outs over the "
                   f"last `days` days (30 unless given, {DAYS_MAX} at most). Counts and percents only: never a tenant, "
                   "a unit, a balance or a rent figure.",
    "inputSchema": {"type": "object", "additionalProperties": False, "required": [], "properties": {
        "facility": {"type": "string", "minLength": 0, "maxLength": 120,
                     "description": "A facility's name, like \"Temecula\" (part of it is enough). Leave out for all of the caller's."},
        "days": {"type": "integer", "minimum": 1, "maximum": DAYS_MAX}}},
    "annotations": {"readOnlyHint": True, "destructiveHint": False, "idempotentHint": True, "openWorldHint": False}}]
READS = {t["name"] for t in READ_TOOLS}


def _reach(user: dict, db: Session) -> dict:
    """Operations' own door, then which facilities (ops_access.reach)."""
    H.require_on(AREA)
    import auth
    import ops_access
    try:
        auth.require_level_or_module(2, "operations", "viewer")(user=dict(user), db=db)
    except HTTPException:
        raise HTTPException(403, NO_OPERATIONS)
    return ops_access.reach(dict(user), db)


def hidden(names, user: dict, db: Session) -> set:
    """Of these tools, the Operations ones this person must not be shown."""
    mine = {n for n in names if n in READS}
    if not mine:
        return set()
    try:
        _reach(user, db)
        return set()
    except HTTPException:
        return mine


def _pct(top: int, under: int):
    return round(100.0 * top / under, 1) if under else None


def facility_numbers(args: dict, user: dict, db: Session) -> dict:
    import ops_access
    import perf_kpis
    reached = _reach(user, db)
    days = int(args.get("days") or 30)
    F, S, R = models.CubbyFacility, models.CubbyDailySnapshot, models.CubbyRental
    mine = {f.facility_id: perf_kpis.short_name(f.name or f.facility_id)
            for f in db.query(F).filter(F.enabled.is_(True)).all() if ops_access.sees(reached, f.facility_id)}
    words = (args.get("facility") or "").strip().casefold()
    if words:
        hits = {i: n for i, n in mine.items() if n.casefold() == words} or \
               {i: n for i, n in mine.items() if all(w in n.casefold() for w in words.split())}
        if len(hits) != 1:
            raise HTTPException(404, ("More than one of your facilities matches that: " + ", ".join(sorted(hits.values()))) if hits
                                else "None of your facilities matches that. Yours: " + ", ".join(sorted(mine.values())))
        mine = hits
    if not mine:
        return {"facilities": [], "note": "No storage facility is connected for you in Operations."}
    today = H.today()
    since, floor = (today - timedelta(days=days)).isoformat(), (today - timedelta(days=days + STALE_DAYS)).isoformat()
    by: dict = {}
    for s in (db.query(S).filter(S.facility_id.in_(list(mine)), S.snapshot_date >= floor)
              .order_by(S.snapshot_date).all()):               # ONE read for every facility
        by.setdefault(s.facility_id, []).append(s)
    ins = dict(db.query(R.facility_id, func.count(R.id)).filter(R.facility_id.in_(list(mine)), R.move_in_date >= since,
                                                                 R.move_in_date <= today.isoformat()).group_by(R.facility_id).all())
    outs = dict(db.query(R.facility_id, func.count(R.id)).filter(R.facility_id.in_(list(mine)), R.move_out_date >= since,
                                                                  R.move_out_date <= today.isoformat()).group_by(R.facility_id).all())
    rows, total = [], {"units": 0, "rented": 0, "vacant": 0, "unavailable": 0, "tenantsPastDue": 0, "moveIns": 0, "moveOuts": 0}
    for fid, name in sorted(mine.items(), key=lambda kv: kv[1].lower()):
        snaps = by.get(fid) or []
        last = snaps[-1] if snaps else None
        if last is None or last.snapshot_date < (today - timedelta(days=STALE_DAYS)).isoformat():
            rows.append({"facility": name, "note": "No recent count from Cubby."})
            continue
        was = next((s for s in reversed(snaps) if s.snapshot_date <= since), None)
        row = {"facility": name, "asOf": last.snapshot_date, "units": last.units_total or 0, "rented": last.units_rented or 0,
               "vacant": last.units_vacant or 0, "unavailable": last.units_unavailable or 0,
               "occupancyPct": _pct(last.units_rented or 0, (last.units_rented or 0) + (last.units_vacant or 0)),   # rentable units, as the screen reads
               "occupancyBySquareFeetPct": _pct(last.area_rented or 0, last.area_total or 0),
               "tenantsPastDue": last.past_due_tenants or 0,
               "autopayPct": _pct(last.autopay_count or 0, last.renters_total or 0),
               "moveIns": int(ins.get(fid) or 0), "moveOuts": int(outs.get(fid) or 0),
               **({"rentedChange": (last.units_rented or 0) - (was.units_rented or 0), "changeSince": was.snapshot_date}
                  if was is not None else {})}
        rows.append(row)
        for k, v in (("units", row["units"]), ("rented", row["rented"]), ("vacant", row["vacant"]),
                     ("unavailable", row["unavailable"]), ("tenantsPastDue", row["tenantsPastDue"]),
                     ("moveIns", row["moveIns"]), ("moveOuts", row["moveOuts"])):
            total[k] += v
    return {"days": days, "from": since, "to": today.isoformat(), "facilities": rows,
            "all": {**total, "occupancyPct": _pct(total["rented"], total["rented"] + total["vacant"])},
            "note": "Counts and percents only. Tenants, balances, rent and rates are read in Operations in Nexus."}


RUN = {"facility_numbers": facility_numbers}
