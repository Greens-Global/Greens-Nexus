// The jobs, as a register (Construction, the 12/27/2026 pass): each job's
// name, what it needs in words (backend/construction_attention.py), how far
// along it is against its own dates, and when it is due. One row is one
// button; the money flag and the weather are quiet words in the row.
import ProgressTrack from '../ui/ProgressTrack';
import { sky, hourLabel } from '../dashboard/weatherLib';
import { formatDate } from '../lib/datetime';
import { PROJECT_STATUS, personName } from './ui';
import { HEALTH, daysWords, lastLogWords, trackStateFor } from './lib/health';
import { dayDiff } from './lib/registers';
import './construction.css';

const SHOWN = 4;
const cityOf = (address) => String(address || '').split(',').slice(1, 3).map((s) => s.trim().replace(/\s+\d{5}.*$/, '')).filter(Boolean).join(', ') || address;

export function weatherWords(w) {
  if (!w?.current) return '';
  const rain = w.rainFrom ? (w.rainFrom.slice(0, 13) <= (w.current.time || '').slice(0, 13) ? 'rain now' : `rain from ${hourLabel(w.rainFrom)}`) : '';
  return [`${Math.round(w.current.temp)}° ${sky(w.current.code, w.current.isDay !== false).text}`, rain].filter(Boolean).join(', ');
}

export default function JobsList({ projects, flags = {}, weather = {}, onOpen }) {
  return (
    <div className="cj-jobs">
      {projects.map((p) => {
        const h = p.health || {};
        const needs = [...(flags[p.id]?.overBudget ? [{ key: 'budget', tone: 'bad', text: 'Over budget' }] : []), ...(p.attention || [])];
        const pct = Math.round(p.percentComplete || 0);
        const left = p.targetFinishOn ? dayDiff(p.today, p.targetFinishOn) : null;
        const crew = p.onSite?.count ?? (p.onSite?.people || []).length;
        const sky_ = weatherWords(weather[p.id]);
        return (
          <button key={p.id} type="button" className="cj-job" data-project-card={p.id} onClick={() => onOpen(p.id)}>
            <span>
              <span className="cj-job-name">{p.name}</span>
              {HEALTH[h.state] && h.state !== 'on_track' && <span style={{ marginLeft: 10, fontSize: 13, fontWeight: 600, color: HEALTH[h.state].color }}>{HEALTH[h.state].label}</span>}
              <span className="cj-quiet" style={{ display: 'block' }}>
                {[cityOf(p.address), p.jobType === 'work_order' ? 'Work Order' : '', p.phase, p.status !== 'active' ? PROJECT_STATUS[p.status]?.label : ''].filter(Boolean).join(' · ')}
              </span>
              <span className="cj-quiet" style={{ display: 'block' }}>
                {[(p.superintendentName || (p.superintendentEmail ? personName(p.superintendentEmail, p.names) : '')) ? `${p.superintendentName || personName(p.superintendentEmail, p.names)} runs the site` : '', sky_].filter(Boolean).join(' · ')}
              </span>
            </span>
            <span data-job-needs="">
              {/* A reports-only reader gets nothing from the field: say that, never "nothing needs a look". */}
              {p.reportsOnly && <span className="cj-need cj-quiet">You get the weekly report for this job.</span>}
              {needs.slice(0, SHOWN).map((n) => <span key={n.key} className={`cj-need${n.tone === 'bad' ? ' cj-bad' : ''}`}>{n.text}</span>)}
              {needs.length > SHOWN && <span className="cj-need cj-quiet">and {needs.length - SHOWN} more</span>}
              {!needs.length && !p.reportsOnly && <span className="cj-need cj-quiet">Nothing needs a look. {lastLogWords(h)}.</span>}
              {!needs.length && h.nextMilestone && <span className="cj-need cj-quiet">Next: {h.nextMilestone.name || 'milestone'} {daysWords(h.nextMilestone.days)}.</span>}
            </span>
            <span>
              <span className="cj-num">{pct}% done</span>
              <span style={{ display: 'block', margin: '6px 0 4px' }}><ProgressTrack value={pct / 100} state={trackStateFor(p)} size="sm" label={`${p.name} progress`} /></span>
              {h.expectedPercent != null && h.state !== 'complete' && <span className="cj-quiet">schedule expects {h.expectedPercent}%</span>}
            </span>
            <span>
              <span className="cj-num">{p.targetFinishOn ? formatDate(p.targetFinishOn, p.targetFinishOn) : 'No target date'}</span>
              <span className="cj-quiet" style={{ display: 'block' }}>{left == null ? '' : daysWords(left)}</span>
              {(p.targetMoves || []).length > 0 && <span className="cj-quiet" style={{ display: 'block' }} title={p.targetMoves.map((m) => m.reason).join('; ')}>moved {p.targetMoves.length} time{p.targetMoves.length === 1 ? '' : 's'}</span>}
              {!p.reportsOnly && <span className="cj-quiet" style={{ display: 'block' }}>{crew ? `${crew} on site this week` : 'No one on site this week'}</span>}
            </span>
          </button>
        );
      })}
    </div>
  );
}
