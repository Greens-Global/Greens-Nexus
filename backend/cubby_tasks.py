"""Cubby tasks -> Nexus Tasks, and completions both ways (Neil, call of
10/30/2026 - "we have tasks on our side, we have tasks in Cubby, we have no
connection between these two pieces").

Cubby raises tasks of its own ("Remind Tenant of POI Obligation", "30th -
Final Collection Call") and managers add more by hand. Nobody sees them
without signing in to Cubby, so a person's workload was never in one place.
Now, after every 15-minute Cubby sync (cubby_sync.run_claimed calls
`after_sync` in the sync's own thread), each open Cubby task becomes ONE
Nexus task, linked by Cubby's task id (cubby_task_links; the task carries
`cubby_task_id`):

  * A task made in Nexus never goes to Cubby (Neil: "100 items will instantly
    pop in Cubby"). Only Cubby's own fields are refreshed from Cubby - title,
    description, due date, each only when CUBBY changed that field - and
    whatever Nexus adds (comments, files, subtasks, more people) stays here.
    A note typed on the task in Cubby (Sagar, 11/03/2026: "get the notes
    also") arrives as a comment stamped "[Cubby · Name · date]" from
    the warehouse's manager_notes (NOTES_LOOKBACK_DAYS back; append-only
    there, so an edit or delete in Cubby never follows), each once
    (link.note_ids); a note newer than the link bells the task's people
    like any comment, older ones land quietly. Nexus comments never go
    to Cubby.
  * WHAT CUBBY DID IS CUBBY'S. The tasks are created and refreshed AS the
    facility project's owner (a task needs a creator on its side of the
    company wall), but the owner is not put on the task as a collaborator
    and a date Cubby set or moved is recorded as Cubby's ("by Cubby (in
    Cubby)"), never as the owner's (Sagar, 11/03/2026: every Cubby task
    showed the owner as a collaborator and "date changed by" him).
  * WHERE it lands. A task assigned to people in Cubby goes to those people,
    in the facility's project. One assigned to a TEAM (every automation
    assigns "Operations") goes to EVERYONE on that team (Neil, 12/14/2026:
    "It should be assigned to a team ... everybody in ops can still pick it
    up"). The team is kept in Cubby only: its roster is read every sync, so
    adding someone there adds them here. Cubby's task rows do not name the
    team, so it is the one the automation's step with that title assigns
    (`_teams`, `team_for`); a team that cannot be read changes nobody.
    Someone who picks a team task up - makes themselves or one person the
    assignee in Nexus - keeps it: the sync never puts the team back, and the
    rest of the team stay on it as collaborators (`_team_follows`), with no
    email for it.
    A task assigned to nobody, or to someone with no Nexus account, goes to
    the facility's STORE MANAGER (Neil, 12/09/2026:
    "It should be assigned to a person by default also or it cannot be in
    nexus. I am ok with it selecting the SM by default"). The facility ->
    project and facility -> store manager maps are Settings > Operations >
    Cubby Tasks; a facility with no project, or a task with nobody to
    assign and no store manager picked, is skipped and counted, never
    guessed. Someone Cubby assigns later takes over from the store manager.
    A team's task, or one the store manager has only BY DEFAULT, sends no
    email or bell of its own
    (Sagar, 12/14/2026: one automation made 132 of them in a morning and each
    one mailed): the Daily Briefing lists them together, a line per store
    (`given_by_default`, daily_briefing.cubby_default_rows). Being mentioned
    or assigned a comment still emails, and so does a task someone assigns to
    a person in Nexus - to that person.
  * ITS NAME ends with the unit, "10th - Call Past Due Tenants - B123" (Neil,
    12/14/2026: a hundred tasks of one name are no help) - `named`. The link
    keeps Cubby's own title.
  * WHO MADE IT (Neil, 12/09/2026: "If a task is made from cubby from
    Miranda to Neil it should say created by Miranda ... If a task is made
    from cubby by the system it should say created by Cubby"). The task's
    creator is the Cubby staff member who made it (Cubby's
    manager_created_by, matched to a Nexus person by work email), else Cubby
    itself (cubby@nexus) - never the person the module runs as. Tasks
    linked before this are re-stamped on the next sync.
  * WHO CLOSED IT, AND WHEN (Sagar, 12/11/2026: a task Beth Takehana
    completed in Cubby on 11/16 read "Rajesh completed this task" in Nexus,
    at the sync's time). A task closed in Cubby is closed here in the name of
    the Cubby staff member who closed it (matched to a Nexus person by work
    email, else Cubby, with their name on the history line) and at Cubby's
    own time (the warehouse's completed_at / archived_at) - read from Cubby's
    event log, which names the person but not the task, so the match is by
    facility, unit, title, status and time and names nobody when it is not
    clear. A task's "created" line carries Cubby's own creation time, and an
    automation's task names the automation ("raised by the Mailbox
    automation"). Tasks closed before this were put right once
    (`repair_closed_once`).
  * MADE AND DONE BETWEEN TWO SYNCS (Neil, 12/10/2026: he needs each
    person's workload). A task made and completed in Cubby inside one
    15-minute window never reached the open list, so it never came here.
    The warehouse lists it: it now comes in already completed, by whoever
    completed it there, at Cubby's times, with no bell or email (step 3 of
    `_sync`). Completed only - an archived task was dismissed, not done -
    and only tasks Cubby made after this first ran (BETWEEN_SYNCS_MARK).
  * WHO. Cubby's API has no assignee. Cubby's reporting warehouse does
    (cubby_warehouse.task_rows: `assigned_managers` are staff NAMES, and the
    `managers` table maps a name to a work email) - read once per sync and
    matched to current Nexus people by work email. No warehouse key = no
    assignees, facility routing still works. Someone assigned in Cubby with
    no Nexus account is named in the task's history, never dropped silently.
  * DONE both ways, for Cubby tasks only. Closed in Cubby (it leaves Cubby's
    open list and Cubby says COMPLETED, or it was archived / deleted) ->
    closed here, with a history line saying so. Closed or reopened in Nexus,
    by ANY path (the drawer, a bulk edit, a board drag, an automation rule) ->
    the before_flush hook below queues it on the link and `push_pending`
    (cubby_task_push_loop, every minute) sends it to Cubby through
    ops_cubby_push.set_task_status - behind ITS OWN switch, "Close Tasks in
    Cubby", off by default (Visesh, Oct 20-21 2026: nothing is written to
    Cubby unless a switch under Settings says so; this is a second switch,
    never the rate-and-rent one), and the Manager-role key. Off: the queue
    waits, and Settings shows how many are waiting.
  * EDITS (Neil approved 11/12/2026; Sagar, 12/14/2026: description and due
    date, the title stays off for now). A Cubby task's description or due
    date changed in Nexus by any path is queued on the link and sent by
    `push_edits`, behind a third switch, "Send Edits to Cubby", off by
    default and production only (dev reads the same Cubby). Nothing edited
    while the switch is off is ever queued, so turning it on sends no
    backlog. The description goes as plain text. Cubby refuses a due date in
    the past and any edit to a closed task.

Every Nexus write goes through the Tasks module's own paths
(routers.tasks._create_task / update_task), so bells, history, workflows
events and automation rules behave exactly as for a person's change. The
tasks are created AS a person (the facility project's owner, else whoever
saved these settings): a task needs a creator on its side of the company
wall. Blocking I/O only - every public function here runs in a thread.
"""
from __future__ import annotations

import copy
import json
import re
import threading
import traceback
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone

from sqlalchemy import event, func, inspect

import job_switch

SETTINGS_KEY = "cubby_tasks"
LAST_RUN_KEY = "cubby_tasks.last_run"
JOB_KEY = "cubby_tasks"
AUDIT_ACTION = "cubby_tasks_settings_changed"
DEFAULTS = {"on": False, "closeInCubby": False, "editInCubby": False, "projects": {}, "managers": {}}
TAG = "Cubby"
AUTO_TAG = "Automated"
CUBBY_ACTOR = "cubby@nexus"            # the history actor for what Cubby did
WAREHOUSE_LOOKBACK_DAYS = 14           # completions older than this are found through the API
NOTES_LOOKBACK_DAYS = 14               # Cubby notes older than this never become comments
PUSH_MAX_ATTEMPTS = 12                 # a push Cubby keeps refusing stops after this many minutes
PUSH_EVERY_SEC = 60
PUSH_FIRST_DELAY_SEC = 240
EDIT_WORDS = {"description": "description", "due_on": "due date"}   # what Nexus may send; never the title
FROM_CUBBY = "_from_cubby"             # set on a Task instance while THIS module changes it
GONE = "GONE"                          # Cubby no longer returns the task at all

HOUR_SEC = 3600
CLOSE_MATCH_SEC = 120                  # an event this close to Cubby's completed_at (any whole-hour zone) is it
CLOSED_REPAIR_MARK = "cubby_tasks.closed_repaired_2026_12_11"
# When the sync first brought in tasks made and completed between two syncs
# (12/11/2026): only tasks Cubby made from then on come in that way.
BETWEEN_SYNCS_MARK = "cubby_tasks.closed_between_syncs_since"

_lock = threading.Lock()


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _utc(value) -> datetime | None:
    """An ISO time as an aware UTC datetime; a naive one is UTC (the
    warehouse's tasks stamps are). None for anything unreadable."""
    s = str(value or "").strip()
    if not s:
        return None
    try:
        d = datetime.fromisoformat(s.replace("Z", "+00:00"))
    except ValueError:
        return None
    return d.replace(tzinfo=timezone.utc) if d.tzinfo is None else d.astimezone(timezone.utc)


def _past_iso(value) -> str:
    """`value` as the history's time format, only when it is a real time
    already past; else ''."""
    d = _utc(value)
    return d.isoformat() if d is not None and d <= datetime.now(timezone.utc) else ""


class _Now:
    """BackgroundTasks' add_task for code running on a worker thread: run it
    now, and never let a mail or bell failure stop the sync. With `actor`,
    the task emails name THAT actor (Cubby) rather than the person the module
    runs as - "Rajesh Kadakia assigned you" was never true (12/09/2026).
    `quiet` drops the task emails and bells (a task that arrives already done).
    Every task email is held for the person's batch (`hold`): one Cubby
    automation makes dozens of tasks due the same day, and a task due today
    would otherwise mail at once, one email each (12/14/2026)."""
    def __init__(self, actor: str = "", quiet: bool = False):
        self.actor = actor
        self.quiet = quiet

    def add_task(self, fn, *args, **kwargs):
        if self.quiet and getattr(fn, "__name__", "") == "notify_task_event":
            return
        if self.actor and getattr(fn, "__name__", "") == "notify_task_event" and len(args) >= 3:
            args = (args[0], args[1], self.actor, *args[3:])
        if getattr(fn, "__name__", "") == "notify_task_event":
            kwargs = {**kwargs, "hold": True}
        try:
            fn(*args, **kwargs)
        except Exception as e:  # noqa: BLE001
            print(f"[cubby-tasks] after-commit step {getattr(fn, '__name__', fn)} failed: {type(e).__name__}")


