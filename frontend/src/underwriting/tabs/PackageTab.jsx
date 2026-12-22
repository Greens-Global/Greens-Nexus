// Package: the whole deal as one document to read, argue with and send. The
// page is the document itself; what is on screen is what the PDF and the
// Excel file carry, for the scenario that is open.
import { useEffect, useMemo, useState } from 'react';
import { FileSpreadsheet, FileText } from 'lucide-react';
import { api, saveBlob } from '../../api';
import { PACKAGE_SECTIONS } from '../engine/defaults';
import { buildPackage, packageExtras } from '../package/build';
import { DataTable, Lines } from '../ui';
import { HINT, TONE, problemOf } from '../lib';
import { useMarketRates } from '../../lib/marketRates';
import { Figure } from '../charts';

function Block({ b }) {
  if (b.type === 'p') return <p>{b.text}</p>;
  if (b.type === 'verdict') {
    return (
      <div style={{ margin: '4px 0 10px' }}>
        <div style={{ fontSize: 'var(--fs-page)', fontWeight: 700, color: TONE[b.tone] || TONE.ink, letterSpacing: '-0.01em' }}>{b.text}</div>
        {b.line && <div style={{ ...HINT, fontSize: 'var(--fs-body)' }}>{b.line}</div>}
      </div>
    );
  }
  if (b.type === 'h') return <h3 style={{ fontSize: 'var(--fs-title)', fontWeight: 700, margin: '20px 0 4px' }}>{b.text}</h3>;
  if (b.type === 'lines') return <Lines rows={b.rows} style={{ maxWidth: 520 }} />;
  if (b.type === 'list') {
    return (
      <ul style={{ listStyle: b.items.some((i) => i.done !== undefined) ? 'none' : undefined, marginLeft: b.items.some((i) => i.done !== undefined) ? 0 : undefined }}>
        {b.items.map((it, i) => (
          <li key={i} style={it.done ? { color: 'var(--muted)', textDecoration: 'line-through' } : undefined}>
            {it.done !== undefined && <input type="checkbox" checked={it.done} readOnly disabled aria-label={it.done ? 'Have it' : 'Still open'} style={{ marginRight: 8 }} />}{it.text}
          </li>
        ))}
      </ul>
    );
  }
  if (b.type === 'chart') return <Figure title={b.title} spec={b.spec} note={b.note} maxWidth={760} style={{ margin: '16px 0 12px' }} />;
  if (b.type === 'table') {
    return (
      <>
        <DataTable head={b.head} align={b.align} rows={b.rows.map((r) => (r.gap ? { cells: Array.from({ length: b.head.length }, () => ''), quiet: true } : r))} />
        {b.note && <div style={{ ...HINT, marginBottom: 6 }}>{b.note}</div>}
      </>
    );
  }
  return null;
}

