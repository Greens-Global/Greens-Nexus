"""Send a hiring packet with unfilled details (Pranshu, 12/07/2026: "reviewed
and send"): HR ticks to send it anyway and the new hire fills what is left
while signing. Pay is never left for them, nor a standard detail the person
left empty (that still stops the packet, Neil 10/22); without the tick
nothing changes.

Binds its own throwaway SQLite. Run ONE file per process:
    python -m pytest test_packet_send_with_blanks.py -q
"""
import os
import tempfile
import unittest
from types import SimpleNamespace

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

import hr_packet_docs as hpd  # noqa: E402

HIRE = SimpleNamespace(event="hire")
OFFER = SimpleNamespace(event="offer")
SNAP = SimpleNamespace(tokens={"freelancer.phone", "start_date", "salary", "phone", "bank_name"}, defs={})


class SendWithBlanksTests(unittest.TestCase):
    def test_without_the_tick_a_dotted_or_built_in_detail_stays_a_problem(self):
        self.assertEqual(set(hpd.signing_blanks(HIRE, SNAP, {})), {"bank_name"})

    def test_with_the_tick_the_new_hire_fills_it_required(self):
        got = hpd.signing_blanks(HIRE, SNAP, {}, any_left=True)
        self.assertEqual(set(got), {"bank_name", "freelancer.phone", "start_date"})
        self.assertTrue(got["freelancer.phone"].fill_box["required"])
        self.assertEqual(got["freelancer.phone"].fill_box["label"], "Freelancer Phone")

    def test_pay_and_standard_details_are_never_left_for_them(self):
        got = hpd.signing_blanks(HIRE, SNAP, {}, any_left=True)
        self.assertNotIn("salary", got)
        self.assertNotIn("phone", got)
        self.assertFalse(hpd.left_for_them("base_pay"))
        self.assertFalse(hpd.left_for_them("custom", {"custom": {"type": "currency"}}))

    def test_only_a_hiring_packet(self):
        self.assertEqual(hpd.signing_blanks(OFFER, SNAP, {}, any_left=True), {})


if __name__ == "__main__":
    unittest.main()
