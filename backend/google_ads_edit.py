"""Changing Google Ads from Nexus (Neil, 12/10/2026: "everything possible what
can be added, edited or posted from Nexus should be available in Nexus").

What a Manager and above may do here (routers/marketing_ads.py `can_change`),
each only on a campaign whose property is in their Marketing location groups
(marketing_reach):
  1. a campaign: pause, enable, remove; its real daily budget in Google;
  2. keywords: add, pause, enable, bid, remove; negative keywords; ad groups
     (add, pause, enable, default bid);
  3. ads: edit a responsive search ad's headlines, descriptions, landing page
     and display path; pause, enable, remove; a new ad;
  4. a new Search campaign for a property: budget, bidding, a radius around
     the property's map point (Cubby's), an ad group, keywords and one ad -
     ONE all-or-nothing call, so a refusal leaves nothing half made.

Rules:
  - Google is the record. Every screen of a campaign is read live from Google
    (`detail`); Nexus keeps only its mirror of status and daily budget (the
    sync's own columns) in step after a change, and a log of every change
    made from Nexus (models.MarketingAdsChange: who, what, before, after,
    and Google's answer - kept when Google refused too).
  - A change is sent ONCE, never retried (google_ads_client.mutate). When
    Google never answered, the campaign is read again and the person told to
    look before trying again; a new campaign is looked up by its name (unique
    in its account), so a create that landed is never made twice.
  - The Nexus monthly budget (MarketingAdBudget, budget pacing) is a separate
    thing and unchanged: the daily budget here is Google's own.

google_ads_client.py does the HTTP; google_ads.py owns the sync and reports.
"""
from __future__ import annotations

import re
import uuid

from sqlalchemy.orm import Session

import google_ads
import google_ads_client as gac
import marketing_reach
import models
from gbp_client import GbpError
from routers.task_util import now_iso

MANAGE_LEVEL = 3                 # Manager and above (Neil, 12/10/2026)
NOT_MANAGER = "Changing Google Ads from Nexus is for Managers and above."
MAX_DAILY = 10_000               # per campaign, in the account's currency
MAX_BID = 1_000
MAX_KEYWORDS = 200               # in one add
MAX_RADIUS = 100                 # miles
HEADLINE_MAX, DESCRIPTION_MAX, PATH_MAX = 30, 90, 15
MATCH = ("EXACT", "PHRASE", "BROAD")
BIDDING = {
    "clicks": ("Maximize Clicks", {"targetSpend": {}}),
    "conversions": ("Maximize Conversions", {"maximizeConversions": {}}),
    "manual": ("Manual Cost Per Click", {"manualCpc": {"enhancedCpcEnabled": False}}),
}
BIDDING_WORDS = {
    "TARGET_SPEND": "Maximize Clicks", "MAXIMIZE_CONVERSIONS": "Maximize Conversions",
    "MAXIMIZE_CONVERSION_VALUE": "Maximize Conversion Value", "MANUAL_CPC": "Manual Cost Per Click",
    "TARGET_CPA": "Target Cost Per Conversion", "TARGET_ROAS": "Target Return On Ad Spend",
    "TARGET_IMPRESSION_SHARE": "Target Impression Share", "MANUAL_CPM": "Manual CPM",
}
STATUS_WORDS = {"ENABLED": "Active", "PAUSED": "Paused", "REMOVED": "Removed"}
APPROVAL_WORDS = {"APPROVED": "Approved", "APPROVED_LIMITED": "Approved (Limited)", "DISAPPROVED": "Disapproved",
                  "AREA_OF_INTEREST_ONLY": "Approved (Limited)", "UNKNOWN": "Under Review", "UNSPECIFIED": "Under Review"}
UNKNOWN_ANSWER = ("Google did not answer, so this change may or may not have been made. The campaign was read "
                  "again below - check it before trying again.")


def may_change(user: dict) -> bool:
    return int(user.get("level", 0) or 0) >= MANAGE_LEVEL


# ── Small helpers ────────────────────────────────────────────────────────────

def _micros(amount, what: str, low: float, high: float) -> int:
    try:
        value = float(amount)
    except (TypeError, ValueError):
        raise GbpError(f"The {what} is not a number.", 422)
    if value != value or value < low or value > high:
        raise GbpError(f"Enter a {what} between ${low:,.2f} and ${high:,}.", 422)
    # Google wants whole cents (amounts in micros, a multiple of 10,000).
    return int(round(value * 100)) * 10_000


def _money(micros) -> float:
    return round(google_ads._n(micros) / 1e6, 2)


