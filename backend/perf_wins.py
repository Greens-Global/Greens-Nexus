"""My Wins and the teammate's page (Neil, 12/21/2026: "How can we really make
this feel fun and exciting and not horrible for the user? It should be
compliant but the culture of it should be good and feel like a real win").

A person's page opens with what went well, in one plain sentence made from
their real numbers by RULES (no AI), and My Wins collects itself:

  goal     a goal they reached (PerfGoal.reached_at), with their own words;
  kudos    a kudos they received that nobody took down;
  kpi      a storage site's best month yet (perf_kpis.best_months);
  own      one they wrote down themselves (PerfWin).

It reads what is already theirs - nothing here is hidden from them, nothing
compares them with anyone, and nothing is praised that did not happen: with
nothing to say yet the page says hello and no more. The self review starts
from the same list (`for_period`), so nobody starts from a blank page.
"""
from __future__ import annotations

from datetime import date, datetime, timedelta, timezone

from fastapi import HTTPException

import models
import perf_kpis
import perf_metrics
import performance as perf

MAX = 12


def _low(s) -> str:
    return (s or "").strip().lower()


def _us(day: str) -> str:
    try:
        return date.fromisoformat((day or "")[:10]).strftime("%m/%d/%Y")
    except ValueError:
        return ""


_day = perf.local_day


def for_period(db, email: str, start: str, end: str) -> list:
    """The person's wins between two days, newest first."""
    em = _low(email)
    out = []
    for g in (db.query(models.PerfGoal).filter(models.PerfGoal.owner_email == em, models.PerfGoal.level == "personal",
                                               models.PerfGoal.reached_at != "").all()):
        on = _day(g.reached_at)
        early = perf.early_words(g, on).strip()
        line = f"Goal reached {_us(on)}" + (f", {early}" if early else "")
        out.append({"id": f"goal:{g.id}", "kind": "goal", "title": g.title, "day": on,
                    "line": f"{line}. {g.reached_note}" if (g.reached_note or "").strip() else line})
    K = models.PerfKudos
    for k in db.query(K).filter(K.to_email == em, K.hidden_at == "").all():
        text = " ".join((k.message or "").split())
        out.append({"id": f"kudos:{k.id}", "kind": "kudos", "title": f"Thanked by {perf.name_of(db, k.from_email)}", "day": _day(k.created_at),
                    "line": f'"{text[:160]}{"..." if len(text) > 160 else ""}"'})
    for label, on, shown, site in perf_kpis.best_months(db, em):
        out.append({"id": f"kpi:{label}:{on}", "kind": "kpi", "title": f"Best month yet: {label}", "day": on,
                    "line": f"{shown} at {site} at the end of {date.fromisoformat(on).strftime('%B %Y')}"})
    for w in db.query(models.PerfWin).filter(models.PerfWin.email == em, models.PerfWin.removed_at == "").all():
        out.append({"id": f"own:{w.id}", "kind": "own", "title": w.text or "", "day": w.on_day or _day(w.created_at), "line": _us(w.on_day or _day(w.created_at)),
                    "mine": True})
    out = [w for w in out if start <= (w["day"] or "") <= end]
    out.sort(key=lambda w: w["day"], reverse=True)
    return out


def add(db, user: dict, text: str) -> models.PerfWin:
    text = " ".join((text or "").split())
    if len(text) < 3:
        raise HTTPException(400, "Say what went well.")
    me = _low(user.get("email"))
    emp = perf.employee(db, me)
    w = models.PerfWin(id=perf.new_id(), email=me, company_id=(emp.company if emp else "") or "", text=text[:300],
                       on_day=perf.local_today(), created_at=perf.now_iso(), removed_at="")
    db.add(w)
    return w


def _own(db, user: dict, wid: str) -> models.PerfWin:
    w = db.get(models.PerfWin, wid)
    if w is None or w.email != _low(user.get("email")) or w.removed_at:
        raise HTTPException(404, "Win not found")
    return w


def reword(db, user: dict, wid: str, text: str) -> None:
    w = _own(db, user, wid)
    text = " ".join((text or "").split())
    if len(text) < 3:
        raise HTTPException(400, "Say what went well.")
    w.text = text[:300]


def remove(db, user: dict, wid: str) -> None:
    _own(db, user, wid).removed_at = perf.now_iso()


def _count(n: int, one: str, many: str) -> str:
    words = {1: "one", 2: "two", 3: "three", 4: "four", 5: "five", 6: "six", 7: "seven", 8: "eight", 9: "nine"}
    return f"{words.get(n, n)} {one if n == 1 else many}"


