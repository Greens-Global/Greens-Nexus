"""Credential Vault - the Oct 14 2026 hardening pass (routers/credvault.py).

What the vault promises and this file holds it to:
- the reuse hash is keyed with the vault key (not a bare SHA-256), and the
  one-time rehash moves legacy rows over exactly once;
- a Personal Vault reveal is logged, but the row is shown to its actor only -
  not to other grant holders, not to admins;
- the owner, backup owner OR an admin edit, remove, recover and transfer a
  credential; anyone else is refused (recover used to be open to all);
- the owner of a Critical credential reads it; anyone else gets a request that
  goes to the OWNER, who decides - or an admin does (Neil: "either");
- tier can change after creation;
- offboarding hands the leaver's credentials on, clears their backup role,
  ends their shared access and closes their requests - personal vault untouched;
- with the company walls armed, a credential is only visible on its owner's
  side of the wall (list, by id, logs).

    cd backend && .venv/bin/python -m pytest test_credvault.py -q
"""
import base64
import hashlib
import json
import os
import tempfile
import unittest
import unittest.mock
import uuid
from datetime import datetime, timedelta, timezone

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

from fastapi.testclient import TestClient  # noqa: E402

import auth  # noqa: E402
import cache  # noqa: E402
import database  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402
from routers import credvault as CV  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)

D = "@greensglobal.com"
OWNER = "olive.owner" + D       # grant holder, owns the credentials
BACKUP = "bea.backup" + D       # grant holder, backup owner
OTHER = "omar.other" + D        # grant holder, nothing else
ADMIN = "ada.admin" + D         # administrator tier
FAR = "fay.far" + D             # grant holder in the other company
NOGRANT = "nina.none" + D       # signed in, no vault grant
PEER = "pia.peer" + D           # grant holder in the OWNER's department (Accounting)
CO_A, CO_B = "co-a", "co-b"

VAULT_TABLES = (models.VaultCredential, models.VaultPersonalCredential, models.VaultShareRequest,
                models.VaultAccessGrant, models.VaultAccessLog, models.VaultOtpSession,
                models.VaultOtpChallenge, models.VaultPersonalAuth, models.VaultPersonalUnlockSession)


def _iso(delta_sec=0):
    return (datetime.now(timezone.utc) + timedelta(seconds=delta_sec)).isoformat()


