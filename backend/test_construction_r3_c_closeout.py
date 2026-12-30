"""Construction closeout, permits and the report PDF, the 12/29/2026 build.

Pins:
  * Close Out closes a job whenever it is not Complete: one closed out and
    reopened is closed out again; a job that is not Complete never reads
    "Closed out"; `reopen` keeps who closed it and when;
  * `GET .../closeout` lists what is still open, in words, and Close Out
    still closes on the hold;
  * the records go to Asset Management in ONE save: created only, fixed
    `cx-<id>` ids, a row already there never written, each record keeping
    its own mark;
  * the owner's sign-off can be voided by a job manager and sent again,
    runs out after 30 days, and a decline is said to the job's managers;
  * a permit the property already lists keeps the property's status and
    agency unless the job's record says otherwise - adding and editing alike;
  * the report PDF embeds photos downsized, fetched once for both variants,
    with the uploader's name from People.

Run: python -m pytest test_construction_r3_c_closeout.py -q -p no:cacheprovider
"""
import base64
import io
import os
import tempfile
from types import SimpleNamespace
from unittest import mock

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"
os.environ["NEXUS_SKIP_AUTH"] = "true"
os.environ.pop("ANTHROPIC_API_KEY", None)
os.environ.pop("SUPABASE_URL", None)

from sqlalchemy import event   # noqa: E402

import cache                   # noqa: E402
import construction_closeout   # noqa: E402
import construction_pdf        # noqa: E402
import construction_permits    # noqa: E402
import database                # noqa: E402
import models                  # noqa: E402
from construction_jobs_testkit import CREW, MGR_A, MGR_A2, JobsBase, iso  # noqa: E402
from routers import esign      # noqa: E402

JOB = models.ConstructionProject
REC = models.ConstructionCloseoutRecord


class Base(JobsBase):
    tmp_db = _tmp.name

    def setUp(self):
        super().setUp()
        self._p = [mock.patch.object(esign, "_storage_put", return_value=esign._StorageResult(True)),
                   mock.patch.object(esign, "_notify_party", return_value=None)]
        for p in self._p:
            p.start()
        for m in (models.NexusGroup, models.NexusGroupMember):
            self.db.query(m).delete(synchronize_session=False)
        job = self.db.get(JOB, "pa")
        job.manager_emails = [MGR_A, MGR_A2]
        self.db.commit()
        cache.module_grants.invalidate()
        self.as_(MGR_A)

    def tearDown(self):
        for p in self._p:
            p.stop()
        super().tearDown()

    def closeout(self):
        return self.client.get("/construction/projects/pa/closeout").json()

    def record(self, **kw):
        r = self.client.post("/construction/projects/pa/closeout/records", json=kw)
        self.assertEqual(r.status_code, 201, r.text)
        return r.json()


