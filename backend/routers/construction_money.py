"""A job's Money tab (Neil, 11/03/2026, plan phase 4) - the routes.

The rules are construction_money.py; the books are read ONLY through the
accounting proxy (routers/accounting._acct_get -> the accounting app's
/api/internal/*, async httpx in a thread, the 5-minute cache) with the
caller's entity access applied exactly as on Reports (`allowed_entities` +
`_with_children`; one entity travels as `location`). Nothing here touches
the accounting database or writes to the books. Every figure is the accrual
book (the accounting app's default - the drill-downs ask for it by name).

Database reads run in SYNC dependencies (FastAPI's threadpool) and writes in
asyncio.to_thread, so no query ever sits on the event loop (CLAUDE.md, the
Aug 2 freeze); the async handlers only await the accounting app.

WHO (Neil, 12/29/2026): what Nexus keeps - the budget lines, the commitments,
the labor codes - is the job's managers' who may see its cost
(construction_money.cost_gate), with no tier floor and no Accounting grant.
What is read from the books - actual cost, billed to date, the client side,
mapping a job to its Project-Job - still needs the Accounting grant and the
job's entity inside the caller's entity access; without it the answer says
`books: {allowed: false, reason}` and those figures are null.

  GET  /construction/projects/{id}/money   the tab (or {allowed: false})
  GET  /construction/money/flags            Over Budget per job, dashboard cards
  GET  /construction/books/projects         the Edit Job picker: Project-Job codes
  PUT  /construction/projects/{id}/books    map the job to a code and an entity
  GET  /construction/spend-jobs             jobs a request may be tagged with
  POST /construction/projects/{id}/commitments          a subcontract or PO (Round Two item 8)
  PATCH /construction/commitments/{id}                  edit; a new amount needs a reason
  POST /construction/commitments/{id}/waivers           a lien waiver received
  POST /construction/commitments/{id}/waivers/{w}/remove
  GET  /construction/projects/{id}/cost-codes           the commitment's cost code picker (Round Three)
"""
from __future__ import annotations

import asyncio
import re
import uuid
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy.orm import Session

import construction_budget
import construction_company
import construction_money as money
import models
from auth import get_current_user
from database import get_db
from routers import accounting as acct
from construction_field import is_day
from routers import construction as _cx
from routers.construction import _log_activity, _may_review, _may_see_cost, _project, _visible_projects, now_iso

router = APIRouter(prefix="/construction", tags=["Construction"],
                   dependencies=[Depends(get_current_user)])

_CODE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9 _.\-/]{0,59}$")


def _lock_job(db: Session, project_id: str) -> None:
    """One at a time for what a job numbers or keeps one of (a commitment's
    number, a budget line per cost code, one draft draw): taken before the
    rows are read, held to the commit (12/27/2026)."""
    P = models.ConstructionProject
    db.query(P.id).filter(P.id == project_id).with_for_update().first()


def _today(db: Session, p) -> str:
    """The jobsite's own today (its zone, else its company's team zone)."""
    return construction_company.local_today(db, p).isoformat()


REPORTS_ONLY = "You receive this job's published weekly reports."


def _may_read_field(db: Session, user: dict, p) -> bool:
    """routers/construction._may_read_field (12/29/2026: an executive who is
    an outside guest gets the published weekly reports only), read at call
    time so this file loads whether or not that rule is in yet."""
    fn = getattr(_cx, "_may_read_field", None) or _cx._may_read
    return bool(fn(db, user, p))


def _us(day) -> str:
    """MM/DD/YYYY of a stored day, for words people read."""
    from construction_changes import _us as us
    return us(day)


def _link(p) -> dict:
    return {"project": (getattr(p, "intacct_project_id", "") or ""), "entity": (getattr(p, "intacct_entity", "") or "")}


async def _entity_ok(allowed, entity: str) -> bool:
    """Is `entity` inside the caller's accounting entity access (None = all)?"""
    if allowed is None:
        return True
    if not allowed or not entity:
        return False
    return entity in await acct._with_children(set(allowed))


def _books(user: dict, db: Session) -> dict:
    """{allowed, reason, entities}: may the caller read figures from the
    books at all (the Accounting grant), and the entities they are limited to
    (None = every one). `entities` is read only for someone who holds the
    grant - without it "no rows" would read as "every entity"."""
    why = money.books_gate(db, user)
    return {"allowed": not why, "reason": why, "entities": acct.allowed_entities(user, db) if not why else set()}


async def _books_for(books: dict, entity: str) -> dict:
    """The books answer for one job: {allowed, reason} once its entity is
    checked against the caller's entity access. A job that is not mapped
    books nowhere, so there is nothing to refuse."""
    if not books["allowed"]:
        return {"allowed": False, "reason": books["reason"]}
    if entity and not await _entity_ok(books["entities"], entity):
        return {"allowed": False, "reason": money.BOOKS_ENTITY}
    return {"allowed": True, "reason": ""}


async def _entity_name(entity: str) -> str:
    try:
        data = await acct._acct_get("/api/internal/reports/locations", {})
    except HTTPException:
        return ""
    for e in data.get("entities") or []:
        if e.get("code") == entity:
            return e.get("name") or ""
    return ""


