// What Was Read: one reading of a package, gone through by a person (Neil,
// 12/09/2026). Each figure sits beside what the deal holds now and says
// where in the files it came from. Nothing here is kept until it is ticked
// and Keep the Ticked Ones is pressed - and what is kept goes in through the
// model's own update, so Undo brings back what was there.
//
// The seller's numbers go to what the model keeps As Presented. The seller's
// income and expense lines are shown and stay with the package: they are
// never put into our own expenses.
import { useMemo, useState } from 'react';
import { api } from '../../api';
import { Modal } from '../../tasks/components';
import { FS } from '../../lib/typeScale';
import { mergeCompetitors, todayIso } from '../engine/market';
import {
  READERS, applyReading, competitorsOf, dealPatchOf, defaultPicks, keptOf, keptWords, pickCount, reviewOf,
} from '../engine/reading';
import { BODY, ERR, H3, HINT, NUMS, TONE, count, money, plural, problemOf, pts, when } from '../lib';

const show = (fmt, v) => {
  if (v === null || v === undefined || v === '') return '';
  if (fmt === 'money') return money(Number(v));
  if (fmt === 'pct') return pts(Number(v));
  if (fmt === 'int') return count(Number(v));
  if (fmt === 'year') return String(Math.round(Number(v)));
  if (fmt === 'num') return count(Number(v), 2);
  return String(v);
};

const Tick = ({ checked, onChange, disabled, label }) => (
  <input type="checkbox" checked={!!checked} disabled={disabled} aria-label={label} onChange={(e) => onChange(e.target.checked)} style={{ margin: '3px 0 0' }} />
);

