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
_MOVED = "The entry's lines have new record numbers"      # ama_review.records_moved
_NO_RETRY_IT = "Pushing again won't help. Send it to IT."
_BANK_CHECK = ("Do not push it again. In Cash Management > Bank transactions, find the amount. If it does not say "
               "Matched or Cleared, match it again there. Then press Checked In Intacct.")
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


def _only_moved(text: str) -> bool:
    """The new record numbers are ALL that differed: everything sent is in
    Intacct. With anything before it (an entity that does not balance, 12/23/2026)
    that comes first and is said instead."""
    return text.startswith(_MOVED)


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
    if _only_moved(text):
        return "The change went through, but Intacct renumbered a line.", _BANK_CHECK
    if "back failed" in text:
        return ("Intacct took the change, but Nexus could not read the entry back to confirm it.",
                "Open the entry in Intacct. If the change is there, press Checked In Intacct.")
    return (f"Intacct took the change, but the entry does not read as it was sent. {_own_words(text)}",
            "Open the entry in Intacct and correct it there, then press Checked In Intacct.")


# A field as Intacct's refusal names it -> as a card line is written.
_CARD_NAMES = {"account": "GLACCOUNTNO", "gl account": "GLACCOUNTNO", "department": "DEPARTMENTID", "location": "LOCATIONID", "item": "ITEMID",
               "class": "CLASSID", "customer": "CUSTOMERID", "vendor": "VENDORID", "employee": "EMPLOYEEID"}
_PAID = re.compile(r"(?<!un)(?<!not )paid", re.I)


def charge_of(before: Optional[dict], sent: Optional[dict]) -> Optional[dict]:
    """The card charge a push or the entry editor tried to change, as Intacct
    held it just before: {state, cleared, clearedOn, moved: {field: (was,
    now)}}. None when it was not a card charge; moved None = nothing was sent."""
    before, sent = before or {}, sent or {}
    t = before.get("charge")
    if not isinstance(t, dict):        # a push keeps its card transactions under "card"
        key = str(sent.get("recordNo") or "")
        t = next((c for c in before.get("card") or [] if key and str(c.get("recordNo")) == key), None)
    if not t:
        return None
    if sent.get("lines"):
        pairs = [(i, sent["lines"][i]) for i in sent.get("changed") or []]
    else:
        pairs = [(it["line"] - 1, it.get("fields") or {}) for it in sent.get("items") or [] if it.get("line")]
    moved: dict = {}
    for i, now in pairs:
        was = (t.get("lines") or [])[i].get("write") or {}
        for k in set(was) | set(now):
            a, b = str(was.get(k) or "").strip(), str(now.get(k) or "").strip()
            if a != b:
                moved.setdefault(k, (a, b))
    return {"state": str(t.get("state") or "").strip(), "cleared": t.get("cleared"), "clearedOn": str(t.get("clearedOn") or ""),
            "moved": moved if pairs else None}


def _partly_editable(text: str, charge: Optional[dict]) -> tuple[str, str]:
    """Intacct takes only some fields of the transaction. Not a lock (Charmi,
    12/24/2026, IA-1056361: "could not find any card transactions are
    locked"), and it does not say why - so what it held about the charge is
    said as read (paid, reconciled), never guessed."""
    f = re.search(r"Field (.+?)(?: key)? on line (\d+)", text)
    name = f.group(1) if f else ""
    charge = charge or {}
    moved, field = charge.get("moved"), _CARD_NAMES.get(name.lower(), "")
    was, now = (moved or {}).get(field) or ("", "")
    picked = bool(was or now)
    what = f"Intacct allows only some fields of this transaction to be edited, and refused {f'{name} on line {f.group(2)}' if f else 'one of the fields'}"
    what += f" ({was or 'blank'} to {now or 'blank'}). " if picked else ". "
    what += "Nothing was changed, not even the account. "
    state = charge.get("state") or ""
    first = "open the transaction and see which fields it lets you change"
    if str(charge.get("cleared") or "").strip().lower() not in ama_review._UNCLEARED:
        day = charge.get("clearedOn") or ""
        what += f"Intacct shows it as reconciled{f' on {ama_review._us(day)}' if len(day) == 10 else ''}, which can limit editing."
        first = "reopen the reconciliation and edit the charge"
    elif _PAID.search(state):
        what += f"Intacct shows it as {state}. A charge can be paid without being reconciled, and that can limit editing."
        first = "undo the payment and edit the charge"
    elif state:
        what += f"Intacct shows it as {state} and does not say why it is limited."
    else:
        what += "Intacct does not say why."
    if field and moved is not None and not picked:
        return (f"{what} This change did not touch {name}: Nexus sent it back as it was.",
                "Pushing again won't help. Make this change in Intacct, and send IT the entry number.")
    fix = f"In Intacct, {first}, or leave the charge as it is and book a journal entry that moves the amount."
    if picked:
        place = (moved or {}).get("LOCATIONID") if field != "LOCATIONID" else None
        return what, (f"{fix} Put {name} back to {was or 'blank'} and try again only if that is right"
                      f"{f' for location {place[1]}' if place and place[1] else ' for this charge'}; Intacct may then refuse another field.")
    return what, f"{fix} If you picked a new {name or 'value for that field'}, you can put the old one back and try again, but only if the old one is right."


def _refused(text: str, row: dict, other: str, charge: Optional[dict] = None) -> tuple[str, str]:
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
        return _partly_editable(text, charge)
    if "do not have permission" in low or "cannot be performed on objects" in low:
        return "Nexus's Intacct login isn't allowed to change this kind of entry.", _NO_RETRY_IT
    return _own_words(text), "Nothing was changed. Try once more, then send IT the details."


def explain(error: str, *, check: bool = False, row: Optional[dict] = None, other: str = "",
            charge: Optional[dict] = None) -> Optional[dict]:
    """{what, fix, raw} for a push error, None when there is none. `check` =
    Intacct took the update (Check In Intacct). `row` = {amount, location,
    toLocation}. `charge` = charge_of, for a card charge. `raw` is Intacct's
    own message, '' when the words are Nexus's. `inIntacct` (only when true):
    all of the change is there, so no screen offers to push it again - a person
    checks the bank match and says so."""
    text = str(error or "").strip()
    if not text:
        return None
    what, fix = _took_it(text) if check else _refused(text, row or {}, other, charge)
    out = {"what": what, "fix": fix, "raw": text if text.lower().startswith("intacct:") else ""}
    return {**out, "inIntacct": True} if check and _only_moved(text) else out


def sentence(help_: Optional[dict]) -> str:
    """The two parts as one line, for a place that shows plain text."""
    return " ".join(x for x in ((help_ or {}).get("what"), (help_ or {}).get("fix")) if x)


def row_of(r) -> dict:
    """What `explain` needs from a reclass row (an AccountingAmaLineReview)."""
    loc = (dict(getattr(r, "field_changes", None) or {}).get("location") or {})
    return {"amount": r.amount, "location": r.entity_code or "", "toLocation": str(loc.get("id") or "") if isinstance(loc, dict) else ""}
