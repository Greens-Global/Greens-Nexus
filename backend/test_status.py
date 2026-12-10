"""Nexus Status (Neil, 12/10/2026, routers/status.py): who may post, the
updates and their rev, Me Too and its ONE Fixed bell, planned windows worked
out when read, the 90 days from the incidents, the Down alert to the grant
holders, and the headlines-only copy for Cloudflare. ONE FILE PER PROCESS."""
import os
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from unittest import mock

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")
os.environ.setdefault("NEXUS_RATE_LIMIT", "off")

from fastapi.testclient import TestClient  # noqa: E402

import auth  # noqa: E402
import cache  # noqa: E402
import database  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402
from routers import status  # noqa: E402

ADM = "st.admin@example.com"
EDITOR = "st.editor@example.com"
FULL = "st.full@example.com"
EMP = "st.employee@example.com"
EMP2 = "st.employee2@example.com"


def _iso(d):
    return d.astimezone(timezone.utc).isoformat(timespec="seconds")


class StatusCase(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        assert os.path.abspath(database.engine.url.database or "") == os.path.abspath(_tmp_db.name)
        models.Base.metadata.create_all(bind=database.engine)
        cls.client = TestClient(main.app)
        db = database.SessionLocal()
        try:
            for e, role, first in ((ADM, "administrator", "Ada"), (EDITOR, "employee", "Ed"), (FULL, "employee", "Fay"),
                                   (EMP, "employee", "Eve"), (EMP2, "employee", "Emil")):
                db.add(models.NexusRole(email=e, role=role, display_name=f"{first} Test"))
                db.add(models.NexusEmployee(id=f"e-{e}", first_name=first, last_name="Test", work_email=e, status="active",
                                            deleted_at="", department="IT", job_title="Analyst"))
            db.add(models.NexusGroup(id="g-ed", name="Status Editors", allowed_modules="status:editor,tickets:editor"))
            db.add(models.NexusGroup(id="g-full", name="Status Full", allowed_modules="status:full"))
            db.add(models.NexusGroupMember(group_id="g-ed", email=EDITOR))
            db.add(models.NexusGroupMember(group_id="g-full", email=FULL))
            db.commit()
        finally:
            db.close()
        cache.module_grants.invalidate()
        auth.invalidate_role_cache()

    @classmethod
    def tearDownClass(cls):
        database.engine.dispose()
        os.remove(_tmp_db.name)

    def setUp(self):
        self._prev = os.environ.get("NEXUS_DEV_EMAIL")
        db = database.SessionLocal()
        try:
            db.query(models.StatusMeToo).delete()
            db.query(models.StatusIncident).delete()
            db.query(models.NexusNotification).filter(
                models.NexusNotification.type.in_(["status_fixed", "status_notice"])).delete(synchronize_session=False)
            db.query(models.TicketTeamsMessage).filter(models.TicketTeamsMessage.kind == "status").delete()
            db.commit()
        finally:
            db.close()
        # No Down alert leaves the test unless a test asks for it.
        self._alert = mock.patch.object(status, "_later")
        self.alert = self._alert.start()

    def tearDown(self):
        self._alert.stop()
        if self._prev is None:
            os.environ.pop("NEXUS_DEV_EMAIL", None)
        else:
            os.environ["NEXUS_DEV_EMAIL"] = self._prev

    def _as(self, email):
        os.environ["NEXUS_DEV_EMAIL"] = email

    def _post(self, **kw):
        body = {"title": "Accounting Reports Are Slow", "impact": "slow", "modules": ["accounting"],
                "body": "Reports take over a minute.", **kw}
        return self.client.post("/status", json=body)

    # ── who may ────────────────────────────────────────────────────────────
    def test_only_the_grant_or_an_administrator_posts(self):
        self._as(EMP)
        self.assertEqual(self._post().status_code, 403)
        r = self.client.get("/status")
        self.assertEqual(r.status_code, 200)
        self.assertFalse(r.json()["canPost"])
        self._as(EDITOR)
        r = self._post()
        self.assertEqual(r.status_code, 200, r.text)
        self.assertTrue(r.json()["canPost"])
        self.assertFalse(r.json()["canRemove"])
        iid = r.json()["open"][0]["id"]
        self.assertEqual(self.client.delete(f"/status/{iid}").status_code, 403)
        self._as(ADM)
        self.assertEqual(self._post(title="Tickets Down").status_code, 200)
        self._as(FULL)
        self.assertEqual(self.client.delete(f"/status/{iid}").status_code, 200)
        self._as(EMP)
        self.assertEqual([d["title"] for d in self.client.get("/status").json()["open"]], ["Tickets Down"])

    def test_validation(self):
        self._as(EDITOR)
        self.assertEqual(self._post(title="  ").status_code, 422)
        self.assertEqual(self._post(impact="huge").status_code, 422)
        self.assertEqual(self._post(modules=["Not A Module!"]).status_code, 422)
        self.assertEqual(self._post(stage="resolved").status_code, 422)
        self.assertEqual(self._post(kind="planned").status_code, 422)          # a window needs times
        now = datetime.now(timezone.utc)
        self.assertEqual(self._post(kind="planned", startsAt=_iso(now + timedelta(hours=2)),
                                    endsAt=_iso(now + timedelta(hours=1))).status_code, 422)
        r = self._post(modules=["accounting", "*", "tickets"])
        self.assertEqual(r.json()["open"][0]["modules"], ["*"])                 # all of Nexus wins

    # ── updates and rev ────────────────────────────────────────────────────
    def test_updates_carry_a_rev_and_resolve_closes(self):
        self._as(EDITOR)
        d = self._post().json()["open"][0]
        r = self.client.post(f"/status/{d['id']}/updates", json={"rev": d["rev"], "stage": "identified",
                                                                 "body": "Intacct is slow.", "nextUpdateAt": _iso(datetime.now(timezone.utc) + timedelta(minutes=30))})
        self.assertEqual(r.status_code, 200, r.text)
        d2 = r.json()["open"][0]
        self.assertEqual(d2["stage"], "identified")
        self.assertEqual(len(d2["updates"]), 2)
        self.assertTrue(d2["nextUpdateAt"])
        # The old rev is a conflict, never an overwrite.
        stale = self.client.post(f"/status/{d['id']}/updates", json={"rev": d["rev"], "stage": "monitoring", "body": "x"})
        self.assertEqual(stale.status_code, 409)
        self.assertEqual(self.client.patch(f"/status/{d['id']}", json={"rev": d["rev"], "title": "x"}).status_code, 409)
        r = self.client.post(f"/status/{d['id']}/updates", json={"rev": d2["rev"], "stage": "resolved", "body": "Fixed."})
        out = r.json()
        self.assertEqual(out["open"], [])
        self.assertEqual(out["recent"][0]["stage"], "resolved")
        self.assertEqual(out["recent"][0]["nextUpdateAt"], "")
        again = self.client.post(f"/status/{d['id']}/updates", json={"rev": out["recent"][0]["rev"], "stage": "monitoring", "body": "y"})
        self.assertEqual(again.status_code, 409)

    # ── Me Too ─────────────────────────────────────────────────────────────
    def test_me_too_then_one_fixed_bell_each(self):
        self._as(EDITOR)
        d = self._post().json()["open"][0]
        for who in (EMP, EMP2, EMP):
            self._as(who)
            r = self.client.post(f"/status/{d['id']}/me-too")
            self.assertEqual(r.status_code, 200)
            self.assertTrue(r.json()["mine"])
        self.assertEqual(r.json()["meToo"], 2)                               # pressed twice = counted once
        self._as(EMP2)
        self.assertEqual(self.client.delete(f"/status/{d['id']}/me-too").json()["meToo"], 1)
        self.assertTrue(self.client.get("/status").json()["open"][0]["meToo"] == 1)
        self._as(EDITOR)
        self.client.post(f"/status/{d['id']}/updates", json={"rev": d["rev"], "stage": "resolved",
                                                             "body": "Reports load again.\nIntacct fixed it."})
        db = database.SessionLocal()
        try:
            bells = db.query(models.NexusNotification).filter(models.NexusNotification.type == "status_fixed").all()
            self.assertEqual([b.recipient for b in bells], [EMP])
            self.assertEqual(bells[0].title, "Fixed: Accounting Reports Are Slow")
            self.assertEqual(bells[0].body, "Reports load again.")
            self.assertIn('"sub": "status"', bells[0].action)
        finally:
            db.close()
        self._as(EMP2)
        self.assertEqual(self.client.post(f"/status/{d['id']}/me-too").status_code, 409)   # not open now

    # ── planned windows ────────────────────────────────────────────────────
    def test_planned_window_phase_is_worked_out_when_read(self):
        self._as(EDITOR)
        now = datetime.now(timezone.utc)
        self._post(kind="planned", title="New Version", modules=["*"],
                   startsAt=_iso(now + timedelta(hours=1)), endsAt=_iso(now + timedelta(hours=2)))
        self._post(kind="planned", title="Now", startsAt=_iso(now - timedelta(minutes=5)),
                   endsAt=_iso(now + timedelta(minutes=15)))
        self._post(kind="planned", title="Earlier", startsAt=_iso(now - timedelta(days=2)),
                   endsAt=_iso(now - timedelta(days=2) + timedelta(minutes=20)))
        s = self.client.get("/status").json()
        self.assertEqual([(d["title"], d["phase"], d["impact"]) for d in s["planned"]],
                         [("Now", "in_progress", "maintenance"), ("New Version", "upcoming", "maintenance")])
        self.assertEqual([d["title"] for d in s["recent"]], ["Earlier"])
        self.assertEqual(s["open"], [])
        # No Me Too on a planned window.
        self._as(EMP)
        self.assertEqual(self.client.post(f"/status/{s['planned'][0]['id']}/me-too").status_code, 409)

    # ── the 90 days ────────────────────────────────────────────────────────
    def test_history_marks_the_worst_of_each_day_and_counts_down_minutes(self):
        now = datetime.now(timezone.utc)
        db = database.SessionLocal()
        try:
            def add(iid, impact, start, end, mods, kind="incident"):
                db.add(models.StatusIncident(id=iid, kind=kind, title=iid, impact=impact, modules=mods,
                                             stage="resolved", updates=[], starts_at=_iso(start),
                                             ends_at=_iso(end) if kind == "planned" else "",
                                             resolved_at=_iso(end) if kind == "incident" else "", rev=1, created_at=_iso(start)))
            add("a", "down", now - timedelta(days=3, minutes=90), now - timedelta(days=3, minutes=30), ["tickets"])
            add("b", "slow", now - timedelta(days=3, minutes=200), now - timedelta(days=3, minutes=180), ["tickets"])
            add("c", "info", now - timedelta(days=5), now - timedelta(days=4), ["tickets"])
            add("d", "maintenance", now - timedelta(days=10), now - timedelta(days=10) + timedelta(minutes=20), ["*"], kind="planned")
            add("old", "down", now - timedelta(days=200), now - timedelta(days=199), ["tickets"])
            db.commit()
        finally:
            db.close()
        self._as(EMP)
        h = self.client.get("/status").json()["history"]
        t = h["tickets"]
        self.assertEqual(t["downMinutes"], 60)
        self.assertIn("down", t["days"].values())
        self.assertNotIn("info", t["days"].values())
        self.assertEqual(h["*"]["downMinutes"], 0)                            # maintenance is never downtime
        self.assertEqual(set(h["*"]["days"].values()), {"maintenance"})

    # ── the Down alert ─────────────────────────────────────────────────────
    def test_down_alert_goes_once_to_the_grant_holders(self):
        self.assertEqual(status.grant_holders(database.SessionLocal()), [EDITOR, FULL])
        self._as(ADM)
        self._post(impact="slow")
        self.alert.assert_not_called()                                        # Slow is not paged
        r = self._post(title="Tickets Are Down", impact="down", modules=["tickets"])
        self.alert.assert_called_once()
        iid = [d for d in r.json()["open"] if d["impact"] == "down"][0]["id"]
        sent = []
        db = database.SessionLocal()
        try:
            row = db.get(models.StatusIncident, iid)
            with mock.patch("graph_mail.send_mail", side_effect=lambda **kw: sent.append(kw)), \
                 mock.patch("bff_session.graph_token_for_email", return_value="tok"), \
                 mock.patch("routers.tickets._deliver_teams_dm"):
                out = status.alert_down(db, row, ADM)
                again = status.alert_down(db, row, ADM)
            self.assertEqual(out, {"teams": 2, "email": 2})
            self.assertEqual(again, {"teams": 0, "email": 0})
            self.assertEqual(sorted(k["to"][0] for k in sent), [EDITOR, FULL])
            self.assertEqual(sent[0]["subject"], "Down: Tickets Are Down")
            dms = db.query(models.TicketTeamsMessage).filter(models.TicketTeamsMessage.kind == "status").all()
            self.assertEqual(sorted(m.requester_email for m in dms), [EDITOR, FULL])
            self.assertTrue(all(m.agent_email == ADM for m in dms))
        finally:
            db.close()

    def test_down_alert_still_emails_without_a_teams_session(self):
        self._as(EDITOR)
        r = self._post(title="Sign-In Is Down", impact="down", modules=["*"])
        iid = r.json()["open"][0]["id"]
        sent = []
        db = database.SessionLocal()
        try:
            with mock.patch("graph_mail.send_mail", side_effect=lambda **kw: sent.append(kw)), \
                 mock.patch("bff_session.graph_token_for_email", return_value=""):
                out = status.alert_down(db, db.get(models.StatusIncident, iid), EDITOR)
            self.assertEqual(out, {"teams": 0, "email": 1})                   # never the poster themself
            self.assertEqual(sent[0]["to"], [FULL])
        finally:
            db.close()

    # ── the outside copy ───────────────────────────────────────────────────
    def test_mirror_payload_is_headlines_only(self):
        self._as(EDITOR)
        d = self._post().json()["open"][0]
        self._as(EMP)
        self.client.post(f"/status/{d['id']}/me-too")
        db = database.SessionLocal()
        try:
            p = status.mirror_payload(db)
        finally:
            db.close()
        self.assertEqual(p["open"][0]["title"], "Accounting Reports Are Slow")
        self.assertEqual(p["open"][0]["lastUpdate"], "Reports take over a minute.")
        flat = repr(p)
        self.assertNotIn("@", flat)                                           # no person, ever
        self.assertNotIn("meToo", flat)
        with mock.patch.dict(os.environ, {"NEXUS_STATUS_MIRROR_URL": "", "NEXUS_STATUS_MIRROR_SECRET": ""}):
            self.assertFalse(status.mirror_configured())

    def test_outside_guest_is_refused(self):
        dep = status._inside
        with self.assertRaises(Exception) as ctx:
            dep(user={"email": "guest@outside.com", "external": True, "level": 1})
        self.assertEqual(getattr(ctx.exception, "status_code", None), 403)

    # ── places, systems and jobs (Neil, 12/10/2026) ─────────────────────────
    @classmethod
    def _places_and_jobs(cls):
        """A site with two members (one by allowed sites, one by its shift
        group), a guest who works there, someone elsewhere, and a job run by
        EMP2 with EMP on the crew."""
        db = database.SessionLocal()
        try:
            if db.get(models.HrWorkSite, "site-a") is not None:
                return
            db.add(models.HrWorkSite(id="site-a", name="Austin North"))
            db.add(models.HrWorkSite(id="site-b", name="Dallas East"))
            for em, sites, kind in ((SITE_MEMBER, '["site-a"]', ""), (GROUP_MEMBER, "", ""),
                                    (GUEST, '["site-a"]', "guest"), (ELSEWHERE, '["site-b"]', "")):
                db.add(models.NexusRole(email=em, role="employee", display_name=em.split("@")[0]))
                db.add(models.NexusEmployee(id=f"e-{em}", first_name="P", last_name="Q", work_email=em, status="active",
                                            deleted_at="", department="Ops", work_site_ids=sites, identity_type=kind))
            db.add(models.ShiftGroup(id="sg-a", name="Austin Crew", work_site_id="site-a"))
            db.add(models.ShiftGroupMember(id="sgm-1", group_id="sg-a", employee_email=GROUP_MEMBER))
            db.add(models.ConstructionProject(id="job-1", name="Smith Remodel", manager_emails=[EMP2],
                                              worker_emails=[EMP], executive_emails=[], deleted_at=""))
            db.commit()
        finally:
            db.close()

    def _bells(self, kind="status_notice"):
        db = database.SessionLocal()
        try:
            return {n.recipient: n for n in db.query(models.NexusNotification)
                    .filter(models.NexusNotification.type == kind).all()}
        finally:
            db.close()

    def test_a_place_post_tells_the_people_who_work_there(self):
        self._places_and_jobs()
        self._as(EMP)
        self.assertEqual(self._post(scope="place", siteIds=["site-a"]).status_code, 403)   # the Status grant posts
        self._as(EDITOR)
        self.assertEqual(self._post(scope="place", siteIds=[]).status_code, 422)
        self.assertEqual(self._post(scope="place", siteIds=["nowhere"]).status_code, 422)
        self.assertEqual(self._post(scope="place", siteIds=["site-a"], systems=["teleport"]).status_code, 422)
        self.assertEqual(self._post(scope="place", siteIds=["site-a"], alsoTell=[GUEST]).status_code, 422)
        n = self.client.post("/status/audience", json={"scope": "place", "siteIds": ["site-a"], "alsoTell": [ELSEWHERE]})
        self.assertEqual(n.json(), {"count": 3})
        r = self._post(title="Internet Is Out", scope="place", siteIds=["site-a"], systems=["internet", "phones"],
                       notify="bell", modules=["accounting"], body="The provider is on the way.")
        self.assertEqual(r.status_code, 200, r.text)
        d = r.json()["open"][0]
        self.assertEqual((d["scope"], d["siteIds"], d["systems"], d["modules"]), ("place", ["site-a"], ["internet", "phones"], []))
        self.assertEqual(r.json()["places"], {"site-a": "Austin North"})
        bells = self._bells()
        self.assertEqual(sorted(bells), [GROUP_MEMBER, SITE_MEMBER])          # never the guest, never elsewhere
        self.assertEqual(bells[SITE_MEMBER].title, "Known Issue: Internet Is Out")
        self.assertIn("At Austin North - Internet, Phones.", bells[SITE_MEMBER].body)
        self._as(SITE_MEMBER)
        mine = self.client.get("/status").json()["open"][0]
        self.assertTrue(mine["forMe"])
        self.assertFalse(mine["canEdit"])
        self._as(ELSEWHERE)
        self.assertFalse(self.client.get("/status").json()["open"][0]["forMe"])
        self.client.post(f"/status/{d['id']}/me-too")
        # An update rewrites the same bells; adding a person tells only them.
        self._as(EDITOR)
        r = self.client.post(f"/status/{d['id']}/updates", json={"rev": d["rev"], "stage": "identified", "body": "A cut line."})
        d = r.json()["open"][0]
        self.assertEqual(len(self._bells()), 2)
        self.assertIn("A cut line.", self._bells()[SITE_MEMBER].body)
        r = self.client.patch(f"/status/{d['id']}", json={"rev": d["rev"], "alsoTell": [ELSEWHERE]})
        d = r.json()["open"][0]
        self.assertEqual(sorted(self._bells()), sorted([ELSEWHERE, GROUP_MEMBER, SITE_MEMBER]))
        # Resolved: ONE Fixed bell each, the Me Too person included once.
        self.client.post(f"/status/{d['id']}/updates", json={"rev": d["rev"], "stage": "resolved", "body": "Back up."})
        fixed = self._bells("status_fixed")
        self.assertEqual(sorted(fixed), sorted([ELSEWHERE, GROUP_MEMBER, SITE_MEMBER]))
        self.assertEqual(fixed[SITE_MEMBER].title, "Fixed: Internet Is Out")
        # Not Nexus's: no module marks, no copy outside Nexus.
        db = database.SessionLocal()
        try:
            self.assertEqual(status.mirror_payload(db)["open"], [])
            self.assertEqual(status.snapshot(db)["history"], {})
        finally:
            db.close()

    def test_teams_and_email_go_to_the_people_told(self):
        self._places_and_jobs()
        self._as(EDITOR)
        r = self._post(title="Gate Is Stuck Open", scope="place", siteIds=["site-a"], systems=["gate"], notify="email")
        self.alert.assert_called_once()
        args = self.alert.call_args.args
        self.assertEqual(sorted(args[2]), [GROUP_MEMBER, SITE_MEMBER])
        iid = r.json()["open"][0]["id"]
        sent = []
        db = database.SessionLocal()
        try:
            row = db.get(models.StatusIncident, iid)
            with mock.patch("graph_mail.send_mail", side_effect=lambda **kw: sent.append(kw)):
                out = status.tell_affected(db, row, EDITOR, args[2], "posted")
            self.assertEqual(out, {"teams": 0, "email": 2})
            self.assertEqual(sent[0]["subject"], "Known Issue: Gate Is Stuck Open")
            self.assertIn("Austin North", sent[0]["html"])
            self.assertEqual(status.alert_down(db, row, EDITOR), {"teams": 0, "email": 0})   # a place post never pages IT
        finally:
            db.close()
        # Bell and Teams with no live sign-in: no messages, one bell to the poster.
        db = database.SessionLocal()
        try:
            row = db.get(models.StatusIncident, iid)
            row.notify = "teams"
            db.commit()
            with mock.patch("bff_session.graph_token_for_email", return_value=""):
                self.assertEqual(status.tell_affected(db, row, EDITOR, [SITE_MEMBER], "fixed"), {"teams": 0, "email": 0})
        finally:
            db.close()
        self.assertIn(EDITOR, self._bells())

    def test_a_job_post_is_the_jobs_managers_and_only_its_people_see_it(self):
        self._places_and_jobs()
        self._as(EDITOR)                                                        # the Status grant does not open a job
        self.assertEqual(self._post(scope="job", jobId="job-1").status_code, 404)
        self._as(EMP)                                                           # crew reads the job, does not run it
        self.assertEqual(self._post(scope="job", jobId="job-1").status_code, 403)
        self._as(EMP2)
        self.assertEqual(self.client.get("/status/places").json()["jobs"], [{"id": "job-1", "name": "Smith Remodel"}])
        self.assertEqual(self.client.get("/status/places").json()["sites"], [])  # sites are the Status grant's
        r = self._post(title="Power Is Off on Site", scope="job", jobId="job-1", systems=["power"], notify="bell",
                       impact="down")
        self.assertEqual(r.status_code, 200, r.text)
        self.alert.assert_not_called()                                          # a job's Down never pages IT
        d = r.json()["open"][0]
        self.assertTrue(d["canEdit"] and d["canRemove"])
        self.assertEqual(r.json()["jobs"], {"job-1": "Smith Remodel"})
        self.assertEqual(sorted(self._bells()), [EMP])
        self.assertIn("On Smith Remodel - Power.", self._bells()[EMP].body)
        self._as(EDITOR)
        self.assertEqual(self.client.get("/status").json()["open"], [])          # behind the job's wall
        self.assertEqual(self.client.post(f"/status/{d['id']}/me-too").status_code, 404)
        self.assertEqual(self.client.post(f"/status/{d['id']}/updates",
                                          json={"rev": d["rev"], "stage": "identified", "body": "x"}).status_code, 404)
        self._as(EMP)
        seen = self.client.get("/status").json()["open"][0]
        self.assertTrue(seen["forMe"])
        self.assertFalse(seen["canEdit"])
        self._as(EMP2)
        self.assertEqual(self.client.delete(f"/status/{d['id']}").status_code, 200)


SITE_MEMBER = "st.site@example.com"
GROUP_MEMBER = "st.crew@example.com"
GUEST = "st.guest@outside.com"
ELSEWHERE = "st.elsewhere@example.com"


if __name__ == "__main__":
    unittest.main()
