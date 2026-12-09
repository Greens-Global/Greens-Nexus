"""Nexus Sign link tokens, verify tokens and access codes are sealed at rest
and looked up by hash (12/09/2026, sign_tokens.py, models listeners).

Run with: python -m pytest test_sign_tokens_sealed.py
"""
import os
import tempfile
import unittest

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

from fastapi import HTTPException  # noqa: E402
from sqlalchemy import text  # noqa: E402

import database  # noqa: E402
import models  # noqa: E402
import sealed_types  # noqa: E402
import sign_tokens  # noqa: E402
from routers import esign  # noqa: E402

TOKEN = "Tok_abcdefghijklmnopqrstuvwxyz0123456789ABC"
VERIFY = "Verify_abcdefghijklmnopqrstuvwx"


def _raw(db, sql, **kw):
    return db.execute(text(sql), kw).one()


class SignTokens(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        assert os.path.abspath(database.engine.url.database or "") == os.path.abspath(_tmp_db.name)
        models.Base.metadata.create_all(bind=database.engine)

    @classmethod
    def tearDownClass(cls):
        database.engine.dispose()
        try:
            os.remove(_tmp_db.name)
        except (FileNotFoundError, PermissionError):
            pass

    def setUp(self):
        self.db = database.SessionLocal()
        self.db.query(models.HrSignParty).delete()
        self.db.query(models.HrSignRequest).delete()
        self.db.query(models.NexusSetting).filter(models.NexusSetting.key == sign_tokens.MARK).delete()
        self.db.commit()

    def tearDown(self):
        self.db.close()

    def _envelope(self):
        self.db.add(models.HrSignRequest(id="r1", title="Offer", verify_token=VERIFY))
        self.db.add(models.HrSignParty(id="p1", request_id="r1", email="x@example.com", kind="external",
                                       token=TOKEN, access_code="4417"))
        self.db.commit()

    def test_stored_sealed_found_by_hash_and_read_back_plain(self):
        self._envelope()
        tok, h, code = _raw(self.db, "SELECT token, token_hash, access_code FROM hr_sign_parties WHERE id='p1'")
        self.assertTrue(tok.startswith("enc:") and code.startswith("enc:"))
        self.assertNotIn(TOKEN, tok)
        self.assertEqual(h, sealed_types.token_hash(TOKEN))
        vt, vh = _raw(self.db, "SELECT verify_token, verify_token_hash FROM hr_sign_requests WHERE id='r1'")
        self.assertTrue(vt.startswith("enc:"))
        self.assertEqual(vh, sealed_types.token_hash(VERIFY))
        self.db.expire_all()
        req, party = esign._party_by_token(self.db, TOKEN)
        self.assertEqual((req.id, party.id), ("r1", "p1"))
        self.assertEqual((party.token, party.access_code), (TOKEN, "4417"))   # party_link / Copy Link / the code
        self.assertEqual(sign_tokens.request_by_verify_token(self.db, VERIFY).id, "r1")
        self.assertEqual(req.verify_token, VERIFY)
        # the stored ciphertext is never a link
        with self.assertRaises(HTTPException):
            esign._party_by_token(self.db, tok)
        self.assertIsNone(sign_tokens.request_by_verify_token(self.db, vt))

    def test_reissued_link_moves_the_hash(self):
        self._envelope()
        p = self.db.get(models.HrSignParty, "p1")
        p.token = "New_" + TOKEN[4:]
        self.db.commit()
        self.assertIsNone(sign_tokens.party_by_token(self.db, TOKEN))     # the old link stops working
        self.assertEqual(sign_tokens.party_by_token(self.db, "New_" + TOKEN[4:]).id, "p1")

    def _legacy(self):
        self.db.execute(text("INSERT INTO hr_sign_requests (id, title, verify_token) VALUES ('r9', 'Old', :v)"),
                        {"v": VERIFY})
        self.db.execute(text("INSERT INTO hr_sign_parties (id, request_id, token, access_code, status) "
                             "VALUES ('p9', 'r9', :t, '7788', 'notified')"), {"t": TOKEN})
        self.db.commit()

    def test_legacy_plain_link_still_works_and_is_sealed_on_its_next_save(self):
        self._legacy()
        req, party = esign._party_by_token(self.db, TOKEN)
        self.assertEqual((party.id, party.access_code), ("p9", "7788"))
        self.assertEqual(sign_tokens.request_by_verify_token(self.db, VERIFY).id, "r9")
        party.status = "viewed"
        self.db.commit()
        tok, h, code = _raw(self.db, "SELECT token, token_hash, access_code FROM hr_sign_parties WHERE id='p9'")
        self.assertTrue(tok.startswith("enc:") and code.startswith("enc:"))
        self.assertEqual(h, sealed_types.token_hash(TOKEN))
        self.assertEqual(esign._party_by_token(self.db, TOKEN)[1].id, "p9")

    def test_backfill_seals_everything_once(self):
        self._legacy()
        self.assertEqual(sign_tokens.backfill(self.db), {"sealed": 2, "failed": 0})
        tok, h, code = _raw(self.db, "SELECT token, token_hash, access_code FROM hr_sign_parties WHERE id='p9'")
        self.assertTrue(tok.startswith("enc:") and code.startswith("enc:") and h)
        vt, vh = _raw(self.db, "SELECT verify_token, verify_token_hash FROM hr_sign_requests WHERE id='r9'")
        self.assertTrue(vt.startswith("enc:") and vh)
        self.assertIsNone(sign_tokens.backfill(self.db))
        self.db.query(models.NexusSetting).filter(models.NexusSetting.key == sign_tokens.MARK).delete()
        self.db.commit()
        self.assertEqual(sign_tokens.backfill(self.db), {"sealed": 0, "failed": 0})   # idempotent
        self.db.expire_all()
        self.assertEqual(esign._party_by_token(self.db, TOKEN)[1].access_code, "7788")
        self.assertEqual(sign_tokens.request_by_verify_token(self.db, VERIFY).verify_token, VERIFY)


if __name__ == "__main__":
    unittest.main()
