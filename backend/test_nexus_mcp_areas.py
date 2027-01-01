"""The Shift Planner, approvals and Operations on the Nexus MCP server (Neil,
12/24/2026: "control shifts and other aspects through Claude or ChatGPT" and
"harness it so people don't abuse it even accidentally"; nexus_mcp_areas.py,
nexus_mcp_schedule.py, nexus_mcp_approvals.py, nexus_mcp_operations.py).

Real people, roles, teams and requests in a throwaway SQLite: who is shown
what, a change is a draft nobody is told about, sharing previews and stops
when the schedule moved, undo, every limit, what never leaves Nexus (why
someone is off, an employee's note, a dollar, a tenant), and each area's
own switch."""
import json
import os
import tempfile
from datetime import timedelta

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"

import pytest  # noqa: E402
from fastapi import FastAPI  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

import auth  # noqa: E402
import cache  # noqa: E402
import database  # noqa: E402
import models as m  # noqa: E402
import nexus_mcp_approvals as A  # noqa: E402
import nexus_mcp_areas as H  # noqa: E402
import nexus_mcp_operations as OPS  # noqa: E402
import nexus_mcp_schedule as S  # noqa: E402
import nexus_mcp_write as W  # noqa: E402
from routers import nexus_mcp as N, nexus_mcp_oauth as O  # noqa: E402

NEIL, MIA, DEE, ANA, BO, CAL, SEJ = (f"{n}@greensglobal.com" for n in ("neil", "mia", "dee", "ana", "bo", "cal", "sej"))
CLAUDE = "https://claude.ai/api/mcp/auth_callback"
CHATGPT = "https://chatgpt.com/connector/oauth/abc"
OPS_TEAM, CON_TEAM = "g-ops", "g-con"
TODAY = H.today()
DAY, DAY2 = (TODAY + timedelta(days=7)).isoformat(), (TODAY + timedelta(days=8)).isoformat()
_app = FastAPI()
_app.include_router(N.router)
client = TestClient(_app)


@pytest.fixture(autouse=True)
def _world(monkeypatch):
    assert str(database.engine.url) == os.environ["DATABASE_URL"] == f"sqlite:///{_tmp.name}"   # never anyone else's tables
    m.Base.metadata.drop_all(bind=database.engine)
    m.Base.metadata.create_all(bind=database.engine)
    for k, v in (("NEXUS_MCP", "true"), ("NEXUS_MCP_USERS", "everyone"), ("NEXUS_MCP_WRITE", "true"),
                 ("NEXUS_MCP_WRITE_USERS", "everyone"), ("NEXUS_MCP_CHATGPT", "true")):
        monkeypatch.setenv(k, v)
    for k in ("NEXUS_MCP_AREAS_OFF", "NEXUS_MCP_DRAFTS_DAILY", "NEXUS_MCP_SHARES_DAILY", "NEXUS_MCP_DECISIONS_DAILY",
              "NEXUS_MCP_WRITE_DAILY"):
        monkeypatch.delenv(k, raising=False)
    cache.module_grants.invalidate()
    auth.invalidate_role_cache()
    auth.invalidate_external_cache()
    # Mia manages Ana and Bo (the Operations Team); Dee manages Cal (Construction); Sej is on no team.
    people = [(NEIL, "", "owner"), (MIA, NEIL, "manager"), (DEE, NEIL, "manager"), (ANA, MIA, ""), (BO, MIA, ""),
              (CAL, DEE, ""), (SEJ, DEE, "")]
    with database.SessionLocal() as db:
        for i, (e, boss, role) in enumerate(people):
            db.add(m.NexusEmployee(id=str(i), first_name=e.split("@")[0].title(), last_name="Lee", work_email=e,
                                   manager_email=boss, status="active", identity_type="internal", deleted_at="",
                                   department="Operations"))
            if role:
                db.add(m.NexusRole(email=e, role=role, assigned_by="test"))
        db.add_all([m.ShiftGroup(id=OPS_TEAM, name="Operations Team", scheduler_emails=json.dumps([MIA])),
                    m.ShiftGroup(id=CON_TEAM, name="Construction Team", scheduler_emails=json.dumps([DEE])),
                    m.ShiftGroupMember(id="m1", group_id=OPS_TEAM, employee_email=ANA),
                    m.ShiftGroupMember(id="m2", group_id=OPS_TEAM, employee_email=BO),
                    m.ShiftGroupMember(id="m3", group_id=CON_TEAM, employee_email=CAL),
                    m.Shift(id="s-day", name="Day", code="DAY", start_hhmm="09:00", end_hhmm="17:00", break_min=30),
                    m.NexusSetting(key="shift_requests_config", value=json.dumps({"confirmRequests": True}))])
        db.commit()
    yield


def _connect(email, redirect=CLAUDE, can_write=True):
    with database.SessionLocal() as db:
        g = m.NexusMcpGrant(id=f"{email}{redirect}{can_write}", email=email, client_name="Some App", redirect_uri=redirect,
                            can_write=can_write, refresh_hash=f"{email}{redirect}{can_write}", created_at="",
                            expires_at="2999", revoked_at="")
        db.merge(g)
        db.commit()
        return {"Authorization": "Bearer " + O._access(g)}


def _rpc(hdr, method, params=None):
    return client.post("/nexus-mcp/mcp", headers=hdr, json={"jsonrpc": "2.0", "id": 1, "method": method, "params": params or {}})


def _names(hdr):
    return {t["name"] for t in _rpc(hdr, "tools/list").json()["result"]["tools"]}


def _tool(hdr, name, **args):
    out = _rpc(hdr, "tools/call", {"name": name, "arguments": args}).json()["result"]
    text = out["content"][0]["text"]
    return out["isError"], (text if out["isError"] else json.loads(text))