def _id(v, what: str = "item") -> str:
    v = str(v or "").strip()
    if not v.isdigit():
        raise GbpError(f"That {what} is not one of Google's.", 404)
    return v


def _status(v: str, allowed=("ENABLED", "PAUSED")) -> str:
    v = str(v or "").strip().upper()
    if v not in allowed:
        raise GbpError("Pick Active or Paused.", 422)
    return v


def _match(v: str) -> str:
    v = str(v or "PHRASE").strip().upper()
    if v not in MATCH:
        raise GbpError("Pick Exact, Phrase or Broad match.", 422)
    return v


_MATCH_MARKS = re.compile(r'^[\["+]+|[\]"]+$')


def _keyword_texts(values) -> list:
    """Typed or pasted keywords: one per line or comma, match marks ([x], "x")
    taken off, repeats dropped. Google's own limits: 80 characters, 10 words."""
    if isinstance(values, str):
        values = re.split(r"[\n,]", values)
    out, seen = [], set()
    for raw in values or []:
        text = " ".join(_MATCH_MARKS.sub("", str(raw or "").strip()).split())
        if not text or text.lower() in seen:
            continue
        if len(text) > 80 or len(text.split()) > 10:
            raise GbpError(f'"{text[:40]}" is too long - a keyword is at most 80 characters and 10 words.', 422)
        seen.add(text.lower())
        out.append(text)
    if not out:
        raise GbpError("Type at least one keyword.", 422)
    if len(out) > MAX_KEYWORDS:
        raise GbpError(f"Add at most {MAX_KEYWORDS} keywords at a time.", 422)
    return out


def _url(v: str) -> str:
    v = str(v or "").strip()
    if not re.match(r"^https?://[^\s/]+\.[^\s]+$", v) or len(v) > 2048:
        raise GbpError("Enter the landing page as a full web address (https://...).", 422)
    return v


def _texts(values, what: str, lo: int, hi: int, limit: int) -> list:
    out = []
    for v in values or []:
        t = " ".join(str(v or "").split())
        if not t:
            continue
        if len(t) > limit:
            raise GbpError(f'The {what} "{t[:40]}" is {len(t)} characters - Google allows {limit}.', 422)
        if t.lower() in {o.lower() for o in out}:
            raise GbpError(f'The {what} "{t[:40]}" is there twice.', 422)
        out.append(t)
    if not lo <= len(out) <= hi:
        raise GbpError(f"A responsive search ad needs {lo} to {hi} {what}s - this one has {len(out)}.", 422)
    return out


def _path(v: str) -> str:
    v = str(v or "").strip().strip("/")
    if len(v) > PATH_MAX or "/" in v or " " in v:
        raise GbpError(f"A display path part is one word of up to {PATH_MAX} characters.", 422)
    return v


def _rsa(body: dict) -> dict:
    """A responsive search ad's words, checked against Google's limits."""
    return {
        "headlines": _texts(body.get("headlines"), "headline", 3, 15, HEADLINE_MAX),
        "descriptions": _texts(body.get("descriptions"), "description", 2, 4, DESCRIPTION_MAX),
        "path1": _path(body.get("path1")), "path2": _path(body.get("path2")),
        "finalUrl": _url(body.get("finalUrl")),
    }


def _rsa_body(ad: dict) -> dict:
    rsa = {"headlines": [{"text": t} for t in ad["headlines"]],
           "descriptions": [{"text": t} for t in ad["descriptions"]]}
    if ad["path1"]:
        rsa["path1"] = ad["path1"]
    if ad["path2"] and ad["path1"]:
        rsa["path2"] = ad["path2"]
    return {"finalUrls": [ad["finalUrl"]], "responsiveSearchAd": rsa}


# ── The campaign and the call to Google ─────────────────────────────────────

class _Ctx:
    """One campaign the caller may reach, and the way to Google for it."""
    def __init__(self, db: Session, customer: str, campaign: str, places):
        cid, camp = gac.clean_id(customer), _id(campaign, "campaign")
        row = db.get(models.MarketingAdsCampaign, f"{cid}|{camp}") if cid else None
        acct = db.get(models.MarketingAdsAccount, cid) if cid else None
        if not row or not acct or not acct.active or row.status == "REMOVED":
            raise GbpError("That campaign is not in the Google Ads accounts Nexus reads.", 404)
        if not marketing_reach.sees(places, row.facility_name or google_ads.UNASSIGNED):
            raise GbpError(marketing_reach.NOT_YOURS, 404)
        self.db, self.row, self.acct = db, row, acct
        self.cid, self.camp, self.login = cid, camp, acct.manager_id or ""
        _conn, self.token = google_ads._token(db)

    def rn(self, kind: str, *ids) -> str:
        return f"customers/{self.cid}/{kind}/" + "~".join(str(i) for i in ids)

    @property
    def campaign_rn(self) -> str:
        return self.rn("campaigns", self.camp)

    def send(self, service: str, operations: list) -> list:
        return gac.mutate(self.token, self.cid, service, operations, self.login)


