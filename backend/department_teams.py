"""
A department's team in Microsoft Teams (Neil, 12/24/2026).

Someone who joins a department in Nexus joins its Microsoft team, and a team's
open channels come with it. A PRIVATE channel keeps a member list of its own in
Teams, so the department says which job titles also join each one (the level is
left off: "Area Manager" is Area Manager I, II and III).

How it works. A department is set in many places (hiring, People, a role
change, an exit, the Microsoft 365 sync) and the account may be made by
Provision or by IT, so this RECONCILES instead of hooking a button: every few
minutes it compares the active people of each department that has a team with
`department_team_members` (one row per person per team or private channel) and
adds who is missing.

What it never does:
  - It never takes out anyone it did not put in. A person who leaves or changes
    department comes out only where `added_by_nexus` is 1; an owner never does.
  - Changing the setting never takes anyone out - only a change of the PERSON.
  - It never adds twice: someone IT took out by hand afterwards stays out.
  - It never adds a guest, or an owner.
  - Dev never writes (dev_guard.FORCED_OFF and hr._entra_writes_enabled).

Permissions, setup and what each state means: docs/Teams-Membership-Setup.md.
Workflows > Automations switch: department_teams.
"""
import asyncio
import json
import re
import time
import uuid
from datetime import datetime, timedelta, timezone
from urllib.parse import quote

from sqlalchemy.orm import Session, load_only

import job_switch
import models
import shift_calendar as sc
from database import SessionLocal

JOB = "department_teams"
SYNC_SEC = 300
RETRY_SEC = 15 * 60        # a row that did not go is tried again after this
BATCH = 20                 # adds and removals a tick at most
WRITE_GAP_SEC = 2          # Microsoft asks for two seconds between membership writes
PAUSE_KEY = "department_teams.paused"
SETUP_DOC = "docs/Teams-Membership-Setup.md"
JOINS = ("active", "onboarding")
GUID = re.compile(r"^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$", re.I)

DENIED = (f"Microsoft has not given Nexus permission to manage team members yet - see {SETUP_DOC}.")

_paused_until: float = 0.0


def _now(now: datetime = None) -> str:
    return (now or datetime.now(timezone.utc)).strftime("%Y-%m-%dT%H:%M:%S")


def _key(s: str) -> str:
    return " ".join((s or "").split()).lower()


def base_title(title: str) -> str:
    """The job title without its level, as Microsoft 365 shows it."""
    from routers.hr import _m365_job_title
    return _m365_job_title(title)


# ── The setting ──────────────────────────────────────────────────────────────

def team_of(dept) -> dict:
    """{id, name, channels: [{id, name, titles}]}, or None with no team."""
    if dept is None or not (dept.teams_team_id or ""):
        return None
    return {"id": dept.teams_team_id, "name": dept.teams_team_name or "",
            "channels": [c for c in (dept.teams_channels or []) if isinstance(c, dict) and c.get("id")]}


def set_team(dept, want: dict, places: list) -> None:
    """Keep the picked team on the department. `places` is what the PICKER may
    see in Teams (routers/timeclock.my_channels): a team or a private channel
    they are not in is refused, so nobody opens a channel they cannot open
    themselves. What was already set may stay. Names are Microsoft's, never
    the browser's. Raises ValueError with the words to show."""
    was = team_of(dept) or {"id": "", "name": "", "channels": []}
    tid = str(want.get("id") or "").strip()
    if not tid:
        dept.teams_team_id, dept.teams_team_name, dept.teams_channels = "", "", []
        return
    if not GUID.match(tid):
        raise ValueError("Pick the team from the list.")
    seen = [p for p in places if p.get("teamId") == tid]
    if not seen and tid != was["id"]:
        raise ValueError("Pick a team you are a member of in Microsoft Teams.")
    old = {c["id"]: c for c in was["channels"]} if tid == was["id"] else {}
    private = {p["channelId"]: p.get("channelName") or "" for p in seen if p.get("membershipType") == "private"}
    channels = []
    for c in want.get("channels") or []:
        cid = str((c or {}).get("id") or "")
        titles = []
        for t in (c or {}).get("titles") or []:
            t = base_title(str(t))[:120]
            if t and _key(t) not in {_key(x) for x in titles}:
                titles.append(t)
        if not titles:
            continue
        if cid not in private and cid not in old:
            raise ValueError("Pick a private channel you are a member of in Microsoft Teams.")
        channels.append({"id": cid, "name": private.get(cid) or old[cid].get("name", ""), "titles": titles[:60]})
    dept.teams_team_id = tid
    dept.teams_team_name = seen[0].get("teamName") or "" if seen else was["name"]
    dept.teams_channels = channels


