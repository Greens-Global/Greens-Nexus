import { useState } from 'react';
import { useIsMobile as useMedia } from '../../../lib/useIsMobile';
import { TARGET_CLOSE_DAY } from '../../../accounting/dashboard/model/close';
import { fmtMDY, monthLabel, monthLong, mShort, shiftKey, whenTxt } from '../../../accounting/dashboard/model/months';
import { pctTxt } from '../../../accounting/dashboard/model/money';
import { BAD, Chip, EmptyBox, Footnote, GroupRow, LoadingBox, Panel, RTh, SectionTabs, Tile, WARN, input, mono, num, toneColor, useDashCols } from './Bits';
import { ColoredBars, Lines } from './Charts';
import { useDash } from './DashContext';
import { Toolbar } from './Filters';
import { useCloseState, useFlux, useNotes } from './hooks';
import { WidgetPanel, useDashNav } from './registry';
import { peekReconFocus } from './reconFocus';
import { useKeptState } from './keptState';
import { TaskViewSwitch, useCloseViews } from './closeViews';
import { fluxSpan } from './CloseWidgets';
import { DrillFigure, useLineDrill } from './LineDrill';
import { WarnMark } from '../warnMark';
import { dialog } from '../../../ui/dialog';
import { EdgeTable } from '../columnEdges';

// Close tab: pace against the target day, the shared checklist, account
// reconciliations, balance-sheet flux with explanations, intercompany, bank
// lines to code, activity, and days-to-close history. One section at a time.

const SECTIONS = ['checklist', 'recon', 'flux', 'controls'];
const quiet = { border: 'none', background: 'none', padding: 0, font: 'inherit', fontSize: 12, color: 'var(--wk-brand-ink, #2b45e1)', cursor: 'pointer', whiteSpace: 'nowrap' };
// "09/01": the house MM/DD (11/11/2026 Accounting pass, picture 5).
const md = (iso) => fmtMDY(iso).slice(0, 5);