class CloseOut(Base):
    def test_a_reopened_job_is_closed_out_again(self):
        r = self.client.post("/construction/projects/pa/closeout", json={})
        first = r.json()["closeout"]["closedOutAt"]
        self.assertEqual(r.json()["status"], "complete")
        job = self.fresh(JOB, "pa")
        job.status = "active"                                   # reopened, by Edit Job or a reopened ticket
        self.db.commit()
        # Not Complete = not closed out, whatever the row still says.
        got = self.closeout()["closeout"]
        self.assertEqual((got.get("closedOutAt"), got["lastClosedOut"]["at"]), (None, first))
        r = self.client.post("/construction/projects/pa/closeout", json={})
        again = r.json()["closeout"]
        self.assertEqual((r.json()["status"], again["closedOutAt"] != first, again["lastClosedOut"]["at"]), ("complete", True, first))
        closed = [a for a in self.db.query(models.ConstructionActivity).filter_by(project_id="pa", type="closed_out").all()]
        self.assertEqual(len(closed), 2)
        # A second press on a closed job closes nothing twice.
        self.client.post("/construction/projects/pa/closeout", json={})
        self.assertEqual(self.db.query(models.ConstructionActivity).filter_by(project_id="pa", type="closed_out").count(), 2)

    def test_reopen_keeps_who_closed_it(self):
        job = SimpleNamespace(closeout={"closedOutAt": "2026-12-01T00:00:00+00:00", "closedOutBy": MGR_A, "signoff": {"status": "signed"}})
        self.assertTrue(construction_closeout.reopen(job))
        self.assertEqual(job.closeout, {"signoff": {"status": "signed"}, "lastClosedOut": {"at": "2026-12-01T00:00:00+00:00", "by": MGR_A}})
        self.assertFalse(construction_closeout.reopen(job))

    def test_what_is_still_open_is_said_first(self):
        self.record(kind="permit", number="B-100", title="Building")                              # not finaled
        self.record(kind="permit", number="B-200", title="Grading", result="passed", date_on="2026-10-01")
        self.record(kind="inspection", title="Framing", result="failed", date_on="2026-10-02")
        got = self.closeout()["open"]
        self.assertEqual(got, [
            {"key": "permits", "tab": "permits", "text": "1 permit is not finaled"},
            {"key": "inspections", "tab": "permits", "text": "1 inspection failed"},
            {"key": "signoff", "tab": "closeout", "text": "The owner's sign-off has not been sent"},
        ])
        # It still closes on the hold.
        self.assertEqual(self.client.post("/construction/projects/pa/closeout", json={}).json()["status"], "complete")

    def test_the_records_go_to_asset_management_in_one_save(self):
        self.db.add(models.PropertyAsset(id="prop-1", name="Temecula", payload={"name": "Temecula"}, updated_at=iso()))
        self.db.add(models.NexusGroup(id="g-am", name="AM", allowed_modules="property-asset:editor"))
        self.db.add(models.NexusGroupMember(group_id="g-am", email=MGR_A))
        job = self.db.get(JOB, "pa")
        job.property_id = "prop-1"
        self.db.commit()
        cache.module_grants.invalidate()
        ids = [self.record(kind="warranty", title=f"Roof {i}", vendor="Acme", end_on="2030-01-01")["id"] for i in range(6)]
        ids += [self.record(kind="document", title="As-Builts", category="as_built")["id"]]
        # One row is already there (another close out got to it first): never written again.
        self.db.add(models.PropertyRecord(id=f"cx-{ids[0]}", collection="warranties", property_id="prop-1",
                                          payload={"id": f"cx-{ids[0]}", "scope": "KEPT"}, updated_at=iso()))
        self.db.commit()
        seen = []

        def count(conn, cursor, statement, parameters, context, executemany):
            seen.append(statement)
        event.listen(database.engine, "before_cursor_execute", count)
        try:
            r = self.client.post("/construction/projects/pa/closeout", json={})
        finally:
            event.remove(database.engine, "before_cursor_execute", count)
        self.assertEqual(r.status_code, 200, r.text)
        recs = {x["id"]: x for x in r.json()["records"]}
        self.assertTrue(all(recs[i]["written"]["asset"]["id"] == f"cx-{i}" and not recs[i]["written"]["error"] for i in ids), recs)
        self.assertTrue(recs[ids[0]]["written"]["asset"]["already"])
        self.assertEqual(self.fresh(models.PropertyRecord, f"cx-{ids[0]}").payload["scope"], "KEPT")      # created only, never overwritten
        self.assertEqual(self.db.query(models.PropertyRecord).filter(models.PropertyRecord.id.like("cx-%")).count(), 7)
        logs = [x.payload for x in self.db.query(models.PropertyActivityLog).all()]
        self.assertEqual(len([x for x in logs if x.get("reason") == "Construction closeout: Job A"]), 6)    # one line a row it wrote
        # One save for all of them: about 18 statements a record before, well under half that now
        # (what is left is Asset Management's own per-row save).
        self.assertLess(len(seen), 70, len(seen))
        # Again: nothing to write, nothing written twice.
        self.client.post("/construction/projects/pa/closeout", json={})
        self.assertEqual(self.db.query(models.PropertyActivityLog).count(), len(logs))

    def test_a_record_that_cannot_land_keeps_its_reason(self):
        rid = self.record(kind="warranty", title="Roof", vendor="Acme", end_on="2030-01-01")["id"]
        r = self.client.post("/construction/projects/pa/closeout", json={})
        w = {x["id"]: x for x in r.json()["records"]}[rid]["written"]
        self.assertEqual((w.get("asset"), w["error"]), (None, "The job is not linked to a property - link one on Edit Job first."))
        self.assertEqual(r.json()["status"], "complete")


