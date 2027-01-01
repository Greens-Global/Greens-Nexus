"""Due-date accountability for tasks (Neil, Sep 24).

"I don't want to penalize Sagar for not finishing it, but he needs to realize
he's not meeting his own deadline - using data, not a random opinion of a
manager." Three pieces, all kept on the task row (see models.Task):

  • due_history - every move of due_on: who, when, from/to, and where it came
    from (the app, a bulk edit, Asana, or an accepted proposal). Nexus used to
    log status and assignee changes but never a due date, so an extension left
    no trace at all.
  • due_extension_count - how many of those moves pushed an AGREED date later.
    Setting the first date, moving it earlier, clearing it, or renegotiating a
    target the assignee never confirmed are not extensions. Counted whoever
    made the move; the history says who, so the badge is never a mystery.
  • due_agreement / due_proposal - the negotiation. The requester sets a
    target ("pending"); the assignee confirms it ("accepted") or proposes
    another date ("proposed"), which the requester accepts or declines. A date
    the assignee sets themselves is theirs by definition ("accepted").

  • Extension approval (Sagar, Oct 13 2026) - an extension needs a yes from
    the requester or an assignee's manager when it would be the 3rd or later,
    or would land more than a calendar month after the first agreed date
    (baseline_of). It is held as a request ("extension_requested", the date in
    due_proposal) and the task keeps its current date until one of them
    approves; declined or unanswered, the current date stands. Someone who can
    approve it (or a manager) moving the date is not asked anything.

Every due_on write in the app goes through record_due_change so the three can
never disagree. No emails are sent from here - the caller decides, because the
bulk and Asana paths must not mail anyone per row.
"""
from __future__ import annotations

import calendar
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from sqlalchemy import func
from sqlalchemy.orm import Session

import models
from routers.task_util import log_activity, now_iso, task_assignees, task_notify
import task_history

AGREED = ("", "accepted")      # "" = legacy row, or a date nobody needs to confirm
# While an extension waits for approval the CURRENT date is still the agreed one.
REQUESTED = "extension_requested"
SOURCES = ("app", "bulk", "asana", "cubby", "proposal", "counter", "automation", "cascade",   # cubby: cubby_tasks.py   # automation: task_automation.py; cascade: task_schedule.py (Oct 2026)
           "approved", "auto")   # auto: automatic scheduling, task_schedule.reschedule_successors (11/08/2026)
# The 3rd extension onward needs approval - and so does any that lands more
# than a calendar month after the first agreed date.
APPROVAL_FROM = 3
# Managers hear about a task on its 3rd extension, then every 3rd after that -
# "I would love to know that the task was extended 9 times" without a bell
# ping for every single push.
MANAGER_ALERT_EVERY = 3


def us_date(iso: str) -> str:
    """YYYY-MM-DD → MM/DD/YYYY (CLAUDE.md: US dates in anything a person reads)."""
    try:
        return date.fromisoformat((iso or "")[:10]).strftime("%m/%d/%Y")
    except ValueError:
        return iso or ""


def requester_of(t: models.Task) -> str:
    """Whoever asked for the work - the creator, else the owner. Asana-synced
    rows often have no creator, which is why owner is the fallback."""
    return ((t.created_by or t.owner_email or "")).strip().lower()


def _is_assignee(t: models.Task, email: str) -> bool:
    return bool(email) and email.strip().lower() in task_assignees(t)


def _log(db: Session, t: models.Task, type_: str, actor: str, detail: str, change: dict | None = None) -> None:
    """Activity row + its id on the task, so it shows on the task's timeline.
    Callers that rebuild t.activity_ids from a local list must call into this
    module AFTER assigning that list, or the id is overwritten. `change` is
    the row's field-history entry (task_history.py)."""
    aid = log_activity(db, type=type_, actor_email=actor, entity_id=t.id, entity_code=t.code or "",
                       entity_title=t.title or "", detail=detail, change=change)
    t.activity_ids = list(t.activity_ids or []) + [aid]


