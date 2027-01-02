"""
Audit middleware - logs every state-changing request (non-GET) to audit_logs.
Generates a descriptive action string that includes the resource ID from the URL
so logs read as "Approved requisition REQ-ABC" rather than just "Approved requisition".
"""
import asyncio
import json
import os
from datetime import datetime
from fastapi import Request
from starlette.middleware.base import BaseHTTPMiddleware
from database import SessionLocal
import models
from act_as import resolve_target as _resolve_act_as_target
from client_ip import client_ip as _client_ip
import audit_capture
from audit_modules import is_telemetry, kind_for, module_for_resource, module_for_table


def _describe(method: str, path: str, body_fields: dict = None) -> tuple[str, str]:
    """Return (human_readable_action, resource_id) from method + path."""
    parts = [p for p in path.split("/") if p]
    # parts[0] = resource type, parts[1] = id or sub-action, parts[2] = sub-action

    resource = parts[0] if parts else ""
    rid      = parts[1] if len(parts) > 1 else ""
    sub      = parts[2] if len(parts) > 2 else ""

    # Ignore non-meaningful sub-path segments used as IDs
    _SKIP_AS_ID = {"sync", "read", "action", "export", "excel", "reply", "approve",
                   "reject", "allocate", "initiate-return", "confirm-return", "mark-lost",
                   "click", "me", "summary"}

    display_id = rid if rid and rid not in _SKIP_AS_ID else ""

    def _fmt(label: str) -> str:
        return f"{label} {display_id}".strip() if display_id else label

    # ── Requisitions ──────────────────────────────────────────────────────────
    if resource == "requisitions":
        if method == "POST":                    return "Created requisition", ""
        if sub == "approve":                    return _fmt("Approved requisition"), display_id
        if sub == "reject":                     return _fmt("Rejected requisition"), display_id
        if sub == "allocate":                   return _fmt("Allocated asset →"), display_id
        if sub == "initiate-return":            return _fmt("Initiated return"), display_id
        if sub == "confirm-return":             return _fmt("Confirmed return"), display_id
        if sub == "mark-lost":                  return _fmt("Marked asset lost"), display_id

    # ── Items (individual-unit system) ───────────────────────────────────────
    if resource == "items":
        # Nov 2026: every Items POST below used to fall through to "Added item"
        # (assignment steps, reconcile, bulk assign, the cart, item types) and
        # extensions logged as "Checked out item" with no id. The labels avoid
        # the words added / updated / edited / imported, which mark an event
        # that carries ITEM FIELDS (the Activity feed and audit-undo read
        # those). An item id these paths do not carry comes back on the
        # response as X-Item-Id (see _write_change).
        tail = parts[3] if len(parts) > 3 else ""
        tail2 = parts[4] if len(parts) > 4 else ""
        if rid == "checkouts":
            checkout_id = sub if sub else ""
            if method == "POST" and tail == "extension" and tail2 == "resolve":
                return f"Decided extension on checkout {checkout_id}".strip(), checkout_id
            if method == "POST" and tail == "extension":
                return f"Asked for more days on checkout {checkout_id}".strip(), checkout_id
            if method == "POST":   return "Checked out item", ""
            if method == "PATCH":  return f"Updated checkout {checkout_id}".strip(), checkout_id
        if rid == "assignments" and sub and method == "POST":
            label = {"accept": "Accepted assignment", "decline": "Declined assignment",
                     "initiate-return": "Started return of assignment",
                     "accept-return": "Checked in return of assignment",
                     "cancel": "Recovered assignment"}.get(tail)
            if label:
                return f"{label} {sub}", ""
        if rid == "cart":
            if method == "POST":   return "Put item in cart", ""
            if method == "DELETE": return ("Took item out of cart", sub) if sub else ("Emptied cart", "")
        if rid == "types":
            if method == "POST":   return "New item type", ""
            if method == "DELETE": return f"Removed item type {sub}".strip(), ""
        if rid == "bulk-assign":          return "Assigned multiple items to a person", ""
        if rid == "bulk-assign-location": return "Moved multiple items to a location", ""
        if rid == "recycle-bin":          return "Deleted expired items forever", ""
        if sub == "reconcile-state":      return _fmt("Reconciled item state"), rid
        if rid == "import":        return "Imported items (CSV)", ""
        # Bulk + sub-action POSTs were ALL mislabeled "Added item" - name them.
        if rid == "bulk-update":   return "Edited multiple items", ""
        if rid == "bulk-delete":   return "Deleted multiple items", ""
        if rid == "bulk-restore":  return "Restored multiple items", ""
        if rid == "auto-photos":   return "AI-filled item photos", ""
        if rid == "custom-fields":
            if method == "POST":   return "Added a custom field", ""
            if method == "PATCH":  return "Updated a custom field", sub
            if method == "DELETE": return "Deleted a custom field", sub
        if sub == "assign":          return _fmt("Assigned item"), rid
        if sub == "reassign":        return _fmt("Reassigned item"), rid
        if sub == "assign-location": return _fmt("Assigned item to a location"), rid
        if sub == "restore":         return _fmt("Restored item"), rid
        if method == "POST":       return "Added item", ""
        if method == "PATCH":      return f"Updated item {rid}".strip(), rid
        if method == "DELETE":     return f"Deleted item {rid}".strip(), rid

    # ── Inventory requests ────────────────────────────────────────────────────
    if resource == "inventory-requests":
        if rid == "items":
            # /inventory-requests/items[/{item_id}[/import]] - catalogue management,
            # distinct from the request-lifecycle paths below (rid would otherwise
            # be mistaken for the resource id, e.g. "Updated inventory request items")
            item_id = sub if sub and sub != "import" else ""
            if method == "POST" and sub == "import": return "Imported inventory items", ""
            if method == "POST":                      return "Added inventory item", ""
            if method == "PATCH":                     return f"Updated inventory item {item_id}".strip(), item_id
            if method == "DELETE":                    return f"Deleted inventory item {item_id}".strip(), item_id
        if method == "POST":                    return "Created inventory request", ""
        if method == "PATCH":                   return _fmt("Updated inventory request"), display_id

    # ── Hardware assets ───────────────────────────────────────────────────────
    if resource == "hardware-assets":
        if method == "POST":                    return "Added hardware asset", ""
        if method == "PATCH":                   return _fmt("Updated hardware asset"), display_id
        if method == "DELETE":                  return _fmt("Deleted hardware asset"), display_id

    # ── Act As ────────────────────────────────────────────────────────────────
    if resource == "act-as":
        if rid == "start":                      return "Started Act As", ""
        if rid == "stop":                       return "Stopped Act As", ""

    # ── Roles ─────────────────────────────────────────────────────────────────
    if resource == "roles":
        if method == "POST" and rid == "sync":  return "Synced user roles from M365", ""
        if method == "PUT":                     return f"Assigned role → {rid}", rid
        if method == "DELETE":                  return f"Removed user {rid}", rid

    # ── Reviews ───────────────────────────────────────────────────────────────
    if resource == "reviews":
        if sub == "reply":                      return _fmt("Replied to review"), display_id

    # ── Notifications ─────────────────────────────────────────────────────────
    if resource == "notifications":
        if method == "POST":                    return "Sent notification", ""
        if sub == "read":                       return "Marked notification read", ""
        if sub == "action":                     return "Actioned notification", ""
        if method == "DELETE":                  return "Deleted notification", ""

    # ── Tasks ─────────────────────────────────────────────────────────────────
    if resource == "tasks":
        if method == "POST":                    return "Created task", ""
        if method == "PATCH":                   return _fmt("Updated task"), display_id
        if method == "DELETE":                  return _fmt("Deleted task"), display_id

    # ── Purchases ─────────────────────────────────────────────────────────────
    if resource == "purchase-requests":
        if method == "POST":                    return "Created purchase request", ""
        if method == "PATCH":                   return _fmt("Updated purchase request"), display_id

    # ── Assets ───────────────────────────────────────────────────────────────
    if resource == "assets":
        if method == "POST":                    return "Added asset", ""
        if method == "PATCH":                   return _fmt("Updated asset"), display_id
        if method == "DELETE":                  return _fmt("Deleted asset"), display_id

    # ── Reviews ───────────────────────────────────────────────────────────────
    if resource == "sop-updates":
        if method == "POST":                    return "Created SOP entry", ""
        if method == "PATCH":                   return _fmt("Updated SOP entry"), display_id

    # ── Operations / dev ─────────────────────────────────────────────────────
    if resource == "ops-projects":
        if method == "POST":                    return "Created ops project", ""
        if method == "PATCH":                   return _fmt("Updated ops project"), display_id

    # ── External links ────────────────────────────────────────────────────────
    if resource == "external-links":
        if method == "POST":                    return "Added external link", ""
        if sub == "click":                      return "Clicked external link", ""

    # ── Time clock ────────────────────────────────────────────────────────────
    if resource == "timeclock":
        if rid == "punch" and sub == "manual":  return "Fixed a missed punch", ""
        if rid == "punch":
            # kind comes from the request body (PunchIn.kind) - _read_body_fields
            # copies it into body_fields before this runs. Falls back to the old
            # generic label if it's ever missing (e.g. malformed/legacy body).
            label = {"in": "Punched in", "out": "Punched out",
                     "break_start": "Started a break", "break_end": "Ended a break"
                     }.get((body_fields or {}).get("kind", ""))
            return label or "Punched the time clock", ""
        if rid == "punches" and method == "POST":  return "Added a punch for someone (manual)", ""
        if rid == "punches" and method == "PATCH": return "Adjusted a punch", sub
        if rid == "screenshot":                 return "Desktop agent saved a screenshot", ""
        if rid == "bod":
            label = {"bod": "Posted a beginning-of-day update",
                     "eod": "Posted an end-of-day update",
                     "break": "Posted a break update"
                     }.get((body_fields or {}).get("kind", ""))
            return label or "Posted a start/end-of-day update", ""
        if rid == "timeoff" and method == "POST":  return "Requested time off", ""
        if rid == "timeoff" and method == "PATCH": return "Decided a time-off request", sub
        if rid == "approvals":                  return "Approved a time sheet", ""
        if rid == "shifts":
            if method == "POST":                return "Created a shift", ""
            if method == "PATCH":               return "Updated a shift", sub
            if method == "DELETE":              return "Deleted a shift", sub
        if rid == "shift-groups":               return "Updated shift groups", ""
        if rid == "agent" and sub == "enroll":  return "Enrolled a monitoring device", ""
        if rid == "agent" and sub == "devices": return "Revoked a monitoring device", ""

    # ── My HR (employee self-service) ────────────────────────────────────────
    if resource == "myhr":
        if rid == "profile":                    return "Updated their own profile (My HR)", ""
        if rid == "requests" and sub == "attachment": return "Attached a document for HR", ""
        if rid == "requests":                   return "Sent a request to HR", ""

    # ── HR module ────────────────────────────────────────────────────────────
    if resource == "hr":
        if rid == "employees":
            emp = sub
            deep = parts[3] if len(parts) > 3 else ""
            if sub == "" and method == "POST":  return "Added an employee", ""
            if deep == "":
                if method == "PATCH":           return "Updated an employee profile", emp
                if method == "DELETE":          return "Deleted an employee", emp
            if deep == "documents":             return "Uploaded an HR document", emp
            if deep == "paystubs":              return "Uploaded a paystub", emp
            if deep == "photo":                 return "Updated an employee photo", emp
            if deep == "provision":             return "Provisioned an M365 account", emp
            if deep == "compensation":          return "Updated compensation (restricted)", emp
            if deep == "status":                return "Changed employment status", emp
        if rid == "documents" and method == "DELETE": return "Deleted an HR document", sub
        if rid == "requests" and len(parts) > 3 and parts[3] == "attach-to-employee":
            return "Filed an employee's document", sub
        if rid == "requests" and method == "PATCH": return "Resolved an employee HR request", sub
        if rid == "sync":                       return "Synced people from M365", ""
        if rid == "entities":                   return "Updated companies / legal entities", ""
        if rid == "work-sites":                 return "Updated locations", ""
        if rid == "candidates" and len(parts) > 3 and parts[3] == "resume":
            return "Uploaded a candidate resume", sub
        if rid == "candidates":                 return "Updated the hiring pipeline", ""
        if rid == "leave":                      return "Updated leave records", ""

    # ── E-sign ────────────────────────────────────────────────────────────────
    if resource == "esign":
        deep = parts[3] if len(parts) > 3 else ""
        if rid == "templates" and method == "POST":   return "Created an e-sign template", ""
        if rid == "templates" and method == "PUT":    return "Updated an e-sign template", sub
        if rid == "templates" and method == "DELETE": return "Deleted an e-sign template", sub
        if rid == "requests" and deep == "void":      return "Voided a signature request", sub
        if rid == "requests" and deep == "remind":    return "Sent a signing reminder", sub
        if rid == "requests" and deep == "fix-party": return "Fixed a signer on a request", sub
        if rid == "requests" and method == "POST" and not sub: return "Sent a document for signature", ""
        if sub == "sign" or deep == "sign":     return "Signed a document", ""
        if sub == "decline" or deep == "decline": return "Declined to sign", ""
        if rid == "upload-pdf":                 return "Uploaded a PDF for signing", ""
        if rid == "sign":                       return "Signed a document (public link)", ""

    # ── Dashboards (custom views) ────────────────────────────────────────────
    if resource == "dashboards":
        if rid == "views" and method == "POST":   return "Created a dashboard view", ""
        if rid == "views" and method == "PUT" and parts[3:] == ["default"]: return "Set default dashboard view", sub
        if rid == "views" and len(parts) > 3 and parts[3] == "default": return "Set default dashboard view", sub
        if rid == "views" and method == "PUT":    return "Updated a dashboard view", sub
        if rid == "views" and method == "DELETE": return "Deleted a dashboard view", sub

    # ── Knowledge base / groups / assets / help ──────────────────────────────
    if resource == "knowledge-base":
        if rid == "documents" and method == "POST": return "Added a KB document", ""
        if rid == "documents":                  return "Updated a KB document", sub
        if rid == "courses" and method == "POST":   return "Created a course", ""
        if rid == "courses":                    return "Updated a course", sub
    if resource == "groups":
        if method == "POST" and not rid:        return "Created an access group", ""
        if sub == "members":                    return "Changed access group members", rid
        if method in ("PUT", "PATCH"):          return "Updated an access group", rid
        if method == "DELETE":                  return "Deleted an access group", rid
    if resource == "property-assets":
        if rid == "workspace":                  return "Saved the asset portfolio", ""
        if rid == "reminders":                  return "Scanned asset expiry reminders", ""
    if resource == "help":                      return "Updated page help", ""

    # ── Fallback: plain verbs instead of raw HTTP ─────────────────────────────
    verb = {"POST": "Created", "PUT": "Updated", "PATCH": "Updated", "DELETE": "Deleted"}.get(method, method)
    pretty = resource.replace("-", " ") or "record"
    return f"{verb} {pretty}".strip(), rid