# ── Settings ─────────────────────────────────────────────────────────────────

def _load(db) -> dict:
    import models
    row = db.query(models.NexusSetting).filter(models.NexusSetting.key == SETTINGS_KEY).first()
    cfg = copy.deepcopy(DEFAULTS)
    meta = {"updatedBy": "", "updatedAt": ""}
    if row and row.value:
        try:
            saved = json.loads(row.value)
        except (TypeError, ValueError):
            saved = {}
        if isinstance(saved, dict):
            for k in ("on", "closeInCubby", "editInCubby"):
                if isinstance(saved.get(k), bool):
                    cfg[k] = saved[k]
            if isinstance(saved.get("projects"), dict):
                cfg["projects"] = {str(k): str(v) for k, v in saved["projects"].items() if v}
            if isinstance(saved.get("managers"), dict):
                cfg["managers"] = {str(k): str(v).strip().lower() for k, v in saved["managers"].items() if v}
        meta = {"updatedBy": row.updated_by or "", "updatedAt": row.updated_at or ""}
    return {**cfg, **meta}


def settings(db) -> dict:
    """{on, closeInCubby, editInCubby, projects: {facilityId: projectId},
    managers: {facilityId: store manager email}, updatedBy, updatedAt}.
    Read fresh every time: a write decision must never come from a cache."""
    return _load(db)


def is_on(db) -> bool:
    try:
        return bool(_load(db)["on"])
    except Exception:  # noqa: BLE001 - when in doubt, nothing is synced
        return False


def close_in_cubby_on(db) -> bool:
    """The gate ops_cubby_push.set_task_status runs behind: the switch, and
    only on production - dev and a laptop share the real Cubby, so a test
    there would close a real task (Sagar, 12/15/2026)."""
    import ops_cubby_push
    try:
        return ops_cubby_push.writes_allowed_here() and bool(_load(db)["closeInCubby"])
    except Exception:  # noqa: BLE001
        return False


def edits_to_cubby_on(db) -> bool:
    """The gate for sending description and due date edits: the switch, and
    only on production - dev and a laptop read the same real Cubby."""
    import ops_cubby_push
    try:
        return ops_cubby_push.writes_allowed_here() and bool(_load(db)["editInCubby"])
    except Exception:  # noqa: BLE001
        return False


def store_managers_of(db, project_id: str) -> list[str]:
    """The store managers whose facility's Cubby tasks land in this project.
    They may give a Cubby task there to one person even after somebody has
    taken it (Sagar, 12/15/2026; task_util.require_task_role, lib.js
    taskRoleFor)."""
    import request_memo
    if db is None or not project_id:
        return []
    cfg = request_memo.get(db, "cubby_tasks.settings", lambda: _load(db))
    return sorted({cfg["managers"][f] for f, p in cfg["projects"].items() if p == project_id and cfg["managers"].get(f)})


def _clean_projects(db, projects) -> dict:
    """{facility id: a live project's id, or "" to skip the facility}."""
    import models
    if not isinstance(projects, dict):
        raise ValueError("projects must be a map of facility id to project id")
    clean = {}
    for fid, pid in projects.items():
        fid, pid = str(fid or "").strip(), str(pid or "").strip()
        if not fid:
            continue
        if pid:
            p = db.query(models.TaskProject).filter(models.TaskProject.id == pid).first()
            if p is None or bool(p.archived):
                raise ValueError("That project is not available")
        clean[fid] = pid
    return clean


def _clean_managers(db, managers) -> dict:
    """{facility id: a current Nexus person's email, or "" for none}."""
    if not isinstance(managers, dict):
        raise ValueError("managers must be a map of facility id to email")
    clean, cache = {}, {}
    for fid, email in managers.items():
        fid, email = str(fid or "").strip(), str(email or "").strip().lower()
        if not fid:
            continue
        if email and not _nexus_person(db, email, cache):
            raise ValueError("Pick someone from the People list who works here")
        clean[fid] = email
    return clean


def save(db, patch: dict, user: dict) -> dict:
    """Apply {on?, closeInCubby?, editInCubby?, projectsFor?, managersFor?} and
    commit, with an audit row (who, when, what changed). `projectsFor` /
    `managersFor` change only the facilities they name ("" clears one), so two
    picks at once both stay; `projects` / `managers` replace the whole map (a
    screen from before 01/2027). A project id that is not a live project, or a
    store manager who is not a current Nexus person, is refused."""
    import models
    import scoped_settings
    switches = ("on", "closeInCubby", "editInCubby")
    for k in switches:
        if k in patch and not isinstance(patch[k], bool):
            raise ValueError(f"{k} must be true or false")
    maps = {k: clean(db, patch[k]) for k, clean in (("projects", _clean_projects), ("projectsFor", _clean_projects),
                                                    ("managers", _clean_managers), ("managersFor", _clean_managers))
            if k in patch}
    before, nxt = {}, {}

    def build(_stored: dict) -> dict:
        # Read under the row lock: what an earlier save stored is kept.
        now_stored = _load(db)
        before.update({k: now_stored[k] for k in (*switches, "projects", "managers")})
        nxt.update({**before, **{k: patch[k] for k in switches if k in patch}})
        for k in ("projects", "managers"):
            merged = {**maps.get(k, before[k]), **maps.get(f"{k}For", {})}
            nxt[k] = {fid: v for fid, v in merged.items() if v}
        return nxt
    scoped_settings.merge_save(db, SETTINGS_KEY, build, user["email"])
    now = _now()
    changed = {k: {"from": before[k], "to": nxt[k]} for k in nxt if before[k] != nxt[k]}
    db.add(models.AuditLog(
        timestamp=now, user_email=user["email"], user_role=user.get("role", ""),
        action=AUDIT_ACTION, resource_type="settings", resource_id=SETTINGS_KEY,
        details=json.dumps(changed)))
    db.commit()
    try:
        import cache
        cache.settings_config.invalidate(SETTINGS_KEY)
    except Exception:  # noqa: BLE001
        pass
    return _load(db)


def last_run(db) -> dict:
    import models
    row = db.query(models.NexusSetting).filter(models.NexusSetting.key == LAST_RUN_KEY).first()
    if not row or not row.value:
        return {}
    try:
        return json.loads(row.value) or {}
    except (TypeError, ValueError):
        return {}


def _record_run(db, summary: dict) -> None:
    import models
    row = db.query(models.NexusSetting).filter(models.NexusSetting.key == LAST_RUN_KEY).first()
    if not row:
        row = models.NexusSetting(key=LAST_RUN_KEY)
        db.add(row)
    row.value = json.dumps(summary, default=str)[:20000]
    row.updated_at = summary.get("at") or _now()
    db.commit()


# ── People ───────────────────────────────────────────────────────────────────

def _staff_map(rows: list[dict]) -> dict:
    """Cubby staff name (lowercased) -> work email."""
    out = {}
    for r in rows or []:
        name = str(r.get("manager_name") or "").strip().lower()
        email = str(r.get("manager_email") or "").strip().lower()
        if name and email and "@" in email:
            out[name] = email
    return out


def _nexus_person(db, email: str, cache: dict) -> str:
    """The email as a CURRENT Nexus person (active or onboarding), else ''."""
    import models
    key = (email or "").strip().lower()
    if not key:
        return ""
    if key in cache:
        return cache[key]
    emp = (db.query(models.NexusEmployee)
           .filter(func.lower(models.NexusEmployee.work_email) == key).first())
    ok = emp is not None and (emp.status or "active") in ("active", "onboarding")
    cache[key] = key if ok else ""
    return cache[key]


def resolve_assignees(db, names: list[str], staff: dict, cache: dict) -> tuple[list[str], list[str]]:
    """Cubby assignee names -> (Nexus emails, names nobody matched)."""
    emails, missing = [], []
    for n in names or []:
        email = staff.get(str(n).strip().lower(), "")
        who = _nexus_person(db, email, cache) if email else ""
        if who and who not in emails:
            emails.append(who)
        elif not who:
            missing.append(str(n).strip())
    return emails, missing


def creator_of(db, wh: dict | None, staff: dict, cache: dict) -> str:
    """Who made the task in Cubby, as Nexus names a creator: the staff member
    (by manager ID, matched to a current Nexus person by work email), else
    Cubby itself. '' when the warehouse was not read - then nobody knows, and
    a task already linked keeps the creator it has."""
    if wh is None:
        return ""
    if not wh.get("is_workflow_generated"):
        mid = str(wh.get("created_by_id") or "").strip().lower()
        email = staff.get(mid, "") if mid else ""
        who = _nexus_person(db, email, cache) if email else ""
        if who:
            return who
    return CUBBY_ACTOR


def store_manager(db, cfg: dict, facility_id: str, cache: dict) -> str:
    """The facility's store manager from Settings, while they still work
    here; else ''."""
    email = (cfg.get("managers") or {}).get(facility_id, "")
    return _nexus_person(db, email, cache) if email else ""


def _run_as(db, cfg: dict, project) -> dict | None:
    """Who the Tasks module acts as: the facility project's owner, else the
    person who saved these settings. A current directory person, with their
    real role, so every permission check and the company wall apply as they
    would to that person."""
    import task_automation
    for email in ((project.owner_email if project is not None else ""), cfg.get("updatedBy", "")):
        u = task_automation._person_user(db, email) if email else None
        if u and not u.get("external"):
            return u
    return None


# ── Cubby's answers ──────────────────────────────────────────────────────────

