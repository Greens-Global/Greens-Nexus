"""Filing that follows the record (Neil, 12/05/2026, the integration pass).

Pins where Nexus Sign files a sealed copy (esign._signed_folder):
  * a signed CHANGE ORDER goes to its job's folder, under Change Orders -
    the job's folder by construction_worker.media_folder, the one rule;
  * when the job's folder cannot be worked out (Egnyte not answering, a
    pinned folder that is missing) it files where it always has - the
    sender's folder - never nowhere;
  * an envelope ABOUT an employee who signed it (a meal period waiver, a
    policy acknowledgment) goes to that person's folder, not the HR
    sender's;
  * everything else is as before: a folder frozen at send wins, an envelope
    the subject did not sign files under its sender.

Run: python -m pytest test_signed_filing.py -q
"""
import os
import tempfile

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"
os.environ["NEXUS_SKIP_AUTH"] = "true"
os.environ.pop("ANTHROPIC_API_KEY", None)
os.environ.pop("SUPABASE_URL", None)

import construction_worker                      # noqa: E402
import egnyte_wiring                            # noqa: E402
import models                                   # noqa: E402
from construction_jobs_testkit import CREW, MGR_A, MGR_B, OUTSIDER, JobsBase, iso  # noqa: E402
from routers import esign                       # noqa: E402


class Base(JobsBase):
    tmp_db = _tmp.name

    def setUp(self):
        super().setUp()
        for m in (models.ConstructionChangeOrder,):
            self.db.query(m).delete()
        self.db.commit()
        self._real = [(construction_worker, "media_folder", construction_worker.media_folder),
                      (egnyte_wiring, "resolve_person_folder", egnyte_wiring.resolve_person_folder),
                      (egnyte_wiring, "effective", egnyte_wiring.effective)]
        egnyte_wiring.resolve_person_folder = lambda slot, emp, db: {"folder": f"/Shared/HR/{emp.work_email}"}
        egnyte_wiring.effective = lambda slot: ("Nexus Sign" if slot == "esign.work-subfolder" else "", "default")
        construction_worker.media_folder = lambda db, job, day, memo=None: (
            f"/Shared/Entities/Temecula/Construction/{job.name}/Daily Logs/{day[:7]}/{day}")

    def tearDown(self):
        for obj, name, real in self._real:
            setattr(obj, name, real)
        super().tearDown()

    def envelope(self, rid="r1", *, signer=CREW, sender=MGR_A, **kw):
        self.db.add(models.HrSignRequest(id=rid, title="Paper", status="completed", created_by=sender,
                                         created_at=iso(), **kw))
        self.db.add(models.HrSignParty(id=f"{rid}-p", request_id=rid, role_key="signer", email=signer,
                                       name="Signer", ordinal=1, party_role="signer", status="signed"))
        self.db.commit()
        return self.db.get(models.HrSignRequest, rid)


class ASignedChangeOrder(Base):
    def setUp(self):
        super().setUp()
        self.db.add(models.ConstructionChangeOrder(id="co1", project_id="pa", number="CO-001", title="Footings",
                                                   status="signed", esign_request_id="r1", signed_at="2026-12-04T18:00:00+00:00",
                                                   created_by=MGR_A, created_at=iso()))
        self.db.commit()

    def test_it_files_in_the_jobs_folder_under_change_orders(self):
        req = self.envelope(link_kind="change_order", link_id="co1", signer="owner@client.com")
        self.assertEqual(esign._signed_folder(self.db, req), "/Shared/Entities/Temecula/Construction/Job A/Change Orders")

    def test_a_job_folder_that_cannot_be_found_files_under_the_sender_as_before(self):
        def down(db, job, day, memo=None):
            raise construction_worker.PinnedFolderMissing("the pinned folder is not in Egnyte")
        construction_worker.media_folder = down
        req = self.envelope(link_kind="change_order", link_id="co1", signer="owner@client.com")
        self.assertEqual(esign._signed_folder(self.db, req), f"/Shared/HR/{MGR_A}/Nexus Sign")

    def test_another_envelope_naming_the_change_order_is_not_its_paper(self):
        req = self.envelope("r2", link_kind="change_order", link_id="co1", signer="owner@client.com")
        self.assertEqual(esign._signed_folder(self.db, req), f"/Shared/HR/{MGR_A}/Nexus Sign")


