import os
import time
from sqlalchemy import create_engine, event, exc
from sqlalchemy.orm import DeclarativeBase, sessionmaker

DATABASE_URL = os.environ.get(
    "DATABASE_URL",
    "sqlite:///./greens_nexus.db"
)

# pool_pre_ping sends "SELECT 1" before EVERY use of a pooled connection, and
# on production each statement is a round trip of about 27 ms from Azure to
# the Supabase pooler - 31.8 million of the 255 million statements the
# database had ever been sent were that check (12/07/2026). A connection that
# came back to the pool healthy a few seconds ago does not need asking again:
# one handed back within NEXUS_DB_PING_SKIP_SECONDS (default 10) is used as it
# is; one idle longer than that, or brand new, is checked exactly as before,
# and a failed check replaces the pool's connections just as pool_pre_ping
# does. What this gives up: a connection that dies in those few seconds is
# found by the request's first statement (an error for that one request)
# rather than by the check. Set NEXUS_DB_PING_SKIP_SECONDS=0 (an Azure app
# setting, then a restart) to check before every use again.
def _ping_skip_seconds() -> float:
    try:
        return max(0.0, float(os.environ.get("NEXUS_DB_PING_SKIP_SECONDS", "10") or 0))
    except ValueError:
        return 10.0


PING_SKIP_SECONDS = _ping_skip_seconds()
_LAST_HEALTHY = "nx_last_healthy"   # on the pool record: when this connection last came back clean


def ping_only_when_idle(target_engine, seconds: float) -> None:
    """Check a pooled connection on checkout only when it has been idle for
    `seconds` or more (or has never been used)."""
    @event.listens_for(target_engine, "checkin")
    def _came_back(dbapi_conn, record):
        # Runs after the pool's own reset (the rollback) went through; a
        # connection that failed its reset is invalidated and not stamped.
        if dbapi_conn is not None and record is not None:
            record.info[_LAST_HEALTHY] = time.monotonic()

    @event.listens_for(target_engine, "checkout")
    def _check_if_idle(dbapi_conn, record, _proxy):
        last = record.info.get(_LAST_HEALTHY)
        if last is not None and time.monotonic() - last < seconds:
            return
        # The dialect's own ping (the one pool_pre_ping runs). A connection
        # that is gone answers False or raises a disconnect error, depending
        # on the driver (psycopg2 raises); either way it is the same error
        # pool_pre_ping raises, so the pool drops its older connections and
        # hands out a fresh one. Any other error is raised as it is.
        dialect = target_engine.dialect
        try:
            alive = dialect.do_ping(dbapi_conn)
        except Exception as err:   # noqa: BLE001 - sorted into "gone" or re-raised just below
            if not (isinstance(err, dialect.loaded_dbapi.Error) and dialect.is_disconnect(err, dbapi_conn, None)):
                raise
            alive = False
        if not alive:
            raise exc.InvalidatePoolError()


if DATABASE_URL.startswith("sqlite"):
    # `timeout` is how long a statement waits for the write lock before giving
    # up. SQLite's default is 0, so any read taken while something holds the
    # lock fails instantly with "database is locked" - which on a laptop means
    # a long write (the Asana import sweep) 500s every other request and the
    # whole app sits on a spinner.
    engine = create_engine(DATABASE_URL,
                           connect_args={"check_same_thread": False, "timeout": 30})

    @event.listens_for(engine, "connect")
    def _sqlite_pragmas(dbapi_conn, _record):
        """WAL lets readers carry on while a writer is mid-transaction; the
        default journal blocks them outright.

        busy_timeout is set FIRST so the journal_mode switch itself waits for
        the lock instead of failing on the spot, and the whole thing is
        best-effort: switching to WAL needs exclusive access, so a connection
        opened while a long write is in flight can still be refused - and
        raising here would fail EVERY connection and take the app down over a
        performance tweak. WAL is a property of the file, so once any one
        connection sets it, it stays set."""
        try:
            cur = dbapi_conn.cursor()
            cur.execute("PRAGMA busy_timeout=30000")
            cur.execute("PRAGMA journal_mode=WAL")
            cur.close()
        except Exception as e:      # noqa: BLE001 - never block a connection
            print(f"[db] sqlite pragma skipped: {e}")

    @event.listens_for(engine, "savepoint")
    def _sqlite_savepoint_takes_the_lock(conn, _name):
        """A savepoint that opens the transaction starts it as a reader, and
        SQLite then refuses its first write at once - "database is locked", no
        wait - when anything else committed in between (a thread that runs
        after a save). Taking the write lock first waits its turn instead.
        SQLite only: Postgres has no such rule."""
        if not conn.connection.dbapi_connection.in_transaction:
            conn.exec_driver_sql("BEGIN IMMEDIATE")
