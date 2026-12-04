import { useState } from 'react'
import Modal from '../shared/Modal'
import { FS } from '../../lib/typeScale'
import { useMoney } from './format'
import { C } from '../theme'

const PERIODS = [
  { key: 'monthly', label: 'Monthly' },
  { key: 'quarterly', label: 'Quarterly' },
  { key: 'half-yearly', label: 'Half-Yearly' },
  { key: 'yearly', label: 'Yearly' },
]

const MULTIPLIER = {
  monthly: 1,
  quarterly: 3,
  'half-yearly': 6,
  yearly: 12,
}

function toDisplay(monthly, period) {
  const value = monthly * MULTIPLIER[period]
  return value === 0 ? '' : String(Math.round(value * 100) / 100)
}

const cellInput = { width: '100%', padding: '6px 10px', borderRadius: 8, border: '1px solid ' + C.gray200, fontSize: 13 }

export default function SetBudgetModal({
  facilities,
  googleBudgetByProperty,
  // Saves every facility at once on the server (Marketing.jsx) - only for the
  // Marketing editor grant. Without it the budgets are shown read-only:
  // nothing pretends to save what a reload would lose.
  onSaveAll,
  onClose,
}) {
  const money = useMoney()
  const readOnly = !onSaveAll
  const [period, setPeriod] = useState('monthly')
  const [google, setGoogle] = useState(googleBudgetByProperty)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')

  function handleChange(facility, raw) {
    if (raw.trim() === '') {
      setError('')
      setGoogle((prev) => ({ ...prev, [facility]: 0 }))
      return
    }
    const parsed = Number(raw)
    if (Number.isNaN(parsed) || parsed < 0) {
      setError('Budgets must be zero or more.')
      return
    }
    setError('')
    const monthly = parsed / MULTIPLIER[period]
    setGoogle((prev) => ({ ...prev, [facility]: monthly }))
  }

  const googleSubtotal = facilities.reduce((a, f) => a + (google[f] ?? 0), 0) * MULTIPLIER[period]

  async function handleSave() {
    if (readOnly || error || saving) return
    setSaving(true)
    setSaveError('')
    try {
      await onSaveAll(Object.fromEntries(facilities.map((f) => [f, google[f] ?? 0])))
    } catch (e) {
      setSaveError(e?.message || 'The budgets could not be saved - please try again.')
      setSaving(false)
      return
    }
    setSaving(false)
    onClose()
  }
  const dirty = !readOnly && facilities.some((f) => (google[f] ?? 0) !== (googleBudgetByProperty[f] ?? 0))

  return (
    <Modal title={readOnly ? 'Budgets' : 'Set Budget'} onClose={onClose} width="max-w-2xl" isDirty={dirty} onSave={readOnly || error ? undefined : handleSave}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        <div>
          <label style={{ display: 'block', fontSize: 13, fontWeight: 500, color: C.gray600, marginBottom: 6 }}>Budget Period</label>
          <div style={{ display: 'flex', gap: 8 }}>
            {PERIODS.map((p) => {
              const active = period === p.key
              return (
                <button
                  key={p.key}
                  type="button"
                  onClick={() => setPeriod(p.key)}
                  style={{
                    flex: 1,
                    padding: '6px 12px',
                    borderRadius: 8,
                    border: '1px solid ' + (active ? C.gray900 : C.gray200),
                    fontSize: 13,
                    fontWeight: 500,
                    background: active ? C.gray900 : 'transparent',
                    color: active ? C.white : C.gray600,
                  }}
                  onMouseEnter={(e) => { if (!active) e.currentTarget.style.background = C.gray50 }}
                  onMouseLeave={(e) => { if (!active) e.currentTarget.style.background = 'transparent' }}
                >
                  {p.label}
                </button>
              )
            })}
          </div>
        </div>

        {readOnly && (
          <p style={{ fontSize: FS.body, color: C.gray500, margin: 0 }}>
            Only people with the Marketing editor grant can change budgets.
          </p>
        )}
        <div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, padding: '8px 0', fontSize: FS.label, color: C.gray500 }}>
            <div>Property</div>
            <div>Google Ads Budget</div>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column' }}>
            {facilities.map((f) => (
              <div key={f} style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, padding: '8px 0', alignItems: 'center', borderTop: '1px solid ' + C.gray100 }}>
                <div style={{ fontSize: 13, color: C.gray700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{f}</div>
                {readOnly ? (
                  <div style={{ fontSize: FS.body, color: C.gray900 }}>{money((google[f] ?? 0) * MULTIPLIER[period])}</div>
                ) : (
                  <input
                    type="number"
                    min={0}
                    step="0.01"
                    value={toDisplay(google[f] ?? 0, period)}
                    onChange={(e) => handleChange(f, e.target.value)}
                    aria-label={`Google Ads budget for ${f}`}
                    style={cellInput}
                  />
                )}
              </div>
            ))}
          </div>
        </div>

        {(error || saveError) && <div role="alert" style={{ fontSize: 13, color: C.red500 }}>{error || saveError}</div>}

        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, padding: '8px 0', borderTop: '1px solid ' + C.gray200, fontSize: FS.body }}>
          <div style={{ color: C.gray500 }}>Google Ads Total</div>
          <div style={{ fontWeight: 600, color: C.gray900 }}>{money(googleSubtotal)}</div>
        </div>
        <p style={{ fontSize: FS.meta, color: C.gray500, marginTop: -8 }}>
          Budgets are always stored monthly - switching the period just rescales what you see and enter.
        </p>

        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 8, paddingTop: 4 }}>
          <button
            type="button"
            onClick={onClose}
            style={{ padding: '8px 12px', borderRadius: 8, fontSize: 13, fontWeight: 500, color: C.gray600, background: 'transparent' }}
            onMouseEnter={(e) => (e.currentTarget.style.background = C.gray100)}
            onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
          >
            {readOnly ? 'Close' : 'Cancel'}
          </button>
          {!readOnly && <button
            type="button"
            onClick={handleSave}
            style={{ padding: '8px 12px', borderRadius: 8, background: C.emerald600, color: C.white, fontSize: 13, fontWeight: 500 }}
            onMouseEnter={(e) => (e.currentTarget.style.background = C.emerald700)}
            onMouseLeave={(e) => (e.currentTarget.style.background = C.emerald600)}
          >
            {saving ? 'Saving...' : 'Save Changes'}
          </button>}
        </div>
      </div>
    </Modal>
  )
}
