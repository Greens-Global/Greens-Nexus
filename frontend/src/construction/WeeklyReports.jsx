// Construction - weekly reports. The manager's 10 minutes.
//
// The screen is built around one claim: a manager should be able to read the
// draft, fix what is wrong, and publish, without leaving the page. So sections
// are edited inline rather than in a modal, and the AI's original is one click
// away on every section that was changed - a manager who cannot see what they
// overwrote will not trust the edit.
//
// Publishing is deliberately a separate, confirmed act - pressed and held
// (ui/HoldButton.jsx, Neil Oct 30 2026). A published report is immutable
// server-side and an executive may act on it, so it does not share a button
// with "save my wording".
//
// 11/03/2026: the week is picked (the project's week, on the jobsite's clock -
// the server's `weekStart`, the same rule the Friday scheduler cuts by); a
// published week stays readable until its new version is published; nothing
// about AI shows while AI is off.
//
// 12/29/2026 (Neil: "do it all as one build"): once a week has a draft the
// button reads Redraft and asks first - a redraft keeps every section a
// person edited, the title and the photos left out, and unsaved edits are
// saved before it runs (one press used to wipe the manager's Cost Exposures
// without a word). Publish says who receives the report by name, or that
// nobody is named; a refusal says why under the button. A link to a week
// (activity:<id>:week:<day> - the "Weekly Report Drafted" bell) opens it.
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  FileText, Sparkles, Download, Send, RotateCcw, Lock, ChevronDown, ChevronRight,
} from 'lucide-react';
import { api } from '../api';
import { formatDate } from '../lib/datetime';
import { dialog } from '../ui/dialog';
import './construction.css';
import HoldButton, { HOLD_RECORD_MS } from '../ui/HoldButton';
import LoadingButton from '../ui/LoadingButton';
import { ErrorBanner, SkeletonBlocks } from '../components/AsyncState';
import { REPORT_STATUS as STATUS, personName } from './ui';
import { useConstructionMeta } from './lib/meta';
import { weekChoices } from './lib/weeks';
import { formatHoursWords } from '../lib/hoursText';

// Mirrors construction_report.SECTIONS - the four sections of the sample
// report. Keep the two in step; the server is the authority on order (it sends
// sectionOrder) and this map only supplies display labels.
const LABELS = {
  summary_of_progress: 'Summary of Progress',
  rfis_and_submittals: 'RFIs and Submittals',
  cost_exposures: 'Cost Exposures',
  critical_milestones: 'Critical Milestones',
  // Real health (11/03/2026, phase 3) - all assembled from rows.
  job_health: 'Schedule and Health',
  punch_list: 'Punch List',
  change_orders: 'Change Orders',
  weather_and_delays: 'Weather and Delays',
};

// Sections the manager types into.
//
// Cost Exposures is editable because it is the ONLY way that section is ever
// filled: it cannot be derived from daily logs and the model is not allowed to
// guess at a number that lands in a pay application.
//
// The other two are assembled from the register tables on every generate, so an
// edit here would be silently overwritten the next time the report is redrafted.
// Change an RFI or a milestone in Schedule And Correspondence instead.
const EDITABLE = new Set(['summary_of_progress', 'cost_exposures']);

// Shown in place of an edit box on the row-derived sections, so a manager is not
// left wondering why the text is not selectable.
const DERIVED_HINT = {
  rfis_and_submittals: 'Assembled from the RFIs and Submittals registers.',
  critical_milestones: "Assembled from the job's schedule (its milestones in Tasks).",
  job_health: 'Late, At Risk or On Track from the dates, milestones and RFIs; crew-days from Time Clock punches.',
  punch_list: "Counted from the job's punch list.",
  change_orders: 'From the Changes tab - signed and pending change orders.',
  weather_and_delays: "Added up from the delay lines on the week's daily logs.",
};

