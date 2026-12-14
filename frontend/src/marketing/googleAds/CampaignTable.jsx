import { useMemo, useState } from 'react'
import { ArrowUpDown, Search } from 'lucide-react'
import { formatNumber, formatPercent } from '../shared/utils'
import { FS } from '../../lib/typeScale'
import { statusColor, useMoney } from './format'
import { useSortable } from '../shared/useSortable'
import { C } from '../theme'

function ctr(c) {
  return c.impressions > 0 ? (c.clicks / c.impressions) * 100 : 0
}
function costPerConv(c) {
  return c.conversions > 0 ? c.spend / c.conversions : 0
}

function getValue(c, key) {
  switch (key) {
    case 'name':
      return c.name
    case 'spend':
      return c.spend
    case 'clicks':
      return c.clicks
    case 'conversions':
      return c.conversions
    case 'ctr':
      return ctr(c)
    case 'costPerConv':
      return costPerConv(c)
    case 'status':
      return c.status
  }
}

const baseColumns = [
  { key: 'name', label: 'Campaign' },
  { key: 'spend', label: 'Spend' },
  { key: 'clicks', label: 'Clicks' },
  { key: 'conversions', label: 'Conversions' },
  { key: 'ctr', label: 'CTR' },
  { key: 'costPerConv', label: 'Cost/Conv' },
]
const statusColumn = { key: 'status', label: 'Status' }


const td = { padding: '10px', color: C.gray700, whiteSpace: 'nowrap' }

// `onOpen(campaign)`: the name opens the campaign (live Google Ads, CampaignSheet).
export default function CampaignTable({ campaigns, onToggleStatus, onOpen, searchable, showStatus = true }) {
  const money = useMoney()
  const [query, setQuery] = useState('')
  const { sorted, sortKey, sortDir, toggleSort } = useSortable(campaigns, getValue, 'spend')
  const columns = useMemo(() => (showStatus ? [...baseColumns, statusColumn] : baseColumns), [showStatus])

  const filtered = searchable && query.trim()
    ? sorted.filter((c) => c.name.toLowerCase().includes(query.trim().toLowerCase()))
    : sorted

  return (
    <div>
      {searchable && (
        <div style={{ position: 'relative', marginBottom: 12 }}>
          <Search size={14} color={C.gray400} style={{ position: 'absolute', left: 12, top: '50%', transform: 'translateY(-50%)' }} />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search campaigns..."
            style={{ width: '100%', padding: '8px 12px 8px 36px', borderRadius: 8, border: '1px solid ' + C.gray200, fontSize: 13 }}
          />
        </div>
      )}
      <div className="mktg-hscroll" style={{ overflowX: 'auto' }}>
        <table style={{ width: '100%', fontSize: 13, borderCollapse: 'collapse' }}>
          <thead>
            <tr style={{ borderBottom: '1px solid ' + C.gray100, color: C.gray500, fontSize: FS.label }}>
              {columns.map((col, i) => (
                <th key={col.key} style={{ textAlign: 'left', fontWeight: 400, padding: '8px 10px', paddingLeft: i === 0 ? 0 : 10, whiteSpace: 'nowrap' }}>
                  <button
                    onClick={() => toggleSort(col.key)}
                    style={{ display: 'flex', alignItems: 'center', gap: 4, color: sortKey === col.key ? C.gray700 : 'inherit' }}
                  >
                    {col.label}
                    <ArrowUpDown
                      size={10}
                      style={{
                        transition: 'transform .15s',
                        opacity: sortKey === col.key ? 1 : 0.3,
                        transform: sortKey === col.key && sortDir === 'asc' ? 'rotate(180deg)' : 'none',
                      }}
                    />
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {filtered.map((c) => (
              <tr
                key={c.id}
                style={{ borderBottom: '1px solid ' + C.gray100 }}
                onMouseEnter={(e) => (e.currentTarget.style.background = 'rgba(249,250,251,0.6)')}
                onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
              >
                <td style={{ ...td, paddingLeft: 0, fontWeight: 500, color: C.gray900 }}>
                  {onOpen ? (
                    <button type="button" onClick={() => onOpen(c)} title="Open the campaign"
                            style={{ background: 'none', border: 'none', padding: 0, font: 'inherit', color: 'inherit', cursor: 'pointer', textAlign: 'left' }}>
                      {c.name}
                    </button>
                  ) : c.name}
                </td>
                <td style={td}>{money(c.spend)}</td>
                <td style={td}>{formatNumber(c.clicks)}</td>
                <td style={{ ...td, color: C.emerald600, fontWeight: 500 }}>{formatNumber(c.conversions)}</td>
                <td style={td}>{formatPercent(ctr(c))}</td>
                <td style={td}>{money(costPerConv(c))}</td>
                {showStatus && !onToggleStatus && (
                  // Real Google Ads campaigns: the status is Google's, changed in Google Ads.
                  <td style={{ padding: '10px', whiteSpace: 'nowrap' }}>
                    <span style={{ fontSize: FS.label, color: statusColor(c.status) }}>{c.status}</span>
                  </td>
                )}
                {showStatus && onToggleStatus && (
                  <td style={{ padding: '10px', whiteSpace: 'nowrap' }}>
                    <button
                      disabled={c.status === 'Completed'}
                      onClick={() => onToggleStatus(c.id)}
                      style={{
                        fontSize: FS.label,
                        color: statusColor(c.status),
                        background: 'none',
                        border: 'none',
                        padding: 0,
                        cursor: c.status === 'Completed' ? 'default' : 'pointer',
                      }}
                      title={c.status === 'Completed' ? 'Completed campaigns cannot be reactivated' : 'Click to toggle Active/Paused'}
                    >
                      {c.status}
                    </button>
                  </td>
                )}
              </tr>
            ))}
            {filtered.length === 0 && (
              <tr>
                <td colSpan={columns.length} style={{ textAlign: 'center', color: C.gray400, padding: '24px 0' }}>
                  No campaigns match your search.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  )
}
