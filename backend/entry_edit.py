"""The journal entry editor's rules (Neil, 12/23/2026: "We want to be able to
change, add lines, change amounts, everything, as long as it all remains in
balance and works with Intacct as intended. Absolute accuracy 100%").

Pure: nothing here reads or writes a database, Intacct or the network.
routers/accounting_entry_edit.py reads the entry, asks these rules, sends the
ONE update they build and reads the entry back through `verify`.

A draft is the WHOLE entry as it should read:
  {"header": {"date", "reference", "description"},
   "lines": [{"id", "record", "account", "side", "cents", "memo", <dims>, "removed", "ok"}]}
`record` is Intacct's own number of a line that is already there ('' = a new
line) and is the ONLY thing a line is matched by - never its place in the
list. Money is whole cents and a side (1 debit, -1 credit), never a float.

What Intacct does with the update (measured on 56 pushes, 12/15 - 12/23/2026):
  - a line sent with its RECORDNO is updated where it stands; one left out is
    deleted; one sent without a RECORDNO is new;
  - a line whose ACCOUNT changes sometimes comes back with a new RECORDNO,
    the lines beside it (the reconciled bank line) never did. So `verify`
    asks that every line NOT changed kept its number.
Every one of the 7,281 money entries since 07/01/2026 balances inside each
entity, not only in total, so a change that leaves an entity out is refused.

The live test (12/24/2026, entries 97445 and 97446): an entry moved across
entities comes back with Intacct's own due-to / due-from lines. They are never
on the draft (batch["interEntity"]): the update leaves them out and names the
source entity, and Intacct writes them again. Changing amounts, the date and
taking a line off in one post gave every CHANGED line a new RECORDNO.
"""
from __future__ import annotations

import hashlib
import json
import re
from decimal import Decimal, InvalidOperation
from typing import Optional

import ama_review

MAX_LINES = 300
MAX_CENTS = 10 ** 13                       # 100 billion: a typing slip, not an amount
REASON_MIN = 5

# The draft's keys -> Intacct's GLENTRY fields, and the words on the screen.
DIMS = {k: v[0] for k, v in ama_review.LINE_FIELDS.items()}          # location, department, vendor, customer, employee, project, item
FIELDS = {"account": "ACCOUNTNO", "memo": "DESCRIPTION", **DIMS}
LABELS = {"account": "Account", "memo": "Memo", "amount": "Amount", **{k: v[1] for k, v in ama_review.LINE_FIELDS.items()}}
HEADER_LABELS = {"date": "Posting Date", "reference": "Reference No.", "description": "Description"}
_HEAD = {"date": "BATCH_DATE", "reference": "REFERENCENO", "description": "BATCH_TITLE"}
# GLENTRY field -> the card line's field (CCPAYITEM).
_CARD = ama_review._CARD_FIELD

# Our own codes are not tidy (an item is "? - Ask my Accountant"), so a code is
# any short text on one line; Intacct says whether it has it.
CODE_MAX = 80
_CODE = re.compile(r"^[^<>\r\n\t]{1,80}$")
_ACCT = re.compile(r"^[A-Za-z0-9.\-]{1,24}$")
_ID = re.compile(r"^[A-Za-z0-9_-]{1,60}$")
_JOURNAL = re.compile(r"^[A-Z0-9_-]{1,20}$")
_DAY = re.compile(r"^\d{4}-\d{2}-\d{2}$")
GL_MODULES = ("2.GL", "GL")


class DraftError(ValueError):
    """The draft cannot be this entry (a line that is not on it, a bad amount)."""


# ── Money ────────────────────────────────────────────────────────────────────
def cents(v) -> Optional[int]:
    """Whole cents, or None when the value is not money to the cent."""
    try:
        d = Decimal(str(v if v not in (None, "") else "0").replace(",", ""))
    except InvalidOperation:
        return None
    c = d * 100
    return int(c) if d.is_finite() and c == c.to_integral_value() else None


def dollars(c: int) -> str:
    """12345 -> '123.45' (Intacct's TRX_AMOUNT: never signed)."""
    c = abs(int(c))
    return f"{c // 100}.{c % 100:02d}"


def money(c: int) -> str:
    c = abs(int(c))
    return f"{c // 100:,}.{c % 100:02d}"


def us_day(iso: str) -> str:
    return f"{iso[5:7]}/{iso[8:10]}/{iso[:4]}" if _DAY.match(iso or "") else (iso or "")


# ── The entry as read ────────────────────────────────────────────────────────
def is_card(batch: dict) -> bool:
    """A credit card charge, read as its one card transaction."""
    return bool(batch.get("charge"))


def is_new(batch: dict) -> bool:
    """An entry being written, not one Intacct has."""
    return bool(batch.get("new"))


def new_batch(journal: str, day: str) -> dict:
    """The entry nobody has written yet (Neil, 12/24/2026: "make sure we can
    CREATE a new journal entry using the same system too"): the same draft,
    checks, review and read-back as a change, starting from nothing."""
    return {"new": True, "recordNo": "", "journal": journal, "date": day, "title": "", "module": "2.GL", "state": "", "carry": {}, "uncarried": [], "lines": [], "source": "new"}


