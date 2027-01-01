"""The time sheet pages of the signed Time Sheet PDF (Charmi, Oct 20 2026:
"the way our timesheet UI is"). SwipeClock's Time Card Report, cell for cell
what the Time Sheet screen draws (PayrollTimecard.jsx): one row per punch
pair, a Break line between them for each break punched, the day's total on
its first row, the week's total on a centered light green line, the note line
under a day, then the totals and the HOURS / WAGE summary. Hourly and
salaried cards each get their own columns, as on screen. Every hours figure a
person reads is hours:minutes only - never decimal hours (Neil, 11/04/2026;
the IIF / CSV exports stay numeric).

Landscape, built with platypus. Page 1 is the whole time sheet - header,
grid and summary down to Missing Punches - shrunk to fit one page however
many punches there are; page 2 is the attestation, the employee's signature
and the full Approval History (Charmi, Oct 20 2026: "this should end on the
first page ... page two be the signature"). The signature line and the
history's signing-date box record where they landed so Nexus Sign puts its
fields exactly there (render's `spot`). This copy goes to payroll agencies:
it prints the card exactly as computed, nothing recalculated here.

Only what the employee may read is printed - they are the signer: the
manager / HR day note never travels (Neil, Oct 12: supervisor notes are not
shown to employees); the employee's own note and the punch reasons do.
"""
from __future__ import annotations

import contextvars
import io
from datetime import date, timedelta
from xml.sax.saxutils import escape

from reportlab.lib import colors
from reportlab.lib.pagesizes import landscape, letter
from reportlab.lib.styles import ParagraphStyle
from reportlab.platypus import (Flowable, KeepInFrame, LongTable, PageBreak, Paragraph, SimpleDocTemplate, Spacer,
                                Table, TableStyle)

PAGE = landscape(letter)
MARGIN = 30
TOP, BOTTOM = 28, 34
WIDTH = PAGE[0] - 2 * MARGIN - 12      # the frame keeps 6pt of padding each side
HEIGHT = PAGE[1] - TOP - BOTTOM - 12

INK = colors.HexColor("#1a1a1f")
DIM = colors.HexColor("#6b6b75")
LINE = colors.HexColor("#c4c7cd")
HEAD = colors.HexColor("#e3e5e8")
BAND = colors.HexColor("#f2f3f5")
WEEK = colors.HexColor("#e8f5ee")      # brand green tint (Neil, 11/04/2026: no yellow)
EDITED = colors.HexColor("#1d4ed8")
RED = colors.HexColor("#b91c1c")
AMBER = colors.HexColor("#b45309")
BLUE = colors.HexColor("#2563eb")
PURPLE = colors.HexColor("#6d28d9")

_CELL = ParagraphStyle("cell", fontName="Helvetica", fontSize=7.5, leading=9, alignment=1, textColor=INK)
_LEFT = ParagraphStyle("left", parent=_CELL, alignment=0)
_RIGHT = ParagraphStyle("right", parent=_CELL, alignment=2)
# Every header sits left (Neil, 11/06/2026), on the grid and the summary alike.
_HEAD = ParagraphStyle("head", parent=_CELL, fontName="Helvetica-Bold", alignment=0)

# Page 1 holds the whole card (Charmi, Oct 20: "it should auto fit on one
# page"). render steps down these (font size, leading, top / bottom cell
# padding) until it fits, keeping the full page width; a card too big even
# for the last one is shrunk whole. A context variable, not a global: two
# PDFs may be built at once on different request threads.
_LEVELS = ((7.5, 9.0, 2.5, 3.0), (7.2, 8.6, 1.6, 2.0), (6.8, 8.0, 1.0, 1.4), (6.3, 7.4, 0.6, 1.0),
           (5.8, 6.8, 0.3, 0.6))
_DENSITY = contextvars.ContextVar("timesheet_pdf_density", default=0)
_SIZED = {}


def _sz(style: ParagraphStyle) -> ParagraphStyle:
    """A grid-size style at the current density (page 2's larger styles pass through)."""
    lvl = _DENSITY.get()
    if lvl == 0 or style.fontSize != _CELL.fontSize:
        return style
    key = (style.name, lvl)
    if key not in _SIZED:
        _SIZED[key] = ParagraphStyle(f"{style.name}-{lvl}", parent=style, fontSize=_LEVELS[lvl][0],
                                     leading=_LEVELS[lvl][1])
    return _SIZED[key]
_TEXT = ParagraphStyle("text", fontName="Helvetica", fontSize=8.5, leading=11, textColor=INK)

# Markers the server writes on punches that are not a reason (segReasons).
_INTERNAL_NOTES = {"payroll edit"}
# A salaried day's status, as the Day column names it (FixedTimecard STATUS).
_STATUS = {"working": "Working", "present": "Present", "late": "Late", "half": "Half Day",
           "absent": "Absent", "sick": "Sick", "vacation": "Vacation", "personal": "Personal",
           "holiday": "Holiday", "holiday_half": "Half-Day Holiday", "holiday_half_worked": "Half-Day Holiday",
           "weekend": "Weekend", "weekend_worked": "Weekend OT", "upcoming": "Upcoming",
           "holiday_worked": "Holiday Worked", "after_last_day": "After Last Day"}
# India Contractor policy (Oct 27 2026): a day's credit, as the card words it.
_CREDIT = {"full": "Full Credit", "half": "Half Credit", "none": "No Credit", "pending": "Not Over Yet"}


def hm(minutes) -> str:
    m = int(minutes or 0)
    return f"{m // 60}:{m % 60:02d}"


def hd(minutes) -> str:
    """An hours figure on the summary: '44:05'. SwipeClock printed '44:05
    (44.08)'; no decimal hours anywhere a person reads them (Neil,
    11/04/2026), so this is hm by another name, kept for its callers."""
    return hm(minutes)


def money(v, currency: str = "USD") -> str:
    # The PDF's core fonts have no rupee sign: other currencies print their code.
    cur = (currency or "USD").upper()
    return f"${float(v or 0):z,.2f}" if cur == "USD" else f"{cur} {float(v or 0):z,.2f}"


def day_label(ds: str) -> str:
    d = date.fromisoformat(ds)
    return f"{d.strftime('%a')} {d.month:02d}/{d.day:02d}"


def _p(text: str, style=_CELL, color=None, bold=False, italic=False) -> Paragraph:
    s = escape(str(text))
    if bold and italic:
        s = f"<b><i>{s}</i></b>"
    elif bold:
        s = f"<b>{s}</b>"
    elif italic:
        s = f"<i>{s}</i>"
    if color is not None:
        s = f'<font color="#{color.hexval()[2:]}">{s}</font>'
    return Paragraph(s, _sz(style))


