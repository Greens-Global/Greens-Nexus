"""People review, 12/29/2026 - the Microsoft 365 contact pass and the link
check (m365_profile_sync.py, m365_link.py).

Pins:
  * the 15-minute pass leaves someone nothing moved for exactly as they
    were: no UPDATE, no commit, the same `at` - it used to write a new time
    on every linked person and commit each one;
  * it still saves when something came in from Microsoft 365, when a
    person's state is saved for the first time and when an error appears or
    goes; a standing "an admin's phones are Entra's" note is not rewritten;
  * Sync Now on one person still stamps the time (a person asked);
  * the time the last pass FINISHED is one nexus_settings row a pass
    (`last_pass_at`) - the only write of a pass that moved nothing; a pass
    that is switched off or cannot reach Microsoft does not move it;
  * an account that is not a person's (a shared mailbox, a room, no first
    and last name, "#Inactive") is left alone by the pass, by Sync Now and by
    the photo step - no pull, no push, nothing saved - and the pass COUNTS it
    (`notPeople`) and logs the count, so nobody is left out without a trace;
  * the link check refuses a GUEST account (Microsoft's Guest type, or
    #EXT# in the sign-in name) in plain words, lets a disabled account link,
    and never names the other person an account is already linked to.

Graph is replaced by recorders - nothing leaves the machine.
    python -m pytest test_people_review_reads_m365.py -q
"""
import os
import tempfile
import unittest
from unittest import mock

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

from sqlalchemy import event  # noqa: E402

import database  # noqa: E402
import job_switch  # noqa: E402
import m365_link  # noqa: E402
import m365_profile_sync as sync  # noqa: E402
import models  # noqa: E402
from routers import hr  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)
_photo_accounts, _fetch_user = sync.photo_accounts, sync.fetch_user   # the real ones: Base swaps them out

D = "@greensstorage.com"
CO = "co-m365-reads"
DENISE, ELI, LEFT = "denise" + D, "eli" + D, "lena.left" + D


def tearDownModule():
    database.engine.dispose()
    try:
        os.remove(_tmp_db.name)
    except (FileNotFoundError, PermissionError):
        pass


def _graph(gid, **kw):
    g = {"id": gid, "mail": None, "userPrincipalName": None, "displayName": "Someone Here", "givenName": "Someone",
         "surname": "Here", "mobilePhone": None, "businessPhones": [], "officeLocation": None, "streetAddress": None,
         "city": None, "state": None, "postalCode": None, "country": None, "jobTitle": None, "department": None}
    g.update(kw)
    return g


class Base(unittest.TestCase):
    def setUp(self):
        db = self.db = database.SessionLocal()
        for m in (models.AuditLog, models.HrEntity, models.HrRemovedIdentity, models.NexusSetting):
            db.query(m).delete(synchronize_session=False)
        db.query(models.NexusEmployee).execution_options(include_deleted=True).delete(synchronize_session=False)
        db.add(models.HrEntity(id=CO, name="Reads Co"))
        for eid, em, gid, status in (("e-denise", DENISE, "G-1", "active"), ("e-eli", ELI, "G-2", "active"),
                                     ("e-left", LEFT, "G-3", "offboarded")):
            db.add(models.NexusEmployee(id=eid, first_name=em.split("@")[0].title(), last_name="T", work_email=em,
                                        company=CO, status=status, identity_type="internal", m365_id=gid,
                                        job_title="Analyst", city="Escondido", deleted_at=""))
        db.commit()
        self.remote = {"g-1": _graph("G-1", jobTitle="Analyst", city="Escondido"),
                       "g-2": _graph("G-2", jobTitle="Analyst", city="Escondido"),
                       "g-3": _graph("G-3", jobTitle="Analyst", city="Escondido")}
        self.writes = False
        self.patched = []
        for obj, name, fn in ((hr, "_graph_token", lambda: "tok"),
                              (hr, "_entra_writes_enabled", lambda: self.writes),
                              (sync, "_fetch_all", lambda token: dict(self.remote)),
                              (sync, "fetch_user", lambda token, gid: self.remote[gid.lower()]),
                              (sync, "photo_accounts", lambda db, people, remote: []),
                              (sync, "sync_photos", lambda *a, **k: 0),
                              (job_switch, "off", lambda key: False)):
            p = mock.patch.object(obj, name, fn)
            p.start()
            self.addCleanup(p.stop)

    def tearDown(self):
        self.db.close()

    def state(self, eid):
        self.db.expire_all()
        return dict(self.db.get(models.NexusEmployee, eid).m365_sync or {})

    def watch(self):
        """The writes and commits sent from here on: `updates` to anything
        but the one row that says when the pass finished, `pass` to that row."""
        seen = {"updates": [], "pass": [], "commits": 0}

        def note(conn, cursor, statement, parameters, context, executemany):
            if statement.lstrip().upper().startswith(("UPDATE", "INSERT", "DELETE")):
                seen["pass" if "nexus_settings" in statement else "updates"].append(statement)

        def committed(conn):
            seen["commits"] += 1
        event.listen(database.engine, "before_cursor_execute", note)
        event.listen(database.engine, "commit", committed)
        self.addCleanup(lambda: event.contains(database.engine, "before_cursor_execute", note)
                        and event.remove(database.engine, "before_cursor_execute", note))
        self.addCleanup(lambda: event.contains(database.engine, "commit", committed)
                        and event.remove(database.engine, "commit", committed))
        return seen


