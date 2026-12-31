"""Ask My Accountant: the other side of each line, Notes and the GL reclass a
bookkeeper approves (Charmi, Oct 22 call, change request 13).

Pure helpers and the DB reads both AMA routers share
(routers/accounting_ask.py lists the lines, routers/accounting_ask_review.py
writes). The defaults Charmi still has to confirm live in
accounting_assumptions.py and are read from there at call time.

  - THE OTHER SIDE: an AMA line's offsetting accounts are the entry's lines
    that are not on an AMA account, on the opposite side of the AMA line
    (a $3,000 debit to AMA came from the bank line credited $3,000). Read per
    entry from the ledger, for the lines on screen.
  - NOTES: free text per ledger line, kept in Nexus.
  - RECLASS: a GL account (and a vendor or customer) picked for the line is a
    pending reclass, "Awaiting Bookkeeper". A new MEMO for the line (Neil,
    12/02/2026: "the memo would be able to go back to Intacct") is the same
    kind of change - with the GL, or by itself (the line keeps its account and
    stays open) - reviewed, previewed and pushed the same way. So is every
    other field of the line (Neil, 12/02/2026: "all fields can be edited and
    a proposed change can be reviewed by the accountant and then made"):
    location, department, vendor, customer, employee, Project-Job and item,
    each from LINE_FIELDS (Neil, 12/14/2026: the location was missing). The
    amounts and the date never change. Notes (the
    "Nexus Note") never leave Nexus. Only a bookkeeper edits it from
    then on, sends it back, or previews and pushes it. The push EDITS THE
    ORIGINAL Intacct entry (Neil, 23 Oct - AMA_RECLASS_MODE 'edit_original'):
    the AMA line moves to the chosen GL on the same entry, every other field
    and every amount exactly as read (see "Editing the original entry").
    Pushed = the line is Resolved. The older 'new_entry' mode (a NEW reclass
    entry, its own AMA line known by AMA_RECLASS_TAG + its R- reference) is
    kept only behind that switch.
"""
import asyncio
import re
import uuid
from datetime import date, datetime, timedelta, timezone
from typing import Optional

from sqlalchemy import func
from sqlalchemy.orm import Session

import accounting_assumptions as assumptions
import acct_store
import legal_entities
import models
from database import SessionLocal

AWAITING = "Awaiting Bookkeeper"
SENT_BACK = "Sent Back"
PUSHING = "Pushing"
PUSHED = "Pushed"
CHECK = "Check In Intacct"     # the original was updated but did not read back as sent (CR-13 rework)
RECLASS_STATUSES = (AWAITING, SENT_BACK, PUSHING, PUSHED, CHECK)


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _r2(v) -> float:
    try:
        return round(float(v or 0) + 0.0, 2)
    except (TypeError, ValueError):
        return 0.0


# ── Which line ───────────────────────────────────────────────────────────────
def line_ref(line_id: str, entry_no: str, account_no: str, amount, day: str) -> str:
    """The line's id, else its entry / account / amount / date (the same key
    accounting_ask.line_key matches a re-synced line by)."""
    if (line_id or "").strip():
        return str(line_id).strip()[:80]
    return "k:" + "|".join((str(entry_no or ""), str(account_no or ""), f"{_r2(amount):.2f}", str(day or "")[:10]))[:200]


def row_ref(r: dict) -> str:
    return line_ref(r.get("lineId"), r.get("entryNo"), r.get("accountNo"), r.get("amount"), r.get("date"))


def new_reclass_ref() -> str:
    return "R-" + uuid.uuid4().hex[:8]


def _tag_re():
    return re.compile(re.escape(assumptions.AMA_RECLASS_TAG) + r"\s+(R-[0-9a-f]{8})", re.I)


def reclass_ref_of(line: dict) -> Optional[str]:
    """The R- reference when this ledger line belongs to a reclass entry Nexus
    pushed (its description or memo carries the tag), else None."""
    m = _tag_re().search(f"{line.get('description') or ''} {line.get('memo') or ''}")
    return m.group(1).lower().replace("r-", "R-") if m else None


# ── The other side (pure) ────────────────────────────────────────────────────
def entry_offsets(lines: list[dict], ama_codes: set, reach: Optional[set]) -> dict:
    """An entry's non-AMA lines, one per account and entity, net signed amount
    (debit - credit), largest first: {offsets: [{accountNo, accountTitle,
    entityCode, amount}], hidden: lines left out because their entity is
    outside the caller's access}."""
    merged: dict[tuple, dict] = {}
    hidden = 0
    for ln in lines or []:
        code = str(ln.get("gl_code") or ln.get("account_no") or "").strip()
        if not code or code in ama_codes:
            continue
        ent = str(ln.get("location") or "")
        if reach is not None and ent not in reach:
            hidden += 1
            continue
        k = (code, ent)
        o = merged.setdefault(k, {"accountNo": code, "accountTitle": str(ln.get("account_name") or ln.get("title") or ""), "entityCode": ent, "amount": 0.0})
        o["amount"] = _r2(o["amount"] + _r2(ln.get("debit")) - _r2(ln.get("credit")))
    offsets = sorted((o for o in merged.values() if o["amount"]), key=lambda o: (-abs(o["amount"]), o["accountNo"]))
    return {"offsets": offsets, "hidden": hidden}


# ── The reclass entry (pure) ─────────────────────────────────────────────────
def reclass_entry(rv: dict, today: Optional[date] = None) -> dict:
    """The NEW entry a push creates (assumptions.AMA_RECLASS_MODE is
    "new_entry"; the original is never edited), in intacct_gl's shape:
    the chosen GL on the AMA line's own side, the AMA account on the other,
    both in the line's entity and department."""
    amount = _r2(rv["amount"])
    a = abs(amount)
    day = rv["date"] if assumptions.AMA_RECLASS_DATE == "original" and rv.get("date") else (today or date.today()).isoformat()
    desc = f"{assumptions.AMA_RECLASS_TAG} {rv['reclassRef']} of {rv.get('entryNo') or 'line'}"
    memo = (rv.get("reclassMemo") or desc)[:1000]
    party = {"vendor_id": rv.get("partyId") or ""} if rv.get("partyKind") == "vendor" else {"customer_id": rv.get("partyId") or ""} if rv.get("partyKind") == "customer" else {}

    def side(debit: bool) -> dict:
        return {"debit": a, "credit": None} if debit else {"debit": None, "credit": a}
    base ={"location_id": rv.get("entityCode") or "", "dept_id": rv.get("departmentId") or "", "source_entity": rv.get("entityCode") or ""}
    return {
        "journal": assumptions.AMA_RECLASS_JOURNAL, "date": day, "description": desc, "reference_no": rv["reclassRef"],
        "state": assumptions.AMA_RECLASS_STATE,
        "lines": [
            {"line_no": 1, "acct_no": rv["toAccount"], "memo": memo, **base, **party, **side(amount > 0)},
            {"line_no": 2, "acct_no": rv["accountNo"], "memo": desc, **base, **side(amount < 0)},
        ],
    }


# ── Editing the original entry (pure, CR-13 rework) ──────────────────────────
# Neil, 23 Oct: "The push should edit the original and the change should be
# visible on the other end. CAREFUL TO GET THIS RIGHT". An entry is read in
# full (intacct_client.read_gl_batch_of_line, or ledger_entry below when the
# push is off and Intacct is not set up), checked, and turned into ONE update
# that sends every line back exactly as read except the account (and the
# vendor / customer) of the AMA line(s). The same update is what the preview
# shows, what the push sends, and what the log keeps.
_UNCLEARED = {"", "f", "false", "no", "n", "uncleared", "not cleared", "notcleared"}


