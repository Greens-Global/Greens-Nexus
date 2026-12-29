"""Nexus Sign status, What's New and Announcements on the Nexus MCP server
(Neil, 12/26/2026: "Nexus sign to see status makes sense", "Makes sense on
what's new and announcements"; docs/Nexus-MCP.md).

READ ONLY. Each tool reads what the screen reads for THIS person, by the
module's own functions, and every answer carries `source` (Neil, 12/26/2026:
"Any information that comes out should provide the sources").

  sign_requests / sign_request  whose turn an envelope is and for how long.
      Never a field's value, the document, a signing link, a token or an
      access code. An envelope about HR, pay or discipline is never NAMED
      here, only counted - for its sender, its signers and administrators
      alike (`_kept_back`): it is read and signed in Nexus.
  whats_new      Released updates only, as changelog_reach.visible aims them.
  announcements  the posts this person sees; never who has acknowledged.

Nothing here sends, reminds, voids, signs, acknowledges or marks anything read.
"""
from __future__ import annotations

import re
from collections import Counter
from datetime import datetime, timedelta, timezone

from fastapi import HTTPException
from sqlalchemy import func, or_
from sqlalchemy.orm import Session, defer

import models
import nexus_mcp_source as S

SENT, INBOX = "Documents > Nexus Sign > Sent Requests", "Documents > Nexus Sign > Inbox"
NOT_FOUND = "Request not found"                       # routers/esign.py's own words
IN_NEXUS = "Open it in Nexus Sign: HR documents, Time Sheets and performance reviews are not read through an assistant."
# The kinds that MAY be named: Nexus Sign's own envelopes, a construction change
# order or owner sign-off, a policy to sign. An allow-list on purpose - a kind
# another module adds later is counted, not named, until it is put here.
NAMED_KINDS = ("", "change_order", "owner_signoff", "kb_policy")
HR_KINDS = ("corrective_action", "life_event", "hr_letter", "federal_form", "meal_waiver")
_KEPT_WORDS = {"timesheet": ("Time Sheet", "Time Sheets"), "perf_review": ("performance review", "performance reviews"),
               "hr": ("HR document", "HR documents"), "other": ("other document", "other documents")}
_STATES = {"out": "pending", "completed": "completed", "declined": "declined", "expired": "expired", "voided": "voided"}
_ACTS = ("signer", "countersigner", "witness", "approver", "certified_delivery")
_DONE = ("signed", "approved", "acknowledged")
_TRAIL = ("created", "sent", "in_person", "viewed", "signed", "approved", "acknowledged", "declined", "reminded",
          "completed", "voided", "expired", "expiration_changed")
_UPDATE_KINDS = {"new_feature": ("New Feature",), "improvement": ("Improvement", "Performance"), "bug_fix": ("Bug Fix", "Hotfix")}
CURRENT_DAYS = 30             # "current" announcements: pinned, this recent, or still asking the caller
LOAD_MAX = 300                # updates read in full for a `module` search (their payloads are large)
_READ = {"readOnlyHint": True, "destructiveHint": False, "idempotentHint": True, "openWorldHint": False}


def _tool(name: str, title: str, description: str, required: list, properties: dict) -> dict:
    return {"name": name, "title": title, "description": description, "annotations": dict(_READ),
            "inputSchema": {"type": "object", "additionalProperties": False, "required": required, "properties": properties}}


