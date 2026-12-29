"""Everyday reads on the Nexus MCP server: My Day, who is around today, Nexus
Status and the person's notes.

READ ONLY. Each tool calls its module's own reader, so who may see what stays
that module's rule and is asked at every call:
  my_day        routers.task_my_day.get_my_day, behind the Tasks door
  who_is_in     routers.directory.contact_directory (the company wall, staff only)
  nexus_status  routers.status.snapshot (a job's post only for those who may open the job)
  find_notes    routers.notes.search_notes (own notes and the ones shared with the caller)
  get_note      routers.notes._get_or_404 (the 404 the screen gives a stranger)

Never from here, on purpose: why somebody is away (the type or note of time
off or leave - "Away" and a date is all), a phone number, a personal email,
Teams presence; who posted a Status update, who it was told to or who pressed
Me Too; a board's drawing; a Teams transcript.

Two readers are NOT the route, because the route writes on a read:
`notes.get_note` marks the note seen by the caller (the owner's Seen By), and
`status.read_status` runs the one-time Known Issues import. Each tool calls
the read rule underneath instead.
"""
from __future__ import annotations

import re

from fastapi import HTTPException
from sqlalchemy.orm import Session

import models

TEXT_MAX = 12000              # characters of a note a part (nexus_mcp_tools.TEXT_MAX)
UPDATE_MAX = 600              # characters of a Status post's latest update
PEOPLE_MAX = NOTES_MAX = 20
_RO = {"readOnlyHint": True, "destructiveHint": False, "idempotentHint": True, "openWorldHint": False}
_WORDS = {"type": "string", "minLength": 2, "maxLength": 200}


def _tool(name: str, title: str, description: str, required: list, props: dict) -> dict:
    return {"name": name, "title": title, "description": description, "annotations": dict(_RO),
            "inputSchema": {"type": "object", "additionalProperties": False, "required": required, "properties": props}}


READ_TOOLS = [
    _tool("my_day", "My Day",
          "The caller's My Day list for today (their own local day), in its order, and the suggestions under it: "
          "Overdue, Due Tomorrow, In Progress and Recently Assigned, ten each at most. Nobody else's list.", [], {}),
    _tool("who_is_in", "Who Is In",
          "Who is around today, from the Contact Directory: name, work email, job title, department, today's state "
          "(On Shift, On Break, Off Shift, Out Part of Today, Away, Company Holiday), their time zone, local time and "
          "working hours. Someone away is \"Away\" with the date it runs through - never why. No phone numbers.",
          ["query"], {"query": {**_WORDS, "description": "A person's name, or a department or job title."},
                      "limit": {"type": "integer", "minimum": 1, "maximum": PEOPLE_MAX}}),
    _tool("nexus_status", "Nexus Status",
          "What is broken or planned right now, as What's New > Status shows it to the caller: open incidents and "
          "planned windows, newest first, each with what it affects and its latest update. Resolved posts are left out.",
          [], {"module": {"type": "string", "minLength": 0, "maxLength": 80,
                          "description": "A module to narrow to, like \"Tasks\". Leave out for everything."}}),
    _tool("find_notes", "Find Notes",
          "The caller's own notes and boards, and the ones shared with them, whose title or words hold the phrase. "
          "get_note reads one.",
          ["query"], {"query": {**_WORDS, "description": "Words from the note, in any order."},
                      "limit": {"type": "integer", "minimum": 1, "maximum": NOTES_MAX}}),
    _tool("get_note", "Get Note",
          "The text of one note the caller owns or was shared. A long note comes in parts: pass next_offset back as "
          "offset. A board is a drawing and is opened in Nexus.",
          ["id"], {"id": {"type": "string", "minLength": 1, "maxLength": 80, "description": "The note's id, from find_notes."},
                   "offset": {"type": "integer", "minimum": 0}}),
]
READS = {t["name"] for t in READ_TOOLS}


def _tasks_door(user: dict, db: Session) -> dict:
    import nexus_mcp_tools as T   # here, not at the top: nexus_mcp_tools imports the tool files
    return T._tasks_user(user, db)


def hidden(names, user: dict, db: Session) -> set:
    """Of these tools, the ones this person must not be shown. Only My Day has a
    door of its own (Tasks); the rest are open to everyone on staff."""
    if "my_day" not in names:
        return set()
    try:
        _tasks_door(user, db)
        return set()
    except HTTPException:
        return {"my_day"}


