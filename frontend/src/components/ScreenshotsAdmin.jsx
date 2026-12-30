import { useState, useEffect, useCallback, useMemo } from 'react';
import { X, Camera, ChevronLeft, MoonStar, Monitor } from 'lucide-react';
import { api } from '../api';
import ImageLightbox from './ImageLightbox';
import { useWorkforceView } from './workforce/viewContext';
import { LoadingState } from './AsyncState';
import { DateInput } from '../ui/DateInput';

// ── Admin → Screenshots - work-session capture gallery ───────────────────────
// Pick a day → people with captures → their frames (signed URLs, 1h expiry).
// Shared computers (no owner) list by computer name; one opens to its frames
// grouped by the person who was on it.
// Idle badge shows how long since the last keyboard/mouse input at capture.

const byPerson = (shots) => [...shots].sort((a, b) => (a.who || '').localeCompare(b.who || '') || (a.email || '').localeCompare(b.email || '') || (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));

const frameWord = (n) => `${n} frame${n === 1 ? '' : 's'}`;

const localTime = (iso) => iso ? new Date(iso + 'Z').toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }) : '';

export default function ScreenshotsAdmin({ onClose, onBack, embedded = false, initialEmail = '', initialDate = '' }) {
  const [date, setDate] = useState(() => initialDate || new Date().toISOString().slice(0, 10));
  const [everyone, setPeople] = useState(null);
  // Workforce Analytics' team view narrows the list (no view = everyone).
  const { inView } = useWorkforceView();
  const people = useMemo(() => (everyone === null ? null : everyone.filter(p => inView(p.email))), [everyone, inView]);
  const [computers, setComputers] = useState([]);
  const [who, setWho] = useState(null);       // {email, name} or a shared PC {device, name}
  const [shots, setShots] = useState(null);
  const [viewIdx, setViewIdx] = useState(null);   // open lightbox at this shot index
  const [deepLinked, setDeepLinked] = useState(false);   // arrived straight to a person (from Coverage)

  const loadPeople = useCallback(() => {
    setPeople(null); setWho(null); setShots(null); setViewIdx(null);
    api.timeShots(date).then(r => { setPeople(r.people || []); setComputers(r.computers || []); })
      .catch(() => { setPeople([]); setComputers([]); });
  }, [date]);
  useEffect(() => { loadPeople(); }, [loadPeople]);

  useEffect(() => {
    if (!who) return;
    setShots(null); setViewIdx(null);
    api.timeShots(date, who.email || '', who.device || '')
      // A shared PC's frames run person by person, so the lightbox walks them in the order shown.
      .then(r => setShots(who.device ? byPerson(r.shots || []) : (r.shots || [])))
      .catch(() => setShots([]));
  }, [who, date]);

  // Deep-link: jump straight to a person's batch when opened with an email.
  useEffect(() => { if (initialDate) setDate(initialDate); }, [initialDate]);
  useEffect(() => {
    if (!initialEmail || who || everyone === null) return;
    const p = (everyone || []).find(x => (x.email || '').toLowerCase() === initialEmail.toLowerCase());
    setWho(p || { email: initialEmail, name: initialEmail });
    setDeepLinked(true);
  }, [initialEmail, everyone, who]);

  // Back: from a Coverage deep-link, return to Coverage; otherwise to the people list.
  const goBack = () => {
    if (deepLinked && onBack) { setDeepLinked(false); onBack(); }
    else setWho(null);
  };

  const body = (
      <div className={embedded ? undefined : 'nx-popup'} style={embedded
        ? { display: 'flex', flexDirection: 'column', fontFamily: 'Inter,sans-serif' }
        : { background: 'var(--card)', borderRadius: 16, display: 'flex', flexDirection: 'column', boxShadow: 'var(--shadow-lg)', fontFamily: 'Inter,sans-serif' }}>
        <div style={{ padding: embedded ? '0 0 12px' : '14px 20px', borderBottom: '1px solid var(--line)', display: 'flex', alignItems: 'center', gap: 10 }}>
          {who && (
            <button onClick={goBack} title={deepLinked ? 'Back to Coverage' : 'Back'} style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--muted)', display: 'flex', padding: 2 }}>
              <ChevronLeft size={17} />
            </button>
          )}
          <Camera size={16} style={{ color: 'var(--pine)' }} />
          <h3 style={{ margin: 0, fontSize: 15, fontWeight: 700, flex: 1 }}>
            Screenshots{who ? ` - ${who.name}` : ''}
          </h3>
          <DateInput ariaLabel="Day" value={date} onChange={setDate} style={{ fontSize: 12, width: 150 }} />
          {!embedded && <button aria-label="Close" onClick={onClose} style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--muted)', display: 'flex', padding: 4 }}><X size={18} /></button>}
        </div>

        <div style={{ flex: 1, overflowY: 'auto', padding: embedded ? '16px 0 0' : '16px 20px' }}>
          {!who && (
            people === null
              ? <LoadingState />
              : people.length === 0 && computers.length === 0
                ? <div style={{ textAlign: 'center', padding: '30px 20px', fontSize: 13, color: 'var(--muted)' }}>
                    {everyone.length
                      ? 'No one in this team view has captures on this day.'
                      : 'No captures on this day. Frames are saved every 5 minutes while someone is clocked in with screen capture on.'}
                  </div>
                : <div style={{ display: 'grid', gap: 8 }}>
                    {computers.length > 0 && <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--muted)' }}>Shared Computers</div>}
                    {computers.map(c => (
                      <button key={c.id} onClick={() => setWho({ device: c.id, name: c.name })}
                        style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '12px 14px', borderRadius: 12, cursor: 'pointer', textAlign: 'left',
                          border: '1.5px solid var(--line)', background: 'var(--card)', fontFamily: 'Inter,sans-serif' }}>
                        <Monitor size={15} style={{ color: 'var(--pine)' }} />
                        <span style={{ fontSize: 13, fontWeight: 700, flex: 1 }}>{c.name}</span>
                        <span style={{ fontSize: 12, color: 'var(--muted)' }}>{c.people} {c.people === 1 ? 'person' : 'people'} - {c.count} frame{c.count === 1 ? '' : 's'}</span>
                      </button>
                    ))}
                    {computers.length > 0 && people.length > 0 && <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--muted)', marginTop: 8 }}>People</div>}
                    {people.map(p => (
                      <button key={p.email} onClick={() => setWho(p)}
                        style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '12px 14px', borderRadius: 12, cursor: 'pointer', textAlign: 'left',
                          border: '1.5px solid var(--line)', background: 'var(--card)', fontFamily: 'Inter,sans-serif' }}>
                        <Camera size={15} style={{ color: 'var(--pine)' }} />
                        <span style={{ fontSize: 13, fontWeight: 700, flex: 1 }}>{p.name}</span>
                        <span style={{ fontSize: 12, color: 'var(--muted)' }}>{p.count} frame{p.count === 1 ? '' : 's'}</span>
                      </button>
                    ))}
                  </div>
          )}

          {who && (
            shots === null
              ? <LoadingState />
              : <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(240px, 1fr))', gap: 12 }}>
                  {shots.map((s, i) => [
                    who.device && (i === 0 || shots[i - 1].email !== s.email) && (
                      <div key={`h-${s.email}`} style={{ gridColumn: '1 / -1', fontSize: 13, fontWeight: 700, marginTop: i ? 8 : 0 }}>
                        {s.who} <span style={{ fontWeight: 400, color: 'var(--muted)' }}>- {frameWord(shots.filter(x => x.email === s.email).length)}</span>
                      </div>
                    ),
                    <button key={s.id} onClick={() => setViewIdx(i)} title="Click to view - use arrow keys to browse"
                      style={{ display: 'block', width: '100%', textAlign: 'left', padding: 0, border: '1px solid var(--line)', borderRadius: 10, overflow: 'hidden', background: 'var(--mist)', cursor: 'pointer', fontFamily: 'Inter,sans-serif' }}>
                      <img src={s.url} alt={`Capture ${localTime(s.at)}`} loading="lazy"
                        style={{ width: '100%', aspectRatio: '16/9', objectFit: 'cover', display: 'block' }} />
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '6px 10px' }}>
                        <span style={{ fontSize: 12, fontWeight: 800, color: 'var(--ink)' }}>{localTime(s.at)}</span>
                        <span style={{ fontSize: 11, color: 'var(--muted)', flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{s.activeView}</span>
                        {s.idleSec >= 300 && (
                          <span title={`No input for ${Math.round(s.idleSec / 60)} min at capture`}
                            style={{ display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 11, fontWeight: 800, color: 'var(--dk-amber-ink, #b45309)' }}>
                            <MoonStar size={10} /> idle {Math.round(s.idleSec / 60)}m
                          </span>
                        )}
                      </div>
                    </button>,
                  ])}
                </div>
          )}
        </div>
      </div>
  );

  return (
    <>
      {embedded ? body : (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.55)', zIndex: 1450, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }}
          onClick={e => e.target === e.currentTarget && onClose()}>
          {body}
        </div>
      )}
      <ImageLightbox shots={shots} index={viewIdx} setIndex={setViewIdx} />
    </>
  );
}
