"""An approved vendor, customer, item, class or department change, written to
Intacct (Neil, 12/29/2026: "edit vendors directly in nexus and push it back to
intacct"). routers/accounting_partners.py decides WHO may; this sends it.

A change row with status `pushing` IS the queue. One worker takes one row:

  1. Intacct is read. A field somebody changed there since the request stops
     the push; so does an open balance on a record being made inactive, and a
     contact card that also stands behind another record.
  2. Only the fields that differ are sent, ONCE. `push_step` says `sending`
     before Intacct is called.
  3. Intacct is read again. The change is there = In Intacct.

A row found in `sending` by another worker (the server stopped) is never sent
again: Intacct is read, and what it holds decides. What did not go through goes
back to Pending Approval with the reason; a person's own edit they were waiting
on ends as `failed`, because they still have it on screen.

Nothing is sent while accounting_assumptions.PARTNER_PUSH is off."""
from __future__ import annotations

import asyncio
import logging
import uuid
from datetime import datetime, timedelta, timezone

from sqlalchemy.orm.attributes import flag_modified

import accounting_assumptions as assumptions
import acct_store
import intacct_client as ic
import models
import secret_box
from database import SessionLocal

log = logging.getLogger("partner_push")
C = models.AccountingPartnerChange
STALE_MINUTES = 5       # a row takes four to seven Intacct calls: past this its worker is gone
AT_ONCE = 1             # one record at a time: Intacct limits how many calls it takes together
FAILED_BELL = "acct_partner_push"
RESTARTED = "Nexus restarted while this was being sent, and Intacct does not show the change. Nothing was sent again."
NO_ANSWER = "Intacct did not answer, and it does not show the change yet. Wait a minute, then check again."
LABEL = {"displayName": "Print As", "name": "Name", "email": "Email", "phone": "Phone", "address.line1": "Address Line 1",
         "address.line2": "Address Line 2", "address.city": "City", "address.state": "State", "address.zip": "ZIP",
         "address.country": "Country", "terms": "Terms", "status": "Status", "taxId": "Tax ID"}

_running: set = set()


class Held(Exception):
    """Not sent, and why."""


def on() -> bool:
    return bool(assumptions.PARTNER_PUSH) and ic.configured()


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _db(work):
    """Run `work(db)` in a thread, in one transaction of its own."""
    def call():
        db = SessionLocal()
        try:
            out = work(db)
            db.commit()
            return out
        finally:
            db.close()
    return asyncio.to_thread(call)


# ── What Intacct holds against what was asked ────────────────────────────────

def _live(live: dict, field: str) -> str:
    v = str(live.get(field) or "").strip()
    return v or (str(live.get("name") or "").strip() if field == "displayName" else "")     # as the list shows it


def holds(field: str, fx: dict, now: str) -> bool:
    """Does Intacct hold the value asked for? Spacing, case and a phone's
    punctuation are forgiven - unless they are all the change is."""
    from routers.accounting_partners import _norm
    to, now = str(fx.get("to") or "").strip(), str(now or "").strip()
    if to == now:
        return True
    return _norm(field, fx.get("from")) != _norm(field, to) == _norm(field, now)


def _moved(changes: dict, live: dict) -> dict:
    """{field: what Intacct has} for the fields somebody changed there since."""
    from routers.accounting_partners import _norm
    return {f: _live(live, f) for f, fx in changes.items()
            if not holds(f, fx, _live(live, f)) and _norm(f, _live(live, f)) != _norm(f, fx.get("from"))}


def _shown(field: str, value: str) -> str:
    return f"ends in {value[-4:]}" if field == "taxId" and value else value or "blank"


def _owes(live: dict) -> float:
    try:
        return float(str(live.get("totalDue") or 0).replace(",", ""))
    except ValueError:
        raise Held("Intacct did not say what this record still owes, so it was not made inactive.")


