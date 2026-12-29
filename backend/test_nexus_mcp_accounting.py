"""Accounting reports on the Nexus MCP server (nexus_mcp_accounting.py): read
only, by Accounting's own grant and entity access, every answer naming its
source, and never pay at line level.

The accounting app is faked (routers.accounting._acct_get_sync) - no network.
Throwaway SQLite.  python -m pytest test_nexus_mcp_accounting.py
"""
import json
import os
import tempfile
import uuid
from datetime import date

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"

import httpx  # noqa: E402
import pytest  # noqa: E402
from fastapi import HTTPException  # noqa: E402

import auth  # noqa: E402
import database  # noqa: E402
import models as m  # noqa: E402
import nexus_mcp_accounting as AC  # noqa: E402
import nexus_mcp_tools as T  # noqa: E402
from routers import accounting as A  # noqa: E402

ANA, LIM, NOPE = "ana@greensglobal.com", "lim@greensglobal.com", "nope@greensglobal.com"
GRANTS, CALLS, WORLD = {}, [], {}
ENTITIES = [{"code": "12000", "name": "Greens Global, Inc.", "parent_code": None},
            {"code": "15000", "name": "Greens Escondido, LLC.", "parent_code": None},
            {"code": "15900", "name": "Escondido Annex", "parent_code": "15000"},
            {"code": "90000", "name": "Family Trust", "parent_code": None}]
ENTRY, PAY_ENTRY, BLIND_ENTRY = (f"{n}1111111-2222-3333-4444-555555555555" for n in "123")


def _pnl(scale=1.0):
    return {"ok": True, "generated_at": "2026-12-27T10:00:00Z", "totals": {"net_income": 999},
            "sections": [{"key": "revenue", "accounts": [{"account_no": "41000", "title": "Rental Income", "amount": 1000.25 * scale},
                                                         {"account_no": "42000", "title": "Late Fees", "amount": 0}]},
                         {"key": "cogs", "accounts": [{"account_no": "51000", "title": "Merchant Fees", "amount": 100 * scale}]},
                         {"key": "expense", "accounts": [{"account_no": "61000", "title": "Salaries", "amount": 300 * scale},
                                                         {"account_no": "60500", "title": "Advertising", "amount": 50.1 * scale}]},
                         {"key": "other_income", "accounts": [{"account_no": "81100", "title": "Interest Income", "amount": 20 * scale}]},
                         {"key": "other_expense", "accounts": [{"account_no": "91000", "title": "Interest Expense", "amount": 70 * scale}]}]}


def _line(n, journal="APJ", **more):
    return {"line_id": f"l{n}", "entry_id": ENTRY, "entry_no": f"IA-{n}", "entry_date": "2026-11-0%dT00:00:00" % n, "doc": f"BILL-{n}",
            "journal": journal, "gl_code": "61000", "account_name": "Salaries", "memo": "", "description": f"Line {n}",
            "location": "15000", "location_name": "Greens Escondido, LLC.", "department": "100", "department_name": "Operations",
            "vendor_id": "V001", "vendor_name": "Acme Supply", "customer_id": "", "customer_name": "",
            "employee_id": "", "employee_name": "", "debit": 10.5 * n, "credit": 0, **more}