def _warehouse(since: datetime | None = None) -> tuple[dict, dict, str]:
    """(tasks by Cubby id, staff name -> email, note). The note says why
    there are no assignees when there are none: not configured, or the
    warehouse's error. Never raises."""
    import cubby_warehouse
    if not cubby_warehouse.configured():
        return {}, {}, "warehouse not connected"
    since = since or datetime.now(timezone.utc) - timedelta(days=WAREHOUSE_LOOKBACK_DAYS)
    try:
        tasks = {str(r.get("task_id") or ""): r for r in cubby_warehouse.task_rows(since)}
        people = cubby_warehouse.manager_rows()
    except cubby_warehouse.WarehouseError as e:
        return {}, {}, str(e)[:300]
    except Exception as e:  # noqa: BLE001
        return {}, {}, f"warehouse: {type(e).__name__}"
    tasks.pop("", None)
    staff = _staff_map(people)
    # Cubby's BigQuery assigns by manager ID (tasks.assignee, 11/06/2026): an
    # ID matches its manager's work email directly - never by name, so two
    # staff with one name cannot swap - and is shown by the manager's name.
    id_name = {}
    for r in people:
        mid = str(r.get("manager_id") or "").strip()
        email = str(r.get("manager_email") or "").strip().lower()
        if mid:
            id_name[mid] = str(r.get("manager_name") or "").strip() or mid
            if email and "@" in email:
                staff[mid.lower()] = email
    for t in tasks.values():
        if "assignee_ids" in t:
            ids = [i for i in t["assignee_ids"] if i]
            t["assignee_keys"] = ids
            t["assigned_managers"] = [id_name.get(i, i) for i in ids]
            t["assigned_manager_groups"] = []
            t["created_by"] = id_name.get(t.get("created_by_id") or "", "")
    return tasks, staff, ""


TEAM = "team"                          # task_fields' by_default: everyone on a Cubby team has it


def _one(sets: list) -> list[str]:
    """The team ids when every candidate step names the same ones, else []."""
    distinct = {tuple(sorted(s)) for s in sets}
    return list(distinct.pop()) if len(distinct) == 1 else []


class _Teams:
    """Cubby's teams as one run reads them."""
    def __init__(self, steps: list[dict], members: list[dict], note: str = ""):
        self.note = note
        self.names: dict = {}
        self.people: dict = {}
        for m in members:
            name = m["team_name"]
            self.names[m["team_id"]] = name[len("[Calls] "):] if name.startswith("[Calls] ") else name
            self.people.setdefault(m["team_id"], []).append((m["manager_id"], m["manager_name"]))
        self.by_title, self.by_both = {}, {}
        for s in steps:
            t = s["title"].lower()
            if t:
                self.by_title.setdefault(t, []).append(s["team_ids"])
                self.by_both.setdefault((s["workflow_name"].lower(), t), []).append(s["team_ids"])

    def team_for(self, title: str, workflow: str) -> list[str]:
        """The team a task with no person in Cubby belongs to: the one its
        automation's step assigns, matched by workflow and title, else by
        title alone (Cubby drops the workflow from some - every "Call Failed
        Autopay Tenants" of a batch). Steps that disagree = not known."""
        t = (title or "").strip().lower()
        return (_one(self.by_both.get(((workflow or "").strip().lower(), t), []))
                or _one(self.by_title.get(t, [])))


def _teams() -> _Teams:
    """Cubby's teams, or an empty one with the reason. Never raises."""
    import cubby_warehouse
    if not cubby_warehouse.configured():
        return _Teams([], [], "warehouse not connected")
    try:
        steps, members = cubby_warehouse.team_steps(), cubby_warehouse.team_member_rows()
    except cubby_warehouse.WarehouseError as e:
        return _Teams([], [], str(e)[:300])
    except Exception as e:  # noqa: BLE001
        return _Teams([], [], f"warehouse: {type(e).__name__}")
    return _Teams(steps, members, "" if steps and members else
                  "Cubby's warehouse lists no " + ("team members" if steps else "team tasks"))


def named(title: str, unit_name: str) -> str:
    """The task's name in Nexus: Cubby's title with the unit at its end, when
    there is one and the title does not say it already."""
    title = (title or "").strip() or "Cubby task"
    units = [u.strip() for u in (unit_name or "").split(",") if u.strip()]
    missing = [u for u in units if not re.search(rf"(?<!\w){re.escape(u)}(?!\w)", title, re.I)]
    if not units or len(missing) < len(units):
        return title
    more = f" and {len(units) - 3} more" if len(units) > 3 else ""
    return f"{title} - {', '.join(units[:3])}{more}"


def _warehouse_gaps() -> str:
    import cubby_warehouse
    try:
        return cubby_warehouse.missing_note()
    except Exception:  # noqa: BLE001 - a note, never a failure
        return ""


def _warehouse_notes() -> tuple[dict, str]:
    """(notes by Cubby task id, oldest first; note). Its own call so a notes
    problem never costs the assignees. Never raises."""
    import cubby_warehouse
    if not cubby_warehouse.configured():
        return {}, "warehouse not connected"
    since = datetime.now(timezone.utc) - timedelta(days=NOTES_LOOKBACK_DAYS)
    try:
        rows = cubby_warehouse.note_rows(since)
    except cubby_warehouse.WarehouseError as e:
        return {}, str(e)[:300]
    except Exception as e:  # noqa: BLE001
        return {}, f"warehouse: {type(e).__name__}"
    out: dict = {}
    for r in rows:
        out.setdefault(str(r.get("task_id") or ""), []).append(r)
    out.pop("", None)
    return out, ""


def _closings(since: datetime) -> tuple[list[dict], str]:
    """Cubby's task status changes since `since` (its event log), and a note
    when they could not be read. Never raises."""
    import cubby_warehouse
    if not cubby_warehouse.configured():
        return [], "warehouse not connected"
    try:
        return cubby_warehouse.status_events(since), ""
    except cubby_warehouse.WarehouseError as e:
        return [], str(e)[:300]
    except Exception as e:  # noqa: BLE001
        return [], f"warehouse: {type(e).__name__}"


def closed_at(wh: dict | None, final: str) -> str:
    """When Cubby closed the task, from the warehouse (UTC); '' when unknown."""
    return _past_iso((wh or {}).get("archived_at" if final == "ARCHIVED" else "completed_at"))


def closed_by(link, wh: dict | None, events: list[dict], final: str) -> dict:
    """{"id", "name"} of the Cubby staff member who closed the task, or {}.
    The event log names the person but not the task, so an event is this
    task's only when facility, title and status agree, the unit and tenant do
    not disagree, and - when the warehouse says when the task was closed - it
    is within two minutes of that (in any whole-hour zone: the log's zone is
    not said). Without that time, only a single candidate no older than the
    last sync that saw the task open counts. Two people at the same
    closeness = nobody named."""
    title = (link.title or "").strip().lower()
    when = _utc(closed_at(wh, final))
    seen = _utc(link.last_seen_at)
    cands = []
    for e in events:
        if (e.get("status") != final or e.get("facility_id") != link.facility_id
                or (e.get("title") or "").strip().lower() != title):
            continue
        if link.unit_id and e.get("unit_id") and e["unit_id"] != link.unit_id:
            continue
        if link.customer_id and e.get("contact_id") and e["contact_id"] != link.customer_id:
            continue
        at = _utc(e.get("at"))
        if at is None:
            continue
        if when is not None:
            d = (at - when).total_seconds()
            if abs(d) > 15 * HOUR_SEC:
                continue
            off = min(abs(d - k * HOUR_SEC) for k in range(-14, 15))
            if off > CLOSE_MATCH_SEC:
                continue
            cands.append((off, e))
        elif seen is None or at >= seen - timedelta(hours=15):
            cands.append((0.0, e))
    if not cands or (when is None and len(cands) != 1):
        return {}
    cands.sort(key=lambda c: c[0])
    best = cands[0]
    if any(c[0] == best[0] and c[1].get("manager_id") != best[1].get("manager_id") for c in cands[1:]):
        return {}
    e = best[1]
    return {"id": e.get("manager_id") or "", "name": e.get("manager_name") or ""} if (
        e.get("manager_name") or e.get("manager_id")) else {}


def _why_closed(final: str, name: str) -> str:
    by = f" by {name}" if name else ""
    return {"COMPLETED": f"completed in Cubby{by}",
            "ARCHIVED": f"archived in Cubby{by} (dismissed, not done)"}.get(final, f"removed in Cubby{by}")


def cubby_status(task_id: str) -> str:
    """What Cubby says a task is now: OPEN / COMPLETED / ARCHIVED, or GONE.
    A search-only call (cubby._post); raises cubby.CubbyError."""
    import cubby
    rows = cubby._post("tasks/search", {"taskId": task_id}).get("tasks") or []
    for r in rows:
        if str(r.get("id") or r.get("taskId") or "") == task_id:
            return str(r.get("status") or "").upper() or GONE
    return GONE


# ── The sync ─────────────────────────────────────────────────────────────────

def after_sync(facility_ids: list[str] | None = None, trigger: str = "schedule") -> dict:
    """Called by cubby_sync.run_claimed once the cubby_tasks rows are fresh
    (the facilities whose rows were saved), and by Sync Now from Settings.
    Blocking; one at a time. Returns the run summary."""
    if trigger == "schedule" and job_switch.off(JOB_KEY):
        return {"status": "off"}
    if not _lock.acquire(blocking=False):
        return {"status": "busy"}
    from database import SessionLocal
    db = SessionLocal()
    try:
        cfg = settings(db)
        if not cfg["on"]:
            return {"status": "off"}
        summary = _sync(db, cfg, facility_ids)
        summary["trigger"] = trigger
        try:
            fixed = repair_closed_once(db)
        except Exception as e:  # noqa: BLE001 - tried again on the next run
            db.rollback()
            fixed = {"error": f"{type(e).__name__}: {str(e)[:200]}"}
        if fixed is not None:
            summary["closedRepaired"] = fixed
        _record_run(db, summary)
        return summary
    except Exception as e:  # noqa: BLE001 - the run's own problem, never the Cubby sync's
        db.rollback()
        summary = {"at": _now(), "status": "failed", "error": f"{type(e).__name__}: {str(e)[:200]}", "trigger": trigger}
        print(f"[cubby-tasks] run failed: {summary['error']}\n{traceback.format_exc()[-800:]}")
        try:
            _record_run(db, summary)
        except Exception:  # noqa: BLE001
            db.rollback()
        return summary
    finally:
        db.close()
        _lock.release()


