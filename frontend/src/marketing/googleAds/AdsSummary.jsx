import { Fragment } from 'react'
import { formatNumber, formatPercent, formatRangeLabel, comparison } from '../shared/utils'
import { FS } from '../../lib/typeScale'
import { useMoney } from './format'
import { C } from '../theme'

// The range's figures as two sentences (Neil, 11/17/2026: no stat tiles).
// Every figure is a text button that opens its Metric sheet.
//   $12,450.75 spent - 7,892 clicks - 456 conversions at $27.30 each
//   245,146 impressions - 3.22% click rate - $1.58 a click. Against 05/01/2025 - 05/31/2025: spend up 14.6%, ...
const METRICS = {
  spend: { label: 'Total Spend', word: 'spend', kind: 'money' },
  impressions: { label: 'Impressions', word: 'impressions', kind: 'count' },
  clicks: { label: 'Clicks', word: 'clicks', kind: 'count' },
  conversions: { label: 'Conversions', word: 'conversions', kind: 'count' },
  costPerConv: { label: 'Cost Per Conversion', word: 'cost per conversion', kind: 'money', lowerIsBetter: true },
  ctr: { label: 'Click Rate', word: 'click rate', kind: 'percent' },
  avgCpc: { label: 'Cost Per Click', word: 'cost a click', kind: 'money', lowerIsBetter: true },
}
// The order the changes are told in: money and results first.
const CHANGE_ORDER = ['spend', 'conversions', 'costPerConv', 'clicks', 'avgCpc', 'ctr', 'impressions']

const figureBtn = {
  font: 'inherit', color: 'inherit', background: 'none', border: 'none', padding: 0, cursor: 'pointer',
  textDecoration: 'underline', textDecorationColor: C.gray300, textUnderlineOffset: 3,
}

const plural = (n, one, many) => (Math.round(n) === 1 ? one : many)

export default function AdsSummary({ current, previous, previousRange, onSelectMetric }) {
  const money = useMoney()
  const format = (k) => {
    const kind = METRICS[k].kind
    return kind === 'money' ? money : kind === 'percent' ? (n) => formatPercent(n) : formatNumber
  }
  const fig = (k) => {
    const value = format(k)(current[k])
    return (
      <button type="button" style={figureBtn} title={`Open ${METRICS[k].label}`} aria-label={`${METRICS[k].label}: ${value}`}
              onClick={() => onSelectMetric(k, METRICS[k].label, format(k))}>
        {value}
      </button>
    )
  }

  // A period of zeros before (a new account, before the first sync) has
  // nothing to compare with; a metric that was 0 before is left out too -
  // "up 7,892" from nothing says nothing.
  const nothingBefore = !previous.impressions && !previous.spend
  const changes = nothingBefore ? [] : CHANGE_ORDER.map((k) => {
    const m = METRICS[k]
    if (!previous[k]) return null
    const c = comparison(current[k], previous[k], { kind: m.kind === 'count' ? 'count' : 'rate', lowerIsBetter: m.lowerIsBetter })
    return c.dir ? { k, text: `${m.word} ${c.dir > 0 ? 'up' : 'down'} ${c.text}`, good: c.good } : null
  }).filter(Boolean)

  return (
    <div style={{ marginBottom: 24 }}>
      <p style={{ fontSize: FS.section, fontWeight: 600, color: C.gray900, margin: '0 0 4px' }}>
        {fig('spend')} spent - {fig('clicks')} {plural(current.clicks, 'click', 'clicks')} - {fig('conversions')}{' '}
        {plural(current.conversions, 'conversion', 'conversions')}
        {current.conversions > 0 && <> at {fig('costPerConv')} each</>}
      </p>
      <p style={{ fontSize: FS.body, color: C.gray500, margin: 0 }}>
        {fig('impressions')} {plural(current.impressions, 'impression', 'impressions')} - {fig('ctr')} click rate
        {current.clicks > 0 && <> - {fig('avgCpc')} a click</>}.
        {' '}Against {formatRangeLabel(previousRange)}:{' '}
        {changes.length === 0 && (nothingBefore ? 'nothing to compare with' : 'no change')}
        {changes.map((ch, i) => (
          <Fragment key={ch.k}>
            {i > 0 && ', '}
            <span style={{ color: ch.good ? C.emerald700 : C.red600 }}>{ch.text}</span>
          </Fragment>
        ))}
      </p>
    </div>
  )
}
