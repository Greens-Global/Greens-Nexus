"""Operations reports on the Nexus MCP server (Neil, 12/26/2026: "start
asking the data", and "Any information that comes out should provide the
sources"; nexus_mcp_ops_reports.py).

Real facilities, units, leases, payments, balances, competitors and rent
increase batches in a throwaway SQLite, written WITH tenant names, phones,
emails, gate codes, plates and unit numbers in them: who is shown what, a
facility outside a person's reach is not there, every total adds up to the
seeded rows, every answer names its source, and no tenant ever leaves. Cubby
is never called. Run alone: python -m pytest test_nexus_mcp_ops_reports.py"""
import json
import os
import tempfile
from datetime import datetime, timedelta, timezone

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"

import pytest  # noqa: E402
from fastapi import HTTPException  # noqa: E402

import auth  # noqa: E402
import cache  # noqa: E402
import cubby  # noqa: E402
import database  # noqa: E402
import models as m  # noqa: E402
import nexus_mcp_areas as H  # noqa: E402
import nexus_mcp_operations as OPS  # noqa: E402
import nexus_mcp_ops_reports as R  # noqa: E402
import ops_reports  # noqa: E402

NEIL = {"email": "neil@greensglobal.com", "role": "owner", "level": 5}
MIA = {"email": "mia@greensglobal.com", "role": "manager", "level": 3}
SUE = {"email": "sue@greensglobal.com", "role": "supervisor", "level": 2}
ANA = {"email": "ana@greensglobal.com", "role": "employee", "level": 1}
TODAY = H.today()
THIS = TODAY.replace(day=1)                              # a day this month that has come
PREV = (THIS - timedelta(days=1)).replace(day=1)         # the first of last month
NOW = datetime.now(timezone.utc).replace(microsecond=0).isoformat()        # no stray digits for the leak checks
OLD = (datetime.now(timezone.utc) - timedelta(days=30)).replace(microsecond=0).isoformat()
CONTACT = {"email": "pat.doe@example.com", "phone": "+15555550142", "address": {"line1": "9 Elm Court", "zip": "92590"}}
# Everything about a tenant that must never leave: names, contacts, a gate code, a plate, unit numbers, ids.
NEVER = ("Pat Doe", "Lee Roe", "Kim Poe", "Old Tenant", "Stale Tenant", "Doe", "pat.doe@example.com", "5555550142", "Elm Court",
         "92590", "4471#", "7ABC123", "ZQ101", "ZQ102", "ZQ103", "ZQ201", "ZQ202", "ZQ301", "ZQ901", "cust_", "lease_")


def _rr(uid, status, cust="", tenant="", rent=0, street=20000, w=10, d=10, group="10x10 Standard"):
    return {"unitId": uid, "unitName": uid, "status": status, "customerId": cust, "customerName": tenant, "width": w, "depth": d,
            "standardRate": street, "monthlyRentalAmount": rent, "pricingGroupName": group, "customerContact": CONTACT,
            "moveInDate": "2025-03-01" if cust else ""}


