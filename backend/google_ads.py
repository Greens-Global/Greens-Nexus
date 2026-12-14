"""Google Ads in Nexus (Marketing, plan Phase 3). Read-only.

What it does: mirror spend, clicks, impressions and conversions per campaign
per day (and per bought keyword per day) from every Google Ads account the
connection can see, so Marketing > Google Ads shows the real figures and
budget pacing compares real spend with the budgets saved here. Nexus never
creates, edits or pauses a campaign - those buttons open Google Ads.

How it hangs together:
  - ONE Google account (with access to the Ads manager account) is connected
    once by an administrator - the same OAuth client as Business Profile,
    its own callback and its own MarketingIntegrationToken row ("google_ads").
  - Every sync re-discovers the accounts (a newly linked one just appears):
    the manager accounts the Google account reaches, then the accounts under
    them, plus any it reaches directly.
  - Daily rows: a new account backfills FIRST_DAYS, after that each sync
    re-reads the last REFRESH_DAYS - conversions are credited days or weeks
    after the click, so recent days keep changing. The window is replaced as
    a whole: a day Google no longer reports must not linger.
  - Campaigns are mapped to a facility by hand (Google has no idea what our
    facilities are); an unmapped campaign counts as "Unassigned".

google_ads_client.py does the HTTP; this module owns the database.
"""
from __future__ import annotations

import asyncio
import json
import threading
import time
import uuid
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

from sqlalchemy import func
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

import gbp_client
import google_ads_client as gac
import models
import secret_box
from gbp_client import GbpError
from routers.task_util import now_iso
import job_switch

CONN_ID = "google_ads"
STATE_TTL = 10 * 60
SYNC_EVERY_SEC = 2 * 3600   # budget pacing wants today's spend reasonably fresh
SYNC_MIN_GAP_SEC = 60
FIRST_DAYS = 425            # a new account: about 14 months, so a year-on-year month compares
REFRESH_DAYS = 90           # daily campaign rows: Google credits a conversion up to 90 days after the click
KEYWORD_REFRESH_DAYS = 30   # keyword rows: a long list per day, so a shorter window
UNASSIGNED = "Unassigned"
MAX_BUDGET = 10_000_000
PLATFORM = {
    "SEARCH": "Google Search", "DISPLAY": "Google Display", "VIDEO": "YouTube Ads",
    "PERFORMANCE_MAX": "Performance Max", "LOCAL": "Google Local", "SMART": "Smart Campaign",
    "SHOPPING": "Google Shopping", "DEMAND_GEN": "Demand Gen", "DISCOVERY": "Demand Gen",
    "MULTI_CHANNEL": "App Campaign", "LOCAL_SERVICES": "Local Services",
}

_sync_lock = threading.Lock()
_last_try = 0.0   # monotonic time this process last started a sync, failed ones too
BUDGET_WARN_PCT = 90


# ── OAuth state (sealed and expiring, as gbp.issue_state; tagged "ads") ───────

def issue_state(email: str) -> str:
    return secret_box.encrypt(json.dumps({"p": "ads", "e": (email or "").lower(), "x": int(time.time()) + STATE_TTL}))


def consume_state(state: str) -> str:
    try:
        d = json.loads(secret_box.decrypt(state or ""))
    except (ValueError, TypeError):
        return ""
    if d.get("p") != "ads":
        return ""
    return d.get("e", "") if int(d.get("x") or 0) >= time.time() else ""


# ── The connection ────────────────────────────────────────────────────────────

def get_connection(db: Session):
    return db.get(models.MarketingIntegrationToken, CONN_ID)


def _token(db: Session) -> tuple:
    conn = get_connection(db)
    if not conn or not conn.refresh_token_enc:
        raise GbpError("No Google Ads account is connected yet.", 409)
    try:
        refresh = secret_box.decrypt(conn.refresh_token_enc)
    except ValueError:
        raise GbpError("The stored Google Ads connection cannot be read - reconnect it.", 409)
    try:
        return conn, gbp_client.access_token(refresh)
    except GbpError as e:
        if e.status == 401:
            conn.last_error = str(e)[:500]
            db.commit()
        raise


def _active_accounts(db: Session) -> list:
    return db.query(models.MarketingAdsAccount).filter(models.MarketingAdsAccount.active.is_(True)).all()


def _currencies(db: Session) -> set:
    """The currency codes of the accounts the figures add up. More than one
    means the totals mix currencies - never converted, so never labeled."""
    return {a.currency for a in _active_accounts(db) if a.currency}


