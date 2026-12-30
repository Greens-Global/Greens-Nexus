import { useCallback, useEffect, useMemo, useState } from 'react';
import { Search } from 'lucide-react';
import { api } from '../../api';
import AsyncSection, { SkeletonBlocks } from '../AsyncState';
import LoadingButton from '../../ui/LoadingButton';
import { dialog } from '../../ui/dialog';
import { Pager, control } from './reportControls';
import { usePaged } from './tableHooks';

// Accounting > Vendors & Customers > Clean Up (Neil, 12/29/2026): what is worth
// fixing on the list (backend/partner_cleanup.py), and fixing many at once. A
// missing email or address is typed in the row; a duplicate or an unused record
// is picked and made Inactive - never deleted. Every fix is an ordinary change:
// it goes to Intacct at once from someone who may push, to approval from
// anyone else.
const TYPED = {
  no_email: [['email', 'Email', 260]],
  no_address: [['address.line1', 'Address Line 1', 240], ['address.city', 'City', 140], ['address.state', 'State', 70], ['address.zip', 'ZIP', 90]],
};
const cell = { padding: '6px 8px', borderBottom: '1px solid var(--border-color)', fontSize: 13, verticalAlign: 'middle' };
const head = { ...cell, textAlign: 'left', fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)', whiteSpace: 'nowrap' };
const count = (n) => Number(n || 0).toLocaleString('en-US');

/** What came of a press, in one line. */
export function filedWords(d) {
  const n = `${count(d.filed)} ${d.filed === 1 ? 'change' : 'changes'}`;
  const what = !d.filed ? 'Nothing was sent.' : d.status === 'pushing' ? `${n} on the way to Intacct. Any that does not go through shows under Requests.`
    : d.status === 'approved' ? `${n} approved, waiting for Intacct.` : `${n} sent for approval.`;
  const left = d.skipped || [];
  return left.length ? `${what} ${count(left.length)} left out: ${left.slice(0, 3).map((s) => `${s.partnerName || s.partnerId} - ${s.why}`).join(' ')}` : what;
}

