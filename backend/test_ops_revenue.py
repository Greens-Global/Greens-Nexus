"""Operations > Revenue Management (ops_revenue.py + routers/ops_revenue.py):
eligibility, cap math, preview totals, the batch lifecycle, permissions and
Entered in Cubby, and the push behind the Operations switch (OFF by default,
Oct 21 2026): with it off httpx.post fails the test on any Cubby call that is not
a read, and no HTTP leaves the test. The ECRI push (12/09/2026): the live
check and its holds, the date floor, the read-back (confirmed / mismatch),
an unanswered send (unknown, never resent), Check, Cubby's Tenant rates import
file, the letters, Applied only when every row is in Cubby, and the sync's
read-back with its one bell per batch - against a fake Cubby that keeps its
own leases. Runs on the throwaway SQLite conftest gives the run. Run alone:
python -m pytest test_ops_revenue.py"""
import io
import itertools
from datetime import date, datetime, timezone

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import auth
import cubby
import cubby_pricing
import models
import ops_cubby_push
import ops_revenue as rev
import ops_revenue_reconcile as recon
from auth import get_current_user
from database import SessionLocal

TODAY = date(2026, 10, 20)
FAC = {"facilityId": "fac_t", "name": "Greens Storage Temecula", "timeZone": "America/Los_Angeles"}
S = dict(rev.DEFAULT_STRATEGY, name="Annual 8%")


def _unit(uid, rent, street, move_in="2024-01-10", **extra):
    row = {"unitId": uid, "unitName": uid.upper(), "status": "RENTED", "standardRate": street,
           "monthlyRentalAmount": rent, "customerId": f"cust_{uid}", "customerName": f"Tenant {uid}",
           "pricingGroupName": "10x10", "moveInDate": move_in, "paidThroughDate": "2026-10-31"}
    row.update(extra)
    return row


def _raw():
    return {
        "today": TODAY,
        "rent_roll": [
            _unit("a1", 10000, 15000),                                        # long stay, well under street
            _unit("a2", 14500, 15000),                                        # 8% would pass street: capped
            _unit("a3", 10000, 15000, move_in="2026-06-01"),                  # too new
            _unit("a4", 10000, 15000, lastRentChangeDate="2026-05-01"),       # raised recently (Cubby)
            _unit("a5", 10000, 15000),                                        # owes money
            _unit("a6", 0, 15000),                                            # comped
            _unit("a7", 16000, 15000),                                        # already above street
            _unit("b1", 20000, 25000, pricingGroupName="10x20"),
            {"unitId": "v1", "unitName": "V1", "status": "VACANT", "standardRate": 15000, "pricingGroupName": "10x10"},
        ],
        "receivables": [{"unitId": "a5", "totalAmount": 5000}],
        "leases": [{"leaseId": f"lease_{u}", "unitId": u, "customerId": f"cust_{u}", "moveInDate": "2024-01-10",
                    "moveOutDate": None} for u in ("a1", "a2", "a3", "a4", "a5", "a6", "a7")]
        + [{"leaseId": "lease_b1", "unitId": "b1", "customerId": "cust_b1", "moveInDate": "2024-01-10",
            "rentChangeScheduledDate": "2026-11-01", "rentChangeNewRentAmount": 21000},
           {"leaseId": "lease_old", "unitId": "a1", "moveInDate": "2020-01-01", "moveOutDate": "2023-12-31"}],
    }


# ── Pure rules ────────────────────────────────────────────────────────────────

def test_months_between_counts_whole_months():
    assert rev.months_between(date(2026, 1, 15), date(2026, 2, 14)) == 0
    assert rev.months_between(date(2026, 1, 15), date(2026, 2, 15)) == 1
    assert rev.months_between(date(2025, 10, 20), date(2026, 10, 20)) == 12
    assert rev.months_between(None, TODAY) is None


def test_tenant_rows_gap_balance_and_last_change():
    rows = {t["unit"]: t for t in rev.tenant_rows(_raw(), nexus_last={"lease_a1": "2025-03-01"})}
    assert "V1" not in rows                                     # vacant units are not tenants
    a1 = rows["A1"]
    assert (a1["leaseId"], a1["gap"], a1["gapPct"]) == ("lease_a1", 5000, 33.3)   # the active lease, not the old one
    assert (a1["lastIncrease"], a1["lastIncreaseSource"]) == ("2025-03-01", "nexus")
    assert rows["A4"]["lastIncreaseSource"] == "cubby" and rows["A4"]["monthsSinceIncrease"] == 5
    assert rows["A5"]["balance"] == 5000
    assert rows["B1"]["scheduled"] == {"date": "2026-11-01", "amount": 21000}
    assert a1["monthsStayed"] == 33


def test_eligibility_rules_and_cap_math():
    rows = rev.tenant_rows(_raw())
    out = {r["unit"]: r for r in (rev.propose(S, t, date(2026, 12, 1)) for t in rows)}
    assert out["A1"]["eligible"] and out["A1"]["newRent"] == 10800 and out["A1"]["increasePct"] == 8.0
    assert out["A2"]["newRent"] == 15000 and out["A2"]["capped"]                  # 15660 capped at street
    assert "Moved in less than 12 months" in out["A3"]["reasons"][0]
    assert "Rent changed less than 12 months" in out["A4"]["reasons"][0]
    assert out["A5"]["reasons"] == ["Has a balance due"]
    assert "Comped" in out["A6"]["reasons"][0]
    assert out["A7"]["reasons"] == ["Already at or above the cap"]
    assert "already scheduled in Cubby" in out["B1"]["reasons"][0]
    # Balance rule off: A5 qualifies.
    assert rev.propose({**S, "skipBalance": False}, next(t for t in rows if t["unit"] == "A5"), TODAY)["eligible"]


def test_cap_variants_amount_and_rounding():
    t = rev.tenant_rows(_raw())[1]                                                # A2: 14500 vs street 15000
    plus = rev.propose({**S, "capMode": "street_plus", "capPct": 3}, t, TODAY)
    assert plus["newRent"] == 15450                                              # street + 3%
    none = rev.propose({**S, "capMode": "none"}, t, TODAY)
    assert none["newRent"] == 15700                                              # 15660 rounded to a whole dollar
    exact = rev.propose({**S, "capMode": "none", "roundDollar": False}, t, TODAY)
    assert exact["newRent"] == 15660
    amt = rev.propose({**S, "method": "amount", "increaseCents": 2500, "capMode": "none"}, t, TODAY)
    assert amt["newRent"] == 17000 and amt["increase"] == 2500


def test_months_count_to_the_effective_date():
    t = next(x for x in rev.tenant_rows(_raw()) if x["unit"] == "A4")           # changed 05/01/2026
    assert not rev.propose(S, t, date(2027, 4, 30))["eligible"]
    assert rev.propose(S, t, date(2027, 5, 1))["eligible"]


def test_preview_totals():
    rows = rev.in_scope(rev.tenant_rows(_raw()), {"type": "unit_type", "unitType": "10x10"})
    out = rev.preview(S, rows, date(2026, 12, 1))
    t = out["totals"]
    assert (t["inScope"], t["eligible"], t["skipped"]) == (7, 2, 5)
    assert t["currentMonthly"] == 24500 and t["monthlyIncrease"] == 800 + 500
    assert t["annualIncrease"] == 1300 * 12 and t["newMonthly"] == 25800
    assert t["capped"] == 1 and t["avgIncreasePct"] == 5.3
    assert out["rows"][0]["unit"] == "A1"                                        # biggest increase first
    assert sum(t["skippedBy"].values()) == 5


def test_notice_dates():
    assert rev.earliest_effective(TODAY, 30) == date(2026, 11, 19)
    assert rev.notice_date(date(2026, 12, 1), 30) == date(2026, 11, 1)


# ── Endpoints ─────────────────────────────────────────────────────────────────


def test_letter_rows_and_cubby_sends_notice():
    class C:
        def __init__(self, status):
            self.status = status
    rows = [C(s) for s in rev.CHANGE_STATUSES]
    # Never a letter for a row Cubby holds differently or that may not have landed.
    assert [c.status for c in rev.letter_rows(rows, False)] == [
        s for s in rev.CHANGE_STATUSES if s not in ("removed", "withdrawn", "mismatch", "unknown")]
    left = [c.status for c in rev.letter_rows(rows, True)]
    assert not set(left) & {"removed", "withdrawn", "confirmed", "in_file", "pushed", "mismatch", "unknown"}
    assert "pending" in left and "entered" in left


# ── Endpoints ─────────────────────────────────────────────────────────────────

TABLES = (models.OpsRevenueStrategy, models.OpsRevenueBatch, models.OpsRevenueChange, models.OpsRevenueAudit, models.OpsTenantComment)


def _is_read(url: str) -> bool:
    """A Cubby call Nexus may make: a `*/search` or one of Cubby's `reports/*`."""
    path = str(url).rsplit("/v1/", 1)[-1]
    return path.endswith("/search") or path.startswith("reports/")


def _cubby_leases() -> dict:
    """Cubby's own leases, as leases/search answers them, from the fake rent roll."""
    rent = {u["unitId"]: u.get("monthlyRentalAmount") for u in _raw()["rent_roll"]}
    out = {}
    for le in _raw()["leases"]:
        if le.get("moveOutDate"):
            continue
        out[le["leaseId"]] = {"leaseId": le["leaseId"], "unitId": le["unitId"], "customerId": le.get("customerId"),
                              "facilityId": "fac_t", "monthlyRentalAmount": rent[le["unitId"]], "moveOutDate": None,
                              "rentChangeScheduledDate": le.get("rentChangeScheduledDate"),
                              "rentChangeNewRentAmount": le.get("rentChangeNewRentAmount")}
    return out


class Guard:
    """httpx.post for the whole test: a fake Cubby that keeps its own leases.
    A Cubby write fails the test unless the test set `writes = True`; reads
    (leases/search) are answered from `leases`; nothing real is ever sent.

    send: ok (Cubby schedules it) | other (Cubby holds a different amount) |
          refuse (400) | timeout (no answer, did not land) |
          landed (no answer, but it landed) | down (502, did not land)"""

    def __init__(self):
        self.calls, self.bodies, self.writes = [], [], False
        self.when, self.notice = "2026-12-01", "2026-11-01"
        self.sched: dict = {}          # lease id -> schedule (None = Cubby gives none)
        self.leases = _cubby_leases()
        self.send = "ok"
        self.read_fail = False
        self.readback_fail = False     # leases/search fails once a change-rents went out

    def paths(self):
        return [p for p, _ in self.bodies]

    def __call__(self, url, *a, json=None, **k):
        assert _is_read(url) or self.writes, f"Nexus must not write to Cubby with the switch off, but it called {url}"
        self.calls.append(url)
        path = str(url).rsplit("/v1/", 1)[-1]
        self.bodies.append((path, json))

        class R:
            status_code = 200
        r = R()
        body = {"data": {}}
        if path == "leases/search":
            if self.read_fail or (self.readback_fail and "leases/change-rents" in self.paths()):
                r.status_code, body = 503, {"errors": ["Cubby is down"]}
            else:
                assert json == {"where": {"facilityId": "fac_t"}}
                body = {"data": {"leases": [dict(v) for v in self.leases.values()]}}
        elif path == "leases/get-rent-change-schedules":
            got = []
            for lid in json["leaseIds"]:
                s = self.sched.get(lid, {"rentChangeDate": self.when, "noticeDate": self.notice})
                if s is not None:
                    got.append({"leaseId": lid, **s})
            body = {"data": {"rentChangeSchedules": got}}
        elif path == "leases/change-rents":
            assert len(json["leases"]) == 1, "one lease per change-rents call"
            row = json["leases"][0]
            if self.send in ("timeout", "landed"):
                if self.send == "landed":
                    self._schedule(row)
                raise httpx.ReadTimeout("Cubby took too long")
            if self.send == "refuse":
                r.status_code, body = 400, {"errors": ["Lease is closed"]}
            elif self.send == "down":
                r.status_code, body = 502, {"errors": ["Bad gateway"]}
            elif self.send == "other":
                self._schedule({**row, "newRentAmount": row["newRentAmount"] + 100})
            else:
                self._schedule(row)
        else:
            raise AssertionError(path)
        r.json = lambda: body
        return r

    def _schedule(self, row):
        le = self.leases[row["leaseId"]]
        le["rentChangeScheduledDate"] = row["rentChangeDate"] + "T00:00:00.000Z"
        le["rentChangeNewRentAmount"] = row["newRentAmount"]


@pytest.fixture
def client(monkeypatch):
    db = SessionLocal()
    try:
        for t in TABLES:
            db.query(t).delete()
        db.query(models.NexusSetting).filter(models.NexusSetting.key == ops_cubby_push.SETTINGS_KEY).delete()
        db.query(models.NexusNotification).filter(models.NexusNotification.type == recon.BELL_TYPE).delete()
        db.query(models.CubbyRental).filter(models.CubbyRental.facility_id == "fac_t").delete()
        db.commit()
    finally:
        db.close()
    from routers import ops_revenue as router_mod
    monkeypatch.setattr(router_mod, "_facility_rows", lambda fid: (FAC, _raw()) if fid == "fac_t" else (None, None))
    monkeypatch.setattr(cubby, "_facility_today", lambda fac: TODAY)
    # Stamps on the fake today, one second apart, so "the day the file was made" is TODAY.
    tick = itertools.count()
    monkeypatch.setattr(rev, "now_iso", lambda: datetime.fromtimestamp(
        datetime(2026, 10, 20, 17, 0, tzinfo=timezone.utc).timestamp() + next(tick), timezone.utc).isoformat())
    guard = Guard()
    monkeypatch.setattr(httpx, "post", guard)
    for env in (ops_cubby_push.WRITE_KEY_ENV, ops_cubby_push.READ_KEY_ENV, "WEBSITE_SITE_NAME"):
        monkeypatch.delenv(env, raising=False)
    app = FastAPI()
    app.include_router(router_mod.router)
    user = {"email": "ops.manager@greensglobal.com", "role": "manager", "level": 3}
    app.dependency_overrides[get_current_user] = lambda: user
    c = TestClient(app)
    c.user, c.guard = user, guard
    return c


