"""Passwords' asks are settled once the login moves on (Neil, 12/10/2026,
bell_checks/passwords.py, routers/credvault.py): an Access Request for every
approver once anyone decides it, an offboard closes it or the login is
erased; Moved to the Trash once restored or erased; the alerts once the
login no longer reads that way; a leaver's list once each login has a new
password; a head's Code Requested once the code is used or has expired.
Settled = actioned, off the bar, in the Closed list - never deleted. The
next step's notice (the requester's Access Approved, Password Changed) is
never settled by the save that rang it.

Throwaway sqlite.  python -m pytest test_bell_passwords.py -q
"""
import json
import unittest
import uuid
from datetime import datetime, timedelta, timezone
from unittest import mock

import levels_testkit as kit

kit.bind_db()

from fastapi.testclient import TestClient  # noqa: E402

import bell_reconcile  # noqa: E402
import database  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402
from bell_checks import passwords as BP  # noqa: E402
from routers import credvault as CV  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)

D = "@greensglobal.com"
OWNER, BACKUP, ASKER, ADMIN, HEAD = ("ow.owner" + D, "ba.backup" + D, "as.asker" + D,
                                    "ad.admin" + D, "he.head" + D)
SECOND = "se.second" + D        # asks too; like ASKER, outside the login's department
CO = "co-lv"
GOOD, NEWER = "Corr3ct-Horse-Battery!", "Brand-N3w-Staple-Lamp!"
N = models.NexusNotification


def _iso(sec=0):
    return (datetime.now(timezone.utc) + timedelta(seconds=sec)).isoformat()


class Base(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(main.app)
        mock.patch("vault_breach.pwned_count", return_value=0).start()
        mock.patch("vault_head.require", lambda *a, **k: None).start()   # the head's code has its own suite
        self.addCleanup(mock.patch.stopall)
        db = database.SessionLocal()
        try:
            kit.reset(db, models.VaultCredential, models.VaultAccessLog, models.VaultOtpChallenge,
                      models.VaultOtpSession, models.HrDepartment, models.VaultCredentialAudience,
                      models.VaultShareRequest, models.VaultAccessGrant, models.VaultExternalShare)
            for em in (OWNER, BACKUP, ASKER, HEAD, SECOND):
                kit.person(db, em)
                kit.grant(db, em, "credvault:editor")
            kit.person(db, ADMIN, role="administrator")
            db.add(models.HrDepartment(id="d-ops", company_id=CO, name="Operations", lead_email=HEAD, backup_email=""))
            db.commit()
            db.query(models.NexusEmployee).update({"department": "Operations"})
            db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email.in_([ASKER, SECOND])) \
                .update({"department": "IT"}, synchronize_session=False)
            db.commit()
        finally:
            db.close()
        kit.refresh()

    def db(self):
        db = database.SessionLocal()
        self.addCleanup(db.close)
        return db

    def as_(self, who):
        kit.as_(who)
        return self.client

    def login(self, name="Gate", **over):
        body = {"name": name, "dept": "Operations", "companyId": CO, "secret": GOOD, "backupOwner": BACKUP, **over}
        r = self.as_(OWNER).post("/credvault/credentials", json=body)
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()["id"]

    def code(self, who):
        db = self.db()
        db.add(models.VaultOtpSession(id=str(uuid.uuid4()), email=who, purpose="reveal_share",
                                      channel="email", expires_at=_iso(600), created_at=_iso()))
        db.commit()

    def bells(self, **f):
        db = self.db()
        q = db.query(N)
        for k, v in f.items():
            q = q.filter(getattr(N, k) == v)
        return q.all()

    def is_open(self, nid):
        db = self.db()
        n = db.get(N, nid)
        self.assertIsNotNone(n, "a settled notice is never deleted")
        return not n.actioned

    def bell(self, to, title, ref, ntype, action=None, created=None):
        db = self.db()
        n = N(id=str(uuid.uuid4()), type=ntype, recipient=to, title=title, body="", ref_id=ref, item_name="",
              requested_by="", action=json.dumps(action) if action else "", actioned=False, read_by="",
              company="", created_at=created or _iso(), priority=0)
        db.add(n)
        db.commit()
        return n.id

    def owed(self, fn, nid):
        db = self.db()
        return fn(db, db.get(N, nid), {})

    def reconcile(self):
        db = self.db()
        return bell_reconcile.reconcile(db)

    def change_password(self, cid, who=OWNER):
        r = self.as_(who).patch(f"/credvault/credentials/{cid}",
                                json={"name": "Gate", "dept": "Operations", "companyId": CO, "secret": NEWER, "backupOwner": BACKUP})
        self.assertEqual(r.status_code, 200, r.text)


