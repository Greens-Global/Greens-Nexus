---
paths:
  - "frontend/src/components/Sidebar*.jsx"
  - "frontend/src/components/NavTip.jsx"
  - "frontend/src/components/NavMore.jsx"
  - "frontend/src/components/NavCount.jsx"
  - "frontend/src/components/MobileMenu.jsx"
  - "frontend/src/components/MobileNav.jsx"
  - "frontend/src/components/TopHeader.jsx"
  - "frontend/src/components/ToolsMenu.jsx"
  - "frontend/src/components/GlobalSearch.jsx"
  - "frontend/src/components/search/**"
  - "frontend/src/components/QuickCreate.jsx"
  - "frontend/src/components/ActAsBar.jsx"
  - "frontend/src/components/ActAsEnded.jsx"
  - "frontend/src/components/PriorityBar.jsx"
  - "frontend/src/components/LocationNoticeBar.jsx"
  - "frontend/src/components/NotificationBell.jsx"
  - "frontend/src/components/FullScreenButton.jsx"
  - "frontend/src/components/ShareToNexus.jsx"
  - "frontend/src/components/InstalledApp.jsx"
  - "frontend/src/components/icons/**"
  - "frontend/src/lib/quickCreate.js"
  - "frontend/src/lib/railMotion.js"
  - "frontend/src/lib/appLaunch.js"
  - "frontend/src/lib/appBadge.js"
  - "frontend/src/lib/worldClockZones.js"
  - "frontend/src/lib/actAsTitle.js"
  - "frontend/src/lib/actAsEnd.js"
  - "backend/act_as.py"
  - "backend/item_due.py"
  - "frontend/public/sw.js"
  - "frontend/public/manifest.webmanifest"
  - "frontend/src/App.jsx"
  - "frontend/src/contexts/RoleContext.jsx"
  - "backend/routers/task_prefs.py"
---

# The app shell

