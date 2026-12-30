"""
One way to write a phone number (Neil, 12/29/2026) - phone_format.py.

  * the standard form is the phone box's own: "+1 (555) 123-4567",
    "+91 98765 43210", and the code, a space and the digits for the rest;
  * a number with no code is a US one unless the record says India;
  * a number it does not understand comes back exactly as stored;
  * running it twice changes nothing more;
  * the dial codes and the grouped codes are the browser's
    (frontend/src/lib/countryCodes.js, frontend/src/lib/phone.js).

CASES and LEFT are the table the browser's `formatPhone` must agree with
(it did, row for row, when this was written); frontend/src/lib/phone.test.js
is where the browser pins the same rows. The one row the browser does not
share is twelve bare digits that start with 91 on a record in India.

No database, no network. Run: python -m pytest test_phone_format.py -q
"""
import re
import unittest
from pathlib import Path

import phone_format as pf
from phone_format import same_number, standard

LIB = Path(__file__).resolve().parent.parent / "frontend" / "src" / "lib"

# (stored, the record's country, the standard form). The shapes are the ones
# production holds: of 61 mobile numbers 26 are ten bare digits, 20 a "+" and
# digits with no grouping, 9 already standard, 5 other "+" shapes and 1 odd.
CASES = [
    # Ten bare digits: a US number, or an Indian one for a record in India.
    ("9494003330", "", "+1 (949) 400-3330"),
    ("9494003330", "US", "+1 (949) 400-3330"),
    ("9494003330", "GB", "+1 (949) 400-3330"),
    ("9876543210", "IN", "+91 98765 43210"),
    ("9876543210", "in", "+91 98765 43210"),
    # Ten digits typed with their own marks.
    ("(949) 400-3330", "", "+1 (949) 400-3330"),
    ("949.400.3330", "", "+1 (949) 400-3330"),
    ("949-400-3330", "", "+1 (949) 400-3330"),
    ("949 400 3330", "", "+1 (949) 400-3330"),
    (" 9494003330 ", "", "+1 (949) 400-3330"),
    ("98765 43210", "IN", "+91 98765 43210"),
    # Eleven that start with 1: a US number written with its 1, whatever the country.
    ("19494003330", "", "+1 (949) 400-3330"),
    ("1 (949) 400-3330", "", "+1 (949) 400-3330"),
    ("19494003330", "IN", "+1 (949) 400-3330"),
    # A "+" and digits with no grouping.
    ("+17605550142", "", "+1 (760) 555-0142"),
    ("+19494003330", "IN", "+1 (949) 400-3330"),
    ("+919876543210", "", "+91 98765 43210"),
    ("+919876543210", "US", "+91 98765 43210"),
    # Other "+" shapes.
    ("+1 949 400 3330", "", "+1 (949) 400-3330"),
    ("+1 949-400-3330", "", "+1 (949) 400-3330"),
    ("+1(949)400-3330", "", "+1 (949) 400-3330"),
    ("+1.949.400.3330", "", "+1 (949) 400-3330"),
    ("+ 1 949 400 3330", "", "+1 (949) 400-3330"),
    ("+91 9876543210", "", "+91 98765 43210"),
    ("+91-98765-43210", "", "+91 98765 43210"),
    ("+91 98 7654 3210", "", "+91 98765 43210"),
    # Already standard.
    ("+1 (949) 400-3330", "IN", "+1 (949) 400-3330"),
    ("+91 98765 43210", "", "+91 98765 43210"),
    # Another country: its code, a space, its digits.
    ("+442079460000", "", "+44 2079460000"),
    ("+44 20 7946 0000", "", "+44 2079460000"),
    ("+353 1 234 5678", "", "+353 12345678"),
    ("+971501234567", "", "+971 501234567"),
    ("+7 701 123 4567", "", "+7 7011234567"),
    # A US area code that reads like another country's code is still a US number.
    ("+1 919 876 5432", "", "+1 (919) 876-5432"),
]

# Left exactly as stored, whatever the country.
LEFT = [
    "949-400-3330 x204", "(949) 400-3330 ext. 5", "N/A", "call the front desk",    # an extension, letters
    "400-3330", "94940033", "949400333012",                                          # too few or too many digits
    "+1 949 400 333", "+1 949 400 33301", "+91 98765 4321", "+91 98765 432101",      # the wrong count for its code
    "09876543210",                                                                   # eleven that do not start with 1
    "949-400-3330 / 949-400-3331", "949-400-3330, 949-400-3331",                     # two numbers in one field
    "9494003330 9494003331",
    "+999 1234567", "+0 123", "+", "+1", "+44", "++19494003330", "(+1) 949 400 3330",
    "949/400/3330", "  x  ",
]


