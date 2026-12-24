"""
Federal forms' action notices are settled once their record moves on (Neil,
12/10/2026, bell_settle / bell_reconcile; bell_checks/federal_forms.py):

  - an edition bell ("Form I-9 Edition Expires ...", "... Edition Expired -
    Sending Is Paused") once the edition it names is renewed - by the daily
    edition watch and by the half-hourly check, never by age;
  - "I-9 Section 2 Due" once HR signs Section 2, the envelope completes, or
    the envelope is no longer out.

Throwaway sqlite.  python -m pytest test_bell_federal_forms.py -q
"""
import os
import tempfile
import unittest
import uuid
from datetime import date
from unittest import mock

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"

import atexit  # noqa: E402

import database  # noqa: E402
import models  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)

import bell_reconcile  # noqa: E402
import hr_life_events as hle  # noqa: E402
from federal_forms import editions, registry, watch  # noqa: E402

N = models.NexusNotification
HR, ADMIN, SIGNER = "hr@example.com", "admin@example.com", "ceo@example.com"


@atexit.register
def _drop():
    database.engine.dispose()
    try:
        os.remove(_tmp.name)
    except OSError:
        pass


class _Frozen(date):
    value = date(2027, 4, 15)          # the I-9 expiring, the 2026 W-4 expired

    @classmethod
    def today(cls):
        return cls.value


class Base(unittest.TestCase):
    def setUp(self):
        self.db = database.SessionLocal()
        self.addCleanup(self.db.close)
        for m in (N, models.HrSignRequest, models.HrSignParty, models.HrEntity, models.NexusRole,
                  models.NexusEmployee):
            self.db.query(m).delete()
        self.db.add(models.HrEntity(id="co1", name="Greens Test", hr_contact_email=HR))
        self.db.add(models.NexusRole(email=ADMIN, role="administrator"))
        self.db.commit()
        p = mock.patch.object(editions, "date", _Frozen)
        p.start()
        self.addCleanup(p.stop)
        _Frozen.value = date(2027, 4, 15)
        self._renew("w4", edition="2026", editionLabel="2026")   # the edition these dates were written against

    def _renew(self, kind, **spec):
        """Ship the next edition: the registry entry the watch reads."""
        p = mock.patch.dict(registry.FORMS, {kind: {**registry.FORMS[kind], **spec}})
        p.start()
        self.addCleanup(p.stop)

    def bell(self, to, title, ref, *, body="", by="", priority=1):
        n = N(id=str(uuid.uuid4()), type="custom_alert", recipient=to, title=title, body=body, ref_id=ref,
              item_name="", requested_by=by, action="", actioned=False, read_by="", company="",
              created_at="2026-12-10T10:00:00+00:00", priority=priority)
        self.db.add(n)
        self.db.commit()
        return n.id

    def is_open(self, nid):
        self.db.expire_all()
        n = self.db.get(N, nid)
        self.assertIsNotNone(n, "a settled notice is never deleted")
        return not n.actioned

    def row(self, nid):
        self.db.expire_all()
        return self.db.get(N, nid)

    def reconcile(self):
        return bell_reconcile.reconcile(self.db)