def _log(db: Session, row, kind: str, summary: str, actor: str, before=None, after=None,
         ok: bool = True, error: str = "") -> None:
    db.add(models.MarketingAdsChange(
        id=str(uuid.uuid4()), customer_id=row.customer_id if row else "", campaign_id=row.campaign_id if row else "",
        campaign_name=(row.name if row else "")[:300], kind=kind, summary=summary[:500],
        before=before or {}, after=after or {}, ok=ok, error=(error or "")[:500],
        actor=(actor or "").lower(), at=now_iso()))
    db.commit()


def _apply(ctx: _Ctx, kind: str, summary: str, actor: str, send, before=None, after=None):
    """Send one change, log it either way, and say plainly when Google never
    answered (the change may have landed - never sent again here)."""
    try:
        out = send()
    except GbpError as e:
        ctx.db.rollback()
        unknown = getattr(e, "transport", False)
        _log(ctx.db, ctx.row, kind, summary, actor, before, after, False,
             "No answer from Google" if unknown else str(e))
        if unknown:
            raise GbpError(UNKNOWN_ANSWER, 503)
        raise
    _log(ctx.db, ctx.row, kind, summary, actor, before, after, True)
    return out


def history(db: Session, customer: str, campaign: str, limit: int = 50) -> list:
    C = models.MarketingAdsChange
    rows = (db.query(C).filter(C.customer_id == gac.clean_id(customer), C.campaign_id == str(campaign))
            .order_by(C.at.desc()).limit(limit).all())
    names = google_ads_names(db, {r.actor for r in rows})
    return [{"id": r.id, "kind": r.kind, "summary": r.summary, "ok": bool(r.ok), "error": r.error or "",
             "by": names.get(r.actor) or r.actor, "at": r.at} for r in rows]


def google_ads_names(db: Session, emails: set) -> dict:
    from gbp import _names
    return _names(db, emails)


# ── 1-3: what a campaign holds, read live ───────────────────────────────────

