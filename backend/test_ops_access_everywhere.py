"""A facility access rule limits EVERYTHING in Operations (Neil, 12/27/2026:
"Yes" to "everything, not only tenant details"): figures, reports, exports,
emailed files, rates and rent changes (ops_access.reached / limit / by_reach).

One person may see Temecula (fac_a) only; Murrieta (fac_b) and the CubeSmart
store in Austin are not theirs. Every route that names a facility, or a
record of one, answers 404 for the others - the same words as a facility that
does not exist - and every list leaves them out. Throwaway SQLite, nothing
leaves the test. Run alone: python -m pytest test_ops_access_everywhere.py
"""
import atexit
import inspect
import os
import tempfile
from datetime import date

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"

import httpx  # noqa: E402
import pytest  # noqa: E402
from fastapi import FastAPI  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

import cubby  # noqa: E402
import database  # noqa: E402
import models  # noqa: E402
import ops_access  # noqa: E402
import ops_insights  # noqa: E402
import ops_report_builder as builder  # noqa: E402
import ops_report_schedules as schedules  # noqa: E402
import third_party  # noqa: E402
from auth import get_current_user  # noqa: E402
from routers import (facility_maintenance_map, facility_ops, ops_budget, ops_cma, ops_customer_map, ops_insights as insights_router,  # noqa: E402
                     ops_portfolio, ops_pricing_review, ops_rates, ops_reports, ops_revenue, ops_tenants,
                     third_party as tp_router, unit_map)

models.Base.metadata.create_all(bind=database.engine)
ROUTERS = (facility_maintenance_map.router, facility_ops.router, ops_cma.router, ops_customer_map.router,
           insights_router.router, ops_portfolio.router, ops_pricing_review.router, ops_rates.router, ops_reports.router,
           ops_revenue.router, unit_map.ops_router)
ME = "area.manager@greensglobal.com"
NOW = "2026-10-20T17:00:00+00:00"


@atexit.register
def _drop():
    database.engine.dispose()
    try:
        os.remove(_tmp.name)
    except OSError:
        pass


@pytest.fixture
def db(monkeypatch):
    def no_http(*a, **k):
        raise AssertionError("no HTTP in this test")
    monkeypatch.setattr(httpx, "post", no_http)
    s = database.SessionLocal()
    for t in reversed(models.Base.metadata.sorted_tables):
        s.execute(t.delete())
    for fid, name in (("fac_a", "Temecula"), ("fac_b", "Murrieta")):
        s.add(models.CubbyFacility(facility_id=fid, name=f"Greens Storage {name}", time_zone="America/Los_Angeles", enabled=True,
                                   data={"name": f"Greens Storage {name}"}, organization="Greens", synced_at=NOW))
        s.add(models.CubbyUnit(id=f"{fid}:u1", facility_id=fid, unit_id=f"{fid}_u1", unit_name="A1", data={"rentRoll": {
            "unitId": f"{fid}_u1", "unitName": "A1", "status": "RENTED", "standardRate": 15000, "monthlyRentalAmount": 10000,
            "customerId": f"{fid}_c", "customerName": f"Tenant of {name}", "pricingGroupName": "10x10", "width": 10, "depth": 10}}))
        s.add(models.OpsCompetitor(id=f"comp_{fid}", facility_id=fid, name=f"Rival {name}", active=True))
        s.add(models.OpsCmaChange(id=f"ch_{fid}", facility_id=fid, kind="rate", unit_type="10x10", status="approved"))
        s.add(models.OpsRevenueBatch(id=f"b_{fid}", facility_id=fid, facility_name=name, status="draft", effective_date="2026-12-01"))
        s.add(models.OpsTenantComment(id=f"cm_{fid}", facility_id=fid, text="x", author_email=ME))
    s.add(models.OpsAccessRule(id="r1", subject_type="person", subject_id=ME, facility_ids=["fac_a"], tenant_details=False))
    for em, st in ((ME, "active"), ("all@greensglobal.com", "active"), ("b.only@greensglobal.com", "active")):
        s.add(models.NexusEmployee(id=em, work_email=em, first_name=em, status=st))
    s.add(models.OpsAccessRule(id="r2", subject_type="person", subject_id="b.only@greensglobal.com", facility_ids=["fac_b"], tenant_details=False))
    from ops_budget_models import OpsBudgetFacility
    for slug, fid in (("site-a", "fac_a"), ("site-b", "fac_b")):              # Ops Budget keeps ids of its own
        s.add(OpsBudgetFacility(id=slug, name=slug, short_name=slug, cubby_facility_id=fid))
    s.commit()
    cubby.forget()
    ops_insights.forget()
    yield s
    s.close()


