"""Marking people out and fixing their Time Sheets through the Nexus MCP
(Neil, 12/31/2026; nexus_mcp_time.py, time_off_marks.py).

Real people and punches in a throwaway SQLite: every change is previewed, needs
its code, goes through the Time Sheet's own route and tells the employee; only
a person's manager or HR may, never for themselves; a card that changed
meanwhile stops the code; Did Not Show never excuses attendance."""
import os
import tempfile
from datetime import datetime, timedelta, timezone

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
import nexus_mcp_time as TM  # noqa: E402
import nexus_mcp_write as W  # noqa: E402
import shift_attendance  # noqa: E402
import time_off_marks  # noqa: E402
from routers import timeclock  # noqa: E402

NEIL, MIA, ANA, ANN, BO = (f"{n}@greensglobal.com" for n in ("neil", "mia", "ana", "ann", "bo"))
TODAY = H.today()
YDAY = TODAY - timedelta(days=1)
# A shift left open "yesterday" is still running in the first hours after midnight
# (the 16-hour rule), so these failed every night until morning. Two days ago it never is.
LEFT_OPEN = TODAY - timedelta(days=2)
WHY = "Forgot to clock out"


@pytest.fixture(autouse=True)
def _world(monkeypatch):
    assert str(database.engine.url) == os.environ["DATABASE_URL"] == f"sqlite:///{_tmp.name}"
    m.Base.metadata.drop_all(bind=database.engine)
    m.Base.metadata.create_all(bind=database.engine)
    monkeypatch.delenv("NEXUS_MCP_AREAS_OFF", raising=False)
    monkeypatch.setattr(auth, "_grants_for", lambda email, db: {})
    cache.module_grants.invalidate()
    auth.invalidate_role_cache()
    # Neil > Mia > Ana Lee and Ann Ray. Bo reports to Neil.
    with database.SessionLocal() as db:
        for i, (e, last, boss, role) in enumerate([(NEIL, "Lee", "", "owner"), (MIA, "Lee", NEIL, "manager"),
                                                   (ANA, "Lee", MIA, ""), (ANN, "Ray", MIA, ""), (BO, "Lee", NEIL, "")]):
            db.add(m.NexusEmployee(id=str(i), first_name=e.split("@")[0].title(), last_name=last, work_email=e,
                                   manager_email=boss, status="active", identity_type="internal", deleted_at=""))
            if role:
                db.add(m.NexusRole(email=e, role=role, assigned_by="test"))
        db.commit()
    yield


def _at(d, hhmm):
    return TM._utc(d, hhmm, TM.ZoneInfo("America/Los_Angeles"))


def _punch(email, d, kind, hhmm, on=None):
    at, off = _at(d, hhmm)
    with database.SessionLocal() as db:
        pid = f"{email[:3]}-{kind}-{d}-{hhmm}"
        db.add(m.TimePunch(id=pid, employee_email=email, kind=kind, at=at, tz_offset_min=off, voided=0,
                           local_date=(on or d).isoformat(), source="web", geo_status="no_location", created_at=at))
        db.commit()
    return pid


def _user(email):
    level = {NEIL: 5, MIA: 3}.get(email, 1)
    return {"email": email, "role": {5: "owner", 3: "manager"}.get(level, "employee"), "level": level}


def _run(tool, who=MIA, go=False, state="", **args):
    with database.SessionLocal() as db:
        return TM.CONFIRMED[tool](args, _user(who), db, BackgroundTasks(), go, **({"state": state} if go else {}))


def _do(tool, who=MIA, **args):
    pv = _run(tool, who, **args)
    assert pv["preview"]
    return pv["wouldDo"], _run(tool, who, go=True, state=W.read_code(pv["confirm"], who, tool, args)["s"], **args)


def _no(tool, who=MIA, go=False, state="", **args):
    with pytest.raises(HTTPException) as e:
        _run(tool, who, go=go, state=state, **args)
    return e.value.status_code, str(e.value.detail)


