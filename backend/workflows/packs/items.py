"""Items pack (Task 11): a transient checkout (`item_checkout`) and a
permanent assignment (`item_assignment`), with their events coming ONLY
from the record observer (spec 5.3) - routers/items.py is Visesh's and is
not touched. Both entities are registered with `observe=True,
observe_fields=("status",)`, so the observer emits:

  * `item_checkout.created` / `item_assignment.created` for a new row;
  * `item_checkout.field_changed` / `item_assignment.field_changed` for a
    status change, with the from / to in `changes.status` - these ARE the
    "status changed" events (the only observed field is the status; the
    key is the observer's, kept as it is so the catalog says exactly what
    fires).

Lifecycles (CLAUDE.md): a checkout goes pending -> approved ->
pending_receipt -> allocated -> returned (or rejected / cancelled); an
assignment pending_acceptance -> active -> return_initiated -> closed (or
declined / cancelled). A checkout's due date counts from the handover
(`wf_due_date`: handed over, else allocated, else requested, plus `days`).

`visible_to`: the run-as user is the person, their manager, or holds the
Item Management grant / administrator. `may_use`: the Item Management
(`inventory`) grant or an administrator.
"""
from __future__ import annotations


import models
from workflows.catalog import F, P, action, entity, event, list_source, option_source
from workflows.packs._people import (attach_property, emails, has_grant, is_admin, is_manager, person_company,
                                     person_manager)

MODULE = "items"
GRANT = "inventory"      # the module id in RoleContext.jsx MODULES ("Item Management")

CHECKOUT_STATUSES = [
    ("pending", "Pending"), ("approved", "Approved"), ("pending_receipt", "Pending Receipt"),
    ("allocated", "Allocated"), ("returned", "Returned"), ("rejected", "Rejected"), ("cancelled", "Cancelled"),
]
ASSIGNMENT_STATUSES = [
    ("pending_acceptance", "Pending Acceptance"), ("active", "Active"), ("return_initiated", "Return Initiated"),
    ("closed", "Closed"), ("declined", "Declined"), ("cancelled", "Cancelled"),
]


# ── derived attributes ───────────────────────────────────────────────────────
def _due_date(co) -> str:
    """item_due - the one clock: handover + days, as a date in the
    borrower's own time zone."""
    import item_due
    from sqlalchemy.orm import object_session
    db = object_session(co)
    tz = item_due.zone_for(db, co.requested_by_email) if db is not None else ""
    d = item_due.due_date(co, tz)
    return d.isoformat() if d is not None else ""


attach_property(models.ItemCheckout, "wf_due_date", _due_date)


# ── access ───────────────────────────────────────────────────────────────────
def may_use(db, user) -> bool:
    if not user:
        return False
    return is_admin(user) or has_grant(db, user, GRANT)


def _visible(db, user, email: str) -> bool:
    if not user:
        return False
    me = (user.get("email") or "").lower()
    em = (email or "").lower()
    if me and em and (me == em or me in person_manager(db, em)):
        return True
    return may_use(db, user)


# ── people ───────────────────────────────────────────────────────────────────
def _co_self(db, row) -> list[str]:
    return emails(row.requested_by_email)


def _co_manager(db, row) -> list[str]:
    return person_manager(db, row.requested_by_email)


def _co_approver(db, row) -> list[str]:
    return emails(row.approver_email)


def _co_allocator(db, row) -> list[str]:
    return emails(row.assigned_allocator_email)


def _as_self(db, row) -> list[str]:
    return emails(row.assignee_email)


def _as_manager(db, row) -> list[str]:
    return person_manager(db, row.assignee_email)


def _as_assigned_by(db, row) -> list[str]:
    return emails(row.assigned_by_email)


# ── entities ─────────────────────────────────────────────────────────────────
entity("item_checkout", label="Item Checkout", model=models.ItemCheckout, module=MODULE,
       company=lambda row: person_company(row, row.requested_by_email),
       link=lambda row: {"view": "inventory", "sub": "checkouts"},      # the Items screens navigate by sub
       people={"self": _co_self, "manager": _co_manager, "approver": _co_approver, "allocator": _co_allocator},
       people_labels={"self": "Requester", "allocator": "Allocator"},
       fields=[
           F("item_name", "Item", "text"),
           F("item_type", "Item Type", "text"),
           F("status", "Status", "select", options=CHECKOUT_STATUSES),
           F("requested_by_email", "Requested By", "person"),
           F("requested_by", "Requested By (Name)", "text"),
           F("department", "Department", "select", options="departments"),
           F("days", "Days", "number"),
           F("reason", "Reason", "text"),
           F("due_date", "Due Date", "date", path="wf_due_date"),
           F("created_at", "Requested At", "datetime"),
           F("handed_over_at", "Handed Over At", "datetime"),
           F("returned_at", "Returned At", "datetime"),
           F("approver_email", "Approver", "person"),
           F("assigned_allocator_email", "Allocator", "person"),
           F("extension_days", "Extension Days", "number"),
           F("extension_status", "Extension", "select", options=[("", "None"), ("pending", "Pending")]),
       ],
       dates=["due_date"],
       observe=True, observe_fields=("status",),
       label_of=lambda row: f"{row.item_name} - {row.requested_by or row.requested_by_email}",
       visible_to=lambda db, user, row: _visible(db, user, row.requested_by_email))

