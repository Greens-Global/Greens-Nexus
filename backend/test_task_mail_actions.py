"""
Task email actions + scheduled recurrence (Sept 2026).

  - task_mail_actions: signed tokens, the fallback buttons, the Outlook card.
  - routers/mail_actions: acting on a task from an email (card + fallback page),
    through the same update/comment code the app uses.
  - spawn_scheduled_occurrences: a calendar recurrence gets its next occurrence
    ON its date, once, whether or not the current one was completed.

Uses a throwaway sqlite file and NEXUS_SKIP_AUTH (the card endpoint then takes
the clicker from the signed token instead of Outlook's JWT). No network, no
mail is sent.

Run with: python -m unittest test_task_mail_actions -v
"""
import json
import os
import tempfile
import unittest

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ["NEXUS_SKIP_AUTH"] = "true"
os.environ["NEXUS_DEV_EMAIL"] = "sagar@greensglobal.com"

from fastapi import BackgroundTasks, FastAPI, HTTPException   # noqa: E402
from fastapi.testclient import TestClient               # noqa: E402

import database                                          # noqa: E402
import models                                            # noqa: E402
import task_mail_actions as tma                          # noqa: E402
from routers import mail_actions                         # noqa: E402
from routers.task_util import gen_id, now_iso            # noqa: E402
from routers.tasks import (spawn_scheduled_occurrences, update_task,  # noqa: E402
                           TaskUpdate)

ME = "sagar@greensglobal.com"
USER = {"email": ME, "role": "manager", "level": 3}


class TokenTests(unittest.TestCase):
    def test_round_trip(self):
        tok = tma.sign_token("task-1", "Sagar@GreensGlobal.com")
        self.assertEqual(tma.verify_token(tok), {"task_id": "task-1", "recipient": ME})

    def test_tampered_and_expired_tokens_are_refused(self):
        tok = tma.sign_token("task-1", ME)
        p, s = tok.split(".")
        forged = tma._b64(json.dumps({"t": "task-2", "r": ME, "e": 9999999999}).encode())
        self.assertIsNone(tma.verify_token(f"{forged}.{s}"))
        self.assertIsNone(tma.verify_token("garbage"))
        old = tma.sign_token("task-1", ME, now=1_000_000)
        self.assertIsNone(tma.verify_token(old))


