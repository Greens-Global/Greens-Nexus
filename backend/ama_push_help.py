"""What a push error means and how to fix it (Visesh, 12/23/2026: "the error
messages needs to be more descriptive and rule out how to fix it also").

ONE rule, `explain`, read by the Push page, its History, a push's results, the
entry's own panel and Approvals. Worked out from the error as it was kept, so
an old error reads the new way with no new push. Words only: it never decides
whether a change is sent. Intacct's own message travels along as `raw`.
"""
from __future__ import annotations

import re
from typing import Optional

import ama_review

_SUPPORT = re.compile(r"\s*\[Support ID:[^\]]*\]", re.I)
_REF = re.compile(r"\bR-[0-9a-f]{8}: ", re.I)
_CROSS = re.compile(r"source entity|balanced? (?:across|within each|for) entit", re.I)
_MISMATCH = re.compile(r"Line (\d+): ([A-Z_]+) (.+?) in Intacct, (.+?) sent\.")
_MISSING = re.compile(r"missing the (.+?) dimension for the Account (\S+) on line no\. (\d+)", re.I)
_MOVED = "new record numbers"
_NO_RETRY_IT = "Pushing again won't help. Send it to IT."
_BANK_CHECK = ("In Cash Management > Bank transactions, find the amount. If it says Matched or Cleared, "
               "press Checked In Intacct.")
# Since 12/24/2026 the push names the source entity (ama_review.inter_entity).
_AGAIN = ("Push again: Nexus now asks Intacct to add the lines that balance each entity. "
          "If it's still refused, book it in Intacct as an inter-entity entry,")
_NAMES = {field: label for field, label in ama_review.LINE_FIELDS.values()}


def _money(v) -> str:
    try:
        return f"${abs(float(v or 0)):,.2f}"
    except (TypeError, ValueError):
        return ""


def _in_entity(code: str, entities: list[str]) -> str:
    """Which of the named entities a location belongs to ('' = cannot tell)."""
    if code in entities:
        return code
    hits = [e for e in entities if e[:2] == code[:2]]
    return hits[0] if len(hits) == 1 else ""


def other_side(before: Optional[dict], row: Optional[dict]) -> str:
    """The one line opposite the moved one ("11455 VENMO-Archana"), from the
    entry as the push read it. '' unless there is exactly one."""
    lines = (before or {}).get("lines") or []
    amount = float((row or {}).get("amount") or 0)
    opposite = [ln for ln in lines if ama_review.signed(ln) * amount < 0]
    if len(opposite) != 1:
        return ""
    return " ".join(x for x in (opposite[0].get("accountNo") or "", opposite[0].get("accountTitle") or "") if x)


def _cross_entity(text: str, row: dict, other: str) -> tuple[str, str]:
    listed = re.search(r"for Entities ([\d, ]+)", text)
    entities = re.findall(r"\d+", listed.group(1)) if listed else re.findall(r"entity (\d+) would be", text, re.I)
    was, to = str(row.get("location") or ""), str(row.get("toLocation") or "")
    a, b = _in_entity(was, entities) or was, _in_entity(to, entities) or to
    if a and b and a != b:
        side = f"the other side ({other})" if other else "the other side of the entry"
        what = f"This moves {_money(row.get('amount'))} from entity {a} to {b}, but {side} stays in {a}."
        return what, f"{_AGAIN} or change the location back to {was}."
    return ("This change leaves the entry out of balance between two entities, and Intacct refuses that.",
            f"{_AGAIN} or change the location back.")


def _own_words(text: str) -> str:
    """Intacct's main sentence, without "Intacct:", the Support ID and what
    follows it."""
    s = re.sub(r"^Intacct:\s*", "", _SUPPORT.split(text)[0]).strip()
    return s if not s or s[-1] in ".!?" else s + "."


def _took_it(text: str) -> tuple[str, str]:
    """Intacct took the update, but it did not read back as sent."""
    hit = _MISMATCH.search(text)
    if hit:
        n, field, got, sent = hit.groups()
        # Project-Job went out as PROJECTID until 12/23/2026 (it is CLASSID).
        name = "Project-Job" if field == "PROJECTID" else _NAMES.get(field, field.title())
        left = f"left {name} blank" if got == "(none)" else f"kept {name} {got}"
        if field == "PROJECTID":
            return (f"The rest of the change went through, but Intacct {left} on line {n} ({sent} was sent).",
                    "Push again; this was fixed on 12/23/2026.")
        return (f"The change went through, but Intacct {left} on line {n} ({sent} was sent).",
                f"Open the entry in Intacct, set {name} on line {n}, then press Checked In Intacct.")
    if _MOVED in text:
        return "The change went through, but Intacct renumbered a line.", _BANK_CHECK
    if "back failed" in text:
        return ("Intacct took the change, but Nexus could not read the entry back to confirm it.",
                "Open the entry in Intacct. If the change is there, press Checked In Intacct.")
    return (f"Intacct took the change, but the entry does not read as it was sent. {_own_words(text)}",
            "Open the entry in Intacct and correct it there, then press Checked In Intacct.")


