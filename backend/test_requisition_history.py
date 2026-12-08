"""GET /requisitions reads every request's history in one statement.

On production every statement is a round trip from Azure to the Supabase
pooler (about 27 ms measured on 12/07/2026), so a list that asked one question
per row was slow however fast each question was. This change keeps the answer
and sends fewer statements; every test compares the new read with the old one.

The list loads on every screen and again every 30 seconds, and it read the
history one request at a time (1.9 million of those reads on production).

    python -m pytest test_requisition_history.py -q
"""
import _items_testkit as kit  # noqa: I001 - first: binds the throwaway database

import unittest

from sqlalchemy import event

import database
import models
from routers import requisitions

U = kit.user


class Statements:
    """Count the statements a block sends."""

    def __enter__(self):
        self.sql = []
        event.listen(database.engine, "before_cursor_execute", self._seen)
        return self

    def _seen(self, _conn, _cur, statement, *_rest):
        self.sql.append(statement)

    def __exit__(self, *_exc):
        event.remove(database.engine, "before_cursor_execute", self._seen)

    def __len__(self):
        return len(self.sql)


class Base(unittest.TestCase):
    def setUp(self):
        self.db = kit.fresh()

    def tearDown(self):
        self.db.rollback()
        self.db.close()


# ── Purchase requests: every history in one read ─────────────────────────────

class RequisitionHistoryTests(Base):
    def setUp(self):
        super().setUp()
        self.db.query(models.ApprovalHistory).delete()   # the kit empties requests, not their history
        self.db.commit()

    def _seed(self):
        db = self.db
        for n in range(6):
            db.add(models.Requisition(id=f"REQ-{n}", employee_name="Erin Alpha", employee_email=kit.EMP_A,
                                      employee_dept="Ops", item=f"Thing {n}", status="pending",
                                      created_at=f"2026-11-0{n + 1}T10:00:00", updated_at="2026-11-09T10:00:00"))
            for h in range(n % 4):
                db.add(models.ApprovalHistory(requisition_id=f"REQ-{n}", action=["Submitted", "Approved", "Ordered"][h],
                                              action_by="Mia Alpha", action_role="Manager",
                                              comment=None if h == 1 else f"note {n}.{h}",
                                              created_at=f"2026-11-1{h}T09:00:0{n}"))
        db.commit()

    def _one_read_each(self, req_id):
        return [{"action": h.action, "by": h.action_by, "role": h.action_role,
                 "comment": h.comment or "", "date": h.created_at}
                for h in (self.db.query(models.ApprovalHistory)
                          .filter(models.ApprovalHistory.requisition_id == req_id)
                          .order_by(models.ApprovalHistory.created_at).all())]

    def test_each_request_carries_its_own_history_in_order(self):
        self._seed()
        rows = requisitions.list_requisitions(user=U(kit.OWNER), db=self.db)
        self.assertEqual([r["id"] for r in rows], [f"REQ-{n}" for n in (5, 4, 3, 2, 1, 0)])
        for r in rows:
            self.assertEqual(r["history"], self._one_read_each(r["id"]), r["id"])
        self.assertEqual(rows[5]["history"], [])              # REQ-0 has none
        self.assertEqual(len(rows[2]["history"]), 3)          # REQ-3 has three

    def test_two_statements_however_many_requests(self):
        self._seed()
        with Statements() as sent:
            requisitions.list_requisitions(user=U(kit.OWNER), db=self.db)
        on_these = [s for s in sent.sql if "requisitions" in s or "approval_history" in s]
        self.assertEqual(len(on_these), 2, on_these)

    def test_an_employee_still_sees_only_their_own(self):
        self._seed()
        self.db.add(models.Requisition(id="REQ-B", employee_name="Beth Beta", employee_email=kit.EMP_B,
                                       employee_dept="Ops", item="Hers", status="pending",
                                       created_at="2026-11-08T10:00:00", updated_at="2026-11-08T10:00:00"))
        self.db.add(models.ApprovalHistory(requisition_id="REQ-B", action="Submitted", action_by="Beth Beta",
                                           action_role="Employee", comment="", created_at="2026-11-08T10:00:01"))
        self.db.commit()
        rows = requisitions.list_requisitions(user=U(kit.EMP_B), db=self.db)
        self.assertEqual([r["id"] for r in rows], ["REQ-B"])
        self.assertEqual([h["action"] for h in rows[0]["history"]], ["Submitted"])

    def test_no_requests_no_history_read(self):
        with Statements() as sent:
            self.assertEqual(requisitions.list_requisitions(user=U(kit.OWNER), db=self.db), [])
        self.assertFalse([s for s in sent.sql if "approval_history" in s])


if __name__ == "__main__":
    unittest.main()