def last_cleared(t: models.Task) -> tuple[str, str]:
    """The date a task held before its due date was cleared, and the agreement
    it stood at then - ("", "") when there is none to go by.

    Clearing a date and setting a later one used to count as "setting the
    first date": no extension, no approval, a clean count (Oct 21 2026). The
    date being replaced is the one the latest clear removed. Only a clear
    recorded by record_due_change since then counts - it carries the
    agreement it stood at. A clear logged before (no "agreement" on the
    entry) is not a baseline: a date set after it behaves exactly as it
    always did (a first date)."""
    for h in reversed(t.due_history if isinstance(t.due_history, list) else []):
        if not isinstance(h, dict):
            continue
        if (h.get("to") or "")[:10]:
            return "", ""          # the latest entry set a date: no clear to go by
        if "agreement" not in h:
            return "", ""          # a clear from before this was recorded: as on dev
        return (h.get("from") or "")[:10], (h.get("agreement") or "")
    return "", ""


def _replaced(t: models.Task, old: str) -> tuple[str, str]:
    """The date a move replaces and the agreement it stood at: `old` itself,
    or - when the task holds no date right now - the one it was cleared from."""
    old = (old or "")[:10]
    if old:
        return old, (t.due_agreement or "")
    return last_cleared(t)


def is_extension(t: models.Task, old: str, new: str, source: str) -> bool:
    """A later date replacing an agreed one. Read BEFORE the agreement moves.
    With no current date, the date replaced is the one it was cleared from -
    clearing first is not a way around the count (see last_cleared)."""
    new = (new or "")[:10]
    if t.cubby_task_id:
        return False      # never agreed here, so never an extension (settle_agreement)
    old, agreement = _replaced(t, old)
    return (bool(old) and bool(new) and new > old and source != "proposal"
            and agreement in (*AGREED, REQUESTED))


def add_month(iso: str) -> str:
    """The same day a calendar month later, kept inside short months
    (01/31 -> 02/28)."""
    d = date.fromisoformat(iso[:10])
    y, m = (d.year + 1, 1) if d.month == 12 else (d.year, d.month + 1)
    return date(y, m, min(d.day, calendar.monthrange(y, m)[1])).isoformat()


def baseline_of(t: models.Task, current: str | None = None) -> str:
    """The first agreed date: where the first extension started from, or -
    with none yet - the agreed date now (`current`, when the caller has
    already written the new one onto the task)."""
    for h in (t.due_history or []):
        if h.get("extension") and h.get("from"):
            return h["from"][:10]
    return ((t.due_on if current is None else current) or "")[:10]


def people_on(db: Session, tasks: list) -> dict:
    """{email: {"left": bool, "manager": email}} for everyone who may be asked
    about these tasks' dates - creator, owner, assignees and the assignees'
    managers - in two reads however many tasks. Left = every People row for
    the address says so (a rehire's new row counts), as at sign-in. Someone
    with no People row (cubby@nexus) has not left."""
    def read(emails) -> dict:
        E, out = models.NexusEmployee, {}
        emails = sorted({(e or "").strip().lower() for e in emails} - {""})
        for em, status, mgr in (db.query(E.work_email, E.status, E.manager_email)
                                .filter(func.lower(E.work_email).in_(emails)).all() if emails else []):
            here = (status or "") != "offboarded"
            was = out.get(em.strip().lower())
            if was is None or (here and was["left"]):
                out[em.strip().lower()] = {"left": not here, "manager": (mgr or "").strip().lower()}
        return out
    people = read([e for t in tasks for e in (t.created_by, t.owner_email, *task_assignees(t))])
    people.update(read({p["manager"] for p in people.values()} - set(people)))
    return people


def has_left(people: dict, email: str) -> bool:
    return bool((people.get(email) or {}).get("left"))


def _asked_by(t: models.Task, people: dict) -> str:
    """The requester while they work here, then the owner - who must not be
    doing the work themselves, or they would answer their own ask."""
    req = requester_of(t)
    if req and not has_left(people, req):
        return req
    owner = (t.owner_email or "").strip().lower()
    return owner if owner and not has_left(people, owner) and owner not in task_assignees(t) else ""


def _managers_of(t: models.Task, people: dict) -> list[str]:
    assignees, out = task_assignees(t), []
    for a in assignees:
        mgr = (people.get(a) or {}).get("manager") or ""
        if mgr and mgr not in assignees and mgr not in out and not has_left(people, mgr):
            out.append(mgr)
    return out


