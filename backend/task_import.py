"""Import tasks from a CSV or Excel file (Neil, Oct 22 2026) - and, since
Oct 31 2026, the rows a person pastes into an add row or types into Add
Several (`source` "paste" / "typed"): one engine for every "many tasks at
once", never a second create path. With no `project_id` the rows are
personal tasks (no project, no sections, no required fields - what
create_task makes with no project), and no project activity row is written.

`source` "copy" (01/01/2027) is Duplicate in the batch bar: the tasks named
in `copy_ids` are read here (_copy_rows) and each copy is made where its
original is - its project, section and main task - under create_task's checks.

POST /tasks/import (routers/tasks.py). The browser reads the file, the person
maps its columns to task fields, and the rows arrive here as raw cell values
keyed by field. Everything is decided HERE - the browser's preview is this
module's own dry run - so a hand-built request gets exactly the checks a
person clicking through the wizard gets:

  * the project: editor or better (company wall first, like any move of work
    into a project), and an external caller must be able to see it;
  * every person named (assignees, people fields) is a current directory
    person on the project's side of the company wall - matched by work email
    or by exact directory name. Anyone else is LEFT OFF with a warning, the
    way a create drops them (task_util.split_people / droppedPeople), never
    turned into an arbitrary address;
  * statuses, priorities and select options match by label, ignoring case;
    an unknown one is a warning and the value is left at its default. A
    missing option is added only when asked AND the caller may change the
    field's definition (a manager, and behind a company wall not a shared
    field) - the rule Manage > Fields enforces;
  * dates: MM/DD/YYYY (US, the default), YYYY-MM-DD, Excel serial numbers and
    real date cells (the browser sends those as YYYY-MM-DD). 03/04/2026 is
    March 4 - always; a "day" over 12 in the first place is an error, never
    swapped round;
  * a project's required custom fields: a top-level row without one is an
    ERROR (create_task refuses the same task), a subtask is part of its parent;
  * Parent: another row of the same file, by its title or its row number;
    subtasks are created after their parents, in file order.

All-or-nothing. A row with an error is skipped and reported; every other row
is created in ONE transaction, so a failure part-way (the database, a bug)
leaves nothing behind - no half-imported plan to clean up by hand. 2,000
rows is a few thousand INSERTs in one commit, well within what Postgres does
in a second or two. Task codes are taken LAST: the rows are built with
placeholder codes, then one block comes from the counter
(code_sequence.next_task_codes) and is written over every placeholder just
before the commit - so the counter's row lock, which every other create in
the company waits on, is held only from that moment to the commit, never
while 2,000 rows are being built. Nothing is flushed before then
(autoflush is off), so no placeholder ever reaches the database.

Retries are safe: the browser sends an import id, and the project's
"imported N tasks" activity row is keyed on it (its id is derived from the
project and the import id). A second run of the same import is refused with
409 before anything is built, and two at once cannot both commit.

Each task is built by the same helpers create_task uses (_new_task_row,
set_task_assignees, task_due.init_due, the 'created' automation pass,
_apply_completion) and gets the normal "created this task" activity row; the
project gets one "imported N tasks from file.xlsx" row. Nobody is told
anything unless Notify Assignees is ticked, and then it is one bell per
person for the whole import and one batched email per person
(task_notify.queue_bulk_assignments) - never one per task. Comments an
automation rule adds are posted silently for the same reason.

The 'created' rules' after-commit work (Oct 22 2026 integration review)
follows the same switch: a silent import runs no rule email and creates rule
tasks quietly (no bell, email or project-follower notice); a notifying one
sends the rule emails, and the people a rule-made task is assigned to are
folded into the same one-bell-per-person / one-email-per-person notice. The
project's followers hear ONE grouped "<Actor> imported N tasks into
<Project>" (task_notify.notify_project_import) - only when notifying.
"""
from __future__ import annotations

import html
import logging
import math
import re
import time
import uuid
from datetime import date, datetime, timedelta

from fastapi import HTTPException
from sqlalchemy import func
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

import auth
import models
import task_automation
import task_due
import task_labels
import task_schedule
from database import SessionLocal
from workflows.emit import batched as wf_batched, buffered as wf_buffered, write_buffered as wf_write_buffered
from routers.task_config import (
    _parse_applies_to, coerce_custom_field_values, field_applies_to, missing_required_fields,
    normalize_field_options,
)
from routers.task_util import (
    MAX_SUBTASK_DEPTH, ParentSight, config_admits, fire_task_event, gen_id, is_manager, log_activity, note_dropped_people,
    now_iso, person_problem, project_for_task, require_project_access, require_project_role,
    set_task_assignees, task_assignees, task_notify, task_visible_to, visible_project_ids, wall_tasks,
)

log = logging.getLogger(__name__)

MAX_ROWS = 2000
# Where a batch of rows comes from (routers/tasks.TaskImportBody.source).
SOURCES = ("file", "paste", "typed", "copy")
MAX_TITLE = 500
MAX_TEXT = 20000
MAX_TAGS = 30

_BUILTIN_STATUS_LABELS = {"not_started": "Not Started", "in_progress": "In Progress", "completed": "Completed"}
_STATUS_SYNONYMS = {
    "not started": "not_started", "to do": "not_started", "todo": "not_started", "open": "not_started",
    "new": "not_started",
    "in progress": "in_progress", "started": "in_progress", "doing": "in_progress", "wip": "in_progress",
    "completed": "completed", "complete": "completed", "done": "completed", "closed": "completed",
}
_PRIORITY_SYNONYMS = {"low": "low", "medium": "medium", "med": "medium", "normal": "medium",
                      "high": "high", "urgent": "urgent", "critical": "urgent"}
_TRUE = {"yes", "y", "true", "1", "x", "checked", "done", "on"}
_FALSE = {"no", "n", "false", "0", "unchecked", "off"}


def _norm(s) -> str:
    """Case-, spacing-, underscore- and dash-insensitive key."""
    return re.sub(r"[\s_\-]+", " ", str(s or "").strip().lower())


def _cell(raw) -> str:
    """A raw cell as trimmed text. Lists (a client that already split a cell)
    join back with commas."""
    if raw is None:
        return ""
    if isinstance(raw, bool):
        return "Yes" if raw else "No"
    if isinstance(raw, float) and raw.is_integer():
        raw = int(raw)
    if isinstance(raw, (list, tuple)):
        return ", ".join(_cell(x) for x in raw if _cell(x))
    return str(raw).strip()


def _split(text: str) -> list[str]:
    return [p.strip() for p in re.split(r"[;,\n]+", text or "") if p.strip()]


# ── Dates ────────────────────────────────────────────────────────────────────
_EXCEL_EPOCH = date(1899, 12, 30)   # serial 1 = 01/01/1900, with Excel's 1900 leap-year bug folded in
_ISO_RE = re.compile(r"^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ][\d:.]+(?:Z|[+-]\d{2}:?\d{2})?)?$")
_US_RE = re.compile(r"^(\d{1,2})[/.\-](\d{1,2})[/.\-](\d{4}|\d{2})$")
_NAMED_FORMATS = ("%b %d, %Y", "%B %d, %Y", "%b %d %Y", "%B %d %Y", "%d %b %Y", "%d %B %Y")