class _Rules:
    """Every department once, by company and name - a person carries the name."""

    def __init__(self, db: Session):
        self.by_id = {d.id: d for d in db.query(models.HrDepartment).all()}
        self._by_name = {(d.company_id or "", _key(d.name)): d for d in self.by_id.values()}

    def any(self) -> bool:
        return any(d.teams_team_id for d in self.by_id.values())

    def dept(self, emp):
        return self._by_name.get((emp.company or "", _key(emp.department))) if _key(emp.department) else None

    def wanted(self, emp) -> list:
        """[(team id, channel id, department)] - '' is the team itself, first."""
        if (emp.status or "") not in JOINS or (emp.identity_type or "internal") != "internal":
            return []
        d = self.dept(emp)
        team = team_of(d)
        if team is None or not ((emp.m365_id or "").strip() or (emp.work_email or "").strip()):
            return []
        mine = _key(base_title(emp.job_title))
        return [(team["id"], "", d)] + [(team["id"], c["id"], d) for c in team["channels"]
                                        if mine and mine in {_key(t) for t in c.get("titles") or []}]


# ── Microsoft ────────────────────────────────────────────────────────────────

class _Teams:
    """One tick's Graph: the member lists are read once each."""

    def __init__(self, graph):
        self.graph = graph
        self._members = {}
        self.writes = 0

    def _ask(self, method: str, path: str, body: dict = None) -> tuple:
        status, data = self.graph(method, path, body)
        if status in (429, 503):
            raise sc.GraphBusy(f"Microsoft is busy ({status}).")
        return status, data or {}

    def _base(self, team: str, channel: str) -> str:
        return f"/teams/{team}" + (f"/channels/{quote(channel, safe='')}" if channel else "") + "/members"

    def user_id(self, emp) -> str:
        """Their Microsoft id: the linked account, else the account whose
        sign-in name is exactly their work email. '' = there is none."""
        if (emp.m365_id or "").strip():
            return emp.m365_id.strip().lower()
        status, data = self._ask("GET", f"/users/{quote((emp.work_email or '').strip().lower())}?$select=id")
        if status == 404:
            return ""
        _read_ok(status, data)
        return str(data.get("id") or "").lower()

    def members(self, team: str, channel: str) -> dict:
        """{user id: {"id", "roles"}} for a team or a private channel."""
        k = (team, channel)
        if k not in self._members:
            out, path = {}, self._base(team, channel) + "?$top=999"
            while path:
                status, data = self._ask("GET", path)
                if status == 404:
                    raise sc.GraphError("Microsoft no longer has this " + ("channel." if channel else "team."))
                _read_ok(status, data)
                for m in data.get("value") or []:
                    if m.get("userId"):
                        out[m["userId"].lower()] = {"id": m.get("id") or "", "roles": m.get("roles") or []}
                nxt = str(data.get("@odata.nextLink") or "")
                path = nxt[len(sc.GRAPH):] if nxt.startswith(sc.GRAPH) else ""
            self._members[k] = out
        return self._members[k]

    def _gap(self) -> None:
        if self.writes:
            time.sleep(WRITE_GAP_SEC)
        self.writes += 1

    def add(self, team: str, channel: str, uid: str) -> None:
        self._gap()
        status, data = self._ask("POST", self._base(team, channel), {
            "@odata.type": "#microsoft.graph.aadUserConversationMember", "roles": [],
            "user@odata.bind": f"{sc.GRAPH}/users('{uid}')"})
        if status >= 300:
            raise sc.GraphError(_why(status, data))
        self.members(team, channel)[uid] = {"id": data.get("id") or "", "roles": []}

    def remove(self, team: str, channel: str, uid: str, member_id: str) -> None:
        self._gap()
        status, data = self._ask("DELETE", f"{self._base(team, channel)}/{quote(member_id, safe='')}")
        if status >= 300 and status != 404:      # 404: already out
            raise sc.GraphError(_why(status, data))
        self.members(team, channel).pop(uid, None)


