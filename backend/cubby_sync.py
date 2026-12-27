"""Cubby -> database sync (Operations, Oct 15 2026).

The Operations screen used to pull Cubby live and keep the answer in each
worker's memory: every worker pulled on its own, a cold worker made the first
reader wait on Cubby, a Cubby outage blanked the screen, and nothing older
than what Cubby returns was kept. Now this module copies what the screen uses
into the `cubby_*` tables (models.py) and cubby.py reads only from them - the
same shape as Accounting, where an ingest writes the source into the database.

  sync_all()   blocking; run it in a thread. cubby_snapshot_loop runs it every
               15 minutes on the deployed worker, Refresh starts one in the
               background (start_manual), and the first read on an empty
               database kicks one.

One transaction per facility: current-state sets (facility row, units with
their rent-roll line, tenancies, leads, receivables, open tasks, customer
names) are replaced whole; payments are incremental - the last PAYMENT_DAYS
days are read again every run so late changes (a decline, a returned debit)
land, and the first run backfills from PAYMENTS_START in month windows.
A facility that fails keeps its previous rows; the run is then `partial`.

One run at a time across every worker and instance: a `running` row in
cubby_sync_runs is the lock (a partial unique index allows only one). A
plain row, not an advisory lock, so it works through the Supabase pooler.
A run says it is alive every HEARTBEAT_SEC (heartbeat_at); one silent for
DEAD_AFTER_SEC belongs to a worker that died and is closed as failed, so a
restart costs minutes, not half an hour (12/27/2026). A run that was closed
stops writing: every save starts by beating on its own `running` row in the
same transaction (`_mine`), which also holds the next run off until that save
is in - two runs never write at once.

An answer from Cubby that is empty where the last copy was not is refused
(`_shrunk`): the facility keeps its rows and the run says so. Cubby answering
200 with nothing in it would otherwise read as a facility with no units.

Privacy: phone, email, address, date of birth and ID numbers are stripped
from every row of the `cubby_*` tables BEFORE it is written (`strip_pii`),
and a `cubby_customers` row is id + name only - so no Operations screen or
report built on those tables carries contact details. Since 11/17/2026 (Neil)
Nexus also keeps a READ-ONLY copy of tenant contact details, in two tables of
their own that only Operations > Tenants reads, behind ops_access.reach:
`ops_tenants` (name, phone, email, address, communication preferences, the
gate code - encrypted, with a keyed hash for an exact-match search) and
`ops_lease_extras` (a lease's alternate contacts and stored vehicle). Cubby
stays the source of truth: both are replaced per facility on every run and
never edited in Nexus. Date of birth, ID type / number and card or bank
numbers are still never stored anywhere. Error text keeps Cubby's message for
a Cubby failure and only the exception type for anything else (a database
error can quote row values), and never the key; nothing here prints a tenant's
contact details or gate code.
"""
import hashlib
import hmac
import json
import re
import threading
import time
import uuid
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import date, datetime, timedelta, timezone

from sqlalchemy import and_, func, not_, or_
from sqlalchemy.exc import IntegrityError

import cubby
import job_switch
import secret_box

PAYMENTS_START = date(2026, 9, 15)   # Cubby has payments from this day on
PAYMENT_DAYS = 45                    # re-read window for late status changes
HEARTBEAT_SEC = 30                   # a running sync says it is alive this often
DEAD_AFTER_SEC = 180                 # ...and one silent this long is dead
MAX_RUN_MIN = 60                     # a run stuck this long stops beating, so the next one can start
STALE_RUN_MIN = 30                   # a `running` row from before heartbeats (none on it) is dead after this
MANUAL_GAP_SEC = 180                 # Refresh: at most one sync per 3 minutes
WORKERS = 10                         # Cubby calls in flight at once
NOT_CONFIGURED_EVERY_SEC = 3600      # a missing key is recorded at most this often
NOT_CONFIGURED = ("Cubby is not connected on this server yet. An administrator needs to set "
                  "CUBBY_API_KEY in the API's app settings.")

# A key that holds personal contact or identity data, matched as a substring of
# the lowercased key, so "billingAddress", "mobilePhone", "dateOfBirth",
# "driversLicenseNumber" and the like all go. None of the keys the screen
# reads contains one of these.
_PII = ("email", "phone", "mobile", "address", "birth", "dob", "ssn", "license", "licence",
        "passport", "identification", "idnumber", "nationalid", "taxid", "governmentid", "contact")

_FACILITY_KEYS = ("facilityId", "organizationId", "name", "internalName", "timeZone", "latitude", "longitude", "enabled")

# Calls a facility's sync can do without (Operations > Tenants, Neil,
# 11/17/2026): gate codes. The API key may not be allowed to read them (403) -
# then tenants simply have no gate code. A failure here is a `warnings` entry
# on the run's facility row, never an `errors` one, so it cannot fail the sync.
OPTIONAL_CALLS = {"access_codes": ("access-codes/search", "accessCodes")}

