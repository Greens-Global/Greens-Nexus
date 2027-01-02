"""California Review (Neil, Oct 18 2026) - an automated check of each CA-rule
employee's pay period against California rules, for HR to handle.

"On Californian employees make sure that there is an automated review on the
time card by HR that reviews against California rules and if something
doesn't make sense it can flag and HR can handle it."

Scope: hourly USD staff on the 'ca' overtime rule working in the US ONLY (ca_breaks.in_scope),
and - Oct 20 2026 (Charmi) - working in CALIFORNIA (work_state.review_scope: their work
site, punches or company; or HR put them on the California rule by hand). Nobody else is
looked at or produces anything; an unknown work state is listed for HR to set.

Every figure comes from the timecard engine (timeclock._compute_timecard) and
the meal detection inside it (ca_breaks) - never a second calculation. Each
rule is a small function taking the facts and returning flags:

  1. meal_flags        meal late / short / missed (the engine's day["meal"]),
                       and the days a signed waiver would have covered but
                       there is no waiver on file;
  2. attestation_flags a missed break reported at signing, or not signed yet
                       while the card waits for the employee's signature;
  3. seventh_day_flags 7 consecutive days worked in a workweek: the 7th day
                       must carry no regular time (first 8 h overtime, the
                       rest double time) - flagged when the engine did not;
  4. long_day_flags    over 12 h with less double time than the hours past 12;
                       over 16 h (likely a missed punch);
  5. split_shift_flags an unpaid gap over 1 hour between work on one day -
                       HR decides whether a split-shift premium is owed (it is
                       not computed here);
  6. reporting_flags   a published shift where the person worked less than
                       half of it (reporting time) - HR decides;
  7. min_wage_flags    a day's rate below the California state minimum wage
                       in force that day (`minWage` setting, default $16.90
                       for 2026, and its dated changes). Local
                       city / county minimums are out of scope;
  8. manual_time_flags manual time adds, self-backfilled punches and punch
                       edits with no reason.

A flag is {key, rule, date, reason, facts}; `fingerprint` hashes its facts.
HR resolves a flag with a note (CaReviewResolution); it stays resolved while
the fingerprint is unchanged - when the facts change it is open again.
"""
from __future__ import annotations

import hashlib
import json
import uuid
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from fastapi import HTTPException
from sqlalchemy.orm import Session

import ca_breaks
import models

SETTINGS_KEY = "ca_review_config"
DEFAULTS = {"minWage": 16.90}     # California state minimum wage, 2026
RULES = {
    "meal": "Meal Break", "waiver": "Meal Waiver", "attest_no": "Break Attestation",
    "attest_pending": "Break Attestation", "seventh_day": "Seventh Day", "dt_missing": "Double Time",
    "over16": "Over 16 Hours", "split_shift": "Split Shift", "reporting": "Reporting Time",
    "min_wage": "Minimum Wage", "manual_time": "Manual Time",
}
_INTERNAL_NOTES = {"payroll edit"}


def _tc():
    from routers import timeclock
    return timeclock


def _now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S")


def us_date(iso: str) -> str:
    try:
        return date.fromisoformat((iso or "")[:10]).strftime("%m/%d/%Y")
    except ValueError:
        return iso or ""


def _hm(m) -> str:
    m = int(round(m or 0))
    return f"{m // 60}h {m % 60:02d}m"


def fingerprint(facts) -> str:
    return hashlib.sha256(json.dumps(facts, sort_keys=True, default=str).encode()).hexdigest()[:24]


def _flag(rule: str, day: str, reason: str, facts, detail: str = "", **plain) -> dict:
    """`plain` (Charmi, Oct 20 2026) - the same flag in plain words for HR:
    kind (the summary group), what (what happened), means (what is owed,
    the math done), owed ($ or None), premiumKind ('meal' / 'rest' when a
    Meal / Rest Premium is the fix). Never part of the key or fingerprint."""
    key = f"{rule}:{day}" + (f":{detail}" if detail else "")
    out = {"key": key, "rule": rule, "ruleLabel": RULES.get(rule, rule), "date": day, "reason": reason,
           "fingerprint": fingerprint(facts)}
    out.update({"kind": plain.get("kind") or rule, "what": plain.get("what") or reason,
                "means": plain.get("means") or "", "owed": plain.get("owed"),
                "premiumKind": plain.get("premiumKind") or ""})
    return out


KIND_LABEL = {
    "meal_missed": "Meal Missed", "meal_short": "Meal Short", "meal_late": "Meal Late",
    "missed_break_reported": "Missed Break Reported", "not_signed": "Not Signed Yet",
    "seventh_day": "7th Day", "dt_missing": "Double Time", "over16": "Over 16 Hours",
    "split_shift": "Split Shift", "reporting": "Reporting Time", "min_wage": "Minimum Wage",
    "manual_time": "Manual Time",
}