else:
    # psycopg2-binary bundles its own libpq - no system dependencies needed on
    # Azure App Service. sslmode=require encrypts without verifying the cert chain;
    # Supabase's intermediate CA isn't in Azure's trust store so verify-full fails.
    url = DATABASE_URL
    if url.startswith("postgresql://"):
        url = url.replace("postgresql://", "postgresql+psycopg2://", 1)
    elif url.startswith("postgresql+pg8000://"):
        url = url.replace("postgresql+pg8000://", "postgresql+psycopg2://", 1)
    engine = create_engine(
        url,
        # application_name makes our connections self-identifying in
        # pg_stat_activity (otherwise they're anonymous rows hiding behind the
        # Supavisor pooler's own label when diagnosing connection pressure).
        # connect_timeout bounds NEW-connection establishment: pool_pre_ping only
        # tests EXISTING pooled connections, so without this a stalled connect to
        # the Supabase pooler hangs the caller indefinitely. That is what wedged
        # asyncio's to_thread executor and silently stopped the leader-lease
        # renewal (background reminders/notifications) after a few minutes.
        connect_args={"sslmode": "require", "application_name": "nexus-api",
                      "connect_timeout": 10,
                      "options": "-c statement_timeout=25000"},
        # Connection budget: Supabase max_connections=60, ~10 reserved for
        # superuser/internal → ~50 usable, shared by BOTH deployment slots while
        # a deploy overlaps. The old 3+5 per worker × 8 workers = 64 potential
        # OVERSHOT that ceiling - bursts (one page load fans out 10-15 calls)
        # intermittently hit "too many clients" → instant OperationalError →
        # random 500s on any endpoint (Jul 24 diagnosis). 2+3 × 8 workers = 40
        # caps prod safely under the limit; short bursts beyond it queue for up
        # to pool_timeout instead of erroring. pool_pre_ping replaces stale
        # connections transparently; pool_recycle retires them before Supabase's
        # pooler drops them.
        pool_size=2,
        max_overflow=3,
        pool_timeout=10,
        # The check that a pooled connection is still alive is asked only of
        # one that has sat unused (ping_only_when_idle above); with the
        # setting at 0 this is pool_pre_ping exactly as before.
        pool_pre_ping=PING_SKIP_SECONDS <= 0,
        pool_recycle=300,
    )
    if PING_SKIP_SECONDS > 0:
        ping_only_when_idle(engine, PING_SKIP_SECONDS)

SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)

# Cache invalidation rides the session lifecycle (see cache.py) so no writer
# has to remember to call it.
import cache as _cache  # noqa: E402 - needs SessionLocal to exist first
_cache.wire(SessionLocal)

# Field-level audit (Oct 20 2026): every ORM insert/update/delete records its
# before/after into audit_changes in the same transaction (audit_capture.py).
import audit_capture as _audit_capture  # noqa: E402
_audit_capture.wire(SessionLocal)

# A feature_request ticket's status moves its What's New request with it
# (Oct 23 2026, feature_request_sync.py) - whichever path moved it.
import feature_request_sync as _feature_request_sync  # noqa: E402
_feature_request_sync.wire(SessionLocal)