def repair_closed_once(db) -> dict | None:
    """Once (CLOSED_REPAIR_MARK): every task Cubby closed before 12/11/2026
    said the facility project's owner completed it, at the sync's time, and
    named its creator as the owner too ("Rajesh created ... Rajesh completed
    ..." on a task Cubby's Mailbox automation made and Beth Takehana
    completed). Put each right from the warehouse, the way a close is written
    now: the creator, the "created" line at Cubby's time, the "completed"
    line as whoever closed it in Cubby (else Cubby) at Cubby's time, and
    their name on the "Completed - ... in Cubby" line. Only a task the sync
    closed from Cubby is touched (its "Completed - " line is the proof); one
    closed in Nexus keeps its person. None = nothing done (already done, or
    the warehouse could not be read - tried again next run)."""
    import models
    if db.query(models.NexusSetting).filter(models.NexusSetting.key == CLOSED_REPAIR_MARK).first():
        return None

    def mark(result: dict) -> dict:
        db.add(models.NexusSetting(key=CLOSED_REPAIR_MARK, value=json.dumps(result), updated_at=_now()))
        db.commit()
        return result

    links = [l for l in db.query(models.CubbyTaskLink).all()
             if l.status in ("COMPLETED", "ARCHIVED") and l.nexus_task_id and l.push_status != "COMPLETED"]
    if not links:
        return mark({"tasks": 0})
    starts = [d for d in (_utc(l.created_at) for l in links) if d is not None]
    since = (min(starts) if starts else datetime.now(timezone.utc)) - timedelta(days=30)
    wh_tasks, staff, wh_note = _warehouse(since)
    if wh_note:
        return None
    events, ev_note = _closings(since)
    if ev_note:
        return None
    cache: dict = {}
    out = {"tasks": 0, "named": 0, "timed": 0, "creators": 0}
    for link in links:
        t = db.query(models.Task).filter(models.Task.id == link.nexus_task_id).first()
        if t is None or not t.completed:
            continue
        note = (db.query(models.TaskActivity)
                .filter(models.TaskActivity.entity_id == t.id, models.TaskActivity.type == "automation",
                        models.TaskActivity.actor_email == CUBBY_ACTOR,
                        models.TaskActivity.detail.like("Completed - %"))
                .order_by(models.TaskActivity.at.desc()).first())
        if note is None:
            continue
        wh = wh_tasks.get(link.task_id)
        project = _project_of(db, t)
        creator = creator_of(db, wh, staff, cache)
        if creator and _restamp_creator(db, t, creator, project.owner_email if project is not None else ""):
            out["creators"] += 1
        _backdate_created(db, t.id, link.cubby_created_at)
        who = closed_by(link, wh, events, link.status)
        by = _nexus_person(db, staff.get((who.get("id") or "").lower(), ""), cache) if who else ""
        at = closed_at(wh, link.status)
        done = _utc(note.at)
        line = None
        if done is not None:
            for r in (db.query(models.TaskActivity)
                      .filter(models.TaskActivity.entity_id == t.id, models.TaskActivity.type == "completed")
                      .all()):
                d = _utc(r.at)
                if d is not None and abs((d - done).total_seconds()) <= CLOSE_MATCH_SEC:
                    line = r
        if line is not None:
            line.actor_email = by or CUBBY_ACTOR
            if at:
                line.at = at
        if who.get("name"):
            note.detail = "Completed - " + _why_closed(link.status, who["name"])
            out["named"] += 1
        if at:
            note.at = at
            t.completed_at = at
            out["timed"] += 1
        out["tasks"] += 1
        db.commit()
    return mark(out)


def _open_rows(db, facility_ids) -> dict:
    """Cubby's open tasks as the last sync saved them, by Cubby task id."""
    import models
    q = db.query(models.CubbyTask)
    if facility_ids is not None:
        q = q.filter(models.CubbyTask.facility_id.in_(list(facility_ids)))
    out = {}
    for row in q.all():
        data = row.data or {}
        tid = str(data.get("id") or data.get("taskId") or row.task_id or "")
        if tid:
            out[tid] = (row, data)
    return out


def _tenant_units(db, facility_ids, units: dict) -> dict:
    """"<facility>:<customer>" -> the tenant's unit names: the units they rent
    now (the rent roll), else the unit of their latest lease (moved out)."""
    import models
    if not facility_ids:
        return {}
    out: dict = {}
    for u in (db.query(models.CubbyUnit).filter(models.CubbyUnit.facility_id.in_(facility_ids),
                                                models.CubbyUnit.customer_id != "").all()):
        name = u.unit_name or u.unit_id or ""
        if name:
            out.setdefault(f"{u.facility_id}:{u.customer_id}", []).append(name)
    latest: dict = {}
    for le in (db.query(models.CubbyRental).filter(models.CubbyRental.facility_id.in_(facility_ids),
                                                   models.CubbyRental.customer_id != "").all()):
        key = f"{le.facility_id}:{le.customer_id}"
        name = units.get(f"{le.facility_id}:{le.unit_id}", "")
        if key not in out and name and (le.move_in_date or "") >= latest.get(key, ("", ""))[0]:
            latest[key] = (le.move_in_date or "", name)
    named = {k: ", ".join(sorted(set(v))) for k, v in out.items()}
    named.update({k: name for k, (_, name) in latest.items()})
    return named