STRAT = {"name": "Annual 8%", "method": "percent", "increase_pct": 8, "cap_mode": "street",
         "min_months_in": 12, "min_months_since": 12, "skip_balance": True, "notice_days": 30}


def _plan(c, **over):
    sid = c.post("/facility-ops/revenue/strategies", json=STRAT).json()["id"]
    body = {"facility_id": "fac_t", "strategy_id": sid, "scope": {"type": "unit_type", "unitType": "10x10"},
            "effective_date": "2026-12-01", **over}
    return body


def test_supervisors_and_employees_are_refused(client):
    for level in (1, 2):
        client.user.update({"level": level, "role": "supervisor" if level == 2 else "employee",
                            "email": f"person{level}@greensglobal.com"})
        assert client.get("/facility-ops/revenue/tenants?facility_id=fac_t").status_code == 401
        assert client.get("/facility-ops/revenue/strategies").status_code == 401


def test_tenants_endpoint(client):
    r = client.get("/facility-ops/revenue/tenants?facility_id=fac_t").json()
    assert len(r["tenants"]) == 8 and r["unitTypes"] == ["10x10", "10x20"] and r["writeEnabled"] is False
    assert client.get("/facility-ops/revenue/tenants?facility_id=nope").status_code == 404


def test_strategy_validation(client):
    assert client.post("/facility-ops/revenue/strategies", json={**STRAT, "increase_pct": 0}).status_code == 422
    assert client.post("/facility-ops/revenue/strategies", json={**STRAT, "notice_days": 0}).status_code == 422
    sid = client.post("/facility-ops/revenue/strategies", json=STRAT).json()["id"]
    assert client.put(f"/facility-ops/revenue/strategies/{sid}", json={**STRAT, "name": "Renamed"}).json()["name"] == "Renamed"
    assert client.delete(f"/facility-ops/revenue/strategies/{sid}").status_code == 200
    assert client.get("/facility-ops/revenue/strategies").json()["strategies"] == []


def test_preview_saves_nothing_and_enforces_notice(client):
    body = _plan(client)
    r = client.post("/facility-ops/revenue/preview", json=body)
    assert r.status_code == 200
    j = r.json()
    assert j["totals"]["eligible"] == 2 and j["totals"]["monthlyIncrease"] == 1300 and j["noticeDate"] == "2026-11-01"
    db = SessionLocal()
    try:
        assert db.query(models.OpsRevenueBatch).count() == 0
    finally:
        db.close()
    early = client.post("/facility-ops/revenue/preview", json={**body, "effective_date": "2026-11-10"})
    assert early.status_code == 422 and "11/19/2026" in early.json()["detail"]
    one = client.post("/facility-ops/revenue/preview", json={**body, "scope": {"type": "tenant", "keys": ["lease_a1"]}})
    assert one.json()["totals"]["eligible"] == 1 and one.json()["scopeLabel"] == "Tenant a1 (A1)"
    inline = client.post("/facility-ops/revenue/preview", json={**{k: v for k, v in body.items() if k != "strategy_id"},
                                                                "strategy": {**STRAT, "increase_pct": 10}})
    assert inline.json()["totals"]["monthlyIncrease"] == 1000 + 500


def test_batch_lifecycle_and_entered_in_cubby(client):
    b = client.post("/facility-ops/revenue/batches", json=_plan(client)).json()
    assert b["status"] == "draft" and b["count"] == 2 and b["monthlyIncrease"] == 1300
    assert b["counts"] == {"pending": 2} and b["mayPush"] is True and b["pushHere"] is False
    # The same tenants cannot go into a second open batch.
    again = client.post("/facility-ops/revenue/preview", json=_plan(client)).json()
    assert again["totals"]["eligible"] == 0
    bid = b["id"]
    a2 = next(c for c in b["changes"] if c["unit"] == "A2")
    assert client.delete(f"/facility-ops/revenue/batches/{bid}/changes/{a2['id']}").json()["count"] == 1
    # Out of order: cannot be Applied or Notified from Draft.
    assert client.post(f"/facility-ops/revenue/batches/{bid}/status", json={"status": "applied"}).status_code == 409
    assert client.post(f"/facility-ops/revenue/batches/{bid}/status", json={"status": "notified"}).status_code == 409
    a1 = next(c for c in b["changes"] if c["unit"] == "A1")
    entered = f"/facility-ops/revenue/batches/{bid}/changes/{a1['id']}/entered"
    assert client.post(entered).status_code == 409                              # not approved yet
    assert client.get(f"/facility-ops/revenue/batches/{bid}/letters.pdf").status_code == 409
    assert client.post(f"/facility-ops/revenue/batches/{bid}/status", json={"status": "approved"}).json()["status"] == "approved"
    pdf = client.get(f"/facility-ops/revenue/batches/{bid}/letters.pdf")
    assert pdf.status_code == 200 and pdf.content[:4] == b"%PDF"
    assert client.post(f"/facility-ops/revenue/batches/{bid}/status", json={"status": "notified"}).status_code == 200
    # Applied needs every row in Cubby.
    blocked = client.post(f"/facility-ops/revenue/batches/{bid}/status", json={"status": "applied"})
    assert blocked.status_code == 409 and "Entered in Cubby" in blocked.json()["detail"]
    assert "push" not in blocked.json()["detail"].lower() and blocked.json()["detail"].startswith("1 change")
    out = client.post(entered).json()
    row = next(c for c in out["changes"] if c["id"] == a1["id"])
    assert row["status"] == "entered" and row["pushedBy"] == "ops.manager@greensglobal.com" and row["pushedAt"]
    assert client.post(entered).status_code == 409                              # never twice
    assert "entered" in [a["action"] for a in out["audit"]]
    done = client.post(f"/facility-ops/revenue/batches/{bid}/status", json={"status": "applied"})
    assert done.status_code == 200 and done.json()["inCubby"] == 1 and done.json()["done"] == 1
    exp = client.get(f"/facility-ops/revenue/batches/{bid}/export").json()
    assert exp["rows"][0][1] == "Tenant a1" and exp["rows"][0][9] == "12/01/2026" and exp["rows"][0][11] == "Yes"
    assert exp["rows"][0][10] == "Entered in Cubby"
    assert client.guard.calls == []


def _switch(on=True):
    db = SessionLocal()
    try:
        ops_cubby_push.save(db, on, {"email": "admin@greensglobal.com", "role": "administrator"})
    finally:
        db.close()


def _approved(client):
    b = client.post("/facility-ops/revenue/batches", json=_plan(client)).json()
    assert client.post(f"/facility-ops/revenue/batches/{b['id']}/status", json={"status": "approved"}).status_code == 200
    by = {c["unit"]: c for c in b["changes"]}
    return b["id"], by["A1"]["id"], by["A2"]["id"]


def _prod(monkeypatch):
    """The production API (the push and the import file refuse anywhere else)."""
    monkeypatch.setattr(ops_cubby_push, "writes_allowed_here", lambda: True)


def _ready(client, monkeypatch):
    """The switch on, a write key, the production API, a fake Cubby that answers."""
    _switch()
    monkeypatch.setenv(ops_cubby_push.WRITE_KEY_ENV, "test-key-not-real")
    monkeypatch.setenv(ops_cubby_push.READ_KEY_ENV, "test-read-key-not-real")
    monkeypatch.setattr(ops_cubby_push, "writes_allowed_here", lambda: True)
    client.guard.writes = True
    return _approved(client)


def _push(client, bid, cid):
    r = client.post(f"/facility-ops/revenue/batches/{bid}/changes/{cid}/push", json={})
    assert r.status_code == 200, r.text
    return r.json()


def _row(out, cid):
    return next(c for c in out["batch"]["changes"] if c["id"] == cid)


def _sends(client):
    return client.guard.paths().count("leases/change-rents")


def test_the_push_route_refuses_while_the_switch_is_off(client, monkeypatch):
    monkeypatch.setenv(ops_cubby_push.WRITE_KEY_ENV, "test-key-not-real")   # even with a write key
    monkeypatch.setattr(ops_cubby_push, "writes_allowed_here", lambda: True)  # even on production
    bid, cid, _ = _approved(client)
    out = client.get(f"/facility-ops/revenue/batches/{bid}").json()
    assert out["pushOn"] is False and out["pushReady"] is False
    r = client.post(f"/facility-ops/revenue/batches/{bid}/changes/{cid}/push", json={})
    assert r.status_code == 403 and "turned off" in r.json()["detail"]
    assert client.post(f"/facility-ops/revenue/batches/{bid}/push", json={"change_ids": [cid]}).status_code == 403
    assert not hasattr(rev, "change_rent") and not hasattr(rev, "_write")   # the write path is ops_cubby_push only
    assert client.guard.calls == []


def test_on_without_a_write_key_is_a_clear_503(client, monkeypatch):
    _switch()
    monkeypatch.setattr(ops_cubby_push, "writes_allowed_here", lambda: True)
    bid, cid, _ = _approved(client)
    r = client.post(f"/facility-ops/revenue/batches/{bid}/changes/{cid}/push", json={})
    assert r.status_code == 503 and ops_cubby_push.WRITE_KEY_ENV in r.json()["detail"]
    assert client.guard.calls == []


def test_not_production_refuses_with_no_http(client, monkeypatch):
    """Dev and a laptop read the same Cubby: with the switch on, a key and a
    Manager, a push from them still refuses before any HTTP."""
    _switch()
    monkeypatch.setenv(ops_cubby_push.WRITE_KEY_ENV, "test-key-not-real")
    monkeypatch.setenv("WEBSITE_SITE_NAME", "greens-nexus-dev-api")
    client.guard.writes = True
    bid, cid, _ = _approved(client)
    for url, body in ((f"/facility-ops/revenue/batches/{bid}/changes/{cid}/push", {}),
                      (f"/facility-ops/revenue/batches/{bid}/push", {"change_ids": [cid]})):
        r = client.post(url, json=body)
        assert r.status_code == 403 and "production" in r.json()["detail"]
    assert client.guard.calls == []


def test_push_below_manager_is_refused_even_with_an_operations_full_grant(client, monkeypatch):
    bid, cid, _ = _ready(client, monkeypatch)
    monkeypatch.setattr(auth, "_module_level", lambda email, module, db: auth._MODULE_LEVEL_RANK["full"])
    client.user.update({"level": 2, "role": "supervisor", "email": "sup@greensglobal.com"})
    assert client.get(f"/facility-ops/revenue/batches/{bid}").json()["mayPush"] is False   # the grant opens the tab
    for url, body in ((f"/facility-ops/revenue/batches/{bid}/changes/{cid}/push", {}),
                      (f"/facility-ops/revenue/batches/{bid}/push", {"change_ids": [cid]}),
                      (f"/facility-ops/revenue/batches/{bid}/changes/{cid}/check", None),
                      (f"/facility-ops/revenue/batches/{bid}/import-file", {})):
        r = client.post(url, json=body)
        assert r.status_code == 403 and "Manager" in r.json()["detail"], url
    assert client.guard.calls == []


def test_push_confirmed_on_read_back(client, monkeypatch):
    bid, a1, _ = _ready(client, monkeypatch)
    assert client.get(f"/facility-ops/revenue/batches/{bid}").json()["pushReady"] is True
    out = _push(client, bid, a1)
    assert out["result"] == {"id": a1, "status": "confirmed", "message": "Confirmed in Cubby: $108.00 from 12/01/2026.",
                             "cubbyDate": "2026-12-01", "cubbyNoticeDate": "2026-11-01"}
    row = _row(out, a1)
    assert row["status"] == "confirmed" and row["pushedBy"] == "ops.manager@greensglobal.com" and row["checkedAt"]
    assert row["cubbyChangeDate"] == "2026-12-01" and row["cubbyNoticeDate"] == "2026-11-01"
    # Live read, Cubby's dates, ONE lease sent with Cubby's own notice date, read back.
    assert client.guard.paths() == ["leases/search", "leases/get-rent-change-schedules", "leases/change-rents",
                                    "leases/search"]
    assert client.guard.bodies[2][1] == {"leases": [
        {"leaseId": "lease_a1", "newRentAmount": 10800, "rentChangeDate": "2026-12-01", "noticeDate": "2026-11-01"}]}
    assert out["batch"]["counts"] == {"confirmed": 1, "pending": 1}
    actions = [a["action"] for a in out["batch"]["audit"]]
    assert "pushed" in actions and "confirmed" in actions
    # Never twice: a confirmed row is refused before any HTTP.
    n = len(client.guard.calls)
    r = client.post(f"/facility-ops/revenue/batches/{bid}/changes/{a1}/push", json={"use_cubby_date": True})
    assert r.status_code == 409 and "already confirmed" in r.json()["detail"]
    assert len(client.guard.calls) == n
    # Turned off again: the next push is refused before any HTTP.
    _switch(False)
    _, _, a2 = bid, a1, next(c["id"] for c in out["batch"]["changes"] if c["id"] != a1)
    assert client.post(f"/facility-ops/revenue/batches/{bid}/changes/{a2}/push", json={}).status_code == 403
    assert len(client.guard.calls) == n


