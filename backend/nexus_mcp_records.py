"""One search across Nexus, and vendor lookup, on the Nexus MCP server (Neil,
12/26/2026: "the search is helpful too as well as making sure we can find
vendor information. Any information that comes out should provide the sources
to the mcp so we can back validate any mess ups"; docs/Nexus-MCP.md).

READ ONLY. Nothing here has an access rule of its own - each tool calls the
function the screen calls, as the caller, at every call:
  search_nexus   the header search's sources: record_kinds.search (the ONE
                 list) for the kinds it finds, and for the rest each module's
                 own search - tasks.search_everything, tickets.search_tickets,
                 kb.search, notes.search_notes, construction_jobs.search_jobs.
                 A kind that holds no such phrase is asked for the words in any
                 order (12/28/2026), through that module's same access rule
  resolve_refs   record_kinds.resolve
  find_vendors   routers.vendor_book.find (who may: vendor_book.may_pick)
  get_vendor     accounting_partners.partner_record (the vendor record screen:
                 the Accounting door and the caller's entity access), the
                 papers (vendor_book, construction_subs.get_compliance) and
                 routers.vendor_book.work

Every answer carries `source`, every row its `ref` (`<kind>:<id>`) and, where
the record has an address of its own, `open`.

Never from here, on purpose: an Ask HR ticket (not even the caller's own - the
header search finds those, this server never does); an HR paper in the
Documents library, for anyone without HR access (`_hr_papers`; Neil,
12/28/2026: "if they have access to HR they should see it"); a figure on a deal or an
investment; more of a person than name, work email and job title; and of a
vendor never a bank, ACH, routing or account number, a tax id, a 1099 amount,
a balance, a payment, a ticket's maintenance cost or any other dollar figure.
A vendor's address and contact are for whoever reads them on the vendor record
in Accounting, nobody else. Every field leaves through an allow-list.

One thing to know: partner_record is the screen's own read, so like the screen
it closes an approved change request once Intacct holds its value, and it
reads the vendor's ledger activity, which is dropped here unread.
"""
from __future__ import annotations

import asyncio
from urllib.parse import quote

from fastapi import HTTPException
from sqlalchemy.orm import Session

import auth
import models
import nexus_mcp_source as SRC
import record_kinds

LIMIT_MAX = REFS_MAX = 20
_RO = {"readOnlyHint": True, "destructiveHint": False, "idempotentHint": True, "openWorldHint": False}
_QUERY = {"type": "string", "minLength": 2, "maxLength": 200, "description": "Words to look for (2 characters or more)."}
_LIMIT = {"type": "integer", "minimum": 1, "maximum": LIMIT_MAX}

# The kinds whose module has a search route of its own (the header asks each);
# every other kind that is found by words goes through GET /records/search.
_OWN = ("note", "task", "job", "kb", "ticket")
SEARCHED = [k for k, kind in record_kinds.KINDS.items() if kind.find is not None or k in _OWN]
READ_WITH = {"task": "get_task", "ticket": "get_ticket", "kb": "get_kb_page", "note": "get_note",
             "property": "get_property", "job": "construction_job", "person": "find_people", "vendor": "get_vendor"}
PLACE = {"note": "Dashboard > Notes", "task": "Tasks", "job": "Construction", "kb": "Knowledge Base",
         "ticket": "Tickets", "property": "Asset Management > Properties", "facility": "Operations",
         "person": "Team > Contact Directory", "document": "Documents", "vendor": "Accounting > Vendors & Customers",
         "entry": "Documents > Forms", "expense": "Accounting > Expense Roll", "deal": "Underwriting",
         "investment": "Investor Relations"}
# A record's own address, as frontend/src/lib/recordKinds.js gives it. A kind
# that opens inside its module's list (a person, a document, a vendor, a
# facility) has none, and gets no `open` rather than a guess.
_ADDRESS = {"note": ("dashboard", "notes:{}"), "job": ("construction", "project:{}"), "kb": ("sop", "page:{}"),
            "property": ("property-asset", "a:{}:property"), "entry": ("documents", "documents-forms:entry:{}"),
            "deal": ("underwriting", "d:{}"), "investment": ("investor-relations", "investor-funds~{}")}