def _why(status: int, data: dict) -> str:
    msg = ((data or {}).get("error") or {}).get("message") or ""
    return f"Microsoft answered {status}" + (f": {msg[:160]}" if msg else "")


def _read_ok(status: int, data: dict) -> None:
    if status in (401, 403):
        raise sc.GraphDenied(DENIED)
    if status >= 500:
        raise sc.GraphPaused(_why(status, data))
    if status >= 300:
        raise sc.GraphError(_why(status, data))


# ── The pass ─────────────────────────────────────────────────────────────────

def _out_for_the_person(rules: _Rules, row, emp) -> str:
    """What becomes of a row nobody asks for any more: 'remove' when the
    PERSON changed, 'drop' (forget it, leave them in) when the setting did,
    'hold' while they are away."""
    if emp is None:
        return "drop"                            # Removed From Nexus: not an exit
    if (emp.status or "") == "offboarded":
        return "remove"
    if (emp.status or "") not in JOINS:
        return "hold"
    was = rules.by_id.get(row.dept_id)
    if was is None:
        return "drop"                            # the department itself is gone
    if rules.dept(emp) is not was:
        return "remove"
    team = team_of(was)
    if team is None or team["id"] != row.team_id or not row.channel_id:
        return "drop"
    if row.channel_id not in {c["id"] for c in team["channels"]}:
        return "drop"
    return "remove" if _key(base_title(emp.job_title)) != _key(base_title(row.job_title)) else "drop"


def _save(row, state: str, now: datetime, error: str = "") -> None:
    row.state, row.last_error, row.updated_at = state, error[:300], _now(now)