def ledger_entry(data: dict) -> dict:
    """The Nexus ledger copy of an entry (/api/internal/entry) in the shape
    intacct_client reads Intacct's in - only ever for a dry run."""
    entry = data.get("entry") or {}
    intacct = data.get("intacct") or []
    lines = []
    for i, ln in enumerate(data.get("lines") or []):
        g = next((x for x in intacct if x.get("record_no") and x.get("record_no") == ln.get("intacct_record_no")), {}) or {}
        debit, credit = _r2(ln.get("debit")), _r2(ln.get("credit"))
        tr, amount = (1, debit) if debit else (-1, credit)
        carry = {"ACCOUNTNO": str(ln.get("gl_code") or ""), "TR_TYPE": str(tr), "TRX_AMOUNT": f"{amount:z.2f}",
                 "DESCRIPTION": ln.get("description") or g.get("memo") or "", "LOCATION": str(ln.get("location") or ""),
                 "DEPARTMENT": str(ln.get("department") or ""), "VENDORID": g.get("vendor_id") or "", "CUSTOMERID": g.get("customer_id") or "",
                 "PROJECTID": g.get("project_id") or "", "CLASSID": g.get("class_id") or "", "ITEMID": g.get("item_id") or "",
                 "EMPLOYEEID": g.get("employee_id") or ""}
        lines.append({
            "recordNo": str(ln.get("intacct_record_no") or ln.get("id") or ""), "ledgerId": str(ln.get("id") or ln.get("line_id") or ""),
            "lineNo": str(ln.get("line_no") or i + 1), "accountNo": str(ln.get("gl_code") or ""), "accountTitle": ln.get("account_name") or "",
            "trType": tr, "amount": amount, "location": str(ln.get("location") or ""), "department": str(ln.get("department") or ""),
            "memo": carry["DESCRIPTION"], "vendorId": carry["VENDORID"], "customerId": carry["CUSTOMERID"], "currency": "", "baseCurrency": "",
            "cleared": "", "carry": {k: v for k, v in carry.items() if str(v).strip()}, "uncarried": [],
        })
    batch_no = next((g.get("batch_no") for g in intacct if g.get("batch_no")), "")
    return {"recordNo": str(batch_no or entry.get("id") or ""), "batchNo": str(entry.get("entry_no") or ""),
            "journal": next((g.get("journal") for g in intacct if g.get("journal")), "") or entry.get("journal") or "",
            "date": str(entry.get("entry_date") or "")[:10], "title": entry.get("narration") or "", "state": "", "module": "",
            "whenModified": str(entry.get("updated_at") or ""), "modifiedBy": "", "carry": {}, "uncarried": [], "lines": lines, "source": "ledger"}


def fingerprint(batch: dict) -> str:
    """A hash of everything read about the entry: any change in Intacct
    between the preview and the push gives a different one."""
    import hashlib
    import json
    keep = {k: v for k, v in batch.items() if k != "source"}
    return hashlib.sha256(json.dumps(keep, sort_keys=True, default=str).encode("utf-8")).hexdigest()


def signed(line: dict) -> float:
    return _r2(line.get("amount")) * (1 if int(line.get("trType") or 1) > 0 else -1)


def find_line(batch: dict, rv: dict, intacct_record: str = "") -> Optional[int]:
    """The index of a review's AMA line in the entry: by its Intacct record
    number (from the ledger copy), else its ledger line id, else the one line
    on the AMA account with the same signed amount. None when not exactly one."""
    lines = batch.get("lines") or []
    if intacct_record:
        hits = [i for i, ln in enumerate(lines) if str(ln.get("recordNo")) == str(intacct_record)]
        return hits[0] if len(hits) == 1 else None
    if rv.get("lineId"):
        hits = [i for i, ln in enumerate(lines) if ln.get("ledgerId") and ln.get("ledgerId") == rv["lineId"]]
        if len(hits) == 1:
            return hits[0]
    hits = [i for i, ln in enumerate(lines)
            if ln.get("accountNo") in (rv["accountNo"], rv["toAccount"]) and abs(signed(ln) - _r2(rv["amount"])) < 0.005]
    return hits[0] if len(hits) == 1 else None


# ── An entry linked to a schedule (Urmi, 12/25/2026, IA-1311494) ─────────────
# An amortization entry carries RPESENTRY and RPESENTRYGLBATCH on its header:
# Intacct's own links to what made it. A change of the MEMO alone touches
# neither: every line goes back by its own record number, so nothing is made
# again, and the links are left off the update (Intacct keeps a header field
# that is not sent). They are read back after the push all the same, and one
# that moved is Check In Intacct, never Pushed. Any other change on such an
# entry (account, vendor, location ...) could put the books out of step with
# the schedule, so it is held.
def _memo_only(rv: dict) -> bool:
    return bool(new_memo(rv)) and target_account(rv) == rv["accountNo"] and not field_changes(rv)


def link_problems(batch: dict, targets: list[tuple[int, dict]], update: dict) -> list[str]:
    """Why a push on an entry with schedule links is held ([] = it may go)."""
    links = batch.get("links") or {}
    if not links or not targets:
        return []
    if all(_memo_only(rv) for _, rv in targets) and update.get("lineRecords"):
        return []
    return [f"This entry is linked to a schedule in Intacct, such as an amortization schedule ({', '.join(sorted(links))}). "
            "Nexus can change only the memo on it. Make this change in Intacct."]


def links_moved(before: dict, after: dict) -> list[str]:
    """After a push on a linked entry: a link that changed, or a line that was
    made again ([] = both are as they were)."""
    was = before.get("links") or {}
    if not was:
        return []
    now = after.get("links") or {}
    out = [f"The schedule link {k} was {was.get(k) or '(none)'}, Intacct now reads {now.get(k) or '(none)'}."
           for k in sorted(set(was) | set(now)) if was.get(k) != now.get(k)]
    if [str(ln.get("recordNo")) for ln in before.get("lines") or []] != [str(ln.get("recordNo")) for ln in after.get("lines") or []]:
        out.append("The lines of this scheduled entry have different record numbers in Intacct. Check that its schedule still shows it.")
    return out


def entry_problems(batch: dict, closed_through: str, links_apart: bool = False) -> list[str]:
    """Why this entry may not be edited from Nexus at all ([] = it may).
    `links_apart` = the caller asks link_problems about its schedule links."""
    if card_route(batch):
        return card_problems(batch, closed_through)
    out = []
    lines = batch.get("lines") or []
    if len(lines) < 2:
        out.append("The entry has fewer than two lines.")
    if any(not str((ln.get("carry") or {}).get(k) or "").strip() for ln in lines for k in ("ACCOUNTNO", "TR_TYPE", "TRX_AMOUNT")):
        out.append("A line of the entry was read without its account, side or amount. Nothing was changed.")
    apart = (batch.get("links") or {}) if links_apart else {}
    head = [f for f in batch.get("uncarried") or [] if f not in apart]
    if head:
        out.append(f"The entry carries {', '.join(head)}, which Nexus does not send back. Make this change in Intacct.")
    odd = sorted({f for ln in lines for f in ln.get("uncarried") or []})
    if odd:
        out.append(f"A line carries {', '.join(odd)}, which Nexus does not send back. Make this change in Intacct.")
    if any(str(ln.get("cleared") or "").strip().lower() not in _UNCLEARED for ln in batch.get("interEntity") or []):
        out.append("A line Intacct added to balance the entities is reconciled, and a change would write it again. Make this change in Intacct.")
    if batch.get("state") and batch["state"] not in assumptions.AMA_EDIT_STATES:
        out.append(f"The entry is {batch['state']} in Intacct; only {' or '.join(assumptions.AMA_EDIT_STATES)} entries are edited from Nexus.")
    out += closed_problems(batch.get("date"), closed_through)
    if assumptions.AMA_CLOSED_PERIOD_ONLY:
        return out
    if str(batch.get("transactionSource") or "").upper() == "BANK" and not assumptions.AMA_EDIT_BANK_SOURCE:
        out.append("Intacct made this entry from a bank transaction. Editing it from Nexus could undo its bank match, "
                   "so it is held until that is tested. Make this change in Intacct.")
    if (batch.get("module") or "") not in assumptions.AMA_EDIT_MODULES:
        out.append(f"The entry was posted by Intacct's {batch['module']} module; change it there.")
    if any(ln.get("currency") and ln.get("baseCurrency") and ln["currency"] != ln["baseCurrency"] for ln in lines):
        out.append("The entry has a line in a foreign currency. Make this change in Intacct.")
    if assumptions.AMA_EDIT_REFUSE_CLEARED and any(str(ln.get("cleared") or "").strip().lower() not in _UNCLEARED for ln in lines):
        out.append("A line of the entry is reconciled (cleared). Make this change in Intacct so the reconciliation is not disturbed.")
    return out