def _rich(lead: str, *pairs) -> Paragraph:
    """A plain lead, then "Label: <b>value</b>" pairs, three spaces apart."""
    parts = [escape(lead)] + [f"{escape(k)}: <b>{escape(str(v))}</b>" for k, v in pairs]
    return Paragraph("&nbsp;&nbsp;&nbsp;".join(parts), _sz(_CELL))


def _reasons(seg: dict) -> list:
    """The human reasons on a shift's punches, each once (segReasons)."""
    out = []
    if seg.get("inEditStatus") == "pending" and seg.get("inEditReason"):
        out.append(f"Proposed in-time: {seg['inEditReason']}")
    if seg.get("outEditStatus") == "pending" and seg.get("outEditReason"):
        out.append(f"Proposed out-time: {seg['outEditReason']}")
    for n in [seg.get("inAdjustNote"), seg.get("outAdjustNote"), *str(seg.get("note") or "").split(" · ")]:
        t = (n or "").strip()
        if t and t.lower() not in _INTERNAL_NOTES and t not in out:
            out.append(t)
    return out


class _Grid:
    """Rows and their TableStyle commands, built together."""

    def __init__(self, header: list, right: tuple = ()):
        # Every header lines up the same way (Neil, 11/06/2026: no header sits
        # right); `right` aligns only the figures under them.
        self.rows = [[_p(h, _HEAD) for h in header]]
        self.cmds = [("BACKGROUND", (0, 0), (-1, 0), HEAD)]
        self.ncols = len(header)

    def add(self, cells: list, band: bool = False) -> int:
        self.rows.append(cells)
        i = len(self.rows) - 1
        if band:
            self.cmds.append(("BACKGROUND", (0, i), (-1, i), BAND))
        return i

    def line(self, para: Paragraph, bg=None) -> int:
        """A full-width line: a week total, a note, a holiday. A line that
        belongs to a day takes the day's band (Charmi, Oct 20: the banding
        follows the day, not the row)."""
        i = self.add([para] + [""] * (self.ncols - 1))
        self.cmds.append(("SPAN", (0, i), (-1, i)))
        if bg is not None:
            self.cmds.append(("BACKGROUND", (0, i), (-1, i), bg))
        return i

    def span_down(self, cols, top: int, bottom: int) -> None:
        if bottom > top:
            self.cmds.extend(("SPAN", (c, top), (c, bottom)) for c in cols)

    def table(self, widths: list, hairlines: bool = False) -> LongTable:
        _fs, _ld, top, bottom = _LEVELS[_DENSITY.get()]
        t = LongTable(self.rows, colWidths=widths, repeatRows=1)
        # Hairlines (the hourly card, Neil, 11/04/2026): a thin line under each
        # row and a firmer one under the header, instead of a box grid.
        lines = ([("LINEBELOW", (0, 0), (-1, -1), 0.25, LINE), ("LINEBELOW", (0, 0), (-1, 0), 0.7, DIM)]
                 if hairlines else [("GRID", (0, 0), (-1, -1), 0.4, LINE)])
        t.setStyle(TableStyle([*lines,
                               ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
                               # Room to read (Charmi, Oct 20: "a little cramped"); a busy card
                               # still fits - render shrinks page 1 to one page.
                               ("TOPPADDING", (0, 0), (-1, -1), top), ("BOTTOMPADDING", (0, 0), (-1, -1), bottom),
                               ("LEFTPADDING", (0, 0), (-1, -1), 3), ("RIGHTPADDING", (0, 0), (-1, -1), 3),
                               *self.cmds]))
        return t


def _time_cell(iso: str, pid: str, ctx: dict, *, missing: bool = True, style=_CELL) -> Paragraph:
    """A punch time; one someone entered or changed reads bold blue (SwipeClock)."""
    if not iso:
        return _p("Missing", style, color=RED, bold=True) if missing else _p("-", style)
    meta = (ctx["punch_meta"] or {}).get(pid) or {}
    edited = bool(meta.get("manual") or meta.get("adjustedAt"))
    return _p(ctx["time"](iso, pid), style, color=EDITED if edited else None, bold=edited)


def _note_line(g: _Grid, ds: str, segs: list, ctx: dict, band: bool = False, indent: bool = True) -> None:
    parts = []
    day = (ctx["notes"] or {}).get(ds) or {}
    emp = day.get("employeeNote") or ""
    if emp.strip():
        parts.append(f"<b>Note by employee:</b> {escape(emp.strip())}")
    if ctx.get("paper_note") and (day.get("note") or "").strip():   # HR's paper copy only, never the e-sign one
        who = ctx["names_in"](day.get("by") or "") or "manager"
        parts.append(f"<b>Note by {escape(who)}:</b> {escape(day['note'].strip())}")
    reasons = [r for s in segs for r in _reasons(s)]
    reasons = [r for i, r in enumerate(reasons) if r not in reasons[:i]]
    # Add Time From Record (Oct 27 2026): a day HR keyed in from a record
    # (a paper time sheet) says so, with the reason - its footnote. The
    # reason is not repeated under "On the punches".
    recorded = record_reasons(segs, ctx.get("punch_meta") or {})
    if recorded:
        parts.append(f"<b>Entered By HR From Record:</b> <i>{escape(ctx['names_in']('  ·  '.join(recorded)))}</i>")
        reasons = [r for r in reasons if r not in recorded]
    if reasons:
        parts.append(f"<b>On the punches:</b> <i>{escape(ctx['names_in']('  ·  '.join(reasons)))}</i>")
    if parts:
        style = _sz(ParagraphStyle("note", parent=_LEFT, leftIndent=14 if indent else 0))
        g.line(Paragraph("<br/>".join(parts), style), BAND if band else None)


def record_reasons(segs: list, punch_meta: dict) -> list:
    """The reasons of the HR record batches behind a day's punches, each once."""
    out = []
    for seg in segs:
        ids = [seg.get("inId"), seg.get("outId")]
        ids += [x for b in seg.get("breaks") or [] for x in (b.get("startId"), b.get("endId"))]
        for pid in ids:
            m = punch_meta.get(pid or "") or {}
            if m.get("entrySource") == "hr_record":
                r = (m.get("recordReason") or "").strip() or "-"
                if r not in out:
                    out.append(r)
    return out


def _auto_line(g: _Grid, segs: list, band: bool = False) -> None:
    if any("auto_clock_out" in (s.get("flags") or []) for s in segs):
        g.line(_p("Auto-closed at end of day - no clock-out was recorded. The day is held at 0 hours.",
                  _LEFT, color=RED, bold=True), BAND if band else None)


# The hourly grid's columns (Neil, 11/04/2026 - the new Time Sheet screen):
# times, durations and money sit right so the hours:minutes and AM / PM line up.
HOURLY_COLUMNS = ["Date", "In", "Out", "Deducted Time", "Category", "Punch", "Day Total", "OT", "Location",
                  "Pay Rate", "Wage"]
