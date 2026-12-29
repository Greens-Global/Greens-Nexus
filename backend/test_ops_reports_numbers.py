"""Operations > Reports: the figures the 12/27/2026 review found wrong
(docs/reviews/Operations-Review-2026-12-27.md, B3, B6 - B11, D8). Same
throwaway SQLite, made-up tenants and faked Cubby as test_ops_reports.py.
Run alone: python -m pytest test_ops_reports_numbers.py"""
import pytest

import cubby
import models
import ops_report_builder as builder
import ops_report_export as export
import ops_reports
import test_ops_reports as base
from database import SessionLocal


def _receivable(uid, cid, name, cents, n=""):
    return models.CubbyReceivable(id=f"fac_a:{uid}:{cid}{n}", facility_id="fac_a", unit_id=uid, customer_id=cid, total_cents=cents,
                                  data={"unitName": uid.upper(), "customerName": name, "pricingGroupName": "10x10 Standard",
                                        "ranges": [{"range": "RANGE_120_PLUS", "amount": cents}]})


def _extra():
    """Two tenants who left still owe (one on a rented unit, one on an empty
    one), and Temecula has 4 mailboxes (1 rented) and a switched-off record."""
    db = SessionLocal()
    try:
        db.add(_receivable("a2", "cust_old", "Olga Former", 45000))
        db.add(_receivable("a3", "cust_9", "Gone Tenant", 30000))
        rows = [("m1", "RENTED", "0' x 3' mailbox")] + [(f"m{i}", "UNRENTABLE", "0' x 3' mailbox") for i in (2, 3, 4)] + [
            ("x1", "UNRENTABLE", "0' x 0' Deactivated")]
        for uid, status, group in rows:
            rr = base._rr(uid, uid.upper(), status, f"cust_{uid}" if status == "RENTED" else "", "Mo Box" if status == "RENTED" else "",
                          500 if status == "RENTED" else 0, street=500, w=0, d=3, group=group, autoPayEnabled=True)
            db.add(models.CubbyUnit(id=f"fac_a:{uid}", facility_id="fac_a", unit_id=uid, unit_name=uid.upper(), status=status,
                                    customer_id=rr["customerId"], data={"rentRoll": rr, "unit": {"unitId": uid, "name": uid.upper()}}))
        l1 = db.get(models.CubbyRental, "fac_a:lease_1")
        l1.data = {**l1.data, "coverage": {"coverageType": "PRIVATE_POLICY"}}
        db.commit()
    finally:
        db.close()


@pytest.fixture
def client(monkeypatch):
    base._seed()
    _extra()
    monkeypatch.setenv("CUBBY_API_KEY", "test-key-not-real")
    monkeypatch.setattr(cubby, "_facility_today", lambda fac: base.TODAY)
    monkeypatch.setattr(ops_reports, "_cubby", base.FakeCubby())
    return base._client()


def _run(client, kind, **params):
    r = client.get(f"/ops-reports/run/{kind}", params=params)
    assert r.status_code == 200, (kind, r.text)
    return r.json()


def _headline(out):
    return {s["label"]: s["value"] for s in out["summary"]}


# ── B3: a balance belongs to whoever owes it ─────────────────────────────────

def test_a_former_tenants_debt_is_its_own_line_and_the_rent_roll_ties_to_aged_receivables(client):
    roll = _run(client, "rent-roll", facility_id="fac_a")
    aged = _run(client, "aged-receivables", facility_id="fac_a")
    bea = next(r for r in roll["rows"] if r["tenant"] == "Bea Lowe")
    assert bea["balance"] == 0 and bea["status"] == "Rented"                    # not Olga's $450
    former = {r["tenant"]: r for r in roll["rows"] if r["status"] == "Former Tenant"}
    assert {k: (v["unit"], v["balance"], v["rent"], v["street"]) for k, v in former.items()} == {
        "Olga Former": ("A2", 45000, None, None), "Gone Tenant": ("A3", 30000, None, None)}
    assert roll["totals"]["balance"] == aged["totals"]["total"] == 95108 + 75000
    assert _headline(roll)["Of That, Former Tenants"] == 75000 and len(roll["summary"]) <= 6
    only = _run(client, "rent-roll", facility_id="fac_a", occupiedOnly="true")
    assert {r["status"] for r in only["rows"]} == {"Rented"} and any("$750.00" in n for n in only["notes"])


