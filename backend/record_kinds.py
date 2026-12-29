"""One list of record kinds (Neil, 12/05/2026 - One Record Reference).

A record reference is `<kind>:<id>`. Before this, the kinds were typed out by
hand in three files that had to agree, and only five existed. This is the ONE
list: a kind says how to FIND a record by words, how to GET one by id, and -
through both - who may see it, by calling its own module's access rule. No
kind has an access rule of its own, and a record the caller could not open in
its module is never found, never named and never counted.

What reads this list:

  links          `REF` / `IN_HTML` are the only spelling of a record ref - the
                 Notes sanitizer and record_links both import them from here.
  header search  GET /records/search asks every kind that has a `find` (a kind
                 with none keeps its module's own search route, which the
                 header already reads).
  [[ picker      the same route.
  Mentioned In   record_links.mentions lists who links a ref of any kind.
  a From line    GET /records/resolve names the record something was made from.

Adding a kind = one `_add(...)` here and one row in the browser's list
(frontend/src/lib/recordKinds.js - test_record_kinds.py fails when the two
lists differ). It then works in all five.

A row is {"kind", "id", "title", "detail"} plus what that kind's opener needs
(a person's `email`). `detail` is one short line of plain words.
"""
import asyncio
import re
from dataclasses import dataclass
from datetime import datetime
from typing import Callable, Optional

from fastapi import HTTPException
from sqlalchemy import and_, func, or_
from sqlalchemy.exc import SQLAlchemyError

import request_memo

ID = r"[A-Za-z0-9_\-.]{1,100}"
MAX_FIND = 8


@dataclass(frozen=True)
class Kind:
    key: str
    label: str                          # one of them: "Property"
    plural: str                         # a group of them: "Properties"
    get: Callable                       # (db, user, id) -> row | None
    find: Optional[Callable] = None     # (db, user, text, limit, words=()) -> [row]; None = its module's own search route


KINDS: dict = {}


def _add(key, label, plural, get, find=None):
    KINDS[key] = Kind(key, label, plural, get, find)


def _row(kind, rid, title, detail="", **more):
    return {"kind": kind, "id": str(rid), "title": (title or "").strip(), "detail": (detail or "").strip(), **more}


def _rank(rows, text, name=lambda r: r["title"]):
    """A name that starts with the words first, then alphabetical (the header search's rule)."""
    t = text.lower()
    return sorted(rows, key=lambda r: (0 if name(r).lower().startswith(t) else 1, name(r).lower()))


def _holding(rows, text, words, hay) -> list:
    """The rows whose `hay(row)` holds the phrase. When none does and the
    caller gave `words` (an assistant's search, 12/28/2026), the ones that
    hold every word, in any order - the same rows, read once."""
    t = text.lower()
    return [r for r in rows if t in hay(r).lower()] or (
        [r for r in rows if all(w in hay(r).lower() for w in words)] if words else [])


def _like_all(terms, *cols):
    """The SQL of the same test: every one of `terms` in one column or another."""
    return and_(*[or_(*[func.lower(c).like(f"%{t}%") for c in cols]) for t in terms])


def _level(user) -> int:
    return int((user or {}).get("level") or 0)


def _external(user) -> bool:
    return bool((user or {}).get("external"))


# ── notes, tasks, tickets: the rows record_links already reads ────────────────

def _get_note(db, user, rid):
    import record_links
    it = record_links._note_item(db, user, rid)
    return _row("note", it["id"], it["title"], "Board" if it["kind"] == "board" else "") if it else None


def _get_task(db, user, rid):
    import record_links
    it = record_links._task_item(db, user, rid)
    return _row("task", it["id"], it["title"], "Done" if it["done"] else "") if it else None


def _get_ticket(db, user, rid):
    import record_links
    it = record_links._ticket_item(db, user, rid, False)
    if not it:
        return None
    digits = "".join(c for c in (it.get("code") or "") if c.isdigit())
    return _row("ticket", it["id"], it["title"], " · ".join(x for x in (f"#{int(digits)}" if digits else "", "Done" if it["done"] else "") if x))


# ── a construction job, a Knowledge Base page ─────────────────────────────────

