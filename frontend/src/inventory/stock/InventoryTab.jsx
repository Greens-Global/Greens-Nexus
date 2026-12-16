// Item Management - Inventory (Items redesign, Neil 11/02/2026).
//
// For items admins: the table (with its filters, the counts line and the batch
// tools) and Who Has What as views inside it - the view rides the address
// (inventory:whohas). Activity is its own tab since 12/16/2026 (Neil: "move it
// out to be a top navigation bar page"). Add Item gets a Serial and Save and
// Add Another; Import CSV is the path for many items at once.
//
// Every filter takes several picks, and Person narrows to who has the item
// (Neil, 12/16/2026) - each is ChipMultiSelect's `filter` look, an empty pick
// meaning All.
import { useCallback, useDeferredValue, useEffect, useMemo, useState } from 'react';
import { Filter, Table2, Users } from 'lucide-react';
import { api } from '../../api';
import { useAssignments, AssignItemModal } from '../../components/Assignments';
import { ITEM_TYPES, DEPARTMENTS } from '../model/status';
import { cleanField } from '../model/fields';
import { fmtMoney } from '../model/format';
import { triggerDownload, downloadItemsCsv } from '../model/csv';
import { diffItemEdit } from '../model/itemEdit';
import { checkoutDueInfo } from '../model/due';
import { useItemsIdentity } from '../model/identity';
import { ManagerManageTab } from '../manage/ManagerManageTab';
import { AddItemModal } from '../manage/AddItemModal';
import { EditItemModal } from '../manage/EditItemModal';
import { DeleteItemModal } from '../manage/DeleteItemModal';
import { ImportItemsModal } from '../manage/ImportItemsModal';
import { ReportModal } from '../manage/ReportModal';
import { DeletedItemsModal } from '../manage/DeletedItemsModal';
import { WhoHasItTab } from '../whohas/WhoHasItTab';
import { itemsToast as toast } from '../ui/Toast';
import { printItemTags } from '../scan/events';
import { ChipMultiSelect } from '../../tasks/components';
import { holderKeyOf, declaredKeyOf, NOBODY, LIVE } from '../model/holder';
import { useNameResolver } from '../../lib/useNameResolver';

const VIEWS = [
  { key: 'table', label: 'Table', Icon: Table2 },
  { key: 'whohas', label: 'Who Has What', Icon: Users },
];

const FILTER_TRIGGER = { minHeight: 36, fontSize: 13, padding: '4px 10px' };
const pick = (list, v) => list.length === 0 || list.includes(v);

