"""Forms' bell_reconcile checks (Neil, 12/10/2026, bell_settle).

  - "Form To Fill: <form>" (Workflows' Ask For A Form, ref
    `wf-form:<workflow>:<form>:<subject>`): settled once the person files an
    entry of that form, or the form is no longer live or theirs to fill -
    `routers.forms.ask_owed`; submit_entry settles it at once.
  - "<form> Needs Follow-Up" to the submitter (type form_review, priority 1,
    ref `form-entry:<id>`): settled once the entry is reviewed, closed or
    withdrawn - `routers.forms.follow_up_owed`; review_entry rewrites it in
    place as the news of the next state.
"""
from bell_reconcile import check


@check("form_ask", lambda N: N.ref_id.like("wf-form:%") & (N.type == "custom_alert"))
def _ask(db, row, memo):
    from routers import forms
    return forms.ask_owed(db, row)


@check("form_follow_up", lambda N: (N.type == "form_review") & (N.priority == 1))
def _follow_up(db, row, memo):
    from routers import forms
    return forms.follow_up_owed(db, row)
