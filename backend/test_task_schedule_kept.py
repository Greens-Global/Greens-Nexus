"""Moving one date of a repeating task never moves its schedule (Neil,
12/31/2026), the repeat rule is checked before it is stored, and one series
that fails never stops the others.

Run alone: python -m pytest test_task_schedule_kept.py"""
import os
import tempfile

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"

import pytest
from fastapi import BackgroundTasks, HTTPException

import database
import models
import task_due
from routers import tasks as T
from routers.task_util import gen_id, now_iso

MGR = {"email": "mgr@greensglobal.com", "level": 3, "role": "manager"}
FRI = {"freq": "weekly", "daysOfWeek": [5], "interval": 1}
BI_MON = {"freq": "custom", "unit": "week", "interval": 2, "daysOfWeek": [1]}
DAY15 = {"freq": "monthly", "dayOfMonth": 15, "interval": 1}


@pytest.fixture
def db(monkeypatch):
    models.Base.metadata.create_all(bind=database.engine)
    monkeypatch.setattr(T, "notify_task_event", lambda *a, **k: None)
    s = database.SessionLocal()
    for m in (models.Task, models.TaskActivity, models.TaskNotification):
        s.query(m).delete()
    s.commit()
    yield s
    s.rollback()
    s.close()


def mk(db, due="", rule=None, title="t", **kw):
    now = now_iso()
    d = dict(id=gen_id(), title=title, status="recurring" if rule else "not_started", due_on=due, recurrence=rule,
             assignee_email=MGR["email"], assignee_emails=[MGR["email"]], created_at=now, modified_at=now,
             created_by=MGR["email"])
    t = models.Task(**{**d, **kw})
    db.add(t)
    db.commit()
    return t


def patch(db, t, **kw):
    out = T.update_task(t.id, T.TaskUpdate(**kw), BackgroundTasks(), MGR, db)
    db.refresh(t)
    return out


def after(db, t):
    """The occurrence that follows `t`, or None."""
    db.refresh(t)
    nid = (t.recurrence or {}).get("nextOccurrenceId")
    return db.query(models.Task).filter(models.Task.id == nid).first() if nid else None


def move_and_finish(db, rule, due, *moves):
    t = mk(db, due, dict(rule, seriesId="s"))
    for m in moves:
        patch(db, t, due_on=m)
    patch(db, t, completed=True)
    n = after(db, t)
    return n.due_on if n is not None else None


# ── The schedule stays where it was ──────────────────────────────────────────
@pytest.mark.parametrize("rule, due, moves, want", [
    (FRI, "2026-10-23", [], "2026-10-30"),
    (FRI, "2026-10-23", ["2026-10-22"], "2026-10-30"),                 # a day early: not the same week again
    (FRI, "2026-10-23", ["2026-10-27"], "2026-10-30"),
    (FRI, "2026-10-23", ["2026-10-22", "2026-10-28"], "2026-10-30"),   # moved twice
    (FRI, "2026-10-23", ["2026-10-22", "2026-10-23"], "2026-10-30"),   # and put back
    (FRI, "2026-10-23", ["2026-11-02"], "2026-11-06"),                 # past the next date
    (FRI, "2026-10-23", ["2026-10-30"], "2026-11-06"),                 # exactly onto it: no second 10/30
    (DAY15, "2026-10-15", ["2026-11-02"], "2026-11-15"),               # November is not skipped
    (DAY15, "2026-10-15", ["2026-10-09"], "2026-11-15"),
    ({"freq": "monthly", "weekOfMonth": 4, "weekday": 5}, "2026-10-23", ["2026-10-22"], "2026-11-27"),
    ({"freq": "daily"}, "2026-10-23", ["2026-10-26"], "2026-10-27"),
    ({"freq": "daily"}, "2026-10-23", ["2026-10-22"], "2026-10-24"),
    (BI_MON, "2026-10-19", ["2026-10-16"], "2026-11-02"),
    ({"freq": "custom", "unit": "day", "interval": 90}, "2026-10-23", ["2026-10-30"], "2027-01-21"),
    ({"freq": "yearly"}, "2026-03-15", ["2026-04-02"], "2027-03-15"),
    # A first date brought forward by more than a whole round is a new start.
    ({"freq": "daily"}, "2026-10-23", ["2026-10-05"], "2026-10-06"),
    (FRI, "2026-10-23", ["2026-10-05"], "2026-10-09"),
])
def test_a_moved_date_never_moves_the_schedule(db, rule, due, moves, want):
    assert move_and_finish(db, rule, due, *moves) == want