def _extract_email(request: Request) -> str:
    # Local dev (NEXUS_SKIP_AUTH) has no bearer token, which left every local
    # audit row as "Not signed in" AND silently disabled the acting-as
    # resolution (it matches on the real actor's email) - so Act As could
    # never be exercised end-to-end on a laptop. Mirror auth.py's bypass.
    # Never active on Azure: main.py refuses to boot with SKIP_AUTH there.
    if os.getenv("NEXUS_SKIP_AUTH", "").lower() == "true":
        return os.getenv("NEXUS_DEV_EMAIL", "dev@localhost").lower()
    auth = request.headers.get("authorization", "")
    if not auth.startswith("Bearer "):
        # BFF cookie mode has NO Authorization header - resolve the actor directly
        # from the session row (a lightweight PK lookup, no token refresh) so audit
        # entries attribute the real user instead of "anonymous" / "Not signed in".
        try:
            import bff_session
            sid = request.cookies.get(bff_session.SESSION_COOKIE, "")
            if sid:
                db = SessionLocal()
                try:
                    row = db.query(models.ServerSession.user_email).filter(
                        models.ServerSession.id == sid, models.ServerSession.csrf_token != "").first()
                    if row and row[0]:
                        return row[0].lower()
                finally:
                    db.close()
        except Exception:
            pass
        return "anonymous"
    try:
        import base64
        token = auth[7:]
        parts = token.split(".")
        if len(parts) < 2:
            return "unknown"
        padded = parts[1] + "=" * (4 - len(parts[1]) % 4)
        payload = json.loads(base64.urlsafe_b64decode(padded))
        return (
            payload.get("preferred_username")
            or payload.get("email")
            or payload.get("upn")
            or "unknown"
        ).lower()
    except Exception:
        return "unknown"