def base_draft(batch: dict) -> dict:
    """The draft that changes nothing."""
    if is_new(batch):
        return {"header": {"date": batch["date"], "reference": "", "description": "", "journal": batch["journal"], "reverse": "", "attach": True}, "lines": []}
    if is_card(batch):
        t = batch["charge"]
        lines = []
        for ln in t.get("lines") or []:
            w, c = ln["write"], cents(ln["write"].get("PAYMENTAMOUNT")) or 0
            lines.append({"id": f"r{ln['recordNo']}", "record": str(ln["recordNo"]), "account": w.get("GLACCOUNTNO", ""),
                          "side": -1 if c < 0 else 1, "cents": abs(c), "memo": w.get("DESCRIPTION", ""),
                          **{k: w.get(_CARD[f], "") for k, f in DIMS.items()}, "removed": False, "ok": False})
        return {"header": {"date": t.get("date") or "", "reference": t.get("recordId") or "", "description": t.get("description") or ""}, "lines": lines}
    lines = []
    for ln in batch.get("lines") or []:
        carry = ln.get("carry") or {}
        lines.append({"id": f"r{ln['recordNo']}", "record": str(ln["recordNo"]), "account": str(carry.get("ACCOUNTNO") or ln.get("accountNo") or ""),
                      "side": -1 if str(carry.get("TR_TYPE")) == "-1" else 1, "cents": abs(cents(carry.get("TRX_AMOUNT")) or 0),
                      "memo": str(carry.get("DESCRIPTION") or ""), **{k: ama_review.line_value(ln, f) for k, f in DIMS.items()},
                      "allocation": str(carry.get("ALLOCATION") or "").strip(),
                      "removed": False, "ok": False})
    c = batch.get("carry") or {}
    return {"header": {"date": batch.get("date") or "", "reference": str(c.get("REFERENCENO") or ""),
                       "description": str(c.get("BATCH_TITLE") or batch.get("title") or "")}, "lines": lines}


def fingerprint(batch: dict) -> str:
    return ama_review.fingerprint(batch)


def closed_entities(day: str, locations, parents: dict, opens: Optional[dict]) -> list[tuple[str, str]]:
    """[(entity, the day its books are open from)] for every entity of these
    locations whose books are closed on `day`, by Intacct's own date."""
    ents = sorted({ama_review.entity_of(loc, parents) for loc in locations if loc} - {""})
    return [(e, opens[e]) for e in ents if (opens or {}).get(e) and day and day < opens[e]]


def period(day: str, locations, closed_through: str, parents: dict, opens: Optional[dict]) -> dict:
    """{state: closed | open | unknown, text}: what is known about the period
    an entry is dated in. `open` is said only when every entity on the entry
    answered - never assumed. The date in AMA Settings says what is closed; a day
    after it is not thereby open (review, 01/01/2027)."""
    if closed_through and day and day <= closed_through:
        return {"state": "closed", "text": f"The books are closed through {us_day(closed_through)}."}
    shut = closed_entities(day, locations, parents, opens)
    if shut:
        return {"state": "closed", "text": " ".join(f"The books for entity {e} are closed before {us_day(d)}." for e, d in shut)}
    ents = {ama_review.entity_of(loc, parents) for loc in locations if loc}
    if day and ents and "" not in ents and all(e in (opens or {}) for e in ents):
        return {"state": "open", "text": ""}
    return {"state": "unknown", "text": "Intacct did not say whether this period is closed."}


def is_cleared(value) -> bool:
    """Anything Intacct says but a plain no: an answer not known is held, never changed."""
    return str(value or "").strip().lower() not in ama_review._UNCLEARED


def status(batch: dict, facts: dict) -> dict:
    """What the entry says about itself before anyone types: is its period
    closed, which lines are reconciled or the bank's, and can it be changed."""
    draft = base_draft(batch)
    held = locks(batch, facts["kinds"])
    lines = {}
    for ln in [] if is_card(batch) else batch.get("lines") or []:
        rec, why = str(ln["recordNo"]), held.get(f"r{ln['recordNo']}")
        if why:
            lines[rec] = {"kind": "reconciled" if is_cleared(ln.get("cleared")) else "bank", "on": ln.get("clearedOn") or "", "text": why}
    charge = batch.get("charge") or {}
    return {"known": batch.get("source") == "intacct", "lines": lines, "count": len(draft["lines"]),
            "charge": {"state": charge.get("state") or "", "reconciled": is_cleared(charge.get("cleared")), "on": charge.get("clearedOn") or ""} if charge else None,
            "period": period(draft["header"]["date"], [ln["location"] for ln in draft["lines"]], facts["closed_through"], facts["parents"], facts.get("opens"))}


def refusals(batch: dict, closed_through: str, parents: Optional[dict] = None, opens: Optional[dict] = None) -> list[str]:
    """Why this entry cannot be edited from Nexus at all ([] = it can)."""
    if is_new(batch):
        return []
    first = base_draft(batch)
    shut = closed_entities(first["header"]["date"], [ln["location"] for ln in first["lines"]], parents or {}, opens)
    if shut and not (closed_through and first["header"]["date"] <= closed_through):
        e, d = shut[0]
        return [f"This entry is dated {us_day(first['header']['date'])}, in a closed period: the books for entity {e} are closed before {us_day(d)}. Open the period in Intacct first."]
    if is_card(batch):
        t = batch["charge"]
        out = ama_review.card_txn_problems(t, closed_through)
        if (t.get("state") or "Posted") != "Posted":
            out.append(f"This card charge is {t['state']} in Intacct. Only a Posted charge is changed from Nexus.")
        return out
    out = []
    module = str(batch.get("module") or "")
    if module and module not in GL_MODULES:
        where = {"3.AP": "Accounts Payable", "4.AR": "Accounts Receivable", "11.CM": "Cash Management"}.get(module, module)
        return [f"Intacct made this entry in {where}. Change it there, where it came from, and Intacct posts this entry again."]
    lines = batch.get("lines") or []
    for p in ama_review.entry_problems({**batch, "module": ""}, closed_through):
        out.append(p)
    odd = [ln for ln in lines if cents((ln.get("carry") or {}).get("TRX_AMOUNT")) is None or (cents((ln.get("carry") or {}).get("TRX_AMOUNT")) or 0) < 0]
    if odd:
        out.append("A line's amount was not read to the cent. Make this change in Intacct.")
    elif lines and sum(ln["side"] * ln["cents"] for ln in base_draft(batch)["lines"]):
        out.append("The entry's debits and credits are not equal in Intacct (a statistical entry). Make this change in Intacct.")
    recs = [str(ln.get("recordNo") or "") for ln in lines]
    if len(set(recs)) != len(recs) or any(not r for r in recs):
        out.append("A line was read without its own Intacct number. Make this change in Intacct.")
    return out


