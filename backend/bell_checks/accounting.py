"""Accounting's asks (and Links' link requests), settled once the record
moves on (Neil, 12/10/2026, plan https://claude.ai/artifact/9jMyb2Anwm4GsbekLNvpjt).

Each kind answers from the record it names - never from age:

  <Vendor|Customer> Change to Approve
                      acct_partner_change, ref_id = the AccountingPartnerChange
                      id (routers/accounting_partners.py). Belled to every
                      decider; owed while the request is pending. Anyone
                      approving or declining it settles it for EVERY decider;
                      the requester's own "... Change Approved / Declined"
                      (acct_partner_decision, same ref_id) is news and stays.
  AMA Question        acct_ama, ref_id = the AccountingAmaThread id
                      (routers/accounting_ask.py), the assigned accountant's.
                      Owed while the question is Open and they are still its
                      accountant: their answer, a resolve (by anyone, or by a
                      pushed reclass) or a hand-over to another accountant
                      settles it.
  AMA Change Awaiting Bookkeeper
                      acct_ama, ref_id = the AccountingAmaLineReview id
                      (routers/accounting_ask_review.py). Belled to every
                      bookkeeper; owed while it awaits a bookkeeper. Sent
                      back or pushed by any one settles it for all. Pushing
                      (in flight) and Check In Intacct are left alone.
  AMA Reclass Sent Back
                      acct_ama, ref_id = the review, the proposer's. Owed while
                      it stays sent back; a new pick settles it.
  Push To Intacct: N of M Entries Did Not Go Through
                      acct_ama, ref_id = the AccountingAmaPushJob id
                      (ama_push_queue.py), whoever pressed Push. Owed while a
                      line of that push still waits (Awaiting Bookkeeper or
                      Check In Intacct).
  Journal Entry: <the entry> Was Not Posted / - Check It In Intacct
                      acct_ama, ref_id = the AccountingEntryDraft id
                      (routers/accounting_entry_edit.py), whoever pressed
                      Post. Owed while the draft still carries what went wrong
                      or waits to be checked in Intacct.
  Journal Entry: <the template> Is Ready To Post
                      acct_ama, ref_id = the AccountingEntryDraft id
                      (entry_templates.py), the template's owner. Owed until
                      the draft is posted or thrown away.
  AMA Lines To Answer
                      acct_ama_answer, ref_id = "ama-answer:<assigner email>"
                      (routers/accounting_ask_review.py, Who Should Answer -
                      Neil, 12/21/2026). One per person per assigner; owed
                      while that assigner still has a line named to them.
                      Handed to someone else or cleared, with none left, settles
                      it (the route settles it at once; this is the backstop).
  Link Requested      link_request, ref_id = str(ExternalLinkRequest id)
                      (routers/external_links.py, the Links module). Belled to
                      every Links admin; owed while the request is open.
                      Added or declined by any one settles it for all; the
                      requester's "Link Added / Link Request Declined"
                      (link_request_decided) stays.

The AMA bells are one row per record per person, REWRITTEN in place by the
module's _notify (which reopens a closed row): a module settles BEFORE it
rings the next step on the same record, so the rewrite is what stands.
"""
from __future__ import annotations

import bell_settle
from bell_reconcile import _memo, check

PARTNER_ASK = "acct_partner_change"
AMA = "acct_ama"
AMA_QUESTION = "AMA Question:"
AMA_AWAITING = "AMA Change Awaiting Bookkeeper:"
AMA_SENT_BACK = "AMA Reclass Sent Back:"
LINK_ASK = "link_request"


# ── Vendor and customer changes ──────────────────────────────────────────────

def settle_partner_change(db, change_id: str) -> int:
    return bell_settle.settle(db, ref_id=change_id, types=(PARTNER_ASK,))


@check("accounting_partner_change", lambda N: N.type == PARTNER_ASK)
def _partner_change(db, row, memo):
    import models
    from routers.accounting_partners import _deciders
    if not row.ref_id:
        return None
    P = models.AccountingPartnerChange
    # ref_id = one change, or the batch it was asked in (12/29/2026).
    waiting = db.query(P.requested_by).filter((P.id == row.ref_id) | (P.batch_id == row.ref_id), P.status == "pending").first()
    if waiting is None:
        return False
    if row.recipient == (waiting[0] or "").lower():
        return None
    deciders = _memo(memo, "partner_deciders", lambda: set(_deciders(db)))
    return True if row.recipient in deciders else None


@check("accounting_partner_push", lambda N: N.type == "acct_partner_push")
def _partner_push(db, row, memo):
    """Changes this person approved that did not reach Intacct (partner_push.py)."""
    import models
    P = models.AccountingPartnerChange
    return db.query(P.id).filter(P.push_by == row.recipient, P.push_error != "", P.status.in_(("pending", "check"))).first() is not None


# ── Ask My Accountant: the question ──────────────────────────────────────────

def settle_question(db, thread_id: str, recipients=None) -> int:
    """The accountant's "AMA Question" - call it BEFORE _notify rewrites the
    same row for the next step."""
    return bell_settle.settle(db, ref_id=thread_id, recipients=recipients, types=(AMA,), title_prefixes=(AMA_QUESTION,))