def _read(who=MIA, **args):
    with database.SessionLocal() as db:
        return TM.time_sheet(args, _user(who), db)


def _rows(model, **by):
    with database.SessionLocal() as db:
        return db.query(model).filter_by(**by).all()


def _told(email):
    return [n.title for n in _rows(m.NexusNotification, recipient=email)]


# ── marking out ──────────────────────────────────────────────────────────────
def test_did_not_show_today_by_first_name_shows_on_the_time_sheet():
    said, out = _do("mark_out", person="Ana", reason="did_not_show")
    assert "Did Not Show" in said and "no-show" in said
    row, = _rows(m.TimeOffRequest, employee_email=ANA)
    assert (row.type, row.status, row.approver, row.start_date) == ("Did Not Show", "approved", MIA, TODAY.isoformat())
    assert out["done"] and "You Were Marked Out" in _told(ANA)
    assert not _rows(m.TimePunch, employee_email=ANA)                         # it never pays
    day, = _read(person="Ana")["days"]
    assert (day["date"], day["markedOut"]) == (TODAY.isoformat(), "Did Not Show")
    assert _read(ANA)["days"][0]["markedOut"] == "Did Not Show"               # on their own card too


def test_a_preview_changes_nothing():
    _run("mark_out", person=ANA, reason="sick")
    assert not _rows(m.TimeOffRequest) and not _told(ANA)


def test_sick_with_a_note_and_part_of_a_day():
    _do("mark_out", person=ANA, reason="sick", start=YDAY.isoformat(), start_time="13:00", end_time="17:00", note="Called at 12")
    row, = _rows(m.TimeOffRequest)
    assert row.type == "sick" and row.note.startswith("Called at 12") and row.confidential == 1
    assert _read(person=ANA)["days"][0]["markedOut"] == "Sick, 1:00 PM - 5:00 PM"


def test_did_not_show_does_not_excuse_attendance_and_sick_does():
    _do("mark_out", person=ANA, reason="did_not_show")
    _do("mark_out", person=ANN, reason="sick")
    iso = TODAY.isoformat()
    with database.SessionLocal() as db:
        assert shift_attendance._leave_dates(db, [ANA, ANN], iso, iso) == {(ANA, iso), (ANN, iso)}     # no more alerts
        assert shift_attendance._leave_dates(db, [ANA, ANN], iso, iso, no_shows=False) == {(ANN, iso)}


def test_did_not_show_is_refused_ahead_after_a_clock_in_and_as_a_request():
    ahead = (TODAY + timedelta(days=2)).isoformat()
    assert _no("mark_out", person=ANA, reason="did_not_show", start=ahead)[0] == 422
    _punch(ANA, YDAY, "in", "08:00")
    assert "clocked in" in _no("mark_out", person=ANA, reason="did_not_show", start=YDAY.isoformat())[1]
    with database.SessionLocal() as db, pytest.raises(HTTPException) as e:
        timeclock.request_timeoff(timeclock.TimeOffIn(type="Did Not Show", start_date=ahead, end_date=ahead), user=_user(ANA), db=db)
    assert e.value.status_code == 400
    with database.SessionLocal() as db, pytest.raises(HTTPException):
        timeclock.request_timeoff_on_behalf(timeclock.TimeOffOnBehalfIn(
            employee_email=ANA, type="did not show", start_date=ahead, end_date=ahead), user=_user(MIA), db=db)


def test_a_mark_out_is_taken_back_and_a_request_is_not():
    _do("mark_out", person=ANA, reason="sick")
    _do("undo_mark_out", person=ANA, date=TODAY.isoformat())
    assert _rows(m.TimeOffRequest)[0].status == "cancelled"
    _do("mark_out", person=ANN, reason="did_not_show", start=YDAY.isoformat())          # a day that has passed too
    _do("undo_mark_out", person=ANN, date=YDAY.isoformat())
    assert _rows(m.TimeOffRequest, employee_email=ANN)[0].status == "cancelled" and "markedOut" not in str(_read(person=ANN))
    with database.SessionLocal() as db:
        db.add(m.TimeOffRequest(id="own", employee_email=ANA, type="vacation", start_date=TODAY.isoformat(),
                                end_date=TODAY.isoformat(), status="approved", approver=MIA, created_at="x"))
        db.commit()
    assert "change that in Nexus" in _no("undo_mark_out", person=ANA, date=TODAY.isoformat())[1]


