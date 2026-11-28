"""Workflows (Oct 28 2026) - Task 2: emit() and the outbox.

  * one outbox row per emit, in the caller's transaction, with the subject's
    fields, the from / to changes and the company;
  * an emit inside a SAVEPOINT that is rolled back leaves nothing;
  * an unknown key is one log line, never an exception;
  * a high-volume event is written only while a workflow subscribes;
  * an emit under CURRENT_RUN carries the run and its depth, and nothing is
    written past depth 2.

    cd backend && python -m pytest test_workflows_emit.py -q
"""
import importlib
import os
import tempfile

import pytest

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

import database  # noqa: E402
import models  # noqa: E402
import workflows  # noqa: E402
from workflows import catalog  # noqa: E402

# `workflows.emit` the attribute is the re-exported FUNCTION; the module is
# reached by its dotted path (`from workflows.emit import x` works too).
emit = importlib.import_module("workflows.emit")

ENTITY = "ent-emit"


@pytest.fixture(scope="module", autouse=True)
def _setup():
    assert os.path.abspath(database.engine.url.database or "") == os.path.abspath(_tmp_db.name)
    models.Base.metadata.create_all(bind=database.engine)
    catalog.load_packs()
    # a throwaway high-volume event for the subscription test
    catalog.entity("punch_probe", label="Punch Probe", model=models.TimePunch, module="time",
                   company=lambda row: "", fields=[catalog.F("kind", "Kind", "text"),
                                                   catalog.F("employee_email", "Person", "person")])
    catalog.event("punch_probe.in", entity="punch_probe", label="Punch In", module="time", group="Time Clock",
                  sample={"kind": "in"}, volume="high")
    yield
    database.engine.dispose()
    try:
        os.remove(_tmp_db.name)
    except (FileNotFoundError, PermissionError):
        pass


@pytest.fixture
def db():
    s = database.SessionLocal()
    for m in (models.WorkflowEvent, models.NexusEmployee, models.TimePunch, models.NexusSetting):
        s.query(m).delete()
    s.commit()
    yield s
    s.rollback()
    s.close()


@pytest.fixture
def employee_row(db):
    row = models.NexusEmployee(id="e-priya", work_email="Priya.Shah@greensglobal.com", first_name="Priya",
                               last_name="Shah", department="Operations", manager_email="Max@greensglobal.com",
                               status="active", company=ENTITY, start_date="2026-11-12",
                               personal={"dob": "1994-03-08"})
    db.add(row)
    db.commit()
    db.query(models.WorkflowEvent).delete()    # the observer's own created event
    db.commit()
    return row


@pytest.fixture
def punch_row(db):
    row = models.TimePunch(id="p-1", employee_email="priya.shah@greensglobal.com", kind="in",
                           at="2026-10-28T15:00:00+00:00")
    db.add(row)
    db.commit()
    db.query(models.WorkflowEvent).delete()
    db.commit()
    return row


def test_emit_writes_one_outbox_row_in_the_same_transaction(db, employee_row):
    workflows.emit(db, "employee.status_changed", subject=employee_row, actor="hr@x",
                   changes={"status": ("active", "offboarded")}, extra={"reason": "Resigned"})
    assert db.query(models.WorkflowEvent).count() == 1     # visible before the commit: same transaction
    db.commit()
    ev = db.query(models.WorkflowEvent).one()
    assert ev.key == "employee.status_changed" and ev.entity == "employee"
    assert ev.payload["changes"]["status"] == {"from": "active", "to": "offboarded"}
    assert ev.company_id == employee_row.company and ev.wanted in (0, 1)
    assert ev.subject_id == "e-priya" and ev.actor == "hr@x" and ev.processed_at == "" and ev.depth == 0
    assert ev.payload["extra"] == {"reason": "Resigned"}
    sub = ev.payload["subject"]
    assert sub["name"] == "Priya Shah" and sub["manager_email"] == "max@greensglobal.com"
    assert sub["start_date"] == "2026-11-12"
    assert "birthday" not in sub          # an HR-only field never reaches the outbox (permissions review H1)
    assert ev.payload["subjectLabel"] == "Priya Shah"


def test_payload_for_keeps_only_public_fields_unless_a_ceiling_is_raised(db, employee_row):
    """H1: the outbox, a For Each item list and a run's payload carry only
    what everyone may see; the engine re-reads hidden fields off the row
    for whoever may see them."""
    ent = catalog.ENTITIES["employee"]
    public = emit.payload_for(ent, employee_row)
    assert public["name"] == "Priya Shah" and "birthday" not in public
    assert not any(ent.field(k).visibility != "all" for k in public)
    assert emit.payload_for(ent, employee_row, ceiling="hr")["birthday"] == "1994-03-08"
    assert "birthday" in emit.payload_for(ent, employee_row, ceiling="comp")
    workflows.emit(db, "employee.status_changed", subject=employee_row, changes={"birthday": ("1994-03-08", "1994-03-09")})
    db.commit()
    ev = db.query(models.WorkflowEvent).one()
    assert "birthday" not in ev.payload["subject"]