def parse_import_date(raw) -> tuple[str, bool]:
    """(YYYY-MM-DD, ok). Blank -> ("", True).

    US first and only: 03/04/2026 is March 4, never April 3 - Nexus shows
    and reads dates as MM/DD/YYYY everywhere, and a file mixing the two
    orders cannot be told apart row by row. A first number over 12 is
    therefore an error, not a hint to swap. Also YYYY-MM-DD (with or without
    a time), M/D/YY (00-69 -> 20YY, 70-99 -> 19YY, the pivot the browser uses
    too - importing.js), "Oct 22, 2026", and Excel serial numbers (a date
    cell the browser could not read as a date arrives as its serial)."""
    if raw is None or (isinstance(raw, str) and not raw.strip()):
        return "", True
    if isinstance(raw, bool):
        return "", False
    text = _cell(raw)
    num = None
    if isinstance(raw, (int, float)):
        num = float(raw)
    elif re.fullmatch(r"\d+(\.\d+)?", text):
        num = float(text)
    if num is not None:
        # 10000..100000 is 05/18/1927..10/14/2173: a serial, not a year or a
        # YYYYMMDD number (which is far larger) or a stray small count.
        if 10000 <= num <= 100000:
            return (_EXCEL_EPOCH + timedelta(days=int(num))).isoformat(), True
        return "", False
    y = m = d = None
    hit = _ISO_RE.match(text)
    if hit:
        y, m, d = int(hit.group(1)), int(hit.group(2)), int(hit.group(3))
    else:
        hit = _US_RE.match(text)
        if hit:
            m, d, y = int(hit.group(1)), int(hit.group(2)), int(hit.group(3))
            if len(hit.group(3)) == 2:
                y += 2000 if y < 70 else 1900
        else:
            for fmt in _NAMED_FORMATS:
                try:
                    parsed = datetime.strptime(text.replace(".", ""), fmt).date()
                    y, m, d = parsed.year, parsed.month, parsed.day
                    break
                except ValueError:
                    continue
    if y is None or not (1900 <= y <= 2200):
        return "", False
    try:
        return date(y, m, d).isoformat(), True
    except ValueError:
        return "", False


def has_two_digit_year(raw) -> bool:
    """M/D/YY - read with the pivot above, and said on the row so a 1/2/70
    that meant 2070 is noticed."""
    hit = _US_RE.match(_cell(raw)) if isinstance(raw, str) else None
    return bool(hit and len(hit.group(3)) == 2)


def _as_html(text: str) -> str:
    """Plain text -> the HTML descriptions are stored as. Escaped: a file is
    never a way to put markup (or a script) into a task."""
    if not text:
        return ""
    paras = [p for p in re.split(r"\n\s*\n", text.replace("\r\n", "\n")) if p.strip()]
    return "".join("<p>" + html.escape(p.strip()).replace("\n", "<br>") + "</p>" for p in paras)


# ── People ───────────────────────────────────────────────────────────────────
class _People:
    """The directory, loaded once per import: by work email, and by exact
    name (the name the People picker shows, and first + last)."""

    _ANGLE = re.compile(r"<([^<>@\s]+@[^<>\s]+)>")

    def __init__(self, db: Session, user: dict, company_id: str):
        self.db, self.user = db, user
        self.actor = (user.get("email") or "").lower()
        # person_problem judges against the task's company - every imported
        # task is stamped with the importer's, so one stand-in task serves all.
        self.probe = models.Task(id="import-probe", company_id=company_id, owner_email="",
                                 created_by=self.actor)
        self.known: set = set()
        self.by_name: dict = {}
        rows = (db.query(models.NexusEmployee.work_email, models.NexusEmployee.first_name,
                         models.NexusEmployee.last_name, models.NexusEmployee.display_name,
                         models.NexusEmployee.status, models.NexusEmployee.company)
                .filter(models.NexusEmployee.work_email != "").all())
        # Names resolve only to people the caller's People picker shows: behind
        # a company wall, their own companies - a name is never a way to find
        # out who works on the other side of it.
        scope = auth.company_scope(user, db)
        for e in rows:
            email = (e.work_email or "").strip().lower()
            if not email:
                continue
            self.known.add(email)
            if (e.status or "") == "offboarded":
                continue
            if scope is not None and (e.company or "") not in scope:
                continue
            names = {(e.display_name or "").strip(), f"{e.first_name or ''} {e.last_name or ''}".strip()}
            for n in names:
                if n:
                    self.by_name.setdefault(_norm(n), set()).add(email)
        self._problems: dict = {}

    def resolve(self, token: str) -> tuple[str, str]:
        """(email, "") for a person who may be put on an imported task, else
        ("", why)."""
        tok = (token or "").strip()
        angle = self._ANGLE.search(tok)
        if angle:
            tok = angle.group(1)
        if "@" in tok:
            email = tok.strip().lower()
            if email == self.actor:
                return email, ""
            if email not in self.known:
                return "", "is not in the Nexus directory"
        else:
            hits = self.by_name.get(_norm(tok), set())
            if not hits:
                return "", "is not in the Nexus directory"
            if len(hits) > 1:
                return "", "matches more than one person - use their email"
            email = next(iter(hits))
            if email == self.actor:
                return email, ""
        if email not in self._problems:
            self._problems[email] = person_problem(self.db, self.probe, email, self.user)
        problem = self._problems[email]
        return ("", problem) if problem else (email, "")


