"""Every competitor listing kept (ops_competitor_listings.py): off by
default, every listing saved when on, safe to run again, a corrected day
replaced as a set, never able to fail the StorTrack import, and the market
read back from the table equal to the market from the feed.

Throwaway SQLite; the warehouse is faked. Run alone:
python -m pytest test_ops_competitor_listings.py
"""
import atexit
import json
import os
import tempfile
from datetime import date

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"

import pytest  # noqa: E402

import audit_capture  # noqa: E402
import cubby_warehouse  # noqa: E402
import database  # noqa: E402
import models  # noqa: E402
import ops_competitor_listings as ocl  # noqa: E402
import ops_market_web  # noqa: E402
import ops_stortrack  # noqa: E402
import test_ops_market_web as feed  # noqa: E402  (pure fixtures: the real Escondido listings)

models.Base.metadata.create_all(bind=database.engine)


@atexit.register
def _drop():
    database.engine.dispose()
    try:
        os.remove(_tmp.name)
    except OSError:
        pass


L = models.OpsCompetitorListing
ROWS = [feed.raw(*r) for r in feed.FEED]


@pytest.fixture
def db():
    s = database.SessionLocal()
    s.query(L).delete()
    s.query(models.OpsCompetitorRate).delete()
    s.query(models.OpsCompetitor).delete()
    s.query(models.NexusSetting).filter(models.NexusSetting.key.in_([ocl.SETTINGS_KEY, ops_stortrack.SETTING_KEY])).delete()
    s.commit()
    yield s
    s.close()


def switch(db, value):
    row = db.get(models.NexusSetting, ocl.SETTINGS_KEY) or models.NexusSetting(key=ocl.SETTINGS_KEY)
    row.value = value if isinstance(value, str) else json.dumps(value)
    db.add(row)
    db.commit()


def one(store="Prime Storage", day="2026-11-28", web=117, regular=152, promo="", drive_up=False, **kw):
    return feed.raw(store, "1510 East Mission Road", "92069", "MODERATE", day, False, drive_up, regular, web, promo, **kw)


# ── The switch ───────────────────────────────────────────────────────────────

def test_off_by_default_nothing_is_written(db):
    assert ocl.capture_on(db) is False
    assert ocl.capture(db, ROWS) == {}
    assert db.query(L).count() == 0


@pytest.mark.parametrize("value", ["", "not json", "[]", '"true"', {"captureListings": "yes"},
                                   {"captureListings": 1}, {"captureListings": False}, {"other": True}])
def test_only_a_stored_json_true_turns_it_on(db, value):
    switch(db, value)
    assert ocl.capture_on(db) is False and ocl.capture(db, ROWS) == {} and db.query(L).count() == 0


def test_a_broken_settings_read_is_off(db, monkeypatch):
    switch(db, {"captureListings": True})
    assert ocl.capture_on(db) is True

    def boom(*a, **k):
        raise RuntimeError("database away")
    monkeypatch.setattr(db, "get", boom)
    assert ocl.capture_on(db) is False


# ── Saving ───────────────────────────────────────────────────────────────────

def test_every_listing_is_kept(db):
    switch(db, {"captureListings": True})
    got = ocl.capture(db, ROWS)
    assert got == {"listingsRead": 21, "listingsUsable": 21, "listingsSaved": 21,
                   "storeDaysReplaced": 0, "storeDaysUnchanged": 0}
    assert db.query(L).count() == 21
    # Extra Space lists three drive-up 10 x 10s at three prices: all three stay.
    extra = db.query(L).filter(L.store_name == "Extra Space").order_by(L.web_cents).all()
    assert [(r.web_cents, r.regular_cents, r.drive_up, r.climate, r.weight) for r in extra] == [
        (19100, 24000, True, False, "LOW"), (20800, 24000, True, False, "LOW"), (22800, 24000, True, False, "LOW")]
    assert all(r.facility_id == feed.FAC and r.day == "2026-11-28" and r.created_at for r in extra)


def test_the_same_rows_again_change_nothing(db):
    switch(db, {"captureListings": True})
    ocl.capture(db, ROWS)
    ids = {r.id for r in db.query(L).all()}
    again = ocl.capture(db, ROWS)
    assert again["listingsSaved"] == 0 and again["storeDaysReplaced"] == 0 and again["storeDaysUnchanged"] == 11
    assert {r.id for r in db.query(L).all()} == ids


def test_a_corrected_day_is_replaced_as_a_set_and_nothing_else_moves(db):
    switch(db, {"captureListings": True})
    ocl.capture(db, [one(web=117), one(web=134, regular=174, drive_up=True), one(day="2026-11-27", web=117),
                     one(store="Other Storage", web=90)])
    keep = {r.id for r in db.query(L).filter((L.day == "2026-11-27") | (L.store_name == "Other Storage")).all()}
    # The feed re-reads 11/28: one price moved and the drive-up listing is gone.
    got = ocl.capture(db, [one(web=119), one(day="2026-11-27", web=117), one(store="Other Storage", web=90)])
    assert (got["storeDaysReplaced"], got["storeDaysUnchanged"], got["listingsSaved"]) == (1, 2, 1)
    day = db.query(L).filter(L.store_name == "Prime Storage", L.day == "2026-11-28").all()
    assert [(r.web_cents, r.drive_up) for r in day] == [(11900, False)]
    assert {r.id for r in db.query(L).filter((L.day == "2026-11-27") | (L.store_name == "Other Storage")).all()} == keep
    assert db.query(L).count() == 3


