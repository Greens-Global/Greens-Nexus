"""Item Management's bell_reconcile checks (01/01/2027, bell_settle).

  - "Item Overdue" (type `overdue`, ref = the checkout, or the hardware asset
    of an older permanent handout): Send Alert on the Dashboard's Who Has What
    asks the borrower for the item back. Settled once the item is no longer
    out with them.
"""
from bell_reconcile import check


@check("item_overdue", lambda N: (N.type == "overdue") & (N.ref_id != ""))
def _overdue(db, row, memo):
    import models
    co = db.get(models.ItemCheckout, row.ref_id)
    if co is not None:
        return co.status == "allocated"
    asset = db.get(models.HardwareAsset, row.ref_id)
    return asset.status == "Checked Out" if asset is not None else None