def detail(db: Session, customer: str, campaign: str, places, can_change: bool) -> dict:
    ctx = _Ctx(db, customer, campaign, places)
    r = gac.campaign_detail(ctx.token, ctx.cid, ctx.camp, ctx.login)
    if not r:
        raise GbpError("Google Ads no longer has this campaign - Sync Now brings Nexus up to date.", 404)
    c, b = r.get("campaign") or {}, r.get("campaignBudget") or {}
    groups = [{"id": str((g.get("adGroup") or {}).get("id") or ""),
               "name": (g.get("adGroup") or {}).get("name") or "",
               "status": (g.get("adGroup") or {}).get("status") or "",
               "bid": _money((g.get("adGroup") or {}).get("cpcBidMicros"))}
              for g in gac.ad_groups(ctx.token, ctx.cid, ctx.camp, ctx.login)]
    group_names = {g["id"]: g["name"] for g in groups}
    words = []
    for k in gac.keywords(ctx.token, ctx.cid, ctx.camp, ctx.login):
        crit, ag = k.get("adGroupCriterion") or {}, str((k.get("adGroup") or {}).get("id") or "")
        if crit.get("negative"):
            continue
        words.append({"adGroupId": ag, "adGroup": group_names.get(ag, ""), "id": str(crit.get("criterionId") or ""),
                      "text": (crit.get("keyword") or {}).get("text") or "",
                      "match": (crit.get("keyword") or {}).get("matchType") or "",
                      "status": crit.get("status") or "", "bid": _money(crit.get("cpcBidMicros"))})
    words.sort(key=lambda w: (w["adGroup"].lower(), w["text"].lower()))
    negatives = sorted(({"id": str((n.get("campaignCriterion") or {}).get("criterionId") or ""),
                         "text": ((n.get("campaignCriterion") or {}).get("keyword") or {}).get("text") or "",
                         "match": ((n.get("campaignCriterion") or {}).get("keyword") or {}).get("matchType") or ""}
                        for n in gac.negative_keywords(ctx.token, ctx.cid, ctx.camp, ctx.login)),
                       key=lambda n: n["text"].lower())
    ad_rows = []
    for a in gac.ads(ctx.token, ctx.cid, ctx.camp, ctx.login):
        aga, ag = a.get("adGroupAd") or {}, str((a.get("adGroup") or {}).get("id") or "")
        ad = aga.get("ad") or {}
        rsa = ad.get("responsiveSearchAd") or {}
        approval = (aga.get("policySummary") or {}).get("approvalStatus") or "UNKNOWN"
        ad_rows.append({
            "adGroupId": ag, "adGroup": group_names.get(ag, ""), "id": str(ad.get("id") or ""),
            "type": ad.get("type") or "", "editable": ad.get("type") == "RESPONSIVE_SEARCH_AD",
            "status": aga.get("status") or "", "approval": APPROVAL_WORDS.get(approval, approval.replace("_", " ").title()),
            "finalUrl": (ad.get("finalUrls") or [""])[0],
            "headlines": [h.get("text") or "" for h in rsa.get("headlines") or []],
            "descriptions": [d.get("text") or "" for d in rsa.get("descriptions") or []],
            "path1": rsa.get("path1") or "", "path2": rsa.get("path2") or "",
        })
    channel = c.get("advertisingChannelType") or ctx.row.channel or ""
    bidding = c.get("biddingStrategyType") or ""
    return {
        "campaign": {
            "customerId": ctx.cid, "campaignId": ctx.camp, "key": ctx.row.id, "name": c.get("name") or ctx.row.name,
            "account": ctx.acct.name or ctx.cid, "facility": ctx.row.facility_name or google_ads.UNASSIGNED,
            "status": c.get("status") or "", "statusWords": STATUS_WORDS.get(c.get("status") or "", "Active"),
            "serving": c.get("servingStatus") or "", "channel": channel,
            "platform": google_ads.PLATFORM.get(channel, channel.replace("_", " ").title()),
            "bidding": bidding, "biddingWords": BIDDING_WORDS.get(bidding, bidding.replace("_", " ").title()),
            "manualBids": bidding in ("MANUAL_CPC", "MANUAL_CPM"),
            "dailyBudget": _money(b.get("amountMicros")),
            "budgetShared": bool(b.get("explicitlyShared")) and int(google_ads._n(b.get("referenceCount"))) > 1,
            "searchParts": channel == "SEARCH",
        },
        "adGroups": groups, "keywords": words, "negatives": negatives, "ads": ad_rows,
        "changes": history(db, ctx.cid, ctx.camp),
        "currency": ctx.acct.currency or "",
        "canChange": bool(can_change),
        "limits": {"headline": HEADLINE_MAX, "description": DESCRIPTION_MAX, "path": PATH_MAX,
                   "dailyBudget": MAX_DAILY, "bid": MAX_BID},
    }


def _owned(ctx: _Ctx, kind: str, ids) -> None:
    """The ad group / keyword / ad named is in THIS campaign (the one the
    place check covered) - read from Google, never taken from the request."""
    if kind == "adGroup":
        have = {str((g.get("adGroup") or {}).get("id") or "") for g in gac.ad_groups(ctx.token, ctx.cid, ctx.camp, ctx.login)}
    elif kind == "keyword":
        have = {(str((k.get("adGroup") or {}).get("id") or ""), str((k.get("adGroupCriterion") or {}).get("criterionId") or ""))
                for k in gac.keywords(ctx.token, ctx.cid, ctx.camp, ctx.login)}
    else:
        have = {(str((a.get("adGroup") or {}).get("id") or ""), str(((a.get("adGroupAd") or {}).get("ad") or {}).get("id") or ""))
                for a in gac.ads(ctx.token, ctx.cid, ctx.camp, ctx.login)}
    if ids not in have:
        raise GbpError(f"That {'ad group' if kind == 'adGroup' else kind} is not in this campaign.", 404)


# ── 1. The campaign ─────────────────────────────────────────────────────────