def approvers_of(db: Session, t: models.Task, people: dict | None = None) -> list[str]:
    """Who can approve an extension: the requester (unless they are doing the
    work themselves) and each assignee's manager - never someone who left."""
    people = people_on(db, [t]) if people is None else people
    req = _asked_by(t, people)
    out = [req] if req and req not in task_assignees(t) else []
    return out + [m for m in _managers_of(t, people) if m not in out]


def deciders_of(db: Session, t: models.Task, people: dict | None = None) -> list[str]:
    """Who answers a date the assignee proposed: the requester; once they have
    left, the owner, else each assignee's manager. Offboarding moves the work
    but not who asked for it, and a question put to them is never answered."""
    people = people_on(db, [t]) if people is None else people
    who = _asked_by(t, people)
    return [who] if who else _managers_of(t, people)


def needs_approval(db: Session, t: models.Task, old: str, new: str, actor: str,
                   privileged: bool = False, people: dict | None = None) -> list[str]:
    """The people to ask before `actor` may move the date from `old` to `new`,
    or [] when the move can simply happen. Read BEFORE the date is written
    back - call with the agreement as it stands. `people`: people_on, when the
    caller read it for a batch."""
    old, new = (old or "")[:10], (new or "")[:10]
    if privileged or not is_extension(t, old, new, "app"):
        return []
    number = int(t.due_extension_count or 0) + 1
    base = baseline_of(t, _replaced(t, old)[0])
    if number < APPROVAL_FROM and new <= add_month(base):
        return []
    who = approvers_of(db, t, people)
    actor = (actor or "").strip().lower()
    if not who or actor in who:
        return []     # nobody to ask, or the asker is the one who would say yes
    return who


def request_extension(db: Session, t: models.Task, actor: str, new: str, approvers: list[str],
                      note: str = "", notify: bool = True, start_on: str = "") -> None:
    """Hold an extension for approval. The caller has put t.due_on back to the
    current date; it stays until an approver says yes (respond). `start_on`:
    a start date moved in the same edit (a Calendar / Timeline drag keeps the
    task's length) - held with it and applied on approval (Oct 22 2026)."""
    actor = (actor or "").strip().lower()
    number = int(t.due_extension_count or 0) + 1
    # With no current date (it was cleared first) the date being extended is
    # the one it was cleared from - see last_cleared.
    current = (t.due_on or "")[:10] or last_cleared(t)[0]
    base = baseline_of(t) or current
    over_month = bool(base) and new[:10] > add_month(base)
    t.due_agreement = REQUESTED
    t.due_proposal = {"dueOn": new[:10], "by": actor, "at": now_iso(), "note": (note or "")[:500],
                      "kind": "extension", "number": number, "approvers": list(approvers),
                      "overMonth": over_month, "baseline": base}
    if start_on:
        t.due_proposal["startOn"] = start_on[:10]
    detail = (f"asked to extend the due date from {us_date(current)} to {us_date(new)}"
              f" - extension #{number}, needs approval")
    if note:
        detail += f": {note[:200]}"
    _log(db, t, "due_extension_requested", actor, detail)
    if notify:
        for who in approvers:
            if who != actor:
                # Somebody who cannot open the task is told the title and the
                # two dates, and answers in Approvals (Neil, 01/01/2027).
                seen = may_open(db, t, who)
                why = f"{extension_reason(number, over_month, base)}: " if seen else ""
                task_notify(db, kind="task_due_extension_requested", for_email=who,
                            title="Extension Needs Your Approval",
                            body=f"{t.title} - {why}{us_date(t.due_on)} → {us_date(new)}",
                            task_id=t.id, nexus_action=ask_action(seen))


def may_open(db: Session, t: models.Task, email: str) -> bool:
    """Whether `email` may open `t` - the rule every task screen applies."""
    from routers.task_util import task_visible_to
    from task_project_follow import person_user
    return task_visible_to(db, person_user(db, email), t)


