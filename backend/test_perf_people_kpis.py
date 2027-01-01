"""Performance for everyone a person leads, KPIs that connect, and the
teammate's page (Neil, 12/21 and 12/22/2026) - performance.py, perf_kpis.py,
perf_wins.py and the second review in perf_reviews.py, on a throwaway database.

  * who: a manager all the way down their line, a principal anyone on staff,
    guests on nobody's team, a principal never sees what a bonus pays;
  * a goal set by somebody else asks for a yes, new terms ask again, Talk It
    Over goes on the 1:1's agenda, a goal reached is stamped once and told;
  * KPIs: a site figure from the daily counts, never a guessed site; given to
    a person by whoever leads them, to a role by HR or a principal only;
    entered once a month; ended, never deleted;
  * the page praises only what happened; the review starts from the wins;
  * a second review is a principal's, and the manager's rating stays official;
  * a reminder waits until somebody on a time clock is on it.

Run with: python -m pytest test_perf_people_kpis.py -q
"""
import os
import tempfile
import unittest
from datetime import date, datetime, timedelta, timezone
from unittest import mock

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

from fastapi import HTTPException  # noqa: E402

import auth  # noqa: E402
import database  # noqa: E402
import models  # noqa: E402
import perf_kpis  # noqa: E402
import perf_metrics  # noqa: E402
import perf_reviews as pr  # noqa: E402
import perf_wins  # noqa: E402
import performance as perf  # noqa: E402
from routers import perf_scorecards as score_api  # noqa: E402
from routers import performance as api  # noqa: E402

CO, CO2 = "co-a", "co-b"
P1, P2, MGR, LEAD, EMP, PEER, OUT, HR, GUEST, FAR = (f"{x}.kp@greensglobal.com" for x in (
    "principal", "founder", "mgr", "lead", "emp", "peer", "out", "hr", "guest", "far"))
F1, F2 = "fac_1", "fac_2"


def U(email, level=1, **kw):
    return {"email": email, "role": "employee", "level": level, **kw}


