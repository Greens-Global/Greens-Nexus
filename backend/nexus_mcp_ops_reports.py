"""Operations REPORTS on the Nexus MCP server (Neil, 12/26/2026: "Definitely
ready to start adding accounting and ops reports where we can start asking
the data" and "Any information that comes out should provide the sources to
the mcp so we can back validate any mess ups"; docs/Nexus-MCP.md).

READ ONLY. Six reports at the FACILITY and UNIT-TYPE level, dollars included
- Neil's call lifts facility_numbers' "never a dollar figure" for reports,
and only for reports. Each one is the Operations screen's own function, so
the figures are the ones a person can open in Nexus and check:

  ops_rent_roll       ops_reports.run: Occupancy Statistics + Gross Potential Analysis
  ops_revenue         ops_reports.run: Historical Management Summary by month (asked for,
                      Receipts by Charge Type or Accounts Receivable for the period)
  ops_delinquency     ops_reports.run: Aged Receivables, added up per facility
  ops_rates           cubby.summary + routers.facility_ops._market (CMA Overview), with
                      our last recorded change and what is pending per unit type
  ops_rent_increases  the Rent Changes batches (routers/ops_revenue.py), counts and totals
  ops_activity        ops_reports.run: Move-In / Move-Out Detail, by month and unit type

The doors are Operations' own, asked at every call: nexus_mcp_operations._reach
(the module's door, the area's off switch, ops_access.reach for which
facilities); rent increases keep Revenue Management's tighter door. A facility
outside a person's reach is not there, in the words of one that does not exist.

TENANTS STAY OUT: never a name, a unit number, a contact detail, a gate code,
a plate, one tenant's balance or one lease. Where a report's rows are tenant
by tenant only what they add up to leaves here, and a report's `groups` (the
tenants behind a line) are never read. Nothing here writes to Nexus or to
Cubby. Money is Cubby's cents, handed over as dollars.
"""
from __future__ import annotations

from collections import Counter, defaultdict
from datetime import date, datetime, timedelta, timezone

from fastapi import HTTPException
from sqlalchemy.orm import Session

import models
import nexus_mcp_areas as H
import nexus_mcp_operations as OPS
import nexus_mcp_source as SRC

AREA = H.OPERATIONS
MONTHS_MAX = 24
BATCHES_MAX = 200             # the Rent Changes list's own limit
STALE = "No recent count from Cubby."
NONE = "No storage facility is connected for you in Operations."
NO_REVENUE = "Rent increases are read by Managers and above, or an Operations grant at Full."
SYSTEM = "Cubby, synced into Nexus"
REPORTS = "Operations > Reports > Reports Center > "

_FACILITY = {"type": "string", "minLength": 0, "maxLength": 120,
             "description": "A facility's name, like \"Temecula\" (part of it is enough). Leave out for all of the caller's."}
_YM = {"type": "string", "minLength": 7, "maxLength": 7, "pattern": r"^\d{4}-(0[1-9]|1[0-2])$"}
_PERIOD = {"months": {"type": "integer", "minimum": 1, "maximum": MONTHS_MAX},
           "from": {**_YM, "description": "YYYY-MM, the first month. With `to` or with `months`, never both."},
           "to": {**_YM, "description": "YYYY-MM, the last month (this month unless given)."}}
_SAYS = " Facility and unit-type level only: never a tenant, a unit number or one tenant's balance."


def _tool(name: str, title: str, about: str, props: dict, required=()) -> dict:
    return {"name": name, "title": title, "description": about + _SAYS,
            "inputSchema": {"type": "object", "additionalProperties": False, "required": list(required), "properties": props},
            "annotations": {"readOnlyHint": True, "destructiveHint": False, "idempotentHint": True, "openWorldHint": False}}


