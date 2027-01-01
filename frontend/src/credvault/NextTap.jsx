// Passwords - one more tap (phone review, 01/01/2027). An iPhone takes a copy,
// and opens a tab, only from the tap itself: after the code step, or a slow
// answer, it refuses both. It used to say "Password copied" all the same, and
// the username went into the password box. This card offers the step that is
// left - Tap to Copy, or Open the site - and never shows the password. It goes
// by itself when the 30 seconds a copied password gets are up.
import { useEffect, useRef } from "react";
import { X, Copy, ExternalLink } from "lucide-react";
import { copyText } from "../lib/copyText";

const KEEP_MS = 30000;

/** `next`: { words, text, onCopied } to copy, or { words, url, site, onOpen } to open. */
export default function NextTap({ next, onDone, onRefused }) {
  const done = useRef(onDone);
  useEffect(() => { done.current = onDone; });
  useEffect(() => {
    const t = setTimeout(() => done.current(), KEEP_MS);
    return () => clearTimeout(t);
  }, [next]);
  async function copy() {
    const ok = await copyText(next.text);
    onDone();
    if (ok) next.onCopied?.(); else onRefused();
  }
  return (
    <div className="cv-signin" role="alertdialog" aria-label={next.url ? "Open the site" : "Tap to copy"} data-next-tap="">
      <div className="cv-signin-step" style={{ padding: "12px 12px 12px 16px" }}>
        <span className="cv-signin-words">{next.words}</span>
        {next.url
          ? <a href={next.url} target="_blank" rel="noopener noreferrer" className="primary-btn cv-signin-btn" style={{ textDecoration: "none" }} onClick={() => { next.onOpen?.(); onDone(); }}><ExternalLink size={14} aria-hidden="true" /> Open {next.site || "the Site"}</a>
          : <button type="button" className="primary-btn cv-signin-btn" onClick={copy}><Copy size={14} aria-hidden="true" /> Tap to Copy</button>}
        <button type="button" className="cv-iconbtn" aria-label="Close" onClick={onDone}><X size={15} /></button>
      </div>
    </div>
  );
}
