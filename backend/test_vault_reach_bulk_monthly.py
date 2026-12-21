"""Passwords - Ankush's feedback of 12/08/2026 (routers/credvault.py, vault_monthly.py).

- The own-department rule: an Administrator, a Super Administrator and a Full
  grant file a login under any department; everyone else only under their own
  department or one they head. An edit keeps what the login already has.
- Select Several > Edit (POST /credvault/credentials/bulk-update): the fields
  given change, the rest stay, in one transaction, through the single edit's code.
- The month's counts (GET /credvault/summary) and the monthly audit file, sent by
  itself to the people who manage Passwords - never a password, never a Personal
  Vault row.

    cd backend && python -m pytest test_vault_reach_bulk_monthly.py -q
"""
import io
import os
import tempfile
import unittest
import uuid
from datetime import date, datetime
from types import SimpleNamespace
from unittest import mock

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

import openpyxl  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

import auth  # noqa: E402
import cache  # noqa: E402
import company_time  # noqa: E402
import database  # noqa: E402
import graph_mail  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402
import vault_monthly as VM  # noqa: E402
from routers import credvault as CV  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)

D = "@greensglobal.com"
ED = "ed.editor" + D            # editor grant, Accounting at company A
PEER = "pia.peer" + D           # editor grant, Accounting at company A
HEAD = "hank.head" + D          # editor grant, works in Accounting, heads Operations
NODEPT = "nora.nodept" + D      # editor grant, no department on the profile
ADMIN = "ada.admin" + D         # administrator tier, IT at company A
FULL = "fred.full" + D          # Full grant, Operations at company A (an employee by tier)
GONE = "gus.gone" + D           # administrator tier, no longer works here
FAR = "fay.far" + D             # editor grant, Accounting at company B
CO_A, CO_B, CO_C = "co-a", "co-b", "co-c"
GROUP = "g-night"
SECRET = "Corr3ct-Horse-Battery!"
TOTP_KEY = "JBSWY3DPEHPK3PXP"

TABLES = (models.VaultCredential, models.VaultCredentialAudience, models.VaultShareRequest, models.VaultAccessGrant,
          models.VaultAccessLog, models.VaultOtpSession, models.VaultOtpChallenge, models.NexusNotification,
          models.NexusEmployee, models.NexusGroup, models.NexusGroupMember, models.NexusRole, models.HrEntity,
          models.HrDepartment, models.NexusSetting)


def _dept_row(company, name, level="open"):
    return {"kind": "department", "value": f"{company}:{name}", "level": level}


class _Base(unittest.TestCase):
    @classmethod
    def tearDownClass(cls):
        database.engine.dispose()

    def setUp(self):
        import vault_head
        _req = vault_head.require
        vault_head.require = lambda *a, **k: None   # the head code has its own suite (test_vault_head.py)
        self.addCleanup(setattr, vault_head, "require", _req)
        # No test here reaches Have I Been Pwned or sends a real email.
        mock.patch("vault_breach.pwned_count", return_value=0).start()
        mock.patch.object(graph_mail, "graph_configured", return_value=False).start()
        self.addCleanup(mock.patch.stopall)
        self.client = TestClient(main.app)
        self._skip = auth.SKIP_AUTH
        auth.SKIP_AUTH = True
        db = database.SessionLocal()
        for m in TABLES:
            db.query(m).execution_options(include_deleted=True).delete()
        for cid, name in ((CO_A, "Company A"), (CO_B, "Company B"), (CO_C, "Company C")):
            db.add(models.HrEntity(id=cid, name=name))
        db.add(models.HrDepartment(id="d-acc", company_id=CO_A, name="Accounting", lead_email="", backup_email=""))
        db.add(models.HrDepartment(id="d-ops", company_id=CO_A, name="Operations", lead_email=HEAD, backup_email=""))
        db.add(models.HrDepartment(id="d-it", company_id=CO_A, name="IT", lead_email="", backup_email=""))
        people = ((ED, CO_A, "Accounting", "active"), (PEER, CO_A, "Accounting", "active"), (HEAD, CO_A, "Accounting", "active"),
                  (NODEPT, CO_A, "", "active"), (ADMIN, CO_A, "IT", "active"), (FULL, CO_A, "Operations", "active"),
                  (GONE, CO_A, "IT", "terminated"), (FAR, CO_B, "Accounting", "active"))
        for i, (em, co, dept, status) in enumerate(people):
            db.add(models.NexusEmployee(id=f"e{i}", first_name=em.split(".")[0].title(), last_name="T", work_email=em,
                                        company=co, department=dept, status=status, deleted_at=""))
        db.add(models.NexusRole(email=ADMIN, role="administrator", display_name="Ada Admin"))
        db.add(models.NexusRole(email=GONE, role="administrator", display_name="Gus Gone"))
        db.add(models.NexusGroup(id="g-vault", name="Vault Users", allowed_modules="credvault:editor"))
        db.add(models.NexusGroup(id="g-full", name="Vault Managers", allowed_modules="credvault:full"))
        db.add(models.NexusGroup(id=GROUP, name="Night Crew", allowed_modules=""))
        for em in (ED, PEER, HEAD, NODEPT, FAR):
            db.add(models.NexusGroupMember(group_id="g-vault", email=em))
        db.add(models.NexusGroupMember(group_id="g-full", email=FULL))
        db.commit()
        db.close()
        cache.module_grants.invalidate()
        cache.settings_config.invalidate()
        auth._role_cache.clear()

    def tearDown(self):
        auth.SKIP_AUTH = self._skip
        os.environ.pop("NEXUS_DEV_EMAIL", None)

    # ── helpers ────────────────────────────────────────────────────────────
    def _as(self, who):
        os.environ["NEXUS_DEV_EMAIL"] = who
        return self.client

    def _db(self):
        db = database.SessionLocal()
        self.addCleanup(db.close)
        return db

    def _body(self, **over):
        body = {"name": "Stripe", "dept": "Accounting", "type": "Password", "username": "pay@x.com", "tier": "Standard"}
        body.update(over)
        return body

    def _post(self, who, **over):
        return self._as(who).post("/credvault/credentials", json=self._body(secret=SECRET, **over))

    def _create(self, who, **over):
        r = self._post(who, **over)
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()["id"]

    def _refused(self, r, message=CV.NOT_YOUR_DEPT):
        """The own-department refusal, with the field the form marks."""
        self.assertEqual(r.status_code, 403, r.text)
        self.assertEqual(r.json()["detail"], {"code": "dept_not_yours", "field": "depts", "message": message})

    def _cred(self, cid):
        db = database.SessionLocal()
        try:
            c = db.get(models.VaultCredential, cid)
            db.expunge(c)
            return c
        finally:
            db.close()

    def _rows(self, cid):
        db = database.SessionLocal()
        try:
            return {(r.kind, r.value, r.level) for r in db.query(models.VaultCredentialAudience).filter_by(cred_id=cid).all()}
        finally:
            db.close()

    def _logs(self, action):
        db = database.SessionLocal()
        try:
            return db.query(models.VaultAccessLog).filter(models.VaultAccessLog.action == action).all()
        finally:
            db.close()

    def _bulk(self, who, **body):
        return self._as(who).post("/credvault/credentials/bulk-update", json=body)

    def _arm_walls(self):
        db = database.SessionLocal()
        db.add(models.NexusSetting(key="company_walls", value="on"))
        db.commit()
        db.close()
        cache.settings_config.invalidate()

    def _seed_cred(self, cid, name, owner, dept="Accounting", company=CO_A, secret=SECRET):
        """A login written straight to the table - for the tests that are about the log, not the form."""
        db = database.SessionLocal()
        db.add(models.VaultCredential(id=cid, name=name, dept=dept, company_id=company, owner_email=owner, created_by=owner,
                                      username="u", secret_enc=CV._enc(secret), secret_hash=CV._hash(secret),
                                      rotated_at=CV._now(), created_at=CV._now(), deleted_at=""))
        db.commit()
        db.close()

    def _seed_log(self, when, actor, action, cred="", cred_id="", detail=None, loc=""):
        db = database.SessionLocal()
        db.add(models.VaultAccessLog(id=str(uuid.uuid4()), actor_email=actor, actor_name=actor.split("@")[0], action=action,
                                     cred_id=cred_id, cred_name=cred, dept="Accounting", detail=detail, loc=loc, created_at=when))
        db.commit()
        db.close()


