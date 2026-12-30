"""A person's own time off on the Nexus MCP server (Neil, 12/26/2026;
nexus_mcp_timeoff.py).

Real people, a manager line and requests in a throwaway SQLite: a request is
previewed and writes nothing, then files exactly one request for the caller
that their manager hears about; what is refused (a reason the form does not
offer, protected leave, a day that has passed, self-service off, a request
made meanwhile, the daily limit); and my_time_off is the caller's own only."""
import json
import os
import re
import tempfile
from datetime import timedelta
from pathlib import Path

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"

import pytest  # noqa: E402
from fastapi import BackgroundTasks, HTTPException  # noqa: E402

import auth  # noqa: E402
import cache  # noqa: E402
import database  # noqa: E402
import models as m  # noqa: E402
import nexus_mcp_areas as H  # noqa: E402
import nexus_mcp_timeoff as TO  # noqa: E402
import nexus_mcp_write as W  # noqa: E402
from routers import timeclock  # noqa: E402

NEIL, MIA, ANA, BO, CAL = (f"{n}@greensglobal.com" for n in ("neil", "mia", "ana", "bo", "cal"))
TODAY = H.today()
DAY, DAY2, DAY3 = ((TODAY + timedelta(days=n)).isoformat() for n in (7, 8, 9))
US = (TODAY + timedelta(days=7)).strftime("%m/%d/%Y")
NAME = "request_time_off"


@pytest.fixture(autouse=True)
def _world(monkeypatch):
    assert str(database.engine.url) == os.environ["DATABASE_URL"] == f"sqlite:///{_tmp.name}"   # never anyone else's tables
    m.Base.metadata.drop_all(bind=database.engine)
    m.Base.metadata.create_all(bind=database.engine)
    monkeypatch.delenv("NEXUS_MCP_AREAS_OFF", raising=False)
    monkeypatch.setattr(auth, "_grants_for", lambda email, db: {})
    cache.module_grants.invalidate()
    auth.invalidate_role_cache()
    # Neil > Mia > Ana and Bo. Cal's company (c2) has self-service requests switched off.
    people = [(NEIL, "", "owner", ""), (MIA, NEIL, "manager", ""), (ANA, MIA, "", ""), (BO, MIA, "", ""), (CAL, MIA, "", "c2")]
    with database.SessionLocal() as db:
        for i, (e, boss, role, company) in enumerate(people):
            db.add(m.NexusEmployee(id=str(i), first_name=e.split("@")[0].title(), last_name="Lee", work_email=e,
                                   manager_email=boss, status="active", identity_type="internal", deleted_at="",
                                   department="Operations", company=company))
            if role:
                db.add(m.NexusRole(email=e, role=role, assigned_by="test"))
        db.add(m.NexusSetting(key="shift_requests_config:c2", value=json.dumps({"timeOffRequests": False})))
        db.commit()
    yield


def _user(email):
    return {"email": email, "role": "employee", "level": 1}


def _ask(email, go=False, state="", **args):
    with database.SessionLocal() as db:
        return TO.request_time_off(args, _user(email), db, BackgroundTasks(), go, **({"state": state} if go else {}))


def _file(email, **args):
    """Preview, then confirm with the print the preview's code carries (what nexus_mcp_write.call hands on)."""
    pv = _ask(email, **args)
    return _ask(email, go=True, state=W.read_code(pv["confirm"], email, NAME, args)["s"], **args)


def _refused(email, go=False, state="", **args):
    with pytest.raises(HTTPException) as e:
        _ask(email, go=go, state=state, **args)
    return e.value.status_code, str(e.value.detail)


def _requests(email=None):
    with database.SessionLocal() as db:
        q = db.query(m.TimeOffRequest)
        return (q.filter(m.TimeOffRequest.employee_email == email) if email else q).all()


def _bells(email):
    with database.SessionLocal() as db:
        return db.query(m.NexusNotification).filter(m.NexusNotification.recipient == email).all()