def _us(day: str) -> str:
    return f"{day[5:7]}/{day[8:10]}/{day[:4]}"


def closed_problems(day, closed_through: str, what: str = "The entry") -> list[str]:
    """The main control (Neil, 12/17/2026): nothing dated in a closed period."""
    day = str(day or "")[:10]
    if closed_through and day and day <= closed_through:
        return [f"{what} is dated {_us(day)}, in a closed period (books closed through {_us(closed_through)}). "
                "Open the period in Intacct and in AMA Settings first."]
    return []


# ── A credit card summary entry (Neil, 12/17/2026) ──────────────────────────
# The summary (Cash Management) is made from the credit card transaction, so
# the change goes on the card transaction's line (intacct_client
# read_card_transactions / update_card_transaction) and Intacct makes the
# summary again. The summary line is matched to exactly ONE card line - same
# account, same amount, and the same location and department where the
# summary carries them - or nothing is sent.
_CARD_FIELD = {"ACCOUNTNO": "GLACCOUNTNO", "DESCRIPTION": "DESCRIPTION", "LOCATION": "LOCATIONID", "DEPARTMENT": "DEPARTMENTID",
               "VENDORID": "VENDORID", "CUSTOMERID": "CUSTOMERID", "EMPLOYEEID": "EMPLOYEEID", "CLASSID": "CLASSID", "ITEMID": "ITEMID"}


def card_route(batch: dict) -> bool:
    """A card summary read with its card transactions (batch["card"])."""
    return "card" in batch


def card_problems(batch: dict, closed_through: str) -> list[str]:
    out = []
    if not assumptions.AMA_EDIT_CARD:
        return ["This is a credit card summary entry; changing its card transaction from Nexus is switched off. Make this change in Intacct."]
    if not batch.get("card"):
        out.append("Intacct has no credit card transaction behind this summary entry. Make this change in Intacct.")
    out += closed_problems(batch.get("date"), closed_through)
    return out


def card_txn_problems(t: dict, closed_through: str) -> list[str]:
    """Why this ONE card transaction cannot be updated. Asked only of the
    transaction a push changes (12/21/2026: entry 4524 listed all 14 card
    transactions behind its summary although only 27035 was being changed)."""
    name = t.get("recordId") or t.get("recordNo")
    out = closed_problems(t.get("date"), closed_through, f"Card transaction {name}")
    odd: dict = {}
    for ln in t.get("lines") or []:
        for f in ln.get("uncarried") or []:
            odd.setdefault(f, (ln.get("uncarriedValues") or {}).get(f, ""))
    if odd:
        said = ", ".join(f"{f} ({v})" if v else f for f, v in sorted(odd.items()))
        out.append(f"Card transaction {name} has a line carrying {said}, which Nexus does not send back. Make this change in Intacct.")
    if any(not ln["write"].get("GLACCOUNTNO") or not ln["write"].get("PAYMENTAMOUNT") for ln in t.get("lines") or []):
        out.append(f"A line of card transaction {name} was read without its account or amount. Nothing was changed.")
    return out


# ── One charge of a combined line (Charmi, 12/23/2026) ──────────────────────
# "If there are multiple entries in Credit card transaction, all of them need
# to show up in AMA. We cannot do half in Intacct and few in Nexus." The list
# shows each charge as a row of its own (ama_card_memos.split), named by
# Intacct's own number for the card line; a push reads THAT card transaction
# and changes THAT line - nothing is matched by amount.
CHARGE, DETAIL = "cc:", "gd:"
DETAIL_WHY = ("This is one part of an entry Intacct made from a bill, check or deposit. Nexus shows it but cannot change it - "
              "make this change in Intacct on the bill, check or deposit itself.")


def charge_no(line_id: str) -> str:
    """Intacct's number of the card line a row stands on, '' for any other row."""
    s = str(line_id or "")
    return s[len(CHARGE):] if s.startswith(CHARGE) and s[len(CHARGE):].isdigit() else ""


def is_detail(line_id: str) -> bool:
    return str(line_id or "").startswith(DETAIL)


def charge_now(line_id: str, account: str, amount, entity: str, department: str, picks: Optional[dict]) -> dict:
    """A pushed charge as its push left it, shaped as a ledger line - for Undo
    and Edit, which push reads and checks again on the card transaction."""
    picks, amount = picks or {}, _r2(amount)
    return {"id": line_id, "gl_code": account, "debit": max(amount, 0.0), "credit": max(-amount, 0.0),
            "location": (picks.get("location") or {}).get("id") or entity, "department": (picks.get("department") or {}).get("id") or department}


def charge_batch(txn: dict, rv: dict) -> dict:
    """The card transaction a charge is on, read as an entry of its own: its
    lines are the card lines, so the checks, the preview and the read-back are
    the ones every card push goes through."""
    mine = CHARGE + charge_no(rv["lineId"])
    lines = []
    for c in txn.get("lines") or []:
        w, ref = c["write"], CHARGE + str(c.get("recordNo") or "")
        raw = _r2(w.get("PAYMENTAMOUNT"))
        # The list's side of the line it stands on (a refund may read either way).
        side = _r2(rv["amount"]) if ref == mine else raw
        lines.append({"recordNo": ref, "lineNo": c.get("lineNo") or "", "accountNo": w.get("GLACCOUNTNO") or "", "accountTitle": "",
                      "trType": -1 if side < 0 else 1, "amount": abs(raw), "location": w.get("LOCATIONID") or "", "department": w.get("DEPARTMENTID") or "",
                      "memo": w.get("DESCRIPTION") or "", "vendorId": w.get("VENDORID") or "", "customerId": w.get("CUSTOMERID") or "",
                      "carry": {k: w[v] for k, v in _CARD_FIELD.items() if w.get(v)}, "uncarried": []})
    return {"recordNo": f"card-{txn['recordNo']}", "batchNo": rv.get("entryNo") or "", "journal": "", "date": txn.get("date") or rv.get("date") or "",
            "title": txn.get("description") or "", "state": txn.get("state") or "", "module": "11.CM", "source": "intacct",
            "lines": lines, "card": [txn], "charge": True}


def _card_hits(batch: dict, idx: int) -> list[tuple[int, int]]:
    """Every card line that could be behind summary line `idx`: the one match
    rule, for a push and for the words the list shows. A charge's own row IS
    its card line."""
    if batch.get("charge"):
        return [(0, idx)]
    ln = batch["lines"][idx]
    loc, dept = str(ln.get("location") or "").strip(), str(ln.get("department") or "").strip()
    hits = []
    for ti, t in enumerate(batch.get("card") or []):
        for li, c in enumerate(t.get("lines") or []):
            w = c["write"]
            if w.get("GLACCOUNTNO") != ln.get("accountNo") or abs(abs(_r2(w.get("PAYMENTAMOUNT"))) - _r2(ln.get("amount"))) >= 0.005:
                continue
            if loc and w.get("LOCATIONID") and w["LOCATIONID"] != loc:
                continue
            if dept and w.get("DEPARTMENTID") and w["DEPARTMENTID"] != dept:
                continue
            hits.append((ti, li))
    if len(hits) > 1:
        # A charge and a credit of the same amount (12/25/2026, IA-1213711: a
        # 0.99 credit): on a card transaction a credit is the negative line, so
        # the summary line's own side tells them apart. Two on the same side
        # still answer twice, and nothing is sent.
        side = signed(ln)
        hits = [(t, i) for t, i in hits if _r2(batch["card"][t]["lines"][i]["write"].get("PAYMENTAMOUNT")) * side > 0] or hits
    return hits


def card_lines_of(batch: dict, idx: int) -> list[tuple[dict, dict]]:
    """[(card transaction, its line)] that match summary line `idx`."""
    return [(batch["card"][t], batch["card"][t]["lines"][i]) for t, i in _card_hits(batch, idx)]