class Signoff(Base):
    def send(self, email="dana@owner.com"):
        return self.client.post("/construction/projects/pa/closeout/signoff", json={"signer_name": "Dana Owens", "signer_email": email})

    def test_a_job_manager_voids_it_and_sends_it_again(self):
        self.assertEqual(self.send("wrong@owner.com").status_code, 200)
        self.assertEqual(self.send().status_code, 409)
        self.as_(CREW)
        self.assertEqual(self.client.post("/construction/projects/pa/closeout/signoff/void").status_code, 403)
        self.as_(MGR_A2)                                        # any manager of the job, no Nexus Sign right needed
        r = self.client.post("/construction/projects/pa/closeout/signoff/void")
        self.assertEqual((r.status_code, r.json()["signoff"]["status"], r.json()["signoff"]["voidedBy"]), (200, "void", MGR_A2))
        self.assertEqual(self.db.query(models.HrSignRequest).one().status, "voided")
        self.assertEqual(self.client.post("/construction/projects/pa/closeout/signoff/void").status_code, 409)   # nothing out
        self.as_(MGR_A)
        self.assertEqual(self.send().status_code, 200)
        reqs = self.db.query(models.HrSignRequest).order_by(models.HrSignRequest.created_at).all()
        self.assertEqual([r.status for r in reqs], ["voided", "pending"])
        # A signed one stands.
        esign._link_hook("completed", self.db, reqs[1])
        self.db.commit()
        r = self.client.post("/construction/projects/pa/closeout/signoff/void")
        self.assertEqual((r.status_code, r.json()["detail"]), (409, "The owner already signed it."))

    def test_it_runs_out_and_can_be_sent_again(self):
        self.send()
        so = self.fresh(JOB, "pa").closeout["signoff"]
        req = self.db.query(models.HrSignRequest).one()
        self.assertEqual((len(so["expiresOn"]), str(req.expires_on)[:10]), (10, so["expiresOn"]))
        # Nexus Sign says it expired: the sign-off says so and the managers hear it.
        req.status = "expired"
        esign._link_hook("expired", self.db, req)
        self.db.commit()
        self.assertEqual(self.fresh(JOB, "pa").closeout["signoff"]["status"], "expired")
        bells = self.db.query(models.NexusNotification).filter_by(ref_id="signoff:pa").all()
        self.assertEqual(sorted((b.recipient, b.title) for b in bells),
                         sorted([(MGR_A, "Substantial Completion Not Signed"), (MGR_A2, "Substantial Completion Not Signed")]))
        self.assertEqual(self.send().status_code, 200)
        # Past its last day with nobody having opened it in Nexus Sign: read as expired, and the old envelope ends first.
        job = self.fresh(JOB, "pa")
        job.closeout = {**job.closeout, "signoff": {**job.closeout["signoff"], "expiresOn": "2026-01-01"}}
        self.db.commit()
        self.assertEqual(self.closeout()["closeout"]["signoff"]["status"], "expired")
        self.assertEqual(self.send().status_code, 200)
        self.assertEqual(sorted(r.status for r in self.db.query(models.HrSignRequest).all()), ["expired", "expired", "pending"])

    def test_a_decline_is_said_to_the_managers(self):
        self.send()
        req = self.db.query(models.HrSignRequest).one()
        esign._link_hook("declined", self.db, req, SimpleNamespace(name="Dana Owens"), "Punch list is not done")
        self.db.commit()
        bells = self.db.query(models.NexusNotification).filter_by(ref_id="signoff:pa").all()
        self.assertEqual(sorted(b.recipient for b in bells), sorted([MGR_A, MGR_A2]))
        self.assertEqual(bells[0].title, "Substantial Completion Declined")
        self.assertIn("Dana Owens declined the substantial completion of Job A: Punch list is not done", bells[0].body)
        self.assertEqual(self.closeout()["open"][-1]["text"], "The owner declined the sign-off")
        self.assertEqual(self.send().status_code, 200)          # and it can go out again


