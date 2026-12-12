import { useEffect, useMemo, useState } from 'react'
import { api } from '../../api'
import { SkeletonBlocks, ErrorBanner } from '../../components/AsyncState'
import { FS } from '../../lib/typeScale'
import Modal from '../shared/Modal'
import { ALL_PROPERTIES } from '../shared/facilities'
import { C } from '../theme'
import { AdFields, MatchSelect, adBody, adProblem, btn, input, label, primaryBtn, quiet, sectionTitle, useAdDraft } from './adsEditUi'

// "+ New" > Campaign (Neil, 12/10/2026, Managers and above): a Google Ads
// Search campaign for one property, made in ONE all-or-nothing call
// (backend/google_ads_edit.create_campaign) - the budget, bidding, a radius
// around the property's map point from Cubby, an ad group, keywords and one
// ad. It starts Paused unless "Start Showing Ads Now" is picked, and is
// mapped to the property at once, so its spend lands where it belongs.
export default function NewCampaignSheet({ property = ALL_PROPERTIES, onClose, onCreated }) {
  const [choices, setChoices] = useState(null)
  const [loadError, setLoadError] = useState('')
  const [form, setForm] = useState({
    accountId: '', facility: '', name: '', dailyBudget: '', bidding: 'clicks', bid: '', radiusMiles: '10',
    keywords: '', matchType: 'PHRASE', status: 'PAUSED',
  })
  const [draft, setDraft] = useAdDraft(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [made, setMade] = useState(null)
  const set = (k) => (v) => setForm((f) => ({ ...f, [k]: v }))

  useEffect(() => {
    let live = true
    api.getAdsNewCampaignChoices().then((c) => {
      if (!live) return
      setChoices(c)
      const lead = c.properties.find((p) => p.name === property && p.hasPoint) || c.properties.find((p) => p.hasPoint)
      setForm((f) => ({ ...f, accountId: c.accounts[0]?.id || '', facility: lead?.name || '', name: lead ? `${lead.name} - Search` : '' }))
    }).catch((e) => { if (live) setLoadError(e?.message || 'Google Ads could not be read.') })
    return () => { live = false }
  }, [property])

  const limits = choices?.limits
  const picked = choices?.properties.find((p) => p.name === form.facility)
  const problem = useMemo(() => {
    if (!limits) return ''
    if (!form.facility) return 'Pick the property.'
    if (picked && !picked.hasPoint) return `Cubby has no map point for ${form.facility}, so Nexus cannot aim the campaign around it.`
    if (!form.name.trim()) return 'Name the campaign.'
    const b = Number(form.dailyBudget)
    if (!(b >= 1 && b <= limits.dailyBudget)) return `Enter a daily budget between $1 and $${limits.dailyBudget.toLocaleString('en-US')}.`
    if (form.bidding === 'manual' && !(Number(form.bid) >= 0.01)) return 'Manual bidding needs a default bid.'
    const r = Number(form.radiusMiles)
    if (!(r >= 1 && r <= limits.radius)) return `Pick a radius of 1 to ${limits.radius} miles.`
    if (!form.keywords.trim()) return 'Add at least one keyword.'
    return adProblem(draft, limits)
  }, [form, draft, limits, picked])
  const dirty = !made && (form.keywords.trim() || form.dailyBudget || draft.headlines.some((h) => h.trim()))

  async function create() {
    if (problem || busy) return
    setBusy(true)
    setError('')
    try {
      const out = await api.createAdsCampaign({ ...form, ...adBody(draft), bid: form.bidding === 'manual' ? form.bid : null })
      setMade(out)
      onCreated?.(out)
    } catch (e) {
      setError(e?.message || 'Google Ads did not make the campaign.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal title="New Campaign" onClose={onClose} isDirty={!!dirty}>
      {loadError ? <ErrorBanner message={loadError} />
        : !choices ? <SkeletonBlocks count={4} height={44} />
        : made ? (
          <div>
            <p style={{ fontSize: FS.read, color: C.gray900, margin: '0 0 12px' }}>
              "{form.name}" is in Google Ads{form.status === 'PAUSED' ? ', paused - turn it on from the campaign when it is ready' : ' and starts showing once Google has reviewed the ad'}.
            </p>
            <div style={{ display: 'flex', gap: 8 }}>
              <button type="button" className="primary-btn" onClick={() => onClose(made.key)}>Open the Campaign</button>
              <button type="button" className="secondary-btn" onClick={() => onClose()}>Done</button>
            </div>
          </div>
        ) : (
          <div style={{ fontSize: FS.body, color: C.gray700 }}>
            <p style={quiet}>A Search campaign for one property: people searching within the radius see the ad. Everything is made in one step, or nothing is.</p>

            <h3 style={{ ...sectionTitle, marginTop: 8 }}>Where</h3>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 12 }}>
              <div>
                <label style={label} htmlFor="nx-nc-property">Property</label>
                <select id="nx-nc-property" className="form-select" value={form.facility} style={input}
                        onChange={(e) => setForm((f) => ({ ...f, facility: e.target.value, name: !f.name || f.name === `${f.facility} - Search` ? `${e.target.value} - Search` : f.name }))}>
                  <option value="">Pick a property</option>
                  {choices.properties.map((p) => <option key={p.name} value={p.name}>{p.name}{p.hasPoint ? '' : ' (no map point in Cubby)'}</option>)}
                </select>
              </div>
              <div>
                <label style={label} htmlFor="nx-nc-radius">Radius in Miles</label>
                <input id="nx-nc-radius" type="number" min="1" max={limits.radius} value={form.radiusMiles} onChange={(e) => set('radiusMiles')(e.target.value)} style={input} />
              </div>
              {choices.accounts.length > 1 && (
                <div>
                  <label style={label} htmlFor="nx-nc-account">Google Ads Account</label>
                  <select id="nx-nc-account" className="form-select" value={form.accountId} onChange={(e) => set('accountId')(e.target.value)} style={input}>
                    {choices.accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                  </select>
                </div>
              )}
            </div>

            <h3 style={sectionTitle}>Campaign</h3>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 12 }}>
              <div style={{ gridColumn: '1 / -1' }}>
                <label style={label} htmlFor="nx-nc-name">Name</label>
                <input id="nx-nc-name" value={form.name} onChange={(e) => set('name')(e.target.value)} style={input} />
              </div>
              <div>
                <label style={label} htmlFor="nx-nc-budget">Daily Budget ($)</label>
                <input id="nx-nc-budget" type="number" min="1" step="0.01" value={form.dailyBudget} onChange={(e) => set('dailyBudget')(e.target.value)} style={input} />
              </div>
              <div>
                <label style={label} htmlFor="nx-nc-bidding">Bidding</label>
                <select id="nx-nc-bidding" className="form-select" value={form.bidding} onChange={(e) => set('bidding')(e.target.value)} style={input}>
                  {choices.bidding.map((b) => <option key={b.key} value={b.key}>{b.label}</option>)}
                </select>
              </div>
              {form.bidding === 'manual' && (
                <div>
                  <label style={label} htmlFor="nx-nc-bid">Default Bid ($)</label>
                  <input id="nx-nc-bid" type="number" min="0.01" step="0.01" value={form.bid} onChange={(e) => set('bid')(e.target.value)} style={input} />
                </div>
              )}
            </div>
            {form.bidding === 'conversions' && <p style={{ ...quiet, fontSize: FS.label, marginTop: 6 }}>Maximize Conversions learns from the website's rentals and leads, so it works best once those are being counted.</p>}

            <h3 style={sectionTitle}>Keywords</h3>
            <label style={label} htmlFor="nx-nc-keywords">One per line</label>
            <textarea id="nx-nc-keywords" rows={4} value={form.keywords} onChange={(e) => set('keywords')(e.target.value)} style={{ ...input, resize: 'vertical' }}
                      placeholder={'self storage near me\nstorage units\nclimate controlled storage'} />
            <div style={{ marginTop: 8 }}><MatchSelect value={form.matchType} onChange={set('matchType')} /></div>

            <h3 style={sectionTitle}>Ad</h3>
            <AdFields draft={draft} setDraft={setDraft} limits={limits} idPrefix="nx-nc-ad" />

            <h3 style={sectionTitle}>Start</h3>
            {[['PAUSED', 'Paused - turn it on when it is ready'], ['ENABLED', 'Start Showing Ads Now']].map(([v, words]) => (
              <label key={v} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '4px 0', fontSize: FS.body, color: C.gray700 }}>
                <input type="radio" name="nx-nc-status" checked={form.status === v} onChange={() => set('status')(v)} /> {words}
              </label>
            ))}

            {error && <p role="alert" style={{ fontSize: FS.body, color: C.red700, margin: '12px 0 0' }}>{error}</p>}
            {problem && !error && <p style={{ fontSize: FS.label, color: C.gray500, margin: '12px 0 0' }}>{problem}</p>}
            <div style={{ display: 'flex', gap: 8, marginTop: 16 }}>
              <button type="button" style={problem ? btn : primaryBtn} disabled={!!problem || busy} onClick={create}>
                {busy ? 'Making the Campaign...' : 'Make the Campaign'}
              </button>
              <button type="button" style={btn} onClick={() => onClose()}>Cancel</button>
            </div>
          </div>
        )}
    </Modal>
  )
}