export function InventoryTab({ view, onViewChange, items, itemsLoading, itemsError, checkouts, refreshItems, patchItemLocal, removeItemsLocal, addItemLocal, canDelete, onOpenItem, toolbarEnd = null, locate = null, onLocateDone }) {
  const { refreshAssignments } = useAssignments();
  const { myEmail } = useItemsIdentity();
  const current = VIEWS.some(v => v.key === view) ? view : 'table';
  const nameOf = useNameResolver();
  const [depts, setDepts] = useState([]);
  const [types, setTypes] = useState([]);
  const [owners, setOwners] = useState([]);
  const [locs, setLocs] = useState([]);
  const [models, setModels] = useState([]);
  const [people, setPeople] = useState([]);
  const [cardFilter, setCardFilter] = useState(null);
  const [search, setSearch] = useState('');
  const deferredSearch = useDeferredValue(search);
  const [sheet, setSheet] = useState(null);   // { kind, item? }
  const [highlightItemId, setHighlightItemId] = useState(null);
  const [deletedHighlightId, setDeletedHighlightId] = useState(null);
  const [customFields, setCustomFields] = useState([]);
  const [itemTypes, setItemTypes] = useState(ITEM_TYPES);

  const refreshCustomFields = useCallback(() => { api.getItemCustomFields().then(setCustomFields).catch(() => {}); }, []);
  const refreshItemTypes = useCallback(() => {
    api.getItemTypes().then(t => setItemTypes(Array.isArray(t) && t.length ? t : ITEM_TYPES)).catch(() => {});
  }, []);
  useEffect(() => { refreshCustomFields(); refreshItemTypes(); }, [refreshCustomFields, refreshItemTypes]);

  const overdueIds = useMemo(() => new Set(checkouts.filter(c => c.status === 'allocated' && checkoutDueInfo(c).overdue).map(c => c.itemId)), [checkouts]);

  const liveByItem = useMemo(() => new Map(checkouts.filter(c => LIVE.includes(c.status)).map(c => [c.itemId, c])), [checkouts]);
  const deptOptions = useMemo(() => [...new Set([...DEPARTMENTS.filter(d => d !== 'All'), ...items.map(i => (i.department || '').trim()).filter(Boolean)])].sort(), [items]);
  const typeOptions = useMemo(() => {
    const present = new Set(items.filter(i => pick(depts, i.department || '')).map(i => (i.itemType || '').trim()).filter(Boolean));
    return [...new Set([...ITEM_TYPES, ...present])].filter(t => present.has(t) || depts.length === 0).sort();
  }, [items, depts]);
  const locationOptions = useMemo(() => [...new Set(items.map(i => (i.location || '').trim()).filter(Boolean))].sort(), [items]);
  const modelOptions = useMemo(() => [...new Set(items.filter(i => pick(depts, i.department || '') && pick(types.filter(x => typeOptions.includes(x)), i.itemType || ''))
    .map(i => cleanField(i.model)).filter(Boolean))].sort(), [items, depts, types, typeOptions]);
  // Everyone who has something, by the name People gives them; then nobody.
  const personOptions = useMemo(() => {
    const seen = new Map();
    for (const i of items) {
      const key = holderKeyOf(i, liveByItem);
      if (!key || seen.has(key)) continue;
      const co = liveByItem.get(i.id);
      const label = key.startsWith('name:')
        ? (i.assignedToName || co?.requestedBy || '').trim()
        : nameOf(key, i.assignedToEmail ? i.assignedToName : co?.requestedBy);
      seen.set(key, label);
    }
    // Lost / retired items count under the person they are declared against.
    for (const i of items) {
      const key = declaredKeyOf(i);
      if (key && !seen.has(key)) seen.set(key, key.startsWith('name:') ? (i.opStatusPersonName || '').trim() : nameOf(key, i.opStatusPersonName));
    }
    return [...[...seen].map(([id, label]) => ({ id, label })).sort((a, b) => a.label.localeCompare(b.label)),
      { id: NOBODY, label: 'Not With Anyone' }];
  }, [items, liveByItem, nameOf]);
  // A pick that is no longer offered (its department or type was taken off)
  // stops counting - worked out here, never by rewriting the picks.
  const typesOn = useMemo(() => types.filter(x => typeOptions.includes(x)), [types, typeOptions]);
  const modelsOn = useMemo(() => models.filter(x => modelOptions.includes(x)), [models, modelOptions]);

  const matches = useCallback(i =>
    pick(depts, i.department || '')
    && pick(owners, i.ownershipType || 'transient')
    && pick(locs, (i.location || '').trim())
    && pick(typesOn, i.itemType || '')
    && pick(modelsOn, cleanField(i.model))
    && (pick(people, holderKeyOf(i, liveByItem) || NOBODY) || people.includes(declaredKeyOf(i))), [depts, owners, locs, typesOn, modelsOn, people, liveByItem]);
  const scoped = useMemo(() => items.filter(matches), [items, matches]);
  const clearFilters = useCallback(() => { setDepts([]); setTypes([]); setOwners([]); setLocs([]); setModels([]); setPeople([]); }, []);

  // Activity's Locate (its own tab now): show the item on the table with every
  // filter off, or the Recycle Bin when it was deleted.
  useEffect(() => {
    if (!locate) return;
    const found = items.find(x => x.id === locate.id) || (locate.name && items.find(x => x.name === locate.name));
    if (found) {
      setSearch(''); clearFilters(); setCardFilter(null);
      setHighlightItemId(null); setTimeout(() => setHighlightItemId(found.id), 0);
    } else { setDeletedHighlightId(locate.id || ''); setSheet({ kind: 'deleted' }); }
    onLocateDone?.();
  }, [locate]); // eslint-disable-line react-hooks/exhaustive-deps

  // The four numbers that matter (the old strip had seven): what can go out,
  // what is out, what is late, and what it is all worth - one quiet sentence
  // (Neil, 12/09/2026: no tiles, the 11/17 rule). A counted phrase narrows
  // the table, as its tile did; pressed again it lets go.
  const kpis = [
    { key: 'available', label: 'available to borrow', value: scoped.filter(i => i.status === 'available' && i.ownershipType !== 'permanent' && !i.hasActiveRequest).length },
    { key: 'checked_out', label: 'in use', value: scoped.filter(i => i.status === 'checked_out').length },
    { key: 'overdue', label: 'overdue', value: scoped.filter(i => overdueIds.has(i.id)).length, tone: 'overdue' },
  ];
  const totalValue = fmtMoney(scoped.reduce((s, i) => s + (Number(i.assetValue) || 0), 0));
  const kpiStrip = (
    <p className="it-kpi-line" style={{ margin: 0, fontSize: 13, color: 'var(--muted)', fontVariantNumeric: 'tabular-nums', minWidth: 0 }}>
      {kpis.map(k => {
        const on = cardFilter === k.key;
        const red = k.tone === 'overdue' && k.value > 0;
        return (
          <span key={k.key}>
            <button type="button" className="it-kpi-phrase" aria-pressed={on}
              title={on ? 'Show every item again' : `Show only the items ${k.label}`}
              onClick={() => setCardFilter(prev => (prev === k.key ? null : k.key))}
              style={{ border: 'none', background: 'none', padding: 0, font: 'inherit', cursor: 'pointer',
                color: red ? 'var(--bad-fg)' : on ? 'var(--wk-brand-ink, var(--ink))' : 'inherit',
                fontWeight: on ? 600 : 'inherit', textDecoration: on ? 'underline' : 'none', textUnderlineOffset: 3 }}>
              <strong style={{ fontWeight: 600, color: red ? 'inherit' : 'var(--ink)' }}>{k.value}</strong> {k.label}
            </button>
            {' - '}
          </span>
        );
      })}
      <strong style={{ fontWeight: 600, color: 'var(--ink)' }}>{totalValue}</strong> across {scoped.length} {scoped.length === 1 ? 'item' : 'items'}
    </p>
  );

  const asOptions = (list) => list.map(x => ({ id: x, label: x }));
  const multi = (label, plural, value, onChange, options, width = 150) => (
    <div className="it-multi" style={{ width, flex: '0 0 auto' }}>
      <ChipMultiSelect value={value} onChange={onChange} options={options} filter label={label} placeholderInk
        placeholder={`All ${plural}`} searchPlaceholder={`Search ${plural.toLowerCase()}…`} triggerStyle={FILTER_TRIGGER} />
    </div>
  );
  const filterSelects = (
    <>
      <Filter size={13} style={{ color: 'var(--muted)' }} aria-hidden="true" />
      {multi('Person', 'People', people, setPeople, personOptions, 160)}
      {multi('Department', 'Departments', depts, setDepts, asOptions(deptOptions))}
      {multi('Location', 'Locations', locs, setLocs, asOptions(locationOptions))}
      {multi('Type', 'Types', typesOn, setTypes, asOptions(typeOptions), 130)}
      {modelOptions.length > 0 && multi('Model', 'Models', modelsOn, setModels, asOptions(modelOptions), 130)}
      {multi('Ownership', 'Ownership', owners, setOwners, [{ id: 'transient', label: 'Temporary' }, { id: 'permanent', label: 'Permanent' }], 150)}
    </>
  );

  function handleAddItem(data, opts = {}) {
    return api.createItem(data)
      .then(created => {
        addItemLocal?.(created); toast(`Added ${data.name}${created?.serialNumber ? ` (${created.serialNumber})` : ''}.`);
        if (opts.assignNow && created?.id) setSheet({ kind: 'assign', item: created });
        if (opts.aiFill && created?.id) api.autoFillItemPhotos([created.id], false).then(() => refreshItems?.()).catch(() => {});
      });
  }
  function handleEditItem(item, data) {
    const changed = diffItemEdit(item, data);
    if (Object.keys(changed).length === 0) { toast('No changes to save.'); return Promise.resolve(); }
    return api.updateItem(item.id, changed).then(updated => { patchItemLocal?.(updated); toast(`Updated ${data.name}.`); });
  }
  function handleDeleteItem(item) {
    return api.deleteItem(item.id)
      .then(() => { removeItemsLocal?.(item.id); toast(`${item.name} moved to the Recycle Bin.`); setSheet(null); })
      .catch(err => { toast(err?.message || 'Could not delete the item.', 'error'); throw err; });
  }
  const afterImport = (res) => {
    refreshItems?.();
    toast(`Imported ${res.created} item${res.created !== 1 ? 's' : ''}${res.updated ? `, updated ${res.updated}` : ''}${res.conflicts?.length ? ` · ${res.conflicts.length} not imported` : ''}.`);
    if ((res.added_types || []).length) refreshItemTypes();
    return res;
  };

  return (
    <div className="it-inventory">
      {/* One first row: the views, the numbers (Table only - they narrow the
          table) and Scan at the right end (12/09/2026). */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap', minWidth: 0 }}>
        <div className="it-segment" role="tablist" aria-label="Inventory views">
          {VIEWS.map(v => (
            <button key={v.key} role="tab" aria-selected={current === v.key} className={current === v.key ? 'is-on' : ''} onClick={() => onViewChange(v.key)}>
              <v.Icon size={14} aria-hidden="true" /> {v.label}
            </button>
          ))}
        </div>
        <span style={{ marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: 12, minWidth: 0, flexWrap: 'wrap' }}>
          {current === 'table' && kpiStrip}
          {toolbarEnd}
        </span>
      </div>

      {current === 'table' && (
        <ManagerManageTab
          items={items} itemsLoading={itemsLoading} itemsError={itemsError}
          filterFn={matches} filterKey={JSON.stringify([depts, owners, locs, typesOn, modelsOn, people])}
          deptFilter={depts.length === 1 ? depts[0] : 'All'} typeFilter={typesOn.length === 1 ? typesOn[0] : 'All'}
          search={deferredSearch} searchValue={search} onSearchChange={setSearch}
          refreshItems={refreshItems} canDelete={canDelete}
          onAdd={() => setSheet({ kind: 'add' })} onEdit={item => setSheet({ kind: 'edit', item })}
          onDelete={item => setSheet({ kind: 'delete', item })} onImport={() => setSheet({ kind: 'import' })}
          onExport={rows => downloadItemsCsv(Array.isArray(rows) && rows.length ? rows : items, customFields)}
          onExportAllPdf={() => api.getItemsReport({ format: 'pdf' }).then(({ blob, filename }) => triggerDownload(filename, blob)).catch(() => toast('Could not make the PDF.', 'error'))}
          onReport={ctx => setSheet({ kind: 'report', initial: ctx || null })}
          checkouts={checkouts} toast={toast}
          onAssign={item => setSheet({ kind: 'assign', item })} onDetails={item => onOpenItem(item.id)}
          onShowDeleted={() => setSheet({ kind: 'deleted' })}
          onPrintTags={printItemTags}
          itemTypes={itemTypes} overdueIds={overdueIds}
          highlightId={highlightItemId} onHighlightDone={() => setHighlightItemId(null)}
          filterControls={filterSelects} cardFilter={cardFilter} />
      )}
      {current === 'whohas' && (
        <WhoHasItTab items={items} checkouts={checkouts} onOpenItem={onOpenItem}
          onShowPerson={key => { setSearch(''); clearFilters(); setCardFilter(null); setPeople([key]); onViewChange('table'); }}
          onShowLocation={loc => { setSearch(''); clearFilters(); setCardFilter(null); setLocs([loc]); onViewChange('table'); }} />
      )}

      {sheet?.kind === 'add' && <AddItemModal allowAddAnother onClose={() => setSheet(null)} onSave={handleAddItem} types={itemTypes} />}
      {sheet?.kind === 'edit' && <EditItemModal item={sheet.item} onClose={() => setSheet(null)} onSave={data => handleEditItem(sheet.item, data)} types={itemTypes} />}
      {sheet?.kind === 'delete' && <DeleteItemModal item={sheet.item} onClose={() => setSheet(null)} onConfirm={() => handleDeleteItem(sheet.item)} />}
      {sheet?.kind === 'deleted' && (
        <DeletedItemsModal onClose={() => { setSheet(null); setDeletedHighlightId(null); }} onRestored={refreshItems} toast={toast} highlightId={deletedHighlightId} />
      )}
      {sheet?.kind === 'import' && (
        <ImportItemsModal onClose={() => setSheet(null)} customFields={customFields}
          onImport={rows => api.importItems(rows).then(afterImport)}
          onRestoreConflicts={rows => api.importItemsRestoring(rows).then(afterImport)}
          knownDepts={[...new Set([...DEPARTMENTS.filter(d => d !== 'All'), ...items.map(i => (i.department || '').trim()).filter(Boolean)])]}
          knownLocations={locationOptions} />
      )}
      {sheet?.kind === 'report' && <ReportModal onClose={() => setSheet(null)} checkouts={checkouts} initial={sheet.initial} />}
      {sheet?.kind === 'assign' && (
        <AssignItemModal item={sheet.item} userEmail={myEmail} toast={toast}
          locations={locationOptions} onClose={() => setSheet(null)}
          onDone={() => { refreshAssignments(); refreshItems?.(); }} />
      )}
    </div>
  );
}
