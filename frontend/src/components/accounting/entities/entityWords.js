// The words for an entity's legal record - the same keys as backend
// legal_entities.py (ENTITY_TYPES, TAX_CLASSES, MANAGEMENT, STATUSES).

// A company's types. A person and a married couple (Neil, 12/17/2026) are
// PERSON_TYPES - picked as "What It Is", never from this list.
export const ENTITY_TYPES = [
  ['llc_single', 'Single-Member LLC'], ['llc_multi', 'Multi-Member LLC'], ['lp', 'Limited Partnership'],
  ['gp', 'General Partnership'], ['c_corp', 'C Corporation'], ['s_corp', 'S Corporation'], ['trust', 'Trust'], ['other', 'Other'],
];
export const PERSON_TYPES = [['individual', 'Individual'], ['joint', 'Married Couple']];
export const isPerson = (t) => t === 'individual' || t === 'joint';
export const TAX_CLASSES = [
  ['disregarded', 'Disregarded Entity'], ['partnership', 'Partnership'], ['s_corp', 'S Corporation'], ['c_corp', 'C Corporation'], ['trust', 'Trust'],
];
export const MANAGEMENT = [['member', 'Member-Managed'], ['manager', 'Manager-Managed'], ['board', 'Board of Directors'], ['trustee', 'Trustee']];
export const STATUSES = [['active', 'Active'], ['inactive', 'Inactive'], ['dissolved', 'Dissolved'], ['sold', 'Sold']];

// Words that only a company's name carries. A name with none of them, made of
// two to four plain words, reads as a person ("Vani Kadakia"), and two first
// names joined by "&" before one family name as a married couple ("Neil &
// Archana Kadakia"). A SUGGESTION only - a person ticks it before anything is saved.
const COMPANY_WORDS = /\b(llc|l\.?l\.?c|inc|incorporated|corp|corporation|co|company|lp|l\.?p|llp|gp|ltd|limited|pvt|private|plc|trust|fund|partners|partnership|holdings|group|capital|investments?|inv\d*|properties|services?|management|consulting|real estate|bank|md|dds|pc|pa|associates|foundation|ventures|enterprises?|global)\b/i;

export function lookLikePerson(name) {
  const n = String(name || '').replace(/\.\s*$/, '').trim();
  if (!n || /\d/.test(n) || COMPANY_WORDS.test(n) || /[(),/]/.test(n)) return '';
  const couple = /^([A-Z][a-z'-]+)\s*(?:&|and)\s*([A-Z][a-z'-]+)\s+([A-Z][A-Za-z'-]+(?:\s+[A-Z][A-Za-z'-]+)?)$/.exec(n);
  if (couple) return 'joint';
  const words = n.split(/\s+/);
  if (words.length >= 2 && words.length <= 4 && words.every((w) => /^[A-Z][a-z'-]+$|^[A-Z]\.$/.test(w))) return 'individual';
  return '';
}

/** "Neil & Archana Kadakia" -> ["Neil Kadakia", "Archana Kadakia"]; an individual -> [its name]. */
export function peopleOf(name, type) {
  const n = String(name || '').replace(/\.\s*$/, '').trim();
  if (type !== 'joint') return n ? [n] : [];
  const m = /^(.+?)\s*(?:&|and)\s*(\S+)\s+(.+)$/.exec(n);
  return m ? [`${m[1]} ${m[3]}`, `${m[2]} ${m[3]}`] : [n];
}

// A state's name for a sentence. IN is left as typed: the form offers it for
// both Indiana and India.
const STATE_NAMES = {
  AL: 'Alabama',
  AK: 'Alaska',
  AZ: 'Arizona',
  AR: 'Arkansas',
  CA: 'California',
  CO: 'Colorado',
  CT: 'Connecticut',
  DE: 'Delaware',
  DC: 'District of Columbia',
  FL: 'Florida',
  GA: 'Georgia',
  HI: 'Hawaii',
  ID: 'Idaho',
  IL: 'Illinois',
  IA: 'Iowa',
  KS: 'Kansas',
  KY: 'Kentucky',
  LA: 'Louisiana',
  ME: 'Maine',
  MD: 'Maryland',
  MA: 'Massachusetts',
  MI: 'Michigan',
  MN: 'Minnesota',
  MS: 'Mississippi',
  MO: 'Missouri',
  MT: 'Montana',
  NE: 'Nebraska',
  NV: 'Nevada',
  NH: 'New Hampshire',
  NJ: 'New Jersey',
  NM: 'New Mexico',
  NY: 'New York',
  NC: 'North Carolina',
  ND: 'North Dakota',
  OH: 'Ohio',
  OK: 'Oklahoma',
  OR: 'Oregon',
  PA: 'Pennsylvania',
  RI: 'Rhode Island',
  SC: 'South Carolina',
  SD: 'South Dakota',
  TN: 'Tennessee',
  TX: 'Texas',
  UT: 'Utah',
  VT: 'Vermont',
  VA: 'Virginia',
  WA: 'Washington',
  WV: 'West Virginia',
  WI: 'Wisconsin',
  WY: 'Wyoming',
  PR: 'Puerto Rico',
};
export const stateName = (code) => STATE_NAMES[code] || code || '';