def _sync(db, cfg: dict, facility_ids) -> dict:
    import models
    at = _now()
    if facility_ids is None:
        facility_ids = [f.facility_id for f in db.query(models.CubbyFacility)
                        .filter(models.CubbyFacility.enabled.is_(True)).all()]
    facility_ids = list(facility_ids)
    fac_names = {f.facility_id: (f.name or f.facility_id) for f in db.query(models.CubbyFacility).all()}
    units = {u.id: (u.unit_name or u.unit_id or "") for u in db.query(models.CubbyUnit)
             .filter(models.CubbyUnit.facility_id.in_(facility_ids)).all()} if facility_ids else {}
    tenant_units = _tenant_units(db, facility_ids, units)
    projects = {p.id: p for p in db.query(models.TaskProject)
                .filter(models.TaskProject.id.in_(list(set(cfg["projects"].values())) or [""])).all()}
    wh_tasks, staff, wh_note = _warehouse()
    wh_notes, notes_note = _warehouse_notes()
    teams = _teams()
    people_cache: dict = {}
    open_rows = _open_rows(db, facility_ids)
    # Every link ever made is known by its id alone. Only the open ones, and
    # those Cubby lists as open again, are loaded: each commit below makes the
    # session read a loaded row again the next time it is touched, which was a
    # statement a link, closed years ago or not (12/31/2026).
    L = models.CubbyTaskLink
    linked = {r[0] for r in db.query(L.task_id).all()}
    links = {l.task_id: l for l in db.query(L).filter(L.status == "OPEN").all()}
    again = sorted(linked & (set(open_rows) - set(links)))
    for i in range(0, len(again), 500):
        links.update({l.task_id: l for l in db.query(L).filter(L.task_id.in_(again[i:i + 500])).all()})
    # Step 2's: open here and gone from Cubby's open list, and when one was
    # last seen open - how far back its closing can be.
    left = [(tid, _utc(l.last_seen_at)) for tid, l in links.items()
            if l.status == "OPEN" and l.push_status != "COMPLETED" and tid not in open_rows
            and l.facility_id in facility_ids]
    left_since = (min((d for _, d in left if d), default=None) or datetime.now(timezone.utc)) - timedelta(days=1)
    s = {"at": at, "status": "ok", "facilities": len(facility_ids), "open": len(open_rows),
         "created": 0, "updated": 0, "reassigned": 0, "completedFromCubby": 0, "reopenedFromCubby": 0,
         "notes": 0, "unmapped": {}, "noCreator": [], "unmatchedPeople": {}, "errors": [],
         "toStoreManager": 0, "toTeam": 0, "teams": {}, "teamsWarehouse": teams.note or "ok", "noStoreManager": {}, "creatorsFixed": 0,
         "warehouse": wh_note or "ok", "notesWarehouse": notes_note or "ok",
         # Columns the reads wanted that BigQuery's tables lack - read anyway,
         # said here so a gap is seen, not guessed at (11/05/2026).
         "warehouseGaps": _warehouse_gaps()}

    def fail(what: str, e: Exception) -> None:
        db.rollback()
        detail = getattr(e, "detail", None) or str(e)
        s["errors"].append(f"{what}: {str(detail)[:200]}")

    # 1. Every open Cubby task: new -> create; known -> refresh, and reopen if
    #    Cubby reopened it.
    def task_fields(fid: str, wh: dict | None, data: dict):
        """(fields, emails, missing, by_default, creator) for one Cubby task:
        `data` is Cubby's API row (empty for a task already closed), `wh` the
        warehouse's."""
        names = list(wh["assigned_managers"]) if wh else []
        groups = list(wh["assigned_manager_groups"]) if wh else []
        # Matched by manager ID where the warehouse gives one (shown by name).
        keys = list(wh.get("assignee_keys") or names) if wh else []
        emails, missing = resolve_assignees(db, keys, staff, people_cache)
        missing = [dict(zip(keys, names)).get(m, m) for m in missing]
        for m in missing:
            s["unmatchedPeople"][m] = s["unmatchedPeople"].get(m, 0) + 1
        by_default = ""
        # No person on it in Cubby: everyone on its team (Neil, 12/14/2026).
        if wh is not None and not keys:
            for team in teams.team_for(wh.get("task_title") or data.get("title") or "", wh.get("workflow_name") or ""):
                name = teams.names.get(team) or f"Team {team}"
                if name not in groups:
                    groups.append(name)
                roster = teams.people.get(team, [])
                got, gone = resolve_assignees(db, [mid for mid, _ in roster], staff, people_cache)
                emails += [e for e in got if e not in emails]
                names_of = dict(roster)
                s["teams"][name] = {"people": len(got), "noAccount": sorted(names_of.get(m) or m for m in gone)}
            if emails:
                by_default = TEAM
        # Nobody Cubby assigned is a Nexus person: the store manager takes it
        # (a task in Nexus always has a person - Neil, 12/09/2026).
        if not emails:
            by_default = store_manager(db, cfg, fid, people_cache)
            if by_default:
                emails = [by_default]
        creator = creator_of(db, wh, staff, people_cache)
        uid = str(data.get("unitId") or (wh or {}).get("unit_id") or "")
        cid = str(data.get("customerId") or (wh or {}).get("contact_id") or "")
        fields = {
            "facility_id": fid, "title": (data.get("title") or "").strip() or "Cubby task",
            "due_date": (data.get("dueDate") or "")[:10], "unit_id": uid,
            # A task Cubby filed against a TENANT rather than a unit (a move-out)
            # shows the tenant's unit, so it can be found in Cubby (Sagar, 11/10/2026).
            "unit_name": units.get(f"{fid}:{uid}", "") or tenant_units.get(f"{fid}:{cid}", ""),
            "customer_id": cid,
            "assigned_names": names, "group_names": groups,
            "created_by_name": (wh or {}).get("created_by") or "",
            "workflow_generated": bool((wh or {}).get("is_workflow_generated")),
            "cubby_created_at": data.get("createdAt") or "", "cubby_updated_at": data.get("updatedAt") or "",
        }
        return fields, emails, missing, by_default, creator

    closings: list | None = None
    closings_since: datetime | None = None

    def events_since(since: datetime) -> list:
        """Cubby's event log from `since` - read once a run, again only when
        an earlier start is needed."""
        nonlocal closings, closings_since
        if closings is None or since < closings_since:
            closings, note = _closings(since)
            closings_since = since
            s["closingsWarehouse"] = note or "ok"
        return closings

    for tid, (row, data) in sorted(open_rows.items()):
        fid = row.facility_id
        wh = wh_tasks.get(tid)
        fields, emails, missing, by_default, creator = task_fields(fid, wh, data)
        link = links.get(tid)
        try:
            if link is None:
                pid = cfg["projects"].get(fid, "")
                project = projects.get(pid)
                if project is None:
                    s["unmapped"][fid] = s["unmapped"].get(fid, 0) + 1
                    continue
                if not emails:
                    s["noStoreManager"][fid] = s["noStoreManager"].get(fid, 0) + 1
                    continue
                user = _run_as(db, cfg, project)
                if user is None:
                    if fid not in s["noCreator"]:
                        s["noCreator"].append(fid)
                    continue
                link = _create(db, user, project, tid, data, fields, emails, missing, fac_names.get(fid, fid), wh,
                               creator=creator or CUBBY_ACTOR, by_default=by_default)
                links[tid] = link
                s["created"] += 1
                s["toStoreManager"] += 1 if by_default and by_default != TEAM else 0
                s["toTeam"] += 1 if by_default == TEAM else 0
                t = db.query(models.Task).filter(models.Task.id == link.nexus_task_id).first()
                if t is not None:
                    s["notes"] += _post_notes(db, user, link, t, wh_notes.get(tid) or [])
                continue
            if link.status != "OPEN" and link.pushed_at and cubby_status(tid) != "OPEN":
                # Finished here and sent to Cubby after this list was read
                # (Sync Now reuses the last one): old news, not a reopening.
                continue
            t = db.query(models.Task).filter(models.Task.id == link.nexus_task_id).first()
            # Who acts, before the link takes Cubby's new values: with nobody
            # to act they must still read as new on the next run.
            user = _run_as(db, cfg, projects.get(cfg["projects"].get(fid, "")) or _project_of(db, t)) if t else None
            if t is not None and user is None:
                if fid not in s["noCreator"]:
                    s["noCreator"].append(fid)
                link.last_seen_at = at
                db.commit()
                continue
            cubby_changed = (data.get("updatedAt") or "") != (link.cubby_updated_at or "")
            known = {"title": named(link.title, link.unit_name), "due_on": link.due_date or "",
                     "description": link.cubby_description}
            # The teams could not be read this time: who has a team's task
            # stays as it is, never handed to the store manager and back.
            hold_team = bool(teams.note and link.by_default and link.group_names and not fields["assigned_names"])
            if hold_team:
                fields["group_names"] = list(link.group_names)
            bare = link.title or ""
            was_team = bool(link.by_default and link.group_names)
            for k, v in fields.items():
                setattr(link, k, v)
            link.cubby_description = (data.get("description") or "").strip()
            if wh is not None and not hold_team:   # no warehouse = who has it is not known this run
                link.by_default = bool(by_default)
            link.last_seen_at = at
            if t is None:                     # binned or purged in Nexus: nothing to mirror into
                link.status = "OPEN"
                db.commit()
                continue
            if link.status != "OPEN":
                _set_completed(db, user, t, False, "reopened in Cubby")
                s["reopenedFromCubby"] += 1
            if cubby_changed and _refresh_fields(db, user, t, data, link, known):
                s["updated"] += 1
            # A task linked before its name carried the unit: added quietly.
            if t.title == bare and bare == link.title and named(bare, link.unit_name) != bare:
                t.title = named(bare, link.unit_name)
                t.modified_at = at
            if creator and _restamp_creator(db, t, creator, user["email"]):
                s["creatorsFixed"] += 1
            if wh is not None and not hold_team and _reassign(db, user, link, t, emails, missing, by_default, was_team):
                s["reassigned"] += 1
            s["notes"] += _post_notes(db, user, link, t, wh_notes.get(tid) or [])
            link.status = "OPEN"
            if link.push_status and not bool(t.completed):
                _nothing_to_send(link)           # Cubby and Nexus agree again
            link.updated_at = at
            db.commit()
        except Exception as e:  # noqa: BLE001 - one task never stops the rest
            fail(f"{fields['title']} ({fac_names.get(fid, fid)})", e)

    # 2. A linked task that left Cubby's open list: find out why, and close
    #    it here when Cubby closed it - as whoever closed it there, when they
    #    did (the event log is read only when there is something to close).
    for tid, _seen in left:
        link = links[tid]
        if link.status != "OPEN":
            continue
        if link.push_status == "COMPLETED":
            # Nexus closed it first and the push landed (or is landing): Cubby
            # dropping it from the open list is that, not news.
            continue
        wh = wh_tasks.get(tid)
        final = str((wh or {}).get("status") or "").upper()
        if final in ("", "OPEN") or link.pushed_at:   # the warehouse may be behind what we sent
            try:
                final = cubby_status(tid)
            except Exception as e:  # noqa: BLE001 - ask again next run
                s["errors"].append(f"{link.title}: Cubby did not answer ({type(e).__name__})")
                continue
        if final == "OPEN":
            continue                         # a facility whose rows failed to save this run
        try:
            t = db.query(models.Task).filter(models.Task.id == link.nexus_task_id).first()
            link.status = final
            # A tick taken back before it was ever sent left "OPEN" waiting:
            # sent now, it would reopen what Cubby just closed.
            _nothing_to_send(link)
            link.updated_at = at
            if t is not None and not bool(t.completed):
                user = _run_as(db, cfg, _project_of(db, t))
                if user is None:
                    db.rollback()
                    if link.facility_id not in s["noCreator"]:
                        s["noCreator"].append(link.facility_id)
                    continue
                who = closed_by(link, wh, events_since(left_since), final)
                by = _nexus_person(db, staff.get((who.get("id") or "").lower(), ""), people_cache) if who else ""
                _set_completed(db, user, t, True, _why_closed(final, who.get("name", "")),
                               by=by, at=closed_at(wh, final))
                s["completedFromCubby"] += 1
            db.commit()
        except Exception as e:  # noqa: BLE001
            fail(f"{link.title}", e)

    # 3. A task made AND completed in Cubby between two syncs was never on the
    #    open list, so step 1 never saw it and its work was missing from the
    #    person's workload (Neil, 12/10/2026: "I need to see who's closing what
    #    task in Cubby"). The warehouse lists it: it comes in already
    #    completed, by whoever completed it there, at Cubby's times, with no
    #    bell or email. Completed only - an archived task was dismissed, not
    #    done. Only tasks made since this step first ran: nothing from before
    #    arrives in bulk.
    start = _between_syncs_start(db) if wh_tasks else None
    for tid, wh in sorted(wh_tasks.items()):
        fid = str(wh.get("facility_id") or "")
        if (start is None or tid in linked or tid in links or tid in open_rows or fid not in facility_ids
                or str(wh.get("status") or "").upper() != "COMPLETED"):
            continue
        made = _utc(wh.get("created_at"))
        if made is None or made < start or not closed_at(wh, "COMPLETED"):
            continue
        data = {"title": wh.get("task_title") or "", "dueDate": wh.get("due_date") or "",
                "createdAt": wh.get("created_at") or "", "updatedAt": wh.get("updated_at") or ""}
        fields, emails, missing, by_default, creator = task_fields(fid, wh, data)
        try:
            project = projects.get(cfg["projects"].get(fid, ""))
            if project is None:
                s["unmapped"][fid] = s["unmapped"].get(fid, 0) + 1
                continue
            if not emails:
                s["noStoreManager"][fid] = s["noStoreManager"].get(fid, 0) + 1
                continue
            user = _run_as(db, cfg, project)
            if user is None:
                if fid not in s["noCreator"]:
                    s["noCreator"].append(fid)
                continue
            link = _create(db, user, project, tid, data, fields, emails, missing, fac_names.get(fid, fid), wh,
                           creator=creator or CUBBY_ACTOR, by_default=by_default, closed=True)
            links[tid] = link
            link.status = "COMPLETED"
            link.updated_at = at
            t = db.query(models.Task).filter(models.Task.id == link.nexus_task_id).first()
            if t is not None:
                who = closed_by(link, wh, events_since(made - timedelta(days=1)), "COMPLETED")
                by = _nexus_person(db, staff.get((who.get("id") or "").lower(), ""), people_cache) if who else ""
                _set_completed(db, user, t, True, _why_closed("COMPLETED", who.get("name", "")),
                               by=by, at=closed_at(wh, "COMPLETED"), quiet=True)
            db.commit()
            s["closedBetweenSyncs"] = s.get("closedBetweenSyncs", 0) + 1
        except Exception as e:  # noqa: BLE001
            fail(f"{fields['title']} ({fac_names.get(fid, fid)})", e)

    if s["errors"]:
        s["status"] = "partial"
    print(f"[cubby-tasks] {s['status']}: {s['created']} created, {s['updated']} updated, {s['notes']} note(s), "
          f"{s['completedFromCubby']} completed from Cubby, {len(s['errors'])} error(s)")
    return s


def _between_syncs_start(db) -> datetime | None:
    """When step 3 first ran (BETWEEN_SYNCS_MARK), written now the first
    time - so the first run brings in nothing from before it."""
    import models
    row = db.query(models.NexusSetting).filter(models.NexusSetting.key == BETWEEN_SYNCS_MARK).first()
    if row is None:
        now = _now()
        db.add(models.NexusSetting(key=BETWEEN_SYNCS_MARK, value=json.dumps(now), updated_at=now))
        db.commit()
        return _utc(now)
    try:
        return _utc(json.loads(row.value or '""'))
    except (TypeError, ValueError):
        return None


def _project_of(db, t):
    import models
    return db.query(models.TaskProject).filter(models.TaskProject.id == t.project_id).first() if t.project_id else None


def _date_is_cubbys(t) -> None:
    """The due_history entry the Tasks module just wrote in the owner's name
    was Cubby's doing: say so (dueHistory.js reads `by` and `source`). It is
    nobody's to confirm either (task_due.settle_agreement)."""
    t.due_agreement = ""
    hist = list(t.due_history) if isinstance(t.due_history, list) else []
    if hist and isinstance(hist[-1], dict):
        hist[-1] = {**hist[-1], "by": CUBBY_ACTOR, "source": "cubby"}
        hist[-1].pop("undo", None)        # nothing of the owner's to put back
        t.due_history = hist


