"""Google Business Profile in Nexus (Marketing, Neil call of 10/01).

"Google Business Profile management in Nexus, so Neil isn't a single point of
failure": edit the listing, see reviews split into replied and unreplied, and
reply / edit / delete replies - from Nexus, by whoever has the Marketing grant.

How it hangs together:
  - ONE dedicated Google account (an Owner / Manager on every location, e.g.
    nexus@kadakia.com - not Neil's own) is connected once by an admin. Google
    has no API key for Business Profile; OAuth with an offline refresh token is
    the only way in. The refresh token is encrypted (secret_box) and never
    leaves the server.
  - Who replies (Neil's question 12): Google shows EVERY reply publicly as
    "Response from the owner" under the business name, whichever manager
    account posted it - so one connection loses nothing. Which PERSON answered
    is recorded here instead (MarketingReview.replied_by + a MarketingReviewAction row per
    reply / edit / delete).
  - Locations and reviews are mirrored into marketing_gbp_locations / marketing_reviews by a
    sync (every 30 minutes on the deployed API, or Sync Now), so lists are
    fast and work while Google is slow. Writes go to Google first and are only
    recorded once Google accepts them.
  - A review replied to in Google directly still shows as replied, with no
    Nexus name on it.

gbp_client.py does the HTTP; this module owns the database.
"""
from __future__ import annotations

import asyncio
import json
import re
import threading
import time
import uuid
from datetime import date, datetime, timedelta, timezone
from sqlalchemy import func, or_
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

import gbp_client
import models
import secret_box
from gbp_client import GbpError
from routers.task_util import gen_id, now_iso
import job_switch

CONN_ID = "gbp"
STATE_TTL = 10 * 60
SYNC_EVERY_SEC = 30 * 60
STARS = {"ONE": 1, "TWO": 2, "THREE": 3, "FOUR": 4, "FIVE": 5}
REPLY_MAX = 4096          # Google's limit on a reply
SYNC_MIN_GAP_SEC = 60     # Sync Now right after a sync finished is a no-op
PERF_EVERY_SEC = 6 * 3600 # performance, keywords and photo counts change slowly
PERF_FIRST_DAYS = 540     # first fill: Google keeps about 18 months of daily figures
PERF_REFRESH_DAYS = 14    # later: Google reports days late, so re-read two weeks
KEYWORD_MONTHS = 6
LOW_STAR = 2              # a new review at or below this many stars rings the bell
LOW_STAR_FRESH_DAYS = 14  # ...if Google dates it recently (not an old one surfacing)
STALE_PHOTO_DAYS = 60
POST_MAX = 1500           # Google's limit on a post's text
PHOTO_MIN_BYTES, PHOTO_MAX_BYTES = 10 * 1024, 5 * 1024 * 1024
PHOTO_TYPES = ("image/jpeg", "image/png")
PHOTO_CATEGORIES = ("EXTERIOR", "INTERIOR", "AT_WORK", "TEAMS", "COMMON_AREA", "ADDITIONAL", "COVER", "LOGO")
CTA_TYPES = ("LEARN_MORE", "BOOK", "ORDER", "SHOP", "SIGN_UP", "CALL")
_SAFE_ID = re.compile(r"^[A-Za-z0-9_-]+$")

# One sync at a time in this process (the 30-minute loop and a Sync Now
# click). Other gunicorn workers are covered by SYNC_MIN_GAP_SEC and by the
# unique external_id - a collision there is reported, never half-written.
_sync_lock = threading.Lock()
_last_try = 0.0   # monotonic time this process last started a sync, failed ones too
BUSY = "A sync is already running - try again in a minute."
FAILED_RECENTLY = "The last sync failed - try again in a minute."


def review_link(place_id: str) -> str:
    """Google's own "write a review" link for a location - what goes on a QR
    code, an NFC tag or the thank-you email (Neil, item 14)."""
    return f"https://search.google.com/local/writereview?placeid={place_id}" if place_id else ""


# ── OAuth state (stateless: encrypted, expiring) ───────────────────────────────

def issue_state(email: str) -> str:
    """The OAuth `state`: who started the connection and until when, sealed
    with secret_box - the callback is a bare browser redirect with no bearer
    token, so this is both the CSRF check and the identity."""
    return secret_box.encrypt(json.dumps({"p": "gbp", "e": (email or "").lower(), "x": int(time.time()) + STATE_TTL}))


def consume_state(state: str) -> str:
    try:
        d = json.loads(secret_box.decrypt(state or ""))
    except (ValueError, TypeError):
        return ""
    if d.get("p") != "gbp":   # a Google Ads state is never a Business Profile one
        return ""
    return d.get("e", "") if int(d.get("x") or 0) >= time.time() else ""


# ── The connection ─────────────────────────────────────────────────────────────

def get_connection(db: Session):
    return db.get(models.MarketingIntegrationToken, CONN_ID)


def _refresh_token(conn) -> str:
    if not conn or not conn.refresh_token_enc:
        raise GbpError("No Google account is connected yet.", 409)
    try:
        return secret_box.decrypt(conn.refresh_token_enc)
    except ValueError:
        raise GbpError("The stored Google connection cannot be read - reconnect the Google account.", 409)


def _token(db: Session) -> tuple:
    conn = get_connection(db)
    try:
        return conn, gbp_client.access_token(_refresh_token(conn))
    except GbpError as e:
        # A dead grant is a state of the connection, not of one request -
        # record it so every screen asks for a reconnect.
        if conn and e.status == 401:
            conn.last_error = str(e)[:500]
            db.commit()
        raise


def status(db: Session) -> dict:
    conn = get_connection(db)
    connected = bool(conn and conn.refresh_token_enc)
    return {
        "configured": not gbp_client.not_configured_reason(),
        "notConfiguredReason": gbp_client.not_configured_reason(),
        "redirectUri": gbp_client.redirect_uri(),
        "connected": connected,
        "accountEmail": (conn.account_email if connected else ""),
        "accountLabel": (conn.account_label if connected else ""),
        "connectedBy": (conn.connected_by if connected else ""),
        "connectedAt": (conn.connected_at if connected else ""),
        "lastSyncAt": (conn.last_sync_at if connected else ""),
        "lastError": (conn.last_error if connected else ""),
        "needsReconnect": bool(connected and gbp_client.needs_reconnect(conn.last_error)),
        "perfSyncedAt": (conn.perf_synced_at if connected else ""),
        "perfError": (conn.perf_error if connected else ""),
        "locationCount": db.query(models.MarketingGbpLocation).count() if connected else 0,
    }


