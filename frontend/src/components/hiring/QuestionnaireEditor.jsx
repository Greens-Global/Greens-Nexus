// One questionnaire being written or changed (12/08/2026): its name, whether
// it is the General one, the roles it is for, then its sections and questions
// (QuestionSections.jsx). The Save row stays at the foot of the sheet. The
// state and the save are the modal's own (Interviews.jsx QuestionnairesModal).
import { useState } from 'react';
import { SwitchRow } from '../settings/SettingsUI';
import { SectionsEditor } from './QuestionSections';

const FL = { display: 'block', fontSize: 12, fontWeight: 600, color: 'var(--ink)', marginBottom: 6 };
const quiet = { fontSize: 12, color: 'var(--muted)' };
const FIND_FROM = 8;     // a search box once the list is longer than a glance

function RolesPicker({ roles, picked, onChange, takenBy }) {
  const [find, setFind] = useState('');
  const names = picked.map(id => roles.find(r => r.id === id)?.name).filter(Boolean);
  const words = find.trim().toLowerCase();
  const shown = roles.filter(r => !words || `${r.name} ${r.companyName || ''}`.toLowerCase().includes(words));
  return (
    <div style={{ marginTop: 20 }}>
      <div id="qn-roles" style={FL}>Roles</div>
      <div style={{ ...quiet, marginBottom: 10 }}>
        {names.length ? `Used for ${names.length === 1 ? '1 role' : `${names.length} roles`}: ${names.join(', ')}.`
          : 'Not linked to a role yet - pick the roles whose interviews use these questions.'}
      </div>
      {roles.length === 0 ? (
        <div style={quiet}>No job roles yet - they are set up in Settings &gt; People &amp; Access, with the company picked.</div>
      ) : (
        <>
          {roles.length > FIND_FROM && (
            <input className="form-input" type="search" aria-label="Find a role" placeholder="Find a role" value={find}
              onChange={e => setFind(e.target.value)} style={{ width: '100%', marginBottom: 8 }} />
          )}
          <div className="nx-qs-roles" role="group" aria-labelledby="qn-roles">
            {shown.map(r => {
              const on = picked.includes(r.id);
              const other = takenBy(r.id);
              return (
                <label key={r.id} className="nx-qs-role">
                  <input type="checkbox" checked={on} onChange={e => onChange(e.target.checked ? [...picked, r.id] : picked.filter(x => x !== r.id))} />
                  <span className="nx-qs-role-name">{r.name}{r.companyName ? <span style={{ color: 'var(--muted)' }}> - {r.companyName}</span> : null}</span>
                  {other && !on && <span className="nx-qs-role-note">On {other.name} now</span>}
                </label>
              );
            })}
            {shown.length === 0 && <div style={{ ...quiet, padding: '10px 4px' }}>No role matches &quot;{find.trim()}&quot;.</div>}
          </div>
        </>
      )}
    </div>
  );
}

export default function QuestionnaireEditor({ editing, edit, roles, tpls, problem, busy, onCancel, onSave }) {
  const takenBy = (roleId) => (tpls || []).find(t => t.id !== editing.id && (t.roleIds || []).includes(roleId));
  return (
    <>
      <div style={{ overflowY: 'auto', flex: 1, minHeight: 0, padding: '18px 22px 28px' }}>
        <label style={FL} htmlFor="qn-name">Name</label>
        <input id="qn-name" className="form-input" style={{ width: '100%' }} value={editing.name} maxLength={120}
          onChange={e => edit({ name: e.target.value })} placeholder='For example "Site Manager" or "General"' />
        <div className="nx-qs-switches" style={{ marginTop: 6 }}>
          <SwitchRow id="qn-general" title="General Questionnaire" checked={!!editing.isGeneral} onChange={v => edit({ isGeneral: v })}
            desc="Used for any role that has no questionnaire of its own." />
        </div>
        <RolesPicker roles={roles} picked={editing.roleIds || []} onChange={roleIds => edit({ roleIds })} takenBy={takenBy} />
        <h4 style={{ fontSize: 15, fontWeight: 700, margin: '30px 0 2px' }}>Questions</h4>
        <div style={quiet}>Enter adds the next question; pasting several lines adds one question each.</div>
        <SectionsEditor sections={editing.sections} onChange={sections => edit({ sections })} />
      </div>
      <div style={{ padding: '14px 22px', borderTop: '1px solid var(--line)', display: 'flex', gap: 10, alignItems: 'center', justifyContent: 'flex-end', flexWrap: 'wrap', flexShrink: 0 }}>
        {problem && editing.touched && <span role="status" className="nx-qs-save-note">{problem}</span>}
        <button className="secondary-btn" onClick={onCancel} disabled={busy}>Cancel</button>
        <button className="primary-btn" onClick={onSave} disabled={busy || !!problem}>{busy ? 'Saving...' : 'Save Questionnaire'}</button>
      </div>
    </>
  );
}
