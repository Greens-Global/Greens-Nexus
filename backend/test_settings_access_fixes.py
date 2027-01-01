"""Settings review, People & Access (01/01/2027): the ways round the access
rules the review found, each closed.

    python -m pytest test_settings_access_fixes.py
"""
import os
import re
import unittest

import test_roles_walls_escapes as T   # its own throwaway SQLite, people and groups
import auth
import models


class _Base(T._Base):
    def setUp(self):
        super().setUp()
        auth.invalidate_external_cache()

    def _walls(self, on: bool):
        db = self._db()
        try:
            db.query(models.NexusSetting).filter(models.NexusSetting.key == "company_walls").update({"value": "on" if on else ""})
            db.commit()
        finally:
            db.close()
        self._flush()

    def _add(self, *rows):
        db = self._db()
        try:
            db.add_all(rows)
            db.commit()
        finally:
            db.close()
        self._flush()


class PfsFileLimits(_Base):
    def _limits(self):
        from routers import pfs_access
        db = self._db()
        try:
            return pfs_access.file_limits(db, [T.AEMP]).get(T.AEMP)
        finally:
            db.close()

    def test_only_a_super_administrator_changes_them(self):
        body = {"module_id": "pfs", "scope_type": "property", "scope_id": "file-2"}
        for walls in (True, False):
            self._walls(walls)
            self._add(models.NexusAccessScope(id=f"s-{walls}", email=T.AEMP, module_id="pfs", scope_type="pfs_file", scope_id="file-1"))
            self._as(T.ADMIN_A)
            self.assertEqual(self.client.post(f"/access-scopes/{T.AEMP}", json=body).status_code, 403)
            self.assertEqual(self.client.delete(f"/access-scopes/{T.AEMP}/s-{walls}").status_code, 403)
            self.assertEqual(self._limits(), ["file-1"])
            self._as(T.SUPER)
            self.assertEqual(self.client.delete(f"/access-scopes/{T.AEMP}/s-{walls}").status_code, 200)
        self._as(T.ADMIN_A)      # any other module is as it was
        self.assertEqual(self.client.post(f"/access-scopes/{T.AEMP}", json={**body, "module_id": "property-asset"}).status_code, 201)


class JobRolesThroughGroups(_Base):
    def setUp(self):
        super().setUp()
        self._add(models.NexusGroup(id="JR-adm", name="Admins A", is_job_role=1, tier="administrator", allowed_modules="tasks:viewer", company_id=T.COA),
                  models.NexusGroup(id="JR-crew", name="Crew A", is_job_role=1, tier="employee", allowed_modules="tasks:viewer", company_id=T.COA),
                  models.NexusGroupMember(group_id="JR-crew", email=T.AEMP))

    def test_the_tier_guard_holds(self):
        self._as(T.ADMIN_A)
        grants = {"allowed_modules": [{"id": "accounting", "level": "full"}]}
        self.assertEqual(self.client.put("/groups/JR-adm", json=grants).status_code, 403)
        self.assertEqual(self.client.delete("/groups/JR-adm").status_code, 403)
        self.assertEqual(self.client.put("/groups/JR-crew", json=grants).status_code, 200)

    def test_a_role_people_hold_is_not_deleted(self):
        self._as(T.SUPER)
        r = self.client.delete("/groups/JR-crew")
        self.assertEqual(r.status_code, 409, r.text)
        self.assertEqual(self.client.delete("/groups/JR-adm").status_code, 200)


class SelfPlacementWallsOff(_Base):
    def setUp(self):
        super().setUp()
        self._walls(False)
        self._as(T.ADMIN_A)

    def _armed_scope(self):
        self._walls(True)
        db = self._db()
        try:
            return set(auth.company_scope({"email": T.ADMIN_A, "level": 4}, db))
        finally:
            db.close()

    def test_never_themself_in_another_companys_group(self):
        r = self.client.post("/groups", json={"name": "Mine In B", "company_id": T.COB, "member_emails": [T.ADMIN_A]})
        self.assertEqual(r.status_code, 403, r.text)
        self.assertEqual(self.client.post(f"/groups/{T.GRP_B}/members", json={"emails": [T.ADMIN_A.upper()]}).status_code, 403)
        # Nor by moving a group they are in.
        self.assertEqual(self.client.post(f"/groups/{T.GRP_A}/members", json={"emails": [T.ADMIN_A]}).status_code, 200)
        self.assertEqual(self.client.put(f"/groups/{T.GRP_A}", json={"company_id": T.COB}).status_code, 403)
        self.assertEqual(self._armed_scope(), {T.COA})

    def test_other_people_and_their_own_company_are_as_before(self):
        self.assertEqual(self.client.post(f"/groups/{T.GRP_B}/members", json={"emails": [T.AEMP]}).status_code, 200)
        r = self.client.post("/groups", json={"name": "Mine In A", "company_id": T.COA, "member_emails": [T.ADMIN_A]})
        self.assertEqual(r.status_code, 200, r.text)
        self._as(T.SUPER)
        self.assertEqual(self.client.post(f"/groups/{T.GRP_B}/members", json={"emails": [T.SUPER]}).status_code, 200)


