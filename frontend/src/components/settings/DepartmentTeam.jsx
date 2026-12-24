import { useEffect, useState } from 'react';
import { api } from '../../api';
import { Modal, ChipMultiSelect } from '../../tasks/components';
import { NX } from '../../tasks/theme';
import SaveRow from '../SaveRow';
import { SkeletonBlocks } from '../AsyncState';

// A department's team in Microsoft Teams (Neil, 12/24/2026): whoever joins the
// department joins the team. The department row says it in one line; the sheet
// picks the team and who also joins each PRIVATE channel (Teams keeps a member
// list of its own for those; every other channel comes with the team).

export const listWords = (xs) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);

const linkBtn = { border: 'none', background: 'none', padding: 0, cursor: 'pointer', color: 'var(--wk-brand-ink)', fontWeight: 600, fontSize: 12, fontFamily: 'inherit' };

export function DepartmentTeamLine({ dept, onOpen }) {
  const t = dept.team;
  const extra = (t?.channels || []).filter((c) => c.titles?.length);
  return (
    <div data-dept-team={dept.id} style={{ flex: '1 0 100%', fontSize: 12, color: 'var(--muted)', lineHeight: 1.5 }}>
      {t?.id
        ? <>New people join {t.name} in Microsoft Teams.{extra.map((c) => ` ${listWords(c.titles)} also join ${c.name}.`)} </>
        : <>No team in Microsoft Teams. </>}
      <button type="button" style={linkBtn} aria-label={`${t?.id ? 'Change' : 'Choose'} the Microsoft team for ${dept.name}`} onClick={() => onOpen(dept)}>
        {t?.id ? 'Change' : 'Choose a Team'}
      </button>
    </div>
  );
}

const H = ({ children }) => <div style={{ fontSize: 14, fontWeight: 600, color: NX.ink, marginBottom: 6 }}>{children}</div>;
const Quiet = ({ children, style }) => <div style={{ fontSize: 13, color: NX.dim, lineHeight: 1.55, ...style }}>{children}</div>;

export default function DepartmentTeamSheet({ entity, dept, onClose, onSave }) {
  const [view, setView] = useState(null);
  const [team, setTeam] = useState(dept.team || { id: '', name: '', channels: [] });
  useEffect(() => { api.getDepartmentTeam(entity.id, dept.id).then(setView); }, [entity.id, dept.id]);
  const picked = view?.teams.find((t) => t.id === team.id);
  const shared = (picked?.channels || []).filter((c) => c.type !== 'private');
  const closed = (picked?.channels || []).filter((c) => c.type === 'private');
  const titlesOf = (id) => (team.channels || []).find((c) => c.id === id)?.titles || [];
  const setTitles = (c, titles) => setTeam({ ...team, channels: [...(team.channels || []).filter((x) => x.id !== c.id), { id: c.id, name: c.name, titles }] });
  const dirty = JSON.stringify(team) !== JSON.stringify(dept.team || { id: '', name: '', channels: [] });
  const waiting = (view?.people || []).filter((p) => p.state !== 'in');
  return (
    <Modal title={`${dept.name} in Microsoft Teams`} onClose={onClose} isDirty={dirty}>
      {!view ? <SkeletonBlocks count={4} /> : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 24 }}>
          <div>
            <H>Team</H>
            <select className="form-input" aria-label="Microsoft team" value={team.id} style={{ width: '100%', maxWidth: 420, fontSize: 13 }}
              onChange={(e) => { const t = view.teams.find((x) => x.id === e.target.value); setTeam({ id: t?.id || '', name: t?.name || '', channels: [] }); }}>
              <option value="">No team</option>
              {view.teams.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
            </select>
            {picked && <Quiet style={{ marginTop: 8 }}>Everyone in {dept.name} joins it, and gets {listWords(shared.map((c) => c.name))}.</Quiet>}
          </div>
          {closed.map((c) => (
            <div key={c.id} data-private-channel={c.id}>
              <H>{c.name}</H>
              <Quiet style={{ marginBottom: 8 }}>A private channel. Only these job titles join it.</Quiet>
              <div style={{ maxWidth: 620 }}>
                <ChipMultiSelect value={titlesOf(c.id)} options={view.titles.map((t) => ({ id: t, label: t }))} placeholder="Nobody joins it from Nexus" onChange={(v) => setTitles(c, v)} />
              </div>
            </div>
          ))}
          <div data-team-people="">
            <H>People</H>
            <Quiet style={{ marginBottom: 4 }}>
              {view.people.length - waiting.length} of {view.people.length} are in the team.{waiting.length ? ` ${waiting.length} waiting on a Microsoft 365 account.` : ''}
            </Quiet>
            {view.people.map((p) => (
              <div key={p.name} style={{ display: 'flex', gap: 12, padding: '9px 0', borderTop: `1px solid ${NX.border}`, fontSize: 13 }}>
                <span style={{ flex: '0 0 190px', fontWeight: 600, color: NX.ink }}>{p.name}</span>
                <span style={{ flex: '0 0 220px', color: NX.dim }}>{p.title}</span>
                <span style={{ flex: 1, color: p.state === 'in' ? NX.dim : 'hsl(var(--color-red))' }}>{p.words}</span>
              </div>
            ))}
          </div>
          <Quiet>Someone who changes department or leaves comes out of the team only if Nexus put them in. Nexus never touches a team owner, a guest or anyone IT added by hand.</Quiet>
          <SaveRow dirty={dirty} onSave={() => onSave(team)} onDiscard={() => setTeam(dept.team || { id: '', name: '', channels: [] })} />
        </div>
      )}
    </Modal>
  );
}
