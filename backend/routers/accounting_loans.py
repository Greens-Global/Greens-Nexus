"""Accounting -> Loans & Financing (Neil and Charmi, 10/02: "Nothing has been
done on Loans & Financing for me to review").

The loans table (fin_loans, in the accounting database, kept through the
dashboard's row-save) was empty on production, so every loan screen opened
blank. This router fills it FROM THE LEDGER and gives the owners a review:

  + Add > From the Ledger  every ACTIVE entity the caller may read (or the
                           ones picked), its balance sheet as of today, and
                           one proposed loan per liability account whose
                           title says loan, mortgage, note payable, line of
                           credit, financing, names a lender, or is owed to
                           another entity (intercompany). Tick + Create writes
                           fin_loans rows through the same upsert Data > Loans
                           uses, with balance_source 'ledger' - nothing typed.
                           Re-running proposes only what is missing.
  + Add > Manual           a loan that is not in Intacct: lender, entity,
                           loan number, original principal, balance, rate,
                           maturity, monthly payment, Internal / External.
  Review                   per loan, for the period shown: the balance owed
                           as of its last day, principal paid (the DEBITS to
                           the loan's liability account in the period), the
                           interest paid (the loan's own interest expense
                           account), debt service, the property's trailing-12
                           NOI and DSCR against the covenant minimum (1.35
                           unless typed - Charmi, 09/25).

Oct 6 (Charmi and Neil, 10/03-10/04 feedback):
  - "I added a few of the loans and they do not show up": the review was
    cached per person for five minutes in THIS worker. A loan added under
    Data > Loans (another router), or a create served by another worker,
    left the cached "no loans" answer standing. The review is no longer
    cached as a whole - only the ledger reads under it are (accounting.
    _acct_get, five minutes), and the loan list is read fresh every time.
  - Principal and interest come from the ledger per loan: principal = the
    debits to the loan's liability account in the period; interest = the
    net debits to ITS interest expense account - wired by hand on the loan,
    or matched by the words and numbers the two account titles share
    ("RJK - F&M - 6870 - (Mortgage)" <-> "RJK - F&M - 6870 Interest"). Only
    an entity's leftover interest accounts are shared, by balance, among
    the loans no account matched; the screen says which (wired / matched /
    shared).
  - Pulled as of today by default; a ledger loan whose balance is zero as of
    the date (paid off) or any loan marked inactive is "closed" (a manual
    loan only when marked inactive - its typed balance may just be blank) and the screen
    hides it unless Customize > Show Closed Loans. A loan whose account has
    never been used in its entity is NOT closed - it is shown with "Check
    the wiring" (hiding it would be the same "it does not show up" again).
  - Intercompany: "Due to <entity>", intercompany / related-party / officer
    and shareholder payables are loans (internal), with or without a loan
    word.
  - The scan reads ACTIVE entities only - the historical ones ("(H)" in the
    name or an H before the number, the Reports EntitiesPicker's rule) are
    left out unless asked for - and only the entities picked, when any are.
  - Balances are shown as the positive amount owed; a liability with a debit
    balance is flagged for a hover note, never flipped.
  - Original principal: the first credit on the loan's account (an opening
    balance entry counts), typed over when the ledger does not have it.
    Nexus keeps that, the interest account, Internal / External and the
    Egnyte folders in accounting_loan_settings - fin_loans takes no new
    columns from Nexus.

Every figure comes through the accounting app's internal API (routers/
accounting.py is the reference): balance sheet, trial balance and the ledger
search per entity, the dashboard's tables op for the loan rows. Nexus never
opens the accounting database. A person limited to certain entities (Neil,
Sep 25) sees only the loans of those entities; every ledger read goes
through `_limit`.

Live run, 10/02 (317 entities, 811 liability accounts):
  - Credit cards ("OSM - Capital One - 5431" on 22603) matched on the lender's
    name. A lender-name-only match now counts only from GL 25000 up (the
    long-term range: 26xxx mortgages, 27xxx LOC / auto / credit union loans);
    a 2xxxx below that needs a loan word.
  - The ledger sends every amount as debits less credits: a mortgage owed is
    NEGATIVE (GE Five Star 26013 = -11,245,000), a positive liability is a
    debit balance (Golden 1 26023 = +14,500,000). `owed` = -amount.
  - A parent entity rolls its children up ("(AM) (G) 910 S. El Camino Real"
    = 12027-1 + 12027-2), so the same loan was proposed twice. Only LEAF
    entities are scanned.
  - 105 s is more than one request may take (Azure drops it at 230 s): the
    scan is a background job on the request's loop - the first GET starts it
    and answers 202 with the progress, later GETs the same until the result
    (kept 30 minutes, cleared on create); a failed job answers 424 once and
    the next GET starts it again.
"""
import asyncio
import calendar
import contextvars
import json
import math
import os
import re
import time
import uuid
from collections import defaultdict
from datetime import date, datetime, timedelta, timezone
from typing import Any, Callable, Optional
from urllib.parse import urlparse

import httpx
from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import JSONResponse
from pydantic import BaseModel
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

import acct_store
import company_time
import database
import loan_guarantees
import loan_collateral
import loan_officer
import loan_prepayment
import models
from auth import require_module_grant
from database import get_db
from entry_edit import us_day
from routers import accounting, accounting_compensation, accounting_dashboard
from routers.accounting import _csv, _limit, entity_scope
from services import egnyte as egnyte_svc

router = APIRouter(prefix="/accounting/loans", tags=["Accounting"], dependencies=[Depends(require_module_grant("accounting", "viewer"))])
_edit = require_module_grant("accounting", "editor")

DEFAULT_COVENANT = 1.35
_MONTH = re.compile(r"^\d{4}-\d{2}$")
_DATE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_GL = re.compile(r"^[\w.\-]{1,40}$")
_RESULT_TTL = 1800.0       # a finished scan job
_PARTIAL_TTL = 60.0        # a scan with entities not read: shown, then re-run
_FIRST_TTL = 6 * 3600.0    # the first credit on a loan's account barely ever changes
_FIRST: dict[tuple, tuple[float, Optional[dict]]] = {}
LENDER_ONLY_MIN_GL = 25000
# Ledger reads in flight at once - one semaphore PER EVENT LOOP (a module-level
# asyncio.Semaphore binds to the first loop that waits on it and then raises
# "bound to a different event loop" from any other; TestClient runs each
# request on its own loop, a worker restart does the same) and per size: a
# request reads 4 at a time, a background scan job 8.
_PARALLEL: contextvars.ContextVar[int] = contextvars.ContextVar("acct_scan_parallel", default=4)
_SEMS: dict[tuple[int, int], asyncio.Semaphore] = {}


def _sem() -> asyncio.Semaphore:
    loop = asyncio.get_running_loop()
    key = (id(loop), _PARALLEL.get())
    sem = _SEMS.get(key)
    if sem is None:
        for k in [k for k in _SEMS if k[0] != id(loop)]:
            _SEMS.pop(k, None)
        sem = _SEMS[key] = asyncio.Semaphore(key[1])
    return sem


async def gather_tolerant(makers: list, what: list, empty, on_done: Optional[Callable[[], None]] = None):
    """Run the reads together. `makers` are zero-argument callables that
    build the coroutine, so a read that fails can be retried once; one that
    fails twice is answered with `empty` and a note. One entity the
    accounting app drops (10/02: it closed a connection mid-scan of 317
    entities) must not take the whole screen down with it. `on_done` is
    called once per read as it settles (the job's progress)."""
    notes: list[str] = []

    async def one(i: int):
        try:
            try:
                return await makers[i]()
            except Exception:  # noqa: BLE001 - retried once
                return await makers[i]()
        except Exception as e:  # noqa: BLE001 - the note carries the reason
            notes.append(f"{what[i] if i < len(what) else 'a read'}: {getattr(e, 'detail', None) or e.__class__.__name__}")
            return empty() if callable(empty) else empty
        finally:
            if on_done:
                on_done()

    out = list(await asyncio.gather(*[one(i) for i in range(len(makers))]))
    return out, notes


# ── Scan jobs (both scans: loans and leases) ────────────────────────────────
class ScanJob:
    """One background scan: started on the request's loop, polled by later
    requests. `done` / `total` count entities."""

    def __init__(self, key: tuple):
        self.key = key
        self.done = 0
        self.total = 0
        self.started_at = datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
        self.loop = asyncio.get_running_loop()
        self.task: Optional[asyncio.Task] = None
        self.result: Optional[dict] = None
        self.error: Optional[str] = None
        self.status = 424            # what a failed job answers with; a 503 (not configured) stays a 503
        self.finished: Optional[float] = None
        self.cacheable = True

    def tick(self) -> None:
        self.done += 1

    def progress(self) -> dict:
        return {"scanning": True, "done": self.done, "total": self.total, "startedAt": self.started_at}

    def failed(self) -> bool:
        return bool(self.error) or self.loop.is_closed() or bool(self.task and self.task.done() and self.result is None)

    def expired(self, now: float) -> bool:
        return self.result is not None and now - (self.finished or 0) >= (_RESULT_TTL if self.cacheable else _PARTIAL_TTL)


_JOBS: dict[tuple, ScanJob] = {}
_INTERRUPTED = "The ledger scan was interrupted - open again to start it over."
# Neil's review (Oct 20): a job (with its whole scan result) was dropped only
# when the same user asked the same scan again, so results per user x as-of x
# entity pick piled up. Expired jobs go whenever a job starts, and at most
# this many are kept - the oldest finished (or failed) first; a running scan
# is never dropped.
_JOBS_MAX = 200


def _sweep_jobs(now: float) -> None:
    for k in [k for k, j in _JOBS.items() if j.expired(now)]:
        _JOBS.pop(k, None)
    if len(_JOBS) < _JOBS_MAX:
        return
    for k in [k for k, j in _JOBS.items() if j.result is not None or j.failed()]:
        if len(_JOBS) < _JOBS_MAX:
            break
        _JOBS.pop(k, None)


def scan_job(key: tuple, run: Callable[[ScanJob], Any]) -> ScanJob:
    """The job for `key`: the finished one while its result is fresh, the
    running one, or a new one started now (`run(job)` is awaited on this
    loop and must set job.total and call job.tick()). A failed job raises
    424 with the reason ONCE and is forgotten, so the next call starts over."""
    now = time.monotonic()
    job = _JOBS.get(key)
    if job and job.expired(now):
        _JOBS.pop(key, None)
        job = None
    if job and job.result is None and job.failed():
        _JOBS.pop(key, None)
        raise HTTPException(status_code=job.status, detail=job.error or _INTERRUPTED)
    if job:
        return job
    job = ScanJob(key)

    async def runner():
        _PARALLEL.set(8)
        try:
            job.result = await run(job)
            job.finished = time.monotonic()
        except Exception as e:  # noqa: BLE001 - the job carries the reason
            job.error = str(getattr(e, "detail", None) or f"{e.__class__.__name__}: {e}")
            if isinstance(e, HTTPException) and e.status_code == 503:
                job.status = 503

    job.task = asyncio.create_task(runner())
    _sweep_jobs(now)
    _JOBS[key] = job
    return job


async def scan_result(key: tuple, run: Callable[[ScanJob], Any]) -> dict:
    """The scan's result, waiting for the job when it is still running (the
    create routes, right after the dialog showed the table)."""
    job = scan_job(key, run)
    if job.result is None and job.task is not None:
        await asyncio.shield(job.task)
    if job.result is None:
        _JOBS.pop(key, None)
        raise HTTPException(status_code=job.status, detail=job.error or _INTERRUPTED)
    return job.result


def forget_jobs(email: str, kind: str) -> None:
    for k in [k for k in _JOBS if k[0] == email and k[1] == kind]:
        _JOBS.pop(k, None)


def leaf_entities(entities: list[dict]) -> tuple[list[dict], int]:
    """(the leaf entities, how many parents were left out). An entity is a
    parent when another entity's parent_code is its code or another code
    starts with "<code>-" (Intacct's child-code convention, the same rule as
    accounting._with_children); its figures roll up from the children, so
    scanning it too would propose everything twice."""
    codes = {e["code"] for e in entities}
    parents: set[str] = set()
    for e in entities:
        if e.get("parent_code") in codes:
            parents.add(e["parent_code"])
        for c in codes:
            if c != e["code"] and e["code"].startswith(f"{c}-"):
                parents.add(c)
    return [e for e in entities if e["code"] not in parents], len(parents)


# Historical entities (Charmi, 10/04: "Set Up From the Ledger reads 279
# entities"): the Reports EntitiesPicker's rule (reportModel.isHistoricalEntity)
# - "(H)" in the name or an H before the number (H12001). Their books are
# closed; scanning them is most of the wait and all of the old loans.
_HIST = re.compile(r"\(\s*h\s*\)", re.I)


def is_historical(e: dict) -> bool:
    return bool(_HIST.search(e.get("name") or "")) or bool(re.match(r"^h\d", e.get("code") or "", re.I))


def active_entities(entities: list[dict], historical: bool = False) -> tuple[list[dict], int]:
    """(the entities to read, how many historical ones were left out)."""
    if historical:
        return list(entities), 0
    keep = [e for e in entities if not is_historical(e)]
    return keep, len(entities) - len(keep)


def _r2(v) -> float:
    return round(float(v or 0) + 0.0, 2)


def _num(v) -> float:
    try:
        return float(v or 0)
    except (TypeError, ValueError):
        return 0.0