async def _chart() -> dict | None:
    """The chart of accounts (bank_kind, category, group per account) that
    decides which asset accounts are capitalized cost - read through the
    proxy's 5-minute cache; None when the accounting app has no chart route
    (the rules fall back to titles)."""
    try:
        data = await acct._acct_get("/api/internal/accounts", {"status": "all"})
    except HTTPException:
        return None
    raw = data.get("accounts") if isinstance(data.get("accounts"), list) else data.get("rows")
    return money.chart_index(raw) if isinstance(raw, list) else None


# ── The tab ─────────────────────────────────────────────────────────────────
def _money_context(project_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)) -> dict:
    """Everything the tab needs from Nexus, read in the threadpool: the gate,
    the mapping, the caller's books access, the tagged spend, the changes."""
    p = _project(db, project_id, user)            # 404 behind the wall
    if _cx._may_read(db, user, p) and not _may_read_field(db, user, p):
        return {"allowed": False, "reason": REPORTS_ONLY}
    why = money.cost_gate(db, user, p)
    if why:
        return {"allowed": False, "reason": why}
    changes = money.job_changes(db, p.id)
    figures = money.change_figures(changes)
    spend = money.tagged_spend(db, p.id, viewer=user.get("email") or "")
    lines = construction_budget.job_lines(db, p.id)
    manager = _may_review(db, user, p)
    books = _books(user, db)
    return {
        "allowed": True, "jobId": p.id, "link": _link(p), "currency": (p.currency or "USD").upper(),
        "asOf": _today(db, p), "booksAccess": books,
        "budget": money.budget_of(p, changes, construction_budget.total(lines)),
        "budgetLineRows": lines, "changeRows": changes,
        # The client's contract as it stands (its approved changes in it): what
        # Left to Bill is worked out from, whatever the budget is made of.
        "contract": money.contract_of(p, changes),
        # A draft is nobody's to decide yet: listed on Changes, summed apart here.
        "changes": {"rows": [c for c in changes if c["state"] != "draft"], "approved": figures["approved"],
                    "pending": figures["pending"], "draft": figures["draft"]},
        "spend": spend, "committed": money.requested_not_billed(spend, p.currency or "USD"),
        # canEdit: keeps the budget lines, the commitments and the labor codes
        # (the job's managers). canMap: maps the job to the books, which reads
        # them - a manager with Accounting access.
        "canEdit": manager, "canMap": manager and books["allowed"],
        "commitmentRows": money.job_commitments(db, p.id),
    }


async def _billed(link: dict, as_of: str, chart) -> dict:
    """What each vendor billed on the job's Project-Job (cost lines only)."""
    data = await acct._acct_get("/api/internal/reports/buckets", {
        "to": as_of, "by": "vendor", "location": link["entity"], "project": link["project"]})
    return money.billed_by_vendor(data.get("rows") or [], chart)


@router.get("/projects/{project_id}/money")
async def job_money(ctx: dict = Depends(_money_context)):
    """The job's Money: budget, requested-not-billed, actual to date (posted,
    by cost code or GL account, every figure drillable on the screen),
    approved and pending changes, and the worked-out forecast. A caller who
    may not see the job's cost gets {allowed: false, reason} - never a
    figure. One who may, without Accounting access to the job's entity, gets
    what Nexus keeps and `books: {allowed: false, reason}`: actual, the
    client side, billed to date and everything worked out from them are
    null."""
    if not ctx["allowed"]:
        return {"allowed": False, "reason": ctx["reason"]}
    access = ctx.pop("booksAccess")
    commitments = ctx.pop("commitmentRows")
    lines = ctx.pop("budgetLineRows")
    changes = ctx.pop("changeRows")
    link = ctx["link"]
    out = {**ctx, "book": "accrual", "mapped": bool(link["project"] and link["entity"]), "actual": None, "client": None,
           "booksError": ""}
    out["books"] = await _books_for(access, link["entity"] if out["mapped"] else "")
    billed = None
    if out["mapped"] and out["books"]["allowed"]:
        try:
            # Side by side (12/29/2026): four reads one after the other were
            # four waits; each is the proxy's own cached read.
            item = {"to": out["asOf"], "by": "item", "location": link["entity"], "project": link["project"]}
            vendor = {**item, "by": "vendor"}
            data, chart, name, by_vendor = await asyncio.gather(
                acct._acct_get("/api/internal/reports/buckets", item), _chart(), _entity_name(link["entity"]),
                acct._acct_get("/api/internal/reports/buckets", vendor) if commitments else asyncio.sleep(0))
            out["actual"] = money.actual_from_buckets(data.get("rows") or [], data.get("labels") or {}, chart)
            # Round Three (11/11/2026): billed to and received from the client,
            # from the same read.
            out["client"] = money.client_side(data.get("rows") or [], chart)
            link["entityName"] = name
            if commitments:
                billed = money.billed_by_vendor(by_vendor.get("rows") or [], chart)
        except HTTPException as e:
            out["booksError"] = str(e.detail)
            out["actual"], out["client"], billed = None, None, None
    out["commitments"] = money.commitments_view(commitments, billed)
    out["committedByCode"] = money.committed_by_code(commitments, billed)
    # The budget line by line, with its approved changes, Committed and Actual beside each (11/28/2026).
    out["budgetLines"] = construction_budget.view(lines, out["actual"], out["committedByCode"], changes)
    # The forecast adds what is committed and not billed yet (Round Two item 8).
    out.update(money.worked_out(
        actual=(out["actual"] or {}).get("amount") if out["actual"] else None,
        budget=out["budget"]["amount"], committed=out["committed"]["amount"] + out["commitments"]["open"],
        pending=out["changes"]["pending"]))
    # What is left to set up, in the order it is done (12/29/2026): the screen
    # lists it so nobody has to guess why a figure is empty.
    out["setup"] = _setup(out, lines, commitments)
    return out