entity("item_assignment", label="Item Assignment", model=models.ItemAssignment, module=MODULE,
       company=lambda row: person_company(row, row.assignee_email),
       link=lambda row: {"view": "inventory", "sub": "permanent"},
       people={"self": _as_self, "manager": _as_manager, "assigned_by": _as_assigned_by},
       people_labels={"self": "Assignee", "assigned_by": "Assigned By"},
       fields=[
           F("item_name", "Item", "text"),
           F("status", "Status", "select", options=ASSIGNMENT_STATUSES),
           F("assignee_email", "Assignee", "person"),
           F("assignee_name", "Assignee (Name)", "text"),
           F("assigned_by_email", "Assigned By", "person"),
           F("return_reason", "Return Reason", "select",
             options=[("", "None"), ("normal", "Normal"), ("dead", "Dead"), ("lost", "Lost"),
                      ("reassign", "Reassign")]),
           F("disposition", "Disposition", "select",
             options=[("", "None"), ("stock", "Back to Stock"), ("retired", "Retired")]),
           F("next_assignee_email", "Next Assignee", "person"),
           F("created_at", "Assigned At", "datetime"),
           F("accepted_at", "Accepted At", "datetime"),
           F("return_initiated_at", "Return Started At", "datetime"),
           F("return_accepted_at", "Return Accepted At", "datetime"),
       ],
       observe=True, observe_fields=("status",),
       label_of=lambda row: f"{row.item_name} - {row.assignee_name or row.assignee_email}",
       visible_to=lambda db, user, row: _visible(db, user, row.assignee_email))

SAMPLE_CHECKOUT = {
    "item_name": "Dewalt Hammer Drill", "item_type": "Tool", "status": "allocated",
    "requested_by_email": "priya.shah@greensglobal.com", "requested_by": "Priya Shah", "department": "Operations",
    "days": 3, "reason": "Escondido site work", "due_date": "2026-11-05", "created_at": "2026-11-01T16:00:00+00:00",
    "handed_over_at": "2026-11-02T15:30:00+00:00", "returned_at": "",
    "approver_email": "max.miller@greensglobal.com", "assigned_allocator_email": "sam.store@greensglobal.com",
    "extension_days": 0, "extension_status": "",
}
SAMPLE_ASSIGNMENT = {
    "item_name": "MacBook Pro 14", "status": "active", "assignee_email": "priya.shah@greensglobal.com",
    "assignee_name": "Priya Shah", "assigned_by_email": "sam.store@greensglobal.com", "return_reason": "",
    "disposition": "", "next_assignee_email": "", "created_at": "2026-11-01T16:00:00+00:00",
    "accepted_at": "2026-11-01T17:10:00+00:00", "return_initiated_at": "", "return_accepted_at": "",
}

# ── events (the observer's keys) ─────────────────────────────────────────────
event("item_checkout.created", entity="item_checkout", label="Checkout Is Requested", module=MODULE,
      group="Checkouts", may_use=may_use,
      sample=dict(SAMPLE_CHECKOUT, status="pending", handed_over_at="", due_date=""))
event("item_checkout.field_changed", entity="item_checkout", label="Checkout Status Changes", module=MODULE,
      group="Checkouts", changes=("status",), may_use=may_use,
      sample={"subject": dict(SAMPLE_CHECKOUT),
              "changes": {"status": {"from": "pending_receipt", "to": "allocated"}},
              "extra": {"field": "status"}, "actor": ""})
event("item_assignment.created", entity="item_assignment", label="Item Is Assigned", module=MODULE,
      group="Assignments", may_use=may_use,
      sample=dict(SAMPLE_ASSIGNMENT, status="pending_acceptance", accepted_at=""))
event("item_assignment.field_changed", entity="item_assignment", label="Assignment Status Changes", module=MODULE,
      group="Assignments", changes=("status",), may_use=may_use,
      sample={"subject": dict(SAMPLE_ASSIGNMENT),
              "changes": {"status": {"from": "pending_acceptance", "to": "active"}},
              "extra": {"field": "status"}, "actor": ""})