# ── Which liability accounts are loans ───────────────────────────────────────
# A loan is a liability whose title or number says so (loan, mortgage, note
# payable, line of credit, LOC, HELOC, financing, promissory, borrowing) or
# names a lender (F&M, Citi, Chase, BofA, Wells, SBA, PNC, US Bank, a bank or
# credit union, EIDL / PPP) - but a lender's name ALONE counts only from GL
# 25000 up, the long-term range (26xxx mortgages, 27xxx LOC / auto / credit
# union loans seen live): "OSM - Capital One - 5431" on 22603, "GC - Chase -
# 2305" on 22301 and "US Bank - Amazon - 4863" on 22114 are credit cards.
# Working-capital and payroll balances are never loans, whatever else the
# title says, unless it says "loan": accounts payable, credit cards, payroll,
# accrued, deferred, unearned, security and customer deposits, clearing /
# suspense.
#
# Oct 6 (Charmi: "intercompany loans are missing"): money owed to another
# entity - "Due to <entity>", intercompany, related party, shareholder,
# member, officer, affiliate - is an INTERCOMPANY loan with or without a loan
# word (it used to need one, which dropped every "Due to" account).
LOAN_WORDS = re.compile(r"\bloans?\b|mortgage|notes? payable|\bn/p\b|\bnotes\b|line of credit|\bloc\b|heloc|financ|promissory|borrow|\bcredit line\b|\bdebt\b")
# Oct 22 (Charmi, "Add Loans From the Ledger: not all loans show"): the
# long-term debt range of the chart (26xxx mortgages, 27xxx LOC / auto / credit
# union loans) is loans by its NUMBER. A mortgage titled only with its lender
# and property ("Calle Boveda - Pacific Premier - 4410") has no loan word and
# a lender the name list does not know, so it was never proposed. Working
# capital titles (_NEVER) still stay out.
LONG_TERM_DEBT = (26000, 27999)
LENDER_NAMES = [
    (re.compile(r"\bf\s*&\s*m\b|farmers\s*&?\s*merchants"), "F&M Bank"),
    (re.compile(r"\bciti\b|citibank|citizens"), "Citi"),
    (re.compile(r"\bchase\b|jpmorgan|jp morgan"), "Chase"),
    (re.compile(r"\bbofa\b|bank of america|\bboa\b"), "Bank of America"),
    (re.compile(r"wells"), "Wells Fargo"),
    (re.compile(r"\bsba\b|\beidl\b|\bppp\b"), "SBA"),
    (re.compile(r"\bpnc\b"), "PNC"),
    (re.compile(r"us bank|u\.s\. bank"), "US Bank"),
    (re.compile(r"first citizens"), "First Citizens"),
    (re.compile(r"capital one"), "Capital One"),
    (re.compile(r"credit union"), "Credit Union"),
    (re.compile(r"\bbank\b"), "Bank"),
]
_LENDER_ANY = re.compile("|".join(rx.pattern for rx, _ in LENDER_NAMES))
_NEVER = re.compile(r"accounts payable|\ba/p\b|credit card|\bamex\b|\bvisa\b|mastercard|discover|payroll|withh|accrued|deferred|unearned|security deposit|customer deposit|tenant deposit|sales tax|tax payable|clearing|suspense|garnish")
# Never a loan even when a loan word is in the title: the interest owed on one
# is an accrual ("HELOC Interest Payable" on 25011, live 10/02).
_NEVER_EVEN_WITH_LOAN_WORD = re.compile(r"interest payable|accrued interest|interest accru|current portion")
_INTERCO = re.compile(r"intercompany|inter-company|\bi/c\b|due to|\bdue from\b|related part|shareholder|member loan|\bmember\b|officer|affiliate")
_STRIP = re.compile(r"\b(loans?|payable|mortgage|notes?|n/p|line of credit|loc|heloc|financing|equipment|promissory|intercompany|inter-company|due|from|to|the|a|an|of|-|–|:)\b", re.I)
LOOKED_FOR = ["Loan", "Mortgage", "Note Payable / Notes", "Line of Credit / LOC / HELOC", "Financing / Promissory / Borrowing / Debt",
              "Due to another entity / Intercompany / Related Party", "any account numbered 26000 - 27999 (long-term debt)",
              "a lender's name (F&M, Citi, Chase, BofA, Wells Fargo, SBA, PNC, US Bank, a bank or credit union)"]


def classify_loan_account(section: str, code: str, title: str, entity_names: Optional[dict] = None, own_code: str = "") -> Optional[dict]:
    """None when the account is not a loan; else {"kind": external | intercompany,
    "lender": a guess from the title}. `entity_names` is {code: name} of every
    entity, to spot a title that names another entity."""
    if section != "liability":
        return None
    t = (title or "").strip()
    low = t.lower()
    says_loan = bool(LOAN_WORDS.search(low))
    if _NEVER_EVEN_WITH_LOAN_WORD.search(low) or (_NEVER.search(low) and not says_loan):
        return None
    names_entity = ""
    for ecode, ename in (entity_names or {}).items():
        if ecode == own_code or not ename:
            continue
        key = ename.lower().replace(", llc.", "").replace(", llc", "").replace(", inc.", "").replace(", inc", "").strip()
        if len(key) >= 4 and key in low:
            names_entity = ename
            break
    interco = bool(_INTERCO.search(low)) or bool(names_entity)
    lender = ""
    for rx, name in LENDER_NAMES:
        if rx.search(low):
            lender = name
            break
    if lender in ("Bank", "Credit Union"):
        lender = _guess_lender(t) or lender      # "City National Bank - Gr. FLP LOC": the bank's own name
    if interco:
        return {"kind": "intercompany", "lender": names_entity or lender or _guess_lender(t)}
    if not says_loan:
        n = _gl_number(code)
        in_debt_range = n is not None and LONG_TERM_DEBT[0] <= n <= LONG_TERM_DEBT[1]
        if not in_debt_range and (not _LENDER_ANY.search(low) or n is None or n < LENDER_ONLY_MIN_GL):
            return None
    return {"kind": "external", "lender": lender or _guess_lender(t)}


def _gl_number(code: str) -> Optional[int]:
    m = re.match(r"\d+", (code or "").strip())
    return int(m.group()) if m else None


def _guess_lender(title: str) -> str:
    """What is left of a title once the loan words are taken out."""
    rest = _STRIP.sub(" ", title)
    rest = re.sub(r"[#\d]+", " ", rest)
    rest = re.sub(r"\s+", " ", rest).strip(" -:")
    return rest[:60]


# ── Which expense account carries a loan's interest ─────────────────────────
# Oct 6 (Charmi: "interest = the matching interest expense account per
# loan"). The entity's interest expense accounts are its cost accounts with
# "interest" in the title (not interest income). A loan takes the one whose
# title shares the most distinctive words and numbers with the loan's own
# account title, lender and number - the bank, the last four digits, the
# property's initials ("RJK - F&M - 6870 - (Mortgage)" <-> "RJK - F&M - 6870
# Interest"). A tie is no match: guessing between two equal candidates is how
# the wiring went wrong.
_INTEREST = re.compile(r"interest")
_NOT_INTEREST_EXPENSE = re.compile(r"income|receivable|revenue|earned")
_TOKEN = re.compile(r"[a-z0-9&]+")
_GENERIC = {"interest", "expense", "expenses", "exp", "int", "loan", "loans", "mortgage", "note", "notes", "payable", "the", "and", "of", "on",
            "to", "from", "for", "line", "credit", "loc", "heloc", "long", "term", "short", "current", "portion", "financing", "bank", "paid",
            "pmt", "payment", "payments", "mtg", "llc", "inc", "co"}


def _tokens(*texts: str) -> set[str]:
    out: set[str] = set()
    for t in texts:
        for w in _TOKEN.findall((t or "").lower()):
            w = w.strip("&")
            if len(w) >= 2 and w not in _GENERIC:
                out.add(w)
    return out


def interest_candidates(tb: dict[str, dict]) -> dict[str, str]:
    """{GL code: title} of the interest EXPENSE accounts in a trial balance."""
    return {code: a["title"] for code, a in tb.items()
            if a.get("section") in _COSTS and _INTEREST.search((a.get("title") or "").lower()) and not _NOT_INTEREST_EXPENSE.search((a.get("title") or "").lower())}


def match_interest(loan_title: str, lender: str, loan_no: str, candidates: dict[str, str]) -> Optional[str]:
    """The candidate sharing the most words with the loan; None on a tie or nothing shared."""
    want = _tokens(loan_title, lender, loan_no)
    if not want:
        return None
    scored = []
    for code, title in candidates.items():
        common = want & _tokens(title)
        score = sum(2 if w.isdigit() and len(w) >= 3 else 1 for w in common)
        if score:
            scored.append((score, code))
    if not scored:
        return None
    scored.sort(reverse=True)
    if len(scored) > 1 and scored[0][0] == scored[1][0]:
        return None
    return scored[0][1]


# ── Ledger reads (every one through _limit) ──────────────────────────────────
async def _entities(scope: dict) -> list[dict]:
    """The entities the caller may read, with names."""
    data = await accounting._acct_get("/api/internal/reports/locations", {})
    rows = [e for e in data.get("entities") or [] if e.get("code")]
    if scope["allowed"] is None:
        return rows
    if not scope["allowed"]:
        return []
    reach = await accounting._with_children(scope["allowed"])
    return [e for e in rows if e["code"] in reach]


async def _picked(scope: dict, entities: Optional[str]) -> Optional[set[str]]:
    """The entities picked on screen with their sub-entities, or None (all).
    An entity outside the caller's limit is refused (403), never ignored."""
    codes = _csv(entities)
    if not codes:
        return None
    await _limit(scope, None, ",".join(codes))
    return await accounting._with_children(set(codes))


async def _one(scope: dict, entity: str) -> str:
    """The ONE entity a ledger read is for, checked against the caller's limit.
    Never blank: `_limit` answers a blank entity with several `locations`, and
    a read sent on without them is every company's ledger (review 12/31/2026:
    a person limited to two entities got the whole trial balance that way)."""
    location, _ = await _limit(scope, (entity or "").strip() or None, None)
    if not location or not (entity or "").strip():
        raise HTTPException(status_code=400, detail="Pick the entity.")
    return location


async def _balance_sheet(scope: dict, entity: str, asof: str) -> dict[str, dict]:
    """GL code -> {title, section, amount, owed} of one entity as of a date.
    `amount` is the ledger's figure, debits less credits for every section
    (confirmed on 15001, 10/02); `owed` is the positive amount owed for a
    liability (-amount), the amount itself elsewhere."""
    location = await _one(scope, entity)
    async with _sem():
        data = await accounting._acct_get("/api/internal/reports/balance-sheet", {"asof": asof, "location": location})
    out: dict[str, dict] = {}
    for s in data.get("sections") or []:
        if s.get("key") not in ("asset", "liability", "equity"):
            continue
        for a in s.get("accounts") or []:
            if a.get("account_no"):
                amount = _r2(a.get("amount"))
                out[str(a["account_no"])] = {"title": a.get("title") or "", "section": s["key"], "amount": amount, "owed": owed(s["key"], amount), "accountType": a.get("account_type") or ""}
    return out


def owed(section: str, amount: float) -> float:
    """What is owed on a balance sheet account: a liability's credit balance
    arrives negative, so owed = -amount; a debit balance comes out negative
    (the screen shows it as a positive figure with a hover note)."""
    return _r2(-amount) if section == "liability" else _r2(amount)


async def _trial(scope: dict, entity: str, from_: str, to: str) -> dict[str, dict]:
    """GL code -> {title, section, opening, debit, credit, closing} of one
    entity for a window: the accounting app's trial balance (opening before
    `from`, the movement inside, the closing at `to`; debits positive)."""
    location = await _one(scope, entity)
    async with _sem():
        data = await accounting._acct_get("/api/internal/reports/trial-balance", {"from": from_, "to": to, "location": location})
    out: dict[str, dict] = {}
    for r in data.get("rows") or []:
        code = str(r.get("account_no") or "").strip()
        if code:
            out[code] = {"title": r.get("title") or "", "section": r.get("section") or "", "opening": _r2(r.get("opening")),
                         "debit": _r2(r.get("debit")), "credit": _r2(r.get("credit")), "closing": _r2(r.get("closing"))}
    return out


async def _vendor_lines(scope: dict, entity: str, from_: str, to: str, vendor: str) -> dict[str, dict]:
    """GL code -> {title, section, debit, credit} of one Intacct vendor's posted
    lines in one entity for a window (Oct 22). Not the trial balance: that also
    adds up everything the vendor posted BEFORE the window, which no loan figure
    uses, and eight of them at once all passed the ledger's 8 seconds ("Not read
    this time", 12/31/2026). Read two at a time, and in halves when stopped."""
    location = await _one(scope, entity)
    data = await accounting_compensation._in_time({"from": from_, "to": to, "by": "total", "location": location, "vendor": vendor})
    return {str(r.get("account_no") or "").strip(): {"title": r.get("title") or "", "section": r.get("section") or "", "debit": _r2(r.get("debit")), "credit": _r2(r.get("credit"))}
            for r in data.get("rows") or [] if str(r.get("account_no") or "").strip()}


def _line(x: dict) -> dict:
    return {"date": str(x.get("entry_date") or "")[:10], "entryId": x.get("entry_id") or "", "entryNo": x.get("entry_no") or "", "doc": x.get("doc") or "",
            "description": x.get("description") or "", "memo": x.get("memo") or "", "account": x.get("gl_code") or "", "accountName": x.get("account_name") or "",
            "journal": x.get("journal") or "", "vendor": x.get("vendor_name") or "", "vendorId": x.get("vendor_id") or "", "debit": _r2(x.get("debit")), "credit": _r2(x.get("credit"))}


async def _lines(location: str, gl: str, from_: Optional[str], to: str, limit: int = 1000) -> dict:
    """Every posted line on one account in one entity (newest first)."""
    async with _sem():
        data = await accounting._acct_get("/api/internal/search", {"account": gl, "location": location, "from": from_, "to": to, "book": "accrual", "offset": 0, "limit": limit})
    rows = [_line(x) for x in data.get("rows") or []]
    total = int(data.get("total") or 0)
    return {"account": gl, "total": total, "debit": _r2(data.get("debit")), "credit": _r2(data.get("credit")), "lines": rows, "truncated": total > len(rows)}


async def _first_credit(scope: dict, entity: str, gl: str, to: str, given: bool = False) -> Optional[dict]:
    """The loan's original principal as the ledger has it: the FIRST credit on
    its account in its entity (the funding, or the opening balance entry); for
    a loan given, the first debit. Two reads (the count, then the oldest page)
    kept for six hours - it does not move."""
    location = await _one(scope, entity)
    # "None yet" is only true up to `to`: kept for every date, a look at 2019
    # hid the original principal of a loan funded in 2020 (review 12/31/2026).
    key, none_yet = (entity, gl, given), (entity, gl, given, to)
    now = time.monotonic()
    for hit in (_FIRST.get(key), _FIRST.get(none_yet)):
        if hit and now - hit[0] < _FIRST_TTL:
            found = hit[1]
            return found if found is None or found["date"] <= to else None
    async with _sem():
        head = await accounting._acct_get("/api/internal/search", {"account": gl, "location": location, "to": to, "book": "accrual", "offset": 0, "limit": 1})
    total = int(head.get("total") or 0)
    found = None
    if total:
        offset = max(0, total - 50)
        async with _sem():
            tail = await accounting._acct_get("/api/internal/search", {"account": gl, "location": location, "to": to, "book": "accrual", "offset": offset, "limit": 50})
        for x in reversed(tail.get("rows") or []):          # newest first: walk from the oldest
            amt = _r2(x.get("debit") if given else x.get("credit"))
            if amt > 0:
                found = {"amount": amt, "date": str(x.get("entry_date") or "")[:10], "entryId": x.get("entry_id") or ""}
                break
    _FIRST[key if found else none_yet] = (now, found)
    return found


