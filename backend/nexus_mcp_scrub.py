"""What people type into a note, cleaned before an assistant reads it
(12/28/2026; docs/Nexus-MCP.md). ONE helper for the Asset Management and
Construction tools, which promise never to hand over a dollar figure, a code,
an account number, a link or a contact's phone or email - and people type all
of those into a notes box.

Rules of thumb, on purpose narrow: a number goes only when the words beside it
say what it is ("gate code 4411#", "acct 88213-7", "1,250,000 USD"). A date, a
year, a unit number, a size (10x20), a quantity and a street address stay.
"""
from __future__ import annotations

import re

_LINK = re.compile(r"(?i)\b(?:https?://|www\.)\S+|\bdata:\S+")
_EMAIL = re.compile(r"[\w.+-]+@[\w-]+\.[\w.-]+")
_SCALE = r"(?:\s?(?:k|mm?|bn|thousand|million|billion)\b)?"
_FIGURE = rf"\d+(?:,\d+)*(?:\.\d+)?{_SCALE}"
_AMOUNT = re.compile(rf"(?i)(?:\bUSD?\s?)?\$\s?{_FIGURE}(?:\s?(?:USD|dollars)\b)?|\bUSD\s?{_FIGURE}|\b{_FIGURE}\s?(?:USD|dollars)\b")
_PHONE = re.compile(r"(?<!\d)(?<!\d-)(?:\+?1[\s.-])?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}(?![\w-])"
                    r"|(?<!\w)\+\d{1,3}[\s.-]?\d{4,5}[\s.-]?\d{4,6}\b"
                    r"|(?i:(\b(?:call|text|phone|cell|mobile|tel|ph)\b[\s.:#]*))\d{10}\b")

# "gate code 4411#", "alarm PIN is 9087", "lockbox combo: 7-7-3-1", "code for the gate is 4411", "PIN 9087".
_IS = r"(?:\s*(?:\bis\b|\bwas\b|\bnow\b|\bto\b|\bno\b\.?|\bnumber\b|[:=#-]))*\s*"
_SECRET = r"[#*]?(?=[\w*-]*\d)[A-Za-z0-9][\w*-]{2,}[#*]?"
_CODE = re.compile(
    r"(?i)(\b(?:gate|door|alarm|entry|entrance|access|security|disarm|keypad|lock\s?box|padlock|lock|garage|elevator|office|wi-?fi)s?"
    r"(?:\s+(?:access|entry|alarm|gate|door|keypad|lock))?\s+(?:code|pin|combo|combination|password|passcode)s?\b(?:\s+changed)?" + _IS + r")"
    + _SECRET
    + r"|(?i:(\b(?:code|combo|combination|passcode)\s+(?:for|to|at|on)\s+(?:the\s+)?(?:\w+\s+){1,3}(?:is|was|=|:)\s*))" + _SECRET
    + r"|(?i:(\b(?:pass)?code[\s:=]+))[#*]?\d{3,8}[#*]"
    + r"|(?i:(\b(?:lock\s?box|keypad)\b[\s:=]*))[#*]?\d{4,8}[#*]?(?![\w/-])"
    + r"|(\bPIN\b(?i:" + _IS + r"))\d{3,8}[#*]?(?![\w/-])")

# "acct 88213-7", "Meter #55512", "policy no. POL-778899". Four digits or more, and never a year or a date by itself.
_NUMBER = re.compile(
    r"(?i)(\b(?:acct|a/c|account|meter|policy|loan|routing|iban)\b\.?)((?:\s*(?:\bno\b\.?|\bnum\b\.?|\bnumber\b|\bid\b|\bis\b|[:=#]))*\s*)"
    r"([A-Za-z]{0,8}(?:-[A-Za-z]{1,8})*-?\d[\w-]*)(?![\w/]|,\d|\.\d)")
_YEAR = re.compile(r"(?:19|20)\d\d$|\d{4}-\d{2}-\d{2}$")


def _code(m) -> str:
    said = next((g for g in m.groups() if g), "")
    return said + ("" if said.endswith(" ") else " ") + "(code left out)"


def _number(m) -> str:
    label, mark, value = m.groups()
    if len(re.findall(r"\d", value)) < 4 or (not mark.strip() and _YEAR.match(value)):
        return m[0]
    return f"{label}{mark.rstrip()} (number left out)"


def scrub(text: str, *, ident: bool = False) -> str:
    """`text` with what must never leave taken out, each said in brackets.
    `ident` = the value IS an identifier that may leave (an APN, a VIN): one
    that reads like a phone number is not taken for one."""
    text = _EMAIL.sub("(email left out)", _LINK.sub("(link left out)", str(text or "")))
    text = _AMOUNT.sub("(amount left out)", text)
    if ident:
        return text
    return _NUMBER.sub(_number, _CODE.sub(_code, _PHONE.sub(lambda m: (m[1] or "") + "(phone left out)", text)))
