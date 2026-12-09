"""Marketing > Insights (marketing_insights.py): leads and move-ins from Cubby,
spend from Google Ads, calls and directions from Google Business Profile.
Read-only; the Marketing grant (viewer) sees it."""
from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.orm import Session

import marketing_insights
import marketing_reach
from auth import get_current_user, require_module_grant
from database import get_db
from gbp_client import GbpError

router = APIRouter(prefix="/marketing/insights", tags=["Marketing - Insights"],
                   dependencies=[Depends(get_current_user), Depends(require_module_grant("marketing", "viewer"))])


@router.get("/summary")
def summary(db: Session = Depends(get_db), user: dict = Depends(get_current_user)):
    """Cubby's lead figures for the Marketing Analyst and the alerts bell."""
    return marketing_insights.summary(db, places=marketing_reach.reach(user, db))


@router.get("")
def insights(start: str, end: str, facility: str = "", group: str = "", db: Session = Depends(get_db),
             user: dict = Depends(get_current_user)):
    try:
        places = marketing_reach.narrow(marketing_reach.reach(user, db), db, "", group)
        return marketing_insights.report(db, start, end, facility, places)
    except GbpError as e:
        raise HTTPException(422 if e.status == 422 else 400, str(e))
