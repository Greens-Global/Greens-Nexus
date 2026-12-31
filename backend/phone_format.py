"""One way to write a phone number (Neil, 12/29/2026: "Standardize telephone
numbers everywhere where they kind of auto format nicely as you're typing
them").

The form is the phone box's own (frontend/src/components/PhoneField.jsx,
12/18/2026): "+1 (555) 123-4567" for the United States and Canada,
"+91 98765 43210" for India, and the code, a space and the digits for any
other country. `standard()` gives the string the browser shows for the same
value (`formatPhone` in frontend/src/lib/phone.js), so a number tidied here is
the number the box would save.

A number it does not understand - an extension, letters, two numbers in one
field, too few or too many digits, a code the box does not offer - comes back
exactly as stored: never a guess, never a dropped character.

One thing the server reads that the browser does not: twelve bare digits that
start with 91 on a record in India are that person's number written with its
91. test_phone_format.py keeps the dial codes here in step with
frontend/src/lib/countryCodes.js.
"""
import re

# Every dial code the phone box offers (countryCodes.js), in its order (US, India,
# then the rest), without its "+".
DIAL_CODES = (
    "1", "91", "93", "355", "213", "376", "244", "54", "374", "61", "43", "994", "973",
    "880", "375", "32", "501", "229", "975", "591", "387", "267", "55", "673", "359",
    "226", "257", "855", "237", "238", "236", "235", "56", "86", "57", "269", "242",
    "243", "506", "385", "53", "357", "420", "45", "253", "593", "20", "503", "372",
    "268", "251", "679", "358", "33", "241", "220", "995", "49", "233", "30", "502",
    "224", "592", "509", "504", "852", "36", "354", "62", "98", "964", "353",
    "972", "39", "225", "81", "962", "7", "254", "965", "996", "856", "371", "961",
    "266", "231", "218", "423", "370", "352", "853", "261", "265", "60", "960", "223",
    "356", "222", "230", "52", "373", "377", "976", "382", "212", "258", "95", "264",
    "977", "31", "64", "505", "227", "234", "850", "389", "47", "968", "92", "507",
    "675", "595", "51", "63", "48", "351", "974", "40", "250", "966", "221", "381",
    "232", "65", "421", "386", "252", "27", "82", "211", "34", "94", "249", "597",
    "46", "41", "963", "886", "992", "255", "66", "228", "216", "90", "993", "256",
    "380", "971", "44", "598", "998", "58", "84", "967", "260", "263",
)
# Longest first, the order the browser tries them in.
_BY_LENGTH = tuple(sorted(DIAL_CODES, key=len, reverse=True))

# Codes with a standard grouping, and how many digits it takes.
GROUPED = {"1": 10, "91": 10}

# Digits and the marks people group them with, nothing else.
_PLAIN = re.compile(r"\+?[0-9\s().-]+")


# An address that ends in India, with or without its PIN code.
_ENDS_IN_INDIA = re.compile(r"\bindia\b[\s,.\-]*(?:\d{3}\s?\d{3})?\s*$", re.I)


def is_india(country) -> bool:
    """Does a record's country say India? "IN" or "India", in any case."""
    return str(country or "").strip().upper() in ("IN", "INDIA")


def address_country(address) -> str:
    """The country for a record that holds an address and no country of its
    own (an investor, a lease, a competitor): "IN" when the address ends in
    India, else '' - a US number. "100 India St, San Diego" is a street."""
    return "IN" if _ENDS_IN_INDIA.search(str(address or "")) else ""


def parts(value, country: str = ""):
    """(dial code, the digits after it) for a number this module understands -
    ("1", "9494003330") - else None. `country` reads a number with no code of
    its own, as in `standard()`."""
    text = "" if value is None else str(value).strip()
    if not text or not _PLAIN.fullmatch(text):
        return None
    digits = re.sub(r"[^0-9]", "", text)
    if text.startswith("+"):
        code = next((c for c in _BY_LENGTH if digits.startswith(c)), "")
        if not code:
            return None
        rest = digits[len(code):]
    elif len(digits) == 10:
        code, rest = ("91" if is_india(country) else "1"), digits
    elif len(digits) == 11 and digits[0] == "1":
        # A US number written with its 1, whatever the record's country.
        code, rest = "1", digits[1:]
    elif len(digits) == 12 and digits.startswith("91") and is_india(country):
        code, rest = "91", digits[2:]
    else:
        return None
    if not rest or (code in GROUPED and len(rest) != GROUPED[code]):
        return None
    return code, rest


def standard(value, country: str = "") -> str:
    """A phone number in the one standard form.

    With a "+" it is its own code and number. Without one, ten digits are an
    Indian number when `country` says India ("IN" / "India") and a US one
    otherwise; eleven that start with 1 are a US number; twelve that start
    with 91 are an Indian one only when `country` says India. Anything else is
    returned exactly as stored. Empty or None is ''. Running it twice changes
    nothing more."""
    stored = "" if value is None else str(value)
    if not stored.strip():
        return ""
    found = parts(stored, country)
    if found is None:
        return stored
    code, rest = found
    if code == "1":
        return f"+1 ({rest[:3]}) {rest[3:6]}-{rest[6:]}"
    if code == "91":
        return f"+91 {rest[:5]} {rest[5:]}"
    return f"+{code} {rest}"


def same_number(a, b, country: str = "") -> bool:
    """Are these the same number in different dress - "9494003330" and
    "+1 (949) 400-3330"? For code that must not take a tidy for a change.
    `country` reads a number with no code of its own, as in `standard()`. Two
    values this module does not understand are the same only when they are
    the same words."""
    pa, pb = parts(a, country), parts(b, country)
    if pa is not None and pb is not None:
        return pa == pb
    if pa is not None or pb is not None:
        return False
    return " ".join(str(a or "").split()) == " ".join(str(b or "").split())
