"""Corrective Action - the incident catalog (Neil, 12/07/2026).

Every item a supervisor can report, from the Greens Storage incident report
draft (Rev. 12/2026), as data the screens and the rules read. It ships as code
first (one release, with tests); an editable copy under Settings comes later.

An item is ONE thing that happened. A case has one primary item and up to two
related ones, so "third late arrival in 12 months" stays a clean count.

Item keys:
  code      stable id, stored on the case (never renamed)
  category  CATEGORIES key
  label     what the screen and the notice say
  fields    detail fields: {key, label, type, options?, unit?, required?}
            type: number | choice | text | yesno | money
  hold      always goes to HR Hold (R3) - the reason in plain words
  hold_if   (details) -> reason or '' : a hold that depends on the details
  closes_if (details) -> reason or '' : not an incident at all (R16)
  pay       which Time Sheet pay line the case points at (never priced here):
            meal | rest | overtime | reporting | punch
  guidance  steps the supervisor sees on screen (R4 - R6)

Nothing in this file prices pay. California meal / rest premiums, overtime and
reporting time are worked out by the Time Sheet engine and California Review;
a case only says where to look.
"""
from __future__ import annotations

# ── Categories ─────────────────────────────────────────────────────────────

CATEGORIES = [
    # key, label, group, the default "What is expected" on a notice
    ("attendance", "Attendance and Timekeeping", "attendance",
     "Arrive ready to work at your scheduled start time, take your breaks as scheduled, punch in and out "
     "accurately yourself, and tell your supervisor at least 2 hours before your shift if you will be late "
     "or absent."),
    ("cash", "Cash and Payments", "conduct",
     "Follow the cash handling and close-out procedure every shift: count the drawer, record every payment "
     "in Cubby, and make each deposit on time."),
    ("dress", "Dress and Appearance", "conduct",
     "Wear the company uniform and badge, safe closed-toe footwear and clean clothing on every shift."),
    ("customers", "Behavior With Customers", "conduct",
     "Treat every customer with courtesy and respect, keep a professional tone, and never share a tenant's "
     "information with anyone who is not authorized to receive it."),
    ("coworkers", "Behavior With Coworkers", "conduct",
     "Treat coworkers with respect, cooperate on shared work, and raise concerns with your supervisor or HR "
     "rather than with other employees."),
    ("policy", "Company Policy", "conduct",
     "Follow company policy and the approved rates, and complete every lien, overlock and auction step as "
     "written. Ask your supervisor before making any exception."),
    ("directions", "Following Directions", "conduct",
     "Carry out reasonable instructions from your supervisor as given. If you disagree with an instruction, "
     "raise it with your supervisor before acting."),
    ("duties", "Responsibility for Duties", "conduct",
     "Complete the opening and closing checklists, return calls and leads the same day, and finish your "
     "assigned tasks before the end of your shift."),
    ("honesty", "Honesty and Records", "conduct",
     "Keep every time record, log, checklist and Cubby entry accurate and complete, and answer questions "
     "about your work honestly."),
    ("technology", "Technology and Data", "conduct",
     "Use only your own logins, look up tenant records only for a business reason, and never delete or alter "
     "records without approval."),
    ("fitness", "Fitness for Duty", "conduct",
     "Report to work fit to perform your duties safely."),
    ("safety", "Safety", "conduct",
     "Follow every safety procedure, use the required protective equipment, and keep exits and fire "
     "equipment clear."),
]
CATEGORY = {k: {"key": k, "label": lbl, "group": grp, "expect": exp} for k, lbl, grp, exp in CATEGORIES}


def _n(key, label, unit="", required=True):
    return {"key": key, "label": label, "type": "number", "unit": unit, "required": required}


def _c(key, label, options, required=True):
    return {"key": key, "label": label, "type": "choice", "options": list(options), "required": required}


def _t(key, label, required=False):
    return {"key": key, "label": label, "type": "text", "required": required}


def _yn(key, label, required=True):
    return {"key": key, "label": label, "type": "yesno", "required": required}


def _money(key, label, required=True):
    return {"key": key, "label": label, "type": "money", "required": required}


def _num(details: dict, key: str) -> float:
    try:
        return float((details or {}).get(key) or 0)
    except (TypeError, ValueError):
        return 0.0


SENT_HOME = "Sent home by the company"

# ── Attendance and timekeeping ─────────────────────────────────────────────

