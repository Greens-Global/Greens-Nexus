"""Operations > Rate Management as a CMA (ops_cma.py, routers/ops_cma.py):
the briefing's calculations, the guardrails, surveys / overrides / closed
competitors / import, Rate History, and Review & Push behind the Push to
Cubby switch (HTTP mocked - the real Cubby is never called; with the switch
off the fake fails the test on any Cubby write).

Throwaway SQLite. Run alone: python -m pytest test_ops_cma.py
"""
import atexit
import json
import os
import re
import tempfile
from datetime import date, datetime, timedelta, timezone

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"

import httpx  # noqa: E402
import pytest  # noqa: E402
from fastapi import FastAPI  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

import database  # noqa: E402
import models  # noqa: E402
import ops_cma  # noqa: E402
import ops_cubby_push  # noqa: E402
import ops_rate_mgmt  # noqa: E402
from auth import get_current_user  # noqa: E402
from routers import facility_ops, ops_cma as cma_router, ops_rates  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)


@atexit.register
def _drop():
    database.engine.dispose()
    try:
        os.remove(_tmp.name)
    except OSError:
        pass


TODAY = date(2026, 10, 20)
FAC = "fac_fairfield"
# The mockup's 12' x 32' row: 114 units, 21 vacant, 1 offline, 92 occupied.
TYPES = [
    {"name": "12' x 32' Parking", "width": 12, "depth": 32, "parking": True, "total": 114, "rented": 92, "vacant": 21,
     "unavailable": 1, "street": 11400, "rentSum": 92 * 12274},
    {"name": "8' x 10'", "width": 8, "depth": 10, "parking": False, "total": 2, "rented": 0, "vacant": 2,
     "unavailable": 0, "street": 11900, "rentSum": 0},
]


def _groups():
    return [{"pricingGroupId": "pg_1232", "name": "12' x 32' Parking", "standardRate": 11400, "webRate": 11450,
             "walkInRate": 11450, "parking": True, "vehicleStorage": True},
            {"pricingGroupId": "pg_810", "name": "8' x 10'", "standardRate": 11900, "webRate": 11350, "walkInRate": 10200}]


def _is_read(url: str) -> bool:
    path = url.rsplit("/v1/", 1)[-1]
    return path.endswith("/search") or path.startswith("reports/")


class FakeCubby:
    """httpx.post: pricing group searches answer from `groups`; a write fails
    the test unless `writes`; change-rates updates ONLY the rates in its body
    (so the read-back matches) unless `ignore` (Cubby took it but did not
    change). `write_status` = Cubby's answer to a write (200 = fine);
    `timeout` = the write never answers (httpx raises) - `land` says whether
    it landed anyway; `read_status` = Cubby's answer to a search;
    `after_write(fake)` runs after each write (e.g. Cubby stops answering
    reads, or sets a rate of its own); `on_read(fake, n)` runs before the
    n-th search (n from 1)."""

    def __init__(self):
        self.groups, self.calls, self.writes, self.ignore = _groups(), [], False, False
        self.write_status, self.read_status, self.timeout, self.land = 200, 200, False, False
        self.after_write, self.on_read, self.reads = None, None, 0

    def _apply(self, body):
        for x in body["pricingGroups"]:
            g = next(g for g in self.groups if g["pricingGroupId"] == x["pricingGroupId"])
            for k in ("standardRate", "webRate"):
                if k in x:
                    g[k] = x[k]

    def __call__(self, url, json=None, headers=None, timeout=None, **kw):
        assert _is_read(url) or self.writes, f"Cubby write with the switch off: {url}"
        path = url.rsplit("/v1/", 1)[-1]
        self.calls.append((path, json))

        class R:
            status_code = 200
        r = R()
        if path == "pricing-groups/change-rates":
            if self.timeout:
                if self.land:
                    self._apply(json)
                raise httpx.ReadTimeout("timed out")
            if self.write_status != 200:
                r.status_code, body = self.write_status, {"status": self.write_status, "errors": ["Access Denied"]}
            else:
                if not self.ignore:
                    self._apply(json)
                body = {"data": {}}
            if self.after_write:
                self.after_write(self)
        else:
            self.reads += 1
            if self.on_read:
                self.on_read(self, self.reads)
            if self.read_status != 200:
                r.status_code, body = self.read_status, {"status": self.read_status, "errors": ["Unavailable"]}
            else:
                body = {"data": {"pricingGroups": [dict(g) for g in self.groups],
                                 "facilities": [{"facilityId": FAC, "contact": {"address": "5044 Peabody Road"}}]}}
        r.json = lambda: body
        return r

    def writes_sent(self):
        return [b for p, b in self.calls if not _is_read("x/v1/" + p)]

    def group(self, gid="pg_1232"):
        return next(g for g in self.groups if g["pricingGroupId"] == gid)


@pytest.fixture
def db():
    s = database.SessionLocal()
    for m in (models.OpsRateDraft, models.OpsRatePush, models.OpsCompetitorRate, models.OpsCompetitor,
              models.OpsCmaSurvey, models.OpsCmaChange, models.OpsCmaSnapshot, models.OpsCmaEvent,
              models.NexusRole, models.NexusEmployee, models.CubbyFacility, models.NexusNotification,
              models.NexusGroupMember, models.NexusGroup, models.OpsAccessRule):
        s.query(m).delete()
    s.query(models.NexusSetting).filter(models.NexusSetting.key == ops_cubby_push.SETTINGS_KEY).delete()
    s.commit()
    yield s
    s.close()


@pytest.fixture
def fake(monkeypatch):
    monkeypatch.setenv("CUBBY_API_KEY", "test-key")
    monkeypatch.delenv(ops_cubby_push.WRITE_KEY_ENV, raising=False)
    f = FakeCubby()
    monkeypatch.setattr(ops_rate_mgmt.httpx, "post", f)
    ops_rate_mgmt.forget()

    async def fake_facility(fid):
        if fid != FAC:
            from fastapi import HTTPException
            raise HTTPException(status_code=404, detail="Facility not found")
        return {"id": FAC, "name": "Greens Storage Fairfield", "shortName": "Fairfield", "asOf": TODAY.isoformat(),
                "unitTypes": [dict(t) for t in TYPES]}
    monkeypatch.setattr(facility_ops, "_facility", fake_facility)
    monkeypatch.setattr(ops_rates, "_raw_rows", lambda fid: ([], []))
    return f


def _client(level=3, role="manager"):
    app = FastAPI()
    app.include_router(ops_rates.router)
    app.include_router(cma_router.router)
    app.dependency_overrides[get_current_user] = lambda: {"email": f"{role}@greensglobal.com", "role": role, "level": level}
    return TestClient(app)


def _comp(db, cid, name, active=True, closed=False, price_source=""):
    db.add(models.OpsCompetitor(id=cid, facility_id=FAC, name=name, active=active, closed=closed,
                                price_source=price_source, created_at="1"))


def _rate(db, cid, w, d, cents, day="2026-10-15", source="manual", parking=True, **kw):
    db.add(models.OpsCompetitorRate(id=f"{cid}-{w}x{d}-{cents}-{source}-{day}", competitor_id=cid, facility_id=FAC,
                                    width=w, depth=d, parking=parking, rate_cents=cents, observed_on=day,
                                    source=source, created_at=day, **kw))


def _mockup_market(db):
    """Three comps for 12 x 32 parking: $110, $110, $154 (avg $124.67), plus a
    closed StorQuest at $90 that must not count."""
    for cid, name in (("tri", "Tri-City Boat & RV"), ("almond", "Almond Acres"), ("sps", "Security Public Storage")):
        _comp(db, cid, name)
    _comp(db, "sq", "StorQuest", active=False, closed=True)
    _rate(db, "tri", 12, 32, 11000)
    _rate(db, "almond", 12, 32, 11000)
    _rate(db, "sps", 12, 32, 15400, source="web")
    _rate(db, "sq", 12, 32, 9000)
    db.commit()


def _switch(db, on=True):
    ops_cubby_push.save(db, on, {"email": "admin@greensglobal.com"})


# ── Pure: calculations ───────────────────────────────────────────────────────

def test_keep_ending_holds_the_50_cents():
    assert ops_cma.keep_ending(11958.5, 11450) == 11950
    assert ops_cma.keep_ending(11958.5, 11400) == 12000
    assert ops_cma.keep_ending(8540, 8500) == 8500


def test_suggestion_rules_match_the_mockup():
    # 12' x 32': 80.7% occupied, $114.50 vs $124.67 -> raise halfway, .50 kept.
    s, why, move = ops_cma.suggest(11450, 12467, 0.807, 3, 114, False)
    assert (s, move) == (11950, "raise") and why.startswith("Raise halfway to market")
    assert ops_cma.suggest(13150, 13130, 0.833, 2, 6, False)[1] == "Hold - at market"
    assert ops_cma.suggest(8500, 10000, 0.662, 1, 142, False)[1] == "Hold - only 1 comp; add a manual rate before changing"
    assert "demand issue" in ops_cma.suggest(11350, 13353, 0.0, 6, 2, False)[1]
    assert ops_cma.suggest(10400, 13130, 0, 2, 11, True) == (None, "All units offline - nothing to price", "none")
    s, why, move = ops_cma.suggest(15000, 12000, 0.40, 3, 10, False)
    assert move == "lower" and s == 13500


def test_market_excludes_closed_and_uses_one_set_for_low_high_avg():
    comps = {"a": {"name": "A"}, "b": {"name": "B"}, "c": {"name": "C"}}       # "x" (closed) is not in it
    obs = [{"competitor_id": k, "width": 12, "depth": 32, "parking": True, "rate_cents": v, "observed_on": "2026-10-15",
            "source": "manual"} for k, v in (("a", 11000), ("b", 11000), ("c", 15400), ("x", 9000))]
    m = ops_cma.pick_comps({"name": "12' x 32' Parking", "width": 12, "depth": 32, "parking": True}, obs, comps, TODAY)
    assert (m["low"], m["high"], m["avg"], m["count"]) == (11000, 15400, 12467, 3)


def test_manual_only_drops_website_reads_and_a_lock_beats_a_newer_read():
    comps = {"a": {"name": "A", "priceSource": "manual"}, "b": {"name": "B"}}
    base = {"width": 10, "depth": 20, "parking": True}
    obs = [{**base, "competitor_id": "a", "rate_cents": 16260, "observed_on": "2026-10-19", "source": "web"},
           {**base, "competitor_id": "a", "rate_cents": 15000, "observed_on": "2026-10-01", "source": "manual"},
           {**base, "competitor_id": "b", "rate_cents": 14000, "observed_on": "2026-10-10", "source": "override",
            "locked_until": "2026-11-09"},
           {**base, "competitor_id": "b", "rate_cents": 16000, "observed_on": "2026-10-19", "source": "web"}]
    m = ops_cma.pick_comps({"name": "10' x 20' Parking", **base}, obs, comps, TODAY)
    assert {c["competitor"]: c["rate"] for c in m["comps"]} == {"A": 15000, "B": 14000}
    assert next(c for c in m["comps"] if c["competitor"] == "B")["locked"] is True
    # After the lock ends the newer website read wins again.
    m = ops_cma.pick_comps({"name": "10' x 20' Parking", **base}, obs, comps, date(2026, 11, 20))
    assert next(c for c in m["comps"] if c["competitor"] == "B")["rate"] == 16000


