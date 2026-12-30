"""Construction, the 12/29/2026 build - the bells and who is asked (Neil,
12/29/2026: "Go with your recommendations and do it all as one build").

Pins:
  * the missing-log bell opens Daily Logs on the job starting THAT day's log
    (`activity:<job>:<YYYY-MM-DD>`) and is settled by job and day - filing
    another day's log leaves it, a change of its wording breaks nothing, and
    a bell rung before the link carried the day still settles;
  * a manager or superintendent who left is never asked: the job's other
    managers are, else the manager tier of its company; a rehire still is;
  * a log whose author is the only reviewer on the lists goes to the
    company's manager tier - the bell, its reconcile check and Approvals;
  * Offboard hands the jobs a leaver ran to their backup (a manager by tier
    for the manager's part), their outside links go on working, and the
    job's own asks follow;
  * the inspection bell says Tomorrow, then Today, then Result Needed, and a
    record that cannot be read never stops the others;
  * sub papers ring for the step a paper is already inside, once;
  * a current drawing revision taken back tells the people who were told;
  * a daily log's hours in Approvals read as hours and minutes;
  * the ticket a finished job left open: its assignee's until it is closed;
  * marks long past are dropped from the loop's one row.

Run: python -m pytest test_construction_r3_d_bells.py -q -p no:cacheprovider
"""
import json
import os
import tempfile
from datetime import date, datetime, timezone
from unittest import mock

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"
os.environ["NEXUS_SKIP_AUTH"] = "true"
os.environ.pop("ANTHROPIC_API_KEY", None)
os.environ.pop("SUPABASE_URL", None)

import approvals_inbox          # noqa: E402
import bell_checks.construction as checks   # noqa: E402
import construction_field       # noqa: E402
import construction_notify      # noqa: E402
import leaver_asks              # noqa: E402
import models                   # noqa: E402
import vendor_compliance as vc  # noqa: E402
from construction_jobs_testkit import (A, ADMIN, CREW, CREW2, MGR_A, MGR_A2, OUTSIDER, JobsBase, iso)  # noqa: E402

DAY = "2026-11-02"                                             # a Monday; the site is on Pacific time
TUE_8AM = datetime(2026, 11, 3, 16, 0, tzinfo=timezone.utc)    # 8:00 AM Tuesday on site
N = models.NexusNotification
PDF = {"url": "data:application/pdf;base64,JVBERi0xLjQK", "mime_type": "application/pdf", "size_bytes": 9,
       "original_name": "A-201.pdf"}


class Base(JobsBase):
    tmp_db = _tmp.name

    def setUp(self):
        super().setUp()
        for m in (models.ConstructionOutsideLink, models.VendorCompliance, models.ConstructionDrawing):
            self.db.query(m).delete(synchronize_session=False)
        self.db.commit()

    def punch(self, pid="i1", email=CREW, day=DAY):
        self.db.add(models.TimePunch(id=pid, employee_email=email, kind="in", at=f"{day}T15:00:00+00:00",
                                     local_date=day, tz_offset_min=480, category="", voided=0, created_at=iso(),
                                     jobsite="project-pa"))
        self.db.commit()

    def log(self, lid, day=DAY, author=CREW, status="submitted", **kw):
        self.db.add(models.ConstructionDailyLog(id=lid, project_id="pa", log_date=day, author_email=author,
                                                status=status, deleted_at="", created_at=iso(), modified_at=iso(), **kw))
        self.db.commit()

    def bells(self, kind, recipient=None):
        self.db.expire_all()
        q = self.db.query(N).filter(N.type == f"construction_{kind}")
        if recipient:
            q = q.filter(N.recipient == recipient)
        return q.order_by(N.recipient).all()

    def leave(self, email, status="offboarded"):
        e = self.db.query(models.NexusEmployee).filter_by(work_email=email).one()
        e.status = status
        self.db.commit()
        return e

    def the_job(self, pid="pa"):
        return self.fresh(models.ConstructionProject, pid)


