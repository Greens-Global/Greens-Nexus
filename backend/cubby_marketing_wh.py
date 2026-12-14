"""Marketing facts from Cubby's reporting warehouse (Sagar, 12/10/2026).

Three things Cubby keeps that its API does not hand Nexus, read from the same
BigQuery dataset `cubby_warehouse` already reads for Market Rates and task
assignees:

  * ad leads      the leads a Google Ads click led to: a marketing touch on
                  the lead carries a Google click id (`customer_touches.gclid`).
                  Marketing > Leads marks them and Google Ads counts the
                  rentals among them.
  * calls         inbound calls per facility and day (spam left out): how
                  many, how many were missed, and how many missed calls
                  nobody has returned - Cubby's own "returned" rule
                  (`follow_up_call_id` / `follow_up_manager_id`). Insights.
  * review texts  the automated review-request texts Cubby sends per
                  facility and day (`sms` tagged WORKFLOW that ask for a
                  review). Reputation, beside the reviews that followed.

Only counts and lead ids are kept - never a phone number, a name or a
message. They live in one nexus_settings row (`SETTINGS_KEY`), replaced
whole by each read, at most once an hour, after the 15-minute Cubby sync.
A facility is named the way Marketing names it (`google_ads.site_name`), so
the counts join the rest of Marketing by place. Each read stands alone: a
table the warehouse lacks is said in `notes` and the others still land.
Without the warehouse key nothing here runs and every reader sees
`configured: False`.

Everything here blocks (network); the Cubby sync already runs in a thread.
"""
from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone

import cubby_warehouse as wh

SETTINGS_KEY = "cubby_marketing.facts"
EVERY_SEC = 3600
WINDOW_DAYS = 400       # a year and a bit: enough for any range Marketing compares
DATASET = "cubby-partner-data.analytics"
TOUCHES, LEADS, CALLS, SMS = (f"{DATASET}.{t}" for t in ("customer_touches", "leads", "calls", "sms"))
MISSED = ("UNANSWERED", "VOICEMAIL", "ABANDONED")


def _now() -> datetime:
    return datetime.now(timezone.utc)


# ── The SQL, built from the table's real columns (cubby_warehouse._columns) ──

def ad_leads_sql(touch_cols: dict, lead_cols: dict) -> str:
    for c in ("lead_id", "gclid"):
        if c not in touch_cols:
            raise wh.WarehouseError(f"customer_touches has no {c}")
    raw = "lead_id_raw" in lead_cols and "lead_id" in lead_cols
    when = f" AND {wh._window('t.created_at', touch_cols['created_at'])}" if "created_at" in touch_cols else ""
    if raw:
        return (f"SELECT DISTINCT CAST(t.lead_id AS STRING) AS lead_id, CAST(l.lead_id_raw AS STRING) AS lead_id_raw "
                f"FROM `{TOUCHES}` t LEFT JOIN `{LEADS}` l ON l.lead_id = t.lead_id "
                f"WHERE t.gclid IS NOT NULL AND t.gclid != ''{when}")
    return (f"SELECT DISTINCT CAST(t.lead_id AS STRING) AS lead_id FROM `{TOUCHES}` t "
            f"WHERE t.gclid IS NOT NULL AND t.gclid != ''{when}")


def calls_sql(cols: dict) -> str:
    need = ("facility_name", "started_at", "status", "communication_direction")
    missing = [c for c in need if c not in cols]
    if missing:
        raise wh.WarehouseError(f"calls has no {', '.join(missing)}")
    missed = "status IN ('" + "', '".join(MISSED) + "')"
    returned = " OR ".join(f"{c} IS NOT NULL" for c in ("follow_up_call_id", "follow_up_manager_id") if c in cols) or "FALSE"
    spam = " AND (call_type IS NULL OR call_type != 'SPAM')" if "call_type" in cols else ""
    return (f"SELECT facility_name, CAST(DATE(started_at) AS STRING) AS day, COUNT(*) AS inbound, "
            f"COUNTIF({missed}) AS missed, COUNTIF({missed} AND NOT ({returned})) AS missed_open "
            f"FROM `{CALLS}` WHERE communication_direction = 'INBOUND'{spam} "
            f"AND {wh._window('started_at', cols['started_at'])} GROUP BY 1, 2")


def review_texts_sql(cols: dict) -> str:
    need = ("facility_name", "created_at", "body")
    missing = [c for c in need if c not in cols]
    if missing:
        raise wh.WarehouseError(f"sms has no {', '.join(missing)}")
    out = " AND direction != 'INBOUND'" if "direction" in cols else ""
    tag = " AND tag = 'WORKFLOW'" if "tag" in cols else ""
    return (f"SELECT facility_name, CAST(DATE(created_at) AS STRING) AS day, COUNT(*) AS sent FROM `{SMS}` "
            f"WHERE LOWER(body) LIKE '%review%'{out}{tag} AND {wh._window('created_at', cols['created_at'])} GROUP BY 1, 2")