def _mins(m) -> str:
    """Minutes in words: "15 minutes", "1 hour 5 minutes"."""
    m = int(round(m or 0))
    h, r = divmod(m, 60)
    if not h:
        return f"{r} minute{'' if r == 1 else 's'}"
    out = f"{h} hour{'' if h == 1 else 's'}"
    return out + (f" {r} minute{'' if r == 1 else 's'}" if r else "")


def _money(v) -> str:
    return f"${float(v or 0):z,.2f}"


def _short(iso: str) -> str:
    """10/05 - a day inside the pay period (the year is on the screen)."""
    try:
        return date.fromisoformat((iso or "")[:10]).strftime("%m/%d")
    except ValueError:
        return iso or ""


# ── Settings ──────────────────────────────────────────────────────────────

# The minimum wage is dated (01/01/2027: a new amount flagged the periods
# before it as underpaid). Stored {"minWage": the amount before any change,
# "changes": [{"from": day, "minWage": amount}]}; each DAY is judged by the
# amount in force on it.

def _wage(v) -> float | None:
    try:
        mw = round(float(v), 2)
    except (TypeError, ValueError):
        return None
    return mw if 0 < mw < 1000 else None


def _iso_day(v) -> str:
    try:
        return date.fromisoformat(str(v or "")[:10]).isoformat()
    except ValueError:
        return ""


def _stored_wages(v) -> list:
    """[{"from", "minWage"}], oldest first; from "" = before any change."""
    v = v if isinstance(v, dict) else {}
    dated = {_iso_day(c.get("from")): _wage(c.get("minWage")) for c in (v.get("changes") or []) if isinstance(c, dict)}
    return [{"from": "", "minWage": _wage(v.get("minWage")) or DEFAULTS["minWage"]}] + [
        {"from": d, "minWage": mw} for d, mw in sorted(dated.items()) if d and mw]


def _today_ca() -> str:
    return datetime.now(ZoneInfo("America/Los_Angeles")).date().isoformat()


def wage_on(cfg: dict, day: str) -> float:
    """The minimum wage in force on a day."""
    out = float(cfg["minWage"])
    for w in cfg.get("minWages") or []:
        if w["from"] <= (day or ""):
            out = float(w["minWage"])
    return out


def get_settings(db: Session) -> dict:
    """`minWage` = the amount in force today; `minWages` = every amount."""
    row = db.query(models.NexusSetting).filter(models.NexusSetting.key == SETTINGS_KEY).first()
    try:
        v = json.loads(row.value) if row and row.value else {}
    except (TypeError, ValueError):
        v = {}
    cfg = {**DEFAULTS, "minWages": _stored_wages(v)}
    cfg["minWage"] = wage_on(cfg, _today_ca())
    return cfg


def _save_wages(db: Session, change, actor: str) -> dict:
    """`change(wages)` edits {day: amount} in what is stored now."""
    import scoped_settings

    def build(stored: dict) -> dict:
        wages = {w["from"]: w["minWage"] for w in _stored_wages(stored)}
        change(wages)
        base = wages.pop("")
        return {"minWage": base, "changes": [{"from": d, "minWage": mw} for d, mw in sorted(wages.items())]}
    scoped_settings.merge_save(db, SETTINGS_KEY, build, actor)
    db.commit()
    return get_settings(db)


def save_settings(db: Session, patch: dict, actor: str) -> dict:
    """An amount from its `startsOn` day on. With no day (a screen from before
    it was asked for) it starts today."""
    mw = _wage((patch or {}).get("minWage"))
    if mw is None:
        raise HTTPException(422, "Enter the minimum wage as an amount, for example 16.90.")
    asked = (patch or {}).get("startsOn") or ""
    day = _iso_day(asked)
    if asked and not day:
        raise HTTPException(422, "Pick the date the minimum wage starts.")
    if not day:
        day = _today_ca()
        if get_settings(db)["minWage"] == mw:
            return get_settings(db)       # nothing new from today
    return _save_wages(db, lambda wages: wages.update({day: mw}), actor)


def remove_wage(db: Session, day: str, actor: str) -> dict:
    """Take one dated amount off (a wrong date): the one before it applies again."""
    if not _iso_day(day) or not any(w["from"] == day for w in get_settings(db)["minWages"]):
        raise HTTPException(404, "That amount is not saved any more.")
    return _save_wages(db, lambda wages: wages.pop(day, None), actor)


# ── The rules (each separately testable) ─────────────────────────────────

def _worked(d: dict) -> int:
    return int(d.get("regMin") or 0) + int(d.get("otMin") or 0) + int(d.get("dtMin") or 0)