class Permits(Base):
    OWN = {"id": "p-1", "Permit / Approval Type": "Building", "Permit No.": "B-2026-0412", "Jurisdiction / Agency": "City of Temecula",
           "Permit Status": "Finaled", "Permit Expiration Date": "02/02/2027", "Notes": "CO received"}

    def rec(self, **kw):
        base = dict(id="rec-1", kind="permit", number="B-2026-0412", title="Building", ahj="City of Temecula", date_on="",
                    end_on="2027-02-02", notes="CO received", result="", written={})
        base.update(kw)
        return SimpleNamespace(**base)

    def test_adding_a_listed_permit_keeps_the_propertys_status(self):
        # What "Add to This Job" sends: the property's row, with no result of the job's own.
        rows, was, now = construction_permits.next_list([dict(self.OWN)], self.rec(), "prop-1")
        self.assertEqual((now["Permit Status"], now["Jurisdiction / Agency"], now["id"]), ("Finaled", "City of Temecula", "cx-rec-1"))
        # An issue date makes it "Issued" only where the property had no status to lose.
        _, _, now = construction_permits.next_list([dict(self.OWN)], self.rec(date_on="2026-03-01"), "prop-1")
        self.assertEqual(now["Permit Status"], "Finaled")
        _, _, now = construction_permits.next_list([{**self.OWN, "Permit Status": ""}], self.rec(date_on="2026-03-01"), "prop-1")
        self.assertEqual(now["Permit Status"], "Issued")
        # A result is the job's own: it wins.
        _, _, now = construction_permits.next_list([dict(self.OWN)], self.rec(result="failed"), "prop-1")
        self.assertEqual(now["Permit Status"], "Failed")

    def test_a_later_edit_with_a_blank_erases_nothing_of_the_propertys(self):
        rows, _, _ = construction_permits.next_list([dict(self.OWN)], self.rec(), "prop-1")
        held = self.rec(ahj="", title="", end_on="", written={"permitList": {"id": "cx-rec-1", "ownId": "p-1"}})
        _, was, now = construction_permits.next_list(rows, held, "prop-1")
        self.assertEqual((now["Jurisdiction / Agency"], now["Permit / Approval Type"], now["Permit Expiration Date"], now["Permit Status"]),
                         ("City of Temecula", "Building", "02/02/2027", "Finaled"))
        # What the job does say still lands.
        held.ahj, held.result = "Riverside County", "passed"
        _, _, now = construction_permits.next_list(rows, held, "prop-1")
        self.assertEqual((now["Jurisdiction / Agency"], now["Permit Status"]), ("Riverside County", "Finaled"))

    def test_a_permit_the_job_made_mirrors_the_job(self):
        mine = self.rec(number="E-9", title="Electrical", ahj="City", end_on="")
        rows, was, now = construction_permits.next_list([], mine, "prop-1")
        self.assertEqual((was, now["Permit Status"], now["Jurisdiction / Agency"]), (None, "Pending", "City"))
        mine.written, mine.ahj = {"permitList": {"id": "cx-rec-1"}}, ""
        _, _, now = construction_permits.next_list(rows, mine, "prop-1")
        self.assertEqual(now["Jurisdiction / Agency"], "")       # its own row: a blank on the job is a blank


class ReportPdf(Base):
    @staticmethod
    def photo(seed):
        import random
        from PIL import Image
        random.seed(seed)
        im = Image.effect_noise((1000, 750), 60).resize((4000, 3000)).convert("RGB")
        out = io.BytesIO()
        im.save(out, "JPEG", quality=85)
        return out.getvalue()

    def media(self, i, data):
        return SimpleNamespace(id=f"m{i}", project_id="pa", kind="photo", url="data:image/jpeg;base64," + base64.b64encode(data).decode(),
                               egnyte_path="", storage_path=f"pa/x{i}.jpg", caption="c", description="", ai_caption="",
                               taken_at="2026-11-04T23:40:00+00:00", uploaded_at="2026-11-04T23:41:00+00:00",
                               uploaded_by=CREW, location_text="", ai_categories=[], deleted_at="", egnyte_web_url="", duration_s=0)

    def test_photos_are_downsized_fetched_once_and_named(self):
        raw = [self.photo(i) for i in range(3)]
        self.assertGreater(sum(len(x) for x in raw), 4_000_000)
        media = {f"m{i}": self.media(i, x) for i, x in enumerate(raw)}
        media["v"] = SimpleNamespace(id="v", project_id="pa", kind="video", url="https://x.supabase.co/storage/v1/object/public/construction-media/pa/v.mp4",
                                     egnyte_web_url="", caption="Pour", ai_caption="", description="", duration_s=12, deleted_at="")
        report = SimpleNamespace(title="Week", sections={"summary": {"text": "Poured the slab."}}, section_order=["summary"],
                                 media_ids=list(media), ai_model="", published_at="2026-11-06T22:00:00+00:00", generated_at="",
                                 cost_exposure=[])
        job = self.db.get(JOB, "pa")
        fetched = []
        real = construction_pdf._fetch

        def fetch(url, pid):
            fetched.append(url[:40])
            return real(url, pid)
        images: dict = {}
        with mock.patch.object(construction_pdf, "_fetch", side_effect=fetch):
            plain = construction_pdf.build(report, job, media, [], images=images)
            cost = construction_pdf.build(report, job, media, [], with_cost=True, images=images)
        self.assertEqual(len(fetched), 3)                         # once each, for both variants
        self.assertLess(len(plain), 3 * 1024 * 1024)              # it fits the email's attachment cap
        self.assertLess(len(cost), 3 * 1024 * 1024)
        self.assertLessEqual(max(__import__("PIL.Image", fromlist=["x"]).open(io.BytesIO(images["m0"])).size), 1600)
        from pypdf import PdfReader
        text = "\n".join(p.extract_text() for p in PdfReader(io.BytesIO(plain)).pages)
        self.assertIn("Crew Person", text)                        # the uploader's name on People, not "Crew"
        self.assertIn("Pour (12s) - in Nexus, under the job's Photos", text)      # no dead link to private storage
        self.assertNotIn("supabase.co", text)


if __name__ == "__main__":
    import unittest
    unittest.main()