def _acting_as_target(request: Request, real_email: str, db) -> str:
    """If this request was made during an active Act As session, return who
    was being impersonated - so a mutation shows up as e.g.
    "pranshu@x.com approved requisition REQ-12" with details.acting_as =
    "jane@x.com", never just silently as jane. real_email always comes from
    the raw bearer token (see _extract_email), independent of the identity
    get_current_user hands the route - so this is never lost even though the
    overlay changes what the route itself sees."""
    session_id = request.headers.get("x-act-as-session", "")
    if not session_id:
        return ""
    try:
        target = _resolve_act_as_target(session_id, real_email, db)
    except Exception:
        return ""
    return target["email"] if target else ""


# Resources where the request body carries the meaningful business event (item,
# quantity, reason, condition, etc.) that a path-only log entry would discard.
# These fields, when present in the JSON body, are copied into `details` so an
# auditor can see *what* changed, not just that *something* changed.
_BODY_FIELDS_BY_RESOURCE = {
    "items": (
        "name", "item_type", "make", "model", "year", "department", "location",
        "default_owner", "ownership_type", "status", "serial_number", "op_status",
        "op_status_person_name", "item_name", "reason", "days",
        "requested_by", "condition_note", "return_photo_name",
        "asset_value",  # checkout/add value - "who took out how much worth"
        "photo_url",     # so adding/changing an item photo shows in the audit log
    ),
    "inventory-requests": (
        "status", "item_id", "item_name", "quantity", "days", "reason",
        "resolved_by", "reject_reason", "allocated_by", "condition_note",
        "return_photo_name",
        # catalogue item create/edit fields (POST|PATCH /inventory-requests/items/*)
        "name", "category", "department", "location", "total_qty",
    ),
    "requisitions": (
        "status", "item_id", "item_name", "quantity", "reason",
        "reject_reason", "condition", "condition_note",
    ),
    "hardware-assets": ("name", "category", "status", "assigned_to", "dept"),
    # "kind" (punch in/out/break_start/break_end, or bod/eod/break) lets
    # _describe() give the audit action a specific label instead of the
    # generic "Punched the time clock" / "Posted a start/end-of-day update".
    "timeclock": ("kind",),
}