def _meal_words(d: dict, m: dict, tl) -> tuple:
    """(kind, what) for a day's meal flag - the minutes math done."""
    issue = (m.get("issues") or [{}])[0]
    n, st = issue.get("meal", 1), issue.get("status", "missed")
    by = ca_breaks.FIRST_BY_MIN if n == 1 else ca_breaks.SECOND_BY_MIN
    work = int(m.get("workMin") or (tl[0] if tl else 0))
    gaps = tl[1] if tl else []
    which = "a meal break" if n == 1 else "a second meal break"
    hour = "5th" if n == 1 else "10th"
    day = _short(d["date"])
    if st == "late":
        g = next((x for x in gaps if x["min"] >= ca_breaks.MEAL_MIN and x["at"] > by), None)
        at = g["at"] if g else by
        what = (f"Took {which} on {day}, but only after {_mins(at)} of work - California requires it to start "
                f"by the end of the {hour} hour ({_mins(max(0, at - by))} late).")
    elif st == "short":
        g = max((x for x in gaps if ca_breaks.SHORT_FLOOR_MIN <= x["min"] < ca_breaks.MEAL_MIN),
                key=lambda x: x["min"], default=None)
        what = (f"Took a {g['min'] if g else 0}-minute meal break on {day} ({_mins(work)} worked) - California "
                "requires at least 30 minutes" + (f", so it was {_mins(ca_breaks.MEAL_MIN - g['min'])} short." if g else "."))
    elif n == 2:
        what = (f"Worked {_mins(work)} on {day} with only one meal break - California requires a second "
                "30-minute meal break once the day is over 10 hours.")
    else:
        longest = max((x["min"] for x in gaps), default=0)
        what = (f"Worked {_mins(work)} on {day} with "
                + (f"no break longer than {_mins(longest)}" if longest else "no break")
                + f" - California requires {which} of 30 minutes once the day is over "
                + ("5 hours." if n == 1 else "10 hours."))
    if len(m.get("issues") or []) > 1:
        what += f" The second meal break was also {m['issues'][1]['status']}."
    return f"meal_{st}", what


def meal_flags(days: list, waivers: list, tz_offset_min: int = 0) -> list:
    out = []
    for d in days:
        m = d.get("meal")
        if not m:
            continue
        tl = ca_breaks.day_timeline(d.get("segments") or [])
        kind, what = _meal_words(d, m, tl)
        rate = float(d.get("rate") or 0)
        means = (f"1 hour of meal premium is owed at their regular rate ({_money(rate)})." if rate
                 else "1 hour of meal premium is owed at their regular rate.")
        out.append(_flag("meal", d["date"], f"{m['chip']}: {m['label']}", {"m": m.get("issues"), "w": m.get("workMin")},
                         kind=kind, what=what, means=means, owed=round(rate, 2) if rate else None,
                         premiumKind="meal"))
        # A waiver would have excused it, but none is on file for the day.
        tl = ca_breaks.day_timeline(d.get("segments") or [])
        if tl and not ca_breaks.waiver_on(waivers, d["date"], tz_offset_min) and not ca_breaks.evaluate(tl[0], tl[1], True):
            out.append(_flag("waiver", d["date"],
                             f"No signed meal waiver on file - one would have covered this {_hm(tl[0])} day",
                             {"w": tl[0], "g": tl[1]}, kind="waiver"))
    return out


def attestation_flags(review) -> list:
    """`review` = the period's TimesheetReview (or None)."""
    if review is None:
        return []
    import timesheet_review as tsr
    out = []
    rounds = list(review.rounds or [])
    last_approval = max([i for i, e in enumerate(rounds) if e.get("action") in ("approved", "agreed")] or [-1])
    for i, e in enumerate(rounds):
        if e.get("breakClaims"):
            words = "; ".join(f"{us_date(c.get('date'))} {'Meal' if c.get('kind') == 'meal' else 'Rest'}"
                              for c in e["breakClaims"])
            claims = e["breakClaims"]
            pk = claims[0].get("kind") if len(claims) == 1 and claims[0].get("kind") in ("meal", "rest") else ""
            what = ("Reported a missed " + ", ".join(
                        f"{'meal' if c.get('kind') == 'meal' else 'rest'} break on {_short(c.get('date'))}" for c in claims)
                    + " instead of signing the time sheet" + (" (approved again since)." if i < last_approval else "."))
            f = _flag("attest_no", review.period_start,
                      f"Reported a missed break instead of signing ({words})"
                      + (" - re-approved since" if i < last_approval else ""),
                      {"c": claims, "at": e.get("at")}, detail=str(i), kind="missed_break_reported", what=what,
                      means=("If the break was missed, 1 hour of premium is owed for each day reported, at their "
                             "regular rate. Reporting it added the premium to the time sheet - check it is still there."),
                      premiumKind=pk)
            if pk:
                f["premiumDate"] = claims[0].get("date")
            out.append(f)
    if review.status == "signing" and not tsr.break_attested(review):
        out.append(_flag("attest_pending", review.period_start,
                         "Approved - the employee has not signed the meal and rest break statement yet",
                         {"env": review.sign_request_id}, kind="not_signed",
                         what="The time sheet is approved, but the employee has not signed the meal and rest break statement yet.",
                         means="Nothing is owed yet. If they report a missed break instead of signing, it shows here."))
    elif review.status == "approved":
        out.append(_flag("attest_pending", review.period_start,
                         "Approved - waiting on the employee to sign the meal and rest break statement",
                         {"st": "approved", "at": review.updated_at}, kind="not_signed",
                         what="The time sheet is approved and waiting on the employee to sign the meal and rest break statement.",
                         means="Nothing is owed yet. If they report a missed break instead of signing, it shows here."))
    return out