def _fake(path, params):
    CALLS.append((path.rsplit("/", 1)[-1], dict(params)))
    if WORLD.get("down"):
        raise WORLD["down"]
    if path.endswith("/reports/locations"):
        return {"ok": True, "entities": ENTITIES}
    if path.endswith("/books"):
        return {"ok": True, "books": [{"id": "accrual", "title": "Accrual", "kind": "standard"}, {"id": "cash", "title": "Cash", "kind": "standard"},
                                      {"id": "fmv", "title": "Fair Market Journal", "kind": "user", "journals": ["fmvca"]}]}
    if path.endswith("/reports/pnl"):
        return _pnl(1.0 if params["from"] == WORLD.get("cur_from", params["from"]) else 0.5)
    if path.endswith("/reports/balance-sheet"):
        return {"ok": True, "sections": [{"key": "asset", "accounts": [{"account_no": "10100", "title": "Operating", "amount": 500.5}]},
                                         {"key": "liability", "accounts": [{"account_no": "25000", "title": "Mortgage", "amount": -400}]},
                                         {"key": "equity", "accounts": [{"account_no": "", "title": "Current Year Earnings (2026)", "amount": -100.5}]}]}
    if path.endswith("/reports/trial-balance"):
        return {"ok": True, "totals": {"opening": 0, "debit": 30, "credit": 30, "closing": 0},
                "rows": [{"account_no": "61000", "title": "Salaries", "section": "expense", "opening": 5, "debit": 30, "credit": 0, "closing": 35},
                         {"account_no": "10100", "title": "Operating", "section": "asset", "opening": -5, "debit": 0, "credit": 30, "closing": -35},
                         {"account_no": "19999", "title": "Unused", "section": "asset", "opening": 0, "debit": 0, "credit": 0, "closing": 0}]}
    if path.endswith("/reports/cash-position"):
        return {"ok": True, "location": params.get("location"), "total": 100.25,
                "accounts": [{"gl_code": "10100", "account_name": "Operating", "balance": 100.25, "last_activity": "2026-12-20"}]}
    if path.endswith("/reports/buckets"):
        if params.get("by") == "month":
            return {"ok": True, "rows": [
                {"account_no": "41000", "title": "Rental Income", "section": "revenue", "bucket": "2026-10-01", "debit": 0, "credit": 400},
                {"account_no": "41000", "title": "Rental Income", "section": "revenue", "bucket": "2026-11-01", "debit": 10, "credit": 610},
                {"account_no": "61000", "title": "Salaries", "section": "expense", "bucket": "2026-11-01", "debit": 250, "credit": 0},
                {"account_no": "10100", "title": "Operating", "section": "asset", "bucket": "2026-11-01", "debit": 600, "credit": 0}]}
        return {"ok": True, "labels": {"V001": "Acme Supply", "V002": "Bolt Electric"}, "rows": [
            {"account_no": "60500", "title": "Advertising", "section": "expense", "bucket": "V001", "debit": 120.1, "credit": 20},
            {"account_no": "51000", "title": "Merchant Fees", "section": "cogs", "bucket": "V001", "debit": 50, "credit": 0},
            {"account_no": "20000", "title": "Accounts Payable", "section": "liability", "bucket": "V001", "debit": 0, "credit": 150.1},
            {"account_no": "62000", "title": "Repairs", "section": "expense", "bucket": "V002", "debit": 900, "credit": 0},
            {"account_no": "61000", "title": "Salaries", "section": "expense", "bucket": "", "debit": 300, "credit": 0}]}
    if path.endswith("/search"):
        rows = WORLD.get("lines") or [_line(1), _line(2, journal="PYRJ", description="Payroll 11/02 - Pat Private",
                                                      employee_id="E77", employee_name="Pat Private"),
                                      _line(3, memo="SSN 123-45-6789 acct 000123456789 rt 021000021"),
                                      # Pay off the payroll journal: a bonus accrual and a contractor's fee, each booked to a person.
                                      _line(6, journal="GJ", description="Bonus accrual Q4 - Pat Private", employee_id="E77", employee_name="Pat Private"),
                                      _line(7, journal="APJ", vendor_name="Pat Private", employee_name="Pat Private")]
        return {"ok": True, "rows": rows, "total": WORLD.get("total", 40), "debit": 420.0, "credit": 0}
    if path.endswith("/entry"):
        journal = {ENTRY: "APJ", PAY_ENTRY: "pyrj", BLIND_ENTRY: ""}[params["id"]]
        return {"ok": True, "entry": {"id": params["id"], "entry_no": "IA-9", "entry_date": "2026-11-03", "posted_at": "2026-11-04T08:00:00Z",
                                      "narration": "November bill for 987654321"},
                "lines": WORLD.get("entry_lines") or [
                    {"id": "x1", "line_no": 1, "gl_code": "60500", "account_name": "Advertising", "description": "Flyers", "location": "15000",
                     "location_name": "Greens Escondido, LLC.", "department": "100", "debit": 75.5, "credit": 0, "intacct_record_no": "r1"},
                    {"id": "x2", "line_no": 2, "gl_code": "20000", "account_name": "Accounts Payable", "description": "", "location": "15000",
                     "location_name": "Greens Escondido, LLC.", "debit": 0, "credit": 75.5, "intacct_record_no": "r2"}],
                "intacct": [{"record_no": "r1", "journal": journal, "batch_no": "B7", "doc": "BILL-9", "vendor_id": "V001", "vendor_name": "Acme Supply",
                             "memo": "Flyers", **(WORLD.get("entry_person") or {})}]}
    raise AssertionError(f"not faked: {path}")


def _u(email=ANA, level=1):
    return {"email": email, "role": {1: "employee", 5: "owner"}[level], "level": level}


@pytest.fixture(autouse=True)
def _world(monkeypatch):
    assert str(database.engine.url) == os.environ["DATABASE_URL"] == f"sqlite:///{_tmp.name}"   # never anyone else's tables
    m.Base.metadata.drop_all(bind=database.engine)
    m.Base.metadata.create_all(bind=database.engine)
    monkeypatch.setattr(auth, "_grants_for", lambda email, db: GRANTS.get(email, {}))
    auth.invalidate_role_cache()
    auth.invalidate_external_cache()
    GRANTS.clear()
    GRANTS.update({ANA: {"accounting": 1}, LIM: {"accounting": 1}, NOPE: {"tasks": 1}})
    CALLS.clear()
    WORLD.clear()
    A._ACCT_CACHE.clear()                      # the 5-minute keep is per process
    monkeypatch.setattr(A, "_ACCT_BASE", "http://accounting.invalid")
    monkeypatch.setattr(A, "_ACCT_KEY", "test-key")
    monkeypatch.setattr(A, "_acct_get_sync", _fake)
    monkeypatch.setattr(AC, "_today", lambda: date(2026, 12, 27))
    with database.SessionLocal() as db:
        db.add_all([m.NexusEmployee(id=e[:3], first_name=e[:3].title(), last_name="Test", work_email=e, status="active") for e in (ANA, LIM, NOPE)])
        db.add(m.NexusAccessScope(id=str(uuid.uuid4()), email=LIM, module_id="accounting", scope_type="ledger", scope_id="15000"))
        db.commit()
    yield


def _run(name, user=None, **args):
    with database.SessionLocal() as db:
        return AC.RUN[name](args, user or _u(), db)


def _refused(name, user=None, **args) -> HTTPException:
    with pytest.raises(HTTPException) as e:
        _run(name, user, **args)
    return e.value


def _asked(what):
    return [p for path, p in CALLS if path == what]


EVERY = {"accounting_entities": {}, "accounting_income_statement": {}, "accounting_balance_sheet": {}, "accounting_trial_balance": {},
         "accounting_cash_position": {}, "accounting_account_lines": {"account": "61000"}, "accounting_spend_by_vendor": {},
         "accounting_entry": {"id": ENTRY}}


