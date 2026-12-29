"""Pushes to Intacct that finish behind the person who pressed Push
(12/29/2026: "people shouldn't have to wait after clicking push").

The press writes ONE job (accounting_ama_push_jobs) in the same transaction
that marks its lines Pushing, and answers. The job is then worked here, entry
by entry, through the same reads, checks, update and read-back as before
(routers/accounting_ask_review) - this file adds no rule about what may go.

Never sent twice, a restart in the middle included:
  - one worker holds a job at a time (`worker`, with a heartbeat); a job whose
    worker has been silent for STALE_SECONDS is taken over;
  - a line is written down as being sent (`sending`) BEFORE Intacct is called,
    and only by the worker that still holds the job;
  - a line found in `sending` by the next worker is never sent again: Intacct
    is read. The change is there = pushed. It is not = back to the bookkeeper
    with the reason. It cannot be told = Check In Intacct.

A line is called Pushed only after Intacct was read back. What did not go
through goes back to waiting with its reason, and the person who pressed gets
one bell for the job."""
from __future__ import annotations

import asyncio
import json
import logging
import uuid
from datetime import datetime, timedelta, timezone

import accounting_assumptions as assumptions
import ama_review
import models
from database import SessionLocal

log = logging.getLogger("ama_push_queue")
J = models.AccountingAmaPushJob

QUEUED, RUNNING, DONE = "queued", "running", "done"
BEAT_SECONDS = 15.0
STALE_SECONDS = 90.0        # no heartbeat for this long: its worker is gone
MAX_TRIES = 3
SHOWN_FOR = timedelta(days=1)
OK = ("edited", "already_done", "dry_run")

RESTARTED = ("Nexus restarted while this was being sent, and Intacct does not show the change. "
             "Nothing was sent again. Push it again when you are ready.")
CANNOT_TELL = "Nexus restarted while this was being sent and could not read the entry back, so check it in Intacct before pushing again."
GAVE_UP = "Nexus could not finish this push. Nothing was sent for this line. Push it again."
SWITCHED = "The Intacct push was switched on or off after this was pressed. Nothing was sent. Push it again."

_running: set = set()


class Lost(Exception):
    """Another worker holds the job now."""


def _iso(back: float = 0) -> str:
    return (datetime.now(timezone.utc) - timedelta(seconds=back)).isoformat()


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


# ── The job ──────────────────────────────────────────────────────────────────

def add(db, me: str, rvs: list[dict], reach, live: bool, preview_id: str = "") -> models.AccountingAmaPushJob:
    """The job for lines just marked Pushing - in the caller's transaction."""
    j = J(id=str(uuid.uuid4()), by=me, created_at=_iso(), updated_at=_iso(), finished_at="", state=QUEUED, live=live, preview_id=preview_id,
          reach=None if reach is None else sorted(reach), review_ids=[rv["id"] for rv in rvs],
          was={rv["id"]: rv.get("status") or ama_review.AWAITING for rv in rvs}, done_ids=[], sending=[], results=[], worker="", tries=0, seen_at="")
    db.add(j)
    return j


def open_ids(db) -> set[str]:
    """Every line a job still has to finish: nobody else may take it."""
    return {i for j in db.query(J).filter(J.state != DONE).all() for i in set(j.review_ids or []) - set(j.done_ids or [])}


def out(j) -> dict:
    return {"id": j.id, "at": j.created_at, "state": j.state, "dryRun": not j.live, "total": len(j.review_ids or []), "done": len(j.done_ids or []),
            "reviewIds": list(j.review_ids or []), "doneIds": list(j.done_ids or []), "results": list(j.results or [])}


def mine(db, me: str) -> list[dict]:
    """The person's pushes under way, and the finished ones they have not put away."""
    since = (datetime.now(timezone.utc) - SHOWN_FOR).isoformat()
    rows = db.query(J).filter(J.by == me, (J.state != DONE) | ((J.seen_at == "") & (J.finished_at >= since))).order_by(J.created_at).all()
    return [out(j) for j in rows]


def start(job_id: str) -> None:
    task = asyncio.create_task(run(job_id))
    _running.add(task)
    task.add_done_callback(_running.discard)


