"""Task table preferences - how ONE user arranges the columns of the Task
module's list views (order and width, per table).

Self-service only, no admin gate: every read and write is scoped to the
caller's own email, and nothing here widens what anyone can see - it only
records how they arrange columns of data they already have access to. The
same posture as link_layouts.py, and models.py's TaskTablePref docstring
carries the data-shape rationale.

Deliberately dumb about what a column IS. The client owns the column
vocabulary (it changes whenever a list gains a column), so an order is
stored as an opaque list of strings and validated only for shape and size.
A key that no longer exists is dropped by the client at read time, which is
what lets a retired column disappear without a migration here.
"""
import json
import logging
import re
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, ConfigDict
from sqlalchemy.orm import Session

from auth import get_current_user
from database import get_db
from models import TaskTablePref
from routers.task_my_day import _locked_row   # the one lock on a person's row

log = logging.getLogger("nexus.task_prefs")

router = APIRouter(prefix="/task-prefs", tags=["Task Prefs"], dependencies=[Depends(get_current_user)])

# Caps so a malformed or hostile client can't grow the document without bound.
# Comfortably above the widest list (the Task List with every custom field).
MAX_TABLES = 40
MAX_COLS = 200
MAX_KEY = 64
# motion / layout: one lowercase word, letters, digits, - and _ (<= MAX_KEY).
_WORD = re.compile(r"[a-z0-9_-]{1,%d}" % 32)
MIN_WIDTH, MAX_WIDTH = 40, 2000
# `data` is an opaque document the client owns (custom charts, the Home
# widget layout, per-project view choices - Oct 2026). Capped by serialized
# size so one person cannot grow their row without bound.
MAX_DATA_BYTES = 64 * 1024
# ...and the whole document, which every table on every page load fetches.
MAX_DOC_BYTES = 256 * 1024
# Column totals (Oct 22 2026): per project (or "_" off a project), which
# columns show a total and how. "none" is never stored - it is the absence.
MAX_TOTAL_SCOPES = 200
TOTAL_AGGS = ("sum", "avg", "min", "max", "count", "filled")
# The Board's layout off a project (Oct 22 2026; frontend/src/tasks/
# boardLayout.js): its swimlanes, its columns and the Card Previews switch.
# BOARD_COLUMNS is the ONE list of a Board's columns - a saved view's
# (task_config) and a project's default Board (task_projects) read it here.
BOARD_LANES = ("none", "assignee", "priority", "project", "label")
BOARD_COLUMNS = ("status", "section", "priority", "due")
CUSTOM_FIELD_PREFIX = "cf:"
# Show Subtasks, per view that has the switch.
SUBTASK_VIEWS = ("board", "timeline", "calendar", "workload")
# The table key the Tasks module keeps row-color settings under
# (frontend/src/tasks/rowColorState.js useRowColorPrefs).
ROW_COLORS_TABLE = "rowColors"
# Full Width, one true / false per module (Neil, 12/14/2026: the choice
# follows the ACCOUNT; frontend/src/components/FullScreenButton.jsx). The
# screen sends {"accounting": true} - a name this file did not know, so every
# choice was dropped and the table stored as {} (found 12/16/2026: Accounting
# opened wide on dev and narrow on production for the same person).
VIEW_SIZE_TABLE = "view-size"
MAX_SWITCHES = 60
# My Tasks' own Custom sections (SCREEN_NAMES below).
MAX_SECTIONS = 200
MAX_SECTION_NAME = 200
MAX_FILED = 2000
# What Reset Columns takes off a table (COLUMN_KEYS in tableCols.jsx).
COLUMN_KEYS = ("order", "widths", "hidden")


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _row(db: Session, email: str, lock: bool = False) -> TaskTablePref | None:
    q = db.query(TaskTablePref).filter(TaskTablePref.owner_email == email)
    if lock:   # as task_my_day._row: re-read under the lock, never trusted from before it
        q = q.with_for_update().populate_existing()
    return q.first()


