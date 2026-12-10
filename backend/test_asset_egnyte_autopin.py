"""The one-time pass that connects properties to their Asset Management Egnyte
folder (asset_egnyte_autopin.py): site and street-line matches only, never a
vehicle / private / trashed / pinned asset, never an ambiguous pair; a pin
stamps the row, logs it, and the mark stops it running twice.

Throwaway sqlite file; Egnyte is a stub, never called.
Run with: python -m pytest test_asset_egnyte_autopin.py   (one file per process)
"""
import json
import os
import tempfile
import unittest

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"
for _v in ("EGNYTE_PROPERTIES_ROOTS", "EGNYTE_PROPERTIES_ROOT", "EGNYTE_CREATE_ROOT"):
    os.environ.pop(_v, None)

import database  # noqa: E402
import models  # noqa: E402
import asset_egnyte_autopin as A  # noqa: E402

ROOT = "/Shared/--Asset Management"
# The live root's folder names (12/09/2026).
NAMES = ["#Template", "01 - GS Temecula", "02 - GS Valley Center", "03 - GS Murrieta", "04 - GS Escondido",
         "05 - GS Fairfield", "1 Calle Boveda", "26382 Palisades Dr", "31850 Paseo Navarra", "51 - GS Austin",
         "910 S. El Camino Real", "918 S. El Camino Real", "Greens Heritage (Menifee)"]
FOLDERS = [{"name": n, "path": f"{ROOT}/{n}"} for n in NAMES]


def _asset(id, name, address="", asset_type="", **payload):
    return models.PropertyAsset(id=id, name=name, asset_type=asset_type, updated_at="2026-12-01T00:00:00+00:00",
                                payload={"name": name, "address": address, **payload})


class AutopinTest(unittest.TestCase):
    def setUp(self):
        models.Base.metadata.drop_all(bind=database.engine)
        models.Base.metadata.create_all(bind=database.engine)
        self.db = database.SessionLocal()
        self.db.add(models.PropertyWorkspaceMeta(id=1))
        self.db.add_all([
            _asset("temecula", "Greens Storage, Temecula", "47355 Rainbow Canyon Road"),
            _asset("vc-south", "Greens Storage, Valley Center (South)", "28407 Lizard Rocks Road"),
            _asset("austin", "Greens Storage, Austin", "8023 West Parmer Lane"),
            _asset("medi", "San Clemente Medi-Center", "910 S El Camino Real"),
            _asset("menifee", "Greens Storage, Menifee"),                      # no folder by its name
            _asset("murrieta", "Greens Storage, Murrieta", egnyteFolder="/Shared/#Entities/X/Properties"),
            _asset("residence", "RJK + DRK Residence", "26382 Palisades Dr, Capistrano Beach", private=True),
            _asset("toyota", "Toyota Corolla Hybrid", "26382 Palisades Drive", asset_type="Vehicle"),
            _asset("fairfield", "Greens Storage, Fairfield", deleted=True),
            _asset("nav-a", "Office A", "31850 Paseo Navarra"),                # two assets, one folder
            _asset("nav-b", "Office B", "31850 Paseo Navarra, San Juan Capistrano"),
        ])
        self.db.commit()

    def tearDown(self):
        self.db.close()

    def run_pass(self):
        return A.apply_once(self.db, list_folder=lambda root: {"folders": FOLDERS if root == ROOT else []})

    def test_pins_only_unambiguous_matches(self):
        got = self.run_pass()
        self.assertEqual(got, {
            "temecula": f"{ROOT}/01 - GS Temecula",
            "vc-south": f"{ROOT}/02 - GS Valley Center",
            "austin": f"{ROOT}/51 - GS Austin",
            "medi": f"{ROOT}/910 S. El Camino Real",
        })
        self.db.expire_all()
        self.assertEqual(self.db.get(models.PropertyAsset, "murrieta").payload["egnyteFolder"], "/Shared/#Entities/X/Properties")
        for aid in ("menifee", "residence", "toyota", "fairfield", "nav-a", "nav-b"):
            self.assertFalse(self.db.get(models.PropertyAsset, aid).payload.get("egnyteFolder"), aid)

    def test_pin_stamps_row_and_logs(self):
        self.run_pass()
        self.db.expire_all()
        row = self.db.get(models.PropertyAsset, "austin")
        self.assertNotEqual(row.updated_at, "2026-12-01T00:00:00+00:00")   # an open tab re-pulls
        self.assertEqual(row.updated_by, "Nexus")
        logs = self.db.query(models.PropertyActivityLog).filter_by(property_id="austin").all()
        self.assertEqual(len(logs), 1)
        self.assertEqual(logs[0].payload["id"], logs[0].id)
        self.assertEqual(logs[0].payload["changes"][0]["to"], f"{ROOT}/51 - GS Austin")
        self.assertTrue(self.db.get(models.PropertyWorkspaceMeta, 1).ts)

    def test_runs_once(self):
        self.run_pass()
        self.assertEqual(len(json.loads(self.db.get(models.NexusSetting, A.MARK).value)), 4)
        self.assertIsNone(self.run_pass())

    def test_egnyte_down_leaves_no_mark(self):
        def boom(root):
            raise RuntimeError("Egnyte did not answer")
        self.assertIsNone(A.apply_once(self.db, list_folder=boom))
        self.assertIsNone(self.db.get(models.NexusSetting, A.MARK))
        self.assertEqual(len(self.run_pass()), 4)                         # tries again later


if __name__ == "__main__":
    unittest.main()