def _seed(db):
    for fid, name, at in (("f1", "Greens Storage Temecula", NOW), ("f2", "Greens Storage Murrieta", NOW),
                          ("f3", "Greens Storage Hemet", OLD)):
        db.add(m.CubbyFacility(facility_id=fid, name=name, time_zone="America/Los_Angeles", enabled=True, data={"name": name},
                               synced_at=at))
    units = [("f1", _rr("ZQ101", "RENTED", "cust_1", "Pat Doe", 15000)),
             ("f1", _rr("ZQ102", "RENTED", "cust_2", "Lee Roe", 21000)),
             ("f1", _rr("ZQ103", "VACANT")),
             ("f1", _rr("ZQ201", "RENTED", "cust_1", "Pat Doe", 28000, street=30000, d=20, group="10x20 Drive-Up")),
             ("f1", _rr("ZQ202", "UNRENTABLE", street=30000, d=20, group="10x20 Drive-Up")),
             ("f2", _rr("ZQ301", "RENTED", "cust_3", "Kim Poe", 18000, street=18000)),
             ("f3", _rr("ZQ901", "RENTED", "cust_8", "Stale Tenant", 99900, street=99900))]
    for fid, rr in units:
        db.add(m.CubbyUnit(id=f"{fid}:{rr['unitId']}", facility_id=fid, unit_id=rr["unitId"], unit_name=rr["unitName"],
                           status=rr["status"], customer_id=rr["customerId"],
                           data={"rentRoll": rr, "unit": {"unitId": rr["unitId"], "name": rr["unitName"]}}))
    leases = [("f1", "lease_1", "ZQ101", "cust_1", "2025-03-01", "", 15000), ("f1", "lease_2", "ZQ102", "cust_2", THIS.isoformat(), "", 21000),
              ("f1", "lease_0", "ZQ103", "cust_9", "2025-01-05", (PREV + timedelta(days=14)).isoformat(), 19000),
              ("f1", "lease_4", "ZQ201", "cust_1", "2025-06-01", "", 28000),
              ("f2", "lease_3", "ZQ301", "cust_3", (PREV + timedelta(days=9)).isoformat(), "", 18000),
              ("f3", "lease_8", "ZQ901", "cust_8", THIS.isoformat(), "", 99900)]
    for fid, lid, uid, cid, mi, mo, rent in leases:
        db.add(m.CubbyRental(id=f"{fid}:{lid}", facility_id=fid, lease_id=lid, unit_id=uid, customer_id=cid, move_in_date=mi,
                             move_out_date=mo, data={"leaseId": lid, "monthlyRentalAmount": rent, "customer": CONTACT}))
    db.add(m.CubbyCustomer(id="f1:cust_9", facility_id="f1", customer_id="cust_9", name="Old Tenant"))
    pays = [("f1", "p1", "cust_1", THIS.isoformat(), "SUCCEEDED", 15000),
            ("f1", "p2", "cust_2", (PREV + timedelta(days=19)).isoformat(), "SUCCEEDED", 21000),
            ("f1", "p3", "cust_1", THIS.isoformat(), "DECLINED", 15000),
            ("f2", "p4", "cust_3", (PREV + timedelta(days=11)).isoformat(), "SUCCEEDED", 18000),
            ("f3", "p8", "cust_8", THIS.isoformat(), "SUCCEEDED", 99900)]
    for fid, pid, cid, day, st, amt in pays:
        db.add(m.CubbyPayment(id=f"{fid}:{pid}", facility_id=fid, payment_id=pid, customer_id=cid, payment_date=day, status=st,
                              amount_cents=amt, data={"methodType": "CREDIT_CARD", "billingAddress": CONTACT["address"]}))
    owed = [("f1", "ZQ101", "cust_1", "Pat Doe", 45000, {"RANGE_0_30": 15000, "RANGE_30_60": 30000}),
            ("f1", "ZQ201", "cust_1", "Pat Doe", 28000, {"RANGE_0_30": 28000}),
            ("f1", "ZQ102", "cust_2", "Lee Roe", 5000, {"RANGE_120_PLUS": 5000}),
            ("f2", "ZQ301", "cust_3", "Kim Poe", 1000, {"RANGE_0_30": 1000}),
            ("f3", "ZQ901", "cust_8", "Stale Tenant", 77700, {"RANGE_0_30": 77700})]
    for fid, uid, cid, name, total, ages in owed:
        db.add(m.CubbyReceivable(id=f"{fid}:{uid}:{cid}", facility_id=fid, unit_id=uid, customer_id=cid, total_cents=total,
                                 data={"unitName": uid, "customerName": name, "pricingGroupName": "10x10 Standard",
                                       "phoneNumber": CONTACT["phone"], "ranges": [{"range": k, "amount": v} for k, v in ages.items()]}))
    db.add(m.OpsTenant(id="f1:cust_1", facility_id="f1", customer_id="cust_1", name="Pat Doe", first_name="Pat", last_name="Doe",
                       email=CONTACT["email"], phone=CONTACT["phone"], address="9 Elm Court", zip="92590", gate_code="4471#", current=True))
    db.add(m.OpsLeaseExtra(id="f1:lease_1", facility_id="f1", lease_id="lease_1", customer_id="cust_1", unit_id="ZQ101",
                           alt_contacts=[{"name": "Lee Roe", "phone": CONTACT["phone"]}], vehicle_plate="7ABC123"))
    # Competitors of Temecula: two surveyed lately at 10x10, one of them with an older rate behind the newest.
    for cid, name, miles in (("k1", "StoreMore Temecula", 1.2), ("k2", "Lockbox Storage", 3.4)):
        db.add(m.OpsCompetitor(id=cid, facility_id="f1", name=name, distance_miles=miles, active=True, watch=True))
    for i, (cid, cents, back) in enumerate((("k1", 19000, 5), ("k1", 17000, 40), ("k2", 21000, 7))):
        db.add(m.OpsCompetitorRate(id=f"o{i}", competitor_id=cid, facility_id="f1", width=10, depth=10, parking=False, rate_cents=cents,
                                   observed_on=(TODAY - timedelta(days=back)).isoformat(), source="manual", created_at=NOW))
    db.add(m.OpsRatePush(id="rp1", facility_id="f1", unit_type="10x10 Standard", old_set_cents=19000, new_set_cents=20000,
                         old_sell_cents=18500, new_sell_cents=19500, status="entered", pushed_by=MIA["email"], pushed_at="2026-11-01T17:00:00+00:00"))
    db.add(m.OpsRateDraft(id="rd1", facility_id="f1", unit_type="10x20 Drive-Up", proposed_cents=31000, updated_by=MIA["email"],
                          updated_at="2026-12-20T17:00:00+00:00"))
    db.add(m.OpsCmaChange(id="cc1", facility_id="f1", kind="rate", unit_type="10x10 Standard", old_web_cents=19500, new_web_cents=20500,
                          old_standard_cents=20000, new_standard_cents=21000, status="approved", send_mode="immediate",
                          approved_at="2026-12-21T17:00:00+00:00"))
    # Rent increases: one live batch at Temecula scoped to ONE named tenant, a canceled one at Murrieta, one at Hemet.
    for bid, fid, status, kind, label in (("b1", "f1", "approved", "tenant", "Pat Doe (ZQ101)"),
                                          ("b2", "f2", "canceled", "unit_type", "Unit type 10x10 Standard"),
                                          ("b3", "f3", "draft", "unit_type", "Unit type 10x10 Standard")):
        db.add(m.OpsRevenueBatch(id=bid, facility_id=fid, facility_name=fid, strategy_name="Standard 10%", scope_type=kind, scope_label=label,
                                 effective_date="2027-02-01", notice_date="2027-01-01", status=status, created_by=MIA["email"],
                                 created_at=f"2026-12-2{bid[1]}T17:00:00+00:00"))
    changes = (("x1", "b1", "f1", "ZQ101", "Pat Doe", 15000, 16500, "pending"),
               ("x2", "b1", "f1", "ZQ102", "Lee Roe", 21000, 22050, "confirmed"),
               ("x3", "b1", "f1", "ZQ201", "Pat Doe", 28000, 30000, "removed"),
               ("x4", "b2", "f2", "ZQ301", "Kim Poe", 18000, 19800, "pending"),
               ("x5", "b3", "f3", "ZQ901", "Stale Tenant", 99900, 109900, "pending"))
    for cid, bid, fid, uid, name, cur, new, st in changes:
        db.add(m.OpsRevenueChange(id=cid, batch_id=bid, facility_id=fid, lease_id="lease_" + cid, unit_id=uid, customer_id="cust_1",
                                  tenant_name=name, unit_name=uid, unit_type="10x10 Standard", current_cents=cur, street_cents=20000,
                                  new_cents=new, status=st))
    db.commit()