_RIGHT_COLS = (1, 2, 3, 5, 6, 7, 9, 10)
_BREAK = ParagraphStyle("break", parent=_LEFT, leftIndent=10)


def _mmdd(d: date) -> str:
    return f"{d.month:02d}/{d.day:02d}"


def _holiday_words(d: dict) -> str:
    name = d.get("holidayName") or "Company holiday"
    kind = "Half-Day Holiday" if d.get("holidayType") == "half_day" else "Holiday"
    return f"{kind}: {name}"


def hourly_rows(card: dict, ctx: dict) -> Table:
    cur = card.get("currency") or "USD"
    g = _Grid(HOURLY_COLUMNS, right=_RIGHT_COLS)
    by_date = {d["date"]: d for d in card.get("days") or []}
    start, end = date.fromisoformat(ctx["start"]), date.fromisoformat(ctx["end"])
    week, wk_tot = None, {"min": 0, "ot": 0, "dt": 0, "wage": 0.0}

    def week_line():
        # One centered full-width line on the brand's light green (Neil,
        # 11/06/2026): "Week of 10/18 - 10/24  Total Hours: 35:20  Overtime:
        # None  Wages: $706.67" - labels regular, values bold.
        ws = date.fromisoformat(week)
        we = ws + timedelta(days=6)
        ot = (hm(wk_tot["ot"]) + (f" (incl. {hm(wk_tot['dt'])} double time)" if wk_tot["dt"] else "")) if wk_tot["ot"] else "None"
        g.line(_rich(f"Week of {_mmdd(ws)} - {_mmdd(we)}", ("Total Hours", hm(wk_tot["min"])),
                     ("Overtime", ot), ("Wages", money(wk_tot["wage"], cur))), WEEK)

    for n in range((end - start).days + 1):
        ds = (start + timedelta(days=n)).isoformat()
        d = by_date.get(ds) or {}
        wk = d.get("weekStart") or (start + timedelta(days=n - (start + timedelta(days=n)).isoweekday() % 7)).isoformat()
        if week and wk != week:
            week_line()
            wk_tot = {"min": 0, "ot": 0, "dt": 0, "wage": 0.0}
        week = wk
        segs = d.get("segments") or []
        wk_tot["min"] += int(d.get("workedMin") or 0)
        wk_tot["ot"] += int(d.get("otMin") or 0) + int(d.get("dtMin") or 0)
        wk_tot["dt"] += int(d.get("dtMin") or 0)
        wk_tot["wage"] += sum(float(sg.get("amount") or 0) for sg in segs)
        band = n % 2 == 1
        rate = money(d.get("rate", card.get("rate")), cur) + "/hr"
        if not segs:
            g.add([_p(day_label(ds), _LEFT, bold=True, italic=True)]
                  + [_p("-", _RIGHT if c in _RIGHT_COLS else _CELL) for c in range(1, 11)], band)
            if d.get("isHoliday"):
                # An hourly holiday is an unpaid day off (Neil, 11/04/2026).
                g.line(_p(f"{_holiday_words(d)} - " + (f"not worked, paid {money(d.get('holidayPay'), cur)}."
                                                       if d.get("holidayPay") else "office closed."),
                          _LEFT, color=BLUE, bold=True),
                       BAND if band else None)
            if (card.get("outMarks") or {}).get(ds):         # marked out: Did Not Show, Sick ... (time_off_marks.py)
                g.line(_p(card["outMarks"][ds], _LEFT, bold=True), BAND if band else None)
            continue
        first_row = len(g.rows)
        first_work_row = None
        # Punch pairs (Charmi / Visesh, Oct 20): one row per stretch of work -
        # In = the clock-in or a break end, Out = a break start or the
        # clock-out - with its own hours, like SwipeClock and the Time Sheet
        # screen. A break is its own line between them (Neil, 11/04/2026, on
        # every copy - it was HR's paper copy only since Pranshu, Oct 23):
        # "Break" under Date, its start under In, its end under Out, and only
        # its length under Category.
        from timesheet_review import punch_pairs   # lazy: timesheet_review imports this module
        for si, seg in enumerate(segs):
            leave = bool(seg.get("payClass"))
            ot = " · ".join(x for x in [hm(seg["otMin"]) if seg.get("otMin") else "",
                                        f"{hm(seg['dtMin'])} 2x" if seg.get("dtMin") else ""] if x) or "-"
            items = punch_pairs(seg)
            works = [x for x in items if x["kind"] == "work"]
            last_work = works[-1] if works else None
            top = None
            for x in items:
                if x["kind"] == "work":
                    first = top is None
                    is_last = x is last_work
                    out_auto = is_last and "auto_clock_out" in (seg.get("flags") or [])
                    in_iso = (seg.get("inR") or seg.get("in")) if first else x["in"]
                    out_iso = (seg.get("outR") or seg.get("out")) if is_last else x["out"]
                    i = g.add([
                        _p(day_label(ds), _LEFT, color=RED if leave else None, bold=True, italic=True) if (si == 0 and first) else "",
                        _time_cell(in_iso, x.get("inId") or "", ctx, style=_RIGHT),
                        _p(ctx["time"](out_iso, x.get("outId") or "") + " (auto)", _RIGHT, color=RED, bold=True) if out_auto
                        else _time_cell(out_iso, x.get("outId") or "", ctx, style=_RIGHT),
                        _p(f"-{seg['deductedMin']}m", _RIGHT, color=AMBER) if (first and seg.get("deductedMin"))
                        else (_p("-", _RIGHT) if first else ""),
                        _p(seg.get("category") or "-", _LEFT, color=RED if leave else None) if first else "",
                        _p(hm(x.get("min")), _RIGHT, bold=True),
                        "",   # Day Total, filled below
                        _p(ot, _RIGHT, color=RED if seg.get("dtMin") else AMBER if seg.get("otMin") else None,
                           bold=bool(seg.get("otMin") or seg.get("dtMin"))) if first else "",
                        _p(seg.get("workSite") or seg.get("workSiteOut") or "-", _LEFT) if first else "",
                        _p(rate, _RIGHT) if first else "",
                        _p(money(seg.get("amount"), cur), _RIGHT, bold=True) if first else "",
                    ], band)
                    if first_work_row is None:
                        first_work_row = i
                    if first:
                        top = i
                elif x["kind"] == "break":
                    g.add([_p("Break", _BREAK, color=DIM, italic=True),
                           _time_cell(x.get("start") or "", x.get("startId") or "", ctx, missing=False, style=_RIGHT),
                           _time_cell(x.get("end") or "", x.get("endId") or "", ctx, missing=False, style=_RIGHT),
                           "", _p(f"{int(x.get('min') or 0)} min"
                                  + (f", {int(x['paidMin'])} min paid" if x.get("paidMin") else ""), _LEFT, color=DIM, italic=True),
                           "", "", "", "", "", ""], band)
        # Day Total: the day's total on its FIRST punch row, as the screen
        # draws it; Deducted Time / Category / OT / Location / Pay Rate / Wage
        # sit on each shift's first row (Neil, 11/04/2026).
        if first_work_row is not None:
            g.rows[first_work_row][6] = _p(hm(d.get("workedMin")), _RIGHT, bold=True)
        elif len(g.rows) > first_row:
            g.rows[first_row][6] = _p(hm(d.get("workedMin")), _RIGHT, bold=True)
        _auto_line(g, segs, band)
        if d.get("meal") or d.get("mealPremiumMin") or d.get("restPremiumMin"):
            bits = []
            if d.get("meal"):
                bits.append(f"{d['meal'].get('chip', '')} - {d['meal'].get('label', '')}.")
            for key, pay, label in (("mealPremiumMin", "mealPremiumPay", "Meal Premium"),
                                    ("restPremiumMin", "restPremiumPay", "Rest Premium")):
                if d.get(key):
                    bits.append(f"{label}: 1 hour of pay ({money(d.get(pay), cur)})")
            g.line(_p("   ".join(bits), _LEFT, color=AMBER, bold=True), BAND if band else None)
        if d.get("holidayName"):
            # A company holiday on a day with punches. From 11/01/2026 an hourly
            # holiday pays nothing on top (Neil, 11/04/2026); one before keeps the
            # credit it was paid with. A Sick / PTO-only day was not worked.
            words = (f"worked the half day, plus {money(d['holidayPay'], cur)} credited for the other half."
                     if d.get("holidayPay") else
                     "worked. Only the hours worked are paid; no holiday pay." if d.get("holidayWorked", True) else
                     "office closed.")
            g.line(_p(f"{_holiday_words(d)} - {words}", _LEFT, color=BLUE, bold=True), BAND if band else None)
        if d.get("diffMin") or d.get("callBackMin"):
            bits = [f"{x.get('name')}: {hm(x.get('min'))} worked in the window - {money(x.get('pay'), cur)}"
                    for x in d.get("differentials") or []]
            if d.get("callBackMin"):
                bits.append(f"Call-Back Pay: {hm(d['callBackMin'])} short of the minimum - "
                            f"{money(d.get('callBackPay'), cur)}")
            g.line(_p("   ".join(bits), _LEFT, color=PURPLE, bold=True), BAND if band else None)
        _note_line(g, ds, segs, ctx, band)
    if week:
        week_line()

    t = card.get("totals") or {}
    worked = int(t.get("regMin") or 0) + int(t.get("otMin") or 0) + int(t.get("dtMin") or 0)
    ot = " · ".join(x for x in [hm(t["otMin"]) if t.get("otMin") else "",
                                f"{hm(t['dtMin'])} 2x" if t.get("dtMin") else ""] if x) or "-"
    i = g.add([_p("Total Worked", _LEFT, bold=True), "", "",
               _p(f"-{t['deductedMin']}m" if t.get("deductedMin") else "-", _RIGHT, bold=True),
               "", _p(hm(worked), _RIGHT, bold=True), "", _p(ot, _RIGHT, bold=True), "", "",
               _p(money(float(t.get("regPay") or 0) + float(t.get("otPay") or 0) + float(t.get("dtPay") or 0), cur),
                  _RIGHT, bold=True)])
    g.cmds += [("SPAN", (0, i), (2, i)), ("BACKGROUND", (0, i), (-1, i), HEAD)]
    for label, mk, pk in (("Sick", "sickMin", "sickPay"), ("Vacation", "vacationMin", "vacationPay"),
                          ("Personal", "personalMin", "personalPay")):
        if t.get(mk):
            i = g.add([_p(f"Time Off - {label}", _LEFT, color=RED, bold=True), "", "", "", _p(label, _LEFT),
                       _p(hm(t[mk]), _RIGHT, bold=True), "", "", "", "", _p(money(t.get(pk), cur), _RIGHT, bold=True)])
            g.cmds += [("SPAN", (0, i), (2, i)), ("BACKGROUND", (0, i), (-1, i), HEAD)]
    return g.table([62, 56, 56, 48, 84, 44, 46, 54, 146, 58, 66], hairlines=True)