def _refused(text: str, row: dict, other: str) -> tuple[str, str]:
    low = text.lower()
    if _CROSS.search(text):
        return _cross_entity(text, row, other)
    if "no credit card transaction line matches" in low:
        return ("Nexus can't find one card charge with this account and amount: the line may be several charges together.",
                "Refresh Ask My Accountant. If each charge now has its own row, push those; if not, make this change in Intacct.")
    if "credit card lines match this summary line" in low:
        return ("More than one card transaction line has this account and amount, so Nexus can't tell which one to change.",
                "Refresh Ask My Accountant. If each charge now has its own row, push those; if not, make this change in Intacct.")
    if "changed in intacct since the preview" in low:
        return "The entry changed in Intacct after it was previewed. Nothing was sent.", "Push again."
    if not low.startswith("intacct:"):
        # Nexus's own reason (a closed period, an allocation ...) already says both.
        return _REF.sub("", text).strip(), ""
    if re.search(r"inter-?entity", low) and re.search(r"mapping|relationship|not (?:been )?(?:set up|defined|found|configured)", low):
        return ("Intacct has no inter-entity accounts set up between these two entities, so it cannot add the lines that balance them. Nothing was changed.",
                "Set up the pair in Intacct (Company > Inter-entity account mapping), then send it again.")
    gap = _MISSING.search(text)
    if gap:                                           # the live test, 12/24/2026
        dim, account, n = gap.groups()
        return (f"Intacct needs a {dim} on every line of account {account}, and line {n} has none. Nothing was changed.",
                f"Pick the {dim} on line {n}, then send it again.")
    if "reconciled" in low:
        day = re.search(r"reconciled on (\d{2}/\d{2}/\d{4})", text)
        return (f"This entry was reconciled{f' on {day.group(1)}' if day else ''}, and Intacct won't change it.",
                "Push again. If it's still refused, un-reconcile it in Intacct first.")
    if "exchange rate type" in low:
        return ("Intacct refused the exchange rate Nexus sent.",
                "Push again; this was fixed on 12/22/2026. If it comes back, send it to IT.")
    if "partially editable" in low:
        # Not a lock (Charmi, 12/24/2026, IA-1056361: "could not find any card
        # transactions are locked"): Intacct names a field it will not take and
        # does not say why, so neither do we.
        f = re.search(r"Field (.+?)(?: key)? on line (\d+)", text)
        name = f.group(1) if f else "one of the fields"
        return (f"Intacct allows only some fields of this transaction to be edited, and refused {name}{f' on line {f.group(2)}' if f else ''}. Nothing was changed.",
                f"If you picked a new {f.group(1) if f else 'value for it'}, put the old one back and push again. If not, open the transaction in Intacct "
                "and check whether it was reconciled or paid, which can limit editing without showing as locked.")
    if "do not have permission" in low or "cannot be performed on objects" in low:
        return "Nexus's Intacct login isn't allowed to change this kind of entry.", _NO_RETRY_IT
    return _own_words(text), "Nothing was changed. Try once more, then send IT the details."


def explain(error: str, *, check: bool = False, row: Optional[dict] = None, other: str = "") -> Optional[dict]:
    """{what, fix, raw} for a push error, None when there is none. `check` =
    Intacct took the update (Check In Intacct). `row` = {amount, location,
    toLocation}. `raw` is Intacct's own message, '' when the words are Nexus's."""
    text = str(error or "").strip()
    if not text:
        return None
    what, fix = _took_it(text) if check else _refused(text, row or {}, other)
    return {"what": what, "fix": fix, "raw": text if text.lower().startswith("intacct:") else ""}


def sentence(help_: Optional[dict]) -> str:
    """The two parts as one line, for a place that shows plain text."""
    return " ".join(x for x in ((help_ or {}).get("what"), (help_ or {}).get("fix")) if x)


def row_of(r) -> dict:
    """What `explain` needs from a reclass row (an AccountingAmaLineReview)."""
    loc = (dict(getattr(r, "field_changes", None) or {}).get("location") or {})
    return {"amount": r.amount, "location": r.entity_code or "", "toLocation": str(loc.get("id") or "") if isinstance(loc, dict) else ""}
