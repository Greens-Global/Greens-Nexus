"""Merge custom task statuses that share a label (Manage -> "Merge duplicate
statuses", POST /tasks/meta/custom-statuses/dedupe).

The duplicates were minted by the Asana sync, which seeded one status per
Asana project's own "Task Progress" option - so one "Waiting" and one
"Deferred" per synced project. The sync is gone (Sep 2026) but databases that
ran it can still carry the duplicates, so the repair stays. Moved here
unchanged from the removed asana_sync.py.
"""
import json

import models


def _norm_status_label(label: str) -> str:
    return " ".join((label or "").split()).lower()


def status_option_gids(s) -> list:
    """Every Asana option gid a status fronted, newest schema first. Kept only
    so a merge carries them onto the surviving row (history, not behavior).

    asana_option_gid is the legacy single-value column and is still populated
    for the row's first option, so a database written before asana_option_gids
    existed keeps matching."""
    gids = [g for g in (getattr(s, "asana_option_gids", None) or []) if g]
    if s.asana_option_gid and s.asana_option_gid not in gids:
        gids.append(s.asana_option_gid)
    return gids


def _moved(value, to: dict):
    """A condition's or filter's status (one id or a list) after the merge."""
    if not isinstance(value, list):
        return to.get(value, value) if isinstance(value, str) else value
    out = []
    for v in value:
        v = _moved(v, to)
        if v not in out:
            out.append(v)
    return out


def _conditions(rows, to: dict) -> list:
    return [{**c, "value": _moved(c.get("value"), to)} if isinstance(c, dict) and c.get("field") == "status" else c
            for c in (rows if isinstance(rows, list) else [])]


def _color_rules(rules, to: dict) -> list:
    return [{**r, "conditions": _conditions(r.get("conditions"), to)} if isinstance(r, dict) else r
            for r in (rules if isinstance(rules, list) else [])]


def _carry_through(db, to: dict, now: str) -> None:
    """Everything else that names a merged status by its id names the kept
    one: automation rules, project and personal row colors, saved views'
    Status filter. As in task_labels.carry_through, a table's rows are locked
    in id order before they are written - only the ones that change."""
    def rule(r):
        trig = r.trigger if isinstance(r.trigger, dict) else {}
        return {"trigger": {**trig, "value": _moved(trig.get("value"), to)}
                if trig.get("type") == "status_changed" else r.trigger,
                "conditions": _conditions(r.conditions, to),
                "actions": [{**a, "value": _moved(a.get("value"), to)}
                            if isinstance(a, dict) and a.get("type") == "set_status" else a for a in (r.actions or [])]}

    def personal(x):
        doc = json.loads(json.dumps(x.prefs)) if isinstance(x.prefs, dict) else {}
        data = (doc.get("rowColors") or {}).get("data")
        if not isinstance(data, dict) or not data.get("mine"):
            return {}
        data["mine"] = _color_rules(data["mine"], to)
        return {"prefs": doc}

    def view(v):
        picked = v.filters.get("statuses") if isinstance(v.filters, dict) else None
        return {"filters": {**v.filters, "statuses": _moved(picked, to)}} if picked else {}

    def new(row, fix) -> dict:
        return {k: v for k, v in fix(row).items() if v != (getattr(row, k) or type(v)())}

    for model, fix, stamp in (
            (models.TaskAutomationRule, rule, ""),
            (models.TaskProject, lambda p: {"color_rules": _color_rules(p.color_rules, to)}, "modified_at"),
            (models.TaskTablePref, personal, "updated_at"),
            (models.TaskSavedView, view, "")):
        q = db.query(model).execution_options(include_deleted=True).order_by(model.id)
        ids = [r.id for r in q.all() if new(r, fix)]
        for i in range(0, len(ids), 500):
            for r in q.filter(model.id.in_(ids[i:i + 500])).with_for_update().populate_existing().all():
                changes = new(r, fix)
                for k, v in {**changes, **({stamp: now} if stamp and changes else {})}.items():
                    setattr(r, k, v)


def dedupe_custom_statuses(db, companies=None):
    """Collapse statuses that share a label onto one row.

    Task.status stores the status ID, so the merge MUST remap every task off the
    rows it deletes. Skipping that would leave those tasks pointing at a status
    that no longer exists, which renders as a raw uuid on the board and cannot be
    changed back from the UI. The same goes for whatever else keeps a status
    id (_carry_through). Does not commit.

    Only statuses of the SAME company merge (company wall, Oct 21 2026): two
    companies' "Waiting" are two statuses. `companies` (a caller behind a
    wall) limits the pass to those companies' own rows; None = every row."""
    rows = sorted(db.query(models.TaskCustomStatus).all(),
                  key=lambda s: (s.position or 0, s.id))
    if companies is not None:
        rows = [s for s in rows if (getattr(s, "company_id", "") or "") in companies]
    groups = {}
    for s in rows:
        groups.setdefault(((getattr(s, "company_id", "") or ""), _norm_status_label(s.label)), []).append(s)

    from routers.task_util import now_iso   # lazy: this module stays models-only to import
    now, to = now_iso(), {}
    merged = remapped = 0
    for group in groups.values():
        if len(group) < 2:
            continue
        keep, dups = group[0], group[1:]
        scope = [p for p in (keep.project_ids or []) if p]
        gids = status_option_gids(keep)
        # A global row anywhere in the group makes the merged row global -
        # anything else would REMOVE the status from projects that had it.
        global_row = not scope
        for d in dups:
            d_scope = [p for p in (d.project_ids or []) if p]
            if not d_scope:
                global_row = True
            scope += [p for p in d_scope if p not in scope]
            gids += [g for g in status_option_gids(d) if g not in gids]
            remapped += (db.query(models.Task)
                         .filter(models.Task.status == d.id)
                         # Stamped, so other people's open lists hear of it.
                         .update({"status": keep.id, "modified_at": now}, synchronize_session=False))
            to[d.id] = keep.id
            db.delete(d)
            merged += 1
        keep.project_ids = [] if global_row else scope
        keep.asana_option_gids = gids
        if not keep.asana_option_gid and gids:
            keep.asana_option_gid = gids[0]
    if to:
        _carry_through(db, to, now)
    return {"merged": merged, "tasksRemapped": remapped}