def test_nearest_size_is_flagged_and_a_staff_match_counts_for_that_type():
    comps = {"a": {"name": "A"}, "b": {"name": "B"}}
    obs = [{"competitor_id": "a", "width": 12, "depth": 30, "parking": True, "rate_cents": 13000, "observed_on": "2026-10-15"},
           {"competitor_id": "b", "width": 10, "depth": 10, "parking": True, "rate_cents": 9000, "observed_on": "2026-10-15",
            "matched_unit_type": "12' x 26' Parking"}]
    m = ops_cma.pick_comps({"name": "12' x 32' Parking", "width": 12, "depth": 32, "parking": True}, obs, comps, TODAY)
    assert m["nearest"] == "12' x 30'" and m["count"] == 1
    m = ops_cma.pick_comps({"name": "12' x 26' Parking", "width": 12, "depth": 26, "parking": True}, obs, comps, TODAY)
    assert [c["competitor"] for c in m["comps"]] == ["B"] and m["nearest"] == ""    # matched beats nearest
    t = [{"name": "8' x 10'", "width": 8, "depth": 10}, {"name": "10' x 20'", "width": 10, "depth": 20}]
    assert ops_cma.nearest_type(8, 10, False, t) == {"name": "8' x 10'", "exact": True, "note": ""}
    assert ops_cma.nearest_type(10, 15, False, t)["name"] == "10' x 20'"
    assert ops_cma.parse_size("8'x10' drive-up") == (8.0, 10.0) and ops_cma.parse_size("big") is None


def test_guardrails():
    g = ops_cma.guard(11450, 11950, 11400, 11900, 11000, "", TODAY)
    assert g == {"needsOwner": False, "notes": [], "blocks": []}
    g = ops_cma.guard(10000, 11500, None, None, None, "", TODAY)
    assert g["needsOwner"] and "over 10%" in g["notes"][0]
    g = ops_cma.guard(11450, 10500, None, None, 11000, "", TODAY)
    assert g["needsOwner"] and any("market low" in n for n in g["notes"])
    g = ops_cma.guard(11450, 12000, None, None, None, "", TODAY)
    assert "use $119.50" in g["blocks"][0] or "use $120.50" in g["blocks"][0]
    g = ops_cma.guard(11400, 11900, None, None, None, "2026-10-16", TODAY)
    assert "10/16/2026" in g["blocks"][0] and "7 days" in g["blocks"][0]
    assert ops_cma.guard(11400, 11900, None, None, None, "2026-10-12", TODAY)["blocks"] == []


def test_days_vacant_averages_the_vacant_units_since_their_last_move_out():
    rr = [{"unitId": "u1", "status": "VACANT", "pricingGroupName": "A"},
          {"unitId": "u2", "status": "VACANT", "pricingGroupName": "A"},
          {"unitId": "u3", "status": "VACANT", "pricingGroupName": "A"},
          {"unitId": "u4", "status": "RENTED", "pricingGroupName": "A"}]
    leases = [{"unitId": "u1", "moveOutDate": "2026-10-10"}, {"unitId": "u1", "moveOutDate": "2026-01-01"},
              {"unitId": "u2", "moveOutDate": "2026-09-30"}]
    assert ops_cma.days_vacant(rr, leases, TODAY) == {"A": {"avg": 15, "known": 2, "vacant": 3}}


def test_promotions_validate_and_read_like_cubby():
    p = {"name": "Fall Promo", "calculation": "percent", "amount": 50, "periods": 2, "start": "2026-11-01",
         "end": "2026-12-31", "unitTypes": ["12' x 26' Parking"]}
    assert ops_cma.validate_promo(p) == [] and ops_cma.promo_text(p) == "First 2 months 50% off"
    assert ops_cma.promo_text({"calculation": "first_month_1"}) == "$1 first month"
    assert "end date is before" in " ".join(ops_cma.validate_promo({**p, "end": "2026-10-01"}))
    assert ops_cma.validate_promo({**p, "unitTypes": []})


def test_import_rows_are_checked_one_by_one():
    rows = [{"Competitor": "Tri-City", "Their Size": "12 x 32", "Kind": "Parking", "Street Rate": "$110",
             "Survey Date": "10/15/2026"},
            {"Competitor": "Nobody", "Their Size": "huge", "Kind": "Boat", "Street Rate": "abc", "Survey Date": "13/40/2026"}]
    out = ops_cma.read_import(rows, {"tri-city": "tri"}, TYPES, TODAY)
    assert out[0]["ok"] and out[0]["street"] == 11000 and out[0]["matchedUnitType"] == ""     # an exact size matches by size
    assert out[0]["observedOn"] == "2026-10-15" and out[0]["row"] == 2
    errs = " ".join(out[1]["errors"])
    for bit in ("not in this facility", "Their Size", "Street Rate", "Survey Date"):
        assert bit in errs


# ── The overview row (routers/ops_rates) ─────────────────────────────────────

def test_the_overview_row_matches_the_mockup(db, fake):
    _mockup_market(db)
    v = _client().get(f"/facility-ops/rates?facility_id={FAC}").json()
    r = next(x for x in v["rows"] if x["name"] == "12' x 32' Parking")
    assert (r["marketLow"], r["marketHigh"], r["marketAvg"], r["competitors"]) == (11000, 15400, 12467, 3)
    assert r["variance"] == 11450 - 12467 and r["variancePct"] == round(-1017 / 12467, 4)
    assert r["suggested"] == 11950 and r["move"] == "raise"
    assert r["occupancy"] == round(92 / 114, 4) and r["avgRent"] == 12274
    assert [c["competitor"] for c in r["comps"]] and "StorQuest" not in [c["competitor"] for c in r["comps"]]
    assert v["compSet"]["closed"] == 1 and r["algorithmWebRate"] is None and r["webRate"] == 11450
    c = _client()
    v = c.put("/facility-ops/rates/draft", json={"facility_id": FAC, "unit_type": "12' x 32' Parking", "proposed": 119.5}).json()
    r = next(x for x in v["rows"] if x["name"] == "12' x 32' Parking")
    assert r["revDelta"] == 500 * 92                                     # (proposed - sell) x OCCUPIED: +$460
    assert db.query(models.OpsCmaSnapshot).filter(models.OpsCmaSnapshot.unit_type == "12' x 32' Parking").count() == 1


# ── Comp set, surveys, overrides, import ─────────────────────────────────────

def test_a_survey_saves_its_rates_matched_to_our_types(db, fake):
    _comp(db, "almond", "Almond Acres")
    db.commit()
    c = _client()
    body = {"facility_id": FAC, "competitor_id": "almond", "survey_date": "2026-10-15", "method": "phone",
            "surveyed_by": "JW", "special": "1st month $1", "admin_fee": 25, "insurance": "$12 / month, required",
            "rates": [{"their_size": "12 x 32", "kind": "parking", "access": "Gravel - Open - Drive-In", "street": 110},
                      {"their_size": "12 x 30", "kind": "parking", "street": 105, "online": 99}]}
    out = c.post("/facility-ops/cma/surveys", json=body)
    assert out.status_code == 201
    comp = next(x for x in out.json()["competitors"] if x["id"] == "almond")
    assert comp["lastSurvey"]["adminFee"] == 2500 and comp["lastSurvey"]["by"] == "JW" and comp["badge"] == "manual"
    near = next(x for x in comp["rates"] if x["theirSize"] == "12 x 30")
    assert near["matchedUnitType"] == "12' x 32' Parking" and near["note"].startswith("Nearest size")
    v = c.get(f"/facility-ops/rates?facility_id={FAC}").json()
    r = next(x for x in v["rows"] if x["name"] == "12' x 32' Parking")
    assert r["comps"][0]["adminFee"] == 2500 and r["promoCount"] == 1 and r["adminFeeLow"] == 2500
    assert c.post("/facility-ops/cma/surveys", json={**body, "survey_date": "2030-01-01"}).status_code == 422
    assert _client(2, "supervisor").post("/facility-ops/cma/surveys", json=body).status_code == 401
    ev = db.query(models.OpsCmaEvent).one()
    assert ev.kind == "manual" and "Almond Acres" in ev.text


def test_closing_a_competitor_takes_it_out_of_the_averages(db, fake):
    _mockup_market(db)
    c = _client()
    cs = c.post("/facility-ops/cma/competitors/sps/close", json={"closed": True, "note": "STORE now at this address"}).json()
    sps = next(x for x in cs["competitors"] if x["id"] == "sps")
    assert sps["closed"] and sps["badge"] == "closed" and cs["counts"]["closed"] == 2
    r = next(x for x in c.get(f"/facility-ops/rates?facility_id={FAC}").json()["rows"] if x["name"] == "12' x 32' Parking")
    assert (r["marketHigh"], r["competitors"]) == (11000, 2)
    c.post("/facility-ops/cma/competitors/sps/close", json={"closed": False})
    r = next(x for x in c.get(f"/facility-ops/rates?facility_id={FAC}").json()["rows"] if x["name"] == "12' x 32' Parking")
    assert r["competitors"] == 3


def test_an_override_locks_for_30_days(db, fake):
    _mockup_market(db)
    c = _client()
    cs = c.post("/facility-ops/cma/overrides", json={"competitor_id": "sps", "width": 12, "depth": 32, "parking": True,
                                                     "rate": 140, "reason": "Phone quote lower than site", "lock": True}).json()
    sps = next(x for x in cs["competitors"] if x["id"] == "sps")
    assert sps["lockedOverrides"] == 1
    _rate(db, "sps", 12, 32, 15900, day="2026-10-20", source="web")     # a newer website read
    db.commit()
    r = next(x for x in c.get(f"/facility-ops/rates?facility_id={FAC}").json()["rows"] if x["name"] == "12' x 32' Parking")
    assert next(x for x in r["comps"] if x["competitor"] == "Security Public Storage")["rate"] == 14000


def test_import_previews_then_saves_the_good_rows(db, fake):
    _comp(db, "tri", "Tri-City Boat & RV")
    db.commit()
    rows = [{"Competitor": "Tri-City Boat & RV", "Their Size": "12 x 32", "Kind": "Parking", "Street Rate": "110",
             "Survey Date": "10/15/2026", "Admin Fee": "20"},
            {"Competitor": "Ghost", "Their Size": "12 x 32", "Street Rate": "110"}]
    c = _client()
    pre = c.post("/facility-ops/cma/import", json={"facility_id": FAC, "rows": rows}).json()
    assert (pre["ok"], pre["errors"], pre["saved"]) == (1, 1, 0) and db.query(models.OpsCompetitorRate).count() == 0
    done = c.post("/facility-ops/cma/import", json={"facility_id": FAC, "rows": rows, "commit": True}).json()
    assert done["saved"] == 1
    r = db.query(models.OpsCompetitorRate).one()
    assert (r.rate_cents, r.matched_unit_type, r.source) == (11000, "", "manual")
    assert db.query(models.OpsCmaSurvey).one().admin_fee_cents == 2000


# ── Review & Push ────────────────────────────────────────────────────────────

def _propose(c, dollars=119.5, name="12' x 32' Parking", proposed_set=None):
    body = {"facility_id": FAC, "unit_type": name, "proposed": dollars}
    if proposed_set is not None:
        body["proposed_set"] = proposed_set
    assert c.put("/facility-ops/rates/draft", json=body).status_code == 200


def _seen(c):
    """The rates Review & Push shows right now, as the screen sends them back."""
    r = c.get("/facility-ops/cma/review", params={"facility_id": FAC}).json()
    return {x["unitType"]: {k: x[k] for k in ("nowWeb", "newWeb", "nowStandard", "newStandard")} for x in r["rates"]}