class MissingLog(Base):
    def test_the_bell_opens_that_days_log_and_is_settled_by_job_and_day(self):
        self.punch()
        self.assertEqual(construction_field.reminder_tick(self.db, now=TUE_8AM), 1)
        self.db.commit()
        b, = self.bells("log_missing")
        action = json.loads(b.action)
        self.assertEqual((b.recipient, action["sub"], action["label"]), (MGR_A, f"activity:pa:{DAY}", "File the Log"))
        self.assertEqual(construction_field.missing_day(b), DAY)
        # Another day's log does not answer it ...
        self.assertEqual(construction_field.close_reminder(self.db, self.the_job(), "2026-11-03"), 0)
        # ... and neither does a change of its words: the day is read from the link.
        b.body = "Yesterday has no log yet."
        self.db.commit()
        self.assertIs(checks._log_missing(self.db, self.bells("log_missing")[0], {}), True)
        self.log("l1", status="submitted")
        self.assertIs(checks._log_missing(self.db, self.bells("log_missing")[0], {}), False)
        self.assertEqual(construction_field.close_reminder(self.db, self.the_job(), DAY), 1)
        self.db.commit()
        b, = self.bells("log_missing")
        self.assertEqual((b.actioned, b.title, b.closed_by), (True, "Daily Log Filed", MGR_A))   # into Closed, not only ticked

    def test_a_bell_rung_before_the_link_carried_its_day_still_settles(self):
        self.db.add(N(id="old", type="construction_log_missing", recipient=MGR_A, ref_id="log-missing:pa",
                      title="Daily Log Missing", body="No daily log was filed for Job A on 11/02/2026. Open the job to file it.",
                      action=json.dumps({"view": "ops", "sub": "activity:pa", "label": "Open Daily Logs"}),
                      actioned=False, read_by="", created_at=iso()))
        self.db.commit()
        self.assertEqual(construction_field.missing_day(self.bells("log_missing")[0]), DAY)
        self.assertEqual(construction_field.close_reminder(self.db, self.the_job(), DAY), 1)

    def test_a_superintendent_who_left_is_not_the_one_asked(self):
        j = self.the_job()
        j.superintendent_email = CREW
        self.db.commit()
        self.assertEqual(construction_field.reminder_recipients(self.db, self.the_job()), [CREW])
        self.leave(CREW)
        self.assertEqual(construction_field.reminder_recipients(self.db, self.the_job()), [MGR_A])


class Reviewers(Base):
    def test_a_manager_who_left_drops_out_and_the_company_tier_is_asked(self):
        self.assertEqual(construction_notify.reviewers(self.db, self.the_job()), [MGR_A])
        self.leave(MGR_A)
        self.assertEqual(construction_notify.reviewers(self.db, self.the_job()), sorted([ADMIN, MGR_A2]))
        # With another manager still on the job, that one alone is asked.
        j = self.the_job()
        j.manager_emails = [MGR_A, MGR_A2]
        self.db.commit()
        self.assertEqual(construction_notify.reviewers(self.db, self.the_job()), [MGR_A2])

    def test_a_rehire_is_still_here_and_an_inactive_person_is_not(self):
        self.leave(MGR_A)
        self.db.add(models.NexusEmployee(id="e-again", first_name="Mgr", last_name="Person", work_email=MGR_A,
                                         status="active", deleted_at="", company=A))
        self.db.commit()
        self.assertEqual(construction_notify.reviewers(self.db, self.the_job()), [MGR_A])
        self.assertNotIn(MGR_A, construction_notify.gone_people(self.db))
        self.leave(CREW2, "inactive")
        self.assertIn(CREW2, construction_notify.gone_people(self.db))

    def test_a_log_whose_author_is_the_only_reviewer_goes_to_the_company_tier(self):
        # No managers named and no company manager but the job's maker: the lists hold only the author.
        j = self.the_job()
        j.manager_emails, j.created_by, j.worker_emails = [], CREW, [CREW]
        j.company_id = ""
        self.db.commit()
        self.assertEqual(construction_notify.reviewers(self.db, self.the_job()), [CREW])
        j = self.the_job()
        j.company_id = A
        j.manager_emails = [MGR_A]
        self.db.commit()
        self.log("l1", author=MGR_A)
        lg = self.db.get(models.ConstructionDailyLog, "l1")
        asked = construction_notify.log_reviewers(self.db, self.the_job(), lg)
        self.assertEqual(asked, sorted([ADMIN, MGR_A2]))          # never its author, never nobody
        construction_notify.log_submitted(self.db, self.the_job(), lg)
        self.db.commit()
        got = self.bells("log_submitted")
        self.assertEqual([b.recipient for b in got], sorted([ADMIN, MGR_A2]))
        # The reconcile check keeps those bells: they are the ones asked.
        self.assertIs(checks._log(self.db, got[0], {}), True)
        # ... and Approvals shows it to them, as hours and minutes.
        lg.hours_worked, lg.crew_size = 7.5, 3
        self.db.commit()
        rows = approvals_inbox._construction_logs(self.db, {"email": MGR_A2, "role": "manager", "level": 3}, {})
        self.assertEqual([r["id"] for r in rows], ["l1"])
        self.assertIn(("Hours", "7h 30m"), [(f[0], f[1]) if isinstance(f, (list, tuple)) else (f.get("label"), f.get("value"))
                                            for f in rows[0]["facts"]])
        self.assertEqual(approvals_inbox._construction_logs(self.db, {"email": MGR_A, "role": "manager", "level": 3}, {}), [])

    def test_an_ordinary_log_still_goes_to_the_jobs_own_managers(self):
        self.log("l2", author=CREW)
        lg = self.db.get(models.ConstructionDailyLog, "l2")
        self.assertEqual(construction_notify.log_reviewers(self.db, self.the_job(), lg), [MGR_A])
        rows = approvals_inbox._construction_logs(self.db, {"email": MGR_A, "role": "manager", "level": 3}, {})
        self.assertEqual([r["id"] for r in rows], ["l2"])
        self.assertEqual(approvals_inbox._construction_logs(self.db, {"email": MGR_A2, "role": "manager", "level": 3}, {}), [])


