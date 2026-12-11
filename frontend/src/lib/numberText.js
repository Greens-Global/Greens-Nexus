// A figure's sign follows the digits that are SHOWN (Neil, 12/10/2026: a
// -0.24% refund share read "-0%" on the Accounting Dashboard). A value that
// rounds to zero at the places shown is written without a sign - "0%",
// "0.0 pts", "$0.00", never "-0%" or "+0.0%". toFixed and toLocaleString keep
// the minus of a tiny negative (and of float dust like -5e-17), so every
// display that writes its own sign or calls toFixed on a figure that can be
// negative goes through these. The Accounting Dashboard's compiled model has
// the same rule in its own money.js (pct / pctTxt / money / fixed).

/** True when the written figure has no digit other than 0 ("0", "0.00", "$0"). */
export const showsZero = (text) => !/[1-9]/.test(String(text));

/** A formatted figure without its minus when it reads zero: "-$0.00" -> "$0.00", "-0%" -> "0%". */
export const noMinusZero = (text) => (/^[-\u2212]/.test(text) && showsZero(text) ? text.slice(1) : text);

/** toFixed without a minus on a figure that rounds to zero: fixed(-0.04, 1) = "0.0". */
export const fixed = (v, digits = 0) => noMinusZero(Number(v).toFixed(digits));

/** "-" when v is negative and its written form is not zero, else "". */
export const minus = (v, text) => (v < 0 && !showsZero(text) ? '-' : '');

/** "+" / "-" / "" for v as written at `digits` places: signOf(-0.004, 2) = "". */
export function signOf(v, digits = 0) {
  if (showsZero(Math.abs(v).toFixed(digits))) return '';
  return v > 0 ? '+' : '-';
}

/** "+1.2" / "-1.2" / "0.0" - a change with its sign, none on a zero. */
export const signedFixed = (v, digits = 0) => `${signOf(v, digits)}${Math.abs(v).toFixed(digits)}`;
