import { useCallback, useEffect, useState } from 'react'
import { ExternalLink } from 'lucide-react'
import { api } from '../../api'
import { SkeletonBlocks, ErrorBanner } from '../../components/AsyncState'
import HoldButton, { HOLD_MAJOR_MS, HOLD_RECORD_MS } from '../../ui/HoldButton'
import { formatDateTime } from '../../lib/datetime'
import { FS } from '../../lib/typeScale'
import Modal from '../shared/Modal'
import { C } from '../theme'
import { formatMoney } from './format'
import {
  AdFields, MATCH_WORDS, MatchSelect, STATUS_WORDS, adBody, adProblem, btn, input, label, primaryBtn, quiet, row,
  sectionTitle, statusColorOf, useAdDraft,
} from './adsEditUi'

const GOOGLE_ADS_URL = 'https://ads.google.com/aw/campaigns'

// One Google Ads campaign, read live from Google (Neil, 12/10/2026:
// "everything possible what can be added, edited or posted from Nexus should
// be available in Nexus"). Managers and above change it here - status, the
// real daily budget, ad groups, keywords, negative keywords and ads - and
// every change answers the campaign as Google now has it
// (backend/google_ads_edit.py). Everyone else with Marketing reads it.
export default function CampaignSheet({ campaignKey, onClose, onChanged }) {
  const [customer, campaign] = String(campaignKey || '').split('|')
  const [detail, setDetail] = useState(null)
  const [loadError, setLoadError] = useState('')
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [dirty, setDirty] = useState(false)

  const load = useCallback(() => {
    setLoadError('')
    api.getAdsCampaign(customer, campaign).then(setDetail)
      .catch((e) => setLoadError(e?.message || 'The campaign could not be read from Google Ads.'))
  }, [customer, campaign])
  useEffect(() => { load() }, [load])

  // One change at a time; the answer is the campaign as Google has it now.
  // `rethrow`: a hold button shows the refusal under itself.
  const act = async (what, call, rethrow = false) => {
    setBusy(what)
    setError('')
    try {
      const out = await call()
      if (out && out.campaign) setDetail(out)
      onChanged?.()
      return true
    } catch (e) {
      if (e?.status === 503) load()
      if (rethrow) throw e
      setError(e?.message || 'Google Ads did not take that change.')
      return false
    } finally {
      setBusy('')
    }
  }

  const title = detail?.campaign?.name || 'Campaign'
  return (
    <Modal title={title} onClose={onClose} isDirty={dirty}>
      {loadError ? <ErrorBanner message={loadError} onRetry={load} />
        : !detail ? <SkeletonBlocks count={4} height={48} />
        : <Body detail={detail} busy={busy} error={error} act={act} customer={customer} campaign={campaign}
                onDirty={setDirty} onRemoved={() => { onChanged?.(); onClose() }} />}
    </Modal>
  )
}

function Body({ detail, busy, error, act, customer, campaign, onDirty, onRemoved }) {
  const c = detail.campaign
  const can = detail.canChange
  const money = (n) => formatMoney(n, detail.currency || 'USD', 2)
  const groups = detail.adGroups || []
  const onlyGroup = groups.length === 1

  return (
    <div style={{ fontSize: FS.body, color: C.gray700 }}>
      <p style={quiet}>
        {c.facility} - {c.platform} - {c.biddingWords || 'Bidding set in Google Ads'} -{' '}
        <span style={{ color: statusColorOf(c.status) }}>{c.statusWords}</span>
      </p>
      {!can && <p style={quiet}>Changing Google Ads is for Managers and above. This is how the campaign stands in Google Ads now.</p>}
      {error && <p role="alert" style={{ fontSize: FS.body, color: C.red700, margin: '8px 0' }}>{error}</p>}

      <CampaignPart c={c} can={can} busy={busy} act={act} customer={customer} campaign={campaign} money={money}
                    onDirty={onDirty} onRemoved={onRemoved} />

      {!c.searchParts ? (
        <p style={{ ...quiet, marginTop: 16 }}>
          A {c.platform} campaign's assets and audiences are changed in Google Ads itself.{' '}
          <a href={GOOGLE_ADS_URL} target="_blank" rel="noreferrer" style={{ color: C.emerald700 }}>Open Google Ads <ExternalLink size={12} /></a>
        </p>
      ) : (
        <>
          <AdGroups groups={groups} c={c} can={can} busy={busy} act={act} customer={customer} campaign={campaign} money={money} />
          <Keywords detail={detail} groups={groups} onlyGroup={onlyGroup} can={can} busy={busy} act={act}
                    customer={customer} campaign={campaign} money={money} />
          <Negatives detail={detail} can={can} busy={busy} act={act} customer={customer} campaign={campaign} />
          <Ads detail={detail} groups={groups} onlyGroup={onlyGroup} can={can} busy={busy} act={act}
               customer={customer} campaign={campaign} onDirty={onDirty} />
        </>
      )}

      <h3 style={sectionTitle}>Changes Made in Nexus</h3>
      {(detail.changes || []).length === 0 ? <p style={quiet}>Nothing has been changed from Nexus yet.</p>
        : detail.changes.map((h) => (
          <div key={h.id} style={row}>
            <span style={{ flex: 1, minWidth: 220, color: C.gray800 }}>{h.summary}</span>
            <span style={{ fontSize: FS.label, color: C.gray500 }}>{h.by} - {formatDateTime(h.at)}</span>
            {!h.ok && <span style={{ flexBasis: '100%', fontSize: FS.label, color: C.red700 }}>Not made: {h.error}</span>}
          </div>
        ))}
    </div>
  )
}

