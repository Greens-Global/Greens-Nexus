"""Do something once a row is really saved - from a thread, after the commit.

Two HR flows start work inside a signing request and may act only once that
request has committed: the task-assigned email for a checklist's new tasks
(hr_checklists.email_tasks_after_commit) and the details link for a life
event (hr_life_events.mail_intake_after_commit). SQLAlchemy's after_commit
also fires when a SAVEPOINT inside the request commits, so each one waits in
a daemon thread until its row can be read from a fresh session. A start that
was rolled back never shows up, and nothing is done.

THE THREAD NEVER RAISES. Twice - the full CI run on #1271 (11/29/2026) and
the one on dev after #1364 (12/06/2026) - a thread that was still looking
when the process ended read a database that was already gone. Its traceback,
written while Python shut down, aborted the interpreter after every test in
the file had passed. So a look that fails counts as "not saved yet", a few
failed looks in a row end the wait, and nothing is written for them: a
thread that writes while the process ends is the crash.
"""
import threading
import time

from sqlalchemy import event as sa_event

WAIT_SEC = 2.0
FAILED_LOOKS = 5          # in a row: the database is gone, or down for good


def wait_then(saved, then, tries: int, label: str = "", wait: float | None = None) -> bool:
    """Look up to `tries` times, `wait` seconds apart, and run `then()` the
    first time `saved(session)` is true. Returns whether `then` ran. Never
    raises: this is a thread's whole body."""
    from database import SessionLocal
    failed = 0
    for _ in range(max(1, int(tries))):
        try:
            s = SessionLocal()
            try:
                found = bool(saved(s))
            finally:
                s.close()
            failed = 0
        except Exception:   # noqa: BLE001 - see the module docstring: not saved yet, and silent
            found = False
            failed += 1
            if failed >= FAILED_LOOKS:
                return False
        if found:
            try:
                then()
            except Exception as e:   # noqa: BLE001 - a thread has nobody to raise to
                print(f"[after_saved] {label or 'follow-up'} failed: {e}")
            return True
        time.sleep(WAIT_SEC if wait is None else wait)
    return False


def run_when_saved(db, saved, then, tries: int, label: str = "") -> None:
    """Once `db` commits, start the wait in a daemon thread."""
    sa_event.listen(
        db, "after_commit",
        lambda _s: threading.Thread(target=wait_then, args=(saved, then, tries, label),
                                    name="after-saved", daemon=True).start(),
        once=True)