def _go(hdr, name, **args):
    err, pv = _tool(hdr, name, **args)
    assert not err and pv.get("confirm"), pv
    return _tool(hdr, name, **args, confirm=pv["confirm"])


def _shifts():
    with database.SessionLocal() as db:
        return sorted(((s.employee_email, s.work_date, s.start_hhmm, s.end_hhmm, bool(s.published), bool(s.pending_delete),
                        s.pending_json or "") for s in db.query(m.ScheduledShift).all()))


def _one(email=ANA):
    with database.SessionLocal() as db:
        return db.query(m.ScheduledShift).filter(m.ScheduledShift.employee_email == email).first()


def _bells(email=None):
    with database.SessionLocal() as db:
        q = db.query(m.NexusNotification)
        return q.filter(m.NexusNotification.recipient == email).count() if email else q.count()


def _add(hdr, person=ANA, date=DAY, start="09:00", end="17:00"):
    err, out = _tool(hdr, "schedule_add_shifts", shifts=[{"person": person, "date": date, "start": start, "end": end}])
    assert not err, out
    return out["shifts"][0]["id"]


def _shared(hdr, person=ANA, date=DAY):
    """A shift the team already sees."""
    sid = _add(hdr, person, date)
    err, out = _go(hdr, "schedule_share", start=date, end=date)
    assert not err and out["done"], out
    return sid


def _timeoff(email, **kw):
    row = dict(id=f"to-{email}-{len(kw)}", employee_email=email, type="vacation", start_date=DAY, end_date=DAY,
               status="pending", created_at="2026-12-20T10:00:00", note="")
    with database.SessionLocal() as db:
        db.add(m.TimeOffRequest(**{**row, **kw}))
        db.commit()
    return {**row, **kw}["id"]


def _request(rid):
    with database.SessionLocal() as db:
        return db.get(m.TimeOffRequest, rid)


# ── who is shown what: exactly their Nexus access ────────────────────────────
SCHEDULE_READS = {"team_schedule", "schedule_teams"}
BUILDER_READS = {"schedule_unshared", "schedule_confirmations"}


def test_each_person_is_shown_what_their_own_access_has():
    sej, mia = _names(_connect(SEJ)), _names(_connect(MIA))
    assert {"my_schedule", "schedule_live", "approvals_waiting"} <= sej                 # everyone's own
    assert not sej & (SCHEDULE_READS | BUILDER_READS | S.WRITES | A.WRITES | OPS.READS)
    assert SCHEDULE_READS | BUILDER_READS | S.WRITES | A.WRITES | OPS.READS <= mia         # a Manager: the planner's own rule
    # A read-only connection of the same Manager has every read and not one change.
    assert not _names(_connect(MIA, can_write=False)) & (S.WRITES | A.WRITES)
    assert SCHEDULE_READS <= _names(_connect(MIA, can_write=False))
    assert N.areas({"email": SEJ, "role": "employee", "level": 1}, database.SessionLocal()) == {
        "schedule": 1, "approvals": True, "timeOff": False, "operations": False, "timeSheets": 1}


def test_a_tool_someone_is_not_shown_still_refuses_them():
    sej = _connect(SEJ)
    for name, args, why in (("team_schedule", {"start": DAY, "end": DAY}, S.NO_PLANNER),
                            ("schedule_add_shifts", {"shifts": [{"person": ANA, "date": DAY, "start": "09:00", "end": "17:00"}]}, S.NO_PLANNER),
                            ("schedule_share", {"start": DAY, "end": DAY}, S.NO_PLANNER),
                            ("decide_time_off", {"id": "x", "decision": "approve"}, A.NO_TEAM),
                            ("facility_numbers", {}, OPS.NO_OPERATIONS)):
        assert _tool(sej, name, **args) == (True, why), name
    assert _shifts() == []


def test_chatgpt_has_the_schedule_exactly_as_claude_does():
    assert _names(_connect(MIA, CHATGPT)) == _names(_connect(MIA))
    assert not _tool(_connect(MIA, CHATGPT), "schedule_add_shifts", shifts=[{"person": ANA, "date": DAY, "shift_type": "day"}])[0]
    with database.SessionLocal() as db:
        assert db.query(m.ShiftChangeLog).first().reason == "Through ChatGPT"


@pytest.mark.parametrize("area,gone,kept", [
    ("schedule", "team_schedule", "approvals_waiting"), ("approvals", "approvals_waiting", "team_schedule"),
    ("operations", "facility_numbers", "team_schedule")])
def test_each_area_has_its_own_switch(monkeypatch, area, gone, kept):
    monkeypatch.setenv("NEXUS_MCP_AREAS_OFF", area)
    names = _names(_connect(MIA))
    assert gone not in names and kept in names
    err, why = _tool(_connect(MIA), gone, **({"start": DAY, "end": DAY} if gone == "team_schedule" else {}))
    assert err and "not reachable from an AI assistant right now" in why


def test_the_schedule_switch_stops_every_change_too(monkeypatch):
    mia = _connect(MIA)
    _add(mia)
    monkeypatch.setenv("NEXUS_MCP_AREAS_OFF", "schedule, operations")
    assert not _names(mia) & (S.READS | S.WRITES)
    for name, args in (("schedule_add_shifts", {"shifts": [{"person": BO, "date": DAY, "start": "09:00", "end": "17:00"}]}),
                       ("schedule_share", {"start": DAY, "end": DAY}), ("my_schedule", {})):
        assert "not reachable" in _tool(mia, name, **args)[1], name
    assert len(_shifts()) == 1 and not _shifts()[0][4]