PAPERS = {"ok": "current", "expiring": "expiring", "expired": "expired", "missing": "nothing on file"}
NOT_THERE = "Not found, or not yours to open."
# A file that is there but not this caller's says so, so a mistake can be put right (Neil, 12/28/2026) - by
# its id only, never with its title, its owner or that it is HR's. A SEARCH never hints that something matched:
# it carries HR_LEFT_OUT for everyone without HR access, the same words whether or not anything did.
NO_ACCESS = "You do not have access to this file. If that looks wrong, ask a Nexus administrator to check your access."
IN_HR_RECORDS = "This file is not read through an assistant. Open it in Nexus, in Documents > HR Records."
HR_LEFT_OUT = ("HR documents are not searched for you: that takes HR access. If you should have it, ask a Nexus "
               "administrator.")
NOT_READ = "Could not be read just now. Try again shortly."          # its system did not answer (the books are down)
NO_VENDORS = "Looking up vendors is for managers, the service desk, Asset Management editors and Accounting."
BOOKS_DOWN = "The accounting app did not answer"
RECORD_DOWN = (f"{BOOKS_DOWN} (424), so the vendor's status, address and contact could not be read. "
               "Papers and work are from Nexus.")
VENDOR_TOOLS = {"find_vendors", "get_vendor"}


def _tool(name: str, title: str, description: str, required: list, props: dict) -> dict:
    return {"name": name, "title": title, "description": description, "annotations": dict(_RO),
            "inputSchema": {"type": "object", "additionalProperties": False, "required": required, "properties": props}}


READ_TOOLS = [
    _tool("search_nexus", "Search Nexus",
          "Search all of Nexus at once - start here when you do not know where something lives. Finds open tasks, tickets, Knowledge "
          "Base pages, notes, jobs, properties, facilities, people, documents, vendors, Underwriting deals and investments the "
          "caller may open, grouped by kind. Each row has its ref (kind:id); read one with the tool in the group's `readWith`, "
          "giving it the part after the colon (find_people takes the email). `more` = a group has further matches: narrow the "
          "words or `kinds`. `couldNotSearch` = not searched just now, so never say it is not there. Never an Ask HR "
          "ticket or a deal's figures; an HR paper only for someone with HR access "
          "(`notIncluded` says when those are left out).",
          ["query"], {"query": _QUERY,
                      "kinds": {"type": "string", "minLength": 0, "maxLength": 200,
                                "description": "Leave out to search everything, or name kinds, comma-separated: "
                                               + ", ".join(SEARCHED) + "."},
                      "limit": {**_LIMIT, "description": "Rows for each kind, 20 at most (default 10). Places, people, "
                                                         f"documents, vendors and deals give {record_kinds.MAX_FIND} each at most."}}),
    _tool("resolve_refs", "Resolve Record References",
          "The title, one line and link of records named by reference (kind:id, like task:abc). One that does not exist or "
          "that the caller may not open comes back in `notFound`; a file with `noAccess` is there but not theirs: pass its note on.",
          ["refs"], {"refs": {"type": "string", "minLength": 3, "maxLength": 2400,
                              "description": f"References, comma-separated, {REFS_MAX} at most."}}),
    _tool("find_vendors", "Find Vendors",
          "Vendors from the books (Intacct) by name or id: vendor id, name, active or not, and the state of its papers (current, "
          "expiring, expired, nothing on file). Never a contact or a dollar figure; get_vendor reads one.",
          ["query"], {"query": _QUERY, "limit": {**_LIMIT, "description": "How many, 20 at most (default 10)."}}),
    _tool("get_vendor", "Get Vendor",
          "One vendor, by id or exact name: active or not, its papers, and the tickets, jobs and properties it worked on that the "
          "caller may open. With Accounting access also status, terms, business address and contact. Never bank details, a tax "
          "id, balances, payments or any dollar figure (spend: accounting_spend_by_vendor).",
          [], {"id": {"type": "string", "minLength": 1, "maxLength": 60, "description": "The vendor id, from find_vendors."},
               "name": {"type": "string", "minLength": 2, "maxLength": 200, "description": "The vendor's exact name, when the id is not known."}}),
]
READS = {t["name"] for t in READ_TOOLS}


# ── Doors ────────────────────────────────────────────────────────────────────
_accounting_door = auth.require_module_grant("accounting", "viewer")     # the one on accounting_partners.router


