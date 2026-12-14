// Passwords - Large Type (Neil, 12/11/2026, change 4 of
// https://claude.ai/artifact/3GVvLWvsR87pzy46Bzrz7s; Apple Passwords and
// 1Password have it). 32 of the company's logins have no website: a gate
// keypad, a recorder, a tablet - you type those by hand, and copy and paste
// does not help. The revealed password, one big character a box, each
// numbered, digits and symbols in their own color so 0 / O and l / 1 are
// never guessed. It shows only a password already revealed (the code step,
// logged) and closes with it: the reveal hides itself after 30 seconds or when
// the tab is left (useAutoHide). Escape or a click closes it sooner.
import { useEffect, useRef } from "react";
import { X } from "lucide-react";

const kindOf = (ch) => (/\d/.test(ch) ? "num" : /[A-Za-z]/.test(ch) ? "" : ch === " " ? "space" : "sym");

export default function LargeType({ text, name, onClose }) {
  const box = useRef(null);
  useEffect(() => { box.current?.focus({ preventScroll: true }); }, []);
  useEffect(() => {
    const onKey = (e) => { if (e.key === "Escape") { e.stopPropagation(); onClose(); } };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);
  return (
    <div className="cv-lt-overlay" onMouseDown={onClose}>
      <div className="cv-lt" role="dialog" aria-modal="true" aria-label={`${name} password in large type`} tabIndex={-1} ref={box} onMouseDown={(e) => e.stopPropagation()}>
        <button type="button" className="cv-lt-close" aria-label="Close" onClick={onClose}><X size={17} /></button>
        <div className="cv-lt-chars">
          {[...text].map((ch, i) => (
            <span key={i} className={`cv-lt-c${kindOf(ch) ? ` is-${kindOf(ch)}` : ""}`}>
              <b>{ch === " " ? "␣" : ch}</b><i>{i + 1}</i>
            </span>
          ))}
        </div>
        <p className="cv-lt-note">{name} - numbers in blue, symbols in red. Hides in 30 seconds.</p>
      </div>
    </div>
  );
}
