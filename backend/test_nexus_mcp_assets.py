"""Asset Management on the Nexus MCP server: the module's own doors, an asset
the caller may not see is not there, and never a dollar figure, a link, a
code, an account number or a contact's phone or email."""
import json
import os
import tempfile
from datetime import datetime, timedelta

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"

import pytest  # noqa: E402
from fastapi import HTTPException  # noqa: E402

import auth  # noqa: E402
import database  # noqa: E402
import models as m  # noqa: E402
import nexus_mcp_assets as A  # noqa: E402
import nexus_mcp_tools as T  # noqa: E402

ANA = {"email": "ana@greensglobal.com", "role": "employee", "level": 1}       # the Asset Management grant
BO = {"email": "bo@greensglobal.com", "role": "manager", "level": 3}          # no grant
CY = {"email": "cy@greensglobal.com", "role": "employee", "level": 1}         # the grant, narrowed to Austin
OFFICER = {"email": "dee@greensglobal.com", "role": "owner", "level": 5}
GRANTS = {}
TODAY = datetime.now(A.HERE).date()
FILE = "https://x.supabase.co/storage/v1/object/public/asset-files/roof.pdf"
# What must never leave, each seeded below.
NEVER = ("$", "4,250,000", "4250000", "48211", "1257", "912.55", "3,300", "457.25", "187.5", "http", "supabase",
         "/Shared", "data:", "4411#", "9087", "7731", "POL-778899", "ACCT-778812", "MTR-20931", "PRM-ACCT-31",
         "TAX-ACCT-5521", "REG-555", "TTL-888", "LN-0099-77", "67000", "GT Holdings", "951-555", "@roofco.com",
         "bob@fixit.com", "Rita Rep", "Loan Number", "docFile", "mapUrl", "egnyte")


def iso(n):
    return (TODAY + timedelta(days=n)).isoformat()


def us(n):
    return (TODAY + timedelta(days=n)).strftime("%m/%d/%Y")


def _add(*rows):
    with database.SessionLocal() as db:
        db.add_all(rows)
        db.commit()


def _asset(pid, name, manager="", parent="", **payload):
    return m.PropertyAsset(id=pid, name=name, manager=manager, parent_id=parent, asset_type=payload.get("assetType", ""),
                           payload={"id": pid, "name": name, "manager": manager, **payload})


def _rec(rid, pid, coll, **payload):
    return m.PropertyRecord(id=rid, property_id=pid, collection=coll, payload={"id": rid, "propertyId": pid, **payload})