class DecorateTests(unittest.TestCase):
    CTX = {"id": "t1", "title": "Fix the gate", "status": "in_progress", "projectName": "Ops",
           "assigneeName": "Sagar", "priority": "high", "dueDateDisplay": "Sep 20, 2026",
           "taskUrl": "https://nexus/tasks/mine?task=t1"}
    OPTS = tma.BUILTIN_STATUSES
    HTML = "<div>before" + tma.ACTIONS_SLOT + "after</div>"

    def test_action_events_get_fallback_buttons(self):
        out = tma.decorate(self.HTML, event_type="overdue", t=self.CTX, recipient=ME, options=self.OPTS)
        for label in ("Add Comment", "Change Status", "Mark Complete"):
            self.assertIn(label, out)
        self.assertIn("/mail-actions/page?token=", out)
        self.assertNotIn(tma.ACTIONS_SLOT, out)

    def test_mention_offers_reply_not_add_comment(self):
        out = tma.decorate(self.HTML, event_type="mentioned", t=self.CTX, recipient=ME, options=self.OPTS)
        self.assertIn("Reply", out)
        self.assertNotIn("Add Comment", out)

    def test_completed_and_deleted_mails_get_no_actions(self):
        for ev in ("completed", "deleted"):
            out = tma.decorate(self.HTML, event_type=ev, t=self.CTX, recipient=ME, options=self.OPTS)
            self.assertEqual(out, "<div>beforeafter</div>")

    def test_card_only_with_a_registered_originator(self):
        out = tma.decorate(self.HTML, event_type="assigned", t=self.CTX, recipient=ME, options=self.OPTS)
        self.assertNotIn("adaptivecard", out)
        old = tma.AM_ORIGINATOR, tma.AM_AUDIENCE
        tma.AM_ORIGINATOR = "originator-guid"
        try:
            # Originator alone is half a registration: a card whose clicks
            # would all 503. Not emitted until the token audience is set too.
            out = tma.decorate(self.HTML, event_type="assigned", t=self.CTX, recipient=ME, options=self.OPTS)
            self.assertNotIn("adaptivecard", out)
            tma.AM_AUDIENCE = "api://auth-am-1/2"
            out = tma.decorate(self.HTML, event_type="assigned", t=self.CTX, recipient=ME, options=self.OPTS)
        finally:
            tma.AM_ORIGINATOR, tma.AM_AUDIENCE = old
        self.assertIn("application/adaptivecard+json", out)
        card = json.loads(out.split("adaptivecard+json'>", 1)[1].split("</script>", 1)[0])
        self.assertEqual(card["originator"], "originator-guid")
        titles = [a["title"] for a in card["actions"]]
        self.assertEqual(titles, ["Add Comment", "Change Status", "Mark Complete", "Open in Nexus"])
        status_card = card["actions"][1]["card"]
        self.assertEqual([c["value"] for c in status_card["body"][0]["choices"]],
                         ["not_started", "in_progress", "completed"])

    def test_mention_card_previews_the_comment_with_a_reply_box(self):
        card = tma.build_card(t=self.CTX, event_type="mentioned", token="tok", options=self.OPTS,
                              comment_body="<p>Can you check <b>this</b>?</p>", comment_author="Neil")
        texts = [b.get("text") for b in card["body"]]
        self.assertIn("Neil wrote:", texts)
        self.assertEqual(card["body"][3]["items"][0]["text"], "Can you check this?")
        self.assertEqual(card["body"][4]["id"], "reply")
        self.assertEqual(card["actions"][0]["title"], "Send Reply")
        self.assertEqual(card["actions"][0]["body"], "{{reply.value}}")

    def test_script_close_in_a_title_cannot_break_out_of_the_card(self):
        old = tma.AM_ORIGINATOR, tma.AM_AUDIENCE
        tma.AM_ORIGINATOR, tma.AM_AUDIENCE = "o", "api://auth-am-1/2"
        try:
            ctx = {**self.CTX, "title": "x</script><img src=x>"}
            out = tma.decorate(self.HTML, event_type="assigned", t=ctx, recipient=ME, options=self.OPTS)
        finally:
            tma.AM_ORIGINATOR, tma.AM_AUDIENCE = old
        self.assertEqual(out.count("</script>"), 1)


