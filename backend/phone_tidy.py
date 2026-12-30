"""Every phone number already stored, written the one way, once (Neil,
12/29/2026: "Tidy them all at once - the country is USA or India only").

New numbers are saved in the standard form (phone_format.py). This pass
rewrites the ones typed before that - "5551234567", "+19494003330",
"+91 9876543210" - into "+1 (555) 123-4567" / "+91 98765 43210", once, behind
a nexus_settings mark. A number with no country code is a US one unless its
record says India: for a person their own country, else their company's.

What it rewrites: people (mobile, work phone, signature phone, other numbers,
emergency contact - removed and offboarded people too), hiring candidates,
companies, investors, leases, competitors and a loan's officer.

What it never touches: anything mirrored from outside (Cubby tenants, Intacct
vendors, Microsoft 365's own copy), a Google Business listing's phone (it must
match Google), anything in Passwords, a signing request's party, a personal
financial statement, and the deep JSON other code compares (asset payloads, a
hiring packet's intake). Those are shown in the standard form, never rewritten.

What it leaves as typed, for a person:
  - a number phone_format does not understand (an extension, two numbers);
  - a number whose country is in doubt (found on real data, Neil 12/22/2026,
    phone_cleanup.py): ten digits on an India record written the US way
    ("951-633-4334"), ten digits on a US record that are somebody's Indian
    number elsewhere, and a number with no code whose owner's own time zone
    says the other country. Their texts keep going where they go today.

A verified mobile never changes where its sign-in codes go: ten bare digits
that were verified by a text take the code the texts already use, whatever
the record's country says. Nobody is un-verified (`phone_verified_at` is not
touched) and nobody's `updated_at` moves - nobody edited the record. One
AuditLog row says how many; the field-level audit keeps each before and after.

`preview(db)` counts what the pass would do and writes nothing.
"""
import asyncio
import json
import re
from datetime import datetime, timezone

import sentdm
from phone_format import address_country, is_india, parts, standard

MARK = "phones.standard_form_2026_12_29"
# Rows a commit. Small, so the rows a batch locks are held for about a second
# against a database 27 ms a statement away, and far under the 200 a flush
# may hold before the field-level audit sums it up in one row - each number's
# before and after is kept.
BATCH = 25
EXAMPLES = 5

# "951-633-4334", "(951) 633-4334": the way a US number is written.
_US_SHAPE = re.compile(r"\(?\d{3}\)?[\s.\-]*\d{3}[\s.\-]+\d{4}")
_INDIA_ZONES = ("asia/kolkata", "asia/calcutta")


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _shape(text: str) -> str:
    """A value with every digit a 9 and every letter an a: its shape, with no
    real number or name in it."""
    return re.sub(r"[A-Za-z]", "a", re.sub(r"\d", "9", str(text)))[:40]


class _Walk:
    """One pass over the stored numbers. `write` False only counts."""

    def __init__(self, companies: dict, indian: frozenset = frozenset(), write: bool = False):
        self.companies = companies      # {company id: its country}
        self.indian = indian            # ten digits known to be an Indian number
        self.write = write
        self.collect = None             # a set, while the Indian numbers are gathered
        self.fields: dict = {}
        self.notes = {"texts_move": 0, "verified_kept": 0}

    def _doubt(self, text: str, country: str, zone: str) -> bool:
        """Is this a number with no code of its own whose country the record
        argues about?"""
        t = text.strip()
        if t.startswith("+"):
            return False
        found = parts(t, country)
        digits = re.sub(r"\D", "", t)
        if found is None or len(digits) == 11:      # eleven carry their own 1
            return False
        india = is_india(country)
        zone = str(zone or "").strip().lower()
        if zone and india != (zone in _INDIA_ZONES):
            return True                             # their own time zone says the other country
        if india:
            return len(digits) == 10 and bool(_US_SHAPE.fullmatch(t))
        return found[1] in self.indian

    def see(self, field: str, value, country: str = "", *, zone: str = "", mobile: bool = False, verified: bool = False):
        """Count one stored number. Returns what to write in its place, or
        None to leave it."""
        text = "" if value is None else str(value)
        if not text.strip():
            return None
        bare = not text.strip().startswith("+")
        if self.collect is not None:
            found = parts(text, country)
            if found and found[0] == "91" and not (bare and _US_SHAPE.fullmatch(text.strip())):
                self.collect.add(found[1])
            return None
        tally = self.fields.setdefault(field, {"change": 0, "standard": 0, "left": 0, "doubt": 0, "examples": []})
        new, doubt = standard(text, country), False
        if verified and bare and parts(text, country) is not None:
            # Verified by a text: the code the texts use is the proven one.
            sent = sentdm.normalize_phone(text)
            kept = standard(sent) if sent else text
            if not sent or sentdm.normalize_phone(kept) != sent:
                kept = text
            if kept != new:
                self.notes["verified_kept"] += 1
            new = kept
        elif self._doubt(text, country, zone):
            new, doubt = text, True
        if new != text:
            tally["change"] += 1
            if mobile and sentdm.normalize_phone(text) != sentdm.normalize_phone(new):
                self.notes["texts_move"] += 1
            return new
        if not doubt and standard(text, country) == text and parts(text, country) is not None:
            tally["standard"] += 1
            return None
        tally["left"] += 1
        tally["doubt"] += doubt
        shape = _shape(text)
        if shape not in tally["examples"] and len(tally["examples"]) < EXAMPLES:
            tally["examples"].append(shape)
        return None

    def count(self, key: str) -> int:
        return sum(t[key] for t in self.fields.values())