READ_TOOLS = [
    _tool("ops_rent_roll", "Rent Roll by Unit Type",
          "The caller's storage facilities by unit type, or by facility alone: units, rented, vacant, occupancy, street "
          "rate, average in-place rent, gross potential and actual rent, vacancy loss and rent against street, in dollars.",
          {"facility": _FACILITY, "group": {"type": "string", "minLength": 1, "maxLength": 12, "enum": ["unit_type", "facility"]}}),
    _tool("ops_revenue", "Collected by Month",
          f"Dollars each facility collected by month (6 months unless given, {MONTHS_MAX} at most), with failed payments, "
          "occupancy and rent roll at month end. For ONE facility and 12 months or fewer, `breakdown` adds receipts by "
          "charge type (collected) or what was billed and taken off (billed).",
          {"facility": _FACILITY, **_PERIOD,
           "breakdown": {"type": "string", "minLength": 1, "maxLength": 12, "enum": ["none", "collected", "billed"]}}),
    _tool("ops_delinquency", "Past Due by Age",
          "Past-due dollars and the number of tenants per facility, by age: 0-30, 31-60, 61-90, 91-120, 120+ days.", {"facility": _FACILITY}),
    _tool("ops_rates", "Street Rates and Competitors",
          "One facility's street rates by unit type with average in-place rent, the last and any pending rate change, and "
          "each competitor's surveyed rates. It never changes a rate.",
          {"facility": {**_FACILITY, "minLength": 1, "description": "The facility's name, like \"Temecula\"."}}, ("facility",)),
    _tool("ops_rent_increases", "Rent Increase Batches",
          "Rent increase batches and where each stands (draft to applied, or canceled): the number of tenants, average "
          "percent, monthly and yearly dollars, and how many are in Cubby.",
          {"facility": _FACILITY, "state": {"type": "string", "minLength": 1, "maxLength": 8, "enum": ["open", "all"],
                                            "description": "open = not applied or canceled yet; all is the default."}}),
    _tool("ops_activity", "Move-Ins and Move-Outs",
          f"Move-ins, move-outs and the net per facility, by month and unit type (6 months unless given, {MONTHS_MAX} at "
          "most).", {"facility": _FACILITY, **_PERIOD}),
]
READS = {t["name"] for t in READ_TOOLS}


# ── doors, facilities, the period ────────────────────────────────────────────
def _revenue_door(user: dict, db: Session) -> None:
    """Revenue Management's own door (routers/ops_revenue.py): tighter than the rest of Operations."""
    import auth
    try:
        auth.require_level_or_module(3, "operations", "full")(user=dict(user), db=db)
    except HTTPException:
        raise HTTPException(403, NO_REVENUE)


def hidden(names, user: dict, db: Session) -> set:
    """Of these tools, the report ones this person must not be shown."""
    mine = {n for n in names if n in READS}
    if not mine:
        return set()
    try:
        OPS._reach(user, db)
    except HTTPException:
        return mine
    try:
        _revenue_door(user, db)
    except HTTPException:
        return mine & {"ops_rent_increases"}
    return set()


def _scope(args: dict, user: dict, db: Session) -> dict:
    """The caller's facilities (one, when a name was given): `names` are the
    ones Cubby synced lately, `stale` the ones it did not, `all` both."""
    import ops_access
    import perf_kpis
    reached = OPS._reach(user, db)
    F = models.CubbyFacility
    rows = [f for f in db.query(F).filter(F.enabled.is_(True)).all() if ops_access.sees(reached, f.facility_id)]
    mine = {f.facility_id: perf_kpis.short_name(f.name or f.facility_id) for f in rows}
    words = (args.get("facility") or "").strip().casefold()
    if words:
        hits = {i: n for i, n in mine.items() if n.casefold() == words} or \
               {i: n for i, n in mine.items() if all(w in n.casefold() for w in words.split())}
        if len(hits) != 1:
            raise HTTPException(404, ("More than one of your facilities matches that: " + ", ".join(sorted(hits.values()))) if hits
                                else "None of your facilities matches that. Yours: " + ", ".join(sorted(mine.values())))
        mine = hits
    # The same patience as facility_numbers: a copy Cubby has not refreshed in STALE_DAYS is no reading.
    floor = (datetime.now(timezone.utc) - timedelta(days=OPS.STALE_DAYS)).isoformat()[:19]
    synced = {f.facility_id: f.synced_at or "" for f in rows if f.facility_id in mine}
    fresh = {i: n for i, n in sorted(mine.items(), key=lambda kv: kv[1].lower()) if synced[i][:19] >= floor}
    return {"all": mine, "names": fresh, "stale": sorted(n for i, n in mine.items() if i not in fresh), "synced": synced}