def hourly_summary(card: dict, full: bool = False) -> list:
    """The HOURS / WAGE lines under the grid - the Time Sheet's summary box."""
    t = card.get("totals") or {}
    cur = card.get("currency") or "USD"
    rate = float(card.get("rate") or 0)
    split = len(card.get("rateSplits") or []) > 1

    def at(mult):
        return "" if split else f" at {money(rate * mult, cur)}/hr"

    rows = [(f"Total Regular hours{at(1)}", hd(t.get("regMin")), money(t.get("regPay"), cur)),
            (f"Total Overtime hours{at(1.5)}", hd(t.get("otMin")), money(t.get("otPay"), cur))]
    if t.get("dtMin"):
        rows.append((f"Total Double-time hours{at(2)}", hd(t["dtMin"]), money(t.get("dtPay"), cur)))
    for label, mk, pk in (("Sick", "sickMin", "sickPay"), ("Vacation", "vacationMin", "vacationPay"),
                          ("Personal", "personalMin", "personalPay")):
        if t.get(mk):
            rows.append((f"Total {label} hours{at(1)}", hd(t[mk]), money(t.get(pk), cur)))
    rows += [(f"{x.get('name')} (shift differential)", hd(x.get("min")), money(x.get("pay"), cur))
             for x in t.get("differentials") or []]
    if t.get("callBackMin"):
        rows.append((f"Call-Back Pay (minimum not worked){at(1)}", hd(t["callBackMin"]), money(t.get("callBackPay"), cur)))
    if t.get("holidayPay"):
        # A holiday before 11/01/2026 keeps the credit it was paid with.
        n = int(t.get("holidayDays") or 0)
        rows.append((f"Company holiday{'' if n == 1 else 's'} ({n} day{'' if n == 1 else 's'}, not worked)", "-",
                     money(t.get("holidayPay"), cur)))
    elif t.get("holidayDays"):
        # An hourly holiday is an unpaid day off (Neil, 11/04/2026): counted, never priced.
        n = int(t["holidayDays"])
        rows.append((f"Company holiday{'' if n == 1 else 's'} ({n} day{'' if n == 1 else 's'}) - office closed",
                     "-", "-"))
    if t.get("mealPremiumMin"):
        rows.append((f"Meal Premium ({int(t['mealPremiumMin']) // 60} x 1 hour of pay)", "-",
                     money(t.get("mealPremiumPay"), cur)))
    if t.get("restPremiumMin"):
        rows.append((f"Rest Premium ({int(t['restPremiumMin']) // 60} x 1 hour of pay)", "-",
                     money(t.get("restPremiumPay"), cur)))
    rows += _bonus_lines(card, cur)
    worked = t.get("workedMin")
    if worked is None:
        worked = int(t.get("regMin") or 0) + int(t.get("otMin") or 0) + int(t.get("dtMin") or 0)
    rows.append(("TOTALS", hd(worked), money(t.get("totalPay"), cur)))
    if "advanceRepayment" in t:      # salary_advance.py: comes off what is paid out
        rows += _advance_lines(card, cur, "-")
        rows.append(("NET PAY", "", money(t.get("netPay"), cur)))
    rows.append(("TOTAL EDITED PUNCHES", str(int(t.get("editedPunches") or 0)), ""))
    rows.append(("MISSING PUNCHES", str(int(t.get("missingPunches") or 0)), ""))
    if full:     # HR's paper copy: the break lines the screen shows beside the totals
        for label, key, sign in (("BREAK TIME", "breakMin", ""), ("PAID BREAKS", "paidBreakMin", "+"),
                                 ("AUTO-LUNCH DEDUCTED", "deductedMin", "-")):
            if t.get(key):
                rows.append((label, f"{sign}{hm(t[key])}", ""))
    return rows


