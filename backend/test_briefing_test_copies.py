"""Daily Briefing in Test mode (settings review, 01/01/2027): a copy read by
anyone but the person it is about carries no link that acts as them - the
day's Approve / Reject and Mark Done included - while a tester's own briefing
keeps them. The combined Monday email follows the same rule.

Run with: python -m unittest test_briefing_test_copies -v
"""
import os
import tempfile
import unittest
from unittest import mock

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"

import daily_briefing            # noqa: E402
import database                  # noqa: E402
import models                    # noqa: E402
import weekly_digest             # noqa: E402

BOSS, QA = "boss@greensglobal.com", "qa@greensglobal.com"
ACTING = ("briefing-actions/page", "mail-actions/page")
DAY = "2026-12-30"               # a Wednesday


class TestCopies(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        models.Base.metadata.create_all(bind=database.engine)

    def setUp(self):
        self.db = database.SessionLocal()
        for m in (models.NexusDailyBriefingLog, models.NexusWeeklyDigestLog, models.NexusSetting, models.NexusEmployee, models.Task):
            self.db.query(m).delete()
        for e in (BOSS, QA):
            self.db.add(models.NexusEmployee(id=e, first_name=e.split("@")[0].title(), work_email=e, status="active"))
        self.db.add(models.Task(id="t1", title="Fence Repair", type="approval", approval_status="pending",
                                assignee_email=BOSS, assignee_emails=[BOSS], created_by=QA, owner_email=QA,
                                created_at="2026-12-20T00:00:00"))
        self.db.add(models.Task(id="t2", title="Renew License", due_on="2026-12-10", assignee_email=BOSS,
                                assignee_emails=[BOSS], created_by=QA, owner_email=QA, created_at="2026-12-01T00:00:00"))
        self.db.commit()
        self.sent = []
        p = mock.patch.object(daily_briefing.graph_mail, "send_mail", lambda **kw: self.sent.append(kw))
        p.start()
        self.addCleanup(p.stop)
        self.addCleanup(self.db.close)

    def _send(self, mode, testers, weekly="off"):
        daily_briefing.save_settings(self.db, {"mode": mode, "test_recipients": testers, "outlook_card": "off"}, QA)
        weekly_digest.save_settings(self.db, {"mode": weekly, "test_recipients": testers, "sendDay": 1}, QA)
        daily_briefing._send_one(self.db, self.db.get(models.NexusEmployee, BOSS), daily_briefing.get_settings(self.db), DAY)

    def _acts(self, mail):
        return any(link in mail["html"] for link in ACTING)

    def test_someone_elses_copy_has_the_row_and_no_acting_link(self):
        self._send("test", [QA])
        [mail] = self.sent
        self.assertEqual(mail["to"], [QA])
        self.assertIn("Fence Repair", mail["html"])
        self.assertFalse(self._acts(mail))

    def test_the_combined_monday_email_too(self):
        self._send("test", [QA], weekly="test")
        [mail] = self.sent
        self.assertIn("Weekly Briefing", mail["subject"])
        self.assertIn("Renew License", mail["html"])
        self.assertFalse(self._acts(mail))
        # Stripping the links must not make a task show twice.
        self.assertEqual(mail["html"].count(">Approve: Fence Repair<"), 1)

    def test_a_testers_own_briefing_keeps_its_links(self):
        self._send("test", [BOSS])
        [mail] = self.sent
        self.assertTrue(self._acts(mail))

    def test_two_testers_get_their_own_copy_each(self):
        self._send("test", [QA, BOSS])
        got = {tuple(m["to"]): self._acts(m) for m in self.sent}
        self.assertEqual(got, {(BOSS,): True, (QA,): False})

    def test_live_is_unchanged(self):
        self._send("live", [QA])
        [mail] = self.sent
        self.assertEqual(mail["to"], [BOSS])
        self.assertTrue(self._acts(mail))


if __name__ == "__main__":
    unittest.main()