# ── The arithmetic (pure) ────────────────────────────────────────────────────
_NON_OPERATING = re.compile(r"interest|depreciation|amortization|amortisation")
_INCOME = ("revenue", "other_income")
_COSTS = ("cogs", "expense", "other_expense")


def interest_expense(pnl: list[dict]) -> float:
    """What the entity paid in interest: its expense accounts titled Interest."""
    return _r2(sum(a["amount"] for a in pnl if a["section"] in _COSTS and _INTEREST.search(a["title"].lower())))


def noi(pnl: list[dict]) -> dict:
    """Net operating income: income less operating costs, leaving out interest,
    depreciation and amortization (they are financing and book entries, not
    the property's operation)."""
    income = _r2(sum(a["amount"] for a in pnl if a["section"] in _INCOME))
    opex = _r2(sum(a["amount"] for a in pnl if a["section"] in _COSTS and not _NON_OPERATING.search(a["title"].lower())))
    return {"income": income, "operatingExpenses": opex, "noi": _r2(income - opex)}


def pnl_from_trial(tb: dict[str, dict]) -> list[dict]:
    """A trial balance's income and cost accounts as P&L lines (income =
    credits less debits, costs = debits less credits) - the same NOI without
    a second read."""
    out = []
    for code, a in tb.items():
        if a.get("section") in _INCOME:
            out.append({"section": a["section"], "account_no": code, "title": a.get("title") or "", "amount": _r2(a["credit"] - a["debit"])})
        elif a.get("section") in _COSTS:
            out.append({"section": a["section"], "account_no": code, "title": a.get("title") or "", "amount": _r2(a["debit"] - a["credit"])})
    return out


def dscr(noi_t12: float, debt_service_t12: float) -> Optional[float]:
    """NOI over debt service for the same twelve months; None when nothing was
    serviced (a loan with no payments has no coverage to speak of)."""
    if debt_service_t12 <= 0.005:
        return None
    return round(noi_t12 / debt_service_t12, 2)


def month_bounds(month: str) -> tuple[str, str]:
    y, m = int(month[:4]), int(month[5:7])
    return f"{y}-{m:02d}-01", f"{y}-{m:02d}-{calendar.monthrange(y, m)[1]:02d}"


def shift_month(month: str, back: int) -> str:
    y, m = int(month[:4]), int(month[5:7])
    idx = y * 12 + (m - 1) - back
    return f"{idx // 12}-{idx % 12 + 1:02d}"


def _month(v: Optional[str]) -> str:
    v = (v or company_time.today().isoformat()[:7]).strip()
    if not _MONTH.match(v) or not 1 <= int(v[5:7]) <= 12:
        raise HTTPException(status_code=400, detail="month must be YYYY-MM")
    return v


def _day(v: str, what: str) -> str:
    v = (v or "").strip()
    try:
        if not _DATE.match(v):
            raise ValueError
        date.fromisoformat(v)
    except ValueError:
        raise HTTPException(status_code=400, detail=f"{what} must be a date (YYYY-MM-DD)")
    return v


MAX_RATE, MAX_MONEY = 50.0, 1e12


def check_figure(value: Optional[float], what: str, top: float = MAX_MONEY) -> None:
    """A typed figure is a real number in reach: never negative, never infinite
    (one such figure broke the Loans screen for everyone), never 625 for 6.25."""
    if value is None:
        return
    if not math.isfinite(value) or value > top:
        raise HTTPException(status_code=400, detail=f"The {what} is too high - check it." if top < MAX_MONEY else f"The {what} is too large.")
    if value < 0:
        raise HTTPException(status_code=400, detail=f"The {what} cannot be negative.")


def period(from_: Optional[str], to: Optional[str], month: Optional[str] = None) -> tuple[str, str]:
    """The window shown: a month (older callers), or from / to; by default
    this month up to TODAY (Charmi, 10/04: "pull loan data as of the current
    date")."""
    if month:
        return month_bounds(_month(month))
    t = _day(to, "to") if to else company_time.today().isoformat()
    f = _day(from_, "from") if from_ else f"{t[:8]}01"
    if f > t:
        raise HTTPException(status_code=400, detail="from must be on or before to")
    return f, t


def trailing_from(to: str) -> str:
    """The first day of the twelve months ending `to`."""
    d = date.fromisoformat(to)
    try:
        back = d.replace(year=d.year - 1)
    except ValueError:                     # 02/29
        back = d.replace(year=d.year - 1, day=28)
    return (back + timedelta(days=1)).isoformat()


# ── The loans already set up (fin_loans, through the dashboard proxy) ───────
async def _loan_rows(scope: dict, month: str) -> list[dict]:
    data = await accounting_dashboard._get("tables", {"period": month}, (scope["user"].get("email") or "?").lower() if accounting._ACCT_FRESH.get() else None)
    rows = [r for r in (data.get("tables") or data).get("loans") or [] if isinstance(r, dict)] if isinstance(data, dict) else []
    if scope["allowed"] is None:
        return rows
    reach = await accounting._with_children(scope["allowed"]) if scope["allowed"] else set()
    return [r for r in rows if (r.get("entity_code") or "") in reach]


def _set_up_key(r: dict) -> tuple[str, str]:
    return (str(r.get("entity_code") or ""), str(r.get("gl_account") or "").strip())


def _clear_tables_cache() -> None:
    """After a loan is saved, added or removed: every worker's next read must see
    it. The shared copy too (acct_store) - this cleared only this worker's memory,
    so a saved rate read back as the old one for up to ten minutes and a second
    + Add made the loan twice (review 12/31/2026). Touches files: call it in a
    thread."""
    acct_store.forget("tables")
    for k in [k for k in accounting_dashboard._CACHE if k.startswith("op=tables")]:
        accounting_dashboard._CACHE.pop(k, None)


# Two-int-form advisory lock namespace for one loan's Change Loan save (its
# own keyspace; daily_briefing and accounting_partners use others).
_LOAN_EDIT_LOCK_NS = 517309285


def _fresh_loans_sync(period: str) -> list[dict]:
    """The loans as the accounting app has them this moment, past every cache."""
    data = accounting_dashboard._get_sync({"op": "tables", "period": period})
    loans = (data.get("tables") or data).get("loans") or [] if isinstance(data, dict) else []
    return [r for r in loans if isinstance(r, dict)]


def _lock_loan(db, key: str) -> None:
    if db.bind.dialect.name == "postgresql":
        from sqlalchemy import text
        db.execute(text("SELECT pg_advisory_xact_lock(CAST(:ns AS integer), hashtext(:key))"), {"ns": _LOAN_EDIT_LOCK_NS, "key": key})


def _send(body: dict) -> dict:
    """A write to the accounting app. No answer is not a refusal: it may have
    landed, and the person has to know that before pressing the button again."""
    try:
        return accounting_dashboard._post_sync(body)
    except httpx.HTTPError:
        raise HTTPException(status_code=424, detail="The accounting app did not answer in time, so this may or may not have been saved. Refresh the loans and check before trying again.")


def _refuse_used_account(loans: list[dict], loan_id: str, entity: str, gl: str) -> None:
    """One principal account, one loan: a second active loan on it would read the
    account's whole balance and every payment again, and what is owed would
    double (review, 01/01/2027)."""
    used = next((r for r in loans if gl and str(r.get("id")) != loan_id and _set_up_key(r) == (entity, gl)
                 and r.get("is_active", True) is not False), None)
    if used:
        name = " ".join(x for x in (str(used.get("lender") or ""), str(used.get("loan_no") or "")) if x) or "another loan"
        raise HTTPException(status_code=409, detail=f"Account {gl} in entity {entity} is already the principal account of {name}. A second loan on it would count the same balance twice. "
                                                    "Leave the principal account empty and type this loan's balance.")


def _add_loan_sync(row: dict, period: str, by: str) -> str:
    """Add one fin_loans row, once: '' when added, else why it was not. The loans
    are read fresh under a lock, so two people (or two presses) cannot set up
    one account twice, and a repeat of the same add (the same id) is the same loan."""
    gl, entity = str(row.get("gl_account") or "").strip(), str(row.get("entity_code") or "")
    from_ledger = bool(row.pop("_once_per_account", False))
    db = database.SessionLocal()
    try:
        _lock_loan(db, f"add|{entity}|{gl}" if gl else f"add|{row['id']}")
        loans = _fresh_loans_sync(period)
        for r in loans:
            if str(r.get("id")) == row["id"]:
                if str(r.get("entity_code") or "") != entity:
                    raise HTTPException(status_code=409, detail="That loan is already set up. Open + New again.")
                return "same"
            if from_ledger and _set_up_key(r) == (entity, gl):
                return "already set up"
        _refuse_used_account(loans, row["id"], entity, gl)
        _send({"op": "row-save", "table": "fin_loans", "row": row, "by": by})
        db.commit()        # releases the lock
        return ""
    finally:
        db.close()


def _save_loan_fresh_sync(loan_id: str, period: str, apply: Callable[[dict], tuple[dict, bool]], by: str) -> tuple[dict, dict]:
    """Save one fin_loans row from a FRESH read: the row lives in the
    accounting app, so the lock is a transaction-scoped Postgres advisory lock
    per loan, held while the row is read (bypassing the tables cache), the
    request's fields are laid over it and the row-save is sent - two edits to
    different fields of one loan both survive, whichever worker they reach.
    No lock on SQLite (local, one process). Returns (the save's answer, the
    row sent)."""
    db = database.SessionLocal()
    try:
        _lock_loan(db, loan_id)
        fresh = next((r for r in _fresh_loans_sync(period) if str(r.get("id")) == loan_id), None)
        if not fresh:
            raise HTTPException(status_code=404, detail="Loan not found - it may have just been removed.")
        row, _ = apply(fresh)
        if _set_up_key(row) != _set_up_key(fresh):
            _refuse_used_account(_fresh_loans_sync(period), loan_id, *_set_up_key(row))
        saved = _send({"op": "row-save", "table": "fin_loans", "row": row, "by": by})
        db.commit()        # releases the lock
        return saved, row
    finally:
        db.close()


# ── What Nexus keeps per loan (accounting_loan_settings) ────────────────────
_SETTING_FIELDS = ("interest_account", "original_principal", "internal", "docs_path", "statements_path", "loan_type", "stress_excluded",
                   "loan_number", "vendor_id", "vendor_name", "recourse", "guarantors", "rate_zero", "payment_zero", "prepayment", "credit_limit", "loan_officer", "collateral")
# An Intacct vendor id ("V-00123", "FM BANK"): wired by hand under Change Loan.
_VENDOR = re.compile(r"^[\w.\-/& ]{1,60}$")
LOAN_TYPES = ("term", "line_of_credit")
_LOC = re.compile(r"line of credit|\bloc\b|heloc|credit line|\brevolv", re.I)


def guess_loan_type(*texts: str) -> str:
    """A line of credit by its words (Charmi, Oct 7: Draws only for lines of
    credit): "LOC", "line of credit", "HELOC", "credit line", "revolving" in
    the GL title (or the lender / notes); anything else is a term loan."""
    return "line_of_credit" if any(_LOC.search(t or "") for t in texts) else "term"


def loan_type_of(setting: dict, *texts: str) -> tuple[str, bool]:
    """(type, guessed): the type typed under Change Loan, else the guess."""
    typed = str((setting or {}).get("loan_type") or "")
    if typed in LOAN_TYPES:
        return typed, False
    return guess_loan_type(*texts), True


def _audit_sync(user: dict, action: str, resource_id: str, details: dict) -> None:
    db = database.SessionLocal()
    try:
        db.add(models.AuditLog(timestamp=datetime.now(timezone.utc).isoformat(timespec="seconds"), user_email=user.get("email") or "",
                               user_role=user.get("role", "") or "", action=action, resource_type="accounting_loan", resource_id=str(resource_id)[:200],
                               details=json.dumps(details, default=str)[:4000]))
        db.commit()
    finally:
        db.close()


def _settings_sync(ids: list[str]) -> dict[str, dict]:
    if not ids:
        return {}
    db = database.SessionLocal()
    try:
        rows = db.query(models.AccountingLoanSetting).filter(models.AccountingLoanSetting.loan_id.in_(ids)).all()
        return {r.loan_id: {f: getattr(r, f) for f in _SETTING_FIELDS} for r in rows}
    finally:
        db.close()


def _save_settings_sync(loan_id: str, entity: str, patch: dict, by: str) -> None:
    try:
        _write_settings_sync(loan_id, entity, patch, by)
    except IntegrityError:         # two first saves on one loan at once: the row is there now
        _write_settings_sync(loan_id, entity, patch, by)


def _write_settings_sync(loan_id: str, entity: str, patch: dict, by: str) -> None:
    db = database.SessionLocal()
    try:
        row = db.query(models.AccountingLoanSetting).filter(models.AccountingLoanSetting.loan_id == loan_id).first()
        if not row:
            row = models.AccountingLoanSetting(loan_id=loan_id, interest_account="", docs_path="", statements_path="")
            db.add(row)
        row.entity_code = entity
        for k, v in patch.items():
            setattr(row, k, v)
        row.updated_by = by
        row.updated_at = datetime.now(timezone.utc).isoformat(timespec="seconds")
        db.commit()
    finally:
        db.close()


def _egnyte_web(path: str) -> Optional[str]:
    if not path or not os.getenv("EGNYTE_DOMAIN", "").strip():
        return None
    # Encoded (Urmi, Teams 11/05/2026: the link errored): folder names carry "#", "&" and "%".
    return f"{egnyte_svc.base_url()}/app/index.do#storage/files/1{egnyte_svc._url_path(path)}"


