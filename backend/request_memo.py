"""A value read once per database session - that is, once per request.

Some reads are asked for several times while one request is answered: the
backup-manager roster (every People row and every company) was read five
times over to answer one manager's role check, and on production every
statement is a round trip to the database (12/07/2026). `get` keeps the
first answer on the session and hands it back for the rest of that request.

Exact, not a cache with a clock: the value lives on ONE session, so it is
gone when the request ends, and anything this session writes clears it - a
flush, a commit, a rollback, a bulk update or delete, any statement that is
not a SELECT. A read after a write is always a fresh read.

Use it only for a read whose answer depends on the database alone (never on
the caller, the clock or an argument that is not part of `name`), and hand
out a copy when the value can be changed by whoever receives it.
"""
from sqlalchemy import event

_KEY = "nx_request_memo"


def get(db, name: str, load):
    """`load()`'s answer, worked out once for this session under `name`."""
    info = getattr(db, "info", None)
    if not isinstance(info, dict):
        return load()            # not a real session (a test double): no memo
    memo = info.get(_KEY)
    if memo is None:
        memo = info[_KEY] = {}
    if name not in memo:
        memo[name] = load()
    return memo[name]


def clear(db) -> None:
    info = getattr(db, "info", None)
    if isinstance(info, dict):
        info.pop(_KEY, None)


def wire(session_factory) -> None:
    """Drop a session's memo whenever that session writes or rolls back."""
    @event.listens_for(session_factory, "after_flush")
    def _flushed(session, _ctx):
        clear(session)

    @event.listens_for(session_factory, "after_commit")
    def _committed(session):
        clear(session)

    @event.listens_for(session_factory, "after_rollback")
    def _rolled_back(session):
        clear(session)

    @event.listens_for(session_factory, "after_soft_rollback")
    def _soft_rolled_back(session, _previous):
        clear(session)

    @event.listens_for(session_factory, "after_bulk_update")
    def _bulk_updated(ctx):
        clear(ctx.session)

    @event.listens_for(session_factory, "after_bulk_delete")
    def _bulk_deleted(ctx):
        clear(ctx.session)

    @event.listens_for(session_factory, "do_orm_execute")
    def _executed(state):
        if not state.is_select:
            clear(state.session)
