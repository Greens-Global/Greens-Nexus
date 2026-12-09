"""secret_box key rotation and derived signing keys (12/09/2026).

- MultiFernet: NEXUS_VAULT_KEYS (newest first) plus NEXUS_VAULT_KEY decrypt;
  the newest encrypts. A value written under the old key still opens.
- Signer: new MACs are made on a key derived per purpose (HKDF), never the
  raw vault key; a link / hash made with the raw key before this change still
  verifies, and so does one made under a key rotated out.

secret_box decides at import time, so each case runs in a fresh interpreter.
Run with: python -m pytest test_secret_box_rotation.py
"""
import json
import os
import subprocess
import sys
import tempfile
import unittest

from cryptography.fernet import Fernet

HERE = os.path.dirname(os.path.abspath(__file__))
OLD, NEW = Fernet.generate_key().decode(), Fernet.generate_key().decode()


def _run(code: str, *, key: str = "", keys: str = "") -> dict:
    env = {k: v for k, v in os.environ.items()
           if k not in ("WEBSITE_SITE_NAME", "NEXUS_VAULT_KEY", "NEXUS_VAULT_KEYS")}
    db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
    db.close()
    env["DATABASE_URL"] = f"sqlite:///{db.name}"
    if key:
        env["NEXUS_VAULT_KEY"] = key
    if keys:
        env["NEXUS_VAULT_KEYS"] = keys
    try:
        r = subprocess.run([sys.executable, "-c", "import json, secret_box as sb\nout = {}\n" + code
                            + "\nprint('OUT' + json.dumps(out))"],
                           cwd=HERE, env=env, capture_output=True, text=True, timeout=120)
    finally:
        os.remove(db.name)
    line = next((ln for ln in r.stdout.splitlines() if ln.startswith("OUT")), None)
    assert line, r.stdout + r.stderr
    return json.loads(line[3:])