ATTENDANCE = [
    {"code": "late_arrival", "label": "Late Arrival",
     "fields": [_n("minutes_late", "Minutes late", "minutes"),
                _c("notice", "Did they call ahead?", ["Called ahead", "No notice"])]},
    {"code": "left_early", "label": "Left Early",
     "fields": [_n("minutes_early", "Minutes early", "minutes"),
                _c("approval", "Was it approved?", ["Approved", "Not approved", SENT_HOME])],
     "closes_if": lambda d: ("Sent home by the company - not an incident. Check reporting time pay on the Time Sheet."
                             if (d or {}).get("approval") == SENT_HOME else ""),
     "pay_if": lambda d: "reporting" if (d or {}).get("approval") == SENT_HOME else ""},
    {"code": "long_meal", "label": "Long Meal Break",
     "fields": [_n("minutes_taken", "Minutes taken", "minutes")],
     "note": "The allowed meal period is 30 minutes."},
    {"code": "long_rest", "label": "Long Rest Break",
     "fields": [_n("minutes_taken", "Minutes taken", "minutes")],
     "note": "The allowed rest break is 10 minutes."},
    {"code": "meal_break", "label": "Short, Late or Missed Meal Break",
     "fields": [_c("what", "What happened", ["Under 30 minutes", "Started after the 5th hour", "Skipped",
                                              "Worked through"])],
     "pay": "meal"},
    {"code": "rest_break", "label": "Short or Missed Rest Break",
     "fields": [_c("what", "What happened", ["Under 10 minutes", "Skipped"])],
     "pay": "rest"},
    {"code": "unauthorized_ot", "label": "Unauthorized Overtime",
     "fields": [_n("hours_over", "Hours over", "hours"),
                _c("kind", "Which limit", ["Over 8 in a day", "Over 12 in a day", "Over 40 in a week",
                                           "7th day in a row"])],
     "pay": "overtime",
     "note": "The overtime is paid in full whatever is decided here; the discipline is about the approval."},
    {"code": "ncns", "label": "No Call / No Show",
     "fields": [_n("days", "Days in a row", "days"),
                _t("attempts", "Contact attempts, with times", required=True),
                _yn("emergency_called", "Emergency contact called?")],
     "hold_if": lambda d: ("Three or more days in a row - HR decides on job abandonment."
                           if _num(d, "days") >= 3 else "")},
    {"code": "late_calloff", "label": "Late Call-Off",
     "fields": [_n("minutes_before", "Minutes before the shift they called", "minutes")],
     "note": "Company policy: call at least 2 hours before the shift."},
    {"code": "sick_callins", "label": "Repeated Sick Call-Ins",
     "fields": [_n("count_month", "Call-ins this month", "times"),
                _t("pattern", "Pattern seen (for example, Mondays)")],
     "sick": True,
     "note": "Sick time within the protected paid sick balance can never count against anyone. HR checks it."},
    {"code": "running_late", "label": "Called In Running Late",
     "fields": [_n("count_month", "Times this month", "times"),
                _n("avg_minutes", "Average minutes late", "minutes")]},
    {"code": "punch_issue", "label": "Missed or Wrong Punch",
     "fields": [_c("what", "What happened", ["Forgot to punch", "Punched for someone else", "Edited the time"])],
     "pay": "punch",
     "hold_if": lambda d: ("A punch made for someone else or an edited time is an honesty question - HR handles it."
                           if (d or {}).get("what") in ("Punched for someone else", "Edited the time") else "")},
    {"code": "offsite_punch", "label": "Punch From an Unapproved Location",
     "fields": [_c("punch", "Which punch", ["Clock in", "Clock out", "Break"]),
                _n("minutes", "Minutes affected", "minutes"),
                _yn("working", "Were they working at the time?"),
                _t("preapproved_by", "Pre-approved by (leave blank if nobody)")],
     "pay": "punch",
     "closes_if": lambda d: ("Pre-approved by " + d["preapproved_by"].strip() + " - not an incident."
                             if ((d or {}).get("preapproved_by") or "").strip() else "")},
    {"code": "left_site", "label": "Left Site During Shift",
     "fields": [_n("minutes", "Minutes away", "minutes")]},
]
for _it in ATTENDANCE:
    _it["category"] = "attendance"


def _conduct(category: str, rows: list, extra: list) -> list:
    """rows: (code, label, hold reason or '')."""
    out = []
    for code, label, hold in rows:
        it = {"code": code, "label": label, "category": category, "fields": [dict(f) for f in extra]}
        if hold:
            it["hold"] = hold
        out.append(it)
    return out


_HARASS = ("Possible harassment - HR investigates. Do not discuss it further with the people involved.")
_THREAT = "Threats or intimidation - HR handles this now. If anyone is in danger, call 911."