def bank_lines(batch: dict, kinds: dict) -> set:
    """The records of the lines a bank transaction is matched to: on an entry
    Intacct made from the bank, its line(s) on a bank or card account."""
    if str(batch.get("transactionSource") or "").upper() != "BANK":
        return set()
    lines = batch.get("lines") or []
    hits = {str(ln["recordNo"]) for ln in lines if kinds.get(str(ln.get("accountNo") or "")) in ("bank", "card")}
    if hits:
        return hits
    # The books do not say which account is the bank's: every line is held rather than guess.
    return {str(ln["recordNo"]) for ln in lines}


def locks(batch: dict, kinds: Optional[dict] = None) -> dict:
    """{line id: why it stays as it is}. A reconciled line and the bank's own
    line are never changed or taken off - that would undo the reconciliation."""
    if is_card(batch):
        return {}
    out = {}
    bank = bank_lines(batch, kinds or {})
    found = any((kinds or {}).get(str(ln.get("accountNo") or "")) in ("bank", "card") for ln in batch.get("lines") or [])
    for ln in batch.get("lines") or []:
        rec = str(ln["recordNo"])
        if is_cleared(ln.get("cleared")):
            out[f"r{rec}"] = "Reconciled in Intacct"
        elif rec in bank:
            out[f"r{rec}"] = "The bank's own line" if found else "Matched to the bank, and Nexus cannot tell which line is the bank's"
    return out


def fixed_date(batch: dict, locked: dict) -> str:
    """Why the posting date stays ('' = it may move)."""
    if is_card(batch):
        return "A card charge keeps the bank's date."
    if locked:
        return "A line is reconciled or matched to the bank, so the date stays."
    return ""


def amounts_held(batch: dict) -> str:
    """Why this entry's amounts and lines stay as they are, when the rest may change ('' = they may)."""
    if is_card(batch):
        return ""
    c = batch.get("carry") or {}
    if str(c.get("REVERSEDATE") or "").strip():
        return "This entry has a reversing entry, which Nexus cannot change with it. Change its amounts in Intacct."
    for ln in batch.get("lines") or []:
        k = ln.get("carry") or {}
        if str(k.get("ALLOCATION") or "").strip():
            return "A line of this entry is split by an Intacct allocation. Change its amounts in Intacct."
        try:
            foreign = float(k.get("EXCHANGE_RATE") or 1) != 1.0
        except ValueError:
            foreign = True
        if foreign or (ln.get("currency") and ln.get("baseCurrency") and ln["currency"] != ln["baseCurrency"]):
            return "A line of this entry is in a foreign currency. Change its amounts in Intacct."
    return ""


# ── The draft, cleaned ───────────────────────────────────────────────────────
def _s(v, n: int) -> str:
    return re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f]", "", str(v if v is not None else "")).strip()[:n]


def clean(batch: dict, draft: dict) -> dict:
    """The draft with every value checked for shape and every line of the entry
    accounted for. Raises DraftError - a draft is never half taken."""
    base = base_draft(batch)
    was = {ln["record"]: ln for ln in base["lines"]}
    rows = draft.get("lines")
    if not isinstance(rows, list) or (not rows and not is_new(batch)):
        raise DraftError("The entry has no lines.")
    if len(rows) > MAX_LINES:
        raise DraftError(f"An entry holds {MAX_LINES} lines at most here.")
    out, seen, ids = [], set(), set()
    for r in rows:
        if not isinstance(r, dict):
            raise DraftError("A line could not be read.")
        rec = _s(r.get("record"), 24)
        lid = f"r{rec}" if rec else _s(r.get("id"), 60)
        if rec and (rec not in was or rec in seen):
            raise DraftError("A line is not on this entry any more. Open it again.")
        if not _ID.match(lid) or lid in ids or (not rec and lid.startswith("r")):
            raise DraftError("Two lines share the same id. Open the entry again.")
        c = r.get("cents")
        if isinstance(c, bool) or not isinstance(c, int) or c < 0 or c > MAX_CENTS:
            raise DraftError("An amount is not a whole number of cents.")
        if r.get("side") not in (1, -1):
            raise DraftError("A line is neither a debit nor a credit.")
        ln = {"id": lid, "record": rec, "account": _s(r.get("account"), 24), "side": r["side"], "cents": c, "memo": _s(r.get("memo"), 1000),
              # The allocation this line's share came from. Said, never sent: the line posts as the plain line it is.
              "allocation": _s(r.get("allocation"), CODE_MAX),
              **{k: _s(r.get(k), CODE_MAX) for k in DIMS}, "removed": bool(r.get("removed")), "ok": bool(r.get("ok"))}
        if rec:
            # As read is as read: a value the person did not touch is never judged or trimmed.
            for k in ("memo", *DIMS):
                if ln[k] == _s(was[rec][k], 1000 if k == "memo" else CODE_MAX):
                    ln[k] = was[rec][k]
        for k in ("account", *DIMS):
            v = ln[k]
            if v and not (rec and v == was[rec][k]) and not (_ACCT if k == "account" else _CODE).match(v):
                raise DraftError(f"{LABELS[k]} “{v}” is not one of Intacct's codes.")
        seen.add(rec) if rec else None
        ids.add(lid)
        if not rec and ln["removed"]:
            continue                        # a new line taken off again was never there
        out.append(ln)
    if set(was) - seen:
        raise DraftError("A line of the entry is missing from the change. Open it again.")
    h = draft.get("header") if isinstance(draft.get("header"), dict) else {}
    head = {}
    for k, n in (("date", 10), ("reference", 100), ("description", 400)):
        v = _s(h.get(k), n) if k in h else base["header"][k]
        head[k] = base["header"][k] if v == _s(base["header"][k], n) else v
    if head["date"] != base["header"]["date"]:
        try:
            from datetime import date as _date
            if not _DAY.match(head["date"]):
                raise ValueError
            _date.fromisoformat(head["date"])
        except ValueError:
            raise DraftError("Pick the posting date.") from None
    head["source"] = _s(h.get("source"), 24)          # which entity the others owe or are owed by ('' = the rule in source_entity)
    if head["source"] and not _CODE.match(head["source"]):
        raise DraftError("Pick the Source Entity.")
    if is_new(batch):
        head["journal"] = _s(h.get("journal"), 20).upper()
        if head["journal"] and not _JOURNAL.match(head["journal"]):
            raise DraftError("Pick the journal.")
        head["reverse"] = _s(h.get("reverse"), 10)      # the day Intacct posts the opposite entry by itself ('' = it does not)
        if head["reverse"] and not is_day(head["reverse"]):
            raise DraftError("Pick the reversal date.")
        head["attach"] = h.get("attach") is not False   # its support files go to Intacct with it
    return {"header": head, "lines": out}


