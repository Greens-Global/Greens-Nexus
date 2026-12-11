"""Workflow Failed / Needs Attention settle once the workflow moves on (Neil,
12/10/2026, bell_settle.py; plan https://claude.ai/artifact/9jMyb2Anwm4GsbekLNvpjt):
a Replay, a later run that succeeded for the same record, Switch On, Pause,
Archive, Delete, Change Owner - at the choke point, and the half-hourly check
(bell_checks/workflow_runs.py) for any other path. Settled = actioned, off the
bar, in the Closed list, never deleted; the next failure rings a new notice.

    cd backend && python -m pytest test_bell_workflow_runs.py -q
"""
import json
import os
import tempfile
import uuid

import pytest

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")
os.environ["NEXUS_APP_URL"] = "https://nexus.test"

import auth  # noqa: E402
import bell_reconcile  # noqa: E402
import cache  # noqa: E402
import database  # noqa: E402
import models  # noqa: E402
import workflows  # noqa: E402
from workflows import bells, catalog, engine, store, validate  # noqa: E402

N = models.NexusNotification
ENTITY = "ent-bwr"
OWNER, PRIYA, MAX, HANA, GAIL = ("owen.bwr@greensglobal.com", "priya.bwr@greensglobal.com",
                                 "max.bwr@greensglobal.com", "hana.bwr@greensglobal.com",
                                 "gail.bwr@greensglobal.com")
BOOM = {"on": True}


def _boom_run(ctx, params):
    if BOOM["on"]:
        raise RuntimeError("Kaboom")
    return {"line": "Boom done", "sent": [], "affected": []}


@pytest.fixture(scope="module", autouse=True)
def _setup():
    assert os.path.abspath(database.engine.url.database or "") == os.path.abspath(_tmp_db.name)
    models.Base.metadata.create_all(bind=database.engine)
    catalog.load_packs()
    catalog.action("test.bwr_boom", label="Boom", module="core", params=[],
                   plan=lambda ctx, p: "Would boom", run=_boom_run, needs_person=False)
    s = database.SessionLocal()
    s.add(models.HrEntity(id=ENTITY, name="Greens Bwr", hr_contact_email=HANA))
    for email, first in ((OWNER, "Owen"), (PRIYA, "Priya"), (MAX, "Max"), (HANA, "Hana"), (GAIL, "Gail")):
        s.add(models.NexusEmployee(id=f"e-{first.lower()}", work_email=email, first_name=first, last_name="Bwr",
                                   company=ENTITY, status="active", manager_email=MAX if email == PRIYA else "",
                                   start_date="2026-11-12", department="Operations"))
    s.add(models.NexusRole(email=OWNER, role="manager"))
    s.add(models.NexusRole(email=MAX, role="manager"))
    s.add(models.NexusRole(email=GAIL, role="owner"))
    s.add(models.NexusGroup(id="g-bwr", name="Workflow Editors", allowed_modules="workflows:editor,hr:viewer"))
    s.add(models.NexusGroupMember(group_id="g-bwr", email=OWNER))
    s.add(models.NexusGroupMember(group_id="g-bwr", email=MAX))
    s.commit()
    s.close()
    auth._role_cache.clear()
    cache.module_grants.invalidate()
    yield
    database.engine.dispose()
    try:
        os.remove(_tmp_db.name)
    except (FileNotFoundError, PermissionError):
        pass


@pytest.fixture
def db():
    s = database.SessionLocal()
    for m in (models.Workflow, models.WorkflowVersion, models.WorkflowEvent, models.WorkflowRun,
              models.WorkflowRunStep, models.WorkflowWait, models.WorkflowApproval, models.WorkflowSubjectMark,
              N, models.NexusSetting, models.AuditLog):
        s.query(m).delete()
    s.commit()
    BOOM["on"] = True
    yield s
    s.rollback()
    s.close()


BOOM_STEP = {"id": "b1", "kind": "action", "action": "test.bwr_boom", "params": {}}
TRIGGER = {"kind": "event", "event": "employee.status_changed"}