def test_the_tools_are_read_only_and_fit_the_servers_validator(monkeypatch):
    assert AC.READS == set(AC.RUN) == set(EVERY)
    for t in AC.READ_TOOLS:
        assert t["annotations"] == {"readOnlyHint": True, "destructiveHint": False, "idempotentHint": True, "openWorldHint": False}
        schema = t["inputSchema"]
        assert schema["type"] == "object" and schema["additionalProperties"] is False
        assert set(schema["required"]) <= set(schema["properties"])
        for rule in schema["properties"].values():
            assert ("minLength" in rule and "maxLength" in rule) if rule["type"] == "string" else (rule["type"] == "integer" and "minimum" in rule)
            assert all(rule["minLength"] <= len(v) <= rule["maxLength"] for v in rule.get("enum") or [])
        monkeypatch.setitem(T.BY_NAME, t["name"], t)
    for name, args in EVERY.items():
        assert T.check_args(name, args) == ""
    ok = {"entities": "15000, Greens Global", "from": "2026-11-01", "to": "2026-11-30", "compare": "prior_period", "by": "total", "book": "cash"}
    assert T.check_args("accounting_income_statement", ok) == ""
    assert T.check_args("accounting_income_statement", {"period": "last_quarter", "compare": "prior_year"}) == ""
    assert T.check_args("accounting_income_statement", {"from": "11/01/2026"}) and T.check_args("accounting_income_statement", {"period": "t12m"})
    assert T.check_args("accounting_income_statement", {"employee": "E77"}).startswith("Unknown argument employee")
    assert T.check_args("accounting_account_lines", {}) and T.check_args("accounting_account_lines", {"account": "61000", "limit": 101})
    assert T.check_args("accounting_account_lines", {"account": "61000", "employee": "E77"}).startswith("Unknown argument employee")
    assert T.check_args("accounting_account_lines", {"account": "61000", "vendor": "V001", "journal": "APJ", "limit": 100, "offset": 0}) == ""
    assert T.check_args("accounting_spend_by_vendor", {"by": "employee"}) and T.check_args("accounting_spend_by_vendor", {"by": "department"}) == ""
    assert T.check_args("accounting_entry", {"id": "not-a-uuid"}) and T.check_args("accounting_balance_sheet", {"as_of": "2026-11-30"}) == ""


def test_without_the_accounting_grant_every_tool_is_hidden_and_refused():
    with database.SessionLocal() as db:
        assert AC.hidden(set(AC.READS) | {"my_work"}, _u(NOPE), db) == AC.READS
        assert AC.hidden(AC.READS, _u(ANA), db) == set() and AC.hidden({"my_work"}, _u(NOPE), db) == set()
    for name, args in EVERY.items():
        e = _refused(name, _u(NOPE), **args)
        assert (e.status_code, e.detail) == (403, AC.NO_ACCOUNTING)
    assert CALLS == []                         # nothing was asked of the accounting app


def test_a_person_limited_to_one_entity_reads_only_theirs():
    got = _run("accounting_entities", _u(LIM))
    assert [e["code"] for e in got["entities"]] == ["15000", "15900"]          # theirs and the one under it
    assert got["entities"][1]["parent"] == "15000" and got["access"] == {"limited": True, "entities": ["15000"]}
    assert [b["key"] for b in got["books"]] == ["accrual", "cash", "fmv"]
    # Nothing asked for = their own entity, never the consolidated read.
    for name in ("accounting_income_statement", "accounting_balance_sheet", "accounting_trial_balance", "accounting_cash_position",
                 "accounting_spend_by_vendor"):
        CALLS.clear()
        out = _run(name, _u(LIM))
        assert CALLS[-1][1]["location"] == "15000" and "locations" not in CALLS[-1][1], name
        assert out["source"]["entities"] == ["15000 Greens Escondido, LLC."], name
    assert _run("accounting_account_lines", _u(LIM), account="61000")["source"]["entities"] == ["15000 Greens Escondido, LLC."]
    assert _asked("search")[-1]["location"] == "15000"
    # Another entity is refused in the route's own words, by code; by name it is simply not there.
    CALLS.clear()
    for name, args in EVERY.items():
        if name not in ("accounting_entities", "accounting_entry"):
            e = _refused(name, _u(LIM), **{**args, "entities": "90000"})
            assert (e.status_code, e.detail) == (403, "Your accounting access does not include entity 90000."), name
            e = _refused(name, _u(LIM), **{**args, "entities": "Family Trust"})
            assert e.status_code == 404 and "Family" in e.detail and "90000" not in e.detail, name
    assert {path for path, _ in CALLS} <= {"locations"}                         # no report was read (the entity list is kept 5 minutes)
    assert _run("accounting_income_statement", _u(LIM), entities="Escondido Annex")["source"]["entities"] == ["15900 Escondido Annex"]
    # An entry with a line in an entity outside theirs is not theirs to open.
    WORLD["entry_lines"] = [{"gl_code": "60500", "location": "15000", "debit": 5, "credit": 0}, {"gl_code": "20000", "location": "90000", "debit": 0, "credit": 5}]
    A._ACCT_CACHE.clear()
    e = _refused("accounting_entry", _u(LIM), id=ENTRY)
    assert (e.status_code, e.detail) == (404, AC.NO_ENTRY)          # the same answer as an entry that is not there
    assert _run("accounting_entry", _u(ANA), id=ENTRY)["lines"][1]["entity"] == "90000"


def test_someone_with_every_entity_picks_by_code_or_name():
    out = _run("accounting_income_statement", entities="15000, family trust")
    assert _asked("pnl")[-1]["locations"] == "15000,90000" and "location" not in _asked("pnl")[-1]
    assert out["source"]["entities"] == ["15000 Greens Escondido, LLC.", "90000 Family Trust"]
    assert _run("accounting_balance_sheet")["source"]["entities"] == ["Every entity"]
    assert _refused("accounting_balance_sheet", entities="Greens").status_code == 404        # two match: say which
    assert "12000 Greens Global, Inc." in _refused("accounting_balance_sheet", entities="Greens").detail
    assert _refused("accounting_balance_sheet", entities="77777").status_code == 404
    # Administrators are walled: with nothing assigned they read nothing (allowed_entities fails closed).
    e = _refused("accounting_income_statement", {"email": "adm@greensglobal.com", "role": "administrator", "level": 4})
    assert (e.status_code, e.detail) == (403, "No accounting entities have been assigned to you yet.")
    assert _run("accounting_income_statement", _u("neil@greensglobal.com", 5))["source"]["entities"] == ["Every entity"]


