// Settings > Marketing > Location Groups (Neil, 12/04/2026): "Access to
// specific locations should be restricted to departments. Someone that has
// access to marketing and ops as an editor should be able to see all the
// storage locations, but should not see the non-storage locations."
//
// A group is a name, its places (the properties Marketing files figures
// under, Google listings mapped to none, and Unassigned campaigns) and the
// People departments that see them. Below Administrator a person sees only
// the places of the groups naming their department; with no group at all
// everyone sees everything, as before (backend/marketing_reach.py). Every
// group is also a choice in the Location filter on every Marketing page.
//
// Typed names make this a form: one draft, one Save row (Settings saves one
// way, Oct 23 2026). Only an Administrator opens it (the route's own rule).
import { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronDown, Trash2 } from 'lucide-react';
import { api } from '../../api';
import { SkeletonBlocks } from '../../components/AsyncState';
import AnchoredMenu from '../../components/AnchoredMenu';
import SaveRow from '../../components/SaveRow';
import { useDraft } from '../../lib/useDraft';
import { useGroupDirty } from '../../lib/groupDirty';
import { FS } from '../../lib/typeScale';
import { useIsMobile } from '../../lib/useIsMobile';
import '../../operations/ops.css';

const note = { margin: 0, fontSize: FS.body, color: 'var(--muted)', lineHeight: 1.6 };
const label = { fontSize: FS.label, fontWeight: 600, color: 'var(--text-secondary)' };

function words(list, none) {
  if (!list.length) return none;
  return list.length > 3 ? `${list.slice(0, 2).join(', ')} and ${list.length - 2} more` : list.join(', ');
}

// A tick list in a menu - the same control as Operations' facility access.
function Pick({ name, what, options, value, onChange, none }) {
  const [open, setOpen] = useState(false);
  const btn = useRef(null);
  const flip = (o) => onChange(value.includes(o) ? value.filter((x) => x !== o) : [...value, o]);
  const extra = value.filter((v) => !options.includes(v));
  return (
    <div className="ops-ms" style={{ maxWidth: 'none', minWidth: 0 }}>
      <button type="button" ref={btn} className="ops-ms-btn" aria-haspopup="true" aria-expanded={open}
        aria-label={`${what} for ${name || 'this group'}: ${words(value, none)}`} onClick={() => setOpen((o) => !o)}>
        <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{words(value, none)}</span>
        <ChevronDown size={14} aria-hidden="true" />
      </button>
      <AnchoredMenu anchorRef={btn} open={open} onClose={() => setOpen(false)} role="group" aria-label={`${what} for ${name || 'this group'}`}
        minWidth={260} style={{ padding: 6, maxHeight: 340, overflowY: 'auto' }}>
        {[...options, ...extra].map((o) => (
          <label key={o} className="ops-ms-opt">
            <input type="checkbox" checked={value.includes(o)} onChange={() => flip(o)} />
            {o}{extra.includes(o) ? ' (no longer in Marketing)' : ''}
          </label>
        ))}
        {!options.length && !extra.length && <div style={{ ...note, padding: 8 }}>Nothing to pick yet.</div>}
      </AnchoredMenu>
    </div>
  );
}

const wire = ({ id, name, places, departments }) => ({ id, name, places, departments });
let seq = 0;
const blank = () => ({ id: '', key: `new-${++seq}`, name: '', places: [], departments: [] });