def card_line_of(batch: dict, idx: int) -> tuple[Optional[tuple[int, int]], str]:
    """((transaction index, line index), "") of the ONE card line behind
    summary line `idx`, else (None, why)."""
    hits = _card_hits(batch, idx)
    if len(hits) == 1:
        return hits[0], ""
    if not hits:
        return None, "No credit card transaction line matches this summary line (account and amount). Make this change in Intacct."
    return None, f"{len(hits)} credit card lines match this summary line. Make this change in Intacct so the right one is changed."


def card_update(batch: dict, targets: list[tuple[int, dict]], closed_through: str = "") -> tuple[dict, list[str]]:
    """The one card transaction update for these summary lines, and why it
    cannot be made. Every line of the card transaction goes back as read but
    for the fields the proposal changes; amounts never change."""
    picks, why = {}, []
    for idx, rv in targets:
        at, problem = card_line_of(batch, idx)
        if problem:
            why.append(f"{rv['reclassRef']}: {problem}")
        elif at in picks:
            why.append(f"{rv['reclassRef']}: another reclass is on the same card line.")
        else:
            picks[at] = rv
    if why or not picks:
        return {}, why
    txns = {t for t, _ in picks}
    if len(txns) != 1:
        return {}, ["These lines are on different credit card transactions. Push them one at a time."]
    ti = txns.pop()
    t = batch["card"][ti]
    why += card_txn_problems(t, closed_through)
    lines = []
    for li, c in enumerate(t["lines"]):
        w = dict(c["write"])
        rv = picks.get((ti, li))
        if rv:
            w["GLACCOUNTNO"] = target_account(rv)
            if new_memo(rv):
                w["DESCRIPTION"] = new_memo(rv)
            for f, v in field_changes(rv).items():
                if f in _CARD_FIELD:
                    w[_CARD_FIELD[f]] = v["id"]
                else:
                    why.append(f"{rv['reclassRef']}: {f} is not a field of a card transaction line. Make this change in Intacct.")
        lines.append(w)
    for (_, li) in picks:
        if str(t["lines"][li]["write"].get("ALLOCATION") or "").strip():
            why.append("This card line is split by an allocation, which Intacct does not let Nexus change. Make this change in Intacct.")
    for c, w in zip(t["lines"], lines):
        if abs(_r2(c["write"].get("PAYMENTAMOUNT")) - _r2(w.get("PAYMENTAMOUNT"))) >= 0.005:
            why.append("The change would alter an amount. Nothing was changed.")
    # What Intacct keeps on each line by itself, to be read back unchanged -
    # Intacct's copy of the department only where the department stays.
    kept = [{k: v for k, v in (c.get("kept") or {}).items()
             if k != "DEPT" or str(w.get("DEPARTMENTID") or "") == str(c["write"].get("DEPARTMENTID") or "")}
            for c, w in zip(t["lines"], lines)]
    return ({"kind": "card", "recordNo": t["recordNo"], "recordId": t.get("recordId") or "", "lines": lines, "kept": kept,
             "changed": sorted(li for (_, li) in picks)} if not why else {}), why


def verify_card_after(update: dict, after: dict) -> list[str]:
    """What does not match when the card transaction is read again."""
    sent, got = update.get("lines") or [], after.get("lines") or []
    if len(sent) != len(got):
        return [f"Intacct shows {len(got)} lines on the card transaction, {len(sent)} were sent."]
    out = []
    for n, (s, g) in enumerate(zip(sent, got), start=1):
        w = g.get("write") or {}
        for f, v in s.items():
            if f == "PAYMENTAMOUNT":
                if abs(_r2(w.get(f)) - _r2(v)) >= 0.005:
                    out.append(f"Line {n}: the amount differs from what was sent.")
            elif str(w.get(f) or "").strip() != str(v or "").strip():
                out.append(f"Line {n}: {f} {w.get(f) or '(none)'} in Intacct, {v or '(none)'} sent.")
    for n, (k, g) in enumerate(zip(update.get("kept") or [], got), start=1):
        now = g.get("kept") or {}
        for f, v in k.items():
            if str(now.get(f) or "").strip() != str(v or "").strip():
                out.append(f"Line {n}: {f} was {v or '(none)'}, Intacct now reads {now.get(f) or '(none)'}.")
    return out


def line_problem(batch: dict, idx: Optional[int], rv: dict) -> tuple[str, bool]:
    """(why this line cannot be changed, already_done). Already done = the
    line is already on the picked account (the change was made in Intacct)."""
    if idx is None:
        return "The AMA line could not be found exactly once on the entry. Make this change in Intacct.", False
    ln = batch["lines"][idx]
    if abs(signed(ln) - _r2(rv["amount"])) >= 0.005:
        return f"The line's amount in the entry ({signed(ln):z,.2f}) is not the AMA line's ({_r2(rv['amount']):z,.2f}). Nothing was changed.", False
    target = target_account(rv)
    if ln.get("accountNo") == target and _fields_done(ln, rv) and _memo_done(ln, rv):
        return "", True
    if ln.get("accountNo") not in (rv["accountNo"], target):
        return f"The line is on account {ln.get('accountNo')} now, not the AMA account {rv['accountNo']}. It was changed elsewhere.", False
    return "", False


# The fields of a line a proposal may change besides the GL (ACCOUNTNO) and
# the memo (DESCRIPTION): kind -> (Intacct GLENTRY field, label). The kinds
# are the ledger dimensions (/accounting/reports/dimensions) and the location
# (Intacct's LOCATION, the entity - Neil, 12/14/2026: "we don't get the option
# to change the location"; picked from the entities the caller may read). The
# amount, the side and the date are never on this list.
LINE_FIELDS = {
    "location": ("LOCATION", "Location"),
    "department": ("DEPARTMENT", "Department"),
    "vendor": ("VENDORID", "Vendor"),
    "customer": ("CUSTOMERID", "Customer"),
    "employee": ("EMPLOYEEID", "Employee"),
    # Our Project-Job is Intacct's CLASS dimension, renamed (12/23/2026, entry
    # 93307: sent as PROJECTID, Intacct took the entry and left it blank).
    "project": ("CLASSID", "Project-Job"),
    "item": ("ITEMID", "Item"),
}
_TOP = {"VENDORID": "vendorId", "CUSTOMERID": "customerId", "DEPARTMENT": "department", "LOCATION": "location"}


def field_changes(rv: dict) -> dict:
    """{Intacct field: {kind, id, name}} the proposal sets. The older vendor /
    customer pick (partyKind / partyId) counts as one of them."""
    out = {}
    kind = rv.get("partyKind") or ""
    if kind in ("vendor", "customer") and rv.get("partyId"):
        out[LINE_FIELDS[kind][0]] = {"kind": kind, "id": str(rv["partyId"]), "name": rv.get("partyName") or ""}
    for k, v in (rv.get("fields") or {}).items():
        if k in LINE_FIELDS and isinstance(v, dict) and str(v.get("id") or "").strip():
            out[LINE_FIELDS[k][0]] = {"kind": k, "id": str(v["id"]).strip(), "name": str(v.get("name") or "")}
    return out


def line_value(ln: dict, field: str) -> str:
    """A field of a line as read (its carry, else the read's own key)."""
    v = (ln.get("carry") or {}).get(field)
    if v in (None, "") and field in _TOP:
        v = ln.get(_TOP[field])
    return str(v or "").strip()


HISTORY_TAG = "Nexus AMA"


def target_account(rv: dict) -> str:
    """Where the line ends up: the picked GL, else (a memo change alone) where it is."""
    return rv.get("toAccount") or rv["accountNo"]


def new_memo(rv: dict) -> str:
    return str(rv.get("newMemo") or "").strip()[:1000]


def _memo_done(ln: dict, rv: dict) -> bool:
    want = new_memo(rv)
    return not want or str(ln.get("memo") or "").strip() == want


def _fields_done(ln: dict, rv: dict) -> bool:
    return all(line_value(ln, f) == v["id"] for f, v in field_changes(rv).items())