const toggleWord = (status) => (status === 'ENABLED' ? 'Pause' : 'Turn On')
const flip = (status) => (status === 'ENABLED' ? 'PAUSED' : 'ENABLED')

function CampaignPart({ c, can, busy, act, customer, campaign, money, onDirty, onRemoved }) {
  const [budget, setBudget] = useState(String(c.dailyBudget || ''))
  useEffect(() => { setBudget(String(c.dailyBudget || '')) }, [c.dailyBudget])
  const changed = budget.trim() !== '' && Number(budget) !== Number(c.dailyBudget)
  useEffect(() => { onDirty(changed) }, [changed, onDirty])
  return (
    <>
      <h3 style={{ ...sectionTitle, marginTop: 12 }}>Campaign</h3>
      <div style={row}>
        <span style={{ width: 120, color: C.gray500 }}>Status</span>
        <span style={{ flex: 1, color: statusColorOf(c.status) }}>{c.statusWords}</span>
        {can && (
          <button type="button" style={btn} disabled={!!busy}
                  onClick={() => act('status', () => api.changeAdsCampaign(customer, campaign, { status: flip(c.status) }))}>
            {busy === 'status' ? 'Saving...' : toggleWord(c.status)}
          </button>
        )}
      </div>
      <div style={row}>
        <label htmlFor="nx-ads-budget" style={{ width: 120, color: C.gray500 }}>Daily Budget</label>
        {can ? (
          <>
            <input id="nx-ads-budget" type="number" min="1" step="0.01" value={budget} onChange={(e) => setBudget(e.target.value)}
                   style={{ ...input, width: 140 }} />
            <button type="button" style={changed ? primaryBtn : btn} disabled={!changed || !!busy}
                    onClick={() => act('budget', () => api.changeAdsCampaign(customer, campaign, { dailyBudget: budget }))}>
              {busy === 'budget' ? 'Saving...' : 'Save Budget'}
            </button>
          </>
        ) : <span>{money(c.dailyBudget)} a day</span>}
        <span style={{ flexBasis: '100%', fontSize: FS.label, color: C.gray500 }}>
          Google's own budget. It may spend up to twice this on a busy day and keeps the month within about 30 days of it.
          {c.budgetShared && <span style={{ color: C.amber700 }}> This budget is shared with other campaigns - a change applies to all of them.</span>}
        </span>
      </div>
      {can && (
        <div style={{ ...row, borderBottom: 'none' }}>
          <span style={{ flex: 1, fontSize: FS.label, color: C.gray500 }}>Removing a campaign stops it for good - Google cannot turn it back on. Pause it to stop it for now.</span>
          <HoldButton label="Remove Campaign" doneLabel="Removed" size="sm" holdMs={HOLD_MAJOR_MS} disabled={!!busy}
                      fallbackMessage={`Remove "${c.name}" from Google Ads? It cannot be turned back on.`}
                      onConfirm={async () => {
                        await api.removeAdsCampaign(customer, campaign)
                        onRemoved()
                      }} />
        </div>
      )}
    </>
  )
}

