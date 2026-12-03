"""NEXUS_BACKGROUND_JOBS=off (the West US move, 12/01/2026): no jobs, no lease.

    python -m unittest test_leader_jobs_off
"""
import asyncio
import os
import tempfile
import unittest
from unittest import mock

os.environ["DATABASE_URL"] = "sqlite:///" + os.path.join(tempfile.mkdtemp(), "t.db").replace(os.sep, "/")

import leader  # noqa: E402


class JobsOffTests(unittest.TestCase):
    def setUp(self):
        keep = leader._is_leader
        self.addCleanup(lambda: setattr(leader, "_is_leader", keep))

    def run_once(self, value, sqlite):
        env = {} if value is None else {"NEXUS_BACKGROUND_JOBS": value}
        started = []

        async def go():
            try:
                await asyncio.wait_for(leader.elect_and_run(lambda: started.append(1)), 0.3)
            except asyncio.TimeoutError:
                pass
        with mock.patch.dict(os.environ, env), mock.patch.object(leader, "_IS_SQLITE", sqlite),                 mock.patch.object(leader, "_ensure_table", lambda: None),                 mock.patch.object(leader, "_claim_lease", return_value=True) as claim:
            if value is None:
                os.environ.pop("NEXUS_BACKGROUND_JOBS", None)
            asyncio.run(go())
        return len(started), claim.called, leader.is_background_leader()

    def test_off_never_starts_a_job_or_takes_the_lease(self):
        for value in ("off", "OFF", "false", "0"):
            for sqlite in (True, False):
                self.assertEqual(self.run_once(value, sqlite), (0, False, False), value)

    def test_unset_is_as_before(self):
        self.assertEqual(self.run_once(None, False), (1, True, True))
        self.assertEqual(self.run_once(None, True)[0], 1)
        self.assertEqual(self.run_once("on", False), (1, True, True))


if __name__ == "__main__":
    unittest.main()