def test_the_income_statement_sections_subtotals_and_source():
    out = _run("accounting_income_statement", period="last_month", book="cash")
    assert (out["from"], out["to"], out["book"]) == ("2026-11-01", "2026-11-30", "cash")
    assert _asked("pnl") == [{"from": "2026-11-01", "to": "2026-11-30", "book": "cash"}]       # ONE read of the accounting app
    assert [(s["key"], s["label"], s["total"]["amount"]) for s in out["sections"]] == [
        ("revenue", "Revenue", 1000.25), ("cogs", "Cost of Sales", 100.0), ("expense", "Operating Expenses", 350.1),
        ("other_income", "Other Income", 20.0), ("other_expense", "Other Expenses", 70.0)]
    # Accounts carry their number and name, in number order, as sectioned by the app; one at zero is left out.
    assert out["sections"][0]["accounts"] == [{"number": "41000", "name": "Rental Income", "amount": 1000.25}]
    assert [a["number"] for a in out["sections"][2]["accounts"]] == ["60500", "61000"]
    assert [(s["label"], s["amount"]) for s in out["subtotals"]] == [("Gross Profit", 900.25), ("Operating Income", 550.15), ("Net Income", 500.15)]
    assert all(s["sums"] for s in out["subtotals"]) and "added up here" in out["workedOut"]
    assert out["accountingAppTotals"] == {"net_income": 999} and "compare" not in out
    src = out["source"]
    assert src["nexus"] == "Accounting > Reports > Income Statement" and src["ledger"].startswith("Sage Intacct")
    assert src["period"] == {"from": "2026-11-01", "to": "2026-11-30"} and src["book"] == "cash" and src["entities"] == ["Every entity"]
    assert src["ledgerReadAt"] == "2026-12-27T10:00:00Z" and src["readAt"] and "next sync" in src["kept"]
    assert "employee" not in json.dumps(_asked("pnl"))


@pytest.mark.parametrize("args, cur, prior, mode", [
    ({"period": "last_month"}, ("2026-11-01", "2026-11-30"), ("2026-10-01", "2026-10-31"), "prior_period"),            # a month: the month before
    ({"period": "this_month"}, ("2026-12-01", "2026-12-31"), ("2026-11-01", "2026-11-30"), "prior_period"),
    ({"period": "last_quarter"}, ("2026-07-01", "2026-09-30"), ("2026-04-01", "2026-06-30"), "prior_period"),          # a quarter: the quarter before
    ({"period": "this_quarter"}, ("2026-10-01", "2026-12-31"), ("2026-07-01", "2026-09-30"), "prior_period"),
    ({"period": "ytd"}, ("2026-01-01", "2026-12-27"), ("2025-01-01", "2025-12-27"), "prior_year"),                     # a year to date: the same days a year before
    ({}, ("2026-01-01", "2026-12-27"), ("2025-01-01", "2025-12-27"), "prior_year"),
    ({"from": "2026-01-01", "to": "2026-12-08"}, ("2026-01-01", "2026-12-08"), ("2025-01-01", "2025-12-08"), "prior_year"),   # typed from January 1
    ({"from": "2026-12-01", "to": "2026-12-08"}, ("2026-12-01", "2026-12-08"), ("2026-11-23", "2026-11-30"), "prior_period"),  # a run of days
    ({"period": "last_year"}, ("2025-01-01", "2025-12-31"), ("2024-01-01", "2024-12-31"), "prior_period"),
])
def test_vs_prior_period_is_the_screens_rule(args, cur, prior, mode):
    WORLD["cur_from"] = cur[0]
    WORLD.update(lines=[_line(1)], total=1)     # nothing kept in Nexus behind the shorter ones
    out = _run("accounting_income_statement", compare="prior_period", **args)
    assert sorted((p["from"], p["to"]) for p in _asked("pnl")) == sorted([cur, prior])     # the report, and ONE more for the comparison
    assert out["compare"]["mode"] == mode and (out["compare"]["from"], out["compare"]["to"]) == prior
    assert ("note" in out["compare"]) == (mode == "prior_year")                 # says when it compared a year back instead
    rent = out["sections"][0]["accounts"][0]
    assert rent == {"number": "41000", "name": "Rental Income", "amount": 1000.25, "compareAmount": 500.125, "change": 500.13}     # a half cent goes up, as on the screen
    net = out["subtotals"][2]
    assert (net["amount"], net["compareAmount"], net["change"]) == (500.15, 250.08, 250.07)
    assert out["source"]["compare"] == out["compare"] and out["source"]["period"] == {"from": cur[0], "to": cur[1]}


def test_prior_range_matches_report_model_js():
    d = date.fromisoformat

    def prior(f, t, preset="custom", mode="prior_period"):
        a, b, named = AC.prior_range(d(f), d(t), preset, mode)
        return a.isoformat(), b.isoformat(), named
    assert prior("2026-11-01", "2026-11-30") == ("2026-10-01", "2026-10-31", "prior_period")
    assert prior("2026-01-01", "2026-06-30") == ("2025-01-01", "2025-06-30", "prior_year")           # January 1 to a later month: a year to date
    assert prior("2026-01-01", "2026-01-31") == ("2025-12-01", "2025-12-31", "prior_period")         # January alone has a month before it
    assert prior("2026-01-01", "2026-03-31") == ("2025-10-01", "2025-12-31", "prior_period")         # exactly Q1 has a quarter before it
    assert prior("2026-01-01", "2026-03-31", "this_quarter") == ("2025-10-01", "2025-12-31", "prior_period")
    assert prior("2026-01-01", "2026-02-10", "this_quarter") == ("2025-11-21", "2025-12-31", "prior_period")   # a named period is never a year to date
    assert prior("2026-03-10", "2026-03-12") == ("2026-03-07", "2026-03-09", "prior_period")
    assert prior("2026-11-01", "2026-11-30", mode="prior_year") == ("2025-11-01", "2025-11-30", "prior_year")
    assert prior("2024-02-01", "2024-02-29", mode="prior_year") == ("2023-02-01", "2023-02-28", "prior_year")   # a month end stays a month end
    assert prior("2025-02-01", "2025-02-28", mode="prior_year") == ("2024-02-01", "2024-02-29", "prior_year")
    assert prior("2024-02-29", "2024-03-15", mode="prior_year")[:2] == ("2023-02-28", "2023-03-15")
    assert prior("2026-03-01", "2026-05-31") == ("2025-12-01", "2026-02-28", "prior_period")         # three whole months: the three before