# Keyed, so a gate code cannot be worked back from its hash by trying every
# short number. The server's signing secret (the vault key when it is set, the
# in-repo value on a laptop only - secret_box.signing_secret).
_GATE_SECRET = secret_box.signing_secret("nexus-ops-gate-code-DEV-ONLY-key-set-NEXUS_VAULT_KEY")


def strip_pii(value):
    """A copy of a Cubby row without contact or identity fields, at any depth."""
    if isinstance(value, dict):
        return {k: strip_pii(v) for k, v in value.items()
                if not any(p in str(k).lower().replace("_", "") for p in _PII)}
    if isinstance(value, list):
        return [strip_pii(v) for v in value]
    return value


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _iso(d: datetime) -> str:
    return d.isoformat()


def _rid(row: dict, key: str, *fallback: str) -> str:
    """The Cubby id of a row, or a stable hash of identifying fields when the
    row carries none (so a re-read replaces it instead of adding a copy)."""
    v = row.get(key)
    if v:
        return str(v)
    basis = json.dumps([row.get(k) for k in fallback], sort_keys=True, default=str)
    return "h" + hashlib.sha1(basis.encode()).hexdigest()[:20]


def payment_day(p: dict) -> str:
    return str(p.get("paymentDate") or p.get("createdAt") or "")[:10]


def month_windows(start: date, end: date) -> list[tuple[date, date]]:
    """[start, end] cut at month ends - one payments/search per window."""
    out = []
    a = start
    while a <= end:
        nxt = date(a.year + (a.month == 12), (a.month % 12) + 1, 1)
        b = min(nxt - timedelta(days=1), end)
        out.append((a, b))
        a = b + timedelta(days=1)
    return out


def payments_from(synced_through: str, today: date) -> date:
    """First payment day this run reads for a facility."""
    if not synced_through:
        return PAYMENTS_START
    try:
        last = date.fromisoformat(synced_through[:10])
    except ValueError:
        return PAYMENTS_START
    return max(PAYMENTS_START, min(last, today - timedelta(days=PAYMENT_DAYS)))


# ── The run lock ──────────────────────────────────────────────────────────────

def _dead(R):
    """The condition for a run whose worker is gone."""
    beat = _iso(_now() - timedelta(seconds=DEAD_AFTER_SEC))
    old = _iso(_now() - timedelta(minutes=STALE_RUN_MIN))
    quiet = func.coalesce(R.heartbeat_at, "")
    return and_(R.status == "running", or_(and_(quiet != "", quiet < beat), and_(quiet == "", R.started_at < old)))


def is_running(db) -> bool:
    """Is a sync really going - a dead one that nobody closed yet is not."""
    import models
    R = models.CubbySyncRun
    return db.query(R.id).filter(R.status == "running", not_(_dead(R))).first() is not None


def _close_dead(db) -> None:
    """One statement, so the database looks at the row again if the run beat
    while this waited for it. Commits."""
    import models
    R = models.CubbySyncRun
    db.query(R).filter(_dead(R)).update(
        {"status": "failed", "finished_at": _iso(_now()), "error": "Did not finish (the server restarted during the run)"},
        synchronize_session=False)
    db.commit()


def _mine(db, run_id: str) -> bool:
    """Is this run still the one that may write? Beats on its row in the
    CALLER's transaction, so nobody can close it before that commits."""
    import models
    R = models.CubbySyncRun
    return bool(db.query(R).filter(R.id == run_id, R.status == "running")
                .update({"heartbeat_at": _iso(_now())}, synchronize_session=False))


def _beat(run_id: str) -> bool:
    from database import SessionLocal
    db = SessionLocal()
    try:
        ok = _mine(db, run_id)
        db.commit()
        return ok
    finally:
        db.close()


@contextmanager
def _heartbeat(run_id: str):
    """Beat from a thread of its own while the run waits on Cubby."""
    stop = threading.Event()
    until = time.monotonic() + MAX_RUN_MIN * 60

    def go():
        while not stop.wait(HEARTBEAT_SEC) and time.monotonic() < until:
            try:
                if not _beat(run_id):
                    return
            except Exception as e:  # noqa: BLE001 - a missed beat is not a dead run
                print(f"[cubby] heartbeat missed: {type(e).__name__}")
    t = threading.Thread(target=go, daemon=True, name="cubby-heartbeat")
    t.start()
    try:
        yield
    finally:
        stop.set()


def claim(trigger: str, requested_by: str = "") -> str | None:
    """Open a run (status running) and return its id, or None when another run
    is already going. Closes a dead run first."""
    import models
    from database import SessionLocal
    db = SessionLocal()
    try:
        _close_dead(db)
        rid, stamp = str(uuid.uuid4()), _iso(_now())
        db.add(models.CubbySyncRun(id=rid, trigger=trigger, requested_by=requested_by,
                                   started_at=stamp, heartbeat_at=stamp, status="running", facilities={}, error=""))
        try:
            db.commit()
        except IntegrityError:
            db.rollback()
            return None
        return rid
    finally:
        db.close()