def _apply(c, mode="entered", role="ops_manager", rid="req-00000001", send="immediate", rates=("12' x 32' Parking",), **kw):
    if "seen" not in kw:
        kw["seen"] = _seen(c)
    return c.post("/facility-ops/cma/review/apply", json={"facility_id": FAC, "request_id": rid, "rates": list(rates),
                                                          "approver_role": role, "send": send, "mode": mode, **kw})


def _role(db, email, role):
    db.merge(models.NexusRole(email=email, role=role))
    db.commit()


def _get(db, cid):
    db.expire_all()
    return db.get(models.OpsCmaChange, cid)


def _decided(rv, cid):
    return next(x for x in rv["decided"] if x["id"] == cid)


def _post(c, cid, action):
    return c.post(f"/facility-ops/cma/changes/{cid}/{action}")


@pytest.fixture
def pushing(db, fake, monkeypatch):
    """Push to Cubby on, a key, PRODUCTION (writes_allowed_here), and the
    approvers' tiers in the roles table (a queued send re-reads them)."""
    _switch(db)
    monkeypatch.setenv(ops_cubby_push.WRITE_KEY_ENV, "k")
    monkeypatch.setattr(ops_cubby_push, "writes_allowed_here", lambda: True)
    fake.writes = True
    _role(db, "manager@greensglobal.com", "manager")
    _role(db, "administrator@greensglobal.com", "administrator")
    return fake


def _row(db, cid="ch-1", status="approved", **kw):
    """A rate change for 12' x 32' Parking straight into the table."""
    base = dict(id=cid, request_id=f"req-{cid}", facility_id=FAC, kind="rate", unit_type="12' x 32' Parking",
                pricing_group_id="pg_1232", old_web_cents=11450, new_web_cents=11950, old_standard_cents=11400,
                new_standard_cents=11900, effective_date="2026-11-01", status=status, approver_role="ops_manager",
                approved_by="manager@greensglobal.com", approved_at="2026-10-20T10:00:00+00:00", send_mode="effective")
    base.update(kw)
    db.add(models.OpsCmaChange(**base))
    db.commit()
    return cid


def test_review_lists_the_change_with_why_and_who_it_affects(db, fake):
    _mockup_market(db)
    c = _client()
    _propose(c)
    rv = c.get(f"/facility-ops/cma/review?facility_id={FAC}").json()
    item = rv["rates"][0]
    assert (item["nowWeb"], item["newWeb"], item["change"]) == (11450, 11950, "Rate Increase")
    assert item["why"] == "81% occupied, 8.2% below market avg ($124.67)"
    assert item["affects"] == "New move-ins - 21 vacant spaces" and item["effective"] == "2026-11-01"
    assert item["needsOwner"] is False and item["blocks"] == [] and rv["pushOn"] is False
    assert rv["roles"] == {"ops_manager": True, "owner": False} and rv["pushHere"] is False


def test_switch_off_ends_in_mark_entered_and_never_writes(db, fake):
    _mockup_market(db)
    c = _client()
    _propose(c)
    assert _apply(c, mode="push").status_code == 403                    # the switch is off
    out = _apply(c).json()
    assert out["results"][0]["status"] == "entered" and fake.writes_sent() == []
    push = db.query(models.OpsRatePush).one()
    assert (push.status, push.new_sell_cents, push.pushed_by) == ("entered", 11950, "manager@greensglobal.com")
    assert db.query(models.OpsRateDraft).count() == 0
    # Idempotent: the same click again answers the same, records nothing new.
    again = _apply(c).json()
    assert again["replayed"] is True and db.query(models.OpsCmaChange).count() == 1


def test_this_copy_never_pushes_outside_production(db, fake, monkeypatch):
    """Dev and a laptop read the same Cubby: whatever the switch says, a push
    from them is refused before any HTTP, and the queue sends nothing."""
    _mockup_market(db)
    _switch(db)
    monkeypatch.setenv(ops_cubby_push.WRITE_KEY_ENV, "k")
    fake.writes = True
    c = _client()
    _propose(c)
    rv = c.get(f"/facility-ops/cma/review?facility_id={FAC}").json()
    assert (rv["pushOn"], rv["pushHere"], rv["pushReady"]) == (True, False, False)
    r = _apply(c, mode="push")
    assert r.status_code == 403 and r.json()["detail"] == ops_cubby_push.NOT_HERE
    _row(db)
    assert cma_router.run_due(db, date(2026, 11, 1)) == 0
    assert _post(c, "ch-1", "retry").status_code == 403
    assert fake.writes_sent() == [] and _get(db, "ch-1").status == "approved"


def test_owner_needed_over_10_percent_and_blocked_twice_in_7_days(db, fake):
    _mockup_market(db)
    c = _client(4, "administrator")
    _propose(c, 140.5)                                                   # +22.7%
    out = _apply(c, rid="req-a0000001").json()
    assert out["results"][0]["status"] == "blocked" and "Owner" in out["results"][0]["detail"]
    assert _apply(c, role="owner", rid="req-a0000002").json()["results"][0]["status"] == "entered"
    _propose(c, 141.5)
    out = _apply(c, role="owner", rid="req-a0000003").json()
    assert out["results"][0]["status"] == "blocked" and "7 days" in out["results"][0]["detail"]
    assert _client(3, "manager").post("/facility-ops/cma/review/apply", json={
        "facility_id": FAC, "request_id": "req-a0000004", "rates": ["x"], "approver_role": "owner"}).status_code == 403


def test_push_reads_back_and_can_revert(db, pushing):
    _mockup_market(db)
    c = _client()
    _propose(c)
    res = _apply(c, mode="push").json()["results"][0]
    assert res["status"] == "pushed" and "read back" in res["detail"]
    assert (res["readbackWeb"], res["readbackStandard"]) == (11950, 11900)
    assert pushing.writes_sent() == [{"pricingGroups": [{"pricingGroupId": "pg_1232", "standardRate": 11900, "webRate": 11950}]}]
    assert db.query(models.OpsRatePush).one().status == "ok"
    rv = _post(c, res["id"], "revert").json()
    assert pushing.writes_sent()[-1] == {"pricingGroups": [{"pricingGroupId": "pg_1232", "standardRate": 11400, "webRate": 11450}]}
    first = _decided(rv, res["id"])
    assert first["status"] == "reverted" and first["revertedBy"] == "manager@greensglobal.com"
    assert any(x["revertOf"] == res["id"] and x["status"] == "pushed" for x in rv["decided"])
    assert _post(c, res["id"], "revert").status_code == 409                # once
    assert len(pushing.writes_sent()) == 2


def test_only_the_rates_that_change_are_sent(db, pushing):
    """Cubby changes only the rates in the body, and an explicit webRate may
    pin a strategy-priced group - so an unchanged rate is never sent."""
    _mockup_market(db)
    c = _client()
    _propose(c, 119.5, proposed_set=114)                                 # the Set rate stays $114.00
    res = _apply(c, mode="push").json()["results"][0]
    assert res["status"] == "pushed"
    assert pushing.writes_sent() == [{"pricingGroups": [{"pricingGroupId": "pg_1232", "webRate": 11950}]}]
    assert (pushing.group()["standardRate"], pushing.group()["webRate"]) == (11400, 11950)
    _propose(c, 113.5, name="8' x 10'", proposed_set=120)                # the Sell rate stays $113.50
    res = _apply(c, mode="push", rid="req-00000002", rates=["8' x 10'"]).json()["results"][0]
    assert res["status"] == "pushed"
    assert pushing.writes_sent()[-1] == {"pricingGroups": [{"pricingGroupId": "pg_810", "standardRate": 12000}]}
    assert pushing.group("pg_810")["webRate"] == 11350


def test_a_group_with_no_web_rate_gets_one_only_when_its_sell_must_differ(db, pushing):
    """A group with no web rate sells at its standard rate. Moving both
    together sends the standard rate alone (no web rate pinned on it); a
    Sell that must differ from the new Set sends both."""
    _mockup_market(db)
    pushing.group("pg_810")["webRate"] = None                           # sells at $119.00
    pushing.group("pg_1232")["webRate"] = None                          # sells at $114.00
    c = _client()
    _propose(c, 121, name="8' x 10'")                                    # Set follows: $121.00
    res = _apply(c, mode="push", rates=["8' x 10'"]).json()["results"][0]
    assert res["status"] == "pushed", res
    assert pushing.writes_sent() == [{"pricingGroups": [{"pricingGroupId": "pg_810", "standardRate": 12100}]}]
    assert pushing.group("pg_810")["webRate"] is None
    _propose(c, 119, proposed_set=125)
    res = _apply(c, mode="push", rid="req-00000002").json()["results"][0]
    assert res["status"] == "pushed", res
    assert pushing.writes_sent()[-1] == {"pricingGroups": [{"pricingGroupId": "pg_1232", "standardRate": 12500, "webRate": 11900}]}


def test_a_change_whose_cubby_rate_moved_since_approval_is_held_not_sent(db, pushing):
    _mockup_market(db)
    c = _client()
    _propose(c)
    res = _apply(c, mode="push", send="effective", effective_date="2026-11-01").json()["results"][0]
    assert res["status"] == "approved" and "11/01/2026" in res["detail"]
    pushing.group()["webRate"] = 11500                                  # someone changed it in Cubby
    assert cma_router.run_due(db, date(2026, 11, 1)) == 1
    ch = _get(db, res["id"])
    assert ch.status == "held" and pushing.writes_sent() == []
    assert ("Cubby's rate changed since this was approved (web $115.00, standard $114.00 now, "
            "web $114.50, standard $114.00 when approved)") in ch.cubby_detail
    assert db.query(models.OpsRatePush).count() == 0                     # nothing was sent, nothing logged as sent
    assert cma_router.run_due(db, date(2026, 11, 2)) == 0                # the queue never sends a held change
    _propose(c, 120.5)
    item = c.get(f"/facility-ops/cma/review?facility_id={FAC}").json()["rates"][0]
    assert "still open (it is held for review)" in item["blocks"][0]
    pushing.group()["webRate"] = 11450                                  # put back in Cubby: Push Again reads, then sends
    rv = _post(c, res["id"], "retry").json()
    assert _decided(rv, res["id"])["status"] == "pushed" and len(pushing.writes_sent()) == 1


def test_a_push_that_does_not_read_back_is_a_mismatch_then_checked(db, pushing):
    _mockup_market(db)
    pushing.ignore = True                                               # Cubby says OK and changes nothing
    c = _client()
    _propose(c)
    res = _apply(c, mode="push").json()["results"][0]
    assert res["status"] == "mismatch" and "reads back web $114.50, standard $114.00" in res["detail"]
    assert db.query(models.OpsRatePush).one().status == "mismatch"
    rv = _post(c, res["id"], "check").json()                             # still the old rates: it did not land
    x = _decided(rv, res["id"])
    assert x["status"] == "failed" and "did not land" in x["detail"] and len(pushing.writes_sent()) == 1
    pushing.ignore = False
    rv = _post(c, res["id"], "retry").json()
    assert _decided(rv, res["id"])["status"] == "pushed" and len(pushing.writes_sent()) == 2


