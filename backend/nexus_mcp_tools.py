"""The tools of the Nexus MCP server (routers/nexus_mcp.py). READ ONLY.

Every tool asks its module's own rule for what the caller may see; nothing
here re-derives one. A new tool must do the same, must not write, and must
never reach HR, pay, Passwords, personal financial statements, investor or
accounting data, or a confidential (Ask HR) ticket.
"""
from __future__ import annotations

import html
import re

from fastapi import HTTPException
from sqlalchemy.orm import Session

import auth
import kb_access
import kb_blocks
import models
import ticket_confidential
from routers import kb, my_work, tasks, tickets
from routers.task_util import is_manager, task_assignees, visible_project_ids

TEXT_MAX = 12000
COMMENTS_MAX = 50


def _obj(props: dict | None = None, required: tuple = ()) -> dict:
    return {"type": "object", "properties": props or {}, "required": list(required), "additionalProperties": False}


_ID = {"type": "string", "minLength": 1, "maxLength": 100}
_QUERY = {"type": "string", "minLength": 2, "maxLength": 200, "description": "Words to look for (2 characters or more)."}
_LIMIT = {"type": "integer", "minimum": 1, "maximum": 20, "description": "How many results, 20 at most (default 10)."}


def _tool(name: str, title: str, description: str, schema: dict) -> dict:
    return {"name": name, "title": title, "description": description, "inputSchema": schema,
            "annotations": {"readOnlyHint": True, "destructiveHint": False, "idempotentHint": True, "openWorldHint": False}}


TOOLS = [
    _tool("whoami", "Who Am I", "The Nexus person this connection acts as, and their tier.", _obj()),
    _tool("my_work", "My Work",
          "The caller's own open tasks and tickets, grouped overdue / today / week / later. "
          "Confidential HR tickets are never included.",
          _obj({"tz_offset_min": {"type": "integer", "minimum": -840, "maximum": 840,
                                  "description": "Minutes behind UTC, so 'today' is the caller's day: California 480 "
                                                 "(standard) or 420 (daylight), India -330. Default 0 = UTC."}})),
    _tool("search_tasks", "Search Tasks", "Open tasks and projects whose name or code matches, that the caller may see.",
          _obj({"query": _QUERY, "limit": _LIMIT}, ("query",))),
    _tool("get_task", "Get Task", "One task: its details and latest comments. Takes the id from my_work or search_tasks.",
          _obj({"id": _ID}, ("id",))),
    _tool("search_tickets", "Search Tickets", "Tickets whose subject or code matches, that the caller may see.",
          _obj({"query": _QUERY, "limit": _LIMIT}, ("query",))),
    _tool("get_ticket", "Get Ticket", "One ticket: its details and latest public replies. Takes the id from my_work or search_tickets.",
          _obj({"id": _ID}, ("id",))),
    _tool("search_kb", "Search Knowledge Base", "Published Knowledge Base pages (policies, SOPs, guides) the caller may read.",
          _obj({"query": _QUERY, "limit": _LIMIT}, ("query",))),
    _tool("get_kb_page", "Get Knowledge Base Page",
          "The text of one published page. A long page comes in parts: pass next_offset back as offset.",
          _obj({"id": _ID, "offset": {"type": "integer", "minimum": 0}}, ("id",))),
]
BY_NAME = {t["name"]: t for t in TOOLS}


def check_args(name: str, args: dict) -> str:
    """'' when `args` fit the tool's schema, else what is wrong."""
    schema = BY_NAME[name]["inputSchema"]
    for key in schema["required"]:
        if key not in args:
            return f"{key} is required"
    for key, value in args.items():
        rule = schema["properties"].get(key)
        if rule is None:
            return "Unknown argument"
        if rule["type"] == "string":
            if not isinstance(value, str) or len(value.strip()) < rule["minLength"] or len(value) > rule["maxLength"]:
                return f"{key} must be text of {rule['minLength']} to {rule['maxLength']} characters"
        elif (isinstance(value, bool) or not isinstance(value, int) or value < rule["minimum"]
              or value > rule.get("maximum", 10_000_000)):
            return f"{key} must be a whole number in range"
    return ""


def _plain(value: str, cap: int = 4000) -> str:
    text = re.sub(r"(?i)<br\s*/?>|</(p|div|li|h[1-6]|tr)>", "\n", value or "")
    text = html.unescape(re.sub(r"<[^<>]+>", "", text))
    text = re.sub(r"\n{3,}", "\n\n", text).strip()
    return text if len(text) <= cap else text[:cap] + " ... (cut)"


def _tasks_user(user: dict, db: Session) -> dict:
    """The /tasks router's own doors: a Tasks or Tickets grant, and a Tasks
    Full grant counting as Manager - on a copy, so it stays inside Tasks."""
    u = dict(user)
    auth.require_any_module_grant("tasks", "tickets")(u, db)
    return auth.module_owner_acts_as("tasks", 3)(u, db)


