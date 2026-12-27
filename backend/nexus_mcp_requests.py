"""Items & Equipment and Purchase Requests on the Nexus MCP server (Neil,
12/26/2026: "Makes sense on purchase requests", "Makes sense on items and
equipment", and every answer says where it came from; docs/Nexus-MCP.md).

Reading, each by its module's own list and wall, asked at every call:
  my_items              routers.items.list_checkouts / list_assignments, the caller's own rows of them;
                        a due date is item_due's (counted from the handover, in the borrower's own zone)
  find_items            routers.items.list_items - the catalog inside the caller's company wall
  my_purchase_requests  routers.requisitions.list_requisitions, the ones the caller filed or that are for them
  my_reimbursements     routers.reimbursements.for_person, the caller's own claims

Filing: `request_purchase` is Workday > Purchase Requests > New Purchase
Request, AS THE CALLER, through the form's own route
(`requisitions.create_requisition`), so its rules are the form's: the cost is
a figure it can read, a vendor typed by name stays a typed name
(vendor_book.clean_pick), the property is one the ticket picker offers
(property_links.require_linkable), and the approver the form makes the person
pick gets the bell. It is previewed first and needs the one-use confirm code.

Never from here, on purpose: approving, declining, handing over, checking out,
returning or assigning anything; a request for another person; filing a
reimbursement (it needs receipts); anybody else's holdings or requests; a
photo, file or receipt link (only that there are some); what an item is worth.
"""
from __future__ import annotations

from datetime import date

from fastapi import HTTPException
from sqlalchemy.orm import Session

import nexus_mcp_source as SRC

MY_ITEMS = "Item Management > My Items"
PR_PLACE = "Workday > Purchase Requests"
RB_PLACE = "Workday > Reimbursements"
WHY_MAX = 1500
# The form's own Department choices (frontend/src/components/PurchaseRequestForm.jsx DEPTS).
DEPARTMENTS = ("Operations", "Accounting", "IT Support", "Real Estate", "Marketing", "Admin", "Construction")
# The panel's own words and its "still open" list (frontend/src/components/PurchaseRequests.jsx).
PR_WORDS = {"pending_manager": "Pending Approval", "manager_approved": "Approved", "ordered": "Ordered",
            "fulfilled": "Fulfilled", "rejected": "Rejected", "asset_allocated": "Allocated",
            "return_initiated": "Return Initiated", "returned": "Returned", "asset_lost": "Asset Lost"}
PR_OPEN = ("pending_manager", "manager_approved", "ordered")
RB_OPEN = ("submitted", "approver_approved", "hr_approved", "sent_back")
RB_DECISIONS = ("approved", "hr_approved", "sent_back", "rejected", "paid")      # history actions that decide
NOBODY = ("Nexus has nobody the purchase request form could offer you as an approver. "
          f"Ask an Administrator, or file it in {PR_PLACE} once there is one.")

_RO = {"readOnlyHint": True, "destructiveHint": False, "idempotentHint": True, "openWorldHint": False}
_LIMIT = {"type": "integer", "minimum": 1, "maximum": 20, "description": "How many, 20 at most (default 10)."}
_STATE = {"type": "string", "minLength": 3, "maxLength": 7, "enum": ["open", "decided", "all"],
          "description": "open (the default) = not finished yet; decided = somebody has decided it; all."}
_DATE = {"type": "string", "pattern": r"^\d{4}-\d{2}-\d{2}$", "maxLength": 10, "description": "YYYY-MM-DD."}
_CONFIRM = {"type": "string", "minLength": 10, "maxLength": 600,
            "description": "Leave out to get a preview. To go ahead, send the confirm code the preview gave, "
                           "with exactly the same other arguments - only after the person has agreed."}


def _read(name: str, title: str, description: str, required: list, props: dict) -> dict:
    return {"name": name, "title": title, "description": description, "annotations": dict(_RO),
            "inputSchema": {"type": "object", "additionalProperties": False, "required": required, "properties": props}}


