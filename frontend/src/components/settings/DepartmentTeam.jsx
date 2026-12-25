import { useCallback, useEffect, useState } from 'react';
import { api } from '../../api';
import { Modal, ChipMultiSelect } from '../../tasks/components';
import { NX } from '../../tasks/theme';
import SaveRow from '../SaveRow';
import { ErrorBanner, SkeletonBlocks } from '../AsyncState';

// A department's team in Microsoft Teams (Neil, 12/24/2026): whoever joins the
// department joins the team (backend/department_teams.py does the adding). The
// department row says it in one line; the sheet picks the team and which job
// titles also join each PRIVATE channel - Teams keeps a member list of its own
// for those, every other channel comes with the team. Only an Administrator
// changes it, and only to a team they are in themselves; the server asks too.

const NONE = { id: '', name: '', channels: [] };

export const listWords = (xs) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);

// What a save sends, and what tells an edit from none: titles in any order are the same pick.
export const pickOf = (t) => ({
  id: t?.id || '',
  channels: (t?.channels || []).filter((c) => c.titles?.length).map((c) => ({ id: c.id, titles: [...c.titles].sort() }))
    .sort((a, b) => a.id.localeCompare(b.id)),
});

const linkBtn = { border: 'none', background: 'none', padding: 0, cursor: 'pointer', color: 'var(--wk-brand-ink)', fontWeight: 600, fontSize: 12, fontFamily: 'inherit' };

export function DepartmentTeamLine({ dept, mayChange, onOpen }) {
  const t = dept.team;
  const extra = (t?.channels || []).filter((c) => c.titles?.length);
  if (!t?.id && !mayChange) return null;
  const word = t?.id ? (mayChange ? 'Change' : 'See Who Is In') : 'Choose a Team';
  return (
    <div data-dept-team={dept.id} style={{ flex: '1 0 100%', fontSize: 12, color: 'var(--muted)', lineHeight: 1.5 }}>
      {t?.id
        ? <>New people join {t.name} in Microsoft Teams.{extra.map((c) => ` ${listWords(c.titles)} also join${c.titles.length === 1 ? 's' : ''} ${c.name}.`)} </>
        : <>No team in Microsoft Teams. </>}
      <button type="button" style={linkBtn} aria-label={`${word}: ${dept.name} in Microsoft Teams`} onClick={() => onOpen(dept)}>{word}</button>
    </div>
  );
}

const H = ({ children }) => <div style={{ fontSize: 14, fontWeight: 600, color: NX.ink, marginBottom: 6 }}>{children}</div>;
const Quiet = ({ children, style }) => <div style={{ fontSize: 13, color: NX.dim, lineHeight: 1.55, ...style }}>{children}</div>;

