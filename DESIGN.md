# Nexus design system — Work OS (light canon)

<!-- Committed Jul 28, 2026. Owner direction: white, professional, enterprise-grade,
     "just like monday.com" — the category standard executed at full fidelity.
     Supersedes the short-lived dark Operations Desk world (same day).
     Rollout: login + home + shell first; other modules migrate surface by surface. -->

## The world

Nexus is a premium mainstream work OS: white surfaces on a soft cool-gray canvas,
one confident brand accent, friendly-but-businesslike type, generous whitespace,
crisp 1px borders with soft shadows. Craft bar: monday.com. Never: dark-first chrome,
terminal/mono styling, neon, glassmorphism, heavy gradients.

## Tokens (`--wk-*` in style.css)

- Canvas `--wk-bg #f6f7fb` · card `--wk-card #ffffff`
- Ink `--wk-ink #323338` · secondary `--wk-dim #676879` · tertiary `--wk-faint #9699a6`
- Border `--wk-line #d0d4e4` · soft border/divider `--wk-line2 #e6e9f2` · hover fill `--wk-hover #f5f6f8`
- Brand `--wk-brand #2b45e1` (vibrant Stella cobalt — owner call, Jul 28; replaced the
  softer `#5b5fef`) · hover `#1f36c7` · tint `--wk-brand-tint #e8ecfd`
- Status (semantic only): `--wk-green #00a25b` (fills may use #00c875), `--wk-orange #fdab3d`,
  `--wk-red #e2445c`, `--wk-blue #579bfc`
- Radius `--wk-r 8px`; cards `1px solid var(--wk-line2)` + `--wk-shadow 0 4px 12px rgba(29,33,57,.05)`
- Hover depth: shadow deepens + border darkens; translateY(-1px) max.

## Live accent (Neil, 11/02/2026)

Mock: https://claude.ai/artifact/PwncxMck8YaSkFkQ8hmTHE. **Green stays the brand**
(primary buttons, the active nav item, links, anything done). **Orange
means "in progress / now" and nothing else.**

- Tokens (style.css "Live accent" block, contrast ratios in its comment):
  `--wk-live` bars, outlines, icons, the now line (light `#ed631a` - the mock's `#ee6a24`
  one step darker so it clears 3:1 on the canvas too - dark `#ff7a33`,
  Warm sand `#d9581a`) · `--wk-live-ink` the only orange allowed for text (`#b8480f` /
  `#ff9a5c` / `#a8400c`) · `--wk-live-tint` a soft wash (`#fdeee5` /
  `rgba(255,122,51,.14)` / `#fbe4d5`) · `--wk-live-line` an outline around a tint ·
  `--wk-live-on` text on a solid `--wk-live-ink` fill (the Act As Exit chip only).
- Where it goes: a running shift, progress that is still moving, the current-time
  marker and today's column, a live mode the person switched on (Act As, a company
  picked in Settings > Applies To). Fills, outlines, bars and icons.
- Where it never goes: a button fill, a warning (warnings stay a yellow background +
  icon, and orange never sits on yellow), small body text (use `--wk-live-ink`), a
  count badge. The category tints (`--wk-orange`, `.dk-chip--orange`,
  `.dk-pill--orange`, `.card-orange`) are status colors, not the live accent.
- Brand collision: a company whose brand color is orange / red / pink (hue <= 45 or
  >= 330 with real saturation, `liveCollides` in `lib/brandAccent.js`) gets the live
  family in cobalt (`#2b45e1`, dark `#7086ff`), written by the brand stylesheet.
- `ui/ProgressTrack.jsx` is the one progress bar: solid fill (live orange, done
  green, overdue red, idle gray), dashed remainder, optional end labels, note and
  ringed now marker; the width moves only when motion is allowed.

## Nexus Green and Midnight (Neil, 12/04/2026)

Plan: https://claude.ai/artifact/AhtRYm7GecH7p79qjg7GxJ. Two colors with two jobs,
and neutrals for about 90% of every screen.

