"""Workflows' bell_reconcile checks: "Workflow Failed" and "Workflow Needs
Attention" (each asks the workflow's owner; Needs Attention also the Global
Admins). The rule is workflows/bells.py's - the same one its choke points
settle by - so a path no choke point saw (a bulk update, a status written
straight to the row) is settled here. Workflow approvals are
bell_reconcile's own `workflow_approval` check.
"""
from __future__ import annotations

from bell_reconcile import check


def _failed_where(N):
    from workflows.bells import FAILED_REF, FAILED_TITLE
    return N.ref_id.like(f"{FAILED_REF}%") & N.title.like(f"{FAILED_TITLE}%")


def _attention_where(N):
    from workflows.bells import ATTENTION_REF, ATTENTION_TITLE
    return N.ref_id.like(f"{ATTENTION_REF}%") & N.title.like(f"{ATTENTION_TITLE}%")


@check("workflow_failed", _failed_where)
def _workflow_failed(db, row, memo):
    from workflows.bells import failed_owed
    return failed_owed(db, row)


@check("workflow_attention", _attention_where)
def _workflow_attention(db, row, memo):
    from workflows.bells import attention_owed
    return attention_owed(db, row)
