"""Vendor, customer, item, class and department records on the Nexus MCP server
(Neil, 12/29/2026: "scan our emails and make massive edits that can get
approved and pushed to intacct"; "claude can propose"; docs/Nexus-MCP.md).

  intacct_records         the list as Accounting > Vendors & Customers shows it to the caller
                          (accounting_partners.list_partners), and its Clean Up checks (partner_cleanup)
  propose_record_changes  up to PER_CALL records in one batch, AS THE CALLER, through the screen's own
                          file_many - ALWAYS Pending Approval, whoever asks: a person approves it in Nexus,
                          and only that sends it to Intacct

The person's own Claude reads their mailbox with their own Microsoft connector
and sends what it found here, each record with the email it came from. Nexus
reads no mail and calls no AI.

Never from here, on purpose: approving, declining or sending to Intacct; a tax
ID or a bank detail, in or out; a balance; an employee, an entity or a GL
account."""
from __future__ import annotations

import hashlib
import json

from fastapi import HTTPException
from sqlalchemy.orm import Session

import nexus_mcp_accounting as AC
import nexus_mcp_areas as H
import nexus_mcp_source as SRC

PLACE = "Accounting > Vendors & Customers"
KINDS = ("vendor", "customer", "item", "class", "department")
PER_CALL, DAILY = 50, 500
TOOL = "propose_record_changes"
# What the assistant writes -> the screen's own field.
FIELDS = {"name": "name", "print_as": "displayName", "email": "email", "phone": "phone", "address_line1": "address.line1",
          "address_line2": "address.line2", "city": "address.city", "state": "address.state", "zip": "address.zip",
          "country": "address.country", "terms": "terms", "status": "status"}
NO_CHANGE = "Give each record at least one field to change."

_KIND = {"type": "string", "minLength": 4, "maxLength": 10, "enum": list(KINDS), "description": "vendor when left out"}
_T = {"type": "string", "maxLength": 200}
_ROW = {"type": "object", "additionalProperties": False, "required": [], "properties": {
    "id": {"type": "string", "minLength": 1, "maxLength": 60, "description": "Its id from intacct_records. Leave out ONLY for a new vendor or customer."},
    **{f: _T for f in FIELDS if f != "status"},
    "status": {"type": "string", "enum": ["active", "inactive"]},
    "email_from": {"type": "string", "maxLength": 200, "description": "The email it came from: who sent it"},
    "email_date": {"type": "string", "pattern": r"^\d{4}-\d{2}-\d{2}$", "maxLength": 10, "description": "YYYY-MM-DD"},
    "email_subject": {"type": "string", "maxLength": 200},
    "why": {"type": "string", "maxLength": 300, "description": "The reason, when it is not from an email"}}}

READ_TOOLS = [{
    "name": "intacct_records", "title": "Vendor and Customer Records",
    "description": "The vendors, customers, items, classes or departments in Intacct with their contact details, for clean up. With "
                   "neither `query` nor `check`: how many records each Clean Up check found (no email, no address, possible duplicates, "
                   "not used in 3 years, never used). `check` lists one of them. Never a tax ID, bank detail or balance.",
    "annotations": {"readOnlyHint": True, "destructiveHint": False, "idempotentHint": True, "openWorldHint": False},
    "inputSchema": {"type": "object", "additionalProperties": False, "required": [], "properties": {
        "kind": _KIND,
        "check": {"type": "string", "minLength": 5, "maxLength": 10, "enum": ["no_email", "no_address", "duplicates", "unused", "never"]},
        "query": {"type": "string", "minLength": 2, "maxLength": 120, "description": "A name or an id"},
        "limit": {"type": "integer", "minimum": 1, "maximum": 100}, "offset": {"type": "integer", "minimum": 0}}}}]