def _seed(email, rid, **kw):
    row = dict(id=rid, employee_email=email, type="vacation", start_date=DAY, end_date=DAY, status="pending",
               created_at="2026-12-20T10:00:00", note="")
    with database.SessionLocal() as db:
        db.add(m.TimeOffRequest(**{**row, **kw}))
        db.commit()


def test_a_request_previews_first_then_files_one_the_manager_hears_about():
    args = dict(type="Vacation", start=DAY, note="Family trip, back Monday")
    pv = _ask(ANA, **args)
    assert pv["preview"] and pv["confirm"] and not _requests() and not _bells(MIA)        # nothing written, nobody told
    said = pv["wouldDo"]
    assert "Requests Vacation time off for you" in said and US in said and DAY not in said   # the day as people read it
    assert "It goes to Mia Lee to decide" in said and "Mia Lee and Neil Lee" in said         # the manager, and theirs
    assert '"Family trip, back Monday"' in said and "cancel it in Workday > Time Off" in said

    out = _ask(ANA, go=True, state=W.read_code(pv["confirm"], ANA, NAME, args)["s"], **args)
    assert out["done"] and "undo" not in out and US in out["summary"] and "Mia Lee" in out["summary"]
    (row,) = _requests()
    assert (row.employee_email, row.type, row.start_date, row.end_date, row.status) == (ANA, "vacation", DAY, DAY, "pending")
    assert row.id == out["id"] and row.note == f"Family trip, back Monday {W.MARK}" and not row.confidential
    assert not row.approver and not row.leave_kind                                         # nothing here approves anything
    (bell,) = _bells(MIA)
    assert bell.title == "Time-Off Request" and bell.ref_id == row.id and "Ana Lee requested vacation" in bell.body
    assert len(_bells(NEIL)) == 1 and not _bells(ANA) and not _bells(BO)                    # the manager's manager too
    with database.SessionLocal() as db:
        (log,) = db.query(m.AuditLog).filter(m.AuditLog.action == W.DID + NAME).all()
        assert log.user_email == ANA and json.loads(log.details) == {"n": 1, "undo": None, "area": H.APPROVALS}
        assert W.used_today(db, ANA) == 0                                                  # its own limit, not the 100 a day


def test_part_of_a_day_and_several_days_follow_the_forms_rules():
    out = _file(BO, type="medical appointment", start=DAY, start_time="09:00", end_time="11:30")
    assert "(9:00 AM - 11:30 AM)" in out["summary"]
    (row,) = _requests(BO)
    assert (row.type, row.start_time, row.end_time, row.note) == ("Medical Appointment", "09:00", "11:30", "")
    assert "3 days" in _ask(BO, type="sick", start=DAY2, end=(TODAY + timedelta(days=10)).isoformat())["wouldDo"]
    assert "same day" in _refused(BO, type="sick", start=DAY2, end=DAY3, start_time="09:00", end_time="10:00")[1]
    assert "after the start time" in _refused(BO, type="sick", start=DAY2, start_time="10:00", end_time="09:00")[1]
    assert "end date is before" in _refused(BO, type="sick", start=DAY2, end=DAY)[1]
    assert len(_requests()) == 1


def test_a_reason_the_form_does_not_offer_is_refused_with_the_list():
    for asked in ("Jury Duty", "Holiday", "other", "1/2 Day"):       # a company's own reasons are a manager's to use
        code, said = _refused(ANA, type=asked, start=DAY)
        assert code == 422 and "Pick one of: Personal, Sick, Vacation, Medical Appointment" in said, said
    assert not _requests()
    # The same four the form itself offers (frontend/src/lib/timeOffReasons.js).
    src = (Path(__file__).resolve().parent.parent / "frontend" / "src" / "lib" / "timeOffReasons.js").read_text()
    form = re.findall(r"\['([^']+)',\s*'[^']+'\]", src.split("REQUEST_TIMEOFF_TYPES = [")[1].split("];")[0])
    assert form == list(TO._types().values())