# ── who may ──────────────────────────────────────────────────────────────────
def test_only_their_own_people_never_themselves_and_an_employee_sees_only_reads():
    assert _no("mark_out", person=BO, reason="sick")[0] == 403
    assert _no("mark_out", person=MIA, reason="sick")[0] == 403
    assert _no("mark_out", ANA, person=ANN, reason="sick")[0] == 403
    names = TM.READS | TM.WRITES
    with database.SessionLocal() as db:
        assert TM.hidden(names, _user(ANA), db) == TM.WRITES and TM.hidden(names, _user(MIA), db) == set()
        with pytest.raises(HTTPException):
            TM.time_sheet({"person": ANN}, _user(ANA), db)
    pid = _punch(BO, YDAY, "in", "08:00")
    assert _no("time_sheet_fix", punch_id=pid, time="09:00", why=WHY)[0] == 404


def test_a_name_that_fits_two_people_is_asked_about():
    assert "more than one" in _no("mark_out", person="An", reason="sick")[1]


def test_the_area_switch_turns_it_all_off(monkeypatch):
    monkeypatch.setenv("NEXUS_MCP_AREAS_OFF", "time")
    with database.SessionLocal() as db:
        assert TM.hidden(TM.READS | TM.WRITES, _user(MIA), db) == TM.READS | TM.WRITES
    assert _no("mark_out", person=ANA, reason="sick")[0] == 403


# ── the card ─────────────────────────────────────────────────────────────────
def test_add_a_shift_with_a_break_then_a_missing_clock_out():
    said, _ = _do("time_sheet_add", person=ANA, date=YDAY.isoformat(), start="08:00", end="16:30", break_minutes=30, why=WHY)
    assert "8:00 AM - 4:30 PM" in said and "8h 00m" in said
    assert sorted(p.kind for p in _rows(m.TimePunch, employee_email=ANA)) == ["break_end", "break_start", "in", "out"]
    got = _read(person=ANA)
    assert (got["days"][0]["worked"], got["totalWorked"]) == ("8h 00m", "8h 00m")
    assert "rate" not in str(got).lower() and "pay" not in str(got).lower()
    _punch(ANN, LEFT_OPEN, "in", "09:00")
    said, _ = _do("time_sheet_add", person="Ann Ray", date=LEFT_OPEN.isoformat(), end="17:00", why=WHY)
    assert "missing clock-out at 5:00 PM" in said
    assert _read(person=ANN)["days"][0]["worked"] == "8h 00m"


def test_add_refuses_a_time_that_has_not_come_and_a_day_with_time():
    assert _no("time_sheet_add", person=ANA, date=(TODAY + timedelta(days=1)).isoformat(), start="08:00", end="16:00", why=WHY)[0] == 422
    _do("time_sheet_add", person=ANA, date=YDAY.isoformat(), start="08:00", end="12:00", why=WHY)
    assert "Already has" in _no("time_sheet_add", person=ANA, date=YDAY.isoformat(), start="13:00", end="16:00", why=WHY)[1]


def test_an_overnight_shift_reads_as_one_day():
    d = TODAY - timedelta(days=3)
    _do("time_sheet_add", person=ANA, date=d.isoformat(), start="22:00", end="06:00", why=WHY)
    day, = _read(person=ANA)["days"]
    assert (day["date"], day["worked"]) == (d.isoformat(), "8h 00m")
    assert day["punches"][1]["onDate"] == (d + timedelta(days=1)).isoformat() and "problems" not in day