def edit_update(batch: dict, targets: list[tuple[int, dict]], by: str) -> dict:
    """The one update for an entry: every line as read, the target lines on
    their new account (and vendor / customer). Amounts never change."""
    by_idx = dict(targets)
    lines = []
    for i, ln in enumerate(batch["lines"]):
        carry = dict(ln.get("carry") or {})
        rv = by_idx.get(i)
        if rv:
            carry["ACCOUNTNO"] = target_account(rv)
            if new_memo(rv):
                carry["DESCRIPTION"] = new_memo(rv)     # Intacct's line memo
            for f, v in field_changes(rv).items():
                carry[f] = v["id"]
        lines.append(carry)
    header = dict(batch.get("carry") or {})
    out = {"recordNo": batch["recordNo"], "header": header, "state": batch.get("state") or "",
           "historyComment": history_comment(targets, by), "lines": lines}
    # Neil, 12/17/2026 ("we want to be able to edit reconciled entries"): each
    # line goes back with its own Intacct record number, so Intacct updates
    # the lines in place rather than deleting and writing them again - a
    # reconciled line may never be deleted (entry 92764). Kept beside the
    # lines, never in them: the lines stay exactly as read.
    ids = [str(ln.get("recordNo") or "") for ln in batch["lines"]]
    if assumptions.AMA_KEEP_LINE_IDS and batch.get("source") != "ledger" and all(i.isdigit() for i in ids):
        out["lineRecords"] = ids
    return out


def history_comment(targets: list[tuple[int, dict]], by: str) -> str:
    """The short line Intacct's History tab keeps (Charmi, 12/16/2026: "you can
    shorten the comment"): 'Nexus AMA: R-c3ffbeff, 63501 to 63106. Approved by
    Charmi Desai.' Several reclasses on one entry are parted by '; '."""
    refs = "; ".join(f"{rv['reclassRef']}, {change_words(rv)}" for _, rv in targets)
    return f"{HISTORY_TAG}: {refs}. Approved by {by}."


def change_words(rv: dict) -> str:
    """'{AMA} to 6100' / 'memo changed' / 'vendor V01812' - for the history and Intacct's comment."""
    parts = [f"{rv['accountNo']} to {rv['toAccount']}"] if rv.get("toAccount") else []
    if new_memo(rv):
        parts.append("memo changed")
    for v in field_changes(rv).values():
        parts.append(f"{LINE_FIELDS[v['kind']][1].lower()} {v['id']}")
    return ", ".join(parts) or "no change"


def amounts_unchanged(batch: dict, update: dict, memo_lines: Optional[set] = None, changed: Optional[dict] = None) -> bool:
    """Same number of lines, and each line's side and amount exactly as read.
    `changed` ({line index: fields}, changed_fields_of) names the only fields
    that may differ, line by line - every other field of every line goes back
    exactly as read. Without it, the account, vendor and customer may differ
    on any line and the memo (DESCRIPTION) only on `memo_lines`."""
    before, after = batch.get("lines") or [], update.get("lines") or []
    if len(before) != len(after):
        return False
    for i, (b, a) in enumerate(zip(before, after)):
        carry = b.get("carry") or {}
        if str(carry.get("TR_TYPE")) != str(a.get("TR_TYPE")) or str(carry.get("TRX_AMOUNT")) != str(a.get("TRX_AMOUNT")):
            return False
        if changed is not None:
            free = set(changed.get(i) or ())
        else:
            free = {"ACCOUNTNO", "VENDORID", "CUSTOMERID", *(("DESCRIPTION",) if memo_lines and i in memo_lines else ())}
        free -= {"TR_TYPE", "TRX_AMOUNT"}     # the side and the amount never; LOCATION only when the proposal names it
        for k in set(carry) | set(a):
            if k not in free and str(carry.get(k) or "") != str(a.get(k) or ""):
                return False
    return True


def changed_fields_of(targets: list[tuple[int, dict]]) -> dict:
    """{line index: the Intacct fields a push may change on it}."""
    return {i: {"ACCOUNTNO", *field_changes(rv), *(("DESCRIPTION",) if new_memo(rv) else ())} for i, rv in targets}


def memo_lines_of(targets: list[tuple[int, dict]]) -> set:
    """The lines whose memo a push changes."""
    return {i for i, rv in targets if new_memo(rv)}


def changes_of(batch: dict, targets: list[tuple[int, dict]]) -> list[dict]:
    """What the preview lists: each line that changes, before -> after."""
    out = []
    for i, rv in targets:
        ln = batch["lines"][i]
        fx = field_changes(rv)
        out.append({
            "reviewId": rv["id"], "reclassRef": rv["reclassRef"], "lineNo": ln.get("lineNo") or str(i + 1), "recordNo": ln.get("recordNo") or "",
            "accountBefore": ln.get("accountNo") or "", "accountBeforeTitle": ln.get("accountTitle") or rv.get("accountTitle") or "",
            "accountAfter": target_account(rv), "accountAfterTitle": rv.get("toAccountTitle") or ("" if rv.get("toAccount") else ln.get("accountTitle") or ""),
            "vendorBefore": line_value(ln, "VENDORID"), "vendorAfter": fx["VENDORID"]["id"] if "VENDORID" in fx else line_value(ln, "VENDORID"),
            "customerBefore": line_value(ln, "CUSTOMERID"), "customerAfter": fx["CUSTOMERID"]["id"] if "CUSTOMERID" in fx else line_value(ln, "CUSTOMERID"),
            # Every other field that changes, before -> after (the vendor and customer have their own columns).
            "fields": [{"kind": v["kind"], "label": LINE_FIELDS[v["kind"]][1], "before": line_value(ln, f), "after": v["id"], "afterName": v["name"]}
                       for f, v in fx.items() if f not in ("VENDORID", "CUSTOMERID")],
            "amount": signed(ln), "location": ln.get("location") or "", "department": ln.get("department") or "", "memo": ln.get("memo") or "",
            "memoBefore": ln.get("memo") or "", "memoAfter": new_memo(rv) or (ln.get("memo") or ""),
        })
    return out


def _sent_lines(update: dict, got: list[dict]) -> Optional[list[dict]]:
    """The lines read back that are the ones sent, in the order sent - by
    record number, else by account, side, amount and location. What is left
    over is what Intacct added. None when a sent line is not there."""
    ids, left, out = update.get("lineRecords") or [], list(got), []
    for n, s in enumerate(update.get("lines") or []):
        hit = next((g for g in left if n < len(ids) and str(g.get("recordNo")) == ids[n]), None)
        if hit is None:
            hit = next((g for g in left if g.get("accountNo") == s.get("ACCOUNTNO") and str(g.get("trType")) == str(s.get("TR_TYPE"))
                        and abs(_r2(g.get("amount")) - _r2(s.get("TRX_AMOUNT"))) < 0.005
                        and line_value(g, "LOCATION") == str(s.get("LOCATION") or "").strip()), None)
        if hit is None:
            return None
        left.remove(hit)
        out.append(hit)
    return out