def test_a_third_rate_in_cubby_stays_a_mismatch_and_is_never_resent(db, pushing):
    _mockup_market(db)

    def reprice(f):                                                     # Cubby's own pricing moved it on
        f.group()["webRate"] = 12500
    pushing.after_write = reprice
    c = _client()
    _propose(c)
    res = _apply(c, mode="push").json()["results"][0]
    assert res["status"] == "mismatch" and res["readbackWeb"] == 12500
    pushing.after_write = None
    rv = _post(c, res["id"], "check").json()
    x = _decided(rv, res["id"])
    assert x["status"] == "mismatch" and "Cubby shows web $125.00, standard $119.00" in x["detail"]
    rv = _post(c, res["id"], "retry").json()
    assert _decided(rv, res["id"])["status"] == "mismatch" and len(pushing.writes_sent()) == 1
    rv = _post(c, res["id"], "withdraw").json()                          # a person settles it
    assert _decided(rv, res["id"])["status"] == "withdrawn"


def test_a_timeout_is_unknown_and_is_never_sent_twice(db, pushing):
    _mockup_market(db)
    pushing.timeout, pushing.land = True, True                          # it landed, the answer never came
    c = _client()
    _propose(c)
    res = _apply(c, mode="push").json()["results"][0]
    assert res["status"] == "unknown" and "may have landed" in res["detail"] and len(pushing.writes_sent()) == 1
    for action in ("entered", "withdraw"):                               # read it before anything else
        r = _post(c, res["id"], action)
        assert r.status_code == 409 and "Check Again" in r.json()["detail"]
    assert cma_router.run_due(db, date(2026, 12, 1)) == 0                # the queue never touches it
    pushing.timeout = False
    r = _post(c, res["id"], "retry")                                     # never from Push Again, whatever Cubby shows
    assert r.status_code == 409 and "Check Again" in r.json()["detail"]
    rv = _post(c, res["id"], "check").json()                             # a read: ours is there
    x = _decided(rv, res["id"])
    assert x["status"] == "pushed" and "confirmed by a later read" in x["detail"] and len(pushing.writes_sent()) == 1
    assert sorted(p.status for p in db.query(models.OpsRatePush).all()) == ["ok", "unknown"]


def test_a_timeout_that_did_not_land_is_checked_then_pushed_again(db, pushing):
    _mockup_market(db)
    pushing.timeout = True
    c = _client()
    _propose(c)
    res = _apply(c, mode="push").json()["results"][0]
    assert res["status"] == "unknown"
    pushing.timeout = False
    x = _decided(_post(c, res["id"], "check").json(), res["id"])         # seconds later: Cubby may still be finishing it
    assert x["status"] == "unknown" and "may still be finishing" in x["detail"]
    assert _post(c, res["id"], "retry").status_code == 409 and _post(c, res["id"], "withdraw").status_code == 409
    row = _get(db, res["id"])
    row.done_at = (datetime.now(timezone.utc) - timedelta(minutes=31)).isoformat()
    db.commit()
    rv = _post(c, res["id"], "check").json()
    assert _decided(rv, res["id"])["status"] == "failed" and len(pushing.writes_sent()) == 1
    rv = _post(c, res["id"], "retry").json()
    assert _decided(rv, res["id"])["status"] == "pushed" and len(pushing.writes_sent()) == 2


def test_a_5xx_is_unknown_and_a_4xx_is_failed(db, pushing):
    _mockup_market(db)
    c = _client()
    pushing.write_status = 502
    _propose(c)
    assert _apply(c, mode="push").json()["results"][0]["status"] == "unknown"
    pushing.write_status = 400
    _propose(c, 119.5, name="8' x 10'")
    res = _apply(c, mode="push", rid="req-00000002", rates=["8' x 10'"]).json()["results"][0]
    assert res["status"] == "failed" and "Cubby refused the change: Access Denied" in res["detail"]


def test_no_read_back_is_unknown_until_checked(db, pushing):
    _mockup_market(db)

    def stop_answering(f):
        f.read_status = 503
    pushing.after_write = stop_answering
    c = _client()
    _propose(c)
    res = _apply(c, mode="push").json()["results"][0]
    assert res["status"] == "unknown" and "could not be read back" in res["detail"]
    pushing.after_write, pushing.read_status = None, 200
    rv = _post(c, res["id"], "check").json()
    assert _decided(rv, res["id"])["status"] == "pushed" and len(pushing.writes_sent()) == 1


def test_check_again_is_a_read_for_managers_and_above(db, pushing):
    _mockup_market(db)
    pushing.timeout, pushing.land = True, True
    c = _client()
    _propose(c)
    res = _apply(c, mode="push").json()["results"][0]
    pushing.timeout = False
    r = _client(2, "supervisor").post(f"/facility-ops/cma/changes/{res['id']}/check")
    assert r.status_code == 403 and "Manager" in r.json()["detail"]
    pushing.read_status = 503                                           # Cubby down: nothing changes, said plainly
    r = _post(c, res["id"], "check")
    assert r.status_code == 424 and "could not be read" in r.json()["detail"] and _get(db, res["id"]).status == "unknown"
    pushing.read_status = 200
    _switch(db, False)                                                  # a read needs no switch
    rv = _post(c, res["id"], "check").json()
    assert _decided(rv, res["id"])["status"] == "pushed" and len(pushing.writes_sent()) == 1
    assert _post(c, res["id"], "check").status_code == 409              # confirmed: nothing to check


def test_a_send_under_way_is_never_sent_again(db, pushing):
    _mockup_market(db)
    now = datetime.now(timezone.utc).isoformat()
    _row(db, status="unknown", cubby_detail=cma_router.SENDING, done_at=now, done_by="manager@greensglobal.com")
    c = _client()
    for action, words in (("retry", "Check Again"), ("check", "under way")):
        r = _post(c, "ch-1", action)
        assert r.status_code == 409 and words in r.json()["detail"]
    db.query(models.OpsCmaChange).update({"done_at": "2026-12-01T00:00:00+00:00"})   # long gone: read it
    db.commit()
    rv = _post(c, "ch-1", "check").json()
    assert _decided(rv, "ch-1")["status"] == "failed" and pushing.writes_sent() == []


def test_one_open_change_per_pricing_group(db, pushing):
    _mockup_market(db)
    c = _client()
    _propose(c)
    first = _apply(c, mode="push", send="effective", effective_date="2026-11-01").json()["results"][0]
    assert first["status"] == "approved"
    _propose(c, 120.5)
    item = c.get(f"/facility-ops/cma/review?facility_id={FAC}").json()["rates"][0]
    assert item["blocks"][0].startswith("An approved change for this pricing group is still open (queued for 11/01/2026)")
    for mode, rid in (("push", "req-00000002"), ("entered", "req-00000003")):
        res = _apply(c, mode=mode, rid=rid).json()["results"][0]
        assert res["status"] == "blocked" and "still open" in res["detail"]
    assert db.query(models.OpsRateDraft).count() == 1                    # the proposal waits
    rv = _post(c, first["id"], "withdraw").json()
    assert _decided(rv, first["id"])["status"] == "withdrawn"
    assert cma_router.run_due(db, date(2026, 11, 1)) == 0                # a withdrawn change never goes
    res = _apply(c, mode="push", rid="req-00000004").json()["results"][0]
    assert res["status"] == "pushed" and pushing.writes_sent()[-1]["pricingGroups"][0]["webRate"] == 12050
    assert len(pushing.writes_sent()) == 1


def test_revert_is_refused_while_another_change_is_open(db, pushing):
    _mockup_market(db)
    c = _client()
    _propose(c)
    res = _apply(c, mode="push").json()["results"][0]
    _row(db, "ch-open", old_web_cents=11950, new_web_cents=12050, old_standard_cents=11900, new_standard_cents=12000)
    r = _post(c, res["id"], "revert")
    assert r.status_code == 409 and "still open" in r.json()["detail"] and len(pushing.writes_sent()) == 1


def test_a_future_effective_date_queues_until_the_day(db, pushing):
    _mockup_market(db)
    c = _client()
    _propose(c)
    res = _apply(c, mode="push", send="effective", effective_date="2026-11-01").json()["results"][0]
    assert res["status"] == "approved" and "11/01/2026" in res["detail"] and pushing.writes_sent() == []
    assert cma_router.run_due(db, date(2026, 10, 31)) == 0
    _switch(db, False)                                                  # switched off before the day: nothing goes
    assert cma_router.run_due(db, date(2026, 11, 1)) == 0 and pushing.writes_sent() == []
    _switch(db, True)
    assert cma_router.run_due(db, date(2026, 11, 1)) == 1
    ch = _get(db, res["id"])
    assert ch.status == "pushed" and ch.done_by == "manager@greensglobal.com"   # sent as its approver
    assert cma_router.run_due(db, date(2026, 11, 2)) == 0 and len(pushing.writes_sent()) == 1


def test_queued_changes_go_out_oldest_effective_date_first(db, pushing):
    _mockup_market(db)
    c = _client()
    _propose(c)
    _propose(c, 119.5, name="8' x 10'")
    _apply(c, mode="push", send="effective", effective_date="2026-11-03")
    _apply(c, mode="push", send="effective", effective_date="2026-11-01", rid="req-00000002", rates=["8' x 10'"])
    assert cma_router.run_due(db, date(2026, 11, 5)) == 2
    assert [w["pricingGroups"][0]["pricingGroupId"] for w in pushing.writes_sent()] == ["pg_810", "pg_1232"]


def test_queued_changes_wait_for_the_facility_day_not_the_utc_day(db, pushing):
    _mockup_market(db)
    db.add(models.CubbyFacility(facility_id=FAC, name="Fairfield", time_zone="America/Los_Angeles", data={}))
    db.commit()
    _row(db)
    utc = timezone.utc
    assert cma_router.run_due(db, now=datetime(2026, 11, 1, 5, 0, tzinfo=utc)) == 0    # 10:00 PM 10/31 in California
    assert pushing.writes_sent() == []
    assert cma_router.run_due(db, now=datetime(2026, 11, 1, 8, 0, tzinfo=utc)) == 1    # 1:00 AM 11/01 in California
    assert _get(db, "ch-1").status == "pushed"
    db.add(models.CubbyFacility(facility_id="fac_india", name="X", time_zone="Asia/Kolkata", data={}))
    db.add(models.CubbyFacility(facility_id="fac_odd", name="Y", time_zone="Not/AZone", data={}))
    db.commit()
    at = datetime(2026, 10, 31, 20, 0, tzinfo=utc)
    assert cma_router._facility_day(db, "fac_india", at) == "2026-11-01"
    assert cma_router._facility_day(db, "fac_odd", at) == "2026-10-31"                 # unknown zone: California
    assert cma_router._facility_day(db, "fac_none", at) == "2026-10-31"                # no row: California


def test_a_queued_change_is_held_when_its_approver_may_no_longer_push(db, pushing):
    _mockup_market(db)
    _row(db, "ch-1")
    _row(db, "ch-2", unit_type="8' x 10'", pricing_group_id="pg_810", old_web_cents=11350, new_web_cents=11950,
         old_standard_cents=11900, new_standard_cents=12500, approved_by="administrator@greensglobal.com")
    _role(db, "manager@greensglobal.com", "supervisor")                 # demoted since approving
    db.add(models.NexusEmployee(id="e1", first_name="Ada", work_email="Administrator@greensglobal.com", status="offboarded"))
    db.commit()
    assert cma_router.run_due(db, date(2026, 11, 1)) == 2
    a, b = _get(db, "ch-1"), _get(db, "ch-2")
    assert a.status == "held" and "no longer a Manager or above" in a.cubby_detail
    assert b.status == "held" and "has since left" in b.cubby_detail
    assert pushing.writes_sent() == []


