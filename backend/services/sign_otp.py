"""Nexus Sign one-time codes - mandatory second factor on every signature.

Why this is its own module rather than more columns on HrSignParty: the code
is evidence, and evidence needs a row with its own lifetime. A party that
re-opens a link a week later gets a NEW challenge; the old one stays, spent,
with the channel and the moment it was accepted. The certificate reads those
rows, so "verified by a one-time code sent to j•••@example.com at 09:22" is a
statement backed by a record rather than by a boolean nobody can audit.

Scope is (party, envelope), never the person. An external signer has no Nexus
account to key on, and a code minted for one envelope must never open another
- so party_id IS the scope, unlike CredVault's email-keyed vault_otp_challenges
(routers/credvault.py), which this deliberately does not share a table with.

The plaintext code is never stored. `code_hash` is sha256("challenge_id:code"),
salted with an id the requester never learns, so the table alone is not
brute-forceable against a six-digit space.

Delivery reuses the two clients this codebase already has - graph_mail for
email, sentdm for SMS - so there is exactly one place each is configured.
"""
import hashlib
import os
import re
import secrets
import uuid
from datetime import datetime, timedelta, timezone
from urllib.parse import quote

from fastapi import HTTPException
from sqlalchemy import func
from sqlalchemy.orm import Session

import graph_mail
import sentdm
from models import HrSignOtpChallenge

CODE_TTL_SEC = 600            # 10 minutes to type it in
MAX_ATTEMPTS = 5              # wrong tries per challenge before it is burned
RESEND_COOLDOWN_SEC = 30
# How long a verified code authorizes the signature it was minted for. Long
# enough to read a six-page packet and fill eight fields; short enough that a
# machine left open in a lobby does not stay able to sign all afternoon.
VERIFY_TTL_SEC = 1800

_ON_AZURE = bool(os.getenv("WEBSITE_SITE_NAME"))


def _api_base() -> str:
    """This API's own public origin - where the copy page lives."""
    for var in ("NEXUS_API_URL", "NEXUS_API_BASE"):
        val = os.getenv(var, "").strip().rstrip("/")
        if val:
            return val
    host = os.getenv("WEBSITE_HOSTNAME", "").strip()
    return f"https://{host}" if host else "http://localhost:8000"


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _iso(dt: datetime) -> str:
    return dt.isoformat()


def _parse(s: str) -> datetime | None:
    try:
        return datetime.fromisoformat(s)
    except (TypeError, ValueError):
        return None


def _gen_code() -> str:
    return f"{secrets.randbelow(1000000):06d}"


def _hash_code(challenge_id: str, code: str) -> str:
    return hashlib.sha256(f"{challenge_id}:{code}".encode()).hexdigest()


def mask_email(email: str) -> str:
    if "@" not in (email or ""):
        return "••••"
    user, dom = email.split("@", 1)
    return (user[:1] + "•" * max(2, len(user) - 1)) + "@" + dom


def mask_phone(phone: str) -> str:
    digits = re.sub(r"\D", "", phone or "")
    return "•••• " + digits[-4:] if len(digits) >= 4 else "••••"


def channels_for(party) -> list[dict]:
    """What this signer may choose between. Email is always present - it is the
    address the envelope was sent to. SMS appears only when the SENDER supplied
    a number: Nexus never looks one up, because a guessed number would deliver
    a signing credential to a stranger."""
    out = []
    if (party.email or "").strip():
        out.append({"channel": "email", "masked": mask_email(party.email)})
    if sentdm.normalize_phone(party.phone or ""):
        out.append({"channel": "sms", "masked": mask_phone(party.phone)})
    return out


# ── delivery ─────────────────────────────────────────────────────────────────
# Both senders return the code when they ran the DEV STUB instead of really
# sending (no Graph creds / no sent.dm key on a laptop), so local testing works
# without a live mail or SMS account. On a DEPLOYED api they fail closed - a
# signature must never be authorized by a code that was only ever printed to a
# log.