def test_two_identical_listings_are_two_rows_and_stay_two(db):
    switch(db, {"captureListings": True})
    assert ocl.capture(db, [one(), one()])["listingsSaved"] == 2
    assert ocl.capture(db, [one(), one()])["storeDaysUnchanged"] == 1 and db.query(L).count() == 2
    assert ocl.capture(db, [one()])["storeDaysReplaced"] == 1 and db.query(L).count() == 1


def test_a_row_with_no_web_price_is_not_a_listing(db):
    switch(db, {"captureListings": True})
    got = ocl.capture(db, [one(web=None), one(web=0), one(web=117)])
    assert (got["listingsRead"], got["listingsUsable"], got["listingsSaved"]) == (3, 1, 1)
    assert ocl.capture(db, []) == {"listingsRead": 0, "listingsUsable": 0, "listingsSaved": 0,
                                   "storeDaysReplaced": 0, "storeDaysUnchanged": 0}


def test_a_failure_is_reported_never_raised_and_leaves_nothing_half_saved(db, monkeypatch):
    switch(db, {"captureListings": True})
    ocl.capture(db, [one(web=117)])
    real_commit = db.commit

    def boom():
        raise RuntimeError("disk full")
    monkeypatch.setattr(db, "commit", boom)
    assert ocl.capture(db, [one(web=119), one(store="Other Storage", web=90)]) == {"listingsError": "RuntimeError"}
    monkeypatch.setattr(db, "commit", real_commit)
    assert [(r.store_name, r.web_cents) for r in db.query(L).all()] == [("Prime Storage", 11700)]


# ── Reading back ─────────────────────────────────────────────────────────────

def test_the_market_from_the_table_is_the_market_from_the_feed(db):
    switch(db, {"captureListings": True})
    ocl.capture(db, ROWS)
    today = date(2026, 11, 29)
    for unit_type in (feed.INTERIOR, feed.DRIVE_UP):
        from_table = ops_market_web.market(unit_type, ocl.load(db, feed.FAC), today)
        assert from_table == ops_market_web.market(unit_type, feed.listings(), today)
    assert ops_market_web.market(feed.INTERIOR, ocl.load(db, feed.FAC), today)["median"] == 13095
    assert ocl.load(db, "fac_other") == []
    assert {x["day"] for x in ocl.load(db, feed.FAC, "2026-11-28")} == {"2026-11-28"}
    assert len(ocl.load(db, feed.FAC, "2026-11-28")) == 15      # 3 + 3 + 3 + 2 + 1 + 2 + 1 across the seven stores


# ── Inside the StorTrack import ──────────────────────────────────────────────

@pytest.fixture
def warehouse(monkeypatch):
    monkeypatch.setattr(cubby_warehouse, "configured", lambda: True)
    monkeypatch.setattr(cubby_warehouse, "stor_track_rows", lambda since, until: [dict(r) for r in ROWS])


def test_the_import_saves_no_listings_while_the_switch_is_off(db, warehouse):
    got = ops_stortrack.sync(db, "manual")
    assert got["status"] == "ok" and got["ratesWritten"] > 0
    assert db.query(L).count() == 0
    assert "listingsSaved" not in json.loads(db.get(models.NexusSetting, ops_stortrack.SETTING_KEY).value)


def test_the_import_saves_listings_beside_its_rates_when_on(db, warehouse):
    switch(db, {"captureListings": True})
    got = ops_stortrack.sync(db, "manual")
    assert got["status"] == "ok" and db.query(L).count() == 21
    state = json.loads(db.get(models.NexusSetting, ops_stortrack.SETTING_KEY).value)
    assert state["lastStatus"] == "ok" and state["listingsSaved"] == 21
    # The rates table is written exactly as with the switch off.
    rates_on = sorted((r.competitor_id is not None, r.rate_cents, r.online_cents, r.observed_on) for r in db.query(models.OpsCompetitorRate).all())
    db.query(L).delete()
    db.query(models.OpsCompetitorRate).delete()
    db.query(models.OpsCompetitor).delete()
    db.query(models.NexusSetting).delete()
    db.commit()
    ops_stortrack.sync(db, "manual")
    rates_off = sorted((r.competitor_id is not None, r.rate_cents, r.online_cents, r.observed_on) for r in db.query(models.OpsCompetitorRate).all())
    assert rates_on == rates_off and rates_on


def test_a_listings_failure_does_not_fail_the_import(db, warehouse, monkeypatch):
    switch(db, {"captureListings": True})

    def boom(db, rows, now=None):
        raise RuntimeError("no such table")
    monkeypatch.setattr(ocl, "save", boom)
    got = ops_stortrack.sync(db, "manual")
    assert got["status"] == "ok" and db.query(models.OpsCompetitorRate).count() > 0
    state = json.loads(db.get(models.NexusSetting, ops_stortrack.SETTING_KEY).value)
    assert state["lastStatus"] == "ok" and state["listingsError"] == "RuntimeError"


def test_even_a_broken_listings_step_does_not_fail_the_import(db, warehouse, monkeypatch):
    """`capture` promises never to raise; the import does not rely on it."""
    def boom(db, rows):
        raise ImportError("module gone")
    monkeypatch.setattr(ocl, "capture", boom)
    got = ops_stortrack.sync(db, "manual")
    assert got["status"] == "ok" and db.query(models.OpsCompetitorRate).count() > 0
    state = json.loads(db.get(models.NexusSetting, ops_stortrack.SETTING_KEY).value)
    assert state["lastStatus"] == "ok" and state["listingsError"] == "ImportError"


def test_listings_stay_out_of_the_change_log():
    assert "ops_competitor_listings" in audit_capture.NOISE_TABLES