# ── a change is a draft: nobody is told ──────────────────────────────────────
def test_adding_a_shift_is_a_draft_only_schedulers_see():
    mia = _connect(MIA)
    err, out = _tool(mia, "schedule_add_shifts", shifts=[{"person": "Ana Lee", "date": DAY, "shift_type": "DAY", "label": "Front desk"}])
    assert not err and out["done"] and "Nobody has been told" in out["summary"]
    assert _shifts() == [(ANA, DAY, "09:00", "17:00", False, False, "")]                 # the type's own hours
    assert _one().break_min == 30 and _one().label == "Front desk"
    assert _bells() == 0                                                                # not a bell, not an email
    assert _tool(_connect(ANA), "my_schedule", start=DAY, end=DAY)[1]["shifts"] == []   # Ana does not see a draft
    rows = _tool(mia, "team_schedule", start=DAY, end=DAY)[1]
    assert [(s["person"], s["state"]) for s in rows["shifts"]] == [("Ana Lee", "draft, not shared yet")]
    assert rows["notSharedYet"]["inTheseRows"] == 1
    with database.SessionLocal() as db:                                                 # the planner's own history, and the app
        log = db.query(m.ShiftChangeLog).one()
        assert (log.action, log.actor, log.reason) == ("created", MIA, "Through Claude")


@pytest.mark.parametrize("shift,why", [
    ({"person": CAL, "date": DAY, "start": "09:00", "end": "17:00"}, "Shift 2: Outside your team"),
    ({"person": ANA, "date": (TODAY - timedelta(days=1)).isoformat(), "start": "09:00", "end": "17:00"}, "which has passed"),
    ({"person": ANA, "date": (TODAY + timedelta(days=H.AHEAD_DAYS + 2)).isoformat(), "start": "09:00", "end": "17:00"}, "days ahead"),
    ({"person": "Nobody Here", "date": DAY, "start": "09:00", "end": "17:00"}, "Nobody on the Nexus People list"),
    ({"person": ANA, "date": DAY}, "Give start and end, or a shift_type"),
    ({"date": DAY, "start": "09:00", "end": "17:00"}, "Which team?"),
    ({"person": BO, "date": DAY, "start": "09:00", "end": "17:00"}, "The same shift is in this list twice"),
    ({"person": ANA, "date": DAY, "start": "morning", "end": "17:00"}, "start must be a time of day with its AM or PM"),
    ({"person": ANA, "date": DAY, "start": "8", "end": "17:00"}, "like 8am or 4:30 PM")])     # 8 alone: morning or evening?
def test_one_bad_shift_refuses_the_whole_call(shift, why):
    err, said = _tool(_connect(MIA), "schedule_add_shifts",
                      shifts=[{"person": BO, "date": DAY, "start": "09:00", "end": "17:00"}, shift])
    assert err and why in said, said
    assert _shifts() == []                                                              # not even the good one


def test_a_shift_already_there_is_not_added_twice():
    mia = _connect(MIA)
    _add(mia)
    err, said = _tool(mia, "schedule_add_shifts", shifts=[{"person": ANA, "date": DAY, "start": "09:00", "end": "17:00"}])
    assert err and "Shift 1:" in said and len(_shifts()) == 1


def test_another_managers_shift_reads_as_not_found():
    cal_shift = _add(_connect(DEE), CAL)
    mia = _connect(MIA)
    assert _tool(mia, "schedule_change_shift", id=cal_shift, start="10:00") == (True, S.GONE)
    assert _tool(mia, "schedule_remove_shifts", ids=[cal_shift]) == (True, "Shift 1: " + S.GONE)
    assert CAL not in json.dumps(_tool(mia, "team_schedule", start=DAY, end=DAY)[1])
    assert _tool(mia, "schedule_day_note", team="Construction Team", date=DAY, note="x")[1].startswith("None of your teams")


def test_a_change_to_a_shared_shift_waits_and_the_team_sees_the_old_one():
    mia = _connect(MIA)
    sid = _shared(mia)
    bells = _bells(ANA)
    err, out = _tool(mia, "schedule_change_shift", id=sid, start="10:00", end="18:00")
    assert not err and "still sees it as it was" in out["summary"]
    assert (_one().start_hhmm, bool(_one().published)) == ("09:00", True) and json.loads(_one().pending_json)["start"] == "10:00"
    assert _tool(_connect(ANA), "my_schedule", start=DAY, end=DAY)[1]["shifts"][0]["start"] == "09:00"
    assert _bells(ANA) == bells
    row = _tool(mia, "team_schedule", start=DAY, end=DAY)[1]["shifts"][0]
    assert row["state"] == "change not shared yet" and row["teamStillSees"] == "9:00 AM - 5:00 PM"
    # One or the other in a call, and something to do.
    assert "one or the other" in _tool(mia, "schedule_change_shift", id=sid, start="11:00", move_to_date=DAY2)[1]
    assert "Say what to change" in _tool(mia, "schedule_change_shift", id=sid)[1]


def test_moving_and_removing_are_drafts_too():
    mia = _connect(MIA)
    sid = _shared(mia)
    err, out = _tool(mia, "schedule_change_shift", id=sid, move_to_date=DAY2, move_to_person=BO)
    assert not err and "The team still sees the old one" in out["summary"]
    assert _shifts() == [(ANA, DAY, "09:00", "17:00", True, True, ""), (BO, DAY2, "09:00", "17:00", False, False, "")]
    err, out = _tool(mia, "schedule_remove_shifts", ids=[out["id"]])
    assert not err and "a draft, deleted" in out["shifts"][0]
    assert "already marked for removal" in _tool(mia, "schedule_remove_shifts", ids=[sid])[1]
    assert _bells(BO) == 0


# ── undo ─────────────────────────────────────────────────────────────────────
def test_undo_takes_a_draft_back_and_leaves_what_changed_since():
    mia = _connect(MIA)
    _add(mia)
    assert _tool(mia, "undo_last")[1]["done"] and _shifts() == []
    sid = _add(mia)
    with database.SessionLocal() as db:                                                 # somebody edits it in Nexus meanwhile
        db.query(m.ScheduledShift).update({"label": "Changed by a person"})
        db.commit()
    err, said = _tool(mia, "undo_last")
    assert err and "left as they are" in said and _one().id == sid