def verify_after(update: dict, after: dict, memo_lines: Optional[set] = None, changed: Optional[dict] = None,
                 parents: Optional[dict] = None) -> list[str]:
    """What does not match when the entry is read again after the update
    ([] = Intacct holds exactly what was sent). The memo is checked on the
    lines whose memo was changed (`memo_lines`), and every other field that
    was changed on its line (`changed`, changed_fields_of). An update sent
    with a source entity may come back with the inter-entity lines Intacct
    added, and every entity must then balance."""
    sent, got = update.get("lines") or [], after.get("lines") or []
    own = after.get("interEntity") or []
    out = []
    if own and not update.get("sourceEntity"):
        out.append(LEFT_OVER)
    if update.get("sourceEntity"):
        nets, unknown = _nets([(line_value(g, "LOCATION"), signed(g)) for g in (*got, *own)], parents or {})
        off = _off_words(nets)
        if off or unknown:
            out.append("The inter-entity lines Intacct adds could not be confirmed: "
                       + (off or f"the entity of location {', '.join(unknown)} is not known") + ".")
        else:
            out += pair_problems([_cents(g) for g in got], [_cents(g) for g in own], update["sourceEntity"], parents or {})
        got = _sent_lines(update, got) or got
    if len(sent) != len(got):
        return [f"Intacct shows {len(got)} lines on the entry, {len(sent)} were sent.", *out]
    for n, (s, g) in enumerate(zip(sent, got), start=1):
        if (g.get("accountNo") or "") != (s.get("ACCOUNTNO") or ""):
            out.append(f"Line {n}: account {g.get('accountNo')} in Intacct, {s.get('ACCOUNTNO')} sent.")
        if abs(_r2(g.get("amount")) - _r2(s.get("TRX_AMOUNT"))) >= 0.005 or str(g.get("trType")) != str(s.get("TR_TYPE")):
            out.append(f"Line {n}: amount or side differs from what was sent.")
        for key, field in (("vendorId", "VENDORID"), ("customerId", "CUSTOMERID")):
            if (g.get(key) or "") != (s.get(field) or ""):
                out.append(f"Line {n}: {field} {g.get(key) or '(none)'} in Intacct, {s.get(field) or '(none)'} sent.")
        if memo_lines and (n - 1) in memo_lines and str(g.get("memo") or "").strip() != str(s.get("DESCRIPTION") or "").strip():
            out.append(f"Line {n}: the memo in Intacct is not the one sent.")
        for f in sorted((changed or {}).get(n - 1) or ()):
            if f in ("ACCOUNTNO", "DESCRIPTION", "VENDORID", "CUSTOMERID"):
                continue
            if line_value(g, f) != str(s.get(f) or "").strip():
                out.append(f"Line {n}: {f} {line_value(g, f) or '(none)'} in Intacct, {s.get(f) or '(none)'} sent.")
    return out


def records_moved(before: dict, after: dict, changed: Optional[dict] = None, banks: Optional[set] = None) -> list[str]:
    """The entry's lines came back with Intacct record numbers they did not
    have before the update ([] = every line that matters kept its record).
    Only a bank-made entry needs them kept: its bank match points at a line.

    12/24/2026: all 11 pushes held for this since 12/23 were false alarms.
    Intacct writes a line again when its account or location changes, and the
    bank's own line kept its number every time. So a line this push CHANGED
    may come back with a new one, unless it is reconciled or on a bank or card
    account (`banks`, from the chart; None = not known, and then any new
    number is said, as before)."""
    if str(before.get("transactionSource") or "").upper() != "BANK":
        return []
    lines = before.get("lines") or []
    now = {str(ln.get("recordNo") or "") for ln in after.get("lines") or []}
    lost = [(i, ln) for i, ln in enumerate(lines) if str(ln.get("recordNo") or "") not in now]
    if not lost:
        return []
    known = banks and any(str(ln.get("accountNo") or "") in banks for ln in lines)
    if known and all(i in (changed or {}) and str(ln.get("accountNo") or "") not in banks
                     and str(ln.get("cleared") or "").strip().lower() in _UNCLEARED for i, ln in lost):
        return []
    return ["The entry's lines have new record numbers in Intacct. Check that its bank transaction is still matched."]


# ── Each entity must still balance (12/22/2026, entry 94919) ────────────────
# Intacct refused Charmi's push of entry 94919 on 12/18/2026: "Journal
# entries typically require a source entity, or must be balanced across
# entities." The entry was 1,200.00 debit in 30000 and 1,200.00 credit in
# 30001 (a location of entity 30000 - one entity, balanced); the reclass
# moved the credit line to location 32001 (entity 32000), so 30000 and 32000
# were each 1,200.00 out. Nexus works the entities out before anything is
# sent. Charmi, 12/24/2026 ("they should be also be able to be pushed"): such
# a change goes as an inter-entity entry - the update names the entity the
# entry was in as its source entity (GLBATCH BASELOCATION_NO, what Intacct's
# refusal asks for) and Intacct adds the due-to / due-from lines from its own
# inter-entity setup. Nexus never makes those lines.
# An entry already across entities (12/24/2026, IA-1296478: Vinod was refused
# twice for the lines Intacct itself had added that morning): those lines are
# read apart (batch["interEntity"]), left out of the update, and Intacct writes
# them again from the same source entity (`own_source`). One that crosses
# entities without Intacct's own lines still has no source to name.
LEFT_OVER = "Intacct kept the lines it had added to balance the entities, and this entry does not need them any more."
MIXED_ENTITY = ("This change moves money between entities, and Nexus cannot tell one entity the entry was in before it, so it cannot ask "
                "Intacct for the lines that balance each entity ({off}). Make this change in Intacct. Nothing was sent.")


def entity_of(code: str, parents: dict) -> str:
    """The legal entity a location rolls up to ('' when it cannot be told):
    a code ending in 000 is its own entity; a location goes up the books'
    parents (legal_entities.main_of)."""
    code = str(code or "").strip()
    if not code:
        return ""
    if legal_entities.is_main_code(code):
        return code
    return legal_entities.main_of(code, parents or {})


def _nets(lines: list[tuple[str, float]], parents: dict) -> tuple[dict, list[str]]:
    nets, unknown = {}, []
    for loc, amt in lines:
        ent = entity_of(loc, parents)
        if not ent:
            unknown.append(loc or "(none)")
            continue
        nets[ent] = round(nets.get(ent, 0.0) + amt, 2)
    return nets, unknown


def _off_words(nets: dict) -> str:
    """'entity 12000 is 5.00 out, entity 57000 is 5.00 out' ('' = all balance)."""
    return ", ".join(f"entity {e} is {abs(v):,.2f} out" for e, v in sorted(nets.items()) if abs(v) >= 0.005)


def own_source(batch: dict, parents: dict) -> str:
    """The source entity of an entry that carries Intacct's own inter-entity
    lines ('' = cannot be told): the one Intacct names, else the one entity
    every pair of those lines has a side in. Between two entities either
    would do; the one Intacct used holds its line at the entity itself."""
    own = batch.get("interEntity") or []
    ents = [entity_of(line_value(ln, "LOCATION"), parents) for ln in own]
    if not own or "" in ents:
        return ""
    named = entity_of(batch.get("sourceEntity") or "", parents)
    if named in ents:
        return named
    hubs = sorted({e for e in ents if ents.count(e) * 2 == len(own)})
    if len(hubs) == 2:
        at = [e for e in hubs if any(line_value(ln, "LOCATION") == e for ln in own)]
        first = entity_of(line_value(batch["lines"][0], "LOCATION"), parents) if batch.get("lines") else ""
        return at[0] if len(at) == 1 else first if first in hubs else ""
    return hubs[0] if len(hubs) == 1 else ""


def pair_problems(lines: list[tuple[str, int]], own: list[tuple[str, int]], source: str, parents: dict) -> list[str]:
    """How Intacct's own inter-entity lines differ from the ones it writes for
    these lines ([] = exactly those). Its rule, the same on every one of the
    1,628 journal entries across entities in our ledger (12/24/2026): each
    line outside the source entity gets ONE pair - the opposite amount where
    the line is, and the line's own amount in the source entity. `lines` and
    `own` are (location, signed cents)."""
    away = [(loc, c) for loc, c in lines if c and entity_of(loc, parents) != source]
    here = sorted((loc, c) for loc, c in own if entity_of(loc, parents) != source)
    there = sorted(c for loc, c in own if entity_of(loc, parents) == source)
    if here == sorted((loc, -c) for loc, c in away) and there == sorted(c for _, c in away):
        return []
    return [f"The inter-entity lines Intacct added are not the ones this entry needs from entity {source}: {len(own)} there, {2 * len(away)} expected, one pair for each line outside it."]


def _cents(line: dict) -> tuple[str, int]:
    return line_value(line, "LOCATION"), round(signed(line) * 100)