class _DBCase(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        models.Base.metadata.create_all(bind=database.engine)

    def setUp(self):
        self.db = database.SessionLocal()
        for m in (models.Task, models.TaskActivity, models.TaskComment):
            self.db.query(m).delete()
        self.db.commit()

    def tearDown(self):
        self.db.rollback()
        self.db.close()

    def _task(self, **kw):
        now = now_iso()
        t = models.Task(id=gen_id(), title=kw.pop("title", "Fix the gate"), status=kw.pop("status", "not_started"),
                        assignee_email=ME, assignee_emails=[ME], owner_email=ME,
                        created_at=now, modified_at=now, created_by=ME, **kw)
        self.db.add(t)
        self.db.commit()
        return t


class EntraTokenClaimTests(unittest.TestCase):
    """Who a click is attributed to, from a verified Entra ID token's claims.

    Microsoft retired the legacy (EAT) token on June 8 2026; action requests
    now carry an Entra token, where the user is `preferred_username` and `sub`
    is an opaque pairwise id - reading `sub` as an address (the EAT rule) would
    attribute every click to nobody.
    """
    SENDERS = {"nexus@greensglobal.com"}
    BASE = {"azp": mail_actions.AM_APP_ID, "tid": __import__("auth").TENANT_ID,
            "preferred_username": "Sagar@GreensGlobal.com",
            "sub": "AUCeKGQXBnSqpWfTYEk0li8TyNul1QSuSxcPplBAwaQ"}

    def _who(self, **over):
        return mail_actions.performer_from_claims({**self.BASE, **over}, self.SENDERS)

    def test_the_user_comes_from_preferred_username_not_sub(self):
        self.assertEqual(self._who(), "sagar@greensglobal.com")

    def test_it_falls_back_through_the_other_address_claims(self):
        for claim in ("upn", "email", "unique_name"):
            with self.subTest(claim=claim):
                c = {k: v for k, v in self.BASE.items() if k != "preferred_username"}
                c[claim] = "neil@greensglobal.com"
                self.assertEqual(mail_actions.performer_from_claims(c, self.SENDERS),
                                 "neil@greensglobal.com")

    def test_a_token_naming_no_address_is_refused(self):
        c = {k: v for k, v in self.BASE.items() if k != "preferred_username"}
        with self.assertRaises(HTTPException) as e:
            mail_actions.performer_from_claims(c, self.SENDERS)
        self.assertEqual(e.exception.status_code, 401)

    def test_only_the_actions_app_may_call(self):
        with self.assertRaises(HTTPException):
            self._who(azp="some-other-app")
        # The EAT-era spelling still passes, for a token that carries it.
        c = {k: v for k, v in self.BASE.items() if k != "azp"}
        c["appid"] = mail_actions.AM_APP_ID
        self.assertEqual(mail_actions.performer_from_claims(c, self.SENDERS), "sagar@greensglobal.com")

    def test_another_tenant_is_refused(self):
        with self.assertRaises(HTTPException):
            self._who(tid="00000000-0000-0000-0000-000000000000")

    def test_a_sender_claim_must_be_one_of_our_mailboxes(self):
        self.assertEqual(self._who(sender="Nexus@greensglobal.com"), "sagar@greensglobal.com")
        with self.assertRaises(HTTPException):
            self._who(sender="attacker@example.com")

    def test_no_sender_claim_is_fine(self):
        """Entra tokens do not carry `sender`; the signed per-task token in the
        URL is what ties the call to an email we sent."""
        self.assertEqual(self._who(), "sagar@greensglobal.com")


class EntraTokenSignatureTests(unittest.TestCase):
    """am_performer end to end: a signed token against the configured
    audience(s) and either tenant issuer spelling. A throwaway RSA key stands
    in for the tenant's signing key; no JWKS fetch."""
    APP_ID_URI = "api://auth-am-11111111-1111-1111-1111-111111111111/22222222-2222-2222-2222-222222222222"
    CLIENT_ID = "22222222-2222-2222-2222-222222222222"

    @classmethod
    def setUpClass(cls):
        from cryptography.hazmat.primitives.asymmetric import rsa
        cls.key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        cls.pub = cls.key.public_key()

    def setUp(self):
        import auth
        self._old = tma.AM_AUDIENCE, auth._get_public_key, mail_actions._sender_mailboxes
        tma.AM_AUDIENCE = f"{self.APP_ID_URI},{self.CLIENT_ID}"
        auth._get_public_key = lambda token: self.pub
        mail_actions._sender_mailboxes = lambda db: {"nexus@greensglobal.com"}

    def tearDown(self):
        import auth
        tma.AM_AUDIENCE, auth._get_public_key, mail_actions._sender_mailboxes = self._old

    def _token(self, **over):
        import time as _t
        import auth
        import jwt as pyjwt
        claims = {"aud": self.CLIENT_ID, "iss": auth.ISSUER, "tid": auth.TENANT_ID,
                  "azp": mail_actions.AM_APP_ID, "preferred_username": "Neil@GreensGlobal.com",
                  "sub": "opaque", "iat": int(_t.time()), "exp": int(_t.time()) + 300, "ver": "2.0"}
        claims.update(over)
        return "Bearer " + pyjwt.encode({k: v for k, v in claims.items() if v is not None},
                                        self.key, algorithm="RS256")

    def test_v2_token_names_the_clicker(self):
        self.assertEqual(mail_actions.am_performer(self._token(), None), "neil@greensglobal.com")

    def test_v1_token_with_the_app_id_uri_audience_is_accepted_too(self):
        import auth
        tok = self._token(aud=self.APP_ID_URI, iss=f"https://sts.windows.net/{auth.TENANT_ID}/",
                          azp=None, appid=mail_actions.AM_APP_ID,
                          preferred_username=None, upn="neil@greensglobal.com", ver="1.0")
        self.assertEqual(mail_actions.am_performer(tok, None), "neil@greensglobal.com")

    def _refused(self, authorization, status, contains):
        with self.assertRaises(HTTPException) as cm:
            mail_actions.am_performer(authorization, None)
        self.assertEqual(cm.exception.status_code, status)
        self.assertIn(contains, cm.exception.detail)

    def test_wrong_audience_issuer_or_signature_is_refused(self):
        import auth
        self._refused(self._token(aud="api://someone-else"), 401, "Invalid")
        self._refused(self._token(iss="https://login.microsoftonline.com/other-tenant/v2.0",
                                  tid="other-tenant"), 401, "another tenant")
        self._refused(self._token(exp=0), 401, "Invalid")
        from cryptography.hazmat.primitives.asymmetric import rsa
        auth._get_public_key = lambda token: rsa.generate_private_key(65537, 2048).public_key()
        self._refused(self._token(), 401, "Invalid")

    def test_missing_token_or_unconfigured_deployment(self):
        self._refused("", 401, "Missing")
        tma.AM_AUDIENCE = ""
        self._refused(self._token(), 503, "not configured")


class MailActionEndpointTests(_DBCase):
    def setUp(self):
        super().setUp()
        app = FastAPI()
        app.include_router(mail_actions.router)
        self.client = TestClient(app)

    def _reload(self, tid):
        self.db.expire_all()
        return self.db.query(models.Task).filter(models.Task.id == tid).first()

    def test_card_mark_complete_updates_the_task_and_returns_a_fresh_card(self):
        t = self._task()
        r = self.client.post(f"/mail-actions/card?token={tma.sign_token(t.id, ME)}&action=complete")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.headers["CARD-UPDATE-IN-BODY"], "true")
        self.assertEqual(r.json()["body"][0]["text"], "Marked complete by you.")
        self.assertTrue(self._reload(t.id).completed)

    def test_card_status_change_and_bad_status(self):
        t = self._task()
        tok = tma.sign_token(t.id, ME)
        r = self.client.post(f"/mail-actions/card?token={tok}&action=status", content="in_progress")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self._reload(t.id).status, "in_progress")
        r = self.client.post(f"/mail-actions/card?token={tok}&action=status", content="nonsense")
        self.assertEqual(r.status_code, 422)
        self.assertIn("Pick a status", r.headers["CARD-ACTION-STATUS"])

    def test_card_comment_keeps_quotes_and_markup_as_text(self):
        t = self._task()
        r = self.client.post(f"/mail-actions/card?token={tma.sign_token(t.id, ME)}&action=comment",
                             content='Done - see "v2"\n<b>not bold</b>')
        self.assertEqual(r.status_code, 200, r.text)
        c = self.db.query(models.TaskComment).filter(models.TaskComment.task_id == t.id).one()
        self.assertEqual(c.body, "<p>Done - see &quot;v2&quot;</p><p>&lt;b&gt;not bold&lt;/b&gt;</p>")
        self.assertEqual(c.author_email, ME)

    def test_reply_mentions_whoever_mentioned_you(self):
        t = self._task()
        self.db.add(models.TaskComment(id=gen_id(), task_id=t.id, author_email="neil@greensglobal.com",
                                       body=f'<p><a href="mailto:{ME}">@Sagar</a> check this</p>',
                                       created_at=now_iso()))
        self.db.commit()
        r = self.client.post(f"/mail-actions/card?token={tma.sign_token(t.id, ME)}&action=reply", content="On it")
        self.assertEqual(r.status_code, 200, r.text)
        mine = (self.db.query(models.TaskComment)
                .filter(models.TaskComment.task_id == t.id, models.TaskComment.author_email == ME).one())
        self.assertIn('href="mailto:neil@greensglobal.com"', mine.body)
        self.assertIn("On it", mine.body)

    def test_expired_token_is_refused(self):
        t = self._task()
        r = self.client.post(f"/mail-actions/card?token={tma.sign_token(t.id, ME, now=1)}&action=complete")
        self.assertEqual(r.status_code, 400)
        self.assertFalse(self._reload(t.id).completed)

    def test_fallback_page_get_never_changes_anything(self):
        t = self._task()
        r = self.client.get(f"/mail-actions/page?token={tma.sign_token(t.id, ME)}&do=complete")
        self.assertEqual(r.status_code, 200)
        self.assertIn("Mark this task as complete?", r.text)
        self.assertFalse(self._reload(t.id).completed)

    def test_fallback_page_post_acts(self):
        t = self._task()
        tok = tma.sign_token(t.id, ME)
        r = self.client.post("/mail-actions/page", data={"token": tok, "action": "status", "text": "in_progress"})
        self.assertEqual(r.status_code, 200)
        self.assertIn("Status changed to In Progress", r.text)
        self.assertEqual(self._reload(t.id).status, "in_progress")


