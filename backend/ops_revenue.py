"""Operations > Revenue Management (Neil, Oct 20 2026): rent changes for
EXISTING tenants - the existing-customer rate increase (ECRI) in self storage.

"Revenue management is on my existing customers. Does the rate need to go up
or down? And what pricing strategy am I adding? ... give me the ability to
create a strategy and apply it to a unit type or to a person."

Street rates for NEW renters (and the competitor CMA) are Market Rates'
job (ops_market*.py); this module never sets a street rate.

What is here:
  - tenant_rows: each current tenant from the rent roll Cubby gives
    (cubby.py's synced tables): rent vs today's street rate, move-in, length
    of stay, last rent change, balance, anything already scheduled.
  - propose / preview: a strategy (+X% or +$Y, capped at street or street +
    Z%, eligibility rules) applied to those rows. Pure, so the tests feed it
    fixed rows.
  - NO Cubby writes in this module. The rent push (leases/change-rents) is
    ops_cubby_push.py, behind the Operations "Push to Cubby" switch - OFF by
    default (Visesh, Oct 20-21 2026), Managers and above, production only.
    While it is off, staff enter each new rent in Cubby by hand from the
    checklist export, or import the Tenant rates file (tenant_rates_xlsx),
    and mark the row Entered in Cubby here. What each row's status means and
    how it is read back from Cubby: ops_revenue_reconcile.py.
  - notice letters (PDF) and a mail-merge export. Nexus never emails a
    tenant (CLAUDE.md); staff print or merge them.

Money is integer cents, like cubby.py. Cubby's monthlyRentalAmount is per
the facility's billing cycle (a 28-day facility sends a 28-day amount), so
"monthly" here means "per billing cycle" - the same basis as the rent roll.
"""
from __future__ import annotations

import io
import math
from datetime import date, datetime, timedelta, timezone

import cubby
from number_text import minus

DEFAULT_NOTICE_DAYS = 30
MAX_NOTICE_DAYS = 365
OPEN_BATCH = ("draft", "approved", "notified")
STATUSES = ("draft", "approved", "notified", "applied", "canceled")
# What a batch may move to, and from where. Notice comes before Applied: the
# tenant must have had the letter before the new rent can be live.
# A change row's statuses (ops_revenue_reconcile.py says what each means):
CHANGE_STATUSES = ("pending", "held", "pushed", "confirmed", "mismatch", "unknown", "in_file", "entered",
                   "failed", "removed", "withdrawn")
# Out of the batch: no longer counts toward Applied, a cancel, the letters or
# the checklist. "withdrawn" = an import-file row left out, whose old file
# Nexus keeps watching for (ops_revenue_reconcile.WATCH_DAYS).
OUT = ("removed", "withdrawn")
# What Nexus counts as in Cubby (the last increase, the checklist's "Entered
# in Cubby"): typed there by hand, read back from Cubby, or sent and not read
# back yet (never typed again on top of a push).
IN_CUBBY = ("entered", "confirmed", "pushed")
# What a batch needs, every row that is not removed, before it is Applied.
DONE = ("confirmed", "entered")
# Rows that are in Cubby, on their way there, or in a Tenant rates import file
# someone has: they keep their lease out of any new batch and their batch from
# being canceled, whatever the batch's own status (12/09/2026).
# "entered" too (12/27/2026): a rent typed in Cubby by hand is in Cubby all the
# same - a canceled batch must not forget it and let the tenant into a second one.
IN_CUBBY_OR_FILE = ("in_file", "pushed", "unknown", "mismatch", "confirmed", "entered")
# Rows that get no letter: Cubby holds something other than the change, or
# nobody knows yet whether it landed - a letter could name the wrong rent or day.
NO_LETTER = ("mismatch", "unknown")
# Neil, 12/09/2026: Cubby sends the tenant's notice. Until Cubby confirms it
# mails the notice for a change scheduled through the API or the import file,
# Nexus still prints a letter for every row. Once Cubby confirms it, set this
# True: the letters leave out the rows Cubby holds or was handed (confirmed,
# in_file, pushed) - one notice, never two - and a push also holds a lease
# whose Cubby notice date would give less notice than the strategy's days.
CUBBY_SENDS_NOTICE = False
CUBBY_NOTICE_ROWS = ("confirmed", "in_file", "pushed")
NEXT = {
    "approved": ("draft",),
    "notified": ("approved",),
    "applied": ("notified",),
    "canceled": ("draft", "approved", "notified"),
}

