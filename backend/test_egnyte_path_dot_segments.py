"""An Egnyte path with a '.' or '..' segment is refused before any call
(12/02/2026). httpx resolves dot segments before it sends, so
'<my folder>/../<another person>/file.pdf' passed My Documents' "is it in my
folder" check and then read the other folder.

Runs against its own throwaway SQLite database:
    python -m pytest test_egnyte_path_dot_segments.py -q
"""
import os
import tempfile
import unittest
from unittest import mock

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

import egnyte_wiring as wiring  # noqa: E402
from routers import myhr  # noqa: E402
from services import egnyte as svc  # noqa: E402

MINE = "/Shared/Human Resources/Employees/Ana Lopez"


class DotSegments(unittest.TestCase):
    def test_a_dot_segment_is_refused_however_it_is_written(self):
        for bad in (f"{MINE}/../Bo Chen/Offer.pdf", f"{MINE}/Offer/../Confidential/Review.pdf",
                    f"{MINE}/./Offer.pdf", "/Shared/..", f"{MINE}\\..\\Bo Chen\\Offer.pdf"):
            with self.assertRaises(svc.EgnyteError) as e:
                svc._url_path(bad)
            self.assertEqual(e.exception.status, 403, bad)

    def test_real_names_with_dots_still_pass(self):
        self.assertEqual(svc._url_path("/Shared/#Entities/v1..2 final.pdf"), "/Shared/%23Entities/v1..2%20final.pdf")
        self.assertEqual(svc._url_path("/Shared/..hidden/.env.txt"), "/Shared/..hidden/.env.txt")

    def test_no_request_leaves_for_a_refused_path(self):
        with mock.patch.object(svc, "_send") as send:
            for call in (svc.read_file, svc.list_folder, svc.delete_item):
                with self.assertRaises(svc.EgnyteError):
                    call(f"{MINE}/../Bo Chen/Offer.pdf")
        send.assert_not_called()

    def test_a_move_or_copy_destination_is_checked_too(self):
        # The destination travels in the request body, and a new name may hide
        # the '..' behind backslashes ("x\..\..\Private\y.pdf").
        dest = "/Shared/ok/x\\..\\..\\Private\\y.pdf"
        with mock.patch.object(svc, "_send") as send:
            for call in (svc.move_item, svc.copy_item):
                with self.assertRaises(svc.EgnyteError) as e:
                    call("/Shared/a/f.pdf", dest)
                self.assertEqual(e.exception.status, 403)
        send.assert_not_called()

    def test_my_documents_cannot_reach_another_folder(self):
        # The Employee Handbook check (12/02/2026) reads its folder setting
        # first; with none saved the person's own folder rule decides.
        me = mock.Mock()
        with mock.patch.object(svc, "configured", return_value=True), \
                mock.patch.object(myhr, "_me", return_value=me), \
                mock.patch.object(wiring, "resolve_person_folder", return_value={"folder": MINE}), \
                mock.patch.object(svc, "_send") as send:
            for bad in (f"{MINE}/../Bo Chen/Offer.pdf", f"{MINE}/Offer/../Confidential/Review.pdf"):
                with self.assertRaises(svc.EgnyteError) as e:
                    myhr.my_egnyte_document_file(path=bad, inline=False, user={"email": "ana@greensglobal.com"}, db=_no_settings_db())
                self.assertEqual(e.exception.status, 403)
        send.assert_not_called()


def _no_settings_db():
    """A session stand-in with no settings saved (scoped_settings keeps its
    cache in db.info and reads rows with db.get)."""
    db = mock.Mock()
    db.info = {}
    db.get.return_value = None
    return db


if __name__ == "__main__":
    unittest.main()
