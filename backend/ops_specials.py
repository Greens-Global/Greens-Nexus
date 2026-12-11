"""Operations: a competitor's special, read from its words, and the price it
really makes.

StorTrack hands each competitor price a line of text - "50% Off Three
Months", "First Month Free & 40% Off", "4 mos, 1/2 Off | 2nd Full Month Free"
- and almost never a promo price (11/2026: 0 to 60 of ~650 listings a day).
This module turns the line into terms by RULES (no AI) and works out the
price after the special, averaged over a stay, so two competitors can be
compared like for like.

What is read, and what is deliberately NOT guessed:
  - a percent, "free" (100%) or "half" / "1/2" (50%), a dollar amount off,
    or a set price for one month ("$1 First Month!");
  - how long: "3 months", "two months", "4 mos", "first month", "2nd month";
  - a part with NO length ("40% Off", "50% Savings!", "$15 Off") is kept and
    shown, but never applied to the price: it is the web discount already
    inside the web price, and applying it again would understate the
    competitor. Checked on the feed of 11/15 - 11/28/2026: "50% Off" listings
    had a web price 49.9% of the in-store price, "25% Off" 75.0%, "40% Off"
    60.0%, "60% Savings!" 39.8% - while "50% Off Three Months" listings had
    web = in-store (that discount is on top). `net_effective` repeats the
    check per listing when it is given the in-store price (`in_web_price`):
    a part it confirms is listed under `inWebPrice`; one it cannot confirm
    stays under `notApplied` and the answer is not `clear`;
  - "|" separates specials a customer chooses between; the price uses the one
    that saves the most;
  - parts joined by "&" run together; in a month two of them cover, the
    bigger discount counts (never stacked).

NOT WIRED IN (Neil, 11/29/2026: build, do not activate until his written
permission). Nothing imports this module yet.

Pure functions; money is integer cents.
"""
from __future__ import annotations

import re

DEFAULT_STAY = 12          # months a price is averaged over, until our own length of stay is used
MAX_MONTHS = 24
WEB_PCT_TOLERANCE_BP = 200  # "50% Off" is in the web price when web / in-store is within 2 points of 50% (basis points)
WEB_AMOUNT_TOLERANCE = 100  # "$15 Off" is in the web price when in-store - web is within $1 of $15

_NUMBER_WORDS = {"one": 1, "two": 2, "three": 3, "four": 4, "five": 5, "six": 6, "seven": 7, "eight": 8,
                 "nine": 9, "ten": 10, "eleven": 11, "twelve": 12}
_ORDINALS = {"first": 1, "1st": 1, "second": 2, "2nd": 2, "third": 3, "3rd": 3, "fourth": 4, "4th": 4}

_NUMBER_WORD = re.compile(r"\b(" + "|".join(_NUMBER_WORDS) + r")\b")
_HALF = re.compile(r"(?<![\d/])1/2(?![\d/])|\bhalf\b")
_PERCENT = re.compile(r"(\d+(?:\.\d+)?)\s*%")
_DOLLARS_OFF = re.compile(r"\$\s*(\d+(?:\.\d+)?)\s*off\b")
_MONTH_COUNT = re.compile(r"(?<![\d$.])(\d{1,2})\s*(?:(?:full|first)\s+)?(?:months?|mos?)\b")
_FIXED_MONTH = re.compile(r"\$\s*(\d+(?:\.\d+)?)\s+(" + "|".join(_ORDINALS) + r")\s+(?:full\s+)?month")
_MONTH_ORDINAL = re.compile(r"\b(" + "|".join(_ORDINALS) + r")\b(?:\s+full)?\s+month")
_AUTOPAY = re.compile(r"auto\s*-?\s*pay|\bach\b")


def _normalize(text) -> str:
    s = " ".join(str(text or "").lower().replace("’", "'").split())
    s = _HALF.sub("50%", s)
    return _NUMBER_WORD.sub(lambda m: str(_NUMBER_WORDS[m.group(1)]), s)


def _part(text: str) -> dict | None:
    """One part of a special, or None when it names no discount."""
    pct = amount = fixed = None
    condition = "autopay" if _AUTOPAY.search(text) else ""
    m = _PERCENT.search(text)
    if m:
        pct = float(m.group(1))
    elif re.search(r"\bfree\b", text):
        pct = 100.0
    else:
        f = _FIXED_MONTH.search(text)
        if f:           # "$1 first month": that month costs the set price
            return {"pct": None, "amountCents": None, "fixedCents": int(round(float(f.group(1)) * 100)),
                    "months": 1, "start": _ORDINALS[f.group(2)], "condition": condition}
        d = _DOLLARS_OFF.search(text)
        if d:
            amount = int(round(float(d.group(1)) * 100))
    if pct is None and not amount:
        return None
    if pct is not None and not 0 < pct <= 100:
        return None
    months, start = None, 1
    n = _MONTH_COUNT.search(text)
    if n and 1 <= int(n.group(1)) <= MAX_MONTHS:
        months = int(n.group(1))
    else:
        o = _MONTH_ORDINAL.search(text)
        if o:
            months, start = 1, _ORDINALS[o.group(1)]
    return {"pct": pct, "amountCents": amount, "fixedCents": fixed, "months": months, "start": start,
            "condition": condition}


