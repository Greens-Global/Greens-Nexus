"""
Email links and sign-in (12/09/2026, Neil: "Yes" - a decision needs a
Microsoft sign-in click).

  - A Daily Briefing Approve / Reject LINK decides nothing: it opens Nexus on
    Dashboard > Approvals behind the normal sign-in; GET /briefing-actions/open
    answers only the person the link was sent to (anyone else: a 403 naming
    them) and still decides nothing - Approvals' own buttons do.
  - The Outlook card (Microsoft signs each click) still decides in place.
  - A task email's plain link acts 7 days from the email (a link sent before
    the change too), on the recipient's OWN task only, shows no task words,
    and stops when the person's links are revoked. The card keeps 30 days.

Uses a throwaway sqlite file and NEXUS_SKIP_AUTH (the card endpoints then
take the clicker from the signed token instead of Outlook's JWT). No network.

Run with: python -m unittest test_mail_link_sign_in -v
"""
import base64
import hashlib
import hmac
import json
import os
import tempfile
import time
import unittest
from unittest import mock

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ["NEXUS_SKIP_AUTH"] = "true"
os.environ["NEXUS_DEV_EMAIL"] = "sagar@greensglobal.com"

from fastapi import FastAPI                              # noqa: E402
from fastapi.testclient import TestClient               # noqa: E402

import auth                                              # noqa: E402
import briefing_mail_actions as bma                      # noqa: E402
import database                                          # noqa: E402
import models                                            # noqa: E402
import task_mail_actions as tma                          # noqa: E402
from routers import briefing_actions, mail_actions      # noqa: E402
from routers.task_util import gen_id, now_iso            # noqa: E402

ME = "sagar@greensglobal.com"
OTHER = "neil@greensglobal.com"
DAY = 24 * 3600


def _legacy_task_token(task_id: str, recipient: str, sent_days_ago: float) -> str:
    """A token as task_mail_actions signed it before 12/09/2026: no `i`, a
    30-day `e`."""
    payload = json.dumps({"t": task_id, "r": recipient,
                          "e": int(time.time() - sent_days_ago * DAY + 30 * DAY)},
                         separators=(",", ":")).encode()
    sig = hmac.new(tma._SIGNER._keys[0], tma._CONTEXT + payload, hashlib.sha256).digest()[:16]
    b64 = lambda b: base64.urlsafe_b64encode(b).decode().rstrip("=")   # noqa: E731
    return f"{b64(payload)}.{b64(sig)}"