def sync_once(db: Session, now: datetime = None, graph=None) -> dict:
    """One tick; commits after every person's step, so a failure in the middle
    keeps what was done. `paused` carries the reason when it stopped."""
    now = now or datetime.now(timezone.utc)
    out = {"added": 0, "found": 0, "removed": 0, "waiting": 0, "errors": 0, "paused": ""}
    M, N = models.DepartmentTeamMember, models.NexusEmployee
    rules = _Rules(db)
    rows = {(r.employee_id, r.team_id, r.channel_id or ""): r for r in db.query(M).all()}
    if not rows and not rules.any():
        return out                               # no department has a team: no token, no Graph
    people = {e.id: e for e in db.query(N).options(load_only(
        N.id, N.status, N.identity_type, N.company, N.department, N.job_title, N.m365_id, N.work_email)).all()}
    want = {(e.id, t, c): d for e in people.values() for t, c, d in rules.wanted(e)}
    retry_before = _now(now - timedelta(seconds=RETRY_SEC))

    def due(row) -> bool:
        return row is None or (row.state != "ok" and (row.state == "new" or (row.updated_at or "") <= retry_before))

    adds = [k for k in want if due(rows.get(k))]
    outs = [(k, _out_for_the_person(rules, r, people.get(k[0]))) for k, r in rows.items() if k not in want]
    for k, what in outs:
        if what == "drop" or (what == "remove" and not rows[k].added_by_nexus):
            db.delete(rows.pop(k))
    for k, d in want.items():                    # moved between companies, a new level: the row follows
        r = rows.get(k)
        if r is not None and (r.dept_id, r.job_title) != (d.id, people[k[0]].job_title or ""):
            r.dept_id, r.job_title = d.id, people[k[0]].job_title or ""
    db.commit()
    outs = [k for k, what in outs if what == "remove" and k in rows
            and (rows[k].state != "stuck" or (rows[k].updated_at or "") <= retry_before)]
    if not adds and not outs:
        return out
    if graph is None:
        graph = sc._graph_call
    ms = _Teams(graph)
    touched, fresh = set(), set()
    # A private channel after its team (Teams refuses the other way round),
    # and out of the channel before the team.
    adds.sort(key=lambda k: (bool(k[2]), k))
    outs.sort(key=lambda k: (not k[2], k))
    kept = {((people[e].m365_id or "").lower() or _key(people[e].work_email), t, c) for e, t, c in want}
    try:
        for k in outs:
            if ms.writes >= BATCH:
                break
            _take_out(db, ms, rows[k], people.get(k[0]), kept, now, out)
        for k in adds:
            if ms.writes >= BATCH:
                break
            eid, team, channel = k
            if channel and (eid in fresh or getattr(rows.get((eid, team, "")), "state", "") != "ok"):
                continue                         # Teams needs a moment after the team itself
            row = rows.get(k)
            if row is None:
                row = rows[k] = M(id=str(uuid.uuid4()), employee_id=eid, team_id=team, channel_id=channel,
                                  dept_id=want[k].id, job_title=people[eid].job_title or "", state="new",
                                  added_by_nexus=0, updated_at=_now(now))
                db.add(row)
                db.commit()
            _put_in(db, ms, row, people[eid], now, out)
            if row.state == "ok":
                touched.add(eid)
                fresh.add(eid)
    except sc.GraphPaused as d:
        db.rollback()
        out["paused"], out["wait"] = str(d), d.wait
    for eid in touched:                          # the checklist step ticks itself
        try:
            import hr_checklists
            hr_checklists.refresh_person(db, eid, "nexus")
            db.commit()
        except Exception as e:   # noqa: BLE001 - the daily pass ticks it otherwise
            db.rollback()
            print(f"[department-teams] checklist for {eid} not refreshed: {e}")
    return out


def _put_in(db, ms: _Teams, row, emp, now, out) -> None:
    try:
        uid = ms.user_id(emp)
        if not uid:
            _save(row, "waiting", now, f"Microsoft has no account for {emp.work_email} yet")
            out["waiting"] += 1
        else:
            there = ms.members(row.team_id, row.channel_id or "").get(uid)
            if there is None:
                ms.add(row.team_id, row.channel_id or "", uid)
                row.added_by_nexus = 1
                out["added"] += 1
            else:
                out["found"] += 1
            row.user_id = uid
            _save(row, "ok", now)
        db.commit()
    except sc.GraphPaused:
        raise
    except Exception as ex:   # noqa: BLE001 - one person never stops the rest
        db.rollback()
        _save(row, "error", now, str(ex))
        db.commit()
        out["errors"] += 1


def _take_out(db, ms: _Teams, row, emp, kept: set, now, out) -> None:
    """Only ever a row Nexus added itself (the caller's rule)."""
    try:
        uid = (row.user_id or "").lower()
        same = {(uid, row.team_id, row.channel_id or ""),
                (_key(emp.work_email) if emp is not None else "", row.team_id, row.channel_id or "")}
        if uid and not (same & kept):            # a rehire's new record still wants them in
            there = ms.members(row.team_id, row.channel_id or "").get(uid)
            if there is not None and "owner" not in there["roles"]:
                ms.remove(row.team_id, row.channel_id or "", uid, there["id"])
                out["removed"] += 1
        db.delete(row)
        db.commit()
    except sc.GraphPaused:
        raise
    except Exception as ex:   # noqa: BLE001
        db.rollback()
        _save(row, "stuck", now, str(ex))
        db.commit()
        out["errors"] += 1


# ── What the screens read ────────────────────────────────────────────────────