class AccessRequestTests(Base):
    def ask(self, cid, who=ASKER):
        r = self.as_(who).post(f"/credvault/credentials/{cid}/request", json={})
        self.assertEqual(r.status_code, 200, r.text)
        db = self.db()
        req = (db.query(models.VaultShareRequest)
               .filter(models.VaultShareRequest.cred_id == cid, models.VaultShareRequest.requested_by_email == who).one())
        asks = (db.query(N).filter(N.type == "vault_access", N.title == "Passwords - Access Request",
                                   N.ref_id == BP.REQUEST + req.id).all())
        self.assertEqual({a.recipient for a in asks}, {OWNER, BACKUP})
        return req.id, [a.id for a in asks]

    def test_a_decision_by_one_approver_settles_every_approvers_ask(self):
        cid = self.login()
        rid, asks = self.ask(cid)
        self.code(BACKUP)
        self.assertEqual(self.as_(BACKUP).post(f"/credvault/requests/{rid}/approve").status_code, 200)
        self.assertEqual([self.is_open(a) for a in asks], [False, False])
        news = self.bells(recipient=ASKER, title="Passwords - Access Approved")
        self.assertEqual([n.actioned for n in news], [False])        # the next step's notice stays
        for nid in asks:                                             # into each approver's Closed list
            n = self.db().get(N, nid)
            self.assertEqual((n.priority, n.recipient in (n.closed_by or "").split(",")), (0, True))

    def test_a_denial_settles_them_too(self):
        cid = self.login()
        rid, asks = self.ask(cid)
        self.assertEqual(self.as_(ADMIN).post(f"/credvault/requests/{rid}/deny").status_code, 200)
        self.assertEqual([self.is_open(a) for a in asks], [False, False])
        self.assertFalse(self.bells(recipient=ASKER, title="Passwords - Access Declined")[0].actioned)

    def test_another_request_on_the_same_login_keeps_its_asks(self):
        cid = self.login()
        rid, asks = self.ask(cid)
        _rid2, asks2 = self.ask(cid, who=SECOND)
        self.as_(OWNER).post(f"/credvault/requests/{rid}/deny")
        self.assertEqual([self.is_open(a) for a in asks + asks2], [False, False, True, True])

    def test_an_offboard_closing_the_request_settles_the_asks(self):
        cid = self.login()
        _rid, asks = self.ask(cid)
        db = self.db()
        CV.handover_person(db, ASKER, "", actor=ADMIN)
        db.commit()
        self.assertEqual([self.is_open(a) for a in asks], [False, False])

    def test_erasing_the_login_settles_the_asks(self):
        cid = self.login()
        _rid, asks = self.ask(cid)
        old = self.bell(OWNER, "Passwords - Access Request", cid, "vault_access")      # the shape before 12/11/2026
        self.assertEqual(self.as_(OWNER).delete(f"/credvault/credentials/{cid}").status_code, 200)
        self.assertEqual(self.as_(BACKUP).delete(f"/credvault/credentials/{cid}/permanent").status_code, 200)
        self.assertEqual([self.is_open(a) for a in asks + [old]], [False, False, False])

    def test_the_check(self):
        cid = self.login()
        rid, asks = self.ask(cid)
        old = self.bell(OWNER, "Passwords - Access Request", cid, "vault_access")
        blank = self.bell(OWNER, "Passwords - Access Request", "", "vault_access")
        self.assertIs(self.owed(BP.request_owed, asks[0]), True)
        self.assertIsNone(self.owed(BP.request_owed, old))          # cannot tell which request it named
        self.assertIsNone(self.owed(BP.request_owed, blank))
        db = self.db()
        db.query(models.VaultShareRequest).update({"status": "approved"})   # a bulk write no hook sees
        db.commit()
        self.assertIs(self.owed(BP.request_owed, asks[0]), False)
        self.assertIs(self.owed(BP.request_owed, old), False)       # nothing waits on that login now
        self.reconcile()
        self.assertEqual([self.is_open(x) for x in asks + [old, blank]], [False, False, False, True])

    def test_a_pending_request_stays_owed_through_the_pass(self):
        cid = self.login()
        _rid, asks = self.ask(cid)
        self.reconcile()
        self.assertEqual([self.is_open(a) for a in asks], [True, True])