def change_campaign(db: Session, customer: str, campaign: str, body: dict, actor: str, places) -> None:
    ctx = _Ctx(db, customer, campaign, places)
    row = ctx.row
    if "status" in body and body["status"] is not None:
        st = _status(body["status"])
        before = row.status
        if st != before:
            _apply(ctx, "campaign_status", f"{'Paused' if st == 'PAUSED' else 'Turned on'} the campaign", actor,
                   lambda: ctx.send("campaigns", [{"update": {"resourceName": ctx.campaign_rn, "status": st},
                                                    "updateMask": "status"}]),
                   {"status": before}, {"status": st})
            row.status = st
            db.commit()
    if "dailyBudget" in body and body["dailyBudget"] is not None:
        micros = _micros(body["dailyBudget"], "daily budget", 1, MAX_DAILY)
        r = gac.campaign_detail(ctx.token, ctx.cid, ctx.camp, ctx.login)
        budget = (r.get("campaignBudget") or {}) if r else {}
        if not budget.get("resourceName"):
            raise GbpError("Google did not say which budget this campaign uses - try Sync Now, then again.", 409)
        before = _money(budget.get("amountMicros"))
        if int(google_ads._n(budget.get("amountMicros"))) != micros:
            _apply(ctx, "campaign_budget", f"Daily budget ${before:,.2f} to ${micros / 1e6:,.2f}", actor,
                   lambda: ctx.send("campaignBudgets", [{"update": {"resourceName": budget["resourceName"],
                                                                   "amountMicros": str(micros)},
                                                        "updateMask": "amountMicros"}]),
                   {"dailyBudget": before}, {"dailyBudget": micros / 1e6})
            row.daily_budget = micros / 1e6
            db.commit()


def remove_campaign(db: Session, customer: str, campaign: str, actor: str, places) -> None:
    ctx = _Ctx(db, customer, campaign, places)
    _apply(ctx, "campaign_remove", "Removed the campaign", actor,
           lambda: ctx.send("campaigns", [{"remove": ctx.campaign_rn}]),
           {"status": ctx.row.status}, {"status": "REMOVED"})
    ctx.row.status = "REMOVED"
    db.commit()


# ── 2. Ad groups, keywords, negative keywords ───────────────────────────────

def add_ad_group(db: Session, customer: str, campaign: str, body: dict, actor: str, places) -> None:
    ctx = _Ctx(db, customer, campaign, places)
    name = " ".join(str(body.get("name") or "").split())[:255]
    if not name:
        raise GbpError("Name the ad group.", 422)
    group = {"campaign": ctx.campaign_rn, "name": name, "status": "ENABLED", "type": "SEARCH_STANDARD"}
    if body.get("bid") not in (None, ""):
        group["cpcBidMicros"] = str(_micros(body["bid"], "default bid", 0.01, MAX_BID))
    _apply(ctx, "ad_group_add", f'Added the ad group "{name}"', actor,
           lambda: ctx.send("adGroups", [{"create": group}]), None, {"name": name})


def change_ad_group(db: Session, customer: str, campaign: str, ad_group: str, body: dict, actor: str, places) -> None:
    ctx = _Ctx(db, customer, campaign, places)
    ag = _id(ad_group, "ad group")
    _owned(ctx, "adGroup", ag)
    update, mask, words = {"resourceName": ctx.rn("adGroups", ag)}, [], []
    if body.get("status") is not None:
        update["status"] = _status(body["status"])
        mask.append("status")
        words.append("paused" if update["status"] == "PAUSED" else "turned on")
    if body.get("bid") not in (None, ""):
        update["cpcBidMicros"] = str(_micros(body["bid"], "default bid", 0.01, MAX_BID))
        mask.append("cpcBidMicros")
        words.append(f"default bid ${int(update['cpcBidMicros']) / 1e6:,.2f}")
    if not mask:
        raise GbpError("Nothing to change.", 422)
    _apply(ctx, "ad_group_change", f"Ad group {ag}: " + ", ".join(words), actor,
           lambda: ctx.send("adGroups", [{"update": update, "updateMask": ",".join(mask)}]), None, update)


def add_keywords(db: Session, customer: str, campaign: str, body: dict, actor: str, places) -> int:
    ctx = _Ctx(db, customer, campaign, places)
    ag = _id(body.get("adGroupId"), "ad group")
    _owned(ctx, "adGroup", ag)
    texts, match = _keyword_texts(body.get("keywords")), _match(body.get("matchType"))
    bid = str(_micros(body["bid"], "bid", 0.01, MAX_BID)) if body.get("bid") not in (None, "") else ""
    ops = []
    for t in texts:
        crit = {"adGroup": ctx.rn("adGroups", ag), "status": "ENABLED", "keyword": {"text": t, "matchType": match}}
        if bid:
            crit["cpcBidMicros"] = bid
        ops.append({"create": crit})
    shown = ", ".join(texts[:5]) + (f" and {len(texts) - 5} more" if len(texts) > 5 else "")
    _apply(ctx, "keyword_add", f"Added {len(texts)} {match.title()} keyword{'' if len(texts) == 1 else 's'}: {shown}",
           actor, lambda: ctx.send("adGroupCriteria", ops), None, {"keywords": texts, "match": match})
    return len(texts)


