"""
Microsoft 365 contact info, both ways (Neil, Oct 7).

Three-way merge per field against the value Microsoft 365 last had: a change
made in M365 comes into Nexus, a change made in Nexus goes out, and when both
changed Nexus wins. First sync fills empty Nexus fields and pushes filled ones.
A job title's level marker stays in Nexus. An emptied field clears in M365.

Uses a throwaway sqlite file.

    python -m unittest test_m365_profile_sync
"""
import os
import tempfile
import unittest
from types import SimpleNamespace
from unittest import mock

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

import database  # noqa: E402
import m365_profile_sync as sync  # noqa: E402


def _emp(**kw):
    base = dict(id="e1", work_email="a@x.com", m365_id="g1", phone="", office_phone="", location="",
                street_address="", city="", state="", postal_code="", country="", job_title="",
                department="", m365_sync={}, status="active")
    base.update(kw)
    return SimpleNamespace(**base)


def _graph(**kw):
    g = {"id": "g1", "mobilePhone": None, "businessPhones": [], "officeLocation": None, "streetAddress": None,
         "city": None, "state": None, "postalCode": None, "country": None, "jobTitle": None, "department": None}
    g.update(kw)
    return g


class _Resp:
    is_success = True
    status_code = 204
    text = ""


class MergeTests(unittest.TestCase):
    @classmethod
    def tearDownClass(cls):
        database.engine.dispose()
        os.remove(_tmp_db.name)

    def test_first_sync_fills_empty_and_pushes_filled(self):
        e = _emp(city="San Clemente")
        pulled, push = sync.merge(e, _graph(officeLocation="India", city="Pune", country="India"))
        self.assertEqual(e.location, "India")
        self.assertEqual(e.country, "IN")               # the name comes in as the code
        self.assertEqual(e.city, "San Clemente")         # Nexus had a value - it wins
        self.assertEqual(set(pulled), {"location", "country"})
        self.assertEqual(push, {"city"})

    def test_change_in_m365_comes_in(self):
        e = _emp(location="San Clemente", m365_sync={"base": {"location": "San Clemente"}})
        pulled, push = sync.merge(e, _graph(officeLocation="India"))
        self.assertEqual(e.location, "India")
        self.assertEqual(pulled, {"location": ("San Clemente", "India")})
        self.assertNotIn("location", push)
        self.assertEqual(e.m365_sync["base"]["location"], "India")

    def test_change_in_nexus_goes_out_and_wins_a_conflict(self):
        e = _emp(phone="555-0100", m365_sync={"base": {"phone": "555-0000"}})
        pulled, push = sync.merge(e, _graph(mobilePhone="555-0999"))   # both moved
        self.assertEqual(e.phone, "555-0100")
        self.assertIn("phone", push)
        self.assertNotIn("phone", pulled)

    def test_level_marker_is_not_a_difference(self):
        e = _emp(job_title="Site Manager II", m365_sync={"base": {"job_title": "Site Manager"}})
        pulled, push = sync.merge(e, _graph(jobTitle="Site Manager"))
        self.assertEqual(e.job_title, "Site Manager II")
        self.assertEqual((pulled, push - {"job_title"}), ({}, set()))
        self.assertNotIn("job_title", push)

    def test_push_clears_an_emptied_field_and_sets_the_base(self):
        e = _emp(office_phone="", country="IN", m365_sync={"base": {"office_phone": "949-555-0101"}})
        with mock.patch.object(sync.httpx, "patch", return_value=_Resp()) as patch:
            sync.push("tok", e, ["office_phone", "country"])
        body = patch.call_args.kwargs["json"]
        self.assertEqual(body, {"businessPhones": [], "country": "India"})
        self.assertEqual(e.m365_sync["base"]["office_phone"], "")
        self.assertEqual(e.m365_sync["base"]["country"], "IN")


class _Db:
    """The few session calls the photo and link passes make."""
    def __init__(self, removed=()):
        self.removed, self.added = list(removed), []

    def query(self, model):
        rows = self.removed if model.__name__ == "HrRemovedIdentity" else []
        return SimpleNamespace(all=lambda: rows)

    def add(self, row):
        self.added.append(row)

    def commit(self):
        pass

    def rollback(self):
        pass


class PhotoTests(unittest.TestCase):
    """A changed Microsoft photo replaces the Nexus one (12/28/2026)."""

    def _run(self, emp, tag, result="updated"):
        def pull(e, _token):
            if result == "updated":
                e.photo_url = "new"
            return result
        with mock.patch.object(sync, "_photo_tags", return_value={"g1": tag} if tag else {}), \
                mock.patch("routers.hr.pull_entra_photo", side_effect=pull) as p, \
                mock.patch("avatar_files.forget") as forget:
            sync.sync_photos(_Db(), "tok", [emp])
        return p.called, forget.called

    def test_no_photo_is_filled_and_a_changed_one_replaces_it(self):
        e = _emp(photo_url="")
        self.assertEqual(self._run(e, "t1"), (True, False))
        self.assertEqual((e.photo_url, e.m365_sync["photo"]), ("new", "t1"))
        e.photo_url = "old"
        self.assertEqual(self._run(e, "t1"), (False, False))   # nothing changed in Microsoft
        self.assertEqual(self._run(e, "t2"), (True, True))     # changed: new one in, old file gone
        self.assertEqual((e.photo_url, e.m365_sync["photo"]), ("new", "t2"))

    def test_a_picture_from_before_tags_is_kept_until_microsoft_changes(self):
        e = _emp(photo_url="mine")
        self.assertEqual(self._run(e, "t1"), (False, False))
        self.assertEqual((e.photo_url, e.m365_sync["photo"]), ("mine", "t1"))
        self.assertTrue(self._run(e, "t2")[0])

    def test_a_failed_copy_is_tried_again_and_no_photo_keeps_ours(self):
        e = _emp(photo_url="mine", m365_sync={"photo": "t1"})
        self._run(e, "t2", result="failed")
        self.assertEqual((e.photo_url, e.m365_sync["photo"]), ("mine", "t1"))
        self.assertEqual(self._run(e, ""), (False, False))
        self.assertEqual(e.photo_url, "mine")

    def test_a_contact_save_keeps_the_photo_tag(self):
        e = _emp(m365_sync={"photo": "t1"})
        sync.merge(e, _graph(city="Pune"))
        self.assertEqual(e.m365_sync["photo"], "t1")

    def test_tags_are_read_twenty_at_a_time(self):
        def post(url, headers=None, json=None, timeout=None):
            self.assertLessEqual(len(json["requests"]), 20)
            return SimpleNamespace(is_success=True, json=lambda: {"responses": [
                {"id": q["id"], "status": 404} if "/g3/" in q["url"] else
                {"id": q["id"], "status": 200, "body": {"@odata.mediaEtag": q["url"]}} for q in json["requests"]]})
        with mock.patch.object(sync.httpx, "post", side_effect=post):
            tags = sync._photo_tags("tok", [_emp(m365_id=f"g{i}") for i in range(45)])
        self.assertEqual((len(tags), tags["g44"], "g3" in tags), (44, "/users/g44/photo", False))