# ── one function a store: what its numbers are and whose country reads them ──

def _person(w: _Walk, emp) -> None:
    from holiday_policies import person_country
    country = person_country(emp, w.companies.get(emp.company or "", ""))
    zone = emp.time_zone or ""
    new = w.see("nexus_employees.phone", emp.phone, country, zone=zone, mobile=True,
                verified=bool((emp.phone_verified_at or "").strip()))
    if new is not None and w.write:
        emp.phone = new
    for col in ("office_phone", "signature_phone"):
        new = w.see(f"nexus_employees.{col}", getattr(emp, col), country, zone=zone)
        if new is not None and w.write:
            setattr(emp, col, new)
    others = emp.other_phones
    if isinstance(others, list) and others:
        out, moved = [], False
        for row in others:
            new = w.see("nexus_employees.other_phones", row.get("number"), country, zone=zone) if isinstance(row, dict) else None
            out.append({**row, "number": new} if new is not None else row)
            moved = moved or new is not None
        if moved and w.write:
            emp.other_phones = out      # a new list, so the JSON column is seen to change
    personal = emp.personal
    emergency = personal.get("emergency") if isinstance(personal, dict) else None
    if isinstance(emergency, dict):
        new = w.see("nexus_employees.personal.emergency.phone", emergency.get("phone"), country, zone=zone)
        if new is not None and w.write:
            emp.personal = {**personal, "emergency": {**emergency, "phone": new}}


def _column(field: str, country):
    """A store that is one plain column; `country(row)` is what its record says."""
    attr = field.split(".")[1]

    def fix(w: _Walk, row) -> None:
        new = w.see(field, getattr(row, attr), country(w, row))
        if new is not None and w.write:
            setattr(row, attr, new)
    return fix


def _loan_officer(w: _Walk, setting) -> None:
    officer = setting.loan_officer
    if isinstance(officer, dict):
        new = w.see("accounting_loan_settings.loan_officer.phone", officer.get("phone"))
        if new is not None and w.write:
            setting.loan_officer = {**officer, "phone": new}


def _stores():
    """(model, its key column, the rows that can hold a number, the fix)."""
    import models as m
    return (
        (m.NexusEmployee, "id", None, _person),
        (m.HrCandidate, "id", m.HrCandidate.phone != "",
         _column("hr_candidates.phone", lambda w, c: w.companies.get(c.company or "", ""))),
        (m.HrEntity, "id", m.HrEntity.main_phone != "",
         _column("hr_entities.main_phone", lambda w, e: e.country or "")),
        (m.IrInvestor, "id", m.IrInvestor.phone != "",
         _column("ir_investors.phone", lambda w, v: address_country(v.address))),
        (m.Lease, "id", m.Lease.phone != "",
         _column("leases.phone", lambda w, lease: address_country(lease.mailing_address))),
        (m.OpsCompetitor, "id", m.OpsCompetitor.phone != "",
         _column("ops_competitors.phone", lambda w, c: address_country(c.address))),
        (m.AccountingLoanSetting, "loan_id", m.AccountingLoanSetting.loan_officer.isnot(None), _loan_officer),
    )


def _rows(db, model, where):
    q = db.query(model).execution_options(include_deleted=True)   # removed people too
    return (q.filter(where) if where is not None else q).all()


def _survey(db):
    """Read every store once and count. Returns (the counting walk, [(model,
    key, fix, [ids of the rows it would change])])."""
    from models import HrEntity
    companies = {i: (c or "").strip().upper() for i, c in db.query(HrEntity.id, HrEntity.country).all()}
    loaded = [(model, key, fix, _rows(db, model, where)) for model, key, where, fix in _stores()]
    # First the numbers known to be Indian ones, whoever's record they are on.
    gather = _Walk(companies)
    gather.collect = set()
    for _, _, fix, rows in loaded:
        for row in rows:
            fix(gather, row)
    walk = _Walk(companies, frozenset(gather.collect))
    plan = []
    for model, key, fix, rows in loaded:
        ids = []
        for row in rows:
            before = walk.count("change")
            fix(walk, row)
            if walk.count("change") > before:
                ids.append(getattr(row, key))
        plan.append((model, key, fix, ids))
    return walk, plan