# ── The import context (everything loaded once) ─────────────────────────────
class _Context:
    def __init__(self, db: Session, user: dict, body):
        self.db, self.user = db, user
        self.actor = (user.get("email") or "").lower()
        # No project (Oct 31 2026: a list pasted into Home's add row, Add
        # Several with no project picked) = personal tasks, exactly as
        # create_task makes them with no project_id: the role check still
        # runs against None (managers clear it, anyone else needs the editor
        # rank project_role_for gives them with no project), the access
        # level is org, there are no sections and no required fields.
        # Copies can be of tasks in several projects; each is checked against
        # its own (_copy_rows).
        copying = (getattr(body, "source", "") or "").strip().lower() == "copy"
        project = (db.query(models.TaskProject).filter(models.TaskProject.id == (body.project_id or "")).first()
                   if body.project_id and not copying else None)
        if body.project_id and not copying and project is None:
            raise HTTPException(404, "Project not found")
        # The bar for creating a task in a project, company wall first.
        if not copying:
            require_project_access(db, user, project, "editor")
        if project is not None:
            # project_role_for hands an external editor on any org-wide project,
            # which externals never see - they import only into one they can.
            if user.get("external") and project.id not in visible_project_ids(db, user):
                raise HTTPException(404, "Project not found")
            if getattr(project, "archived", False):
                raise HTTPException(422, "This project is archived. Unarchive it to import tasks into it.")
        self.project = project
        self.project_id = project.id if project is not None else ""
        # Where the rows came from: a file (the import wizard), a pasted list
        # or a typed one (Add Several) - the wording below and the project's
        # activity row follow it. Anything else is a caller's mistake.
        self.source = (getattr(body, "source", "") or "file").strip().lower()
        if self.source not in SOURCES:
            raise HTTPException(422, f"source must be one of {', '.join(SOURCES)}.")
        # "file" / "list": the noun every message uses for the rows.
        self.noun = "file" if self.source == "file" else "list"
        # "in this project" when there is one; a personal list has no project
        # to point at.
        self.here = " in this project" if project is not None else ""
        rows = (body.copy_ids if copying else body.rows) or []
        if copying and not rows:
            raise HTTPException(422, "Pick the tasks to duplicate.")
        if not rows:
            raise HTTPException(422, f"The {self.noun} has no rows to {self.verb}.")
        if len(rows) > MAX_ROWS:
            raise HTTPException(422, f"A {self.noun} can have at most {MAX_ROWS:,} rows. This one has {len(rows):,} - "
                                     f"split it into smaller {self.noun}s.")
        self.scope = auth.company_scope(user, db)
        if body.add_missing_options and not is_manager(user):
            raise HTTPException(403, "Only a manager can add options to a custom field.")
        creator = (db.query(models.NexusEmployee.company)
                   .filter(func.lower(models.NexusEmployee.work_email) == self.actor).first())
        self.company_id = (creator.company if creator else "") or ""
        self.access_level = (project.access_level if project is not None else "") or "org"
        self.people = _People(db, user, self.company_id)
        # Statuses this project shows: the built-ins plus custom ones on it.
        self.statuses: dict = {}
        for sid, label in _BUILTIN_STATUS_LABELS.items():
            self.statuses[_norm(sid)] = sid
            self.statuses[_norm(label)] = sid
        for s in db.query(models.TaskCustomStatus).all():
            if not config_admits(getattr(s, "company_id", "") or "", self.scope):
                continue
            pids = [p for p in (s.project_ids or []) if p]
            if pids and self.project_id not in pids:
                continue
            self.statuses.setdefault(_norm(s.label), s.id)
            self.statuses.setdefault(_norm(s.id), s.id)
        self.status_synonyms = {k: v for k, v in _STATUS_SYNONYMS.items() if k not in self.statuses}
        # Custom fields: every definition (coercion and the required check
        # read them all), and the ones a person can fill on this project.
        self.all_fields = db.query(models.TaskCustomField).all()
        self.defs = {f.id: f for f in self.all_fields}
        self.fields = {f.id: f for f in self.all_fields
                       if config_admits(getattr(f, "company_id", "") or "", self.scope)
                       and field_applies_to(f, self.project_id) and "task" in _parse_applies_to(f.applies_to)}
        self.add_options = bool(body.add_missing_options)
        # Sections made for the Custom grouping (customSections.js) - the
        # ones the project screen shows.
        self.sections = {}
        self.section_rows = sorted(
            (s for s in db.query(models.TaskSection).filter(models.TaskSection.project_id == project.id).all()
             if s.custom), key=lambda s: (s.position or 0, s.created_at or "")) if project is not None else []
        for s in self.section_rows:
            self.sections.setdefault(_norm(s.name), s)
        self.default_section = self.default_section_name = ""
        if body.section_id:
            if project is None:
                raise HTTPException(422, "A section needs a project. Pick a project or clear the section.")
            sec = next((s for s in self.section_rows if s.id == body.section_id), None)
            if sec is None:
                raise HTTPException(422, "That section is not in this project.")
            self.default_section, self.default_section_name = sec.id, sec.name
        # Personal tasks have no sections to file under or to make.
        self.create_sections = bool(body.create_sections) and project is not None
        self.new_sections: dict = {}     # norm name -> display name, in first-seen order
        self.new_options: dict = {}      # field id -> {norm label: label}
        self._projects: dict = {}        # project_of

    @property
    def verb(self) -> str:
        """"import" for a file, "add" for a pasted or typed list, "duplicate" for copies."""
        return {"file": "import", "copy": "duplicate"}.get(self.source, "add")

    def project_of(self, pid: str):
        """A live project by id, read once (copies)."""
        if pid not in self._projects:
            self._projects[pid] = self.db.query(models.TaskProject).filter(models.TaskProject.id == pid).first()
        return self._projects[pid]

    def may_add_option(self, f) -> bool:
        """A field's options are its definition: a manager's to change, and
        behind a company wall only a company's own field (a shared one
        reaches every company - Global Admins only), as Manage > Fields."""
        if not self.add_options or not is_manager(self.user):
            return False
        c = (getattr(f, "company_id", "") or "").strip()
        return self.scope is None or (bool(c) and c in self.scope)


# ── Parsing one row ──────────────────────────────────────────────────────────
class _Row:
    __slots__ = ("n", "index", "title", "description", "assignees", "dropped", "due", "start", "priority",
                 "status", "tags", "section_id", "section_new", "section_name", "parent_raw", "parent",
                 "values", "new_opts", "errors", "warnings", "depth", "task", "task_id", "copy")

    def __init__(self, n: int, index: int):
        self.n, self.index = n, index
        self.title = self.description = self.due = self.start = ""
        self.priority, self.status = "medium", "not_started"
        self.assignees, self.dropped, self.tags = [], [], []
        self.section_id = self.section_new = self.section_name = ""
        self.parent_raw, self.parent = "", None
        self.values: dict = {}
        self.new_opts: set = set()   # (field id, option key) this row needs added
        self.errors, self.warnings = [], []
        self.depth = 0
        self.task = None
        self.copy = None    # a copy's own fields, access level and main task (_copy_rows)
        self.task_id = ""   # kept apart from `task`: reading the row after the commit re-SELECTs it