# ── Whose department a login is filed under ──────────────────────────────────
class DepartmentReachTests(_Base):
    def test_an_editor_files_a_login_under_their_own_department(self):
        # Act
        cid = self._create(ED)
        # Assert
        c = self._cred(cid)
        self.assertEqual((c.dept, c.company_id, c.owner_email), ("Accounting", CO_A, ED))
        self.assertEqual(self._rows(cid), {("department", "Accounting", "open")})

    def test_an_editor_cannot_file_under_another_department(self):
        # Act + Assert: the home department, a department row, and the same name at another company
        self._refused(self._post(ED, dept="Operations"))
        self._refused(self._post(ED, audiences=[_dept_row(CO_A, "Accounting"), _dept_row(CO_A, "Operations")]))
        self._refused(self._post(ED, audiences=[{"kind": "department", "value": "Operations", "level": "view"}]))
        self._refused(self._post(ED, companyId=CO_B))                   # company B has no Accounting department
        self.assertEqual(self._db().query(models.VaultCredential).count(), 0)

    def test_the_same_department_at_another_company_is_theirs_too(self):
        # Arrange: company B has an Accounting department too (Neil, 12/18/2026 -
        # Priyanka, GGCon > Accounting, filing a Greens Global login under Greens Global)
        db = self._db()
        db.add(models.HrDepartment(id="d-acc-b", company_id=CO_B, name="Accounting", lead_email="", backup_email=""))
        db.add(models.HrDepartment(id="d-ops-b", company_id=CO_B, name="Operations", lead_email="", backup_email=""))
        db.commit()
        # Act
        cid = self._create(ED, name="U-Haul Dealer", companyId=CO_B, audiences=[_dept_row(CO_B, "Accounting")])
        # Assert: filed at company B, and the form offers both Accountings and nothing else
        c = self._cred(cid)
        self.assertEqual((c.company_id, c.dept), (CO_B, "Accounting"))
        self.assertEqual(self._rows(cid), {("department", f"{CO_B}:Accounting", "open")})
        self.assertEqual(self._as(ED).get("/credvault/audience-options").json()["me"]["depts"],
                         [{"companyId": CO_A, "name": "Accounting"}, {"companyId": CO_B, "name": "Accounting"}])
        # Still never another department, at either company
        self._refused(self._post(ED, name="Gate", companyId=CO_B, dept="Operations"))
        self._refused(self._post(ED, name="Gate", companyId=CO_B, audiences=[_dept_row(CO_B, "Operations")]))
        # A head's department follows the same rule: Hank heads Operations at A, so Operations at B is his too
        self.assertEqual(self._cred(self._create(HEAD, name="Gate B", companyId=CO_B, dept="Operations")).company_id, CO_B)

    def test_the_walls_still_keep_a_restricted_person_to_their_own_companies(self):
        # Arrange: company B has Accounting, and the walls are armed
        db = self._db()
        db.add(models.HrDepartment(id="d-acc-b", company_id=CO_B, name="Accounting", lead_email="", backup_email=""))
        db.commit()
        self._arm_walls()
        # Act + Assert: Ed works at company A, so company B is not his to file under
        self.assertEqual(self._post(ED, companyId=CO_B).status_code, 403)
        self._refused(self._post(ED, audiences=[_dept_row(CO_B, "Accounting")]))
        self.assertEqual(self._as(ED).get("/credvault/audience-options").json()["me"]["depts"],
                         [{"companyId": CO_A, "name": "Accounting"}])

    def test_a_company_row_is_never_an_editors_to_add(self):
        # Act + Assert: one company, and "every company"
        self._refused(self._post(ED, audiences=[{"kind": "company", "value": CO_A}]))
        self._refused(self._post(ED, audiences=[_dept_row(CO_A, "Accounting"), {"kind": "company", "value": ""}]))
        self.assertEqual(self._db().query(models.VaultCredential).count(), 0)

    def test_a_person_with_no_department_is_told_to_ask_for_one(self):
        self._refused(self._post(NODEPT), message=CV.NO_DEPT_YET)

    def test_a_restricted_person_never_files_a_login_under_no_department(self):
        # Act + Assert: a new login with a blank department (the form never sends one; the API could)
        self._refused(self._post(ED, dept=""))
        self.assertEqual(self._db().query(models.VaultCredential).count(), 0)
        # ...nor an import row with none
        r = self._as(ED).post("/credvault/import", json={"rows": [{"name": "Loose", "username": "l", "secret": SECRET, "department": ""}]})
        self.assertEqual((r.json()["imported"], r.json()["refused"]), (0, [{"name": "Loose", "reason": "no department - file it under yours"}]))
        # ...nor an edit that takes their login out of its department
        cid = self._create(ED)
        self._refused(self._as(ED).patch(f"/credvault/credentials/{cid}", json=self._body(dept="", audiences=[])))
        self.assertEqual(self._cred(cid).dept, "Accounting")
        # An administrator still may
        self.assertEqual(self._post(ADMIN, name="No Home", dept="").status_code, 200)

    def test_a_head_files_under_the_department_they_head(self):
        # Arrange: Hank works in Accounting and heads Operations; Pia is IT's backup head
        db = self._db()
        db.get(models.HrDepartment, "d-it").backup_email = PEER
        db.commit()
        # Act + Assert
        ops = self._create(HEAD, name="Gate", dept="Operations")
        self.assertEqual(self._cred(ops).dept, "Operations")
        self._create(HEAD, name="Books")                                  # their own department still
        self._create(PEER, name="Router", dept="IT")                      # a backup head counts
        self._refused(self._post(HEAD, name="Switch", dept="IT"))         # not one Hank heads

    def test_an_administrator_and_a_full_grant_file_anywhere(self):
        # Act
        a = self._create(ADMIN, name="Bank", dept="Accounting", audiences=[{"kind": "company", "value": CO_A}])
        f = self._create(FULL, name="Domain", dept="IT", audiences=[_dept_row(CO_A, "IT"), _dept_row(CO_A, "Accounting")])
        # Assert
        self.assertEqual(self._rows(a), {("company", CO_A, "open")})
        self.assertEqual(self._rows(f), {("department", f"{CO_A}:IT", "open"), ("department", f"{CO_A}:Accounting", "open")})

    def test_an_edit_keeps_what_the_login_has_but_adds_nothing_outside_reach(self):
        # Arrange: an administrator files it under two departments and hands it to Ed
        two = [_dept_row(CO_A, "Accounting"), _dept_row(CO_A, "Operations")]
        cid = self._create(ADMIN, name="Shared Drive", companyId=CO_A, audiences=two)
        self.assertEqual(self._as(ADMIN).post(f"/credvault/credentials/{cid}/transfer", json={"ownerEmail": ED}).status_code, 200)
        both = {("department", f"{CO_A}:Accounting", "open"), ("department", f"{CO_A}:Operations", "open")}

        def patch(**over):
            return self._as(ED).patch(f"/credvault/credentials/{cid}", json=self._body(**{"name": "Shared Drive", "audiences": two, **over}))
        # Act + Assert: a rename with both rows sent back saves, and both rows stay
        r = patch(name="Shared Drive (Team)")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self._cred(cid).name, "Shared Drive (Team)")
        self.assertEqual(self._rows(cid), both)
        # A third department, or a company row, is not Ed's to add - and nothing is saved
        self._refused(patch(audiences=two + [_dept_row(CO_A, "IT")]))
        self._refused(patch(audiences=two + [{"kind": "company", "value": CO_A}]))
        self._refused(patch(dept="IT"))
        self.assertEqual(self._rows(cid), both)
        self.assertEqual(self._cred(cid).dept, "Accounting")
        # Taking a row off is fine; putting it back is adding it
        self.assertEqual(patch(name="Shared Drive (Team)", audiences=two[:1]).status_code, 200)
        self.assertEqual(self._rows(cid), {("department", f"{CO_A}:Accounting", "open")})
        self._refused(patch(name="Shared Drive (Team)"))

    def test_an_older_login_with_no_home_company_is_still_its_owners_to_edit(self):
        # Arrange: filed before logins carried a company - no home company, a plain "IT" row - and owned by Ed (Accounting)
        self._seed_cred("old", "Legacy Router", ED, dept="IT", company="")
        db = self._db()
        db.add(models.VaultCredentialAudience(id="a-old", cred_id="old", kind="department", value="IT", level="open",
                                              created_at=CV._now(), created_by=ADMIN))
        db.commit()

        def patch(**over):
            return self._as(ED).patch("/credvault/credentials/old", json=self._body(name="Legacy Router", dept="IT", **over))
        # Act + Assert: the form now sends a company, and writes the row out with it - neither is "adding" a department
        self.assertEqual(patch(companyId=CO_A, secret="An0ther-Strong-Pass!").status_code, 200)
        self.assertEqual(patch(companyId=CO_A, audiences=[_dept_row(CO_A, "IT")]).status_code, 200)
        self.assertEqual(self._rows("old"), {("department", f"{CO_A}:IT", "open")})
        # ...but a department it never had is still refused
        self._refused(patch(companyId=CO_A, audiences=[_dept_row(CO_A, "IT"), _dept_row(CO_A, "Operations")]))

    def test_import_leaves_out_a_row_outside_the_importers_department(self):
        # Act
        r = self._as(ED).post("/credvault/import", json={"rows": [
            {"name": "Mine", "username": "m", "secret": SECRET, "department": "Accounting"},
            {"name": "Theirs", "username": "t", "secret": SECRET, "department": "Operations"},
            {"name": "Wide", "username": "w", "secret": SECRET, "department": "Accounting",
             "audiences": [{"kind": "company", "value": CO_A}]},
            {"name": "Elsewhere", "username": "e", "secret": SECRET, "department": "Accounting", "companyId": CO_B},
        ]})
        # Assert
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual((r.json()["imported"], r.json()["skipped"]), (1, 0))
        self.assertEqual(r.json()["refused"], [{"name": n, "reason": "not your department"} for n in ("Theirs", "Wide", "Elsewhere")])
        self.assertEqual([c.name for c in self._db().query(models.VaultCredential).all()], ["Mine"])
        self.assertEqual([log.cred_name for log in self._logs("Imported")], ["1 credentials"])

    def test_a_head_imports_into_the_department_they_head(self):
        r = self._as(HEAD).post("/credvault/import", json={"rows": [
            {"name": "Gate", "username": "g", "secret": SECRET, "department": "Operations"},
            {"name": "Switch", "username": "s", "secret": SECRET, "department": "IT"}]})
        self.assertEqual((r.json()["imported"], r.json()["refused"]), (1, [{"name": "Switch", "reason": "not your department"}]))

    def test_audience_options_say_where_a_person_may_file(self):
        def me(who):
            return self._as(who).get("/credvault/audience-options").json()["me"]
        self.assertEqual(me(ED), {"companyId": CO_A, "dept": "Accounting", "anyDept": False,
                                  "depts": [{"companyId": CO_A, "name": "Accounting"}]})
        self.assertEqual(me(HEAD)["depts"], [{"companyId": CO_A, "name": "Accounting"}, {"companyId": CO_A, "name": "Operations"}])
        self.assertEqual((me(NODEPT)["anyDept"], me(NODEPT)["depts"]), (False, []))
        for who in (ADMIN, FULL):
            self.assertEqual((me(who)["anyDept"], me(who)["depts"]), (True, []), who)

    def test_the_import_template_lists_only_the_departments_in_reach(self):
        def lists(who):
            r = self._as(who).get("/credvault/import-template")
            self.assertEqual(r.status_code, 200, r.text)
            ws = openpyxl.load_workbook(io.BytesIO(r.content))["Lists"]
            return [c.value for c in ws["A"][1:] if c.value], sorted(c.value for c in ws["D"][1:] if c.value)
        self.assertEqual(lists(ED), (["Company A"], ["Accounting"]))
        self.assertEqual(lists(HEAD), (["Company A"], ["Accounting", "Operations"]))
        self.assertEqual(lists(ADMIN)[1], ["Accounting", "IT", "Operations"])


