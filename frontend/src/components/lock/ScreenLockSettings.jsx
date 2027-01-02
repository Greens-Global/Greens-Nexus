// Profile > Security > Screen Lock (Neil, 01/01/2027): your PIN and a shorter
// time of your own. Shown on a computer only - a phone has nothing to set.
import { useState } from 'react';
import { api } from '../../api';
import { useScreenLock, openPinSetup, setLockServer } from '../../lib/screenLock';
import { SettingCard, SettingRow } from '../settings/SettingsUI';

const words = (m) => (m % 60 === 0 ? `${m / 60} hour${m === 60 ? '' : 's'}` : `${m} minutes`);

export default function ScreenLockSettings({ onSetPin }) {
  const { usable, server } = useScreenLock();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (!usable || !server) return null;
  async function pick(e) {
    const v = e.target.value === '' ? null : Number(e.target.value);
    setBusy(true); setError('');
    try { setLockServer(await api.saveScreenLockMinutes(v)); } catch (err) { setError(err?.message || 'Could not save that time.'); }
    setBusy(false);
  }
  const own = server.ownMinutes && server.ownMinutes < server.maxMinutes ? server.ownMinutes : '';
  return (
    <div style={{ marginBottom: 22 }}>
      <h4 style={{ margin: '0 0 8px', fontSize: 13, fontWeight: 600, color: 'var(--ink)' }}>Screen Lock</h4>
      <p style={{ fontSize: 13, color: 'var(--muted)', lineHeight: 1.55, margin: '0 0 12px' }}>
        {server.pinSet ? 'Nexus locks on a computer when you step away. You stay signed in, and your work is where you left it.'
          : 'Nexus can lock on a computer when you step away. It starts once you set a PIN.'}
      </p>
      <SettingCard>
        <SettingRow title="PIN" desc={server.pinSet ? '4 digits, the same on every computer you use. We send you a code before it changes.' : '4 digits, the same on every computer you use.'}
          control={<button type="button" className="secondary-btn" style={{ fontSize: 13 }} onClick={() => { onSetPin?.(); openPinSetup('change'); }}>{server.pinSet ? 'Change PIN' : 'Set a PIN'}</button>} />
        {server.pinSet && (
          <SettingRow title="Lock After" desc={`Your company allows up to ${words(server.maxMinutes)}.`}
            control={(
              <select className="form-input" aria-label="Lock After" value={own} disabled={busy} onChange={pick} style={{ fontSize: 13, width: 140 }}>
                <option value="">{words(server.maxMinutes)}</option>
                {[...server.choices].reverse().map((m) => <option key={m} value={m}>{words(m)}</option>)}
              </select>
            )} />
        )}
      </SettingCard>
      {error && <p role="alert" style={{ fontSize: 13, color: 'hsl(var(--color-red))', margin: '8px 0 0' }}>{error}</p>}
    </div>
  );
}
