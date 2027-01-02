"""The half-hourly check behind bell_settle (Neil, 12/10/2026, plan
https://claude.ai/artifact/9jMyb2Anwm4GsbekLNvpjt).

Every open action notice of a kind registered here is asked one question:
does its person still owe a move on the record it names? One that does not
is settled (bell_settle: actioned, off the bar, kept in the bell). It catches
what a module's own path misses - a bulk UPDATE no hook sees, an expiry
sweep, an approver who answered through a stand-in, a record deleted.

A kind is one `Check`: which notices it covers (a query filter) and `owed`
(db, row, memo) -> True (still owed), False (settle it) or None (cannot tell
- leave it). A check that cannot read its record answers None, never False:
a notice is settled only when its module says plainly that nothing is owed.

Runs from `bell_reconcile_loop` (main.py's lifespan, on the leader), in a
thread; the Workflows > Automations switch is `bell_reconcile`.
"""
from __future__ import annotations

import asyncio
import json
from dataclasses import dataclass
from typing import Callable

from sqlalchemy import or_

import bell_settle
import job_switch
from database import SessionLocal

CHECK_EVERY_SEC = 30 * 60
BATCH = 2000          # open notices read per kind per pass - the rest next time


@dataclass
class Check:
    name: str
    where: Callable      # (N) -> SQLAlchemy filter
    owed: Callable       # (db, row, memo: dict) -> bool | None


CHECKS: list[Check] = []


def check(name: str, where: Callable):
    def deco(fn):
        CHECKS.append(Check(name, where, fn))
        return fn
    return deco


def _action(row) -> dict:
    try:
        a = json.loads(row.action or "")
    except (TypeError, ValueError):
        return {}
    return a if isinstance(a, dict) else {}


def _memo(memo: dict, key, load):
    if key not in memo:
        memo[key] = load()
    return memo[key]


# ── Nexus Sign: "Signature Required" ─────────────────────────────────────────

@check("esign", lambda N: N.title.like(f"{bell_settle.SIGN_TITLE}%"))
def _esign(db, row, memo):
    import models
    req = _memo(memo, ("req", row.ref_id),
                lambda: db.query(models.HrSignRequest).filter(models.HrSignRequest.id == row.ref_id).first())
    if req is None:
        return None if not row.ref_id else False      # the envelope is gone
    if (req.status or "") != "pending":
        return False
    parties = _memo(memo, ("parties", req.id),
                    lambda: db.query(models.HrSignParty).filter(models.HrSignParty.request_id == req.id).all())
    mine = [p for p in parties if (p.email or "").lower() == row.recipient]
    if not mine:
        return None                                   # a stand-in or a renamed address - not ours to judge
    return any((p.status or "") not in bell_settle.PARTY_DONE for p in mine)


# ── Workflow approvals ───────────────────────────────────────────────────────

@check("workflow_approval", lambda N: N.ref_id.like("wf-approval:%"))
def _workflow_approval(db, row, memo):
    import models
    from workflows.approvals import current_approvers
    ap = db.get(models.WorkflowApproval, row.ref_id.split(":", 1)[1])
    if ap is None:
        return False
    if ap.outcome:
        return False
    return row.recipient in {e.lower() for e in current_approvers(ap)}


# ── Reimbursements ───────────────────────────────────────────────────────────

def _reimb_where(N):
    from routers.reimbursements import NOTIFY_TYPE
    return (N.type == NOTIFY_TYPE) & (N.priority == 1)


@check("reimbursement", _reimb_where)
def _reimbursement(db, row, memo):
    import models
    from routers.reimbursements import _is_hr
    r = db.get(models.ExpenseReimbursement, row.ref_id)
    if r is None:
        return False
    me = row.recipient
    if r.status == "submitted":
        return me == (r.approver_email or "").lower()
    if r.status == "approver_approved":
        return _is_hr(db, me, r)
    if r.status == "sent_back":
        return me == (r.employee_email or "").lower()
    return False                                      # approved by HR, paid, rejected, canceled


# ── Knowledge Base: a policy to sign, training to finish ─────────────────────

@check("kb_sign", lambda N: N.type == "kb_sign_required")
def _kb_sign(db, row, memo):
    import models
    import kb_core
    import kb_handbook
    d = db.get(models.KbDocument, row.ref_id)
    if d is None or d.status != "approved":
        return False
    if kb_handbook.is_handbook(d) and not kb_handbook.must_sign(db, row.recipient):
        return False   # moved out of California, or left: its yellow bar has no X to close
    if kb_core.signature_for(db, d, row.recipient):
        return False
    if not kb_core.is_live(d):
        return None    # approved for a later day
    return bool(kb_core.signoff_state(db, d, row.recipient)["required"])   # signing turned off, or no longer theirs to sign


_TRAINING_LIVE = ("Overdue", "To Sign", "Not Started", "In Progress", "Expired")


@check("kb_training", lambda N: N.type == "kb_training_reminder")
def _kb_training(db, row, memo):
    import kb_daily
    items = _memo(memo, ("learner", row.recipient), lambda: kb_daily.learner_items(db, row.recipient))
    return any(i.get("status") in _TRAINING_LIVE for i in items)