@pytest.fixture(autouse=True)
def _world(monkeypatch):
    assert str(database.engine.url) == os.environ["DATABASE_URL"] == f"sqlite:///{_tmp.name}"   # never anyone else's tables
    m.Base.metadata.drop_all(bind=database.engine)
    m.Base.metadata.create_all(bind=database.engine)
    monkeypatch.delenv("NEXUS_MCP_AREAS_OFF", raising=False)
    monkeypatch.delenv("CUBBY_API_KEY", raising=False)

    def no_cubby(*a, **k):
        raise AssertionError("a test must never call Cubby")
    for mod, name in ((ops_reports, "_cubby"), (cubby, "_post"), (cubby, "pull")):
        monkeypatch.setattr(mod, name, no_cubby)
    cubby.forget()                                       # the summary one worker keeps for a minute
    cache.module_grants.invalidate()
    auth.invalidate_role_cache()
    with database.SessionLocal() as db:
        _seed(db)
    yield
    cubby.forget()


def _run(tool, user=MIA, **args):
    with database.SessionLocal() as db:
        return R.RUN[tool](args, dict(user), db)


def _refused(tool, user, **args):
    with pytest.raises(HTTPException) as e:
        _run(tool, user, **args)
    return e.value.status_code, e.value.detail


def _limit(email, fids):
    with database.SessionLocal() as db:
        db.add(m.OpsAccessRule(id="r-" + email, subject_type="person", subject_id=email, facility_ids=fids, tenant_details=False))
        db.commit()