def _may_pick(user: dict, db: Session) -> bool:
    from routers import vendor_book
    return bool(vendor_book.may_pick(db, dict(user)))


def _door(user: dict, db: Session) -> None:
    if not _may_pick(user, db):
        raise HTTPException(403, NO_VENDORS)


def _has_accounting(user: dict, db: Session) -> bool:
    try:
        _accounting_door(user=dict(user), db=db)
        return True
    except HTTPException:
        return False


def hidden(names, user: dict, db: Session) -> set:
    """Of these tools, the ones this person must not be shown: the vendor tools,
    for someone who may not pick a vendor from the books. Search is everyone's -
    each kind answers by its own module's rule."""
    mine = {n for n in names if n in VENDOR_TOOLS}
    return mine if mine and not _may_pick(user, db) else set()


# ── Rows ─────────────────────────────────────────────────────────────────────
def _join(*parts) -> str:
    return " · ".join(str(p) for p in parts if p)


def _open(kind: str, rid: str, desk: bool = False) -> str:
    i = quote(str(rid), safe="")
    if kind == "task":            # the task emails' own link (task_mail_templates._task_url)
        base = SRC.link("tasks", "mine")
        return f"{base}?task={i}" if base else ""
    if kind == "ticket":          # the desk for an agent, the Help Center for everyone else (ticket_mail_templates)
        base = SRC.link("tickets" if desk else "help-center")
        return f"{base}?ticket={i}" if base else ""
    view, sub = _ADDRESS.get(kind, ("", ""))
    return SRC.link(view, sub.format(i)) if view else ""


def _row(kind: str, rid, title, detail: str = "", desk: bool = False, **more) -> dict:
    out = {"ref": f"{kind}:{rid}", "title": title or "", **{k: v for k, v in more.items() if v not in (None, "", [])}}
    if detail:
        out["detail"] = detail
    link = _open(kind, rid, desk)
    if link:
        out["open"] = link
    return out


def _job_titles(user: dict, db: Session) -> dict:
    """{work email: job title} from the People picker's own list (cached there)."""
    from routers import myhr
    return {(p.get("email") or "").lower(): p.get("title") or ""
            for p in myhr.people_directory(include_external=False, user=dict(user), db=db) or []}


def _listed(kind: str, r: dict, user: dict, db: Session, titles: dict, desk: bool = False) -> dict:
    """A record_kinds row ({kind, id, title, detail}) as it leaves. A person is
    name, work email and job title: the list's own line adds the department."""
    if kind != "person":
        return _row(kind, r["id"], r.get("title"), r.get("detail") or "", desk)
    if not titles:
        titles.update(_job_titles(user, db))
    email = r.get("email") or ""
    return _row("person", r["id"], r.get("title"), email=email, jobTitle=titles.get(email.lower(), ""))


def _ordinary_tickets(db: Session, ids: list) -> set:
    """Of these ticket ids, the ones an ordinary read finds - so never an Ask HR
    ticket: this query does not opt in, and database.py hides them from it."""
    if not ids:
        return set()
    T = models.TaskTicket
    return {i for (i,) in db.query(T.id).filter(T.id.in_(ids)).all()}


def _on_desk(user: dict, db: Session) -> bool:
    from routers import tickets
    return bool(tickets._has_desk_grant(dict(user), db))


# ── search_nexus ─────────────────────────────────────────────────────────────
# Each source answers {kind: (rows, how many matched or None)}.
def _tasks(q, limit, user, db) -> dict:
    import nexus_mcp_tools as T
    from routers import tasks
    got = tasks.search_everything(q=q, limit=limit, user=T._tasks_user(user, db), db=db)
    if not got["tasks"] and record_kinds.any_order(q):        # search_tasks' own read: the words in any order
        got = T._search_tasks({"query": " ".join(record_kinds.any_order(q)), "limit": limit}, user, db)
        return {"task": ([_row("task", t["id"], t["title"], t.get("projectName") or "", code=t.get("code"))
                          for t in got["tasks"]], got["total"])}
    return {"task": ([_row("task", t["id"], t["title"], _join(f"in {t['parentTitle']}" if t.get("parentTitle") else "",
                                                             t.get("projectName")), code=t.get("code"))
                      for t in got["tasks"]], (got.get("totals") or {}).get("tasks"))}


