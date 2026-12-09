"""Text that opens as text in a spreadsheet (security review, 12/2026).

A value somebody typed - a task title, a punch note, a vendor name - lands in
an export, and a spreadsheet runs a cell that starts with = + - @ (or a tab /
carriage return before one) as a FORMULA: "=HYPERLINK(...)" that phones home,
"=cmd|..." DDE. This is the one rule for every export of people's text:

  cell(v)          a CSV cell: text that would run gets a leading apostrophe,
                   so it opens as text; numbers, dates, None are untouched (a
                   negative NUMBER is not a formula).
  row(values)      cell() over a CSV row.
  append(ws, vs)   openpyxl's ws.append, then any cell openpyxl took for a
                   formula (a str starting "=") is stored as plain text. An
                   .xlsx string cell never runs, so only "=" matters there and
                   the text is kept exactly as typed - no apostrophe.
  xlsx_text(c)     the same for one cell written with ws.cell(...).

`routers.forms.csv_safe` is this module's `cell` (kept for its importers).
"""

LEADS = ("=", "+", "-", "@", "\t", "\r")


def cell(v):
    if isinstance(v, str) and (v.startswith(LEADS) or v.lstrip().startswith(LEADS[:4])):
        return "'" + v
    return v


def row(values):
    return [cell(v) for v in values]


def xlsx_text(c):
    """One openpyxl cell: a value openpyxl stored as a formula becomes text."""
    if getattr(c, "data_type", None) == "f":
        c.data_type = "s"
    return c


def append(ws, values):
    """ws.append(values) for a row of people's text - never a formula."""
    ws.append(list(values))
    for c in ws[ws.max_row]:
        xlsx_text(c)