def _ledger(kind, entries):
    """This month's Cubby ledger for Temecula, already kept in Nexus (ops_report_cache) - so nothing is fetched."""
    with database.SessionLocal() as db:
        key = f"gl-{kind}:f1:{THIS.isoformat()[:7]}"
        db.add(m.OpsReportCache(id=key, kind=f"gl-{kind}", facility_id="f1", period=THIS.isoformat()[:7], payload={"entries": entries},
                                fetched_at=datetime.now(timezone.utc).isoformat()))
        db.commit()


ALL = {"ops_rent_roll": {}, "ops_revenue": {}, "ops_delinquency": {}, "ops_rates": {"facility": "Temecula"},
       "ops_rent_increases": {}, "ops_activity": {}}


# ── who is shown what ────────────────────────────────────────────────────────
def test_the_tools_and_their_schemas_are_the_ones_the_server_can_check():
    assert set(R.RUN) == R.READS == set(ALL) and R.AREA == H.OPERATIONS
    for t in R.READ_TOOLS:
        s = t["inputSchema"]
        assert s["type"] == "object" and s["additionalProperties"] is False and set(s["required"]) <= set(s["properties"])
        assert t["annotations"]["readOnlyHint"] is True and "\u2014" not in t["description"]
        for p in s["properties"].values():
            assert p["type"] in ("string", "integer")
            assert ("minLength" in p and "maxLength" in p) if p["type"] == "string" else "minimum" in p


def test_no_operations_access_is_hidden_and_refused():
    with database.SessionLocal() as db:
        assert R.hidden(R.READS | {"my_work"}, ANA, db) == R.READS
        assert R.hidden(R.READS, MIA, db) == set() and R.hidden({"my_work"}, ANA, db) == set()
    for tool, args in ALL.items():
        assert _refused(tool, ANA, **args) == (403, OPS.NO_OPERATIONS)


def test_rent_increases_keep_revenue_managements_tighter_door():
    with database.SessionLocal() as db:
        assert R.hidden(R.READS, SUE, db) == {"ops_rent_increases"}
    assert _refused("ops_rent_increases", SUE) == (403, R.NO_REVENUE)
    assert _run("ops_rent_roll", SUE)["all"]["units"] == 6            # a supervisor still reads the reports


def test_the_operations_switch_hides_and_refuses_every_report(monkeypatch):
    monkeypatch.setenv("NEXUS_MCP_AREAS_OFF", "schedule, operations")
    with database.SessionLocal() as db:
        assert R.hidden(R.READS, NEIL, db) == R.READS
    for tool, args in ALL.items():
        assert _refused(tool, NEIL, **args) == (403, H.OFF_SAYS[H.OPERATIONS])


def test_a_facility_outside_a_persons_reach_is_not_there():
    _limit(MIA["email"], ["f2"])
    for tool, args in ALL.items():
        if tool == "ops_rates":
            continue
        got = _run(tool, MIA, **args)
        said = json.dumps(got)
        assert "Temecula" not in said and "Hemet" not in said, tool
        assert got["source"]["facilities"] == ["Murrieta"], tool
    # Asked for by name it reads exactly as a facility that does not exist.
    for tool in ALL:
        assert _refused(tool, MIA, facility="Temecula") == (404, "None of your facilities matches that. Yours: Murrieta")
        assert _refused(tool, MIA, facility="Temecula") == _refused(tool, MIA, facility="Fresno")
    assert _run("ops_rent_roll", MIA)["all"]["units"] == 1 and _run("ops_rent_roll", NEIL)["all"]["units"] == 6


def test_an_ambiguous_name_is_refused_with_the_candidates():
    assert _refused("ops_delinquency", MIA, facility="e")[1] == "More than one of your facilities matches that: Hemet, Murrieta, Temecula"
    assert _run("ops_delinquency", MIA, facility="murr")["facilities"][0]["facility"] == "Murrieta"