def _not_a_collaborator(t, email: str, before: list | None = None) -> None:
    """Take the run-as person back off the followers the Tasks module put
    them on (it subscribes whoever creates or assigns). `before` = the
    followers before the change: someone who chose to follow in Nexus stays."""
    me = (email or "").lower()
    if before is not None and me in [e.lower() for e in before]:
        return
    t.follower_emails = [e for e in (t.follower_emails or []) if e.lower() != me]


def _post_notes(db, user: dict, link, t, notes: list[dict]) -> int:
    """Cubby's notes on this task as comments, each once. Returns how many
    were posted. A note newer than the link bells like a typed comment;
    older ones (the backfill when a task is first linked) land quietly."""
    from routers.task_util import create_comment
    seen = set(link.note_ids or [])
    posted = 0
    for n in notes:
        nid = str(n.get("id") or "")
        if not nid or nid in seen:
            continue
        who = (n.get("manager_name") or "").strip() or "Cubby"
        day = (n.get("created_at") or "")[:10]
        body = f"[Cubby · {who}{' · ' + day if day else ''}]\n{n['message']}"
        fresh = (n.get("created_at") or "") > (link.created_at or "")
        # Marked as posted in the comment's own commit: a run cut short
        # halfway never posts the earlier ones a second time.
        seen.add(nid)
        link.note_ids = sorted(seen)
        create_comment(db, t, actor_email=CUBBY_ACTOR, body=body, notify=fresh)
        posted += 1
    return posted


def _lines_as_cubby(db, t, before_ids: list, run_as: str) -> None:
    """The history lines the Tasks module just wrote in the run-as person's
    name ("Rajesh Kadakia assigned ...") were Cubby's doing: say so."""
    import models
    new = [i for i in (t.activity_ids or []) if i not in set(before_ids or [])]
    if new and run_as:
        (db.query(models.TaskActivity)
         .filter(models.TaskActivity.id.in_(new), func.lower(models.TaskActivity.actor_email) == run_as.lower())
         .update({models.TaskActivity.actor_email: CUBBY_ACTOR}, synchronize_session=False))


def _cubby_note(db, t, detail: str, at: str = "") -> None:
    """A history line for what Cubby did, in Cubby's name (at Cubby's own
    time when `at` is given)."""
    from routers.task_util import log_activity
    t.activity_ids = list(t.activity_ids or []) + [log_activity(
        db, type="automation", actor_email=CUBBY_ACTOR, entity_id=t.id, entity_code=t.code,
        entity_title=t.title, detail=detail, at=at or None)]


def _backdate_created(db, task_id: str, cubby_created: str) -> None:
    """The task's "created" line at the time Cubby made it, not the sync's
    (the "Imported from Cubby" line keeps the import's own time)."""
    import models
    at = _past_iso(cubby_created)
    if not at:
        return
    (db.query(models.TaskActivity)
     .filter(models.TaskActivity.entity_id == task_id, models.TaskActivity.type == "created",
             models.TaskActivity.at > at)
     .update({models.TaskActivity.at: at}, synchronize_session=False))


def _restamp_creator(db, t, creator: str, run_as: str) -> bool:
    """A task linked before 12/09/2026 was created in the run-as person's
    name (every Cubby task said "Rajesh Kadakia"). Name the real creator on
    the row and on its "created" history line, and take the run-as person
    off the followers they were put on only for that. Only this module ever
    sets a Cubby task's creator, so whatever is there is ours to correct."""
    import models
    if (t.created_by or "").lower() == creator:
        return False
    old = (t.created_by or "").lower()
    t.created_by = creator
    (db.query(models.TaskActivity)
     .filter(models.TaskActivity.entity_id == t.id, models.TaskActivity.type == "created",
             func.lower(models.TaskActivity.actor_email) == old)
     .update({models.TaskActivity.actor_email: creator}, synchronize_session=False))
    if old and old == (run_as or "").lower():
        _not_a_collaborator(t, old)
    db.commit()
    return True


@contextmanager
def _bells(db, off: bool):
    """No assignment bells while a task goes to a team or a store manager by
    default: dozens at once, to everybody. They stand in the Cubby section
    and the Daily Briefing."""
    from routers.task_util import NO_TASK_BELLS
    if off:
        db.info[NO_TASK_BELLS] = True
    try:
        yield
    finally:
        db.info.pop(NO_TASK_BELLS, None)


def _create(db, user: dict, project, tid: str, data: dict, fields: dict, emails: list[str],
            missing: list[str], facility_name: str, wh, creator: str = CUBBY_ACTOR, by_default: str = "",
            closed: bool = False):
    """`closed` = made and completed in Cubby between two syncs: made with
    no bell or email (it is done) and said so on the import line."""
    import models
    from routers import tasks as tasks_router
    tags = [TAG] + ([AUTO_TAG] if fields["workflow_generated"] else [])
    body = tasks_router.TaskCreate(
        title=named(fields["title"], fields["unit_name"]), description=(data.get("description") or "").strip(),
        project_id=project.id, assignee_emails=emails, due_on=fields["due_date"], tags=tags)
    link = models.CubbyTaskLink(task_id=tid, status="OPEN", assignee_snapshot=list(emails),
                                by_default=bool(by_default), cubby_description=(data.get("description") or "").strip(),
                                created_at=_now(), updated_at=_now(), last_seen_at=_now(), **fields)
    where = facility_name + (f", unit {fields['unit_name']}" if fields["unit_name"] else "")
    wf = str((wh or {}).get("workflow_name") or "").strip()
    who = (f"raised by the {wf} automation in Cubby" if fields["workflow_generated"] and wf
           else "raised by a Cubby automation" if fields["workflow_generated"]
           else f"created in Cubby by {fields['created_by_name']}" if fields["created_by_name"] else "created in Cubby")
    extra = ""
    if fields["group_names"]:
        extra += f"; assigned in Cubby to the {', '.join(fields['group_names'])} team"
    if missing:
        extra += f"; assigned in Cubby to {', '.join(missing)}, who {'has' if len(missing) == 1 else 'have'} no Nexus account"
    if wh is None:
        extra += "; assignees unknown (warehouse not read)"
    if by_default and by_default != TEAM:
        extra += "; given to the facility's store manager"
    if closed:
        extra += "; made and completed in Cubby between two syncs"

    def before_commit(t):
        t.cubby_task_id = tid
        link.nexus_task_id = t.id
        db.add(link)
        if user["email"].lower() != creator:
            _not_a_collaborator(t, user["email"])
        _date_is_cubbys(t)
        _cubby_note(db, t, f"Imported from Cubby ({where}) - {who}{extra}")

    with _bells(db, off=bool(by_default)):
        tasks_router._create_task(body, _Now(), user, db, before_commit=before_commit, check_people=True,
                                  quiet=closed or not emails, created_by=creator)
    if link.nexus_task_id:
        _backdate_created(db, link.nexus_task_id, fields["cubby_created_at"])
        db.commit()
    return link


def _plain(text: str) -> str:
    """A task description as Cubby keeps it: plain text, line breaks kept."""
    from audit_capture import _looks_html
    from feature_requests import html_to_text
    s = (text or "").strip()
    return html_to_text(s) if _looks_html(s) else s


def _edit_fields(link) -> list[str]:
    return [f for f in (link.edit_fields or "").split(",") if f in EDIT_WORDS]


def _refresh_fields(db, user: dict, t, data: dict, link, known: dict) -> bool:
    """Cubby's own fields, once Cubby's updatedAt moved since the last sync,
    and only those whose value CUBBY changed (`known` = what Cubby said last
    time; None = never read) - a description sent from Nexus moves Cubby's
    updatedAt too, and must not put Cubby's old title back over one edited in
    Nexus. An edit still on its way to Cubby stands; one Cubby keeps refusing
    gives way. Everything else Nexus adds is never touched."""
    from routers import tasks as tasks_router
    upd = {}
    title = named(data.get("title"), link.unit_name) if (data.get("title") or "").strip() else ""
    if title and title != (t.title or ""):
        upd["title"] = title
    # Blank counts when Cubby had one before: cleared there, cleared here.
    desc = (data.get("description") or "").strip()
    if (desc or known.get("description")) and desc != (t.description or "") and desc != _plain(t.description):
        upd["description"] = desc
    due = (data.get("dueDate") or "")[:10]
    # ... except on a task somebody made repeat here, which has to keep one.
    if (due or (known.get("due_on") and not tasks_router._clearing_stops_series(t))) and due != (t.due_on or "")[:10]:
        upd["due_on"] = due
    cubbys = {"title": title, "description": desc, "due_on": due}
    upd = {k: v for k, v in upd.items() if known.get(k) is None or known[k] != cubbys[k]}
    waiting = _edit_fields(link)
    if int(link.edit_attempts or 0) < PUSH_MAX_ATTEMPTS:
        upd = {k: v for k, v in upd.items() if k not in waiting}
    elif any(k in upd for k in waiting):
        waiting = [k for k in waiting if k not in upd]
        link.edit_fields = ",".join(waiting)
        if not waiting:
            link.edit_attempts, link.edit_error = 0, ""
    if not upd:
        return False
    setattr(t, FROM_CUBBY, True)
    try:
        lines_before = list(t.activity_ids or [])
        tasks_router.update_task(t.id, tasks_router.TaskUpdate(**upd), _Now(CUBBY_ACTOR), user, db)
        _lines_as_cubby(db, t, lines_before, user["email"])
        if "due_on" in upd:
            _date_is_cubbys(t)
        _cubby_note(db, t, "Updated from Cubby: " + ", ".join(
            {"title": "title", "description": "description", "due_on": "due date"}[k] for k in upd))
        db.commit()
    finally:
        setattr(t, FROM_CUBBY, False)
    return True