def seventh_day_flags(days: list) -> list:
    """Seven consecutive days worked in one Sunday workweek: the 7th day's
    first 8 h are overtime and the rest double time - no regular time."""
    by = {d["date"]: d for d in days}
    weeks = sorted({d.get("weekStart") for d in days if d.get("weekStart")})
    out = []
    for ws in weeks:
        w0 = date.fromisoformat(ws)
        seq = [(w0 + timedelta(days=i)).isoformat() for i in range(7)]
        if not all(_worked(by.get(s) or {}) > 0 for s in seq):
            continue
        d7 = by[seq[6]]
        w7 = _worked(d7)
        want_dt = max(0, w7 - 480)
        if int(d7.get("regMin") or 0) > 0 or int(d7.get("dtMin") or 0) < want_dt:
            rate = float(d7.get("rate") or 0)
            due = (min(w7, 480) * 1.5 + max(0, w7 - 480) * 2) / 60
            paid = (int(d7.get("regMin") or 0) + int(d7.get("otMin") or 0) * 1.5 + int(d7.get("dtMin") or 0) * 2) / 60
            owed = round(max(0.0, due - paid) * rate, 2) if rate else None
            out.append(_flag("seventh_day", seq[6],
                             f"7th consecutive day worked ({_hm(w7)}) but paid {_hm(d7.get('regMin'))} regular and "
                             f"{_hm(d7.get('dtMin'))} double time - 7th-day overtime / double time not applied",
                             {"r": d7.get("regMin"), "o": d7.get("otMin"), "d": d7.get("dtMin")}, kind="seventh_day",
                             what=(f"Worked 7 days in a row; on the 7th day ({_short(seq[6])}, {_mins(w7)}) "
                                   f"{_mins(d7.get('regMin'))} was paid as regular time."),
                             means=("California pays the 7th day's first 8 hours at 1.5x and the rest at 2x"
                                    + (f" - about {_money(owed)} more is owed." if owed else ".")),
                             owed=owed))
    return out


def long_day_flags(days: list) -> list:
    out = []
    for d in days:
        w = _worked(d)
        if w > 16 * 60:
            out.append(_flag("over16", d["date"], f"Worked {_hm(w)} in one day - over 16 hours, likely a missed punch",
                             {"w": w}, kind="over16", what=f"Clocked {_mins(w)} on {_short(d['date'])}.",
                             means="Over 16 hours in one day is usually a missed clock-out. Fix the punch on the time sheet."))
        if w > 12 * 60 and int(d.get("dtMin") or 0) < w - 12 * 60:
            rate = float(d.get("rate") or 0)
            short = w - 12 * 60 - int(d.get("dtMin") or 0)
            owed = round(short / 60 * rate * 0.5, 2) if rate else None
            out.append(_flag("dt_missing", d["date"],
                             f"Worked {_hm(w)} but only {_hm(d.get('dtMin'))} double time - hours past 12 should be "
                             "double time", {"w": w, "d": d.get("dtMin")}, kind="dt_missing",
                             what=(f"Worked {_mins(w)} on {_short(d['date'])}; {_mins(short)} past the 12th hour was "
                                   "not paid as double time."),
                             means=("California pays hours past 12 in a day at 2x"
                                    + (f" - about {_money(owed)} more is owed." if owed else ".")),
                             owed=owed))
    return out


def split_shift_owed(d: dict, min_wage: float) -> float:
    """California's split-shift premium for one day: one hour at the minimum
    wage, less whatever the day's pay ABOVE the minimum already covers
    (DLSE: owed = minimum x (hours + 1) - wages earned, never below 0)."""
    w = _worked(d) / 60
    rate = float(d.get("rate") or 0)
    earned = rate * (int(d.get("regMin") or 0) + int(d.get("otMin") or 0) * 1.5 + int(d.get("dtMin") or 0) * 2) / 60
    return round(max(0.0, float(min_wage) * (w + 1) - earned), 2)


