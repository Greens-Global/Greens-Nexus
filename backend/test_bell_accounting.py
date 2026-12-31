"""Accounting's asks are settled once the record moves on (Neil, 12/10/2026,
bell_checks/accounting.py): a vendor / customer change for EVERY decider once
anyone decides it; an Ask My Accountant question once it is answered,
resolved or handed to another accountant; a reclass for EVERY bookkeeper once
one sends it back or pushes it, and the proposer's Sent Back once they pick
again; a requested link for every Links admin once one adds or declines it.
Settled = actioned, off the bar, in the Closed list - never deleted. The next
step's notice (the requester's decision, the proposer's Sent Back / Pushed,
the asker's Answered) is never settled by the save that rang it.

Throwaway sqlite.  python -m pytest test_bell_accounting.py -q
"""
import unittest
import uuid
from datetime import datetime, timezone

import levels_testkit as kit

kit.bind_db()

from fastapi.testclient import TestClient  # noqa: E402

import accounting_assumptions as assumptions  # noqa: E402
import auth  # noqa: E402
import bell_reconcile  # noqa: E402
import cache  # noqa: E402
import database  # noqa: E402
import intacct_client  # noqa: E402
import main  # noqa: E402
import models  # noqa: E402
from bell_checks import accounting as BA  # noqa: E402
from routers import accounting, accounting_partners, external_links  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)

D = "@greensglobal.com"
ASKER, ACCT, ACCT2, BOOK, BOOK2, MGR, MGR2, ADMIN = (
    "as.asker" + D, "ac.acct" + D, "ac.acct2" + D, "bo.book" + D, "bo.book2" + D, "mg.mgr" + D, "mg.mgr2" + D, "ad.admin" + D)
EVERYONE = (ASKER, ACCT, ACCT2, BOOK, BOOK2, MGR, MGR2, ADMIN)
ENTITIES = [{"code": "15000", "name": "Greens Escondido", "parent_code": None}]
CHART = [("11000", "Chase Checking"), ("61000", "Repairs"), ("63501", "? Ask My Accountant")]
ENTRY = "IA-1294340"
N = models.NexusNotification


def _now():
    return datetime.now(timezone.utc).isoformat()


def _posts(db, *emails):
    """Exactly these people hold Post To Intacct at Full (Roles & Access)."""
    own = db is None
    db = db or database.SessionLocal()
    db.query(models.NexusGroupMember).filter(models.NexusGroupMember.group_id == "g-post").delete(synchronize_session=False)
    db.merge(models.NexusGroup(id="g-post", name="Bookkeepers", allowed_modules="intacct-post:full"))
    db.add_all([models.NexusGroupMember(group_id="g-post", email=e) for e in emails])
    db.commit()
    if own:
        db.close()


def ln(line_id, account="63501", debit=3000.0, credit=0.0):
    return {"line_id": line_id, "entry_id": str(uuid.uuid5(uuid.NAMESPACE_URL, ENTRY)), "entry_no": ENTRY, "entry_date": "2026-09-30",
            "location": "15000", "location_name": "15000", "gl_code": account, "account_name": dict(CHART).get(account, ""),
            "description": "DDA Withdrawal", "memo": "", "debit": debit, "credit": credit, "journal": "IA",
            "department": "4100", "department_name": "Storage"}


def line_body(**extra):
    return {"entityCode": "15000", "entryId": str(uuid.uuid5(uuid.NAMESPACE_URL, ENTRY)), "entryNo": ENTRY, "lineId": "L1",
            "accountNo": "63501", "accountTitle": "? Ask My Accountant", "date": "2026-09-30", **extra}