READ_TOOLS = [
    _tool("sign_requests", "Nexus Sign Requests",
          "Nexus Sign envelopes. box `sent` (default): what the caller sent or may see; `inbox`: what waits on their own "
          "signature. Each row says its state and whose turn it is and for how long, signed of total, sent and expiration "
          "dates. state: out (default), completed, declined, expired, voided, all. HR documents, Time Sheets and reviews are "
          "counted, never named. Never sends, reminds, voids or signs.", [],
          {"box": {"type": "string", "minLength": 1, "maxLength": 10, "enum": ["sent", "inbox"]},
           "state": {"type": "string", "minLength": 1, "maxLength": 12, "enum": ["out", "completed", "declined", "expired", "voided", "all"]},
           "query": {"type": "string", "minLength": 2, "maxLength": 120, "description": "Words in the envelope's name."},
           "limit": {"type": "integer", "minimum": 1, "maximum": 50},
           "offset": {"type": "integer", "minimum": 0, "maximum": 10000}}),
    _tool("sign_request", "Nexus Sign Request",
          "One envelope by its id from sign_requests: each signer's name, order and state, and the trail with times. Never "
          "what was written in a field, the document, a signing link or an access code.", ["id"],
          {"id": {"type": "string", "minLength": 1, "maxLength": 80}}),
    _tool("whats_new", "What's New",
          "Updates released to Nexus in the last `days` days (default 7), newest first: title, kind, one line, where it landed, "
          "date, builders and pull request, with counts. Never a draft.", [],
          {"days": {"type": "integer", "minimum": 1, "maximum": 90},
           "kind": {"type": "string", "minLength": 1, "maxLength": 12, "enum": ["all", "new_feature", "improvement", "bug_fix"]},
           "module": {"type": "string", "minLength": 2, "maxLength": 60, "description": "A module's name, like \"Tasks\"."},
           "limit": {"type": "integer", "minimum": 1, "maximum": 50}}),
    _tool("announcements", "Announcements",
          "The company announcements the caller sees: title, text, when, by whom, pinned, and whether they still need to "
          f"acknowledge it. state `current` (default: pinned, the last {CURRENT_DAYS} days, or still asking the caller) or "
          "`all`. Never who else acknowledged, never a file. Acknowledges nothing.", [],
          {"state": {"type": "string", "minLength": 1, "maxLength": 10, "enum": ["current", "all"]},
           "limit": {"type": "integer", "minimum": 1, "maximum": 20}}),
]
READS = {t["name"] for t in READ_TOOLS}


def hidden(names, user: dict, db: Session) -> set:
    """Everyone inside has an inbox, What's New and announcements: nothing to hide."""
    return set()


def _at(value):
    s = str(value or "").strip()
    try:
        at = datetime.fromisoformat(s.replace("Z", "+00:00")) if s else None
    except ValueError:
        return None
    return at.replace(tzinfo=timezone.utc) if at is not None and at.tzinfo is None else at


def _iso(at) -> str:
    return at.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ") if at else ""


# ── Nexus Sign ───────────────────────────────────────────────────────────────
def _kept_back(d: dict) -> str:
    """'' when the envelope may be named, else the plain kind it is counted
    under. Conservative: anything HR, pay or hiring, and any kind not on the
    allow-list, whoever is asking."""
    kind = (d.get("kind") or "").strip()
    if kind in ("timesheet", "perf_review"):
        return kind
    if kind == "kb_policy" and not (d.get("printsPay") or d.get("candidateId") or d.get("employeeId")):
        return ""             # a policy to sign is named, though it is filed as an employment document (12/28/2026)
    # An envelope ABOUT an employee or a candidate, or filed as an employment document, is HR's whatever
    # door it was sent through - a separation agreement sent from the ordinary Send wizard carries no kind.
    if (kind in HR_KINDS or d.get("printsPay") or d.get("candidateId") or d.get("employeeId")
            or (d.get("docClass") or "").strip().lower() == "employment"):
        return "hr"
    return "" if kind in NAMED_KINDS else "other"


def _name(p: dict) -> str:
    """A signer's name - never their address: Send To Many stores the email as the name when none is typed."""
    n = str(p.get("name") or "").strip()
    return n if n and "@" not in n else "a signer"


