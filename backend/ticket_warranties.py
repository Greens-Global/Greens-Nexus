"""Live warranties on a ticket, and the warranty-work mark (Neil, 12/04/2026,
construction plan https://claude.ai/artifact/42b1pfYfdYoDoRzycPSDBX, Round
Two - Tickets: "Yes go ahead and integrate all of tasks and tickets").

A ticket about a property (`property_asset_id`) or a machine
(`equipment_asset_id`) shows the warranties in force there TODAY (the
ticket's company's own day), by RULES only - no AI:
  * Asset Management's Warranties rows on that property or machine
    (PropertyRecord, collection `warranties`) whose Expiration is today or
    later and whose Start Date, when given, is not still ahead;
  * a construction job's warranties on that property not yet handed over
    (ConstructionCloseoutRecord kind `warranty`, End today or later) - a job
    handed over is already the cx- row above, never shown twice.
Each warranty says what it covers, who gives it and until when - never a
document, a cost or a contact.

Who sees them: whoever may open the ticket (the caller runs the ticket's own
reader rule first) AND may see the property - a private property's warranties
are an officer's (property_links.viewable). Never on an Ask HR ticket.

The mark: on Resolve, the desk may say the work was warranty work and under
which of those warranties (`TaskTicket.warranty_work`, one ticket activity
row). A person marks it; nothing marks it by itself, and it can be cleared.
"""
from __future__ import annotations

from datetime import date, datetime, timezone

import models
import property_links

COLLECTION = "warranties"


def _day(v) -> str:
    """'YYYY-MM-DD' from an ISO date or a US MM/DD/YYYY one; '' otherwise."""
    s = str(v or "").strip()
    if not s:
        return ""
    for fmt in ("%Y-%m-%d", "%m/%d/%Y"):
        try:
            return datetime.strptime(s[:10], fmt).date().isoformat()
        except ValueError:
            continue
    return ""


def _today(db, t) -> str:
    import maintenance_services
    try:
        return maintenance_services.local_today(db, getattr(t, "company_id", "") or "").isoformat()
    except Exception:   # a zone that cannot be read - the server's day
        return date.today().isoformat()


def asset_ids(t) -> list:
    return [i for i in dict.fromkeys([(t.property_asset_id or "").strip(),
                                      (getattr(t, "equipment_asset_id", "") or "").strip()]) if i]


def live(db, user: dict, t, today: str = "") -> list:
    """The warranties in force today on the ticket's property and machine
    that this caller may see, soonest to end first."""
    today = today or _today(db, t)
    seen = {}
    for aid in asset_ids(t):
        a = db.get(models.PropertyAsset, aid)
        if a is not None and not (a.payload or {}).get("deleted") and property_links.viewable(a, user):
            seen[aid] = property_links.display_name(a)
    if not seen:
        return []
    out = []
    R = models.PropertyRecord
    for r in db.query(R).filter(R.collection == COLLECTION, R.property_id.in_(list(seen))).all():
        p = r.payload or {}
        end, start = _day(p.get("expiration")), _day(p.get("startDate"))
        if p.get("deleted") or not end or end < today or (start and start > today):
            continue
        out.append({"source": "asset", "id": r.id, "assetId": r.property_id, "assetName": seen[r.property_id],
                    "scope": (p.get("scope") or p.get("coverage") or "Warranty").strip(),
                    "party": (p.get("party") or "").strip(), "kind": (p.get("kind") or "").strip(),
                    "startDate": start, "expiration": end, "jobId": "", "jobName": ""})
    handed = {o["id"] for o in out}
    C, J = models.ConstructionCloseoutRecord, models.ConstructionProject
    jobs = {j.id: j for j in db.query(J).filter(J.property_id.in_(list(seen))).all()}
    if jobs:
        for r in db.query(C).filter(C.project_id.in_(list(jobs)), C.kind == "warranty", C.deleted_at == "").all():
            end, start = _day(r.end_on), _day(r.start_on)
            if (r.written or {}).get("asset") or f"cx-{r.id}" in handed or not end or end < today \
                    or (start and start > today):
                continue
            j = jobs[r.project_id]
            out.append({"source": "job", "id": r.id, "assetId": j.property_id, "assetName": seen.get(j.property_id, ""),
                        "scope": (r.title or "Warranty").strip(), "party": (r.vendor or "").strip(),
                        "kind": "Manufacturer" if r.item_id else "Contractor", "startDate": start,
                        "expiration": end, "jobId": j.id, "jobName": j.name or ""})
    return sorted(out, key=lambda w: (w["expiration"], w["scope"].lower()))


def mark(db, user: dict, t, source: str, wid: str) -> dict:
    """Mark the ticket's work as warranty work under one of its live
    warranties ('' clears). Returns the stored mark. Raises ValueError with
    the words to show when the warranty is not one in force here."""
    from routers.task_util import log_activity
    me = (user.get("email") or "").lower()
    if not wid:
        was = dict(t.warranty_work or {})
        t.warranty_work = {}
        if was:
            log_activity(db, type="warranty_work_cleared", actor_email=me, entity_kind="ticket", entity_id=t.id,
                         entity_code=t.code or "", entity_title=t.subject or "",
                         detail=f"cleared the warranty work mark ({was.get('scope') or 'Warranty'})")
        return {}
    w = next((x for x in live(db, user, t) if x["id"] == wid and x["source"] == source), None)
    if w is None:
        raise ValueError("That warranty is not in force on this ticket's property or equipment.")
    stored = {k: w[k] for k in ("source", "id", "scope", "party", "expiration", "jobId", "assetId")}
    stored.update(by=me, at=datetime.now(timezone.utc).isoformat())
    t.warranty_work = stored
    log_activity(db, type="warranty_work", actor_email=me, entity_kind="ticket", entity_id=t.id,
                 entity_code=t.code or "", entity_title=t.subject or "",
                 detail=f"marked the work as warranty work under {w['scope']}" + (f" ({w['party']})" if w["party"] else ""))
    return stored
