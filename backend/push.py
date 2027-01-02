"""Web Push for the bell (Frontline Reach, Neil 11/02/2026).

Nexus is a web app; installed to a phone's home screen it can still be tapped
on the shoulder through the browser's push service. This module is the whole
server half:

  configured()          - the three VAPID settings are present on the server
  queue_push(...)       - one nexus_push_outbox row per recipient who has a
                          subscribed device; a no-op until configured
  push_loop()           - the lifespan task: drains the outbox every 5 s, the
                          sends run in a thread (never on the event loop)
  the after_insert hook - every nexus_notifications row with a named
                          recipient is queued, so each module's bell notice
                          pushes without the module knowing about push

Design calls
  - Push follows the bell, nothing else: same title and body, one push per
    bell row. A person a module did not bell is not pushed; a broadcast row
    (recipient None - managers' shared inbox) is not pushed either, there is
    no device list for "all managers" and the bell already shows it.
  - OFF until an administrator sets NEXUS_VAPID_PRIVATE_KEY,
    NEXUS_VAPID_PUBLIC_KEY and NEXUS_VAPID_SUBJECT (a mailto: or https URL)
    in the Azure app settings. The keys are never generated or stored here;
    `/health` reports `secrets.push` so a missing setting is visible.
  - A device the push service says is gone (404 / 410) is deleted; five
    consecutive failures of any other kind disable it. A later successful
    subscribe from the same browser replaces the row.
  - The payload is the notice only (title, body, url, tag) - nothing a lock
    screen should not show, same as the bell. The tag is per ROW
    (`<type>:<ref or id>`): same-tag notices replace each other on the
    device, so a shared tag would silently swallow the first of two task
    bells thirty seconds apart.
  - A send waits SEND_TIMEOUT seconds at most; one hung push service must
    not hold the whole outbox (the loop awaits the thread).
  - Workflows > Automations lists the loop as `push`; off = the outbox waits.
  - iPhone (Dec 2026): the same outbox row also goes to every iPhone the
    person registered (nexus_apns_devices, apns.py) - one pipeline, two
    senders. Each side is on only with its own settings (VAPID for the
    browsers, APNS_* for the iPhone): a person is queued when they have a
    device on a side that is on. The row carries the bell's type and ref_id
    for the iPhone payload. A token Apple says is gone is deleted.
"""
from __future__ import annotations

import asyncio
import json
from urllib.parse import quote
import os
import uuid
from datetime import datetime, timezone

from sqlalchemy import event
from sqlalchemy.orm import Session

import apns
import database
import dev_guard
import job_switch
import models

VAPID_PRIVATE = "NEXUS_VAPID_PRIVATE_KEY"
VAPID_PUBLIC = "NEXUS_VAPID_PUBLIC_KEY"
VAPID_SUBJECT = "NEXUS_VAPID_SUBJECT"

DISABLE_AFTER = 5          # consecutive failures before a device is disabled
BATCH = 200                # outbox rows per pass
LOOP_SECONDS = 5
TTL_SECONDS = 24 * 3600    # the push service keeps an undelivered notice this long
SEND_TIMEOUT = 10          # seconds per send; a hung push service is a failure, not a stall


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def configured() -> bool:
    return all(os.getenv(k, "").strip() for k in (VAPID_PRIVATE, VAPID_PUBLIC, VAPID_SUBJECT))


def any_configured() -> bool:
    """Either sender is on: Web Push (VAPID) or the iPhone (APNs)."""
    return configured() or apns.configured()


def public_key() -> str:
    return os.getenv(VAPID_PUBLIC, "").strip()


# ── queueing ────────────────────────────────────────────────────────────────