DEFAULT_STRATEGY = {
    "name": "", "method": "percent", "increasePct": 8.0, "increaseCents": 0,
    "capMode": "street", "capPct": 0.0, "roundDollar": True,
    "minMonthsIn": 12, "minMonthsSince": 12, "skipBalance": True,
    "noticeDays": DEFAULT_NOTICE_DAYS,
}


# ── Dates ─────────────────────────────────────────────────────────────────────

def _d(iso) -> date | None:
    try:
        return date.fromisoformat(str(iso or "")[:10])
    except ValueError:
        return None


def months_between(start: date | None, end: date) -> int | None:
    """Whole months from `start` to `end` (Jan 15 -> Feb 14 is 0, -> Feb 15 is 1)."""
    if start is None:
        return None
    n = (end.year - start.year) * 12 + (end.month - start.month)
    if end.day < start.day:
        n -= 1
    return max(n, 0)


def us_date(iso) -> str:
    d = _d(iso)
    return f"{d.month:02d}/{d.day:02d}/{d.year}" if d else ""


def money(cents) -> str:
    c = int(cents or 0)
    body = f"{abs(c) / 100:,.2f}"
    return f"{minus(c, body)}${body}"


def notice_date(effective: date, notice_days: int) -> date:
    return effective - timedelta(days=int(notice_days))


def earliest_effective(today: date, notice_days: int) -> date:
    """The first day a change can take effect with `notice_days` of notice
    given today."""
    return today + timedelta(days=int(notice_days))


# ── Tenants ───────────────────────────────────────────────────────────────────

def _active_lease_by_unit(leases: list[dict], today_s: str) -> dict:
    out: dict[str, dict] = {}
    for le in leases:
        mo = le.get("moveOutDate") or ""
        if mo and mo <= today_s:
            continue
        uid = le.get("unitId")
        if not uid:
            continue
        cur = out.get(uid)
        if cur is None or (le.get("moveInDate") or "") > (cur.get("moveInDate") or ""):
            out[uid] = le
    return out


def stale_schedule(lease: dict, today: date) -> bool:
    """Cubby may keep a rent change's date on the lease after the day has
    passed (12/09/2026). A scheduled date earlier than the facility's today
    is NOT a change still to come - but only when the rent already IS that
    change's amount (it took effect); anything else is still a change."""
    when = _d(str(lease.get("rentChangeScheduledDate") or "")[:10])
    if when is None or when >= today:
        return False
    try:
        amt = int(lease.get("rentChangeNewRentAmount"))
        rent = int(lease.get("monthlyRentalAmount"))
    except (TypeError, ValueError):
        return False
    return amt == rent