async def _read_body_fields(request: Request, resource: str) -> dict:
    fields = _BODY_FIELDS_BY_RESOURCE.get(resource)
    if not fields:
        return {}
    try:
        raw = await request.body()
        if not raw:
            return {}
        body = json.loads(raw)
        if not isinstance(body, dict):
            return {}
        # Bulk edits nest the changed columns under "fields" - surface those too,
        # and note how many items the batch touched.
        src = {**body, **(body["fields"] if isinstance(body.get("fields"), dict) else {})}
        out = {k: src[k] for k in fields if k in src and src[k] not in (None, "")}
        if isinstance(body.get("ids"), list) and body["ids"]:
            out["items"] = len(body["ids"])
        return out
    except Exception:
        return {}


def _write_denied(request: Request, path: str, method: str, resource: str,
                  status: int, ip: str, stamp: str, ctx=None) -> None:
    """The 401/403 security row. Runs in a worker thread (see dispatch): the
    session is opened and closed here, never on the event loop."""
    try:
        user_email = (ctx.actor if ctx is not None and ctx.actor else "") or _extract_email(request)
        sec_action = "Authentication failed" if status == 401 else "Authorization denied"
        db = SessionLocal()
        try:
            sec_details = {"path": path, "method": method, "status": status}
            acting_as = (ctx.acting_as if ctx is not None else "") or _acting_as_target(request, user_email, db)
            if acting_as:
                sec_details["acting_as"] = acting_as
            db.add(models.AuditLog(
                timestamp=stamp,
                user_email=user_email,
                user_role="",
                action=sec_action,
                resource_type=resource,
                resource_id="",
                details=json.dumps(sec_details),
                ip_address=ip,
                request_id=ctx.request_id if ctx is not None else "",
                module="security",
                kind="denied",
                acting_as=acting_as or "",
            ))
            db.commit()
        finally:
            db.close()
    except Exception:
        pass