def _parse_row(ctx: _Context, raw: dict, index: int) -> _Row:
    try:
        n = int(raw.get("row") or 0)
    except (TypeError, ValueError, OverflowError):   # "abc", NaN, Infinity
        n = 0
    r = _Row(n if n > 0 else index + 2, index)

    title = _cell(raw.get("title"))
    if not title:
        r.errors.append("Title is required.")
    elif len(title) > MAX_TITLE:
        r.errors.append(f"Title is longer than {MAX_TITLE} characters.")
    r.title = title[:MAX_TITLE]

    desc = _cell(raw.get("description"))
    if len(desc) > MAX_TEXT:
        r.warnings.append(f"Description was cut to {MAX_TEXT:,} characters.")
        desc = desc[:MAX_TEXT]
    r.description = _as_html(desc)

    for key, label, attr in (("due", "Due date", "due"), ("start", "Start date", "start")):
        iso, ok = parse_import_date(raw.get(key))
        if not ok:
            r.errors.append(f"{label} \"{_cell(raw.get(key))}\" is not a date - use MM/DD/YYYY.")
        elif has_two_digit_year(raw.get(key)):
            r.warnings.append(f"{label} \"{_cell(raw.get(key))}\" has a two-digit year - read as {task_due.us_date(iso)}.")
        setattr(r, attr, iso)
    if r.start and r.due and r.start > r.due:
        r.warnings.append("Start date is after the due date.")

    pr = _cell(raw.get("priority"))
    if pr:
        hit = _PRIORITY_SYNONYMS.get(_norm(pr))
        if hit:
            r.priority = hit
        else:
            r.warnings.append(f"Priority \"{pr}\" is not one of Low, Medium, High, Urgent - set to Medium.")

    st = _cell(raw.get("status"))
    if st:
        hit = ctx.statuses.get(_norm(st)) or ctx.status_synonyms.get(_norm(st))
        if hit:
            r.status = hit
        else:
            r.warnings.append(f"Status \"{st}\" is not a status{ctx.here} - set to Not Started.")

    seen = set()
    for who in _split(_cell(raw.get("assignees"))):
        email, why = ctx.people.resolve(who)
        if email:
            if email not in seen:
                seen.add(email)
                r.assignees.append(email)
        else:
            r.dropped.append({"email": who.lower() if "@" in who else who, "reason": why})
            r.warnings.append(f"Assignee \"{who}\" {why} - left off.")

    # Labels by their key (task_labels: "Q4  launch" is "Q4 launch"), each
    # cut to the label length the save then holds them to - with a warning,
    # and a second one when two DIFFERENT long labels come out the same once
    # cut (they are kept once; nothing is merged without saying so).
    tags, tag_seen = [], {}
    for full in _split(_cell(raw.get("tags"))):
        whole = task_labels.clean_name(full)
        tag = whole[:task_labels.MAX_NAME].rstrip()
        if not tag:
            continue
        key = task_labels.label_key(tag)
        if tag != whole:
            r.warnings.append(f"Label \"{tag}...\" was cut to {task_labels.MAX_NAME} characters.")
        if key in tag_seen:
            if task_labels.label_key(tag_seen[key]) != task_labels.label_key(whole):
                r.warnings.append(f"Labels \"{tag_seen[key]}\" and \"{whole}\" are the same once cut to "
                                  f"{task_labels.MAX_NAME} characters - kept once as \"{tag}\".")
            continue
        tag_seen[key] = whole
        tags.append(tag)
    if len(tags) > MAX_TAGS:
        r.warnings.append(f"Only the first {MAX_TAGS} tags were kept.")
        tags = tags[:MAX_TAGS]
    r.tags = tags

    sec = _cell(raw.get("section"))
    if sec and ctx.project is None:
        r.warnings.append(f"Section \"{sec}\" was ignored - these tasks are not in a project.")
    elif sec:
        hit = ctx.sections.get(_norm(sec))
        if hit is not None:
            r.section_id, r.section_name = hit.id, hit.name
        elif ctx.create_sections:
            r.section_new, r.section_name = _norm(sec), sec[:200]
            ctx.new_sections.setdefault(_norm(sec), sec[:200])
        else:
            r.warnings.append(f"Section \"{sec}\" is not in this project - "
                              + ("filed under the default section." if ctx.default_section else "left without a section."))
    if not r.section_id and not r.section_new and ctx.default_section:
        r.section_id, r.section_name = ctx.default_section, ctx.default_section_name

    r.parent_raw = _cell(raw.get("parent"))

    custom = raw.get("custom") if isinstance(raw.get("custom"), dict) else {}
    for fid, value in custom.items():
        f = ctx.fields.get(fid)
        if f is None:
            r.warnings.append(f"A column was mapped to a field {'this project does not have' if ctx.project is not None else 'that does not apply'} - ignored.")
            continue
        _parse_field(ctx, r, f, value)
    return r


def _copy_rows(ctx: _Context, ids) -> list[_Row]:
    """One row per task to copy (Duplicate in the batch bar). What a copy
    keeps is what the task sheet's Duplicate keeps (lib.js duplicateTaskData):
    what the task IS, in its own place - never its comments, files, history,
    time or repeat rule. The checks are create_task's for a task made there by
    hand; one that fails them is a row error and the others are still copied."""
    from routers.tasks import _require_destination_projects
    db, user = ctx.db, ctx.user
    ids = [str(i) for i in dict.fromkeys(ids) if i]
    found = {t.id: t for t in db.query(models.Task).filter(models.Task.id.in_(ids)).all()}
    mains = {t.parent_task_id for t in found.values() if t.parent_task_id}
    mains = {t.id: t for t in db.query(models.Task).filter(models.Task.id.in_(mains)).all()} if mains else {}
    inside = {t.id for t in wall_tasks(db, user, [*found.values(), *mains.values()], scope=ctx.scope)}
    visible = None if is_manager(user) else visible_project_ids(db, user)
    parents = None if is_manager(user) else ParentSight(db, list(found.values()), user=user)
    homes: dict = {}     # main task id -> its project
    refused: dict = {}   # project id -> why nothing may be added to it ("" = it may)

    def may_see(t) -> bool:
        return t.id in inside and task_visible_to(db, user, t, visible, parents)

    def why_not(check, key) -> str:
        if key not in refused:
            try:
                check()
                refused[key] = ""
            except HTTPException as e:
                refused[key] = str(e.detail)
        return refused[key]

    out = []
    for i, tid in enumerate(ids):
        t, r = found.get(tid), _Row(i + 1, i)
        out.append(r)
        if t is None or not may_see(t):
            r.errors.append("Task not found.")
            continue
        main = mains.get(t.parent_task_id) if t.parent_task_id else None
        r.title = f"{t.title or ''} (copy)"
        if t.parent_task_id and (main is None or not may_see(main)):
            r.errors.append("Its main task is not there to copy it under.")
            continue
        project = ctx.project_of(t.project_id) if t.project_id else None
        if t.project_id and project is None:
            r.errors.append("Its project is not there to copy it into.")
            continue
        if project is None and main is not None:
            if main.id not in homes:
                homes[main.id] = project_for_task(db, main)
            project = homes[main.id]
        if user.get("external") and main is not None and not t.project_id:
            # As create_task: a guest's way in is the task they are on.
            why = why_not(lambda p=project: require_project_role(db, user, p, "editor"), ("main", main.id))
        else:
            why = why_not(lambda p=project: require_project_access(db, user, p, "editor"), project.id if project else "")
        for pid in t.project_ids or []:
            why = why or why_not(lambda p=pid: _require_destination_projects(db, user, [p]), ("also", pid))
        if why:
            r.errors.append(why)
            continue
        if t.project_id and main is None:
            missing = missing_required_fields(
                db, t.project_id, coerce_custom_field_values(db, t.custom_field_values, defs=ctx.defs),
                task_company=ctx.company_id, fields=ctx.all_fields)
            if missing:
                r.errors.append(f"{', '.join(f.name for f in missing)} {'is' if len(missing) == 1 else 'are'} "
                                "required in this project.")
                continue
        # A finished, missed or repeating task's copy starts over.
        r.status = "not_started" if (t.completed or t.status in ("recurring", "missed", "completed")) else (
            t.status or "not_started")
        r.description, r.priority = t.description or "", t.priority or "medium"
        r.due, r.start, r.tags = t.due_on or "", t.start_on or "", list(t.tags or [])
        r.section_id, r.values = t.section_id or "", dict(t.custom_field_values or {})
        keep: dict = {}
        for key, emails in (("assignees", task_assignees(t)), ("followers", t.follower_emails or [])):
            keep[key] = []
            for who in emails:
                email, why = ctx.people.resolve(who)
                if email:
                    keep[key].append(email)
                elif who and who not in [d["email"] for d in r.dropped]:
                    r.dropped.append({"email": who, "reason": why})
        r.assignees = keep["assignees"]
        # Never wider than what it was copied from. One that is private only
        # because of its main task leaves it to that, as a new subtask does.
        own = (t.access_level or "org") != "org" and not (t.narrowed_by and t.narrowed_by == t.parent_task_id)
        r.copy = {
            "main": main,
            "level": t.access_level if own else ((project.access_level if project is not None else "") or "org"),
            "data": {"project_id": t.project_id or "", "project_ids": list(t.project_ids or []),
                     "team_id": t.team_id or "", "section_id": t.section_id or "", "type": t.type or "task",
                     "parent_task_id": t.parent_task_id or "", "owner_email": t.owner_email or "",
                     "follower_emails": keep["followers"], "estimate_hours": t.estimate_hours,
                     "is_milestone": bool(t.is_milestone), "card_preview": t.card_preview or "",
                     # A subtask left out of the next occurrence stays left out.
                     "recurrence": {"skip": True} if t.parent_task_id and (t.recurrence or {}).get("skip") else None},
        }
    return out