def _wf(db, *, settings=None, name="Status Watch"):
    definition = {"v": 1, "trigger": TRIGGER, "conditions": [], "steps": [BOOM_STEP],
                  "settings": {**validate.DEFAULT_SETTINGS, **(settings or {})}}
    wf = store.create(db, name=name, owner=OWNER, company_id=ENTITY, definition=definition, by=OWNER, run_as="owner")
    db.commit()
    wf.tested_hash = validate.definition_hash(store.draft_of(wf))
    store.publish(db, wf, OWNER)
    db.commit()
    return wf


def _run(db, who="e-priya"):
    row = db.get(models.NexusEmployee, who)
    workflows.emit(db, "employee.status_changed", subject=row, actor=HANA,
                   changes={"status": ("active", "inactive")})
    db.commit()
    ev = db.query(models.WorkflowEvent).order_by(models.WorkflowEvent.at.desc()).first()
    return engine.handle_event(db, ev)[0]


def _failed(db, wf):
    return (db.query(N).filter(N.ref_id == f"wf-failed:{wf.id}").order_by(N.created_at).all())


def _attention(db, wf):
    return db.query(N).filter(N.ref_id == f"wf-attention:{wf.id}").all()


def _open(rows):
    return [r for r in rows if not r.actioned]


def _settled(db, nid):
    db.expire_all()
    n = db.get(N, nid)
    assert n is not None, "a settled notice is never deleted"
    assert n.actioned and n.priority == 0
    assert n.recipient in (n.closed_by or "").split(",")


def _fail_once(db, wf, who="e-priya"):
    run = _run(db, who)
    assert run.status == "failed"
    rows = _open(_failed(db, wf))
    assert len(rows) == 1 and rows[0].recipient == OWNER and rows[0].priority == 1
    return run, rows[0].id


def _needs_attention(db, wf):
    engine.pause_needs_attention(db, wf, "Paused: the owner no longer holds the Workflows grant")
    db.commit()
    rows = _open(_attention(db, wf))
    assert {r.recipient for r in rows} == {OWNER, GAIL}
    return [r.id for r in rows]


# ── Workflow Failed ──────────────────────────────────────────────────────────
def test_replay_settles_the_failed_notice(db):
    wf = _wf(db)
    run, nid = _fail_once(db, wf)
    BOOM["on"] = False
    new = engine.replay(db, run, OWNER)
    assert new.status == "succeeded"
    _settled(db, nid)


def test_a_replay_that_fails_again_rings_a_new_notice(db):
    wf = _wf(db)
    run, nid = _fail_once(db, wf)
    new = engine.replay(db, run, OWNER)
    assert new.status == "failed"
    _settled(db, nid)
    still = _open(_failed(db, wf))
    assert len(still) == 1 and still[0].id != nid
    assert json.loads(still[0].action)["sub"] == f"run:{new.id}"


def test_a_later_success_for_the_same_record_settles_it_not_another_record(db):
    wf = _wf(db)
    _run_, nid = _fail_once(db, wf, "e-priya")
    BOOM["on"] = False
    assert _run(db, "e-max").status == "succeeded"           # another record
    db.expire_all()
    assert not db.get(N, nid).actioned
    assert _run(db, "e-priya").status == "succeeded"         # the same record
    _settled(db, nid)


def test_pause_archive_and_delete_settle_it(db):
    for how in ("paused", "archived", "delete"):
        wf = _wf(db, name=f"Watch {how}")
        _run_, nid = _fail_once(db, wf)
        if how == "delete":
            store.delete(db, wf, OWNER)
        else:
            store.set_status(db, wf, how, OWNER, "Done with it")
        db.commit()
        _settled(db, nid)
        db.query(models.Workflow).delete()
        db.commit()


def test_change_owner_settles_the_old_owners_notice(db):
    wf = _wf(db)
    _run_, nid = _fail_once(db, wf)
    store.reown(db, wf, MAX, GAIL)
    db.commit()
    _settled(db, nid)


def test_needs_attention_does_not_settle_the_failed_notice(db):
    wf = _wf(db)
    _run_, nid = _fail_once(db, wf)
    _needs_attention(db, wf)
    db.expire_all()
    assert not db.get(N, nid).actioned


