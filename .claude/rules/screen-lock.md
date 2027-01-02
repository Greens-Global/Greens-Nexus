---
paths:
  - "backend/screen_lock.py"
  - "backend/routers/screen_lock.py"
  - "backend/test_screen_lock.py"
  - "frontend/src/components/lock/**"
  - "frontend/src/lib/screenLock.js"
  - "frontend/src/lib/screenPin.js"
  - "frontend/src/lib/lockGate.js"
  - "frontend/src/lib/computer.js"
---

# The screen lock

- **A shared computer locks itself (Neil, 01/01/2027, design and motion
  https://claude.ai/artifact/KAo8RqVmphMZrRooUw5uB5).** After an hour away
  from Nexus (`screenLockMin`, Settings > Security > Screen Lock; a person may
  pick a shorter time in Profile > Security, never a longer one) the page is
  covered and a 4 digit PIN opens it. His words, each a rule:
  - **Computers only** ("Make sure this doesn't fuck up mobile and devices -
    this is for desktops laptops and web only"): never a phone, a tablet, the
    iPhone app, the desktop agent or a Nexus MCP token. Decided twice:
    `lib/computer.js` (by the device, never the window's width; when it cannot
    tell, no) and `screen_lock.is_computer`. On anything else nothing listens,
    nothing is timed and nothing is added to the page (`mountScreenLock`).
  - **No PIN, no lock** ("Make sure lock screen doesn't turn on until a pin is
    set"). Setting one is offered once a day on a computer, with Not Now.
  - **PIN only** - no face, no fingerprint, no passkey ("just keep it simple
    with a pin"); 4 digits, one ring segment for each. Set or changed after a
    one-time code (text first, email as the other way: on an open computer the
    mailbox is open too); right after signing in a FIRST PIN needs none.
  - **Nothing readable behind it** ("Blur should make it not readable focus on
    security"): the page is not drawn at all (`html.nxlk-on`), `inert`, and not
    printed - never a blur of the page.
  - **Too many wrong PINs tell the person** (`screenLockTries`, 5): a bell and
    an email, and only signing in again opens Nexus.
  - It may show the time, the person's own clock state and HOW MANY
    notifications rang - never a name, a title, a schedule, or a button that
    punches, starts or sends anything.
- **The server holds it.** The lock is on the session
  (`server_sessions.locked_at`), so one browser locks and the person's other
  devices do not. `auth._email_from_session` answers a 423 (`screen_locked`)
  to everything but `OPEN_PATHS`, the same list as `lib/lockGate.js` (a test
  keeps them equal); add a path only when a locked screen truly needs it.
  Under the lock the app's requests WAIT (`lockGate.afterOpen`) and go when it
  opens, so no screen behind it fails - never turn that into an error.
  While a person has a locked computer, a sign-in as them from any COMPUTER must
  be a password typed after that lock (`screen_lock.must_type`, the token's
  `auth_time`): cookies cleared, signed out first, another browser, or somebody
  else signed in meanwhile - Microsoft remembering them must never walk past
  it. A locked session that is signed out is emptied, not deleted, to remember.
  Phones and tablets are never asked (an iPad that calls itself a Mac only when
  the locked computer is a Mac). Switching the lock off in Settings lifts this
  too - the way out if it ever keeps somebody from signing in. With no page open the server keeps the
  hour itself (`lock_if_gone`), for a browser whose page said it is a computer.
- A page checks WHOSE session it is (`who`) before it opens: somebody else may
  have signed in from the lock in another tab.
- The PIN belongs to the person SIGNED IN, never the one they act as. It is a
  salted, stretched hash encrypted with the server key; nobody can read or set
  another person's.
- A long job a person watches without touching anything (a recording) calls
  `keepOpen()` while it runs, or the lock takes it for an empty chair.
- The lock has its own React root and its own keyboard guard. The way back in
  is a view transition of the whole window, because scaling the page itself
  makes its fixed header and menu jump. 265 ms to land, 440 ms to settle -
  "subtle ... but so fast that it just feels cool": never slower.