function FactRows({ rows, picks, setPick, locked, ours }) {
  return (
    <div role="table" aria-label="Figures">
      <div className="uw-read-row uw-read-head" role="row">
        <span /><span>Figure</span><span className="r">{ours ? 'In Operations' : 'In the Package'}</span><span className="r">In the Deal Now</span><span>Where It Says So</span>
      </div>
      {rows.map((f) => (
        <label key={f.id} className="uw-read-row" role="row" style={{ cursor: f.placed && !locked ? 'pointer' : 'default' }} data-testid={`uw-read-${f.key}`}>
          <span>{f.placed ? <Tick checked={picks[f.id]} disabled={locked} label={`Keep ${f.label}`} onChange={(v) => setPick(f.id, v)} /> : null}</span>
          <span style={{ ...BODY, fontWeight: 600 }}>{f.label}</span>
          <span className="r" style={{ ...BODY, ...NUMS }}>{show(f.fmt, f.theirs)}</span>
          <span className="r" style={{ ...BODY, ...NUMS, color: f.same ? 'var(--muted)' : 'var(--ink)' }}>
            {f.ours === null || f.ours === '' ? <span style={{ color: 'var(--muted)' }}>Not set</span> : show(f.fmt, f.ours)}
            {f.same && <span style={HINT}> - the same</span>}
          </span>
          <span style={{ minWidth: 0 }}>
            <span style={{ ...HINT, display: 'block', color: 'var(--ink)' }}>{f.source || 'No source given'}</span>
            {f.quote && <span style={{ ...HINT, display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={f.quote}>"{f.quote}"</span>}
            {!f.placed && <span style={{ ...HINT, display: 'block' }}>To check the rest against - it goes nowhere.</span>}
          </span>
        </label>
      ))}
    </div>
  );
}

function Lines({ title, rows, total }) {
  if (!rows.length) return null;
  return (
    <div style={{ flex: 1, minWidth: 260 }}>
      <div style={{ ...BODY, fontWeight: 600, margin: '8px 0 2px' }}>{title}</div>
      {rows.map((x, i) => (
        <div key={i} style={{ display: 'flex', gap: 12, borderTop: '1px solid var(--line)', padding: '6px 0', ...BODY }} title={x.source}>
          <span style={{ flex: 1, minWidth: 0 }}>{x.label}</span><span style={NUMS}>{money(x.amount)}</span>
        </div>
      ))}
      <div style={{ display: 'flex', gap: 12, borderTop: '1px solid var(--line)', padding: '7px 0', ...BODY, fontWeight: 700 }}>
        <span style={{ flex: 1 }}>These lines add up to</span><span style={NUMS}>{money(total)}</span>
      </div>
    </div>
  );
}

export default function ReadingReview({ pkg, reading, deal, model, market, canEdit, replace, updateMarket, patchDeal, toastOk, toastErr, onDecided, onClose }) {
  // Worked out once, when the sheet opens: the rows do not shuffle while a person is ticking.
  const [review] = useState(() => reviewOf(reading.data, { deal, model, market }));
  const [picks, setPicks] = useState(() => defaultPicks(review));
  const [again, setAgain] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const decided = reading.status !== 'draft' && !again;
  const locked = decided || !canEdit || busy;
  const setPick = (id, v) => setPicks((p) => ({ ...p, [id]: v }));
  const n = pickCount(picks);
  const who = READERS[reading.source] || READERS.rules;
  const u = review.units;
  const anything = review.property.length + review.presented.length + u.rows.length + review.competitors.length + review.notes.length + review.lines.income.length + review.lines.expenses.length > 0;
  const facts = useMemo(() => [...review.property, ...review.presented], [review]);

  const decide = async (status, close) => {
    setBusy(true); setErr('');
    try {
      let kept = {};
      if (status === 'kept') {
        const data = reading.data;
        kept = keptOf(data, picks);
        const patch = dealPatchOf(data, picks);
        if (patch) await patchDeal(patch);
        const next = applyReading(model, data, picks, { from: who.ours ? 'Operations' : 'the package' });
        if (JSON.stringify(next) !== JSON.stringify(model)) replace(next);
        const incoming = competitorsOf(data, picks, todayIso(), pkg.name);
        if (incoming.length) updateMarket((mk) => mergeCompetitors(mk, incoming).market);
      }
      const out = await api.uwDecideReading(reading.id, status, kept);
      onDecided(out.reading);
      if (status === 'kept') toastOk?.(`Kept ${keptWords(kept)}. Undo brings the model back as it was.`);
      close();
    } catch (e) {
      const msg = problemOf(e, 'That could not be saved.');
      setErr(msg); toastErr?.(msg);
    } finally { setBusy(false); }
  };

  const footer = (close) => (
    <>
      <button type="button" className="secondary-btn" onClick={() => close()} disabled={busy}>Close</button>
      {canEdit && !decided && <button type="button" className="secondary-btn" onClick={() => decide('set_aside', close)} disabled={busy} data-testid="uw-read-aside">Set It Aside</button>}
      {canEdit && !decided && (
        <button type="button" className="primary-btn" onClick={() => decide('kept', close)} disabled={busy || n === 0} data-testid="uw-read-keep">
          {busy ? 'Keeping...' : n ? `Keep the Ticked Ones (${n})` : 'Keep the Ticked Ones'}
        </button>
      )}
    </>
  );

  return (
    <Modal title="What Was Read" onClose={onClose} footer={footer} saveText={null} width="72vw">
      <div data-testid="uw-reading-review">
        <div style={{ fontSize: FS.section, fontWeight: 700, color: 'var(--ink)', letterSpacing: '-0.01em' }}>{pkg.name}</div>
        <div style={{ ...HINT, marginTop: 2 }}>
          {who.label}{reading.source !== 'rules' && reading.readerName ? ` ${who.ours ? 'by' : 'for'} ${reading.readerName}` : ''} on {when(reading.createdAt)}. {who.words}
        </div>
        {review.reading.summary && <p style={{ ...BODY, fontSize: FS.read, lineHeight: 1.6, margin: '10px 0 0', maxWidth: 820 }}>{review.reading.summary}</p>}
        {decided && (
          <div style={{ ...BODY, marginTop: 10 }} data-testid="uw-read-decided">
            <span style={{ color: reading.status === 'kept' ? TONE.good : 'var(--muted)', fontWeight: 600 }}>
              {reading.status === 'kept' ? `Kept ${keptWords(reading.kept)}` : 'Set aside'}
            </span>
            {reading.decidedByName ? ` by ${reading.decidedByName}` : ''}{reading.decidedAt ? ` on ${when(reading.decidedAt)}` : ''}.{' '}
            {canEdit && <button type="button" className="uw-link" onClick={() => setAgain(true)}>Go Through It Again</button>}
          </div>
        )}
        {!deal ? <div style={{ ...HINT, marginTop: 8 }}>This package is not on a deal yet. Start a deal from it, or move it to one, and go through this there to keep any of it.</div>
          : !canEdit && <div style={{ ...HINT, marginTop: 8 }}>You have Viewer access: you can read what was found, and keeping any of it takes Editor.</div>}
        {!anything && <div style={{ ...BODY, marginTop: 14 }}>Nothing in this reading could be used.</div>}

        {facts.length > 0 && (
          <>
            <h3 style={H3}>{who.ours ? 'The Property as Operations Holds It' : 'The Property and What the Seller Presents'}</h3>
            <div style={HINT}>{who.ours ? 'Our own figures, as they stand today. They go where the model keeps what is in place now; what we underwrite from here is still ours to set.'
              : "The seller's figures go where the model keeps what was presented. They sit beside our underwriting; they never replace it."}</div>
            <FactRows ours={who.ours} rows={facts} picks={picks} setPick={setPick} locked={locked} />
          </>
        )}

        {u.rows.length > 0 && (
          <>
            <h3 style={H3}>The Unit Mix That Exists Today</h3>
            {u.component ? (
              <label style={{ display: 'flex', gap: 10, alignItems: 'flex-start', cursor: locked ? 'default' : 'pointer', ...BODY }} data-testid="uw-read-units">
                <Tick checked={picks.units} disabled={locked} label="Use this unit mix" onChange={(v) => setPick('units', v)} />
                <span>
                  Use these {plural(u.theirs.types, 'unit type')} ({plural(u.theirs.units, 'unit')}{u.theirs.sf ? `, ${count(u.theirs.sf)} sq ft` : ''}
                  {u.theirs.occupied !== null ? `, ${count(u.theirs.occupied)} rented` : ''}) in place of the {plural(u.ours.types, 'unit type')} ({plural(u.ours.units, 'unit')}{u.ours.sf ? `, ${count(u.ours.sf)} sq ft` : ''}) in {u.component} now.
                  {u.phaseUnits > 0 ? ' What a phase builds stays as it is.' : ''}
                </span>
              </label>
            ) : deal ? <div style={{ ...BODY, color: 'var(--muted)' }}>This deal has no component made of units to put a unit mix in. Add one on Income, then go through this again.</div> : null}
            <div className="uw-scroll">
              <table className="uw-table" style={{ minWidth: 560 }}>
                <thead><tr><th>Unit Type</th><th className="r">Units</th><th className="r">Sq Ft Each</th><th className="r">Rented</th><th className="r">Rent Paid Now</th><th className="r">Asking Rate</th><th>Where</th></tr></thead>
                <tbody>
                  {u.rows.map((r, i) => (
                    <tr key={i}>
                      <td className="uw-ro">{r.label}</td><td className="uw-ro r">{count(r.count)}</td><td className="uw-ro r">{r.sf ? count(r.sf) : ''}</td>
                      <td className="uw-ro r">{r.occupied === null || r.occupied === undefined ? '' : count(r.occupied)}</td>
                      <td className="uw-ro r">{r.rate ? money(r.rate, { cents: true }) : ''}</td><td className="uw-ro r">{r.streetRate ? money(r.streetRate, { cents: true }) : ''}</td>
                      <td className="uw-ro" style={{ color: 'var(--muted)', fontSize: FS.label, whiteSpace: 'normal' }}>{r.source}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}

        {(review.lines.income.length > 0 || review.lines.expenses.length > 0) && (
          <>
            <h3 style={H3}>The Seller's Income and Expense Lines</h3>
            <div style={HINT}>Kept with the package to read beside ours. They are the seller's, so they are never put into our expenses.</div>
            <div style={{ display: 'flex', gap: 32, flexWrap: 'wrap' }}>
              <Lines title="Income" rows={review.lines.income} total={review.lines.incomeTotal} />
              <Lines title="Expenses" rows={review.lines.expenses} total={review.lines.expenseTotal} />
            </div>
          </>
        )}

        {review.competitors.length > 0 && (
          <>
            <h3 style={H3}>Competitors the Package Names</h3>
            <div style={HINT}>A ticked one goes into this deal's market study as a rate survey dated today.</div>
            {review.competitors.map((c) => (
              <label key={c.id} style={{ display: 'flex', gap: 10, alignItems: 'flex-start', borderTop: '1px solid var(--line)', padding: '8px 0', cursor: locked ? 'default' : 'pointer' }}>
                <Tick checked={picks[c.id]} disabled={locked} label={`Keep ${c.name}`} onChange={(v) => setPick(c.id, v)} />
                <span style={{ minWidth: 0 }}>
                  <span style={{ ...BODY, fontWeight: 600 }}>{c.name}</span>
                  <span style={HINT}>{c.known ? ' - already tracked here; this adds a survey' : ' - new to this study'}</span>
                  <span style={{ ...HINT, display: 'block' }}>
                    {[c.distanceMiles ? `${count(c.distanceMiles, 1)} mi` : '', c.occupancyPct ? `${pts(c.occupancyPct, 0)} occupied` : '',
                      ...(c.rates || []).slice(0, 5).map((r) => `${r.label} ${money(r.rate)}`), c.special, c.source].filter(Boolean).join(' - ')}
                  </span>
                </span>
              </label>
            ))}
          </>
        )}

        {review.notes.length > 0 && (
          <>
            <h3 style={H3}>{who.ours ? 'Things to Know' : 'Things to Ask About'}</h3>
            <div style={HINT}>A ticked one is added to the deal's Open Questions.</div>
            {review.notes.map((x) => (
              <label key={x.id} style={{ display: 'flex', gap: 10, alignItems: 'flex-start', borderTop: '1px solid var(--line)', padding: '8px 0', cursor: locked ? 'default' : 'pointer', ...BODY }}>
                <Tick checked={picks[x.id]} disabled={locked} label="Keep this note" onChange={(v) => setPick(x.id, v)} />
                <span>{x.text}{x.source && <span style={HINT}> - {x.source}</span>}</span>
              </label>
            ))}
          </>
        )}
        {err && <div style={{ ...ERR, marginTop: 12 }} role="alert">{err}</div>}
      </div>
    </Modal>
  );
}
