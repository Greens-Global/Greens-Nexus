"""verified_until: when a signer's verified code stops letting them sign.

The signing screen watches this so a signer who set the phone down is told
their session timed out before they press Finish (Neil, 12/10/2026)."""

import unittest
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest import mock

from services import sign_otp


class VerifiedUntilTest(unittest.TestCase):
    def test_no_verified_code_is_blank(self):
        with mock.patch.object(sign_otp, "verified_challenge", return_value=None):
            self.assertEqual(sign_otp.verified_until(None, SimpleNamespace(id=1)), "")

    def test_it_is_the_code_time_plus_the_window(self):
        at = datetime(2026, 12, 10, 18, 0, tzinfo=timezone.utc)
        row = SimpleNamespace(consumed_at=at.isoformat())
        with mock.patch.object(sign_otp, "verified_challenge", return_value=row):
            until = sign_otp.verified_until(None, SimpleNamespace(id=1))
        got = datetime.fromisoformat(until.replace("Z", "+00:00"))
        self.assertEqual(got, at + timedelta(seconds=sign_otp.VERIFY_TTL_SEC))


if __name__ == "__main__":
    unittest.main()
