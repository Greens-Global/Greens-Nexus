"""Announcements pack (12/05/2026, the integration pass): one action.

Post An Announcement - the Dashboard's own "+ New" (routers/announcements.py
`create_announcement`) as the workflow's owner, with that route's gate: only
an Administrator posts. The post goes to the whole company or one department,
inside the owner's company wall, exactly as one written by hand; its bells,
push and reads are the announcement's own. Nothing here writes an
announcement row itself.

A retried step never posts twice: the announcement it made is kept on the
step's output and returned as it is.
"""
from __future__ import annotations

import models
from workflows.catalog import P, action

MODULE = "core"
AUDIENCES = [("company", "Everyone"), ("department", "One Department")]


def _render(ctx, text) -> str:
    from workflows.context import render
    return render(str(text or ""), ctx)[0].strip()


def _department(ctx, params) -> str:
    """The department's NAME - what an announcement is addressed by."""
    v = params.get("department")
    if isinstance(v, dict):
        v = v.get("id") or v.get("value")
    v = str(v or "").strip()
    if not v:
        return ""
    row = ctx.db.query(models.HrDepartment).filter(models.HrDepartment.id == v).first()
    return (row.name if row else v) or ""


def _bits(ctx, params) -> dict:
    audience = str(params.get("audience") or "company").strip().lower()
    return {"title": _render(ctx, params.get("title")), "body": _render(ctx, params.get("body")),
            "audience": audience if audience in ("company", "department") else "company",
            "department": _department(ctx, params), "requires_ack": bool(params.get("requires_ack"))}


def _allowed(ctx, params) -> str:
    user = ctx.run_as
    if not user:
        return "Posting an announcement needs a person's identity"
    if int(user.get("level", 0) or 0) < 4:
        return "Only an Administrator posts an announcement - the owner is not one"
    b = _bits(ctx, params)
    if b["audience"] == "department" and not b["department"]:
        return "Pick the department the announcement is for"
    return ""


def _to(b: dict) -> str:
    return f"the {b['department']} department" if b["audience"] == "department" else "everyone"


def _plan(ctx, params) -> str:
    b = _bits(ctx, params)
    ack = ", asking each person to acknowledge it" if b["requires_ack"] else ""
    return f'Would post the announcement "{b["title"] or "(no title)"}" to {_to(b)}{ack}'


def _run(ctx, params) -> dict:
    from fastapi import HTTPException
    from routers import announcements as ann
    reason = _allowed(ctx, params)
    if reason:
        raise PermissionError(reason)
    b = _bits(ctx, params)
    done = ctx.step_output.get("announcement_id")
    if done:
        return {"line": f'Posted the announcement "{b["title"]}" to {_to(b)}', "sent": [],
                "affected": [{"entity": "announcement", "id": done, "label": b["title"]}]}
    body = {"title": b["title"], "body": b["body"], "audience": b["audience"], "requires_ack": b["requires_ack"]}
    if b["audience"] == "department":
        body["department"] = b["department"]
    try:
        made = ann.create_announcement(body, user=ctx.run_as, db=ctx.db)
    except HTTPException as e:
        ctx.db.rollback()
        raise RuntimeError(f"Could not post the announcement: {getattr(e, 'detail', e)}") from None
    ctx.step_output["announcement_id"] = made["id"]
    return {"line": f'Posted the announcement "{b["title"]}" to {_to(b)}', "sent": [],
            "announcement_id": made["id"],
            "affected": [{"entity": "announcement", "id": made["id"], "label": b["title"]}]}


action("announcement.post", label="Post An Announcement", module=MODULE,
       params=[P("title", "Title", "template", max=200),
               P("body", "Message", "template", max=5000),
               P("audience", "Audience", "select", required=False, options=AUDIENCES, default="company"),
               P("department", "Department", "select", required=False, options="departments",
                 hint="Only when the audience is One Department"),
               P("requires_ack", "Ask Each Person To Acknowledge It", "bool", required=False)],
       plan=_plan, run=_run, allowed=_allowed)
