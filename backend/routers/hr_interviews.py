"""AI-assisted interviews (HR roadmap Section C/F crossover).

Flow: HR schedules an interview from the candidate → a real Teams meeting
invite goes to the candidate's email (Graph calendar event, organizer = the
scheduler). During the call the interviewer opens the questionnaire ("Interview
started"); afterwards the Teams transcript is pulled (or pasted) and Claude
auto-fills the candidate's answers, then "Calibrate" scores every answer against
the question and builds a per-role leaderboard. Winner gets a one-click
"final round / offer discussion" invite.

Recording (Pranshu, Oct 8): the meeting is set to record and transcribe
itself from the moment it starts (onlineMeeting.recordAutomatically), so
nobody has to remember to press Record. After End Interview, Nexus pulls the
transcript (scoring) AND the recording (mp4) from Teams into the private
hr-docs bucket; both show on the candidate and, once they are hired, on the
employee's profile (Interviews tab + Documents). Teams keeps auto-recordings
for a limited time, which is why the copy is taken.

Graph requirements (same app registration as provisioning):
  - Calendars.ReadWrite  (application) → create the meeting invites
  - OnlineMeetings.ReadWrite.All (application) + the Teams application access
    policy (New-CsApplicationAccessPolicy … -Identity <organizer>) → find the
    meeting and switch auto-recording on
  - OnlineMeetingTranscript.Read.All → pull transcripts
  - OnlineMeetingRecording.Read.All → pull recordings
Endpoints degrade with clear error messages when a permission is missing;
the questionnaire + paste-transcript + AI flow works regardless.
"""
import json
import os
import re
import tempfile
import uuid
from datetime import datetime, timezone, timedelta
from typing import Union, List, Optional

import httpx
from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy.orm import Session

from database import get_db
from models import HrInterview, HrInterviewTemplate, HrCandidate, HrStageEvent
from routers.hr import (require_hr_read, require_hr_write, _graph_token, _GRAPH,
                        _hr_notify, hiring_bell_action)
from auth import hr_scope
import job_switch


# Company scoping (Neil, Aug 25): candidates carry a company, and a company-
# scoped People admin must only see/touch their companies' pipeline - the same
# contract hr.py enforces on /hr/candidates. These helpers resolve an interview
# or candidate to its company and 404 when it's out of the caller's scope.

def _cand_scoped(cand: Optional[HrCandidate], user: dict, db: Session) -> HrCandidate:
    scope = hr_scope(user, db)
    if scope is not None and (cand is None or (cand.company or "") not in scope):
        raise HTTPException(404, "Candidate not found")
    return cand


def _iv_scoped(iv: Optional[HrInterview], user: dict, db: Session) -> HrInterview:
    if iv is None:
        raise HTTPException(404, "Interview not found")
    scope = hr_scope(user, db)
    if scope is not None:
        cand = db.query(HrCandidate).filter(HrCandidate.id == iv.candidate_id).first()
        if cand is None or (cand.company or "") not in scope:
            raise HTTPException(404, "Interview not found")
    return iv


def _advance_to_interview(db: Session, cand: HrCandidate, by: str, note: str, pull_back: bool = False):
    """Pipeline follows the interview lifecycle. Early-stage candidates get
    pulled into Interview; and EVERY milestone (scheduled/started/completed/
    scored) lands in the stage history - so the timeline reads the full story,
    not just 'scheduled' forever. `pull_back` (scheduling another round from
    Offer - Neil, Oct 8: "they've moved from offer back to interview") moves
    an Offer candidate back to Interview too."""
    if not cand:
        return
    if cand.stage in ("applied", "screening") or (pull_back and cand.stage in ("offer", "decision")):
        db.add(HrStageEvent(id=str(uuid.uuid4()), candidate_id=cand.id,
                            from_stage=cand.stage, to_stage="interview",
                            note=note, by_email=by, created_at=_now()))
        cand.stage = "interview"
        import hiring_decision
        hiring_decision.close(db, cand)      # another round - the decision waits for it
    else:
        # Same-stage milestone entry (timeline note, no stage change).
        db.add(HrStageEvent(id=str(uuid.uuid4()), candidate_id=cand.id,
                            from_stage=cand.stage, to_stage=cand.stage,
                            note=note, by_email=by, created_at=_now()))
    cand.updated_at = _now()

router = APIRouter(prefix="/hr", tags=["Interviews"])

_AI_MODEL = "claude-opus-4-8"
_ANTHROPIC_KEY = os.getenv("ANTHROPIC_API_KEY", "")


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def ai_on() -> bool:
    """Interview scoring runs only while AI is switched on for the server
    (ai_switch, Neil, Oct 29 2026) and the key is there. Off, the follow-up
    keeps the transcript and stays quiet - no "not scored" bells, no error
    state - and the screens hide every AI button (`aiEnabled` on
    GET /hr/hiring/options)."""
    import ai_switch
    return ai_switch.enabled() and bool(_ANTHROPIC_KEY)


def _claude(prompt: str, max_tokens: int = 3000) -> str:
    if not _ANTHROPIC_KEY:
        raise HTTPException(503, "AI is not configured (ANTHROPIC_API_KEY missing)")
    r = httpx.post("https://api.anthropic.com/v1/messages",
                   headers={"x-api-key": _ANTHROPIC_KEY, "anthropic-version": "2023-06-01",
                            "content-type": "application/json"},
                   json={"model": _AI_MODEL, "max_tokens": max_tokens,
                         "messages": [{"role": "user", "content": prompt}]},
                   timeout=120)
    if not r.is_success:
        raise HTTPException(424, f"AI call failed: {r.text[:200]}")
    data = r.json()
    return "".join(b.get("text", "") for b in data.get("content", []) if b.get("type") == "text").strip()


def _json_block(text: str):
    """Parse the first JSON object/array out of a model reply (tolerates fences)."""
    m = re.search(r"```(?:json)?\s*([\[{].*?[\]}])\s*```", text, re.S) or re.search(r"([\[{].*[\]}])", text, re.S)
    if not m:
        raise HTTPException(424, "AI returned no JSON")
    return json.loads(m.group(1))


def _ser_tpl(t: HrInterviewTemplate) -> dict:
    return {"id": t.id, "name": t.name, "questions": _with_labels(t.questions),
            "roleIds": t.role_ids or [], "isGeneral": bool(t.is_general),
            "createdBy": t.created_by, "updatedAt": t.updated_at}


def questionnaire_for(db: Session, cand: Optional[HrCandidate]) -> Optional[HrInterviewTemplate]:
    """The questionnaire an interview uses (Neil, Oct 8: "it should not ask what
    questionnaire. It should be the questionnaire tied to that role"): the one
    linked to the candidate's job role, else the General one, else none."""
    tpls = db.query(HrInterviewTemplate).order_by(HrInterviewTemplate.name).all()
    role_id = (cand.role_id or "") if cand else ""
    if role_id:
        for t in tpls:
            if role_id in (t.role_ids or []):
                return t
    return next((t for t in tpls if t.is_general), None)


def _names(db: Session, emails: list) -> dict:
    from models import NexusEmployee
    emails = [e for e in (emails or []) if e]
    if not emails:
        return {}
    rows = db.query(NexusEmployee).filter(NexusEmployee.work_email.in_(emails)).all()
    return {r.work_email: (r.display_name or f"{r.first_name} {r.last_name}").strip() for r in rows}


def _ser_iv(i: HrInterview, cand: HrCandidate = None) -> dict:
    return {"id": i.id, "candidateId": i.candidate_id,
            "candidateName": f"{cand.first_name} {cand.last_name}".strip() if cand else "",
            "templateId": i.template_id, "templateName": i.template_name,
            "status": i.status, "at": i.at, "durationMin": i.duration_min,
            "organizerEmail": i.organizer_email or "", "interviewerEmails": i.interviewer_emails or [],
            "mode": i.mode or "virtual", "location": i.location or "",
            "joinUrl": i.join_url, "hasTranscript": bool(i.transcript),
            "answers": i.answers or [], "totalScore": i.total_score or 0,
            "summary": i.summary or "", "createdAt": i.created_at,
            "followupStatus": i.followup_status or "", "followupNote": i.followup_note or "",
            "followupAttempts": i.followup_attempts or 0,
            "autoRecord": i.auto_record or "",
            "recordingStatus": i.recording_status or "", "recordingNote": i.recording_note or "",
            "hasRecording": bool(i.recording_path), "recordingSize": i.recording_size or 0,
            "hasTranscriptFile": bool(i.transcript_path)}


# ── Questionnaire templates ───────────────────────────────────────────────────