def queue_push(db: Session, recipients: list, title: str, body: str, url: str = "", tag: str = "",
               ntype: str = "", ref_id: str = "") -> int:
    """Write one outbox row per recipient who has at least one live device
    (a browser while Web Push is on, an iPhone while APNs is on). Returns the
    rows written. Does not commit: the caller's transaction does (the
    after_insert hook runs inside the notice's own flush)."""
    if not any_configured():
        return 0
    emails = sorted({(e or "").strip().lower() for e in (recipients or []) if (e or "").strip()})
    if not emails:
        return 0
    subscribed: set = set()
    if configured():
        subscribed |= {r[0] for r in db.query(models.NexusPushSubscription.email)
                       .filter(models.NexusPushSubscription.email.in_(emails),
                               models.NexusPushSubscription.disabled.is_(False)).distinct().all()}
    if apns.configured():
        subscribed |= {r[0] for r in db.query(models.NexusApnsDevice.email)
                       .filter(models.NexusApnsDevice.email.in_(emails)).distinct().all()}
    now = _now_iso()
    n = 0
    for em in emails:
        if em not in subscribed:
            continue
        db.add(models.NexusPushOutbox(id=f"po_{uuid.uuid4().hex}", email=em, title=(title or "")[:200],
                                      body=(body or "")[:500], url=(url or "")[:500], tag=(tag or "")[:80],
                                      created_at=now, sent_at="", error="",
                                      ntype=(ntype or "")[:80], ref_id=(ref_id or "")[:200]))
        n += 1
    return n


# The web's address-bar names for some views (frontend lib/routes.js VIEW_TO_PATH).
_VIEW_PATH = {"inventory": "itemmanagement", "ops": "construction", "myhr": "workday", "bi": "insights",
              "shifts": "team", "support": "help-center", "credvault": "passwords", "documents": "files"}

# Bells whose screen comes from the type alone - the web bell's destinationFor
# (components/NotificationBell.jsx); these rows often carry no action.
_TYPE_PATH = {
    "allocate_request": "/itemmanagement/requests:handover",
    "allocator_needed": "/itemmanagement/requests:handover",
    "checkout_pending": "/itemmanagement/requests:approve",
    "extension_pending": "/itemmanagement/requests:approve",
    "item_returned": "/itemmanagement/requests:done",
    "perm_return": "/itemmanagement/requests:returns",
    "time_missed_out": "/timeclock",
    "time_overtime": "/timeclock",
    "announcement": "/",
    "ir_capital_call_issued": "/investor-relations/investor-capital-calls",
}
for _t in ("approved", "rejected", "cancelled", "allocated", "extension_resolved", "extension_approved",
           "extension_declined", "perm_assign", "perm_update"):
    _TYPE_PATH[_t] = "/itemmanagement/mystuff"
for _t in ("req_fulfill", "req_pending", "req_update", "req_approved", "req_rejected"):
    _TYPE_PATH[_t] = "/workday/purchase"


def _safe_path(v) -> str:
    # Same-origin paths only: "//host/x" and "\\host" resolve to another
    # site in the worker's `new URL(url, origin)`.
    if isinstance(v, str) and v.startswith("/") and not v.startswith(("//", "/\\")):
        return v
    return ""


def _url_for(n: models.NexusNotification) -> str:
    """The screen a tap should open, as the web address of the record - the
    same place the web bell opens (NotificationBell.jsx destinationFor plus
    the task / ticket it names), so a phone or a browser lands on the record
    rather than the dashboard: the bell's own action link when it has one,
    else the task or ticket it names, else its view and tab, else the page
    for its type, else the dashboard, where the bell lives."""
    try:
        act = json.loads(n.action or "null") if n.action else None
    except ValueError:
        act = None
    if not isinstance(act, dict):
        act = {}
    for k in ("url", "href", "path"):
        v = _safe_path(act.get(k))
        if v:
            return v
    task_id = str(act.get("taskId") or "").strip()
    if task_id:
        return f"/tasks?task={quote(task_id, safe='')}"
    ticket_id = str(act.get("ticketId") or "").strip()
    if ticket_id:
        where = "help-center" if act.get("view") == "support" else "tickets"
        return f"/{where}?ticket={quote(ticket_id, safe='')}"
    ntype = n.type or ""
    if ntype in _TYPE_PATH:
        return _TYPE_PATH[ntype]
    if ntype.startswith("ir_distribution_"):
        return "/investor-relations/investor-distributions"
    view = str(act.get("view") or "").strip()
    if view and view.replace("-", "").replace("_", "").isalnum():
        path = "/" + _VIEW_PATH.get(view, view)
        sub = str(act.get("sub") or "").strip()
        if sub:
            path += "/" + quote(sub, safe=":@-_.")
        return "/" if path == "/dashboard" else path
    return "/"


def _tag_for(n: models.NexusNotification) -> str:
    return f"{n.type or 'notice'}:{n.ref_id or n.id or ''}"[:80]


