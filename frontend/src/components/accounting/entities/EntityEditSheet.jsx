import { useEffect, useMemo, useState } from 'react';
import { Plus, Sparkles, X } from 'lucide-react';
import { api } from '../../../api';
import { DateField, Modal } from '../../../tasks/components';
import { FS } from '../../../lib/typeScale';
import { ENTITY_TYPES, MANAGEMENT, STATUSES, TAX_CLASSES, isPerson, peopleOf } from './entityWords';
import LoadingButton from '../../../ui/LoadingButton';
import { startNewProperty } from '../../../asset/lib/startNew';

// Edit an entity's legal record (Accounting Editor; Dissolved / Sold take
// Full - routers/accounting_entities.py says the same). A field the linked
// Nexus company keeps (legal name, EIN, address, signatory) is shown as the
// company's and edited in Settings > Companies, never typed twice. Fill From
// offers what Nexus already holds - each with where it came from - and only
// what is picked goes into the form; nothing saves until Save.
//
// What It Is comes first (Neil, 12/17/2026: "Entities in accounting can also
// sometimes be people or a husband/wife"): a company, an individual, a married
// couple or a location. A person's form asks only what a person has - who they
// are (each with their own entity when they have one), the state they live in,
// an address and an employer EIN if they have one, never a Social Security
// number. Turning a company into a person clears the company-only facts, which
// the server refuses to keep on a person.

const STATES = 'AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY PR'.split(' ');

const FIELDS = ['kind', 'companyId', 'legalName', 'dba', 'entityType', 'taxClass', 'formedState', 'formedOn', 'status', 'endedOn', 'fiscalYearEnd',
  'address', 'registeredAgent', 'agentRenewsOn', 'foreignStates', 'management', 'managerCode', 'managerName', 'signers', 'steward', 'propertyIds', 'egnyteFolder', 'notes'];

function fromEntity(e) {
  // A value read from Intacct is not Nexus's to save: the box starts empty and
  // shows Intacct's value as its placeholder.
  const own = (k) => (e.company || e.from?.[k] === 'intacct' ? '' : e[k] || '');
  return {
    kind: e.kind === 'location' ? 'location' : 'entity', companyId: e.company?.id || '', legalName: own('legalName'), dba: e.dba || '',
    entityType: e.entityType || '', taxClass: e.taxClassTyped || '', formedState: e.formedState || '', formedOn: e.formedOn || '',
    status: e.status || 'active', endedOn: e.endedOn || '', fiscalYearEnd: own('fiscalYearEnd'), address: own('address'),
    registeredAgent: e.registeredAgent || '', agentRenewsOn: e.agentRenewsOn || '', foreignStates: e.foreignStates || [],
    management: e.management || '', managerCode: e.managerCode || '', managerName: e.managerName || '',
    signers: e.company ? [] : (e.signers || []).map((s) => ({ name: s.name || '', title: s.title || '', email: s.email || '', code: s.code || '' })),
    steward: e.steward || '', propertyIds: e.propertyIds || [], egnyteFolder: e.egnyteFolder || '', notes: e.notes || '',
  };
}

const WHAT = [['company', 'Company'], ['individual', 'Individual'], ['joint', 'Married Couple'], ['location', 'Location of Another Entity']];
const whatOf = (f) => (f.kind === 'location' ? 'location' : isPerson(f.entityType) ? f.entityType : 'company');
// The facts only a company has - cleared when it becomes a person (legal_entities.COMPANY_ONLY).
const COMPANY_ONLY = { companyId: '', dba: '', taxClass: '', formedOn: '', fiscalYearEnd: '', registeredAgent: '', agentRenewsOn: '', foreignStates: [], management: '', managerCode: '', managerName: '' };

const Row = ({ label, children, hint }) => (
  <label className="ent-form-row">
    <span className="ent-form-label">{label}</span>
    <span className="ent-form-field">{children}{hint && <span className="ent-hint">{hint}</span>}</span>
  </label>
);