- **Home time zone (Neil, 11/13/2026):** `/roles/me` carries `home_zone`
  (`item_due.zone_for`: the shift preset's zone, else the company's / the
  tenant's team zone, else California). The Dashboard clock
  (`worldClockZones.headerClocks`) shows it, with a green house, ABOVE the
  big clock (Neil, 12/15/2026: above it and fainter) whenever the device reads differently; California, the
  company's clock (Neil, Sep 28), still shows when it differs from both.
  The Dashboard's header right is ONE Customize menu (Edit Layout, the
  views, the view's own actions) - never a view picker or a "..." beside it.
- **Header search finds what you can open** (Neil, 11/13/2026,
  `components/search/useNexusSearch.js`): besides tasks, jobs, KB and pages
  it reads tickets (`GET /task-tickets/search?header=true`, the list's own
  `ListScope` - an Ask HR ticket is found only by its requester or filer and
  is never kept in Favorites or Recent), notes (`GET /notes/search`, own and
  shared), the Documents library (`GET /documents/library?q=`, no packet
  envelopes), people from the curated directory for everyone, and Quick
  Actions (`quickCreate.findActions`, run by the bolt's own `pick`). Each
  source reuses its module's access rule and fails quietly by itself; a new
  source never widens what a person could already open.
- **The installed app** (11/13/2026): the manifest carries four shortcuts
  (`?do=new-task` / `?do=new-ticket` run the bolt's own action after
  sign-in - `lib/appLaunch.js`), the app icon's badge is the bell's Needs
  Action count (`lib/appBadge.js`, no new request), and Share to Nexus (the
  manifest's `share_target`): `public/sw.js` answers the one
  `POST /share-target`, keeps the words and files in the `nexus-share`
  cache and sends the app to `/?share=1`, where `ShareToNexus.jsx` starts a
  ticket, a task or a note through the module's own form. Nothing uploads
  until that form saves; never route a share through the outbox.

- **The left navigation moves one way (Neil, 11/01/2026):** the strength
  is a setting - the company default under Settings > Branding > Brand Color
  (`navMotion` on the branding config), a person's own under My Profile >
  Appearance (profile prefs `nav.motion`) - resolved by `lib/railMotion.js`
  (reduced motion is always Off) and written to `<html data-rail-motion>` +
  `--rail-lift`. `Sidebar.jsx` owns only the two pills (translateY) and the
  `is-opening` / `is-pop` beats; every visual is the "Rail motion" block in
  style.css: transform and opacity only, `--ease-spring` on the icon lift
  (on the way up only - it settles back ease-out) and the one-time pop (on
  the glyph inside `.nav-ico`, so it composes with the lift) alone - the
  pills, the flyout, the count bump, the cascade and the chevron ease out -
  Bold capped at 1.26, cascade 14ms a row,
  nothing loops, nothing on touch, the phone drawer untouched, the folded
  rail never peeks. The sidebar tooltip (`NavTip`) is the light flyout card.
  It folds when you click outside it - except in the top header (a header
  click folding it re-measured the tabs and ate the first click on More) -
  unless the person keeps it open: the pin at the end of the open rail's top
  row, the same setting as My Profile > Appearance > Sidebar (Neil,
  11/12/2026: "keep auto-fold, but fix it"). Keyboard users get Skip to
  Content (`.nx-skip-link` -> `#nx-main`) as the first Tab stop, and the
  bell's closed panel is `inert` (`NotificationBell.jsx`). The bell's panel is 620px (Neil, 11/13/2026) and
  shows ONE scroll bar: while it is open the page's own bar and html's
  stable gutter are taken off and the body is padded by the same width, so
  nothing behind it moves.
  The phone menu (`MobileMenu.jsx`) opens on ONE row - the Nexus N and
  "Nexus" (tap = Dashboard) on the left and the close button on the right
  (Neil, 12/02/2026: "isn't showing Nexus at the top or the logo", reversing
  his 11/13/2026 "no N tile or wordmark") - then the web's own time clock
  under it (`SidebarClock`, the same component as the computer's sidebar,
  never a phone copy or the old chip; Neil, 11/13/2026), then the modules: no
  photo, name, job title or tier mark (Neil, 11/13/2026: "Not adding any
  value just adding bloat"); the header's photo is the way to the profile.
  The N is sized to the icons under it, never larger (Neil, 12/02/2026:
  "shrink the size of the icon ... more symmetrically appropriate"): 24px on
  the rail and 26px in the phone menu, so its drawn width is the module
  icons' width, centered on their column, with "Nexus" starting where the
  module names start (`.sidebar .dk-mark`, `.mobile-menu-brand` in style.css).
- **Header menus hold still (12/31/2026, `components/ModuleTabs.jsx`):** a side
  menu stays open while the pointer crosses other rows (250 ms), a click never
  closes one that hovering opened, and with one menu open pointing at the next
  tab opens its own. `columns: true` on a tab draws its groups side by side in
  one menu - Operations' Revenue Management only; Accounting keeps its side menus.
- **Quick Actions is the bolt (Neil, 11/12/2026, mock
  https://claude.ai/artifact/KKVpfc4ZqEjyaTUF3DDoDj):** the green bolt in
  the top header (where the "+" Create menu was, Oct 29 2026) starts things
  from any screen, in two steps: the top row is four icons, one tap each -
  New Task, New Ticket, New Note, New Board, in that order (Neil) - then one
  row per group, and a group row slides to its own list (New, Request,
  Send) with a line back. Every row STARTS something that is yours (a thing
  you make, ask for or send) through the module's own create flow; a place
  to go is the left menu's and search's job, and the punch stays on the
  left menu's clock - never a row here. The list, the one visibility rule
  and the layout are `lib/quickCreate.js` (a group of one shows as that
  action; a group the top row already covers is left out; a person who
  cannot use one of the four gets the next action they can); the button and
  menu are `components/QuickCreate.jsx`. A new action = one `ACTIONS` row
  whose `go` / `compose` / `run` opens the module's own form - never a form
  in the header, never a third step, never a second quick menu.
  For the people who may write to Intacct the first icon is Journal Entry
  (Neil, 12/30/2026) and New Board is under New; + Entry stands beside
  the bolt in Accounting alone, the ONE button of a module in the top header.
  Scan a Tag (Neil, 12/11/2026: "a great addition to the quick actions",
  never a tile in the phone's top bar) is the one row with no group, first
  under the four icons, where a camera is (every phone; a computer with
  one): it opens Item Management's ONE scanner in place - an item's tag
  opens the item, a site or equipment tag its Report a Problem sheet. The Dashboard's
  Quick Actions widget is RETIRED (Neil, 11/13/2026): `quick-actions` stays in
  `widgets.jsx` (hidden, retired) so saved boards load - never bring it back. The bolt is
  green, never yellow or orange (Live accent): `icons/BoltIcon.jsx`, the
  two-block shape FITTED to the pixels of Neil's reference - corners and each
  corner's rounding solved until the outlines overlap 97.5%: its tight waist,
  its lean - then every corner's rounding halved (Neil, 11/13/2026), never
  redrawn by eye; a THIN 3D OBJECT - stacked slices make solid side walls
  joined to the face at every corner, never a flat copy behind it like a
  shadow - with ONE solid green on the face, no gradient (Neil, 11/13/2026:
  "remove the gradient and keep the slab styling"). It sits on the SAME
  plain tile as the bell and Help - no edge, no shadow, no tile of its own
  ("it feels a bit out of place compared to the other icons") - and only a
  faint green on hover / open marks it. On a phone the menu is a
  sheet measured from the header itself, never `position: fixed` (the
  production CSS drops the header's unprefixed backdrop-filter, so "fixed"
  lands below the screen in Chrome). Still off on purpose (Neil, Oct 29
  2026): 1:1s, Ask HR, Passwords, Send for Signature, Workflows.
- **The Act As bar (Neil, 12/02/2026, `components/ActAsBar.jsx`):** while
  acting as someone, a solid orange bar (`--wk-live-bar`, cobalt for an
  orange / red brand) is FIXED across the very top of the window on every
  screen - above the left menu, the header and the New in Nexus bar, PDF
  Tools included: "Acting As", the person, "everything you do is recorded as
  <first name>'s", the end time, Switch Person and ONE white Exit Act As
  button, no close button. Switch Person opens the profile menu's own Act As
  finder (`ActAsFinder switching`): the list and the new session are asked
  for as the REAL person (`api.*AsSelf`, no session header - the server
  refuses a start from inside a session), the new session starts BEFORE the
  old one ends (RoleContext `switchActAs`), so a refusal changes nothing.
  The browser tab reads "Acting As <name> - ...". Its height is
  `--nx-actas-h`, the news bar's `--nx-news-h`, and style.css adds the two
  into `--nx-announce-h`, which everything under them follows - never set
  `--nx-announce-h` directly, and never move Act As back under the header.
  **Its end (Neil, 12/30/2026: "it still looks like you are acting as but you
  are actually being served your own account"):** a request that carries a
  session which is over is REFUSED (403, `act_as.ENDED`), never answered as the
  real person. For the last five minutes the end time reads "Ends in 4 minutes"
  with Keep Acting beside it - words only, no popup, no sound. At the end the
  bar and the tab title go at once and `ActAsEnded.jsx` asks: Back To My
  Account, or Keep Acting, a NEW session for the same person without a reload
  (`lib/actAsEnd.js`, RoleContext `keepActingAs`).
  The yellow priority notice (`components/PriorityBar.jsx`) stands in the
  page, not over it: it writes its own measured height to `--nx-notice-h`
  and `.viewport-flush` takes that off too (12/05/2026: with a notice up,
  Tickets and Tasks ran 54px past the window and a ticket's reply box in
  the side pane was cut off).
  On a computer it hangs from the header (Neil, 12/14/2026: "should feel
  more integrated below the top navigation bar"): one flush strip, square
  corners, no shadow, one hairline under it, its icon under the module's
  name and its X under the profile button (`.nx-pn-bar.is-desk`); Open is
  its one solid button, Show All and Clear All quiet words - never a
  rounded card against the header's line again. The phone keeps its banner.
  The red Location Is Off bar (`LocationNoticeBar.jsx`) hangs the same way
  (Turn On solid, Skip a quiet word) and the Nexus Status line lines up under
  them (`.nx-hdr-strip`, the same `--nx-pn-pad`) - the bars under the header
  share one left edge (Neil, 12/14/2026). Phones keep their own. The red
  bar's colors are the `--ln-*` tokens beside `--pn-*` (deep red in Dark
  Mode, as the yellow turns deep amber) - never a fixed color in the bar.
- **Full Screen (Neil, 10/31/2026):** a working surface that needs room
  (the workflow builder, Operations) takes `components/FullScreenButton.jsx`
  - `useFullScreen('<module>')` folds the left navigation away and trims the
  page margins (`html.nx-fullscreen` in style.css), remembered per module in
  this browser, computers only. The header stays (it carries the module's
  tabs). Give another module the same button, never a second mode. The choice
  follows the ACCOUNT (Neil, 12/14/2026): profile prefs table `view-size`, one
  true / false per module, which `routers/task_prefs.py` keeps for that table
  alone (`_clean_switches`; 12/16/2026 - it used to drop every one, so a
  choice lived only in the browser it was made in). A new per-person choice
  that is not a column arrangement uses a name the route already knows
  (`view`, `layout`, `data`) or gets its line in `task_prefs.SCREEN_NAMES` -
  any other name is dropped, with a line in the server's log.
- **The phone's frame (Neil, 01/01/2027: "fix it all", the phone review):**
  - *Pull down to refresh* (`components/PullToRefresh.jsx`) is the page's
    alone: a drag that starts outside `.main-content` (every sheet, drawer and
    menu), on a surface with `touch-action: none`, in a scrolled list, with a
    field in use or with unsaved work never reloads. A new overlay needs
    nothing; never widen it.
  - *"Service is reconnecting"* (`components/ReconnectBar.jsx`) is first in the
    stack of top bars: its measured height is `--nx-down-h`, added into
    `--nx-announce-h`. A new bar across the top joins that sum - never a fixed
    number of pixels.
  - *The whole screen:* `lib/viewportFit.js` asks for `viewport-fit=cover` in
    the installed iPhone app held upright, and nowhere else. Only there is
    `env(safe-area-inset-bottom)` more than 0, so anything fixed to the bottom
    edge leaves that room.
  - *16px fields:* style.css gives them to a phone upright (640px and under)
    and sideways (a short touch screen). A field that iOS zooms is fixed there,
    never on the screen it was seen on.
  - *The bottom edge is one stack:* the module's tabs (`--nx-nav-h`), the Time
    Clock capsule above them, then whatever floats (a module's bar, a round +,
    the cart) above that (`--nx-float-lift`). A new floating control adds both.
