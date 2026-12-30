"""Construction, the 12/29/2026 build - the weekly report (Neil, 12/29/2026).

Pins:
  * drafting a week again keeps what a person did to the draft: every
    section they edited, the title they typed and the photos they left out;
    the untouched sections and the counts are rebuilt, and a photo taken
    after the first draft still comes in;
  * a week with clock-ins and no approved log says what the Time Clock
    recorded and names the logs waiting for review; its bell says so too and
    opens that week's report;
  * RFIs and submittals listed are the open ones and the week's own, as
    "RFI 003 - Subject (Answered 03/13/2024)";
  * the change order dollars come from construction_changes.totals;
  * the published report's two PDFs share one set of pictures.

Run: python -m pytest test_construction_r3_d_report.py -q -p no:cacheprovider
"""
import json
import os
import tempfile
from datetime import datetime, timezone
from unittest import mock

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"
os.environ["NEXUS_SKIP_AUTH"] = "true"
os.environ.pop("ANTHROPIC_API_KEY", None)
os.environ.pop("SUPABASE_URL", None)

import construction_changes     # noqa: E402
import construction_notify      # noqa: E402
import construction_pdf         # noqa: E402
import construction_report      # noqa: E402
import construction_worker      # noqa: E402
import models                   # noqa: E402
from construction_jobs_testkit import CREW, CREW2, MGR_A, JobsBase, iso  # noqa: E402

WEEK = "2026-11-02"      # Monday; the job's week runs Monday to Sunday
PIC = "data:image/png;base64,iVBORw0KGgo="
N = models.NexusNotification


class Base(JobsBase):
    tmp_db = _tmp.name

    def setUp(self):
        super().setUp()
        for m in (models.ConstructionWeeklyReport, models.ConstructionDailyLog, models.ConstructionMedia):
            self.db.query(m).delete(synchronize_session=False)
        self.db.commit()

    def the_job(self):
        return self.fresh(models.ConstructionProject, "pa")

    def photo(self, mid, at="2026-11-03T18:00:00+00:00"):
        self.db.add(models.ConstructionMedia(id=mid, project_id="pa", daily_log_id="", kind="photo", url=PIC,
                                             taken_at=at, uploaded_at=at, uploaded_by=CREW, deleted_at="",
                                             egnyte_status="skipped"))
        self.db.commit()

    def punch(self, pid, email, day, hours=8):
        self.db.add(models.TimePunch(id=f"{pid}i", employee_email=email, kind="in", at=f"{day}T15:00:00+00:00",
                                     local_date=day, tz_offset_min=480, category="", voided=0, created_at=iso(),
                                     jobsite="project-pa"))
        self.db.add(models.TimePunch(id=f"{pid}o", employee_email=email, kind="out", at=f"{day}T{15 + hours}:00:00+00:00",
                                     local_date=day, tz_offset_min=480, category="", voided=0, created_at=iso()))
        self.db.commit()

    def draft(self):
        self.as_(MGR_A)
        r = self.client.post("/construction/projects/pa/reports/generate", json={"week_start": WEEK})
        self.assertEqual(r.status_code, 201, r.text)
        return r.json()


class Redraft(Base):
    def test_a_redraft_keeps_the_words_the_title_and_the_photos_left_out(self):
        self.photo("m1")
        self.photo("m2")
        first = self.draft()
        self.assertEqual(sorted(first["mediaIds"]), ["m1", "m2"])
        r = self.client.patch(f"/construction/reports/{first['id']}", json={
            "sections": {"cost_exposures": "Rock at grid C4 - two extra days of excavation."},
            "title": "Week 12 - Footings", "media_ids": ["m1"]})
        self.assertEqual(r.status_code, 200, r.text)
        # The week moves on: a log is approved and another photo is taken.
        self.db.add(models.ConstructionDailyLog(id="l1", project_id="pa", log_date="2026-11-03", author_email=CREW,
                                                status="approved", notes_raw="Poured the north footings", deleted_at="",
                                                created_at=iso(), modified_at=iso()))
        self.photo("m3")
        again = self.draft()
        self.assertEqual(again["id"], first["id"])                                   # the same draft
        s = again["sections"]
        self.assertEqual(s["cost_exposures"]["text"], "Rock at grid C4 - two extra days of excavation.")
        self.assertEqual(s["cost_exposures"]["ai_text"], "None currently.")           # what it would say stays a click away
        self.assertTrue(s["cost_exposures"]["edited_at"])
        self.assertEqual(again["title"], "Week 12 - Footings")
        self.assertEqual(sorted(again["mediaIds"]), ["m1", "m3"])                     # m2 stays out, m3 comes in
        self.assertIn("11/03/2026: Poured the north footings.", s["summary_of_progress"]["text"])   # untouched: rebuilt
        self.assertEqual(again["stats"]["logs"], 1)
        # A third draft still remembers what was left out.
        self.assertEqual(sorted(self.draft()["mediaIds"]), ["m1", "m3"])
        self.assertNotIn("cost_exposure", again)                                       # the record stays server-side

    def test_an_untouched_draft_is_rebuilt_whole(self):
        first = self.draft()
        self.assertEqual(first["title"], "Construction Update - week of 11/02/2026")
        self.photo("m1")
        again = self.draft()
        self.assertEqual((again["title"], again["mediaIds"]), ("Construction Update - week of 11/02/2026", ["m1"]))
        self.assertFalse(again["sections"]["summary_of_progress"]["edited_at"])


