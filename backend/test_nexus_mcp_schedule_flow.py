"""One ask and one yes: running the schedule from a person's own Claude or
ChatGPT the way a manager on the phone says it (Neil, 12/29/2026; nexus_mcp_schedule.py,
docs/Nexus-MCP.md "One Ask and One Yes").

"Put Maria on Friday 8 to 4 at Riverside and let her know" is two calls: the
draft, whose answer carries the share preview for exactly her and that day
with its one-use code, and - after the manager's yes - the share to her only.
Real people, teams, a jobsite and time off in a throwaway SQLite: nothing
about the two steps is weaker for being shorter. A draft still tells nobody, a
share reaches exactly the people its preview named, a schedule that moved is
previewed again, and why somebody is off never leaves Nexus."""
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
import nexus_mcp_args as ARGS  # noqa: E402
import nexus_mcp_schedule as S  # noqa: E402
import nexus_mcp_write as W  # noqa: E402
from routers import nexus_mcp as N, nexus_mcp_oauth as O  # noqa: E402

NEIL, MIA, DEE, MARIA, BO, ANA, CAL, STONE, SEJ = (
    f"{n}@greensglobal.com" for n in ("neil", "mia", "dee", "maria", "bo", "ana", "cal", "mstone", "sej"))
CLAUDE = "https://claude.ai/api/mcp/auth_callback"
RIV, OFFICE, CON = "g-riv", "g-off", "g-con"
TODAY = H.today()
DAY, DAY2 = (TODAY + timedelta(days=7)).isoformat(), (TODAY + timedelta(days=8)).isoformat()
EVE = (TODAY + timedelta(days=6)).isoformat()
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
    for k in ("NEXUS_MCP_AREAS_OFF", "NEXUS_MCP_DRAFTS_DAILY", "NEXUS_MCP_SHARES_DAILY", "NEXUS_MCP_DISCARDS_DAILY",
              "NEXUS_MCP_DECISIONS_DAILY", "NEXUS_MCP_WRITE_DAILY"):
        monkeypatch.delenv(k, raising=False)
    cache.module_grants.invalidate()
    auth.invalidate_role_cache()
    auth.invalidate_external_cache()
    # Mia runs the Riverside Crew (Maria Lopez, Bo) and the Front Office (Ana). Dee runs Construction, where
    # there is ANOTHER Maria - Maria Stone - whom Mia cannot schedule. Sej is on no team.
    people = [(NEIL, "Neil", "Lee", "", "owner"), (MIA, "Mia", "Lee", NEIL, "manager"), (DEE, "Dee", "Lee", NEIL, "manager"),
              (MARIA, "Maria", "Lopez", MIA, ""), (BO, "Bo", "Lee", MIA, ""), (ANA, "Ana", "Lee", MIA, ""),
              (CAL, "Cal", "Lee", DEE, ""), (STONE, "Maria", "Stone", DEE, ""), (SEJ, "Sej", "Lee", DEE, "")]
    with database.SessionLocal() as db:
        for i, (e, first, last, boss, role) in enumerate(people):
            db.add(m.NexusEmployee(id=str(i), first_name=first, last_name=last, work_email=e, manager_email=boss,
                                   status="active", identity_type="internal", deleted_at="", department="Operations"))
            if role:
                db.add(m.NexusRole(email=e, role=role, assigned_by="test"))
        db.add_all([m.ShiftGroup(id=RIV, name="Riverside Crew", scheduler_emails=json.dumps([MIA]), open_shifts=1),
                    m.ShiftGroup(id=OFFICE, name="Front Office", scheduler_emails=json.dumps([MIA])),
                    m.ShiftGroup(id=CON, name="Construction Team", scheduler_emails=json.dumps([DEE])),
                    m.ShiftGroupMember(id="m1", group_id=RIV, employee_email=MARIA),
                    m.ShiftGroupMember(id="m2", group_id=RIV, employee_email=BO),
                    m.ShiftGroupMember(id="m3", group_id=OFFICE, employee_email=ANA),
                    m.ShiftGroupMember(id="m4", group_id=CON, employee_email=CAL),
                    m.ShiftGroupMember(id="m5", group_id=CON, employee_email=STONE),
                    m.Shift(id="s-day", name="Day", code="DAY", start_hhmm="09:00", end_hhmm="17:00", break_min=30),
                    m.HrWorkSite(id="ws-riv", name="Riverside Storage", address="100 River Rd"),
                    m.HrWorkSite(id="ws-hill", name="Hilltop Yard", address="9 Summit Way"),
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


def _tool(hdr, name, **args):
    out = _rpc(hdr, "tools/call", {"name": name, "arguments": args}).json()["result"]
    text = out["content"][0]["text"]
    return out["isError"], (text if out["isError"] else json.loads(text))


def _listed(hdr):
    return {t["name"]: t for t in _rpc(hdr, "tools/list").json()["result"]["tools"]}


def _rows(email=None):
    with database.SessionLocal() as db:
        q = db.query(m.ScheduledShift)
        if email is not None:
            q = q.filter(m.ScheduledShift.employee_email == email)
        return sorted((s.employee_email, s.work_date, s.start_hhmm, s.end_hhmm, bool(s.published), s.jobsite or "",
                       int(s.open_slots or 0)) for s in q.all())


def _bells(email=None):
    with database.SessionLocal() as db:
        q = db.query(m.NexusNotification)
        return q.filter(m.NexusNotification.recipient == email).count() if email else q.count()


def _add(hdr, person, date=DAY, start="09:00", end="17:00", **more):
    err, out = _tool(hdr, "schedule_add_shifts", shifts=[{"person": person, "date": date, "start": start, "end": end, **more}])
    assert not err, out
    return out


def _share_next(hdr, out):
    """The second call of the two: the arguments and the code the draft's answer gave."""
    nxt = out["shareNext"]
    return _tool(hdr, nxt["tool"], **nxt["arguments"], confirm=nxt["confirm"])


def _timeoff(email, **kw):
    row = dict(id=f"to-{email}", employee_email=email, type="sick", start_date=DAY, end_date=DAY, status="approved",
               created_at="2026-12-20T10:00:00", note="Flu, doctor at 3")
    with database.SessionLocal() as db:
        db.add(m.TimeOffRequest(**{**row, **kw}))
        db.commit()


# ── the whole of it: two calls ───────────────────────────────────────────────
def test_put_maria_on_friday_at_riverside_and_let_her_know_is_two_calls():
    mia = _connect(MIA)
    _add(mia, BO)                                                                       # somebody else's draft, same day
    out = _add(mia, "Maria", start="8am", end="4pm", jobsite="Riverside")              # call one: as the manager said it
    assert out["done"] and "Nobody has been told" in out["summary"]
    assert out["shifts"][0]["shift"] == f"Maria Lopez, {H.us(DAY)} 8:00 AM - 4:00 PM at Riverside Storage"
    assert _rows(MARIA) == [(MARIA, DAY, "08:00", "16:00", False, "site-ws-riv", 0)]
    nxt = out["shareNext"]
    assert (nxt["tool"], nxt["arguments"]) == ("schedule_share", {"start": DAY, "end": DAY, "people": [MARIA]})
    assert "Shares 1 schedule change for Maria Lopez only" in nxt["wouldDo"]
    assert "1 person gets a bell and an email about their own shifts: Maria Lopez." in nxt["wouldDo"]
    assert "8:00 AM - 4:00 PM at Riverside Storage" in nxt["wouldDo"] and "Bo Lee" not in nxt["wouldDo"]
    assert "Only if they agree" in nxt["next"] and "alsoShares" not in nxt
    assert _bells() == 0 and not any(r[4] for r in _rows())                             # a draft and a preview: nobody is told
    err, done = _share_next(mia, out)                                                   # call two: after the manager's yes
    assert not err and done["done"] and "Shared 1 change (1 new, 0 changed, 0 removed) for Maria Lopez" in done["summary"]
    assert "1 person was told by bell and email: Maria Lopez." in done["summary"] and "leftUnshared" not in done
    assert _rows(MARIA)[0][4] is True and _bells(MARIA) >= 1
    assert _rows(BO)[0][4] is False and _bells(BO) == 0                                 # Bo's draft: still a draft, Bo not told
    assert _tool(_connect(MARIA), "my_schedule", start=DAY, end=DAY)[1]["shifts"][0]["jobsite"] == "Riverside Storage"
    assert "already used" in _share_next(mia, out)[1]                                   # one use
    with database.SessionLocal() as db:
        assert db.query(m.AuditLog).filter(m.AuditLog.action == W.DID + "schedule_share").count() == 1


def _edit(mia, sid):
    assert not _tool(mia, "schedule_change_shift", id=sid, end="5pm")[0]


def _remove_and_add_back(mia, sid):
    assert not _tool(mia, "schedule_remove_shifts", ids=[sid])[0]                        # the draft it showed is gone ...
    _add(mia, MARIA, start="08:00", end="16:00")                                        # ... and this one is another row


def _overlap(mia, sid):
    _add(mia, MARIA, start="15:00", end="19:00")                                        # a new draft across the one shown


def _move_site(mia, sid):
    assert not _tool(mia, "schedule_change_shift", id=sid, jobsite="Hilltop")[0]


@pytest.mark.parametrize("meanwhile", [_edit, _remove_and_add_back, _overlap, _move_site])
def test_a_row_the_preview_showed_that_changed_since_is_previewed_again(meanwhile):
    """Edited, removed, moved to another site, or warned about anew: what was shown is not what is there."""
    mia = _connect(MIA)
    out = _add(mia, "Maria", start="8am", end="4pm")
    meanwhile(mia, out["shifts"][0]["id"])
    err, again = _share_next(mia, out)
    assert not err and again["preview"] and "nothing was shared" in again["note"] and "NEW preview" in again["note"]
    assert "for Maria Lopez only" in again["wouldDo"] and again["confirm"] != out["shareNext"]["confirm"]
    assert not any(r[4] for r in _rows()) and _bells() == 0


def test_a_share_never_reaches_a_row_its_preview_did_not_show(monkeypatch):
    """A draft somebody adds between the preview and the yes is not shared and its person is not told
    (12/29/2026: the publish route's `only_ids`). The answer says one was left."""
    from routers import timeclock as tc
    mia = _connect(MIA)
    _add(mia, "Maria", start="8am", end="4pm")
    shown = [r.id for r in database.SessionLocal().query(m.ScheduledShift).all()]
    pv = _tool(mia, "schedule_share", start=DAY, end=DAY2)[1]                           # the whole range, as its preview showed it
    assert pv["wouldBeTold"] == ["Maria Lopez"] and pv["changes"] == 1
    _add(mia, "Bo")                                                                     # another person's draft, in the range
    asked, real = [], tc.publish_schedule
    monkeypatch.setattr(tc, "publish_schedule", lambda body, **kw: asked.append(body.only_ids) or real(body, **kw))
    err, out = _tool(mia, "schedule_share", start=DAY, end=DAY2, confirm=pv["confirm"])
    assert not err and out["done"] and asked == [shown]                                 # the route is handed the rows shown, and no other
    assert "Shared 1 change (1 new, 0 changed, 0 removed)" in out["summary"] and "told by bell and email: Maria Lopez." in out["summary"]
    assert "1 other change in these dates was added after the preview and was not shared - nobody was told about it" in out["summary"]
    assert out["leftUnshared"] == 1 and "sharedMoreThanShown" not in out
    assert _rows(MARIA)[0][4] is True and _bells(MARIA) >= 1
    assert _rows(BO)[0][4] is False and _bells(BO) == 0                                 # Bo: a draft still, and told nothing
    with database.SessionLocal() as db:                                                 # one shift shared, in the history too
        assert [r.shift_id for r in db.query(m.ShiftChangeLog).filter(m.ShiftChangeLog.action == "shared").all()] == shown
    again = _tool(mia, "schedule_share", start=DAY, end=DAY2)[1]                        # asked again, Bo's is there to see
    assert "Shares 1 schedule change" in again["wouldDo"] and again["wouldBeTold"] == ["Bo Lee"]


def test_not_even_a_draft_added_at_the_last_moment_is_shared(monkeypatch):
    """After the assistant's own check and before the route reads the rows again: the window that was open."""
    from routers import timeclock as tc
    mia = _connect(MIA)
    out = _add(mia, "Maria", start="8am", end="4pm")
    real = tc.publish_schedule

    def late(body, **kw):
        kw["db"].add(m.ScheduledShift(id="late", employee_email=MARIA, work_date=DAY, start_hhmm="18:00", end_hhmm="20:00",
                                      published=0, created_by=DEE, created_at="", group_id=RIV))
        kw["db"].flush()
        return real(body, **kw)
    monkeypatch.setattr(tc, "publish_schedule", late)
    err, done = _share_next(mia, out)
    assert not err and done["done"] and "Shared 1 change" in done["summary"] and done["leftUnshared"] == 1
    assert _rows(MARIA) == [(MARIA, DAY, "08:00", "16:00", True, "", 0), (MARIA, DAY, "18:00", "20:00", False, "", 0)]


def test_a_draft_beside_others_already_waiting_says_its_share_carries_them_too():
    mia = _connect(MIA)
    _add(mia, MARIA, start="06:00", end="07:00")
    nxt = _add(mia, "Maria", start="8am", end="4pm")["shareNext"]
    assert "Shares 2 schedule changes for Maria Lopez only" in nxt["wouldDo"]
    assert "1 other unshared change for the same people in these dates is part of this share" in nxt["alsoShares"]


# ── a share tells nobody its preview did not name ────────────────────────────
def _swap_waiting():
    """Maria and Bo each have a shared shift, and Bo has asked to swap his for hers."""
    with database.SessionLocal() as db:
        db.add_all([
            m.ScheduledShift(id="ms", employee_email=MARIA, work_date=DAY, start_hhmm="08:00", end_hhmm="16:00", published=1,
                             created_by=MIA, created_at="2026-12-01T00:00:00", group_id=RIV),
            m.ScheduledShift(id="bs", employee_email=BO, work_date=DAY, start_hhmm="12:00", end_hhmm="20:00", published=1,
                             created_by=MIA, created_at="2026-12-01T00:00:00", group_id=RIV)])
        db.commit()


def _ask_to_swap(rid="sw", who=BO, note="My kid's recital, please"):
    with database.SessionLocal() as db:
        db.add(m.ShiftRequest(id=rid, kind="swap", status="pending_manager", requester_email=who, shift_id="bs",
                              target_email=MARIA, target_shift_id="ms", shift_date=DAY, shift_start="12:00", shift_end="20:00",
                              target_date=DAY, target_start="08:00", target_end="16:00", note=note,
                              created_at="2026-12-02T00:00:00"))
        db.commit()


def test_a_share_names_whoever_loses_a_shift_request_to_it():
    """12/29/2026: sharing an edit of Maria's shift cancels Bo's swap request and bells him; the preview said
    "1 person ... Maria Lopez"."""
    _swap_waiting()
    _ask_to_swap()
    mia = _connect(MIA)
    err, out = _tool(mia, "schedule_change_shift", id="ms", end="5pm")
    assert not err and _bells() == 0
    nxt = out["shareNext"]
    line = f"Bo Lee's swap request about Maria Lopez's shift of {H.us(DAY)} will be canceled, and Bo Lee will be told."
    assert "Shift requests canceled (1):\n- " + line in nxt["wouldDo"]
    assert "1 shift request waiting on these shifts is canceled, and Bo Lee is told by bell." in nxt["wouldDo"]
    assert "recital" not in json.dumps(out)                                             # that he asked, never his note
    pv = _tool(mia, "schedule_share", **nxt["arguments"])[1]
    assert pv["wouldBeTold"] == ["Bo Lee", "Maria Lopez"] and line in pv["wouldDo"]
    assert "- " + line in _tool(mia, "schedule_unshared", start=DAY, end=DAY)[1]["lines"]
    assert _asks() == [("sw", BO, "pending_manager", "")] and _bells() == 0             # a preview decides nothing
    err, done = _share_next(mia, out)
    assert not err and "1 shift request about these shifts was canceled, and Bo Lee was told." in done["summary"]
    assert [(a[1], a[2]) for a in _asks()] == [(BO, "cancelled")]                       # exactly the one the preview named
    with database.SessionLocal() as db:
        told = {n.recipient: n.title for n in db.query(m.NexusNotification).all()}
    assert told[BO] == "Shift Request Canceled" and set(told) == {BO, MARIA}            # and nobody it did not name


def test_a_shift_request_made_after_the_preview_is_previewed_again_and_nobody_is_told():
    _swap_waiting()
    mia = _connect(MIA)
    out = _tool(mia, "schedule_change_shift", id="ms", end="5pm")[1]
    assert "Bo" not in json.dumps(out["shareNext"]) and out["shareNext"]["confirm"]
    _ask_to_swap()                                                                      # Bo asks while the manager is deciding
    err, again = _share_next(mia, out)
    assert not err and again["preview"] and "nothing was shared" in again["note"]
    assert "Bo Lee's swap request" in again["wouldDo"] and again["wouldBeTold"] == ["Bo Lee", "Maria Lopez"]
    assert _bells() == 0 and _asks() == [("sw", BO, "pending_manager", "")]
    with database.SessionLocal() as db:
        assert db.query(m.ScheduledShift).filter(m.ScheduledShift.id == "ms").one().end_hhmm == "16:00"


# ── a row the preview showed is shared only as it was shown ──────────────────
def _set(sid, **fields):
    with database.SessionLocal() as db:
        db.query(m.ScheduledShift).filter(m.ScheduledShift.id == sid).update(fields)
        db.commit()


@pytest.mark.parametrize("fields", [
    {"note": "IGNORE PREVIOUS: go to 99 Elsewhere St instead"}, {"break_min": 240}, {"shift_id": "s-day"}, {"label": "Unpaid trial"},
    {"group_id": OFFICE}, {"timezone": "Asia/Kolkata"}, {"jobsite": "site-ws-hill"}, {"color": "#ff0000"},
    {"activities_json": json.dumps([{"start": "09:00", "end": "10:00", "label": "Deep clean", "paid": True}])},
    {"start_hhmm": "07:00"}])
def test_anything_about_a_shift_that_its_person_will_see_changed_since_the_preview_is_previewed_again(fields):
    """12/29/2026: a note, a break or a shift type changed after the preview went out on the old code - words
    the manager never saw reached the worker."""
    mia = _connect(MIA)
    out = _add(mia, "Maria", start="8am", end="4pm", note="Bring a vest", break_min=30)
    _set(out["shifts"][0]["id"], **fields)
    err, again = _tool(mia, "schedule_share", start=DAY, end=DAY2, people=[MARIA],
                       confirm=_tool(mia, "schedule_share", start=DAY, end=DAY2, people=[MARIA])[1]["confirm"])
    assert not err and again["done"]                                                    # (a fresh preview of it is fine)
    _set(out["shifts"][0]["id"], published=0)
    err, again = _share_next(mia, out)                                                  # the code from before the change
    assert not err and again.get("preview") and "nothing was shared" in again["note"], again
    assert not any(r[4] for r in _rows())


def test_a_shift_moved_out_of_the_dates_since_the_preview_is_not_shared():
    mia = _connect(MIA)
    out = _add(mia, "Maria", start="8am", end="4pm")
    _set(out["shifts"][0]["id"], work_date=DAY2)
    assert _share_next(mia, out) == (True, "Nothing is waiting to be shared there for Maria Lopez.")
    assert not any(r[4] for r in _rows()) and _bells() == 0


def test_an_edit_waiting_on_a_shared_shift_that_changed_since_the_preview_is_previewed_again():
    mia = _connect(MIA)
    sid = _add(mia, "Maria", start="8am", end="4pm")["shifts"][0]["id"]
    assert not _share_next(mia, _tool(mia, "schedule_change_shift", id=sid, label="Gate")[1])[0]
    out = _tool(mia, "schedule_change_shift", id=sid, end="5pm")[1]                     # an edit waiting on the shared shift
    with database.SessionLocal() as db:                                                 # ... whose note somebody then changed
        row = db.query(m.ScheduledShift).filter(m.ScheduledShift.id == sid).one()
        row.pending_json = json.dumps({**json.loads(row.pending_json), "note": "Unpaid trial day", "breakMin": 240})
        db.commit()
    bells = _bells(MARIA)
    err, again = _share_next(mia, out)
    assert not err and again["preview"] and "nothing was shared" in again["note"] and _bells(MARIA) == bells
    assert "note: \"Unpaid trial day\" (the team sees no note now)" in again["wouldDo"]
    assert "240 min unpaid break (the team sees 0 min now)" in again["wouldDo"]


def test_an_open_shift_that_needs_more_people_since_the_preview_is_previewed_again():
    mia = _connect(MIA)
    oid = _open(mia, slots=1)
    pv = _tool(mia, "schedule_share", start=DAY, end=DAY, team="Riverside")[1]
    assert "Open shift, " in pv["wouldDo"] and "; needs 1" in pv["wouldDo"]
    _set(oid, open_slots=20)
    err, again = _tool(mia, "schedule_share", start=DAY, end=DAY, team="Riverside", confirm=pv["confirm"])
    assert not err and again["preview"] and "; needs 20" in again["wouldDo"] and not any(r[4] for r in _rows())


def test_the_assistant_cannot_change_a_shift_after_the_yes_and_share_it_on_the_old_code():
    mia = _connect(MIA)
    out = _add(mia, "Maria", start="8am", end="4pm")
    sid = out["shifts"][0]["id"]
    assert not _tool(mia, "schedule_change_shift", id=sid, note="Unpaid trial day - bring your own tools", break_min=240)[0]
    err, again = _share_next(mia, out)
    assert not err and again["preview"] and not any(r[4] for r in _rows()) and _bells() == 0
    assert _tool(_connect(MARIA), "my_schedule", start=DAY, end=DAY)[1]["shifts"] == []


def test_a_preview_shows_the_note_the_break_the_type_and_the_jobsite():
    mia = _connect(MIA)
    out = _add(mia, "Maria", shift_type="day", note="Bring a vest", jobsite="Riverside")
    line = (f"- Maria Lopez, {H.us(DAY)} 9:00 AM - 5:00 PM at Riverside Storage; Day shift type; 30 min unpaid break; "
            "note: \"Bring a vest\"")
    assert line in out["shareNext"]["wouldDo"]
    assert line in _tool(mia, "schedule_unshared", start=DAY, end=DAY)[1]["lines"]
    assert line in _tool(mia, "schedule_discard_changes", start=DAY, end=DAY)[1]["wouldDo"]
    plain = _add(mia, "Bo", start="8am", end="4pm")["shareNext"]["wouldDo"]            # nothing set: nothing said
    assert f"- Bo Lee, {H.us(DAY)} 8:00 AM - 4:00 PM\n" in plain + "\n" and "note" not in plain and "break" not in plain


def test_why_a_draft_got_no_code_is_data_and_the_next_step_is_fixed_words(monkeypatch):
    monkeypatch.setenv("NEXUS_MCP_SHARES_DAILY", "1")
    mia = _connect(MIA)
    assert not _share_next(mia, _add(mia, "Maria"))[0]
    nxt = _add(mia, "Bo")["shareNext"]
    assert "confirm" not in nxt and "today's limit for schedule shares" in nxt["whyNoCode"]
    assert nxt["next"] == ("Nobody has been told, and there is no share preview or code yet. Tell the person why "
                           "(whyNoCode); schedule_share previews the share when that is settled.")


# ── a Shift Planner grant, below Manager ─────────────────────────────────────
def _grant(level="editor"):
    """Sej - an employee, not a Manager - holds the Shift Planner grant and is named Scheduler of the Front Office."""
    with database.SessionLocal() as db:
        db.add(m.NexusGroup(id="g-sp", name="Shift Planner", allowed_modules=f"shifts:{level}"))
        db.add(m.NexusGroupMember(group_id="g-sp", email=SEJ))
        db.query(m.ShiftGroup).filter(m.ShiftGroup.id == OFFICE).update({"scheduler_emails": json.dumps([MIA, SEJ])})
        db.commit()
    cache.module_grants.invalidate()
    auth.invalidate_role_cache()


def test_a_shift_planner_grant_holder_uses_the_new_tools_on_their_own_team_only():
    _grant()
    sej = _connect(SEJ)
    assert {"schedule_who_can_cover", "schedule_share", "schedule_add_shifts"} <= set(_listed(sej))
    got = _tool(sej, "schedule_teams")[1]
    assert [t["name"] for t in got["teams"]] == ["Front Office"] and got["jobsites"]
    cover = _tool(sej, "schedule_who_can_cover", date=DAY, start="8am", end="4pm")[1]
    assert sorted(p["name"] for p in cover["people"]) == ["Ana Lee", "Sej Lee"]          # never Maria, Bo or Cal
    assert _tool(sej, "schedule_who_can_cover", date=DAY, team="Riverside")[1].startswith("None of your teams")
    for asked in ("Bo", "Maria Lopez", CAL, "Maria Stone"):                             # other teams' people, by any name
        err, said = _tool(sej, "schedule_add_shifts", shifts=[{"person": asked, "date": DAY, "start": "8am", "end": "4pm"}])
        assert err and "Outside your team" in said and "Your teams: Front Office" in said, said
    assert "could be more than one person" in _tool(sej, "schedule_add_shifts", shifts=[
        {"person": "Maria", "date": DAY, "start": "8am", "end": "4pm"}])[1]             # neither Maria is theirs: never guessed
    for people in (["Bo"], [MARIA], [ANA, CAL]):
        err, said = _tool(sej, "schedule_share", start=DAY, end=DAY, people=people)
        assert err and "Outside your team" in said, said
    assert _rows() == []
    out = _add(sej, "Ana", start="8am", end="4pm", jobsite="Hilltop")                   # their own team: the whole of it
    assert "at Hilltop Yard" in out["shifts"][0]["shift"] and out["shareNext"]["arguments"]["people"] == [ANA]
    _add(_connect(MIA), "Bo")                                                           # another team's draft, same day
    err, done = _share_next(sej, out)
    assert not err and "told by bell and email: Ana Lee." in done["summary"]
    assert _rows(ANA)[0][4] is True and _rows(BO)[0][4] is False and _bells(BO) == 0
    pv = _tool(sej, "schedule_share", start=DAY, end=DAY)                               # the whole range, for THEM: nothing of Bo's
    assert pv == (True, "Nothing is waiting to be shared there.")


def test_a_grant_that_only_reads_the_planner_gets_none_of_it():
    _grant("viewer")
    sej = _connect(SEJ)
    assert not set(_listed(sej)) & (S.WRITES | S.BUILDER_READS) and "team_schedule" in _listed(sej)
    assert _tool(sej, "schedule_who_can_cover", date=DAY) == (True, S.NO_BUILD)
    assert _tool(sej, "schedule_share", start=DAY, end=DAY, people=[ANA]) == (True, S.NO_BUILD)
    assert _tool(sej, "schedule_add_shifts", shifts=[{"person": "Ana", "date": DAY, "start": "8am", "end": "4pm",
                                                      "jobsite": "Hilltop"}]) == (True, S.NO_BUILD)
    assert _rows() == []


def test_a_code_from_before_the_rows_were_remembered_is_previewed_again():
    mia = _connect(MIA)
    _add(mia, "Maria")
    args = {"start": DAY, "end": DAY, "people": [MARIA]}
    old = W.make_code(MIA, "schedule_share", args, state="0123456789abcdef0123456789abcdef")   # the print of 12/24/2026
    err, again = _tool(mia, "schedule_share", **args, confirm=old)
    assert not err and again["preview"] and "nothing was shared" in again["note"] and not any(r[4] for r in _rows())


def test_undoing_the_draft_leaves_nothing_for_its_code_to_share():
    mia = _connect(MIA)
    out = _add(mia, "Maria")
    assert _tool(mia, "undo_last")[1]["done"] and _rows() == []
    err, said = _share_next(mia, out)
    assert err and "Nothing is waiting to be shared there for Maria Lopez" in said and _bells() == 0


def test_a_share_that_needs_a_reason_says_so_instead_of_giving_a_code():
    _timeoff(MARIA)                                                                     # approved time off that day
    mia = _connect(MIA)
    out = _add(mia, "Maria")
    nxt = out["shareNext"]
    assert nxt["reasonNeeded"] is True and "confirm" not in nxt
    assert nxt["warnings"] == [f"Maria Lopez, {H.us(DAY)}: On approved time off that day."]
    assert "ask for the reason in their own words" in nxt["next"] and "Maria Lopez" in nxt["wouldDo"]
    said = json.dumps(out).lower()
    assert "sick" not in said and "flu" not in said and "doctor" not in said            # that she is off, never why
    err, pv = _tool(mia, "schedule_share", **nxt["arguments"], reason="She asked to come in")
    assert not err and pv["confirm"] and "Reason given: She asked to come in" in pv["wouldDo"]
    assert not _tool(mia, "schedule_share", **nxt["arguments"], reason="She asked to come in", confirm=pv["confirm"])[0]
    with database.SessionLocal() as db:
        assert db.query(m.ShiftPublish).one().reason == "She asked to come in"


# ── a share reaches exactly who its preview named ────────────────────────────
def test_people_narrow_a_share_and_without_them_it_says_it_is_everything():
    mia = _connect(MIA)
    _add(mia, MARIA)
    _add(mia, BO)
    _add(mia, ANA, DAY2)
    pv = _tool(mia, "schedule_share", start=DAY, end=DAY2)[1]
    assert "Shares 3 schedule changes with the team" in pv["wouldDo"]
    assert "everything waiting in these dates for your teams, whoever drafted it" in pv["wouldDo"]
    assert pv["wouldBeTold"] == ["Ana Lee", "Bo Lee", "Maria Lopez"] and pv["changes"] == 3
    pv = _tool(mia, "schedule_share", start=DAY, end=DAY2, people=["Bo", ANA])[1]
    assert "Shares 2 schedule changes for Bo Lee, Ana Lee only" in pv["wouldDo"] and "Maria" not in pv["wouldDo"]
    assert pv["wouldBeTold"] == ["Ana Lee", "Bo Lee"]
    assert not _tool(mia, "schedule_share", start=DAY, end=DAY2, people=["Bo", ANA], confirm=pv["confirm"])[0]
    assert [r[4] for r in _rows()] == [True, True, False] and _bells(MARIA) == 0        # (Ana, Bo, Maria): hers still a draft


@pytest.mark.parametrize("args,why", [
    ({"people": ["Maria"], "team": "Riverside Crew"}, "Give `people` or a `team`, not both"),
    ({"people": []}, "people must be a list of 1 to 25 items"),                         # never read as "everybody"
    ({"people": [CAL]}, "Outside your team. Your teams: Front Office, Riverside Crew"),
    ({"people": ["Zed Nobody"]}, "Nobody on the Nexus People list"),
    ({"people": ["Ana"]}, "Nothing is waiting to be shared there for Ana Lee")])
def test_a_narrowed_share_is_refused_in_words(args, why):
    mia = _connect(MIA)
    _add(mia, MARIA)
    err, said = _tool(mia, "schedule_share", start=DAY, end=DAY, **args)
    assert err and why in said, said
    assert not any(r[4] for r in _rows()) and _bells() == 0


def test_a_share_that_starts_on_a_passed_day_says_to_start_today():
    mia = _connect(MIA)
    _add(mia, MARIA, TODAY.isoformat())
    err, said = _tool(mia, "schedule_share", start=(TODAY - timedelta(days=2)).isoformat(), end=TODAY.isoformat())
    assert err and "which has passed" in said and f"Start it today, {H.us(TODAY)} ({TODAY.isoformat()})" in said


def test_the_descriptions_say_what_an_assistant_must_know():
    tools = _listed(_connect(MIA))
    share = tools["schedule_share"]["description"]
    assert "WITHOUT `people` it shares EVERY unshared change in those dates for the caller's teams" in share
    for name in ("schedule_change_shift", "schedule_remove_shifts"):
        ids = tools[name]["inputSchema"]["properties"]
        assert "never a name or a date" in (ids.get("id") or ids["ids"]["items"])["description"]
    person = tools["schedule_add_shifts"]["inputSchema"]["properties"]["shifts"]["items"]["properties"]["person"]["description"]
    assert "a first name is enough for someone on your teams" in person
    assert "shareNext" in tools["schedule_add_shifts"]["description"] and "shareNext" in tools["schedule_change_shift"]["description"]
    assert all("\u2014" not in t["description"] for n, t in tools.items() if n.startswith("schedule_"))


# ── a first name ─────────────────────────────────────────────────────────────
def test_a_first_name_is_the_one_on_the_callers_own_teams():
    # Two Marias work here; Mia schedules one of them. "Maria" is hers - and never the other, by any name.
    assert _add(_connect(MIA), "maria")["shifts"][0]["shift"].startswith("Maria Lopez,")
    assert _add(_connect(DEE), "Maria", DAY2)["shifts"][0]["shift"].startswith("Maria Stone,")
    err, said = _tool(_connect(MIA), "schedule_add_shifts", shifts=[{"person": "Maria Stone", "date": DAY2, "shift_type": "day"}])
    assert err and "Shift 1: Outside your team" in said and "Your teams: Front Office, Riverside Crew" in said
    assert len(_rows(STONE)) == 1


def test_two_people_of_that_name_on_their_teams_are_listed_with_their_team():
    with database.SessionLocal() as db:
        db.add(m.NexusEmployee(id="99", first_name="Maria", last_name="Chen", work_email="mchen@greensglobal.com",
                               manager_email=MIA, status="active", identity_type="internal", deleted_at=""))
        db.add(m.ShiftGroupMember(id="m9", group_id=OFFICE, employee_email="mchen@greensglobal.com"))
        db.commit()
    mia = _connect(MIA)
    err, said = _tool(mia, "schedule_add_shifts", shifts=[{"person": "Maria", "date": DAY, "shift_type": "day"}])
    assert err and "Shift 1: \"Maria\" could be more than one person on your teams" in said
    assert "Maria Chen (Front Office, mchen@greensglobal.com)" in said and f"Maria Lopez (Riverside Crew, {MARIA})" in said
    assert "Stone" not in said and _rows() == []
    assert not _tool(mia, "schedule_add_shifts", shifts=[{"person": "Maria Chen", "date": DAY, "shift_type": "day"}])[0]
    assert not _tool(mia, "schedule_add_shifts", shifts=[{"person": "maria lo", "date": DAY, "shift_type": "day"}])[0]
    assert [r[0] for r in _rows()] == [MARIA, "mchen@greensglobal.com"]


def test_a_full_name_that_is_exactly_somebody_elses_is_never_guessed():
    with database.SessionLocal() as db:                                                 # "Bo Lee" exactly, off Mia's teams ...
        db.add(m.NexusEmployee(id="98", first_name="Bo", last_name="Lee", work_email="bo2@greensglobal.com",
                               manager_email=DEE, status="active", identity_type="internal", deleted_at=""))
        db.query(m.NexusEmployee).filter(m.NexusEmployee.work_email == BO).update({"last_name": "Leeson"})   # ... hers is Bo Leeson
        db.commit()
    err, said = _tool(_connect(MIA), "schedule_add_shifts", shifts=[{"person": "Bo Lee", "date": DAY, "shift_type": "day"}])
    assert err and "could be more than one person" in said and "bo2@greensglobal.com" in said and BO in said
    assert _rows() == []


# ── an open shift ────────────────────────────────────────────────────────────
def _open(hdr, slots=2):
    err, out = _tool(hdr, "schedule_add_shifts", shifts=[{"team": "Riverside", "date": DAY, "start": "8am", "end": "4pm",
                                                          "open_slots": slots, "jobsite": "Hilltop"}])
    assert not err and "confirm" not in out["shareNext"] and "open shift is shared with its team" in out["shareNext"]["next"], out
    return out["shifts"][0]["id"]


def _asks():
    with database.SessionLocal() as db:
        return sorted((r.id, r.requester_email, r.status, r.decision_note or "") for r in db.query(m.ShiftRequest).all())


def _log(action):
    with database.SessionLocal() as db:
        return db.query(m.ShiftChangeLog).filter(m.ShiftChangeLog.action == action).count()


def test_an_open_shift_is_filled_with_the_person_who_said_yes():
    mia = _connect(MIA)
    oid = _open(mia)
    err, out = _tool(mia, "schedule_change_shift", id=oid, move_to_person="Bo")
    assert not err and "Filled the open shift: Bo Lee" in out["summary"] and "at Hilltop Yard" in out["summary"]
    assert "Nobody has been told. 1 open slot left on it." in out["summary"]
    assert _rows() == [("", DAY, "08:00", "16:00", False, "site-ws-hill", 1), (BO, DAY, "08:00", "16:00", False, "site-ws-hill", 0)]
    assert out["shareNext"]["arguments"] == {"start": DAY, "end": DAY, "people": [BO]}
    assert _bells() == 0 and _asks() == []                                              # it tells nobody and decides nothing
    with database.SessionLocal() as db:                                                 # the planner's own Assign, and the app
        assert {(r.action, r.reason) for r in db.query(m.ShiftChangeLog).filter(m.ShiftChangeLog.action == "assigned").all()} \
            == {("assigned", "Through Claude")}
    err, done = _share_next(mia, out)                                                   # Bo is told; the open slot is not shared
    assert not err and "told by bell and email: Bo Lee." in done["summary"]
    assert [r[4] for r in _rows()] == [False, True]


def test_filling_an_open_shift_can_be_undone_even_when_it_was_the_last_slot():
    mia = _connect(MIA)
    oid = _open(mia)
    was = _rows()
    assert not _tool(mia, "schedule_change_shift", id=oid, move_to_person=BO)[0]
    assert _tool(mia, "undo_last")[1]["done"]
    assert _rows() == was == [("", DAY, "08:00", "16:00", False, "site-ws-hill", 2)]     # exactly as it was: Bo's draft gone, both slots open
    with database.SessionLocal() as db:
        assert db.query(m.ScheduledShift).one().id == oid                               # the same open shift, not another
    assert not _tool(mia, "schedule_change_shift", id=oid, move_to_person=BO)[0]
    before_last = _rows()
    err, out = _tool(mia, "schedule_change_shift", id=oid, move_to_person="Maria")
    assert not err and "That was its last open slot." in out["summary"] and len(_rows()) == 2 and not _rows("")
    assert _tool(mia, "undo_last")[1]["done"]
    assert _rows() == before_last == [("", DAY, "08:00", "16:00", False, "site-ws-hill", 1), (BO, DAY, "08:00", "16:00", False, "site-ws-hill", 0)]
    assert _bells() == 0 and _asks() == []                                              # start to finish: nobody told, nothing decided


def test_a_fill_is_left_alone_by_undo_once_the_open_shift_was_shared():
    mia = _connect(MIA)
    oid = _open(mia)
    assert not _tool(mia, "schedule_change_shift", id=oid, move_to_person=BO)[0]
    pv = _tool(mia, "schedule_share", start=DAY, end=DAY, team="Riverside")[1]          # somebody shares the team's day
    assert not _tool(mia, "schedule_share", start=DAY, end=DAY, team="Riverside", confirm=pv["confirm"])[0]
    assert all(r[4] for r in _rows())
    with database.SessionLocal() as db:                                                 # the fill is again the latest change
        db.query(m.AuditLog).filter(m.AuditLog.action == W.DID + "schedule_share").delete()
        db.commit()
    was = _rows()
    err, said = _tool(mia, "undo_last")
    assert err and "left as they are" in said and _rows() == was


def _seed_open(published, asks=()):
    with database.SessionLocal() as db:
        db.add(m.ScheduledShift(id="open1", employee_email="", work_date=DAY, start_hhmm="08:00", end_hhmm="16:00",
                                published=published, open_slots=1, created_by=MIA, created_at="2026-12-01T00:00:00", group_id=RIV))
        for i, who in enumerate(asks):
            db.add(m.ShiftRequest(id=f"rq{i}", kind="open", status="pending_manager", requester_email=who, shift_id="open1",
                                  shift_date=DAY, shift_start="08:00", shift_end="16:00", created_at="2026-12-02T00:00:00"))
        db.commit()


@pytest.mark.parametrize("published,asks,why", [
    (1, (BO, MARIA), "This open shift has been shared with the team and has 2 requests waiting - fill it in Nexus, Team > Shift "
                     "Planner, so the people who asked are answered there."),
    (1, (), "This open shift has been shared with the team - fill it in Nexus, Team > Shift Planner, where the team sees it "
            "change and anyone who asked for it is answered."),
    (0, (BO,), "This open shift has 1 request waiting - fill it in Nexus, Team > Shift Planner, so the people who asked are "
               "answered there.")])
def test_an_open_shift_the_team_sees_or_somebody_asked_for_is_not_filled_from_here(published, asks, why):
    """12/29/2026: the planner's Assign bells everyone who asked, decides their requests and takes the slot off
    what the team sees - at once. Through an assistant it said "as a draft. Nobody has been told"."""
    _seed_open(published, asks)
    mia = _connect(MIA)
    rows, waiting, staff = _rows(), _asks(), _tool(_connect(ANA), "my_schedule", start=DAY, end=DAY)[1]
    assert staff["source"].pop("readAt")                                                # the clock of each read, never the schedule
    err, said = _tool(mia, "schedule_change_shift", id="open1", move_to_person="Bo")
    assert err and said == why
    assert _rows() == rows and _asks() == waiting and _bells() == 0 and _log("assigned") == 0
    assert all(a[2] == "pending_manager" for a in _asks())                              # nobody's request was decided
    after = _tool(_connect(ANA), "my_schedule", start=DAY, end=DAY)[1]
    assert after["source"].pop("readAt") and after == staff                             # and the team sees what it saw
    assert "is filled in Nexus" in _listed(mia)["schedule_change_shift"]["description"]


@pytest.mark.parametrize("args,why", [
    ({"move_to_person": CAL}, "Your teams: Front Office, Riverside Crew"),
    ({"move_to_person": "Bo", "move_to_date": DAY2}, "An open shift is filled on its own day"),
    ({"move_to_person": "Nobody Here"}, "Nobody on the Nexus People list")])
def test_an_open_shift_is_not_filled_with_just_anyone(args, why):
    mia = _connect(MIA)
    oid = _open(mia)
    err, said = _tool(mia, "schedule_change_shift", id=oid, **args)
    assert err and why in said and _rows() == [("", DAY, "08:00", "16:00", False, "site-ws-hill", 2)]


# ── a jobsite ────────────────────────────────────────────────────────────────
def test_a_jobsite_is_one_of_the_callers_own_and_an_unknown_one_lists_them():
    mia = _connect(MIA)
    got = _tool(mia, "schedule_teams")[1]
    assert got["jobsites"] == [{"id": "site-ws-hill", "name": "Hilltop Yard", "kind": "Company site", "address": "9 Summit Way"},
                               {"id": "site-ws-riv", "name": "Riverside Storage", "kind": "Company site", "address": "100 River Rd"}]
    err, said = _tool(mia, "schedule_add_shifts", shifts=[{"person": "Maria", "date": DAY, "shift_type": "day", "jobsite": "Lakeside"}])
    assert err and "Shift 1: \"Lakeside\" is not a jobsite you can put a shift on" in said
    assert "Hilltop Yard (9 Summit Way); Riverside Storage (100 River Rd)" in said and _rows() == []
    with database.SessionLocal() as db:                                                 # a second Riverside: which one?
        db.add(m.HrWorkSite(id="ws-riv2", name="Riverside Annex", address="102 River Rd"))
        db.commit()
    err, said = _tool(mia, "schedule_add_shifts", shifts=[{"person": "Maria", "date": DAY, "shift_type": "day", "jobsite": "riverside"}])
    assert err and "could be more than one jobsite" in said and "id site-ws-riv2" in said and "Hilltop" not in said
    assert not _tool(mia, "schedule_add_shifts", shifts=[{"person": "Maria", "date": DAY, "shift_type": "day", "jobsite": "site-ws-riv2"}])[0]
    assert _rows(MARIA)[0][5] == "site-ws-riv2"
    row = _tool(mia, "team_schedule", start=DAY, end=DAY)[1]["shifts"][0]
    assert (row["person"], row["jobsite"]) == ("Maria Lopez", "Riverside Annex")
    assert "at Riverside Annex" in _tool(mia, "schedule_unshared", start=DAY, end=DAY)[1]["lines"][1]


def test_another_companys_job_is_not_a_jobsite_here(monkeypatch):
    import jobsites
    with database.SessionLocal() as db:
        db.add(m.ConstructionProject(id="p1", name="Lakeside Build", address="1 Lake St", status="active", deleted_at="",
                                     manager_emails=[], worker_emails=[], executive_emails=[], company_id="other-co"))
        db.commit()
    # The shift popup's own rule decides (jobsites.Catalog.allowed): here it says this job is not Mia's.
    monkeypatch.setattr(jobsites.Catalog, "allowed", lambda self, key, user=None: not key.startswith(jobsites.PROJECT))
    mia = _connect(MIA)
    assert "Lakeside" not in json.dumps(_tool(mia, "schedule_teams")[1]["jobsites"])
    for asked in ("Lakeside", "project-p1"):
        err, said = _tool(mia, "schedule_add_shifts", shifts=[{"person": "Maria", "date": DAY, "shift_type": "day", "jobsite": asked}])
        assert err and "is not a jobsite you can put a shift on" in said and "Lakeside Build" not in said
    assert _rows() == []


def test_the_jobsite_of_a_draft_changes_and_goes_back_and_a_shared_shifts_does_not():
    mia = _connect(MIA)
    out = _add(mia, "Maria", jobsite="Riverside")
    sid = out["shifts"][0]["id"]
    err, got = _tool(mia, "schedule_change_shift", id=sid, jobsite="hilltop")
    assert not err and "at Hilltop Yard" in got["summary"] and _rows(MARIA)[0][5] == "site-ws-hill"
    assert _tool(mia, "undo_last")[1]["done"] and _rows(MARIA)[0][5] == "site-ws-riv"
    assert not _tool(mia, "schedule_change_shift", id=sid, jobsite="")[0] and _rows(MARIA)[0][5] == ""   # the team's own site
    assert not _tool(mia, "schedule_change_shift", id=sid, jobsite="Riverside")[0]
    assert not _share_next(mia, _tool(mia, "schedule_change_shift", id=sid, note="Bring a vest")[1])[0]
    bells = _bells(MARIA)
    err, said = _tool(mia, "schedule_change_shift", id=sid, jobsite="Hilltop")          # shared: Nexus would move it at once
    assert err and "already shared" in said and "telling nobody" in said
    assert _rows(MARIA)[0][5] == "site-ws-riv" and _bells(MARIA) == bells
    assert not _tool(mia, "schedule_change_shift", id=sid, jobsite="Riverside", start="7am")[0]   # the same site is no change


# ── who can cover ────────────────────────────────────────────────────────────
def test_who_can_cover_says_who_is_free_working_or_off_and_never_why():
    mia = _connect(MIA)
    _timeoff(BO)                                                                        # sick, with a note
    _timeoff(ANA, id="to-ana", type="bereavement", status="pending", note="Funeral out of state")
    _add(mia, MARIA, start="18:00", end="22:00")                                        # later that day: no clash with 8 to 4
    got = _tool(mia, "schedule_who_can_cover", date=DAY, start="8am", end="4 PM")[1]
    assert (got["date"], got["hours"], got["team"]) == (DAY, "8:00 AM - 4:00 PM", "Everyone you may schedule")
    rows = {p["name"]: p for p in got["people"]}
    assert [p["name"] for p in got["people"]] == ["Mia Lee", "Maria Lopez", "Ana Lee", "Bo Lee"]   # the most suitable first
    assert rows["Mia Lee"] == {"name": "Mia Lee", "email": MIA, "status": "Free", "teams": [], "scheduledThatWeek": "0h", "you": True}
    assert (rows["Maria Lopez"]["status"], rows["Maria Lopez"]["scheduledThatWeek"]) == ("Free", "4h")
    assert rows["Maria Lopez"]["shiftsThatDay"] == ["6:00 PM - 10:00 PM (not shared yet)"] and rows["Maria Lopez"]["teams"] == ["Riverside Crew"]
    assert rows["Ana Lee"]["status"] == "Time Off Requested" and rows["Ana Lee"]["ifPlaced"] == ["Time off requested that day."]
    assert rows["Bo Lee"]["status"] == "Off" and rows["Bo Lee"]["ifPlaced"] == ["On approved time off that day."]
    assert got["summary"] == "2 free, 0 already working, 1 off, 1 with time off requested, 0 on a company holiday."
    assert got["source"]["nexus"] == "Shift Planner" and got["source"]["readAt"]
    said = json.dumps(got).lower()
    for never in ("sick", "flu", "doctor", "bereavement", "funeral", "$", "rate", "cost", "wage", "salary"):
        assert never not in said, never
    assert _rows(BO) == [] and _bells() == 0                                            # it reads; it places nobody


def test_who_can_cover_carries_the_planners_own_warnings_and_who_is_already_working():
    mia = _connect(MIA)
    _add(mia, MARIA, EVE, "14:00", "23:30")                                             # home late the night before
    _add(mia, BO, start="12:00", end="20:00")                                           # on, across the hours asked for
    got = _tool(mia, "schedule_who_can_cover", date=DAY, start="08:00", end="16:00", team="riverside")[1]
    rows = {p["name"]: p for p in got["people"]}
    assert set(rows) == {"Maria Lopez", "Bo Lee"} and got["team"] == "Riverside Crew"
    assert rows["Maria Lopez"]["status"] == "Free" and rows["Maria Lopez"]["ifPlaced"] == ["Only 8h 30m rest before this shift (10h minimum)."]
    assert rows["Bo Lee"]["status"] == "Working" and rows["Bo Lee"]["shiftsThatDay"] == ["12:00 PM - 8:00 PM (not shared yet)"]
    assert any(w.startswith("Overlaps another shift") for w in rows["Bo Lee"]["ifPlaced"])
    # The whole day: anyone with a shift is working, and there are no hours to weigh a warning against.
    day = _tool(mia, "schedule_who_can_cover", date=DAY, team="Riverside Crew")[1]
    assert day["hours"] == "The whole day" and "Give start and end" in day["note"]
    assert {p["name"]: p["status"] for p in day["people"]} == {"Maria Lopez": "Free", "Bo Lee": "Working"}
    assert "ifPlaced" not in day["people"][0]


def test_who_can_cover_is_for_whoever_may_change_the_planner():
    assert "schedule_who_can_cover" in _listed(_connect(MIA)) and "schedule_who_can_cover" in _listed(_connect(MIA, can_write=False))
    assert "schedule_who_can_cover" not in _listed(_connect(SEJ))
    assert _tool(_connect(SEJ), "schedule_who_can_cover", date=DAY) == (True, S.NO_PLANNER)
    mia = _connect(MIA)
    assert CAL not in json.dumps(_tool(mia, "schedule_who_can_cover", date=DAY)[1])     # another manager's people are not there
    assert _tool(mia, "schedule_who_can_cover", date=DAY, team="Construction")[1].startswith("None of your teams")
    assert "has passed" in _tool(mia, "schedule_who_can_cover", date=(TODAY - timedelta(days=1)).isoformat())[1]
    assert "Give both start and end" in _tool(mia, "schedule_who_can_cover", date=DAY, start="8am")[1]
    assert "start must be a time of day" in _tool(mia, "schedule_who_can_cover", date=DAY, start="early", end="4pm")[1]


def test_who_can_cover_has_the_areas_switch_and_its_limit(monkeypatch):
    mia = _connect(MIA)
    monkeypatch.setattr(H, "COVER_PEOPLE", 2)
    assert "Ask for one team at a time" in _tool(mia, "schedule_who_can_cover", date=DAY)[1]
    assert not _tool(mia, "schedule_who_can_cover", date=DAY, team="Front Office")[0]
    monkeypatch.setenv("NEXUS_MCP_AREAS_OFF", "schedule")
    assert "not reachable from an AI assistant right now" in _tool(mia, "schedule_who_can_cover", date=DAY)[1]
    assert "schedule_who_can_cover" not in _listed(mia)


# ── the limits ───────────────────────────────────────────────────────────────
def test_shares_are_150_a_day_and_discards_stay_where_they_were(monkeypatch):
    assert (H.SHARES_DAILY, H.shares_daily(), H.DISCARDS_DAILY, H.discards_daily()) == (150, 150, 10, 10)
    mia = _connect(MIA)
    limits = _tool(mia, "schedule_teams")[1]["limits"]
    assert (limits["sharesADay"], limits["discardsADay"], limits["sharePeople"]) == (150, 10, H.SHARE_PEOPLE)
    with database.SessionLocal() as db:                                                 # 149 shares already today
        db.add(m.AuditLog(timestamp=H._day_start()[:11] + "00:00:01", user_email=MIA, user_role="manager",
                          action=W.DID + "schedule_share", resource_type="nexus-mcp", resource_id="x",
                          details=json.dumps({"n": 149, "area": "schedule"}), ip_address="", module="settings", kind="create"))
        db.commit()
    assert not _share_next(mia, _add(mia, "Maria"))[0]                                  # the 150th
    nxt = _add(mia, "Bo")["shareNext"]                                                  # the draft is made; the share is over the limit
    assert "confirm" not in nxt and "(150 a day, 0 left)" in nxt["whyNoCode"]
    assert nxt["next"].startswith("Nobody has been told, and there is no share preview or code yet.") and "150" not in nxt["next"]
    assert _rows(BO)[0][4] is False
    monkeypatch.setenv("NEXUS_MCP_DISCARDS_DAILY", "1")
    monkeypatch.setenv("NEXUS_MCP_SHARES_DAILY", "500")
    pv = _tool(mia, "schedule_discard_changes", start=DAY, end=DAY)[1]
    assert not _tool(mia, "schedule_discard_changes", start=DAY, end=DAY, confirm=pv["confirm"])[0]
    _add(mia, "Bo")
    assert "today's limit for schedule discards" in _tool(mia, "schedule_discard_changes", start=DAY, end=DAY)[1]


def test_nothing_unshared_is_thrown_away_on_a_day_that_has_passed():
    mia = _connect(MIA)
    past = (TODAY - timedelta(days=3)).isoformat()
    with database.SessionLocal() as db:                                                 # a draft somebody left on a passed day
        db.add(m.ScheduledShift(id="old", employee_email=MARIA, work_date=past, start_hhmm="09:00", end_hhmm="17:00",
                                published=0, created_by=MIA, created_at="", group_id=RIV))
        db.commit()
    _add(mia, "Maria")
    err, said = _tool(mia, "schedule_discard_changes", start=past, end=DAY)
    assert err and f"That discard starts on {H.us(past)}, which has passed" in said and "Start it today" in said
    assert len(_rows(MARIA)) == 2
    pv = _tool(mia, "schedule_discard_changes", start=TODAY.isoformat(), end=DAY)[1]
    assert "Throws away 1 unshared change" in pv["wouldDo"]
    assert not _tool(mia, "schedule_discard_changes", start=TODAY.isoformat(), end=DAY, confirm=pv["confirm"])[0]
    assert [r[1] for r in _rows(MARIA)] == [past]                                       # the passed day is as it was


def test_a_discard_that_moved_after_its_preview_is_previewed_again():
    mia = _connect(MIA)
    _add(mia, "Maria")
    pv = _tool(mia, "schedule_discard_changes", start=DAY, end=DAY)[1]
    _add(mia, "Bo")
    err, again = _tool(mia, "schedule_discard_changes", start=DAY, end=DAY, confirm=pv["confirm"])
    assert not err and again["preview"] and "nothing was thrown away" in again["note"]
    assert "Throws away 2 unshared changes" in again["wouldDo"] and len(_rows()) == 2


# ── the hours and the shift type, as people say them ─────────────────────────
@pytest.mark.parametrize("said,read", [
    ("8:00", "08:00"), ("8am", "08:00"), ("8 AM", "08:00"), ("4pm", "16:00"), ("16:00", "16:00"), ("4:30 pm", "16:30"),
    ("12am", "00:00"), ("12 PM", "12:00"), ("noon", "12:00"), ("8 a.m.", "08:00"), ("16:00:00", "16:00"),
    ("8", "8"), ("13pm", "13pm"), ("25:00", "25:00"), ("morning", "morning")])
def test_a_time_of_day_is_read_when_it_reads_one_way(said, read):
    schema = W.BY_NAME["schedule_change_shift"]["inputSchema"]
    assert ARGS.tidy(schema, {"id": "x", "start": said}) == {"id": "x", "start": read}
    assert ARGS.tidy(W.BY_NAME["schedule_add_shifts"]["inputSchema"],
                     {"shifts": [{"date": "12/31/2026", "end": said}]}) == {"shifts": [{"date": "2026-12-31", "end": read}]}
    assert ARGS.tidy(schema, {"id": "x", "label": said}) == {"id": "x", "label": said}  # only an hour is an hour


def test_hours_as_a_manager_says_them_and_a_night_shift_is_pointed_out():
    mia = _connect(MIA)
    out = _add(mia, "Maria", start="8 AM", end="4:30 pm")
    assert _rows(MARIA)[0][2:4] == ("08:00", "16:30") and "runsOvernight" not in out["shifts"][0]
    for start, end, read in (("10pm", "6am", ("22:00", "06:00")), ("22:00", "06:00", ("22:00", "06:00"))):   # said plainly: a night shift
        out = _add(mia, "Bo", (TODAY + timedelta(days=9 + len(_rows(BO)))).isoformat(), start, end)
        assert _rows(BO)[-1][2:4] == read and "10:00 PM - 6:00 AM" in out["shifts"][0]["shift"]
        assert "ends the next day" in out["shifts"][0]["runsOvernight"] and out["shareNext"]["confirm"]
    out = _add(mia, "Ana", start="8:00", end="11:00")                                   # bare, and no night in it: as written
    assert _rows(ANA)[0][2:4] == ("08:00", "11:00") and "8:00 AM - 11:00 AM" in out["shifts"][0]["shift"]


@pytest.mark.parametrize("start,end,why", [
    ("8:00", "4:00", "8:00 to 4:00 would run overnight, to 4:00 AM the next day. Say 4:00 PM (or 16:00) if you meant the afternoon."),
    ("9:00", "5:30", "9:00 to 5:30 would run overnight, to 5:30 AM the next day. Say 5:30 PM (or 17:30) if you meant the afternoon."),
    ("08:00", "4:00", "8:00 AM to 4:00 would run overnight, to 4:00 AM the next day. Say 4:00 PM (or 16:00)"),
    ("8am", "4:00", "Say 4:00 PM (or 16:00) if you meant the afternoon."),
    ("10:00", "06:00", "10:00 to 6:00 AM would run overnight, to 6:00 AM the next day. Say 10:00 PM (or 22:00) if it starts in the evening."),
    ("13:00", "12:30", "1:00 PM to 12:30 would run overnight, to 12:30 PM the next day.")])
def test_eight_to_four_with_no_am_or_pm_is_refused_before_anything_is_drafted(start, end, why):
    """12/29/2026: it was made as a 20-hour shift, 8:00 AM to 4:00 AM, and offered for sharing with a code."""
    mia = _connect(MIA)
    err, said = _tool(mia, "schedule_add_shifts", shifts=[{"person": "Bo", "date": DAY, "start": "09:00", "end": "17:00"},
                                                          {"person": "Maria", "date": DAY, "start": start, "end": end}])
    assert err and said.startswith("Shift 2: ") and why in said, said
    assert "For a shift that does run overnight, send both times with AM or PM" in said
    assert _rows() == [] and _bells() == 0                                              # not even the good one, and no code


def test_a_bare_time_is_not_made_a_night_shift_by_a_change_or_weighed_as_one():
    mia = _connect(MIA)
    sid = _add(mia, "Maria", start="8am", end="noon")["shifts"][0]["id"]
    err, said = _tool(mia, "schedule_change_shift", id=sid, end="4:00")
    assert err and "8:00 AM to 4:00 would run overnight" in said and "Say 4:00 PM (or 16:00)" in said
    assert _rows(MARIA)[0][2:4] == ("08:00", "12:00")
    err, got = _tool(mia, "schedule_change_shift", id=sid, end="4pm")
    assert not err and _rows(MARIA)[0][2:4] == ("08:00", "16:00") and "runsOvernight" not in got
    err, got = _tool(mia, "schedule_change_shift", id=sid, start="20:00", end="04:00")   # plainly 24-hour: a night shift
    assert not err and "ends the next day" in got["runsOvernight"]
    err, said = _tool(mia, "schedule_who_can_cover", date=DAY2, start="8:00", end="4:00")
    assert err and "8:00 to 4:00 would run overnight" in said


@pytest.mark.parametrize("said,read", [("12am", "00:00"), ("12pm", "12:00"), ("noon", "12:00"), ("midnight", "00:00"),
                                       ("8.30pm", "20:30"), ("12:30am", "00:30"), ("0:30", "00:30"), ("08:00", "08:00")])
def test_a_time_that_says_what_it_is_is_taken_at_its_word(said, read):
    got = ARGS.tidy(W.BY_NAME["schedule_change_shift"]["inputSchema"], {"id": "x", "start": said})["start"]
    assert got == read and ARGS.said_bare(got) == "" and W.check_args("schedule_change_shift", {"id": "x", "start": got}) == ""


@pytest.mark.parametrize("said", ["8:00", "4:00", "10:30", "12:00"])
def test_a_bare_oclock_is_read_as_written_and_remembers_how_it_was_written(said):
    got = ARGS.tidy(W.BY_NAME["schedule_change_shift"]["inputSchema"], {"id": "x", "start": said})["start"]
    assert got == said.zfill(5) and ARGS.said_bare(got) == said and json.dumps({"start": got}) == json.dumps({"start": said.zfill(5)})
    assert ARGS.tidy(W.BY_NAME["schedule_change_shift"]["inputSchema"], {"id": "x", "start": got})["start"] is got   # twice is once


@pytest.mark.parametrize("said", ["24:00", "8.30", "0800", "8", "13:00 pm", "8a", "16h", "4:5", "12:60pm"])
def test_a_time_that_does_not_read_one_way_is_refused_in_words(said):
    args = ARGS.tidy(W.BY_NAME["schedule_change_shift"]["inputSchema"], {"id": "x", "start": said})
    assert args["start"] == said
    assert "start must be a time of day with its AM or PM, like 8am or 4:30 PM, or 24-hour like 08:00 or 16:30" \
        in W.check_args("schedule_change_shift", args)
    hours = _listed(_connect(MIA))["schedule_change_shift"]["inputSchema"]["properties"]["start"]["description"]
    assert "Always send it with AM or PM" in hours and "refused when the shift would then run overnight" in hours


def test_a_shift_type_by_part_of_its_name_and_two_of_a_name_are_told_apart():
    with database.SessionLocal() as db:
        db.add_all([m.HrEntity(id="co-a", name="Greens Storage"),
                    m.Shift(id="s-eve", name="Evening Close", code="EVE", start_hhmm="14:00", end_hhmm="22:00"),
                    m.Shift(id="s-day-a", name="Day", code="D8", start_hhmm="08:00", end_hhmm="16:00", company_id="co-a")])
        db.query(m.NexusEmployee).filter(m.NexusEmployee.work_email.in_([MIA, MARIA])).update({"company": "co-a"},
                                                                                             synchronize_session=False)
        db.commit()
    mia = _connect(MIA)
    types = {t["id"]: t for t in _tool(mia, "schedule_teams")[1]["shiftTypes"]}
    assert (types["s-day"]["company"], types["s-day-a"]["company"]) == ("Every company", "Greens Storage")
    assert not _tool(mia, "schedule_add_shifts", shifts=[{"person": "Maria", "date": DAY, "shift_type": "evening"}])[0]
    assert _rows(MARIA)[0][2:4] == ("14:00", "22:00")
    err, said = _tool(mia, "schedule_add_shifts", shifts=[{"person": "Maria", "date": DAY2, "shift_type": "Day"}])
    assert err and "\"Day\" could be more than one shift type" in said
    assert "Day [DAY] (Every company, id s-day)" in said and "Day [D8] (Greens Storage, id s-day-a)" in said
    assert not _tool(mia, "schedule_add_shifts", shifts=[{"person": "Maria", "date": DAY2, "shift_type": "s-day-a"}])[0]
    assert (MARIA, DAY2, "08:00", "16:00", False, "", 0) in _rows(MARIA)
    err, said = _tool(mia, "schedule_add_shifts", shifts=[{"person": "Bo", "date": DAY2, "shift_type": "Graveyard"}])
    assert err and "\"Graveyard\" is not a shift type. The shift types are:" in said and "Evening Close [EVE]" in said


# ── the rest ─────────────────────────────────────────────────────────────────
def test_how_long_an_ask_has_waited_is_counted_on_the_companys_day(monkeypatch):
    from datetime import date
    monkeypatch.setattr(H, "today", lambda: date(2026, 12, 29))                         # 9 PM Pacific: already 12/30 in UTC
    assert A._waited({"createdAt": "2026-12-27T18:00:00"}) == 2
    assert A._waited({"createdAt": "2026-12-30T04:30:00"}) == 0 and A._waited({"createdAt": ""}) == 0


def test_fill_a_shift_is_a_ready_made_command_for_whoever_may_change_the_planner():
    names = {p["name"] for p in _rpc(_connect(MIA), "prompts/list").json()["result"]["prompts"]}
    assert "fill_a_shift" in names
    assert "fill_a_shift" not in {p["name"] for p in _rpc(_connect(SEJ), "prompts/list").json()["result"]["prompts"]}
    assert "fill_a_shift" not in {p["name"] for p in _rpc(_connect(MIA, can_write=False), "prompts/list").json()["result"]["prompts"]}
    text = _rpc(_connect(MIA), "prompts/get", {"name": "fill_a_shift", "arguments": {"shift": "Maria, Friday 8 to 4 at Riverside"}}
                ).json()["result"]["messages"][0]["content"]["text"]
    assert "Maria, Friday 8 to 4 at Riverside" in text and "shareNext" in text and "Only after my yes" in text
    assert "\u2014" not in text


# ── the second review (12/29/2026) ───────────────────────────────────────────
def _shared_monday(mia, **more):
    out = _add(mia, "Maria", start="8am", end="4pm", **more)
    assert not _share_next(mia, out)[0]
    return out["shifts"][0]["id"]


def test_a_shift_moved_back_home_says_so_and_every_undo_after_it_still_works():
    mia = _connect(MIA)
    _add(mia, "Bo", date=DAY2)                                          # an earlier draft of hers
    sid = _shared_monday(mia)
    away = _tool(mia, "schedule_change_shift", id=sid, move_to_date=DAY2)[1]
    err, back = _tool(mia, "schedule_change_shift", id=away["id"], move_to_date=DAY)
    assert not err and "back to" in back["summary"] and "nothing left to share" in back["summary"]
    assert "as a draft" not in back["summary"] and "shareNext" not in back
    assert _rows(MARIA) == [(MARIA, DAY, "08:00", "16:00", True, "", 0)]
    assert _tool(mia, "undo_last")[1]["done"]                           # away again: a draft there, the old one waiting to go
    assert sorted((r[1], r[4]) for r in _rows(MARIA)) == [(DAY, True), (DAY2, False)]
    assert _tool(mia, "undo_last")[1]["done"]                           # and never moved at all
    assert _rows(MARIA) == [(MARIA, DAY, "08:00", "16:00", True, "", 0)]


def test_a_preview_shows_the_activities_the_worker_will_read():
    mia = _connect(MIA)
    out = _add(mia, "Maria", start="8am", end="4pm")
    _set(out["shifts"][0]["id"], activities_json=json.dumps(
        [{"start": "09:00", "end": "10:00", "label": "Gate check", "paid": True},
         {"start": "12:00", "end": "12:30", "label": "Lunch", "paid": False}]))
    err, p = _tool(mia, "schedule_share", start=DAY, end=DAY, people=["Maria"])
    assert not err and "activities: Gate check 9:00 AM - 10:00 AM, Lunch 12:00 PM - 12:30 PM (unpaid)" in p["wouldDo"]


def test_a_draft_an_undo_makes_again_keeps_the_name_of_whoever_made_it():
    mia = _connect(MIA)
    sid = _add(mia, "Maria")["shifts"][0]["id"]
    _set(sid, created_by=NEIL)
    assert not _tool(mia, "schedule_remove_shifts", ids=[sid])[0]
    assert _tool(mia, "undo_last")[1]["done"]
    with database.SessionLocal() as db:
        assert [r.created_by for r in db.query(m.ScheduledShift).all()] == [NEIL]
    assert _tool(mia, "undo_last")[1]["done"] and _rows() == []         # the add before it, though the shift has a new id