# ── the figures add up ───────────────────────────────────────────────────────
def test_rent_roll_adds_up_by_unit_type_and_facility():
    got = _run("ops_rent_roll")
    mur, tem = got["facilities"]                                  # by name
    assert (mur["facility"], tem["facility"]) == ("Murrieta", "Temecula")
    small, big = tem["unitTypes"]
    assert small == {"unitType": "10x10 Standard", "units": 3, "rented": 2, "vacant": 1, "offMarket": 0, "streetRate": 200.0,
                     "grossPotentialRent": 600.0, "actualRent": 360.0, "vacancyLoss": 200.0, "rentLessStreet": -40.0,
                     "occupancyPct": 66.7, "averageRent": 180.0, "averageStreetRate": 200.0, "economicOccupancyPct": 60.0}
    assert (big["unitType"], big["units"], big["rented"], big["offMarket"], big["actualRent"], big["vacancyLoss"], big["rentLessStreet"]) == \
        ("10x20 Drive-Up", 2, 1, 1, 280.0, 300.0, -20.0)
    # A facility is its unit types; everything is its facilities; potential = actual + vacancy loss - rent less street.
    for k in ("units", "rented", "vacant", "offMarket", "grossPotentialRent", "actualRent", "vacancyLoss", "rentLessStreet"):
        assert tem["total"][k] == pytest.approx(small[k] + big[k]), k
        assert got["all"][k] == pytest.approx(tem["total"][k] + mur["total"][k]), k
    t = got["all"]
    assert (t["units"], t["rented"], t["actualRent"], t["grossPotentialRent"]) == (6, 4, 820.0, 1380.0)
    assert t["grossPotentialRent"] == pytest.approx(t["actualRent"] + t["vacancyLoss"] - t["rentLessStreet"])
    by_facility = _run("ops_rent_roll", group="facility")
    assert all("unitTypes" not in f for f in by_facility["facilities"]) and by_facility["all"] == got["all"]


def test_occupancy_leaves_mailboxes_out_as_the_screen_does():
    """12/28/2026: ten empty mailboxes read Temecula as 23% full instead of 75%."""
    before = _run("ops_rent_roll")
    with database.SessionLocal() as db:
        for i in range(10):
            rr = _rr(f"MB{i}", "RENTED" if i == 0 else "VACANT", "cust_1" if i == 0 else "", "Pat Doe" if i == 0 else "",
                     500 if i == 0 else 0, street=500, w=0, d=3, group="0' x 3' mailbox")
            db.add(m.CubbyUnit(id=f"f1:MB{i}", facility_id="f1", unit_id=f"MB{i}", unit_name=f"MB{i}", status=rr["status"],
                               customer_id=rr["customerId"], data={"rentRoll": rr, "unit": {"unitId": f"MB{i}", "name": f"MB{i}"}}))
        db.commit()
    cubby.forget()
    got = _run("ops_rent_roll")
    tem, was = got["facilities"][1], before["facilities"][1]
    assert tem["total"]["occupancyPct"] == was["total"]["occupancyPct"] == 75.0
    assert got["all"]["occupancyPct"] == before["all"]["occupancyPct"] == 80.0
    assert tem["total"]["mailboxes"] == got["all"]["mailboxes"] == {"units": 10, "rented": 1} and "mailboxes" not in was["total"]
    box = next(t for t in tem["unitTypes"] if t.get("kind") == "mailbox")
    assert (box["units"], box["occupancyPct"]) == (10, 10.0) and sum("kind" in t for t in tem["unitTypes"]) == 1
    # The screen's own headline, and the month end ops_revenue gives.
    with database.SessionLocal() as db:
        ids = [f.facility_id for f in db.query(m.CubbyFacility).filter(m.CubbyFacility.facility_id != "f3")]
    head = {s["label"]: s["value"] for s in ops_reports.run("occupancy-statistics", facility_ids=ids)["summary"]}
    assert head["Unit Occupancy"] == got["all"]["occupancyPct"]
    assert _run("ops_revenue", months=1, facility="Temecula")["facilities"][0]["months"][0]["occupancyPct"] == 75.0


