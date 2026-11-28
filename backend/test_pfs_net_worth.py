"""Net worth across the statement files (Neil, 11/28/2026) - the rules as tests.

Pins:
  * the roll-up is inside the PFS wall (the "pfs" grant; an administrator's
    role does not open it);
  * a FIGURE only for a file the caller is given AND has opened with a code
    in this browser session; a locked file shows its name and nothing else;
    a file the caller is not given is absent;
  * it reads kept statements only - the latest by as-of date, the change
    since the one dated before it, what it is made of as printed, and the
    hand-kept values gone stale;
  * the family total adds only the files a person marks, and there is NO
    total while a marked file is locked or has no statement;
  * every file read is in the PFS access log, and the audit log says who
    looked - never a figure.

Runs on its own temporary database:

    python -m pytest test_pfs_net_worth.py
"""
import json
import os
import tempfile
import unittest
import uuid

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")
os.environ.setdefault("NEXUS_RATE_LIMIT", "off")

from fastapi.testclient import TestClient  # noqa: E402

import auth  # noqa: E402
import cache  # noqa: E402
import database  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402
import pfs_net_worth as nw  # noqa: E402
from routers import accounting, pfs_access  # noqa: E402

OWNER = "owner.nw.test@greensglobal.com"
EDITOR = "editor.nw.test@greensglobal.com"
VIEWER = "viewer.nw.test@greensglobal.com"       # limited to the first file
OUTSIDER = "admin.nw.test@greensglobal.com"       # administrator, no pfs grant
TAB_A = {"X-Pfs-Session": "tab-a"}
TAB_B = {"X-Pfs-Session": "tab-b"}


def _as(email):
    os.environ["NEXUS_DEV_EMAIL"] = email


def payload(as_of, assets, liabilities, hand=()):
    """A kept statement, the shape routers/pfs.compute returns (the parts read)."""
    return {
        "asOf": as_of, "totals": {"assets": assets, "liabilities": liabilities, "netWorth": assets - liabilities},
        "summary": {"assets": [{"label": "Bank Accounts", "amount": 100000}, {"label": "Real Estate (fair market value)", "amount": assets - 100000},
                               {"label": "Vehicles", "amount": 0}],
                    "liabilities": [{"label": "Real Estate Loans", "amount": liabilities}]},
        "assets": [{"key": "other_holding", "label": "Other Holdings", "rows": [{"label": n, "source": "manual", "asOf": d} for n, d in hand]},
                   {"key": "bank", "label": "Bank Accounts", "rows": [{"label": "Operating", "source": "ledger", "asOf": as_of}]}],
        "liabilities": [], "realEstate": [],
    }


class NetWorthTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        actual = database.engine.url.database or ""
        assert os.path.abspath(actual) == os.path.abspath(_tmp_db.name), actual
        models.Base.metadata.create_all(bind=database.engine)

    def setUp(self):
        self.client = TestClient(main.app)
        self._skip, auth.SKIP_AUTH = auth.SKIP_AUTH, True
        self._lock, pfs_access.LOCK_ENABLED = pfs_access.LOCK_ENABLED, True
        db = database.SessionLocal()
        try:
            for t in (models.PfsAccessChallenge, models.PfsAccessLog, models.PfsLine, models.PfsStatement, models.PfsProfile,
                      models.NexusGroupMember, models.NexusGroup, models.NexusRole, models.NexusAccessScope, models.AuditLog):
                db.query(t).delete()
            db.query(models.NexusSetting).filter(models.NexusSetting.key == nw.SETTING_KEY).delete()
            db.add(models.NexusGroup(id="grp-nw-ed", name="grp-nw-ed", allowed_modules="pfs:editor"))
            db.add(models.NexusGroupMember(group_id="grp-nw-ed", email=EDITOR))
            db.add(models.NexusGroup(id="grp-nw-vw", name="grp-nw-vw", allowed_modules="pfs:viewer"))
            db.add(models.NexusGroupMember(group_id="grp-nw-vw", email=VIEWER))
            db.add(models.NexusRole(email=OWNER, role="owner"))
            db.add(models.NexusRole(email=OUTSIDER, role="administrator"))
            db.commit()
        finally:
            db.close()
        cache.module_grants.invalidate()
        getattr(auth, "_role_cache", {}).clear()
        self._get = accounting._acct_get

        async def fake_get(path, params):
            raise AssertionError("the roll-up never reads the ledger")
        # The editor makes two files in tab A, which opens them there (pfs_access.grant_now).
        _as(EDITOR)
        self.joint = self.client.post("/pfs/profiles", headers=TAB_A, json={"name": "Asha and Ravi Greene", "kind": "joint"}).json()["id"]
        self.trust = self.client.post("/pfs/profiles", headers=TAB_A, json={"name": "Greene Family Trust", "kind": "trust"}).json()["id"]
        accounting._acct_get = fake_get
        db = database.SessionLocal()
        try:
            # The viewer is given the joint file only.
            db.add(models.NexusAccessScope(id=str(uuid.uuid4()), email=VIEWER, module_id="pfs", scope_type="pfs_file", scope_id=self.joint,
                                           created_by=OWNER, created_at="2026-11-01T00:00:00+00:00"))
            for as_of, at, assets, liab, hand in (
                    ("2026-06-30", "2026-07-02T10:00:00+00:00", 5000000, 2000000, ()),
                    ("2026-09-30", "2026-10-02T10:00:00+00:00", 5600000, 2100000, (("Fund IV interest", "2026-06-30"),)),
                    # The same date kept twice: the one produced last is the latest.
                    ("2026-09-30", "2026-10-05T10:00:00+00:00", 5700000, 2100000,
                     (("Fund IV interest", "2026-06-30"), ("Art", "2024-01-15"), ("Watch", ""))),
            ):
                db.add(models.PfsStatement(id=str(uuid.uuid4()), profile_id=self.joint, as_of=as_of, payload=payload(as_of, assets, liab, hand),
                                           generated_by=EDITOR, generated_at=at))
            db.commit()
        finally:
            db.close()

    def tearDown(self):
        accounting._acct_get = self._get
        auth.SKIP_AUTH = self._skip
        pfs_access.LOCK_ENABLED = self._lock

    def get(self, headers=TAB_A):
        return self.client.get("/pfs/net-worth", headers=headers)

    def test_figures_only_for_an_open_file(self):
        _as(OUTSIDER)
        self.assertEqual(self.get().status_code, 403)                  # an administrator's role does not open it
        _as(EDITOR)
        body = self.get().json()
        files = {f["name"]: f for f in body["files"]}
        self.assertEqual(list(files), ["Asha and Ravi Greene", "Greene Family Trust"])
        j = files["Asha and Ravi Greene"]
        self.assertEqual((j["locked"], j["kept"]), (False, 3))
        self.assertEqual({k: j["latest"][k] for k in ("asOf", "keptAt", "assets", "liabilities", "netWorth")},
                         {"asOf": "2026-09-30", "keptAt": "2026-10-05T10:00:00+00:00", "assets": 5700000.0, "liabilities": 2100000.0, "netWorth": 3600000.0})
        # Made of the statement's own summary lines, as printed (a zero line left out).
        self.assertEqual(j["latest"]["madeOf"], [{"label": "Bank Accounts", "amount": 100000.0}, {"label": "Real Estate (fair market value)", "amount": 5600000.0}])
        self.assertEqual(j["latest"]["owed"], [{"label": "Real Estate Loans", "amount": 2100000.0}])
        # Against the statement dated BEFORE it, not the other one kept for the same day.
        self.assertEqual(j["change"], {"since": "2026-06-30", "netWorth": 600000.0, "assets": 700000.0, "liabilities": 100000.0})
        # Three hand-kept values: one valued over a year before the statement, one with no date.
        self.assertEqual(j["latest"]["byHand"], {"lines": 3, "stale": 2, "oldest": "2024-01-15"})
        # A file with nothing kept says so - no figure is made up.
        t = files["Greene Family Trust"]
        self.assertEqual((t["locked"], t["kept"], t["latest"], t["change"]), (False, 0, None, None))
        # Another browser session has neither file open: names, and nothing else.
        locked = self.get(TAB_B).json()["files"]
        self.assertEqual([(f["name"], f["locked"], f["latest"], f["change"], f["kept"]) for f in locked],
                         [("Asha and Ravi Greene", True, None, None, None), ("Greene Family Trust", True, None, None, None)])

    def test_a_person_sees_only_the_files_they_are_given(self):
        _as(VIEWER)
        body = self.get().json()
        self.assertEqual([(f["name"], f["locked"]) for f in body["files"]], [("Asha and Ravi Greene", True)])    # given, not open: no figure
        self.assertNotIn("Greene Family Trust", json.dumps(body))
        self.assertEqual(self.client.put("/pfs/net-worth/family", headers=TAB_A, json={"ids": [self.joint]}).status_code, 403)   # viewers do not set it

    def test_the_family_total_is_only_what_was_marked_and_never_partial(self):
        _as(EDITOR)
        self.assertEqual(self.get().json()["family"]["why"], "No file is marked for the family total.")
        r = self.client.put("/pfs/net-worth/family", headers=TAB_A, json={"ids": [self.joint, "nope"]})
        self.assertEqual(r.status_code, 404)
        self.assertEqual(self.client.put("/pfs/net-worth/family", headers=TAB_A, json={"ids": [self.joint]}).status_code, 200)
        fam = self.get().json()["family"]
        self.assertEqual({k: fam[k] for k in ("files", "ready", "assets", "liabilities", "netWorth", "oldestAsOf", "newestAsOf")},
                         {"files": 1, "ready": True, "assets": 5700000.0, "liabilities": 2100000.0, "netWorth": 3600000.0,
                          "oldestAsOf": "2026-09-30", "newestAsOf": "2026-09-30"})
        # A marked file with no statement: no total at all.
        self.client.put("/pfs/net-worth/family", headers=TAB_A, json={"ids": [self.joint, self.trust]})
        fam = self.get().json()["family"]
        self.assertEqual((fam["ready"], fam["netWorth"], fam["why"]), (False, None, "Greene Family Trust has no statement kept yet."))
        # A marked file that is locked in this session: no total either, and no hint of its figure.
        fam = self.get(TAB_B).json()["family"]
        self.assertEqual((fam["ready"], fam["netWorth"], fam["why"]), (False, None, "Open Asha and Ravi Greene, Greene Family Trust to see the family total."))

    def test_every_read_is_on_record_without_a_figure(self):
        _as(EDITOR)
        self.get()
        self.get()                                                      # twice within ten minutes: one "viewed" row per file
        db = database.SessionLocal()
        try:
            views = [(r.profile_id, r.details) for r in db.query(models.PfsAccessLog).filter(models.PfsAccessLog.action == "viewed").all()]
            self.assertEqual(sorted(views), sorted([(self.joint, {"view": "net_worth"}), (self.trust, {"view": "net_worth"})]))
            audits = db.query(models.AuditLog).filter(models.AuditLog.action == "pfs_net_worth_viewed").all()
            self.assertEqual([json.loads(a.details) for a in audits], [{"files": 2, "locked": 0}, {"files": 2, "locked": 0}])
            self.assertEqual({a.user_email for a in audits}, {EDITOR})
            everything = " ".join((a.details or "") for a in db.query(models.AuditLog).all()) + " ".join(json.dumps(r.details or {}) for r in db.query(models.PfsAccessLog).all())
            for figure in ("5700000", "3600000", "2100000"):
                self.assertNotIn(figure, everything)
        finally:
            db.close()
        # A locked read logs no "viewed": nothing of the file was read.
        self.get(TAB_B)
        db = database.SessionLocal()
        try:
            self.assertEqual(db.query(models.PfsAccessLog).filter(models.PfsAccessLog.action == "viewed").count(), 2)
        finally:
            db.close()

    def test_the_rules_by_themselves(self):
        s = lambda as_of, at, nwv: {"as_of": as_of, "generated_at": at, "payload": payload(as_of, nwv + 10, 10)}   # noqa: E731
        latest, previous = nw.latest_two([s("2026-03-31", "a", 1), s("2026-09-30", "b", 3), s("2026-06-30", "c", 2), s("bad", "d", 9)])
        self.assertEqual((latest["as_of"], previous["as_of"]), ("2026-09-30", "2026-06-30"))
        self.assertEqual(nw.latest_two([]), (None, None))
        self.assertEqual(nw.latest_two([s("2026-09-30", "a", 1)])[1], None)
        row = nw.file_row({"id": "x", "name": "X", "kind": "trust"}, [s("2026-09-30", "a", 1)], locked=True, in_family=True)
        self.assertEqual((row["latest"], row["kept"], row["change"], row["inFamilyTotal"]), (None, None, None, True))
        self.assertEqual(nw.by_hand({"asOf": "2026-09-30", "realEstate": [{"rows": [{"source": "manual", "asOf": "2026-09-01"}, {"source": "ledger"}]}]}),
                         {"lines": 1, "stale": 0, "oldest": "2026-09-01"})


if __name__ == "__main__":
    unittest.main()