def egnyte_folder(value: Optional[str]) -> str:
    """A folder in the company Egnyte: a /Shared/... or /Private/... path, or
    a link copied from Egnyte's address bar (...#storage/files/1/Shared/...)
    on the company's own Egnyte domain - anything else is refused."""
    s = (value or "").strip()
    if not s:
        return ""
    # 12/02/2026 (Neil: the address copied from Egnyte's web did not work): the
    # one reader in services/egnyte.py (link_path) - "%23storage" for a link
    # that travelled through Teams or Outlook, and an address copied without
    # its "https://" is still an address, never a path that "does not start
    # with /Shared".
    if re.match(r"^[\w.-]+\.egnyte\.com(/|$)", s, re.I):
        s = f"https://{s}"
    if re.match(r"^https?://", s, re.I):
        host = (urlparse(s).hostname or "").lower()
        domain = os.getenv("EGNYTE_DOMAIN", "").strip()
        own = (urlparse(egnyte_svc.base_url()).hostname or "").lower() if domain else ""
        if not own or host != own:
            raise HTTPException(status_code=400, detail=f"Paste a link to the company Egnyte{f' ({own})' if own else ''}, or the folder's path.")
        linked = egnyte_svc.link_path(s)
        if linked is None:
            raise HTTPException(status_code=400, detail="That Egnyte link is not a folder - open the folder in Egnyte and copy the address from the address bar.")
        s = linked
    p = egnyte_svc.norm(s)
    if not re.match(r"^/(shared|private)(/|$)", p, re.I):
        raise HTTPException(status_code=400, detail="An Egnyte folder starts with /Shared or /Private.")
    return p[:500]


# ── Proposals ───────────────────────────────────────────────────────────────
def _asof(month: Optional[str], asof: Optional[str]) -> str:
    if asof:
        return _day(asof, "asof")
    if month:
        return month_bounds(_month(month))[1]
    return company_time.today().isoformat()


def _scan_key(scope: dict, asof: str, picked: list[str], historical: bool) -> tuple:
    return (scope["user"]["email"], "loans", asof, ",".join(picked), bool(historical))


async def _scan(scope: dict, asof: str, picked: list[str], historical: bool, job: Optional[ScanJob] = None) -> dict:
    """The liability accounts of every ACTIVE leaf entity (the picked ones
    when any are) as of `asof`, classified. Accounts with nothing owed (the
    loans paid off long ago) are not proposed, nor historical "(H)" accounts
    unless historical is asked for."""
    all_entities = await _entities(scope)
    if picked:
        reach = await accounting._with_children(set(picked))
        all_entities = [e for e in all_entities if e["code"] in reach]
    live, historical_skipped = active_entities(all_entities, historical)
    entities, parents = leaf_entities(live)
    names = {e["code"]: e.get("name") or "" for e in all_entities}
    if job:
        job.total = len(entities)
    sheets, notes = await gather_tolerant([(lambda e=e: _balance_sheet(scope, e["code"], asof)) for e in entities],
                                          [f"{e.get('name') or e['code']} ({e['code']}) balance sheet" for e in entities], dict,
                                          on_done=job.tick if job else None)
    proposals, liabilities, paid_off = [], 0, 0
    for e, sheet in zip(entities, sheets):
        for code, a in sorted(sheet.items()):
            if a["section"] != "liability":
                continue
            liabilities += 1
            if not historical and _HIST.search(a["title"] or ""):
                continue
            hit_ = classify_loan_account(a["section"], code, a["title"], names, e["code"])
            if not hit_:
                continue
            if abs(a["owed"]) < 0.005:
                paid_off += 1
                continue
            proposals.append({"entityCode": e["code"], "entityName": names.get(e["code"]) or e["code"], "glAccount": code, "title": a["title"],
                              "balance": _r2(abs(a["owed"])), "owed": a["owed"], "debitBalance": a["owed"] < 0, "lender": hit_["lender"], "kind": hit_["kind"],
                              "internal": hit_["kind"] == "intercompany", "balanceSource": "ledger"})
    out = {"asOf": asof, "month": asof[:7], "entitiesScanned": len(entities), "parentsSkipped": parents, "historicalSkipped": historical_skipped,
           "liabilityAccounts": liabilities, "paidOff": paid_off, "proposals": proposals, "lookedFor": LOOKED_FOR,
           "notes": [f"Not read this time - {n}" for n in notes]}
    if job:
        job.cacheable = not notes   # a partial scan is shown, never kept as the answer
    return out


def _forget(email: str) -> None:
    forget_jobs(email, "loans")


def _dismissed_sync() -> dict[tuple[str, str], dict]:
    """(entity, GL) -> the removed loan (Oct 7): + Add > From the Ledger does
    not offer these again unless asked."""
    db = database.SessionLocal()
    try:
        return {(r.entity_code, r.gl_account): {"lender": r.lender or "", "by": r.dismissed_by or "", "at": r.dismissed_at or ""}
                for r in db.query(models.AccountingLoanDismissed).all()}
    finally:
        db.close()


def _undismiss_sync(keys: list[tuple[str, str]]) -> None:
    if not keys:
        return
    db = database.SessionLocal()
    try:
        for entity, gl in keys:
            db.query(models.AccountingLoanDismissed).filter(models.AccountingLoanDismissed.entity_code == entity,
                                                            models.AccountingLoanDismissed.gl_account == gl).delete(synchronize_session=False)
        db.commit()
    finally:
        db.close()


def _with_status(scan: dict, existing: list[dict], dismissed: Optional[dict] = None) -> dict:
    have = {_set_up_key(r): r for r in existing}
    dismissed = dismissed or {}
    rows = []
    for p in scan["proposals"]:
        row = dict(p)
        key = (p["entityCode"], p["glAccount"])
        cur = have.get(key)
        row["status"] = "set_up" if cur else "dismissed" if key in dismissed else "new"
        row["loanId"] = cur.get("id") if cur else None
        row["loanType"] = guess_loan_type(p.get("title") or "", p.get("lender") or "")
        if row["status"] == "dismissed":
            row["removedBy"], row["removedAt"] = dismissed[key]["by"], dismissed[key]["at"]
        rows.append(row)
    return {**scan, "proposals": rows, "setUp": sum(1 for r in rows if r["status"] == "set_up"), "missing": sum(1 for r in rows if r["status"] == "new"),
            "removed": sum(1 for r in rows if r["status"] == "dismissed")}


@router.get("/proposals")
async def proposals(month: Optional[str] = None, asof: Optional[str] = None, entities: Optional[str] = None, historical: bool = False, scope: dict = Depends(entity_scope)):
    """One proposed loan per loan-like liability account, with the ones
    already in fin_loans marked as set up (idempotent: re-running proposes
    only what is missing). The scan runs in the background: 202 with the
    progress until it is done, then the result."""
    a = _asof(month, asof)
    picked = sorted(_csv(entities))
    if picked:
        await _limit(scope, None, ",".join(picked))
    job = scan_job(_scan_key(scope, a, picked, historical), lambda job: _scan(scope, a, picked, historical, job))
    if job.result is None:
        return JSONResponse(status_code=202, content=job.progress())
    existing, dismissed = await asyncio.gather(_loan_rows(scope, a[:7]), asyncio.to_thread(_dismissed_sync))
    return _with_status(job.result, existing, dismissed)


class CreateItem(BaseModel):
    entityCode: str
    glAccount: str
    # Optional at setup (Charmi, Oct 7) - can be done later under Change Loan.
    docsPath: Optional[str] = None
    statementsPath: Optional[str] = None
    loanType: Optional[str] = None


class CreateBody(BaseModel):
    month: Optional[str] = None
    asof: Optional[str] = None
    entities: Optional[str] = None
    historical: bool = False
    items: list[CreateItem]


def _loan_no(gl: str, title: str) -> str:
    m = re.search(r"#\s*(\w[\w-]{2,})", title or "")
    return (m.group(1) if m else gl)[:40]


@router.post("/create", status_code=201)
async def create_from_ledger(body: CreateBody, user: dict = Depends(_edit), scope: dict = Depends(entity_scope), db: Session = Depends(get_db)):
    """Write the ticked proposals as fin_loans rows through the dashboard's
    row-save - loan number from the account, GL account, balance from the
    ledger. An account already set up is skipped, never duplicated."""
    a = _asof(body.month, body.asof)
    picked = sorted(_csv(body.entities))
    if not body.items:
        raise HTTPException(status_code=400, detail="Tick at least one loan to create.")
    if picked:
        await _limit(scope, None, ",".join(picked))
    scan, existing = await asyncio.gather(scan_result(_scan_key(scope, a, picked, body.historical), lambda job: _scan(scope, a, picked, body.historical, job)),
                                          _loan_rows(scope, a[:7]))
    have = {_set_up_key(r) for r in existing}
    by_key = {(p["entityCode"], p["glAccount"]): p for p in scan["proposals"]}
    accounting_dashboard._require_configured()
    by = await asyncio.to_thread(accounting_dashboard._display_name, db, user["email"])
    for it in body.items:
        if it.loanType and it.loanType not in LOAN_TYPES:
            raise HTTPException(status_code=400, detail="Loan type is Term Loan or Line of Credit.")
    folders = {(it.entityCode.strip(), it.glAccount.strip()): (egnyte_folder(it.docsPath), egnyte_folder(it.statementsPath)) for it in body.items}
    created, skipped, restored = [], [], []
    for it in body.items:
        key = (it.entityCode.strip(), it.glAccount.strip())
        await _limit(scope, key[0], None)
        p = by_key.get(key)
        if not p:
            skipped.append({"entityCode": key[0], "glAccount": key[1], "why": "not a loan account on the ledger"})
            continue
        if key in have:
            skipped.append({"entityCode": key[0], "glAccount": key[1], "why": "already set up"})
            continue
        row = {"id": str(uuid.uuid4()), "loan_no": _loan_no(p["glAccount"], p["title"]), "kind": p["kind"], "lender": p["lender"] or p["title"][:80], "entity_code": p["entityCode"],
               "gl_account": p["glAccount"], "balance_source": "ledger", "balance": p["balance"], "rate_pct": 0, "rate_type": "fixed", "maturity": None,
               "monthly_pi": 0, "dscr": None, "covenant_min": None, "is_active": True, "notes": f"Set up from the ledger ({p['title']}) as of {scan['asOf']}", "_once_per_account": True}
        try:
            why = await asyncio.to_thread(_add_loan_sync, row, a[:7], by)
        except HTTPException:
            # Those before it are set up: say so to every reader, then the reason.
            await asyncio.to_thread(_undismiss_sync, restored)
            await asyncio.to_thread(_clear_tables_cache)
            raise
        if why:
            skipped.append({"entityCode": key[0], "glAccount": key[1], "why": "already set up"})
            continue
        docs, statements = folders[key]
        patch: dict[str, Any] = {}
        if docs:
            patch["docs_path"] = docs
        if statements:
            patch["statements_path"] = statements
        if it.loanType:
            patch["loan_type"] = it.loanType
        if patch:
            await asyncio.to_thread(_save_settings_sync, row["id"], key[0], patch, user["email"])
        have.add(key)
        restored.append(key)
        created.append({**p, "loanNo": row["loan_no"], "loanId": row["id"]})
    # Set up again = no longer removed (the way back from Delete, Oct 7).
    await asyncio.to_thread(_undismiss_sync, restored)
    await asyncio.to_thread(_clear_tables_cache)
    _forget(user["email"])
    return {"created": created, "skipped": skipped}


class ManualBody(BaseModel):
    id: Optional[str] = None          # the form's own id for this loan: a second press adds nothing
    lender: str
    entityCode: str
    loanNo: str = ""
    originalPrincipal: Optional[float] = None
    balance: float = 0
    ratePct: Optional[float] = None
    rateType: str = "fixed"
    maturity: Optional[str] = None
    monthlyPayment: Optional[float] = None
    internal: bool = False
    notes: str = ""
    docsPath: Optional[str] = None
    statementsPath: Optional[str] = None
    loanType: Optional[str] = None
    # 12/15/2026 (Charmi): the principal account (GL code) and the interest
    # account can be picked on the way in, as under Change Loan. A principal
    # account makes the balance the ledger's.
    glAccount: Optional[str] = None
    interestAccount: Optional[str] = None
    creditLimit: Optional[float] = None          # a line of credit's limit (12/28/2026)


@router.post("/manual", status_code=201)
async def create_manual(body: ManualBody, user: dict = Depends(_edit), scope: dict = Depends(entity_scope), db: Session = Depends(get_db)):
    """+ Add > Manual (Charmi, 10/04): a loan that is not in Intacct. A
    fin_loans row kept by hand (balance typed, no GL account), plus the
    original principal and Internal / External Nexus keeps beside it."""
    lender = body.lender.strip()[:120]
    entity = body.entityCode.strip()
    if not lender:
        raise HTTPException(status_code=400, detail="Give the loan a lender.")
    if not entity:
        raise HTTPException(status_code=400, detail="Pick the entity the loan belongs to.")
    await _limit(scope, entity, None)
    if entity not in {e["code"] for e in await _entities(scope)}:
        raise HTTPException(status_code=400, detail=f"Entity {entity} is not on the ledger.")
    if body.rateType not in ("fixed", "variable"):
        raise HTTPException(status_code=400, detail="Rate is fixed or variable.")
    maturity = _day(body.maturity, "maturity") if body.maturity else None
    if body.loanType and body.loanType not in LOAN_TYPES:
        raise HTTPException(status_code=400, detail="Loan type is Term Loan or Line of Credit.")
    docs, statements = egnyte_folder(body.docsPath), egnyte_folder(body.statementsPath)
    gl, ia = (body.glAccount or "").strip(), (body.interestAccount or "").strip()
    if gl and not _GL.match(gl):
        raise HTTPException(status_code=400, detail="The principal account is a GL number.")
    if ia and not _GL.match(ia):
        raise HTTPException(status_code=400, detail="The interest account is a GL number.")
    for v, what in ((body.balance, "balance"), (body.originalPrincipal, "original principal"), (body.monthlyPayment, "monthly payment"), (body.creditLimit, "credit limit")):
        check_figure(v, what)
    check_figure(body.ratePct, "rate", MAX_RATE)
    accounting_dashboard._require_configured()
    kind = await _kind_for(gl, body.internal)
    by = await asyncio.to_thread(accounting_dashboard._display_name, db, user["email"])
    try:
        new_id = str(uuid.UUID(body.id)) if body.id else str(uuid.uuid4())
    except ValueError:
        raise HTTPException(status_code=400, detail="The loan's id was not understood.")
    row = {"id": new_id, "loan_no": body.loanNo.strip()[:40], "kind": kind, "lender": lender, "entity_code": entity,
           "gl_account": gl, "balance_source": "ledger" if gl else "manual", "balance": 0 if gl else _r2(body.balance), "rate_pct": body.ratePct or 0, "rate_type": body.rateType, "maturity": maturity,
           "monthly_pi": body.monthlyPayment or 0, "dscr": None, "covenant_min": None, "is_active": True, "notes": body.notes.strip()[:200] or "Added by hand in Nexus (not in Intacct)"}
    try:
        await asyncio.to_thread(_add_loan_sync, row, company_time.today().isoformat()[:7], by)
    finally:
        await asyncio.to_thread(_clear_tables_cache)
    await asyncio.to_thread(_save_settings_sync, row["id"], entity, {"original_principal": body.originalPrincipal, "internal": bool(body.internal),
                                                                     "docs_path": docs, "statements_path": statements, "loan_type": body.loanType or "",
                                                                     "credit_limit": body.creditLimit if body.loanType == "line_of_credit" else None,
                                                                     **({"interest_account": ia} if ia else {}),
                                                                     "rate_zero": body.ratePct == 0, "payment_zero": body.monthlyPayment == 0}, user["email"])
    await asyncio.to_thread(_clear_tables_cache)
    _forget(user["email"])
    return {"ok": True, "loanId": row["id"], "row": row}