def test_months_beside_from_counts_on_from_it():
    """12/28/2026: `from` with `months` answered for every month since `from`."""
    def ym(d):
        return d.isoformat()[:7]
    back = (PREV - timedelta(days=1)).replace(day=1)              # two months ago
    for tool in ("ops_revenue", "ops_activity"):
        got = _run(tool, **{"from": ym(back), "months": 2})
        assert (got["from"], got["to"]) == (back.isoformat(), (THIS - timedelta(days=1)).isoformat()), tool
        assert _run(tool, **{"to": ym(PREV), "months": 2})["from"] == back.isoformat()
        assert _run(tool, **{"from": ym(back), "months": 9})["to"] == TODAY.isoformat()          # never past today
        assert _refused(tool, MIA, **{"from": ym(back), "to": ym(PREV), "months": 2}) == (422, "Give two of from, to and months, not all three.")


def test_revenue_by_month_adds_up_to_the_payments():
    got = _run("ops_revenue", months=2)
    assert (got["from"], got["to"]) == (PREV.isoformat(), TODAY.isoformat())
    mur, tem = got["facilities"]                                  # by name
    assert [x["month"] for x in tem["months"]] == [PREV.isoformat()[:7], THIS.isoformat()[:7]]
    assert [x["collected"] for x in tem["months"]] == [210.0, 150.0] and tem["collected"] == 360.0
    assert [x["failedPayments"] for x in tem["months"]] == [0, 1]
    assert tem["months"][1]["occupiedAtMonthEnd"] == 3 and tem["months"][1]["rentableUnits"] == 4 and tem["months"][1]["rentRollAtMonthEnd"] == 640.0
    assert mur["collected"] == 180.0 and got["all"] == {"collected": 540.0, "failedPayments": 1}
    assert got["all"]["collected"] == sum(f["collected"] for f in got["facilities"])
    assert _refused("ops_revenue", MIA, **{"from": "2020-01", "to": "2026-12"})[0] == 422          # more than 24 months
    assert _refused("ops_revenue", MIA, **{"from": "2026-12", "to": "2026-01"})[0] == 422


def test_revenue_breakdowns_read_the_ledger_kept_in_nexus_for_one_facility():
    day = THIS.isoformat() + "T10:00:00"
    who = {"customerId": "cust_1", "customerName": "Pat Doe", "unitName": "ZQ101", "email": CONTACT["email"]}
    _ledger("cash", [{"journalEntryId": "j1", "paymentTime": day, "amount": 15000, "direction": "DEBIT", "account": "CREDIT_CARD_PAYMENTS", "details": who},
                     {"journalEntryId": "j1", "paymentTime": day, "amount": 14000, "direction": "CREDIT", "account": "RENT", "details": who},
                     {"journalEntryId": "j1", "paymentTime": day, "amount": 1000, "direction": "CREDIT", "account": "FEES", "details": who}])
    _ledger("accrual", [{"journalEntryId": "j9", "entryTime": day, "account": "RENT", "debit": 0, "credit": 15000, "unitId": "ZQ101", **who},
                        {"journalEntryId": "j9", "entryTime": day, "account": "ACCOUNT_RECEIVABLE", "debit": 15000, "credit": 0, "unitId": "ZQ101", **who}])
    got = _run("ops_revenue", facility="Temecula", months=1, breakdown="collected")
    assert got["collected"]["lines"] == [{"chargeType": "Rent", "received": 140.0, "sharePct": 93.3}, {"chargeType": "Fees", "received": 10.0, "sharePct": 6.7}]
    assert got["collected"]["received"] == 150.0 and "Receipts by Charge Type" in got["collected"]["source"]["nexus"]
    billed = _run("ops_revenue", facility="Temecula", months=1, breakdown="billed")["billed"]
    assert {x["kind"]: x["amount"] for x in billed["lines"]}["Rent"] == 150.0 and billed["endingBalance"] == 780.0
    assert billed["beginningBalance"] + sum(x["amount"] for x in billed["lines"]) == pytest.approx(billed["endingBalance"])
    assert not any(n in json.dumps([got, billed]) for n in NEVER)
    # Several facilities, or a ledger Cubby cannot hand over: the months still stand and the breakdown says why not.
    assert _run("ops_revenue", months=1, breakdown="collected")["collected"] == {"note": "Not read: Ask for one facility to get the breakdown."}
    miss = _run("ops_revenue", facility="Murrieta", months=1, breakdown="collected")
    assert miss["collected"]["note"].startswith("Not read: Cubby did not answer") and miss["facilities"][0]["months"]