def change_keyword(db: Session, customer: str, campaign: str, ad_group: str, criterion: str, body: dict,
                   actor: str, places) -> None:
    ctx = _Ctx(db, customer, campaign, places)
    ag, crit = _id(ad_group, "ad group"), _id(criterion, "keyword")
    _owned(ctx, "keyword", (ag, crit))
    update, mask, words = {"resourceName": ctx.rn("adGroupCriteria", ag, crit)}, [], []
    if body.get("status") is not None:
        update["status"] = _status(body["status"])
        mask.append("status")
        words.append("paused" if update["status"] == "PAUSED" else "turned on")
    if body.get("bid") not in (None, ""):
        update["cpcBidMicros"] = str(_micros(body["bid"], "bid", 0.01, MAX_BID))
        mask.append("cpcBidMicros")
        words.append(f"bid ${int(update['cpcBidMicros']) / 1e6:,.2f}")
    if not mask:
        raise GbpError("Nothing to change.", 422)
    label = str(body.get("text") or crit)[:80]
    _apply(ctx, "keyword_change", f'Keyword "{label}": ' + ", ".join(words), actor,
           lambda: ctx.send("adGroupCriteria", [{"update": update, "updateMask": ",".join(mask)}]), None, update)


def remove_keyword(db: Session, customer: str, campaign: str, ad_group: str, criterion: str, actor: str,
                   places, text: str = "") -> None:
    ctx = _Ctx(db, customer, campaign, places)
    ag, crit = _id(ad_group, "ad group"), _id(criterion, "keyword")
    _owned(ctx, "keyword", (ag, crit))
    _apply(ctx, "keyword_remove", f'Removed the keyword "{(text or crit)[:80]}"', actor,
           lambda: ctx.send("adGroupCriteria", [{"remove": ctx.rn("adGroupCriteria", ag, crit)}]))


def add_negatives(db: Session, customer: str, campaign: str, body: dict, actor: str, places) -> int:
    ctx = _Ctx(db, customer, campaign, places)
    texts, match = _keyword_texts(body.get("keywords")), _match(body.get("matchType"))
    ops = [{"create": {"campaign": ctx.campaign_rn, "negative": True, "keyword": {"text": t, "matchType": match}}}
           for t in texts]
    _apply(ctx, "negative_add", f"Added {len(texts)} negative keyword{'' if len(texts) == 1 else 's'}: "
           + ", ".join(texts[:5]) + (f" and {len(texts) - 5} more" if len(texts) > 5 else ""),
           actor, lambda: ctx.send("campaignCriteria", ops), None, {"keywords": texts, "match": match})
    return len(texts)


def remove_negative(db: Session, customer: str, campaign: str, criterion: str, actor: str, places,
                    text: str = "") -> None:
    ctx = _Ctx(db, customer, campaign, places)
    crit = _id(criterion, "negative keyword")
    # The resource name carries this campaign's id, so it cannot reach another campaign.
    _apply(ctx, "negative_remove", f'Removed the negative keyword "{(text or crit)[:80]}"', actor,
           lambda: ctx.send("campaignCriteria", [{"remove": ctx.rn("campaignCriteria", ctx.camp, crit)}]))


# ── 3. Ads ──────────────────────────────────────────────────────────────────

def add_ad(db: Session, customer: str, campaign: str, body: dict, actor: str, places) -> None:
    ctx = _Ctx(db, customer, campaign, places)
    ag = _id(body.get("adGroupId"), "ad group")
    _owned(ctx, "adGroup", ag)
    ad = _rsa(body)
    status = _status(body.get("status") or "ENABLED")
    _apply(ctx, "ad_add", f'Added an ad: "{ad["headlines"][0]}"', actor,
           lambda: ctx.send("adGroupAds", [{"create": {"adGroup": ctx.rn("adGroups", ag), "status": status,
                                                       "ad": _rsa_body(ad)}}]), None, ad)


def change_ad(db: Session, customer: str, campaign: str, ad_group: str, ad_id: str, body: dict, actor: str,
              places) -> None:
    ctx = _Ctx(db, customer, campaign, places)
    ag, aid = _id(ad_group, "ad group"), _id(ad_id, "ad")
    _owned(ctx, "ad", (ag, aid))
    if body.get("headlines") is not None:
        ad = _rsa(body)
        mask = ["finalUrls", "responsiveSearchAd.headlines", "responsiveSearchAd.descriptions",
                "responsiveSearchAd.path1", "responsiveSearchAd.path2"]
        rsa = _rsa_body(ad)
        rsa["responsiveSearchAd"].setdefault("path1", "")
        rsa["responsiveSearchAd"].setdefault("path2", "")
        _apply(ctx, "ad_edit", f'Edited the ad "{ad["headlines"][0]}" (Google reviews it again)', actor,
               lambda: ctx.send("ads", [{"update": {"resourceName": ctx.rn("ads", aid), **rsa},
                                         "updateMask": ",".join(mask)}]), None, ad)
    if body.get("status") is not None:
        st = _status(body["status"])
        _apply(ctx, "ad_status", f"{'Paused' if st == 'PAUSED' else 'Turned on'} an ad", actor,
               lambda: ctx.send("adGroupAds", [{"update": {"resourceName": ctx.rn("adGroupAds", ag, aid), "status": st},
                                                "updateMask": "status"}]), None, {"status": st})