def is_day(v: str) -> bool:
    try:
        from datetime import date as _date
        return bool(_DAY.match(v or "")) and bool(_date.fromisoformat(v))
    except ValueError:
        return False


def live(draft: dict) -> list[dict]:
    return [ln for ln in draft["lines"] if not ln.get("removed")]


def _labels(batch: dict) -> dict:
    return {**HEADER_LABELS, "journal": "Journal", "reverse": "Reverse On"} if is_new(batch) else HEADER_LABELS


# ── What changed ─────────────────────────────────────────────────────────────
def signed(ln: dict) -> int:
    return ln["side"] * ln["cents"]


def changes(batch: dict, draft: dict) -> dict:
    """Before and after, field by field: {"header": [...], "lines": [{id, kind:
    changed | added | removed, fields: [{key, label, before, after}]}]}, and
    what kind of change it is: `books` (amounts, lines or the date move, so it
    needs a reason), `clears` (a field is emptied)."""
    base = base_draft(batch)
    was = {ln["record"]: ln for ln in base["lines"]}
    said = {**base["header"], **draft["header"]}          # a draft kept before a field existed has it as it starts
    head = [{"key": k, "label": w, "before": base["header"][k], "after": said[k]} for k, w in _labels(batch).items() if said[k] != base["header"][k]]
    rows, amounts, lines, clears = [], False, False, False
    for ln in draft["lines"]:
        b = was.get(ln["record"])
        if b is None:
            rows.append({"id": ln["id"], "kind": "added", "fields": [], "after": ln, "before": None})
            lines = True
            continue
        if ln["removed"]:
            rows.append({"id": ln["id"], "kind": "removed", "fields": [], "after": None, "before": b})
            lines = True
            continue
        fx = [{"key": k, "label": LABELS[k], "before": b[k], "after": ln[k]} for k in ("account", "memo", *DIMS) if ln[k] != b[k]]
        if signed(ln) != signed(b):
            fx.insert(0, {"key": "amount", "label": "Amount", "before": signed(b), "after": signed(ln)})
            amounts = True
        clears = clears or any(f["key"] != "amount" and f["before"] and not f["after"] for f in fx)
        if fx:
            rows.append({"id": ln["id"], "kind": "changed", "fields": fx, "before": b, "after": ln})
    moved = any(h["key"] == "date" for h in head)
    return {"header": head, "lines": rows, "amounts": amounts, "addsOrRemoves": lines, "date": moved, "clears": clears,
            "books": amounts or lines or moved, "any": bool(head or rows)}


def moves(batch: dict, draft: dict) -> dict:
    """What moves on the books: every account and location whose balance this
    changes, before -> after, in cents. A card charge's other side never moves."""
    base = base_draft(batch)

    def nets(lines, key):
        out: dict = {}
        for ln in lines:
            out[ln[key]] = out.get(ln[key], 0) + signed(ln)
        return out
    out = {}
    for key in ("account", "location"):
        a, b = nets(base["lines"], key), nets(live(draft), key)
        out[key] = [{"code": c, "before": a.get(c, 0), "after": b.get(c, 0), "change": b.get(c, 0) - a.get(c, 0)}
                    for c in sorted(set(a) | set(b)) if a.get(c, 0) != b.get(c, 0)]
    return out


# ── The checks ───────────────────────────────────────────────────────────────
def off_by(draft: dict) -> int:
    """Debits less credits, in cents (0 = in balance)."""
    return sum(signed(ln) for ln in live(draft))


def entity_nets(lines: list[dict], parents: dict) -> tuple[dict, list]:
    nets: dict = {}
    unknown = []
    for ln in lines:
        e = ama_review.entity_of(ln["location"], parents)
        if not e:
            unknown.append(ln["location"])
            continue
        nets[e] = nets.get(e, 0) + signed(ln)
    return nets, unknown


def source_entity(batch: dict, draft: dict, parents: dict) -> tuple[str, list[str]]:
    """(the source entity to name, why it must not go). Intacct refuses an
    entry with an entity out of balance. One that was wholly in ONE entity
    goes as an inter-entity entry from it and Intacct adds the balancing lines
    (ama_review.inter_entity's rule); any other one is refused with the
    entities and amounts, to be put right on the entry's own lines."""
    if is_card(batch):
        return "", []
    nets, unknown = entity_nets(live(draft), parents)
    off = {e: v for e, v in nets.items() if v}
    own = batch.get("interEntity") or []
    if unknown and own:
        return "", [f"Nexus cannot tell which entity location {', '.join(sorted(set(unknown)))} belongs to, so it cannot ask Intacct to balance the entities again. Make this change in Intacct."]
    if not off or unknown:
        return "", []          # balanced, or a location the books do not place: Intacct checks it (12/23/2026)
    pick = draft["header"].get("source") or ""
    if pick:                   # the person's own choice, as on Intacct's screen (Neil, 12/24/2026: "interentity postings correctly like Intacct")
        return (pick, []) if pick in nets else ("", [f"No line is in the Source Entity {pick}. Pick one of the entities on the entry."])
    if own:                    # it crossed entities already: the same source, or the first line's when that entity is off the entry now
        src = ama_review.own_source(batch, parents)
        if not src:
            return "", ["Nexus cannot tell which entity this entry starts from. Make this change in Intacct."]
        return src if src in nets else ama_review.entity_of(live(draft)[0]["location"], parents), []
    was, lost = entity_nets(base_draft(batch)["lines"], parents)
    if len(was) == 1 and not lost:
        return next(iter(was)), []
    if is_new(batch):          # the entity on its first line pays or is paid for the others, as Intacct asks on its own screen
        return ama_review.entity_of(live(draft)[0]["location"], parents), []
    words = ", ".join(f"entity {e} is {money(v)} {'over on debits' if v > 0 else 'over on credits'}" for e, v in sorted(off.items()))
    return "", [f"Each entity has to balance by itself, and {words}. Change the lines that balance the entities too, or pick the Source Entity and Intacct adds the lines."]


