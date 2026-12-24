"""Merge notices in the team chat (merge_chat.py).

Pins: on with no server setting; one post per merged PR even when GitHub
redelivers; it goes to the IT team's channel as the person who merged, else
as another developer, and a failure keeps its reason.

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
    def test_a_merged_pr_queues_one_notice(self):
        self._hook(_pr())
        rows = self._rows()
        self.assertEqual(len(rows), 1)
        r = rows[0]
        self.assertEqual(r.ticket_id, "github-pr:dev:42")
        self.assertIn("Greens Nexus: Merged to DEV", r.html)
        self.assertIn("Ship &lt;it&gt;", r.html)              # escaped
        self.assertIn("https://github.com/x/y/pull/42", r.html)
        self.assertIn("Merged by Visesh Lodha from feature/ship-it", r.html)
        self.assertIn("Tasks Home: the Updates line is bold See the pin", r.html)
        self.assertNotIn("Generated with", r.html)
        self.assertIn("no Teams session", r.send_error)       # inline attempt ran, kept its reason
        self.assertEqual(r.sent, 0)

    def test_a_redelivered_webhook_posts_once(self):
        self._hook(_pr())
        self._hook(_pr())
        self.assertEqual(len(self._rows()), 1)

    def test_an_unmerged_pr_posts_nothing(self):
        self._hook(_pr(merged=False))
        self.assertEqual(self._rows(), [])

    def test_production_posts_merges_into_either_branch_and_dev_posts_none(self):
        # Dev may not post to Teams (dev_guard.py answers as if it had).
        for site, expected in (("greens-nexus-api-dev", []),
                               ("greens-nexus-api", ["github-pr:dev:42", "github-pr:main:43"])):
            with mock.patch.dict(os.environ, {"WEBSITE_SITE_NAME": site}), \
                 mock.patch("github_notify.notify_global_admins") as bell:
                self.assertEqual(self._hook(_pr()).status_code, 200)
                self.assertEqual(self._hook(_pr(43, "main")).status_code, 200)
            self.assertEqual(sorted(r.ticket_id for r in self._rows()), expected)
            self.assertEqual(bell.call_count, 1)              # the bell stays with its own branch

    def test_production_wording(self):
        html = merge_chat.chat_html(_pr(branch="main")["pull_request"], "main")
        self.assertIn("Greens Nexus: Merged to PRODUCTION", html)
        self.assertIn("nexus.greensglobal.com", html)

    # ── Other projects (Neil, 12/23/2026) ─────────────────────────────────
    def _storage(self, number=42, branch="dev", merged=True):
        p = _pr(number, branch, merged)
        p["repository"] = {"full_name": "Greens-Global/Greens-Storage"}
        return p

    def test_the_storage_website_posts_its_own_notice_and_nothing_else(self):
        with mock.patch.dict(os.environ, {"WEBSITE_SITE_NAME": "greens-nexus-api"}), \
             mock.patch("github_notify.notify_global_admins") as bell, \
             mock.patch("routers.dev_notes.mark_fixed_for_pr") as pins:
            self._hook(_pr(42, "dev"))                       # Nexus PR #42
            self._hook(self._storage(42, "dev"))             # the website's PR #42 is another PR
            self._hook(self._storage(43, "main"))
            self._hook(self._storage(43, "main"))            # redelivered
            self._hook(self._storage(44, "dev", merged=False))
        rows = {r.ticket_id: r.html for r in self._rows()}
        self.assertEqual(sorted(rows), ["github-pr:dev:42", "github-pr:greens-storage:dev:42",
                                        "github-pr:greens-storage:main:43"])
        self.assertIn("Greens Storage Website: Merged to DEV", rows["github-pr:greens-storage:dev:42"])
        self.assertIn("dev.greens-storage.pages.dev", rows["github-pr:greens-storage:dev:42"])
        self.assertIn("Greens Storage Website: Merged to PRODUCTION", rows["github-pr:greens-storage:main:43"])
        self.assertIn("Greens Nexus: Merged to DEV", rows["github-pr:dev:42"])
        self.assertEqual(bell.call_count, 0)                 # production's bell is for main only
        pins.assert_not_called()
        self.assertEqual(github_webhook._schedule_draft.await_count, 0)   # no What's New draft for the website

    def test_an_unknown_repository_and_the_dev_api_post_nothing(self):
        other = _pr()
        other["repository"] = {"full_name": "Greens-Global/greens-accounting"}
        self._hook(other)
        with mock.patch.dict(os.environ, {"WEBSITE_SITE_NAME": "greens-nexus-api-dev"}):
            self._hook(self._storage())
        self.assertEqual(self._rows(), [])

    # ── Delivery ───────────────────────────────────────────────────────────
    def _deliver(self, tokens, channel="channel|team-1|19:abc@thread.tacv2"):
        db = database.SessionLocal()
        self.addCleanup(db.close)
        row = db.query(models.TicketTeamsMessage).filter(models.TicketTeamsMessage.kind == merge_chat.KIND).first()
        with mock.patch("bff_session.graph_token_for_email", side_effect=lambda _db, e, _s: tokens.get(e)), \
             mock.patch.object(merge_chat, "find_channel", return_value=channel) as find, \
             mock.patch("teams_post.send_channel_message") as send:
            ok = merge_chat.deliver(db, row)
        return db, row, ok, find, send

    def test_posts_to_the_channel_as_the_person_who_merged(self):
        self._hook(_pr())
        me = "visesh.lodha@greensglobal.com"
        db, row, ok, find, send = self._deliver({me: "tok-v", "neil@greensglobal.com": "tok-n"})
        self.assertTrue(ok)
        find.assert_called_once_with("tok-v", "IT", "-Announcements")
        self.assertEqual(send.call_args[0][:3], ("tok-v", "team-1", "19:abc@thread.tacv2"))
        self.assertEqual((row.sent, row.agent_email, row.send_error), (1, me, ""))
        self.assertEqual(merge_chat._cached_chat_id(db), "channel|team-1|19:abc@thread.tacv2")

    def test_another_developer_posts_when_the_merger_is_signed_out(self):
        self._hook(_pr())
        _db, row, ok, _find, send = self._deliver({"neil@greensglobal.com": "tok-n"})
        self.assertTrue(ok)
        self.assertEqual(send.call_args[0][0], "tok-n")
        self.assertIn("Merged by Visesh Lodha", send.call_args[0][3])

    def test_nobody_in_the_channel_keeps_the_reason(self):
        self._hook(_pr())
        _db, row, ok, _find, send = self._deliver({"neil@greensglobal.com": "tok-n"}, channel="")
        self.assertFalse(ok)
        send.assert_not_called()
        self.assertEqual(row.sent, 0)
        self.assertIn("no Teams session", row.send_error)

    def test_summary_takes_the_first_paragraph_only(self):
        self.assertEqual(merge_chat.summary("Fixes the clock.\nAnd the bell.\n\nMore later."),
                         "Fixes the clock. And the bell.")
        self.assertEqual(merge_chat.summary(""), "")
        self.assertTrue(merge_chat.summary("x" * 900).endswith("..."))


if __name__ == "__main__":
    unittest.main()
