"""Merge Duplicate Statuses (task_status_dedupe.py): everything that keeps a
status by its id moves to the kept one with the tasks, and the moved tasks are
stamped so other people's open lists hear of it.

Throwaway SQLite, no network.  python -m pytest test_task_status_dedupe.py
"""
import os
import tempfile

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"

import database  # noqa: E402
import models as m  # noqa: E402
import task_status_dedupe  # noqa: E402

OLD = "2026-01-01T00:00:00+00:00"


def _color(value):
    return [{"id": "r", "color": "#f00", "conditions": [{"field": "status", "op": "is_any_of", "value": value},
                                                        {"field": "priority", "op": "is", "value": "dup"}]}]


def test_everything_that_names_a_merged_status_moves_to_the_kept_one():
    assert str(database.engine.url) == f"sqlite:///{_tmp.name}"
    m.Base.metadata.create_all(bind=database.engine)
    with database.SessionLocal() as db:
        db.add_all([
            m.TaskCustomStatus(id="keep", label="Waiting", position=0), m.TaskCustomStatus(id="dup", label=" waiting ", position=1),
            m.TaskCustomStatus(id="other", label="Review", position=2),
            m.Task(id="t1", title="A", status="dup", modified_at=OLD), m.Task(id="t2", title="B", status="other", modified_at=OLD),
            m.Task(id="t3", title="In the bin", status="dup", modified_at=OLD, deleted_at=OLD),
            m.TaskAutomationRule(id="a1", name="x", trigger={"type": "status_changed", "value": "dup"},
                                 conditions=[{"field": "status", "op": "is", "value": "dup"}],
                                 actions=[{"type": "set_status", "value": "dup"}, {"type": "add_tag", "value": "dup"}]),
            m.TaskAutomationRule(id="a2", name="y", trigger={"type": "task_created"}, conditions=[], actions=[]),
            m.TaskProject(id="p1", name="P", color_rules=_color(["keep", "dup", "other"]), modified_at=OLD),
            m.TaskProject(id="p2", name="Q", color_rules=[], modified_at=OLD),
            m.TaskTablePref(id="u", owner_email="a@x.com", updated_at=OLD,
                            prefs={"rowColors": {"data": {"mine": _color("dup")}}, "home": {"data": {"x": 1}}}),
            m.TaskSavedView(id="v", name="V", filters={"statuses": ["dup", "other"], "tags": ["dup"]}),
        ])
        db.commit()
        assert task_status_dedupe.dedupe_custom_statuses(db) == {"merged": 1, "tasksRemapped": 2}
        db.commit()
    with database.SessionLocal() as db:
        t1 = db.get(m.Task, "t1")
        assert (t1.status, t1.modified_at > OLD, db.get(m.Task, "t2").modified_at) == ("keep", True, OLD)
        a1 = db.get(m.TaskAutomationRule, "a1")
        assert a1.trigger == {"type": "status_changed", "value": "keep"}
        assert a1.conditions == [{"field": "status", "op": "is", "value": "keep"}]
        assert a1.actions == [{"type": "set_status", "value": "keep"}, {"type": "add_tag", "value": "dup"}]
        p1 = db.get(m.TaskProject, "p1")
        assert p1.color_rules == _color(["keep", "other"]) and p1.modified_at > OLD
        assert db.get(m.TaskProject, "p2").modified_at == OLD
        assert db.get(m.TaskTablePref, "u").prefs == {"rowColors": {"data": {"mine": _color("keep")}}, "home": {"data": {"x": 1}}}
        assert db.get(m.TaskSavedView, "v").filters == {"statuses": ["keep", "other"], "tags": ["dup"]}
        assert db.query(m.TaskCustomStatus).filter_by(id="dup").count() == 0
        assert task_status_dedupe.dedupe_custom_statuses(db) == {"merged": 0, "tasksRemapped": 0}