def _bonus_lines(card: dict, cur: str, hours: str = "-") -> list:
    """One summary line per bonus, with why (Neil, Oct 22) - already in totalPay."""
    return [(f"Bonus: {b.get('description') or ''}", hours, f"+{money(b.get('amount'), cur)}")
            for b in card.get("bonuses") or []]


def _advance_lines(card: dict, cur: str, hours: str = "-") -> list:
    """One line per salary advance installment taken this period
    (salary_advance.py, Oct 27 2026)."""
    return [("Salary Advance Repayment", hours, f"-{money(x.get('applied'), cur)}")
            for x in card.get("advanceRepayments") or [] if float(x.get("applied") or 0) > 0]


def fixed_rows(card: dict, ctx: dict) -> Table:
    cur = card.get("currency") or "USD"
    g = _Grid(["Date", "Day", "In", "Out", "Category", "Total Hours", "Effect on Pay"])
    by_date = {d["date"]: d for d in card.get("days") or []}
    for n, fd in enumerate(card.get("fixedDays") or []):
        ds = fd["date"]
        segs = (by_date.get(ds) or {}).get("segments") or []
        band = n % 2 == 1
        status = _STATUS.get(fd.get("status"), (fd.get("status") or "").replace("_", " ").title())
        # A missed day covered by approved time off is named after it.
        if fd.get("timeOff") and fd.get("status") in ("absent", "half"):
            status = f"{fd['timeOff']} · Half Day" if fd["status"] == "half" else fd["timeOff"]
        if fd.get("holidayName") and fd.get("status", "").startswith("holiday"):
            status = f"{status}: {fd['holidayName']}"
        leave = bool(fd.get("leaveClass"))
        effect = (_p(f"-{money(fd['deduct'], cur)}", color=RED, bold=True) if fd.get("deduct")
                  else _p(f"+{money(fd['bonus'], cur)}", color=BLUE, bold=True) if fd.get("bonus")
                  else _p("no change", color=DIM))
        date_cell = _p(day_label(ds), _LEFT, color=RED if leave else None, bold=True, italic=True)
        day_cell = _p(status, color=RED if leave or fd.get("status") == "absent" else None, bold=True)
        if fd.get("status") == "weekend_worked" and card.get("weekendPay") is False:
            status = "Weekend Worked"   # weekend pay is India only (Charmi, 11/06/2026)
            day_cell = _p(status, bold=True)
        if card.get("indiaPolicy"):
            # India Contractor policy (Oct 27 2026): the day's credit, its pool
            # hours, and Extra Time instead of weekend pay.
            if fd.get("status") == "weekend_worked":
                status = "Weekend Worked"
            if fd.get("leaveCovered"):
                status = f"{status} (Paid Leave)"
            bits = [_CREDIT.get(fd.get("credit") or "", "")] if fd.get("dayKind") in ("scheduled", "half_holiday") else []
            if fd.get("poolMin"):
                bits.append(f"Pool {hm(fd['poolMin'])}")
            if fd.get("recoveredHalves"):
                bits.append("Recovered" if fd["recoveredHalves"] == fd.get("missingHalves") else "Half Recovered")
            sub = " · ".join(b for b in bits if b)
            color = RED if leave or fd.get("status") == "absent" else INK
            day_cell = Paragraph(f'<font color="#{color.hexval()[2:]}"><b>{escape(status)}</b></font>'
                                 + (f'<br/><font color="#{DIM.hexval()[2:]}" size="6.5">{escape(sub)}</font>' if sub else ""),
                                 _sz(_CELL))
            effect = (_p(f"-{money(fd['deduct'], cur)}", color=RED, bold=True) if fd.get("deduct")
                      else _p(f"+{money(fd['extraPay'], cur)} Extra Time", color=BLUE, bold=True) if fd.get("extraPay")
                      else _p("no change", color=DIM))
        if not segs:
            g.add([date_cell, day_cell, _p("-"), _p("-"), _p("-"), _p("-"), effect], band)
        top = len(g.rows)
        for si, seg in enumerate(segs):
            seg_top = g.add([date_cell if si == 0 else "", day_cell if si == 0 else "",
                             _time_cell(seg.get("inR") or seg.get("in"), seg.get("inId") or "", ctx),
                             _time_cell(seg.get("outR") or seg.get("out"), seg.get("outId") or "", ctx),
                             _p(seg.get("category") or "-"), _p(hm(seg.get("workedMin")), bold=True),
                             effect if si == 0 else ""], band)
            for b in seg.get("breaks") or []:
                g.add(["", _p("Break", color=DIM, italic=True),
                       _time_cell(b.get("start"), b.get("startId") or "", ctx),
                       _time_cell("" if b.get("implicit") else b.get("end"), b.get("endId") or "", ctx),
                       "", "", ""], band)
            g.span_down((4, 5), seg_top, len(g.rows) - 1)
        if segs:
            g.span_down((0, 6), top, len(g.rows) - 1)
        _auto_line(g, segs, band)
        _note_line(g, ds, segs, ctx, band)
    return g.table([84, 130, 84, 84, 158, 80, 100])