def _answer(sc: dict, nexus: str, body: dict, as_of: str = "", system: str = SYSTEM, **pins) -> dict:
    """The body, the facilities left out as stale, and where to check it in Nexus."""
    out = dict(body)
    if not sc["all"]:
        out["note"] = NONE
    if sc["stale"]:
        out["notRead"] = [{"facility": n, "note": STALE} for n in sc["stale"]]
    out["source"] = SRC.where(nexus, system=system, facilities=sorted(sc["names"].values()), money="US dollars",
                              asOf=as_of or min((sc["synced"][i] for i in sc["names"]), default=""), **pins)
    return out


def _run(kind: str, sc: dict, start: str = "", end: str = "", options: dict | None = None) -> dict:
    """One Operations report (what GET /ops-reports/run/{kind} calls), for the caller's facilities only."""
    import cubby
    import ops_reports
    if not sc["names"]:       # an empty list would mean EVERY facility to ops_reports.run
        raise HTTPException(404, NONE)
    try:
        return ops_reports.run(kind, "", start, end, list(sc["names"]), options)
    except ops_reports.ReportError as e:
        raise HTTPException(e.status, e.message)
    except cubby.CubbyError as e:
        raise HTTPException(424, f"Cubby did not answer: {e.message}")


def _period(args: dict) -> tuple[str, str]:
    """(first day, last day) of whole months, the last one cut at today. `months`
    counts back from `to`, or on from `from` (12/28/2026: beside `from` it was ignored)."""
    today = H.today()
    first, last, months = args.get("from"), args.get("to"), args.get("months")
    if first and last and months:
        raise HTTPException(422, "Give two of from, to and months, not all three.")

    def step(ym: str, n: int) -> str:
        at = int(ym[:4]) * 12 + int(ym[5:7]) - 1 + n
        return f"{at // 12:04d}-{at % 12 + 1:02d}"
    if first and months:
        last = step(first, int(months) - 1)
    last = last or today.isoformat()[:7]
    first = first or step(last, 1 - int(months or 6))
    y, m = int(last[:4]), int(last[5:7])
    count = (y - int(first[:4])) * 12 + m - int(first[5:7]) + 1
    if count < 1:
        raise HTTPException(422, "The first month is after the last month.")
    if count > MONTHS_MAX:
        raise HTTPException(422, f"That is {count} months. Ask for {MONTHS_MAX} months at most at a time.")
    end = min(date(y + (m == 12), m % 12 + 1, 1) - timedelta(days=1), today)
    if first + "-01" > end.isoformat():
        raise HTTPException(422, "That period has not started yet.")
    return first + "-01", end.isoformat()


def _usd(cents):
    """Cubby keeps money in cents; every figure leaves here in dollars."""
    return None if cents is None else round(cents / 100, 2)


def _pct(top, under):
    return round(100.0 * top / under, 1) if under else None


# ── 1. the rent roll by unit type ────────────────────────────────────────────
_RR_SUM = ("units", "rented", "vacant", "offMarket", "grossPotentialRent", "actualRent", "vacancyLoss", "rentLessStreet")
_RR_MONEY = {"streetRate", "averageRent", "averageStreetRate", "grossPotentialRent", "actualRent", "vacancyLoss", "rentLessStreet"}


def _rr_storage(rows: list) -> dict:
    """Occupancy as the report's own headline (ops_reports._sum_occupancy) and ops_revenue read it (12/28/2026: it took
    mailboxes in): rented storage units out of the rentable ones. Mailboxes stand beside it, in every other figure."""
    own, boxes = [r for r in rows if not r["_box"]], [r for r in rows if r["_box"]]
    return {"occupancyPct": _pct(sum(r["rented"] for r in own), sum(r["_rentable"] for r in own)),
            **({"mailboxes": {"units": sum(r["units"] for r in boxes), "rented": sum(r["rented"] for r in boxes)}} if boxes else {})}


