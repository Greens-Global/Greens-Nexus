"""People review, 12/29/2026 - what a person holds and the away line
(person_holds.py, routers/person_holds.py).

Pins:
  * the away line leaves out anyone the caller's company wall hides, the way
    the people pickers do - and says everything again once the walls are off;
  * a source that answers with a refusal is NAMED, like any other failure -
    never read as "nothing";
  * the person's access groups are read once for the list and the Remove From
    Access Groups control together;
  * that control is never offered while acting as someone;
  * the Task Teams row still counts exactly the teams that list the person
    (never a binned team, never a longer address that only contains theirs).

Run: python -m pytest test_people_review_reads_holds.py -q
"""
import os
import tempfile

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"
os.environ["NEXUS_SKIP_AUTH"] = "true"
os.environ.pop("ANTHROPIC_API_KEY", None)
os.environ.pop("SUPABASE_URL", None)

from fastapi import HTTPException               # noqa: E402
from sqlalchemy import event                    # noqa: E402

import cache                                    # noqa: E402
import database                                 # noqa: E402
import models                                   # noqa: E402
import person_holds                             # noqa: E402
from construction_jobs_testkit import A, ADMIN, B, CREW, CREW2, MGR_A, MGR_B, OUTSIDER, JobsBase, iso  # noqa: E402


class Base(JobsBase):
    tmp_db = _tmp.name

    def setUp(self):
        super().setUp()
        for m in (models.Workflow, models.TimeOffRequest, models.HrLeaveRequest, models.KbDocument,
                  models.KbCourseAssignment):
            self.db.query(m).delete()
        self.db.query(models.TaskTeam).execution_options(include_deleted=True).delete()
        self.emp(CREW).manager_email = MGR_A
        self.db.commit()

    def emp(self, email):
        return self.db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email == email).one()

    def statements(self):
        """The SQL sent while the block runs."""
        seen = []

        def note(conn, cursor, statement, parameters, context, executemany):
            seen.append(statement)
        event.listen(database.engine, "before_cursor_execute", note)
        self.addCleanup(lambda: event.contains(database.engine, "before_cursor_execute", note)
                        and event.remove(database.engine, "before_cursor_execute", note))
        return seen


class AwayBehindTheWall(Base):
    def setUp(self):
        super().setUp()
        self.db.add(models.TimeOffRequest(id="o1", employee_email=CREW, type="sick", status="approved",
                                          start_date="2026-12-08", end_date="2026-12-12"))
        self.db.add(models.TimeOffRequest(id="o2", employee_email=MGR_B, type="vacation", status="approved",
                                          start_date="2026-12-08", end_date="2026-12-10"))
        self.db.add(models.TimeOffRequest(id="o3", employee_email="nobody@greensglobal.com", type="vacation",
                                          status="approved", start_date="2026-12-08", end_date="2026-12-10"))
        self.db.commit()

    def away(self, who, emails=(CREW, MGR_B, "nobody@greensglobal.com")):
        self.as_(who)
        r = self.client.get(f"/person-holds/away?emails={','.join(emails)}&on=2026-12-09")
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()["away"]

    def test_someone_in_another_company_is_left_out(self):
        self.assertEqual(self.away(MGR_A), {CREW: {"from": "2026-12-08", "to": "2026-12-12"}})
        self.assertEqual(self.away(MGR_B), {MGR_B: {"from": "2026-12-08", "to": "2026-12-10"}})
        self.assertEqual(self.away(CREW2, (MGR_B,)), {})

    def test_nobody_the_walls_do_not_confine_loses_anything(self):
        self.assertEqual(sorted(self.away(ADMIN)), sorted([CREW, MGR_B, "nobody@greensglobal.com"]))

    def test_walls_off_says_everyone_as_before(self):
        self.db.query(models.NexusSetting).filter(models.NexusSetting.key == "company_walls").delete()
        self.db.commit()
        cache.settings_config.invalidate()
        self.assertEqual(sorted(self.away(MGR_B)), sorted([CREW, MGR_B, "nobody@greensglobal.com"]))

    def test_a_removed_persons_row_admits_nobody(self):
        self.db.add(models.NexusEmployee(id="e-old", first_name="Old", last_name="Row", status="active", company=B,
                                         work_email=CREW, deleted_at=iso()))
        self.db.commit()
        self.assertEqual(self.away(MGR_B, (CREW,)), {})

    def test_the_function_alone_keeps_its_old_answer(self):
        self.assertEqual(sorted(person_holds.away_on(self.db, [CREW, MGR_B], "2026-12-09")), sorted([CREW, MGR_B]))