def checks(batch: dict, draft: dict, *, closed_through: str, kinds: dict, parents: dict, reason: str, books_on: bool,
           unusual: Optional[dict] = None, opens: Optional[dict] = None) -> list[dict]:
    """Every reason this change cannot be posted, as [{code, text, lines}].
    [] = it may. `books_on` False = amounts, lines, dates and emptied fields
    are drafted but not posted yet (assumptions.ENTRY_EDIT_BOOKS)."""
    out: list[dict] = []

    def no(code, text, lines=()):
        out.append({"code": code, "text": text, "lines": list(lines)})
    refused = refusals(batch, closed_through, parents, opens)
    for p in refused:
        no("entry", p)
    ch = changes(batch, draft)
    if not ch["any"]:
        no("nothing", "There is nothing on the entry yet." if is_new(batch) else "Nothing has changed.")
    if is_new(batch):
        h = draft["header"]
        gaps = [w for w, bad in (("a journal", not h["journal"]), ("a posting date", not h["date"]), ("a description", not h["description"])) if bad]
        if gaps:
            no("head", f"The entry needs {_and(gaps)}.")
        for p in reverse_problems(draft, parents, opens, closed_through):
            no("reverse", p)
    rows = live(draft)
    if len(rows) < (1 if is_card(batch) else 2):
        no("lines", "An entry needs at least two lines.")
    for ln in rows:
        gaps = [w for w, bad in (("an account", not ln["account"]), ("an amount", not ln["cents"]), ("a location", not ln["location"])) if bad]
        if gaps and (not ln["record"] or any(r["id"] == ln["id"] for r in ch["lines"])):
            no("incomplete", f"Line {draft['lines'].index(ln) + 1} needs {' and '.join(gaps)}.", [ln["id"]])
    if is_card(batch):
        total = sum(signed(ln) for ln in base_draft(batch)["lines"])
        diff = sum(signed(ln) for ln in rows) - total
        if diff:
            no("total", f"The lines have to add up to the bank's charge, {money(total)}. They are {money(diff)} {'over' if (diff > 0) == (total >= 0) else 'under'}.")
        if any(r["kind"] == "removed" for r in ch["lines"]):
            no("card-remove", "Intacct does not take a line off a card charge. Change the line instead.",
               [r["id"] for r in ch["lines"] if r["kind"] == "removed"])
        # As Ask My Accountant refuses it (ama_review.card_update): the update
        # goes out without the allocation, and the charge could land whole on one place.
        split = {f"r{ln['recordNo']}" for ln in batch["charge"].get("lines") or [] if str((ln.get("write") or {}).get("ALLOCATION") or "").strip()}
        held_split = [r["id"] for r in ch["lines"] if r["id"] in split]
        if held_split:
            no("card-split", "This card line is split by an Intacct allocation, which Nexus cannot change. Make this change in Intacct.", held_split)
        if any(h["key"] != "description" for h in ch["header"]):
            no("card-head", "A card charge keeps the bank's date and number. Only its description can change.")
    else:
        diff = off_by(draft)
        if diff:
            no("balance", f"Debits and credits have to be equal. {'Debits' if diff > 0 else 'Credits'} are {money(diff)} more.")
        else:
            for p in source_entity(batch, draft, parents)[1]:
                no("entity", p)
    held = locks(batch, kinds)
    for r in ch["lines"]:
        if r["id"] in held:
            no("locked", f"{held[r['id']]}: that line stays as it is.", [r["id"]])
    if ch["date"] or is_new(batch):
        why = fixed_date(batch, held)
        if why:
            no("date", why)
        for p in ama_review.closed_problems(draft["header"]["date"], closed_through, "The entry" if is_new(batch) else "The new posting date"):
            no("closed", p)
    for e, d in [] if refused else closed_entities(draft["header"]["date"], [ln["location"] for ln in rows], parents, opens):
        no("closed", f"The books for entity {e} are closed before {us_day(d)}, so nothing dated {us_day(draft['header']['date'])} can go there.")
    if (ch["amounts"] or ch["addsOrRemoves"]) and amounts_held(batch):
        no("amounts", amounts_held(batch))
    for lid, u in (unusual or {}).items():
        ln = next((x for x in rows if x["id"] == lid), None)
        if ln and not ln["ok"] and any(r["id"] == lid for r in ch["lines"]):
            no("unusual", f"Line {draft['lines'].index(ln) + 1}: {u}", [lid])
    if ch["any"] and not books_on and (ch["books"] or ch["clears"] or (is_card(batch) and ch["header"])):
        what = ["new entries"] if is_new(batch) else [w for w, on in (("new or removed lines", ch["addsOrRemoves"]), ("amounts", ch["amounts"]), ("the posting date", ch["date"]),
                                ("emptied fields", ch["clears"]), ("a card charge's description", is_card(batch) and bool(ch["header"]))) if on]
        no("switched-off", f"Posting {_and(what)} is switched off until it has been tested in Intacct. Your draft is kept.")
    if ch["books"] and not is_new(batch) and len(_s(reason, 1000)) < REASON_MIN:
        no("reason", "Say why you are changing it.")
    return out


REVERSE_CROSSES = "This entry crosses entities, and Nexus does not reverse one of those by itself yet: how Intacct reverses its due-to and due-from lines has not been proven. Take the reversal date off, or set it in Intacct after you post."


def crosses(draft: dict, parents: dict) -> bool:
    """Would Intacct add due-to / due-from lines (or can Nexus not tell)?"""
    nets, unknown = entity_nets(live(draft), parents)
    return bool(unknown) or any(nets.values())