class SightTests(_DBCase):
    """The link in an old email does not outlive the person's sight of the task."""
    OTHER = "ana@greensglobal.com"

    def setUp(self):
        super().setUp()
        app = FastAPI()
        app.include_router(mail_actions.router)
        self.client = TestClient(app)
        import auth
        self.db.query(models.NexusEmployee).delete()
        self.emp = models.NexusEmployee(id=gen_id(), first_name="Ana", work_email=self.OTHER, status="active")
        self.db.add(self.emp)
        self.db.commit()
        auth.invalidate_external_cache()
        self.addCleanup(auth.invalidate_external_cache)
        self.t = self._task(title="Hidden Title", access_level="restricted", follower_emails=[self.OTHER])
        self.db.add(models.TaskComment(id=gen_id(), task_id=self.t.id, author_email=ME, body="<p>SECRET</p>",
                                       created_at=now_iso(), internal=False))
        self.db.commit()
        self.tok = tma.sign_token(self.t.id, self.OTHER)

    def tearDown(self):
        self.db.query(models.NexusEmployee).delete()
        self.db.commit()
        super().tearDown()

    def _answers(self):
        out = [self.client.get(f"/mail-actions/page?token={self.tok}&do={do}") for do in ("comment", "extend", "mute")]
        out.append(self.client.post("/mail-actions/page",
                                    data={"token": self.tok, "action": "comment", "text": "hi"}))
        out.append(self.client.post(f"/mail-actions/card?token={self.tok}&action=toggle", content="open"))
        return out

    def _nothing_shown(self, words):
        for r in self._answers():
            self.assertNotEqual(r.status_code, 401)
            self.assertNotIn("Hidden Title", r.text)
            self.assertNotIn("SECRET", r.text)
            self.assertIn(words, r.text)
        self.assertEqual(self.db.query(models.TaskComment).count(), 1)

    def test_someone_on_the_task_still_gets_the_page(self):
        r = self.client.get(f"/mail-actions/page?token={self.tok}&do=comment")
        self.assertIn("Hidden Title", r.text)
        self.assertIn("SECRET", r.text)

    def test_someone_taken_off_a_private_task_is_told_only_that(self):
        self.t.follower_emails = []
        self.db.commit()
        self._nothing_shown("You can no longer open this task.")

    def test_someone_who_left_sees_nothing(self):
        import auth
        self.emp.status = "offboarded"
        self.db.commit()
        auth.invalidate_external_cache()
        self._nothing_shown("Your Nexus access ended when you left")

    def test_a_status_label_a_header_cannot_carry_still_answers(self):
        st = models.TaskCustomStatus(id="waiting_v", label="Waiting \u2013 Vendor\u2019s \u2705", project_ids=[])
        self.db.add(st)
        self.db.commit()
        self.addCleanup(lambda: (self.db.query(models.TaskCustomStatus).delete(), self.db.commit()))
        r = self.client.post(f"/mail-actions/card?token={tma.sign_token(self.t.id, ME)}&action=status",
                             content="waiting_v")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.headers["CARD-ACTION-STATUS"], "Status changed to Waiting - Vendor's")

    def test_extend_goes_by_the_persons_own_day(self):
        import item_due
        from datetime import date
        from unittest import mock
        self.t.due_on, self.t.due_agreement = "2019-12-20", "accepted"
        self.db.commit()
        # Their clock still says 01/01/2020, whatever the server's says.
        with mock.patch.object(item_due, "local_today", return_value=date(2020, 1, 1)):
            page = self.client.get(f"/mail-actions/page?token={tma.sign_token(self.t.id, ME)}&do=extend").text
            self.assertIn("min='2020-01-01'", page)
            r = self.client.post("/mail-actions/page", data={"token": tma.sign_token(self.t.id, ME),
                                                             "action": "extend", "text": "2020-01-01"})
        self.assertIn("Due date moved to 01/01/2020", r.text)