def _take(db, job_id: str, worker: str):
    """The job, if this worker now holds it. One person's pushes go in the
    order they were pressed."""
    j = db.query(J).filter(J.id == job_id).with_for_update().first()
    if j is None or j.state == DONE or (j.worker and (j.updated_at or "") > _iso(STALE_SECONDS)):
        return None
    if db.query(J).filter(J.by == j.by, J.state != DONE, J.created_at < j.created_at).first():
        return None
    j.worker, j.state, j.updated_at, j.tries = worker, RUNNING, _iso(), (j.tries or 0) + 1
    db.flush()
    db.refresh(j)
    db.expunge(j)
    return j


def _held(db, job_id: str, worker: str):
    j = db.query(J).filter(J.id == job_id, J.worker == worker, J.state == RUNNING).with_for_update().first()
    if j is None:
        raise Lost
    j.updated_at = _iso()
    return j


async def _beat(job_id: str, worker: str) -> None:
    while True:
        await asyncio.sleep(BEAT_SECONDS)
        try:
            await _db(lambda db: db.query(J).filter(J.id == job_id, J.worker == worker, J.state == RUNNING).update(
                {J.updated_at: _iso()}, synchronize_session=False))
        except Exception as e:  # noqa: BLE001 - the next beat tries again
            log.warning("push job heartbeat: %s", e)


async def run(job_id: str) -> None:
    """Work one job to its end, then the person's next one."""
    while job_id:
        worker = str(uuid.uuid4())
        job = await _db(lambda db, i=job_id: _take(db, i, worker))
        if job is None:
            return
        beat = asyncio.create_task(_beat(job_id, worker))
        try:
            await _work(job, worker)
        except Lost:
            log.warning("push job %s is held by another worker now", job_id)
            return
        except Exception:
            log.exception("push job %s stopped; it is taken up again", job_id)
            return
        finally:
            beat.cancel()
        by = job.by
        job_id = await _db(lambda db: next((j.id for j in db.query(J).filter(J.by == by, J.state != DONE).order_by(J.created_at).all()), ""))


# ── The work ─────────────────────────────────────────────────────────────────

async def _work(job, worker: str) -> None:
    from routers import accounting_ask_review as R
    reach = None if job.reach is None else set(job.reach)
    was = dict(job.was or {})

    async def before(ids: list[str]) -> bool:
        def work(db):
            j = _held(db, job.id, worker)
            j.sending = sorted(set(j.sending or []) | set(ids))
        await _db(work)
        return True

    async def after(res: dict) -> None:
        ids = [rv["id"] for rv in res["rvs"]]

        def work(db):
            j = db.query(J).filter(J.id == job.id).with_for_update().first()
            new = [i for i in ids if i not in (j.done_ids or [])]
            if new:
                j.done_ids, j.results = [*(j.done_ids or []), *new], [*(j.results or []), R._result(res)]
            j.sending = [i for i in j.sending or [] if i not in ids]
        await _db(work)

    async def settle(rvs: list[dict], outcome: str, error: str) -> None:
        """Lines that end without a send: back with a reason."""
        for rv in rvs:
            res = R.blank_result({"key": rv["entryId"] or rv["id"], "entryNo": rv["entryNo"], "changes": []}, [rv])
            res["outcome"], res["error"] = outcome, error
            await asyncio.to_thread(R._record, [res], job.by, reach, job.preview_id or "", job.live, True)
            await after(res)

    def load(db):
        rows = db.query(models.AccountingAmaLineReview).filter(models.AccountingAmaLineReview.id.in_(job.review_ids or [])).all()
        by_id = {r.id: r for r in rows}
        left, told = [], []
        for i in job.review_ids or []:
            r = by_id.get(i)
            if i in (job.done_ids or []) or r is None:
                continue
            if job.live and r.reclass_status != ama_review.PUSHING:
                told.append((R._rv(r), {ama_review.PUSHED: "edited", ama_review.CHECK: "unconfirmed"}.get(r.reclass_status, "failed"), r.push_error or ""))
            else:
                left.append({**R._rv(r), "status": was.get(i) or ama_review.AWAITING})
        return left, told
    left, told = await _db(load)
    # Written down on the line already, but not on the job: only the count is behind.
    for rv, outcome, error in told:
        res = R.blank_result({"key": rv["entryId"] or rv["id"], "entryNo": rv["entryNo"], "changes": []}, [rv])
        res["outcome"], res["error"] = outcome, error
        await after(res)

    in_doubt = [rv for rv in left if rv["id"] in (job.sending or [])]
    left = [rv for rv in left if rv["id"] not in (job.sending or [])]
    if in_doubt:
        await _look(R, job, reach, in_doubt, after)
    live, use_intacct = bool(assumptions.AMA_PUSH_TO_INTACCT), R.intacct_client.configured()
    if left and (live != bool(job.live) or (live and not use_intacct)):
        await settle(left, "failed", SWITCHED)
    elif left and (job.tries or 0) > MAX_TRIES:
        await settle(left, "failed", GAVE_UP)
    elif left:
        await R.send_lines(left, job.by, reach, job.live, use_intacct, job.preview_id or "", before, after)

    # Nothing is left Pushing by a finished job (a line its preview had no entry for).
    def missed(db):
        j = db.query(J).filter(J.id == job.id).first()
        rows = db.query(models.AccountingAmaLineReview).filter(models.AccountingAmaLineReview.id.in_(set(job.review_ids or []) - set(j.done_ids or []))).all()
        return [{**R._rv(r), "status": was.get(r.id) or ama_review.AWAITING} for r in rows if not job.live or r.reclass_status == ama_review.PUSHING]
    await settle(await _db(missed), "failed", GAVE_UP)

    def finish(db):
        j = _held(db, job.id, worker)
        j.state, j.finished_at, j.sending = DONE, _iso(), []
        _bell(db, j)
    await _db(finish)