export default function PackageTab({ deal, model, result, scenarios, update, toastOk, toastErr }) {
  const [extras, setExtras] = useState(null);
  const [busy, setBusy] = useState('');
  const scenario = scenarios.find((s) => s.isOpen);
  // The study the run read, so a market rule is judged in every year of When to Sell as it is on screen.
  const study = result.market?.market || null;
  const rates = useMarketRates();
  // The sensitivity pages are the model run again many times: a beat after the numbers settle.
  useEffect(() => {
    let live = true;
    const t = setTimeout(() => { const e = packageExtras(model, study, rates); if (live) setExtras(e); }, 250);
    return () => { live = false; clearTimeout(t); };
  }, [model, study, rates]);
  // What was received on the deal, for the Packages Received section. A read that fails leaves the section out.
  const [received, setReceived] = useState(null);
  useEffect(() => {
    let live = true;
    api.uwPackages(deal.id).then((d) => { if (live) setReceived(d.packages || []); }).catch(() => { /* the section is simply left out */ });
    return () => { live = false; };
  }, [deal.id]);
  const pkg = useMemo(() => buildPackage({ deal, scenario, model, result, extras, received, today: new Date().toISOString() }), [deal, scenario, model, result, extras, received]);
  const hidden = model.package.hidden;
  const toggle = (key) => update((m) => { m.package.hidden = m.package.hidden.includes(key) ? m.package.hidden.filter((k) => k !== key) : [...m.package.hidden, key]; });

  const download = async (kind) => {
    setBusy(kind);
    try {
      const { packageFileName, packagePdf } = await import('../package/pdf');
      if (kind === 'pdf') {
        const full = buildPackage({ deal, scenario, model, result, extras: extras || packageExtras(model, study, rates), received, today: new Date().toISOString() });
        const bytes = await packagePdf(full);
        saveBlob(new Blob([bytes], { type: 'application/pdf' }), packageFileName(deal.name, 'pdf'));
      } else {
        const { packageXlsx } = await import('../package/xlsx');
        const bytes = await packageXlsx({ deal, scenario, model, result, received });
        saveBlob(new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), packageFileName(deal.name, 'xlsx'));
      }
      toastOk?.(kind === 'pdf' ? 'Package downloaded' : 'Workbook downloaded');
    } catch (e) { toastErr?.(problemOf(e, 'The file could not be made. Try again.')); }
    finally { setBusy(''); }
  };

  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 820px) 260px', gap: 64, alignItems: 'start' }} className="uw-package">
      <div className="uw-paper" data-testid="uw-package">
        <div style={{ fontSize: 'var(--fs-figure)', fontWeight: 700, letterSpacing: '-0.02em', lineHeight: 1.15 }}>{pkg.title}</div>
        {pkg.subtitle && <div style={{ ...HINT, fontSize: 'var(--fs-read)', marginTop: 4 }}>{pkg.subtitle}</div>}
        {pkg.stamp && <div style={{ ...HINT, marginTop: 2 }}>{pkg.stamp}</div>}
        {pkg.sections.map((s) => (
          <section key={s.key} style={s.wide ? { maxWidth: 'none' } : undefined}>
            <h2>{s.title}</h2>
            {s.blocks.map((b, i) => <Block key={i} b={b} />)}
          </section>
        ))}
        {pkg.sections.length === 0 && <p style={{ color: 'var(--muted)' }}>Every section is turned off.</p>}
        <div style={{ ...HINT, borderTop: '1px solid var(--line)', marginTop: 30, paddingTop: 10 }}>{pkg.disclaimer}</div>
      </div>

      <aside style={{ position: 'sticky', top: 'var(--uw-top)' }}>
        <div style={{ display: 'grid', gap: 8 }}>
          <button type="button" className="primary-btn" disabled={!!busy} onClick={() => download('pdf')} data-testid="uw-pdf">
            <FileText size={15} aria-hidden="true" />{busy === 'pdf' ? 'Making the PDF...' : 'Download PDF'}
          </button>
          <button type="button" className="secondary-btn" disabled={!!busy} onClick={() => download('xlsx')} data-testid="uw-xlsx">
            <FileSpreadsheet size={15} aria-hidden="true" />{busy === 'xlsx' ? 'Making the Workbook...' : 'Download Excel'}
          </button>
        </div>
        <div style={{ ...HINT, margin: '8px 0 18px' }}>
          Both carry the scenario on screen{scenario ? `, ${scenario.name}` : ''}. The Excel file adds the cash flow month by month.
        </div>
        <div style={{ fontSize: 'var(--fs-body)', fontWeight: 700, marginBottom: 4 }}>In the Package</div>
        {PACKAGE_SECTIONS.map((s) => {
          const empty = !hidden.includes(s.key) && !pkg.sections.some((x) => x.key === s.key);
          return (
            <label key={s.key} style={{ display: 'flex', gap: 8, alignItems: 'baseline', borderTop: '1px solid var(--line)', padding: '7px 0', fontSize: 'var(--fs-body)' }}>
              <input type="checkbox" checked={!hidden.includes(s.key)} onChange={() => toggle(s.key)} />
              <span>{s.label}{empty && <span style={{ ...HINT, display: 'block' }}>Nothing to show yet</span>}</span>
            </label>
          );
        })}
      </aside>
    </div>
  );
}