class ClockInWeek(Base):
    def test_a_week_with_clock_ins_and_no_approved_log_says_so(self):
        self.punch("a", CREW, "2026-11-02")
        self.punch("b", CREW2, "2026-11-02", hours=4)
        self.punch("c", CREW, "2026-11-03")
        self.db.add(models.ConstructionDailyLog(id="w1", project_id="pa", log_date="2026-11-03", author_email=CREW,
                                                status="submitted", notes_raw="Framing", deleted_at="",
                                                created_at=iso(), modified_at=iso()))
        self.db.add(models.ConstructionDailyLog(id="w2", project_id="pa", log_date="2026-11-04", author_email=CREW2,
                                                status="needs_info", notes_raw="x", deleted_at="",
                                                created_at=iso(), modified_at=iso()))
        self.db.commit()
        out = construction_worker.cut_due_drafts(now=datetime(2026, 11, 7, 1, 30, tzinfo=timezone.utc))   # Friday 5:30 PM on site
        self.assertEqual(out["cut"], 1)
        rep = self.db.query(models.ConstructionWeeklyReport).filter_by(project_id="pa").one()
        self.assertEqual(rep.sections["summary_of_progress"]["text"].split("\n"), [
            "No daily log was approved this week. 2 people clocked in on 2 days, 20h 00m.",
            "The daily log for 11/03/2026 by Crew Person is waiting for review.",
            "The daily log for 11/04/2026 by Crew2 Person was sent back and has not been filed again."])
        self.assertEqual(rep.stats["logsWaiting"], 2)
        b = self.db.query(N).filter(N.type == "construction_report_draft").one()
        self.assertIn("drafted with no approved daily log", b.body)
        self.assertEqual(json.loads(b.action)["sub"], f"activity:pa:week:{WEEK}")     # opens that week's report

    def test_a_week_with_only_punches_reads_no_log_was_filed(self):
        self.punch("a", CREW, "2026-11-02")
        rep = construction_report.generate(self.db, self.the_job(), WEEK, "system", use_ai=False)
        self.assertEqual(rep.sections["summary_of_progress"]["text"],
                         "No daily log was filed this week. 1 person clocked in on 1 day, 8h 00m.")

    def test_a_week_with_an_approved_log_keeps_the_ready_words(self):
        self.db.add(models.ConstructionDailyLog(id="l1", project_id="pa", log_date="2026-11-03", author_email=CREW,
                                                status="approved", notes_raw="Poured", deleted_at="",
                                                created_at=iso(), modified_at=iso()))
        self.db.commit()
        rep = construction_report.generate(self.db, self.the_job(), WEEK, "system", use_ai=False)
        construction_notify.draft_cut(self.db, self.the_job(), rep)
        self.db.commit()
        b = self.db.query(N).filter(N.type == "construction_report_draft").one()
        self.assertIn("is ready to review and publish", b.body)


