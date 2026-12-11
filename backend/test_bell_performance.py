"""
Performance's asks to managers are settled once done (Neil, 12/10/2026,
bell_settle.py / bell_reconcile.py, bell_checks/performance.py): Goals to
Approve, Bonus Review Open and Rate Your Team's Manual KPIs. Each is a
notify_rollup bell, closed in place through resolve_rollup at the module's
own step and by the half-hourly check: actioned, off the bar, into the
recipient's Closed list - never deleted, never because a day went by.

Throwaway sqlite.  python -m pytest test_bell_performance.py -q
"""
import os
import tempfile
import unittest
import uuid
from datetime import date
from unittest import mock

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

import atexit  # noqa: E402

import auth  # noqa: E402
import database  # noqa: E402
import models  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)

import bell_reconcile  # noqa: E402
import perf_bonus as pb  # noqa: E402
import perf_scorecards as sc  # noqa: E402
import perf_scores as ps  # noqa: E402
from routers import performance as api  # noqa: E402

N = models.NexusNotification
CO = "co-bell-perf"
BOSS, MGR, EMP, PEER, HR = ("boss.bp@greensglobal.com", "mgr.bp@greensglobal.com", "emp.bp@greensglobal.com",
                            "peer.bp@greensglobal.com", "hr.bp@greensglobal.com")
ROLE = "r-bp-analyst"
TODAY = date(2026, 11, 5)


def U(email, level=1):
    return {"email": email, "role": "employee", "level": level}


@atexit.register
def _drop():
    database.engine.dispose()
    try:
        os.remove(_tmp.name)
    except OSError:
        pass


class Base(unittest.TestCase):
    def setUp(self):
        auth._role_cache.clear()
        self.db = database.SessionLocal()
        self.addCleanup(self.db.close)
        for m in (N, models.PerfGoal, models.PerfGoalCheckin, models.PerfKpi, models.PerfScorecard,
                  models.PerfScorecardKpi, models.PerfKpiRating, models.PerfBonusPlan, models.PerfBonusRun,
                  models.PerfBonusLine, models.PerfBonusPlanLog, models.PerfReview, models.TimecardBonus,
                  models.PayrollRate, models.NexusEmployee, models.HrEntity, models.NexusGroup,
                  models.NexusGroupMember, models.NexusSetting):
            self.db.query(m).delete()
        self.db.add(models.HrEntity(id=CO, name="Bell Perf Co", hr_contact_email=HR))
        for email, first, mgr in ((BOSS, "Bea", ""), (HR, "Hana", BOSS), (MGR, "Max", BOSS), (EMP, "Erin", MGR),
                                  (PEER, "Pat", MGR)):
            self.db.add(models.NexusEmployee(id=f"id-{first}", work_email=email, first_name=first, last_name="T",
                                             company=CO, department="Ops", manager_email=mgr, status="active"))
        self.db.commit()

    def bells(self, to, prefix, live=None):
        self.db.expire_all()
        rows = [n for n in self.db.query(N).filter(N.recipient == to).all() if (n.ref_id or "").startswith(prefix)]
        return [n for n in rows if live is None or (not n.actioned) == live]

    def bell(self, to, title, ref):
        n = N(id=str(uuid.uuid4()), type="custom_alert", recipient=to, title=title, body="", ref_id=ref, item_name="",
              requested_by="", action="", actioned=False, read_by="", company="",
              created_at="2026-12-10T10:00:00+00:00", priority=0)
        self.db.add(n)
        self.db.commit()
        return n.id

    def is_open(self, nid):
        self.db.expire_all()
        n = self.db.get(N, nid)
        self.assertIsNotNone(n, "a settled notice is never deleted")
        return not n.actioned

    def reconcile(self):
        return bell_reconcile.reconcile(self.db)


# ── Goals to Approve ─────────────────────────────────────────────────────────