def _ser(E, r, parties) -> dict:
    """An envelope as the screen reads it, with what `_kept_back` asks about. Expired is SAID, never
    written: the module's own lists flip a lapsed envelope, log it and ring HR - a read by an assistant
    changes nothing."""
    from routers.documents import _envelope_status
    return {**E._ser_request(r, parties=parties), "status": _envelope_status(r), "kind": r.link_kind or "",
            "docClass": r.document_class or ""}


def _signers(d: dict) -> list:
    return [p for p in d.get("parties") or [] if (p.get("partyRole") or "signer") != "cc"]


def _waiting(d: dict, now: datetime):
    """Who an envelope still out waits on, and since when - the rule of
    frontend/src/components/esign/sentRequests.js `waitingOn`: in order, the
    first person who has not acted (all at once: everyone who has not); the
    wait runs from the last signature before them, else from the send. A
    signer with no name is "a signer" here - the screen falls back to the
    email, which an assistant is not given."""
    if d.get("status") != "pending":
        return None
    acting = sorted((p for p in d.get("parties") or [] if (p.get("partyRole") or "signer") in _ACTS),
                    key=lambda p: p.get("ordinal") or 0)
    still = [p for p in acting if p.get("status") not in _DONE and p.get("status") != "declined"]
    if not still:
        return None
    who = still if d.get("routing") == "parallel" else still[:1]
    since = max((t for t in [_at(d.get("createdAt")), *(_at(p.get("signedAt")) for p in acting)] if t), default=None)
    return {"who": who, "names": [_name(p) for p in who], "since": since,
            "days": max(0, (now - since).days) if since else 0}


def _state_line(d: dict, w, mine: bool = False) -> str:
    """The row's own line, as sentRequests.js `stateLine` words it."""
    if w:
        n = w["names"]
        people = n[0] if len(n) == 1 else f"{n[0]} and {n[1]}" if len(n) == 2 else f"{len(n)} people"
        signed = any(p.get("status") in _DONE for p in _signers(d))
        days = ("since today" if signed else "sent today") if w["days"] == 0 else f"{w['days']} day{'' if w['days'] == 1 else 's'}"
        return f"Your turn to sign, {days}" if mine else f"Waiting on {people}, {days}"
    if d.get("status") == "declined":
        by = next((p for p in d.get("parties") or [] if p.get("status") == "declined"), None)
        return f"Declined by {_name(by)}" if by else "Declined"
    return {"completed": "Fully Executed", "voided": "Voided", "expired": "Expired"}.get(d.get("status"), "Awaiting Signatures")


def _row(d: dict, now: datetime, me: str) -> dict:
    w = _waiting(d, now)
    mine = bool(d.get("myTurn"))
    signers = _signers(d)
    state = next((k for k, v in _STATES.items() if v == d.get("status")), d.get("status") or "")
    # The signing screen for what still waits on the caller (the address My Work opens); the envelope in
    # Sent Requests for its sender (esign._finalize's link). A signer's finished envelope has no address here.
    link = (S.link("myhr", f"sign:{d['partyId']}") if d.get("status") == "pending" else "") if d.get("partyId") \
        else S.link("documents", "documents-esign-requests")
    row = {"id": d["id"], "name": d.get("title") or "", "state": state, "stateLine": _state_line(d, w, mine),
           "signed": sum(1 for p in signers if p.get("status") in _DONE), "signers": len(signers),
           "sentOn": _iso(_at(d.get("createdAt"))), "sentBy": d.get("createdBy") or "",
           "sentByYou": (d.get("createdBy") or "").lower() == me, "expiresOn": str(d.get("expiresOn") or "")[:10]}
    if w:
        row.update(waitingOn=w["names"], daysWaiting=w["days"], waitingSince=_iso(w["since"]))
    if "partyId" in d:
        row["yourTurn"] = mine
    if d.get("completedAt"):
        row["completedOn"] = _iso(_at(d["completedAt"]))
    if link:
        row["open"] = link if d.get("partyId") else f"{link}?request={d['id']}"
    return row