def inter_entity(batch: dict, update: dict, parents: dict) -> tuple[str, list[str]]:
    """(the source entity the update must name, why it must not be sent).
    ("", []) = every entity balances and it goes as it is. Asked only when the
    update moves a line to another location, or Intacct's own inter-entity
    lines are left out of it: any other entry sent back with every location as
    read is the entry Intacct already took."""
    own = batch.get("interEntity") or []
    before = batch.get("lines") or []
    after = update.get("lines") or []
    if len(before) != len(after):
        return "", []          # amounts_unchanged refuses this already
    if not own and all(str(line_value(b, "LOCATION")) == str(a.get("LOCATION") or "").strip() for b, a in zip(before, after)):
        return "", []
    rows = []
    for a in after:
        try:
            amt = round(float(a.get("TRX_AMOUNT") or 0), 2)
        except ValueError:
            amt = 0.0
        rows.append((str(a.get("LOCATION") or "").strip(), amt * (-1 if str(a.get("TR_TYPE")) == "-1" else 1)))
    nets, unknown = _nets(rows, parents)
    if unknown and own:
        return "", [f"Nexus cannot tell which entity location {', '.join(unknown)} belongs to, so it cannot ask Intacct to balance the entities again. Make this change in Intacct. Nothing was sent."]
    if unknown:
        # 12/23/2026 (IA-1293974, IA-1296090): a location the books' list does
        # not place held good changes. Intacct checks every entity balances
        # itself and refuses the whole entry, changing nothing, when one does
        # not (entry 94919) - so Nexus leaves that one to Intacct.
        return "", []
    off = _off_words(nets)
    if not off:
        return "", []
    if own_source(batch, parents) in nets:
        return own_source(batch, parents), []
    was, lost = _nets([(line_value(b, "LOCATION"), signed(b)) for b in before], parents)
    if len(was) != 1 or lost:
        return "", [MIXED_ENTITY.format(off=off)]
    return next(iter(was)), []


def moves_location(batch: dict, targets: list[tuple[int, dict]]) -> bool:
    """A reclass in `targets` changes a line's location."""
    return any("LOCATION" in field_changes(rv) and field_changes(rv)["LOCATION"]["id"] != line_value(batch["lines"][i], "LOCATION")
               for i, rv in targets)


# ── Shapes ───────────────────────────────────────────────────────────────────
def ledger_line_id(x: dict) -> str:
    """A ledger line's id (the entry read names it `id`, older reads `line_id`)."""
    return str(x.get("id") or x.get("line_id") or "")


def line_now(lines: list[dict], line_id: str, account: str, amount) -> Optional[dict]:
    """A pushed line as the books hold it now, among its entry's ledger lines:
    by its line id, else - a push can give the line a new id - the ONE line on
    `account` with the same amount. None when it cannot be told. Shared by
    Reclassify's Undo / Edit and Push Reclasses' Undo / Edit."""
    hit = next((x for x in lines if ledger_line_id(x) == line_id), None)
    if hit is None:
        cands = [x for x in lines if str(x.get("gl_code") or "") == account and _r2(_r2(x.get("debit")) - _r2(x.get("credit"))) == _r2(amount)]
        hit = cands[0] if len(cands) == 1 else None
    return hit


def review_out(r: models.AccountingAmaLineReview, names: dict, pusher_list=None) -> dict:
    import ama_push_help          # it reads this module's LINE_FIELDS
    n = lambda e: names.get((e or "").lower(), "")  # noqa: E731
    return {
        # Proposed by someone who may push: no approval, theirs to push.
        "readyToPush": bool(pusher_list is not None and (r.reclass_status or "") == AWAITING
                            and not needs_review(r.proposed_by, pusher_list)),
        "id": r.id, "lineRef": r.line_ref, "entityCode": r.entity_code or "", "entryId": r.entry_id or "", "entryNo": r.entry_no or "",
        "lineId": r.line_id or "", "accountNo": r.account_no or "", "accountTitle": r.account_title or "", "date": r.entry_date or "",
        "amount": _r2(r.amount), "description": r.description or "", "departmentId": r.department_id or "",
        "note": r.note or "", "noteBy": r.note_by or "", "noteByName": n(r.note_by), "noteAt": r.note_at or "",
        # Who Should Answer (Neil, 12/21/2026): Nexus only, never in a push.
        "answerBy": getattr(r, "answer_by", "") or "", "answerByName": n(getattr(r, "answer_by", "")),
        "answerSetBy": getattr(r, "answer_set_by", "") or "", "answerSetByName": n(getattr(r, "answer_set_by", "")),
        "answerSetAt": getattr(r, "answer_set_at", "") or "",
        "status": r.reclass_status or "", "reclassRef": r.reclass_ref or "",
        "toAccount": r.to_account or "", "toAccountTitle": r.to_account_title or "",
        "partyKind": r.party_kind or "", "partyId": r.party_id or "", "partyName": r.party_name or "", "reclassMemo": r.reclass_memo or "",
        "newMemo": getattr(r, "new_memo", "") or "",
        "fields": dict(getattr(r, "field_changes", None) or {}),
        "proposedBy": r.proposed_by or "", "proposedByName": n(r.proposed_by), "proposedAt": r.proposed_at or "",
        "reviewNote": r.review_note or "",
        "approvedBy": r.approved_by or "", "approvedByName": n(r.approved_by), "approvedAt": r.approved_at or "",
        "pushMode": r.push_mode or "", "intacctRef": r.intacct_ref or "", "pushError": r.push_error or "",
        "pushHelp": ama_push_help.explain(r.push_error, check=(r.reclass_status or "") == CHECK, row=ama_push_help.row_of(r)),
        "history": list(r.history or []),
    }


def review_names(r: models.AccountingAmaLineReview) -> list:
    return [r.note_by, r.proposed_by, r.approved_by, getattr(r, "answer_by", ""), getattr(r, "answer_set_by", ""),
            *[h.get("by") for h in (r.history or []) if isinstance(h, dict)]]


def log(r: models.AccountingAmaLineReview, by: str, event: str, at: Optional[str] = None) -> None:
    r.history = [*(r.history or []), {"at": at or _now(), "by": by, "event": event[:500]}]


# Urmi, 12/24/2026 ("it should say who posted rather than only Nexus"): Intacct
# stamps Modified By with the login a push signs in with, so it always reads
# nexus. A journal entry's History comment names the person; a card transaction
# update takes no comment. So the entry, opened in Nexus, says who - read from
# the lines' own history, whose push events start with one of these.
EDITED_EVENT = "Edited the original entry in Intacct"
TOOK_EVENT = "Intacct took the update"
_IA_NO = re.compile(r"^IA-\d+$")


def changed_by(db: Session, entry_id: str, entry_no: str = "") -> list[dict]:
    """[{by, at}]: who changed this entry in Intacct from Nexus, each person
    once with their latest push, newest first. An entry the sync stored again
    has a new id, so its Intacct number (IA-<n>) finds it too."""
    R = models.AccountingAmaLineReview
    same = R.entry_id == entry_id
    if _IA_NO.match(str(entry_no or "")):
        same = same | (R.entry_no == entry_no)
    last: dict = {}
    for (history,) in db.query(R.history).filter(same).all():
        for h in history or []:
            if isinstance(h, dict) and h.get("by") and str(h.get("event") or "").startswith((EDITED_EVENT, TOOK_EVENT)):
                who = str(h["by"]).lower()
                last[who] = max(last.get(who, ""), str(h.get("at") or ""))
    # The journal entry editor (Neil, 12/23/2026) keeps its own changes.
    V = models.AccountingEntryVersion
    same = V.entry_id == entry_id
    if _IA_NO.match(str(entry_no or "")):
        same = same | (V.entry_no == entry_no)
    for by, at in db.query(V.by, V.at).filter(same, V.outcome.in_(("posted", "check"))).all():
        last[by] = max(last.get(by, ""), at or "")
    return [{"by": who, "at": at} for who, at in sorted(last.items(), key=lambda x: x[1], reverse=True)]


# ── A pushed memo shows at once (Urmi, 12/29/2026, IA-1311867) ───────────────
# Nexus reads the accounting app's copy of the ledger, which changes only when
# its Intacct sync finishes (every 30 minutes, acct_store.py). Until then a
# line showed its old memo right after a push Intacct had confirmed. So the
# reads people look at put the pushed memo on the line until a sync that
# finished well after the push has it. Never on a read a push or a report uses.
SYNC_OVERLAP = timedelta(minutes=15)     # a sync finishing this soon after a push may have read Intacct before it
SYNC_UNKNOWN = timedelta(hours=1)        # when the last sync is not known