def client(level=3, email=ME):
    app = FastAPI()
    for r in (*ROUTERS, ops_budget.router, ops_tenants.router, tp_router.router):
        app.include_router(r)
    app.dependency_overrides[get_current_user] = lambda: {"email": email, "role": "manager", "level": level}
    return TestClient(app, raise_server_exceptions=False)


def test_every_operations_router_asks_the_rule():
    for r in ROUTERS:
        assert any(d.dependency is ops_access.reached for d in r.dependencies), r.prefix


def test_no_route_answers_about_a_facility_outside_the_rule(db):
    """Every route that takes a facility, called for Murrieta: a 404, before
    anything is read or done. A new route is covered the day it is added."""
    c, asked = client(), 0
    for r in ROUTERS:
        for route in r.routes:
            params = inspect.signature(route.endpoint).parameters
            name = next((p for p in ("facility_id", "facility") if p in params), "")
            if not name or "{" in route.path:
                continue
            method = sorted(route.methods)[0]
            got = c.request(method, route.path, params={name: "fac_b", "unit_type": "10x10", "customer_id": "fac_b_c", "unit": "A1", "unit_id": "fac_b_u1"})
            assert got.status_code == 404, (method, route.path, got.status_code, got.text[:200])
            asked += 1
    assert asked >= 14


@pytest.mark.parametrize("method,path,body", [
    ("PUT", "/facility-ops/rates/draft", {"facility_id": "fac_b", "unit_type": "10x10", "proposed": 100}),
    ("POST", "/facility-ops/cma/review/apply", {"facility_id": "fac_b", "request_id": "12345678", "rates": ["10x10"], "approver_role": "ops_manager"}),
    ("POST", "/facility-ops/cma/review/reject", {"facility_id": "fac_b", "rates": ["10x10"]}),
    ("POST", "/facility-ops/cma/changes/ch_fac_b/withdraw", None),
    ("POST", "/facility-ops/cma/changes/ch_fac_b/revert", None),
    ("POST", "/facility-ops/cma/changes/ch_fac_b/entered", None),
    ("POST", "/facility-ops/cma/competitors/comp_fac_b/close", {"closed": True}),
    ("DELETE", "/facility-ops/market/competitors/comp_fac_b", None),
    ("POST", "/facility-ops/market/rates", {"competitor_id": "comp_fac_b", "width": 10, "depth": 10, "rate": 100}),
    ("POST", "/facility-ops/revenue/preview", {"facility_id": "fac_b", "scope": {"type": "unit_type", "unitType": "10x10"}, "effective_date": "2027-02-01"}),
    ("GET", "/facility-ops/revenue/batches/b_fac_b", None),
    ("POST", "/facility-ops/revenue/batches/b_fac_b/status", {"status": "approved"}),
    ("GET", "/facility-ops/revenue/batches/b_fac_b/letters.pdf", None),
    ("GET", "/facility-ops/revenue/batches/b_fac_b/export", None),
    ("POST", "/facility-ops/revenue/tenant-comments/cm_fac_b/withdraw", None),
    ("POST", "/facility-ops/revenue/tenant-comments", {"facility_id": "fac_b", "key": "x", "text": "y"}),
    ("POST", "/facility-ops/site-map/customer-link", {"facility_id": "fac_b", "unit": "A1"}),
])
def test_nothing_is_changed_or_read_through_a_record_of_another_facility(db, method, path, body):
    r = client().request(method, path, json=body)
    assert r.status_code == 404 and r.json()["detail"] == ops_access.NOT_HERE, r.text
    db.expire_all()
    assert db.get(models.OpsCmaChange, "ch_fac_b").status == "approved"
    assert db.get(models.OpsRevenueBatch, "b_fac_b").status == "draft"
    assert db.get(models.OpsCompetitor, "comp_fac_b").active


