"""Google Ads endpoints (Marketing, plan Phase 3) - google_ads.py, and since
12/10/2026 the changes made to Google Ads from Nexus - google_ads_edit.py.

Who may do what:
  - see the figures, Check Against Google, a campaign's live
    keywords / ads / changes:                Marketing grant (viewer)
  - Sync Now, set the monthly budgets:       Marketing grant (editor)
  - map campaigns to facilities:             Marketing grant (full)
  - change Google Ads (campaigns, budgets, keywords, ads, a new campaign):
    Manager and above with the Marketing door (Neil, 12/10/2026), as
    themselves (never under Act As), only on their location groups' places
  - connect / disconnect the Google account: administrators

Two routers, as routers/marketing_gbp.py: `public_router` is the OAuth
callback Google redirects a bare browser to - identity comes from the sealed
`state`, never a bearer token.
"""
import urllib.parse

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import RedirectResponse
from pydantic import BaseModel
from sqlalchemy.orm import Session

import gbp_client
import google_ads
import google_ads_client
import google_ads_edit
import marketing_reach
from app_url import app_url
from auth import get_current_user, require_administrator, require_module_grant
from database import get_db
from gbp_client import GbpError

router = APIRouter(prefix="/marketing/ads", tags=["Marketing - Google Ads"],
                   dependencies=[Depends(get_current_user)])
public_router = APIRouter(prefix="/marketing/ads", tags=["Marketing - Google Ads"])

can_view = require_module_grant("marketing", "viewer")
can_edit = require_module_grant("marketing", "editor")
can_map = require_module_grant("marketing", "full")


def _http(e: GbpError) -> HTTPException:
    msg = str(e)
    if e.status in (403, 429) and ("has not been used" in msg.lower() or "disabled" in msg.lower()):
        msg = "The Google Ads API is not enabled in the Google Cloud project yet. " + msg
    elif e.status == 401 and gbp_client.RECONNECT not in msg:
        msg = gbp_client.RECONNECT + " " + msg
    # Never 401 - api.js would take it as a dead Nexus session (marketing_gbp._http).
    code = 409 if e.status == 401 else e.status if e.status in (400, 403, 404, 409, 422, 429, 503) else 502
    return HTTPException(code, msg)