READ_TOOLS = [
    _read("my_items", "My Items",
          "What the caller holds from Item Management: items checked out to them with when each is due back and "
          "whether it is overdue, items waiting on them to confirm, accept or return, and items assigned to them "
          "for keeps. Nobody else's. Photos are not sent - only that there are some.", [], {}),
    _read("find_items", "Find Items",
          "Search the Item Management catalog the caller's own screen lists: name, code, category, location and "
          "whether each item is available, checked out (and until when) or assigned. Never what an item is worth.",
          ["query"], {"query": {"type": "string", "minLength": 2, "maxLength": 200,
                                "description": "Words from the item's name, code, category, make or location."},
                      "limit": _LIMIT}),
    _read("my_purchase_requests", "My Purchase Requests",
          "The caller's OWN purchase requests and where each stands: who it waits on, approved, ordered, fulfilled "
          "or rejected with the note, what was asked for, the vendor, the cost they expected and the property.",
          [], {"state": _STATE, "limit": _LIMIT}),
    _read("my_reimbursements", "My Reimbursements",
          "The caller's OWN reimbursement claims: what for, the amount, where each stands, and when it was filed, "
          "decided and paid. Read only - a claim is filed in Nexus, where its receipts are added. No receipt is sent.",
          [], {"state": _STATE, "limit": _LIMIT}),
]
WRITE_TOOLS = [{
    "name": "request_purchase", "title": "Request a Purchase", "level": 2,
    "description": "File a purchase request AS THE CALLER, for themselves (never for another person): what is "
                   "needed and why, with the quantity, expected cost, vendor (a name), property and needed-by date "
                   "where the person gave them. It goes to their manager for approval unless `approver` names "
                   "another manager; that person is told by bell at once. It cannot be undone from here. "
                   "Two steps: call without `confirm` for a preview, show it to the person, and only if they agree "
                   "call again with the code.",
    "inputSchema": {"type": "object", "additionalProperties": False, "required": ["item", "why"], "properties": {
        "item": {"type": "string", "minLength": 1, "maxLength": 200, "description": "What is needed."},
        "why": {"type": "string", "minLength": 1, "maxLength": WHY_MAX,
                "description": "The reason, in the person's words - the approver reads it."},
        "quantity": {"type": "integer", "minimum": 1, "maximum": 9999},
        "expected_cost": {"type": "string", "minLength": 1, "maxLength": 16,
                          "pattern": r"^\$?(\d{1,3}(,\d{3})+|\d+)(\.\d{1,2})?$",
                          "description": "an amount in dollars like 1250 or 1250.50"},
        "vendor": {"type": "string", "minLength": 1, "maxLength": 200, "description": "Who to buy it from, by name."},
        "property": {"type": "string", "minLength": 1, "maxLength": 200,
                     "description": "The property it is for: its name or id."},
        "needed_by": _DATE,
        "department": {"type": "string", "enum": list(DEPARTMENTS), "maxLength": 20,
                       "description": "Leave out to use the caller's own department."},
        "approver": {"type": "string", "minLength": 3, "maxLength": 200,
                     "description": "A manager to approve it, by name or work email. Leave out for the caller's manager."},
        "confirm": _CONFIRM}},
    "annotations": {"readOnlyHint": False, "destructiveHint": False, "idempotentHint": False, "openWorldHint": False}}]
READS = {t["name"] for t in READ_TOOLS}
WRITES = {t["name"] for t in WRITE_TOOLS}


# ── helpers ──────────────────────────────────────────────────────────────────
def _me(user: dict) -> str:
    return (user.get("email") or "").strip().lower()


def _us(day: str) -> str:
    return f"{day[5:7]}/{day[8:10]}/{day[:4]}" if day and len(day) >= 10 else ""


def _kept(row: dict) -> dict:
    """A row without its empty fields (False and 0 are answers and stay)."""
    return {k: v for k, v in row.items() if v not in (None, "", [])}


def _dollars(text) -> float | None:
    try:
        return float(text)
    except (TypeError, ValueError):       # '' = none was given
        return None


def _approvers(user: dict, db: Session) -> list:
    """Who the form's "Who Should Approve This?" offers this person
    (items.list_approvers: Managers and up on the People list, inside the
    caller's company wall) - never themselves: Approvals never lists your own."""
    from routers import items
    me = _me(user)
    return [p for p in items.list_approvers(item_id="", user=dict(user), db=db) if (p["email"] or "").lower() != me]


def hidden(names, user: dict, db: Session) -> set:
    """Of these tools, the ones this person must not be shown: filing, when the
    form could offer them no approver. Everyone on staff has the four reads."""
    if "request_purchase" not in names:
        return set()
    try:
        return set() if _approvers(user, db) else {"request_purchase"}
    except HTTPException:
        return {"request_purchase"}


