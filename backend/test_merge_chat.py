"""Merge notices in the team chat (merge_chat.py).

Pins: off until both settings are set; one post per merged PR even when
GitHub redelivers; a Build Mode Merge To Dev is not announced twice; the
post goes out as the first poster who can, and a failure keeps its reason.

Run with: python -m unittest test_merge_chat -v
"""
import hashlib
import hmac
import json
import os
import tempfile
import unittest
from unittest import mock

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"
os.environ["GITHUB_WEBHOOK_SECRET"] = "s3cret"

import database
import models
import merge_chat
from fastapi import FastAPI
from fastapi.testclient import TestClient
from routers import github_webhook


def _assert_isolated():
    actual = database.engine.url.database or ""
    if os.path.normcase(os.path.abspath(actual)) != os.path.normcase(os.path.abspath(_tmp.name)):
        raise RuntimeError(f"{__name__} deletes rows and is pointed at {actual!r}. "
                           f"Run it on its own: python -m unittest {__name__}")


_assert_isolated()

_app = FastAPI()
_app.include_router(github_webhook.router)

BODY = """## Summary

- Tasks Home: the **Updates** line is bold
- See [the pin](https://x/y)

## Test plan
- [x] vitest

🤖 Generated with [Claude Code](https://claude.com/claude-code)
"""


def _pr(number=42, branch="dev", merged=True, body=BODY):
    return {"action": "closed", "pull_request": {
        "number": number, "title": "Ship <it>", "merged": merged, "body": body,
        "base": {"ref": branch}, "head": {"ref": "feature/ship-it"},
        "user": {"login": "author"}, "merged_by": {"login": "Vlow2k"},
        "html_url": f"https://github.com/x/y/pull/{number}"}}


ON = {"NEXUS_MERGE_CHAT_TOPIC": "Nexus Dev Team", "NEXUS_MERGE_CHAT_POSTERS": "a@x.com, b@x.com"}


class MergeChatTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        models.Base.metadata.create_all(bind=database.engine)
        cls.client = TestClient(_app)

    @classmethod
    def tearDownClass(cls):
        database.engine.dispose()
        os.remove(_tmp.name)

    def setUp(self):
        db = database.SessionLocal()
        db.query(models.TicketTeamsMessage).delete()
        db.query(models.NexusSetting).filter(models.NexusSetting.key == merge_chat.CHAT_ID_KEY).delete()
        db.commit()
        db.close()
        # Never reach Graph from a test: the inline attempt finds no session.
        p = mock.patch("bff_session.graph_token_for_email", return_value=None)
        p.start()
        self.addCleanup(p.stop)
        # changelog drafting is not under test here
        p2 = mock.patch.object(github_webhook, "_schedule_draft", mock.AsyncMock(return_value="ok"))
        p2.start()
        self.addCleanup(p2.stop)

    def _hook(self, payload):
        raw = json.dumps(payload).encode()
        sig = "sha256=" + hmac.new(b"s3cret", raw, hashlib.sha256).hexdigest()
        return self.client.post("/webhooks/github", content=raw, headers={
            "X-Hub-Signature-256": sig, "X-GitHub-Event": "pull_request", "Content-Type": "application/json"})

    def _rows(self):
        db = database.SessionLocal()
        try:
            return db.query(models.TicketTeamsMessage).filter(
                models.TicketTeamsMessage.kind == merge_chat.KIND).all()
        finally:
            db.close()

    # ── When it posts ──────────────────────────────────────────────────────
    def test_off_until_both_settings_are_set(self):
        with mock.patch.dict(os.environ, {"NEXUS_MERGE_CHAT_TOPIC": "Nexus Dev Team",
                                          "NEXUS_MERGE_CHAT_POSTERS": ""}):
            self.assertEqual(self._hook(_pr()).status_code, 200)
        self.assertEqual(self._rows(), [])

    def test_a_merged_pr_queues_one_notice(self):
        with mock.patch.dict(os.environ, ON):
            self._hook(_pr())
        rows = self._rows()
        self.assertEqual(len(rows), 1)
        r = rows[0]
        self.assertEqual(r.ticket_id, "github-pr:dev:42")
        self.assertIn("Merged to Dev", r.html)
        self.assertIn("Ship &lt;it&gt;", r.html)              # escaped
        self.assertIn("https://github.com/x/y/pull/42", r.html)
        self.assertIn("Merged by Vlow2k from feature/ship-it", r.html)
        self.assertIn("Tasks Home: the Updates line is bold See the pin", r.html)
        self.assertNotIn("Generated with", r.html)
        self.assertIn("no Teams session", r.send_error)       # inline attempt ran, kept its reason
        self.assertEqual(r.sent, 0)

    def test_a_redelivered_webhook_posts_once(self):
        with mock.patch.dict(os.environ, ON):
            self._hook(_pr())
            self._hook(_pr())
        self.assertEqual(len(self._rows()), 1)

    def test_an_unmerged_pr_posts_nothing(self):
        with mock.patch.dict(os.environ, ON):
            self._hook(_pr(merged=False))
        self.assertEqual(self._rows(), [])

    def test_build_mode_merge_is_not_announced_twice(self):
        db = database.SessionLocal()
        db.add(models.TicketTeamsMessage(
            id="bm1", ticket_id="sess", agent_email="a@x.com", requester_email="a@x.com", kind="build_mode",
            html="<p><strong>Merging To Dev</strong> · <a href='https://github.com/x/y/pull/42'>PR #42</a></p>"))
        db.commit()
        db.close()
        with mock.patch.dict(os.environ, ON):
            self._hook(_pr(42))
            self._hook(_pr(420))          # a different PR whose number starts the same still posts
        self.assertEqual([r.ticket_id for r in self._rows()], ["github-pr:dev:420"])

    def test_production_wording(self):
        html = merge_chat.chat_html(_pr(branch="main")["pull_request"], "main")
        self.assertIn("Merged to Production", html)
        self.assertIn("nexus.greensglobal.com", html)

    # ── Delivery ───────────────────────────────────────────────────────────
    def test_delivers_as_the_first_poster_who_can_and_remembers_the_chat(self):
        with mock.patch.dict(os.environ, ON):
            self._hook(_pr())
            db = database.SessionLocal()
            row = db.query(models.TicketTeamsMessage).filter(models.TicketTeamsMessage.kind == merge_chat.KIND).first()
            tokens = {"a@x.com": None, "b@x.com": "tok-b"}
            with mock.patch("bff_session.graph_token_for_email", side_effect=lambda _db, e: tokens[e]), \
                 mock.patch("feature_requests.find_chat", return_value="chat-1") as find, \
                 mock.patch("teams_post.send_chat_message") as send:
                self.assertTrue(merge_chat.deliver(db, row))
            find.assert_called_once_with("tok-b", "Nexus Dev Team")
            send.assert_called_once()
            self.assertEqual(send.call_args[0][1], "chat-1")
            self.assertEqual((row.sent, row.agent_email, row.send_error), (1, "b@x.com", ""))
            self.assertEqual(merge_chat._cached_chat_id(db), "chat-1")
            db.close()

    def test_nobody_in_the_chat_keeps_the_reason(self):
        with mock.patch.dict(os.environ, ON):
            self._hook(_pr())
            db = database.SessionLocal()
            row = db.query(models.TicketTeamsMessage).filter(models.TicketTeamsMessage.kind == merge_chat.KIND).first()
            with mock.patch("bff_session.graph_token_for_email", return_value="tok"), \
                 mock.patch("feature_requests.find_chat", return_value=""), \
                 mock.patch("teams_post.send_chat_message") as send:
                self.assertFalse(merge_chat.deliver(db, row))
            send.assert_not_called()
            self.assertEqual(row.sent, 0)
            self.assertIn("not in a chat named Nexus Dev Team", row.send_error)
            db.close()

    def test_summary_takes_the_first_paragraph_only(self):
        self.assertEqual(merge_chat.summary("Fixes the clock.\nAnd the bell.\n\nMore later."),
                         "Fixes the clock. And the bell.")
        self.assertEqual(merge_chat.summary(""), "")
        self.assertTrue(merge_chat.summary("x" * 900).endswith("..."))


if __name__ == "__main__":
    unittest.main()
