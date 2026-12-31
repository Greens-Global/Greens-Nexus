"""An Act As session that is over is refused, never answered as the real person.

Neil, 12/30/2026: "the time expires [and] it doesn't remove the top bar so it
still looks like you are acting as but you are actually being served your own
account". A tab left open kept sending the old session, and the server dropped
it in silence: what was approved or saved there was the administrator's.

Run with: python -m unittest test_act_as_expiry -v
"""
import atexit
import os
import re
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from unittest import mock

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"
os.environ["NEXUS_SKIP_AUTH"] = "true"
os.environ["NEXUS_DEV_EMAIL"] = "ada.admin@example.com"

import database  # noqa: E402
import models  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)

from fastapi import Depends, FastAPI  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

import act_as  # noqa: E402
import auth  # noqa: E402


@atexit.register
def _drop():
    database.engine.dispose()
    try:
        os.remove(_tmp.name)
    except OSError:
        pass


ADMIN, EMP = "ada.admin@example.com", "eli.emp@example.com"
app = FastAPI()
app.include_router(act_as.router)


@app.get("/whoami")
def whoami(user: dict = Depends(auth.get_current_user)):
    return {"email": user["email"]}


def _stamp(minutes: float) -> str:
    return act_as._iso(datetime.now(timezone.utc) + timedelta(minutes=minutes))


class ActAsExpiry(unittest.TestCase):
    def setUp(self):
        self.db = database.SessionLocal()
        for m in (models.ActAsSession, models.NexusEmployee, models.NexusRole):
            self.db.query(m).delete()
        for i, (email, role) in enumerate(((ADMIN, "owner"), (EMP, "employee"))):
            self.db.add(models.NexusRole(email=email, role=role, assigned_by="test"))
            self.db.add(models.NexusEmployee(id=f"p{i}", first_name="A", last_name="B", work_email=email, status="active"))
        self.db.commit()
        act_as._session_cache.clear()
        auth._role_cache.clear()
        self.client = TestClient(app)

    def tearDown(self):
        self.db.close()

    def session(self, minutes=60.0, real=ADMIN, ended=""):
        self.db.add(models.ActAsSession(id="s1", real_email=real, target_email=EMP, started_at=_stamp(-60), expires_at=_stamp(minutes), ended_at=ended))
        self.db.commit()
        return {"X-Act-As-Session": "s1"}

    def test_a_running_session_is_the_employee(self):
        self.assertEqual(self.client.get("/whoami", headers=self.session()).json(), {"email": EMP})

    def _refused(self, headers):
        r = self.client.get("/whoami", headers=headers)
        self.assertEqual((r.status_code, r.json()["detail"]), (403, act_as.ENDED))      # a 401 would send them to Microsoft sign-in

    def test_one_that_ran_out_is_refused_never_the_real_person(self):
        self._refused(self.session(-1))

    def test_one_that_was_exited_in_another_tab_is_refused(self):
        self._refused(self.session(60, ended=_stamp(-1)))

    def test_somebody_elses_or_an_unknown_one_is_refused(self):
        self._refused(self.session(60, real="other@example.com"))
        self._refused({"X-Act-As-Session": "nope"})

    def test_the_kept_answer_never_outlives_the_session(self):
        headers = self.session(60)
        self.assertEqual(self.client.get("/whoami", headers=headers).status_code, 200)
        later = datetime.now(timezone.utc) + timedelta(minutes=61)
        with mock.patch.object(act_as, "_now", lambda: later):      # the answer is still in the 20 second cache
            self._refused(headers)

    def test_without_the_session_they_are_themselves(self):
        self.session(-1)
        self.assertEqual(self.client.get("/whoami").json(), {"email": ADMIN})

    def test_an_ended_session_can_still_be_closed(self):
        headers = self.session(-1)
        r = self.client.post("/act-as/stop", json={"session_id": "s1"}, headers=headers)
        self.assertEqual(r.json(), {"ok": True})
        self.db.expire_all()
        self.assertTrue(self.db.get(models.ActAsSession, "s1").ended_at)

    def test_the_screen_knows_the_refusal_by_the_same_words(self):
        with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "frontend", "src", "lib", "actAsEnd.js"), encoding="utf-8") as f:
            words = re.search(r"ACT_AS_ENDED = '([^']+)'", f.read()).group(1)
        self.assertEqual(words, act_as.ENDED)


if __name__ == "__main__":
    unittest.main()