# ── Items ────────────────────────────────────────────────────────────────────
def _item_link(item_id: str) -> str:
    return SRC.link("itemmanagement", f"item/{item_id}")


def _checkout_row(c: dict, codes: dict) -> dict:
    st, handed = c["status"], (c.get("handedOverAt") or c.get("allocatedAt") or "")
    late = (date.fromisoformat(c["borrowerToday"]) - date.fromisoformat(c["dueDate"])).days if c["overdue"] else 0
    state = {"pending": "Requested - waiting for approval" + (f" by {c['approverName']}" if c.get("approverName") else ""),
             "approved": "Approved - waiting to be handed over"
                         + (f" by {c['assignedAllocatorName']}" if c.get("assignedAllocatorName") else ""),
             "pending_receipt": "Handed over - waiting on you to confirm you received it, in My Items"}.get(st) or (
        f"{late} day{'' if late == 1 else 's'} overdue" if late else "Due back today" if c["dueToday"] else "Checked out to you")
    if c.get("extensionStatus") == "pending":
        state += f". An extension of {c.get('extensionDays') or 0} days is waiting for approval"
    return _kept({
        "id": c["id"], "itemId": c["itemId"], "item": c["itemName"], "code": codes.get(c["itemId"], ""),
        "kind": "checked out", "state": state, "since": (handed or c["createdAt"] or "")[:10],
        "handedOver": bool(handed), "dueBack": c["dueDate"], "overdue": bool(c["overdue"]),
        # Before the handover there is no due date yet - only the day they asked to keep it until.
        "askedToKeepUntil": "" if handed else c.get("requestedDueDate") or "",
        "waitingOnYou": st == "pending_receipt",
        "hasPhotos": any(c.get(k) for k in ("checkoutPhotoUrl", "receiptPhotoUrl", "returnPhotoUrl")),
        "open": _item_link(c["itemId"])})


def _assignment_row(a: dict, codes: dict) -> dict:
    st = a["status"]
    # A manager's Reassign starts the return for the holder, who still has to send it with a photo.
    owed = st == "return_initiated" and a["returnReason"] == "reassign" and not a["returnPhotoUrl"]
    state = ("Assigned to you - waiting on you to accept it, in My Items" if st == "pending_acceptance" else
             "Assigned to you" if st == "active" else
             "Please return it - it is being reassigned. Send the return with a photo from My Items" if owed else
             "Return sent - waiting for it to be checked in")
    return _kept({
        "id": a["id"], "itemId": a["itemId"], "item": a["itemName"], "code": codes.get(a["itemId"], ""),
        "kind": "assigned", "state": state, "since": (a["acceptedAt"] or a["createdAt"] or "")[:10],
        "waitingOnYou": st == "pending_acceptance" or owed,
        "hasPhotos": bool(a["acceptPhotoUrl"] or a["returnPhotoUrl"]), "open": _item_link(a["itemId"])})


def my_items(args: dict, user: dict, db: Session) -> dict:
    import models
    from routers import items
    u, me = dict(user), _me(user)
    # history_limit=0 = only what is live. A manager's lists also hold their company's rows: only the caller's leave.
    out = [c for c in items.list_checkouts(history_limit=0, user=u, db=db) if (c["requestedByEmail"] or "").lower() == me]
    held = [a for a in items.list_assignments(history_limit=0, user=u, db=db) if (a["assigneeEmail"] or "").lower() == me]
    ids = {r["itemId"] for r in out + held}
    codes = dict(db.query(models.Item.id, models.Item.serial_number).filter(models.Item.id.in_(ids)).all()) if ids else {}
    rows = [_checkout_row(c, codes) for c in out] + [_assignment_row(a, codes) for a in held]
    rows.sort(key=lambda r: (not r["waitingOnYou"], not r.get("overdue"), r.get("dueBack") or "9999", r["item"].lower()))
    return {"items": rows, "total": len(rows), "waitingOnYou": sum(r["waitingOnYou"] for r in rows),
            "overdue": sum(bool(r.get("overdue")) for r in rows),
            "note": ("Nothing from Item Management is with you or waiting on you." if not rows else
                     "A due date counts from the day the item changed hands. Accepting, returning and extending "
                     "are done in Nexus, where the photos are taken."),
            "source": SRC.where(MY_ITEMS, open=SRC.link("itemmanagement", "mystuff"))}