def _rr_line(t: dict, occupancy: dict) -> dict:
    """A rent roll line in cents -> with its rates, in dollars."""
    t = {**t, **occupancy,
         "averageRent": round(t["actualRent"] / t["rented"]) if t["rented"] else None,
         "averageStreetRate": round(t["grossPotentialRent"] / t["units"]) if t["units"] else None,
         "economicOccupancyPct": _pct(t["actualRent"], t["grossPotentialRent"])}
    return {k: (_usd(v) if k in _RR_MONEY else v) for k, v in t.items()}


def ops_rent_roll(args: dict, user: dict, db: Session) -> dict:
    sc = _scope(args, user, db)
    nexus = REPORTS + "Occupancy Statistics and Gross Potential Analysis"
    if not sc["names"]:
        return _answer(sc, nexus, {"facilities": []})
    occ, gp = _run("occupancy-statistics", sc), _run("gross-potential", sc)
    more = {(r["_f"], r["type"]): r for r in gp["rows"]}       # its lines only: `groups` lists units and tenants
    by, own = defaultdict(list), defaultdict(list)
    for r in occ["rows"]:
        own[r["_f"]].append(r)
        g = more.get((r["_f"], r["type"])) or {}
        by[r["_f"]].append({"unitType": r["type"], "units": r["units"], "rented": r["rented"], "vacant": r["vacant"],
                            "offMarket": r["off"], "streetRate": r["street"], "grossPotentialRent": r["potential"],
                            "actualRent": r["rent"], "vacancyLoss": g.get("loss") or 0, "rentLessStreet": g.get("variance") or 0})
    rows = []
    for fid, name in sc["names"].items():
        row = {"facility": name, "total": _rr_line({k: sum(t[k] for t in by[fid]) for k in _RR_SUM}, _rr_storage(own[fid]))}
        if (args.get("group") or "unit_type") == "unit_type":
            row["unitTypes"] = [_rr_line(t, {"occupancyPct": r["occ"], **({"kind": "mailbox"} if r["_box"] else {})})
                                for t, r in zip(by[fid], own[fid])]
        rows.append(row)
    t, g = occ["totals"], gp["totals"]                         # every facility together is the reports' own total line
    every = _rr_line({"units": t.get("units") or 0, "rented": t.get("rented") or 0, "vacant": t.get("vacant") or 0,
                      "offMarket": t.get("off") or 0, "grossPotentialRent": t.get("potential") or 0,
                      "actualRent": t.get("rent") or 0, "vacancyLoss": g.get("loss") or 0, "rentLessStreet": g.get("variance") or 0},
                     _rr_storage(occ["rows"]))
    return _answer(sc, nexus, {
        "facilities": rows, "all": every,
        "reading": "streetRate is the unit type's most common street (standard) rate; grossPotentialRent is the street rate "
                   "on every unit; vacancyLoss is the street rate on units not rented; rentLessStreet is in-place rent "
                   "less street on rented units (negative = tenants pay under street). occupancyPct is rented storage units "
                   "out of the rentable ones; mailboxes are in the units, rented, vacant and rent figures, never in it."},
        as_of=occ.get("syncedAt") or "", asOfDay=occ.get("asOf"),
        figures="Units, street rates and rents are Cubby's rent roll, grouped by unit type as the two reports group them. "
                "Per-facility totals and averages are added up here from those lines.")


