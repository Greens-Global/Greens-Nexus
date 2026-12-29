"""What people type, cleaned before an assistant reads it (nexus_mcp_scrub.py,
12/28/2026): amounts, codes, account numbers, links, emails and phones go, and
ordinary words, dates, units and sizes stay.

No database, no network.  python -m pytest test_nexus_mcp_scrub.py
"""
import pytest

from nexus_mcp_scrub import scrub


@pytest.mark.parametrize("text, gone, kept", [
    ("Gate code 4411#. Acct 88213-7. Budget 1,250,000 USD. Meter #55512", ("4411", "88213", "1,250,000", "55512"), ("Gate code", "Acct", "Budget")),
    ("gate code is 4411", ("4411",), ("gate code is (code left out)",)),
    ("The code for the front gate is 4411#", ("4411",), ("front gate",)),
    ("code 4411#", ("4411",), ()),
    ("Alarm PIN 9087, lockbox: 7731, lockbox combo 7-7-3-1", ("9087", "7731", "7-7"), ("Alarm", "lockbox")),
    ("PIN 9087 and door code: BLUE42", ("9087", "BLUE42"), ("door code",)),
    ("policy no. POL-778899, account number: ACCT-778812, acct# 12345678", ("778899", "778812", "12345678"), ("policy no.",)),
    ("$1.25M, 48,500 dollars, USD 500, $48.5k, $3,300.00 by check", ("1.25", "48,500", "500", "48.5", "3,300", "$"), ("by check",)),
    ("call (949) 555-0199, cell 9495550199, +91 98765 43210", ("555", "98765"), ("cell",)),
    ("see https://x.test/a?b=1 or pat@sub.test", ("x.test", "pat@"), ("see",)),
])
def test_what_must_never_leave_is_taken_out(text, gone, kept):
    out = scrub(text)
    assert not any(g in out for g in gone), out
    assert all(k in out for k in kept) and "left out)" in out, out


@pytest.mark.parametrize("text", [
    "Policy expires 01/05/2027", "policy 2026 renewal", "Policy effective 2027-01-05", "account 2026", "account 10,500",
    "Meter 2 replaced", "Meter reading 45210 kWh", "Units 101-120, 10x20 and 10x30", "Office 1204, Gate 4",
    "41000 Main St, Temecula, CA 92590", "Built per building code 2022 CBC", "zip code 92590", "area code 951",
    "PIN 19-27-401-038-0000", "500 sq ft, 1,200 units, 45,000 NRSF", "12/28/2026 at 3:15 PM", "Door code compliance reviewed",
    "access code review for 2026", "4000# concrete", "Security 24/7", "Phase 2 of 3: 120 more units.", "",
])
def test_ordinary_words_are_left_alone(text):
    assert scrub(text) == text


def test_an_identifier_that_may_leave_is_not_taken_for_a_phone():
    assert scrub("921-300-0125", ident=True) == "921-300-0125"
    assert scrub(None) == ""