def test_the_next_copy_starts_clean_and_keeps_its_own_schedule(db):
    t = mk(db, "2026-10-23", dict(FRI, seriesId="s"))
    patch(db, t, due_on="2026-10-22")
    patch(db, t, completed=True)
    n = after(db, t)
    assert "scheduledOn" not in n.recurrence
    patch(db, n, due_on="2026-11-03")
    patch(db, n, completed=True)
    assert after(db, n).due_on == "2026-11-06"


def test_the_scan_waits_for_the_next_scheduled_date(db):
    t = mk(db, "2026-10-23", dict(FRI, seriesId="s"))
    patch(db, t, due_on="2026-10-22")
    assert T.spawn_scheduled_occurrences(db, "2026-10-23") == []      # was: a copy for the same week
    made = T.spawn_scheduled_occurrences(db, "2026-10-30")
    assert [m.due_on for m in made] == ["2026-10-30"]
    db.refresh(t)
    assert t.status == "missed"


def test_a_date_moved_past_the_next_one_is_left_alone_until_then(db):
    t = mk(db, "2026-10-23", dict(FRI, seriesId="s"))
    patch(db, t, due_on="2026-11-02")
    assert T.spawn_scheduled_occurrences(db, "2026-10-30") == []
    db.refresh(t)
    assert not t.completed
    made = T.spawn_scheduled_occurrences(db, "2026-11-06")
    assert [m.due_on for m in made] == ["2026-11-06"]
    # Hour after hour: one open copy, one per date.
    assert T.spawn_scheduled_occurrences(db, "2026-11-06") == []
    rows = db.query(models.Task).all()
    assert sorted(r.due_on for r in rows) == ["2026-11-02", "2026-11-06"]
    assert [r.due_on for r in rows if not r.completed] == ["2026-11-06"]


def test_a_scan_that_was_down_lands_on_the_schedule(db):
    t = mk(db, "2026-10-23", dict(FRI, seriesId="s"))
    patch(db, t, due_on="2026-10-20")
    assert [m.due_on for m in T.spawn_scheduled_occurrences(db, "2026-12-01")] == ["2026-11-27"]


def test_moving_then_changing_the_end_keeps_the_schedule_and_a_new_rule_does_not(db):
    t = mk(db, "2026-10-23", dict(FRI, seriesId="s"))
    patch(db, t, due_on="2026-10-22")
    patch(db, t, recurrence={"freq": "weekly", "daysOfWeek": [5], "count": 5})     # the editor leaves our keys out
    assert t.recurrence["scheduledOn"] == "2026-10-23" and t.recurrence["seriesId"] == "s"
    patch(db, t, recurrence={"freq": "weekly", "daysOfWeek": [1]})
    assert "scheduledOn" not in t.recurrence
    patch(db, t, completed=True)
    assert after(db, t).due_on == "2026-10-26"


def test_the_full_edit_form_sends_both_at_once(db):
    t = mk(db, "2026-10-23", {"freq": "weekly", "dayOfWeek": 5, "seriesId": "s"})    # a rule from before daysOfWeek
    patch(db, t, due_on="2026-10-22", recurrence=dict(FRI))
    assert t.recurrence["scheduledOn"] == "2026-10-23"
    u = mk(db, "2026-10-23", {"freq": "daily", "seriesId": "u"})
    patch(db, u, due_on="2026-10-26", recurrence=dict(FRI))           # a new rule starts from the new date
    assert "scheduledOn" not in u.recurrence


def test_turning_the_repeat_off_and_on_starts_from_the_date_it_has(db):
    t = mk(db, "2026-03-15", {"freq": "yearly", "seriesId": "s"})
    patch(db, t, due_on="2026-04-02")
    patch(db, t, recurrence=None)
    patch(db, t, recurrence={"freq": "yearly"})
    patch(db, t, completed=True)
    assert after(db, t).due_on == "2027-04-02"


def test_a_first_date_is_not_a_move(db):
    t = mk(db, "", dict(FRI, seriesId="s"))
    patch(db, t, due_on="2026-10-20")
    assert "scheduledOn" not in t.recurrence


def test_a_client_never_sets_the_kept_date(db):
    out = T.create_task(T.TaskCreate(title="copy", due_on="2026-10-22",
                                     recurrence=dict(FRI, scheduledOn="2020-01-01", anchorDay=31)),
                        BackgroundTasks(), MGR, db)
    assert "scheduledOn" not in out["recurrence"] and "anchorDay" not in out["recurrence"]