def test_a_change_settled_after_the_scan_is_not_sent(db, pushing):
    """A row read before another session settled it must not be sent: every
    send re-locks and re-reads it (populate_existing)."""
    _mockup_market(db)
    _row(db)
    stale = db.get(models.OpsCmaChange, "ch-1")
    assert stale.status == "approved"
    other = database.SessionLocal()
    other.query(models.OpsCmaChange).filter(models.OpsCmaChange.id == "ch-1").update({"status": "withdrawn"})
    other.commit()
    other.close()
    assert cma_router._send(db, "ch-1", "", {}, ("approved",)) == "withdrawn"
    assert pushing.writes_sent() == [] and cma_router.run_due(db, date(2026, 11, 1)) == 0


def test_each_change_is_committed_on_its_own(db, pushing, monkeypatch):
    _mockup_market(db)
    c = _client()
    _propose(c)
    _propose(c, 119.5, name="8' x 10'")

    def refuse_next(f):                                                 # Cubby takes the first, refuses the second
        f.write_status = 400
    pushing.after_write = refuse_next
    out = _apply(c, mode="push", rates=["12' x 32' Parking", "8' x 10'"]).json()
    assert [r["status"] for r in out["results"]] == ["pushed", "failed"]
    # A crash mid-way keeps what already landed: the first change stays recorded as pushed.
    pushing.after_write, pushing.write_status = None, 200
    db.query(models.OpsCmaChange).delete()
    db.query(models.OpsRatePush).delete()
    db.commit()
    pushing.groups = _groups()
    ops_rate_mgmt.forget(FAC)
    _propose(c)
    _propose(c, 119.5, name="8' x 10'")
    real, calls = cma_router._send, []

    def crash_second(*a, **kw):
        calls.append(a[1])
        if len(calls) == 2:
            raise RuntimeError("worker died")
        return real(*a, **kw)
    monkeypatch.setattr(cma_router, "_send", crash_second)
    with pytest.raises(RuntimeError):
        _apply(c, mode="push", rid="req-00000009", rates=["12' x 32' Parking", "8' x 10'"])
    db.expire_all()
    got = {x.unit_type: x.status for x in db.query(models.OpsCmaChange).all()}
    assert got == {"12' x 32' Parking": "pushed", "8' x 10'": "approved"}


def test_cubby_unreadable_before_sending_sends_nothing(db, pushing):
    _mockup_market(db)

    c = _client()
    _propose(c)
    base = pushing.reads

    def fail_second_read(f, n):                                         # the approval's read works, the send's does not
        f.read_status = 503 if n >= base + 2 else 200
    pushing.on_read = fail_second_read
    res = _apply(c, mode="push").json()["results"][0]
    assert res["status"] == "approved" and "could not be read before sending, so nothing was sent" in res["detail"]
    assert pushing.writes_sent() == [] and res["doneAt"] == ""
    pushing.on_read, pushing.read_status = None, 200
    rv = _post(c, res["id"], "retry").json()                             # Push Now once Cubby answers
    assert _decided(rv, res["id"])["status"] == "pushed" and len(pushing.writes_sent()) == 1


def test_switched_off_between_the_read_and_the_send_sends_nothing(db, pushing):
    _mockup_market(db)

    c = _client()
    _propose(c)
    base = pushing.reads

    def switch_off(f, n):                                               # after the send's own read, before the write
        if n == base + 2:
            other = database.SessionLocal()
            ops_cubby_push.save(other, False, {"email": "admin@greensglobal.com"})
            other.close()
    pushing.on_read = switch_off
    res = _apply(c, mode="push").json()["results"][0]
    assert res["status"] == "approved" and "turned off" in res["detail"] and pushing.writes_sent() == []


def test_a_rate_of_zero_or_less_is_never_sent(db, pushing):
    _mockup_market(db)
    _row(db, new_standard_cents=0, send_mode="immediate")
    rv = _post(_client(), "ch-1", "retry").json()
    x = _decided(rv, "ch-1")
    assert x["status"] == "held" and "$0 or less" in x["detail"] and pushing.writes_sent() == []


def test_check_again_never_overwrites_a_send_that_claimed_the_change(db, pushing, monkeypatch):
    """Check Again reads Cubby with no lock held. If a push claims the change
    meanwhile (another tab's Push Again), the check's older read changes
    nothing - the push writes its own result."""
    _mockup_market(db)
    _row(db, status="mismatch", cubby_detail="Cubby shows something else", done_at="2026-12-01T00:00:00+00:00")
    orig = ops_cubby_push.read_groups
    claimed = {}

    def read_then_claim(fid):
        out = orig(fid)                                                 # Cubby still holds the OLD rates
        s = database.SessionLocal()                                     # a push claims the row now
        r = s.get(models.OpsCmaChange, "ch-1")
        claimed["stamp"] = cma_router._now()
        r.status, r.cubby_detail, r.done_at = "unknown", cma_router.SENDING, claimed["stamp"]
        s.commit()
        s.close()
        return out
    monkeypatch.setattr(ops_cubby_push, "read_groups", read_then_claim)
    assert _post(_client(), "ch-1", "check").status_code == 200
    row = _get(db, "ch-1")
    assert (row.status, row.cubby_detail, row.done_at) == ("unknown", cma_router.SENDING, claimed["stamp"])
    assert db.query(models.OpsRatePush).count() == 0


def test_check_again_changes_nothing_when_the_change_moved_while_cubby_was_read(db, pushing, monkeypatch):
    _mockup_market(db)
    _row(db, status="unknown", cubby_detail="Cubby did not answer", done_at="2026-12-01T00:00:00+00:00")
    orig = ops_cubby_push.read_groups

    def read_then_settle(fid):                                          # someone else's Check Again landed first
        out = orig(fid)
        s = database.SessionLocal()
        r = s.get(models.OpsCmaChange, "ch-1")
        r.status, r.cubby_detail, r.done_at = "mismatch", "Checked by someone else", "2026-12-02T00:00:00+00:00"
        s.commit()
        s.close()
        return out
    monkeypatch.setattr(ops_cubby_push, "read_groups", read_then_settle)
    _post(_client(), "ch-1", "check")
    row = _get(db, "ch-1")
    assert (row.status, row.cubby_detail) == ("mismatch", "Checked by someone else")


def test_a_revert_entered_by_hand_reverts_its_change(db, pushing):
    _mockup_market(db)
    c = _client()
    _propose(c)
    res = _apply(c, mode="push").json()["results"][0]
    pushing.read_status = 503                                           # the revert's read fails: it stays approved
    rv = _post(c, res["id"], "revert").json()
    rev = next(x for x in rv["decided"] if x["revertOf"] == res["id"])
    assert rev["status"] == "approved" and "nothing was sent" in rev["detail"]
    pushing.read_status = 200
    rv = _post(c, rev["id"], "entered").json()                          # staff typed the old rates in Cubby
    assert _decided(rv, rev["id"])["status"] == "entered"
    first = _decided(rv, res["id"])
    assert first["status"] == "reverted" and first["revertedBy"] == "manager@greensglobal.com" and first["revertedAt"]
    assert _post(c, res["id"], "revert").status_code == 409             # no second revert offered
    assert len(pushing.writes_sent()) == 1


def test_a_revert_over_a_later_cubby_change_is_held(db, pushing):
    _mockup_market(db)
    c = _client()
    _propose(c)
    res = _apply(c, mode="push").json()["results"][0]
    pushing.group()["webRate"] = 12550                                  # someone changed it in Cubby later
    rv = _post(c, res["id"], "revert").json()
    rev = next(x for x in rv["decided"] if x["revertOf"] == res["id"])
    assert rev["status"] == "held" and "changed since this was approved" in rev["detail"]
    assert len(pushing.writes_sent()) == 1 and _decided(rv, res["id"])["status"] == "pushed"


def test_a_revert_of_a_group_with_no_web_rate_waits_until_its_web_rate_is_cleared(db, pushing):
    """Before the change the group had no web rate (it sold at its Set rate)
    and the push set one. Cubby's API cannot remove a web rate, and sending
    the Set rate alone would leave Cubby at the OLD Set and the NEW Sell -
    neither rates, with customers on the new price. So the revert sends
    nothing until a person clears the web rate in Cubby, then Push Again
    sends the Set rate only and reads it back."""
    _mockup_market(db)
    pushing.group()["webRate"] = None                                   # sells at $114.00
    c = _client()
    _propose(c, 119.5, proposed_set=120)                                # Sell $119.50, Set $120.00: web rate set
    res = _apply(c, mode="push").json()["results"][0]
    assert res["status"] == "pushed" and (pushing.group()["standardRate"], pushing.group()["webRate"]) == (12000, 11950)
    rv = _post(c, res["id"], "revert").json()
    rev = next(x for x in rv["decided"] if x["revertOf"] == res["id"])
    assert rev["status"] == "held" and len(pushing.writes_sent()) == 1          # nothing partial went out
    assert rev["detail"] == ("Cubby still has the web rate Nexus set ($119.50). Clear the web rate for 12' x 32' "
                             "Parking in Cubby, then press Push Again - Nexus will send the Set rate only.")
    assert (pushing.group()["standardRate"], pushing.group()["webRate"]) == (12000, 11950)
    assert _decided(rv, res["id"])["status"] == "pushed"                # not reverted: nothing changed back
    rv = _post(c, rev["id"], "retry").json()                             # pressed again too soon: still held
    assert _decided(rv, rev["id"])["status"] == "held" and len(pushing.writes_sent()) == 1
    pushing.group()["webRate"] = None                                   # staff cleared it in Cubby
    rv = _post(c, rev["id"], "retry").json()
    assert pushing.writes_sent()[-1] == {"pricingGroups": [{"pricingGroupId": "pg_1232", "standardRate": 11400}]}
    x = _decided(rv, rev["id"])
    assert x["status"] == "pushed" and (x["readbackWeb"], x["readbackStandard"]) == (11400, 11400)
    assert _decided(rv, res["id"])["status"] == "reverted"
    assert (pushing.group()["standardRate"], pushing.group()["webRate"]) == (11400, None)
    assert len(pushing.writes_sent()) == 2


def test_a_no_web_rate_revert_whose_set_rate_moved_in_cubby_is_held(db, pushing):
    _mockup_market(db)
    pushing.group()["webRate"] = None
    c = _client()
    _propose(c, 119.5, proposed_set=120)
    res = _apply(c, mode="push").json()["results"][0]
    pushing.group()["webRate"], pushing.group()["standardRate"] = None, 12300     # cleared, and the Set moved
    rv = _post(c, res["id"], "revert").json()
    rev = next(x for x in rv["decided"] if x["revertOf"] == res["id"])
    assert rev["status"] == "held" and "Set rate changed since this was approved" in rev["detail"]
    assert len(pushing.writes_sent()) == 1


def test_a_revert_where_only_a_new_web_rate_would_change_back_is_held(db, pushing):
    _mockup_market(db)
    pushing.group()["webRate"] = None
    c = _client()
    _propose(c, 119.5, proposed_set=114)                                # only the Sell moves: a web rate is set
    res = _apply(c, mode="push").json()["results"][0]
    assert pushing.writes_sent() == [{"pricingGroups": [{"pricingGroupId": "pg_1232", "webRate": 11950}]}]
    rv = _post(c, res["id"], "revert").json()
    rev = next(x for x in rv["decided"] if x["revertOf"] == res["id"])
    assert rev["status"] == "held" and len(pushing.writes_sent()) == 1
    assert "Clear the web rate for 12' x 32' Parking in Cubby, then mark it Entered in Cubby" in rev["detail"]
    pushing.group()["webRate"] = None                                   # cleared: Cubby is back as it was
    rv = _post(c, rev["id"], "entered").json()
    assert _decided(rv, res["id"])["status"] == "reverted" and len(pushing.writes_sent()) == 1


