"""Dev never reaches the outside (Neil, 12/18/2026, dev_guard.py).

Pins the one rule: reads pass; email, Teams, calendar and push reach Dev
Testers only; every other outside write is refused; production is never
guarded; the jobs that drain production's mailboxes never run on dev.
"""
import json
import os
import unittest
from unittest import mock

import _testdb  # noqa: F401 - a throwaway database, before `database` is imported

import httpx

import dev_guard

TESTER = "tester@example.com"
OTHER = "someone@example.com"
G = "https://graph.microsoft.com/v1.0"


def _testers(*emails):
    return mock.patch.object(dev_guard, "testers", return_value=frozenset(emails))


def _env(**kw):
    base = {"WEBSITE_SITE_NAME": "", "NEXUS_DEV_GUARD": "", "DATABASE_URL": "sqlite:///x.db"}
    base.update(kw)
    return mock.patch.dict(os.environ, base)


def _mail(*to):
    return json.dumps({"message": {"subject": "Hello", "toRecipients":
                                   [{"emailAddress": {"address": a}} for a in to]}}).encode()


class WhenItIsOn(unittest.TestCase):
    def test_never_on_production(self):
        with _env(WEBSITE_SITE_NAME="greens-nexus-api", NEXUS_DEV_GUARD="on"):
            self.assertFalse(dev_guard.active())

    def test_always_on_the_azure_dev_api(self):
        with _env(WEBSITE_SITE_NAME="greens-nexus-api-dev", NEXUS_DEV_GUARD="off"):
            self.assertTrue(dev_guard.active())

    def test_a_laptop_on_its_own_sqlite_is_left_alone(self):
        with _env():
            self.assertFalse(dev_guard.active())

    def test_a_laptop_on_a_shared_database_is_guarded(self):
        with _env(DATABASE_URL="postgresql://user@db.example/dev"):
            self.assertTrue(dev_guard.active())
        with _env(DATABASE_URL="postgresql://user@db.example/dev", NEXUS_DEV_GUARD="off"):
            self.assertFalse(dev_guard.active())

    def test_mailbox_jobs_are_forced_off_on_dev_only(self):
        with _env(WEBSITE_SITE_NAME="greens-nexus-api-dev"):
            self.assertTrue(dev_guard.forced_off("ticket_inbound"))
            self.assertTrue(dev_guard.forced_off("task_inbound"))
            self.assertFalse(dev_guard.forced_off("daily_briefing"))
            import job_switch
            self.assertTrue(job_switch.off("task_inbound"))
        with _env(WEBSITE_SITE_NAME="greens-nexus-api"):
            self.assertFalse(dev_guard.forced_off("ticket_inbound"))


class Email(unittest.TestCase):
    def test_reads_always_pass(self):
        self.assertEqual(dev_guard.decide("GET", f"{G}/users/{OTHER}/messages").action, "allow")

    def test_a_tester_only_email_goes(self):
        with _testers(TESTER):
            v = dev_guard.decide("POST", f"{G}/users/nexus@example.com/sendMail", _mail(TESTER))
        self.assertEqual(v.action, "allow")

    def test_others_are_taken_off_the_email(self):
        with _testers(TESTER):
            v = dev_guard.decide("POST", f"{G}/users/nexus@example.com/sendMail", _mail(TESTER, OTHER))
        self.assertEqual(v.action, "rewrite")
        self.assertEqual(v.people, (OTHER,))
        to = json.loads(v.body)["message"]["toRecipients"]
        self.assertEqual([r["emailAddress"]["address"] for r in to], [TESTER])

    def test_nobody_left_is_not_sent_and_its_send_is_skipped_too(self):
        with _testers(TESTER):
            draft = json.loads(_mail(OTHER))["message"]
            v = dev_guard.decide("POST", f"{G}/users/nexus@example.com/messages", json.dumps(draft).encode())
            self.assertEqual(v.action, "skip")
            fake_id = v.fake["id"]
            self.assertTrue(fake_id.startswith("dev-skipped-"))
            v2 = dev_guard.decide("POST", f"{G}/users/nexus@example.com/messages/{fake_id}/send")
            self.assertEqual(v2.action, "skip")

    def test_a_reply_goes_to_unknown_people_so_it_is_skipped(self):
        with _testers(TESTER):
            v = dev_guard.decide("POST", f"{G}/users/nexus@example.com/messages/abc/reply", b"{}")
        self.assertEqual(v.action, "skip")