- **Green is the front door.** The sign-in screen's gradient - `#145d2e` ->
  `#1f7a40` -> `#2c9653` at 100deg (`--wk-hero-dark` / `--wk-hero` /
  `--wk-hero-light`, from `heroStops` in `lib/brandAccent.js`, so a company's brand
  color carries through) - on the sign-in screen, the phone header (900px and
  under), the phone's status bar (`theme-color`, the dark stop) and the header band
  of every email (`email_theme.Theme.band()`, solid `#1f7a40` where a client drops
  gradients). The main button stays solid brand green. Never on a computer's
  header, the left menu or a card.
- **Midnight is the weight.** `--wk-midnight #16305c` (deep `#0f1f3d`, light
  `#1d3d72`), the N's own blue: Home's summary card (`.dk-stat--hero`, a 135deg
  gradient deep -> midnight -> light) and the initials avatar in the header. One
  heavy thing per page, never text color, and never a button but two: Provision on a
  person's record (`.primary-btn.is-midnight`; Neil, 12/23/2026), so Actions beside
  it is the only green one, and + Entry at the top of Accounting (the summary
  card's own gradient; Neil, 12/31/2026).
- **The phone header's tiles** are one size: every button a 44 x 44 square with
  10px corners, 8px apart (6px at 340px and under), darker than the header
  (`rgba(0,30,12,.22)`) with a fine light edge and a white 20px icon. The bolt
  is the one solid white tile; the profile tile is the photo or white with
  midnight initials. NEXUS is white and centered in the room between the two
  groups, tighter beside a Back tile and gone under 389px when Back shows.
  Measured on the build at 320, 360, 375, 389, 390 and 768px - keep them equal.
- On a computer the active header tab's line is ink, not the brand.
- Contrast: white on `#145d2e` 8.0:1, on `#1f7a40` 5.4:1, on `#2c9653` 3.8:1 (icons
  and the 14px bold wordmark only); white on `#16305c` 13.0:1.
- Not done, on purpose: a green header on a computer, a green or midnight left menu
  (Neil, 12/04/2026: "Don't do the left menu" - it stays as it is), a rainbow or
  colored strip anywhere (the 11/17 rule).

## Type

**Font: Inter, everywhere (Neil, 11/12/2026)** - it holds up better than
Figtree at 11-13px in dense tables, and Nexus is mostly tables and lists. It
replaced Figtree (the frame, Dashboard, Workday, sign-in, Knowledge Base
headings) and Plus Jakarta Sans (Construction headings); `--wk-font` is Inter,
and buttons and fields inherit the page font. Checked against before / after
screenshots at 1440, 1280 and phone widths - nothing new cut off.

Inter is BUNDLED with the app (`frontend/src/fonts.css`, from
`@fontsource-variable/inter`): one variable file for every weight, served from
our own origin, never Google Fonts - no third-party request, nothing for the
CSP to allow (`font-src 'self'`), and it works offline (the Latin files are in
the offline shell, `scripts/offline-manifest.mjs`). Never add a font from a
CDN or a second family; a new screen gets Inter by inheriting it.

**The scale (Neil, 11/12/2026)** - the only text sizes. `FS` in
`frontend/src/lib/typeScale.js`, the same numbers as the `--fs-*` tokens in
style.css:

| Token | px | For |
|---|---|---|
| `meta` | 11 | timestamps, counts, fine print |
| `label` | 12 | labels, table cells, chips, status pills (500, `--wk-dim`) |
| `body` | 13 | body text, list rows, form fields, drawers |
| `read` | 14 | long reading only: KB pages, Notes, announcements |
| `title` | 15 | card titles (600) |
| `section` | 18 | section headings |
| `page` | 24 | page titles, greetings (700) |
| `figure` | 32 | big numbers (700, `tabular-nums`) |

Normal case - no uppercase tracking anywhere. The code had 43 sizes, half a
pixel apart in places; `scripts/check-type.mjs` (in `npm run lint`) fails a new
one off the scale, and older code is in its baseline and may only go down.
Screens move over ONE MODULE AT A TIME, each looked at by a person; `SNAP`
says where an old size lands (12.5 rounds UP to 13). A size that must stay off
the scale carries `type-ok: <why>` on its line - the 16px phone form fields
are the main one (iOS zooms the page on a field under 16px).

## Grammar

**No rectangles (Neil, 11/17/2026 - outranks the items below).** No colored side or top
bars as accents, no stat tiles / KPI boxes, no bordered box or tinted panel per section, no
boxed info strips, no pill or tag boxes around counts or states, no uppercase eyebrows - in
screens, emails, PDFs, mockups and artifacts alike. Hierarchy comes from type, whitespace
and hairline dividers; counts read as words in a line; a state is plain colored text.
Buttons stay buttons. See CLAUDE.md, Frontend conventions.

- **Cards on canvas**: white, radius 8, soft border + shadow; card header = title + optional
  count pill + right meta. No nested cards.
- **Colored icon chips**: 32–36px rounded squares, status-color tinted bg + colored icon —
  the monday-style accent system. Color is assigned by meaning, stays consistent per concept
  (tasks blue, items orange, equipment purple-brand, signatures green… defined once).
- **Status pills**: filled soft tints (`#eeeffd`-style) with colored text, radius 4–6, 11–12px/600.
- **Session language**: time clock renders as a friendly chip — green dot "Clocked in · 2:31:04",
  gray "Clocked out". NY/Mumbai times appear as quiet header meta (US ⇄ India ops).
- **Primary action**: brand-filled button, radius 6–8; secondary = white with border.
- Empty states: colored icon + warm headline + one explanatory line ("You're all caught up").

## Motion

- Entrance: cards fade/rise 6px, staggered 40ms, 300–400ms, `cubic-bezier(.16,1,.3,1)`, once.
- Numerals count up once. Hover transitions 150ms. No marquees, no blinking.
- All gated by `prefers-reduced-motion`.

## Theming

Light is the identity. The existing `data-theme="dark"` toggle keeps working app-wide
(legacy tokens), but new desk surfaces are designed light-first and must stay legible in dark.

Two selectable light worlds (profile menu → Theme, `data-wktheme` on `<html>`, Jul 28):
- **Cobalt** (default): the tokens above.
- **Warm sand** (Lisso-inspired): cream canvas `#f2ede3`, sand borders, near-black
  primary `#26241f`, amber wash tint `#f5ead0`. Same `--wk-*` contract — new surfaces
  must style through the tokens so both themes (and dark) come for free.

## Constraints

- WHITE-LABEL: no "Greens"/"Greens Global" anywhere user-visible.
- All existing behavior preserved (nav filtering, saved dashboard views + Customize grid,
  drawer/palette/zoom/theme, MSAL). Sentence-case labels; American English.
- Zero states designed, never blank; sample-data widgets labeled.

## The Nexus mark (Pranshu, 11/15/2026)

The brand is the ring mark the designer drew: six module segments on a
green-to-blue ring around the two-figure N. The sources are
`frontend/brand-src/` (black background baked in) and
`frontend/scripts/make-brand-assets.py` cuts every asset the app uses, so
never edit a PNG by hand:

- `public/brand/nexus-n.png` - the two-figure N alone, transparent: every
  SMALL size (Pranshu, 11/15/2026: the ring's icons are mush under ~40px).
  The sidebar (`.dk-mark`, 34px, beside the Nexus wordmark in Inter), the
  Help panel, the browser tab and the phone's home screen (`public/icons/*`,
  `public/favicon-32.png`, the N on a white tile).
- `public/brand/nexus-mark.png` - the full ring, transparent: Welcome to
  Nexus on the login page (84px) and anything else 64px or larger.
- `public/brand/nexus-lockup-white.png` - the ring on a white disc with the
  white "Nexus" wordmark from the designer's file, the module tagline cut
  off. Dark backgrounds only (the green login panel); on a light surface use
  the N plus text.
- The notification badge (`nexus-badge-96.png`) stays the flat white N: a
  badge is one color.

Never draw a green rounded square with an N again - that was the old mark.