async def _shared_with(kind: str, pid: str, contact: str) -> list[str]:
    """The other vendors and customers on this contact card, as Intacct has them."""
    try:
        users = await asyncio.to_thread(ic.contact_users, contact)
    except ic.IntacctError as e:
        raise Held(f"Intacct could not say whether another record uses the same contact card, so nothing was sent. {e}")
    if (kind, pid) not in [(k, i) for k, i, _ in users]:
        raise Held("Intacct did not list this record under its own contact card, so nothing was sent.")
    return [f"{i} {n}".strip() for k, i, n in users if (k, i) != (kind, pid)]


# ── One row ──────────────────────────────────────────────────────────────────

def _take(db, change_id: str = "", worker_at: str = ""):
    """The row, if it is ours to work now: queued, or left by a worker that is gone."""
    gone = (datetime.now(timezone.utc) - timedelta(minutes=STALE_MINUTES)).isoformat()
    q = db.query(C).filter(C.status == "pushing", (C.push_step == "") | (C.push_at < gone))
    q = q.filter(C.id == change_id) if change_id else q.order_by(C.decided_at, C.id)
    row = q.with_for_update(skip_locked=True).first()
    if row is None:
        return None
    left = row.push_step == "sending"
    row.push_at, row.push_step = worker_at or _now(), row.push_step if left else "working"
    db.flush()
    db.refresh(row)
    db.expunge(row)
    return row, left


def _note_sending(db, row, before: dict, sent: dict) -> None:
    r = db.query(C).filter(C.id == row.id, C.push_at == row.push_at, C.status == "pushing").with_for_update().first()
    if r is None:
        raise Held("Another server took this change.")
    r.push_step, r.push_log = "sending", {"before": before, "sent": sent}


def _wanted(row) -> dict:
    """{field: value to send} - the tax ID from where it is kept encrypted."""
    out = {f: str(fx.get("to") or "").strip() for f, fx in (row.changes or {}).items()}
    if "taxId" in out and row.secret:
        out["taxId"] = secret_box.decrypt(row.secret)
    return out


def _kept(live: dict) -> dict:
    """What the log keeps of a record: never a whole tax ID."""
    return {k: (f"*****{v[-4:]}" if k == "taxId" and v else v) for k, v in live.items() if v not in (None, "")}


async def _edit(row, left: bool) -> tuple[str, str, dict]:
    changes, before = row.changes or {}, (row.push_log or {}).get("before") or {}
    live = await asyncio.to_thread(ic.read_master, row.kind, row.partner_id)
    if live is None:
        raise Held(f"Intacct has no {row.kind} {row.partner_id}.")
    waiting = {f: fx for f, fx in changes.items() if not holds(f, fx, _live(live, f))}
    if not waiting:
        return "in_intacct", "", live
    if left:                                    # sent by a server that stopped: read, never sent again
        return "back", RESTARTED, live
    moved = _moved(changes, live)
    if moved:
        said = "; ".join(f"{LABEL.get(f, f)} is now {_shown(f, v)}" for f, v in moved.items())
        return "back", f"Changed in Intacct since this was asked for: {said}. Nothing was sent. Look at it again.", live
    if str(waiting.get("status", {}).get("to") or "").lower().startswith("inactive") and _owes(live):
        raise Held(f"It has an open balance of ${abs(_owes(live)):,.2f} in Intacct, so it was not made inactive.")
    if any(f in ic.CONTACT_FIELDS for f in waiting):
        if not live.get("contactName"):
            raise Held("It has no contact card in Intacct yet. Add one there first.")
        others = await _shared_with(row.kind, row.partner_id, live["contactName"])
        if others:
            raise Held(f"Its contact card in Intacct is shared with {', '.join(others[:3])}{' and others' if len(others) > 3 else ''}, "
                       "so changing it here would change them too. Give it its own contact in Intacct first.")
    before = _kept(live)
    wanted = _wanted(row)
    to = {f: wanted[f].lower() if f == "status" else wanted[f] for f in waiting}
    await _db(lambda db: _note_sending(db, row, before, _kept(to)))
    error, unsure = "", False
    try:
        await asyncio.to_thread(ic.update_master, row.kind, live, to)
    except ic.IntacctUnsure as e:
        error, unsure = str(e), True
    except ic.IntacctError as e:                # Intacct said no; a first part may still have been taken
        error = str(e)
    try:
        after = await asyncio.to_thread(ic.read_master, row.kind, row.partner_id)
    except ic.IntacctError as e:
        return "check", f"{'Intacct did not answer' if unsure else 'Intacct refused part of it' if error else 'Intacct took the change'}, and reading it back failed: {e}", {}
    off = [f for f, fx in changes.items() if not holds(f, fx, _live(after or {}, f))]
    if not off:
        return "in_intacct", "", after
    if unsure:
        return "check", NO_ANSWER, after or {}
    if error:
        return "back", error, after or {}
    return "check", f"Intacct took the change, but reads differently: {', '.join(LABEL.get(f, f) for f in off)}. Check it in Intacct.", after or {}