def _finish(run_id: str, status: str, facilities: dict, error: str = "") -> None:
    import models
    from database import SessionLocal
    db = SessionLocal()
    try:
        R = models.CubbySyncRun
        # Only while it is still open: a run closed as dead keeps that word.
        db.query(R).filter(R.id == run_id, R.status == "running").update(
            {"status": status, "finished_at": _iso(_now()), "facilities": facilities, "error": error[:2000]},
            synchronize_session=False)
        db.commit()
    finally:
        db.close()


def _run_json(r) -> dict | None:
    if r is None:
        return None
    return {"id": r.id, "status": r.status, "trigger": r.trigger, "startedAt": r.started_at,
            "finishedAt": r.finished_at, "error": r.error or "",
            "facilities": {k: {"name": v.get("name", ""), "status": v.get("status", "")}
                           for k, v in (r.facilities or {}).items()}}


def status() -> dict:
    """What the screen polls: is a run going, how the last one went, and when
    every facility was last synced. Blocking."""
    import models
    from database import SessionLocal
    db = SessionLocal()
    try:
        R = models.CubbySyncRun
        running = db.query(R).filter(R.status == "running", not_(_dead(R))).first()
        last = db.query(R).filter(R.status != "running").order_by(R.started_at.desc()).first()
        stamps = [f.synced_at for f in db.query(models.CubbyFacility).filter(models.CubbyFacility.enabled.is_(True)).all()]
        return {"running": running is not None, "current": _run_json(running), "last": _run_json(last),
                "configured": cubby.configured(),
                "syncedAt": min(stamps) if stamps and all(stamps) else ""}
    finally:
        db.close()


def record_not_configured() -> bool:
    """The sync loop found no CUBBY_API_KEY: leave a `not_configured` run row
    (GET /facility-ops/sync shows it) and one log line - at most once an hour,
    not every 15 minutes. True when a row was written. Blocking."""
    import models
    from database import SessionLocal
    db = SessionLocal()
    try:
        R = models.CubbySyncRun
        last = db.query(R).filter(R.status == "not_configured").order_by(R.started_at.desc()).first()
        if last is not None and last.started_at >= _iso(_now() - timedelta(seconds=NOT_CONFIGURED_EVERY_SEC)):
            return False
        stamp = _iso(_now())
        db.add(R(id=str(uuid.uuid4()), trigger="schedule", started_at=stamp, finished_at=stamp,
                 status="not_configured", facilities={}, error=NOT_CONFIGURED))
        db.commit()
    finally:
        db.close()
    print("[cubby] sync skipped: CUBBY_API_KEY is not set on this server - Operations keeps showing the last synced figures")
    return True


def start_manual(requested_by: str) -> tuple[str | None, str]:
    """Refresh: (run id, '') when a run was opened - the caller runs it in the
    background with run_claimed - or (None, 'running' | 'too-soon')."""
    import models
    from database import SessionLocal
    db = SessionLocal()
    try:
        R = models.CubbySyncRun
        _close_dead(db)
        if is_running(db):
            return None, "running"
        last = db.query(R).filter(R.status != "not_configured").order_by(R.started_at.desc()).first()
        if last is not None and last.started_at >= _iso(_now() - timedelta(seconds=MANUAL_GAP_SEC)):
            return None, "too-soon"
    finally:
        db.close()
    rid = claim("manual", requested_by)
    return (rid, "") if rid else (None, "running")


# ── Pull ──────────────────────────────────────────────────────────────────────

KEEP = object()        # a list Cubby left out of its answer: what is saved stays


def _pull_all(facilities: list[dict], since: dict[str, date]) -> dict[str, dict]:
    """{facility_id: {"today", call name -> rows..., "payments", "payments_from"} | {"error": str}}.
    Every Cubby call for every facility, WORKERS at a time; a failing call
    fails only its own facility - except an OPTIONAL_CALLS one, which only
    leaves a line under "warnings"."""
    jobs = []
    out: dict[str, dict] = {}
    for f in facilities:
        fid = f["facilityId"]
        today = cubby._facility_today(f)
        out[fid] = {"today": today, "payments": [], "payments_from": since[fid]}
        calls = cubby._facility_calls(f, today)
        calls.pop("payments")
        for name, (path, key) in OPTIONAL_CALLS.items():
            calls[name] = (path, {"facilityId": fid}, key)
        for name, (path, where, key) in calls.items():
            jobs.append((fid, name, path, where, key))
        # Both bounds on every window (without either, Cubby answers with the last month only).
        for a, b in month_windows(since[fid], today):
            jobs.append((fid, "payments", "payments/search",
                         {"facilityId": fid, "paymentDateOnOrAfter": a.isoformat(), "paymentDateOnOrBefore": b.isoformat()},
                         "payments"))

    def call(job):
        fid, name, path, where, key = job
        try:
            return job, cubby.rows_of(cubby._post(path, where), key, path), None
        except cubby.NoList as e:
            if name in cubby.MAY_BE_EMPTY:
                return job, KEEP, f"{name}: {e.message}, so the last copy was kept"[:300]
            return job, None, f"{name}: {e.message}"[:300]
        except cubby.CubbyError as e:
            return job, None, f"{name}: {e.message}"[:300]
        except Exception as e:  # noqa: BLE001 - one bad call fails its facility, not the run
            return job, None, f"{name}: {type(e).__name__}"

    with ThreadPoolExecutor(max_workers=WORKERS) as pool:
        for (fid, name, *_), rows, err in pool.map(call, jobs):
            slot = out[fid]
            if rows is KEEP:
                slot.setdefault("kept", set()).add(name)
                slot.setdefault("warnings", []).append(err)
            elif err:
                slot.setdefault("warnings" if name in OPTIONAL_CALLS else "errors", []).append(err)
            elif name == "payments":
                slot["payments"] += rows or []
            else:
                slot[name] = rows or []
    return out


