"""California protected leave: Bereavement and Reproductive Loss (Neil,
12/03/2026). The ONE rule for who has it, when a request is protected, and
who may refuse it - read by the time-off routes (timeclock.request_timeoff /
decide_timeoff), the approval hint (timeoff_recommend), the Approvals row
(approvals_inbox._time_off_row) and the request form's reason list.

The law (check the statute's current text with counsel before relying on it):
  * Bereavement - Gov. Code 12945.7 (AB 1949, since 01/01/2023): employers
    with 5 or more employees; the employee has worked here 30 days before the
    leave starts; up to 5 days for the death of a spouse, child, parent,
    sibling, grandparent, grandchild, domestic partner or parent-in-law; the
    days need not be in a row but must be used within 3 months of the death.
    It may be unpaid; the EMPLOYEE may choose to use vacation, personal, sick
    or comp time. The employer may ask for proof within 30 days of the first
    day of leave (death certificate, published obituary, or a written note
    from a mortuary, funeral home, burial society, crematorium, religious
    institution or government agency) and must keep it confidential.
    Refusing, interfering with or retaliating against it is unlawful.
  * Reproductive Loss - Gov. Code 12945.6 (SB 848, since 01/01/2024): the
    same employers and 30 days; up to 5 days per event (a failed adoption or
    surrogacy, a miscarriage, a stillbirth, an unsuccessful assisted
    reproduction), at most 20 days in 12 months, within 3 months of the
    event. The statute gives the employer no right to ask for proof.

Neil's calls (12/03/2026): California employees only (the same "California
employee" rule as the Employee Handbook - employee_handbook.applies);
unpaid unless the person picks their own Vacation or Sick hours (his
11/02/2026 "no US paid bereavement balance" stands); Reproductive Loss in
the same build; HR MAY ask for proof of a death, never required, and Nexus
never stores the document - HR records only that it was seen.

How a request is handled:
  * Protected (every rule below holds when it is filed): the approver
    ACKNOWLEDGES it - Decline is not offered, the server refuses one from
    anybody but HR for the person (who may correct a request whose facts
    were wrong, always with a note), and Second Approval By HR is skipped.
  * Not protected (worked here under 30 days, a relative the law does not
    name, past the 3 months, over the days): an ordinary request, decided
    as usual, with the reasons on the row - and still only HR may decline it.
  * Always confidential: the relative, the day of the loss and the note are
    seen by the person, their approvers and HR, never the team.
  * Filed even while self-service requests are switched off: the law gives
    the right, a settings switch cannot take it away.
Nothing here approves, declines or pays anything by itself.
"""
from __future__ import annotations

from datetime import date, timedelta

from sqlalchemy import func
from sqlalchemy.orm import Session

import models

BEREAVEMENT = "bereavement"
REPRODUCTIVE_LOSS = "reproductive_loss"
# Not a type of its own: a mark the employee MAY put on a personal, sick or
# vacation request - it is for a serious health condition, theirs or a family
# member's (Neil, 12/29/2026). CFRA leave (Gov. Code 12945.2) may apply, so
# only HR may decline it, and HR decides whether the law protects it. Nexus
# never asks: 2 CCR 11092(b)(4)(A) bars asking whether paid time off is for a
# CFRA reason, so the box is optional and the form says so.
FAMILY_MEDICAL = "family_medical"
TYPE_NAMES = {BEREAVEMENT: "Bereavement", REPRODUCTIVE_LOSS: "Reproductive Loss"}

# (key, words people see). The first eight are the relatives 12945.7 names.
RELATIONSHIPS = (
    ("spouse", "Spouse"),
    ("domestic_partner", "Domestic Partner"),
    ("child", "Child"),
    ("parent", "Parent"),
    ("parent_in_law", "Parent-in-Law"),
    ("sibling", "Sibling"),
    ("grandparent", "Grandparent"),
    ("grandchild", "Grandchild"),
    ("other", "Someone Else"),
)
COVERED = frozenset(k for k, _ in RELATIONSHIPS if k != "other")
_REL_LABEL = dict(RELATIONSHIPS)