CONDUCT = (
    _conduct("cash", [
        ("cash_short", "Cash Drawer Short", ""),
        ("cash_over", "Cash Drawer Over", ""),
        ("deposit_late", "Deposit Late", ""),
        ("deposit_missing", "Deposit Missing", "A missing deposit always goes to HR."),
        ("unapproved_adjust", "Unapproved Refund, Discount or Fee Waiver", ""),
        ("payment_not_recorded", "Payment Not Entered in Cubby", ""),
        ("closeout_skipped", "Close-Out Not Done", ""),
    ], [_money("amount", "Amount", required=False), _t("cubby_ref", "Cubby transaction reference")])
    + _conduct("dress", [
        ("no_uniform", "No Uniform or Badge", ""),
        ("unsafe_clothing", "Unsafe Footwear or Clothing", ""),
        ("unclean_clothing", "Clothing Not Clean", ""),
        ("dress_other", "Other Dress Issue", ""),
    ], [_t("description", "Description", required=True)])
    + _conduct("customers", [
        ("rude_customer", "Rude to a Customer", ""),
        ("raised_voice", "Raised Voice", ""),
        ("profanity", "Profanity", ""),
        ("refused_service", "Refused Service", ""),
        ("shared_tenant_info", "Shared Tenant Information", "Tenant information was shared - HR reviews the privacy side."),
        ("customer_complaint", "Customer Complaint Received", ""),
    ], [_t("complaint_date", "Complaint date"), _t("tenant_unit", "Tenant or unit")])
    + _conduct("coworkers", [
        ("rude_coworker", "Rude to a Coworker", ""),
        ("threats", "Threats or Intimidation", _THREAT),
        ("gossip", "Disruptive Gossip", ""),
        ("refused_cooperate", "Refused to Cooperate", ""),
        ("harassment", "Possible Harassment", _HARASS),
    ], [_t("names", "People involved", required=True)])
    + _conduct("policy", [
        ("side_deal", "Side Deal With a Customer", "A side deal with a customer - HR investigates."),
        ("false_promise", "False Promise to a Customer", ""),
        ("missed_commitment", "Missed Commitment", ""),
        ("off_rate", "Quoted Off the Approved Rate", ""),
        ("lien_step", "Skipped a Lien, Overlock or Auction Step", ""),
        ("keys_codes", "Gate Codes or Keys Misused", ""),
        ("unit_entry", "Unauthorized Unit Entry", "Entry into a unit without authorization - HR investigates."),
        ("personal_use", "Personal Use of Property or Vehicle", ""),
        ("phone_use", "Phone Use", ""),
        ("policy_other", "Other Policy", ""),
    ], [_t("unit", "Unit number"), _t("rate", "Rate quoted vs approved")])
    + _conduct("directions", [
        ("not_followed", "Did Not Follow an Instruction", ""),
        ("other_way", "Did a Task Another Way After Correction", ""),
        ("refused_assignment", "Refused an Assignment", ""),
    ], [_t("instruction_date", "Date of the instruction", required=True), _t("given_by", "Given by", required=True),
        _n("times", "Times repeated", "times", required=False)])
    + _conduct("duties", [
        ("checklist", "Open or Close Checklist Not Done", ""),
        ("lock_check", "Lock Check Not Done", ""),
        ("calls_leads", "Calls or Leads Not Returned", ""),
        ("cleanouts", "Cleanouts or Move-Outs Not Done", ""),
        ("reports", "Reports Not Done", ""),
        ("blamed_others", "Blamed Others", ""),
        ("left_work", "Left Work for the Next Shift", ""),
    ], [_t("task_ref", "Checklist date or task")])
    + _conduct("honesty", [
        ("falsified", "Falsified a Time Card, Log or Checklist", "An honesty question - HR handles it."),
        ("inaccurate_cubby", "Inaccurate Cubby Entries", "An honesty question - HR handles it."),
        ("dishonest", "Dishonest When Asked", "An honesty question - HR handles it."),
    ], [_t("record_ref", "Record reference", required=True)])
    + _conduct("technology", [
        ("shared_login", "Shared a Password or Cubby Login", ""),
        ("misused_permissions", "Misused Permissions", ""),
        ("tenant_lookup", "Looked Up a Tenant Without a Reason", "A tenant lookup without a reason - HR reviews the privacy side."),
        ("personal_accounts", "Personal Use of Company Accounts", ""),
        ("deleted_records", "Deleted or Altered Records", "Deleted or altered records - HR investigates."),
    ], [_t("audit_ref", "Cubby audit log reference")])
    + _conduct("fitness", [
        ("unfit", "Appeared Impaired or Unfit for Work",
         "Fitness for duty - HR handles it. Document only what you saw at work."),
    ], [_t("observed", "What you observed (speech, balance, odor, behavior)", required=True),
        _yn("sent_home_safely", "Sent home safely?"), _yn("not_driving", "Kept from driving?")])
    + _conduct("safety", [
        ("ppe", "Protective Equipment Not Used", ""),
        ("ladder", "Unsafe Ladder Use", ""),
        ("vehicle", "Unsafe Golf Cart or Vehicle Use", ""),
        ("propane", "Propane Fill Procedure Not Followed", ""),
        ("dump_station", "Dump Station Procedure Not Followed", ""),
        ("lockout", "Lockout / Tagout Not Followed", ""),
        ("blocked_exit", "Blocked Exit or Fire Equipment", ""),
        ("safety_other", "Other Safety", ""),
    ], [_t("where", "Where on site", required=True)])
)