# ── purchase requests (12/05/2026, the integration pass) ─────────────────────
# A purchase request is a `requisitions` row: asked for in Workday, decided by
# a manager, then bought by whoever the manager picked. `purchase_request.
# decided` is emitted from routers/requisitions.py's approve and reject, in
# the request's own transaction. A row is seen by the people its own list
# shows it to: the requester, whoever filed it, the picked buyer, and a
# manager inside the company wall.
REQUISITION_STATUSES = [
    ("pending_manager", "Pending Approval"), ("manager_approved", "Approved"), ("ordered", "Ordered"),
    ("fulfilled", "Fulfilled"), ("rejected", "Rejected"), ("asset_allocated", "Allocated"),
    ("return_initiated", "Return Initiated"), ("returned", "Returned"), ("asset_lost", "Asset Lost"),
]


def _pr_may_use(db, user) -> bool:
    return bool(user) and (is_admin(user) or is_manager(user) or has_grant(db, user, GRANT))


def _pr_visible(db, user, row) -> bool:
    if not user or row is None:
        return False
    me = (user.get("email") or "").lower()
    if me and me in {(row.employee_email or "").lower(), (row.submitted_by_email or "").lower(),
                     (row.allocator_email or "").lower()}:
        return True
    if not is_manager(user):
        return False
    import auth
    sc = auth.company_scope(user, db)
    return sc is None or auth.company_ok(getattr(row, "company_id", ""), sc)


def _est_amount(row):
    """The request's expected cost as a number (None when none was given), so
    a rule can say "over 500"."""
    try:
        return float(row.est_amount) if (row.est_amount or "").strip() else None
    except (TypeError, ValueError):
        return None


attach_property(models.Requisition, "wf_est_amount", _est_amount)

entity("purchase_request", label="Purchase Request", model=models.Requisition, module=MODULE,
       company=lambda row: row.company_id or "",
       link=lambda row: {"view": "myhr", "sub": "purchase"},      # Workday > Purchase Requests, as its bells open
       people={"self": lambda db, row: emails(row.employee_email),
               "manager": lambda db, row: person_manager(db, row.employee_email),
               "requested_by": lambda db, row: emails(row.submitted_by_email or row.employee_email),
               "buyer": lambda db, row: emails(row.allocator_email)},
       people_labels={"self": "Requester", "requested_by": "Filed By", "buyer": "Buyer"},
       fields=[
           F("item", "Item", "text"),
           F("quantity", "Quantity", "number"),
           F("reason", "Reason", "text"),
           F("status", "Status", "select", options=REQUISITION_STATUSES),
           F("employee_email", "Requested For", "person"),
           F("employee_name", "Requested For (Name)", "text"),
           F("employee_dept", "Department", "select", options="departments"),
           F("company_id", "Company", "select", options="companies"),
           F("submitted_by_email", "Filed By", "person"),
           F("manager_name", "Decided By (Name)", "text"),
           F("rejection_reason", "Rejection Reason", "text"),
           F("allocator_email", "Buyer", "person"),
           F("created_at", "Requested At", "datetime"),
           # What it should cost, who from and where (12/05/2026) - each optional on the request.
           F("amount", "Expected Cost", "money", path="wf_est_amount"),
           F("vendor_name", "Vendor", "text"),
           F("property_name", "Property", "text"),
       ],
       label_of=lambda row: f"{row.item} - {row.employee_name or row.employee_email}",
       visible_to=_pr_visible)

SAMPLE_PURCHASE = {
    "item": "Label Printer", "quantity": 1, "reason": "The front desk printer died", "status": "pending_manager",
    "employee_email": "priya.shah@greensglobal.com", "employee_name": "Priya Shah", "employee_dept": "Operations",
    "company_id": "", "submitted_by_email": "priya.shah@greensglobal.com", "manager_name": "",
    "rejection_reason": "", "allocator_email": "", "created_at": "2026-12-01T16:00:00+00:00",
    "amount": 289.0, "vendor_name": "Harbor Supply", "property_name": "",
}

event("purchase_request.decided", entity="purchase_request", label="Purchase Request Is Decided", module=MODULE,
      group="Purchase Requests", changes=("status",), may_use=_pr_may_use,
      sample={"subject": dict(SAMPLE_PURCHASE, status="manager_approved", manager_name="Max Miller",
                              allocator_email="sam.store@greensglobal.com"),
              "changes": {"status": {"from": "pending_manager", "to": "manager_approved"}},
              "extra": {"decision": "approve", "note": ""}, "actor": "max.miller@greensglobal.com"})