def copy_code_url(code: str) -> str:
    """Link behind the Copy button in the email.

    An email client cannot copy anything: every one of them strips JavaScript,
    so a button in the message body can never reach the clipboard (Sagar,
    Sep 22 2026 asked for a copy icon - this is the only shape that works).
    The link opens a one-screen page on this API that does the copying.

    The code rides in the URL FRAGMENT, never the query string: fragments are
    not sent to the server, so the code stays out of access logs, proxies and
    the Referer header, exactly as it does today.
    """
    return f"{_api_base()}/esign/public/copy-code#{quote(code)}"


def _otp_email_html(code: str, title: str, sender_name: str) -> str:
    from html import escape
    copy_url = copy_code_url(code)
    return f"""<div style="font-family:Inter,Segoe UI,Arial,sans-serif;background:#f3f4f6;padding:28px 12px">
  <table style="max-width:520px;margin:0 auto;background:#ffffff;border-radius:14px;overflow:hidden;border-collapse:collapse;width:100%">
    <tr><td style="background:#14532d;padding:24px 34px">
      <div style="color:#ffffff;font-size:19px;font-weight:800">Nexus Sign</div>
      <div style="color:#bbf7d0;font-size:12.5px;margin-top:4px">Verification Code</div>
    </td></tr>
    <tr><td style="padding:26px 34px">
      <p style="margin:0 0 16px;font-size:14px;color:#374151;line-height:1.6">
        Use this code to verify your identity and sign
        <strong>{escape(title)}</strong>{(' from ' + escape(sender_name)) if sender_name else ''}.</p>
      <table role="presentation" style="border-collapse:collapse;width:100%;margin:0 0 10px">
        <tr><td style="background:#f9fafb;border:1px solid #e5e7eb;border-radius:12px;padding:12px 10px 12px 18px">
          <table role="presentation" style="border-collapse:collapse;width:100%">
            <tr>
              <td style="font-family:Consolas,Menlo,Courier New,monospace;font-size:30px;font-weight:800;letter-spacing:7px;color:#111827">{escape(code)}</td>
              <td align="right" style="white-space:nowrap">
                <a href="{escape(copy_url)}" style="display:inline-block;background:#ffffff;border:1px solid #d1d5db;border-radius:8px;padding:7px 12px;font-size:12.5px;font-weight:700;color:#14532d;text-decoration:none">&#128203; Copy</a>
              </td>
            </tr>
          </table>
        </td></tr>
      </table>
      <p style="margin:0 0 18px;font-size:11.5px;color:#9ca3af;line-height:1.5">
        Copy opens a page that puts the code on your clipboard. You can also select the code above and copy it.</p>
      <p style="margin:0;font-size:12.5px;color:#6b7280;line-height:1.6">
        This code expires in 10 minutes and can be used once.
        If you were not expecting it, you can ignore this email - nothing is signed without it.</p>
    </td></tr>
    <tr><td style="background:#f9fafb;border-top:1px solid #e5e7eb;padding:14px 34px;font-size:11.5px;color:#6b7280;line-height:1.5">
      This is an automated message. Please do not reply.
    </td></tr>
  </table>
</div>"""