def status(db: Session) -> dict:
    conn = get_connection(db)
    connected = bool(conn and conn.refresh_token_enc)
    accounts = _active_accounts(db) if connected else []
    ids = [a.id for a in accounts]
    camps = (db.query(models.MarketingAdsCampaign).filter(models.MarketingAdsCampaign.customer_id.in_(ids),
                                                          models.MarketingAdsCampaign.status != "REMOVED").all()
             if ids else [])
    return {
        "configured": not gac.not_configured_reason(),
        "notConfiguredReason": gac.not_configured_reason(),
        "redirectUri": gac.redirect_uri(),
        "connected": connected,
        "accountEmail": conn.account_email if connected else "",
        "accountLabel": conn.account_label if connected else "",
        "connectedBy": conn.connected_by if connected else "",
        "connectedAt": conn.connected_at if connected else "",
        "lastSyncAt": conn.last_sync_at if connected else "",
        "lastError": conn.last_error if connected else "",
        "needsReconnect": bool(connected and gbp_client.needs_reconnect(conn.last_error)),
        "accounts": [{"id": a.id, "name": a.name, "currency": a.currency} for a in accounts],
        "campaignCount": len(camps),
        "unmappedCount": sum(1 for c in camps if not c.facility_name),
    }


def connect(db: Session, code: str, admin_email: str) -> dict:
    """Finish the OAuth flow, keep the refresh token, then sync once (which
    also finds the Ads accounts)."""
    tok = gbp_client.exchange_code(code, gac.redirect_uri())
    refresh = tok.get("refresh_token") or ""
    if not refresh:
        raise GbpError("Google did not grant offline access. Remove Nexus from the Google account's "
                       "third-party access and connect again.", 400)
    gbp_client.require_scope(tok, gac.SCOPES)
    access = tok.get("access_token") or gbp_client.access_token(refresh)
    email = gbp_client.account_email(access)
    conn = get_connection(db) or models.MarketingIntegrationToken(id=CONN_ID)
    old = conn.refresh_token_enc
    conn.account_email, conn.account_name, conn.account_label = email, "", ""
    conn.refresh_token_enc, conn.scope = secret_box.encrypt(refresh), tok.get("scope") or ""
    conn.connected_by, conn.connected_at, conn.last_error = (admin_email or "").lower(), now_iso(), ""
    db.merge(conn)
    db.commit()
    if old:
        try:
            gbp_client.forget(secret_box.decrypt(old))
        except ValueError:
            pass
    return sync(db, force=True)


def disconnect(db: Session) -> None:
    """Forget the token; never revoke at Google. A revoke ends the whole grant
    of this Google account and Cloud project - Business Profile, Google Ads,
    dev and production at once. Ending it for good is done in the Google
    account's own third-party access. Synced figures, the
    facility mapping and the budgets stay."""
    conn = get_connection(db)
    if not conn:
        return
    try:
        gbp_client.forget(secret_box.decrypt(conn.refresh_token_enc or ""))
    except ValueError:
        pass
    conn.refresh_token_enc, conn.last_error = "", ""
    db.commit()


# ── Sync ──────────────────────────────────────────────────────────────────────

def _discover(token: str) -> tuple:
    """(label, {customer id: {name, currency, manager_id}}): every
    non-manager account reachable, through a manager account where there is
    one. GOOGLE_ADS_LOGIN_CUSTOMER_ID pins the manager when set."""
    override = gac.login_customer_override()
    managers, direct, errors = [], [], []
    if override:
        managers = [(override, "")]
    else:
        for cid in gac.accessible_customers(token):
            try:
                info = gac.customer_info(token, cid)
            except GbpError as e:
                errors.append(e)    # e.g. a cancelled account - the others still count
                continue
            name = info.get("descriptiveName") or ""
            if info.get("manager"):
                managers.append((cid, name))
            else:
                direct.append((cid, name, info.get("currencyCode") or ""))
    found = {}
    for mid, _ in managers:
        for c in gac.client_accounts(token, mid):
            cid = gac.clean_id(c.get("id"))
            if cid and not c.get("manager") and (c.get("status") or "ENABLED") == "ENABLED":
                found.setdefault(cid, {"name": c.get("descriptiveName") or "", "currency": c.get("currencyCode") or "",
                                       "manager_id": mid})
    for cid, name, currency in direct:
        found.setdefault(cid, {"name": name, "currency": currency, "manager_id": ""})
    if not found:
        if errors:
            raise errors[0]
        raise GbpError("The connected Google account cannot see any Google Ads account. Give it access in the "
                       "manager account (Admin > Access and security), then sync again.", 400)
    label = (managers[0][1] if managers else "") or next(iter(found.values()))["name"]
    return label, found


def sync(db: Session, *, force: bool = False, wait: bool = True) -> dict:
    """Sync Now passes wait=False: a sync already running here answers 409 at
    once. A sync on another worker replacing the same window collides on the
    daily rows' keys - also a 409, never a 500."""
    from gbp import BUSY
    if not (_sync_lock.acquire(timeout=180) if wait else _sync_lock.acquire(blocking=False)):
        raise GbpError(BUSY, 409)
    try:
        return _sync(db, force)
    except IntegrityError:
        db.rollback()
        raise GbpError("Another Google Ads sync was running at the same time - try again in a minute.", 409)
    finally:
        _sync_lock.release()