# A Cubby-linked task completed or reopened by any path is queued for Cubby
# (Oct 31 2026, cubby_tasks.py) - sent by cubby_task_push_loop behind its switch.
import cubby_tasks as _cubby_tasks  # noqa: E402
_cubby_tasks.wire(SessionLocal)

# Record links everywhere (Neil, 11/07/2026, record_links.py): every note,
# task, ticket and comment save rewrites the [[ links it holds - whatever path saved it.
import record_links as _record_links  # noqa: E402
_record_links.wire(SessionLocal)

# Workflows (Oct 28 2026, workflows/observer.py): a record registered as an
# observed entity emits `<entity>.created` / `<entity>.field_changed` into
# the workflow outbox at flush, in the same transaction - events for free,
# Visesh's files untouched.
import workflows.observer as _wf_observer  # noqa: E402
_wf_observer.wire(SessionLocal)

# A shift group that follows a department gains and loses that department's
# people whichever path changed them (Oct 28 2026, shift_group_departments.py).
import shift_group_departments as _shift_group_departments  # noqa: E402
_shift_group_departments.wire(SessionLocal)

# A job completed resolves its open linked tickets; a ticket reopened puts a
# Complete job back to Active - whichever path moved it (Neil, 11/03/2026,
# construction_ticket_sync.py). ORDER: none needed. The resolve runs AFTER the
# job's commit as an ordinary ticket save (routers.tickets.update_ticket) in a
# session of its own, so every before_flush hook on TaskTicket.status - the
# workflows observer, feature_request_sync above, a maintenance PM sync added
# later - sees it in that save's flush like any desk resolve, wherever it is
# wired. The reopen half writes only Construction's own job row.
import construction_ticket_sync as _construction_ticket_sync  # noqa: E402
_construction_ticket_sync.wire(SessionLocal)

# A new IN punch is stamped with the jobsite of that person-day's shift
# placement (time_punches.jobsite - never category), whichever path wrote it,
# so a job's labor hours come from the Time Clock (construction_labor.py).
import construction_labor as _construction_labor  # noqa: E402
_construction_labor.wire(SessionLocal)
# A preventive maintenance ticket closed by any path writes its maintenance
# record and moves a floating schedule on (11/03/2026, maintenance_pm_sync.py).
import maintenance_pm_sync as _maintenance_pm_sync  # noqa: E402
_maintenance_pm_sync.wire(SessionLocal)
# Live tickets (11/13/2026, ticket_events.py): a committed ticket change by any
# path pings task_events (kind "ticket", nothing else) so open ticket lists
# refetch within a second instead of at the next 60s poll.
import ticket_events as _ticket_events  # noqa: E402
_ticket_events.wire(SessionLocal)
# A read asked for several times in one request is answered once
# (request_memo.py, 12/07/2026); anything the session writes clears it.
import request_memo as _request_memo  # noqa: E402
_request_memo.wire(SessionLocal)
# A notice that asks someone to act is settled once its record moved on
# (Neil, 12/10/2026, bell_settle.py) - an envelope signed or voided, a
# reimbursement decided, a policy signed, a packet voided - whichever path
# moved it. bell_reconcile.py's half-hourly check catches the rest.
import bell_settle as _bell_settle  # noqa: E402
_bell_settle.wire(SessionLocal)


class Base(DeclarativeBase):
    pass