# What an interview checks (Neil, Oct 14): "we're checking person's character,
# we're checking their competence ... and availability" - the three sections a
# new questionnaire starts with. Neil, 12/08/2026: "I should be able to add in
# as many sections and as many questions as I want." A question carries its
# section's id (`group`) and name (`groupLabel`); the three keep their ids so
# older questionnaires and past interviews read as before.
GROUPS = {"character": "Character", "competence": "Competence", "availability": "Availability"}
MAX_SECTIONS, MAX_QUESTIONS, MAX_GUIDE = 20, 100, 1000
_SECTION_ID = re.compile(r"^[a-z0-9][a-z0-9-]{0,39}$")
_QUESTION_ID = re.compile(r"^[A-Za-z0-9-]{1,40}$")


def _label(group: str, label: str = "") -> str:
    return (label or "").strip()[:80] or GROUPS.get(group, "") or "Questions"


def _questions(items) -> list:
    """Questions as stored - [{id, q, group, groupLabel}] - from strings (older
    callers, under Competence) or {q, group, groupLabel, id} objects. A
    question keeps its id across saves (a fresh one only when it has none);
    a section's name is the first one given for its id."""
    out, ids, labels = [], set(), {}
    for it in items or []:
        d = it if isinstance(it, dict) else {"q": str(it or "")}
        q = str(d.get("q") or "").strip()[:500]
        if not q:
            continue
        group = str(d.get("group") or "competence").strip().lower()
        if not _SECTION_ID.match(group):
            raise HTTPException(400, "A section id is not valid.")
        labels.setdefault(group, _label(group, str(d.get("groupLabel") or "")))
        qid = str(d.get("id") or "")
        if not _QUESTION_ID.match(qid) or qid in ids:
            qid = str(uuid.uuid4())[:8]
        ids.add(qid)
        # Optional: what a good answer covers, shown to the interviewer (12/08/2026).
        guide = str(d.get("guide") or "").strip()[:MAX_GUIDE]
        out.append({"id": qid, "q": q, "group": group, "groupLabel": labels[group],
                    **({"guide": guide} if guide else {})})
    if len(labels) > MAX_SECTIONS:
        raise HTTPException(400, f"A questionnaire can have at most {MAX_SECTIONS} sections.")
    if len(out) > MAX_QUESTIONS:
        raise HTTPException(400, f"A questionnaire can have at most {MAX_QUESTIONS} questions.")
    return out


def _with_labels(questions) -> list:
    """Questions saved before sections had names carry their built-in name."""
    return [{**q, "groupLabel": _label(q.get("group") or "competence", q.get("groupLabel") or "")}
            for q in questions or [] if isinstance(q, dict)]


class TemplateIn(BaseModel):
    name: str
    questions: List[Union[str, dict]] = []
    role_ids: Optional[List[str]] = None     # job roles this questionnaire is for
    is_general: Optional[bool] = None        # the fallback for roles without their own


def _apply_template_links(db: Session, t: HrInterviewTemplate, body: TemplateIn) -> None:
    """Role links + the General flag. A role belongs to ONE questionnaire (the
    newest link wins, so scheduling is never ambiguous) and there is one General."""
    if body.role_ids is not None:
        wanted = [r for r in dict.fromkeys(body.role_ids) if r]
        for other in db.query(HrInterviewTemplate).filter(HrInterviewTemplate.id != t.id).all():
            if set(other.role_ids or []) & set(wanted):
                other.role_ids = [r for r in (other.role_ids or []) if r not in wanted]
        t.role_ids = wanted
    if body.is_general is not None:
        if body.is_general:
            db.query(HrInterviewTemplate).filter(HrInterviewTemplate.id != t.id).update({"is_general": False})
        t.is_general = bool(body.is_general)


@router.get("/interview-templates")
def list_templates(user: dict = Depends(require_hr_read), db: Session = Depends(get_db)):
    return [_ser_tpl(t) for t in db.query(HrInterviewTemplate).order_by(HrInterviewTemplate.name).all()]


def _require_library_write(db: Session, user: dict) -> None:
    """The questionnaires are one library for every company (no company of
    their own): changed by a Super Administrator only (Neil, 11/02/2026)."""
    import settings_walls
    settings_walls.require_super_admin_for_org(db, user, "Changing the interview questionnaires")