def test_push_needs_an_approved_batch(client, monkeypatch):
    _switch()
    monkeypatch.setenv(ops_cubby_push.WRITE_KEY_ENV, "test-key-not-real")
    monkeypatch.setattr(ops_cubby_push, "writes_allowed_here", lambda: True)
    b = client.post("/facility-ops/revenue/batches", json=_plan(client)).json()
    cid = b["changes"][0]["id"]
    assert client.post(f"/facility-ops/revenue/batches/{b['id']}/changes/{cid}/push", json={}).status_code == 409
    assert client.post(f"/facility-ops/revenue/batches/{b['id']}/push", json={"change_ids": [cid]}).status_code == 409
    client.post(f"/facility-ops/revenue/batches/{b['id']}/status", json={"status": "approved"})
    assert client.post(f"/facility-ops/revenue/batches/{b['id']}/changes/nope/push", json={}).status_code == 404
    assert client.post("/facility-ops/revenue/batches/nope/changes/nope/push", json={}).status_code == 404
    assert client.guard.calls == []


@pytest.mark.parametrize("change, words", [
    ({"moveOutDate": "2026-11-15"}, "moving out or moved out (11/15/2026)"),
    ({"monthlyRentalAmount": 10500}, "Cubby shows the rent is $105.00 now, not $100.00"),
    ({"rentChangeScheduledDate": "2026-11-20T00:00:00.000Z", "rentChangeNewRentAmount": 11000},
     "already has a rent change scheduled for this lease ($110.00 from 11/20/2026)"),
    (None, "Cubby does not list this lease"),
])
def test_live_check_holds_and_sends_nothing(client, monkeypatch, change, words):
    bid, a1, _ = _ready(client, monkeypatch)
    if change is None:
        del client.guard.leases["lease_a1"]
    else:
        client.guard.leases["lease_a1"].update(change)
    out = _push(client, bid, a1)
    assert out["result"]["status"] == "held" and words in out["result"]["message"]
    assert "nothing was sent" in out["result"]["message"]
    assert _row(out, a1)["status"] == "held" and words in _row(out, a1)["pushDetail"]
    assert client.guard.paths() == ["leases/search"]                    # no schedule read, no send
    assert "push_held" in [a["action"] for a in out["batch"]["audit"]]


def test_a_held_row_is_checked_again_when_pushed_again(client, monkeypatch):
    bid, a1, _ = _ready(client, monkeypatch)
    client.guard.leases["lease_a1"]["monthlyRentalAmount"] = 10500
    assert _push(client, bid, a1)["result"]["status"] == "held"
    client.guard.leases["lease_a1"]["monthlyRentalAmount"] = 10000      # someone fixed it in Cubby
    assert _push(client, bid, a1)["result"]["status"] == "confirmed"
    assert _sends(client) == 1


def test_date_floor_holds_an_earlier_cubby_date_and_takes_a_later_one(client, monkeypatch):
    bid, a1, a2 = _ready(client, monkeypatch)
    # Earlier than the batch's effective date: held, nothing sent, no prompt.
    client.guard.sched["lease_a1"] = {"rentChangeDate": "2026-11-25", "noticeDate": "2026-10-26"}
    out = _push(client, bid, a1)
    assert out["result"]["status"] == "held" and _sends(client) == 0
    assert out["result"]["message"] == (
        "Cubby's next possible rent change date for this lease is 11/25/2026, earlier than 12/01/2026, the first "
        "day this batch allows (its effective date and 30 days of notice). Nothing was sent.")
    # A notice date already past: held. No notice date: held. Never invented.
    client.guard.sched["lease_a1"] = {"rentChangeDate": "2026-12-05", "noticeDate": "2026-10-19"}
    assert "has already passed" in _push(client, bid, a1)["result"]["message"]
    client.guard.sched["lease_a1"] = {"rentChangeDate": "2026-12-05"}
    assert "no notice date" in _push(client, bid, a1)["result"]["message"]
    client.guard.sched["lease_a1"] = None
    assert "no rent change date" in _push(client, bid, a1)["result"]["message"]
    assert _sends(client) == 0
    # Later than the batch's date: Cubby's date and Cubby's notice date go.
    client.guard.sched["lease_a1"] = {"rentChangeDate": "2026-12-15", "noticeDate": "2026-11-15"}
    out = _push(client, bid, a1)
    assert out["result"]["status"] == "confirmed" and out["result"]["cubbyDate"] == "2026-12-15"
    assert client.guard.bodies[-2][1]["leases"][0]["rentChangeDate"] == "2026-12-15"
    assert client.guard.bodies[-2][1]["leases"][0]["noticeDate"] == "2026-11-15"
    # Today + notice days later than the effective date: that is the floor.
    monkeypatch.setattr(cubby, "_facility_today", lambda fac: date(2026, 11, 5))   # floor 12/05/2026
    client.guard.sched["lease_a2"] = {"rentChangeDate": "2026-12-01", "noticeDate": "2026-11-05"}
    msg = _push(client, bid, a2)["result"]["message"]
    assert "earlier than 12/05/2026" in msg and _sends(client) == 1


def test_cubby_sends_notice_holds_a_short_notice(client, monkeypatch):
    bid, a1, _ = _ready(client, monkeypatch)
    monkeypatch.setattr(rev, "CUBBY_SENDS_NOTICE", True)
    client.guard.sched["lease_a1"] = {"rentChangeDate": "2026-12-01", "noticeDate": "2026-11-10"}   # 21 days
    out = _push(client, bid, a1)
    assert out["result"]["status"] == "held" and "this batch needs 30 days of notice" in out["result"]["message"]
    assert _sends(client) == 0


def test_mismatch_on_read_back(client, monkeypatch):
    bid, a1, _ = _ready(client, monkeypatch)
    client.guard.send = "other"
    out = _push(client, bid, a1)
    assert out["result"]["status"] == "mismatch"
    assert out["result"]["message"] == "Sent $108.00 for 12/01/2026; Cubby shows $109.00 for 12/01/2026."
    r = client.post(f"/facility-ops/revenue/batches/{bid}/changes/{a1}/push", json={})
    assert r.status_code == 409 and "never sent twice" in r.json()["detail"] and _sends(client) == 1
    # A person fixes it in Cubby, then Check confirms it.
    client.guard.leases["lease_a1"]["rentChangeNewRentAmount"] = 10800
    got = client.post(f"/facility-ops/revenue/batches/{bid}/changes/{a1}/check").json()
    assert got["result"]["status"] == "confirmed" and _sends(client) == 1


def test_read_back_that_fails_leaves_it_pushed_never_resent(client, monkeypatch):
    bid, a1, _ = _ready(client, monkeypatch)
    client.guard.readback_fail = True
    out = _push(client, bid, a1)
    assert out["result"]["status"] == "pushed" and "Press Check" in out["result"]["message"]
    assert client.post(f"/facility-ops/revenue/batches/{bid}/changes/{a1}/push", json={}).status_code == 409
    assert client.post(f"/facility-ops/revenue/batches/{bid}/changes/{a1}/entered").status_code == 409   # Check first
    client.guard.readback_fail = False
    assert client.post(f"/facility-ops/revenue/batches/{bid}/changes/{a1}/check").json()["result"]["status"] == "confirmed"
    assert _sends(client) == 1


@pytest.mark.parametrize("send", ["timeout", "down", "landed"])
def test_no_answer_is_unknown_and_never_resent(client, monkeypatch, send):
    bid, a1, _ = _ready(client, monkeypatch)
    client.guard.send = send
    out = _push(client, bid, a1)
    assert out["result"]["status"] == "unknown" and "never sent again" in out["result"]["message"]
    assert _row(out, a1)["cubbyChangeDate"] == "2026-12-01" and _sends(client) == 1
    assert "push_unknown" in [a["action"] for a in out["batch"]["audit"]]
    # Pushing it again READS - never a second send, and never back to Pending.
    client.guard.send = "ok"
    again = _push(client, bid, a1)
    assert _sends(client) == 1 and client.guard.paths()[-1] == "leases/search"
    if send == "landed":
        assert again["result"]["status"] == "confirmed"
    else:
        assert again["result"]["status"] == "unknown"
        assert again["result"]["message"] == (
            "Not in Cubby as of 10/20/2026 10:00 AM - Cubby may still be finishing it. Check again later, or mark "
            "it Not Sent once it has stayed missing.")
        assert _row(again, a1)["cubbyChangeDate"] == "2026-12-01" and _row(again, a1)["pushedBy"]
        # However many times: still unknown, still one send.
        assert _push(client, bid, a1)["result"]["status"] == "unknown" and _sends(client) == 1


@pytest.mark.parametrize("cubby_now, status", [
    ({"rentChangeScheduledDate": "2026-12-01", "rentChangeNewRentAmount": 10800}, "confirmed"),
    ({}, "unknown"),                                              # never back to Pending by itself
    ({"monthlyRentalAmount": 10500}, "mismatch"),                 # nothing scheduled and the rent moved
    ({"rentChangeScheduledDate": "2026-12-01", "rentChangeNewRentAmount": 12000}, "mismatch"),
    ({"rentChangeScheduledDate": "2026-12-08", "rentChangeNewRentAmount": 10800}, "mismatch"),
])
def test_check_route_on_an_unknown_row(client, monkeypatch, cubby_now, status):
    bid, a1, _ = _ready(client, monkeypatch)
    client.guard.send = "timeout"
    assert _push(client, bid, a1)["result"]["status"] == "unknown"
    # Check is a read: it works with the switch off and off production.
    _switch(False)
    monkeypatch.setattr(ops_cubby_push, "writes_allowed_here", lambda: False)
    client.guard.writes = False
    client.guard.leases["lease_a1"].update(cubby_now)
    n = len(client.guard.calls)
    out = client.post(f"/facility-ops/revenue/batches/{bid}/changes/{a1}/check")
    assert out.status_code == 200, out.text
    out = out.json()
    assert out["result"]["status"] == status and _row(out, a1)["status"] == status
    assert client.guard.paths()[n:] == ["leases/search"]
    if status == "mismatch":
        assert out["result"]["message"].startswith("Sent $108.00 for 12/01/2026; Cubby shows")
    assert "checked" in [a["action"] for a in out["batch"]["audit"]]


def test_check_refusals(client, monkeypatch):
    bid, a1, _ = _approved(client)
    url = f"/facility-ops/revenue/batches/{bid}/changes/{a1}/check"
    assert client.post(url).status_code == 503                            # Cubby not connected
    monkeypatch.setenv(ops_cubby_push.READ_KEY_ENV, "test-read-key-not-real")
    r = client.post(url)
    assert r.status_code == 409 and r.json()["detail"] == "Nothing has been sent to Cubby for this change yet, so there is nothing to check."
    assert client.post(f"/facility-ops/revenue/batches/{bid}/changes/nope/check").status_code == 404
    assert client.guard.calls == []


def test_a_definite_refusal_is_failed_and_may_be_pushed_again(client, monkeypatch):
    bid, a1, _ = _ready(client, monkeypatch)
    client.guard.send = "refuse"
    out = _push(client, bid, a1)
    assert out["result"] == {"id": a1, "status": "failed", "message": "Cubby refused the change: Lease is closed",
                             "cubbyDate": "", "cubbyNoticeDate": ""}
    assert _row(out, a1)["pushedBy"] == "" and "push_failed" in [a["action"] for a in out["batch"]["audit"]]
    client.guard.send = "ok"
    assert _push(client, bid, a1)["result"]["status"] == "confirmed" and _sends(client) == 2


def test_live_read_failure_sends_nothing(client, monkeypatch):
    bid, a1, _ = _ready(client, monkeypatch)
    client.guard.read_fail = True
    r = client.post(f"/facility-ops/revenue/batches/{bid}/changes/{a1}/push", json={})
    assert r.status_code == 424 and "nothing was sent" in r.json()["detail"] and _sends(client) == 0
    got = client.get(f"/facility-ops/revenue/batches/{bid}").json()
    assert _row({"batch": got}, a1)["status"] == "pending"


def test_push_the_whole_batch(client, monkeypatch):
    bid, a1, a2 = _ready(client, monkeypatch)
    client.guard.leases["lease_a2"]["moveOutDate"] = "2026-11-30"
    r = client.post(f"/facility-ops/revenue/batches/{bid}/push", json={"change_ids": [a1, a2, a1, "nope"]})
    assert r.status_code == 200
    res = {x["id"]: x for x in r.json()["results"]}
    assert res[a1]["status"] == "confirmed" and res[a2]["status"] == "held" and res["nope"]["status"] == "skipped"
    assert len(r.json()["results"]) == 3                                  # the duplicate id once
    # ONE live read, ONE schedule read, one send, ONE read-back.
    assert client.guard.paths() == ["leases/search", "leases/get-rent-change-schedules", "leases/change-rents",
                                    "leases/search"]
    assert r.json()["batch"]["counts"] == {"confirmed": 1, "held": 1}
    # Again: the confirmed row is skipped, never sent twice.
    again = client.post(f"/facility-ops/revenue/batches/{bid}/push", json={"change_ids": [a1]}).json()
    assert again["results"][0]["status"] == "skipped" and _sends(client) == 1
    # 25 a request at most.
    many = client.post(f"/facility-ops/revenue/batches/{bid}/push", json={"change_ids": [f"x{i}" for i in range(26)]})
    assert many.status_code == 422
    assert client.post(f"/facility-ops/revenue/batches/{bid}/push",
                       json={"change_ids": [f"x{i}" for i in range(25)]}).status_code == 200


def test_switch_off_in_the_middle_puts_the_row_back(client, monkeypatch):
    bid, a1, a2 = _ready(client, monkeypatch)
    real = ops_cubby_push.change_rent

    def off_then(db, *a, **k):
        _switch(False)
        return real(db, *a, **k)
    monkeypatch.setattr(ops_cubby_push, "change_rent", off_then)
    out = client.post(f"/facility-ops/revenue/batches/{bid}/push", json={"change_ids": [a1, a2]}).json()
    assert [x["status"] for x in out["results"]] == ["skipped", "skipped"] and "turned off" in out["results"][0]["message"]
    assert _sends(client) == 0
    rows = {c["id"]: c for c in out["batch"]["changes"]}
    assert rows[a1]["status"] == rows[a2]["status"] == "pending" and rows[a1]["cubbyChangeDate"] == ""