def test_revert_is_refused_under_act_as_with_the_switch_on_or_off(db, pushing):
    _mockup_market(db)
    c = _client()
    _propose(c)
    res = _apply(c, mode="push").json()["results"][0]
    app = FastAPI()
    app.include_router(cma_router.router)
    app.dependency_overrides[get_current_user] = lambda: {"email": "manager@greensglobal.com", "role": "manager",
                                                          "level": 3, "acting_as": "someone@greensglobal.com"}
    acting = TestClient(app)
    for on in (True, False):
        _switch(db, on)
        r = acting.post(f"/facility-ops/cma/changes/{res['id']}/revert")
        assert r.status_code == 403 and "acting as someone" in r.json()["detail"]
    row = _get(db, res["id"])
    assert row.status == "pushed" and not row.reverted_at
    assert db.query(models.OpsCmaChange).count() == 1 and db.query(models.OpsRateDraft).count() == 0
    assert len(pushing.writes_sent()) == 1


def test_apply_and_revert_take_the_facility_lock_before_the_open_change_check(db, pushing, monkeypatch):
    """Two approvals racing (apply in one tab, revert in another) must not both
    see the pricing group free: each takes the facility's lock row first, so
    the second waits for the first to commit and then sees its change."""
    _mockup_market(db)
    calls = []
    lock, open_ = cma_router._lock_facility, cma_router._open_change
    monkeypatch.setattr(cma_router, "_lock_facility", lambda *a: (calls.append("lock"), lock(*a))[1])
    monkeypatch.setattr(cma_router, "_open_change", lambda *a, **k: (calls.append("check"), open_(*a, **k))[1])
    c = _client()
    _propose(c)
    seen = _seen(c)
    calls.clear()
    res = _apply(c, mode="push", seen=seen).json()["results"][0]
    assert calls and calls[0] == "lock" and calls.index("lock") < calls.index("check")
    calls.clear()
    _post(c, res["id"], "revert")
    assert calls[:2] == ["lock", "check"]
    row = db.get(models.NexusSetting, cma_router.FACILITY_LOCK + FAC)
    assert row is not None and row.updated_by == "manager@greensglobal.com"


def test_an_immediate_change_cubby_could_not_be_read_for_waits_for_a_person(db, pushing):
    """Push Now that could not read Cubby stays Approved and on screen with
    Push Now: the hourly queue never sends an Immediately change by itself,
    hours after the person was told nothing was sent."""
    _mockup_market(db)
    c = _client()
    _propose(c)
    base = pushing.reads
    pushing.on_read = lambda f, n: setattr(f, "read_status", 503 if n >= base + 2 else 200)
    res = _apply(c, mode="push").json()["results"][0]
    assert res["status"] == "approved" and "nothing was sent" in res["detail"]
    pushing.on_read, pushing.read_status = None, 200
    assert cma_router.run_due(db, date(2026, 12, 1)) == 0 and pushing.writes_sent() == []
    rv = c.get(f"/facility-ops/cma/review?facility_id={FAC}").json()
    assert _decided(rv, res["id"])["status"] == "approved"


def _unsent(db):
    db.expire_all()
    return db.query(models.NexusNotification).filter(models.NexusNotification.type == cma_router.UNSENT_BELL).all()


def test_an_immediate_change_not_sent_bells_whoever_pressed_it_once_until_it_is_pushed(db, pushing):
    """Neil, 12/09/2026: Push Now that could not read Cubby waits for a
    person, and it "cannot fail" - so it is never forgotten: ONE bell for the
    facility to the person who pressed it, rewritten in place, closed once
    nothing is waiting; the rows stay on screen as Approved."""
    _mockup_market(db)
    db.add(models.CubbyFacility(facility_id=FAC, name="Greens Storage Fairfield", time_zone="America/Los_Angeles", data={}))
    db.commit()
    c = _client()
    _propose(c)
    _propose(c, 119.5, name="8' x 10'")
    base = pushing.reads
    pushing.on_read = lambda f, n: setattr(f, "read_status", 503 if n >= base + 2 else 200)
    out = _apply(c, mode="push", rates=["12' x 32' Parking", "8' x 10'"]).json()
    for r in out["results"]:                                            # the answer says it plainly
        assert r["status"] == "approved"
        assert r["detail"].startswith("Cubby could not be read before sending, so nothing was sent (")
        assert r["detail"].endswith("It is still Approved - press Push Now when Cubby answers.")
    assert pushing.writes_sent() == []
    bells = _unsent(db)
    assert len(bells) == 1 and bells[0].recipient == "manager@greensglobal.com" and not bells[0].actioned
    assert bells[0].body == ("Not sent to Cubby: Cubby could not be read. Press Push Now on 12' x 32' Parking "
                             "and 8' x 10' when Cubby answers.")
    assert json.loads(bells[0].action) == {"view": "operations", "sub": "market-review", "facility": FAC}
    assert {x["unitType"] for x in out["review"]["decided"] if x["status"] == "approved"} == {"12' x 32' Parking", "8' x 10'"}
    pushing.on_read, pushing.read_status = None, 200
    first = next(r for r in out["results"] if r["unitType"] == "12' x 32' Parking")
    _post(c, first["id"], "retry")                                       # Push Now once Cubby answers
    bells = _unsent(db)
    assert len(bells) == 1 and bells[0].body == ("Not sent to Cubby: Cubby could not be read. Press Push Now on "
                                                 "8' x 10' when Cubby answers.") and not bells[0].actioned
    second = next(r for r in out["results"] if r["unitType"] == "8' x 10'")
    _post(c, second["id"], "withdraw")
    assert all(b.actioned for b in _unsent(db)) and len(_unsent(db)) == 1   # nothing waits: the bell closes


def test_the_queue_never_sends_an_immediate_change(db, pushing):
    """Neil, 12/09/2026: an Immediately change that did not go out waits for
    a person - the hourly queue never sends it, however old its date."""
    _mockup_market(db)
    _row(db, send_mode="immediate", effective_date="2026-10-01",
         cubby_detail=cma_router.UNREAD_WORDS + " (Unavailable). It is still Approved - press Push Now when Cubby answers.")
    for day in (date(2026, 11, 1), date(2026, 12, 1)):
        assert cma_router.run_due(db, day) == 0
    assert pushing.writes_sent() == [] and _get(db, "ch-1").status == "approved"


def test_push_now_after_an_unread_cubby_still_compares_first(db, pushing):
    _mockup_market(db)
    c = _client()
    _propose(c)
    base = pushing.reads
    pushing.on_read = lambda f, n: setattr(f, "read_status", 503 if n >= base + 2 else 200)
    res = _apply(c, mode="push").json()["results"][0]
    pushing.on_read, pushing.read_status = None, 200
    pushing.group()["webRate"] = 11600                                  # Cubby's rate moved meanwhile
    rv = _post(c, res["id"], "retry").json()
    x = _decided(rv, res["id"])
    assert x["status"] == "held" and "changed since this was approved" in x["detail"] and pushing.writes_sent() == []
    assert all(b.actioned for b in _unsent(db))                         # no longer waiting for Push Now


def test_push_now_by_hand_that_cannot_read_cubby_says_nothing_was_sent(db, pushing):
    _mockup_market(db)
    _row(db, send_mode="immediate", effective_date="2026-10-20", approved_by="manager@greensglobal.com")
    pushing.read_status = 503
    r = _client(4, "administrator").post("/facility-ops/cma/changes/ch-1/retry")
    assert r.status_code == 200
    x = _decided(r.json(), "ch-1")
    assert x["status"] == "approved" and x["doneAt"] == ""
    assert x["detail"].startswith("Cubby could not be read before sending, so nothing was sent (")
    assert "It is still Approved - press Push Now when Cubby answers." in x["detail"]
    assert pushing.writes_sent() == []
    assert [b.recipient for b in _unsent(db)] == ["administrator@greensglobal.com"]   # who pressed it


def test_every_open_change_stays_on_screen_however_old(db, pushing):
    _mockup_market(db)
    _row(db, "ch-old", status="held", approved_at="2026-08-01T00:00:00+00:00")
    for i in range(60):
        db.add(models.OpsCmaChange(id=f"rj-{i}", facility_id=FAC, kind="rate", unit_type="8' x 10'", status="rejected",
                                   approved_at=f"2026-10-{(i % 28) + 1:02d}T00:00:00+00:00"))
    db.commit()
    c = _client()
    _propose(c)
    rv = c.get(f"/facility-ops/cma/review?facility_id={FAC}").json()
    assert _decided(rv, "ch-old")["status"] == "held"                   # its Withdraw / Push Again is reachable
    assert len(rv["decided"]) == 61 and rv["decided"][-1]["id"] == "ch-old"
    assert "still open" in rv["rates"][0]["blocks"][0]


def test_the_send_window_outlasts_three_cubby_calls():
    """A claim is a send under way for longer than the read, the write and
    the read back can take together (60 s timeouts each)."""
    assert cma_router.SEND_WINDOW_S >= 3 * 60 * 2
    five_min = (datetime.now(timezone.utc).timestamp() - 300)
    assert cma_router._age_s(datetime.fromtimestamp(five_min, timezone.utc).isoformat()) < cma_router.SEND_WINDOW_S


def test_a_claim_five_minutes_old_is_still_a_send_under_way(db, pushing):
    _mockup_market(db)
    then = datetime.fromtimestamp(datetime.now(timezone.utc).timestamp() - 300, timezone.utc).isoformat()
    _row(db, status="unknown", cubby_detail=cma_router.SENDING, done_at=then)
    for action in ("retry", "check"):
        assert _post(_client(), "ch-1", action).status_code == 409
    assert pushing.writes_sent() == []


def test_the_queue_and_push_again_log_the_vacant_spaces_from_the_approval(db, pushing):
    _mockup_market(db)
    c = _client()
    _propose(c)
    res = _apply(c, mode="push", send="effective", effective_date="2026-11-01").json()["results"][0]
    assert "21 vacant" in _get(db, res["id"]).affects
    assert cma_router.run_due(db, date(2026, 11, 1)) == 1
    log = db.query(models.OpsRatePush).one()
    assert (log.vacant, log.monthly_delta_cents) == (21, (11950 - 11450) * 21)
    _propose(c, 119.5, name="8' x 10'")
    pushing.write_status = 400
    res = _apply(c, mode="push", rid="req-00000002", rates=["8' x 10'"]).json()["results"][0]
    assert res["status"] == "failed"
    pushing.write_status = 200
    _post(c, res["id"], "retry")
    log = db.query(models.OpsRatePush).filter(models.OpsRatePush.unit_type == "8' x 10'",
                                              models.OpsRatePush.status == "ok").one()
    assert (log.vacant, log.monthly_delta_cents) == (2, (11950 - 11350) * 2)


def test_an_unknown_change_cubby_cannot_be_read_for_still_may_have_landed(db, pushing):
    _mockup_market(db)
    _row(db, status="unknown", cubby_detail="Cubby did not answer, so the change may have landed.",
         done_at="2026-12-01T00:00:00+00:00")
    pushing.read_status = 503
    r = _post(_client(), "ch-1", "check")
    assert r.status_code == 424 and "nothing changed" in r.json()["detail"]
    x = _get(db, "ch-1")
    assert x.status == "unknown" and "may have landed" in x.cubby_detail
    assert pushing.writes_sent() == []