class ScheduledRecurrenceTests(_DBCase):
    WEEKLY_MON = {"freq": "weekly", "daysOfWeek": [1]}   # 2026-09-14 and 2026-09-21 are Mondays

    def _occurrences(self, title="Fix the gate"):
        return (self.db.query(models.Task).filter(models.Task.title == title)
                .order_by(models.Task.due_on).all())

    def test_next_occurrence_appears_on_its_date_even_if_this_one_is_open(self):
        self._task(due_on="2026-09-14", recurrence=dict(self.WEEKLY_MON))
        self.assertEqual(spawn_scheduled_occurrences(self.db, "2026-09-20"), [])   # not yet
        made = spawn_scheduled_occurrences(self.db, "2026-09-21")
        self.assertEqual([m.due_on for m in made], ["2026-09-21"])
        self.assertEqual([o.due_on for o in self._occurrences()], ["2026-09-14", "2026-09-21"])

    def test_running_twice_the_same_day_creates_nothing_more(self):
        self._task(due_on="2026-09-14", recurrence=dict(self.WEEKLY_MON))
        spawn_scheduled_occurrences(self.db, "2026-09-21")
        spawn_scheduled_occurrences(self.db, "2026-09-21")
        self.assertEqual(len(self._occurrences()), 2)

    def test_completing_after_the_schedule_rolled_does_not_duplicate(self):
        t = self._task(due_on="2026-09-14", recurrence=dict(self.WEEKLY_MON))
        spawn_scheduled_occurrences(self.db, "2026-09-21")
        update_task(t.id, TaskUpdate(completed=True), BackgroundTasks(), user=USER, db=self.db)
        self.assertEqual(len(self._occurrences()), 2)

    def test_editing_the_rule_keeps_the_roll_forward_marker(self):
        t = self._task(due_on="2026-09-14", recurrence=dict(self.WEEKLY_MON))
        spawn_scheduled_occurrences(self.db, "2026-09-21")
        # The editor sends the rule back without the server-only marker.
        update_task(t.id, TaskUpdate(recurrence=dict(self.WEEKLY_MON)), BackgroundTasks(), user=USER, db=self.db)
        spawn_scheduled_occurrences(self.db, "2026-09-21")
        self.assertEqual(len(self._occurrences()), 2)

    def test_a_stalled_series_jumps_to_its_latest_date_instead_of_backfilling(self):
        self._task(due_on="2026-08-03", recurrence=dict(self.WEEKLY_MON))
        made = spawn_scheduled_occurrences(self.db, "2026-09-23")
        self.assertEqual([m.due_on for m in made], ["2026-09-21"])

    def test_periodic_series_are_left_to_completion(self):
        self._task(due_on="2026-09-01", recurrence={"freq": "periodic", "daysAfterCompletion": 3})
        self.assertEqual(spawn_scheduled_occurrences(self.db, "2026-12-01"), [])

    def test_until_ends_the_schedule(self):
        self._task(due_on="2026-09-14", recurrence={**self.WEEKLY_MON, "until": "2026-09-20"})
        self.assertEqual(spawn_scheduled_occurrences(self.db, "2026-09-21"), [])

    def test_the_new_occurrence_starts_clean(self):
        first = self._task(due_on="2026-09-14", recurrence={**self.WEEKLY_MON, "count": 3})
        made = spawn_scheduled_occurrences(self.db, "2026-09-21")[0]
        # Plus the series id (Oct 21 2026): a series from before ids is named
        # after the occurrence it rolled forward from.
        self.assertEqual(made.recurrence, {**self.WEEKLY_MON, "count": 2, "seriesId": first.id})
        self.assertFalse(made.completed)