DAYS_PER_LOSS = 5           # both kinds, per death / per event
REPRO_YEAR_CAP = 20         # Reproductive Loss, days in 12 months
WAIT_DAYS = 30              # employed this long before the leave starts
WINDOW_MONTHS = 3           # used within this long of the loss
PROOF_DAYS = 30             # HR may ask within this long of the first day off
PAY_WITH = ("", "vacation", "sick")   # '' = unpaid
# What HR may record as seen (12945.7(f)).
PROOF_KINDS = ("Death Certificate", "Published Obituary", "Funeral Home or Mortuary Letter",
               "Burial Society or Crematorium Letter", "Religious Institution Letter",
               "Government Agency Letter")


def kind_of(type_name: str) -> str:
    """'bereavement' / 'reproductive_loss' for a request type's name, else ''."""
    t = " ".join((type_name or "").replace("_", " ").split()).lower()
    for k, name in TYPE_NAMES.items():
        if t == name.lower():
            return k
    return ""


def relationship_label(key: str) -> str:
    return _REL_LABEL.get((key or "").strip(), "")


def is_ca_employee(db: Session, emp) -> bool:
    """A California employee - the Employee Handbook's rule, the ONE place
    that says who that is (People record's State when picked, else
    work_state.resolve; never a contractor, guest or someone outside the
    US)."""
    import employee_handbook
    try:
        return bool(employee_handbook.applies(db, emp))
    except Exception:  # noqa: BLE001 - an unknown state is "not shown", never a 500
        return False


def _emp(db: Session, email: str):
    em = (email or "").strip().lower()
    if not em:
        return None
    return (db.query(models.NexusEmployee)
            .filter(func.lower(models.NexusEmployee.work_email) == em).first())


def offered(db: Session, email: str, emp=None) -> list:
    """The protected kinds this person may ask for: both, or none."""
    emp = emp if emp is not None else _emp(db, email)
    return [BEREAVEMENT, REPRODUCTIVE_LOSS] if is_ca_employee(db, emp) else []


def form_payload(db: Session, email: str) -> dict:
    """What the request form needs: the kinds this person has and the lists."""
    kinds = offered(db, email)
    return {"protectedKinds": [{"key": TYPE_NAMES[k], "kind": k} for k in kinds],
            "relationships": [{"key": k, "label": v} for k, v in RELATIONSHIPS] if kinds else [],
            "proofKinds": list(PROOF_KINDS) if kinds else []}


def _day(v) -> date | None:
    try:
        return date.fromisoformat(str(v or "")[:10])
    except (TypeError, ValueError):
        return None


def _us(d: date | None) -> str:
    return d.strftime("%m/%d/%Y") if d else ""