@pytest.fixture(autouse=True)
def _world(monkeypatch):
    assert str(database.engine.url) == os.environ["DATABASE_URL"] == f"sqlite:///{_tmp.name}"   # never anyone else's tables
    m.Base.metadata.drop_all(bind=database.engine)
    m.Base.metadata.create_all(bind=database.engine)
    monkeypatch.setattr(auth, "_grants_for", lambda email, db: GRANTS.get(email, {}))
    auth.invalidate_role_cache()
    GRANTS.clear()
    GRANTS.update({ANA["email"]: {"property-asset": 1}, CY["email"]: {"property-asset": 1}})
    _add(
        m.HrEntity(id="co1", name="Greens Storage"),
        m.CubbyFacility(facility_id="fac1", name="Greens Storage Temecula"),
        m.HrWorkSite(id="ws1", name="Temecula Office"),
        m.NexusAccessScope(id="s1", email=CY["email"], module_id="property-asset", scope_type="property", scope_id="austin"),
        _asset("temecula", "Greens Temecula", "Priya Shah", assetType="Self-Storage", devStage="Stabilized - Renovation",
               address="41000 Main St", city="Temecula", state="CA", zip="92590", county="Riverside", companyId="co1",
               nrsf=45000, unitsTotal=410, acreage=3.2, yearBuilt="2019", insCarrier="Acme Mutual", insPolicy="POL-778899",
               insPhone="951-555-0111", insExpiration=us(40), taxAnnual=48211, taxId="TAX-ACCT-5521",
               taxDue=f"{us(-12)}, {us(100)}", entity="GT Holdings LLC", entityCode="67000", gateCode="4411#",
               alarmCode="9087", lockbox="7731", mapUrl="https://maps.google.com/?q=temecula",
               egnyteFolder="/Shared/Properties/Temecula", image=FILE, images=[FILE, FILE], cubbyFacilityId="fac1",
               workSiteIds=["ws1"], notes="Bought for $4,250,000. Gate vendor at 951-555-0142.",
               snapshot=[{"group": "Financial & Investment", "fields": [
                   {"label": "Acquisition Price", "value": "$4,250,000"}, {"label": "Loan Number", "value": "LN-0099-77"},
                   {"label": "Maturity Date", "value": us(10)}, {"label": "Current Use", "value": "Self storage"}]}],
               permits=[{"Permit / Approval": "Grading", "Status": "Open", "Expiration": us(20), "Permit Fee": "$1,257"},
                        {"Permit / Approval": "Signage", "Status": "Finaled", "Expiration": us(5)},
                        {"Permit / Approval": "Old Demo", "Status": "Open", "Expiration": us(-500)}],
               timeline=[{"phase": "Entitlement", "status": "Complete", "statusDate": iso(-300), "notes": "Approved."}]),
        _asset("temecula-yard", "Greens Temecula Yard", "Priya Shah", parent="temecula", parentId="temecula", parcelRole="Vehicle Yard"),
        _asset("austin", "Greens Austin", "Sam Lee", assetType="Self-Storage", devStage="Construction",
               address="900 Congress Ave, Austin, TX 78701"),
        _asset("secret", "Greens Hidden Ranch", "Sam Lee", private=True, state="Texas", city="Marfa"),
        _asset("gone", "Greens Old Lot", deleted=True, state="CA"),
        _asset("truck-7", "Truck 7", "Sam Lee", kind="vehicle", assetType="Vehicle", devStage="In Service", make="Ford",
               model="F-150", vin="1FTFW1E50NFA00001", plate="8ABC123", regNumber="REG-555", titleNumber="TTL-888",
               insPolicy="POL-778899", regExpiration=iso(-5)),
        _rec("w1", "temecula", "warranties", scope="Roof", party="RoofCo", contactName="Rita Rep", phone="951-555-0142",
             email="rita@roofco.com", expiration=iso(30), docRef="/Shared/Warranties/roof.pdf", docFile=FILE, coverage="20 year membrane."),
        _rec("i1", "temecula", "inspections", type="Fire Sprinkler", vendor="SafeFire", vendorPhone="951-555-0177",
             nextDue=us(-3), cost=457.25),
        _rec("v1", "temecula", "vendors", company="GateCo", category="Gate & Door Service", phone="951-555-0188",
             email="help@roofco.com", monthlyCost=1257, contractEnd=iso(45), coiExpiration=iso(90)),
        _rec("u1", "temecula", "utilities", service="Electric", provider="SoCal Power", accountNumber="ACCT-778812",
             meterNumber="MTR-20931", avgMonthly=912.55, contactPhone="951-555-0166", portal="https://power.example.com"),
        _rec("a1", "temecula", "ahj", authority="Fire Marshal", jurisdiction="City of Temecula", phone="951-555-0155",
             email="fm@roofco.com", portal="https://city.example.com", accountOrPermit="PRM-ACCT-31", renewalDate=iso(400)),
        _rec("m1", "temecula", "maintenance", date=iso(-20), system="HVAC", description="Replaced the compressor.",
             vendor="CoolAir", cost="$3,300.00", status="Completed", nextDue=iso(55),
             notes="Paid $3,300 by check. Call 951-555-0199 or bob@fixit.com, see https://example.com/invoice."),
        _rec("d1", "temecula", "documents", category="Survey", title="ALTA Survey", location="/Shared/Plans/alta.pdf",
             docFile="data:application/pdf;base64,AAAA"),
        _rec("x1", "secret", "warranties", scope="Barn Roof", party="RanchCo", expiration=iso(2)),
        # The newest service's target (150 days out) replaces the older one that lapsed.
        _rec("s1", "truck-7", "vservice", date=iso(-200), type="Oil Change", nextDue=iso(-20), cost=187.5),
        _rec("s2", "truck-7", "vservice", date=iso(-10), type="Brakes", vendor="Fleet Garage", nextDue=iso(150), cost=187.5),
    )
    yield