class Leaving(Base):
    def test_offboard_hands_the_jobs_and_their_asks_to_the_backup(self):
        j = self.the_job()
        j.superintendent_email, j.executive_emails = MGR_A, [MGR_A, "investor@fund.com"]
        self.db.add(models.ConstructionOutsideLink(id="k1", project_id="pa", kind="rfi", ref_id="r1", token_hash="h",
                                                   created_by=MGR_A, created_at=iso(), expires_at="2099-01-01T00:00:00+00:00",
                                                   revoked_at="", revoked_by="", last_used_at="", uses=0))
        self.log("l1", author=CREW)
        construction_notify.log_submitted(self.db, self.the_job(), self.db.get(models.ConstructionDailyLog, "l1"))
        self.db.commit()
        emp = self.leave(MGR_A)
        out = leaver_asks.hand_on(self.db, emp, MGR_A2, "hr@x.com")
        self.db.commit()
        j = self.the_job()
        self.assertEqual((j.manager_emails, j.superintendent_email, j.executive_emails),
                         ([MGR_A2], MGR_A2, ["investor@fund.com"]))
        self.assertEqual(out["jobs"], 1)
        self.assertEqual(self.fresh(models.ConstructionOutsideLink, "k1").created_by, MGR_A2)   # the link lives on
        act = self.db.query(models.ConstructionActivity).filter_by(project_id="pa", type="roles_handed").one()
        self.assertIn("left and is off the job", act.detail)
        self.assertIn("manages the job now", act.detail)
        self.assertEqual(sorted((b.recipient, bool(b.actioned)) for b in self.bells("log_submitted")),
                         sorted([(MGR_A, True), (MGR_A2, False)]))
        # A finished job keeps the names it was built under; job B was never theirs.
        self.assertEqual(self.the_job("pb").manager_emails, ["mgr.b@greensglobal.com"])

    def test_the_managers_part_goes_only_to_a_manager_by_tier_and_never_to_a_guest(self):
        j = self.the_job()
        j.superintendent_email = MGR_A
        self.db.commit()
        self.leave(MGR_A)
        construction_notify.hand_job_roles(self.db, MGR_A, CREW2)          # an employee: may run the site, not the money
        self.db.commit()
        j = self.the_job()
        self.assertEqual((j.manager_emails, j.superintendent_email), ([], CREW2))
        self.assertIn(CREW2, j.worker_emails)
        self.assertEqual(construction_notify.reviewers(self.db, j), sorted([ADMIN, MGR_A2]))   # the company tier is asked
        guest = self.db.query(models.NexusEmployee).filter_by(work_email=OUTSIDER).one()
        guest.identity_type = "guest"
        j.manager_emails = [MGR_A2]
        self.db.commit()
        self.leave(MGR_A2)
        construction_notify.hand_job_roles(self.db, MGR_A2, OUTSIDER)
        self.db.commit()
        self.assertEqual(self.the_job().manager_emails, [])

    def test_a_finished_job_is_left_as_it_was(self):
        j = self.the_job()
        j.status = "complete"
        self.db.commit()
        self.leave(MGR_A)
        self.assertEqual(construction_notify.hand_job_roles(self.db, MGR_A, MGR_A2)["jobs"], [])
        self.assertEqual(self.the_job().manager_emails, [MGR_A])