# ── Workflow Needs Attention ─────────────────────────────────────────────────
def test_switching_it_back_on_settles_needs_attention_and_a_new_pause_rings_again(db):
    wf = _wf(db)
    ids = _needs_attention(db, wf)
    store.set_status(db, wf, "active", OWNER)
    db.commit()
    for nid in ids:
        _settled(db, nid)
    engine.pause_needs_attention(db, wf, "Paused: ran 2 times in an hour (the cap is 2)")
    db.commit()
    fresh = _open(_attention(db, wf))
    assert {r.recipient for r in fresh} == {OWNER, GAIL} and not {r.id for r in fresh} & set(ids)


def test_pause_and_delete_settle_needs_attention(db):
    wf = _wf(db)
    ids = _needs_attention(db, wf)
    store.set_status(db, wf, "paused", OWNER, "Off for now")
    db.commit()
    for nid in ids:
        _settled(db, nid)
    wf2 = _wf(db, name="Other")
    ids2 = _needs_attention(db, wf2)
    store.delete(db, wf2, OWNER)
    db.commit()
    for nid in ids2:
        _settled(db, nid)


def test_only_this_workflows_notices_are_settled(db):
    a, b = _wf(db, name="A"), _wf(db, name="B")
    _ra, na = _fail_once(db, a)
    _rb, nb = _fail_once(db, b)
    ids_b = _needs_attention(db, b)
    store.set_status(db, a, "paused", OWNER, "Off")
    db.commit()
    _settled(db, na)
    db.expire_all()
    assert not db.get(N, nb).actioned
    assert all(not db.get(N, i).actioned for i in ids_b)


# ── the half-hourly check ────────────────────────────────────────────────────
def _bell(db, title, ref, *, to=OWNER, action=None):
    n = N(id=str(uuid.uuid4()), type="custom_alert", recipient=to, title=title, body="", ref_id=ref, item_name="",
          requested_by=engine.NEXUS_ACTOR, action=json.dumps(action) if action else "", actioned=False,
          read_by="", company="", created_at="2026-12-10T10:00:00+00:00", priority=1)
    db.add(n)
    db.commit()
    return n


def test_check_answers_from_the_run_and_the_workflow(db):
    wf = _wf(db)
    run, nid = _fail_once(db, wf)
    row = db.get(N, nid)
    assert bells.failed_owed(db, row) is True
    # a stand-in (not the owner) and a notice with no run: cannot tell
    other = _bell(db, f"Workflow Failed: {wf.name}", f"wf-failed:{wf.id}", to=MAX,
                  action={"view": "workflows", "sub": f"run:{run.id}"})
    no_run = _bell(db, f"Workflow Failed: {wf.name}", f"wf-failed:{wf.id}", action={"view": "workflows"})
    assert bells.failed_owed(db, other) is None
    assert bells.failed_owed(db, no_run) is None
    ids = _needs_attention(db, wf)
    assert all(bells.attention_owed(db, db.get(N, i)) is True for i in ids)
    # a status written straight to the row, past every choke point
    db.query(models.Workflow).filter(models.Workflow.id == wf.id).update({"status": "paused"})
    db.commit()
    db.expire_all()
    assert bells.failed_owed(db, db.get(N, nid)) is False
    out = bell_reconcile.reconcile(db)
    assert out.get("workflow_failed") == 3 and out.get("workflow_attention") == 2
    for i in [nid, *ids]:
        _settled(db, i)


def test_check_settles_a_run_replayed_by_a_bulk_write_and_a_deleted_workflow(db):
    wf = _wf(db)
    run, nid = _fail_once(db, wf)
    db.add(models.WorkflowRun(id=str(uuid.uuid4()), workflow_id=wf.id, status="running", started_at="2099-01-01",
                              replay_of=run.id, trigger_kind="replay"))
    db.commit()
    gone = _bell(db, "Workflow Needs Attention: Gone", "wf-attention:no-such-workflow", to=GAIL)
    bell_reconcile.reconcile(db)
    _settled(db, nid)
    _settled(db, gone.id)


def test_an_old_notice_without_ref_is_left(db):
    wf = _wf(db)
    old = _bell(db, f"Workflow Failed: {wf.name}", "", action={"view": "workflows"})
    old2 = _bell(db, f"Workflow Needs Attention: {wf.name}", "")
    bell_reconcile.reconcile(db)
    db.expire_all()
    assert not db.get(N, old.id).actioned and not db.get(N, old2.id).actioned