# ── My Day ───────────────────────────────────────────────────────────────────
def my_day(args: dict, user: dict, db: Session) -> dict:
    import nexus_mcp_tools as T
    from routers import task_my_day
    u = _tasks_door(user, db)
    got = task_my_day.get_my_day(day="", user=u, db=db)   # "" = the server works out the person's own day
    names = {p.id: p.name or "" for p in T._projects(u, db)}   # only projects the caller may see are named

    def row(t: dict) -> dict:
        pid = t.get("projectId") or next(iter(t.get("projectIds") or []), "")
        return {"id": t["id"], "code": t.get("code") or "", "title": t.get("title") or "",
                "dueOn": (t.get("dueOn") or "")[:10], "priority": t.get("priority") or "",
                "status": t.get("status") or "", "completed": bool(t.get("completed")),
                "projectName": names.get(pid, "")}

    return {"day": got["day"], "tasks": [row(t) for t in got["tasks"]],
            "suggestions": [{"group": g["key"], "tasks": [row(t) for t in g["tasks"]]} for g in got["suggestions"]]}


# ── Who is in ────────────────────────────────────────────────────────────────
# The directory's states. A clock state's label and detail are times only and
# pass as they are; "off" is BOTH time off and leave and reads "Away" - the
# directory's own two labels would tell one from the other.
_CLOCK_STATES = ("in", "break", "out", "scheduled")
_THROUGH = re.compile(r"^through (\d{2})/(\d{2})/(\d{4})$")
_TIMES = re.compile(r"^\d{1,2}:\d{2} [AP]M - \d{1,2}:\d{2} [AP]M$")


def _state(av) -> dict:
    """Today's state from the directory's stamp - by state, key by key, so a
    word the directory adds later never rides out with it."""
    state, label, detail = ((av or {}).get(k) or "" for k in ("state", "label", "detail"))
    if state in _CLOCK_STATES:
        return {"today": label, **({"detail": detail} if detail else {})}
    if state == "partial":
        return {"today": label, **({"detail": detail} if _TIMES.match(detail) else {})}
    if state == "holiday":
        return {"today": label, **({"holiday": detail} if detail else {})}
    if state == "off":
        m = _THROUGH.match(detail)
        return {"today": "Away", **({"awayThrough": f"{m.group(3)}-{m.group(1)}-{m.group(2)}"} if m else {})}
    return {"today": "Not known"}


def _starts_a_word(word: str, text: str) -> bool:
    return any(x.startswith(word) for x in re.split(r"[^\w]+", text))


def who_is_in(args: dict, user: dict, db: Session) -> dict:
    from routers import directory
    people = directory.contact_directory(user=dict(user), db=db)["people"]
    words = args["query"].casefold().split()

    def by_name(p) -> bool:
        return all(_starts_a_word(w, p["name"].casefold()) for w in words)

    def fits(p) -> bool:
        where = f"{p['department']} {p['jobTitle']}".casefold()
        # Two letters ("IT", "HR") must start a word: anywhere, "it" is in Facilities and Security.
        return all(_starts_a_word(w, p["name"].casefold()) or (w in where if len(w) > 2 else _starts_a_word(w, where))
                   for w in words)

    hits = sorted((p for p in people if fits(p)), key=lambda p: (not by_name(p), p["name"].casefold()))
    out = []
    for p in hits[:int(args.get("limit") or 10)]:
        row = {"name": p["name"], "email": p["email"], "jobTitle": p["jobTitle"], "department": p["department"],
               **_state(p.get("availability")), "timeZone": p.get("timeZone") or ""}
        if row["timeZone"]:
            row["localTime"] = directory._local_now(row["timeZone"]).strftime("%Y-%m-%dT%H:%M")
        if p.get("workStart") and p.get("workEnd"):
            row["workingHours"] = f"{p['workStart']} - {p['workEnd']}"
        out.append(row)
    return {"people": out, "total": len(hits),
            "note": ("Nobody on the Contact Directory matches that." if not hits else
                     "\"Not known\" is someone who does not use the Time Clock and has nothing on the calendar today. "
                     "Why somebody is away is not said here.")}


# ── Nexus Status ─────────────────────────────────────────────────────────────
_SEVERITY = {"down": "Down", "slow": "Slow", "info": "Notice", "maintenance": "Maintenance"}
_PHASE = {"open": "Open", "upcoming": "Planned, not started yet", "in_progress": "Planned work under way"}


def _squash(s: str) -> str:
    return re.sub(r"[^a-z0-9]", "", (s or "").lower())