def _sync(db: Session, force: bool) -> dict:
    from gbp import FAILED_RECENTLY, _recent
    global _last_try
    db.expire_all()
    conn = get_connection(db)
    # A minute between unforced syncs, failed ones too (gbp._sync).
    tried = time.monotonic() - _last_try < SYNC_MIN_GAP_SEC
    if not force and conn and tried and conn.last_error:
        raise GbpError(FAILED_RECENTLY, 409)
    if not force and conn and (tried or (not conn.last_error and _recent(conn.last_sync_at, SYNC_MIN_GAP_SEC))):
        return {"skipped": True, "accounts": len(_active_accounts(db))}
    _last_try = time.monotonic()
    try:
        conn, token = _token(db)
        label, found = _discover(token)
    except GbpError as e:
        db.rollback()
        conn = get_connection(db)
        if conn:
            conn.last_error = str(e)[:500]
            db.commit()
        raise
    for a in db.query(models.MarketingAdsAccount).all():
        a.active = a.id in found
    for cid, info in found.items():
        row = db.get(models.MarketingAdsAccount, cid) or models.MarketingAdsAccount(id=cid)
        row.name, row.currency, row.manager_id, row.active = info["name"], info["currency"], info["manager_id"], True
        db.merge(row)
    conn.account_label = label
    db.commit()

    errors, days = [], 0
    for cid, info in found.items():
        try:
            days += _sync_account(db, token, cid, info["manager_id"])
        except GbpError as e:
            db.rollback()
            errors.append(f"{info['name'] or cid}: {e}")
            if e.status == 401:
                break
    conn = get_connection(db)
    conn.last_sync_at = now_iso()
    conn.last_error = "; ".join(errors)[:500]
    db.commit()
    if errors and len(errors) == len(found):
        raise GbpError(errors[0], 409 if "Test access" in errors[0] else 502)
    _bell_budget(db)
    return {"accounts": len(found), "days": days, "errors": errors}


def _n(v) -> float:
    try:
        return float(v or 0)
    except (TypeError, ValueError):
        return 0.0


def _sync_account(db: Session, token: str, cid: str, manager: str) -> int:
    now = now_iso()
    returned = set()
    for r in gac.campaigns(token, cid, manager):
        c, b = r.get("campaign") or {}, r.get("campaignBudget") or {}
        key = f"{cid}|{c.get('id')}"
        returned.add(key)
        row = db.get(models.MarketingAdsCampaign, key) or models.MarketingAdsCampaign(
            id=key, customer_id=cid, campaign_id=str(c.get("id") or ""))
        row.name, row.status, row.serving = c.get("name") or "", c.get("status") or "", c.get("servingStatus") or ""
        row.channel, row.daily_budget = c.get("advertisingChannelType") or "", _n(b.get("amountMicros")) / 1e6
        row.synced_at = now
        db.merge(row)
    # Google lists every campaign but a removed one, so one it no longer
    # lists was removed. Kept (its spend is history), never Active again.
    for row in db.query(models.MarketingAdsCampaign).filter(models.MarketingAdsCampaign.customer_id == cid,
                                                           models.MarketingAdsCampaign.status != "REMOVED"):
        if row.id not in returned:
            row.status, row.synced_at = "REMOVED", now

    today = _today()
    has_data = db.query(models.MarketingAdsDaily.id).filter(models.MarketingAdsDaily.customer_id == cid).first()
    start = (today - timedelta(days=REFRESH_DAYS if has_data else FIRST_DAYS)).isoformat()
    kw_start = max(start, (today - timedelta(days=KEYWORD_REFRESH_DAYS)).isoformat()) if has_data else start
    end = today.isoformat()
    daily = gac.campaign_days(token, cid, start, end, manager)
    words = gac.keyword_days(token, cid, kw_start, end, manager)

    # Replace each window whole (see the module note).
    for model, since in ((models.MarketingAdsDaily, start), (models.MarketingAdsKeyword, kw_start)):
        db.query(model).filter(model.customer_id == cid, model.date >= since, model.date <= end) \
            .delete(synchronize_session=False)
    seen = set()
    for r in daily:
        camp, seg, m = str((r.get("campaign") or {}).get("id") or ""), r.get("segments") or {}, r.get("metrics") or {}
        key = f"{cid}|{camp}|{seg.get('date')}"
        if not camp or not seg.get("date") or key in seen:
            continue
        seen.add(key)
        db.add(models.MarketingAdsDaily(
            id=key, customer_id=cid, campaign_id=camp, date=seg["date"], impressions=int(_n(m.get("impressions"))),
            clicks=int(_n(m.get("clicks"))), conversions=_n(m.get("conversions")), cost=_n(m.get("costMicros")) / 1e6))
    kw: dict = {}
    for r in words:
        camp = str((r.get("campaign") or {}).get("id") or "")
        crit, seg, m = r.get("adGroupCriterion") or {}, r.get("segments") or {}, r.get("metrics") or {}
        key = f"{cid}|{camp}|{crit.get('criterionId')}|{seg.get('date')}"
        if not camp or not seg.get("date"):
            continue
        # The same keyword in two ad groups is two rows with one criterion id - add them up.
        row = kw.get(key) or models.MarketingAdsKeyword(
            id=key, customer_id=cid, campaign_id=camp, criterion_id=str(crit.get("criterionId") or ""),
            keyword=((crit.get("keyword") or {}).get("text") or "")[:300],
            match_type=(crit.get("keyword") or {}).get("matchType") or "", date=seg["date"],
            impressions=0, clicks=0, conversions=0.0, cost=0.0)
        row.impressions += int(_n(m.get("impressions")))
        row.clicks += int(_n(m.get("clicks")))
        row.conversions += _n(m.get("conversions"))
        row.cost += _n(m.get("costMicros")) / 1e6
        kw[key] = row
    db.add_all(kw.values())
    acct = db.get(models.MarketingAdsAccount, cid)
    if acct:
        acct.synced_at = now
    db.commit()
    return len(seen)