# The page copy_code_url() points at. Self-contained on purpose: it is opened
# from a phone's mail app on whatever connection that phone has, and it must
# not depend on the SPA bundle, a font or an icon loading first.
COPY_CODE_PAGE = """<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>Copy Your Code</title>
<style>
  *{box-sizing:border-box}
  body{margin:0;background:#f3f4f6;font-family:Inter,Segoe UI,Arial,sans-serif;
       display:flex;align-items:center;justify-content:center;min-height:100vh;padding:20px}
  .card{background:#fff;border-radius:16px;max-width:380px;width:100%;overflow:hidden;
        box-shadow:0 10px 30px rgba(0,0,0,.08)}
  .head{background:#14532d;color:#fff;padding:18px 24px;font-size:17px;font-weight:800}
  .head span{display:block;color:#bbf7d0;font-size:12px;font-weight:600;margin-top:3px}
  .body{padding:24px}
  .code{font-family:Consolas,Menlo,monospace;font-size:34px;font-weight:800;letter-spacing:8px;
        color:#111827;text-align:center;background:#f9fafb;border:1px solid #e5e7eb;
        border-radius:12px;padding:16px 10px;user-select:all;-webkit-user-select:all}
  button{width:100%;margin-top:14px;padding:13px;border:0;border-radius:10px;background:#14532d;
         color:#fff;font-size:14px;font-weight:700;cursor:pointer;font-family:inherit}
  button.done{background:#15803d}
  p{margin:12px 0 0;font-size:12.5px;color:#6b7280;line-height:1.6;text-align:center}
</style></head>
<body>
  <div class="card">
    <div class="head">Nexus Sign<span>Verification Code</span></div>
    <div class="body">
      <div class="code" id="code">------</div>
      <button id="btn" type="button">Copy Code</button>
      <p id="hint">Tap Copy Code, then paste it on the signing page.</p>
    </div>
  </div>
<script>
(function(){
  var raw = (location.hash || '').slice(1);
  try { raw = decodeURIComponent(raw); } catch (e) {}
  var code = raw.replace(/[^0-9A-Za-z-]/g, '').slice(0, 12);
  var el = document.getElementById('code'), btn = document.getElementById('btn'),
      hint = document.getElementById('hint');
  if (!code) {
    el.textContent = '------';
    btn.style.display = 'none';
    hint.textContent = 'This link is missing the code. Go back to the email and copy the code from there.';
    return;
  }
  el.textContent = code;
  function copy() {
    var done = function () {
      btn.textContent = 'Copied';
      btn.className = 'done';
      hint.textContent = 'The code is on your clipboard. Paste it on the signing page - it expires in 10 minutes.';
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(code).then(done, function () {});
      return;
    }
    // Older mobile Safari and in-app browsers: select the code so one long
    // press is all that is left to do.
    var r = document.createRange();
    r.selectNodeContents(el);
    var s = window.getSelection(); s.removeAllRanges(); s.addRange(r);
    try { if (document.execCommand('copy')) done(); } catch (e) {}
  }
  btn.addEventListener('click', copy);
  copy();   // browsers that allow it copy on open; the rest still have the button
})();
</script>
</body></html>"""

def _send_email(to_email: str, code: str, title: str, sender_name: str) -> str:
    if graph_mail.graph_configured():
        try:
            graph_mail.send_mail(
                from_email=graph_mail.DEFAULT_FROM_EMAIL, to=[to_email], cc=None,
                # The code is in the body only (12/09/2026): a subject is shown
                # on a locked phone's screen and in every inbox list.
                subject="Your Nexus Sign Verification Code",
                html=_otp_email_html(code, title, sender_name))
        except graph_mail.GraphMailError as e:
            print(f"[nexus-sign] OTP email failed: {e}")
            raise HTTPException(502, "Could not send the verification code by email. "
                                     "Please try again in a moment.")
        return ""
    if _ON_AZURE:
        print("[nexus-sign] Graph mail not configured on a DEPLOYED API - OTP NOT sent (fail-closed)")
        raise HTTPException(503, "Verification codes are not configured on this deployment yet.")
    print(f"[nexus-sign] EMAIL STUB (Graph not configured) - code for {to_email}: {code}")
    return code


def _send_sms(phone: str, code: str) -> str:
    if sentdm.configured():
        ok, err = sentdm.send_otp(
            phone, code,
            f"{code} is your Nexus Sign verification code. It expires in 10 minutes. Never share it.")
        if not ok:
            print(f"[nexus-sign] sent.dm SMS failed: {err}")
            raise HTTPException(502, "Could not send the code by text. Please choose email instead.")
        return ""
    if _ON_AZURE:
        print("[nexus-sign] NEXUS_SENTDM_KEY not set on a DEPLOYED API - OTP SMS NOT sent (fail-closed)")
        raise HTTPException(503, "Text-message codes are not configured on this deployment yet - "
                                 "please choose email.")
    print(f"[nexus-sign] SMS STUB (NEXUS_SENTDM_KEY not set) - code for {phone}: {code}")
    return code