def _catalog_row(i: dict, manager: bool) -> dict:
    st, op = i["status"], i["opStatus"]
    state = ("Marked Lost" if op == "lost" else "Retired" if "retired" in (st, op) else
             "Assigned" if st == "permanently_assigned" else "Checked Out" if st == "checked_out" else
             "Requested - not handed over yet" if i["hasActiveRequest"] else
             "In Repair" if op == "in_repair" else "Available")
    out = st == "checked_out" or i["hasActiveRequest"]
    return _kept({
        "id": i["id"], "code": i["serialNumber"], "name": i["name"], "category": i["itemType"],
        "makeModel": " ".join(x for x in (i["make"], i["model"], i["year"]) if x), "department": i["department"],
        "location": i["location"], "lent": "for a time" if i["ownershipType"] == "transient" else "for keeps",
        "state": state, "available": state == "Available",
        # WHO has an item is for whoever manages items (Inventory). Borrow shows a borrower's name to everyone
        # in Nexus, but another person's holdings do not leave through an assistant: the state says it is out.
        "withWhom": ((i["activeRequestedBy"] if out else i["assignedToName"] if state == "Assigned" else "") if manager else ""),
        "dueBack": (i["activeDueDay"] or "") if st == "checked_out" else "",
        "hasPhoto": bool(i["photoUrl"]), "open": _item_link(i["id"])})


def find_items(args: dict, user: dict, db: Session) -> dict:
    from routers import items
    u, words = dict(user), args["query"].casefold().split()
    exact, manager = " ".join(words), items._is_items_manager(u, db)
    hits = [i for i in items.list_items(user=u, db=db)      # the catalog's own read: its company wall, nothing deleted
            if all(w in " ".join(str(i.get(k) or "") for k in ("name", "serialNumber", "itemType", "make", "model",
                                                               "department", "location")).casefold() for w in words)]
    hits.sort(key=lambda i: (exact not in ((i["name"] or "").casefold(), (i["serialNumber"] or "").casefold()),
                             (i["name"] or "").casefold()))
    rows = [_catalog_row(i, manager) for i in hits[:int(args.get("limit") or 10)]]
    return {"items": rows, "found": len(hits),
            **({} if hits else {"note": "No item you can see in Item Management matches that."}),
            "source": SRC.where("Item Management > " + ("Inventory" if manager else "Borrow"), search=args["query"].strip(),
                                open=SRC.link("itemmanagement", "inventory" if manager else "borrow"))}


# ── Purchase requests and reimbursements: reading ────────────────────────────
def _decision(history: list, actions: tuple) -> dict:
    return next((h for h in reversed(history or []) if (h.get("action") or "") in actions), {})


def my_purchase_requests(args: dict, user: dict, db: Session) -> dict:
    import models
    import nexus_mcp_tools as T          # here, not at the top: nexus_mcp_tools imports the tool files
    from routers import requisitions
    me, want = _me(user), args.get("state") or "open"
    # The panel's own list (for a manager, every request in their companies): only the caller's leave.
    mine = [r for r in requisitions.list_requisitions(user=dict(user), db=db)
            if me in ((r["employee_email"] or "").lower(), (r["submitted_by_email"] or "").lower())]
    keep = [r for r in mine if want == "all" or (r["status"] in PR_OPEN if want == "open" else r["status"] != "pending_manager")]
    rows = keep[:int(args.get("limit") or 10)]
    # Who a pending one waits on is who its bell went to (requisitions.waiting_on's rule), in ONE read.
    pending, N = [r["id"] for r in rows if r["status"] == "pending_manager"], models.NexusNotification
    sent = dict(db.query(N.ref_id, N.recipient).filter(N.type == "req_pending", N.ref_id.in_(pending)).all()) if pending else {}
    names = T.names_of(db, sent.values())
    out = []
    for r in rows:
        st, to = r["status"], (sent.get(r["id"]) or "").lower()
        decided = _decision(r["history"], ("Approved", "Rejected"))
        out.append(_kept({
            "id": r["id"], "item": r["item"], "quantity": r["quantity"], "why": (r["reason"] or "")[:600],
            "state": PR_WORDS.get(st, st.replace("_", " ").title()),
            "waitingOn": (names.get(to) or to or "A manager") if st == "pending_manager" else "",
            "vendor": r["vendor_name"], "expectedCost": _dollars(r["est_amount"]), "property": r["property_name"],
            "requestedOn": (r["created_at"] or "")[:10], "decidedOn": (decided.get("date") or "")[:10],
            "decidedBy": decided.get("by") or "", "decisionNote": r["rejection_reason"] if st == "rejected" else "",
            "beingBoughtBy": r["allocator_name"] if st in ("manager_approved", "ordered") else "",
            "orderedOn": (r["ordered_at"] or "")[:10], "fulfilledOn": (r["fulfilled_at"] or "")[:10],
            "fulfillmentNote": r["fulfillment_note"],
            "requestedFor": r["employee_name"] if (r["employee_email"] or "").lower() != me else "",
            "filedBy": r["submitted_by_name"] if (r["submitted_by_email"] or "").lower() not in ("", me) else ""}))
    return {"requests": out, "found": len(keep),
            **({} if out else {"note": "No purchase request of yours is in that state."}),
            "source": SRC.where(PR_PLACE, state=want, open=SRC.link("workday", "purchase"))}