def _setup(out: dict, lines, commitments) -> list:
    """[{key, text}] - the steps this job's Money still waits on."""
    steps = []
    if not lines and not out["budget"]["amount"]:
        steps.append({"key": "budget", "text": "Add the budget lines, or set a contract value on Edit Job."})
    if not out["mapped"]:
        steps.append({"key": "books", "text": "Map the job to its Intacct Project-Job on Edit Job to read its actual cost."
                      if out["canMap"] else "Someone with Accounting access maps the job to its Intacct Project-Job to read its actual cost."})
    if not commitments:
        steps.append({"key": "commitments", "text": "Add the subcontracts and purchase orders, so Committed is real."})
    if out["budgetLines"].get("note"):
        steps.append({"key": "codes", "text": out["budgetLines"]["note"]})
    return steps


# ── Over Budget on the dashboard cards ──────────────────────────────────────
def _flag_context(user: dict = Depends(get_current_user), db: Session = Depends(get_db)) -> dict:
    """The mapped jobs the caller may see the cost of and read the books for
    (every flag needs the actual), with each job's budget and
    requested-not-billed read in one pass."""
    books = _books(user, db)
    if not books["allowed"]:
        return {"jobs": [], "allowed": set()}
    seen = _visible_projects(db, user)
    line_totals = construction_budget.totals_by_job(db, [p.id for p in seen])
    # A job has a budget to be over once it has a contract value or budget lines.
    rows = [p for p in seen
            if _may_see_cost(db, user, p) and _may_read_field(db, user, p) and (p.contract_value or line_totals.get(p.id))
            and (p.intacct_project_id or "") and (p.intacct_entity or "")]
    committed = money.committed_by_job(db, rows)
    # One read each for every job (12/27/2026: it was two or more per job).
    by_change = money.changes_by_job(db, [p.id for p in rows])
    by_commitment = money.commitments_by_job(db, [p.id for p in rows])
    jobs = []
    for p in rows:
        changes = by_change.get(p.id, [])
        jobs.append({"id": p.id, **_link(p), "today": _today(db, p),
                     "budget": money.budget_of(p, changes, line_totals.get(p.id))["amount"],
                     "committed": committed.get(p.id, 0.0),
                     "pending": money.change_figures(changes)["pending"],
                     "commitments": by_commitment.get(p.id, [])})
    return {"jobs": jobs, "allowed": books["entities"]}


@router.get("/money/flags")
async def money_flags(ctx: dict = Depends(_flag_context)):
    """{flags: {jobId: {overBudget, overBy, actual, budget, forecast}}} for
    the mapped jobs the caller may see the money of - one ledger read per
    entity and day (by Project-Job), cached like every report. A job whose
    books cannot be read, or that books to an entity outside the caller's
    access, is left out."""
    groups: dict[tuple, list] = {}
    for j in ctx["jobs"]:
        groups.setdefault((j["entity"], j["today"]), []).append(j)
    flags = {}
    chart = await _chart() if groups else None
    # The jobs with commitments read their vendors' billing too: side by side,
    # a few at a time, not one after the other (12/27/2026).
    gate = asyncio.Semaphore(6)

    async def vendors(j):
        async with gate:
            try:
                return j["id"], await _billed(j, j["today"], chart)
            except HTTPException:
                return j["id"], None
    reach = {e: await _entity_ok(ctx["allowed"], e) for e in {k[0] for k in groups}}
    billing = dict(await asyncio.gather(*[vendors(j) for j in ctx["jobs"] if j["commitments"] and reach.get(j["entity"])]))
    for (entity, today), jobs in groups.items():
        if not reach[entity]:
            continue
        try:
            data = await acct._acct_get("/api/internal/reports/buckets", {
                "to": today, "by": "project", "location": entity,
                "project": ",".join(sorted({j["project"] for j in jobs}))})
        except HTTPException:
            continue
        cost = money.cost_by_project(data.get("rows") or [], chart)
        for j in jobs:
            actual = cost.get(j["project"], 0.0)
            committed = j["committed"]
            if j["commitments"]:
                billed = billing.get(j["id"])     # the same figure as the tab
                if billed is None:
                    continue
                committed += money.commitments_view(j["commitments"], billed)["open"]
            # The Program table (Round Two, 11/05/2026) reads the same figures
            # the Money tab shows, for the same readers.
            w = money.worked_out(actual=actual, budget=j["budget"], committed=committed, pending=j["pending"])
            flags[j["id"]] = {"overBudget": w["overBudget"], "overBy": w["overBy"],
                              "actual": round(actual, 2), "budget": j["budget"], "forecast": w.get("forecast")}
    return {"flags": flags}