def _jobs(q, limit, user, db) -> dict:
    from routers import construction_jobs
    got = construction_jobs.search_jobs(q=q, limit=limit, user=dict(user), db=db)
    words = record_kinds.any_order(q)
    if words and not got["jobs"]:
        from routers import construction
        hits = sorted((p for p in construction._visible_projects(db, dict(user))
                       if all(w in f"{p.name or ''} {p.code or ''} {p.address or ''} {p.phase or ''}".lower() for w in words)),
                      key=lambda p: (p.name or "").lower())
        got = {"total": len(hits), "jobs": [{"id": p.id, "name": p.name, "code": p.code or "", "address": p.address or "",
                                             "status": p.status or "active"} for p in hits[:limit]]}
    return {"job": ([_row("job", j["id"], j["name"], _join(j.get("code"), j.get("address")), status=j.get("status"))
                     for j in got["jobs"]], got.get("total"))}


def _kb(q, limit, user, db) -> dict:
    from routers import kb
    # log=False: an assistant's guesses are not people's failed searches (Health).
    got = kb.search(q=q, type="", collection="", department="", limit=limit, log=False, user=dict(user), db=db)
    return {"kb": ([_row("kb", p["id"], p["title"], _join(p.get("type_label"), p.get("code"),
                                                         " / ".join(c.get("name") or "" for c in p.get("collection") or [])))
                    for p in got["results"]], None)}       # its own search already ranks by word, not by phrase


def _tickets_any_order(words, limit, user, db) -> list:
    """The tickets whose subject and number hold every word, by the ticket
    list's own rule (tickets.ListScope): one read, never an Ask HR ticket."""
    import ticket_confidential
    from routers import tickets
    t_, scope = models.TaskTicket, tickets.ListScope(db, dict(user))
    rows = (scope.apply(db.query(t_)).filter(record_kinds._like_all(words, t_.subject, t_.code))
            .order_by(t_.created_at.desc()).limit(200).all())
    rows = [t for t in rows if not ticket_confidential.is_confidential(t) and scope.admits(t)]
    return [{"id": t.id, "code": t.code or "", "subject": t.subject or "", "status": t.status or "",
             "view": "tickets" if scope.desk else "support"} for t in rows[:limit]]


def _tickets(q, limit, user, db) -> dict:
    from routers import tickets
    # header=True is the header's own ask (a typed number finds the ticket). It
    # also finds the caller's OWN Ask HR tickets, flagged: those are dropped
    # before the cut, and _ordinary_tickets is the backstop should the flag go.
    got = [t for t in tickets.search_tickets(q=q, limit=LIMIT_MAX, header=True, user=dict(user), db=db)["tickets"]
           if not t.get("confidential")]
    if not got and record_kinds.any_order(q):
        got = _tickets_any_order(record_kinds.any_order(q), LIMIT_MAX, user, db)
    plain = _ordinary_tickets(db, [t["id"] for t in got])
    return {"ticket": ([_row("ticket", t["id"], t["subject"], desk=t.get("view") == "tickets", code=t.get("code"),
                             status=t.get("status")) for t in got if t["id"] in plain][:limit], None)}


def _notes(q, limit, user, db) -> dict:
    from nexus_mcp_everyday import note_hits
    got = note_hits(q, limit, user, db)
    return {"note": ([_row("note", n["id"], n["title"] or "Untitled",
                           _join("Board" if n["kind"] == "board" else "Note", "" if n["mine"] else "Shared With You"))
                      for n in got], None)}


def _hr_reader(user: dict, db: Session) -> bool:
    from routers.hr import require_hr_read
    try:
        require_hr_read(user=dict(user), db=db)
        return True
    except HTTPException:
        return False


