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
import employee_handbook  # noqa: E402
from fastapi import HTTPException  # noqa: E402
from routers import myhr  # noqa: E402
from services import egnyte as svc  # noqa: E402

MINE = "/Shared/Human Resources/Employees/Ana Lopez"
HANDBOOK = "/Shared/Human Resources/Employee Handbook"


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
        # The route also reads the Employee Handbook's folder (12/02/2026), so
        # it is tried with no handbook for this person and with one: neither
        # door lets a '..' through.
        me = mock.Mock()
        bad_paths = (f"{MINE}/../Bo Chen/Offer.pdf", f"{MINE}/Offer/../Confidential/Review.pdf",
                     f"{HANDBOOK}/../Bo Chen/Offer.pdf")
        for handbook in ("", HANDBOOK):
            with mock.patch.object(svc, "configured", return_value=True), \
                    mock.patch.object(myhr, "_me", return_value=me), \
                    mock.patch.object(employee_handbook, "folder_for", return_value=handbook), \
                    mock.patch.object(wiring, "resolve_person_folder", return_value={"folder": MINE}), \
                    mock.patch.object(svc, "_send") as send:
                for bad in bad_paths:
                    with self.assertRaises((svc.EgnyteError, HTTPException)) as e:
                        myhr.my_egnyte_document_file(path=bad, inline=False, user={"email": "ana@greensglobal.com"}, db=mock.Mock(info={}))
                    status = getattr(e.exception, "status", None) or e.exception.status_code
                    self.assertEqual(status, 403, (handbook, bad))
            send.assert_not_called()

    def test_a_handbook_file_still_opens(self):
        # The case above runs the handbook branch, not just the person's folder.
        with mock.patch.object(svc, "configured", return_value=True), \
                mock.patch.object(myhr, "_me", return_value=mock.Mock()), \
                mock.patch.object(employee_handbook, "folder_for", return_value=HANDBOOK), \
                mock.patch.object(wiring, "resolve_person_folder", return_value={"folder": MINE}), \
                mock.patch.object(svc, "read_file", return_value=b"%PDF-1.7") as read:
            res = myhr.my_egnyte_document_file(path=f"{HANDBOOK}/Handbook.pdf", inline=False,
                                               user={"email": "ana@greensglobal.com"}, db=mock.Mock(info={}))
        self.assertEqual(res.status_code, 200)
        read.assert_called_once_with(f"{HANDBOOK}/Handbook.pdf")


if __name__ == "__main__":
    unittest.main()
