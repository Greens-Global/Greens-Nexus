"""Markets & Rates (Neil, 12/21/2026: "real relevant financial metrics for real
estate developers and people that need to see how the overall stock market is
doing"). ONE read, GET /markets, for the Dashboard tile, Underwriting's Capital
tab and Accounting's Loans - every one of them reads it through
frontend/src/lib/marketRates.js.

Rates are public and free, and open to everyone signed in (Neil, 12/21/2026):
  Fed funds target and effective  New York Fed (EFFR)
  SOFR and its 30-day average     New York Fed
  Prime                           Fed funds top + 3.00% (accounting_loan_plans)
  2-, 5- and 10-Year Treasury     US Treasury daily par yield curve
  30-Year mortgage                Freddie Mac's weekly survey (PMMS)
Stock indexes come from Financial Modeling Prep, only when the server carries
NEXUS_FMP_API_KEY (an Azure setting); without it `markets.enabled` is false and
the tile shows rates alone.

It never fails (Neil, 12/21/2026: "bulletproof and doesn't fail ever"):
  - every source is read at once, each with a short timeout, in a thread;
  - a source that does not answer keeps its LAST GOOD value for a day (the
    answer says `stale`); only a source with nothing for a day is `missing`;
  - one read at a time per worker - a burst of requests waits for it;
  - a source that failed is not asked again for a few minutes;
  - every number is checked (a number, and a believable one) before it is used;
  - the route itself answers 200 whatever happens, at worst with no rows.
Kept in memory per worker, never stored.
"""
import asyncio
import csv
import io
import json
import math
import os
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime
from typing import Callable, Optional
from zoneinfo import ZoneInfo

import httpx
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

import models
from auth import get_current_user, require_module_grant
from database import SessionLocal
from routers.accounting_loan_plans import EFFR_URL, PRIME_SPREAD, TREASURY_URL

router = APIRouter(prefix="/markets", tags=["markets"])

SOFR2_URL = "https://markets.newyorkfed.org/api/rates/secured/sofr/last/2.json"
SOFRAI_URL = "https://markets.newyorkfed.org/api/rates/secured/sofrai/last/1.json"
PMMS_URL = "https://www.freddiemac.com/pmms/docs/PMMS_history.csv"
FMP_URL = "https://financialmodelingprep.com/stable/quote"
INDEXES = [("^GSPC", "S&P 500"), ("^DJI", "Dow Jones"), ("^IXIC", "Nasdaq"), ("^VIX", "VIX (Volatility)")]
TIMEOUT = httpx.Timeout(8.0, connect=4.0)
RATES_TTL = 30 * 60.0
RETRY_AFTER = 5 * 60.0          # a source that failed waits this long before it is asked again
STALE_OK = 24 * 3600.0
_EASTERN = ZoneInfo("America/New_York")
# What a loan coming due would be refinanced at on Accounting > Loans: the
# 10-Year + this spread (Neil, 12/21/2026). One value, Settings > Accounting.
REFI_KEY = "accounting.refi_spread_pct"
REFI_DEFAULT = 2.0


def _get(url: str, **params) -> httpx.Response:
    r = httpx.get(url, params=params or None, timeout=TIMEOUT, follow_redirects=True, headers={"User-Agent": "GreensNexus/1.0 (rates)"})
    r.raise_for_status()
    return r


def rate(v) -> float:
    """A believable percent rate, or ValueError (NaN, text, -12% or 400% never get through)."""
    x = float(v)
    if not math.isfinite(x) or not -5.0 <= x <= 40.0:
        raise ValueError(f"not a believable rate: {v!r}")
    return x


def _day(v) -> str:
    return date.fromisoformat(str(v)[:10]).isoformat()


# ── Parsers: one per source, each raises on anything it does not recognize ──

def parse_sofr(two: dict, avg: Optional[dict]) -> dict:
    refs = sorted(two.get("refRates") or [], key=lambda r: str(r.get("effectiveDate", "")), reverse=True)
    out = {"pct": rate(refs[0]["percentRate"]), "asOf": _day(refs[0]["effectiveDate"])}
    if len(refs) > 1:
        try:
            out["prev"] = rate(refs[1]["percentRate"])
        except (KeyError, TypeError, ValueError):
            pass
    try:
        out["avg30"] = round(rate(((avg or {}).get("refRates") or [{}])[0]["average30day"]), 4)
    except (KeyError, IndexError, TypeError, ValueError):
        pass
    return out


def parse_effr(data: dict) -> dict:
    r = (data.get("refRates") or [])[0]
    low, high = rate(r["targetRateFrom"]), rate(r["targetRateTo"])
    if low > high:
        raise ValueError("target range upside down")
    ff = {"low": low, "high": high, "asOf": _day(r["effectiveDate"])}
    try:
        ff["effective"] = rate(r["percentRate"])
    except (KeyError, TypeError, ValueError):
        pass
    return {"fedFunds": ff, "prime": {"pct": round(high + PRIME_SPREAD, 4), "asOf": ff["asOf"]}}