# ── Review ──────────────────────────────────────────────────────────────────
def typed_figure(value, zero: bool) -> Optional[float]:
    """A rate or monthly payment typed on the loan. fin_loans keeps 0 for
    "not set", so 0 reads as None - unless Nexus marked it typed as 0
    (`rate_zero` / `payment_zero`, Neil 12/02/2026: a 0% loan must save)."""
    n = _num(value)
    return n if n else (0.0 if zero else None)


def display_loan_no(setting: dict, loan: dict) -> str:
    """The loan's own number (Charmi, Oct 22: "these are GL codes, Loan # will
    be different"): the number typed under Change Loan, else fin_loans.loan_no
    unless that is just the GL account (+ Add > From the Ledger stored the
    account there when the title named no number). '' = none known."""
    typed = str((setting or {}).get("loan_number") or "").strip()
    if typed:
        return typed
    raw = str(loan.get("loan_no") or "").strip()
    return "" if raw == str(loan.get("gl_account") or "").strip() else raw


def typed_view(l: dict, s: dict) -> dict:
    """What a person typed on a loan, as the review words it: `l` the fin_loans
    row, `s` what Nexus keeps beside it. The save answers with the same words
    (`edit_loan`), so the screen shows a change at once - it used to wait for
    the whole ledger to be read again, about 40 seconds of the old rate."""
    internal = s.get("internal")
    rate, pay = typed_figure(l.get("rate_pct"), bool(s.get("rate_zero"))), typed_figure(l.get("monthly_pi"), bool(s.get("payment_zero")))
    return {
        "loanNo": display_loan_no(s, l), "loanNoStored": l.get("loan_no") or "", "loanNumber": s.get("loan_number") or "",
        "lender": l.get("lender") or "", "vendorName": s.get("vendor_name") or "",
        # The interest account wired on the loan, whatever its interest is read from: with a vendor wired too,
        # Edit Loan opened on "Automatic" and the wiring could be neither seen nor taken off.
        "interestAccountWired": str(s.get("interest_account") or "").strip(),
        "internal": bool(internal) if internal is not None else (l.get("kind") == "intercompany"), "internalTyped": internal is not None,
        "isActive": l.get("is_active", True) is not False,
        "covenantMin": round(_num(l.get("covenant_min")) or DEFAULT_COVENANT, 2), "covenantTyped": bool(_num(l.get("covenant_min"))),
        "ratePct": rate, "rateType": l.get("rate_type") or "", "maturity": str(l.get("maturity"))[:10] if l.get("maturity") else None,
        "monthlyPayment": pay, "monthlyPi": pay, "notes": l.get("notes") or "",
        "docsPath": s.get("docs_path") or "", "statementsPath": s.get("statements_path") or "",
        "docsUrl": _egnyte_web(s.get("docs_path") or ""), "statementsUrl": _egnyte_web(s.get("statements_path") or ""),
        # 11/21/2026 (Neil): who stands behind the loan - typed under Change Loan.
        **loan_guarantees.view(s),
        # 12/28/2026 (Neil): what paying it off early costs, and a line's limit.
        **loan_prepayment.view(s), "creditLimit": s.get("credit_limit"), **loan_officer.view(s),
    }


# What a save can change that only the ledger can answer: the screen reads it again after these.
_LEDGER_FIELDS = {"glAccount", "interestAccount", "vendorId", "loanType", "isActive", "balance", "originalPrincipal", "creditLimit", "internal",
                  "monthlyPayment", "monthlyPi"}      # the DSCR counts the regular payment


def _vendor_figures(f: dict, vp: dict, vy: dict) -> None:
    """Oct 22 (Charmi: "maybe along with the GL, use the vendor code"): a loan
    wired to its lender's vendor id reads its figures from that vendor's lines
    only. Principal paid = that vendor's debits to the principal account;
    interest = the vendor's net debits to the wired interest account, or to
    EVERY interest expense account of the entity when none is wired (the
    vendor is what tells one loan from the next, so an account several loans
    share - 62601 - is no longer split by balance). The balance stays the
    whole account's."""
    if f["wiring"] == "ok":
        pay, draw = ("credit", "debit") if f["given"] else ("debit", "credit")
        f["paid"], f["drawn"] = (vp.get(f["gl"]) or {}).get(pay, 0.0), (vp.get(f["gl"]) or {}).get(draw, 0.0)
        f["paid12"] = (vy.get(f["gl"]) or {}).get(pay, 0.0)
    wired = str(f["s"].get("interest_account") or "").strip()
    accts = (wired,) if wired else tuple(sorted({**interest_candidates(vy), **interest_candidates(vp)}))
    sign = -1 if f["given"] else 1

    def net(tb):
        return _r2(sum(sign * ((tb.get(c) or {}).get("debit", 0.0) - (tb.get(c) or {}).get("credit", 0.0)) for c in accts))
    f["accounts"], f["interestSource"] = accts, "vendor"
    f["interest"], f["interest12"], f["shared"], f["share"] = net(vp), net(vy), 0, 1.0


def _by_balance(members: list[dict]) -> list[float]:
    """The part of a shared figure each loan carries: by what is owed on it, evenly when nothing is."""
    total = sum(max(0.0, m["owed"]) for m in members)
    return [max(0.0, m["owed"]) / total if total > 0 else 1.0 / len(members) for m in members]


def coverage_service(f: dict, paid_off: bool = False) -> tuple[float, str, float]:
    """What one loan counts for in the entity's DSCR over the twelve months:
    (amount, what is unusual about it, the amount that concerns) - Neil,
    12/31/2026 ("do all together"): interest plus the REGULAR principal.

    `payoff`   principal beyond the regular payments - a loan paid off, an extra
               payment - is left out: a refinance read as a covenant breach.
    `line`     a line of credit's principal is left out: it is paid down and drawn
               again (Greens Family LP: 492,002 repaid read as debt service).
    `typed`    the ledger shows no payment, so twelve of the typed monthly payment
               count. Not for a loan taken out in these months that replaced one
               paid off in them: the old one's payments are the year's.
    `unknown`  nothing paid and nothing typed: not in the DSCR, and said so."""
    interest, paid = f["interest12"] or 0.0, f["paid12"] or 0.0
    monthly = _num(f["loan"].get("monthly_pi"))
    line = f["ltype"] == "line_of_credit"
    if interest + paid <= 0.005:
        if f["closed"] or line or f["wiring"] == "unread" or (f.get("funded12") and paid_off):
            return 0.0, "", 0.0
        return (_r2(monthly * 12), "typed", _r2(monthly * 12)) if monthly > 0 else (0.0, "unknown", 0.0)
    if line:
        return _r2(interest), "line" if paid > 0.005 else "", _r2(paid)
    regular = paid
    if monthly > 0:
        due = max(0.0, monthly * 12 - interest)
        if paid - due > monthly:         # more than a payment over: not the odd cent, or a thirteenth payment in the window
            regular = due
    elif f["closed"]:
        regular = 0.0                    # paid off, and its payment is not known: the payoff cannot be told from it
    return _r2(interest + regular), "payoff" if paid - regular > 0.005 else "", _r2(paid - regular)


