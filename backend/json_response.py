"""Render a big JSON answer inside a sync route's thread, not on the event loop.

FastAPI turns a returned dict into bytes (jsonable_encoder + json.dumps) in its
async request handler - ON THE EVENT LOOP, even for a plain `def` route. For a
multi-megabyte answer that freezes the whole worker: every other request it is
serving waits (11/05/2026: GET /tasks/delta is ~11 MB on dev; a local repro of
a 6,500-row answer held a trivial /ping for 2.5 s). A route that returns a
ready Response skips that step, so the work happens in the threadpool the
route already runs in. Same bytes as FastAPI's default, which builds exactly
JSONResponse(jsonable_encoder(...)).

Register the wrapper, keep the plain function for Python callers (tests and
other routes call these directly and read the dict):

    def list_things(...): ...
    router.get("/things")(rendered_in_thread(list_things))
"""
import functools
import json
import re

from fastapi.encoders import jsonable_encoder
from fastapi.responses import JSONResponse


def _dumps(content) -> bytes:
    # Exactly starlette's JSONResponse.render.
    return json.dumps(content, ensure_ascii=False, allow_nan=False, indent=None,
                      separators=(",", ":")).encode("utf-8")


# A key that starts with "_sa", as compact JSON writes it: straight after "{"
# or ",", and closed by '":'. A quote inside a string value is always written
# as \", so it never follows "{" or "," bare, and a string in a list is
# closed by '",' or '"]', never '":'.
_SA_KEY = re.compile(rb'[{,]"_sa(?:[^"\\]|\\.)*":')


def render(content) -> bytes:
    """The bytes JSONResponse(jsonable_encoder(content)) carries, without
    walking a plain answer twice (12/07/2026: on the task list, 11 MB on
    production, the encoder's walk in Python cost more than writing the JSON).

    An answer made only of what JSON writes natively (dict, list, tuple, str,
    int, float, bool, None) comes out of the encoder unchanged, so it is
    written directly. Anything else is left to the encoder exactly as before:
    a value json cannot write (a date, a Decimal, a model) raises and falls
    through, and so does any answer with a key that starts with "_sa" - the
    one thing the encoder drops from a plain dict. Only a KEY: the same
    letters inside somebody's words (a task's description, a comment) are
    not one, and must not put a whole list back on the slow path."""
    try:
        body = _dumps(content)
    except (TypeError, ValueError):
        body = None
    if body is None or (b'"_sa' in body and _SA_KEY.search(body)):
        body = _dumps(jsonable_encoder(content))
    return body


class RenderedJSON(JSONResponse):
    def render(self, content) -> bytes:
        return render(content)


def rendered_in_thread(fn):
    @functools.wraps(fn)   # FastAPI reads the dependencies from fn's signature
    def route(*args, **kwargs):
        return RenderedJSON(fn(*args, **kwargs))
    return route
