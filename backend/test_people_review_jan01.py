"""People review (01/01/2027) - the fixes, pinned.

- A work email change, a status and Provision follow who a People editor may
  act on: the tier and the groups go with the address.
- Someone who left comes back through Change Status, never the profile save.
- A Microsoft 365 account somebody still works on is never blocked, renamed or
  released for an older record.
- A rehire's sign-in is turned back on; HR is told when it was not.
- Provision creates nothing where this site may not write to Microsoft.
- A manager gets a company's name, never its tax ID, notes or recipients.
- Where checklist tasks go names only the projects the caller may see.
- The right-to-work document number is sealed, and a screen gets its last four.
- An Indian mobile from Microsoft 365 is stored as an Indian number.
- A department's new name reaches job roles, openings, candidates and removed people.
- A rehire with two records reads the one that works here.
- Leave History holds the people with no company, as the People list does.
- The checklist's CSV carries no live formula.
- A bell never points at a Teams invite that was not sent; Microsoft's reason
  reaches the screen (424, never a 502).

Binds its own throwaway SQLite. Run ONE file per process:
    python -m pytest test_people_review_jan01.py -q
"""
import os
import tempfile
import unittest
from unittest import mock

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")
os.environ.setdefault("NEXUS_RATE_LIMIT", "off")

from fastapi import HTTPException  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

import auth  # noqa: E402
import cache  # noqa: E402
import database  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402
import person_secrets  # noqa: E402
from routers import hr, hr_checklists, hr_interviews, hr_microsoft  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)

D = "@greensglobal.com"
SUPER, EDITOR, ADA, BEN, CARL, NEW = f"super{D}", f"eddie{D}", f"ada{D}", f"ben{D}", f"carl{D}", f"new{D}"
A, B = "co-a", "co-b"
E = models.NexusEmployee


def tearDownModule():
    database.engine.dispose()
    try:
        os.remove(_tmp_db.name)
    except (FileNotFoundError, PermissionError):
        pass