def _parties_of(db: Session, ids: list) -> dict:
    P, by = models.HrSignParty, {}
    light = [defer(c) for c in (P.signature_data, P.field_values, P.draft_values)]      # a drawn signature is a picture
    for i in range(0, len(ids), 500):
        for p in db.query(P).options(*light).filter(P.request_id.in_(ids[i:i + 500])).order_by(P.ordinal).all():
            by.setdefault(p.request_id, []).append(p)
    return by


def _light(db: Session):
    """Envelopes without the columns a list never reads: the document's text and fields, the certificate."""
    R = models.HrSignRequest
    return db.query(R).options(*[defer(c) for c in (R.body_snapshot, R.fields, R.documents, R.certificate_html,
                                                    R.certificate_snapshot)])


def _sent(user: dict, db: Session, want: str = "all") -> list:
    """Sent Requests as the screen lists it to this person. An HR reader: the
    rows `/esign/requests` lists (never a Time Sheet, a review or a corrective
    action), read here because that route also expires what has lapsed. Anyone
    else is refused by that list and gets the envelopes they sent themselves -
    what `get_request` opens for a Files Editor and the Documents library lists
    for a sender."""
    from routers import esign as E
    from routers.hr import require_hr_read
    R, q = models.HrSignRequest, _light(db)
    if want != "all":         # only the state asked for: a lapsed envelope is still stored as pending
        q = q.filter(R.status.in_(("pending", "expired") if want == "expired" else (_STATES[want],)))
    try:
        require_hr_read(user=dict(user), db=db)
        rows = q.filter(or_(R.link_kind.is_(None),
                            R.link_kind.notin_(("timesheet", "perf_review", "corrective_action")))).all()
    except HTTPException:
        rows = q.filter(func.lower(R.created_by) == user["email"].lower()).all()
    by = _parties_of(db, [r.id for r in rows])
    return [_ser(E, r, by.get(r.id, [])) for r in rows]


def _inbox(user: dict, db: Session) -> list:
    """What waits on the caller - the Inbox's own rule (`esign.my_signatures`):
    their own party rows still to act on, never a copy-only recipient or a
    signature that is applied by itself, on envelopes still out."""
    from routers import esign as E
    P, R, me = models.HrSignParty, models.HrSignRequest, user["email"].lower()
    mine = [p for p in db.query(P).filter(func.lower(P.email) == me, P.status.in_(["waiting", "notified", "viewed"])).all()
            if E._role_of(p) in E._ACTING_ROLES and (p.auth_method or "") != "saved_signature"]
    ids = [p.request_id for p in mine]
    reqs = {r.id: r for r in _light(db).filter(R.id.in_(ids)).all()} if ids else {}
    by = _parties_of(db, ids)
    out = []
    for p in mine:
        r = reqs.get(p.request_id)
        d = _ser(E, r, by.get(r.id, [])) if r is not None else None
        if d is not None and d["status"] == "pending":
            out.append({**d, "partyId": p.id, "myTurn": bool(E._its_their_turn(r, p))})
    return out