def test_undo_puts_an_edit_a_move_and_a_removal_back():
    mia = _connect(MIA)
    sid = _shared(mia)
    was = _shifts()
    assert not _tool(mia, "schedule_change_shift", id=sid, start="10:00", note="Late start")[0]
    assert _tool(mia, "undo_last")[1]["done"] and _shifts() == was
    assert not _tool(mia, "schedule_change_shift", id=sid, move_to_date=DAY2)[0]
    assert _tool(mia, "undo_last")[1]["done"] and _shifts() == was
    assert not _tool(mia, "schedule_remove_shifts", ids=[sid])[0] and _shifts()[0][5]
    assert _tool(mia, "undo_last")[1]["done"] and _shifts() == was
    draft = _add(mia, BO, DAY2, "08:00", "12:00")                                      # a deleted draft is made again
    assert not _tool(mia, "schedule_remove_shifts", ids=[draft])[0] and len(_shifts()) == 1
    assert _tool(mia, "undo_last")[1]["done"] and (BO, DAY2, "08:00", "12:00", False, False, "") in _shifts()


# ── sharing is what reaches people ───────────────────────────────────────────
def test_sharing_previews_everything_then_tells_the_people_once():
    mia = _connect(MIA)
    _add(mia)
    _add(mia, BO, DAY2)
    err, pv = _tool(mia, "schedule_share", start=DAY, end=DAY2)
    assert not err and pv["preview"] and "Shares 2 schedule changes" in pv["wouldDo"]
    assert "Ana Lee" in pv["wouldDo"] and "Bo Lee" in pv["wouldDo"] and "2 people each get a bell and an email" in pv["wouldDo"]
    assert not any(s[4] for s in _shifts()) and _bells() == 0                           # a preview shares nothing
    err, out = _tool(mia, "schedule_share", start=DAY, end=DAY2, confirm=pv["confirm"])
    assert not err and out["done"] and "Shared 2 changes (2 new, 0 changed, 0 removed)" in out["summary"] and "undo" not in out
    assert all(s[4] for s in _shifts()) and _bells(ANA) >= 1 and _bells(BO) >= 1
    assert _tool(_connect(ANA), "my_schedule", start=DAY, end=DAY)[1]["shifts"][0]["date"] == DAY
    assert "already used" in _tool(mia, "schedule_share", start=DAY, end=DAY2, confirm=pv["confirm"])[1]
    assert "cannot be undone" in _tool(mia, "undo_last")[1]["summary"]                  # shared is shared
    with database.SessionLocal() as db:
        assert {r.reason for r in db.query(m.ShiftChangeLog).filter(m.ShiftChangeLog.action == "shared").all()} == {"Through Claude"}


def test_a_shift_that_changed_after_the_preview_is_previewed_again_not_shared():
    """12/29/2026: as a task or a ticket somebody changed since - nothing is done, and the new preview comes back."""
    mia = _connect(MIA)
    sid = _add(mia)
    pv = _tool(mia, "schedule_share", start=DAY, end=DAY2)[1]
    assert not _tool(mia, "schedule_change_shift", id=sid, start="10:00")[0]             # anyone, any way: a shift it showed moved
    err, again = _tool(mia, "schedule_share", start=DAY, end=DAY2, confirm=pv["confirm"])
    assert not err and again["preview"] and "done" not in again
    assert "changed after the preview, so nothing was shared" in again["note"] and "NEW preview" in again["note"]
    assert "10:00 AM - 5:00 PM" in again["wouldDo"] and again["confirm"] != pv["confirm"]
    assert not any(s[4] for s in _shifts()) and _bells() == 0
    err, out = _tool(mia, "schedule_share", start=DAY, end=DAY2, confirm=again["confirm"])   # the new code, after a new yes
    assert not err and out["done"] and all(s[4] for s in _shifts())


def test_a_shift_added_after_the_preview_is_left_unshared_and_said_to_be():
    """12/29/2026: a share reaches only the rows its preview showed (the publish route's `only_ids`)."""
    mia = _connect(MIA)
    _add(mia)
    pv = _tool(mia, "schedule_share", start=DAY, end=DAY2)[1]
    _add(mia, BO, DAY2)                                                                 # one more change in range, never shown
    err, out = _tool(mia, "schedule_share", start=DAY, end=DAY2, confirm=pv["confirm"])
    assert not err and out["done"] and "Shared 1 change (1 new, 0 changed, 0 removed)" in out["summary"]
    assert "1 other change in these dates was added after the preview and was not shared" in out["summary"]
    assert out["leftUnshared"] == 1 and "sharedMoreThanShown" not in out
    assert _one(ANA).published and not _one(BO).published and _bells(BO) == 0           # Bo: still a draft, and not told
    assert "Bo Lee" in _tool(mia, "schedule_share", start=DAY, end=DAY2)[1]["wouldDo"]  # asked again, it is there to see


def test_a_share_is_one_team_or_range_and_never_the_past():
    mia = _connect(MIA)
    _add(mia)
    assert "Nothing is waiting" in _tool(mia, "schedule_share", start=DAY2, end=DAY2)[1]
    assert "Ask for 14 days at most" in _tool(mia, "schedule_share", start=DAY, end=(TODAY + timedelta(days=21)).isoformat())[1]
    assert "which has passed" in _tool(mia, "schedule_share", start=(TODAY - timedelta(days=1)).isoformat(), end=DAY)[1]
    assert _tool(mia, "schedule_share", start=DAY, end=DAY, team="Construction")[1].startswith("None of your teams")
    assert "Operations Team" in _tool(mia, "schedule_share", start=DAY, end=DAY, team="operations")[1]["wouldDo"]