def _note_pause(db: Session, reason: str) -> None:
    """Why the last pass stopped, for whichever worker answers the screen.
    Written only when it changes."""
    row = db.get(models.NexusSetting, PAUSE_KEY)
    if (row.value if row is not None else "") == reason:
        return
    if row is None:
        row = models.NexusSetting(key=PAUSE_KEY)
        db.add(row)
    row.value, row.updated_by, row.updated_at = reason, "system", datetime.now(timezone.utc).isoformat()
    db.commit()


def people_of(db: Session, dept) -> dict:
    """The department's people and where each stands, in words."""
    rules = _Rules(db)
    team = team_of(rules.by_id.get(dept.id))
    N, M = models.NexusEmployee, models.DepartmentTeamMember
    people = [e for e in db.query(N).filter(N.company == dept.company_id, N.status.in_(JOINS)).all()
              if _key(e.department) == _key(dept.name) and (e.identity_type or "internal") == "internal"]
    rows = {(r.employee_id, r.channel_id or ""): r for r in
            db.query(M).filter(M.team_id == (team or {}).get("id", "-")).all()}
    names = {c["id"]: c["name"] for c in (team or {}).get("channels", [])}
    pause = db.get(models.NexusSetting, PAUSE_KEY)
    out = []
    for e in sorted(people, key=lambda e: (_key(e.first_name), _key(e.last_name))):
        row, state, words = rows.get((e.id, "")), "new", "Waiting for the next check"
        if row is not None and row.state == "ok":
            inside = [names[c] for _, c, _d in rules.wanted(e)
                      if c and c in names and getattr(rows.get((e.id, c)), "state", "") == "ok"]
            state, words = "in", "In the team" + (" and " + ", ".join(inside) if inside else "")
        elif row is not None and row.state == "waiting":
            state, words = "waiting", f"Waiting - {row.last_error}"
        elif row is not None and row.state == "error":
            state, words = "error", f"Could not be added - {row.last_error}"
        out.append({"id": e.id, "name": f"{e.first_name or ''} {e.last_name or ''}".strip(),
                    "title": e.job_title or "", "state": state, "words": words})
    return {"people": out, "paused": (pause.value or "") if pause is not None else ""}


def title_choices(db: Session, dept) -> list:
    """Job titles to offer for a private channel, levels left off: the
    department's own people first, then every job role."""
    N, G = models.NexusEmployee, models.NexusGroup
    mine = [t for (t, d) in db.query(N.job_title, N.department)
            .filter(N.company == dept.company_id, N.status.in_(JOINS)).all() if _key(d) == _key(dept.name)]
    roles = [n for (n,) in db.query(G.name).filter(G.is_job_role == 1).all()]
    out = []
    for group in (mine, roles):
        for t in sorted({base_title(t) for t in group if t}):
            if _key(t) not in {_key(x) for x in out}:
                out.append(t)
    return out


def team_name_for(db: Session, emp) -> str:
    """The team this person is about to join, for Provision. '' = none."""
    rules = _Rules(db)
    return (team_of(rules.dept(emp)) or {}).get("name", "") if rules.wanted(emp) else ""


def joined(db: Session, emp) -> bool:
    """The checklist's condition: in the department's team and in every
    private channel their job title opens. No team = not Nexus's to say."""
    want = _Rules(db).wanted(emp)
    if not want:
        return False
    M = models.DepartmentTeamMember
    ok = {(r.team_id, r.channel_id or "") for r in
          db.query(M).filter(M.employee_id == emp.id, M.state == "ok").all()}
    return all((t, c) in ok for t, c, _d in want)


# ── Set once (Neil, 12/24/2026: "Do all at the same time") ───────────────────