def my_reimbursements(args: dict, user: dict, db: Session) -> dict:
    from routers import reimbursements
    me, want = _me(user), args.get("state") or "open"
    # The module's reader of ONE person's claims, asked for the caller alone.
    mine = reimbursements.for_person(email=me, user=dict(user), db=db)
    keep = [r for r in mine if want == "all" or (r["status"] in RB_OPEN if want == "open"
                                                 else r["status"] not in ("submitted", "canceled"))]
    out = []
    for r in keep[:int(args.get("limit") or 10)]:
        decided = _decision(r["history"], RB_DECISIONS)
        out.append(_kept({
            "id": r["id"], "what": r["item"], "category": r["categoryOther"] or r["category"],
            "purpose": (r["details"] or "")[:600], "vendor": r["vendor"], "amount": r["amount"], "currency": r["currency"],
            "state": r["statusLabel"],
            "waitingOn": (r["approverName"] if r["status"] == "submitted" else "HR" if r["status"] == "approver_approved"
                          else "You - fix it and send it again in Nexus" if r["status"] == "sent_back" else ""),
            "purchasedOn": r["purchaseDate"], "submittedOn": (r["createdAt"] or "")[:10],
            "decidedOn": (decided.get("at") or "")[:10], "decision": decided.get("label") or "",
            "decisionNote": decided.get("note") or "", "paidOn": r["paidOn"],
            "receipts": len(r["receipts"])}))                    # a count: a receipt is opened in Nexus
    return {"reimbursements": out, "found": len(keep),
            **({} if out else {"note": "No reimbursement of yours is in that state."}),
            "source": SRC.where(RB_PLACE, state=want, open=SRC.link("workday", "reimbursements"))}


RUN = {"my_items": my_items, "find_items": find_items, "my_purchase_requests": my_purchase_requests,
       "my_reimbursements": my_reimbursements}


# ── Filing a purchase request ────────────────────────────────────────────────
def _approver(args: dict, user: dict, db: Session, manager: str) -> dict:
    """The one person it goes to, from the form's own picker: the manager
    asked for, else the caller's own manager (the route's rule) when the form
    would offer them. Nobody is guessed and it is never sent to every manager."""
    offered = _approvers(user, db)
    if not offered:
        raise HTTPException(403, NOBODY)
    asked = " ".join((args.get("approver") or "").casefold().split())
    listed = "; ".join(p["name"] for p in offered[:12])
    if not asked:
        hit = next((p for p in offered if (p["email"] or "").lower() == manager), None)
        if hit is None:
            raise HTTPException(422, "Nexus has no manager on file for you that the form offers as an approver. "
                                     f"Say who should approve it (`approver`). The form offers: {listed}.")
        return hit
    hits = [p for p in offered if asked == (p["email"] or "").lower() or all(w in (p["name"] or "").casefold() for w in asked.split())]
    hits = [p for p in hits if (p["name"] or "").casefold() == asked] or hits
    if len(hits) != 1:
        raise HTTPException(422, (f"\"{args['approver'].strip()}\" could be more than one approver: "
                                  + "; ".join(f"{p['name']} ({p['email']})" for p in hits[:6]) + ". Use the email.")
                            if hits else f"\"{args['approver'].strip()}\" is not somebody the form offers as an "
                                         f"approver. The form offers: {listed}.")
    return hits[0]