class LinkTests(unittest.TestCase):
    """People added after the last two-way sync get linked by themselves."""

    def _link(self, people, removed=(), **g):
        acct = {"id": "G9", "mail": "Denise@greensstorage.com", "givenName": "Denise", "surname": "G",
                "displayName": "Denise G", **g}
        return sync.link_new(_Db(removed), people, {"g9": acct})

    def _denise(self, **kw):
        return _emp(**{"id": "d", "m365_id": "", "work_email": "denise@greensstorage.com", **kw})

    def test_links_on_the_work_email(self):
        d = self._denise()
        self.assertEqual(self._link([d]), 1)
        self.assertEqual(d.m365_id, "G9")

    def test_never_links_when_unsure(self):
        gone = SimpleNamespace(m365_id="", work_email="denise@greensstorage.com")
        cases = {
            "two people share the email": ([self._denise(), self._denise(id="d2")], (), {}),
            "another person holds the account": ([self._denise(), _emp(m365_id="g9")], (), {}),
            "removed from Nexus": ([self._denise()], (gone,), {}),
            "offboarded": ([self._denise(status="offboarded")], (), {}),
            "shared mailbox": ([self._denise()], (), {"givenName": "", "surname": ""}),
            "outside domain": ([self._denise(work_email="d@gmail.com")], (), {"mail": "d@gmail.com"}),
        }
        for why, (people, removed, g) in cases.items():
            with self.subTest(why):
                self.assertEqual(self._link(people, removed, **g), 0)


class _Denied:
    is_success = False
    status_code = 403
    text = '{"error":{"code":"Authorization_RequestDenied","message":"Insufficient privileges to complete the operation."}}'


class AdminAccountTests(unittest.TestCase):
    """An account with an Entra admin role: Microsoft refuses an app's write of
    its phones (Graph's sensitive properties) and the whole PATCH with them -
    the rest is sent again without them (Neil, 12/23/2026)."""

    def _graph_for_admin(self, calls):
        def fake(url, headers=None, json=None, timeout=None):
            calls.append(dict(json))
            return _Denied() if set(json) & set(sync.ADMIN_LOCKED) else _Resp()
        return fake

    def test_the_rest_lands_and_the_phones_wait_with_the_reason(self):
        calls = []
        e = _emp(phone="949-555-0100", job_title="CEO", m365_sync={"base": {"phone": "", "job_title": ""}})
        with mock.patch.object(sync.httpx, "patch", side_effect=self._graph_for_admin(calls)):
            pushed = sync.push("tok", e, ["phone", "job_title"])
        self.assertEqual(pushed, ["jobTitle"])
        self.assertEqual(calls[-1], {"jobTitle": "CEO"})
        self.assertEqual(e.m365_sync["base"]["job_title"], "CEO")
        self.assertEqual(e.m365_sync["base"]["phone"], "")      # still waiting, so the next pull does not undo it
        self.assertEqual(e.m365_sync["error"], sync.ADMIN_LOCKED_NOTE)

    def test_only_phones_sends_nothing_twice(self):
        calls = []
        with mock.patch.object(sync.httpx, "patch", side_effect=self._graph_for_admin(calls)):
            left = sync.patch_user("tok", "g1", {"mobilePhone": "1"})
        self.assertEqual(left, ["mobilePhone"])
        self.assertEqual(len(calls), 1)

    def test_a_refusal_of_the_rest_still_raises(self):
        with mock.patch.object(sync.httpx, "patch", return_value=_Denied()):
            with self.assertRaises(RuntimeError):
                sync.patch_user("tok", "g1", {"mobilePhone": "1", "jobTitle": "CEO"})

    def test_a_save_reports_what_was_left_out(self):
        from routers import hr
        calls = []
        e = _emp(first_name="Neil", last_name="K", phone="949-555-0100", office_phone="949-555-0101",
                 job_title="CEO", department="", location="", employee_code="", employment_type="",
                 company="", start_date="")
        left = []
        with mock.patch.object(sync.httpx, "patch", side_effect=self._graph_for_admin(calls)):
            written = hr._graph_writeback("tok", e, None, left)
        self.assertEqual(left, ["mobilePhone", "businessPhones"])
        self.assertIn("jobTitle", written)
        self.assertNotIn("mobilePhone", written)
        self.assertNotIn("mobilePhone", calls[-1])


if __name__ == "__main__":
    unittest.main()