def _hr_papers(db: Session, user: dict, ids: list) -> set:
    """Of these document ids, the HR papers this caller is not named: about an
    employee, a candidate or a life event, or sent in an envelope Nexus Sign
    would only count here (nexus_mcp_company._kept_back). None for someone HR's
    own door lets in (require_hr_read, as documents.document_library asks it) -
    Neil, 12/28/2026: "It should be based on the users access and if they have
    access to HR they should see it". The app's own search is unchanged."""
    from nexus_mcp_company import _kept_back
    if not ids or _hr_reader(user, db):
        return set()
    D, R = models.Document, models.HrSignRequest
    out, sent = set(), {}
    for i in range(0, len(ids), 500):
        for did, emp, cand, event, rid in (db.query(D.id, D.employee_id, D.candidate_id, D.life_event_id, D.sign_request_id)
                                           .filter(D.id.in_(ids[i:i + 500])).all()):
            if emp or cand or event:
                out.add(did)
            elif rid:
                sent.setdefault(rid, set()).add(did)
    rids = list(sent)
    for i in range(0, len(rids), 500):
        for rid, kind, pay, emp, cand, cls in (db.query(R.id, R.link_kind, R.prints_pay, R.employee_id, R.candidate_id,
                                                        R.document_class).filter(R.id.in_(rids[i:i + 500])).all()):
            if _kept_back({"kind": kind or "", "printsPay": bool(pay), "employeeId": emp, "candidateId": cand, "docClass": cls}):
                out |= sent[rid]
    return out


def _documents(q, limit, user, db) -> dict:
    # Asked for all of them: the HR papers this caller is not named come out before the cut, so they never crowd out one that is.
    rows = record_kinds.KINDS["document"].find(db, dict(user), q, 100_000, record_kinds.any_order(q))
    hr = _hr_papers(db, user, [r["id"] for r in rows])
    rows = [r for r in rows if r["id"] not in hr]
    return {"document": ([_listed("document", r, user, db, {}) for r in rows[:limit]], len(rows))}


def _found(q, kinds, limit, user, db, failed) -> dict:
    titles: dict = {}
    groups = record_kinds.search(db, dict(user), q, kinds, limit, words=record_kinds.any_order(q), failed=failed)
    return {g["kind"]: ([_listed(g["kind"], r, user, db, titles) for r in g["rows"]], None) for g in groups}


_SOURCES = {"note": _notes, "task": _tasks, "job": _jobs, "kb": _kb, "ticket": _tickets, "document": _documents}


def _ask(kinds: list, fn, failed: list, db: Session) -> dict:
    """One source's answer. A module that refuses the caller finds nothing and is
    not named (what a person may not open is simply not there); a source that
    breaks is named in `failed` and the rest still answer."""
    try:
        return fn()
    except HTTPException as e:
        if e.status_code not in (401, 403, 404):
            failed.extend(kinds)
    except Exception as e:  # noqa: BLE001 - one module down never blanks the search
        print(f"[nexus-mcp-records] search {','.join(kinds)}: {type(e).__name__}")   # never the words searched for
        db.rollback()             # a statement that failed leaves the session unusable for the next source
        failed.extend(kinds)
    return {}


def _cap(kind: str, limit: int) -> int:
    return limit if kind in _SOURCES else min(limit, record_kinds.MAX_FIND)


def search_nexus(args: dict, user: dict, db: Session) -> dict:
    q = " ".join((args.get("query") or "").split())
    asked = [k.strip().lower() for k in (args.get("kinds") or "").split(",") if k.strip()]
    bad = [k for k in asked if k not in SEARCHED]
    if bad:
        raise HTTPException(422, f"Not a kind this searches: {', '.join(bad)}. The kinds are: {', '.join(SEARCHED)}.")
    want = [k for k in SEARCHED if not asked or k in asked]
    limit = int(args.get("limit") or 10)
    got, failed = {}, []
    for k in want:
        if k in _SOURCES:
            got.update(_ask([k], lambda fn=_SOURCES[k]: fn(q, limit, user, db), failed, db))
    listed = [k for k in want if k not in _SOURCES]
    if listed:                     # ONE call for every kind the list finds
        got.update(_ask(listed, lambda: _found(q, listed, limit, user, db, failed), failed, db))
    groups = []
    for k in want:
        rows, total = got.get(k) or ([], None)
        if rows:
            groups.append({"kind": k, "label": record_kinds.KINDS[k].plural, "in": PLACE[k],
                           **({"readWith": READ_WITH[k]} if k in READ_WITH else {}), "rows": rows,
                           **({"total": total} if total and total > len(rows) else {}),
                           # A group cut at its cap says so (12/28/2026): there may be others.
                           **({"more": True} if (total > len(rows) if total is not None else len(rows) >= _cap(k, limit)) else {})})
    out = {"query": q, "groups": groups}
    if failed:
        out["couldNotSearch"] = [{"kind": k, "label": record_kinds.KINDS[k].plural} for k in want if k in failed]
        out["note"] = "Some of Nexus could not be searched just now, so this is not everything. Try those kinds again."
    elif not groups:
        out["note"] = "Nothing you can open in Nexus matches that."
    if "document" in want and not _hr_reader(user, db):
        out["notIncluded"] = HR_LEFT_OUT          # always the same words: never a sign that something matched
    return {**out, "source": SRC.where("The search box in the Nexus header", query=q, kinds=want)}


