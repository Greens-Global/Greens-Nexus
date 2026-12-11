import { useEffect, useMemo, useState } from 'react'
import { api } from '../../api'
import { SkeletonBlocks } from '../../components/AsyncState'
import { SwitchRow, SettingRow, NumberBox } from '../../components/settings/SettingsUI'
import SaveRow from '../../components/SaveRow'
import { FS } from '../../lib/typeScale'
import Modal from '../shared/Modal'
import { C } from '../theme'
import { currentMonth, monthText, shiftMonth, toCents } from './months'

const head = { fontSize: FS.section, fontWeight: 600, color: C.gray900, margin: '24px 0 4px' }
const hint = { fontSize: FS.body, color: C.gray500, margin: '0 0 8px' }
const hourText = (h) => `${h % 12 || 12}:00 ${h < 12 ? 'AM' : 'PM'}`
const split = (text) => text.split(',').map((x) => x.trim()).filter(Boolean)

// The saved settings as the form's fields: amounts and nicknames as typed.
function toForm(s) {
  return { ...s, amount: s.amountCents ? (s.amountCents / 100).toFixed(2) : '',
    nick: Object.fromEntries(Object.entries(s.nicknames).map(([k, v]) => [k, v.join(', ')])) }
}

export default function ReviewBonusSettings({ onClose, onSaved }) {
  const [info, setInfo] = useState(null)
  const [form, setForm] = useState(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    api.getReviewBonusSettings()
      .then((d) => { setInfo(d); setForm(toForm(d.settings)) })
      .catch((e) => setError(e?.message || 'The settings could not be loaded.'))
  }, [])
  const set = (k, v) => setForm((p) => ({ ...p, [k]: v }))
  const dirty = useMemo(() => !!form && JSON.stringify(form) !== JSON.stringify(toForm(info.settings)), [form, info])

  async function save() {
    const amountCents = toCents(form.amount)
    if (!amountCents || amountCents < 100) { setError('Enter the bonus as dollars, such as 25 or 25.50.'); return }
    const { amount: _a, nick, ...rest } = form
    setBusy(true)
    setError('')
    try {
      const nicknames = Object.fromEntries(Object.entries(nick).map(([k, v]) => [k, split(v)]).filter(([, v]) => v.length))
      await api.saveReviewBonusSettings({ ...rest, amountCents, nicknames, monthlyCap: Number(form.monthlyCap) || 0,
        sendDay: Number(form.sendDay), recipients: form.recipients.filter((r) => r.email) })
      onSaved()
    } catch (e) {
      setError(e?.message || 'The settings could not be saved.')
      setBusy(false)
    }
  }

  const eligible = (p) => !form.excluded.includes(p.id) && (form.departments.includes(p.department) || form.included.includes(p.id))
  const inScope = (p) => form.departments.includes(p.department) || form.included.includes(p.id)
  const flip = (list, v) => (list.includes(v) ? list.filter((x) => x !== v) : [...list, v])
  const setRecipient = (i, patch) => set('recipients', form.recipients.map((r, j) => (j === i ? { ...r, ...patch } : r)))
  const months = Array.from({ length: 15 }, (_, i) => shiftMonth(currentMonth(), 2 - i))
  const withEmail = (info?.people || []).filter((p) => p.email)

  return (
    <Modal title="Review Bonus Settings" onClose={onClose} isDirty={dirty} onSave={save}>
      {!form && !error && <SkeletonBlocks count={5} height={44} />}
      {form && (
        <div style={{ display: 'flex', flexDirection: 'column' }}>
          <p style={hint}>
            Google does not allow asking staff to get reviews that name them, or setting review quotas. Tell the team never to ask for a name or for 5 stars.
          </p>
          <SettingRow title="First Month" desc="Reviews from before this month never count." control={(
            <select className="form-input" aria-label="First Month" value={form.startMonth} onChange={(e) => set('startMonth', e.target.value)}>
              <option value="">Not Started</option>
              {[...new Set([...months, ...(form.startMonth ? [form.startMonth] : [])])].map((m) => <option key={m} value={m}>{monthText(m)}</option>)}
            </select>)} />
          <SettingRow title="Bonus per Mention" desc="In dollars. Each confirmed mention adds it to the person's Time Sheet as a bonus." control={(
            <input className="form-input" aria-label="Bonus per Mention" inputMode="decimal" value={form.amount} onChange={(e) => set('amount', e.target.value)} style={{ width: 96 }} />)} />
          <SettingRow title="Most Paid Mentions per Person" desc="In one report. 0 means no limit." control={(
            <NumberBox label="Most Paid Mentions per Person" value={form.monthlyCap} max={1000} onChange={(v) => set('monthlyCap', v)} />)} />

          <h3 style={head}>Who Is Eligible</h3>
          <p style={hint}>Everyone in the departments you pick, less anyone you turn off. New hires join by themselves from their start date.</p>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px 18px', marginBottom: 10 }}>
            {info.departments.map((d) => (
              <label key={d} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: FS.body }}>
                <input type="checkbox" checked={form.departments.includes(d)} onChange={() => set('departments', flip(form.departments, d))} />{d}
              </label>
            ))}
          </div>
          <select className="form-input" value="" aria-label="Add a person from another department" style={{ marginBottom: 8 }}
                  onChange={(e) => e.target.value && setForm((p) => ({ ...p, included: [...p.included, e.target.value], excluded: p.excluded.filter((x) => x !== e.target.value) }))}>
            <option value="">Add a Person From Another Department...</option>
            {info.people.filter((p) => !inScope(p)).map((p) => <option key={p.id} value={p.id}>{p.name}{p.department ? ` - ${p.department}` : ''}</option>)}
          </select>
          {info.people.filter(inScope).map((p) => (
            <div key={p.id} style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', padding: '6px 0', borderTop: '1px solid ' + C.gray100 }}>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: FS.body, flex: '1 1 200px' }}>
                <input type="checkbox" checked={eligible(p)} onChange={() => set('excluded', flip(form.excluded, p.id))} />
                <span>{p.name} <span style={{ color: C.gray500 }}>{p.jobTitle}</span></span>
              </label>
              <input className="form-input" aria-label={`Nicknames for ${p.name}`} placeholder="Nicknames, separated by commas" value={form.nick[p.id] || ''}
                     onChange={(e) => set('nick', { ...form.nick, [p.id]: e.target.value })} style={{ flex: '1 1 200px', fontSize: FS.body }} />
            </div>
          ))}

          <h3 style={head}>Who Gets the Report</h3>
          <p style={hint}>Each person gets the locations picked for them. With none picked they get every location.</p>
          {form.recipients.map((r, i) => (
            <div key={i} style={{ padding: '10px 0', borderTop: '1px solid ' + C.gray100 }}>
              <div style={{ display: 'flex', gap: 8, marginBottom: 6 }}>
                <select className="form-input" aria-label="Recipient" value={r.email} onChange={(e) => setRecipient(i, { email: e.target.value })} style={{ flex: 1 }}>
                  <option value="">Pick a person</option>
                  {r.email && !withEmail.some((p) => p.email === r.email) && <option value={r.email}>{r.email} (no longer here)</option>}
                  {withEmail.map((p) => <option key={p.id} value={p.email}>{p.name}{p.jobTitle ? ` - ${p.jobTitle}` : ''}</option>)}
                </select>
                <button type="button" className="secondary-btn" onClick={() => set('recipients', form.recipients.filter((_, j) => j !== i))}>Remove</button>
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 16px' }}>
                {info.locations.map((l) => (
                  <label key={l.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: FS.label }}>
                    <input type="checkbox" checked={r.locations.includes(l.id)} onChange={() => setRecipient(i, { locations: flip(r.locations, l.id) })} />{l.name}
                  </label>
                ))}
              </div>
            </div>
          ))}
          <button type="button" className="secondary-btn" style={{ alignSelf: 'flex-start', marginTop: 4 }} onClick={() => set('recipients', [...form.recipients, { email: '', locations: [] }])}>Add Recipient</button>

          <h3 style={head}>Monthly Email</h3>
          <SwitchRow id="rb-email" title="Send Automatically" checked={form.emailOn} onChange={(v) => set('emailOn', typeof v === 'boolean' ? v : !form.emailOn)}
                     desc="Closes last month and emails the report. It waits while a mention is undecided or Google has not synced." />
          <SettingRow title="Day of the Month" control={<NumberBox label="Day of the Month" min={1} max={28} value={form.sendDay} onChange={(v) => set('sendDay', v)} />} />
          <SettingRow title="Time" desc="Pacific time." control={(
            <select className="form-input" aria-label="Time" value={form.sendHour} onChange={(e) => set('sendHour', Number(e.target.value))}>
              {Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{hourText(h)}</option>)}
            </select>)} />
        </div>
      )}
      {error && <div role="alert" style={{ fontSize: FS.body, color: C.red600, marginTop: 10 }}>{error}</div>}
      {form && <SaveRow dirty={dirty} busy={busy} onSave={save} onDiscard={() => { setForm(toForm(info.settings)); setError('') }} />}
    </Modal>
  )
}