def test_move_and_remove_a_punch():
    _punch(ANA, YDAY, "in", "08:00")
    out = _punch(ANA, YDAY, "out", "16:00")
    said, _ = _do("time_sheet_fix", punch_id=out, time="17:00", why="Stayed to close")
    assert "from 4:00 PM" in said and "to 5:00 PM" in said
    row = next(p for p in _rows(m.TimePunch) if p.id == out)
    assert row.at == _at(YDAY, "17:00")[0] and row.original_at == _at(YDAY, "16:00")[0] and "Stayed to close" in row.adjust_note
    _do("time_sheet_fix", punch_id=out, remove=True, why=WHY)
    assert next(p for p in _rows(m.TimePunch) if p.id == out).voided == 1
    assert _no("time_sheet_fix", punch_id=out, time="17:00", why=WHY)[0] == 404


def test_breaks_are_replaced_as_a_set():
    for k, t in (("in", "08:00"), ("break_start", "12:00"), ("break_end", "12:30"), ("out", "17:00")):
        _punch(ANA, YDAY, k, t)
    _do("time_sheet_breaks", person=ANA, date=YDAY.isoformat(), breaks=[{"start": "12:00", "end": "13:00"}], why=WHY)
    assert _read(person=ANA)["days"][0]["worked"] == "8h 00m"
    _do("time_sheet_breaks", person=ANA, date=YDAY.isoformat(), breaks=[], why=WHY)
    assert _read(person=ANA)["days"][0]["worked"] == "9h 00m"


def test_a_card_changed_since_the_preview_is_previewed_again():
    _punch(ANA, YDAY, "in", "08:00")
    out = _punch(ANA, YDAY, "out", "16:00")
    args = {"punch_id": out, "time": "17:00", "why": WHY}
    state = W.read_code(_run("time_sheet_fix", **args)["confirm"], MIA, "time_sheet_fix", args)["s"]
    with database.SessionLocal() as db:
        db.query(m.TimePunch).filter_by(id=out).update({"at": _at(YDAY, "15:00")[0]})
        db.commit()
    with pytest.raises(W.Stale):
        _run("time_sheet_fix", go=True, state=state, **args)


def test_a_finalized_card_is_refused_at_the_preview():
    _punch(ANA, YDAY, "in", "08:00")
    out = _punch(ANA, YDAY, "out", "16:00")
    with database.SessionLocal() as db:
        db.add(m.TimeApproval(id="f", employee_email=ANA, kind="final", period_start=(YDAY - timedelta(days=5)).isoformat(),
                              period_end=(YDAY + timedelta(days=5)).isoformat(), approved_by=NEIL,
                              approved_at=datetime.now(timezone.utc).isoformat(), revoked=0))
        db.commit()
    assert "finalized" in _no("time_sheet_fix", punch_id=out, time="17:00", why=WHY)[1]


def test_the_daily_limit(monkeypatch):
    monkeypatch.setattr(H, "TIME_DAILY", 1)
    _do("mark_out", person=ANA, reason="sick")
    assert _no("mark_out", person=ANN, reason="sick")[0] == 429


def test_marks_by_day_spans_a_range():
    with database.SessionLocal() as db:
        db.add(m.TimeOffRequest(id="r", employee_email=ANA, type="vacation", start_date="2026-12-30", end_date="2027-01-02",
                                status="approved", created_at="x"))
        db.commit()
        assert time_off_marks.by_day(db, ANA, "2026-12-31", "2027-01-01") == {"2026-12-31": "Vacation", "2027-01-01": "Vacation"}


# ── found in review (12/31/2026) ─────────────────────────────────────────────
def test_the_employee_cannot_take_their_own_did_not_show_off():
    _do("mark_out", person=ANA, reason="did_not_show")
    row = _rows(m.TimeOffRequest)[0]
    with database.SessionLocal() as db, pytest.raises(HTTPException) as e:
        timeclock.cancel_timeoff(row.id, user=_user(ANA), db=db)
    assert e.value.status_code == 403 and _rows(m.TimeOffRequest)[0].status == "approved"