def _amount_on(min_wage, day: str):
    """`min_wage` = one amount, or a function of the day (wage_on)."""
    return min_wage(day) if callable(min_wage) else min_wage


def split_shift_flags(days: list, min_wage=None) -> list:
    """An unpaid gap over 1 hour between work on one day. With `min_wage`
    (the review always passes it - Charmi, Oct 20 2026) a day whose pay
    already covers the premium is not flagged: nothing is owed."""
    out = []
    for d in days:
        tl = ca_breaks.day_timeline(d.get("segments") or [])
        if not tl:
            continue
        long_gaps = [g for g in tl[1] if g["min"] > 60]
        if long_gaps:
            g = max(long_gaps, key=lambda x: x["min"])
            mw = _amount_on(min_wage, d["date"])
            owed = split_shift_owed(d, mw) if mw else None
            if mw and float(d.get("rate") or 0) > 0 and not owed:
                continue
            means = ("A split-shift premium is one hour at the minimum wage, less what their pay above the minimum "
                     "already covers" + (f" - {_money(owed)} is owed." if owed else ".")
                     + " A gap that was a real meal break is not a split shift.")
            out.append(_flag("split_shift", d["date"],
                             f"Unpaid gap of {_hm(g['min'])} between work periods - check whether a split-shift "
                             "premium is owed", {"g": [x["min"] for x in long_gaps]}, kind="split_shift",
                             what=f"Clocked out for {_mins(g['min'])} in the middle of the day on {_short(d['date'])}.",
                             means=means, owed=owed or None))
    return out


def reporting_flags(days: list, scheduled: dict) -> list:
    """`scheduled` = {date: scheduled minutes} of the person's published,
    live (not weather-cancelled) shifts."""
    by = {d["date"]: d for d in days}
    out = []
    for ds, sched in sorted(scheduled.items()):
        w = _worked(by.get(ds) or {})
        if sched > 0 and 0 < w < sched / 2:
            rate = float((by.get(ds) or {}).get("rate") or 0)
            pay_min = min(max(sched / 2, 120), 240)       # half the shift, 2 h at least, 4 h at most
            extra = max(0, pay_min - w)
            owed = round(extra / 60 * rate, 2) if rate and extra else None
            out.append(_flag("reporting", ds,
                             f"Worked {_hm(w)} of a {_hm(sched)} scheduled shift - under half, check reporting time pay",
                             {"w": w, "s": sched}, kind="reporting",
                             what=f"Was scheduled for {_mins(sched)} on {_short(ds)} but worked only {_mins(w)}.",
                             means=(f"If they were sent home early, California owes pay for {_mins(pay_min)} (half the "
                                    "shift, 2 to 4 hours)" + (f" - {_mins(extra)} more, about {_money(owed)}."
                                                              if owed else ".") + " Not owed if they chose to leave."),
                             owed=owed))
    return out


def min_wage_flags(days: list, min_wage, period_start: str) -> list:
    """One flag for each amount in force in the period, so a new amount never
    reopens the days before it."""
    by_amount = {}
    for d in days:
        mw = float(_amount_on(min_wage, d["date"]))
        if _worked(d) > 0 and 0 < float(d.get("rate") or 0) < mw:
            by_amount.setdefault(mw, []).append(d)
    return [f for mw, lowd in by_amount.items() for f in _below_wage(lowd, mw, period_start)]


def _below_wage(lowd: list, min_wage: float, period_start: str) -> list:
    low = sorted({round(float(d.get("rate") or 0), 4) for d in lowd})
    first = min(d["date"] for d in lowd)
    mins = sum(_worked(d) for d in lowd)
    owed = round(sum((float(min_wage) - float(d["rate"])) * _worked(d) / 60 for d in lowd), 2)
    return [_flag("min_wage", first,
                  f"Pay rate ${low[0]:z.2f}/hr is below the California minimum wage (${float(min_wage):z.2f}/hr)",
                  {"r": low, "m": float(min_wage)}, detail=period_start, kind="min_wage",
                  what=(f"Paid {_money(low[0])}/hr on {len(lowd)} day{'' if len(lowd) == 1 else 's'} - the California "
                        f"minimum is {_money(min_wage)}/hr."),
                  means=(f"{_money(float(min_wage) - low[0])}/hr short for {_mins(mins)} worked = {_money(owed)} owed. "
                         "Raise the rate on Pay & Benefits."),
                  owed=owed)]