def test_every_way_of_moving_a_date_keeps_it(db):
    a = mk(db, "2026-10-23", dict(FRI, seriesId="a"))
    T.bulk_update(T.BulkUpdate(ids=[a.id], dates={"op": "shift", "days": 2}), MGR, db)
    b = mk(db, "2026-10-23", dict(FRI, seriesId="b"))
    T.bulk_update(T.BulkUpdate(ids=[b.id], patch={"due_on": "2026-10-26"}), MGR, db)
    c = mk(db, "2026-10-23", dict(FRI, seriesId="c"))
    out = T.update_task(c.id, T.TaskUpdate(due_on="2026-10-21"), BackgroundTasks(), MGR, db)
    T.undo_due(c.id, T.DueUndo(at=out["dueHistory"][-1]["at"]), MGR, db)
    for t in (a, b, c):
        db.refresh(t)
        assert t.recurrence["scheduledOn"] == "2026-10-23"
    assert c.due_on == "2026-10-23"
    patch(db, c, completed=True)
    assert after(db, c).due_on == "2026-10-30"


def test_periodically_still_counts_from_the_day_it_was_done(db):
    t = mk(db, "2026-10-23", {"freq": "periodic", "daysAfterCompletion": 3})
    patch(db, t, due_on="2026-10-28")
    assert "scheduledOn" not in t.recurrence
    patch(db, t, completed=True)
    from datetime import date, timedelta
    day = date.fromisoformat(T._today_for(db, MGR["email"], t.completed_at))
    assert after(db, t).due_on == (day + timedelta(days=3)).isoformat()


def test_a_moved_row_from_before_series_ids_still_groups_with_its_series(db):
    old = mk(db, "2026-10-16", dict(FRI), title="Trash", completed=True, completed_at=now_iso())
    live = mk(db, "2026-10-23", dict(FRI), title="Trash")
    patch(db, live, due_on="2026-10-22")
    assert {m.id for m in T._series_members(db, live)} == {old.id, live.id}


# ── Its subtasks ─────────────────────────────────────────────────────────────
def test_subtasks_keep_their_place_before_the_scheduled_date(db):
    p = mk(db, "2026-10-23", dict(FRI, seriesId="s"))
    s = mk(db, "2026-10-21", parent_task_id=p.id, title="sub")
    own = mk(db, "2026-10-19", {"freq": "weekly", "daysOfWeek": [1], "seriesId": "own"}, parent_task_id=p.id,
             title="own")
    p.subtask_ids = [s.id, own.id]
    db.commit()
    patch(db, p, due_on="2026-10-22")
    patch(db, own, due_on="2026-10-20")
    patch(db, p, completed=True)
    n = after(db, p)
    subs = {x.title: x for x in db.query(models.Task).filter(models.Task.parent_task_id == n.id).all()}
    assert subs["sub"].due_on == "2026-10-28"
    patch(db, own, completed=True)                                    # a schedule of its own, moved once
    assert own.parent_task_id == n.id and after(db, own).due_on == "2026-10-26"


def test_subtasks_moved_along_with_the_main_task_go_back_with_it(db):
    p = mk(db, "2026-10-23", dict(FRI, seriesId="s"))
    s = mk(db, "2026-10-21", parent_task_id=p.id, title="sub")
    p.subtask_ids = [s.id]
    db.commit()
    patch(db, p, due_on="2026-10-26")
    patch(db, s, due_on="2026-10-24")
    patch(db, p, completed=True)
    n = after(db, p)
    assert (n.due_on, db.query(models.Task).filter(models.Task.parent_task_id == n.id).one().due_on) == (
        "2026-10-30", "2026-10-28")


# ── 02/29 and the 31st ───────────────────────────────────────────────────────
def chain(db, rule, due, n):
    t, out = mk(db, due, dict(rule, seriesId=gen_id())), []
    for _ in range(n):
        patch(db, t, completed=True)
        t = after(db, t)
        out.append(t.due_on)
    return out


def test_a_leap_day_task_comes_back_to_the_29th(db):
    assert chain(db, {"freq": "yearly"}, "2028-02-29", 4) == ["2029-02-28", "2030-02-28", "2031-02-28", "2032-02-29"]


def test_a_monthly_rule_keeps_the_31st(db):
    want = ["2026-02-28", "2026-03-31", "2026-04-30", "2026-05-31"]
    assert chain(db, {"freq": "monthly", "dayOfMonth": 31}, "2026-01-31", 4) == want
    assert chain(db, {"freq": "monthly", "interval": 1}, "2026-01-31", 4) == want     # names no day (an SOP's task)
    t = mk(db, "2026-01-31", {"freq": "monthly", "seriesId": "down"})
    assert [m.due_on for m in T.spawn_scheduled_occurrences(db, "2026-03-31")] == ["2026-03-31"]
    assert t.title == "t"