# ── Mapping a job to its Project-Job code ───────────────────────────────────
def _picker_context(user: dict = Depends(get_current_user), db: Session = Depends(get_db)) -> dict:
    books = _books(user, db)
    if not books["allowed"]:
        raise HTTPException(403, "Mapping a job to the books needs Accounting access.")
    return {"allowed": books["entities"], "today": construction_company.local_today(db, None).isoformat()}


async def _codes_on_entity(entity: str, today: str, code: str = "") -> dict:
    """{code: name} of the Project-Job codes with lines on `entity`."""
    params = {"to": today, "by": "project", "location": entity}
    if code:
        params["project"] = code
    data = await acct._acct_get("/api/internal/reports/buckets", params)
    labels = data.get("labels") or {}
    return {c: labels.get(c) or "" for c in {str(r.get("bucket") or "").strip() for r in data.get("rows") or []} - {""}}


@router.get("/books/projects")
async def book_projects(entity: str = "", ctx: dict = Depends(_picker_context)):
    """What the Edit Job picker offers: the entities the caller may read and,
    for the picked entity, the Project-Job codes, each with `onEntity` (it
    has lines on that entity). Company-wide accounting access lists every
    code on the ledger (/reports/dimensions?kind=project); a caller limited
    to certain entities may not read that list (it spans every entity), so
    they get the codes already on their entity's lines - `limited: true`."""
    allowed = ctx["allowed"]
    loc = await acct._acct_get("/api/internal/reports/locations", {})
    entities = loc.get("entities") or []
    if allowed is not None:
        reach = await acct._with_children(set(allowed)) if allowed else set()
        entities = [e for e in entities if e.get("code") in reach]
    out = {"limited": allowed is not None, "entities": [{"code": e.get("code"), "name": e.get("name") or ""} for e in entities],
           "codes": [], "entity": entity}
    if not entity:
        return out
    if not await _entity_ok(allowed, entity):
        raise HTTPException(403, f"Your accounting access does not include entity {entity}.")
    on_entity = await _codes_on_entity(entity, ctx["today"])
    if allowed is None:
        data = await acct._acct_get("/api/internal/reports/dimensions", {"kind": "project"})
        out["codes"] = [{"code": v.get("code"), "name": v.get("name") or "", "lines": v.get("lines"), "onEntity": v.get("code") in on_entity}
                        for v in data.get("values") or [] if v.get("code")]
    else:
        out["codes"] = [{"code": c, "name": on_entity[c], "onEntity": True} for c in sorted(on_entity)]
    return out


class BooksIn(BaseModel):
    intacctProjectId: Optional[str] = ""
    intacctEntity: Optional[str] = ""


def _map_context(project_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)) -> dict:
    p = _project(db, project_id, user)
    if not _may_review(db, user, p):
        raise HTTPException(403, "Only a job manager can change this job.")
    why = money.money_gate(db, user, p)       # mapping reads the books: cost AND Accounting access
    if why:
        raise HTTPException(403, why)
    return {"p": p, "db": db, "user": user, "allowed": acct.allowed_entities(user, db), "today": _today(db, p)}


def _taken_by(db: Session, user: dict, p, code: str, entity: str) -> str:
    """Why this Project-Job may not be this job's: another live job on the
    entity holds it (12/29/2026: two jobs on one code each read the whole
    cost, and the Program table counted it twice). '' when it may."""
    P = models.ConstructionProject
    other = (db.query(P).filter(P.intacct_project_id == code, P.intacct_entity == entity, P.id != p.id,
                                P.deleted_at == "", P.archived.isnot(True)).order_by(P.created_at).first())
    if other is None or (other.status or "active") == "archived":
        return ""
    who = f"the job {other.name}" if _cx._may_read(db, user, other) else "another job"
    return (f"Project-Job {code} on entity {entity} is already mapped to {who}. "
            "One code is one job: give this job its own Project-Job in Intacct, or clear the other job's mapping first.")


def _save_link(db: Session, user: dict, p, code: str, entity: str, warning: str = "") -> dict:
    if code:
        _lock_job(db, p.id)
        why = _taken_by(db, user, p, code, entity)
        if why:
            raise HTTPException(409, why)
    was = _link(p)
    p.intacct_project_id, p.intacct_entity = code, entity
    p.modified_at = now_iso()
    words = f"mapped this job to Project-Job {code} on entity {entity}" if code else "cleared the job's Project-Job mapping"
    _log_activity(db, project_id=p.id, entity_kind="project", entity_id=p.id, type="edited",
                  actor_email=user["email"], detail=words)
    db.commit()
    return {"link": _link(p), "was": was, "warning": warning}