async def _create(row, left: bool) -> tuple[str, str, dict]:
    name = str((row.changes.get("name") or {}).get("to") or "").strip()
    log_, rec = row.push_log or {}, ""
    if not left:
        seen = [r["recordNo"] for r in await asyncio.to_thread(ic.find_master, row.kind, name)]
        await _db(lambda db: _note_sending(db, row, {"seen": seen}, _kept(_wanted(row))))
        try:
            rec = await asyncio.to_thread(ic.create_master, row.kind, _wanted(row))
        except ic.IntacctUnsure:
            pass
        except ic.IntacctError as e:
            return "back", str(e), {}
    else:
        seen = (log_.get("before") or {}).get("seen") or []
    try:
        if rec:
            made = await asyncio.to_thread(ic.read_master, row.kind, "", rec)
        else:
            new = [r for r in await asyncio.to_thread(ic.find_master, row.kind, name) if r["recordNo"] not in seen]
            made = new[0] if len(new) == 1 else None
    except ic.IntacctError as e:
        return "check", f"{'Intacct made it' if rec else 'Intacct did not answer'}, and reading it back failed: {e}", {}
    if made:
        return "in_intacct", "", made
    return ("back", RESTARTED, {}) if left else ("check", NO_ANSWER, {})


def _finish(db, change_id: str, taken_at: str, outcome: str, error: str, live: dict, waited: bool = False) -> None:
    """`waited` = the person is on the screen waiting for this one: a refusal is told to them there."""
    from routers import accounting_partners as P
    row = db.query(C).filter(C.id == change_id).with_for_update().first()
    if row is None or row.status not in ("pushing", "check") or (taken_at and row.push_at != taken_at):
        return
    row.push_step, row.push_at, row.push_error = "", _now(), error[:500]
    if live:
        row.push_log = {**(row.push_log or {}), "after": _kept(live)}
    if outcome == "in_intacct":
        row.status, row.intacct_seen_at, row.secret = "in_intacct", _now(), ""
        row.partner_id = row.partner_id or live.get("id") or ""
        row.intacct_check = {f: {"state": "match", "intacct": _kept({f: _live(live, f)}).get(f, "")} for f in row.changes or {}}
        P.tell_requester(db, [row], "in_intacct")
    elif outcome == "check":
        row.status = "check"
    else:
        row.status = "failed" if waited else "pending"
        if row.status == "failed":
            row.secret = ""
        elif live:                              # the next look compares with what Intacct has now
            for f, now in _moved(row.changes or {}, live).items():
                row.changes[f] = {**row.changes[f], "from": _kept({f: now}).get(f, "")}
            flag_modified(row, "changes")
    db.flush()
    if not waited:
        _bell(db, row.push_by)


