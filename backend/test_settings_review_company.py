"""The Settings review's company, hiring and performance fixes (01/01/2027).
  * Performance: three groups share one row - each resets only its own keys,
    a screen that sends its whole copy back still saves, and only a Super
    Administrator moves or resets where kudos post;
  * a company's several HR contacts are each HR in Performance;
  * HR limited to one company never changes another company's packet, nor puts
    its checklists in another company's project;
  * the signature sender overrides merge what changed, by id;
  * a renamed department takes its job roles, candidates, openings and
    headcount requests along, never a role every company shares;
  * a company taken off a location in the library is off it for its people too.
Run with: python -m pytest test_settings_review_company.py -q
"""
import json
import os
import tempfile
import unittest

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

from fastapi import HTTPException  # noqa: E402

import database  # noqa: E402
import hiring_screening  # noqa: E402
import models  # noqa: E402
import performance as perf  # noqa: E402
from routers import hr, hr_checklists, hr_life_events as hle  # noqa: E402
from routers import performance as api  # noqa: E402

A, B = "co-rev-a", "co-rev-b"
ANN, BOB, HEAD, PAT, SCOPED = ("ann.rev@x.test", "bob.rev@x.test", "head.rev@x.test", "pat.rev@x.test", "scoped.rev@x.test")
SUPER = {"email": "super.rev@x.test", "role": "owner", "level": 5}
OWN_PLACE = {"type": "channel", "id": "ch-a", "name": "A", "teamId": "t-a", "teamName": "TA"}
ORG_PLACE = {"type": "channel", "id": "ch-org", "name": "O", "teamId": "t-o", "teamName": "TO"}


def U(email, level=1):
    return {"email": email, "role": "employee", "level": level}


class ReviewTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        models.Base.metadata.create_all(bind=database.engine)

    @classmethod
    def tearDownClass(cls):
        database.engine.dispose()
        try:
            os.remove(_tmp_db.name)
        except (FileNotFoundError, PermissionError):
            pass

    def setUp(self):
        self.db = database.SessionLocal()
        for m in (models.HrEntity, models.NexusEmployee, models.NexusSetting, models.NexusAccessScope, models.HrPacketSetting,
                  models.HrSignTemplate, models.TaskProject, models.HrDepartment, models.NexusGroup, models.HrCandidate,
                  models.HrJobOpening, models.HrHeadcountRequest, models.HrWorkSite, models.HrCompanyWorkSite):
            self.db.query(m).delete()
        self.db.add(models.HrEntity(id=A, name="Alpha", country="US", hr_contact_email=f"{ANN}, {BOB}"))
        self.db.add(models.HrEntity(id=B, name="Beta", country="US"))
        for em in (ANN, BOB, HEAD, PAT, SCOPED):
            self.db.add(models.NexusEmployee(id=em, work_email=em, first_name=em[:3], last_name="Rev", status="active",
                                             identity_type="internal", company=A, department="IT"))
        self.db.add(models.NexusAccessScope(id="s1", email=SCOPED, module_id="hr", scope_type="entity", scope_id=A))
        self.db.commit()

    def tearDown(self):
        self.db.rollback()
        self.db.close()

    def refused(self, status, fn, *a, **kw):
        with self.assertRaises(HTTPException) as e:
            fn(*a, **kw)
        self.assertEqual(e.exception.status_code, status, e.exception.detail)
        self.db.rollback()

    # ── performance ─────────────────────────────────────────────────────────
    def save(self, user, **body):
        return api.save_settings(api.SettingsIn(company=body.pop("company", A), **body), user, self.db)

    def own_settings(self):
        self.save(SUPER, company="", settings={"kudosTeams": ORG_PLACE})
        self.save(SUPER, settings={"kudosTeams": OWN_PLACE})
        self.save(U(ANN), settings={"checkinEveryDays": 30})
        return self.save(U(ANN), settings={"kudosValues": ["Own"]})

    def test_each_hr_contact_is_hr_in_performance(self):
        self.assertTrue(perf.hr_for(self.db, U(ANN), A) and perf.hr_for(self.db, U(BOB), A))
        self.assertFalse(perf.hr_for(self.db, U(BOB), B))
        self.assertFalse(perf.hr_for(self.db, U(BOB[1:]), A))        # a whole entry, never part of one

    def test_each_hr_contact_hears_that_a_review_or_a_plan_waits(self):
        import perf_plans
        import perf_reviews
        cycle = models.PerfReviewCycle(id="cy", company_id=A, name="C", launched_by=PAT)
        self.assertEqual(perf_reviews.hr_recipients(self.db, cycle), [ANN, BOB])
        self.assertEqual(perf_plans.hr_recipients(self.db, A), [ANN, BOB])
        cycle.company_id = B                                          # no contact: whoever started it
        self.assertEqual(perf_reviews.hr_recipients(self.db, cycle), [PAT])

    def test_nobody_starts_their_own_promotion_through_act_as(self):
        import hr_life_events
        emp = self.db.query(models.NexusEmployee).filter_by(work_email=PAT).one()
        acting = {**U(ANN), "acting_as": True, "real_email": PAT.upper()}
        for change in ("promotion", "pay_change"):
            with self.assertRaises(hr_life_events.PacketError) as e:
                hr_life_events._promotion_details(self.db, acting, emp, {"change_type": change})
            self.assertEqual(e.exception.status, 403)

    def test_a_reset_drops_only_its_own_group(self):
        out = self.own_settings()
        self.assertEqual(out["overrideKeys"], ["checkinEveryDays", "kudosTeams", "kudosValues"])
        out = self.save(U(ANN), settings={}, reset=True, resetKeys=["kudosValues"])
        self.assertEqual((out["overrideKeys"], out["settings"]["kudosValues"]), (["checkinEveryDays", "kudosTeams"], []))
        self.assertEqual((out["settings"]["checkinEveryDays"], out["settings"]["kudosTeams"]["id"]), (30, "ch-a"))
        self.refused(403, self.save, U(ANN), settings={}, reset=True, resetKeys=["kudosTeams"])
        out = self.save(SUPER, settings={}, reset=True, resetKeys=["kudosTeams"])
        self.assertEqual((out["overrideKeys"], out["settings"]["kudosTeams"]["id"]), (["checkinEveryDays"], "ch-org"))
        out = self.save(U(ANN), settings={}, reset=True, resetKeys=["checkinEveryDays", "oneOnOneReminder"])
        self.assertEqual((out["override"], out["overrideKeys"]), (False, []))

    def test_an_older_screens_reset_never_moves_where_kudos_post(self):
        self.own_settings()
        out = self.save(U(ANN), settings={"kudosValues": []}, reset=True)     # the old Kudos Values button
        self.assertEqual(out["overrideKeys"], ["checkinEveryDays", "kudosTeams"])
        out = self.save(U(ANN), reset=True)                                   # no keys at all
        self.assertEqual((out["overrideKeys"], out["settings"]["kudosTeams"]["id"]), (["kudosTeams"], "ch-a"))

    def test_the_whole_copy_sent_back_saves_and_only_a_teams_change_is_refused(self):
        vals = self.own_settings()["settings"]
        out = self.save(U(ANN), settings={**vals, "oneOnOneReminder": False})
        self.assertEqual((out["settings"]["oneOnOneReminder"], out["settings"]["kudosTeams"]["id"]), (False, "ch-a"))
        self.refused(403, self.save, U(ANN), settings={**vals, "kudosTeams": ORG_PLACE})
        self.refused(403, self.save, U(ANN), settings={"kudosTeamsChatId": "19:x"})

    # ── the company wall ────────────────────────────────────────────────────
    def test_a_packet_of_another_company_is_not_found(self):
        self.db.add(models.HrSignTemplate(id="tpl", name="T", kind="offer", entity_id="", status="active", body=["x"],
                                          roles=[{"key": "employee", "label": "E", "order": 1}]))
        for pid, co, wt in (("p-a", A, "any"), ("p-b", B, "any"), ("p-all", "", "employee")):
            self.db.add(models.HrPacketSetting(id=pid, entity_id=co, event="separation", worker_type=wt, template_id="tpl",
                                               subject_role="employee", email_message="theirs"))
        self.db.commit()

        def put(pid):
            return hle.save_packet(hle.PacketSettingIn(id=pid, entity_id=A, event="separation", worker_type="any", template_id="tpl",
                                                       subject_role="employee", email_message="mine"), U(SCOPED), self.db)
        self.refused(404, put, "p-b")
        self.refused(403, put, "p-all")
        self.assertEqual(put("p-a")["id"], "p-a")
        self.assertEqual({p.id: p.email_message for p in self.db.query(models.HrPacketSetting)},
                         {"p-a": "mine", "p-b": "theirs", "p-all": "theirs"})

    def test_checklists_go_only_in_a_project_hr_may_pick(self):
        for pid, co in (("pr-a", A), ("pr-b", B)):
            self.db.add(models.TaskProject(id=pid, name=pid, company_id=co))
        self.db.commit()

        def put(user, **place):
            return hr_checklists.save_task_place(
                hr_checklists.PlaceIn(place={k: {"projectId": v} for k, v in place.items()}, move=False), A, user, self.db)
        self.refused(400, put, U(SCOPED), onboarding="pr-b")
        self.assertEqual(put(U(SCOPED), onboarding="pr-a")["place"]["onboarding"]["projectId"], "pr-a")
        put(SUPER, onboarding="pr-b")
        out = put(U(SCOPED), onboarding="pr-b", promotion="pr-a")     # what is already there may be sent back
        self.assertEqual({k: v["projectId"] for k, v in out["place"].items()}, {"onboarding": "pr-b", "promotion": "pr-a"})
        self.refused(400, put, U(SCOPED), promotion="pr-b")

    # ── sender overrides ────────────────────────────────────────────────────
    def groups(self, out):
        return [(g["id"], g["label"], g["emails"]) for g in out["senderOverrides"]]

    def put_overrides(self, user=SUPER, **body):
        return hr.save_signature_sender_overrides(hr.SenderOverridesIn(**body), user, self.db)

    def test_sender_overrides_merge_by_id(self):
        g = lambda i, label="", emails=None: {"id": i, "label": label or i, "template": "classic",  # noqa: E731
                                              "emails": [f"{i}@x.test"] if emails is None else emails, "fields": {}}
        self.put_overrides(changed=[g("one")])                        # the first save ever
        self.put_overrides(overrides=[g("one"), g("two"), g("three")])
        out = self.put_overrides(changed=[g("four"), g("two", "New")], removed=["one"])
        self.assertEqual(self.groups(out), [("two", "New", ["two@x.test"]), ("three", "three", ["three@x.test"]),
                                            ("four", "four", ["four@x.test"])])
        self.assertEqual(len(self.groups(self.put_overrides(changed=[], removed=[]))), 3)
        self.assertEqual([x[0] for x in self.groups(self.put_overrides(changed=[g("three", emails=[])]))], ["two", "four"])
        self.refused(400, self.put_overrides)                         # nothing named: never an empty list
        self.refused(400, self.put_overrides, changed=[{**g("two"), "template": "nope"}])
        self.refused(403, self.put_overrides, U(ANN, 4), removed=["two"])
        self.assertEqual([x[0] for x in self.groups(self.put_overrides(removed=["gone"]))], ["two", "four"])

    # ── departments and locations ───────────────────────────────────────────
    def test_a_renamed_department_keeps_its_records(self):
        self.db.add(models.HrDepartment(id="d-it", company_id=A, name="IT", lead_email=HEAD, sort_order=0))
        self.db.add(models.HrDepartment(id="d-it-b", company_id=B, name="IT", sort_order=0))     # so a shared role's "IT" is theirs too
        for rid, co, job in (("r-own", A, 1), ("r-shared", "", 1), ("r-b", B, 1)):
            self.db.add(models.NexusGroup(id=rid, name=rid, department="IT", is_job_role=job, company_id=co))
        for cid, rid in (("c-own", "r-own"), ("c-none", "")):
            self.db.add(models.HrCandidate(id=cid, first_name="C", last_name=cid, company=A, department="it ", role_id=rid, stage="decision"))
        self.db.add(models.HrJobOpening(id="o", title="Dev", company=A, department="IT"))
        self.db.add(models.HrHeadcountRequest(id="h", company=A, department="IT"))
        self.db.commit()
        hr.update_department(A, "d-it", hr.DepartmentUpdate(name="Technology"), SUPER, self.db)
        self.db.expire_all()
        got = lambda m, i: self.db.get(m, i).department  # noqa: E731
        self.assertEqual([got(models.NexusGroup, "r-own"), got(models.HrCandidate, "c-own"), got(models.HrCandidate, "c-none"),
                          got(models.HrJobOpening, "o"), got(models.HrHeadcountRequest, "h"), got(models.NexusEmployee, PAT)],
                         ["Technology"] * 6)
        self.assertEqual([got(models.NexusGroup, "r-shared"), got(models.NexusGroup, "r-b")], ["IT", "IT"])
        for cid in ("c-own", "c-none"):
            self.assertEqual(hiring_screening.department_head(self.db, self.db.get(models.HrCandidate, cid)), HEAD)

    def test_a_company_unticked_in_the_library_is_off_the_site(self):
        for sid, old in (("s-1", A), ("s-2", "")):
            self.db.add(models.HrWorkSite(id=sid, name=sid, company=old))
            self.db.flush()
            hr._link_site(self.db, A, sid, "t")
            hr._link_site(self.db, B, sid, "t")
        pat = self.db.get(models.NexusEmployee, PAT)
        pat.work_site_ids = json.dumps(["s-1", "s-2"])
        self.db.commit()
        out = hr.update_work_site("s-1", hr.WorkSiteUpdate(company_ids=[B]), SUPER, self.db)
        self.db.expire_all()
        self.assertEqual(out["companies"], [B])
        self.assertEqual(hr.allowed_site_ids(self.db.get(models.NexusEmployee, PAT)), ["s-2"])
        self.assertEqual(self.db.get(models.HrWorkSite, "s-1").company, "")     # the boot backfill would link it again
        hr.remove_company_work_site(A, "s-2", SUPER, self.db)                   # the company's own tab: the same rule
        self.db.expire_all()
        self.assertEqual(hr.allowed_site_ids(self.db.get(models.NexusEmployee, PAT)), [])


if __name__ == "__main__":
    unittest.main()