class TablePrefIn(BaseModel):
    # Names this model does not list are KEPT on the body, for Full Width's
    # module switches (`_clean_switches`) and the screens' own settings
    # (`SCREEN_NAMES`). Any other is dropped by `_clean`, with a line in the log.
    model_config = ConfigDict(extra="allow")

    order:     list[str] | None = None
    widths:    dict[str, int] | None = None
    hidden:    list[str] | None = None   # columns this person has hidden
    collapsed: list[str] | None = None   # group sections they keep closed
    view:      str | None = None         # list | board | calendar | ...
    group:     str | None = None         # what the list is grouped by
    # {"key": ..., "dir": "asc"|"desc"}; the Approvals inbox's is one word.
    sort:      dict | str | None = None
    data:      dict | None = None        # opaque, client-owned (charts, Home layout, project views)
    # {scope: {"show": bool, "cols": {column: agg}}} - the totals row per
    # project (scope = project id, "_" for a list on no project).
    totals:    dict | None = None
    # {"lanes", "columns", "previews"} - the Board's layout (Oct 22 2026).
    board:     dict | None = None
    # {"board": bool, "timeline": bool, "calendar": bool, "workload": bool} -
    # Show Subtasks (Oct 22 2026).
    showSubtasks: dict | None = None
    # Single short words a screen remembers per person (Nov 1 2026): the left
    # navigation's motion strength (table "nav") and the Tickets desk's
    # layout, modal or pane (table "tickets-v3"). Opaque to the server, same
    # rules as `view` / `group`.
    motion:    str | None = None
    layout:    str | None = None


def _clean_board(raw: dict) -> dict:
    """The Board's layout: known lanes (or a custom field's key), known
    columns, a boolean switch. Anything else is dropped, and the board then
    falls back to its default for that part."""
    out: dict = {}
    lanes = str((raw or {}).get("lanes") or "").strip()
    if lanes in BOARD_LANES or (lanes.startswith(CUSTOM_FIELD_PREFIX) and len(lanes) <= MAX_KEY
                                 and len(lanes) > len(CUSTOM_FIELD_PREFIX)):
        out["lanes"] = lanes
    columns = str((raw or {}).get("columns") or "").strip()
    if columns in BOARD_COLUMNS:
        out["columns"] = columns
    if isinstance((raw or {}).get("previews"), bool):
        out["previews"] = raw["previews"]
    return out


def _clean_subtask_switches(raw: dict) -> dict:
    return {k: v for k, v in (raw or {}).items() if k in SUBTASK_VIEWS and isinstance(v, bool)}


def _clean_totals(raw: dict) -> dict:
    """Shape and size only, like everything else here: a scope or column key
    is an opaque short string, an aggregate one of TOTAL_AGGS. Anything else
    is dropped rather than refused."""
    out: dict = {}
    for scope, spec in list((raw or {}).items())[:MAX_TOTAL_SCOPES]:
        k = str(scope or "").strip()
        if not k or len(k) > MAX_KEY or not isinstance(spec, dict):
            continue
        cols = {}
        raw_cols = spec.get("cols") if isinstance(spec.get("cols"), dict) else {}
        for col, agg in list(raw_cols.items())[:MAX_COLS]:
            c = str(col or "").strip()
            a = str(agg or "").strip().lower()
            if c and len(c) <= MAX_KEY and a in TOTAL_AGGS:
                cols[c] = a
        show = bool(spec.get("show"))
        if show or cols:
            out[k] = {"show": show, "cols": cols}
    return out


def _clean_switches(raw: dict | None) -> dict:
    """Full Width's switches: a module's name (one lowercase word) and a real
    true or false. Anything else is dropped, like everywhere else here."""
    out: dict = {}
    for key, val in (raw or {}).items():
        if isinstance(key, str) and _WORD.fullmatch(key) and isinstance(val, bool):
            out[key] = val
        if len(out) >= MAX_SWITCHES:
            break
    return out


# ── Settings one screen keeps under a name of its own ───────────────────────
# Each cleaner answers what to store, or None for "not that kind of value".
def _switch(v):
    return v if isinstance(v, bool) else None


def _word_or_blank(v):
    """One lowercase word; '' is a real choice here ("the default")."""
    return v if isinstance(v, str) and (v == "" or _WORD.fullmatch(v)) else None


def _sections(v):
    """My Tasks' own Custom sections (frontend/src/tasks/customSections.js):
    their names in order, and which task is filed in which. Past the cap the
    tasks filed first go back to No Section, so an old list never stops a
    save."""
    if not isinstance(v, dict):
        return None
    out, ids = [], set()
    for sec in v.get("list") if isinstance(v.get("list"), list) else []:
        sid = str(sec.get("id") or "").strip() if isinstance(sec, dict) else ""
        name = str(sec.get("name") or "").strip()[:MAX_SECTION_NAME] if sid else ""
        if not name or len(sid) > MAX_KEY or sid in ids:
            continue
        ids.add(sid)
        out.append({"id": sid, "name": name})
        if len(out) >= MAX_SECTIONS:
            break
    raw = v.get("assign") if isinstance(v.get("assign"), dict) else {}
    assign = {t: sid for t, sid in raw.items() if t and len(t) <= MAX_KEY and isinstance(sid, str) and sid in ids}
    return {"list": out, "assign": dict(list(assign.items())[-MAX_FILED:])}