class TrashTests(Base):
    def test_restore_settles_the_other_owners_ask(self):
        cid = self.login()
        self.assertEqual(self.as_(OWNER).delete(f"/credvault/credentials/{cid}").status_code, 200)
        ask = self.bells(recipient=BACKUP, title="Passwords - Moved to the Trash")[0].id
        self.reconcile()
        self.assertTrue(self.is_open(ask))                          # still in the trash: still owed
        self.assertEqual(self.as_(OWNER).post(f"/credvault/credentials/{cid}/restore").status_code, 200)
        self.assertFalse(self.is_open(ask))

    def test_the_pass_settles_a_restore_it_did_not_see(self):
        cid = self.login()
        self.as_(OWNER).delete(f"/credvault/credentials/{cid}")
        ask = self.bells(recipient=BACKUP, title="Passwords - Moved to the Trash")[0].id
        db = self.db()
        db.query(models.VaultCredential).update({"deleted_at": "", "deleted_by": ""})
        db.commit()
        self.reconcile()
        self.assertFalse(self.is_open(ask))


class LoginAlertTests(Base):
    def test_a_new_password_settles_the_alerts_and_keeps_the_news(self):
        cid = self.login()
        db = self.db()
        c = db.get(models.VaultCredential, cid)
        c.breached, c.strength = True, "weak"
        db.add(models.VaultExternalShare(id="x1", cred_id=cid, email="v@example.com", token_hash="h1",
                                         shared_by=OWNER, created_at=_iso(), expires_at=_iso(-1)))
        db.commit()
        breach = self.bell(OWNER, "Passwords - Password Found in a Breach", cid, "vault_breach")
        attention = self.bell(OWNER, "Passwords - Needs Attention", cid, "vault_attention")
        outside = self.bell(HEAD, "Passwords - Change the Password", cid, "vault_attention")
        for nid in (breach, attention, outside):
            self.assertIs(self.owed(BP.login_owed, nid), True)
        self.reconcile()
        self.assertEqual([self.is_open(x) for x in (breach, attention, outside)], [True, True, True])
        self.change_password(cid)
        self.assertEqual([self.is_open(x) for x in (breach, attention, outside)], [False, False, False])
        news = self.bells(recipient=BACKUP, title="Passwords - Password Changed")
        self.assertEqual([n.actioned for n in news], [False])

    def test_expiry_alerts_settle_once_the_login_is_rotated(self):
        cid = self.login()
        db = self.db()
        db.get(models.VaultCredential, cid).expires_at = _iso()[:10]
        db.commit()
        self.assertGreaterEqual(CV.rotation_reminders(db), 1)
        today = self.bells(type="vault_expiry", recipient=OWNER)[0].id
        self.assertIs(self.owed(BP.login_owed, today), True)
        self.change_password(cid)
        self.assertFalse(self.is_open(today))

    def test_the_pass_settles_what_a_bulk_write_moved(self):
        cid = self.login()
        breach = self.bell(OWNER, "Passwords - Password Found in a Breach", cid, "vault_breach")
        gone = self.bell(OWNER, "Passwords - Expired", "no-such-login", "vault_expired")
        blank = self.bell(OWNER, "Passwords - Needs Attention", "", "vault_attention")
        self.assertIs(self.owed(BP.login_owed, breach), False)     # not flagged
        self.assertIs(self.owed(BP.login_owed, gone), False)       # erased
        self.assertIsNone(self.owed(BP.login_owed, blank))
        self.reconcile()
        self.assertEqual([self.is_open(x) for x in (breach, gone, blank)], [False, False, True])

    def test_a_login_in_the_trash_owes_no_alert(self):
        cid = self.login()
        db = self.db()
        db.get(models.VaultCredential, cid).breached = True
        db.commit()
        breach = self.bell(BACKUP, "Passwords - Password Found in a Breach", cid, "vault_breach")
        self.as_(OWNER).delete(f"/credvault/credentials/{cid}")
        self.assertFalse(self.is_open(breach))
        self.assertTrue(self.bells(recipient=BACKUP, title="Passwords - Moved to the Trash")[0].actioned is False)