async def _look(R, job, reach, rvs: list[dict], after) -> None:
    """Lines the last worker was sending when it stopped: Intacct is read, nothing is sent."""
    for f in await R._plan(rvs, True, "", job.by):
        res = R.blank_result(f, [rv for rv in rvs if rv["id"] in f["ids"]])
        res["before"] = f["before"]
        if f["alreadyDone"]:
            res["outcome"] = "already_done"
        elif f["problems"]:
            res["outcome"], res["error"] = "unconfirmed", f"{CANNOT_TELL} {' '.join(f['problems'])}"
        else:
            res["outcome"], res["error"] = "failed", RESTARTED
        await asyncio.to_thread(R._record, [res], job.by, reach, job.preview_id or "", job.live, True)
        await after(res)


# ── The bell ─────────────────────────────────────────────────────────────────

BELL_TITLE = "Push To Intacct:"


def _bell(db, j) -> None:
    """One bell a push, to whoever pressed it, only when something did not go through."""
    from auth import company_of
    from routers.accounting_ask import NOTIFY_TYPE
    bad = [r for r in j.results or [] if r.get("outcome") not in OK]
    if not bad:
        return
    n, total = len(bad), len(j.results or [])
    first = bad[0]
    why = (first.get("help") or {}).get("what") or first.get("error") or ""
    db.add(models.NexusNotification(
        id=str(uuid.uuid4()), type=NOTIFY_TYPE, recipient=j.by, ref_id=j.id, item_name="",
        title=f"{BELL_TITLE} {n} of {total} {'Entry' if total == 1 else 'Entries'} Did Not Go Through",
        body=f"Entry {first.get('entryNo') or first.get('key')}: {why}"[:500], requested_by=j.by,
        action=json.dumps({"view": "accounting", "sub": "ama-push", "label": "Open Push Reclasses"}),
        actioned=False, read_by="", company=company_of(j.by, db), created_at=_iso()))


# ── Taken up again ───────────────────────────────────────────────────────────

def _waiting(db) -> list[str]:
    """The oldest job of each person that nobody is working."""
    first: dict = {}
    for j in db.query(J).filter(J.state != DONE).order_by(J.created_at).all():
        first.setdefault(j.by, j)
    return [j.id for j in first.values() if (j.updated_at or "") < _iso(STALE_SECONDS)]


async def push_queue_loop() -> None:
    """Every half minute: a push whose server stopped is finished by this one,
    and an entry whose post was cut off becomes one to check."""
    from routers.accounting_entry_edit import settle_stopped_posts
    while True:
        await asyncio.sleep(30)
        try:
            await asyncio.to_thread(settle_stopped_posts)
        except Exception as e:  # noqa: BLE001
            log.warning("entry posts: %s", e)
        try:
            for i in await _db(_waiting):
                start(i)
        except Exception as e:  # noqa: BLE001
            log.warning("push queue: %s", e)
