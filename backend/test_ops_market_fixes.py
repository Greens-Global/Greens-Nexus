"""The market figures of Operations, 12/27/2026 review (C1 - C4, C8, C9):
Cubby's climate flag before the name, every listing of a size counted, a
promotion that leaves the rate alone, trends over the same competitors, who
may change the comp set, and the sheet import's match. Cubby is faked.

Throwaway SQLite. Run alone: python -m pytest test_ops_market_fixes.py
"""
import atexit
import os
import tempfile
from datetime import date

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"

import pytest  # noqa: E402
from fastapi import FastAPI  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

import cubby  # noqa: E402
import cubby_warehouse  # noqa: E402
import database  # noqa: E402
import models  # noqa: E402
import ops_cma  # noqa: E402
import ops_insights  # noqa: E402
import ops_market  # noqa: E402
import ops_market_engine  # noqa: E402
import ops_rate_mgmt  # noqa: E402
import ops_stortrack  # noqa: E402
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
FAC = "fac_e"
CC = "10' x 10' Storage - Interior, Lower"      # climate controlled by its features only, as at Escondido
RV = "12' x 32' Parking"


def _type(name, w, d, parking=False, **kw):
    return {"name": name, "width": w, "depth": d, "parking": parking, "total": 50, "rented": 45, "vacant": 5,
            "unavailable": 0, "street": 15000, "rentSum": 45 * 14000, **kw}


FACILITY = {"id": FAC, "name": "Greens Storage Escondido", "shortName": "Escondido", "asOf": "2026-10-20",
            "lat": None, "lng": None,
            "unitTypes": [_type(CC, 10, 10), _type(RV, 12, 32, True), _type("8' x 10'", 8, 10)]}


@pytest.fixture
def db(monkeypatch):
    s = database.SessionLocal()
    for m in (models.OpsCompetitor, models.OpsCompetitorRate, models.OpsCmaSurvey, models.OpsCmaEvent,
              models.CubbyPricingGroup, models.NexusSetting, models.CubbyFacility):
        s.query(m).delete()
    s.commit()
    monkeypatch.setattr(cubby, "summary", lambda *a, **k: {"organization": "Greens", "facilities": [FACILITY]})
    monkeypatch.setattr(cubby, "_rows", lambda *a, **k: [])
    monkeypatch.setattr(ops_rate_mgmt, "pricing_groups", lambda fid, fresh=False: ([], {}))
    yield s
    s.close()


def _client(level=3, role="manager"):
    app = FastAPI()
    for r in (facility_ops.router, ops_rates.router, cma_router.router):
        app.include_router(r)
    app.dependency_overrides[get_current_user] = lambda: {"email": f"{role}@greensglobal.com", "role": role, "level": level}
    return TestClient(app)


def _comp(db, cid, name="Tri-City"):
    db.add(models.OpsCompetitor(id=cid, facility_id=FAC, name=name, active=True, closed=False, created_at="1"))


_n = 0


def _rate(db, cid, w, d, cents, day="2026-10-15", source="stortrack", parking=False, **kw):
    global _n
    _n += 1
    r = models.OpsCompetitorRate(id=f"r{_n}", competitor_id=cid, facility_id=FAC, width=w, depth=d, parking=parking,
                                 rate_cents=cents, observed_on=day, source=source, created_at=kw.pop("created_at", f"{_n:04d}"),
                                 entered_by=source, **kw)
    db.add(r)
    return r


def _obs(cid, cents, day="2026-10-15", w=10, d=10, **kw):
    return {"competitor_id": cid, "width": w, "depth": d, "parking": False, "rate_cents": cents, "observed_on": day,
            "created_at": kw.pop("created_at", "1"), "climate": None, "source": "stortrack", **kw}


# ── C1: climate ──────────────────────────────────────────────────────────────