def tenant_rows(raw: dict, nexus_last: dict | None = None, pending: dict | None = None,
                holds: dict | None = None) -> list[dict]:
    """Every current tenant at one facility, one row per rented unit.

    raw         one facility's rows as cubby.py keeps them (rent_roll,
                receivables, leases, today)
    nexus_last  {leaseId: YYYY-MM-DD} rent changes Nexus applied (used when
                Cubby has no lastRentChangeDate for the tenant)
    pending     {leaseId: {"batchId", "status", "effective"}} open Nexus batches
    holds       {leaseId, or "unit:<unitId>" with no lease: {"by", "at"}} tenants
                someone put on "hold rent increases" (ops_revenue_reconcile.holds)
    """
    today: date = raw["today"]
    today_s = today.isoformat()
    nexus_last = nexus_last or {}
    pending = pending or {}
    holds = holds or {}
    # What THIS tenant owes: a former tenant's debt can still sit on the unit.
    owed: dict[tuple, int] = {}
    for e in raw.get("receivables", []):
        k = (e.get("unitId"), e.get("customerId") or "")
        owed[k] = owed.get(k, 0) + int(e.get("totalAmount") or 0)
    leases = _active_lease_by_unit(raw.get("leases", []), today_s)
    rows = []
    for r in raw.get("rent_roll", []):
        if r.get("status") != "RENTED":
            continue
        uid = r.get("unitId") or ""
        le = leases.get(uid) or {}
        lease_id = le.get("leaseId") or ""
        rent = int(r.get("monthlyRentalAmount") or 0)
        street = int(r.get("standardRate") or 0)
        move_in = r.get("moveInDate") or le.get("moveInDate") or ""
        cubby_last = r.get("lastRentChangeDate") or ""
        nexus = nexus_last.get(lease_id, "") if lease_id else ""
        last, source = (cubby_last, "cubby") if cubby_last >= nexus and cubby_last else ((nexus, "nexus") if nexus else ("", ""))
        balance = max(owed.get((uid, r.get("customerId") or ""), 0) + (owed.get((uid, ""), 0) if r.get("customerId") else 0), 0)
        paid_through = r.get("paidThroughDate") or ""
        sched_date = le.get("rentChangeScheduledDate") or ""
        sched_amt = le.get("rentChangeNewRentAmount")
        if stale_schedule(le, today):
            sched_date, sched_amt = "", None
        gap = street - rent
        rows.append({
            "key": lease_id or f"unit:{uid}",
            "leaseId": lease_id, "unitId": uid, "customerId": r.get("customerId") or "",
            "tenant": r.get("customerName") or "", "unit": (r.get("unitName") or "").strip(),
            "unitType": (r.get("pricingGroupName") or "Other").strip(),
            "moveIn": move_in, "monthsStayed": months_between(_d(move_in), today),
            "rent": rent, "street": street, "gap": gap,
            "gapPct": round(gap / street * 100, 1) if street else None,
            "lastIncrease": last, "lastIncreaseSource": source,
            "monthsSinceIncrease": months_between(_d(last), today),
            "balance": balance, "pastDue": balance > 0 and bool(paid_through) and paid_through < today_s,
            "paidThrough": paid_through,
            "scheduled": ({"date": sched_date, "amount": int(sched_amt)} if sched_date and sched_amt is not None else None),
            "pending": pending.get(lease_id) if lease_id else None,
            "hold": holds.get(lease_id or f"unit:{uid}"),
            "url": cubby._tenant_url(r.get("customerId") or ""),
        })
    rows.sort(key=lambda t: (t["unit"], t["tenant"]))
    return rows


# ── Strategies ────────────────────────────────────────────────────────────────

def strategy_dict(m) -> dict:
    """A saved strategy (model row) in the shape propose() and the screen use."""
    return {
        "id": m.id, "name": m.name or "", "method": m.method or "percent",
        "increasePct": float(m.increase_pct or 0), "increaseCents": int(m.increase_cents or 0),
        "capMode": m.cap_mode or "street", "capPct": float(m.cap_pct or 0),
        "roundDollar": bool(m.round_dollar), "minMonthsIn": int(m.min_months_in or 0),
        "minMonthsSince": int(m.min_months_since or 0), "skipBalance": bool(m.skip_balance),
        "noticeDays": int(m.notice_days or DEFAULT_NOTICE_DAYS), "active": bool(m.active),
        "createdBy": m.created_by or "", "createdAt": m.created_at or "",
        "updatedBy": m.updated_by or "", "updatedAt": m.updated_at or "",
    }


def describe(s: dict) -> str:
    """'+8%, capped at street' - one line a person reads."""
    step = f"+{s['increasePct']:g}%" if s["method"] == "percent" else f"+{money(s['increaseCents'])}"
    cap = {"street": "capped at street rate", "street_plus": f"capped at street + {s['capPct']:g}%",
           "none": "no cap"}.get(s["capMode"], "")
    return f"{step}, {cap}"