class TeamsAndCalendar(unittest.TestCase):
    def test_a_chat_of_testers_gets_the_post(self):
        with _testers(TESTER, "b@example.com"), \
             mock.patch.object(dev_guard, "_graph_members", return_value={TESTER, "b@example.com"}):
            self.assertEqual(dev_guard.decide("POST", f"{G}/chats/19:abc/messages", b"{}").action, "allow")

    def test_a_chat_with_anyone_else_is_skipped(self):
        with _testers(TESTER), mock.patch.object(dev_guard, "_graph_members", return_value={TESTER, OTHER}):
            v = dev_guard.decide("POST", f"{G}/chats/19:abc/messages", b"{}")
        self.assertEqual(v.action, "skip")
        self.assertEqual(v.people, (OTHER,))

    def test_members_that_cannot_be_read_mean_no(self):
        with _testers(TESTER), mock.patch.object(dev_guard, "_graph_members", return_value=None):
            self.assertEqual(dev_guard.decide("POST", f"{G}/teams/t1/channels/c1/messages", b"{}").action, "skip")

    def test_calendar_on_a_testers_own_calendar_only(self):
        body = json.dumps({"subject": "Shift", "attendees": [{"emailAddress": {"address": TESTER}}]}).encode()
        with _testers(TESTER):
            self.assertEqual(dev_guard.decide("POST", f"{G}/users/{TESTER}/events", body).action, "allow")
            self.assertEqual(dev_guard.decide("POST", f"{G}/users/{OTHER}/events", body).action, "skip")

    def test_microsoft_account_changes_are_refused(self):
        with _testers(TESTER):
            self.assertEqual(dev_guard.decide("PATCH", f"{G}/users/5f1c-guid", b'{"jobTitle":"x"}').action, "refuse")
            self.assertEqual(dev_guard.decide("POST", f"{G}/users", b'{"userPrincipalName":"new@x.com"}').action, "refuse")

    def test_a_shared_mailbox_is_not_moved_on_dev(self):
        with _testers(TESTER):
            v = dev_guard.decide("POST", f"{G}/users/tickets@example.com/messages/m1/move", b"{}")
        self.assertEqual(v.action, "refuse")


class OutsideSystems(unittest.TestCase):
    def test_intacct_reads_pass_and_writes_are_refused(self):
        read = b"<request><operation><content><function><readByQuery/></function></content></operation></request>"
        write = b"<request><operation><content><function><create><GLBATCH/></create></function></content></operation></request>"
        url = "https://api.intacct.com/ia/xml/xmlgw.phtml"
        self.assertEqual(dev_guard.decide("POST", url, read).action, "allow")
        self.assertEqual(dev_guard.decide("POST", url, write).action, "refuse")

    def test_cubby_search_passes_and_writes_are_refused(self):
        self.assertEqual(dev_guard.decide("POST", "https://api.cubbystorage.com/v1/leases/search", b"{}").action, "allow")
        self.assertEqual(dev_guard.decide("PUT", "https://api.cubbystorage.com/v1/leases/1/rent", b"{}").action, "refuse")

    def test_github_merge_refused_query_allowed(self):
        self.assertEqual(dev_guard.decide("PUT", "https://api.github.com/repos/o/r/pulls/1/merge").action, "refuse")
        self.assertEqual(dev_guard.decide("POST", "https://api.github.com/graphql", b'{"query":"query { x }"}').action, "allow")
        self.assertEqual(dev_guard.decide("POST", "https://api.github.com/graphql", b'{"query":"mutation { x }"}').action, "refuse")

    def test_egnyte_google_ads_and_texts(self):
        self.assertEqual(dev_guard.decide("POST", "https://greens.egnyte.com/pubapi/v1/fs-content/Shared/a.pdf").action, "refuse")
        self.assertEqual(dev_guard.decide("POST", "https://googleads.googleapis.com/v18/customers/1/googleAds:searchStream").action, "allow")
        self.assertEqual(dev_guard.decide("POST", "https://googleads.googleapis.com/v18/customers/1/campaignBudgets:mutate").action, "refuse")
        self.assertEqual(dev_guard.decide("POST", "https://api.sent.dm/v3/messages", b"{}").action, "skip")

    def test_an_unknown_host_is_refused(self):
        self.assertEqual(dev_guard.decide("POST", "https://hooks.example.com/x", b"{}").action, "refuse")

    def test_push_only_inside_the_push_sender(self):
        url = "https://fcm.googleapis.com/fcm/send/abc"
        self.assertEqual(dev_guard.decide("POST", url).action, "skip")
        with dev_guard.allow_push():
            self.assertEqual(dev_guard.decide("POST", url).action, "allow")


