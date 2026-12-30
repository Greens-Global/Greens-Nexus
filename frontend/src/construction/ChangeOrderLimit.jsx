// Settings > Construction > Change Order Limit (Neil, 12/29/2026,
// backend/construction_change_limit.py): over this amount a change order needs
// someone other than its writer to approve it. Layered: the default every
// company follows, or one company's own. Off until an amount is set.
import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import { ErrorBanner, SkeletonBlocks } from '../components/AsyncState';
import { NumberBox, SettingCard, SettingRow } from '../components/settings/SettingsUI';
import SaveRow from '../components/SaveRow';
import { useDraft } from '../lib/useDraft';
import { useGroupDirty } from '../lib/groupDirty';

const shown = (n) => (Number(n) > 0 ? String(n) : '');

export default function ChangeOrderLimit({ toastOk, toastErr, company = '', onOverride }) {
  const [cfg, setCfg] = useState(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [resetting, setResetting] = useState(false);
  const { draft, patch, reset: discard } = useDraft(cfg ? { amount: shown(cfg.amount) } : null, { rebase: true });
  const load = useCallback(() => {
    setErr('');
    api.changeOrderLimit(company).then(setCfg).catch((e) => setErr(e?.message || 'Could not load the change order limit.'));
  }, [company]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { if (cfg && company) onOverride?.(!!cfg.hasOverride); }, [cfg, company, onOverride]);

  const dirty = !!cfg && !!draft && Number(draft.amount || 0) !== Number(cfg.amount || 0);
  async function save() {
    setBusy(true);
    try {
      const out = await api.changeOrderLimitSave({ amount: Number(draft.amount || 0) }, company);
      setCfg(out);
      toastOk?.(out.amount > 0 ? 'Change order limit saved.' : 'No change order limit now.');
      return true;
    } catch (e) { toastErr?.(e?.message || 'Could not save the change order limit.'); return false; } finally { setBusy(false); }
  }
  useGroupDirty(dirty, save);
  async function useDefault() {
    setResetting(true);
    try {
      setCfg(await api.changeOrderLimitSave({ reset: true }, company));
      discard();
      toastOk?.('Back to the default limit.');
    } catch (e) { toastErr?.(e?.message || 'Could not save the change order limit.'); }
    setResetting(false);
  }

  if (err) return <div style={{ padding: 14 }}><ErrorBanner message={err} onRetry={load} /></div>;
  if (!cfg || !draft) return <div style={{ padding: 14 }}><SkeletonBlocks count={1} height={44} borderRadius={10} /></div>;
  return (
    <SettingCard>
      <SettingRow title="Needs Approval Over"
        desc="A change order over this amount waits until someone other than its writer approves it. Leave it empty for no limit."
        control={(
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <span style={{ fontSize: 13, color: 'var(--muted)' }}>$</span>
            <NumberBox label="Change order limit in dollars" min={0} max={1000000000} width={120} value={draft.amount} onChange={(v) => patch({ amount: v })} />
          </span>
        )} />
      <SaveRow dirty={dirty} busy={busy} onSave={save} onDiscard={discard} style={{ margin: 0, padding: '12px 18px' }}
        onUseDefault={company && cfg.hasOverride ? useDefault : undefined} useDefaultBusy={resetting} />
    </SettingCard>
  );
}