def test_lists_and_totals_leave_the_others_out(db):
    c = client()
    assert [f["id"] for f in c.get("/facility-ops/summary").json()["facilities"]] == ["fac_a"]
    assert {r["facilityId"] for r in c.get("/facility-ops/lookup?q=tenant").json()["results"]} == {"fac_a"}
    rows = c.get("/facility-ops/report/rent-roll").json()["rows"]
    assert [r[6] for r in rows] == ["Tenant of Temecula"]
    run = c.get("/ops-reports/run/rent-roll").json()
    assert run["facilityIds"] == ["fac_a"] and "Murrieta" not in str(run)
    assert c.get("/ops-reports/run/rent-roll?facility_ids=fac_b").status_code == 404
    assert c.get("/ops-reports/run/rent-roll?facility_ids=fac_a,fac_b").json()["facilityIds"] == ["fac_a"]
    assert "Murrieta" not in c.get("/ops-reports/export/rent-roll?format=csv").text
    assert c.get("/ops-reports/export/rent-roll?format=csv&facility_ids=fac_b").status_code == 404
    spec = {"dataset": "units", "dimensions": ["facility"], "measures": [{"id": "n", "agg": "count"}], "facilities": []}
    built = c.post("/ops-reports/builder/run", json={"spec": spec})
    assert built.status_code == 200 and "Temecula" in built.text and "Murrieta" not in built.text
    board = c.get("/facility-ops/portfolio").json()
    assert "Murrieta" not in str(board) and "Temecula" in str(board)
    ins = c.get("/facility-ops/insights").json()
    assert [f["id"] for f in ins["facilities"]] == ["fac_a"] and [r["facilityId"] for r in ins["overview"]["rows"]] == ["fac_a"]
    assert [b["id"] for b in c.get("/facility-ops/revenue/batches").json()["batches"]] == ["b_fac_a"]
    assert [f["id"] for f in c.get("/ops-budget/facilities").json()["facilities"]] == ["site-a"]
    assert c.get("/ops-budget?facility=site-a").status_code == 200
    assert c.get("/ops-budget?facility=site-b").status_code == 404 and c.get("/ops-budget/trend?facility=site-b").status_code == 404
    assert c.get("/third-party/ops-facilities").json()["facilities"] == [] and c.get("/third-party/properties").json() == []
    assert "Murrieta" not in c.get("/facility-ops/customer-map").text


def test_the_shared_copy_is_not_narrowed_for_the_next_person(db):
    client().get("/facility-ops/summary")
    client().get("/facility-ops/insights")
    whole = client(email="all@greensglobal.com")                                 # no rule: every facility, as before
    assert len(whole.get("/facility-ops/summary").json()["facilities"]) == 2
    assert len(whole.get("/facility-ops/insights").json()["facilities"]) == 2
    assert len(whole.get("/ops-reports/run/rent-roll").json()["facilityIds"]) == 2
    assert whole.get("/facility-ops/revenue/batches/b_fac_b").status_code == 200
    assert client(level=4).get("/facility-ops/revenue/batches/b_fac_b").status_code == 200    # an Administrator: never limited