class Case(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        actual = database.engine.url.database or ""
        assert os.path.abspath(actual) == os.path.abspath(_tmp_db.name), actual
        models.Base.metadata.create_all(bind=database.engine)

    @classmethod
    def tearDownClass(cls):
        database.engine.dispose()
        try:
            os.remove(_tmp_db.name)
        except (FileNotFoundError, PermissionError):
            pass

    def setUp(self):
        auth._role_cache.clear()
        perf_metrics.clear_cache()
        self.db = database.SessionLocal()
        for m in (models.PerfGoal, models.PerfGoalCheckin, models.PerfOneOnOne, models.PerfMeeting, models.PerfAgendaItem,
                  models.PerfKpi, models.PerfKpiTarget, models.PerfKpiRating, models.PerfWin, models.PerfKudos,
                  models.PerfScorecard, models.PerfScorecardKpi, models.PerfReview, models.PerfReviewCycle, models.NexusGroup,
                  models.NexusGroupMember, models.NexusEmployee, models.HrEntity, models.NexusNotification, models.TimePunch,
                  models.CubbyFacility, models.CubbyDailySnapshot, models.CubbyRental, models.NexusSetting, models.OpsAccessRule):
            self.db.query(m).delete()
        self.db.add(models.HrEntity(id=CO, name="A Co", hr_contact_email=HR))
        self.db.add(models.HrEntity(id=CO2, name="B Co", hr_contact_email=""))
        # MGR -> LEAD -> EMP, PEER; OUT and the principals stand on their own.
        for email, first, mgr, title, co, kind, loc in (
                (P1, "Pia", "", "Managing Principal", CO, "internal", ""), (P2, "Fred", "", "Founding  principal", CO2, "internal", ""),
                (MGR, "Max", P1, "Area Manager", CO, "internal", ""), (LEAD, "Lea", MGR, "Site Lead", CO, "internal", ""),
                (EMP, "Erin", LEAD, "Site Manager I", CO, "internal", "GS Escondido"), (PEER, "Pat", LEAD, "Site Manager I", CO, "internal", ""),
                (OUT, "Oz", "", "Principal Engineer", CO, "internal", ""), (HR, "Hana", "", "HR", CO, "internal", ""),
                (GUEST, "Gus", MGR, "Principal", CO, "guest", ""), (FAR, "Fay", "", "Clerk", CO2, "internal", "")):
            self.db.add(models.NexusEmployee(id=f"id-{first}", work_email=email, first_name=first, last_name="Test", company=co, manager_email=mgr,
                                             department="Ops", status="active", job_title=title, identity_type=kind, location=loc))
        self.db.add(models.NexusGroup(id="role-sm", name="Site Manager I", is_job_role=1, company_id=""))
        for e in (EMP, PEER):
            self.db.add(models.NexusGroupMember(group_id="role-sm", email=e))
        for f, n in ((F1, "Greens Storage Escondido"), (F2, "Greens Storage Valley Center")):
            self.db.add(models.CubbyFacility(facility_id=f, name=n, enabled=True))
        self.today = date.fromisoformat(perf.local_today())
        self.db.commit()

    def tearDown(self):
        self.db.close()

    def fresh(self):
        self.db.info.clear()
        self.db.expire_all()

    def snap(self, fid, day, rented, total=100, due=300, rent=10000, autopay=60, renters=100):
        d = day.isoformat()
        self.db.add(models.CubbyDailySnapshot(id=f"{fid}:{d}", facility_id=fid, snapshot_date=d, units_total=total, units_rented=rented,
                                              past_due_cents=due, rent_roll_cents=rent, autopay_count=autopay, renters_total=renters))

    def refused(self, fn, code=403):
        with self.assertRaises(HTTPException) as e:
            fn()
        self.assertEqual(e.exception.status_code, code, e.exception.detail)
        return e.exception.detail

    def goal(self, user, **kw):
        out = api.create_goal(api.GoalIn(**{"title": "Ship it", "level": "personal", **kw}), user, self.db)
        self.fresh()
        return out

    def bells(self, to):
        return [n for n in self.db.query(models.NexusNotification).filter_by(recipient=to).all()]


class ReachTests(Case):
    def test_the_title_makes_a_principal_and_only_on_staff(self):
        self.assertTrue(perf.principal(self.db, P1))
        self.assertTrue(perf.principal(self.db, P2))
        self.assertFalse(perf.principal(self.db, OUT))        # "Principal Engineer" is not one
        self.assertFalse(perf.principal(self.db, GUEST))      # a guest never is

    def test_my_team_is_the_whole_line_and_a_principal_s_is_everyone(self):
        def who(email):
            self.fresh()
            return {r["email"]: r for r in api.my_people(U(email), self.db)}
        mine = who(MGR)
        self.assertEqual(set(mine), {LEAD, EMP, PEER})                      # all the way down; the guest is not on it
        self.assertEqual((mine[LEAD]["direct"], mine[EMP]["direct"], mine[EMP]["managerName"]), (True, False, "Lea Test"))
        self.assertEqual(set(who(P2)), {P1, MGR, LEAD, EMP, PEER, OUT, HR, FAR})
        self.assertEqual(who(EMP), {})
        self.assertEqual([r["email"] for r in api.my_team(U(MGR), self.db)], [LEAD])
        self.fresh()
        self.assertEqual(set(api.people_numbers(U(MGR), self.db)), {LEAD, EMP, PEER})

    def test_a_principal_leads_anyone_and_a_manager_only_their_line(self):
        self.goal(U(P2), owner_email=EMP)
        self.goal(U(MGR), owner_email=EMP, title="Two")
        self.refused(lambda: self.goal(U(OUT), owner_email=EMP))
        self.refused(lambda: self.goal(U(MGR), owner_email=OUT))
        self.refused(lambda: self.goal(U(LEAD), owner_email=MGR))
        with mock.patch("routers.hr_interviews._graph_create_meeting", return_value={}):
            s = api.create_one_on_one(api.OneOnOneIn(report_email=EMP, start_local="2099-01-05T10:00"), U(P2), self.db)
        self.assertTrue(s["current"])

    def test_a_principal_reads_the_score_but_never_what_a_bonus_pays(self):
        with mock.patch("perf_bonus.plan_summary", return_value={"targetPct": 5}):
            self.assertIsNone(score_api.my_score(EMP, "", U(P2), self.db)["bonusPlan"])
            self.assertEqual(score_api.my_score(EMP, "", U(MGR), self.db)["bonusPlan"], {"targetPct": 5})
            self.assertEqual(score_api.my_score("", "", U(EMP), self.db)["bonusPlan"], {"targetPct": 5})


class AnswerTests(Case):
    def test_a_goal_set_by_somebody_else_asks_for_a_yes(self):
        g = self.goal(U(MGR), owner_email=EMP, title="Train a backup")
        self.assertEqual((g["asked"], g["askedByName"], g["canAnswer"]), (True, "Max Test", False))
        self.assertTrue(any("Max Test set a goal for Erin Test" in b.body for b in self.bells(LEAD)))      # her own manager hears
        self.refused(lambda: api.accept_goal(g["id"], U(LEAD), self.db))
        out = api.accept_goal(g["id"], U(EMP), self.db)
        self.assertEqual((out["asked"], bool(out["acceptedAt"])), (False, True))
        self.assertTrue(any("said I'm In: Train a backup" in b.body for b in self.bells(MGR)))
        self.assertTrue(all(b.actioned for b in self.bells(EMP) if b.ref_id.startswith(perf.GOAL_NEW)))    # answered = settled
        self.refused(lambda: api.accept_goal(g["id"], U(EMP), self.db), 409)
        # New terms are a new question; a note is not.
        self.fresh()
        self.assertFalse(api.update_goal(g["id"], api.GoalPatch(description="Why"), U(MGR), self.db)["asked"])
        self.assertTrue(api.update_goal(g["id"], api.GoalPatch(title="Train two"), U(LEAD), self.db)["asked"])
        self.assertFalse(self.goal(U(EMP), title="My own")["asked"])

    def test_talk_it_over_goes_on_the_next_one_on_one(self):
        with mock.patch("routers.hr_interviews._graph_create_meeting", return_value={}):
            api.create_one_on_one(api.OneOnOneIn(report_email=EMP, start_local="2099-01-05T10:00"), U(LEAD), self.db)
        g = self.goal(U(LEAD), owner_email=EMP, title="Sell 20 locks")
        out = api.talk_goal(g["id"], api.TalkIn(note="Is 20 fair?"), U(EMP), self.db)
        self.assertTrue(out["onAgenda"])
        self.assertTrue(out["asked"])                                                    # still theirs to agree to
        self.assertEqual([a.text for a in self.db.query(models.PerfAgendaItem).all()], ["My goal: Sell 20 locks - Is 20 fair?"])
        self.assertTrue(any("Is 20 fair?" in b.body for b in self.bells(LEAD)))
        import approvals_inbox
        waiting = lambda: [r["id"] for r in approvals_inbox._perf_goal_answer(self.db, U(EMP), {})]   # noqa: E731
        self.assertEqual(waiting(), [])                                                  # with Lea now
        api.update_goal(g["id"], api.GoalPatch(title="Sell 10 locks"), U(LEAD), self.db)
        self.assertEqual(waiting(), [g["id"]])
        self.assertTrue(all(b.actioned for b in self.bells(LEAD) if b.ref_id.startswith(perf.GOAL_TALK)))

    def test_a_goal_reached_is_told_once_and_can_reopen(self):
        g = self.goal(U(LEAD), owner_email=EMP, title="Unit audit", due_on=(self.today + timedelta(days=9)).isoformat())
        api.check_in(g["id"], api.CheckinIn(value=100), U(EMP), self.db)
        row = self.db.get(models.PerfGoal, g["id"])
        self.assertTrue(row.reached_at)
        self.assertEqual(sum("reached a goal 9 days early: Unit audit" in b.body for b in self.bells(LEAD)), 1)
        self.fresh()
        home = api.my_home(U(EMP), self.db)
        self.assertEqual([(r["title"], r["early"], r["manager"]) for r in home["reached"]], [("Unit audit", "9 days early", "Lea")])
        api.celebrated(g["id"], api.TalkIn(note="Pat helped"), U(EMP), self.db)
        self.fresh()
        home = api.my_home(U(EMP), self.db)
        self.assertEqual(home["reached"], [])
        self.assertIn("Pat helped", home["wins"][0]["line"])
        self.assertEqual(sum("Unit audit" in b.body for b in self.bells(LEAD)), 1)
        api.check_in(g["id"], api.CheckinIn(value=80), U(EMP), self.db)
        self.assertEqual(self.db.get(models.PerfGoal, g["id"]).reached_at, "")

    def test_asking_for_a_one_on_one(self):
        self.assertEqual(api.ask_one_on_one(api.AskIn(note="My schedule"), U(EMP), self.db)["manager"], "Lea Test")
        self.assertTrue(any("My schedule" in b.body for b in self.bells(LEAD)))
        self.refused(lambda: api.ask_one_on_one(api.AskIn(), U(P1), self.db), 400)
        with mock.patch("routers.hr_interviews._graph_create_meeting", return_value={}):
            api.create_one_on_one(api.OneOnOneIn(report_email=EMP, start_local="2099-01-05T10:00"), U(LEAD), self.db)
        self.assertTrue(all(b.actioned for b in self.bells(LEAD) if b.ref_id.startswith(perf.ONE_ON_ONE_ASK)))


class KpiTests(Case):
    def give(self, user, **kw):
        out = api.give_kpi(api.KpiGiveIn(**kw), user, self.db)
        self.fresh()
        return out

    def test_a_site_is_suggested_and_never_guessed(self):
        self.snap(F1, self.today, 91)
        self.db.commit()
        o = api.kpi_options(EMP, "", U(MGR, 3), self.db)
        self.assertEqual(o["people"], [{"email": EMP, "name": "Erin Test", "site": F1, "confirmed": False}])
        occ = next(k for k in o["kpis"] if k["key"] == "site:occupancy")
        self.assertEqual((occ["now"], occ["from"]), ("91%", "Escondido, from Cubby"))
        self.assertEqual([s["name"] for s in o["sites"]], ["Escondido", "Valley Center", "All Sites"])
        self.fresh()
        self.assertIn("Pick Erin Test's site", self.refused(lambda: self.give(U(MGR, 3), kpi="site:occupancy", target=93, people=[EMP]), 400))
        self.fresh()
        self.give(U(MGR, 3), kpi="site:occupancy", target=90, people=[EMP], sites={EMP: F1})
        self.assertEqual(perf_kpis.own_site(self.db, EMP), F1)                # now somebody has said
        row = api.person_kpis(EMP, U(EMP), self.db)["kpis"][0]
        self.assertEqual((row["display"], row["targetText"], row["status"], row["from"]), ("91%", "90%", "met", "Escondido, from Cubby"))

    def test_site_figures_and_their_trend(self):
        last = self.today.replace(day=1) - timedelta(days=1)
        self.snap(F1, last, 89, due=460)
        self.snap(F1, self.today, 91, due=310)
        self.snap(F2, self.today, 45, total=50)
        for i, d in enumerate((self.today, self.today, last)):
            self.db.add(models.CubbyRental(id=f"r{i}", facility_id=F1, move_in_date=d.isoformat()))
        self.db.commit()
        t = self.today.isoformat()
        self.assertEqual(perf_kpis.site_value(self.db, "site:past_due", F1, t, t), 3.1)
        self.assertEqual(perf_kpis.site_value(self.db, "site:move_ins", F1, t[:8] + "01", t), 2)
        self.assertEqual(perf_kpis.site_value(self.db, "site:occupancy", f"{F1},{F2}", t, t), 90.7)   # both, added up
        self.give(U(LEAD, 3), kpi="site:past_due", target=4, people=[EMP], site=F1)
        row = perf_kpis.for_people(self.db, [EMP], trends=True)[EMP][0]
        self.assertEqual((row["status"], row["targetText"], row["trend"]), ("met", "4% or less", f"Down 1.5 points from {last.strftime('%b')}"))
        old = (self.today - timedelta(days=40)).isoformat()
        self.assertIsNone(perf_kpis.site_value(self.db, "site:occupancy", F2, old, old))                # no count that day

    def test_a_goal_on_a_site_figure_moves_from_where_it_stood_and_is_done_when_it_gets_there(self):
        self.snap(F1, self.today, 89)
        self.db.commit()
        due = (self.today + timedelta(days=60)).isoformat()
        self.assertIn("already at 89%", self.refused(lambda: self.goal(U(LEAD, 3), owner_email=EMP, metric_key="site:occupancy", target_value=85,
                                                                      kpi_site=F1), 400))
        self.fresh()
        g = self.goal(U(LEAD, 3), owner_email=EMP, title="93% rented", metric_key="site:occupancy", target_value=93, kpi_site=F1, due_on=due)
        self.assertEqual((g["startValue"], g["progress"], g["kpiFrom"], g["measuredByNexus"], g["canCheckIn"]), (89, 0, "Cubby (Escondido)", True, False))
        snap = self.db.get(models.CubbyDailySnapshot, f"{F1}:{self.today.isoformat()}")
        snap.units_rented = 91
        self.db.commit()
        self.fresh()
        g = api.get_goal(g["id"], U(EMP), self.db)
        self.assertEqual((g["currentValue"], g["progress"], g["status"]), (91, 50, "on_track"))
        snap = self.db.get(models.CubbyDailySnapshot, f"{F1}:{self.today.isoformat()}")
        snap.units_rented = 93
        self.db.commit()
        self.fresh()
        self.assertEqual(api.my_home(U(EMP), self.db)["reached"][0]["title"], "93% rented")
        snap = self.db.get(models.CubbyDailySnapshot, f"{F1}:{self.today.isoformat()}")
        snap.units_rented = 92                                               # a tenant leaves the next day: a win stays a win
        self.db.commit()
        self.fresh()
        self.assertEqual(api.get_goal(g["id"], U(EMP), self.db)["status"], "done")

    def test_who_gives_a_kpi(self):
        """Neil, 12/22/2026: managers, principals and HR for their own people;
        HR and principals only for a whole role."""
        for who in (LEAD, MGR, P2, HR):
            self.give(U(who), kpi="training", target=100, people=[EMP])
        for who in (PEER, OUT, EMP):
            self.refused(lambda: self.give(U(who), kpi="training", target=100, people=[EMP]))
        self.assertEqual(self.db.query(models.PerfKpiTarget).filter_by(email=EMP, ended_at="").count(), 1)     # given again = changed
        self.assertEqual(self.db.query(models.PerfKpiTarget).filter_by(email=EMP).count(), 4)                  # and kept
        for who in (LEAD, MGR):
            self.refused(lambda: self.give(U(who), kpi="on_time", target=95, role_id="role-sm"))
            self.assertEqual(api.kpi_roles(U(who), self.db), [])
        self.refused(lambda: self.give(U(HR), kpi="on_time", target=95, role_id="role-sm"))          # HR of one company, a role every company shares
        self.give(U(P2), kpi="on_time", target=95, role_id="role-sm")
        self.assertEqual([(r["key"], r["kind"]) for r in perf_kpis.for_people(self.db, [PEER])[PEER]], [("on_time", "role")])
        self.assertTrue(any("On-Time Arrival, target 95%" in b.body for b in self.bells(PEER)))
        self.refused(lambda: self.give(U(LEAD), kpi="on_time", target=140, people=[EMP]), 400)

    def test_the_person_s_own_target_wins_and_a_scorecard_beats_both(self):
        self.give(U(P1), kpi="training", target=100, role_id="role-sm")
        self.give(U(LEAD), kpi="training", target=80, people=[EMP])
        self.assertEqual([(r["target"], r["kind"]) for r in perf_kpis.for_people(self.db, [EMP])[EMP]], [(80, "person")])
        import perf_scorecards as sc
        sc.save(self.db, U(P1, 5), CO, "role-sm", [{"kpi": "training", "weight": 100, "target": 95, "threshold": 50, "cap": 100}])
        self.db.commit()
        self.fresh()
        self.assertEqual([(r["target"], r["kind"]) for r in perf_kpis.for_people(self.db, [EMP])[EMP]], [(95, "scorecard")])
        self.assertIn("scorecard", self.refused(lambda: self.give(U(LEAD), kpi="training", target=70, people=[EMP]), 409))

    def test_a_kpi_somebody_enters(self):
        out = self.give(U(LEAD), name="Reviews Answered", unit="%", target=95, people=[EMP])
        key = out["kpi"]
        row = api.person_kpis(EMP, U(LEAD), self.db)["kpis"][0]
        self.assertEqual((row["name"], row["status"], row["canEnter"]), ("Reviews Answered", "unmeasured", True))
        import perf_bonus
        month = self.today.strftime("%Y-%m")
        self.assertEqual([m["kpiName"] for m in perf_bonus.unrated_for(self.db, LEAD, month)], ["Reviews Answered"])
        rate = lambda who, v, why: score_api.rate_kpi(score_api.RatingIn(person=EMP, kpi=key, month=month, value=v, reason=why), U(who), self.db)  # noqa: E731
        self.refused(lambda: rate(PEER, 90, "x"))
        self.refused(lambda: rate(LEAD, 90, ""), 400)
        rate(MGR, 90, "9 of 10")
        self.fresh()
        row = api.person_kpis(EMP, U(EMP), self.db)["kpis"][0]
        self.assertEqual((row["display"], row["status"], row["canEnter"], row["canEnd"]), ("90%", "partly", False, False))
        self.assertEqual(perf_bonus.unrated_for(self.db, LEAD, month), [])
        # It is Lea's, for her people - not in HR's library, not offered to another manager.
        import perf_scorecards as sc
        self.assertNotIn(key, {k["key"] for k in sc.library(self.db, CO)})
        self.assertNotIn(key, {k["key"] for k in api.kpi_options(OUT, "", U(P2), self.db)["kpis"]})
        self.refused(lambda: api.end_kpi(row["targetId"], U(OUT), self.db), 404)
        api.end_kpi(row["targetId"], U(LEAD), self.db)
        self.fresh()
        self.assertEqual(api.person_kpis(EMP, U(EMP), self.db)["kpis"], [])

    def test_nobody_enters_ends_or_gives_their_own(self):
        """HR is HR for themself too, and Act As is no way round it."""
        self.give(U(P2), name="Judgment", unit="%", target=90, people=[HR])
        t = self.db.query(models.PerfKpiTarget).filter_by(email=HR).one()
        month = self.today.strftime("%Y-%m")
        rate = lambda u: score_api.rate_kpi(score_api.RatingIn(person=HR, kpi=t.kpi_key, month=month, value=90, reason="ok"), u, self.db)  # noqa: E731
        for who in (U(HR), U(P2, real_email=HR)):
            self.refused(lambda: rate(who))
            self.refused(lambda: api.end_kpi(t.id, who, self.db))
            self.refused(lambda: self.give(who, kpi="training", target=1, people=[HR]))
        rate(U(P2))

    def test_two_companies_with_the_same_kpi_name_read_their_own(self):
        for cid, cos, unit, good in (("k1", CO, "%", "high"), ("k2", CO2, "count", "low")):      # kept from before keys were unique everywhere
            self.db.add(models.PerfKpi(id=cid, company_id=cos, key="manual:safety", name=f"Safety {cos}", unit=unit, direction=good, active=True))
        self.db.commit()
        self.give(U(P1), kpi="manual:safety", target=90, people=[EMP])
        self.give(U(P1), kpi="manual:safety", target=200, people=[FAR])                          # a count: no 100% ceiling
        got = perf_kpis.for_people(self.db, [EMP, FAR])
        self.assertEqual([(r["name"], r["good"]) for r in got[EMP] + got[FAR]], [("Safety co-a", "high"), ("Safety co-b", "low")])
        self.assertTrue(any("Safety co-b, target 200 or less" in b.body for b in self.bells(FAR)))
        month = self.today.strftime("%Y-%m")
        self.assertEqual([m["kpiName"] for m in perf_kpis.missing_entries(self.db, [EMP, FAR], month)], ["Safety co-a", "Safety co-b"])
        import perf_scorecards as sc
        self.assertEqual(sc.create_manual_kpi(self.db, U(P1), "co-c", "Safety", "", "%", "high").key, "manual:safety-2")

    def test_nobody_leaves_a_kpi_behind_they_could_not_give(self):
        self.refused(lambda: self.give(U(LEAD), name="Mine", target=1, people=[OUT]))
        self.refused(lambda: self.give(U(LEAD), name="Mine", target=1, role_id="role-sm"))
        self.assertEqual(self.db.query(models.PerfKpi).count(), 0)

    def test_a_picked_site_is_one_the_manager_may_open(self):
        self.snap(F2, self.today, 40)
        self.db.add(models.OpsAccessRule(id="r1", subject_type="person", subject_id=LEAD, facility_ids=[F1], tenant_details=False))
        self.db.commit()
        self.refused(lambda: self.give(U(LEAD, 3), kpi="site:occupancy", target=93, people=[EMP], site=F2))
        self.fresh()
        self.refused(lambda: api.kpi_options(OUT, "", U(LEAD, 3), self.db), 404)


class PageTests(Case):
    def test_it_praises_only_what_happened(self):
        self.assertEqual(perf_wins.words("Erin", [], []), ("Hello, Erin.", "Pick one thing you want to be proud of this quarter."))
        k = lambda s: {"status": s}   # noqa: E731
        self.assertEqual(perf_wins.words("Erin", [k("missed"), k("missed")], [])[0], "Hello, Erin.")
        hello, words = perf_wins.words("Erin", [k("met"), k("met"), k("missed"), k("unmeasured")],
                                       [{"kind": "goal", "title": "a"}, {"kind": "kudos", "title": "Thanked by Pat"}], "Escondido is 91% rented.")
        self.assertEqual((hello, words), ("Good quarter so far, Erin.", "Escondido is 91% rented. You reached one goal and one person thanked you. "
                                          "2 of 3 KPIs are on target this month."))

    def test_someone_on_an_improvement_plan_reads_facts_not_praise(self):
        self.db.add(models.PerfWin(id="w1", email=EMP, text="Fixed the gate", on_day=self.today.isoformat(), created_at=perf.now_iso(), removed_at=""))
        self.db.add(models.PerfKudos(id="k1", from_email=PEER, to_email=EMP, company_id=CO, message="Thanks", created_at=perf.now_iso(), hidden_at=""))
        self.db.commit()
        self.assertEqual(api.my_home(U(EMP), self.db)["hello"], "Good quarter so far, Erin.")
        self.db.add(models.PerfPlan(id="pl", company_id=CO, employee_email=EMP, status="active"))
        self.db.commit()
        self.fresh()
        self.assertEqual(api.my_home(U(EMP), self.db)["hello"], "Hello, Erin.")
        self.db.query(models.PerfPlan).delete()
        self.db.commit()

    def test_wins_are_theirs_and_ones_they_wrote_can_go(self):
        now = perf.now_iso()
        self.db.add(models.PerfKudos(id="k1", from_email=PEER, to_email=EMP, company_id=CO, message="Covered my Saturday", created_at=now, hidden_at=""))
        self.db.add(models.PerfKudos(id="k2", from_email=PEER, to_email=EMP, company_id=CO, message="Hidden", created_at=now, hidden_at=now))
        self.db.commit()
        wid = api.add_win(api.WinIn(text="Fixed the gate"), U(EMP), self.db)["id"]
        self.fresh()
        self.assertEqual({w["title"] for w in api.my_home(U(EMP), self.db)["wins"]}, {"Thanked by Pat Test", "Fixed the gate"})
        self.refused(lambda: api.remove_win(wid.split(":")[1], U(PEER), self.db), 404)
        self.refused(lambda: api.reword_win(wid.split(":")[1], api.WinIn(text="Not mine"), U(PEER), self.db), 404)
        self.refused(lambda: api.reword_win(wid.split(":")[1], api.WinIn(text=" "), U(EMP), self.db), 400)
        api.reword_win(wid.split(":")[1], api.WinIn(text="Fixed the front gate"), U(EMP), self.db)
        self.fresh()
        self.assertIn("Fixed the front gate", {w["title"] for w in api.my_home(U(EMP), self.db)["wins"]})
        api.remove_win(wid.split(":")[1], U(EMP), self.db)
        self.fresh()
        self.assertEqual(len(api.my_home(U(EMP), self.db)["wins"]), 1)

    def test_a_reminder_waits_for_the_clock(self):
        now = datetime.now(timezone.utc)
        stamp = lambda d: d.strftime("%Y-%m-%dT%H:%M:%S")   # noqa: E731
        self.db.add(models.TimePunch(id="p1", employee_email=EMP, kind="in", at=stamp(now - timedelta(days=1, hours=8)), voided=0))
        self.db.add(models.TimePunch(id="p2", employee_email=EMP, kind="out", at=stamp(now - timedelta(days=1)), voided=0))
        self.db.commit()
        self.assertEqual(perf.may_remind(self.db, [EMP, LEAD], now), {LEAD})           # Lea does not clock in at all
        self.db.add(models.TimePunch(id="p3", employee_email=EMP, kind="in", at=stamp(now - timedelta(hours=1)), voided=0))
        self.db.commit()
        self.assertEqual(perf.may_remind(self.db, [EMP, LEAD], now), {EMP, LEAD})


class SecondReviewTests(Case):
    def setUp(self):
        super().setUp()
        t = self.today
        self.c = models.PerfReviewCycle(id="c1", company_id=CO, name="Year End", period_start=(t - timedelta(days=180)).isoformat(),
                                        period_end=t.isoformat(), self_due=(t - timedelta(days=1)).isoformat(),
                                        manager_due=(t + timedelta(days=7)).isoformat(), status="active")
        self.db.add(self.c)
        self.db.add(models.PerfReview(id="r1", cycle_id="c1", company_id=CO, employee_email=EMP, manager_email=LEAD, stage="manager_review",
                                      self_submitted_at="", manager_submitted_at="", manager_submitted_by="", self_answers={}, manager_answers={},
                                      goal_scores={}, history=[], reminded={}, second_reviews={}))
        self.db.commit()
        self.words = {"well": {"text": "Steady all year"}}

    def out(self, email):
        r = self.db.get(models.PerfReview, "r1")
        return pr.review_out(self.db, U(email), r, self.c, pr.access_or_404(self.db, U(email), r))

    def second(self, email, submit=True, rating="exceeds"):
        r = self.db.get(models.PerfReview, "r1")
        pr.save_second(self.db, U(email), r, self.c, answers=self.words, rating=rating, submit=submit)
        self.db.commit()

    def test_beside_the_manager_s_and_the_manager_s_rating_is_official(self):
        self.refused(lambda: self.second(MGR))                    # above her, but not a principal
        self.refused(lambda: self.second(EMP))
        self.second(P2, submit=False)
        self.assertEqual(self.out(LEAD)["secondReviews"], [])      # a draft is its author's
        self.assertTrue(self.out(P2)["secondReviews"][0]["mine"])
        self.second(P2)
        r = self.db.get(models.PerfReview, "r1")
        pr.save_manager(self.db, U(LEAD), r, self.c, answers=self.words, rating="meets", submit=True)
        self.db.commit()
        self.assertEqual(self.out(EMP)["secondReviews"], [])       # not before it is shared
        pr.share(self.db, U(HR), r, self.c)
        self.db.commit()
        got = self.out(EMP)
        self.assertEqual((got["ratingLabel"], [(s["name"], s["ratingLabel"]) for s in got["secondReviews"]]), ("Meets", [("Fred Test", "Exceeds")]))
        self.refused(lambda: self.second(P2), 409)
        import io
        from pypdf import PdfReader
        text = "".join(p.extract_text() for p in PdfReader(io.BytesIO(pr.build_pdf(self.db, r, self.c)[0])).pages)
        self.assertIn("Overall rating: Meets", text)
        self.assertIn("Second Review - Fred Test", text)

    def test_a_principal_may_write_it_instead_but_not_both(self):
        r = self.db.get(models.PerfReview, "r1")
        self.assertTrue(self.out(P2)["can"]["editManager"])
        pr.save_manager(self.db, U(P2), r, self.c, answers=self.words, rating="meets", submit=True)
        self.db.commit()
        self.assertEqual(self.db.get(models.PerfReview, "r1").manager_submitted_by, P2)
        self.refused(lambda: self.second(P2), 409)
        self.assertFalse(self.out(P2)["can"]["secondReview"])

    def test_their_wins_are_there_when_they_start(self):
        self.db.add(models.PerfWin(id="w1", email=EMP, text="Fixed the gate", on_day=self.today.isoformat(), created_at=perf.now_iso(), removed_at=""))
        self.db.commit()
        self.assertEqual([w["title"] for w in self.out(EMP)["wins"]], ["Fixed the gate"])


if __name__ == "__main__":
    unittest.main()