def test_the_income_statement_by_month_and_what_it_refuses():
    out = _run("accounting_income_statement", **{"from": "2026-10-01", "to": "2026-11-30", "by": "month", "entities": "15000"})
    assert _asked("buckets") == [{"from": "2026-10-01", "to": "2026-11-30", "by": "month", "location": "15000"}] and not _asked("pnl")
    assert out["columns"] == ["2026-10", "2026-11"] and [s["key"] for s in out["sections"]] == ["revenue", "expense"]     # the asset row is no part of it
    assert out["sections"][0]["accounts"][0] == {"number": "41000", "name": "Rental Income", "amount": 1000.0, "byColumn": {"2026-10": 400.0, "2026-11": 600.0}}
    assert out["subtotals"][2]["byColumn"] == {"2026-10": 400.0, "2026-11": 350.0} and out["subtotals"][2]["amount"] == 750.0
    assert "Columns: By Month" in out["source"]["nexus"] and "netted here" in out["workedOut"]
    assert _refused("accounting_income_statement", by="month", compare="prior_year").status_code == 400
    assert _refused("accounting_income_statement", **{"from": "2026-10-01"}).status_code == 400
    assert _refused("accounting_income_statement", **{"from": "2026-10-01", "to": "2026-10-31", "period": "ytd"}).status_code == 400
    assert _refused("accounting_income_statement", **{"from": "2026-10-31", "to": "2026-10-01"}).status_code == 400
    assert _refused("accounting_income_statement", **{"from": "2026-02-30", "to": "2026-03-01"}).status_code == 400
    assert _refused("accounting_income_statement", book="both").status_code == 400            # the route's own book check


def test_balance_sheet_trial_balance_and_cash_position():
    bs = _run("accounting_balance_sheet", entities="15000")
    assert bs["asOf"] == "2026-12-27" and _asked("balance-sheet") == [{"asof": "2026-12-27", "location": "15000"}]
    assert [(s["label"], s["total"]["amount"]) for s in bs["sections"]] == [("Assets", 500.5), ("Liabilities", -400.0), ("Equity", -100.5)]
    assert bs["sections"][1]["accounts"] == [{"number": "25000", "name": "Mortgage", "amount": -400}]      # signed as the app gives it
    assert bs["sections"][2]["accounts"][0]["name"] == "Current Year Earnings (2026)"
    assert bs["source"]["period"] == {"asOf": "2026-12-27"} and bs["source"]["book"] == "accrual" and bs["source"]["nexus"].endswith("Balance Sheet")
    tb = _run("accounting_trial_balance", period="last_month")
    assert _asked("trial-balance") == [{"from": "2026-11-01", "to": "2026-11-30"}]
    assert tb["accounts"] == [{"number": "10100", "name": "Operating", "section": "asset", "opening": -5, "debit": 0, "credit": 30, "closing": -35},
                              {"number": "61000", "name": "Salaries", "section": "expense", "opening": 5, "debit": 30, "credit": 0, "closing": 35}]
    assert tb["totals"] == {"opening": 0, "debit": 30, "credit": 30, "closing": 0}
    assert tb["source"]["period"] == {"from": "2026-11-01", "to": "2026-11-30"} and tb["source"]["book"] == "accrual"
    cash = _run("accounting_cash_position", as_of="2026-11-30")
    assert _asked("cash-position") == [{"asof": "2026-11-30"}]
    assert cash["total"] == 100.25 and cash["accounts"] == [{"number": "10100", "name": "Operating", "balance": 100.25, "lastActivity": "2026-12-20"}]
    assert cash["source"]["period"] == {"asOf": "2026-11-30"} and cash["source"]["entities"] == ["Every entity"]


