// PROTOTYPE for the proposal - Demo Deal: one filled-in example of each kind
// of deal. Adding is not wired yet.
import { Modal } from '../tasks/components';
import Drawing from '../kb/components/drawings';
import { FS } from '../lib/typeScale';
import { DEAL_KINDS } from './engine/defaults';
import { KindMark, kindLook } from './marks';
import { BODY, HINT } from './lib';

export const DEMOS = [
  { kind: 'acquisition', name: 'Riverbend Self Storage', where: 'Boise, ID', drawing: 'building-drive-up',
    line: 'A 612-unit facility renting under the street: a senior loan, a ten-year hold, six competitors surveyed and three recent sales.' },
  { kind: 'development', name: 'Desert Sky RV and Boat', where: 'Surprise, AZ', drawing: 'space-covered',
    line: 'Land and two phases of open, covered and enclosed spaces - the second starts when the first is 80% full - on a construction loan with a take-out.' },
  { kind: 'expansion', name: 'Lakeside Storage, Phase 2', where: "Coeur d'Alene, ID", drawing: 'building-multi-story',
    line: 'A climate-controlled building on the spare acre of a facility we own, leased up over 30 months beside the existing units.' },
  { kind: 'conversion', name: 'Northgate Conversion', where: 'Columbus, OH', drawing: 'unit-interior',
    line: 'A vacant 98,000 sq ft store turned into climate storage: the conversion budget, a lease-up from empty and a refinance at stabilization.' },
  { kind: 'refinance', name: 'Pine Hollow Storage', where: 'Ocala, FL', drawing: 'facility-gate',
    line: 'One of ours, looked at again: keep it, refinance it or sell it - with When to Sell and a downside scenario.' },
];

export default function DemoSheet({ onClose }) {
  const footer = (close) => (
    <>
      <button type="button" className="secondary-btn" onClick={() => close()}>Close</button>
      <button type="button" className="primary-btn">Add All Five</button>
    </>
  );
  return (
    <Modal title="Demo Deals" onClose={onClose} footer={footer}>
      <div className="nx-cascade">
        <div style={{ ...BODY, fontSize: FS.read, marginBottom: 4 }}>
          A filled-in example of each kind of deal - a working model, a market study, key dates and a second scenario - to explore and change.
        </div>
        <div style={{ ...HINT, marginBottom: 10 }}>
          Every name and figure is made up. A demo is marked Demo on the list, and Remove Demo Deals under ... moves them all to the Trash.
        </div>
        {DEMOS.map((x) => {
          const kind = DEAL_KINDS.find((k) => k.key === x.kind);
          return (
            <div key={x.kind} className="uw-demo-row uw-draw" style={{ '--uw-hue': kindLook(x.kind).hue }}>
              <Drawing name={x.drawing} title={kind.label} />
              <div style={{ minWidth: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <KindMark kind={x.kind} size={22} />
                  <span style={{ ...BODY, fontWeight: 700 }}>{kind.label}</span>
                </div>
                <div style={{ ...BODY, marginTop: 4 }}>{x.name} <span style={{ color: 'var(--muted)' }}>- {x.where}</span></div>
                <div style={{ ...HINT, marginTop: 2, maxWidth: 560 }}>{x.line}</div>
              </div>
              <button type="button" className="secondary-btn">Add Demo</button>
            </div>
          );
        })}
      </div>
    </Modal>
  );
}
