// Finance > Underwriting (Neil, 12/08/2026): deal analysis for self storage,
// RV and boat storage and whatever else earns on the same property, with
// construction and phase planning. The module lives in src/underwriting.
import UnderwritingApp from '../underwriting/UnderwritingApp';

export default function Underwriting({ activeSub, onSubChange }) {
  return <UnderwritingApp activeSub={activeSub} onSubChange={onSubChange} />;
}