def _filing(args: dict, user: dict, db: Session) -> tuple:
    """What the form would send for this request, checked as the form and its
    route check it: (the route's body, the lines of the preview, the approver)."""
    import nexus_mcp_tools as T
    import nexus_mcp_write as W
    import property_links
    from routers import items, requisitions
    me = _me(user)
    person = items._nexus_person(db, me)
    name = (f"{person.first_name or ''} {person.last_name or ''}".strip() if person else "") or items._title_case_email(me)
    dept = args.get("department") or ((person.department or "").strip() if person else "")
    if not dept:
        raise HTTPException(422, "Nexus has no department on file for you. Say which one it is for: " + ", ".join(DEPARTMENTS) + ".")
    approver = _approver(args, user, db, ((person.manager_email or "") if person else "").strip().lower())
    cost = property_links.normalize_cost(args.get("expected_cost") or "")      # the route's own 400 on a figure it cannot read
    vendor = " ".join((args.get("vendor") or "").split())[:200]
    prop = None
    if args.get("property"):
        found = T.ticket_properties(db, user, args["property"])
        if len(found) != 1:
            raise HTTPException(422, (f"\"{args['property'].strip()}\" could be more than one property: "
                                      + "; ".join(f"{f['name']} (id {f['id']})" for f in found[:6]) + ". Use the id.")
                                if found else f"No property you can pick is called \"{args['property'].strip()}\".")
        prop = found[0]
    by = args.get("needed_by") or ""
    if by:
        import item_due
        try:
            past = date.fromisoformat(by) < item_due.local_today(item_due.zone_for(db, me))   # the person's own day
        except ValueError:
            raise HTTPException(422, "needed_by must be a real date, YYYY-MM-DD.")
        if past:
            raise HTTPException(422, "needed_by has already passed. Leave it out or give a day from today on.")
    item, qty, why = " ".join(args["item"].split()), int(args.get("quantity") or 1), args["why"].strip()
    # The form keeps its extras (the reference link) in the reason: the needed-by day rides there too.
    reason = "\n".join(x for x in (why, f"Needed by {_us(by)}" if by else "", W.MARK) if x)
    body = requisitions.RequisitionCreate(
        employee_name=name, employee_email="", employee_dept=dept, item=item, quantity=qty, reason=reason,
        supervisor_name="TBD", approver_email=approver["email"].lower(), est_amount=cost, vendor_name=vendor,
        vendor_id="",                     # no id from here: a vendor typed by name is a typed name
        property_asset_id=prop["id"] if prop else "")
    said = [f"Files a purchase request as you ({name}, {dept}): {qty} x {item}.", f"Why: \"{why}\"",
            f"Expected cost: ${float(cost):,.2f}." if cost else "",
            f"Vendor: {vendor} (a typed name, not picked from the books)." if vendor else "",
            f"Property: {prop['name']}." if prop else "", f"Needed by {_us(by)}." if by else "",
            f"It goes to {approver['name']} for approval, who is told by bell at once.",
            f"It cannot be taken back from here, and {PR_PLACE} has no cancel: only {approver['name']} or "
            "another manager can decline it."]
    return body, [s for s in said if s], approver


def request_purchase(args, user, db, bg, go: bool, state: str = "", app: str = ""):
    import hashlib
    import nexus_mcp_write as W
    from routers import requisitions
    body, said, approver = _filing(args, user, db)
    # What the preview showed that the arguments do not pin down: who it goes to and which property.
    now = hashlib.sha256(f"{body.approver_email}|{body.property_asset_id}|{body.employee_dept}".encode()).hexdigest()[:32]
    if not go:
        return W._preview(user, "request_purchase", args, "\n\n".join(said), state=now, source=SRC.where(
            PR_PLACE + " > New Purchase Request", approver=approver["name"], open=SRC.link("workday", "purchase")))
    if state and state != now:            # `state` reaches here once nexus_mcp_write.call passes it
        raise HTTPException(409, "Who it goes to or its property changed after the preview, so nothing was filed. "
                                 "Ask for a new preview.")
    rid = requisitions.create_requisition(data=body, user=dict(user), db=db).id
    W._record(db, user, "request_purchase", rid, 1, None)
    return W._done(f"Filed purchase request {rid}: {body.quantity} x {body.item}. {approver['name']} has been told "
                   f"and it is Pending Approval. my_purchase_requests shows where it stands.",
                   undo_hint=False, id=rid, state=PR_WORDS["pending_manager"], approver=approver["name"],
                   source=SRC.where(PR_PLACE, id=rid, open=SRC.link("workday", "purchase")))


CONFIRMED = {"request_purchase": request_purchase}