def fixed_summary(card: dict) -> list:
    t = card.get("totals") or {}
    cur = card.get("currency") or "USD"
    split = len(card.get("rateSplits") or []) > 1
    # As the screen words it (missedText): "Sick x2", "Sick x2 + 1 half", "Sick x1 half".
    reasons = " · ".join(
        f"{m.get('label')} x{m.get('full')}" + (f" + {m.get('half')} half" if m.get("half") else "")
        if m.get("full") else f"{m.get('label')} x{m.get('half')} half"
        for m in t.get("missedReasons") or [])
    missed = (f"Missed days ({t.get('missedFullDays', 0)} full"
              + (f", {t['missedHalfDays']} half" if t.get("missedHalfDays") else "") + ")"
              + (f": {reasons}" if reasons else ""))
    wk = int(t.get("weekendDaysWorked") or 0)
    if card.get("indiaPolicy"):
        # India Contractor policy (Oct 27 2026): what is deducted is what the
        # month-end reconciliation left unpaid; Extra Time replaces weekend pay.
        unpaid = (f"Unpaid days after reconciliation ({t.get('missedFullDays', 0)} full"
                  + (f", {t['missedHalfDays']} half" if t.get("missedHalfDays") else "") + ")"
                  + (f": {reasons}" if reasons else ""))
        et = (card["indiaPolicy"].get("extraTime") or {})
        return [("Fee this month (pro-rated by day)" if split else "Monthly fee", "",
                 money(t.get("salaryForPeriod", t.get("monthlySalary")), cur)),
                (unpaid, "", f"-{money(t['deduction'], cur)}" if t.get("deduction") else money(0, cur)),
                (f"Extra Time ({et.get('multiplier', 1.35)} x daily / {et.get('hoursPerDay', 9)} per approved hour)",
                 hm(t.get("extraTimeMin")) if t.get("extraTimeMin") else "",
                 f"+{money(t['extraTimePay'], cur)}" if t.get("extraTimePay") else money(0, cur)),
                *_bonus_lines(card, cur, ""),
                ("INVOICE AMOUNT THIS MONTH", "", money(t.get("totalPay"), cur)),
                ("TOTAL HOURS WORKED", hd(t.get("workedMin")), ""),
                ("MISSING PUNCHES", str(int(t.get("missingPunches") or 0)), "")]
    biweekly = card.get("periodKind") == "biweekly"
    return [("Salary this period (bi-weekly)" if biweekly else "Salary this month (pro-rated by day)" if split else "Monthly salary", "",
             money(t.get("salaryForPeriod", t.get("monthlySalary")), cur)),
            (missed, "", f"-{money(t['deduction'], cur)}" if t.get("deduction") else money(0, cur)),
            *([(f"Weekend pay ({wk} day{'' if wk == 1 else 's'}, {card.get('weekendMultiplier') or 1.35} x daily by hours)",
                "", f"+{money(t['weekendBonus'], cur)}" if t.get("weekendBonus") else money(0, cur))]
              if card.get("weekendPay") is not False else []),
            *_bonus_lines(card, cur, ""),
            *_advance_lines(card, cur, ""),
            ("NET PAY THIS PERIOD" if biweekly else "NET PAY THIS MONTH", "", money(t.get("netPay", t.get("totalPay")), cur)),
            ("TOTAL HOURS WORKED", hd(t.get("workedMin")), ""),
            ("MISSING PUNCHES", str(int(t.get("missingPunches") or 0)), "")]


def _days_words(halves) -> str:
    d = int(halves or 0) / 2
    return f"{d:g} day{'' if d == 1 else 's'}"


def india_reconciliation(card: dict) -> list:
    """The Month-End Reconciliation and the Extra Time lines with their notes
    (India Contractor policy, Oct 27 2026) - the same figures the card shows,
    printed above the employee's signature."""
    ip = card.get("indiaPolicy") or {}
    r = ip.get("reconciliation") or {}
    t = card.get("totals") or {}
    cur = card.get("currency") or "INR"
    et = ip.get("extraTime") or {}
    recovered = int(r.get("recoveredHalves") or 0)
    rec_note = (f"rounded up from a {hm(r.get('remainderMin'))} remainder" if r.get("roundedUp")
                else f"{hm(r.get('poolUsedMin'))} of the pool used" if recovered else "")
    rows = [("Scheduled workdays", f"{int(r.get('scheduledDays') or 0)}"),
            ("Credits earned (hours worked and paid leave)", _days_words(r.get("earnedHalves"))),
            ("Missing", _days_words(r.get("missingHalves"))),
            ("Pool hours (excess and incomplete-day hours)", hm(r.get("poolMin"))),
            ("Half days recovered", f"{recovered}" + (f" ({rec_note})" if rec_note else "")),
            ("Unpaid days", _days_words(r.get("unpaidHalves"))),
            ("Extra Time", f"{hm(r.get('extraTimeMin'))} x {money(et.get('rate'), cur)} = "
                           f"{money(r.get('extraTimePay'), cur)}"),
            ("Total", money(t.get("totalPay"), cur))]
    if int(r.get("upcomingDays") or 0):
        rows.insert(3, ("Days not over yet (never deducted)", f"{int(r['upcomingDays'])}"))
    tbl = Table([[_p(a, _LEFT, bold=(a == "Total")), _p(b, _LEFT, bold=(a == "Total"))] for a, b in rows],
                colWidths=[WIDTH * 0.45, WIDTH * 0.55])
    tbl.setStyle(TableStyle([("GRID", (0, 0), (-1, -1), 0.4, LINE), ("BACKGROUND", (0, len(rows) - 1), (-1, -1), BAND),
                             ("TOPPADDING", (0, 0), (-1, -1), 2), ("BOTTOMPADDING", (0, 0), (-1, -1), 2)]))
    out = [Paragraph("Month-End Reconciliation", _H2), Spacer(1, 4), tbl]
    claims = [fd for fd in card.get("fixedDays") or [] if fd.get("claim")]
    if claims:
        data = [[_p(h, bold=True) for h in ("Date", "Status", "Claimed", "Approved", "Amount", "Work Done")]]
        for fd in claims:
            c = fd["claim"]
            note = c.get("note") or ""
            if c.get("status") == "declined" and c.get("decisionNote"):
                note += f" (Declined: {c['decisionNote']})"
            data.append([_p(day_label(fd["date"])), _p((c.get("status") or "").title()), _p(hm(c.get("claimedMin"))),
                         _p(hm(c.get("approvedMin")) if c.get("status") == "approved" else "-"),
                         _p(money(fd.get("extraPay"), cur) if fd.get("extraPay") else "-"), _p(note, _LEFT)])
        ct = Table(data, colWidths=[60, 60, 55, 55, 80, WIDTH - 310])
        ct.setStyle(TableStyle([("GRID", (0, 0), (-1, -1), 0.4, LINE), ("BACKGROUND", (0, 0), (-1, 0), HEAD),
                                ("VALIGN", (0, 0), (-1, -1), "TOP")]))
        out += [Spacer(1, 8), Paragraph("Extra Time Claims", _H2), Spacer(1, 4), ct]
    return out + [Spacer(1, 12)]