# ── Edit several at once ─────────────────────────────────────────────────────
class BulkUpdateTests(_Base):
    def test_it_sets_the_fields_given_and_leaves_the_rest(self):
        # Arrange
        a = self._create(ADMIN, name="Alpha", username="a@x.com", url="https://a.example.com", note="first", totpSecret=TOTP_KEY)
        b = self._create(ADMIN, name="Bravo", username="b@x.com", dept="IT", note="second", expiresAt="2027-06-30")
        before = {i: self._cred(i) for i in (a, b)}
        # Act
        r = self._bulk(ADMIN, ids=[a, b], tier="High", type="API key", rotationMax=30, backupOwner=PEER)
        # Assert
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json(), {"updated": 2, "selected": 2})
        for i in (a, b):
            c, was = self._cred(i), before[i]
            self.assertEqual((c.tier, c.type, c.rotation_max, c.backup_owner_email), ("High", "API key", 30, PEER))
            for field in ("name", "username", "secret_hash", "secret_enc", "url", "note", "dept", "company_id", "site_id",
                          "owner_email", "expires_at", "rotated_at", "totp_enc", "prev_secret_enc"):
                self.assertEqual(getattr(c, field), getattr(was, field), (c.name, field))
        self.assertTrue(self._cred(a).totp_enc)
        self.assertEqual(self._cred(b).expires_at, "2027-06-30")

    def test_scope_replaces_companies_and_departments_and_keeps_people_and_groups(self):
        # Arrange
        cid = self._create(ADMIN, name="Portal", companyId=CO_A, audiences=[
            _dept_row(CO_A, "Accounting"), {"kind": "company", "value": CO_C}, {"kind": "person", "value": PEER},
            {"kind": "group", "value": GROUP}, {"kind": "only_group", "value": GROUP}])
        # Act: a person row slipped into `scope` is not a company or a department, so it is dropped
        r = self._bulk(ADMIN, ids=[cid], companyId=CO_A, dept="Operations",
                       scope=[_dept_row(CO_A, "Operations", "view"), {"kind": "company", "value": CO_B}, {"kind": "person", "value": ED}])
        # Assert
        self.assertEqual(r.json(), {"updated": 1, "selected": 1})
        self.assertEqual(self._rows(cid), {("person", PEER, "open"), ("group", GROUP, "open"), ("only_group", GROUP, "open"),
                                           ("department", f"{CO_A}:Operations", "view"), ("company", CO_B, "open")})
        self.assertEqual(self._cred(cid).dept, "Operations")
        fields = [d["field"] for log in self._logs("Edited") for d in log.detail]
        self.assertEqual(sorted(fields), ["Department", "Who Can Open"])

    def test_adding_a_company_keeps_everything_the_login_already_had(self):
        # Arrange: one filed under Accounting with a person, and one from before the rows (its department opens it)
        cid = self._create(ADMIN, name="Portal", companyId=CO_A, audiences=[_dept_row(CO_A, "Accounting"), {"kind": "person", "value": PEER}])
        self._seed_cred("old-1", "Legacy", ADMIN, dept="Accounting", company=CO_A)
        # Act: add company B and Operations; Accounting sent again is not a second row
        r = self._bulk(ADMIN, ids=[cid, "old-1"], scopeMode="add", companyId=CO_B, dept="Operations",
                       scope=[{"kind": "company", "value": CO_B}, _dept_row(CO_A, "Operations"), _dept_row(CO_A, "Accounting")])
        # Assert: nothing taken away, the new rows added, and the home company and department where they were
        self.assertEqual(r.json(), {"updated": 2, "selected": 2})
        self.assertEqual(self._rows(cid), {("department", f"{CO_A}:Accounting", "open"), ("person", PEER, "open"),
                                           ("company", CO_B, "open"), ("department", f"{CO_A}:Operations", "open")})
        self.assertEqual(self._rows("old-1"), {("department", "Accounting", "open"), ("company", CO_B, "open"),
                                               ("department", f"{CO_A}:Operations", "open")})
        for i in (cid, "old-1"):
            self.assertEqual((self._cred(i).dept, self._cred(i).company_id), ("Accounting", CO_A))

    def test_it_skips_what_the_caller_cannot_modify_and_the_trash(self):
        # Arrange
        mine = self._create(ED, name="Mine")
        theirs = self._create(PEER, name="Theirs")
        trashed = self._create(ED, name="Trashed")
        self.assertEqual(self._as(ED).delete(f"/credvault/credentials/{trashed}").status_code, 200)
        # Act
        r = self._bulk(ED, ids=[mine, theirs, trashed, "no-such-id"], tier="High")
        # Assert
        self.assertEqual(r.json(), {"updated": 1, "selected": 1})
        self.assertEqual([self._cred(i).tier for i in (mine, theirs, trashed)], ["High", "Standard", "Standard"])
        self.assertEqual([log.cred_id for log in self._logs("Edited")], [mine])

    def test_it_skips_a_login_across_the_company_wall(self):
        # Arrange
        near = self._create(ADMIN, name="Near")
        self._seed_cred("far-1", "Far", FAR, company=CO_B)
        self._arm_walls()
        # Act
        r = self._bulk(ADMIN, ids=[near, "far-1"], tier="High")
        # Assert
        self.assertEqual(r.json(), {"updated": 1, "selected": 1})
        self.assertEqual((self._cred(near).tier, self._cred("far-1").tier), ("High", "Standard"))

    def test_one_edited_row_per_changed_login_and_none_for_an_unchanged_one(self):
        # Arrange
        low = self._create(ADMIN, name="Low")
        high = self._create(ADMIN, name="Already High", tier="High")
        # Act
        r = self._bulk(ADMIN, ids=[low, high], tier="High")
        # Assert
        self.assertEqual(r.json(), {"updated": 1, "selected": 2})
        logs = self._logs("Edited")
        self.assertEqual([(log.cred_id, log.detail) for log in logs], [(low, [{"field": "Tier", "from": "Standard", "to": "High"}])])

    def test_a_company_move_is_logged_by_name(self):
        # Arrange
        cid = self._create(ADMIN, name="Mover", companyId=CO_A)
        # Act
        r = self._bulk(ADMIN, ids=[cid], companyId=CO_B, scope=[{"kind": "company", "value": CO_B, "level": "open"}])
        # Assert
        self.assertEqual(r.json(), {"updated": 1, "selected": 1})
        self.assertEqual(self._cred(cid).company_id, CO_B)
        [detail] = [log.detail for log in self._logs("Edited")]
        self.assertIn({"field": "Company", "from": "Company A", "to": "Company B"}, detail)      # names, never ids
        self.assertEqual(self._rows(cid), {("company", CO_B, "open")})

    def test_the_single_edit_still_logs_a_save_that_changed_nothing(self):
        # Arrange
        cid = self._create(ADMIN, name="Same")
        # Act: the form saved as it was opened
        r = self._as(ADMIN).patch(f"/credvault/credentials/{cid}", json=self._body(name="Same"))
        # Assert
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual([(log.cred_id, log.detail) for log in self._logs("Edited")], [(cid, None)])

    def test_a_restricted_move_to_another_department_changes_nothing(self):
        # Arrange
        ids = [self._create(ED, name="One"), self._create(ED, name="Two")]
        # Act
        r = self._bulk(ED, ids=ids, tier="High", companyId=CO_A, dept="Operations", scope=[_dept_row(CO_A, "Operations")])
        # Assert
        self._refused(r)
        for i in ids:
            self.assertEqual((self._cred(i).tier, self._cred(i).dept), ("Standard", "Accounting"))
            self.assertEqual(self._rows(i), {("department", "Accounting", "open")})
        self.assertEqual(self._logs("Edited"), [])
        # Inside their own department the same person edits several at once.
        self.assertEqual(self._bulk(ED, ids=ids, tier="High", scope=[_dept_row(CO_A, "Accounting")]).json(), {"updated": 2, "selected": 2})

    def test_a_login_that_cannot_take_the_change_stops_all_of_them_by_name(self):
        # Arrange: Pia owns Zulu, so she cannot also be its backup owner
        alpha = self._create(ADMIN, name="Alpha")
        zulu = self._create(PEER, name="Zulu")
        # Act
        r = self._bulk(ADMIN, ids=[alpha, zulu], tier="High", backupOwner=PEER)
        # Assert
        self.assertEqual((r.status_code, r.json()["detail"]), (400, "Zulu: The backup owner must be someone other than the owner"))
        for i in (alpha, zulu):
            self.assertEqual((self._cred(i).tier, self._cred(i).backup_owner_email), ("Standard", ""))
        self.assertEqual(self._logs("Edited"), [])

    def test_owner_hands_the_logins_over_and_logs_it(self):
        # Arrange: Pia is the backup owner of one and already owns the other
        moved = self._create(ADMIN, name="Moved", backupOwner=PEER)
        hers = self._create(PEER, name="Hers")
        # Act
        r = self._bulk(ADMIN, ids=[moved, hers], owner=PEER.upper())
        # Assert
        self.assertEqual(r.json(), {"updated": 1, "selected": 2})
        c = self._cred(moved)
        self.assertEqual((c.owner_email, c.backup_owner_email), (PEER, ""))        # the new owner stops being its backup
        logs = self._logs("Transferred")
        self.assertEqual([log.cred_id for log in logs], [moved])
        self.assertEqual(logs[0].detail[0], {"field": "Owner", "from": ADMIN, "to": PEER})
        self.assertEqual(self._logs("Edited"), [])
        bells = self._db().query(models.NexusNotification).filter_by(recipient=PEER, title="Passwords - You Are Now the Owner").all()
        self.assertEqual([b.ref_id for b in bells], [moved])

    def test_the_new_owner_cannot_also_be_the_backup_owner(self):
        cid = self._create(ADMIN, name="Solo")
        r = self._bulk(ADMIN, ids=[cid], owner=PEER, backupOwner=PEER.upper())
        self.assertEqual((r.status_code, r.json()["detail"]), (400, "The backup owner must be someone other than the owner"))
        self.assertEqual((self._cred(cid).owner_email, self._cred(cid).backup_owner_email), (ADMIN, ""))

    def test_the_new_owner_must_be_in_nexus_people(self):
        cid = self._create(ADMIN, name="Solo")
        r = self._bulk(ADMIN, ids=[cid], owner="stranger" + D)
        self.assertEqual((r.status_code, r.json()["detail"]), (400, "The new owner must be someone in Nexus People"))
        self.assertEqual(self._cred(cid).owner_email, ADMIN)
        self.assertEqual(self._logs("Transferred"), [])

    def test_the_home_department_moves_only_with_the_rows_that_open_it(self):
        # Arrange
        cid = self._create(ADMIN, name="Books")
        # Act: a department with no scope would leave Accounting's row behind, so it is not a move at all
        r = self._bulk(ADMIN, ids=[cid], dept="Operations", companyId=CO_B)
        # Assert
        self.assertEqual((r.status_code, r.json()), (200, {"updated": 0, "selected": 1}))
        self.assertEqual((self._cred(cid).dept, self._cred(cid).company_id), ("Accounting", CO_A))
        self.assertEqual(self._rows(cid), {("department", "Accounting", "open")})

    def test_rotate_every_is_a_number_of_days(self):
        cid = self._create(ADMIN, name="Books")
        for days in (0, -5):
            r = self._bulk(ADMIN, ids=[cid], rotationMax=days)
            self.assertEqual((r.status_code, r.json()["detail"]), (400, "Rotate Every must be a number of days"), days)
        # The single edit never stores zero or negative days either: it keeps what the login had
        self.assertEqual(self._as(ADMIN).patch(f"/credvault/credentials/{cid}", json=self._body(name="Books", rotationMax=-7)).status_code, 200)
        self.assertEqual(self._cred(cid).rotation_max, 90)