class TheOneRead(Base):
    def setUp(self):
        super().setUp()
        d = self.db
        d.add(models.NexusGroup(id="g1", name="Site Keys", is_job_role=0, company_id=A))
        d.add(models.NexusGroupMember(group_id="g1", email=CREW, added_by=ADMIN, added_at=iso()))
        d.commit()
        self.admin = {"email": ADMIN, "level": 5}

    def swap(self, key, fn):
        src = next(s for s in person_holds.SOURCES if s.key == key)
        i = person_holds.SOURCES.index(src)
        person_holds.SOURCES[i] = person_holds.Source(src.key, src.label, fn)
        self.addCleanup(lambda: person_holds.SOURCES.__setitem__(i, src))

    def test_a_source_that_refuses_is_named(self):
        def refuses(db, emp, reader):
            raise HTTPException(403, "Not yours")
        self.swap("tickets", refuses)
        out = person_holds.for_person(self.db, self.admin, self.emp(CREW))
        self.assertEqual(out["errors"], [{"source": "tickets", "label": "Tickets"}])
        self.assertIn("jobs", [r["key"] for r in out["rows"]])
        self.assertIn("groups", [r["key"] for r in out["rows"]])

    def test_the_groups_are_read_once(self):
        emp = self.emp(CREW)
        seen = self.statements()
        out = person_holds.for_person(self.db, self.admin, emp)
        self.assertTrue(out["canLeaveGroups"])
        self.assertEqual(sum("nexus_group_members" in s and "JOIN" in s.upper() for s in seen), 1, seen)

    def test_a_group_added_later_in_the_request_is_seen(self):
        emp = self.emp(CREW)
        self.assertEqual(len(person_holds.group_rows(self.db, CREW)), 1)
        self.db.add(models.NexusGroup(id="g9", name="Yard", is_job_role=0, company_id=A))
        self.db.add(models.NexusGroupMember(group_id="g9", email=CREW, added_by=ADMIN, added_at=iso()))
        self.db.commit()
        self.assertEqual([g.name for g in person_holds.group_rows(self.db, CREW)], ["Site Keys", "Yard"])
        self.assertEqual(person_holds.for_person(self.db, self.admin, emp)["rows"][-1]["count"], 2)

    def test_never_offered_while_acting_as_someone(self):
        emp = self.emp(CREW)
        self.assertTrue(person_holds.for_person(self.db, self.admin, emp)["canLeaveGroups"])
        acting = {**self.admin, "acting_as": ADMIN, "real_email": MGR_A, "real_level": 5}
        self.assertFalse(person_holds.for_person(self.db, acting, emp)["canLeaveGroups"])


class TaskTeams(Base):
    def setUp(self):
        super().setUp()
        d = self.db

        def team(tid, name, members, **kw):
            d.add(models.TaskTeam(id=tid, name=name, member_emails=members, created_at=iso(), **kw))
        team("t1", "Yard Crew", [CREW, CREW2])
        team("t2", "Mixed Case", [" " + CREW.upper() + " "])
        team("t3", "Mine Alone", [CREW], approval_status="pending")
        team("t4", "Not Theirs", ["x" + CREW, OUTSIDER])            # a longer address that contains theirs
        team("t5", "Binned", [CREW], deleted_at=iso())
        team("t6", "Empty", [])
        d.commit()

    def row(self, email):
        out = person_holds.for_person(self.db, {"email": ADMIN, "level": 5}, self.emp(email))
        return next((r for r in out["rows"] if r["key"] == "teams"), None)

    def test_it_counts_the_teams_that_list_them_and_names_the_approved_ones(self):
        row = self.row(CREW)
        self.assertEqual(row["count"], 3)
        self.assertEqual(row["words"], "3 task teams")
        self.assertEqual([i["title"] for i in row["items"]], ["Mixed Case", "Yard Crew"])   # a personal team is counted, never named
        self.assertEqual(self.row(OUTSIDER)["count"], 1)
        self.assertIsNone(self.row(MGR_A))

    def test_the_read_carries_three_columns_and_the_address(self):
        seen = self.statements()
        self.row(CREW)
        teams = [s for s in seen if "FROM task_teams" in s]
        self.assertEqual(len(teams), 1, teams)
        self.assertIn("LIKE", teams[0].upper())
        self.assertNotIn("project_ids", teams[0])

    def test_an_unusual_address_is_matched_without_the_narrowing(self):
        odd = "o'brien@greensglobal.com"
        self.db.add(models.NexusEmployee(id="e-odd", first_name="Odd", last_name="Person", work_email=odd,
                                         status="active", deleted_at="", company=A))
        self.db.add(models.TaskTeam(id="t7", name="Odd Team", member_emails=[odd], created_at=iso()))
        self.db.commit()
        seen = self.statements()
        self.assertEqual(self.row(odd)["count"], 1)
        self.assertNotIn("LIKE", next(s for s in seen if "FROM task_teams" in s).upper())


class LiveJobs(Base):
    def test_only_live_jobs_and_a_job_behind_the_wall_is_not_named(self):
        self.db.add(self.job("pb2", "Job B Two", B, managers=[MGR_B], workers=[CREW]))
        self.db.add(self.job("pdone", "Old Job", A, managers=[MGR_A], workers=[CREW], status="complete"))
        self.db.add(self.job("parch", "Shelved", A, managers=[MGR_A], workers=[CREW], archived=True))
        self.db.add(self.job("pnone", "No Status", A, workers=[CREW], status=None))
        self.db.commit()
        self.as_(MGR_A)
        rows = {r["key"]: r for r in self.client.get(f"/person-holds/e-{CREW}").json()["rows"]}
        self.assertEqual(rows["jobs"]["count"], 3)
        self.assertEqual([(i["title"], i["detail"]) for i in rows["jobs"]["items"]],
                         [("Job A", "Crew"), ("No Status", "Crew")])
        seen = self.statements()
        person_holds.for_person(self.db, {"email": ADMIN, "level": 5}, self.emp(CREW))
        jobs = [s for s in seen if "FROM construction_projects" in s]
        self.assertEqual(len(jobs), 1, jobs)
        self.assertNotIn("labor_codes", jobs[0])