def _parse_field(ctx: _Context, r: _Row, f, value) -> None:
    text = _cell(value)
    if not text:
        return
    name = f.name or "Field"
    if f.read_only:
        r.warnings.append(f"{name} is read-only - value ignored.")
        return
    kind = (f.type or "text").lower()
    if kind == "number":
        try:
            n = float(re.sub(r"[,$\s]", "", text))
        except ValueError:
            n = math.nan
        # NaN and Infinity parse as floats but are not numbers anyone meant,
        # and Postgres's JSON refuses them - the whole import would 500.
        if not math.isfinite(n):
            r.warnings.append(f"{name} \"{text}\" is not a number - left empty.")
            return
        r.values[f.id] = int(n) if n.is_integer() else n
    elif kind == "date":
        iso, ok = parse_import_date(value)
        if not ok:
            r.warnings.append(f"{name} \"{text}\" is not a date - left empty.")
            return
        if has_two_digit_year(value):
            r.warnings.append(f"{name} \"{text}\" has a two-digit year - read as {task_due.us_date(iso)}.")
        r.values[f.id] = iso
    elif kind == "checkbox":
        low = text.strip().lower()
        if low in _TRUE:
            r.values[f.id] = True
        elif low in _FALSE:
            r.values[f.id] = False
        else:
            r.warnings.append(f"{name} \"{text}\" is not Yes or No - left empty.")
    elif kind in ("select", "multiselect"):
        # The id, never the name: a renamed option keeps its old id, which can
        # be another option's name now.
        options = {_norm(o["label"]): o["id"] for o in normalize_field_options(f.options or [])}
        picked = []
        for label in ([text] if kind == "select" else _split(text)):
            hit = options.get(_norm(label))
            if hit is None:
                pending = ctx.new_options.get(f.id, {})
                if _norm(label) in pending or ctx.may_add_option(f):
                    hit = pending.setdefault(_norm(label), label[:200])
                    ctx.new_options[f.id] = pending
                    r.new_opts.add((f.id, _norm(label)))
                else:
                    why = (" - only a Super Administrator can add options to a field shared by every company"
                           if ctx.add_options else "")
                    r.warnings.append(f"{name} \"{label}\" is not an option{why} - left empty.")
                    continue
            if hit not in picked:
                picked.append(hit)
        if picked:
            r.values[f.id] = picked[0] if kind == "select" else picked
    elif kind == "people":
        emails = []
        for who in _split(text):
            email, why = ctx.people.resolve(who)
            if email:
                emails.append(email)
            else:
                r.warnings.append(f"{name}: \"{who}\" {why} - left off.")
        if emails:
            r.values[f.id] = sorted(set(emails))
    else:
        r.values[f.id] = text[:MAX_TEXT]


# ── Parents ──────────────────────────────────────────────────────────────────
_ROW_REF = re.compile(r"^(?:row\s*)?#?\s*(\d+)$", re.I)


def _resolve_parents(rows: list[_Row], by_row_first: bool = False) -> None:
    """`by_row_first` (a pasted or typed list, Oct 31 2026): the browser
    always names a parent by its ROW NUMBER, so a line whose title happens to
    be a bare number ("1") must never be taken for it - the row reference is
    tried first and a title only when nothing matches. A file keeps the old
    order (a title first, then a row number), as its wizard documents."""
    by_title: dict = {}
    for r in rows:
        if r.title:
            by_title.setdefault(_norm(r.title), []).append(r)
    by_n = {r.n: r for r in rows}
    for r in rows:
        if not r.parent_raw:
            continue
        if by_row_first:
            hit = _ROW_REF.match(r.parent_raw)
            target = by_n.get(int(hit.group(1))) if hit else None
            if target is not None and target is not r:
                r.parent = target
                continue
        cands = [x for x in by_title.get(_norm(r.parent_raw), []) if x is not r]
        if len(cands) > 1:
            r.errors.append(f"Parent \"{r.parent_raw}\" matches more than one row - use its row number.")
            continue
        if cands:
            r.parent = cands[0]
            continue
        hit = _ROW_REF.match(r.parent_raw)
        target = by_n.get(int(hit.group(1))) if hit else None
        if target is None:
            r.errors.append(f"Parent \"{r.parent_raw}\" is not a row in this {'file' if not by_row_first else 'list'}.")
        elif target is r:
            r.errors.append("A task cannot be its own parent.")
        else:
            r.parent = target
    # Loops (A under B under A) and depth.
    for r in rows:
        seen, cur, depth = {id(r)}, r.parent, 0
        while cur is not None:
            if id(cur) in seen:
                r.errors.append("Parent rows form a loop.")
                break
            seen.add(id(cur))
            depth += 1
            cur = cur.parent
        r.depth = depth
        if depth > MAX_SUBTASK_DEPTH and not r.errors:
            r.errors.append(f"Subtasks can nest at most {MAX_SUBTASK_DEPTH} levels deep.")


def _skip_orphans(rows: list[_Row]) -> None:
    """A row under a row that will not be created is not created either -
    after every other check, so a parent skipped for any reason counts."""
    changed = True
    while changed:
        changed = False
        for r in rows:
            if r.parent is not None and r.parent.errors and not any(e.startswith("Parent row") for e in r.errors):
                r.errors.append(f"Parent row {r.parent.n} is not being imported.")
                changed = True


