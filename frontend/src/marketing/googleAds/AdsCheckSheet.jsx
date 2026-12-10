import { useCallback, useEffect, useState } from 'react'
import { api } from '../../api'
import { ErrorBanner, SkeletonBlocks } from '../../components/AsyncState'
import { formatDate, formatPacificDateTime } from '../../lib/datetime'
import { FS } from '../../lib/typeScale'
import Modal from '../shared/Modal'
import { C } from '../theme'
import { minus, noMinusZero, showsZero } from '../../lib/numberText'

// Check Against Google (Neil, 12/04/2026: "if the data is not accurate, then
// it's just dangerous"). Asks Google Ads, live, for its own totals over the
// page's range and lays them beside what Nexus shows (GET /marketing/ads/check,
// google_ads.check) - per account, then each campaign that differs - and says
// what each account counts as a conversion, so "is the website sending
// conversions?" has a plain answer. Reads only. The look is the house rule:
// sentences, hairline rows, a difference as red words.

const LABEL = { impressions: 'Impressions', clicks: 'Clicks', conversions: 'Conversions', spend: 'Spend' }
const money = (n) => { const t = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); return `${minus(n, t)}$${t}` }
const num = (m, n) => (m === 'spend' ? money(n) : noMinusZero(n.toLocaleString('en-US', { maximumFractionDigits: 2 })))
const signed = (m, n) => { const t = num(m, n); return (n > 0 && !showsZero(t) ? '+' : '') + t }
const line = { borderTop: '1px solid ' + C.gray100 }
const cell = { padding: '6px 12px 6px 0', fontSize: FS.body, textAlign: 'right', fontVariantNumeric: 'tabular-nums' }