class Rotation(unittest.TestCase):
    def test_old_values_open_after_rotation_and_new_ones_use_the_newest(self):
        old = _run("out['t'] = sb.encrypt('gate 7731')", key=OLD)["t"]
        for env in ({"keys": f"{NEW},{OLD}"}, {"keys": NEW, "key": OLD}):
            got = _run(f"out['p'] = sb.decrypt({old!r}); out['n'] = sb.encrypt('fresh')", **env)
            self.assertEqual(got["p"], "gate 7731")
            # the newest key encrypts: a NEW-only process opens it, an OLD-only one cannot
            self.assertEqual(_run(f"out['p'] = sb.decrypt({got['n']!r})", key=NEW)["p"], "fresh")
            self.assertEqual(_run(f"""
try:
    sb.decrypt({got['n']!r}); out['p'] = 'opened'
except ValueError:
    out['p'] = 'refused'""", key=OLD)["p"], "refused")

    def test_signer_derives_and_still_verifies_the_raw_key(self):
        got = _run("""
import hmac, hashlib
s = sb.Signer('purpose-a', 'dev')
raw = sb.signing_secret('dev')
legacy = hmac.new(raw, b'msg', hashlib.sha256).digest()
out['new_is_not_raw'] = s.mac(b'msg') != legacy
out['legacy_ok'] = s.verify(b'msg', legacy[:16], 16)
out['new_ok'] = s.verify(b'msg', s.mac(b'msg')[:16], 16)
out['other_purpose'] = sb.Signer('purpose-b', 'dev').verify(b'msg', s.mac(b'msg')[:16], 16)
out['forged'] = s.verify(b'msg', b'0' * 16, 16)
out['hex_legacy'] = s.verify_hex(b'msg', legacy.hex()[:8], 8)
out['new_mac'] = s.mac(b'msg').hex()
""", key=OLD)
        self.assertTrue(got["new_is_not_raw"] and got["legacy_ok"] and got["new_ok"] and got["hex_legacy"])
        self.assertFalse(got["other_purpose"] or got["forged"])
        # rotated out: a MAC made on the OLD key's derived key still verifies under NEW,OLD
        again = _run(f"out['ok'] = sb.Signer('purpose-a', 'dev').verify_hex(b'msg', {got['new_mac']!r})",
                     keys=f"{NEW},{OLD}")
        self.assertTrue(again["ok"])

    def test_links_and_hashes_made_before_still_work(self):
        got = _run("""
import hmac, hashlib, base64, json as _j, time
raw = sb.signing_secret('x')
def b64(b): return base64.urlsafe_b64encode(b).rstrip(b'=').decode()
import task_mail_actions as tma
payload = _j.dumps({'t': 'task-1', 'r': 'a@greensglobal.com', 'e': int(time.time()) + 60}, separators=(',', ':')).encode()
legacy = f"{b64(payload)}.{b64(hmac.new(raw, tma._CONTEXT + payload, hashlib.sha256).digest()[:16])}"
out['task_legacy'] = (tma.verify_token(legacy) or {}).get('task_id')
out['task_new'] = (tma.verify_token(tma.sign_token('task-1', 'a@greensglobal.com')) or {}).get('task_id')
import briefing_mail_actions as bma
payload = _j.dumps({'k': 'pto', 'id': 'r1', 'a': 'approve', 'r': 'a@greensglobal.com', 'e': int(time.time()) + 60}, separators=(',', ':')).encode()
legacy = f"{b64(payload)}.{b64(hmac.new(raw, bma._CONTEXT + payload, hashlib.sha256).digest()[:16])}"
out['brief_legacy'] = (bma.verify_token(legacy) or {}).get('id')
out['brief_new'] = (bma.verify_token(bma.sign_token('pto', 'r1', 'approve', 'a@greensglobal.com')) or {}).get('id')
from routers import shift_ical
p = _j.dumps({'e': 'a@greensglobal.com', 's': 'salt'}, separators=(',', ':')).encode()
legacy = b64(p + hmac.new(raw, shift_ical._CONTEXT + p, hashlib.sha256).digest()[:16])
out['ical_legacy'] = (shift_ical.parse_token(legacy) or {}).get('email')
out['ical_new'] = (shift_ical.parse_token(shift_ical.make_token('a@greensglobal.com', 'salt')) or {}).get('email')
from routers import unit_map
legacy_key = b64(hmac.new(raw, unit_map._KEY_CONTEXT + b'pid-1', hashlib.sha256).digest()[:unit_map._KEY_LEN])
out['facility_legacy'] = unit_map.check_facility_key('pid-1', legacy_key)
out['facility_new'] = unit_map.check_facility_key('pid-1', unit_map.facility_key('pid-1'))
out['facility_other'] = unit_map.check_facility_key('pid-2', legacy_key)
out['facility_new_differs'] = unit_map.facility_key('pid-1') != legacy_key
import ticket_inbound_parse as tip, task_inbound_parse as tkp
hexid = 'ab' * 16
legacy = 't' + hexid + '.' + hmac.new(raw, f'ticket:{hexid}'.encode(), hashlib.sha256).hexdigest()[:8]
out['ticket_legacy'] = tip.ticket_id_from_recipients('support@greensglobal.com', [f'support+{legacy}@greensglobal.com'])
out['ticket_new'] = tip.ticket_id_from_recipients('support@greensglobal.com', [tip.reply_address('support@greensglobal.com', hexid)])
legacy = hexid + '.' + hmac.new(raw, hexid.encode(), hashlib.sha256).hexdigest()[:8]
out['task_reply_legacy'] = tkp.task_id_from_recipients('tasks@greensglobal.com', [f'tasks+{legacy}@greensglobal.com'])
out['task_reply_new'] = tkp.task_id_from_recipients('tasks@greensglobal.com', [tkp.reply_address('tasks@greensglobal.com', hexid)])
import cubby_sync
legacy_hash = hmac.new(raw, b'7731', hashlib.sha256).hexdigest()
out['gate_hashes'] = cubby_sync.gate_code_hashes('7731')
out['gate_legacy_found'] = legacy_hash in cubby_sync.gate_code_hashes(' 7731 ')
out['gate_current_first'] = cubby_sync.gate_code_hashes('7731')[0] == cubby_sync.gate_code_hash('7731')
out['gate_new_differs'] = cubby_sync.gate_code_hash('7731') != legacy_hash
""", key=OLD)
        self.assertEqual((got["task_legacy"], got["task_new"]), ("task-1", "task-1"))
        self.assertEqual((got["brief_legacy"], got["brief_new"]), ("r1", "r1"))
        self.assertEqual((got["ical_legacy"], got["ical_new"]), ("a@greensglobal.com", "a@greensglobal.com"))
        self.assertTrue(got["facility_legacy"] and got["facility_new"] and got["facility_new_differs"])
        self.assertFalse(got["facility_other"])
        uid = "abababab-abab-abab-abab-abababababab"
        self.assertEqual((got["ticket_legacy"], got["ticket_new"]), (uid, uid))
        self.assertEqual((got["task_reply_legacy"], got["task_reply_new"]), (uid, uid))
        self.assertTrue(got["gate_legacy_found"] and got["gate_current_first"] and got["gate_new_differs"])


if __name__ == "__main__":
    unittest.main()
