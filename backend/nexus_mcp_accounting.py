"""Accounting reports on the Nexus MCP server (Neil, 12/26/2026: "Definitely
ready to start adding accounting and ops reports where we can start asking
the data"; "Any information that comes out should provide the sources to the
mcp so we can back validate any mess ups").

READ ONLY. Every figure comes through routers/accounting.py - the same route
functions the Reports screen calls, so the Accounting grant, the caller's
entity access (`entity_scope`, `_limit`) and the book and journal checks are
Accounting's own, asked at every call. Never the accounting database, and
nothing is written anywhere.

Every answer carries `source` (the report in Nexus, the entities, the period,
the book) and every row what pins it down: an account's number and name, a
ledger line's entry, document, date, journal and entity. What is added up
here rather than posted (a section total, a subtotal, a change) is said.

Never from here, on purpose: pay at line level (the Employee dimension is
never returned and payroll-journal lines are read in Nexus - HR and pay stay
off the MCP; a payroll account's total inside a statement is fine), Employee
Compensation, personal financial statements, tax returns, loans, leasing,
investor books, budgets, Ask My Accountant, and anything that edits or
reclassifies an entry. Another tool is Neil's call.
"""
from __future__ import annotations

import asyncio
import calendar
import json
import math
import re
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

import httpx
from fastapi import HTTPException
from sqlalchemy.orm import Session

import nexus_mcp_source as SRC

HERE = ZoneInfo("America/Los_Angeles")           # the company's clock (Neil, Sep 28)
NO_ACCOUNTING = "Your Nexus access does not include Accounting"
PAYROLL_WORDS = "Payroll lines are read in Nexus"
PERSON_LINE = "A line booked to a person is read in Nexus"
PERSON_BOOKS = "A person's own books are read in Nexus, never through an AI assistant"
LEFT_OUT = "People's own books are left out, so this is less than Reports shows for All Entities"
MEMBER_WORDS = "A member's capital account is read in Nexus, in Investor Relations"
NO_ENTRY = "No entry you may read has that id"
DOWN = "Accounting could not be read just now, so there is no figure to give. Try again shortly."
LEDGER = "Sage Intacct, read through Nexus Accounting"
KEPT = "Nexus keeps an accounting read until the ledger's next sync, as the Reports screen does; ledgerReadAt says when it was read"
LINES_MAX, PAGE = 100, 25
# Under this many days a statement can be one person's pay with the shown lines taken off it (Neil, 12/28/2026).
WHOLE_DAYS, SCAN_LINES = 28, 1000
TOO_SHORT = ("That period is short enough that a person's pay could be worked out from it: some of its lines are read only in "
             "Nexus. Ask for a whole month or longer, or open it in Accounting > Reports.")
PL = (("revenue", "Revenue"), ("cogs", "Cost of Sales"), ("expense", "Operating Expenses"),
      ("other_income", "Other Income"), ("other_expense", "Other Expenses"))     # reportModel.js SECTIONS, the screen's words
BS = (("asset", "Assets"), ("liability", "Liabilities"), ("equity", "Equity"))
SPEND = ("cogs", "expense", "other_expense")     # vendorSpend.js SPEND_SECTIONS
ADDED = ("Account amounts are the ledger's own. Section totals, Gross Profit, Operating Income, Net Income and any "
         "change are added up here from those accounts, the way the Reports screen does.")

_DAY = {"type": "string", "minLength": 10, "maxLength": 10, "pattern": r"^\d{4}-\d{2}-\d{2}$", "description": "a date as YYYY-MM-DD"}
_ENT = {"type": "string", "minLength": 1, "maxLength": 400,
        "description": "Entity codes or names from accounting_entities, separated by commas. Leave out for all the caller may read."}
_BOOK = {"type": "string", "minLength": 1, "maxLength": 24, "description": "accrual (when left out), cash, or a book key from accounting_entities"}
_PERIOD = {"type": "string", "minLength": 3, "maxLength": 12, "enum": ["this_month", "last_month", "this_quarter", "last_quarter", "ytd", "last_year"],
           "description": "A named period on the Pacific calendar, instead of from and to. Year to date when nothing is given."}
_RANGE = {"entities": _ENT, "from": _DAY, "to": _DAY, "period": _PERIOD, "book": _BOOK}
_PAGING = {"limit": {"type": "integer", "minimum": 1, "maximum": LINES_MAX}, "offset": {"type": "integer", "minimum": 0}}
_CODE = {"type": "string", "minLength": 1, "maxLength": 40, "pattern": r"^[A-Za-z0-9 ._-]{1,40}$", "description": "one code, as a report gives it"}


def _tool(name: str, title: str, description: str, properties: dict, required=()) -> dict:
    return {"name": name, "title": title, "description": description,
            "inputSchema": {"type": "object", "additionalProperties": False, "required": list(required), "properties": properties},
            "annotations": {"readOnlyHint": True, "destructiveHint": False, "idempotentHint": True, "openWorldHint": False}}