# ── challenge lifecycle ──────────────────────────────────────────────────────

def request_code(db: Session, req, party, channel: str) -> dict:
    """Mint and send a code. Raises rather than keeping anything when the
    send fails - a challenge nobody could receive is a lockout waiting to
    happen. Commits the claimed row before sending (see below). Returns
    {channel, masked, expiresIn, devCode?}."""
    channel = (channel or "email").strip().lower()
    allowed = {c["channel"]: c for c in channels_for(party)}
    if channel not in allowed:
        raise HTTPException(400, "That verification method isn't available for this signer.")

    now = _now()
    cid = str(uuid.uuid4())
    code = _gen_code()
    target = (party.email or "") if channel == "email" else sentdm.normalize_phone(party.phone or "")
    # The slot is claimed BEFORE the send (12/09/2026): the cooldown used to be
    # read first and the row added after, so requests sent at once all passed
    # it and each sent a code. The row goes in (committed), THEN the cooldown
    # is read with it in; one that loses the race is refused and taken out,
    # never sent (two at the very same moment can both be refused).
    db.add(HrSignOtpChallenge(
        id=cid, request_id=req.id, party_id=party.id, channel=channel, target=target,
        code_hash=_hash_code(cid, code), attempts=0, consumed_at="",
        expires_at=_iso(now + timedelta(seconds=CODE_TTL_SEC)), created_at=_iso(now)))
    db.commit()
    near = (db.query(HrSignOtpChallenge)
            .filter(HrSignOtpChallenge.party_id == party.id, HrSignOtpChallenge.id != cid,
                    HrSignOtpChallenge.consumed_at == "",
                    HrSignOtpChallenge.created_at > _iso(now - timedelta(seconds=RESEND_COOLDOWN_SEC)))
            .order_by(HrSignOtpChallenge.created_at.desc()).first())
    if near:
        db.query(HrSignOtpChallenge).filter(HrSignOtpChallenge.id == cid).delete(synchronize_session=False)
        db.commit()
        created = _parse(near.created_at or "")
        left = RESEND_COOLDOWN_SEC - max(0.0, (now - created).total_seconds()) if created else RESEND_COOLDOWN_SEC
        wait = max(1, min(RESEND_COOLDOWN_SEC, int(left) + 1))
        raise HTTPException(429, f"Please wait {wait} seconds before requesting another code.")

    sender_name = (req.created_by or "").split("@")[0].replace(".", " ").title()
    try:
        dev = (_send_email(target, code, req.title or "your document", sender_name)
               if channel == "email" else _send_sms(target, code))
    except Exception:
        # Nothing kept when the send fails - a challenge nobody could receive is
        # a lockout waiting to happen (a dead row would also read as verified:
        # consumed_at set is what authorizes a signature).
        db.rollback()
        db.query(HrSignOtpChallenge).filter(HrSignOtpChallenge.id == cid).delete(synchronize_session=False)
        db.commit()
        raise

    # Any earlier unspent challenge for this party is void the moment a new one
    # is sent - otherwise a signer who requested three codes could sign with
    # whichever one they liked, and "the code we sent" stops being singular.
    (db.query(HrSignOtpChallenge)
     .filter(HrSignOtpChallenge.party_id == party.id, HrSignOtpChallenge.id != cid,
             HrSignOtpChallenge.consumed_at == "")
     .update({HrSignOtpChallenge.expires_at: _iso(now)}, synchronize_session=False))
    db.flush()   # autoflush=False: verify_code in the same request must see it
    out = {"channel": channel, "masked": allowed[channel]["masked"], "expiresIn": CODE_TTL_SEC}
    if dev:
        out["devCode"] = dev          # local stub only - never set on a deployed API
    return out


