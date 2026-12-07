// My Profile > Connections (Neil, 12/04/2026): "Unless it is a user-specific
// connection. That should go in user profile." Egnyte is each person's own
// sign-in, so whether it is connected, and Disconnect, live here; Files shows
// the strip only while you are not connected.
import { ConnectStrip } from '../egnyte/EgnyteApp';
import { useEgnyteStatus } from '../egnyte/lib';
import { LoadingState } from './AsyncState';

export default function EgnyteConnectionSection() {
  const { loading, configured, oauth, error, recheck } = useEgnyteStatus();
  const quiet = { margin: 0, fontSize: 13, color: 'var(--muted)', lineHeight: 1.6 };
  if (loading) return <LoadingState label="Checking your connections" />;
  if (error) return <p style={quiet}>{error}</p>;
  if (!configured || !oauth?.enabled) return <p style={quiet}>Nothing here needs your own sign-in yet. Egnyte uses the company connection.</p>;
  return (
    <div style={{ display: 'grid', gap: 8 }}>
      <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--ink)' }}>Egnyte</div>
      <ConnectStrip oauth={oauth} onChanged={recheck} full />
    </div>
  );
}