def test_the_planners_cancel_keeps_the_days_taken_of_a_mark_out_and_undo_takes_them_all():
    two_ago = TODAY - timedelta(days=2)
    for who, whole in ((ANA, False), (ANN, True)):
        _do("mark_out", person=who, reason="sick", start=two_ago.isoformat(), end=(TODAY + timedelta(days=2)).isoformat())
        with database.SessionLocal() as db:
            rid = db.query(m.TimeOffRequest).filter_by(employee_email=who).one().id
            timeclock.manager_cancel_timeoff(rid, timeclock.ManagerCancelIn(whole=whole), BackgroundTasks(), user=_user(MIA), db=db)
    kept, gone = _rows(m.TimeOffRequest, employee_email=ANA)[0], _rows(m.TimeOffRequest, employee_email=ANN)[0]
    assert (kept.status, kept.end_date) == ("approved", YDAY.isoformat()) and gone.status == "cancelled"


def test_a_mark_out_cut_short_can_still_be_taken_back(monkeypatch):
    two_ago = TODAY - timedelta(days=2)
    _do("mark_out", person=ANA, reason="sick", start=two_ago.isoformat(), end=(TODAY + timedelta(days=2)).isoformat())
    rid = _rows(m.TimeOffRequest)[0].id
    with monkeypatch.context() as later, database.SessionLocal() as db:
        later.setattr(timeclock, "_now_iso", lambda: "2099-01-01T00:00:00+00:00")       # not the moment it was filed
        timeclock.manager_cancel_timeoff(rid, timeclock.ManagerCancelIn(), BackgroundTasks(), user=_user(MIA), db=db)
    assert _rows(m.TimeOffRequest)[0].end_date == YDAY.isoformat()
    _do("undo_mark_out", person=ANA, date=two_ago.isoformat())
    assert _rows(m.TimeOffRequest)[0].status == "cancelled"


def test_time_off_a_manager_filed_and_approved_later_is_not_a_mark_out():
    with database.SessionLocal() as db:
        db.add(m.TimeOffRequest(id="v", employee_email=ANA, type="vacation", start_date=TODAY.isoformat(), end_date=TODAY.isoformat(),
                                status="approved", requested_by=MIA, approver=MIA, created_at="2026-12-01T10:00:00", decided_at="2026-12-02T10:00:00"))
        db.commit()
    assert _no("undo_mark_out", person=ANA, date=TODAY.isoformat())[0] == 404


def test_a_bare_eleven_to_three_is_never_sixteen_hours():
    import nexus_mcp_args as A
    bare = lambda t: A.tidy(W.BY_NAME["time_sheet_add"]["inputSchema"], {"start": t})["start"]  # noqa: E731
    assert "overnight" in _no("time_sheet_add", person=ANA, date=YDAY.isoformat(), start=bare("11:00"), end=bare("3:00"), why=WHY)[1]
    _punch(ANN, LEFT_OPEN, "in", "13:00")
    assert "overnight" in _no("time_sheet_add", person=ANN, date=LEFT_OPEN.isoformat(), end=bare("5:00"), why=WHY)[1]


def test_an_india_contractors_sick_day_says_it_is_paid_and_reopens_the_sheet(monkeypatch):
    import india_contractor_pay
    import timesheet_review
    monkeypatch.setattr(india_contractor_pay, "scope", lambda db, em, rate, first: {"on": True})
    monkeypatch.setattr(timesheet_review, "guard_edit", lambda *a, **k: None)
    monkeypatch.setattr(timesheet_review, "review_covering", lambda db, em, d: type("R", (), {"status": "signing"})())
    said = _run("mark_out", person=ANA, reason="sick")["wouldDo"]
    assert "is paid from their sick balance" in said and "already approved" in said and "pays nothing" not in said
    assert "already approved" not in _run("mark_out", person=ANA, reason="did_not_show")["wouldDo"]


def test_a_mark_is_kept_from_coworkers():
    _do("mark_out", person=ANA, reason="did_not_show")
    assert _rows(m.TimeOffRequest)[0].confidential == 1