function Figures({ rows }) {
  return (
    <table style={{ borderCollapse: 'collapse', width: '100%', maxWidth: 620, margin: '6px 0 4px' }}>
      <thead>
        <tr style={{ color: C.gray500, fontSize: FS.label }}>
          <th style={{ ...cell, textAlign: 'left', fontWeight: 500 }} />
          <th style={{ ...cell, fontWeight: 500 }}>Google Ads</th>
          <th style={{ ...cell, fontWeight: 500 }}>Nexus</th>
          <th style={{ ...cell, fontWeight: 500 }}>Difference</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.measure} style={line}>
            <td style={{ ...cell, textAlign: 'left', color: C.gray700 }}>{LABEL[r.measure]}</td>
            <td style={cell}>{num(r.measure, r.google)}</td>
            <td style={cell}>{num(r.measure, r.nexus)}</td>
            <td style={{ ...cell, color: r.matches ? C.gray500 : C.red600, fontWeight: r.matches ? 400 : 600 }}>
              {r.matches ? 'Matches' : signed(r.measure, r.difference)}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

function Account({ a, single }) {
  const counted = a.actions.filter((x) => x.primary && x.status === 'Enabled')
  return (
    <section style={{ ...line, padding: '16px 0' }}>
      {!single && (
        <p style={{ fontSize: FS.title, fontWeight: 600, color: C.gray900, margin: 0 }}>
          {a.name} <span style={{ fontSize: FS.body, fontWeight: 400, color: a.matches ? C.emerald700 : C.red600 }}>{a.matches ? 'matches Google' : 'differs from Google'}</span>
        </p>
      )}
      <Figures rows={a.totals} />
      {a.campaigns.length > 0 && (
        <div style={{ marginTop: 8 }}>
          <p style={{ fontSize: FS.body, fontWeight: 600, color: C.gray900, margin: '0 0 2px' }}>Campaigns that differ</p>
          {a.campaigns.map((c) => (
            <p key={c.id} style={{ ...line, fontSize: FS.body, color: C.gray700, margin: 0, padding: '6px 0' }}>
              {c.name} - {c.rows.map((r) => `${LABEL[r.measure].toLowerCase()} ${num(r.measure, r.google)} in Google, ${num(r.measure, r.nexus)} in Nexus`).join('; ')}
            </p>
          ))}
        </div>
      )}

      <p style={{ fontSize: FS.body, fontWeight: 600, color: C.gray900, margin: '16px 0 2px' }}>What counts as a conversion</p>
      <p style={{ fontSize: FS.body, color: a.websiteTracked ? C.gray500 : C.amber700, margin: '0 0 6px', maxWidth: 680 }}>
        {a.websiteTracked
          ? 'The website sends conversions to this account through a Google tag or Google Analytics.'
          : 'Nothing on the website sends conversions to this account - the Conversions figure counts only what is listed here. Adding the Google tag to the website is what lets a reservation or rental count.'}
      </p>
      {a.actions.length === 0 && <p style={{ ...line, fontSize: FS.body, color: C.gray500, margin: 0, padding: '6px 0' }}>No conversion actions are set up in this account.</p>}
      {a.actions.map((x) => (
        <div key={x.name + x.type} style={{ ...line, display: 'flex', gap: 12, alignItems: 'baseline', padding: '6px 0', fontSize: FS.body, flexWrap: 'wrap' }}>
          <span style={{ fontWeight: 500, color: C.gray900, flex: '1 1 220px' }}>{x.name}</span>
          <span style={{ color: C.gray500, flex: '1 1 200px' }}>{x.typeLabel}{x.status !== 'Enabled' ? ` - ${x.status}` : ''}</span>
          <span style={{ color: x.primary ? C.gray700 : C.gray500, flex: '0 0 auto' }}>
            {x.primary ? `${num('conversions', x.conversions)} counted` : `Not counted (secondary) - ${num('conversions', x.allConversions)} recorded`}
          </span>
        </div>
      ))}
      {counted.length === 0 && a.actions.length > 0 && (
        <p style={{ fontSize: FS.body, color: C.amber700, margin: '6px 0 0' }}>None of these is a primary action, so Google Ads reports no conversions for this account.</p>
      )}
    </section>
  )
}

export default function AdsCheckSheet({ range, canSync, onClose, onSynced }) {
  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const load = useCallback(() => {
    setData(null)
    setError('')
    api.checkAds(range.start, range.end)
      .then(setData)
      .catch((e) => setError(e?.message || 'Google Ads could not be checked.'))
  }, [range.start, range.end])
  useEffect(() => { load() }, [load])

  async function syncAndCheck() {
    setBusy(true)
    try {
      await api.syncAds()
      onSynced?.()
      load()
    } catch (e) {
      setError(e?.message || 'The sync did not finish.')
    } finally {
      setBusy(false)
    }
  }

  const differ = data ? data.accounts.filter((a) => !a.matches).length : 0
  const span = `${formatDate(range.start)} - ${formatDate(range.end)}`
  return (
    <Modal title="Check Against Google" onClose={onClose}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
        {error && <ErrorBanner message={error} onRetry={load} />}
        {!data && !error && <SkeletonBlocks count={4} height={44} />}
        {data && (
          <>
            <p style={{ fontSize: FS.section, fontWeight: 600, color: data.matches ? C.emerald700 : C.red600, margin: 0 }}>
              {data.matches
                ? `Nexus matches Google Ads for ${span}.`
                : `Nexus differs from Google Ads for ${span}${differ ? ` in ${differ} of ${data.accounts.length} account${data.accounts.length === 1 ? '' : 's'}` : ''}.`}
            </p>
            <p style={{ fontSize: FS.label, color: C.gray500, margin: '2px 0 8px', maxWidth: 720 }}>
              Read from Google {formatPacificDateTime(data.checkedAt)}; Nexus last synced {data.syncedAt ? formatPacificDateTime(data.syncedAt) : 'never'}.
              {' '}Google keeps crediting conversions to recent days, so today and the last few days can differ until the next sync - a difference on older days is the one to look into.
            </p>
            {!data.matches && canSync && (
              <p style={{ margin: '0 0 8px' }}>
                <button type="button" className="primary-btn" disabled={busy} onClick={syncAndCheck}>{busy ? 'Syncing...' : 'Sync Now and Check Again'}</button>
              </p>
            )}
            {data.notRead.length > 0 && (
              <p style={{ fontSize: FS.body, color: C.red600, margin: '0 0 8px', maxWidth: 720 }}>
                Nexus still counts figures from {data.notRead.map((x) => `${x.name} (${money(x.spend)})`).join(', ')} - an account the connection no longer reads, so Google Ads above does not include it.
              </p>
            )}
            {data.accounts.length === 0 && <p style={{ fontSize: FS.body, color: C.gray500 }}>No Google Ads account is read by the connection.</p>}
            {data.accounts.map((a) => <Account key={a.id} a={a} single={data.accounts.length === 1} />)}
          </>
        )}
      </div>
    </Modal>
  )
}