def _get_job(db, user, rid):
    import models
    from routers import construction
    p = db.get(models.ConstructionProject, rid)
    if p is None or p.deleted_at or not construction._may_read(db, user, p):
        return None
    return _row("job", p.id, p.name, " · ".join(x for x in (p.code or "", p.address or "") if x))


def _get_kb(db, user, rid):
    import models
    import kb_access
    d = db.get(models.KbDocument, rid)
    if d is None or d.status != "approved" or not kb_access.readable([d], user, db):
        return None
    return _row("kb", d.id, d.title, d.doc_code or "")


# ── a property (Asset Management) ─────────────────────────────────────────────

def _property_rows(db, user):
    """The properties this caller may open: Asset Management's gate, its
    privacy rule and its scope rows (place_view / property_assets)."""
    import place_links
    import place_view
    from routers import property_assets as PA
    if not place_view.may_open_assets(db, user):
        return []

    def load():
        visible = PA._visible_ids(db, user)
        return [p for p in place_links.live_properties(db) if p.id in visible]
    # Once a request for this caller: twenty refs resolved read the assets once, not twenty times (12/28/2026).
    return list(request_memo.get(db, f"record_kinds.properties:{(user or {}).get('email')}:{_level(user)}", load))


def _property_row(p):
    import property_links
    d = p.payload or {}
    where = ", ".join(x for x in (str(d.get("city") or "").strip(), str(d.get("state") or "").strip()) if x)
    return _row("property", p.id, property_links.display_name(p), where)


def _get_property(db, user, rid):
    return next((_property_row(p) for p in _property_rows(db, user) if p.id == rid), None)


def _find_property(db, user, text, limit, words=()):
    import place_view

    def hay(p):
        d = p.payload or {}
        return " ".join(str(x or "") for x in (p.name, d.get("name"), d.get("siteName"), d.get("address"), d.get("addressRaw"),
                                               d.get("city"), d.get("county"), d.get("state"), d.get("zip")))
    t = text.lower()
    hits = sorted(((p, _property_row(p)) for p in _holding(_property_rows(db, user), text, words, hay)),
                  key=lambda h: (0 if h[1]["title"].lower().startswith(t) else 1, h[1]["title"].lower()))[:limit]
    out = []
    read = place_view._Reads(db, user)         # what these rows share is read once, not once a row
    if hits:
        read.places([p for p, _ in hits])
    for p, row in hits:
        # What is open there, when its tickets are this caller's to see (place_view.tickets).
        tk = place_view.tickets(db, user, p, read)
        if tk and tk.get("open"):
            said = f"{tk['open']} open ticket{'' if tk['open'] == 1 else 's'}"
            row["detail"] = " · ".join(x for x in (row["detail"], said) if x)
        out.append(row)
    return out


# ── a Cubby facility (Operations) ─────────────────────────────────────────────

def _facility_rows(db, user):
    import models
    import ops_access
    import place_view
    if not place_view.may_open_operations(db, user):
        return []

    def load():
        reach = ops_access.reach(user, db)
        return [f for f in db.query(models.CubbyFacility).filter(models.CubbyFacility.enabled.is_(True)).all()
                if ops_access.sees(reach, f.facility_id)]
    return list(request_memo.get(db, f"record_kinds.facilities:{(user or {}).get('email')}:{_level(user)}", load))


def _facility_row(f):
    return _row("facility", f.facility_id, f.name or (f.data or {}).get("internalName") or f.facility_id, "Operations")


def _get_facility(db, user, rid):
    return next((_facility_row(f) for f in _facility_rows(db, user) if f.facility_id == rid), None)


def _find_facility(db, user, text, limit, words=()):
    hits = _holding(_facility_rows(db, user), text, words,
                    lambda f: " ".join(str(x or "") for x in (f.name, (f.data or {}).get("internalName"))))
    return _rank([_facility_row(f) for f in hits], text)[:limit]


# ── a person (the curated Nexus People directory) ─────────────────────────────

def _people(db, user):
    """The directory this caller's pickers already load (routers/myhr.py
    people_directory: the company wall, no guests) - never an M365 list."""
    if _external(user):
        return []
    from routers.myhr import people_directory
    return people_directory(include_external=False, user=user, db=db) or []


def _person_row(emp_id, p):
    return _row("person", emp_id, p.get("name") or p.get("email"),
                " · ".join(x for x in (p.get("title") or "", p.get("department") or "") if x), email=p.get("email") or "")