def test_emit_accepts_the_subject_id(db, employee_row):
    workflows.emit(db, "employee.status_changed", subject="e-priya")
    db.commit()
    assert db.query(models.WorkflowEvent).one().subject_id == "e-priya"


def test_emit_inside_rolled_back_savepoint_leaves_nothing(db, employee_row):
    class _Boom(Exception):
        pass
    try:
        with db.begin_nested():
            workflows.emit(db, "employee.status_changed", subject=employee_row)
            raise _Boom()
    except _Boom:
        pass
    db.commit()
    assert db.query(models.WorkflowEvent).count() == 0


def test_emit_with_unknown_key_logs_and_does_not_raise(db, employee_row, capsys):
    workflows.emit(db, "nope.nope", subject=employee_row)
    db.commit()
    assert db.query(models.WorkflowEvent).count() == 0
    assert "emit skipped" in capsys.readouterr().out


def test_emit_with_missing_subject_logs_and_does_not_raise(db, capsys):
    workflows.emit(db, "employee.status_changed", subject="no-such-row")
    db.commit()
    assert db.query(models.WorkflowEvent).count() == 0
    assert "emit skipped" in capsys.readouterr().out


def test_high_volume_event_is_written_only_when_subscribed(db, punch_row, monkeypatch):
    monkeypatch.setattr(emit, "subscribed", lambda k, db=None: False)
    workflows.emit(db, "punch_probe.in", subject=punch_row)
    db.commit()
    assert db.query(models.WorkflowEvent).count() == 0
    monkeypatch.setattr(emit, "subscribed", lambda k, db=None: True)
    workflows.emit(db, "punch_probe.in", subject=punch_row)
    db.commit()
    assert db.query(models.WorkflowEvent).count() == 1
    assert db.query(models.WorkflowEvent).one().wanted == 1


def test_subscribed_reads_the_setting_through_the_cache(db):
    import json
    db.add(models.NexusSetting(key=emit.SUBSCRIBED_KEY, value=json.dumps(["punch_probe.in"])))
    db.commit()
    emit.refresh_subscribed([])
    assert emit.subscribed("punch_probe.in", db) is False      # cache is fresh: not re-read yet
    emit._sub_cache["at"] = 0.0                           # make it stale
    assert emit.subscribed("punch_probe.in", db) is True
    assert emit.subscribed("employee.created", db) is False


def test_emit_tags_caused_by_run_from_contextvar(db, employee_row):
    tok = emit.CURRENT_RUN.set(("run-1", 0))
    try:
        workflows.emit(db, "employee.status_changed", subject=employee_row)
    finally:
        emit.CURRENT_RUN.reset(tok)
    db.commit()
    ev = db.query(models.WorkflowEvent).one()
    assert ev.caused_by_run == "run-1" and ev.depth == 1


def test_emit_past_depth_two_writes_nothing(db, employee_row):
    tok = emit.CURRENT_RUN.set(("run-2", 2))
    try:
        workflows.emit(db, "employee.status_changed", subject=employee_row)
    finally:
        emit.CURRENT_RUN.reset(tok)
    db.commit()
    assert db.query(models.WorkflowEvent).count() == 0


def _event_count(db):
    return db.query(models.WorkflowEvent).count()


def test_a_batch_holds_its_events_and_writes_them_together(db, employee_row):
    emit_mod = importlib.import_module("workflows.emit")
    before = _event_count(db)
    with emit_mod.batched(db):
        workflows.emit(db, "employee.status_changed", subject=employee_row, actor="a@x.com")
        workflows.emit(db, "employee.status_changed", subject=employee_row, actor="b@x.com")
        assert len(emit_mod.buffered()) == 2
        assert _event_count(db) == before          # held, nothing written yet
    assert _event_count(db) == before + 2
    assert emit_mod.buffered() is None


def test_write_buffered_ends_the_batch_so_a_later_emit_is_written_at_once(db, employee_row):
    """An emit after the caller's final write (the record observer during the
    commit's own flush) must land inside that commit, never wait for the
    block to close after it."""
    emit_mod = importlib.import_module("workflows.emit")
    before = _event_count(db)
    with emit_mod.batched(db):
        workflows.emit(db, "employee.status_changed", subject=employee_row)
        emit_mod.write_buffered(db)
        assert _event_count(db) == before + 1
        workflows.emit(db, "employee.status_changed", subject=employee_row)
        assert _event_count(db) == before + 2      # written at once, not held
    assert _event_count(db) == before + 2


def test_a_batch_whose_work_fails_writes_nothing(db, employee_row):
    emit_mod = importlib.import_module("workflows.emit")
    before = _event_count(db)
    with pytest.raises(RuntimeError):
        with emit_mod.batched(db):
            workflows.emit(db, "employee.status_changed", subject=employee_row)
            raise RuntimeError("the import failed")
    assert _event_count(db) == before
    assert emit_mod.buffered() is None