# ── Time Sheet review notices ────────────────────────────────────────────────
# The titles timesheet_review rings for a card (its _notify / _notify_reviewer
# / _tell_manager). Which side a notice is for comes from where it opens: the
# employee's own card (view timeclock) or the reviewer's (view hr, sub hr-time).

TSR_TITLES = ("Time Sheet to Review", "Time Sheet Back for Review", "Time Sheet Signing Recalled",
              "Time Sheet Returned for Changes", "Time Sheet Updated by HR", "Time Sheet Unlocked by HR",
              "Time Sheet Signing Canceled", "Time Sheet Sent Back", "Time Sheet Locked Again",
              "Corrected Time Sheet to Sign", "Corrected Time Sheet Accepted", "Corrected Time Sheet Back With HR")
_EMPLOYEE_OWES = ("with_employee", "approved", "signing")
_REVIEWER_OWES = ("with_manager", "correcting")


@check("timesheet_review", lambda N: (N.priority == 1) & N.title.in_(TSR_TITLES))
def _timesheet_review(db, row, memo):
    import timesheet_review as tr
    from routers.timeclock import _finalized_row
    a = _action(row)
    if a.get("view") == "timeclock":
        who, side = (a.get("email") or "").lower(), _EMPLOYEE_OWES
    elif a.get("view") == "hr" and a.get("sub") == "hr-time":
        who, side = (a.get("timecard") or "").lower(), _REVIEWER_OWES
    else:
        return None
    start = a.get("start") or ""
    if not who or not start:
        return None
    s, e, _pt = tr.period_for(db, who, start)
    if _finalized_row(db, who, s, e):
        return False
    r = tr.active_review(db, who, s)
    if r is None:
        return None
    return (r.status or "") in side


# ── Pick a New Signer (leaver_asks) ──────────────────────────────────────────

@check("new_signer", lambda N: N.ref_id.like(bell_settle.NEW_SIGNER + "%"))
def _new_signer(db, row, memo):
    import models
    req = db.get(models.HrSignRequest, (row.ref_id or "")[len(bell_settle.NEW_SIGNER):])
    if req is None or (req.status or "") != "pending":
        return False
    if "left" not in memo:
        memo["left"] = {(e or "").strip().lower() for (e,) in db.query(models.NexusEmployee.work_email)
                        .filter(models.NexusEmployee.status == "offboarded").all()}
    left = memo["left"]
    waiting = [p for p in db.query(models.HrSignParty).filter(models.HrSignParty.request_id == req.id).all()
               if (p.status or "") not in bell_settle.PARTY_DONE]
    return any((p.email or "").strip().lower() in left for p in waiting)


# ── HR packets (life events) ─────────────────────────────────────────────────

@check("life_event", lambda N: N.requested_by == "nexus-sign")
def _life_event(db, row, memo):
    import models
    ev = db.get(models.HrLifeEvent, row.ref_id)
    if ev is None:
        return None
    if ev.status in bell_settle.LIFE_DEAD:
        return False
    if ev.status == "completed" and (row.title or "").startswith(bell_settle.LIFE_SIGNING_ASKS):
        return False
    return None                                       # anything else is the packet's own business


# ── Each module's own checks ─────────────────────────────────────────────────

def _load_module_checks() -> None:
    """Each module's checks live in bell_checks/<module>.py - one file a
    module, so two modules never edit the same lines. Importing one
    registers its @check here; Python imports each file once."""
    import importlib
    import pkgutil

    import bell_checks
    for m in pkgutil.iter_modules(bell_checks.__path__):
        importlib.import_module(f"bell_checks.{m.name}")


# ── The pass ─────────────────────────────────────────────────────────────────

def reconcile(db) -> dict:
    """One pass over every registered kind. Commits per kind; a kind that
    fails is named in the result and the others still run."""
    _load_module_checks()
    from models import NexusNotification as N
    out = {}
    for c in CHECKS:
        settled, memo = 0, {}
        try:
            rows = (db.query(N).filter(or_(N.actioned == False, N.actioned.is_(None)),   # noqa: E712
                                       c.where(N))
                    .order_by(N.created_at).limit(BATCH).all())
            for row in rows:
                try:
                    owed = c.owed(db, row, memo)
                except Exception as e:   # noqa: BLE001 - one notice never stops the kind
                    print(f"[bell-reconcile] {c.name} {row.id}: {type(e).__name__}: {str(e)[:120]}")
                    owed = None
                if owed is False:
                    bell_settle.close(row)
                    settled += 1
            db.commit()
        except Exception as e:   # noqa: BLE001
            db.rollback()
            out[c.name] = f"failed: {type(e).__name__}"
            continue
        if settled:
            out[c.name] = settled
    return out


def _tick() -> dict:
    if job_switch.off("bell_reconcile"):
        return {}
    db = SessionLocal()
    try:
        return reconcile(db)
    finally:
        db.close()


async def bell_reconcile_loop():
    """Started from main.py's lifespan on the elected leader; the pass is
    synchronous DB work, so it runs in a thread (CLAUDE.md)."""
    await asyncio.sleep(240)
    while True:
        try:
            s = await asyncio.to_thread(_tick)
            if s:
                print(f"[bell-reconcile] {s}")
        except Exception as e:   # noqa: BLE001 - the loop never dies
            print(f"[bell-reconcile] pass failed: {type(e).__name__}: {str(e)[:160]}")
        await asyncio.sleep(CHECK_EVERY_SEC)