def _get_person(db, user, rid):
    import models
    e = db.get(models.NexusEmployee, rid)
    email = (getattr(e, "work_email", "") or "").lower()
    if not email:
        return None
    return next((_person_row(rid, p) for p in _people(db, user) if (p.get("email") or "").lower() == email), None)


def _find_person(db, user, text, limit, words=()):
    import models
    hits = _rank(_holding(_people(db, user), text, words, lambda p: f"{p.get('name') or ''}\n{p.get('email') or ''}"),
                 text, name=lambda p: p.get("name") or "")[:limit]
    if not hits:
        return []
    ids = {(e.work_email or "").lower(): e.id for e in db.query(models.NexusEmployee)
           .filter(models.NexusEmployee.work_email.in_([p["email"] for p in hits])).all()}
    return [_person_row(ids[p["email"].lower()], p) for p in hits if p["email"].lower() in ids]


# ── a document (the Documents library) ────────────────────────────────────────

_DOC_WORDS = {"sheet": "Sheet"}


def _get_document(db, user, rid):
    from routers import documents
    try:
        d = documents._get_readable(db, rid, user)
    except HTTPException:
        return None
    return _row("document", d.id, d.title, _DOC_WORDS.get(d.kind or "", "Document"))


def _find_document(db, user, text, limit, words=()):
    from routers import documents
    try:
        rows = documents.document_library(q="", user=user, db=db)
    except HTTPException:
        return []
    # An envelope is Nexus Sign's row, not a document of its own - left out BEFORE the cut (12/28/2026: asked
    # with the words, the library cut documents and envelopes together at 20, and envelopes crowded documents out).
    docs = _holding([r for r in rows if r.get("kind") == "document"], text, words, lambda r: r.get("title") or "")
    return _rank([_row("document", r["id"], r["title"], _DOC_WORDS.get(r.get("docKind") or "", "Document"))
                  for r in docs], text)[:limit]


# ── a vendor (Intacct's, through Accounting > Vendors) ────────────────────────

def _may_open_vendors(db, user) -> bool:
    import auth
    return _level(user) >= 4 or auth._module_level((user or {}).get("email", ""), "accounting", db) >= 1


async def _vendors(text, allowed):
    """Vendors as the accounting app has them, inside the caller's entity
    access - the list Accounting > Vendors shows (accounting_partners.list_partners)."""
    from routers import accounting, accounting_partners
    raw = await accounting_partners._get({"kind": "vendor", "q": text})
    records = [accounting_partners._record(p) for p in raw if isinstance(p, dict)]
    if allowed is not None:
        reach = await accounting._with_children(allowed) if allowed else set()
        records = [r for r in records if not r["entity"] or r["entity"] in reach]
    return records


def _vendor_records(db, user, text):
    if not _may_open_vendors(db, user):
        return []
    from routers import accounting
    # Books that cannot be read raise: `_quietly` finds no vendor then, and `search` can say so (12/28/2026).
    return asyncio.run(_vendors(text, accounting.allowed_entities(user, db)))


def _vendor_row(r):
    name = r.get("displayName") or r.get("name") or r.get("id")
    return _row("vendor", r["id"], name, r["id"] if r["id"] != name else "")


def _get_vendor(db, user, rid):
    return next((_vendor_row(r) for r in _vendor_records(db, user, rid) if str(r.get("id") or "") == rid), None)


def _find_vendor(db, user, text, limit, words=()):
    def held(asked, need):
        return [r for r in _vendor_records(db, user, asked) if r.get("id") and re.fullmatch(ID, str(r["id"]))
                and all(w in " ".join(str(r.get(k) or "") for k in ("displayName", "name", "id")).lower() for w in need)]
    # The books look for a phrase: for words in any order they are asked for the longest, and the rest is checked here.
    hits = held(text, [text.lower()]) or (held(max(words, key=len), words) if words else [])
    return _rank([_vendor_row(r) for r in hits], text)[:limit]


# ── a form entry (Documents > Forms) and a recurring expense (Accounting) ─────
# Neither is searched for or linked with [[ yet: they are here so a task made
# from one can say where it came from (tasks.origin_ref, the From line).

def _us_day(iso) -> str:
    try:
        return datetime.fromisoformat(str(iso or "")[:10]).strftime("%m/%d/%Y")
    except ValueError:
        return ""