function AdGroups({ groups, c, can, busy, act, customer, campaign, money }) {
  const [name, setName] = useState('')
  const [bid, setBid] = useState('')
  return (
    <>
      <h3 style={sectionTitle}>Ad Groups</h3>
      {groups.length === 0 && <p style={quiet}>No ad groups yet - a Search campaign needs one for keywords and ads.</p>}
      {groups.map((g) => (
        <div key={g.id} style={row}>
          <span style={{ flex: 1, color: C.gray900, fontWeight: 500 }}>{g.name}</span>
          {c.manualBids && <span style={{ color: C.gray500 }}>Default bid {money(g.bid)}</span>}
          <span style={{ color: statusColorOf(g.status) }}>{STATUS_WORDS[g.status] || g.status}</span>
          {can && (
            <button type="button" style={btn} disabled={!!busy}
                    onClick={() => act(`g${g.id}`, () => api.changeAdsAdGroup(customer, campaign, g.id, { status: flip(g.status) }))}>
              {toggleWord(g.status)}
            </button>
          )}
        </div>
      ))}
      {can && (
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 10, flexWrap: 'wrap' }}>
          <input aria-label="New ad group name" placeholder="Ad group name" value={name} onChange={(e) => setName(e.target.value)} style={{ ...input, flex: 1, minWidth: 180 }} />
          {c.manualBids && <input aria-label="Default bid" type="number" min="0.01" step="0.01" placeholder="Default bid" value={bid} onChange={(e) => setBid(e.target.value)} style={{ ...input, width: 130 }} />}
          <button type="button" style={btn} disabled={!name.trim() || !!busy}
                  onClick={async () => {
                    if (await act('addGroup', () => api.addAdsAdGroup(customer, campaign, { name, bid: bid || null }))) { setName(''); setBid('') }
                  }}>
            {busy === 'addGroup' ? 'Adding...' : 'Add Ad Group'}
          </button>
        </div>
      )}
    </>
  )
}