class Inspections(Base):
    def rec(self, rid, due, **kw):
        self.db.add(models.ConstructionCloseoutRecord(id=rid, project_id="pa", kind="inspection", title="Framing",
                                                      ahj="County", result="", due_on=due, deleted_at="",
                                                      created_at=iso(), **kw))
        self.db.commit()

    def test_the_bell_says_what_is_true_each_day(self):
        self.rec("i1", "2026-11-04")
        self.assertEqual(construction_field.inspection_tick(self.db, now=TUE_8AM), 1)            # the morning before
        b, = self.bells("inspection_due")
        self.assertEqual((b.title, b.recipient), ("Inspection Tomorrow", MGR_A))
        self.assertEqual(construction_field.inspection_tick(self.db, now=TUE_8AM), 0)            # once
        wed = datetime(2026, 11, 4, 16, 0, tzinfo=timezone.utc)
        self.assertEqual(construction_field.inspection_tick(self.db, now=wed), 1)                # the day itself
        b, = self.bells("inspection_due")
        self.assertEqual(b.title, "Inspection Today")
        self.assertIn("scheduled for today, 11/04/2026", b.body)
        b.read_by = MGR_A
        self.db.commit()
        thu = datetime(2026, 11, 5, 16, 0, tzinfo=timezone.utc)
        self.assertEqual(construction_field.inspection_tick(self.db, now=thu), 0)                # no new ring ...
        b, = self.bells("inspection_due")
        self.assertEqual((b.title, b.read_by), ("Inspection Result Needed", MGR_A))               # ... the words move, where it was left
        self.assertIn("was scheduled for 11/04/2026", b.body)

    def test_one_record_that_fails_never_stops_the_others(self):
        self.rec("bad", "2026-11-04")
        self.rec("good", "2026-11-04")
        real = construction_field._inspection_words

        def words(p, r, days):
            if r.id == "bad":
                raise RuntimeError("cannot read this one")
            return real(p, r, days)
        with mock.patch.object(construction_field, "_inspection_words", side_effect=words):
            self.assertEqual(construction_field.inspection_tick(self.db, now=TUE_8AM), 1)
        self.assertEqual([b.ref_id for b in self.bells("inspection_due")], ["inspection:good"])
        self.assertEqual(construction_field.inspection_tick(self.db, now=TUE_8AM), 1)            # the other rings once it can


class SubPapers(Base):
    def setUp(self):
        super().setUp()
        self.db.add(models.ConstructionJobLink(id="lk1", project_id="pa", kind="sub", ref_id="V-100", created_at=iso(),
                                               ended_at="", note="Plumbing"))
        self.db.commit()

    def test_a_paper_rings_for_the_step_it_is_already_inside_once(self):
        now = datetime(2026, 11, 3, 18, 0, tzinfo=timezone.utc)      # 10:00 AM on site, 11/03/2026
        self.db.add(models.VendorCompliance(vendor_id="V-100", vendor_name="Acme Plumbing",
                                            coi_expires_on="2026-10-31",          # lapsed three days ago
                                            wc_expires_on="2026-11-23",           # 20 days out
                                            license_expires_on="2026-10-01"))     # lapsed a month ago: Yours To Do only
        self.db.commit()
        self.assertEqual(vc.expiry_tick(self.db, now=now), 2)
        got = {b.ref_id: (b.title, b.body) for b in self.bells("sub_papers")}
        self.assertEqual(set(got), {"sub-papers:V-100:coi_expires_on", "sub-papers:V-100:wc_expires_on"})
        self.assertEqual(got["sub-papers:V-100:coi_expires_on"][0], "Sub Papers Expired")
        self.assertIn("insurance certificate expired 10/31/2026", got["sub-papers:V-100:coi_expires_on"][1])
        self.assertIn("expires 11/23/2026 (in 20 days)", got["sub-papers:V-100:wc_expires_on"][1])
        self.assertEqual(vc.expiry_tick(self.db, now=now), 0)                                    # once a step
        later = datetime(2026, 11, 17, 18, 0, tzinfo=timezone.utc)                               # 6 days out: the 7-day step
        self.assertEqual(vc.expiry_tick(self.db, now=later), 1)