def _check_required(ctx: _Context, rows: list[_Row]) -> None:
    """A project's required custom fields, judged as create_task judges
    them: top-level rows only, a company's own field binds only its tasks."""
    if ctx.project is None:
        return   # a task with no project has no project to require anything (create_task)
    for r in rows:
        if r.parent is not None or r.errors:
            continue
        values = _assume_options(ctx, r.values)
        missing = missing_required_fields(ctx.db, ctx.project.id, values, task_company=ctx.company_id,
                                          fields=ctx.all_fields)
        if missing:
            names = ", ".join(f.name for f in missing)
            r.errors.append(f"{names} {'is' if len(missing) == 1 else 'are'} required in this project.")


def _check_punch(ctx: _Context, rows: list[_Row]) -> None:
    """A row for a construction job's punch list keeps its rules, as a typed
    task does (construction_tasks.guard_new_task): never born Done or Verified."""
    if ctx.project is None:
        return
    import construction_tasks
    for r in rows:
        if r.errors or r.parent is not None or not r.section_id or r.status == "not_started":
            continue
        try:
            construction_tasks.guard_new_task(ctx.db, ctx.user, ctx.project_id, r.section_id, r.status)
        except HTTPException as e:
            r.errors.append(str(e.detail))


def _assume_options(ctx: _Context, values: dict) -> dict:
    """The values as they will be stored, counting options this import adds
    as present (they are added before the tasks are made)."""
    out = coerce_custom_field_values(ctx.db, values, defs=ctx.defs)
    for fid, v in values.items():
        if fid not in out and fid in ctx.new_options and v not in ("", None, []):
            out[fid] = v
    return out


# ── The report ───────────────────────────────────────────────────────────────
def _row_report(r: _Row) -> dict:
    return {
        "row": r.n, "title": r.title, "parentRow": r.parent.n if r.parent is not None else None,
        "depth": r.depth, "status": r.status, "priority": r.priority,
        "dueOn": r.due, "startOn": r.start, "assignees": r.assignees, "tags": r.tags,
        "section": r.section_name, "newSection": bool(r.section_new),
        "errors": r.errors, "warnings": r.warnings,
    }


def _dropped(rows: list[_Row]) -> list:
    return [{**d, "row": r.n} for r in rows for d in r.dropped]


# ── Entry point ──────────────────────────────────────────────────────────────
def run_import(db: Session, user: dict, body, defer=None) -> dict:
    """Dry run (`body.dry_run`) or the real thing. `defer` is the request's
    BackgroundTasks.add_task, for the batched assignment emails."""
    ctx = _Context(db, user, body)
    if ctx.source == "copy":
        rows = _copy_rows(ctx, body.copy_ids)
    else:
        rows = [_parse_row(ctx, raw if isinstance(raw, dict) else {}, i) for i, raw in enumerate(body.rows)]
    _resolve_parents(rows, by_row_first=ctx.source != "file")
    _check_required(ctx, rows)
    _check_punch(ctx, rows)
    _skip_orphans(rows)
    good = [r for r in rows if not r.errors]
    bad = [r for r in rows if r.errors]
    # Only what the rows being created use: a section or option named only
    # by a skipped row is not made.
    used_sections = {r.section_new for r in good if r.section_new}
    wanted = {key for r in good for key in r.new_opts}
    used_options = {fid: {k: v for k, v in opts.items() if (fid, k) in wanted}
                    for fid, opts in ctx.new_options.items()}
    used_options = {fid: opts for fid, opts in used_options.items() if opts}
    new_sections = [name for key, name in ctx.new_sections.items() if key in used_sections]
    new_options = [{"fieldId": fid, "field": ctx.fields[fid].name, "label": label}
                   for fid, opts in used_options.items() for label in opts.values()]
    report = {
        "dryRun": bool(body.dry_run), "total": len(rows), "valid": len(good), "skipped": len(bad),
        "rows": [_row_report(r) for r in rows],
        "errors": [{"row": r.n, "title": r.title, "errors": r.errors} for r in bad],
        "droppedPeople": _dropped(good),
        "newSections": new_sections, "newOptions": new_options,
    }
    if body.dry_run:
        return report
    # The repeat guard: one keyed activity row per import id - the project's
    # "imported N tasks" row, or for a personal list (no project, Oct 31
    # 2026) the actor's own "added N tasks" row. A POST that timed out after
    # the server committed, then clicked again with the same id, would
    # otherwise write every personal task twice.
    import_key = _import_key(ctx.project.id if ctx.project is not None else f"personal:{ctx.actor}",
                             getattr(body, "import_id", "") or "")
    if ctx.project is not None:
        repeat = ("This file was already imported into this project. Check the project before importing it again."
                  if ctx.source == "file" else
                  "This list was already added to this project. Check the project before adding it again.")
        failed = f"The {ctx.verb} failed. Check the project before trying again."
    else:
        repeat = "This list was already added. Check your tasks before adding it again."
        failed = f"The {ctx.verb} failed. Check your tasks before trying again."
    if ctx.source == "copy":
        repeat = "These copies were already made. Check your tasks before duplicating them again."
        failed = "The tasks could not be duplicated. Check your tasks before trying again."
    if import_key and db.get(models.TaskActivity, import_key) is not None:
        raise HTTPException(409, repeat)
    if not good and ctx.source == "copy":
        raise HTTPException(422, f"Nothing was duplicated. {bad[0].title or 'A task'}: {bad[0].errors[0]}")
    if not good:
        raise HTTPException(422, f"Every row has an error, so nothing was {ctx.verb}ed. Fix the {ctx.noun} and try again.")
    try:
        # The workflow events (one per task) are held and written as one
        # insert just before _create's commit, never one per row.
        with wf_batched(db):
            made = _create(ctx, body, good, used_sections, used_options, import_key)
    except HTTPException:
        db.rollback()
        raise
    except IntegrityError:
        db.rollback()
        if import_key and db.get(models.TaskActivity, import_key) is not None:
            # The same import committed first (a double click, a retry).
            raise HTTPException(409, repeat)
        log.exception("task import failed")
        raise HTTPException(500, failed)
    except Exception:
        db.rollback()
        log.exception("task import failed")
        raise HTTPException(500, failed)
    if made["announce"]:
        made["announce"](defer)
    notify = bool(body.notify_assignees)
    # What the 'created' rules asked for once the rows exist (see the
    # docstring): rule emails only when notifying, comments silently, and a
    # rule-made task's people collected into `assigned` so they are told
    # once, with the import's own assignments.
    assigned: dict = {who: list(ids) for who, ids in made["assigned"].items()}
    for auto in made["autos"]:
        task_automation.run_after_commit(db, auto, defer, notify=notify, assigned=assigned)
    if notify and assigned:
        try:
            _ring_assignment_bells(db, ctx.project, assigned)
        except Exception:
            db.rollback()
            log.exception("import assignment bells failed")
        if defer is not None:
            defer(_queue_assignment_mail, ctx.actor, assigned)
    # Copies can land in several projects: each one's followers hear once.
    projects = ([ctx.project] if ctx.project is not None
                else [ctx.project_of(pid) for pid in sorted({r.copy["data"]["project_id"] for r in good if r.copy})])
    for project in projects if notify else ():
        if project is None or not project.follower_emails:
            continue
        here = [r for r in good if not r.copy or r.copy["data"]["project_id"] == project.id]
        # The project's followers: one grouped notice for the whole import.
        # About one imported top-level task (an open one when there is one:
        # a batched follower email about a completed task is dropped).
        top = [r.task_id for r in sorted(here, key=lambda r: ((r.status or "") == "completed", r.index))
               if r.parent is None]
        if top:
            import task_notify as _mail   # the module (task_notify here is the bell helper)
            # Whoever already got the import's assignment notice is not told
            # twice (the regular follower events skip assignees the same way).
            (defer or (lambda fn, *a, **k: fn(*a, **k)))(
                _mail.notify_project_import, project.id, top[0], ctx.actor, len(here),
                skip=sorted(assigned))
    fire_task_event("", "bulk")
    return {
        "dryRun": False, "created": len(good), "skipped": len(bad), "errors": report["errors"],
        "droppedPeople": report["droppedPeople"], "newSections": new_sections, "newOptions": new_options,
        "taskIds": [r.task_id for r in good], "topLevelIds": [r.task_id for r in good if r.parent is None],
        "projectId": ctx.project_id,
    }


