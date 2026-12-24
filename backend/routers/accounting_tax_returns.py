"""Accounting > Tax Returns (Neil, 12/22/2026: "make sure we can create tax
returns easily using our own bookkeeping numbers ... create tax projections
and also cross verify a CPA's work").

What is kept beside the books, and nothing else: what each company files
(accounting_tax_profiles) and, per company and tax year, the CPA's own
numbers, the notes on what is out of the ordinary and a projection's typed
estimates (accounting_tax_returns). Our figures are never stored: the screen
reads the ledger live through routers/accounting.py and lays it on the form
(frontend tax/engine.js). A CPA's PDF is read in the browser and never sent
here - a return carries Social Security numbers, so text that looks like one
is refused wherever words are saved. Nothing is written to Intacct and nothing
is sent to anyone.

Access is Accounting's: the grant reads, its editor level writes, and a person
limited to certain entities sees and saves theirs only.

  GET /accounting/tax-returns?year=2025        profiles, that year's returns, saved lines
  PUT /accounting/tax-returns/profiles/{code}  what a company files
  PUT /accounting/tax-returns/{code}/{year}    the CPA's numbers, a note, estimates (rev)
"""
import asyncio
import math
import re
import uuid
from datetime import datetime, timezone
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy.exc import IntegrityError

import models
import tax_forms
from auth import require_module_grant
from database import SessionLocal
from routers import accounting
from routers.accounting import entity_scope
from routers.accounting_tax_lines import _check_write, _ser as _line

router = APIRouter(prefix="/accounting/tax-returns", tags=["Accounting"], dependencies=[Depends(require_module_grant("accounting", "viewer"))])

_ENTITY = re.compile(r"^[A-Za-z0-9_-]{1,20}$")
_LINE = re.compile(r"^[a-z]{1,2}\d{0,3}[a-z]{0,2}(:open)?$")
_ACCOUNT = re.compile(r"^[A-Za-z0-9._-]{1,40}$")
_NOTE = re.compile(r"^[a-z0-9-]{1,60}$")
_SSN = re.compile(r"\b\d{3}-\d{2}-\d{4}\b")
_MMDD = re.compile(r"^(0[1-9]|1[0-2])-(28|29|30|31)$")
_BIGGEST = 1e12


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _year(year: int) -> int:
    if not 2015 <= year <= datetime.now(timezone.utc).year + 1:
        raise HTTPException(status_code=400, detail="Pick a tax year.")
    return year


def _code(raw: str) -> str:
    code = (raw or "").strip()
    if not _ENTITY.fullmatch(code):
        raise HTTPException(status_code=400, detail="entity must be an entity code")
    return code


def _words(text: str, limit: int) -> str:
    text = (text or "").strip()[:limit]
    if _SSN.search(text):
        raise HTTPException(status_code=400, detail="Take the Social Security number out - Nexus never keeps one with a tax return.")
    return text


def _figures(values: dict, pattern: re.Pattern, most: int, what: str) -> dict:
    """{id: number} - blanks dropped, anything that is not a plain number refused."""
    if len(values) > most:
        raise HTTPException(status_code=400, detail=f"Too many {what}.")
    out = {}
    for key, value in values.items():
        if not pattern.fullmatch(str(key)):
            raise HTTPException(status_code=400, detail=f"{str(key)[:40]} is not one of the {what}.")
        if value is None or value == "":
            continue
        if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or abs(value) > _BIGGEST:
            raise HTTPException(status_code=400, detail="Amounts must be plain numbers.")
        out[str(key)] = round(float(value), 2)
    return out


def _profile(r) -> dict:
    return {"entity": r.entity, "form": r.form or "", "book": r.book or "", "activity": r.activity or "", "state": r.state or "",
            "yearEnd": r.year_end or "", "by": r.set_by or "", "at": r.set_at or ""}


def _return(r) -> dict:
    return {"entity": r.entity, "year": r.year, "form": r.form or "", "cpa": r.cpa or {}, "source": r.cpa_source or "", "cpaBy": r.cpa_by or "", "cpaAt": r.cpa_at or "",
            "snapshot": r.snapshot or {}, "notes": r.notes or {}, "estimates": r.estimates or {}, "rev": r.rev or 1, "by": r.updated_by or "", "at": r.updated_at or ""}


@router.get("")
async def read_all(year: int, scope: dict = Depends(entity_scope)):
    """Everything the screen needs besides the books, in one answer: what each
    company files, the year's returns (and the year before's CPA numbers, for a
    projection to compare with), and the lines people have set."""
    year = _year(year)
    reach = None if scope["allowed"] is None else await accounting._with_children(scope["allowed"])

    def _load():
        db = SessionLocal()
        try:
            mine = lambda e: reach is None or e in reach  # noqa: E731
            profiles = [_profile(r) for r in db.query(models.AccountingTaxProfile).all() if mine(r.entity)]
            rows = [_return(r) for r in db.query(models.AccountingTaxReturn).filter(models.AccountingTaxReturn.year.in_([year, year - 1])).all() if mine(r.entity)]
            lines = [{**_line(r), "form": r.form} for r in db.query(models.AccountingTaxLine).filter(models.AccountingTaxLine.form.in_(list(tax_forms.FORMS))).all() if not r.entity or mine(r.entity)]
            return {"year": year, "profiles": profiles, "returns": [r for r in rows if r["year"] == year], "before": [r for r in rows if r["year"] == year - 1], "lines": lines}
        finally:
            db.close()
    return await asyncio.to_thread(_load)