# ── resolve_refs ─────────────────────────────────────────────────────────────
def resolve_refs(args: dict, user: dict, db: Session) -> dict:
    refs = list(dict.fromkeys(r.strip() for r in (args.get("refs") or "").split(",") if r.strip()))
    if not refs:
        raise HTTPException(422, "Give at least one reference, like task:abc123.")
    if len(refs) > REFS_MAX:
        raise HTTPException(422, f"{REFS_MAX} references at most in one call.")
    down: list = []
    got = record_kinds.resolve(db, dict(user), refs, failed=down)
    tickets = [row["id"] for row in got.values() if row and row["kind"] == "ticket"]
    plain = _ordinary_tickets(db, tickets)       # the list names a caller's own Ask HR ticket; this server never does
    hr = _hr_papers(db, user, [row["id"] for row in got.values() if row and row["kind"] == "document"])
    desk = bool(plain) and _on_desk(user, db)
    unseen = [r.partition(":")[2] for r in refs if r.startswith("document:") and (not got.get(r) or got[r]["id"] in hr)]
    there = ({f"document:{i}": src or "" for i, src in db.query(models.Document.id, models.Document.source)
              .filter(models.Document.id.in_(unseen)).all()} if unseen else {})
    packets = any(there.values()) and _hr_reader(user, db)        # HR reads those on its own screen: no access is not the reason
    titles: dict = {}
    named, missing = [], []
    for ref in refs:
        row = got.get(ref)
        if not row or (row["kind"] == "ticket" and row["id"] not in plain) or (row["kind"] == "document" and row["id"] in hr):
            missing.append({"ref": ref, "note": NOT_READ} if ref in down else
                           {"ref": ref, "note": IN_HR_RECORDS} if packets and there.get(ref) else
                           {"ref": ref, "noAccess": True, "note": NO_ACCESS} if ref in there else
                           {"ref": ref, "note": NOT_THERE})
            continue
        kind = row["kind"]
        named.append({**_listed(kind, row, user, db, titles, desk), "kind": record_kinds.KINDS[kind].label,
                      "in": PLACE[kind], **({"readWith": READ_WITH[kind]} if kind in READ_WITH else {})})
    return {"records": named, "notFound": missing,
            "source": SRC.where("Each record in its own module in Nexus", refs=refs)}


# ── Vendors ──────────────────────────────────────────────────────────────────
def _books(text: str) -> tuple:
    """(Intacct's vendors matching `text` as the picker reads them, True when the
    books did not answer). The picker's own wrapper turns a failure into
    "nothing found", which from here would read as "no such vendor"."""
    from routers import vendor_book
    try:
        raw = asyncio.run(vendor_book._search(text))
    except Exception as e:  # noqa: BLE001 - an HTTPException from the proxy, or the network itself
        print(f"[nexus-mcp-records] books: {type(e).__name__}")
        return [], True
    return [r for r in raw if r.get("id") and vendor_book._ID.match(str(r["id"]))], False


def _walled(found: list, user: dict, db: Session) -> list:
    """`found` less the vendors of an entity outside the caller's accounting
    entity access - the wall Accounting > Vendors and the vendor record kind
    keep (record_kinds._vendors). The picker itself shows them by name; an
    assistant does not carry a walled entity's vendors out of Nexus."""
    from routers import accounting
    allowed = accounting.allowed_entities(dict(user), db)
    if allowed is None:
        return found
    try:
        reach = asyncio.run(accounting._with_children(allowed)) if allowed else set()
    except Exception:  # noqa: BLE001 - the books did not answer: only the vendors tied to no entity
        reach = set(allowed)
    return [r for r in found if not r.get("entity") or r["entity"] in reach]


def _vendor_name(r: dict) -> str:
    return r.get("displayName") or r.get("name") or r.get("id") or ""