def test_account_lines_never_carry_an_employee_and_leave_payroll_out():
    out = _run("accounting_account_lines", account="61000", period="last_month", vendor="V001", limit=3)
    asked = _asked("search")[-1]
    assert asked == {"from": "2026-11-01", "to": "2026-11-30", "account": "61000", "vendor": "V001", "book": "accrual", "offset": 0, "limit": 3}
    assert "employee" not in asked and len(_asked("search")) == 1
    # The payroll-journal line is left out and counted - and so is pay on ANY journal: a line booked to a person.
    assert [x["entryNo"] for x in out["lines"]] == ["IA-1", "IA-3"]
    assert out["leftOut"]["lines"] == 3 and AC.PAYROLL_WORDS in out["leftOut"]["why"]
    # The ledger's own sums (420.00 here) cover the hidden lines too, so they never leave: a hidden line's
    # amount would be the difference. What is added up is what is shown.
    assert (out["total"], out["shownDebit"], out["shownCredit"], out["shownNet"], out["more"]) == (40, 42.0, 0, 42.0, True)
    assert "debit" not in out and "credit" not in out and "420" not in json.dumps(out)
    text = json.dumps(out)
    assert "Pat Private" not in text and "E77" not in text and "employee" not in text.lower().replace("never an employee", "")
    # What pins a line down: the entry, the document, the date, the journal and the entity.
    assert out["lines"][0] == {"date": "2026-11-01", "entryId": ENTRY, "entryNo": "IA-1", "doc": "BILL-1", "journal": "APJ", "account": "61000",
                               "accountName": "Salaries", "entity": "15000", "entityName": "Greens Escondido, LLC.", "description": "Line 1",
                               "vendorId": "V001", "vendor": "Acme Supply", "department": "100", "departmentName": "Operations",
                               "debit": 10.5, "credit": 0}
    # A Social Security number, a bank account and a routing number in a memo never leave.
    assert out["lines"][1]["memo"] == "SSN [number hidden] acct [number ending 6789] rt [number hidden]"
    src = out["source"]
    assert src["period"] == {"from": "2026-11-01", "to": "2026-11-30"} and src["book"] == "accrual" and src["filters"] == {"vendor": "V001"}
    assert "61000" in src["nexus"] and src["entities"] == ["Every entity"]
    # Asking for the payroll journal is refused before anything is read.
    CALLS.clear()
    for j in ("PYRJ", "pyrj"):
        e = _refused("accounting_account_lines", account="61000", journal=j)
        assert (e.status_code, e.detail) == (403, AC.PAYROLL_WORDS)
    assert CALLS == []
    assert _run("accounting_account_lines", account="61000", journal="apj")["source"]["filters"] == {"journal": "apj"}
    assert _asked("search")[-1]["journals"] == "APJ" and _asked("search")[-1]["limit"] == AC.PAGE
    # A page that is all payroll gives no line, and says why. A line that names no journal cannot be told from payroll.
    WORLD["lines"] = [_line(4, journal="PYRJ"), _line(5, journal="")]
    A._ACCT_CACHE.clear()
    out = _run("accounting_account_lines", account="61000", offset=25)
    assert out["lines"] == [] and out["leftOut"]["lines"] == 2 and out["offset"] == 25


def test_an_entry_reads_without_the_employee_and_never_a_payroll_one():
    out = _run("accounting_entry", id=ENTRY)
    assert out["entry"] == {"id": ENTRY, "entryNo": "IA-9", "date": "2026-11-03", "postedAt": "2026-11-04", "journal": "APJ",
                            "title": "November bill for [number hidden]", "batchNo": "B7", "doc": "BILL-9"}
    assert out["lines"][0] == {"line": 1, "account": "60500", "accountName": "Advertising", "entity": "15000", "entityName": "Greens Escondido, LLC.",
                               "department": "100", "memo": "Flyers", "vendorId": "V001", "vendor": "Acme Supply", "debit": 75.5, "credit": 0}
    assert (out["debit"], out["credit"]) == (75.5, 75.5) and "Pat Private" not in json.dumps(out) and "E77" not in json.dumps(out)
    assert out["source"]["entities"] == ["Greens Escondido, LLC."] and out["source"]["period"] == {"date": "2026-11-03"} and out["source"]["journal"] == "APJ"
    e = _refused("accounting_entry", id=PAY_ENTRY)
    assert (e.status_code, e.detail) == (403, AC.PAYROLL_WORDS)
    # Booked to a person on an ordinary journal (a contractor's fee, a bonus accrual): still pay, still refused.
    WORLD["entry_person"] = {"employee_id": "E77", "employee_name": "Pat Private"}
    A._ACCT_CACHE.clear()
    e = _refused("accounting_entry", id=ENTRY)
    assert (e.status_code, e.detail) == (403, AC.PERSON_LINE)
    WORLD.pop("entry_person")
    A._ACCT_CACHE.clear()
    e = _refused("accounting_entry", id=BLIND_ENTRY)                            # no journal named: it cannot be told from payroll
    assert e.status_code == 403 and "read in Nexus" in e.detail
    assert _refused("accounting_entry", id="nope").status_code == 400          # the route's own check


def test_spend_by_vendor_adds_the_spend_accounts_and_pages():
    out = _run("accounting_spend_by_vendor", period="last_month", entities="15000")
    assert _asked("buckets") == [{"from": "2026-11-01", "to": "2026-11-30", "by": "vendor", "location": "15000"}]
    assert [(r["code"], r["name"], r["amount"]) for r in out["rows"]] == [("V002", "Bolt Electric", 900.0), ("V001", "Acme Supply", 150.1),
                                                                          ("", "No Vendor", 300.0)]            # the largest first, no vendor last
    assert out["rows"][1]["accounts"] == [{"number": "51000", "name": "Merchant Fees", "amount": 50.0},
                                          {"number": "60500", "name": "Advertising", "amount": 100.1}]         # never the Accounts Payable side
    assert (out["count"], out["total"], out["more"]) == (3, 1350.1, False) and "added up here" in out["workedOut"]
    assert out["source"]["nexus"] == "Accounting > Reports > Spend by Vendor" and out["source"]["book"] == "accrual"
    page = _run("accounting_spend_by_vendor", period="last_month", limit=1, offset=1)
    assert [r["code"] for r in page["rows"]] == ["V001"] and page["more"] is True and page["count"] == 3
    assert "By Department" in _run("accounting_spend_by_vendor", by="department")["source"]["nexus"]
    assert _asked("buckets")[-1]["by"] == "department"


def test_every_answer_names_its_source():
    for name, args in EVERY.items():
        src = _run(name, **args)["source"]
        assert src["nexus"].startswith("Accounting >") and src["ledger"] == AC.LEDGER and src["readAt"], name
        if name != "accounting_entities":
            assert src["entities"] and src["period"], name
        if name in ("accounting_income_statement", "accounting_balance_sheet", "accounting_trial_balance", "accounting_account_lines",
                    "accounting_spend_by_vendor"):
            assert src["book"] == "accrual", name