def manual_time_flags(punches: list) -> list:
    """Manual adds, self-backfilled punches and punch edits with no reason."""
    by_day = {}
    for p in punches:
        manual = (p.source or "") in ("manual", "self_manual", "offline")
        edited = bool(p.adjusted_by) or (p.edit_status or "") == "approved"
        if not (manual or edited):
            continue
        reasons = [(x or "").strip() for x in (p.note, p.adjust_note, p.edit_reason)]
        if any(r and r.lower() not in _INTERNAL_NOTES for r in reasons):
            continue
        by_day.setdefault(p.local_date, []).append(
            ("self-backfilled" if p.source in ("self_manual", "offline") else "manual add" if manual else "edit", p.id))
    out = []
    for ds, items in sorted(by_day.items()):
        kinds = sorted({k for k, _ in items})
        out.append(_flag("manual_time", ds,
                         f"{len(items)} punch{'' if len(items) == 1 else 'es'} ({', '.join(kinds)}) with no reason given",
                         sorted(i for _, i in items), kind="manual_time",
                         what=(f"{len(items)} punch{'' if len(items) == 1 else 'es'} on {_short(ds)} "
                               f"({', '.join(kinds)}) with no reason given."),
                         means="Nothing is owed. Ask whoever changed the time why, and note it."))
    return out


# ── Gathering ─────────────────────────────────────────────────────────────

def prefetch(db: Session, emails, s: str, e: str) -> dict:
    """Everything flags_for / with_status read besides the card, for many
    people at once (a few queries for the whole roster - Payroll Readiness
    and the queue run one person after another)."""
    import timesheet_review as tsr
    tc = _tc()
    emails = sorted({(x or "").lower() for x in emails if x})
    ctx = {"cfg": get_settings(db), "reviews": {}, "punches": {}, "scheduled": {}, "waivers": {}, "res": {},
           "premiums": {}}
    if not emails:
        return ctx
    for r in (db.query(models.TimesheetReview)
              .filter(models.TimesheetReview.employee_email.in_(emails), models.TimesheetReview.period_start == s,
                      models.TimesheetReview.status.in_(tsr.ACTIVE + ("completed",))).all()):
        cur = ctx["reviews"].get(r.employee_email)
        if cur is None or (r.created_at or "") > (cur.created_at or ""):
            ctx["reviews"][r.employee_email] = r
    for p in (db.query(models.TimePunch)
              .filter(models.TimePunch.employee_email.in_(emails), models.TimePunch.voided == 0,
                      models.TimePunch.local_date >= s, models.TimePunch.local_date <= e)
              .order_by(models.TimePunch.at).all()):
        ctx["punches"].setdefault(p.employee_email, []).append(p)
    for r in (db.query(models.ScheduledShift)
              .filter(models.ScheduledShift.employee_email.in_(emails), models.ScheduledShift.work_date >= s,
                      models.ScheduledShift.work_date <= e, models.ScheduledShift.published == 1,
                      models.ScheduledShift.pending_delete == 0).all()):
        if (getattr(r, "weather_status", "") or "") == "cancelled":
            continue
        m = ctx["scheduled"].setdefault(r.employee_email.lower(), {})
        m[r.work_date] = m.get(r.work_date, 0) + max(0, tc._shift_minutes(r.start_hhmm, r.end_hhmm)
                                                    - int(r.break_min or 0))
    for w in (db.query(models.CaMealWaiver).filter(models.CaMealWaiver.employee_email.in_(emails))
              .order_by(models.CaMealWaiver.sent_at.desc()).all()):
        ctx["waivers"].setdefault(w.employee_email, []).append(w)
    for r in (db.query(models.CaReviewResolution)
              .filter(models.CaReviewResolution.employee_email.in_(emails), models.CaReviewResolution.period_start == s)
              .order_by(models.CaReviewResolution.resolved_at).all()):
        ctx["res"].setdefault(r.employee_email, {})[r.flag_key] = r
    # Premiums already on the time sheets (a flag they answer reads as handled)
    # and where each person works (work_state.py, Oct 20 2026).
    ctx["premiums"] = {}
    for p in (db.query(models.TimeBreakPremium)
              .filter(models.TimeBreakPremium.employee_email.in_(emails), models.TimeBreakPremium.status == "active",
                      models.TimeBreakPremium.local_date >= s, models.TimeBreakPremium.local_date <= e).all()):
        ctx["premiums"].setdefault(p.employee_email, set()).add((p.local_date, p.kind))
    import work_state
    pre = (db.info.get(ca_breaks._PRELOAD) or {}).get("workState") if hasattr(db, "info") else None
    ctx["workState"] = (pre if pre is not None and set(emails) <= pre.get("preloaded", set())
                        else work_state.preload(db, emails))
    ctx["emps"] = {(x.work_email or "").lower(): x for x in
                   db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email.in_(emails)).all()}
    return ctx