# ── Write ─────────────────────────────────────────────────────────────────────

def _name(c: dict) -> str:
    return (c.get("name") or f"{c.get('firstName') or ''} {c.get('lastName') or ''}").strip()


# ── Tenant details (Operations > Tenants, Neil, 11/17/2026) ───────────────────
# A read-only copy: Cubby stays the source of truth. routers/ops_tenants.py
# builds its live re-read with the same helpers, so a stored row reads the
# same whichever of the two wrote it.

def _text(v, cap: int = 300) -> str:
    """A Cubby value as a short string ('' for anything that is not one)."""
    return str(v).strip()[:cap] if isinstance(v, (str, int, float)) and not isinstance(v, bool) else ""


def gate_code_hash(code) -> str:
    """The keyed hash a gate code is searched by ('' for no code)."""
    code = _text(code, 64)
    return hmac.new(_GATE_SECRET, code.encode(), hashlib.sha256).hexdigest() if code else ""


def gate_fields(codes: list) -> dict:
    """The ops_tenants gate columns from a customer's access-codes rows at one
    facility. A tenant with several codes keeps the first enabled one."""
    rows = [c for c in codes or [] if isinstance(c, dict) and _text(c.get("code"), 64)]
    pick = next((c for c in rows if c.get("enabled")), rows[0] if rows else None)
    if pick is None:
        return {"gate_code": "", "gate_code_hash": "", "gate_code_enabled": False}
    code = _text(pick.get("code"), 64)
    return {"gate_code": secret_box.encrypt(code), "gate_code_hash": gate_code_hash(code),
            "gate_code_enabled": bool(pick.get("enabled"))}


def tenant_fields(c: dict) -> dict:
    """The ops_tenants columns a customers/search row fills. The contact block
    is absent when the API key has no PII access: blanks then, never a
    failure. Date of birth and ID type / number are never read."""
    contact = c.get("contact") if isinstance(c.get("contact"), dict) else {}
    phone = _text(contact.get("phone"), 60)
    prefs = c.get("communicationPreferences")
    return {"name": _text(_name(c)), "first_name": _text(c.get("firstName")), "last_name": _text(c.get("lastName")),
            "company_name": _text(c.get("companyName")), "email": _text(contact.get("email")).lower(),
            "phone": phone, "phone_digits": re.sub(r"\D", "", phone),
            "address": _text(contact.get("address")), "address2": _text(contact.get("address2")),
            "city": _text(contact.get("city"), 120), "state": _text(contact.get("state"), 60),
            "zip": _text(contact.get("zip"), 20), "country": _text(contact.get("country"), 60),
            "military": bool(c.get("military")), "comm_prefs": prefs if isinstance(prefs, dict) else None,
            "cubby_updated_at": _text(c.get("updatedAt"), 40)}


def tenant_search_text(name: str, company: str, email: str, unit_names: str, plates) -> str:
    """What the directory's search box matches, lowercased. A plate is kept as
    written and without its spaces and dashes, so "7ABC123" finds "7ABC 123"."""
    parts = [name, company, email, unit_names]
    for p in plates or []:
        parts += [p, re.sub(r"[^A-Za-z0-9]", "", p)]
    return " ".join(dict.fromkeys(x.strip().lower() for x in parts if x and x.strip()))[:2000]


def _lease_extra(le: dict) -> dict:
    """What strip_pii drops from a lease: alternate contacts and the vehicle."""
    alts = []
    for a in le.get("alternativeContacts") if isinstance(le.get("alternativeContacts"), list) else []:
        if isinstance(a, dict):
            row = {"name": _text(a.get("name")), "phone": _text(a.get("phone"), 60), "email": _text(a.get("email"))}
            if any(row.values()):
                alts.append(row)
    # A vehicle left on a lease that no longer stores one is not shown in Cubby either.
    v = le.get("vehicle") if isinstance(le.get("vehicle"), dict) and le.get("storingVehicle") is not False else {}
    return {"alt_contacts": alts[:10], "vehicle_type": _text(v.get("type"), 60),
            "vehicle_plate": _text(v.get("licenseNumber"), 30).upper(), "vehicle_state": _text(v.get("state"), 30)}