def _join(parts: list) -> str:
    return parts[0] if len(parts) == 1 else f"{', '.join(parts[:-1])} and {parts[-1]}"


def words(first: str, kpis: list, wins: list, site_line: str = "") -> tuple:
    """(hello, sentence). "Good quarter so far" is said only when something
    this quarter earned it."""
    goals = sum(1 for w in wins if w["kind"] == "goal")
    thanks = len({w["title"] for w in wins if w["kind"] == "kudos"})
    c = perf_kpis.counts(kpis)
    good = bool(goals or thanks or (c["measured"] and c["met"] * 2 > c["measured"]))
    hello = (f"Good quarter so far, {first}." if first else "Good quarter so far.") if good else (f"Hello, {first}." if first else "Hello.")
    did = []
    if goals:
        did.append(f"You reached {_count(goals, 'goal', 'goals')}")
    if thanks:
        n = _count(thanks, "person", "people")
        did.append(f"{n if did else n[0].upper() + n[1:]} thanked you")
    out = [site_line] if site_line else []
    if did:
        out.append(f"{_join(did)}.")
    if c["met"] * 2 > c["measured"]:                    # the page's own line says the count either way
        out.append(f"{c['met']} of {c['measured']} KPIs {'is' if c['measured'] == 1 else 'are'} on target this month.")
    return hello, " ".join(out) or "Pick one thing you want to be proud of this quarter."


def _site_line(db, email: str, kpis: list, q_start: str, today: str) -> str:
    """"Oceanside is 91% rented, up 2 points since October 1." - only a rise."""
    row = next((k for k in kpis if k["key"] == "site:occupancy" and k["value"] is not None), None)
    if row is None:
        return ""
    name = perf_kpis.site_name(db, row["site"])
    first = next((d for f in perf_kpis.site_list(row["site"])[:1] for d, _c in perf_kpis._snaps(db, f) if d >= q_start), "")
    before = perf_kpis.site_value(db, "site:occupancy", row["site"], first, first) if first and first < today else None
    up = round(row["value"] - before, 1) if before is not None else 0
    many = name == "All Sites" or len(perf_kpis.site_list(row["site"])) > 1
    line = f"{name} {'are' if many else 'is'} {row['display']} rented"
    if up >= 0.5:
        n = perf_kpis.display(up, "")
        line += f", up {n} {'point' if n == '1' else 'points'} since {date.fromisoformat(first).strftime('%B')}"
    return line + "."


def home(db, user: dict) -> dict:
    """The teammate's page above their goals: the words, their KPIs, their
    wins this quarter, and any goal reached that they have not seen the card
    for. Commits nothing - the route does (a goal may be stamped reached)."""
    me = _low(user.get("email"))
    today = perf.local_today()
    q_start, _ = perf_metrics.quarter_period(date.fromisoformat(today))
    mine = (db.query(models.PerfGoal).filter(models.PerfGoal.owner_email == me, models.PerfGoal.level == "personal",
                                             models.PerfGoal.archived_at == "").all())
    for g in mine:
        g.status = perf.computed_status(g, today, perf.refresh_metric(db, g, today))
        perf.settle_reached(db, g, g.status)
    db.flush()
    kpis = perf_kpis.for_people(db, [me], trends=True, today=today)[me]
    wins = for_period(db, me, q_start, today)
    emp = perf.employee(db, me)
    first = ((emp.first_name if emp else "") or perf.name_of(db, me).split(" ")[0] or "").strip()
    first = "" if "@" in first else first
    hello, sentence = words(first, kpis, wins, _site_line(db, me, kpis, q_start, today))
    if db.query(models.PerfPlan.id).filter(models.PerfPlan.employee_email == me, models.PerfPlan.status == "active").first() is not None:
        # Someone on an improvement plan reads the facts, never "good quarter":
        # the page must not say the opposite of what they were told in writing.
        hello = f"Hello, {first}." if first else "Hello."
    floor = (datetime.now(timezone.utc) - timedelta(days=30)).isoformat()
    mgr = _low(emp.manager_email) if emp is not None else ""
    fresh = [g for g in mine if g.reached_at and not g.celebrated_at and g.reached_at >= floor]
    return {"hello": hello, "sentence": sentence, "kpis": kpis, "kpiCounts": perf_kpis.counts(kpis), "wins": wins[:MAX], "first": first,
            "reached": [{"id": g.id, "title": g.title, "early": perf.early_words(g).strip(),
                         "manager": perf.name_of(db, mgr).split(" ")[0] if mgr else ""} for g in sorted(fresh, key=lambda g: g.reached_at)]}