def _cap(s: dict, street: int) -> int | None:
    if s["capMode"] == "none":
        return None
    if s["capMode"] == "street_plus":
        return int(math.floor(street * (1 + s["capPct"] / 100)))
    return street


def hold_words(h: dict) -> str:
    """Why a tenant someone put on hold is skipped, in one line."""
    who = (h or {}).get("by") or ""
    return "Rent increases are on hold for this tenant" + (f" ({who}, {us_date(h.get('at'))})" if who else "")


def propose(s: dict, t: dict, asof: date) -> dict:
    """One tenant under one strategy: the new rent, or why they are skipped.
    Months are counted to `asof` (the effective date: the time between rent
    changes is what the rule limits)."""
    reasons = []
    rent, street = t["rent"], t["street"]
    if t.get("hold"):
        reasons.append(hold_words(t["hold"]))
    if rent <= 0:
        reasons.append("Comped unit ($0 rent)")
    stayed = months_between(_d(t["moveIn"]), asof)
    if stayed is None or stayed < s["minMonthsIn"]:
        reasons.append(f"Moved in less than {s['minMonthsIn']} months before the effective date")
    since = months_between(_d(t["lastIncrease"]), asof)
    if since is not None and since < s["minMonthsSince"]:
        reasons.append(f"Rent changed less than {s['minMonthsSince']} months before the effective date")
    if s["skipBalance"] and t["balance"] > 0:
        reasons.append("Has a balance due")
    if t.get("scheduled"):
        reasons.append("A rent change is already scheduled in Cubby")
    if t.get("pending") and (t["pending"] or {}).get("reason"):
        reasons.append(t["pending"]["reason"])
    elif t.get("pending"):
        reasons.append("A canceled batch still has a change for this tenant in Cubby or in a Cubby import file"
                       if (t["pending"] or {}).get("status") == "canceled" else "Already in an open rent change batch")
    cap = _cap(s, street)
    if s["capMode"] != "none" and street <= 0:
        reasons.append("No street rate to cap at")
    raw_new = rent * (1 + s["increasePct"] / 100) if s["method"] == "percent" else rent + s["increaseCents"]
    new = int(math.floor(raw_new / 100 + 0.5) * 100) if s["roundDollar"] else int(math.floor(raw_new + 0.5))
    capped = False
    if cap is not None and new > cap:
        new, capped = cap, True
    if not reasons and new <= rent:
        reasons.append("Already at or above the cap" if cap is not None and cap <= rent else "No increase")
    eligible = not reasons
    inc = new - rent if eligible else 0
    return {
        **t, "eligible": eligible, "reasons": reasons,
        "newRent": new if eligible else rent, "increase": inc,
        "increasePct": round(inc / rent * 100, 1) if eligible and rent else 0.0,
        "capped": capped and eligible,
    }


def in_scope(rows: list[dict], scope: dict) -> list[dict]:
    kind = (scope or {}).get("type")
    if kind == "unit_type":
        name = (scope.get("unitType") or "").strip()
        return [t for t in rows if t["unitType"] == name]
    if kind in ("tenants", "tenant"):
        keys = set(scope.get("keys") or [])
        return [t for t in rows if t["key"] in keys]
    return []


def scope_label(scope: dict, picked: list[dict]) -> str:
    kind = (scope or {}).get("type")
    if kind == "unit_type":
        return f"Unit type {scope.get('unitType') or ''}".strip()
    if len(picked) == 1:
        return f"{picked[0]['tenant']} ({picked[0]['unit']})"
    return f"{len(picked)} selected tenants"