# ── 2. collected by month ────────────────────────────────────────────────────
def _breakdown(how: str, sc: dict, start: str, end: str) -> dict:
    """The period's money by kind for ONE facility, from Cubby's ledger: the report's total line only."""
    import ops_reports
    if len(sc["names"]) != 1:
        raise HTTPException(422, "Ask for one facility to get the breakdown.")
    if how == "collected":
        got, title = _run("receipts-by-charge-type", sc, start, end), "Receipts by Charge Type"
        lines = [{"chargeType": r["charge"], "received": _usd(r["amount"]), "sharePct": r["share"]} for r in got["rows"]]
        body = {"basis": "Cash: what the money received in the period paid for.", "lines": lines,
                "received": _usd(got["totals"].get("amount") or 0)}
    else:
        got, title = _run("ar-activity", sc, start, end), "Accounts Receivable"
        t = got["totals"]
        body = {"basis": "Accrual: what each kind did to what tenants owe. Charges add; payments, waivers and discounts subtract.",
                "beginningBalance": _usd(t.get("beginning") or 0),
                "lines": [{"kind": label, "amount": _usd(t.get(key) or 0)} for key, label in ops_reports.AR_CATS],
                "endingBalance": _usd(t.get("ending") or 0)}
    return _answer(sc, REPORTS + title, {**body, "notes": got["notes"]}, as_of=got.get("fetchedAt") or "",
                   system="Cubby's general ledger, read by month and kept in Nexus", period=got.get("period"))


def ops_revenue(args: dict, user: dict, db: Session) -> dict:
    sc = _scope(args, user, db)
    start, end = _period(args)
    nexus, period = REPORTS + "Historical Management Summary (Split By Month)", {"from": start, "to": end}
    if not sc["names"]:
        return _answer(sc, nexus, {"facilities": []}, period=period)
    got = _run("historical-management-summary", sc, start, end, {"split": "month"})
    by, cents = defaultdict(list), defaultdict(int)
    for r in got["rows"]:
        cents[r["_f"]] += r["receipts"]
        by[r["_f"]].append({"month": r["from"][:7], "from": r["from"], "to": r["to"], "collected": _usd(r["receipts"]),
                            "failedPayments": r["failed"], "rentableUnits": r["units"], "occupiedAtMonthEnd": r["occupied"],
                            "occupancyPct": r["occ"], "rentRollAtMonthEnd": _usd(r["rentRoll"])})
    out = {"from": start, "to": end,
           "facilities": [{"facility": name, "collected": _usd(cents[fid]), "months": by[fid]} for fid, name in sc["names"].items()],
           "all": {"collected": _usd(got["totals"].get("receipts") or 0), "failedPayments": got["totals"].get("failed") or 0},
           "notes": got["notes"]}
    how = args.get("breakdown") or "none"
    if how != "none":
        try:
            out[how] = _breakdown(how, sc, start, end)
        except HTTPException as e:       # the months above still stand when the ledger cannot be read
            out[how] = {"note": f"Not read: {e.detail}"}
    return _answer(sc, nexus, out, as_of=got.get("syncedAt") or "", period=period,
                   figures="Collected is Cubby's successful payments in each month; occupancy and rent roll at month end are "
                           "rebuilt from Cubby's lease history. Each facility's collected total is added up here.")


# ── 3. past due by age ───────────────────────────────────────────────────────
def ops_delinquency(args: dict, user: dict, db: Session) -> dict:
    import ops_reports
    sc = _scope(args, user, db)
    nexus = REPORTS + "Aged Receivables"
    if not sc["names"]:
        return _answer(sc, nexus, {"facilities": []})
    got = _run("aged-receivables", sc)
    ages = [(k.lower(), label) for k, label in ops_reports.AGING_COLS]
    per = {fid: {"total": 0, "who": set(), "ages": {k: [0, set()] for k, _ in ages}} for fid in sc["names"]}
    for n, r in enumerate(got["rows"]):                       # one line a lease: only its sums and a head count leave here
        x, who = per[r["_f"]], r.get("_c") or f"line-{n}"
        x["total"] += r["total"]
        x["who"].add(who)
        for k, _ in ages:
            if (r.get(k) or 0) > 0:
                x["ages"][k][0] += r[k]
                x["ages"][k][1].add(who)

    def line(total: int, tenants: int, amounts: dict) -> dict:
        rest = total - sum(a for a, _ in amounts.values())
        return {"pastDue": _usd(total), "tenantsPastDue": tenants,
                "buckets": [{"bucket": label, "pastDue": _usd(amounts[k][0]), "tenants": amounts[k][1]} for k, label in ages],
                **({"notInABucket": _usd(rest)} if rest else {})}
    rows = [{"facility": name, **line(per[fid]["total"], len(per[fid]["who"]),
                                      {k: (a, len(w)) for k, (a, w) in per[fid]["ages"].items()})}
            for fid, name in sc["names"].items()]
    t = got["totals"]
    every = line(t.get("total") or 0, sum(len(x["who"]) for x in per.values()),
                 {k: (t.get(k) or 0, sum(len(x["ages"][k][1]) for x in per.values())) for k, _ in ages})
    return _answer(sc, nexus, {"facilities": rows, "all": every}, as_of=got.get("syncedAt") or "", asOfDay=got.get("asOf"),
                   figures="Balances and their ages are Cubby's aged receivables as of the last sync. Per-facility sums and "
                           "the count of tenants in each bucket are added up here; a tenant with two units counts once.")


