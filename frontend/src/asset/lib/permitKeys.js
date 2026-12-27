// How a permit row's fields are found: the matrix has no fixed schema, so by their names.

/** The first value of a permit row whose key matches (permit rows have no fixed schema). */
export function permitValue(row, pattern) {
  const key = Object.keys(row || {}).find((k) => pattern.test(k));
  return key ? String(row[key] ?? '').trim() : '';
}
export const PERMIT_KEYS = {
  type: /^(permit\s*\/\s*approval(\s*type)?|permit type|type)$/i,
  number: /^permit\s*(no|number|#)\.?$/i,
  agency: /^(?!.*contact).*(jurisdiction|agency)/i,   // never "Agency Contact" (12/27/2026)
  status: /^(permit\s*)?status$/i,
  court: /ball in/i,
  expiration: /expir/i,
};
/** A permit status that means the permit is done - its expiration is history, not work. */
export const PERMIT_DONE = /clos|final|expir|void|withdr|cancel|revok|supersed|^n\/?a$|not\s*req|complete/i;
