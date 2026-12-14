import { useState } from 'react'
import { FS } from '../../lib/typeScale'
import { C } from '../theme'

// The small pieces the Google Ads change screens share (CampaignSheet,
// NewCampaignSheet). The 11/17 look: weight and hairlines, states as words.

export const btn = {
  display: 'inline-flex', alignItems: 'center', gap: 5, padding: '6px 10px', borderRadius: 6,
  border: '1px solid ' + C.gray200, fontSize: FS.label, fontWeight: 500, color: C.gray600, background: C.white, cursor: 'pointer',
}
export const primaryBtn = { ...btn, border: 'none', background: C.emerald600, color: C.white }
export const input = {
  width: '100%', padding: '8px 10px', borderRadius: 6, border: '1px solid ' + C.gray200, fontSize: FS.body,
  color: C.gray800, background: C.white, fontFamily: 'inherit', boxSizing: 'border-box',
}
export const label = { fontSize: FS.label, fontWeight: 500, color: C.gray600, display: 'block', margin: '0 0 4px' }
export const sectionTitle = { fontSize: FS.title, fontWeight: 600, color: C.gray900, margin: '24px 0 8px' }
export const quiet = { fontSize: FS.body, color: C.gray500, margin: '0 0 8px' }
export const row = { display: 'flex', alignItems: 'center', gap: 10, padding: '10px 0', borderBottom: '1px solid ' + C.gray100, flexWrap: 'wrap' }

export const MATCH_WORDS = { EXACT: 'Exact', PHRASE: 'Phrase', BROAD: 'Broad' }
export const STATUS_WORDS = { ENABLED: 'Active', PAUSED: 'Paused', REMOVED: 'Removed' }
export const statusColorOf = (s) => (s === 'ENABLED' ? C.emerald700 : C.gray500)

export function MatchSelect({ value, onChange, id }) {
  return (
    <select id={id} className="form-select" value={value} onChange={(e) => onChange(e.target.value)} style={{ ...input, width: 'auto' }}>
      <option value="PHRASE">Phrase Match</option>
      <option value="EXACT">Exact Match</option>
      <option value="BROAD">Broad Match</option>
    </select>
  )
}

// One line per headline / description, with Google's limit counted down.
function Lines({ title, values, onChange, min, max, limit }) {
  const set = (i, v) => onChange(values.map((x, j) => (j === i ? v : x)))
  return (
    <div style={{ marginBottom: 12 }}>
      <span style={label}>{title} ({min} to {max})</span>
      {values.map((v, i) => (
        <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
          <input aria-label={`${title.replace(/s$/, '')} ${i + 1}`} value={v} onChange={(e) => set(i, e.target.value)} style={input} />
          <span style={{ fontSize: FS.meta, minWidth: 28, textAlign: 'right', color: v.trim().length > limit ? C.red600 : C.gray400 }}>
            {limit - v.trim().length}
          </span>
          {values.length > min && (
            <button type="button" style={{ ...btn, padding: '4px 8px' }} onClick={() => onChange(values.filter((_, j) => j !== i))}
                    aria-label={`Take ${title.toLowerCase().replace(/s$/, '')} ${i + 1} off`}>Take Off</button>
          )}
        </div>
      ))}
      {values.length < max && (
        <button type="button" style={btn} onClick={() => onChange([...values, ''])}>Add {title.replace(/s$/, '')}</button>
      )}
    </div>
  )
}

const pad = (list, n) => [...list, ...Array(Math.max(0, n - list.length)).fill('')]

// A responsive search ad's words. `limits` from the server.
export function useAdDraft(ad) {
  const [draft, setDraft] = useState(() => ({
    finalUrl: ad?.finalUrl || '', path1: ad?.path1 || '', path2: ad?.path2 || '',
    headlines: pad(ad?.headlines || [], 3), descriptions: pad(ad?.descriptions || [], 2),
  }))
  return [draft, setDraft]
}

export function adProblem(draft, limits) {
  const heads = draft.headlines.map((h) => h.trim()).filter(Boolean)
  const descs = draft.descriptions.map((d) => d.trim()).filter(Boolean)
  if (heads.length < 3) return 'An ad needs at least 3 headlines.'
  if (descs.length < 2) return 'An ad needs at least 2 descriptions.'
  if (heads.some((h) => h.length > limits.headline)) return `A headline is at most ${limits.headline} characters.`
  if (descs.some((d) => d.length > limits.description)) return `A description is at most ${limits.description} characters.`
  if (!/^https?:\/\/\S+\.\S+/.test(draft.finalUrl.trim())) return 'The landing page is a full web address (https://...).'
  if ([draft.path1, draft.path2].some((p) => p.trim().length > limits.path || /\s|\//.test(p.trim()))) {
    return `A display path part is one word of up to ${limits.path} characters.`
  }
  return ''
}

export function adBody(draft) {
  return {
    finalUrl: draft.finalUrl.trim(), path1: draft.path1.trim(), path2: draft.path2.trim(),
    headlines: draft.headlines.map((h) => h.trim()).filter(Boolean),
    descriptions: draft.descriptions.map((d) => d.trim()).filter(Boolean),
  }
}

export function AdFields({ draft, setDraft, limits, idPrefix = 'nx-ad' }) {
  const host = (() => { try { return new URL(draft.finalUrl.trim()).host } catch { return 'yoursite.com' } })()
  const shown = [host, draft.path1.trim(), draft.path2.trim()].filter(Boolean).join('/')
  return (
    <div>
      <Lines title="Headlines" values={draft.headlines} min={3} max={15} limit={limits.headline}
             onChange={(headlines) => setDraft((d) => ({ ...d, headlines }))} />
      <Lines title="Descriptions" values={draft.descriptions} min={2} max={4} limit={limits.description}
             onChange={(descriptions) => setDraft((d) => ({ ...d, descriptions }))} />
      <label style={label} htmlFor={`${idPrefix}-url`}>Landing Page</label>
      <input id={`${idPrefix}-url`} value={draft.finalUrl} placeholder="https://greensstorage.com/..."
             onChange={(e) => setDraft((d) => ({ ...d, finalUrl: e.target.value }))} style={{ ...input, marginBottom: 12 }} />
      <span style={label}>Display Path (optional)</span>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 6 }}>
        <span style={{ fontSize: FS.body, color: C.gray500 }}>{host}/</span>
        <input aria-label="Display path, first part" value={draft.path1} onChange={(e) => setDraft((d) => ({ ...d, path1: e.target.value }))} style={{ ...input, width: 140 }} />
        <span style={{ fontSize: FS.body, color: C.gray500 }}>/</span>
        <input aria-label="Display path, second part" value={draft.path2} onChange={(e) => setDraft((d) => ({ ...d, path2: e.target.value }))} style={{ ...input, width: 140 }} />
      </div>
      <p style={{ ...quiet, fontSize: FS.label }}>Shows as {shown}. Google mixes the headlines and descriptions to find what works.</p>
    </div>
  )
}