class _Placeholders:
    """The stand-in codes one import builds its rows with. A random token per
    import, so text a person typed into the file ("see [[import-code-0]]")
    can never look like one, and only the columns that copy a task's code
    are ever touched."""

    def __init__(self):
        self.token = uuid.uuid4().hex
        self.re = re.compile(r"\[\[import-code-" + self.token + r"-(\d+)\]\]")

    def code(self, i: int) -> str:
        return f"[[import-code-{self.token}-{i}]]"

    def swap(self, db: Session, codes: list[str]) -> None:
        """Every pending row's placeholder -> its real code: Task.code, and
        the copies made of it - activity rows (entity_code, and detail for
        safety) and automation run rows (task_code). An index past the codes
        handed out is left as it is rather than failing the import."""
        def fix(v):
            if not isinstance(v, str) or self.token not in v:
                return v
            return self.re.sub(lambda m: codes[int(m.group(1))] if int(m.group(1)) < len(codes) else m.group(0), v)
        columns = {models.Task: ("code",), models.TaskActivity: ("entity_code", "detail"),
                   models.TaskAutomationRun: ("task_code",)}
        for obj in list(db.new):
            for key in columns.get(type(obj), ()):
                val = getattr(obj, key, None)
                new = fix(val)
                if new != val:
                    setattr(obj, key, new)
        # The workflow events held for this import copied the code too.
        for ev in wf_buffered() or ():
            payload = ev.get("payload") or {}
            subject = payload.get("subject")
            if isinstance(subject, dict) and "code" in subject:
                subject["code"] = fix(subject["code"])
            if "subjectLabel" in payload:
                payload["subjectLabel"] = fix(payload["subjectLabel"])


def _import_key(scope: str, import_id: str) -> str:
    """The id of the one activity row for one import - the project's
    "imported N tasks" row (`scope` = the project id), or for a personal list
    the actor's own row (`scope` = "personal:<email>") - derived, so the
    primary key itself refuses a second commit of it."""
    iid = (import_id or "").strip()[:100]
    if not iid:
        return ""
    return str(uuid.uuid5(uuid.NAMESPACE_URL, f"nexus-task-import:{scope}:{iid}"))