def _memos_since() -> str:
    try:
        at = datetime.fromisoformat(acct_store.version().replace("Z", "+00:00"))
        at = at if at.tzinfo else at.replace(tzinfo=timezone.utc)
        return (at.astimezone(timezone.utc) - SYNC_OVERLAP).isoformat()
    except ValueError:
        return (datetime.now(timezone.utc) - SYNC_UNKNOWN).isoformat()


def pushed_memos(db: Session) -> dict[str, str]:
    """{ledger line id: its memo in Intacct} for the memos pushed, and read
    back from Intacct, since the ledger copy was last synced. A card charge is
    not a ledger line and is left out."""
    L, P, R = models.AccountingAmaPushLog, models.AccountingAmaPushPreview, models.AccountingAmaLineReview
    logs = (db.query(L.preview_id, L.entry_key).filter(L.at >= _memos_since(), L.outcome == "edited", L.mode == "live")
            .order_by(L.at).all())
    if not logs:
        return {}
    entries = {(pid, str(e.get("key"))): e for pid, es in db.query(P.id, P.entries).filter(P.id.in_({x.preview_id for x in logs})).all() for e in es or []}
    memos: dict = {}
    for x in logs:                       # oldest first: the latest push of a line wins
        for c in (entries.get((x.preview_id, str(x.entry_key))) or {}).get("changes") or []:
            if (c.get("memoAfter") or "") != (c.get("memoBefore") or ""):
                memos[c.get("reviewId")] = c["memoAfter"]
    if not memos:
        return {}
    lines = db.query(R.id, R.line_id).filter(R.id.in_(list(memos))).all()
    return {line_id: memos[rid] for rid, line_id in lines if line_id and not charge_no(line_id)}


def put_memos(rows: list[dict], memos: dict[str, str], field: str = "memo") -> list[dict]:
    """The rows with their pushed memos - copies, for a row may be a kept answer's."""
    ref = lambda r: str(r.get("lineId") or "") or ledger_line_id(r)  # noqa: E731
    return [{**r, field: memos[ref(r)]} if ref(r) in memos else r for r in rows]


async def show_pushed_memos(rows: list[dict]) -> list[dict]:
    if not rows:
        return rows

    def read():
        db = SessionLocal()
        try:
            return pushed_memos(db)
        finally:
            db.close()
    memos = await asyncio.to_thread(read)
    return put_memos(rows, memos) if memos else rows


# ── Who may post to Intacct ──────────────────────────────────────────────────
# An access of its own, given in Settings > People & Access > Roles & Access
# (Neil, 12/30/2026: "it should be linked to the roles and managed through the
# access there"): Editor posts, Full is a bookkeeper - posts, and what other
# people propose waits on them. No tier and no Accounting level opens it, and
# only a Super Administrator hands it out (auth.OWNER_ONLY_GRANTS). The people
# who could post before got it once (post_access_seed.py).
POST_GRANT = "intacct-post"


def _holders(db: Session) -> dict[str, int]:
    """{email: level} of everyone who holds it, less anybody who has left. Read
    fresh each time: taken away, it is gone at once."""
    from auth import MODULE_LEVELS, grant_level
    G, M, P = models.NexusGroup, models.NexusGroupMember, models.NexusEmployee
    out: dict[str, int] = {}
    for email, mods in db.query(M.email, G.allowed_modules).join(G, G.id == M.group_id).filter(G.allowed_modules.like(f"%{POST_GRANT}%")).order_by(M.added_at, M.email).all():
        for part in (mods or "").split(","):
            mid, _, level = part.strip().partition(":")
            if mid == POST_GRANT and email:
                e = email.strip().lower()
                out[e] = max(out.get(e, 0), list(MODULE_LEVELS).index(grant_level(level)) + 1)
    if out:
        here: dict[str, bool] = {}
        for email, status, gone in db.query(P.work_email, P.status, P.deleted_at).filter(func.lower(P.work_email).in_(list(out))).all():
            e = email.strip().lower()
            here[e] = here.get(e, False) or (not (gone or "") and (status or "active") not in ("inactive", "offboarded"))
        out = {e: n for e, n in out.items() if here.get(e, True)}
    return out


def bookkeepers(db: Session) -> list[str]:
    """Full: other people's changes wait on them, and they are belled."""
    return [e for e, n in _holders(db).items() if n >= 3]


def _themselves(email: str, holders: list[str]) -> bool:
    """`email` holds it - and so does whoever is really at the keyboard. Act As
    makes a person somebody else for the whole server; what is written to
    Intacct is never borrowed that way (Neil, 12/30/2026: "make sure no one
    except those that have authorization to write to intacct can use it")."""
    e = (email or "").lower()
    if not e or e not in holders:
        return False
    import audit_capture
    c = audit_capture.current()
    return not (c and c.acting_as == e and c.actor not in holders)


def is_bookkeeper(db: Session, email: str) -> bool:
    return _themselves(email, bookkeepers(db))


# ── Who may push, and what needs a review ────────────────────────────────────
# Neil, 12/17/2026: "If an accountant makes the change, that should not
# require an approval. The approval is for the accountant and higher if
# someone else does it ... We don't need accountants approving other
# accountants." ONE rule: a change proposed by someone who may push is theirs
# to preview and push - it is never belled to the bookkeepers and never
# stands in Approvals; a change proposed by anyone else waits on the
# bookkeepers as before. The status stays Awaiting Bookkeeper either way (the
# push, the preview and the batch read it); `readyToPush` says which it is.
def pushers(db: Session) -> list[str]:
    """Everyone who may post: Editor and up."""
    return [e for e, n in _holders(db).items() if n >= 2]


def may_push(db: Session, email: str) -> bool:
    """THE question every write to Intacct asks."""
    return _themselves(email, pushers(db))


def needs_review(proposed_by: str, pusher_list) -> bool:
    """Does a waiting change need a bookkeeper's review? Only when the person
    who proposed it may not push."""
    return (proposed_by or "").lower() not in {e.lower() for e in pusher_list}


# ── On the AMA list ──────────────────────────────────────────────────────────
def load_reviews(db: Session, reach: Optional[set], names_of) -> list[dict]:
    """Every review the caller reaches; `names_of(db, emails)` is
    accounting_ask._names (the People list names the questions use)."""
    rows = [r for r in db.query(models.AccountingAmaLineReview).all() if reach is None or (r.entity_code or "") in reach]
    names = names_of(db, [e for r in rows for e in review_names(r)])
    who_push = pushers(db)
    return [review_out(r, names, who_push) for r in rows]


# Who Should Answer, as every AMA row carries it ('' = nobody yet).
ANSWER_KEYS = ("answerBy", "answerByName", "answerSetBy", "answerSetByName", "answerSetAt")


def apply_reviews(rows: list[dict], reviews: list[dict]) -> None:
    """Each AMA row gets its Notes and reclass (`note`, `reclass`). A pushed
    reclass resolves a bare line; the reclass entry's own AMA line is Resolved
    too (`reclassOf` names the line it moved)."""
    by_ref = {rv["lineRef"]: rv for rv in reviews}
    pushed = {rv["reclassRef"]: rv for rv in reviews if rv["status"] == PUSHED and rv["reclassRef"]}
    for r in rows:
        rv = by_ref.get(row_ref(r))
        r["note"] = rv["note"] if rv else ""
        for k in ANSWER_KEYS:
            r[k] = rv[k] if rv else ""
        r["reclass"] = rv if rv and rv["status"] else None
        # A memo change alone leaves the line on the AMA account: still open.
        if rv and rv["status"] == PUSHED and rv.get("toAccount") and r.get("kind") == "line":
            r["status"] = "Resolved"
            r["movedToAccount"] = rv["toAccount"]
            r["resolvedBy"], r["resolvedAt"] = rv["approvedBy"], rv["approvedAt"]
        ref = reclass_ref_of(r)
        if ref and ref in pushed and r.get("kind") == "line":
            r["status"] = "Resolved"
            r["reclassOf"] = pushed[ref]["entryNo"] or pushed[ref]["lineRef"]
