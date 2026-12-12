"""Review Bonus: 5-star reviews that name an Operations team member.

A team member named in a 5-star Google or Yelp review earns a bonus. Once a
month the confirmed mentions go to the Operations and Area Managers.

  - Google reviews are the ones Marketing already syncs (gbp.py). Yelp has no
    usable feed, so a Yelp review is typed in (review_bonus_yelp).
  - A name is found by RULES, never AI. A match is only a suggestion: nothing
    counts until a person confirms it, and nobody confirms their own.
  - Only decisions are stored (review_bonus_mentions, one per review and
    person), with the review as it read that day. Suggestions are worked out
    on each read.
  - Confirming a mention PAYS it (Neil, 12/10/2026: "automatically creates a
    bonus for them for that pay period ... $25 per named review that is 5
    star"): one TimecardBonus on the person's Time Sheet - the pay period the
    review is in, or the one open now when that period is already finalized -
    through Time Clock's own bonus path, and the person is told as for every
    bonus. Un-confirming takes it off again while its period is open; once
    finalized only HR removes it. The monthly cap still holds.
  - The bonus is the PERSON's, wherever the review was left (Neil: "Our staff
    rotates locations constantly") - a name is matched against every eligible
    person, and Marketing's location groups never narrow it (they only filter
    what a screen shows).
  - Closing a month takes every confirmed mention up to its last day that no
    report has carried yet, so a late confirmation lands in the next report
    and a mention is never reported twice. The report says what was paid.
  - The monthly email is OFF until someone with the full grant turns it on.
    It waits while a match is undecided or Google has not synced since the
    month ended.

Dates are California's: that is the day a review belongs to. Everything here
blocks; the loop runs it in a thread.
"""
from __future__ import annotations

import asyncio
import html as _html
import json
import re
import unicodedata
import uuid
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from sqlalchemy import or_
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

import gbp
import job_switch
import models
import ops_report_export as export
from routers.task_util import gen_id, now_iso

TZ = ZoneInfo("America/Los_Angeles")
SETTINGS_KEY = "review_bonus.settings"
SCAN_EVERY_SEC = 15 * 60
RETRY_AFTER_SEC = 3600
CLAIM_SEC = 900
MAX_RECIPIENTS = 50
MAX_ATTACH_BYTES = 3 * 1024 * 1024
BONUS_CENTS = 2500          # Neil, 12/10/2026: $25 per named 5-star review
DEFAULTS = {"emailOn": False, "startMonth": "", "amountCents": BONUS_CENTS, "monthlyCap": 0, "sendDay": 5, "sendHour": 7,
            "departments": [], "included": [], "excluded": [], "nicknames": {}, "recipients": []}
GONE = ("inactive", "offboarded")
_MONTH = re.compile(r"^\d{4}-(0[1-9]|1[0-2])$")
_EMAIL = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")

# First names that are also ordinary words: they count only when capitalized,
# and the match says to look twice.
COMMON_WORDS = set(
    "angel april art august autumn bill bob brook bud buddy carol cash chance chase christian clay daisy dale dawn "
    "destiny don drew duke earnest faith forest frank gene genesis glen grace gray guy harmony heath heaven holly "
    "honey honor hope ivy jack jade jay jean joy june justice king lane lily major mark max may melody mercy miles "
    "nick norm olive pat patience pearl penny prince ray rich rob robin rocky rose ruby rusty sandy skip sky star "
    "stone sue summer sunny trip van victor wade will".split())


class BonusError(Exception):
    def __init__(self, message: str, status: int = 422):
        super().__init__(message)
        self.status = status


# ── Dates ─────────────────────────────────────────────────────────────────────

def local_now() -> datetime:
    return datetime.now(TZ)


def local_day(iso: str) -> str:
    """The California day of a review (YYYY-MM-DD). A bare date is that day."""
    s = iso or ""
    if len(s) == 10:
        return s
    try:
        at = datetime.fromisoformat(s.replace("Z", "+00:00"))
    except ValueError:
        return ""
    return (at if at.tzinfo else at.replace(tzinfo=timezone.utc)).astimezone(TZ).date().isoformat()


def previous_month(today: date) -> str:
    return (today.replace(day=1) - timedelta(days=1)).strftime("%Y-%m")


