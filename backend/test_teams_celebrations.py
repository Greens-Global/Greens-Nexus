"""Birthdays and work anniversaries in Teams (teams_celebrations.py).

Run with: python -m unittest test_teams_celebrations -v
"""
import os
import tempfile
import unittest
from datetime import datetime, timezone
from unittest import mock

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"

import database
import models
import teams_celebrations as tc
import teams_post

if os.path.normcase(os.path.abspath(database.engine.url.database or "")) != os.path.normcase(os.path.abspath(_tmp.name)):
    raise RuntimeError(f"{__name__} deletes rows. Run it on its own: python -m unittest {__name__}")

NINE = datetime(2027, 5, 7, 16, 5, tzinfo=timezone.utc)      # 9:05 AM Pacific, a Friday
E, M = models.NexusEmployee, models.TicketTeamsMessage


class Celebrations(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        models.Base.metadata.create_all(bind=database.engine)

    @classmethod
    def tearDownClass(cls):
        database.engine.dispose()
        os.remove(_tmp.name)

    def setUp(self):
        self.db = database.SessionLocal()
        self.addCleanup(self.db.close)
        for t in (E, M, models.TimeBod, models.TimeOffRequest, models.NexusPersonPref):
            self.db.query(t).delete()
        self.db.commit()
        self.can_post = {tc.SENDER, "boss@x.com"}            # who has a Teams session
        self.refuse = set()                                  # whom Teams turns away
        self.posts = []

        def send(tok, team, channel, html, mentions=None, hosted=None):
            if tok in self.refuse:
                raise RuntimeError("Graph 403: not a member")
            self.posts.append((tok, team, channel, html, mentions))
            return {}
        for p in (mock.patch("perf_kudos_teams.token_for", side_effect=lambda db, e, s: e if e in self.can_post else ""),
                  mock.patch("perf_kudos_teams.id_for_email", return_value="aad-1"),
                  mock.patch.object(teams_post, "send_channel_message", side_effect=send)):
            p.start()
            self.addCleanup(p.stop)

    def person(self, email="pat@x.com", dob="1990-05-07", start="2020-03-02", channel="chan", **kw):
        e = E(id=email.split("@")[0], work_email=email, first_name="Pat", last_name="Lee", status="active",
              identity_type=kw.pop("identity_type", "internal"), personal={"dob": dob}, start_date=start,
              manager_email="boss@x.com", time_zone=kw.pop("tz", "America/Los_Angeles"), **kw)
        self.db.add(e)
        if channel:
            self.bod(email, channel)
        self.db.commit()
        return e

    def bod(self, email, channel, name="Ops", team="Operations"):
        self.db.add(models.TimeBod(id=f"{email}-{channel}", employee_email=email, team_id="team", channel_id=channel,
                                   team_name=team, channel_name=name, target_type="channel",
                                   created_at=datetime.now(timezone.utc).isoformat()))

    def run_at(self, now=NINE):
        with mock.patch.object(tc, "datetime", mock.Mock(wraps=datetime, now=lambda tz=None: now)), \
                mock.patch.object(tc, "CHANNEL_DAYS", 5000):
            return tc.run_once(now)

    def test_one_post_from_neil_in_their_channel_with_a_tag(self):
        self.person()
        self.assertEqual(self.run_at(), 1)
        self.assertEqual(self.run_at(), 0)                   # once
        (who, team, channel, html, mentions), = self.posts
        self.assertEqual((who, team, channel), (tc.SENDER, "team", "chan"))
        self.assertEqual(html, '<p>Please join us in wishing <at id="0">Pat Lee</at> a very happy birthday! '
                               'We are glad you are part of the team.</p>')
        self.assertEqual(mentions[0]["mentioned"]["user"]["id"], "aad-1")

    def test_the_manager_sends_it_when_neil_cannot(self):
        self.refuse = {tc.SENDER}
        self.person()
        self.assertEqual(self.run_at(), 1)
        self.assertEqual(self.posts[0][0], "boss@x.com")

    def test_no_answer_from_teams_waits_and_is_not_sent_by_someone_else(self):
        self.person()
        with mock.patch.object(teams_post, "send_channel_message", side_effect=TimeoutError("slow")) as send:
            self.assertEqual(self.run_at(), 0)
        self.assertEqual(send.call_count, 1)
        self.assertEqual(self.db.query(M).one().sent, 0)

    def test_nine_in_the_morning_where_they_are(self):
        self.person(tz="Asia/Kolkata")
        self.assertEqual(self.run_at(datetime(2027, 5, 7, 3, 20, tzinfo=timezone.utc)), 0)    # 8:50 AM
        self.assertEqual(self.run_at(datetime(2027, 5, 7, 3, 40, tzinfo=timezone.utc)), 1)    # 9:10 AM
        self.person("late@x.com", tz="America/Los_Angeles")
        self.assertEqual(self.run_at(datetime(2027, 5, 8, 1, 0, tzinfo=timezone.utc)), 0)     # 6 PM: not at night

    def test_a_retry_the_next_day_is_dropped(self):
        self.person()
        self.can_post = set()
        self.run_at()
        self.can_post = {tc.SENDER}
        row = self.db.query(M).one()
        self.assertFalse(tc.deliver(self.db, row, NINE.replace(day=8)))
        self.assertEqual((row.sent, self.posts), (1, []))

    def test_who_is_left_out(self):
        self.person("guest@x.com", identity_type="guest")
        self.person("nochannel@x.com", channel="")
        self.person("off@x.com")
        tc.set_wants(self.db, "off@x.com", False)
        self.person("ill@x.com")
        self.person(tc.SENDER).manager_email = ""            # nobody to send Neil's own
        self.db.add(models.TimeOffRequest(id="t", employee_email="ill@x.com", type="Bereavement", status="approved",
                                          start_date="2027-05-06", end_date="2027-05-08"))
        self.db.commit()
        self.assertEqual(self.run_at(), 0)
        self.assertEqual(self.db.query(M).count(), 0)

    def test_a_vacation_day_or_an_hour_at_the_doctor_still_gets_the_wish(self):
        self.person("away@x.com")
        self.person("doctor@x.com")
        for em, kind, t in (("away@x.com", "vacation", ""), ("doctor@x.com", "Medical Appointment", "10:00")):
            self.db.add(models.TimeOffRequest(id=em, employee_email=em, type=kind, status="approved", start_time=t,
                                              start_date="2027-05-07", end_date="2027-05-07"))
        self.db.commit()
        self.assertEqual(self.run_at(), 2)

    def test_the_channel_neil_picked_for_someone_who_posts_nothing(self):
        self.person("charmi@greensglobal.com", channel="")
        self.bod("someone@x.com", "acct", "Accounting Team", "Accounting")
        self.db.commit()
        self.assertEqual(self.run_at(), 1)
        self.assertEqual(self.posts[0][2], "acct")

    def test_anniversaries(self):
        self.person("three@x.com", dob="", start="2024-05-07")
        self.assertEqual(self.run_at(), 1)
        self.assertIn("on three years with Greens!", self.posts[0][3])
        jan = datetime(2027, 1, 1, 18, tzinfo=timezone.utc)
        self.person("placeholder@x.com", dob="", start="2019-01-01")
        self.assertEqual(self.run_at(jan), 0)

    def test_both_on_one_day_is_one_post(self):
        self.person(start="2026-05-07")
        self.assertEqual(self.run_at(), 1)
        self.assertIn("a birthday and one year with Greens!", self.posts[0][3])

    def test_the_lines_take_turns_in_a_channel(self):
        for n in range(4):
            self.person(f"p{n}@x.com")
        self.assertEqual(self.run_at(), 4)
        self.assertEqual(len({p[3] for p in self.posts}), 4)

    def test_every_line_asks_the_team_to_join_in(self):
        for line in tc.BIRTHDAY + tc.ANNIVERSARY + tc.BOTH:
            self.assertRegex(line, r"Please (join us|take a moment)")
            self.assertEqual(line.count("{name}"), 1)
        for line in tc.ANNIVERSARY + tc.BOTH:
            self.assertEqual(line.count("{years}"), 1)

    def test_dev_posts_nothing(self):
        self.person()
        with mock.patch.dict(os.environ, {"WEBSITE_SITE_NAME": "greens-nexus-api-dev"}):
            self.assertEqual(self.run_at(), 0)
        self.assertEqual(self.db.query(M).count(), 0)


if __name__ == "__main__":
    unittest.main()