READ_TOOLS = [
    _tool("accounting_entities", "Accounting Entities",
          "The entities (companies) the caller may read in Accounting, each with its code, name and parent, the books a report "
          "can read, and whether the caller is limited to certain entities. Call it first, so the other tools get real codes.", {}),
    _tool("accounting_income_statement", "Income Statement",
          "The income statement for a period: each section with its accounts (number, name, amount) and Gross Profit, Operating "
          "Income and Net Income. `compare` sets the prior period or the prior year beside it, by the Reports screen's own rule "
          "(a year to date is compared with the same days a year before). `by` month or entity gives one column each.",
          {**_RANGE, "compare": {"type": "string", "minLength": 4, "maxLength": 12, "enum": ["none", "prior_period", "prior_year"]},
           "by": {"type": "string", "minLength": 5, "maxLength": 6, "enum": ["total", "month", "entity"]}}),
    _tool("accounting_balance_sheet", "Balance Sheet",
          "The balance sheet as of a date (today, Pacific, when left out): assets, liabilities and equity, each account's balance.",
          {"as_of": _DAY, "entities": _ENT, "book": _BOOK}),
    _tool("accounting_trial_balance", "Trial Balance",
          "The trial balance for a period: each account's number, name, opening balance, debits, credits and closing balance.", _RANGE),
    _tool("accounting_cash_position", "Cash Position",
          "Bank and cash account balances as of a date (today, Pacific, when left out), with each account's last activity.",
          {"as_of": _DAY, "entities": _ENT}),
    _tool("accounting_account_lines", "Ledger Lines of an Account",
          "The posted ledger lines behind one account for a period - the drill-down that checks a figure: date, entry and document "
          f"number, journal, entity, description, vendor, customer, department, debit and credit. {PAGE} lines unless `limit` "
          f"says ({LINES_MAX} at most); `offset` pages. Never an employee, and payroll-journal lines are left out and counted.",
          {"account": {**_CODE, "maxLength": 24, "pattern": r"^[A-Za-z0-9._-]{1,24}$", "description": "one GL account number"}, **_RANGE,
           "vendor": _CODE, "customer": _CODE, "department": _CODE,
           "journal": {**_CODE, "maxLength": 24, "pattern": r"^[A-Za-z0-9_.-]{1,24}$", "description": "one journal symbol, like APJ"}, **_PAGING},
          required=("account",)),
    _tool("accounting_spend_by_vendor", "Spend by Vendor",
          "What was spent in a period - cost of sales and expense accounts, debits less credits - by vendor, or by department, "
          "entity, customer or item with `by`: each one's code, name, amount and the accounts behind it, the largest first.",
          {"by": {"type": "string", "minLength": 4, "maxLength": 10, "enum": ["vendor", "department", "entity", "customer", "item"]},
           **_RANGE, **_PAGING}),
    _tool("accounting_entry", "Journal Entry",
          "One journal entry by the `entryId` a ledger line carries: its date, journal, number and every line. Never an employee; "
          "a payroll entry is read in Nexus.",
          {"id": {"type": "string", "minLength": 36, "maxLength": 36, "pattern": r"^[0-9a-fA-F-]{36}$",
                  "description": "an entryId from accounting_account_lines"}}, required=("id",)),
]
READS = {t["name"] for t in READ_TOOLS}


# ── Accounting's own doors ───────────────────────────────────────────────────
def _door(user: dict, db: Session) -> dict:
    """The Accounting grant, as every /accounting route asks for it."""
    import auth
    try:
        return auth.require_module_grant("accounting", "viewer")(user=dict(user), db=db)
    except HTTPException:
        raise HTTPException(403, NO_ACCOUNTING)


def _scope(user: dict, db: Session) -> dict:
    """The grant, then the entities the caller is limited to - the routes' own
    `entity_scope`. `mcp_types` rides along for `_family`: what each entity
    was marked as in Accounting > Entities ('' = nobody has said)."""
    import models
    from routers import accounting as A
    scope = A.entity_scope(user=_door(user, db), db=db)
    L = models.LegalEntity
    scope["mcp_types"] = dict(db.query(L.code, L.entity_type).all())
    return scope


def _tree(rows: list) -> dict:
    """{code: the entity above it} - the parent the books keep, else Intacct's "15001-1" child-code convention."""
    codes = {str(e.get("code")) for e in rows if e.get("code")}
    out = {}
    for c in codes:
        up = c.rsplit("-", 1)[0] if "-" in c else ""
        out[c] = up if up in codes else ""
    for e in rows:
        up = str(e.get("parent_code") or "")
        if e.get("code") and up in codes and up != str(e["code"]):
            out[str(e["code"])] = up
    return out


def _above(code: str, tree: dict) -> list:
    out: list = []
    while (code := tree.get(code) or "") and code not in out:
        out.append(code)
    return out


async def _family(A, scope: dict) -> tuple:
    """(the entities that are a person's books, {company: above one of them}, the tree).

    A person's books are a personal financial statement in all but name, and those
    never leave Nexus. Until 12/28/2026 only an entity MARKED Individual or Married
    Couple was left out - production had marked none, and what sits under one (their
    payroll, their house) came through. Now (Neil, 12/28/2026): marked or not. An
    entity marked as a person, or one at the top of the books whose name reads as a
    person's and that nobody marked a company, with EVERYTHING under it. Read from
    the whole list, never the caller's part of it: the person may be outside that."""
    import legal_entities
    if "mcp_family" in scope:
        return scope["mcp_family"]
    rows = (await A._acct_get("/api/internal/reports/locations", {})).get("entities") or []
    tree, types = _tree(rows), scope.get("mcp_types") or {}
    names = {str(e.get("code")): str(e.get("name") or "") for e in rows if e.get("code")}

    def person(c: str) -> bool:
        if types.get(c):
            return legal_entities.is_person(types[c])
        return not tree.get(c) and bool(legal_entities.look_like_person(names.get(c, "")))
    heads = {c for c in {*tree, *types} if person(c)}
    family = {c for c in {*tree, *heads} if c in heads or heads & set(_above(c, tree))}
    over: set = set()
    for c in heads:
        over |= {a for a in _above(c, tree) if a not in family}
    scope["mcp_family"] = (family, over, tree)
    return scope["mcp_family"]