# ── Which bells become pushes (Neil, 12/31/2026) ──────────────────────────────
# "Push notifications should not include every single notification, only
# priority notifications." A bell is pushed when it is a priority bell (the
# bar across the top of every screen) or a punch reminder - unless the person
# changed that type in their Push Settings (iPhone > Profile > Notifications),
# which can turn any type on or off.

REMINDER_TYPES = ("clock_in_reminder", "clock_out_reminder")

# Names for the settings list: the web bell's own (NotificationBell.jsx
# TYPE_META) plus the common server types it has no card for. Any other type
# in use is listed under its own id made readable.
TYPE_LABELS = {
    "clock_in_reminder": "Punch-In Reminder", "clock_out_reminder": "Punch-Out Reminder",
    "time_missed_out": "Missing Clock-Out", "time_overtime": "Overtime",
    "timecard_sign": "Submit Your Time Sheet", "timesheet_approve_due": "Time Sheet Approval Due",
    "timesheet_approve_overdue": "Time Sheet Approval Overdue",
    "inv_request": "Inventory Request", "req_pending": "Purchase Requisition", "checkout_pending": "Checkout Request",
    "item_returned": "Item Returned", "allocate_request": "Allocation Needed", "allocator_needed": "Pick a New Allocator",
    "allocated": "Item Allocated", "approved": "Request Approved", "rejected": "Request Rejected",
    "cancelled": "Checkout Cancelled", "custom_alert": "Alert", "extension_pending": "Extension Request",
    "extension_resolved": "Extension Update", "extension_approved": "Extension Approved",
    "extension_declined": "Extension Declined", "req_update": "Requisition Update", "req_approved": "Requisition Approved",
    "req_rejected": "Requisition Rejected", "req_fulfill": "Purchase to Fulfill", "perm_assign": "Item Assignment",
    "perm_update": "Assignment Update", "perm_return": "Assignment Return",
    "kb_review_request": "SOP Review", "kb_approved": "SOP Approved", "kb_changes_requested": "Changes Requested",
    "kb_comment": "SOP Comment", "kb_course_assigned": "Training Assigned", "kb_course_overdue": "Training Overdue",
    "kb_course_recert": "Recertification Due", "kb_sign_required": "Policy to Sign",
    "kb_training_reminder": "Training Reminder", "kb_team_training": "Team Training Behind",
    "kb_course_complete": "Course Completed", "kb_plan_assigned": "Training Plan Assigned",
    "kb_quiz_unlocked": "Quiz Unlocked", "kb_quiz_locked": "Out of Quiz Tries", "kb_flag": "Page Reported", "kb_flag_resolved": "Page Fixed",
    "kb_owner_digest": "Pages Need You", "kb_page_request": "Page Requested", "kb_request_done": "Page Request Done",
    "kb_sign_declined": "Policy Signature Declined", "kb_session_invite": "Training Session",
    "kb_photo_review": "Photo to Review", "whats_new": "What's New", "announcement": "Announcement",
}


def type_label(ntype: str) -> str:
    t = (ntype or "").strip()
    return TYPE_LABELS.get(t) or " ".join(w.capitalize() for w in t.replace("-", "_").split("_") if w) or "Other"


def type_group(ntype: str) -> str:
    """The settings list's section for a type, by its prefix."""
    t = (ntype or "").lower()
    if t in REMINDER_TYPES or t.startswith(("time", "clock", "punch", "shift", "schedule", "weather", "break")):
        return "Time & Shifts"
    if t.startswith("task"):
        return "Tasks"
    if t.startswith("ticket"):
        return "Tickets"
    if t.startswith(("kb_", "sop", "course", "training")):
        return "Training & SOPs"
    if t.startswith(("inv_", "req_", "checkout", "item", "perm_", "alloc", "extension")) or t in (
            "approved", "rejected", "cancelled"):
        return "Items & Purchases"
    if t.startswith(("hr", "hire", "hiring", "leaver", "probation", "life", "onboard", "esign", "letter", "leave")):
        return "People"
    if t.startswith(("acct", "ama", "ir_", "reimb", "salary", "payroll", "expense", "invoice", "partner")):
        return "Money"
    return "Other"