def test_a_claimed_row_is_never_sent_by_a_second_request(client, monkeypatch):
    """While a send is on its way the row is already "pushed": another push of
    it is refused, and a Check reads it."""
    bid, a1, _ = _ready(client, monkeypatch)
    real = ops_cubby_push.change_rent
    seen = {}

    def nested(db, *a, **k):
        seen["push"] = client.post(f"/facility-ops/revenue/batches/{bid}/changes/{a1}/push", json={}).status_code
        return real(db, *a, **k)
    monkeypatch.setattr(ops_cubby_push, "change_rent", nested)
    assert _push(client, bid, a1)["result"]["status"] == "confirmed"
    assert seen["push"] == 409 and _sends(client) == 1


def _xlsx(content):
    from openpyxl import load_workbook
    return load_workbook(io.BytesIO(content))


def test_import_file(client, monkeypatch):
    monkeypatch.setenv(ops_cubby_push.READ_KEY_ENV, "test-read-key-not-real")    # Cubby connected; the switch OFF
    _prod(monkeypatch)
    bid, a1, a2 = _approved(client)
    client.guard.leases["lease_a2"]["monthlyRentalAmount"] = 14000              # A2's rent changed: held
    r = client.post(f"/facility-ops/revenue/batches/{bid}/import-file", json={})
    assert r.status_code == 200, r.text
    assert r.headers["content-disposition"] == 'attachment; filename="tenant-rates-temecula-10-20-2026.xlsx"'
    assert r.headers["x-nexus-in-file"] == "1" and r.headers["x-nexus-held"] == "1"
    wb = _xlsx(r.content)
    assert wb.sheetnames == ["Tenant rates"]
    ws = wb["Tenant rates"]
    rows = list(ws.iter_rows(values_only=True))
    assert rows[0] == ("Tenant name", "Unit", "Lease ID \U0001F512", "Current rate", "\U0001F58A Edit rate")
    assert rows[1:] == [("Tenant a1", "A1", "lease_a1", 100.0, 108.0)]
    assert ws["D2"].number_format == ws["E2"].number_format == "0.00"
    assert client.guard.paths() == ["leases/search"]                         # read only, nothing sent
    got = client.get(f"/facility-ops/revenue/batches/{bid}").json()
    rows = {c["id"]: c for c in got["changes"]}
    assert rows[a1]["status"] == "in_file" and rows[a1]["pushedBy"] == "ops.manager@greensglobal.com"
    assert rows[a1]["statusLabel"] == "In the Import File"
    assert rows[a2]["status"] == "held" and "left out of the import file" in rows[a2]["pushDetail"]
    assert "import_file" in [a["action"] for a in got["audit"]]
    # An in-file row cannot be pushed; it is never in a second file once Cubby shows it.
    client.guard.leases["lease_a1"].update({"rentChangeScheduledDate": "2026-12-01", "rentChangeNewRentAmount": 10800})
    again = client.post(f"/facility-ops/revenue/batches/{bid}/import-file", json={})
    assert again.status_code == 409
    got = client.get(f"/facility-ops/revenue/batches/{bid}").json()
    assert {c["id"]: c for c in got["changes"]}[a1]["status"] == "confirmed"
    assert client.guard.calls and all(_is_read(u) for u in client.guard.calls)


def test_import_file_downloaded_again_keeps_the_row(client, monkeypatch):
    monkeypatch.setenv(ops_cubby_push.READ_KEY_ENV, "test-read-key-not-real")
    _prod(monkeypatch)
    bid, a1, a2 = _approved(client)
    assert client.post(f"/facility-ops/revenue/batches/{bid}/import-file", json={"change_ids": [a1]}).headers[
        "x-nexus-in-file"] == "1"
    r = client.post(f"/facility-ops/revenue/batches/{bid}/import-file", json={})
    assert r.status_code == 200 and r.headers["x-nexus-in-file"] == "2"
    assert [row[2] for row in list(_xlsx(r.content)["Tenant rates"].iter_rows(values_only=True))[1:]] == [
        "lease_a1", "lease_a2"]


def test_import_file_refusals(client, monkeypatch):
    bid, a1, _ = _approved(client)
    # Production only, like the push: a file made elsewhere would never be confirmed.
    r = client.post(f"/facility-ops/revenue/batches/{bid}/import-file", json={})
    assert r.status_code == 403 and r.json()["detail"] == (
        "Only the production Nexus makes Cubby import files - a file made here would never be confirmed.")
    _prod(monkeypatch)
    assert client.post(f"/facility-ops/revenue/batches/{bid}/import-file", json={}).status_code == 503   # not connected
    monkeypatch.setenv(ops_cubby_push.READ_KEY_ENV, "test-read-key-not-real")
    b = client.post("/facility-ops/revenue/batches", json=_plan(client, scope={"type": "tenant", "keys": ["lease_b1"]}))
    assert b.status_code == 422                                                 # (B1 is already scheduled)
    client.post(f"/facility-ops/revenue/batches/{bid}/changes/{a1}/entered")
    only = client.post(f"/facility-ops/revenue/batches/{bid}/import-file", json={"change_ids": [a1]})
    assert only.status_code == 409 and "waiting for Cubby" in only.json()["detail"]
    assert client.guard.calls == []


def test_letters_print_cubbys_date_and_skip_rows_cubby_notifies(client, monkeypatch):
    bid, a1, a2 = _ready(client, monkeypatch)
    client.guard.sched["lease_a1"] = {"rentChangeDate": "2026-12-15", "noticeDate": "2026-11-15"}
    assert _push(client, bid, a1)["result"]["status"] == "confirmed"
    seen = {}

    real = rev.letters_pdf

    def fake_pdf(batch, changes, today):
        seen["rows"] = [(c.unit_name, c.cubby_change_date or batch.effective_date) for c in changes]
        return real(batch, changes, today)
    monkeypatch.setattr(rev, "letters_pdf", fake_pdf)
    assert client.get(f"/facility-ops/revenue/batches/{bid}/letters.pdf").status_code == 200
    assert sorted(seen["rows"]) == [("A1", "2026-12-15"), ("A2", "2026-12-01")]
    # The real letter says Cubby's date.
    db = SessionLocal()
    try:
        b = db.get(models.OpsRevenueBatch, bid)
        c = db.get(models.OpsRevenueChange, a1)
        pdf = real(b, [c], TODAY)
    finally:
        db.close()
    assert pdf[:4] == b"%PDF"
    monkeypatch.setattr(rev, "CUBBY_SENDS_NOTICE", True)
    assert client.get(f"/facility-ops/revenue/batches/{bid}/letters.pdf").status_code == 200
    assert seen["rows"] == [("A2", "2026-12-01")]                               # one notice, never two
    _push(client, bid, a2)
    r = client.get(f"/facility-ops/revenue/batches/{bid}/letters.pdf")
    assert r.status_code == 409


def test_letter_text_uses_cubbys_date():
    class B:
        facility_name, effective_date = "Greens Storage Temecula", "2026-12-01"

    class C:
        status, tenant_name, unit_name, unit_type = "confirmed", "Tenant a1", "A1", "10x10"
        current_cents, new_cents, cubby_change_date = 10000, 10800, "2026-12-15"
    from pypdf import PdfReader
    text = PdfReader(io.BytesIO(rev.letters_pdf(B(), [C()], TODAY))).pages[0].extract_text()
    assert "will change on 12/15/2026" in text and "Effective date: 12/15/2026" in " ".join(text.split())
    assert "12/01/2026" not in text


def test_applied_only_when_every_row_is_confirmed_or_entered(client, monkeypatch):
    bid, a1, a2 = _ready(client, monkeypatch)
    assert _push(client, bid, a1)["result"]["status"] == "confirmed"
    client.post(f"/facility-ops/revenue/batches/{bid}/status", json={"status": "notified"})
    client.guard.send = "timeout"
    assert _push(client, bid, a2)["result"]["status"] == "unknown"
    r = client.post(f"/facility-ops/revenue/batches/{bid}/status", json={"status": "applied"})
    assert r.status_code == 409 and r.json()["detail"].startswith("1 change(s) are not in Cubby yet")
    # Nothing marked it by itself; the batch is still Notified.
    assert client.get(f"/facility-ops/revenue/batches/{bid}").json()["status"] == "notified"
    client.guard.leases["lease_a2"].update({"rentChangeScheduledDate": "2026-12-01", "rentChangeNewRentAmount": 15000})
    assert client.post(f"/facility-ops/revenue/batches/{bid}/changes/{a2}/check").json()["result"]["status"] == "confirmed"
    done = client.post(f"/facility-ops/revenue/batches/{bid}/status", json={"status": "applied"})
    assert done.status_code == 200 and done.json()["status"] == "applied" and done.json()["counts"] == {"confirmed": 2}


# ── The sync's read-back ──────────────────────────────────────────────────────

LATER = datetime(2030, 1, 1, tzinfo=timezone.utc)


def _bells(bid):
    db = SessionLocal()
    try:
        return [(n.recipient, n.title, n.body, n.read_by) for n in db.query(models.NexusNotification)
                .filter(models.NexusNotification.type == recon.BELL_TYPE, models.NexusNotification.ref_id == bid)
                .order_by(models.NexusNotification.recipient).all()]
    finally:
        db.close()


def _reconcile(leases, as_of=LATER, today=TODAY):
    db = SessionLocal()
    try:
        out = recon.reconcile_facility(db, "fac_t", leases, today, as_of)
        db.commit()
        return out
    finally:
        db.close()


def _status(cid):
    db = SessionLocal()
    try:
        c = db.get(models.OpsRevenueChange, cid)
        return c.status, c.push_detail, c.cubby_change_date, c.cubby_seen_date
    finally:
        db.close()


def test_reconcile_confirms_an_imported_row_and_flags_an_early_date(client, monkeypatch):
    monkeypatch.setenv(ops_cubby_push.READ_KEY_ENV, "test-read-key-not-real")
    _prod(monkeypatch)
    bid, a1, a2 = _approved(client)
    assert client.post(f"/facility-ops/revenue/batches/{bid}/import-file", json={}).status_code == 200
    leases = _cubby_leases()
    # Not imported yet: nothing changes, no bell.
    assert _reconcile(leases)["mismatch"] == 0 and _status(a1)[0] == "in_file"
    leases["lease_a1"].update({"rentChangeScheduledDate": "2026-12-01T00:00:00.000Z", "rentChangeNewRentAmount": 10800,
                               "rentChangeNoticeDate": "2026-11-01"})
    leases["lease_a2"].update({"rentChangeScheduledDate": "2026-11-15", "rentChangeNewRentAmount": 15000})
    out = _reconcile(leases)
    assert out["confirmed"] == 1 and out["mismatch"] == 1
    # What Cubby shows is kept apart; the date Nexus sent (none, for a file) is never overwritten.
    assert _status(a1)[0] == "confirmed" and _status(a1)[2] == "" and _status(a1)[3] == "2026-12-01"
    st, words, _, seen = _status(a2)
    assert seen == "2026-11-15"
    assert st == "mismatch" and words == ("The import file asked for $150.00; Cubby shows $150.00 for 11/15/2026, "
                                          "earlier than 12/01/2026, the first day this batch allows (its effective "
                                          "date and its notice days).")
    bells = _bells(bid)
    assert len(bells) == 1 and bells[0][0] == "ops.manager@greensglobal.com"
    assert bells[0][1] == "Rent Changes Do Not Match Cubby" and "1 rent change at Greens Storage Temecula" in bells[0][2]
    db = SessionLocal()
    try:
        assert db.get(models.OpsRevenueBatch, bid).status == "approved"           # never changed by itself
    finally:
        db.close()


def test_reconcile_one_bell_per_batch_updated_in_place(client, monkeypatch):
    bid, a1, a2 = _ready(client, monkeypatch)
    _push(client, bid, a1)
    client.user.update({"email": "second.manager@greensglobal.com"})
    _push(client, bid, a2)
    leases = _cubby_leases()
    # Cubby lost A1's change; it still holds A2's.
    leases["lease_a2"].update({"rentChangeScheduledDate": "2026-12-01", "rentChangeNewRentAmount": 15000})
    assert _reconcile(leases)["mismatch"] == 1
    assert _status(a1)[1] == "Sent $108.00 for 12/01/2026; Cubby shows no rent change scheduled."
    assert _status(a2)[0] == "confirmed"
    first = _bells(bid)
    assert [b[0] for b in first] == ["ops.manager@greensglobal.com"]            # maker = A1's sender
    # Mark it read, then A2's change disappears too: the SAME bell, rewritten, unread; plus A2's sender.
    db = SessionLocal()
    try:
        for n in db.query(models.NexusNotification).filter(models.NexusNotification.ref_id == bid).all():
            n.read_by = "ops.manager@greensglobal.com"
        db.commit()
    finally:
        db.close()
    leases["lease_a2"].update({"rentChangeScheduledDate": None, "rentChangeNewRentAmount": None})
    assert _reconcile(leases)["mismatch"] == 1
    bells = _bells(bid)
    assert [b[0] for b in bells] == ["ops.manager@greensglobal.com", "second.manager@greensglobal.com"]
    assert all("2 rent changes" in b[2] and b[3] == "" for b in bells)
    # The same state again: nothing new, no new bell.
    assert _reconcile(leases)["mismatch"] == 0 and len(_bells(bid)) == 2