# ── list sources ─────────────────────────────────────────────────────────────
def overdue_checkouts(db, ctx, params) -> list:
    """Allocated checkouts whose due date (handover plus days) is before
    today; in the run's company when it has one."""
    import item_due
    fixed_today = getattr(ctx, "today", None)
    rows = (db.query(models.ItemCheckout).filter(models.ItemCheckout.status == "allocated")
            .order_by(models.ItemCheckout.handed_over_at, models.ItemCheckout.id).all())
    cid = (getattr(ctx, "company_id", "") or "")
    memo: dict = {}
    zones = item_due.Zones(db)          # one zone lookup per borrower, not per row
    out = []
    for r in rows:
        # The due date and "today" both in the borrower's own zone (item_due).
        tz = zones.get(r.requested_by_email)
        due = item_due.due_date(r, tz)
        today = fixed_today or item_due.local_today(tz)
        if due is None or due >= today:
            continue
        if cid:
            em = (r.requested_by_email or "").lower()
            if em not in memo:
                memo[em] = person_company(db, em)
            if memo[em] != cid:
                continue
        out.append(r)
    return out


list_source("checkouts.overdue", label="Overdue Checkouts", entity="item_checkout", module=MODULE,
            fn=overdue_checkouts)


# ── Assign An Item (12/05/2026, the integration pass) ────────────────────────
# Item Management's own "Assign" (routers/items.py `assign_item`) as the
# workflow's owner, with that route's gates: the owner is a manager or holds
# the Item Management editor grant, the item is theirs to see, it is a
# permanent item, and it is free - no live assignment, no open checkout. The
# person accepts it in My Items as for any assignment made by hand. ONE named
# item, so the step works once per item; a retried step never assigns twice.
def _free_items(db) -> list:
    live = {r[0] for r in db.query(models.ItemAssignment.item_id).filter(
        models.ItemAssignment.status.in_(("pending_acceptance", "active", "return_initiated"))).all()}
    rows = (db.query(models.Item).filter(models.Item.ownership_type == "permanent")
            .order_by(models.Item.name, models.Item.id).limit(2000).all())
    out = []
    for r in rows:
        if r.id in live or getattr(r, "deleted_at", ""):
            continue
        code = getattr(r, "code", "") or getattr(r, "serial_number", "") or ""
        out.append({"value": r.id, "label": f"{r.name} ({code})" if code else (r.name or r.id)})
    return out[:500]


option_source("items_free", _free_items)


def _item_id(params) -> str:
    v = params.get("item")
    if isinstance(v, dict):
        v = v.get("id") or v.get("value")
    return str(v or "").strip()


def _assign_bits(ctx, params):
    from workflows.packs.core import resolve_to
    item = ctx.db.query(models.Item).filter(models.Item.id == _item_id(params)).first() if _item_id(params) else None
    to, _ = resolve_to(ctx, params.get("to"))
    return item, (to[0] if to else "")


def _assign_allowed(ctx, params) -> str:
    user = ctx.run_as
    if not user:
        return "Assigning an item needs a person's identity"
    if not (is_manager(user) or has_grant(ctx.db, user, GRANT, "editor")):
        return "The owner needs to be a manager or hold the Item Management editor grant to assign an item"
    if not _item_id(params):
        return "Pick the item to assign"
    return ""


def _assign_plan(ctx, params) -> str:
    from workflows.context import person_name
    item, who = _assign_bits(ctx, params)
    name = item.name if item is not None else "the item"
    return f"Would assign {name} to {person_name(ctx.db, who) if who else 'nobody'}"


def _assign_run(ctx, params) -> dict:
    from fastapi import HTTPException
    from routers import items as it
    from workflows.context import person_name
    reason = _assign_allowed(ctx, params)
    if reason:
        raise PermissionError(reason)
    item, who = _assign_bits(ctx, params)
    if item is None:
        raise RuntimeError("Could not assign the item: it is gone.")
    if not who:
        raise RuntimeError("Could not assign the item: there is nobody to assign it to.")
    name = person_name(ctx.db, who)
    done = ctx.step_output.get("assignment_id")
    if not done:
        try:
            made = it.assign_item(item.id, it.AssignmentCreate(assignee_email=who, assignee_name=name),
                                  user=ctx.run_as, db=ctx.db)
        except HTTPException as e:
            ctx.db.rollback()
            raise RuntimeError(f"Could not assign {item.name}: {getattr(e, 'detail', e)}") from None
        done = made["id"]
        ctx.step_output["assignment_id"] = done
    return {"line": f"Assigned {item.name} to {name} - waiting for them to accept it", "sent": [who],
            "assignment_id": done, "affected": [{"entity": "item_assignment", "id": done, "label": item.name}]}


action("item.assign", label="Assign An Item", module=MODULE,
       params=[P("item", "Item", "select", options="items_free",
                 hint="Permanent items nobody holds. One item goes to one person, so this step works once."),
               P("to", "Assign To", "recipients", hint="The first person is the one it goes to")],
       plan=_assign_plan, run=_assign_run, allowed=_assign_allowed)
