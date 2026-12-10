// Number formats for the Finance Dashboard. Amounts are stored in USD; an
// INR entity shows rupees at the configured rate ("₹" and Indian grouping).
/** USD -> INR display rate. Overridable from the dashboard context. */
export const FX_INR_DEFAULT = 83.4;
export function money(v, opt = {}) {
    const inr = opt.currency === "INR";
    const x = inr ? v * (opt.fx ?? FX_INR_DEFAULT) : v;
    const a = Math.abs(x);
    let s;
    if (opt.compact) {
        if (inr && a >= 1e7)
            s = `${(a / 1e7).toFixed(2)} Cr`;
        else if (a >= 1e6)
            s = `${(a / 1e6).toFixed(2)}M`;
        else if (a >= 1e3)
            s = `${(a / 1e3).toFixed(a >= 1e5 ? 0 : 1)}K`;
        else
            s = a.toFixed(0);
    }
    else {
        s = a.toLocaleString(inr ? "en-IN" : "en-US", {
            minimumFractionDigits: opt.cents ? 2 : 0,
            maximumFractionDigits: opt.cents ? 2 : 0,
        });
    }
    // The sign follows what is shown: -0.30 with no cents reads "$0", never "-$0".
    const neg = x < 0 && /[1-9]/.test(s);
    s = (inr ? "₹" : "$") + s;
    if (neg)
        return opt.paren ? `(${s})` : `-${s}`;
    return s;
}
/** toFixed without a minus on a figure that rounds to zero: -0.004 -> "0.00", never "-0.00". */
export function fixed(v, digits = 0) {
    const s = v.toFixed(digits);
    return /^-0(\.0+)?$/.test(s) ? s.slice(1) : s;
}
/** "+12.3%" / "-4.0%"; a change that rounds to zero is "0.0%", never "-0.0%" or "+0.0%". */
export function pct(v) {
    if (!Number.isFinite(v))
        return "-";
    const s = fixed(Math.abs(v * 100), 1);
    if (!/[1-9]/.test(s))
        return `${s}%`;
    return `${v > 0 ? "+" : "-"}${s}%`;
}
/** "12.3%" (no plus sign); a share that rounds to zero is "0%", never "-0%". */
export function pctTxt(v, digits = 1) {
    if (!Number.isFinite(v))
        return "-";
    return `${fixed(v * 100, digits)}%`;
}
/** Relative change; null when there is no base to compare against. */
export function change(now, prev) {
    if (!prev || !Number.isFinite(prev))
        return null;
    return (now - prev) / Math.abs(prev);
}
export const sum = (xs) => xs.reduce((t, x) => t + (x || 0), 0);