@pytest.mark.parametrize("failure", [httpx.ConnectError("refused"), httpx.ReadTimeout("slow"), json.JSONDecodeError("bad", "<html>", 0),
                                     A.UpstreamError(500, "Accounting service returned 500"), HTTPException(503, "not configured")])
def test_the_accounting_app_being_down_is_a_plain_refusal(failure):
    WORLD["down"] = failure
    for name, args in EVERY.items():
        e = _refused(name, **args)
        assert e.status_code == 424, name
        assert e.detail in (AC.DOWN, "Accounting service returned 500") and "Traceback" not in e.detail, name


def test_an_unset_accounting_app_is_a_plain_refusal_too(monkeypatch):
    monkeypatch.setattr(A, "_ACCT_BASE", "")
    e = _refused("accounting_income_statement")
    assert (e.status_code, e.detail) == (424, AC.DOWN) and CALLS == []


# ── What the independent review found (12/27/2026) ───────────────────────────
def test_a_persons_own_books_never_leave():
    """An entity that is a person (Accounting > Entities: Individual, Married Couple) is a personal
    financial statement in all but name."""
    with database.SessionLocal() as db:
        db.add(m.LegalEntity(code="90000", legal_name="Family Trust", entity_type="joint"))
        db.commit()
    got = _run("accounting_entities")
    assert "90000" not in {e["code"] for e in got["entities"]} and "person" in got["notHere"]
    for name, args in EVERY.items():
        if name not in ("accounting_entities", "accounting_entry"):
            for word in ("90000", "family trust"):
                e = _refused(name, **{**args, "entities": word})
                assert (e.status_code, e.detail) == (403, AC.PERSON_BOOKS), name
    # "Everything I may read" never takes them along: the read names the others.
    CALLS.clear()
    out = _run("accounting_income_statement", period="last_month")
    asked = _asked("pnl")[-1]
    assert asked.get("locations") == "12000,15000,15900" and "90000" not in json.dumps(out["source"])
    # Someone limited to a person's entity alone has nothing to read here.
    with database.SessionLocal() as db:
        db.query(m.NexusAccessScope).filter_by(email=LIM).update({"scope_id": "90000"})
        db.commit()
    assert _refused("accounting_income_statement", _u(LIM)).detail == AC.PERSON_BOOKS
    # An entry with a line in a person's books is not there.
    WORLD["entry_lines"] = [{"gl_code": "60500", "location": "90000", "debit": 5, "credit": 0}, {"gl_code": "20000", "location": "15000", "debit": 0, "credit": 5}]
    A._ACCT_CACHE.clear()
    assert _refused("accounting_entry", id=ENTRY).detail == AC.NO_ENTRY


def test_a_members_capital_account_leaves_as_one_line_a_kind(monkeypatch):
    """300xx / 310xx / 320xx are each investor's own equity accounts: Investor Relations' to read, never by name here."""
    real = _fake

    def fake(path, params):
        if path.endswith("/reports/balance-sheet"):
            CALLS.append(("balance-sheet", dict(params)))
            return {"ok": True, "sections": [{"key": "equity", "accounts": [
                {"account_no": "31001", "title": "Neil Example - (Contribution)", "amount": -100000},
                {"account_no": "31002", "title": "Ria Example - (Contribution)", "amount": -50000.5},
                {"account_no": "32001", "title": "Neil Example - (Distribution)", "amount": 7000},
                {"account_no": "30000", "title": "Opening Balance Equity", "amount": -10},
                {"account_no": "39000", "title": "Retained Earnings", "amount": -900}]}]}
        if path.endswith("/reports/trial-balance"):
            CALLS.append(("trial-balance", dict(params)))
            return {"ok": True, "rows": [
                {"account_no": "32001", "title": "Neil Example - (Distribution)", "section": "equity", "opening": 0, "debit": 7000, "credit": 0, "closing": 7000},
                {"account_no": "32002", "title": "Ria Example - (Distribution)", "section": "equity", "opening": 0, "debit": 3000, "credit": 0, "closing": 3000},
                {"account_no": "61000", "title": "Salaries", "section": "expense", "opening": 5, "debit": 30, "credit": 0, "closing": 35}]}
        return real(path, params)
    monkeypatch.setattr(A, "_acct_get_sync", fake)
    bs = _run("accounting_balance_sheet")
    rows = {a["number"]: a for a in bs["sections"][0]["accounts"]}
    assert set(rows) == {"30000", "310xx", "320xx", "39000"}
    assert rows["310xx"]["amount"] == -150000.5 and rows["320xx"]["amount"] == 7000 and "Investor Relations" in rows["310xx"]["name"]
    assert bs["sections"][0]["total"] == {"amount": -143910.5}                          # the section still adds up
    tb = _run("accounting_trial_balance")
    assert [(a["number"], a["debit"], a["closing"]) for a in tb["accounts"]] == [("320xx", 10000, 10000), ("61000", 30, 35)]
    for out in (bs, tb):
        assert "Example" not in json.dumps(out)
    CALLS.clear()
    for account in ("31001", "32002", "30044"):
        e = _refused("accounting_account_lines", account=account)
        assert (e.status_code, e.detail) == (403, AC.MEMBER_WORDS)
    assert CALLS == []                                                                   # refused before anything is read
    # On an entry, a member's line says the kind of account, never whose.
    WORLD["entry_lines"] = [{"gl_code": "32001", "account_name": "Neil Example - (Distribution)", "description": "Q3 distribution Neil Example",
                             "location": "15000", "debit": 7000, "credit": 0},
                            {"gl_code": "10100", "account_name": "Operating", "location": "15000", "debit": 0, "credit": 7000}]
    A._ACCT_CACHE.clear()
    one = _run("accounting_entry", id=ENTRY)
    assert one["lines"][0]["account"] == "320xx" and one["lines"][0]["accountName"] == "Members' distributions"
    assert "Example" not in json.dumps(one)