def _reassign(db, user: dict, link, t, emails: list[str], missing: list[str], by_default: str = "",
              was_team: bool = False) -> bool:
    """Follow Cubby's assignment: people Cubby added join, people Cubby took
    off leave - and people added in Nexus stay. A team's task given to a
    person in Cubby keeps the rest of the team as collaborators."""
    from routers import tasks as tasks_router
    from routers.task_util import task_assignees
    snapshot = set(link.assignee_snapshot or [])
    wanted = set(emails)
    if snapshot == wanted:
        return False
    current = task_assignees(t)
    if by_default and current and (not snapshot or not snapshot <= set(current)):
        # Somebody picked it up, or was given it, in Nexus: theirs. A change
        # to the Cubby team does not hand it back to everybody.
        return False
    keep = [e for e in current if e not in snapshot or e in wanted]
    nxt = keep + [e for e in emails if e not in keep]
    link.assignee_snapshot = list(emails)
    if set(nxt) == set(current):
        return False
    setattr(t, FROM_CUBBY, True)
    followers_before = list(t.follower_emails or [])
    try:
        lines_before = list(t.activity_ids or [])
        with _bells(db, off=bool(by_default)):
            tasks_router.update_task(t.id, tasks_router.TaskUpdate(assignee_emails=nxt), _Now(CUBBY_ACTOR), user, db)
        _lines_as_cubby(db, t, lines_before, user["email"])
        _not_a_collaborator(t, user["email"], followers_before)
        if was_team and not by_default:
            _team_follows(t, snapshot, current)
        note = f"Given to everyone on the {', '.join(link.group_names or [])} team in Cubby" if by_default == TEAM else \
            "Given to the facility's store manager" if by_default else "Assignment changed in Cubby"
        if missing:
            note += f" - assigned there to {', '.join(missing)}, who {'has' if len(missing) == 1 else 'have'} no Nexus account"
        _cubby_note(db, t, note)
        db.commit()
    finally:
        setattr(t, FROM_CUBBY, False)
    return True


def _team_follows(t, team, before: list[str]) -> None:
    """A team's task is one person's now: the rest of the team, who were on it
    `before`, stay on as collaborators (Sagar, 12/15/2026). Someone put back
    on it is an assignee again, not both."""
    from routers.task_util import task_assignees
    now = task_assignees(t)
    had = [str(e).lower() for e in (t.follower_emails or [])]
    off = [e for e in before if e in team and e not in now and e not in had]
    back = {e for e in now if e in team and e not in before}
    if off or back & set(had):
        t.follower_emails = [e for e in (t.follower_emails or []) if str(e).lower() not in back] + off


def _set_completed(db, user: dict, t, done: bool, why: str, by: str = "", at: str = "",
                   quiet: bool = False) -> None:
    """Complete or reopen the Nexus task because Cubby did - through
    update_task, so history, bells and the recurring roll-forward happen as
    for a person, but flagged so the push hook does not send it back. `by` =
    the Nexus person who closed it in Cubby (the "completed" line is theirs,
    else Cubby's); `at` = when Cubby closed it."""
    import models
    from routers import tasks as tasks_router
    setattr(t, FROM_CUBBY, True)
    try:
        lines_before = list(t.activity_ids or [])
        tasks_router.update_task(t.id, tasks_router.TaskUpdate(completed=done), _Now(CUBBY_ACTOR, quiet), user, db)
        _lines_as_cubby(db, t, lines_before, user["email"])
        new = [i for i in (t.activity_ids or []) if i not in set(lines_before)]
        if done and new and (by or at):
            q = db.query(models.TaskActivity).filter(models.TaskActivity.id.in_(new),
                                                     models.TaskActivity.type == "completed")
            q.update({**({models.TaskActivity.actor_email: by} if by else {}),
                      **({models.TaskActivity.at: at} if at else {})}, synchronize_session=False)
        if done and at:
            t.completed_at = at
        _cubby_note(db, t, ("Completed" if done else "Reopened") + f" - {why}", at=at if done else "")
        db.commit()
    finally:
        setattr(t, FROM_CUBBY, False)


# ── A team's, or the store manager's by default: one line a day, never an email each ──

MAILS_ANYWAY = ("mentioned", "comment_assigned", "automation")   # somebody asking, or a rule somebody wrote


def given_by_default(db, task_ids=None) -> dict:
    """{Nexus task id: the people who have it only because Cubby named no
    person} - the team, or the store manager. Once the task is handed to
    someone in Nexus (the people Cubby gave are no longer all on it) it is
    that person's own work and not listed here. `task_ids` None = open tasks."""
    import models
    from routers.task_util import task_assignees
    L, T = models.CubbyTaskLink, models.Task
    q = db.query(L.nexus_task_id, L.assignee_snapshot, T).outerjoin(T, T.id == L.nexus_task_id).filter(L.by_default.is_(True))
    if task_ids is not None:
        ids = [i for i in task_ids if i]
        if not ids:
            return {}
        q = q.filter(L.nexus_task_id.in_(ids))
    else:
        q = q.filter(T.completed.is_(False))
    out = {}
    for tid, snap, t in q.all():
        people = {str(e).lower() for e in (snap or [])}
        if tid and people and (t is None or people <= set(task_assignees(t))):
            out[tid] = people
    return out


def finished_by(db, task_ids) -> dict:
    """{Nexus task id: who completed it}, for tasks a whole team had: the work
    is the finisher's, not everybody's."""
    import models
    A = models.TaskActivity
    ids = [i for i in task_ids if i]
    if not ids:
        return {}
    rows = db.query(A.entity_id, A.actor_email).filter(A.entity_id.in_(ids), A.type == "completed").order_by(A.at).all()
    return {tid: (who or "").lower() for tid, who in rows}


def not_their_work(db, tasks: list) -> dict:
    """{task id: people on it whose OWN work it is not}, to count a person's
    load rightly (Neil, 12/14/2026): open, the whole team that shares it;
    completed, everyone but whoever finished it."""
    shared = given_by_default(db, [t.id for t in tasks if t.cubby_task_id])
    did = finished_by(db, [t.id for t in tasks if t.completed and t.id in shared])
    return {t.id: shared[t.id] - ({did.get(t.id, "")} if t.completed else set()) for t in tasks if t.id in shared}


def no_email_for(db, task_id: str, event_type: str, recipient: str, role: str) -> bool:
    """True when this task email waits for the Daily Briefing instead: the
    recipient has the task only by default, or only follows it or its
    project - the rest of a team stay on as collaborators once one of them
    takes a task, and that must not mail them at every step. Someone added
    by hand still hears that they were."""
    if event_type in MAILS_ANYWAY:
        return False
    if role == "follower":
        import models
        if event_type != "follower_added":
            return True
        link = db.query(models.CubbyTaskLink).filter(models.CubbyTaskLink.nexus_task_id == task_id).first()
        return link is not None and (recipient or "").lower() in {str(e).lower() for e in (link.assignee_snapshot or [])}
    people = given_by_default(db, [task_id]).get(task_id)
    return people is not None and ((recipient or "").lower() in people or role == "project_follower")


# ── Nexus -> Cubby: completions, reopenings and edits ────────────────────────

def _queue_edits(session, obj) -> None:
    """The description or due date of a Cubby task changed in Nexus: note the
    field on its link. Only while Send Edits to Cubby is on."""
    import models
    changed = []
    attrs = inspect(obj).attrs
    for field in EDIT_WORDS:
        hist = getattr(attrs, field).history
        if not hist.has_changes():
            continue
        old = (hist.deleted[0] if hist.deleted else None) or ""
        new = getattr(obj, field) or ""
        same = old[:10] == new[:10] if field == "due_on" else _plain(old) == _plain(new)
        if not (hist.deleted and same):      # formatting alone is not news to Cubby
            changed.append(field)
    if not changed or not edits_to_cubby_on(session):
        return
    link = session.query(models.CubbyTaskLink).filter(
        models.CubbyTaskLink.task_id == obj.cubby_task_id,
        models.CubbyTaskLink.nexus_task_id == obj.id).first()
    if link is None or (link.status or "OPEN") != "OPEN":
        return                               # Cubby edits open tasks only
    waiting = _edit_fields(link)
    link.edit_fields = ",".join(f for f in EDIT_WORDS if f in waiting or f in changed)
    link.edit_attempts = 0
    link.edit_error = ""
    link.updated_at = _now()


def _keep_team(session, obj) -> None:
    """Someone in Nexus changed who has a Cubby team's task."""
    import models
    hist = inspect(obj).attrs.assignee_emails.history
    if not hist.has_changes() or not hist.deleted:
        return
    link = session.query(models.CubbyTaskLink).filter(
        models.CubbyTaskLink.task_id == obj.cubby_task_id,
        models.CubbyTaskLink.nexus_task_id == obj.id).first()
    if link is not None and link.by_default and link.group_names:
        _team_follows(obj, {str(e).lower() for e in (link.assignee_snapshot or [])},
                      [str(e).lower() for e in (hist.deleted[0] or [])])


def wire(session_factory) -> None:
    """A Cubby-linked task completed, reopened or edited by ANY path queues
    the change on its link (database.py wires this once)."""
    @event.listens_for(session_factory, "before_flush")
    def _queue_completion(session, _ctx, _instances):
        import models
        for obj in list(session.dirty):
            if not isinstance(obj, models.Task) or not (getattr(obj, "cubby_task_id", "") or ""):
                continue
            if getattr(obj, FROM_CUBBY, False):
                continue
            try:
                _queue_edits(session, obj)
            except Exception as e:  # noqa: BLE001 - the queue must never fail the task save
                print(f"[cubby-tasks] queue edit {obj.id}: {type(e).__name__}")
            try:
                _keep_team(session, obj)
            except Exception as e:  # noqa: BLE001 - nor must this
                print(f"[cubby-tasks] keep team {obj.id}: {type(e).__name__}")
            # Done = completed, not closed as Missed: that is work nobody did,
            # so Cubby keeps the task - until somebody marks it Completed late.
            attrs = inspect(obj).attrs
            flag, state = attrs.completed.history, attrs.status.history
            if not (flag.has_changes() or state.has_changes()):
                continue
            after = bool(obj.completed) and obj.status != "missed"
            if flag.has_changes() and not flag.deleted:
                before = None                    # not known: judged by the link below
            else:
                was = flag.deleted[0] if flag.deleted else obj.completed
                was_status = state.deleted[0] if state.deleted else None if state.has_changes() else obj.status
                before = bool(was) and was_status != "missed"
            if before is not None and before == after:
                continue
            try:
                link = session.query(models.CubbyTaskLink).filter(models.CubbyTaskLink.task_id == obj.cubby_task_id).first()
                if link is None:
                    continue
                want = "COMPLETED" if after else "OPEN"
                if link.status == want and not link.push_status:
                    continue                 # Cubby already says so
                link.push_status = want
                link.push_attempts = 0
                link.push_error = ""
                link.updated_at = _now()
            except Exception as e:  # noqa: BLE001 - the queue must never fail the task save
                print(f"[cubby-tasks] queue {obj.id}: {type(e).__name__}")


def _nothing_to_send(link) -> None:
    link.push_status, link.push_attempts, link.push_error = "", 0, ""