def reach(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The caller's Marketing places (marketing_reach; None = every place)."""
    return marketing_reach.reach(user, db)


@router.get("/status", dependencies=[Depends(can_view)])
def status(db: Session = Depends(get_db)):
    return google_ads.status(db)


@router.get("/summary", dependencies=[Depends(can_view)])
def summary(db: Session = Depends(get_db), places=Depends(reach)):
    """Real spend for Marketing's screens and the Findings on Insights."""
    return google_ads.summary(db, places)


@router.get("/report", dependencies=[Depends(can_view)])
def report(start: str, end: str, facility: str = "", group: str = "", db: Session = Depends(get_db),
           places=Depends(reach)):
    try:
        return google_ads.report(db, start, end, facility.strip(), marketing_reach.narrow(places, db, "", group))
    except GbpError as e:
        raise _http(e)


@router.get("/check", dependencies=[Depends(can_view)])
def check(start: str, end: str, db: Session = Depends(get_db), places=Depends(reach)):
    """Check Against Google: Google's own totals for the range beside the
    figures Nexus shows, and what each account counts as a conversion. Live
    reads only; nothing is stored or changed."""
    try:
        return google_ads.check(db, start, end, places)
    except GbpError as e:
        raise _http(e)


@router.get("/properties", dependencies=[Depends(can_view)])
def properties(db: Session = Depends(get_db), places=Depends(reach)):
    return [p for p in google_ads.properties(db) if marketing_reach.sees(places, p)]


@router.post("/oauth/start", dependencies=[Depends(require_administrator)])
def oauth_start(user: dict = Depends(get_current_user)):
    reason = google_ads_client.not_configured_reason()
    if reason:
        return {"url": "", "error": reason}
    return {"url": google_ads_client.authorize_url(google_ads.issue_state(user["email"])), "error": ""}


def _back(result: str, detail: str = "") -> RedirectResponse:
    """Back to Marketing > Google Ads with the outcome in the query string."""
    q = {"ads": result, **({"reason": detail[:200]} if detail else {})}
    return RedirectResponse(f"{app_url()}/marketing/marketing-ads?{urllib.parse.urlencode(q)}", status_code=303)


@public_router.get("/oauth/callback")
def oauth_callback(code: str = "", state: str = "", error: str = "", db: Session = Depends(get_db)):
    if error:
        return _back("denied")
    admin = google_ads.consume_state(state)
    if not admin:
        return _back("error", "This connection link expired. Please try again.")
    if not code:
        return _back("error", "Google did not return an authorization code.")
    try:
        google_ads.connect(db, code, admin)
    except GbpError as e:
        # Connected, but the first sync was refused (typically: the Cloud project
        # still has Test access) - the connection is kept; say so.
        if google_ads.status(db)["connected"] and gbp_client.SCOPE_MISSING not in str(e):
            return _back("connected", _http(e).detail)
        return _back("error", _http(e).detail)
    return _back("connected")


@router.delete("/connection", status_code=204, dependencies=[Depends(require_administrator)])
def disconnect(db: Session = Depends(get_db)):
    google_ads.disconnect(db)


@router.post("/sync", dependencies=[Depends(can_edit)])
def sync_now(db: Session = Depends(get_db)):
    try:
        return google_ads.sync(db, wait=False)
    except GbpError as e:
        raise _http(e)


@router.get("/campaigns", dependencies=[Depends(can_view)])
def campaigns(db: Session = Depends(get_db), places=Depends(reach)):
    return google_ads.campaigns_for_mapping(db, places)


class MappingIn(BaseModel):
    changes: list


@router.put("/campaigns/facilities", dependencies=[Depends(can_map)])
def map_campaigns(body: MappingIn, db: Session = Depends(get_db), user: dict = Depends(get_current_user),
                  places=Depends(reach)):
    try:
        return google_ads.map_campaigns(db, body.changes, user["email"], places)
    except GbpError as e:
        raise _http(e)


@router.get("/budgets", dependencies=[Depends(can_view)])
def budgets(db: Session = Depends(get_db), places=Depends(reach)):
    return google_ads.get_budgets(db, places)


class BudgetsIn(BaseModel):
    budgets: dict


@router.put("/budgets", dependencies=[Depends(can_edit)])
def set_budgets(body: BudgetsIn, db: Session = Depends(get_db), user: dict = Depends(get_current_user),
                places=Depends(reach)):
    try:
        return google_ads.set_budgets(db, body.budgets, user["email"], places)
    except GbpError as e:
        raise _http(e)


# ── Changing Google Ads from Nexus (google_ads_edit.py, Neil, 12/10/2026) ─────

def can_change(user: dict = Depends(get_current_user), _door=Depends(can_view)) -> dict:
    """Manager and above (the Marketing door still applies), as themselves."""
    if not google_ads_edit.may_change(user):
        raise HTTPException(403, google_ads_edit.NOT_MANAGER)
    if user.get("acting_as"):
        raise HTTPException(403, "Google Ads changes are made as yourself - stop Acting As first.")
    return user


def _run(fn, *a, **kw):
    try:
        return fn(*a, **kw)
    except GbpError as e:
        raise _http(e)


def _fresh(db, customer, campaign, places, user):
    """The campaign as Google now has it, after a change."""
    return _run(google_ads_edit.detail, db, customer, campaign, places, google_ads_edit.may_change(user))


@router.get("/manage/new-campaign", dependencies=[Depends(can_change)])
def new_campaign_choices(db: Session = Depends(get_db), places=Depends(reach)):
    return google_ads_edit.new_campaign_choices(db, places)


class NewCampaignIn(BaseModel):
    accountId: str = ""
    facility: str = ""
    name: str = ""
    dailyBudget: float | str | None = None
    bidding: str = "clicks"
    bid: float | str | None = None
    radiusMiles: float | str | None = None
    keywords: list | str = []
    matchType: str = "PHRASE"
    adGroupName: str = ""
    finalUrl: str = ""
    headlines: list = []
    descriptions: list = []
    path1: str = ""
    path2: str = ""
    status: str = "PAUSED"


@router.post("/manage/campaigns")
def create_campaign(body: NewCampaignIn, db: Session = Depends(get_db), user: dict = Depends(can_change),
                    places=Depends(reach)):
    out = _run(google_ads_edit.create_campaign, db, body.model_dump(), user["email"], places)
    return {**out, "detail": _fresh(db, out["customerId"], out["campaignId"], places, user)}


@router.get("/manage/{customer}/{campaign}", dependencies=[Depends(can_view)])
def campaign_detail(customer: str, campaign: str, db: Session = Depends(get_db),
                    user: dict = Depends(get_current_user), places=Depends(reach)):
    return _fresh(db, customer, campaign, places, user)


class CampaignChangeIn(BaseModel):
    status: str | None = None
    dailyBudget: float | str | None = None


@router.patch("/manage/{customer}/{campaign}")
def change_campaign(customer: str, campaign: str, body: CampaignChangeIn, db: Session = Depends(get_db),
                    user: dict = Depends(can_change), places=Depends(reach)):
    _run(google_ads_edit.change_campaign, db, customer, campaign, body.model_dump(), user["email"], places)
    return _fresh(db, customer, campaign, places, user)


@router.delete("/manage/{customer}/{campaign}", status_code=204)
def remove_campaign(customer: str, campaign: str, db: Session = Depends(get_db),
                    user: dict = Depends(can_change), places=Depends(reach)):
    _run(google_ads_edit.remove_campaign, db, customer, campaign, user["email"], places)


class AdGroupIn(BaseModel):
    name: str = ""
    status: str | None = None
    bid: float | str | None = None


@router.post("/manage/{customer}/{campaign}/ad-groups")
def add_ad_group(customer: str, campaign: str, body: AdGroupIn, db: Session = Depends(get_db),
                 user: dict = Depends(can_change), places=Depends(reach)):
    _run(google_ads_edit.add_ad_group, db, customer, campaign, body.model_dump(), user["email"], places)
    return _fresh(db, customer, campaign, places, user)


@router.patch("/manage/{customer}/{campaign}/ad-groups/{ad_group}")
def change_ad_group(customer: str, campaign: str, ad_group: str, body: AdGroupIn, db: Session = Depends(get_db),
                    user: dict = Depends(can_change), places=Depends(reach)):
    _run(google_ads_edit.change_ad_group, db, customer, campaign, ad_group, body.model_dump(), user["email"], places)
    return _fresh(db, customer, campaign, places, user)


class KeywordsIn(BaseModel):
    adGroupId: str = ""
    keywords: list | str = []
    matchType: str = "PHRASE"
    bid: float | str | None = None


@router.post("/manage/{customer}/{campaign}/keywords")
def add_keywords(customer: str, campaign: str, body: KeywordsIn, db: Session = Depends(get_db),
                 user: dict = Depends(can_change), places=Depends(reach)):
    _run(google_ads_edit.add_keywords, db, customer, campaign, body.model_dump(), user["email"], places)
    return _fresh(db, customer, campaign, places, user)


class KeywordChangeIn(BaseModel):
    status: str | None = None
    bid: float | str | None = None
    text: str = ""


@router.patch("/manage/{customer}/{campaign}/keywords/{ad_group}/{criterion}")
def change_keyword(customer: str, campaign: str, ad_group: str, criterion: str, body: KeywordChangeIn,
                   db: Session = Depends(get_db), user: dict = Depends(can_change), places=Depends(reach)):
    _run(google_ads_edit.change_keyword, db, customer, campaign, ad_group, criterion, body.model_dump(),
         user["email"], places)
    return _fresh(db, customer, campaign, places, user)


@router.delete("/manage/{customer}/{campaign}/keywords/{ad_group}/{criterion}")
def remove_keyword(customer: str, campaign: str, ad_group: str, criterion: str, text: str = "",
                   db: Session = Depends(get_db), user: dict = Depends(can_change), places=Depends(reach)):
    _run(google_ads_edit.remove_keyword, db, customer, campaign, ad_group, criterion, user["email"], places, text)
    return _fresh(db, customer, campaign, places, user)


class NegativesIn(BaseModel):
    keywords: list | str = []
    matchType: str = "PHRASE"


@router.post("/manage/{customer}/{campaign}/negatives")
def add_negatives(customer: str, campaign: str, body: NegativesIn, db: Session = Depends(get_db),
                  user: dict = Depends(can_change), places=Depends(reach)):
    _run(google_ads_edit.add_negatives, db, customer, campaign, body.model_dump(), user["email"], places)
    return _fresh(db, customer, campaign, places, user)


@router.delete("/manage/{customer}/{campaign}/negatives/{criterion}")
def remove_negative(customer: str, campaign: str, criterion: str, text: str = "", db: Session = Depends(get_db),
                    user: dict = Depends(can_change), places=Depends(reach)):
    _run(google_ads_edit.remove_negative, db, customer, campaign, criterion, user["email"], places, text)
    return _fresh(db, customer, campaign, places, user)


class AdIn(BaseModel):
    adGroupId: str = ""
    finalUrl: str = ""
    headlines: list | None = None
    descriptions: list = []
    path1: str = ""
    path2: str = ""
    status: str | None = None


@router.post("/manage/{customer}/{campaign}/ads")
def add_ad(customer: str, campaign: str, body: AdIn, db: Session = Depends(get_db),
           user: dict = Depends(can_change), places=Depends(reach)):
    _run(google_ads_edit.add_ad, db, customer, campaign, body.model_dump(), user["email"], places)
    return _fresh(db, customer, campaign, places, user)


@router.patch("/manage/{customer}/{campaign}/ads/{ad_group}/{ad_id}")
def change_ad(customer: str, campaign: str, ad_group: str, ad_id: str, body: AdIn, db: Session = Depends(get_db),
              user: dict = Depends(can_change), places=Depends(reach)):
    _run(google_ads_edit.change_ad, db, customer, campaign, ad_group, ad_id, body.model_dump(), user["email"], places)
    return _fresh(db, customer, campaign, places, user)


@router.delete("/manage/{customer}/{campaign}/ads/{ad_group}/{ad_id}")
def remove_ad(customer: str, campaign: str, ad_group: str, ad_id: str, db: Session = Depends(get_db),
              user: dict = Depends(can_change), places=Depends(reach)):
    _run(google_ads_edit.remove_ad, db, customer, campaign, ad_group, ad_id, user["email"], places)
    return _fresh(db, customer, campaign, places, user)