class VaultHardeningTests(unittest.TestCase):
    @classmethod
    def tearDownClass(cls):
        database.engine.dispose()
        try:
            os.remove(_tmp_db.name)
        except (FileNotFoundError, PermissionError):
            pass

    def setUp(self):
        import vault_head
        _req = vault_head.require
        vault_head.require = lambda *a, **k: None   # the head code has its own suite (test_vault_head.py)
        self.addCleanup(setattr, vault_head, "require", _req)
        self.client = TestClient(main.app)
        self._skip = auth.SKIP_AUTH
        auth.SKIP_AUTH = True
        db = database.SessionLocal()
        for m in VAULT_TABLES + (models.NexusNotification, models.NexusEmployee, models.NexusGroup,
                                 models.NexusGroupMember, models.NexusRole, models.HrEntity, models.NexusSetting):
            db.query(m).execution_options(include_deleted=True).delete()
        db.add(models.HrEntity(id=CO_A, name="Company A"))
        db.add(models.HrEntity(id=CO_B, name="Company B"))
        people = ((OWNER, CO_A, "Accounting"), (BACKUP, CO_A, "Accounting"), (OTHER, CO_A, "Operations"),
                  (ADMIN, CO_A, "IT"), (FAR, CO_B, "Accounting"), (NOGRANT, CO_A, "Accounting"), (PEER, CO_A, "Accounting"))
        for i, (em, co, dept) in enumerate(people):
            db.add(models.NexusEmployee(id=f"e{i}", first_name=em.split(".")[0].title(), last_name="T",
                                        work_email=em, company=co, department=dept, status="active", deleted_at=""))
        db.add(models.NexusRole(email=ADMIN, role="administrator", display_name="Ada Admin"))
        db.add(models.NexusGroup(id="g-vault", name="Vault Users", allowed_modules="credvault:editor"))
        for em in (OWNER, BACKUP, OTHER, FAR, PEER):
            db.add(models.NexusGroupMember(group_id="g-vault", email=em))
        db.commit()
        db.close()
        cache.module_grants.invalidate()
        cache.settings_config.invalidate()
        auth._role_cache.clear()

    def tearDown(self):
        auth.SKIP_AUTH = self._skip
        os.environ.pop("NEXUS_DEV_EMAIL", None)

    # ── helpers ────────────────────────────────────────────────────────────
    def _as(self, who):
        os.environ["NEXUS_DEV_EMAIL"] = who
        return self.client

    def _otp(self, who):
        """A verified SMS/Email code - what require_vault_otp looks for."""
        db = database.SessionLocal()
        db.add(models.VaultOtpSession(id=str(uuid.uuid4()), email=who, purpose="reveal_share",
                                      channel="email", expires_at=_iso(600), created_at=_iso()))
        db.commit()
        db.close()

    def _create(self, who=OWNER, **over):
        body = {"name": "Stripe", "dept": "Accounting", "type": "Password", "username": "pay@x.com",
                "secret": "Corr3ct-Horse-Battery!", "tier": "Standard", "backupOwner": BACKUP}
        body.update(over)
        r = self._as(who).post("/credvault/credentials", json=body)
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()["id"]

    def _cred(self, cid):
        db = database.SessionLocal()
        try:
            c = db.get(models.VaultCredential, cid)
            db.refresh(c)
            return c
        finally:
            db.close()

    def _bells(self, who):
        db = database.SessionLocal()
        try:
            return db.query(models.NexusNotification).filter(models.NexusNotification.recipient == who).all()
        finally:
            db.close()

    def _get(self, cid):
        db = database.SessionLocal()
        try:
            return db.get(models.VaultCredential, cid)
        finally:
            db.close()

    def _logs(self, who):
        r = self._as(who).get("/credvault/logs")
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()

    def _arm_walls(self):
        db = database.SessionLocal()
        db.add(models.NexusSetting(key="company_walls", value="on"))
        db.commit()
        db.close()
        cache.settings_config.invalidate()

    # ── Change Password (Neil, 12/11/2026): the new password only ─────────
    def test_change_password_changes_only_the_password_and_keeps_the_old_one(self):
        cid = self._create(url="https://stripe.com", note="Finance login", expiresAt="2030-01-01")
        r = self._as(OWNER).post(f"/credvault/credentials/{cid}/password", json={"secret": "N3w-Stronger-Phrase-42!"})
        self.assertEqual(r.status_code, 200, r.text)
        c = self._cred(cid)
        self.assertEqual(CV._dec(c.secret_enc), "N3w-Stronger-Phrase-42!")
        self.assertEqual(CV._dec(c.prev_secret_enc), "Corr3ct-Horse-Battery!")      # Previous, to undo a change the site rejected
        self.assertEqual((c.url, c.note, c.backup_owner_email, c.username, c.dept, c.expires_at),
                         ("https://stripe.com", "Finance login", BACKUP, "pay@x.com", "Accounting", "2030-01-01"))
        edits = [e for e in self._logs(OWNER) if e["action"] == "Edited" and e["credId"] == cid]
        self.assertEqual([d["field"] for d in edits[0]["detail"]], ["Password"])
        self.assertTrue(any(b.type == "vault_change" for b in self._bells(BACKUP)))  # the bell an edit rings

    def test_change_password_is_the_editors_and_refuses_the_same_or_an_empty_one(self):
        cid = self._create()
        self.assertEqual(self._as(OTHER).post(f"/credvault/credentials/{cid}/password", json={"secret": "N3w-Stronger-Phrase-42!"}).status_code, 403)
        self.assertEqual(self._as(OWNER).post(f"/credvault/credentials/{cid}/password", json={"secret": "Corr3ct-Horse-Battery!"}).status_code, 400)
        self.assertEqual(self._as(OWNER).post(f"/credvault/credentials/{cid}/password", json={"secret": "  "}).status_code, 400)
        self.assertEqual(self._as(BACKUP).post(f"/credvault/credentials/{cid}/password", json={"secret": "N3w-Stronger-Phrase-42!"}).status_code, 200)

    # ── keyed reuse hash ───────────────────────────────────────────────────
    def test_reuse_hash_is_keyed_not_a_bare_sha256(self):
        self.assertNotEqual(CV._hash("hunter2"), hashlib.sha256(b"hunter2").hexdigest())
        self.assertEqual(CV._hash("hunter2"), CV._hash("hunter2"))       # still deterministic: reuse detection works

    def test_rehash_converts_legacy_rows_once(self):
        cid = self._create()
        db = database.SessionLocal()
        c = db.get(models.VaultCredential, cid)
        c.secret_hash = hashlib.sha256(b"Corr3ct-Horse-Battery!").hexdigest()   # what the old code stored
        db.commit()
        self.assertEqual(CV.rehash_secret_hashes(db), 1)
        self.assertEqual(db.get(models.VaultCredential, cid).secret_hash, CV._hash("Corr3ct-Horse-Battery!"))
        self.assertEqual(CV.rehash_secret_hashes(db), 0)                 # marked: a no-op from now on
        self.assertIsNotNone(db.get(models.NexusSetting, CV.REHASH_MARK))
        db.close()

    def test_reused_flag_survives_the_keyed_hash(self):
        self._create(name="A", secret="Same-Secret-123!")
        self._create(name="B", secret="Same-Secret-123!")
        rows = self._as(OWNER).get("/credvault/credentials").json()
        self.assertEqual({r["name"]: r["reused"] for r in rows}, {"A": True, "B": True})

    # ── personal vault rows in the log ─────────────────────────────────────
    def test_personal_reveal_is_logged_for_its_owner_only(self):
        db = database.SessionLocal()
        db.add(models.VaultPersonalCredential(id="p1", owner_email=OTHER, name="Home WiFi", username="-",
                                              secret_enc=CV._enc("wifi-pass"), created_at=_iso()))
        db.add(models.VaultPersonalUnlockSession(id="u1", email=OTHER, expires_at=_iso(600), created_at=_iso()))
        db.commit()
        db.close()
        r = self._as(OTHER).post("/credvault/personal/p1/reveal")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["secret"], "wifi-pass")
        self.assertEqual([e["cred"] for e in self._logs(OTHER)], ["Home WiFi"])
        self.assertEqual(self._logs(OWNER), [])
        self.assertEqual(self._logs(ADMIN), [])                        # not even an admin

    # ── who may modify ─────────────────────────────────────────────────────
    def test_recover_from_trash_needs_owner_backup_or_admin(self):
        cid = self._create()
        self.assertEqual(self._as(OWNER).delete(f"/credvault/credentials/{cid}").status_code, 200)
        self.assertEqual(self._as(OTHER).post(f"/credvault/credentials/{cid}/restore").status_code, 403)
        self.assertEqual(self._as(BACKUP).post(f"/credvault/credentials/{cid}/restore").status_code, 200)
        self.assertEqual(self._as(OWNER).delete(f"/credvault/credentials/{cid}").status_code, 200)
        self.assertEqual(self._as(ADMIN).post(f"/credvault/credentials/{cid}/restore").status_code, 200)
        self.assertEqual(self._cred(cid).deleted_at, "")

    def test_admin_edits_and_removes_what_they_do_not_own(self):
        cid = self._create()
        body = {"name": "Stripe Live", "dept": "Accounting", "type": "Password", "username": "pay@x.com",
                "secret": "", "tier": "Standard", "backupOwner": BACKUP}
        self.assertEqual(self._as(OTHER).patch(f"/credvault/credentials/{cid}", json=body).status_code, 403)
        self.assertEqual(self._as(ADMIN).patch(f"/credvault/credentials/{cid}", json=body).status_code, 200)
        self.assertEqual(self._cred(cid).name, "Stripe Live")
        self.assertEqual(self._as(OTHER).delete(f"/credvault/credentials/{cid}").status_code, 403)
        self.assertEqual(self._as(ADMIN).delete(f"/credvault/credentials/{cid}").status_code, 200)

    def test_tier_can_change_after_creation(self):
        cid = self._create()
        body = {"name": "Stripe", "dept": "Accounting", "type": "Password", "username": "pay@x.com",
                "secret": "", "tier": "Critical", "backupOwner": BACKUP}
        self.assertEqual(self._as(OWNER).patch(f"/credvault/credentials/{cid}", json=body).status_code, 200)
        self.assertEqual(self._cred(cid).tier, "Critical")
        edit = [e for e in self._logs(OWNER) if e["action"] == "Edited"][0]
        self.assertIn({"field": "Tier", "from": "Standard", "to": "Critical"}, edit["detail"])

    # ── Critical tier ──────────────────────────────────────────────────────
    def test_owner_and_backup_read_their_own_critical_entry(self):
        cid = self._create(tier="Critical")
        for who in (OWNER, BACKUP, ADMIN):
            self._otp(who)
            r = self._as(who).post(f"/credvault/credentials/{cid}/reveal")
            self.assertEqual(r.status_code, 200, r.text)
            self.assertEqual(r.json().get("secret"), "Corr3ct-Horse-Battery!", who)

    def test_critical_request_goes_to_the_owner_and_either_owner_or_admin_decides(self):
        cid = self._create(tier="Critical")
        self._otp(OTHER)
        r = self._as(OTHER).post(f"/credvault/credentials/{cid}/reveal")
        self.assertEqual(r.status_code, 403)                            # reveal never hands it over
        self.assertEqual(r.json()["detail"]["code"], "vault_access_required")
        r = self._as(OTHER).post(f"/credvault/credentials/{cid}/request", json={"durationMs": 3600000, "durationLabel": "1 Hour"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json(), {"requested": True})
        # Asking again while it waits does not pile up requests or bells.
        self.assertEqual(self._as(OTHER).post(f"/credvault/credentials/{cid}/request", json={}).json(),
                         {"requested": True, "pending": True})
        # The owner (and backup) were told; nothing was broadcast to every manager.
        db = database.SessionLocal()
        bells = db.query(models.NexusNotification).filter(models.NexusNotification.type == "vault_access").all()
        self.assertEqual({b.recipient for b in bells}, {OWNER, BACKUP})
        db.close()
        # The owner, the backup owner and an admin see the request; a bystander does not.
        for who in (OWNER, ADMIN):
            reqs = self._as(who).get("/credvault/requests").json()
            self.assertEqual([q["requestedByEmail"] for q in reqs], [OTHER], who)
        self.assertEqual(self._as(PEER).get("/credvault/requests").json(), [])
        rid = self._as(OWNER).get("/credvault/requests").json()[0]["id"]
        self.assertEqual(self._as(PEER).post(f"/credvault/requests/{rid}/approve").status_code, 403)
        # Approving gives the password away like Share: it asks for the code (12/01/2026).
        r = self._as(OWNER).post(f"/credvault/requests/{rid}/approve")
        self.assertEqual(r.status_code, 403)
        self.assertEqual(r.json()["detail"]["code"], "vault_otp_required")
        self._otp(OWNER)
        self.assertEqual(self._as(OWNER).post(f"/credvault/requests/{rid}/approve").status_code, 200)
        # The requester now reads it through the credential itself.
        self._otp(OTHER)
        self.assertEqual(self._as(OTHER).post(f"/credvault/credentials/{cid}/reveal").json()["secret"],
                         "Corr3ct-Horse-Battery!")

    def test_admin_decides_a_request_addressed_to_the_owner(self):
        cid = self._create(tier="Critical")
        self._as(OTHER).post(f"/credvault/credentials/{cid}/request", json={})
        rid = self._as(ADMIN).get("/credvault/requests").json()[0]["id"]
        self.assertEqual(self._as(ADMIN).post(f"/credvault/requests/{rid}/deny").status_code, 200)
        self.assertEqual(self._as(OWNER).get("/credvault/requests").json(), [])
        db = database.SessionLocal()
        told = db.query(models.NexusNotification).filter(models.NexusNotification.recipient == OTHER).all()
        self.assertTrue(any("Declined" in (b.title or "") for b in told))        # the requester hears back
        db.close()

    def test_backup_owner_shares_directly(self):
        cid = self._create()
        self._otp(BACKUP)
        r = self._as(BACKUP).post(f"/credvault/credentials/{cid}/share",
                                  json={"recipientEmail": OTHER, "durationMs": 3600000, "durationLabel": "1 Hour"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["granted"], 1)

    # ── ownership ──────────────────────────────────────────────────────────
    def test_transfer_by_owner_backup_or_admin_to_someone_in_people(self):
        cid = self._create()
        self.assertEqual(self._as(OTHER).post(f"/credvault/credentials/{cid}/transfer",
                                              json={"ownerEmail": OTHER}).status_code, 403)
        self.assertEqual(self._as(OWNER).post(f"/credvault/credentials/{cid}/transfer",
                                              json={"ownerEmail": "stranger@elsewhere.com"}).status_code, 400)
        self.assertEqual(self._as(OWNER).post(f"/credvault/credentials/{cid}/transfer",
                                              json={"ownerEmail": OWNER}).status_code, 400)
        # Handing it to the backup owner clears the backup slot.
        r = self._as(OWNER).post(f"/credvault/credentials/{cid}/transfer", json={"ownerEmail": BACKUP})
        self.assertEqual(r.status_code, 200, r.text)
        c = self._cred(cid)
        self.assertEqual((c.owner_email, c.backup_owner_email), (BACKUP, ""))
        moved = [e for e in self._logs(BACKUP) if e["action"] == "Transferred"]
        self.assertEqual(moved[0]["detail"][0], {"field": "Owner", "from": OWNER, "to": BACKUP})
        # An admin can re-own it again; the new owner is told by bell.
        self.assertEqual(self._as(ADMIN).post(f"/credvault/credentials/{cid}/transfer",
                                              json={"ownerEmail": OTHER}).status_code, 200)
        self.assertEqual(self._cred(cid).owner_email, OTHER)
        db = database.SessionLocal()
        told = db.query(models.NexusNotification).filter(models.NexusNotification.recipient == OTHER).all()
        self.assertTrue(any("Now the Owner" in (b.title or "") for b in told))
        db.close()

    def test_offboarding_hands_credentials_on_and_ends_the_leavers_access(self):
        mine = self._create(name="Owned by Olive")
        theirs = self._create(name="Owned by Bea", who=BACKUP, backupOwner=OWNER)
        db = database.SessionLocal()
        db.add(models.VaultAccessGrant(id="g1", cred_id=theirs, granted_to=OWNER, granted_by=BACKUP,
                                       granted_at=_iso(), expires_at=_iso(3600)))
        db.add(models.VaultShareRequest(id="r1", cred_id=theirs, requested_by_email=OWNER, shared_to_email=OWNER,
                                        owner_email=BACKUP, status="pending", created_at=_iso()))
        db.add(models.VaultPersonalCredential(id="p9", owner_email=OWNER, name="Olive's bank", username="-",
                                              secret_enc=CV._enc("x"), created_at=_iso()))
        db.commit()
        out = CV.handover_person(db, OWNER, OTHER, actor=ADMIN)
        db.commit()
        self.assertEqual({k: out[k] for k in ("credentials", "backups", "grants", "requests")},
                         {"credentials": 1, "backups": 1, "grants": 1, "requests": 1})
        self.assertEqual(db.get(models.VaultCredential, mine).owner_email, OTHER)
        self.assertEqual(db.get(models.VaultCredential, theirs).backup_owner_email, "")
        self.assertLessEqual(db.get(models.VaultAccessGrant, "g1").expires_at, _iso())
        self.assertEqual(db.get(models.VaultShareRequest, "r1").status, "denied")
        self.assertIsNotNone(db.get(models.VaultPersonalCredential, "p9"))     # personal vault untouched
        db.close()

    def test_offboarding_with_nobody_to_inherit_goes_to_the_head_else_a_super_admin(self):
        # 12/01/2026: never left ownerless.
        SUPER = "sam.super" + D
        acct = self._create(name="Bank")                               # Accounting: Pia heads it
        ops = self._create(who=ADMIN, name="Fleet", dept="Operations")  # no head: a Super Administrator
        it = self._create(who=ADMIN, name="Domain", dept="IT")          # the leaver heads IT: past them
        db = database.SessionLocal()
        # 12/08/2026: only an administrator files outside their own department; these two came to the leaver later.
        db.query(models.VaultCredential).filter(models.VaultCredential.id.in_([ops, it])).update({"owner_email": OWNER}, synchronize_session=False)
        db.query(models.HrDepartment).delete()
        db.add(models.HrDepartment(id="dA", company_id=CO_A, name="Accounting", lead_email=PEER, backup_email=""))
        db.add(models.HrDepartment(id="dI", company_id=CO_A, name="IT", lead_email=OWNER, backup_email=""))
        db.add(models.NexusRole(email=SUPER, role="owner", display_name="Sam Super"))
        db.commit()
        out = CV.handover_person(db, OWNER, "", actor=ADMIN)
        db.commit()
        self.assertEqual(out["credentials"], 3)
        self.assertEqual([db.get(models.VaultCredential, c).owner_email for c in (acct, ops, it)], [PEER, SUPER, SUPER])
        db.query(models.HrDepartment).delete()
        db.commit()
        db.close()

    def test_offboarding_puts_every_login_they_could_open_up_for_a_new_password(self):
        today = _iso()[:10]
        mine = self._create(name="Stripe")                                                    # owned
        dept = self._create(who=PEER, name="Payroll", backupOwner="")                         # their department opens it
        granted = self._create(who=OTHER, name="Fleet", dept="Operations", backupOwner="")    # a live grant
        closed = self._create(who=OTHER, name="Yard", dept="Operations", backupOwner="")      # nothing of theirs
        view = self._create(who=OTHER, name="Gate", dept="Operations", backupOwner="",
                            audiences=[{"kind": "person", "value": OWNER, "level": "view"}])  # sees it, cannot open it
        db = database.SessionLocal()
        db.add(models.VaultAccessGrant(id="g-off", cred_id=granted, granted_to=OWNER, granted_by=OTHER,
                                       granted_at=_iso(), expires_at=_iso(3600)))
        db.add(models.VaultExternalShare(id="x-off", cred_id=mine, email="vendor@example.com", token_hash="h-off",
                                         shared_by=OWNER, created_at=_iso(), expires_at=_iso(3600)))
        db.commit()
        out = CV.handover_person(db, OWNER, OTHER, actor=ADMIN)
        db.commit()
        self.assertEqual((out["toChange"], out["outside"], out["grants"]), (3, 1, 1))
        exp = {c: db.get(models.VaultCredential, c).expires_at for c in (mine, dept, granted, closed, view)}
        self.assertEqual(exp, {mine: today, dept: today, granted: today, closed: "", view: ""})
        self.assertNotEqual(db.get(models.VaultExternalShare, "x-off").ended_at, "")       # their outside share ended
        # ONE bell per person who looks after them, with the count - never the leaver.
        bells = db.query(models.NexusNotification).filter(models.NexusNotification.type == "vault_offboard").all()
        self.assertEqual(sorted(b.recipient for b in bells), sorted([OTHER, BACKUP, PEER]))
        by = {b.recipient: b for b in bells}
        self.assertIn("could open 2 logins", by[OTHER].body)                               # Stripe (now theirs) and Fleet
        self.assertIn("could open 1 login ", by[PEER].body)
        # The logins ride in the action, so the ask settles once each has a new password.
        self.assertEqual(json.loads(by[BACKUP].action), {"view": "credvault", "sub": "attention", "creds": [mine]})
        # The daily alerts take it from there, and a new password ends them.
        self.assertGreaterEqual(CV.rotation_reminders(db), 3)
        self.assertTrue(db.query(models.NexusNotification).filter(models.NexusNotification.type == "vault_expiry",
                                                                  models.NexusNotification.ref_id == mine).first())
        r = self._as(OTHER).patch(f"/credvault/credentials/{mine}", json={"name": "Stripe", "dept": "Accounting", "secret": "N3w-After-Leaving!"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(self._cred(mine).expires_at, "")
        db.query(models.VaultExternalShare).delete()
        db.commit()
        db.close()

    # ── the yearly owner access review (Neil, 12/01/2026) ─────────────────
    def _age(self, cid, days, reviewed=None):
        db = database.SessionLocal()
        c = db.get(models.VaultCredential, cid)
        c.created_at = _iso(-days * 86400)
        if reviewed is not None:
            c.access_reviewed_at = _iso(-reviewed * 86400) if reviewed else ""
        db.commit()
        db.close()

    def _row(self, who, cid):
        return next(c for c in self._as(who).get("/credvault/credentials").json() if c["id"] == cid)

    def _my_work(self, who):
        import my_work_sources
        db = database.SessionLocal()
        try:
            return my_work_sources._passwords(db, {"email": who, "level": 1}, who, {"today": _iso()[:10]})
        finally:
            db.close()

    def test_a_login_is_due_for_its_access_check_a_year_after_the_last_one(self):
        cid = self._create()
        self.assertFalse(self._row(OWNER, cid)["accessReviewDue"])
        self._age(cid, 366)
        self.assertTrue(self._row(OWNER, cid)["accessReviewDue"])
        rows = self._my_work(OWNER)
        self.assertEqual([(r["kind"], r["id"], r["title"]) for r in rows], [("vault", cid, "Who can open Stripe - still right?")])
        self.assertEqual(rows[0]["link"], {"view": "credvault", "sub": f"cred-{cid}"})
        self.assertEqual(self._my_work(BACKUP), [])                    # the owner is asked, not the backup owner
        self.assertEqual(self._as(PEER).post(f"/credvault/credentials/{cid}/access-reviewed").status_code, 403)
        r = self._as(BACKUP).post(f"/credvault/credentials/{cid}/access-reviewed")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertFalse(self._row(OWNER, cid)["accessReviewDue"])
        self.assertEqual(self._my_work(OWNER), [])
        self.assertTrue(any(e["action"] == "Reviewed Access" and e["credId"] == cid for e in self._logs(OWNER)))
        self._age(cid, 800, reviewed=364)                              # reviewed under a year ago: not due
        self.assertEqual(self._my_work(OWNER), [])
        # No owner: the backup owner is asked.
        db = database.SessionLocal()
        db.get(models.VaultCredential, cid).owner_email = ""
        db.commit()
        db.close()
        self._age(cid, 800, reviewed=0)
        self.assertEqual([r["id"] for r in self._my_work(BACKUP)], [cid])

    def test_one_bell_per_owner_rolls_up_what_is_due_and_closes_when_done(self):
        import vault_review
        a, b = self._create(name="Stripe"), self._create(name="Bank")
        self._age(a, 400)
        self._age(b, 400)
        db = database.SessionLocal()
        self.assertEqual(vault_review.bell_pass(db), 1)
        db.commit()
        self.assertEqual(vault_review.bell_pass(db), 0)                # same list, same day: left alone
        bells = db.query(models.NexusNotification).filter(models.NexusNotification.type == vault_review.NTYPE).all()
        self.assertEqual([(x.recipient, x.title) for x in bells], [(OWNER, "Passwords - 2 Logins to Check")])
        first = bells[0].id
        db.close()
        self._as(OWNER).post(f"/credvault/credentials/{a}/access-reviewed")
        db = database.SessionLocal()
        bells = db.query(models.NexusNotification).filter(models.NexusNotification.type == vault_review.NTYPE).all()
        self.assertEqual([(x.id, x.title, json.loads(x.action)) for x in bells],
                         [(first, "Passwords - 1 Login to Check", {"view": "credvault", "sub": f"cred-{b}"})])
        db.close()
        self._as(OWNER).post(f"/credvault/credentials/{b}/access-reviewed")
        db = database.SessionLocal()
        bell = db.get(models.NexusNotification, first)
        self.assertTrue(bell.actioned)
        self.assertEqual(vault_review.bell_pass(db), 0)
        db.close()

    # ── department scope (Neil, Oct 14 2026) ────────────────────────────────
    def test_department_decides_who_can_open_a_standard_credential(self):
        cid = self._create()                                            # Accounting, owned by Olive
        rows = {r["name"]: r for r in self._as(PEER).get("/credvault/credentials").json()}
        self.assertEqual(rows["Stripe"]["access"], "department")
        self.assertTrue(rows["Stripe"]["canReveal"])
        self.assertEqual(rows["Stripe"]["username"], "pay@x.com")
        rows = {r["name"]: r for r in self._as(OTHER).get("/credvault/credentials").json()}
        self.assertEqual(rows["Stripe"]["access"], "request")           # Operations: sees it exists, no more
        self.assertFalse(rows["Stripe"]["canReveal"])
        self.assertEqual(rows["Stripe"]["username"], "")
        self.assertEqual(rows["Stripe"]["owner"], OWNER)
        self._otp(PEER)
        self.assertEqual(self._as(PEER).post(f"/credvault/credentials/{cid}/reveal").json()["secret"], "Corr3ct-Horse-Battery!")
        self._otp(OTHER)
        self.assertEqual(self._as(OTHER).post(f"/credvault/credentials/{cid}/reveal").status_code, 403)
        # Someone who can already open it has nothing to request.
        self.assertEqual(self._as(PEER).post(f"/credvault/credentials/{cid}/request", json={}).status_code, 400)

    def test_critical_closes_the_department_shortcut(self):
        cid = self._create(tier="Critical")
        rows = {r["name"]: r for r in self._as(PEER).get("/credvault/credentials").json()}
        self.assertEqual(rows["Stripe"]["access"], "request")
        self._otp(PEER)
        self.assertEqual(self._as(PEER).post(f"/credvault/credentials/{cid}/reveal").status_code, 403)

    def test_a_grant_opens_it_and_shows_until_when(self):
        cid = self._create()
        self._otp(OWNER)
        self._as(OWNER).post(f"/credvault/credentials/{cid}/share",
                             json={"recipientEmail": OTHER, "durationMs": 3600000, "durationLabel": "1 Hour"})
        row = [r for r in self._as(OTHER).get("/credvault/credentials").json() if r["id"] == cid][0]
        self.assertEqual(row["access"], "shared")
        self.assertTrue(row["canReveal"] and row["grantUntil"])
        # The owner sees who has it, and can end it early.
        acc = self._as(OWNER).get(f"/credvault/credentials/{cid}/access").json()
        self.assertEqual([g["email"] for g in acc["grants"]], [OTHER])
        self.assertEqual(self._as(OTHER).get(f"/credvault/credentials/{cid}/access").json()["grants"], [])
        self.assertEqual(self._as(OTHER).delete(f"/credvault/grants/{acc['grants'][0]['id']}").status_code, 403)
        self.assertEqual(self._as(OWNER).delete(f"/credvault/grants/{acc['grants'][0]['id']}").status_code, 200)
        row = [r for r in self._as(OTHER).get("/credvault/credentials").json() if r["id"] == cid][0]
        self.assertEqual(row["access"], "request")

    def test_only_owners_share(self):
        cid = self._create()
        self._otp(PEER)
        r = self._as(PEER).post(f"/credvault/credentials/{cid}/share",
                                json={"recipientEmail": OTHER, "durationMs": 3600000, "durationLabel": "1 Hour"})
        self.assertEqual(r.status_code, 403)

    def test_trash_is_shown_only_to_people_who_can_recover(self):
        cid = self._create()
        self._as(OWNER).delete(f"/credvault/credentials/{cid}")
        self.assertEqual([r["id"] for r in self._as(PEER).get("/credvault/credentials").json()], [])
        self.assertEqual([r["id"] for r in self._as(BACKUP).get("/credvault/credentials").json()], [cid])

    # ── notes, expiry, previous password ───────────────────────────────────
    def test_notes_expiry_and_previous_password(self):
        cid = self._create(note="Ask Olive before changing", expiresAt="2027-03-01")
        row = [r for r in self._as(PEER).get("/credvault/credentials").json() if r["id"] == cid][0]
        self.assertEqual((row["note"], row["expiresAt"]), ("Ask Olive before changing", "2027-03-01"))
        self.assertEqual([r for r in self._as(OTHER).get("/credvault/credentials").json() if r["id"] == cid][0]["note"], "")
        self.assertEqual(self._as(OWNER).post("/credvault/credentials", json={"name": "Bad", "secret": "x", "expiresAt": "03/01/2027"}).status_code, 400)
        body = {"name": "Stripe", "dept": "Accounting", "type": "Password", "username": "pay@x.com",
                "secret": "N3w-Secret-Value!", "tier": "Standard", "backupOwner": BACKUP, "note": "", "expiresAt": ""}
        self.assertEqual(self._as(OWNER).patch(f"/credvault/credentials/{cid}", json=body).status_code, 200)
        self._otp(OWNER)
        r = self._as(OWNER).post(f"/credvault/credentials/{cid}/reveal").json()
        self.assertEqual((r["secret"], r["previousSecret"]), ("N3w-Secret-Value!", "Corr3ct-Horse-Battery!"))
        self._otp(PEER)
        self.assertNotIn("previousSecret", self._as(PEER).post(f"/credvault/credentials/{cid}/reveal").json())
        row = [r for r in self._as(OWNER).get("/credvault/credentials").json() if r["id"] == cid][0]
        self.assertTrue(row["hasPrevious"])

    def test_import_takes_url_and_notes(self):
        r = self._as(OWNER).post("/credvault/import", json={"rows": [
            {"name": "Jira", "department": "Accounting", "type": "Password", "username": "u", "secret": "s3cret-Long-1!", "tier": "High",
             "url": "https://jira.example.com", "note": "Shared team login"}]})
        self.assertEqual(r.json()["imported"], 1)         # Oct 29 2026: the import also reports what it skipped
        row = [c for c in self._as(OWNER).get("/credvault/credentials").json() if c["name"] == "Jira"][0]
        self.assertEqual((row["url"], row["note"], row["tier"]), ("https://jira.example.com", "Shared team login", "High"))

    # ── identity check window ──────────────────────────────────────────────
    def test_otp_status_says_until_when(self):
        self.assertEqual(self._as(OWNER).get("/credvault/otp/status").json()["verified"], False)
        self._otp(OWNER)
        st = self._as(OWNER).get("/credvault/otp/status").json()
        self.assertTrue(st["verified"] and st["until"] and st["windowSec"] == 900)

    # ── personal vault edit ────────────────────────────────────────────────
    def test_personal_credential_can_be_edited_by_its_owner_only(self):
        db = database.SessionLocal()
        db.add(models.VaultPersonalCredential(id="p2", owner_email=OTHER, name="Bank", username="me",
                                              secret_enc=CV._enc("old"), created_at=_iso()))
        db.add(models.VaultPersonalUnlockSession(id="u2", email=OTHER, expires_at=_iso(600), created_at=_iso()))
        db.commit()
        db.close()
        body = {"name": "Bank (joint)", "username": "me", "secret": "", "type": "Password", "note": "with Sam"}
        # Locked: every personal route answers "unlock first" (12/01/2026 - the list
        # used to hand out names, usernames and notes without the password).
        for r in (self._as(OWNER).get("/credvault/personal"), self._as(OWNER).patch("/credvault/personal/p2", json=body),
                  self._as(OWNER).post("/credvault/personal", json=body), self._as(OWNER).delete("/credvault/personal/p2")):
            self.assertEqual(r.status_code, 403)
            self.assertEqual(r.json()["detail"]["code"], "personal_vault_locked")
        db = database.SessionLocal()
        db.add(models.VaultPersonalUnlockSession(id="u1", email=OWNER, expires_at=_iso(600), created_at=_iso()))
        db.commit()
        db.close()
        self.assertEqual(self._as(OWNER).patch("/credvault/personal/p2", json=body).status_code, 404)
        self.assertEqual(self._as(OTHER).patch("/credvault/personal/p2", json=body).status_code, 200)
        self.assertEqual(self._as(OTHER).post("/credvault/personal/p2/reveal").json()["secret"], "old")   # blank keeps it
        rows = self._as(OTHER).get("/credvault/personal").json()
        self.assertEqual((rows[0]["name"], rows[0]["note"]), ("Bank (joint)", "with Sam"))

    # ── Personal Vault encrypted in the browser (Neil, 12/01/2026) ─────────
    @staticmethod
    def _b(n):
        """n random bytes as base64 - the shape the browser sends."""
        return base64.b64encode(os.urandom(n)).decode()

    def _vault(self):
        return {"verifier": self._b(32), "recoveryVerifier": self._b(32),
                "keys": {"v": 1, "iter": 600000, "pwSalt": self._b(16), "pwWrapped": self._b(60),
                         "rkSalt": self._b(16), "rkWrapped": self._b(60)}}

    def _lock(self, who):
        db = database.SessionLocal()
        db.query(models.VaultPersonalUnlockSession).filter_by(email=who).delete()
        db.commit()
        db.close()

    def _personal_rows(self, who):
        db = database.SessionLocal()
        rows = db.query(models.VaultPersonalCredential).filter_by(owner_email=who).all()
        db.close()
        return rows

    def test_an_encrypted_entry_is_never_taken_or_read_without_the_unlock(self):
        v = self._vault()
        r = self._as(OTHER).post("/credvault/personal/lock/setup", json=v)
        self.assertEqual((r.status_code, r.json()["encrypted"]), (200, True), r.text)
        # The verifiers are stored hashed - never as sent, never the bits that unwrap.
        db = database.SessionLocal()
        a = db.get(models.VaultPersonalAuth, OTHER)
        db.close()
        for sent, stored in ((v["verifier"], a.password_hash), (v["recoveryVerifier"], a.recovery_hash)):
            self.assertNotIn(sent, stored)
            self.assertTrue(CV._verify_password(sent, stored))
        # Locked, the status gives the salts but never a wrapped key.
        st = self._as(OTHER).get("/credvault/personal/lock/status").json()
        self.assertEqual((st["encrypted"], st["pwSalt"], st["iter"]), (True, v["keys"]["pwSalt"], 600000))
        self.assertNotIn("pwWrapped", json.dumps(st))
        blob = self._b(90)
        self.assertEqual(self._as(OTHER).post("/credvault/personal", json={"blob": blob}).status_code, 200)
        pid = self._personal_rows(OTHER)[0].id
        # Plaintext beside the blob, or instead of it, is refused.
        self.assertEqual(self._as(OTHER).post("/credvault/personal", json={"name": "Bank", "secret": "x", "blob": blob}).status_code, 400)
        self.assertEqual(self._as(OTHER).post("/credvault/personal", json={"name": "Bank", "secret": "x"}).status_code, 400)
        self._lock(OTHER)
        for r in (self._as(OTHER).get("/credvault/personal"), self._as(OTHER).post("/credvault/personal", json={"blob": blob}),
                  self._as(OTHER).patch(f"/credvault/personal/{pid}", json={"blob": blob}),
                  self._as(OTHER).post(f"/credvault/personal/{pid}/reveal"), self._as(OTHER).get("/credvault/personal/convert")):
            self.assertEqual(r.status_code, 403)
            self.assertEqual(r.json()["detail"]["code"], "personal_vault_locked")
        self.assertEqual(len(self._personal_rows(OTHER)), 1)
        wrong = self._as(OTHER).post("/credvault/personal/lock/verify", json={"verifier": self._b(32)})
        self.assertEqual((wrong.status_code, wrong.json()["detail"]), (400, "Incorrect password"))
        ok = self._as(OTHER).post("/credvault/personal/lock/verify", json={"verifier": v["verifier"]}).json()
        self.assertEqual(ok["pwWrapped"], v["keys"]["pwWrapped"])
        self.assertEqual(self._as(OTHER).get("/credvault/personal").json(), [{"id": pid, "blob": blob, "createdAt": unittest.mock.ANY}])
        self.assertEqual(self._as(OTHER).post(f"/credvault/personal/{pid}/reveal").json(), {"blob": blob})
        self.assertEqual(self._as(OWNER).post(f"/credvault/personal/{pid}/reveal").status_code, 403)   # not unlocked, not theirs
        row = self._personal_rows(OTHER)[0]
        self.assertEqual((row.name, row.username, row.secret_enc, row.note, row.url), ("", "", "", "", ""))

    def _legacy_vault(self, who, password="old-password-123"):
        db = database.SessionLocal()
        db.add(models.VaultPersonalAuth(email=who, password_hash=CV._hash_password(password)))
        for pid, name, secret in (("p1", "Bank", "b4nk-Secret"), ("p2", "Home Wi-Fi", "w1fi-Secret")):
            db.add(models.VaultPersonalCredential(id=f"{pid}-{who}", owner_email=who, name=name, username="me",
                                                  secret_enc=CV._enc(secret), created_at=_iso()))
        db.commit()
        db.close()

    def test_conversion_is_all_or_nothing(self):
        self._legacy_vault(OTHER)
        p1, p2 = f"p1-{OTHER}", f"p2-{OTHER}"
        r = self._as(OTHER).post("/credvault/personal/lock/verify", json={"password": "old-password-123"}).json()
        self.assertEqual((r["encrypted"], r["convert"]), (False, 2))
        src = {e["id"]: e for e in self._as(OTHER).get("/credvault/personal/convert").json()}
        self.assertEqual((src[p1]["name"], src[p1]["secret"]), ("Bank", "b4nk-Secret"))
        v = self._vault()
        good = {p1: self._b(80), p2: self._b(80)}
        for entries, code in (([{"id": p1, "blob": good[p1]}, {"id": p2, "blob": "not base64!"}], 400),
                              ([{"id": p1, "blob": good[p1]}], 409),
                              ([{"id": p1, "blob": good[p1]}, {"id": p2, "blob": good[p2]}, {"id": "p3", "blob": good[p2]}], 409)):
            self.assertEqual(self._as(OTHER).post("/credvault/personal/convert", json={**v, "entries": entries}).status_code, code)
            # Nothing moved: the old rows and the old password stand.
            self.assertTrue(all(r.secret_enc and r.name and not r.blob for r in self._personal_rows(OTHER)))
            self.assertEqual(self._as(OTHER).get("/credvault/personal/lock/status").json()["encrypted"], False)
        entries = [{"id": k, "blob": b} for k, b in good.items()]
        r = self._as(OTHER).post("/credvault/personal/convert", json={**v, "entries": entries})
        self.assertEqual(r.json(), {"ok": True, "converted": 2})
        self.assertEqual({r.id: (r.blob, r.name, r.secret_enc) for r in self._personal_rows(OTHER)},
                         {p1: (good[p1], "", ""), p2: (good[p2], "", "")})
        self.assertEqual(self._as(OTHER).get("/credvault/personal/convert").json(), [])
        self.assertEqual(self._as(OTHER).post("/credvault/personal/convert", json={**v, "entries": entries}).status_code, 409)
        # From now on the old password opens nothing; the verifier does.
        self.assertEqual(self._as(OTHER).post("/credvault/personal/lock/verify", json={"password": "old-password-123"}).status_code, 400)
        self.assertEqual(self._as(OTHER).post("/credvault/personal/lock/verify", json={"verifier": v["verifier"]}).status_code, 200)

    def _reset_code(self, who):
        db = database.SessionLocal()
        cid = str(uuid.uuid4())
        db.add(models.VaultOtpChallenge(id=cid, email=who, purpose="personal_reset", channel="email",
                                        code_hash=CV._hash_otp_code(cid, "123456"), expires_at=_iso(600), created_at=_iso()))
        db.commit()
        db.close()
        return cid

    def test_starting_over_deletes_only_that_persons_entries(self):
        self._legacy_vault(OWNER)                                   # someone else's Personal Vault
        v = self._vault()
        self._as(OTHER).post("/credvault/personal/lock/setup", json=v)
        for _ in range(2):
            self._as(OTHER).post("/credvault/personal", json={"blob": self._b(80)})
        self._lock(OTHER)
        cid = self._reset_code(OTHER)
        # No new vault with it: refused, and the code is not used up.
        self.assertEqual(self._as(OTHER).post("/credvault/personal/lock/reset", json={"challengeId": cid, "code": "123456",
                                                                                       "newPassword": "a-new-password-1"}).status_code, 400)
        self.assertEqual(len(self._personal_rows(OTHER)), 2)
        fresh = self._vault()
        r = self._as(OTHER).post("/credvault/personal/lock/reset", json={"challengeId": cid, "code": "123456", **fresh})
        self.assertEqual((r.status_code, r.json()["encrypted"]), (200, True), r.text)
        self.assertEqual(self._personal_rows(OTHER), [])
        self.assertEqual(len(self._personal_rows(OWNER)), 2)
        self.assertEqual(self._as(OTHER).post("/credvault/personal/lock/verify", json={"verifier": v["verifier"]}).status_code, 400)
        self.assertEqual(self._as(OTHER).post("/credvault/personal/lock/verify", json={"verifier": fresh["verifier"]}).status_code, 200)

    def test_the_recovery_key_sets_a_new_password_and_keeps_every_entry(self):
        v = self._vault()
        self._as(OTHER).post("/credvault/personal/lock/setup", json=v)
        self._as(OTHER).post("/credvault/personal", json={"blob": self._b(80)})
        self._lock(OTHER)
        self.assertEqual(self._as(OTHER).post("/credvault/personal/lock/recover", json={"recoveryVerifier": self._b(32)}).status_code, 400)
        got = self._as(OTHER).post("/credvault/personal/lock/recover", json={"recoveryVerifier": v["recoveryVerifier"]}).json()
        self.assertEqual(got, {"rkWrapped": v["keys"]["rkWrapped"]})
        self.assertEqual(self._as(OTHER).get("/credvault/personal").status_code, 403)   # asking does not unlock
        new = {"verifier": self._b(32), "pwSalt": self._b(16), "pwWrapped": self._b(60)}
        r = self._as(OTHER).post("/credvault/personal/lock/recover", json={"recoveryVerifier": v["recoveryVerifier"], **new})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(len(self._as(OTHER).get("/credvault/personal").json()), 1)
        self.assertEqual(self._as(OTHER).post("/credvault/personal/lock/verify", json={"verifier": v["verifier"]}).status_code, 400)
        ok = self._as(OTHER).post("/credvault/personal/lock/verify", json={"verifier": new["verifier"]}).json()
        self.assertEqual(ok["pwWrapped"], new["pwWrapped"])

    def test_a_passkey_unlocks_only_with_its_verifier_and_goes_when_the_vault_starts_over(self):
        v = self._vault()
        self._as(OTHER).post("/credvault/personal/lock/setup", json=v)
        cid = "AbC-_" + "x" * 20
        pk = {"id": cid, "salt": self._b(32), "wrapped": self._b(60), "verifier": self._b(32), "label": "Windows"}
        # Adding one takes the password's verifier - a session alone cannot plant a passkey.
        self.assertEqual(self._as(OTHER).post("/credvault/personal/lock/passkeys", json={**pk, "pwVerifier": self._b(32)}).status_code, 400)
        self.assertEqual(self._as(OTHER).post("/credvault/personal/lock/passkeys", json={**pk, "pwVerifier": v["verifier"]}).status_code, 200)
        self._lock(OTHER)
        st = self._as(OTHER).get("/credvault/personal/lock/status").json()
        self.assertEqual([(p["id"], p["salt"], p["label"]) for p in st["passkeys"]], [(cid, pk["salt"], "Windows")])
        self.assertNotIn(pk["wrapped"], json.dumps(st))
        for wrong in ({"id": cid, "verifier": self._b(32)}, {"id": "nope", "verifier": pk["verifier"]}):
            self.assertEqual(self._as(OTHER).post("/credvault/personal/lock/passkey", json=wrong).status_code, 400)
        self.assertEqual(self._as(OTHER).get("/credvault/personal").status_code, 403)
        ok = self._as(OTHER).post("/credvault/personal/lock/passkey", json={"id": cid, "verifier": pk["verifier"]}).json()
        self.assertEqual((ok["pkWrapped"], ok["encrypted"]), (pk["wrapped"], True))
        self.assertEqual(self._as(OTHER).get("/credvault/personal").status_code, 200)
        self.assertNotEqual(self._as(OTHER).get("/credvault/personal/lock/status").json()["passkeys"][0]["lastUsed"], "")
        self.assertEqual(self._as(OWNER).post("/credvault/personal/lock/passkey", json={"id": cid, "verifier": pk["verifier"]}).status_code, 400)
        # A new password through the recovery key drops every passkey - one
        # planted by whoever knew the old password must not outlive the reset.
        new = {"verifier": self._b(32), "pwSalt": self._b(16), "pwWrapped": self._b(60)}
        self._as(OTHER).post("/credvault/personal/lock/recover", json={"recoveryVerifier": v["recoveryVerifier"], **new})
        self.assertEqual(self._as(OTHER).get("/credvault/personal/lock/status").json()["passkeys"], [])
        self.assertEqual(self._as(OTHER).post("/credvault/personal/lock/passkey", json={"id": cid, "verifier": pk["verifier"]}).status_code, 400)
        # Starting over makes a new vault key: every passkey goes with the old one.
        self._as(OTHER).post("/credvault/personal/lock/passkeys", json={**pk, "pwVerifier": new["verifier"]})
        self._lock(OTHER)
        self._as(OTHER).post("/credvault/personal/lock/reset", json={"challengeId": self._reset_code(OTHER), "code": "123456", **self._vault()})
        self.assertEqual(self._as(OTHER).get("/credvault/personal/lock/status").json()["passkeys"], [])
        self.assertEqual(self._as(OTHER).post("/credvault/personal/lock/passkey", json={"id": cid, "verifier": pk["verifier"]}).status_code, 400)

    def test_removing_a_passkey_needs_the_vault_open(self):
        v = self._vault()
        self._as(OTHER).post("/credvault/personal/lock/setup", json=v)
        cid = "Zz" * 12
        self._as(OTHER).post("/credvault/personal/lock/passkeys", json={"id": cid, "salt": self._b(32), "wrapped": self._b(60),
                                                                        "verifier": self._b(32), "pwVerifier": v["verifier"]})
        self._lock(OTHER)
        self.assertEqual(self._as(OTHER).delete(f"/credvault/personal/lock/passkeys/{cid}").status_code, 403)
        self._as(OTHER).post("/credvault/personal/lock/verify", json={"verifier": v["verifier"]})
        self.assertEqual(self._as(OTHER).delete(f"/credvault/personal/lock/passkeys/{cid}").status_code, 200)
        self.assertEqual(self._as(OTHER).get("/credvault/personal/lock/status").json()["passkeys"], [])

    # ── daily reminders ────────────────────────────────────────────────────
    def test_expiry_alerts_3_1_0_days_before_then_weekly_to_owner_backup_and_head(self):
        # 11/13/2026: 3 days, 1 day, the day, then weekly while expired - owner, backup owner, department head.
        db = database.SessionLocal()
        db.query(models.HrDepartment).delete()
        db.add(models.HrDepartment(id="dA", company_id=CO_A, name="Accounting", lead_email=PEER, backup_email=""))
        db.commit()
        cid = self._create()
        c = db.get(models.VaultCredential, cid)
        for ago, alerts in ((85, 0), (87, 1), (88, 0), (89, 1), (90, 1)):
            c.rotated_at = (datetime.now(timezone.utc) - timedelta(days=ago)).isoformat()
            db.query(models.NexusNotification).filter(models.NexusNotification.type == "vault_expiry").delete()
            db.commit()
            self.assertEqual(CV.rotation_reminders(db), alerts, f"{ago} days after the last change")
        self.assertEqual(CV.rotation_reminders(db), 0)                                   # same day: once
        bells = db.query(models.NexusNotification).filter(models.NexusNotification.type == "vault_expiry").all()
        self.assertEqual({b.recipient for b in bells}, {OWNER, BACKUP, PEER})
        self.assertIn("expires today", bells[0].body)
        self.assertEqual(json.loads(bells[0].action), {"view": "credvault", "sub": f"cred-{cid}"})
        c.rotated_at = (datetime.now(timezone.utc) - timedelta(days=95)).isoformat()   # expired 5 days ago
        db.commit()
        self.assertEqual(CV.rotation_reminders(db), 1)
        self.assertEqual(CV.rotation_reminders(db), 0)                                   # weekly, not daily
        # A new password moves the rotation on: nothing more to say.
        self.assertEqual(self._as(OWNER).patch(f"/credvault/credentials/{cid}", json={"name": "Stripe", "dept": "Accounting", "secret": "N3w-Rotated-Value!"}).status_code, 200)
        db.query(models.NexusNotification).filter(models.NexusNotification.type == "vault_expired").delete()
        db.commit()
        self.assertEqual(CV.rotation_reminders(db), 0)
        db.query(models.HrDepartment).delete()
        db.commit()
        db.close()

    def test_bells_carry_where_to_open(self):
        cid = self._create(tier="Critical")
        self._as(OTHER).post(f"/credvault/credentials/{cid}/request", json={})
        db = database.SessionLocal()
        ask = db.query(models.NexusNotification).filter(models.NexusNotification.recipient == OWNER).first()
        self.assertEqual(json.loads(ask.action), {"view": "credvault", "sub": "approvals"})
        db.close()

    # ── review fixes (Oct 14 2026) ─────────────────────────────────────────
    def test_links_must_be_http(self):
        r = self._as(OWNER).post("/credvault/credentials", json={"name": "Evil", "dept": "Accounting", "secret": "x-Long-Secret-1!", "url": "javascript:alert(1)"})
        self.assertEqual(r.status_code, 400)
        cid = self._create(url="https://ok.example.com")
        body = {"name": "Stripe", "dept": "Accounting", "type": "Password", "username": "pay@x.com", "secret": "", "tier": "Standard",
                "backupOwner": BACKUP, "url": "data:text/html,hi"}
        self.assertEqual(self._as(OWNER).patch(f"/credvault/credentials/{cid}", json=body).status_code, 400)
        self._as(OWNER).post("/credvault/import", json={"rows": [{"name": "Imp", "department": "Accounting", "secret": "s3cret-Long-1!", "url": "javascript:void(0)"}]})
        row = [c for c in self._as(OWNER).get("/credvault/credentials").json() if c["name"] == "Imp"][0]
        self.assertEqual(row["url"], "")

    def test_rows_you_cannot_open_carry_no_health_facts(self):
        cid = self._create()
        db = database.SessionLocal()
        db.get(models.VaultCredential, cid).strength = "weak"     # an older login - new weak ones are refused
        db.commit()
        db.close()
        row = [c for c in self._as(OTHER).get("/credvault/credentials").json() if c["id"] == cid][0]
        self.assertEqual((row["strength"], row["reused"], row["rotatedAt"], row["rotatedDays"], row["expiresInDays"], row["hasPrevious"]),
                         ("", False, "", 0, None, False))
        row = [c for c in self._as(PEER).get("/credvault/credentials").json() if c["id"] == cid][0]
        self.assertEqual(row["strength"], "weak")

    def test_backup_owner_decides_requests_too(self):
        cid = self._create(tier="Critical")
        self._as(OTHER).post(f"/credvault/credentials/{cid}/request", json={})
        reqs = self._as(BACKUP).get("/credvault/requests").json()
        self.assertEqual(len(reqs), 1)
        self._otp(PEER)
        self._otp(BACKUP)
        self.assertEqual(self._as(PEER).post(f"/credvault/requests/{reqs[0]['id']}/approve").status_code, 403)
        self.assertEqual(self._as(BACKUP).post(f"/credvault/requests/{reqs[0]['id']}/approve").status_code, 200)

    def test_share_only_with_people_in_nexus(self):
        cid = self._create()
        self._otp(OWNER)
        r = self._as(OWNER).post(f"/credvault/credentials/{cid}/share",
                                 json={"recipientEmail": "olivia@greensglobal.com", "durationMs": 3600000, "durationLabel": "1 Hour"})
        self.assertEqual(r.status_code, 400)

    def test_a_department_named_personal_is_not_mistaken_for_the_personal_vault(self):
        self._create(who=ADMIN, name="Shared Thing", dept="Personal")   # 12/08/2026: not the filer's own department, so an administrator files it
        # Oct 29 2026: the log is scoped (own actions + what you manage), so an
        # admin is the seat that sees every company row - the point here is only
        # that a department called Personal is not treated as the Personal Vault.
        self.assertIn("Shared Thing", [e["cred"] for e in self._logs(ADMIN)])

    def test_an_admin_behind_a_company_wall_cannot_decide_another_companys_request(self):
        far = self._create(name="Far", who=FAR, backupOwner="", tier="Critical")
        db = database.SessionLocal()
        db.add(models.NexusEmployee(id="e-zed", first_name="Zed", last_name="B", work_email="zed.b" + D, company=CO_B,
                                    department="Operations", status="active", deleted_at=""))
        db.add(models.NexusGroupMember(group_id="g-vault", email="zed.b" + D))
        # A populated Global Admins group: level alone no longer sees across the wall.
        db.add(models.NexusGroup(id="g-ga", name="Global Admins", allowed_modules="", is_global_admin=1))
        db.add(models.NexusGroupMember(group_id="g-ga", email=FAR))
        db.commit()
        db.close()
        cache.module_grants.invalidate()
        self.assertEqual(self._as("zed.b" + D).post(f"/credvault/credentials/{far}/request", json={}).status_code, 200)
        self._arm_walls()
        self.assertEqual(self._as(ADMIN).get("/credvault/requests").json(), [])
        rid = self._as(FAR).get("/credvault/requests").json()[0]["id"]
        self._otp(ADMIN)
        self._otp(FAR)
        self.assertEqual(self._as(ADMIN).post(f"/credvault/requests/{rid}/approve").status_code, 404)
        self.assertEqual(self._as(ADMIN).post(f"/credvault/requests/{rid}/deny").status_code, 404)
        self.assertEqual(self._as(FAR).post(f"/credvault/requests/{rid}/approve").status_code, 200)

    # ── company walls ──────────────────────────────────────────────────────
    def test_company_walls_keep_a_credential_on_its_owners_side(self):
        near = self._create(name="Near")
        far = self._create(name="Far", who=FAR, backupOwner="")
        self._arm_walls()
        self.assertEqual([c["name"] for c in self._as(OWNER).get("/credvault/credentials").json()], ["Near"])
        self.assertEqual([c["name"] for c in self._as(FAR).get("/credvault/credentials").json()], ["Far"])
        # Neil, 11/02/2026: an Administrator is company-walled; only a Super Administrator passes the walls.
        self.assertEqual({c["name"] for c in self._as(ADMIN).get("/credvault/credentials").json()}, {"Near"})
        self._otp(OWNER)
        self.assertEqual(self._as(OWNER).post(f"/credvault/credentials/{far}/reveal").status_code, 404)
        self.assertEqual(self._as(OWNER).post(f"/credvault/credentials/{near}/reveal").status_code, 200)
        # The log follows the credential: Fay's "Created" row is not Olive's to see.
        self.assertNotIn("Far", [e["cred"] for e in self._logs(OWNER)])
        self.assertIn("Far", [e["cred"] for e in self._logs(FAR)])
        self.assertNotIn("Far", [e["cred"] for e in self._logs(ADMIN)])   # Company A's Administrator

    # ── 11/13/2026 feedback ───────────────────────────────────────────────
    def test_whoever_trashed_it_cannot_also_erase_it_when_another_owner_can_check(self):
        cid = self._create()                       # OWNER owns it, BACKUP is the backup owner
        self.assertEqual(self._as(OWNER).delete(f"/credvault/credentials/{cid}").status_code, 200)
        bells = [n for n in self._bells(BACKUP) if n.title == "Passwords - Moved to the Trash"]
        self.assertEqual(len(bells), 1)
        self.assertIn("Delete Permanently to confirm", bells[0].body)
        r = self._as(OWNER).delete(f"/credvault/credentials/{cid}/permanent")
        self.assertEqual(r.status_code, 403, r.text)
        self.assertIn("second person", r.json()["detail"])
        self.assertEqual(self._as(BACKUP).delete(f"/credvault/credentials/{cid}/permanent").status_code, 200)
        self.assertIsNone(self._get(cid))
        self.assertTrue(any(l["action"] == "Deleted Permanently" for l in self._logs(ADMIN)))

    def test_a_sole_owner_erases_their_own_after_the_trash(self):
        cid = self._create(backupOwner="")
        self._as(OWNER).delete(f"/credvault/credentials/{cid}")
        self.assertEqual(self._as(OWNER).delete(f"/credvault/credentials/{cid}/permanent").status_code, 200)

    def test_bulk_trash_tells_the_other_owner_too(self):
        cid = self._create()
        self.assertEqual(self._as(OWNER).post("/credvault/credentials/bulk-delete", json={"ids": [cid]}).json()["deleted"], 1)
        self.assertEqual(len([n for n in self._bells(BACKUP) if n.title == "Passwords - Moved to the Trash"]), 1)
        self.assertEqual(self._as(OWNER).delete(f"/credvault/credentials/{cid}/permanent").status_code, 403)

    def test_a_login_can_belong_to_one_location(self):
        db = database.SessionLocal()
        db.query(models.HrCompanyWorkSite).delete()
        db.query(models.HrWorkSite).delete()
        db.add(models.HrWorkSite(id="site-1", name="Fresno Storage"))
        db.add(models.HrCompanyWorkSite(id=f"{CO_A}:site-1", company_id=CO_A, site_id="site-1"))
        db.commit()
        db.close()
        self.assertEqual(self._as(OWNER).post("/credvault/credentials", json={"name": "Gate", "dept": "Accounting", "secret": "x-Y-z-123456!", "siteId": "nope"}).status_code, 400)
        cid = self._create(siteId="site-1")
        row = next(c for c in self._as(OWNER).get("/credvault/credentials").json() if c["id"] == cid)
        self.assertEqual(row["siteId"], "site-1")
        opts = self._as(OWNER).get("/credvault/audience-options").json()
        self.assertEqual([s["name"] for s in opts["sites"]], ["Fresno Storage"])
        # An edit without siteId keeps it; "" clears it, and the log says so.
        self.assertEqual(self._as(OWNER).patch(f"/credvault/credentials/{cid}", json={"name": "Stripe", "dept": "Accounting"}).status_code, 200)
        self.assertEqual(self._cred(cid).site_id, "site-1")
        self.assertEqual(self._as(OWNER).patch(f"/credvault/credentials/{cid}", json={"name": "Stripe", "dept": "Accounting", "siteId": ""}).status_code, 200)
        self.assertEqual(self._cred(cid).site_id, "")

    def test_access_groups_carry_the_departments_of_their_people(self):
        groups = {g["id"]: g for g in self._as(OWNER).get("/credvault/audience-options").json()["groups"]}
        # g-vault holds Accounting and Operations people (FAR's Accounting is in company B - still a department name).
        self.assertEqual(groups["g-vault"]["departments"], ["Accounting", "Operations"])

    def test_own_department_opens_without_the_code_other_departments_and_critical_still_ask(self):
        cid = self._create(audiences=[{"kind": "department", "value": "Accounting", "level": "open"},
                                      {"kind": "person", "value": OTHER, "level": "open"}])
        rows = {c["id"]: c for c in self._as(PEER).get("/credvault/credentials").json()}
        self.assertTrue(rows[cid]["homeDept"])
        # PEER is in Accounting, like the login: no code needed, and the log says so.
        r = self._as(PEER).post(f"/credvault/credentials/{cid}/reveal")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["secret"], "Corr3ct-Horse-Battery!")
        logged = [l for l in self._logs(ADMIN) if l["action"] == "Revealed"]
        self.assertIn("own department", json.dumps(logged[0]))
        # OTHER (Operations) may open it too, but from another department: the code first.
        self.assertFalse({c["id"]: c for c in self._as(OTHER).get("/credvault/credentials").json()}[cid]["homeDept"])
        r = self._as(OTHER).post(f"/credvault/credentials/{cid}/reveal")
        self.assertEqual(r.status_code, 403, r.text)
        self.assertEqual(r.json()["detail"]["code"], "vault_otp_required")
        self._otp(OTHER)
        self.assertEqual(self._as(OTHER).post(f"/credvault/credentials/{cid}/reveal").status_code, 200)
        # Critical: the code always, even for the owner in the same department.
        crit = self._create(name="Bank", tier="Critical")
        self.assertFalse({c["id"]: c for c in self._as(OWNER).get("/credvault/credentials").json()}[crit]["homeDept"])
        r = self._as(OWNER).post(f"/credvault/credentials/{crit}/reveal")
        self.assertEqual(r.status_code, 403, r.text)
        self.assertEqual(r.json()["detail"]["code"], "vault_otp_required")

    def test_department_head_comes_from_the_logins_own_company(self):
        db = database.SessionLocal()
        db.query(models.HrDepartment).delete()
        # OWNER works at company A, where they are the backup head; the login is company B's.
        db.add(models.HrDepartment(id="dA", company_id=CO_A, name="Accounting", lead_email="", backup_email=OWNER))
        db.add(models.HrDepartment(id="dB", company_id=CO_B, name="Accounting", lead_email=FAR, backup_email=PEER))
        db.commit()
        db.close()
        # Filed by an administrator (12/08/2026: OWNER may file only under company A's Accounting);
        # ADMIN works at company A too, so the heads still must not come from the owner's company.
        cid = self._create(who=ADMIN, companyId=CO_B, backupOwner="")
        acc = self._as(OWNER).get(f"/credvault/credentials/{cid}/access").json()
        self.assertEqual(acc["heads"], sorted([FAR, PEER]))
        self.assertEqual(acc["headRoles"], {FAR: "Department Head", PEER: "Backup Head"})
        db = database.SessionLocal()
        db.query(models.HrDepartment).delete()
        db.commit()
        db.close()

    def test_no_grant_no_vault(self):
        self.assertEqual(self._as(NOGRANT).get("/credvault/credentials").status_code, 403)

    # ── the 12/01/2026 pass ────────────────────────────────────────────────
    def test_act_as_is_refused_everywhere_in_passwords(self):
        from fastapi import HTTPException
        import approvals_inbox
        with self.assertRaises(HTTPException) as e:
            CV._not_acting({"email": OTHER, "level": 1, "acting_as": OTHER, "real_email": ADMIN})
        self.assertEqual(e.exception.status_code, 403)
        CV._not_acting({"email": OTHER, "level": 1})                       # an ordinary session passes
        cid = self._create(tier="Critical")
        self._as(OTHER).post(f"/credvault/credentials/{cid}/request", json={})
        db = database.SessionLocal()
        try:
            acting = {"email": OWNER, "level": 1, "role": "employee", "acting_as": OWNER, "real_email": ADMIN}
            self.assertEqual(approvals_inbox._credvault_requests(db, acting, {}), [])
        finally:
            db.close()

    def test_the_request_length_is_worded_by_the_server(self):
        cid = self._create(tier="Critical")
        self._as(OTHER).post(f"/credvault/credentials/{cid}/request",
                             json={"durationMs": 180 * 86400000, "durationLabel": "1 Hour"})
        req = self._as(OWNER).get("/credvault/requests").json()[0]
        self.assertEqual(req["duration"], "180 Days")
        self.assertEqual(CV.duration_label(3600000), "1 Hour")
        self.assertEqual(CV.duration_label(30 * 3600000), "1 Day 6 Hours")
        self.assertTrue(all("1 Hour" not in b.body for b in self._bells(OWNER)))

    def test_approve_refuses_a_login_in_the_trash(self):
        cid = self._create(tier="Critical")
        self._as(OTHER).post(f"/credvault/credentials/{cid}/request", json={})
        rid = self._as(OWNER).get("/credvault/requests").json()[0]["id"]
        self.assertEqual(self._as(OWNER).delete(f"/credvault/credentials/{cid}").status_code, 200)
        self._otp(OWNER)
        self.assertEqual(self._as(OWNER).post(f"/credvault/requests/{rid}/approve").status_code, 400)

    def test_a_code_gets_five_tries_counting_the_right_one(self):
        db = database.SessionLocal()
        db.add(models.VaultOtpChallenge(id="ch1", email=OTHER, purpose="reveal_share", channel="email", target=OTHER,
                                        code_hash=CV._hash_otp_code("ch1", "123456"), attempts=0, consumed_at="",
                                        expires_at=_iso(600), created_at=_iso()))
        db.commit()
        db.close()
        for _ in range(5):
            r = self._as(OTHER).post("/credvault/otp/verify", json={"challengeId": "ch1", "code": "000000"})
            self.assertEqual(r.status_code, 400)
        r = self._as(OTHER).post("/credvault/otp/verify", json={"challengeId": "ch1", "code": "123456"})
        self.assertEqual(r.status_code, 429)                 # the right code after five misses is still refused

    def test_codes_are_capped_at_ten_an_hour(self):
        db = database.SessionLocal()
        for i in range(10):
            db.add(models.VaultOtpChallenge(id=f"cap{i}", email=OTHER, purpose="reveal_share", channel="email", target=OTHER,
                                            code_hash="x", attempts=0, consumed_at="u",
                                            expires_at=_iso(600), created_at=_iso(-120 - i)))
        db.commit()
        db.close()
        self.assertEqual(self._as(OTHER).post("/credvault/otp/request", json={"channel": "email"}).status_code, 429)

    def test_copied_is_logged_only_by_someone_who_can_open_it(self):
        cid = self._create(tier="Critical")
        self.assertEqual(self._as(OTHER).post(f"/credvault/credentials/{cid}/copied").status_code, 403)
        self.assertEqual(self._as(OWNER).post(f"/credvault/credentials/{cid}/copied").status_code, 200)

    def test_a_guest_sees_only_the_logins_open_to_them(self):
        cid = self._create(tier="Critical")
        db = database.SessionLocal()
        try:
            staff = CV.list_credentials(user={"email": OTHER, "level": 1}, db=db)
            guest = CV.list_credentials(user={"email": OTHER, "level": 1, "external": True}, db=db)
        finally:
            db.close()
        self.assertEqual([c["id"] for c in staff], [cid])            # staff still see it to ask for it
        self.assertEqual(guest, [])

    def test_purge_ends_what_hung_off_the_login(self):
        cid = self._create(tier="Critical")
        self._as(OTHER).post(f"/credvault/credentials/{cid}/request", json={})
        self._as(OWNER).delete(f"/credvault/credentials/{cid}")
        self.assertEqual(self._as(BACKUP).delete(f"/credvault/credentials/{cid}/permanent").status_code, 200)
        self.assertEqual(self._as(OWNER).get("/credvault/requests").json(), [])
        db = database.SessionLocal()
        try:
            self.assertEqual(db.query(models.VaultCredentialAudience).filter_by(cred_id=cid).count(), 0)
        finally:
            db.close()

    def test_every_edit_is_logged_and_each_bulk_removal_too(self):
        cid = self._create(url="https://a.example.com", note="old hint")
        body = {"name": "Stripe", "dept": "Accounting", "type": "Password", "username": "pay@x.com", "secret": "",
                "tier": "Standard", "backupOwner": BACKUP, "url": "https://b.example.com", "note": "new hint",
                "rotationMax": 180, "expiresAt": "2027-03-01"}
        self.assertEqual(self._as(OWNER).patch(f"/credvault/credentials/{cid}", json=body).status_code, 200)
        logs = self._as(OWNER).get(f"/credvault/logs?credId={cid}").json()
        edit = next(e for e in logs if e["action"] == "Edited")
        fields = {d["field"]: d for d in edit["detail"]}
        self.assertEqual(fields["Link"]["to"], "https://b.example.com")
        self.assertEqual(fields["Notes"], {"field": "Notes", "from": "", "to": "Changed"})   # never the words
        self.assertEqual(fields["Rotate Every"]["to"], "180 Days")
        self.assertEqual(fields["Expires"]["to"], "03/01/2027")
        other = self._create(name="Bank")
        self.assertEqual(self._as(OWNER).post("/credvault/credentials/bulk-delete", json={"ids": [cid, other]}).json(), {"deleted": 2})
        for x in (cid, other):
            self.assertTrue(any(e["action"] == "Removed" for e in self._as(OWNER).get(f"/credvault/logs?credId={x}").json()))

    def test_backup_owner_must_be_in_nexus_people(self):
        r = self._as(OWNER).post("/credvault/credentials", json={"name": "X", "dept": "Accounting", "secret": "Corr3ct-Horse-Battery!",
                                                                  "backupOwner": "stranger@example.com"})
        self.assertEqual(r.status_code, 400)

    def test_login_notes_never_reach_the_audit_log_and_share_links_stay_out_of_the_trip_log(self):
        import audit_capture
        from middleware_hardening import RequestRateLimit
        self.assertTrue(audit_capture._redact_reason("vault_credentials", "note"))
        self.assertEqual(RequestRateLimit._log_path("/vault-share/abcdef123"), "/vault-share/<token>")


if __name__ == "__main__":
    unittest.main()