def test_protected_leave_and_a_day_that_has_passed_are_requested_in_nexus():
    for asked in ("Bereavement", "reproductive_loss", "Reproductive Loss"):
        assert _refused(ANA, type=asked, start=DAY) == (403, TO.PROTECTED)
    code, said = _refused(ANA, type="sick", start=(TODAY - timedelta(days=1)).isoformat())
    assert code == 422 and "has passed" in said and "Request for a Past Date" in said
    assert not _requests()


def test_a_day_has_passed_by_the_persons_own_clock(monkeypatch):
    """12/28/2026: 9:30 AM on 01/05 in India is still 01/04 in California, so an India yesterday went through."""
    import item_due
    from datetime import date, datetime, timezone
    now, real = datetime(2027, 1, 5, 4, 0, tzinfo=timezone.utc), item_due.local_today
    monkeypatch.setattr(item_due, "local_today", lambda tz="", n=None: real(tz, now))
    monkeypatch.setattr(H, "today", lambda: date(2027, 1, 4))
    with database.SessionLocal() as db:
        db.query(m.NexusEmployee).filter(m.NexusEmployee.work_email == BO).update({"company": "in"})
        db.add(m.NexusSetting(key="shift_requests_config:in", value=json.dumps({"timeZone": "Asia/Kolkata"})))
        db.commit()
    code, said = _refused(BO, type="sick", start="2027-01-04")
    assert code == 422 and "Mon 01/04/2027 has passed" in said
    assert _ask(BO, type="sick", start="2027-01-05")["preview"] and _ask(ANA, type="sick", start="2027-01-04")["preview"]


def test_self_service_off_refuses_and_hides_the_tools(monkeypatch):
    assert _refused(CAL, type="vacation", start=DAY) == (403, TO.OFF)
    names = TO.READS | TO.WRITES | {"my_work"}
    with database.SessionLocal() as db:
        assert TO.hidden(names, _user(CAL), db) == TO.WRITES                       # asking is hidden; their own time off is still read
        assert TO.hidden(names, _user(ANA), db) == set()
        assert TO.my_time_off({}, _user(CAL), db)["canRequestFromHere"] is False
        monkeypatch.setenv("NEXUS_MCP_AREAS_OFF", "approvals")       # the area's own switch takes both away
        assert TO.hidden(names, _user(ANA), db) == TO.READS | TO.WRITES
        with pytest.raises(HTTPException) as e:
            TO.my_time_off({}, _user(ANA), db)
        assert e.value.detail == H.OFF_SAYS[H.APPROVALS]
    assert _refused(ANA, type="vacation", start=DAY) == (403, H.OFF_SAYS[H.APPROVALS])
    assert not _requests()


def test_a_request_made_after_the_preview_stops_the_confirm():
    args = dict(type="vacation", start=DAY, end=DAY2)
    state = W.read_code(_ask(ANA, **args)["confirm"], ANA, NAME, args)["s"]
    _seed(ANA, "meanwhile", start_date=DAY2, end_date=DAY3)          # filed in Nexus while the preview waited
    code, said = _refused(ANA, go=True, state=state, **args)
    assert code == 409 and "changed after the preview" in said
    assert [r.id for r in _requests()] == ["meanwhile"] and not _bells(MIA)
    code, said = _refused(ANA, **args)                               # and a new preview says why it cannot be asked
    assert code == 409 and "already have time off pending or approved" in said
    _seed(BO, "bos", start_date=DAY, end_date=DAY3)                  # somebody else's days never stand in the way
    assert _ask(ANA, type="vacation", start=DAY, end=DAY)["preview"]