def flags_for(db: Session, em: str, s: str, e: str, *, card: dict | None = None, rate_row=None,
              cfg: dict | None = None, ctx: dict | None = None, in_scope: bool | None = None,
              review_ok: bool | None = None) -> list:
    """Every California Review flag for one person-period ([] for anyone not
    on the CA rule, or - Oct 20 2026 - not working in California:
    work_state.review_scope). `card` may be a longer engine card covering
    [s, e] (Payroll Readiness passes its own) - only its days in [s, e] are
    read. `ctx` = prefetch() for a roster; without it each fact is read here."""
    tc = _tc()
    em = (em or "").lower()
    if rate_row is None:
        rate_row = db.query(models.PayrollRate).filter(models.PayrollRate.employee_email == em).first()
    if not (in_scope if in_scope is not None else ca_breaks.in_scope(db, em, rate_row, _load_rate=False)):
        return []
    if ctx is None:
        ctx = prefetch(db, [em], s, e)
    if review_ok is None:
        import work_state
        emp = (ctx["emps"].get(em) if "emps" in ctx else
               db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email == em).first())
        review_ok = work_state.review_scope(db, emp, ctx.get("workState"))[0]
    if not review_ok:
        return []
    cfg = cfg or ctx["cfg"]
    if card is None:
        card = tc._compute_timecard(db, em, s, e)
    if (card.get("overtimeRule") or "ca") != "ca":
        return []
    days = [d for d in (card.get("days") or []) if s <= d["date"] <= e and not d.get("isHoliday")]
    flags = []
    _p = ctx["punches"].get(em) or []
    flags += _fold_waivers(meal_flags(days, ctx["waivers"].get(em, []), (_p[-1].tz_offset_min or 0) if _p else 0))
    flags += attestation_flags(ctx["reviews"].get(em))
    flags += seventh_day_flags(days)
    flags += long_day_flags(days)
    flags += split_shift_flags(days, lambda day: wage_on(cfg, day))
    flags += reporting_flags(days, ctx["scheduled"].get(em, {}))
    flags += min_wage_flags(days, lambda day: wage_on(cfg, day), s)
    flags += manual_time_flags(ctx["punches"].get(em, []))
    return flags


def _fold_waivers(flags: list) -> list:
    """The "a waiver would have covered this day" note rides on that day's
    meal flag instead of being a second row for the same day (Oct 20 2026)."""
    by_day = {f["date"]: f for f in flags if f["rule"] == "meal"}
    out = []
    for f in flags:
        if f["rule"] == "waiver" and f["date"] in by_day:
            by_day[f["date"]]["means"] += (" A signed meal waiver would have covered this day - none is on file; "
                                           "send one from their Pay & Benefits.")
            continue
        out.append(f)
    return out


def _resolutions(db: Session, em: str, s: str) -> dict:
    out = {}
    for r in (db.query(models.CaReviewResolution)
              .filter(models.CaReviewResolution.employee_email == em, models.CaReviewResolution.period_start == s)
              .order_by(models.CaReviewResolution.resolved_at).all()):
        out[r.flag_key] = r      # newest wins
    return out


def with_status(db: Session, em: str, s: str, flags: list, ctx: dict | None = None) -> list:
    """Each flag with its status. A flag whose fix is a Meal / Rest Premium
    reads as handled while that premium is on the time sheet (Oct 20 2026) -
    and opens again by itself if the premium is removed."""
    if not flags:
        return []
    res = ctx["res"].get(em, {}) if ctx is not None else _resolutions(db, em, s)
    if ctx is not None and "premiums" in ctx:
        prem = ctx["premiums"].get(em, set())
    else:
        _s, _e = _tc()._pay_period(s)
        prem = {(p.local_date, p.kind) for p in ca_breaks.premium_rows(db, em, _s, _e)}
    out = []
    for f in flags:
        r = res.get(f["key"])
        row = dict(f)
        pk, pd = f.get("premiumKind"), f.get("premiumDate") or f["date"]
        if r and r.status == "resolved" and r.fingerprint == f["fingerprint"]:
            row.update(status="resolved", resolution={"note": r.note, "by": r.resolved_by, "at": r.resolved_at})
        elif pk and (pd, pk) in prem:
            row.update(status="resolved", premiumAdded=True,
                       resolution={"note": f"{ca_breaks.KIND_LABEL.get(pk, pk)} is on the time sheet for {us_date(pd)}.",
                                   "by": "", "at": ""})
        else:
            row["status"] = "open"
            if r and r.status == "resolved":
                row["changedSinceResolved"] = True
        out.append(row)
    return out


def open_count(db: Session, em: str, s: str, e: str, **kw) -> int:
    return sum(1 for f in with_status(db, em, s, flags_for(db, em, s, e, **kw)) if f["status"] == "open")