class ProfileBody(BaseModel):
    form: str
    book: str = ""
    activity: str = ""
    state: str = ""
    yearEnd: str = ""


@router.put("/profiles/{code}")
async def save_profile(code: str, body: ProfileBody, scope: dict = Depends(entity_scope), _editor: dict = Depends(require_module_grant("accounting", "editor"))):
    code = _code(code)
    state, end = body.state.strip().upper(), body.yearEnd.strip()
    if body.form not in tax_forms.FILES:
        raise HTTPException(status_code=400, detail="Pick the form this company files.")
    if body.book not in tax_forms.BOOKS or body.activity not in tax_forms.ACTIVITIES:
        raise HTTPException(status_code=400, detail="Pick Cash or Accrual, and rent or business.")
    if state and not re.fullmatch(r"[A-Z]{2}", state):
        raise HTTPException(status_code=400, detail="Use the state's two letters.")
    if end and not _MMDD.fullmatch(end):
        raise HTTPException(status_code=400, detail="The tax year ends on the last day of a month.")
    await _check_write(scope, code)
    me = scope["user"]["email"].lower()

    def _save():
        db = SessionLocal()
        try:
            row = db.get(models.AccountingTaxProfile, code)
            if row is None:
                row = models.AccountingTaxProfile(entity=code)
                db.add(row)
            row.form, row.book, row.state = body.form, body.book, state
            row.activity = (body.activity or "rental") if body.form == "form_1065" else ""
            row.year_end = "" if end == "12-31" else end
            row.set_by, row.set_at = me, _now()
            db.commit()
            return _profile(row)
        finally:
            db.close()
    return await asyncio.to_thread(_save)


class NoteBody(BaseModel):
    key: str
    text: str = ""
    done: bool = False


class ReturnBody(BaseModel):
    rev: int = 0                          # the rev this was read with; 0 = nothing saved yet
    form: str = ""
    cpa: Optional[dict] = None            # the CPA's lines ({} takes the return off again)
    source: str = ""
    snapshot: Optional[dict] = None
    note: Optional[NoteBody] = None
    estimates: Optional[dict] = None


@router.put("/{code}/{year}")
async def save_return(code: str, year: int, body: ReturnBody, scope: dict = Depends(entity_scope), _editor: dict = Depends(require_module_grant("accounting", "editor"))):
    """Save one part of a company's year: only what is sent changes."""
    code, year = _code(code), _year(year)
    cpa = None if body.cpa is None else _figures(body.cpa, _LINE, 200, "lines of the return")
    if cpa and body.form not in tax_forms.FORMS:
        raise HTTPException(status_code=400, detail="Pick the form this return is on.")
    snapshot = None if body.snapshot is None else _figures(body.snapshot, _ACCOUNT, 2000, "accounts")
    estimates = None if body.estimates is None else _figures(body.estimates, _LINE, 200, "lines of the return")
    if body.note is not None and not _NOTE.fullmatch(body.note.key):
        raise HTTPException(status_code=400, detail="That is not one of the questions.")
    text = _words(body.note.text, 2000) if body.note else ""
    source = _words(body.source, 200)
    await _check_write(scope, code)
    me = scope["user"]["email"].lower()

    def _save():
        db = SessionLocal()
        try:
            row = db.query(models.AccountingTaxReturn).filter(models.AccountingTaxReturn.entity == code, models.AccountingTaxReturn.year == year).with_for_update().first()
            if row is None:
                row = models.AccountingTaxReturn(id=str(uuid.uuid4()), entity=code, year=year, cpa={}, snapshot={}, notes={}, estimates={}, rev=0)
                db.add(row)
            # A note is its own small thing and never overwrites another's; the numbers are guarded.
            elif (cpa is not None or estimates is not None) and body.rev != (row.rev or 1):
                raise HTTPException(status_code=409, detail="Someone else saved this return a moment ago. Open it again to see their numbers.")
            now = _now()
            if cpa is not None:
                row.cpa, row.form, row.snapshot = cpa, body.form if cpa else "", (snapshot or {}) if cpa else {}
                row.cpa_source, row.cpa_by, row.cpa_at = (source or "Typed", me, now) if cpa else ("", "", "")
            if estimates is not None:
                row.estimates = estimates
            if body.note is not None:
                notes = dict(row.notes or {})
                if text or body.note.done:
                    notes[body.note.key] = {"text": text, "done": bool(body.note.done), "by": me, "at": now}
                else:
                    notes.pop(body.note.key, None)
                row.notes = notes
            row.rev = (row.rev or 0) + 1
            row.updated_by, row.updated_at = me, now
            try:
                db.commit()
            except IntegrityError:
                db.rollback()
                raise HTTPException(status_code=409, detail="Someone else saved this return a moment ago. Open it again to see their numbers.")
            return _return(row)
        finally:
            db.close()
    return await asyncio.to_thread(_save)