# ── 4. street rates and competitors ──────────────────────────────────────────
def _moved(on: str, old_std, new_std, old_web, new_web, how: str) -> dict:
    return {"on": (on or "")[:10], "standardRate": {"from": _usd(old_std), "to": _usd(new_std)},
            "webRate": {"from": _usd(old_web), "to": _usd(new_web)}, "how": how}


def _rate_changes(db: Session, fid: str) -> tuple[dict, dict]:
    """({unit type: our last recorded change}, {unit type: what is still pending}) in three reads -
    the rule routers.ops_cma._last_change_on applies one unit type at a time."""
    from routers import ops_cma as CMA
    P, C, D = models.OpsRatePush, models.OpsCmaChange, models.OpsRateDraft
    last, pending = {}, {}
    for p in db.query(P).filter(P.facility_id == fid, P.status.in_(("ok", "entered", "unknown", "mismatch"))).all():
        if (p.pushed_at or "") > (last.get(p.unit_type) or {}).get("on", ""):
            last[p.unit_type] = {**_moved(p.pushed_at, p.old_set_cents, p.new_set_cents, p.old_sell_cents, p.new_sell_cents,
                                          "Entered in Cubby" if p.status == "entered" else "Pushed to Cubby"), "on": p.pushed_at or ""}
    for c in db.query(C).filter(C.facility_id == fid, C.kind == "rate").all():
        if c.status in CMA.OPEN:
            words = (f"approved, queued for {c.effective_date}" if c.status == "approved" and c.send_mode == "effective"
                     and c.effective_date else "approved, not sent yet" if c.status == "approved"
                     else CMA._OPEN_WORDS.get(c.status, c.status))
            pending[c.unit_type] = {"state": words, "newStandardRate": _usd(c.new_standard_cents), "newWebRate": _usd(c.new_web_cents),
                                    "approvedOn": (c.approved_at or "")[:10]}
        elif c.status in ("pushed", "entered") + CMA.SENT_BEFORE and (c.done_at or "") > (last.get(c.unit_type) or {}).get("on", ""):
            last[c.unit_type] = {**_moved(c.done_at, c.old_standard_cents, c.new_standard_cents, c.old_web_cents, c.new_web_cents,
                                          "Entered in Cubby" if c.status == "entered" else "Pushed to Cubby"), "on": c.done_at or ""}
    for d in db.query(D).filter(D.facility_id == fid).all():
        pending.setdefault(d.unit_type, {"state": "proposed, not reviewed yet", "newStandardRate": _usd(d.proposed_set_cents),
                                         "newWebRate": _usd(d.proposed_cents), "proposedOn": (d.updated_at or "")[:10]})
    return {k: {**v, "on": v["on"][:10]} for k, v in last.items()}, pending