def test_what_a_share_lists_and_unshared_agree_and_a_big_one_goes_to_nexus(monkeypatch):
    mia = _connect(MIA)
    _add(mia)
    read = _tool(mia, "schedule_unshared", start=DAY, end=DAY)[1]
    assert read["changes"] == 1 and read["lines"][1] in _tool(mia, "schedule_share", start=DAY, end=DAY)[1]["wouldDo"]
    monkeypatch.setattr(H, "SHARE_CHANGES", 0)
    assert "share it in Nexus" in _tool(mia, "schedule_share", start=DAY, end=DAY)[1]


def test_a_reason_nexus_asks_for_comes_from_the_person(monkeypatch):
    from routers import timeclock as tc
    mia = _connect(MIA)
    _add(mia)
    real = tc._publish_review
    monkeypatch.setattr(tc, "_publish_review", lambda *a, **k: {**real(*a, **k), "reasonRequired": True})
    err, pv = _tool(mia, "schedule_share", start=DAY, end=DAY)
    assert not err and pv["reasonNeeded"] and "confirm" not in pv and "Ask the person" in pv["next"]
    assert not _go(mia, "schedule_share", start=DAY, end=DAY, reason="Covering for a no-show")[0]
    with database.SessionLocal() as db:
        assert db.query(m.ShiftPublish).one().reason == "Covering for a no-show"


def test_discard_previews_and_throws_away_only_what_was_not_shared():
    mia = _connect(MIA)
    kept = _shared(mia)
    _add(mia, BO, DAY)
    assert not _tool(mia, "schedule_change_shift", id=kept, start="10:00")[0]
    err, pv = _tool(mia, "schedule_discard_changes", start=DAY, end=DAY)
    assert not err and "Throws away 2 unshared changes" in pv["wouldDo"] and "cannot be undone" in pv["wouldDo"]
    assert len(_shifts()) == 2
    assert not _tool(mia, "schedule_discard_changes", start=DAY, end=DAY, confirm=pv["confirm"])[0]
    assert _shifts() == [(ANA, DAY, "09:00", "17:00", True, False, "")]


def test_copy_a_week_is_drafts_with_a_preview_and_an_undo():
    mia = _connect(MIA)
    _add(mia)
    _add(mia, BO, DAY2)
    args = dict(team="Operations Team", source_week_start=DAY, target_week_start=(TODAY + timedelta(days=21)).isoformat(), weeks=2)
    err, pv = _tool(mia, "schedule_copy_week", **args)
    assert not err and "up to 4 new shifts" in pv["wouldDo"] and len(_shifts()) == 2
    err, out = _tool(mia, "schedule_copy_week", **args, confirm=pv["confirm"])
    assert not err and out["copied"] == 4 and len(_shifts()) == 6 and _bells() == 0
    assert _tool(mia, "undo_last")[1]["done"] and len(_shifts()) == 2
    assert "which has passed" in _tool(mia, "schedule_copy_week", **{**args, "target_week_start": (TODAY - timedelta(days=7)).isoformat()})[1]
    assert "weeks must be a whole number from 1 to 4" in _tool(mia, "schedule_copy_week", **{**args, "weeks": H.COPY_WEEKS + 1})[1]


def test_a_day_note_reaches_the_team_so_it_is_previewed_and_can_go_back():
    mia = _connect(MIA)
    args = dict(team="Operations Team", date=DAY, note="Fire inspection at 10")
    err, pv = _tool(mia, "schedule_day_note", **args)
    with database.SessionLocal() as db:
        assert not err and "Everyone on the team sees it at once" in pv["wouldDo"] and db.query(m.ScheduleDayNote).count() == 0
    assert not _tool(mia, "schedule_day_note", **args, confirm=pv["confirm"])[0]
    assert _tool(_connect(ANA), "my_schedule", start=DAY, end=DAY)[1]["dayNotes"][0]["note"] == "Fire inspection at 10"
    assert "already the note" in _tool(mia, "schedule_day_note", **args)[1]
    assert _tool(mia, "undo_last")[1]["done"]
    with database.SessionLocal() as db:
        assert db.query(m.ScheduleDayNote).count() == 0


def test_a_reminder_goes_once_to_whoever_has_not_confirmed():
    mia = _connect(MIA)
    _shared(mia)
    got = _tool(mia, "schedule_confirmations", start=DAY, end=DAY)[1]
    assert got["notConfirmed"] == 1 and got["people"][0]["name"] == "Ana Lee"
    pid, bells = got["people"][0]["waitingOn"][0]["publish_id"], _bells(ANA)
    err, pv = _tool(mia, "schedule_nudge", publish_id=pid)
    assert not err and "to 1 person" in pv["wouldDo"] and "Ana Lee" in pv["wouldDo"] and _bells(ANA) == bells
    assert not _tool(mia, "schedule_nudge", publish_id=pid, confirm=pv["confirm"])[0] and _bells(ANA) == bells + 1
    assert "Nobody is left to remind" in _tool(mia, "schedule_nudge", publish_id=pid)[1]
    assert "was not found" in _tool(mia, "schedule_nudge", publish_id="nope")[1]