def sync_once() -> None:
    if job_switch.off("google_ads_sync"):   # Workflows > Automations switch
        return
    from database import SessionLocal
    db = SessionLocal()
    try:
        conn = get_connection(db)
        if conn and conn.refresh_token_enc:
            sync(db, force=True)
    except GbpError as e:
        print(f"[google-ads] sync failed: {e}")
    finally:
        db.close()


async def google_ads_sync_loop():
    """Started from main.py on the deployed API only; blocking work in a
    thread (CLAUDE.md)."""
    await asyncio.sleep(180)
    while True:
        try:
            await asyncio.to_thread(sync_once)
        except Exception as e:
            print(f"[google-ads] loop error: {e}")
        await asyncio.sleep(SYNC_EVERY_SEC)


# ── Monthly budget -> the main bell ─────────────────────────────────────────

def _money(v: float) -> str:
    return f"${round(v):,}"


BUDGET_OVER = "Google Ads Monthly Budget Exceeded"
BUDGET_NEAR = "Google Ads Budget Nearly Used"
BUDGET_UNDER = "Google Ads Spend Back Within Budget"


def _bell_budget(db: Session) -> None:
    """Every saved monthly budget added up against all of this month's spend,
    as Marketing's budget line reads them: at 90% one bell per Marketing
    responder for the month. Moving INTO over budget turns it into the
    over-budget bell - the same row, shown again on top and pushed; any
    other move (a budget raised, spend back under) only rewrites its words
    quietly. The row's id is fixed per person and month, so two workers
    syncing at once cannot ring twice. Best effort: a failure here never
    fails the sync."""
    try:
        budget = sum(get_budgets(db).values())
        if budget <= 0 or len(_currencies(db)) > 1:   # one budget cannot be held against mixed spend
            return
        today = _today()
        spend = float(db.query(func.sum(models.MarketingAdsDaily.cost))
                      .filter(models.MarketingAdsDaily.date >= today.replace(day=1).isoformat()).scalar() or 0)
        pct = spend / budget * 100
        if pct >= 100:
            title = BUDGET_OVER
            body = (f"Google Ads spend this month is {_money(spend)}, {round(pct - 100)}% over the "
                    f"{_money(budget)} budget.")
        else:
            title = BUDGET_NEAR if pct >= BUDGET_WARN_PCT else BUDGET_UNDER
            body = f"{round(pct)}% of this month's {_money(budget)} Google Ads budget is spent ({_money(spend)})."
        import push
        from auth import company_of
        from gbp import marketing_responders
        N, ref = models.NexusNotification, f"ads-budget:{today:%Y-%m}"
        rows = {n.recipient: n for n in db.query(N).filter(N.type == "ads_budget", N.ref_id == ref).with_for_update()}
        if title == BUDGET_UNDER:
            for n in rows.values():   # a bell already out stops claiming what is no longer true
                n.title, n.body = title, body
            db.commit()
            return
        action = json.dumps({"view": "marketing", "sub": "marketing-ads"})
        for email in marketing_responders(db):
            n = rows.get(email)
            if n is None:
                db.add(N(id=str(uuid.uuid5(uuid.NAMESPACE_URL, f"nexus:{ref}:{email}")), type="ads_budget",
                         recipient=email, title=title, body=body, ref_id=ref, item_name="Google Ads",
                         requested_by="", action=action, actioned=False, read_by="",
                         company=company_of(email, db), created_at=now_iso()))
            elif title == BUDGET_OVER and n.title != BUDGET_OVER:
                # Over budget: shown again, on top, and pushed - the after_insert
                # hook pushes new rows only, so this one is queued the same way.
                n.title, n.body, n.read_by, n.closed_by, n.actioned = title, body, "", "", False
                n.created_at = now_iso()
                push.queue_push(db, [email], title, body, push._url_for(n), push._tag_for(n))
            else:
                n.title, n.body = title, body   # the figures kept current, quietly
        db.commit()
    except Exception as e:   # noqa: BLE001 - the figures are already saved
        db.rollback()
        print(f"[google-ads] budget bell failed: {e}")