@router.put("/projects/{project_id}/books")
async def map_books(body: BooksIn, ctx: dict = Depends(_map_context)):
    """Map the job to its existing Intacct Project-Job code and the entity it
    books to (Edit Job, managers with Accounting access). The caller must
    read the entity - the one it books to now and the new one. With
    company-wide access the code must be on the books (the ledger-wide
    list); a code with no lines on the chosen entity yet saves with a
    `warning` (Money reads nothing until lines post). A caller limited to
    certain entities cannot read the ledger-wide list, so a code with no
    lines on their entity saves with a warning too. Both empty clears it."""
    p, allowed = ctx["p"], ctx["allowed"]
    code = (body.intacctProjectId or "").strip()
    entity = (body.intacctEntity or "").strip()
    was = _link(p)
    if was["entity"] and not await _entity_ok(allowed, was["entity"]):
        raise HTTPException(403, "This job books to an entity outside your accounting access.")
    if not code and not entity:
        return await asyncio.to_thread(_save_link, ctx["db"], ctx["user"], p, "", "")
    if not code or not entity:
        raise HTTPException(422, "Pick both the Project-Job and the entity it books to.")
    if not _CODE.match(code) or not _CODE.match(entity):
        raise HTTPException(422, "That is not a Project-Job code.")
    if not await _entity_ok(allowed, entity):
        raise HTTPException(403, f"Your accounting access does not include entity {entity}.")
    if allowed is None:
        data = await acct._acct_get("/api/internal/reports/dimensions", {"kind": "project"})
        known = {str(v.get("code") or "") for v in data.get("values") or []}
        if code not in known:
            raise HTTPException(422, f"Project-Job {code} is not on the books.")
    warning = ""
    if code not in await _codes_on_entity(entity, ctx["today"], code):
        warning = (f"Project-Job {code} has no lines on entity {entity} yet - Money will show nothing until costs post to it."
                   if allowed is None else
                   f"Project-Job {code} has no lines on entity {entity} yet, and your accounting access cannot check it against "
                   "the other entities. Money will show nothing until costs post to it.")
    return await asyncio.to_thread(_save_link, ctx["db"], ctx["user"], p, code, entity, warning)


# ── The job picker on a purchase request or a reimbursement ────────────────
@router.get("/spend-jobs")
def spend_jobs(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Jobs the caller may read (the company wall and the job's own lists)
    that take spend - not archived (a completed one still takes late
    receipts) - for the optional Job on a purchase request or a
    reimbursement: [{id, name, code}], the caller's own jobs first."""
    me = (user.get("email") or "").lower()
    rows = [p for p in _visible_projects(db, user) if money.taggable(p)]
    mine = lambda p: me in {(e or "").lower() for e in (p.worker_emails or []) + (p.manager_emails or [])}  # noqa: E731
    rows.sort(key=lambda p: (not mine(p), (p.status or "active") == "complete", (p.name or "").lower()))
    return {"jobs": [{"id": p.id, "name": p.name, "code": p.code or ""} for p in rows]}


# ── Commitments and lien waivers (Round Two item 8, Neil, 11/06/2026) ───────
# Kept by the job's managers who may see its cost (Neil, 12/29/2026: no
# Accounting grant - a commitment is a figure Nexus keeps). The vendor must
# be on Intacct's list (the same read as a sub); billed-to-date is the
# books' (job_money), for those who may read them.
_TITLE_MAX, _NOTE_MAX, _WAIVERS_MAX = 200, 2000, 120


def _commit_ctx(project_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)) -> dict:
    p = _project(db, project_id, user)            # 404 behind the wall
    if not _may_review(db, user, p):
        raise HTTPException(403, "Only a job manager keeps the commitments.")
    why = money.cost_gate(db, user, p)
    if why:
        raise HTTPException(403, why)
    return {"p": p, "db": db, "user": user, "books": _books(user, db), "today": _today(db, p)}


def _found_ctx(commitment_id: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)) -> dict:
    c = db.get(models.ConstructionCommitment, commitment_id)
    if c is None:
        raise HTTPException(404, "Not found")
    return {**_commit_ctx(c.project_id, user, db), "c": c}


async def _entity_gate(ctx: dict) -> None:
    """For a route that READS THE BOOKS for the job: the Accounting grant,
    and the job's entity inside the caller's entity access."""
    got = await _books_for(ctx["books"], ctx["p"].intacct_entity or "")
    if not got["allowed"]:
        raise HTTPException(403, got["reason"])


def _amount(v, what: str = "The amount") -> float:
    try:
        x = round(float(v), 2)
    except (TypeError, ValueError):
        raise HTTPException(422, f"{what} must be a number.")
    if x != x or x < 0 or x > 1_000_000_000:
        raise HTTPException(422, f"{what} must be between 0 and 1,000,000,000.")
    return x


def _retainage(v) -> float:
    x = _amount(v or 0, "Retainage")
    if x > money.MAX_RETAINAGE:
        raise HTTPException(422, f"Retainage is at most {money.MAX_RETAINAGE:g}%.")
    return x