def review_rows(loans: list[dict], settings: dict, tbs: dict, names: dict, originals: Optional[dict] = None, vtbs: Optional[dict] = None) -> list[dict]:
    """The review figures per loan. `tbs` is {(entity, 'period'|'t12'): {gl:
    trial balance row}} for the window shown and the twelve months ending on
    its last day; `settings` is {loan id: what Nexus keeps}; `originals` is
    {loan id: the ledger's first credit}.

    Balance owed = minus the closing of the loan's liability account (plus
    for a loan given: an asset). Principal paid = the DEBITS to that account
    in the window - a payment, never netted against a draw (draws are their
    own figure). Interest paid = the net debits to the loan's interest
    account (wired / matched; see match_interest); an account several loans
    share is split by balance. DSCR is the entity's NOI over the entity's
    whole debt service - the figure a lender looks at - counted by
    `coverage_service`: interest plus the regular principal.

    `vtbs` is {(entity, vendor id, 'period'|'t12'): trial balance of that
    vendor's lines, or None when it could not be read}: a loan wired to a
    vendor takes its principal and interest from there (_vendor_figures); the
    loans with no vendor share what those lines leave on the account."""
    originals = originals or {}
    vtbs = vtbs or {}
    by_entity: dict[str, list[dict]] = defaultdict(list)
    for l in loans:
        by_entity[str(l.get("entity_code") or "")].append(l)
    out = []
    for entity, group in by_entity.items():
        # A trial balance the accounting app did not answer is None (12/02/2026):
        # its loans read as Not Read, never as "no lines - check the wiring".
        unread = tbs.get((entity, "period"), {}) is None or tbs.get((entity, "t12"), {}) is None
        tp, ty = tbs.get((entity, "period")) or {}, tbs.get((entity, "t12")) or {}
        n = noi(pnl_from_trial(ty))
        cands = {**interest_candidates(ty), **interest_candidates(tp)}
        figs = []
        for l in group:
            lid = str(l.get("id") or "")
            s = settings.get(lid) or {}
            gl = str(l.get("gl_account") or "").strip()
            given = (l.get("kind") or "external") == "given"
            ledger = (l.get("balance_source") or "manual") == "ledger" and bool(gl)
            ap, ay = (tp.get(gl), ty.get(gl)) if ledger else (None, None)
            pay, draw = ("credit", "debit") if given else ("debit", "credit")
            if ledger and unread:
                owed_, wiring, paid, drawn, paid12, gl_title = 0.0, "unread", None, None, None, ""
            elif ledger and (ap or ay):
                a = ap or ay
                owed_ = _r2(a["closing"] if given else -a["closing"])
                wiring = "ok"
                paid, drawn = (ap or {}).get(pay, 0.0), (ap or {}).get(draw, 0.0)
                paid12 = (ay or {}).get(pay, 0.0)
                gl_title = a.get("title") or ""
            elif ledger:
                owed_, wiring, paid, drawn, paid12, gl_title = 0.0, "missing", None, None, None, ""
            else:
                owed_, wiring, paid, drawn, paid12, gl_title = _r2(_num(l.get("balance"))), "manual", None, None, None, ""
            active = l.get("is_active", True) is not False
            ltype, guessed = loan_type_of(s, gl_title, l.get("lender") or "", l.get("notes") or "")
            # A line of credit paid down to zero is still open while it moved in
            # the trailing twelve months (12/02/2026): it can be drawn again.
            moved12 = wiring == "ok" and bool(ay) and abs(ay.get("debit", 0.0)) + abs(ay.get("credit", 0.0)) > 0.005
            # A manual loan's balance is what was typed, and a blank one saves as
            # 0 (12/15/2026: "Test 1234", just added, showed Closed). It closes
            # only when Active is unticked under Change Loan, never by a zero.
            at_zero = wiring == "ok" and abs(owed_) < 0.005
            # ... and so is a line with its credit limit typed (12/28/2026): it is
            # there to draw on whether or not anyone has.
            closed = (not active) or (at_zero and not (ltype == "line_of_credit" and (moved12 or _num(s.get("credit_limit")) > 0)))
            figs.append({"loan": l, "s": s, "gl": gl, "glTitle": gl_title, "given": given, "owed": owed_, "wiring": wiring, "closed": closed,
                         "paid": paid, "drawn": drawn, "paid12": paid12, "funded12": wiring == "ok" and bool(ay) and abs(ay.get("opening", 0.0)) < 0.005 and ay.get("credit", 0.0) > 0.005, "ltype": ltype, "guessed": guessed})
        # Interest: wired, then matched, then the entity's leftover interest accounts shared.
        claimed: set[str] = set()
        for f in figs:
            wired = str(f["s"].get("interest_account") or "").strip()
            if wired:
                f["accounts"], f["interestSource"] = (wired,), "wired"
                claimed.add(wired)
        for f in figs:
            if "accounts" in f or f["given"]:
                continue
            m = match_interest(f["glTitle"], f["loan"].get("lender") or "", str(f["loan"].get("loan_no") or ""), {c: t for c, t in cands.items() if c not in claimed})
            if m:
                f["accounts"], f["interestSource"] = (m,), "matched"
                claimed.add(m)
        # The leftovers go to the open ledger loans only: a hand-kept loan is not
        # in Intacct, a paid-off one pays no interest, an unwired one is unknown.
        leftover = tuple(sorted(c for c in cands if c not in claimed))
        for f in figs:
            if "accounts" not in f:
                share = leftover and not f["given"] and f["wiring"] == "ok" and not f["closed"]
                f["accounts"], f["interestSource"] = (leftover, "shared") if share else ((), "none")
        # The loans wired to a vendor read that vendor's lines (Oct 22). Then what is
        # left on an account is shared by the loans with none: a dollar of interest
        # is counted ONCE (Neil, 12/31/2026) - the vendor's loan took its lines and
        # the others still split the whole account.
        by_vendor: dict[str, list[dict]] = defaultdict(list)
        for f in figs:
            f["vendor"], f["vendorUnread"] = str(f["s"].get("vendor_id") or "").strip(), False
            if not f["vendor"]:
                continue
            vp, vy = vtbs.get((entity, f["vendor"], "period")), vtbs.get((entity, f["vendor"], "t12"))
            if vp is None or vy is None:
                f["vendorUnread"] = True      # the read failed: today's figures, and a note
                continue
            _vendor_figures(f, vp, vy)
            by_vendor[f["vendor"]].append(f)
        for members in by_vendor.values():
            same: dict[tuple, list[dict]] = defaultdict(list)
            for f in members:
                same[(f["accounts"], f["given"])].append(f)
            for sharers in same.values():     # two loans of one lender on one account: its lines, by balance
                for f, part in zip(sharers, _by_balance(sharers)):
                    f["interest"], f["interest12"], f["shared"], f["share"] = _r2(f["interest"] * part), _r2(f["interest12"] * part), len(sharers) - 1, round(part, 6)

        def of_vendors(which: str, accts: tuple) -> tuple[float, list[str]]:
            """What the vendors of this entity's loans already account for on `accts` (debits less credits), and who they are."""
            total, who = 0.0, []
            for vendor, members in by_vendor.items():
                on = {c for f in members for c in f["accounts"]} & set(accts)
                if on:
                    tb = vtbs[(entity, vendor, which)]
                    total += sum((tb.get(c) or {}).get("debit", 0.0) - (tb.get(c) or {}).get("credit", 0.0) for c in on)
                    who.append(vendor)
            return total, who

        groups: dict[tuple, list[dict]] = defaultdict(list)
        for f in figs:
            if f["accounts"] and f.get("interestSource") != "vendor":
                groups[(f["accounts"], f["given"])].append(f)     # money owed TO the entity never shares the interest it pays
        for (accts, given), members in groups.items():
            def net(tb, which, accts=accts, given=given):
                left = sum((tb.get(c) or {}).get("debit", 0.0) - (tb.get(c) or {}).get("credit", 0.0) for c in accts)
                taken, who = of_vendors(which, accts)
                # A reclass with no vendor on it can take the rest below zero: that is the vendor's loan's, not a refund to these.
                left = max(0.0, left - taken) if who else left
                return _r2(-left if given else left)
            month_i, t12_i = net(tp, "period"), net(ty, "t12")
            others = of_vendors("t12", accts)[1]
            for m, share in zip(members, _by_balance(members)):
                m["interest"], m["interest12"], m["shared"] = _r2(month_i * share), _r2(t12_i * share), len(members) - 1
                m["share"], m["notVendors"] = round(share, 6), others
        entity_ds = 0.0
        for f in figs:
            f.setdefault("interest", None)
            f.setdefault("interest12", None)
            f.setdefault("shared", 0)
            f.setdefault("share", 1.0)
            f["ds"] = _r2((f["paid"] or 0) + (f["interest"] or 0))
            f["ds12"] = _r2((f["paid12"] or 0) + (f["interest12"] or 0))
        paid_off = any(f["closed"] and not f["given"] and (f["paid12"] or 0) > 0.005 for f in figs)
        counted = []
        for f in figs:
            f["cover"], f["coverWhy"], f["coverOut"] = _r2(0), "", 0.0
            if f["given"]:
                continue                 # a loan given out is money coming IN, never the entity's debt service
            f["cover"], f["coverWhy"], f["coverOut"] = coverage_service(f, paid_off)
            entity_ds += f["cover"]
            if f["coverWhy"]:
                counted.append({"id": f["loan"].get("id"), "lender": f["loan"].get("lender") or "", "why": f["coverWhy"], "amount": f["coverOut"]})
        # No DSCR from a ledger that was not read: its NOI would be nothing.
        cov = None if unread else dscr(n["noi"], entity_ds)
        exact = n["noi"] / entity_ds if cov is not None else None      # judged before it is rounded: 1.346x is below 1.35x
        for f in figs:
            l, s = f["loan"], f["s"]
            lid = str(l.get("id") or "")
            minimum = _num(l.get("covenant_min")) or DEFAULT_COVENANT
            led = originals.get(lid)
            typed = s.get("original_principal")
            titles = {c: (tp.get(c) or ty.get(c) or {}).get("title") or cands.get(c, "") for c in f["accounts"]}
            ltype, guessed = f["ltype"], f["guessed"]
            out.append({
                "id": l.get("id"),
                "glCode": f["gl"], "vendorId": f["vendor"], "vendorUnread": f["vendorUnread"],
                "kind": l.get("kind") or "external",
                "entityCode": entity, "entityName": names.get(entity) or entity, "glAccount": f["gl"], "glTitle": f["glTitle"],
                "balanceSource": l.get("balance_source") or "manual", "wiring": f["wiring"], "closed": f["closed"],
                "balance": _r2(abs(f["owed"])), "owed": f["owed"], "debitBalance": f["owed"] < -0.005,
                "originalPrincipal": _r2(typed) if typed is not None else (led["amount"] if led else None),
                "originalPrincipalLedger": led["amount"] if led else None, "originalPrincipalDate": led["date"] if led else None, "originalPrincipalEdited": typed is not None,
                "principalPaid": f["paid"], "draws": f["drawn"], "interestPaid": f["interest"], "debtService": f["ds"],
                "principalPaidT12": f["paid12"], "interestPaidT12": f["interest12"], "debtServiceT12": f["ds12"],
                "interestAccount": ",".join(f["accounts"]), "interestAccounts": [{"code": c, "title": titles[c]} for c in f["accounts"]],
                "interestSource": f["interestSource"], "interestSharedWith": f["shared"], "sharedWith": f["shared"],
                # The part of the interest account(s) this loan carries (1 unless
                # shared by balance): the payments table scales by it, so its
                # Interest Paid is the row's (Oct 7, 38,891.83 vs 61,554.19).
                "interestShare": f["share"], "interestNotVendors": f.get("notVendors") or [],
                "loanType": ltype, "lineOfCredit": ltype == "line_of_credit", "loanTypeGuessed": guessed, "stressExcluded": bool(s.get("stress_excluded")),
                "entityDebtServiceT12": _r2(entity_ds), "coverServiceT12": f["cover"], "dscrNotes": counted, "noiT12": n["noi"], "incomeT12": n["income"], "operatingExpensesT12": n["operatingExpenses"],
                "dscr": cov, "belowCovenant": exact is not None and exact < minimum - 1e-9 and not f["closed"] and not f["given"],
                **typed_view(l, s),
            })
    out.sort(key=lambda r: ((r["lender"] or "").lower(), (r["entityName"] or "").lower(), r["loanNo"]))
    return out


def _totals(rows: list[dict], key: str, label: str) -> list[dict]:
    groups: dict[str, dict] = {}
    for r in rows:
        g = groups.setdefault(r[key] or "(none)", {key: r[key] or "", "label": r[label] if label else (r[key] or "(no lender)"), "loans": 0, "balance": 0.0, "debtServiceT12": 0.0, "interestT12": 0.0, "noiT12": 0.0, "_entities": set()})
        g["loans"] += 1
        if not r.get("debitBalance") and r.get("kind") != "given":
            g["balance"] = _r2(g["balance"] + r["balance"])
        if r.get("kind") != "given":
            g["debtServiceT12"] = _r2(g["debtServiceT12"] + (r["debtServiceT12"] or 0))
            g["_cover"] = _r2(g.get("_cover", 0.0) + (r.get("coverServiceT12") or 0))
        g["interestT12"] = _r2(g["interestT12"] + (r["interestPaidT12"] or 0))
        if r["entityCode"] not in g["_entities"]:
            g["_entities"].add(r["entityCode"])
            g["noiT12"] = _r2(g["noiT12"] + r["noiT12"])
    out = []
    for g in groups.values():
        g.pop("_entities")
        g["dscr"] = dscr(g["noiT12"], g.pop("_cover", 0.0))
        out.append(g)
    return sorted(out, key=lambda g: -g["balance"])


def maturities(rows: list[dict], month: str, months_ahead: int = 24) -> list[dict]:
    """The next 24 months: which loans mature in each, and how much."""
    end = shift_month(month, -months_ahead)
    out: dict[str, dict] = {}
    for r in rows:
        m = (r.get("maturity") or "")[:7]
        if not m or m < month or m > end:
            continue
        cell = out.setdefault(m, {"month": m, "balance": 0.0, "loans": []})
        cell["balance"] = _r2(cell["balance"] + (0 if r.get("debitBalance") or r.get("kind") == "given" else r["balance"]))
        cell["loans"].append({"id": r["id"], "lender": r["lender"], "loanNo": r["loanNo"], "entityName": r["entityName"], "balance": r["balance"], "maturity": r["maturity"]})
    return [out[k] for k in sorted(out)]


def _collateral_sync(rows: list[dict], settings: dict, user: dict) -> list[dict]:
    db = database.SessionLocal()
    try:
        return loan_collateral.attach(db, rows, settings, user)
    finally:
        db.close()


@router.get("/review")
async def review(from_: Optional[str] = Query(default=None, alias="from"), to: Optional[str] = None, month: Optional[str] = None,
                 entities: Optional[str] = None, scope: dict = Depends(entity_scope)):
    """The review table for the window shown (this month up to today unless
    asked), every loan of the caller's entities (or the ones picked) with a
    `closed` flag - the screen hides those unless Show Closed Loans - and the
    totals by lender and by entity and the maturities ahead, of the open
    loans. Read fresh every time (Oct 6): only the ledger reads under it are
    cached, so a loan added anywhere shows on the next open.

    12/22/2026 (the accounting audit, item 8: about 40 seconds on the first
    open - 76 ledger reads for 35 loans): this route reads 8 at a time, as a
    background scan does, instead of a request's 4. The screen shows the last
    answer it kept while this one is read."""
    _PARALLEL.set(8)
    f, t = period(from_, to, month)
    t12 = trailing_from(t)
    picked = await _picked(scope, entities)
    loans, ents = await asyncio.gather(_loan_rows(scope, t[:7]), _entities(scope))
    if picked is not None:
        loans = [l for l in loans if str(l.get("entity_code") or "") in picked]
    names = {e["code"]: e.get("name") or "" for e in ents}
    settings = await asyncio.to_thread(_settings_sync, [str(l.get("id")) for l in loans if l.get("id")])
    codes = sorted({str(l.get("entity_code") or "") for l in loans if l.get("entity_code")})
    reads, labels = [], []
    for c in codes:
        reads += [lambda c=c: _trial(scope, c, f, t), lambda c=c: _trial(scope, c, t12, t)]
        labels += [f"{names.get(c) or c} trial balance {us_day(f)} - {us_day(t)}", f"{names.get(c) or c} trial balance trailing 12"]
    # The loans wired to a vendor (Oct 22): that vendor's lines, per entity.
    pairs = sorted({(str(l.get("entity_code") or ""), str((settings.get(str(l.get("id"))) or {}).get("vendor_id") or "").strip()) for l in loans})
    pairs = [(c, v) for c, v in pairs if c and v]
    vreads, vlabels = [], []
    for c, v in pairs:
        vreads += [lambda c=c, v=v: _vendor_lines(scope, c, f, t, v), lambda c=c, v=v: _vendor_lines(scope, c, t12, t, v)]
        vlabels += [f"{names.get(c) or c} vendor {v} {us_day(f)} - {us_day(t)}", f"{names.get(c) or c} vendor {v} trailing 12"]
    (results, notes), (vresults, vnotes) = await asyncio.gather(gather_tolerant(reads, labels, lambda: None), gather_tolerant(vreads, vlabels, lambda: None))
    notes = notes + vnotes
    tbs = {}
    for i, c in enumerate(codes):
        tbs[(c, "period")], tbs[(c, "t12")] = results[i * 2], results[i * 2 + 1]
    vtbs = {}
    for i, (c, v) in enumerate(pairs):
        vtbs[(c, v, "period")], vtbs[(c, v, "t12")] = vresults[i * 2], vresults[i * 2 + 1]
    rows = review_rows(loans, settings, tbs, names, vtbs=vtbs)
    # The original principal from the ledger: open ledger loans not typed over.
    need = [r for r in rows if r["wiring"] == "ok" and not r["closed"] and not r["originalPrincipalEdited"]]
    firsts, _ = await gather_tolerant([(lambda r=r: _first_credit(scope, r["entityCode"], r["glAccount"], t, r["kind"] == "given")) for r in need],
                                      [f"{r['lender']} original principal" for r in need], lambda: None)
    originals = {str(r["id"]): o for r, o in zip(need, firsts) if o}
    if originals:
        rows = review_rows(loans, settings, tbs, names, originals, vtbs)
    rows = await asyncio.to_thread(_collateral_sync, rows, settings, scope["user"])
    open_rows = [r for r in rows if not r["closed"]]
    # A debit balance (the account went the wrong way - an overpayment, a
    # misposting) is not owed: never in a balance total, named on its own line.
    debit = [r for r in open_rows if r["debitBalance"]]
    return {
        "from": f, "to": t, "asOf": t, "month": t[:7], "trailingFrom": t12, "defaultCovenant": DEFAULT_COVENANT,
        "loans": rows, "byLender": _totals(open_rows, "lender", ""), "byEntity": _totals(open_rows, "entityCode", "entityName"), "maturities": maturities(open_rows, t[:7]),
        "notes": [f"Not read this time - {n}" for n in notes],
        "summary": {"loans": len(open_rows), "closed": len(rows) - len(open_rows), "balance": _r2(sum(r["balance"] for r in open_rows if not r["debitBalance"] and r["kind"] != "given")),
                    "givenLoans": sum(1 for r in open_rows if r["kind"] == "given"), "givenBalance": _r2(sum(r["owed"] for r in open_rows if r["kind"] == "given")),
                    "debitBalances": len(debit), "debitBalanceAmount": _r2(sum(r["balance"] for r in debit)),
                    "debtServiceT12": _r2(sum(r["debtServiceT12"] for r in open_rows if r["kind"] != "given")), "belowCovenant": sum(1 for r in open_rows if r["belowCovenant"]),
                    "entities": len({r["entityCode"] for r in open_rows})},
        "lookedFor": LOOKED_FOR,
    }