class Registers(Base):
    def test_only_the_open_ones_and_the_weeks_own_are_listed(self):
        R, S = models.ConstructionRfi, models.ConstructionSubmittal
        self.db.query(R).delete()
        self.db.query(S).delete()
        self.db.add_all([
            R(id="r1", project_id="pa", number="RFI-001", subject="Old and settled", status="answered",
              submitted_on="2026-09-01", answered_on="2026-09-10", deleted_at="", created_at="2026-09-01T10:00:00+00:00"),
            R(id="r2", project_id="pa", number="003", subject="Slab thickness at Building C", status="answered",
              submitted_on="2026-10-20", answered_on="2026-11-04", deleted_at="", created_at="2026-10-20T10:00:00+00:00"),
            # Entered this week from an old PDF: its answer is from 2024.
            R(id="r4", project_id="pa", number="002", subject="Typed in late", status="answered", submitted_on="",
              answered_on="2024-03-13", deleted_at="", created_at="2026-11-04T18:00:00+00:00"),
            R(id="r3", project_id="pa", number="RFI-004", subject="Beam depth", status="open",
              submitted_on="2026-10-01", deleted_at="", created_at="2026-10-01T10:00:00+00:00"),
            S(id="s1", project_id="pa", number="Submittal-002", title="Door hardware", status="approved_as_noted",
              submitted_on="2026-10-01", returned_on="2026-11-05", deleted_at="", created_at="2026-10-01T10:00:00+00:00"),
            S(id="s2", project_id="pa", number="001", title="Rebar shop drawings", status="approved",
              submitted_on="2026-08-01", returned_on="2026-08-20", deleted_at="", created_at="2026-08-01T10:00:00+00:00"),
            S(id="s3", project_id="pa", number="005", title="Roofing", status="submitted", due_on="2026-11-20",
              submitted_on="2026-09-15", deleted_at="", created_at="2026-09-15T10:00:00+00:00")])
        self.db.commit()
        rep = construction_report.generate(self.db, self.the_job(), WEEK, "system", use_ai=False)
        lines = rep.sections["rfis_and_submittals"]["text"].split("\n")
        self.assertTrue(lines[0].startswith("RFI 004 - Beam depth (Open, "), lines)
        self.assertEqual(lines[1:], ["RFI 003 - Slab thickness at Building C (Answered 11/04/2026)",
                                     "Submittal 002 - Door hardware (Approved as Noted 11/05/2026)",
                                     "Submittal 005 - Roofing (Submitted, due 11/20/2026)"])
        self.assertEqual({x["id"] for x in rep.sections["rfis_and_submittals"]["sources"]}, {"r3", "r2", "s1", "s3"})

    def test_register_numbers_read_one_way(self):
        self.assertEqual(construction_report._reg_no("RFI", "RFI-003"), "RFI 003")
        self.assertEqual(construction_report._reg_no("RFI", "rfi #3"), "RFI 3")
        self.assertEqual(construction_report._reg_no("RFI", "003"), "RFI 003")
        self.assertEqual(construction_report._reg_no("Submittal", ""), "Submittal")


class Money(Base):
    def test_the_dollars_come_from_the_one_totals_function(self):
        C = models.ConstructionChangeOrder
        self.db.query(C).delete()
        self.db.add_all([C(id="c1", project_id="pa", number="CO-001", title="One", amount=4200, status="signed", deleted_at=""),
                         C(id="c2", project_id="pa", number="CO-002", title="Two", amount=900, status="sent", deleted_at="")])
        self.db.commit()
        with mock.patch.object(construction_changes, "totals",
                               return_value={"signed": 11.0, "pending": 22.0, "draft": 33.0}) as totals:
            rep = construction_report.generate(self.db, self.the_job(), WEEK, "system", use_ai=False)
        self.assertTrue(totals.called)
        money = construction_report.money_sections(rep, True)["change_orders"]["text"]
        self.assertIn("Approved changes: +$11.00; pending: +$22.00", money)
        self.assertNotIn("$", rep.sections["change_orders"]["text"])
        self.assertIn("Approved changes: 1 signed; pending: 1", rep.sections["change_orders"]["text"])


class Delivery(Base):
    def test_the_two_pdfs_share_one_set_of_pictures(self):
        j = self.the_job()
        j.executive_emails = [MGR_A, "investor@fund.com"]         # one may see the money, one may not
        self.db.commit()
        rep = construction_report.generate(self.db, self.the_job(), WEEK, MGR_A, use_ai=False)
        rep.status = "published"
        self.db.commit()
        seen = []

        def build(report, project, media_by_id, logs, pairs=None, with_cost=False, images=None):
            seen.append((with_cost, images))
            images["m1"] = b"jpeg"
            return b"%PDF-1.4"
        with mock.patch.object(construction_pdf, "build", build), \
                mock.patch.object(construction_notify, "_send", return_value="") as send:
            construction_notify.deliver_published_report(rep.id)
        self.assertEqual([c for c, _ in seen], [False, True])
        self.assertIs(seen[0][1], seen[1][1])                      # ONE dict: the second copy fetches nothing
        self.assertEqual(send.call_count, 2)

    def test_a_builder_that_takes_no_picture_store_still_builds(self):
        def build(report, project, media_by_id, logs, pairs=None, with_cost=False):
            return b"%PDF-1.4"
        with mock.patch.object(construction_pdf, "build", build):
            self.assertEqual(construction_notify._build_pdf(construction_pdf, None, None, {}, [], [], {}), b"%PDF-1.4")
