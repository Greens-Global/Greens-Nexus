"""Close out the India team's time sheet periods that were paid outside Nexus
(Neil, 12/08/2026: "close November. December will be the first invoiced
month"). FOR HR TO REVIEW AND RUN - nothing runs it on its own.

The India team was paid outside Nexus through November 2026, so no India pay
period before December was reviewed or signed here and every one of them is
still open. This finalizes each of those periods through HR's own Finalize
Without Employee Signature steps (timesheet_review.close_out_outside_nexus),
with the reason "Paid outside Nexus": any envelope is voided and logged, the
approval row and the review history carry the reason, the period is locked at
the pay the Time Sheet shows that day, and the priority notices that pointed
at it are marked done. No contractor invoice is drafted for a closed-out
period and no Workflows event fires.

From the periods that END on or after 12/01/2026
(timesheet_review.REVIEW_INDIA_FROM) India goes through review and the
person's signature like everyone else, and that signature drafts the
contractor's invoice - this script refuses those.

Run it BEFORE changing anyone's Employment Type to Contractor: the India
Contractor pay policy starts 11/01/2026 and applies by that field, so a
November still open when the field changes would re-price under the policy.
A closed-out month is frozen and never re-prices.

What it picks, by default: every pay period of a person who works in India
that ended from 10/01/2026 (the review launch) through 11/30/2026, has a
punch in it and is not finalized - October and November for a monthly fee,
the bi-weekly periods in between for an hourly rate. --all also takes every
older unfinalized period with hours, back to the first punch. --only limits
it to the listed people.

Dry run by default (prints the plan, writes nothing); --apply writes it, one
period per commit, and a period that is refused (for instance one with a
punch still running, or the HR person's OWN time sheet - another HR person
closes that one) is reported and skipped:

    python closeout_india_periods.py --actor hr.person@greensglobal.com          # dry run
    python closeout_india_periods.py --actor hr.person@greensglobal.com --apply

Each person gets the ordinary "Time Sheet Finalized" bell for each period,
and the company's HR contact the ordinary "ready for the export" bell once
everyone's period is final - those months were paid outside Nexus, so
nothing is exported for them.

Uses DATABASE_URL like the app. Take a backup first; the result is undone
per person with HR's Unlock on the period, like any finalize.
"""
import argparse

from fastapi import HTTPException

import database
import models
import timesheet_review as tsr


def plan(db, *, every_period: bool = False, only: set | None = None) -> list:
    """[(email, start, end, why)] - each India period to close out, oldest first."""
    cutoff = tsr.REVIEW_INDIA_FROM
    tc = tsr._tc()
    india = {}
    for emp in db.query(models.NexusEmployee).filter(models.NexusEmployee.work_email != "").all():
        em = (emp.work_email or "").strip().lower()
        if em and (only is None or em in only) and tsr.in_india(db, em, emp):
            india[em] = emp
    out = {}
    for r in (db.query(models.TimesheetReview)
              .filter(models.TimesheetReview.period_end < cutoff,
                      models.TimesheetReview.status.notin_(("completed", "retired"))).all()):
        if r.employee_email in india and not tc._finalized_row(db, r.employee_email, r.period_start, r.period_end):
            out[(r.employee_email, r.period_start)] = (
                r.period_end, f"review {r.status}" + (" with an envelope out" if r.sign_request_id else ""))
    for em in sorted(india):
        days = {d for (d,) in db.query(models.TimePunch.local_date)
                .filter(models.TimePunch.employee_email == em, models.TimePunch.voided == 0,
                        models.TimePunch.local_date < cutoff).distinct() if d}
        for s, e in {tsr.period_for(db, em, d)[:2] for d in days}:
            if e >= cutoff or (em, s) in out:
                continue
            if not every_period and e < tsr.REVIEW_LAUNCH:
                continue
            if tc._finalized_row(db, em, s, e):
                continue
            out[(em, s)] = (e, "not reviewed, not finalized")
    return sorted(((em, s, e, why) for (em, s), (e, why) in out.items()), key=lambda x: (x[1], x[0]))


def run(db, actor: str, *, apply: bool = False, every_period: bool = False, only: set | None = None,
        say=print) -> tuple:
    """(closed out, skipped). Dry run unless `apply`; one period per commit."""
    todo = plan(db, every_period=every_period, only=only)
    say(f"{len(todo)} India period(s) ended before {tsr.us_date(tsr.REVIEW_INDIA_FROM)} to close out "
        f"as \"{tsr.INDIA_OUTSIDE_NEXUS_REASON}\" ({'APPLY' if apply else 'dry run'}):")
    done = skipped = 0
    for em, s, e, why in todo:
        line = f"  {tsr.display_name(db, em)} <{em}>  {tsr.us_date(s)} - {tsr.us_date(e)}  ({why})"
        if not apply:
            say(line)
            continue
        try:
            tsr.close_out_outside_nexus(db, em, s, actor, tsr.INDIA_OUTSIDE_NEXUS_REASON)
            db.commit()
            done += 1
            say(line + "  closed out")
        except HTTPException as ex:
            db.rollback()
            skipped += 1
            say(line + f"  SKIPPED: {ex.detail}")
    if apply:
        say(f"Closed out {done}, skipped {skipped}.")
    return done, skipped


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--actor", required=True, help="the HR person's work email - the close-out is recorded as theirs")
    ap.add_argument("--apply", action="store_true", help="write it (default: dry run)")
    ap.add_argument("--all", dest="every_period", action="store_true", help="also every older unfinalized period with hours")
    ap.add_argument("--only", default="", help="comma-separated work emails - close out these people only")
    args = ap.parse_args()
    only = {x.strip().lower() for x in args.only.split(",") if x.strip()} or None
    db = database.SessionLocal()
    try:
        run(db, args.actor, apply=args.apply, every_period=args.every_period, only=only)
    finally:
        db.close()


if __name__ == "__main__":
    main()
