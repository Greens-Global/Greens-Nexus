"""The thread that waits for a row to be really saved never raises.

A thread that was still looking when the process ended read a database that
was already gone, and its traceback - written while Python shut down - aborted
the interpreter after every test in the file had passed (the full CI runs on
#1271, 11/29/2026, and on dev after #1364, 12/06/2026).

    python -m pytest test_after_saved.py
"""
import threading

import pytest
from sqlalchemy import create_engine, text
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import sessionmaker

import after_saved
import database
import hr_checklists
import hr_life_events


@pytest.fixture(autouse=True)
def _no_waiting(monkeypatch):
    monkeypatch.setattr(after_saved, "WAIT_SEC", 0)


def _gone(_s):
    raise OperationalError("SELECT tasks.id FROM tasks", {}, Exception("no such table: tasks"))


def test_a_database_that_is_gone_ends_the_wait_quietly(capsys):
    looks, ran = [], []

    def saved(s):
        looks.append(1)
        return _gone(s)

    assert after_saved.wait_then(saved, lambda: ran.append(1), tries=150) is False
    assert len(looks) == after_saved.FAILED_LOOKS      # a few looks, never the whole five minutes
    assert ran == []
    out = capsys.readouterr()
    assert out.out == "" and out.err == ""             # a thread that writes while Python ends is the crash


def test_one_failed_look_does_not_lose_the_email():
    looks, ran = [], []

    def saved(s):
        looks.append(1)
        if len(looks) == 1:
            return _gone(s)
        return len(looks) >= 3

    assert after_saved.wait_then(saved, lambda: ran.append(1), tries=150) is True
    assert ran == [1] and len(looks) == 3


def test_failed_looks_count_only_in_a_row():
    looks, ran = [], []

    def saved(s):
        looks.append(1)
        if len(looks) % 2:                             # every other look fails, never five running
            return _gone(s)
        return len(looks) >= 20

    assert after_saved.wait_then(saved, lambda: ran.append(1), tries=150) is True
    assert ran == [1]


def test_a_row_that_never_shows_up_does_nothing():
    looks, ran = [], []
    assert after_saved.wait_then(lambda s: looks.append(1) or False, lambda: ran.append(1), tries=7) is False
    assert len(looks) == 7 and ran == []


def test_a_follow_up_that_fails_does_not_raise(capsys):
    def boom():
        raise RuntimeError("mail is down")

    assert after_saved.wait_then(lambda s: True, boom, tries=3, label="details link email") is True
    assert "details link email failed: mail is down" in capsys.readouterr().out


def _threads_left():
    return [t for t in threading.enumerate() if t.name == "after-saved"]


@pytest.fixture
def empty_db(monkeypatch):
    """Every fresh session reads a database with no tables in it - what a
    thread finds once a test file's own database has been torn down."""
    engine = create_engine("sqlite://")
    Empty = sessionmaker(bind=engine)
    monkeypatch.setattr(database, "SessionLocal", Empty)
    raised = []
    monkeypatch.setattr(threading, "excepthook", lambda args: raised.append(args))
    db = Empty()
    yield db, raised
    db.close()


def _commit_and_wait(db):
    db.execute(text("SELECT 1"))
    db.commit()
    for t in _threads_left():
        t.join(timeout=20)
    assert _threads_left() == []


def test_the_checklist_email_thread_survives_a_database_that_is_gone(empty_db, monkeypatch):
    db, raised = empty_db
    sent = []
    import task_notify
    monkeypatch.setattr(task_notify, "notify_task_event", lambda *a: sent.append(a))
    hr_checklists.email_tasks_after_commit(db, ["task-1", "task-2"], "hr@example.com")
    _commit_and_wait(db)
    assert raised == [] and sent == []


def test_the_details_link_thread_survives_a_database_that_is_gone(empty_db, monkeypatch):
    db, raised = empty_db
    import hr_life_email
    import role_change
    sent = []
    monkeypatch.setattr(role_change, "send_emails", lambda batch: sent.append(batch))
    monkeypatch.setattr(hr_life_email, "intake_email", lambda *a: ("Your Details", "<p>link</p>"))
    ev = hr_life_events.HrLifeEvent(id="ev-1", subject_email="jane@example.com")
    link = hr_life_events.mail_intake_after_commit(db, ev, "tok-123")
    assert "tok-123" in link
    _commit_and_wait(db)
    assert raised == [] and sent == []


def test_the_checklist_emails_go_out_once_the_task_is_saved(monkeypatch):
    import models
    models.Base.metadata.create_all(bind=database.engine)
    sent = []
    import task_notify
    monkeypatch.setattr(task_notify, "notify_task_event", lambda *a: sent.append(a))
    db = database.SessionLocal()
    try:
        db.add(models.Task(id="saved-task-1", title="Set up payroll"))
        hr_checklists.email_tasks_after_commit(db, ["saved-task-1", "saved-task-2"], "hr@example.com")
        assert sent == []                              # nothing before the commit
        db.commit()
        for t in _threads_left():
            t.join(timeout=20)
    finally:
        db.close()
    assert sent == [("saved-task-1", "assigned", "hr@example.com"),
                    ("saved-task-2", "assigned", "hr@example.com")]