def _member_family(number, section: str = "equity", title: str = "") -> str:
    """'300' / '310' / '320' for an investor's own equity account (investor_books.partner_kind), else ''."""
    import investor_books
    no = str(number or "").strip()
    return no[:3] if investor_books.partner_kind(no, section, title) else ""


_FAMILY_WORDS = {"300": "Members' E&C accounts", "310": "Members' contributions", "320": "Members' distributions"}


def _fold_members(accounts: list, keys: tuple) -> list:
    """Each member's own capital account is Investor Relations' (its own read
    gate, never the Accounting grant alone): the three families leave as one
    line each, added up here - never a member's name or their own balance."""
    kept, folded = [], {}
    for a in accounts or []:
        fam = _member_family(a.get("account_no"), "equity", a.get("title") or "")
        if not fam:
            kept.append(a)
            continue
        f = folded.setdefault(fam, {**{k: 0 for k in keys}, "account_no": fam + "xx", "section": a.get("section") or "equity",
                                    "title": _FAMILY_WORDS[fam] + " (each member's own is read in Investor Relations)"})
        for k in keys:
            f[k] = _r2(f[k] + (a.get(k) or 0))
    return kept + [folded[k] for k in sorted(folded)]


def hidden(names, user: dict, db: Session) -> set:
    """Of these tools, the Accounting ones this person must not be shown."""
    mine = {n for n in names if n in READS}
    if not mine:
        return set()
    try:
        _door(user, db)
        return set()
    except HTTPException:
        return mine


def _wait(coro):
    """The accounting routes are async and a tool runs in a worker thread, so
    each call gets a loop of its own (as record_kinds does). An accounting app
    that is down, unset or answering nonsense is a plain refusal - never a
    500 and never a figure."""
    try:
        return asyncio.run(coro)
    except HTTPException as e:
        if e.status_code >= 500:
            raise HTTPException(424, DOWN)
        raise
    except (httpx.HTTPError, OSError, json.JSONDecodeError):
        raise HTTPException(424, DOWN)


async def _place(A, scope: dict, asked) -> tuple:
    """(`location`, `locations`, names for the source). A word is a code or a
    name on the caller's own list (report_locations); a code that is not on
    it goes to the route as it is, so `_limit` refuses it in its own words."""
    everyone = {str(e.get("code")): str(e.get("name") or "")
                for e in (await A.report_locations(scope=scope)).get("entities") or [] if e.get("code")}
    family, over, _ = await _family(A, scope)
    people = family & set(everyone)
    listed = {c: n for c, n in everyone.items() if c not in family}
    codes: list = []
    for word in A._csv(asked):
        if word in people or any(everyone[c].casefold() == word.casefold() for c in people):
            raise HTTPException(403, PERSON_BOOKS)
        w = word.casefold()
        hits = [word] if word in listed else ([c for c, n in listed.items() if n.casefold() == w]
                                              or [c for c, n in listed.items() if all(p in n.casefold() for p in w.split())])
        if len(hits) > 1:
            raise HTTPException(404, f"More than one entity matches {word!r}: " + ", ".join(f"{c} {listed[c]}" for c in hits[:8]))
        if not hits and (scope["allowed"] is None or not re.fullmatch(r"[A-Za-z0-9._-]{1,24}", word)):
            raise HTTPException(404, f"No entity you may read matches {word!r}. accounting_entities lists them.")
        if hits and hits[0] in over:            # an entity brings everything under it along
            raise HTTPException(403, f"{hits[0]} has a person's books under it. {PERSON_BOOKS}. Ask for the companies under it by code.")
        codes += [c for c in (hits or [word]) if c not in codes]
    if not codes and (people or over & set(everyone)):
        codes = sorted(set(listed) - over)      # "everything I may read" never takes a person's books along
        if not codes:
            raise HTTPException(403, PERSON_BOOKS)
        scope["mcp_left"] = LEFT_OUT
    shown = codes or (sorted(scope["allowed"]) if scope["allowed"] is not None else [])
    names = [f"{c} {listed.get(c) or ''}".strip() for c in shown] or ["Every entity"]
    return (codes[0] if len(codes) == 1 else None), (",".join(codes) if len(codes) > 1 else None), names


def _read(scope: dict, args: dict, call) -> tuple:
    """One report: the entities asked for, then `call(A, at)` - a route's own
    function, handed `at` (location, locations, scope) so it runs its own
    checks. -> (the entities by name, the route's answer)."""
    from routers import accounting as A

    async def go():
        loc, locs, names = await _place(A, scope, args.get("entities"))
        return names, await call(A, {"location": loc, "locations": locs, "scope": scope})
    return _wait(go())


# ── Dates: the Reports screen's periods and its "vs Prior Period" ────────────
def _today() -> date:
    return datetime.now(HERE).date()