class TheQuietPass(Base):
    def test_a_pass_with_nothing_to_move_writes_nobody(self):
        first = sync.sync_all()
        self.assertEqual((first["checked"], first["pulled"], first["failed"]), (2, 0, 0))   # never someone who left
        was = {eid: self.state(eid) for eid in ("e-denise", "e-eli")}
        self.assertTrue(all(s["at"] and s["base"]["city"] == "Escondido" for s in was.values()))   # the first save
        self.assertEqual(self.state("e-left"), {})
        seen = self.watch()
        again = sync.sync_all()
        self.assertEqual((again["checked"], again["pulled"], again["pushed"], again["failed"]), (2, 0, 0, 0))
        self.assertEqual((seen["updates"], len(seen["pass"]), seen["commits"]), ([], 1, 1))   # the pass's own row, no more
        self.assertEqual({eid: self.state(eid) for eid in was}, was)

    def test_a_change_in_microsoft_365_comes_in_and_only_that_person_is_written(self):
        sync.sync_all()
        was = {eid: self.state(eid) for eid in ("e-denise", "e-eli")}
        self.remote["g-2"]["city"] = "Temecula"
        seen = self.watch()
        out = sync.sync_all()
        self.assertEqual(out["pulled"], 1)
        eli = self.db.get(models.NexusEmployee, "e-eli")
        self.assertEqual((eli.city, self.state("e-eli")["base"]["city"]), ("Temecula", "Temecula"))
        self.assertNotEqual(self.state("e-eli")["at"], was["e-eli"]["at"])
        self.assertEqual(self.state("e-denise"), was["e-denise"])
        self.assertEqual(seen["commits"], 2)                      # Eli, then the pass's own row
        self.assertEqual(len([s for s in seen["updates"] if s.startswith("UPDATE nexus_employees")]), 1)
        log = self.db.query(models.AuditLog).filter(models.AuditLog.action == "Updated from Microsoft 365").one()
        self.assertEqual(log.resource_id, "e-eli")

    def test_a_change_in_nexus_waits_without_a_write_where_microsoft_is_not_written(self):
        sync.sync_all()
        d = self.db.get(models.NexusEmployee, "e-denise")
        d.job_title = "Lead"
        self.db.commit()
        was = self.state("e-denise")
        seen = self.watch()
        self.assertEqual(sync.sync_all()["pushed"], 0)          # this environment does not write to Microsoft
        self.assertEqual((seen["updates"], seen["commits"]), ([], 1))
        self.assertEqual(self.state("e-denise"), was)
        self.assertEqual(self.db.get(models.NexusEmployee, "e-denise").job_title, "Lead")

    def test_a_push_that_lands_is_saved(self):
        sync.sync_all()
        d = self.db.get(models.NexusEmployee, "e-denise")
        d.job_title = "Lead"
        self.db.commit()
        was = self.state("e-denise")
        self.writes = True
        with mock.patch.object(sync, "patch_user", return_value=[]) as sent:
            out = sync.sync_all()
        self.assertEqual((out["pushed"], sent.call_count), (1, 1))
        now = self.state("e-denise")
        self.assertEqual(now["base"]["job_title"], "Lead")
        self.assertNotEqual(now["at"], was["at"])

    def test_an_error_is_saved_when_it_appears_and_when_it_goes(self):
        sync.sync_all()
        d = self.db.get(models.NexusEmployee, "e-denise")
        d.job_title = "Lead"
        self.db.commit()
        self.writes = True
        with mock.patch.object(sync, "patch_user", side_effect=RuntimeError("Graph 500: down")):
            self.assertEqual(sync.sync_all()["failed"], 1)
        failed = self.state("e-denise")
        self.assertIn("Graph 500", failed["error"])
        with mock.patch.object(sync, "patch_user", return_value=[]):
            sync.sync_all()
        fixed = self.state("e-denise")
        self.assertEqual(fixed["error"], "")
        self.assertNotEqual(fixed["at"], failed["at"])

    def test_a_standing_admin_phone_note_is_not_rewritten_every_pass(self):
        sync.sync_all()
        d = self.db.get(models.NexusEmployee, "e-denise")
        d.phone = "949-555-0100"
        self.db.commit()
        self.writes = True
        with mock.patch.object(sync, "patch_user", return_value=["mobilePhone"]):
            sync.sync_all()
            noted = self.state("e-denise")
            self.assertEqual(noted["error"], sync.ADMIN_LOCKED_NOTE)
            seen = self.watch()
            sync.sync_all()
        self.assertEqual((seen["updates"], seen["commits"]), ([], 1))
        self.assertEqual(self.state("e-denise"), noted)

    def test_the_time_the_last_pass_finished_is_one_row(self):
        self.assertEqual(sync.last_pass_at(self.db), "")
        sync.sync_all()
        self.db.expire_all()
        first = sync.last_pass_at(self.db)
        self.assertEqual(first, self.db.get(models.NexusSetting, sync.LAST_PASS_KEY).value)
        self.assertTrue(first.startswith("20") and first.endswith("+00:00"), first)
        seen = self.watch()
        sync.sync_all()
        self.db.expire_all()
        self.assertGreater(sync.last_pass_at(self.db), first)
        self.assertEqual(len(seen["pass"]), 1)
        self.assertTrue(seen["pass"][0].startswith("UPDATE nexus_settings"), seen["pass"])   # the same row, never a second
        self.assertEqual(self.db.query(models.NexusSetting).count(), 1)

    def test_a_pass_that_did_not_run_or_finish_does_not_move_the_time(self):
        sync.sync_all()
        self.db.expire_all()
        was = sync.last_pass_at(self.db)
        with mock.patch.object(job_switch, "off", lambda key: True):             # switched off in Workflows
            sync.sync_all()

        def down(token):
            raise RuntimeError("Graph 503")
        with mock.patch.object(sync, "_fetch_all", down):                          # Microsoft did not answer
            with self.assertRaises(RuntimeError):
                sync.sync_all()
        self.db.expire_all()
        self.assertEqual(sync.last_pass_at(self.db), was)

    def test_sync_now_on_one_person_does_not_touch_the_pass_time(self):
        sync.sync_all()
        self.db.expire_all()
        was = sync.last_pass_at(self.db)
        sync.sync_person(self.db, self.db.get(models.NexusEmployee, "e-denise"))
        self.db.expire_all()
        self.assertEqual(sync.last_pass_at(self.db), was)

    def test_sync_now_on_one_person_still_stamps_the_time(self):
        sync.sync_all()
        was = self.state("e-denise")
        out = sync.sync_person(self.db, self.db.get(models.NexusEmployee, "e-denise"))
        self.assertEqual((out["pulled"], out["pushed"], out["error"]), ([], [], ""))
        self.assertGreater(self.state("e-denise")["at"], was["at"])


