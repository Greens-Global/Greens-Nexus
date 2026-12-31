"""HR papers' bell_reconcile checks (Neil, 12/10/2026, bell_settle).

  - A checklist reminder ("Onboarding: Jane Doe - 2 Steps Due", type
    hr_checklist, ref = the checklist): settled once the person owns no step
    due by tomorrow any more - ticked, N/A, handed on, moved later, or the
    checklist done or canceled - `hr_checklists.reminder_owed`, the same
    answer the reminder rings by; every sync of the checklist settles too.
  - Expiring papers ("Right-to-Work Expiry", ref = the person; "Document
    Expiring" / "Certification Expiring" / "Certification Expires Today",
    ref = the document): settled once renewed (a later date, cleared, a
    certification replaced under its name), the document deleted, or the
    person left - `reminders.papers_owed`.
  - A benefit step ("Offer 401(k) - Jane Doe", ref = its task): settled once
    the task is completed or deleted - `benefit_eligibility.owed`.
"""
from bell_reconcile import check


@check("hr_checklist", lambda N: N.type == "hr_checklist")
def _checklist(db, row, memo):
    import hr_checklists
    return hr_checklists.reminder_owed(db, row)


@check("hr_papers", lambda N: N.type.in_(("hr_expiry", "hr_doc_expiry")))
def _papers(db, row, memo):
    import reminders
    return reminders.papers_owed(db, row, memo)


@check("benefit_eligible", lambda N: N.type == "benefit_eligible")
def _benefit(db, row, memo):
    import benefit_eligibility
    return benefit_eligibility.owed(db, row)