# Money owed TO the entity: a title saying Receivable (Notes Receivable too),
# (AR), or (NR) - the 157xx notes receivable, e.g. "15708 GPK Investments - (NR)"
# (Urmi, 12/20/2026: they never showed in the picker).
_RECEIVABLE = re.compile(r"receivable|\([an]/?r\)", re.I)


async def _chart() -> list[dict]:
    """Every GL account, posted to or not (Records > General Ledger Accounts' read)."""
    async with _sem():
        data = await accounting._acct_get("/api/internal/accounts", {"status": "all"})
    raw = data.get("accounts") if isinstance(data.get("accounts"), list) else data.get("rows") or []
    return [r for r in raw if isinstance(r, dict) and r.get("account_no")]


def is_receivable(section: str, title: str) -> bool:
    """An AR or NR code: an asset account titled Receivable, (AR) or (NR)."""
    return section == "asset" and bool(_RECEIVABLE.search(title or ""))


async def _kind_for(gl: str, internal: bool) -> str:
    """What a loan wired to `gl` is. Money owed TO the entity sits on an asset
    account, so the loan is one it gave out; anything else is debt. A chart
    that cannot be read refuses the save (its own error) rather than guess."""
    section = next((str(a.get("section") or "") for a in await _chart() if str(a["account_no"]).strip() == gl), "") if gl else ""
    return "given" if section == "asset" else "intercompany" if internal else "external"


@router.get("/accounts")
async def loan_accounts(entity: str, to: Optional[str] = None, scope: dict = Depends(entity_scope)):
    """The accounts a loan of `entity` can be wired to (Change Loan): its
    balance sheet accounts for the principal and its cost accounts for the
    interest, interest accounts first - from the trial balance of the three
    years to `to`. Every AR code on the chart of accounts is there too, posted
    to or not (Charmi, 12/18/2026: "All the AR codes should be added"), each
    marked `receivable`; `unused` = nothing posted in this entity."""
    t = _day(to, "to") if to else company_time.today().isoformat()
    start = (date.fromisoformat(t) - timedelta(days=3 * 365)).isoformat()
    tb = await _trial(scope, entity.strip(), start, t)
    principal = [{"code": c, "title": a["title"], "section": a["section"], "balance": _r2(abs(a["closing"])), "owed": owed(a["section"], a["closing"]),
                  "receivable": is_receivable(a["section"], a["title"])}
                 for c, a in tb.items() if a["section"] in ("liability", "asset")]
    # The entity's own accounts still answer when the chart does not, and it says so.
    (chart,), notes = await gather_tolerant([_chart], ["the chart of accounts"], list)
    for a in chart or []:
        code, title, section = str(a["account_no"]).strip(), a.get("title") or "", str(a.get("section") or "")
        if code not in tb and a.get("active") is not False and is_receivable(section, title):
            principal.append({"code": code, "title": title, "section": section, "balance": 0.0, "owed": 0.0, "receivable": True, "unused": True})
    interest = interest_candidates(tb)
    costs = [{"code": c, "title": a["title"], "interest": c in interest, "amount": _r2(a["debit"] - a["credit"])} for c, a in tb.items() if a["section"] in _COSTS]
    by_code = lambda x: (x["code"])  # noqa: E731
    principal.sort(key=lambda x: (x["section"] != "liability", by_code(x)))
    costs.sort(key=lambda x: (not x["interest"], by_code(x)))
    return {"entity": entity, "to": t, "principal": principal, "interest": costs, "notes": [f"Not read this time - {n}" for n in notes]}


async def _account_vendors(location: str, gl: str, from_: str, to: str) -> list[dict]:
    """The vendors on one account's lines in one entity (the ledger search's
    vendor facet: code, name, lines)."""
    async with _sem():
        data = await accounting._acct_get("/api/internal/search", {"account": gl, "location": location, "from": from_, "to": to, "book": "accrual", "offset": 0, "limit": 1})
    return [v for v in ((data.get("facets") or {}).get("vendors") or []) if v.get("code")]


@router.get("/collateral-choices")
def collateral_choices(user: dict = Depends(_edit), db: Session = Depends(get_db)):
    """What a loan can be secured by, for Edit Loan: properties, vehicles and equipment."""
    return {"assets": loan_collateral.choices(db, user)}


@router.get("/vendors")
async def loan_vendors(entity: str, accounts: Optional[str] = None, to: Optional[str] = None, scope: dict = Depends(entity_scope)):
    """The vendors a loan of `entity` can be wired to (Change Loan > Vendor,
    Oct 22): every vendor with lines on the loan's accounts (`accounts`: the
    principal and interest accounts, up to 8; the entity's interest expense
    accounts when none are named) in the three years to `to`, most lines
    first. Read from the entity's own ledger lines, so a person limited to
    certain entities gets the list too (the whole-ledger vendor list is not
    open to them)."""
    entity = (entity or "").strip()
    if not entity or not _GL.match(entity):
        raise HTTPException(status_code=400, detail="An entity code is needed.")
    t = _day(to, "to") if to else company_time.today().isoformat()
    start = (date.fromisoformat(t) - timedelta(days=3 * 365)).isoformat()
    location, _ = await _limit(scope, entity, None)
    codes = list(dict.fromkeys(c for c in _csv(accounts) if _GL.match(c)))[:8]
    if not codes:
        codes = sorted(interest_candidates(await _trial(scope, entity, start, t)))[:8]
    got, notes = await gather_tolerant([(lambda c=c: _account_vendors(location or entity, c, start, t)) for c in codes], [f"GL {c}" for c in codes], list)
    merged: dict[str, dict] = {}
    for c, vendors in zip(codes, got):
        for v in vendors:
            cur = merged.setdefault(str(v["code"]), {"code": str(v["code"]), "name": v.get("name") or "", "lines": 0, "accounts": []})
            cur["lines"] += int(v.get("lines") or 0)
            cur["accounts"].append(c)
    out = sorted(merged.values(), key=lambda v: (-v["lines"], v["name"].lower()))
    return {"entity": entity, "from": start, "to": t, "accounts": codes, "vendors": out, "notes": [f"Not read this time - {n}" for n in notes]}


_BY_ENTITY_FIELDS = ("id", "lender", "loanNo", "entityCode", "entityName", "balance", "ratePct", "rateType", "maturity", "monthlyPayment",
                     "dscr", "covenantMin", "belowCovenant", "debtServiceT12", "noiT12", "loanType", "internal",
                     "docsPath", "docsUrl", "statementsPath", "statementsUrl", "glCode")


@router.get("/by-entity/{code}")
async def loans_by_entity(code: str, to: Optional[str] = None, scope: dict = Depends(entity_scope)):
    """The open loans of one entity (and its sub-entities) for another module -
    Asset Management's property (Charmi 10/03 #25, "wire this data into Asset
    Mgt"): lender, loan #, balance as of `to` (today by default), rate,
    maturity, monthly payment, DSCR, trailing-12 debt service and the Egnyte
    folders. Behind the same accounting entity scope as the Loans screen: an
    entity the caller may not read answers 403."""
    entity = (code or "").strip()
    if not entity or not _GL.match(entity):
        raise HTTPException(status_code=400, detail="An entity code is needed.")
    t = _day(to, "to") if to else company_time.today().isoformat()
    data = await review(from_=f"{t[:8]}01", to=t, month=None, entities=entity, scope=scope)
    # What the entity owes: a loan it gave out is not the property's debt.
    loans = [{k: r.get(k) for k in _BY_ENTITY_FIELDS} for r in data["loans"] if not r["closed"] and r["kind"] != "given"]
    # The entity's own NOI over the same trailing twelve months (Neil,
    # 11/21/2026): the property sheet's NOI field was blank on every property
    # while the books had the figure. Read for the entity asked (a parent rolls
    # its children up), loans or no loans; a read that fails leaves it out and
    # says so, like any other figure here.
    (tb,), noi_notes = await gather_tolerant([lambda: _trial(scope, entity, data["trailingFrom"], t)],
                                             [f"{entity} trial balance {us_day(data['trailingFrom'])} - {us_day(t)}"], lambda: None)
    noi_t12 = noi(pnl_from_trial(tb))["noi"] if tb else None
    return {"entityCode": entity, "asOf": t, "trailingFrom": data["trailingFrom"], "loans": loans, "noiT12": noi_t12,
            "totals": {"loans": len(loans), "balance": _r2(sum(x["balance"] or 0 for x in loans)),
                       "monthlyPayment": _r2(sum(x["monthlyPayment"] or 0 for x in loans)), "debtServiceT12": _r2(sum(x["debtServiceT12"] or 0 for x in loans))},
            "notes": data["notes"] + [f"Not read this time - {n}" for n in noi_notes]}


def _asset_debt_sync(user: dict) -> Optional[list]:
    """The debt typed on the properties this caller may see in Asset
    Management (private assets are officers' alone, scope rows narrow the
    rest), or None when they may not open Asset Management at all."""
    import loan_term_suggest
    import property_links
    db = database.SessionLocal()
    try:
        if not property_links.is_asset_reader(db, user):
            return None
        allowed = property_links.asset_scope(db, user)
        out = []
        for p in db.query(models.PropertyAsset).all():
            if not property_links.viewable(p, user) or not property_links.in_scope(p, allowed):
                continue
            if (p.payload or {}).get("deleted") or property_links.asset_kind(p) != "property":
                continue
            out.append(loan_term_suggest.property_row(p.id, p.payload or {}))
        return out
    finally:
        db.close()


@router.get("/term-suggestions")
async def term_suggestions(month: Optional[str] = None, user: dict = Depends(_edit), scope: dict = Depends(entity_scope)):
    """Rate and maturity already typed on a property in Asset Management,
    offered for the loans that lack them (Neil, 11/19/2026 - the same facts
    were kept in both modules and the loans had almost none). Rules only
    (loan_term_suggest.py): inside the property's own ledger entity, tied by
    the loan number, then the lender, then the entity's only loan. Nothing is
    saved here - the screen shows the offer and an editor accepts it through
    the ordinary loan save. For accounting editors, of the loans in their
    entities and the properties they may see; a person with no Asset
    Management access gets `assets: false` and no offers."""
    import loan_term_suggest
    props = await asyncio.to_thread(_asset_debt_sync, user)
    if props is None:
        return {"assets": False, "suggestions": []}
    rows = await _loan_rows(scope, (month and _month(month)) or company_time.today().isoformat()[:7])
    settings = await asyncio.to_thread(_settings_sync, [str(l.get("id")) for l in rows if l.get("id")])
    loans = []
    for l in rows:
        st = settings.get(str(l.get("id"))) or {}
        loans.append({
            "id": l.get("id"), "lender": l.get("lender") or "", "glTitle": "", "loanNo": display_loan_no(st, l), "loanNumber": st.get("loan_number") or "",
            "entityCode": str(l.get("entity_code") or ""), "ratePct": typed_figure(l.get("rate_pct"), bool(st.get("rate_zero"))),
            "maturity": str(l.get("maturity"))[:10] if l.get("maturity") else None, "closed": l.get("is_active", True) is False,
        })
    codes = sorted({p["entityCode"] for p in props if p["entityCode"]})
    reach = {}
    for code in codes:
        reach[code] = await accounting._with_children({code})
    return {"assets": True, "suggestions": loan_term_suggest.suggest(loans, props, reach)}


@router.get("/noi")
async def entity_noi(entities: str, from_: Optional[str] = Query(default=None, alias="from"), to: Optional[str] = None, scope: dict = Depends(entity_scope)):
    """NOI per entity for a window (the Stress Test's Annualized YTD basis,
    Oct 7): income less operating costs - interest, depreciation and
    amortization left out, the review's rule - and the same annualized
    (x 365 / days in the window). From January 1 of `to`'s year by default."""
    t = _day(to, "to") if to else company_time.today().isoformat()
    f = _day(from_, "from") if from_ else f"{t[:4]}-01-01"
    if f > t:
        raise HTTPException(status_code=400, detail="from must be on or before to")
    codes = list(dict.fromkeys(_csv(entities)))[:300]
    if not codes:
        raise HTTPException(status_code=400, detail="Name at least one entity.")
    await _limit(scope, None, ",".join(codes))
    days = (date.fromisoformat(t) - date.fromisoformat(f)).days + 1
    results, notes = await gather_tolerant([(lambda c=c: _trial(scope, c, f, t)) for c in codes], [f"{c} trial balance {us_day(f)} - {us_day(t)}" for c in codes], lambda: None)
    out = {}
    for c, tb in zip(codes, results):
        if tb is None:             # not read is not an NOI of nothing
            out[c] = {"income": None, "operatingExpenses": None, "noi": None, "annualized": None}
            continue
        n = noi(pnl_from_trial(tb))
        out[c] = {**n, "annualized": _r2(n["noi"] * 365 / days) if days > 0 else None}
    return {"from": f, "to": t, "days": days, "entities": out, "notes": [f"Not read this time - {n}" for n in notes]}


@router.get("/{loan_id}/history")
async def loan_history(loan_id: str, from_: Optional[str] = Query(default=None, alias="from"), to: Optional[str] = None, interest: Optional[str] = None,
                       scope: dict = Depends(entity_scope)):
    """The ledger lines behind a loan (Charmi, 10/04: the drill-down and the
    whole payment history): every line on its principal account in its
    entity, and on its interest account(s) (`interest`, as the review row
    names them), from `from` (the beginning when not given) to `to`. Each line
    carries its entry id, which opens the whole entry."""
    t = _day(to, "to") if to else company_time.today().isoformat()
    f = _day(from_, "from") if from_ else None
    rows = await _loan_rows(scope, t[:7])
    cur = next((r for r in rows if str(r.get("id")) == loan_id), None)
    if not cur:
        raise HTTPException(status_code=404, detail="Loan not found in your entities.")
    entity = str(cur.get("entity_code") or "")
    gl = str(cur.get("gl_account") or "").strip()
    codes = [c for c in _csv(interest) if _GL.match(c)][:6]
    empty = {"account": "", "total": 0, "debit": 0.0, "credit": 0.0, "lines": [], "truncated": False}
    if not entity:
        return {"loanId": loan_id, "entityCode": "", "glAccount": gl, "from": f, "to": t, "principal": empty, "interest": [], "note": "The loan has no entity, so there is no ledger to read."}
    location, _ = await _limit(scope, entity, None)
    makers = ([lambda: _lines(location, gl, f, t)] if gl else []) + [(lambda c=c: _lines(location, c, f, t)) for c in codes]
    got, notes = await gather_tolerant(makers, ([f"GL {gl}"] if gl else []) + [f"GL {c}" for c in codes], lambda: dict(empty))
    principal = got[0] if gl else empty
    return {"loanId": loan_id, "entityCode": entity, "glAccount": gl, "from": f, "to": t, "principal": principal, "interest": got[1:] if gl else got,
            "notes": [f"Not read this time - {n}" for n in notes]}