class GuestTests(_DBCase):
    """An outside guest given Tasks gets the same emails: their buttons work,
    by the same sight and role checks - and nothing else opens."""
    GUEST = "gus@vendor.com"

    def setUp(self):
        super().setUp()
        import auth
        from unittest import mock
        app = FastAPI()
        app.include_router(mail_actions.router)
        self.client = TestClient(app)
        self.db.query(models.NexusEmployee).delete()
        self.emp = models.NexusEmployee(id=gen_id(), first_name="Gus", work_email=self.GUEST, status="active",
                                        identity_type="external")
        self.db.add(self.emp)
        self.db.commit()
        auth.invalidate_external_cache()
        self.addCleanup(auth.invalidate_external_cache)
        self.addCleanup(lambda: (self.db.query(models.NexusEmployee).delete(), self.db.commit()))
        self.grants = {"tasks": 2}
        p = mock.patch.object(auth, "_grants_for", lambda email, db: dict(self.grants))
        p.start()
        self.addCleanup(p.stop)
        self.t = self._task(title="Guest Work")
        self.t.assignee_email, self.t.assignee_emails = self.GUEST, [self.GUEST]
        self.db.commit()

    def _post(self, t, action, text=""):
        return self.client.post("/mail-actions/page", data={"token": tma.sign_token(t.id, self.GUEST),
                                                            "action": action, "text": text})

    def test_a_guest_with_tasks_may_use_the_buttons(self):
        page = self.client.get(f"/mail-actions/page?token={tma.sign_token(self.t.id, self.GUEST)}&do=complete")
        self.assertIn("Guest Work", page.text)
        self.assertIn("Marked complete", self._post(self.t, "complete").text)
        self.db.expire_all()
        self.assertTrue(self.db.get(models.Task, self.t.id).completed)
        r = self.client.post(f"/mail-actions/card?token={tma.sign_token(self.t.id, self.GUEST)}&action=comment", content="hi")
        self.assertEqual(r.status_code, 200, r.text)

    def test_a_guest_without_tasks_is_refused_as_before(self):
        for grants in ({}, {"documents": 4}, {"ops": 4}, {"support": 2}):
            self.grants = grants
            r = self._post(self.t, "complete")
            self.assertIn("External accounts don&#x27;t have access to this area.", r.text, grants)
            self.assertNotIn("Guest Work", r.text)
        self.db.expire_all()
        self.assertFalse(self.db.get(models.Task, self.t.id).completed)

    def test_a_guest_still_needs_sight_of_the_task(self):
        other = self._task(title="Inside Only")           # open to everyone inside, never to a guest
        r = self._post(other, "comment", "hi")
        self.assertIn("You can no longer open this task.", r.text)
        self.assertNotIn("Inside Only", r.text)

    def test_a_guest_whose_access_ended_is_refused(self):
        import auth
        self.emp.status = "inactive"
        self.db.commit()
        auth.invalidate_external_cache()
        self.assertIn("deactivated", self._post(self.t, "complete").text)

    def test_the_tasks_grant_opens_nothing_else(self):
        import auth
        from types import SimpleNamespace
        who = {"email": self.GUEST, "role": "employee", "level": 1}
        for path in ("/mail-actions", "/mail-actionsx", "/briefing-actions/page", "/weather-call", "/hr/x", "/items"):
            with self.assertRaises(HTTPException, msg=path) as e:
                auth.apply_external_policy(SimpleNamespace(url=SimpleNamespace(path=path)), dict(who))
            self.assertEqual(e.exception.status_code, 403)