def _tenant_rows(fid: str, pulled: dict, wanted: set, unit_name: dict, stamp: str) -> tuple[list, list]:
    """(ops_tenants rows, ops_lease_extras rows) for one facility, from the
    pulled rows as Cubby sent them. One tenant row per customer in `wanted`
    (everyone this facility's rows point at). No I/O."""
    today_s = pulled["today"].isoformat()
    extras, seen = [], set()
    active, plates = defaultdict(list), defaultdict(list)
    for le in pulled.get("leases", []):
        lid = _rid(le, "leaseId", "unitId", "customerId", "moveInDate")
        if lid in seen:
            continue
        seen.add(lid)
        cid, uid = str(le.get("customerId") or ""), str(le.get("unitId") or "")
        # The screen's own rule for a live tenancy (cubby.summarize_facility):
        # no move-out date, or one that has not come yet.
        out = str(le.get("moveOutDate") or "")[:10]
        if cid and not (out and out <= today_s):
            active[cid].append(unit_name.get(uid, ""))
        extra = _lease_extra(le)
        if extra["vehicle_plate"]:
            plates[cid].append(extra["vehicle_plate"])
        if extra["alt_contacts"] or extra["vehicle_plate"] or extra["vehicle_type"]:
            extras.append({"id": f"{fid}:{lid}", "facility_id": fid, "lease_id": lid, "customer_id": cid,
                           "unit_id": uid, **extra, "synced_at": stamp})

    by_id = {}
    for c in pulled.get("customers", []):
        by_id.setdefault(str(c.get("customerId") or ""), c)
    # A customer Cubby's customers/search did not return still gets a row,
    # under the name the rent roll or the receivables line carries.
    named = {}
    for r in pulled.get("rent_roll", []) + pulled.get("receivables", []):
        if r.get("customerId") and r.get("customerName"):
            named.setdefault(str(r["customerId"]), {"name": r.get("customerName"), "companyName": r.get("companyName")})
    codes = defaultdict(list)
    for a in pulled.get("access_codes") or []:
        if isinstance(a, dict) and a.get("customerId"):
            codes[str(a["customerId"])].append(a)

    tenants = []
    for cid in sorted({str(c) for c in wanted if c}):
        f = tenant_fields(by_id.get(cid) or named.get(cid) or {})
        if not f["name"]:
            f["name"] = _text((named.get(cid) or {}).get("name"))
        names = ", ".join(sorted(n for n in set(active.get(cid, [])) if n))
        tenants.append({"id": f"{fid}:{cid}", "facility_id": fid, "customer_id": cid, **f, **gate_fields(codes.get(cid)),
                        "current": cid in active, "unit_names": names,
                        "search_text": tenant_search_text(f["name"], f["company_name"], f["email"], names, plates.get(cid)),
                        "synced_at": stamp})
    return tenants, extras


def _write_tenants(db, fid: str, tenants: list, extras: list) -> dict:
    """Replace one facility's ops_tenants and ops_lease_extras rows in the
    open session. Plain table statements on purpose: an ORM write would put
    every phone number and address into the change log (audit_capture), and
    this copy is synced in - Cubby is the record."""
    import models as m
    for model, rows in ((m.OpsTenant, tenants), (m.OpsLeaseExtra, extras)):
        t = model.__table__
        db.execute(t.delete().where(t.c.facility_id == fid))
        if rows:
            db.execute(t.insert(), rows)
    return {"tenants": len(tenants), "tenants_with_phone": sum(1 for t in tenants if t["phone_digits"]),
            "lease_extras": len(extras)}