class LeaverTests(Base):
    def test_the_leaver_ask_names_its_logins_and_settles_once_each_is_changed(self):
        a = self.login("Gate")
        b = self.login("Bank")
        db = self.db()
        for cid in (a, b):
            db.add(models.VaultAccessGrant(id=str(uuid.uuid4()), cred_id=cid, granted_to=ASKER, granted_by=OWNER,
                                           granted_at=_iso(), expires_at=_iso(3600)))
        db.commit()
        CV.handover_person(db, ASKER, "", actor=ADMIN)
        db.commit()
        ask = self.bells(type="vault_offboard", recipient=OWNER)[0]
        self.assertEqual(sorted(json.loads(ask.action)["creds"]), sorted([a, b]))
        self.assertIs(self.owed(BP.offboard_owed, ask.id), True)
        self.change_password(a)
        self.assertTrue(self.is_open(ask.id))                       # Bank still has the old password
        self.reconcile()
        self.assertTrue(self.is_open(ask.id))
        r = self.as_(OWNER).patch(f"/credvault/credentials/{b}",
                                  json={"name": "Bank", "dept": "Operations", "companyId": CO, "secret": "An0ther-Fresh-Phrase!", "backupOwner": BACKUP})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertFalse(self.is_open(ask.id))

    def test_an_older_leaver_ask_without_its_logins_is_left(self):
        old = self.bell(OWNER, "Passwords - Change the Logins a Leaver Could Open", ASKER, "vault_offboard",
                        action={"view": "credvault", "sub": "attention"})
        self.assertIsNone(self.owed(BP.offboard_owed, old))
        self.reconcile()
        self.assertTrue(self.is_open(old))


class HeadCodeTests(Base):
    def test_the_heads_ask_settles_once_the_code_is_used(self):
        got = self.as_(ASKER).post("/credvault/head-code/request", json={"companyId": CO, "dept": "Operations", "action": "add Gate"}).json()
        ask = self.bells(type="vault_head_code")[0]
        self.assertEqual((ask.recipient, ask.ref_id), (HEAD, BP.HEAD_CODE + got["challengeId"]))
        self.assertNotIn(got["devCode"], ask.body + ask.ref_id + (ask.action or ""))   # a code never rides in a bell
        self.assertIs(self.owed(BP._head_code, ask.id), True)
        ok = self.as_(ASKER).post("/credvault/head-code/verify", json={"challengeId": got["challengeId"], "code": got["devCode"],
                                                                     "companyId": CO, "dept": "Operations"})
        self.assertEqual(ok.status_code, 200, ok.text)
        self.assertFalse(self.is_open(ask.id))
        self.assertIs(self.owed(BP._head_code, ask.id), False)

    def test_an_expired_code_is_nothing_owed_and_a_live_one_stays(self):
        db = self.db()
        for cid, exp in (("ch-old", _iso(-60)), ("ch-live", _iso(600))):
            db.add(models.VaultOtpChallenge(id=cid, email=ASKER, purpose="head", channel="head", target=HEAD,
                                            code_hash="x", attempts=0, consumed_at="", expires_at=exp, created_at=_iso()))
        db.commit()
        old = self.bell(HEAD, "Passwords - Code Requested", BP.HEAD_CODE + "ch-old", "vault_head_code")
        live = self.bell(HEAD, "Passwords - Code Requested", BP.HEAD_CODE + "ch-live", "vault_head_code")
        before = self.bell(HEAD, "Passwords - Code Requested", "", "vault_head_code")     # before 12/11/2026
        self.reconcile()
        self.assertEqual([self.is_open(x) for x in (old, live, before)], [False, True, True])


class RegistrationTests(Base):
    def test_the_checks_register_once(self):
        bell_reconcile._load_module_checks()
        bell_reconcile._load_module_checks()
        names = [c.name for c in bell_reconcile.CHECKS]
        for n in ("passwords_request", "passwords_trash", "passwords_login", "passwords_offboard", "passwords_head_code"):
            self.assertEqual(names.count(n), 1, n)


if __name__ == "__main__":
    unittest.main()
