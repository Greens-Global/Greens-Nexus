import { useMemo } from 'react';
import { api } from '../api';
import { formatDate } from '../lib/datetime';
import { DateField } from '../tasks/components';
import { PaperworkStatus } from '../components/HiringPacket';
import { useTabDraft } from './useTabDraft';
import { TabHead, Field, EditWords, TabSaveRow, ReadFacts, SecretValue } from './shared';
import { BOX, DATE_BOX, GRID, HINT, maskId, maskLast4, daysUntil, changedKeys } from './lib';

// ── Right-to-work & compliance (HR Section B - open to HR) ───────────────────
// Edited in place (11/03/2026). The only editable home of the PAN (India):
// Pay & Benefits shows it read only and points here.
const WORK_AUTH = [['citizen', 'Citizen'], ['permanent_resident', 'Permanent Resident'], ['work_visa', 'Work Visa'], ['permit', 'Work Permit'], ['other', 'Other']];
const DOC_TYPES = [['passport', 'Passport'], ['national_id', 'National ID'], ['visa', 'Visa'], ['work_permit', 'Work Permit'], ['other', 'Other']];
const VERIFY_STATUS = { unverified: { label: 'Unverified', fg: 'var(--muted)' }, verified: { label: 'Verified', fg: 'hsl(var(--color-green))' }, rejected: { label: 'Rejected', fg: 'hsl(var(--color-red))' } };
const CONSENTS = [['bgCheck', 'Background check consent'], ['dataProcessing', 'Data processing consent'], ['handbook', 'Handbook acknowledgment']];
const PAN_RE = /^[A-Z]{5}[0-9]{4}[A-Z]$/;

function seedOf(e) {
  const c0 = e.compliance || {};
  return {
    ...c0,
    pan: c0.pan || '',
    workAuth: c0.workAuth || '', docType: c0.docType || 'passport', docNumber: '', docNumberRemove: false,
    issueDate: c0.issueDate || '', expiryDate: c0.expiryDate || '', status: c0.status || 'unverified',
    consents: { bgCheck: false, dataProcessing: false, handbook: false, ...(c0.consents || {}) },
  };
}