def _run(tool, user, **args):
    """The call as the server would make it: its own check of the arguments first."""
    had = T.BY_NAME.get(tool)
    T.BY_NAME[tool] = next(t for t in A.READ_TOOLS if t["name"] == tool)
    try:
        assert T.check_args(tool, args) == ""
    finally:
        T.BY_NAME.pop(tool) if had is None else T.BY_NAME.update({tool: had})
    with database.SessionLocal() as db:
        return A.RUN[tool](args, dict(user), db)


def _refused(tool, user, **args):
    with pytest.raises(HTTPException) as e:
        _run(tool, user, **args)
    return e.value


def test_the_tools_fit_the_servers_schema_rules():
    assert A.READS == set(A.RUN) == {"find_properties", "get_property", "property_records", "property_dates"}
    for t in A.READ_TOOLS:
        s = t["inputSchema"]
        assert s["type"] == "object" and s["additionalProperties"] is False and isinstance(s["required"], list)
        assert t["annotations"] == {"readOnlyHint": True, "destructiveHint": False, "idempotentHint": True, "openWorldHint": False}
        for rule in s["properties"].values():
            assert rule["type"] in ("string", "integer")
            assert ("minLength" in rule and "maxLength" in rule) if rule["type"] == "string" else "minimum" in rule
        assert "\u2014" not in json.dumps(t, ensure_ascii=False)


def test_without_asset_management_every_tool_is_hidden_and_refused():
    with database.SessionLocal() as db:
        assert A.hidden(A.READS | {"whoami"}, BO, db) == A.READS       # a manager's tier opens nothing here
        assert A.hidden(A.READS, ANA, db) == set() == A.hidden(A.READS, OFFICER, db)
        assert A.hidden({"whoami"}, BO, db) == set()
    for tool, args in (("find_properties", {}), ("get_property", {"property": "temecula"}),
                       ("property_records", {"property": "temecula", "collection": "warranties"}), ("property_dates", {})):
        e = _refused(tool, BO, **args)
        assert e.status_code == 403 and e.detail == A.NO_ASSETS


def test_a_private_asset_is_an_officers_alone():
    assert "secret" not in {r["id"] for r in _run("find_properties", ANA, limit=50)["assets"]}
    for ref in ("secret", "Greens Hidden Ranch", "hidden ranch"):
        e = _refused("get_property", ANA, property=ref)
        assert e.status_code == 404 and e.detail == "Property not found"
    assert _refused("property_records", ANA, property="secret", collection="warranties").status_code == 404
    assert "Barn Roof" not in json.dumps(_run("property_dates", ANA, days=365))
    got = _run("get_property", OFFICER, property="hidden ranch")
    assert got["id"] == "secret" and got["private"] is True and got["state"] == "TX"
    assert "Barn Roof" in json.dumps(_run("property_dates", OFFICER))


def test_scope_rows_narrow_and_the_trash_is_not_read():
    assert [r["id"] for r in _run("find_properties", CY)["assets"]] == ["austin"]
    e = _refused("get_property", CY, property="temecula")
    assert (e.status_code, e.detail) == (404, "Property not found")
    assert _refused("get_property", CY, property="no-such-id").detail == e.detail      # the same words either way
    assert _run("property_dates", CY, days=365)["dates"] == []
    assert _refused("get_property", OFFICER, property="gone").status_code == 404
    assert "gone" not in {r["id"] for r in _run("find_properties", OFFICER, limit=50)["assets"]}


def test_find_by_words_in_any_order_and_by_kind_state_and_stage():
    assert [r["id"] for r in _run("find_properties", ANA, query="riverside PRIYA renovation main")["assets"]] == ["temecula"]
    assert [r["id"] for r in _run("find_properties", ANA, query="texas lee")["assets"]] == ["austin"]
    assert _run("find_properties", ANA, query="temecula nowhere")["total"] == 0
    assert [r["id"] for r in _run("find_properties", ANA, kind="vehicle")["assets"]] == ["truck-7"]
    assert [r["id"] for r in _run("find_properties", ANA, state="California")["assets"]] == ["temecula", "temecula-yard"]
    assert [r["id"] for r in _run("find_properties", ANA, state="tx")["assets"]] == ["austin"]
    assert [r["id"] for r in _run("find_properties", ANA, stage="stabilized")["assets"]] == ["temecula"]
    first = _run("find_properties", ANA, limit=1)
    assert first["total"] == 4 and first["next_offset"] == 1 and len(first["assets"]) == 1
    assert _run("find_properties", ANA, limit=50, offset=3)["next_offset"] is None
    row = _run("find_properties", ANA, query="temecula main")["assets"][0]
    assert row == {"id": "temecula", "name": "Greens Temecula", "kind": "property", "type": "Self-Storage",
                   "stage": "Stabilized - Renovation", "address": "41000 Main St", "city": "Temecula", "state": "CA",
                   "zip": "92590", "county": "Riverside", "company": "Greens Storage", "assetManager": "Priya Shah"}