def test_added_columns_never_give_a_former_tenant_the_new_tenants_facts(client):
    out = _run(client, "aged-receivables", facility_id="fac_a", addColumns="balanceDue,monthlyRent,tenantName,unitSize")
    olga = next(r for r in out["rows"] if r["tenant"] == "Olga Former")
    assert (olga["p_balanceDue"], olga["p_monthlyRent"], olga["p_tenantName"], olga["p_unitSize"]) == (45000, None, None, "10x20")
    roll = _run(client, "rent-roll", facility_id="fac_a", addColumns="balanceDue,streetRate")
    assert roll["totals"]["p_balanceDue"] == roll["totals"]["balance"]
    assert roll["totals"]["p_streetRate"] == roll["totals"]["street"]          # a unit's rate counted once


def test_the_unit_page_and_the_builder_split_the_balance(client):
    u = client.get("/ops-reports/unit", params={"facility_id": "fac_a", "unit_id": "a2"}).json()
    assert u["balance"] == 0 and u["formerBalances"] == [{"customerId": "cust_old", "tenant": "Olga Former", "total": 45000}]
    spec = {"dataset": "units", "dimensions": ["facility"], "facilities": ["fac_a"],
            "measures": [{"id": "now", "agg": "sum", "field": "balance"}, {"id": "gone", "agg": "sum", "field": "former_balance"}]}
    t = client.post("/ops-reports/builder/run", json={"spec": spec}).json()["totals"]
    assert (t["now"], t["gone"]) == (95108, 75000)


# ── B6: one occupancy ────────────────────────────────────────────────────────

def test_occupancy_is_rented_storage_out_of_rentable_in_every_report(client):
    # Temecula: 4 storage units - 2 rented, 1 vacant, 1 off market - and 4 mailboxes.
    for kind in ("management-summary", "facility-portfolio"):
        row = _run(client, kind, facility_id="fac_a", start="2026-10-01", end="2026-10-15")["rows"][0]
        assert (row["units"], row["rented"], row["off"], row["occ"]) == (4, 2, 1, 66.7), kind
        assert row["autoPay"] == 66.7, kind                                     # tenants, the mailbox one included: 2 of 3
        assert row["rentRoll"] == 35500, kind
    assert _headline(_run(client, "rent-roll", facility_id="fac_a"))["Unit Occupancy"] == 66.7
    occ = _run(client, "occupancy-statistics", facility_id="fac_a")
    h = _headline(occ)
    assert (h["Storage Units"], h["Rented"], h["Unit Occupancy"]) == (4, 2, 66.7)
    box = next(r for r in occ["rows"] if "mailbox" in r["type"])
    assert (box["units"], box["rented"], box["occ"]) == (4, 1, 25.0)            # of all its mailboxes
    assert not any("Deactivated" in r["type"] for r in occ["rows"])             # not a unit anyone can rent
    assert any("rentable" in n for n in occ["notes"])
    hist = _run(client, "historical-management-summary", facility_id="fac_a", start="2026-09-01", end="2026-10-15")["rows"]
    assert (hist[-1]["units"], hist[-1]["occupied"], hist[-1]["occ"]) == (3, 2, 66.7)
    assert not any(r["type"].endswith("Deactivated") for r in _run(client, "vacant-units", facility_id="fac_a")["rows"])
    gross = next(r for r in _run(client, "gross-potential", facility_id="fac_a")["rows"] if r["type"] == "10x10 Standard")
    assert gross["occ"] == 50.0


def test_the_builder_can_leave_mailboxes_and_off_market_units_out_of_occupancy(client):
    spec = {"dataset": "units", "dimensions": ["facility"], "facilities": ["fac_a"],
            "filters": [{"dimension": "unit_class", "values": ["Self Storage", "Vehicle Storage", "Non-Standard"]}],
            "measures": [{"id": "occupied", "agg": "sum", "field": "occupied"}, {"id": "rentable", "agg": "sum", "field": "rentable"}],
            "formulas": [{"id": "occ", "label": "Occupancy", "expr": "occupied / rentable", "format": "pct"}]}
    assert round(client.post("/ops-reports/builder/run", json={"spec": spec}).json()["totals"]["occ"], 1) == 66.7


# ── B7 - B9: money counted once ──────────────────────────────────────────────