# ── Reading it back ───────────────────────────────────────────────────────────

def _campaign_meta(db: Session) -> dict:
    return {c.id: c for c in db.query(models.MarketingAdsCampaign).all()}


def _status_label(c) -> str:
    if c is None or c.status == "REMOVED" or c.serving == "ENDED":
        return "Completed"
    return "Paused" if c.status == "PAUSED" else "Active"


def _blank() -> dict:
    return {"impressions": 0, "clicks": 0, "conversions": 0.0, "spend": 0.0}


def _add(acc: dict, r) -> None:
    acc["impressions"] += r.impressions or 0
    acc["clicks"] += r.clicks or 0
    acc["conversions"] += r.conversions or 0
    acc["spend"] += r.cost or 0


# Google reports cost in micros. Rows keep that precision and only the
# screen rounds, as Google does (12/09/2026): a month of days each rounded to
# the cent summed to $2,266.74 where Google had more, so cost per conversion
# read $52.71 against Google's $52.72.
def _round(d: dict) -> dict:
    return {**d, "conversions": round(d["conversions"], 6), "spend": round(d["spend"], 6)}


def _dates(start: str, end: str) -> tuple:
    try:
        d0, d1 = date.fromisoformat(start), date.fromisoformat(end)
    except ValueError:
        raise GbpError("Pick a valid date range.", 422)
    if d1 < d0 or (d1 - d0).days > 731:
        raise GbpError("Pick a range of up to two years.", 422)
    return d0, d1


def report(db: Session, start: str, end: str, facility: str = "", places=None) -> dict:
    """Everything Marketing > Google Ads shows for start..end, scoped to one
    facility when given, in the shapes the screen already uses:
      rows / prevRows   daily totals (prevRows = the same length just before)
      campaigns         per campaign over the range
      geoRows           per facility over the range (always every facility -
                        the screen filters it, and Compare reads it)
      keywordRows       bought keywords over the range
      monthSpend        this calendar month so far (budget pacing).
    `places` = what the caller may see and picked (marketing_reach; None =
    every place): nothing outside it is read, Compare's rows included."""
    d0, d1 = _dates(start, end)
    span = (d1 - d0).days + 1
    p0 = d0 - timedelta(days=span)
    meta = _campaign_meta(db)
    fac = {k: (c.facility_name or UNASSIGNED) for k, c in meta.items()}

    def seen(key: str) -> bool:
        return places is None or fac.get(key, UNASSIGNED) in places

    def in_scope(key: str) -> bool:
        return seen(key) and (not facility or fac.get(key, UNASSIGNED) == facility)

    today = _today()
    month0 = today.replace(day=1).isoformat()
    lo = min(p0.isoformat(), month0)
    by_day, by_camp, by_fac, month_spend = {}, {}, {}, 0.0
    for r in db.query(models.MarketingAdsDaily).filter(models.MarketingAdsDaily.date >= lo,
                                                       models.MarketingAdsDaily.date <= max(d1.isoformat(), today.isoformat())):
        key = f"{r.customer_id}|{r.campaign_id}"
        inside = d0.isoformat() <= r.date <= d1.isoformat()
        if inside and seen(key):
            _add(by_fac.setdefault(fac.get(key, UNASSIGNED), _blank()), r)
        if not in_scope(key):
            continue
        if r.date >= month0:
            month_spend += r.cost or 0
        if p0.isoformat() <= r.date <= d1.isoformat():
            _add(by_day.setdefault(r.date, _blank()), r)
        if inside:
            _add(by_camp.setdefault(key, _blank()), r)

    def rows(a: date, b: date) -> list:
        out, d = [], a
        while d <= b:
            out.append({"date": d.isoformat(), **_round(by_day.get(d.isoformat(), _blank()))})
            d += timedelta(days=1)
        return out

    campaigns = []
    for key in set(by_camp) | {k for k, c in meta.items() if c.status != "REMOVED" and in_scope(k)}:
        c = meta.get(key)
        st = _status_label(c)
        tot = by_camp.get(key, _blank())
        if st == "Completed" and not tot["impressions"] and not tot["spend"]:
            continue
        campaigns.append({
            "id": key, "name": (c.name if c else "") or f"Campaign {key.split('|')[-1]}",
            "platform": PLATFORM.get(c.channel if c else "", (c.channel if c else "").replace("_", " ").title() or "Google Ads"),
            "facility": fac.get(key, UNASSIGNED), "status": st,
            "dailyBudget": round(c.daily_budget or 0, 2) if c else 0, **_round(tot),
        })
    campaigns.sort(key=lambda x: -x["spend"])

    words: dict = {}
    kq = db.query(models.MarketingAdsKeyword).filter(models.MarketingAdsKeyword.date >= d0.isoformat(),
                                                     models.MarketingAdsKeyword.date <= d1.isoformat())
    for r in kq:
        if not in_scope(f"{r.customer_id}|{r.campaign_id}"):
            continue
        w = words.setdefault(r.keyword.lower(), {"keyword": r.keyword, **_blank()})
        _add(w, r)
    keywords = sorted((_round(w) for w in words.values()), key=lambda w: (-w["clicks"], -w["impressions"]))[:200]

    conn = get_connection(db)
    codes = _currencies(db)
    return {
        "rows": rows(d0, d1), "prevRows": rows(p0, d0 - timedelta(days=1)),
        "campaigns": campaigns,
        "geoRows": [{"location": k, **_round(v)} for k, v in sorted(by_fac.items())],
        "keywordRows": keywords,
        "monthSpend": round(month_spend, 2),
        "firstDate": db.query(func.min(models.MarketingAdsDaily.date)).scalar() or "",
        # One code only when every account shares it; mixed = the screen's
        # default formatting, and the flag says the totals are not one currency.
        "currency": next(iter(codes)) if len(codes) == 1 else "",
        "mixedCurrency": len(codes) > 1,
        "syncedAt": conn.last_sync_at if conn else "",
        "error": conn.last_error if conn else "",
    }