@check("accounting_ama_question", lambda N: (N.type == AMA) & N.title.like(f"{AMA_QUESTION}%"))
def _ama_question(db, row, memo):
    import models
    if not row.ref_id:
        return None
    t = db.get(models.AccountingAmaThread, row.ref_id)
    if t is None or (t.status or "") != "Open":
        return False                       # answered, resolved or gone
    return row.recipient == (t.accountant_email or "").lower()


# ── Ask My Accountant: a reclass for the bookkeepers ─────────────────────────

def settle_reclass(db, review_id: str) -> int:
    """Every bookkeeper's "Awaiting Bookkeeper" for one reclass - call it
    BEFORE _notify rewrites the proposer's row."""
    return bell_settle.settle(db, ref_id=review_id, types=(AMA,), title_prefixes=(AMA_AWAITING,))


def settle_sent_back(db, review_id: str) -> int:
    return bell_settle.settle(db, ref_id=review_id, types=(AMA,), title_prefixes=(AMA_SENT_BACK,))


@check("accounting_ama_reclass", lambda N: (N.type == AMA) & (N.title.like(f"{AMA_AWAITING}%") | N.title.like(f"{AMA_SENT_BACK}%")))
def _ama_reclass(db, row, memo):
    import ama_review
    import models
    if not row.ref_id:
        return None
    r = db.get(models.AccountingAmaLineReview, row.ref_id)
    if r is None:
        return False
    status = r.reclass_status or ""
    if (row.title or "").startswith(AMA_SENT_BACK):
        if status != ama_review.SENT_BACK:
            return False                   # picked again, or pushed
        return True if row.recipient == (r.proposed_by or "").lower() else None
    if status == ama_review.AWAITING:
        # A change proposed by someone who may push needs nobody's approval
        # (Neil, 12/17/2026) - its bells are settled for every bookkeeper.
        if not ama_review.needs_review(r.proposed_by, _memo(memo, "ama_pushers", lambda: ama_review.pushers(db))):
            return False
        keepers = _memo(memo, "bookkeepers", lambda: {e.lower() for e in ama_review.bookkeepers(db)})
        return True if row.recipient in keepers else None
    if status in (ama_review.PUSHING, ama_review.CHECK):
        return None                        # in flight, or a bookkeeper still has to look in Intacct
    return False                           # sent back, pushed, or cleared


@check("accounting_ama_push", lambda N: (N.type == AMA) & N.title.like("Push To Intacct:%"))
def _ama_push(db, row, memo):
    import ama_review
    import models
    j = db.get(models.AccountingAmaPushJob, row.ref_id) if row.ref_id else None
    if j is None:
        return None
    R = models.AccountingAmaLineReview
    left = {s or "" for (s,) in db.query(R.reclass_status).filter(R.id.in_(j.review_ids or [])).all()}
    if left & {ama_review.AWAITING, ama_review.CHECK}:
        return True
    return None if ama_review.PUSHING in left else False


# ── The journal entry editor: a post that did not go through ─────────────────

ENTRY_POST = "Journal Entry:"
READY = "Is Ready To Post"          # entry_templates.READY


def settle_entry_post(db, draft_id: str) -> int:
    return bell_settle.settle(db, ref_id=draft_id, types=(AMA,))


@check("accounting_entry_post", lambda N: (N.type == AMA) & N.title.like(f"{ENTRY_POST}%"))
def _entry_post(db, row, memo):
    import models
    d = db.get(models.AccountingEntryDraft, row.ref_id) if row.ref_id else None
    if d is None or d.state == "posting":
        return None
    if str(getattr(row, "title", "") or "").endswith(READY):                 # a repeating template's draft: owed until it is posted or thrown away
        return d.state in ("editing", "check") and bool(d.open_key)
    return d.state == "check" or (d.state == "editing" and bool(d.problem))


# ── Ask My Accountant: lines to answer ───────────────────────────────────────

AMA_ANSWER = "acct_ama_answer"


@check("accounting_ama_answer", lambda N: N.type == AMA_ANSWER)
def _ama_answer(db, row, memo):
    import models
    ref = row.ref_id or ""
    if not ref.startswith("ama-answer:"):
        return None
    assigner = ref.split(":", 1)[1]
    left = (db.query(models.AccountingAmaLineReview)
            .filter(models.AccountingAmaLineReview.answer_by == row.recipient,
                    models.AccountingAmaLineReview.answer_set_by == assigner).first())
    return None if left else False         # still named: a line on the ledger may be answered or not - cannot tell


# ── Links: a link someone asked for ──────────────────────────────────────────

def settle_link_request(db, request_id) -> int:
    return bell_settle.settle(db, ref_id=str(request_id), types=(LINK_ASK,))


@check("links_request", lambda N: N.type == LINK_ASK)
def _link_request(db, row, memo):
    import models
    from routers.external_links import links_admins
    try:
        rid = int(row.ref_id or "")
    except ValueError:
        return None
    req = db.get(models.ExternalLinkRequest, rid)
    if req is None or (req.status or "") != "open":
        return False
    admins = _memo(memo, ("link_admins", req.requested_by), lambda: set(links_admins(db, req.requested_by or "")))
    return True if row.recipient in admins else None