def test_payment_detail_totals_only_money_that_came_in(client):
    out = _run(client, "payment-detail", start="2026-10-01", end="2026-10-15")
    declined = next(r for r in out["rows"] if r["paymentId"] == "p3")
    assert declined["amount"] == 15000 and declined["received"] is None
    assert out["totals"] == {"received": 35000} and _headline(out)["Received"] == 35000
    csv_total = export.to_csv(out).strip().splitlines()[-1]
    assert "350.00" in csv_total and "500.00" not in csv_total


def _cash(*lines):
    return {"entries": [{"id": str(i), "journalEntryId": j, "paymentTime": f"2026-10-0{1 + i % 9}T10:00:00", "amount": a,
                         "direction": "CREDIT", "account": acct, "details": {"description": d}} for i, (j, acct, a, d) in enumerate(lines)]}


def test_receipts_by_tax_counts_a_payment_once(client, monkeypatch):
    monkeypatch.setattr(base, "GL_CASH", _cash(
        ("j1", "RENT", 12000, ""), ("j1", "TAX_LOCAL", 50, "1%"), ("j1", "TAX_LOCAL", 50, "1%"), ("j1", "TAX_STATE", 870, "7.25%"),
        ("j2", "RENT", 5000, "")))
    out = _run(client, "receipts-by-tax-category", facility_id="fac_a", start="2026-10-01", end="2026-10-15")
    by = {r["tax"]: r for r in out["rows"]}
    assert (by["Local Tax"]["taxable"], by["Local Tax"]["collected"], by["Local Tax"]["payments"]) == (12000, 100, 1)
    assert by["State Tax"]["taxable"] == 12000
    h = _headline(out)
    assert (h["Receipts Taxed"], h["Receipts Not Taxed"], h["Tax Collected"]) == (12000, 5000, 970)
    assert out["totals"]["payments"] == 2


def test_ledger_totals_and_filters_count_every_line_not_only_the_listed_ones(client, monkeypatch):
    monkeypatch.setattr(base, "GL_CASH", _cash(*[(f"j{i}", "RENT" if i % 2 else "FEES", 100, "") for i in range(10)]))
    monkeypatch.setattr(ops_reports, "MAX_ROWS", 4)
    out = _run(client, "general-ledger-cash", facility_id="fac_a", start="2026-10-01", end="2026-10-15")
    assert len(out["rows"]) == 4 and out["totals"]["credit"] == 1000
    assert _headline(out) == {"Lines": 10, "Debits": 0, "Credits": 1000}
    assert any("first 4 of 10 lines" in n for n in out["notes"])
    fees = _run(client, "general-ledger-cash", facility_id="fac_a", start="2026-10-01", end="2026-10-15",
                filters='{"account": {"values": ["Fees"]}}')
    assert fees["totals"]["credit"] == 500                                     # all five, not the ones in the first four


# ── B10, B11, D8 ─────────────────────────────────────────────────────────────

def test_a_lead_lands_on_the_facilitys_own_day(client):
    db = SessionLocal()
    try:
        db.add(models.CubbyLead(id="fac_a:l9", facility_id="fac_a", lead_id="l9", customer_id="cust_l", status="NEW",
                                created_at="2026-10-01T02:30:00Z", data={"source": "WEBSITE"}))      # 09/30, 7:30 PM in California
        db.commit()
    finally:
        db.close()
    october = _run(client, "leads-activity", facility_id="fac_a", start="2026-10-01", end="2026-10-15")["rows"]
    september = _run(client, "leads-activity", facility_id="fac_a", start="2026-09-01", end="2026-09-30")["rows"]
    assert len(october) == 2 and [r["created"] for r in september] == ["2026-09-30"]


def test_the_coverage_column_names_a_private_policy(client):
    rows = _run(client, "rent-roll", facility_id="fac_a", addColumns="coverage")["rows"]
    assert next(r for r in rows if r["tenant"] == "Ada Sample")["p_coverage"] == "Private Policy"


@pytest.mark.parametrize("value,text", [(1234567, "1234567"), (1234567.5, "1234567.5"), (0.12345, "0.1235"), (-2.0, "-2"), (0, "0"),
                                        (-0.00001, "0"), (100, "100")])
def test_a_large_number_is_written_out_in_csv(value, text):
    res = {"columns": [{"key": "f", "label": "F", "type": "text"}, {"key": "n", "label": "N", "type": "num"}],
           "rows": [{"f": "x", "n": value}], "totals": {}}
    assert builder.to_csv(res).splitlines()[1] == f"x,{text}"
    assert export.to_csv(res).splitlines()[1] == f"x,{text}"