def reverse_problems(draft: dict, parents: dict, opens: Optional[dict], closed_through: str) -> list[str]:
    """Why the entry may not carry its reversal date. Intacct makes the
    opposite entry the moment this one is posted (12/30/2026: every one of the
    124 in our ledger stands right beside its original, by number), so the day
    has to be open now, not only when it comes."""
    day, h = draft["header"].get("reverse") or "", draft["header"]
    if not day:
        return []
    if day <= (h["date"] or ""):
        return ["The reversal date has to be after the posting date."]
    if closed_through and day <= closed_through:
        return [f"The books are closed through {us_day(closed_through)}, so the entry cannot reverse on {us_day(day)}."]
    shut = closed_entities(day, [ln["location"] for ln in live(draft)], parents, opens)
    if shut:
        return [f"The books for entity {shut[0][0]} are closed before {us_day(shut[0][1])}, so the entry cannot reverse on {us_day(day)}."]
    if live(draft) and crosses(draft, parents):
        return [REVERSE_CROSSES]
    return []


def _and(words: list[str]) -> str:
    return words[0] if len(words) == 1 else f"{', '.join(words[:-1])} and {words[-1]}"


# ── The update ───────────────────────────────────────────────────────────────
def _summary(ch: dict) -> str:
    n = {k: sum(r["kind"] == k for r in ch["lines"]) for k in ("changed", "added", "removed")}
    bits = [f"{n[k]} line{'s' if n[k] != 1 else ''} {k}" for k in ("changed", "added", "removed") if n[k]]
    bits += [f"{h['label'].lower()} changed" for h in ch["header"]]
    return ", ".join(bits)


def history_comment(ch: dict, ref: str, by: str, reason: str) -> str:
    why = _s(reason, 700).rstrip(".")
    return f"Nexus {ref}: {_summary(ch)}. {f'Why: {why}. ' if why else ''}Posted by {by}."[:1000]


def _carry_line(ln: dict, old: Optional[dict], like: dict) -> tuple[dict, list]:
    """(the GLENTRY fields to send, the fields to send EMPTY). An existing
    line starts from exactly what Intacct holds and only a changed value is
    written over it; a new one starts from the entry's currency alone."""
    if old is None:
        out = {k: like[k] for k in ("CURRENCY",) if like.get(k)}
        out.update({"ACCOUNTNO": ln["account"], "TR_TYPE": str(ln["side"]), "TRX_AMOUNT": dollars(ln["cents"])})
        for k, f in {"memo": "DESCRIPTION", **DIMS}.items():
            if ln[k]:
                out[f] = ln[k]
        return out, []
    b, carry = old["draft"], dict(old["line"].get("carry") or {})
    empty = []
    for k, f in FIELDS.items():
        if ln[k] == b[k]:
            continue
        if ln[k]:
            carry[f] = ln[k]
        else:
            carry.pop(f, None)
            empty.append(f)
    if ln["cents"] != b["cents"]:
        carry["TRX_AMOUNT"] = dollars(ln["cents"])
    if ln["side"] != b["side"]:
        carry["TR_TYPE"] = str(ln["side"])
    return carry, empty


def build_update(batch: dict, draft: dict, *, ref: str, by: str, reason: str, source: str = "", files: Optional[list] = None) -> dict:
    """The ONE update for the change. A journal entry goes back whole: every
    line that stays with its own RECORDNO, a new line without one, a removed
    line left out. A card charge sends only its changed and new lines."""
    ch = changes(batch, draft)
    if is_card(batch):
        t = batch["charge"]
        base = {ln["record"]: ln for ln in base_draft(batch)["lines"]}
        items = []
        moved = {r["id"] for r in ch["lines"]}
        for ln in draft["lines"]:
            if ln["id"] not in moved:
                continue
            b = base.get(ln["record"])
            num = next((i for i, x in enumerate(t["lines"], start=1) if str(x["recordNo"]) == ln["record"]), 0)
            w = dict(t["lines"][num - 1]["write"]) if num else {}
            empty = []
            for k, f in FIELDS.items():
                f = _CARD[f]
                if b is not None and ln[k] == b[k]:
                    continue
                if ln[k]:
                    w[f] = ln[k]
                elif b is not None:
                    w.pop(f, None)
                    empty.append(f)
            if b is None or signed(ln) != signed(b):
                w["PAYMENTAMOUNT"] = ("-" if ln["side"] < 0 else "") + dollars(ln["cents"])
            items.append({"line": num, "fields": w, "empty": empty})
        return {"kind": "card-edit", "recordNo": t["recordNo"], "recordId": t.get("recordId") or "",
                "description": draft["header"]["description"] if ch["header"] else None, "items": items}
    if is_new(batch):
        h = draft["header"]
        head = {"JOURNAL": h["journal"], "BATCH_DATE": us_day(h["date"]), "BATCH_TITLE": h["description"], **({"REFERENCENO": h["reference"]} if h["reference"] else {}),
                **({"REVERSEDATE": us_day(h["reverse"])} if h.get("reverse") else {})}
        why = _s(reason, 700).rstrip(".")
        return {"kind": "entry-new", "header": head, "state": "Posted", "lines": [_carry_line(ln, None, {"CURRENCY": "USD"})[0] for ln in live(draft)],
                "historyComment": f"Nexus {ref}: entry made in Nexus by {by}.{f' {why}.' if why else ''}"[:1000], **({"sourceEntity": source} if source else {}),
                **({"files": [{"name": f["name"], "url": f["url"]} for f in files]} if files and h.get("attach", True) else {})}
    base = {ln["record"]: ln for ln in base_draft(batch)["lines"]}
    old = {str(ln["recordNo"]): {"line": ln, "draft": base[str(ln["recordNo"])]} for ln in batch["lines"]}
    like = (batch["lines"][0].get("carry") or {}) if batch.get("lines") else {}
    lines, records, empties = [], [], []
    for ln in live(draft):
        carry, empty = _carry_line(ln, old.get(ln["record"]), like)
        lines.append(carry)
        records.append(ln["record"])
        empties.append(empty)
    head, blank = dict(batch.get("carry") or {}), []
    for h in ch["header"]:
        f = _HEAD[h["key"]]
        if h["after"]:
            head[f] = us_day(h["after"]) if h["key"] == "date" else h["after"]
        else:
            head.pop(f, None)
            blank.append(f)
    return {"kind": "entry-edit", "recordNo": batch["recordNo"], "header": head, "headerEmpty": blank, "state": batch.get("state") or "",
            "historyComment": history_comment(ch, ref, by, reason), "lines": lines, "lineRecords": records, "lineEmpty": empties,
            **({"sourceEntity": source} if source else {})}