def test_cubbys_climate_flag_beats_a_name_that_does_not_say(db):
    db.add(models.CubbyPricingGroup(id="g1", pricing_group_id="g1", facility_id=FAC, name=CC, climate=True, active=True))
    for i, (cc, ncc) in enumerate(((14000, 8000), (15000, 9000), (16000, 10000))):
        _comp(db, f"c{i}", f"Store {i}")
        _rate(db, f"c{i}", 10, 10, cc, climate=True)
        _rate(db, f"c{i}", 10, 10, ncc, climate=False)
    db.commit()
    c = _client()
    row = next(r for r in c.get(f"/facility-ops/market?facility_id={FAC}").json()["rows"] if r["name"] == CC)
    assert (row["marketLow"], row["marketMedian"], row["marketHigh"]) == (14000, 15000, 16000)
    row = next(r for r in c.get(f"/facility-ops/rates?facility_id={FAC}").json()["rows"] if r["name"] == CC)
    assert (row["marketLow"], row["marketAvg"], row["marketHigh"]) == (14000, 15000, 16000)
    # Pricing Insights reads the same flag off its own row.
    base = {"name": CC, "width": 10, "depth": 10, "parking": False, "total": 10, "rented": 9, "vacant": 1, "standard": 15000,
            "averageRent": 14000, "net7": 0, "ins30": 0, "occupancy": 0.9, "climate": True}
    obs = [_obs("a", 14000, climate=True), _obs("a", 8000, climate=False), _obs("b", 16000, climate=True), _obs("b", 9000, climate=False)]
    [r] = ops_insights.attach_market([base], obs, {"a": "A", "b": "B"}, TODAY)
    assert r["marketMedian"] == 15000


def test_the_name_still_answers_when_cubby_does_not_and_the_shared_summary_is_left_alone(db):
    db.add(models.CubbyPricingGroup(id="g1", pricing_group_id="g1", facility_id=FAC, name=CC, climate=True, active=True))
    db.add(models.CubbyPricingGroup(id="g2", pricing_group_id="g2", facility_id=FAC, name=CC, climate=False, active=True))
    db.commit()
    assert facility_ops._climates(FAC) == {}                       # two groups of one name disagree: nothing said
    assert ops_market.climate_of_type({"name": "10' x 10' Climate"}) is True
    assert ops_market.climate_of_type({"name": "10' x 10' Climate", "climate": False}) is False
    _client().get(f"/facility-ops/market?facility_id={FAC}")
    assert "climate" not in FACILITY["unitTypes"][0]


# ── C2: several listings of one size ─────────────────────────────────────────

def test_the_lowest_of_the_listings_still_offered_is_the_price():
    two = [_obs("a", 10000, "2026-10-12", space_type="interior"), _obs("a", 20000, "2026-10-12", space_type="drive up"),
           _obs("a", 20500, "2026-10-18", space_type="drive up", created_at="2")]
    assert ops_market.current(two)["rate_cents"] == 10000
    # Not seen again for over two weeks while the store's others were: no longer offered.
    gone = [_obs("a", 9000, "2026-09-20", space_type="promo unit"), *two]
    assert ops_market.current(gone)["rate_cents"] == 10000
    # A rate a person typed later replaces the feed's; a survey's own lines count together.
    assert ops_market.current([*two, _obs("a", 23000, "2026-10-19", source="manual")])["rate_cents"] == 23000
    survey = [_obs("a", 11000, source="manual", survey_id="s1", space_type="drive up"),
              _obs("a", 9000, source="manual", survey_id="s1", space_type="interior"),
              _obs("a", 5000, "2026-10-01", source="manual", survey_id="s0")]
    assert ops_market.current(survey)["rate_cents"] == 9000
    comps = {"a": {"name": "A"}}
    assert ops_cma.pick_comps(_type("10' x 10'", 10, 10), two, comps, TODAY)["low"] == 10000
    grid = ops_insights.latest_by_column(two, TODAY, set())
    assert next(iter(grid.values()))["a"]["rate_cents"] == 10000