def _summary_table(rows: list, fixed: bool) -> Table:
    data = [[_p(""), _p("HOURS", _HEAD), _p("AMOUNT" if fixed else "WAGE", _HEAD)]]
    data += [[_p(a, _RIGHT, bold=a.isupper()), _p(b, _LEFT, bold=a.isupper()), _p(c, _LEFT, bold=a.isupper())]
             for a, b, c in rows]
    # Full width under the grid (Charmi, Oct 20); the figures sit left under
    # their left-set headers (Neil, 11/06/2026).
    t = Table(data, colWidths=[WIDTH - 240, 120, 120])
    cmds = [("GRID", (0, 0), (-1, -1), 0.4, LINE), ("BACKGROUND", (0, 0), (-1, 0), HEAD),
            ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
            ("TOPPADDING", (0, 0), (-1, -1), max(0.3, _LEVELS[_DENSITY.get()][2] - 0.5)),
            ("BOTTOMPADDING", (0, 0), (-1, -1), max(0.6, _LEVELS[_DENSITY.get()][3] - 0.5))]
    cmds += [("BACKGROUND", (0, i + 1), (-1, i + 1), BAND) for i, (a, _b, _c) in enumerate(rows) if a.isupper()]
    t.setStyle(TableStyle(cmds))
    return t


def _box(c, x, w, h, lift=0.0) -> list:
    """A field box in Nexus Sign's convention (normalized, top-left), from a
    point `lift` above the current drawing origin's baseline."""
    x0, y0 = c.absolutePosition(x, 0)
    pw, ph = PAGE
    return [round(x0 / pw, 4), round((ph - (y0 + lift + h)) / ph, 4), round(w / pw, 4), round(h / ph, 4)]


class _SignatureLine(Flowable):
    """The employee's signature and date lines. It records, as it is drawn,
    the page and the boxes where the signature and the date belong, into
    `spot` (sign / date, page)."""
    SIGN_X, SIGN_W, SIGN_H = 110, 330, 28
    DATE_X, DATE_W, DATE_H = 500, 140, 22
    BASE = 12      # the lines' height inside the flowable

    def __init__(self, label: str, spot: dict):
        super().__init__()
        self.label, self.spot = label, spot

    def wrap(self, _aw, _ah):
        return WIDTH, self.BASE + self.SIGN_H + 6

    def draw(self):
        c, b = self.canv, self.BASE
        c.setFillColor(INK)
        c.setFont("Helvetica-Bold", 9)
        c.drawString(0, b + 12, self.label)
        c.setStrokeColor(DIM)
        c.setLineWidth(0.6)
        c.line(self.SIGN_X, b, self.SIGN_X + self.SIGN_W, b)
        c.line(self.DATE_X, b, self.DATE_X + self.DATE_W, b)
        c.setFillColor(DIM)
        c.setFont("Helvetica", 7)
        c.drawString(self.SIGN_X, b - 9, "Signature")
        c.drawString(self.DATE_X, b - 9, "Date")
        c.saveState()
        c.translate(0, b)
        self.spot.update(page=c.getPageNumber() - 1, sign=_box(c, self.SIGN_X, self.SIGN_W, self.SIGN_H),
                         date=_box(c, self.DATE_X, self.DATE_W, self.DATE_H, 5))
        c.restoreState()


class _SignedOnBox(Flowable):
    """The Approval History's last row: the date the employee signs. Nexus
    Sign stamps it (a second date field), so the history reads employee,
    manager and HR with their dates (Charmi, Oct 20). Records spot['history']
    = {page, box}."""
    W, H = 110, 16

    def __init__(self, spot: dict):
        super().__init__()
        self.spot = spot

    def wrap(self, _aw, _ah):
        return self.W, self.H

    def draw(self):
        c = self.canv
        c.setStrokeColor(DIM)
        c.setLineWidth(0.6)
        c.line(0, 1, self.W, 1)
        self.spot["history"] = {"page": c.getPageNumber() - 1, "box": _box(c, 0, self.W, self.H - 2, 2)}


_HCELL = ParagraphStyle("hcell", parent=_LEFT, fontSize=8.5, leading=10.5)
_H2 = ParagraphStyle("h2", parent=_TEXT, fontName="Helvetica-Bold", fontSize=10.5, leading=13)


def _history_table(ctx: dict, spot: dict) -> Table:
    """Every step the time sheet went through, oldest first, then the
    employee's signature - which finalizes it."""
    def cell(text, **kw):
        return _p(text, _HCELL, **kw)
    data = [[cell("Step", bold=True), cell("By", bold=True), cell("Date and Time", bold=True), cell("Note", bold=True)]]
    for h in ctx.get("approval_history") or []:
        data.append([cell(h.get("step") or "", bold=True), cell(h.get("by") or ""), cell(h.get("when") or ""),
                     cell(h.get("note") or "-", color=None if h.get("note") else DIM)])
    data.append([cell(ctx.get("sign_step") or "Signed by employee - finalizes the time sheet", bold=True), cell(ctx["name"]),
                 _SignedOnBox(spot), cell("Signature above", color=DIM)])
    t = Table(data, colWidths=[210, 150, 130, WIDTH - 490], repeatRows=1)
    t.setStyle(TableStyle([("GRID", (0, 0), (-1, -1), 0.4, LINE), ("BACKGROUND", (0, 0), (-1, 0), HEAD),
                           ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
                           ("TOPPADDING", (0, 0), (-1, -1), 3), ("BOTTOMPADDING", (0, 0), (-1, -1), 3.5),
                           ("LEFTPADDING", (0, 0), (-1, -1), 5), ("RIGHTPADDING", (0, 0), (-1, -1), 5)]))
    return t


def _signature_page(ctx: dict, spot: dict) -> list:
    """Page 2: what the employee attests (and, for California staff, the meal
    and rest break statement), their signature and date, then the Approval
    History."""
    muted = ParagraphStyle("muted", parent=_TEXT, textColor=DIM)
    box = Table([[Paragraph("<br/><br/>".join(f"<b>{escape(s)}</b>" for s in ctx["attestation"]),
                            ParagraphStyle("att", parent=_TEXT, fontSize=9.5, leading=13))]], colWidths=[WIDTH])
    box.setStyle(TableStyle([("BOX", (0, 0), (-1, -1), 0.8, DIM), ("LEFTPADDING", (0, 0), (-1, -1), 10),
                             ("RIGHTPADDING", (0, 0), (-1, -1), 10), ("TOPPADDING", (0, 0), (-1, -1), 8),
                             ("BOTTOMPADDING", (0, 0), (-1, -1), 9)]))
    parts = [Paragraph("Employee Attestation", _H2), Spacer(1, 4), box]
    parts += [Spacer(1, 3)] + [Paragraph(escape(s), muted) for s in ctx.get("sign_note") or []]
    parts += [Spacer(1, 22), _SignatureLine("Employee", spot), Spacer(1, 22),
              Paragraph("Approval History", _H2), Spacer(1, 4), _history_table(ctx, spot)]
    return parts


_TITLE = ParagraphStyle("title", fontName="Helvetica-Bold", fontSize=17, leading=20, textColor=INK)
_PERIOD = ParagraphStyle("period", parent=_TEXT, fontSize=12.5, leading=14, alignment=2)
_FIELD = ParagraphStyle("field", parent=_TEXT, fontSize=9.5, leading=12)