class LoanEdit(BaseModel):
    lender: Optional[str] = None
    loanNo: Optional[str] = None
    glAccount: Optional[str] = None
    ratePct: Optional[float] = None
    rateType: Optional[str] = None
    maturity: Optional[str] = None
    monthlyPi: Optional[float] = None
    monthlyPayment: Optional[float] = None
    covenantMin: Optional[float] = None
    notes: Optional[str] = None
    isActive: Optional[bool] = None
    balance: Optional[float] = None
    # Kept by Nexus (accounting_loan_settings). Sent as null to go back to
    # automatic (interest account, original principal, internal).
    interestAccount: Optional[str] = None
    originalPrincipal: Optional[float] = None
    internal: Optional[bool] = None
    docsPath: Optional[str] = None
    statementsPath: Optional[str] = None
    loanType: Optional[str] = None          # term | line_of_credit; '' = guess from the GL title
    # Oct 22 (Charmi), kept by Nexus too: the real loan number (Loan #; the GL
    # account is its own GL Code column) and the lender's vendor id ('' = none).
    loanNumber: Optional[str] = None
    vendorId: Optional[str] = None
    vendorName: Optional[str] = None
    # 11/21/2026 (Neil), kept by Nexus: recourse ('' = not recorded) and the
    # guarantors, the whole list each time (loan_guarantees.py).
    recourse: Optional[str] = None
    guarantors: Optional[list] = None
    # 12/28/2026 (Neil), kept by Nexus: the prepayment penalty (loan_prepayment.py;
    # null = not recorded) and a line of credit's limit.
    prepayment: Optional[dict] = None
    creditLimit: Optional[float] = None
    loanOfficer: Optional[dict] = None           # {name, phone, email} at the lender (loan_officer.py); null = nobody
    collateral: Optional[list] = None            # asset ids of Asset Management (loan_collateral.py); null = nobody has said, [] = unsecured


# Typed terms a person may clear: an explicit null stores what reads back as
# "not set" (a rate or payment of 0 reads as None; no covenant = the default).
_CLEARABLE = {"ratePct": 0, "monthlyPi": 0, "monthlyPayment": 0, "covenantMin": None}
_EDIT_MAP = {"lender": "lender", "loanNo": "loan_no", "ratePct": "rate_pct", "rateType": "rate_type", "maturity": "maturity", "monthlyPi": "monthly_pi",
             "monthlyPayment": "monthly_pi", "covenantMin": "covenant_min", "notes": "notes", "isActive": "is_active", "balance": "balance"}


@router.put("/{loan_id}")
async def edit_loan(loan_id: str, body: LoanEdit, month: Optional[str] = None, user: dict = Depends(_edit), scope: dict = Depends(entity_scope), db: Session = Depends(get_db)):
    """What the ledger cannot say - loan name (lender) and number, rate,
    maturity, monthly payment, covenant minimum - through the same row-save
    Data > Loans uses, so both screens edit one row; the principal account
    (the GL wiring); and what Nexus keeps beside it: the interest account,
    the original principal, Internal / External and the Egnyte folders."""
    sent = body.model_fields_set
    rows = await _loan_rows(scope, (month and _month(month)) or company_time.today().isoformat()[:7])
    cur = next((r for r in rows if str(r.get("id")) == loan_id), None)
    if not cur:
        raise HTTPException(status_code=404, detail="Loan not found in your entities.")
    if body.rateType is not None and body.rateType not in ("fixed", "variable"):
        raise HTTPException(status_code=400, detail="Rate is fixed or variable.")
    if body.maturity:
        _day(body.maturity, "maturity")
    check_figure(body.covenantMin, "minimum DSCR", 100.0)
    check_figure(body.ratePct, "rate", MAX_RATE)
    for v, what in ((body.monthlyPi, "monthly payment"), (body.monthlyPayment, "monthly payment"), (body.originalPrincipal, "original principal"), (body.balance, "balance"),
                    (body.creditLimit, "credit limit")):
        check_figure(v, what)
    if "lender" in sent and not (body.lender or "").strip():
        raise HTTPException(status_code=400, detail="The loan needs a name.")
    gl = (body.glAccount or "").strip()
    if gl and not _GL.match(gl):
        raise HTTPException(status_code=400, detail="The principal account is a GL number.")
    ia = (body.interestAccount or "").strip()
    if ia and not _GL.match(ia):
        raise HTTPException(status_code=400, detail="The interest account is a GL number.")
    setting_patch: dict[str, Any] = {}
    if "interestAccount" in sent:
        setting_patch["interest_account"] = ia
    if "originalPrincipal" in sent:
        setting_patch["original_principal"] = body.originalPrincipal
    if "internal" in sent:
        setting_patch["internal"] = body.internal
    if "docsPath" in sent:
        setting_patch["docs_path"] = egnyte_folder(body.docsPath)
    if "statementsPath" in sent:
        setting_patch["statements_path"] = egnyte_folder(body.statementsPath)
    if "loanType" in sent:
        if body.loanType and body.loanType not in LOAN_TYPES:
            raise HTTPException(status_code=400, detail="Loan type is Term Loan or Line of Credit.")
        setting_patch["loan_type"] = body.loanType or ""
    if "creditLimit" in sent:
        setting_patch["credit_limit"] = body.creditLimit
    if "ratePct" in sent:
        setting_patch["rate_zero"] = body.ratePct == 0          # None (cleared) is not 0
    if "monthlyPayment" in sent or "monthlyPi" in sent:
        pay = body.monthlyPayment if "monthlyPayment" in sent else body.monthlyPi
        setting_patch["payment_zero"] = pay == 0
    if "loanNumber" in sent:
        setting_patch["loan_number"] = (body.loanNumber or "").strip()[:60]
    if "vendorId" in sent:
        vid = (body.vendorId or "").strip()
        if vid and not _VENDOR.match(vid):
            raise HTTPException(status_code=400, detail="The vendor is an Intacct vendor id.")
        setting_patch["vendor_id"] = vid
        setting_patch["vendor_name"] = (body.vendorName or "").strip()[:200] if vid else ""
    try:
        if "recourse" in sent:
            setting_patch["recourse"] = loan_guarantees.clean_recourse(body.recourse)
        if "guarantors" in sent:
            setting_patch["guarantors"] = loan_guarantees.clean_guarantors(body.guarantors)
        if "prepayment" in sent:
            setting_patch["prepayment"] = loan_prepayment.clean(body.prepayment)
        if "loanOfficer" in sent:
            setting_patch["loan_officer"] = loan_officer.clean(body.loanOfficer)
        if "collateral" in sent:
            kept = await asyncio.to_thread(_settings_sync, [loan_id])
            setting_patch["collateral"] = await asyncio.to_thread(loan_collateral.clean, db, body.collateral, kept.get(loan_id), user)
    except (loan_guarantees.GuaranteeError, loan_prepayment.PrepaymentError, loan_officer.OfficerError, loan_collateral.CollateralError) as e:
        raise HTTPException(status_code=400, detail=str(e))

    # Another principal account can turn a debt into a loan given out, or back.
    # Taking the account off says nothing about which it is: the kind stays.
    cur_kind = str(cur.get("kind") or "external")
    new_kind = await _kind_for(gl, cur_kind == "intercompany" or bool(body.internal)) if gl and "glAccount" in sent else ""

    def apply(base: dict) -> tuple[dict, bool]:
        """`base` with only the fields this request sent laid over it."""
        row = {k: v for k, v in base.items() if k not in ("ledger_balance", "ledger_asof")}
        changed = False
        for field, col in _EDIT_MAP.items():
            v = getattr(body, field, None)
            if v is None and field in sent and field in _CLEARABLE:
                row[col] = _CLEARABLE[field]   # sent as null = cleared in Change Loan: "not set"
                changed = True
                continue
            if v is None:
                continue
            if field == "balance" and (row.get("balance_source") or "manual") == "ledger" and not ("glAccount" in sent and not gl):
                continue            # a ledger loan's balance is read, never typed
            if isinstance(v, str):
                v = v.strip()[:200 if field != "loanNo" else 40]
            if field == "maturity" and v == "":
                v = None            # an empty date clears the maturity
            if field == "covenantMin" and v == 0:
                v = None            # 0 = back to the 1.35 default
            row[col] = v
            changed = True
        if "glAccount" in sent:
            # Wiring the principal account makes the balance the ledger's; taking
            # it off keeps the loan, kept by hand from here.
            row["gl_account"] = gl
            row["balance_source"] = "ledger" if gl else "manual"
            if new_kind:
                row["kind"] = new_kind
            changed = True
        return row, changed

    by = await asyncio.to_thread(accounting_dashboard._display_name, db, user["email"])
    row, changed = apply(cur)
    data: dict = {}
    if changed:
        accounting_dashboard._require_configured()
        # Neil's review (Oct 20): the row-save writes the WHOLE fin_loans row,
        # and `cur` came from a tables read cached for seconds (and cleared
        # only in the worker that wrote) - a second edit could put back what
        # the first one changed. The row is read again, fresh, under a per-loan
        # lock, and only the fields this request sent are laid over it.
        period = (month and _month(month)) or company_time.today().isoformat()[:7]
        try:
            data, row = await asyncio.to_thread(_save_loan_fresh_sync, loan_id, period, apply, by)
        finally:
            await asyncio.to_thread(_clear_tables_cache)
    if setting_patch:
        await asyncio.to_thread(_save_settings_sync, loan_id, str(cur.get("entity_code") or ""), setting_patch, user["email"])
    if changed or setting_patch:
        changes = {k: getattr(body, k) for k in sorted(sent)}
        await asyncio.to_thread(_audit_sync, user, "accounting_loan_changed", loan_id,
                                {"lender": row.get("lender"), "entity": cur.get("entity_code"), "glAccount": row.get("gl_account"), "changes": changes})
    _forget(user["email"])
    kept_now = (await asyncio.to_thread(_settings_sync, [loan_id])).get(loan_id) or {}
    out = {"ok": True, "row": data.get("row") or row, "loan": typed_view(row, kept_now), "ledger": bool(sent & _LEDGER_FIELDS)}
    if setting_patch.get("collateral") is not None:
        # As the review would word it, so the screen shows it now and not after the ledger is read again.
        shown = (await asyncio.to_thread(_collateral_sync, [{"id": loan_id}], {loan_id: setting_patch}, user))[0]
        out["collateral"] = {k: v for k, v in shown.items() if k != "id"}
    return out


def _remove_loan_sync(loan_id: str, cur: dict, dismiss: bool, user: dict) -> None:
    """What Nexus keeps beside a removed loan goes with it - its amortization
    schedule, stress scenarios, settings (interest account, Egnyte folders,
    type, stress exclusion) - and a ledger loan is remembered as removed so
    the ledger setup does not offer it again. Audited."""
    entity, gl = str(cur.get("entity_code") or ""), str(cur.get("gl_account") or "").strip()
    db = database.SessionLocal()
    try:
        db.query(models.AccountingLoanSchedule).filter(models.AccountingLoanSchedule.loan_id == loan_id).delete(synchronize_session=False)
        db.query(models.AccountingLoanStressScenario).filter(models.AccountingLoanStressScenario.loan_id == loan_id).delete(synchronize_session=False)
        db.query(models.AccountingLoanSetting).filter(models.AccountingLoanSetting.loan_id == loan_id).delete(synchronize_session=False)
        now = datetime.now(timezone.utc).isoformat(timespec="seconds")
        if dismiss:
            row = db.query(models.AccountingLoanDismissed).filter(models.AccountingLoanDismissed.entity_code == entity,
                                                                  models.AccountingLoanDismissed.gl_account == gl).first()
            if not row:
                row = models.AccountingLoanDismissed(id=str(uuid.uuid4()), entity_code=entity, gl_account=gl)
                db.add(row)
            row.loan_id, row.lender, row.title = loan_id, str(cur.get("lender") or "")[:200], str(cur.get("notes") or "")[:200]
            row.dismissed_by, row.dismissed_at = user.get("email") or "", now
        db.add(models.AuditLog(timestamp=now, user_email=user.get("email") or "", user_role=user.get("role", "") or "", action="accounting_loan_removed",
                               resource_type="accounting_loan", resource_id=loan_id,
                               details=json.dumps({"lender": cur.get("lender"), "loanNo": cur.get("loan_no"), "entity": entity, "glAccount": gl,
                                                   "balanceSource": cur.get("balance_source"), "dismissed": dismiss}, default=str)))
        db.commit()
    finally:
        db.close()


@router.delete("/{loan_id}")
async def delete_loan(loan_id: str, user: dict = Depends(_edit), scope: dict = Depends(entity_scope), db: Session = Depends(get_db)):
    """Remove a loan (Charmi, Oct 7: "there should be a delete option"). The
    fin_loans row is deleted where it was created - the accounting app, through
    the same row-delete Data > Loans uses. A loan set up from the ledger is
    remembered as removed (entity + GL account) so + Add > From the Ledger
    does not offer it again; ticking it there under Show Removed sets it up
    again. Its schedule, scenarios and settings go with it."""
    rows = await _loan_rows(scope, company_time.today().isoformat()[:7])
    cur = next((r for r in rows if str(r.get("id")) == loan_id), None)
    if not cur:
        raise HTTPException(status_code=404, detail="Loan not found in your entities.")
    await _limit(scope, str(cur.get("entity_code") or "") or None, None)
    accounting_dashboard._require_configured()
    by = await asyncio.to_thread(accounting_dashboard._display_name, db, user["email"])
    try:
        await asyncio.to_thread(_send, {"op": "row-delete", "table": "fin_loans", "match": {"id": loan_id}, "by": by})
    finally:
        await asyncio.to_thread(_clear_tables_cache)
    dismiss = (cur.get("balance_source") or "manual") == "ledger" and bool(str(cur.get("gl_account") or "").strip())
    await asyncio.to_thread(_remove_loan_sync, loan_id, cur, dismiss, user)
    _forget(user["email"])
    return {"ok": True, "loanId": loan_id, "dismissed": dismiss}