def ask_action(seen: bool) -> dict:
    """Where a date question's bell leads: the task, or Approvals for
    somebody who may answer it and not open the task."""
    return ({"view": "tasks", "sub": "mine", "label": "Review"} if seen
            else {"view": "approvals", "label": "Review"})


def extension_reason(number: int, over_month: bool, base: str) -> str:
    if number >= APPROVAL_FROM:
        return f"extension #{number}"
    return f"more than a month past {us_date(base)}"


def settle_agreement(t: models.Task, actor: str) -> None:
    """Where the negotiation stands after `actor` put the current date/assignees
    on the task. Used on create, on a date change, and on reassignment."""
    actor = (actor or "").strip().lower()
    assignees = task_assignees(t)
    t.due_proposal = None
    if not t.due_on or not assignees or t.cubby_task_id:
        # A Cubby task's date is Cubby's: nobody there to confirm it to, or to
        # propose another one to (Sagar, 12/15/2026).
        t.due_agreement = ""
    elif actor in assignees:
        t.due_agreement = "accepted"    # their own deadline
    else:
        t.due_agreement = "pending"     # somebody else's target - theirs to confirm


def init_due(t: models.Task, actor: str) -> None:
    """A new task's first date: the start of its history, and where the
    negotiation begins. No activity row - "created this task" already covers it."""
    if t.due_on:
        t.due_history = [{"at": now_iso(), "from": "", "to": t.due_on[:10], "by": (actor or "").lower(),
                          "source": "app", "extension": False}]
    settle_agreement(t, actor)


def record_due_change(db: Session, t: models.Task, old: str, new: str, *, actor: str,
                      source: str = "app", note: str = "", auto: bool = False) -> dict | None:
    """Log one move of t.due_on (already written by the caller) and keep the
    count and the agreement in step. Returns the history entry, or None when
    the date did not actually change. `auto` (automatic scheduling,
    task_schedule 11/08/2026): the engine's move writes the history row and
    nothing else - no extension counted, the agreement and any pending
    proposal left exactly as they stand, no manager alert."""
    old, new = (old or "")[:10], (new or "")[:10]
    if old == new:
        return None
    actor = (actor or "").strip().lower()
    ext = False if auto else is_extension(t, old, new, source)
    entry = {"at": now_iso(), "from": old, "to": new, "by": actor,
             "source": source if source in SOURCES else "app", "extension": ext}
    if note:
        entry["note"] = note[:500]
    if old and not new:
        # Where the agreement stood when the date was cleared, so setting a
        # later one afterwards is judged against it (last_cleared).
        entry["agreement"] = t.due_agreement or ""
    t.due_history = list(t.due_history or []) + [entry]
    if ext:
        t.due_extension_count = int(t.due_extension_count or 0) + 1

    if auto:
        pass   # the engine never speaks for anyone: the negotiation stays where it was
    elif source in ("proposal", "approved"):
        t.due_agreement, t.due_proposal = "accepted", None
    elif source != "asana":
        # An Asana edit has no Nexus actor to attribute a confirmation to, so
        # it leaves the negotiation where it was.
        settle_agreement(t, actor)

    if not old:
        detail = f"set the due date to {us_date(new)}"
    elif not new:
        detail = f"removed the due date (was {us_date(old)})"
    else:
        detail = f"changed the due date from {us_date(old)} to {us_date(new)}"
    if ext:
        n = t.due_extension_count
        detail += f" - extension #{n}"
    if source == "asana":
        detail += " (in Asana)"
    if source == "approved":
        detail += " (approved)"
    # The due date's field history is this row (task_history.due_change) -
    # every due_on write comes through here, so nothing else records it.
    _log(db, t, "due_changed", actor or "asana", detail, change=task_history.due_change(old, new))
    if ext and source != "approved":
        # An approved one was already put to the managers as a request.
        _alert_managers(db, t, actor)
    return entry