# ── The month in counts, and the file that sends itself ──────────────────────
def _row(action, cred_id="", name="", detail=None, loc=""):
    return SimpleNamespace(id=str(uuid.uuid4()), action=action, cred_id=cred_id, cred_name=name, detail=detail, loc=loc)


PW = [{"field": "Password", "from": "x", "to": "y"}]
TIER_UP = [{"field": "Tier", "from": "Standard", "to": "High"}]
OWNER_MOVE = [{"field": "Owner", "from": "a@x.com", "to": "b@x.com"}]
# A month is the company's own (Pacific): December starts at 08:00 UTC on 12/01, November at 07:00 UTC on 11/01.
NOV, DEC, OCT = "2026-11-15T18:00:00+00:00", "2026-12-01T08:00:01+00:00", "2026-10-31T23:59:59+00:00"
NOV_LAST_EVENING, OCT_LAST_EVENING = "2026-12-01T05:00:00+00:00", "2026-11-01T03:00:00+00:00"   # 9:00 PM and 8:00 PM Pacific the day before
PRIVATE = ("My Bank Personal", "Eds Diary Login")


class MonthlyPureTests(unittest.TestCase):
    def test_the_month_before_january_is_december_of_the_year_before(self):
        self.assertEqual(VM.month_before(date(2026, 1, 15)), ("2025-12-01", "2026-01-01", "December 2025"))
        self.assertEqual(VM.month_before(date(2026, 3, 31)), ("2026-02-01", "2026-03-01", "February 2026"))

    def test_december_ends_on_the_first_of_january(self):
        self.assertEqual(VM.month_of(date(2026, 12, 31)), ("2026-12-01", "2027-01-01", "December 2026"))
        self.assertEqual(VM.month_of(date(2026, 2, 28)), ("2026-02-01", "2026-03-01", "February 2026"))

    def test_summary_counts_each_kind_and_never_the_personal_vault(self):
        # Arrange
        rows = [
            _row("Created", "c1"), _row("Created", "c2"), _row("Imported", name="12 credentials"),
            _row("Edited", "c1", detail=PW), _row("Edited", "c1", detail=PW), _row("Transferred", "c1", detail=OWNER_MOVE), _row("Edited", "c2", detail=TIER_UP),   # c1's password changed twice: one login
            _row("Edited", "c9"),                                                             # a save that changed nothing is not a change
            _row("Removed", "c3"), _row("Deleted Permanently", "c3"), _row("Recovered", "c4"),
            _row("Shared", "c1"), _row("Shared Outside", "c2"), _row("Revealed", "c1"), _row("Copied", "c1"),
            _row("Requested", "c1"), _row("Head Approved"),                                   # not counted anywhere
            _row("Created", "p1", loc="personal"), _row("Revealed", "p1", loc="personal"), _row("Edited", "p1", detail=PW, loc="personal"),
        ]
        # Act
        s = VM.summary(rows)
        # Assert
        self.assertEqual(s, {"added": 14, "changed": 2, "passwords": 1, "trashed": 1, "deleted": 1, "recovered": 1,
                             "shared": 2, "opened": 2})

    def test_words_leave_out_a_count_at_zero(self):
        zero = dict.fromkeys(("added", "changed", "passwords", "trashed", "deleted", "recovered", "shared", "opened"), 0)
        self.assertEqual(VM.words(zero), "no login was added, changed or deleted")
        self.assertEqual(VM.words({**zero, "added": 2, "trashed": 1, "opened": 9}), "2 added - 1 moved to the trash")
        self.assertEqual(VM.words({**zero, "changed": 3}), "3 changed")
        self.assertEqual(VM.words({**zero, "added": 12, "changed": 30, "passwords": 8, "deleted": 1, "recovered": 2, "shared": 4}),
                         "12 added - 30 changed (8 with a new password) - 1 deleted for good - 2 recovered - 4 shared")

    def test_the_workbook_opens_with_three_sheets_and_only_the_listed_columns(self):
        # Arrange: a row that carries a password by mistake - the sheet writes its headers' columns only
        s = VM.summary([_row("Created", "c1")])
        logins = [{"Name": "Stripe", "Owner": "Ed", "Backup Owner": "", "Health": "Weak Password", "Password": SECRET}]
        activity = [{"When (Pacific)": "11/15/2026 10:00 AM", "Who": "Ed", "Action": "Created", "Login": "Stripe"}]
        # Act
        data = VM.workbook("November 2026", s, logins, activity)
        # Assert
        self.assertIsInstance(data, bytes)
        wb = openpyxl.load_workbook(io.BytesIO(data))
        self.assertEqual(wb.sheetnames, ["Summary", "Who Can Open What", "Activity"])
        self.assertEqual(wb["Summary"]["A1"].value, "Passwords - November 2026")
        facts = {r[0]: r[1] for r in wb["Summary"].iter_rows(min_row=2, values_only=True) if r[0]}
        self.assertEqual((facts["Added"], facts["Logins at the End of the Month"], facts["Need Attention"], facts["No Backup Owner"]), (1, 1, 1, 1))
        self.assertEqual([c.value for c in wb["Who Can Open What"][1]], VM.LOGIN_HEADERS)
        self.assertEqual([c.value for c in wb["Activity"][1]], VM.ACTIVITY_HEADERS)
        self.assertNotIn("Password", VM.LOGIN_HEADERS)
        cells = [str(v) for ws in wb for r in ws.iter_rows(values_only=True) for v in r if v is not None]
        self.assertIn("Stripe", cells)
        self.assertNotIn(SECRET, cells)

    def test_what_a_person_typed_is_only_ever_text_in_the_file(self):
        # Arrange: a name Excel would run as a formula, and one with a control character openpyxl refuses
        s = VM.summary([])
        logins = [{"Name": '=HYPERLINK("http://evil.example","Click")', "Owner": "+1 Ed", "Health": "Healthy"},
                  {"Name": "Router\x0b One", "Owner": "@ops", "Health": "Healthy", "Rotate Every (Days)": 90}]
        activity = [{"Action": "Edited", "Login": "-Minus", "Details": "Name: a\x00b -> =1+1"}]
        # Act: neither stops the file from being made
        wb = openpyxl.load_workbook(io.BytesIO(VM.workbook("November 2026", s, logins, activity)))
        # Assert
        rows = list(wb["Who Can Open What"].iter_rows(min_row=2, values_only=True))
        self.assertEqual((rows[0][0], rows[0][5]), ('\'=HYPERLINK("http://evil.example","Click")', "'+1 Ed"))
        self.assertEqual((rows[1][0], rows[1][5], rows[1][9]), ("Router One", "'@ops", 90))       # a number stays a number
        act = next(wb["Activity"].iter_rows(min_row=2, values_only=True))
        self.assertEqual((act[3], act[5]), ("'-Minus", "Name: ab -> =1+1"))                        # only a leading sign is a formula
        self.assertFalse(any(c.data_type == "f" for ws in wb for r in ws.iter_rows() for c in r))


