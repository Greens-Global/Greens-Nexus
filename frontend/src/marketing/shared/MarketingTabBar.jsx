import { useContext, useState } from 'react'
import { Award, KanbanSquare, Megaphone, Star, Lightbulb, Building2, MapPin, Share2, Camera } from 'lucide-react'
import { C, FONT } from '../theme'
import ModuleTabs, { ModuleActions } from '../../components/ModuleTabs'
import NewButton from '../../components/NewButton'
import SyncButton from './SyncButton'
import NewPostSheet from '../gbp/NewPostSheet'
import NewCampaignSheet from '../googleAds/NewCampaignSheet'
import CampaignSheet from '../googleAds/CampaignSheet'
import { announceAdsChange } from '../googleAds/useAds'
import { useRole } from '../../contexts/RoleContext'
import { useMarketingScope } from './locationScope'
import { useIsMobile } from '../../lib/useIsMobile'
import { PHONE_QUERY } from '../../lib/keys'
import { useGbpPermissions } from '../gbp/useGbp'
import { MarketingLive } from './liveContext'
import { SHOW_SAMPLES } from './samples'

const TABS = [
  { key: 'google-ads', label: 'Ad Performance', icon: Megaphone },
  { key: 'reputation', label: 'Reputation Management', icon: Star },
  { key: 'insights', label: 'Insights', icon: Lightbulb },
  { key: 'listings', label: 'Business Profile', icon: Building2 },
  { key: 'leads', label: 'Leads', icon: KanbanSquare },
  { key: 'review-bonus', label: 'Review Bonus', icon: Award },
]

// "+ New" starts something (Neil, 12/02/2026): create actions only, each
// opened by the page that owns it. A campaign, a Facebook or an Instagram
// post exist only on the sample pages, so they show only where samples may.
// A Google Post is for those who may post (the Marketing editor grant,
// `canPost`) and only where Business Profile is connected or samples show.
// A Google Ads campaign (Neil, 12/10/2026) is for Managers and above
// (`canChangeAds`) once Google Ads is connected; it opens over the screen.
export function newItems({ gbp = false, ads = false } = {}, showSamples = SHOW_SAMPLES, canPost = true, canChangeAds = false) {
  return [
    canPost && (gbp || showSamples) && { key: 'google-posts', label: 'Google Post', hint: 'Publish to a Business Profile listing', Icon: MapPin, tab: 'listings' },
    ads && canChangeAds && { key: 'ads-campaign', label: 'Campaign', hint: 'A Google Ads Search campaign for a property', Icon: Megaphone, tab: 'google-ads' },
    showSamples && !ads && { key: 'create-campaign', label: 'Campaign', hint: 'On the sample Ad Performance page', Icon: Megaphone, tab: 'google-ads' },
    showSamples && !gbp && { key: 'facebook-posts', label: 'Facebook Post', hint: 'On the sample Business Profile page', Icon: Share2, tab: 'listings' },
    showSamples && !gbp && { key: 'instagram-posts', label: 'Instagram Post', hint: 'On the sample Business Profile page', Icon: Camera, tab: 'listings' },
  ].filter(Boolean)
}

// The module's tabs ride the top header and "+ New" sits in the module's
// actions row (<ModuleActions>). No Marketing bell and no Analyst (Neil,
// 12/02/2026): budget alerts are main-bell rows, Findings live on Insights.
export default function MarketingTabBar({ active, onNavigate }) {
  const [hovered, setHovered] = useState(null)
  // Review Bonus is for those who may decide a mention (the server's rule).
  const { canReply } = useGbpPermissions()
  const live = useContext(MarketingLive)
  const tabs = TABS.filter((t) => canReply || t.key !== 'review-bonus')
  const { myLevel } = useRole() || {}
  const items = newItems(live, SHOW_SAMPLES, canReply, (myLevel || 0) >= 3)
  // A Google Post opens over the screen you are on (12/09/2026: "+ New"
  // used to leave for Business Profile). The sample pages keep their own.
  const [posting, setPosting] = useState(false)
  // "+ New" > Campaign, then the campaign it made when asked to open it.
  const [campaigning, setCampaigning] = useState(false)
  const [madeKey, setMadeKey] = useState('')
  const scope = useMarketingScope()
  const pick = (key) => {
    if (key === 'google-posts' && live?.gbp) { setPosting(true); return }
    if (key === 'ads-campaign') { setCampaigning(true); return }
    const it = items.find((i) => i.key === key)
    if (it) onNavigate(it.tab, it.key)
  }
  // The pages ride the top header on a computer (Neil, 11/06/2026); the strip
  // below is drawn only where the header has no tabs (900px and under).
  const narrow = useIsMobile(PHONE_QUERY)
  const publish = <ModuleTabs tabs={tabs.map(({ key, label, icon }) => ({ key, label, Icon: icon }))} active={active} onChange={onNavigate} mobileInline={false} />
  // The sync icon stands just before "+ New" (Sagar, 12/09/2026) - and alone
  // when there is nothing to start.
  const newButton = (
    <ModuleActions>
      {/* order 1: after the page's filter row, which shares this row (FilterRow). */}
      <span style={{ order: 1, display: 'inline-flex', alignItems: 'stretch', gap: 8 }}>
        <SyncButton />
        {items.length > 0 && (
          <NewButton items={items} menuLabel="New in Marketing" testId="marketing-new"
            onPick={pick} />
        )}
      </span>
      {posting && <NewPostSheet property={scope?.property} onClose={() => setPosting(false)} />}
      {campaigning && (
        <NewCampaignSheet property={scope?.property} onCreated={announceAdsChange}
                          onClose={(key) => { setCampaigning(false); if (key) setMadeKey(key) }} />
      )}
      {madeKey && <CampaignSheet campaignKey={madeKey} onClose={() => setMadeKey('')} onChanged={announceAdsChange} />}
    </ModuleActions>
  )
  if (!narrow) return <>{publish}{newButton}</>
  // The baseline is an inset shadow, not a border the tabs overlap with a -1px
  // margin: the strip scrolls, and that overlap would scroll it vertically.
  return (
    <>
      {newButton}
      <div className="scroll-tabs" style={{ display: 'flex', alignItems: 'center', gap: 24, boxShadow: 'inset 0 -1px 0 ' + C.gray200 }}>
        {publish}
        {tabs.map((t) => {
          const Icon = t.icon
          const isActive = active === t.key
          // gray500, not gray400: inactive labels measured 2.3:1 on white (QA, Sep 23).
          const color = isActive ? C.gray900 : hovered === t.key ? C.gray700 : C.gray500
          return (
            <button
              key={t.key}
              onClick={() => onNavigate(t.key)}
              onMouseEnter={() => setHovered(t.key)}
              onMouseLeave={() => setHovered(null)}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                paddingBottom: 12,
                paddingTop: 4,
                fontSize: 14,
                fontWeight: 500,
                fontFamily: FONT,
                background: 'none',
                border: 'none',
                borderBottom: '2px solid ' + (isActive ? C.gray900 : 'transparent'),
                transition: 'color .15s, border-color .15s',
                whiteSpace: 'nowrap',
                color,
                cursor: 'pointer',
              }}
            >
              <Icon size={15} />
              {t.label}
            </button>
          )
        })}
      </div>
    </>
  )
}