def _first(y: int, m: int) -> date:              # m may run outside 1..12
    return date(y + (m - 1) // 12, (m - 1) % 12 + 1, 1)


def _last(y: int, m: int) -> date:
    d = _first(y, m)
    return d.replace(day=calendar.monthrange(d.year, d.month)[1])


def _is_month_end(d: date) -> bool:
    return d.day == calendar.monthrange(d.year, d.month)[1]


def _iso(v, what: str) -> date:
    try:
        return date.fromisoformat(str(v))
    except ValueError:
        raise HTTPException(400, f"{what} is not a date. Write it as YYYY-MM-DD.")


def _period(args: dict) -> tuple:
    """(from, to, preset) from `from` + `to` or a named period (reportModel.js
    presetRange: a month, quarter or year is the whole one; ytd ends today)."""
    f, t, name = args.get("from"), args.get("to"), args.get("period")
    if f or t:
        if not (f and t) or name:
            raise HTTPException(400, "Give from and to together, or a period - not both.")
        a, b = _iso(f, "from"), _iso(t, "to")
        if b < a:
            raise HTTPException(400, "to is before from.")
        return a, b, "custom"
    d = _today()
    q = (d.month - 1) // 3 * 3 + 1
    return {"this_month": (_first(d.year, d.month), _last(d.year, d.month)), "last_month": (_first(d.year, d.month - 1), _last(d.year, d.month - 1)),
            "this_quarter": (_first(d.year, q), _last(d.year, q + 2)), "last_quarter": (_first(d.year, q - 3), _last(d.year, q - 1)),
            "last_year": (date(d.year - 1, 1, 1), date(d.year - 1, 12, 31))}.get(name, (date(d.year, 1, 1), d)) + (name or "ytd",)


def _short(f: date, t: date, by: str = "total") -> list:
    """The stretches of a report short enough to be one person's pay: the period itself, or a month column cut to a few days."""
    t = min(t, _today())
    spans = [(f, t)]
    if by == "month":
        spans, a = [], f
        while a <= t:
            b = min(_last(a.year, a.month), t)
            spans.append((a, b))
            a = b + timedelta(days=1)
    return [(a, b) for a, b in spans if a <= b and (b - a).days + 1 < WHOLE_DAYS]


def _whole_enough(scope: dict, args: dict, book: str, spans: list) -> None:
    """Refuse a short report when lines behind it are kept in Nexus (pay, a line booked to a person): less the
    lines accounting_account_lines shows, its figure would be theirs. More lines than one read holds = the same."""
    for a, b in dict.fromkeys(spans):
        _, data = _read(scope, args, lambda A, at, a=a, b=b: A.search_ledger(
            q=None, from_=a.isoformat(), to=b.isoformat(), min_=None, max_=None, book=book, offset=0, limit=SCAN_LINES, **at))
        rows = data.get("rows") or []
        if int(data.get("total") or 0) > len(rows) or any(not x.get("journal") or _payroll(x.get("journal")) or _named_person(x) for x in rows):
            raise HTTPException(422, TOO_SHORT)


def _year_back(d: date) -> date:
    """reportModel.js yearBack: the same date a year back; a month end stays one."""
    last = calendar.monthrange(d.year - 1, d.month)[1]
    return date(d.year - 1, d.month, last if _is_month_end(d) else min(d.day, last))


def _is_ytd(f: date, t: date, preset: str) -> bool:
    """reportModel.js isYearToDate: the Year-to-Date period, or typed dates from
    January 1 to a later day of that year - never January alone or exactly Q1."""
    if preset == "ytd":
        return True
    if preset != "custom" or t < f or (f.month, f.day) != (1, 1) or f.year != t.year or t.month == 1:
        return False
    return not (t.month == 3 and _is_month_end(t))


def prior_range(f: date, t: date, preset: str, mode: str) -> tuple:
    """reportModel.js priorRange, the ONE rule behind "vs Prior Period" (Neil,
    12/09/2026): the same dates a year back for prior_year and for a year to
    date; else the whole months just before, or the same run of days."""
    if mode == "prior_year" or _is_ytd(f, t, preset):
        return _year_back(f), _year_back(t), "prior_year"
    if f.day == 1 and _is_month_end(t):
        months = (t.year - f.year) * 12 + (t.month - f.month) + 1
        return _first(f.year, f.month - months), _last(f.year, f.month - 1), "prior_period"
    back = f - timedelta(days=1)
    return back - timedelta(days=max(1, (t - f).days + 1) - 1), back, "prior_period"


# ── Laying a statement out ───────────────────────────────────────────────────
def _r2(n) -> float:
    """To the cent, a half going up - reportModel.js round2, so a total added up here reads as on the screen."""
    return math.floor(float(n or 0) * 100 + 0.5) / 100


def _cells(v: list, heads) -> dict:
    """One row's figures: one column, a comparison, or a column per month / entity."""
    if heads is None:
        return {"amount": v[0]}
    if heads == "compare":
        return {"amount": v[0], "compareAmount": v[1], "change": _r2(v[0] - v[1])}
    return {"amount": _r2(sum(v)), "byColumn": dict(zip(heads, v))}


def _lay(cols: list, order: tuple, heads) -> tuple:
    """`cols` = one {section key: [{account_no, title, amount}]} per column, as
    the accounting app sections them (never re-sectioned). An account at zero
    in every column is left out, as on the screen."""
    words, n, out, totals = dict(order), len(cols), [], {}
    for key in dict.fromkeys([k for k, _ in order] + [k for c in cols for k in c if k]):
        rows: dict = {}
        for i, c in enumerate(cols):
            for a in c.get(key) or []:
                no = str(a.get("account_no") or "")
                r = rows.setdefault(no or "~" + str(a.get("title") or ""), {"number": no, "name": str(a.get("title") or ""), "v": [0] * n})
                r["v"][i] += a.get("amount") or 0        # one line an account: the ledger's own figure, untouched
        totals[key] = [_r2(sum(r["v"][i] for r in rows.values())) for i in range(n)]
        kept = sorted((r for r in rows.values() if any(abs(x) >= 0.005 for x in r["v"])), key=lambda r: (not r["number"], r["number"]))
        if kept:
            out.append({"key": key, "label": words.get(key) or key, "total": _cells(totals[key], heads),
                        "accounts": [{"number": r["number"], "name": r["name"], **_cells(r["v"], heads)} for r in kept]})
    return out, totals


def _sections(data: dict) -> dict:
    return {str(s.get("key") or ""): s.get("accounts") or [] for s in data.get("sections") or []}


def _source(scope: dict, nexus: str, names: list, data: dict, **more) -> dict:
    return SRC.where(nexus, ledger=LEDGER, entities=names, leftOut=scope.get("mcp_left"),
                     ledgerReadAt=(data or {}).get("generated_at"), kept=KEPT, **more)


# ── The tools ────────────────────────────────────────────────────────────────
def entities(args: dict, user: dict, db: Session) -> dict:
    scope = _scope(user, db)
    from routers import accounting as A

    async def go():
        return (await A.report_locations(scope=scope), await A.list_books(scope=scope), await A.my_entity_access(scope=scope),
                await _family(A, scope))
    places, books, access, (family, _, _) = _wait(go())
    people = family & {str(e.get("code")) for e in places.get("entities") or []}
    return {"entities": [{"code": e.get("code"), "name": e.get("name") or "", **({"parent": e["parent_code"]} if e.get("parent_code") else {})}
                         for e in places.get("entities") or [] if e.get("code") and str(e.get("code")) not in people],
            **({"notHere": f"{len(people)} entit{'y is' if len(people) == 1 else 'ies are'} a person's own books, or under them: "
                           f"{PERSON_BOOKS[0].lower()}{PERSON_BOOKS[1:]}."} if people else {}),
            "books": [{"key": b["key"], "name": b["label"], "kind": b["kind"]} for b in books.get("books") or []]
            or [{"key": "accrual", "name": "Accrual", "kind": "standard"}, {"key": "cash", "name": "Cash", "kind": "standard"}],
            "access": {"limited": access["limited"], "entities": access["entities"]},
            "note": ("Your accounting access is limited to these entities and the ones under them." if access["limited"]
                     else "You may read every entity. An entity brings its sub-entities with it."),
            "source": SRC.where("Accounting > Reports (the Entity and Book pickers); Accounting > Access", ledger=LEDGER, kept=KEPT)}


def income_statement(args: dict, user: dict, db: Session) -> dict:
    scope = _scope(user, db)
    f, t, preset = _period(args)
    by, mode, book = args.get("by") or "total", args.get("compare") or "none", args.get("book") or "accrual"
    if by != "total" and mode != "none":
        raise HTTPException(400, "A comparison reads as one total. Ask for compare, or for by month or entity - not both.")
    prior = prior_range(f, t, preset, mode) if mode != "none" else None
    _whole_enough(scope, args, book, _short(f, t, by) + (_short(*prior[:2]) if prior else []))
    if by == "total":               # one read of the statement, and one more for the period beside it
        names, got = _read(scope, args, lambda A, at: asyncio.gather(*[A.report_pnl(from_=a.isoformat(), to=b.isoformat(), book=book, **at)
                                                                       for a, b in [(f, t)] + ([prior[:2]] if prior else [])]))
    else:                           # the screen's own read for a column each: sums per account per column
        names, one = _read(scope, args, lambda A, at: A.report_buckets(to=t.isoformat(), from_=f.isoformat(), by=by, book=book, **at))
        got = [one]
    if by == "total":
        cols, heads = [_sections(d) for d in got], ("compare" if prior else None)
    else:
        labels, per = got[0].get("labels") or {}, {}
        for r in got[0].get("rows") or []:
            s = r.get("section")
            if s in dict(PL):       # reportModel.js signed(): income is credits less debits, a cost debits less credits
                amount = _r2((r.get("credit") or 0) - (r.get("debit") or 0)) if s in ("revenue", "other_income") else _r2((r.get("debit") or 0) - (r.get("credit") or 0))
                per.setdefault(str(r.get("bucket") or ""), {}).setdefault(s, []).append({"account_no": r.get("account_no"), "title": r.get("title"), "amount": amount})
        keys = sorted(per, key=lambda k: (not k, k))
        cols = [per[k] for k in keys]
        heads = [k[:7] if by == "month" else (f"{k} {labels[k]}" if labels.get(k) and labels[k] != k else k or "No Entity") for k in keys]
    sections, totals = _lay(cols, PL, heads)

    def tot(k):
        return totals.get(k) or [0] * len(cols)
    gross = [_r2(a - b) for a, b in zip(tot("revenue"), tot("cogs"))]
    operating = [_r2(a - b) for a, b in zip(gross, tot("expense"))]
    net = [_r2(a + b - c) for a, b, c in zip(operating, tot("other_income"), tot("other_expense"))]
    out = {"report": "Income Statement", "from": f.isoformat(), "to": t.isoformat(), "book": book, "sections": sections,
           "subtotals": [{"label": "Gross Profit", "sums": "Revenue less Cost of Sales", **_cells(gross, heads)},
                         {"label": "Operating Income", "sums": "Gross Profit less Operating Expenses", **_cells(operating, heads)},
                         {"label": "Net Income", "sums": "Operating Income plus Other Income less Other Expenses", **_cells(net, heads)}],
           "workedOut": ADDED + ("" if by == "total" else " With a column each, an account's amount per column is its debits and credits netted here.")}
    if by != "total":
        out.update({"by": by, "columns": heads})
    if prior:
        out["compare"] = {"mode": prior[2], "from": prior[0].isoformat(), "to": prior[1].isoformat(),
                          **({"note": "A year to date is compared with the same days a year before, as on the screen."} if prior[2] != mode else {})}
    if by == "total" and got[0].get("totals"):
        out["accountingAppTotals"] = got[0]["totals"]     # the app's own, beside the ones added up here
    out["source"] = _source(scope, "Accounting > Reports > Income Statement" + ("" if by == "total" else f" (Columns: By {by.title()})"), names, got[0],
                            period={"from": f.isoformat(), "to": t.isoformat()}, book=book, compare=out.get("compare"))
    return out


def balance_sheet(args: dict, user: dict, db: Session) -> dict:
    scope = _scope(user, db)
    asof = (_iso(args["as_of"], "as_of") if args.get("as_of") else _today()).isoformat()
    book = args.get("book") or "accrual"
    names, data = _read(scope, args, lambda A, at: A.report_balance_sheet(asof=asof, book=book, **at))
    laid = _sections(data)
    if laid.get("equity"):
        laid["equity"] = _fold_members(laid["equity"], ("amount",))
    sections, _ = _lay([laid], BS, None)
    return {"report": "Balance Sheet", "asOf": asof, "book": book, "sections": sections,
            **({"accountingAppTotals": data["totals"]} if data.get("totals") else {}),
            "workedOut": "Balances are the ledger's own, signed as the accounting app gives them. Each section total is added up here, "
                         "and so are the members' capital accounts, which leave as one line a kind.",
            "source": _source(scope, "Accounting > Reports > Balance Sheet", names, data, period={"asOf": asof}, book=book)}


def trial_balance(args: dict, user: dict, db: Session) -> dict:
    scope = _scope(user, db)
    f, t, _ = _period(args)
    book = args.get("book") or "accrual"
    _whole_enough(scope, args, book, _short(f, t))
    names, data = _read(scope, args, lambda A, at: A.report_trial_balance(from_=f.isoformat(), to=t.isoformat(), book=book, **at))
    rows = [{"number": str(r.get("account_no") or ""), "name": r.get("title") or "", "section": r.get("section") or "",
             "opening": r.get("opening") or 0, "debit": r.get("debit") or 0, "credit": r.get("credit") or 0, "closing": r.get("closing") or 0}
            for r in _fold_members(data.get("rows") or [], ("opening", "debit", "credit", "closing"))
            if any(abs(r.get(k) or 0) >= 0.005 for k in ("opening", "debit", "credit", "closing"))]
    return {"report": "Trial Balance", "from": f.isoformat(), "to": t.isoformat(), "book": book,
            "accounts": sorted(rows, key=lambda r: r["number"]), **({"totals": data["totals"]} if data.get("totals") else {}),
            "note": "Opening is the balance before the period, closing the balance at its end; debits are positive. Only the members' "
                    "capital accounts are added up here: they leave as one line a kind.",
            "source": _source(scope, "Accounting > Reports > Trial Balance", names, data, period={"from": f.isoformat(), "to": t.isoformat()}, book=book)}


def cash_position(args: dict, user: dict, db: Session) -> dict:
    scope = _scope(user, db)
    asof = (_iso(args["as_of"], "as_of") if args.get("as_of") else _today()).isoformat()
    def read(A, at):
        # Several entities are read one by one and added up, and each brings what is under it: one whose
        # parent is read too would be counted twice (12/28/2026).
        tree = scope["mcp_family"][2]
        codes = A._csv(at["locations"]) or ([] if at["location"] else sorted(scope["allowed"] or []))
        tops = [c for c in codes if not set(_above(c, tree)) & set(codes)]
        if codes:
            at = {**at, "location": tops[0] if len(tops) == 1 else None, "locations": ",".join(tops) if len(tops) > 1 else None}
        return A.report_cash_position(asof=asof, **at)
    names, data = _read(scope, args, read)
    return {"report": "Cash Position", "asOf": asof, "total": data.get("total"),
            "accounts": [{"number": str(a.get("gl_code") or ""), "name": _mask(a.get("account_name")), "balance": a.get("balance"),
                          **({"lastActivity": str(a["last_activity"])[:10]} if a.get("last_activity") else {})} for a in data.get("accounts") or []],
            **({"note": data["note"]} if data.get("note") else {}),
            **({"workedOut": "Several entities are read one by one and added up account by account, as the screen's route does."}
               if data.get("locations") else {}),
            "source": _source(scope, "Accounting > Reports > Cash Position", names, data, period={"asOf": asof})}


_SSN = re.compile(r"(?<!\d)\d{3}[-. ]\d{2}[-. ]\d{4}(?!\d)")
_DIGITS = re.compile(r"(?<!\d)\d(?:[- ]?\d){8,}(?!\d)")      # nine digits or more, run together or split by spaces and dashes


def _mask(text) -> str:
    """A memo is typed by people: a Social Security number or a bank account
    or routing number in one never leaves Nexus."""
    out = _SSN.sub("[number hidden]", str(text or ""))
    def hide(m):
        digits = re.sub(r"\D", "", m.group())
        return "[number hidden]" if len(digits) == 9 else f"[number ending {digits[-4:]}]"
    return _DIGITS.sub(hide, out)


def _payroll(journal) -> bool:
    from routers.accounting_compensation import PAYROLL_JOURNALS      # the journal the payroll file posts to
    return str(journal or "").strip().upper() in PAYROLL_JOURNALS


def _some(row: dict) -> dict:
    return {k: v for k, v in row.items() if v not in ("", None)}


def _named_person(*rows) -> bool:
    """Booked to a person: the Employee dimension is on it. Pay stays in Nexus
    whatever journal it sits on - a contractor's fee and a bonus accrual are
    not on the payroll journal."""
    return any(str(r.get(k) or "").strip() for r in rows if isinstance(r, dict) for k in ("employee_id", "employee_name", "employee"))


def account_lines(args: dict, user: dict, db: Session) -> dict:
    scope = _scope(user, db)
    if _payroll(args.get("journal")):
        raise HTTPException(403, PAYROLL_WORDS)
    if _member_family(args["account"]):
        raise HTTPException(403, MEMBER_WORDS)
    f, t, _ = _period(args)
    book, limit, offset = args.get("book") or "accrual", int(args.get("limit") or PAGE), int(args.get("offset") or 0)
    # The search's own route, as a report's drill-down calls it: one account, a period, the entities. Never `employee`.
    names, data = _read(scope, args, lambda A, at: A.search_ledger(
        q=None, from_=f.isoformat(), to=t.isoformat(), account=args["account"], journals=args.get("journal"), departments=args.get("department"),
        vendor=args.get("vendor"), customer=args.get("customer"), min_=None, max_=None, book=book, offset=offset, limit=limit, **at))
    raw = data.get("rows") or []
    lines = [_some({"date": str(x.get("entry_date") or "")[:10], "entryId": x.get("entry_id"), "entryNo": x.get("entry_no"), "doc": x.get("doc"),
                    "journal": x.get("journal"), "account": x.get("gl_code"), "accountName": x.get("account_name"),
                    "entity": x.get("location"), "entityName": x.get("location_name"), "description": _mask(x.get("description")),
                    "memo": _mask(x.get("memo")), "vendorId": x.get("vendor_id"), "vendor": x.get("vendor_name"),
                    "customerId": x.get("customer_id"), "customer": x.get("customer_name"), "department": x.get("department"),
                    "departmentName": x.get("department_name"), "debit": x.get("debit") or 0, "credit": x.get("credit") or 0})
             # No journal named = it cannot be told from payroll. Booked to a person = pay, whatever the journal.
             for x in raw if x.get("journal") and not _payroll(x.get("journal")) and not _named_person(x)
             and str(x.get("location") or "") not in scope["mcp_family"][0]]
    debit, credit = _r2(sum(x["debit"] for x in lines)), _r2(sum(x["credit"] for x in lines))
    # The ledger's own sums cover every line of the result, the ones left out included - so they are never
    # given: a hidden line's amount would be the difference. What is added up is what is shown.
    out = {"account": args["account"], "from": f.isoformat(), "to": t.isoformat(), "book": book, "total": int(data.get("total") or 0),
           "shownDebit": debit, "shownCredit": credit, "shownNet": _r2(debit - credit),
           "offset": offset, "more": offset + len(raw) < int(data.get("total") or 0), "lines": lines,
           "workedOut": "total counts every line of the result. shownDebit, shownCredit and shownNet are the lines on THIS page added up "
                        "here - page through with offset for the rest. The account's own total for a period is on the statement. "
                        "There is no running balance: the ledger search does not give one."}
    if len(raw) != len(lines):
        out["leftOut"] = {"lines": len(raw) - len(lines),
                          "why": f"On the payroll journal, on no named journal, or booked to a person. {PAYROLL_WORDS}. They are in no sum here."}
    out["source"] = _source(scope, f"Accounting > Reports > General Ledger, account {args['account']} (or any report figure's ledger lines)", names, data,
                            period={"from": f.isoformat(), "to": t.isoformat()}, book=book,
                            filters=_some({k: args.get(k) for k in ("vendor", "customer", "department", "journal")}))
    return out


def spend_by(args: dict, user: dict, db: Session) -> dict:
    scope = _scope(user, db)
    f, t, _ = _period(args)
    by, book = args.get("by") or "vendor", args.get("book") or "accrual"
    limit, offset = int(args.get("limit") or PAGE), int(args.get("offset") or 0)
    _whole_enough(scope, args, book, _short(f, t))
    names, data = _read(scope, args, lambda A, at: A.report_buckets(to=t.isoformat(), from_=f.isoformat(), by=by, book=book, **at))
    labels, found = data.get("labels") or {}, {}
    for r in data.get("rows") or []:            # vendorSpend.js spendLayout: spend accounts only, debits less credits
        amount = _r2((r.get("debit") or 0) - (r.get("credit") or 0))
        if r.get("section") in SPEND and amount:
            code = str(r.get("bucket") or "")
            b = found.setdefault(code, {"code": code, "name": (labels.get(code) if labels.get(code) != code else "") or ("" if code else f"No {by.title()}"), "accounts": {}})
            a = b["accounts"].setdefault(str(r.get("account_no") or ""), {"number": str(r.get("account_no") or ""), "name": r.get("title") or "", "amount": 0})
            a["amount"] = _r2(a["amount"] + amount)
    rows = [{"code": b["code"], "name": b["name"], "amount": _r2(sum(a["amount"] for a in b["accounts"].values())),
             "accounts": sorted(b["accounts"].values(), key=lambda a: a["number"])} for b in found.values()]
    rows.sort(key=lambda b: (not b["code"], -b["amount"], b["name"]))
    return {"report": "Spend by Vendor" if by == "vendor" else f"Spend by {by.title()}", "by": by, "from": f.isoformat(), "to": t.isoformat(), "book": book,
            "count": len(rows), "total": _r2(sum(b["amount"] for b in rows)), "offset": offset, "more": offset + limit < len(rows),
            "rows": rows[offset:offset + limit],
            "workedOut": "Spend is the cost of sales and expense accounts, debits less credits, added up here per " + by + " from the ledger's sums per "
                         "account - as the Spend by Vendor screen does. accounting_account_lines opens the lines behind any account.",
            "source": _source(scope, "Accounting > Reports > Spend by Vendor" if by == "vendor" else f"Accounting > Reports > Income Statement (Columns: By {by.title()})",
                              names, data, period={"from": f.isoformat(), "to": t.isoformat()}, book=book)}


def entry(args: dict, user: dict, db: Session) -> dict:
    scope = _scope(user, db)
    from routers import accounting as A
    try:
        data = _wait(A.ledger_entry(args["id"], scope=scope))    # refuses an entry with a line outside the caller's entities
    except HTTPException as e:
        if e.status_code in (403, 404):                          # one answer for "not there" and "not yours"
            raise HTTPException(404, NO_ENTRY)
        raise
    head, extra = data.get("entry") or {}, [g for g in data.get("intacct") or [] if isinstance(g, dict)]
    if not data.get("lines"):
        raise HTTPException(404, NO_ENTRY)
    people = _wait(_family(A, scope))[0]
    if any(str(x.get("location") or "") in people for x in data["lines"]):
        raise HTTPException(404, NO_ENTRY)
    journal = next((g.get("journal") for g in extra if g.get("journal")), "") or head.get("journal") or ""
    # Pay stays in Nexus: a payroll entry is refused, and so is one that does not say which journal it is on.
    if not journal or any(_payroll(j) for j in [journal] + [g.get("journal") for g in extra]):
        raise HTTPException(403, PAYROLL_WORDS if journal else "This entry does not say which journal it is on, so it is read in Nexus")
    if _named_person(*extra, *data["lines"]):
        raise HTTPException(403, PERSON_LINE)
    lines = []
    for i, x in enumerate(data.get("lines") or []):
        g = next((g for g in extra if g.get("record_no") and g.get("record_no") == x.get("intacct_record_no")), {})
        fam = _member_family(x.get("gl_code"), "equity", x.get("account_name") or "")
        if fam:                                # a member's own capital account: the kind of account, never whose
            x = {**x, "gl_code": fam + "xx", "account_name": _FAMILY_WORDS[fam], "description": ""}
            g = {}
        lines.append(_some({"line": x.get("line_no") or i + 1, "account": x.get("gl_code"), "accountName": x.get("account_name"),
                            "entity": x.get("location"), "entityName": x.get("location_name"), "department": x.get("department"),
                            "departmentName": x.get("department_name"), "memo": _mask(x.get("description") or g.get("memo")),
                            "vendorId": g.get("vendor_id"), "vendor": g.get("vendor_name"), "customerId": g.get("customer_id"),
                            "customer": g.get("customer_name"), "debit": x.get("debit") or 0, "credit": x.get("credit") or 0}))     # never the employee
    day = str(head.get("entry_date") or "")[:10]
    return {"entry": _some({"id": args["id"], "entryNo": head.get("entry_no"), "date": day, "postedAt": str(head.get("posted_at") or "")[:10],
                            "journal": journal, "title": _mask(head.get("narration")),
                            "batchNo": next((g.get("batch_no") for g in extra if g.get("batch_no")), ""),
                            "doc": next((g.get("doc") for g in extra if g.get("doc")), "")}),
            "lines": lines, "debit": _r2(sum(x["debit"] for x in lines)), "credit": _r2(sum(x["credit"] for x in lines)),
            "workedOut": "debit and credit are the lines added up here. The Employee column is never given.",
            "source": _source(scope, f"Accounting > any report's ledger lines > Entry {head.get('entry_no') or args['id']}",
                              sorted({str(x.get("entityName") or x.get("entity") or "") for x in lines} - {""}), data, period={"date": day}, journal=journal)}


RUN = {"accounting_entities": entities, "accounting_income_statement": income_statement, "accounting_balance_sheet": balance_sheet,
       "accounting_trial_balance": trial_balance, "accounting_cash_position": cash_position, "accounting_account_lines": account_lines,
       "accounting_spend_by_vendor": spend_by, "accounting_entry": entry}