def remove_ad(db: Session, customer: str, campaign: str, ad_group: str, ad_id: str, actor: str, places) -> None:
    ctx = _Ctx(db, customer, campaign, places)
    ag, aid = _id(ad_group, "ad group"), _id(ad_id, "ad")
    _owned(ctx, "ad", (ag, aid))
    _apply(ctx, "ad_remove", "Removed an ad", actor,
           lambda: ctx.send("adGroupAds", [{"remove": ctx.rn("adGroupAds", ag, aid)}]))


# ── 4. A new Search campaign ────────────────────────────────────────────────

def _points(db: Session) -> dict:
    """Each property's map point from Cubby ({facility name: (lat, lng)})."""
    out = {}
    for f in db.query(models.CubbyFacility).filter(models.CubbyFacility.enabled.is_(True)):
        d = f.data or {}
        try:
            lat, lng = float(d.get("latitude")), float(d.get("longitude"))
        except (TypeError, ValueError):
            continue
        name = google_ads.site_name(f.name)
        if name and -90 <= lat <= 90 and -180 <= lng <= 180 and (lat or lng):
            out[name] = (lat, lng)
    return out


def new_campaign_choices(db: Session, places) -> dict:
    points = _points(db)
    props = [p for p in google_ads.properties(db) if marketing_reach.sees(places, p)]
    return {
        "accounts": [{"id": a.id, "name": a.name or a.id, "currency": a.currency or ""}
                     for a in google_ads._active_accounts(db)],
        "properties": [{"name": p, "hasPoint": p in points} for p in props],
        "bidding": [{"key": k, "label": v[0]} for k, v in BIDDING.items()],
        "limits": {"headline": HEADLINE_MAX, "description": DESCRIPTION_MAX, "path": PATH_MAX,
                   "dailyBudget": MAX_DAILY, "bid": MAX_BID, "radius": MAX_RADIUS},
    }


