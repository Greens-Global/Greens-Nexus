"""Journal entry templates (Neil, 12/30/2026: Accounting > Tools > Journal
Entries): an entry kept to start from again, with or without its amounts, and
- when it repeats - the draft it leaves for its owner on the day.

NOTHING POSTS BY ITSELF. A repeating template makes a DRAFT under Not Posted
Yet and rings its owner; a person reviews and posts it like any other
(routers/accounting_entry_edit.py). The day follows the entry it was saved
from: the same day of the month, and the last day stays the last day. A month
written out in the words moves with it ("Accrued Electricity - December 2026"
is "... January 2027" the month after).

The loop looks every quarter of an hour, on one server, in a thread. A day is
one draft: its id is worked out from the template and the day, so two servers
or a restart half way never make it twice.
"""
from __future__ import annotations

import asyncio
import calendar
import json
import logging
import re
import uuid
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import job_switch

log = logging.getLogger("nexus.accounting")

STEPS = {"": 0, "month": 1, "quarter": 3, "year": 12}
JOB = "entry_templates"
EVERY_SECONDS = 900
CATCH_UP = 12               # days made in one look at most, after a long stop
READY = "Is Ready To Post"
_MONTHS = [m for m in calendar.month_name if m]


# ── Days and words (pure) ────────────────────────────────────────────────────
def due_day(anchor: str, repeats: str, n: int) -> str:
    """The n-th day after `anchor`: the same day of the month, the last day staying the last."""
    a = date.fromisoformat(anchor)
    m = a.year * 12 + a.month - 1 + STEPS[repeats] * n
    y, mo = divmod(m, 12)
    last = calendar.monthrange(y, mo + 1)[1]
    was_last = a.day == calendar.monthrange(a.year, a.month)[1]
    return date(y, mo + 1, last if was_last else min(a.day, last)).isoformat()


def next_due(anchor: str, repeats: str, after: str) -> str:
    """The first day of the run later than `after` ('' = it does not repeat)."""
    if not STEPS.get(repeats):
        return ""
    n = 1
    while due_day(anchor, repeats, n) <= after:
        n += 1
    return due_day(anchor, repeats, n)


def move_words(text: str, anchor: str, day: str) -> str:
    """The anchor's month and year in the words, moved to the day's. Only what
    names the anchor's own period moves: any other date is left as written."""
    a, d = date.fromisoformat(anchor), date.fromisoformat(day)
    full, short = _MONTHS[a.month - 1], _MONTHS[a.month - 1][:3]

    def month(m):
        w = m.group(1)
        new = _MONTHS[d.month - 1] if len(w.rstrip(".")) > 3 or w.lower() == "may" and full != short else _MONTHS[d.month - 1][:3]
        new = new.upper() if w.isupper() else new.lower() if w.islower() else new
        return f"{new}{'.' if w.endswith('.') else ''}{m.group(2)}{d.year}"
    out, n = re.subn(rf"\b({full}|{short}\.?)(,? +){a.year}\b", month, text, flags=re.I)
    if n:
        return out
    out, n = re.subn(rf"\b0?{a.month}/{a.year}\b", f"{d.month:02d}/{d.year}", text)
    if n:
        return out
    out, n = re.subn(rf"\b{a.month:02d}/{a.day:02d}/{a.year}\b", d.strftime("%m/%d/%Y"), text)
    if n:
        return out
    # A year by itself ("2026 Depreciation"), never one that belongs to another month or date.
    other = "|".join([*_MONTHS, *(m[:3] for m in _MONTHS)])
    return re.sub(rf"(?<![/\d-])((?:\b(?:{other})\.?,? +)?)\b{a.year}\b(?![/-]\d)", lambda m: m.group(0) if m.group(1) else str(d.year), text, flags=re.I)


def reverse_day(anchor: str, reverse: str, day: str) -> str:
    """The reversal date that goes with `day`: the first of the next month stays that, any other keeps its distance."""
    if not reverse:
        return ""
    d = date.fromisoformat(day)
    first = (date(d.year, d.month, 1) + timedelta(days=32)).replace(day=1)
    a, r = date.fromisoformat(anchor), date.fromisoformat(reverse)
    if r.day == 1 and (r.year * 12 + r.month) - (a.year * 12 + a.month) == 1:
        return first.isoformat()
    return (d + (r - a)).isoformat()