def _get_entry(db, user, rid):
    """A filled form, by the ONE form reach rule (form_audience.viewer_reach)."""
    import form_audience
    import models
    E = models.DocFormEntry
    row = db.query(E).filter(E.id == rid, E.deleted_at == "").first()
    if row is None or not form_audience.viewer_reach(db, user)(row):
        return None
    P = models.NexusEmployee
    who = db.query(P.first_name, P.last_name).filter(func.lower(P.work_email) == (row.submitted_by or "").lower()).first()
    by = " ".join(x for x in (who or ()) if x).strip() or row.submitted_by or ""
    return _row("entry", row.id, row.title or "Form Entry",
                " · ".join(x for x in (by, _us_day(row.submitted_at)) if x))


def _get_expense(db, user, rid):
    """A Expense Roll line: the Accounting grant and the caller's
    entity access, as the tracker itself asks (routers/accounting_mre.py)."""
    import models
    if not _may_open_vendors(db, user):
        return None
    row = db.get(models.RecurringExpense, rid)
    if row is None:
        return None
    from routers import accounting
    allowed = accounting.allowed_entities(user, db)
    if allowed is not None:
        try:
            reach = asyncio.run(accounting._with_children(allowed)) if allowed else set()
        except HTTPException:
            return None
        if (row.entity_code or "") not in reach:
            return None
    return _row("expense", row.id, row.vendor_name or row.vendor_id or "Recurring Expense",
                " · ".join(x for x in (row.entity_name or row.entity_code or "", "Expense Roll") if x))


# ── an Underwriting deal ──────────────────────────────────────────────────────
# Underwriting's own gate (routers/underwriting._rank: the grant at Viewer and
# above, an Administrator, never an outside guest). A deal in the Trash is not
# found and not named.

def _may_open_deals(db, user) -> bool:
    from routers import underwriting
    return bool((user or {}).get("email")) and underwriting._rank(user, db) >= 1


def _deal_row(d):
    from routers import underwriting
    place = ", ".join(x for x in ((d.city or "").strip(), (d.state or "").strip()) if x)
    return _row("deal", d.id, d.name or "Deal", " · ".join(x for x in (underwriting.KIND_LABELS.get(d.kind, ""), place) if x))


def _get_deal(db, user, rid):
    import models
    if not _may_open_deals(db, user):
        return None
    from routers.underwriting import _mine_or_real
    d = db.get(models.UwDeal, rid)
    return _deal_row(d) if d is not None and not d.deleted_at and _mine_or_real(d, user) else None


def _find_deal(db, user, text, limit, words=()):
    import models
    if not _may_open_deals(db, user):
        return []
    D = models.UwDeal
    from routers.underwriting import visible_deals

    def held(terms):
        return (visible_deals(db.query(D), user).filter(D.deleted_at == "").filter(_like_all(terms, D.name, D.city, D.address))
                .order_by(D.updated_at.desc()).limit(40).all())
    rows = held([text.lower()]) or (held(words) if words else [])
    return _rank([_deal_row(d) for d in rows], text)[:limit]


# ── an Investor Relations deal ("Investment", Neil 12/10/2026) ──────────────────
# Investor Relations' own read gate (investor_relations.require_ir_view: an
# Administrator, or a supervisor and up with the grant; never a portal
# investor or an outside guest). Its line names what and where - never a figure.

def _may_open_investments(db, user) -> bool:
    from routers import ir_underwriting
    return bool((user or {}).get("email")) and ir_underwriting.ir_view(user, db)


def _investment_row(f):
    return _row("investment", f.id, f.name or "Investment",
                " · ".join(x for x in ((f.property_name or f.strategy or "").strip(), "Investor Relations") if x))


def _get_investment(db, user, rid):
    import models
    if not _may_open_investments(db, user):
        return None
    f = db.get(models.IrFund, rid)
    return _investment_row(f) if f is not None else None


def _find_investment(db, user, text, limit, words=()):
    import models
    if not _may_open_investments(db, user):
        return []
    F = models.IrFund

    def held(terms):
        return (db.query(F).filter(_like_all(terms, F.name, F.property_name, F.entity_name))
                .order_by(F.updated_at.desc()).limit(40).all())
    rows = held([text.lower()]) or (held(words) if words else [])
    return _rank([_investment_row(f) for f in rows], text)[:limit]


