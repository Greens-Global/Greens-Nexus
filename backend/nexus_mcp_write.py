"""The WRITE tools of the Nexus MCP server (12/07/2026, docs/Nexus-MCP.md).

routers/nexus_mcp.py serves them only when ALL of these hold:
  * `NEXUS_MCP_WRITE=true` on the server, and the person is listed in
    `NEXUS_MCP_WRITE_USERS` (comma separated, or `everyone`) - its own list,
    apart from the read list;
  * the token was made with "Can Make Changes" ticked (`can_write`); every
    token made before this stays read only.

Three levels, one rule each:
  1. The caller's own things, nobody else is told: run at once.
  2. Reaches other people (an assigned task, a ticket, who is on it, a reply): the first
     call only PREVIEWS - what it would do, in words - and hands back a
     `confirm` code. Nothing is written until the same tool is called again
     with the same arguments and that code. The code is signed (HMAC with the
     server key), names the person, the tool and a hash of the arguments, dies
     in 30 minutes (Neil, 12/25/2026; it was 10, and people answered a preview
     later than that), and is used once: its claim is a row in
     `nexus_idempotency_keys` (the outbox's table, unique per person and key).
  3. Many tasks at once: the same confirm, and the preview IS the import
     engine's dry run (`task_import.run_import`) - never a loop of creates.
     50 rows a call at most.

Every write goes through the module's own route function, as the caller, so
its permission check, company wall, bells and emails are the ones the screen
uses. Never: deleting, approvals other than time off, Time Sheets, signing,
pay, HR, Passwords, Ask HR tickets, internal ticket notes, settings,
Workflows, Act As.
Marketing's review replies (nexus_mcp_marketing.py) are level 2 too.

The schedule and time off (Neil, 12/24/2026; nexus_mcp_schedule.py,
nexus_mcp_approvals.py) sit behind the same three gates and add their own
harness (nexus_mcp_areas.py): a schedule change is a DRAFT nobody is told
about (level 1, its own daily limit), and what reaches people - sharing the
schedule, a day note, a reminder, a time off decision - is level 2, with a
print of what the preview showed in the code. Their limits are counted apart
from this file's daily cap.

A daily cap per person (`NEXUS_MCP_WRITE_DAILY`, default 100 records, UTC
day) is counted from the AuditLog rows each write leaves
(`nexus_mcp_did_<tool>`: the record id and how to undo it, never the
words). `undo_last` takes back the caller's latest undoable write for 15
minutes: tasks go to the Trash (restorable), a comment is removed, fields go
back. A ticket, a change of who is on it or a ticket reply has been told to
people, so it has no undo.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import html
import json
import os
import re
import time
import uuid
from datetime import datetime, timedelta, timezone

from fastapi import BackgroundTasks, HTTPException
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

import models
import mcp_pictures as P
import nexus_mcp_approvals as A
import nexus_mcp_areas as H
import nexus_mcp_args as A_
import nexus_mcp_marketing as M
import nexus_mcp_partners as RP
import nexus_mcp_requests as RQ
import nexus_mcp_schedule as S
import nexus_mcp_time as TM
import nexus_mcp_timeoff as TO
import secret_box
import ticket_confidential

CONFIRM_MIN = 30               # Neil, 12/25/2026 ("Yes 30 min"): people answer a preview later than 10
UNDO_MIN = 15
IMPORT_MAX = 50
DAILY_DEFAULT = 100
TEXT_MAX = 5000
MARK = "(via AI assistant)"
DID = "nexus_mcp_did_"
UNDONE = "nexus_mcp_undone"


def enabled_for(email: str) -> bool:
    if (os.getenv("NEXUS_MCP_WRITE") or "").strip().lower() != "true":
        return False
    listed = {e.strip().lower() for e in (os.getenv("NEXUS_MCP_WRITE_USERS") or "").split(",") if e.strip()}
    return "everyone" in listed or (email or "").lower() in listed


def daily_cap() -> int:
    try:
        return max(1, int(os.getenv("NEXUS_MCP_WRITE_DAILY") or DAILY_DEFAULT))
    except ValueError:
        return DAILY_DEFAULT


# ── the tool list ────────────────────────────────────────────────────────────
_ID = {"type": "string", "minLength": 1, "maxLength": 100}
_TASK = {**_ID, "description": "The task's id, or the code people say (TASK-147)."}
_TICKET = {**_ID, "description": "The ticket's id, or its number (000081, or just 81)."}
_DATE = {"type": "string", "pattern": r"^\d{4}-\d{2}-\d{2}$", "description": "YYYY-MM-DD."}
_PRIORITY = {"type": "string", "enum": ["urgent", "high", "medium", "low"]}
_TEXT = {"type": "string", "minLength": 1, "maxLength": TEXT_MAX}
_TITLE = {"type": "string", "minLength": 1, "maxLength": 300}
_EMAILS = {"type": "array", "maxItems": 10, "items": {"type": "string", "minLength": 3, "maxLength": 200},
           "description": "Nexus people, by work email or full name (find_people looks them up)."}
_PERSON = {"type": "string", "minLength": 3, "maxLength": 200,
           "description": "One Nexus person, by work email or full name (find_people looks them up)."}
_PROJECT = {"type": "string", "minLength": 1, "maxLength": 200, "description": "The project: its id or its name."}
_CONFIRM = {"type": "string", "minLength": 10, "maxLength": 4000,
            "description": "The code the preview gave, sent with the same other arguments once the person has agreed. "
                           "Leave out for the preview."}
_PARENT = {**_TASK, "description": "Make it a subtask of this task: its id, or the code people say (TASK-147)."}
_START = {"type": "string", "pattern": r"^\d{4}-\d{2}-\d{2}$", "description": "The start date, YYYY-MM-DD."}
_PICTURES = {"type": "array", "maxItems": P.MAX_PICTURES, "items": {
    "type": "string", "maxLength": 80, "pattern": P.ID_PATTERN, "description": "an id add_picture gave"},
    "description": "Pictures to attach: ids from add_picture."}
_TZ = {"type": "integer", "minimum": -840, "maximum": 840,
       "description": "Minutes behind UTC, so 'today' is the caller's day (California 480 or 420, India -330)."}


def _obj(props: dict, required: tuple = ()) -> dict:
    return {"type": "object", "properties": props, "required": list(required), "additionalProperties": False}


def _tool(name, title, level, description, schema, destructive=False):
    return {"name": name, "title": title, "description": description, "inputSchema": schema, "level": level,
            "annotations": {"readOnlyHint": False, "destructiveHint": destructive, "idempotentHint": False,
                            "openWorldHint": False}}


_PX = {"type": "integer", "minimum": 0, "maximum": 20000}
_CONFIRM_NOTE = " Without `confirm` it only previews: show the preview, and send its code only after a yes."
_ROW = {"type": "object", "additionalProperties": False, "properties": {
    "title": _TITLE, "description": {"type": "string", "maxLength": TEXT_MAX},
    "assignees": {"type": "string", "maxLength": 500, "description": "Emails or names, separated by commas."},
    "due": {"type": "string", "maxLength": 20, "description": "MM/DD/YYYY."},
    "priority": {"type": "string", "maxLength": 20}, "section": {"type": "string", "maxLength": 120}},
    "required": ["title"]}

TOOLS = [
    # Level 1 - the caller's own things.
    _tool("create_my_task", "Create My Task", 1,
          "A task for the caller only; nobody else is told. With `parent`, a subtask of one of their own tasks.",
          _obj({"title": _TITLE, "description": {"type": "string", "maxLength": TEXT_MAX}, "due_on": _DATE,
                "start_on": _START, "priority": _PRIORITY, "project_id": _PROJECT, "parent": _PARENT}, ("title",))),
    _tool("complete_task", "Complete Task", 1, "Mark one of the caller's own tasks (assigned to or made by them) done.",
          _obj({"id": _TASK}, ("id",))),
    _tool("reopen_task", "Reopen Task", 1, "Reopen one of the caller's own completed tasks.", _obj({"id": _TASK}, ("id",))),
    _tool("add_task_comment", "Add Task Comment", 1,
          "Comment on a task the caller can comment on. The task's people see it, marked as written with an AI "
          "assistant.",
          _obj({"task_id": _TASK, "text": _TEXT, "pictures": _PICTURES}, ("task_id", "text"))),
    _tool("add_to_my_day", "Add to My Day", 1, "Put a task the caller can see on their My Day list.",
          _obj({"task_id": _TASK, "day": _DATE, "tz_offset_min": _TZ}, ("task_id",))),
    _tool("create_note", "Create Note", 1, "A private note (only the caller can see it).",
          _obj({"title": _TITLE, "text": {"type": "string", "maxLength": 50000}}, ("title",))),
    _tool("add_to_note", "Add to a Note", 1,
          "Add words to the end of one of the caller's OWN notes (find_notes gives its id). undo_last does not take "
          "it back; Version History in Nexus does.",
          _obj({"id": _ID, "text": {"type": "string", "minLength": 1, "maxLength": 20000}}, ("id", "text"))),
    _tool("add_checklist_items", "Add Checklist Lines", 1,
          "Add lines to the checklist of one of the caller's own tasks. Nobody is told.",
          _obj({"task_id": _TASK, "items": {"type": "array", "minItems": 1, "maxItems": 50,
                                            "items": {"type": "string", "minLength": 1, "maxLength": 300}}},
               ("task_id", "items"))),
    _tool("tick_checklist_item", "Tick a Checklist Line", 1,
          "Tick or untick one checklist line on one of the caller's own tasks. get_task lists the lines.",
          _obj({"task_id": _TASK, "item": {"type": "string", "minLength": 1, "maxLength": 300,
                                           "description": "The line's id, or its words."},
                "done": {"type": "boolean", "description": "Default true. false unticks it."}}, ("task_id", "item"))),
    _tool("remove_from_my_day", "Take off My Day", 1,
          "Take a task off the caller's My Day for today. The task itself is not touched.",
          _obj({"task_id": _TASK}, ("task_id",))),
    # Level 2 - reaches other people: preview, then confirm.
    _tool("create_task", "Create Task", 2,
          "A task assigned to other Nexus people (each gets a bell and an email). With `parent`, a subtask of that "
          "task." + _CONFIRM_NOTE,
          _obj({"title": _TITLE, "description": {"type": "string", "maxLength": TEXT_MAX}, "assignee_emails": _EMAILS,
                "collaborators": _EMAILS, "due_on": _DATE, "start_on": _START, "priority": _PRIORITY, "project_id": _PROJECT,
                "parent": _PARENT, "confirm": _CONFIRM},
               ("title", "assignee_emails"))),
    _tool("update_task", "Update Task", 2,
          "Change a task the caller may edit (get_task says youMay.edit): any field given replaces what is there. "
          "project moves it with its subtasks, section files it in its project, assignee_emails replaces the "
          "assignees, add_collaborators and remove_collaborators change only the people they name." + _CONFIRM_NOTE,
          _obj({"id": _TASK, "title": _TITLE, "description": {"type": "string", "maxLength": TEXT_MAX},
                "start_on": {"type": "string", "pattern": r"^(\d{4}-\d{2}-\d{2})?$",
                             "description": "YYYY-MM-DD, or empty to clear."},
                "due_on": {"type": "string", "pattern": r"^(\d{4}-\d{2}-\d{2})?$",
                           "description": "YYYY-MM-DD, or empty to clear."},
                "priority": _PRIORITY, "status": {"type": "string", "enum": ["not_started", "in_progress", "completed"]},
                "assignee_emails": _EMAILS, "add_collaborators": _EMAILS, "remove_collaborators": _EMAILS,
                "project": {"type": "string", "minLength": 1, "maxLength": 200,
                            "description": "Move the task to this project: its id or its name."},
                "section": {"type": "string", "maxLength": 120,
                            "description": "Put the task in this section of its project, by name. Empty takes it out of its section."},
                "confirm": _CONFIRM}, ("id",))),
    _tool("file_ticket", "File a Ticket", 2,
          "Raise a ticket as the caller (never an Ask HR ticket). team, topic and property put it in the right "
          "queue (ticket_options lists them). A ticket has ONE assignee, named by the service desk only; the others "
          "who should handle it are collaborators. It cannot be undone from here." + _CONFIRM_NOTE,
          _obj({"subject": _TITLE, "description": _TEXT, "priority": _PRIORITY, "assignee": _PERSON,
                "collaborators": _EMAILS,
                "type": {"type": "string", "minLength": 1, "maxLength": 40, "description": "The kind of ticket, from ticket_options."},
                "team": {"type": "string", "minLength": 1, "maxLength": 120,
                         "description": "The team that handles it, by name, from ticket_options (\"IT Support\")."},
                "topic": {"type": "string", "minLength": 1, "maxLength": 120,
                          "description": "What it is about: one of that team's topics, from ticket_options."},
                "property": {"type": "string", "minLength": 1, "maxLength": 200,
                             "description": "The property it is about: its id or name, from ticket_options."},
                "unit": {"type": "string", "minLength": 1, "maxLength": 60, "description": "The unit at that property, or Common Area."},
                "pictures": _PICTURES, "confirm": _CONFIRM}, ("subject", "description"))),
    _tool("update_ticket", "Update a Ticket", 2,
          "Change a filed ticket where the caller may in Nexus: its one assignee (\"\" takes it off), collaborators, "
          "priority, status. Resolving one still being worked needs `resolution`. Whoever raised it may resolve "
          "their own, confirm a resolution (closed, with a rating) or reopen it. Never an Ask HR ticket. People are "
          "told, so undo_last does not take it back." + _CONFIRM_NOTE,
          _obj({"id": _TICKET, "assignee": {**_PERSON, "minLength": 0,
                                        "description": _PERSON["description"] + " Empty takes the assignee off."},
                "add_collaborators": _EMAILS, "remove_collaborators": _EMAILS, "priority": _PRIORITY,
                "status": {"type": "string", "minLength": 1, "maxLength": 40,
                           "description": "open, in_progress, waiting_for_user, resolved, closed, reopened and the "
                                          "desk's other statuses."},
                "resolution": {"type": "string", "minLength": 1, "maxLength": 2000,
                               "description": "What was done to fix it. The person's own words: ask them for it."},
                "rating": {"type": "integer", "minimum": 1, "maximum": 5,
                           "description": "The requester's stars for how it was handled, when confirming a resolution."},
                "confirm": _CONFIRM}, ("id",))),
    _tool("reply_to_ticket", "Reply to Ticket", 2,
          "A public reply on a ticket the caller is part of; the requester gets it by email and it cannot be "
          "unsent. Never an internal note, never an Ask HR ticket." + _CONFIRM_NOTE,
          _obj({"ticket_id": _TICKET, "text": _TEXT, "pictures": _PICTURES, "confirm": _CONFIRM}, ("ticket_id", "text"))),
    # Level 3 - many at once, through the import engine.
    _tool("import_tasks", "Add Several Tasks", 3,
          f"Up to {IMPORT_MAX} tasks at once through Nexus's import (one bell and one email per person, not per "
          "task). The preview is the import's dry run: rows with an error are listed and skipped." + _CONFIRM_NOTE,
          _obj({"rows": {"type": "array", "minItems": 1, "maxItems": IMPORT_MAX, "items": _ROW},
                "project_id": _PROJECT, "notify_assignees": {"type": "boolean", "description": "Default true."},
                "confirm": _CONFIRM}, ("rows",))),
    # Teams (12/15/2026): post as the caller where they already can, e.g. a release note to a team channel.
    _tool("teams_places", "My Teams Channels and Chats", 1,
          "The Teams channels ('Team > Channel') and chats the caller can post in, read live. Use it before "
          "post_to_teams to find where a group talks; prefer a channel over a chat when both fit, and say which one "
          "it is. Posts nothing.",
          _obj({"filter": {"type": "string", "maxLength": 100,
                                             "description": "Only places whose name contains these words."}})),
    _tool("add_picture", "Add a Picture for Teams", 1,
          "Get a picture ready for post_to_teams, a task comment, a ticket or a ticket reply. Save the screenshot "
          "as a file (PNG, JPEG, WebP, GIF) and look at it first; the answer has a one-time address and the command "
          "that sends it, then name its id in `pictures`. Tells nobody by itself.",
          _obj({"name": {"type": "string", "minLength": 1, "maxLength": 80,
                         "description": "What it shows, e.g. 'AMA push before and after'."}}, ("name",))),
    _tool("mark_up_picture", "Mark Up a Picture", 1,
          "Draw on a picture add_picture took in: box, circle, arrow or line (x,y to x2,y2), highlight, number, "
          "text, and hide (a solid block over anything private); crop keeps one part. Coordinates are its pixels "
          "from the top left. Gives a NEW picture id and shows it: look at it, and draw again from the first "
          "picture if a mark is off.",
          _obj({"picture": {"type": "string", "maxLength": 80, "pattern": P.ID_PATTERN,
                            "description": "an id add_picture gave"},
                "marks": {"type": "array", "maxItems": P.MAX_MARKS, "items": _obj({
                    "type": {"type": "string", "enum": list(P.SHAPES)}, "x": _PX, "y": _PX, "x2": _PX, "y2": _PX,
                    "text": {"type": "string", "maxLength": 200, "description": "For number and text."},
                    "color": {"type": "string", "enum": list(P.COLORS), "description": "Default red."}},
                    ("type", "x", "y"))},
                "crop": _obj({"x": _PX, "y": _PX, "x2": _PX, "y2": _PX}, ("x", "y", "x2", "y2"))},
               ("picture", "marks"))),
    _tool("post_to_teams", "Post to Teams", 2,
          "Post as the caller into one of their Teams channels or chats; everyone there sees it and it cannot be "
          "unsent from here. Plain text: a blank line starts a paragraph, '- ' a list line, **bold** is bold. A "
          "paragraph that is only [picture 1] is where the first of `pictures` goes; others stand at the end." + _CONFIRM_NOTE,
          _obj({"to": {"type": "string", "minLength": 2, "maxLength": 400, "description": "An id or the exact name from teams_places."}, "text": {
              "type": "string", "minLength": 1, "maxLength": 8000},
                "pictures": {"type": "array", "maxItems": P.MAX_PICTURES, "items": {
                    "type": "string", "maxLength": 80, "pattern": P.ID_PATTERN,
                    "description": "an id add_picture gave"}}, "confirm": _CONFIRM}, ("to", "text"))),
    # Marketing (Neil, 12/22/2026): public Google replies, by Marketing's own access rules.
    *M.WRITE_TOOLS,
    # The Shift Planner and time off (Neil, 12/24/2026), by the planner's and the approver's own rules.
    *S.WRITE_TOOLS, *A.WRITE_TOOLS, *TO.WRITE_TOOLS, *TM.WRITE_TOOLS, *RQ.WRITE_TOOLS, *RP.WRITE_TOOLS,
    _tool("undo_last", "Undo Last Change", 1,
          f"Take back the caller's latest change made through this connection, within {UNDO_MIN} minutes. "
          "Tasks go to the Trash; fields go back; a comment is removed; a Google review reply comes off Google; a "
          "draft schedule change or a day note goes back. Tickets, who is on them, ticket replies, a shared schedule "
          "and a time off decision cannot be undone.",
          _obj({}), destructive=True),
]
BY_NAME = {t["name"]: t for t in TOOLS}


def public_tools() -> list:
    """What tools/list shows: the MCP shape, without our `level`."""
    return [{k: v for k, v in t.items() if k != "level"} for t in TOOLS]


# ── arguments ────────────────────────────────────────────────────────────────
def _bad_value(key: str, rule: dict, value) -> str:
    kind = rule.get("type")
    if kind == "string":
        if not isinstance(value, str) or len(value) > rule.get("maxLength", TEXT_MAX):
            return f"{key} must be text of at most {rule.get('maxLength', TEXT_MAX)} characters"
        if len(value.strip()) < rule.get("minLength", 0):
            return f"{key} must not be empty"
        if "enum" in rule and value not in rule["enum"]:
            return f"{key} must be one of: {', '.join(rule['enum'])}"
        if "pattern" in rule and not re.match(rule["pattern"], value):
            return A_.bad_form(key, rule)
    elif kind == "integer":
        if isinstance(value, bool) or not isinstance(value, int) or not rule["minimum"] <= value <= rule["maximum"]:
            return f"{key} must be a whole number from {rule['minimum']} to {rule['maximum']}"
    elif kind == "boolean":
        if not isinstance(value, bool):
            return f"{key} must be true or false"
    elif kind == "array":
        if not isinstance(value, list) or len(value) > rule["maxItems"] or len(value) < rule.get("minItems", 0):
            return f"{key} must be a list of {rule.get('minItems', 0)} to {rule['maxItems']} items"
        for item in value:
            bad = _bad_value(key, rule["items"], item)
            if bad:
                return bad
    elif kind == "object":
        if not isinstance(value, dict):
            return f"each {key} item must be an object"
        return _bad_args(rule, value, key + " item")
    return ""


def _bad_args(schema: dict, args: dict, where: str = "") -> str:
    for key in schema["required"]:
        if key not in args:
            return f"{key} is required" + (f" in each {where}" if where else "")
    for key, value in args.items():
        rule = schema["properties"].get(key)
        if rule is None:
            return A_.unknown(key, schema)
        bad = _bad_value(key, rule, value)
        if bad:
            return bad
    return ""


def check_args(name: str, args: dict) -> str:
    return _bad_args(BY_NAME[name]["inputSchema"], args)


# ── the confirm code ─────────────────────────────────────────────────────────
def _key() -> bytes:
    return hmac.new(secret_box.signing_secret("nexus-mcp-local-only"), b"nexus-mcp-confirm", hashlib.sha256).digest()


def _b64(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode().rstrip("=")


def _unb64(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def args_hash(name: str, args: dict) -> str:
    body = json.dumps({k: v for k, v in args.items() if k != "confirm"}, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(f"{name}\n{body}".encode()).hexdigest()


def make_code(email: str, name: str, args: dict, now: float | None = None, state: str = "") -> str:
    """`state` = a print of what the preview showed, for a tool that must stop
    when that changed meanwhile (a Google review)."""
    claims = {"s": state, "e": email.lower(), "t": name, "h": args_hash(name, args),
              "x": int((now or time.time()) + CONFIRM_MIN * 60), "n": uuid.uuid4().hex}
    body = _b64(json.dumps(claims, separators=(",", ":")).encode())
    return body + "." + _b64(hmac.new(_key(), body.encode(), hashlib.sha256).digest())


MADE = "mcp_made"


class Stale(HTTPException):
    """A real code of this person's for this tool that no longer fits: it ran
    out, or the details changed since its preview. Nothing is written; call()
    answers with the new preview in the same breath, to be shown again."""


def read_code(code: str, email: str, name: str, args: dict, now: float | None = None) -> dict:
    """The claims of a good code, else HTTPException(409) saying why."""
    try:
        body, sig = code.split(".", 1)
        good = hmac.compare_digest(_unb64(sig), hmac.new(_key(), body.encode(), hashlib.sha256).digest())
        claims = json.loads(_unb64(body)) if good else None
    except (ValueError, TypeError):
        claims = None
    if not isinstance(claims, dict):
        raise HTTPException(409, "That confirm code is not valid. Ask for a new preview.")
    if claims.get("e") != email.lower() or claims.get("t") != name:
        raise HTTPException(409, "That confirm code is for another person or another tool. Ask for a new preview.")
    if claims.get("h") != args_hash(name, args):
        raise Stale(409, "The details changed since the preview, so nothing was done.")
    if int(claims.get("x") or 0) < (now or time.time()):
        raise Stale(409, f"That confirm code ran out ({CONFIRM_MIN} minutes), so nothing was done.")
    return claims


def _claim(db: Session, email: str, name: str, claims: dict):
    """Use the code once: a row the unique (person, key) index lets in only once."""
    row = models.NexusIdempotencyKey(
        id=str(uuid.uuid4()), idem_key="mcp-confirm:" + claims["n"], user_email=email.lower(),
        route="MCP " + name, request_hash=claims["h"], response_status=200, response_json="",
        created_at=datetime.now(timezone.utc).isoformat())
    db.add(row)
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        raise HTTPException(409, "That confirm code was already used - the change was made once. "
                                 "Check Nexus before asking again.")
    return row.id


def _release(db: Session, claim_id: str) -> None:
    """The write was refused: the person may fix it and confirm again."""
    db.rollback()
    db.query(models.NexusIdempotencyKey).filter(models.NexusIdempotencyKey.id == claim_id).delete()
    db.commit()


def _settle(db: Session, claim_id: str, answer: dict) -> None:
    db.query(models.NexusIdempotencyKey).filter(models.NexusIdempotencyKey.id == claim_id).update(
        {"response_json": json.dumps(answer, default=str)[:20000]})
    db.commit()


# ── the record: the cap, and what undo reads ─────────────────────────────────
def _day_start() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT00:00:00")


def used_today(db: Session, email: str) -> int:
    rows = (db.query(models.AuditLog.details).filter(models.AuditLog.user_email == email,
                                                     models.AuditLog.action.like(DID + "%"),
                                                     models.AuditLog.timestamp >= _day_start()).all())
    total = 0
    for (details,) in rows:
        if H.area_of(details):                # the schedule and approvals keep their own limits (nexus_mcp_areas)
            continue
        try:
            total += int(json.loads(details or "{}").get("n") or 1)
        except (ValueError, AttributeError):
            total += 1
    return total


def _check_cap(db: Session, email: str, n: int) -> None:
    left = daily_cap() - used_today(db, email)
    if n > left:
        raise HTTPException(429, f"That is more than today's limit for changes through an AI assistant "
                                 f"({daily_cap()} a day, {max(left, 0)} left). Make the rest in Nexus.")


def _record(db: Session, user: dict, name: str, rid: str, n: int, undo: dict | None, area: str = "") -> None:
    """`area` = the part of Nexus whose own daily limit this counts toward ('' = this file's cap)."""
    # The change itself is already made when this runs. A record that cannot be written must never read as
    # "the change failed": the confirm code would be freed, and a second try would make the change twice
    # (a second ticket reply, a second purchase request and its bell). It is said in the log instead.
    db.info[MADE] = True                      # call() reads it: whatever fails from here on, the change stands
    try:
        db.add(models.AuditLog(timestamp=datetime.now(timezone.utc).isoformat(), user_email=user["email"],
                               user_role=user.get("role") or "", action=DID + name, resource_type="nexus-mcp",
                               resource_id=rid or "", details=json.dumps({"n": n, "undo": undo, **({"area": area} if area else {})}),
                               ip_address="", module="settings", kind="create"))
        db.commit()
    except Exception as e:  # noqa: BLE001
        db.rollback()
        print(f"[nexus-mcp] the record of {name} on {rid or '-'} could not be written: {type(e).__name__}")


# ── helpers ──────────────────────────────────────────────────────────────────
def _us(day: str) -> str:
    return f"{day[5:7]}/{day[8:10]}/{day[:4]}" if day and len(day) >= 10 else (day or "none")


def _tasks_user(user: dict, db: Session) -> dict:
    import nexus_mcp_tools
    return nexus_mcp_tools._tasks_user(user, db)


def _people(user: dict, db: Session, asked) -> list:
    """Work emails for the people named (an email or a name each), in order
    and once each; a 422 for one who is nobody, or could be several."""
    import nexus_mcp_tools
    return list(dict.fromkeys(nexus_mcp_tools.who_is(user, db, a) for a in asked or [] if a and a.strip()))


def _on_list(db: Session, asked, emails: list, what: str = "task") -> list:
    """Which of `emails` (the people on the task or ticket now) the names given
    mean. Read from it, not the People list: someone who left can come off."""
    import nexus_mcp_tools
    names, out = nexus_mcp_tools.names_of(db, emails), []
    for a in asked or []:
        text = a.strip().lower()
        words = nexus_mcp_tools._words(text)
        hits = ([e for e in emails if e == text]
                or [e for e in emails if nexus_mcp_tools._words(names.get(e, "")) == words]
                or [e for e in emails if "@" not in text and nexus_mcp_tools._name_hit(words, names.get(e, ""))])
        if len(hits) != 1:
            raise HTTPException(422, f"\"{a.strip()}\" " + ("could be more than one collaborator: " + ", ".join(hits)
                                                           + ". Use the email." if hits else f"is not a collaborator on this {what}."))
        out += hits
    return out


def _task_or_404(db: Session, u: dict, task_id: str) -> models.Task:
    """The task, by its id or the code people say (TASK-147), for someone who may open it."""
    import nexus_mcp_tools
    from routers import tasks
    return tasks._wall_task(db, u, nexus_mcp_tools.task_id(db, u, task_id))


def _project(user: dict, db: Session, u: dict, asked: str):
    """The project named (an id or a name) among those the caller may see; None when left out. Until
    12/28/2026 a name went in as an id: "Created", and the task was in no project anybody could open."""
    import nexus_mcp_tools as T
    return T._project_named(T._projects(u, db), asked) if (asked or "").strip() else None


def _print_of(*what) -> str:
    """A print of what a preview showed, for its code; and of what a change left, for undo."""
    return hashlib.sha256(json.dumps(what, sort_keys=True, default=str).encode()).hexdigest()[:32]


def _fields_now(t, keys) -> dict:
    """The task's fields as a change writes them."""
    from routers.task_util import email_list, task_assignees
    return {k: bool(t.completed) if k == "completed" else sorted(task_assignees(t)) if k == "assignee_emails"
            else email_list(t.follower_emails) if k == "follower_emails" else getattr(t, k) or "" for k in keys}


def _after(db: Session, task_id: str, before: dict) -> dict:
    """Undo's note for a task: how it was, and a print of how the change left it."""
    t = db.query(models.Task).filter(models.Task.id == task_id).first()
    return {"kind": "task_fields", "id": task_id, "before": before,
            **({"after": _print_of(_fields_now(t, before))} if t is not None else {})}


def _label(t) -> str:
    return f"{t.code + ' ' if getattr(t, 'code', '') else ''}\"{t.title}\""


def _marked(text: str) -> str:
    return text.rstrip() + "\n\n" + MARK


def _note_html(text: str) -> str:
    parts = [p.strip() for p in re.split(r"\n\s*\n", text or "") if p.strip()]
    return "".join("<p>" + html.escape(p).replace("\n", "<br>") + "</p>" for p in parts)


def _shots(user: dict, ids) -> list:
    """The pictures named (ids add_picture gave), as (name, bytes): a missing one is said now, before
    anything is written or anyone is told."""
    ids = list(ids or [])
    if len(set(ids)) != len(ids):
        raise HTTPException(422, "The same picture is named twice.")
    out = []
    for pid in ids:
        data = P.load(user["email"], pid)
        out.append((pid.rsplit("-", 1)[0] + (".png" if data.startswith(b"\x89PNG") else ".jpg"), data))
    return out


def _data_url(data: bytes) -> str:
    kind = "image/png" if data.startswith(b"\x89PNG") else "image/jpeg"
    return f"data:{kind};base64," + base64.b64encode(data).decode()


def _listed(shots: list) -> str:
    return (f" With {len(shots)} picture{'s' if len(shots) != 1 else ''} attached: "
            + ", ".join(name for name, _ in shots) + "." if shots else "")


def _ticket_pictures(db: Session, user: dict, bg, ticket_id: str, shots: list) -> int:
    """Each picture onto the ticket through the drawer's own attachment route (its checks, its history
    line, the requester's bell). The bytes go to Nexus's own storage first; one that cannot be stored
    is left out and counted, never attached as a broken link."""
    from routers import tickets
    from task_files import data_url_to_storage
    missed = 0
    for name, data in shots:
        try:
            url = data_url_to_storage(name, _data_url(data))
            if url:
                tickets.add_ticket_attachment(ticket_id, tickets.TicketAttachmentBody(
                    name=name, size=f"{max(1, len(data) // 1024)} KB", kind="image", url=url), bg, dict(user), db)
        except Exception as e:  # noqa: BLE001 - the reply is already out: a picture that fails is counted, never a refusal
            db.rollback()
            print(f"[nexus-mcp] a picture for a ticket was not attached: {type(e).__name__}")
            url = ""
        missed += 0 if url else 1
    return missed


def _done(summary: str, undo_hint: bool = True, **extra) -> dict:
    out = {"done": True, "summary": summary, **extra}
    if undo_hint:
        out["undo"] = f"undo_last takes this back for {UNDO_MIN} minutes."
    return out


def _preview(user: dict, name: str, args: dict, text: str, state: str = "", **extra) -> dict:
    return {"preview": True, "wouldDo": text, **extra,
            "confirm": make_code(user["email"], name, args, state=state),
            "next": "Show this to the person. Only if they agree, call the same tool again with the same "
                    f"arguments plus this confirm code (valid {CONFIRM_MIN} minutes, once)."}


# ── Level 1 ──────────────────────────────────────────────────────────────────
def _create_my_task(args, user, db, bg):
    from routers import tasks
    u = _tasks_user(user, db)
    from routers.task_util import require_task_creator
    require_task_creator(u, db)
    # A subtask of one's OWN task only: one under somebody else's shows on their task, so it asks first.
    parent = _own_task(db, user, u, args["parent"]) if args.get("parent") else None
    project = _project(user, db, u, args.get("project_id") or "") if parent is None else None
    body = tasks.TaskCreate(title=args["title"].strip(), description=args.get("description") or "",
                            due_on=args.get("due_on") or "", start_on=args.get("start_on") or "",
                            priority=args.get("priority") or "medium",
                            project_id=project.id if project is not None else "",
                            parent_task_id=parent.id if parent is not None else "", assignee_emails=[user["email"]])
    t = tasks._create_task(body, bg, u, db, check_people=True, quiet=True)
    _record(db, user, "create_my_task", t["id"], 1, {"kind": "trash_tasks", "ids": [t["id"]]})
    return _done(f"Created your task {t.get('code') or ''} \"{t['title']}\"".replace("  ", " ")
                 + (f" in {project.name}" if project is not None else "")
                 + (f", due {_us(args['due_on'])}" if args.get("due_on") else "") + ".",
                 id=t["id"], code=t.get("code") or "")


def _own_task(db, user, u, task_id):
    from routers.task_util import task_assignees
    t = _task_or_404(db, u, task_id)
    me = user["email"].lower()
    mine = me in {e.lower() for e in task_assignees(t)} or me in {(t.created_by or "").lower(),
                                                                   (t.owner_email or "").lower()}
    if not mine:
        raise HTTPException(403, "That task is not yours (not assigned to or made by you). "
                                 "Use update_task or create_task, which ask the person first.")
    return t


def _set_done(args, user, db, bg, done: bool):
    from routers import tasks
    u = _tasks_user(user, db)
    t = _own_task(db, user, u, args["id"])
    if bool(t.completed) == done:
        return {"done": False, "summary": f"{_label(t)} is already {'complete' if done else 'open'}."}
    tasks.update_task(t.id, tasks.TaskUpdate(completed=done), bg, u, db)
    name = "complete_task" if done else "reopen_task"
    _record(db, user, name, t.id, 1, _after(db, t.id, {"completed": not done}))
    return _done(f"{'Completed' if done else 'Reopened'} {_label(t)}.", id=t.id)


def _add_task_comment(args, user, db, bg):
    from routers import tasks
    u = _tasks_user(user, db)
    t = _task_or_404(db, u, args["task_id"])
    shots = _shots(user, args.get("pictures"))
    c = tasks.add_comment(t.id, tasks.CommentCreate(body=_marked(args["text"])), bg, True, u, db)
    task_id, label, missed = t.id, _label(t), 0
    _record(db, user, "add_task_comment", c["id"], 1, {"kind": "delete_comment", "id": c["id"]})
    for name, data in shots:                  # the composer's own way: a file attached to the comment
        try:
            tasks.add_attachment(task_id, tasks.AttachmentCreate(name=name, size=f"{max(1, len(data) // 1024)} KB", kind="image",
                                                                 url=_data_url(data), comment_id=c["id"]), u, db)
        except Exception as e:  # noqa: BLE001 - the comment is already there
            db.rollback()
            print(f"[nexus-mcp] a picture for a task comment was not attached: {type(e).__name__}")
            missed += 1
    P.forget(user["email"], args.get("pictures") or [])
    return _done(f"Commented on {label}." + _listed(shots)
                 + (f" {missed} could not be attached - add them in Nexus." if missed else ""), id=c["id"])


def _add_to_my_day(args, user, db, bg):
    from routers.task_my_day import MyDayTask, add_to_my_day, day_for
    u = _tasks_user(user, db)
    # Their own today, never a later day: an assistant's "today" is often UTC's,
    # and tomorrow's date would start a new list over today's.
    day = min(args.get("day") or "9999", day_for(db, u["email"].lower()))
    import nexus_mcp_tools
    task_id = nexus_mcp_tools.task_id(db, u, args["task_id"])
    add_to_my_day(MyDayTask(day=day, task_id=task_id), u, db)
    _record(db, user, "add_to_my_day", task_id, 1, {"kind": "my_day_remove", "day": day, "task_id": task_id})
    return _done(f"Added to My Day for {_us(day)}.", id=task_id)


def _create_note(args, user, db, bg):
    from routers import notes
    n = notes.create_note(notes.NoteIn(title=args["title"], body=_note_html(args.get("text") or "")), dict(user), db)
    _record(db, user, "create_note", n["id"], 1, {"kind": "trash_note", "id": n["id"]})
    return _done(f"Created your private note \"{n.get('title') or args['title']}\".", id=n["id"])


def _add_to_note(args, user, db, bg):
    """Words on the end of one of the caller's OWN notes, through the note's own save (its rev, its
    versions). Not a shared one: other people read those."""
    from routers import notes
    me = notes._me(dict(user))
    n, can = notes._get_or_404(db, args["id"], me)
    if can != "owner":
        raise HTTPException(403, "That note is somebody else's. An assistant adds to your own notes only.")
    if (n.kind or "note") == "board":
        raise HTTPException(422, "That is a board, not a note. Open it in Nexus to draw on it.")
    title = n.title or "Untitled"
    notes.update_note(n.id, notes.NotePatch(rev=n.rev or 1, body=(n.body or "") + _note_html(args["text"])), dict(user), db)
    _record(db, user, "add_to_note", args["id"], 1, None)
    return _done(f"Added to your note \"{title}\".", undo_hint=False, id=args["id"],
                 note="Version History in Nexus brings the note back as it was.")


def _add_checklist_items(args, user, db, bg):
    from routers import tasks
    u = _tasks_user(user, db)
    t = _own_task(db, user, u, args["task_id"])
    out = tasks.add_checklist_items(t.id, tasks.ChecklistItemCreate(title="", titles=[i.strip() for i in args["items"]]), u, db)
    ids = [i["id"] for i in out["items"]]
    _record(db, user, "add_checklist_items", t.id, 1, {"kind": "checklist_delete", "ids": ids})
    return _done(f"Added {len(ids)} checklist line{'s' if len(ids) != 1 else ''} to {_label(t)}.", id=t.id, items=ids)


def _tick_checklist_item(args, user, db, bg):
    import nexus_mcp_tools
    from routers import tasks
    u = _tasks_user(user, db)
    t = _own_task(db, user, u, args["task_id"])
    rows, want = tasks.list_checklist(t.id, u, db), args["item"].strip()
    words = nexus_mcp_tools._words(want)
    hits = ([r for r in rows if r["id"] == want]
            or [r for r in rows if nexus_mcp_tools._words(r.get("title") or "") == words]
            or [r for r in rows if words and all(w in (r.get("title") or "").lower() for w in words)])
    if len(hits) != 1:
        lines = "; ".join(f"\"{r.get('title') or ''}\"" for r in (hits or rows)[:12])
        raise HTTPException(422, (f"More than one line fits \"{want}\": " if hits else f"No checklist line on {_label(t)} "
                                  f"is \"{want}\". Its lines: ") + (lines or "none") + ".")
    done = args.get("done", True)
    line = hits[0]
    if bool(line.get("done")) == done:
        return {"done": False, "summary": f"\"{line.get('title')}\" is already {'ticked' if done else 'not ticked'}."}
    tasks.update_checklist_item(line["id"], tasks.ChecklistItemUpdate(done=done), u, db)
    _record(db, user, "tick_checklist_item", line["id"], 1, {"kind": "checklist_tick", "id": line["id"], "done": not done})
    return _done(f"{'Ticked' if done else 'Unticked'} \"{line.get('title')}\" on {_label(t)}.", id=line["id"])


def _remove_from_my_day(args, user, db, bg):
    import nexus_mcp_tools
    from routers.task_my_day import MyDayTask, day_for, remove_from_my_day
    u = _tasks_user(user, db)
    task_id = nexus_mcp_tools.task_id(db, u, args["task_id"])
    remove_from_my_day(MyDayTask(day=day_for(db, u["email"].lower()), task_id=task_id), u, db)
    return _done("Taken off My Day. The task itself is unchanged.", undo_hint=False, id=task_id)


# ── Level 2 ──────────────────────────────────────────────────────────────────
def _create_task(args, user, db, bg, go: bool):
    from routers import tasks
    from routers.task_util import require_task_creator
    u = _tasks_user(user, db)
    require_task_creator(u, db)
    people = _people(user, db, args["assignee_emails"])
    if not people:
        raise HTTPException(422, "Name at least one person to assign it to.")
    collaborators = _people(user, db, args.get("collaborators"))
    parent = _task_or_404(db, u, args["parent"]) if args.get("parent") else None
    project = _project(user, db, u, args.get("project_id") or "") if parent is None else None
    if not go:
        bits = [f"Creates the task \"{args['title'].strip()}\"",
                f"as a subtask of {_label(parent)}" if parent is not None
                else f"in the project {project.name}" if project else "with no project",
                f"assigned to {_who(db, people)} (each gets a bell and an email)",
                *([f"with {_who(db, collaborators)} as collaborators"] if collaborators else []),
                *([f"starting {_us(args['start_on'])}"] if args.get("start_on") else []),
                f"due {_us(args['due_on'])}" if args.get("due_on") else "with no due date",
                f"priority {args.get('priority') or 'medium'}"]
        return _preview(user, "create_task", args, ", ".join(bits) + ".")
    body = tasks.TaskCreate(title=args["title"].strip(), description=args.get("description") or "",
                            due_on=args.get("due_on") or "", start_on=args.get("start_on") or "",
                            priority=args.get("priority") or "medium",
                            project_id=project.id if project is not None else "",
                            parent_task_id=parent.id if parent is not None else "", assignee_emails=people,
                            follower_emails=collaborators)
    t = tasks._create_task(body, bg, u, db, check_people=True)
    _record(db, user, "create_task", t["id"], 1, {"kind": "trash_tasks", "ids": [t["id"]]})
    return _done(f"Created {t.get('code') or ''} \"{t['title']}\" for {', '.join(people)}.".replace("  ", " "),
                 id=t["id"], code=t.get("code") or "")


_FIELDS = ("title", "description", "start_on", "due_on", "priority", "status", "assignee_emails")


def _update_task(args, user, db, bg, go: bool, state: str = ""):
    from routers import tasks
    from routers.task_util import email_list, require_task_role, task_assignees
    u = _tasks_user(user, db)
    t = _task_or_404(db, u, args["id"])
    require_task_role(db, u, t, "editor")
    change = {k: args[k] for k in _FIELDS if k in args}
    if "assignee_emails" in change:
        change["assignee_emails"] = _people(user, db, change["assignee_emails"])
    named = {"": "none"}                      # project and section ids as the words a person reads
    if "project" in args:                     # among the projects the caller may see; the move itself is the module's
        import nexus_mcp_tools
        to = nexus_mcp_tools._project_named(nexus_mcp_tools._projects(u, db), args["project"])
        named[to.id] = to.name
        if to.id != (t.project_id or ""):
            change["project_id"] = to.id
    if "section" in args:
        pid = change.get("project_id") or t.project_id or ""
        if not pid:
            raise HTTPException(422, "A section belongs to a project, and this task is in none.")
        rows = db.query(models.TaskSection).filter(models.TaskSection.project_id == pid).all()
        named.update({r.id: r.name for r in rows})
        want = " ".join(args["section"].lower().split())
        hits = [r for r in rows if " ".join((r.name or "").lower().split()) == want]
        if want and len(hits) != 1:
            raise HTTPException(422, f"\"{args['section'].strip()}\" is not a section of that project. Sections: "
                                     + (", ".join(sorted(r.name for r in rows)) or "none") + ".")
        to_section = hits[0].id if want else ""
        if to_section != (t.section_id or "") or "project_id" in change:
            change["section_id"] = to_section
    if t.project_id and t.project_id not in named:
        was = db.get(models.TaskProject, t.project_id)
        named[t.project_id] = was.name if was is not None else "a project"
    if t.section_id and t.section_id not in named:
        was = db.get(models.TaskSection, t.section_id)
        named[t.section_id] = was.name if was is not None else "a section"
    followers = email_list(t.follower_emails)
    if args.get("add_collaborators") or args.get("remove_collaborators"):
        off = _on_list(db, args.get("remove_collaborators"), followers)
        after = [e for e in followers if e not in off]
        after += [e for e in _people(user, db, args.get("add_collaborators")) if e not in after]
        if after == followers and not change:
            raise HTTPException(422, "They are already collaborators on this task.")
        if after != followers:
            change["follower_emails"] = after
    if not change:
        raise HTTPException(422, "Say what to change: title, description, start_on, due_on, priority, status, "
                                 "assignee_emails, add_collaborators, remove_collaborators, project or section - "
                                 "and check it is not that way already.")
    if "description" in change:               # paragraphs, as the task's own box keeps them
        change["description"] = _note_html(change["description"])
    before = {"title": t.title, "description": t.description or "", "start_on": t.start_on or "",
              "due_on": t.due_on or "", "priority": t.priority or "",
              "project_id": t.project_id or "", "section_id": t.section_id or "",
              "status": t.status or "", "assignee_emails": sorted(task_assignees(t)),
              "follower_emails": followers}
    before = {k: before[k] for k in change}
    now = _print_of(before)
    if go and state and state != now:         # somebody changed the same field since: never written over unseen
        raise Stale(409, "Somebody changed this task after the preview, so nothing was done.")
    if not go:
        def show(k, v):
            if k in ("project_id", "section_id"):
                return named.get(v) or "none"
            if k == "description":            # the words it would hold, not its markup
                import nexus_mcp_tools
                return f"\"{nexus_mcp_tools._plain(v, 300)}\"" if v else "empty"
            return _us(v) if k in ("due_on", "start_on") else (", ".join(v) or "nobody") if isinstance(v, list) else (v or "none")
        label = {"follower_emails": "collaborators", "project_id": "project", "section_id": "section"}
        lines = [f"{label.get(k) or k.replace('_on', '').replace('_emails', 's').replace('_', ' ')}: {show(k, before[k])} -> "
                 f"{show(k, change[k])}" for k in change]
        tell = (" The people on the task are told as usual."
                if set(change) - {"title", "description", "start_on", "section_id"} else "")
        return _preview(user, "update_task", args, f"Changes {_label(t)}: " + "; ".join(lines) + "." + tell,
                        state=now)
    tasks.update_task(t.id, tasks.TaskUpdate(**change), bg, u, db)
    _record(db, user, "update_task", t.id, 1, _after(db, t.id, before))
    return _done(f"Updated {_label(t)}.", id=t.id)


def _who(db: Session, emails: list) -> str:
    """"Ana Ruiz (ana@...), Bo Li (bo@...)" - or "nobody"."""
    import nexus_mcp_tools
    names = nexus_mcp_tools.names_of(db, emails)
    return ", ".join(f"{names[e]} ({e})" if names.get(e) else e for e in emails) or "nobody"


def _may_assign(user: dict, db: Session) -> None:
    """Handing out a ticket is the service desk's, as on the screen."""
    import ticket_roles
    if not ticket_roles.can_assign(dict(user), db):
        raise HTTPException(403, "Only the service desk can assign a ticket. The desk assigns it once it is filed.")


def _where_it_goes(args: dict, user: dict, db: Session) -> tuple:
    """The team, topic, type and property a ticket was asked to be filed with, checked against the
    ticket form's own choices (nexus_mcp_tools.ticket_teams / ticket_types / ticket_properties):
    ({TicketBody fields}, [words for the preview]). A choice the form would not offer is refused with
    the ones it would - never guessed, never dropped."""
    import nexus_mcp_tools as T
    fields, said = {}, []
    team = None
    if args.get("team") or args.get("topic"):
        teams = T.ticket_teams(db, user)
        if args.get("team"):
            want = " ".join(args["team"].lower().split())
            team = next((t for t in teams if t["name"].lower() == want), None)
            if team is None:
                raise HTTPException(422, f"\"{args['team'].strip()}\" is not a team that takes tickets. Teams: "
                                         + (", ".join(t["name"] for t in teams) or "none set up") + ".")
        if args.get("topic"):
            want = " ".join(args["topic"].lower().split())
            fits = [(t, tp) for t in ([team] if team else teams) for tp in t["topics"] if tp.lower() == want]
            if not fits:
                offered = team["topics"] if team else sorted({tp for t in teams for tp in t["topics"]})
                raise HTTPException(422, f"\"{args['topic'].strip()}\" is not one of "
                                         + (f"{team['name']}'s topics" if team else "the topics") + ". Topics: "
                                         + (", ".join(offered) or "none") + ".")
            if team is None and len({t["id"] for t, _ in fits}) > 1:
                raise HTTPException(422, f"More than one team has the topic \"{fits[0][1]}\": "
                                         + ", ".join(t["name"] for t, _ in fits) + ". Say which team.")
            team, fields["application"] = fits[0][0], fits[0][1]
            said.append(f"Topic: {fits[0][1]}.")
        fields["hr_department_id"] = team["id"]
        said.insert(0, f"Team: {team['name']}.")
    if args.get("type"):
        kinds = T.ticket_types(db)
        want = args["type"].strip().lower().replace(" ", "_")
        if want not in kinds:
            raise HTTPException(422, f"\"{args['type'].strip()}\" is not a kind of ticket. Kinds: " + ", ".join(kinds) + ".")
        fields["type"] = want
        said.append(f"Kind: {want.replace('_', ' ')}.")
    if args.get("unit") and not args.get("property"):
        raise HTTPException(422, "A unit needs its property: say which property the ticket is about.")
    if args.get("property"):
        found = T.ticket_properties(db, user, args["property"])
        if len(found) != 1:
            raise HTTPException(422, (f"\"{args['property'].strip()}\" could be more than one property: "
                                      + "; ".join(f"{f['name']} (id {f['id']})" for f in found[:6]) + ". Use the id.")
                                if found else f"No property you can pick for a ticket is called \"{args['property'].strip()}\".")
        fields["property_asset_id"] = found[0]["id"]
        if args.get("unit"):
            fields["property_unit"] = args["unit"].strip()
        said.append(f"Property: {found[0]['name']}" + (f", {args['unit'].strip()}" if args.get("unit") else "") + ".")
    return fields, said


def _file_ticket(args, user, db, bg, go: bool):
    import ticket_taxonomy
    from routers import tickets
    where, said = _where_it_goes(args, user, db)
    shots = _shots(user, args.get("pictures"))
    body = tickets.TicketBody(subject=args["subject"].strip(), description=args["description"],
                              priority=args.get("priority") or "medium", **where)
    who = _people(user, db, [args.get("assignee")])
    others = [e for e in _people(user, db, args.get("collaborators")) if e not in who]
    if who:
        _may_assign(user, db)
        if ticket_taxonomy.requires_approval(db, body.type or ""):
            raise HTTPException(409, "This request needs approval - it can be assigned once approved.")
    tickets.require_collaborators(db, others, on_already=(user["email"],))
    if not go:
        on = (f" Assigned to {_who(db, who)}, who is told, and it starts In Progress." if who else "")
        on += f" Collaborators: {_who(db, others)}." if others else ""
        return _preview(user, "file_ticket", args,
                        f"Files a ticket as you: \"{body.subject}\", priority {body.priority}."
                        + ("".join(" " + line for line in said)) + f"{on}{_listed(shots)} "
                        "The desk is told and you get the receipt email. "
                        "It cannot be undone from here (you can close it in Nexus).")
    body.assignee_email, body.watcher_emails = (who or [""])[0], others
    out = tickets.file_ticket(body, bg, dict(user), db)
    _record(db, user, "file_ticket", out.get("id") or "", 1, None)
    missed = _ticket_pictures(db, user, bg, out["id"], shots) if shots and out.get("id") else 0
    P.forget(user["email"], args.get("pictures") or [])
    return _done(f"Filed ticket {out.get('code') or ''} \"{body.subject}\".".replace("  ", " ")
                 + (f" {len(shots) - missed} picture{'s' if len(shots) - missed != 1 else ''} attached." if shots else "")
                 + (f" {missed} could not be stored - add them in Nexus." if missed else ""),
                 undo_hint=False, id=out.get("id") or "", code=out.get("code") or "",
                 assignee=out.get("assigneeId") or "", collaborators=others)


def _my_ticket(user: dict, db: Session, ticket_id: str, lock: bool):
    """The ticket, for someone who may open it; never an Ask HR one."""
    import nexus_mcp_tools
    from routers import tickets
    t = tickets._conversation_ticket_or_404(db, nexus_mcp_tools.ticket_id(db, ticket_id), lock=lock)
    if ticket_confidential.is_confidential(t):
        raise HTTPException(404, "Ticket not found")
    try:
        tickets._require_ticket_participant(db, dict(user), t)
    except HTTPException:
        raise HTTPException(404, "Ticket not found")
    return t


_TICKET_OVER = ("resolved", "closed")


def _update_ticket(args, user, db, bg, go: bool, state: str = ""):
    """Who is on a ticket, its priority, its status and how it was resolved.
    The screen's own save (update_ticket) does it and tells people; its
    refusals are asked here first, so a preview never offers what the save
    would refuse."""
    from routers import tickets
    t = _my_ticket(user, db, args["id"], go)
    on_now = [e.strip().lower() for e in (t.watcher_emails or []) if e and e.strip()]
    had = (t.assignee_email or "").strip().lower()
    change, lines, told = {}, [], []
    if "assignee" in args:
        _may_assign(user, db)
        new = (_people(user, db, [args["assignee"]]) or [""])[0]
        if new != had:
            if new and (t.approval_status or "none") in ("pending", "rejected"):
                raise HTTPException(409, "This request is awaiting approval - it can be assigned once approved.")
            change["assignee_email"] = new
            lines.append(f"assignee: {_who(db, [had] if had else [])} -> {_who(db, [new] if new else [])}")
            if new and (t.status or "") in ("open", "reopened"):
                lines.append("status: Open -> In Progress" if t.status == "open" else "status: Reopened -> In Progress")
            told += [e for e in (new, had) if e]
    if args.get("add_collaborators") or args.get("remove_collaborators"):
        off = _on_list(db, args.get("remove_collaborators"), on_now, "ticket")
        after = [e for e in on_now if e not in off]
        after += [e for e in _people(user, db, args.get("add_collaborators")) if e not in after]
        if after != on_now:
            tickets.require_collaborators(db, after, on_already={*tickets._ticket_participants(t), user["email"].lower()})
            change["watcher_emails"] = after
            lines.append(f"collaborators: {_who(db, on_now)} -> {_who(db, after)}")
            told += [e for e in after if e not in on_now]
    if args.get("priority") and args["priority"] != (t.priority or ""):
        change["priority"] = args["priority"]
        lines.append(f"priority: {t.priority or 'none'} -> {args['priority']}")
    if args.get("status"):
        want = args["status"].strip().lower().replace(" ", "_")
        if want not in tickets.TICKET_STATUSES:
            raise HTTPException(422, f"\"{args['status'].strip()}\" is not a ticket status. Statuses: "
                                     + ", ".join(tickets.TICKET_STATUSES) + ".")
        if want != (t.status or "open"):
            change["status"] = want
            lines.append(f"status: {(t.status or 'open').replace('_', ' ')} -> {want.replace('_', ' ')}")
            told += [e for e in ((t.requester_email or "").lower(), had) if e]
    if args.get("resolution"):                # the person's words, marked like every other thing written from here
        change["resolution_note"] = _marked(args["resolution"])
        lines.append(f"resolution: \"{args['resolution'].strip()[:300]}\"")
    if args.get("rating"):
        change["csat_rating"] = int(args["rating"])
        lines.append(f"rating: {int(args['rating'])} of 5")
    if not change:
        raise HTTPException(422, "Nothing would change: say the assignee, who to add or remove as a collaborator, "
                                 "the priority, the status or the resolution, and check it is not that way already.")
    if not tickets._may_patch_ticket(db, t, dict(user)):
        raise HTTPException(403, "Only the service desk or the person who raised it can change this ticket.")
    scope = tickets._ticket_edit_scope(db, t, dict(user))
    # The save's own rules for a status move, asked here so a preview never offers what it would refuse.
    mine = tickets._requester_self_resolve(db, t, dict(user), change)      # "a colleague helped me": their own, still active
    if mine and scope is not None:
        scope = scope | tickets._REQUESTER_RESOLVE_FIELDS
    if scope is not None and set(change) - scope:
        raise HTTPException(403, (f"This ticket is being worked by {_who(db, [had])} - only they" if had else "Only the desk")
                            + " or a manager can change that on it.")
    if "status" in change:
        move = (t.status, change["status"])
        if tickets._is_requester_only(db, t, dict(user)) and not mine:
            if move == ("closed", "reopened"):
                raise HTTPException(403, "This ticket is closed. If the problem is back, file a new ticket.")
            if move not in (("resolved", "closed"), ("resolved", "reopened")):
                raise HTTPException(403, "Whoever raised a ticket can resolve it, confirm its resolution (closed) or reopen "
                                         "it - other status changes are the desk's to make.")
            if move == ("resolved", "closed") and not 1 <= int(change.get("csat_rating") or t.csat_rating or 0) <= 5:
                raise HTTPException(422, "Confirming a resolution needs the person's rating of how it was handled: "
                                         "ask them for 1 to 5 stars and send it as rating.")
        note = change.get("resolution_note") or t.resolution_note or ""
        if change["status"] in _TICKET_OVER and t.status not in _TICKET_OVER and not mine and not note.strip():
            raise HTTPException(422, "Resolving a ticket needs what was done to fix it: ask the person and send it as resolution.")
        import maintenance_services
        maintenance_services.require_finish_photo(db, t, change)           # a preventive ticket is finished with a photo, in Nexus
    name = f"{t.code + ' ' if t.code else ''}\"{t.subject}\""
    now = _print_of(lines)                    # each line says how it is and how it would be
    if go and state and state != now:
        raise Stale(409, "Somebody changed this ticket after the preview, so nothing was done.")
    if not go:
        told = [e for e in dict.fromkeys(told) if e != user["email"].lower()]
        return _preview(user, "update_ticket", args,
                        f"Changes ticket {name}: " + "; ".join(lines) + "."
                        + (f" Nexus tells {_who(db, told)} as usual." if told else ""), state=now)
    out = tickets.update_ticket(t.id, tickets.TicketUpdate(**change), bg, dict(user), db)
    _record(db, user, "update_ticket", t.id, 1, None)
    return _done(f"Updated ticket {name}: " + "; ".join(lines) + ".", undo_hint=False, id=t.id, code=t.code or "",
                 assignee=out.get("assigneeId") or "", collaborators=list(t.watcher_emails or []))


def _reply_to_ticket(args, user, db, bg, go: bool):
    from routers import tickets
    t = _my_ticket(user, db, args["ticket_id"], go)
    shots = _shots(user, args.get("pictures"))
    if not go:
        return _preview(user, "reply_to_ticket", args,
                        f"Posts this public reply on {t.code or ''} \"{t.subject}\" - the requester "
                        f"({t.requester_email or 'none'}) gets it by email and it cannot be unsent:\n\n"
                        f"{_marked(args['text'])}" + (f"\n\n{_listed(shots).strip()}" if shots else ""))
    ticket_id, code, subject = t.id, t.code or "", t.subject
    c = tickets.post_ticket_comment(db, t, dict(user), _marked(args["text"]), False, bg)
    reply_id = c.id
    _record(db, user, "reply_to_ticket", ticket_id, 1, None)
    missed = _ticket_pictures(db, user, bg, ticket_id, shots) if shots else 0
    P.forget(user["email"], args.get("pictures") or [])
    return _done(f"Replied on {code} \"{subject}\"."
                 + (f" {len(shots) - missed} picture{'s' if len(shots) - missed != 1 else ''} attached." if shots else "")
                 + (f" {missed} could not be stored - add them in Nexus." if missed else ""), undo_hint=False, id=reply_id)


# ── Teams ────────────────────────────────────────────────────────────────────
def _teams_places(args, user, db, bg):
    import teams_places as tp
    got = tp.places(db, user["email"])
    want = (args.get("filter") or "").strip().lower()
    rows = [p for p in got["places"] if not want or all(w in p["name"].lower() for w in want.split())]
    rows.sort(key=lambda p: p["kind"] != "channel")          # channels first (stable: Teams' own order within)
    return {"places": rows[:200], "count": len(rows), "missing": got["missing"],
            "next": "Pick the place the person means - a channel before a chat when both fit, and tell them which "
                    "it is (ask if more than one fits) - then post_to_teams with its id."}


def _add_picture(args, user, db, bg):
    from app_url import public_base
    P.sweep(user["email"])
    pid, ticket = P.new_ticket(user["email"], args["name"])
    url = f"{public_base() or os.getenv('NEXUS_LOCAL_API_URL', 'http://localhost:8000')}/nexus-mcp/pictures/{ticket}"
    return {"picture": pid, "upload": url, "command": f'curl -sS -T "<the file>" "{url}"',
            "next": f"Send the file to that address within {P.TICKET_MIN} minutes (once; {P.MAX_UPLOAD // 1048576} MB at "
                    f"most), then pass the picture id in post_to_teams' pictures ({P.MAX_PICTURES} a message)."}


def _mark_up_picture(args, user, db, bg):
    if not args["marks"] and not args.get("crop"):
        raise HTTPException(422, "Nothing to draw: give marks, a crop, or both.")
    out, jpeg = P.mark_up(user["email"], args["picture"], args["marks"], args.get("crop"))
    return {**out, "next": "Look at it. If it reads well, pass this picture id to post_to_teams.", "_look": jpeg}


def _place(db: Session, email: str, to: str, state: str = "") -> dict:
    """Where a Teams post goes. The place the preview found rides in the confirm
    code (signed, so it is what the person was shown), and an id is asked of
    Teams by itself: only a NAME lists every team and chat (12/25/2026 - the
    listing ran at the preview and again at the yes, about 15 seconds each).
    Posting is still done with the person's own token, so Teams decides."""
    import teams_places as tp
    try:
        kept = json.loads(state) if state else None
    except ValueError:
        kept = None
    if isinstance(kept, dict) and kept.get("id") and kept.get("kind") in ("channel", "chat") and kept.get("name"):
        return kept
    if to.strip().startswith(("channel|", "chat|")):
        one = tp.one_place(db, email, to.strip())
        if one is not None:
            return one
    found = tp.places(db, email)
    place, why = tp.resolve(found["places"], to)
    if place is None:
        raise HTTPException(404, why + (" (" + "; ".join(found["missing"]) + ")" if found["missing"] else ""))
    return place


def _post_to_teams(args, user, db, bg, go: bool, state: str = "", app: str = ""):
    import teams_places as tp
    place = _place(db, user["email"], args["to"], state if go else "")
    where = (f"the Teams channel {place['name']} ({place.get('type') or 'Channel'})" if place["kind"] == "channel"
             else f"the Teams chat {place['name']} ({place.get('type') or 'Chat'})")
    ids = args.get("pictures") or []
    if len(set(ids)) != len(ids):
        raise HTTPException(422, "The same picture is named twice.")
    shots = [P.load(user["email"], pid) for pid in ids]      # not uploaded = said now, not after the yes
    if not go:
        listed = "".join(f"\n[picture {i}] {pid.rsplit('-', 1)[0]} ({' x '.join(map(str, P.size_of(d)))})"
                         for i, (pid, d) in enumerate(zip(ids, shots), 1))
        return _preview(user, "post_to_teams", args,
                        f"Posts this in {where} as you, with a small \"(via AI assistant)\" line. Everyone there "
                        f"sees it and it cannot be unsent from here:\n\n{args['text'].strip()}"
                        + (f"\n\nWith {len(ids)} picture{'s' if len(ids) > 1 else ''} in it:{listed}" if ids else ""),
                        state=json.dumps({k: place.get(k) or "" for k in ("id", "kind", "name", "type")}), place=place)
    try:
        body = tp.message_html(args["text"], MARK, [P.tag(i, d) for i, d in enumerate(shots, 1)])
        msg = tp.post(db, user["email"], place, body, **({"hosted": P.hosted(shots)} if shots else {}))
    except Exception as e:  # noqa: BLE001 - Graph's reason is the answer
        raise HTTPException(502, f"Teams did not take it: {str(e)[:200]}")
    _record(db, user, "post_to_teams", (msg or {}).get("id") or "", 1, None)
    P.forget(user["email"], ids)
    return _done(f"Posted in {where}.", undo_hint=False, link=(msg or {}).get("webUrl") or "")


# ── Level 3 ──────────────────────────────────────────────────────────────────
def _import_tasks(args, user, db, bg, go: bool, import_id: str = ""):
    import task_import
    from routers import tasks
    from routers.task_util import require_task_creator
    u = _tasks_user(user, db)
    require_task_creator(u, db)
    rows = [{"row": i + 1, **r} for i, r in enumerate(args["rows"])]
    project = _project(user, db, u, args.get("project_id") or "")
    notify = args.get("notify_assignees", True)
    body = tasks.TaskImportBody(project_id=project.id if project is not None else "", source="typed", dry_run=not go,
                                notify_assignees=notify, import_id=import_id, rows=rows)
    if not go:
        rep = task_import.run_import(db, u, body, None)
        db.rollback()
        if not rep["valid"]:
            raise HTTPException(422, "Every row has an error, so nothing would be added: "
                                     + json.dumps(rep["errors"], default=str)[:1500])
        _check_cap(db, user["email"], rep["valid"])
        lines = [f"- {r['title']}" + (f" (for {', '.join(r['assignees'])})" if r.get("assignees") else "")
                 + (f", due {_us(r['dueOn'])}" if r.get("dueOn") else "") for r in rep["rows"] if not r["errors"]]
        skipped = [f"- row {e['row']} \"{e['title']}\": {'; '.join(e['errors'])}" for e in rep["errors"]]
        told = " Each person assigned gets one bell and one email for the lot." if notify else " Nobody is told."
        text = (f"Adds {rep['valid']} task{'s' if rep['valid'] != 1 else ''}"
                + (f" to the project {project.name}" if project is not None else " as personal tasks") + "." + told
                + "\n" + "\n".join(lines)
                + (f"\nSkipped ({len(skipped)}):\n" + "\n".join(skipped) if skipped else "")
                + (f"\nPeople dropped (not found): {rep['droppedPeople']}" if rep["droppedPeople"] else ""))
        return _preview(user, "import_tasks", args, text)
    out = task_import.run_import(db, u, body, bg.add_task)
    _record(db, user, "import_tasks", (out.get("taskIds") or [""])[0], out["created"],
            {"kind": "trash_tasks", "ids": out.get("taskIds") or []})
    return _done(f"Added {out['created']} tasks" + (f", skipped {out['skipped']}" if out["skipped"] else "") + ".",
                 ids=out.get("taskIds") or [])


# ── undo ─────────────────────────────────────────────────────────────────────
def _undo_last(args, user, db, bg):
    from routers import notes, tasks
    from routers.task_my_day import MyDayTask, remove_from_my_day
    since = (datetime.now(timezone.utc) - timedelta(minutes=UNDO_MIN)).isoformat()
    past = db.query(models.AuditLog.resource_id, models.AuditLog.details).filter(
        models.AuditLog.user_email == user["email"], models.AuditLog.action == UNDONE,
        models.AuditLog.timestamp >= since).order_by(models.AuditLog.timestamp).all()
    undone = {rid for rid, _ in past}
    # Shifts an earlier undo made again under a new id (nexus_mcp_schedule.undo, 12/29/2026).
    aka = {k: v for _, d in past for k, v in ((json.loads(d or "{}") or {}).get("aka") or {}).items()}
    rows = (db.query(models.AuditLog).filter(models.AuditLog.user_email == user["email"],
                                              models.AuditLog.action.like(DID + "%"),
                                              models.AuditLog.timestamp >= since)
            .order_by(models.AuditLog.timestamp.desc()).all())
    row = next((r for r in rows if r.id is not None and str(r.id) not in undone), None)
    if row is None:
        return {"done": False, "summary": f"Nothing to undo from the last {UNDO_MIN} minutes."}
    undo = (json.loads(row.details or "{}") or {}).get("undo")
    what = row.action[len(DID):]
    if not undo:
        return {"done": False, "summary": f"The latest change ({what}) cannot be undone from here - "
                                          "it has been sent. Fix it in Nexus."}
    u = _tasks_user(user, db) if undo["kind"] in ("trash_tasks", "task_fields", "delete_comment", "my_day_remove",
                                                  "checklist_delete", "checklist_tick") \
        else dict(user)
    kind, missed = undo["kind"], 0
    if kind == "trash_tasks":
        for tid in undo["ids"]:
            try:
                tasks.delete_task(tid, bg, u, db)
            except HTTPException:
                db.rollback()
                missed += 1
    elif kind == "task_fields":
        t = db.query(models.Task).filter(models.Task.id == undo["id"]).first()
        if t is not None and undo.get("after") and undo["after"] != _print_of(_fields_now(t, undo["before"])):
            raise HTTPException(409, "Somebody has changed that task since, so it was left as it is.")
        tasks.update_task(undo["id"], tasks.TaskUpdate(**undo["before"]), bg, u, db)
    elif kind == "delete_comment":
        tasks.delete_comment(undo["id"], u, db)
    elif kind == "my_day_remove":
        remove_from_my_day(MyDayTask(day=undo["day"], task_id=undo["task_id"]), u, db)
    elif kind == "checklist_delete":
        for item_id in undo["ids"]:
            try:
                tasks.delete_checklist_item(item_id, u, db)
            except HTTPException:
                db.rollback()
                missed += 1
    elif kind == "checklist_tick":
        tasks.update_checklist_item(undo["id"], tasks.ChecklistItemUpdate(done=bool(undo["done"])), u, db)
    elif kind == "trash_note":
        notes.trash_note(undo["id"], dict(user), db)
    elif kind == "review_replies":
        missed = M.undo(undo["items"], dict(user), db)
    elif kind == "sched":
        missed = S.undo(undo["items"], dict(user), db, aka)
        if missed == len(undo["items"]):
            raise HTTPException(409, "Those shifts have been changed or shared since, so they were left as they are.")
    elif kind == "day_note":
        if S.undo_note(undo, dict(user), db):
            raise HTTPException(409, "That day note has been changed since, so it was left as it is.")
    db.add(models.AuditLog(timestamp=datetime.now(timezone.utc).isoformat(), user_email=user["email"],
                           user_role=user.get("role") or "", action=UNDONE, resource_type="nexus-mcp",
                           resource_id=str(row.id), details=json.dumps({"aka": aka}) if aka else "{}", ip_address="", module="settings", kind="update"))
    db.commit()
    note = {"trash_tasks": "moved to the Trash (restorable there)", "task_fields": "put back as it was",
            "delete_comment": "comment removed", "my_day_remove": "taken off My Day",
            "trash_note": "note moved to the Trash", "checklist_delete": "the checklist lines are taken off",
            "checklist_tick": "the checklist line is back as it was", "review_replies": "Google is back as it was before",
            "sched": "the schedule draft is back as it was", "day_note": "the day note is back as it was"}[kind]
    return {"done": True, "summary": f"Undid {what}: {note}" + (f" ({missed} left as they are)" if missed and kind in ("review_replies", "sched")
                                                                      else f" ({missed} already gone)" if missed else "") + "."}


# ── dispatch ─────────────────────────────────────────────────────────────────
_LEVEL1 = {"create_my_task": _create_my_task, "complete_task": lambda a, u, d, b: _set_done(a, u, d, b, True),
           "reopen_task": lambda a, u, d, b: _set_done(a, u, d, b, False), "add_task_comment": _add_task_comment,
           "add_to_my_day": _add_to_my_day, "create_note": _create_note, "undo_last": _undo_last,
           "add_to_note": _add_to_note, "remove_from_my_day": _remove_from_my_day,
           "add_checklist_items": _add_checklist_items, "tick_checklist_item": _tick_checklist_item,
           "teams_places": _teams_places, "add_picture": _add_picture,
           "mark_up_picture": _mark_up_picture}
_CONFIRMED = {"create_task": _create_task, "update_task": _update_task, "file_ticket": _file_ticket,
              "update_ticket": _update_ticket, "reply_to_ticket": _reply_to_ticket, "import_tasks": _import_tasks, "post_to_teams": _post_to_teams,
              "reply_to_review": M.reply_to_review, "reply_to_reviews": M.reply_to_reviews,
              **S.CONFIRMED, **A.CONFIRMED, **TO.CONFIRMED, **TM.CONFIRMED, **RQ.CONFIRMED, **RP.CONFIRMED}
# The schedule and approvals count against their own daily limits (nexus_mcp_areas.py), inside their tools.
_OWN_LIMITS = set(S.CONFIRMED) | set(A.CONFIRMED) | set(TO.CONFIRMED) | set(TM.CONFIRMED) | set(RP.CONFIRMED)


def _count(name: str, args: dict) -> int:
    """How many records one call makes, for the daily cap."""
    return len(args["rows"]) if name == "import_tasks" else len(args["replies"]) if name == "reply_to_reviews" else 1


def call(name: str, args: dict, user: dict, db: Session, bg: BackgroundTasks, app: str = "") -> dict:
    """Run one write tool as `user`. `app` = the assistant it came through
    ("Claude").
    Raises HTTPException with the reason a
    write was refused; the router turns it into the tool's error text."""
    if name in S.DRAFTS:                      # a schedule draft: nobody is told, its own daily limit
        return S.DRAFTS[name](args, user, db, bg, app)
    if name in _LEVEL1:
        if name not in ("undo_last", "teams_places", "add_picture", "mark_up_picture", "remove_from_my_day"):   # none adds a record
            _check_cap(db, user["email"], 1)
        return _LEVEL1[name](args, user, db, bg)
    fn = _CONFIRMED[name]
    code = args.get("confirm")
    if not code:
        if name != "import_tasks" and name not in _OWN_LIMITS:
            _check_cap(db, user["email"], _count(name, args))
        return fn(args, user, db, bg, False)
    clean = {k: v for k, v in args.items() if k != "confirm"}

    def again(stale: Stale) -> dict:
        # 12/25/2026: people answer a preview later than the code lives, and a long message comes back a
        # character off. Either way the assistant used to be sent away for a new preview; it gets it here.
        if name != "import_tasks" and name not in _OWN_LIMITS:
            _check_cap(db, user["email"], _count(name, clean))
        out = fn(clean, user, db, bg, False)
        return {**out, "note": f"{stale.detail} This is a NEW preview with a new code: show it to the person "
                               "again before confirming."}
    try:
        claims = read_code(code, user["email"], name, args)
    except Stale as stale:
        return again(stale)
    if name not in _OWN_LIMITS:
        _check_cap(db, user["email"], _count(name, clean))
    claim_id = _claim(db, user["email"], name, claims)
    try:
        own = ({"import_id": "mcp-" + claims["n"]} if name == "import_tasks"
               else {"state": claims.get("s") or "", "app": app}
               if name in M.WRITES or name in _OWN_LIMITS or name in RQ.WRITES or name == "post_to_teams"
               else {"state": claims.get("s") or ""} if name in ("update_task", "update_ticket") else {})
        db.info.pop(MADE, None)
        out = fn(clean, user, db, bg, True, **own)
    except Stale as stale:                    # what it changes was changed by somebody else since the preview
        _release(db, claim_id)
        return again(stale)
    except Exception as e:
        if not db.info.get(MADE):
            _release(db, claim_id)
            raise
        # The change was made and something after it failed (12/28/2026). Said as failed, the assistant tried
        # again and a ticket got the same reply twice; its code stays used and the answer says what is so.
        db.rollback()
        print(f"[nexus-mcp] {name} was made, and then: {type(e).__name__}")
        out = _done("The change was made. Something after it did not finish: check it in Nexus, and do not make it again.",
                    undo_hint=False)
    _settle(db, claim_id, out)
    return out
