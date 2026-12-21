// Dev Testers (Sagar, 12/22/2026; backend dev_guard.py, routers/dev_guard.py).
// Settings > People & Access, on the dev site only: the people dev may send
// email, Teams messages and phone alerts to - anyone else is left off and
// the send is listed under Would Have Sent. Not the same list as Dev Access
// (who may sign in to dev). A Super Administrator adds and removes; a change
// saves at once, with a toast. Never shown on production.
import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../../api';
import { useRole } from '../../contexts/RoleContext';
import { formatDateTime } from '../../lib/datetime';
import PersonSearchSelect from '../PersonSearchSelect';
import { SkeletonBlocks } from '../AsyncState';

const KIND_WORDS = {
  email: 'Email', teams: 'Teams', push: 'Phone alert', sms: 'Text message', microsoft: 'Microsoft 365',
  cubby: 'Cubby', egnyte: 'Egnyte', github: 'GitHub', google: 'Google', intacct: 'Intacct', other: 'Outside system',
};
const SHOWN = 20;

export default function DevTestersPanel({ toastOk, toastErr }) {
  const { can, actingAs } = useRole();
  const mayEdit = can('owner') && !actingAs;
  const [data, setData] = useState(null);
  const [err, setErr] = useState('');
  const [people, setPeople] = useState([]);
  const [saving, setSaving] = useState(false);

  const load = useCallback(() => {
    api.getDevGuard(SHOWN)
      .then((d) => { setErr(''); setData(d); })
      .catch((e) => setErr(e?.message || "Couldn't load Dev Testers."));
  }, []);
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    api.getPeopleDirectory().then((r) => setPeople(Array.isArray(r) ? r : (r?.people || []))).catch(() => {});
  }, []);

  const names = useMemo(() => {
    const m = {};
    for (const p of people) if (p?.email) m[p.email.toLowerCase()] = p.name || p.email;
    return m;
  }, [people]);

  const testers = data?.testers || [];
  const fromServer = (data?.envTesters || []).filter((e) => !testers.includes(e));

  const save = async (next, words) => {
    setSaving(true);
    try {
      const r = await api.setDevTesters(next);
      setData((d) => ({ ...d, testers: r?.testers || next }));
      toastOk?.(words);
    } catch (e) {
      toastErr?.(e?.message || "Couldn't save Dev Testers.");
    } finally {
      setSaving(false);
    }
  };
  const add = (email) => {
    const e = (email || '').trim().toLowerCase();
    if (!e || testers.includes(e)) return;
    save([...testers, e], `${names[e] || e} gets dev's emails now.`);
  };
  const remove = (email) => save(testers.filter((t) => t !== email), `${names[email] || email} no longer gets dev's emails.`);

  if (err) {
    return <p className="nx-set-row-desc" role="alert">{err} <button type="button" className="nx-devt-quiet" onClick={load}>Try Again</button></p>;
  }
  if (!data) return <SkeletonBlocks count={3} height={40} />;

  const offered = people.filter((p) => p?.email && !testers.includes(p.email.toLowerCase()));
  const rows = data.rows || [];

  return (
    <div className="nx-devt">
      <div className="nx-devt-list">
        {testers.length === 0 && fromServer.length === 0 && (
          <p className="nx-devt-empty">Nobody yet - dev sends nothing to anyone.</p>
        )}
        {testers.map((e) => (
          <div key={e} className="nx-devt-row">
            <span className="nx-devt-who"><span className="nx-devt-name">{names[e] || e}</span>
              {names[e] && <span className="nx-devt-mail">{e}</span>}</span>
            {mayEdit && (
              <button type="button" className="nx-devt-quiet" disabled={saving} onClick={() => remove(e)}
                aria-label={`Remove ${names[e] || e}`}>Remove</button>
            )}
          </div>
        ))}
        {fromServer.map((e) => (
          <div key={e} className="nx-devt-row">
            <span className="nx-devt-who"><span className="nx-devt-name">{names[e] || e}</span>
              <span className="nx-devt-mail">Set on the server - IT changes it there</span></span>
          </div>
        ))}
      </div>
      {mayEdit ? (
        <div className="nx-devt-add">
          <PersonSearchSelect placeholder="Add a person from People" groups={[{ label: 'Nexus People', people: offered }]} onPick={add} />
        </div>
      ) : (
        <p className="nx-devt-empty">Only a Super Administrator can change this list.</p>
      )}

      <h3 className="nx-devt-head">Would Have Sent</h3>
      <p className="nx-devt-sentence">
        {data.skipped ? `${data.skipped} ${data.skipped === 1 ? 'send was' : 'sends were'} held back on dev${data.skipped > rows.length ? `; the latest ${rows.length} are below` : ''}.`
          : 'Nothing has been held back yet.'}
      </p>
      {rows.map((r, i) => (
        <div key={i} className="nx-devt-sent">
          <span className="nx-devt-sent-what">{KIND_WORDS[r.kind] || r.kind}{r.summary ? ` - ${r.summary}` : ''}</span>
          <span className="nx-devt-mail">{r.people ? `To ${r.people}` : r.target} - {formatDateTime(r.at)}</span>
        </div>
      ))}
    </div>
  );
}