class Base(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(main.app)
        p = mock.patch.object(auth, "SKIP_AUTH", True)
        p.start()
        self.addCleanup(p.stop)
        self.addCleanup(os.environ.pop, "NEXUS_DEV_EMAIL", None)
        db = database.SessionLocal()
        for m in (E, models.AuditLog, models.NexusRole, models.NexusGroup, models.NexusGroupMember,
                  models.NexusAccessScope, models.HrEntity, models.NexusSetting, models.HrDepartment,
                  models.HrCandidate, models.HrJobOpening, models.HrLeaveRequest, models.TaskProject,
                  models.NexusNotification, models.HrInterview, models.HrProvisionRun, models.HrRemovedIdentity):
            db.query(m).execution_options(include_deleted=True).delete()
        db.add(models.HrEntity(id=A, name="Co A", country="US", hr_contact_email=ADA, tax_id="12-3456789",
                               notes="HR only", invoice_recipients=["ap@x.com"]))
        db.add(models.HrEntity(id=B, name="Co B", country="IN", domains="indiaco.com"))
        for eid, em, co, code in (("e-sup", SUPER, A, "GG-001"), ("e-ed", EDITOR, A, "GG-002"), ("e-ada", ADA, A, "GG-003"),
                                  ("e-ben", BEN, A, "GG-004"), ("e-carl", CARL, B, "GG-005")):
            db.add(self.person(eid, em, co, code))
        db.add(models.NexusRole(email=SUPER, role="owner"))
        db.add(models.NexusRole(email=ADA, role="administrator"))
        db.add(models.NexusGroup(id="g-ed", name="People Editors", allowed_modules="hr:editor"))
        db.add(models.NexusGroupMember(group_id="g-ed", email=EDITOR))
        db.commit()
        db.close()
        self.clear()
        self.as_(EDITOR)
        self.graph = []
        for name, fn in (("_graph_token", lambda: "tok"), ("_entra_writes_enabled", lambda: True),
                         ("_graph_set_signin", lambda t, i, on: self.graph.append(("signin", i, on))),
                         ("_graph_revoke_sessions", lambda t, i: self.graph.append(("revoke", i))),
                         ("_graph_rename", lambda t, i, n: self.graph.append(("rename", i, n))),
                         ("_graph_remove_all_licenses", lambda t, i: self.graph.append(("license", i)) or "1 released")):
            self.patch(hr, name, fn)

    @staticmethod
    def person(eid, em, co=A, code="", **kw):
        return E(**{"id": eid, "first_name": em.split("@")[0].title(), "last_name": "T", "work_email": em, "company": co,
                    "employee_code": code or eid, "status": "active", "country": "", "deleted_at": "", **kw})

    def patch(self, obj, name, value):
        p = mock.patch.object(obj, name, value)
        p.start()
        self.addCleanup(p.stop)

    def clear(self):
        cache.module_grants.invalidate()
        cache.settings_config.invalidate()
        auth._role_cache.clear()
        auth.invalidate_external_cache()

    def as_(self, email):
        os.environ["NEXUS_DEV_EMAIL"] = email

    def add(self, *rows):
        db = database.SessionLocal()
        db.add_all(rows)
        db.commit()
        db.close()
        self.clear()

    def set(self, eid, **kw):
        db = database.SessionLocal()
        db.query(E).execution_options(include_deleted=True).filter_by(id=eid).update(kw)
        db.commit()
        db.close()
        self.clear()

    def row(self, model, ident):
        db = database.SessionLocal()
        try:
            return db.query(model).execution_options(include_deleted=True).filter_by(id=ident).one()
        finally:
            db.close()

    def level(self, email):
        self.clear()
        db = database.SessionLocal()
        try:
            return auth.level_for(email, db)
        finally:
            db.close()

    def save(self, eid, code=200, **body):
        r = self.client.patch(f"/hr/employees/{eid}", json=body)
        self.assertEqual(r.status_code, code, r.text)
        return r.json()


class WhoMayBeChanged(Base):
    def test_a_people_editor_cannot_move_an_administrators_access_to_another_address(self):
        for eid in ("e-sup", "e-ada", "e-ed"):                        # above them, and their own
            self.save(eid, 403, work_email=NEW)
        self.assertEqual((self.level(SUPER), self.level(ADA), self.level(NEW)), (5, 4, 1))
        self.save("e-ben", work_email=NEW)                            # someone at their own tier
        self.assertEqual(self.row(E, "e-ben").work_email, NEW)

    def test_saving_the_same_address_is_not_a_change(self):
        self.save("e-sup", work_email=SUPER.upper(), job_title="Founder")
        self.assertEqual(self.row(E, "e-sup").job_title, "Founder")

    def test_a_super_administrator_still_corrects_an_administrators_address(self):
        self.as_(SUPER)
        self.save("e-ada", work_email=NEW)
        self.assertEqual((self.level(NEW), self.level(ADA)), (4, 1))

    def test_a_member_of_a_super_administrators_group_counts_as_one(self):
        self.add(models.NexusGroup(id="g-ga", name="Global", is_global_admin=1),
                 models.NexusGroupMember(group_id="g-ga", email=BEN))
        self.save("e-ben", 403, work_email=NEW)

    def test_the_profile_save_keeps_change_statuss_rules(self):
        for eid in ("e-sup", "e-ada", "e-ed"):
            self.save(eid, 403, status="inactive")
            self.assertEqual(self.row(E, eid).status, "active")
        self.save("e-sup", status="active", job_title="Founder")      # unchanged: not a status change
        self.save("e-ben", status="inactive")
        self.set("e-ben", status="offboarded")
        self.assertIn("Change Status", self.save("e-ben", 400, status="active")["detail"])
        self.assertEqual(self.row(E, "e-ben").status, "offboarded")


class MicrosoftAccounts(Base):
    def leave(self, eid, status="offboarded"):
        db = database.SessionLocal()
        try:
            return hr.apply_status_change(db, db.get(E, eid), hr.StatusChangeIn(
                status=status, reason="x", effectiveDate="2026-12-01",
                offboarding={"mailboxAction": "remove", "freeUpLicense": True}), SUPER)
        finally:
            db.close()

    def test_an_old_record_never_closes_the_account_someone_still_works_on(self):
        self.set("e-ben", m365_id="MS-1")
        for theirs in ("", "ms-1"):                                   # the other record linked or not
            with self.subTest(theirs=theirs):
                self.set("e-ben", status="active")
                self.add(self.person("e-ben2", BEN, m365_id=theirs))
                self.assertIn("still works", self.leave("e-ben")["m365"]["skipped"])
                self.leave("e-ben")                                   # run again on someone who already left
                self.assertEqual(self.graph, [])
                db = database.SessionLocal()
                db.query(E).filter_by(id="e-ben2").delete()
                db.commit()
                db.close()

    def test_an_older_account_of_its_own_is_still_closed(self):
        self.set("e-ben", m365_id="MS-OLD")
        self.add(self.person("e-ben2", BEN, m365_id="MS-NEW"))
        self.leave("e-ben")
        self.assertEqual({g[1] for g in self.graph}, {"MS-OLD"})
        self.assertIn(("signin", "MS-OLD", False), self.graph)

    def hire_again(self):
        import after_saved
        self.patch(after_saved, "run_when_saved", lambda db, saved, then, **k: self.after.append(then))
        self.after = []
        self.set("e-ben", status="offboarded", m365_id="MS-1", personal_email="ben@home.test")
        self.add(models.HrCandidate(id="c-1", first_name="Ben", last_name="T", email="ben@home.test", company=A,
                                    stage="offer"))
        db = database.SessionLocal()
        try:
            emp = hr.create_employee_from_candidate(db, db.get(models.HrCandidate, "c-1"), SUPER)
            self.assertEqual((emp.id, emp.status), ("e-ben", "onboarding"))
            db.commit()
        finally:
            db.close()
        for then in self.after:
            then()

    def test_a_rehire_can_sign_in_again(self):
        self.hire_again()
        self.assertEqual(self.graph, [("signin", "MS-1", True), ("rename", "MS-1", "Ben T")])

    def test_hr_is_told_when_the_sign_in_stayed_off(self):
        def refuse(*a):
            raise RuntimeError("Graph 403")
        self.patch(hr, "_graph_set_signin", refuse)
        self.hire_again()
        db = database.SessionLocal()
        bells = db.query(models.NexusNotification).filter_by(title="Microsoft 365 Needs a Hand").all()
        db.close()
        self.assertEqual([b.recipient for b in bells], [ADA])
        self.assertIn("sign-in was not turned back on", bells[0].body)
        self.assertNotIn("renamed", bells[0].body)                     # that one worked

    def test_provision_creates_nothing_from_a_site_that_may_not_write(self):
        import m365_link
        self.patch(m365_link, "lookup", lambda token, addr: [])
        self.patch(hr, "_entra_writes_enabled", lambda: False)
        with mock.patch.object(hr_microsoft.httpx, "post") as post:
            r = self.client.post("/hr/employees/e-ben/provision", json={"work_email": BEN})
        self.assertEqual((r.status_code, r.json()["detail"]), (409, hr_microsoft.PROVISION_OFF))
        post.assert_not_called()
        db = database.SessionLocal()
        self.assertEqual(db.query(models.HrProvisionRun).count(), 0)
        db.close()
        self.assertFalse(self.client.get("/hr/employees/e-ben/m365-account").json()["canProvision"])

    def test_provision_never_moves_an_administrators_access(self):
        import m365_link
        self.patch(m365_link, "lookup", lambda token, addr: [])
        with mock.patch.object(hr_microsoft.httpx, "post") as post:
            r = self.client.post("/hr/employees/e-ada/provision", json={"work_email": NEW})
        self.assertEqual(r.status_code, 403, r.text)
        post.assert_not_called()

    def test_an_indian_mobile_from_microsoft_stays_indian(self):
        def account(gid, mail, **kw):
            return {"id": gid, "displayName": gid, "givenName": gid, "surname": "T", "mail": mail,
                    "userPrincipalName": mail, "accountEnabled": True, "mobilePhone": "9876543210", **kw}
        self.set("e-carl", m365_id="ms-carl", phone="")
        self.patch(hr, "_graph_directory", lambda token: [
            account("Asha", "asha@indiaco.com"), account("Ravi", f"ravi{D}", country="India"),
            account("Uma", f"uma{D}"), account("ms-carl", CARL)])
        db = database.SessionLocal()
        try:
            hr._pull_from_m365(db, SUPER)
            db.commit()
            got = {p.work_email: p.phone for p in db.query(E).all()}
        finally:
            db.close()
        india, us = "+91 98765 43210", "+1 (987) 654-3210"
        # Their company's country, Microsoft's own, neither (a US number), and a row already here.
        self.assertEqual([got[e] for e in ("asha@indiaco.com", f"ravi{D}", f"uma{D}", CARL)], [india, india, us, india])

    def test_the_directory_read_asks_for_the_country(self):
        answer = mock.Mock(is_success=True, json=lambda: {"value": []})
        with mock.patch.object(hr_microsoft.httpx, "get", return_value=answer) as get:
            hr_microsoft._graph_directory("tok")
        self.assertIn(",country,", get.call_args[0][0])


class WhatIsSent(Base):
    def test_a_manager_gets_a_companys_name_and_nothing_private(self):
        whole = self.client.get("/hr/entities").json()
        self.assertEqual({e["id"]: e["taxId"] for e in whole}[A], "12-3456789")
        self.add(models.NexusRole(email=BEN, role="manager"), models.NexusGroup(id="g-v", name="V", allowed_modules="hr:viewer"),
                 models.NexusGroupMember(group_id="g-v", email=BEN))
        self.set("e-ed", manager_email=BEN)
        self.as_(BEN)
        rows = self.client.get("/hr/entities").json()
        self.assertEqual([(e["id"], e["name"]) for e in rows], [(A, "Co A")])
        self.assertEqual(set(rows[0]), set(whole[0]))                  # the same keys, so no screen breaks
        self.assertEqual((rows[0]["taxId"], rows[0]["notes"], rows[0]["hrContactEmail"], rows[0]["invoiceRecipients"]),
                         ("", "", "", []))

    def test_checklist_places_name_only_projects_the_caller_may_see(self):
        self.add(models.TaskProject(id="p-open", name="Open", access_level="org"),
                 models.TaskProject(id="p-secret", name="Secret", access_level="restricted", owner_email=SUPER),
                 models.TaskProject(id="p-held", name="Held", access_level="restricted", owner_email=SUPER))
        url = f"/hr/checklists/task-place?entity_id={A}"
        names = lambda: {p["name"] for p in self.client.get(url).json()["projects"]}   # noqa: E731
        self.assertEqual(names(), {"Open"})
        put = lambda pid: self.client.put(url, json={"place": {"default": {"projectId": pid}}, "move": False}).status_code   # noqa: E731
        self.assertEqual(put("p-secret"), 400)
        self.as_(SUPER)
        self.assertEqual(names(), {"Open", "Secret", "Held"})
        self.assertEqual(put("p-held"), 200)
        self.as_(EDITOR)
        self.assertEqual(names(), {"Open", "Held"})                    # the one in use stays named
        self.assertEqual(put("p-held"), 200)

    def test_the_document_number_is_sealed_and_shown_one_press_at_a_time(self):
        out = self.save("e-ben", compliance={"docType": "national_id", "docNumber": " 123-45-6789 "})
        self.assertEqual((out["compliance"]["docNumberLast4"], "docNumber" in out["compliance"]), ("6789", False))
        held = self.row(E, "e-ben").compliance["docNumber"]
        self.assertTrue(person_secrets.is_sealed(held))
        listed = self.client.get("/hr/employees")
        self.assertNotIn("123-45-6789", listed.text)
        self.assertNotIn(person_secrets.PREFIX, listed.text)
        self.save("e-ben", compliance={"docNumberLast4": "6789", "status": "verified"})     # another field keeps it
        self.assertEqual(self.row(E, "e-ben").compliance["docNumber"], held)
        r = self.client.post("/hr/employees/e-ben/reveal", json={"what": "docNumber"})
        self.assertEqual((r.status_code, r.json()), (200, {"value": "123-45-6789"}))
        db = database.SessionLocal()
        logged = [(a.action, a.details) for a in db.query(models.AuditLog).all()]
        db.close()
        self.assertIn("Showed a right-to-work document number", [a for a, _ in logged])
        self.assertFalse([d for _, d in logged if "6789" in (d or "")])
        self.save("e-ben", compliance={"docNumber": ""})
        self.assertEqual(self.client.post("/hr/employees/e-ben/reveal", json={"what": "docNumber"}).status_code, 404)

    def test_a_number_kept_before_this_is_masked_too_and_sealed_on_the_next_save(self):
        self.set("e-ben", compliance={"docNumber": "P1234567"})
        row = next(e for e in self.client.get("/hr/employees").json() if e["id"] == "e-ben")
        self.assertEqual(row["compliance"], {"docNumberLast4": "4567"})
        self.save("e-ben", compliance={"status": "verified"})
        self.assertTrue(person_secrets.is_sealed(self.row(E, "e-ben").compliance["docNumber"]))

    def test_leave_history_holds_people_with_no_company(self):
        self.set("e-ben", company="")
        self.add(*[models.HrLeaveRequest(id=f"l-{e}", employee_id=e, leave_type="annual", start_date="2026-01-05",
                                         end_date="2026-01-05", days=1, status="approved", created_at="2026-01-01")
                   for e in ("e-ben", "e-ed", "e-carl")])
        self.patch(hr, "hr_scope", lambda user, db: auth.AdminScope({A}))
        self.assertEqual({r["employeeId"] for r in self.client.get("/hr/leave").json()}, {"e-ben", "e-ed"})
        self.patch(hr, "hr_scope", lambda user, db: {A})               # a company limit admits nobody untagged
        self.assertEqual({r["employeeId"] for r in self.client.get("/hr/leave").json()}, {"e-ed"})

    def test_the_checklist_csv_runs_nothing(self):
        text = hr_checklists._csv([["Jane", '=HYPERLINK("http://x")', "+1", None, 3]])
        self.assertIn("'=HYPERLINK", text)
        self.assertEqual(text.count("'"), 2)


class TheSameFactEverywhere(Base):
    def depts(self):
        self.add(models.HrDepartment(id="d-a", company_id=A, name="IT", sort_order=0),
                 models.HrDepartment(id="d-b", company_id=B, name="Ops", sort_order=0),
                 models.NexusGroup(id="r-shared", name="IT Associate", department="IT", is_job_role=1, company_id=""),
                 models.NexusGroup(id="r-own", name="IT Lead", department="it", is_job_role=1, company_id=A),
                 models.NexusGroup(id="r-b", name="B Lead", department="IT", is_job_role=1, company_id=B),
                 models.HrCandidate(id="c-a", first_name="Cy", company=A, department="IT"),
                 models.HrCandidate(id="c-b", first_name="Cy", company=B, department="IT"),
                 models.HrJobOpening(id="o-a", title="Dev", company=A, department="IT"))
        self.set("e-ben", department="IT")
        self.set("e-ed", department="IT", deleted_at="2026-12-01T00:00:00+00:00")
        self.as_(SUPER)

    def where(self):
        return {i: self.row(m, i).department for m, i in (
            (E, "e-ben"), (E, "e-ed"), (models.NexusGroup, "r-shared"), (models.NexusGroup, "r-own"),
            (models.NexusGroup, "r-b"), (models.HrCandidate, "c-a"), (models.HrCandidate, "c-b"), (models.HrJobOpening, "o-a"))}

    def test_a_departments_new_name_reaches_everything_in_it(self):
        self.depts()
        r = self.client.patch(f"/hr/entities/{A}/departments/d-a", json={"name": "Technology"})
        self.assertEqual(r.status_code, 200, r.text)
        t = "Technology"
        self.assertEqual(self.where(), {"e-ben": t, "e-ed": t, "r-shared": t, "r-own": t, "r-b": "IT",
                                        "c-a": t, "c-b": "IT", "o-a": t})
        names = [d["name"] for d in self.client.get(f"/hr/entities/{A}/departments").json()]
        self.assertNotIn("IT", names)

    def test_a_shared_role_stays_while_another_company_has_that_department(self):
        self.depts()
        self.add(models.HrDepartment(id="d-b2", company_id=B, name="IT", sort_order=1))
        r = self.client.delete(f"/hr/entities/{A}/departments/d-a", params={"reassign_to": "Ops"})
        self.assertEqual(r.status_code, 200, r.text)
        got = self.where()
        self.assertEqual((got["r-shared"], got["r-own"], got["c-a"], got["o-a"]), ("IT", "Ops", "Ops", "Ops"))

    def test_a_rehire_with_two_records_reads_the_one_that_works_here(self):
        from person_lookup import own_record
        self.set("e-ben", status="offboarded", created_at="2025-01-01")
        self.add(self.person("e-ben2", BEN, first_name="Benjamin", created_at="2026-12-01"))
        self.as_(BEN)
        self.assertEqual(self.client.get("/myhr/profile").json()["firstName"], "Benjamin")
        db = database.SessionLocal()
        try:
            self.assertEqual(own_record(db, BEN.upper()).id, "e-ben2")
            self.assertEqual(own_record(db, ADA).id, "e-ada")
            self.assertIsNone(own_record(db, ""))
            db.query(E).filter_by(id="e-ben2").delete()
            self.assertEqual(own_record(db, BEN).id, "e-ben")          # their only row, left or not
        finally:
            db.close()


class Interviews(Base):
    def book(self, meeting, **body):
        self.patch(hr_interviews, "_graph_create_meeting", meeting)
        self.patch(hr_interviews, "_graph_enable_recording", lambda iv: "")
        self.add(models.HrCandidate(id="c-1", first_name="Jane", last_name="Doe", email="jane@x.com", company=A,
                                    stage="screening"))
        return self.client.post("/hr/candidates/c-1/interviews", json={
            "at": "2027-02-01T18:00:00Z", "interviewer_emails": [BEN], "template_id": "none", **body})

    def bell(self):
        db = database.SessionLocal()
        try:
            return next(n.body for n in db.query(models.NexusNotification).filter_by(recipient=BEN).all()
                        if "interviewing" in n.body)
        finally:
            db.close()

    def refuse(self, *a, **k):
        raise HTTPException(424, "Microsoft Graph denied creating the meeting")

    def test_an_invite_that_was_not_sent_is_never_pointed_at(self):
        r = self.book(self.refuse)
        self.assertEqual((r.status_code, r.json()["inviteSent"]), (200, False), r.text)
        self.assertIn("could not be sent", self.bell())
        self.assertNotIn("see the Teams invite", self.bell())

    def test_one_that_was_sent_still_is(self):
        self.assertEqual(self.book(lambda *a, **k: {"eventId": "ev", "joinUrl": "https://teams"}).status_code, 200)
        self.assertIn("see the Teams invite", self.bell())

    def test_a_reschedule_microsoft_refused_says_why(self):
        self.add(models.HrInterview(id="iv-1", candidate_id="c-1", status="scheduled", at="2027-01-20T18:00:00Z",
                                    interviewer_emails=[BEN], organizer_email=EDITOR))
        r = self.book(self.refuse, replace_interview_id="iv-1")
        self.assertEqual(r.status_code, 424)                           # a 502's words never reach the screen
        self.assertIn("nothing changed", r.json()["detail"])


if __name__ == "__main__":
    unittest.main()
