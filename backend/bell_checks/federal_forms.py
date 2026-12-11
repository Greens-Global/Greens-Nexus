"""Federal forms' bell_reconcile checks (Neil, 12/10/2026, bell_settle).

  - The edition bells to HR and administrators ("Form I-9 Edition Expires
    ...", "2027 Form W-4 Due In January", "... Edition Expired - Sending Is
    Paused"; ref `fedform:<kind>:<state>:<edition>`): settled once the
    edition they name is no longer the one in Nexus, and an Expiring bell
    once its person has the Expired one - `watch.owed`, which the daily
    edition watch settles by too.
  - "I-9 Section 2 Due - <name>" to the HR contact (ref
    `fedform-s2:<envelope>`): settled once Section 2 is signed or the
    envelope is no longer out - `hr_life_events.section2_owed`.
"""
from bell_reconcile import check


@check("federal_form_edition",
       lambda N: N.ref_id.like("fedform:%") & (N.requested_by == "federal-forms"))
def _edition(db, row, memo):
    from federal_forms import watch
    return watch.owed(row, db=db)


@check("federal_form_section2", lambda N: N.ref_id.like("fedform-s2:%"))
def _section2(db, row, memo):
    import hr_life_events
    return hr_life_events.section2_owed(db, row)