def add_months(d: date, n: int) -> date:
    """The same day n months on, the month's last day when it has none
    (11/30 + 3 months = 02/28)."""
    y, m = divmod(d.month - 1 + n, 12)
    y, m = d.year + y, m + 1
    nxt = date(y + (m // 12), (m % 12) + 1, 1)
    return date(y, m, min(d.day, (nxt - timedelta(days=1)).day))


def request_days(start_date: str, end_date: str, start_time: str = "", end_time: str = "") -> float:
    """How many days a request takes from the five: its weekdays (a span of
    weekend days only counts those days - a person who works weekends); a
    part day is its hours over 8, never more than 1."""
    d0, d1 = _day(start_date), _day(end_date or start_date)
    if not d0 or not d1 or d1 < d0:
        return 0.0
    if start_time and end_time and d0 == d1:
        try:
            h0, m0 = (int(x) for x in start_time.split(":")[:2])
            h1, m1 = (int(x) for x in end_time.split(":")[:2])
            return round(min(1.0, max(0.0, ((h1 * 60 + m1) - (h0 * 60 + m0)) / 480.0)), 2)
        except ValueError:
            return 1.0
    span = (d1 - d0).days + 1
    weekdays = sum(1 for i in range(span) if (d0 + timedelta(days=i)).weekday() < 5)
    return float(weekdays or span)


def _row_days(r) -> float:
    return request_days(r.start_date, r.end_date, getattr(r, "start_time", "") or "",
                        getattr(r, "end_time", "") or "")


def _fmt_days(v: float) -> str:
    return f"{round(v, 2):g}"


def validate(kind: str, relationship: str, loss_date: str, pay_with: str,
             start_date: str, today: str = "") -> None:
    """The form's own mistakes, as a ValueError the route turns into a 400.
    Eligibility is NOT checked here - an ineligible request is still filed."""
    if kind not in TYPE_NAMES:
        raise ValueError("Pick Bereavement or Reproductive Loss.")
    loss = _day(loss_date)
    if not loss:
        raise ValueError("Add the date of the loss.")
    t = _day(today) or date.today()
    if loss > t + timedelta(days=1):    # a day's grace for time zones
        raise ValueError("The date of the loss can't be in the future.")
    start = _day(start_date)
    if start and start < loss:
        raise ValueError("The leave starts on or after the date of the loss.")
    if kind == BEREAVEMENT and relationship not in _REL_LABEL:
        raise ValueError("Pick who died.")
    if (pay_with or "") not in PAY_WITH:
        raise ValueError("Pay with must be Unpaid, Vacation or Sick.")


def check(db: Session, *, email: str, kind: str, relationship: str, loss_date: str,
          start_date: str, end_date: str, start_time: str = "", end_time: str = "",
          exclude_id: str = "", emp=None) -> dict:
    """{"protected": bool, "why": [sentences when not], "days": n,
    "usedBefore": m} - whether the law protects this request as filed.
    Unknown facts (no start date on file) never take protection away."""
    em = (email or "").strip().lower()
    emp = emp if emp is not None else _emp(db, em)
    why: list[str] = []
    if not is_ca_employee(db, emp):
        why.append("Only California employees have this protected leave.")
    start, loss = _day(start_date), _day(loss_date)
    hired = _day(getattr(emp, "start_date", "") if emp is not None else "")
    if hired and start and (start - hired).days < WAIT_DAYS:
        why.append(f"Started work {_us(hired)} - the law covers people who have worked here "
                   f"{WAIT_DAYS} days before the leave starts.")
    if kind == BEREAVEMENT and relationship not in COVERED:
        why.append("The law names spouses, domestic partners, children, parents, parents-in-law, "
                   "siblings, grandparents and grandchildren.")
    end = _day(end_date or start_date)
    if loss and end:
        last = add_months(loss, WINDOW_MONTHS)
        if end > last:
            why.append(f"Ends after {_us(last)}, three months after the loss.")
    days = request_days(start_date, end_date, start_time, end_time)
    # The other requests for the same loss that still stand.
    q = (db.query(models.TimeOffRequest)
         .filter(func.lower(models.TimeOffRequest.employee_email) == em,
                 models.TimeOffRequest.leave_kind == kind,
                 models.TimeOffRequest.status.in_(["pending", "approved"])))
    if exclude_id:
        q = q.filter(models.TimeOffRequest.id != exclude_id)
    others = q.all()
    same = [r for r in others if (r.loss_date or "")[:10] == (loss_date or "")[:10]
            and (kind != BEREAVEMENT or (r.relationship or "") == (relationship or ""))]
    used = sum(_row_days(r) for r in same)
    if used + days > DAYS_PER_LOSS + 1e-9:
        why.append(f"This makes {_fmt_days(used + days)} of {DAYS_PER_LOSS} days for this loss.")
    if kind == REPRODUCTIVE_LOSS and start:
        year_ago = start - timedelta(days=365)
        in_year = sum(_row_days(r) for r in others
                      if (_day(r.start_date) or date.min) > year_ago)
        if in_year + days > REPRO_YEAR_CAP + 1e-9:
            why.append(f"This makes {_fmt_days(in_year + days)} of {REPRO_YEAR_CAP} days "
                       "of Reproductive Loss leave in 12 months.")
    return {"protected": not why, "why": why, "days": days, "usedBefore": used}


def stamp(row, verdict: dict) -> None:
    """Keep the verdict on the request as it was when filed."""
    row.protected = 1 if verdict.get("protected") else 0
    row.protected_why = "\n".join(verdict.get("why") or [])[:900]


def why_of(row) -> list:
    return [s for s in (getattr(row, "protected_why", "") or "").split("\n") if s.strip()]


def is_protected(row) -> bool:
    return bool((getattr(row, "leave_kind", "") or "") and int(getattr(row, "protected", 0) or 0))


def draw_type(row) -> str:
    """The name a request draws its balance by: the Vacation or Sick hours
    the person chose to use, else its own type (unpaid - no bucket)."""
    pw = (getattr(row, "pay_with", "") or "").strip()
    return pw or (getattr(row, "type", "") or "")


def may_refuse(db: Session, row, viewer_email: str) -> bool:
    """Whether this viewer may DECLINE the request. Any ordinary request: yes
    (the route's other checks still apply). A Bereavement or Reproductive
    Loss request: only HR for the person."""
    if not (getattr(row, "leave_kind", "") or ""):
        return True
    import hr_access
    me = (viewer_email or "").strip().lower()
    return bool(me) and hr_access.is_hr_for(db, me, (row.employee_email or "").strip().lower())


def refuse_message(row) -> str:
    if is_protected(row):
        return ("California protects this leave, so it can't be declined - acknowledge it. "
                "If something about it looks wrong, ask HR.")
    if (getattr(row, "leave_kind", "") or "") == FAMILY_MEDICAL:
        return "This may be protected family or medical leave, so only HR can decline it. You can approve it."
    return "Only HR can decline Bereavement or Reproductive Loss leave."


def bell_line(row) -> str:
    """The approver's bell sentence: never the relative or the note."""
    if not (getattr(row, "leave_kind", "") or ""):
        return ""
    if row.leave_kind == FAMILY_MEDICAL:
        return " HR needs to review this request, and only HR can decline it."
    if is_protected(row):
        return " California protects this leave - please acknowledge it; it can't be declined."
    return " Not protected by California law - see the request for why."


def proof_window_open(row, today: str) -> bool:
    """HR may ask for proof within 30 days of the first day of leave."""
    start, t = _day(row.start_date), _day(today)
    return bool(start and t and (t - start).days <= PROOF_DAYS)


def serialize(row, visible: bool, viewer_is_hr: bool) -> dict:
    """The protected-leave fields of one request for the time-off payload.
    `visible`: the viewer may read the confidential parts."""
    kind = getattr(row, "leave_kind", "") or ""
    if not kind or (kind == FAMILY_MEDICAL and not visible):
        return {}      # that it is medical is as private as the note
    if kind == FAMILY_MEDICAL:
        return {"leaveKind": kind, "protected": False}
    out = {"leaveKind": kind, "protected": is_protected(row),
           "payWith": getattr(row, "pay_with", "") or "",
           "relationship": "", "relationshipLabel": "", "lossDate": "", "protectedWhy": []}
    if visible:
        out.update(relationship=row.relationship or "", relationshipLabel=relationship_label(row.relationship),
                   lossDate=row.loss_date or "", protectedWhy=why_of(row))
        if kind == BEREAVEMENT:
            out["proof"] = {"askedAt": row.proof_asked_at or "", "receivedAt": row.proof_received_at or "",
                            "kind": (row.proof_kind or "") if viewer_is_hr else ""}
    return out