def month_end(month: str) -> str:
    y, m = int(month[:4]), int(month[5:])
    return (date(y + m // 12, m % 12 + 1, 1) - timedelta(days=1)).isoformat()


def check_month(month: str) -> str:
    if not _MONTH.match(month or ""):
        raise BonusError("Pick a month.")
    return month


def month_label(month: str) -> str:
    return f"{month[5:]}/{month[:4]}"


# ── Settings ──────────────────────────────────────────────────────────────────

def get_settings(db: Session) -> dict:
    row = db.get(models.NexusSetting, SETTINGS_KEY)
    try:
        saved = json.loads(row.value) if row and row.value else {}
    except ValueError:
        saved = {}
    s = {**DEFAULTS, **{k: v for k, v in saved.items() if k in DEFAULTS}}
    if not s["amountCents"]:   # saved before there was an amount: Neil's $25
        s["amountCents"] = BONUS_CENTS
    return s


def _whole(value, low: int, high: int, what: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or not low <= value <= high:
        raise BonusError(f"{what} must be a whole number from {low} to {high:,}.")
    return value


def _strings(value) -> list:
    return list(dict.fromkeys(str(v).strip() for v in (value if isinstance(value, list) else []) if str(v).strip()))[:500]


def save_settings(db: Session, changes: dict, actor: str) -> dict:
    s = {**get_settings(db), **{k: v for k, v in changes.items() if k in DEFAULTS}}
    s["emailOn"] = bool(s["emailOn"])
    if s["startMonth"]:
        check_month(s["startMonth"])
    _whole(s["amountCents"], 100, 100_000, "The bonus amount")
    _whole(s["monthlyCap"], 0, 1000, "The monthly limit")
    _whole(s["sendDay"], 1, 28, "The day of the month")
    _whole(s["sendHour"], 0, 23, "The hour")
    for k in ("departments", "included", "excluded"):
        s[k] = _strings(s[k])
    raw = s["nicknames"] if isinstance(s["nicknames"], dict) else {}
    s["nicknames"] = {str(k): _strings(v)[:10] for k, v in raw.items() if _strings(v)}
    s["recipients"] = _clean_recipients(db, s["recipients"])
    if s["emailOn"] and not (s["startMonth"] and s["recipients"]):
        raise BonusError("Set the first month and at least one recipient before turning the monthly email on.")
    row = db.get(models.NexusSetting, SETTINGS_KEY) or models.NexusSetting(key=SETTINGS_KEY)
    row.value, row.updated_by, row.updated_at = json.dumps(s), actor, now_iso()
    db.add(row)
    db.commit()
    return s


def _clean_recipients(db: Session, value) -> list:
    """[{email, locations}], Nexus People only; no locations = every one."""
    places = {x for (x,) in db.query(models.MarketingGbpLocation.id).all()}
    out: dict = {}
    for r in value if isinstance(value, list) else []:
        email = str((r or {}).get("email") or "").strip().lower() if isinstance(r, dict) else ""
        if not _EMAIL.match(email):
            raise BonusError("Every recipient needs a valid work email.")
        asked = _strings(r.get("locations"))
        kept = [x for x in asked if x in places]
        # Never widen: a list whose places are all gone must not become "every place".
        if asked and not kept:
            raise BonusError(f"Pick the locations for {email} again - the ones chosen are no longer here.")
        out[email] = {"email": email, "locations": kept}
    if len(out) > MAX_RECIPIENTS:
        raise BonusError(f"Send to {MAX_RECIPIENTS} people at most.")
    E = models.NexusEmployee
    known = {(e or "").lower() for (e,) in db.query(E.work_email).filter(or_(E.status.is_(None), E.status.notin_(GONE))).all()}
    unknown = [e for e in out if e not in known]
    if unknown:
        raise BonusError(f"Not in Nexus People: {', '.join(unknown[:5])}")
    return [out[e] for e in sorted(out)]


# ── People ────────────────────────────────────────────────────────────────────

def _name(e) -> str:
    return (e.display_name or f"{e.first_name or ''} {e.last_name or ''}").strip()


def people(db: Session, s: dict) -> list:
    """Everyone the settings could reach, with `eligible`: in a chosen
    department or added by hand, and not left out by hand."""
    E = models.NexusEmployee
    rows = db.query(E).filter(or_(E.status.is_(None), E.status.notin_(GONE)),
                              or_(E.identity_type.is_(None), E.identity_type.in_(("", "internal")))).all()
    departments = {d.lower() for d in s["departments"]}
    out = []
    for e in rows:
        chosen = (e.department or "").strip().lower() in departments if e.department else False
        out.append({"id": e.id, "name": _name(e), "first": (e.first_name or "").strip(), "last": (e.last_name or "").strip(),
                    "email": (e.work_email or "").lower(), "department": e.department or "", "jobTitle": e.job_title or "",
                    "nicknames": s["nicknames"].get(e.id, []), "startDate": (e.start_date or "")[:10],
                    "eligible": e.id not in s["excluded"] and (chosen or e.id in s["included"])})
    return sorted(out, key=lambda p: p["name"].lower())


def on_staff(crew: list, day: str) -> list:
    """A review from before someone started is not about them."""
    return [p for p in crew if not p["startDate"] or p["startDate"] <= day]


# ── Finding names ─────────────────────────────────────────────────────────────

def _fold(text: str) -> str:
    return "".join(c for c in unicodedata.normalize("NFKD", text or "") if not unicodedata.combining(c))


def _one_off(a: str, b: str) -> bool:
    """One letter changed, added or missing."""
    if a == b or abs(len(a) - len(b)) > 1:
        return False
    if len(a) > len(b):
        a, b = b, a
    i = 0
    while i < len(a) and a[i] == b[i]:
        i += 1
    return a[i + 1:] == b[i + 1:] if len(a) == len(b) else a[i:] == b[i + 1:]


def find_names(text: str, crew: list) -> list:
    """[{employeeId, name, word, how, check}] for each person a review may
    name. `check` says why to look twice ('' = nothing unusual)."""
    body = _fold(text)
    words = re.findall(r"[A-Za-z]+(?:['’-][A-Za-z]+)*", body)
    # "Maria's" names Maria.
    words = [re.sub(r"['’]s$", "", w, flags=re.I) for w in words]
    shouting = bool(words) and body.upper() == body
    known, callers = set(), {}
    for p in crew:
        for n in {_fold(p["first"]).lower(), *(_fold(x).lower() for x in p["nicknames"])}:
            if n:
                known.add(n)
                callers.setdefault(n, set()).add(p["id"])
    out = []
    for p in crew:
        first, last = _fold(p["first"]).lower(), _fold(p["last"]).lower()
        hit = None
        if first and last:
            m = re.search(rf"\b{re.escape(first)}\s+{re.escape(last)}\b", body, re.I)
            if m:
                out.append({"employeeId": p["id"], "name": p["name"], "word": m.group(0), "how": "Full name", "check": ""})
                continue
        for n, how in [(first, "First name"), *((_fold(x).lower(), "Nickname") for x in p["nicknames"])]:
            # A single letter is never a name; two only as a nickname someone entered.
            if len(n) < (2 if how == "Nickname" else 3):
                continue
            m = re.search(rf"(?<![A-Za-z]){re.escape(n)}(?![A-Za-z])", body, re.I)
            if n in COMMON_WORDS:
                m = re.search(rf"(?<![A-Za-z]){re.escape(n.capitalize())}(?![A-Za-z])", body) or (m if shouting else None)
            if m:
                shared = len(callers.get(n, ()))
                check = (f"{shared} team members go by {n.title()}" if shared > 1
                         else f"{n.title()} is also an ordinary word" if n in COMMON_WORDS else "")
                hit = {"word": m.group(0), "how": how, "check": check}
                break
        if not hit and len(first) >= 5:
            near = next((w for w in words if w[0].isupper() and w[0].lower() == first[0] and w.lower() not in known
                         and _one_off(w.lower(), first)), None)
            if near:
                hit = {"word": near, "how": "Similar spelling", "check": f"Spelled {near}, not {p['first']}"}
        if hit:
            out.append({"employeeId": p["id"], "name": p["name"], **hit})
    return out


# ── Reviews ───────────────────────────────────────────────────────────────────

def _google(db: Session, places: dict) -> list:
    """Every live 5-star Google review with words. One that Google has stopped
    returning (removed) was not stamped by its location's last sync."""
    skip = set(gbp._excluded_ids(db))
    synced = dict(db.query(models.MarketingGbpLocation.id, models.MarketingGbpLocation.synced_at).all())
    R = models.MarketingReview
    out = []
    for r in db.query(R).filter(R.platform == "google", R.rating == 5).all():
        if r.location_id in skip or not (r.text or "").strip() or (r.synced_at or "") < (synced.get(r.location_id) or ""):
            continue
        out.append({"id": r.id, "source": "google", "locationId": r.location_id, "location": places.get(r.location_id, ""),
                    "reviewer": r.reviewer_name or "", "text": r.text, "day": local_day(r.reviewed_at), "url": ""})
    return out


def _yelp(db: Session, places: dict) -> list:
    return [{"id": y.id, "source": "yelp", "locationId": y.location_id, "location": places.get(y.location_id, ""),
             "reviewer": y.reviewer_name or "", "text": y.text or "", "day": y.reviewed_on or "", "url": y.url or ""}
            for y in db.query(models.ReviewBonusYelp).all()]


def _links(db: Session) -> dict:
    """Google gives a review no address of its own: the link is its listing."""
    return {x.id: f"https://search.google.com/local/reviews?placeid={x.place_id}"
            for x in db.query(models.MarketingGbpLocation).all() if x.place_id}


def reviews(db: Session) -> list:
    # The property each listing counts under, as the rest of Marketing names
    # it (gbp.places) - not the listing's own Google name (12/09/2026).
    places, links = gbp.places(db), _links(db)
    out = _google(db, places) + _yelp(db, places)
    for r in out:
        r["url"] = r["url"] or links.get(r["locationId"], "")
    return sorted([r for r in out if r["day"]], key=lambda r: (r["day"], r["id"]), reverse=True)


def mention_dict(m) -> dict:
    return {"employeeId": m.employee_id, "name": m.employee_name, "status": m.status, "word": m.word or "", "how": m.how or "",
            "check": "", "decidedBy": m.decided_by, "decidedAt": m.decided_at}


def _payable(db: Session, month: str, live: dict) -> tuple:
    """(confirmed and unreported mentions up to the month's end, those that no
    longer hold because the review changed or went)."""
    M = models.ReviewBonusMention
    rows = (db.query(M).filter(M.status == "confirmed", M.report_month == "", M.reviewed_on <= month_end(month))
            .order_by(M.reviewed_on, M.id).all())
    return [m for m in rows if m.review_id in live], [m for m in rows if m.review_id not in live]


def month_view(db: Session, month: str) -> dict:
    check_month(month)
    s = get_settings(db)
    everyone = people(db, s)
    crew = [p for p in everyone if p["eligible"]]
    outside = [p for p in everyone if not p["eligible"]]
    report = db.get(models.ReviewBonusReport, month)
    M = models.ReviewBonusMention
    base = {"month": month, "settings": {k: s[k] for k in ("startMonth", "amountCents", "monthlyCap", "emailOn")},
            "lastSyncAt": getattr(gbp.get_connection(db), "last_sync_at", "") or "",
            "people": [{"id": p["id"], "name": p["name"], "email": p["email"]} for p in crew]}
    if report:
        lines = report_lines(db, month)
        rows: dict = {}
        for x in lines:
            row = rows.setdefault(x["reviewId"], {**{k: x[k] for k in ("source", "location", "reviewer", "text", "url")},
                                                  "id": x["reviewId"], "day": x["reviewedOn"], "mentions": []})
            row["mentions"].append({"employeeId": x["employeeId"], "name": x["employee"], "status": "confirmed", "word": x["word"], "how": "", "check": ""})
        return {**base, "closed": _report_dict(report), "rows": list(rows.values()), "others": [], "undecided": 0,
                "dropped": [], "totals": totals(lines, report.amount_cents, report.monthly_cap)}

    start = min(s["startMonth"] or month, month) + "-01" if s["startMonth"] else month + "-01"
    if s["startMonth"] and month < s["startMonth"]:
        start = "9999"
    live = reviews(db)
    by_review: dict = {}
    for m in db.query(M).all():
        by_review.setdefault(m.review_id, []).append(m)
    rows, others, undecided = [], [], 0
    for r in live:
        if not start <= r["day"] <= month_end(month):
            continue
        decided = by_review.get(r["id"], [])
        done = {m.employee_id for m in decided}
        this_month = r["day"][:7] == month
        mentions = [mention_dict(m) for m in decided if not m.report_month and (this_month or m.status == "confirmed")]
        open_ones = [{**f, "status": "", "decidedBy": "", "decidedAt": ""} for f in find_names(r["text"], on_staff(crew, r["day"]))
                     if f["employeeId"] not in done]
        undecided += len(open_ones)
        if mentions or open_ones:
            rows.append({**r, "mentions": open_ones + mentions})
        elif this_month and not decided:
            # Who it names that the settings leave out, so a missing department is plain to see.
            named = [f["name"] for f in find_names(r["text"], on_staff(outside, r["day"])) if f["how"] != "Similar spelling"]
            others.append({**r, "mentions": [], "notEligible": named})
    good, bad = _payable(db, month, {r["id"] for r in live})
    return {**base, "closed": None, "rows": rows, "others": others, "undecided": undecided,
            "dropped": [f"{m.employee_name}, {export.us_date(m.reviewed_on)}" for m in bad],
            "totals": totals([line(m) for m in good], s["amountCents"], s["monthlyCap"])}


# ── Decisions ─────────────────────────────────────────────────────────────────

def decide(db: Session, review_id: str, employee_id: str, status: str, actor: str) -> None:
    if status not in ("confirmed", "rejected", ""):
        raise BonusError("A mention is confirmed or rejected.")
    M = models.ReviewBonusMention
    row = db.query(M).filter(M.review_id == review_id, M.employee_id == employee_id).with_for_update().first()
    if row and row.report_month:
        raise BonusError(f"This mention was already reported for {month_label(row.report_month)}.", 409)
    s = get_settings(db)
    person = next((p for p in people(db, s) if p["id"] == employee_id), None)
    mine = (person or {}).get("email") or (row.employee_email if row else "")
    if mine and mine == actor.lower():
        raise BonusError("Someone else has to decide your own mention.", 403)
    if not status:
        if row:
            _unpay(db, row, actor)
            db.delete(row)
            db.commit()
        return
    review = next((r for r in reviews(db) if r["id"] == review_id), None)
    if not review:
        raise BonusError("That review is no longer here, or is no longer 5 stars.", 404)
    if not person or not person["eligible"]:
        raise BonusError("That person is not eligible for the bonus.")
    if s["startMonth"] and review["day"][:7] < s["startMonth"]:
        raise BonusError("That review is from before the bonus started.")
    found = next((f for f in find_names(review["text"], on_staff([p for p in people(db, s) if p["eligible"]], review["day"])) if f["employeeId"] == employee_id), None)
    row = row or M(id=gen_id(), review_id=review_id, employee_id=employee_id, report_month="")
    row.source, row.location_id, row.location_name = review["source"], review["locationId"], review["location"]
    row.reviewer_name, row.review_text, row.reviewed_on, row.url = review["reviewer"], review["text"], review["day"], review["url"]
    row.employee_name, row.employee_email = person["name"], person["email"]
    row.word, row.how = (found["word"], found["how"]) if found else ("", "Added by hand")
    if status != "confirmed":
        _unpay(db, row, actor)
    row.status, row.decided_by, row.decided_at = status, actor.lower(), now_iso()
    db.add(row)
    if status == "confirmed" and not row.bonus_id:
        db.flush()
        _pay(db, row, s, actor)
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        raise BonusError("Someone else just decided this one - refresh and look again.", 409)


# ── Pay ───────────────────────────────────────────────────────────────────────

def _pay(db: Session, row, s: dict, actor: str) -> None:
    """A confirmed mention's bonus on the person's Time Sheet (Neil,
    12/10/2026). Dated the review's day, so it lands in that pay period -
    unless that period is finalized, then today (the period open now, as a
    late bonus does). Nothing when the person is past the monthly cap or has
    no work email to pay to."""
    from routers.timeclock import _bonus_told, _finalized_row
    if not row.employee_email:
        return
    M = models.ReviewBonusMention
    if s["monthlyCap"]:
        paid = (db.query(M).filter(M.employee_id == row.employee_id, M.bonus_id != "", M.id != row.id,
                                   M.reviewed_on.like(row.reviewed_on[:7] + "%")).count())
        if paid >= s["monthlyCap"]:
            return
    day = row.reviewed_on or local_now().date().isoformat()
    if _finalized_row(db, row.employee_email, day):
        day = local_now().date().isoformat()
    where = f" at {row.location_name}" if row.location_name else ""
    desc = f"Review bonus - 5-star {'Yelp' if row.source == 'yelp' else 'Google'} review naming you{where}, {export.us_date(row.reviewed_on)}"
    bonus = models.TimecardBonus(id=str(uuid.uuid4()), employee_email=row.employee_email, date=day,
                                 description=desc[:500], amount=round(s["amountCents"] / 100, 2),
                                 created_by=actor.lower(), created_at=now_iso())
    db.add(bonus)
    row.bonus_id = bonus.id
    db.info.pop("_bonus_emails", None)
    _bonus_told(db, {"email": actor.lower()}, bonus, True)


def _unpay(db: Session, row, actor: str) -> None:
    """Take a mention's bonus back off the Time Sheet. A finalized period is
    HR's to change, so the mention stays confirmed and says so."""
    from routers.timeclock import _bonus_told, _finalized_row
    if not row.bonus_id:
        return
    bonus = db.get(models.TimecardBonus, row.bonus_id)
    if bonus and not bonus.removed_at:
        if _finalized_row(db, bonus.employee_email, bonus.date):
            raise BonusError("This bonus is already on a finalized Time Sheet - HR removes it in Time Clock first.", 409)
        bonus.removed_by, bonus.removed_at = actor.lower(), now_iso()
        db.info.pop("_bonus_emails", None)
        _bonus_told(db, {"email": actor.lower()}, bonus, False)
    row.bonus_id = ""


def add_yelp(db: Session, body: dict, actor: str) -> dict:
    text = str(body.get("text") or "").strip()[:5000]
    url = str(body.get("url") or "").strip()[:500]
    day = str(body.get("date") or "")
    loc = db.get(models.MarketingGbpLocation, str(body.get("locationId") or ""))
    try:
        when = date.fromisoformat(day)
    except ValueError:
        raise BonusError("Enter the date of the review.")
    if when > local_now().date():
        raise BonusError("The review date is in the future.")
    if not loc or loc.excluded:
        raise BonusError("Pick the location the review is for.")
    if not text:
        raise BonusError("Paste the words of the review.")
    if url and not re.match(r"^https://([a-z]+\.)?yelp\.com/", url, re.I):
        raise BonusError("The link must be a yelp.com address.")
    Y = models.ReviewBonusYelp
    flat = " ".join(text.lower().split())
    if any(" ".join((y.text or "").lower().split()) == flat for y in db.query(Y).filter(Y.location_id == loc.id).all()):
        raise BonusError("That Yelp review is already here.", 409)
    row = Y(id="yelp-" + gen_id(), location_id=loc.id, reviewer_name=str(body.get("reviewer") or "").strip()[:120],
            text=text, reviewed_on=when.isoformat(), url=url, added_by=actor.lower(), added_at=now_iso())
    db.add(row)
    db.commit()
    return {"id": row.id}


def delete_yelp(db: Session, yelp_id: str) -> None:
    row = db.get(models.ReviewBonusYelp, yelp_id)
    if not row:
        raise BonusError("That review is no longer here.", 404)
    M = models.ReviewBonusMention
    mentions = db.query(M).filter(M.review_id == yelp_id).all()
    if any(m.report_month for m in mentions):
        raise BonusError("This review is in a closed report and stays.", 409)
    for m in mentions:
        db.delete(m)
    db.delete(row)
    db.commit()


# ── The report ────────────────────────────────────────────────────────────────

def line(m) -> dict:
    return {"reviewId": m.review_id, "employeeId": m.employee_id, "employee": m.employee_name, "locationId": m.location_id,
            "location": m.location_name, "source": m.source, "reviewedOn": m.reviewed_on, "reviewer": m.reviewer_name,
            "text": m.review_text, "url": m.url, "word": m.word or "", "confirmedBy": m.decided_by}


def report_lines(db: Session, month: str) -> list:
    """The closed month's lines, or what closing it now would carry."""
    M = models.ReviewBonusMention
    if db.get(models.ReviewBonusReport, month):
        return [line(m) for m in db.query(M).filter(M.report_month == month).order_by(M.reviewed_on, M.id).all()]
    return [line(m) for m in _payable(db, month, {r["id"] for r in reviews(db)})[0]]


def _paid_ids(lines: list, cap: int) -> set:
    """The lines that earn the bonus: a person's first `cap`, oldest first."""
    used: dict = {}
    out = set()
    for x in sorted(lines, key=lambda v: (v["reviewedOn"], v["reviewId"])):
        used[x["employeeId"]] = used.get(x["employeeId"], 0) + 1
        if not cap or used[x["employeeId"]] <= cap:
            out.add((x["reviewId"], x["employeeId"]))
    return out


def totals(lines: list, amount: int, cap: int) -> list:
    """[{name, mentions, cents}] per person, most mentions first."""
    paid, out = _paid_ids(lines, cap), {}
    for x in lines:
        t = out.setdefault(x["employeeId"], {"employeeId": x["employeeId"], "name": x["employee"], "mentions": 0, "cents": 0})
        t["mentions"] += 1
        t["cents"] += amount if (x["reviewId"], x["employeeId"]) in paid else 0
    return sorted(out.values(), key=lambda t: (-t["mentions"], t["name"].lower()))


def _plain(text: str) -> str:
    """Reviews are strangers' words: never let a spreadsheet run one."""
    return "'" + text if text[:1] in ("=", "+", "-", "@", "\t", "\r") else text


def build_result(db: Session, month: str, locations: list | None = None) -> dict:
    """The report in ops_report_export's shape, for some locations or all."""
    report, s = db.get(models.ReviewBonusReport, month), get_settings(db)
    amount, cap = (report.amount_cents, report.monthly_cap) if report else (s["amountCents"], s["monthlyCap"])
    every = report_lines(db, month)
    paid = _paid_ids(every, cap)   # over the whole company, so no split of the report changes who is paid
    lines = [x for x in every if not locations or x["locationId"] in locations]
    cols = [{"key": "employee", "label": "Employee", "type": "text"}, {"key": "site", "label": "Location", "type": "text"},
            {"key": "day", "label": "Review Date", "type": "date"}, {"key": "platform", "label": "Platform", "type": "text"},
            {"key": "reviewer", "label": "Reviewer", "type": "text"}, {"key": "text", "label": "Review", "type": "text"},
            {"key": "url", "label": "Link", "type": "text"}]
    rows = [{"employee": _plain(x["employee"]), "site": _plain(x["location"]), "day": x["reviewedOn"],
             "platform": "Yelp" if x["source"] == "yelp" else "Google", "reviewer": _plain(x["reviewer"]),
             "text": _plain(x["text"]), "url": x["url"],
             "bonus": amount if (x["reviewId"], x["employeeId"]) in paid else 0}
            for x in sorted(lines, key=lambda v: (v["employee"].lower(), v["reviewedOn"], v["reviewId"]))]
    summary = [{"label": "Mentions", "value": len(rows), "type": "int"},
               {"label": "Team Members Named", "value": len({x["employeeId"] for x in lines}), "type": "int"}]
    result = {"key": "review_bonus", "title": "Review Bonus" if report else "Review Bonus - Draft", "available": True,
              "period": {"from": f"{month}-01", "to": month_end(month), "label": ""}, "columns": cols, "rows": rows, "totals": {},
              "facilities": sorted({x["location"] for x in lines if x["location"]}), "summary": summary,
              "notes": ["5-star Google and Yelp reviews that name a team member, confirmed by a person. "
                        "Each confirmed one was added to the person's Time Sheet as a bonus when it was confirmed. "
                        "A review confirmed after its own month was closed is in the next report."],
              "privacy": "The reviews are public. The bonus figures are internal."}
    if amount:
        cols.append({"key": "bonus", "label": "Bonus", "type": "money", "total": True})
        result["totals"] = {"bonus": sum(r["bonus"] for r in rows)}
        summary.append({"label": "Total Bonus", "value": result["totals"]["bonus"], "type": "money"})
        if cap:
            result["notes"].append(f"At most {cap} paid mention{'s' if cap != 1 else ''} per person in one report.")
    return result


def _report_dict(r) -> dict:
    return {"closedBy": r.closed_by, "closedAt": r.closed_at, "amountCents": r.amount_cents, "monthlyCap": r.monthly_cap,
            "recipients": [x["email"] for x in r.recipients or []], "sent": r.sent or {}, "lastError": r.last_error or ""}


def close(db: Session, month: str, actor: str) -> dict:
    """Lock a month: its confirmed mentions are stamped with it, once."""
    check_month(month)
    s = get_settings(db)
    R = models.ReviewBonusReport
    if not s["startMonth"]:
        raise BonusError("Set the first month in Settings before closing one.")
    if month < s["startMonth"] or month > previous_month(local_now().date()):
        raise BonusError("Only a finished month since the bonus started can be closed.")
    if not s["recipients"]:
        raise BonusError("Add at least one recipient in Settings before closing a month.")
    if db.get(R, month):
        raise BonusError("This month is already closed.", 409)
    if db.query(R).filter(R.month > month).first():
        raise BonusError("A later month is already closed. Anything confirmed now goes into the next report.", 409)
    good, _ = _payable(db, month, {r["id"] for r in reviews(db)})
    db.add(R(month=month, closed_by=actor, closed_at=now_iso(), amount_cents=s["amountCents"], monthly_cap=s["monthlyCap"],
             recipients=s["recipients"], sent={}, last_error="", claimed_at=""))
    try:
        db.flush()   # the month is the key: a second close stops here
        ids = [m.id for m in good]
        M = models.ReviewBonusMention
        if ids:
            (db.query(M).filter(M.id.in_(ids), M.report_month == "", M.status == "confirmed")
             .update({M.report_month: month}, synchronize_session=False))
        (db.query(models.NexusNotification).filter(models.NexusNotification.type == "review_bonus_confirm",
                                                  models.NexusNotification.ref_id == month)
         .update({models.NexusNotification.actioned: True}, synchronize_session=False))
        db.commit()
    except IntegrityError:
        db.rollback()
        raise BonusError("This month was just closed by someone else.", 409)
    return _report_dict(db.get(R, month))


# ── Email ─────────────────────────────────────────────────────────────────────

def render_email(result: dict, month: str, people_totals: list, fname: str, show_money: bool) -> tuple:
    esc = _html.escape
    draft = " (Draft)" if "Draft" in result["title"] else ""
    n = len(result["rows"])
    cell = "padding:8px 12px 8px 0;border-bottom:1px solid #e5e7eb;font-size:14px"
    rows = "".join(
        f"<tr><td style=\"{cell}\">{esc(t['name'])}</td><td style=\"{cell}\">{t['mentions']}</td>"
        + (f"<td style=\"{cell}\">{esc(export.text_of(t['cents'], 'money'))}</td>" if show_money else "") + "</tr>"
        for t in people_totals)
    head = "<tr>" + "".join(f"<th align=\"left\" style=\"padding:0 12px 6px 0;font-size:12px;color:#6b7280;font-weight:600\">{h}</th>"
                            for h in ["Team Member", "Mentions"] + (["Bonus"] if show_money else [])) + "</tr>"
    table = f"<table style=\"border-collapse:collapse;margin:0 0 16px\">{head}{rows}</table>" if rows else ""
    said = f"{n} confirmed mention{'s' if n != 1 else ''} in 5-star reviews." if n else "No confirmed mentions in 5-star reviews."
    html = (f"<div style=\"font-family:Inter,Segoe UI,Arial,sans-serif;color:#1f2328;max-width:720px\">"
            f"<h2 style=\"font-size:20px;margin:0 0 4px\">Review Bonus - {month_label(month)}{draft}</h2>"
            f"<p style=\"margin:0 0 4px;font-size:14px\">{said}</p>"
            f"<p style=\"margin:0 0 16px;font-size:13px;color:#6b7280\">{esc(export.facilities_line(result))}</p>{table}"
            f"<p style=\"font-size:13px;margin:0\">The reviews are in the attached file: {esc(fname)}</p></div>")
    return f"Review Bonus: {month_label(month)}{draft}", html


def _mail(db: Session, month: str, email: str, locations: list) -> None:
    import graph_mail
    result = build_result(db, month, locations)
    data, media, fname = export.render(result, "xlsx")
    if len(data) > MAX_ATTACH_BYTES:
        raise graph_mail.GraphMailError("The file is more than email takes")
    per: dict = {}
    for r in result["rows"]:
        t = per.setdefault(r["employee"], {"name": r["employee"], "mentions": 0, "cents": 0})
        t["mentions"] += 1
        t["cents"] += r["bonus"]
    subject, html = render_email(result, month, sorted(per.values(), key=lambda t: (-t["mentions"], t["name"].lower())),
                                 fname, any(c["key"] == "bonus" for c in result["columns"]))
    graph_mail.send_mail(from_email=graph_mail.DEFAULT_FROM_EMAIL, to=[email], cc=None, subject=subject, html=html,
                         attachments=[(fname, media.split(";")[0], data)])


def send_me(db: Session, month: str, email: str) -> None:
    import graph_mail
    check_month(month)
    try:
        _mail(db, month, email, [])
    except graph_mail.GraphMailError as e:
        raise BonusError(f"The email did not go: {str(e)[:200]}", 502)


def _age(stamp: str) -> float:
    try:
        return (datetime.now(timezone.utc) - datetime.fromisoformat(stamp.replace("Z", "+00:00"))).total_seconds()
    except (ValueError, AttributeError, TypeError):
        return 1e9


def send_report(db: Session, month: str) -> dict:
    """Email a closed month to everyone it has not reached yet, one email
    each. A failure keeps who was reached, so a retry never mails them twice."""
    R = models.ReviewBonusReport
    row = db.get(R, month)
    if not row:
        raise BonusError("Close the month first.", 409)
    if row.claimed_at and _age(row.claimed_at) < CLAIM_SEC:
        raise BonusError("This report is being sent right now.", 409)
    before = row.claimed_at or ""
    n = db.query(R).filter(R.month == month, R.claimed_at == before).update({R.claimed_at: now_iso()}, synchronize_session=False)
    db.commit()
    if n != 1:
        raise BonusError("This report is being sent right now.", 409)
    db.refresh(row)
    errors = []
    for r in row.recipients or []:
        if r["email"] in (row.sent or {}):
            continue
        try:
            _mail(db, month, r["email"], r.get("locations") or [])
            row.sent = {**(row.sent or {}), r["email"]: now_iso()}
        except Exception as e:  # noqa: BLE001 - one bad mailbox must not stop the others
            errors.append(f"{r['email']}: {str(e)[:150]}")
        db.commit()
    row.claimed_at, row.last_error, row.last_attempt_at = "", "; ".join(errors)[:800], now_iso()
    db.commit()
    return _report_dict(row)


# ── The monthly run ───────────────────────────────────────────────────────────

def _ask_to_confirm(db: Session, month: str, count: int) -> None:
    """One bell per month to each person who can confirm."""
    from auth import company_of
    N = models.NexusNotification
    if db.query(N).filter(N.type == "review_bonus_confirm", N.ref_id == month).first():
        return
    for email in gbp.marketing_responders(db):
        db.add(N(id=str(uuid.uuid4()), type="review_bonus_confirm", recipient=email,
                 title=f"Review Bonus for {month_label(month)} - Waiting on You",
                 body=f"{count} possible mention{'s' if count != 1 else ''} to confirm or reject before the report goes out.",
                 ref_id=month, item_name="Review Bonus", requested_by="",
                 action=json.dumps({"view": "marketing", "sub": "marketing-review-bonus"}),
                 actioned=False, read_by="", company=company_of(email, db), created_at=now_iso()))
    db.commit()


def scan_once(now: datetime | None = None) -> str:
    """Close and email last month when it is due. Returns what happened."""
    if job_switch.off("review_bonus"):   # Workflows > Automations switch
        return "off"
    import graph_mail
    from database import SessionLocal
    if not graph_mail.graph_configured() or not graph_mail.DEFAULT_FROM_EMAIL:
        return "no mail"
    now = now or local_now()
    db = SessionLocal()
    try:
        s = get_settings(db)
        month = previous_month(now.date())
        if not s["emailOn"] or not s["startMonth"] or month < s["startMonth"]:
            return "off"
        if (now.day, now.hour) < (s["sendDay"], s["sendHour"]):
            return "early"
        row = db.get(models.ReviewBonusReport, month)
        if row is None:
            conn = gbp.get_connection(db)
            if local_day(getattr(conn, "last_sync_at", "") or "") < now.strftime("%Y-%m-01"):
                return "waiting for Google"
            undecided = month_view(db, month)["undecided"]
            if undecided:
                _ask_to_confirm(db, month, undecided)
                return "waiting on people"
            close(db, month, "system")
            row = db.get(models.ReviewBonusReport, month)
        if all(r["email"] in (row.sent or {}) for r in row.recipients or []):
            return "sent"
        if row.last_error and _age(row.last_attempt_at) < RETRY_AFTER_SEC:
            return "retry later"
        send_report(db, month)
        return "sent"
    except BonusError as e:
        db.rollback()
        return str(e)
    finally:
        db.close()


async def review_bonus_loop():
    await asyncio.sleep(300)
    while True:
        try:
            await asyncio.to_thread(scan_once)
        except Exception as e:  # noqa: BLE001
            print(f"[review-bonus] loop error: {type(e).__name__}")
        await asyncio.sleep(SCAN_EVERY_SEC)