def preview(s: dict, rows: list[dict], asof: date) -> dict:
    out = [propose(s, t, asof) for t in rows]
    ok = [r for r in out if r["eligible"]]
    monthly = sum(r["increase"] for r in ok)
    current = sum(r["rent"] for r in ok)
    skipped: dict[str, int] = {}
    for r in out:
        if not r["eligible"]:
            skipped[r["reasons"][0]] = skipped.get(r["reasons"][0], 0) + 1
    return {
        "rows": sorted(out, key=lambda r: (not r["eligible"], -r["increase"], r["unit"])),
        "totals": {
            "inScope": len(out), "eligible": len(ok), "skipped": len(out) - len(ok),
            "currentMonthly": current, "newMonthly": current + monthly,
            "monthlyIncrease": monthly, "annualIncrease": monthly * 12,
            "avgIncreasePct": round(monthly / current * 100, 1) if current else 0.0,
            "capped": sum(1 for r in ok if r["capped"]),
            "skippedBy": skipped,
        },
    }


# ── Notices for staff (never emailed by Nexus) ───────────────────────────────

MERGE_COLUMNS = ["Facility", "Tenant", "Unit", "Unit Type", "Current Rent", "New Rent", "Increase", "Increase %",
                 "Notice Date", "Effective Date", "Status in Nexus", "Entered in Cubby", "Cubby Link"]
CHANGE_STATUS = {"pending": "Not Yet in Cubby", "held": "Held - Not Sent", "pushed": "Sent to Cubby",
                 "confirmed": "Confirmed in Cubby", "mismatch": "Does Not Match Cubby",
                 "unknown": "Not Sure It Landed", "in_file": "In the Import File",
                 "entered": "Entered in Cubby", "failed": "Cubby Refused", "removed": "Removed",
                 "withdrawn": "Left Out - Watching the File"}


def merge_rows(batch, changes, skip=()) -> list[list]:
    """`skip`: the ids of tenants who must not be told or typed in (moving
    out, on hold...) - the route says who and why."""
    out = []
    for c in changes:
        if c.status in OUT or c.id in skip:
            continue
        inc = (c.new_cents or 0) - (c.current_cents or 0)
        out.append([
            batch.facility_name, c.tenant_name, c.unit_name, c.unit_type,
            f"{(c.current_cents or 0) / 100:z.2f}", f"{(c.new_cents or 0) / 100:z.2f}", f"{inc / 100:z.2f}",
            f"{inc / c.current_cents * 100:z.1f}%" if c.current_cents else "",
            us_date(batch.notice_date), us_date(change_day(c, batch)),
            CHANGE_STATUS.get(c.status, c.status), "Yes" if c.status in IN_CUBBY else "",
            cubby._tenant_url(c.customer_id),
        ])
    return out


def change_day(c, batch) -> str:
    """The day (YYYY-MM-DD) this change happens in Cubby as far as Nexus
    knows: what Cubby showed when it was confirmed, else the date Nexus sent,
    else the batch's effective date. A row that is not in Cubby yet (pending,
    held, failed, in a file) is the batch's effective date."""
    if c.status in ("pending", "held", "failed", "in_file"):
        return batch.effective_date or ""
    seen = getattr(c, "cubby_seen_date", "") or ""
    if c.status == "confirmed" and seen:
        return seen
    return c.cubby_change_date or batch.effective_date or ""


def letter_rows(changes, cubby_sends_notice: bool | None = None) -> list:
    """The rows that get a printed letter: every row not removed, not
    mismatched and not unknown (NO_LETTER - the route says how many it left
    out) - and, once Cubby mails the notice itself (CUBBY_SENDS_NOTICE), not
    the rows Cubby holds or was handed, so a tenant never gets two notices."""
    sends = CUBBY_SENDS_NOTICE if cubby_sends_notice is None else cubby_sends_notice
    skip = (*OUT, *NO_LETTER, *CUBBY_NOTICE_ROWS) if sends else (*OUT, *NO_LETTER)
    return [c for c in changes if c.status not in skip]