def push_prefs(db: Session, email: str) -> dict:
    """{"priority": bool, "types": {type: bool}}; the defaults when unset."""
    out = {"priority": True, "types": {}}
    try:
        row = db.get(models.NexusPersonPref, (email or "").strip().lower())
        raw = json.loads(row.push_prefs) if row is not None and row.push_prefs else {}
    except Exception:   # noqa: BLE001 - a bad value means the defaults
        raw = {}
    if isinstance(raw, dict):
        if isinstance(raw.get("priority"), bool):
            out["priority"] = raw["priority"]
        types = raw.get("types")
        if isinstance(types, dict):
            out["types"] = {str(k)[:80]: v for k, v in types.items() if isinstance(v, bool)}
    return out


def _asked_to_push(n: models.NexusNotification) -> bool:
    """The sender asked for a push on this one bell: `"push": true` in its
    action (an announcement sent as "Push + Teams")."""
    try:
        act = json.loads(n.action or "null") if n.action else None
    except ValueError:
        return False
    return isinstance(act, dict) and act.get("push") is True


def wants_push(db: Session, email: str, ntype: str, priority, asked: bool = False) -> bool:
    """The person's own choice for this type wins; else punch reminders,
    priority bells (when the person kept them on) and bells the sender asked
    to push."""
    prefs = push_prefs(db, email)
    t = ntype or ""
    if t in prefs["types"]:
        return prefs["types"][t]
    if t in REMINDER_TYPES or asked:
        return True
    return int(priority or 0) >= 1 and prefs["priority"]


def queue_bell(db: Session, n: models.NexusNotification) -> int:
    """Queue the push for one bell row, if it should be pushed. Every bell
    push goes through here - new rows (the hook below) and rows asked again."""
    rcpt = (n.recipient or "").strip().lower()
    if not rcpt or not wants_push(db, rcpt, n.type, n.priority, _asked_to_push(n)):
        return 0
    return queue_push(db, [rcpt], n.title or "Nexus", n.body or "", _url_for(n), _tag_for(n),
                      ntype=n.type or "", ref_id=n.ref_id or "")


@event.listens_for(models.NexusNotification, "after_insert")
def _queue_for_notice(mapper, connection, target):   # noqa: ARG001 - SQLAlchemy's signature
    """A bell row with a named recipient becomes a push when queue_bell says
    so (priority bells, punch reminders, the person's own choices). Runs inside the
    notice's flush, on the same connection, so it commits or rolls back with
    the notice; broadcast rows (recipient None / '') are skipped. The queue
    runs in a SAVEPOINT: on Postgres a failed statement would otherwise leave
    the notice's own transaction aborted, so the except below could not keep
    its promise - with the savepoint the push row is what rolls back, and the
    bell still commits."""
    if not any_configured():
        return
    rcpt = (target.recipient or "").strip().lower()
    if not rcpt:
        return
    try:
        # create_savepoint: the session opens a SAVEPOINT on the notice's
        # connection, commit() releases it, rollback() undoes only the push
        # rows - the outer transaction (the bell) is never touched.
        sess = Session(bind=connection, join_transaction_mode="create_savepoint")
        try:
            queue_bell(sess, target)
            sess.commit()
        except Exception:
            sess.rollback()
            raise
        finally:
            sess.close()
    except Exception as e:   # never let push break the notice that caused it
        print(f"[push] queue skipped: {e}")


# ── sending ─────────────────────────────────────────────────────────────────

def _send_one(sub: models.NexusPushSubscription, payload: dict) -> tuple[bool, str, bool]:
    """-> (ok, error, gone). `gone` = the push service says the device is no
    longer there (404 / 410) and the subscription should be deleted."""
    try:
        from pywebpush import WebPushException, webpush
    except ImportError as e:   # the dependency is in requirements.txt; say so plainly
        return False, f"pywebpush missing: {e}", False
    try:
        webpush(
            subscription_info={"endpoint": sub.endpoint, "keys": {"p256dh": sub.p256dh, "auth": sub.auth}},
            data=json.dumps(payload),
            vapid_private_key=os.getenv(VAPID_PRIVATE, "").strip(),
            vapid_claims={"sub": os.getenv(VAPID_SUBJECT, "").strip()},
            ttl=TTL_SECONDS,
            timeout=SEND_TIMEOUT,
        )
        return True, "", False
    except WebPushException as e:
        status = getattr(getattr(e, "response", None), "status_code", None)
        return False, f"{status or ''} {e}".strip()[:300], status in (404, 410)
    except Exception as e:   # DNS, TLS, a timeout - counted as a failure, not a gone device
        return False, (str(e) or type(e).__name__)[:300], False