def test_reconcile_unknown_rows_and_rows_newer_than_the_sync(client, monkeypatch):
    bid, a1, a2 = _ready(client, monkeypatch)
    client.guard.send = "landed"
    assert _push(client, bid, a1)["result"]["status"] == "unknown"
    client.guard.send = "timeout"
    assert _push(client, bid, a2)["result"]["status"] == "unknown"
    leases = _cubby_leases()
    leases["lease_a1"].update({"rentChangeScheduledDate": "2026-12-01", "rentChangeNewRentAmount": 10800})
    # The sync read Cubby before these rows were sent: left for the next run.
    early = datetime(2026, 10, 20, 16, 0, tzinfo=timezone.utc)
    assert _reconcile(leases, as_of=early)["skipped"] == 2 and _status(a1)[0] == "unknown"
    _reconcile(leases)
    assert _status(a1)[0] == "confirmed"
    assert _status(a2)[0] == "unknown"                 # the sync never reopens a row for sending
    # An empty lease list proves nothing.
    assert _reconcile({})["checked"] == 0


def test_reconcile_a_confirmed_change_that_took_effect_stays_confirmed(client, monkeypatch):
    bid, a1, _ = _ready(client, monkeypatch)
    _push(client, bid, a1)
    leases = _cubby_leases()
    leases["lease_a1"]["monthlyRentalAmount"] = 10800                       # the new rent is live, schedule cleared
    assert _reconcile(leases, today=date(2026, 12, 2))["mismatch"] == 0
    assert _status(a1)[0] == "confirmed"


def test_after_sync_reads_the_stored_leases(client, monkeypatch):
    bid, a1, _ = _ready(client, monkeypatch)
    client.guard.send = "landed"
    _push(client, bid, a1)
    db = SessionLocal()
    try:
        for lid, le in client.guard.leases.items():
            db.add(models.CubbyRental(id=f"fac_t:{lid}", facility_id="fac_t", lease_id=lid, unit_id=le["unitId"],
                                      data=dict(le)))
        db.commit()
    finally:
        db.close()
    out = recon.after_sync("fac_t", TODAY.isoformat())
    assert out["confirmed"] == 1 and _status(a1)[0] == "confirmed"


def test_a_read_back_failure_never_sinks_the_sync(client, monkeypatch):
    seen = []

    def boom(fid, day):
        seen.append((fid, day))
        raise RuntimeError("database went away")
    monkeypatch.setattr(recon, "after_sync", boom)
    assert cubby_pricing.reconcile_ecri("fac_t", TODAY.isoformat()) is None
    # The sync itself: the read-back runs after the facility's rows are saved, and its failure is not the sync's.
    monkeypatch.setenv(ops_cubby_push.READ_KEY_ENV, "test-read-key-not-real")
    monkeypatch.setattr(cubby_pricing, "pull", lambda fid: {"pricingGroups": [], "discounts": [],
                                                            "valuePricingStrategies": []})
    assert cubby_pricing.sync([FAC]) == {"fac_t": "ok"} and seen[-1] == ("fac_t", TODAY.isoformat())


def test_no_endpoint_writes_to_cubby(client):
    """Every route of the tab, end to end, with httpx.post failing on any Cubby
    URL that is not a `*/search` or `reports/*` read."""
    assert client.get("/facility-ops/revenue/tenants?facility_id=fac_t").status_code == 200
    body = _plan(client)
    assert client.post("/facility-ops/revenue/preview", json=body).status_code == 200
    b = client.post("/facility-ops/revenue/batches", json=body).json()
    bid = b["id"]
    assert client.get("/facility-ops/revenue/batches?facility_id=fac_t").json()["batches"][0]["mayPush"] is True
    for s in ("approved", "notified"):
        assert client.post(f"/facility-ops/revenue/batches/{bid}/status", json={"status": s}).status_code == 200
    assert client.get(f"/facility-ops/revenue/batches/{bid}/letters.pdf").status_code == 200
    for c in b["changes"]:
        assert client.post(f"/facility-ops/revenue/batches/{bid}/changes/{c['id']}/entered").status_code == 200
    assert client.get(f"/facility-ops/revenue/batches/{bid}/export").status_code == 200
    assert client.post(f"/facility-ops/revenue/batches/{bid}/status", json={"status": "applied"}).status_code == 200
    assert client.guard.calls == []


def test_checklist_path_without_the_api(client):
    b = client.post("/facility-ops/revenue/batches", json=_plan(client)).json()
    bid = b["id"]
    client.post(f"/facility-ops/revenue/batches/{bid}/status", json={"status": "approved"})
    client.post(f"/facility-ops/revenue/batches/{bid}/status", json={"status": "notified"})
    assert client.post(f"/facility-ops/revenue/batches/{bid}/status", json={"status": "applied"}).status_code == 409
    for c in b["changes"]:
        assert client.post(f"/facility-ops/revenue/batches/{bid}/changes/{c['id']}/entered").status_code == 200
    assert client.post(f"/facility-ops/revenue/batches/{bid}/status", json={"status": "applied"}).json()["status"] == "applied"
    assert client.guard.calls == []
    # Applied rows count as the last increase from now on (the effective date is still ahead: pending).
    t = {x["unit"]: x for x in client.get("/facility-ops/revenue/tenants?facility_id=fac_t").json()["tenants"]}
    assert t["A1"]["pending"]["status"] == "applied"


def test_cancel(client):
    b = client.post("/facility-ops/revenue/batches", json=_plan(client)).json()
    r = client.post(f"/facility-ops/revenue/batches/{b['id']}/status", json={"status": "canceled", "note": "Wrong date"})
    assert r.json()["status"] == "canceled" and "Wrong date" in r.json()["note"]
    assert client.post("/facility-ops/revenue/preview", json=_plan(client)).json()["totals"]["eligible"] == 2


# ── 12/09/2026 review: unknown rows, cancel, letters vs dates, one lease once ──

def _at(monkeypatch, stamp):
    """The clock Nexus stamps with, moved to `stamp` (UTC iso)."""
    monkeypatch.setattr(rev, "now_iso", lambda: stamp)


def _unknown(client, monkeypatch, send="timeout"):
    bid, a1, a2 = _ready(client, monkeypatch)
    client.guard.send = send
    assert _push(client, bid, a1)["result"]["status"] == "unknown"
    client.guard.send = "ok"
    return bid, a1, a2


def test_an_unknown_row_is_never_reopened_by_an_empty_read(client, monkeypatch):
    """Check finds nothing, then Cubby finishes the first request late: the
    next push READS it - it was never put back to Pending, so never sent twice."""
    bid, a1, _ = _unknown(client, monkeypatch)
    got = client.post(f"/facility-ops/revenue/batches/{bid}/changes/{a1}/check").json()
    assert got["result"]["status"] == "unknown" and _row(got, a1)["pushedAt"]
    assert got["result"]["message"].startswith("Not in Cubby as of ")
    client.guard.leases["lease_a1"].update({"rentChangeScheduledDate": "2026-12-01", "rentChangeNewRentAmount": 10800})
    assert _push(client, bid, a1)["result"]["status"] == "confirmed" and _sends(client) == 1
    assert _status(a1)[0] == "confirmed"


def test_sync_keeps_an_unknown_row_unknown(client, monkeypatch):
    bid, a1, _ = _unknown(client, monkeypatch)
    _reconcile(_cubby_leases())
    st, words, sent, _seen = _status(a1)
    assert st == "unknown" and words.startswith("Not in Cubby as of ") and sent == "2026-12-01"


def test_not_sent_waits_30_minutes_then_reads_fresh_and_reopens(client, monkeypatch):
    bid, a1, a2 = _unknown(client, monkeypatch)
    url = f"/facility-ops/revenue/batches/{bid}/changes/{a1}/not-sent"
    # Too soon: refused, nothing read.
    n = len(client.guard.calls)
    _at(monkeypatch, "2026-10-20T17:20:00+00:00")
    r = client.post(url)
    assert r.status_code == 409 and "after 10/20/2026 10:30 AM" in r.json()["detail"]
    assert len(client.guard.calls) == n
    # Not an unknown row: refused.
    assert client.post(f"/facility-ops/revenue/batches/{bid}/changes/{a2}/not-sent").status_code == 409
    # Not behind the switch, any server - but a Manager.
    _switch(False)
    monkeypatch.setattr(ops_cubby_push, "writes_allowed_here", lambda: False)
    client.guard.writes = False
    _at(monkeypatch, "2026-10-20T17:31:00+00:00")
    client.user.update({"level": 2, "role": "supervisor"})
    monkeypatch.setattr(auth, "_module_level", lambda email, module, db: auth._MODULE_LEVEL_RANK["full"])
    assert client.post(url).status_code == 403
    client.user.update({"level": 3, "role": "manager", "name": "Ops Manager"})
    out = client.post(url)
    assert out.status_code == 200, out.text
    out = out.json()
    assert set(out) == {"result", "batch"}
    assert set(out["result"]) == {"id", "status", "message", "cubbyDate", "cubbyNoticeDate"}
    assert out["result"]["status"] == "pending" and client.guard.paths()[n:] == ["leases/search"]   # a FRESH read
    assert out["result"]["message"].startswith("Marked Not Sent by Ops Manager on 10/20/2026 10:31 AM")
    row = _row(out, a1)
    assert row["status"] == "pending" and row["cubbyChangeDate"] == "" and row["pushedBy"] == ""
    au = next(a for a in out["batch"]["audit"] if a["action"] == "marked_not_sent")
    assert au["actor"] == "ops.manager@greensglobal.com" and au["at"] == "2026-10-20T17:31:00+00:00"
    # Now it may be pushed again: one more send.
    _switch(True)
    monkeypatch.setattr(ops_cubby_push, "writes_allowed_here", lambda: True)
    client.guard.writes = True
    assert _push(client, bid, a1)["result"]["status"] == "confirmed" and _sends(client) == 2


@pytest.mark.parametrize("cubby_now, status", [
    ({"rentChangeScheduledDate": "2026-12-01", "rentChangeNewRentAmount": 10800}, "confirmed"),   # it landed late
    ({"rentChangeScheduledDate": "2026-12-01", "rentChangeNewRentAmount": 12000}, "mismatch"),
    ({"monthlyRentalAmount": 10500}, "mismatch"),                                                 # the rent moved
])
def test_not_sent_on_a_row_cubby_shows_confirms_or_flags_never_reopens(client, monkeypatch, cubby_now, status):
    bid, a1, _ = _unknown(client, monkeypatch)
    client.guard.leases["lease_a1"].update(cubby_now)
    _at(monkeypatch, "2026-10-20T18:00:00+00:00")
    out = client.post(f"/facility-ops/revenue/batches/{bid}/changes/{a1}/not-sent").json()
    assert out["result"]["status"] == status and _row(out, a1)["status"] == status
    assert "marked_not_sent" not in [a["action"] for a in out["batch"]["audit"]]
    assert _sends(client) == 1


@pytest.mark.parametrize("make", ["in_file", "pushed", "unknown", "mismatch", "confirmed"])
def test_a_batch_with_a_row_in_cubby_or_in_a_file_cannot_be_canceled(client, monkeypatch, make):
    bid, a1, a2 = _ready(client, monkeypatch)
    if make == "in_file":
        assert client.post(f"/facility-ops/revenue/batches/{bid}/import-file", json={"change_ids": [a1]}).status_code == 200
    elif make == "pushed":
        client.guard.readback_fail = True
        assert _push(client, bid, a1)["result"]["status"] == "pushed"
    elif make == "unknown":
        client.guard.send = "timeout"
        assert _push(client, bid, a1)["result"]["status"] == "unknown"
    elif make == "mismatch":
        client.guard.send = "other"
        assert _push(client, bid, a1)["result"]["status"] == "mismatch"
    else:
        assert _push(client, bid, a1)["result"]["status"] == "confirmed"
    r = client.post(f"/facility-ops/revenue/batches/{bid}/status", json={"status": "canceled"})
    assert r.status_code == 409 and r.json()["detail"].startswith(
        "1 change is in Cubby or in a Cubby import file - it must be checked first")
    assert client.get(f"/facility-ops/revenue/batches/{bid}").json()["status"] == "approved"


def test_cancel_names_how_many(client, monkeypatch):
    bid, a1, a2 = _ready(client, monkeypatch)
    assert client.post(f"/facility-ops/revenue/batches/{bid}/import-file", json={}).status_code == 200
    r = client.post(f"/facility-ops/revenue/batches/{bid}/status", json={"status": "canceled"})
    assert r.status_code == 409 and r.json()["detail"].startswith("2 changes are in Cubby or in a Cubby import file - "
                                                                  "they must be checked first")


def _force_cancel(bid):
    """A batch canceled before 12/09/2026, when a cancel did not wait for its rows."""
    db = SessionLocal()
    try:
        db.get(models.OpsRevenueBatch, bid).status = "canceled"
        db.commit()
    finally:
        db.close()