class EditionTests(Base):
    def _open_edition_bells(self):
        self.db.expire_all()
        return sorted((n.recipient, n.ref_id) for n in self.db.query(N).filter(N.ref_id.like("fedform:%")).all()
                      if not n.actioned)

    def test_new_bells_carry_the_edition_and_stay_while_it_is_the_one_in_nexus(self):
        self.assertEqual(watch.run_daily(self.db), 4)
        self.assertEqual(self._open_edition_bells(), sorted([
            (ADMIN, "fedform:i9:expiring:2025-01-20"), (HR, "fedform:i9:expiring:2025-01-20"),
            (ADMIN, "fedform:w4:expired:2026"), (HR, "fedform:w4:expired:2026")]))
        # Nothing renewed: the check leaves every one, however old.
        _Frozen.value = date(2027, 4, 30)
        self.reconcile()
        self.assertEqual(len(self._open_edition_bells()), 4)
        self.assertEqual(watch.run_daily(self.db), 0)

    def test_renewing_an_edition_settles_its_bells_in_the_daily_pass(self):
        watch.run_daily(self.db)
        self._renew("w4", edition="2027", editionLabel="2027")
        self.assertEqual(watch.run_daily(self.db), 0)            # the 2027 W-4 reads current: no new bell
        self.assertEqual(self._open_edition_bells(), sorted([
            (ADMIN, "fedform:i9:expiring:2025-01-20"), (HR, "fedform:i9:expiring:2025-01-20")]))
        w4 = self.db.query(N).filter(N.ref_id == "fedform:w4:expired:2026", N.recipient == HR).one()
        self.assertEqual((w4.actioned, w4.priority, w4.closed_by), (True, 0, HR))

    def test_the_check_settles_a_renewed_edition_the_pass_never_saw(self):
        watch.run_daily(self.db)
        self._renew("i9", edition="2027-03-01", editionLabel="03/01/27", expires="2030-05-31")
        self.reconcile()
        self.assertEqual(self._open_edition_bells(), sorted([
            (ADMIN, "fedform:w4:expired:2026"), (HR, "fedform:w4:expired:2026")]))

    def test_the_next_state_rings_and_takes_the_earlier_bells_place(self):
        _Frozen.value = date(2027, 4, 1)
        watch.run_daily(self.db)                                  # I-9 expiring
        _Frozen.value = date(2027, 6, 1)
        self.assertEqual(watch.run_daily(self.db), 2)             # I-9 expired: one more each
        open_ = self._open_edition_bells()
        self.assertIn((HR, "fedform:i9:expired:2025-01-20"), open_)
        # Neil, 12/11/2026: the Expired bell takes the Expiring one's place.
        self.assertNotIn((HR, "fedform:i9:expiring:2025-01-20"), open_)
        db = self.db
        db.expire_all()
        settled = db.query(N).filter(N.ref_id == "fedform:i9:expiring:2025-01-20", N.recipient == HR).one()
        self.assertTrue(settled.actioned)                         # settled, never deleted

    def test_an_older_bell_is_read_by_the_edition_its_words_name(self):
        same = self.bell(HR, "Form I-9 Edition Expires 05/31/2027", "fedform:i9:expiring", by="federal-forms",
                         body="The Form I-9 edition in Nexus (01/20/25) expires on 05/31/2027.")
        w4 = self.bell(HR, "2027 Form W-4 Due In January", "fedform:w4:expiring", by="federal-forms", priority=0,
                       body="The 2027 Form W-4 is due in January. The 2026 edition in Nexus can be sent "
                            "through 01/31/2027.")
        older = self.bell(HR, "Form I-9 Edition Expired - Sending Is Paused", "fedform:i9:expired",
                          by="federal-forms", body="The Form I-9 edition in Nexus (08/01/23) expired on 10/31/2024. "
                                                   "Ask an administrator to update it before sending.")
        nowords = self.bell(HR, "Form I-9 Edition Expires 05/31/2027", "fedform:i9:expiring", by="federal-forms",
                            body="")
        self.reconcile()
        self.assertTrue(self.is_open(same))
        self.assertTrue(self.is_open(w4))            # expired now, but HR has no Expired bell yet: kept
        self.assertFalse(self.is_open(older))        # an edition no longer in Nexus
        self.assertTrue(self.is_open(nowords))       # names no edition: left alone
        # The older bell about this edition already told HR - no second one for the same state.
        watch.run_daily(self.db)
        self.db.expire_all()
        self.assertEqual(self.db.query(N).filter(N.ref_id.like("fedform:i9:expiring%"), N.recipient == HR).count(), 2)
        self.assertEqual(self.db.query(N).filter(N.ref_id == "fedform:i9:expiring:2025-01-20",
                                                 N.recipient == ADMIN).count(), 1)
        # The daily watch rang the W-4's Expired bell; the next pass settles the Expiring one.
        self.reconcile()
        self.assertFalse(self.is_open(w4))

    def test_owed_answers(self):
        n = N(ref_id="fedform:w4:expired:2026", body="", requested_by="federal-forms")
        self.assertIs(watch.owed(n), True)
        self.assertIs(watch.owed(N(ref_id="fedform:w4:expired:2025", body="")), False)
        self.assertIs(watch.owed(N(ref_id="fedform:w4:expired:2026", body=""), date(2026, 6, 1)), False)  # current
        self.assertIsNone(watch.owed(N(ref_id="fedform:w9:expired:2026", body="")))
        self.assertIsNone(watch.owed(N(ref_id="fedform:", body="")))