def _write_change(request: Request, path: str, method: str, resource: str,
                  status: int, created_id: str, body_fields: dict, ip: str,
                  stamp: str, ctx=None, item_id: str = "") -> None:
    """The ordinary audit row for a successful change. Same threading rule
    as _write_denied. `ctx` is the request's audit_capture context: who
    auth.get_current_user resolved (real person + Act As target, so no second
    lookup), the request id that joins audit_changes, and which tables the
    change capture saw (module / kind)."""
    try:
        if method in ("GET", "HEAD"):
            # A read that changed something (a PFS view logged, a default row
            # created on first open) - only reached when the capture saw rows.
            action, resource_id = f"Viewed {resource.replace('-', ' ') or 'page'}", ""
        else:
            action, resource_id = _describe(method, path, body_fields)
        # Create endpoints have no id in the URL - they stamp the new id on the
        # response (X-Created-Id) so the row records WHICH record was added.
        if not resource_id:
            resource_id = created_id
        # Item Management steps whose path names a checkout or an assignment,
        # not the item, say which item on the response (X-Item-Id) so the row
        # threads into that item's history (Nov 2026).
        if not resource_id and item_id:
            resource_id = item_id
        user_email = (ctx.actor if ctx is not None and ctx.actor else "") or _extract_email(request)

        details = {"path": path, "method": method, "status": status}
        details.update(body_fields)
        if item_id:
            details["item_id"] = item_id

        ops = [(t, op) for t, op, _rid, _label in (ctx.tables if ctx is not None else [])]
        module = module_for_resource(resource, action)
        if module == "other" and ops:
            module = module_for_table(ops[0][0])
        kind = kind_for(method, resource, action, ops)

        db = SessionLocal()
        try:
            acting_as = (ctx.acting_as if ctx is not None else "") or _acting_as_target(request, user_email, db)
            if acting_as:
                details["acting_as"] = acting_as
            db.add(models.AuditLog(
                timestamp=stamp,
                user_email=user_email,
                user_role="",
                action=action,
                resource_type=resource,
                resource_id=resource_id,
                details=json.dumps(details),
                ip_address=ip,
                request_id=ctx.request_id if ctx is not None else "",
                module=module,
                kind=kind,
                acting_as=acting_as or "",
            ))
            db.commit()
            # A route that never ran get_current_user (public links, cookie
            # sessions resolved only here) left its change rows nameless.
            if ctx is not None and ctx.captured and not ctx.actor and user_email:
                try:
                    db.execute(models.AuditChange.__table__.update()
                               .where(models.AuditChange.request_id == ctx.request_id)
                               .where(models.AuditChange.actor == "")
                               .values(actor=user_email, acting_as=acting_as or ""))
                    db.commit()
                except Exception:
                    db.rollback()
        finally:
            db.close()
    except Exception:
        pass