def _views(v):
    """Saved Property views: whole documents the client owns, like `data`."""
    if not isinstance(v, list):
        return None
    _check_size(v)
    return [x for x in v if isinstance(x, dict)]


def _weights(v):
    """The Program table's column widths, kept as weights."""
    if not isinstance(v, dict):
        return None
    return {k: w for k, w in list(v.items())[:MAX_COLS]
            if k and len(k) <= MAX_KEY and isinstance(w, (int, float)) and not isinstance(w, bool)
            and 0 < w <= MAX_WIDTH}


# (table, name): the names a screen passes to useTableValue that TablePrefIn
# does not list. A name missing here is dropped and lost at the next reload -
# test_task_prefs reads every call in frontend/src and fails on one.
SCREEN_NAMES = {
    ("mytasks", "customSections"): _sections,
    ("portfolios", "showUnassigned"): _switch,
    ("tickets-v3", "rows"): _word_or_blank,
    ("asset-portfolio", "mode"): _word_or_blank,
    ("asset-portfolio", "views"): _views,
    ("asset-overview", "scope"): _word_or_blank,
    ("approvals-inbox", "sort"): _word_or_blank,
    ("approvals-inbox", "groupBy"): _word_or_blank,
    ("approvals-inbox", "groupsStart"): _word_or_blank,
    ("construction-program", "colWidths"): _weights,
    ("documents", "ruler"): _switch,
    ("timesheet", "hideEmpty"): _switch,
}


def _check_size(doc) -> None:
    try:
        raw = json.dumps(doc)
    except (TypeError, ValueError):
        raise HTTPException(400, "data must be JSON")
    if len(raw.encode("utf-8")) > MAX_DATA_BYTES:
        raise HTTPException(400, "That is too much to save here")


def _clean_screen(table: str, body: TablePrefIn) -> dict:
    """The names this table's screen owns (SCREEN_NAMES), and a line in the log
    for each one nothing here keeps - twice now a dropped name read as saved
    until the person reloaded (Full Width, My Tasks' own sections)."""
    out: dict = {}
    sent = dict(body.model_extra or {})
    if isinstance(body.sort, str):
        sent["sort"] = body.sort
    for name, val in sent.items():
        if val is None:
            continue
        cleaner = SCREEN_NAMES.get((table, name))
        if cleaner is None and table == VIEW_SIZE_TABLE:
            continue   # Full Width's switches: _clean_switches decides
        kept = cleaner(val) if cleaner else None
        if kept is None:
            log.warning("[TaskPrefs] not kept: table %.64r, name %.64r (%s)", table, name, type(val).__name__)
        else:
            out[name] = kept
    return out


def _clean(body: TablePrefIn) -> dict:
    """Keep only what we can store safely. Anything out of range is dropped
    rather than rejected - a single bad width should not cost someone the
    reorder they just made."""
    out: dict = {}
    if body.order is not None:
        seen, order = set(), []
        for key in body.order:
            k = (key or "").strip()
            if k and len(k) <= MAX_KEY and k not in seen:
                seen.add(k)
                order.append(k)
            if len(order) >= MAX_COLS:
                break
        out["order"] = order
    # Both are opaque key lists, same rules as `order`: an empty list is a real
    # value (nothing hidden / nothing collapsed), NOT "unset" - that distinction
    # is what lets a person re-open a section that ships collapsed by default.
    for name, val in (("hidden", body.hidden), ("collapsed", body.collapsed)):
        if val is None:
            continue
        seen, keys = set(), []
        for key in val:
            k = (key or "").strip()
            if k and len(k) <= MAX_KEY and k not in seen:
                seen.add(k)
                keys.append(k)
            if len(keys) >= MAX_COLS:
                break
        out[name] = keys
    # The view/group/sort a person left the screen on. Short opaque strings -
    # the client owns both vocabularies, and an unknown value simply falls back
    # to that screen's default at read time.
    for name, val in (("view", body.view), ("group", body.group), ("motion", body.motion), ("layout", body.layout)):
        if val is None:
            continue
        v = (val or "").strip()
        if v and len(v) <= MAX_KEY and (name in ("view", "group") or _WORD.fullmatch(v)):
            out[name] = v
    if isinstance(body.sort, dict):
        key = str(body.sort.get("key", "")).strip()
        direction = str(body.sort.get("dir", "asc")).strip().lower()
        if key and len(key) <= MAX_KEY and direction in ("asc", "desc"):
            out["sort"] = {"key": key, "dir": direction}
    if body.data is not None:
        # Stored whole, replaced whole: the client sends the full document each
        # time, so a stale partial can never be merged over a newer one here.
        _check_size(body.data)
        out["data"] = body.data
    if body.totals is not None:
        out["totals"] = _clean_totals(body.totals)
    if body.board is not None:
        out["board"] = _clean_board(body.board)
    if body.showSubtasks is not None:
        out["showSubtasks"] = _clean_subtask_switches(body.showSubtasks)
    if body.widths is not None:
        widths = {}
        for key, val in list(body.widths.items())[:MAX_COLS]:
            k = (key or "").strip()
            if not k or len(k) > MAX_KEY:
                continue
            try:
                w = int(val)
            except (TypeError, ValueError):
                continue
            if MIN_WIDTH <= w <= MAX_WIDTH:
                widths[k] = w
        out["widths"] = widths
    return out