# ── soft-deleted people are hidden everywhere, automatically ─────────────────
# "Remove from Nexus" (Aug 11) stops dropping the nexus_employees row and marks
# it instead, so it can be restored with pay, compliance and history intact.
#
# WHY THIS IS A GLOBAL HOOK rather than a filter on each query. NexusEmployee is
# read from 64 places across 31 modules - the directory, org chart, people
# pickers, approver lists, notifications, timeclock, tickets, e-sign, Asana
# sync. Relying on every one of those to remember `.filter(deleted_at == "")`
# guarantees a leak: a removed person keeps appearing in a picker somewhere, and
# whoever adds the 65th query has no way to know the rule exists. Most of those
# files also belong to other developers, who should not have to take a change
# for this. Same reasoning the cache already uses above: ride the session so no
# caller has to remember.
#
# Escape hatch: .execution_options(include_deleted=True) - used by the HR
# Deleted filter and the restore endpoint, which are the only places that
# legitimately need to SEE a removed person.
@event.listens_for(SessionLocal, "do_orm_execute")
def _hide_soft_deleted(state):
    if not state.is_select or state.is_column_load or state.is_relationship_load:
        return
    # Confidential tickets (Oct 27 2026, ticket_confidential.py): an Ask HR
    # request is hidden from every reader that has not opted in with
    # include_confidential=True - and it stays hidden for one that only asked
    # for include_deleted (the deleted-tickets list, the delivery logs). Same
    # reasoning as the soft delete below: the 40th place that reads
    # task_tickets must not be the one that shows someone's HR request.
    if not state.execution_options.get("include_confidential", False):
        from sqlalchemy.orm import with_loader_criteria   # local: models imports us
        from models import TaskTicket as _TT
        state.statement = state.statement.options(
            with_loader_criteria(_TT, lambda cls: (cls.confidential_desk == "") | (cls.confidential_desk.is_(None)),
                                 include_aliases=True))
    if state.execution_options.get("include_deleted", False):
        return
    from sqlalchemy.orm import with_loader_criteria   # local: models imports us
    from models import (NexusEmployee, Task, TaskPortfolio, TaskProject,
                        TaskProjectTemplate, TaskTeam, TaskTemplate, TaskTicket)
    # NULL as well as "" - a row that existed before the column was added
    # reads back NULL on databases that do not backfill.
    def _live(cls):
        return (cls.deleted_at == "") | (cls.deleted_at.is_(None))
    state.statement = state.statement.options(
        with_loader_criteria(NexusEmployee, _live, include_aliases=True),
        # Task trash (Aug 27): same reasoning as NexusEmployee above, and even
        # more load-bearing - GET /tasks alone does `db.query(Task).all()` with
        # nothing else in the codebase filtering deleted_at, so a per-call-site
        # filter would leak a trashed task into some list the moment a 91st
        # reader forgot to add it. Escape hatch is the same
        # .execution_options(include_deleted=True), used by the Deleted Tasks
        # tab, the restore endpoint, and trash_purge_loop.
        with_loader_criteria(Task, _live, include_aliases=True),
        # Recycle Bin (Sept 2026): projects, portfolios and teams became
        # soft-deletable so they can be restored. Filtered HERE rather than at
        # the ~70 places that query them - every picker, rollup, export, the
        # Asana sync and the notification scans all read these tables, and the
        # one that forgets is the one that shows a binned project in a dropdown.
        # Same escape hatch as Task: .execution_options(include_deleted=True),
        # used by the Recycle Bin listing, restore and the purge sweep.
        with_loader_criteria(TaskProject, _live, include_aliases=True),
        with_loader_criteria(TaskPortfolio, _live, include_aliases=True),
        with_loader_criteria(TaskTeam, _live, include_aliases=True),
        # Both template kinds: the project blueprint and the single-task one.
        # Hand-built and easy to delete by mistake, with nothing to rebuild
        # them from.
        with_loader_criteria(TaskProjectTemplate, _live, include_aliases=True),
        with_loader_criteria(TaskTemplate, _live, include_aliases=True),
        # Ticket soft delete (Oct 2026): every ticket list, count, dashboard
        # widget, briefing card and notification scan reads task_tickets, and
        # a deleted ticket must vanish from all of them. Escape hatch is the
        # same include_deleted=True, used by the ticket code sequence, the
        # deleted-tickets list and restore.
        with_loader_criteria(TaskTicket, _live, include_aliases=True),
    )


def get_db():
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()