def test_a_queued_run_rings_one_bell_per_facility_for_the_approver(db, pushing):
    _mockup_market(db)
    db.add(models.CubbyFacility(facility_id=FAC, name="Greens Storage Fairfield", time_zone="America/Los_Angeles", data={}))
    db.commit()
    _row(db, "ch-1")
    _row(db, "ch-2", unit_type="8' x 10'", pricing_group_id="pg_810", old_web_cents=11000, new_web_cents=11950,
         old_standard_cents=11900, new_standard_cents=12500)            # Cubby's web rate is $113.50: held
    pushing.group()["webRate"] = 11500                                  # moved in Cubby: held too
    assert cma_router.run_due(db, date(2026, 11, 1)) == 2
    bells = db.query(models.NexusNotification).filter(models.NexusNotification.type == cma_router.BELL_TYPE).all()
    assert len(bells) == 1
    b = bells[0]
    assert b.recipient == "manager@greensglobal.com" and b.ref_id == FAC
    assert json.loads(b.action) == {"view": "operations", "sub": "market-review", "facility": FAC}   # opens ON it
    assert "Greens Storage Fairfield" in b.title and "2 queued rate changes" in b.body
    assert "12' x 32' Parking - Held for Review" in b.body and "8' x 10' - Held for Review" in b.body
    b.read_by = "manager@greensglobal.com"
    db.commit()
    _row(db, "ch-3", unit_type="10' x 10'", pricing_group_id="pg_gone")  # no such group in Cubby: held
    assert cma_router.run_due(db, date(2026, 11, 1)) == 1
    db.expire_all()
    bells = db.query(models.NexusNotification).filter(models.NexusNotification.type == cma_router.BELL_TYPE).all()
    assert len(bells) == 1 and bells[0].read_by == "" and "1 queued rate change did" in bells[0].body
    _row(db, "ch-4", unit_type="5' x 5'", pricing_group_id="pg_810", old_web_cents=11350, new_web_cents=11950,
         old_standard_cents=11900, new_standard_cents=11900)
    db.query(models.NexusNotification).delete()
    db.commit()
    assert cma_router.run_due(db, date(2026, 11, 1)) == 1               # it went through: no bell
    assert _get(db, "ch-4").status == "pushed" and db.query(models.NexusNotification).count() == 0


def _ops_full(db, gid, *emails):
    """An Access Group granting Operations at Full (the approve route's grant)."""
    db.add(models.NexusGroup(id=gid, name=gid, allowed_modules="operations:full"))
    for em in emails:
        db.add(models.NexusGroupMember(group_id=gid, email=em))
    db.commit()


def _bells(db):
    db.expire_all()
    return db.query(models.NexusNotification).filter(models.NexusNotification.type == cma_router.BELL_TYPE).all()


def test_a_change_held_because_its_approver_left_bells_who_can_act_not_the_approver(db, pushing):
    _mockup_market(db)
    _row(db, "ch-1", approved_by="gone@greensglobal.com")
    db.add(models.NexusEmployee(id="e-gone", first_name="Gone", work_email="gone@greensglobal.com", status="offboarded"))
    db.add(models.NexusEmployee(id="e-left", first_name="Left", work_email="left@greensglobal.com", status="offboarded"))
    _ops_full(db, "ops-leads", "gone@greensglobal.com", "ana@greensglobal.com", "bo@greensglobal.com",
              "left@greensglobal.com")
    _ops_full(db, "ops-viewers", "cy@greensglobal.com")
    db.query(models.NexusGroup).filter(models.NexusGroup.id == "ops-viewers").update({"allowed_modules": "operations:editor"})
    db.add(models.OpsAccessRule(id="r-bo", subject_type="person", subject_id="bo@greensglobal.com",
                                facility_ids=["fac_other"], tenant_details=False))   # Bo works another facility
    _role(db, "sa@greensglobal.com", "owner")
    db.commit()
    assert cma_router.run_due(db, date(2026, 11, 1)) == 1
    assert _get(db, "ch-1").status == "held" and pushing.writes_sent() == []
    bells = _bells(db)
    assert [b.recipient for b in bells] == ["ana@greensglobal.com"]                  # never gone@, left@, bo@ or cy@
    assert "Held - Its Approver Can No Longer Push" in bells[0].body


def test_with_no_ops_manager_to_tell_the_super_administrators_hear(db, pushing):
    _mockup_market(db)
    _row(db, "ch-1")
    _role(db, "manager@greensglobal.com", "supervisor")                 # below Manager since approving
    _role(db, "sa@greensglobal.com", "owner")
    _role(db, "sb@greensglobal.com", "owner")
    db.add(models.NexusEmployee(id="e-sb", first_name="Sb", work_email="sb@greensglobal.com", status="offboarded"))
    db.commit()
    assert cma_router.run_due(db, date(2026, 11, 1)) == 1
    assert [b.recipient for b in _bells(db)] == ["sa@greensglobal.com"]


def test_a_change_settled_between_the_scan_and_the_send_rings_no_bell(db, pushing, monkeypatch):
    """The run bells only for what IT sent or held: a change someone else
    settled after the scan is theirs, not the run's."""
    _mockup_market(db)
    _row(db, "ch-1")
    real, calls = ops_cubby_push.status, {"n": 0}

    def status_then_settle(*a, **k):
        calls["n"] += 1
        if calls["n"] == 2:                                             # after the scan, before the send
            other = database.SessionLocal()
            other.query(models.OpsCmaChange).filter(models.OpsCmaChange.id == "ch-1").update(
                {"status": "held", "cubby_detail": "Held by a person", "done_by": "someone@greensglobal.com"})
            other.commit()
            other.close()
        return real(*a, **k)
    monkeypatch.setattr(ops_cubby_push, "status", status_then_settle)
    cma_router.run_due(db, date(2026, 11, 1))
    assert _get(db, "ch-1").cubby_detail == "Held by a person" and pushing.writes_sent() == []
    assert _bells(db) == []


def test_an_approved_promotion_can_be_withdrawn(db, pushing):
    _mockup_market(db)
    c = _client()
    p = c.post("/facility-ops/cma/promos", json={"facility_id": FAC, "name": "Fall Promo", "calculation": "percent",
                                                 "amount": 10, "periods": 1, "start": "2026-11-01", "end": "2026-12-31",
                                                 "unit_types": ["12' x 32' Parking"]}).json()
    c.post("/facility-ops/cma/review/apply", json={"facility_id": FAC, "request_id": "req-p0000002", "promos": [p["id"]],
                                                   "approver_role": "ops_manager", "mode": "push"})
    assert _client(2, "supervisor").post(f"/facility-ops/cma/changes/{p['id']}/withdraw").status_code in (401, 403)   # the level gate
    rv = _post(c, p["id"], "withdraw").json()
    x = _decided(rv, p["id"])
    assert x["status"] == "withdrawn" and "not to be entered" in x["detail"]
    assert _post(c, p["id"], "withdraw").status_code == 409             # once
    assert _post(c, p["id"], "entered").status_code == 409


def test_promotions_are_approved_then_entered_by_hand(db, pushing):
    _mockup_market(db)
    c = _client()
    p = c.post("/facility-ops/cma/promos", json={"facility_id": FAC, "name": "Fall Promo", "calculation": "percent",
                                                 "amount": 50, "periods": 2, "start": "2026-11-01", "end": "2026-12-31",
                                                 "unit_types": ["12' x 32' Parking"], "reason": "66% occupied"})
    assert p.status_code == 201 and p.json()["promoText"] == "First 2 months 50% off"
    rv = c.get(f"/facility-ops/cma/review?facility_id={FAC}").json()
    assert rv["promos"][0]["affects"] == "New move-ins only - 21 vacant spaces"
    out = c.post("/facility-ops/cma/review/apply", json={"facility_id": FAC, "request_id": "req-p0000001",
                                                         "promos": [p.json()["id"]], "approver_role": "ops_manager",
                                                         "mode": "push"}).json()
    assert out["results"][0]["status"] == "approved" and "cannot create or end a discount" in out["results"][0]["detail"]
    assert pushing.writes_sent() == []                                 # no discount API: never pushed
    rv = c.post(f"/facility-ops/cma/changes/{p.json()['id']}/entered").json()
    assert next(x for x in rv["decided"] if x["id"] == p.json()["id"])["status"] == "entered"
    bad = c.post("/facility-ops/cma/promos", json={"facility_id": FAC, "name": "X", "calculation": "percent", "amount": 0,
                                                   "unit_types": []})
    assert bad.status_code == 422


def test_reject_returns_it_to_the_proposer(db, fake):
    _mockup_market(db)
    c = _client()
    _propose(c)
    rv = c.post("/facility-ops/cma/review/reject", json={"facility_id": FAC, "rates": ["12' x 32' Parking"],
                                                         "note": "Wait for the Nov survey"}).json()
    assert rv["rates"] == [] and rv["decided"][0]["status"] == "rejected" and rv["decided"][0]["note"] == "Wait for the Nov survey"
    assert _client(2, "supervisor").post("/facility-ops/cma/review/reject", json={"facility_id": FAC}).status_code == 401


def test_a_revert_with_the_switch_off_reads_reverted_only_once_it_is_entered(db, fake):
    """12/27/2026: it read Reverted at once while Cubby kept the new rate, and
    the way back was then refused for 7 days."""
    _mockup_market(db)
    c = _client()
    _propose(c)
    res = _apply(c).json()["results"][0]
    fake.group().update({"webRate": 11950, "standardRate": 11900})             # staff typed it
    ops_rate_mgmt.forget(FAC)
    rv = _post(c, res["id"], "revert").json()
    d = db.query(models.OpsRateDraft).one()
    assert re.fullmatch(r"Revert to the rates before \d{2}/\d{2}/\d{4}", d.note) and d.proposed_cents == 11450
    x = _decided(rv, res["id"])
    assert x["status"] == "entered" and x["revertWaiting"] is True and not x["revertedAt"]
    item = rv["rates"][0]
    assert item["change"] == "Revert" and item["blocks"] == [] and item["needsOwner"] is False
    assert _post(c, res["id"], "revert").status_code == 409                    # it is already waiting
    # Rejected: it can be asked for again. Entered: only now does the first change read Reverted.
    c.post("/facility-ops/cma/review/reject", json={"facility_id": FAC, "rates": ["12' x 32' Parking"]})
    _post(c, res["id"], "revert")
    assert _apply(c, rid="req-00000002").json()["results"][0]["status"] == "entered"
    first = _get(db, res["id"])
    assert first.status == "reverted" and first.reverted_by == "manager@greensglobal.com"
    assert fake.writes_sent() == []


def test_a_retyped_revert_is_an_ordinary_proposal_again(db, fake):
    _mockup_market(db)
    c = _client()
    _propose(c)
    res = _apply(c).json()["results"][0]
    fake.group().update({"webRate": 11950, "standardRate": 11900})
    ops_rate_mgmt.forget(FAC)
    _post(c, res["id"], "revert")
    _propose(c, 117.5)
    item = c.get(f"/facility-ops/cma/review?facility_id={FAC}").json()["rates"][0]
    assert item["revertOf"] == "" and any("within 7 days" in b for b in item["blocks"])


# ── The 12/27/2026 review ────────────────────────────────────────────────────

