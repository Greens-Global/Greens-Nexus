// Accounting > Tax Returns: which line of a form each GL account goes on
// (Neil, 12/22/2026: "as easy as plug these numbers into these lines").
//
// ONE table, by account NUMBER, built from the workpapers behind the filed
// 2025 returns (Greens Austin, Greens Global) and checked against the other
// filed ones - never a guess from an account's name (the drafts of 10/27 and
// 11/19 did that and put the 401(k) match under charitable contributions).
// A line saved in Nexus for an entity wins, then one saved for every entity,
// then this table; an account none of them names is listed as not placed and
// waits for a person - it is never dropped and never guessed.
//
// Each group: [the accounts, { r: a partnership whose income is rent (Form
// 8825), b: a partnership's own business (Form 1065 page 1), s: Form 1120-S,
// c: Form 1120, e: a single-member LLC (the owner's Schedule E) }].
const G = [
  ['40001 40007 40101 40102 40105 40108 40109 40110 40111 41101', { r: 'r2a', b: 'p1a', s: 's1a', c: 'c1a', e: 'e3' }],
  ['40103 40104 40106 40107', { r: 'r2b', b: 'p1a', s: 's1a', c: 'c1a', e: 'e3' }],
  ['40002 40003 40004 40005 40006 40201 40202 40203 40204 40205 40206 40208 40209 40210 40211 40212 40213 40214', { r: 'p1a', b: 'p1a', s: 's1a', c: 'c1a', e: 'eo' }],
  ['50101 50201 50202 50301 50302 50303 50304 50305 50401 50501 50601 50602 50603', { r: 'r17', b: 'p2', s: 's2', c: 'c2', e: 'e19' }],
  ['61101 61102 61103 61104 61105 61106 61107 61108 61109 61110 61111 61112', { r: 'r9', b: 'p21', s: 's20', c: 'c26', e: 'e10' }],
  ['61505', { r: 'r9', b: 'p21', s: 's20', c: 'c26', e: 'e11' }],
  ['61401', { r: 'r17', b: 'p21', s: 's20', c: 'c26', e: 'e11' }],
  ['61201 61506', { r: 'r3', b: 'p21', s: 's16', c: 'c22', e: 'e5' }],
  ['61202', { r: 'r6', b: 'p21', s: 's20', c: 'c26', e: 'e8' }],
  ['61301 61501 61502 61503 61507 61508 61601 61602 61603 61801 61802 61803 61804 61805 61806 62301 62602 62701 62702 62703 62704 62705 62801 62915 63304 63401 63503 63504 63506 69103 69104 71701', { r: 'r17', b: 'p21', s: 's20', c: 'c26', e: 'e19' }],
  ['61701 62201 62202 91201 91202 91203 91301 91302 91303 91304', { r: 'r10', b: 'p14', s: 's12', c: 'c17', e: 'e16' }],
  ['61901 61912', { r: 'r17', b: 'p18', s: 's17', c: 'c23', e: 'e19' }],
  ['61902 61911', { r: 'r17', b: 'p19', s: 's18', c: 'c24', e: 'e19' }],
  ['61903 62503 62511', { r: 'r7', b: 'p19', s: 's18', c: 'c24', e: 'e9' }],
  ['61904', { r: 'r13', b: 'p9', s: 's7', c: 'c12', e: 'e19' }],
  ['61905 61906 61907 61908 61909 61910', { r: 'r13', b: 'p9', s: 's8', c: 'c13', e: 'e19' }],
  ['62101 62102 62103 62104 62105 62106', { r: 'r13', b: 'p14', s: 's12', c: 'c17', e: 'e16' }],
  ['62107', { r: 'r13', b: 'p21', s: 's20', c: 'c26', e: 'e19' }],
  ['62401', { r: 'r17', b: 'p13', s: 's11', c: 'c16', e: 'e19' }],
  ['61504 62501 62502 62504 62505 62506 62507 62508 62509 62510 62512 62513 62514 62515 62516 62517', { r: 'r7', b: 'p21', s: 's20', c: 'c26', e: 'e9' }],
  ['62601', { r: 'r8', b: 'p15', s: 's13', c: 'c18', e: 'e12' }],
  ['62901 62902 62903 62904 62905 62906 62907 62908 62909 62910 62911 62912 62913 62914 62916', { r: 'r12', b: 'p21', s: 's20', c: 'c26', e: 'e17' }],
  ['63101 63102 63103 63104 63105 63106 63107 63108 63109 63110 63111 63112 63113 63114 63115 63116 63117', { r: 'r11', b: 'p11', s: 's9', c: 'c14', e: 'e14' }],
  ['63201 63202 63203 63204 63205 63301 63302 63303', { r: 'r4', b: 'p21', s: 's20', c: 'c26', e: 'e6' }],
  ['63502', { r: 'r17', b: 'p12', s: 's10', c: 'c15', e: 'e19' }],
  // Amortization is a business deduction on the returns as filed, rent or not.
  ['69101', { r: 'p21', b: 'p21', s: 's20', c: 'c26', e: 'e19' }],
  ['69102', { r: 'r14', b: 'p16a', s: 's14', c: 'c20', e: 'e18' }],
  ['71301', { r: 'k13a', b: 'k13a', s: 'k12a', c: 'c19', e: 'ex' }],
  // On the books, never on the return: Schedule M-1.
  ['63505 69105 69106 72207 91101 91102', { r: 'm4', b: 'm4', s: 'm3', c: 'm2', e: 'ex' }],
  ['81110 81111 81112 81113 81118 81121 81127 81128 81129', { r: 'k18b', b: 'k18b', s: 'k16b', c: 'm7', e: 'ex' }],
  ['81101 81105 81107 81108 81117 81133', { r: 'p7', b: 'p7', s: 's5', c: 'c10', e: 'eo' }],
  ['81102 81119', { r: 'k6a', b: 'k6a', s: 'k5a', c: 'c4', e: 'eo' }],
  ['81103', { r: 'k9a', b: 'k9a', s: 'k8a', c: 'c8', e: 'eo' }],
  ['81104', { r: 'k5', b: 'k5', s: 'k4', c: 'c5', e: 'ei' }],
  ['81109', { r: 'k8', b: 'k8', s: 'k7', c: 'c8', e: 'eo' }],
  ['81120', { r: 'r21', b: 'k10', s: 'k9', c: 'c9', e: 'eo' }],
  ['81132', { r: 'r21', b: 'p6', s: 's4', c: 'c9', e: 'eo' }],
  // What other entities passed through (their K-1s).
  ['72101 72201', { r: 'p4', b: 'p4', s: 's5', c: 'c10', e: 'eo' }],
  ['72102 72202', { r: 'k6a', b: 'k6a', s: 'k5a', c: 'c4', e: 'eo' }],
  ['72103 72203', { r: 'k10', b: 'k10', s: 'k9', c: 'c9', e: 'eo' }],
  ['72104 72204', { r: 'k9a', b: 'k9a', s: 'k8a', c: 'c8', e: 'eo' }],
  ['72105 72205', { r: 'k5', b: 'k5', s: 'k4', c: 'c5', e: 'ei' }],
  ['72106 72206', { r: 'r22a', b: 'r22a', s: 'k2', c: 'c10', e: 'eo' }],
];
export const GREENS_MAP = new Map(G.flatMap(([codes, to]) => codes.split(' ').map((code) => [code, to])));
/** Business meals: half is not deductible (section 274(n)). The other half shows on Schedule M-1. */
export const HALF = new Set(['62801', '63304']);
/** Entries still waiting for an account ("? Ask My Accountant"): on no line until they have one. */
export const ASK_ACCOUNT = '63501';

