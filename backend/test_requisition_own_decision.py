"""Nobody decides their own purchase request, and who decided it is the
signed-in account, never a name the browser sent (the Workday review,
12/31/2026).

    python -m pytest test_requisition_own_decision.py
"""
import atexit
import os
import tempfile

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"

import pytest  # noqa: E402
from fastapi import HTTPException  # noqa: E402

import database  # noqa: E402
import models  # noqa: E402
from routers import requisitions as rq  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)
atexit.register(lambda: (database.engine.dispose(), os.remove(_tmp.name)))

MIA, MAX, ERIN = "mia@example.com", "max@example.com", "erin@example.com"


@pytest.fixture
def db():
    s = database.SessionLocal()
    for m in (models.ApprovalHistory, models.Requisition, models.NexusNotification, models.NexusEmployee):
        s.query(m).delete()
    s.add(models.NexusEmployee(id="e1", work_email=MAX, first_name="Max", last_name="Real", status="active", deleted_at=""))
    for rid, who, by in (("for-her", MIA, ERIN), ("by-her", ERIN, MIA), ("other", ERIN, ERIN)):
        s.add(models.Requisition(id=rid, employee_name="X", employee_dept="IT", item="Monitor", quantity=1, reason="",
                                 employee_email=who, submitted_by_email=by, status="pending_manager", created_at="x", updated_at="x"))
    s.commit()
    yield s
    s.close()


@pytest.mark.parametrize("user", [{"email": MIA, "level": 3},
                                  {"email": MAX, "level": 3, "acting_as": True, "real_email": MIA}])
@pytest.mark.parametrize("rid", ["for-her", "by-her"])
def test_their_own_is_decided_by_someone_else(db, user, rid):
    for call in (lambda: rq.approve_requisition(rid, rq.RequisitionApprove(manager_name="Max Real"), user=user, db=db),
                 lambda: rq.reject_requisition(rid, rq.RequisitionReject(rejection_reason="No"), user=user, db=db)):
        with pytest.raises(HTTPException) as e:
            call()
        assert e.value.status_code == 403
    assert db.get(models.Requisition, rid).status == "pending_manager"


def test_every_step_names_the_account(db):
    user = {"email": MAX, "level": 3}
    rq.approve_requisition("other", rq.RequisitionApprove(manager_name="Somebody Else"), user=user, db=db)
    rq.mark_ordered("other", rq.RequisitionOrder(by_name="Somebody Else"), user=user, db=db)
    rq.fulfill_requisition("other", rq.RequisitionFulfill(by_name="Somebody Else"), user=user, db=db)
    assert db.get(models.Requisition, "other").manager_name == "Max Real"
    assert {h.action_by for h in db.query(models.ApprovalHistory)} == {"Max Real"}
    assert not any("Somebody Else" in (n.body or "") for n in db.query(models.NexusNotification))


def _file(db, by, for_=None, approver=""):
    rq.create_requisition(rq.RequisitionCreate(employee_name="X", employee_dept="IT", item="Desk", quantity=1, reason="Old one broke",
                                               employee_email=for_ or by, approver_email=approver), user={"email": by, "level": 3}, db=db)
    return [n.recipient for n in db.query(models.NexusNotification).filter_by(type="req_pending", item_name="Desk")]


def test_a_request_is_never_sent_to_someone_who_may_not_decide_it(db):
    for approver in (MIA, ERIN):                       # who files it, and who it is for
        with pytest.raises(HTTPException) as e:
            _file(db, MIA, ERIN, approver)
        assert e.value.status_code == 400
    # Nobody picked: Erin's manager is Mia, who filed it, so it goes to Mia's own manager.
    db.add_all([models.NexusEmployee(id="e2", work_email=ERIN, first_name="Erin", last_name="Lee", manager_email=MIA, status="active", deleted_at=""),
                models.NexusEmployee(id="e3", work_email=MIA, first_name="Mia", last_name="Lee", manager_email=MAX, status="active", deleted_at="")])
    db.commit()
    assert _file(db, MIA, ERIN) == [MAX]