function Keywords({ detail, groups, onlyGroup, can, busy, act, customer, campaign, money }) {
  const c = detail.campaign
  const [text, setText] = useState('')
  const [match, setMatch] = useState('PHRASE')
  const [group, setGroup] = useState(groups[0]?.id || '')
  const [bids, setBids] = useState({})
  useEffect(() => { if (!groups.some((g) => g.id === group)) setGroup(groups[0]?.id || '') }, [groups, group])
  const words = detail.keywords || []
  return (
    <>
      <h3 style={sectionTitle}>Keywords</h3>
      {words.length === 0 && <p style={quiet}>No keywords yet.</p>}
      {words.map((k) => {
        const id = `${k.adGroupId}~${k.id}`
        const typed = bids[id]
        return (
          <div key={id} style={row}>
            <span style={{ flex: 1, minWidth: 160, color: C.gray900 }}>{k.text}</span>
            <span style={{ color: C.gray500 }}>{MATCH_WORDS[k.match] || k.match}{onlyGroup ? '' : ` - ${k.adGroup}`}</span>
            {c.manualBids && !can && <span style={{ color: C.gray500 }}>{k.bid ? money(k.bid) : 'Ad group bid'}</span>}
            {c.manualBids && can && (
              <>
                <input aria-label={`Bid for ${k.text}`} type="number" min="0.01" step="0.01" placeholder={k.bid ? String(k.bid) : 'Ad group bid'}
                       value={typed ?? ''} onChange={(e) => setBids((b) => ({ ...b, [id]: e.target.value }))} style={{ ...input, width: 110 }} />
                {typed && (
                  <button type="button" style={primaryBtn} disabled={!!busy}
                          onClick={async () => {
                            if (await act(`k${id}`, () => api.changeAdsKeyword(customer, campaign, k.adGroupId, k.id, { bid: typed, text: k.text }))) {
                              setBids((b) => ({ ...b, [id]: undefined }))
                            }
                          }}>Save Bid</button>
                )}
              </>
            )}
            <span style={{ color: statusColorOf(k.status), minWidth: 50 }}>{STATUS_WORDS[k.status] || k.status}</span>
            {can && (
              <>
                <button type="button" style={btn} disabled={!!busy}
                        onClick={() => act(`k${id}`, () => api.changeAdsKeyword(customer, campaign, k.adGroupId, k.id, { status: flip(k.status), text: k.text }))}>
                  {toggleWord(k.status)}
                </button>
                <HoldButton label="Remove" doneLabel="Removed" size="sm" holdMs={HOLD_RECORD_MS} disabled={!!busy}
                            fallbackMessage={`Remove the keyword "${k.text}"?`}
                            onConfirm={() => act(`k${id}`, () => api.removeAdsKeyword(customer, campaign, k.adGroupId, k.id, k.text), true)} />
              </>
            )}
          </div>
        )
      })}
      {can && groups.length > 0 && (
        <div style={{ marginTop: 12 }}>
          <label style={label} htmlFor="nx-ads-new-keywords">Add Keywords - one per line</label>
          <textarea id="nx-ads-new-keywords" rows={3} value={text} onChange={(e) => setText(e.target.value)} style={{ ...input, resize: 'vertical' }}
                    placeholder={'self storage near me\nclimate controlled storage'} />
          <div style={{ display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
            <MatchSelect value={match} onChange={setMatch} />
            {!onlyGroup && (
              <select aria-label="Ad group" className="form-select" value={group} onChange={(e) => setGroup(e.target.value)} style={{ ...input, width: 'auto' }}>
                {groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
              </select>
            )}
            <button type="button" style={text.trim() ? primaryBtn : btn} disabled={!text.trim() || !group || !!busy}
                    onClick={async () => {
                      if (await act('addKw', () => api.addAdsKeywords(customer, campaign, { adGroupId: group, keywords: text, matchType: match }))) setText('')
                    }}>
              {busy === 'addKw' ? 'Adding...' : 'Add Keywords'}
            </button>
          </div>
        </div>
      )}
    </>
  )
}

function Negatives({ detail, can, busy, act, customer, campaign }) {
  const [text, setText] = useState('')
  const [match, setMatch] = useState('BROAD')
  const list = detail.negatives || []
  return (
    <>
      <h3 style={sectionTitle}>Negative Keywords</h3>
      <p style={quiet}>Searches with these words never show the ads ("jobs", "free").</p>
      {list.map((n) => (
        <div key={n.id} style={row}>
          <span style={{ flex: 1, color: C.gray900 }}>{n.text}</span>
          <span style={{ color: C.gray500 }}>{MATCH_WORDS[n.match] || n.match}</span>
          {can && (
            <HoldButton label="Remove" doneLabel="Removed" size="sm" holdMs={HOLD_RECORD_MS} disabled={!!busy}
                        fallbackMessage={`Remove the negative keyword "${n.text}"?`}
                        onConfirm={() => act(`n${n.id}`, () => api.removeAdsNegative(customer, campaign, n.id, n.text), true)} />
          )}
        </div>
      ))}
      {can && (
        <div style={{ display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap' }}>
          <input aria-label="Negative keywords" placeholder="jobs, free, cheap" value={text} onChange={(e) => setText(e.target.value)} style={{ ...input, flex: 1, minWidth: 180 }} />
          <MatchSelect value={match} onChange={setMatch} />
          <button type="button" style={btn} disabled={!text.trim() || !!busy}
                  onClick={async () => {
                    if (await act('addNeg', () => api.addAdsNegatives(customer, campaign, { keywords: text, matchType: match }))) setText('')
                  }}>
            {busy === 'addNeg' ? 'Adding...' : 'Add Negative Keywords'}
          </button>
        </div>
      )}
    </>
  )
}

function AdEditor({ ad, groups, onlyGroup, limits, busy, onSave, onCancel, onDirty }) {
  const [draft, setDraft] = useAdDraft(ad)
  const [group, setGroup] = useState(ad?.adGroupId || groups[0]?.id || '')
  const problem = adProblem(draft, limits)
  useEffect(() => { onDirty(true); return () => onDirty(false) }, [onDirty])
  return (
    <div style={{ padding: '12px 0', borderBottom: '1px solid ' + C.gray100 }}>
      {!ad && !onlyGroup && (
        <>
          <label style={label} htmlFor="nx-ads-ad-group">Ad Group</label>
          <select id="nx-ads-ad-group" className="form-select" value={group} onChange={(e) => setGroup(e.target.value)} style={{ ...input, marginBottom: 12 }}>
            {groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
          </select>
        </>
      )}
      <AdFields draft={draft} setDraft={setDraft} limits={limits} idPrefix={ad ? `nx-ad-${ad.id}` : 'nx-ad-new'} />
      {problem && <p style={{ fontSize: FS.label, color: C.amber700, margin: '0 0 8px' }}>{problem}</p>}
      {ad && <p style={{ ...quiet, fontSize: FS.label }}>Google reviews an edited ad again before it shows.</p>}
      <div style={{ display: 'flex', gap: 8 }}>
        <button type="button" style={problem ? btn : primaryBtn} disabled={!!problem || !!busy}
                onClick={() => onSave({ ...adBody(draft), adGroupId: group })}>
          {busy ? 'Saving...' : ad ? 'Save Ad' : 'Add Ad'}
        </button>
        <button type="button" style={btn} onClick={onCancel}>Cancel</button>
      </div>
    </div>
  )
}

function Ads({ detail, groups, onlyGroup, can, busy, act, customer, campaign, onDirty }) {
  const [editing, setEditing] = useState('')   // an ad's id, or 'new'
  const limits = detail.limits
  const list = detail.ads || []
  return (
    <>
      <h3 style={sectionTitle}>Ads</h3>
      {list.length === 0 && <p style={quiet}>No ads yet.</p>}
      {list.map((a) => (editing === a.id ? (
        <AdEditor key={a.id} ad={a} groups={groups} onlyGroup={onlyGroup} limits={limits} busy={busy === `a${a.id}`} onDirty={onDirty}
                  onCancel={() => setEditing('')}
                  onSave={async (body) => {
                    if (await act(`a${a.id}`, () => api.changeAdsAd(customer, campaign, a.adGroupId, a.id, body))) setEditing('')
                  }} />
      ) : (
        <div key={`${a.adGroupId}~${a.id}`} style={{ padding: '12px 0', borderBottom: '1px solid ' + C.gray100 }}>
          <div style={{ fontSize: FS.read, fontWeight: 500, color: C.gray900 }}>
            {a.headlines.length ? a.headlines.slice(0, 3).join(' | ') : `${a.type.replace(/_/g, ' ').toLowerCase()} ad`}
          </div>
          {a.descriptions.length > 0 && <div style={{ color: C.gray600, marginTop: 2 }}>{a.descriptions[0]}</div>}
          <div style={{ fontSize: FS.label, color: C.gray500, marginTop: 4 }}>
            {a.finalUrl}{onlyGroup ? '' : ` - ${a.adGroup}`} - <span style={{ color: statusColorOf(a.status) }}>{STATUS_WORDS[a.status] || a.status}</span>
            {' - '}<span style={{ color: a.approval === 'Disapproved' ? C.red700 : C.gray500 }}>{a.approval}</span>
            {a.headlines.length > 3 && ` - ${a.headlines.length} headlines, ${a.descriptions.length} descriptions`}
          </div>
          {can && (
            <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
              {a.editable && <button type="button" style={btn} disabled={!!busy || !!editing} onClick={() => setEditing(a.id)}>Edit</button>}
              <button type="button" style={btn} disabled={!!busy}
                      onClick={() => act(`a${a.id}`, () => api.changeAdsAd(customer, campaign, a.adGroupId, a.id, { status: flip(a.status) }))}>
                {toggleWord(a.status)}
              </button>
              <HoldButton label="Remove" doneLabel="Removed" size="sm" holdMs={HOLD_RECORD_MS} disabled={!!busy}
                          fallbackMessage="Remove this ad from Google Ads? It cannot be turned back on."
                          onConfirm={() => act(`a${a.id}`, () => api.removeAdsAd(customer, campaign, a.adGroupId, a.id), true)} />
            </div>
          )}
        </div>
      )))}
      {can && groups.length > 0 && (editing === 'new' ? (
        <AdEditor groups={groups} onlyGroup={onlyGroup} limits={limits} busy={busy === 'addAd'} onDirty={onDirty}
                  onCancel={() => setEditing('')}
                  onSave={async (body) => {
                    if (await act('addAd', () => api.addAdsAd(customer, campaign, body))) setEditing('')
                  }} />
      ) : (
        <button type="button" style={{ ...btn, marginTop: 10 }} disabled={!!editing} onClick={() => setEditing('new')}>Add Ad</button>
      ))}
    </>
  )
}
