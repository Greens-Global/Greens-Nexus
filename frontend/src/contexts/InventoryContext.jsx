/* eslint-disable react-refresh/only-export-components */
import { createContext, useContext, useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { api } from '../api';
import { supabase } from '../lib/supabase';
import { todayISO, daysBetween } from '../inventory/model/due';
import { cleanName } from '../lib/utils';
import { toViewUrl } from '../lib/storageView';

const InventoryContext = createContext(null);

function genCheckoutId() {
  return `ICHK-${Date.now().toString(36).toUpperCase()}-${crypto.randomUUID().replace(/-/g,'').slice(0,8).toUpperCase()}`;
}

// Polls usually return identical data - keeping the previous array reference
// lets React bail out of re-rendering every consumer on each 10s cycle.
function keepIfSame(prev, next) {
  return JSON.stringify(prev) === JSON.stringify(next) ? prev : next;
}

export function InventoryProvider({ children }) {
  const [items,            setItems]            = useState([]);
  const [itemsLoading,     setItemsLoading]     = useState(true);
  const [itemsError,       setItemsError]       = useState(null);
  const [checkouts,        setCheckouts]        = useState([]);
  const [checkoutsLoading, setCheckoutsLoading] = useState(true);
  const [checkoutsError,   setCheckoutsError]   = useState(null);

  const eventsRef     = useRef(null);
  const pollRef       = useRef(null);
  const sigRef        = useRef({ items: null, checkouts: null }); // last change-digest seen by the poll
  const itemsInFlight = useRef(false);
  const cosInFlight   = useRef(false);
  // A refresh asked for WHILE a fetch is in flight (a save's own refresh
  // racing the poll) is remembered and run once the fetch lands - dropping it
  // let the poll's pre-save snapshot win (the same fix as useAssignments'
  // _asgRefetchQueued, Items redesign 11/02/2026).
  const itemsQueued   = useRef(false);
  const cosQueued     = useRef(false);
  const coalesceRef   = useRef(null);   // the pending realtime refresh (one per ~1s)
  // Consecutive error counts for backoff
  const itemsErrCount = useRef(0);
  const cosErrCount   = useRef(0);

  const fetchItems = useCallback(function run() {
    if (itemsInFlight.current) { itemsQueued.current = true; return Promise.resolve(); }
    itemsInFlight.current = true;
    return api.getItems()
      .then(rows => { setItems(prev => keepIfSame(prev, rows)); setItemsError(null); itemsErrCount.current = 0; })
      .catch(err => { setItemsError(err?.message || 'Failed to load items'); itemsErrCount.current += 1; })
      .finally(() => {
        setItemsLoading(false); itemsInFlight.current = false;
        if (itemsQueued.current) { itemsQueued.current = false; run(); }
      });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Optimistic local mutations - apply a known result straight to state instead
  // of re-fetching all ~440 items after every edit/delete/add. The 10s poll
  // still reconciles against the server, so any drift self-heals within a cycle.
  // patch merges (keeps list-only enrichment like hasActiveRequest/activeDueDate
  // that the PATCH/POST responses don't carry).
  const patchItemLocal = useCallback((updated) => {
    if (!updated || !updated.id) return;
    setItems(prev => prev.map(i => (i.id === updated.id ? { ...i, ...updated } : i)));
  }, []);
  const removeItemsLocal = useCallback((ids) => {
    const gone = new Set(Array.isArray(ids) ? ids : [ids]);
    if (!gone.size) return;
    setItems(prev => prev.filter(i => !gone.has(i.id)));
  }, []);
  const addItemLocal = useCallback((created) => {
    if (!created || !created.id) return;
    setItems(prev => {
      if (prev.some(i => i.id === created.id)) return prev;
      // Mirror the server sort (department, itemType, name) so the new row lands
      // where a refetch would have placed it.
      return [...prev, created].sort((a, b) =>
        (a.department || '').localeCompare(b.department || '') ||
        (a.itemType   || '').localeCompare(b.itemType   || '') ||
        (a.name       || '').localeCompare(b.name       || ''));
    });
  }, []);

  const fetchCheckouts = useCallback(function run() {
    if (cosInFlight.current) { cosQueued.current = true; return Promise.resolve(); }
    cosInFlight.current = true;
    return api.getItemCheckouts()
      .then(rows => {
        const mapped = rows.map(r => ({
          ...r,
          requestedBy:           cleanName(r.requestedBy),
          raisedBy:              cleanName(r.raisedBy),
          resolvedBy:            cleanName(r.resolvedBy),
          assignedAllocatorName: cleanName(r.assignedAllocatorName),
          allocatedBy:           cleanName(r.allocatedBy),
        }));
        setCheckouts(prev => keepIfSame(prev, mapped));
        setCheckoutsError(null);
        cosErrCount.current = 0;
      })
      .catch(err => { setCheckoutsError(err?.message || 'Failed to load checkouts'); cosErrCount.current += 1; })
      .finally(() => {
        setCheckoutsLoading(false); cosInFlight.current = false;
        if (cosQueued.current) { cosQueued.current = false; run(); }
      });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Realtime pings arrive in bursts (an order of eight items is eight pings):
  // coalesce them into ONE refresh about a second after the first, through the
  // change digest, so a burst re-pulls each list at most once. A backend with
  // no digest (local SQLite answers '') refetches both.
  const coalescedRefresh = useCallback(() => {
    if (coalesceRef.current) return;
    coalesceRef.current = setTimeout(() => {
      coalesceRef.current = null;
      api.getItemsSignature().then((sig) => {
        const known = !!(sig && (sig.items || sig.checkouts));
        if (!known || sig.items !== sigRef.current.items) { sigRef.current.items = sig?.items ?? null; fetchItems(); }
        if (!known || sig.checkouts !== sigRef.current.checkouts) { sigRef.current.checkouts = sig?.checkouts ?? null; fetchCheckouts(); }
      }).catch(() => { fetchItems(); fetchCheckouts(); });
    }, 1000);
  }, [fetchItems, fetchCheckouts]);

  function rowToCheckout(r) {
    return {
      id:                     r.id,
      itemId:                 r.item_id,
      itemName:               r.item_name,
      itemType:               r.item_type,
      requestedBy:            cleanName(r.requested_by),
      requestedByEmail:       r.requested_by_email,
      raisedBy:               cleanName(r.raised_by),
      department:             r.department,
      days:                   r.days,
      reason:                 r.reason,
      status:                 r.status,
      createdAt:              r.created_at,
      resolvedAt:             r.resolved_at              || null,
      resolvedBy:             cleanName(r.resolved_by)   || null,
      rejectReason:           r.reject_reason            || null,
      assignedAllocatorEmail: r.assigned_allocator_email || null,
      assignedAllocatorName:  cleanName(r.assigned_allocator_name) || null,
      allocatedAt:            r.allocated_at             || null,
      allocatedBy:            cleanName(r.allocated_by)  || null,
      checkoutPhotoUrl:       r.checkout_photo_url       || null,
      checkoutPhotoName:      r.checkout_photo_name      || null,
      returnedAt:             r.returned_at              || null,
      returnPhotoUrl:         r.return_photo_url         || null,
      returnPhotoName:        r.return_photo_name        || null,
      conditionNote:          r.condition_note           || null,
      orderId:                r.orderId                  || r.order_id || '',
    };
  }

  // Adaptive polling: backs off from 30s to 60s when errors accumulate,
  // then ramps back down on the first successful response. This periodic wheel
  // is only a FALLBACK - the inventory_events realtime subscription below already
  // refetches on every real change - so it runs slow and skips hidden tabs to
  // avoid re-pulling the full ~440-item catalog + all checkouts for a backgrounded
  // page (a needless egress driver). On return to a visible tab the next tick (or
  // a realtime ping) refreshes it.
  const scheduleNext = useCallback(() => {
    clearTimeout(pollRef.current);
    const errCount = Math.max(itemsErrCount.current, cosErrCount.current);
    const delay = errCount === 0 ? 30_000
                : errCount === 1 ? 45_000
                : 60_000;
    pollRef.current = setTimeout(() => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        // Delta gate: ask the server for a ~64-byte change-digest first, and only
        // re-pull the (heavy) full catalog / checkouts when a digest actually
        // flipped. When nothing changed - the common case - the poll costs a few
        // bytes instead of the whole ~1000-item catalog. This is what turned the
        // fallback poll from ~95% of DB pooler egress into near-nothing.
        api.getItemsSignature().then((sig) => {
          if (sig.items !== sigRef.current.items) { sigRef.current.items = sig.items; fetchItems(); }
          if (sig.checkouts !== sigRef.current.checkouts) { sigRef.current.checkouts = sig.checkouts; fetchCheckouts(); }
        }).catch(() => {
          // Digest unavailable (e.g. older backend) - fall back to the old behavior.
          fetchItems();
          fetchCheckouts();
        });
      }
      scheduleNext();
    }, delay);
  }, [fetchItems, fetchCheckouts]);

  useEffect(() => {
    fetchItems().then(scheduleNext);
    fetchCheckouts();
    // Seed the digest so the first poll after mount doesn't re-pull what we just
    // fetched; it only refetches once the server-side digest actually moves.
    api.getItemsSignature().then((sig) => { sigRef.current = sig; }).catch(() => {});

    if (supabase) {
      // inventory_events ONLY: a skinny ping table (checkout id + status, no
      // personal data) the backend writes on every checkout change. The old
      // second subscription watched item_checkouts directly, which required an
      // anon SELECT policy that exposed the ENTIRE table (names, emails,
      // reasons) to anyone holding the public anon key. Refetching through the
      // authenticated API keeps the same freshness - the server filters
      // visibility, and the inFlight guards dedupe concurrent calls.
      eventsRef.current = supabase
        .channel('item_events_inserts')
        .on(
          'postgres_changes',
          { event: 'INSERT', schema: 'public', table: 'inventory_events' },
          // Every ping goes through the coalesced, digest-gated refresh
          // (it decides whether the items list moved too).
          () => coalescedRefresh()
        )
        .subscribe();
    }

    return () => {
      if (eventsRef.current) supabase?.removeChannel(eventsRef.current);
      clearTimeout(pollRef.current);
      clearTimeout(coalesceRef.current); coalesceRef.current = null;
    };
  }, [fetchItems, fetchCheckouts, scheduleNext, coalescedRefresh]);

  // ── Checkout actions ──────────────────────────────────────────────────────

  const submitCartCheckouts = useCallback((cartItems, { reason, raisedBy, raisedByEmail, forName = '', forEmail = '', approverEmail = '', approverName = '' }) => {
    const orderId = crypto.randomUUID();
    // On-behalf: the item lands in the BENEFICIARY's My Items (requested_by*),
    // while raised_by records who actually submitted it. Default = self.
    const beneficiaryName  = forName  || raisedBy;
    const beneficiaryEmail = forEmail || raisedByEmail;
    const promises = cartItems.map(cartItem => {
      const id = genCheckoutId();
      // The return date picked on Borrow's calendar (Neil, 11/02/2026) sets the
      // loan on the server; days here is only the optimistic row's guess.
      const dueDate = cartItem.dueDate || '';
      const itemDays = dueDate
        ? Math.max(1, daysBetween(todayISO(), dueDate))
        : (cartItem.days ?? 1);
      const optimistic = {
        id, itemId: cartItem.item.id, itemName: cartItem.item.name,
        itemType: cartItem.item.itemType, requestedBy: beneficiaryName,
        requestedByEmail: beneficiaryEmail, raisedBy, department: cartItem.item.department,
        days: itemDays, reason, status: 'pending', createdAt: new Date().toISOString(),
        checkoutPhotoUrl: cartItem.photoUrl || null, orderId, requestedDueDate: dueDate,
      };
      setCheckouts(prev => [optimistic, ...prev]);
      // asset_value is informational (audit log capture) - the API ignores it
      const itemValue = Number(cartItem.item.assetValue ?? items.find(i => i.id === cartItem.item.id)?.assetValue) || 0;
      return api.createItemCheckout({
        id, item_id: cartItem.item.id, item_name: cartItem.item.name,
        item_type: cartItem.item.itemType, requested_by: beneficiaryName,
        requested_by_email: beneficiaryEmail, raised_by: raisedBy,
        department: cartItem.item.department, ...(dueDate ? {} : { days: itemDays }), reason,
        due_date: dueDate,
        asset_value: itemValue,
        checkout_photo_url: cartItem.photoUrl || '',
        checkout_photo_name: cartItem.photoName || '',
        order_id: orderId,
        approver_email: approverEmail, approver_name: approverName,
      }).then(saved => {
        setCheckouts(prev => prev.map(c => c.id === id ? saved : c));
        // mark item as pending in local state
        setItems(prev => prev.map(i => i.id === cartItem.item.id ? { ...i, _pendingCheckout: true } : i));
        return saved;
      }).catch(err => {
        setCheckouts(prev => prev.filter(c => c.id !== id));
        throw err;
      });
    });
    return Promise.allSettled(promises);
  }, [items]); // items: asset_value lookup for the audit trail

  // Named approveRequest for backward compat with NotificationBell + ManagerDashboard
  const approveRequest = useCallback((id, managerName, allocatorEmail, allocatorName) => {
    setCheckouts(prev => prev.map(c =>
      c.id === id ? {
        ...c, status: 'approved',
        resolvedAt: new Date().toISOString(), resolvedBy: managerName,
        assignedAllocatorEmail: allocatorEmail, assignedAllocatorName: allocatorName,
      } : c
    ));
    return api.updateItemCheckout(id, {
      status: 'approved', resolved_by: managerName,
      assigned_allocator_email: allocatorEmail, assigned_allocator_name: allocatorName,
    })
      .then(saved => { fetchCheckouts(); return saved; })
      .catch(err => { fetchCheckouts(); throw err; });
  }, [fetchCheckouts]);

  const rejectRequest = useCallback((id, managerName, reason) => {
    setCheckouts(prev => prev.map(c =>
      c.id === id ? { ...c, status: 'rejected', resolvedAt: new Date().toISOString(), resolvedBy: managerName, rejectReason: reason } : c
    ));
    return api.updateItemCheckout(id, { status: 'rejected', resolved_by: managerName, reject_reason: reason })
      .then(saved => { fetchCheckouts(); return saved; })
      .catch(err => { fetchCheckouts(); throw err; });
  }, [fetchCheckouts]);

  const cancelRequest = useCallback((id, requesterName) => {
    setCheckouts(prev => prev.map(c =>
      c.id === id ? { ...c, status: 'cancelled', resolvedAt: new Date().toISOString(), resolvedBy: requesterName } : c
    ));
    return api.updateItemCheckout(id, { status: 'cancelled', resolved_by: requesterName })
      .then(saved => { fetchCheckouts(); return saved; })
      .catch(err => { fetchCheckouts(); throw err; });
  }, [fetchCheckouts]);

  const allocateItem = useCallback((id, supervisorName, checkoutPhotoUrl = '', checkoutPhotoName = '', { handoverPhotoBy = 'allocator', handoverBatch = false } = {}) => {
    setCheckouts(prev => prev.map(c =>
      c.id === id ? { ...c, status: 'allocated', allocatedAt: new Date().toISOString(), allocatedBy: supervisorName, checkoutPhotoUrl: checkoutPhotoUrl || c.checkoutPhotoUrl } : c
    ));
    return api.updateItemCheckout(id, {
      status: 'allocated', allocated_by: supervisorName,
      checkout_photo_url: checkoutPhotoUrl, checkout_photo_name: checkoutPhotoName,
      handover_photo_by: handoverPhotoBy, handover_batch: handoverBatch,
    })
      .then(saved => { fetchCheckouts(); fetchItems(); return saved; })
      .catch(err => { fetchCheckouts(); throw err; });
  }, [fetchCheckouts, fetchItems]);

  // Supervisor initiates handover and employee will confirm receipt with photo
  const initiateHandover = useCallback((id, supervisorName) => {
    setCheckouts(prev => prev.map(c =>
      c.id === id ? { ...c, status: 'pending_receipt', handedOverAt: new Date().toISOString(), handoverPhotoBy: 'employee' } : c
    ));
    return api.updateItemCheckout(id, { status: 'pending_receipt', allocated_by: supervisorName, handover_photo_by: 'employee' })
      .then(saved => { fetchCheckouts(); return saved; })
      .catch(err => { fetchCheckouts(); throw err; });
  }, [fetchCheckouts]);

  // Employee confirms receipt and uploads their own photo
  const confirmReceipt = useCallback((id, recipientName, receiptPhotoUrl = '', receiptPhotoName = '') => {
    setCheckouts(prev => prev.map(c =>
      c.id === id ? { ...c, status: 'allocated', allocatedAt: new Date().toISOString(), receiptPhotoUrl } : c
    ));
    return api.updateItemCheckout(id, {
      status: 'allocated', allocated_by: recipientName,
      receipt_photo_url: receiptPhotoUrl, receipt_photo_name: receiptPhotoName,
    })
      .then(saved => { fetchCheckouts(); fetchItems(); return saved; })
      .catch(err => { fetchCheckouts(); throw err; });
  }, [fetchCheckouts, fetchItems]);

  const returnItem = useCallback(async (id, { file, photoName, conditionNote, condition = 'ok', pictureRequired = true }) => {
    const now = new Date().toISOString();
    let permanentUrl = '';
    let photoUploadError = null;

    if (file && supabase) {
      const ALLOWED_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
      const MAX_BYTES = 10 * 1024 * 1024;
      if (!ALLOWED_TYPES.includes(file.type)) throw new Error('Only image files are allowed (JPEG, PNG, GIF, WebP)');
      if (file.size > MAX_BYTES) throw new Error('Photo must be under 10 MB');
      const ext  = file.type.split('/')[1] || 'jpg';
      const path = `${id}/${Date.now()}.${ext}`;
      const { data: uploaded, error } = await supabase.storage
        .from('return-photos')
        .upload(path, file, { contentType: file.type, upsert: false, cacheControl: '31536000' });
      if (!error && uploaded) {
        const { data: urlData } = supabase.storage.from('return-photos').getPublicUrl(uploaded.path);
        permanentUrl = toViewUrl(urlData.publicUrl);
      } else if (error) {
        photoUploadError = error.message || 'Photo upload failed';
        // Evidence is mandatory unless the item is flagged photo-optional - never
        // mark the checkout returned without it. Reject BEFORE the status change.
        if (pictureRequired !== false) throw new Error(photoUploadError);
      }
    }

    setCheckouts(prev => prev.map(c =>
      c.id !== id ? c : {
        ...c, status: 'returned', returnedAt: now,
        returnPhotoUrl: permanentUrl || null, returnPhotoName: photoName || null,
        conditionNote: conditionNote || null,
      }
    ));

    return api.updateItemCheckout(id, {
      status: 'returned',
      return_photo_name: photoName || '',
      return_photo_url:  permanentUrl || '',
      condition_note:    conditionNote || '',
      condition:         condition || 'ok',   // P1-13: explicit enum drives retire/lost, not note-sniffing
    }).then(saved => {
      fetchCheckouts();
      fetchItems();
      return { ...saved, photoUploadError };
    }).catch(err => {
      fetchCheckouts();
      throw err;
    });
  }, [fetchCheckouts, fetchItems]);

  const value = useMemo(() => ({
    // New items system
    items, itemsLoading, itemsError,
    checkouts, checkoutsLoading, checkoutsError,
    pendingCount: checkouts.filter(c => c.status === 'pending').length,
    submitCartCheckouts, approveRequest, rejectRequest,
    allocateItem, initiateHandover, confirmReceipt, returnItem, cancelRequest,
    refreshItems: fetchItems, refreshCheckouts: fetchCheckouts,
    patchItemLocal, removeItemsLocal, addItemLocal,
    // Backward compat aliases for NotificationBell + ManagerDashboard
    requests: checkouts,
    requestsLoading: checkoutsLoading,
    requestsError: checkoutsError,
    refreshRequests: fetchCheckouts,
  }), [
    items, itemsLoading, itemsError, checkouts, checkoutsLoading, checkoutsError,
    submitCartCheckouts, approveRequest, rejectRequest, allocateItem,
    initiateHandover, confirmReceipt, returnItem, cancelRequest, fetchItems, fetchCheckouts,
    patchItemLocal, removeItemsLocal, addItemLocal,
  ]);

  return (
    <InventoryContext.Provider value={value}>
      {children}
    </InventoryContext.Provider>
  );
}

export function useInventory() { return useContext(InventoryContext); }