def letters_pdf(batch, changes, today: date) -> bytes:
    """One notice letter per tenant, ready to print and mail (pass
    letter_rows). The date is Cubby's when Cubby has scheduled it
    (change_day); a row not in Cubby yet says the batch's effective date. No mailing
    address: Nexus does not keep tenant contact details (cubby.py); staff
    address the envelope from Cubby."""
    from reportlab.lib.pagesizes import letter
    from reportlab.lib.units import inch
    from reportlab.pdfgen import canvas

    buf = io.BytesIO()
    pdf = canvas.Canvas(buf, pagesize=letter)
    pdf.setTitle(f"Rent Change Notices - {batch.facility_name}")
    width, height = letter
    left = inch
    for c in changes:
        if c.status in OUT or c.status in NO_LETTER:
            continue
        effective = change_day(c, batch)
        y = height - inch
        pdf.setFont("Helvetica-Bold", 14)
        pdf.drawString(left, y, batch.facility_name or "Greens Storage")
        y -= 0.35 * inch
        pdf.setFont("Helvetica", 11)
        pdf.drawString(left, y, us_date(today.isoformat()))
        y -= 0.5 * inch
        pdf.drawString(left, y, c.tenant_name or "")
        y -= 0.2 * inch
        pdf.drawString(left, y, f"Unit {c.unit_name}" + (f" ({c.unit_type})" if c.unit_type else ""))
        y -= 0.5 * inch
        pdf.setFont("Helvetica-Bold", 12)
        pdf.drawString(left, y, "Notice of Rent Change")
        y -= 0.35 * inch
        pdf.setFont("Helvetica", 11)
        body = [
            f"Dear {c.tenant_name or 'Tenant'},",
            "",
            f"This letter is your written notice that the monthly rent for unit {c.unit_name} at",
            f"{batch.facility_name} will change on {us_date(effective)}.",
            "",
            f"    Current monthly rent:   {money(c.current_cents)}",
            f"    New monthly rent:       {money(c.new_cents)}",
            f"    Effective date:         {us_date(effective)}",
            "",
            "Your rent stays the same until the effective date. Everything else in your rental",
            "agreement stays the same. If you have any questions, please contact the facility office.",
            "",
            "Thank you for storing with us.",
            "",
            "Sincerely,",
            "",
            f"{batch.facility_name} Management",
        ]
        for line in body:
            pdf.drawString(left, y, line)
            y -= 0.22 * inch
        pdf.showPage()
    pdf.save()
    return buf.getvalue()


# Cubby's "Tenant rates" import (the sheet Cubby's own export gives back): the
# names and their order are Cubby's, to the character - the lock and pencil
# included. Cubby reads the lease id and the edited rate; the import has no
# date column (Cubby uses the lease's ECRI plan and notice rules), so the
# sync's read-back (ops_revenue_reconcile) is what confirms the date.
TENANT_RATES_SHEET = "Tenant rates"
TENANT_RATES_COLUMNS = ["Tenant name", "Unit", "Lease ID \U0001F512", "Current rate", "\U0001F58A Edit rate"]


def tenant_rates_xlsx(changes) -> bytes:
    """The Tenant rates import file for these change rows: rates in DOLLARS,
    numbers with two decimals."""
    from openpyxl import Workbook
    wb = Workbook()
    ws = wb.active
    ws.title = TENANT_RATES_SHEET
    ws.append(TENANT_RATES_COLUMNS)
    for c in changes:
        ws.append([c.tenant_name or "", c.unit_name or "", c.lease_id or "",
                   round(int(c.current_cents or 0) / 100, 2), round(int(c.new_cents or 0) / 100, 2)])
    for row in ws.iter_rows(min_row=2, min_col=4, max_col=5):
        for cell in row:
            cell.number_format = "0.00"
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


# ── A tenant's rate history (Oct 28 2026 call with Neil, B16) ────────────────
#
# Every rate a tenant has paid, newest last: their Hummingbird months before
# the Cubby cutover (hb_lease_months - one rent per month; a change is a month
# whose rent differs from the one before), the rent changes Nexus put into
# Cubby (ops_revenue_changes entered or pushed), and today's rent from Cubby
# with its lastRentChangeDate. Upcoming: Cubby's scheduled change and any open
# Nexus batch. Read per call, never stored.