def create_campaign(db: Session, body: dict, actor: str, places) -> dict:
    accounts = google_ads._active_accounts(db)
    cid = gac.clean_id(body.get("accountId")) or (accounts[0].id if len(accounts) == 1 else "")
    acct = next((a for a in accounts if a.id == cid), None)
    if not acct:
        raise GbpError("Pick the Google Ads account for the campaign.", 422)
    facility = str(body.get("facility") or "").strip()
    if not facility or facility not in google_ads.properties(db) or not marketing_reach.sees(places, facility):
        raise GbpError("Pick a property in your Marketing location groups.", 422)
    point = _points(db).get(facility)
    if not point:
        raise GbpError(f"Cubby has no map point for {facility}, so Nexus cannot aim the campaign around it.", 422)
    name = " ".join(str(body.get("name") or "").split())[:255]
    if not name:
        raise GbpError("Name the campaign.", 422)
    M = models.MarketingAdsCampaign
    if db.query(M.id).filter(M.customer_id == cid, M.name == name, M.status != "REMOVED").first():
        raise GbpError(f'The account already has a campaign named "{name}" - pick another name.', 409)
    budget = _micros(body.get("dailyBudget"), "daily budget", 1, MAX_DAILY)
    bidding = str(body.get("bidding") or "clicks")
    if bidding not in BIDDING:
        raise GbpError("Pick how Google should bid.", 422)
    try:
        radius = float(body.get("radiusMiles") or 10)
    except (TypeError, ValueError):
        raise GbpError("The radius is not a number.", 422)
    if not 1 <= radius <= MAX_RADIUS:
        raise GbpError(f"Pick a radius of 1 to {MAX_RADIUS} miles.", 422)
    words, match = _keyword_texts(body.get("keywords")), _match(body.get("matchType"))
    ad = _rsa(body)
    bid = ""
    if bidding == "manual":
        bid = str(_micros(body.get("bid"), "default bid", 0.01, MAX_BID))
    status = _status(body.get("status") or "PAUSED")
    group_name = " ".join(str(body.get("adGroupName") or "").split())[:255] or f"{facility} - Main"

    base = f"customers/{cid}"
    budget_rn, camp_rn, group_rn = f"{base}/campaignBudgets/-1", f"{base}/campaigns/-2", f"{base}/adGroups/-3"
    camp = {"resourceName": camp_rn, "name": name, "status": status, "advertisingChannelType": "SEARCH",
            "campaignBudget": budget_rn,
            "networkSettings": {"targetGoogleSearch": True, "targetSearchNetwork": False,
                                "targetContentNetwork": False, "targetPartnerSearchNetwork": False},
            "geoTargetTypeSetting": {"positiveGeoTargetType": "PRESENCE"},
            "containsEuPoliticalAdvertising": "DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING",
            **BIDDING[bidding][1]}
    group = {"resourceName": group_rn, "campaign": camp_rn, "name": group_name, "status": "ENABLED",
             "type": "SEARCH_STANDARD"}
    if bid:
        group["cpcBidMicros"] = bid
    ops = [
        {"campaignBudgetOperation": {"create": {"resourceName": budget_rn, "name": f"{name} Budget {uuid.uuid4().hex[:6]}",
                                                "amountMicros": str(budget), "deliveryMethod": "STANDARD",
                                                "explicitlyShared": False}}},
        {"campaignOperation": {"create": camp}},
        {"campaignCriterionOperation": {"create": {"campaign": camp_rn, "proximity": {
            "geoPoint": {"latitudeInMicroDegrees": int(round(point[0] * 1e6)),
                         "longitudeInMicroDegrees": int(round(point[1] * 1e6))},
            "radius": radius, "radiusUnits": "MILES"}}}},
        {"campaignCriterionOperation": {"create": {"campaign": camp_rn,
                                                   "language": {"languageConstant": "languageConstants/1000"}}}},
        {"adGroupOperation": {"create": group}},
        *({"adGroupCriterionOperation": {"create": {"adGroup": group_rn, "status": "ENABLED",
                                                    "keyword": {"text": t, "matchType": match}}}} for t in words),
        {"adGroupAdOperation": {"create": {"adGroup": group_rn, "status": "ENABLED", "ad": _rsa_body(ad)}}},
    ]
    _conn, token = google_ads._token(db)
    login = acct.manager_id or ""
    summary = (f'Made the campaign "{name}" for {facility}: ${budget / 1e6:,.2f} a day, {BIDDING[bidding][0]}, '
               f"{radius:g} miles around the property, {len(words)} keyword{'' if len(words) == 1 else 's'}, "
               f"{'live' if status == 'ENABLED' else 'paused'}")
    stub = models.MarketingAdsCampaign(id="", customer_id=cid, campaign_id="", name=name)
    try:
        out = gac.mutate_all(token, cid, ops, login)
    except GbpError as e:
        db.rollback()
        found = []
        if getattr(e, "transport", False):
            try:
                found = gac.campaign_by_name(token, cid, name, login)
            except GbpError:
                found = []
            if not found:
                _log(db, stub, "campaign_create", summary, actor, None, {"name": name}, False, "No answer from Google")
                raise GbpError("Google did not answer, and no campaign by that name is in the account yet. Open "
                               "Google Ads to check before trying again, so it is not made twice.", 503)
        else:
            _log(db, stub, "campaign_create", summary, actor, None, {"name": name}, False, str(e))
            raise
        new_id = str((found[0].get("campaign") or {}).get("id") or "")
    else:
        rn = next((r.get("campaignResult", {}).get("resourceName") for r in out if r.get("campaignResult")), "")
        new_id = rn.rsplit("/", 1)[-1] if rn else ""
    if not new_id.isdigit():
        raise GbpError("Google made the campaign but did not name it - Sync Now will bring it in.", 502)
    now = now_iso()
    row = models.MarketingAdsCampaign(
        id=f"{cid}|{new_id}", customer_id=cid, campaign_id=new_id, name=name, status=status, serving="SERVING",
        channel="SEARCH", daily_budget=budget / 1e6, facility_name=facility, mapped_by=(actor or "").lower(),
        mapped_at=now, synced_at=now)
    db.merge(row)
    db.commit()
    _log(db, row, "campaign_create", summary, actor, None,
         {"name": name, "facility": facility, "dailyBudget": budget / 1e6, "bidding": bidding,
          "radiusMiles": radius, "keywords": words, "ad": ad, "status": status})
    return {"customerId": cid, "campaignId": new_id, "key": row.id}