def test_two_listings_are_never_a_move_from_one_to_the_other(db):
    _comp(db, "a")
    _rate(db, "a", 10, 10, 10000, "2026-10-12", space_type="Interior")
    _rate(db, "a", 10, 10, 20000, "2026-10-12", space_type="Drive Up")
    _rate(db, "a", 10, 10, 20500, "2026-10-18", space_type="Drive Up")
    _rate(db, "a", 5, 5, 5000, "2026-10-12", space_type="Interior")
    _rate(db, "a", 5, 5, 4000, "2026-10-18", space_type="Interior")
    db.commit()
    assert [(m["oldRate"], m["newRate"]) for m in ops_market_engine.rate_moves(db, FAC, TODAY)] == [(5000, 4000)]
    obs = [_obs("a", 10000, "2026-10-17", space_type="interior"), _obs("a", 20000, "2026-10-17", space_type="drive up", created_at="2")]
    assert ops_insights.competitor_moves(obs, {"a": {"name": "A"}}, TODAY) == []


def _feed(price, day="2026-10-18", **kw):
    return {"facility_id": FAC, "store_name": "Tri-City", "address": "1 A St", "zip": "92025", "date_collected": day,
            "width": 10, "length": 10, "regular_price": price, "space_type": "Interior", **kw}


def test_the_same_unit_listed_twice_keeps_its_lowest_price_whatever_the_order(db):
    ops_stortrack.import_rows(db, [_feed(200), _feed(100)])
    ops_stortrack.import_rows(db, [_feed(100), _feed(200)])        # the old import ended on the last one: $200
    assert [r.rate_cents for r in db.query(models.OpsCompetitorRate).all()] == [10000]


def test_the_first_sync_after_this_reads_the_stored_days_again_so_no_false_cut_shows(db, monkeypatch):
    _comp(db, "a")
    db.flush()
    db.get(models.OpsCompetitor, "a").stortrack_key = ops_stortrack.store_key("Tri-City", "1 A St", "92025")
    _rate(db, "a", 10, 10, 20000, "2026-10-01", space_type="Interior")       # the chance listing of that day
    db.commit()
    today = ops_stortrack._now().date()
    ops_stortrack._write_state(db, {"lastCollected": today.isoformat(), "lastStatus": "ok"})
    asked = []

    def rows(since, until):
        asked.append(since)
        return [_feed(p, d) for d in ("2026-10-01", "2026-10-18") for p in (100, 200)]
    monkeypatch.setattr(cubby_warehouse, "configured", lambda: True)
    monkeypatch.setattr(cubby_warehouse, "stor_track_rows", rows)
    assert ops_stortrack.sync(db)["status"] == "ok"
    ops_stortrack.sync(db)
    assert (today - asked[0]).days == ops_stortrack.FRESH_DAYS and (today - asked[1]).days < 10
    db.expire_all()
    assert {r.rate_cents for r in db.query(models.OpsCompetitorRate).all()} == {10000}
    assert ops_market_engine.rate_moves(db, FAC, TODAY) == []


# ── C3: a promotion is not a rate ────────────────────────────────────────────

def _survey(db, cid, sid="s0", day="2026-10-01", **kw):
    db.add(models.OpsCmaSurvey(id=sid, facility_id=FAC, competitor_id=cid, survey_date=day, method="phone", created_at=day, **kw))


def _cell(c, name):
    row = next(r for r in c.get(f"/facility-ops/rates?facility_id={FAC}").json()["rows"] if r["name"] == name)
    return row["comps"][0]