def _comments(rows) -> list:
    return [{"by": c.author_email or "", "at": c.created_at or "", "text": _plain(c.body or "", 1500)}
            for c in rows[-COMMENTS_MAX:]]


def _whoami(args, user, db):
    return {"email": user["email"], "tier": auth.tier_of(user["level"]) or user["role"]}


def _my_work(args, user, db):
    me, tz = user["email"], int(args.get("tz_offset_min") or 0)
    items = []
    try:
        items += my_work._my_open_tasks(db, _tasks_user(user, db), me)
    except HTTPException:
        pass                                  # no Tasks access: their tickets still show
    hidden = ticket_confidential.confidential_ids(db)
    items += [t for t in my_work._my_open_tickets(db, dict(user), me, tz) if t["id"] not in hidden]
    keep = ("kind", "id", "code", "title", "project", "dueOn", "statusLabel", "priority", "slaPaused")
    return my_work.group_items([{k: i[k] for k in keep if k in i} for i in items], my_work.local_today(tz))


def _search_tasks(args, user, db):
    got = tasks.search_everything(q=args["query"], limit=args.get("limit", 10), user=_tasks_user(user, db), db=db)
    return {"tasks": got["tasks"], "projects": got["projects"],
            "totals": {k: got["totals"].get(k, 0) for k in ("tasks", "projects")}}


def _get_task(args, user, db):
    u = _tasks_user(user, db)
    t = tasks._wall_task(db, u, args["id"])
    rows = (db.query(models.TaskComment).filter(models.TaskComment.task_id == t.id)
            .order_by(models.TaskComment.created_at.asc(), models.TaskComment.id.asc()).all())
    project = db.get(models.TaskProject, t.project_id) if t.project_id else None
    if project is not None and not is_manager(u) and project.id not in visible_project_ids(db, u):
        project = None                        # seen through the task, not through its project
    return {"id": t.id, "code": t.code or "", "title": t.title, "description": _plain(t.description or ""),
            "status": t.status or "", "priority": t.priority or "", "completed": bool(t.completed),
            "startOn": t.start_on or "", "dueOn": t.due_on or "", "project": project.name if project else "",
            "assignees": sorted(task_assignees(t)), "comments": _comments(rows), "commentCount": len(rows)}


def _search_tickets(args, user, db):
    return tickets.search_tickets(q=args["query"], limit=args.get("limit", 10), header=False, user=dict(user), db=db)


def _get_ticket(args, user, db):
    # Not opted in to confidential tickets: an Ask HR ticket is a plain 404
    # here for everyone, its requester and HR included.
    t = tickets._conversation_ticket_or_404(db, args["id"])
    if ticket_confidential.is_confidential(t):
        raise HTTPException(404, "Ticket not found")
    try:
        tickets._require_ticket_participant(db, dict(user), t)
    except HTTPException:
        raise HTTPException(404, "Ticket not found")
    # Public replies only, whoever asks: internal notes stay in Nexus.
    rows = [c for c in db.query(models.TaskComment).filter(models.TaskComment.task_id == t.id)
            .order_by(models.TaskComment.created_at).all() if not getattr(c, "internal", False)]
    return {"id": t.id, "code": t.code or "", "subject": t.subject, "description": _plain(t.description or ""),
            "type": t.type or "", "status": t.status or "", "priority": t.priority or "",
            "requester": t.requester_email or "", "assignee": t.assignee_email or "",
            "dueOn": (t.sla_due_at or t.sla_due_on or "")[:10],
            "comments": _comments(rows), "commentCount": len(rows)}


def _search_kb(args, user, db):
    # log=False: an assistant's guesses are not people's failed searches (Health).
    got = kb.search(q=args["query"], type="", collection="", department="", limit=args.get("limit", 10),
                    log=False, user=dict(user), db=db)
    keep = ("id", "code", "title", "summary", "type_label", "collection", "version", "verified_at", "snippet")
    return {"results": [{k: r[k] for k in keep if k in r} for r in got["results"]],
            "did_you_mean": got["did_you_mean"], "total": got["total"]}


def _get_kb_page(args, user, db):
    d = kb_access.get_page(db, args["id"], dict(user))
    if d.status != "approved":
        raise HTTPException(404, "Page not found")
    # Not kb.get_page: that counts as the person having read the page.
    text = d.content_text or kb_blocks.plain_text(kb_blocks.loads(d.blocks)) or ""
    start = int(args.get("offset") or 0)
    end = start + TEXT_MAX
    return {"id": d.id, "code": d.doc_code or "", "title": d.title, "version": d.version or "",
            "text": text[start:end], "next_offset": end if end < len(text) else None}


_RUN = {"whoami": _whoami, "my_work": _my_work, "search_tasks": _search_tasks, "get_task": _get_task,
        "search_tickets": _search_tickets, "get_ticket": _get_ticket, "search_kb": _search_kb, "get_kb_page": _get_kb_page}


def call(name: str, args: dict, user: dict, db: Session):
    return _RUN[name](args, user, db)