class MonthlyAuditTests(_Base):
    TODAY = date(2026, 12, 1)

    def setUp(self):
        super().setUp()
        self._seed_cred("s1", "Stripe", ED)
        self._seed_cred("f1", "Fleet", PEER, dept="Operations")
        self._seed_log(NOV, ED, "Created", "Stripe", "s1")
        self._seed_log(NOV, ADMIN, "Edited", "Stripe", "s1", detail=PW)
        self._seed_log(NOV, ADMIN, "Revealed", PRIVATE[0], loc="personal")     # the first recipient's own Personal Vault
        self._seed_log(NOV, ED, "Revealed", PRIVATE[1], loc="personal")
        self._seed_log(OCT, ED, "Removed", "October Thing", "o1")
        self._seed_log(DEC, ED, "Removed", "December Thing", "d1")

    def _bells(self):
        db = database.SessionLocal()
        try:
            return db.query(models.NexusNotification).filter(models.NexusNotification.type == "vault_monthly").all()
        finally:
            db.close()

    def _run(self, today=None):
        db = database.SessionLocal()
        try:
            return CV.monthly_audit(db, today=today or self.TODAY)
        finally:
            db.close()

    def _mailed(self, fail=None):
        """Run with email switched on; returns (how many were told, the mails)."""
        sent = []

        def send(**kw):
            if fail:
                raise fail
            sent.append(kw)
            return {}
        with mock.patch.object(graph_mail, "graph_configured", return_value=True), mock.patch.object(graph_mail, "send_mail", side_effect=send):
            return self._run(), sent

    @staticmethod
    def _cells(data):
        wb = openpyxl.load_workbook(io.BytesIO(data))
        return wb, [str(v) for ws in wb for r in ws.iter_rows(values_only=True) for v in r if v is not None]

    def test_one_bell_for_each_person_who_manages_passwords(self):
        # Act
        told = self._run()
        # Assert: the administrator and the Full grant - not an editor, not someone who left
        self.assertEqual(told, 2)
        bells = self._bells()
        self.assertEqual(sorted(b.recipient for b in bells), sorted([ADMIN, FULL]))
        for b in bells:
            self.assertEqual((b.title, b.ref_id), ("Passwords - November 2026 Summary", "2026-11"))
            self.assertEqual(b.body, "In November 2026: 1 added - 1 changed (1 with a new password). 2 logins in all."
                                     " The file is under Export for an Audit in Passwords.")

    def test_it_runs_once_for_a_month_and_again_the_next(self):
        # Act
        first, again = self._run(), self._run(date(2026, 12, 20))
        # Assert
        self.assertEqual((first, again), (2, 0))
        self.assertEqual(len(self._bells()), 2)
        self.assertEqual(self._db().get(models.NexusSetting, CV.MONTHLY_MARK).value, "2026-11")
        # January sends December's.
        self.assertEqual(self._run(date(2027, 1, 1)), 2)
        self.assertEqual(sorted(b.ref_id for b in self._bells()), ["2026-11", "2026-11", "2026-12", "2026-12"])

    def test_the_mail_carries_one_file_each_with_no_secret_and_no_personal_vault_row(self):
        # Act
        told, sent = self._mailed()
        # Assert
        self.assertEqual(told, 2)
        self.assertEqual(sorted(m["to"][0] for m in sent), sorted([ADMIN, FULL]))
        hashed = self._cred("s1").secret_hash
        for m in sent:
            self.assertEqual((len(m["to"]), m["subject"]), (1, "Passwords - November 2026 Audit"))
            self.assertNotIn(SECRET, m["html"])
            [(name, mime, data)] = m["attachments"]
            self.assertEqual((name, mime), ("Passwords Audit 11-2026.xlsx", VM.XLSX))
            wb, cells = self._cells(data)
            self.assertEqual(wb.sheetnames, ["Summary", "Who Can Open What", "Activity"])
            self.assertEqual([r[0] for r in wb["Who Can Open What"].iter_rows(min_row=2, values_only=True)], ["Fleet", "Stripe"])
            # November's two rows only: nothing from October or December, nothing from a Personal Vault.
            self.assertEqual(sorted(r[2] for r in wb["Activity"].iter_rows(min_row=2, values_only=True)), ["Created", "Edited"])
            for banned in (SECRET, hashed, self._cred("s1").secret_enc, "October Thing", "December Thing") + PRIVATE:
                self.assertFalse(any(banned in c for c in cells), banned)
        self.assertTrue(all(b.body.endswith(" The audit file is in your email.") for b in self._bells()))

    def test_a_month_is_the_companys_own_pacific_month(self):
        # Arrange: 9:00 PM Pacific on 11/30 and 8:00 PM Pacific on 10/31 - both already the next day in UTC
        self._seed_log(NOV_LAST_EVENING, ED, "Recovered", "Late November", "s1")
        self._seed_log(OCT_LAST_EVENING, ED, "Recovered", "Late October", "s1")
        # Act
        _, sent = self._mailed()
        # Assert: the file prints Pacific times, so its month is the Pacific month
        _, cells = self._cells(sent[0]["attachments"][0][2])
        self.assertIn("Late November", cells)
        self.assertIn("11/30/2026 09:00 PM", cells)
        self.assertNotIn("Late October", cells)

    def test_a_mail_that_fails_still_leaves_the_bell(self):
        told, sent = self._mailed(fail=graph_mail.GraphMailError("down"))
        self.assertEqual((told, sent), (2, []))
        self.assertTrue(all(b.body.endswith(" The file is under Export for an Audit in Passwords.") for b in self._bells()))

    def test_one_file_per_company_wall_and_none_for_an_empty_one(self):
        # Arrange: company B has one login and its own administrator; company C's administrator has nothing
        BEA, CAL = "bea.badmin" + D, "cal.cadmin" + D
        db = database.SessionLocal()
        for em, co in ((BEA, CO_B), (CAL, CO_C)):
            db.add(models.NexusEmployee(id=f"e-{co}", first_name=em.split(".")[0].title(), last_name="T", work_email=em,
                                        company=co, department="IT", status="active", deleted_at=""))
            db.add(models.NexusRole(email=em, role="administrator"))
        db.commit()
        db.close()
        self._seed_cred("far-1", "Far Portal", FAR, company=CO_B)
        self._seed_log(NOV, FAR, "Created", "Far Portal", "far-1")
        self._arm_walls()
        auth._role_cache.clear()
        # Act
        told, sent = self._mailed()
        # Assert
        self.assertEqual(told, 3)
        files = {m["to"][0]: self._cells(m["attachments"][0][2])[1] for m in sent}
        self.assertEqual(sorted(files), sorted([ADMIN, FULL, BEA]))
        for who in (ADMIN, FULL):
            self.assertIn("Stripe", files[who])
            self.assertNotIn("Far Portal", files[who])
        self.assertIn("Far Portal", files[BEA])
        self.assertNotIn("Stripe", files[BEA])
        # All three share one password. Inside company A that is a reused password; company B's
        # file must not say so - it would tell Bea the password is also used somewhere she cannot see.
        self.assertIn("Reused Password", files[ADMIN])
        self.assertNotIn("Reused Password", files[BEA])
        said = {b.recipient: b.body for b in self._bells()}
        self.assertNotIn(CAL, said)
        self.assertTrue(said[BEA].startswith("In November 2026: 1 added. 1 login in all."))
        self.assertTrue(said[ADMIN].startswith("In November 2026: 1 added - 1 changed (1 with a new password). 2 logins in all."))

    def test_an_empty_vault_tells_nobody(self):
        db = database.SessionLocal()
        db.query(models.VaultCredential).delete()
        db.query(models.VaultAccessLog).delete()
        db.commit()
        db.close()
        self.assertEqual(self._run(), 0)
        self.assertEqual(self._bells(), [])

    def test_the_automations_switch_turns_it_off(self):
        with mock.patch.object(CV.job_switch, "off", return_value=True) as off:
            self.assertEqual(CV.run_monthly_audit(), 0)
        off.assert_called_once_with("credvault_monthly")
        self.assertIsNone(self._db().get(models.NexusSetting, CV.MONTHLY_MARK))


