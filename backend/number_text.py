"""A figure's sign follows the digits that are SHOWN (Neil, 12/10/2026: a
-0.24% share read "-0%" on the Accounting Dashboard). A value that rounds to
zero at the places shown is written without a sign: "$0.00", never "-$0.00".
Format specs on a figure that can be negative carry the `z` flag
(f"{v:z,.2f}", Python 3.11+); a line that writes its own minus uses minus().
The frontend's twin is frontend/src/lib/numberText.js."""


def minus(value, text: str) -> str:
    """"-" when value is negative and its written form is not zero, else ""."""
    return "-" if (value or 0) < 0 and any(ch in "123456789" for ch in text) else ""


def sign_of(value, text: str) -> str:
    """"+" / "-" for a change as written, "" when it reads zero: "+$1.50", "$0.00"."""
    if not any(ch in "123456789" for ch in text):
        return ""
    return "-" if (value or 0) < 0 else "+"