def _alert_managers(db: Session, t: models.Task, actor: str) -> None:
    """Bell (never email) to each assignee's manager on the 3rd, 6th, 9th...
    extension - the "management alert" Neil asked for, raised by data."""
    n = int(t.due_extension_count or 0)
    if n < MANAGER_ALERT_EVERY or n % MANAGER_ALERT_EVERY:
        return
    assignees = task_assignees(t)
    if not assignees:
        return
    rows = db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email.in_(assignees)).all()
    names = {(e.work_email or "").lower(): (e.display_name or f"{e.first_name or ''} {e.last_name or ''}".strip()
                                            or e.work_email) for e in rows}
    sent = set()
    for e in rows:
        mgr = (e.manager_email or "").strip().lower()
        if not mgr or mgr in sent or mgr == actor or mgr in assignees:
            continue
        sent.add(mgr)
        who = ", ".join(names.get(a, a) for a in assignees)
        task_notify(db, kind="task_due_extended", for_email=mgr,
                    title=f"Task Extended {n} Times",
                    body=f"{t.title} ({who}) - now due {us_date(t.due_on)}",
                    task_id=t.id, nexus_action={"view": "tasks", "sub": "mine", "label": "View task"})


# ── Negotiation ─────────────────────────────────────────────────────────────

def confirm(db: Session, t: models.Task, actor: str) -> None:
    t.due_agreement, t.due_proposal = "accepted", None
    _log(db, t, "due_confirmed", actor, f"confirmed the due date {us_date(t.due_on)}")
    req = requester_of(t)
    if req and req != actor:
        task_notify(db, kind="task_due_confirmed", for_email=req, title="Due Date Confirmed",
                    body=f"{t.title} - due {us_date(t.due_on)}", task_id=t.id,
                    nexus_action={"view": "tasks", "sub": "mine", "label": "View task"})


def propose(db: Session, t: models.Task, actor: str, due_on: str, note: str = "") -> None:
    deciders = deciders_of(db, t)
    t.due_agreement = "proposed"
    t.due_proposal = {"dueOn": due_on[:10], "by": actor, "at": now_iso(), "note": (note or "")[:500],
                      "approvers": deciders}
    detail = f"asked to move the due date from {us_date(t.due_on)} to {us_date(due_on)}"
    if note:
        detail += f": {note[:200]}"
    _log(db, t, "due_proposed", actor, detail)
    for who in deciders:
        if who != actor:
            task_notify(db, kind="task_due_proposed", for_email=who, title="New Due Date Proposed",
                        body=f"{t.title} - {us_date(t.due_on)} → {us_date(due_on)}", task_id=t.id,
                        nexus_action=ask_action(may_open(db, t, who)))


def respond(db: Session, t: models.Task, actor: str, accept: bool, note: str = "",
            counter_on: str = "") -> None:
    """Accept the proposed date, keep the current one, or suggest a third
    (`counter_on`) - which becomes the new target, back with the assignee to
    confirm. A counter is still negotiation, never an extension."""
    prop = t.due_proposal or {}
    proposer = (prop.get("by") or "").lower()
    if prop.get("kind") == "extension":
        _answer_extension(db, t, actor, accept, note)
        return
    if counter_on:
        old = t.due_on or ""
        t.due_on = counter_on[:10]
        record_due_change(db, t, old, t.due_on, actor=actor, source="counter", note=note)
        t.due_agreement, t.due_proposal = "pending", None
        title = "New Due Date Suggested"
        detail = f"suggested {us_date(t.due_on)} instead of {us_date(prop.get('dueOn') or '')}"
    elif accept:
        old = t.due_on or ""
        t.due_on = prop.get("dueOn") or old
        record_due_change(db, t, old, t.due_on, actor=actor, source="proposal", note=note)
        title = "Due Date Change Accepted"
        detail = f"accepted the new due date {us_date(t.due_on)}"
    else:
        t.due_agreement, t.due_proposal = "pending", None
        title = "Due Date Change Declined"
        detail = f"kept the due date {us_date(t.due_on)}"
    if note:
        detail += f": {note[:200]}"
    _log(db, t, "due_answered", actor, detail)
    for who in {proposer, *task_assignees(t)}:
        if who and who != actor:
            task_notify(db, kind="task_due_answered", for_email=who, title=title,
                        body=f"{t.title} - due {us_date(t.due_on)}", task_id=t.id,
                        nexus_action={"view": "tasks", "sub": "mine", "label": "View task"})