def test_delinquency_is_dollars_and_a_head_count_per_bucket():
    got = _run("ops_delinquency")
    mur, tem = got["facilities"]                                  # by name
    assert (tem["pastDue"], tem["tenantsPastDue"]) == (780.0, 2)          # Pat owes on two units and counts once
    assert tem["buckets"] == [{"bucket": "0-30 Days", "pastDue": 430.0, "tenants": 1}, {"bucket": "31-60 Days", "pastDue": 300.0, "tenants": 1},
                              {"bucket": "61-90 Days", "pastDue": 0.0, "tenants": 0}, {"bucket": "91-120 Days", "pastDue": 0.0, "tenants": 0},
                              {"bucket": "120+ Days", "pastDue": 50.0, "tenants": 1}]
    assert sum(b["pastDue"] for b in tem["buckets"]) == tem["pastDue"]
    assert (mur["pastDue"], mur["tenantsPastDue"]) == (10.0, 1)
    assert got["all"]["pastDue"] == 790.0 == tem["pastDue"] + mur["pastDue"] and got["all"]["tenantsPastDue"] == 3
    for i, b in enumerate(got["all"]["buckets"]):
        assert b["pastDue"] == tem["buckets"][i]["pastDue"] + mur["buckets"][i]["pastDue"]


def test_rates_are_one_facility_with_its_competitors_last_change_and_pending():
    assert _refused("ops_rates", MIA, facility="e")[0] == 404
    got = _run("ops_rates", facility="Temecula")
    small, big = got["unitTypes"]
    assert (small["unitType"], small["units"], small["rented"], small["vacant"], small["streetRate"], small["averageRent"]) == \
        ("10x10 Standard", 3, 2, 1, 200.0, 180.0)
    assert (small["competitorsCompared"], small["marketLow"], small["marketMedian"], small["marketHigh"], small["lowestBy"]) == \
        (2, 190.0, 200.0, 210.0, "StoreMore Temecula")
    assert small["lastChange"] == {"on": "2026-11-01", "standardRate": {"from": 190.0, "to": 200.0}, "webRate": {"from": 185.0, "to": 195.0},
                                   "how": "Entered in Cubby"}
    assert small["pending"] == {"state": "approved, not sent yet", "newStandardRate": 210.0, "newWebRate": 205.0, "approvedOn": "2026-12-21"}
    assert big["pending"]["state"] == "proposed, not reviewed yet" and big["pending"]["newWebRate"] == 310.0 and "lastChange" not in big
    more, lock = got["competitors"]
    assert (more["competitor"], more["distanceMiles"]) == ("StoreMore Temecula", 1.2)
    assert more["rates"] == [{"size": "10x10", "kind": "storage", "rate": 190.0, "onlineRate": None, "promo": "",
                              "surveyedOn": (TODAY - timedelta(days=5)).isoformat(), "from": "manual"}]       # its newest survey of the size only
    assert lock["rates"][0]["rate"] == 210.0 and got["source"]["nexus"].endswith("CMA Overview")
    with database.SessionLocal() as db:                 # the Rate Management screen writes a daily snapshot; this never does
        assert db.query(m.OpsCmaSnapshot).count() == 0 and db.query(m.OpsRatePush).count() == 1


def test_rent_increases_are_counts_and_totals_as_the_screen_adds_them():
    from routers import ops_revenue as screen
    got = _run("ops_rent_increases")
    b1 = next(b for b in got["batches"] if b["facility"] == "Temecula")
    assert (b1["status"], b1["tenants"], b1["monthlyIncrease"], b1["annualIncrease"], b1["averageIncreasePct"]) == ("approved", 2, 25.5, 306.0, 7.5)
    assert (b1["inCubby"], b1["confirmedOrEntered"], b1["scope"]) == (1, 1, "Selected tenants")
    assert b1["byState"] == {"Not Yet in Cubby": 1, "Confirmed in Cubby": 1, "Removed": 1}
    with database.SessionLocal() as db:                 # the same figures the Rent Changes list shows for the batch
        ours = screen._batch_out(db, db.get(m.OpsRevenueBatch, "b1"), user=MIA)
    assert (ours["count"], ours["monthlyIncrease"], ours["inCubby"], ours["done"]) == (2, 2550, 1, 1)
    assert [b["facility"] for b in got["batches"]] == ["Hemet", "Murrieta", "Temecula"]            # newest first, Nexus's own records
    assert got["all"] == {"batches": 2, "tenants": 3, "monthlyIncrease": 125.5, "leavesOut": "canceled batches"}
    assert [b["facility"] for b in _run("ops_rent_increases", state="open")["batches"]] == ["Hemet", "Temecula"]
    assert [b["facility"] for b in _run("ops_rent_increases", facility="Murrieta")["batches"]] == ["Murrieta"]


