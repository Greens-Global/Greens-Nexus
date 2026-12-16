"""Rephrase with AI is offered only where it works (Neil, 12/16/2026).

The description editor asks `GET /task-ai/status` before drawing the button.
The answer follows the ONE AI switch and the key - it never turns anything on,
and it never carries the key.

    python -m pytest test_task_ai_status.py
"""
import os
import tempfile
import unittest
from unittest import mock

_TMP = tempfile.mkdtemp(prefix="nexus-task-ai-")
os.environ.setdefault("DATABASE_URL", f"sqlite:///{_TMP}/test.db")

import ai_switch  # noqa: E402
from routers import task_config  # noqa: E402


class TaskAiStatus(unittest.TestCase):
    def _status(self, *, switch, key):
        env = {ai_switch.ENABLE_VAR: "true"} if switch else {}
        with mock.patch.dict(os.environ, env, clear=False), \
                mock.patch.object(task_config, "_ANTHROPIC_API_KEY", key):
            if not switch:
                os.environ.pop(ai_switch.ENABLE_VAR, None)
            return task_config.task_ai_status()

    def test_off_while_the_switch_is_off_even_with_a_key(self):
        self.assertEqual(self._status(switch=False, key="sk-test"), {"rephrase": False})

    def test_off_with_the_switch_on_and_no_key(self):
        self.assertEqual(self._status(switch=True, key=""), {"rephrase": False})

    def test_on_only_with_both(self):
        self.assertEqual(self._status(switch=True, key="sk-test"), {"rephrase": True})

    def test_the_answer_never_carries_the_key(self):
        self.assertNotIn("sk-test", repr(self._status(switch=True, key="sk-test")))

    def test_rephrase_refuses_while_the_switch_is_off(self):
        from fastapi import HTTPException
        with mock.patch.object(task_config, "_ANTHROPIC_API_KEY", "sk-test"):
            os.environ.pop(ai_switch.ENABLE_VAR, None)
            with self.assertRaises(HTTPException) as caught:
                task_config.task_ai_rephrase(task_config.RephraseBody(text="Tidy this up"))
        self.assertEqual(caught.exception.status_code, 503)


if __name__ == "__main__":
    unittest.main()