export default function EntityEditSheet({ entity, entities = [], canFull, onClose, onSaved, startAs = '' }) {
  const start = useMemo(() => fromEntity(entity), [entity]);
  const [f, setF] = useState(() => (isPerson(startAs) ? asPerson(start, startAs, entity) : start));
  const [ein, setEin] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [companies, setCompanies] = useState([]);
  const [people, setPeople] = useState([]);
  const [properties, setProperties] = useState([]);
  const [suggest, setSuggest] = useState(null);
  const set = (patch) => setF((x) => ({ ...x, ...patch }));
  const dirty = ein !== '' || FIELDS.some((k) => JSON.stringify(f[k]) !== JSON.stringify(start[k]));

  useEffect(() => {
    api.getEntities().then((d) => setCompanies(Array.isArray(d) ? d : d?.entities || [])).catch(() => {});
    api.getPeopleDirectory().then((d) => setPeople(Array.isArray(d) ? d : d?.people || [])).catch(() => {});
    api.getTicketProperties().then((d) => setProperties(d?.properties || [])).catch(() => {});
  }, []);

  const company = companies.find((c) => c.id === f.companyId);
  const ended = f.status === 'dissolved' || f.status === 'sold';
  const statusLocked = !canFull && (['dissolved', 'sold'].includes(start.status) || false);
  const others = entities.filter((x) => x.kind === 'entity' && x.code !== entity.code);
  const propName = (id) => properties.find((p) => p.id === id)?.name || (entity.properties || []).find((p) => p.id === id)?.name || id;

  const fill = () => {
    setSuggest('loading');
    api.getLegalEntitySuggestions(entity.code).then((d) => setSuggest(d?.suggestions || {})).catch(() => setSuggest({}));
  };
  const SUGGEST_LABELS = { legalName: 'Legal Name', entityType: 'Type', companyId: 'Nexus Company', managerCode: 'Manager', management: 'Management', propertyIds: 'Owns' };
  const suggestText = (k, s) => (k === 'entityType' ? ENTITY_TYPES.find((t) => t[0] === s.value)?.[1] : k === 'companyId' ? s.label
    : k === 'managerCode' ? `${entities.find((x) => x.code === s.value)?.name || ''} (${s.value})` : k === 'management' ? MANAGEMENT.find((m) => m[0] === s.value)?.[1]
      : k === 'propertyIds' ? (s.labels || []).join(', ') : s.value);
  const take = (k, s) => {
    if (k === 'propertyIds') set({ propertyIds: [...new Set([...(f.propertyIds || []), ...s.value])] });
    else set({ [k]: s.value });
  };

  const what = whatOf(f);
  const person = what === 'individual' || what === 'joint';
  const pick = (w) => {
    if (w === what) return;
    if (w === 'location') set({ kind: 'location' });
    else if (w === 'company') set({ kind: 'entity', entityType: isPerson(f.entityType) ? '' : f.entityType, status: f.status === 'inactive' ? 'inactive' : 'active' });
    else setF((x) => asPerson(x, w, entity));
  };
  const individuals = entities.filter((x) => x.person === 'individual' && x.code !== entity.code);
  const setPerson = (i, patch) => set({ signers: f.signers.map((x, j) => (j === i ? { ...x, ...patch } : x)) });

  const save = async () => {
    setSaving(true);
    setError('');
    const body = { rev: entity.rev || 0 };
    FIELDS.forEach((k) => { if (k !== 'propertyIds' && JSON.stringify(f[k]) !== JSON.stringify(start[k])) body[k] = f[k]; });
    if (ein) body.ein = ein;
    if (body.kind === 'entity' && entity.kind === 'entity') delete body.kind;
    // What it owns is kept in Asset Management (Neil, 12/16/2026): each property added or
    // taken off is saved there, through its own row save, after the legal record.
    const link = (f.propertyIds || []).filter((id) => !(start.propertyIds || []).includes(id));
    const unlink = (start.propertyIds || []).filter((id) => !(f.propertyIds || []).includes(id));
    try {
      if (Object.keys(body).length > 1) await api.saveLegalEntity(entity.code, body);
      if (link.length || unlink.length) {
        const out = await api.saveLegalEntityPlaces(entity.code, { link, unlink });
        if (out?.refused?.length) {
          throw new Error(`Saved, but not every property: ${out.refused.map((r) => `${r.name}: ${r.message}`).join(' ')}`);
        }
      }
    } catch (e) {
      setError(e?.message || 'Could not save.');
      throw e;
    } finally {
      setSaving(false);
    }
    return () => onSaved?.();
  };
  const saveFromQuestion = async () => { await save(); onSaved?.(); };

  const propertiesRow = entity.editsAssets ? (
          <Row label="Properties" hint="Kept in Asset Management: each property you add or take off is saved there as this entity's. Not in the list? Add it there with New Property.">
            <span style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {(f.propertyIds || []).map((id) => (
                <span key={id} className="ent-token">{propName(id)}
                  <button type="button" aria-label={`Remove ${propName(id)}`} onClick={() => set({ propertyIds: f.propertyIds.filter((x) => x !== id) })}><X size={12} /></button>
                </span>
              ))}
              <select className="form-input" value="" style={{ width: 'auto', maxWidth: 280 }} aria-label="Add a property"
                onChange={(e) => {
                  const v = e.target.value;
                  if (v === '__new') {
                    if (dirty) { setError('Save or discard your changes first, then add the new property in Asset Management.'); return; }
                    startNewProperty({ entity: entity.legalName || entity.name || '', entityCode: entity.code });
                    onClose?.();
                    return;
                  }
                  if (v) set({ propertyIds: [...(f.propertyIds || []), v] });
                }}>
                <option value="">Add a property</option>
                {properties.filter((p) => !(f.propertyIds || []).includes(p.id)).map((p) => <option key={p.id} value={p.id}>{p.name}{p.city ? ` - ${p.city}` : ''}</option>)}
                <option value="__new">+ New Property in Asset Management...</option>
              </select>
            </span>
          </Row>
        ) : (
          <Row label="Properties" hint="Kept in Asset Management. Linking one takes the Editor level on Asset Management.">
            <span className="ent-muted">{(entity.properties || []).map((p) => p.name).join(', ') || 'None linked yet'}</span>
          </Row>
        );

  const footer = (
    <div className="modal-footer" style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
      {error && <span role="alert" style={{ color: 'var(--danger, #dc2626)', fontSize: FS.body, flex: 1 }}>{error}</span>}
      <span style={{ flex: error ? 0 : 1 }} />
      <button type="button" className="secondary-btn" onClick={onClose}>Cancel</button>
      <LoadingButton disabled={!dirty || saving} onClick={save}>Save</LoadingButton>
    </div>
  );

  return (
    <Modal title={`Edit ${entity.name}`} onClose={onClose} footer={footer} isDirty={dirty} onSave={saveFromQuestion} width="760px">
      <div className="ent-form">
        <div className="ent-what-row">
          <span className="ent-form-label">What It Is</span>
          <div className="ent-what" role="radiogroup" aria-label="What it is">
            {WHAT.map(([k, l]) => (
              <button key={k} type="button" role="radio" aria-checked={what === k} className={what === k ? 'is-on' : undefined} onClick={() => pick(k)}>{l}</button>
            ))}
          </div>
        </div>
        {person && <PersonForm f={f} set={set} setPerson={setPerson} entity={entity} individuals={individuals} people={people}
          propertiesRow={propertiesRow} ein={ein} setEin={setEin} what={what} />}
        {!person && <>
        <div className="ent-fill">
          <button type="button" className="secondary-btn" onClick={fill} disabled={suggest === 'loading'}>
            <Sparkles size={14} aria-hidden="true" /> Fill From What Nexus Knows
          </button>
          <span className="ent-hint">Values already in Investor Relations, Settings, Management Fees and Asset Management. Nothing is used until you pick it.</span>
        </div>
        {suggest && suggest !== 'loading' && (
          <div className="ent-suggest">
            {Object.keys(suggest).length ? Object.entries(suggest).map(([k, s]) => (
              <div key={k} className="ent-suggest-row">
                <span><b>{SUGGEST_LABELS[k] || k}:</b> {suggestText(k, s)} <span className="ent-muted">- from {s.from}</span></span>
                <button type="button" className="ent-link" onClick={() => take(k, s)}>Use</button>
              </div>
            )) : <span className="ent-muted">Nexus holds nothing more about this entity yet.</span>}
          </div>
        )}

        <h3 className="ent-form-head">Who It Is</h3>
        <Row label="Nexus Company" hint="When this entity is also a company in Settings > Companies, its legal name, EIN, address and signatory come from there.">
          <select className="form-input" value={f.companyId} onChange={(e) => set({ companyId: e.target.value })}>
            <option value="">Not a Nexus company</option>
            {companies.map((c) => <option key={c.id} value={c.id}>{c.legal_name || c.legalName || c.name}</option>)}
          </select>
        </Row>
        {f.companyId ? (
          <p className="ent-hint" style={{ margin: '0 0 8px' }}>Legal name, EIN, address and signatory: {company?.legal_name || company?.legalName || company?.name || 'the linked company'} in Settings &gt; Companies.</p>
        ) : (
          <>
            <Row label="Legal Name" hint={entity.from?.legalName === 'intacct' ? 'From Intacct. Type here only to use a different name in Nexus.' : ''}>
              <input className="form-input" value={f.legalName} onChange={(e) => set({ legalName: e.target.value })} placeholder={entity.from?.legalName === 'intacct' ? entity.legalName : entity.booksName} />
            </Row>
            <Row label="EIN" hint={entity.from?.ein === 'intacct' ? `Intacct has ${entity.einMasked}. Leave this empty to keep using it.`
              : entity.hasEin ? `Saved as ${entity.einMasked}. Type a new one to replace it.` : 'Nine digits. Kept encrypted; others see only the last four.'}>
              <input className="form-input" value={ein} onChange={(e) => setEin(e.target.value)} placeholder="12-3456789" autoComplete="off" inputMode="numeric" />
            </Row>
            <Row label="Principal Address" hint={entity.from?.address === 'intacct' ? 'From Intacct. Type here only to use a different address in Nexus.' : ''}>
              <input className="form-input" value={f.address} onChange={(e) => set({ address: e.target.value })} placeholder={entity.from?.address === 'intacct' ? entity.address : ''} />
            </Row>
          </>
        )}
        <Row label="Doing Business As"><input className="form-input" value={f.dba} onChange={(e) => set({ dba: e.target.value })} /></Row>

        <h3 className="ent-form-head">Type and Tax</h3>
        <Row label="Entity Type">
          <select className="form-input" value={f.entityType} onChange={(e) => set({ entityType: e.target.value })}>
            <option value="">Not set</option>
            {ENTITY_TYPES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select>
        </Row>
        <Row label="Taxed As" hint="Decides the shape on the structure chart. Leave it to the type unless an election changed it.">
          <select className="form-input" value={f.taxClass} onChange={(e) => set({ taxClass: e.target.value })}>
            <option value="">As the type is taxed by default</option>
            {TAX_CLASSES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select>
        </Row>

        <h3 className="ent-form-head">Formation and Status</h3>
        <Row label="State Formed">
          <select className="form-input" value={f.formedState} onChange={(e) => set({ formedState: e.target.value })}>
            <option value="">Not set</option>
            {STATES.map((s) => <option key={s} value={s}>{s}</option>)}
            <option value="IN">IN (India)</option>
          </select>
        </Row>
        <Row label="Date Formed"><DateField value={f.formedOn} onChange={(v) => set({ formedOn: v || '' })} /></Row>
        <Row label="Fiscal Year Ends" hint={entity.from?.fiscalYearEnd === 'intacct' ? 'From Intacct\'s first fiscal month.' : 'Month and day, like 12-31.'}>
          <input className="form-input" value={f.fiscalYearEnd} onChange={(e) => set({ fiscalYearEnd: e.target.value })} placeholder={entity.from?.fiscalYearEnd === 'intacct' ? entity.fiscalYearEnd : '12-31'} style={{ maxWidth: 120 }} />
        </Row>
        <Row label="Status" hint={!canFull ? 'Marking an entity Dissolved or Sold takes the Full level on Accounting.' : ''}>
          <select className="form-input" value={f.status} disabled={statusLocked} onChange={(e) => set({ status: e.target.value })}>
            {STATUSES.filter(([k]) => canFull || !['dissolved', 'sold'].includes(k) || k === start.status).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select>
        </Row>
        {ended && <Row label={f.status === 'sold' ? 'Date Sold' : 'Date Dissolved'}><DateField value={f.endedOn} onChange={(v) => set({ endedOn: v || '' })} /></Row>}
        <Row label="Also Registered In" hint="States where it is registered to do business besides where it was formed.">
          <span style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {(f.foreignStates || []).map((s) => (
              <span key={s.state} className="ent-token">{s.state}
                <button type="button" aria-label={`Remove ${s.state}`} onClick={() => set({ foreignStates: f.foreignStates.filter((x) => x.state !== s.state) })}><X size={12} /></button>
              </span>
            ))}
            <select className="form-input" value="" style={{ width: 'auto' }} aria-label="Add a state"
              onChange={(e) => e.target.value && set({ foreignStates: [...(f.foreignStates || []), { state: e.target.value, registeredOn: '' }] })}>
              <option value="">Add a state</option>
              {STATES.filter((s) => s !== f.formedState && !(f.foreignStates || []).some((x) => x.state === s)).map((s) => <option key={s} value={s}>{s}</option>)}
            </select>
          </span>
        </Row>
        <Row label="Registered Agent"><input className="form-input" value={f.registeredAgent} onChange={(e) => set({ registeredAgent: e.target.value })} /></Row>
        <Row label="Agent Renews On"><DateField value={f.agentRenewsOn} onChange={(v) => set({ agentRenewsOn: v || '' })} /></Row>

        <h3 className="ent-form-head">Management and People</h3>
        <Row label="Managed By">
          <select className="form-input" value={f.management} onChange={(e) => set({ management: e.target.value })}>
            <option value="">Not set</option>
            {MANAGEMENT.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select>
        </Row>
        <Row label="Manager" hint="One of our entities - it is drawn on the chart. A Management Fee agreement shows here by itself.">
          <select className="form-input" value={f.managerCode} onChange={(e) => set({ managerCode: e.target.value })}>
            <option value="">None of our entities</option>
            {others.map((x) => <option key={x.code} value={x.code}>{x.name} ({x.code})</option>)}
          </select>
        </Row>
        {!f.managerCode && <Row label="Manager Name" hint="A person or an outside firm."><input className="form-input" value={f.managerName} onChange={(e) => set({ managerName: e.target.value })} /></Row>}
        {!f.companyId && (
          <Row label="Signers">
            <span style={{ display: 'grid', gap: 6 }}>
              {(f.signers || []).map((s, i) => (
                <span key={i} style={{ display: 'flex', gap: 6 }}>
                  <input className="form-input" value={s.name} placeholder="Name" aria-label="Signer name" onChange={(e) => set({ signers: f.signers.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)) })} />
                  <input className="form-input" value={s.title} placeholder="Title" aria-label="Signer title" onChange={(e) => set({ signers: f.signers.map((x, j) => (j === i ? { ...x, title: e.target.value } : x)) })} />
                  <button type="button" className="ent-icon-btn" aria-label="Remove signer" onClick={() => set({ signers: f.signers.filter((_, j) => j !== i) })}><X size={14} /></button>
                </span>
              ))}
              <button type="button" className="ent-link" style={{ justifySelf: 'start' }} onClick={() => set({ signers: [...(f.signers || []), { name: '', title: '', email: '' }] })}>
                <Plus size={13} aria-hidden="true" /> Add Signer
              </button>
            </span>
          </Row>
        )}
        <Row label="Steward" hint="The person accountable for this entity's records and filings.">
          <select className="form-input" value={f.steward} onChange={(e) => set({ steward: e.target.value })}>
            <option value="">No one named</option>
            {people.map((p) => <option key={p.email} value={(p.email || '').toLowerCase()}>{p.name || p.email}</option>)}
          </select>
        </Row>

        <h3 className="ent-form-head">What It Owns and Where Its Papers Are</h3>
        {propertiesRow}
        <Row label="Egnyte Folder" hint="The entity's folder, usually under /Shared/#Entities.">
          <input className="form-input" value={f.egnyteFolder} onChange={(e) => set({ egnyteFolder: e.target.value })} placeholder="/Shared/#Entities/" />
        </Row>
        <Row label="Notes"><textarea className="form-input" rows={3} value={f.notes} onChange={(e) => set({ notes: e.target.value })} /></Row>
        </>}
      </div>
    </Modal>
  );
}

// Turn the form into a person's: the company-only facts go, the type is the
// person's, and the people are read from the name when none are named yet
// ("Neil & Archana Kadakia" is Neil Kadakia and Archana Kadakia).
function asPerson(f, type, entity) {
  const named = (f.signers || []).filter((x) => (x.name || '').trim());
  const want = type === 'joint' ? 2 : 1;
  let signers = named.length ? named.slice(0, want) : peopleOf(entity.booksName || entity.name, type).map((name) => ({ name, title: '', email: '', code: '' }));
  while (signers.length < want) signers = [...signers, { name: '', title: '', email: '', code: '' }];
  return { ...f, ...COMPANY_ONLY, kind: 'entity', entityType: type, status: ['active', 'inactive'].includes(f.status) ? f.status : 'active', signers };
}

function PersonForm({ f, set, setPerson, entity, individuals, people, propertiesRow, ein, setEin, what }) {
  return (
    <>
      <h3 className="ent-form-head">{what === 'joint' ? 'The Two of Them' : 'Who'}</h3>
      {(f.signers || []).map((p, i) => (
        <Row key={i} label={what === 'joint' ? (i === 0 ? 'First Person' : 'Second Person') : 'Name'}
          hint={i === 0 && individuals.length ? 'When they keep books of their own too, pick that entity and the two pages point at each other.' : ''}>
          <span style={{ display: 'flex', gap: 6 }}>
            <input className="form-input" value={p.name} placeholder="Full name" aria-label={`Person ${i + 1} name`} onChange={(e) => setPerson(i, { name: e.target.value })} />
            {individuals.length > 0 && (
              <select className="form-input" value={p.code || ''} aria-label={`Person ${i + 1} own entity`} style={{ maxWidth: 240 }}
                onChange={(e) => {
                  const c = e.target.value;
                  const hit = individuals.find((x) => x.code === c);
                  setPerson(i, { code: c, ...(hit && !p.name.trim() ? { name: hit.name } : {}) });
                }}>
                <option value="">No entity of their own</option>
                {individuals.map((x) => <option key={x.code} value={x.code}>{x.name}</option>)}
              </select>
            )}
          </span>
        </Row>
      ))}

      <h3 className="ent-form-head">Where They Are</h3>
      <Row label="Lives In" hint="The state they live in - it decides where they file.">
        <select className="form-input" value={f.formedState} onChange={(e) => set({ formedState: e.target.value })}>
          <option value="">Not set</option>
          {STATES.map((s) => <option key={s} value={s}>{s}</option>)}
          <option value="IN">IN (India)</option>
        </select>
      </Row>
      <Row label="Address"><input className="form-input" value={f.address} onChange={(e) => set({ address: e.target.value })} /></Row>
      <Row label="Employer EIN" hint={entity.hasEin ? `Saved as ${entity.einMasked}. Type a new one to replace it.` : 'Only when they have an employer EIN, for household staff or a business in their own name. Never a Social Security number.'}>
        <input className="form-input" value={ein} onChange={(e) => setEin(e.target.value)} placeholder="12-3456789" autoComplete="off" inputMode="numeric" style={{ maxWidth: 200 }} />
      </Row>
      <Row label="Status">
        <select className="form-input" value={f.status} onChange={(e) => set({ status: e.target.value })} style={{ maxWidth: 200 }}>
          <option value="active">Active</option><option value="inactive">Inactive</option>
        </select>
      </Row>

      <h3 className="ent-form-head">What They Own and Where the Papers Are</h3>
      {propertiesRow}
      <Row label="Steward" hint="The person accountable for these books.">
        <select className="form-input" value={f.steward} onChange={(e) => set({ steward: e.target.value })}>
          <option value="">No one named</option>
          {people.map((p) => <option key={p.email} value={(p.email || '').toLowerCase()}>{p.name || p.email}</option>)}
        </select>
      </Row>
      <Row label="Egnyte Folder"><input className="form-input" value={f.egnyteFolder} onChange={(e) => set({ egnyteFolder: e.target.value })} placeholder="/Shared/#Entities/" /></Row>
      <Row label="Notes"><textarea className="form-input" rows={3} value={f.notes} onChange={(e) => set({ notes: e.target.value })} /></Row>
    </>
  );
}