export default function CloseTab({ canEdit, meName = '' }) {
  const { period, scope, act, m, loading } = useDash();
  const nav = useDashNav();
  const { state, history, isLoading, failed } = useCloseState();
  const { view, setView, pickedRole, setRole, owners, showRow } = useCloseViews(state?.rows ?? [], meName);
  const { rows: flux, hasPrior } = useFlux();
  const { flux: fluxNotes } = useNotes();
  const [drill, lines] = useLineDrill();
  const fluxCols = useDashCols('flux-tab');
  const [busy, setBusy] = useState(null);
  // Typed explanations by month, scope AND account (11/12/2026): a draft never follows the account into
  // another month. Kept while another tab is open (01/01/2027).
  const [drafts, setDrafts] = useKeptState('flux', {});
  // The change is this scope's, so its explanation is too: one entity's words never explain the whole company's.
  const noteKey = (r) => (scope === 'ALL' ? r.gl : `${scope}|${r.gl}`);
  const draftKey = (r) => `${period}|${noteKey(r)}`;
  const type = (r, text) => setDrafts((d) => ({ ...d, [draftKey(r)]: text }));
  const dropDraft = (r) => setDrafts((d) => { const next = { ...d }; delete next[draftKey(r)]; return next; });
  // The Overview's "N accounts behind" opens on Reconciliations (reconFocus.js).
  const [section, setSection] = useState(() => (peekReconFocus() ? 'recon' : 'checklist'));

  // A write the server refused says why; nothing reverts silently (11/12/2026).
  const tell = (title) => (e) => dialog.alert(e?.message || 'That could not be saved. Try again.', { title });
  const toggle = async (r) => {
    setBusy(r.id);
    try { await act('close-task', { period, task_id: r.id, done: !r.done, detail: `${r.title} · ${monthLong(period)}` }); }
    catch (e) { await tell('Close Checklist')(e); }
    finally { setBusy(null); }
  };
  const explain = async (r) => {
    const text = (drafts[draftKey(r)] ?? '').trim();
    if (!text) return;
    setBusy(`flux:${r.gl}`);
    try { await act('note', { period, kind: 'flux', key: noteKey(r), body: text, detail: `${r.gl} ${r.name} · ${monthLong(period)}` }); dropDraft(r); }
    catch (e) { await tell('Balance Sheet Flux')(e); }
    finally { setBusy(null); }
  };
  const recordDay = () => state?.closedDay != null && act('close-day', { period, day: state.closedDay }).catch(tell('Record Close Day'));

  const prevKey = shiftKey(period, 1);
  const prevClosed = history.find((h) => h.period === prevKey)?.closed_day;
  const last6 = history.filter((h) => h.period <= period).slice(-6);
  const avg = last6.length ? last6.reduce((t, h) => t + h.closed_day, 0) / last6.length : null;
  const explained = flux.filter((r) => fluxNotes.has(noteKey(r))).length;
  const paceData = state ? Array.from({ length: 13 }, (_, d) => ({ label: String(d), planned: state.planned[d], actual: d === 0 ? 0 : (state.actual[d - 1] ?? null) })) : [];
  const grid = { display: 'grid', gridTemplateColumns: 'repeat(12, minmax(0, 1fr))', gap: 14 };
  // Follows the viewport (a phone turned sideways re-lays out), not a one-shot read.
  const wide = useMedia('(min-width: 900px)');
  const col = (n) => ({ gridColumn: `span ${wide ? n : 12}` });
  const tabs = [
    { id: 'checklist', label: 'Checklist', badge: state ? `${state.nDone}/${state.n}` : undefined },
    { id: 'recon', label: 'Reconciliations' },
    { id: 'flux', label: 'Balance Sheet Flux', badge: hasPrior ? `${explained}/${flux.length}` : undefined },
    { id: 'controls', label: 'Controls & Activity' },
  ];

  return (
    <div style={{ display: 'grid', gap: 14 }}>
      <Toolbar />
      {/* How the close stands is part of the sentence, in its own color - it was a
          pill in the toolbar, which a narrow window folded away under More. */}
      <div style={{ fontSize: 13, color: 'var(--text-muted)' }}>
        Close · {monthLong(period)}{state ? ` · Business Day ${state.dayN} · Target Close Day ${TARGET_CLOSE_DAY} (${md(state.targetDate)})` : ''}
        {state ? <>{' · '}<Chip tone={state.status === 'Behind' ? 'bad' : state.status === 'Closed' ? 'ok' : 'neutral'} icon={false} style={{ fontSize: 13 }}>{state.status}{state.late.length ? ` · ${state.late.length} Past Due` : ''}</Chip></> : null}
      </div>
      {isLoading || !state ? <LoadingBox height={84} failed={failed} /> : state.n ? (
        <div className="cards-grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 12 }}>
          <Tile label="Tasks Complete" value={`${state.nDone}/${state.n}`} sub={pctTxt(state.nDone / state.n, 0)} />
          <Tile label="Past Due" value={<span style={{ color: state.late.length ? BAD : undefined }}>{state.late.length}</span>} sub={state.late.length ? state.late.slice(0, 2).map((t) => t.title).join('; ') : 'nothing overdue'} />
          <Tile label="Last Month Closed" value={prevClosed != null ? `Day ${prevClosed}` : '-'} sub={avg != null ? `6-month average day ${avg.toFixed(1)}` : 'no history yet'} />
          <Tile label="Target" value={`Day ${TARGET_CLOSE_DAY}`} sub={md(state.targetDate)} />
        </div>
      ) : null}
      <SectionTabs tabs={tabs} value={SECTIONS.includes(section) ? section : 'checklist'} onChange={setSection} />

      {section === 'checklist' ? (
        <div style={grid}>
          <Panel title="Close Pace" sub={state ? `${state.nDone} of ${state.n} tasks complete · ${state.expected} expected by today` : undefined} style={col(5)}
            right={canEdit && state?.status === 'Closed' && !history.some((h) => h.period === period) ? <button type="button" className="secondary-btn" style={{ fontSize: 11, padding: '2px 8px' }} onClick={recordDay}>Record Close Day {state.closedDay}</button> : null}>
            {isLoading || !state ? <LoadingBox failed={failed} /> : !state.n ? <EmptyBox title="No close plan yet" body="Add the checklist under Tools > Reference Data, Close Checklist. A default plan is seeded for new companies." setUp={['data', 'Tools > Reference Data']} /> : (
              <>
                <Lines data={paceData} xKey="label" height={170} count series={[{ key: 'planned', label: 'Planned Pace', color: '#0998c3', dashed: true }, { key: 'actual', label: 'Completed', color: 'var(--wk-brand-ink, #2b45e1)' }]} />
                <Footnote>Business day since period end (0 to 12). Target day {TARGET_CLOSE_DAY}.</Footnote>
              </>
            )}
          </Panel>
          <Panel title="Close Checklist" sub="Tick a task and everyone sees who completed it" style={col(7)} bodyStyle={{ padding: 0 }}
            right={state?.n ? (
              <span style={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
                <select value={pickedRole} onChange={(e) => setRole(e.target.value)} style={{ ...input, padding: '3px 6px', fontSize: 12 }} aria-label="My close role">
                  <option value="">I am... (not set)</option>
                  {owners.map((o) => <option key={o} value={o}>I am {o}</option>)}
                </select>
                <TaskViewSwitch view={view} onChange={setView} late={state.late.length} />
              </span>
            ) : null}>
            {isLoading || !state ? <LoadingBox failed={failed} /> : !state.n ? <EmptyBox title="No tasks" style={{ margin: 16 }} /> :!state.rows.some(showRow) ? (
              <EmptyBox style={{ margin: 16 }} title={view === 'overdue' ? 'Nothing overdue' : view === 'mine' && !pickedRole ? 'Pick who you are' : 'No tasks for you this month'} body={view === 'mine' && !pickedRole ? 'Choose your role (Bookkeeper, Controller...) in the box above and My Tasks lists what is yours.' : undefined} />
            ) : (
              <div className="req-table-wrapper"><EdgeTable edges="close-tab-1" className="req-table">
                <thead><tr><th style={{ width: 32 }} /><th>Task</th><th>Owner</th><th>Due</th><th>Status</th></tr></thead>
                <tbody>
                  {state.phases.filter((p) => p.rows.some(showRow)).map((p) => (
                    <PhaseRows key={p.phase} title={`${p.phase} · ${p.done}/${p.rows.length}`}>
                      {p.rows.filter(showRow).map((r) => (
                        <tr key={r.id} style={r.done ? { color: 'var(--text-muted)' } : undefined}>
                          <td><input type="checkbox" checked={!!r.done} disabled={!canEdit || busy === r.id} onChange={() => toggle(r)} aria-label={`${r.done ? 'Reopen' : 'Complete'} ${r.title}`} /></td>
                          <td style={r.done ? { textDecoration: 'line-through' } : undefined}>{r.title}</td>
                          <td style={{ fontSize: 13 }}>{r.owner}</td>
                          <td style={{ fontSize: 13, fontVariantNumeric: 'tabular-nums' }}>Day {r.day_offset} · {md(r.due)}</td>
                          <td>{r.done ? <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}><Chip tone="ok">Done</Chip><span style={{ fontSize: 11, color: 'var(--text-muted)' }}>{r.done.completed_by} · {whenTxt(r.done.completed_at)}</span></span> : r.state === 'past_due' ? <Chip tone="bad">Past Due</Chip> : r.state === 'due_today' ? <Chip tone="wait">Due Today</Chip> : <Chip>Open</Chip>}</td>
                        </tr>
                      ))}
                    </PhaseRows>
                  ))}
                </tbody>
              </EdgeTable></div>
            )}
          </Panel>
        </div>
      ) : null}

      {section === 'recon' ? <WidgetPanel id="recon" compact={false} /> : null}

      {section === 'flux' ? (
        <Panel title="Balance Sheet Flux - Explain Changes Over $25K or 10%" sub={loading ? 'Loading...' : hasPrior ? `${explained} of ${flux.length} explained` : 'No prior month to compare'} bodyStyle={{ padding: 0 }} onOpenReport={() => nav('rpt-balance-sheet')}>
          {loading ? <div style={{ padding: 16 }}><LoadingBox /></div> : !hasPrior ? <EmptyBox title="No prior month to compare." style={{ margin: 16 }} /> : !flux.length ? <EmptyBox title="No material balance changes" style={{ margin: 16 }} /> : (
            <div className="req-table-wrapper">{lines}<EdgeTable edges="close-tab-2" className="req-table" style={{ fontVariantNumeric: 'tabular-nums' }}>
              <thead><tr><RTh cols={fluxCols} id="account" label="Account" /><RTh cols={fluxCols} id="prior" label={mShort(prevKey)} style={num} /><RTh cols={fluxCols} id="balance" label={mShort(period)} style={num} /><RTh cols={fluxCols} id="change" label="Change" style={num} /><RTh cols={fluxCols} id="note" label="Explanation" style={{ width: '38%' }} /></tr></thead>
              <tbody>
                {flux.map((r) => {
                  const note = fluxNotes.get(noteKey(r));
                  const typed = drafts[draftKey(r)];
                  return (
                    <tr key={r.id}>
                      <td><span style={mono}>{r.gl}</span>{r.name}</td>
                      <td style={{ ...num, color: 'var(--text-muted)' }}><DrillFigure onOpen={() => drill(r, fluxSpan(prevKey, true))}>{m(r.prior, { report: true })}</DrillFigure></td>
                      <td style={num}><DrillFigure onOpen={() => drill(r, fluxSpan(period, true))}>{m(r.balance, { report: true })}</DrillFigure></td>
                      <td style={{ ...num, color: toneColor(r.change >= 0) }}><DrillFigure onOpen={() => drill(r, fluxSpan(period))}>{m(r.change, { report: true })}</DrillFigure><div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{r.prior ? pctTxt(r.changePct, 0) : 'new'}</div></td>
                      <td>
                        {note && (typed == null || !canEdit) ? (
                          <div style={{ fontSize: 13 }}>{note.body}<div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{note.written_by} · {whenTxt(note.written_at)}{canEdit ? <>{' · '}<button type="button" style={quiet} aria-label={`Edit the explanation of ${r.name}`} onClick={() => type(r, note.body)}>Edit</button></> : null}</div></div>
                        ) : canEdit ? (
                          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                            <input value={typed ?? ''} onChange={(e) => type(r, e.target.value)} placeholder={r.suggestion ? `Suggested: ${r.suggestion}` : 'Why did this move?'} aria-label={`Explain ${r.name}`} style={{ ...input, flex: 1 }} />
                            {/* A suggestion is saved as somebody's explanation only once they have taken it. */}
                            {!note && r.suggestion && !(typed ?? '').trim() ? <button type="button" style={quiet} aria-label={`Use the suggestion for ${r.name}`} onClick={() => type(r, r.suggestion)}>Use It</button> : null}
                            {note ? <button type="button" style={quiet} onClick={() => dropDraft(r)}>Cancel</button> : null}
                            <button type="button" className="secondary-btn" style={{ fontSize: 12, padding: '3px 10px' }} disabled={busy === `flux:${r.gl}` || !(typed ?? '').trim()} onClick={() => explain(r)}>Save</button>
                          </div>
                        ) : <span style={{ fontSize: 13, color: 'var(--text-muted)' }}>Not explained yet</span>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </EdgeTable></div>
          )}
        </Panel>
      ) : null}

      {section === 'controls' ? (
        <div style={grid}>
          <div style={col(4)}><WidgetPanel id="ic" style={{ height: '100%' }} /></div>
          <div style={col(8)}><WidgetPanel id="uncat" style={{ height: '100%' }} /></div>
          <div style={col(6)}><WidgetPanel id="activity" style={{ height: '100%' }} /></div>
          <Panel title="Days to Close · Last Six Months" style={col(6)}>
            {!last6.length ? <EmptyBox title="No close history yet" body="When a month reaches Closed, record its close day and it charts here." /> : (
              <>
                <ColoredBars data={last6.map((h) => ({ label: monthLabel(h.period), value: h.closed_day, color: h.closed_day <= TARGET_CLOSE_DAY ? 'var(--wk-brand-ink, #2b45e1)' : WARN }))} height={150} valueLabel={(v) => `Day ${v}`} />
                <Footnote>Target is business day {TARGET_CLOSE_DAY}. Months in the brand color closed by the target{last6.some((h) => h.closed_day > TARGET_CLOSE_DAY) ? <>; <span style={{ color: WARN }}><WarnMark size={11} />the others closed late</span></> : null}.</Footnote>
              </>
            )}
          </Panel>
        </div>
      ) : null}
    </div>
  );
}

function PhaseRows({ title, children }) {
  return (<><GroupRow title={title} cols={5} />{children}</>);
}