GUIDANCE = {
    "harassment": ["HR is handling this. Do not discuss discipline with the employee.",
                   "Write down only what you saw or were told, with dates.",
                   "Do not ask the people involved to keep it secret, and do not investigate it yourself."],
    "threats": ["If anyone is in danger, call 911 first.",
                "HR is handling this. Do not discuss discipline with the employee.",
                "Write down the exact words used, where and when, and who saw it."],
    "unfit": ["Do not let them drive. Arrange a ride home.",
              "No drug or alcohol testing without HR's approval.",
              "Document only what you saw at work. Off-duty cannabis use cannot be the basis for discipline in California."],
}

# "Other" closes every category (Charmi, 12/29/2026). It says nothing by itself,
# so its description is required and printed beside it on the notice.
OTHER = [
    ("attendance", "Other Attendance Issue", ""),
    ("cash", "Other Cash Issue", ""),
    ("customers", "Other Customer Issue", ""),
    ("coworkers", "Other Coworker Issue", ""),
    ("directions", "Other Instruction Issue", ""),
    ("duties", "Other Duty Issue", ""),
    ("honesty", "Other Honesty Issue", "An honesty question - HR handles it."),
    ("technology", "Other Technology Issue", ""),
    ("fitness", "Other Fitness Issue", "Fitness for duty - HR handles it. Document only what you saw at work."),
]

ITEMS = ATTENDANCE + CONDUCT + [it for c, label, hold in OTHER for it in _conduct(c, [(f"{c}_other", label, hold)], [])]
ITEM = {it["code"]: it for it in ITEMS}
for _it in ITEMS:
    if _it["code"].endswith("_other") and not any(f["key"] == "description" for f in _it["fields"]):
        _it["fields"].insert(0, _t("description", "Description, in a few words", required=True))
GUIDANCE["fitness_other"] = GUIDANCE["unfit"]
for _code, _steps in GUIDANCE.items():
    ITEM[_code]["guidance"] = _steps

# Every conduct category needs at least one piece of evidence (a note, a
# reference, a witness or a file).
def needs_evidence(category: str) -> bool:
    return CATEGORY.get(category, {}).get("group") == "conduct"


# ── The supervisor's screening question and HR's protected-reason check ────

SCREEN_QUESTION = ("Did the employee mention illness or a medical appointment, family care, pregnancy, a "
                   "disability, a leave, jury duty or court, being a crime victim, a child's school, a death in "
                   "the family, military duty, voting, emergency duty, a supervisor's instruction, or workload?")

PROTECTED = [
    ("medical", "Their own illness, injury or a medical appointment, or paid sick leave"),
    ("family_care", "Caring for a family member, or family or medical leave"),
    ("pregnancy", "Pregnancy or a pregnancy-related condition"),
    ("disability", "A disability or a request for an accommodation"),
    ("court", "Jury duty, a court appearance, or crime victim leave (including judicial proceedings)"),
    ("school", "A child's school or child care activity"),
    ("bereavement", "A death in the family or a reproductive loss"),
    ("military", "Military duty"),
    ("voting", "Voting"),
    ("emergency_duty", "Volunteer emergency duty"),
    ("injury_claim", "A work injury report or a workers' compensation claim"),
    ("complaint", "A recent complaint about pay, safety, harassment or another legal right"),
    ("wages_talk", "Discussing wages or working conditions with coworkers"),
    ("off_duty", "Lawful off-duty conduct, including off-duty cannabis use"),
    ("instruction", "A supervisor's instruction, or more work than could be done in the time"),
]
PROTECTED_KEYS = [k for k, _ in PROTECTED]