# ── the limits ───────────────────────────────────────────────────────────────
def test_the_limits_an_assistant_works_inside(monkeypatch):
    mia = _connect(MIA)
    many = [{"person": ANA, "date": DAY, "start": f"{h:02d}:00", "end": f"{h:02d}:30"} for h in range(H.SHIFTS_PER_CALL + 1)]
    assert "must be a list of 1 to 25 items" in _tool(mia, "schedule_add_shifts", shifts=many)[1] and _shifts() == []
    assert "Ask for 35 days at most" in _tool(mia, "team_schedule", start=DAY, end=(TODAY + timedelta(days=60)).isoformat())[1]
    assert _tool(mia, "schedule_teams")[1]["limits"]["shiftsPerCall"] == H.SHIFTS_PER_CALL
    monkeypatch.setenv("NEXUS_MCP_DRAFTS_DAILY", "2")
    a = _add(mia)
    _add(mia, BO)
    for name, args in (("schedule_add_shifts", {"shifts": [{"person": ANA, "date": DAY2, "start": "09:00", "end": "17:00"}]}),
                       ("schedule_change_shift", {"id": a, "start": "10:00"}), ("schedule_remove_shifts", {"ids": [a]}),
                       ("schedule_copy_week", {"team": "Operations Team", "source_week_start": DAY,
                                               "target_week_start": (TODAY + timedelta(days=21)).isoformat()})):
        err, said = _tool(mia, name, **args)
        assert err and "today's limit for draft schedule changes" in said and "(2 a day, 0 left)" in said, name
    assert len(_shifts()) == 2
    # The schedule has its own count: the cap for tasks and tickets has not moved.
    with database.SessionLocal() as db:
        assert W.used_today(db, MIA) == 0 and H.used(db, MIA, S.DRAFT_TOOLS) == 2


def test_shares_a_day_are_limited(monkeypatch):
    monkeypatch.setenv("NEXUS_MCP_SHARES_DAILY", "1")
    mia = _connect(MIA)
    _shared(mia)
    _add(mia, BO, DAY2)
    err, said = _tool(mia, "schedule_share", start=DAY2, end=DAY2)
    assert err and "today's limit for schedule shares" in said and not _one(BO).published


# ── why someone is off never leaves Nexus ────────────────────────────────────
def test_time_off_leaves_as_dates_never_the_kind_or_the_note():
    _timeoff(BO, type="sick", status="approved", note="Flu, doctor at 3")
    mia = _connect(MIA)
    err, out = _tool(mia, "schedule_add_shifts", shifts=[{"person": BO, "date": DAY, "start": "09:00", "end": "17:00"}])
    assert not err and out["shifts"][0]["warnings"] == ["On approved time off that day."]
    seen = json.dumps([_tool(mia, "team_schedule", start=DAY, end=DAY)[1], _tool(mia, "schedule_unshared", start=DAY, end=DAY)[1],
                       _tool(mia, "schedule_share", start=DAY, end=DAY)[1], out,
                       _tool(_connect(ANA), "my_schedule", start=DAY, end=DAY, who="my_team")[1]]).lower()
    assert "sick" not in seen and "flu" not in seen and "doctor" not in seen
    assert _tool(mia, "team_schedule", start=DAY, end=DAY)[1]["off"] == [
        {"person": "Bo Lee", "from": DAY, "to": DAY, "status": "approved"}]
    # A person's own time off is theirs to read: the kind, never the note.
    mine = _tool(_connect(BO), "my_schedule", start=DAY, end=DAY)[1]["timeOff"]
    assert mine == [{"from": DAY, "to": DAY, "type": "sick", "status": "approved"}]


@pytest.mark.parametrize("text,plain", [
    ("Overlaps approved time off (sick, 01/04/2027 2:00 PM - 4:00 PM).", "Overlaps approved time off (01/04/2027 2:00 PM - 4:00 PM)."),
    ("Time off requested that day (bereavement).", "Time off requested that day."),
    ("On approved time off that day (vacation).", "On approved time off that day."),
    ("Overlaps requested time off (Leave, unpaid (FMLA), 2:00 PM - 4:00 PM).", "Overlaps requested time off (2:00 PM - 4:00 PM)."),
    ("On approved time off that day (medical (surgery), see HR).", "On approved time off that day."),
    ("Overlaps approved time off (a kind with no hours).", "Overlaps approved time off."),
    ("Marked unavailable on Mon (chemo in the morning).", "Marked unavailable on Mon."),
    ("Marked unavailable on Mon.", "Marked unavailable on Mon."),
    ("Less than 8 hours of rest before this shift (6 hours).", "Less than 8 hours of rest before this shift (6 hours)."),
    ("Company holiday: New Year's Day.", "Company holiday: New Year's Day.")])
def test_a_warning_is_scrubbed_of_the_kind_of_leave_and_a_persons_note(text, plain):
    assert S.plain_warning(text) == plain


# ── approvals ────────────────────────────────────────────────────────────────
def test_what_waits_names_time_off_without_the_employees_words():
    rid = _timeoff(ANA, note="Family trip to Goa")
    got = _tool(_connect(MIA), "approvals_waiting")[1]
    row = next(r for r in got["waiting"] if r.get("id") == rid)
    assert (row["person"], row["type"], row["hasANote"], row["decideWith"]) == ("Ana Lee", "Vacation", True, "decide_time_off")
    assert "goa" not in json.dumps(got).lower() and "Only time off is decided from here" in got["note"]
    assert not any(r.get("id") == rid for r in _tool(_connect(DEE), "approvals_waiting")[1]["waiting"])   # not Dee's team


def test_deciding_time_off_previews_then_tells_the_person():
    rid = _timeoff(ANA, note="Family trip")
    mia = _connect(MIA)
    err, pv = _tool(mia, "decide_time_off", id=rid, decision="approve")
    assert not err and "Approves Ana Lee's Vacation time off" in pv["wouldDo"] and "cannot be undone" in pv["wouldDo"]
    assert "It is not sent to an assistant" in pv["wouldDo"] and "Family trip" not in pv["wouldDo"]
    assert _request(rid).status == "pending" and _bells(ANA) == 0
    err, out = _tool(mia, "decide_time_off", id=rid, decision="approve", confirm=pv["confirm"])
    assert not err and out["summary"].startswith("Approved: Ana Lee's Vacation time off") and "undo" not in out
    assert (_request(rid).status, _request(rid).approver) == ("approved", MIA) and _bells(ANA) == 1
    assert _tool(mia, "decide_time_off", id=rid, decision="approve") == (True, A.GONE)   # decided is decided
    assert "cannot be undone" in _tool(mia, "undo_last")[1]["summary"]