def parse_curve(text: str) -> dict:
    """The newest two days of the 2-, 5- and 10-Year from the Treasury's CSV."""
    rows = []
    for row in csv.DictReader(io.StringIO(text.lstrip("\ufeff"))):
        try:
            rows.append((datetime.strptime((row.get("Date") or "").strip(), "%m/%d/%Y").date(), row))
        except ValueError:
            continue
    rows.sort(key=lambda x: x[0], reverse=True)
    out = {}
    for key, col in (("t2", "2 Yr"), ("t5", "5 Yr"), ("t10", "10 Yr")):
        vals = []
        for d, r in rows:
            try:
                vals.append((d, rate((r.get(col) or "").strip())))
            except ValueError:
                continue
            if len(vals) == 2:
                break
        if vals:
            out[key] = {"pct": vals[0][1], "asOf": vals[0][0].isoformat(), **({"prev": vals[1][1]} if len(vals) > 1 else {})}
    return out


def parse_pmms(text: str) -> Optional[dict]:
    """Freddie Mac's newest two weeks of the 30-year rate."""
    rows = []
    for row in csv.DictReader(io.StringIO(text.lstrip("\ufeff"))):
        try:
            rows.append((datetime.strptime(row["date"].strip(), "%m/%d/%Y").date(), rate(row["pmms30"])))
        except (ValueError, KeyError, AttributeError, TypeError):
            continue
    rows.sort(reverse=True)
    if not rows:
        return None
    return {"pct": rows[0][1], "asOf": rows[0][0].isoformat(), **({"prev": rows[1][1]} if len(rows) > 1 else {})}


def _optional(fn: Callable):
    try:
        return fn()
    except Exception:  # noqa: BLE001 - the 30-day average is a nice-to-have line
        return None


def _treasury(today: Optional[date] = None) -> dict:
    year = (today or date.today()).year
    for y in (year, year - 1):          # early January has no rows yet
        got = parse_curve(_get(TREASURY_URL.format(year=y)).text)
        if got:
            return got
    raise ValueError("no yields")


# Each source: a name for the log and `missing`, the keys it fills, and how to read it.
SOURCES: list[tuple[str, tuple, Callable[[], dict]]] = [
    ("SOFR", ("sofr",), lambda: {"sofr": parse_sofr(_get(SOFR2_URL).json(), _optional(lambda: _get(SOFRAI_URL).json()))}),
    ("Fed Funds", ("fedFunds", "prime"), lambda: parse_effr(_get(EFFR_URL).json())),
    ("Treasury", ("t2", "t5", "t10"), _treasury),
    ("Mortgage", ("mortgage30",), lambda: {"mortgage30": parse_pmms(_get(PMMS_URL).text)}),
]


class _Keeper:
    """The last good value of each key, with when it was read, and when each
    source last failed. One per worker; touched only under its lock."""

    def __init__(self):
        self.good: dict[str, tuple[float, dict]] = {}
        self.failed_at: dict[str, float] = {}
        self.read_at = 0.0
        self.lock = asyncio.Lock()


_rates = _Keeper()
_quotes = _Keeper()


def _read_sources(sources, keeper: _Keeper, now: float) -> None:
    """Read every source that is due, at once; keep what answered (sync: run in a thread)."""
    due = [s for s in sources if now - keeper.failed_at.get(s[0], -1e9) >= RETRY_AFTER]
    if not due:
        return

    def one(src):
        name, _keys, load = src
        try:
            return name, load()
        except Exception as e:  # noqa: BLE001 - an outside source down reads the same whatever broke
            print(f"[markets] {name} not read: {e.__class__.__name__}")   # never the URL: a key may ride in it
            return name, None

    with ThreadPoolExecutor(max_workers=len(due)) as pool:
        for name, got in pool.map(one, due):
            got = {k: v for k, v in (got or {}).items() if v}
            if got:
                keeper.failed_at.pop(name, None)
                for k, v in got.items():
                    keeper.good[k] = (now, v)
            else:
                keeper.failed_at[name] = now


def _view(keeper: _Keeper, sources, now: float) -> tuple[dict, list, bool]:
    """What to show: every key read within a day; `missing` = sources with none; `stale` = any older than its TTL."""
    out, stale = {}, False
    for k, (at, v) in keeper.good.items():
        if now - at < STALE_OK:
            out[k] = v
            stale = stale or now - at > RATES_TTL * 2
    missing = [name for name, keys, _ in sources if not any(k in out for k in keys)]
    return out, missing, stale


async def current_rates() -> dict:
    now = time.monotonic()
    if now - _rates.read_at >= RATES_TTL:
        async with _rates.lock:
            if time.monotonic() - _rates.read_at >= RATES_TTL:     # someone else read while we waited
                await asyncio.to_thread(_read_sources, SOURCES, _rates, time.monotonic())
                _rates.read_at = time.monotonic()
    rates, missing, stale = _view(_rates, SOURCES, time.monotonic())
    return {"rates": rates, "missing": missing, "stale": stale}