class SummaryRouteTests(_Base):
    def test_two_months_counted_over_what_the_caller_may_read(self):
        # Arrange: Ed manages Stripe; Fleet is Pia's
        today = datetime.now(company_time.PACIFIC).date()             # the company's own day, as the route reads it
        this, last = VM.month_of(today), VM.month_before(today)
        now, then = this[0] + "T12:00:00+00:00", last[0] + "T12:00:00+00:00"
        self._seed_cred("s1", "Stripe", ED)
        self._seed_cred("f1", "Fleet", PEER)
        self._seed_log(now, ED, "Created", "Stripe", "s1")
        self._seed_log(now, PEER, "Edited", "Fleet", "f1", detail=PW)
        self._seed_log(now, PEER, "Revealed", "Stripe", "s1")
        self._seed_log(now, ED, "Revealed", PRIVATE[1], loc="personal")
        self._seed_log(then, ADMIN, "Removed", "Fleet", "f1")
        self._seed_log(then, ED, "Edited", "Stripe", "s1", detail=TIER_UP)
        self._seed_log(then, PEER, "Shared", "Fleet", "f1")

        def months(who):
            r = self._as(who).get("/credvault/summary")
            self.assertEqual(r.status_code, 200, r.text)
            return r.json()["months"]

        def counts(m):
            return {k: m[k] for k in ("added", "changed", "passwords", "trashed", "shared", "opened")}
        # Act
        ed, admin, full = months(ED), months(ADMIN), months(FULL)
        # Assert
        self.assertEqual([(m["month"], m["label"]) for m in ed], [(this[0][:7], this[2]), (last[0][:7], last[2])])
        self.assertEqual(set(ed[0]), {"month", "label", "words", "added", "changed", "passwords", "trashed", "deleted", "recovered",
                                      "shared", "opened"})
        self.assertEqual((ed[0]["words"], admin[0]["words"]), ("1 added", "1 added - 1 changed (1 with a new password)"))
        # Ed: his own actions and everything on the login he manages - never Pia's edit of hers, never a Personal Vault row.
        self.assertEqual(counts(ed[0]), {"added": 1, "changed": 0, "passwords": 0, "trashed": 0, "shared": 0, "opened": 1})
        self.assertEqual(counts(ed[1]), {"added": 0, "changed": 1, "passwords": 0, "trashed": 0, "shared": 0, "opened": 0})
        for whole in (admin, full):
            self.assertEqual(counts(whole[0]), {"added": 1, "changed": 1, "passwords": 1, "trashed": 0, "shared": 0, "opened": 1})
            self.assertEqual(counts(whole[1]), {"added": 0, "changed": 1, "passwords": 0, "trashed": 1, "shared": 1, "opened": 0})


def tearDownModule():
    database.engine.dispose()
    try:
        os.remove(_tmp_db.name)
    except (FileNotFoundError, PermissionError):
        pass


if __name__ == "__main__":
    unittest.main()