def test_a_canceled_batchs_file_row_still_holds_the_lease(client, monkeypatch):
    """The reviewer's case: a file was downloaded, the batch canceled, a new
    batch built for the same tenant - the old file could still be imported."""
    bid, a1, _ = _ready(client, monkeypatch)
    assert client.post(f"/facility-ops/revenue/batches/{bid}/import-file", json={"change_ids": [a1]}).status_code == 200
    _force_cancel(bid)
    sid = client.post("/facility-ops/revenue/strategies", json={**STRAT, "name": "Ten", "increase_pct": 10}).json()["id"]
    body = {"facility_id": "fac_t", "strategy_id": sid, "scope": {"type": "tenant", "keys": ["lease_a1"]},
            "effective_date": "2026-12-01"}
    pv = client.post("/facility-ops/revenue/preview", json=body).json()
    assert pv["totals"]["eligible"] == 0
    assert pv["rows"][0]["reasons"] == ["A canceled batch still has a change for this tenant in Cubby or in a Cubby "
                                        "import file"]
    assert client.post("/facility-ops/revenue/batches", json=body).status_code == 422
    # The sync still reads that row: once Cubby shows it, it is confirmed.
    leases = _cubby_leases()
    leases["lease_a1"].update({"rentChangeScheduledDate": "2026-12-01", "rentChangeNewRentAmount": 10800})
    assert _reconcile(leases)["confirmed"] == 1 and _status(a1)[0] == "confirmed"
    # A confirmed change still ahead keeps the lease out; once its day has passed it is the last increase.
    assert client.post("/facility-ops/revenue/preview", json=body).json()["totals"]["eligible"] == 0
    from routers import ops_revenue as router_mod
    monkeypatch.setattr(router_mod, "_facility_rows", lambda fid: (FAC, {**_raw(), "today": date(2026, 12, 2)}))
    t = {x["unit"]: x for x in client.get("/facility-ops/revenue/tenants?facility_id=fac_t").json()["tenants"]}
    assert t["A1"]["pending"] is None and t["A1"]["lastIncrease"] == "2026-12-01"


def test_one_lease_is_never_in_two_batches_even_when_two_creates_race(client, monkeypatch):
    """Two tabs (or a double-click) both previewed before either saved: the
    check under the facility's lock refuses the second."""
    from routers import ops_revenue as router_mod
    real = router_mod._history

    def stale(db, facility_id, today, fresh=False):
        return real(db, facility_id, today, fresh) if fresh else ({}, {})
    monkeypatch.setattr(router_mod, "_history", stale)
    body = _plan(client)
    first = client.post("/facility-ops/revenue/batches", json=body)
    assert first.status_code == 201
    second = client.post("/facility-ops/revenue/batches", json=body)
    assert second.status_code == 409 and second.json()["detail"].startswith(
        "2 tenants in this choice are already in another rent change batch (Unit A1, A2)")
    db = SessionLocal()
    try:
        assert db.query(models.OpsRevenueBatch).count() == 1
        assert db.query(models.OpsRevenueChange).count() == 2
        lock = db.get(models.NexusSetting, router_mod.LOCK_KEY + "fac_t")
        assert lock is not None and lock.updated_by == "ops.manager@greensglobal.com"
        db.delete(lock)
        db.commit()
    finally:
        db.close()


def test_once_notified_cubby_must_take_the_letters_date(client, monkeypatch):
    bid, a1, a2 = _ready(client, monkeypatch)
    assert client.post(f"/facility-ops/revenue/batches/{bid}/status", json={"status": "notified"}).status_code == 200
    client.guard.sched["lease_a1"] = {"rentChangeDate": "2027-02-15", "noticeDate": "2026-11-15"}
    out = _push(client, bid, a1)
    assert out["result"]["status"] == "held" and _sends(client) == 0
    assert out["result"]["message"] == ("Cubby would change the rent on 02/15/2027, but the letters already sent say "
                                        "12/01/2026. Nothing was sent.")
    # Cubby's date IS the letters' date: it goes.
    client.guard.sched["lease_a1"] = {"rentChangeDate": "2026-12-01", "noticeDate": "2026-11-01"}
    assert _push(client, bid, a1)["result"]["status"] == "confirmed"


def test_before_notified_a_later_cubby_date_still_goes(client, monkeypatch):
    bid, a1, _ = _ready(client, monkeypatch)
    client.guard.sched["lease_a1"] = {"rentChangeDate": "2027-02-15", "noticeDate": "2026-11-15"}
    assert _push(client, bid, a1)["result"]["status"] == "confirmed"


def test_an_imported_row_on_another_day_than_the_letters_is_a_mismatch(client, monkeypatch):
    bid, a1, _ = _ready(client, monkeypatch)
    assert client.post(f"/facility-ops/revenue/batches/{bid}/import-file", json={"change_ids": [a1]}).status_code == 200
    assert client.post(f"/facility-ops/revenue/batches/{bid}/status", json={"status": "notified"}).status_code == 200
    leases = _cubby_leases()
    leases["lease_a1"].update({"rentChangeScheduledDate": "2026-12-20", "rentChangeNewRentAmount": 10800})
    assert _reconcile(leases)["mismatch"] == 1
    st, words, sent, seen = _status(a1)
    assert st == "mismatch" and sent == "" and seen == "2026-12-20"
    assert words == ("The import file asked for $108.00; Cubby shows $108.00 for 12/20/2026, but the letters already "
                     "sent say 12/01/2026.")


def test_what_cubby_shows_is_kept_apart_from_what_was_sent(client, monkeypatch):
    bid, a1, _ = _ready(client, monkeypatch)
    orig = client.guard._schedule
    client.guard._schedule = lambda row: orig({**row, "rentChangeDate": "2027-01-01"})
    out = _push(client, bid, a1)
    assert out["result"]["status"] == "mismatch"
    row = _row(out, a1)
    assert row["cubbyChangeDate"] == "2026-12-01" and row["cubbySeenDate"] == "2027-01-01"
    assert out["result"]["message"] == "Sent $108.00 for 12/01/2026; Cubby shows $108.00 for 01/01/2027."


def test_letters_leave_out_mismatch_and_unknown_and_say_how_many(client, monkeypatch):
    bid, a1, a2 = _ready(client, monkeypatch)
    seen = {}
    real = rev.letters_pdf

    def fake(batch, changes, today):
        seen["rows"] = sorted((c.unit_name, rev.change_day(c, batch)) for c in changes)
        return real(batch, changes, today)
    monkeypatch.setattr(rev, "letters_pdf", fake)
    # Before any push: the batch's date.
    r = client.get(f"/facility-ops/revenue/batches/{bid}/letters.pdf")
    assert r.status_code == 200 and r.headers["x-nexus-left-out"] == "0"
    assert seen["rows"] == [("A1", "2026-12-01"), ("A2", "2026-12-01")]
    client.guard.send = "other"
    assert _push(client, bid, a1)["result"]["status"] == "mismatch"
    r = client.get(f"/facility-ops/revenue/batches/{bid}/letters.pdf")
    assert r.status_code == 200 and r.headers["x-nexus-left-out"] == "1" and seen["rows"] == [("A2", "2026-12-01")]
    client.guard.send = "timeout"
    assert _push(client, bid, a2)["result"]["status"] == "unknown"
    r = client.get(f"/facility-ops/revenue/batches/{bid}/letters.pdf")
    assert r.status_code == 409 and "2 left out" in r.json()["detail"]
    db = SessionLocal()
    try:
        acts = [a.detail for a in db.query(models.OpsRevenueAudit).filter(models.OpsRevenueAudit.action == "letters").all()]
    finally:
        db.close()
    assert any((a["letters"], a["leftOut"], a["changeIds"]) == (1, 1, [a2]) for a in acts)


def test_a_file_row_whose_lease_changed_stays_in_the_file_on_a_new_download(client, monkeypatch):
    bid, a1, a2 = _ready(client, monkeypatch)
    assert client.post(f"/facility-ops/revenue/batches/{bid}/import-file", json={"change_ids": [a1]}).status_code == 200
    client.guard.leases["lease_a1"]["moveOutDate"] = "2026-11-30"
    r = client.post(f"/facility-ops/revenue/batches/{bid}/import-file", json={})
    assert r.status_code == 200 and r.headers["x-nexus-in-file"] == "1" and r.headers["x-nexus-kept-in-file"] == "1"
    assert [row[2] for row in list(_xlsx(r.content)["Tenant rates"].iter_rows(values_only=True))[1:]] == ["lease_a2"]
    got = client.get(f"/facility-ops/revenue/batches/{bid}").json()
    row = {c["id"]: c for c in got["changes"]}[a1]
    assert row["status"] == "in_file" and row["pushDetail"].startswith("In an earlier Tenant rates import file.")
    assert "left out of the new import file" in row["pushDetail"]
    # Never pushable from there.
    r = client.post(f"/facility-ops/revenue/batches/{bid}/changes/{a1}/push", json={})
    assert r.status_code == 409 and _sends(client) == 0


def test_a_passed_schedule_that_took_effect_is_not_a_pending_change(client, monkeypatch):
    bid, a1, a2 = _ready(client, monkeypatch)
    # Cubby kept an old change's date after it took effect: the rent IS its amount.
    client.guard.leases["lease_a1"].update({"rentChangeScheduledDate": "2026-09-01", "rentChangeNewRentAmount": 10000})
    assert _push(client, bid, a1)["result"]["status"] == "confirmed" and _sends(client) == 1
    # A passed date whose amount is NOT the rent is still held.
    client.guard.leases["lease_a2"].update({"rentChangeScheduledDate": "2026-09-01", "rentChangeNewRentAmount": 14000})
    out = _push(client, bid, a2)
    assert out["result"]["status"] == "held" and "already has a rent change scheduled" in out["result"]["message"]
    assert _sends(client) == 1
    assert rev.stale_schedule({"rentChangeScheduledDate": "2026-10-19", "rentChangeNewRentAmount": 5,
                               "monthlyRentalAmount": 5}, TODAY)
    assert not rev.stale_schedule({"rentChangeScheduledDate": "2026-10-20", "rentChangeNewRentAmount": 5,
                                   "monthlyRentalAmount": 5}, TODAY)


def test_sync_stops_reading_a_confirmed_row_a_week_after_its_own_cubby_date(client, monkeypatch):
    bid, a1, a2 = _ready(client, monkeypatch)
    client.guard.sched["lease_a1"] = {"rentChangeDate": "2026-12-15", "noticeDate": "2026-11-15"}
    assert _push(client, bid, a1)["result"]["status"] == "confirmed"
    assert _push(client, bid, a2)["result"]["status"] == "confirmed"
    for s in ("notified", "applied"):
        assert client.post(f"/facility-ops/revenue/batches/{bid}/status", json={"status": s}).status_code == 200
    leases = _cubby_leases()                                   # Cubby lost both changes, nothing took effect
    # Applied, past the batch's effective date, but A1's own date is ahead: still read.
    assert _reconcile(leases, today=date(2026, 12, 5))["mismatch"] == 2
    db = SessionLocal()
    try:
        for c in db.query(models.OpsRevenueChange).filter(models.OpsRevenueChange.batch_id == bid).all():
            c.status = "confirmed"
        db.commit()
    finally:
        db.close()
    # 12/09: A2 (12/01) is 8 days behind - left alone; A1 (12/15) is read.
    out = _reconcile(leases, today=date(2026, 12, 9))
    assert out["mismatch"] == 1 and _status(a1)[0] == "mismatch" and _status(a2)[0] == "confirmed"


def test_sync_confirms_an_imported_change_on_its_day(client, monkeypatch):
    """On the change day Cubby clears the date and charges the new rent: the
    import-file row confirmed earlier stays confirmed (its seen date)."""
    bid, a1, _ = _ready(client, monkeypatch)
    assert client.post(f"/facility-ops/revenue/batches/{bid}/import-file", json={"change_ids": [a1]}).status_code == 200
    leases = _cubby_leases()
    leases["lease_a1"].update({"rentChangeScheduledDate": "2026-12-01", "rentChangeNewRentAmount": 10800})
    assert _reconcile(leases)["confirmed"] == 1
    leases["lease_a1"].update({"rentChangeScheduledDate": None, "rentChangeNewRentAmount": None,
                               "monthlyRentalAmount": 10800})
    out = _reconcile(leases, today=date(2026, 12, 1))
    assert out["mismatch"] == 0 and _status(a1)[0] == "confirmed" and _status(a1)[3] == "2026-12-01"


def test_the_sync_locks_each_batch_before_its_rows(client, monkeypatch):
    """The push locks a batch, then its rows: the sync takes them in the same
    order (batches by id, then each one's rows by id), never the join's."""
    from sqlalchemy import event
    from database import engine
    bid, a1, a2 = _ready(client, monkeypatch)
    _push(client, bid, a1)
    _push(client, bid, a2)
    seen = []

    def spy(conn, cursor, statement, *a):
        seen.append(" ".join(statement.split()))
    event.listen(engine, "before_cursor_execute", spy)
    try:
        _reconcile(_cubby_leases())
    finally:
        event.remove(engine, "before_cursor_execute", spy)
    one_batch = next(i for i, q in enumerate(seen) if "FROM ops_revenue_batches WHERE ops_revenue_batches.id =" in q)
    its_rows = next(i for i, q in enumerate(seen) if "FROM ops_revenue_changes WHERE ops_revenue_changes.batch_id ="
                    in q and "ORDER BY ops_revenue_changes.id" in q)
    assert one_batch < its_rows
    assert not any("JOIN" in q and "FOR UPDATE" in q for q in seen)


# ── Second review (12/09/2026): leftover dates, Leave Out, letters printed early ──

def _leftover(client, lease="lease_a1"):
    """Cubby keeps last year's change on the lease; the rent IS that amount (it took effect)."""
    client.guard.leases[lease].update({"rentChangeScheduledDate": "2026-05-01T00:00:00.000Z",
                                       "rentChangeNewRentAmount": client.guard.leases[lease]["monthlyRentalAmount"]})