class GoalTests(Base):
    def goal(self, user, **kw):
        return api.create_goal(api.GoalIn(**{"title": "Ship it", "level": "personal", **kw}), user, self.db)

    def test_approving_the_last_goal_settles_it_in_place(self):
        a = self.goal(U(EMP), title="Forklift certified")
        b = self.goal(U(PEER), title="Learn Intacct")
        (n,) = self.bells(MGR, "perf-goal-proposed:", live=True)
        self.assertEqual(n.title, "Goals to Approve")
        api.approve_goal(a["id"], U(MGR), self.db)
        self.assertEqual(len(self.bells(MGR, "perf-goal-proposed:", live=True)), 1)     # Pat's still waits
        api.approve_goal(b["id"], U(MGR), self.db)
        (n,) = self.bells(MGR, "perf-goal-proposed:")
        self.assertTrue(n.actioned)
        self.assertEqual((n.priority, n.closed_by, n.title), (0, MGR, "No Goals Waiting"))
        # The owner's own news, rung in the same save, is not settled.
        self.assertEqual(len(self.bells(EMP, "perf-goal-approved:", live=True)), 1)

    def test_archiving_settles_it_and_a_new_proposal_is_a_new_ask(self):
        g = self.goal(U(EMP))
        api.archive_goal(g["id"], False, U(EMP), self.db)
        self.assertEqual(self.bells(MGR, "perf-goal-proposed:", live=True), [])
        self.goal(U(EMP), title="Another")
        self.assertEqual(len(self.bells(MGR, "perf-goal-proposed:", live=True)), 1)
        self.assertEqual(len(self.bells(MGR, "perf-goal-proposed:")), 2)

    def test_hr_approving_settles_the_managers_bell(self):
        g = self.goal(U(EMP))
        api.approve_goal(g["id"], U(HR, level=4), self.db)
        self.assertEqual(self.bells(MGR, "perf-goal-proposed:", live=True), [])

    def test_the_check_reads_what_still_waits(self):
        g = self.goal(U(EMP))
        nid = self.bells(MGR, "perf-goal-proposed:")[0].id
        old = self.bell(MGR, "Goals to Approve", "perf-goal-proposed:2026-01-02")    # an older day, same ask
        self.reconcile()
        self.assertTrue(self.is_open(nid) and self.is_open(old))
        self.db.query(models.PerfGoal).filter_by(id=g["id"]).update({"approved_at": "2026-12-10T00:00:00Z"})
        self.db.commit()
        self.reconcile()
        self.assertFalse(self.is_open(nid) or self.is_open(old))

    def test_a_goal_waiting_on_someone_else_is_not_theirs(self):
        self.goal(U(EMP))
        stray = self.bell(BOSS, "Goals to Approve", "perf-goal-proposed:2026-12-10")   # Erin is not Bea's report
        self.reconcile()
        self.assertFalse(self.is_open(stray))
        self.assertEqual(len(self.bells(MGR, "perf-goal-proposed:", live=True)), 1)


# ── Bonus Review Open, Rate Your Team's Manual KPIs ──────────────────────────

class BonusBase(Base):
    def setUp(self):
        super().setUp()
        self.db.add(models.NexusGroup(id=ROLE, name="Analyst", company_id=CO, department="Ops", is_job_role=1,
                                      allowed_modules=""))
        for em in (EMP, PEER):
            self.db.add(models.NexusGroupMember(group_id=ROLE, email=em))
        self.db.add(models.PayrollRate(employee_email=EMP, pay_type="fixed", monthly_salary=5000, currency="USD"))
        self.db.add(models.PayrollRate(employee_email=PEER, pay_type="hourly", hourly_rate=20, currency="USD"))
        self.db.commit()
        self.judgment = sc.create_manual_kpi(self.db, U(HR), CO, "Judgment", "", "rating", "high")
        self.db.flush()
        sc.save(self.db, U(HR), CO, ROLE, [{"kpi": "tasks_on_time", "weight": 70, "target": 90, "threshold": 60, "cap": 100},
                                           {"kpi": self.judgment.key, "weight": 30, "target": 4, "threshold": 2, "cap": 5}],
                "", "", date(2026, 10, 1))
        pb.save_plan(self.db, U(HR), CO, ROLE, {"targetPct": 10, "period": "monthly", "thresholdScore": 60,
                                                "payoutAtThreshold": 50, "maxPayout": 100, "adjustMax": 20})
        self.db.commit()

    def run_(self):
        score = {"period": {}, "metrics": [{"key": "tasks_on_time", "value": 80, "available": True}]}
        with mock.patch.object(ps.perf_metrics, "scorecard", side_effect=lambda db, em, s, e, t=None: score):
            run = pb.start_run(self.db, U(HR), CO, "2026-10", TODAY)
        self.db.commit()
        return run

    def line(self, run, email):
        return next(ln for ln in pb.lines_of(self.db, run) if ln.email == email)