class Drawings(Base):
    def add(self, rev):
        self.as_(MGR_A)
        r = self.client.post("/construction/projects/pa/drawings",
                             json={"sheet_number": "A-201", "revision": rev, "title": "Plan", "file": PDF})
        self.assertEqual(r.status_code, 201, r.text)
        return next(d for d in r.json()["drawings"] if d["revision"] == rev)

    def test_a_revision_taken_back_tells_the_people_who_were_told(self):
        self.add("1")
        d3 = self.add("3")
        self.assertIn("A-201 is now Rev 3", self.bells("drawing_revised", CREW)[0].body)
        self.assertEqual(self.client.delete(f"/construction/drawings/{d3['id']}").status_code, 204)
        b, = self.bells("drawing_revised", CREW)
        self.assertEqual(b.title, "Drawing Revision Removed")
        self.assertIn("Rev 1 is the current sheet again", b.body)
        self.assertEqual(self.bells("drawing_revised", MGR_A), [])            # the one who did it is not told

    def test_people_who_left_are_not_told_of_a_revision(self):
        self.add("1")
        self.leave(CREW2)
        self.add("2")
        self.assertEqual([b.recipient for b in self.bells("drawing_revised")], [CREW])


class Checks(Base):
    def test_a_ticket_a_finished_job_left_open_is_its_assignees_until_closed(self):
        self.db.add(models.TaskTicket(id="t1", code="T-1", subject="Leak", status="open", assignee_email=CREW,
                                      created_at=iso()))
        self.db.commit()
        row = N(id="n1", type="construction_job_done_ticket_open", recipient=CREW, ref_id="pa:t1", title="x", body="",
                actioned=False, created_at=iso())
        self.assertIs(checks._ticket_left_open(self.db, row, {}), True)
        row.recipient = CREW2
        self.assertIs(checks._ticket_left_open(self.db, row, {}), False)        # no longer theirs
        row.recipient = CREW
        t = self.db.get(models.TaskTicket, "t1")
        t.status = "resolved"
        self.db.commit()
        self.assertIs(checks._ticket_left_open(self.db, row, {}), False)
        row.ref_id = "pa:nope"
        self.assertIsNone(checks._ticket_left_open(self.db, row, {}))

    def test_marks_long_past_are_dropped(self):
        marks = {"pa": "2026-11-02", "insp:old": "2026-01-05", "permit:x:2026-02-01:0": "2026-02-01", "odd": "kept"}
        construction_field._prune_marks(marks, today=date(2026, 11, 3))
        self.assertEqual(marks, {"pa": "2026-11-02", "odd": "kept"})


class ChangeOrderCard(Base):
    def test_a_sub_change_order_is_approved_against_the_commitment_never_sent_to_the_owner(self):
        C, K = models.ConstructionChangeOrder, models.ConstructionCommitment
        self.db.query(C).delete()
        self.db.query(K).delete()
        self.db.add(K(id="k1", project_id="pa", number="SC-001", vendor_id="V-100", vendor_name="Acme Plumbing",
                      title="Plumbing", amount=10000, original_amount=10000))
        self.db.add(C(id="c-sub", project_id="pa", number="CO-002", title="Extra valves", amount=1200,
                      status="awaiting_approval", approver_email=MGR_A, commitment_id="k1", created_by=CREW,
                      deleted_at=""))
        self.db.add(C(id="c-own", project_id="pa", number="CO-001", title="Gas line", amount=4200,
                      status="awaiting_approval", approver_email=MGR_A, signer_name="Olive Owner", created_by=CREW,
                      deleted_at=""))
        self.db.commit()
        rows = {r["id"]: r for r in approvals_inbox._construction_change_orders(
            self.db, {"email": MGR_A, "role": "manager", "level": 3}, {})}
        sub, own = rows["c-sub"], rows["c-own"]
        self.assertEqual(sub["detail"], "$1,200.00 on Job A. Approve it to add it to the commitment with Acme Plumbing.")
        text = str(sub).lower()
        for word in ("owner", "signature", "signer"):
            self.assertNotIn(word, text)
        self.assertIn("Olive Owner for signature", own["detail"])          # a client's is as it was