# ── Check Against Google (Neil, 12/04/2026: "if the data is not accurate, then
# it's just dangerous") ─────────────────────────────────────────────────────
# Asks Google, live, for its own totals over a range and lays them beside what
# Nexus has stored for the same days - per account and per campaign - plus
# what each account counts as a conversion. Reads only; changes nothing.

MEASURES = ("impressions", "clicks", "conversions", "spend")
WEBSITE_TYPES = {"WEBPAGE", "WEBPAGE_CODELESS", "GOOGLE_ANALYTICS_4_CUSTOM", "GOOGLE_ANALYTICS_4_PURCHASE",
                 "UNIVERSAL_ANALYTICS_GOAL", "UNIVERSAL_ANALYTICS_TRANSACTION", "WEBSITE_CALL", "CLICK_TO_CALL"}
TYPE_WORDS = {
    "WEBPAGE": "Website (Google tag)", "WEBPAGE_CODELESS": "Website (Google tag, no code)",
    "GOOGLE_ANALYTICS_4_CUSTOM": "Website (Google Analytics 4)", "GOOGLE_ANALYTICS_4_PURCHASE": "Website purchase (Google Analytics 4)",
    "UNIVERSAL_ANALYTICS_GOAL": "Website (old Universal Analytics)", "UNIVERSAL_ANALYTICS_TRANSACTION": "Website (old Universal Analytics)",
    "AD_CALL": "Call from an ad", "WEBSITE_CALL": "Call from the website", "CLICK_TO_CALL": "Click to call",
    "GOOGLE_HOSTED": "Google Business Profile action", "STORE_VISITS": "Store visits", "UPLOAD_CLICKS": "Imported", "UPLOAD_CALLS": "Imported calls",
}


def _differs(measure: str, a: float, b: float) -> bool:
    return abs(a - b) >= (0.01 if measure in ("conversions", "spend") else 1)


def _compare(google: dict, nexus: dict) -> list:
    return [{"measure": m, "google": round(google[m], 2), "nexus": round(nexus[m], 2),
             "difference": round(nexus[m] - google[m], 2), "matches": not _differs(m, google[m], nexus[m])} for m in MEASURES]