class _Case(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        models.Base.metadata.create_all(bind=database.engine)

    def setUp(self):
        self.db = database.SessionLocal()
        for m in (models.Task, models.TaskActivity, models.TaskComment, models.TimeOffRequest,
                  models.NexusEmployee, models.NexusSetting):
            self.db.query(m).delete()
        self.db.add(models.NexusEmployee(id=gen_id(), first_name="Sagar", last_name="Kumar", work_email=ME))
        self.db.commit()
        self.app = FastAPI()
        self.app.include_router(briefing_actions.router)
        self.app.include_router(mail_actions.router)
        self.client = TestClient(self.app)
        self.signed_in = {"email": ME, "role": "manager", "level": 3}
        self.app.dependency_overrides[auth.get_current_user] = lambda: dict(self.signed_in)

    def tearDown(self):
        self.db.rollback()
        self.db.close()

    def _task(self, **kw):
        now = now_iso()
        who = kw.pop("who", ME)
        t = models.Task(id=gen_id(), title=kw.pop("title", "Secret Gate Code 4471"),
                        status=kw.pop("status", "not_started"), assignee_email=who, assignee_emails=[who],
                        owner_email=who, created_at=now, modified_at=now, created_by=who, **kw)
        self.db.add(t)
        self.db.commit()
        return t

    def _reload(self, tid):
        self.db.expire_all()
        return self.db.query(models.Task).filter(models.Task.id == tid).first()


class ApprovalLinkTests(_Case):
    def _approval(self):
        return self._task(title="Budget", type="approval", approval_status="pending", who=OTHER)

    def test_the_link_opens_approvals_and_never_decides(self):
        t = self._approval()
        tok = bma.sign_token("task_approval", t.id, "approve", ME)
        r = self.client.get("/briefing-actions/page", params={"token": tok}, follow_redirects=False)
        self.assertEqual(r.status_code, 302)
        self.assertIn("/dashboard/approvals?mailLink=", r.headers["location"])
        self.assertEqual(self._reload(t.id).approval_status, "pending")

    def test_an_old_confirm_page_post_never_decides(self):
        t = self._approval()
        tok = bma.sign_token("task_approval", t.id, "approve", ME)
        r = self.client.post("/briefing-actions/page", data={"token": tok}, follow_redirects=False)
        self.assertEqual(r.status_code, 303)
        self.assertIn("/dashboard/approvals?mailLink=", r.headers["location"])
        self.assertEqual(self._reload(t.id).approval_status, "pending")

    def test_open_needs_a_sign_in(self):
        route = next(r for r in self.app.routes if getattr(r, "path", "") == "/briefing-actions/open")
        calls = [d.call for d in route.dependant.dependencies]
        self.assertIn(auth.get_current_user, calls)

    def test_someone_else_signed_in_gets_a_403_that_names_the_recipient(self):
        t = self._approval()
        tok = bma.sign_token("task_approval", t.id, "approve", ME)
        self.signed_in = {"email": OTHER, "role": "owner", "level": 5}
        r = self.client.get("/briefing-actions/open", params={"token": tok})
        self.assertEqual(r.status_code, 403)
        self.assertEqual(r.json()["detail"], "This link was sent to Sagar Kumar. Sign in as them to act on it.")
        self.assertEqual(self._reload(t.id).approval_status, "pending")

    def test_acting_as_the_recipient_is_not_the_recipient(self):
        t = self._approval()
        tok = bma.sign_token("task_approval", t.id, "approve", ME)
        self.signed_in = {"email": ME, "role": "manager", "level": 3, "real_email": OTHER}
        self.assertEqual(self.client.get("/briefing-actions/open", params={"token": tok}).status_code, 403)

    def test_the_recipient_lands_on_the_request_and_nothing_is_decided(self):
        t = self._approval()
        tok = bma.sign_token("task_approval", t.id, "reject", ME)
        r = self.client.get("/briefing-actions/open", params={"token": tok})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["keys"], [f"task_approval:{t.id}"])
        self.assertEqual(r.json()["group"], "work")
        self.assertEqual(r.json()["decided"], "")
        self.assertEqual(self._reload(t.id).approval_status, "pending")

    def test_an_expired_or_mixed_up_link_is_refused_without_a_401(self):
        task_tok = tma.sign_token("t1", ME)
        for tok in (task_tok, bma.refresh_token(ME), "garbage"):
            r = self.client.get("/briefing-actions/open", params={"token": tok})
            self.assertEqual(r.status_code, 410)
            page = self.client.get("/briefing-actions/page", params={"token": tok}, follow_redirects=False)
            self.assertEqual(page.status_code, 200)
            self.assertIn("expired", page.text)

    def test_the_outlook_card_still_decides_in_place(self):
        t = self._approval()
        tok = bma.sign_token("task_approval", t.id, "approve", ME)
        with mock.patch("auth._role_for", return_value=("manager", 3)):
            r = self.client.post("/briefing-actions/card", params={"kind": "decision", "token": tok,
                                                                   "d": "2026-12-09", "s": "2026-12-08T00:00:00"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self._reload(t.id).approval_status, "approved")


class TaskLinkTests(_Case):
    def test_own_task_complete_works_within_seven_days(self):
        t = self._task()
        tok = tma.sign_token(t.id, ME, now=time.time() - 6 * DAY)
        r = self.client.post("/mail-actions/page", data={"token": tok, "action": "complete"})
        self.assertIn("Marked complete", r.text)
        self.assertTrue(self._reload(t.id).completed)

    def test_own_task_complete_fails_after_seven_days(self):
        t = self._task()
        tok = tma.sign_token(t.id, ME, now=time.time() - 8 * DAY)
        r = self.client.post("/mail-actions/page", data={"token": tok, "action": "complete"})
        self.assertIn("Link Expired", r.text)
        self.assertFalse(self._reload(t.id).completed)
        self.assertIn("Link Expired", self.client.get("/mail-actions/page",
                                                      params={"token": tok, "do": "complete"}).text)

    def test_a_link_sent_before_the_change_gets_seven_days_too(self):
        t = self._task()
        fresh, stale = _legacy_task_token(t.id, ME, 3), _legacy_task_token(t.id, ME, 10)
        self.assertIsNotNone(tma.verify_link(fresh))
        self.assertIsNone(tma.verify_link(stale))
        r = self.client.post("/mail-actions/page", data={"token": stale, "action": "complete"})
        self.assertIn("Link Expired", r.text)
        self.assertFalse(self._reload(t.id).completed)

    def test_the_outlook_card_keeps_its_thirty_days(self):
        t = self._task()
        tok = tma.sign_token(t.id, ME, now=time.time() - 20 * DAY)
        r = self.client.post(f"/mail-actions/card?token={tok}&action=complete")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertTrue(self._reload(t.id).completed)

    def test_the_page_shows_no_task_words_without_a_sign_in(self):
        t = self._task()
        self.db.add(models.TaskComment(id=gen_id(), task_id=t.id, author_email=OTHER,
                                       body="<p>The alarm code is 9921</p>", created_at=now_iso()))
        self.db.commit()
        tok = tma.sign_token(t.id, ME)
        for do in ("comment", "reply", "complete", "status", "react", "extend", "toggle", "mute"):
            page = self.client.get("/mail-actions/page", params={"token": tok, "do": do}).text
            self.assertNotIn("Secret Gate Code", page, do)
            self.assertNotIn("alarm code", page, do)
            self.assertIn("Sign In to See This Task", page, do)
        done = self.client.post("/mail-actions/page", data={"token": tok, "action": "complete"}).text
        self.assertNotIn("Secret Gate Code", done)

    def test_someone_elses_task_opens_in_nexus_and_is_never_changed(self):
        t = self._task(who=OTHER)
        self.db.query(models.Task).filter(models.Task.id == t.id).update({"follower_emails": [ME]})
        self.db.commit()
        tok = tma.sign_token(t.id, ME)
        r = self.client.get("/mail-actions/page", params={"token": tok, "do": "complete"}, follow_redirects=False)
        self.assertEqual(r.status_code, 302)
        self.assertIn(f"/tasks/mine?task={t.id}", r.headers["location"])
        r = self.client.post("/mail-actions/page", data={"token": tok, "action": "complete"})
        self.assertIn("Sign In to Continue", r.text)
        self.assertFalse(self._reload(t.id).completed)
        # Muting is the person's own preference, so it still works.
        r = self.client.post("/mail-actions/page", data={"token": tok, "action": "mute"})
        self.assertIn("Emails muted", r.text)

    def test_revoked_links_stop_and_new_ones_work(self):
        t = self._task()
        old = tma.sign_token(t.id, ME, now=time.time() - DAY)
        r = self.client.post("/mail-actions/revoke")
        self.assertEqual(r.status_code, 200, r.text)
        r = self.client.post("/mail-actions/page", data={"token": old, "action": "complete"})
        self.assertIn("Link Expired", r.text)
        self.assertFalse(self._reload(t.id).completed)
        new = tma.sign_token(t.id, ME, now=time.time() + 2)
        r = self.client.post("/mail-actions/page", data={"token": new, "action": "complete"})
        self.assertIn("Marked complete", r.text)

    def test_only_an_administrator_revokes_someone_elses_links_and_never_under_act_as(self):
        r = self.client.post("/mail-actions/revoke", params={"email": OTHER})
        self.assertEqual(r.status_code, 403)
        self.signed_in = {"email": ME, "role": "administrator", "level": 4}
        self.assertEqual(self.client.post("/mail-actions/revoke", params={"email": OTHER}).status_code, 200)
        self.assertTrue(tma.links_revoked(self.db, OTHER, int(time.time()) - 5))
        self.signed_in = {"email": OTHER, "role": "employee", "level": 1, "real_email": ME}
        self.assertEqual(self.client.post("/mail-actions/revoke").status_code, 403)


if __name__ == "__main__":
    unittest.main()