def find_vendors(args: dict, user: dict, db: Session) -> dict:
    from routers import vendor_book
    _door(user, db)
    q = " ".join(args["query"].split())[:120]      # the picker's own cut, so both reads are one
    if _books(q)[1]:              # asked first; the picker's read below is then answered from the short cache, not again
        raise HTTPException(424, f"{BOOKS_DOWN}, so vendors cannot be looked up right now. Try again shortly.")
    mine = {str(r["id"]) for r in _walled(_books(q)[0], user, db)}        # the short cache answers this second ask
    got = [v for v in vendor_book.find(q=q, user=dict(user), db=db)["vendors"] if str(v["id"]) in mine]
    ref = _has_accounting(user, db)             # the vendor kind is Accounting's: a ref only where it resolves
    rows = [{"id": v["id"], **({"ref": f"vendor:{v['id']}"} if ref else {}), "name": v["name"], "active": not v["inactive"],
             "papers": PAPERS.get(v["papers"]["state"], v["papers"]["state"]),
             **({"papersIssues": v["papers"]["issues"]} if v["papers"]["issues"] else {})}
            for v in got[:int(args.get("limit") or 10)]]
    out = {"vendors": rows, "total": len(got)}
    if not got:
        out["note"] = "No vendor in the books matches that."
    elif len(got) >= vendor_book.FIND_LIMIT:
        out["note"] = f"{vendor_book.FIND_LIMIT} or more vendors match: add a word to narrow it."
    return {**out, "source": SRC.where("Accounting > Vendors & Customers (the list the vendor picker offers)", query=q,
                                       papers="The vendor's Compliance tab, or a construction job's Subs tab")}


def _papers(vid: str, words: dict, user: dict, db: Session) -> dict:
    """The state in words for everyone who may pick; the dates and the W-9 for
    whoever keeps this vendor's papers (construction_subs.get_compliance: a
    Manager and above, Accounting, a manager of a job the sub is on)."""
    from routers import construction_subs
    out = {"state": PAPERS.get(words["state"], words["state"]), "issues": words["issues"]}
    try:
        c = construction_subs.get_compliance(vendor_id=vid, user=dict(user), db=db)["compliance"]
    except HTTPException:
        return out
    return {**out, "insuranceExpiresOn": c["coiExpiresOn"] or None, "workersCompExpiresOn": c["wcExpiresOn"] or None,
            "licenseExpiresOn": c["licenseExpiresOn"] or None, "w9OnFile": bool(c["w9OnFile"])}


def _work(work: dict, user: dict, db: Session) -> dict:
    """The Work tab, each section its own module's read. Never a ticket's
    maintenance cost (the desk's, and a dollar figure); a section the caller
    could not open is left out."""
    desk = bool(work["tickets"]) and _on_desk(user, db)
    out = {"tickets": [_row("ticket", t["id"], t["subject"], desk=desk, code=t["code"], status=t["status"],
                            createdOn=(t["createdAt"] or "")[:10]) for t in work["tickets"]],
           "jobs": [_row("job", j["id"], j["name"], trade=j["trade"], status=j["status"], onNow=bool(j["onNow"]))
                    for j in work["jobs"] or []]}
    if work["properties"] is not None:
        out["properties"] = [_row("property", p["id"], p["name"], why=p["why"]) for p in work["properties"]]
    return out


def _record(vid: str, user: dict, db: Session) -> tuple:
    """(the vendor as Accounting > Vendors & Customers shows it to this caller,
    cut to the allow-list; a note when it could not be read). The same words
    for a vendor that is not there and one in an entity the caller cannot read."""
    from routers import accounting, accounting_partners
    u = dict(user)
    try:
        got = asyncio.run(accounting_partners.partner_record(
            kind="vendor", partner_id=vid, scope={"user": u, "allowed": accounting.allowed_entities(u, db)}, db=db))
    except Exception as e:  # noqa: BLE001 - a refusal from the proxy, or the network itself
        if isinstance(e, HTTPException) and e.status_code in (403, 404):
            return {}, "Accounting has no record of this vendor that you can read."
        print(f"[nexus-mcp-records] vendor record: {type(e).__name__}")
        return {}, RECORD_DOWN
    r = got.get("record") or {}
    addr = r.get("address") if isinstance(r.get("address"), dict) else {}
    out = {"name": _vendor_name(r), "status": r.get("status") or "", "terms": r.get("terms") or "",
           "contact": {k: v for k, v in (("name", r.get("contactName")), ("phone", r.get("phone")), ("email", r.get("email"))) if v},
           "address": {k: addr[k] for k in ("line1", "line2", "city", "state", "zip", "country") if addr.get(k)}}
    note = ("Some of these values are approved changes that Intacct does not hold yet." if r.get("awaitingIntacct")
            else "The accounting app is serving the ledger's vendor list only: a name and a status, no contact."
            if got.get("source") == "ledger" else "")
    return {k: v for k, v in out.items() if v}, note