def test_only_the_rates_the_approver_saw_are_approved(db, pushing):
    _mockup_market(db)
    c = _client()
    _propose(c)
    seen = _seen(c)
    _propose(c, 124.5)                                                         # retyped behind the approver's back
    r = _apply(c, mode="push", seen=seen).json()["results"][0]
    assert r["status"] == "skipped" and "changed since you opened this page" in r["detail"] and "$124.50" in r["detail"]
    assert pushing.writes_sent() == [] and db.query(models.OpsRateDraft).count() == 1
    r = _apply(c, mode="push", rid="req-00000002", seen={}).json()["results"][0]
    assert r["status"] == "skipped" and r["detail"].startswith("Reload this page")
    seen = _seen(c)
    pushing.group()["webRate"] = 11300                                         # Cubby moved
    r = _apply(c, mode="push", rid="req-00000003", seen=seen).json()["results"][0]
    assert r["status"] == "skipped" and "Cubby's rates changed since you opened" in r["detail"]
    assert pushing.writes_sent() == []


def test_a_rate_typed_into_cubby_first_can_still_be_marked_entered(db, fake):
    """What the screen tells staff to do: type it in Cubby, then Mark Entered."""
    _mockup_market(db)
    c = _client()
    _propose(c)                                                                # 114.50 -> 119.50, standard 114 -> 119
    fake.group().update({"webRate": 11950, "standardRate": 11900})
    ops_rate_mgmt.forget(FAC)
    item = c.get(f"/facility-ops/cma/review?facility_id={FAC}").json()["rates"][0]
    assert item["inCubby"] is True and (item["nowWeb"], item["newWeb"], item["nowStandard"], item["newStandard"]) == (
        11450, 11950, 11400, 11900)
    r = _apply(c).json()["results"][0]
    assert r["status"] == "entered" and (r["oldWeb"], r["newWeb"]) == (11450, 11950)
    log = db.query(models.OpsRatePush).one()
    assert (log.old_sell_cents, log.new_sell_cents, log.monthly_delta_cents) == (11450, 11950, 500 * 21)
    assert db.query(models.OpsRateDraft).count() == 0


def test_a_rate_already_in_cubby_is_not_sent(db, pushing):
    _mockup_market(db)
    c = _client()
    _propose(c)
    pushing.group().update({"webRate": 11950, "standardRate": 11900})
    ops_rate_mgmt.forget(FAC)
    r = _apply(c, mode="push").json()["results"][0]
    assert r["status"] == "skipped" and "use Mark Entered" in r["detail"] and pushing.writes_sent() == []


def test_a_big_standard_rate_change_needs_the_owner_too():
    g = ops_cma.guard(11450, 11450, 11400, 30000, None, "", TODAY)
    assert g["needsOwner"] and "standard rate 163.2%" in g["notes"][0]
    assert not ops_cma.guard(11450, 11950, 11400, 11900, None, "", TODAY)["needsOwner"]


def test_review_says_when_cubby_could_not_be_read(db, fake):
    _mockup_market(db)
    c = _client()
    _propose(c)
    fake.read_status = 503
    ops_rate_mgmt.forget(FAC)
    rv = c.get(f"/facility-ops/cma/review?facility_id={FAC}").json()
    assert rv["rates"] == [] and rv["waiting"] == ["12' x 32' Parking"] and rv["groupsError"]


def test_the_seven_days_count_on_the_facilitys_calendar(db, fake):
    db.merge(models.CubbyFacility(facility_id=FAC, name="Greens Storage Fairfield", time_zone="America/Los_Angeles", data={}))
    db.add(models.OpsRatePush(id="p-late", facility_id=FAC, unit_type="8' x 10'", status="entered",
                              pushed_at="2026-10-21T00:30:00+00:00"))          # 5:30 PM on 10/20 in California
    db.commit()
    assert cma_router._last_change_on(db, FAC, "8' x 10'") == "2026-10-20"


def test_the_queued_runs_bell_is_settled_once_nothing_needs_a_look(db, pushing):
    import bell_checks.operations  # noqa: F401
    import bell_reconcile
    _mockup_market(db)
    db.merge(models.CubbyFacility(facility_id=FAC, name="Greens Storage Fairfield", time_zone="America/Los_Angeles", data={}))
    db.commit()
    _row(db, "ch-1")
    pushing.group()["webRate"] = 11500                                         # moved in Cubby: held
    cma_router.run_due(db, date(2026, 12, 1))
    n = db.query(models.NexusNotification).filter(models.NexusNotification.type == cma_router.BELL_TYPE).one()
    owed = next(x for x in bell_reconcile.CHECKS if x.name == "ops_cma_push").owed
    assert not n.actioned and owed(db, n, {}) is True
    _post(_client(), "ch-1", "withdraw")
    db.expire_all()
    n = db.query(models.NexusNotification).filter(models.NexusNotification.type == cma_router.BELL_TYPE).one()
    assert n.actioned and owed(db, n, {}) is False


# ── A competitor's phone ─────────────────────────────────────────────────────

def test_a_competitors_phone_is_kept_in_the_standard_form(db, fake):
    # Neil, 12/29/2026 (phone_format.py): a US number unless the address ends in India.
    c = _client()
    out = c.post("/facility-ops/cma/competitors", json={"facility_id": FAC, "name": "Store It", "phone": "707-555-0142",
                                                        "address": "1 Main St, Fairfield, CA 94533"})
    assert out.status_code == 201, out.text
    row = db.query(models.OpsCompetitor).filter(models.OpsCompetitor.name == "Store It").one()
    assert row.phone == "+1 (707) 555-0142"
    assert c.patch(f"/facility-ops/cma/competitors/{row.id}", json={"phone": "(707) 555-0199"}).status_code == 200
    db.expire_all()
    assert row.phone == "+1 (707) 555-0199"
    assert c.patch(f"/facility-ops/cma/competitors/{row.id}", json={"phone": "707-555-0199 x4"}).status_code == 200
    db.expire_all()
    assert row.phone == "707-555-0199 x4"                       # an extension is kept as typed
    assert c.patch(f"/facility-ops/cma/competitors/{row.id}", json={"website": "https://storeit.example"}).status_code == 200
    db.expire_all()
    assert row.phone == "707-555-0199 x4"                       # a save that does not carry the phone leaves it
    assert c.patch(f"/facility-ops/cma/competitors/{row.id}", json={"phone": ""}).status_code == 200
    db.expire_all()
    assert row.phone == ""


# ── Rate History ─────────────────────────────────────────────────────────────

def test_history_has_points_cards_and_a_change_log(db, fake):
    _mockup_market(db)
    c = _client()
    c.post("/facility-ops/cma/competitors/sq/close", json={"closed": False})
    c.post("/facility-ops/cma/competitors/sq/close", json={"closed": True, "note": "STORE now at this address"})
    c.get(f"/facility-ops/rates?facility_id={FAC}")                     # writes today's snapshot
    db.add(models.CubbyRateHistory(id="h1", facility_id=FAC, pricing_group_id="pg_1232", group_name="12' x 32' Parking",
                                   field="standardRate", old_value=11450, new_value=11400,
                                   changed_at="2026-10-01T12:00:00+00:00", changed_on="2026-10-01"))
    db.commit()
    h = c.get(f"/facility-ops/cma/history?facility_id={FAC}&unit_type=12' x 32' Parking").json()
    last = h["points"][-1]
    assert last["date"] == "2026-10-20" and last["sell"] == 11450 and last["marketAvg"] == 12467
    assert h["cards"]["gap"] == 11450 - 12467 and h["cards"]["rentVsSell"] == 12274 - 11450
    sources = {e["source"] for e in h["log"]}
    assert {"comp_set", "cubby", "website"} <= sources
    assert any("$114.50 -> $114.00" in e["text"] for e in h["log"])
    assert "workbookImport" not in h                   # the past-CMA-workbook seed is gone (Neil, Oct 21)
    assert c.get(f"/facility-ops/cma/history?facility_id={FAC}&unit_type=nope").status_code == 404


def test_history_reaches_back_through_hummingbird(db, fake):
    import hb_models as hm
    for m in (hm.HbRateMonth, hm.HbProperty):
        db.query(m).delete()
    db.add(hm.HbProperty(id="hbp5", name="Greens Storage, Fairfield", short_name="Fairfield", number="05"))
    # HB's name carries a trailing space and different spacing - still the same unit type.
    for month, sell, rent, occ in (("2025-11", 11000, 10500, 80), ("2025-12", 11000, 10600, 82),
                                   ("2026-01", 11450, 10700, 85)):
        db.add(hm.HbRateMonth(id=f"hbp5|12' x 32'  Parking |{month}", property_id="hbp5", unit_type="12' x 32'  Parking ",
                              month=month, sell_cents=sell, rent_cents=rent, units=113, occupied=occ))
    db.commit()
    _mockup_market(db)
    c = _client()
    h = c.get(f"/facility-ops/cma/history?facility_id={FAC}&unit_type=12' x 32' Parking").json()
    hb = [p for p in h["points"] if p.get("source") == "hummingbird"]
    assert [p["date"] for p in hb[:3]] == ["2025-11-30", "2025-12-31", "2026-01-31"]
    assert hb[0]["sell"] == 11000 and hb[0]["avgRent"] == 10500 and hb[0]["marketAvg"] is None
    assert h["points"] == sorted(h["points"], key=lambda p: p["date"])
    assert h["points"][-1]["date"] == "2026-10-20"                     # Cubby still owns today
    hb_log = [e for e in h["log"] if e["source"] == "hummingbird"]
    sell = [e for e in hb_log if e["text"].startswith("Sell rate")]
    assert [e["text"] for e in sell] == ["Sell rate $110.00 -> $114.50"] and sell[0]["date"] == "2026-01-01"
    # What tenants pay and how many there are, month-end to month-end (Oct 21).
    moved = sorted((e["date"], e["text"]) for e in hb_log if not e["text"].startswith("Sell rate"))
    assert moved == [("2025-12-31", "Occupied 80 -> 82 of 113 · Avg in-place rent $105.00 -> $106.00"),
                     ("2026-01-31", "Occupied 82 -> 85 of 113 · Avg in-place rent $106.00 -> $107.00")]
    assert h["cards"]["occupiedThen"] == 80 and h["cards"]["occupiedFrom"] == "2025-11-30"
    assert h["hummingbird"] == {"first": "2025-11", "last": "2026-01"}
    assert h["span"]["first"] == "2025-11-30" and h["span"]["last"] == "2026-10-20"
    # A date filter (Oct 21): only that period's points and log lines; the span stays whole.
    w = c.get(f"/facility-ops/cma/history?facility_id={FAC}&unit_type=12' x 32' Parking&start=2025-12-01&end=2026-01-31").json()
    assert [p["date"] for p in w["points"]] == ["2025-12-31", "2026-01-31"]
    assert all("2025-12-01" <= e["date"] <= "2026-01-31" for e in w["log"]) and w["log"]
    assert w["span"] == h["span"] and w["range"] == {"start": "2025-12-01", "end": "2026-01-31"}
    assert w["cards"]["occupiedThen"] == 82 and w["cards"]["occupiedFrom"] == "2025-12-31"
    assert w["cards"]["occupiedNow"] == 85 and w["cards"]["occupiedTo"] == "2026-01-31"   # the card ends with the period
    assert h["cards"]["occupiedTo"] == "2026-10-20"                                          # no end date: today
    assert c.get(f"/facility-ops/cma/history?facility_id={FAC}&unit_type=12' x 32' Parking&start=12/01/2025").status_code == 400
    assert c.get(f"/facility-ops/cma/history?facility_id={FAC}&unit_type=12' x 32' Parking&start=2026-02-01&end=2026-01-01").status_code == 400
    for m in (hm.HbRateMonth, hm.HbProperty):
        db.query(m).delete()
    db.commit()