class AtTheClient(unittest.TestCase):
    """Installed, the rule answers in place of the network."""

    def test_install_answers_for_skipped_and_refused_sends(self):
        sent = []

        def handler(request):
            sent.append(json.loads(request.content or b"null"))
            return httpx.Response(200, json={"id": "real"})

        orig_send, orig_asend = httpx.Client.send, httpx.AsyncClient.send
        try:
            with _env(WEBSITE_SITE_NAME="greens-nexus-api-dev"), _testers(TESTER), \
                 mock.patch.object(dev_guard, "record"), mock.patch.object(dev_guard, "_installed", False):
                self.assertTrue(dev_guard.install())
                with httpx.Client(transport=httpx.MockTransport(handler)) as c:
                    r = c.post(f"{G}/users/nexus@example.com/sendMail", content=_mail(OTHER))
                    self.assertEqual(r.status_code, 202)
                    r = c.post(f"{G}/users/nexus@example.com/sendMail", content=_mail(TESTER, OTHER))
                    self.assertEqual(r.status_code, 200)
                    r = c.post("https://api.cubbystorage.com/v1/leases/1/rent", json={})
                    self.assertEqual(r.status_code, 403)
                    self.assertEqual(c.get("https://api.cubbystorage.com/v1/leases").status_code, 200)
            self.assertEqual(len(sent), 2)   # the rewritten email and the read
            self.assertEqual([x["emailAddress"]["address"] for x in sent[0]["message"]["toRecipients"]], [TESTER])
        finally:
            httpx.Client.send, httpx.AsyncClient.send = orig_send, orig_asend


class Push(unittest.TestCase):
    def test_a_push_to_someone_who_is_not_a_tester_is_skipped(self):
        import database
        import models
        import push
        models.Base.metadata.create_all(bind=database.engine)
        db = database.SessionLocal()
        try:
            db.add(models.NexusPushOutbox(id="po_1", email=OTHER, title="Hi", body="", url="", tag="",
                                          created_at="2026-12-21T00:00:00", sent_at=""))
            db.add(models.NexusPushSubscription(id="ps_1", email=OTHER, endpoint="https://fcm.googleapis.com/x",
                                                p256dh="k", auth="a", disabled=False))
            db.commit()
            with _env(WEBSITE_SITE_NAME="greens-nexus-api-dev"), _testers(TESTER), \
                 mock.patch.object(push, "configured", return_value=True), \
                 mock.patch.object(dev_guard, "record"), \
                 mock.patch.object(push, "_send_one") as send_one:
                self.assertEqual(push._send_batch(db), 1)
                send_one.assert_not_called()
            row = db.get(models.NexusPushOutbox, "po_1")
            self.assertTrue(row.sent_at)
            self.assertIn("Dev Tester", row.error)
        finally:
            db.close()


if __name__ == "__main__":
    unittest.main()