export default function DepartmentTeamSheet({ entity, dept, onClose, onSave }) {
  const [view, setView] = useState(null);
  const [failed, setFailed] = useState('');
  const [team, setTeam] = useState(dept.team || NONE);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => {
    setFailed('');
    return api.getDepartmentTeam(entity.id, dept.id).then(setView)
      .catch((e) => setFailed(e?.message || "Couldn't load this department's team right now."));
  }, [entity.id, dept.id]);
  useEffect(() => { load(); }, [load]);

  const may = !!view?.mayChange;
  const teams = view?.teams || [];
  const picked = teams.find((t) => t.id === team.id);
  // The team saved by somebody else may not be one this person is in: it still shows, by its name.
  const options = team.id && !picked ? [{ id: team.id, name: team.name }, ...teams] : teams;
  const open = (picked?.channels || []).filter((c) => c.type !== 'private').map((c) => c.name);
  const saved = (team.channels || []).filter((c) => !(picked?.channels || []).some((x) => x.id === c.id));
  const closed = [...(picked?.channels || []).filter((c) => c.type === 'private'), ...saved];
  const titlesOf = (id) => (team.channels || []).find((c) => c.id === id)?.titles || [];
  const setTitles = (c, titles) => setTeam({ ...team, channels: [...(team.channels || []).filter((x) => x.id !== c.id), { id: c.id, name: c.name, titles }] });
  const dirty = JSON.stringify(pickOf(team)) !== JSON.stringify(pickOf(dept.team));
  const people = view?.people || [];
  const inTeam = people.filter((p) => p.state === 'in').length;
  const titleOptions = [...new Set([...(view?.titles || []), ...(team.channels || []).flatMap((c) => c.titles || [])])].map((t) => ({ id: t, label: t }));

  async function save() {
    setBusy(true);
    try { await onSave(pickOf(team)); } finally { setBusy(false); }
  }

  return (
    <Modal title={`${dept.name} in Microsoft Teams`} onClose={onClose} isDirty={dirty}>
      {failed ? <ErrorBanner message={failed} onRetry={load} /> : !view ? <SkeletonBlocks count={4} /> : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 24 }}>
          {may && (
            <div>
              <H>Team</H>
              <select className="form-input" aria-label="Microsoft team" value={team.id} style={{ width: '100%', maxWidth: 420, fontSize: 13 }}
                onChange={(e) => { const t = options.find((x) => x.id === e.target.value); setTeam(t ? { id: t.id, name: t.name, channels: t.id === dept.team?.id ? dept.team.channels : [] } : NONE); }}>
                <option value="">No team</option>
                {options.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
              </select>
              {view.reason && <Quiet style={{ marginTop: 8 }}>Your teams could not be read from Microsoft: {view.reason}</Quiet>}
              {open.length > 0 && <Quiet style={{ marginTop: 8 }}>Everyone in {dept.name} joins it, and gets {listWords(open)}.</Quiet>}
            </div>
          )}
          {may && closed.map((c) => (
            <div key={c.id} data-private-channel={c.id}>
              <H>{c.name}</H>
              <Quiet style={{ marginBottom: 8 }}>A private channel. Only these job titles join it, at any level.</Quiet>
              <div style={{ maxWidth: 620 }}>
                <ChipMultiSelect value={titlesOf(c.id)} options={titleOptions} label={`Job titles that join ${c.name}`}
                  placeholder="Nobody joins it from Nexus" onChange={(v) => setTitles(c, v)} />
              </div>
            </div>
          ))}
          {dept.team?.id && (
            <div data-team-people="">
              <H>People</H>
              <Quiet style={{ marginBottom: 4 }}>
                {people.length === 0 ? `Nobody is in ${dept.name} yet.` : `${inTeam} of ${people.length} ${people.length === 1 ? 'is' : 'are'} in ${dept.team.name}.`}
              </Quiet>
              {view.paused && <div style={{ fontSize: 13, color: 'hsl(var(--color-red))', lineHeight: 1.55, marginBottom: 6 }}>Nobody is being added right now. {view.paused}</div>}
              {people.map((p) => (
                <div key={p.id} style={{ display: 'flex', flexWrap: 'wrap', gap: '2px 12px', padding: '9px 0', borderTop: `1px solid ${NX.border}`, fontSize: 13 }}>
                  <span style={{ flex: '0 0 190px', fontWeight: 600, color: NX.ink }}>{p.name}</span>
                  <span style={{ flex: '0 0 220px', color: NX.dim }}>{p.title}</span>
                  <span style={{ flex: '1 1 260px', color: p.state === 'waiting' || p.state === 'error' ? 'hsl(var(--color-red))' : NX.dim }}>{p.words}</span>
                </div>
              ))}
            </div>
          )}
          <Quiet>
            Nexus checks every 5 minutes. Someone who leaves or changes department comes out only if Nexus put them in; it never takes out
            an owner or anyone added by hand. Changing this page takes nobody out.
          </Quiet>
          {may && <SaveRow dirty={dirty} busy={busy} onSave={save} onDiscard={() => setTeam(dept.team || NONE)} />}
        </div>
      )}
    </Modal>
  );
}
