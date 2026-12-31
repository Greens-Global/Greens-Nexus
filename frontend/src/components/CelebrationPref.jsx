// Profile > Date & Time > Birthday and Work Anniversary (12/30/2026): whether
// Teams wishes you well on the day (on by default). Backend: routers/roles.py
// /roles/me/celebrations, teams_celebrations.py. A switch saves on change.
import { useEffect, useState } from 'react';
import { api } from '../api';
import { SwitchRow } from './settings/SettingsUI';

export default function CelebrationPref() {
  const [on, setOn] = useState(null);
  const [status, setStatus] = useState('');

  useEffect(() => {
    let live = true;
    Promise.resolve().then(() => api.getMyCelebrations())
      .then((s) => { if (live) setOn(!!s.on); })
      .catch(() => {});
    return () => { live = false; };
  }, []);

  const save = async (next) => {
    setStatus('Saving...');
    try {
      setOn((await api.setMyCelebrations(next)).on);
      setStatus('Saved.');
    } catch (e) {
      setStatus(e?.detail || e?.message || 'Could not save');
    }
  };

  if (on === null) return null;
  return (
    <SwitchRow id="profile-celebrations" title="Birthday and Work Anniversary in Teams" checked={on}
      disabled={status === 'Saving...'} onChange={save}
      desc={<span role="status">{status || 'On the day, your team’s Teams channel is asked to join in wishing you well. Your age is never shown. Off: nothing is posted.'}</span>} />
  );
}
