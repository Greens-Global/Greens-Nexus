"""json_response.render: the same bytes, without the encoder's second walk.

The task list is 11 MB on production. FastAPI's default answer walks it twice
in Python - jsonable_encoder, then json.dumps - and for an answer made only
of what JSON writes natively the first walk changes nothing. render() writes
such an answer directly and leaves everything else to the encoder exactly as
before; every test here compares its bytes with the old path's.

    python -m pytest test_json_response_render.py -q
"""
import datetime as dt
import decimal
import enum
import unittest

from fastapi.encoders import jsonable_encoder
from fastapi.responses import JSONResponse

import json_response


# ── The same bytes ──────────────────────────────────────────────────────────

class Color(str, enum.Enum):
    RED = "red"


class Level(enum.IntEnum):
    HIGH = 3


class Plain(enum.Enum):
    ONE = "one"


class RenderTests(unittest.TestCase):
    def _old(self, content) -> bytes:
        return JSONResponse(jsonable_encoder(content)).body

    def test_plain_answers_are_the_same_bytes(self):
        task = {"id": "tsk-1", "title": "Walk the site — été \"quoted\" </script>", "tags": ["a", "b"],
                "customFieldValues": {"cf": 1, "n": None, "f": 1.5, "big": 10 ** 20, "t": True},
                "assignees": ("x", "y"), "nested": [{"deep": [{"deeper": {"k": [1, 2, {"z": "\n\t"}]}}]}],
                7: "an int key", 2.5: "a float key", None: "a none key", "bool key": {False: "no", True: "yes"},
                "empty": {}, "none": [], "color": Color.RED, "level": Level.HIGH}
        for content in (task, [task] * 50, {"tasks": [task], "deletedIds": [], "serverTime": "2026-12-07T00:00:00"},
                        [], {}, "text", 7, None, True, 1.25, [[[]]], {"a": {"b": {"c": None}}}):
            self.assertEqual(json_response.render(content), self._old(content), repr(content)[:80])

    def test_what_json_cannot_write_goes_through_the_encoder_as_before(self):
        when = dt.datetime(2026, 12, 7, 17, 30, tzinfo=dt.timezone.utc)
        for content in ({"at": when}, {"day": dt.date(2026, 12, 7)}, {"amount": decimal.Decimal("12.50")},
                        {"set": {1}}, {"kind": Plain.ONE}, {"raw": b"bytes"}, {when.date(): "a date key"},
                        [{"ok": 1}, {"at": when}]):
            self.assertEqual(json_response.render(content), self._old(content), repr(content)[:80])

    def test_a_key_the_encoder_drops_is_still_dropped(self):
        for content in ({"_sa_instance_state": "x", "id": 1}, [{"a": {"_sa_adapter": 1, "b": 2}}],
                        {"note": 'said "_sa" out loud'}, {"note": "_sa plain"}, {"_sa": 1}):
            self.assertEqual(json_response.render(content), self._old(content), repr(content)[:80])
        self.assertNotIn(b"_sa_instance_state", json_response.render({"_sa_instance_state": "x", "id": 1}))

    def test_only_a_key_sends_an_answer_back_to_the_encoder(self):
        """The same letters in somebody's words are not a key: one task that
        mentions "_sa" must not put the whole task list on the slow path."""
        from unittest import mock
        plain = [{"description": 'the "_sa" column'}, {"tags": ["_sa", "_sales", "a,"]}, ["_sa"],
                 {"note": '{"_sa": 1}'}, {"note": ',"_sa":'}, {"a": "x,", "b": "_sa"}, {"k": ["x", "_sa:"]},
                 {"note": 'ends with a backslash \\', "next": "_sa"}]
        keyed = [{"_sa": 1}, {"a": 1, "_sa_x": 2}, [{"deep": [{"_sa_instance_state": None}]}],
                 {"_sa\"quoted": 1, "ok": 2}, {"_sa\\slash": 1}, {"a": "x", "_sa\u00e9": 1}]
        for content in plain + keyed:
            self.assertEqual(json_response.render(content), self._old(content), repr(content)[:80])
        with mock.patch.object(json_response, "jsonable_encoder", side_effect=AssertionError("slow path")):
            for content in plain:
                json_response.render(content)
        for content in keyed:
            with mock.patch.object(json_response, "jsonable_encoder", wraps=jsonable_encoder) as enc:
                json_response.render(content)
            self.assertEqual(enc.call_count, 1, repr(content))

    def test_a_number_json_refuses_is_still_refused(self):
        for bad in (float("nan"), float("inf")):
            with self.assertRaises(ValueError):
                self._old({"n": bad})
            with self.assertRaises(ValueError):
                json_response.render({"n": bad})

    def test_the_route_answers_as_json(self):
        route = json_response.rendered_in_thread(lambda: {"tasks": [{"id": 1}], "n": None})
        res = route()
        old = JSONResponse(jsonable_encoder({"tasks": [{"id": 1}], "n": None}))
        self.assertIsInstance(res, JSONResponse)
        self.assertEqual(res.body, old.body)
        self.assertEqual(res.status_code, old.status_code)
        self.assertEqual(dict(res.headers), dict(old.headers))

    def test_the_task_list_routes_still_use_it(self):
        from routers import task_config, tasks
        paths = {(r.path, tuple(sorted(r.methods))): r.endpoint for r in tasks.router.routes}
        for path in ("/tasks", "/tasks/delta"):
            self.assertTrue(hasattr(paths[(path, ("GET",))], "__wrapped__"), path)
        self.assertTrue(any(r.path.endswith("/task-changelog") and hasattr(r.endpoint, "__wrapped__")
                            for r in task_config.view_router.routes))


if __name__ == "__main__":
    unittest.main()