class OldAuditList(_Base):
    def test_it_keeps_the_wall_and_the_pfs_rule(self):
        def row(who, action, kind="x"):
            return models.AuditLog(timestamp="2026-11-01T10:00:00", user_email=who, action=action, resource_type=kind, details="{}")
        self._add(row(T.AEMP, "ALPHA-ROW"), row(T.BEMP, "BETA-ROW"), row(T.ADMIN_A, "pfs_access_changed", "pfs"))
        self._as(T.ADMIN_A)
        text = self.client.get("/audit-logs").text
        self.assertIn("ALPHA-ROW", text)
        self.assertNotIn("BETA-ROW", text)
        self.assertNotIn("pfs_access_changed", text)
        self._walls(False)
        text = self.client.get("/audit-logs").text
        self.assertIn("BETA-ROW", text)
        self.assertNotIn("pfs_access_changed", text)
        self._as(T.SUPER)
        self.assertIn("pfs_access_changed", self.client.get("/audit-logs").text)


class OwnRoleThroughActAs(_Base):
    def setUp(self):
        super().setUp()
        self._walls(False)
        self._add(models.NexusGroup(id="JR-old", name="Lead", is_job_role=1, tier="manager", allowed_modules="tasks:viewer", company_id=T.COA),
                  models.NexusGroup(id="JR-big", name="Big", is_job_role=1, tier="manager", allowed_modules="accounting:full", company_id=T.COA),
                  models.NexusGroupMember(group_id="JR-old", email=T.AMGR),
                  models.NexusGroup(id="g-hr", name="HR", allowed_modules="hr:editor", company_id=T.COA),
                  models.NexusGroupMember(group_id="g-hr", email=T.AEMP))

    def test_a_manager_never_changes_their_own_role(self):
        self._as(T.AMGR)
        sid = self.client.post("/act-as/start", json={"target_email": T.AEMP}).json()["session_id"]
        r = self.client.post("/jobroles/JR-big/assign", json={"email": T.AMGR, "reason": "x"}, headers={"X-Act-As-Session": sid})
        self.assertEqual(r.status_code, 403, r.text)
        self.assertIn("changes your own role", r.json()["detail"])

    def test_approving_one_for_themself_neither(self):
        import role_change
        db = self._db()
        try:
            emp = db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email == T.AMGR).first()
            db.add(models.HrRoleChangeRequest(id="rq-1", employee_id=emp.id, employee_email=T.AMGR, employee_name="A", to_role_id="JR-big",
                                              to_role_name="Big", status="pending", requested_by=T.SUPER, created_at="2026-10-01"))
            db.flush()
            acting = {"email": T.AEMP, "role": "employee", "level": 1, "acting_as": True, "real_email": T.AMGR, "real_level": 3}
            with self.assertRaises(role_change.RoleChangeError) as e:
                role_change.decide(db, acting, "rq-1", True)
            self.assertEqual(e.exception.status, 403)
            self.assertIn("changes your own role", str(e.exception))
        finally:
            db.rollback()
            db.close()


class SuperOnlyGrantsOnTheScreen(unittest.TestCase):
    """Check All in the bundle editor skips what only a Super Administrator
    may give - the list in RolesAccess.jsx is the server's own."""
    def test_the_two_lists_agree(self):
        path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "frontend", "src", "views", "RolesAccess.jsx")
        with open(path, encoding="utf-8") as f:
            listed = re.search(r"SUPER_ONLY_GRANTS = \[([^\]]*)\]", f.read()).group(1)
        self.assertEqual(set(re.findall(r"'([^']+)'", listed)), set(auth.OWNER_ONLY_GRANTS))


if __name__ == "__main__":
    unittest.main()