def test_a_shortened_month_that_was_moved_still_comes_back(db):
    t = mk(db, "2026-01-31", {"freq": "monthly", "seriesId": "s"})
    patch(db, t, completed=True)
    feb = after(db, t)
    patch(db, feb, due_on="2026-02-26")
    patch(db, feb, completed=True)
    assert after(db, feb).due_on == "2026-03-31"


# ── The rule is checked ──────────────────────────────────────────────────────
STORED = [
    {"freq": "daily"}, {"freq": "daily", "interval": 1}, {"freq": "weekly", "dayOfWeek": 1},
    {"freq": "weekly", "daysOfWeek": [0, 6], "interval": 1}, {"freq": "monthly", "dayOfMonth": 31},
    {"freq": "monthly", "dayOfMonth": 30, "count": 4}, {"freq": "yearly", "until": "2030-12-31"},
    {"freq": "custom", "unit": "day", "interval": 90}, {"freq": "custom", "unit": "week", "interval": 2, "daysOfWeek": [1]},
    {"freq": "custom", "unit": "month", "interval": 3, "dayOfMonth": 15}, {"freq": "custom", "unit": "year", "interval": 1},
    {"freq": "periodic", "daysAfterCompletion": 7}, {"freq": "monthly", "weekOfMonth": -1, "weekday": 0},
    {"freq": "yearly", "weekOfMonth": 4, "weekday": 4, "monthOfYear": 11}, {"skip": True}, {}, None,
    {"freq": "weekly", "dayOfWeek": 1, "somethingNew": {"a": 1}},
    {"freq": "daily", "nextOccurrenceId": "x", "seriesId": "y", "closedAsMissed": "2026-10-01T00:00:00+00:00"},
]


@pytest.mark.parametrize("rule", STORED)
def test_every_stored_shape_is_taken_back_unchanged(db, rule):
    for due in ("2026-10-23", ""):
        t = mk(db, due, rule)
        before = dict(rule) if rule is not None else None
        patch(db, t, title="new name", recurrence=before)
        assert t.recurrence == rule
        made = T.create_task(T.TaskCreate(title="c", due_on=due, recurrence=before), BackgroundTasks(), MGR, db)
        assert {k: v for k, v in (made["recurrence"] or {}).items() if k != "seriesId"} == {
            k: v for k, v in (rule or {}).items() if k != "seriesId"}


@pytest.mark.parametrize("rule", [
    {"freq": "hourly"}, {"freq": ["daily"]}, {"freq": "daily", "interval": "abc"}, {"freq": "custom", "interval": 10 ** 9},
    {"freq": "custom", "interval": -2}, {"freq": "custom", "interval": 2.5}, {"freq": "custom", "interval": float("inf")},
    {"freq": "custom", "unit": "decade"}, {"freq": "weekly", "daysOfWeek": ["Mon"]}, {"freq": "weekly", "daysOfWeek": 3},
    {"freq": "weekly", "daysOfWeek": [9]}, {"freq": "weekly", "dayOfWeek": 7}, {"freq": "monthly", "dayOfMonth": 32},
    {"freq": "monthly", "weekOfMonth": 6, "weekday": 1}, {"freq": "monthly", "weekOfMonth": 1, "weekday": 8},
    {"freq": "yearly", "weekOfMonth": 1, "weekday": 1, "monthOfYear": 13}, {"freq": "daily", "count": "many"},
    {"freq": "daily", "until": "12/31/2026"}, {"freq": "periodic", "daysAfterCompletion": "soon"},
])
def test_a_rule_that_cannot_work_is_refused(db, rule):
    t = mk(db, "2026-10-23")
    for call in (lambda: T.create_task(T.TaskCreate(title="bad", recurrence=rule), BackgroundTasks(), MGR, db),
                 lambda: patch(db, t, recurrence=rule)):
        with pytest.raises(HTTPException) as e:
            call()
        assert e.value.status_code == 422
        db.rollback()


def test_a_template_never_starts_a_rule_that_cannot_work(db):
    from routers.task_config import UseTemplateBody, use_template
    for rule, ok in (({"freq": "daily", "interval": "abc"}, False), ({"freq": "weekly", "dayOfWeek": 1}, True), ({"skip": True}, True)):
        tpl = models.TaskTemplate(id=gen_id(), name="Monthly Close", patch={}, subtask_titles=["step"], checklist=[],
                                  subtasks=[{"title": "step", "recurrence": rule}], created_by=MGR["email"],
                                  created_at=now_iso())
        db.add(tpl)
        db.commit()

        def start():
            return use_template(tpl.id, UseTemplateBody(due_on="2026-10-23"), BackgroundTasks(), MGR, db)
        if ok:
            start()
            continue
        with pytest.raises(HTTPException) as e:
            start()
        assert e.value.status_code == 422
        db.rollback()
        assert db.query(models.Task).count() == 0