def _write_facility(db, org: str, fac: dict, pulled: dict, stamp: str) -> dict:
    """Replace one facility's rows in the open session (the caller commits).
    Returns the row counts."""
    import models as m
    fid = fac["facilityId"]
    today: date = pulled["today"]

    kept = pulled.get("kept") or set()
    keeps = {m.CubbyLead: "leads", m.CubbyReceivable: "receivables", m.CubbyTask: "tasks"}
    for model in (m.CubbyUnit, m.CubbyRental, m.CubbyCustomer, m.CubbyLead, m.CubbyReceivable, m.CubbyTask):
        if keeps.get(model) in kept:
            continue
        db.query(model).filter(model.facility_id == fid).delete(synchronize_session=False)

    def insert(model, rows):
        if rows:
            db.execute(model.__table__.insert(), rows)

    # Units: the rent-roll line and the units/search row, joined on unitId.
    rr = {str(r.get("unitId")): strip_pii(r) for r in pulled.get("rent_roll", []) if r.get("unitId")}
    us = {str(u.get("unitId")): strip_pii(u) for u in pulled.get("units", []) if u.get("unitId")}
    units = []
    for uid in sorted(set(rr) | set(us)):
        r, u = rr.get(uid), us.get(uid)
        units.append({"id": f"{fid}:{uid}", "facility_id": fid, "unit_id": uid,
                      "unit_name": ((r or {}).get("unitName") or (u or {}).get("name") or "").strip(),
                      "status": (r or {}).get("status") or "", "customer_id": (r or {}).get("customerId") or "",
                      "data": {"rentRoll": r, "unit": u}})
    insert(m.CubbyUnit, units)

    leases, seen = [], set()
    for le in pulled.get("leases", []):
        le = strip_pii(le)
        lid = _rid(le, "leaseId", "unitId", "customerId", "moveInDate")
        if lid in seen:
            continue
        seen.add(lid)
        leases.append({"id": f"{fid}:{lid}", "facility_id": fid, "lease_id": lid, "unit_id": le.get("unitId") or "",
                       "customer_id": le.get("customerId") or "", "move_in_date": (le.get("moveInDate") or "")[:10],
                       "move_out_date": (le.get("moveOutDate") or "")[:10], "data": le})
    insert(m.CubbyRental, leases)

    leads, seen = [], set()
    for ld in pulled.get("leads", []):
        ld = strip_pii(ld)
        lid = _rid(ld, "leadId", "customerId", "createdAt", "status")
        if lid in seen:
            continue
        seen.add(lid)
        leads.append({"id": f"{fid}:{lid}", "facility_id": fid, "lead_id": lid, "customer_id": ld.get("customerId") or "",
                      "status": ld.get("status") or "", "created_at": ld.get("createdAt") or "", "data": ld})
    insert(m.CubbyLead, leads)

    # One line per LEASE (12/27/2026): keyed by unit and customer, the second
    # lease of one person on one unit was dropped and its debt with it.
    recs, seen = [], set()
    for e in pulled.get("receivables", []):
        e = strip_pii(e)
        key = str(e.get("leaseId") or "") or f"{e.get('unitId') or ''}:{e.get('customerId') or ''}"
        if key == ":":
            key = _rid(e, "", "unitName", "customerName", "totalAmount")
        if key in seen:
            continue
        seen.add(key)
        recs.append({"id": f"{fid}:{key}", "facility_id": fid, "unit_id": e.get("unitId") or "",
                     "customer_id": e.get("customerId") or "", "total_cents": int(e.get("totalAmount") or 0), "data": e})
    insert(m.CubbyReceivable, recs)

    tasks, seen = [], set()
    for t in pulled.get("tasks", []):
        t = strip_pii(t)
        # tasks/search calls it `id`. Read as "taskId" it was never there, so two
        # tasks with one title, day and unit became one (12/27/2026).
        tid = str(t.get("id") or "") or _rid(t, "taskId", "title", "dueDate", "unitId")
        if tid in seen:
            continue
        seen.add(tid)
        tasks.append({"id": f"{fid}:{tid}", "facility_id": fid, "task_id": tid, "unit_id": t.get("unitId") or "",
                      "due_date": t.get("dueDate") or "", "data": t})
    insert(m.CubbyTask, tasks)

    # Customers: the name only, and only for people this facility's rows point at.
    wanted = ({row["customer_id"] for row in units + leases + leads + recs if row["customer_id"]}
              | {str(p.get("customerId")) for p in pulled.get("payments", []) if p.get("customerId")}
              | {str(t["data"].get("customerId")) for t in tasks if t["data"].get("customerId")})
    for model, name in keeps.items():            # the people on a kept list keep their names
        if name in kept:
            wanted |= {str(d["customerId"]) for (d,) in db.query(model.data).filter(model.facility_id == fid).all()
                       if (d or {}).get("customerId")}
    custs, seen = [], set()
    for c in pulled.get("customers", []):
        cid = str(c.get("customerId") or "")
        if not cid or cid not in wanted or cid in seen:
            continue
        seen.add(cid)
        custs.append({"id": f"{fid}:{cid}", "facility_id": fid, "customer_id": cid, "name": _name(c)})
    insert(m.CubbyCustomer, custs)

    # Payments: replace the re-read window (and any id read again), keep the rest.
    since = pulled["payments_from"].isoformat()
    pays = {}
    for p in pulled.get("payments", []):
        p = strip_pii(p)
        pid = _rid(p, "paymentId", "customerId", "createdAt", "amount", "methodType")
        pays[pid] = {"id": f"{fid}:{pid}", "facility_id": fid, "payment_id": pid, "customer_id": p.get("customerId") or "",
                     "payment_date": payment_day(p), "status": p.get("status") or "",
                     "amount_cents": int(p.get("amount") or 0), "data": p}
    if "payments" not in kept:
        db.query(m.CubbyPayment).filter(m.CubbyPayment.facility_id == fid,
                                        m.CubbyPayment.payment_date >= since).delete(synchronize_session=False)
    ids = [r["id"] for r in pays.values()]
    for i in range(0, len(ids), 500):
        db.query(m.CubbyPayment).filter(m.CubbyPayment.id.in_(ids[i:i + 500])).delete(synchronize_session=False)
    insert(m.CubbyPayment, list(pays.values()))

    row = db.get(m.CubbyFacility, fid)
    if row is None:
        row = m.CubbyFacility(facility_id=fid)
        db.add(row)
    row.organization = org
    row.name = fac.get("name") or ""
    row.time_zone = fac.get("timeZone") or ""
    row.enabled = True
    row.data = {k: fac.get(k) for k in _FACILITY_KEYS if k in fac}
    row.synced_at = stamp
    if "payments" not in kept:
        row.payments_synced_through = today.isoformat()
    counts = {"units": len(units), "rentals": len(leases), "leads": len(leads), "receivables": len(recs),
              "tasks": len(tasks), "customers": len(custs), "payments": len(pays)}

    # Tenant details (Neil, 11/17/2026), from the UNSTRIPPED rows, in the same
    # transaction. Behind a savepoint: an odd payload there keeps the previous
    # tenant rows and leaves a warning - it never costs the facility the
    # figures above, which every other Operations screen reads.
    try:
        rows = _tenant_rows(fid, pulled, wanted, {u["unit_id"]: u["unit_name"] for u in units}, stamp)
        with db.begin_nested():
            counts.update(_write_tenants(db, fid, *rows))
    except Exception as e:  # noqa: BLE001 - the type only: the message can quote a row
        pulled.setdefault("warnings", []).append(f"tenants: kept from the previous sync ({type(e).__name__})")
        print(f"[cubby] tenant details not updated for {fid}: {type(e).__name__}")
        counts.update({"tenants": 0, "tenants_with_phone": 0, "lease_extras": 0})
    return counts