export default function LocationGroupsSettings({ toastOk, toastErr }) {
  const phone = useIsMobile('(max-width: 900px)');     // one under the other: the row is 510px at its narrowest
  const [loaded, setLoaded] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    setError('');
    api.getMarketingGroups()
      .then((out) => setLoaded({
        groups: (out?.groups || []).map((g) => ({ ...g, key: g.id })),
        places: out?.places || [],
        departments: out?.departments || [],
      }))
      .catch((e) => setError(e?.message || 'The location groups could not be loaded.'));
  }, []);
  useEffect(() => { load(); }, [load]);

  const { draft, setDraft, dirty, reset } = useDraft(loaded?.groups || null);
  const groups = draft || [];

  const save = useCallback(async () => {
    setBusy(true);
    try {
      // What was changed and removed here: a group a colleague added or edited
      // since this page opened stays as they left it.
      const was = new Map((loaded?.groups || []).map((g) => [g.id, JSON.stringify(wire(g))]));
      const kept = new Set(groups.map((g) => g.id));
      const out = await api.saveMarketingGroupChanges(groups.map(wire), {
        changed: groups.filter((g) => g.id && was.get(g.id) !== JSON.stringify(wire(g))).map((g) => g.id),
        deleted: [...was.keys()].filter((id) => !kept.has(id)),
      });
      setLoaded({ groups: (out?.groups || []).map((g) => ({ ...g, key: g.id })), places: out?.places || [], departments: out?.departments || [] });
      toastOk?.('Location groups saved.');
      return true;
    } catch (e) {
      toastErr?.(e?.message || 'The location groups were not saved.');
      return false;
    } finally {
      setBusy(false);
    }
  }, [groups, loaded, toastOk, toastErr]);
  useGroupDirty(dirty, save);

  if (error) return <p style={{ ...note, color: 'var(--danger, #b91c1c)' }}>{error} <button type="button" className="secondary-btn" onClick={load}>Retry</button></p>;
  if (!loaded) return <SkeletonBlocks count={3} height={44} />;

  const change = (key, p) => setDraft((list) => list.map((g) => (g.key === key ? { ...g, ...p } : g)));
  const missing = groups.some((g) => !g.name.trim());
  const used = new Set(groups.flatMap((g) => g.places));
  const loose = loaded.places.filter((p) => !used.has(p));

  return (
    <div>
      <p style={note}>
        {groups.length === 0
          ? 'No groups yet, so everyone with Marketing sees every location. Once there is a group, people below Administrator see only the locations of the groups that name their department.'
          : 'People below Administrator see only the locations of the groups that name their department. Administrators see everything.'}
      </p>
      {groups.length > 0 && loose.length > 0 && (
        <p style={{ ...note, marginTop: 6 }}>In no group, so Administrators only: {words(loose, '')}.</p>
      )}

      <div style={{ marginTop: 12 }}>
        {groups.map((g) => (
          <div key={g.key} style={{ display: 'grid', gridTemplateColumns: phone ? 'minmax(0, 1fr)' : 'minmax(140px, 1fr) minmax(180px, 2fr) minmax(160px, 1.5fr) auto', gap: 10, alignItems: 'end', padding: '12px 0', borderBottom: '1px solid var(--line)' }}>
            <label style={{ display: 'grid', gap: 4, minWidth: 0 }}>
              <span style={label}>Name</span>
              <input className="form-input" value={g.name} maxLength={120} placeholder="Storage" onChange={(e) => change(g.key, { name: e.target.value })} />
            </label>
            <div style={{ display: 'grid', gap: 4, minWidth: 0 }}>
              <span style={label}>Locations</span>
              <Pick name={g.name} what="Locations" options={loaded.places} value={g.places} none="No Locations" onChange={(places) => change(g.key, { places })} />
            </div>
            <div style={{ display: 'grid', gap: 4, minWidth: 0 }}>
              <span style={label}>Departments</span>
              <Pick name={g.name} what="Departments" options={loaded.departments} value={g.departments} none="Administrators Only" onChange={(departments) => change(g.key, { departments })} />
            </div>
            <button type="button" className="secondary-btn" aria-label={`Remove ${g.name || 'this group'}`} title="Remove" style={phone ? { justifySelf: 'start' } : undefined}
              onClick={() => setDraft((list) => list.filter((x) => x.key !== g.key))}>
              <Trash2 size={14} />
            </button>
          </div>
        ))}
      </div>

      <button type="button" className="secondary-btn" style={{ marginTop: 12 }} onClick={() => setDraft((list) => [...(list || []), blank()])}>
        Add Group
      </button>

      <SaveRow dirty={dirty} busy={busy} onSave={save} onDiscard={reset} saveDisabled={missing}
        note={missing ? 'Every group needs a name.' : 'A removed group stops limiting anyone once saved.'} />
    </div>
  );
}