def test_a_leftover_date_leaves_a_file_row_in_the_file(client, monkeypatch):
    bid, a1, _ = _ready(client, monkeypatch)
    _leftover(client)
    r = client.post(f"/facility-ops/revenue/batches/{bid}/import-file", json={"change_ids": [a1]})
    assert r.status_code == 200 and r.headers["x-nexus-in-file"] == "1"
    # The sync, before the file is imported: still in the file, no bell.
    out = _reconcile(dict(client.guard.leases))
    assert out["mismatch"] == 0 and _status(a1)[0] == "in_file" and _bells(bid) == []
    # Downloaded again: in the new file again, never read as "Cubby shows something".
    r = client.post(f"/facility-ops/revenue/batches/{bid}/import-file", json={"change_ids": [a1]})
    assert r.status_code == 200 and r.headers["x-nexus-in-file"] == "1" and _status(a1)[0] == "in_file"
    # Imported: Cubby schedules ours on top of the leftover - confirmed.
    client.guard.leases["lease_a1"].update({"rentChangeScheduledDate": "2026-12-01", "rentChangeNewRentAmount": 10800})
    assert _reconcile(dict(client.guard.leases))["confirmed"] == 1


def test_a_leftover_date_keeps_an_unknown_row_unknown_and_not_sent_reopens_it(client, monkeypatch):
    bid, a1, _ = _ready(client, monkeypatch)
    _leftover(client)
    client.guard.send = "timeout"
    assert _push(client, bid, a1)["result"]["status"] == "unknown"
    got = client.post(f"/facility-ops/revenue/batches/{bid}/changes/{a1}/check").json()
    assert got["result"]["status"] == "unknown" and got["result"]["message"].startswith("Not in Cubby as of ")
    _reconcile(dict(client.guard.leases))
    assert _status(a1)[0] == "unknown"
    _at(monkeypatch, "2026-10-20T18:00:00+00:00")
    out = client.post(f"/facility-ops/revenue/batches/{bid}/changes/{a1}/not-sent").json()
    assert out["result"]["status"] == "pending"


def test_our_own_change_that_took_effect_is_still_read_against_its_date(client, monkeypatch):
    bid, a1, _ = _ready(client, monkeypatch)
    assert _push(client, bid, a1)["result"]["status"] == "confirmed"
    leases = _cubby_leases()
    leases["lease_a1"].update({"monthlyRentalAmount": 10800, "rentChangeScheduledDate": "2026-12-01",
                               "rentChangeNewRentAmount": 10800})
    assert _reconcile(leases, today=date(2026, 12, 5))["mismatch"] == 0 and _status(a1)[0] == "confirmed"
    leases["lease_a1"]["rentChangeScheduledDate"] = "2026-11-28"          # Cubby says it took effect on another day
    assert _reconcile(leases, today=date(2026, 12, 5))["mismatch"] == 1


def _leave(client, bid, cid, reason=""):
    return client.post(f"/facility-ops/revenue/batches/{bid}/changes/{cid}/leave-out", json={"reason": reason})


@pytest.mark.parametrize("make", ["pending", "held", "failed"])
def test_leave_out_a_row_nothing_was_sent_for(client, monkeypatch, make):
    bid, a1, a2 = _ready(client, monkeypatch)
    if make == "held":
        client.guard.leases["lease_a1"]["monthlyRentalAmount"] = 10500
        assert _push(client, bid, a1)["result"]["status"] == "held"
    elif make == "failed":
        client.guard.send = "refuse"
        assert _push(client, bid, a1)["result"]["status"] == "failed"
    _switch(False)                                            # not behind the switch
    n = len(client.guard.calls)
    r = _leave(client, bid, a1, "Tenant asked to wait")
    assert r.status_code == 200, r.text
    out = r.json()
    assert set(out["result"]) == {"id", "status", "message", "cubbyDate", "cubbyNoticeDate"}
    assert out["result"]["status"] == "removed" and out["result"]["message"].endswith(": Tenant asked to wait")
    assert len(client.guard.calls) == n                       # no Cubby read needed
    au = next(a for a in out["batch"]["audit"] if a["action"] == "left_out")
    assert au["actor"] == "ops.manager@greensglobal.com" and au["detail"]["reason"] == "Tenant asked to wait"
    assert au["detail"]["was"] == make and au["detail"]["at"]
    assert out["batch"]["count"] == 1
    # The lease is free again, and the row no longer counts toward Applied.
    t = {x["unit"]: x for x in client.get("/facility-ops/revenue/tenants?facility_id=fac_t").json()["tenants"]}
    assert t["A1"]["pending"] is None and t["A2"]["pending"] is not None
    client.post(f"/facility-ops/revenue/batches/{bid}/changes/{a2}/entered")
    client.post(f"/facility-ops/revenue/batches/{bid}/status", json={"status": "notified"})
    assert client.post(f"/facility-ops/revenue/batches/{bid}/status", json={"status": "applied"}).status_code == 200


def _filed(client, monkeypatch, ids=None):
    bid, a1, a2 = _ready(client, monkeypatch)
    body = {} if ids is None else {"change_ids": [{"a1": a1, "a2": a2}[i] for i in ids]}
    assert client.post(f"/facility-ops/revenue/batches/{bid}/import-file", json=body).status_code == 200
    return bid, a1, a2


def _new_batch_for_a1(client):
    sid = client.post("/facility-ops/revenue/strategies", json={**STRAT, "name": "Ten", "increase_pct": 10}).json()["id"]
    body = {"facility_id": "fac_t", "strategy_id": sid, "scope": {"type": "tenant", "keys": ["lease_a1"]},
            "effective_date": "2026-12-01"}
    return body, client.post("/facility-ops/revenue/preview", json=body).json()


def test_leave_out_an_in_file_row_is_withdrawn_and_watched(client, monkeypatch):
    bid, a1, a2 = _filed(client, monkeypatch, ["a1"])
    _leftover(client)                                          # a leftover date is not the file's change
    n = len(client.guard.calls)
    out = _leave(client, bid, a1, "Tenant is moving out").json()
    assert client.guard.paths()[n:] == ["leases/search"]       # a FRESH read
    assert out["result"]["status"] == "withdrawn"
    assert out["result"]["message"] == (
        "Left out by ops.manager@greensglobal.com on 10/20/2026 10:00 AM. Cubby showed the rent at $100.00 - not "
        "the change in the file. Throw away the import file from 10/20/2026 or delete this tenant's row from it - "
        "Nexus keeps watching this lease until 12/19/2026. Reason: Tenant is moving out")
    row = _row(out, a1)
    assert row["statusLabel"] == "Left Out - Watching the File" and row["withdrawnUntil"] == "2026-12-19"
    au = next(a for a in out["batch"]["audit"] if a["action"] == "left_out")
    assert au["detail"]["now"] == "withdrawn" and au["detail"]["watchUntil"] == "2026-12-19"
    assert out["batch"]["count"] == 1                          # out of the batch, like removed
    # People cannot push, enter, check or leave it out again.
    for url, code in (("push", 409), ("entered", 409), ("check", 409), ("leave-out", 409), ("not-sent", 409)):
        assert client.post(f"/facility-ops/revenue/batches/{bid}/changes/{a1}/{url}", json={}).status_code == code, url
    assert _sends(client) == 0


def test_a_withdrawn_row_keeps_its_lease_out_until_the_watch_ends(client, monkeypatch):
    from routers import ops_revenue as router_mod
    bid, a1, _ = _filed(client, monkeypatch, ["a1"])
    assert _leave(client, bid, a1).json()["result"]["status"] == "withdrawn"
    body, pv = _new_batch_for_a1(client)
    assert pv["totals"]["eligible"] == 0 and pv["rows"][0]["reasons"] == [
        "Left out of a Cubby import file on 10/20/2026 - Nexus is watching that file until 12/19/2026"]
    assert client.post("/facility-ops/revenue/batches", json=body).status_code == 422
    # Even a race past the preview is refused under the lock.
    real = router_mod._history
    monkeypatch.setattr(router_mod, "_history",
                        lambda db, f, t, fresh=False: real(db, f, t, fresh) if fresh else ({}, {}))
    r = client.post("/facility-ops/revenue/batches", json=body)
    assert r.status_code == 409 and "already in another rent change batch" in r.json()["detail"]
    monkeypatch.setattr(router_mod, "_history", real)
    # The day after the watch ends, the lease is free.
    monkeypatch.setattr(router_mod, "_facility_rows", lambda fid: (FAC, {**_raw(), "today": date(2026, 12, 20)}))
    body["effective_date"] = "2027-01-31"
    assert client.post("/facility-ops/revenue/preview", json=body).json()["totals"]["eligible"] == 1
    assert client.post("/facility-ops/revenue/batches", json=body).status_code == 201


def test_the_old_file_imported_after_all_is_a_mismatch_with_a_bell(client, monkeypatch):
    bid, a1, a2 = _filed(client, monkeypatch, ["a1"])
    assert _leave(client, bid, a1).json()["result"]["status"] == "withdrawn"
    leases = _cubby_leases()
    assert _reconcile(leases)["mismatch"] == 0 and _status(a1)[0] == "withdrawn" and _bells(bid) == []
    leases["lease_a1"].update({"rentChangeScheduledDate": "2026-12-01", "rentChangeNewRentAmount": 10800})
    assert _reconcile(leases)["mismatch"] == 1
    st, words, _, seen = _status(a1)
    assert st == "mismatch" and seen == "2026-12-01" and words == (
        "The import file was imported after all - Cubby has $108.00 for 12/01/2026, but this tenant was left out.")
    bells = _bells(bid)
    assert len(bells) == 1 and "1 rent change at Greens Storage Temecula" in bells[0][2]
    # A mismatch holds the batch again: no cancel until a person sorts it out.
    assert client.post(f"/facility-ops/revenue/batches/{bid}/status", json={"status": "canceled"}).status_code == 409


def test_the_old_file_in_effect_is_caught_too(client, monkeypatch):
    bid, a1, _ = _filed(client, monkeypatch, ["a1"])
    assert _leave(client, bid, a1).json()["result"]["status"] == "withdrawn"
    leases = _cubby_leases()
    leases["lease_a1"]["monthlyRentalAmount"] = 10800
    assert _reconcile(leases, today=date(2026, 12, 2))["mismatch"] == 1
    assert _status(a1)[1] == ("The import file was imported after all - Cubby has $108.00 now, but this tenant "
                              "was left out.")


def test_the_sync_stops_watching_after_the_watch_end(client, monkeypatch):
    bid, a1, _ = _filed(client, monkeypatch, ["a1"])
    assert _leave(client, bid, a1).json()["result"]["status"] == "withdrawn"
    leases = _cubby_leases()
    leases["lease_a1"].update({"rentChangeScheduledDate": "2027-01-01", "rentChangeNewRentAmount": 10800})
    assert _reconcile(leases, today=date(2026, 12, 20))["mismatch"] == 0 and _status(a1)[0] == "withdrawn"
    assert _reconcile(leases, today=date(2026, 12, 19))["mismatch"] == 1          # the last watched day


def test_leave_out_a_file_row_whose_rent_moved_still_works(client, monkeypatch):
    """Rent changed by hand in Cubby (or the lease is gone): Leave Out never
    refuses, so the batch can still be canceled or Applied."""
    bid, a1, a2 = _filed(client, monkeypatch)
    client.guard.leases["lease_a1"]["monthlyRentalAmount"] = 10500
    del client.guard.leases["lease_a2"]
    out = _leave(client, bid, a1).json()
    assert out["result"]["status"] == "withdrawn" and "Cubby showed the rent at $105.00" in out["result"]["message"]
    out = _leave(client, bid, a2).json()
    assert out["result"]["status"] == "withdrawn"
    assert "Cubby showed no lease for this tenant at this facility" in out["result"]["message"]
    assert client.post(f"/facility-ops/revenue/batches/{bid}/status", json={"status": "canceled"}).status_code == 200


def test_a_batch_with_a_withdrawn_row_can_be_applied(client, monkeypatch):
    bid, a1, a2 = _filed(client, monkeypatch, ["a1"])
    client.guard.leases["lease_a1"]["monthlyRentalAmount"] = 10500
    assert _leave(client, bid, a1).json()["result"]["status"] == "withdrawn"
    assert _push(client, bid, a2)["result"]["status"] == "confirmed"
    client.post(f"/facility-ops/revenue/batches/{bid}/status", json={"status": "notified"})
    done = client.post(f"/facility-ops/revenue/batches/{bid}/status", json={"status": "applied"})
    assert done.status_code == 200 and done.json()["count"] == 1
    # No letter and no checklist row for it.
    exp = client.get(f"/facility-ops/revenue/batches/{bid}/export").json()
    assert [r[2] for r in exp["rows"]] == ["A2"]


def test_leave_out_when_cubby_already_shows_the_file_is_confirmed(client, monkeypatch):
    bid, a1, a2 = _filed(client, monkeypatch)
    client.guard.leases["lease_a2"].update({"rentChangeScheduledDate": "2026-12-01", "rentChangeNewRentAmount": 15000})
    out = _leave(client, bid, a2).json()
    assert out["result"]["status"] == "confirmed" and _status(a2)[0] == "confirmed"
    assert "left_out" not in [a["action"] for a in out["batch"]["audit"]]


@pytest.mark.parametrize("make, words", [
    ("pushed", "Press Check"), ("unknown", "Not Sent"), ("mismatch", "Entered in Cubby"),
    ("confirmed", "Cubby holds this change"), ("entered", "entered in Cubby by hand"),
])
def test_leave_out_never_a_row_nexus_sent_or_cubby_holds(client, monkeypatch, make, words):
    bid, a1, _ = _ready(client, monkeypatch)
    if make == "pushed":
        client.guard.readback_fail = True
    elif make == "unknown":
        client.guard.send = "timeout"
    elif make == "mismatch":
        client.guard.send = "other"
    if make == "entered":
        client.post(f"/facility-ops/revenue/batches/{bid}/changes/{a1}/entered")
    else:
        assert _push(client, bid, a1)["result"]["status"] == make
    r = _leave(client, bid, a1)
    assert r.status_code == 409 and words in r.json()["detail"]
    assert _status(a1)[0] == make