def sign_requests(args: dict, user: dict, db: Session) -> dict:
    box, want = args.get("box") or "sent", args.get("state") or "out"
    limit, offset = int(args.get("limit") or 10), int(args.get("offset") or 0)
    words = (args.get("query") or "").casefold().split()
    now, me = datetime.now(timezone.utc), user["email"].lower()
    envs = _inbox(user, db) if box == "inbox" else _sent(user, db, want)
    if want != "all":
        envs = [d for d in envs if d.get("status") == _STATES[want]]
    kept = Counter(k for k in map(_kept_back, envs) if k)        # counted before `query`: a search never probes their names
    named = [d for d in envs if not _kept_back(d) and all(w in (d.get("title") or "").casefold() for w in words)]
    far = datetime.max.replace(tzinfo=timezone.utc)

    def order(d):       # Longest Waiting, the screen's default (sentRequests.js `sortRequests`)
        w = _waiting(d, now)
        sent = _at(d.get("createdAt"))
        return (0, (w["since"] or far).timestamp(), 0) if w else (1, 0, -(sent.timestamp() if sent else 0))
    named.sort(key=order)
    here = "waiting on you" if box == "inbox" else "not named here"
    notes = [f"{n} {_KEPT_WORDS[k][0 if n == 1 else 1]} {'is' if n == 1 else 'are'} {here} - "
             f"{'sign' if box == 'inbox' else 'read'} {'it' if n == 1 else 'them'} in Nexus Sign."
             for k, n in sorted(kept.items())]
    return {"box": box, "state": want, "total": len(named), "offset": offset,
            "requests": [_row(d, now, me) for d in named[offset:offset + limit]],
            "notNamed": [{"kind": _KEPT_WORDS[k][1], "count": n} for k, n in sorted(kept.items())],
            "note": " ".join(notes), "source": S.where(INBOX if box == "inbox" else SENT, box=box, state=want)}


def sign_request(args: dict, user: dict, db: Session) -> dict:
    from routers import esign as E
    rid, u, me = (args.get("id") or "").strip(), dict(user), user["email"].lower()
    party = None
    try:
        # The panel's own door (an HR reader, or a Files Editor for what they sent) and its own gate on the
        # envelope - not get_request itself, which also expires a lapsed envelope and rings HR.
        E.require_sender_read(user=u, db=db)
        env = E._sender_envelope(db, rid, u)
        got = _ser(E, env, E._parties(db, rid))
        names = {p["id"]: _name(p) for p in got.get("parties") or []}
        trail_rows = db.query(models.HrSignEvent).filter(models.HrSignEvent.request_id == rid).order_by(models.HrSignEvent.at).all()
        events = [(e.type, names.get(e.party_id or "", ""), e.at, e.detail or "") for e in trail_rows]
    except HTTPException as refused:
        if refused.status_code not in (403, 404):
            raise
        # A signer's door: their own party row, and the trail the signing screen shows them
        # (esign._my_party, _history_rows) - never /mine/{party}, which records "viewed".
        P = models.HrSignParty
        party = db.query(P).filter(P.request_id == rid, func.lower(P.email) == me).first()
        sent = db.get(models.HrSignRequest, rid) if party is None else None
        if party is not None:
            req, party = E._my_party(db, party.id, u)
            got = _ser(E, req, E._parties(db, rid))
            known = {_name(p) for p in got["parties"]} - {"a signer"}
            events = [(h["type"], h["actor"] if h["actor"] in known else "", h["at"], h["detail"])
                      for h in E._history_rows(db, req, party)]
        elif sent is not None and (sent.created_by or "").lower() == me:
            # Its sender with neither door (a change order's manager): who is on it and where each
            # stands, as the Documents library shows a sender - the trail stays in Nexus Sign.
            got, events = _ser(E, sent, E._parties(db, rid)), []
        else:
            raise HTTPException(404, NOT_FOUND)
    req = db.get(models.HrSignRequest, rid)
    if _kept_back(got):                       # only once the caller is known to be allowed to open it
        raise HTTPException(403, IN_NEXUS)
    now = datetime.now(timezone.utc)
    if party is not None:
        got.update(partyId=party.id, myTurn=E._its_their_turn(req, party))
    w = _waiting(got, now)
    turn = {p["id"] for p in w["who"]} if w else set()
    signers = []
    for p in sorted(_signers(got), key=lambda p: p.get("ordinal") or 0):
        s = {"name": _name(p), "order": p.get("ordinal") or 0,
             "role": E._ROLE_LABELS.get(p.get("partyRole") or "signer", "Signer")}
        if p.get("status") in _DONE:
            s.update(state=p["status"], signedOn=_iso(_at(p.get("signedAt"))))
        elif p.get("status") == "declined":
            s.update(state="declined", reason=(p.get("declineReason") or "")[:200])
        elif p["id"] in turn:
            s.update(state="waiting", waitingSince=_iso(w["since"]), daysWaiting=w["days"])
        else:
            s["state"] = "not their turn yet" if got.get("status") == "pending" else "did not sign"
        signers.append(s)
    trail = []
    for kind, who, at, detail in events:
        if kind not in _TRAIL or (kind == "acknowledged" and not who):      # the sender's own confirmation is no delivery
            continue
        line = "Signed copy sent" if kind == "sent" and detail.startswith("sealed copy") else E._HISTORY_LABELS.get(kind, kind)
        if kind == "expiration_changed":
            line += ": " + detail.split(" - by ")[0]
        trail.append({"at": _iso(_at(at)), "line": f"{line} - {who}" if who else line})
    out = _row(got, now, me)
    out.update(signerList=signers, copiesTo=len(got.get("parties") or []) - len(signers), trail=trail,
               note="Fields, the document itself and signing links are opened in Nexus Sign.",
               source=S.where(INBOX if party is not None else SENT, envelope=rid))
    return out