class StandardFormTests(unittest.TestCase):
    def test_every_shape_production_holds(self):
        for stored, country, want in CASES:
            self.assertEqual(standard(stored, country), want, (stored, country))

    def test_the_record_says_india_as_a_code_or_a_name(self):
        for country in ("IN", "in", " In ", "India", "INDIA", "india"):
            self.assertEqual(standard("9876543210", country), "+91 98765 43210", country)
        for country in ("", None, "US", "USA", "United States", "CA", "GB", "Indiana"):
            self.assertEqual(standard("9876543210", country), "+1 (987) 654-3210", country)

    def test_twelve_digits_that_start_with_91_only_for_a_record_in_india(self):
        self.assertEqual(standard("919876543210", "IN"), "+91 98765 43210")
        self.assertEqual(standard("91 98765 43210", "India"), "+91 98765 43210")
        for country in ("", "US", "GB"):
            self.assertEqual(standard("919876543210", country), "919876543210", country)

    def test_a_number_it_does_not_understand_is_returned_exactly_as_stored(self):
        for stored in LEFT:
            for country in ("", "US", "IN"):
                self.assertEqual(standard(stored, country), stored, (stored, country))
        # Not a character dropped, the spaces around it included.
        self.assertEqual(standard("  949-400-3330 x204 "), "  949-400-3330 x204 ")

    def test_empty_and_none_are_empty(self):
        for none in ("", "   ", None):
            self.assertEqual(standard(none), "")
            self.assertEqual(standard(none, "IN"), "")

    def test_running_it_twice_changes_nothing_more(self):
        for stored, country, want in CASES:
            self.assertEqual(standard(want, country), want, want)
            self.assertEqual(standard(want), want, want)     # a tidied number no longer needs its record's country
        for stored in LEFT:
            self.assertEqual(standard(standard(stored, "IN"), "IN"), standard(stored, "IN"))

    def test_the_digits_are_never_changed(self):
        for stored, country, want in CASES:
            had, has = re.sub(r"\D", "", stored), re.sub(r"\D", "", want)
            self.assertTrue(has.endswith(had[-10:]) and len(has) - len(had) in (0, 1, 2), (stored, want))

    def test_other_types_are_read_as_text(self):
        self.assertEqual(standard(9494003330), "+1 (949) 400-3330")


class AddressCountryTests(unittest.TestCase):
    def test_an_address_that_ends_in_india(self):
        for address in ("4 MG Road, Mumbai 400001, India", "Pune, Maharashtra, India - 411001", "Bengaluru\nINDIA",
                        "12 Park St, Kolkata, India 700 016", "India."):
            self.assertEqual(pf.address_country(address), "IN", address)

    def test_anything_else_is_a_us_number(self):
        for address in ("", None, "1 Main St, Irvine, CA 92602", "100 India St, San Diego, CA 92101",
                        "Indianapolis, Indiana", "Indian Wells, CA", "India Gate Restaurant, Tustin, CA"):
            self.assertEqual(pf.address_country(address), "", address)


class SameNumberTests(unittest.TestCase):
    def test_the_same_number_in_different_dress(self):
        for a, b in (("9494003330", "+1 (949) 400-3330"), ("+19494003330", "(949) 400-3330"),
                     ("1 949 400 3330", "949.400.3330"), ("+91 9876543210", "+91 98765 43210"),
                     ("+44 20 7946 0000", "+442079460000"), ("", None), ("  ", "")):
            self.assertTrue(same_number(a, b), (a, b))
        for stored, country, want in CASES:
            self.assertTrue(same_number(stored, want, country), (stored, want))

    def test_the_country_reads_a_number_with_no_code(self):
        self.assertTrue(same_number("9876543210", "+91 98765 43210", "IN"))
        self.assertFalse(same_number("9876543210", "+91 98765 43210"))          # ten bare digits are a US number
        self.assertTrue(same_number("919876543210", "+91 98765 43210", "India"))

    def test_another_number_is_another_number(self):
        for a, b in (("9494003330", "9494003331"), ("+1 (949) 400-3330", "+91 94940 03330"),
                     ("9494003330", ""), ("949-400-3330 x12", "949-400-3330"), ("949-400-3330 x12", "949-400-3330 x13")):
            self.assertFalse(same_number(a, b), (a, b))

    def test_two_values_it_does_not_understand_are_the_same_only_as_words(self):
        self.assertTrue(same_number("949-400-3330  x12", " 949-400-3330 x12"))
        self.assertFalse(same_number("949-400-3330 x12", "9494003330x12"))


class InStepWithTheBrowserTests(unittest.TestCase):
    """The same precedent as record_kinds.py and lib/recordKinds.js: one list,
    read from the browser's own source."""

    def test_the_dial_codes_are_the_phone_boxs(self):
        src = (LIB / "countryCodes.js").read_text()
        dials = []
        for dial in re.findall(r"\{ name: '[^']+', iso: '[A-Z]{2}', dial: '\+(\d+)' \}", src):
            if dial not in dials:
                dials.append(dial)
        self.assertGreater(len(dials), 150)
        self.assertEqual(list(pf.DIAL_CODES), dials,
                         "phone_format.DIAL_CODES and frontend/src/lib/countryCodes.js must list the same codes")

    def test_no_code_starts_another(self):
        # So the first code that matches is the only one that could.
        for a in pf.DIAL_CODES:
            self.assertFalse([b for b in pf.DIAL_CODES if b != a and b.startswith(a)], a)

    def test_the_grouped_codes_are_the_browsers(self):
        src = (LIB / "phone.js").read_text()
        block = re.search(r"const GROUPED = \{([^}]*)\}", src)
        self.assertIsNotNone(block, "frontend/src/lib/phone.js no longer declares GROUPED")
        browser = {code: int(n) for code, n in re.findall(r"'\+(\d+)':\s*(\d+)", block.group(1))}
        self.assertEqual(pf.GROUPED, browser)

    def test_india_is_the_code_the_phone_box_knows_it_by(self):
        src = (LIB / "countryCodes.js").read_text()
        self.assertIn("{ name: 'India', iso: 'IN', dial: '+91' }", src)
        self.assertIn("{ name: 'United States', iso: 'US', dial: '+1' }", src)


if __name__ == "__main__":
    unittest.main()
