"""Marketing > Review Bonus (review_bonus.py).

  - see the mentions, decide one, enter a Yelp review: Marketing grant (editor)
  - settings, closing a month and emailing it:          Marketing grant (full)
"""
from typing import Any, Optional

from fastapi import APIRouter, Depends, HTTPException, Response
from pydantic import BaseModel
from sqlalchemy.orm import Session

import gbp
import ops_report_export as export
import review_bonus as rb
from auth import get_current_user, require_module_grant
from database import get_db

router = APIRouter(prefix="/marketing/review-bonus", tags=["Marketing - Review Bonus"],
                   dependencies=[Depends(get_current_user)])
can_decide = require_module_grant("marketing", "editor")
can_manage = require_module_grant("marketing", "full")


def _run(fn, *args):
    try:
        return fn(*args)
    except rb.BonusError as e:
        raise HTTPException(e.status, str(e))


@router.get("", dependencies=[Depends(can_decide)])
def month(month: str = "", db: Session = Depends(get_db)):
    return _run(rb.month_view, db, month or rb.previous_month(rb.local_now().date()))


@router.get("/locations", dependencies=[Depends(can_decide)])
def locations(db: Session = Depends(get_db)):
    names = gbp.place_names(db)
    skip = set(gbp._excluded_ids(db))
    return sorted([{"id": k, "name": v} for k, v in names.items() if k not in skip], key=lambda x: x["name"].lower())


class DecisionIn(BaseModel):
    reviewId: str
    employeeId: str
    status: str = ""


@router.post("/decisions", status_code=204)
def decide(body: DecisionIn, user: dict = Depends(can_decide), db: Session = Depends(get_db)):
    _run(rb.decide, db, body.reviewId, body.employeeId, body.status, user["email"])


class YelpIn(BaseModel):
    locationId: str = ""
    date: str = ""
    reviewer: str = ""
    text: str = ""
    url: str = ""


@router.post("/yelp")
def add_yelp(body: YelpIn, user: dict = Depends(can_decide), db: Session = Depends(get_db)):
    return _run(rb.add_yelp, db, body.model_dump(), user["email"])


@router.delete("/yelp/{yelp_id}", status_code=204, dependencies=[Depends(can_decide)])
def delete_yelp(yelp_id: str, db: Session = Depends(get_db)):
    _run(rb.delete_yelp, db, yelp_id)


@router.get("/settings", dependencies=[Depends(can_manage)])
def settings(db: Session = Depends(get_db)):
    s = rb.get_settings(db)
    everyone = rb.people(db, s)
    return {"settings": s, "people": everyone, "departments": sorted({p["department"] for p in everyone if p["department"]}),
            "locations": locations(db)}


class SettingsIn(BaseModel):
    emailOn: Optional[bool] = None
    startMonth: Optional[str] = None
    amountCents: Optional[int] = None
    monthlyCap: Optional[int] = None
    sendDay: Optional[int] = None
    sendHour: Optional[int] = None
    departments: Optional[list[str]] = None
    included: Optional[list[str]] = None
    excluded: Optional[list[str]] = None
    nicknames: Optional[dict[str, list[str]]] = None
    recipients: Optional[list[dict[str, Any]]] = None


@router.put("/settings")
def save_settings(body: SettingsIn, user: dict = Depends(can_manage), db: Session = Depends(get_db)):
    _run(rb.save_settings, db, body.model_dump(exclude_unset=True, exclude_none=True), user["email"])
    return settings(db)


@router.get("/export", dependencies=[Depends(can_decide)])
def download(month: str, db: Session = Depends(get_db)):
    _run(rb.check_month, month)
    data, media, name = export.render(rb.build_result(db, month), "xlsx")
    return Response(data, media_type=media, headers={"Content-Disposition": f'attachment; filename="{name}"'})


class MonthIn(BaseModel):
    month: str


@router.post("/close")
def close(body: MonthIn, user: dict = Depends(can_manage), db: Session = Depends(get_db)):
    _run(rb.close, db, body.month, user["email"])
    # Closed for good even if the email then fails: the screen shows the error and Send Again.
    return _run(rb.send_report, db, body.month)


@router.post("/send")
def send(body: MonthIn, user: dict = Depends(can_manage), db: Session = Depends(get_db)):
    return _run(rb.send_report, db, body.month)


@router.post("/send-me", status_code=204)
def send_me(body: MonthIn, user: dict = Depends(can_manage), db: Session = Depends(get_db)):
    _run(rb.send_me, db, body.month, user["email"])