def test_a_promotion_typed_for_one_size_leaves_the_rate_the_fee_and_the_other_sizes_alone(db):
    _comp(db, "a")
    _survey(db, "a", admin_fee_cents=2500, insurance="$12 required")
    _rate(db, "a", 12, 32, 11000, "2026-07-25", source="web", parking=True)
    _rate(db, "a", 8, 10, 9000, "2026-07-25", source="web")
    db.commit()
    c = _client()
    r = c.post("/facility-ops/cma/specials", json={"facility_id": FAC, "competitor_id": "a", "unit_type": RV,
                                                   "special": "50% off parking", "method": "phone", "surveyed_by": "JW"})
    assert r.status_code == 201, r.text
    rv, box = _cell(c, RV), _cell(c, "8' x 10'")
    assert (rv["promo"], rv["rate"], rv["observedOn"], rv["source"]) == ("50% off parking", 11000, "2026-07-25", "web")
    assert (rv["adminFee"], rv["insurance"]) == (2500, "$12 required")
    assert (box["promo"], box["adminFee"]) == ("", 2500)
    assert db.query(models.OpsCmaSurvey).count() == 1              # nobody surveyed anything
    c.post("/facility-ops/cma/specials", json={"facility_id": FAC, "competitor_id": "a", "unit_type": RV, "special": "",
                                               "method": "phone", "surveyed_by": "JW"})
    assert _cell(c, RV)["promo"] == ""
    _comp(db, "b", "No Rates Yet")
    db.commit()
    bad = c.post("/facility-ops/cma/specials", json={"facility_id": FAC, "competitor_id": "b", "unit_type": CC, "special": "x",
                                                     "method": "phone", "surveyed_by": "JW"})
    assert bad.status_code == 422                                  # no rate to keep it with


def test_the_feed_never_rewrites_a_promotion_a_person_typed(db):
    ops_stortrack.import_rows(db, [_feed(100)])
    cid = db.query(models.OpsCompetitor).one().id
    c = _client()
    assert c.post("/facility-ops/cma/specials", json={"facility_id": FAC, "competitor_id": cid, "unit_type": CC, "special": "Half off",
                                                      "method": "phone", "surveyed_by": "JW"}).status_code == 201
    ops_stortrack.import_rows(db, [_feed(100)])                    # the overlap re-reads the same day
    assert _cell(c, CC)["promo"] == "Half off"


def test_one_rate_typed_on_the_cma_keeps_the_fee_and_its_special_stays_on_its_size(db):
    _comp(db, "a")
    _survey(db, "a", admin_fee_cents=2500, insurance="$12 required")
    _rate(db, "a", 8, 10, 9000)
    db.commit()
    c = _client()
    assert c.post("/facility-ops/cma/surveys", json={
        "facility_id": FAC, "competitor_id": "a", "survey_date": "2026-10-20", "method": "phone", "surveyed_by": "JW",
        "special": "50% off parking", "admin_fee": None, "insurance": "",
        "rates": [{"their_size": "12 x 32", "kind": "parking", "street": 110}]}).status_code == 201
    assert (_cell(c, RV)["promo"], _cell(c, RV)["adminFee"], _cell(c, RV)["insurance"]) == ("50% off parking", 2500, "$12 required")
    assert _cell(c, "8' x 10'")["promo"] == ""
    # A survey that priced nothing speaks for the whole store.
    _survey(db, "a", "s9", "2026-10-20", special="First month free")
    db.commit()
    assert _cell(c, "8' x 10'")["promo"] == "First month free"


def test_a_sheets_special_and_fee_stay_right_line_by_line(db):
    _comp(db, "a")
    db.commit()
    rows = [{"Competitor": "Tri-City", "Their Size": "12 x 32", "Kind": "Parking", "Street Rate": "110", "Special": "50% off parking"},
            {"Competitor": "Tri-City", "Their Size": "8 x 10", "Street Rate": "90", "Admin Fee": "25"}]
    c = _client()
    assert c.post("/facility-ops/cma/import", json={"facility_id": FAC, "rows": rows, "commit": True}).json()["saved"] == 2
    sv = db.query(models.OpsCmaSurvey).one()
    assert (sv.special, sv.admin_fee_cents) == ("", 2500)
    assert (_cell(c, RV)["promo"], _cell(c, "8' x 10'")["promo"], _cell(c, RV)["adminFee"]) == ("50% off parking", "", 2500)


# ── C4: trends ───────────────────────────────────────────────────────────────