CUBBY_CUTOVER = "2026-09-15"


def rate_history(t: dict, hb_months: list[tuple[str, float | None]], hb_start: str = "",
                 nexus: list[dict] | None = None, today: date | None = None) -> list[dict]:
    """[{date, rent, change, source, kind, note}] oldest first.

    t          the tenant row (tenant_rows): rent, moveIn, lastIncrease, ...
    hb_months  [(YYYY-MM, rent in dollars)] of the matching Hummingbird lease
    hb_start   that lease's move-in day
    nexus      [{date, from, to}] rent changes Nexus put in Cubby"""
    today_s = (today or date.today()).isoformat()
    events: list[dict] = []

    def add(day, cents, source, kind, note=""):
        events.append({"date": day or "", "rent": int(cents), "source": source, "kind": kind, "note": note})

    prev = None
    for month, rent in sorted(hb_months):
        if rent is None:
            continue
        cents = int(round(float(rent) * 100))
        if prev is None:
            add(hb_start or t.get("moveIn") or f"{month}-01", cents, "Hummingbird", "Move-In")
        elif cents != prev:
            add(f"{month}-01", cents, "Hummingbird", "Rent Change")
        prev = cents
    for c in sorted(nexus or [], key=lambda c: c.get("date") or ""):
        if c.get("date") and c["date"] <= today_s and c.get("to") is not None:
            add(c["date"], c["to"], "Nexus Rent Change", "Rent Change")
    rent = int(t.get("rent") or 0)
    if not events:
        add(t.get("moveIn"), rent, "Cubby", "Move-In",
            "" if not t.get("lastIncrease") else "The rent at move-in is not in Cubby; this is today's rent.")
    else:
        last = max(events, key=lambda e: e["date"])
        if last["rent"] != rent:
            when = t.get("lastIncrease") or ""
            note = "" if when else "Changed in Cubby; Cubby does not say on which day."
            add(when or max(CUBBY_CUTOVER, last["date"]), rent, "Cubby", "Rent Change", note)
    events.sort(key=lambda e: e["date"])
    # One line per day and rent: the same change seen in two places reads once.
    out: list[dict] = []
    for e in events:
        if out and out[-1]["date"] == e["date"] and out[-1]["rent"] == e["rent"]:
            continue
        out.append(e)
    for i, e in enumerate(out):
        e["change"] = e["rent"] - out[i - 1]["rent"] if i else None
        e["changePct"] = round(e["change"] / out[i - 1]["rent"] * 100, 1) if i and out[i - 1]["rent"] else None
    return out


def upcoming(t: dict) -> list[dict]:
    """The changes still to come: Cubby's scheduled one, an open Nexus batch."""
    out = []
    if t.get("scheduled"):
        s = t["scheduled"]
        out.append({"date": s["date"], "rent": s["amount"], "source": "Cubby", "kind": "Scheduled in Cubby",
                    "change": s["amount"] - int(t.get("rent") or 0)})
    if t.get("pending"):
        p = t["pending"]
        out.append({"date": p.get("effective") or "", "rent": None, "source": "Nexus Rent Change",
                    "kind": f"In a {p.get('status', '').title()} Batch", "change": None, "batchId": p.get("batchId")})
    return out


def eligibility(t: dict, strategies: list[dict], today: date) -> list[dict]:
    """Each active strategy's answer for this tenant, on the earliest day its
    notice allows: eligible with the new rent, or the reasons not."""
    out = []
    for s in strategies:
        eff = earliest_effective(today, s.get("noticeDays") or DEFAULT_NOTICE_DAYS)
        p = propose(s, t, eff)
        out.append({"strategyId": s.get("id"), "strategy": s.get("name"), "summary": describe(s), "effective": eff.isoformat(),
                    "eligible": p["eligible"], "reasons": p["reasons"], "newRent": p["newRent"], "increase": p["increase"]})
    return out
