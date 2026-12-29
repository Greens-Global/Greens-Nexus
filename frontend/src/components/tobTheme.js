// Version B world for the Time module (11/03/2026 exploration): the .tob
// scope carries its own palette and remaps the house variables inside it,
// so every component rendered under it inherits the world. Injected once
// by TimeAdmin; TimeOffDesk only uses the class names.
export const TOB_CSS = `
.tob { --tob-ink:#16242e; --tob-dim:#5b6b74; --tob-faint:#8fa0a8; --tob-line:#e3e8e6; --tob-paper:#f7faf8;
  --tob-card:#ffffff; --tob-accent:#1f7a43; --tob-wash:#e9f4ec; --tob-red:#b3261e; --tob-amber:#9a6700;
  color: var(--tob-ink); }
/* The sections that reuse existing components (Calendar, Balances,
   Delegations, History) inherit this world through the house variables:
   remapped inside .tob only, so one palette runs through every section. */
/* Payroll's person panel joins the world: a flat rail against a hairline,
   not a floating box (the Time Off rail is the pattern). */
.tob .pr-sidebar { border: none !important; border-right: 1px solid var(--tob-line) !important;
  border-radius: 0 !important; background: transparent !important; box-shadow: none !important; }
.tob { --card: var(--tob-card); --ink: var(--tob-ink); --muted: var(--tob-dim); --line: var(--tob-line);
  --mist: var(--tob-paper); --wk-line: var(--tob-line); --wk-line2: var(--tob-line); --wk-brand: var(--tob-accent);
  --wk-brand-tint: var(--tob-wash); --wk-hover: var(--tob-paper); --wk-dim: var(--tob-dim);
  --wk-faint: var(--tob-faint); --wk-ink: var(--tob-ink); --wk-card: var(--tob-card); --wk-shadow: none; }
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) .tob {
  --tob-ink:#e8efea; --tob-dim:#9db0a6; --tob-faint:#6d8077; --tob-line:#27332d; --tob-paper:#121a16;
  --tob-card:#182219; --tob-accent:#4cc27e; --tob-wash:#1b3326; --tob-red:#ff8a80; --tob-amber:#e2b93b; } }
.tob-shell { display:block; }
/* The desk's pages (Requests, Calendar, Balances ...) are ONE switch on its
   first line, the segmented one the rest of People uses (round 4, Neil
   12/28/2026) - not a third menu down the side with a colored bar on the lit
   item. No icons; a count is a plain number, red because it waits on you. */
.tob-rail { display:inline-flex; flex-direction:row; gap:2px; padding:3px; margin:0 0 14px; max-width:100%; overflow-x:auto;
  border-radius:10px; background:var(--wk-hover, rgba(0,0,0,.04)); border:1px solid var(--tob-line); }
.tob-rail button { display:inline-flex; align-items:center; gap:6px; padding:6px 12px; border:none; cursor:pointer; white-space:nowrap;
  background:none; border-radius:7px; font: 600 13px/1.3 inherit; font-family:inherit; color:var(--tob-dim);
  transition: background .14s ease-out, color .14s ease-out; }
.tob-rail button[aria-selected="true"] { background:var(--tob-card); color:var(--tob-ink); box-shadow:0 1px 2px rgba(0,0,0,.08); }
.tob-rail .tob-n { font-size:13px; font-weight:700; color:var(--tob-red); font-variant-numeric:tabular-nums; }
.tob-head h2 { margin:0; font-size:24px; font-weight:700; letter-spacing:-0.015em; }
.tob-head p { margin:3px 0 0; font-size:13px; color:var(--tob-dim); }
.tob-queue { background:var(--tob-card); border:1px solid var(--tob-line); border-radius:14px; margin-top:16px; overflow:hidden; }
.tob-q-head { display:flex; align-items:baseline; gap:8px; padding:12px 18px 8px; }
.tob-q-head b { font-size:13px; font-weight:700; }
.tob-q-head span { font-size:12px; color:var(--tob-dim); }
.tob-q-row { display:flex; align-items:center; gap:12px; padding:11px 18px; border-top:1px solid var(--tob-line);
  animation: tobIn .32s cubic-bezier(.2,.7,.3,1) backwards; }
.tob-q-row.tob-out { opacity:0; transform:translateX(14px); transition: opacity .18s ease-out, transform .18s ease-out; }
.tob-ledger { background:var(--tob-card); border:1px solid var(--tob-line); border-radius:14px; margin-top:14px;
  overflow:auto; max-height:56vh; overscroll-behavior:contain; }
.tob-grid { display:grid; grid-template-columns: 190px 105px 1fr 64px 150px 120px; gap:10px; min-width:760px;
  padding:9px 18px; align-items:center; }
.tob-ledger .tob-grid + .tob-grid { border-top:1px solid var(--tob-line); }
.tob-lhead { position:sticky; top:0; z-index:1; background:var(--tob-card); box-shadow:0 1px 0 var(--tob-line);
  font-size:12px; font-weight:600; color:var(--tob-faint); letter-spacing:.01em; }
.tob-dot { display:inline-block; width:7px; height:7px; border-radius:99px; margin-right:6px; vertical-align:1px; }
.tob-chip { padding:5px 12px; border-radius:8px; border:1px solid transparent; background:none; cursor:pointer;
  font:600 13px/1.3 inherit; font-family:inherit; color:var(--tob-dim); transition: background .14s ease-out, color .14s ease-out; }
.tob-chip[aria-pressed="true"] { background:var(--tob-ink); color:var(--tob-paper); font-weight:700; }
.tob-ok { background:var(--tob-accent); color:#fff; border:none; border-radius:9px; padding:6px 14px; cursor:pointer;
  font:700 13px/1.4 inherit; font-family:inherit; display:inline-flex; align-items:center; gap:5px;
  transition: filter .14s ease-out, transform .1s ease-out; }
.tob-no { background:none; border:1px solid var(--tob-line); border-radius:9px; padding:6px 12px; cursor:pointer;
  font:600 13px/1.4 inherit; font-family:inherit; color:var(--tob-red); display:inline-flex; align-items:center; gap:5px;
  transition: border-color .14s ease-out; }
.tob input, .tob select { font-family:inherit; }
.tob-in { border:1px solid var(--tob-line); background:var(--tob-card); color:var(--tob-ink); border-radius:9px;
  padding:7px 10px; font-size:13px; }
.tob button:focus-visible, .tob input:focus-visible, .tob select:focus-visible { outline:2px solid var(--tob-accent); outline-offset:2px; }
.tob-view { animation: tobFade .18s ease-out; }
@media (hover:hover) and (pointer:fine) {
  .tob-rail button:not([aria-selected="true"]):hover { background:var(--tob-wash); color:var(--tob-ink); }
  .tob-ok:hover { filter:brightness(1.07); }
  .tob-no:hover { border-color:var(--tob-red); }
  .tob-chip:not([aria-pressed="true"]):hover { color:var(--tob-ink); }
  .tob-ledger .tob-grid:not(.tob-lhead):hover { background:var(--tob-paper); }
}
.tob-ok:active { transform:scale(.97); }
@keyframes tobIn { from { opacity:0; transform:translateY(7px); } to { opacity:1; transform:none; } }
@keyframes tobFade { from { opacity:0; } to { opacity:1; } }
/* Every click answers (11/03/2026): controls ease their colors, pressables
   dip while pressed, and each tab's header and work surface arrive with one
   short entrance - transform and opacity only, nothing loops. */
.tob button, .tob select, .tob input, .tob a {
  transition: background-color .15s ease-out, color .15s ease-out, border-color .15s ease-out,
    box-shadow .15s ease-out, opacity .15s ease-out, transform .12s ease-out; }
.tob button:not(:disabled):active { transform: scale(.96); }
.tob-head { animation: tobIn .28s cubic-bezier(.2,.7,.3,1); }
.tob-ledger { animation: tobFade .2s ease-out; }
.tob .pr-sidebar { animation: tobFade .2s ease-out; }
@media (prefers-reduced-motion: reduce) { .tob *, .tob *::before { animation:none !important; transition:none !important; } }
/* On the page's white sheet the queue and the register are sections over
   hairlines, never a box inside the sheet, and the register runs with the
   page instead of scrolling inside it. A phone has no sheet and keeps its cards. */
@media (min-width: 641px) {
  .ta-sheet .tob-queue, .ta-sheet .tob-ledger { border:0; border-radius:0; background:none; max-height:none; overflow:visible; }
  .ta-sheet .tob-queue { border-top:1px solid var(--tob-line); margin-top:18px; }
  .ta-sheet .tob-q-head { padding:14px 0 8px; }
  .ta-sheet .tob-q-head b { font-size:15px; }
  .ta-sheet .tob-q-row { padding:11px 0; }
  .ta-sheet .tob-grid { padding:9px 0; }
  .ta-sheet .tob-lhead { position:static; }
}
/* Phones (phone review, 11/13/2026): the section rail is one row that
   scrolls sideways, the filter chips are thumb-sized, and the register is a
   list of small cards - no 760px table squeezed into 358px, no box that
   scrolls inside the page. Each row's six cells keep their order:
   who, type, period, days, approver, status. */
@media (max-width: 640px) {
  .tob-rail { gap:4px; scrollbar-width:none; margin:0 -2px; }
  .tob-rail::-webkit-scrollbar { display:none; }
  .tob-rail button { width:auto; flex:0 0 auto; white-space:nowrap; min-height:40px; }
  .tob-chip { min-height:36px; }
  .tob-ledger { overflow:visible; max-height:none; }
  .tob-lhead { display:none !important; }
  .tob-grid { min-width:0; grid-template-columns:minmax(0,1fr) auto; gap:4px 10px; padding:12px 14px; }
  .tob-grid > :nth-child(1) { grid-column:1; grid-row:1; }
  .tob-grid > :nth-child(2) { grid-column:1; grid-row:2; }
  .tob-grid > :nth-child(3) { grid-column:1 / -1; grid-row:3; }
  .tob-grid > :nth-child(4) { grid-column:2; grid-row:2; text-align:right; }
  .tob-grid > :nth-child(5) { grid-column:1 / -1; grid-row:4; }
  .tob-grid > :nth-child(6) { grid-column:2; grid-row:1; }
  .tob-grid > span[aria-hidden="true"]:first-child { display:none; }
}
`;