def _create(ctx: _Context, body, good: list[_Row], used_sections: set, used_options: dict,
            import_key: str = "") -> dict:
    """Everything in one transaction; the caller rolls back on any raise."""
    from routers.tasks import (TaskCreate, _new_task_row, _follow_as_actor, validate_task_payload,
                               _apply_completion, _resolve_completed, _auto_gates, _announce_auto_moves,
                               _lock_task_rows, _narrow_to_parent)
    import code_sequence
    db, user, actor, now = ctx.db, ctx.user, ctx.actor, now_iso()
    project = ctx.project
    if project is not None:
        # Its row is written at the end, and it must still be there: one binned
        # while the rows were being read is refused (delete_project locks it).
        db.refresh(project, with_for_update=True)
        if project.deleted_at:
            raise HTTPException(404, "Project not found")

    # Sections first, after the project's last one. A personal list has no
    # project to hold one (_parse_row never asks for one without a project).
    section_ids = {}
    pos = max([s.position or 0 for s in ctx.section_rows] or [0])
    for key, name in (ctx.new_sections.items() if project is not None else ()):
        if key not in used_sections:
            continue
        pos += 1
        sec = models.TaskSection(id=gen_id(), project_id=ctx.project_id, name=name, position=pos,
                                 created_at=now, custom=True)
        db.add(sec)
        section_ids[key] = sec.id

    # Options next, so coercion below reads them as real options. A new list:
    # the JSON column only notices a reassignment.
    # The field row is locked and re-read first: a manager editing the same
    # field's options meanwhile would otherwise lose their edit or ours.
    for fid, opts in used_options.items():
        if not opts:
            continue
        f = (db.query(models.TaskCustomField).filter(models.TaskCustomField.id == fid)
             .populate_existing().with_for_update().first())
        if f is None:
            continue
        have = {_norm(o["label"]) for o in normalize_field_options(f.options or [])}
        add = [{"label": lbl} for key, lbl in opts.items() if key not in have]
        if add:
            f.options = normalize_field_options(list(f.options or []) + add)
        # The options this import adds were matched by name; store their ids.
        ids = {o["label"]: o["id"] for o in normalize_field_options(f.options or []) if o["label"] in opts.values()}
        for r in good:
            if any(f_id == fid for f_id, _ in r.new_opts):
                v = r.values[fid]
                r.values[fid] = [ids.get(x, x) for x in v] if isinstance(v, list) else ids.get(v, v)
        ctx.defs[fid] = f

    rules = task_automation._enabled_rules(db)
    auto_budget: dict = {}   # create_task caps for the whole import (task_automation.MAX_CREATES_PER_REQUEST)
    order = sorted(good, key=lambda r: (r.depth, r.index))
    base = time.time()
    placeholders = _Placeholders()
    assigned: dict = {}
    autos = []
    # A copied subtask joins its main task's list: those rows are locked first
    # and read again under the lock, as create_task does for one subtask.
    mains = {r.copy["main"].id: r.copy["main"] for r in order if r.copy and r.copy["main"] is not None}
    if mains:
        _lock_task_rows(db, list(mains))
        (db.query(models.Task).filter(models.Task.id.in_(list(mains))).populate_existing().all())
    for i, r in enumerate(order):
        tid = gen_id()
        parent = r.copy["main"] if r.copy else (r.parent.task if r.parent is not None else None)
        data = {
            "title": r.title, "description": r.description, "type": "task",
            "status": r.status, "priority": r.priority,
            # File order is the manual order, after everything already there.
            "position": base + r.index * 0.001,
            "project_id": ctx.project_id,
            "section_id": "" if parent is not None else (section_ids.get(r.section_new) or r.section_id or ""),
            "parent_task_id": parent.id if parent is not None else "",
            "tags": list(r.tags), "start_on": r.start, "due_on": r.due,
            "assignee_emails": list(r.assignees), "follower_emails": [],
            "custom_field_values": dict(r.values),
        }
        level = ctx.access_level
        if r.copy:
            data.update(r.copy["data"])
            level = _narrow_to_parent(r.copy["level"], parent)
        # Same normalization a typed create gets (status is matched above,
        # against this project's own statuses).
        checked = {k: v for k, v in data.items() if k not in ("status", "parent_task_id")}
        try:
            validate_task_payload(db, checked)
        except HTTPException as e:
            raise HTTPException(422, f"Row {r.n}: {e.detail}")
        data.update({k: checked[k] for k in ("tags", "assignee_emails", "follower_emails")})
        t = _new_task_row(db, TaskCreate(**data), tid=tid, code=placeholders.code(i), company_id=ctx.company_id,
                          access_level=level, user=user, now=now, field_defs=ctx.defs)
        if r.copy and level != r.copy["level"]:
            t.narrowed_by = parent.id   # private because of its main task (_create_task)
        set_task_assignees(t, data["assignee_emails"])
        _follow_as_actor(t, actor)
        task_due.init_due(t, actor)
        db.add(t)
        if parent is not None:
            parent.subtask_ids = list(parent.subtask_ids or []) + [tid]
            parent.modified_at = now
        t.activity_ids = [log_activity(db, type="created", actor_email=actor, entity_id=tid,
                                       entity_code=t.code, entity_title=t.title,
                                       detail="created this task")]
        note_dropped_people(db, t, r.dropped, actor)
        # The 'created' rules, per task, exactly as create_task runs them -
        # against one load of the rules.
        before = task_automation.snapshot(t)
        auto = task_automation.run_for_change(db, t, event="created", before=before, rules=rules,
                                                 actor=actor, budget=auto_budget)
        if "status" in auto.changed:
            _apply_completion(t, _resolve_completed({"status": auto.changed["status"]}, bool(t.completed)),
                              bool(t.completed))
        if "due_on" in auto.changed:
            task_due.record_due_change(db, t, before["due_on"], t.due_on or "",
                                       actor=task_automation.AUTOMATION_ACTOR, source="automation")
        if auto.after_commit:
            autos.append(auto)
        r.task, r.task_id = t, tid
        if body.notify_assignees:
            for who in task_assignees(t):
                if who != actor:
                    assigned.setdefault(who, []).append(t)

    # The bells (one per person for the whole import) are rung by run_import
    # once the rules' after-commit work has run, so a task a rule makes for
    # the same person joins the same notice (_ring_assignment_bells).

    # One row for the lot, keyed on the import id (the repeat guard): the
    # project's, naming the file a file import came from - a pasted or typed
    # list (source "paste" / "typed", Oct 31 2026) was simply added, there is
    # no file to name. A personal list (no project) gets the actor's own row
    # instead (entity_kind "person"): it hangs off no activity_ids list, and
    # the Activity Log reads it as "<actor> added N tasks".
    count = f"{len(order)} task{'' if len(order) == 1 else 's'}"
    if ctx.source == "copy":
        detail = f"duplicated {count}"
    elif ctx.source in ("paste", "typed"):
        detail = f"added {count}"
    else:
        name = (body.file_name or "").strip()[:200] or "a file"
        detail = f"imported {count} from {name}"
    aid = import_key or gen_id()
    if project is not None:
        db.add(models.TaskActivity(
            id=aid, entity_kind="project", entity_id=project.id, entity_code=project.name,
            entity_title=project.name, type="imported", actor_email=actor, at=now_iso(), detail=detail))
        project.activity_ids = list(project.activity_ids or []) + [aid]
        project.modified_at = now
    else:
        db.add(models.TaskActivity(
            id=aid, entity_kind="person", entity_id=actor, entity_code="",
            entity_title=actor, type="imported", actor_email=actor, at=now_iso(), detail=detail))
    # The codes, last of all: the counter's row lock is held from here to
    # the commit just below, not while the rows above were built.
    placeholders.swap(db, code_sequence.next_task_codes(db, len(order)))
    # A main task that is scheduled automatically takes its dates from its
    # subtasks, the new copies included (create_task). After the swap: this
    # flushes.
    moves = []
    for main in mains.values():
        if task_schedule.is_auto(main):
            moves += task_schedule.reschedule_successors(db, main, actor=actor, can_edit=_auto_gates(db, user)[0])
    wf_write_buffered(db)
    # Ids taken before the commit expires the rows (each read after it would
    # re-SELECT its row).
    assigned_ids = {who: [t.id for t in tasks] for who, tasks in assigned.items()}
    db.commit()
    return {"assigned": assigned_ids, "autos": autos,
            "announce": (lambda defer: _announce_auto_moves(moves, actor, defer)) if moves else None}


def _ring_assignment_bells(db: Session, project, assigned: dict) -> None:
    """One bell per person for the whole import - its own rows and any task a
    'created' rule made for them - as a bulk assignment. `assigned` =
    {email: [task id]}. Commits."""
    ids = sorted({i for v in assigned.values() for i in v})
    tasks = {t.id: t for t in db.query(models.Task).filter(models.Task.id.in_(ids)).all()} if ids else {}
    for who, tids in assigned.items():
        mine = [tasks[i] for i in dict.fromkeys(tids) if i in tasks]
        if not mine:
            continue
        if len(mine) == 1:
            task_notify(db, kind="task_assigned", for_email=who, title="You Were Assigned a Task",
                        body=mine[0].title or "", task_id=mine[0].id,
                        nexus_action={"view": "tasks", "sub": "mine", "label": "View task"})
            continue
        # "In <Project>" only when every one of them is in it - a rule can
        # make its task in another project.
        if project is None:
            where = ""
        else:
            where = (f"In {project.name}: " if all((t.project_id or "") == project.id for t in mine)
                     else f"From the import into {project.name}: ")
        task_notify(db, kind="task_assigned", for_email=who,
                    title=f"You Were Assigned {len(mine)} Tasks",
                    body=where + ", ".join(x.title or "Untitled task" for x in mine[:5])
                         + (f" and {len(mine) - 5} more" if len(mine) > 5 else ""),
                    nexus_action={"view": "tasks", "sub": "mine", "label": "View tasks"})
    db.commit()


def _queue_assignment_mail(actor: str, assigned: dict) -> None:
    """After the response: one email per newly assigned person for the whole
    import (task_notify.queue_bulk_assignments) - batched, or sent at once
    when the company has batching off - on its own session, since the
    request's is closed by then."""
    import task_notify
    db = SessionLocal()
    try:
        ids = sorted({i for v in assigned.values() for i in v})
        tasks = {t.id: t for t in db.query(models.Task).filter(models.Task.id.in_(ids)).all()} if ids else {}
        task_notify.queue_bulk_assignments(
            db, actor, {who: [tasks[i] for i in v if i in tasks] for who, v in assigned.items()},
            send_now_if_instant=True)
    except Exception:
        log.exception("queueing import assignment mail failed")
    finally:
        db.close()