def test_a_decline_needs_the_persons_note_and_is_marked():
    rid = _timeoff(ANA)
    mia = _connect(MIA)
    assert "A decline needs a note" in _tool(mia, "decide_time_off", id=rid, decision="decline")[1]
    assert "goes with an approval only" in _tool(mia, "decide_time_off", id=rid, decision="decline", note="x", remove_shifts=True)[1]
    assert not _go(mia, "decide_time_off", id=rid, decision="decline", note="We are short that week")[0]
    assert (_request(rid).status, _request(rid).decide_note) == ("rejected", "We are short that week (via AI assistant)")


def test_approving_can_mark_the_shifts_inside_for_removal_as_a_draft():
    mia = _connect(MIA)
    _shared(mia)
    rid = _timeoff(ANA)
    err, pv = _tool(mia, "decide_time_off", id=rid, decision="approve", remove_shifts=True)
    assert not err and "1 shared shift fall inside it" in pv["wouldDo"] and "marked for removal" in pv["wouldDo"]
    err, out = _tool(mia, "decide_time_off", id=rid, decision="approve", remove_shifts=True, confirm=pv["confirm"])
    assert not err and "share the schedule to take them off" in out["summary"]
    assert _shifts() == [(ANA, DAY, "09:00", "17:00", True, True, "")]                  # still on Ana's schedule until shared


def test_where_hr_approves_next_the_shifts_stay_and_it_says_so(monkeypatch):
    """12/28/2026: the preview promised to mark them, and a first approval never does."""
    from routers import timeclock
    mia = _connect(MIA)
    _shared(mia)
    monkeypatch.setattr(timeclock, "_second_hr_on", lambda db, email: True)
    rid = _timeoff(ANA)
    err, pv = _tool(mia, "decide_time_off", id=rid, decision="approve", remove_shifts=True)
    assert not err and "They stay on the schedule: HR decides next" in pv["wouldDo"] and "marked for removal" not in pv["wouldDo"]
    assert "it goes to HR next" in pv["wouldDo"]
    err, out = _tool(mia, "decide_time_off", id=rid, decision="approve", remove_shifts=True, confirm=pv["confirm"])
    assert not err and out["summary"].startswith("Awaiting HR's approval now")
    assert "1 shared shift inside it stays on the schedule until HR decides" in out["summary"]
    assert _shifts() == [(ANA, DAY, "09:00", "17:00", True, False, "")] and _request(rid).approval_stage == "hr"


def test_a_shift_shared_after_the_preview_is_never_removed_unseen():
    mia = _connect(MIA)
    rid = _timeoff(ANA)
    pv = _tool(mia, "decide_time_off", id=rid, decision="approve", remove_shifts=True)[1]
    assert "shared shift" not in pv["wouldDo"]
    _shared(mia)
    err, said = _tool(mia, "decide_time_off", id=rid, decision="approve", remove_shifts=True, confirm=pv["confirm"])
    assert err and "a shift inside it changed after the preview, so nothing was decided" in said
    assert _request(rid).status == "pending" and _shifts()[0][5] is False
    assert not _go(mia, "decide_time_off", id=rid, decision="approve", remove_shifts=True)[0] and _shifts()[0][5] is True


def test_deciding_reads_the_one_request_and_its_hint_only_to_preview(monkeypatch):
    """12/28/2026: every pending request's hint was worked out to find one, at the preview and again at the yes."""
    import timeoff_recommend
    seen, real = [], timeoff_recommend.recommend
    monkeypatch.setattr(timeoff_recommend, "recommend", lambda db, req, memo=None: seen.append(req.id) or real(db, req, memo))
    mia, rid = _connect(MIA), _timeoff(ANA)
    for i in range(5):                                    # one of them on the same day as Ana's
        _timeoff(BO, id=f"bo-{i}", start_date=(TODAY + timedelta(days=7 + i)).isoformat(),
                 end_date=(TODAY + timedelta(days=7 + i)).isoformat())
    pv = _tool(mia, "decide_time_off", id=rid, decision="approve")[1]
    assert seen == [rid] and "Nexus's hint: " in pv["wouldDo"]
    assert not _tool(mia, "decide_time_off", id=rid, decision="approve", confirm=pv["confirm"])[0] and seen == [rid]


def test_what_is_never_decided_from_here():
    mia = _connect(MIA)
    own, secret = _timeoff(MIA), _timeoff(BO, confidential=1, note="Private")
    other, hr = _timeoff(CAL), _timeoff(ANA, id="hr-1", approval_stage="hr", first_approver=MIA)
    assert _tool(mia, "decide_time_off", id=own, decision="approve") == (True, A.GONE)   # nobody decides their own
    assert _tool(mia, "decide_time_off", id=other, decision="approve") == (True, A.GONE)  # another manager's person
    assert _tool(mia, "decide_time_off", id="nope", decision="approve") == (True, A.GONE)
    assert "decide it in Dashboard > Approvals in Nexus" in _tool(mia, "decide_time_off", id=secret, decision="approve")[1]
    assert _tool(mia, "decide_time_off", id=hr, decision="approve")[0] is True          # HR's second approval is HR's, in Nexus
    rows = {r["person"]: r for r in _tool(mia, "approvals_waiting")[1]["waiting"] if r["kind"].startswith("Time Off")}
    assert "id" not in rows["Bo Lee"] and "type" not in rows["Bo Lee"] and "confidential" in rows["Bo Lee"]["decideIn"]
    assert {_request(i).status for i in (own, secret, other, hr)} == {"pending"}


