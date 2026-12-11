"""number_text: a figure that rounds to zero is written without a sign
(12/10/2026, the "-0%" on the Accounting Dashboard)."""
import unittest

from number_text import minus, sign_of


class NumberTextTest(unittest.TestCase):
    def test_minus_only_on_a_figure_that_is_not_zero(self):
        self.assertEqual(minus(-0.001, f"{0.001:,.2f}"), "")
        self.assertEqual(minus(-3, "3.00"), "-")
        self.assertEqual(minus(3, "3.00"), "")
        self.assertEqual(minus(None, "0"), "")

    def test_sign_of_a_change(self):
        self.assertEqual(sign_of(-0.004, "0.00"), "")
        self.assertEqual(sign_of(1.5, "1.50"), "+")
        self.assertEqual(sign_of(-1.5, "1.50"), "-")

    def test_z_flag_drops_negative_zero(self):
        # The rule every format spec on a signed figure follows (Python 3.11+).
        self.assertEqual(f"{-0.04:z.1f}%", "0.0%")
        self.assertEqual(f"{-0.004:z,.2f}", "0.00")
        self.assertEqual(f"{-0.4:+z.0f}%", "+0%")


if __name__ == "__main__":
    unittest.main()
