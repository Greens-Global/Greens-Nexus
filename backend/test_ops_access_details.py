"""Tenant details show only at the facilities of a rule that turns them on
(settings review, 01/01/2027): a second rule without them adds its facilities
to Operations, never to the screens with phone numbers and gate codes.

Run with: python -m pytest test_ops_access_details.py
"""
import os
import tempfile

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"

import pytest                                   # noqa: E402
from fastapi import FastAPI                     # noqa: E402
from fastapi.testclient import TestClient       # noqa: E402

import database                                 # noqa: E402
import models                                   # noqa: E402
import ops_access                               # noqa: E402
from auth import get_current_user               # noqa: E402
from routers import ops_tenants                 # noqa: E402

AMY = {"email": "amy@greensglobal.com", "role": "supervisor", "level": 2}
models.Base.metadata.create_all(bind=database.engine)


@pytest.fixture
def db():
    s = database.SessionLocal()
    for m in (models.OpsAccessRule, models.NexusGroupMember, models.NexusGroup, models.CubbyFacility, models.OpsTenant):
        s.query(m).delete()
    s.add(models.NexusGroup(id="g", name="Store Managers"))
    s.add(models.NexusGroupMember(group_id="g", email=AMY["email"]))
    for f in ("fac_a", "fac_b"):
        s.add(models.CubbyFacility(facility_id=f, name=f, enabled=True))
        s.add(models.OpsTenant(id=f, facility_id=f, customer_id=f"c_{f}", name=f"Tenant {f}", phone="555", current=True))
    s.add(models.OpsAccessRule(id="1", subject_type="group", subject_id="g", facility_ids=["fac_a"], tenant_details=True))
    s.add(models.OpsAccessRule(id="2", subject_type="person", subject_id=AMY["email"], facility_ids=[], tenant_details=False))
    s.commit()
    yield s
    s.close()


def test_details_reach_is_only_the_rules_with_details(db):
    assert ops_access.reach(AMY, db) == {"facilities": None, "tenant_details": True}
    assert ops_access.details_reach(AMY, db) == {"facilities": {"fac_a"}, "tenant_details": True}
    db.get(models.OpsAccessRule, "2").tenant_details = True
    db.commit()
    assert ops_access.details_reach(AMY, db)["facilities"] is None
    assert ops_access.details_reach({"email": "x@greensglobal.com", "level": 4}, db) == {"facilities": None, "tenant_details": True}
    assert ops_access.details_reach({"email": "x@greensglobal.com", "level": 2}, db)["tenant_details"] is False


def test_the_directory_and_the_record_follow_it(db):
    app = FastAPI()
    app.include_router(ops_tenants.router)
    app.dependency_overrides[get_current_user] = lambda: AMY
    client = TestClient(app)
    assert [r["facilityId"] for r in client.get("/facility-ops/tenants").json()["rows"]] == ["fac_a"]
    assert client.get("/facility-ops/tenants/c_fac_b").status_code == 404
    assert ops_tenants._scope(AMY, "c_fac_a") == ["fac_a"]