def ops_rates(args: dict, user: dict, db: Session) -> dict:
    import cubby
    from routers import facility_ops
    sc = _scope(args, user, db)
    nexus = "Operations > Revenue Management > Rate Management > Rates > CMA Overview"
    fid = next(iter(sc["names"]), "")
    try:      # the facility as the Operations screens hold it (facility_ops._facility reads the same summary)
        fac = next((f for f in cubby.summary()["facilities"] if f["id"] == fid), None) if fid else None
    except cubby.CubbyError as e:
        raise HTTPException(424, f"Cubby did not answer: {e.message}")
    if fac is None:
        return _answer(sc, nexus, {"unitTypes": [], "competitors": []})
    market = facility_ops._market(db, fac)
    last, pending = _rate_changes(db, fid)
    types = [{"unitType": r["name"], "units": r["total"], "rented": r["rented"], "vacant": r["vacant"],
              "streetRate": _usd(r["street"]), "averageRent": _usd(r["averageRent"]) if r["rented"] else None,
              "competitorsCompared": r["competitors"], "marketLow": _usd(r["marketLow"]), "marketMedian": _usd(r["marketMedian"]),
              "marketHigh": _usd(r["marketHigh"]), "lowestBy": r["lowestBy"], "newestSurvey": r["newestObservation"],
              "suggestedRate": _usd(r["suggested"]), "why": r["why"],
              **({"lastChange": last[r["name"]]} if r["name"] in last else {}),
              **({"pending": pending[r["name"]]} if r["name"] in pending else {})}
             for r in sorted(market["rows"], key=lambda r: r["name"])]
    comps = []
    for c in market["competitors"]:
        newest: dict = {}
        for x in c["rates"]:                                  # newest first: one line a size, its latest survey
            newest.setdefault((x["width"], x["depth"], x["parking"]), x)
        comps.append({"competitor": c["name"], "distanceMiles": c["distanceMiles"], "rates": [
            {"size": f"{x['width']:g}x{x['depth']:g}", "kind": "parking" if x["parking"] else "storage", "rate": _usd(x["rate"]),
             "onlineRate": _usd(x["online"]), "promo": (x["promo"] or "")[:120], "surveyedOn": x["observedOn"], "from": x["source"]}
            for x in newest.values()]})
    return _answer(sc, nexus, {
        "facility": sc["names"][fid], "unitTypes": types, "competitors": comps,
        "reading": f"Market figures count competitor rates surveyed in the last {market['freshDays']} days, at least "
                   f"{market['minCompetitors']} of them for a suggestion. suggestedRate is Nexus's rule, not a change: "
                   "nothing here changes a rate."},
        as_of=fac.get("syncedAt") or "", asOfDay=fac.get("asOf"),
        figures="Street rates, units and in-place rent are Cubby's rent roll; competitor rates are the surveys and "
                "website readings kept in Nexus (Comp Set); last and pending changes are Nexus's own records "
                "(Rate History, Review & Push).")