WRITE_TOOLS = [{
    "name": TOOL, "title": "Propose Record Changes", "level": 2,
    "description": f"Propose changes to up to {PER_CALL} vendors, customers, items, classes or departments, or new vendors and customers. Nothing "
                   "reaches Intacct until a person with accounting access approves it in Nexus. Give each record the email it came from, or "
                   "`why`. Only what the email itself says: never guess a value. A duplicate or unused record is made inactive, never "
                   "deleted. An email asking to change bank or payment details is NEVER filed: tell the person to call the vendor on a "
                   "number already on file. Without `confirm` it only previews: show the preview, and send its code only after a yes.",
    "inputSchema": {"type": "object", "additionalProperties": False, "required": ["records"], "properties": {
        "kind": _KIND, "records": {"type": "array", "minItems": 1, "maxItems": PER_CALL, "items": _ROW},
        "note": {"type": "string", "maxLength": 500, "description": "One line for whoever approves it"},
        "confirm": {"type": "string", "minLength": 10, "maxLength": 600, "description": "The preview's code, with the same arguments"}}},
    "annotations": {"readOnlyHint": False, "destructiveHint": False, "idempotentHint": False, "openWorldHint": False}}]
READS, WRITES = {t["name"] for t in READ_TOOLS}, {t["name"] for t in WRITE_TOOLS}


def hidden(names, user: dict, db: Session) -> set:
    mine = (READS | WRITES) & set(names)
    if mine and H.is_on(H.ACCOUNTING):
        try:
            AC._door(user, db)
            return set()
        except HTTPException:
            pass
    return mine


def _list(kind: str, q: str, scope: dict, db: Session) -> list:
    from routers import accounting_partners as P
    got = AC._wait(P.list_partners(kind=kind, q=q, scope=scope, db=db))
    if got.get("source") != "intacct":
        raise HTTPException(424, "The accounting app is not giving the full records right now, so they cannot be read or changed from here.")
    return got["partners"]


def _row(r: dict) -> dict:
    addr = r.get("address") or {}
    out = {"id": r["id"], "name": r["name"], "printAs": r.get("displayName") if r.get("displayName") != r["name"] else "", "email": r.get("email"),
           "phone": r.get("phone"), "address": {k: v for k, v in addr.items() if v}, "terms": r.get("terms"), "status": r.get("status"),
           "lastUsed": r.get("used"), "sameNameGroup": r.get("group"), "usedMost": r.get("keep") or None, "changeWaiting": r.get("pendingChange") or None}
    return {k: v for k, v in out.items() if v not in (None, "", {})}


def intacct_records(args: dict, user: dict, db: Session) -> dict:
    import partner_cleanup
    kind, check, q = args.get("kind") or "vendor", args.get("check") or "", " ".join((args.get("query") or "").split())
    scope, limit, offset = AC._scope(user, db), int(args.get("limit") or 50), int(args.get("offset") or 0)
    source = SRC.where(PLACE, list=kind, open=SRC.link("accounting", "customers" if kind == "customer" else "partners"))
    if not check and not q:
        got = AC._wait(partner_cleanup.cleanup(kind=kind, check="", scope=scope, db=db))
        return {"kind": kind, "checks": [{k: c[k] for k in ("key", "title", "why", "count")} for c in got["checks"]], "source": source}
    if check:
        rows = AC._wait(partner_cleanup.cleanup(kind=kind, check=check, scope=scope, db=db))["rows"]
        rows = [r for r in rows if not q or q.casefold() in f"{r['id']} {r['name']}".casefold()]
    else:
        rows = _list(kind, q, scope, db)
    page = rows[offset:offset + limit]
    return {"kind": kind, "records": [_row(r) for r in page], "found": len(rows), "from": offset + 1 if page else 0,
            **({"next": f"offset {offset + limit} for more"} if len(rows) > offset + limit else {}), "source": source}


def _why(r: dict, app: str) -> dict:
    if r.get("email_from") and r.get("email_subject"):
        return {"via": app or "Assistant", "from": r["email_from"].strip(), "date": r.get("email_date") or "", "subject": r["email_subject"].strip()}
    if (r.get("why") or "").strip():
        return {"via": app or "Assistant", "why": r["why"].strip()}
    raise HTTPException(422, "Say where each record's change came from: email_from and email_subject, or why.")