class BonusReviewTests(BonusBase):
    def test_looks_right_settles_it_in_place(self):
        run = self.run_()
        self.assertEqual(len(self.bells(MGR, "perf-bonus-review:", live=True)), 1)
        pb.mark_reviewed(self.db, U(MGR), run, [EMP])
        self.db.commit()
        self.assertEqual(len(self.bells(MGR, "perf-bonus-review:", live=True)), 1)     # Pat still to look at
        pb.mark_reviewed(self.db, U(MGR), run)
        self.db.commit()
        (n,) = self.bells(MGR, "perf-bonus-review:")
        self.assertTrue(n.actioned)
        self.assertEqual((n.closed_by, n.title), (MGR, "Bonus Review Done"))

    def test_adjusting_every_line_is_the_review(self):
        run = self.run_()
        pb.adjust(self.db, U(MGR), self.line(run, EMP), 5, "Carried the close.")
        self.db.commit()
        self.assertEqual(len(self.bells(MGR, "perf-bonus-review:", live=True)), 1)
        pb.adjust(self.db, U(HR, level=4), self.line(run, PEER), 0, "On a plan this period.", excluded=True)
        self.db.commit()
        self.assertEqual(self.bells(MGR, "perf-bonus-review:", live=True), [])        # nothing of theirs left

    def test_approve_or_cancel_settles_every_manager(self):
        run = self.run_()
        pb.approve(self.db, U(HR, level=4), run)
        self.db.commit()
        (n,) = self.bells(MGR, "perf-bonus-review:")
        self.assertEqual((n.actioned, n.title), (True, "Bonus Run Approved"))
        run2 = models.PerfBonusRun(id="run-2", company_id=CO, period="2026-09", status="review",
                                   period_start="2026-09-01", period_end="2026-09-30", created_by=HR, created_at="x")
        self.db.add(run2)
        self.db.add(models.PerfBonusLine(id="ln-2", run_id="run-2", email=EMP, manager_email=MGR, excluded=0))
        self.db.commit()
        nid = self.bell(MGR, "Bonus Review Open", "perf-bonus-review:run-2")
        pb.cancel(self.db, run2)
        self.db.commit()
        self.assertFalse(self.is_open(nid))

    def test_the_check_reads_the_run(self):
        run = self.run_()
        nid = self.bells(MGR, "perf-bonus-review:")[0].id
        gone = self.bell(MGR, "Bonus Review Open", "perf-bonus-review:no-such-run")
        self.reconcile()
        self.assertTrue(self.is_open(nid))
        self.assertTrue(self.is_open(gone))                       # a run we cannot read: left
        self.db.query(models.PerfBonusLine).filter_by(run_id=run.id).update({"reviewed_at": "2026-11-06T00:00:00Z"})
        self.db.commit()
        self.reconcile()
        self.assertFalse(self.is_open(nid))


class RatingTests(BonusBase):
    def test_rating_the_last_kpi_settles_the_reminder(self):
        self.assertEqual(pb.rating_reminders(self.db, date(2026, 10, 28)), 1)
        self.db.commit()
        self.assertEqual(len(self.bells(MGR, "perf-ratings-due:2026-10", live=True)), 1)
        ps.rate(self.db, U(MGR), EMP, self.judgment.key, "2026-10", 4, "Fine month.", date(2026, 10, 28))
        self.db.commit()
        self.assertEqual(len(self.bells(MGR, "perf-ratings-due:2026-10", live=True)), 1)  # Pat still unrated
        ps.rate(self.db, U(MGR), PEER, self.judgment.key, "2026-10", 4, "Fine month.", date(2026, 10, 28))
        self.db.commit()
        (n,) = self.bells(MGR, "perf-ratings-due:2026-10")
        self.assertEqual((n.actioned, n.closed_by, n.title), (True, MGR, "Manual KPIs Rated"))

    def test_a_rating_missing_again_is_a_new_ask(self):
        pb.rating_reminders(self.db, date(2026, 10, 28))
        for em in (EMP, PEER):
            ps.rate(self.db, U(MGR), em, self.judgment.key, "2026-10", 4, "Fine month.", date(2026, 10, 28))
        self.db.commit()
        self.db.query(models.PerfKpiRating).filter_by(email=PEER).delete()             # a rating taken back
        self.db.commit()
        self.assertEqual(pb.rating_reminders(self.db, date(2026, 10, 29)), 1)
        self.db.commit()
        self.assertEqual(len(self.bells(MGR, "perf-ratings-due:2026-10", live=True)), 1)
        self.assertEqual(len(self.bells(MGR, "perf-ratings-due:2026-10")), 2)

    def test_the_check_reads_the_ratings_not_the_calendar(self):
        pb.rating_reminders(self.db, date(2026, 10, 28))
        self.db.commit()
        nid = self.bells(MGR, "perf-ratings-due:2026-10")[0].id
        odd = self.bell(MGR, "Rate Your Team's Manual KPIs", "perf-ratings-due:someday")
        self.reconcile()                                          # the month is long over: still owed
        self.assertTrue(self.is_open(nid) and self.is_open(odd))
        for em in (EMP, PEER):
            self.db.add(models.PerfKpiRating(id=str(uuid.uuid4()), email=em, kpi_key=self.judgment.key,
                                             period="2026-10", company_id=CO, value=4, reason="x", rated_by=MGR,
                                             rated_at="2026-10-30T00:00:00Z"))
        self.db.commit()
        self.reconcile()
        self.assertFalse(self.is_open(nid))
        self.assertTrue(self.is_open(odd))


if __name__ == "__main__":
    unittest.main()
