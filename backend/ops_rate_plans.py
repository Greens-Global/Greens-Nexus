"""Operations: the rate plans - the web rate algorithm (Miranda, 2026).

A rate plan sets a unit type's WEB rate from its STANDARD rate and how full
the unit type is: the first threshold the occupancy meets, read top down,
moves the rate by that percent, and the result is rounded to the nearest half
dollar.

Source, read 11/29/2026 (Miranda shared the folder in Teams on 11/19/2026):
  Egnyte /Shared/--Operations/#Global/Projects/2026 - HB to Cubby Transition/
  Rate Plans - "Rate Plans.xlsx" (10/01/2026) and the six "Edit Rate Plan"
  screens of 07/22/2026. The numbers below are those files, line for line.
  Never change them without Miranda and Neil.

NOT WIRED IN (Neil, 11/29/2026: "build it but not activate until my express
written permission"). Nothing imports this module yet; it changes no screen
and sends nothing to Cubby.

Decided by Neil, 11/29/2026:
  - occupancy is rented units over ALL units of the type ("All units"), the
    CMA's rule too (ops_cma.py: "Occupancy = occupied / total units");
  - a unit type with 5 or fewer units is left to a person: "More than 5
    Units" in the Standard and Economy descriptions means those plans give
    no rate below MIN_UNITS, and the answer says why (83 of our 150 unit
    types, 147 of 2,725 units, on 11/29/2026).

ON HOLD - TO BE DONE (Neil, 11/29/2026: "We haven't set this up in Cubby
yet. We need to. Hold this one and remember it needs to be done"): which
pricing groups are Economy and which are Premium. No list exists, so
`default_plan` only tells storage from parking and every unit type would
start on its Standard plan. Do not guess a tier from a name; this must be
settled with Neil and Miranda before the plans are switched on.

Our own choice, to revisit if Miranda's old system did otherwise: a result
exactly between two half dollars rounds up.

Pure functions; money is integer cents.
"""
from __future__ import annotations

MIN_UNITS = 6          # "More than 5 Units"

# key -> the plan. `steps` are (occupancy percent at or above, percent change),
# highest threshold first, exactly as the screens list them.
PLANS: dict[str, dict] = {
    "storage": {
        "name": "Default - Self-Storage", "kind": "storage", "tier": "standard", "minUnits": MIN_UNITS,
        "steps": ((97, 10), (94, 5), (90, 2), (70, 0), (40, -5), (0, -10)),
    },
    "storage_economy": {
        "name": "Default - Self Storage - Economy", "kind": "storage", "tier": "economy", "minUnits": MIN_UNITS,
        "steps": ((86, 0), (85, -5), (70, -10), (40, -15), (0, -20)),
    },
    "storage_premium": {
        "name": "Default - Self Storage - Premium", "kind": "storage", "tier": "premium", "minUnits": 1,
        "steps": ((90, 15), (0, 10)),
    },
    "parking": {
        "name": "Default - Parking", "kind": "parking", "tier": "standard", "minUnits": MIN_UNITS,
        "steps": ((90, 10), (70, 0), (40, -10), (0, -20)),
    },
    "parking_economy": {
        "name": "Default - Parking - Economy", "kind": "parking", "tier": "economy", "minUnits": MIN_UNITS,
        "steps": ((86, 0), (85, -5), (70, -10), (40, -15), (0, -20)),
    },
    "parking_premium": {
        "name": "Default - Parking - Premium", "kind": "parking", "tier": "premium", "minUnits": 1,
        "steps": ((90, 15), (0, 10)),
    },
}


def default_plan(parking: bool) -> str:
    """The plan a unit type starts on: the standard one for its kind. Economy
    and Premium are a person's choice per pricing group."""
    return "parking" if parking else "storage"


def half_dollar(standard_cents: int, pct: int) -> int:
    """`standard_cents` moved by `pct` percent, rounded to the nearest 50
    cents (a tie rounds up). Integer math only: no float can shave a cent."""
    return ((int(standard_cents) * (100 + int(pct)) + 2500) // 5000) * 50


def step_for(plan_key: str, rented: int, total: int) -> tuple[int, int]:
    """(threshold, percent change) of the first step the occupancy meets.
    Compared as rented * 100 >= threshold * total, so 96.9% is never 97%."""
    for threshold, pct in PLANS[plan_key]["steps"]:
        if rented * 100 >= threshold * total:
            return threshold, pct
    raise ValueError(f"{plan_key} has no step at 0%")      # every plan ends at 0


def _pct_text(pct: int) -> str:
    if pct == 0:
        return "stays at the standard rate"
    return f"is the standard rate {'plus' if pct > 0 else 'minus'} {abs(pct)}%"


def web_rate(plan_key: str, standard_cents: int | None, rented: int, total: int) -> dict:
    """The plan's web rate for one unit type.

    {"applies", "webCents", "pct", "threshold", "occupancyPct", "plan",
     "reason"}. `applies` False = the plan gives no rate (and `webCents` is
    None); `reason` always says, in one sentence, what happened and why."""
    plan = PLANS.get(plan_key)
    out = {"applies": False, "webCents": None, "pct": None, "threshold": None, "occupancyPct": None,
           "plan": plan["name"] if plan else "", "reason": ""}
    if plan is None:
        out["reason"] = "No rate plan is set for this unit type."
        return out
    rented, total = int(rented or 0), int(total or 0)
    if total <= 0:
        out["reason"] = "No units of this type, so there is nothing to price."
        return out
    if rented < 0 or rented > total:
        out["reason"] = "The unit counts do not add up (rented is outside 0 to the total), so no rate is worked out."
        return out
    out["occupancyPct"] = round(rented * 100 / total, 1)
    if not standard_cents or int(standard_cents) <= 0:
        out["reason"] = "No standard rate in Cubby to start from."
        return out
    if total < plan["minUnits"]:
        out["reason"] = (f"{plan['name']} covers unit types with more than {plan['minUnits'] - 1} units; "
                         f"this one has {total}, so the web rate is left to a person.")
        return out
    threshold, pct = step_for(plan_key, rented, total)
    out.update({
        "applies": True, "webCents": half_dollar(standard_cents, pct), "pct": pct, "threshold": threshold,
        "reason": f"{plan['name']}: {rented} of {total} rented ({out['occupancyPct']:g}%) is at or above "
                  f"{threshold}%, so the web rate {_pct_text(pct)}.",
    })
    return out