# ── the list ──────────────────────────────────────────────────────────────────
# Order is the order groups are shown in. Append; never reorder a shipped kind.

_add("note", "Note", "Notes", _get_note)
_add("task", "Task", "Tasks", _get_task)
_add("job", "Job", "Jobs", _get_job)
_add("kb", "Knowledge Base", "Knowledge Base", _get_kb)
_add("ticket", "Ticket", "Tickets", _get_ticket)
_add("property", "Property", "Properties", _get_property, _find_property)
_add("facility", "Facility", "Facilities", _get_facility, _find_facility)
_add("person", "Person", "People", _get_person, _find_person)
_add("document", "Document", "Documents", _get_document, _find_document)
_add("vendor", "Vendor", "Vendors", _get_vendor, _find_vendor)
_add("entry", "Form Entry", "Form Entries", _get_entry)
_add("expense", "Recurring Expense", "Recurring Expenses", _get_expense)
_add("deal", "Deal", "Deals", _get_deal, _find_deal)
_add("investment", "Investment", "Investments", _get_investment, _find_investment)

REF = re.compile(rf"^({'|'.join(KINDS)}):{ID}$")
IN_HTML = re.compile(rf'data-ref="((?:{"|".join(KINDS)}):{ID})"')


def split(ref: str):
    """('kind', 'id') of a well-formed ref, else ('', '')."""
    if not isinstance(ref, str) or not REF.match(ref):
        return "", ""
    kind, _, rid = ref.partition(":")
    return kind, rid


# ── the two readers ───────────────────────────────────────────────────────────

def _quietly(what, fn, *args, broke=None):
    """One kind that fails never blanks the others. `broke()` is called when it
    could not be read - never when the module refused the caller."""
    try:
        return fn(*args)
    except HTTPException as e:
        if broke is not None and e.status_code not in (401, 403, 404):
            broke()
    except Exception as e:  # noqa: BLE001 - a search row is never worth a 500
        print(f"[record-kinds] {what}: {e}")
        if isinstance(e, SQLAlchemyError):
            db = args[0]
            db.rollback()       # Postgres refuses every statement after a failed one: the kinds after it still answer
        if broke is not None:
            broke()
    return None


_SMALL = {"the", "an", "of", "for", "at", "in", "on", "to", "and", "with", "my"}


def any_order(text: str) -> tuple:
    """The words of `text` that matter, for `words`; () when that is the phrase itself."""
    t = " ".join((text or "").lower().split())
    words = tuple(dict.fromkeys(w for w in re.findall(r"[^\W_]+", t) if w not in _SMALL and (len(w) > 1 or w.isdigit())))[:8]
    return () if words == (t,) else words


def search(db, user, text: str, kinds=None, limit: int = 5, *, words=(), failed: Optional[list] = None) -> list:
    """[{kind, label, rows}] for the kinds that find by words, in list order,
    empty groups left out. `kinds` narrows which are asked. An assistant's
    search (nexus_mcp_records.py) also gives `words` (`any_order`: what to
    look for when a kind holds no such phrase) and `failed`, a list that is
    given each kind that could not be read."""
    text = (text or "").strip()[:120]
    if len(text) < 2:
        return []
    limit = max(1, min(int(limit or 5), MAX_FIND))
    out = []
    for k in KINDS.values():
        if k.find is None or (kinds and k.key not in kinds):
            continue
        rows = _quietly(f"find {k.key}", k.find, db, user, text, limit, *([words] if words else []),
                        broke=None if failed is None else (lambda key=k.key: failed.append(key))) or []
        if rows:
            out.append({"kind": k.key, "label": k.plural, "rows": rows})
    return out


def resolve(db, user, refs, *, failed: Optional[list] = None) -> dict:
    """{ref: row | None} - a record as it is now, for someone who may open it;
    None says nothing about why (gone, or not theirs). `failed`, when given,
    gets each ref that could not be read at all."""
    out = {}
    for ref in list(dict.fromkeys(refs or []))[:50]:
        kind, rid = split(ref)
        out[ref] = _quietly(f"get {ref}", KINDS[kind].get, db, user, rid,
                            broke=None if failed is None else (lambda r=ref: failed.append(r))) if kind else None
    return out