EVIDENCE_KINDS = [
    ("observation", "What I saw"),
    ("witness", "Witness"),
    ("cubby", "Cubby record or audit log"),
    ("cash_count", "Cash count"),
    ("gate_log", "Gate log"),
    ("video", "Video"),
    ("complaint", "Customer complaint"),
    ("instruction", "Earlier written instruction"),
    ("timesheet", "Time Sheet"),
    ("other", "Other"),
]
EVIDENCE_KIND = dict(EVIDENCE_KINDS)

# Words that describe a person rather than what they did (the facts check).
LABEL_WORDS = ("lazy", "attitude", "always", "never", "careless", "useless", "terrible", "bad employee",
               "doesn't care", "does not care", "unprofessional")


def labels_in(text: str) -> list:
    import re
    low = (text or "").lower()
    return [w for w in LABEL_WORDS if re.search(rf"\b{re.escape(w)}\b", low)]


# ── Levels ─────────────────────────────────────────────────────────────────

LEVELS = [
    ("coaching", "Documented Coaching"),
    ("verbal", "Verbal Warning"),
    ("written", "Written Warning"),
    ("final", "Final Written Warning"),
    ("suspension", "Suspension"),
    ("termination", "Termination Review"),
]
LEVEL = dict(LEVELS)
# The progressive ladder the suggestion walks. Suspension sits beside Final.
LADDER = ["coaching", "verbal", "written", "final", "termination"]
RANK = {"coaching": 0, "verbal": 1, "written": 2, "final": 3, "suspension": 3, "termination": 4}
NOTICE_LEVELS = ("coaching", "verbal", "written", "final", "suspension")
NEEDS_APPROVAL = ("suspension", "termination")
# A manager issues Coaching, Verbal and Written straight away; these go to HR first (Neil, 12/07/2026).
HR_FIRST_LEVELS = ("final", "suspension", "termination")
FOLLOW_UP_DAYS = {"coaching": 30, "verbal": 30, "written": 60, "final": 90, "suspension": 90}
CLOSE_DECISIONS = [("no_action", "No Action"), ("not_incident", "Not an Incident")]

CONSEQUENCE = ("If the expectations above are not met, further corrective action may follow, up to and "
               "including termination of employment.")
ACKNOWLEDGMENT = ("My signature confirms that I received this notice and that it was discussed with me. It does "
                  "not mean I agree with it. I may add comments on this notice or attach a written response, which will be "
                  "kept with this notice in my personnel file.")


# A contractor gets the same notice in a contractor's words (Pranshu, 12/29/2026).
CONTRACTOR_CONSEQUENCE = ("If the expectations above are not met, further action may follow, up to and including "
                          "the end of the contract.")
CONTRACTOR_ACKNOWLEDGMENT = ACKNOWLEDGMENT.replace("my personnel file", "my contractor file")


def item_label(code: str) -> str:
    return ITEM.get(code, {}).get("label") or code


def item_words(code: str, details) -> str:
    """The label, with the description beside an "Other" item."""
    said = str((details or {}).get("description") or "").strip() if code.endswith("_other") else ""
    return f"{item_label(code)} ({said.rstrip('.')})" if said else item_label(code)


def public() -> dict:
    """What the screens need (no lambdas)."""
    def it(i):
        return {"code": i["code"], "label": i["label"], "category": i["category"], "fields": i["fields"],
                "hold": bool(i.get("hold")), "holdText": i.get("hold") or "", "note": i.get("note", ""),
                "pay": i.get("pay", ""), "guidance": i.get("guidance", []), "sick": bool(i.get("sick"))}
    return {
        "categories": [{"key": k, "label": lbl, "group": grp, "expect": exp, "needsEvidence": grp == "conduct"}
                       for k, lbl, grp, exp in CATEGORIES],
        "items": [it(i) for i in ITEMS],
        "screenQuestion": SCREEN_QUESTION,
        "protected": [{"key": k, "label": lbl} for k, lbl in PROTECTED],
        "evidenceKinds": [{"key": k, "label": lbl} for k, lbl in EVIDENCE_KINDS],
        "levels": [{"key": k, "label": lbl, "notice": k in NOTICE_LEVELS, "needsApproval": k in NEEDS_APPROVAL,
                    "hrFirst": k in HR_FIRST_LEVELS, "followUpDays": FOLLOW_UP_DAYS.get(k, 0)}
                   for k, lbl in LEVELS],
        "closeDecisions": [{"key": k, "label": lbl} for k, lbl in CLOSE_DECISIONS],
        "labelWords": list(LABEL_WORDS),
        "consequence": CONSEQUENCE,
        "acknowledgment": ACKNOWLEDGMENT,
    }