class StatusChoiceTests(_DBCase):
    """Another company's own statuses are not offered, as on the board."""

    def setUp(self):
        super().setUp()
        for m in (models.TaskCustomStatus, models.TaskProject):
            self.db.query(m).delete()
        for label, company in (("Shared", ""), ("Ours", "co-a"), ("Theirs", "co-b")):
            self.db.add(models.TaskCustomStatus(id=label.lower(), label=label, position=0, project_ids=[], company_id=company))
        self.db.commit()
        self.addCleanup(lambda: (self.db.query(models.TaskCustomStatus).delete(), self.db.commit()))

    def _labels(self, scope):
        import auth
        from unittest import mock
        with mock.patch.object(auth, "company_scope", lambda user, db: scope):
            return [lb for _, lb in tma.status_options(self.db, "", for_email=ME)][3:]

    def test_behind_the_wall_only_ones_own_and_the_shared(self):
        self.assertEqual(sorted(self._labels({"co-a"})), ["Ours", "Shared"])

    def test_with_the_walls_off_everything_as_before(self):
        self.assertEqual(sorted(self._labels(None)), ["Ours", "Shared", "Theirs"])


class CommentDayTests(_DBCase):
    def test_a_comment_is_dated_by_the_readers_day(self):
        self.db.query(models.NexusEmployee).delete()
        self.db.add(models.NexusEmployee(id=gen_id(), first_name="Sagar", work_email=ME, status="active",
                                         time_zone="America/Los_Angeles"))
        t = self._task()
        self.db.add(models.TaskComment(id=gen_id(), task_id=t.id, author_email=ME, body="<p>hi</p>", internal=False,
                                       created_at="2026-09-22T01:30:00+00:00"))
        self.db.commit()
        self.addCleanup(lambda: (self.db.query(models.NexusEmployee).delete(), self.db.commit()))
        html = mail_actions._recent_comments_html(self.db, t, ME)
        self.assertIn("09/21/2026", html)
        self.assertNotIn("09/22/2026", html)


if __name__ == "__main__":
    unittest.main()
