"""Marketing facts from Cubby's warehouse (cubby_marketing_wh.py): the SQL is
built from the tables' real columns, each read stands alone, only counts and
lead ids are kept, and a read runs at most hourly.

Run with: python -m pytest test_cubby_marketing_wh.py
"""
import os
import tempfile
import unittest
from datetime import datetime, timezone
from unittest import mock

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"

import database                 # noqa: E402
import models                   # noqa: E402
import cubby_marketing_wh as cm  # noqa: E402
import cubby_warehouse as wh    # noqa: E402

TS = {"created_at": "TIMESTAMP"}
NOW = datetime(2026, 12, 10, 12, 0, tzinfo=timezone.utc)
COLS = {
    cm.TOUCHES: {"lead_id": "STRING", "gclid": "STRING", "created_at": "DATETIME"},
    cm.LEADS: {"lead_id": "STRING", "lead_id_raw": "INTEGER"},
    cm.CALLS: {"facility_name": "STRING", "started_at": "DATETIME", "status": "STRING", "communication_direction": "STRING",
               "call_type": "STRING", "follow_up_call_id": "INTEGER", "follow_up_manager_id": "STRING", "caller_phone": "STRING"},
    cm.SMS: {"facility_name": "STRING", "created_at": "DATETIME", "body": "STRING", "direction": "STRING", "tag": "STRING"},
}


class Sql(unittest.TestCase):
    def test_ad_leads_join_the_raw_id_when_there_is_one(self):
        sql = cm.ad_leads_sql(COLS[cm.TOUCHES], COLS[cm.LEADS])
        self.assertIn("lead_id_raw", sql)
        self.assertIn("t.gclid != ''", sql)
        self.assertIn("DATETIME(@since)", sql)
        self.assertNotIn("lead_id_raw", cm.ad_leads_sql(COLS[cm.TOUCHES], {}))

    def test_calls_leave_spam_out_and_use_cubby_s_returned_rule(self):
        sql = cm.calls_sql(COLS[cm.CALLS])
        self.assertIn("call_type != 'SPAM'", sql)
        self.assertIn("follow_up_call_id IS NOT NULL OR follow_up_manager_id IS NOT NULL", sql)
        self.assertNotIn("caller_phone", sql)   # counts only, never a number

    def test_review_texts_are_outbound_workflow_texts_asking_for_a_review(self):
        sql = cm.review_texts_sql(COLS[cm.SMS])
        for bit in ("LIKE '%review%'", "direction != 'INBOUND'", "tag = 'WORKFLOW'"):
            self.assertIn(bit, sql)

    def test_a_missing_column_is_a_warehouse_error(self):
        with self.assertRaises(wh.WarehouseError):
            cm.calls_sql({"facility_name": "STRING"})


class Read(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        models.Base.metadata.create_all(bind=database.engine)

    def setUp(self):
        db = database.SessionLocal()
        db.query(models.NexusSetting).delete()
        db.commit()
        db.close()

    def fake_run(self, sql, params):
        if "customer_touches" in sql:
            return [{"lead_id": "lead_A", "lead_id_raw": 550654}, {"lead_id": "lead_B", "lead_id_raw": None}]
        if "`cubby-partner-data.analytics.calls`" in sql:
            return [{"facility_name": "Greens Storage Escondido", "day": "2026-12-01", "inbound": 9, "missed": 2, "missed_open": 1}]
        raise wh.WarehouseError("sms has no body")

    def test_each_read_stands_alone_and_only_counts_are_kept(self):
        with mock.patch.object(wh, "_run", side_effect=self.fake_run), \
                mock.patch.object(wh, "_columns", side_effect=lambda t: COLS[t]), \
                mock.patch.object(wh, "_since_param", return_value=[]):
            facts = cm.read_all(NOW)
        self.assertEqual(facts["adLeads"], ["550654", "lead_A", "lead_B"])
        self.assertEqual(facts["calls"], {"Greens Escondido": {"2026-12-01": [9, 2, 1]}})
        self.assertEqual(facts["reviewTexts"], {})
        self.assertEqual(facts["notes"], ["Review texts: sms has no body"])

    def test_reads_at_most_hourly_and_never_without_the_key(self):
        with mock.patch.object(wh, "configured", return_value=False):
            self.assertEqual(cm.after_sync(NOW), "not configured")
        with mock.patch.object(wh, "configured", return_value=True), \
                mock.patch.object(cm, "read_all", side_effect=lambda now: {"syncedAt": now.isoformat(), "adLeads": ["x"]}):
            self.assertEqual(cm.after_sync(NOW), "read")
            self.assertEqual(cm.after_sync(NOW.replace(minute=30)), "fresh")
            self.assertEqual(cm.after_sync(NOW.replace(hour=14)), "read")
        db = database.SessionLocal()
        self.assertEqual(cm.ad_lead_ids(db), {"x"})
        db.close()


if __name__ == "__main__":
    unittest.main()