def verify_code(db: Session, req, party, code: str) -> HrSignOtpChallenge:
    """Consume the party's outstanding code. Raises HTTPException on every
    failure path; returns the consumed row so the caller can log what happened."""
    code = re.sub(r"\D", "", (code or ""))[:6]
    now = _now()
    row = (db.query(HrSignOtpChallenge)
           .filter(HrSignOtpChallenge.party_id == party.id,
                   HrSignOtpChallenge.consumed_at == "")
           .order_by(HrSignOtpChallenge.created_at.desc()).first())
    if row is None:
        raise HTTPException(400, "Request a verification code first.")
    expires = _parse(row.expires_at or "")
    if expires and now >= expires:
        raise HTTPException(400, "That code has expired - request a new one.")
    # Every try is counted with ONE conditional write BEFORE the compare
    # (12/09/2026): wrong guesses sent at once used to all read attempts=0 and
    # all get compared. The write holds the row until this request commits, so
    # a parallel try waits and then sees the new count.
    took = (db.query(HrSignOtpChallenge)
            .filter(HrSignOtpChallenge.id == row.id, HrSignOtpChallenge.consumed_at == "",
                    HrSignOtpChallenge.attempts < MAX_ATTEMPTS)
            .update({HrSignOtpChallenge.attempts: func.coalesce(HrSignOtpChallenge.attempts, 0) + 1},
                    synchronize_session=False))
    if not took:
        db.commit()
        raise HTTPException(429, "Too many incorrect codes - request a new one.")
    if not secrets.compare_digest(_hash_code(row.id, code), row.code_hash or ""):
        db.commit()
        db.refresh(row)
        left = MAX_ATTEMPTS - (row.attempts or 0)
        raise HTTPException(400, "That code wasn't right - try again."
                            if left > 0 else "Too many incorrect codes - request a new one.")
    # Consumed with a conditional write too: one right code authorizes once.
    if not (db.query(HrSignOtpChallenge)
            .filter(HrSignOtpChallenge.id == row.id, HrSignOtpChallenge.consumed_at == "")
            .update({HrSignOtpChallenge.consumed_at: _iso(now)}, synchronize_session=False)):
        raise HTTPException(400, "That code was already used - request a new one.")
    db.flush()
    db.refresh(row)
    return row


def verified_challenge(db: Session, party) -> HrSignOtpChallenge | None:
    """The consumed code currently authorizing this party, or None.

    A signature is refused unless this returns a row, so the check is one
    query against a persisted fact - not a flag the client sends us."""
    row = (db.query(HrSignOtpChallenge)
           .filter(HrSignOtpChallenge.party_id == party.id,
                   HrSignOtpChallenge.consumed_at != "")
           .order_by(HrSignOtpChallenge.consumed_at.desc()).first())
    if row is None:
        return None
    at = _parse(row.consumed_at or "")
    if at is None or (_now() - at).total_seconds() > VERIFY_TTL_SEC:
        return None
    return row


def summary_for_certificate(db: Session, party) -> dict:
    """What the certificate says about this party's OTP, read from the row that
    actually authorized the signature. Empty dict when none did - the
    certificate then says so rather than implying a factor that never ran."""
    row = (db.query(HrSignOtpChallenge)
           .filter(HrSignOtpChallenge.party_id == party.id,
                   HrSignOtpChallenge.consumed_at != "")
           .order_by(HrSignOtpChallenge.consumed_at.desc()).first())
    if row is None and (getattr(party, "auth_method", "") or "") == "saved_signature":
        # A Signs Once signature: the code was verified when it was adopted -
        # read that challenge row, never assume one.
        cid = next((str(f).split(":", 1)[1] for f in (getattr(party, "auth_factors", None) or [])
                    if str(f).startswith("otp_challenge:")), "")
        row = (db.query(HrSignOtpChallenge)
               .filter(HrSignOtpChallenge.id == cid, HrSignOtpChallenge.consumed_at != "").first()) if cid else None
    if row is None:
        return {}
    return {
        "channel": row.channel or "",
        "target": mask_email(row.target) if row.channel == "email" else mask_phone(row.target),
        "verified_at": row.consumed_at or "",
        "attempts": int(row.attempts or 0),
    }