# ── What's New ───────────────────────────────────────────────────────────────
def _touched(d: dict) -> list:
    """The modules an update's files are in, by key, the most files first."""
    mods = sorted((m for m in d.get("mapModules") or [] if isinstance(m, dict) and m.get("key")),
                  key=lambda m: -(m.get("files") or 0))
    return [str(m["key"]) for m in mods]


def _place(d: dict) -> str:
    """Where an update landed: its own module words, else the module most of
    its files are in, by its left menu name, else Across Nexus (the order of
    lib/changelogPlaces.js `placeOf`; the page names inside a module are the
    browser's)."""
    from nexus_mcp_everyday import MENU
    said, keys = str(d.get("module") or "").strip(), _touched(d)
    if said:
        return said[:80]
    return (MENU.get(keys[0]) or keys[0].replace("-", " ").title()) if keys else "Across Nexus"


def _about_module(d: dict, words: str) -> bool:
    """Does the update concern the module `words` names ("Workday", "myhr")? Its own words, else the
    module most of its files are in - by its name or its key, as nexus_status takes one."""
    from nexus_mcp_everyday import module_said
    if words in _place(d).casefold():
        return True
    return not str(d.get("module") or "").strip() and module_said(words, _touched(d)[:1])


def whats_new(args: dict, user: dict, db: Session) -> dict:
    import changelog_reach
    from routers import task_config as TC
    days, limit, kind = int(args.get("days") or 7), int(args.get("limit") or 20), args.get("kind") or "all"
    words = (args.get("module") or "").strip().casefold()
    since = datetime.now(timezone.utc) - timedelta(days=days)
    ctx = changelog_reach.viewer(db, dict(user))
    # Released only, by the rule Latest reads (visible) - and never a hidden one, for anybody.
    # Not GET /task-changelog itself: that read publishes scheduled updates and rings bells.
    rows = [r for r in TC._released_updates(db)
            if r["at"] >= since and not r["p"].get("hidden") and changelog_reach.visible(r["p"], ctx)
            and (kind == "all" or r["type"] in _UPDATE_KINDS[kind])]
    E = models.TaskChangelogEntry
    ids = [r["id"] for r in (rows[:LOAD_MAX] if words else rows[:limit])]
    full = {e.id: TC.changelog_entry_to_dict(e) for e in db.query(E).filter(E.id.in_(ids)).all()} if ids else {}   # ONE read
    cut = bool(words) and len(rows) > LOAD_MAX
    if cut:
        read_to = rows[LOAD_MAX - 1]["at"]
    if words:
        rows = [r for r in rows if r["id"] in full and _about_module(full[r["id"]], words)]
    counts = Counter(r["type"] for r in rows)
    many = {t: (one, more) for t, one, more in TC._CATEGORY_WORDS}
    parts = [f"{n} {many.get(t, ('Other Update', 'Other Updates'))[0 if n == 1 else 1]}" for t, n in counts.most_common()]
    out = []
    for r in rows[:limit]:
        d = full.get(r["id"]) or {}
        said = re.sub(r"\s+", " ", re.sub(r"[#*_`>\[\]]", "", str(d.get("description") or ""))).strip()
        row = {"id": r["id"], "title": str(d.get("title") or "Update")[:200], "kind": r["type"],
               "summary": said[:240] + ("..." if len(said) > 240 else ""), "place": _place(d), "date": _iso(r["at"]),
               # People only: changelog_entry_to_dict has already run changelog_prs.people_only.
               "builtBy": [x.get("name") or x.get("login") or "" for x in d.get("developers") or [] if isinstance(x, dict)]}
        if d.get("prNumber"):
            row["pr"] = d["prNumber"]
        out.append(row)
    return {"days": days, "total": len(rows), "updates": out,
            **({"more": True, "note": f"Only the newest {LOAD_MAX} updates were read for that module, back to {_iso(read_to)[:10]}: "
                                       "there may be older ones. Ask for fewer days, or leave the module out for the whole count."}
               if cut else {}),
            "summary": f"{'At least ' if cut else ''}{len(rows)} update{'' if len(rows) == 1 else 's'} in the last "
                       f"{days} day{'' if days == 1 else 's'}"
                       + (" - " + ", ".join(parts) if parts else ""),
            "source": S.where("What's New > Latest", days=days, kind=kind, module=args.get("module") or "",
                              open=S.link("whats-new"))}