def _bell(db, to: str) -> None:
    """ONE bell a person for what they approved that did not go through, rewritten in place."""
    from auth import company_of
    N = models.NexusNotification
    ref = f"partner-push:{to}"
    bad = db.query(C).filter(C.push_by == to, C.push_error != "", C.status.in_(("pending", "check"))).order_by(C.push_at.desc()).all()
    n = db.query(N).filter(N.type == FAILED_BELL, N.ref_id == ref, N.actioned.is_(False)).first()
    if not bad:
        if n:
            import bell_settle
            bell_settle.settle(db, ref_id=ref, types=(FAILED_BELL,))
        return
    first = bad[0]
    title = f"Intacct Push: {len(bad)} {'Record' if len(bad) == 1 else 'Records'} Did Not Go Through"
    body = f"{first.partner_name or first.partner_id}: {first.push_error} See Accounting > Vendors > Requests."[:500]
    if n:
        n.title, n.body, n.read_by, n.created_at = title, body, "", _now()
    else:
        db.add(N(id=str(uuid.uuid4()), type=FAILED_BELL, recipient=to, ref_id=ref, item_name="", title=title, body=body, requested_by=to,
                 action="", actioned=False, read_by="", company=company_of(to, db), created_at=_now()))


async def process(change_id: str = "") -> str:
    """Work one row to its end: how it ended, '' = there was none to take."""
    got = await _db(lambda db: _take(db, change_id))
    if got is None:
        return ""
    row, left = got
    try:
        if not on():
            raise Held("The Intacct push is switched off. Nothing was sent.")
        outcome, error, live = await (_create if row.op == "create" else _edit)(row, left)
    except Held as e:
        outcome, error, live = "back", str(e), {}
    except ic.IntacctError as e:                # reading, before anything was sent - or, after a stop, still unknown
        outcome, error, live = "check" if left else "back", str(e), {}
    except Exception as e:  # noqa: BLE001 - a row is never left pushing
        log.exception("partner push %s", row.id)
        sent = left or await _db(lambda db: (db.get(C, row.id) or C()).push_step == "sending")
        outcome, error, live = ("check", "Something went wrong in Nexus after it was sent. Check it.", {}) if sent else ("back", f"Something went wrong in Nexus ({type(e).__name__}). Nothing was sent.", {})
    await _db(lambda db: _finish(db, row.id, row.push_at, outcome, error, live, bool(change_id)))
    if change_id and outcome == "in_intacct":
        await asyncio.to_thread(_caught_up)
    return outcome


def _caught_up() -> None:
    """The lists read again, and the accounting app reads Intacct now instead of at the half hour."""
    from routers import accounting_partners as P
    P._CACHE.clear()
    P._LISTS.clear()
    acct_store.forget("partners", "dimensions")
    acct_store.want_sync()


async def look_again(change_id: str) -> None:
    """Check In Intacct: read it, never send it."""
    def load(db):
        r = db.get(C, change_id)
        if r is not None:
            db.expunge(r)
        return r
    row = await _db(load)
    if row is None or row.status != "check":
        return
    outcome, error, live = await (_create if row.op == "create" else _edit)(row, True)
    if outcome == "back":
        error = "Intacct does not show the change. It was not sent again: approve it again to send it."
    await _db(lambda db: _finish(db, change_id, "", outcome, error, live))
    if outcome == "in_intacct":
        await asyncio.to_thread(_caught_up)


# ── The queue ────────────────────────────────────────────────────────────────

async def run_queue() -> None:
    done = False
    try:
        while outcome := await process():
            done = done or outcome == "in_intacct"
    except Exception:  # noqa: BLE001 - the loop takes it up again
        log.exception("partner push queue")
    if done:                                    # once for the lot: the vendor list is 1.5 MB to read again
        await asyncio.to_thread(_caught_up)


def kick() -> None:
    """Start on what was just approved, behind the person who approved it."""
    if len(_running) >= AT_ONCE:
        return                                  # the one running takes every row there is
    task = asyncio.create_task(run_queue())
    _running.add(task)
    task.add_done_callback(_running.discard)


async def partner_push_loop() -> None:
    while True:
        await asyncio.sleep(30)
        kick()