def preview(db) -> dict:
    """What the pass would do, without writing: for each table and field how
    many numbers would change, are already standard and would be left as
    typed - with up to five example shapes of the ones left, every digit a 9
    and every letter an a, so no real number is printed."""
    from models import NexusSetting
    walk, _ = _survey(db)
    db.rollback()   # nothing was changed; the read transaction ends here
    change, held, left, doubt = (walk.count(k) for k in ("change", "standard", "left", "doubt"))
    moves = walk.notes["texts_move"]
    return {
        "already_run": db.get(NexusSetting, MARK) is not None,
        # The whole pass in one line, for the person who decides.
        "in_one_line": (f"{change + held + left} phone numbers: {change} would change, {held} already standard, "
                        f"{left} left as typed (of which {doubt} with the country in doubt); "
                        f"{moves} mobile{'' if moves == 1 else 's'} whose texts move"),
        "total": change + held + left,
        "would_change": change,
        "already_standard": held,
        "left_as_typed": left,
        "country_in_doubt": doubt,
        "fields": {f: {"would_change": t["change"], "already_standard": t["standard"],
                       "left_as_typed": t["left"], "country_in_doubt": t["doubt"],
                       "examples_left_as_typed": list(t["examples"])}
                   for f, t in sorted(walk.fields.items())},
        # Mobiles whose texts go to another country code after the pass (an
        # India record's ten bare digits were texted as +1), and verified
        # mobiles kept on the code their texts already use.
        "mobiles_whose_texts_move": moves,
        "verified_mobiles_kept_on_their_code": walk.notes["verified_kept"],
    }


def apply_once(db) -> dict | None:
    """Rewrite every stored number into the standard form, once. Returns what
    it did - `changed`, `left`, `fields`, `summary` - or None when the mark is
    already there (nothing touched). Commits a batch at a time and writes the
    mark last, so a pass that dies halfway runs again and changes only what is
    not standard yet."""
    from models import AuditLog, NexusSetting
    if db.get(NexusSetting, MARK):
        return None
    counted, plan = _survey(db)
    db.rollback()   # the reads are done; each batch below is its own short transaction
    done = _Walk(counted.companies, counted.indian, write=True)
    for model, key, fix, ids in plan:
        column = getattr(model, key)
        for i in range(0, len(ids), BATCH):
            # Read again under a row lock: a save that landed since the survey is kept.
            rows = (db.query(model).filter(column.in_(ids[i:i + BATCH])).with_for_update()
                    .populate_existing().execution_options(include_deleted=True).all())
            for row in rows:
                fix(done, row)
            db.commit()
    changed, left = done.count("change"), counted.count("left")
    summary = (f"Standardized {changed} phone number{'' if changed == 1 else 's'}; "
               f"{left} left as typed")
    fields = {f: {"changed": done.fields.get(f, {}).get("change", 0), "left": t["left"]}
              for f, t in sorted(counted.fields.items())}
    if db.get(NexusSetting, MARK) is None:   # another worker may have finished first
        now = _now()
        if changed:   # one row for the whole pass, never one a person; none when nothing moved
            db.add(AuditLog(timestamp=now, user_email="phone-tidy", user_role="system", action=summary,
                            resource_type="phone_numbers", resource_id="", module="people", kind="update",
                            details=json.dumps({"changed": changed, "left": left, "fields": fields})[:4000]))
        db.add(NexusSetting(key=MARK, value=now, updated_by="startup", updated_at=now))
        db.commit()
    return {"changed": changed, "left": left, "fields": fields, "summary": summary}


def run() -> dict | None:
    """The pass with its own session. Synchronous - run it off the event loop.
    On a laptop pointed at a shared database it does nothing: only the
    deployed server (or a local SQLite file) tidies the numbers it holds."""
    import audit_capture
    import leader
    from database import DATABASE_URL, SessionLocal
    from workflows.emit import quiet
    if not (DATABASE_URL.startswith("sqlite") or leader.is_deployed_worker()):
        return None
    db = SessionLocal()
    try:
        # Named for the audit; no workflow fires for a number's new dress.
        with audit_capture.system_job("phone_tidy"), quiet():
            return apply_once(db)
    except Exception:
        db.rollback()
        raise
    finally:
        db.close()


async def tidy_once() -> None:
    """Started with the background jobs (main.py): once, in a thread."""
    try:
        res = await asyncio.to_thread(run)
        if res:
            print(f"[startup] phone numbers: {res['summary']} (one-time pass)")
    except Exception as e:   # noqa: BLE001 - the next start tries again
        print(f"[startup] phone tidy skipped: {type(e).__name__}: {str(e)[:200]}")


if __name__ == "__main__":
    # python phone_tidy.py - the preview for DATABASE_URL, as JSON. Reads only.
    from database import SessionLocal
    _db = SessionLocal()
    try:
        print(json.dumps(preview(_db), indent=2))
    finally:
        _db.close()