# ── Reading ──────────────────────────────────────────────────────────────────

def _site(name: str) -> str:
    import google_ads
    return google_ads.site_name(name or "")


def read_all(now: datetime | None = None) -> dict:
    """The facts, fresh from the warehouse. Raises nothing: a read that fails
    is a line in `notes`."""
    now = now or _now()
    since = wh._since_param(now - timedelta(days=WINDOW_DAYS))
    facts = {"syncedAt": now.isoformat(), "adLeads": [], "calls": {}, "reviewTexts": {}, "notes": []}
    try:
        ids = set()
        for r in wh._run(ad_leads_sql(wh._columns(TOUCHES), wh._columns(LEADS)), since):
            ids.update(str(r.get(k) or "") for k in ("lead_id", "lead_id_raw"))
        facts["adLeads"] = sorted(i for i in ids if i)
    except wh.WarehouseError as e:
        facts["notes"].append(f"Google ad leads: {e}")
    try:
        for r in wh._run(calls_sql(wh._columns(CALLS)), since):
            site = _site(r.get("facility_name"))
            if site and r.get("day"):
                facts["calls"].setdefault(site, {})[str(r["day"])[:10]] = [
                    int(r.get("inbound") or 0), int(r.get("missed") or 0), int(r.get("missed_open") or 0)]
    except wh.WarehouseError as e:
        facts["notes"].append(f"Calls: {e}")
    try:
        for r in wh._run(review_texts_sql(wh._columns(SMS)), since):
            site = _site(r.get("facility_name"))
            if site and r.get("day"):
                day = str(r["day"])[:10]
                texts = facts["reviewTexts"].setdefault(site, {})
                texts[day] = texts.get(day, 0) + int(r.get("sent") or 0)
    except wh.WarehouseError as e:
        facts["notes"].append(f"Review texts: {e}")
    return facts


def load(db) -> dict:
    """The stored facts, or {} before the first read."""
    import models
    row = db.get(models.NexusSetting, SETTINGS_KEY)
    try:
        return json.loads(row.value) if row and row.value else {}
    except ValueError:
        return {}


def save(db, facts: dict) -> None:
    import models
    from routers.task_util import now_iso
    row = db.get(models.NexusSetting, SETTINGS_KEY) or models.NexusSetting(key=SETTINGS_KEY)
    row.value, row.updated_by, row.updated_at = json.dumps(facts), "cubby-warehouse", now_iso()
    db.add(row)
    db.commit()


def after_sync(now: datetime | None = None) -> str:
    """Called by cubby_sync.run_claimed after each Cubby sync: read again when
    the last read is an hour old. Blocking."""
    if not wh.configured():
        return "not configured"
    from database import SessionLocal
    now = now or _now()
    db = SessionLocal()
    try:
        last = load(db).get("syncedAt") or ""
        try:
            if last and (now - datetime.fromisoformat(last)).total_seconds() < EVERY_SEC:
                return "fresh"
        except ValueError:
            pass
        save(db, read_all(now))
        return "read"
    finally:
        db.close()


# ── What the screens ask ────────────────────────────────────────────────────

def ad_lead_ids(db) -> set:
    return set(load(db).get("adLeads") or [])


def summary(db, places: set | None, start: str, end: str) -> dict:
    """Calls and review texts over [start, end] (YYYY-MM-DD, inclusive) for
    the places given (None = every place), with a line per place."""
    import cubby_warehouse
    facts = load(db)
    by_place: dict = {}
    for site, days in (facts.get("calls") or {}).items():
        if places is not None and site not in places:
            continue
        p = by_place.setdefault(site, {"place": site, "calls": 0, "missed": 0, "missedOpen": 0, "reviewTexts": 0})
        for day, (inbound, missed, missed_open) in days.items():
            if start <= day <= end:
                p["calls"] += inbound
                p["missed"] += missed
                p["missedOpen"] += missed_open
    for site, days in (facts.get("reviewTexts") or {}).items():
        if places is not None and site not in places:
            continue
        p = by_place.setdefault(site, {"place": site, "calls": 0, "missed": 0, "missedOpen": 0, "reviewTexts": 0})
        p["reviewTexts"] += sum(n for day, n in days.items() if start <= day <= end)
    rows = sorted(by_place.values(), key=lambda p: p["place"])
    total = {k: sum(p[k] for p in rows) for k in ("calls", "missed", "missedOpen", "reviewTexts")}
    return {"configured": cubby_warehouse.configured(), "syncedAt": facts.get("syncedAt") or "",
            "notes": facts.get("notes") or [], "total": total, "places": rows}