class Section2Tests(Base):
    def _envelope(self, *, link_kind="federal_form", hr_status="notified", status="pending"):
        req = models.HrSignRequest(
            id=str(uuid.uuid4()), title="Form I-9", status=status, entity_id="co1", link_kind=link_kind,
            link_id="emp1:i9" if link_kind == "federal_form" else "ev1",
            fields=[{"id": "i9-sig", "role": "employee", "source": "person"},
                    {"id": "i9-hr", "role": "hr", "source": "hr"}] if link_kind == "federal_form" else [],
            documents=[] if link_kind == "federal_form" else [
                {"formKind": "i9", "fields": [{"id": "i9-sig", "role": "employee", "source": "person"},
                                              {"id": "i9-hr", "role": "hr", "source": "hr"}]},
                {"name": "Offer"}])
        person = models.HrSignParty(id=str(uuid.uuid4()), request_id=req.id, role_key="employee",
                                    email="jane@example.com", ordinal=1, status="signed")
        hr = models.HrSignParty(id=str(uuid.uuid4()), request_id=req.id, role_key="hr", email=HR, ordinal=2,
                                status=hr_status)
        self.db.add_all([req, person, hr])
        self.db.commit()
        return req, hr

    def _s2(self, req, to=HR):
        return self.bell(to, "I-9 Section 2 Due 11/07/2030 - Jane Doe", f"fedform-s2:{req.id}", by="nexus-sign")

    def test_section_1_rings_the_ask_and_does_not_settle_it(self):
        req, _hr = self._envelope()
        hle.federal_progress(self.db, req)
        self.db.commit()
        rows = self.db.query(N).filter(N.ref_id == f"fedform-s2:{req.id}").all()
        self.assertEqual([(r.recipient, r.actioned, r.priority) for r in rows], [(HR, False, 1)])

    def test_hr_signing_section_2_settles_it_even_while_the_packet_waits(self):
        req, hr = self._envelope(link_kind="life_event")
        nid = self._s2(req)
        sign = self.bell(SIGNER, "Signature Required: Offer", req.id)   # the countersigner's turn, next
        hr.status = "signed"
        self.db.commit()
        hle.federal_progress(self.db, req)
        self.db.commit()
        self.assertFalse(self.is_open(nid))
        self.assertEqual(self.row(nid).closed_by, HR)
        self.assertTrue(self.is_open(sign))

    def test_completion_settles_it(self):
        req, hr = self._envelope()
        nid = self._s2(req)
        emp = models.NexusEmployee(id="emp1", first_name="Jane", last_name="Doe", work_email="jane@example.com",
                                   company="co1", status="onboarding")
        self.db.add(emp)
        req.status = "completed"
        hr.status = "signed"
        self.db.commit()
        hle.federal_completed(self.db, req, emp)
        self.db.commit()
        n = self.row(nid)
        self.assertEqual((n.actioned, n.priority, n.closed_by), (True, 0, HR))

    def test_check_settles_a_signed_voided_or_gone_envelope_and_leaves_a_live_one(self):
        live, _ = self._envelope()
        signed, _ = self._envelope(hr_status="signed")
        voided, _ = self._envelope(status="voided")
        n_live, n_signed, n_voided = self._s2(live), self._s2(signed), self._s2(voided)
        n_gone = self.bell(HR, "I-9 Section 2 Due 11/07/2030 - Jane Doe", "fedform-s2:no-such-envelope",
                           by="nexus-sign")
        out = self.reconcile()
        self.assertEqual(out.get("federal_form_section2"), 3)
        self.assertTrue(self.is_open(n_live))
        for nid in (n_signed, n_voided, n_gone):
            self.assertFalse(self.is_open(nid))

    def test_an_envelope_with_no_i9_hr_party_is_left(self):
        req = models.HrSignRequest(id=str(uuid.uuid4()), title="Form", status="pending", link_kind="federal_form",
                                   link_id="emp1:w4", fields=[])
        self.db.add(req)
        self.db.commit()
        nid = self._s2(req)
        self.reconcile()
        self.assertTrue(self.is_open(nid))
        self.assertIsNone(hle.section2_owed(self.db, N(ref_id="fedform-s2:")))
        self.assertIsNone(hle.section2_owed(self.db, N(ref_id="")))

    def test_the_payroll_news_bells_are_not_its_business(self):
        req, _ = self._envelope(status="completed", hr_status="signed")
        news = self.bell(HR, "W-4 Signed - Jane Doe", f"fedform-signed:{req.id}:w4", by="nexus-sign", priority=0)
        self.reconcile()
        self.assertTrue(self.is_open(news))


if __name__ == "__main__":
    unittest.main()