def _answer_extension(db: Session, t: models.Task, actor: str, accept: bool, note: str = "") -> None:
    """An approver's yes moves the date (and counts the extension); a no keeps
    the agreed date as it is."""
    prop = t.due_proposal or {}
    proposer = (prop.get("by") or "").lower()
    if accept:
        old = t.due_on or ""
        t.due_agreement = "accepted"      # the date being replaced is the agreed one
        t.due_on = prop.get("dueOn") or old
        if prop.get("startOn"):
            # Moved with it, so the task keeps its length - and recorded now,
            # credited like the due move below: the edit that asked for it
            # recorded nothing while it was held (routers/tasks.update_task).
            start_before = task_history.snapshot(t)
            t.start_on = prop["startOn"]
            task_history.record(db, t, start_before, actor, only={"startOn"})
        record_due_change(db, t, old, t.due_on, actor=actor, source="approved", note=note)
        title, detail = "Extension Approved", f"approved the extension to {us_date(t.due_on)}"
    else:
        t.due_agreement, t.due_proposal = "accepted", None
        title = "Extension Declined"
        detail = f"declined the extension to {us_date(prop.get('dueOn') or '')} - still due {us_date(t.due_on)}"
    if note:
        detail += f": {note[:200]}"
    _log(db, t, "due_answered", actor, detail)
    for who in {proposer, *task_assignees(t)}:
        if who and who != actor:
            task_notify(db, kind="task_due_answered", for_email=who, title=title,
                        body=f"{t.title} - due {us_date(t.due_on)}", task_id=t.id,
                        nexus_action={"view": "tasks", "sub": "mine", "label": "View task"})


def withdraw_extension(db: Session, t: models.Task, actor: str) -> None:
    """The asker takes the request back; the agreed date never moved."""
    prop = t.due_proposal or {}
    t.due_agreement, t.due_proposal = "accepted", None
    _log(db, t, "due_answered", actor, f"withdrew the extension to {us_date(prop.get('dueOn') or '')}")


# The main bell's two date questions (task_util.task_notify adds the prefix).
_ASK_BELLS = ("task_task_due_extension_requested", "task_task_due_proposed")


def _ask_over(db: Session, t: models.Task, prop: dict, actor: str, why: str) -> None:
    """A date question nobody has to answer any more: its bells are settled,
    the task's history says so and whoever asked is told."""
    import bell_settle
    bell_settle.settle(db, ref_id=t.id, types=_ASK_BELLS)
    _log(db, t, "due_answered", actor,
         f"closed the request to move the due date to {us_date(prop.get('dueOn') or '')} - {why}")
    who = (prop.get("by") or "").strip().lower()
    if who and who != (actor or "").strip().lower():
        task_notify(db, kind="task_due_answered", for_email=who, title="Due Date Request Closed",
                    body=f"{t.title} - {why}", task_id=t.id,
                    nexus_action={"view": "tasks", "sub": "mine", "label": "View task"})


def drop_ask(db: Session, t: models.Task, actor: str, why: str) -> None:
    """Take a waiting date question off a task that moved on without an
    answer (01/01/2027). The date stands where it is."""
    prop = t.due_proposal
    if (t.due_agreement or "") not in (REQUESTED, "proposed") or not isinstance(prop, dict):
        return
    t.due_agreement, t.due_proposal = ("accepted" if t.due_agreement == REQUESTED else "pending"), None
    _ask_over(db, t, prop, actor, why)


def keep_ask(db: Session, t: models.Task, before: tuple, actor: str) -> None:
    """After a push moved `t` (task_schedule.push_dependents): the question
    it was waiting on - `before` = (agreement, proposal) - stands while the
    date asked for is still later than the one it has now; once the push has
    passed it there is nothing left to ask, and the asker is told."""
    agreement, prop = before
    if agreement not in (REQUESTED, "proposed") or not isinstance(prop, dict):
        return
    if (prop.get("dueOn") or "") > (t.due_on or "")[:10]:
        t.due_agreement, t.due_proposal = agreement, prop
    else:
        _ask_over(db, t, prop, actor, f"the task moved to {us_date(t.due_on)} with the one it waits on")


# ── Per-person record ───────────────────────────────────────────────────────