export default function PartnersCleanup({ kind, noun, mayPush, card, onFiled, onOpen, onDirty }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [check, setCheck] = useState('');
  const [rows, setRows] = useState(null);
  const [typed, setTyped] = useState({});          // {id: {field: value}}
  const [picked, setPicked] = useState(() => new Set());
  const [q, setQ] = useState('');
  const load = useCallback((c) => {
    setError('');
    if (c) setRows(null);
    return api.getAccountingPartnerCleanup(kind, c).then((d) => { setData(d); if (c) setRows(d.rows || []); }).catch((e) => setError(e?.message || 'Could not check the list.'));
  }, [kind]);
  useEffect(() => { load(''); }, [load]);
  const fields = TYPED[check];
  const filled = Object.entries(typed).filter(([, v]) => Object.values(v).some((x) => x.trim()));
  const n = fields ? filled.length : picked.size;
  useEffect(() => { onDirty?.(n > 0); return () => onDirty?.(false); }, [n]); // eslint-disable-line react-hooks/exhaustive-deps

  const found = useMemo(() => {
    const s = q.trim().toLowerCase();
    return (rows || []).filter((r) => !s || `${r.id} ${r.name}`.toLowerCase().includes(s));
  }, [rows, q]);
  const most = data?.most || 500;                  // one page is one press
  const paged = usePaged(found, most, `${check}|${q}`);
  const pickable = paged.rows.filter((r) => !r.pendingChange && !r.keep);
  const clear = () => { setTyped({}); setPicked(new Set()); };
  const open = async (c) => {
    if (n && !(await dialog.confirm('What you typed or picked here has not been sent. Discard it?', { title: 'Unsaved Changes', confirmText: 'Discard', cancelText: 'Keep Editing', danger: true }))) return;
    clear();
    setQ('');
    setCheck(c);
    load(c);
  };
  const file = async (items) => {
    const d = await api.createAccountingPartnerChanges({ kind, items, check: data.checks.find((c) => c.key === check)?.title || '' });
    clear();
    onFiled(filedWords(d));
    load(check);
    return d;
  };
  const byId = useMemo(() => new Map((rows || []).map((r) => [r.id, r])), [rows]);
  const item = (r, changes) => ({ partnerId: r.id, partnerName: r.displayName || r.name, changes });
  const save = () => file(filled.map(([id, v]) => {
    const r = byId.get(id);
    return item(r, Object.fromEntries(Object.entries(v).filter(([, to]) => to.trim()).map(([f, to]) => [f, { from: f.startsWith('address.') ? r.address?.[f.slice(8)] || '' : r[f] || '', to: to.trim() }])));
  })).catch(async (e) => { await dialog.alert(e?.message || 'Could not send the changes.', { title: 'Clean Up' }); throw e; });
  const deactivate = () => dialog.confirm(
    `${count(n)} ${n === 1 ? noun.toLowerCase() : `${noun.toLowerCase()}${noun === 'Class' ? 'es' : 's'}`} will be marked Inactive in Intacct${mayPush ? '' : ' once a bookkeeper approves'}. Nothing is deleted, the ledger keeps every line, and Put Back makes one active again. One with an open balance is left as it is.`,
    { title: 'Make Inactive', confirmText: 'Make Inactive', hold: true, onConfirm: () => file([...picked].map((id) => item(byId.get(id), { status: { from: byId.get(id).status, to: 'inactive' } }))) },
  );
  const toggle = (id) => setPicked((p) => { const s = new Set(p); if (!s.delete(id)) s.add(id); return s; });
  const all = pickable.length > 0 && pickable.every((r) => picked.has(r.id));
  const at = data?.checks.find((c) => c.key === check);

  if (!check) {
    return (
      <AsyncSection loading={!data} error={!!error} errorMessage={error} onRetry={() => load('')} skeleton={<SkeletonBlocks count={2} />}>
        <div style={{ ...card, padding: '4px 16px' }}>
          {(data?.checks || []).map((c, i) => (
            <div key={c.key} style={{ display: 'flex', alignItems: 'center', gap: 16, padding: '12px 0', borderTop: i ? '1px solid var(--border-color)' : 'none' }}>
              <div style={{ flex: 1 }}><div style={{ fontSize: 14, fontWeight: 600 }}>{c.title}</div><div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>{c.why}</div></div>
              <span style={{ fontSize: 14, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>{count(c.count)}{c.key === 'duplicates' ? (c.count === 1 ? ' name' : ' names') : ''}</span>
              <button type="button" className="secondary-btn" disabled={!c.count} onClick={() => open(c.key)} aria-label={`Review ${c.title}`} style={{ fontSize: 13 }}>Review</button>
            </div>
          ))}
        </div>
      </AsyncSection>
    );
  }
  return (
    <div style={{ ...card, padding: 0 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', padding: '10px 12px', borderBottom: '1px solid var(--border-color)' }}>
        <button type="button" className="secondary-btn" onClick={() => open('')} style={{ fontSize: 13 }}>All Checks</button>
        <strong style={{ fontSize: 14 }}>{at?.title}</strong>
        <span style={{ fontSize: 13, color: 'var(--text-secondary)', flex: 1, minWidth: 200 }}>{at?.why}</span>
        <span style={{ position: 'relative' }}>
          <Search size={13} aria-hidden="true" style={{ position: 'absolute', left: 9, top: 9, color: 'var(--text-muted)', pointerEvents: 'none' }} />
          <input type="text" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find in this list" aria-label="Find in this list" style={{ ...control, paddingLeft: 28 }} />
        </span>
        {fields ? (
          <LoadingButton disabled={!n || n > most} onClick={save} busyLabel="Sending…" doneLabel="Sent" style={{ fontSize: 13 }}>{`${mayPush ? 'Save to Intacct' : 'Send for Approval'}${n ? ` (${count(n)})` : ''}`}</LoadingButton>
        ) : <button type="button" className="primary-btn" disabled={!n || n > most} onClick={deactivate} style={{ fontSize: 13 }}>{`Make Inactive${n ? ` (${count(n)})` : ''}`}</button>}
      </div>
      <AsyncSection loading={rows === null} error={!!error} errorMessage={error} onRetry={() => load(check)} skeleton={<SkeletonBlocks count={2} />}>
        <div className="acct-partners-box">
          <table className="acct-partners acct-sticky-head">
            <thead><tr>
              {!fields && <th style={{ ...head, width: 34 }}><input type="checkbox" aria-label="Pick every one on this page" checked={all} disabled={!pickable.length} onChange={() => setPicked((p) => { const s = new Set(p); pickable.forEach((r) => (all ? s.delete(r.id) : s.add(r.id))); return s; })} /></th>}
              <th style={head}>{noun} Number</th><th style={head}>Name</th>
              {fields ? fields.map(([f, l]) => <th key={f} style={head}>{l}</th>) : kind === 'vendor' || kind === 'customer' ? <><th style={head}>Last Used</th><th style={{ ...head, textAlign: 'right' }}>Ledger Lines</th></> : null}
            </tr></thead>
            <tbody>
              {!found.length && <tr><td colSpan={8} style={{ ...cell, padding: 24, textAlign: 'center', color: 'var(--text-secondary)' }}>{rows?.length ? 'Nothing here matches.' : 'Nothing left to fix here.'}</td></tr>}
              {paged.rows.map((r) => (
                <tr key={r.id}>
                  {!fields && <td style={cell}>{!r.keep && <input type="checkbox" aria-label={`Pick ${r.name}`} disabled={r.pendingChange} checked={picked.has(r.id)} onChange={() => toggle(r.id)} />}</td>}
                  <td style={{ ...cell, whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}><button type="button" className="acct-drill" onClick={() => onOpen(r)} aria-label={`Open ${r.name}`}>{r.id}</button></td>
                  <td style={cell}><strong>{r.name}</strong>{r.keep && <span style={{ marginLeft: 8, fontSize: 12, color: 'var(--text-muted)' }}>Used most - keep</span>}{r.pendingChange && <span style={{ marginLeft: 8, fontSize: 12, color: 'var(--info-fg)' }}>A change is waiting</span>}</td>
                  {fields ? fields.map(([f, l, w]) => (
                    <td key={f} style={cell}><input type="text" aria-label={`${l} of ${r.name}`} disabled={r.pendingChange} value={typed[r.id]?.[f] || ''} onChange={(e) => { const v = e.target.value; setTyped((t) => ({ ...t, [r.id]: { ...t[r.id], [f]: v } })); }}
                      placeholder={f.startsWith('address.') ? r.address?.[f.slice(8)] || '' : ''} style={{ ...control, width: '100%', minWidth: w }} /></td>
                  )) : kind === 'vendor' || kind === 'customer' ? <><td style={{ ...cell, whiteSpace: 'nowrap' }}>{r.used}</td><td style={{ ...cell, textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{count(r.lines)}</td></> : null}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <Pager {...paged} style={{ borderTop: '1px solid var(--border-color)', padding: '8px 0' }} />
      </AsyncSection>
    </div>
  );
}