def check(db: Session, start: str, end: str, places=None) -> dict:
    """Google's own totals beside Nexus's - only over the campaigns in
    `places` (None = every campaign, the account totals)."""
    d0, d1 = _dates(start, end)
    start, end = d0.isoformat(), d1.isoformat()
    conn, token = _token(db)
    meta = _campaign_meta(db)

    def seen(cust: str, cid: str) -> bool:
        if places is None:
            return True
        c = meta.get(f"{cust}|{cid}")
        return ((c.facility_name if c else "") or UNASSIGNED) in places

    stored: dict = {}
    for r in db.query(models.MarketingAdsDaily).filter(models.MarketingAdsDaily.date >= start, models.MarketingAdsDaily.date <= end):
        if not seen(r.customer_id, r.campaign_id):
            continue
        acc = stored.setdefault(r.customer_id, {})
        _add(acc.setdefault(r.campaign_id, _blank()), r)

    accounts, all_match = [], True
    active = _active_accounts(db)
    for a in sorted(active, key=lambda x: x.name.lower()):
        live: dict = {}
        names: dict = {}
        for r in gac.campaign_totals(token, a.id, start, end, a.manager_id):
            c, m = r.get("campaign") or {}, r.get("metrics") or {}
            cid = str(c.get("id") or "")
            if not cid or not seen(a.id, cid):
                continue
            names[cid] = c.get("name") or ""
            t = live.setdefault(cid, _blank())
            t["impressions"] += int(_n(m.get("impressions")))
            t["clicks"] += int(_n(m.get("clicks")))
            t["conversions"] += _n(m.get("conversions"))
            t["spend"] += _n(m.get("costMicros")) / 1e6
        mine = stored.get(a.id, {})
        g_tot, n_tot = _blank(), _blank()
        campaigns = []
        for cid in sorted(set(live) | set(mine)):
            g, n = live.get(cid, _blank()), mine.get(cid, _blank())
            for k in MEASURES:
                g_tot[k] += g[k]
                n_tot[k] += n[k]
            rows = _compare(g, n)
            if not all(x["matches"] for x in rows):
                c = meta.get(f"{a.id}|{cid}")
                campaigns.append({"id": cid, "name": names.get(cid) or (c.name if c else "") or f"Campaign {cid}",
                                  "rows": [x for x in rows if not x["matches"]]})
        totals = _compare(g_tot, n_tot)
        matches = all(x["matches"] for x in totals) and not campaigns
        all_match = all_match and matches

        acts = {}
        for r in gac.conversion_actions(token, a.id, a.manager_id):
            x = r.get("conversionAction") or {}
            acts[str(x.get("id") or "")] = {
                "name": x.get("name") or "", "type": x.get("type") or "",
                "typeLabel": TYPE_WORDS.get(x.get("type") or "", (x.get("type") or "Other").replace("_", " ").title()),
                "website": (x.get("type") or "") in WEBSITE_TYPES, "status": (x.get("status") or "").title(),
                "primary": bool(x.get("primaryForGoal")), "conversions": 0.0, "allConversions": 0.0}
        for r in gac.conversions_by_action(token, a.id, start, end, a.manager_id):
            seg, m = r.get("segments") or {}, r.get("metrics") or {}
            aid = str(seg.get("conversionAction") or "").rsplit("/", 1)[-1]
            x = acts.setdefault(aid, {"name": seg.get("conversionActionName") or "Removed action", "type": "", "typeLabel": "Removed",
                                      "website": False, "status": "Removed", "primary": False, "conversions": 0.0, "allConversions": 0.0})
            x["conversions"] += _n(m.get("conversions"))
            x["allConversions"] += _n(m.get("allConversions"))
        actions = sorted(({**x, "conversions": round(x["conversions"], 2), "allConversions": round(x["allConversions"], 2)}
                          for x in acts.values()), key=lambda x: (-x["conversions"], -x["allConversions"], x["name"].lower()))
        accounts.append({"id": a.id, "name": a.name or a.id, "currency": a.currency, "matches": matches,
                         "totals": totals, "campaigns": campaigns, "actions": actions,
                         "websiteTracked": any(x["website"] and x["status"] == "Enabled" for x in actions)})

    # Days Nexus still counts from an account the connection no longer reads.
    known = {a.id for a in active}
    leftover = []
    for cid, camps in stored.items():
        if cid in known:
            continue
        t = _blank()
        for v in camps.values():
            for k in MEASURES:
                t[k] += v[k]
        acct = db.get(models.MarketingAdsAccount, cid)
        leftover.append({"id": cid, "name": (acct.name if acct else "") or cid, **_round(t)})
    return {"start": start, "end": end, "checkedAt": now_iso(), "syncedAt": conn.last_sync_at or "",
            "matches": all_match and not leftover, "accounts": accounts, "notRead": leftover}


def summary(db: Session, places=None) -> dict:
    """Real spend for Marketing's screens and the Findings on Insights: this
    month so far, all of last month, and the campaigns this month. (The
    budget alert is the server's own main-bell row - _bell_budget.)"""
    conn = get_connection(db)
    if not (conn and conn.refresh_token_enc):
        return {"connected": False}
    today = _today()
    month0 = today.replace(day=1)
    prev0 = (month0 - timedelta(days=1)).replace(day=1)
    meta = _campaign_meta(db)
    month, prev, camps = 0.0, 0.0, {}
    for r in db.query(models.MarketingAdsDaily).filter(models.MarketingAdsDaily.date >= prev0.isoformat()):
        c = meta.get(f"{r.customer_id}|{r.campaign_id}")
        if places is not None and ((c.facility_name if c else "") or UNASSIGNED) not in places:
            continue
        if r.date >= month0.isoformat():
            month += r.cost or 0
            _add(camps.setdefault(f"{r.customer_id}|{r.campaign_id}", _blank()), r)
        else:
            prev += r.cost or 0
    campaigns = []
    for key, tot in camps.items():
        c = meta.get(key)
        campaigns.append({"name": (c.name if c else "") or f"Campaign {key.split('|')[-1]}",
                          "facility": (c.facility_name if c else "") or UNASSIGNED, "platform": "Google Ads",
                          "spend": round(tot["spend"], 2), "conversions": round(tot["conversions"], 2),
                          "status": _status_label(c)})
    return {"connected": True, "monthSpend": round(month, 2), "prevMonthSpend": round(prev, 2),
            "campaigns": sorted(campaigns, key=lambda x: -x["spend"]), "syncedAt": conn.last_sync_at}