def push_pending(limit: int = 50) -> dict:
    """Send queued completions / reopenings to Cubby. Off (the switch, the
    job switch) = everything waits. Blocking."""
    import models
    import ops_cubby_push
    from database import SessionLocal
    if job_switch.off(JOB_KEY):
        return {"status": "off", "sent": 0}
    db = SessionLocal()
    try:
        if not close_in_cubby_on(db):
            return {"status": "waiting", "sent": 0}
        if not ops_cubby_push.write_configured():
            return {"status": "no-key", "sent": 0}
        rows = (db.query(models.CubbyTaskLink)
                .filter(models.CubbyTaskLink.push_status != "",
                        models.CubbyTaskLink.push_attempts < PUSH_MAX_ATTEMPTS)
                .order_by(models.CubbyTaskLink.updated_at).limit(limit).all())
        sent = failed = 0
        for link in rows:
            want = link.push_status
            if not want or want == link.status:
                # Ticked and unticked before anything was sent: Cubby already
                # says so, and a write could undo what somebody did there.
                _nothing_to_send(link)
                db.commit()
                continue
            try:
                # A call that failed may still have landed (no answer is not a
                # no): Cubby is read before anything is sent again.
                if not link.push_attempts or cubby_status(link.task_id) != want:
                    ops_cubby_push.set_task_status(db, link.task_id, want, close_in_cubby_on)
            except ops_cubby_push.PushOff:
                break
            except Exception as e:  # noqa: BLE001 - CubbyError and anything on the way
                db.refresh(link)
                if link.push_status != want:
                    continue                     # changed again meanwhile: that waits its own turn
                link.push_attempts = int(link.push_attempts or 0) + 1
                link.push_error = f"{getattr(e, 'message', '') or type(e).__name__}"[:300]
                link.updated_at = _now()
                failed += 1
                db.commit()
                continue
            # Someone may have ticked it again while Cubby was answering: what
            # they did last keeps waiting (as push_edits).
            db.refresh(link)
            link.status = want
            if link.push_status == want:
                _nothing_to_send(link)
            link.pushed_at = _now()
            link.updated_at = link.pushed_at
            sent += 1
            db.commit()
            t = db.query(models.Task).filter(models.Task.id == link.nexus_task_id).first()
            if t is not None:
                _cubby_note(db, t, "Completed in Cubby" if want == "COMPLETED" else "Reopened in Cubby")
                db.commit()
        return {"status": "ok", "sent": sent, "failed": failed}
    finally:
        db.close()


def push_edits(limit: int = 50) -> dict:
    """Send queued description and due date edits to Cubby, one field a call.
    What goes is the task's value NOW. Blocking."""
    import models
    import ops_cubby_push
    from database import SessionLocal
    if job_switch.off(JOB_KEY):
        return {"status": "off", "sent": 0}
    db = SessionLocal()
    try:
        if not edits_to_cubby_on(db):
            return {"status": "waiting", "sent": 0}
        if not ops_cubby_push.write_configured():
            return {"status": "no-key", "sent": 0}
        L = models.CubbyTaskLink
        ids = [r[0] for r in db.query(L.task_id)
               .filter(L.edit_fields != "", L.edit_attempts < PUSH_MAX_ATTEMPTS)
               .order_by(L.updated_at).limit(limit).all()]
        sent = failed = 0
        for tid in ids:
            link = db.query(L).filter(L.task_id == tid).first()
            t = db.query(models.Task).filter(models.Task.id == link.nexus_task_id).first()
            if t is None or (link.status or "OPEN") != "OPEN":
                link.edit_fields, link.edit_attempts, link.edit_error = "", 0, ""
                db.commit()
                continue
            values, done, errors, final = {}, [], [], True
            for field in _edit_fields(link):
                value = (t.due_on or "")[:10] if field == "due_on" else _plain(t.description)
                values[field] = value
                cubbys = (link.due_date or "") if field == "due_on" else link.cubby_description
                if value == cubbys:
                    done.append((field, False))      # put back before it was sent
                    continue
                try:
                    ops_cubby_push.edit_task(db, tid, "dueDate" if field == "due_on" else "description",
                                             value or None, edits_to_cubby_on)
                    done.append((field, True))
                except ops_cubby_push.PushOff:
                    final = False
                except Exception as e:  # noqa: BLE001 - CubbyError and anything on the way
                    errors.append(f"{EDIT_WORDS[field]}: {getattr(e, 'message', '') or type(e).__name__}")
                    final = final and getattr(e, "status", 0) == 400    # Cubby's answer will not change
            # Someone may have edited again meanwhile: what no longer matches
            # what was sent keeps waiting.
            db.refresh(link)
            db.refresh(t)
            landed = []
            for field, went in done:
                if went:
                    landed.append(EDIT_WORDS[field])
                    if field == "due_on":
                        link.due_date = values[field]
                    else:
                        link.cubby_description = values[field]
            now_is = {"due_on": (t.due_on or "")[:10], "description": _plain(t.description)}
            settled = {f for f, _ in done if now_is[f] == values[f]}
            edited_again = any(now_is[f] != v for f, v in values.items())
            left = [f for f in _edit_fields(link) if f not in settled]
            link.edit_fields = ",".join(left)
            link.edit_error = "; ".join(errors)[:300] if left else ""
            if not left or edited_again:
                link.edit_attempts = 0
            elif errors:
                link.edit_attempts = PUSH_MAX_ATTEMPTS if final else int(link.edit_attempts or 0) + 1
            link.updated_at = _now()
            if landed:
                sent += 1
                link.pushed_at = link.updated_at
                _cubby_note(db, t, "Sent to Cubby: " + ", ".join(landed))
            failed += 1 if errors else 0
            db.commit()
        return {"status": "ok", "sent": sent, "failed": failed}
    finally:
        db.close()


async def cubby_task_push_loop():
    """Deployed worker only (main.py). Every minute, in a thread."""
    import asyncio
    await asyncio.sleep(PUSH_FIRST_DELAY_SEC)
    while True:
        try:
            # Edits first: Cubby refuses an edit to a task already completed.
            r = await asyncio.to_thread(push_edits)
            if r.get("sent"):
                print(f"[cubby-tasks] sent edits on {r['sent']} task(s) to Cubby")
        except Exception as e:  # noqa: BLE001
            print(f"[cubby-tasks] edit push error: {type(e).__name__}")
        try:
            r = await asyncio.to_thread(push_pending)
            if r.get("sent"):
                print(f"[cubby-tasks] sent {r['sent']} change(s) to Cubby")
        except Exception as e:  # noqa: BLE001
            print(f"[cubby-tasks] push loop error: {type(e).__name__}")
        await asyncio.sleep(PUSH_EVERY_SEC)


# ── What a screen asks ───────────────────────────────────────────────────────

def link_for_task(db, nexus_task_id: str) -> dict | None:
    """The drawer's "From Cubby" row."""
    import cubby
    import models
    link = db.query(models.CubbyTaskLink).filter(models.CubbyTaskLink.nexus_task_id == nexus_task_id).first()
    if link is None:
        return None
    fac = db.query(models.CubbyFacility).filter(models.CubbyFacility.facility_id == link.facility_id).first()
    return {
        "cubbyTaskId": link.task_id, "facilityId": link.facility_id, "url": cubby.task_url(link.task_id),
        "facilityName": (fac.name if fac else "") or link.facility_id,
        "unitName": link.unit_name or "", "status": link.status or "OPEN",
        "tenantName": _tenant_name(db, link),
        "assignedNames": list(link.assigned_names or []), "groupNames": list(link.group_names or []),
        "createdBy": link.created_by_name or "", "automated": bool(link.workflow_generated),
        "dueDate": link.due_date or "", "pushStatus": link.push_status or "", "pushError": link.push_error or "",
        "editsWaiting": [EDIT_WORDS[f] for f in _edit_fields(link)]
        if int(link.edit_attempts or 0) < PUSH_MAX_ATTEMPTS else [], "editError": link.edit_error or "",
        "pushedAt": link.pushed_at or "", "lastSeenAt": link.last_seen_at or "",
    }


def _tenant_name(db, link) -> str:
    """The tenant a task concerns, by the name Cubby's customer list gives."""
    import models
    if not link.customer_id:
        return ""
    c = db.query(models.CubbyCustomer).filter(
        models.CubbyCustomer.id == f"{link.facility_id}:{link.customer_id}").first()
    return (c.name or "").strip() if c else ""


def overview(db) -> dict:
    """Settings: the switches, the map, the facilities and projects to map
    between, the last run and the push queue."""
    import models
    import ops_cubby_push
    cfg = settings(db)
    facilities = [{"id": f.facility_id, "name": f.name or f.facility_id,
                   "internalName": ((f.data or {}).get("internalName") or "").strip()}
                  for f in db.query(models.CubbyFacility).filter(models.CubbyFacility.enabled.is_(True))
                  .order_by(models.CubbyFacility.name).all()]
    projects = [{"id": p.id, "name": p.name, "ownerEmail": p.owner_email or ""}
                for p in db.query(models.TaskProject).filter(models.TaskProject.archived.is_(False))
                .order_by(models.TaskProject.name).all()]
    links = db.query(models.CubbyTaskLink).all()
    pending = [l for l in links if l.push_status]
    edits = [l for l in links if _edit_fields(l)]
    import cubby_warehouse
    return {
        "on": cfg["on"], "closeInCubby": cfg["closeInCubby"], "editInCubby": cfg["editInCubby"],
        "writesHere": ops_cubby_push.writes_allowed_here(), "projects": cfg["projects"],
        "managers": cfg["managers"],
        "updatedBy": cfg["updatedBy"], "updatedAt": cfg["updatedAt"],
        "facilities": facilities, "projectOptions": projects,
        "warehouseConfigured": cubby_warehouse.configured(),
        "writeConfigured": ops_cubby_push.write_configured(), "writeKeyEnv": ops_cubby_push.WRITE_KEY_ENV,
        "linked": len(links), "linkedOpen": sum(1 for l in links if l.status == "OPEN"),
        "pending": len(pending), "pendingEdits": len(edits),
        "pendingErrors": [{"title": l.title, "error": l.push_error, "attempts": l.push_attempts}
                          for l in pending if l.push_error][:20]
        + [{"title": l.title, "error": l.edit_error, "attempts": l.edit_attempts, "edit": True}
           for l in edits if l.edit_error][:20],
        "stuck": sum(1 for l in pending if int(l.push_attempts or 0) >= PUSH_MAX_ATTEMPTS)
        + sum(1 for l in edits if int(l.edit_attempts or 0) >= PUSH_MAX_ATTEMPTS),
        "lastRun": last_run(db),
    }
