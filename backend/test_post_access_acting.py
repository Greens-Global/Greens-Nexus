"""Post To Intacct is never borrowed through Act As (Neil, 12/30/2026: "make
sure no one except those that have authorization to write to intacct can use
it"), through the real request stack: the audit middleware, the Act As overlay
and the entry editor's own routes. Nothing here reaches Intacct.

    python -m unittest test_post_access_acting -v
"""
import atexit
import os
import tempfile
import unittest
from datetime import datetime, timedelta, timezone

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"
os.environ["NEXUS_SKIP_AUTH"] = "true"
os.environ["NEXUS_DEV_EMAIL"] = "ada.admin@example.com"

import database  # noqa: E402
import models as m  # noqa: E402

m.Base.metadata.create_all(bind=database.engine)

from fastapi import FastAPI  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

import act_as  # noqa: E402
import auth  # noqa: E402
import cache  # noqa: E402
from audit import AuditMiddleware  # noqa: E402
from routers import accounting, accounting_entry_edit, roles  # noqa: E402

ADMIN, KEEPER = "ada.admin@example.com", "bea.books@example.com"
app = FastAPI()
app.add_middleware(AuditMiddleware)
for r in (roles, accounting, accounting_entry_edit):
    app.include_router(r.router)


@atexit.register
def _drop():
    database.engine.dispose()
    try:
        os.remove(_tmp.name)
    except OSError:
        pass


class Acting(unittest.TestCase):
    def setUp(self):
        self.db = database.SessionLocal()
        for t in (m.ActAsSession, m.NexusEmployee, m.NexusRole, m.NexusGroupMember, m.NexusGroup, m.AccountingEntryDraft):
            self.db.query(t).delete()
        for i, (email, role) in enumerate(((ADMIN, "owner"), (KEEPER, "employee"))):
            self.db.add(m.NexusRole(email=email, role=role, assigned_by="test"))
            self.db.add(m.NexusEmployee(id=f"p{i}", first_name="A", last_name="B", work_email=email, status="active"))
        self.db.add(m.NexusGroup(id="acct", name="Accounting", allowed_modules="accounting:full"))
        self.db.add(m.NexusGroup(id="post", name="Bookkeepers", allowed_modules="intacct-post:full"))
        self.db.add_all([m.NexusGroupMember(group_id="acct", email=ADMIN), m.NexusGroupMember(group_id="acct", email=KEEPER), m.NexusGroupMember(group_id="post", email=KEEPER)])
        at = datetime.now(timezone.utc)
        self.db.add(m.ActAsSession(id="s1", real_email=ADMIN, target_email=KEEPER, started_at=act_as._iso(at), expires_at=act_as._iso(at + timedelta(minutes=60)), ended_at=""))
        self.db.commit()
        act_as._session_cache.clear()
        auth._role_cache.clear()
        cache.module_grants.invalidate()
        self.client = TestClient(app)

    def tearDown(self):
        self.db.close()

    def seen(self, headers=None):
        """What the browser is told, and what the server does with a new entry."""
        me = self.client.get("/roles/me", headers=headers).json()
        drafts = self.client.get("/accounting/entry-editor/drafts", headers=headers).json()
        new = self.client.post("/accounting/entry-editor/new", json={}, headers=headers)
        return me["email"], me["can_post_entries"], drafts["may"], new.status_code

    def test_the_highest_tier_without_the_access_cannot(self):
        self.assertEqual(self.seen(), (ADMIN, False, False, 403))

    def test_nor_by_acting_as_a_bookkeeper(self):
        self.assertEqual(self.seen({"X-Act-As-Session": "s1"}), (KEEPER, False, False, 403))
        self.assertEqual(self.db.query(m.AccountingEntryDraft).count(), 0)

    def test_somebody_who_holds_it_too_still_may(self):
        self.db.add(m.NexusGroup(id="mine", name="Post To Intacct", allowed_modules="intacct-post:editor"))
        self.db.add(m.NexusGroupMember(group_id="mine", email=ADMIN))
        self.db.commit()
        cache.module_grants.invalidate()
        for headers, who in ((None, ADMIN), ({"X-Act-As-Session": "s1"}, KEEPER)):
            me = self.client.get("/roles/me", headers=headers).json()
            self.assertEqual((me["email"], me["can_post_entries"], self.client.get("/accounting/entry-editor/drafts", headers=headers).json()["may"]), (who, True, True))


if __name__ == "__main__":
    unittest.main()