def get_vendor(args: dict, user: dict, db: Session) -> dict:
    from routers import vendor_book
    _door(user, db)
    vid, name = (args.get("id") or "").strip(), " ".join((args.get("name") or "").split())
    if not vid and not name:
        raise HTTPException(422, "Give the vendor's id (from find_vendors) or its exact name.")
    if vid and not vendor_book._ID.match(vid):
        raise HTTPException(404, "Vendor not found")
    found, down = _books(vid or name)
    if vid and down:              # the entity wall is asked of the books: with them down it holds, it never drops (12/28/2026)
        from routers import accounting
        if accounting.allowed_entities(dict(user), db) is not None:
            raise HTTPException(424, f"{BOOKS_DOWN}, so whether this vendor is yours to open could not be checked. Try again shortly.")
    if vid and any(str(r["id"]) == vid for r in found) and not any(str(r["id"]) == vid for r in _walled(found, user, db)):
        raise HTTPException(404, "Vendor not found")          # a walled entity's vendor: not there, by any id
    found = _walled(found, user, db)
    if vid:
        pick = next((r for r in found if str(r["id"]) == vid), None)
    else:
        if down:
            raise HTTPException(424, f"{BOOKS_DOWN}, so a vendor cannot be found by name right now. Give its id, or try again shortly.")
        same = [r for r in found if name.casefold() in ((r.get("displayName") or "").casefold(), (r.get("name") or "").casefold())]
        if len(same) != 1:
            some = "; ".join(f"{_vendor_name(r)} ({r['id']})" for r in (same or found)[:5])
            raise HTTPException(409 if same else 404,
                                f"More than one vendor is called \"{name}\": {some}. Use the id." if same else
                                f"No vendor is called exactly \"{name}\"." + (f" Close: {some}." if some else "")
                                + " Look it up with find_vendors.")
        pick, vid = same[0], str(same[0]["id"])
    work = vendor_book.work(vendor_id=vid, user=dict(user), db=db)
    kept = db.get(models.VendorCompliance, vid)
    if pick is None and not down and kept is None and not (work["tickets"] or work["jobs"] or work["properties"]):
        raise HTTPException(404, "Vendor not found")
    notes, record = [], {}
    if _has_accounting(user, db):
        record, note = _record(vid, user, db)
    else:
        note = "The address and contact are on the vendor's record in Accounting, for people with Accounting access."
    notes.append(note)
    if pick is None:
        notes.append(f"{BOOKS_DOWN}, so the vendor's name and whether it is active could not be checked." if down
                     else "Intacct has no vendor with this id now: what follows is what Nexus keeps under it.")
    out = {"id": vid, **({"ref": f"vendor:{vid}"} if record else {}),
           "name": record.pop("name", "") or (_vendor_name(pick) if pick else "") or (kept.vendor_name if kept is not None else "") or "",
           **({"active": not str(pick.get("status") or "").strip().lower().startswith("inactive")} if pick else {}),
           **record, "papers": _papers(vid, work["papers"], user, db), "work": _work(work, user, db)}
    notes = [n for n in notes if n]
    return {**out, **({"notes": notes} if notes else {}),
            "source": SRC.where("Accounting > Vendors & Customers > the vendor's record (its Compliance and Work tabs)",
                                vendorId=vid, record="Intacct, through the accounting app" if record else None,
                                papers="Nexus: the vendor's papers", work="Nexus: Tickets, Construction and Asset Management")}


RUN = {"search_nexus": search_nexus, "resolve_refs": resolve_refs, "find_vendors": find_vendors, "get_vendor": get_vendor}