class Base(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(main.app)
        self._skip, auth.SKIP_AUTH = auth.SKIP_AUTH, True
        self.addCleanup(setattr, auth, "SKIP_AUTH", self._skip)
        db = database.SessionLocal()
        try:
            kit.reset(db, models.AccountingPartnerChange, models.AccountingAmaThread, models.AccountingAmaMessage,
                      models.AccountingAmaLineReview, models.AccountingAmaSetting, models.ExternalLinkRequest, models.ExternalLink,
                      models.NexusAccessScope)
            for em in EVERYONE:
                kit.person(db, em, role="administrator" if em == ADMIN else ("manager" if em in (MGR, MGR2) else ""))
            for em in (ASKER, ACCT, ACCT2, BOOK, BOOK2, MGR, MGR2):
                kit.grant(db, em, "accounting:editor" if em == ASKER else "accounting:viewer")
            for em in (MGR, MGR2):
                kit.grant(db, em, "accounting:full,external-links:editor")
            db.commit()
        finally:
            db.close()
        kit.refresh()
        cache.module_grants.invalidate()

    def db(self):
        db = database.SessionLocal()
        self.addCleanup(db.close)
        return db

    def bell(self, to, title, ref, ntype, created=None):
        db = self.db()
        n = N(id=str(uuid.uuid4()), type=ntype, recipient=to, title=title, body="", ref_id=ref, item_name="",
              requested_by="", action="", actioned=False, read_by="", company="", created_at=created or _now(), priority=0)
        db.add(n)
        db.commit()
        return n.id

    def is_open(self, nid):
        db = self.db()
        n = db.get(N, nid)
        self.assertIsNotNone(n, "a settled notice is never deleted")
        return not n.actioned

    def bells(self, **f):
        q = self.db().query(N)
        for k, v in f.items():
            q = q.filter(getattr(N, k) == v)
        return q.all()

    def owed(self, fn, nid):
        db = self.db()
        return fn(db, db.get(N, nid), {})

    def reconcile(self):
        return bell_reconcile.reconcile(self.db())


# ── Vendor and customer changes ──────────────────────────────────────────────

class PartnerChangeTests(Base):
    def change(self):
        db = self.db()
        row = models.AccountingPartnerChange(id=str(uuid.uuid4()), kind="vendor", partner_id="V00012", partner_name="Acme Plumbing",
                                             changes={"email": {"from": "a@x.com", "to": "b@x.com"}}, status="pending",
                                             requested_by=ASKER, requested_at=_now(), note="")
        db.add(row)
        _posts(db, MGR, MGR2)     # who decides (12/29/2026)
        db.commit()
        asks = [self.bell(em, "Vendor Change to Approve: Acme Plumbing", row.id, BA.PARTNER_ASK) for em in (MGR, MGR2)]
        return row.id, asks

    def test_one_decision_settles_every_deciders_ask(self):
        cid, asks = self.change()
        self.assertEqual([self.owed(BA._partner_change, a) for a in asks], [True, True])
        db = self.db()
        accounting_partners._decide_row(db, cid, "approved", "", {"email": MGR})
        self.assertEqual([self.is_open(a) for a in asks], [False, False])
        news = self.bells(type="acct_partner_decision", recipient=ASKER)
        self.assertEqual([n.actioned for n in news], [False])            # the requester's news stays
        for nid in asks:
            n = self.db().get(N, nid)
            self.assertEqual((n.priority, n.recipient in n.closed_by.split(",")), (0, True))

    def test_a_decline_too(self):
        cid, asks = self.change()
        accounting_partners._decide_row(self.db(), cid, "declined", "no", {"email": MGR2})
        self.assertEqual([self.is_open(a) for a in asks], [False, False])

    def test_the_pass(self):
        cid, asks = self.change()
        other = self.bell(MGR, "Vendor Change to Approve: Gone", "no-such-change", BA.PARTNER_ASK)
        blank = self.bell(MGR, "Vendor Change to Approve: Old", "", BA.PARTNER_ASK)
        self.reconcile()
        self.assertEqual([self.is_open(x) for x in asks + [other, blank]], [True, True, False, True])
        db = self.db()
        db.query(models.AccountingPartnerChange).update({"status": "declined"})     # a write no route made
        db.commit()
        self.reconcile()
        self.assertEqual([self.is_open(x) for x in asks], [False, False])


# ── Ask My Accountant ────────────────────────────────────────────────────────

class AmaBase(Base):
    def setUp(self):
        super().setUp()
        self.lines = [ln("L1"), ln("L1b", account="11000", debit=0, credit=3000)]

        async def fake_get(path, params):
            clean = {k: v for k, v in params.items() if v is not None}
            if path.endswith("/reports/locations"):
                return {"ok": True, "entities": ENTITIES}
            if path.endswith("/reports/buckets"):
                return {"ok": True, "rows": [{"bucket": "total", "account_no": c, "title": t, "debit": 1, "credit": 0} for c, t in CHART]}
            if path.endswith("/search"):
                rows = [r for r in self.lines if r["gl_code"] == clean.get("account")]
                return {"ok": True, "rows": rows, "total": len(rows)}
            if path.endswith("/entry"):
                return {"ok": True, "entry": {"id": clean["id"]}, "lines": [r for r in self.lines if r["entry_id"] == clean["id"]]}
            return {"ok": True}

        keep = (accounting._acct_get, accounting._ACCT_BASE, accounting._ACCT_KEY, assumptions.AMA_PUSH_TO_INTACCT,
                assumptions.AMA_BOOKKEEPERS_FALLBACK, assumptions.AMA_RECLASS_MODE, intacct_client.create_gl_batch,
                intacct_client.configured, intacct_client._default_post)

        def restore():
            (accounting._acct_get, accounting._ACCT_BASE, accounting._ACCT_KEY, assumptions.AMA_PUSH_TO_INTACCT,
             assumptions.AMA_BOOKKEEPERS_FALLBACK, assumptions.AMA_RECLASS_MODE, intacct_client.create_gl_batch,
             intacct_client.configured, intacct_client._default_post) = keep
        self.addCleanup(restore)
        accounting._acct_get = fake_get
        accounting._ACCT_BASE, accounting._ACCT_KEY = "http://accounting.invalid", "test-key"
        assumptions.AMA_PUSH_TO_INTACCT, assumptions.AMA_BOOKKEEPERS_FALLBACK = False, []
        assumptions.AMA_RECLASS_MODE = "new_entry"                                  # pushed = recorded for the import file
        intacct_client.create_gl_batch = lambda *a, **k: self.fail("Intacct must not be called")
        intacct_client._default_post = lambda *a, **k: self.fail("Intacct must not be called over the network")
        intacct_client.configured = lambda: False
        accounting._ACCT_CACHE.clear()
        kit.as_(ASKER)
        _posts(None, BOOK, BOOK2)

    def as_(self, who):
        kit.as_(who)
        return self.client

    def mine(self, who, prefix):
        rows = [n for n in self.bells(type=BA.AMA, recipient=who) if (n.title or "").startswith(prefix)]
        self.assertEqual(len(rows), 1, (who, prefix, [n.title for n in self.bells(type=BA.AMA, recipient=who)]))
        return rows[0]


class AmaQuestionTests(AmaBase):
    def ask(self):
        r = self.as_(ASKER).post("/accounting/ask/threads", json={**line_body(), "debit": 3000.0, "credit": 0.0,
                                                                 "question": "What is this?", "accountant": ACCT})
        self.assertEqual(r.status_code, 201, r.text)
        return r.json()["id"], self.mine(ACCT, BA.AMA_QUESTION).id

    def test_the_answer_settles_the_accountants_ask_and_keeps_the_askers_news(self):
        tid, q = self.ask()
        self.assertIs(self.owed(BA._ama_question, q), True)
        r = self.as_(ACCT).post(f"/accounting/ask/threads/{tid}/messages", json={"body": "Repairs, 61000."})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertFalse(self.is_open(q))
        self.assertFalse(self.mine(ASKER, "AMA Answered:").actioned)
        # The asker writes again: the same row asks the accountant once more.
        self.as_(ASKER).post(f"/accounting/ask/threads/{tid}/messages", json={"body": "Which property?"})
        self.assertTrue(self.is_open(q))
        self.assertIs(self.owed(BA._ama_question, q), True)

    def test_a_resolve_by_the_asker_settles_it(self):
        tid, q = self.ask()
        self.assertEqual(self.as_(ASKER).post(f"/accounting/ask/threads/{tid}/resolve", json={}).status_code, 200)
        row = self.db().get(N, q)
        self.assertEqual((row.title.startswith("AMA Resolved:"), row.actioned), (True, False))   # the news that it was resolved
        self.reconcile()
        self.assertTrue(self.is_open(q), "an AMA Resolved row is news - the pass leaves it")

    def test_a_resolve_by_the_accountant_settles_their_own_ask(self):
        tid, q = self.ask()
        self.assertEqual(self.as_(ACCT).post(f"/accounting/ask/threads/{tid}/resolve", json={}).status_code, 200)
        self.assertFalse(self.is_open(q))

    def test_handing_it_over_settles_the_old_accountants_ask(self):
        tid, q = self.ask()
        r = self.as_(ASKER).put(f"/accounting/ask/threads/{tid}/accountant", json={"accountant": ACCT2})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertFalse(self.is_open(q))
        self.assertFalse(self.mine(ACCT2, BA.AMA_QUESTION).actioned)

    def test_the_pass(self):
        tid, q = self.ask()
        blank = self.bell(ACCT, "AMA Question: an old one", "", BA.AMA)
        self.reconcile()
        self.assertEqual([self.is_open(q), self.is_open(blank)], [True, True])
        db = self.db()
        db.query(models.AccountingAmaThread).update({"status": "Answered"})
        db.commit()
        self.assertIs(self.owed(BA._ama_question, q), False)
        self.reconcile()
        self.assertEqual([self.is_open(q), self.is_open(blank)], [False, True])


class AmaReclassTests(AmaBase):
    def propose(self, who=ASKER, to="61000"):
        r = self.as_(who).post("/accounting/ask/lines/reclass", json={**line_body(amount=3000.0, departmentId="4100"), "toAccount": to})
        self.assertEqual(r.status_code, 200, r.text)
        return r.json()["id"]

    def test_a_send_back_settles_every_bookkeeper_and_a_new_pick_settles_the_send_back(self):
        rid = self.propose()
        asks = [self.mine(k, BA.AMA_AWAITING).id for k in (BOOK, BOOK2)]
        self.assertEqual([self.owed(BA._ama_reclass, a) for a in asks], [True, True])
        r = self.as_(BOOK).post(f"/accounting/ask/reviews/{rid}/send-back", json={"note": "Rent income"})
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual([self.is_open(a) for a in asks], [False, False])
        back = self.mine(ASKER, BA.AMA_SENT_BACK)
        self.assertFalse(back.actioned)                                    # the next step stays
        self.assertIs(self.owed(BA._ama_reclass, back.id), True)
        self.propose(to="11000")
        self.assertFalse(self.is_open(back.id))
        self.assertEqual([self.is_open(a) for a in asks], [True, True])     # the same rows ask again

    def test_a_push_settles_every_bookkeeper_and_keeps_the_proposers_news(self):
        rid = self.propose()
        asks = [self.mine(k, BA.AMA_AWAITING).id for k in (BOOK, BOOK2)]
        r = self.as_(BOOK2).post(f"/accounting/ask/reviews/{rid}/push")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual([self.is_open(a) for a in asks], [False, False])
        self.assertFalse(self.mine(ASKER, "AMA Reclass Pushed:").actioned)

    def test_a_push_resolves_the_question_and_settles_its_ask(self):
        r = self.as_(ASKER).post("/accounting/ask/threads", json={**line_body(), "debit": 3000.0, "credit": 0.0,
                                                                 "question": "What is this?", "accountant": ACCT})
        self.assertEqual(r.status_code, 201, r.text)
        q = self.mine(ACCT, BA.AMA_QUESTION).id
        rid = self.propose()
        self.assertEqual(self.as_(BOOK).post(f"/accounting/ask/reviews/{rid}/push").status_code, 200)
        self.assertFalse(self.is_open(q))

    def test_a_bookkeepers_own_change_rings_nobody(self):
        """Neil, 12/17/2026: "We don't need accountants approving other
        accountants." A bookkeeper's own change is theirs to push."""
        rid = self.propose(who=BOOK)
        self.assertEqual([n for n in self.bells(type=BA.AMA) if (n.title or "").startswith(BA.AMA_AWAITING)], [])
        got = self.as_(BOOK).get("/accounting/ask/reviews/export.csv")
        self.assertEqual(got.status_code, 200, got.text)
        self.assertEqual(self.as_(BOOK2).post(f"/accounting/ask/reviews/{rid}/push").status_code, 200)

    def test_the_pass_settles_bells_for_a_bookkeepers_own_change(self):
        """The bells rung before the rule (12/17/2026): the pass settles them."""
        rid = self.propose()
        asks = [self.mine(k, BA.AMA_AWAITING).id for k in (BOOK, BOOK2)]
        db = self.db()
        db.query(models.AccountingAmaLineReview).filter(models.AccountingAmaLineReview.id == rid).update({"proposed_by": BOOK})
        db.commit()
        self.assertEqual([self.owed(BA._ama_reclass, a) for a in asks], [False, False])
        self.reconcile()
        self.assertEqual([self.is_open(a) for a in asks], [False, False])

    def test_the_pass(self):
        rid = self.propose()
        asks = [self.mine(k, BA.AMA_AWAITING).id for k in (BOOK, BOOK2)]
        db = self.db()
        db.query(models.AccountingAmaLineReview).update({"reclass_status": "Pushing"})
        db.commit()
        self.reconcile()
        self.assertEqual([self.is_open(a) for a in asks], [True, True])     # in flight: cannot tell
        db.query(models.AccountingAmaLineReview).update({"reclass_status": "Pushed"})
        db.commit()
        self.reconcile()
        self.assertEqual([self.is_open(a) for a in asks], [False, False])
        self.assertIsNotNone(rid)


# ── Links: a link someone asked for ──────────────────────────────────────────

class LinkRequestTests(Base):
    def ask(self):
        db = self.db()
        req = models.ExternalLinkRequest(name="Payroll Portal", url="https://pay.example.com", note="", requested_by=ASKER,
                                         created_at=_now(), status="open")
        db.add(req)
        db.commit()
        asks = [self.bell(em, "Link Requested", str(req.id), BA.LINK_ASK) for em in (MGR, MGR2)]
        return req.id, asks

    def test_a_decline_settles_every_admins_ask(self):
        rid, asks = self.ask()
        self.assertEqual([self.owed(BA._link_request, a) for a in asks], [True, True])
        external_links.decline_link_request(rid, user={"email": MGR}, db=self.db())
        self.assertEqual([self.is_open(a) for a in asks], [False, False])
        self.assertFalse(self.bells(type="link_request_decided", recipient=ASKER)[0].actioned)

    def test_adding_it_settles_them_too(self):
        rid, asks = self.ask()
        db = self.db()
        link = models.ExternalLink(name="Payroll Portal", url="https://pay.example.com", category="HR")
        db.add(link)
        db.commit()
        external_links.mark_link_request_added(rid, external_links.LinkRequestAdded(link_id=link.id), user={"email": MGR2}, db=db)
        self.assertEqual([self.is_open(a) for a in asks], [False, False])

    def test_the_pass(self):
        rid, asks = self.ask()
        odd = self.bell(MGR, "Link Requested", "not-a-number", BA.LINK_ASK)
        self.reconcile()
        self.assertEqual([self.is_open(x) for x in asks + [odd]], [True, True, True])
        db = self.db()
        db.query(models.ExternalLinkRequest).update({"status": "added"})
        db.commit()
        self.reconcile()
        self.assertEqual([self.is_open(x) for x in asks + [odd]], [False, False, True])


class RegistrationTests(Base):
    def test_the_checks_register_once(self):
        bell_reconcile._load_module_checks()
        bell_reconcile._load_module_checks()
        names = [c.name for c in bell_reconcile.CHECKS]
        for n in ("accounting_partner_change", "accounting_ama_question", "accounting_ama_reclass", "links_request"):
            self.assertEqual(names.count(n), 1, n)


if __name__ == "__main__":
    unittest.main()