def nexus_status(args: dict, user: dict, db: Session) -> dict:
    from routers import status
    u = status._inside(dict(user))
    got = status.snapshot(db, u)      # the page's own read; read_status would also run the one-time import
    want = _squash(args.get("module") or "")
    # A post names a module by its key ("myhr"); people say its name ("Workday"). Both find it.
    from audit_modules import MODULE_LABELS
    posts = []
    for d in got["open"] + got["planned"]:
        mods = list(d.get("modules") or [])
        said = [_squash(m) for m in mods] + [_squash(MODULE_LABELS.get(m) or "") for m in mods]
        if want and status.ALL not in mods and not any(s and (want in s or s in want) for s in said):
            continue
        planned = d["kind"] == "planned"
        last = (d.get("updates") or [None])[-1] or {}
        text = (last.get("body") or "").strip()
        posts.append({k: v for k, v in {
            "title": d["title"], "kind": "Planned Window" if planned else "Incident",
            "severity": _SEVERITY.get("maintenance" if planned else d.get("impact"), "Notice"),
            "state": _PHASE.get(d.get("phase"), ""),
            "stage": "" if planned else status.STAGE_WORDS.get(d.get("stage"), ""),
            "modules": ["All of Nexus" if m == status.ALL else (MODULE_LABELS.get(m) or m) for m in mods],
            "systems": [status.SYSTEMS[k] for k in d.get("systems") or [] if k in status.SYSTEMS],
            "locations": sorted(got["places"][i] for i in d.get("siteIds") or [] if got["places"].get(i)),
            "job": got["jobs"].get(d.get("jobId") or "", ""),
            "started": d.get("startsAt") or "", "ends": d.get("endsAt") or "",
            "nextUpdateAt": d.get("nextUpdateAt") or "",
            "latestUpdate": text[:UPDATE_MAX] + (" ... (cut)" if len(text) > UPDATE_MAX else ""),
            "latestUpdateAt": (last.get("at") or "") if text else "",
            "alsoHaveIt": int(d.get("meToo") or 0),              # a count, never the people
        }.items() if v not in ("", [], 0)})
    posts.sort(key=lambda p: p.get("started", ""), reverse=True)
    out = {"posts": posts, "asOf": got["now"]}
    if not posts:
        out["note"] = ("Nothing is reported down." if not want
                       else f"Nothing is reported for \"{args['module'].strip()}\" right now.")
    return out


# ── Notes ────────────────────────────────────────────────────────────────────
def _snippet(text: str, term: str, size: int = 220) -> str:
    text = " ".join((text or "").split())
    start = max(0, text.lower().find(term) - 60)          # the words around the first hit
    return ("... " if start else "") + text[start:start + size] + (" ..." if start + size < len(text) else "")


def find_notes(args: dict, user: dict, db: Session) -> dict:
    from routers import notes
    limit = int(args.get("limit") or 10)
    hits = notes.search_notes(q=args["query"], limit=limit, user=dict(user), db=db)["notes"]
    asked = [w for w in args["query"].lower().split() if len(w) >= 2][:5]
    if not hits and len(asked) > 1:
        # The module looks for the words as ONE phrase. When that finds nothing, each word is asked by
        # itself and the notes every word found are kept - still only notes that search gave this caller.
        found = [{h["id"]: h for h in notes.search_notes(q=w, limit=20, user=dict(user), db=db)["notes"]} for w in asked]
        hits = [h for i, h in found[0].items() if all(i in other for other in found[1:])][:limit]
    N = models.NexusNote
    # The route hands no words back; ONE read for the notes it already let through.
    words = dict(db.query(N.id, N.text).filter(N.id.in_([h["id"] for h in hits])).all()) if hits else {}
    term = args["query"].strip().lower()
    return {"notes": [{"id": h["id"], "kind": h["kind"], "title": h["title"], "day": h["day"],
                       "updatedAt": h["updatedAt"], "whose": "yours" if h["mine"] else "shared with you",
                       **({} if h["mine"] else {"owner": h["owner"]}),
                       "snippet": _snippet(words.get(h["id"]) or "", term)} for h in hits],
            **({} if hits else {"note": "No note of yours, or shared with you, holds that."})}


def get_note(args: dict, user: dict, db: Session) -> dict:
    import nexus_mcp_tools as T
    from routers import notes
    me = notes._me(dict(user))
    # Not notes.get_note: that marks the note seen by the caller, which the owner reads as Seen By.
    n, can = notes._get_or_404(db, args["id"].strip(), me)
    head = {"id": n.id, "kind": n.kind or "note", "title": n.title or "", "day": n.day or "",
            "updatedAt": n.updated_at or "", "whose": "yours" if can == "owner" else "shared with you"}
    if (n.kind or "note") == "board":
        return {**head, "text": "", "next_offset": None,
                "note": "This is a board - a drawing. Open it in Nexus under Dashboard > Notes."}
    text = T._plain(n.body or "", cap=notes.BODY_MAX * 2)     # the note's own words only, in full
    start = int(args.get("offset") or 0)
    end = start + TEXT_MAX
    return {**head, "text": text[start:end], "next_offset": end if end < len(text) else None}


RUN = {"my_day": my_day, "who_is_in": who_is_in, "nexus_status": nexus_status,
       "find_notes": find_notes, "get_note": get_note}