def _file(url, project_id: str) -> str:
    from routers.construction_handover import _one_url
    return _one_url(str(url or ""), project_id)


def _dollars(v) -> str:
    return f"${float(v or 0):z,.2f}"


def _cost_code(v) -> str:
    code = (v or "").strip()
    if code and not _CODE.match(code):
        raise HTTPException(422, "That is not a cost code.")
    return code


class CommitmentIn(BaseModel):
    kind: Optional[str] = "subcontract"
    vendor_id: str
    cost_code: Optional[str] = ""
    title: Optional[str] = ""
    amount: float
    retainage_pct: Optional[float] = 0
    contract_url: Optional[str] = ""
    contract_name: Optional[str] = ""
    notes: Optional[str] = ""


def _locked(ctx: dict):
    """The commitment as it is NOW, under its lock. populate_existing: the
    request read it before its call to the accounting app, and without it the
    lock hands back that older copy (12/27/2026: a waiver was lost so)."""
    C = models.ConstructionCommitment
    return ctx["db"].query(C).filter(C.id == ctx["c"].id).with_for_update().populate_existing().first()


def _create(ctx: dict, body: CommitmentIn, vid: str, vendor_name: str) -> dict:
    db, p, me = ctx["db"], ctx["p"], (ctx["user"].get("email") or "").lower()
    C = models.ConstructionCommitment
    prefix = money.COMMIT_PREFIX[body.kind]
    _lock_job(db, p.id)
    top = 0
    for (n,) in db.query(C.number).filter(C.project_id == p.id, C.number.like(f"{prefix}-%")).all():
        try:
            top = max(top, int(str(n).split("-")[-1]))
        except ValueError:
            continue
    amount = _amount(body.amount)
    if amount <= 0:
        raise HTTPException(422, "A commitment needs an amount.")
    c = C(id=str(uuid.uuid4()), project_id=p.id, number=f"{prefix}-{top + 1:03d}", kind=body.kind, vendor_id=vid,
          vendor_name=vendor_name, title=(body.title or "").strip()[:_TITLE_MAX], original_amount=amount, amount=amount,
          retainage_pct=_retainage(body.retainage_pct), status="active", contract_url=_file(body.contract_url, p.id),
          contract_name=(body.contract_name or "").strip()[:_TITLE_MAX], waivers=[],
          notes=(body.notes or "").strip()[:_NOTE_MAX], cost_code=_cost_code(body.cost_code),
          created_by=me, created_at=now_iso(), modified_at=now_iso())
    db.add(c)
    _log_activity(db, project_id=p.id, entity_kind="commitment", entity_id=c.id, type="commitment_added", actor_email=me,
                  detail=f"{c.number} {vendor_name}: {_dollars(amount)}")
    db.commit()
    return {"ok": True, "id": c.id, "number": c.number}


@router.post("/projects/{project_id}/commitments", status_code=201)
async def add_commitment(body: CommitmentIn, ctx: dict = Depends(_commit_ctx)):
    """A subcontract or purchase order with one of Intacct's vendors."""
    if body.kind not in money.COMMIT_PREFIX:
        raise HTTPException(422, "A commitment is a subcontract or a purchase order.")
    vid = (body.vendor_id or "").strip()[:60]
    if not vid:
        raise HTTPException(422, "Pick a vendor.")
    from routers.construction_subs import _vendor
    v = await _vendor(vid)
    if v is None:
        raise HTTPException(422, f"Vendor {vid} is not on the Intacct vendor list.")
    return await asyncio.to_thread(_create, ctx, body, vid, v["displayName"] or v["name"] or vid)


class CommitmentPatch(BaseModel):
    title: Optional[str] = None
    cost_code: Optional[str] = None
    amount: Optional[float] = None
    reason: Optional[str] = ""
    retainage_pct: Optional[float] = None
    contract_url: Optional[str] = None
    contract_name: Optional[str] = None
    notes: Optional[str] = None
    status: Optional[str] = None


def _patch(ctx: dict, body: CommitmentPatch) -> dict:
    db, p, me = ctx["db"], ctx["p"], (ctx["user"].get("email") or "").lower()
    c = _locked(ctx)
    if c.status == "void":
        raise HTTPException(409, "This commitment is void.")
    if body.amount is not None:
        new = _amount(body.amount)
        if new != round(float(c.amount or 0), 2):
            reason = (body.reason or "").strip()[:300]
            if len(reason) < 3:
                raise HTTPException(422, "Say why the amount changed.")
            db.add(models.ConstructionActivity(
                id=str(uuid.uuid4()), project_id=p.id, entity_kind="commitment", entity_id=c.id,
                type="commitment_changed", actor_email=me, at=now_iso(),
                detail=f"{c.number} {_dollars(c.amount)} to {_dollars(new)}: {reason}"[:500],
                before={"amount": c.amount}, after={"amount": new, "reason": reason}))
            c.amount = new
    if body.retainage_pct is not None:
        c.retainage_pct = _retainage(body.retainage_pct)
    if body.title is not None:
        c.title = body.title.strip()[:_TITLE_MAX]
    if body.cost_code is not None:
        c.cost_code = _cost_code(body.cost_code)
    if body.contract_url is not None:
        c.contract_url = _file(body.contract_url, p.id)
    if body.contract_name is not None:
        c.contract_name = body.contract_name.strip()[:_TITLE_MAX]
    if body.notes is not None:
        c.notes = body.notes.strip()[:_NOTE_MAX]
    if body.status is not None and body.status != c.status:
        if body.status not in money.COMMIT_STATUSES:
            raise HTTPException(422, "Status is Active, Closed or Void.")
        _log_activity(db, project_id=p.id, entity_kind="commitment", entity_id=c.id, type=f"commitment_{body.status}",
                      actor_email=me, detail=f"{c.number} {c.status.title()} to {body.status.title()}")
        c.status = body.status
    c.modified_at = now_iso()
    db.commit()
    return {"ok": True, "id": c.id}


