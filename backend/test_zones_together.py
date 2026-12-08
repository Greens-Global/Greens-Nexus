"""A list's borrowers' time zones are read together (item_due.zones_for).

On production every statement is a round trip from Azure to the Supabase
pooler (about 27 ms measured on 12/07/2026), so a list that asked one question
per row was slow however fast each question was. This change keeps the answer
and sends fewer statements; every test compares the new read with the old one.

A list of 20 checkouts sent 97 statements - up to five for each borrower.
Zones.expect names the people a list is about to ask for; the first one asked
for works all of them out in a handful of reads, by the same rule in the same
order as zone_for. A person the batch cannot answer exactly as zone_for would
(two People rows, two shift assignments) is left to zone_for.

    python -m pytest test_zones_together.py -q
"""
import _items_testkit as kit  # noqa: I001 - first: binds the throwaway database

import json
import unittest
from unittest import mock

from sqlalchemy import event

import database
import item_due
import models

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


# ── A list's zones, together ────────────────────────────────────────────────

class ZonesTogetherTests(Base):
    def _people(self):
        db = self.db
        db.add(models.Shift(id="sh-ist", name="India", timezone="Asia/Kolkata"))
        db.add(models.Shift(id="sh-bad", name="Broken", timezone="Not/AZone"))
        db.add(models.Shift(id="sh-blank", name="Blank", timezone=""))
        db.add(models.NexusSetting(key=f"{item_due.SHIFT_SETTINGS_KEY}:{kit.COB}",
                                   value=json.dumps({"timeZone": "America/Chicago"})))
        db.add(models.NexusSetting(key=item_due.SHIFT_SETTINGS_KEY,
                                   value=json.dumps({"timeZone": "America/Denver"})))
        # Their own zone wins over everything.
        db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email == kit.EMP_A).update(
            {"time_zone": "Europe/London"})
        db.add(models.ShiftAssignment(id="sa-1", employee_email=kit.EMP_A, shift_id="sh-ist"))
        # A Shift preset's zone.
        db.add(models.ShiftAssignment(id="sa-2", employee_email=kit.EMP_A2.upper(), shift_id="sh-ist"))
        # A preset with a zone that is not one, and one with none: the company's.
        db.add(models.ShiftAssignment(id="sa-3", employee_email=kit.EMP_B, shift_id="sh-bad"))
        db.add(models.ShiftAssignment(id="sa-4", employee_email=kit.MGR_B, shift_id="sh-blank"))
        # An assignment to a preset that is gone, and one with no preset.
        db.add(models.ShiftAssignment(id="sa-5", employee_email=kit.MGR_A, shift_id="sh-gone"))
        db.add(models.ShiftAssignment(id="sa-6", employee_email=kit.SUP_A, shift_id=""))
        # A stored zone that is not a real one is ignored.
        db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email == kit.ALLOC_A).update(
            {"time_zone": "Mars/Olympus"})
        db.commit()
        return [kit.EMP_A, kit.EMP_A2, kit.EMP_B, kit.MGR_B, kit.MGR_A, kit.SUP_A, kit.ALLOC_A,
                kit.MGR_A2, kit.OWNER, "nobody.here@greensglobal.com", "  " + kit.EMP_B.upper() + " "]

    def test_together_reads_what_one_at_a_time_reads(self):
        people = self._people()
        one_at_a_time = {(e or "").strip().lower(): item_due.zone_for(self.db, e) for e in people}
        self.assertEqual(item_due.zones_for(self.db, people), one_at_a_time)
        # Every kind of answer is in the comparison, or it proves nothing.
        self.assertEqual(one_at_a_time[kit.EMP_A], "Europe/London")
        self.assertEqual(one_at_a_time[kit.EMP_A2], "Asia/Kolkata")
        self.assertEqual(one_at_a_time[kit.EMP_B], "America/Chicago")
        self.assertEqual(one_at_a_time[kit.MGR_A], "America/Denver")
        self.assertEqual(one_at_a_time["nobody.here@greensglobal.com"], "America/Denver")

    def test_the_default_when_no_team_zone_is_saved(self):
        self.assertEqual(item_due.zones_for(self.db, [kit.EMP_A, "x@y.z"]),
                         {kit.EMP_A: item_due.DEFAULT_TZ, "x@y.z": item_due.DEFAULT_TZ})
        self.assertEqual(item_due.zone_for(self.db, kit.EMP_A), item_due.DEFAULT_TZ)

    def test_a_person_with_two_rows_is_left_to_the_single_read(self):
        """A rehire has two People rows; two shift assignments happen too.
        Which row a LIMIT 1 picks is the single read's business - the batch
        does not guess."""
        people = self._people()
        self.db.add(models.NexusEmployee(id="emp-again", first_name="Erin", last_name="Again",
                                         work_email=kit.EMP_A, company=kit.COB, status="active"))
        self.db.add(models.ShiftAssignment(id="sa-7", employee_email=kit.EMP_B, shift_id="sh-ist"))
        self.db.commit()
        together = item_due.zones_for(self.db, people)
        self.assertNotIn(kit.EMP_A, together)
        self.assertNotIn(kit.EMP_B, together)
        zones = item_due.Zones(self.db).expect(people)
        for e in people:
            self.assertEqual(zones.get(e), item_due.zone_for(self.db, e), e)

    def test_nothing_is_read_until_someone_is_asked_for(self):
        people = self._people()
        with Statements() as sent:
            zones = item_due.Zones(self.db).expect(people)
        self.assertEqual(len(sent), 0)
        with Statements() as sent:
            got = {e: zones.get(e) for e in people}
        # People, assignments, presets and the three team-zone rows - not five a person.
        self.assertLessEqual(len(sent), 6, sent.sql)
        self.assertEqual(got, {e: item_due.zone_for(self.db, e) for e in people})

    def test_someone_not_expected_is_still_answered(self):
        self._people()
        zones = item_due.Zones(self.db).expect([kit.EMP_A])
        self.assertEqual(zones.get(kit.EMP_A2), "Asia/Kolkata")
        self.assertEqual(zones.get(kit.EMP_A), "Europe/London")
        self.assertEqual(zones.get(""), item_due.zone_for(self.db, ""))

    def test_a_failed_batch_falls_back_to_the_single_read(self):
        people = self._people()
        with mock.patch.object(item_due, "_saved_zone", side_effect=RuntimeError("boom")):
            self.assertEqual(item_due.zones_for(self.db, people), {})

    def test_the_checkout_list_sends_a_handful_of_statements(self):
        from routers import items
        people = [kit.EMP_A, kit.EMP_A2, kit.EMP_B, kit.ALLOC_A, kit.SUP_A, kit.MGR_A2]
        for n, who in enumerate(people):
            kit.add_item(self.db, f"it-{n}", status="checked_out")
            kit.add_checkout(self.db, f"co-{n}", f"it-{n}", "allocated", days=3, requester=who,
                             handed_over_at="2026-11-02T02:00:00+00:00", allocated_at="2026-11-02T02:00:00+00:00")
        self.db.commit()
        before = {c.id: item_due.due_fields(c, item_due.Zones(self.db))
                  for c in self.db.query(models.ItemCheckout).all()}
        with Statements() as sent:
            rows = items.list_checkouts(user=U(kit.OWNER), db=self.db)
        self.assertEqual(len(rows), len(people))
        for r in rows:
            for k, v in before[r["id"]].items():
                self.assertEqual(r[k], v, (r["id"], k))
        self.assertLessEqual(len(sent), 12, sent.sql)   # was five for each borrower


if __name__ == "__main__":
    unittest.main()