def test_get_by_id_or_name_and_an_ambiguous_name_is_refused_with_the_candidates():
    got = _run("get_property", ANA, property="Greens Temecula")          # the exact name wins over "Greens Temecula Yard"
    assert got["id"] == "temecula" and got["parcels"] == ["Greens Temecula Yard"]
    assert got["facts"]["nrsf"] == 45000 and got["facts"]["unitsTotal"] == 410 and got["facts"]["insCarrier"] == "Acme Mutual"
    assert got["facts"]["insExpiration"] == iso(40) and got["facts"]["taxDue"] == f"{iso(-12)}, {iso(100)}"
    assert got["about"] == {"Current Use": "Self storage"}
    assert got["records"] == {"maintenance": 1, "documents": 1, "warranties": 1, "inspections": 1, "utilities": 1,
                              "ahj": 1, "vendors": 1, "permits": 3, "timeline": 1}
    assert got["connectedTo"] == {"cubbyFacility": "Greens Storage Temecula", "workSites": ["Temecula Office"]}
    assert got["photos"] == 2 and "(amount left out)" in got["facts"]["notes"] and "(phone left out)" in got["facts"]["notes"]
    yard = _run("get_property", ANA, property="temecula-yard")
    assert yard["parcelOf"] == "Greens Temecula" and yard["address"] == "41000 Main St" and yard["connectedTo"] == {}
    truck = _run("get_property", ANA, property="truck 7")
    assert truck["facts"]["vin"] == "1FTFW1E50NFA00001" and truck["facts"]["plate"] == "8ABC123"
    assert truck["records"] == {"vservice": 2, "odometer": 0, "vdocs": 0}
    e = _refused("get_property", ANA, property="greens")
    assert e.status_code == 409
    for name in ("Greens Austin (id austin)", "Greens Temecula (id temecula)", "Greens Temecula Yard (id temecula-yard)"):
        assert name in e.detail
    assert "Hidden Ranch" not in e.detail and "Old Lot" not in e.detail


def test_records_hand_over_the_allowed_fields_only():
    w = _run("property_records", ANA, property="temecula", collection="warranties")
    assert w["total"] == 1 and w["rows"] == [{"scope": "Roof", "party": "RoofCo", "expiration": iso(30),
                                              "coverage": "20 year membrane.", "files": 1}]
    mt = _run("property_records", ANA, property="temecula", collection="maintenance")["rows"][0]
    assert mt["vendor"] == "CoolAir" and "cost" not in mt and mt["date"] == iso(-20)
    assert mt["notes"] == ("Paid (amount left out) by check. Call (phone left out) or (email left out), "
                           "see (link left out)")
    permits = _run("property_records", ANA, property="temecula", collection="permits")
    assert permits["total"] == 3 and permits["rows"][0] == {"Permit / Approval": "Grading", "Status": "Open", "Expiration": iso(20)}
    assert _run("property_records", ANA, property="temecula", collection="utilities")["rows"] == [
        {"service": "Electric", "provider": "SoCal Power"}]
    assert _run("property_records", ANA, property="temecula", collection="ahj")["rows"] == [
        {"authority": "Fire Marshal", "jurisdiction": "City of Temecula", "renewalDate": iso(400)}]
    log = _run("property_records", ANA, property="truck-7", collection="vservice", limit=1)
    assert log["rows"][0]["type"] == "Brakes" and log["next_offset"] == 1          # the newest service first
    long = "x" * 2000
    _add(_rec("m2", "austin", "maintenance", date=iso(-1), notes=long))
    assert len(_run("property_records", ANA, property="austin", collection="maintenance")["rows"][0]["notes"]) < 620