/** The column of the table a return reads: 'r' | 'b' | 's' | 'c' | 'e'. */
export const mapKey = (form, activity = '') => (form === 'form_1120s' ? 's' : form === 'form_1120' ? 'c' : form === 'ca_568' ? 'e' : activity === 'business' ? 'b' : 'r');

// The balance sheet goes by the chart's own number ranges.
const BS = {
  p: { cash: 'l1', ar: 'l2a', current: 'l6', fixed: 'l9a', ad: 'l9b', land: 'l11', intangible: 'l12a', aa: 'l12b', other: 'l13', ap: 'l15', payable: 'l17', loans: 'l19b', capital: 'l21', earned: 'l21' },
  s: { cash: 'l1', ar: 'l2a', current: 'l6', fixed: 'l10a', ad: 'l10b', land: 'l12', intangible: 'l13a', aa: 'l13b', other: 'l14', ap: 'l16', payable: 'l18', loans: 'l20', capital: 'l23', earned: 'l24' },
  c: { cash: 'l1', ar: 'l2a', current: 'l6', fixed: 'l10a', ad: 'l10b', land: 'l12', intangible: 'l13a', aa: 'l13b', other: 'l14', ap: 'l16', payable: 'l18', loans: 'l20', capital: 'l23', earned: 'l25' },
};
/** The Schedule L line of one balance sheet account. */
export function balanceLine(form, { code = '', title = '', section = '' }) {
  const to = BS[form === 'form_1120s' ? 's' : form === 'form_1120' ? 'c' : 'p'];
  const n = String(code).slice(0, 2);
  if (section === 'asset') {
    if (n === '11' || /^1200[0-4]/.test(code)) return to.cash;
    if (code === '13000') return to.ar;
    if (n === '14') return /prepaid|sales tax/i.test(title) ? to.current : to.other;
    if (n === '16') return /land/i.test(title) && !/improvement/i.test(title) ? to.land : to.fixed;
    if (n === '17') return to.ad;
    if (n === '18') return /\((AA|AD)\)|amorti/i.test(title) || /^18[5-9]/.test(code) ? to.aa : to.intangible;
    return to.other;
  }
  if (section === 'liability') return /^2100/.test(code) ? to.ap : ['25', '26', '27'].includes(n) ? to.loans : to.payable;
  return !code || n === '34' || n === '35' ? to.earned : to.capital;
}