MARK = "department_teams.set_2026_12_24"
TENANT = "40966012-b88e-45c8-941a-341f87b9dc60"
# Greens' own teams, by department name, as Teams held them that day. The
# private channels are Neil's answers: Operations - Managers is the Area
# Managers and the Technical Manager, IT Development Team the IT Development
# titles, IT Support Team the IT Support titles. Every other private channel is
# left for a person to pick.
SEED = {
    "accounting": ("06fd853b-99f0-497c-8b51-8a84d7dde9ab", "Accounting", []),
    "administration": ("59ccbc0e-e5df-47e8-9987-93775894a2e1", "Administration", []),
    "construction": ("c0bb7777-55bc-4500-848e-6a7f0745a5e7", "Construction", []),
    "development": ("92b4962e-0b37-40ea-b712-7e768d20c2bb", "Development", []),
    "it": ("4a3f1be1-0e0b-4aaa-b899-dcf6dfc1825e", "IT", [
        {"id": "19:LqbBHGBBnqFMGrcnYGoWlPd5nQDos39k_E4Q74gL5zo1@thread.tacv2", "name": "IT Development Team",
         "titles": ["IT Development Associate", "IT Development Manager"]},
        {"id": "19:RsxTgPwywpW-F5v0M-Dv4ek5fNjui5U8CGRJt5cCUoU1@thread.tacv2", "name": "IT Support Team",
         "titles": ["IT Support Administrator"]}]),
    "operations": ("00ca1cf7-1200-4858-b1e7-00f34359c0d7", "Operations", [
        {"id": "19:BxPrYJSxTnsxoPGQtLTGUE3m7EQhwS374Tl6L1Lubqo1@thread.tacv2", "name": "Operations - Managers",
         "titles": ["Area Manager", "Technical Manager"]}]),
}
STEP_TITLE = "teams channels and groups added"


def apply_once(db: Session, tenant: str = "") -> dict | None:
    """Give Greens' departments their teams and the onboarding step its
    condition, once; None when the mark is there. Another company's copy of
    Nexus (another Microsoft tenant) takes neither the teams nor the mark.
    A department somebody already gave a team keeps it. Commits."""
    import os
    if db.get(models.NexusSetting, MARK) or (tenant or os.getenv("AZURE_TENANT_ID", "")).lower() != TENANT:
        return None
    n = steps = 0
    for d in db.query(models.HrDepartment).all():
        spec = SEED.get(_key(d.name))
        if spec and not (d.teams_team_id or ""):
            d.teams_team_id, d.teams_team_name, d.teams_channels = spec[0], spec[1], json.loads(json.dumps(spec[2]))
            n += 1
    for tpl in db.query(models.HrChecklistTemplate).filter(models.HrChecklistTemplate.kind == "onboarding").all():
        items = [dict(r) for r in (tpl.items or []) if isinstance(r, dict)]
        hit = [r for r in items if _key(r.get("title")) == STEP_TITLE and not r.get("signal")]
        for r in hit:
            r["signal"] = "teams_joined"
        if hit:
            tpl.items, tpl.updated_by, tpl.updated_at = items, "system", datetime.now(timezone.utc).isoformat()
            steps += len(hit)
    db.add(models.NexusSetting(key=MARK, value=_now(), updated_by="startup", updated_at=_now()))
    db.commit()
    return {"departments": n, "steps": steps}


# ── The loop ─────────────────────────────────────────────────────────────────

def _tick() -> dict:
    global _paused_until
    if job_switch.off(JOB) or _paused_until > time.monotonic():
        return {}
    import graph_mail
    from routers.hr import _entra_writes_enabled
    if not _entra_writes_enabled() or not graph_mail.graph_configured():
        return {}
    db = SessionLocal()
    try:
        s = sync_once(db)
        _note_pause(db, s["paused"])
        if s["paused"]:
            _paused_until = time.monotonic() + s["wait"]
        return s
    except Exception as e:   # noqa: BLE001 - a bad tick must not kill the loop
        db.rollback()
        print(f"[department-teams] pass failed: {type(e).__name__}: {e}")
        return {}
    finally:
        db.close()


async def department_teams_loop():
    """Started from main.py's lifespan on the elected leader; every query and
    every Graph call runs in a thread."""
    await asyncio.sleep(200)
    while True:
        s = await asyncio.to_thread(_tick)
        if any(s.get(k) for k in ("added", "removed", "errors", "paused")):
            print(f"[department-teams] {s}")
        await asyncio.sleep(SYNC_SEC)
