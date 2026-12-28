"""The prepayment penalty on a loan (Neil, 12/28/2026) - the one shape, as tests.

    python -m pytest test_loan_prepayment.py -q
"""
import unittest

import loan_prepayment as lp


class TestLoanPrepayment(unittest.TestCase):
    def test_not_recorded_is_not_no_penalty(self):
        self.assertEqual([lp.clean(v) for v in (None, "", {}, {"kind": ""})], [None] * 4)
        self.assertEqual(lp.clean({"kind": "none", "percent": 3, "terms": "x"}),
                         {"kind": "none", "percent": None, "ends": "", "starts": "", "steps": [], "terms": ""})

    def test_each_kind_keeps_only_what_it_uses(self):
        everything = {"percent": "1.5", "ends": "2029-09-13", "starts": "2025-08-26", "steps": [3, "2", 1], "terms": "  As   stated "}
        got = {k: lp.clean({"kind": k, **everything}) for k in lp.KINDS}
        self.assertEqual((got["flat"]["percent"], got["flat"]["ends"], got["flat"]["steps"]), (1.5, "2029-09-13", []))
        self.assertEqual((got["step_down"]["starts"], got["step_down"]["steps"], got["step_down"]["percent"], got["step_down"]["ends"]), ("2025-08-26", [3.0, 2.0, 1.0], None, ""))
        for k in ("yield_maintenance", "defeasance", "swap", "other"):
            self.assertEqual((got[k]["percent"], got[k]["steps"], got[k]["ends"], got[k]["terms"]), (None, [], "2029-09-13", "As stated"), k)

    def test_what_cannot_be_kept_is_refused_in_plain_words(self):
        for value, words in (
            ("3%", "The prepayment penalty was not understood."),
            ({"kind": "sideways"}, "The prepayment penalty is not a kind Nexus knows."),
            ({"kind": "flat"}, "A flat percent penalty needs its percent, like 1."),
            ({"kind": "flat", "percent": 0}, "A flat percent penalty needs its percent, like 1."),
            ({"kind": "flat", "percent": float("nan")}, "A flat percent penalty needs its percent, like 1."),
            ({"kind": "step_down"}, "A step-down needs the percent of each year."),
            ({"kind": "step_down", "steps": [3, None, 1]}, "Year 2 needs its percent, from 0 to 100."),
            ({"kind": "step_down", "steps": [300]}, "Year 1 needs its percent, from 0 to 100."),
            ({"kind": "step_down", "steps": [1] * 16}, "A step-down keeps 15 years at most."),
            ({"kind": "step_down", "steps": [1], "starts": "soon"}, "The loan date is a date."),
            ({"kind": "swap", "ends": "13/09/2029"}, "The day the penalty ends is a date."),
            ({"kind": "other"}, "Say what the penalty is under Terms."),
        ):
            with self.assertRaises(lp.PrepaymentError) as e:
                lp.clean(value)
            self.assertEqual(str(e.exception), words)

    def test_a_row_reads_not_recorded_rather_than_breaking(self):
        for s in ({}, None, {"prepayment": None}, {"prepayment": "junk"}, {"prepayment": {"kind": "flat"}}):
            self.assertEqual(lp.view(s), {"prepayment": None})


if __name__ == "__main__":
    unittest.main()
