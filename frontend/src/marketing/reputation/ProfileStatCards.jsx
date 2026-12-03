import { comparison, formatNumber } from '../shared/utils'
import { FS } from '../../lib/typeScale'
import { C } from '../theme'
import { ChangeWords } from './StatCards'

const plural = (n, word) => `${formatNumber(n)} ${word}${n === 1 ? '' : 's'}`

// Business Profile performance as one sentence and one muted line (Neil,
// 11/17/2026: numbers as words, never stat tiles).
export default function ProfileStatCards({ current, previous, platform = 'google' }) {
  const primaryLabel = platform === 'google' ? 'Maps' : 'Direct'
  const changes = [
    ['views', 'totalViews'], ['website clicks', 'websiteClicks'], ['calls', 'callClicks'], ['direction requests', 'directionRequests'],
  ].map(([name, key]) => <ChangeWords key={key} name={name} change={comparison(current[key], previous[key])} />)
  return (
    <div style={{ marginBottom: 16 }}>
      <p style={{ fontSize: FS.section, fontWeight: 600, color: C.gray900, margin: 0, lineHeight: 1.4 }}>
        {plural(current.totalViews, 'profile view')} - {plural(current.websiteClicks, 'website click')} - {plural(current.callClicks, 'call')} - {plural(current.directionRequests, 'direction request')}
      </p>
      <p style={{ fontSize: FS.body, color: C.gray500, margin: '4px 0 0' }}>
        {formatNumber(current.mapsViews)} on {primaryLabel}, {formatNumber(current.searchViews)} on Search. Against the period before: {changes.flatMap((c, i) => (i ? [', ', c] : [c]))}.
      </p>
    </div>
  )
}