def update_key(batch: dict, update: dict, reason: str = "") -> str:
    """What a review showed: the entry as read and exactly what would be sent.
    A post whose own key differs sends nothing."""
    return hashlib.sha256(json.dumps([fingerprint(batch), update, reason], sort_keys=True, default=str).encode("utf-8")).hexdigest()


# ── Reading it back ──────────────────────────────────────────────────────────
def _as_line(ln: dict) -> tuple:
    return (ln["account"], ln["side"], ln["cents"], ln["memo"].strip(), *(ln[k] for k in DIMS))


def verify(before: dict, draft: dict, after: dict, parents: dict, source: str = "") -> tuple[list[str], dict]:
    """(what Intacct holds that is not what was sent, {draft line id: the
    line's Intacct record now}). [] = every line, amount and field is exactly
    the draft's, nothing is there that should not be, and every line that was
    not changed is still the same Intacct line."""
    want, got = live(draft), base_draft(after)["lines"]
    out: list[str] = []
    ch = changes(before, draft)
    touched = {r["id"] for r in ch["lines"]}
    links: dict = {}
    left = list(got)
    no = {ln["id"]: i for i, ln in enumerate(draft["lines"], start=1)}

    def take(ln, g):
        links[ln["id"]] = g["record"]
        left.remove(g)
    for ln in want:                                   # 1. the same Intacct line
        g = next((x for x in left if ln["record"] and x["record"] == ln["record"]), None)
        if g:
            take(ln, g)
    for ln in want:                                   # 2. a line Intacct wrote again, or a new one: exactly alike
        if ln["id"] not in links:
            g = next((x for x in left if _as_line(x) == _as_line(ln)), None)
            if g:
                take(ln, g)
    for ln in want:                                   # 3. what is left, in order, to say what differs
        if ln["id"] not in links and left:
            take(ln, left[0])
    by_rec = {g["record"]: g for g in got}
    for ln in want:
        n, g = no[ln["id"]], by_rec.get(links.get(ln["id"], ""))
        if g is None:
            out.append(f"Line {n} is not on the entry in Intacct.")
            continue
        if signed(g) != signed(ln):
            out.append(f"Line {n}: {money(signed(g))} {'debit' if g['side'] > 0 else 'credit'} in Intacct, "
                       f"{money(signed(ln))} {'debit' if ln['side'] > 0 else 'credit'} sent.")
        for k in ("account", *DIMS):
            if g[k] != ln[k]:
                out.append(f"Line {n}: {LABELS[k]} {g[k] or '(none)'} in Intacct, {ln[k] or '(none)'} sent.")
        if g["memo"].strip() != ln["memo"].strip():
            out.append(f"Line {n}: the memo in Intacct is not the one sent.")
        if ln["record"] and ln["id"] not in touched and g["record"] != ln["record"]:
            out.append(f"Line {n} was not changed, but Intacct wrote it again. Check that it is still reconciled.")
    own = base_draft({**after, "lines": after.get("interEntity") or []})["lines"] if after.get("interEntity") else []
    if source:
        nets, unknown = entity_nets([*got, *own], parents)
        off = [f"entity {e} is {money(v)} out" for e, v in sorted(nets.items()) if v]
        if off or unknown:
            out.append(f"The inter-entity lines Intacct adds could not be confirmed: {', '.join(off) or 'the entity of a location is not known'}.")
        else:
            out += ama_review.pair_problems([(g["location"], signed(g)) for g in got], [(g["location"], signed(g)) for g in own], source, parents)
    elif own:
        out.append(ama_review.LEFT_OVER)
    if left:
        out.append(f"Intacct has {len(left)} more line{'s' if len(left) != 1 else ''} on the entry than were sent.")
    was, now = draft["header"], base_draft(after)["header"]
    for k in (("description",) if is_card(before) else HEADER_LABELS):
        if was[k].strip() != now[k].strip():
            out.append(f"{HEADER_LABELS[k]}: {us_day(now[k]) or '(none)'} in Intacct, {us_day(was[k]) or '(none)'} sent.")
    if is_new(before) and str(after.get("journal") or "").upper() != was["journal"]:
        out.append(f"Journal: {after.get('journal') or '(none)'} in Intacct, {was['journal']} sent.")
    if is_new(before) and str(after.get("state") or "") != "Posted":
        out.append(f"The entry is {after.get('state') or 'not posted'} in Intacct, not Posted.")
    if is_card(before):
        a, b = (sum(signed(x) for x in base_draft(e)["lines"]) for e in (before, after))
        if a != b:
            out.append(f"The charge is {money(b)} in Intacct now; it was {money(a)}.")
    return out, links


# ── An entry that starts from another (12/30/2026) ───────────────────────────
def beginning(batch: dict) -> list[dict]:
    """The entry's lines as new ones: everything but Intacct's own numbers."""
    return [{**ln, "id": f"c{i}", "record": "", "removed": False, "ok": False} for i, ln in enumerate(base_draft(batch)["lines"], start=1)]


def start_refusal(batch: dict, what: str) -> str:
    """Why this entry cannot be copied / reversed from Nexus ('' = it can)."""
    if is_card(batch):
        return f"This is a card charge. {what} a journal entry; change a charge where it is."
    if what == "Reverse":
        module = str(batch.get("module") or "")
        if module and module not in GL_MODULES:
            return "Intacct made this entry in another module. Void it there, where it came from."
        if (batch.get("state") or "Posted") != "Posted":
            return f"This entry is {batch['state']} in Intacct. Only a Posted one is reversed."
        if str((batch.get("carry") or {}).get("REVERSEDATE") or "").strip():
            return "This entry already has a reversal date, so Intacct has reversed it."
        if batch.get("interEntity"):
            return "This entry crosses entities. An opposite entry would leave both companies' due-to and due-from accounts open, so reverse it in Intacct."
    held = amounts_held({**batch, "carry": {k: v for k, v in (batch.get("carry") or {}).items() if k != "REVERSEDATE"}})
    if held:
        return f"{held.rsplit('. ', 1)[0]}. {what} it in Intacct."
    if any(str(ln["memo"]).startswith("Inter-entity due ") for ln in base_draft(batch)["lines"]):
        return f"Intacct did not answer, so its own lines cannot be told from yours. {what} it again in a minute."
    return ""