def market_open(now: Optional[datetime] = None) -> bool:
    t = (now or datetime.now(_EASTERN)).astimezone(_EASTERN)
    return t.weekday() < 5 and (9, 30) <= (t.hour, t.minute) < (16, 0)


def parse_quote(symbol: str, name: str, data) -> Optional[dict]:
    q = data[0] if isinstance(data, list) and data else None
    if not isinstance(q, dict):
        return None             # an error answer ({"Error Message": ...}) or nothing
    price = float(q.get("price"))
    if not math.isfinite(price) or price <= 0:
        return None
    chg = q.get("changePercentage", q.get("changesPercentage"))
    try:
        chg = float(chg)
        chg = chg if math.isfinite(chg) else None
    except (TypeError, ValueError):
        chg = None
    at = q.get("timestamp")
    return {"symbol": symbol, "name": name, "price": price, "changePct": chg, "at": at if isinstance(at, (int, float)) else None}


def _quote_sources(key: str):
    # shortcut: one call per index (the starter plans refuse a batch) - 4 calls a refresh.
    return [(sym, (sym,), (lambda s=sym, n=nm: {s: parse_quote(s, n, _get(FMP_URL, symbol=s, apikey=key).json())})) for sym, nm in INDEXES]


async def current_quotes(key: str) -> dict:
    ttl = 300.0 if market_open() else 3600.0
    sources = _quote_sources(key)
    if time.monotonic() - _quotes.read_at >= ttl:
        async with _quotes.lock:
            if time.monotonic() - _quotes.read_at >= ttl:
                await asyncio.to_thread(_read_sources, sources, _quotes, time.monotonic())
                _quotes.read_at = time.monotonic()
    got, _missing, _stale = _view(_quotes, sources, time.monotonic())
    quotes = [got[s] for s, _ in INDEXES if s in got]
    return {"enabled": True, "quotes": quotes, "at": max((q["at"] or 0 for q in quotes), default=None) or None}


def refi_spread(db) -> float:
    row = db.get(models.NexusSetting, REFI_KEY)
    try:
        v = float(row.value) if row and row.value != "" else REFI_DEFAULT
        return v if math.isfinite(v) and 0 <= v <= 10 else REFI_DEFAULT
    except (TypeError, ValueError):
        return REFI_DEFAULT


def _read_spread() -> float:
    db = SessionLocal()
    try:
        return refi_spread(db)
    finally:
        db.close()


class SpreadBody(BaseModel):
    pct: float


@router.put("/refi-spread")
async def save_refi_spread(body: SpreadBody, user: dict = Depends(require_module_grant("accounting", "full"))):
    if not math.isfinite(body.pct) or not 0 <= body.pct <= 10:
        raise HTTPException(status_code=400, detail="The spread is between 0.00% and 10.00%.")
    pct = round(body.pct, 2)

    def _save():
        db = SessionLocal()
        try:
            row = db.get(models.NexusSetting, REFI_KEY)
            before = row.value if row else ""
            now = datetime.utcnow().isoformat() + "Z"
            if row is None:
                row = models.NexusSetting(key=REFI_KEY)
                db.add(row)
            row.value, row.updated_by, row.updated_at = str(pct), user.get("email") or "", now
            db.add(models.AuditLog(timestamp=now, user_email=user.get("email") or "", user_role=user.get("role", "") or "",
                                   action="refi_spread_changed", resource_type="nexus_setting", resource_id=REFI_KEY,
                                   details=json.dumps({"before": before, "after": pct})))
            db.commit()
        finally:
            db.close()
    await asyncio.to_thread(_save)
    return {"refiSpreadPct": pct}


@router.get("")
async def markets(user: dict = Depends(get_current_user)):
    """{asOf: {rates}, rates: {...}, missing: [...], stale, markets: {enabled, quotes, at}, refiSpreadPct}.
    Always a 200: each part that cannot be had is empty, never an error."""
    try:
        r = await current_rates()
    except Exception as e:  # noqa: BLE001
        print(f"[markets] rates: {e.__class__.__name__}")
        r = {"rates": {}, "missing": [s[0] for s in SOURCES], "stale": False}
    m = {"enabled": False, "quotes": [], "at": None}
    key = os.getenv("NEXUS_FMP_API_KEY", "").strip()
    if key:
        try:
            m = await current_quotes(key)
        except Exception as e:  # noqa: BLE001
            print(f"[markets] quotes: {e.__class__.__name__}")
            m = {"enabled": True, "quotes": [], "at": None}
    try:
        spread = await asyncio.to_thread(_read_spread)
    except Exception as e:  # noqa: BLE001 - the database out for a moment never blanks the rates
        print(f"[markets] spread: {e.__class__.__name__}")
        spread = REFI_DEFAULT
    dates = [v.get("asOf") for v in r["rates"].values() if isinstance(v, dict) and v.get("asOf")]
    return {"asOf": {"rates": max(dates) if dates else ""}, "rates": r["rates"], "missing": r["missing"],
            "stale": r["stale"], "markets": m, "refiSpreadPct": spread}