# ── The run ───────────────────────────────────────────────────────────────────

class _Refused(Exception):
    """Cubby's answer is not believed. The message is plain words, no data."""


# What a facility that had some can never suddenly have none of. Tasks, money
# owed and leads are left out: an empty list of those can be true.
_NEVER_EMPTIES = (("rent_roll", "rent roll"), ("units", "unit list"), ("leases", "leases"), ("customers", "customers"))


def _shrunk(db, fid: str, pulled: dict) -> None:
    """Refuse an answer that is empty where the last good copy was not. A new
    facility, with nothing saved yet, may be empty."""
    import models as m
    U = m.CubbyUnit
    empty = [(k, words) for k, words in _NEVER_EMPTIES if not pulled.get(k)]
    if not empty:
        return
    had = {"leases": lambda: db.query(m.CubbyRental.id).filter(m.CubbyRental.facility_id == fid).first(),
           "customers": lambda: db.query(m.CubbyCustomer.id).filter(m.CubbyCustomer.facility_id == fid).first()}
    kinds = {k for k, _ in empty}
    if kinds & {"rent_roll", "units"}:
        lines = [d or {} for (d,) in db.query(U.data).filter(U.facility_id == fid).all()]
        had["rent_roll"] = lambda: any(d.get("rentRoll") for d in lines)
        had["units"] = lambda: any(d.get("unit") for d in lines)
    gone = [words for k, words in empty if had[k]()]
    if gone:
        raise _Refused(f"Cubby answered with an empty {' and '.join(gone)}, so the last copy was kept")


def _facility_list(db) -> tuple[list[dict], str, set, str]:
    """(facilities, organization name, ids to leave as they are, a note).
    Raises _Refused when Cubby names none and Nexus knows some."""
    import models
    F = models.CubbyFacility
    orgs = cubby.rows_of(cubby._post("organizations/search", {}), "organizations", "organizations/search")
    known = {f.facility_id: str((f.data or {}).get("organizationId") or "")
             for f in db.query(F).filter(F.enabled.is_(True)).all()}
    db.commit()              # nothing held while Cubby is asked
    facilities, keep, note = [], set(), ""
    for org in orgs:
        oid = org["organizationId"]
        rows = cubby.rows_of(cubby._post("facilities/search", {"organizationId": oid}), "facilities", "facilities/search")
        if not rows:
            mine = {fid for fid, o in known.items() if o == str(oid)}
            if mine:
                keep |= mine
                note = "Cubby listed no facilities for an organization that had some, so the last copy was kept"
        facilities += rows
    facilities = [f for f in facilities if f.get("enabled", True) and f.get("facilityId")]
    if known and not facilities:
        raise _Refused("Cubby listed no facilities, so the last copy was kept")
    return facilities, (orgs[0].get("name") if orgs else ""), keep, note


def run_claimed(run_id: str) -> dict:
    """Do the sync for a run opened by claim(). Blocking. Always closes the run."""
    with _heartbeat(run_id):
        return _run(run_id)


def _lost(run_id: str) -> dict:
    """Another run took over while this one was silent: write nothing more."""
    print(f"[cubby] sync {run_id} was closed as dead while it was still going - it stopped writing")
    return {"status": "lost"}