// The photos and before / after pairs the report prints (11/03/2026): the
// week's approved logs' photos and job photos, and the pairs among them. A
// manager takes one out of a draft here; the photo log prints what stays.
function ReportPhotos({ project, report, locked, onChanged }) {
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // The job's photos are read once for the job, not again for every week opened.
  useEffect(() => {
    let live = true;
    Promise.resolve().then(() => api.getJobTimeline(project.id)).then((d) => { if (live) setData(d); }).catch(() => { if (live) setData({ photos: [], pairs: [] }); });
    return () => { live = false; };
  }, [project.id]);
  if (!data) return null;
  const byId = Object.fromEntries((data.photos || []).map((p) => [p.id, p]));
  const pairs = (data.pairs || []).filter((pr) => (report.pairIds || []).includes(pr.id) && byId[pr.beforeId] && byId[pr.afterId]);
  const photos = (report.mediaIds || []).map((id) => byId[id]).filter((p) => p && p.kind === 'photo');
  if (!photos.length && !pairs.length) return null;
  // A photo that could not be left out says so - it used to fail without a word.
  const drop = async (patch) => {
    setBusy(true); setError('');
    try { onChanged(await api.updateConstructionReport(report.id, patch)); }
    catch (e) { setError(e?.message || 'That photo could not be left out. Try again.'); }
    finally { setBusy(false); }
  };
  const out = { display: 'block', minHeight: 32, marginTop: 2, fontSize: 12 };
  return (
    <div style={{ marginTop: 6, marginBottom: 14 }} data-report-photos="">
      <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 8 }}>Photos in This Report</div>
      {error && <div role="alert" className="cj-bad" style={{ fontSize: 13, marginBottom: 8 }}>{error}</div>}
      {pairs.length > 0 && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', gap: 12, marginBottom: 8 }}>
          {pairs.map((pr) => (
            <div key={pr.id}>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 4 }}>
                {[['Before', byId[pr.beforeId]], ['After', byId[pr.afterId]]].map(([w, p]) => (
                  <figure key={w} style={{ margin: 0 }}>
                    <img src={p.thumbnailUrl || p.url} alt={`${w} photo`} style={{ width: '100%', aspectRatio: '4 / 3', objectFit: 'cover', borderRadius: 4 }} />
                    <figcaption style={{ fontSize: 11, color: 'var(--text-secondary)' }}>{w}</figcaption>
                  </figure>
                ))}
              </div>
              {!locked && <button type="button" className="cj-link" style={out} disabled={busy} aria-label="Leave this pair out"
                onClick={() => drop({ pair_ids: (report.pairIds || []).filter((i) => i !== pr.id) })}>Leave Out</button>}
            </div>
          ))}
        </div>
      )}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(96px, 1fr))', gap: 8 }}>
        {photos.map((p) => (
          <div key={p.id}>
            <img src={p.thumbnailUrl || p.url} alt={p.caption || 'Photo'} style={{ width: '100%', aspectRatio: '1 / 1', objectFit: 'cover', borderRadius: 6, display: 'block' }} />
            {!locked && <button type="button" className="cj-link" style={out} disabled={busy} aria-label="Leave this photo out"
              onClick={() => drop({ media_ids: (report.mediaIds || []).filter((i) => i !== p.id) })}>Leave Out</button>}
          </div>
        ))}
      </div>
    </div>
  );
}