# ── Announcements ────────────────────────────────────────────────────────────
def announcements(args: dict, user: dict, db: Session) -> dict:
    from nexus_mcp_tools import _plain
    from routers import announcements as A
    want, limit = args.get("state") or "current", int(args.get("limit") or 10)
    # The tile's own list and audience rule; it only reads (the read and acknowledge marks are
    # two POST routes this never calls). A post not yet published is left out for everyone,
    # administrators too: an assistant says only what has gone out.
    rows = [r for r in A.list_announcements(user=dict(user), db=db) if not r["scheduled"] and not r["failed"]]
    floor = (datetime.now(timezone.utc) - timedelta(days=CURRENT_DAYS)).strftime("%Y-%m-%d")
    if want == "current":
        rows = [r for r in rows if r["pinned"] or str(r["shown_at"])[:10] >= floor
                or (r["requires_ack"] and not r["acknowledged_at"])]
    out = []
    for r in rows[:limit]:
        files = [w for w, there in (("1 picture", r["image_url"]), ("1 file", r["file_url"])) if there]
        to = (f"{r['department']} department" if r["audience"] == "department"
              else f"{r['workSiteName'] or 'One work site'}" if r["audience"] == "site" else "Everyone")
        row = {"id": r["id"], "title": r["title"], "text": _plain(r["body"], 1500), "postedOn": _iso(_at(r["shown_at"])),
               "by": r["author_name"], "to": to, "pinned": bool(r["pinned"]), "asksToAcknowledge": bool(r["requires_ack"]),
               "youAcknowledged": bool(r["acknowledged_at"])}
        if r["acknowledged_at"]:
            row["acknowledgedOn"] = _iso(_at(r["acknowledged_at"]))
        if files:
            row["attachments"] = " and ".join(files) + " - opened in Nexus"
        out.append(row)
    return {"state": want, "total": len(rows), "announcements": out,
            "note": "Acknowledge an announcement in Nexus, on the Dashboard's Announcements tile.",
            "source": S.where("Dashboard > Announcements", state=want)}


RUN = {"sign_requests": sign_requests, "sign_request": sign_request, "whats_new": whats_new, "announcements": announcements}