@router.post("/interview-templates")
def create_template(body: TemplateIn, user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    _require_library_write(db, user)
    if not body.name.strip():
        raise HTTPException(400, "Give the questionnaire a role name")
    t = HrInterviewTemplate(id=str(uuid.uuid4()), name=body.name.strip()[:120],
                            questions=_questions(body.questions),
                            created_by=user["email"], created_at=_now(), updated_at=_now())
    db.add(t)
    _apply_template_links(db, t, body)
    db.commit()
    return _ser_tpl(t)


@router.put("/interview-templates/{tid}")
def update_template(tid: str, body: TemplateIn, user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    _require_library_write(db, user)
    t = db.query(HrInterviewTemplate).filter(HrInterviewTemplate.id == tid).first()
    if not t:
        raise HTTPException(404, "Template not found")
    t.name = body.name.strip()[:120] or t.name
    t.questions = _questions(body.questions)
    _apply_template_links(db, t, body)
    t.updated_at = _now()
    db.commit()
    return _ser_tpl(t)


@router.delete("/interview-templates/{tid}")
def delete_template(tid: str, user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    _require_library_write(db, user)
    db.query(HrInterviewTemplate).filter(HrInterviewTemplate.id == tid).delete()
    db.commit()
    return {"ok": True}


# ── Scheduling: Teams meeting invite on the candidate's email ────────────────

def _graph_create_meeting(organizer: str, subject: str, body_text: str,
                          attendee_email: str, attendee_name: str,
                          start_iso: str, minutes: int, extra_attendees: Optional[list] = None,
                          time_zone: str = "UTC", recurrence: Optional[dict] = None,
                          location: str = "", online: bool = True) -> dict:
    """Create a calendar event with a Teams link - Outlook emails the invite to
    the attendee automatically. Returns {eventId, joinUrl} or raises with a
    human explanation. `time_zone` names the clock `start_iso` is on (a
    wall time with no offset); `recurrence` is Graph's patternedRecurrence -
    a recurring series, as the Performance 1:1s make (Oct 27 2026).
    `online=False` with a `location` is an in-person meeting: no Teams link."""
    token = _graph_token()
    end = (datetime.fromisoformat(start_iso) + timedelta(minutes=minutes)).isoformat()
    r = httpx.post(f"{_GRAPH}/users/{organizer}/events",
                   headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
                   json={
                       "subject": subject,
                       "body": {"contentType": "text", "content": body_text},
                       "start": {"dateTime": start_iso, "timeZone": time_zone or "UTC"},
                       "end": {"dateTime": end, "timeZone": time_zone or "UTC"},
                       **({"recurrence": recurrence} if recurrence else {}),
                       "attendees": [{"emailAddress": {"address": attendee_email, "name": attendee_name},
                                      "type": "required"}]
                                    + [{"emailAddress": {"address": a["email"], "name": a.get("name") or a["email"]},
                                        "type": "required"} for a in (extra_attendees or [])],
                       **({"location": {"displayName": location}} if location else {}),
                       **({"isOnlineMeeting": True, "onlineMeetingProvider": "teamsForBusiness"} if online else {}),
                   }, timeout=30)
    if r.status_code == 403:
        raise HTTPException(424, "Microsoft Graph denied creating the meeting - grant the app "
                                 "'Calendars.ReadWrite' (application) in Entra and consent, then retry.")
    if not r.is_success:
        raise HTTPException(424, f"Could not create the Teams meeting: {r.text[:200]}")
    ev = r.json()
    return {"eventId": ev.get("id", ""),
            "joinUrl": ((ev.get("onlineMeeting") or {}).get("joinUrl", ""))}


def _graph_meeting_ids(h: dict, iv: HrInterview, db: Optional[Session] = None) -> tuple:
    """(organizer object id, onlineMeeting id) for this interview's Teams
    meeting, remembered on the row once found. Raises HTTPException: 404 =
    not found (yet), 424 = a permission or setup problem."""
    org = iv.organizer_email
    # /onlineMeetings rejects UPNs ("userId is not a GUID") - resolve the
    # organizer's directory object id first.
    u = httpx.get(f"{_GRAPH}/users/{org}", params={"$select": "id"}, headers=h, timeout=20)
    if not u.is_success:
        raise HTTPException(424, f"Could not resolve the organizer account: {u.text[:150]}")
    oid = u.json().get("id", "")
    if iv.online_meeting_id:
        return oid, iv.online_meeting_id
    if not iv.join_url:
        raise HTTPException(400, "No Teams meeting on this interview")

    def _find(join_url: str):
        rr = httpx.get(f"{_GRAPH}/users/{oid}/onlineMeetings",
                       params={"$filter": f"JoinWebUrl eq '{join_url}'"}, headers=h, timeout=30)
        if rr.status_code == 403:
            raise HTTPException(424, "Graph denied reading the meeting - this needs "
                                     "'OnlineMeetings.ReadWrite.All' (+ 'OnlineMeetingTranscript.Read.All' and "
                                     "'OnlineMeetingRecording.Read.All') AND a Teams application access policy for "
                                     "the organizer (New-CsApplicationAccessPolicy / Grant-CsApplicationAccessPolicy "
                                     "- takes ~30 min to apply).")
        if not rr.is_success:
            raise HTTPException(424, f"Meeting lookup failed ({rr.status_code}): {rr.text[:200]}")
        return rr.json().get("value", [])

    meetings = _find(iv.join_url)
    if not meetings and iv.event_id:
        # The joinUrl stored at scheduling time can drift from Graph's canonical
        # one (encoding/context) - re-read it from the calendar event and retry.
        ev = httpx.get(f"{_GRAPH}/users/{org}/events/{iv.event_id}",
                       params={"$select": "onlineMeeting"}, headers=h, timeout=30)
        if ev.is_success:
            fresh = ((ev.json().get("onlineMeeting") or {}).get("joinUrl") or "").strip()
            if fresh and fresh != iv.join_url:
                iv.join_url = fresh
                if db is not None:
                    db.commit()
                meetings = _find(fresh)
    if not meetings:
        raise HTTPException(404, "Could not find the Teams meeting under the organizer's account. "
                                 "If you granted the permissions/access policy recently, wait up to 30 minutes "
                                 "and retry.")
    iv.online_meeting_id = meetings[0]["id"]
    return oid, iv.online_meeting_id


def _graph_enable_recording(iv: HrInterview) -> str:
    """Make the Teams meeting record and transcribe itself from the first
    second (recordAutomatically). '' = on, else why it could not be - the
    interview goes ahead either way; the interviewer can still press Record."""
    try:
        h = {"Authorization": f"Bearer {_graph_token()}", "Content-Type": "application/json"}
        oid, mid = _graph_meeting_ids(h, iv)
        body = {"recordAutomatically": True, "allowRecording": True, "allowTranscription": True}
        r = httpx.patch(f"{_GRAPH}/users/{oid}/onlineMeetings/{mid}", headers=h, json=body, timeout=30)
        if r.status_code == 400:        # a tenant whose Graph does not know the two allow* options yet
            r = httpx.patch(f"{_GRAPH}/users/{oid}/onlineMeetings/{mid}", headers=h,
                            json={"recordAutomatically": True}, timeout=30)
        if r.status_code == 403:
            return ("Graph denied changing the meeting - grant 'OnlineMeetings.ReadWrite.All' and the Teams "
                    "application access policy for the organizer")
        if not r.is_success:
            return f"Teams did not accept auto-recording ({r.status_code}): {r.text[:160]}"
        return ""
    except HTTPException as e:
        return str(e.detail)
    except Exception as e:              # network - not worth failing the schedule over
        return f"Teams did not answer ({type(e).__name__})"


class ScheduleIn(BaseModel):
    template_id: str = ""        # '' = the role's questionnaire (or General); 'none' = no questionnaire
    at: str                      # ISO datetime (UTC or with offset)
    duration_min: int = 45
    subject: Optional[str] = ""
    interviewer_emails: List[str] = []   # who the interview is with - Nexus People; default = the scheduler
    replace_interview_id: str = ""       # reschedule: cancel this scheduled round first
    # 12/08/2026: "either it be a virtual interview or it is an in-person
    # interview" - a virtual one gets the Teams link, an in-person one the
    # address, and the candidate's invite says which.
    mode: str = "virtual"                # virtual | in_person
    location: str = ""                   # the address, for in_person
    # "What happens if the interview is already scheduled" (12/08/2026): the
    # round is only recorded - nothing is sent, it was booked outside Nexus.
    send_invite: bool = True


MAX_ADDRESS = 300


def _when_words(db: Session, at_iso: str, organizer: str) -> str:
    """'Monday, 12/14/2026 at 10:00 AM PST' on the organizer's clock - the
    invite itself shows the candidate the time on their own clock."""
    from zoneinfo import ZoneInfo
    import item_due
    t = datetime.fromisoformat(at_iso.replace("Z", "+00:00"))
    try:
        t = t.astimezone(ZoneInfo(item_due.zone_for(db, organizer) or "America/Los_Angeles"))
    except Exception:       # noqa: BLE001 - an unknown zone still says the time, in UTC
        pass
    return f"{t:%A, %m/%d/%Y} at {t:%I:%M %p}".replace(" 0", " ") + f" {t.tzname() or 'UTC'}"


# Neil, 12/28/2026: the invite says the call is recorded (_graph_enable_recording
# turns recording and the transcript on for every Teams interview; California
# asks for everyone's consent). Counsel reviews this wording.
RECORDING_NOTICE = ("This interview will be recorded and transcribed on Microsoft Teams, so the hiring team can review "
                    "it afterwards. If you would rather not be recorded, reply to this invite before the interview.")


def _invite_text(first: str, role: str, when: str, mode: str, location: str, with_whom: str) -> str:
    what = f"Your interview{f' for {role}' if role else ''} is scheduled for {when}."
    where = (f"It is an in-person interview at:\n{location}\n\nPlease arrive a few minutes early."
             if mode == "in_person" else
             "It is a virtual interview on Microsoft Teams - join with the Teams link in this invite.\n\n"
             + RECORDING_NOTICE)
    return f"Hi {first},\n\n{what}\n\n{where}\n\nInterviewing: {with_whom}"


def _graph_cancel_meeting(organizer: str, event_id: str) -> str:
    """Delete the calendar event (Outlook sends the cancellation). '' = ok."""
    if not (organizer and event_id):
        return ""
    try:
        r = httpx.delete(f"{_GRAPH}/users/{organizer}/events/{event_id}",
                         headers={"Authorization": f"Bearer {_graph_token()}"}, timeout=20)
        return "" if r.status_code in (204, 404) else f"Teams invite not withdrawn ({r.status_code})"
    except Exception as e:      # the round is canceled in Nexus either way
        return f"Teams invite not withdrawn ({type(e).__name__})"


# The interviewer's bell (schedule_interview); ref_id = the candidate, so it
# reads with the rest of the candidate's bells. Settled once the round is
# given, scored or canceled - for whoever is on no other round still to give -
# and by the half-hourly check (bell_checks/hiring.py).
INTERVIEW_ASK = "Interview - "
OPEN_ROUND = ("scheduled", "live")


def settle_round_asks(db: Session, iv: HrInterview) -> int:
    """This round is over: its interviewers' "Interview - <name>" bells are
    settled, except for anyone named on another round of the candidate still
    to give. Reads the session's own copy of each round, so a round canceled
    earlier in the same request (not flushed yet) counts as over."""
    import bell_settle
    others = (db.query(HrInterview).filter(HrInterview.candidate_id == iv.candidate_id, HrInterview.id != iv.id,
                                           HrInterview.status.in_(OPEN_ROUND)).all())
    still = {(e or "").strip().lower() for o in others if o.status in OPEN_ROUND for e in (o.interviewer_emails or [])}
    who = {(e or "").strip().lower() for e in (iv.interviewer_emails or [])} - still - {""}
    if not who:
        return 0
    return bell_settle.settle(db, ref_id=iv.candidate_id, recipients=who, types=("custom_alert",),
                              title_prefixes=(INTERVIEW_ASK,))


def _cancel_round(db: Session, iv: HrInterview, cand: HrCandidate, by: str, note: str) -> str:
    err = _graph_cancel_meeting(iv.organizer_email, iv.event_id)
    iv.status = "canceled"
    iv.updated_at = _now()
    # Nothing left to look for in Teams either.
    if iv.followup_status == "waiting":
        iv.followup_status, iv.followup_next_at, iv.followup_note = "", "", ""
    if iv.recording_status == "waiting":
        iv.recording_status, iv.recording_next_at, iv.recording_note = "", "", ""
    settle_round_asks(db, iv)
    db.add(HrStageEvent(id=str(uuid.uuid4()), candidate_id=cand.id, from_stage=cand.stage,
                        to_stage=cand.stage, note=note + (f" - {err}" if err else ""),
                        by_email=by, created_at=_now()))
    return err


def _next_interview_at(db: Session, cand_id: str, skip_id: str = "") -> str:
    rows = (db.query(HrInterview).filter(HrInterview.candidate_id == cand_id,
                                         HrInterview.status.in_(("scheduled", "live")),
                                         HrInterview.id != skip_id)
            .order_by(HrInterview.at).all())
    return rows[0].at if rows else ""


@router.post("/candidates/{cid}/interviews")
def schedule_interview(cid: str, body: ScheduleIn, user: dict = Depends(require_hr_write),
                       db: Session = Depends(get_db)):
    """Schedule an interview: date, time, who it is with, and the role's
    questionnaire. A Teams invite goes to the candidate AND the interviewers
    (Neil, Oct 8), and the candidate moves to Interview - from Applied/Screening,
    or back from Offer for another round."""
    from models import NexusEmployee
    cand = db.query(HrCandidate).filter(HrCandidate.id == cid).with_for_update().first()
    if not cand:
        raise HTTPException(404, "Candidate not found")
    _cand_scoped(cand, user, db)
    if cand.stage in ("hired", "rejected"):
        raise HTTPException(400, f"{cand.first_name} is already {cand.stage} - no interviews to schedule")
    if cand.stage == "offer":
        # Another round pulls them back to Interview - not while their offer
        # is out for signature, which would hire them from Interview.
        import hr_life_events as hle
        if hle.active_hire_event(db, cand.id):
            raise HTTPException(409, "Their offer letter is still open - void it first (on its card) "
                                     "before scheduling another round.")
    if not cand.email:
        raise HTTPException(400, "Add the candidate's email first - the invite goes there")
    try:
        when = datetime.fromisoformat(body.at.replace("Z", "+00:00"))
    except ValueError:
        raise HTTPException(400, "Pick a valid date and time")
    if when.tzinfo is None:
        when = when.replace(tzinfo=timezone.utc)
    at_iso = when.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")
    mode = (body.mode or "virtual").strip()
    if mode not in ("virtual", "in_person"):
        raise HTTPException(400, "Pick Virtual or In Person")
    location = " ".join((body.location or "").split()) if mode == "in_person" else ""
    if mode == "in_person" and not location:
        raise HTTPException(400, "Pick the address of the in-person interview")
    if len(location) > MAX_ADDRESS:
        raise HTTPException(400, "That address is too long")

    me = user["email"].lower()
    who = [e.strip().lower() for e in (body.interviewer_emails or []) if e and e.strip()] or [me]
    who = list(dict.fromkeys(who))
    known = {r.work_email for r in db.query(NexusEmployee).filter(NexusEmployee.work_email.in_(who)).all()}
    unknown = [e for e in who if e not in known and e != me]
    if unknown:
        raise HTTPException(400, f"Interviewers must be in Nexus People: {', '.join(unknown)}")

    replaced = None
    if body.replace_interview_id:
        replaced = (db.query(HrInterview).filter(HrInterview.id == body.replace_interview_id,
                                                  HrInterview.candidate_id == cid).first())
        if not replaced or replaced.status != "scheduled":
            raise HTTPException(409, "Only a round that hasn't started can be rescheduled")

    if body.template_id == "none":
        tpl = None
    elif body.template_id:
        tpl = db.query(HrInterviewTemplate).filter(HrInterviewTemplate.id == body.template_id).first()
    else:
        tpl = questionnaire_for(db, cand)
    cand_name = f"{cand.first_name} {cand.last_name}".strip()
    subject = (body.subject or "").strip() or f"Interview - {cand_name} ({cand.role_title or 'Nexus'})"
    names = _names(db, who)
    with_whom = ", ".join(names.get(e, e) for e in who)

    iv = HrInterview(id=str(uuid.uuid4()), candidate_id=cid,
                     template_id=tpl.id if tpl else "", template_name=tpl.name if tpl else "",
                     status="scheduled", at=at_iso, duration_min=max(15, min(240, body.duration_min)),
                     organizer_email=user["email"], interviewer_emails=who, mode=mode, location=location,
                     # The section's name is copied with each question, so a later
                     # rename or removal never changes an interview already held.
                     answers=[{"qid": q["id"], "q": q["q"], "group": q.get("group") or "competence",
                               "groupLabel": q["groupLabel"], "guide": q.get("guide") or "", "answer": "",
                               "score": None, "rationale": ""} for q in _with_labels(tpl.questions if tpl else [])],
                     created_by=user["email"], created_at=_now(), updated_at=_now())

    graph_error = ""
    if body.send_invite:
        try:
            meeting = _graph_create_meeting(
                user["email"], subject,
                _invite_text(cand.first_name, cand.role_title or "", _when_words(db, at_iso, user["email"]),
                             mode, location, with_whom),
                cand.email, cand_name, at_iso.replace("Z", "+00:00"), iv.duration_min,
                extra_attendees=[{"email": e, "name": names.get(e, e)} for e in who if e != me],
                location=location, online=mode == "virtual")
            iv.event_id = meeting["eventId"]
            iv.join_url = meeting["joinUrl"]
        except HTTPException as e:
            graph_error = str(e.detail)
        except httpx.HTTPError as e:
            graph_error = f"Microsoft did not answer ({type(e).__name__}) - check your calendar before trying again"
    if replaced and graph_error:
        # Withdrawing the old invite now would leave the candidate with a
        # cancellation and nothing in its place (12/28/2026).
        raise HTTPException(424, f"The new invite could not be sent, so nothing changed - the interview stays as it was. {graph_error}")
    record_note = ""
    if iv.join_url:
        # Record + transcribe from the first second, so nobody has to press
        # Record on the call. Best-effort: the invite is already out.
        why = _graph_enable_recording(iv)
        iv.auto_record = "on" if not why else f"failed: {why}"[:400]
        record_note = " - auto-recording on" if not why else " - auto-recording could not be turned on"

    if replaced:
        _cancel_round(db, replaced, cand, user["email"], "Interview rescheduled")
    # The next round coming up, not the last one booked.
    others = _next_interview_at(db, cand.id, skip_id=replaced.id if replaced else "")
    cand.interview_at = min(at_iso, others) if others else at_iso
    cand.updated_at = _now()
    where = f" in person at {location}" if mode == "in_person" else " (virtual)"
    sent = (" - booked outside Nexus, no invite sent" if not body.send_invite
            else " - invite sent" if iv.event_id else "")
    _advance_to_interview(db, cand, user["email"],
                          f"Interview {'rescheduled' if replaced else 'scheduled'} with {with_whom}{where}"
                          + sent + record_note, pull_back=True)
    see = (f"in person at {location}" if mode == "in_person" else "booked outside Nexus" if not body.send_invite
           else "see the Teams invite" if iv.event_id
           else "the Teams invite could not be sent, so ask HR for the link")
    for e in who:
        if e != me:
            _hr_notify(db, e, f"{INTERVIEW_ASK}{cand_name}",
                       f"You're interviewing {cand_name} ({cand.role_title or 'candidate'}) - {see}.",
                       ref_id=cand.id, requested_by=user["email"], action=hiring_bell_action(db, e, cand))
    db.add(iv)
    # Neil, Oct 14: when the interview is booked, the screening task's date
    # follows it - due the business day before.
    try:
        import hiring_screening
        db.flush()
        hiring_screening.follow_interview(db, cand)
    except Exception as e:   # noqa: BLE001 - never block the schedule
        print(f"[hiring] screening due date not moved for {cand.id}: {type(e).__name__}: {e}")
    db.commit()
    out = _ser_iv(iv, cand)
    out["inviteSent"] = bool(iv.event_id)
    out["graphError"] = graph_error
    return out


@router.post("/interviews/{iid}/cancel")
def cancel_interview(iid: str, user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    iv = _iv_scoped(db.query(HrInterview).filter(HrInterview.id == iid).with_for_update().first(), user, db)
    if iv.status != "scheduled":
        raise HTTPException(409, "Only a round that hasn't started can be canceled")
    cand = db.query(HrCandidate).filter(HrCandidate.id == iv.candidate_id).first()
    err = _cancel_round(db, iv, cand, user["email"], "Interview canceled")
    cand.interview_at = _next_interview_at(db, cand.id, skip_id=iv.id)
    cand.updated_at = _now()
    db.commit()
    out = _ser_iv(iv, cand)
    out["graphError"] = err
    return out


@router.get("/candidates/{cid}/interviews")
def candidate_interviews(cid: str, user: dict = Depends(require_hr_read), db: Session = Depends(get_db)):
    _cand_scoped(db.query(HrCandidate).filter(HrCandidate.id == cid).first(), user, db)
    rows = (db.query(HrInterview).filter(HrInterview.candidate_id == cid)
            .order_by(HrInterview.created_at.desc()).all())
    names = _names(db, list({e for i in rows for e in (i.interviewer_emails or [])}))
    return [_ser_iv(i) | {"interviewerNames": [names.get(e, e) for e in (i.interviewer_emails or [])]}
            for i in rows]


class InterviewPatch(BaseModel):
    status: Optional[str] = None          # live | completed
    answers: Optional[list] = None
    transcript: Optional[str] = None


@router.patch("/interviews/{iid}")
def update_interview(iid: str, body: InterviewPatch, background: BackgroundTasks = None,
                     user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    iv = _iv_scoped(db.query(HrInterview).filter(HrInterview.id == iid).with_for_update().first(), user, db)
    task = None
    if body.status in ("live", "completed") and body.status != iv.status:
        # A screen left open must not bring back a round someone canceled or finished.
        if iv.status not in (("scheduled",) if body.status == "live" else OPEN_ROUND):
            raise HTTPException(409, f"This interview is already {iv.status} - reload to see it.")
        cand = db.query(HrCandidate).filter(HrCandidate.id == iv.candidate_id).first()
        if body.status == "completed":
            task = _complete_round(db, iv, cand, user["email"])
        else:
            iv.status = "live"
            iv.started_at = iv.started_at or _now()
            _advance_to_interview(db, cand, user["email"], "Interview started")
    if body.answers is not None:
        iv.answers = body.answers
    if body.transcript is not None:
        iv.transcript = body.transcript[:200000]
        _save_transcript_file(db, iv)
    iv.updated_at = _now()
    db.commit()
    if task is not None and background is not None:
        from task_notify import notify_task_event
        background.add_task(notify_task_event, task.id, "assigned", user["email"])
    return _ser_iv(iv)


# ── Teams transcript pull ─────────────────────────────────────────────────────

@router.post("/interviews/{iid}/pull-transcript")
def pull_transcript(iid: str, user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    iv = _iv_scoped(db.query(HrInterview).filter(HrInterview.id == iid).first(), user, db)
    _fetch_transcript(db, iv)
    db.commit()
    return {"ok": True, "chars": len(iv.transcript)}


def _fetch_transcript(db: Session, iv: HrInterview) -> None:
    """Download the Teams transcript onto the interview (not committed).
    Raises HTTPException: 404 = not there YET (retry later), 400/424 = a
    setup problem a retry will not fix."""
    if not iv.join_url:
        raise HTTPException(400, "No Teams meeting on this interview - paste the transcript instead")
    h = {"Authorization": f"Bearer {_graph_token()}"}
    oid, mid = _graph_meeting_ids(h, iv, db)
    r = httpx.get(f"{_GRAPH}/users/{oid}/onlineMeetings/{mid}/transcripts", headers=h, timeout=30)
    if r.status_code in (401, 403):
        # Was reported as "no transcript yet" and retried for two hours.
        raise HTTPException(424, "Graph denied reading the transcript - grant 'OnlineMeetingTranscript.Read.All' "
                                 "(application) with admin consent, and make sure the organizer is in the Teams "
                                 "application access policy.")
    if not r.is_success and r.status_code != 404:
        raise HTTPException(424, f"Transcript lookup failed ({r.status_code}): {r.text[:200]}")
    if not r.is_success or not r.json().get("value"):
        raise HTTPException(404, "No transcript yet - make sure transcription was started in the meeting "
                                 "and the call has ended (Teams takes a few minutes to publish it).")
    tid = r.json()["value"][-1]["id"]
    r = httpx.get(f"{_GRAPH}/users/{oid}/onlineMeetings/{mid}/transcripts/{tid}/content",
                  params={"$format": "text/vtt"}, headers=h, timeout=60)
    if not r.is_success:
        raise HTTPException(424, f"Could not download the transcript: {r.text[:200]}")
    iv.transcript = r.text[:200000]
    iv.updated_at = _now()
    _save_transcript_file(db, iv)


# ── Recording + transcript as files (hr-docs, private) ───────────────────────
# The transcript text lives on the row for scoring; the files are what HR
# opens and what lands on the employee's profile once they are hired.

RECORDING_BACKOFF_MIN = (2, 5, 10, 15, 30, 30, 60, 60)    # Teams publishes a recording a while after the call
_MAX_RECORDING_BYTES = 2 * 1024 * 1024 * 1024


def _put_file(path: str, content, content_type: str) -> None:
    """Into the private hr-docs bucket (local files when storage is not
    configured, like Nexus Sign). `content`: bytes, or an open file, which is
    sent a piece at a time. Raises on failure. Long timeout: a recording is
    hundreds of MB."""
    from routers import esign
    from routers.hr import _DOC_BUCKET, _SUPABASE_URL, _storage_headers
    if esign._storage_configured():
        r = httpx.post(f"{_SUPABASE_URL}/storage/v1/object/{_DOC_BUCKET}/{path}",
                       headers={**_storage_headers(), "Content-Type": content_type, "x-upsert": "true"},
                       content=content, timeout=900)
        if not r.is_success:
            raise HTTPException(424, f"Storage refused the file ({r.status_code}): {r.text[:160]}")
        return
    esign._storage_put(_DOC_BUCKET, path, content if isinstance(content, bytes) else content.read(), content_type, upsert=True)


def _save_transcript_file(db: Session, iv: HrInterview) -> None:
    """The transcript as a .vtt next to the recording. Never raises - the text
    on the row is what scoring needs; the file is the record."""
    if not (iv.transcript or "").strip():
        return
    try:
        path = f"interviews/{iv.id}/transcript.vtt"
        _put_file(path, iv.transcript.encode("utf-8"), "text/vtt")
        iv.transcript_path = path
        _attach_to_employee(db, iv)
    except Exception as e:      # noqa: BLE001 - best effort by design
        print(f"[interviews] transcript file not saved for {iv.id}: {type(e).__name__}: {e}")


def _fetch_recording(db: Session, iv: HrInterview) -> None:
    """Copy the Teams recording onto the interview (not committed). Raises
    HTTPException: 404 = not published YET (retry later), 400/424 = a setup
    problem a retry will not fix."""
    if not iv.join_url:
        raise HTTPException(400, "No Teams meeting on this interview")
    h = {"Authorization": f"Bearer {_graph_token()}"}
    oid, mid = _graph_meeting_ids(h, iv, db)
    r = httpx.get(f"{_GRAPH}/users/{oid}/onlineMeetings/{mid}/recordings", headers=h, timeout=30)
    if r.status_code == 403:
        raise HTTPException(424, "Graph denied reading the recording - grant 'OnlineMeetingRecording.Read.All' "
                                 "(application) and consent.")
    if not r.is_success:
        raise HTTPException(424, f"Recording lookup failed ({r.status_code}): {r.text[:200]}")
    rows = r.json().get("value", [])
    if not rows:
        raise HTTPException(404, "No recording yet - Teams publishes it a few minutes after the call ends.")
    rid = rows[-1]["id"]
    path = f"interviews/{iv.id}/recording.mp4"
    # Through a file on disk, never held in memory: an hour of video is
    # hundreds of MB, and this runs in the API's own process (12/28/2026).
    with tempfile.TemporaryFile() as fh:
        size = 0
        with httpx.stream("GET", f"{_GRAPH}/users/{oid}/onlineMeetings/{mid}/recordings/{rid}/content",
                          headers=h, timeout=600, follow_redirects=True) as resp:
            if not resp.is_success:
                raise HTTPException(424, f"Could not download the recording ({resp.status_code})")
            for chunk in resp.iter_bytes(1024 * 1024):
                size += len(chunk)
                if size > _MAX_RECORDING_BYTES:
                    raise HTTPException(424, "The recording is larger than 2 GB - keep it in Teams/OneDrive instead.")
                fh.write(chunk)
        if not size:
            raise HTTPException(404, "The recording is still being processed - trying again later.")
        fh.seek(0)
        _put_file(path, fh, "video/mp4")
    iv.recording_path, iv.recording_size = path, size
    iv.updated_at = _now()
    _attach_to_employee(db, iv)


def _attach_to_employee(db: Session, iv: HrInterview) -> int:
    """Once the candidate is an employee, the recording and transcript are on
    their profile's Documents too (same object, no copy). Called when a file
    lands and when the hire happens, so the order never matters."""
    from models import HrDocument
    cand = db.query(HrCandidate).filter(HrCandidate.id == iv.candidate_id).first()
    if not cand or not cand.employee_id:
        return 0
    import hiring_screening
    day = hiring_screening.round_day(db, iv) or (iv.created_at or "")[:10]
    try:
        label = datetime.strptime(day, "%Y-%m-%d").strftime("%m/%d/%Y")
    except ValueError:
        label = day
    added = 0
    for path, name, size in ((iv.recording_path, f"Interview {label} - Recording.mp4", iv.recording_size or 0),
                             (iv.transcript_path, f"Interview {label} - Transcript.vtt",
                              len((iv.transcript or "").encode("utf-8")))):
        if not path:
            continue
        if db.query(HrDocument).filter(HrDocument.employee_id == cand.employee_id,
                                       HrDocument.storage_path == path).first():
            continue
        db.add(HrDocument(id=str(uuid.uuid4()), employee_id=cand.employee_id, kind="other", file_name=name,
                          storage_path=path, size_bytes=size, uploaded_by="interviews", created_at=_now()))
        added += 1
    return added


def attach_interview_files(db: Session, cand: HrCandidate) -> int:
    """Hook for the hire (routers/hr.create_employee_from_candidate): every
    round's recording and transcript onto the new employee's Documents."""
    n = 0
    for iv in db.query(HrInterview).filter(HrInterview.candidate_id == cand.id).all():
        n += _attach_to_employee(db, iv)
    return n


@router.get("/interviews/{iid}/file")
def interview_file(iid: str, kind: str = "recording", user: dict = Depends(require_hr_read),
                   db: Session = Depends(get_db)):
    """A short-lived link to the recording or the transcript file - the
    bucket is private."""
    from routers import esign
    from routers.hr import _DOC_BUCKET
    iv = _iv_scoped(db.query(HrInterview).filter(HrInterview.id == iid).first(), user, db)
    path = iv.recording_path if kind == "recording" else iv.transcript_path
    if not path:
        raise HTTPException(404, "Not on this interview yet")
    got = esign._storage_signed_url(_DOC_BUCKET, path, expires_in=600)
    if not got.is_success:
        raise HTTPException(424, f"Could not sign the link: {got.text[:160]}")
    return {"url": got.json()["url"], "expiresIn": 600, "size": iv.recording_size if kind == "recording" else 0}


@router.post("/interviews/{iid}/pull-recording")
def pull_recording(iid: str, user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    iv = _iv_scoped(db.query(HrInterview).filter(HrInterview.id == iid).first(), user, db)
    _fetch_recording(db, iv)
    iv.recording_status, iv.recording_next_at, iv.recording_note = "done", "", "Recording saved"
    db.commit()
    return _ser_iv(iv)


@router.get("/employees/{eid}/interviews")
def employee_interviews(eid: str, user: dict = Depends(require_hr_read), db: Session = Depends(get_db)):
    """The rounds the person went through before they were hired - the
    profile's Interviews tab."""
    from models import NexusEmployee
    from routers.hr import _assert_scope
    emp = db.query(NexusEmployee).filter(NexusEmployee.id == eid).first()
    if not emp:
        raise HTTPException(404, "Employee not found")
    _assert_scope(emp, hr_scope(user, db))
    cands = [c.id for c in db.query(HrCandidate).filter(HrCandidate.employee_id == eid).all()]
    if not cands:
        return []
    rows = (db.query(HrInterview).filter(HrInterview.candidate_id.in_(cands), HrInterview.status != "canceled")
            .order_by(HrInterview.at.desc()).all())
    names = _names(db, list({e for i in rows for e in (i.interviewer_emails or [])}))
    return [_ser_iv(i) | {"interviewerNames": [names.get(e, e) for e in (i.interviewer_emails or [])]}
            for i in rows]


# ── AI: auto-fill answers from the transcript, then calibrate scores ─────────

@router.post("/interviews/{iid}/autofill")
def autofill(iid: str, user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    iv = _iv_scoped(db.query(HrInterview).filter(HrInterview.id == iid).first(), user, db)
    if not iv.transcript:
        raise HTTPException(400, "No transcript yet - pull it from Teams or paste it first")
    if not iv.answers:
        raise HTTPException(400, "This interview has no questionnaire attached")
    _autofill(iv, only_blank=False)
    db.commit()
    return _ser_iv(iv)


def _autofill(iv: HrInterview, only_blank: bool) -> None:
    """Claude extracts each answer from the transcript. only_blank (End
    Interview's merge) keeps whatever the interviewer typed during the call
    and fills only what they left empty."""
    qs = [{"qid": a["qid"], "q": a["q"]} for a in iv.answers
          if not (only_blank and (a.get("answer") or "").strip())]
    if not qs:
        return
    text = _claude(
        "You are transcribing interview answers. Below is an interview transcript and the "
        "interviewer's questionnaire. For each question, extract the CANDIDATE's answer in their "
        "own words (condense to the substance, max ~120 words each). If a question was never "
        "asked or answered, use an empty string.\n\n"
        f"QUESTIONS (JSON): {json.dumps(qs)}\n\nTRANSCRIPT:\n{iv.transcript[:60000]}\n\n"
        "Reply with ONLY a JSON array: [{\"qid\": ..., \"answer\": ...}]", 4000)
    filled = {a["qid"]: a.get("answer", "") for a in _json_block(text) if isinstance(a, dict)}
    iv.answers = [{**a, "answer": (a.get("answer") if only_blank and (a.get("answer") or "").strip()
                                   else filled.get(a["qid"], a.get("answer", "")))} for a in iv.answers]
    iv.updated_at = _now()


@router.post("/interviews/{iid}/calibrate")
def calibrate(iid: str, user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    iv = _iv_scoped(db.query(HrInterview).filter(HrInterview.id == iid).first(), user, db)
    cand = _calibrate(db, iv, user["email"])
    db.commit()
    return _ser_iv(iv, cand)


def _calibrate(db: Session, iv: HrInterview, by: str) -> HrCandidate:
    answered = [a for a in (iv.answers or []) if (a.get("answer") or "").strip()]
    if not answered:
        raise HTTPException(400, "No answers to score - auto-fill from the transcript or type them in")
    cand = db.query(HrCandidate).filter(HrCandidate.id == iv.candidate_id).first()
    text = _claude(
        f"You are a hiring panel calibrator for the role \"{iv.template_name or (cand.role_title if cand else '')}\". "
        "Score each interview answer 0-10 (10 = outstanding, specific, credible; 0 = no/irrelevant answer) "
        "with a one-sentence rationale. Be a tough, fair grader - a typical decent answer is 5-6. Then give "
        "an overall 0-100 score (not just the average - weigh substance) and a 2-3 sentence verdict.\n\n"
        f"ANSWERS (JSON): {json.dumps([{'qid': a['qid'], 'q': a['q'], 'answer': a['answer']} for a in answered])}\n\n"
        "Reply with ONLY JSON: {\"scores\": [{\"qid\", \"score\", \"rationale\"}], \"total\": 0-100, \"summary\": \"...\"}", 3500)
    data = _json_block(text)
    by_qid = {s["qid"]: s for s in data.get("scores", []) if isinstance(s, dict)}
    iv.answers = [{**a, "score": by_qid.get(a["qid"], {}).get("score"),
                   "rationale": by_qid.get(a["qid"], {}).get("rationale", "")} for a in iv.answers]
    iv.total_score = float(max(0, min(100, data.get("total", 0))))
    iv.summary = str(data.get("summary", ""))[:2000]
    iv.status = "scored"
    iv.updated_at = _now()
    settle_round_asks(db, iv)
    _advance_to_interview(db, cand, by, f"Interview scored - {round(iv.total_score)}/100")
    return cand


# ── End Interview: take everything in and merge it (Neil, Oct 8) ─────────────
# "when we clicked end, it should just take all of this stuff in and merge it
# all" - and the transcript "might take a few minutes to publish". So End
# saves what the interviewer typed and hands the rest to Nexus: the follow-up
# keeps pulling the Teams transcript until it is published, fills the answers
# nobody typed, scores the interview and tells the interviewers. HR does not
# babysit buttons. Runs off the event loop (interview_followup_loop).

# Minutes before each transcript attempt (~2 hours in all). Teams usually
# publishes within minutes of the call ending.
FOLLOWUP_BACKOFF_MIN = (1, 2, 3, 5, 10, 15, 20, 30, 30)


class FinishIn(BaseModel):
    answers: Optional[list] = None


def _when(minutes: float) -> str:
    return (datetime.now(timezone.utc) + timedelta(minutes=minutes)).isoformat()


@router.post("/interviews/{iid}/finish")
def finish_interview(iid: str, body: FinishIn, background: BackgroundTasks = None,
                     user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    iv = _iv_scoped(db.query(HrInterview).filter(HrInterview.id == iid).with_for_update().first(), user, db)
    if iv.status not in ("scheduled", "live", "completed"):
        raise HTTPException(409, f"This interview is already {iv.status}")
    if body.answers is not None:
        iv.answers = body.answers
    cand = db.query(HrCandidate).filter(HrCandidate.id == iv.candidate_id).first()
    task = _complete_round(db, iv, cand, user["email"]) if iv.status != "completed" else None
    iv.followup_status = "waiting"
    iv.followup_attempts = 0
    iv.followup_next_at = _now()
    iv.followup_note = ("Waiting for Teams to publish the transcript" if iv.join_url and not iv.transcript
                        else "Scoring the answers" if ai_on() else "Saving the answers")
    if iv.join_url and not iv.recording_path:
        # The recording comes a while after the transcript - its own wait,
        # so scoring never holds for it and it never holds for scoring.
        iv.recording_status, iv.recording_attempts, iv.recording_next_at = "waiting", 0, _now()
        iv.recording_note = "Waiting for Teams to publish the recording"
    iv.updated_at = _now()
    db.commit()
    if task is not None and background is not None:
        from task_notify import notify_task_event
        background.add_task(notify_task_event, task.id, "assigned", user["email"])
    return _ser_iv(iv, cand)


def _complete_round(db: Session, iv: HrInterview, cand: Optional[HrCandidate], by: str):
    """The round is over. With no other round still coming, the candidate
    moves to Decision (Neil, Oct 19: "interview over and then you take a
    decision") - returns the new "Decide on" task. Not committed."""
    iv.status = "completed"
    iv.started_at = iv.started_at or _now()
    iv.completed_at = _now()
    settle_round_asks(db, iv)
    _advance_to_interview(db, cand, by, "Interview completed")
    if cand is None or cand.stage != "interview":
        return None
    more = (db.query(HrInterview).filter(HrInterview.candidate_id == cand.id, HrInterview.id != iv.id,
                                         HrInterview.status.in_(("scheduled", "live"))).first())
    if more is not None:
        return None
    import hiring_decision
    return hiring_decision.enter(db, cand, by)


@router.post("/interviews/{iid}/followup")
def followup_now(iid: str, user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    """Retry Now - one follow-up step immediately instead of at the next tick."""
    iv = _iv_scoped(db.query(HrInterview).filter(HrInterview.id == iid).with_for_update().first(), user, db)
    if iv.followup_status not in ("waiting", "failed"):
        raise HTTPException(409, "Nothing is waiting on this interview")
    iv.followup_status = "waiting"
    followup_step(db, iv)
    db.commit()
    return _ser_iv(iv)


def _tell(db: Session, iv: HrInterview, title: str, body: str) -> None:
    cand = db.query(HrCandidate).filter(HrCandidate.id == iv.candidate_id).first()
    for to in {(iv.organizer_email or "").lower(), *[(e or "").lower() for e in (iv.interviewer_emails or [])]} - {""}:
        _hr_notify(db, to, title, body, ref_id=iv.candidate_id, requested_by="nexus",
                   action=hiring_bell_action(db, to, cand) if cand is not None
                   else {"view": "hr", "sub": f"hr-hiring-{iv.candidate_id}"})


def followup_step(db: Session, iv: HrInterview) -> None:
    """One step of the merge. Never raises; leaves the interview either done,
    failed (with why) or waiting with the next try scheduled. Not committed."""
    cand = db.query(HrCandidate).filter(HrCandidate.id == iv.candidate_id).first()
    name = f"{cand.first_name} {cand.last_name}".strip() if cand else "the candidate"
    attempts = (iv.followup_attempts or 0) + 1
    iv.followup_attempts = attempts
    out_of_time = attempts > len(FOLLOWUP_BACKOFF_MIN)
    setup_problem = ""
    # Started by the clock, not End Interview (start_after_meeting): nobody
    # said the interview happened, so only a transcript proves it did.
    auto = iv.status in ("scheduled", "live")
    if iv.join_url and not iv.transcript:
        try:
            _fetch_transcript(db, iv)
        except HTTPException as e:
            if e.status_code == 404 and not out_of_time:
                iv.followup_note = "Waiting for Teams to publish the transcript"
                iv.followup_next_at = _when(FOLLOWUP_BACKOFF_MIN[attempts - 1])
                return
            if e.status_code == 404 and auto:
                # A no-show or a meeting held elsewhere - say so quietly, no bells.
                iv.followup_status, iv.followup_next_at = "failed", ""
                iv.followup_note = "No Teams transcript - if the interview happened, click End Interview."
                return
            setup_problem = str(e.detail)
        except Exception as e:     # network - try again later
            if not out_of_time:
                iv.followup_note = f"Teams did not answer ({type(e).__name__}) - trying again"
                iv.followup_next_at = _when(FOLLOWUP_BACKOFF_MIN[attempts - 1])
                return
            setup_problem = f"Teams did not answer ({type(e).__name__})"
    if auto and iv.transcript:
        _complete_round(db, iv, cand, "nexus")     # the transcript proves the interview happened
    if not ai_on():
        # AI is off (ai_switch): nothing is scored. The transcript stays on the
        # round for the record and the follow-up simply ends - no bell, never
        # a "not scored" failure for something that was switched off.
        typed = any((a.get("answer") or "").strip() for a in (iv.answers or []))
        iv.followup_status, iv.followup_next_at = "done", ""
        iv.followup_note = ("Transcript saved" if iv.transcript else "Answers saved" if typed
                            else "Interview over")
        return
    try:
        if iv.transcript and iv.answers:
            _autofill(iv, only_blank=True)
        if any((a.get("answer") or "").strip() for a in (iv.answers or [])):
            _calibrate(db, iv, "nexus")
            iv.followup_status, iv.followup_next_at = "done", ""
            iv.followup_note = ("Scored from the transcript and your notes" if iv.transcript
                                else f"Scored from the typed answers - no transcript ({setup_problem or 'none'})")
            _tell(db, iv, f"Interview Scored - {name}",
                  f"{name}: {round(iv.total_score)}/100. {iv.summary[:300]}")
            return
        if iv.transcript and not iv.answers:
            iv.followup_status, iv.followup_next_at = "done", ""
            iv.followup_note = "Transcript saved - this round had no questionnaire to score"
            _tell(db, iv, f"Interview Transcript Saved - {name}", "The Teams transcript is on the interview.")
            return
    except HTTPException as e:
        setup_problem = setup_problem or str(e.detail)
    except Exception as e:         # the AI call failed - retry
        if not out_of_time:
            iv.followup_note = f"Scoring did not finish ({type(e).__name__}) - trying again"
            iv.followup_next_at = _when(FOLLOWUP_BACKOFF_MIN[attempts - 1])
            return
        setup_problem = f"Scoring did not finish ({type(e).__name__})"
    iv.followup_status, iv.followup_next_at = "failed", ""
    nothing = not iv.transcript and not any((a.get("answer") or "").strip() for a in (iv.answers or []))
    iv.followup_note = (setup_problem or "No transcript and no typed answers to score") + \
        (" - paste the transcript or type the answers, then Retry." if nothing else " - fix that, then Retry.")
    _tell(db, iv, f"Interview Not Scored - {name}", iv.followup_note)


def recording_step(db: Session, iv: HrInterview) -> None:
    """One try at the recording. Never raises; leaves it done, failed (with
    why) or waiting with the next try scheduled. Not committed."""
    cand = db.query(HrCandidate).filter(HrCandidate.id == iv.candidate_id).first()
    name = f"{cand.first_name} {cand.last_name}".strip() if cand else "the candidate"
    attempts = (iv.recording_attempts or 0) + 1
    iv.recording_attempts = attempts
    out_of_time = attempts > len(RECORDING_BACKOFF_MIN)
    try:
        _fetch_recording(db, iv)
    except HTTPException as e:
        if e.status_code == 404 and not out_of_time:
            iv.recording_note = "Waiting for Teams to publish the recording"
            iv.recording_next_at = _when(RECORDING_BACKOFF_MIN[attempts - 1])
            return
        why = str(e.detail)
        if e.status_code == 404 and iv.status in ("scheduled", "live", "canceled"):
            # Nobody ended this round: a no-show, or it was held elsewhere. Said
            # on the round, no bell - as the transcript's follow-up does.
            iv.recording_status, iv.recording_next_at = "failed", ""
            iv.recording_note = "No Teams recording - if the interview happened, click Pull Recording."
            return
    except Exception as e:
        if not out_of_time:
            iv.recording_note = f"Teams did not answer ({type(e).__name__}) - trying again"
            iv.recording_next_at = _when(RECORDING_BACKOFF_MIN[attempts - 1])
            return
        why = f"Teams did not answer ({type(e).__name__})"
    else:
        iv.recording_status, iv.recording_next_at = "done", ""
        iv.recording_note = "Recording saved"
        _tell(db, iv, f"Interview Recording Saved - {name}",
              "The Teams recording and transcript are on the interview" + (" and on their profile." if cand and cand.employee_id else "."))
        return
    iv.recording_status, iv.recording_next_at = "failed", ""
    iv.recording_note = why + " - fix that, then Pull Recording."
    _tell(db, iv, f"Interview Recording Not Saved - {name}", iv.recording_note)


# Minutes after a meeting's scheduled end before Nexus looks for its
# transcript by itself (Neil, Oct 19: the transcript was "not operational" -
# it only ever started when someone clicked End Interview).
AFTER_MEETING_MIN = 15


def start_after_meeting(db: Session, limit: int = 20) -> int:
    """Rounds whose meeting time is over but nobody clicked End Interview: start
    the same follow-up (transcript, then recording). Not committed."""
    cutoff = datetime.now(timezone.utc) - timedelta(minutes=AFTER_MEETING_MIN)
    n = 0
    for iv in (db.query(HrInterview).filter(HrInterview.status.in_(("scheduled", "live")),
                                            HrInterview.join_url != "", HrInterview.followup_status == "",
                                            HrInterview.at != "", HrInterview.at <= cutoff.isoformat())
               .order_by(HrInterview.at).limit(limit).all()):
        try:
            start = datetime.fromisoformat(iv.at.replace("Z", "+00:00"))
        except ValueError:
            continue
        if start.tzinfo is None:
            start = start.replace(tzinfo=timezone.utc)
        if start + timedelta(minutes=iv.duration_min or 45) > cutoff:
            continue
        iv.followup_status, iv.followup_attempts, iv.followup_next_at = "waiting", 0, _now()
        iv.followup_note = "The meeting is over - looking for the Teams transcript"
        if not iv.recording_path and not iv.recording_status:
            iv.recording_status, iv.recording_attempts, iv.recording_next_at = "waiting", 0, _now()
            iv.recording_note = "Waiting for Teams to publish the recording"
        n += 1
    return n


def process_followups(limit: int = 10) -> int:
    if job_switch.off("interview_followup"):   # Workflows > Automations switch
        return 0
    from database import SessionLocal
    db = SessionLocal()
    n = 0
    try:
        if start_after_meeting(db):
            db.commit()
        now = _now()
        ids = [r.id for r in db.query(HrInterview).filter(HrInterview.followup_status == "waiting",
                                                           HrInterview.followup_next_at != "",
                                                           HrInterview.followup_next_at <= now)
               .order_by(HrInterview.followup_next_at).limit(limit).all()]
        for iid in ids:
            iv = (db.query(HrInterview).filter(HrInterview.id == iid, HrInterview.followup_status == "waiting")
                  .with_for_update().first())
            if iv:
                followup_step(db, iv)
                db.commit()
                n += 1
        ids = [r.id for r in db.query(HrInterview).filter(HrInterview.recording_status == "waiting",
                                                           HrInterview.recording_next_at != "",
                                                           HrInterview.recording_next_at <= now)
               .order_by(HrInterview.recording_next_at).limit(limit).all()]
        for iid in ids:
            iv = (db.query(HrInterview).filter(HrInterview.id == iid, HrInterview.recording_status == "waiting")
                  .with_for_update().first())
            if iv:
                recording_step(db, iv)
                db.commit()
                n += 1
    finally:
        db.close()
    return n


async def interview_followup_loop():
    """Off the event loop: Graph + Claude calls block (CLAUDE.md)."""
    import asyncio
    await asyncio.sleep(80)
    while True:
        try:
            await asyncio.to_thread(process_followups)
        except Exception as e:
            print(f"[interviews] follow-up pass failed: {e}")
        await asyncio.sleep(45)


# ── Leaderboard + final round ─────────────────────────────────────────────────

@router.get("/interviews/leaderboard")
def leaderboard(template_id: str = "", user: dict = Depends(require_hr_read), db: Session = Depends(get_db)):
    q = db.query(HrInterview).filter(HrInterview.status == "scored")
    if template_id:
        q = q.filter(HrInterview.template_id == template_id)
    rows = q.order_by(HrInterview.total_score.desc()).limit(50).all()
    scope = hr_scope(user, db)
    out = []
    for i in rows:
        cand = db.query(HrCandidate).filter(HrCandidate.id == i.candidate_id).first()
        # Rejected candidates are out of the running - no place on the board.
        if not cand or cand.stage == "rejected":
            continue
        # Company-scoped admins only see their companies' candidates.
        if scope is not None and (cand.company or "") not in scope:
            continue
        d = _ser_iv(i, cand)
        d["candidateStage"] = cand.stage
        out.append(d)
    return out


class RecommendIn(BaseModel):
    template_id: str = ""


@router.post("/interviews/recommend")
def recommend_hire(body: RecommendIn, user: dict = Depends(require_hr_read), db: Session = Depends(get_db)):
    """AI head-to-head: compare the calibrated candidates for a role on the
    SUBSTANCE of their answers (not just totals) and recommend whom to hire."""
    q = db.query(HrInterview).filter(HrInterview.status == "scored")
    if body.template_id:
        q = q.filter(HrInterview.template_id == body.template_id)
    ivs = q.order_by(HrInterview.total_score.desc()).limit(12).all()
    scope = hr_scope(user, db)
    packs = []
    for iv in ivs:
        cand = db.query(HrCandidate).filter(HrCandidate.id == iv.candidate_id).first()
        if not cand or cand.stage in ("rejected", "hired"):
            continue   # only live contenders get compared
        if scope is not None and (cand.company or "") not in scope:
            continue   # scoped admins compare only their companies' candidates
        packs.append({
            "name": f"{cand.first_name} {cand.last_name}".strip() if cand else iv.candidate_id,
            "total": round(iv.total_score or 0),
            "verdict": iv.summary or "",
            "answers": [{"q": a["q"], "answer": (a.get("answer") or "")[:400], "score": a.get("score")}
                        for a in (iv.answers or []) if (a.get("answer") or "").strip()],
        })
    if len(packs) < 2:
        raise HTTPException(400, "Need at least two calibrated candidates still in the running to compare")
    packs = packs[:8]
    role = ivs[0].template_name or "the role"
    text = _claude(
        f"You are the final hiring panel for \"{role}\". Below are the calibrated interviews. "
        "Compare candidates on SUBSTANCE - depth of understanding, credibility, specificity, risk - "
        "not just the numeric totals (a 9 with shallow answers can lose to an 8 with real depth). "
        "Recommend exactly one hire (or 'none' if nobody clears the bar), name a runner-up if close, "
        "and be direct about each person's strengths and concerns.\n\n"
        f"CANDIDATES (JSON): {json.dumps(packs)}\n\n"
        "Reply with ONLY JSON: {\"pick\": \"name or none\", \"reasoning\": \"3-5 sentences on why, "
        "referencing specific answers\", \"runnerUp\": \"name or ''\", "
        "\"comparison\": [{\"name\", \"strengths\", \"concerns\"}]}", 3000)
    return _json_block(text)


class FinalRoundIn(BaseModel):
    at: str
    duration_min: int = 30


@router.post("/interviews/{iid}/final-round")
def invite_final_round(iid: str, body: FinalRoundIn, background: BackgroundTasks = None,
                       user: dict = Depends(require_hr_write), db: Session = Depends(get_db)):
    """The Leaderboard's Final Round: a Teams meeting with a scored candidate.
    It goes through Decision like every hire (Neil, Oct 19) - never straight
    to Offer - and only while AI scoring is on (the Leaderboard is hidden
    otherwise). Everything is checked before the invite goes out."""
    if not ai_on():
        raise HTTPException(409, "AI scoring is off - the Leaderboard and Final Round are not available.")
    iv = _iv_scoped(db.query(HrInterview).filter(HrInterview.id == iid).first(), user, db)
    cand = db.query(HrCandidate).filter(HrCandidate.id == iv.candidate_id).with_for_update().first()
    if not (cand and cand.email):
        raise HTTPException(404, "Interview/candidate not found (or candidate has no email)")
    if cand.stage in ("rejected", "hired"):
        raise HTTPException(409, f"{cand.first_name} is {cand.stage} - no final round.")
    if iv.status != "scored" or iv.total_score is None:
        raise HTTPException(409, "Only a scored interview can lead to a final round.")
    score = round(iv.total_score)
    try:
        when = datetime.fromisoformat(body.at.replace("Z", "+00:00"))
    except ValueError:
        raise HTTPException(400, "Pick a valid date and time")
    if when.tzinfo is None:
        when = when.replace(tzinfo=timezone.utc)
    cand_name = f"{cand.first_name} {cand.last_name}".strip()
    meeting = _graph_create_meeting(
        user["email"], f"Final Round - {cand_name}",
        f"Hi {cand.first_name},\n\nGreat news - we'd like to move you to the final round. "
        "Join with the Teams link in this invite.\n", cand.email, cand_name,
        when.isoformat(), max(15, min(240, body.duration_min)))
    task = None
    if cand.stage in ("applied", "screening", "interview"):
        # Through Decision, the normal path: the "Decide on" task for the
        # interviewers and the department head.
        import hiring_decision
        task = hiring_decision.enter(db, cand, user["email"], f"Invited to the final round - scored {score}/100")
    else:
        db.add(HrStageEvent(id=str(uuid.uuid4()), candidate_id=cand.id, from_stage=cand.stage, to_stage=cand.stage,
                            note=f"Invited to the final round - scored {score}/100", by_email=user["email"],
                            created_at=_now()))
    cand.updated_at = _now()
    if (iv.created_by or "").lower() != user["email"].lower():
        _hr_notify(db, iv.created_by, f"Final Round Booked - {cand_name}",
                   f"{cand_name} (scored {score}) is invited to the final round.",
                   ref_id=cand.id, action=hiring_bell_action(db, iv.created_by, cand))
    db.commit()
    if task is not None and background is not None:
        from task_notify import notify_task_event
        background.add_task(notify_task_event, task.id, "assigned", user["email"])
    return {"ok": True, "joinUrl": meeting["joinUrl"], "stage": cand.stage}