def _label(text: str) -> str:
    return f'<font name="Helvetica-Bold" size="6.5" color="#6b6b75">{escape(text.upper())}</font>'


def _title_row(title: str, period: str) -> Table:
    """The title on the left, the pay period on the right, on one line."""
    t = Table([[Paragraph(escape(title), _TITLE),
                Paragraph(f"{_label('Pay Period')}<br/><b>{escape(period)}</b>", _PERIOD)]],
              colWidths=[WIDTH * 0.6, WIDTH * 0.4])
    t.setStyle(TableStyle([("VALIGN", (0, 0), (-1, -1), "BOTTOM"), ("LEFTPADDING", (0, 0), (-1, -1), 0),
                           ("RIGHTPADDING", (0, 0), (-1, -1), 0), ("TOPPADDING", (0, 0), (-1, -1), 0),
                           ("BOTTOMPADDING", (0, 0), (-1, -1), 0)]))
    return t


def _header_fields(fields: list) -> Table:
    """One boxed row of labeled fields: [(label, value, bold)]. Columns share
    the width by how long their values are, so a long company name gets room."""
    weights = [max(len(str(v)), len(lbl), 10) for lbl, v, _b in fields]
    total = sum(weights)
    cells = [Paragraph(f"{_label(lbl)}<br/>{'<b>' if b else ''}{escape(str(v))}{'</b>' if b else ''}", _FIELD)
             for lbl, v, b in fields]
    t = Table([cells], colWidths=[WIDTH * w / total for w in weights])
    t.setStyle(TableStyle([("BOX", (0, 0), (-1, -1), 0.6, LINE), ("INNERGRID", (0, 0), (-1, -1), 0.6, LINE),
                           ("VALIGN", (0, 0), (-1, -1), "TOP"), ("LEFTPADDING", (0, 0), (-1, -1), 7),
                           ("RIGHTPADDING", (0, 0), (-1, -1), 7), ("TOPPADDING", (0, 0), (-1, -1), 4),
                           ("BOTTOMPADDING", (0, 0), (-1, -1), 5)]))
    return t


def render(card: dict, ctx: dict) -> tuple[bytes, dict]:
    """The Time Sheet PDF and where its signature goes: (bytes, spot), spot =
    {page, sign: [x, y, w, h], date: [x, y, w, h], history: {page, box}}.
    `ctx`: start, end, pay_type, entity (the person's company), name, code,
    dept, period, kind, generated, notes, punch_meta, time(iso, punch_id) ->
    '8:45 AM', us_date, names_in(text) -> text with emails as names,
    attestation (lines), sign_note (lines), approval_history ([{step, by,
    when, note}])."""
    fixed = ctx["pay_type"] == "fixed"
    cur = card.get("currency") or "USD"
    # The header is who and what period only (Charmi, Oct 20): no email, no OT
    # rule or version (HR's, not the employee's), and the approvals live on
    # page 2. "Time Sheet", not "... for Greens Global": not everyone is.
    # Laid out as labeled fields under a title / pay period row (Neil,
    # 11/06/2026, option B; no Employee Code).
    who = [("Employee", ctx["name"], True)]
    if ctx.get("entity"):
        who.append(("Company", ctx["entity"], False))
    if ctx.get("dept"):
        who.append(("Department", ctx["dept"], False))
    pay = [("Pay Type", ctx["kind"], False),
           ("Monthly Salary", money(card.get("monthlySalary"), cur), False) if fixed
           else ("Pay Rate", f"{money(card.get('rate'), cur)}/hr", False)]
    top = [_header_fields(who + pay)]
    splits = card.get("rateSplits") or []
    if len(splits) > 1:
        key = "monthlySalary" if fixed else "rate"
        unit = "/mo" if fixed else "/hr"
        top += [Spacer(1, 3), Paragraph("Pay rate changed: " + " · ".join(
            (f"Through {ctx['us_date'](s.get('through'))}" if i == 0 else f"From {ctx['us_date'](s.get('from'))}")
            + f" at {money(s.get(key), cur)}{unit}" for i, s in enumerate(splits)),
            ParagraphStyle("splits", parent=_TEXT, fontSize=8, textColor=DIM))]
    # Page 1 is the whole card down to Missing Punches on one page however many
    # punches it has (tighter rows first, a whole-page shrink only past the
    # last step); page 2 is the signature (Charmi, Oct 20).
    for lvl in range(len(_LEVELS)):
        token = _DENSITY.set(lvl)
        try:
            page1 = [_title_row("Time Sheet", ctx["period"]), Spacer(1, 6), *top, Spacer(1, 8),
                     fixed_rows(card, ctx) if fixed else hourly_rows(card, ctx), Spacer(1, 8),
                     _summary_table(fixed_summary(card) if fixed else hourly_summary(card, bool(ctx.get("paper_note"))), fixed)]
        finally:
            _DENSITY.reset(token)
        if sum(f.wrap(WIDTH, HEIGHT)[1] for f in page1) <= HEIGHT:
            break
    spot = {}
    story = [KeepInFrame(WIDTH, HEIGHT, page1, mode="shrink"), PageBreak(),
             _title_row("Time Sheet - Signature And Approval", ctx["period"]), Spacer(1, 6),
             _header_fields(who),
             *([Spacer(1, 4), Paragraph(escape(ctx["paper_note"]),
                                        ParagraphStyle("paper", parent=_TEXT, alignment=1, fontSize=8.5, textColor=DIM))]
               if ctx.get("paper_note") else []),
             Spacer(1, 14),
             # India Contractor policy (Oct 27 2026): the reconciliation the
             # signature vouches for, above it.
             *(india_reconciliation(card) if fixed and card.get("indiaPolicy") else []),
             *_signature_page(ctx, spot), Spacer(1, 12),
             Paragraph(f"Generated by Nexus on {escape(ctx['generated'])}",
                       ParagraphStyle("gen", parent=_TEXT, fontSize=7.5, textColor=DIM))]

    def later(cv, _doc):
        # A short running head so a loose page still says whose time sheet it is.
        cv.saveState()
        cv.setFont("Helvetica", 7.5)
        cv.setFillColor(DIM)
        cv.drawString(MARGIN, PAGE[1] - 20, f"Time Sheet - {ctx['name']} - {ctx['period']}")
        cv.restoreState()

    buf = io.BytesIO()
    doc = SimpleDocTemplate(buf, pagesize=PAGE, leftMargin=MARGIN, rightMargin=MARGIN, topMargin=TOP,
                            bottomMargin=BOTTOM, title=f"Time Sheet - {ctx['name']} - {ctx['period']}")
    doc.build(story, onLaterPages=later)
    return buf.getvalue(), spot