def test_a_date_at_the_end_of_the_calendar_ends_the_series(db):
    t = mk(db, "9999-12-31", {"freq": "daily", "seriesId": "far"})
    patch(db, t, completed=True)
    assert t.completed and after(db, t) is None


# ── One bad series never stops the rest ──────────────────────────────────────
def test_one_bad_series_is_logged_and_the_others_roll(db, capsys):
    mk(db, "2026-12-30", {"freq": "daily", "seriesId": "a"}, title="first")
    bad = mk(db, "2026-12-30", {"freq": "daily", "interval": "abc", "seriesId": "b"}, title="bad")
    mk(db, "2026-12-30", {"freq": "daily", "seriesId": "c"}, title="last")
    made = T.spawn_scheduled_occurrences(db, "2026-12-31")
    assert sorted(m.title for m in made) == ["first", "last"]
    assert bad.id in capsys.readouterr().out


def test_what_an_earlier_series_did_survives_a_later_failure(db):
    mk(db, "2026-10-20", {"freq": "daily", "seriesId": "a"}, title="dup")
    mk(db, "2026-12-31", {"freq": "daily", "seriesId": "a"}, title="dup")
    mk(db, "2026-12-30", {"freq": "daily", "interval": "abc", "seriesId": "b"}, title="bad")
    T.spawn_scheduled_occurrences(db, "2026-12-31")
    db.rollback()
    db.expire_all()
    assert sorted(t.status for t in db.query(models.Task).filter(models.Task.title == "dup")) == ["missed", "recurring"]


def test_a_scan_that_fails_says_so(monkeypatch, capsys):
    import task_notify

    def boom(_db):
        raise RuntimeError("nope")
    monkeypatch.setattr(task_notify, "_recurrence_once", boom)
    monkeypatch.setattr(task_notify, "_due_reminders_once", lambda _db: None)
    monkeypatch.setattr(task_notify, "flush_batches", lambda _db: None)
    task_notify._task_scan_once(True, False)
    assert "RuntimeError" in capsys.readouterr().out


# ── Where the next copy stands ───────────────────────────────────────────────
def test_the_next_copy_has_a_place_in_manual_order(db):
    a = mk(db, "2026-10-23", dict(FRI, seriesId="a"), position=0.0)
    b = mk(db, "2026-10-23", dict(FRI, seriesId="b"), position=500.5)
    for t in (a, b):
        patch(db, t, completed=True)
    assert after(db, a).position > 1_000_000
    assert 500.5 < after(db, b).position < 501


# ── Numbers and links ────────────────────────────────────────────────────────
@pytest.mark.parametrize("field", ["estimate_hours", "actual_hours", "position"])
@pytest.mark.parametrize("bad", [float("inf"), float("-inf"), float("nan")])
def test_a_number_that_is_not_one_is_refused(db, field, bad):
    t = mk(db)
    with pytest.raises(HTTPException) as e:
        patch(db, t, **{field: bad})
    assert e.value.status_code == 422
    db.rollback()
    patch(db, t, position=0, estimate_hours=0.5)
    patch(db, t, position=1798762918.86)


def test_a_task_cannot_wait_on_what_waits_on_it(db):
    t, x, y = mk(db), mk(db), mk(db)
    for body in ({"blocked_by_ids": [x.id], "blocking_ids": [x.id]}, ):
        with pytest.raises(HTTPException) as e:
            patch(db, t, **body)
        assert e.value.status_code == 422
        db.rollback()
        with pytest.raises(HTTPException):
            T.create_task(T.TaskCreate(title="new", **body), BackgroundTasks(), MGR, db)
        db.rollback()
    patch(db, x, blocked_by_ids=[y.id])                 # x waits on y
    with pytest.raises(HTTPException) as e:             # t waits on x, y waits on t: round in a circle
        patch(db, t, blocked_by_ids=[x.id], blocking_ids=[y.id])
    assert e.value.status_code == 422
    db.rollback()
    z = mk(db)
    patch(db, t, blocked_by_ids=[x.id], blocking_ids=[z.id])
    assert t.blocked_by_ids == [x.id] and t.blocking_ids == [z.id]
    assert task_due is not None