class NotAPersonsAccount(Base):
    """Eli's row is linked to G-2; in Microsoft 365 that account differs from
    his record both ways, so a sync would pull a city and push a title."""

    def setUp(self):
        super().setUp()
        sync.sync_all()                                   # everyone in step, state saved
        eli = self.db.get(models.NexusEmployee, "e-eli")
        eli.job_title = "Lead"
        self.db.commit()
        self.remote["g-2"].update(city="Temecula")
        self.was = self.state("e-eli")
        self.writes = True

    def mailbox(self, **kw):
        self.remote["g-2"].update({"displayName": "Front Desk", "givenName": None, "surname": None, **kw})

    def untouched(self):
        eli = self.db.get(models.NexusEmployee, "e-eli")
        self.assertEqual((eli.city, eli.job_title, self.state("e-eli")), ("Escondido", "Lead", self.was))

    def test_the_pass_leaves_a_mailbox_alone_and_counts_it(self):
        self.mailbox()
        seen = self.watch()
        with mock.patch.object(sync, "patch_user", return_value=[]) as sent:
            out = sync.sync_all()
        self.assertEqual((out["notPeople"], out["checked"], out["pulled"], out["pushed"], out["failed"]), (1, 1, 0, 0, 0))
        self.assertEqual((sent.call_count, seen["updates"]), (0, []))
        self.untouched()

    def test_each_kind_of_account_that_is_not_a_persons_is_counted(self):
        for name, change in (("no first and last name", {"displayName": "Eli T", "givenName": "", "surname": None}),
                             ("a room by its name", {"displayName": "Meeting Room 2", "givenName": "Meeting", "surname": "Room"}),
                             ("someone who left", {"displayName": "Z #Inactive Eli T", "givenName": "Eli", "surname": "T"})):
            self.remote["g-2"].update(change)
            with mock.patch.object(sync, "patch_user", return_value=[]) as sent:
                self.assertEqual(sync.sync_all()["notPeople"], 1, name)
            self.assertEqual(sent.call_count, 0, name)
            self.untouched()

    def test_a_person_is_synced_as_ever(self):
        with mock.patch.object(sync, "patch_user", return_value=[]) as sent:
            out = sync.sync_all()
        self.assertEqual((out["notPeople"], out["checked"], out["pulled"], out["pushed"]), (0, 2, 1, 1))
        self.assertEqual(sent.call_count, 1)
        self.assertEqual(self.db.get(models.NexusEmployee, "e-eli").city, "Temecula")

    def test_sync_one_skips_it_and_an_answer_without_the_name_fields_is_a_persons(self):
        self.mailbox()
        eli = self.db.get(models.NexusEmployee, "e-eli")
        with mock.patch.object(sync, "patch_user", return_value=[]) as sent:
            out = sync.sync_one(self.db, "tok", eli, self.remote["g-2"], True)
            self.assertEqual(out, {"pulled": [], "pushed": [], "error": "", "waiting": [], "skipped": "not_a_person"})
            self.assertEqual((sent.call_count, self.db.is_modified(eli)), (0, False))
            bare = {k: v for k, v in self.remote["g-2"].items() if k not in ("displayName", "givenName", "surname")}
            self.assertFalse(sync.not_a_person(bare))                 # it was not asked, so it cannot tell
            self.assertEqual(sync.sync_one(self.db, "tok", eli, bare, True)["pulled"], ["city"])
        self.db.rollback()

    def test_sync_now_says_so_and_changes_nothing(self):
        self.mailbox()
        with mock.patch.object(sync, "patch_user", return_value=[]) as sent, \
             mock.patch.object(sync, "sync_photos") as photos:
            out = sync.sync_person(self.db, self.db.get(models.NexusEmployee, "e-eli"))
        self.assertEqual(out, {"pulled": [], "pushed": [], "error": sync.NOT_A_PERSON})
        self.assertEqual((sent.call_count, photos.call_count), (0, 0))
        self.untouched()

    def test_one_person_is_asked_for_with_the_name_fields(self):
        asked = []

        def get(url, headers=None, timeout=None):
            asked.append(url)
            return mock.Mock(is_success=True, json=lambda: {"id": "G-2"})
        with mock.patch.object(sync.httpx, "get", get):
            _fetch_user("tok", "G-2")
        for prop in ("displayName", "givenName", "surname", "mobilePhone"):
            self.assertIn(prop, asked[0])

    def test_a_mailboxes_picture_is_never_copied_onto_the_row(self):
        people = [self.db.get(models.NexusEmployee, eid) for eid in ("e-denise", "e-eli")]
        with mock.patch.object(hr, "_entity_domain_map", return_value={}):
            self.assertEqual([gid for _, gid in _photo_accounts(self.db, people, self.remote)], ["G-1", "G-2"])
            self.mailbox()
            self.assertEqual([gid for _, gid in _photo_accounts(self.db, people, self.remote)], ["G-1"])

    def test_the_log_line_says_how_many_were_left_out(self):
        import asyncio

        class Stop(Exception):
            pass

        async def stop(_seconds):
            raise Stop()
        lines = []
        for stats, said in (({"checked": 3, "pulled": 0, "pushed": 0, "failed": 0, "notPeople": 2}, True),
                            ({"checked": 3, "pulled": 0, "pushed": 0, "failed": 0, "notPeople": 0}, False)):
            lines.clear()
            with mock.patch.object(sync, "sync_all", lambda: stats), mock.patch.object(sync.asyncio, "sleep", stop), \
                 mock.patch("builtins.print", lambda *a, **k: lines.append(" ".join(map(str, a)))):
                with self.assertRaises(Stop):
                    asyncio.run(sync.m365_contact_sync_loop())
            self.assertEqual(any("'notPeople': 2" in ln for ln in lines), said, lines)