def test_numbers_split_by_dots_spaces_and_dashes_are_masked_too():
    assert AC._mask("SSN 123.45.6789") == "SSN [number hidden]"
    assert AC._mask("acct 0001 2345 6789 and 021-000-021") == "acct [number ending 6789] and [number hidden]"
    assert AC._mask("Invoice 4471 on 2026-11-03 for 1,250.00") == "Invoice 4471 on 2026-11-03 for 1,250.00"   # a date and an amount stay


# ── A person's books, marked or not (Neil, 12/28/2026) ───────────────────────
FAMILY = [{"code": "12000", "name": "Greens Global, Inc.", "parent_code": None},
          {"code": "12001", "name": "Greens Global Annex", "parent_code": "12000"},
          {"code": "91000", "name": "Pat & Sam Example", "parent_code": None},        # nobody has marked it
          {"code": "91200", "name": "Payroll - PSE", "parent_code": "91000"},
          {"code": "91201", "name": "Payroll - PE", "parent_code": "91200"},
          {"code": "91300-1", "name": "1 Example Road", "parent_code": "91000"}]


@pytest.fixture
def family(monkeypatch):
    monkeypatch.setitem(globals(), "ENTITIES", FAMILY)


def test_a_familys_books_and_everything_under_them_stay_in_nexus_marked_or_not(family):
    got = _run("accounting_entities")
    assert [e["code"] for e in got["entities"]] == ["12000", "12001"] and got["notHere"].startswith("4 entities")
    assert "Example" not in json.dumps(got) and "PSE" not in json.dumps(got)
    for name, args in EVERY.items():
        if name not in ("accounting_entities", "accounting_entry"):
            for word in ("91000", "91200", "91201", "91300-1", "payroll - pe"):
                assert _refused(name, **{**args, "entities": word}).detail == AC.PERSON_BOOKS, (name, word)
    CALLS.clear()
    out = _run("accounting_income_statement", period="last_month")
    assert _asked("pnl")[-1]["locations"] == "12000,12001" and out["source"]["leftOut"] == AC.LEFT_OUT
    WORLD["entry_lines"] = [{"gl_code": "60500", "location": "91201", "debit": 5, "credit": 0}, {"gl_code": "20000", "location": "12000", "debit": 0, "credit": 5}]
    A._ACCT_CACHE.clear()
    assert _refused("accounting_entry", id=ENTRY).detail == AC.NO_ENTRY


def test_someone_limited_to_part_of_a_familys_books_reads_nothing_of_them(family):
    with database.SessionLocal() as db:
        db.query(m.NexusAccessScope).filter_by(email=LIM).update({"scope_id": "91200"})      # the person above is outside their access
        db.commit()
    assert _run("accounting_entities", _u(LIM))["entities"] == []
    assert _refused("accounting_income_statement", _u(LIM)).detail == AC.PERSON_BOOKS


def test_marking_it_a_company_opens_it_and_a_company_above_a_person_is_refused(family):
    with database.SessionLocal() as db:
        db.add(m.LegalEntity(code="91000", legal_name="Pat & Sam Example", entity_type="gp"))
        db.commit()
    assert "91201" in {e["code"] for e in _run("accounting_entities")["entities"]}
    with database.SessionLocal() as db:                 # and now one of the company's own is marked as a person
        db.add(m.LegalEntity(code="12001", legal_name="Annex", entity_type="individual"))
        db.commit()
    e = _refused("accounting_income_statement", entities="12000")
    assert e.status_code == 403 and "has a person's books under it" in e.detail
    _run("accounting_income_statement", period="last_month")
    assert "12000" not in _asked("pnl")[-1]["locations"] and "12001" not in _asked("pnl")[-1]["locations"]


def test_cash_reads_each_dollar_once(family):
    """Each entity is read by itself and brings what is under it: a child beside its parent was counted twice."""
    out = _run("accounting_cash_position", as_of="2026-11-30")
    assert _asked("cash-position") == [{"asof": "2026-11-30", "location": "12000"}] and out["total"] == 100.25
    CALLS.clear()
    A._ACCT_CACHE.clear()
    _run("accounting_cash_position", as_of="2026-11-30", entities="12001, 12000")
    assert [c["location"] for c in _asked("cash-position")] == ["12000"]


def test_a_short_period_never_gives_one_persons_pay_away():
    day = {"from": "2026-11-02", "to": "2026-11-02"}
    for name in ("accounting_income_statement", "accounting_trial_balance", "accounting_spend_by_vendor"):
        e = _refused(name, **day)
        assert (e.status_code, e.detail) == (422, AC.TOO_SHORT), name
    assert not _asked("pnl") and not _asked("buckets") and not _asked("trial-balance")       # refused before the figure is read
    # A month column cut to a few days, and the period beside it, are asked about too.
    assert _refused("accounting_income_statement", by="month", **{"from": "2026-10-31", "to": "2026-11-30"}).detail == AC.TOO_SHORT
    _run("accounting_income_statement", period="last_month", by="month")
    WORLD["lines"] = [_line(1)]                                    # 40 lines and only one of them seen: not taken on trust
    A._ACCT_CACHE.clear()
    assert _refused("accounting_income_statement", **day).detail == AC.TOO_SHORT
    WORLD["total"] = 1                                             # nothing kept back behind it: given
    A._ACCT_CACHE.clear()
    assert _run("accounting_income_statement", **day)["sections"]


def test_a_name_reads_as_a_person_as_the_entities_screen_reads_it():
    import legal_entities as L
    assert [L.look_like_person(n) for n in ("Pat & Sam Example", "Pat Example", "Pat J. Example")] == ["joint", "individual", "individual"]
    for n in ("Greens Global, Inc.", "Pat R. Example MD Inc.", "Greens Family Limited Partnership", "GVDC", "Test - India/US", "Oversite Inv1, LLC.",
              "34 Example Place", "", None):
        assert L.look_like_person(n) == "", n
