// The words a search or a word-cloud pick matched, marked in the text
// (12/09/2026: "Word cloud / search keywords should get highlighted on the
// reviews"). Case-blind, every occurrence, the rest of the text untouched.
// The mark's color is a fixed dark shade, not 'inherit' (Sep 19 dark-mode
// audit): the yellow stays bright in both themes, and inherited near-white
// text was illegible on it.
const MARK = { background: '#fde047', color: '#1f2937', borderRadius: 2, padding: '0 1px' }

export function highlightMatches(text, term) {
  const t = (term || '').trim()
  if (!t || !text) return text
  const escaped = t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return String(text).split(new RegExp(`(${escaped})`, 'ig')).map((part, i) => (
    i % 2 === 1 ? <mark key={i} style={MARK}>{part}</mark> : part
  ))
}