def campaigns_for_mapping(db: Session, places=None) -> list:
    """Every live campaign with its facility, for the mapping screen (only
    those in `places`, None = every one)."""
    ids = [a.id for a in _active_accounts(db)]
    if not ids:
        return []
    names = {a.id: a.name for a in _active_accounts(db)}
    rows = (db.query(models.MarketingAdsCampaign)
            .filter(models.MarketingAdsCampaign.customer_id.in_(ids), models.MarketingAdsCampaign.status != "REMOVED")
            .order_by(models.MarketingAdsCampaign.name).all())
    return [{"id": c.id, "customerId": c.customer_id, "campaignId": c.campaign_id, "account": names.get(c.customer_id, ""),
             "name": c.name, "status": _status_label(c), "platform": PLATFORM.get(c.channel, c.channel.title()),
             "facility": c.facility_name, "mappedBy": c.mapped_by, "mappedAt": c.mapped_at} for c in rows
            if places is None or (c.facility_name or UNASSIGNED) in places]


def map_campaigns(db: Session, changes: list, actor: str, places=None) -> list:
    """[{id, facility}] - '' clears a mapping. Both the campaign's place and
    the new one must be in `places` (None = every place)."""
    if not isinstance(changes, list) or len(changes) > 1000:
        raise GbpError("Nothing to save.", 422)
    for ch in changes:
        c = db.get(models.MarketingAdsCampaign, str((ch or {}).get("id") or ""))
        if c is None:
            raise GbpError("One of those campaigns is no longer in Google Ads - reload and try again.", 404)
        fac = str(ch.get("facility") or "").strip()[:100]
        if fac == UNASSIGNED:
            fac = ""
        if places is not None and ((c.facility_name or UNASSIGNED) not in places or (fac or UNASSIGNED) not in places):
            raise GbpError("One of those campaigns or properties is not in your Marketing location groups.", 404)
        if fac != c.facility_name:
            c.facility_name, c.mapped_by, c.mapped_at = fac, (actor or "").lower(), now_iso()
    db.commit()
    return campaigns_for_mapping(db, places)


ADS_ZONE = "America/Los_Angeles"


def _today() -> date:
    """Today on the clock Google Ads files its days by (`segments.date` is
    the account's own zone - Pacific for Greens Storage, the company's clock).
    The server runs on UTC, where "this month" used to turn over at 4 PM on
    the month's last day in California (12/09/2026)."""
    return datetime.now(ZoneInfo(ADS_ZONE)).date()


def site_name(cubby_name: str) -> str:
    """A Cubby site's name as Marketing files it: "Greens Storage Murrieta"
    -> "Greens Murrieta" ('' for a blank name)."""
    short = " ".join((cubby_name or "").replace("Greens Storage", "").strip(" -,").split())
    if not short:
        return ""
    return short if short.lower().startswith("greens ") else f"Greens {short}"


def properties(db: Session) -> list:
    """The properties Marketing files figures under: every live Cubby site,
    "Greens Storage Murrieta" as "Greens Murrieta" (the names the mappings and
    budgets already use), then any other name still in use, so an old mapping
    or budget stays visible and can be moved. Empty until Cubby has synced."""
    sites = []
    for (name,) in db.query(models.CubbyFacility.name).filter(models.CubbyFacility.enabled.is_(True)):
        short = site_name(name)
        if short:
            sites.append(short)
    sites = sorted(set(sites))
    if not sites:
        return []
    used = {c.facility_name for c in db.query(models.MarketingAdsCampaign).filter(models.MarketingAdsCampaign.status != "REMOVED")}
    used |= {x.facility_name for x in db.query(models.MarketingGbpLocation).all()}
    used |= {b.facility_name for b in db.query(models.MarketingAdBudget).all() if b.monthly_budget}
    return sites + sorted(n for n in used if n and n not in sites)


def get_budgets(db: Session, places=None) -> dict:
    return {b.facility_name: b.monthly_budget or 0 for b in db.query(models.MarketingAdBudget).all()
            if places is None or b.facility_name in places}


def set_budgets(db: Session, budgets: dict, actor: str, places=None) -> dict:
    if not isinstance(budgets, dict) or not budgets or len(budgets) > 200:
        raise GbpError("Nothing to save.", 422)
    for name, amount in budgets.items():
        name = str(name or "").strip()[:100]
        try:
            value = float(amount)
        except (TypeError, ValueError):
            raise GbpError(f"The budget for {name or 'a facility'} is not a number.", 422)
        if not name or value < 0 or value > MAX_BUDGET or value != value:
            raise GbpError(f"Enter a budget between $0 and ${MAX_BUDGET:,} for {name or 'each facility'}.", 422)
        if places is not None and name not in places:
            raise GbpError(f"{name} is not in your Marketing location groups.", 404)
        row = db.get(models.MarketingAdBudget, name) or models.MarketingAdBudget(facility_name=name)
        row.monthly_budget, row.updated_by, row.updated_at = round(value, 2), (actor or "").lower(), now_iso()
        db.merge(row)
    db.commit()
    return get_budgets(db, places)