def parse(text) -> dict:
    """{"text", "alternatives", "parsed", "unread", "clear"}.

    alternatives  the specials a customer chooses between, each a list of
                  parts {"pct", "amountCents", "fixedCents", "months", "start",
                  "condition"}
    parsed        at least one part was read
    unread        how many "|" choices named no discount we could read
    clear         every "|" choice was read and every part says how long it
                  runs - only then is the price after the special certain"""
    raw = " ".join(str(text or "").split())
    alternatives, unread = [], 0
    for choice in re.split(r"\s*\|\s*", _normalize(raw)) if raw else []:
        parts = [p for p in (_part(c) for c in re.split(r"\s*(?:&|\+|\band\b)\s*", choice)) if p]
        if parts:
            alternatives.append(parts)
        else:
            unread += 1
    return {
        "text": raw, "alternatives": alternatives, "parsed": bool(alternatives), "unread": unread,
        "clear": bool(alternatives) and not unread and all(p["months"] for alt in alternatives for p in alt),
    }


def describe(part: dict) -> str:
    """One part in plain words: "50% off for 3 months", "Month 2 free"."""
    months, start = part.get("months"), part.get("start") or 1
    if part.get("pct") == 100 and months == 1:
        what = "First month free" if start == 1 else f"Month {start} free"
    elif part.get("fixedCents") is not None:
        what = f"${part['fixedCents'] / 100:z,.2f} for {'the first month' if start == 1 else f'month {start}'}"
    else:
        what = f"{part['pct']:g}% off" if part.get("pct") is not None else f"${part['amountCents'] / 100:z,.2f} off"
        if not months:
            what += ", length not stated"
        else:
            what += f" for {months} month{'' if months == 1 else 's'}"
            if start > 1:
                what += f" from month {start}"
    return what + (" with autopay" if part.get("condition") == "autopay" else "")


def _month_price(price: int, parts: list[dict], month: int) -> int:
    best = price
    for p in parts:
        if not p["months"] or not p["start"] <= month < p["start"] + p["months"]:
            continue
        if p.get("fixedCents") is not None:
            cut = p["fixedCents"]
        elif p["pct"] is not None:
            cut = int(price * (100 - p["pct"]) / 100 + 0.5)
        else:
            cut = max(price - p["amountCents"], 0)
        best = min(best, cut)
    return best


def in_web_price(part: dict, web_cents: int | None, regular_cents: int | None) -> bool | None:
    """Is this part (one with no length) already inside the web price? True /
    False from the two prices; None when they cannot say (a price missing, or
    the part has a length and is a move-in special, not a web discount)."""
    if part.get("months") or not web_cents or not regular_cents or int(regular_cents) <= 0:
        return None
    web, regular = int(web_cents), int(regular_cents)
    if part.get("pct") is not None:
        # Whole numbers only (basis points x cents): exactly 2 points off is inside, with no float to argue.
        return abs(web * 10000 - regular * (10000 - int(round(part["pct"] * 100)))) <= WEB_PCT_TOLERANCE_BP * regular
    if part.get("amountCents"):
        return abs((regular - web) - part["amountCents"]) <= WEB_AMOUNT_TOLERANCE
    return None


def net_effective(price_cents: int | None, special: dict | None, stay_months: int = DEFAULT_STAY,
                  regular_cents: int | None = None) -> dict:
    """The price after the special, averaged over `stay_months`. `price_cents`
    is the competitor's WEB price; pass its in-store price as `regular_cents`
    so parts with no length can be checked against the two.

    {"cents", "savedCents", "clear", "applied", "inWebPrice", "notApplied"}:
    the three lists are the parts in words. `clear` = every choice was read
    and no part is left under `notApplied`. With no price there is no answer
    (cents None); with no usable special the price comes back unchanged."""
    stay = max(1, int(stay_months or DEFAULT_STAY))
    special = special or {"alternatives": [], "unread": 0}
    if not price_cents or int(price_cents) <= 0:
        return {"cents": None, "savedCents": 0, "clear": False, "applied": [], "inWebPrice": [], "notApplied": []}
    price = int(price_cents)
    best_total, best_parts = price * stay, []
    for parts in special.get("alternatives") or []:
        total = sum(_month_price(price, parts, m) for m in range(1, stay + 1))
        if total < best_total:
            best_total, best_parts = total, parts
    inside, loose = [], []
    for parts in special.get("alternatives") or []:
        for p in parts:
            if not p["months"]:
                (inside if in_web_price(p, price, regular_cents) else loose).append(describe(p))
    return {
        "cents": int(best_total / stay + 0.5), "savedCents": price * stay - best_total,
        "clear": bool(special.get("alternatives")) and not special.get("unread") and not loose,
        "applied": [describe(p) for p in best_parts if p["months"]],
        "inWebPrice": inside, "notApplied": loose,
    }
