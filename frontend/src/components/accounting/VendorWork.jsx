// Where a vendor has worked (One Vendor, Neil, 12/05/2026 -
// backend/routers/vendor_book.py GET /vendor-book/{id}/work): the tickets it
// was the maintenance vendor on, the jobs it is or was a sub on, and the
// properties that keep it on file - each read by its own module's rule, so a
// section this person could not open is not drawn at all. Titled lists with
// hairlines between rows; a state is words on the row's own line.
import { useEffect, useState } from 'react';
import { api } from '../../api';
import { SkeletonBlocks } from '../AsyncState';
import { formatDate } from '../../lib/datetime';
import { openRecord } from '../../lib/recordKinds';

const head = { margin: '0 0 2px', fontSize: 13, fontWeight: 700 };
const quiet = { fontSize: 12, color: 'var(--text-secondary)' };
const rowStyle = { display: 'block', width: '100%', textAlign: 'left', background: 'none', border: 'none', borderTop: '1px solid var(--border-color)', padding: '8px 0', fontFamily: 'inherit', fontSize: 13, color: 'var(--text-primary)', cursor: 'pointer' };
const TICKET_WORDS = { open: 'Open', in_progress: 'In Progress', on_hold: 'On Hold', pending: 'Waiting', resolved: 'Resolved', closed: 'Closed', reopened: 'Reopened' };
const money = (s) => { const n = Number(s); return s && Number.isFinite(n) ? n.toLocaleString('en-US', { style: 'currency', currency: 'USD' }) : ''; };

function List({ title, empty, rows, children }) {
  return (
    <section aria-label={title} style={{ marginBottom: 18 }}>
      <h5 style={head}>{title}</h5>
      {rows.length === 0 ? <p style={{ ...quiet, margin: '4px 0 0' }}>{empty}</p> : rows.map(children)}
    </section>
  );
}

export default function VendorWork({ vendorId }) {
  const [state, setState] = useState({ data: null, error: '' });
  useEffect(() => {
    let live = true;
    setState({ data: null, error: '' });
    Promise.resolve().then(() => api.getVendorWork(vendorId))
      .then((d) => { if (live) setState({ data: d || {}, error: '' }); })
      .catch((e) => { if (live) setState({ data: null, error: e?.message || "Couldn't load this vendor's work." }); });
    return () => { live = false; };
  }, [vendorId]);
  if (state.error) return <p role="alert" style={{ margin: 0, fontSize: 13, color: 'hsl(var(--color-red))' }}>{state.error}</p>;
  if (!state.data) return <SkeletonBlocks count={2} />;
  const { tickets = [], jobs = [], properties = null } = state.data;
  return (
    <div>
      <List title="Tickets" empty="No ticket you can open names this vendor." rows={tickets}>
        {(t) => (
          <button key={t.id} type="button" style={rowStyle} onClick={() => openRecord(`ticket:${t.id}`)}>
            {t.subject}
            <span style={{ ...quiet, display: 'block' }}>
              {[t.code && `#${t.code}`, TICKET_WORDS[t.status] || t.status, t.createdAt && formatDate(t.createdAt), money(t.cost)].filter(Boolean).join(' - ')}
            </span>
          </button>
        )}
      </List>
      <List title="Jobs" empty="Not a sub or a commitment on a job you can open." rows={jobs}>
        {(j) => (
          <button key={j.id} type="button" style={rowStyle} onClick={() => openRecord(`job:${j.id}`)}>
            {j.name}
            <span style={{ ...quiet, display: 'block' }}>{[j.trade, j.onNow ? 'On the job now' : 'Off the job'].filter(Boolean).join(' - ')}</span>
          </button>
        )}
      </List>
      {properties && (
        <List title="Properties" empty="No property you can open keeps this vendor on file." rows={properties}>
          {(p) => (
            <button key={p.id} type="button" style={rowStyle} onClick={() => openRecord(`property:${p.id}`)}>
              {p.name}
              <span style={{ ...quiet, display: 'block' }}>{(p.why || []).join(' - ')}</span>
            </button>
          )}
        </List>
      )}
    </div>
  );
}