class TheLinkCheck(Base):
    def setUp(self):
        super().setUp()
        d = self.db.get(models.NexusEmployee, "e-denise")
        d.m365_id = ""
        self.db.commit()
        self.found = [_graph("G-1", mail=DENISE, userPrincipalName=DENISE, userType="Member", accountEnabled=True)]
        self.asked = []
        p = mock.patch.object(m365_link, "lookup", lambda token, addr: (self.asked.append(addr), list(self.found))[1])
        p.start()
        self.addCleanup(p.stop)

    def account(self):
        return m365_link.account(self.db, self.db.get(models.NexusEmployee, "e-denise"))

    def test_the_lookup_asks_what_kind_of_account_it_is(self):
        for prop in ("userType", "accountEnabled", "userPrincipalName", "mobilePhone"):
            self.assertIn(prop, m365_link._SELECT.split(","))

    def test_a_guest_account_is_never_linked(self):
        ext = "denise_partner.com#EXT#@greens.onmicrosoft.com"
        for name, change in (("marked Guest", {"userType": "Guest"}),
                             ("#EXT# sign-in", {"userType": None, "userPrincipalName": ext}),
                             ("a guest with no name parts", {"userType": "guest", "givenName": "", "surname": ""})):
            self.found = [_graph("G-1", **{"mail": DENISE, "userPrincipalName": DENISE, **change})]
            got = self.account()
            self.assertEqual(got["state"], m365_link.BLOCKED, name)
            self.assertEqual(got["reason"], f"{DENISE} is a guest account in Microsoft 365 - an outside person "
                                            "invited in, not a company account.", name)
            self.assertIsNone(got["account"], name)
        with self.assertRaises(ValueError) as refused:
            m365_link.link(self.db, self.db.get(models.NexusEmployee, "e-denise"), "hr" + D)
        self.assertIn("guest account", str(refused.exception))
        self.assertEqual(self.db.get(models.NexusEmployee, "e-denise").m365_id or "", "")

    def test_a_persons_account_links_enabled_or_not(self):
        self.assertEqual(self.account()["state"], m365_link.FOUND)
        self.found[0]["accountEnabled"] = False
        self.assertEqual(self.account()["state"], m365_link.FOUND)
        self.found = [_graph("G-1", mail=DENISE, userPrincipalName=DENISE)]      # an answer with neither field
        self.assertEqual(self.account()["state"], m365_link.FOUND)

    def test_the_other_holder_is_never_named(self):
        eli = self.db.get(models.NexusEmployee, "e-eli")
        eli.m365_id, eli.company = "g-1", "co-somewhere-else"
        self.db.commit()
        got = self.account()
        self.assertEqual((got["state"], got["reason"]),
                         (m365_link.BLOCKED, "That Microsoft 365 account is already linked to another person in Nexus."))
        self.assertNotIn("Eli", got["reason"])


if __name__ == "__main__":
    unittest.main()
