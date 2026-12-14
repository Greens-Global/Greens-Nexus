"""When a workflow's own asks are settled (Neil, 12/10/2026, bell_settle.py;
plan https://claude.ai/artifact/9jMyb2Anwm4GsbekLNvpjt).

Two notices ask the owner of a workflow to act, each ONE rollup per workflow
rewritten in place (engine._bell):

  * "Workflow Needs Attention: <name>" (`wf-attention:<workflow id>`, the
    owner and the Global Admins) - the system paused it. Owed while the
    workflow is still `needs_attention`; Switch On (resume), Pause, Archive
    or Delete settle it.
  * "Workflow Failed: <name>" (`wf-failed:<workflow id>`, the owner) - its
    action names the failed run (`run:<id>`). Owed while that run is still
    the last word for its record: a Replay of it, a later run that succeeded
    for the same record, the workflow paused, archived or deleted settle it.

ONE rule each (`failed_owed`, `attention_owed`), read by the choke points
(`settle_moved_on`: store.set_status, engine.replay, a succeeded run) and by
the half-hourly check (bell_checks/workflow_runs.py), so the bell never
disagrees with the run. Settled = bell_settle.close, never deleted.
Workflow APPROVALS are workflows/approvals.py's own.
"""
from __future__ import annotations

import json

import models

FAILED_REF = "wf-failed:"
ATTENTION_REF = "wf-attention:"
FAILED_TITLE = "Workflow Failed:"
ATTENTION_TITLE = "Workflow Needs Attention:"
_LIVE = ("active", "needs_attention")


def _run_id(row) -> str:
    try:
        a = json.loads(row.action or "")
    except (TypeError, ValueError):
        return ""
    sub = str((a or {}).get("sub") or "") if isinstance(a, dict) else ""
    return sub[len("run:"):] if sub.startswith("run:") else ""


def failed_owed(db, row):
    """True (still owed), False (settle it) or None (cannot tell)."""
    wf = db.get(models.Workflow, (row.ref_id or "")[len(FAILED_REF):])
    if wf is None:
        return False                      # deleted
    if (wf.status or "") not in _LIVE:
        return False                      # turned off or archived - the owner's move was made
    if (row.recipient or "") != (wf.owner_email or "").lower():
        return None                       # not the owner now - not ours to judge
    rid = _run_id(row)
    run = db.get(models.WorkflowRun, rid) if rid else None
    if run is None or run.workflow_id != wf.id:
        return None
    if (run.status or "") != "failed":
        return False
    R = models.WorkflowRun
    if db.query(R.id).filter(R.replay_of == run.id).first() is not None:
        return False                      # replayed
    later = (db.query(R.id)
             .filter(R.workflow_id == wf.id, R.status == "succeeded", R.started_at > (run.started_at or ""),
                     R.entity == (run.entity or ""), R.subject_id == (run.subject_id or ""))
             .first())
    return later is None


def attention_owed(db, row):
    wf = db.get(models.Workflow, (row.ref_id or "")[len(ATTENTION_REF):])
    if wf is None:
        return False                      # deleted
    return (wf.status or "") == "needs_attention"


def _open(db, refs):
    N = models.NexusNotification
    from sqlalchemy import or_
    return (db.query(N).filter(N.ref_id.in_(list(refs)), or_(N.actioned == False, N.actioned.is_(None)))   # noqa: E712
            .all())


def settle_moved_on(db, wf_id: str) -> int:
    """Settle this workflow's Failed / Needs Attention notices its rule now
    says nobody owes. Does not commit; never raises."""
    if not wf_id:
        return 0
    import bell_settle
    n = 0
    try:
        for row in _open(db, (FAILED_REF + wf_id, ATTENTION_REF + wf_id)):
            title = row.title or ""
            if title.startswith(FAILED_TITLE):
                owed = failed_owed(db, row)
            elif title.startswith(ATTENTION_TITLE):
                owed = attention_owed(db, row)
            else:
                continue
            if owed is False:
                bell_settle.close(row)
                n += 1
    except Exception as e:   # noqa: BLE001 - a notice never costs the save it rides on
        print(f"[workflows] settle {wf_id}: {type(e).__name__}: {str(e)[:160]}")
    return n


def settle_all(db, wf_id: str) -> int:
    """The workflow is gone (Delete): its Failed / Needs Attention notices
    are settled. Does not commit; never raises."""
    import bell_settle
    return (bell_settle.settle(db, ref_id=FAILED_REF + wf_id, title_prefixes=(FAILED_TITLE,))
            + bell_settle.settle(db, ref_id=ATTENTION_REF + wf_id, title_prefixes=(ATTENTION_TITLE,)))