@router.get("")
def get_prefs(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Every table this user has arranged. Absent = they use the defaults,
    which is not an error - a person who has never dragged a column has no row."""
    row = _row(db, user["email"].lower())
    return {"prefs": (row.prefs or {}) if row else {}}


@router.put("/{table}")
def set_table_prefs(table: str, body: TablePrefIn,
                    user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    table = (table or "").strip()
    if not table or len(table) > MAX_KEY:
        raise HTTPException(400, "Invalid table id")
    # Locked: a save is read, changed and written back whole, so two at once
    # (one drag, one sort) would otherwise keep only the later one.
    row = _locked_row(db, user["email"].lower())
    prefs = dict(row.prefs or {})
    if table not in prefs and len(prefs) >= MAX_TABLES:
        raise HTTPException(400, "Too many saved table layouts")
    clean = {**_clean(body), **_clean_screen(table, body)}
    # The one document here that is not opaque: the person's own row-color
    # rules (Oct 22 2026), which My Tasks evaluates and the rule editor reads.
    # Same validator as a project's rules, so a hand-made PUT cannot store a
    # rule that would break either.
    if table == ROW_COLORS_TABLE and "data" in clean:
        from task_color_rules import clean_personal_settings
        clean["data"] = clean_personal_settings(db, user, clean["data"], (prefs.get(table) or {}).get("data"))
    if table == VIEW_SIZE_TABLE:
        clean.update(_clean_switches(body.model_extra))
    # Merged, not replaced: the width save and the order save are separate
    # calls, and a width write must not wipe the order the user just set.
    prefs[table] = {**prefs.get(table, {}), **clean}
    if len(json.dumps(prefs).encode("utf-8")) > MAX_DOC_BYTES:
        raise HTTPException(400, "Your saved layouts are too large to add to; reset some tables first")
    row.prefs = prefs           # reassigned, not mutated - JSON columns only
    row.updated_at = _now()     # detect a change when the object is replaced
    db.commit()
    return {"prefs": prefs}


@router.delete("/{table}")
def reset_table_prefs(table: str, user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Put ONE table back to its defaults."""
    row = _row(db, user["email"].lower(), lock=True)
    if not row:
        return {"prefs": {}}
    prefs = dict(row.prefs or {})
    prefs.pop((table or "").strip(), None)
    row.prefs = prefs
    row.updated_at = _now()
    db.commit()
    return {"prefs": prefs}


@router.post("/reset-columns")
def reset_columns(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """Reset Columns: every table's column order, widths and hidden columns go
    back to their defaults. Nothing else in the document is touched - it also
    holds Home's layout, charts, each project's view, saved searches, a
    person's own sections and other modules' settings."""
    row = _row(db, user["email"].lower(), lock=True)
    if not row:
        return {"prefs": {}}
    kept = {}
    for table, saved in (row.prefs or {}).items():
        rest = {k: v for k, v in saved.items() if k not in COLUMN_KEYS} if isinstance(saved, dict) else saved
        if rest:
            kept[table] = rest
    row.prefs = kept
    row.updated_at = _now()
    db.commit()
    return {"prefs": kept}


@router.delete("")
def reset_all_prefs(user: dict = Depends(get_current_user), db: Session = Depends(get_db)):
    """The same reset, under the call a browser tab opened before
    `/reset-columns` still makes. That tab then sends the rest of the document
    back table by table; keeping it here means nothing is lost when one of
    those does not land."""
    return reset_columns(user=user, db=db)