@router.patch("/commitments/{commitment_id}")
async def edit_commitment(body: CommitmentPatch, ctx: dict = Depends(_found_ctx)):
    """Edit a commitment. A new amount needs a reason (kept with before and
    after on the job's activity); Closed means it bills nothing more; Void
    takes it out of every figure. Never deleted."""
    return await asyncio.to_thread(_patch, ctx, body)


class WaiverIn(BaseModel):
    kind: str
    through_on: str
    amount: Optional[float] = 0
    received_on: Optional[str] = ""
    file_url: Optional[str] = ""
    file_name: Optional[str] = ""


def _add_waiver(ctx: dict, body: WaiverIn) -> dict:
    db, p, me = ctx["db"], ctx["p"], (ctx["user"].get("email") or "").lower()
    c = _locked(ctx)
    if c.status == "void":
        raise HTTPException(409, "This commitment is void.")
    if len(c.waivers or []) >= _WAIVERS_MAX:
        raise HTTPException(422, "This commitment holds as many waivers as it can.")
    w = {"id": str(uuid.uuid4()), "kind": body.kind, "throughOn": body.through_on,
         "amount": _amount(body.amount or 0), "receivedOn": body.received_on or ctx["today"],
         "fileUrl": _file(body.file_url, p.id), "fileName": (body.file_name or "").strip()[:_TITLE_MAX],
         "by": me, "at": now_iso()}
    c.waivers = [*(c.waivers or []), w]           # a new list, so the JSON change is seen
    c.modified_at = now_iso()
    _log_activity(db, project_id=p.id, entity_kind="commitment", entity_id=c.id, type="waiver_received", actor_email=me,
                  detail=f"{c.number} {money.WAIVER_KINDS[body.kind]} lien waiver through {_us(body.through_on)}")
    db.commit()
    return {"ok": True, "id": w["id"]}


@router.post("/commitments/{commitment_id}/waivers", status_code=201)
async def add_waiver(body: WaiverIn, ctx: dict = Depends(_found_ctx)):
    """A lien waiver received from the vendor: its kind, the day it is
    through, the amount, and the signed copy. The vendor's own (state) form
    is what is kept - Nexus never writes waiver wording."""
    if body.kind not in money.WAIVER_KINDS:
        raise HTTPException(422, "Pick the kind of waiver.")
    if not is_day(body.through_on):
        raise HTTPException(422, "Through needs a date.")
    if body.received_on and not is_day(body.received_on):
        raise HTTPException(422, "Received needs a date.")
    return await asyncio.to_thread(_add_waiver, ctx, body)


def _remove_waiver(ctx: dict, waiver_id: str) -> dict:
    db, p, me = ctx["db"], ctx["p"], (ctx["user"].get("email") or "").lower()
    c = _locked(ctx)
    ws = [dict(w) for w in (c.waivers or [])]
    hit = next((w for w in ws if w.get("id") == waiver_id and not w.get("removedAt")), None)
    if hit is None:
        raise HTTPException(404, "Not found")
    hit["removedAt"], hit["removedBy"] = now_iso(), me
    c.waivers, c.modified_at = ws, now_iso()
    _log_activity(db, project_id=p.id, entity_kind="commitment", entity_id=c.id, type="waiver_removed", actor_email=me,
                  detail=f"{c.number} waiver through {_us(hit.get('throughOn', ''))} removed")
    db.commit()
    return {"ok": True}


@router.post("/commitments/{commitment_id}/waivers/{waiver_id}/remove")
async def remove_waiver(waiver_id: str, ctx: dict = Depends(_found_ctx)):
    return await asyncio.to_thread(_remove_waiver, ctx, waiver_id)


# ── Cost codes for a commitment (Round Three item 2, 11/11/2026) ───────────
def _kept_codes(db: Session, p) -> dict:
    """{code: name} of the cost codes this job already uses in Nexus: its
    budget lines, its commitments and its labor codes."""
    out: dict = {}
    for c in (p.labor_codes or []):
        if isinstance(c, dict) and c.get("code"):
            out[str(c["code"])] = str(c.get("name") or "")
    for b in construction_budget.job_lines(db, p.id):
        if (b.cost_code or "").strip():
            out.setdefault(b.cost_code.strip(), b.label or "")
    for c in money.job_commitments(db, p.id):
        if (c.cost_code or "").strip():
            out.setdefault(c.cost_code.strip(), "")
    return out