def _send_batch(db: Session | None = None) -> int:
    """One pass over the outbox: send every waiting row to each of the
    person's live devices - browsers (Web Push) and iPhones (APNs). Returns
    the rows handled. Runs in a thread."""
    if not any_configured() or job_switch.off("push"):
        return 0
    own = db is None
    db = db or database.SessionLocal()
    handled = 0
    client = None       # one HTTP/2 connection to Apple for the whole pass (False = could not open)
    client_err = ""
    try:
        rows = (db.query(models.NexusPushOutbox).filter(models.NexusPushOutbox.sent_at == "")
                .order_by(models.NexusPushOutbox.created_at).limit(BATCH).all())
        if not rows:
            return 0
        emails = sorted({r.email for r in rows})
        subs = (db.query(models.NexusPushSubscription)
                .filter(models.NexusPushSubscription.email.in_(emails),
                        models.NexusPushSubscription.disabled.is_(False)).all()) if configured() else []
        by_email: dict = {}
        for s in subs:
            by_email.setdefault(s.email, []).append(s)
        phones: dict = {}
        if apns.configured():
            for d in db.query(models.NexusApnsDevice).filter(models.NexusApnsDevice.email.in_(emails)).all():
                phones.setdefault(d.email, []).append(d)
        now = _now_iso()
        dead: set = set()   # subscriptions deleted or disabled earlier in THIS pass: not sent to again
        for row in rows:
            payload = {"title": row.title, "body": row.body, "url": row.url or "/", "tag": row.tag or ""}
            if not dev_guard.may_reach(row.email):
                # Dev reaches Dev Testers only (dev_guard.py): the row is done,
                # nothing sent, and it is on the Would Have Sent list.
                dev_guard.record("push", "phone push", [row.email], row.title)
                row.sent_at = now
                row.error = "Skipped on dev - not a Dev Tester"
                handled += 1
                continue
            errors = []
            for sub in by_email.get(row.email, []):
                if sub.id in dead:
                    continue
                with dev_guard.allow_push():
                    ok, err, gone = _send_one(sub, payload)
                if ok:
                    sub.failures = 0
                    sub.last_ok_at = now
                elif gone:
                    db.delete(sub)
                    dead.add(sub.id)
                else:
                    sub.failures = int(sub.failures or 0) + 1
                    if sub.failures >= DISABLE_AFTER:
                        sub.disabled = True
                        dead.add(sub.id)
                    errors.append(err)
            for dev in phones.get(row.email, []):
                if dev.id in dead:
                    continue
                if client is None:
                    try:
                        client = apns.make_client()
                    except Exception as e:   # h2 missing, say so on the row; the browsers still went
                        client, client_err = False, f"apns client: {e}"[:300]
                if client is False:
                    dev.last_error = client_err
                    errors.append(client_err)
                    continue
                apayload = apns.payload_for(row.title, row.body, row.url or "/", row.ntype or "", row.ref_id or "")
                with dev_guard.allow_push():
                    ok, err, gone = apns.send(client, dev, apayload)
                if ok:
                    dev.last_error = ""
                elif gone:
                    # Apple says the token is dead: drop the device, and say so
                    # on the row - "sent, no error" must mean Apple took it.
                    db.delete(dev)
                    dead.add(dev.id)
                    errors.append(f"iPhone removed ({dev.bundle_id or 'app'}, {dev.environment or 'production'}): {err}")
                else:
                    dev.last_error = err
                    errors.append(err)
            row.sent_at = now
            row.error = "; ".join(errors)[:500]
            handled += 1
        db.commit()
        return handled
    except Exception as e:
        db.rollback()
        print(f"[push] send pass failed: {e}")
        return handled
    finally:
        if client:
            try:
                client.close()
            except Exception:   # noqa: BLE001
                pass
        if own:
            db.close()


async def push_loop():
    """Lifespan task (leader only, like the other loops): drain the outbox
    every few seconds. Every send runs off the event loop."""
    await asyncio.sleep(20)   # let startup settle
    while True:
        try:
            await asyncio.to_thread(_send_batch)
        except Exception as e:
            print(f"[push] loop error: {e}")
        await asyncio.sleep(LOOP_SECONDS)