def test_the_daily_limit(monkeypatch):
    monkeypatch.setattr(TO, "REQUESTS_DAILY", 2)
    assert _file(ANA, type="vacation", start=DAY)["done"] and _file(ANA, type="sick", start=DAY2)["done"]
    code, said = _refused(ANA, type="personal", start=DAY3)
    assert code == 429 and "today's limit for time off requests" in said and "(2 a day, 0 left)" in said
    assert _file(BO, type="personal", start=DAY3)["done"]            # counted per person
    assert len(_requests(ANA)) == 2 and len(_requests(BO)) == 1


def test_my_time_off_is_the_callers_own():
    old = (TODAY - timedelta(days=90)).isoformat()
    _seed(ANA, "a1", note="Dentist, do not share")
    _seed(ANA, "a2", type="sick", start_date=DAY2, end_date=DAY2, start_time="13:00", end_time="15:00", status="rejected",
          decide_note="We are short that week")
    _seed(ANA, "a3", start_date=old, end_date=old, status="approved")
    _seed(ANA, "a4", type="personal", start_date=DAY3, end_date=DAY3, status="cancelled")
    _seed(BO, "b1", type="sick", start_date=DAY, end_date=DAY3, note="Bo's own business")
    with database.SessionLocal() as db:
        got = TO.my_time_off({}, _user(ANA), db)
    assert got["requests"] == [
        {"type": "Vacation", "start": DAY, "end": DAY, "wholeDay": True, "state": "pending"},
        {"type": "Sick", "start": DAY2, "end": DAY2, "wholeDay": False, "hours": "1:00 PM - 3:00 PM", "state": "declined"},
        {"type": "Personal", "start": DAY3, "end": DAY3, "wholeDay": True, "state": "cancelled"}]
    assert got["balances"] == [] and got["canRequestFromHere"] is True       # no balances until HR sets them up
    assert got["reasons"] == ["Personal", "Sick", "Vacation", "Medical Appointment"]
    text = json.dumps(got)
    assert "Dentist" not in text and "short that week" not in text and "Bo" not in text and BO not in text


def test_balances_read_as_workday_shows_them(monkeypatch):
    import leave_balances
    bal = {"live": True, "benefitExempt": False, "policy": {"unit": "hours", "hoursPerDay": 8},
           "vacation": {"method": "per_hour", "available": 40.5, "upcoming": 8, "pending": 4},
           "sick": {"method": "none", "available": 0, "upcoming": 0, "pending": 0},
           "extraTypes": [{"id": "jury", "name": "Jury Duty", "method": "tracked_only"},
                          {"id": "float", "name": "Floating Holiday", "method": "lump", "available": 0}]}
    seen = []
    monkeypatch.setattr(leave_balances, "balances", lambda db, email, **kw: seen.append(email) or bal)
    with database.SessionLocal() as db:
        assert TO._balances(db, ANA) == [{"name": "Vacation", "left": "32h 30m", "waitingForApproval": "4h"},
                                         {"name": "Jury Duty", "left": "As taken"}]
        bal["policy"]["unit"] = "days"
        assert TO._balances(db, ANA)[0] == {"name": "Vacation", "left": "4.06 days", "waitingForApproval": "0.5 days"}
        bal["benefitExempt"] = True
        assert TO._balances(db, ANA) == []
    assert set(seen) == {ANA}                                                # the caller's own, nobody else's