def test_activity_counts_moves_by_month_and_unit_type():
    got = _run("ops_activity", months=2)
    mur, tem = got["facilities"]                                  # by name
    assert (tem["moveIns"], tem["moveOuts"], tem["net"]) == (1, 1, 0)
    assert tem["months"] == [{"month": PREV.isoformat()[:7], "moveIns": 0, "moveOuts": 1, "net": -1},
                             {"month": THIS.isoformat()[:7], "moveIns": 1, "moveOuts": 0, "net": 1}]
    assert tem["unitTypes"] == [{"unitType": "10x10 Standard", "moveIns": 1, "moveOuts": 1, "net": 0}]
    assert (mur["moveIns"], mur["moveOuts"]) == (1, 0)
    assert (got["all"]["moveIns"], got["all"]["moveOuts"], got["all"]["net"]) == (2, 1, 1)
    for k in ("moveIns", "moveOuts", "net"):
        assert got["all"][k] == tem[k] + mur[k] and tem[k] == sum(x[k] for x in tem["months"]) == sum(x[k] for x in tem["unitTypes"])


# ── sources, stale copies, tenants ───────────────────────────────────────────
def test_every_answer_names_its_source_its_facilities_and_when():
    for tool, args in ALL.items():
        src = _run(tool, MIA, **args)["source"]
        assert src["nexus"].startswith("Operations > ") and src["readAt"] and src["asOf"] and src["system"] and src["figures"], tool
        assert src["money"] == "US dollars"
        want = ["Temecula"] if tool == "ops_rates" else ["Hemet", "Murrieta", "Temecula"] if tool == "ops_rent_increases" else ["Murrieta", "Temecula"]
        assert src["facilities"] == want, tool
    assert _run("ops_revenue", months=2)["source"]["period"] == {"from": PREV.isoformat(), "to": TODAY.isoformat()}


def test_a_copy_cubby_has_not_refreshed_is_not_given():
    for tool in ("ops_rent_roll", "ops_revenue", "ops_delinquency", "ops_activity"):
        got = _run(tool)
        assert got["notRead"] == [{"facility": "Hemet", "note": "No recent count from Cubby."}], tool
        assert "999" not in json.dumps(got) and "777" not in json.dumps(got), tool
    only = _run("ops_delinquency", facility="Hemet")
    assert only["facilities"] == [] and only["notRead"][0]["facility"] == "Hemet" and "facilities" not in only["source"]
    assert _run("ops_rates", facility="Hemet")["unitTypes"] == []
    with database.SessionLocal() as db:                 # nobody's facility at all is said plainly
        db.query(m.CubbyFacility).update({"enabled": False})
        db.commit()
    assert _run("ops_rent_roll")["note"] == R.NONE


def test_no_tenant_ever_leaves():
    with database.SessionLocal() as db:                 # the names, codes and unit numbers are really in the tables
        assert db.query(m.OpsTenant).one().gate_code == "4471#" and db.query(m.CubbyUnit).filter_by(unit_name="ZQ101").count() == 1
    said = {tool: json.dumps(_run(tool, NEIL, **args)) for tool, args in ALL.items()}
    said["by facility"] = json.dumps(_run("ops_rent_roll", NEIL, group="facility"))
    said["one"] = json.dumps(_run("ops_activity", NEIL, facility="Temecula", months=24))
    for tool, text in said.items():
        for never in NEVER:
            assert never not in text, (tool, never)
        assert '"_c"' not in text and '"_f"' not in text and '"_u"' not in text and '"tenant"' not in text and '"groups"' not in text, tool


def test_nothing_is_written():
    def rows(db):
        return {t.name: db.execute(t.select()).fetchall() for t in m.Base.metadata.sorted_tables}
    with database.SessionLocal() as db:
        before = rows(db)
    for tool, args in ALL.items():
        _run(tool, NEIL, **args)
    with database.SessionLocal() as db:
        assert rows(db) == before