def _is_show(path: str) -> bool:
    return path.startswith("/hr/employees/") and path.endswith("/reveal")


class AuditMiddleware(BaseHTTPMiddleware):
    async def dispatch(self, request: Request, call_next):
        path     = request.url.path
        method   = request.method
        resource = path.split("/")[1] if len(path.split("/")) > 1 else ""
        telemetry = is_telemetry(path)

        # Resolve IP once - used for both security logs and normal audit rows.
        # Same helper as the rate limiter (client_ip.py), so both agree.
        ip = _client_ip(request)

        # The change capture's context for this request (audit_capture.py): the
        # request id that ties audit_changes to this row, the IP, and a cheap
        # unverified bearer decode as the actor until auth.get_current_user
        # names the real one. In-memory only - nothing here touches the DB.
        ctx, ctx_token = audit_capture.begin_request(
            path, method, ip, audit_capture.decode_bearer_email(request.headers.get("authorization", "")))
        try:
            # Body must be read before call_next consumes the stream - Starlette
            # caches it internally so the downstream route still sees it intact.
            body_fields = {}
            if method not in ("GET", "HEAD", "OPTIONS") and not telemetry:
                body_fields = await _read_body_fields(request, resource)

            response = await call_next(request)

            # Machine telemetry (agent heartbeats, GPS pings, read markers -
            # audit_modules.TELEMETRY_PATTERNS) is not an audit event. It was
            # ~99% of audit_logs (Oct 2026) and buried every real change.
            if telemetry or method == "OPTIONS":
                return response

            if method in ("GET", "HEAD"):
                # A read is logged only when it changed something worth keeping
                # (the capture skips noise tables, so ctx.captured is only set
                # by a real row - a PFS view logged, a vault reveal).
                if ctx.captured and response.status_code < 400 and any(
                        op in ("insert", "delete") for _t, op, _r, _l in ctx.tables):
                    try:
                        await asyncio.to_thread(_write_change, request, path, method, resource,
                                                response.status_code, "", {}, ip,
                                                datetime.utcnow().isoformat(), ctx)
                    except Exception:
                        pass
                return response

            # The audit-undo endpoint writes its own canonical entries (the reverse
            # change + marking the original undone) - let it, don't double-log the
            # POST here (the generic describer would mislabel it "Added item").
            # PDF Tools events are the same: routers/pdf_tools.py writes the one row.
            # Filing & Sorting's apply writes one canonical row per moved file
            # (routers/filing.py) - a generic row here would also pollute the
            # tab's Recent Filings, which reads resource_type='filing'.
            if path in ("/items/audit-undo", "/pdf-tools/events", "/filing/apply"):
                return response
            # Show on a person's National ID or bank account number writes its
            # own row, one a Show (person_secrets.note_shown, Neil 12/29/2026);
            # a refused one still gets its 403 row below.
            if _is_show(path) and response.status_code < 400:
                return response

            # The write (and the session / Act As lookups that feed it) is blocking
            # database work, so it runs in a thread - on the loop it froze every
            # other request on this worker for as long as the database took
            # (CLAUDE.md). Still awaited, so the row is in before the response
            # goes out, exactly as before. The timestamp is taken here, on the
            # loop, so rows keep the order their responses finished in.
            stamp = datetime.utcnow().isoformat()

            # Log failed auth attempts (401 / 403) as security events so they
            # appear in the audit trail and can trigger alerts.
            if response.status_code in (401, 403):
                try:
                    await asyncio.to_thread(_write_denied, request, path, method, resource,
                                            response.status_code, ip, stamp, ctx)
                except Exception:
                    pass
                return response

            if response.status_code >= 400:
                return response

            try:
                await asyncio.to_thread(_write_change, request, path, method, resource,
                                        response.status_code,
                                        response.headers.get("x-created-id", ""),
                                        body_fields, ip, stamp, ctx,
                                        response.headers.get("x-item-id", ""))
            except Exception:
                pass

            return response
        finally:
            audit_capture.end_request(ctx_token)