def _zone_ok(tz: str) -> bool:
    try:
        return bool(tz) and bool(ZoneInfo(tz))
    except (ValueError, KeyError, OSError):
        return False


def _completed_day(t: models.Task, tz: str = "") -> str:
    """The day a task was finished, YYYY-MM-DD. With `tz` it is the day on
    THAT person's clock (12/16/2026): `completed_at` is a UTC timestamp and a
    due date is a plain local day, so a task finished at 6:00 PM in California
    on the day it was due read as finished the day after - late - by its UTC
    date. Without a zone, or for a stamp with no time in it, the stored day."""
    raw = (t.completed_at or "").strip()
    if tz and len(raw) > 10:
        try:
            at = datetime.fromisoformat(raw.replace("Z", "+00:00"))
            if at.tzinfo is None:
                at = at.replace(tzinfo=timezone.utc)
            return at.astimezone(ZoneInfo(tz)).date().isoformat()
        except (ValueError, KeyError, OSError):
            pass          # an odd stamp or zone: fall back to the stored day
    return raw[:10]


def person_record(tasks: list, email: str, *, days: int = 90, today: date | None = None, tz: str = "") -> dict:
    """How a person does against their deadlines: open work plus everything
    they finished in the last `days` days, among tasks assigned to them.

    Deliberately facts, not a score - "this person extends a lot" can mean
    overloaded as easily as careless, and the manager reading it knows which.
    `flags` are the patterns worth a conversation.

    `tz` is the person's own zone (item_due.zone_for): on time, late and
    overdue are judged by their day, never the server's."""
    email = (email or "").strip().lower()
    if today is None:
        today = datetime.now(ZoneInfo(tz)).date() if _zone_ok(tz) else date.today()
    since = (today - timedelta(days=days)).isoformat()
    today_iso = today.isoformat()
    mine = [t for t in tasks if email in task_assignees(t)]
    in_window = [t for t in mine if not t.completed or _completed_day(t, tz) >= since]

    dated_done = [t for t in in_window if t.completed and t.due_on and _completed_day(t, tz)]
    late = [t for t in dated_done if _completed_day(t, tz) > t.due_on[:10]]
    open_overdue = [t for t in in_window if not t.completed and t.due_on and t.due_on[:10] < today_iso]
    extended = [t for t in in_window if int(t.due_extension_count or 0) > 0]
    total_ext = sum(int(t.due_extension_count or 0) for t in in_window)
    self_ext = sum(1 for t in in_window for h in (t.due_history or [])
                   if h.get("extension") and (h.get("by") or "").lower() == email)
    stale = [t for t in in_window if not t.completed and int(t.due_extension_count or 0) >= 3]
    awaiting = [t for t in in_window if not t.completed and (t.due_agreement or "") == "pending"]
    ext_waiting = [t for t in in_window if not t.completed and (t.due_agreement or "") == REQUESTED]

    on_time_pct = round(100 * (len(dated_done) - len(late)) / len(dated_done)) if dated_done else None
    flags = []
    if len(dated_done) >= 5 and on_time_pct is not None and on_time_pct < 70:
        flags.append(f"Finished {100 - on_time_pct}% of dated tasks late")
    if stale:
        flags.append(f"{len(stale)} open task{'s' if len(stale) != 1 else ''} extended 3+ times")
    if len(open_overdue) >= 5:
        flags.append(f"{len(open_overdue)} tasks overdue right now")

    def brief(t):
        return {"id": t.id, "code": t.code or "", "title": t.title, "dueOn": t.due_on or None,
                "extensions": int(t.due_extension_count or 0), "completed": bool(t.completed)}

    return {
        "windowDays": days,
        "completedWithDueDate": len(dated_done),
        "completedLate": len(late),
        "onTimePct": on_time_pct,
        "openOverdue": len(open_overdue),
        "tasksExtended": len(extended),
        "totalExtensions": total_ext,
        "selfExtensions": self_ext,
        "awaitingConfirmation": len(awaiting),
        "extensionsAwaitingApproval": len(ext_waiting),
        "mostExtended": [brief(t) for t in sorted(extended, key=lambda t: -int(t.due_extension_count or 0))[:5]],
        "flags": flags,
    }