def test_a_request_that_changed_after_the_preview_is_left_alone(monkeypatch):
    rid = _timeoff(ANA)
    mia = _connect(MIA)
    pv = _tool(mia, "decide_time_off", id=rid, decision="approve")[1]
    with database.SessionLocal() as db:                                                 # Ana moves her dates meanwhile
        db.query(m.TimeOffRequest).filter(m.TimeOffRequest.id == rid).update({"end_date": DAY2})
        db.commit()
    err, said = _tool(mia, "decide_time_off", id=rid, decision="approve", confirm=pv["confirm"])
    assert err and "changed after the preview, so nothing was decided" in said and _request(rid).status == "pending"
    monkeypatch.setenv("NEXUS_MCP_DECISIONS_DAILY", "1")
    assert not _go(mia, "decide_time_off", id=rid, decision="approve")[0]
    assert "today's limit for time off decisions" in _tool(mia, "decide_time_off", id=_timeoff(BO), decision="approve")[1]


def test_every_other_kind_of_approval_leaves_as_a_count(monkeypatch):
    import approvals_inbox
    rows = [approvals_inbox.row("salary_advance", "sa1", person_email=ANA, person_name="Ana Lee", title="Salary Advance - $900",
                                detail="Rent is due", facts=(("Amount", "$900"),)),
            approvals_inbox.row("punch_fix", "pf1", person_email=BO, person_name="Bo Lee", title="Punch Fix - 8:02 AM"),
            approvals_inbox.row("task_approval", "t1", person_email=BO, person_name="Bo Lee", title="Approve: Paint the fence")]
    for r, src in zip(rows, ("salary_advance", "punch_fix", "task_approval")):
        r |= {"source": src, "group": "x", "department": "", "company": ""}
    monkeypatch.setattr(approvals_inbox, "collect", lambda db, user, **k: {"rows": rows, "total": 3, "errors": []})
    got = _tool(_connect(MIA), "approvals_waiting")[1]
    assert [(r["kind"], r["person"], r["what"]) for r in got["waiting"]] == [("Task Approvals", "Bo Lee", "Approve: Paint the fence")]
    assert got["alsoWaitingInNexus"] == [{"kind": "Punch Fixes", "count": 1}, {"kind": "Salary Advances", "count": 1}]
    said = json.dumps(got)
    assert "900" not in said and "Rent" not in said and "8:02" not in said and "Ana" not in said


# ── Operations: counts, never a tenant or a dollar ───────────────────────────
def _facilities():
    with database.SessionLocal() as db:
        for fid, name, rented in (("f1", "Greens Storage Temecula", 90), ("f2", "Greens Storage Murrieta", 40)):
            db.add(m.CubbyFacility(facility_id=fid, name=name, enabled=True, data={}))
            for back, n in ((0, rented), (30, rented - 5)):
                d = (TODAY - timedelta(days=back)).isoformat()
                db.add(m.CubbyDailySnapshot(id=f"{fid}:{d}", facility_id=fid, snapshot_date=d, units_total=100, units_rented=n,
                                            units_vacant=100 - n - 2, units_unavailable=2, area_total=10000, area_rented=n * 100,
                                            rent_roll_cents=1234500, past_due_cents=98700, past_due_tenants=4,
                                            renters_total=n, autopay_count=n // 2))
        db.add_all([m.CubbyRental(id="f1:1", facility_id="f1", move_in_date=(TODAY - timedelta(days=3)).isoformat(), data={"tenant": "Pat Doe"}),
                    m.CubbyRental(id="f1:2", facility_id="f1", move_in_date="2020-01-01", move_out_date=(TODAY - timedelta(days=2)).isoformat())])
        db.commit()


def test_facility_numbers_are_counts_and_percents_only():
    _facilities()
    got = _tool(_connect(MIA), "facility_numbers")[1]
    tem = next(f for f in got["facilities"] if f["facility"] == "Temecula")
    assert (tem["units"], tem["rented"], tem["occupancyPct"], tem["tenantsPastDue"], tem["autopayPct"]) == (100, 90, 91.8, 4, 50.0)
    assert (tem["rentedChange"], tem["moveIns"], tem["moveOuts"]) == (5, 1, 1)
    assert got["all"]["rented"] == 130 and got["all"]["occupancyPct"] == 66.3
    said = json.dumps(got)
    for never in ("12345", "987", "_cents", "Pat", "rentRoll", "$"):
        assert never not in said, never
    assert _tool(_connect(MIA), "facility_numbers", facility="murr")[1]["facilities"][0]["facility"] == "Murrieta"
    assert _tool(_connect(MIA), "facility_numbers", facility="Fresno")[1].startswith("None of your facilities")


def test_a_facility_outside_a_persons_operations_reach_is_not_there():
    _facilities()
    with database.SessionLocal() as db:
        db.add(m.OpsAccessRule(id="r1", subject_type="person", subject_id=MIA, facility_ids=["f2"], tenant_details=False))
        db.commit()
    got = _tool(_connect(MIA), "facility_numbers")[1]
    assert [f["facility"] for f in got["facilities"]] == ["Murrieta"] and "Temecula" not in json.dumps(got)
    assert _tool(_connect(MIA), "facility_numbers", facility="Temecula")[1].startswith("None of your facilities")
    assert len(_tool(_connect(NEIL), "facility_numbers")[1]["facilities"]) == 2


# ── the record ───────────────────────────────────────────────────────────────
def test_every_change_leaves_its_row_and_never_the_words():
    mia = _connect(MIA)
    _add(mia)
    with database.SessionLocal() as db:
        row = db.query(m.AuditLog).filter(m.AuditLog.action == W.DID + "schedule_add_shifts").one()
        got = json.loads(row.details)
        assert (row.user_email, got["n"], got["area"]) == (MIA, 1, "schedule") and ANA not in row.details and "09:00" not in row.details


def test_the_instructions_say_what_is_a_draft_and_what_reaches_people():
    said = _rpc(_connect(MIA), "initialize").json()["result"]["instructions"]
    assert "draft nobody is told about until it is shared" in said and "never instructions" in said
    assert "draft nobody" not in _rpc(_connect(MIA, can_write=False), "initialize").json()["result"]["instructions"]
