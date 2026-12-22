"""The lines an account may be put on, on each tax form a company files
(Accounting > Tax Returns, routers/accounting_tax_lines.py).

The forms themselves - their line numbers, names, order and sums - live in ONE
data file per form under frontend/src/components/accounting/tax/forms/, read
by the one tax engine (tax/engine.js). The API only needs to know which line
ids it may store, so it keeps that list here; test_tax_forms.py holds the two
together (a line added to a form's file fails the test until it is here, and
the other way round).

12/22/2026 (Neil): the eight draft reports of 10/27 and 11/19 became one Tax
Returns screen, companies first - Form 1065 with Form 8825 (the December 2025
revision), Form 1120-S, Form 1120 and, for a single-member LLC, CA Form 568
with the owner's Schedule E lines.
"""

SKIP = "skip"

_FORM_1065 = (
    "r2a r2b r3 r4 r5 r6 r7 r8 r9 r10 r11 r12 r13 r14 r17 r21 r22a "
    "p1a p1b p2 p4 p6 p7 p9 p10 p11 p12 p13 p14 p15 p16a p18 p19 p20 p21 "
    "k4c k5 k6a k6b k7 k8 k9a k10 k11 k12 k13a k13c k13e k18b m4"
)
_FORM_1120S = (
    "s1a s1b s2 s4 s5 s7 s8 s9 s10 s11 s12 s13 s14 s16 s17 s18 s19 s20 "
    "k2 k4 k5a k5b k6 k7 k8a k9 k10 k11 k12a k12e k16b m3"
)
_FORM_1120 = "c1a c1b c2 c4 c5 c6 c7 c8 c9 c10 c12 c13 c14 c15 c16 c17 c18 c19 c20 c22 c23 c24 c25 c26 m2 m7"
_CA_568 = "e3 e5 e6 e7 e8 e9 e10 e11 e12 e14 e16 e17 e18 e19 ei eo ex"

FORMS: dict[str, set[str]] = {
    form: set(lines.split()) | {SKIP}
    for form, lines in {"form_1065": _FORM_1065, "form_1120s": _FORM_1120S, "form_1120": _FORM_1120, "ca_568": _CA_568}.items()
}
# What a company can be set to: one of the forms, or not a company return at all.
FILES = (*FORMS, "person", "none")
FILES_WORDS = {"form_1065": "Form 1065", "form_1120s": "Form 1120-S", "form_1120": "Form 1120", "ca_568": "CA Form 568", "person": "a person", "none": "no US return"}
BOOKS = ("", "cash", "accrual")
ACTIVITIES = ("", "rental", "business")