# ── 5. rent increase batches ─────────────────────────────────────────────────
def ops_rent_increases(args: dict, user: dict, db: Session) -> dict:
    import ops_revenue as rev
    sc = _scope(args, user, db)
    _revenue_door(user, db)
    B, C = models.OpsRevenueBatch, models.OpsRevenueChange
    names = sc["all"]                                          # Nexus's own records: a stale Cubby copy hides nothing
    q = db.query(B).filter(B.facility_id.in_(list(names)))
    if (args.get("state") or "all") == "open":
        q = q.filter(B.status.in_(rev.OPEN_BATCH))
    batches = q.order_by(B.created_at.desc()).limit(BATCHES_MAX).all() if names else []
    # ONE read for every batch's rows, and only the columns that add up: never a tenant's or a unit's name.
    per = defaultdict(list)
    if batches:
        for bid, status, cur, new in (db.query(C.batch_id, C.status, C.current_cents, C.new_cents)
                                      .filter(C.batch_id.in_([b.id for b in batches])).all()):
            per[bid].append((status or "pending", cur or 0, new or 0))
    rows, kept, tenants, cents = [], 0, 0, 0
    for b in batches:
        live = [c for c in per[b.id] if c[0] not in rev.OUT]   # the figures routers.ops_revenue._batch_out shows
        monthly = sum(new - cur for _, cur, new in live)
        steps = [100.0 * (new - cur) / cur for _, cur, new in live if cur]
        states = dict(Counter(rev.CHANGE_STATUS.get(status, status) for status, _, _ in per[b.id]))
        rows.append({"facility": names[b.facility_id], "strategy": b.strategy_name or "",
                     "scope": b.scope_label if b.scope_type == "unit_type" else "Selected tenants",   # the label may name one tenant
                     "status": b.status, "createdOn": (b.created_at or "")[:10], "noticeDate": b.notice_date or "",
                     "effectiveDate": b.effective_date or "", "tenants": len(live),
                     "averageIncreasePct": round(sum(steps) / len(steps), 1) if steps else None,
                     "monthlyIncrease": _usd(monthly), "annualIncrease": _usd(monthly * 12),
                     "inCubby": sum(1 for c in live if c[0] in rev.IN_CUBBY),
                     "confirmedOrEntered": sum(1 for c in live if c[0] in rev.DONE), "byState": states})
        if b.status != "canceled":
            kept, tenants, cents = kept + 1, tenants + len(live), cents + monthly
    out = {"batches": rows, "all": {"batches": kept, "tenants": tenants, "monthlyIncrease": _usd(cents), "leavesOut": "canceled batches"}}
    if len(batches) == BATCHES_MAX:
        out["note"] = f"The newest {BATCHES_MAX} batches. Ask for one facility for the rest."
    return _answer({**sc, "names": names, "stale": []}, "Operations > Revenue Management > ECRI Management > Rent Changes", out,
                   as_of=datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
                   system="Nexus (rent change batches); Cubby confirms each row",
                   figures="Each batch's tenants, dollars and states are the batch's rows in Nexus, added up here as the "
                           "Rent Changes list shows them. averageIncreasePct is the mean of each tenant's percent.")


# ── 6. move-ins and move-outs ────────────────────────────────────────────────
def ops_activity(args: dict, user: dict, db: Session) -> dict:
    import ops_reports
    sc = _scope(args, user, db)
    start, end = _period(args)
    nexus, period = REPORTS + "Move-In / Move-Out Detail", {"from": start, "to": end}
    if not sc["names"]:
        return _answer(sc, nexus, {"facilities": []}, period=period)
    got = _run("move-in-move-out-detail", sc, start, end)
    months = ops_reports.months_between(start, end)
    by_month = {fid: {mo: [0, 0] for mo in months} for fid in sc["names"]}
    by_type = {fid: defaultdict(lambda: [0, 0]) for fid in sc["names"]}
    for r in got["rows"]:                                     # one line a move: only the counts leave here
        i = 0 if r["kind"] == "Move-In" else 1
        by_month[r["_f"]][r["date"][:7]][i] += 1
        by_type[r["_f"]][r["type"]][i] += 1

    def counts(pair) -> dict:
        return {"moveIns": pair[0], "moveOuts": pair[1], "net": pair[0] - pair[1]}
    rows = [{"facility": name, **counts([sum(v[i] for v in by_month[fid].values()) for i in (0, 1)]),
             "months": [{"month": mo, **counts(v)} for mo, v in by_month[fid].items()],
             "unitTypes": [{"unitType": t, **counts(v)} for t, v in sorted(by_type[fid].items())]}
            for fid, name in sc["names"].items()]
    head = {s["label"]: s["value"] for s in got["summary"]}   # the report's own headline figures
    every = {"moveIns": head.get("Move-Ins"), "moveOuts": head.get("Move-Outs"), "net": head.get("Net Move-Ins"),
             "averageStayDays": head.get("Average Stay (Days)")}
    return _answer(sc, nexus, {"from": start, "to": end, "facilities": rows, "all": every},
                   as_of=got.get("syncedAt") or "", period=period,
                   figures="Each move is a Cubby lease's move-in or move-out date. The counts by month and by unit type are "
                           "added up here; the total line is the report's own.")


RUN = {"ops_rent_roll": ops_rent_roll, "ops_revenue": ops_revenue, "ops_delinquency": ops_delinquency,
       "ops_rates": ops_rates, "ops_rent_increases": ops_rent_increases, "ops_activity": ops_activity}