def test_a_newly_added_competitor_is_not_a_market_move():
    obs = [_obs("a", 10000, "2026-09-01"), _obs("a", 10000, "2026-10-19", created_at="2"), _obs("b", 20000, "2026-10-18")]
    comps = {"a": {"name": "A"}, "b": {"name": "B"}}
    col = "S:10x10:any"
    t = ops_insights.trends([], {}, obs, comps, [{"key": col}], TODAY, "2026-10-20T18:00:00+00:00")
    assert t["competitors"][col] == 15000
    assert t["competitorChange"]["7"][col] == 0 and t["competitorChange"]["30"][col] == 0
    obs.append(_obs("a", 11000, "2026-10-20", created_at="3"))      # one that was there both days and did move
    t = ops_insights.trends([], {}, obs, comps, [{"key": col}], TODAY, "2026-10-20T18:00:00+00:00")
    assert t["competitorChange"]["7"][col] == 0.1


# ── C8: who may change the comp set ──────────────────────────────────────────

def test_a_viewer_reads_the_market_and_changes_nothing(db):
    _comp(db, "a")
    db.commit()
    v = _client(level=2, role="supervisor")
    seen = v.get(f"/facility-ops/market?facility_id={FAC}")
    assert seen.status_code == 200 and seen.json()["canEdit"] is False
    rate = {"competitor_id": "a", "width": 10, "depth": 10, "rate": 1}
    for r in (v.post("/facility-ops/market/competitors", json={"facility_id": FAC, "name": "X"}),
              v.patch("/facility-ops/market/competitors/a", json={"name": "X"}),
              v.delete("/facility-ops/market/competitors/a"), v.post("/facility-ops/market/rates", json=rate)):
        assert r.status_code in (401, 403), r.text
    assert db.query(models.OpsCompetitorRate).count() == 0
    m = _client()
    assert m.get(f"/facility-ops/market?facility_id={FAC}").json()["canEdit"] is True
    assert m.post("/facility-ops/market/rates", json=rate).status_code == 201


def test_removing_a_competitor_closes_it_with_a_line_in_the_log_and_it_can_come_back(db):
    _comp(db, "a")
    db.commit()
    c = _client()
    assert c.delete("/facility-ops/market/competitors/a").json()["competitors"] == []
    held = c.get(f"/facility-ops/cma/compset?facility_id={FAC}").json()["competitors"]
    assert [(x["id"], x["closed"]) for x in held] == [("a", True)]
    e = db.query(models.OpsCmaEvent).one()
    assert "Tri-City marked closed" in e.text and e.by == "manager@greensglobal.com"
    c.post("/facility-ops/cma/competitors/a/close", json={"closed": False})
    assert [x["id"] for x in c.get(f"/facility-ops/market?facility_id={FAC}").json()["competitors"]] == ["a"]


# ── C9: the sheet import's match, and the log's day ──────────────────────────

def test_an_imported_rate_counts_for_every_type_of_ours_that_size():
    types = [_type("10' x 10' Climate", 10, 10), _type("10' x 10' Drive-Up", 10, 10)]
    row = {"Competitor": "Tri-City", "Their Size": "10 x 10", "Street Rate": "110"}
    [r] = ops_cma.read_import([row], {"tri-city": "a"}, types, TODAY)
    assert (r["ok"], r["matchedUnitType"], r["note"]) == (True, "", "")
    obs = [_obs("a", r["street"], source="manual", matched_unit_type=r["matchedUnitType"])]
    assert [ops_cma.pick_comps(t, obs, {"a": {"name": "A"}}, TODAY)["count"] for t in types] == [1, 1]
    [near] = ops_cma.read_import([{**row, "Their Size": "10 x 12"}], {"tri-city": "a"}, types, TODAY)
    assert near["matchedUnitType"] == "10' x 10' Climate" and near["note"].startswith("Nearest size")


def test_the_change_log_is_dated_by_the_facilitys_own_day(db):
    db.add(models.OpsCmaEvent(id="e1", facility_id=FAC, at="2026-10-20T01:30:00+00:00", kind="comp_set", unit_type="", text="x", by="y"))
    db.commit()
    log = _client().get("/facility-ops/cma/history", params={"facility_id": FAC, "unit_type": CC}).json()["log"]
    assert next(e for e in log if e["text"] == "x")["date"] == "2026-10-19"      # 6:30 PM Pacific on 10/19