def make_draft(t, day: str) -> dict:
    """The entry the template makes for `day`."""
    h, a = dict(t.header or {}), t.anchor
    keep = bool(t.amounts)
    lines = [{**ln, "id": f"t{i}", "record": "", "removed": False, "ok": False, "cents": ln["cents"] if keep else 0, "memo": move_words(ln.get("memo") or "", a, day)}
             for i, ln in enumerate(t.lines or [], start=1)]
    return {"header": {"date": day, "reference": "", "description": move_words(h.get("description") or "", a, day), "journal": h.get("journal") or "",
                       "source": h.get("source") or "", "reverse": reverse_day(a, h.get("reverse") or "", day), "attach": True}, "lines": lines}


def shown(t, names: dict) -> dict:
    return {"id": t.id, "name": t.name, "journal": (t.header or {}).get("journal") or "", "lines": len(t.lines or []), "repeats": t.repeats or "", "next": t.next_on or "",
            "amounts": bool(t.amounts), "lastUsed": t.last_used or "", "by": t.owner, "byName": names.get(t.owner) or t.owner}


# ── The day comes ────────────────────────────────────────────────────────────
def today() -> str:
    return datetime.now(ZoneInfo("America/Los_Angeles")).date().isoformat()


def new_row(owner: str, journal: str, day: str, draft: dict, origin: dict, did: str = ""):
    """A new entry's draft row, not held by anyone (not added to a session)."""
    import entry_edit
    import models
    did = did or str(uuid.uuid4())
    base = entry_edit.new_batch(journal, day)
    draft = entry_edit.clean(base, draft)
    now = datetime.now(timezone.utc).isoformat()
    return models.AccountingEntryDraft(
        id=did, open_key=f"new:{did}", entry_key=f"new:{did}", kind="new", entry_id=did, entry_no="", ref="E-" + did[:8], state="editing", rev=1, base=base,
        base_print=entry_edit.fingerprint(base), draft=draft, reason="", files=[], restores="", review_key="", plan={}, problem="", origin=origin,
        entities=",".join(sorted({ln["location"] for ln in draft["lines"] if ln["location"]})), created_by=owner, created_at=now, updated_at=now)


def _ring(db, d, name: str) -> None:
    import models
    from auth import company_of
    from bell_checks.accounting import ENTRY_POST
    from routers.accounting_ask import NOTIFY_TYPE
    import entry_edit
    db.add(models.NexusNotification(
        id=str(uuid.uuid4()), type=NOTIFY_TYPE, recipient=d.created_by, ref_id=d.id, item_name="", title=f"{ENTRY_POST} {name} {READY}",
        body=f"The draft for {entry_edit.us_day(d.draft['header']['date'])} is waiting for you. Check it and post it: nothing posts by itself.", requested_by=d.created_by,
        action=json.dumps({"view": "accounting", "sub": f"write-entries:draft:{d.id}", "label": "Open the Entry"}),
        actioned=False, read_by="", company=company_of(d.created_by, db), created_at=datetime.now(timezone.utc).isoformat()))


def make_due(day: str = "") -> int:
    """Every draft that is due, each in its own transaction. A template whose
    owner may not post any more waits, and says nothing."""
    import ama_review
    import database
    import models
    if job_switch.off(JOB):
        return 0
    day = day or today()
    T, D, made = models.AccountingEntryTemplate, models.AccountingEntryDraft, 0
    db = database.SessionLocal()
    try:
        ids = [i for (i,) in db.query(T.id).filter(T.deleted_at == "", T.next_on != "", T.next_on <= day).order_by(T.next_on).all()]
        may = set(ama_review.pushers(db)) if ids else set()
        for tid in ids:
            try:
                t = db.query(T).filter(T.id == tid).with_for_update().first()
                for _ in range(CATCH_UP):
                    if t is None or t.deleted_at or not t.next_on or t.next_on > day or t.owner not in may:
                        break
                    due = t.next_on
                    did = str(uuid.uuid5(uuid.UUID(t.id), due))
                    if db.get(D, did) is None:
                        d = new_row(t.owner, (t.header or {}).get("journal") or "", due, make_draft(t, due), {"kind": "template", "templateId": t.id, "name": t.name}, did)
                        db.add(d)
                        _ring(db, d, t.name)
                        t.last_used = due
                        made += 1
                    t.next_on = next_due(t.anchor, t.repeats, due)
                db.commit()
            except Exception:   # noqa: BLE001 - one template never stops the others
                db.rollback()
                log.exception("entry template %s", tid)
        return made
    finally:
        db.close()


async def entry_template_loop() -> None:
    from leader import is_deployed_worker
    if not is_deployed_worker():
        return
    await asyncio.sleep(120)
    while True:
        try:
            await asyncio.to_thread(make_due)
        except Exception as e:  # noqa: BLE001 - the next look tries again
            log.warning("entry templates: %s", e)
        await asyncio.sleep(EVERY_SECONDS)
