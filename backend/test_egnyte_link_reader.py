"""An Egnyte web address pasted in a folder box is read in every form Egnyte's
web gives (Neil, 12/02/2026: "when we copy the url from egnyte web it's not
working. Make it work with the standard Egnyte web url (it has "%") in the
URLs"). One reader, services/egnyte.link_path, behind every saved folder.

Runs against its own throwaway SQLite database:
    python -m pytest test_egnyte_link_reader.py -q
"""
import os
import tempfile
import unittest
from unittest import mock

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

from fastapi import HTTPException  # noqa: E402

from routers import accounting_mre  # noqa: E402
from routers.accounting_loans import egnyte_folder  # noqa: E402
from services import egnyte as svc  # noqa: E402

BASE = "https://greensglobal.egnyte.com/app/index.do"
FOLDER = "/Shared/#Entities/31850 Paseo Navarra"


class LinkPath(unittest.TestCase):
    def test_the_address_bar_form_with_percent_codes(self):
        self.assertEqual(svc.link_path(f"{BASE}#storage/files/1/Shared/%23Entities/31850%20Paseo%20Navarra"), FOLDER)
        self.assertEqual(svc.link_path(f"{BASE}#storage/files/1/Shared/%23Entities/A%26B%2C%20LLC%20%2850%25%29"), "/Shared/#Entities/A&B, LLC (50%)")

    def test_the_hash_written_as_a_percent_code(self):
        self.assertEqual(svc.link_path(f"{BASE}%23storage/files/1/Shared/%23Entities/31850%20Paseo%20Navarra"), FOLDER)

    def test_a_plain_path_and_a_folder_number_link_are_not_addresses_with_a_path(self):
        self.assertIsNone(svc.link_path(FOLDER))
        self.assertIsNone(svc.link_path("https://greensglobal.egnyte.com/navigate/folder/8b7ec80c-767a-4ec0-a1ae-e47f2e7791e5"))
        self.assertEqual(svc.link_id("https://greensglobal.egnyte.com/navigate/folder/8B7EC80C-767a-4ec0-a1ae-e47f2e7791e5"),
                         ("folder", "8b7ec80c-767a-4ec0-a1ae-e47f2e7791e5"))
        self.assertIsNone(svc.link_id(FOLDER))


class SavedFolder(unittest.TestCase):
    def setUp(self):
        patch = mock.patch.dict(os.environ, {"EGNYTE_DOMAIN": "greensglobal"})
        patch.start()
        self.addCleanup(patch.stop)

    def test_every_form_of_address_saves_the_folder(self):
        for pasted in (
            f"{BASE}#storage/files/1/Shared/%23Entities/31850%20Paseo%20Navarra",
            f"{BASE}#storage/files/1/Shared/%23Entities/31850%20Paseo%20Navarra/",
            f"{BASE}%23storage/files/1/Shared/%23Entities/31850%20Paseo%20Navarra",
            "greensglobal.egnyte.com/app/index.do#storage/files/1/Shared/%23Entities/31850%20Paseo%20Navarra",
            "HTTPS://GreensGlobal.egnyte.com/app/index.do#storage/files/1/Shared/%23Entities/31850%20Paseo%20Navarra",
            FOLDER, FOLDER + "/", "Shared/#Entities/31850 Paseo Navarra",
        ):
            self.assertEqual(egnyte_folder(pasted), FOLDER, pasted)

    def test_another_company_or_a_link_with_no_folder_is_refused_in_words(self):
        with self.assertRaises(HTTPException) as e:
            egnyte_folder("https://someoneelse.egnyte.com/app/index.do#storage/files/1/Shared/x")
        self.assertEqual(e.exception.status_code, 400)
        self.assertIn("company Egnyte", e.exception.detail)
        with self.assertRaises(HTTPException) as e:
            egnyte_folder("https://greensglobal.egnyte.com/navigate/folder/8b7ec80c-767a-4ec0-a1ae-e47f2e7791e5")
        self.assertIn("not a folder", e.exception.detail)
        with self.assertRaises(HTTPException):
            egnyte_folder("/Documents/x")

    def test_an_mre_line_saves_the_folder_from_a_pasted_address(self):
        body = dict(entityCode="30003-01", vendorId="V1", expenseAccounts=["62100"], category="utilities", frequency="monthly")
        clean = accounting_mre._clean(accounting_mre.LineBody(**body, egnyteFolder=f"{BASE}%23storage/files/1/Shared/%23Entities/31850%20Paseo%20Navarra"))
        self.assertEqual(clean["egnyte_folder"], FOLDER)

    def test_a_pinned_property_folder_reads_the_same_address(self):
        with mock.patch.object(svc, "pin_roots", return_value=["/Shared/#Entities"]):
            self.assertEqual(svc.normalize_pinned_folder(f"{BASE}%23storage/files/1/Shared/%23Entities/31850%20Paseo%20Navarra"), FOLDER)
            self.assertEqual(svc.normalize_pinned_folder(f"{BASE}#storage/files/1/Shared/%23Entities/31850%20Paseo%20Navarra"), FOLDER)


class FolderById(unittest.TestCase):
    def test_reads_the_path_egnyte_gives_and_refuses_a_bad_id_before_any_call(self):
        resp = mock.Mock(status_code=200)
        resp.json.return_value = {"path": "/Shared/#Entities", "name": "#Entities", "folder_id": "8b7ec80c-767a-4ec0-a1ae-e47f2e7791e5"}
        with mock.patch.dict(os.environ, {"EGNYTE_DOMAIN": "greensglobal"}), mock.patch.object(svc, "_send", return_value=resp) as send:
            out = svc.folder_by_id("8B7EC80C-767a-4ec0-a1ae-e47f2e7791e5", token="t")
            self.assertEqual(out, {"path": "/Shared/#Entities", "name": "#Entities"})
            self.assertTrue(send.call_args.args[1].endswith("/pubapi/v1/fs/ids/folder/8b7ec80c-767a-4ec0-a1ae-e47f2e7791e5"))
            send.reset_mock()
            with self.assertRaises(svc.EgnyteError):
                svc.folder_by_id("../../x", token="t")
            send.assert_not_called()


if __name__ == "__main__":
    unittest.main()