def test_leave_out_refusals(client, monkeypatch):
    b = client.post("/facility-ops/revenue/batches", json=_plan(client)).json()
    cid = b["changes"][0]["id"]
    assert _leave(client, b["id"], cid).status_code == 409                # a Draft batch: remove the tenant instead
    client.post(f"/facility-ops/revenue/batches/{b['id']}/status", json={"status": "approved"})
    monkeypatch.setattr(auth, "_module_level", lambda email, module, db: auth._MODULE_LEVEL_RANK["full"])
    client.user.update({"level": 2, "role": "supervisor"})
    r = _leave(client, b["id"], cid)
    assert r.status_code == 403 and "Manager" in r.json()["detail"]
    client.user.update({"level": 3, "role": "manager"})
    assert _leave(client, b["id"], "nope").status_code == 404
    assert _leave(client, b["id"], cid).status_code == 200
    assert _leave(client, b["id"], cid).status_code == 409                # already out
    assert client.guard.calls == []


def test_letters_printed_before_notified_bind_cubbys_date(client, monkeypatch):
    bid, a1, a2 = _ready(client, monkeypatch)
    assert client.get(f"/facility-ops/revenue/batches/{bid}").json()["lettersPrintedAt"] == ""
    assert client.get(f"/facility-ops/revenue/batches/{bid}/letters.pdf").status_code == 200   # mailed
    got = client.get(f"/facility-ops/revenue/batches/{bid}").json()
    first = got["lettersPrintedAt"]
    assert got["status"] == "approved" and first and got["lettersPrintedBy"] == "ops.manager@greensglobal.com"
    client.guard.sched["lease_a1"] = {"rentChangeDate": "2027-02-15", "noticeDate": "2026-11-15"}
    out = _push(client, bid, a1)
    assert out["result"]["status"] == "held" and _sends(client) == 0
    assert out["result"]["message"].startswith("Cubby would change the rent on 02/15/2027, but the letters already "
                                               "sent say 12/01/2026.")
    # Printed again: the first stamp stays.
    assert client.get(f"/facility-ops/revenue/batches/{bid}/letters.pdf").status_code == 200
    assert client.get(f"/facility-ops/revenue/batches/{bid}").json()["lettersPrintedAt"] == first


# ── The 12/27/2026 review: late letters, holds, movers, entered rows, bells ──

def _stored(changes: dict) -> None:
    """The last sync's copy of the leases, with `changes` laid over them."""
    db = SessionLocal()
    try:
        for lid, le in _cubby_leases().items():
            db.merge(models.CubbyRental(id=f"fac_t:{lid}", facility_id="fac_t", data={**le, **changes.get(lid, {})}))
        db.commit()
    finally:
        db.close()


def _on_day(monkeypatch, day: date):
    monkeypatch.setattr(cubby, "_facility_today", lambda fac: day)
    tick = itertools.count()
    monkeypatch.setattr(rev, "now_iso", lambda: datetime.fromtimestamp(
        datetime(day.year, day.month, day.day, 18, 0, tzinfo=timezone.utc).timestamp() + next(tick), timezone.utc).isoformat())


def test_letters_printed_too_late_are_refused_and_nothing_goes_with_short_notice(client, monkeypatch):
    bid, a1, a2 = _ready(client, monkeypatch)                                  # 12/01/2026 with 30 days: 11/01 is the last day
    _on_day(monkeypatch, date(2026, 11, 24))
    client.guard.notice = "2026-11-24"
    r = client.get(f"/facility-ops/revenue/batches/{bid}/letters.pdf")
    assert r.status_code == 409 and "30 days of notice for 12/01/2026 was 11/01/2026" in r.json()["detail"]
    r = client.post(f"/facility-ops/revenue/batches/{bid}/status", json={"status": "notified"})
    assert r.status_code == 409 and "11/01/2026" in r.json()["detail"]
    out = _push(client, bid, a1)
    assert out["result"]["status"] == "held" and "earlier than 12/24/2026" in out["result"]["message"] and _sends(client) == 0
    # Cubby gives a later date: it goes, and THEN its letter may be printed, with Cubby's date. A2 has none yet.
    client.guard.when = "2027-01-01"
    assert _push(client, bid, a1)["result"]["status"] == "confirmed"
    r = client.get(f"/facility-ops/revenue/batches/{bid}/letters.pdf")
    assert r.status_code == 200 and r.headers["x-nexus-left-out"] == "1"
    # A2 was not in that print, so no letter binds it to 12/01: Cubby's later date still goes.
    assert _push(client, bid, a2)["result"]["status"] == "confirmed"


def test_letters_on_time_may_be_printed_again_and_marked_later(client, monkeypatch):
    bid, a1, _ = _ready(client, monkeypatch)
    assert client.get(f"/facility-ops/revenue/batches/{bid}/letters.pdf").status_code == 200       # 10/20
    _on_day(monkeypatch, date(2026, 11, 10))
    client.guard.notice = "2026-11-10"
    assert client.get(f"/facility-ops/revenue/batches/{bid}/letters.pdf").status_code == 200       # a copy
    assert client.post(f"/facility-ops/revenue/batches/{bid}/status", json={"status": "notified"}).status_code == 200
    assert _push(client, bid, a1)["result"]["status"] == "confirmed"                               # the letter's own date


def test_a_letter_that_went_out_late_never_reaches_cubby():
    late = recon.schedule_problem({"rentChangeDate": "2026-12-01", "noticeDate": "2026-11-24"}, date(2026, 12, 24),
                                  date(2026, 11, 24), 30, False, exact=date(2026, 12, 1), noticed=date(2026, 11, 24))
    assert "only 7 days before 12/01/2026" in late and "Nothing was sent" in late
    assert recon.schedule_problem({"rentChangeDate": "2026-12-01", "noticeDate": "2026-11-24"}, date(2026, 12, 24),
                                  date(2026, 11, 24), 30, False, exact=date(2026, 12, 1), noticed=date(2026, 11, 1)) == ""


def _hold(client, key="lease_a1"):
    r = client.post("/facility-ops/revenue/tenant-comments", json={
        "facility_id": "fac_t", "key": key, "text": "On a fixed income", "hold": True})
    assert r.status_code == 201, r.text
    return r.json()["comments"][0]["id"]


def test_hold_keeps_a_tenant_out_of_every_new_batch_until_taken_back(client):
    cid = _hold(client)
    body = _plan(client)
    out = client.post("/facility-ops/revenue/preview", json=body).json()
    a1 = next(r for r in out["rows"] if r["unit"] == "A1")
    assert not a1["eligible"] and a1["reasons"][0].startswith("Rent increases are on hold for this tenant (ops.manager@")
    assert [c["unit"] for c in client.post("/facility-ops/revenue/batches", json=body).json()["changes"]] == ["A2"]
    client.post(f"/facility-ops/revenue/tenant-comments/{cid}/withdraw")
    out = client.post("/facility-ops/revenue/preview", json=body).json()
    assert next(r for r in out["rows"] if r["unit"] == "A1")["eligible"]


def test_a_hold_set_after_approval_stops_the_letter_the_checklist_and_the_push(client, monkeypatch):
    bid, a1, a2 = _ready(client, monkeypatch)
    _hold(client)
    r = client.get(f"/facility-ops/revenue/batches/{bid}/letters.pdf")
    assert r.status_code == 200 and r.headers["x-nexus-left-out"] == "1"
    out = client.get(f"/facility-ops/revenue/batches/{bid}/export").json()
    assert [r[2] for r in out["rows"]] == ["A2"] and out["leftOut"][0]["unit"] == "A1" and "on hold" in out["leftOut"][0]["why"]
    got = _push(client, bid, a1)["result"]
    assert got["status"] == "held" and "on hold" in got["message"] and _sends(client) == 0
    r = client.post(f"/facility-ops/revenue/batches/{bid}/import-file", json={})
    assert r.status_code == 200 and r.headers["x-nexus-in-file"] == "1"


def test_a_tenant_moving_out_gets_no_letter(client, monkeypatch):
    bid, a1, _ = _ready(client, monkeypatch)
    _stored({"lease_a1": {"moveOutDate": "2026-11-05"}})
    seen = []
    real = rev.letters_pdf
    monkeypatch.setattr(rev, "letters_pdf", lambda b, rows, today: (seen.extend(c.unit_name for c in rows), real(b, rows, today))[1])
    r = client.get(f"/facility-ops/revenue/batches/{bid}/letters.pdf")
    assert r.status_code == 200 and seen == ["A2"] and r.headers["x-nexus-left-out"] == "1"
    why = client.get(f"/facility-ops/revenue/batches/{bid}/export").json()["leftOut"]
    assert [w["unit"] for w in why] == ["A1"] and "11/05/2026" in why[0]["why"]


def test_a_rent_typed_in_cubby_keeps_its_batch_and_its_lease(client, monkeypatch):
    monkeypatch.setenv(ops_cubby_push.READ_KEY_ENV, "test-read-key-not-real")
    bid, a1, _ = _approved(client)
    client.post(f"/facility-ops/revenue/batches/{bid}/changes/{a1}/entered")
    r = client.post(f"/facility-ops/revenue/batches/{bid}/status", json={"status": "canceled"})
    assert r.status_code == 409 and "Not Entered" in r.json()["detail"]
    # Really in Cubby: it stays. A mistake (Cubby shows nothing): it goes back to Pending, and the batch cancels.
    client.guard.leases["lease_a1"].update({"rentChangeScheduledDate": "2026-12-01", "rentChangeNewRentAmount": 10800})
    r = client.post(f"/facility-ops/revenue/batches/{bid}/changes/{a1}/not-entered")
    assert r.status_code == 409 and "$108.00 on 12/01/2026" in r.json()["detail"]
    client.guard.leases["lease_a1"].update({"rentChangeScheduledDate": None, "rentChangeNewRentAmount": None})
    out = client.post(f"/facility-ops/revenue/batches/{bid}/changes/{a1}/not-entered").json()
    assert out["result"]["status"] == "pending" and _row(out, a1)["pushedBy"] == ""
    assert client.post(f"/facility-ops/revenue/batches/{bid}/status", json={"status": "canceled"}).status_code == 200


def test_an_entered_row_of_an_old_canceled_batch_still_blocks_a_second(client):
    bid, a1, _ = _approved(client)
    client.post(f"/facility-ops/revenue/batches/{bid}/changes/{a1}/entered")
    db = SessionLocal()
    try:
        db.get(models.OpsRevenueBatch, bid).status = "canceled"
        db.commit()
    finally:
        db.close()
    out = client.post("/facility-ops/revenue/preview", json=_plan(client)).json()
    assert not next(r for r in out["rows"] if r["unit"] == "A1")["eligible"]


def test_a_former_tenants_debt_is_not_this_tenants_balance():
    raw = _raw()
    raw["receivables"] = [{"unitId": "a1", "customerId": "cust_gone", "totalAmount": 45000},
                          {"unitId": "a5", "customerId": "cust_a5", "totalAmount": 5000}]
    rows = {t["unit"]: t["balance"] for t in rev.tenant_rows(raw)}
    assert rows["A1"] == 0 and rows["A5"] == 5000


def test_the_mismatch_bell_opens_its_facility_and_is_settled(client, monkeypatch):
    import json as _json
    import bell_reconcile
    import bell_checks.operations  # noqa: F401
    bid, a1, _ = _ready(client, monkeypatch)
    _push(client, bid, a1)
    assert _reconcile(_cubby_leases())["mismatch"] == 1
    db = SessionLocal()
    try:
        n = db.query(models.NexusNotification).filter(models.NexusNotification.ref_id == bid).one()
        assert _json.loads(n.action)["facility"] == "fac_t" and not n.actioned
        owed = next(c for c in bell_reconcile.CHECKS if c.name == "ops_revenue_mismatch").owed
        assert owed(db, n, {}) is True
        client.post(f"/facility-ops/revenue/batches/{bid}/changes/{a1}/entered")          # fixed in Cubby by hand
        db.expire_all()
        n = db.query(models.NexusNotification).filter(models.NexusNotification.ref_id == bid).one()
        assert n.actioned and owed(db, n, {}) is False
    finally:
        db.close()


def test_the_batch_list_asks_the_same_few_questions_however_long(client, monkeypatch):
    from sqlalchemy import event
    from database import engine
    db = SessionLocal()
    try:
        for i in range(12):
            db.add(models.OpsRevenueBatch(id=f"b{i}", facility_id="fac_t", status="draft", created_at=str(i)))
            db.add(models.OpsRevenueChange(id=f"c{i}", batch_id=f"b{i}", facility_id="fac_t", unit_name="A", new_cents=2, current_cents=1))
        db.commit()
    finally:
        db.close()
    seen = []
    fn = lambda *a: seen.append(a[2])                                         # noqa: E731
    event.listen(engine, "before_cursor_execute", fn)
    try:
        got = client.get("/facility-ops/revenue/batches?facility_id=fac_t").json()["batches"]
    finally:
        event.remove(engine, "before_cursor_execute", fn)
    assert len(got) == 12 and all(b["count"] == 1 for b in got) and len(seen) <= 8


def test_the_sync_leaves_long_finished_batches_alone(client, monkeypatch):
    bid, a1, _ = _ready(client, monkeypatch)
    _push(client, bid, a1)
    leases = _cubby_leases()
    leases["lease_a1"].update({"monthlyRentalAmount": 10800})
    assert _reconcile(leases, today=date(2026, 12, 2))["checked"] == 1
    db = SessionLocal()
    locked = []
    try:
        real = db.query

        def spy(*a, **k):
            if a and a[0] is models.OpsRevenueBatch:
                locked.append(1)
            return real(*a, **k)
        monkeypatch.setattr(db, "query", spy)
        recon.reconcile_facility(db, "fac_t", leases, date(2027, 2, 1), LATER)
    finally:
        db.close()
    assert locked == []