export default function ComplianceTab({ e, canEdit = false, paperworkKey, onSaved, toastErr }) {
  const saved = useMemo(() => seedOf(e), [e]);
  const t = useTabDraft(saved, {
    label: 'Compliance',
    onSave: async (draft) => {
      if (draft.pan && !PAN_RE.test(draft.pan)) return false;
      try {
        // Only the keys that changed, but a changed `consents` goes WHOLE: the
        // server merges the compliance block one level deep, so a partial
        // consents object replaced the stored one and dropped the other
        // consents (People review, 11/16/2026).
        const body = changedKeys({ compliance: saved }, { compliance: draft }).compliance || {};
        // The document number goes only when a new one was typed or Remove was
        // pressed ("" takes it off) - the national ID's rule on Overview.
        delete body.docNumberRemove;
        if (draft.docNumberRemove) body.docNumber = '';
        else if (!String(body.docNumber || '').trim()) delete body.docNumber;
        if (!Object.keys(body).length) return true;
        const out = await api.updateEmployee(e.id, { compliance: body });
        onSaved?.(out);
        return true;
      } catch (err) { toastErr(err?.message || 'Could not save.'); return false; }
    },
  });
  const c = t.draft || saved;
  const set = (k, v) => t.patch({ [k]: v });
  const panBad = !!c.pan && !PAN_RE.test(c.pan);
  // India only (Neil, 11/12/2026): a PAN means nothing for a US person; one already saved still shows.
  const india = e.workCountry === 'IN' || !!(e.compliance || {}).pan;
  const cur = e.compliance || {};
  const docLast4 = cur.docNumberLast4 || '';
  const docName = DOC_TYPES.find(([v]) => v === cur.docType)?.[1] || '';
  const vs = VERIFY_STATUS[cur.status || 'unverified'] || VERIFY_STATUS.unverified;

  return (
    <div>
      <TabHead title="Right to Work" first>
        {canEdit && !t.editing && <EditWords onClick={t.startEdit} />}
      </TabHead>
      {/* The hiring packet (Oct 14) - one place to see it, kept up to date by itself. */}
      <PaperworkStatus employeeId={e.id} refreshKey={paperworkKey} email={e.workEmail} />
      {t.editing ? (
        <>
          <div style={GRID}>
            <Field label="Work Authorization" htmlFor="cmp-workAuth">
              <select id="cmp-workAuth" className="form-input" style={BOX} value={c.workAuth} onChange={ev => set('workAuth', ev.target.value)}>
                <option value="">-</option>
                {WORK_AUTH.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
              </select>
            </Field>
            <Field label="Document Type" htmlFor="cmp-docType">
              <select id="cmp-docType" className="form-input" style={BOX} value={c.docType} onChange={ev => set('docType', ev.target.value)}>
                {DOC_TYPES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
              </select>
            </Field>
            <Field label="Document Number" htmlFor="cmp-docNumber">
              <input id="cmp-docNumber" className="form-input" style={BOX} value={c.docNumber} disabled={c.docNumberRemove} autoComplete="off"
                placeholder={c.docNumberRemove ? 'Will be removed on save' : docLast4 ? `Ending ${docLast4} - type to replace` : 'stored securely, shown masked'}
                onChange={ev => set('docNumber', ev.target.value)} />
              {docLast4 && (
                <button type="button" className="pr-quiet" aria-label={c.docNumberRemove ? 'Undo Remove Document Number' : 'Remove Document Number'}
                  onClick={() => t.patch({ docNumberRemove: !c.docNumberRemove, docNumber: '' })}>{c.docNumberRemove ? 'Undo' : 'Remove'}</button>
              )}
            </Field>
            <Field label="Issue Date">
              <DateField value={c.issueDate} onChange={v => set('issueDate', v || '')} title="Issue Date" placeholder="Pick a date" style={DATE_BOX} />
            </Field>
            <Field label="Expiry Date">
              <DateField value={c.expiryDate} onChange={v => set('expiryDate', v || '')} title="Expiry Date" placeholder="Pick a date" style={DATE_BOX} />
            </Field>
            <Field label="Verification Status" htmlFor="cmp-status">
              <select id="cmp-status" className="form-input" style={BOX} value={c.status} onChange={ev => set('status', ev.target.value)}>
                {Object.entries(VERIFY_STATUS).map(([v, m]) => <option key={v} value={v}>{m.label}</option>)}
              </select>
            </Field>
            {india && (
            <Field label="PAN (India)" htmlFor="compliance-pan">
              <input id="compliance-pan" className="form-input" style={{ ...BOX, borderColor: panBad ? 'hsl(var(--color-red))' : undefined }} value={c.pan} maxLength={10}
                onChange={ev => set('pan', ev.target.value.toUpperCase().replace(/\s/g, ''))} placeholder="ABCDE1234F" aria-invalid={panBad} />
              <div style={{ ...HINT, color: panBad ? 'hsl(var(--color-red))' : 'var(--muted)' }}>
                {panBad ? 'PAN is 5 letters, 4 digits and a letter, e.g. ABCDE1234F.' : "Printed on the person's invoices when they are a contractor."}
              </div>
            </Field>
            )}
          </div>
          <div style={HINT}>Upload the passport or visa scan on the Documents tab (private, signed-link access).</div>
        </>
      ) : (
        (() => {
          const dd = cur.expiryDate ? daysUntil(cur.expiryDate) : null; const warn = dd !== null && dd <= 60;
          return (
            <ReadFacts items={[
              { label: 'Work Authorization', value: cur.workAuth ? `${WORK_AUTH.find(([v]) => v === cur.workAuth)?.[1] || cur.workAuth} - ${vs.label.toLowerCase()}` : '' },
              /* The last four, with Show beside it, like the National ID: the document can be one (People review, 01/01/2027). */
              { label: 'Document', value: [docName, maskLast4(docLast4)].filter(Boolean).join(' · '), node: docLast4 ? (
                <span style={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'baseline', gap: '0 6px' }}>
                  {docName && <span>{docName} ·</span>}
                  {canEdit ? <SecretValue key={`${e.id}-${docLast4}`} last4={docLast4} name="Document Number" toastErr={toastErr}
                    reveal={() => api.revealPersonSecret(e.id, { what: 'docNumber' })} /> : <span>{maskLast4(docLast4)}</span>}
                </span>
              ) : undefined },
              { label: 'Issued', value: formatDate(cur.issueDate, cur.issueDate || '') },
              india && { label: 'PAN (India)', value: cur.pan ? maskId(cur.pan) : '' },
              { label: 'Doc Expiry', value: cur.expiryDate || '', node: cur.expiryDate ? (
                <span style={{ color: warn ? (dd < 0 ? 'hsl(var(--color-red))' : 'var(--dk-amber-ink, #b45309)') : 'inherit', fontWeight: warn ? 600 : 400 }}>
                  {formatDate(cur.expiryDate, cur.expiryDate)}{dd !== null && (dd < 0 ? ', expired' : dd === 0 ? ', today' : `, in ${dd} ${dd === 1 ? 'day' : 'days'}`)}
                </span>
              ) : undefined },
            ]} />
          );
        })()
      )}

      <TabHead title="Consents" />
      {t.editing ? CONSENTS.map(([k, label]) => (
        <label key={k} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '7px 0', fontSize: 13, cursor: 'pointer' }}>
          <input type="checkbox" checked={!!c.consents[k]} onChange={ev => set('consents', { ...c.consents, [k]: ev.target.checked })} style={{ width: 16, height: 16 }} />
          {label}
        </label>
      )) : (() => {
        // Said as a sentence each way - never a column of crossed circles.
        const short = (label) => label.replace(/ (consent|acknowledgment)$/i, '').toLowerCase();
        const yes = CONSENTS.filter(([k]) => cur.consents?.[k]).map(([, l]) => short(l));
        const no = CONSENTS.filter(([k]) => !cur.consents?.[k]).map(([, l]) => short(l));
        return (
          <>
            {yes.length > 0 && <div style={{ fontSize: 13, lineHeight: 1.5 }}>On file: {yes.join(', ')}.</div>}
            {no.length > 0 && <div className="pr-missing">Not on file: {no.join(', ')}.</div>}
          </>
        );
      })()}

      {t.editing && <TabSaveRow t={t} saveDisabled={panBad} />}
    </div>
  );
}