function Section({ sectionKey, section, locked, onChange, showAiOriginal }) {
  const [showAi, setShowAi] = useState(false);
  const label = LABELS[sectionKey] || sectionKey.replace(/_/g, ' ');
  const text = section?.text ?? section?.ai_text ?? '';
  const edited = showAiOriginal && !!section?.edited_at && section.text !== section.ai_text;
  const editable = EDITABLE.has(sectionKey) && !locked;

  // A section with no prose and no rows behind it is noise on this screen.
  if (!text && !editable && !(section?.sources || []).length) return null;

  return (
    <div style={{ marginBottom: 18 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
        <strong style={{ fontSize: 15 }}>{label}</strong>
        {edited && (
          <button type="button" onClick={() => setShowAi((v) => !v)}
            title="See what the AI originally wrote"
            style={{ background: 'none', border: 'none', cursor: 'pointer', padding: 0,
                     display: 'inline-flex', alignItems: 'center', gap: 3,
                     fontSize: '0.75rem', color: 'var(--text-secondary)', fontFamily: 'inherit' }}>
            {showAi ? <ChevronDown size={11} /> : <ChevronRight size={11} />}Edited
          </button>
        )}
        {(section?.sources || []).length > 0 && (
          <span style={{ fontSize: '0.75rem', color: 'var(--text-secondary)' }}>
            {section.sources.length} source{section.sources.length === 1 ? '' : 's'}
          </span>
        )}
        {/* Says where the text comes from, so a manager who cannot type here
            knows what to change instead of assuming the field is broken. */}
        {!editable && !locked && DERIVED_HINT[sectionKey] && (
          <span style={{ fontSize: '0.75rem', color: 'var(--text-secondary)', fontStyle: 'italic' }}>
            {DERIVED_HINT[sectionKey]}
          </span>
        )}
      </div>

      {showAi && (
        <div style={{ marginBottom: 6, padding: '8px 10px', borderRadius: 6,
                      backgroundColor: 'var(--bg-primary)', border: '1px dashed var(--border-color)',
                      fontSize: 13, color: 'var(--text-secondary)', lineHeight: 1.45 }}>
          <Sparkles size={11} style={{ verticalAlign: -1, marginRight: 4 }} />
          {section.ai_text || '(the AI wrote nothing for this section)'}
        </div>
      )}

      {editable ? (
        <textarea className="form-input" rows={Math.min(10, Math.max(3, Math.ceil(text.length / 90)))}
          value={text} onChange={(e) => onChange(sectionKey, e.target.value)}
          style={{ resize: 'vertical', fontFamily: 'inherit', fontSize: 13, lineHeight: 1.5 }} />
      ) : (
        <p style={{ fontSize: 13, lineHeight: 1.55, margin: 0, whiteSpace: 'pre-line',
                    color: text ? 'var(--text-primary)' : 'var(--text-secondary)' }}>
          {text || '(assembled from records at render time)'}
        </p>
      )}
    </div>
  );
}

// Who a published report goes to, by name (the job's Executives on Edit Job).
function recipientsWords(project) {
  const list = (project.executiveEmails || []).map((em) => personName(em, project.names)).filter(Boolean);
  if (!list.length) return { none: true, text: 'Nobody is named to receive it. Add Executives on Edit Job - publishing still freezes the report.' };
  const names = list.length > 3 ? `${list.slice(0, 3).join(', ')} and ${list.length - 3} more` : list.length === 1 ? list[0]
    : `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`;
  return { none: false, text: `Publishing emails it to ${names}.` };
}

export default function WeeklyReports({ project, canReview, openWeek = '' }) {
  const [reports, setReports] = useState(null);
  const [openId, setOpenId] = useState('');
  const [edits, setEdits] = useState({});
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const { aiEnabled } = useConstructionMeta();
  const weeks = weekChoices(project);
  const [week, setWeek] = useState(weeks[0]);
  const [allWeeks, setAllWeeks] = useState(false);
  const top = useRef(null);
  // Another week never throws away typed words without asking (12/27/2026: it did).
  const pick = async (id) => {
    if (Object.keys(edits).length && !(await dialog.confirm('Your edits to this week are not saved.', { title: 'Discard Unsaved Changes?', confirmText: 'Discard' }))) return;
    setEdits({}); setOpenId(id);
  };

  // openId is set functionally rather than read here: as a dependency it would
  // make every tab click re-run the effect and refetch the whole list.
  const load = useCallback(() => {
    setError('');
    api.getConstructionReports(project.id)
      .then((r) => { setReports(Array.isArray(r) ? r : []); })
      .catch((e) => { setReports([]); setError(e.message || 'Could not load reports.'); });
  }, [project.id]);

  useEffect(load, [load]);

  // A link to a week (the "Weekly Report Drafted" bell): its report opens,
  // once per arrival, and is brought into view.
  const opened = useRef('');
  useEffect(() => {
    if (!openWeek || reports === null || opened.current === openWeek) return;
    opened.current = openWeek;
    const hit = reports.find((r) => r.weekStart === openWeek);
    if (hit) { setAllWeeks(true); setOpenId(hit.id); } else if (weeks.includes(openWeek)) setWeek(openWeek);
    top.current?.scrollIntoView?.({ block: 'start' });
  }, [openWeek, reports]); // eslint-disable-line react-hooks/exhaustive-deps

  const open = (reports || []).find((r) => r.id === openId) || null;
  const locked = !open || open.status === 'published' || open.status === 'superseded' || !canReview;
  const swap = (r) => setReports((prev) => (prev || []).map((x) => (x.id === r.id ? r : x)));
  // The week picked already has a draft: the button redrafts it.
  const drafted = (reports || []).find((r) => r.weekStart === (week || weeks[0]) && !['published', 'superseded'].includes(r.status)) || null;

  // What was typed is on the server before anything else is asked of it.
  const flush = async () => {
    if (!open || locked || !Object.keys(edits).length) return;
    const r = await api.updateConstructionReport(open.id, { sections: edits });
    setEdits({});
    swap(r);
  };

  // For the Draft / Redraft button: false = the person kept the draft as it is.
  const generate = async () => {
    if (drafted && !(await dialog.confirm(
      'This week already has a draft. A redraft rebuilds the counts and every section nobody edited; the sections you edited, the title and the photos you left out are kept.',
      { title: 'Redraft This Week?', confirmText: 'Redraft', cancelText: 'Keep the Draft' },
    ))) return false;
    setBusy('generate'); setError('');
    try {
      await flush();
      const r = await api.generateConstructionReport(project.id, { week_start: week || weeks[0] });
      setEdits({});
      setReports((prev) => [r, ...(prev || []).filter((x) => x.id !== r.id)]);
      setOpenId(r.id);
      return true;
    } catch (e) {
      setError(e.message || (aiEnabled ? 'Could not draft the report. The AI service may be unavailable.' : 'Could not draft the report.'));
      throw e;
    } finally { setBusy(''); }
  };

  const save = async () => {
    if (!open || !Object.keys(edits).length) return false;
    setBusy('save'); setError('');
    try {
      await flush();
      return true;
    } catch (e) {
      setError(e.message || 'Could not save your edits.');
      throw e;
    } finally { setBusy(''); }
  };

  const downloadPdf = async () => {
    if (!open) return false;
    setBusy('pdf'); setError('');
    try {
      // The server renders on demand, so unsaved edits would not be in the file.
      // Flush them first rather than hand the manager a PDF of the draft they
      // just corrected.
      await flush();
      const { blob, filename } = await api.exportConstructionReportPdf(open.id);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = filename; a.click();
      URL.revokeObjectURL(url);
      return true;
    } catch (e) {
      setError(e.message || 'Could not render the PDF.');
      throw e;
    } finally { setBusy(''); }
  };

  // Held, not clicked (HoldButton): the button finishes only when the server
  // did; a refusal shows under it, in the server's words. The week's earlier
  // published version steps aside on the server, so the list is read again.
  const publish = async () => {
    if (!open) return;
    setBusy('publish'); setError('');
    try {
      // Unsaved edits would be lost behind an immutable report, so they go
      // first - and stay on screen as saved if the publish is then refused.
      await flush();
      swap(await api.publishConstructionReport(open.id));
      load();
    } finally { setBusy(''); }
  };

  const sections = open?.sections || {};
  const order = open?.sectionOrder || Object.keys(sections);
  const merged = (key) => (key in edits
    ? { ...(sections[key] || {}), text: edits[key] }
    : sections[key]);
  const to = canReview ? recipientsWords(project) : null;

  return (
    <div className="cj-sec" ref={top} data-weekly-reports="">
      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12, marginBottom: 16, flexWrap: 'wrap' }}>
        <div>
          <h3 className="cj-h">
            Weekly Reports
          </h3>
          <p style={{ color: 'var(--text-secondary)', fontSize: 13, margin: 0 }}>
            {canReview ? 'Drafted from the week\'s daily logs and the Time Clock. Edit, then publish.' : 'Each week\'s report, once a manager publishes it.'}
          </p>
        </div>
        {canReview && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <label htmlFor="report-week" style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)' }}>Week</label>
            <select id="report-week" className="form-input" value={week} onChange={(e) => setWeek(e.target.value)}
              style={{ width: 'auto', padding: '6px 32px 6px 10px', fontSize: 13 }}>
              {weeks.map((w, i) => (
                <option key={w} value={w}>{i === 0 ? `This Week (${formatDate(w, w)})` : `Week of ${formatDate(w, w)}`}</option>
              ))}
            </select>
            <LoadingButton onClick={generate} disabled={!!busy && busy !== 'generate'} icon={aiEnabled ? <Sparkles size={15} /> : null}
              busyLabel="Drafting…" doneLabel="Drafted">{drafted ? 'Redraft' : 'Draft Report'}</LoadingButton>
          </div>
        )}
      </div>

      {error && <ErrorBanner message={error} onRetry={load} />}

      {reports === null ? (
        <SkeletonBlocks count={2} height={40} />
      ) : reports.length === 0 ? (
        <div style={{ textAlign: 'center', padding: '28px 24px', color: 'var(--text-secondary)' }}>
          <FileText size={30} style={{ opacity: 0.4, marginBottom: 12 }} />
          <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--text-primary)', marginBottom: 6 }}>
            No reports yet
          </div>
          <p style={{ fontSize: 13, maxWidth: 460, margin: '0 auto' }}>
            {canReview
              ? 'A draft is made for you Friday at 5:00 PM when something happened that week, or draft one now.'
              : 'A report shows here once a manager publishes it.'}
          </p>
        </div>
      ) : (
        <>
          <div style={{ marginBottom: open ? 28 : 0 }} data-report-weeks="">
            {reports.slice(0, allWeeks ? undefined : 5).map((r) => {
              const st = r.stats || {};
              const had = [st.crewDaysPunched ? `${st.crewDaysPunched} crew-day${st.crewDaysPunched === 1 ? '' : 's'}` : '', st.logs ? `${st.logs} log${st.logs === 1 ? '' : 's'}` : '', st.photos ? `${st.photos} photo${st.photos === 1 ? '' : 's'}` : ''].filter(Boolean).join(', ');
              return (
                <button key={r.id} type="button" className="cj-row" aria-expanded={r.id === openId} onClick={() => pick(r.id === openId ? '' : r.id)}>
                  <span className="cj-row-main"><b style={{ fontWeight: 600 }}>Week of {formatDate(r.weekStart, r.weekStart)}</b>{r.version > 1 ? ` v${r.version}` : ''}<span className="cj-quiet"> · {had || 'nothing recorded that week'}</span></span>
                  <span className="cj-row-end">{(STATUS[r.status] || STATUS.draft).label}</span>
                </button>
              );
            })}
            {!allWeeks && reports.length > 5 && <div className="cj-row"><button type="button" className="cj-link" onClick={() => setAllWeeks(true)}>Show {reports.length - 5} More Weeks</button></div>}
          </div>

          {open && (
            <div data-report-open={open.id}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 6, flexWrap: 'wrap' }}>
                <strong style={{ fontSize: 15 }}>{open.title}</strong>
                {locked && open.status === 'published' && (
                  <span title="A published report is immutable. Generate again to create a new version."
                    style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12,
                             color: 'var(--text-secondary)' }}><Lock size={11} />Locked</span>
                )}
              </div>
              <div style={{ fontSize: 13, color: 'var(--text-secondary)', marginBottom: 18 }}>
                {formatDate(open.weekStart, open.weekStart)} to {formatDate(open.weekEnd, open.weekEnd)}
                {open.stats?.logs != null && ` · ${open.stats.logs} approved log${open.stats.logs === 1 ? '' : 's'}`}
                {open.stats?.crewDaysPunched ? ` · ${open.stats.crewDaysPunched} crew-days from punches` : open.stats?.crewDays ? ` · ${open.stats.crewDays} crew-days` : ''}
                {open.stats?.weatherDelayHours ? ` · ${formatHoursWords(open.stats.weatherDelayHours, { compact: true })} weather delay` : ''}
                {aiEnabled && open.stats?.safetyFlags ? ` · ${open.stats.safetyFlags} safety flag${open.stats.safetyFlags === 1 ? '' : 's'}` : ''}
              </div>

              <ReportPhotos project={project} report={open} locked={locked} onChanged={swap} />

              {order.map((k) => (
                <Section key={k} sectionKey={k} section={merged(k)} locked={locked}
                  showAiOriginal={aiEnabled && !!open.aiWritten}
                  onChange={(key, val) => setEdits((e) => ({ ...e, [key]: val }))} />
              ))}

              {/* Who gets it, in words, before the hold - it used to be a hover tip. */}
              {!locked && to && (
                <p data-report-recipients="" className={to.none ? 'cj-bad' : 'cj-quiet'} style={{ margin: '18px 0 0', fontSize: 13 }}>{to.text}</p>
              )}
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: locked ? 20 : 10, flexWrap: 'wrap',
                            paddingTop: 16, borderTop: '1px solid var(--border-color)' }}>
                <div style={{ flex: '1 1 160px', fontSize: 13, color: 'var(--text-secondary)' }}>
                  {Object.keys(edits).length
                    ? `${Object.keys(edits).length} unsaved edit${Object.keys(edits).length === 1 ? '' : 's'}`
                    : open.publishedAt ? `Published by ${open.approvedByName || personName(open.approvedBy, project.names)}` : 'No unsaved changes'}
                </div>
                <LoadingButton className="secondary-btn" onClick={downloadPdf} disabled={!!busy && busy !== 'pdf'} icon={<Download size={15} />}
                  busyLabel="Rendering…" doneLabel="Downloaded">PDF</LoadingButton>
                {!locked && (
                  <>
                    {Object.keys(edits).length > 0 && (
                      <button className="secondary-btn" onClick={() => setEdits({})} disabled={!!busy}>
                        <RotateCcw size={15} />Discard
                      </button>
                    )}
                    <LoadingButton className="secondary-btn" onClick={save} disabled={(!!busy && busy !== 'save') || !Object.keys(edits).length}>Save</LoadingButton>
                    <HoldButton label="Publish" doneLabel="Published" icon={Send} holdMs={HOLD_RECORD_MS} className="nx-hold-send"
                      disabled={!!busy && busy !== 'publish'} onConfirm={publish}
                      fallbackMessage={`Publish this report? It is frozen. ${to?.text || ''}`} />
                  </>
                )}
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
