// The request form's extra fields for California protected leave (Neil,
// 12/03/2026, backend/bereavement.py): Bereavement (Gov. Code 12945.7) and
// Reproductive Loss (12945.6). Who died (Bereavement only), the date of the
// loss, and how the days are paid - unpaid, or the person's OWN Vacation or
// Sick hours (their choice, never the company's). One quiet line says what
// the law gives; no box, no badge.
import { DateField } from '../tasks/components';

const LBL = { fontSize: 12, fontWeight: 600, color: 'var(--ink)' };

const PAY_WITH_OPTIONS = [
  ['', 'Unpaid'],
  ['vacation', 'My Vacation Hours'],
  ['sick', 'My Sick Hours'],
];

function protectedLeaveLine(kind) {
  return kind === 'reproductive_loss'
    ? 'California protects up to 5 days for each loss (20 in a year), used within 3 months of it. Your manager acknowledges it - it can\'t be declined. It stays confidential: your team sees only that you\'re out.'
    : 'California protects up to 5 days for each loss, used within 3 months of it. Your manager acknowledges it - it can\'t be declined. It stays confidential: your team sees only that you\'re out.';
}

export default function ProtectedLeaveFields({ kind, form, setForm, relationships = [], today = '' }) {
  return (
    <div style={{ display: 'grid', gap: 10 }}>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 12, alignItems: 'end' }}>
        {kind === 'bereavement' && (
          <label style={{ display: 'grid', gap: 5, minWidth: 0 }}>
            <span style={LBL}>Who Died</span>
            <select className="form-input" aria-label="Who Died" value={form.relationship || ''} style={{ fontSize: 13 }}
              onChange={e => setForm(f => ({ ...f, relationship: e.target.value }))}>
              <option value="">Choose...</option>
              {relationships.map(r => <option key={r.key} value={r.key}>{r.label}</option>)}
            </select>
          </label>
        )}
        <label style={{ display: 'grid', gap: 5, minWidth: 0 }}>
          <span style={LBL}>Date of the Loss</span>
          <span className="form-input" style={{ display: 'flex', alignItems: 'center', fontSize: 13, minWidth: 0 }}>
            <DateField value={form.lossDate || ''} max={today || undefined} placeholder="MM/DD/YYYY" title="Date of the Loss"
              style={{ width: '100%' }} onChange={iso => setForm(f => ({ ...f, lossDate: iso || '' }))} />
          </span>
        </label>
        <label style={{ display: 'grid', gap: 5, minWidth: 0 }}>
          <span style={LBL}>Pay With</span>
          <select className="form-input" aria-label="Pay With" value={form.payWith || ''} style={{ fontSize: 13 }}
            onChange={e => setForm(f => ({ ...f, payWith: e.target.value }))}>
            {PAY_WITH_OPTIONS.map(([k, label]) => <option key={k || 'unpaid'} value={k}>{label}</option>)}
          </select>
        </label>
      </div>
      <div style={{ fontSize: 12, color: 'var(--muted)' }}>{protectedLeaveLine(kind)}</div>
    </div>
  );
}