def test_wired_into_the_confirm_machinery(monkeypatch):
    """As nexus_mcp_write will hold it once wired: the code is used once, and a stale one files nothing."""
    monkeypatch.setitem(W._CONFIRMED, NAME, TO.request_time_off)
    monkeypatch.setattr(W, "_OWN_LIMITS", W._OWN_LIMITS | TO.WRITES)
    tool = TO.WRITE_TOOLS[0]
    assert tool["level"] == 2 and "confirm" in tool["inputSchema"]["properties"] and "preview" in tool["description"]
    assert W._bad_args(tool["inputSchema"], {"type": "sick", "start": DAY, "start_time": "09:00", "end_time": "10:00"}) == ""
    assert "start must be" in W._bad_args(tool["inputSchema"], {"type": "sick", "start": "01/05/2027"})
    assert "Unknown argument" in W._bad_args(tool["inputSchema"], {"type": "sick", "start": DAY, "confidential": True})
    assert "Unknown argument" in W._bad_args(tool["inputSchema"], {"type": "sick", "start": DAY, "employee_email": BO})
    args = dict(type="sick", start=DAY)
    with database.SessionLocal() as db:
        pv = W.call(NAME, dict(args), _user(ANA), db, BackgroundTasks())
        assert pv["preview"] and not _requests()
        out = W.call(NAME, {**args, "confirm": pv["confirm"]}, _user(ANA), db, BackgroundTasks())
        assert out["done"] and len(_requests(ANA)) == 1
        with pytest.raises(HTTPException) as e:                              # the code is used once
            W.call(NAME, {**args, "confirm": pv["confirm"]}, _user(ANA), db, BackgroundTasks())
        assert "already used" in str(e.value.detail)
        with pytest.raises(HTTPException):                                   # nobody confirms with another person's code
            W.call(NAME, {**args, "confirm": pv["confirm"]}, _user(BO), db, BackgroundTasks())
        other = dict(type="vacation", start=DAY2)
        pv2 = W.call(NAME, dict(other), _user(ANA), db, BackgroundTasks())
        _seed(ANA, "meanwhile", start_date=DAY2, end_date=DAY2)
        with pytest.raises(HTTPException) as e:
            W.call(NAME, {**other, "confirm": pv2["confirm"]}, _user(ANA), db, BackgroundTasks())
        assert "changed after the preview" in str(e.value.detail)
    assert sorted(r.id for r in _requests(ANA) if r.start_date == DAY2) == ["meanwhile"] and not _requests(BO)
    assert timeclock.TIMEOFF_TYPES[:3] == ("vacation", "sick", "personal")   # the built-in keys the form stores


# ── a time of day, as people say it (12/29/2026) ─────────────────────────────
def test_part_of_a_day_is_read_as_the_schedule_reads_hours_and_shown_before_the_yes():
    """nexus_mcp_args.tidy reads 1pm and 4:30 PM for every tool whose hour has the HOUR pattern - this one too. A bare
    1:00 is read as written, the morning, and the preview says "1:00 AM" before the person says yes."""
    import nexus_mcp_args as ARGS
    schema = W.BY_NAME[NAME]["inputSchema"]
    assert TO._TIME["pattern"] == ARGS.HOUR                                             # the one pattern: the one reading
    said = ARGS.tidy(schema, {"type": "sick", "start": DAY, "start_time": "1pm", "end_time": "4:30 PM"})
    assert (said["start_time"], said["end_time"]) == ("13:00", "16:30") and W._bad_args(schema, said) == ""
    assert "(1:00 PM - 4:30 PM)" in _ask(BO, **said)["wouldDo"]
    bare = ARGS.tidy(schema, {"type": "sick", "start": DAY2, "start_time": "1:00", "end_time": "5:00"})
    assert (bare["start_time"], bare["end_time"]) == ("01:00", "05:00") and W._bad_args(schema, bare) == ""
    pv = _ask(BO, **bare)
    assert "(1:00 AM - 5:00 AM)" in pv["wouldDo"] and _requests(BO) == []               # shown as the morning; nothing asked yet
    # "9 to 5" with no AM or PM would end before it starts: the form's own rule refuses it.
    nine = ARGS.tidy(schema, {"type": "sick", "start": DAY3, "start_time": "9:00", "end_time": "5:00"})
    assert "after the start time" in _refused(BO, **nine)[1]
    for wrong in ("1", "1.30", "0100", "25:00"):
        left = ARGS.tidy(schema, {"type": "sick", "start": DAY, "start_time": wrong, "end_time": "17:00"})
        assert left["start_time"] == wrong and "start_time must be" in W._bad_args(schema, left)
