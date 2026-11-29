"""Operations > Pricing Review, the route (routers/ops_pricing_review.py) and
the pricing switches (ops_pricing_switch.py): 404 while the flag is off, the
real Escondido 10 x 10 lines when it is on, read only.

Throwaway SQLite; Cubby is never called. Run alone:
python -m pytest test_ops_pricing_review_route.py
"""
import atexit
import json
import os
import tempfile

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"

import pytest  # noqa: E402
from fastapi import FastAPI, HTTPException  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

import database  # noqa: E402
import models  # noqa: E402
import ops_competitor_listings as ocl  # noqa: E402
import ops_pricing_switch  # noqa: E402
import test_ops_market_web as feed  # noqa: E402  (pure fixtures: the real Escondido listings)
import test_ops_pricing_review as groups  # noqa: E402  (pure fixtures: the two real pricing groups)
from auth import get_current_user  # noqa: E402
from routers import facility_ops, ops_pricing_review as route  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)


@atexit.register
def _drop():
    database.engine.dispose()
    try:
        os.remove(_tmp.name)
    except OSError:
        pass


FAC = feed.FAC
URL = "/facility-ops/pricing-review"


@pytest.fixture
def db(monkeypatch):
    s = database.SessionLocal()
    for m in (models.OpsCompetitorListing, models.CubbyPricingGroup):
        s.query(m).delete()
    s.query(models.NexusSetting).filter(models.NexusSetting.key == ops_pricing_switch.SETTINGS_KEY).delete()
    for g in (groups.INTERIOR, groups.DRIVE_UP):
        s.add(models.CubbyPricingGroup(id=f"{FAC}:{g['pricing_group_id']}", facility_id=FAC, active=True, **g))
    s.add(models.CubbyPricingGroup(id=f"{FAC}:pg_gone", facility_id=FAC, active=False,
                                   **{**groups.INTERIOR, "pricing_group_id": "pg_gone", "name": "Retired Type"}))
    s.add(models.CubbyPricingGroup(id="fac_other:pg_x", facility_id="fac_other", active=True,
                                   **{**groups.INTERIOR, "pricing_group_id": "pg_x"}))
    s.commit()

    async def fake_facility(fid):
        if fid != FAC:
            raise HTTPException(status_code=404, detail="Facility not found")
        return {"id": FAC, "name": "Greens Storage Escondido", "asOf": "2026-11-29",
                "unitTypes": [{"name": n, **c} for n, c in groups.COUNTS.items()]
                + [{"name": "Retired Type", "total": 4, "rented": 0}]}
    monkeypatch.setattr(facility_ops, "_facility", fake_facility)
    yield s
    s.close()


def switch(db, value):
    row = db.get(models.NexusSetting, ops_pricing_switch.SETTINGS_KEY) or models.NexusSetting(key=ops_pricing_switch.SETTINGS_KEY)
    row.value = json.dumps(value)
    db.add(row)
    db.commit()


def client(level=2):
    app = FastAPI()
    app.include_router(route.router)
    app.dependency_overrides[get_current_user] = lambda: {"email": "viewer@greensglobal.com", "role": "supervisor", "level": level}
    return TestClient(app)


# ── The switches ─────────────────────────────────────────────────────────────

def test_every_flag_is_off_until_a_stored_json_true(db):
    for flag in ops_pricing_switch.FLAGS:
        assert ops_pricing_switch.on(db, flag) is False
    switch(db, {"captureListings": True})
    assert ops_pricing_switch.on(db, "captureListings") is True
    assert ops_pricing_switch.on(db, "reviewScreen") is False          # one flag never turns on another
    switch(db, {"reviewScreen": "true", "captureListings": 1})
    assert ops_pricing_switch.on(db, "reviewScreen") is False and ops_pricing_switch.on(db, "captureListings") is False
    switch(db, {"pushToCubby": True, "anything": True})
    assert ops_pricing_switch.on(db, "pushToCubby") is False            # not a flag: nothing here reaches Cubby
    assert ops_pricing_switch.on(db, "anything") is False


# ── Off ──────────────────────────────────────────────────────────────────────

def test_while_off_the_screen_does_not_exist(db):
    ocl.save(db, [feed.raw(*r) for r in feed.FEED])
    c = client(level=5)
    assert c.get(f"{URL}/status").json() == {"reviewScreen": False}
    r = c.get(URL, params={"facility_id": FAC})
    assert r.status_code == 404 and r.json() == {"detail": "Not Found"}
    switch(db, {"captureListings": True})                               # the other flag does not open it
    assert c.get(URL, params={"facility_id": FAC}).status_code == 404


# ── On ───────────────────────────────────────────────────────────────────────

def test_when_on_it_serves_the_two_real_lines(db):
    switch(db, {"reviewScreen": True})
    ocl.save(db, [feed.raw(*r) for r in feed.FEED])
    c = client()
    assert c.get(f"{URL}/status").json() == {"reviewScreen": True}
    r = c.get(URL, params={"facility_id": FAC})
    assert r.status_code == 200
    body = r.json()
    assert body["facility"] == {"id": FAC, "name": "Greens Storage Escondido", "asOf": "2026-11-29"}
    assert body["listings"] == {"saved": 21, "newestDay": "2026-11-28", "captureOn": False}
    # The retired group and the other facility's group are not here.
    assert [x["name"] for x in body["rows"]] == [groups.DRIVE_UP["name"], groups.INTERIOR["name"]]
    interior = body["rows"][1]
    assert interior["sellCents"] == 16400 and interior["plan"]["webCents"] == 18050
    assert interior["market"]["median"] == 14375 and interior["market"]["netMedian"] == 14250
    assert interior["position"] == {"vsMedianPct": 14.1, "rank": 4, "of": 6}
    assert (interior["climate"], interior["drive_up"]) == (True, False)
    assert body["summary"]["unitTypes"] == 2 and body["summary"]["units"] == 202 and body["summary"]["rented"] == 200


def test_with_no_listings_saved_the_plan_still_reads_and_the_market_is_thin(db):
    switch(db, {"reviewScreen": True})
    body = client().get(URL, params={"facility_id": FAC}).json()
    assert body["listings"] == {"saved": 0, "newestDay": "", "captureOn": False}
    interior = body["rows"][1]
    assert interior["plan"]["webCents"] == 18050 and interior["marketThin"] is True
    assert interior["market"]["count"] == 0 and interior["position"]["vsMedianPct"] is None


def test_an_unknown_facility_is_a_404_and_a_low_level_is_refused(db):
    switch(db, {"reviewScreen": True})
    assert client().get(URL, params={"facility_id": "fac_nope"}).status_code == 404
    assert client().get(URL).status_code == 422
    assert client(level=1).get(URL, params={"facility_id": FAC}).status_code in (401, 403)
    assert client(level=1).get(f"{URL}/status").status_code in (401, 403)


def test_the_route_is_read_only(db):
    switch(db, {"reviewScreen": True})
    c = client(level=5)
    for method in (c.post, c.put, c.patch, c.delete):
        assert method(URL, params={"facility_id": FAC}).status_code == 405
    assert sorted((r.path, sorted(r.methods)) for r in route.router.routes) == [
        ("/facility-ops/pricing-review", ["GET"]), ("/facility-ops/pricing-review/status", ["GET"])]