def test_dates_come_soonest_first_inside_the_window():
    out = _run("property_dates", ANA)
    assert out["today"] == TODAY.isoformat() and out["through"] == iso(60)
    got = [(d["assetId"], d["what"], d["name"], d["days"]) for d in out["dates"]]
    # What is coming up leads, soonest first; what lapsed follows, the most recent first (Neil, 12/26/2026) -
    # and a loan's maturity is in it as a date, never its number or amount.
    assert got == [
        ("temecula", "Loan maturity", "", 10),
        ("temecula", "Permit expiration", "Grading", 20),          # not the finaled one, nor the one a year gone
        ("temecula", "Warranty expiration", "Roof", 30),
        ("temecula", "Insurance policy expiration", "", 40),
        ("temecula", "Contract end", "GateCo", 45),
        ("temecula", "Maintenance follow-up due", "HVAC", 55),
        ("temecula", "Inspection due", "Fire Sprinkler", -3),
        ("truck-7", "Registration expiration", "", -5),
        ("temecula", "Property tax due", "", -12),
    ]
    assert out["pastDue"] == 3 and out["total"] == 9 and out["next_offset"] is None
    assert out["dates"][6] == {"asset": "Greens Temecula", "assetId": "temecula", "collection": "inspections",
                               "what": "Inspection due", "name": "Fire Sprinkler", "date": iso(-3), "days": -3}
    wide = [(d["what"], d["days"]) for d in _run("property_dates", ANA, days=365)["dates"]]
    assert ("Vendor insurance certificate expiration", 90) in wide and ("Property tax due", 100) in wide
    assert ("Next service due", 150) in wide and not any(w == "Next service due" and n < 0 for w, n in wide)
    assert ("Agency renewal due", 400) not in wide
    one = _run("property_dates", ANA, property="Truck 7", days=10)
    assert [(d["what"], d["days"]) for d in one["dates"]] == [("Registration expiration", -5)]
    assert len(_run("property_dates", ANA, limit=2)["dates"]) == 2


def test_nothing_that_must_stay_in_nexus_leaves_by_any_tool():
    out = [_run("find_properties", OFFICER, limit=50), _run("property_dates", OFFICER, days=365)]
    ids = [r["id"] for r in out[0]["assets"]]
    assert set(ids) == {"temecula", "temecula-yard", "austin", "secret", "truck-7"}
    for pid in ids:
        out.append(_run("get_property", OFFICER, property=pid))
        out += [_run("property_records", OFFICER, property=pid, collection=c, limit=50) for c in A.COLLECTIONS]
    text = json.dumps(out, default=str)
    for word in NEVER:
        assert word not in text, word
    for word in ("RoofCo", "GateCo", "SoCal Power", "1FTFW1E50NFA00001", "8ABC123", "Replaced the compressor."):
        assert word in text, word                                   # a vendor's name, a plate and a VIN are fine


def test_a_call_reads_each_thing_once_however_many_assets_there_are():
    from sqlalchemy import event
    sent = []

    def note(conn, cursor, statement, *rest):
        sent.append(statement)
    event.listen(database.engine, "before_cursor_execute", note)

    def count(tool, **args):
        sent.clear()
        _run(tool, ANA, **args)
        return len([q for q in sent if q.lstrip().upper().startswith("SELECT")])

    before = [count("find_properties", limit=50), count("property_dates", days=365), count("get_property", property="temecula")]
    _add(*[_asset(f"lot-{n}", f"Lot {n}", "Sam Lee", state="CA", insExpiration=iso(n)) for n in range(40)],
         *[_rec(f"lw-{n}", f"lot-{n}", "warranties", scope="Fence", expiration=iso(n)) for n in range(40)])
    after = [count("find_properties", limit=50), count("property_dates", days=365), count("get_property", property="temecula")]
    event.remove(database.engine, "before_cursor_execute", note)
    assert before == after and max(after) <= 9, (before, after)


def test_a_code_or_an_account_number_typed_in_a_note_never_leaves():
    """12/28/2026: the fields were left out, but the same numbers typed in a note were not."""
    _add(_rec("u9", "austin", "utilities", service="Water", provider="City Water",
              notes="Gate code 8842#. Acct 88213-7, meter #55512. Bid 1,250,000 USD. Unit 1204 is 10x20, read 12/20/2026."))
    note = _run("property_records", ANA, property="austin", collection="utilities")["rows"][0]["notes"]
    assert not any(n in note for n in ("8842", "88213", "55512", "1,250,000"))
    assert "Unit 1204 is 10x20, read 12/20/2026." in note