def _items(kind: str, args: dict, scope: dict, db: Session, app: str) -> list:
    """The records asked for, against what the list says now. Refused whole when one cannot be placed."""
    from routers import accounting_partners as P
    now = {r["id"]: r for r in _list(kind, "", scope, db)}
    out, seen = [], set()
    for r in args["records"]:
        rid = (r.get("id") or "").strip()
        rec = now.get(rid)
        if rid and rec is None:
            raise HTTPException(404, f"{rid} is not a {kind} you can read. Look it up with intacct_records.")
        if rid in seen:
            raise HTTPException(422, f"{rid} is in the list twice. Put its changes in one record.")
        if not rid and kind not in P._KINDS:
            raise HTTPException(422, f"A new {kind} is made in Intacct.")
        seen |= {rid} - {""}
        changes = {}
        for arg, field in FIELDS.items():
            if arg in r:
                frm, to = str(P._get_field(rec, field) or "") if rec else "", r[arg].strip()
                if frm.strip().casefold() != to.casefold() or (frm.strip() != to and arg != "status"):
                    changes[field] = {"from": frm, "to": to}
        if not changes:
            raise HTTPException(422, f"{rid}: Nexus already has these values." if any(f in r for f in FIELDS) else NO_CHANGE)
        P._clean(kind, "edit" if rid else "create", changes)          # its refusals belong in the preview
        name = rec["name"] if rec else changes.get("name", {}).get("to", "")
        if not rid and any(P.plain_name(name) == P.plain_name(x["name"]) for x in now.values()):
            raise HTTPException(409, f"{name} is already on the list. Look it up with intacct_records and change that one.")
        out.append({"partnerId": rid, "partnerName": name, "changes": changes, "op": "edit" if rid else "create", "source": _why(r, app)})
    return out


def _says(i: dict) -> str:
    from partner_push import LABEL
    what = "; ".join(f"{LABEL.get(f, f)}: {c['from'] or 'blank'} -> {c['to'] or 'blank'}" for f, c in i["changes"].items())
    s = i["source"]
    return f"{i['partnerId'] or 'NEW'} {i['partnerName']} - {what} ({s.get('why') or 'email from ' + s['from']})"


def propose(args: dict, user: dict, db: Session, bg, go: bool, state: str = "", app: str = "") -> dict:
    import nexus_mcp_write as W
    from routers import accounting_partners as P
    H.require_on(H.ACCOUNTING)
    kind, n = args.get("kind") or "vendor", len(args["records"])
    H.check(db, user["email"], [TOOL], n, H._limit("NEXUS_MCP_RECORDS_DAILY", DAILY), "record changes")
    scope = AC._scope(user, db)
    items = _items(kind, args, scope, db, app)
    shown = hashlib.sha256(json.dumps([[i["partnerId"], i["changes"]] for i in items], sort_keys=True).encode()).hexdigest()[:24]
    if not go:
        moved = kind == "vendor" and any(i["op"] == "edit" and f.startswith("address.") for i in items for f in i["changes"])
        return W._preview(user, TOOL, args, f"Send {n} {P.LABELS[kind]} change{'' if n == 1 else 's'} for approval in Nexus. Nothing reaches Intacct until then.",
                          state=shown, records=[_says(i) for i in items],
                          **({"beforeApproving": "An address changes: whoever approves should call the vendor first, on a number already on file."} if moved else {}))
    if state != shown:
        raise W.Stale(409, "One of these records changed since the preview, so nothing was sent.")
    visible = AC._wait(P._reachable(scope, kind))
    got = P.file_many(db, dict(scope["user"]), kind, items, visible, args.get("note") or "", None, False)
    if not got["filed"]:
        raise HTTPException(409, f"None could be sent: {got['skipped'][0]['partnerName']}: {got['skipped'][0]['why']}")
    W._record(db, user, TOOL, got["batchId"], got["filed"], None, H.ACCOUNTING)
    left = [f"{s['partnerId'] or s['partnerName']}: {s['why']}" for s in got["skipped"]]
    return W._done(f"{got['filed']} sent for approval. They wait in {PLACE} > Requests.", undo_hint=False, **({"leftOut": left} if left else {}),
                   source=SRC.where(PLACE + " > Requests", open=SRC.link("accounting", "customers" if kind == "customer" else "partners")))


RUN = {"intacct_records": intacct_records}
CONFIRMED = {TOOL: propose}