def connect(db: Session, code: str, admin_email: str) -> dict:
    """Finish the OAuth flow: keep the refresh token, note which Google account
    it is and which business account it manages the locations through, then
    pull the locations and reviews once."""
    tok = gbp_client.exchange_code(code)
    refresh = tok.get("refresh_token") or ""
    if not refresh:
        raise GbpError("Google did not grant offline access. Remove Nexus from the Google account's "
                       "third-party access and connect again.", 400)
    gbp_client.require_scope(tok, gbp_client.SCOPES)
    access = tok.get("access_token") or gbp_client.access_token(refresh)
    email = gbp_client.account_email(access)
    accounts = gbp_client.list_accounts(access)
    # A business group ("LOCATION_GROUP" / organization) over the personal
    # account when there are several - it is where shared locations live.
    accounts.sort(key=lambda a: 0 if (a.get("type") or "") != "PERSONAL" else 1)
    if not accounts:
        raise GbpError(f"{email} does not manage any Business Profile. Add it as a Manager on the "
                       "locations first, then connect again.", 400)
    conn = get_connection(db) or models.MarketingIntegrationToken(id=CONN_ID)
    old = conn.refresh_token_enc
    conn.account_email, conn.account_name = email, accounts[0].get("name") or ""
    conn.account_label = accounts[0].get("accountName") or ""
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
    account's own third-party access. The mirrored locations and
    reviews stay (they are a record), and so does the reply history."""
    conn = get_connection(db)
    if not conn:
        return
    try:
        gbp_client.forget(_refresh_token(conn))
    except GbpError:
        pass
    conn.refresh_token_enc, conn.last_error = "", ""
    db.commit()


# ── Sync ──────────────────────────────────────────────────────────────────────

def _address(loc: dict) -> str:
    a = loc.get("storefrontAddress") or {}
    parts = [*(a.get("addressLines") or []), a.get("locality") or "",
             " ".join(x for x in (a.get("administrativeArea"), a.get("postalCode")) if x)]
    return ", ".join(p for p in parts if p)


def place_names(db: Session) -> dict:
    """{location id: the name to show}. Its Nexus property, else Google's
    title - and where several share one (five listings are "Greens Storage"),
    the city is added, then the street when one city holds two."""
    def parts(loc):
        a = (loc.listing or {}).get("storefrontAddress") or {}
        return a.get("locality") or "", next(iter(a.get("addressLines") or []), "")

    locs = db.query(models.MarketingGbpLocation).all()
    names = {x.id: (x.facility_name or x.title or "") for x in locs}
    for extra in (0, 1):   # city, then street
        seen: dict = {}
        for n in names.values():
            seen[n.lower()] = seen.get(n.lower(), 0) + 1
        for x in locs:
            more = parts(x)[extra]
            if seen[names[x.id].lower()] > 1 and more:
                names[x.id] = f"{names[x.id]}{' - ' if extra == 0 else ', '}{more}"
    return names


def own_site(loc, sites: set) -> str:
    """The Cubby site an UNMAPPED listing's own Google name spells, else ''.
    "Greens Storage" in Valley Center -> "Greens Valley Center" when that is a
    live site (12/09/2026: picking Greens Valley Center found none of its
    reviews - only a listing mapped by hand counted under a property). Read
    each time, never stored: a mapping made in Business Profile wins."""
    a = (loc.listing or {}).get("storefrontAddress") or {}
    city = a.get("locality") or ""
    title = loc.title or ""
    for spelled in (title, f"{title} {city}" if city else ""):
        import google_ads
        name = google_ads.site_name(spelled) if spelled else ""
        if name and name in sites:
            return name
    return ""


def places(db: Session) -> dict:
    """{location id: the place it counts under} - its mapped property, else
    the Cubby site its own name spells (own_site), else the name it shows.
    The ONE answer the property filter, location groups, Insights and the
    review bells read (marketing_reach.place_of_location)."""
    import google_ads
    sites = set(google_ads.properties(db))
    shown = place_names(db)
    return {x.id: (x.facility_name or own_site(x, sites) or shown.get(x.id) or x.title or "")
            for x in db.query(models.MarketingGbpLocation).all()}


def _upsert_location(db: Session, account: str, loc: dict) -> models.MarketingGbpLocation:
    row = db.get(models.MarketingGbpLocation, loc["name"]) or models.MarketingGbpLocation(id=loc["name"])
    row.account_name, row.title, row.address = account, loc.get("title") or "", _address(loc)
    row.place_id = (loc.get("metadata") or {}).get("placeId") or ""
    row.phone = (loc.get("phoneNumbers") or {}).get("primaryPhone") or ""
    row.website, row.listing, row.synced_at = loc.get("websiteUri") or "", loc, now_iso()
    return db.merge(row)   # the session's own copy - later changes must land on it


def _upsert_review(db: Session, location_id: str, rv: dict, known: dict):
    """Returns the row when the review is new to Nexus, else None. `known` is
    the location's reviews by external id, loaded once; a new row joins it, so
    a review Google lists twice in one sync is updated, never inserted twice."""
    existing = known.get(rv["name"])
    row = existing or models.MarketingReview(id=gen_id(), external_id=rv["name"])
    known[rv["name"]] = row
    reviewer = rv.get("reviewer") or {}
    reply = rv.get("reviewReply") or {}
    row.location_id = location_id
    row.reviewer_name = reviewer.get("displayName") or ("Anonymous" if reviewer.get("isAnonymous") else "")
    row.reviewer_photo = reviewer.get("profilePhotoUrl") or ""
    row.rating = STARS.get(rv.get("starRating") or "", 0)
    row.text, row.reviewed_at, row.updated_at = rv.get("comment") or "", rv.get("createTime") or "", rv.get("updateTime") or ""
    new_reply, new_time = reply.get("comment") or "", reply.get("updateTime") or ""
    # Still the reply Nexus posted -> keep who posted it. Changed or removed in
    # Google itself -> nobody in Nexus can be named for it.
    if new_reply != (row.reply_text or "") or new_time != (row.reply_updated_at or ""):
        row.replied_by = row.replied_at = row.replied_via = ""
    row.reply_text, row.reply_updated_at, row.synced_at = new_reply, new_time, now_iso()
    db.add(row)
    return None if existing else row


def _all_locations(db: Session, conn, token: str) -> tuple:
    """([(account, location)], errors) across EVERY account the connected
    Google login can open - a location shared with it directly and one held by
    a business group sit under different accounts. Read on each sync, so new
    access shows up without reconnecting. A location already known keeps its
    account while that account still lists it: Google names a review under
    the account, so a switch would file every review a second time."""
    names = [a.get("name") or "" for a in gbp_client.list_accounts(token)]
    main = conn.account_name
    order = [main, *[n for n in names if n and n != main]]
    known = dict(db.query(models.MarketingGbpLocation.id, models.MarketingGbpLocation.account_name).all())
    found, errors = {}, []
    for account in order:
        try:
            locs = gbp_client.list_locations(token, account)
        except GbpError as e:
            if account == main or e.status not in (403, 404):
                raise
            errors.append(f"The locations of one Google account ({account}) could not be read: {e}")
            continue
        for loc in locs:
            if loc["name"] not in found or known.get(loc["name"]) == account:
                found[loc["name"]] = (account, loc)
    return list(found.values()), errors


def sync(db: Session, *, force: bool = False, wait: bool = True) -> dict:
    """Mirror every location and its reviews, one sync at a time. A sync
    asked for within a minute of the last one returns {"skipped": True}
    unless forced (connecting and the 30-minute loop force one). Errors are
    recorded on the connection (last_error) - the screens show them - and
    re-raised. Sync Now passes wait=False: a sync already running answers 409
    at once instead of holding the request for minutes."""
    if not (_sync_lock.acquire(timeout=120) if wait else _sync_lock.acquire(blocking=False)):
        raise GbpError(BUSY, 409)
    try:
        return _sync(db, force)
    finally:
        _sync_lock.release()


def _recent(iso: str, seconds: int = SYNC_MIN_GAP_SEC) -> bool:
    try:
        then = datetime.fromisoformat((iso or "").replace("Z", "+00:00"))
    except ValueError:
        return False
    if then.tzinfo is None:
        then = then.replace(tzinfo=timezone.utc)
    return (datetime.now(timezone.utc) - then).total_seconds() < seconds


def _sync(db: Session, force: bool) -> dict:
    global _last_try
    db.expire_all()   # a sync that waited on the lock must see the one before it
    conn = get_connection(db)
    # A minute between unforced syncs, failed ones too: clicking Sync Now
    # again while Google refuses must not spend quota each time - and must
    # not read as "up to date" either.
    tried = time.monotonic() - _last_try < SYNC_MIN_GAP_SEC
    if not force and conn and tried and conn.last_error:
        raise GbpError(FAILED_RECENTLY, 409)
    if not force and conn and (tried or (not conn.last_error and _recent(conn.last_sync_at))):
        return {"skipped": True, "locations": db.query(models.MarketingGbpLocation).count(),
                "reviews": db.query(models.MarketingReview).count()}
    _last_try = time.monotonic()
    try:
        conn, token = _token(db)
        locs, errors = _all_locations(db, conn, token)
        reviews, low = 0, []
        for account, loc in locs:
            # A location's first sync imports its whole history - none of
            # that is news, so only later syncs ring the bell.
            known = bool(getattr(db.get(models.MarketingGbpLocation, loc["name"]), "synced_at", ""))
            row = _upsert_location(db, account, loc)
            have = {r.external_id: r for r in
                    db.query(models.MarketingReview).filter(models.MarketingReview.location_id == row.id)}
            for rv in gbp_client.list_reviews(token, account, row.id):
                new = _upsert_review(db, row.id, rv, have)
                reviews += 1
                # Answered in Google before Nexus first saw it: nothing to ring for.
                if new is not None and known and not row.excluded and not new.reply_text and _is_fresh_low(new):
                    low.append((new, row.id))
            db.flush()
            stats = (db.query(func.count(models.MarketingReview.id), func.avg(models.MarketingReview.rating))
                     .filter(models.MarketingReview.location_id == row.id, models.MarketingReview.rating > 0,
                             models.MarketingReview.synced_at >= row.synced_at).one())
            row.review_count, row.avg_rating = int(stats[0] or 0), round(float(stats[1] or 0), 2)
        _settle_low_bells(db)   # answered in Google directly
        conn.last_sync_at, conn.last_error = now_iso(), "; ".join(errors)[:500]
        db.commit()
        names = place_names(db) if low else {}
        _notify_low_reviews(db, [(new, names.get(lid, "")) for new, lid in low])
        _sync_content(db, conn, token)
        return {"locations": len(locs), "reviews": reviews}
    except IntegrityError:
        # Another worker inserted the same new review a moment ago.
        db.rollback()
        raise GbpError("Another sync was running at the same time - try again in a minute.", 409)
    except GbpError as e:
        db.rollback()
        conn = get_connection(db)
        if conn:
            conn.last_error = str(e)[:500]
            db.commit()
        raise


def sync_once() -> None:
    if job_switch.off("gbp_sync"):   # Workflows > Automations switch
        return
    from database import SessionLocal
    db = SessionLocal()
    try:
        conn = get_connection(db)
        if conn and conn.refresh_token_enc:
            sync(db, force=True)
    except GbpError as e:
        print(f"[gbp] sync failed: {e}")
    finally:
        db.close()


async def gbp_sync_loop():
    """Started from main.py on the deployed API only. The sync is blocking
    HTTP + DB, so it runs in a thread (CLAUDE.md: never on the event loop)."""
    await asyncio.sleep(120)
    while True:
        try:
            await asyncio.to_thread(sync_once)
        except Exception as e:
            print(f"[gbp] loop error: {e}")
        await asyncio.sleep(SYNC_EVERY_SEC)


# ── Reviews ───────────────────────────────────────────────────────────────────

def _names(db: Session, emails: set) -> dict:
    emails = {e for e in emails if e}
    if not emails:
        return {}
    return {(e.work_email or "").lower(): f"{e.first_name or ''} {e.last_name or ''}".strip() or e.work_email
            for e in db.query(models.NexusEmployee).filter(func.lower(models.NexusEmployee.work_email).in_(emails))}


def review_dict(r: models.MarketingReview, loc_titles: dict, names: dict) -> dict:
    return {
        "id": r.id, "locationId": r.location_id, "location": loc_titles.get(r.location_id, ""),
        "reviewer": r.reviewer_name, "reviewerPhoto": r.reviewer_photo, "rating": r.rating,
        "comment": r.text, "createdAt": r.reviewed_at, "updatedAt": r.updated_at,
        "replied": bool(r.reply_text), "reply": r.reply_text, "replyUpdatedAt": r.reply_updated_at,
        # Who answered, from Nexus. Blank on a reply made in Google directly.
        "repliedBy": r.replied_by, "repliedByName": names.get(r.replied_by, r.replied_by),
        "repliedAt": r.replied_at, "repliedVia": r.replied_via or "",
    }


# The review list's orders (12/08/2026: "sort the reviews by amount of
# stars"). Every order ends newest first, so equal stars keep their dates.
REVIEW_SORTS = ("newest", "oldest", "highest", "lowest")


def list_reviews(db: Session, *, replied: str = "", location_id: str = "", search: str = "",
                 limit: int = 200, offset: int = 0, hide: list | None = None, only: list | None = None,
                 sort: str = "newest", rating: int = 0, since: str = "") -> dict:
    """`rating` 1-5 lists only reviews with that many stars; 0 = every
    rating. The Unreplied / Replied / All counts follow EVERY filter the
    list does - the stars and the search words (12/09/2026: "1 Star" and
    "ashley" listed nothing under tabs that said 23 / 14 / 37).
    Newest first unless `sort` says otherwise (REVIEW_SORTS; anything
    else reads as newest). The order is the server's, across every page -
    never a sort of the loaded page alone. replied = "yes" | "no" | "" (all) - the Replied /
    Unreplied split Neil asked for. `search` matches the review, the
    reviewer and the reply across EVERY review, not just a loaded page.
    `since` (a UTC stamp like Google's) keeps the reviews left from then on.
    An excluded location's reviews are listed only when it is asked for.
    `hide` = listings outside the caller's location groups (marketing_reach),
    `only` = the listings the filter bar picked (None = every one)."""
    skip = _excluded_ids(db) + list(hide or [])
    gone = _gone(db)
    base = _without(_without(db.query(models.MarketingReview), models.MarketingReview.location_id, skip),
                    models.MarketingReview.id, gone)
    if only is not None:
        base = base.filter(models.MarketingReview.location_id.in_(list(only)))
    q = (_without(db.query(models.MarketingReview).filter(models.MarketingReview.location_id == location_id),
                  models.MarketingReview.id, gone) if location_id else base)
    if rating in (1, 2, 3, 4, 5):
        base = base.filter(models.MarketingReview.rating == rating)
        q = q.filter(models.MarketingReview.rating == rating)
    if since:
        base = base.filter(models.MarketingReview.reviewed_at >= since)
        q = q.filter(models.MarketingReview.reviewed_at >= since)
    search = (search or "").strip()[:100]
    if search:
        like = "%" + search.lower().replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
        R = models.MarketingReview
        words = (func.lower(R.text).like(like, escape="\\") | func.lower(R.reviewer_name).like(like, escape="\\")
                 | func.lower(R.reply_text).like(like, escape="\\"))
        q = q.filter(words)
        base = base.filter(words)
    if replied == "yes":
        q = q.filter(models.MarketingReview.reply_text != "")
    elif replied == "no":
        q = q.filter((models.MarketingReview.reply_text == "") | (models.MarketingReview.reply_text.is_(None)))
    total = q.count()
    R = models.MarketingReview
    order = {
        "oldest": [R.reviewed_at.asc()],
        "highest": [R.rating.desc(), R.reviewed_at.desc()],
        "lowest": [R.rating.asc(), R.reviewed_at.desc()],
    }.get(sort, [R.reviewed_at.desc()])
    rows = q.order_by(*order, R.id).offset(max(0, offset)).limit(min(max(1, limit), 500)).all()
    titles = place_names(db)
    names = _names(db, {r.replied_by for r in rows})
    counts = {
        "all": base.count(),
        "unreplied": base.filter((models.MarketingReview.reply_text == "")
                                 | (models.MarketingReview.reply_text.is_(None))).count(),
    }
    counts["replied"] = counts["all"] - counts["unreplied"]
    return {"total": total, "counts": counts, "reviews": [review_dict(r, titles, names) for r in rows]}


def _log(db: Session, review_id: str, action: str, actor: str, text: str, ok: bool, error: str = "",
         via: str = "") -> None:
    db.add(models.MarketingReviewAction(id=gen_id(), review_id=review_id, action=action, actor_email=(actor or "").lower(),
                                  text=text, ok=ok, error=error[:500], at=now_iso(), via=via))


def read_again(db: Session, review_id: str):
    """One review as Google has it NOW, written over our copy (the sync's own
    _upsert_review) - for a reply prepared outside the screen, where what the
    person was shown may be half an hour old."""
    r = db.get(models.MarketingReview, review_id)
    if not r:
        raise GbpError("That review is no longer here - sync and try again.", 404)
    _, token = _token(db)
    try:
        rv = gbp_client.get_review(token, r.external_id)
    except GbpError as e:
        if e.status == 404:
            raise GbpError("Google no longer has that review.", 404)
        raise
    _upsert_review(db, r.location_id, {**rv, "name": r.external_id}, {r.external_id: r})
    if r.reply_text:
        _settle_low_bells(db, [r.id])
    db.commit()
    return r


def reply(db: Session, review_id: str, text: str, actor: str, via: str = "") -> dict:
    """Post the reply, or replace the existing one (Google keeps one reply
    per review). `via` = the assistant it was posted with, blank by hand.
    Recorded only once Google accepts it; a refusal is logged
    with Google's reason and re-raised."""
    text = (text or "").strip()
    if not text:
        raise GbpError("Write a reply first.", 422)
    if len(text) > REPLY_MAX:
        raise GbpError(f"Google allows up to {REPLY_MAX} characters in a reply.", 422)
    r = db.get(models.MarketingReview, review_id)
    if not r:
        raise GbpError("That review is no longer here - sync and try again.", 404)
    action = "edit" if r.reply_text else "reply"
    _, token = _token(db)
    try:
        out = gbp_client.put_reply(token, r.external_id, text)
    except GbpError as e:
        rv = _settle(token, r.external_id, e,
                     lambda rv: ((rv.get("reviewReply") or {}).get("comment") or "").strip() == text)
        if rv is None:
            _log(db, r.id, action, actor, text, False, str(e), via)
            db.commit()
            raise
        out = rv.get("reviewReply") or {}
    r.reply_text, r.reply_updated_at = out.get("comment") or text, out.get("updateTime") or now_iso()
    r.replied_by, r.replied_at, r.replied_via = (actor or "").lower(), now_iso(), via
    _log(db, r.id, action, actor, text, True, via=via)
    _settle_low_bells(db, [r.id])
    db.commit()
    return review_dict(r, place_names(db), _names(db, {r.replied_by}))


def _settle(token: str, review_name: str, err: GbpError, landed):
    """A write whose answer never arrived (timeout, dropped connection) may
    still have landed at Google. Read the review back: if `landed(review)`
    holds, the write succeeded and the review is returned; otherwise None
    (a real failure). Google's own refusals are never second-guessed."""
    if not err.transport:
        return None
    try:
        rv = gbp_client.get_review(token, review_name)
    except GbpError:
        return None
    return rv if landed(rv) else None


CREATED_SLACK_SEC = 120   # Google's clock against ours


def _since() -> str:
    """Now (less the slack) in Google's createTime form, taken before a create."""
    t = datetime.now(timezone.utc) - timedelta(seconds=CREATED_SLACK_SEC)
    return t.strftime("%Y-%m-%dT%H:%M:%SZ")


def _created(err: GbpError, listing, since: str, matches):
    """_settle for a create (a post, a photo): when the answer never arrived,
    list what the location has and return the newest item made since `since`
    that `matches` - the create landed. None = a real failure. Never retries
    the create itself (that is how a post goes up twice)."""
    if not err.transport:
        return None
    try:
        items = listing()
    except GbpError:
        return None
    hits = [x for x in items if (x.get("createTime") or "") >= since and matches(x)]
    return max(hits, key=lambda x: x.get("createTime") or "") if hits else None


def delete_reply(db: Session, review_id: str, actor: str) -> None:
    r = db.get(models.MarketingReview, review_id)
    if not r:
        raise GbpError("That review is no longer here - sync and try again.", 404)
    if not r.reply_text:
        return
    _, token = _token(db)
    old = r.reply_text
    try:
        gbp_client.delete_reply(token, r.external_id)
    except GbpError as e:
        if _settle(token, r.external_id, e, lambda rv: not (rv.get("reviewReply") or {}).get("comment")) is None:
            _log(db, r.id, "delete", actor, old, False, str(e))
            db.commit()
            raise
    r.reply_text = r.reply_updated_at = r.replied_by = r.replied_at = r.replied_via = ""
    _log(db, r.id, "delete", actor, old, True)
    db.commit()


def history(db: Session, review_id: str) -> list:
    rows = (db.query(models.MarketingReviewAction).filter(models.MarketingReviewAction.review_id == review_id)
            .order_by(models.MarketingReviewAction.at.desc()).all())
    names = _names(db, {a.actor_email for a in rows})
    return [{"action": a.action, "by": a.actor_email, "byName": names.get(a.actor_email, a.actor_email),
             "text": a.text, "via": a.via or "", "ok": bool(a.ok), "error": a.error, "at": a.at} for a in rows]


# ── Locations and the listing ────────────────────────────────────────────────

def location_dict(loc: models.MarketingGbpLocation, names: dict | None = None) -> dict:
    listing = loc.listing or {}
    return {
        "id": loc.id, "key": loc.id.split("/")[-1], "title": loc.title,
        "name": (names or {}).get(loc.id) or loc.facility_name or loc.title, "address": loc.address, "phone": loc.phone, "website": loc.website,
        "placeId": loc.place_id, "reviewLink": review_link(loc.place_id), "facility": loc.facility_name,
        "reviewCount": loc.review_count, "avgRating": loc.avg_rating, "syncedAt": loc.synced_at,
        "description": (listing.get("profile") or {}).get("description") or "",
        "regularHours": listing.get("regularHours") or {}, "specialHours": listing.get("specialHours") or {},
        # Google holds some edits for its own review before they go live.
        "pendingGoogleReview": bool((listing.get("metadata") or {}).get("hasPendingEdits")),
        "photoCount": loc.photo_count or 0, "lastPhotoAt": loc.last_photo_at or "",
        "excluded": bool(loc.excluded),
    }


def list_locations(db: Session, hide: list | None = None) -> list:
    names = place_names(db)
    where_is = places(db)
    hidden = set(hide or [])
    # `place`: the property it counts under (places) - New Google Post opens
    # on the listing of the property picked in the filter bar.
    rows = [{**location_dict(x, names), "place": where_is.get(x.id, "")}
            for x in db.query(models.MarketingGbpLocation).all() if x.id not in hidden]
    return sorted(rows, key=lambda x: x["name"].lower())


def map_facility(db: Session, location_id: str, facility: str) -> dict:
    loc = db.get(models.MarketingGbpLocation, location_id)
    if not loc:
        raise GbpError("That location is no longer here - sync and try again.", 404)
    loc.facility_name = (facility or "").strip()
    db.commit()
    return location_dict(loc, place_names(db))


def _excluded_ids(db: Session) -> list:
    return [i for (i,) in db.query(models.MarketingGbpLocation.id).filter(models.MarketingGbpLocation.excluded.is_(True))]


def _without(q, column, ids: list):
    return q.filter(column.notin_(ids)) if ids else q


def _gone(db: Session) -> list:
    """Reviews Google no longer returns (removed by Google or the reviewer):
    every sync re-reads a location's whole list and stamps each review it
    returns after stamping the location, so a review stamped before its
    location's last sync was not in it. Kept (its reply history stays), never
    counted - Reputation, its summary and Insights read without them, as
    Review Bonus already did (12/09/2026)."""
    R, L = models.MarketingReview, models.MarketingGbpLocation
    return [i for (i,) in db.query(R.id).join(L, L.id == R.location_id)
            .filter(L.synced_at != "", func.coalesce(R.synced_at, "") < L.synced_at)]


def set_excluded(db: Session, location_id: str, excluded: bool, actor: str) -> dict:
    """Leave a location out of Marketing's figures, or count it again. It
    still syncs and its own listing, reviews and figures stay readable - it
    only stops adding to the totals, the Findings and the bell. Kept in the
    location's history like a listing edit."""
    loc = db.get(models.MarketingGbpLocation, location_id)
    if not loc:
        raise GbpError("That location is no longer here - sync and try again.", 404)
    if bool(loc.excluded) != bool(excluded):
        loc.excluded = bool(excluded)
        _log_listing(db, location_id, actor, ["nexus:exclude" if excluded else "nexus:include"], {}, True)
        db.commit()
    return location_dict(loc, place_names(db))


def update_listing(db: Session, location_id: str, changes: dict, actor: str) -> dict:
    """Description, phone, website and hours - only what was sent changes
    (updateMask), so a field nobody touched is never overwritten. Google may
    publish it at once or hold it for review; the reply tells which."""
    loc = db.get(models.MarketingGbpLocation, location_id)
    if not loc:
        raise GbpError("That location is no longer here - sync and try again.", 404)
    patch, mask = {}, []
    if "description" in changes:
        desc = (changes.get("description") or "").strip()
        if len(desc) > 750:
            raise GbpError("Google allows up to 750 characters in the description.", 422)
        patch["profile"] = {"description": desc}
        mask.append("profile.description")
    if "phone" in changes:
        patch["phoneNumbers"] = {"primaryPhone": (changes.get("phone") or "").strip()}
        mask.append("phoneNumbers.primaryPhone")
    if "website" in changes:
        patch["websiteUri"] = (changes.get("website") or "").strip()
        mask.append("websiteUri")
    for key in ("regularHours", "specialHours"):
        if key in changes:
            patch[key] = changes.get(key) or {}
            mask.append(key)
    if not mask:
        raise GbpError("Nothing to change.", 422)
    _, token = _token(db)
    try:
        gbp_client.update_location(token, loc.id, patch, mask)
    except GbpError as e:
        _log_listing(db, loc.id, actor, mask, patch, False, str(e))
        db.commit()
        raise
    _log_listing(db, loc.id, actor, mask, patch, True)
    db.commit()
    # Read it back rather than trusting the patch: Google normalizes values
    # and reports whether the edit is waiting on its review. If the read-back
    # fails the edit still stands; the next sync brings the fresh copy.
    try:
        fresh = gbp_client.get_location(token, loc.id)
        _upsert_location(db, loc.account_name, fresh)
        db.commit()
    except GbpError as e:
        print(f"[gbp] listing {loc.id} read-back failed: {e}")
    return location_dict(db.get(models.MarketingGbpLocation, loc.id), place_names(db))


def _log_listing(db: Session, location_id: str, actor: str, mask: list, patch: dict, ok: bool, error: str = "") -> None:
    db.add(models.MarketingListingAction(id=gen_id(), location_id=location_id, actor_email=(actor or "").lower(),
                                         fields=",".join(mask), changes=patch, ok=ok, error=error[:500], at=now_iso()))


def listing_history(db: Session, location_id: str) -> list:
    """Every listing edit made from Nexus, newest first - who changed which
    fields, and whether Google accepted it (Google keeps no such record)."""
    rows = (db.query(models.MarketingListingAction).filter(models.MarketingListingAction.location_id == location_id)
            .order_by(models.MarketingListingAction.at.desc()).limit(200).all())
    names = _names(db, {a.actor_email for a in rows})
    return [{"fields": [f for f in (a.fields or "").split(",") if f], "changes": a.changes or {},
             "by": a.actor_email, "byName": names.get(a.actor_email, a.actor_email),
             "ok": bool(a.ok), "error": a.error, "at": a.at} for a in rows]


# ── New low-star reviews -> the bell ─────────────────────────────────────────

def _is_fresh_low(r: models.MarketingReview) -> bool:
    if not r.rating or r.rating > LOW_STAR:
        return False
    try:
        when = datetime.fromisoformat((r.reviewed_at or "").replace("Z", "+00:00"))
    except ValueError:
        return False
    return datetime.now(timezone.utc) - when < timedelta(days=LOW_STAR_FRESH_DAYS)


def marketing_responders(db: Session) -> list:
    """Everyone who can reply to a review: an Access Group grants them
    Marketing at editor level or above. Never a broadcast - nobody holding
    the grant means nobody is told."""
    from auth import _MODULE_LEVEL_RANK
    need = _MODULE_LEVEL_RANK["editor"]
    out = set()
    rows = (db.query(models.NexusGroup.allowed_modules, models.NexusGroupMember.email)
            .join(models.NexusGroupMember, models.NexusGroupMember.group_id == models.NexusGroup.id).all())
    for modules, email in rows:
        for part in (modules or "").split(","):
            mid, _, level = part.strip().partition(":")
            if mid == "marketing" and _MODULE_LEVEL_RANK.get(level, 1) >= need and email:
                out.add(email.lower())
    return sorted(out)


def _notify_low_reviews(db: Session, low: list) -> None:
    """One bell per new low-star review per responder, opening Marketing >
    Reputation. Best effort: a failure here never fails the sync."""
    if not low:
        return
    try:
        from auth import company_of
        import marketing_reach
        people = marketing_responders(db)
        companies = {email: company_of(email, db) for email in people}
        where_is = places(db)
        here = {loc.id: marketing_reach.place_of_location(loc, where_is) for loc in db.query(models.MarketingGbpLocation).all()}
        action = json.dumps({"view": "marketing", "sub": "marketing-reputation"})
        for r, where in low:
            snippet = (r.text or "").strip()
            snippet = (snippet[:140] + "...") if len(snippet) > 140 else snippet
            body = f'{r.reviewer_name or "A customer"}: "{snippet}"' if snippet else f"{r.reviewer_name or 'A customer'} left a rating with no text."
            for email in marketing_reach.people_reaching(db, people, here.get(r.location_id, where)):
                db.add(models.NexusNotification(
                    id=str(uuid.uuid4()), type="gbp_low_review", recipient=email,
                    title=f"{r.rating}-star Google Review for {where} - Awaiting a Reply",
                    body=body, ref_id=r.id, item_name=where, requested_by="", action=action,
                    actioned=False, read_by="", company=companies[email], created_at=now_iso()))
        db.commit()
    except Exception as e:   # noqa: BLE001 - the reviews are already saved
        db.rollback()
        print(f"[gbp] low-star notification failed: {e}")


def _settle_low_bells(db: Session, review_ids: list | None = None) -> None:
    """A low-star bell is done once its review has a reply - posted from Nexus
    (`review_ids`) or found by a sync (None: every open bell whose review is
    now replied). Actioned and read, so it leaves the unread count (the bell
    files it under Updates, where `actioned` alone changes no count). The
    caller commits."""
    N, R = models.NexusNotification, models.MarketingReview
    q = db.query(N).filter(N.type == "gbp_low_review", N.actioned == False)  # noqa: E712
    if review_ids is not None:
        q = q.filter(N.ref_id.in_(review_ids))
    bells = q.all()
    if review_ids is None and bells:
        replied = {i for (i,) in db.query(R.id).filter(R.id.in_({b.ref_id for b in bells}), R.reply_text != "")}
        bells = [b for b in bells if b.ref_id in replied]
    for b in bells:
        b.actioned = True
        b.read_by = ",".join(sorted(({x for x in (b.read_by or "").split(",")} | {b.recipient or ""}) - {""}))


# ── Performance, keywords and photo counts (every 6 hours) ───────────────────

_METRIC_FIELD = {
    "BUSINESS_IMPRESSIONS_DESKTOP_MAPS": "maps_views", "BUSINESS_IMPRESSIONS_MOBILE_MAPS": "maps_views",
    "BUSINESS_IMPRESSIONS_DESKTOP_SEARCH": "search_views", "BUSINESS_IMPRESSIONS_MOBILE_SEARCH": "search_views",
    "WEBSITE_CLICKS": "website_clicks", "CALL_CLICKS": "call_clicks",
    "BUSINESS_DIRECTION_REQUESTS": "direction_requests",
}
_DAILY_FIELDS = ("maps_views", "search_views", "website_clicks", "call_clicks", "direction_requests")


def _months_back(n: int) -> list:
    """The last n COMPLETE months, newest first, as (year, month)."""
    y, m = date.today().year, date.today().month
    out = []
    for _ in range(n):
        m -= 1
        if m == 0:
            y, m = y - 1, 12
        out.append((y, m))
    return out


def _sync_content(db: Session, conn, token: str) -> None:
    """The slower half of a sync, on its own 6-hour clock (retried every
    sync while it is failing). Kept apart from reviews: Performance is a
    separate Google API that can be refused on its own, and that must never
    stop reviews syncing - its error is recorded as perf_error instead."""
    if conn.perf_synced_at and not conn.perf_error and _recent(conn.perf_synced_at, PERF_EVERY_SEC):
        return
    try:
        today = date.today()
        for loc in db.query(models.MarketingGbpLocation).all():
            _sync_daily(db, token, loc, today)
            _sync_keywords(db, token, loc)
            _sync_photo_stats(db, token, loc.account_name or conn.account_name, loc)
            db.commit()
        conn.perf_synced_at, conn.perf_error = now_iso(), ""
        db.commit()
    except GbpError as e:
        db.rollback()
        conn = get_connection(db)
        if conn:
            conn.perf_error = str(e)[:500]
            db.commit()
        print(f"[gbp] performance sync failed: {e}")


def _sync_daily(db: Session, token: str, loc, today: date) -> None:
    has = db.query(models.MarketingGbpDaily.id).filter(models.MarketingGbpDaily.location_id == loc.id).first()
    start = today - timedelta(days=PERF_REFRESH_DAYS if has else PERF_FIRST_DAYS)
    series = gbp_client.daily_metrics(token, loc.id, start, today - timedelta(days=1))
    by_day: dict = {}
    for metric, points in series.items():
        field = _METRIC_FIELD.get(metric)
        if not field:
            continue
        for day, value in points:
            by_day.setdefault(day, dict.fromkeys(_DAILY_FIELDS, 0))[field] += value
    for day, vals in by_day.items():
        db.merge(models.MarketingGbpDaily(id=f"{loc.id}|{day}", location_id=loc.id, date=day, **vals))


def _sync_keywords(db: Session, token: str, loc) -> None:
    have = {m for (m,) in db.query(models.MarketingGbpKeyword.month)
            .filter(models.MarketingGbpKeyword.location_id == loc.id).distinct()}
    for i, (y, m) in enumerate(_months_back(KEYWORD_MONTHS)):
        month = f"{y:04d}-{m:02d}"
        if month in have and i > 0:      # older months never change; the newest may still fill in
            continue
        rows = gbp_client.search_keywords(token, loc.id, y, m)
        db.query(models.MarketingGbpKeyword).filter(models.MarketingGbpKeyword.location_id == loc.id,
                                                    models.MarketingGbpKeyword.month == month).delete()
        for kw, n, floor in rows:
            db.add(models.MarketingGbpKeyword(id=gen_id(), location_id=loc.id, month=month, keyword=kw[:300],
                                              impressions=n, below_threshold=floor))


def _sync_photo_stats(db: Session, token: str, account: str, loc) -> None:
    items = gbp_client.list_media(token, account, loc.id)
    loc.photo_count = len(items)
    loc.last_photo_at = max((m.get("createTime") or "" for m in items), default="")


def _reported_through(db: Session, end: date) -> date:
    """The newest day up to `end` Google has reported. Google publishes a few
    days late and returns the missing days as zeros, so a recent day with no
    figure at ANY location (excluded ones too - they prove Google reported
    the day) is not reported yet. Past the re-read window a zero is a zero."""
    if end < date.today() - timedelta(days=PERF_REFRESH_DAYS):
        return end
    D = models.MarketingGbpDaily
    newest = (db.query(func.max(D.date))
              .filter(D.date <= end.isoformat(), D.date >= (end - timedelta(days=PERF_REFRESH_DAYS)).isoformat(),
                      or_(*[getattr(D, f) > 0 for f in _DAILY_FIELDS])).scalar())
    return date.fromisoformat(newest) if newest else end


def performance(db: Session, location_id: str, start: str, end: str, hide: list | None = None,
                only: list | None = None) -> dict:
    """Daily figures for start..end (YYYY-MM-DD) and the same-length period
    just before it, summed across the locations that count unless one is
    given, plus the top search terms for the months the range touches. A
    range that ends on days Google has not reported yet slides back, whole,
    to the last reported day (`start` / `end` say which days it is)."""
    try:
        d0, d1 = date.fromisoformat(start), date.fromisoformat(end)
    except ValueError:
        raise GbpError("Pick a valid date range.", 422)
    if d1 < d0 or (d1 - d0).days > 731:
        raise GbpError("Pick a range of up to two years.", 422)
    span = (d1 - d0).days + 1
    d1 = _reported_through(db, d1)
    d0 = d1 - timedelta(days=span - 1)
    skip = _excluded_ids(db) + list(hide or [])
    p0, p1 = d0 - timedelta(days=span), d0 - timedelta(days=1)
    q = db.query(models.MarketingGbpDaily).filter(models.MarketingGbpDaily.date >= p0.isoformat(),
                                                  models.MarketingGbpDaily.date <= d1.isoformat())
    if location_id:
        q = q.filter(models.MarketingGbpDaily.location_id == location_id)
    else:
        q = _without(q, models.MarketingGbpDaily.location_id, skip)
        if only is not None:
            q = q.filter(models.MarketingGbpDaily.location_id.in_(list(only)))
    by_day: dict = {}
    for r in q.all():
        acc = by_day.setdefault(r.date, dict.fromkeys(_DAILY_FIELDS, 0))
        for f in _DAILY_FIELDS:
            acc[f] += getattr(r, f) or 0

    def rows(a: date, b: date) -> list:
        out, d = [], a
        while d <= b:
            v = by_day.get(d.isoformat(), dict.fromkeys(_DAILY_FIELDS, 0))
            out.append({"date": d.isoformat(), "mapsViews": v["maps_views"], "searchViews": v["search_views"],
                        "websiteClicks": v["website_clicks"], "callClicks": v["call_clicks"],
                        "directionRequests": v["direction_requests"]})
            d += timedelta(days=1)
        return out

    months = sorted({f"{d.year:04d}-{d.month:02d}" for d in (d0 + timedelta(days=i) for i in range(span))})
    kq = db.query(models.MarketingGbpKeyword).filter(models.MarketingGbpKeyword.month.in_(months))
    if location_id:
        kq = kq.filter(models.MarketingGbpKeyword.location_id == location_id)
    else:
        kq = _without(kq, models.MarketingGbpKeyword.location_id, skip)
        if only is not None:
            kq = kq.filter(models.MarketingGbpKeyword.location_id.in_(list(only)))
    words: dict = {}
    for k in kq.all():
        w = words.setdefault(k.keyword.lower(), {"keyword": k.keyword, "impressions": 0, "belowThreshold": False})
        w["impressions"] += k.impressions or 0
        w["belowThreshold"] = w["belowThreshold"] or bool(k.below_threshold)
    conn = get_connection(db)
    first = db.query(func.min(models.MarketingGbpDaily.date)).scalar() or ""
    return {
        "start": d0.isoformat(), "end": d1.isoformat(),
        "rows": rows(d0, d1), "prevRows": rows(p0, p1),
        "keywords": sorted(words.values(), key=lambda w: -w["impressions"])[:15],
        "keywordMonths": months, "firstDate": first,
        "syncedAt": conn.perf_synced_at if conn else "", "error": conn.perf_error if conn else "",
    }


# ── The summary Marketing's review lines and the Findings on Insights read ───

def summary(db: Session, hide: list | None = None) -> dict:
    """Real review figures for Marketing's review lines and the Findings
    rules on Insights, in the shape buildAccountWideInsightInput.js uses. A
    new low-star review is the server's own main-bell row
    (_notify_low_reviews), not something the screen works out."""
    conn = get_connection(db)
    if not (conn and conn.refresh_token_enc):
        return {"connected": False}
    now = datetime.now(timezone.utc)
    # This month on the company's clock (California), as a UTC stamp like
    # Google's: a review left on the evening of the 30th is last month's.
    from zoneinfo import ZoneInfo
    here = now.astimezone(ZoneInfo("America/Los_Angeles"))
    month_start = (here.replace(day=1, hour=0, minute=0, second=0, microsecond=0)
                   .astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"))
    overdue_before = (now - timedelta(hours=48)).isoformat()
    R, skip = models.MarketingReview, _excluded_ids(db) + list(hide or [])
    # Every review's stars and dates, but the words only of this month's.
    gone = _gone(db)
    rows = _without(_without(db.query(R.rating, R.reviewed_at, (func.coalesce(R.reply_text, "") != "").label("replied")),
                             R.location_id, skip), R.id, gone).all()

    def stats(rs):
        rated = [r for r in rs if r.rating]
        return {"rating": round(sum(r.rating for r in rated) / len(rated), 2) if rated else 0,
                "positivePct": round(100 * sum(1 for r in rated if r.rating >= 4) / len(rated), 1) if rated else 0,
                "count": len(rated)}

    # ISO-8601 UTC strings compare correctly as text.
    before = [r for r in rows if (r.reviewed_at or "") < month_start]
    cur, prev = stats(rows), stats(before)
    unreplied = [r for r in rows if not r.replied]
    this_month = _without(_without(db.query(R.rating, R.text).filter(R.reviewed_at >= month_start, R.text != ""),
                                   R.location_id, skip), R.id, gone).order_by(R.reviewed_at.desc()).all()
    stale = []
    if conn.perf_synced_at:
        cutoff = (now - timedelta(days=STALE_PHOTO_DAYS)).isoformat()
        names = place_names(db)
        stale = [names[loc.id] for loc in db.query(models.MarketingGbpLocation).all()
                 if not loc.excluded and loc.id not in skip and (loc.last_photo_at or "") < cutoff]
    return {
        "connected": True,
        "reviewCount": cur["count"],
        "unreplied": len(unreplied),
        "lowStarUnreplied": sum(1 for r in unreplied if r.rating and r.rating <= LOW_STAR),
        "overdueUnreplied": sum(1 for r in unreplied if (r.reviewed_at or "") < overdue_before),
        "rating": {"current": cur["rating"], "previous": prev["rating"] or cur["rating"]},
        "positivePct": {"current": cur["positivePct"], "previous": prev["positivePct"] or cur["positivePct"]},
        "recentPositiveTexts": [r.text for r in this_month if r.rating >= 4][:50],
        "recentNegativeTexts": [r.text for r in this_month if r.rating and r.rating <= 2][:50],
        "platformRatings": [{"platform": "Google", "rating": cur["rating"], "reviews": cur["count"]}],
        "stalePhotoLocations": stale,
    }


FEED_MAX = 20000   # every review the locations have, newest first; a backstop, not a page


def review_feed(db: Session, hide: list | None = None) -> dict:
    """Every synced review, compact, for the Marketing screens that chart
    reviews over time (Insights' rating, sentiment and trend). `facility` is
    the Nexus property the location is mapped to, else Google's title, so
    the property filter matches the same names as the rest of Marketing.
    `repliedAt` is when the reply was posted from Nexus, else the time
    Google gives the reply (moved by a later edit made in Google)."""
    conn = get_connection(db)
    if not (conn and conn.refresh_token_enc):
        return {"connected": False, "reviews": []}
    # The place each listing counts under - the property filter matches it.
    where_is = places(db)
    R = models.MarketingReview
    rows = (_without(_without(db.query(R.id, R.location_id, R.reviewer_name, R.rating, R.text, R.reviewed_at,
                                       R.reply_text, R.replied_at, R.reply_updated_at), R.location_id, _excluded_ids(db) + list(hide or [])),
                     R.id, _gone(db))
            .order_by(R.reviewed_at.desc()).limit(FEED_MAX).all())
    return {"connected": True, "reviews": [{
        "id": r.id, "facility": where_is.get(r.location_id, ""), "reviewer": r.reviewer_name or "",
        "rating": r.rating or 0, "text": r.text or "", "createdAt": r.reviewed_at or "",
        "replied": bool(r.reply_text),
        "repliedAt": (r.replied_at or r.reply_updated_at or "") if r.reply_text else "",
    } for r in rows]}


# ── Posts ─────────────────────────────────────────────────────────────────────

def _location(db: Session, location_id: str):
    loc = db.get(models.MarketingGbpLocation, location_id)
    if not loc:
        raise GbpError("That location is no longer here - sync and try again.", 404)
    return loc


def _child(loc, kind: str, child_id: str) -> str:
    if not _SAFE_ID.match(child_id or ""):
        raise GbpError("Not found.", 404)
    return f"{loc.account_name}/{loc.id}/{kind}/{child_id}"


def post_dict(p: dict) -> dict:
    cta = p.get("callToAction") or {}
    media = p.get("media") or []
    return {
        "id": (p.get("name") or "").split("/")[-1], "summary": p.get("summary") or "",
        "topicType": p.get("topicType") or "STANDARD", "state": p.get("state") or "",
        "ctaType": cta.get("actionType") or "", "ctaUrl": cta.get("url") or "",
        "imageUrl": (media[0].get("googleUrl") or media[0].get("sourceUrl") or "") if media else "",
        "createdAt": p.get("createTime") or "", "updatedAt": p.get("updateTime") or "",
        "searchUrl": p.get("searchUrl") or "", "eventTitle": (p.get("event") or {}).get("title") or "",
    }


def list_posts(db: Session, location_id: str) -> list:
    loc = _location(db, location_id)
    _, token = _token(db)
    posts = gbp_client.list_posts(token, loc.account_name, loc.id)
    return sorted((post_dict(p) for p in posts), key=lambda x: x["createdAt"], reverse=True)


def _post_body(body: dict) -> tuple:
    summary_ = (body.get("summary") or "").strip()
    if not summary_:
        raise GbpError("Write the post first.", 422)
    if len(summary_) > POST_MAX:
        raise GbpError(f"Google allows up to {POST_MAX} characters in a post.", 422)
    out, mask = {"summary": summary_}, ["summary"]
    cta, url = (body.get("ctaType") or "").strip(), (body.get("ctaUrl") or "").strip()
    if cta:
        if cta not in CTA_TYPES:
            raise GbpError("Pick a button from the list.", 422)
        if cta != "CALL" and not url.startswith(("https://", "http://")):
            raise GbpError("The button needs a web address starting with https://.", 422)
        out["callToAction"] = {"actionType": cta, **({"url": url} if cta != "CALL" else {})}
    mask.append("callToAction")
    photo = (body.get("photoUrl") or "").strip()
    if photo:
        # A photo already on the location's Google profile - Google needs a
        # public address for a post's picture, and its own is one.
        if not re.match(r"^https://[a-z0-9.-]+\.(googleusercontent|ggpht)\.com/", photo):
            raise GbpError("Pick one of the location's Google photos for the post.", 422)
        out["media"] = [{"mediaFormat": "PHOTO", "sourceUrl": photo}]
    return out, mask


def create_post(db: Session, location_id: str, body: dict, actor: str) -> dict:
    loc = _location(db, location_id)
    payload, _ = _post_body(body)
    payload = {"languageCode": "en-US", "topicType": "STANDARD", **payload}
    _, token = _token(db)
    since = _since()
    try:
        out = gbp_client.create_post(token, loc.account_name, loc.id, payload)
    except GbpError as e:
        out = _created(e, lambda: gbp_client.list_posts(token, loc.account_name, loc.id), since,
                       lambda p: (p.get("summary") or "").strip() == payload["summary"])
        if out is None:
            _log_listing(db, loc.id, actor, ["post:create"], payload, False, str(e))
            db.commit()
            raise
    _log_listing(db, loc.id, actor, ["post:create"], payload, True)
    db.commit()
    return post_dict(out)


def update_post(db: Session, location_id: str, post_id: str, body: dict, actor: str) -> dict:
    loc = _location(db, location_id)
    name = _child(loc, "localPosts", post_id)
    payload, mask = _post_body(body)
    payload.pop("media", None)           # the picture is chosen when the post is made
    _, token = _token(db)
    try:
        out = gbp_client.update_post(token, name, payload, mask)
    except GbpError as e:
        _log_listing(db, loc.id, actor, ["post:edit"], payload, False, str(e))
        db.commit()
        raise
    _log_listing(db, loc.id, actor, ["post:edit"], payload, True)
    db.commit()
    return post_dict(out)


def delete_post(db: Session, location_id: str, post_id: str, actor: str) -> None:
    loc = _location(db, location_id)
    name = _child(loc, "localPosts", post_id)
    _, token = _token(db)
    try:
        gbp_client.delete_post(token, name)
    except GbpError as e:
        _log_listing(db, loc.id, actor, ["post:delete"], {"post": post_id}, False, str(e))
        db.commit()
        raise
    _log_listing(db, loc.id, actor, ["post:delete"], {"post": post_id}, True)
    db.commit()


# ── Photos ────────────────────────────────────────────────────────────────────

def photo_dict(m: dict) -> dict:
    return {
        "id": (m.get("name") or "").split("/")[-1], "url": m.get("googleUrl") or "",
        "thumbnailUrl": m.get("thumbnailUrl") or m.get("googleUrl") or "",
        "category": (m.get("locationAssociation") or {}).get("category") or "",
        "createdAt": m.get("createTime") or "", "views": int((m.get("insights") or {}).get("viewCount") or 0),
    }


def list_photos(db: Session, location_id: str) -> list:
    loc = _location(db, location_id)
    _, token = _token(db)
    items = gbp_client.list_media(token, loc.account_name, loc.id)
    photos = [photo_dict(m) for m in items if (m.get("mediaFormat") or "PHOTO") == "PHOTO"]
    loc.photo_count = len(items)
    loc.last_photo_at = max((m.get("createTime") or "" for m in items), default="")
    db.commit()
    return sorted(photos, key=lambda x: x["createdAt"], reverse=True)


def add_photo(db: Session, location_id: str, data: bytes, content_type: str, category: str, actor: str) -> dict:
    loc = _location(db, location_id)
    content_type = (content_type or "").split(";")[0].strip().lower()
    if content_type not in PHOTO_TYPES:
        raise GbpError("Google takes JPG or PNG photos.", 422)
    if not PHOTO_MIN_BYTES <= len(data or b"") <= PHOTO_MAX_BYTES:
        raise GbpError("Google takes photos between 10 KB and 5 MB.", 422)
    category = (category or "ADDITIONAL").upper()
    if category not in PHOTO_CATEGORIES:
        raise GbpError("Pick a photo category from the list.", 422)
    _, token = _token(db)
    note = {"category": category, "bytes": len(data)}
    since, newest = _since(), loc.last_photo_at or ""
    try:
        out = gbp_client.upload_photo(token, loc.account_name, loc.id, data, content_type, category)
    except GbpError as e:
        # Only a lost answer to the last step (gbp_client.upload_photo) gets
        # here as `transport`. shortcut: Google keeps no trace of the bytes on
        # a photo, so a photo in the same category newer than any this place
        # had counts as ours; someone else uploading to the same place that
        # same minute could pass for it - compare dimensions if that happens.
        out = _created(e, lambda: gbp_client.list_media(token, loc.account_name, loc.id), since,
                       lambda m: ((m.get("locationAssociation") or {}).get("category") == category
                                  and (m.get("createTime") or "") > newest))
        if out is None:
            _log_listing(db, loc.id, actor, ["photo:add"], note, False, str(e))
            db.commit()
            raise
    loc.photo_count = (loc.photo_count or 0) + 1
    loc.last_photo_at = out.get("createTime") or now_iso()
    _log_listing(db, loc.id, actor, ["photo:add"], note, True)
    db.commit()
    return photo_dict(out)


def delete_photo(db: Session, location_id: str, photo_id: str, actor: str) -> None:
    loc = _location(db, location_id)
    name = _child(loc, "media", photo_id)
    _, token = _token(db)
    try:
        gbp_client.delete_media(token, name)
    except GbpError as e:
        _log_listing(db, loc.id, actor, ["photo:delete"], {"photo": photo_id}, False, str(e))
        db.commit()
        raise
    loc.photo_count = max(0, (loc.photo_count or 0) - 1)
    _log_listing(db, loc.id, actor, ["photo:delete"], {"photo": photo_id}, True)
    db.commit()