def _codes_ctx(ctx: dict = Depends(_commit_ctx)) -> dict:
    return {**ctx, "kept": _kept_codes(ctx["db"], ctx["p"])}


@router.get("/projects/{project_id}/cost-codes")
async def job_cost_codes(ctx: dict = Depends(_codes_ctx)):
    """The cost codes (Intacct items) a budget line, a commitment or the
    labor list on this job may carry: [{code, name, onJob, kind}], codes on
    the job's own lines first. Names only - never a figure.

    Company-wide accounting access lists every item on the ledger
    (/reports/dimensions?kind=item). A caller limited to certain entities
    cannot read that list, so they get the items already on the job's
    entity's lines (`limited`). A job manager with NO Accounting access
    (Neil, 12/29/2026: they keep the budget, commitments and labor codes)
    gets the same list for the entity their own job books to, and the codes
    the job already uses. When the job's cost carries no item at all, its GL
    accounts are offered too (`kind: account`): a budget line keyed to an
    account number reads that account's cost."""
    p, books = ctx["p"], ctx["books"]
    entity = p.intacct_entity or ""
    grant = books["allowed"]
    reach = (await _books_for(books, entity))["allowed"] if grant else False
    if grant and entity and not reach:
        raise HTTPException(403, money.BOOKS_ENTITY)
    unlimited = grant and books["entities"] is None
    on_job: dict = {}
    accounts: dict = {}
    codes: dict = {}
    try:
        if entity and p.intacct_project_id:
            data = await acct._acct_get("/api/internal/reports/buckets", {
                "to": ctx["today"], "by": "item", "location": entity, "project": p.intacct_project_id})
            labels = data.get("labels") or {}
            on_job = {c: labels.get(c) or "" for c in {str(r.get("bucket") or "").strip() for r in data.get("rows") or []} - {""}}
            if not on_job:
                cost = [r for r in data.get("rows") or [] if money.is_cost_account(r, await _chart())]
                accounts = {str(r.get("account_no")): r.get("title") or "" for r in cost if r.get("account_no")}
        if unlimited:
            data = await acct._acct_get("/api/internal/reports/dimensions", {"kind": "item"})
            codes = {str(v.get("code")): v.get("name") or "" for v in data.get("values") or [] if v.get("code")}
        elif entity:
            data = await acct._acct_get("/api/internal/reports/buckets", {"to": ctx["today"], "by": "item", "location": entity})
            labels = data.get("labels") or {}
            codes = {c: labels.get(c) or "" for c in {str(r.get("bucket") or "").strip() for r in data.get("rows") or []} - {""}}
    except HTTPException:
        if grant:
            raise
        # Without Accounting access the list is a help, not the point: the
        # codes the job already uses still come back.
    for c, n in ctx["kept"].items():
        codes.setdefault(c, n)
    codes.update(on_job)
    rows = [{"code": c, "name": n, "onJob": c in on_job, "kind": "item"} for c, n in codes.items() if c not in accounts]
    rows += [{"code": c, "name": n, "onJob": True, "kind": "account"} for c, n in accounts.items()]
    rows.sort(key=lambda r: (not r["onJob"], r["kind"] != "item", r["code"]))
    return {"codes": rows, "limited": not unlimited}


# ── Labor cost codes (Round Three item 3, 11/11/2026) ──────────────────────
class LaborCodesIn(BaseModel):
    codes: list = []


def _save_labor_codes(ctx: dict, codes: list) -> dict:
    db, p = ctx["db"], ctx["p"]
    before = list(p.labor_codes or [])
    if before != codes:
        p.labor_codes = codes
        p.modified_at = now_iso()
        _log_activity(db, project_id=p.id, entity_kind="project", entity_id=p.id, type="labor_codes_set",
                      actor_email=(ctx["user"].get("email") or "").lower(),
                      detail=("labor cost codes: " + ", ".join(c["code"] for c in codes) if codes else "cleared the labor cost codes")[:500])
    db.commit()
    return {"ok": True, "laborCodes": codes}


@router.put("/projects/{project_id}/labor-codes")
async def set_labor_codes(body: LaborCodesIn, ctx: dict = Depends(_commit_ctx)):
    """The job's labor cost codes - the short list of Intacct items its crew
    picks from at punch-in: [{code, name}], at most 40, no repeats. Set by
    the job's managers who may see its cost (they pick from the job's cost
    code list, GET /cost-codes; no Accounting grant - Neil, 12/29/2026);
    [] = no cost code is offered."""
    out, seen = [], set()
    for c in (body.codes or [])[:40]:
        if not isinstance(c, dict):
            raise HTTPException(422, "Each labor code is a code and a name.")
        code = _cost_code(c.get("code"))
        if not code or code in seen:
            continue
        seen.add(code)
        out.append({"code": code, "name": " ".join(str(c.get("name") or "").split())[:120]})
    return await asyncio.to_thread(_save_labor_codes, ctx, out)