class APaperAboutAPerson(Base):
    def emp_id(self, email):
        return self.db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email == email).one().id

    def test_it_files_under_the_person_who_signed_not_the_sender(self):
        req = self.envelope(link_kind="meal_waiver", link_id="w1", employee_id=self.emp_id(CREW))
        self.assertEqual(esign._signed_folder(self.db, req), f"/Shared/HR/{CREW}/Nexus Sign")

    def test_a_paper_the_person_did_not_sign_files_under_the_sender(self):
        req = self.envelope(employee_id=self.emp_id(CREW), signer="someone@else.com")
        self.assertEqual(esign._signed_folder(self.db, req), f"/Shared/HR/{MGR_A}/Nexus Sign")

    def test_a_folder_frozen_at_send_still_wins(self):
        req = self.envelope(employee_id=self.emp_id(CREW), egnyte_folder="/Shared/Legal/Signed")
        self.assertEqual(esign._signed_folder(self.db, req), "/Shared/Legal/Signed")

    def test_a_person_with_no_folder_falls_back_to_the_sender(self):
        egnyte_wiring.resolve_person_folder = lambda slot, emp, db: (
            {"folder": ""} if emp.work_email == CREW else {"folder": f"/Shared/HR/{emp.work_email}"})
        req = self.envelope(employee_id=self.emp_id(CREW))
        self.assertEqual(esign._signed_folder(self.db, req), f"/Shared/HR/{MGR_A}/Nexus Sign")


class WhatAnEnvelopeIsAbout(Base):
    """`about` on the envelope detail: the record it opens, by that record's
    own module rule - not there for someone who could not open it."""

    def user(self, email, level):
        return {"email": email, "level": level, "role": "x"}

    def test_a_change_order_names_its_job_for_someone_on_the_job_only(self):
        self.db.add(models.ConstructionChangeOrder(id="co1", project_id="pa", number="CO-001", title="Footings",
                                                   status="signed", esign_request_id="r1", created_by=MGR_A,
                                                   created_at=iso()))
        self.db.commit()
        req = self.envelope(link_kind="change_order", link_id="co1", signer="owner@client.com")
        got = esign._about(self.db, req, self.user(MGR_A, 3))
        self.assertEqual((got["ref"], got["label"]), ("job:pa", "Change Order CO-001 - Job A"))
        self.assertIsNone(esign._about(self.db, req, self.user(MGR_B, 3)))      # the other company's manager

    def test_a_paper_about_a_person_names_them(self):
        emp = self.db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email == CREW).one()
        emp.id = "emp-crew"            # a real id's shape (the kit's carries the email)
        self.db.commit()
        req = self.envelope(link_kind="meal_waiver", link_id="w1", employee_id="emp-crew")
        got = esign._about(self.db, req, self.user(MGR_A, 3))
        self.assertEqual((got["ref"], got["email"]), ("person:emp-crew", CREW))
        self.assertTrue(got["label"])

    def test_an_envelope_about_nothing_nexus_keeps_has_no_line(self):
        self.assertIsNone(esign._about(self.db, self.envelope(), self.user(MGR_A, 3)))


class TheLibrarySaysWhatAPaperIsAbout(Base):
    """GET /documents/library: `aboutRefs` on a row, each by its record's own rule."""

    def setUp(self):
        super().setUp()
        self.db.add(models.ConstructionChangeOrder(id="co1", project_id="pa", number="CO-001", title="Footings",
                                                   status="signed", esign_request_id="r1", created_by=MGR_A,
                                                   created_at=iso()))
        emp = self.db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email == CREW).one()
        emp.id = "emp-crew"
        self.db.commit()
        self.envelope(link_kind="change_order", link_id="co1", signer=OUTSIDER)
        self.envelope("r2", link_kind="meal_waiver", link_id="w1", employee_id="emp-crew", signer=CREW)

    def row(self, rid):
        r = self.client.get("/documents/library")
        self.assertEqual(r.status_code, 200, r.text)
        return next(x for x in r.json() if x.get("signRequestId") == rid)

    def test_the_sender_on_the_job_sees_the_job_and_the_person(self):
        self.as_(MGR_A)
        co = self.row("r1")
        self.assertEqual((co["aboutRefs"], co["aboutName"]), (["job:pa"], "Job A"))
        self.assertEqual(self.row("r2")["aboutRefs"], ["person:emp-crew"])

    def test_a_signer_who_is_not_on_the_job_gets_the_paper_and_no_job(self):
        self.as_(OUTSIDER)
        self.assertNotIn("aboutRefs", self.row("r1"))