def build(db: Session, scope, anchor: str = "") -> dict:
    """The queue for the pay period containing `anchor` (default: the last
    one that is over), over `scope` (timeclock._visible_emails).

    Oct 20 2026 (Charmi): only people who work in California are checked
    (work_state.review_scope). People on the California rule whose work
    state is not known come back in `unknownState` - set it, and they are
    checked; people known to work in another state are counted in
    `outsideCa` (never checked)."""
    import payroll_readiness as pr
    import work_state
    tc = _tc()
    P = pr.periods(anchor or pr.default_anchor())
    s, e = P["start"], P["end"]
    rates = {(r.employee_email or "").lower(): r for r in db.query(models.PayrollRate).all()}
    emps = {(x.work_email or "").lower(): x for x in db.query(models.NexusEmployee).all() if x.work_email}
    rows_all = tc._team_rows(db, s, e, only_emails=scope)
    wctx = work_state.preload(db, [r["email"] for r in rows_all])
    team, unknown, outside = [], [], []
    for r in rows_all:
        em = r["email"]
        emp = emps.get(em)
        rr = rates.get(em)
        if not ca_breaks.is_ca_rate(rr) or ca_breaks.country_of(db, em, emp) not in ("", "US", "USA"):
            continue
        ok, ws = work_state.review_scope(db, emp, wctx)
        if ok and ca_breaks.in_scope(db, em, rr, emp=emp, _load_rate=False, ws_ctx=wctx):
            team.append(r)
        elif not ws["state"]:
            unknown.append({"email": em, "name": r.get("name") or em, "reason": ws["label"],
                            "company": (getattr(emp, "company", "") or "") if emp else ""})
        else:
            outside.append({"email": em, "name": r.get("name") or em, "state": ws["state"], "reason": ws["label"]})
    ctx = prefetch(db, [r["email"] for r in team], s, e)
    ctx["workState"] = wctx
    cfg = ctx["cfg"]
    rows = []
    people = 0
    for r in team:
        em = r["email"]
        people += 1
        flags = with_status(db, em, s, flags_for(db, em, s, e, rate_row=rates.get(em), cfg=cfg, ctx=ctx,
                                                 in_scope=True, review_ok=True), ctx)
        emp = emps.get(em)
        for f in flags:
            rows.append({**f, "email": em, "name": r.get("name") or em, "periodStart": s, "periodEnd": e,
                         "company": (getattr(emp, "company", "") or "") if emp else "",
                         "payType": "hourly"})
    rows.sort(key=lambda x: (x["status"] != "open", x["name"].lower(), x["date"], x["rule"]))
    counts = {}
    for x in rows:
        if x["status"] == "open":
            counts[x["kind"]] = counts.get(x["kind"], 0) + 1
    summary = [{"kind": k, "label": KIND_LABEL.get(k, RULES.get(k, k)), "count": counts[k]}
               for k in list(KIND_LABEL) + sorted(set(counts) - set(KIND_LABEL)) if counts.get(k)]
    return {"period": {"start": s, "end": e}, "rows": rows, "people": people,
            "openCount": sum(1 for x in rows if x["status"] == "open"),
            "settings": {**cfg, "minWage": wage_on(cfg, e)},   # the amount this period is checked against
            "summary": summary, "unknownState": sorted(unknown, key=lambda x: x["name"].lower()),
            "outsideCa": sorted(outside, key=lambda x: x["name"].lower()),
            "byWorkState": work_state.CA_SCOPE_BY_WORK_STATE,
            "generatedAt": datetime.now(timezone.utc).isoformat(timespec="seconds")}


def _current_flag(db: Session, em: str, s: str, key: str) -> dict:
    tc = _tc()
    _s, e = tc._pay_period(s)
    for f in flags_for(db, em, _s, e):
        if f["key"] == key:
            return f
    raise HTTPException(404, "That flag is no longer raised - refresh the California Review.")


def resolve(db: Session, em: str, s: str, key: str, note: str, actor: str) -> dict:
    note = (note or "").strip()
    if len(note) < 3:
        raise HTTPException(422, "Say how this was handled.")
    em = (em or "").lower()
    s = _tc()._pay_period(s)[0]
    f = _current_flag(db, em, s, key)
    db.add(models.CaReviewResolution(id=str(uuid.uuid4()), employee_email=em, period_start=s, flag_key=key,
                                     fingerprint=f["fingerprint"], status="resolved", note=note[:1000],
                                     resolved_by=(actor or "").lower(), resolved_at=_now()))
    db.commit()
    return {"key": key, "status": "resolved"}


def reopen(db: Session, em: str, s: str, key: str, actor: str) -> dict:
    em = (em or "").lower()
    s = _tc()._pay_period(s)[0]
    r = _resolutions(db, em, s).get(key)
    if not r or r.status != "resolved":
        raise HTTPException(409, "This flag is not resolved.")
    r.status, r.reopened_by, r.reopened_at = "reopened", (actor or "").lower(), _now()
    db.commit()
    return {"key": key, "status": "open"}