def test_a_saved_or_scheduled_report_never_names_another_facility(db):
    c = client()
    spec = {"dataset": "units", "dimensions": ["facility"], "measures": [{"id": "n", "agg": "count"}], "facilities": ["fac_b"]}
    assert c.post("/ops-reports/saved", json={"name": "Mine", "spec": spec}).status_code == 404
    body = {"name": "Mine", "kind": "rent-roll", "facilityIds": ["fac_b"], "recipients": [ME], "frequency": "weekly", "day": 0, "hour": 7}
    assert c.post("/ops-reports/schedules", json=body).status_code == 404
    assert c.post("/ops-reports/schedules", json={**body, "facilityIds": ["fac_a"]}).status_code == 201


def _mail(monkeypatch, fail_on=None):
    import graph_mail
    sent = []

    def send(**kw):
        if fail_on and fail_on in kw["to"]:
            raise graph_mail.GraphMailError("mailbox full")
        sent.append(kw)
        return {}
    monkeypatch.setattr(graph_mail, "send_mail", send)
    return sent


def test_an_emailed_report_carries_only_what_each_person_may_see(db, monkeypatch):
    sent = _mail(monkeypatch)
    row = models.OpsReportSchedule(id="s1", owner_email="all@greensglobal.com", name="Rent Roll", kind="rent-roll", facility_ids=[],
                                   period={}, options={}, format="csv", frequency="weekly", day=0, hour=7, active=True,
                                   recipients=[ME, "all@greensglobal.com", "b.only@greensglobal.com"])
    out = schedules.send(row, today=date(2026, 10, 20))
    by = {tuple(m["to"]): m["attachments"][0][2].decode("utf-8-sig") for m in sent}
    assert len(sent) == 3 and sorted(out["to"]) == sorted(row.recipients)
    assert "Murrieta" not in by[(ME,)] and "Tenant of Temecula" in by[(ME,)]
    assert "Temecula" not in by[("b.only@greensglobal.com",)] and "Tenant of Murrieta" in by[("b.only@greensglobal.com",)]
    assert all(x in by[("all@greensglobal.com",)] for x in ("Tenant of Temecula", "Tenant of Murrieta"))
    # Its owner is limited: nobody gets more through it than its owner sees.
    sent.clear()
    row.owner_email = ME
    out = schedules.send(row, today=date(2026, 10, 20))
    assert out["to"] == [ME, "all@greensglobal.com"] and len(sent) == 1
    assert "Murrieta" not in sent[0]["attachments"][0][2].decode("utf-8-sig")


def test_a_saved_report_is_emailed_the_same_way_and_never_twice(db, monkeypatch):
    sent = _mail(monkeypatch, fail_on="all@greensglobal.com")
    spec = {"dataset": "units", "dimensions": ["facility"], "measures": [{"id": "n", "agg": "count"}], "facilities": []}
    spec = builder.validate(spec)
    row = models.OpsSavedReport(id="r", owner_email="all@greensglobal.com", name="Units", spec=spec, recipients=[ME, "all@greensglobal.com"])
    out = builder.send_report(db, row)
    assert [m["to"] for m in sent] == [[ME]] and "Murrieta" not in sent[0]["html"]
    assert "Not sent to all@greensglobal.com" in out["error"]                      # said, not sent again to everyone


def test_a_rule_can_name_a_store_another_operator_runs(db):
    third_party.ensure_seeded(db)
    tp = next(iter(ops_tenants._other_stores(db)))
    admin = client(level=4, email="admin@greensglobal.com")
    assert tp in {f["id"] for f in admin.get("/facility-ops/access").json()["facilities"]}
    r = admin.put("/facility-ops/access", json={"subjectType": "person", "subjectId": "all@greensglobal.com", "facilityIds": [tp]})
    assert r.status_code == 200 and r.json()["rule"]["facilityIds"] == [tp]
    rule = db.get(models.OpsAccessRule, "r1")
    rule.facility_ids = [tp]
    db.commit()
    c = client()
    assert [f["id"] for f in c.get("/third-party/ops-facilities").json()["facilities"]] == [tp]
    assert c.get("/facility-ops/summary").json()["facilities"] == []
    assert c.get("/ops-reports/run/rent-roll").status_code == 404                 # reports read Cubby only
