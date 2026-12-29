"""Operations' bell_reconcile checks (12/27/2026, bell_settle): both bells
stayed open after the thing they asked about was fixed.

  - "Rent Changes Do Not Match Cubby" (type ops_revenue_mismatch, ref = the
    batch): settled once no row of the batch disagrees with Cubby -
    `ops_revenue_reconcile.settle_mismatch` does it at once.
  - "Rate Changes ... Need a Look" (type ops_cma_push, ref = the facility):
    settled once no rate change there is held, refused, mismatched or not
    confirmed - `routers.ops_cma._sync_unsent_bells` does it at once.
"""
from bell_reconcile import check


@check("ops_revenue_mismatch", lambda N: N.type == "ops_revenue_mismatch")
def _rent(db, row, memo):
    if not row.ref_id:
        return None
    import ops_revenue_reconcile as recon
    return recon.mismatch_left(db, row.ref_id)


@check("ops_cma_push", lambda N: N.type == "ops_cma_push")
def _rates(db, row, memo):
    if not row.ref_id:
        return None
    from routers import ops_cma
    return ops_cma.needs_a_look(db, row.ref_id)