def next_day(iso: str) -> str:
    from datetime import date as _date, timedelta
    return (_date.fromisoformat(iso) + timedelta(days=1)).isoformat()


def copy_draft(batch: dict, journal: str, day: str) -> dict:
    """The same entry again, dated today. Its reference stays behind: that is the old one's."""
    h = base_draft(batch)["header"]
    return {"header": {"date": day, "reference": "", "description": h["description"], "journal": journal, "reverse": "", "attach": True, "source": batch.get("sourceEntity") or ""},
            "lines": beginning(batch)}


def reverse_draft(batch: dict, journal: str) -> dict:
    """The opposite entry, as Intacct's own Reverse writes it: the day after,
    "Reversed - " and the reference "Reversed-<its number>"."""
    h = base_draft(batch)["header"]
    return {"header": {"date": next_day(h["date"]), "reference": f"Reversed-{batch.get('batchNo') or batch['recordNo']}", "description": f"Reversed - {h['description']}",
                       "journal": journal, "reverse": "", "attach": True}, "lines": [{**ln, "side": -ln["side"]} for ln in beginning(batch)]}


def opposite(a: dict, b: dict) -> bool:
    """Is entry `b` exactly `a` the other way round (memos aside)?"""
    def rows(batch, turn):
        return sorted((ln["account"], turn * signed(ln), *(ln[k] for k in DIMS)) for ln in base_draft(batch)["lines"])
    return bool(rows(a, 1)) and rows(a, 1) == rows(b, -1)


_IE = re.compile(r"^Inter-entity due (to|from): *(\S+)$")


def due_accounts_moved(after: dict, known: dict) -> list[str]:
    """The due-to / due-from lines Intacct put on another account than it always
    has for that company. Intacct decides; this only says so."""
    out = []
    for ln in after.get("interEntity") or []:
        m = _IE.match(str(ln.get("memo") or "").strip())
        want = ((known.get(m.group(2)) or {}).get(m.group(1)) or {}).get("account") if m else ""
        if want and str(ln.get("accountNo") or "") != want:
            out.append(f"Intacct put the due {m.group(1)} {m.group(2)} line on account {ln.get('accountNo')}, not {want} as before.")
    return sorted(set(out))


# ── Put Back ─────────────────────────────────────────────────────────────────
def follow(record: str, chain: list[dict]) -> str:
    """Where a line is now: its record carried through each later change's
    {old record: new record}. '' = it was taken off since."""
    for links in chain:
        if not record:
            return ""
        record = links.get(record, "" if links else record)
    return record


def put_back(version: dict, chain: list[dict], current: dict) -> dict:
    """A draft that makes `current` read as `version` (an entry as read) did.
    Lines are matched by Intacct's own number, followed through every change
    since - never by their place. One that is gone comes back as a new line;
    one that was not there then is taken off."""
    old, now = base_draft(version), base_draft(current)
    here = {ln["record"]: ln for ln in now["lines"]}
    out, used = [], set()
    for i, ln in enumerate(old["lines"], start=1):
        rec = follow(ln["record"], chain)
        if rec and rec in here and rec not in used:
            used.add(rec)
            out.append({**ln, "id": f"r{rec}", "record": rec, "ok": True})
        else:
            out.append({**ln, "id": f"b{i}-{ln['record']}", "record": "", "ok": True})
    for ln in now["lines"]:
        if ln["record"] not in used:
            out.append({**ln, "removed": True})
    return {"header": dict(old["header"]), "lines": out}


# ── Where a vendor's charges go ──────────────────────────────────────────────
USUAL_MIN = 5       # 12/23/2026, 2,572 real charges since 07/01: with 5 or more before, all on ONE account, the next one went there 99.2% of the time


def habits(rows: list[dict], *, vendor: str, location: str, side: int, skip_accounts: set, entry_no: str, every: bool = True) -> dict:
    """Where this vendor's lines went before, from ledger lines: `here` (this
    location) and `all`, each [{account, title, count, last}] most used first,
    counting entries, and `usual` - the one account, only when 5 or more
    entries at this location all used it - and only when `rows` are all of the
    vendor's lines (`every`): part of them cannot say "always"."""
    def tally(only_here: bool) -> list[dict]:
        acc: dict = {}
        for r in rows:
            code = str(r.get("gl_code") or "")
            amt = (cents(round(float(r.get("debit") or 0), 2)) or 0) - (cents(round(float(r.get("credit") or 0), 2)) or 0)
            if (not code or code in skip_accounts or not amt or (1 if amt > 0 else -1) != side
                    or str(r.get("vendor_id") or "") != vendor or str(r.get("entry_no") or "") == entry_no
                    or (only_here and str(r.get("location") or "") != location)):
                continue
            a = acc.setdefault(code, {"account": code, "title": str(r.get("account_name") or ""), "entries": set(), "last": ""})
            a["entries"].add(str(r.get("entry_no") or r.get("line_id") or ""))
            a["last"] = max(a["last"], str(r.get("entry_date") or "")[:10])
        return sorted(({"account": a["account"], "title": a["title"], "count": len(a["entries"]), "last": a["last"]} for a in acc.values()),
                      key=lambda a: (-a["count"], a["account"]))
    here = tally(True)
    usual = here[0] if every and len(here) == 1 and here[0]["count"] >= USUAL_MIN else None
    return {"here": here, "all": tally(False), "usual": usual}


def unusual_words(h: dict, account: str) -> str:
    """'' unless the vendor's own past says this account is odd."""
    u = h.get("usual")
    if not u or not account or u["account"] == account:
        return ""
    return f"all {u['count']} earlier entries for this vendor here went to {u['account']} {u['title']}".rstrip() + "."