def _run(run_id: str) -> dict:
    import models
    from database import SessionLocal
    results: dict[str, dict] = {}
    db = SessionLocal()
    try:
        facilities, org_name, keep, list_note = _facility_list(db)
    except _Refused as e:
        _finish(run_id, "failed", {}, f"Facility list: {e}")
        return {"status": "failed"}
    except cubby.CubbyError as e:
        _finish(run_id, "failed", {}, f"Facility list: {e.message}"[:300])
        return {"status": "failed"}
    except Exception as e:  # noqa: BLE001
        _finish(run_id, "failed", {}, f"Facility list: {type(e).__name__}")
        return {"status": "failed"}
    finally:
        db.close()

    db = SessionLocal()
    try:
        if not _mine(db, run_id):
            return _lost(run_id)
        known = {f.facility_id: f.payments_synced_through for f in db.query(models.CubbyFacility).all()}
        # A facility Cubby no longer lists is hidden, not deleted.
        live = {f["facilityId"] for f in facilities} | keep
        for f in db.query(models.CubbyFacility).filter(models.CubbyFacility.enabled.is_(True)).all():
            if f.facility_id not in live:
                f.enabled = False
        db.commit()
    finally:
        db.close()

    since = {f["facilityId"]: payments_from(known.get(f["facilityId"], ""), cubby._facility_today(f)) for f in facilities}
    pulled = _pull_all(facilities, since)

    for fac in facilities:
        fid = fac["facilityId"]
        name = cubby._short(fac)
        got = pulled[fid]
        if got.get("errors"):
            results[fid] = {"name": name, "status": "failed", "error": "; ".join(got["errors"])[:600]}
            continue
        db = SessionLocal()
        try:
            if not _mine(db, run_id):
                return _lost(run_id)
            _shrunk(db, fid, got)
            counts = _write_facility(db, org_name, fac, got, _iso(_now()))
            db.commit()
            results[fid] = {"name": name, "status": "ok", "counts": counts}
            if got.get("warnings"):
                results[fid]["warnings"] = [w[:300] for w in got["warnings"]]
        except _Refused as e:
            db.rollback()
            results[fid] = {"name": name, "status": "failed", "error": str(e)}
        except Exception as e:  # noqa: BLE001 - this facility keeps its previous rows
            db.rollback()
            results[fid] = {"name": name, "status": "failed", "error": f"Saving: {type(e).__name__}"}
        finally:
            db.close()

    if not _beat(run_id):
        return _lost(run_id)

    # Pricing Insights (Oct 20 2026, cubby_pricing.py): pricing groups,
    # discounts and scheduled rent changes, change-tracked. READ ONLY, and its
    # own try - it can never fail the facility rows above.
    try:
        import cubby_pricing
        saved = [f for f in facilities if results.get(f["facilityId"], {}).get("status") == "ok"]
        for fid, st in cubby_pricing.sync(saved).items():
            results[fid]["pricing"] = st
    except Exception as e:  # noqa: BLE001
        print(f"[cubby] pricing sync skipped: {type(e).__name__}")

    if not _beat(run_id):
        return _lost(run_id)

    # Cubby tasks -> Nexus Tasks (Neil, Oct 30 2026, cubby_tasks.py): the
    # facilities whose rows were just saved. Its own try, like pricing - it
    # can never fail the facility rows above.
    try:
        import cubby_tasks
        cubby_tasks.after_sync([f["facilityId"] for f in facilities
                                if results.get(f["facilityId"], {}).get("status") == "ok"])
    except Exception as e:  # noqa: BLE001
        print(f"[cubby] task sync skipped: {type(e).__name__}")
    try:   # Marketing's facts from the warehouse (cubby_marketing_wh.py), at most hourly
        import cubby_marketing_wh
        cubby_marketing_wh.after_sync()
    except Exception as e:  # noqa: BLE001
        print(f"[cubby] marketing facts skipped: {type(e).__name__}")

    ok = [r for r in results.values() if r["status"] == "ok"]
    state = "ok" if len(ok) == len(results) else "partial" if ok else "failed"
    if not results:
        state = "ok"
    errors = "; ".join(f"{r['name']}: {r['error']}" for r in results.values() if r["status"] != "ok")
    if list_note:
        state = "partial" if ok else "failed"
        errors = "; ".join(x for x in (list_note, errors) if x)
    if not _beat(run_id):
        return _lost(run_id)
    _finish(run_id, state, results, errors)
    if ok:
        try:
            cubby.after_sync()
        except Exception as e:  # noqa: BLE001 - the history row is a bonus
            print(f"[cubby] snapshot after sync skipped: {type(e).__name__}")
        try:
            import ops_insights
            ops_insights.forget()   # recomputed on the next read from the new rows
        except Exception as e:  # noqa: BLE001
            print(f"[cubby] insights refresh skipped: {type(e).__name__}")
    print(f"[cubby] sync {state}: {len(ok)} of {len(results)} facilities")
    return {"status": state, "facilities": results}


def sync_all(trigger: str = "schedule", requested_by: str = "") -> dict:
    """Pull every facility into the database. Blocking - call it in a thread.
    Returns {"status": "skipped"} when another run holds the lock."""
    if trigger == "schedule" and job_switch.off("cubby_snapshot"):   # Workflows > Automations switch
        return {"status": "off"}
    rid = claim(trigger, requested_by)
    if rid is None:
        return {"status": "skipped"}
    try:
        return run_claimed(rid)
    except Exception as e:  # noqa: BLE001 - never leave the lock row open
        _finish(rid, "failed", {}, f"{type(e).__name__}")
        raise


def run_in_background(run_id: str) -> None:
    def go():
        try:
            run_claimed(run_id)
        except Exception as e:  # noqa: BLE001
            _finish(run_id, "failed", {}, f"{type(e).__name__}")
            print(f"[cubby] background sync failed: {type(e).__name__}")
    threading.Thread(target=go, daemon=True, name="cubby-sync").start()
