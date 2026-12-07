// Help Center -> Documentation: the written guide to every Nexus module.
//
// One entry per left-nav module (plus Getting Started), in the same order and
// grouping as Sidebar.jsx's NAV, so a new person reads it in the order they
// see it. Pages that are not in the menu sit beside the one that opens them:
// My Briefing (the Daily Briefing email) by the Dashboard, Reimbursements by
// Workday, the Knowledge Base, What's New and Legal by Help Center.
// SupportDocs.jsx renders this; nothing here is fetched. `alsoViews` lists
// other view ids that open the same page (docsSearch.docForView).
//
// KEEP THIS CURRENT as modules change - it is written by hand from what each
// screen actually does, so a renamed tab or a moved button belongs here too.
// House style (CLAUDE.md): American English, Title Case for headings/buttons,
// plain hyphens (never em dashes), US date formats.
//
// Entry shape:
//   id, name, group, icon (lucide name, resolved in SupportDocs), view/sub
//     (where "Open Module" goes via nexus:navigate; omit for guide-only pages)
//   tagline      - one line under the title
//   where        - how to reach it ("Left menu > Tasks")
//   access       - who sees it, in plain words
//   purpose      - what it is for (a short paragraph)
//   gains        - what you get out of it, as bullets
//   shot         - key of an illustrated screenshot in DocShots.jsx (optional)
//   walkthroughs - [{ title, steps: [...] }]; each step is ONE action, so the
//                  step count is the click count shown on the card
//   features     - [{ name, desc }] - every tab/button worth knowing
//   manager      - { title, points: [...] } - what managers/admins get extra
//   tips         - short "good to know" lines

export const DOC_GROUPS = ['Start Here', 'My Desk', 'Work', 'Modules', 'System'];

export const ROLE_TIERS = [
  { name: 'Employee', desc: 'Everyone starts here. Use the everyday screens: Dashboard, Workday, Team, Item Management and Help Center (with the Knowledge Base).' },
  { name: 'Supervisor', desc: 'Can hand over items and handle returns, plus any modules their job role or an Access Group grants.' },
  { name: 'Manager', desc: 'Approves requests (items, time off, documents) and sees team widgets and reports. Cannot grant access or delete core records.' },
  { name: 'Administrator', desc: 'Sees every module, manages settings and item catalogs, and can grant access up to Manager.' },
  { name: 'Super Administrator', desc: 'Full, unrestricted access, including managing other admins and deleting core records.' },
];

export const ACCESS_LEVELS = [
  { name: 'Viewer', desc: 'See and use the screen normally.' },
  { name: 'Editor', desc: 'Also create and edit records.' },
  { name: 'Full', desc: 'Also delete records.' },
];

// A feature may carry `tour`: the on-screen label(s) the page's guided tour
// looks for when the screen words it differently from `name` (lib/autoTour.js).
export const DOCS = [
  // ───────────────────────────── Start Here ─────────────────────────────
  {
    id: 'getting-started', name: 'Getting Started', group: 'Start Here', icon: 'Sparkles',
    tagline: 'Your first 10 minutes in Nexus - the layout, search, alerts and who can see what.',
    where: 'Everywhere - these parts are on every screen',
    access: 'Everyone',
    purpose: 'Nexus is the company portal. It brings your hours, tasks, tickets, equipment, documents, training and company tools into one place, and you sign in with your normal Microsoft work account. Every module follows the same pattern, so once you learn one screen the rest feel familiar.',
    gains: [
      'One sign-in for your time clock, tasks, requests, equipment, training and company documents.',
      'Alerts come to you in the bell, so you do not have to check each module.',
      'You only see the modules your role needs, so the menu stays short.',
    ],
    shot: 'layout',
    walkthroughs: [
      {
        title: 'Move Around Nexus',
        steps: [
          'Click a module in the left menu (for example Workday). The menu only moves you between modules.',
          'Use the tabs across the top of the page to switch between the parts of that module.',
          'Click the tab on the right edge of the left menu (Collapse Sidebar) to fold it to icons when you want more room. Click the N at the top of the menu to go back to the Dashboard.',
        ],
      },
      {
        title: 'Find Anything in Two Seconds',
        steps: [
          'Press Ctrl+F or Ctrl+K (Cmd+F or Cmd+K on a Mac) or /, or click Search Nexus in the top header.',
          'Type a few letters of a task, project, person, ticket (its subject or its number), note, board, document, item, checkout, purchase request or page. You only ever see what you can already open.',
          'Type the name of something you want to start (for example "time off" or "new ticket") and pick it under Quick Actions.',
          'Click the result (or use the arrow keys and Enter) to jump straight to it. A person opens their tasks if you use Tasks, otherwise their contact card.',
        ],
      },
      {
        title: 'Never Miss What Needs You',
        steps: [
          'Click the bell in the top-right corner. A red number means you have unread alerts.',
          'Click an alert to open the exact item it is about (a ticket, an approval, an item handover).',
          'Items that need action (Approve, Overdue) also pop up briefly as a toast at the corner of the screen.',
        ],
      },
      {
        title: 'Set Up Your Profile',
        steps: [
          'Click your photo or initials in the top-right corner.',
          'Click Profile to set your photo, email signature, Dark Mode, theme and time zone. Your phone number and emergency contact are in Workday > Overview.',
          'Pick your Date Format in Profile - MM/DD/YYYY, DD/MM/YYYY, YYYY-MM-DD or DD MMM YYYY - and every date in Nexus shows that way for you.',
          'Open Task Emails in Profile to choose which emails Nexus sends you.',
        ],
      },
      {
        title: 'Keep Up With What\'s New',
        steps: [
          'Click your photo (top right) and click What\'s New.',
          'Click For You to see only updates about the modules you use.',
          'Click Follow, pick modules and categories, and tick the Monday digest if you want an email. Matching updates land in your bell.',
          'Click Feature Request, describe what you would like, and click Send Request. It becomes a Feature Request ticket and is posted to the Nexus team on Teams. Its status (New, Under Review, Planned, In Progress, Shipped or Declined) and the replies on its ticket show there, and your bell rings when it changes.',
        ],
      },
    ],
    features: [
      { name: 'Left Menu', desc: 'Grouped into My Desk (Dashboard, Workday, Team, Approvals...), Work (Tasks, Tickets, Files, Documents, Workflows), Modules and System (Help Center, Settings). You only see what your role or Access Groups allow.' },
      { name: 'Approvals', desc: 'Dashboard > Approvals: everything waiting on your decision, from every module, in one place. The strip on top counts what is waiting, what is urgent, what has waited over three days and what you decided this week - each tile filters the list. The rail on the left counts by kind, and for HR and administrators by department and by company; Group By sections the list by kind, department, company or person; on All with the list by department, every department starts folded - click one to open it. Pick a row to read every detail beside the list (a popup on a phone), then Approve, Reject or Open In its module. Approve Selected clears routine yes-decisions together (50 at a time, with a confirmation); every decision has a few seconds of Undo. Yours To Do at the bottom holds what only you can do - sign, accept, answer. History lists what you decided here. Keyboard: J / K move, A approve, R reject, Enter review, O open, ? shows the list.' },
      { name: 'Top Tabs', desc: 'Each module shows its own tabs in the header (in the page itself on a phone).' },
      { name: 'Search (Ctrl+F)', desc: 'One Search Nexus bar in the same place on every screen: tasks, projects, people, tickets, notes and boards, documents, portfolios, teams, items, checkouts, purchase requests, pages and the Quick Actions by name. Press / to jump to it (on the Directory and the Knowledge Base, / goes to that page\'s own search), and Esc clears it.' },
      { name: 'Notification Bell', desc: 'Every alert meant for you: approvals, handovers, assignments, mentions, reminders and updates on tickets you raised. Repeats are grouped into one notice that updates in place, other task and ticket activity stays inside those modules, and anything you clear stays under Closed for 30 days.' },
      { name: 'Page Help (?)', desc: 'The ? in the header (or the ? key) opens the Help panel. Home has Search for Help, Ask a Question, What\'s New in Nexus, Help with This Page and Take the Tour; Messages lists your tickets; Help searches the guide, documents and courses.' },
      { name: 'Profile Menu', desc: 'Profile (your photo, signature, appearance, Date Format, world clock and Email Settings - everything that is only about you; Date Format sets how every date in Nexus reads for you, MM/DD/YYYY until you pick another), What\'s New, Legal and Sign Out. Tools appears only for people who can use it: Act As (administrators), Build Mode and Testing.' },
      { name: 'Build Mode', desc: 'Profile menu > Tools > Build Mode, for Super Administrators and anyone whose Access Group grants Build Mode. Pin a comment or markup onto any part of the screen, edit text in place, or record your screen and voice. The Pins of a Build Session are sent to the developer\'s Claude Code, which fixes them, opens a pull request and writes its progress back onto each Pin. Once the fix reaches the dev site the Pin reads Fixed - Verify: accept it, or reopen it where the problem was.' },
      { name: 'Tour', desc: 'Every screen has a guided tour: open the ? Help panel and click Take the Tour, or Other Tours to pick another screen. Tasks, Tickets and Help Center also run theirs once on your first visit.' },
      { name: 'Time Clock in the Left Menu', desc: 'The foot of the left menu shows your shift and hours with Punch In, Start Break / End Break and Punch Out, even when the menu is folded to icons. On a phone it is a pill that opens the same clock.' },
      { name: 'Priority Bar', desc: 'A yellow bar at the top of the screen for things that need you, like a time sheet to sign or a punch fix to approve. Tap the text for the full message; Open goes to the item and clears it, and with several waiting, Show All lists them and Clear All closes them all (each stays in the bell under Closed).' },
      { name: 'New in Nexus Bar', desc: 'A green bar at the top when a New Feature came out this week (See What\'s New opens it), or when a newer version of Nexus is out (Reload loads it). Close it with the X; the week\'s news also waits in the bell.' },
      { name: 'What\'s New', desc: 'Every change to Nexus, open to everyone from the menu under your name or the Help panel. Latest shows the newest updates with Pinned, For You and Needs Your Attention (known issues and features going away); Timeline lists them all by day with filters.' },
      { name: 'New on This Screen', desc: 'A small card on a screen that says what changed there, a Known Issue with its workaround, or a feature Going Away, with See What\'s Changed or See Details (and Take the Tour when the update has one).' },
      { name: 'Phone Friendly', desc: 'Nexus works in your phone browser. The left menu becomes a menu button, and tabs become swipeable.' },
    ],
    manager: {
      title: 'How Access Works',
      points: [
        'Your role tier (Employee, Supervisor, Manager, Administrator, Super Administrator) sets what you can approve.',
        'Your job role gives you a standard set of modules. Access Groups add extra modules on top.',
        'Each module grant has a level: Viewer, Editor or Full - each includes the ones below it. In the role editor, What does this unlock? beside a module opens the Level Guide, which spells out the three levels and what still needs a tier.',
        'Admins set job roles per company in Settings > People & Access with the company picked, and everything else there with Applies To on Every Company. See the Settings page of this guide.',
      ],
    },
    tips: [
      'Cannot see a module a colleague uses? It is not broken. You just have not been granted it yet. Ask your manager or raise a ticket.',
      'Dates show as MM/DD/YYYY and times as 12-hour AM/PM everywhere in Nexus, unless you pick another Date Format in Profile - then every date reads your way.',
      'Stuck? Help Center > Submit a Ticket reaches a real person.',
      'Managers can raise a priority notice for one person from the megaphone in the bell. It stays as a yellow bar on their screen until they act on it.',
      'People with Tasks or Tickets access can add a What\'s New update (Add New Update) and comment. A manager publishes it and runs Manage. Work merged into Nexus is published there on its own.',
    ],
  },

  // ───────────────────────────── My Desk ─────────────────────────────
  {
    id: 'dashboard', name: 'Dashboard', group: 'My Desk', icon: 'LayoutDashboard', view: 'dashboard',
    tagline: 'Your home page: what needs you today, at a glance.',
    where: 'Left menu > Dashboard',
    access: 'Everyone. Team widgets need a Supervisor or Manager role (depending on the widget) or the Manager Dashboard grant.',
    purpose: 'The Dashboard is where Nexus opens. It greets you, shows your clock status and hours, counts what is waiting on you (open tasks, checked-out items, equipment, signatures), lists your latest alerts and gives you one-click shortcuts. You can keep the designed Home layout or build your own views from widgets.',
    gains: [
      'See your open tasks, checked-out items, assigned equipment and pending signatures without opening each module.',
      'Jump to any of them with one click on the tile.',
      'Build a personal board that shows exactly the numbers you care about.',
      'Keep all your everyday web links (Links tab) in one searchable place.',
    ],
    shot: 'dashboard',
    walkthroughs: [
      {
        title: 'Read Your Day',
        steps: [
          'Open Dashboard from the left menu. Home shows your greeting, clock status and local times.',
          'Click any stat tile (Open Tasks, Checked-Out Items, My Equipment, Signatures Needed) to jump to that list.',
          'Click an alert in the queue to open it, or use Quick Actions to start a task, event, email, ticket or item request.',
        ],
      },
      {
        title: 'Build Your Own View',
        steps: [
          'Click Customize (top right of the greeting).',
          'Click Add Widget and pick one (KPI Stat, Calendar, Notes, Quick Links, Notifications and more).',
          'Drag widgets to move them and drag a corner to resize. Click Auto-Fit to close gaps.',
          'Click Save, then Done.',
        ],
      },
      {
        title: 'Save a Link on the Links Tab',
        steps: [
          'Click the Links tab at the top of the Dashboard.',
          'Click Add Link.',
          'Paste the URL and give it a name (leave the description blank and Nexus fills it in from the site).',
          'Click Save. Star it to add it to Favorites.',
        ],
      },
    ],
    features: [
      { name: 'Home', desc: 'The designed default layout: greeting, clock status, hours, stat tiles, alerts queue and quick actions.' },
      { name: 'View Picker', desc: 'Switch between Home, your own saved views and department views.' },
      { name: 'Customize', desc: 'Edit mode: Add Widget, drag to arrange, resize, Auto-Fit, Save and Done.' },
      { name: '"..." View Menu', tour: 'View options', desc: 'Rename View, Set as My Default, Make Home My Default, Save as New View, Publish to Department, Delete View.' },
      { name: 'Widget Gallery', desc: 'Metrics (KPI Stat), Workday (Time Clock, My Work, My Time, My Requests, Due Back Soon, Coming Up), Actions (Action Tile, Quick Actions), Navigation (Shortcut Tile), Links (Quick Links, Links Folder, Favorites, My Personal Links), Live (Notifications, Calendar, Weather - click the tile for today hour by hour and the next 10 days, Announcements), Utility (Clock & Greeting, Notes), plus Team widgets and, for Accounting users, Find a Transaction.' },
      { name: 'Links Tab', desc: 'Every company and personal web link. Search, filter by category, department or company, pin, favorite, sort into folders, and switch between tile and list view.' },
      { name: 'Personal Links', desc: 'A link you add is visible only to you. Company-wide links are managed by admins through Manage Links.' },
    ],
    manager: {
      title: 'Managers & Admins',
      points: [
        'Team widgets open by role. Supervisors get Team Clocked-In, Who Has What, My Ticket Queue and My Team; Managers also get Team Approvals, Time Off to Review, Pending Approvals, Team Time, Time Exceptions, Out Today and Pending Purchases. The Manager Dashboard grant opens all of them.',
        'Publish to Department shares your view with everyone in your department.',
        'Admins use Manage Links (Links tab) to add company links for everyone, set categories, departments and companies, or Batch Import links.',
      ],
    },
    tips: [
      'A view with a star in the picker is your default, and it opens first.',
      'Leaving Customize with unsaved changes asks before throwing them away.',
      'The Notes widget saves what you type straight away. No Save is needed outside Customize.',
    ],
  },
  {
    id: 'briefing', name: 'My Briefing', group: 'My Desk', icon: 'Newspaper', view: 'briefing',
    tagline: 'The Daily Briefing email as a page you can act on.',
    where: 'The link in your Daily Briefing email (or the address /briefing)',
    access: 'Everyone who gets the Daily Briefing email',
    purpose: 'The Daily Briefing email is a read-only summary. My Briefing is the same three sections - Action Required, Updates for You and Completed Since Your Last Briefing - with each module\'s rows, where you can act in place instead of opening each item.',
    gains: [
      'Act on the morning\'s list without opening each module.',
      'The same content as the email, always current.',
    ],
    walkthroughs: [
      {
        title: 'Work Through Your Briefing',
        steps: [
          'Click the button in your Daily Briefing email. My Briefing opens in Nexus.',
          'Open or close each section: Action Required (red) needs you, Updates for You (amber) is what changed on your work, Completed (green) is what got done.',
          'Act on a row: Approve or Reject, Comment, React, or Toggle Completion on a task. Open goes to the item itself.',
        ],
      },
    ],
    features: [
      { name: 'Sections', desc: 'Action Required, Updates for You and Completed Since Your Last Briefing, with the same module tables as the email, each one opening and closing.' },
      { name: 'Actions', desc: 'Approve, Reject (asks Confirm Reject), Comment, React and Toggle Completion run right on the row; Open opens the item.' },
    ],
    manager: { title: 'Note', points: ['Which emails you get is up to you in Profile > Email Settings. Administrators shape the Daily Briefing in Settings > Emails & Reminders > Daily Briefing.'] },
    tips: ['On the Dashboard, My Work lists everything that is yours to do, and the Approvals tab lists the decisions waiting on you.'],
  },
  {
    id: 'workday', name: 'Workday', group: 'My Desk', icon: 'Contact', view: 'myhr', alsoViews: ['timeclock'],
    tagline: 'Clock in and out, check your hours and request time off.',
    where: 'Left menu > Workday',
    access: 'Everyone (employees)',
    purpose: 'Workday is everything about your own time and HR record in one place. Overview opens with the Time Clock, so you punch in and out (with breaks) from the page you land on; below it are your hours, documents, upcoming time off and profile. My Schedule on the Overview shows your week of shifts and the time off coming up. Check your time sheet for the pay period, request time off, and keep your contact and emergency details up to date. Only you see your own Workday.',
    gains: [
      'Get paid correctly. Every punch is timestamped and tagged with where it happened.',
      'See your hours for this pay period, day by day, before payroll does.',
      'Request time off in a few clicks and see when it is approved.',
      'Find your signed documents, HR files and paystubs in one place: My Documents.',
    ],
    shot: 'clock',
    walkthroughs: [
      {
        title: 'Punch In for the Day',
        steps: [
          'Open Workday from the left menu. The Time Clock is the first card on Overview.',
          'Click Punch In (or Play on the clock in the left menu). The first time, read the monitoring notice and acknowledge it. Write your Beginning of Day message when asked - unless you are exempt, Nexus does not clock you in without it.',
          'Allow location if your browser asks. On a phone this gives the most accurate location check.',
        ],
      },
      {
        title: 'Take a Break and Punch Out',
        steps: [
          'Click Start Break when you step away and say why in the Going on Break box - it posts to your Teams chat. The button changes to End Break.',
          'Click End Break when you are back.',
          'Click Punch Out at the end of your day and write your End of Day message - the clock-out waits for it unless you are exempt.',
        ],
      },
      {
        title: 'Request Time Off',
        steps: [
          'Click the Time Off tab.',
          'Pick the Reason (Personal, Sick, Vacation or Medical Appointment) and the From and To dates. Turn All day off to take part of one day.',
          'Add a note if your approver should know more (optional), then click Request. It shows as Pending until your approver decides.',
        ],
      },
      {
        title: 'Check Your Hours',
        steps: [
          'Click the Time Sheet tab.',
          'Read your hours for this pay period, day by day, including breaks.',
          'Use the arrows beside the dates to move between pay periods, or click the dates to pick one from the list of recent pay periods (the current one is marked) or jump to the period that holds a date.',
        ],
      },
      {
        title: 'Ask the Company to Buy Something',
        steps: [
          'On the Workday Overview, click Purchase Request - it opens in a popup, like Reimbursements.',
          'Click New Purchase Request. Pick who it is for, the item, quantity, department, a reason, the manager who should approve it and an optional reference link, then click Submit Request.',
          'It shows under My Requests as Pending Approval, then Approved, Ordered and Fulfilled - or Rejected with the reason. History on a request lists every step.',
        ],
      },
      {
        title: 'Sign Your Time Sheet',
        steps: [
          'After the pay period ends, your manager reviews and approves your hours - you do not have to submit first. You get a bell and an email when it is approved.',
          'Click the Time Sheet tab. Time Sheet Review & Signature is at the top; Time Sheets to Sign lists any period still waiting on you.',
          'Check the hours. Something wrong? Ask for a punch fix on the day, or decline in Nexus Sign with a reason - either way it goes back to your manager.',
          'Click Sign & Submit and sign in Nexus Sign. Your signature finalizes the period for payroll, and the signed copy is filed in My Documents.',
        ],
      },
      {
        title: 'Set a Goal',
        steps: [
          'Open Workday > Performance and click Add Goal under My Goals.',
          'Type the goal, then pick Measured By. A Nexus number (On-Time Arrival, Tasks On Time, Required Training Done and the rest) updates by itself - set the target, for example 95. I\'ll Update It is for anything else: Percent Done, A Number or Done or Not.',
          'Pick a due date (six months from now if you leave it empty) and click Add Goal. You can have five open goals at a time.',
          'A goal you add yourself is Proposed until your manager approves it. It still tracks while it waits.',
        ],
      },
      {
        title: 'Check In on a Goal',
        steps: [
          'Only goals you update yourself need this - a goal measured by a Nexus number keeps itself current.',
          'Open the goal from My Goals. Under Update Progress, enter where it stands now (or tick Done) and add a note if you like.',
          'Click Save Update. The status - On Track, At Risk, Behind or Done - is worked out from your progress and how much of the goal\'s time has passed. Nobody picks it.',
        ],
      },
      {
        title: 'Write Your Self Review',
        steps: [
          'When HR starts a review, you get a bell and the review shows under My Reviews in Workday > Performance.',
          'Open it. Your numbers for the review period and your goals with their results are shown beside the three questions: What went well? What could be better? What should the focus be next?',
          'Click Save Draft to finish later, or Submit. It is due a week before the review\'s due date.',
          'Your manager writes their review once you submit, or once your due date passes.',
        ],
      },
      {
        title: 'Acknowledge Your Review',
        steps: [
          'When HR shares your review you get a bell. Open it from My Reviews: your manager\'s answers, the score on each goal and the Overall Rating (Exceeds, Meets, Partly Meets or Below).',
          'Add Your Comments if you want to - they are printed on your copy.',
          'Click Acknowledge, then Continue to Sign, and sign in Nexus Sign. Signing says you received and read it - it does not mean you agree with everything in it. The signed copy is in My Documents and under Past Reviews.',
        ],
      },
      {
        title: 'Approve or Give Goals to Your Team',
        steps: [
          'Open Workday > Performance > My Team. Each direct report shows their numbers this quarter, their goals by status and their review stage. "2 to Approve" means they proposed goals.',
          'Click a person to open their page - the same page they see. Click Approve on a proposed goal, or Add Goal for Them to set one (a goal you add is approved at once).',
          'To give one goal to several people, click Add Goal and tick each person under For. Each of them gets their own copy of the goal.',
        ],
      },
      {
        title: 'Write a Review (Managers)',
        steps: [
          'Reviews to Write lists the reviews waiting on you (Team Reviews shows them all). Open one.',
          'Their numbers for the review period and their goals with results are on the page. Score each goal Met, Partly Met or Not Met, answer the same three questions, and pick one Overall Rating: Exceeds, Meets, Partly Meets or Below.',
          'Tick Ready for Promotion if it fits, and add a private note for HR if you need to. Neither is ever shown to the employee or printed on their copy.',
          'Under What should the focus be next?, Make This a Goal opens Add Goal for them with your answer as the title - nothing is saved until you click Add Goal.',
          'Click Submit. HR shares it with the employee.',
        ],
      },
    ],
    features: [
      { name: 'Overview', desc: 'Opens on the Time Clock, then one row of actions: My Tickets when maintenance work is assigned to you, Ask HR, Reimbursements, Purchase Request and Fill a Form when a form is yours to fill. Ask HR is the confidential HR desk: New Request offers Request a Letter (employment verification, salary, visa and more, when your company offers HR letters), Update a Document, Profile Change, Question for HR and Something Else. A request is a confidential HR ticket that only you, the people you add and HR can see. My Requests lists them with the answers from HR and your letters, and a red dot on Ask HR means HR has updated one you have not looked at yet (the request is marked Updated by HR). Under the row: your profile card (who you report to, your start date, and your contact and emergency details with Edit), assigned equipment and checkouts, My Schedule (its week line carries Time off this year - click the figure for the Time Off tab; how long you have been with us is on the Performance tab) and My Documents (signed documents, the files HR keeps for you and your paystubs, by folder). Only you see this page.' },
      { name: 'Documents to Sign', desc: 'At the top of Overview whenever a Nexus Sign document is waiting on your signature (an offer letter, a policy, an HR form). Click Review & Sign to sign it right here - the bell and the email open it for you. Time Sheets to sign stay on the Time Sheet tab.' },
      { name: 'Time Clock', desc: 'On Overview: Punch In, Start Break, End Break and Punch Out with a live dial for the shift you are on and where the punch was recorded. Beside it, your hours with a Today / This Week / Pay Period switch (it opens on Today and remembers your pick on this browser) - the total, days worked, daily average and breaks, then the punches of the day on a timeline or daily bars against an 8-hour line. Time Sheet opens every punch, day by day.' },
      { name: 'My Schedule', desc: 'On the Overview (your own shifts moved here from the Shifts module on 10/13/2026): a line that sums the week up - shifts, paid hours, time off and your next shift - then your days one by one; Request under a shift asks to swap, offer or release it (when your company allows it), Confirm shows when a manager asks you to confirm a newly shared schedule, past shifts show On Time, Late, Left Early or No-Show (tap to read), In your Outlook calendar (when your company has it on) and Subscribe in another calendar put your shifts in your calendar, weather calls on your days wait here for you to acknowledge (Text me when a weather call changes my shift turns your texts off), and My Availability opens under the week. The My Week | Team switch shows your group\'s week in the same card (it is also Team > Shifts).' },
      { name: 'Time Sheet', desc: 'Your hours this pay period, day by day. Sick, vacation and personal hours show on their own lines. A shift with a break shows as punch pairs: clock-in to the break, then the break end to clock-out, each with its hours, and the break between them. To ask for missing time, click Add on the day, pick its Type - Regular, Break, Sick, Vacation or Personal - set the start and end, and give a reason. Tick Clock In, Clock Out or both: still at work, ask for just the missing clock-in (today starts with Clock Out unticked) - once it is approved you are clocked in and punch out as usual. A time still to come cannot be asked for. Times are in your own timezone. The request shows on its day as Not Yet Approved until your approver decides. Add Note leaves a note on a day for your manager. Time Sheet Review & Signature sits at the top, then Change Requests This Period. Send to Manager asks your manager to look before the period ends (optional). A contractor\'s Time Sheet reads Rate, Amount and Monthly Fee instead of pay, and an Invoice card under Time Sheet Review & Signature shows the invoice drafted when the period is finalized, then when HR sent it, with its PDF. On a phone each day is its own card.' },
      { name: 'Time Off', desc: 'Request time off: a Reason (Personal, Sick, Vacation or Medical Appointment), the dates, and an optional Note. Keep this confidential shows your team only that you are out and the reason, never the note. Every request you have made is listed under My Requests as Pending, Approved, Rejected or Canceled, and you can cancel one that is pending or approved. If your manager cancels approved time off, you get a yellow notice and an email with a button to message them on Teams. When your company has Second Approval By HR on, a request your manager approved reads Awaiting HR Approval until HR decides. Past dates are grayed out - click Request for a Past Date to ask for one you missed. Your manager\'s manager is told about every request too.' },
      { name: 'Time Off Balances', desc: 'On Workday\'s Overview and at the top of the Time Off tab: your vacation and sick time, when your company has set up leave policies (Settings > Time Off & Leave > Leave Policies). Each figure is what you can still take - approved time off you have not taken yet is already counted out - with one line for time already booked, time waiting for approval and a use-by date. History on the Time Off tab lists every hour earned and taken. Sick and Personal draw from one balance. The request form shows what a request would leave you with. At the end of the leave year the company\'s Leave Year-End rule decides what carries over - Use It Or Lose It unless your company says otherwise.' },
      { name: 'Team Leave Calendar', desc: 'On the Time Off tab: one month of who is out on your team, with company holidays marked. A confidential request shows only as Out. On a phone it lists just the days that have something.' },
      { name: 'Your Salary Advances', desc: 'On your Time Sheet, read-only, when you have one: what was advanced, how it is repaid and each repayment line on your card. You do not ask for an advance yourself - your manager or HR asks on your behalf from your Time Sheet in People > Time.' },
      { name: 'Performance', desc: 'One page: My Numbers, My Goals, My Reviews and My 1:1s. When people report to you, a My Team switch shows them. Only you, the people you report to and HR see your page.' },
      { name: 'My Numbers', desc: 'On Workday > Performance: a short list of figures from what Nexus already records, for This Month, This Quarter or This Review. Nobody types them, and a number that does not apply to you (tickets, if you do not work tickets) is not shown. On-Time Arrival: shifts started on time. No-Shows: shifts missed with no clock-in. Hours vs Expected: hours worked against the hours expected. Time Sheets Signed On Time: approved Time Sheets signed within 3 days. Tasks Completed, Tasks On Time (finished on or before the due date) and Overdue Tasks Now. Tickets Resolved and Replies Within Target (first replies within the ticket target). Required Training Done: assigned courses and policies complete. Time off, sick days, leave, pay and HR requests are never used.' },
      { name: 'My Goals', desc: 'Up to five open goals. Each shows its progress, its target and its status - On Track, At Risk, Behind or Done, worked out by Nexus from progress and time, never picked. A goal measured by a Nexus number says so and needs no updates; until that number has something to show it reads No Data Yet. A goal you add is Proposed until your manager approves it. Archive a goal you no longer need - it stays in the history. Company and Department Goals shows the bigger goals yours can support (Add a Note or Link It to a Bigger Goal on the goal form).' },
      { name: 'My Reviews', desc: 'The reviews HR starts, twice a year: your self review while it is open, the shared review to acknowledge, and Past Reviews with the signed copies.' },
      { name: 'My 1:1s', desc: 'Your 1:1s with your manager: the agenda you both add to, shared notes and action items that become tasks. Your manager sets them up and they are in both your Teams calendars. Canceling one meeting cancels it in Teams too, and an ended 1:1 is read-only.' },
      { name: 'Location Tag', desc: 'Each punch shows the location you were at when you punched, judged by where the punch was made, even if you move between several locations in a day. A punch inside any of your company locations shows that site; a punch away from all of them shows Out of Location, and that time is never billed to the nearest site. A punch from a device with no GPS (a desktop) often gets only a rough location and shows Approx. Location, because it is too rough to tell which site you were at - punch from your phone for a precise one. A rough location that is nowhere near any site still shows Out of Location - unless the punch came from that location\'s own network: Nexus learns each location\'s internet address by itself from phone punches made inside its fence (two people, or three days), and a desktop\'s rough location (or none at all) from that network counts as at that site. A precise GPS location always decides, and Location Off stays Location Off. Remote and Hybrid staff can punch from anywhere (away from a site it shows Remote), and their location is still recorded. Click a location on the time sheet to see the punches of that shift on the map; a manager can also change the location of the punch from there.' },
      { name: 'Location Off at Clock-In', desc: 'A punch never waits for your location. If you clock in with location turned off, a red Needs Attention bar asks you to turn it on, with Turn On and Skip. Turn On asks your browser for your location (or shows the steps to allow it when it is blocked) and adds it to that clock-in. Skip keeps the clock-in as Location Off on your Time Sheet and lets your manager know. Works the same on a phone and a computer. People exempt from screen monitoring are never asked.' },
      { name: 'Clock in the Left Menu', desc: 'The time clock also sits in the left menu: Play punches in (or ends a break), Pause starts a break, Stop punches out. The dial fills toward 8 hours - green on the clock, amber on a break, red off - and clicking it opens the full clock.' },
      { name: 'Purchase Requests', desc: 'Formal requests for things the company does not have yet (moved here from Item Management on 10/22/2026), opened as a popup from the Purchase Request tile on the Overview. My Requests lists yours with their status, reason, reference link and history. Item Management managers also get Approvals: Approve and pick who purchases and fulfills it, or Reject with a reason. The person picked marks it Ordered, then Fulfill Without Adding (consumables, with a note) or Received - Add to Items, which opens the Add Item form prefilled and fulfills the request once the item is saved.' },
      { name: 'Delegate My Approvals', desc: 'At the bottom of the Time Off tab, collapsed. Only for days you have approved time off: pick who covers your approvals - your manager or someone above, a peer under the same manager, or someone at your level or above, never your own team - and the dates. Your approvals go to them for those days; you keep yours too.' },
      { name: 'California Meal and Rest Breaks', desc: 'For California staff only, hourly and salaried (on the California overtime rule, working in the US and not known to work outside California): the signing screen shows the statement "I was provided every meal and rest break California law requires.", the signed time sheet also carries "I did not suffer any work-related injury or illness during this pay period that I have not already reported to my supervisor.", and signing confirms both. Hourly staff on the California overtime rule who missed a break click Report a Missed Break instead of signing - pick the days and Meal or Rest; your manager adds the premium pay and sends it back to you.' },
    ],
    manager: {
      title: 'Managers & Admins',
      points: [
        'Time Sheets to Review is only in People > Time - your own Workday > Time Sheet tab lists just the time sheets waiting on your signature. A "For <name>" chip means you are covering that person\'s approvals.',
        'Time-off requests route to your approver. Managers review them from the Dashboard (Time Off to Review) and the bell.',
        'Team hours, punch fixes and payroll time sheets live in People > Time. The schedule itself is built in Team > Shift Planner.',
        'Administrators set locations (the geofence used for on-site checks) and holidays in Settings: Settings > Locations, and Settings > Time Off & Leave > Holiday Policies and each company\'s Holiday Calendar.',
      ],
    },
    tips: [
      'A red dot on a module in the left menu means something there is waiting on you - a request to approve, a document to sign, a schedule to confirm. Open the module and the tab with the red number is where it is; inside it, each item waiting on you sits in a red-tinted box with a red bar on its left. The dot and the box go away once you have acted.',
      'If you see "Your Punch Did Not Record", try again from a phone or a stable connection. Nothing was saved.',
      'If Nexus asks you to sign in again right after you press a punch button, your punch and your message are kept on the device and record by themselves once you are signed back in, at the time you pressed the button.',
      'Approved time off is not punched in for you automatically - to be paid for it, add it on your Time Sheet (Add on the day, Type Sick or Vacation). The one exception is India contractors on the India Contractor Policy: an approved Vacation or Sick request is paid leave with no punch, drawn only from its own balance.',
      'If Workday shows no clock and no Time Sheet tab, you are on a salaried, time-tracking-exempt setup - Nexus does not record punches or hours for you. (The Time Sheet tab still appears when there is something to sign or a salary advance to show you.) Raise a ticket if that is wrong.',
    ],
  },
  {
    id: 'reimbursements', name: 'Reimbursements', group: 'My Desk', icon: 'Receipt', view: 'myhr',
    tagline: 'Get paid back for company purchases you paid for yourself.',
    where: 'Workday > Reimbursements (the tile beside Ask HR). People > a person > Reimbursements for their history.',
    access: 'Everyone files. Whoever is picked approves (your manager unless you pick someone else). HR approves and pays, the same people who handle time sheets: your company\'s HR contact, an administrator or a Full HR grant.',
    purpose: 'When you pay for something on behalf of the company, file it with the receipt. The person you pick approves it, HR approves it and pays you back, and every step is recorded on the claim.',
    gains: [
      'One place for receipts - no more emailing photos around.',
      'You always know where your claim is and who has it.',
      'Managers and HR can open any past claim, with its receipts and history.',
    ],
    walkthroughs: [
      {
        title: 'File a Reimbursement',
        steps: [
          'Open Workday and click Reimbursements, beside Ask HR.',
          'Click + New. Say what you bought, the category (pick Other and say what it was if none fit), the amount and its currency, when and where, and what it was for.',
          'Pick who approves it, or leave My Manager.',
          'Attach the receipts. You can paste a screenshot with Ctrl+V. No receipt yet? Send it anyway and add the receipt once you have bought it.',
          'Click Send for Approval. Your approver gets a notification.',
        ],
      },
      {
        title: 'Approve One',
        steps: [
          'Open Workday > Reimbursements and pick To Approve.',
          'Open the receipts and check the details.',
          'Approve it, or add a note and Send Back (the employee fixes it and resubmits) or Reject it.',
        ],
      },
      {
        title: 'Approve and Pay (HR)',
        steps: [
          'Open Workday > Reimbursements and click Manage. To Approve holds the claims their approver approved.',
          'Check the receipts and Approve it - it moves to To Pay. Send Back and Reject work as above.',
          'Once the money has gone out, click Mark Paid and enter the date, the method and a reference.',
        ],
      },
    ],
    features: [
      { name: 'Reimbursements (Workday)', desc: 'File one and follow it; fix and resubmit one that was sent back; add receipts later.' },
      { name: 'To Approve', desc: 'The claims waiting on you as their approver.' },
      { name: 'Manage (HR)', desc: 'To Approve, To Pay and Paid, for the companies you are HR for.' },
      { name: 'Reimbursements on a Profile', desc: 'People > a person > Reimbursements: every claim one person has filed, with receipts and the history.' },
    ],
    tips: ['A claim is never deleted. Rejected and canceled claims stay on the record.', 'Receipts open through a short private link, only for the employee, the approver, their manager and HR.'],
  },
  {
    id: 'workforce-analytics', name: 'Workforce Analytics', group: 'My Desk', icon: 'MonitorDot', view: 'employee-tracking',
    tagline: 'Live coverage, activity, the weekly hours Scorecard, punch locations and company computers.',
    where: 'Team > Workforce Analytics',
    access: 'Administrator and Super Administrator, or anyone given the Workforce Analytics grant. The Scorecard tab alone opens with the Workforce Scorecard grant. Team is everyone\'s module, but its Workforce Analytics tab shows only for these people - a manager without a grant does not see it.',
    purpose: 'Workforce Analytics is the disclosed monitoring dashboard. It shows who is working right now, where each person last punched from, activity on enrolled company computers and screenshots taken under the company policy. Employees are told about it before they first clock in.',
    gains: [
      'Know at a glance who is working, on break or not clocked in.',
      'Spot punches made away from the location.',
      'Keep company computers enrolled and accounted for.',
    ],
    walkthroughs: [
      {
        title: 'See Who Is Working Now',
        steps: [
          'Open Team and pick the Workforce Analytics tab (only people with the grant see it). You land on Coverage.',
          'Filter by company, department, country or site status to narrow the list.',
          'Click a person to see their day. With a full grant, you can also watch their screen live.',
        ],
      },
      {
        title: 'Score Last Week\'s Hours',
        steps: [
          'Click the Scorecard tab. It opens on the last full week; use the arrows to move between weeks.',
          'Each hourly person shows their expected hours (published shift, else shift preset, else the standard day - US 8h, India 9h), the hours they punched, Sick / PTO leave, and a score with Absent, Short and Late day counts.',
          'Click a row for the day-by-day breakdown: holidays, approved time off and missing punches are written on the day.',
          'Click Email Me This Report to get the same scorecard in your inbox. Managers holding the grant also receive it automatically every week once Settings > Emails & Reminders > Workforce Scorecard is turned on.',
        ],
      },
      {
        title: 'Enroll a Company Computer',
        steps: [
          'Click the Computers tab.',
          'Click Copy Command to copy the install command.',
          'Run it on the computer. It appears in the list once the agent reports in.',
        ],
      },
    ],
    features: [
      { name: 'Coverage', desc: 'Live list of who is Working, On Break or Not Clocked In, with On Site and Out of Location tags.' },
      { name: 'Activity', desc: 'Time and activity per person across the day.' },
      { name: 'Scorecard', desc: 'Punched hours against expected hours for each hourly person, by week: On Track, Below Expected, Well Below, Absent, with the days that were excused and why. The same report goes to managers by email.' },
      { name: 'Locations', desc: 'A map of where each person last punched from.' },
      { name: 'Location Trail', desc: 'When a company turns on Location Trail While Clocked In (Settings > Workforce Analytics > Location Trail), the live position of each person on your team who is clocked in, and the trail of any one person for a chosen day with their punches on it. Workforce Analytics grant holders only: a manager without the grant, and every employee, never sees a trail (their own included).' },
      { name: 'Computers', desc: 'Company computers with the desktop agent. Copy the install or uninstall command here.' },
      { name: 'Screenshots', desc: 'Screenshots captured under the policy, shown by day, with the capture interval.' },
    ],
    manager: {
      title: 'Who Can Do What',
      points: [
        'A viewer grant lets you watch coverage, activity and locations.',
        'A full grant also allows remote control and managing devices and policies.',
        'The Workforce Scorecard grant is separate: Viewer scores your direct reports, Editor your whole reporting line, Full the whole company. Its weekly email, standard day and thresholds live in Settings > Emails & Reminders > Workforce Scorecard.',
        'The monitoring policy itself (whether work on company computers is captured, how often and what is tracked) is set per company in Settings > Workforce Analytics with the company picked. The app and website ratings behind the productive / neutral / unproductive split are Settings > Workforce Analytics > App & Website Ratings - the same list the Activity tab\'s Rate button opens.',
      ],
    },
    tips: [
      'Monitoring is disclosed. Every employee acknowledges it before their first punch.',
      'Monitoring Alerts never lists someone whose role is exempt from monitoring, and a desktop agent that has gone quiet is not an alert while the in-browser share is still capturing that person.',
      'The Locations map shows everyone who has punched with a location - including external staff and people still onboarding in People - until they are offboarded.',
    ],
  },
  {
    id: 'shifts', name: 'Team', group: 'My Desk', icon: 'Handshake', view: 'shifts',
    tagline: 'Reach anyone in the company and see your group\'s shifts; managers build and share the schedule.',
    where: 'Left menu > Team (managers: the Shift Planner tab); requests are decided in Dashboard > Approvals',
    access: 'Everyone sees Shifts and the Directory. Managers and above also get the Shift Planner (the grid) and decide requests in Dashboard > Approvals; department heads (and their backups) get Role Checklists, and managers and HR get Headcount when their company has Headcount Requests turned on (Settings > Hiring & Onboarding; off by default). Your own shifts are in Workday > My Schedule. Shift types and groups are in Settings > Shifts & Scheduling; staff ask for swaps, offers, releases and open shifts in Workday > Time Off once their company turns those on (they are off by default).',
    purpose: 'Team is everything about the people you work with. The Directory: find anyone, see who is on shift or off today, and reach them on Teams, by phone or by email. Shifts is your group\'s week, with you pinned at the top. Managers open Schedule to place shifts on a weekly grid, fill a whole group from a shift type in one go, post open shifts and Share when it is ready. Share lists every change and any rule warnings first, and once a day has started the grid shows who was on time, late, left early or did not show. Nothing reaches the team until it is shared.',
    gains: [
      'Find and reach anyone in the company, with who is in and who is off today.',
      'See who else is on this week without messaging your manager.',
      'Ask for an open shift, or swap, offer or release a shift, without messaging your manager (when your company turns requests on).',
      'Managers: plan the week on one grid, with daily and weekly hour totals as you go.',
      'Fill a group\'s schedule across a date range in one step instead of shift by shift.',
      'See time off, holidays and limited availability right on the grid before you schedule someone.',
      'Tell people only when their shifts change, by bell and email.',
      'Managers: see on the grid who was on time, late, left early or a no-show, and get a bell when someone has not clocked in.',
      'Catch short rest, too many days in a row and overtime before you share, not after.',
      'Get your shared shifts in Outlook or any calendar app, and confirm you have seen a new schedule.',
    ],
    walkthroughs: [
      {
        title: 'Check When You Work',
        steps: [
          'Open Workday from the left menu and find My Schedule on the Overview.',
          'Read your next shift and this week\'s hours at the top, then your week day by day.',
          'To see who else is on, open Team and click Shifts. You are pinned at the top, and a green dot marks who is on shift now.',
          'This week, each person also shows a live status from the time clock (Working, On Break with how long, or Clocked Out), and the line above the grid names who is on a break right now. It refreshes every minute.',
        ],
      },
      {
        title: 'Reach a Colleague',
        steps: [
          'Open Team from the left menu and click the Directory tab (the last one).',
          'Search a name, or browse by Departments, Reporting Line or Organizational Chart.',
          'Click the person, then Chat, Call or Email.',
        ],
      },
      {
        title: 'Swap, Offer or Release a Shift',
        steps: [
          'In Workday > My Schedule, click Request under one of your shifts and pick Swap, Offer or Release. Request shows only when your company has turned these on.',
          'Pick the teammate (and, for a swap, one of their shifts).',
          'Send it. A swap or an offer goes to your teammate first, then to a manager; a release goes to a manager, or straight to the open pool if your company needs no approval.',
        ],
      },
      {
        // Neil, Oct 28 2026: the guide said what Shifts is, not how to set a
        // team up - this is the whole path, start to finish.
        title: 'Set Up Your Team\'s Schedule (Start Here)',
        steps: [
          'Why it matters: Nexus can only tell a manager that someone is late, or has not shown up, when that person has a shift on the schedule. Every team needs its schedule set.',
          'Settings > Shifts & Scheduling > Shift Types: add one shift type for each set of hours your team works, with its unpaid break - for example Accounting - 8:30 AM to 5:30 PM, 60 minutes. Someone whose hours differ from the rest gets their own, for example Accounting - Urmi, 4:00 AM to 2:00 PM. Pick the time zone as a place (Pacific Time - Los Angeles); daylight saving then moves by itself.',
          'Settings > Shifts & Scheduling > Groups: make the team\'s group and add its people (or let it follow a department, where your Nexus has that).',
          'Team > Shift Planner: pick the team above the grid. Click the ... beside each person\'s name and choose their shift type under Usual Hours - "Usual" then shows under their name.',
          'Switch to Month and click Fill Automatically, then Fill Schedule: everyone gets their own usual hours for the whole month, except on approved days off.',
          'Click Save & Share. The team is told, and from then on late and no-show alerts work for them. Next month, Fill Automatically again (or Copy Week to bring a week forward).',
        ],
      },
      {
        title: 'Give One Person Different Hours',
        steps: [
          'If it is every week (for example they start 15 minutes later than the team): add a shift type with their hours in Settings > Shifts & Scheduling, then on Team > Shift Planner click the ... beside their name and pick it under Usual Hours. Fill Automatically gives them those hours from then on.',
          'If it is one day: double-click that day on their row, choose Custom, set the start and end, and click Save.',
          'Click Save & Share when you are done, so they see it.',
        ],
      },
      {
        title: 'Set Up a Shift Type and a Group',
        steps: [
          'Administrators: open Settings > Shifts & Scheduling. If you look after more than one company, pick it in the Applies To box at the top first - a shift type or group is either Shared With Every Company or belongs to one.',
          'Under Shift Types, click New Shift Type: a clear name (the grid shows it), a short code (used in exports and imports), color, start and end time, unpaid break, grace minutes, time zone and days. The paid hours a shift puts on the schedule (start to end, less the unpaid break) show under the times. Click Save.',
          'Under Groups, click New Group: name it, pick its members from the People list and any Schedulers, then click Save. For an outdoor crew, also pick its Work Site and Weather Deciders.',
          'To keep a group in step with a department, pick it under Department: everyone in that department joins the group by themselves and leaves it when they leave the department. People you add by hand stay.',
          'Open shifts are off for a new group. Tick Open Shifts on a group that posts unfilled shifts (Ops, retail); office teams leave it off. Open shifts already posted stay on the schedule.',
          'To send the group\'s BOD, EOD and break messages to Microsoft Teams, choose Group Chat or Channel under Microsoft Teams. Click Bind A Chat (or Bind A Channel, then pick the team\'s channel) and Save. Members must be in that chat, or in that team and channel, for their messages to post; in a channel each message is a new post. Every message Nexus posts to Teams (BOD, EOD, break and ticket updates) goes out as the person and ends with a small gray "Sent by Nexus" line, so it is easy to tell apart from something typed by hand.',
        ],
      },
      {
        title: "Let Someone Build a Team's Schedule Without Being a Manager",
        steps: [
          'Name the person a Scheduler on the team: Settings > Shifts & Scheduling > Groups, open the group, add them under Schedulers and Save.',
          'Give them Team access in an Access Group. Viewer opens Team > Shift Planner and shows the shared schedule of the teams they schedule. Editor also adds, edits, moves and deletes the shifts of those teams and shares the week. Full also clears a week, imports a file, changes who is on those teams, decides swaps, offers and weather calls, and renames and archives their teams.',
          'They stay an Employee. No level opens Time Sheets, pay, scheduled labor, shift types or Settings.',
        ],
      },
      {
        title: 'Fill a Week or a Month for a Team',
        steps: [
          'On Team > Shift Planner, pick the team in the box above the grid and the week or month, then click Fill Automatically.',
          'Apply To starts on that team and Shift on Each Person\'s Usual Hours, so everyone gets their own hours on their own days; the dates are the ones on screen (the whole month in Month view). Pick one shift type instead to put the same shift on everyone. Anyone with no usual hours is named.',
          'Click Fill Schedule. The shifts land as drafts, with a dashed border, until you click Save & Share.',
        ],
      },
      {
        title: 'Place or Change One Shift',
        steps: [
          'Double-click an empty day on a person\'s row (a single click only selects it, like a cell in Excel). Double-click a shift to change it.',
          'Pick a Shift Type or set the start, end and unpaid break, and add a label or note. If the shift breaks a rule or clashes with time off, Check before saving says why - you can still save.',
          'Click Save. Drag a shift to move it, or Ctrl-drag to copy it.',
        ],
      },
      {
        title: 'Save and Share the Schedule',
        steps: [
          'Click Save & Share. The number on it counts the changes your team has not seen yet; Discard beside it throws them all away instead. Leaving the Shift Planner or switching team with changes not shared asks Save & Share, Keep Editing or Discard.',
          'The dates and team on screen are picked; change them if you like, and choose who hears about it - only people whose shifts changed, or the whole team - then click Review.',
          'Read the changes and warnings (click one to see that shift on the grid), give a Reason For Sharing With Warnings if asked, and click Share. Staff see the shifts in Workday > My Schedule.',
        ],
      },
      {
        title: 'Handle a Shift Request',
        steps: [
          'Open Dashboard > Approvals and pick Shifts or Time Off. The number shows how many are waiting on you. On the Shift Planner, a line above the grid names the requests on the dates on screen - click one to open it in Approvals.',
          'Click Review to read the request: time off, a swap, an offer, an open shift or a release, with who else is off, who is on and the shifts it touches.',
          'Click Approve, or Decline with a note saying why. Time off with shared shifts inside it also offers Approve And Remove Shifts.',
        ],
      },
      {
        title: 'Ask to Hire Someone',
        steps: [
          'Open Team and click Headcount (managers, and anyone with a headcount request to decide). No Headcount tab means your company has Headcount Requests off - an administrator or HR turns them on in Settings > Hiring & Onboarding > Headcount Requests.',
          'Click New Headcount Request. Pick the company, the department and the role (Other for a role that does not exist yet), how many openings, the employment type, the target start date, the work site and why you need them.',
          'Click Send For Approval. The department\'s line approves it, then HR. Once HR approves, it becomes a Draft job opening in People > Hiring > Openings and you are told.',
        ],
      },
      {
        title: 'Make a Weather Call',
        steps: [
          'Weather calls are for the people of departments with Weather Calls on - Construction by default, every other department off. Turn a department on or off in Settings > Companies > Departments (10/29/2026). People of other departments on the same group are not on the call and keep their shifts and pay.',
          'When the weather watch sees major rain for a group, its deciders get a bell, and a rain icon shows on the day in Team > Shift Planner. Click either.',
          'A crew split between places that day (some at the yard, some on a jobsite) is called one place at a time: a tab per place, the rainiest first. A call made on one tab never touches the people working anywhere else.',
          'Untick anyone who can still work with pay, pick the call (Cancel the Day, Delay the Start, End Early, Move the Crew or Proceed as Planned) and give the crew a reason.',
          'Click Make the Call, then Confirm. Nexus changes the shifts and tells each person by bell, email, Teams and text; the call shows who has acknowledged, with Remind the Silent and Reinstate.',
        ],
      },
    ],
    features: [
      { name: 'Directory', desc: 'Reach anyone in the company (moved here from Support on 10/13/2026): Teams chat, call or video, email (opens Outlook in a new tab), phone numbers and who they report to. Every person shows whether they are on shift (On Shift, On Break, Off Shift, Off Today, On Leave, Holiday) and their Teams status (Available, Busy, On a Call, Away, Out of Office, Offline). Three lenses on the same people - Departments (A-Z, across every company), Reporting Line, and Organizational Chart (the company as a tree of cards you pan and zoom). Export PDF prints the people shown as a contact sheet with the reporting line. Filter by Everyone, My Team, Department Leads, Off Today or Pinned (star a person to pin them), or by company and office; Save Contact downloads their card. HR and administrators get a Manage button that shows what is still missing (managers, titles, photos, phones).' },
      { name: 'Shifts', desc: 'Everyone: your group\'s week, with you pinned at the top and open shifts you can ask to take when your company allows it. Your own week is Workday > My Schedule.' },
      { name: 'Requests From Staff', desc: 'In Workday > Time Off > Shift Requests: ask for an open shift, swap or offer a shift to a teammate, or release one to the open pool. Each kind is off until the company turns it on, and every request goes to a manager (a release can skip approval if the company chooses).' },
      { name: 'My Availability', desc: 'Workday > My Schedule > My Availability: when you can work each weekday, one-off Dates you cannot work (or only part of), and your Preferred and Most Hours Per Week. Managers see it on the grid as a guide; it never blocks a shift.' },
      { name: 'Add', desc: 'Managers and above: one button on the Shift Planner for a shift, an open shift, time off or a day note. Editing opens a panel on the right so the grid stays in view.' },
      { name: 'Shift Planner', desc: 'The grid: one row per person, grouped by shift group, with Day, Week and Month views, Today and the arrows to move around.' },
      { name: 'Open Shifts', desc: 'A row of shifts nobody holds yet, with how many spots each needs. Staff can ask to take one. Off for a group until it is turned on under Settings > Shifts & Scheduling > Groups (10/28/2026).' },
      { name: 'Cancel Time Off', desc: 'Managers and above: when plans change, click an approved leave bar on the Shift Planner and press and hold Cancel Time Off (a reason is optional and goes in the email). The person gets a yellow notice at the top of their screen and an email with a Message on Teams button to talk to you. A leave that has already started keeps the days already taken. Nexus then asks whether to add their usual shift on the days that are free again - they go in as drafts, and the person sees them when you Share the week. You cannot cancel your own time off here - use Workday > Time Off.' },
      { name: 'Fill Automatically', desc: 'A button on the Shift Planner toolbar (was Fill From Usual Hours under ...): gives each person on the team on screen their own usual hours across the dates on screen - a week, or the whole month in Month view - or one shift type to everyone. It can skip days a person has time off.' },
      { name: 'Copy Week', desc: 'Under the ... menu: copy a range of shifts to later dates, as many times as you need, with or without notes. It can skip days a person has time off.' },
      { name: 'Clear Week', desc: 'Under the ... menu: remove every shift in a date range. Drafts are deleted; shared shifts are marked for removal until you share.' },
      { name: 'Import', desc: 'A button on the Shift Planner toolbar: Download Template gives an Excel file with the columns to fill (Date, Employee or Email, Start, End and optional ones); choosing it back adds the shifts as drafts.' },
      { name: 'Customize', desc: 'Under the ... menu on the Shift Planner toolbar: search people, rows by group or location, a shift type filter, and what shows - groups, open shifts, conflicts, availability, pictures, Sunday, actuals, coverage, people without shifts, your shifts only and two weeks at a time.' },
      { name: 'Requests', desc: 'Decided in Dashboard > Approvals (moved from Team > Requests on 11/04/2026): the Time Off and Shifts filters show each request with its schedule - who else is off, who is on, the shared shifts inside a leave (Approve And Remove Shifts) and both shifts of a swap - plus what still waits on a teammate and what your team decided lately. On the Shift Planner a line above the grid names the requests on the dates on screen.' },
      { name: 'Role Checklists', desc: 'Only for the head (or backup) of a department, and HR. Pick one of your department\'s roles, then Onboarding, Promotion, Offboarding or Leave or Suspension, and add the extra steps that role needs - its training, its tools (for example Intacct Training for an accounting role). They are added after the company\'s own steps whenever someone in that role starts one of those checklists. Above the role\'s steps, Baseline (folded) lists the steps every hire at the company gets first - read-only, with where they are edited - so a role only adds what it needs on top; a role step with the same title as a baseline step is flagged in orange. Copy From… copies another role\'s steps in while you build: pick the role, which checklists, and Add (a step with the same title is skipped) or Replace. Remove All Steps takes them off again. Changes reach checklists already open too, and their tasks: a new step is added (with its subtask), a changed step that is still open takes the new title, owner, timing and conditions (an owner or date someone set by hand stays), and a step taken out is marked N/A with the note Removed from the template on its date - never deleted. Steps already done stay as they were. The save says how many open checklists it updated.' },
      { name: 'Headcount', desc: 'Off by default - a company turns it on in Settings > Hiring & Onboarding > Headcount Requests. Ask to hire before there is a candidate: New Headcount Request (company, department, role - or Other for a new role - number of openings, employment type, target start date, work site and a justification; a salary range is optional and only Pay & Benefits holders see it). Save Draft or Send For Approval. The head of the department\'s line approves it, then HR; approved, it becomes a Draft job opening in People > Hiring > Openings. Requests waiting on you are listed here too, with Approve and Decline Request.' },
      { name: 'Save & Share', desc: 'Share drafts, edits and removals in a date range with the team, and choose who is told. Review lists every change and warning per person first, and Recent Shares shows earlier shares made over warnings, with their reason. Until then the team keeps seeing the last shared version.' },
      { name: 'Actuals', desc: 'Past and running shifts show what the clock recorded: a colored bar and a letter (check for On Time, L Late, E Left Early, N No-Show), or Excused for time off and holidays. Hover, or tap on a phone, for the times; Customize > Actuals hides it. A line above the grid sums the week: scheduled against worked hours, with the Late, No-Show and Left Early counts.' },
      { name: 'No-Show Alerts', desc: 'When a shared shift has started, the grace has passed and nobody has clocked in after the No-Show Alert minutes (10 by default), the manager, backup manager and the group\'s schedulers get one bell per team and day, and one email. Set it, or 0 to turn it off, in Settings > Shifts & Scheduling > Attendance.' },
      { name: 'Overtime Alert', desc: 'Off by default. With Alert managers before overtime on (Settings > Shifts & Scheduling > Overtime Alerts, per company), the manager and backup manager get one bell, from the actual punches, when someone clocked in is 30 minutes from daily overtime (California rule only) or 2 hours from 40 weekly hours. Both leads can be changed.' },
      { name: 'Rules', desc: 'Settings > Shifts & Scheduling > Rules: Minimum Rest Between Shifts (10 hours), Most Days In A Row (6), Daily Overtime After (8, California rule only), Weekly Overtime After (40, payroll week Sunday to Saturday) and Most Hours Per Week (off). They warn on the grid and at Share and never block; 0 turns one off. Sharing over a warning, approved time off or a holiday asks for a reason (on by default) that only managers see, in the shift\'s History.' },
      { name: 'History', desc: 'Open a shift to see its History: who created, edited, shared, swapped or removed it, and when. Staff see only what was shared.' },
      { name: 'Confirm Schedule', desc: 'On by default: a share asks each person to Confirm in Workday > My Schedule. The grid shows a check beside everyone who has, and the 5 Of 8 Confirmed chip lists the rest, with Nudge and Nudge Everyone.' },
      { name: 'Outlook and Other Calendars', desc: 'Off by default, per company: Add shared shifts to people\'s Outlook calendars (Settings > Shifts & Scheduling > Sharing), shown as Free or Busy. Each person can keep shifts out with In your Outlook calendar on My Schedule; turning it off takes the events back off. Subscribe in another calendar gives a private link for Google or Apple Calendar; New Link stops the old one.' },
      { name: 'Open Shifts Across Teams', desc: 'Off by default, per company: open shifts from every team in the company are offered to everyone, marked Other Team.' },
      { name: 'Weather Call', desc: 'For outdoor crews. The weather watch reads the forecast over each group\'s scheduled hours at its work site: a heads-up icon on the day, and for major rain or a National Weather Service warning a bell to the group\'s Weather Deciders and the company\'s managers. A person makes the call - Nexus never cancels work on its own. A canceled day stays on the grid, struck through, and is unpaid. The watch runs for the companies picked in Settings > Shifts & Scheduling > Weather Alerts, and only for the people of departments with Weather Calls on (Settings > Companies > the company > Departments) - Construction by default, every other department off. The weather follows the jobsite (11/02/2026): pick a Jobsite on a shift (a Construction project, a company location, or + New Jobsite to add one from a name and its Google Maps link) and that shift is watched at the jobsite, with its own bell, its own rain mark on the shift and its own Weather Call tab. A shift with no jobsite, or one whose project has no address yet, uses the work site of the group.' },
      { name: 'Discard', desc: 'Beside Save & Share, once there is something not shared yet: throw away every change not shared yet, in every week - new drafts are removed, and edited or removed shifts go back to what the team sees.' },
      { name: 'Print and Export', desc: 'Print is a button on the Shift Planner toolbar; Export to Excel and Import are under the ... menu. Both use what is on screen.' },
      { name: 'Day Note', desc: 'A note on a day for everyone, e.g. "Inventory day - all hands".' },
      { name: 'Add Time Off', desc: 'Add time off for a person straight from the grid, approved now or left for Approvals.' },
      { name: 'Shift Types and Groups', desc: 'Settings > Shifts & Scheduling: shift types (time, unpaid break, grace, days, color, code, time zone), groups of people in the order they appear on the grid, a Work Site and Weather Deciders per group, and the shift settings: what staff may request and see, the team time zone, week start, Default Grace, attendance alerts, rules, sharing and time-off reasons. A company can have its own shift settings: pick it in the Applies To box, and Use the Defaults drops them.' },
    ],
    manager: {
      title: 'Who Can Do What',
      points: [
        'Everyone sees their own shifts (Workday > My Schedule) and their group\'s (Team > Shifts). The schedule itself is read-only for them.',
        'Managers and above see the Shift Planner and build and share schedules there; they decide requests in Dashboard > Approvals.',
        'Settings > Shifts & Scheduling > Requests & Visibility (per company) decides whether staff can request open shifts, swap, offer or release shifts and request time off, and what they see of teammates. Open shifts, swaps, offers, releases and cross-team open shifts stay off until turned on.',
        'On the grid, managers see what the clock recorded; anyone else sees only the status (On Time, Late, Left Early, No-Show).',
        'Shift types, groups and shift settings are changed by administrators; an administrator limited to one company changes only that company\'s own.',
      ],
    },
    tips: [
      'A dashed border means a draft the team cannot see yet, a small corner mark an edit not shared yet, and struck through a shift removed at the next share.',
      'When someone is offboarded in People, their future shifts come off the schedule (shared ones at the next share); past shifts stay as the record.',
      'No Teams status in the Directory means the Teams status permission is not granted yet - it is not an error.',
      'Scheduled hours leave out the unpaid break, so a 9:00 AM to 5:00 PM shift with a 30-minute lunch counts as 7:30 Hrs.',
      'The schedule works like Excel: click a shift or a day to select it (a box goes round it), move with the arrow keys, Ctrl+C or Ctrl+X the selected shift and Ctrl+V on the selected day to copy or move it. Ctrl+click more days first to paste a copy into all of them at once. Esc clears it.',
      'Conflicts To Review under the schedule lists every shift that may be a mistake, in plain words - outside someone\'s availability, overlapping another shift, on approved time off. Click one to see it.',
      'Days of approved full-day time off are grayed on the person row of the Shift Planner, so who is out reads at a glance. A request still waiting, part of a day off, or time off that was canceled leaves the day as it was.',
      'Limited Availability under a name means the person is off or only partly available on a day they usually work; days they never work (weekends off, say) do not count. Hover it for the days.',
      'The day chip "3 of 4 on" counts everyone on the team who usually works that day and is not off; contractors never get the over 40 hours warning.',
      'Copy Week and Fill Automatically skip days of APPROVED time off; a request still waiting does not take the day away - the shift goes in and Approve And Remove Shifts clears it if approved.',
      'Schedule opens on All Teams the first time, with every team folded - click a team to open it; pick a team and it opens there next time. The shift type codes no longer show on the grid - the shift type\'s name does.',
      'Shifts became its own module on 09/29/2026 and part of Team on 10/13/2026, when your own shifts moved to Workday > My Schedule. Old Shifts and Contact Directory links still land in the right place.',
    ],
  },
  {
    id: 'approvals', name: 'Approvals', group: 'My Desk', icon: 'Inbox', view: 'approvals', sub: 'approvals',
    tagline: 'Everything waiting on your decision, from every module, in one list.',
    where: 'Dashboard > Approvals',
    access: 'Managers, HR, administrators and anyone named as an approver see the Approvals tab; an employee sees it when something waits on them (a document to sign, an item to accept), under Yours To Do.',
    purpose: 'Approvals gathers every decision that is yours to make: time off, punch fixes, time sheets to review or sign, reimbursements, purchase requests, shift requests, hiring votes, Nexus Sign documents, workflow approvals, performance reviews to write, share or acknowledge, and goals your team proposed. Each row uses the module\'s own approval, so deciding here is the same as deciding in the module. The number beside Approvals in the left menu is the same count.',
    gains: [
      'Clear your approvals in one sitting instead of visiting each module.',
      'The request that has waited longest is at the top, so nothing is forgotten.',
      'Approve several simple requests at once, with one Undo.',
    ],
    walkthroughs: [
      {
        title: 'Clear Your Approvals',
        steps: [
          'Click Approvals in the left menu. The oldest request is at the top.',
          'Click a chip (Time Off, Time Sheets, Shifts, Money, Hiring, Signatures, People) to see one kind, or search by name, request or detail.',
          'Click Review on a row to read the full request, then decide there, or click Open In <module> to see it where it lives.',
          'Or decide straight from the row: Approve, Reject, Decline or Send Back. A Reject or Send Back asks for a note, which the person sees.',
          'Changed your mind? Click Undo within a few seconds - the decision is only sent once the Undo has gone.',
        ],
      },
      {
        title: 'Approve Several at Once',
        steps: [
          'Tick the rows whose yes is one click (rows that need more open with Review instead).',
          'Click Approve Selected. One Undo covers them all.',
        ],
      },
    ],
    features: [
      { name: 'Chips', desc: 'Filter by kind: Time Off, Time Sheets, Shifts, Money, Hiring, Signatures and People. Only kinds with something waiting show.' },
      { name: 'Sort and Priority', desc: 'Sort by Oldest First (the default), Newest First, Priority, Name (A-Z) or Kind, and narrow to Urgent, High And Up, Medium or Low. A request rises in priority as its date gets close or it waits a long time. Your choice is remembered.' },
      { name: 'Review', desc: 'Every row has a Review button: the person, the full request, the decision buttons and Open In <module>.' },
      { name: 'For <Name>', desc: 'A row marked For <name> is one you are covering while that person is away (Delegate My Approvals in Workday > Time Off).' },
      { name: 'Undo', desc: 'A decision leaves the list at once and is sent after a few seconds. Leaving the screen sends whatever is still waiting. If the module refuses it, the row comes back with the reason.' },
      { name: 'Refresh', desc: 'The list refreshes itself every minute while you are on it; Refresh reloads it now.' },
    ],
    manager: {
      title: 'Good To Know',
      points: [
        'Some requests need more than a click (a time sheet with pending punch fixes, a candidate decision with a comment): Review opens them, or Open In <module> takes you there.',
        'A workflow\'s Ask For Approval step lands here and in the bell, with its own options as buttons.',
      ],
    },
    tips: ['The bell still tells you about each new request; Approvals is where you decide them.'],
  },

  // ───────────────────────────── Work ─────────────────────────────
  {
    id: 'tasks', name: 'Tasks', group: 'Work', icon: 'CheckSquare', view: 'tasks',
    tagline: 'Plan, assign and track work across projects and teams.',
    where: 'Left menu > Tasks',
    access: 'Anyone whose job role or Access Group grants Tasks (most do)',
    purpose: 'Tasks is where work gets planned and done. Every task has an owner, a due date, a status and a priority, and it can hold comments, files and subtasks. Tasks are grouped into Projects, projects into Portfolios, and people into Teams.',
    gains: [
      'One list of everything assigned to you, across every project.',
      'Many ways to see the same work: List, Board, Calendar, Timeline, Dashboard and Files, plus Workload for managers.',
      'Nothing is lost in email. Comments, files and history stay on the task.',
      'Automatic reminders before things are due.',
    ],
    shot: 'tasks',
    walkthroughs: [
      {
        title: 'Add a Task in One Line',
        steps: [
          'Open Tasks (it opens on Home) and click the Tasks tab, your own list.',
          'Click the one-line box at the top of the list and type a title.',
          'Press Enter. Set the due date right on that line if you need one.',
        ],
      },
      {
        title: 'Create a Full Task',
        steps: [
          'Click Create.',
          'Fill in the title, description, assignee, project, due date and priority. Attach files or paste a screenshot with Ctrl+V.',
          'Click Create Task. The assignee is notified.',
        ],
      },
      {
        title: 'Work a Task',
        steps: [
          'Click a task row to open it.',
          'Change its status (Not Started, In Progress, Completed) or priority, and add a comment or file.',
          'Tick the checkbox to complete it.',
        ],
      },
      {
        title: 'See a Project Your Way',
        steps: [
          'Click the Projects tab and open a project.',
          'Switch between List, Board, Calendar, Timeline, Dashboard or Files at the top.',
          'On List or Board, group by status, priority, assignee, project or Custom (your own sections - click Add Section).',
        ],
      },
    ],
    features: [
      { name: 'Home', desc: 'Four tiles (Overdue, Due Today, This Week, In Progress) that switch the Tasks card, and the number of tasks that need you now - the same count as the dashboard. Then Tasks (grouped Today, Tomorrow, This Week, Later, with No Due Date folded away; Today, This Week or This Month picks the window), Updates (what other people did lately on tasks you are on or follow, and comments that mention you) and Bookmarks. Below them your own widgets: My Day, Week Ahead and By Priority (click a day or a bar to filter the Tasks card), Projects at Risk, Completed This Week, Teams, Team Workload and the Recycle Bin. Customize adds, removes and moves widgets (Move Up and Move Down work without a mouse).' },
      { name: 'Tasks', desc: 'Everything assigned to you across every project, with comment, attachment and subtask counts on each row. Switch between List, Board, Calendar, Dashboard, Files and Time (your logged time, a week at a time).' },
      { name: 'Projects', desc: 'Related work in one place. You see a project if it is open to the company or you were added (directly or through a team).' },
      { name: 'Portfolios', desc: 'Groups of projects, so leads can follow progress across several at once.' },
      { name: 'Teams', desc: 'Named groups of people. Attach a team to a project to give everyone access in one move.' },
      { name: 'Views', desc: 'A project shows List, Board, Calendar, Timeline, Dashboard and Files. Workload (who has how much) is for managers, in Manage > Task List.' },
      { name: 'Templates', desc: 'Save as Template (the task\'s menu) keeps a task with its subtasks and checklists, and Create > Template or Use Template builds a task or project from one in one step. Duplicate Task asks what to bring over.' },
      { name: 'Recurring Tasks', desc: 'Repeat daily, weekly, monthly, yearly, periodically (every so many days) or on a Custom rule such as the second Tuesday or the last day of the month, with an end date or a number of occurrences. Subtasks can repeat With Main Task, stay behind, or keep their own schedule.' },
      { name: 'Due Date Extensions', desc: 'The third and every later extension, or one more than a month past the first agreed date, waits for the requester or an assignee\'s manager to Approve it or Keep the old date. Until then the task keeps its date; Withdraw Request takes it back.' },
      { name: 'Subtasks', desc: 'New subtasks copy the main task\'s people, priority and fields, and each can have several assignees and its own due date. Drag the six dots to reorder them; Subtask of goes back to the main task.' },
      { name: 'Collaborators', desc: 'The Collaborators pickers list the people you share the most tasks with under Frequent, above All.' },
      { name: 'Bulk Actions', desc: 'Select rows (Ctrl, Cmd or Shift+click) to Assign, Move To, Move to Section, Set Field or Duplicate them all at once.' },
      { name: 'Time Tracking', desc: 'Start Timer or Log Time on a task to record effort (separate from the Time Clock). Each project\'s Time Tracking setting is Automatic, On or Off.' },
      { name: 'From Ticket', desc: 'A task made from a ticket links back to it (From Ticket on the task, and a From Ticket filter). The ticket\'s assignee is told when its last task is done.' },
      { name: 'Task Emails', desc: 'Routine task emails are bundled into one summary email instead of one per change. Mentions, urgent tasks and anything due today or tomorrow still arrive right away.' },
    ],
    manager: {
      title: 'Manage (Managers and Above)',
      points: [
        'The Manage button appears for Managers and above, and for anyone who holds Tasks at Full level. Changes there affect the module for everyone.',
        'Custom Fields and Custom Statuses extend what a task holds. Scope them to the projects that need them, and tick Required for a project to make the field required there.',
        'Templates decide how new work starts. Automation Rules react to changes on their own (for example, when a task is completed).',
        'Data Quality lists every open task missing a due date, project, priority or team, editable in the same table as the Task List.',
        'Reporting and Activity Log show what happened and who did it.',
      ],
    },
    tips: [
      'Scope custom fields to a project. Left unscoped, they appear on every project in the company.',
      'Replay the Tasks tour any time from the ? Help panel > Take the Tour.',
      'Double-click a column edge in the list to fit the column to its content.',
    ],
  },
  {
    id: 'tickets', name: 'Tickets', group: 'Work', icon: 'Ticket', view: 'tickets',
    tagline: 'The service desk queue: route, work and resolve requests from across the company.',
    where: 'Left menu > Tickets (agents). Everyone raises tickets from Help Center.',
    access: 'Desk agents with the Tickets grant. Anyone can raise a ticket from Help Center.',
    purpose: 'Tickets is the agent side of the help desk. Requests for IT, HR, facilities, finance apps and more arrive here with the right questions already answered. Each ticket has a type, priority, SLA due time, assignee and full thread. If you only need to ask for help, use Help Center instead. You do not need this module for that.',
    gains: [
      'Every request is in one queue, with nothing lost in email or chat.',
      'SLA timers show what is about to breach.',
      'Requesters see live status, so you get fewer "any update?" messages.',
      'Reports show volume, SLA performance and recurring issues.',
    ],
    shot: 'tickets',
    walkthroughs: [
      {
        title: 'Pick Up a Ticket',
        steps: [
          'Open Tickets and click the Unassigned tile (or the Assigned to Me tab).',
          'Click a row to open the full thread, attachments and history.',
          'Set yourself as the assignee. The status moves to In Progress on its own. From then on only the assignee, managers and Super Administrators can change the ticket - everyone else can still reply.',
          'Click Done. Nothing on an open ticket is saved or sent until you do.',
        ],
      },
      {
        title: 'Resolve a Ticket',
        steps: [
          'Reply in the thread. Use an Internal Note for anything the requester should not see.',
          'Click Mark Resolved and write what was done. A resolution is required to resolve or close a ticket.',
          'Click Done. Your reply, the new status and any other changes are saved together, and the requester gets one email and one Teams message about all of it. The requester is only messaged when their ticket is assigned, gets a reply (the message includes it), or is resolved or closed - other edits show in their bell only. An assignment is told by the assignees, never by whoever clicked Assign: the new assignee messages the requester that they have it, and on a reassignment the previous assignee also says who has it now.',
          'The requester confirms it (Confirm Resolution, then Done) and answers a 1 to 5 star satisfaction survey, or, while it is still Resolved, reopens it with a reason - once it is Closed it stays closed, and a problem that comes back is a new ticket. The survey result shows at the top of the Overview tab of the ticket.',
        ],
      },
      {
        title: 'Reply With a Saved Reply',
        steps: [
          'In the ticket\'s Conversation, click Saved Replies under the reply box.',
          'Search or pick a reply. Replies marked This Topic, written for this ticket\'s help topic, are listed first, and the preview already shows this ticket\'s details.',
          'Click Insert Reply. It goes into your reply for you to edit, and anything else in braces, like {order_number}, is left for you to fill in.',
          'Click Done to send it with your other changes. To add your own replies, click Manage in the Saved Replies window.',
        ],
      },
      {
        title: 'Save a Filtered View',
        steps: [
          'Click Filters and pick status, priority, type, SLA, department or service area.',
          'Click More and save it as a named view.',
          'Open it any time from Saved Views.',
        ],
      },
    ],
    features: [
      { name: 'Tabs', desc: 'All, My Requests, Assigned to Me, and (only when something is waiting) To Route and To Approve.' },
      { name: 'Tiles', desc: 'Live counts for Unassigned (first - tickets nobody is working), Open, SLA Breached, Resolved and Closed. While any ticket has no owner, the Unassigned tile turns amber and says Action Required. Click one to filter the list.' },
      { name: 'SLA Clocks', desc: 'Each ticket has two deadlines, both set from its priority: a first response and a resolution. Due Date shows the exact date and time, and every hour counts, weekends included. The clock shows Paused while the ticket is Waiting for User or awaiting approval, then picks up with the time it had left.' },
      { name: 'Respond By', desc: 'Under SLA Due Date in an open ticket, Respond By shows when the first reply is due. It changes to Responded once someone on the desk replies where the requester can see it (internal notes do not count), or to Response Overdue in red if nobody did in time.' },
      { name: 'Default Assignee', desc: 'A new ticket nobody assigned can go straight to a set person, chosen first by its help topic, then by its department. The ticket history says "Assigned to ... automatically". If that person can no longer take tickets, it waits unassigned and the history flags it in amber.' },
      { name: 'Saved Replies', desc: 'Answers the desk gives again and again. Insert one into your reply, filled in with the requester\'s name, the ticket number and your name, then edit it before you click Done. Personal replies are yours; shared ones are for the whole desk.' },
      { name: 'Collaborators', desc: 'Other people pulled in to help, on the create form and in the ticket. They can open it, reply and get its updates, and each one added gets a bell. Pick a Team to add a whole group at once, or save the people you picked as a team.' },
      { name: 'Screen Recordings', desc: "Raising a ticket, Record Screen and Attach File sit right under the description: record your screen (with your voice if you like), attach a file or press Ctrl+V to paste a screenshot. If the problem happens again later, open the ticket's Conversation and use Record Screen or Upload Attachment under the reply: the file is saved to the ticket's Attachments and a link to it goes in your reply when you click Done. Feature, service, access and change requests take files only." },
      { name: 'After You Submit', desc: 'The form turns into a confirmation: the ticket number, which team has it, when to expect a first reply and what happens next. Open Ticket goes straight to it, Copy Link copies a link you can share, and Create Another starts a fresh form.' },
      { name: 'List, Board, Reports', desc: 'A sortable table, drag-between-columns board, or charts of volume, SLA and time spent.' },
      { name: 'Ticket Types', desc: 'Incident, Bug Report, Feature Request, Access Request and Other, each with a one-line definition in the dropdown. Each asks only its own questions.' },
      { name: 'Help With', desc: 'What the ticket is about. The choices depend on the department: IT topics for IT, maintenance topics for Construction. Some topics have a Which One? list (Microsoft - Outlook, Teams, OneDrive; Nexus - its modules) to narrow it down. Other takes a short typed answer.' },
      { name: 'Property', desc: 'A ticket for a building or site team (Construction & Maintenance, Operations, site security) can name the Asset Management property it is about. The property\'s asset manager gets one bell about it. Other teams are never asked, so an HR or Payroll ticket can never show on a property.' },
      { name: 'Vendor and Cost', desc: 'Resolving a ticket that is on a property asks for an optional vendor and cost. They go on the property\'s maintenance record and its Total Spend. A resolved or closed property ticket is part of that property\'s maintenance history, so it cannot be deleted or moved to another property until it is reopened.' },
      { name: 'Ratings', desc: 'Every confirmed ticket carries the requester\'s 1 to 5 star rating. Reports show the average.' },
      { name: 'Approvals', desc: 'Some types go to an approver before anyone can be assigned. The approver does not need Tickets access: they get a bell and an email, and click Approve or Reject on the ticket. The SLA clock is paused while it waits, and a default assignee takes it once it is approved.' },
      { name: 'Linking', desc: 'Linked Tickets ties related tickets together (blocks, blocked by, duplicate). Under Tasks, Create Task from Ticket makes a task with the ticket\'s title, description, assignee, priority and collaborators, and Link Existing adds one you already have. When the last task is done, the assignee is told the ticket may be ready to resolve.' },
      { name: 'Export', desc: 'Export the currently filtered tickets to CSV, latest comment included.' },
      { name: 'Latest Comment', desc: 'The last column shows the newest reply on each ticket: the replier\'s picture, a line of what they said, and when. Click it to open the ticket on its conversation. Internal notes show a lock and are never shown to requesters.' },
      { name: 'Status Colors', desc: 'Open is gray (the normal state of a new ticket, not an alarm), In Progress is amber, purple is waiting on someone else (Waiting for User, Waiting for Vendor, On Hold), Resolved is green, Closed is a deeper green and Reopened is red. Elsewhere, red means a missed SLA or an Urgent priority.' },
    ],
    manager: {
      title: 'Desk Leads & Admins',
      points: [
        'To Route holds new tickets waiting for an owner. To Approve holds tickets waiting on your approval.',
        'While any open ticket has no assignee, everyone on that company\'s desk gets a Tickets to Assign priority notice - the yellow bar across the top of the screen - listing what is waiting. Open takes you to the Unassigned list. A new ticket brings the bar back, and it clears on its own once every ticket has someone. Add the My Open Tickets tile to your dashboard for the same count beside the tickets assigned to you and how many are past SLA.',
        'Settings > Tickets is the Ticket Manager, with tabs for Routing & Escalation (default agents, and for each company its departments - drag the grip to set the order requesters see them in, switch off any department that should not take tickets, and pick its Department Head and Default Assignee), Notifications, SLA & Ticket Types (the five ticket types - Incident, Bug Report, Feature Request, Access Request and Other - each with its label, hint and questions, switched on or off for Submit a Ticket, at least one on; SLA Target Hours (resolution) and First Response Target Hours for each priority; drag types and questions to reorder), and Help Topics (the "What do you need help with?" choices for each department and each optional Which One? list, plus a default assignee for each topic for each company - the person icon on the topic\'s row - that wins over the department\'s), Desk Access (which Tickets access level makes someone an agent or a supervisor, administrators only) and Saved Replies (the desk\'s ready-made answers - only supervisors add shared ones, and any agent keeps their own from Manage in a ticket).',
        'In Ticket Manager > Notifications, SLA breach alerts are on by default: in the bell only, one a day per person that lists their late tickets, sent to the assignee (or the desk if it is unassigned) and the department head. Due and overdue reminders are off until you switch them on. They go on Teams from the assignee\'s manager on the due date and every other business day while the ticket stays open, and after two unanswered ones the department head is copied.',
        'A default assignee must be someone on that company\'s ticket desk. Batch Create lines and scheduled maintenance tickets keep their own routing and are never assigned this way.',
        'Departments are the company\'s own list from Settings > Companies (pick the company) - the same one Tasks uses. Add, rename or delete them there; the Ticket Manager only turns each one on or off for tickets. The department head is one head for the whole of Nexus: setting it here or under Companies > the company > Departments changes the same one.',
        'Reports shows recurring issues, so you can fix the cause, not just the ticket.',
      ],
    },
    tips: [
      'Inside an open ticket, changes wait for Done. Close it without clicking Done and you are asked before they are thrown away.',
      'State and Priority can be changed straight from the list without opening the ticket.',
      'A green check at the end of a row means the ticket is resolved. To resolve one, open it and write what was done. Hover a row to follow it across a wide screen.',
      'Resolved and Closed tickets sit in a Completed section at the bottom that starts collapsed on every visit, so open work stays on top.',
      'If someone else changed a field while you were editing, Done asks first (Ticket Changed). Pick Keep Editing to look, or Save Anyway.',
    ],
  },
  {
    id: 'files', name: 'Files', group: 'Work', icon: 'HardDrive', view: 'documents', sub: 'documents-files', grant: 'egnyte',
    tagline: 'Browse, upload and search the company Egnyte drive without leaving Nexus.',
    where: 'Left menu > Files > Browse Files',
    access: 'Supervisors and above with the Files - Browse Files grant',
    purpose: 'Files is a window onto Egnyte, the company file store. Egnyte stays the one true copy. Nexus lists, previews, uploads and links files in place, using your own Egnyte permissions, so you see exactly what you would see in Egnyte itself.',
    gains: [
      'Find and open company files without switching apps.',
      'Upload straight into the right folder.',
      'Nothing is duplicated. Every change lands in Egnyte.',
    ],
    walkthroughs: [
      {
        title: 'Connect Once',
        steps: [
          'Open Files from the left menu.',
          'If you see "Connect Your Egnyte Account", click it and sign in to Egnyte.',
          'You land back in Nexus on your usual work folder.',
        ],
      },
      {
        title: 'Upload a File',
        steps: [
          'Open the folder you want.',
          'Click Upload to This Folder (or drag files onto the list).',
          'Wait for the upload to finish. The file appears in the list.',
        ],
      },
      {
        title: 'Preview and Share',
        steps: [
          'Click a file to preview it. Use the left and right arrow keys to move between files.',
          'Click More Actions to Download, Rename, Move, Copy or Copy Egnyte Link.',
        ],
      },
    ],
    features: [
      { name: 'Browse Files', desc: 'The folder browser, opening on your normal work folder. Search, sort by name, size or date, and resize columns.' },
      { name: 'Preview', desc: 'View files in Nexus. Files locked for editing in Egnyte are marked.' },
      { name: 'File Actions', desc: 'Open in Egnyte, Download, Rename, Move To, Copy To, Copy Egnyte Link, Edit Description and Delete.' },
    ],
    manager: {
      title: 'Admins',
      points: [
        'Folder Groups map teams to their Egnyte folders, so each person opens in the right place.',
        'Admins set where new property folders and signed documents are filed.',
      ],
    },
    tips: ['If a folder is missing, you probably do not have access to it in Egnyte. Ask the folder owner.'],
  },
  {
    id: 'documents', name: 'Documents', group: 'Work', icon: 'FileText', view: 'documents', sub: 'documents-browse', grant: 'documents',
    tagline: 'Create documents from templates, send them for e-signature and edit PDFs.',
    where: 'Left menu > Files > Documents',
    access: 'Supervisors and above with the Files grant',
    purpose: 'Documents is where company paperwork gets made and signed. Build a document from a template with merge fields filled in, send it through Nexus Sign for signature (inside or outside the company), and fix up PDFs with PDF Tools. Every signature has an audit trail.',
    gains: [
      'Offer letters, agreements and forms in minutes, not hours.',
      'E-signatures with a full audit trail. No printing or scanning.',
      'Track exactly who has viewed and signed.',
    ],
    shot: 'sign',
    walkthroughs: [
      {
        title: 'Find Your Way Around the Editor',
        steps: [
          'The editor has the same tabs as Word: File (export, print, version history, page setup), Home (clipboard, font, paragraph, the styles gallery, find, dictate), Insert (page break, table, picture, drawing, text box, signature block, variables, links, bookmarks, table of contents, header and footer, page numbers, symbols), Layout (margins, orientation, size, columns, breaks, line numbers, indents and spacing, page color, watermark), References (table of contents), Review (spelling, word count, accessibility), View (separate pages, reading view, zoom, ruler, navigation) and Help.',
          'A page is a page: text stops at the bottom margin and carries on at the top of the next sheet, and the header, footer and page number repeat on every sheet. Click a thumbnail in the Pages rail to jump to a sheet.',
          'The status bar under the page shows Page X of Y, the word count and the zoom. Full Screen (top right) folds the left menu away.',
          'Import a Word file with Import at the top of the editor, or with Import beside New Document on the Documents list: fonts, spacing, lists, tables, links, headers and footers come across as they were.',
          'An imported Word file lays out the way Word lays it out: the same words on each line, the same line spacing and the same page breaks. A font your computer does not have shows in the one Word would use in its place (Arial for most), so for an exact match the computer needs the document\'s own font - Aptos, the newer Office font, must be installed for an Aptos document to wrap exactly as in Word.',
          'Format Painter (Home tab), as in Word: put the cursor in text that looks right, click Format Painter, then select or click the text to paint. Double-click the button to paint several places; Esc stops.',
          'Pictures: click one and the Picture Format tab opens, with styles, a border color, Wrap Text (In Line with Text, Square Left, Square Right, Behind Text, In Front of Text), Align, Rotate and Flip, the size in inches with Lock aspect ratio, Crop (drag the edge handles; the picture keeps its size and the box shrinks; Esc finishes), Change Picture, Reset Picture and Alt Text. Right-click a picture for the same commands. All of it prints into the PDF and DOCX exports, and the crop, rotation, flips, border and wrap a Word file carries come across on import. A picture whose wrap is not In Line moves when you drag it; drag the corner grip to resize.',
          'Dictate (Home tab) types the words as you say them, revising the phrase as the browser hears more of it. Insert > Symbol holds the symbols and emoji in two tabs.',
        ],
      },
      {
        title: 'Send a Document for Signature',
        steps: [
          'Open Documents and click the Nexus Sign tab (or Send for Signature on the Dashboard).',
          'Drop in a PDF or Word file, or click Start From a Template.',
          'Add each signer\'s name and email, and a message.',
          'Drag Signature, Initials, Date Signed and other fields onto the page for each signer.',
          'Click Send. Signers get an email link and no login is needed.',
          'Signing: a bar pinned to the top of the screen always shows how many required fields are done (click it for the list of what is left) and Finish, which turns on once every required field is filled. The yellow START / NEXT tab walks through the fields, and Finish is also under the document.',
        ],
      },
      {
        title: 'Create a Document From a Template',
        steps: [
          'Click New Document on the Documents tab, or Use Template on the Templates tab.',
          'Pick a template, or Blank Document, and who it is for. Its name fills in as the template and the person.',
          'Fill in the details. Merge fields fill themselves. It is made from the wording last published.',
          'It opens beside the list. Send it for signature from there, or put it in a folder.',
          'To finish in Word: on the File tab of the editor click Open in Word. Word on your computer opens the same document (Export PDF and Export DOCX sit beside it). What you change in Word saves on your computer, not back into Nexus.',
          'Track Changes (Review tab), as in Word: Track Changes > For Everyone marks every insertion (underlined) and deletion (struck through) with who made it and when; Just Mine tracks in your browser only; Ctrl+Shift+E switches it. Markup View shows the marks on the page or only a bar in the margin. Accept and Reject work on the change at the cursor and move to the next, or on all changes at once; Previous and Next step through them. Mode: Editing, Reviewing (tracking on) or Viewing (read only). Exports print the accepted text; a Word file with tracked changes keeps them.',
        ],
      },
      {
        title: 'Add a Signature Block',
        steps: [
          'Open a template (or a document) and go to the Insert tab.',
          'Click the pen icon (Signature Block).',
          'Pick Who Signs Here - or type a new signer, such as Manager, and click Add Signer.',
          'Add a caption if you want one (it can use variables, like For {{company_legal}}), and choose whether to include the Name and Date lines.',
          'Click Insert Signature Block. When the document is sent for signature, that signer\'s signature, name and date fields are already on the line - nobody places boxes by hand.',
        ],
      },
      {
        title: "Find a Person's HR Documents",
        steps: [
          'Open Documents and pick HR Records in the list of views (shown to People editors only). They also appear in All Documents and the search.',
          'Every document an HR packet generated is listed - offer letters, NDAs, promotion letters, separation packages - with the person, the template version it came from and where it stands (In Review, Out For Signature, Signed...).',
          'Click a row to see it beside the list; Download gives you the document, and Open Signed Copy the sealed copy once it is signed. Documents that show pay open only with Pay & Benefits access.',
          'These records are never edited. To change the wording for future packets, click Open Template, edit it and Publish.',
        ],
      },
      {
        title: 'Publish Template Changes',
        steps: [
          'Edits to a template save as you type, but HR packets keep printing the last PUBLISHED version, so a half-finished edit never reaches a candidate.',
          'When the wording is final, click Publish Changes at the top of the template (a template that was never published shows Publish).',
          'Every HR packet that has not been sent yet switches to the new wording. Documents already out for signature never change.',
          'In the Templates list, Not Published and Unpublished Changes show which templates still need a Publish.',
          'A new template starts as a Draft: the top of the editor says Draft - Not Usable Yet with a Publish button. A Draft cannot make documents or go in an HR packet; Publish is the one step that makes it usable (v1). Later edits show as Unpublished Changes, and new documents and HR packets keep using the published wording until you click Publish Changes.',
        ],
      },
      {
        title: 'Use Variables in a Template',
        steps: [
          'A variable is a {{name}} in the text that changes per document. Insert one from Insert A Variable... on the toolbar, or browse them all with the Variables button (click or drag one onto the page). Typing {{name}} works too - Find Variables turns the text into a real variable.',
          'Built-in variables are filled by Nexus - nobody types them. The picker groups them by when they are filled: Filled From The Person (name, email, job title, address...), Filled From The Company (legal name, address, signatory...), Filled At The Offer / Hire (employment type, supervisor, offer expires, work schedule...), Filled At A Promotion (new title, effective date...), Filled At A Separation (last day...), Signers and Document (the date it is made). Custom Fields In This Template lists your own.',
          'Any other name is a custom field. Open Template Fields (the checklist icon) to set, for each one, who fills it and the type of answer: Whoever Makes The Document (typed in when a document is made), The New Hire (Intake Form) (asked on the intake form of the new hire, once however many documents print it) or HR At The Offer (asked on Make An Offer). Built-ins are listed there as Filled By Nexus, with where each comes from.',
          'Nexus guesses the type from the name: dates are Date, amounts are Currency, and ID or account numbers (PAN, GSTIN, SSN, passport, Aadhaar, license, IFSC, account, routing, ZIP, phone) are Text, never Number.',
          'The same field in two templates should mean the same thing. When another template already defines it, a new one starts from that setting and shows Same as in <that template>; if they differ, Defined Differently In <that template> has a Use The Same Setting button.',
        ],
      },
    ],
    features: [
      { name: 'Documents', desc: 'One list of every document you may see, with who it is for, where it stands, the company and the last update. The views on the left narrow it: Needs Me, All Documents, My Drafts, Out For Signature, Signed, HR Records (People editors), Archived and your folders. One search covers title, person, signer and tag. Click a row and it opens beside the list with the page, who signed and who is next, its versions, and Open, Download, Remind, Send For Signature, Folder And Tags, Duplicate, Archive and Delete (drafts, press and hold). Tick the box on several of your documents and click Delete: drafts are deleted for good and finished ones are archived, since only a draft can be deleted.' },
      { name: 'Templates', desc: 'A board of category cards (HR, Legal, Finance, Operations, Sales, Job Description, Offer Letter...) - a category with no templates has no card. Each card names its first templates and says whether anything still needs publishing; Open shows that category\'s list, and a template started there lands in it. Every template has one status: Draft, Published, Unpublished Changes or Archived. Use Template makes a document from what is published. Click a row for the page, its Category (change it any time, published or not), Publish, Edit, Change Department, Duplicate, Archive and Delete (press and hold). Tick the box on several rows to delete them at once - a template that documents were made from, or that a packet uses, is kept and named. The letterheads they print on are Settings > Branding & Email > Letterheads.' },
      { name: 'Nexus Sign', desc: 'Envelopes with statuses: Awaiting Signatures, Partially Executed, Fully Executed, Declined, Voided, Expired. Each signer shows Waiting, Notified, Viewed or Signed. Signed Time Sheets are not listed here: they open from the Time Sheet (Open Signed Copy) for the employee, the approving manager, the company HR contact, Full HR and Super Administrators only.' },
      { name: 'Signing Fields', desc: 'Signature, Initials, Name, Date Signed, Text, Checkbox, Dropdown, Radio and File Upload.' },
      { name: 'Electronic Signature Consent', desc: 'Before signing, each signer reads the electronic records disclosure and agrees to sign electronically. It names the company sending the document (its legal name from Settings > Companies), and the certificate records the exact text they agreed to.' },
      { name: 'Sign on Paper', desc: 'A signer can print, sign by hand and upload a scan instead.' },
      { name: 'PDF Tools', desc: 'Open a PDF full screen to add text, draw, add shapes and save.' },
    ],
    manager: {
      title: 'Managers & Admins',
      points: [
        'Set a template as the default for its type so everyone starts from the approved version.',
        'Copy a signer\'s link or fix their name, email or access code if they cannot open it.',
        'Envelopes that show pay (offer and promotion letters) can be downloaded, have their links copied, or have a signer changed only by people with Pay & Benefits access. Everyone in HR still sees their status.',
        'Signed documents are filed to Egnyte automatically.',
      ],
    },
    tips: ['Signers outside the company do not need a Nexus account. The emailed link is enough.'],
  },
  {
    id: 'credential-vault', name: 'Passwords', group: 'Work', icon: 'KeyRound', view: 'credvault',
    tagline: 'Shared company passwords, kept by their owners, opened by the people who need them.',
    where: 'Dashboard > Passwords',
    access: 'Anyone with the Passwords grant (listed as Passwords in Roles & Access). The grant is given on purpose per role; it is never part of a default bundle, and the tab shows only for people who hold it.',
    purpose: 'Passwords stores company logins so they are never shared in chat or spreadsheets. It is one list: a search box, one sentence and one row per login. On a computer each row lines up under Login, Username, Department, Owner and Status, and a click on a heading sorts the list by it. Every login has an owner and says who can open it: its department, a whole company, an Access Group or named people - or view only, for people who need to know a login exists. Everyone else with Passwords can see it exists and ask for timed access. Critical logins are opened only by their owners, the department head, admins and the people named on them. Your Personal Vault is a section of the same list, private, locked with your own password, and nobody else - admins included - can read it.',
    gains: [
      'No more passwords in email, chat or sticky notes.',
      'Every reveal, copy, share and change is logged, with who and when.',
      'Owners decide who gets in and for how long; access ends by itself.',
    ],
    walkthroughs: [
      {
        title: 'Copy a Password From the List',
        steps: [
          'Open Dashboard > Passwords. It lists every login you can open - your favorites first, then the ones you used lately, then the rest from A to Z. Search finds a login by any word on it: name, username, site, department, location, company, type, tier or owner. Press / to jump to the search box and Enter to open the first result.',
          'Each row has one button: Open when the login has a site, Copy when it does not. Point at the row (or tab to it) for User, Password and Code; on a phone they are all on the row. A login of your own department (in your own company, not Critical) copies straight away. For any other login, the first time in a while you confirm it is you with a code by text or email; after that the line above the list says "Verified until" and copies are instant.',
          'Click Open to copy the password and open the sign-in page in a new tab; the username is in the message. The clipboard clears itself 30 seconds after a copy.',
          'Click the row for everything else, in a sheet from the right: the password itself, the code, the link, notes, who has access and history. Copies and reveals are logged.',
        ],
      },
      {
        title: 'Ask for a Password You Cannot Open',
        steps: [
          'At the foot of the list, "more exist that you cannot open" unfolds the logins that are not shared with you (or are Critical); View Only rows show the login but not its password. A search finds them too.',
          'Click Request Access on the row and choose how long you need it.',
          'The owner, the department head or an admin approves it in Dashboard > Approvals. You get a bell notification, and the login sits on your list until the time runs out.',
        ],
      },
      {
        title: 'Share a Password You Own',
        steps: [
          'Open the login and click Share in the Access section.',
          'Pick people and/or whole departments, then a duration - a preset, or Until a Date. They see it on their own everyday list for that long.',
          'The Access section lists who has it and until when; End Access cuts it short.',
        ],
      },
      {
        title: 'Save Your Own Password',
        steps: [
          'Click + New > Personal Login, or Personal Vault at the end of the line above the list. The first time, choose a Personal Vault password.',
          'Fill in the name, username and password, then save. No one else can see it.',
          'The vault locks itself when the unlock window ends (Settings > Security), or when you click Lock Now.',
          'Tired of typing the password? After you unlock with it, choose Set Up Passkey - next time your fingerprint, face or PIN opens the vault.',
        ],
      },
    ],
    features: [
      { name: 'One List', desc: 'Only what you can open, favorites and recently used first, with one button on every row and the rest on hover. A state reads as words on the row ("rotation 12 days overdue"). Logins you cannot open sit folded at the bottom with Request Access.' },
      { name: 'The Sentence', desc: 'The line above the list counts what you can open, what is yours, what is shared with you, what needs attention and what has no backup owner. Click a phrase to see just those; click it again for the whole list. A phrase at zero is not shown. Requests waiting for you link to Dashboard > Approvals.' },
      { name: 'The "..." Menu', desc: 'Activity, Trash, Export for an Audit (owners, department heads and admins: who can open what, health by department and what rotates next in one Excel file - never a password), Select Several (move many logins to the trash at once) and the sorts (Name, Department, Owner, Oldest Rotation, Needs Attention First).' },
      { name: 'The Detail Sheet', desc: 'Everything about one login: sign-in, the code, link, notes, rotation, expiry, who has access, and its history.' },
      { name: 'Company, Department and Access Groups', desc: '+ New > Login starts on your own company and department. Company is a dropdown (one or more, or All Companies); Department then lists only the departments of the companies picked (one or more, or All Departments, meaning everyone at those companies). Access Groups is optional: none picked = everyone in those departments; pick groups to keep it to their members. These picks are who can access it, and the first department picked is the login home department (its head and backup head manage it). Who Can Access lists them all and adds named people. Expires On follows Rotate Every until you pick a date yourself, and Save marks anything to fix in red.' },
      { name: 'Who Can Open It', desc: 'Set on each login: its departments, everyone at a company, an Access Group, or named people - each able to open the password or view only. Once departments are picked, Access Groups lists only the groups with people in them (Show All Groups lists the rest). Nothing set = its own department. Critical logins ignore everything but named people. Critical and High are plain words on the row - how closely a login is guarded, not a problem.' },
      { name: 'Location', desc: 'A login that belongs to one site picks its Location from Settings > Locations (the company sites). The list shows it beside the department, and typing the site name in the search keeps the logins of one site.' },
      { name: 'Timed Sharing and Requests', desc: 'The owner, backup owner, department head or an admin shares - with the department head code unless you are the head or a Super Administrator. Pick companies and departments (both optional; All Departments = everyone at those companies), people, and people outside Nexus, for 1 hour to 7 days or until a date and hour you pick; others request the same way. A share shows on the list of a Nexus recipient until the time runs out, then leaves it. Every recipient gets a bell.' },
      { name: 'Sharing Outside Nexus', desc: 'Type the email of someone who is not in Nexus (and a mobile number if they should get the code by text). They get an email with Get Password Details: the page shows the login name, and the username, link and password only after a one-time code we send them - for 7 days at most, or until you press End Access. A Critical login goes outside only with a Super Administrator code. Every open, code and view is in Activity. When the share ends, the owner, backup owner and department head are asked to change the password, and the login shows Shared Outside until it changes.' },
      { name: 'Rotation and Expiry Alerts', desc: 'A login expires on its Expires On date or when its rotation falls due. The owner, backup owner and department head get an email and a bell 3 days before, 1 day before and on the day, then once a week while it stays expired. A weak, leaked or reused password alerts them once, then weekly. Changing the password stops the alerts. The previous password is kept for one rotation.' },
      { name: 'Department Head Code', desc: 'Adding, editing, moving to the trash, recovering, deleting, importing or handing over a login needs the OK of the head of its department: Save asks you to send them a code (by email and bell), and you type in the code they give you. One code covers your changes in that department for 10 minutes. The head, the backup head and Super Administrators need no code; a department with no head set asks the Super Administrators.' },
      { name: 'Strong Passwords Only', desc: 'A password that is weak, or that is on a public list of leaked passwords, cannot be saved - the Password field turns red with the reason. Use Generate. An import leaves such rows out and lists them. Nexus never offers a company password to the browser to save in a personal account.' },
      { name: 'Breach Check', desc: 'Every saved password is checked against Have I Been Pwned (only the first five characters of a scrambled code leave Nexus, never the password), and again every day. A leaked one shows Found in a Breach, and its owners get a bell. It means that exact password is on public lists of leaked passwords - even one you made up yourself, like a keyboard pattern, is often there. Change it with Generate.' },
      { name: 'Six-Digit Codes', desc: 'A login whose site asks for a 6-digit code can hold its authenticator key. Whoever can open the login sees the current code next to the password (and a Code button on the row), so nobody waits on one person\'s phone.' },
      { name: 'Where From', desc: 'Activity records the network address and browser of every reveal, copy and change.' },
      { name: 'Personal Vault', desc: 'The last phrase of the line above the list - click it to see only your own logins (it asks you to unlock first). Private, encrypted in your browser with your own password (12 characters or more) - nobody else, admins included, can read or recover it. Each row can carry a link, so Open copies the password and takes you to the site. When you set it up you get a one-time recovery key: save it, it is the only way back in if you forget the password.' },
      { name: 'Passkey Unlock', desc: 'Open your Personal Vault with your fingerprint, face or PIN instead of the password. Nexus offers it once on each device after a password unlock; Personal > Passkeys lists your passkeys, adds this device (with the password once more) and removes one. The passkey opens the same encrypted vault - your password and recovery key keep working. Starting over, or a new password through the recovery key, removes every passkey - add yours again after you unlock. It needs a browser and device that support passkeys with the PRF extension (recent Chrome, Edge and Safari); others keep the password.' },
      { name: 'Import and Trash', desc: '+ New > Import From a Spreadsheet: Download the Template first - its Company column lists your companies and its Department column only the departments of the company picked on that row. Any Excel or CSV file you already keep works too: match its columns to ours (guessed from the headers), review what is missing and what the vault already holds, pick a fallback department, a backup owner, a location and who can open them - the department each login lists plus any departments, companies, groups or people you add - and import. Removed logins sit in the Trash (under "...") until recovered or deleted for good. Deleting for good takes two people: whoever moved a login to the trash cannot also erase it while it has another owner - that owner (who gets a bell) or an admin confirms.' },
      { name: 'Activity', desc: 'Under "...". Your own actions and every action on the logins you own or manage, searchable by person, login, action and date. Admins see everything.' },
    ],
    manager: {
      title: 'Owners and Admins',
      points: [
        'The owner, the backup owner, the department head and backup head (Settings > Companies > Departments) and admins edit, share, recover and hand a credential to a new owner. Set a backup owner so nothing is stranded.',
        'When someone leaves, their credentials pass to the person who inherits their tasks, their backup role is cleared and their shared access ends.',
        'Requests are decided in Dashboard > Approvals by the owner, the department head or an admin - any of them; Approve asks for your code there. When a password changes, everyone who can open the credential gets a bell saying so.',
      ],
    },
    tips: [
      'Star the logins you use most; Favorites keeps them at the top of the list.',
      'Forgot your Personal Vault password? Click Unlock, then Forgot Password, and use your recovery key - every login stays. Without the recovery key you can only start over: after a code, everything in your Personal Vault is deleted.',
    ],
  },
  {
    id: 'workflows', name: 'Workflows', group: 'System', icon: 'Workflow', view: 'workflows',
    tagline: 'When something happens in Nexus, do something about it - without a developer.',
    where: 'Left menu > Workflows',
    access: 'Anyone with the Workflows grant. Viewer sees workflows and their runs; Editor builds and publishes their own; Full manages every workflow in their scope.',
    purpose: 'Workflows are automations that cross modules: a trigger (an event such as "time off is approved", a schedule, a date such as "14 days before probation ends", or a button), optional "only if" conditions, and ordered steps - send an email or a notification, create a task or a ticket, assign a checklist, ask someone for approval, wait, or run a step for each person in a list. Every run is recorded step by step, and everything automatic - workflows, Tasks automation rules and the built-in background jobs - is listed and switched off from one place.',
    gains: [
      'Reminders, hand-offs and follow-ups happen the same way every time, with nobody remembering to do them.',
      'Every workflow reads as plain English, so anyone can check what it does before it goes live.',
      'What ran, for whom and what it changed is on the Runs tab with a link to the record.',
    ],
    walkthroughs: [
      {
        title: 'Build a Workflow',
        steps: [
          'Open Workflows and click New Workflow, or pick a template on the Templates tab (Use Template copies it as a draft with the blanks to fill marked).',
          'In the When card pick the trigger: an event (grouped by module, searchable), a schedule, a date on a record, or Manual.',
          'Add Only If conditions when the workflow should run for some records only, then add steps from the Add Step menu. Each card shows a sentence of what it does.',
          'Click Test to run it against a recent event without sending anything; the trace shows which conditions passed and what each step would do.',
          'Click Publish. Every publish is a new version; Versions in the right rail compares and restores them.',
        ],
      },
      {
        title: 'Turn Things Off',
        steps: [
          'One workflow: Pause on its row or page; Resume brings it back.',
          'Every Tasks automation rule and every workflow in the company: the Automations tab, one switch per rule. Built-In Automations (the background jobs) are listed there too, each with what it does and the setting that controls it; a Super Administrator can switch any one off.',
          'Everything at once: Settings > Workflows > Pause All (Super Administrators). Every screen in the module shows who paused it and when; events still queue for 7 days so nothing recent is lost.',
        ],
      },
      {
        title: 'See What a Workflow Did',
        steps: [
          'Open the Runs tab. Runs lists one row per run; Actions lists every step that changed or sent something, newest first, with the record it touched.',
          'Filter by workflow, status or date, and click a row for the step timeline with each step\'s input and output.',
          'A failed run can be replayed from the drawer; a run waiting on an approval can be canceled.',
        ],
      },
    ],
    features: [
      { name: 'Overview', desc: 'What needs attention (paused by the system, failing, owner gone), the last 24 hours, recent runs, and the quick starts.' },
      { name: 'Workflows', desc: 'Mine, My Company or Every Company; name, trigger, scope, owner, status, runs in 7 days, last run; Pause, Resume, Duplicate and Archive on each row.' },
      { name: 'Builder', desc: 'When, Only If and Do cards that read as sentences; Settings, Test and Versions in the right rail; Describe It drafts a workflow from a sentence when AI is set up.' },
      { name: 'Automations', desc: 'Every workflow, every Tasks automation rule with its own switch, and the built-in background jobs with what they do and the setting that controls them.' },
      { name: 'Runs', desc: 'Runs and Actions views, filters, and a drawer with the step timeline, the event, Replay and Cancel.' },
      { name: 'Approvals', desc: 'An Ask For Approval step lands in the Approvals screen and the bell with its options as buttons.' },
      { name: 'Catalog', desc: 'Every trigger, field and action the app offers today, by module, with New markers.' },
    ],
    manager: {
      title: 'Owners and Super Administrators',
      points: [
        'A workflow runs as its owner: it can only do what the owner could do by hand, and a failed run always notifies the owner.',
        'Scope is one company or every company; Full-level users and Super Administrators may pause or re-own any workflow in their scope.',
        'Settings > Workflows holds the per-company switch, the run and recipient ceilings, the weekly owner digest and the webhook allow-list.',
      ],
    },
    tips: [
      'Test before Publish is required the first time a definition changes - the trace is the fastest way to see why a condition did not match.',
      'A step can be skipped without deleting it (the Skip toggle on its card); the run shows it as Skipped.',
      'Hours and dates in templates come out US style (MM/DD/YYYY, 12-hour) by themselves.',
    ],
  },

  // ───────────────────────────── Modules ─────────────────────────────
  {
    id: 'it', name: 'IT', group: 'Modules', icon: 'Monitor', view: 'it',
    tagline: 'Network health at every site, watched in one place.',
    where: 'Left menu > IT',
    access: 'Supervisors and above with the IT grant',
    purpose: 'IT shows the health of the company network (from UniFi). Problems show up here before someone has to report them.',
    gains: [
      'See offline devices and internet issues at every site immediately.',
    ],
    walkthroughs: [
      {
        title: 'Check the Network',
        steps: [
          'Open IT. You land on Network Dashboard.',
          'Check the Critical Notifications and WAN Connections cards for anything red (WAN Down, Packet Loss).',
          'Click a device to open it in UniFi.',
        ],
      },
    ],
    features: [
      { name: 'Network Dashboard', desc: 'Devices, clients, offline devices, internet issues, WAN status and firmware updates.' },
    ],
    manager: { title: 'Admins', points: ['Administrators also manage hardware in Item Management and access in Settings.'] },
    tips: [],
  },
  {
    id: 'construction', name: 'Construction', group: 'Modules', icon: 'HardHat', view: 'ops',
    tagline: 'Jobsite projects, daily logs, RFIs, submittals and milestones.',
    where: 'Left menu > Construction',
    access: 'Anyone assigned to a jobsite, plus the construction team',
    purpose: 'Construction runs each jobsite. Field crews file daily logs from their phones (hours, crew size, notes, photos), and Nexus writes an AI summary for the project manager to review. RFIs, submittals and milestones track the paperwork and the schedule.',
    gains: [
      'Daily logs from the field without paperwork.',
      'New Project places the jobsite from its Google Maps link, like a work site: the exact point is shown on the map (the pin can be fine-tuned) and the weather is read there.',
      'The weather at every jobsite - its own address, not yours - with the first wet hour and a red flag when rain, wind or heat puts the day at risk.',
      'Everyone on a jobsite hears the weather there for tomorrow the evening before (a bell and an email, one for all their sites), and again in the morning only if it changed.',
      'Everyone scheduled at a jobsite hears its weather too, listed on the project or not, and a shift at a jobsite gets its own rain alert and Weather Call instead of the one for the yard (Shifts, Jobsite on the shift).',
      'Project managers see every site\'s progress in one dashboard.',
      'Questions (RFIs) and submittals are tracked with who has the ball.',
    ],
    walkthroughs: [
      {
        title: 'File a Daily Log (Field Crew)',
        steps: [
          'Open Construction and click the Site Activity tab.',
          'Pick your project and fill in hours worked, crew size and what happened. Add photos.',
          'Submit it. Your project manager is notified that it is ready to review.',
        ],
      },
      {
        title: 'Review a Daily Log (Project Manager)',
        steps: [
          'Click the bell alert "Daily Log Ready to Review", or open the project.',
          'Read the AI summary. Click to see what the worker originally wrote.',
          'Approve it, or send it back with a note.',
        ],
      },
      {
        title: 'Publish the Weekly Report (Project Manager)',
        steps: [
          'Open Construction > Site Activity and pick the project.',
          'Under Weekly Reports, click Generate This Week.',
          'Fix any section in place, then click Publish.',
        ],
      },
    ],
    features: [
      { name: 'Project Dashboard', desc: 'Active projects with phase progress, milestones and recent activity. New Project starts one.' },
      { name: 'Site Activity', desc: 'The daily log feed across your jobsites.' },
      { name: 'Daily Logs', desc: 'Hours, crew size, notes and photos, with an AI summary. Logs filed outside the jobsite geofence are flagged (advisory only).' },
      { name: 'Weekly Reports', desc: 'On Site Activity, Generate This Week drafts a report from the approved daily logs. Edit any section (the original is one click away), download a PDF, then Publish. A published report is frozen, and later edits make a new version.' },
      { name: 'RFIs', desc: 'Questions to the design team, with Ball In Court, response due date and the answer.' },
      { name: 'Submittals', desc: 'Material and product approvals by spec section: Draft, Submitted, In Review, Approved.' },
      { name: 'Milestones', desc: 'Target date versus actual date for each project milestone.' },
    ],
    manager: {
      title: 'Project Managers',
      points: [
        'Create projects and add workers. A worker only sees the projects they are on.',
        'Review, approve or send back daily logs.',
      ],
    },
    tips: [
      'Not on any project? You will see an empty list. Ask your project manager to add you.',
    ],
  },
  {
    id: 'operations', name: 'Operations', group: 'Modules', icon: 'Store', view: 'operations',
    tagline: 'Storage facility figures from Cubby: occupancy, collections, pricing, rent changes and reports.',
    where: 'Left menu > Operations',
    access: 'Supervisors and above with the Operations grant. Customer Map and ECRI Management are for managers and above, or an Operations Full grant.',
    purpose: 'Operations shows how every storage facility is doing, read from Cubby. Nexus copies Cubby every 15 minutes: payments, leases and tenant changes stay in Cubby, and every tenant name opens their record there. The bar across the top is five menus - Dashboard, Facilities, Pricing, ECRI Management and Reports - and each screen follows the one Facility box (All Facilities or one) and, where it matters, a Period.',
    gains: [
      'Occupancy, rent roll, past due and move-ins across every facility in one place.',
      'Every number and chart bar opens the list behind it.',
      'Our rates against the comp set, with a suggested rate and ranked pricing insights.',
      'Rent changes for existing tenants, planned and tracked from draft to applied.',
      'Reports to download, schedule by email or build yourself.',
    ],
    walkthroughs: [
      {
        title: 'Check a Facility',
        steps: [
          'Open Operations. You land on Dashboard > Overview.',
          'Pick a facility in the Facility box, or keep All Facilities.',
          'Pick the Period (This Month by default) for move-ins, collections and failed payments.',
          'Click a number or a chart bar to open the list behind it.',
        ],
      },
      {
        title: 'Chase Past-Due Tenants',
        steps: [
          'Open Facilities > Collections.',
          'Click a bar on Past Due by Age to list the tenants in it.',
          'Click a name to open the tenant in Cubby.',
        ],
      },
      {
        title: 'Compare Rates With the Market',
        steps: [
          'Open Pricing > CMA Overview and pick one facility.',
          'Read our street rate by unit size against the comp set - market low, median and high - and the suggested rate.',
          'Add or change the competitors you track, or record a rate you got by phone or a drive-by, in Pricing > Comp Set & Manual Entry.',
          'See how rates moved in Pricing > Rate History, and decide the new rates in Pricing > Review & Push.',
        ],
      },
      {
        title: 'Plan a Rent Change for Existing Tenants',
        steps: [
          'Open ECRI Management > Tenants: each tenant\'s rent against today\'s street rate, how long they have stayed, their last rent change and their balance.',
          'Save a strategy in ECRI Management > Strategies and apply it to a unit type or to chosen tenants.',
          'Follow each batch in ECRI Management > Rent Changes, from Draft to Approved, Notified and Applied. Nexus never emails a tenant: print the notice letters or use the mail-merge export.',
        ],
      },
      {
        title: 'Get a Report by Email',
        steps: [
          'Open Reports > Reports Center and find the report (search, your favorites, or Monthly Required at the top).',
          'Open it to read it as a table, set its columns and filters, then Export it as Excel, CSV or PDF - or Memorize it to rerun it the same way.',
          'Click Schedule on its row to email it on a schedule to people you pick (once scheduled reports are switched on); Reports > Scheduled lists every schedule, with Send Now.',
        ],
      },
    ],
    features: [
      { name: 'Dashboard', desc: 'Overview (units by facility, Needs Attention, rented units over time, move-ins and move-outs, and the Facility Scorecard), Ops Budget (each site against plan and last year), Portfolio (the Daily Flash for any set of properties you pick), Site Map (the facility\'s 3D site model with Occupancy, Days Vacant, Market and Maintenance layers) and Customer Map (where each facility\'s customers live, with the trade area figures - nothing personal behind a dot).' },
      { name: 'Facilities', desc: 'Collections (Past Due by Age, Tenants Past Due, Failed Payments in the last 31 days, the past-due balance over time), Units & Pricing (unit types by empty rent, Tenants Under Street Rate, Off-Market Units with the reason) and Facility Tasks (overlocks to place, locks to remove, open tasks and leads from Cubby, scheduled move-outs and upcoming move-ins).' },
      { name: 'Revenue Management', desc: 'One menu with two sections. Rate Management: the CMA in four screens - CMA Overview, Comp Set & Manual Entry, Rate History, Review & Push - then Pricing Insights (ranked insights from Cubby\'s pricing, the rent roll and the market) with Competitive Pricing, Trends, Standard Rates, ECRI, Revenue at Risk and Discounts. Competitor rates come from the StorTrack feed, each competitor\'s own pricing page (read once a day) and rates people record by hand. The suggested rate is the market median moved by how full we are, held to a 10% step.' },
      { name: 'ECRI Management', desc: 'The second section of Revenue Management - rent changes for existing tenants: Tenants (each with their rate history and a comments log), Strategies and Rent Changes (batches from Draft to Applied). Managers and above, or an Operations Full grant.' },
      { name: 'Reports', desc: 'Reports Center (Monthly Required pinned on top, your Memorized Reports - a report saved with its filters and columns, rerun in one click - then every report: open it as a table, add preset columns, show, hide, reorder, sort and filter columns, Export as Excel, CSV or PDF), Scheduled (reports emailed on a schedule), Report Builder (your own metrics from a dataset, saved, shared and scheduled) and Quick Exports (every list on the other screens, plus Cubby\'s Rent Roll and Aged Receivables).' },
      { name: 'Find a Unit or Tenant', desc: 'The search box at the top looks across every facility.' },
      { name: 'Refresh', desc: 'Asks Cubby for a fresh copy now. The header shows when the last sync ran.' },
      { name: 'Settings', desc: 'Push to Cubby (off by default) and the Unit Rules - which unit types are mailboxes, and which records are not units at all - are Settings > Operations.' },
    ],
    manager: {
      title: 'Note',
      points: [
        'Nexus reads Cubby; payments, leases and tenant edits are made in Cubby. Rates and rent changes go back to Cubby only when an administrator turns on Push to Cubby in Settings > Operations (off by default) - until then they are planned in Nexus and entered in Cubby by hand.',
        'If Cubby is not connected the screen says so. The Nexus team adds the Cubby API key on the server.',
      ],
    },
    tips: [
      'Occupancy, rent and balances are always as of today. The Period changes only move-ins, collections and failed payments.',
      'Market Rates is now Pricing > CMA Overview; old links still land there.',
    ],
  },
  {
    id: 'item-management', name: 'Item Management', group: 'Modules', icon: 'Package', view: 'inventory',
    tagline: 'Borrow equipment, return it, and see what is assigned to you.',
    where: 'Left menu > Item Management',
    access: 'Everyone. Managing the catalog needs an Editor grant.',
    purpose: 'Item Management tracks every physical company item: laptops, tools, vehicles, keys. There are two kinds. Temporary items are borrowed and returned (checkouts). Permanent items are assigned to you to keep (assignments). Photos are taken at handover and return, so everyone has proof of condition.',
    gains: [
      'Request equipment like online shopping: add to cart, check out.',
      'Always know what you have and when it is due back.',
      'Photo evidence at every handover protects you if something was already damaged.',
    ],
    shot: 'items',
    walkthroughs: [
      {
        title: 'Borrow an Item',
        steps: [
          'Open Item Management and click Check Out an Item.',
          'Find the item (search or filter) and click Add to Cart.',
          'Click Cart (top right), give a reason and dates, and submit.',
          'After approval, the allocator hands it over with a photo. Click Confirm Receipt when you have it.',
        ],
      },
      {
        title: 'Return or Extend',
        steps: [
          'Click Return or Extend (or the My Checkouts tab).',
          'Click Return Item and add a photo of its condition. Paste one with Ctrl+V if you like.',
          'Or click Request Extension to ask for more time.',
        ],
      },
      {
        title: 'Accept Equipment Assigned to You',
        steps: [
          'Click the bell alert about the assignment, or open My Checkouts > Permanent.',
          'Click Confirm You Have It. A photo is optional.',
        ],
      },
      {
        title: 'Need Something Not in the Catalog?',
        steps: [
          'Purchase requests live in Workday now: click Purchase Request on the Workday Overview to open them in a popup.',
          'Click New Purchase Request, fill in the item, quantity, reason and a reference link, then submit for approval.',
        ],
      },
    ],
    features: [
      { name: 'Browse Catalog', tour: ['Browse Catalog', 'Check Out an Item'], desc: 'Everything available to check out, with photos, filters and search.' },
      { name: 'Cart', desc: 'Collect several items and request them in one go.' },
      { name: 'My Checkouts', tour: ['My Checkouts', 'Return or Extend'], desc: 'Active, Past and Permanent tabs: what you have now, what you had, and what is assigned to you.' },
      { name: 'Checkout Stages', desc: 'Requested, Approved, Awaiting Handover, In Use, Returned. The due date counts from handover, not from the request.' },
      { name: 'Permanent Returns', desc: 'Return an assigned item normally, report it dead, report it lost, or return it for reassignment.' },
      { name: 'To Hand Over', desc: 'For allocators: items waiting for you to hand over with a photo.' },
    ],
    manager: {
      title: 'Managers, Supervisors & Admins',
      points: [
        'Managers approve or reject checkout requests. Supervisors hand items over and confirm returns.',
        'Manage tab: Add Item, Edit Item, Import Items From CSV or Excel, Export Report, assign to a person or location, and the Recycle Bin.',
        'Who Has What shows holdings by person or location. Send Alert nudges someone about an overdue item.',
        'Activity Log records every change with who and when, and most changes can be undone.',
        'Admins set item types and custom fields in Settings > Items & Equipment.',
      ],
    },
    tips: [
      'Lost-item reports are the only return that does not need a photo.',
      'Warranty and serial details live on the item itself. There is no separate asset list.',
    ],
  },
  {
    id: 'asset-management', name: 'Asset Management', group: 'Modules', icon: 'Home', view: 'property-asset',
    tagline: 'Every property, vehicle and piece of heavy equipment, with its records and deadlines.',
    where: 'Left menu > Asset Management',
    access: 'Supervisors and above with the Asset Management grant. Private assets are seen only by the company officers.',
    purpose: 'Asset Management holds the company\'s assets: properties and real estate, vehicles and heavy equipment. Each asset opens a full record - its details, its records (warranties, inspections, documents, utilities, vendors, permits, or service and odometer for a vehicle), maintenance and a timeline. Dates that matter (policy expirations, inspections, warranty ends) are tracked so nothing lapses, and every change is kept in the Activity Log.',
    gains: [
      'Everything about an asset in one record, not ten spreadsheets.',
      'Warning before an insurance policy, warranty or inspection lapses.',
      'Data Gaps shows what is still missing on each asset.',
      'Nothing is lost: deleted assets wait in Trash, and the Activity Log keeps every change.',
    ],
    walkthroughs: [
      {
        title: 'Add an Asset',
        steps: [
          'Open Asset Management. You land on the portfolio.',
          'Click Add Asset. Pick the Asset Class: Property / Real Estate, Vehicle or Heavy Equipment.',
          'Give it a name and one address line (a vehicle or a piece of equipment has a home base instead), pick its type and stage, and click Create Asset. Nexus splits the city, state and ZIP out of the address for you.',
          'Fill in the rest on the asset itself - the Data Gaps card on its Overview lists what is still empty. Many at once? Use Import From a Spreadsheet in the portfolio\'s more menu.',
        ],
      },
      {
        title: 'Open and Update an Asset',
        steps: [
          'Click an asset in the portfolio (Tiles, List or the Map), or search for it.',
          'Use the strip across the top: Overview, Maintenance, Records and Timeline for a property; Overview and Records for a vehicle or equipment. Under Records, pick the collection (for example Warranties or Inspections). Plans & Docs is always first in the list; a collection with nothing in it yet shows as an Add row below.',
          'On the Overview, the Details card holds the asset\'s fields: change them and click Save Changes (Cancel drops them). Rows in Records are added and changed in place.',
          'Only what you changed is saved. If someone else changed the same row first, Nexus keeps theirs, reloads and says so - your version is kept on this device for the session.',
        ],
      },
      {
        title: 'Raise Tickets for a Property',
        steps: [
          'Open the property and go to Maintenance.',
          'Click Create New Ticket for one issue, or Batch Create (in the more menu) to log several line by line. The property is filled in and cannot be changed, and only building and site teams are offered.',
          'Open Tickets lists everything still being worked at the property, including tickets raised from Help Center or Tickets for it. Closed Tickets is its maintenance history.',
          'The property stays fixed on those tickets - in Help Center and Tickets too.',
        ],
      },
      {
        title: 'Add a Resolved Ticket to the Maintenance Record',
        steps: [
          'When a ticket at your property is resolved you get a bell. Open the property > Maintenance > Needs Action.',
          'Click Add to Maintenance Record. The form is filled in from the ticket: service date, system, work performed, vendor and cost. Attach the invoice (or press Ctrl+V to paste it) and add notes.',
          'There is no status - adding it closes the ticket and it joins the Maintenance Log and Total Spend.',
          'On the original ticket you can set Next Service Due and how often it repeats (one time, or every so many weeks, months or years). You are reminded 15 days before; if nobody opens the ticket by the due date, one opens automatically with the same details, and the next date is scheduled.',
          'Preventive Maintenance shows each service: the original ticket and every ticket it opened underneath, with date and cost and a total. Edit the schedule, Stop it, or Open Ticket Now to start early.',
        ],
      },
      {
        title: 'Set Up Preventive Maintenance',
        steps: [
          'Open the property > Maintenance > Preventive Maintenance and click New Schedule.',
          'Name it, then pick how it repeats: Fixed Dates (every month on the 1st, weekly on Monday, quarterly), After Each Completion (the next one is due a set time after the last ticket is done), or By Meter (a vehicle\'s odometer or an equipment\'s hour meter, read from its record).',
          'Pick the team that does the work, the topic, the checklist steps and how many days early the ticket opens. The service desk can also name who each ticket goes to.',
          'Each time one comes due, one ticket is filed for the team at the property, with the checklist and the due date. Closing it adds it to the Maintenance Log. An overdue ticket shows in red here and in the Tickets desk\'s Preventive queue.',
          'Print Tags prints a QR tag for the site and for each piece of equipment its schedules name. Scanning one on a phone shows the open tickets there and a Report a Problem button.',
        ],
      },
      {
        title: 'See an Asset\'s Documents From Egnyte',
        steps: [
          'Open the asset and go to Records > Plans & Docs. Documents in Egnyte sits at the top.',
          'Not connected yet? If you edit the asset, click Connect Egnyte Folder in the Plans & Documents table. Egnyte opens the way it does in Files - browse the folder tree (Shared, then your entities) or paste the folder\'s path or Egnyte link - open the folder and click Use This Folder. You only do this once.',
          'From then on everyone who can open the asset - viewers too - sees that folder\'s files right here: open a subfolder, search the folder, click a file to preview it, or download it. You do not need an Egnyte account of your own.',
          'Once connected, only Asset Management at Full level can change the folder (Change Folder, or Egnyte Folder on Details). Everyone else sees it locked.',
        ],
      },
      {
        title: 'Delete or Restore an Asset',
        steps: [
          'Deleting a live asset moves it to Trash - nothing is erased.',
          'Open Trash from the portfolio\'s more menu to restore it.',
          'Delete Forever works only from Trash. It removes the asset and its records; uploaded photos and files stay in storage, and the Activity Log keeps its history either way.',
        ],
      },
    ],
    features: [
      { name: 'Portfolio', desc: 'Every asset you may see, as Tiles, a List or a Map, filtered by category, type, stage and region. The Needs Attention band on top counts Need Data and Flagged, and its chips open those lists in place.' },
      { name: 'Overview', desc: 'The asset\'s health in three cards - Needs Attention, Data Gaps and Recent Activity - then Details, its full spec sheet (parcel and zoning, units, financials, loans, insurance and title for a property; make, model and home base for a vehicle or equipment).' },
      { name: 'Records', desc: 'A property\'s Warranties, Inspections, Documents, Utilities, AHJ (Authority Having Jurisdiction), Vendors and Permits; a vehicle\'s or equipment\'s Service, Odometer and Documents - one segment each. Warranties show Current, Due Soon, Expired or Lapsed.' },
      { name: 'Maintenance', desc: 'Properties: Needs Action (resolved tickets waiting for the asset manager), Open Tickets, Closed Tickets and Preventive Maintenance (schedules that file tickets on their own, with what is overdue) for every ticket raised for the property and its parcels, the Maintenance Log with Total Spend, and Recommended Maintenance. With units set up (Set Up Units), the log can be scoped to one unit or Common Areas. A ticket closed as Duplicate or Won\'t Fix is listed under Closed Without Work.' },
      { name: 'Documents in Egnyte', desc: 'Plans & Docs shows the files in the asset\'s connected Egnyte folder, read only, to everyone who can open the asset. An editor connects the folder once; after that only Asset Management at Full level can change it.' },
      { name: 'Timeline', desc: 'A property\'s milestones and their status, searchable on their own.' },
      { name: 'Private', desc: 'Mark Private (company officers only) hides an asset from everyone but the officers; Make Public shows it again.' },
      { name: 'Files', desc: 'Photos and documents are uploaded straight to private storage and open through a signed link; paste an image with Ctrl+V.' },
      { name: 'Site Model', desc: 'Storage properties with a model show a to-scale 3D plan with every unit, marked Leased, Vacant or Out of Service from Cubby. Find a unit, switch between Satellite and Illustrated, use See Inside and the level buttons; editors click Add Pin to mark maintenance, inspections or notes. Customer Unit Finder opens the public page customers use to find their unit.' },
      { name: 'Flag for Review', desc: 'Mark a field for a colleague to check; flagged fields gather under Flagged on the portfolio.' },
      { name: 'Activity Log and Trash', desc: 'The portfolio\'s more menu: the Activity Log (every change, with Go to to jump straight to it) and Trash (restore, or Delete Forever). Export as CSV or PDF on an asset, Duplicate to copy one.' },
      { name: 'Follow a Ticket', desc: 'Asset Management editors and the property\'s asset manager can Follow a ticket to open it, reply and hear about updates. Viewers see a summary only.' },
    ],
    manager: {
      title: 'Asset Managers',
      points: [
        'Each property has a PM / Asset Manager who gets its reminders, and one bell (and email) for every new ticket or batch at the property.',
        'Link a property to another (for example, a parcel to its project) under Advanced when you add it, or on the asset.',
        'Equipment and vehicles pair with Item Management for serials and warranties - there is one record, not two.',
      ],
    },
    tips: [
      'The Warranties Expiring widget on the Dashboard counts warranties ending within 60 days.',
      'The Customer Unit Finder link needs no sign-in, so it can be shared with customers.',
      'Every open asset has its own address, so a copied link opens the same asset and tab.',
    ],
  },
  {
    id: 'accounting', name: 'Accounting', group: 'Modules', icon: 'Calculator', view: 'accounting',
    tagline: 'The finance module: dashboard, reports, loans, budgets, recurring income and expenses, and the accounting tools.',
    where: 'Left menu > Accounting',
    access: 'Supervisors and above with the Accounting grant. PFS is its own grant (Personal Financial Statements), and the Access tab can limit a person to certain entities.',
    purpose: 'Accounting is the Nexus face of the finance dashboard. It reads the company ledger (a mirror of Sage Intacct, which stays the source of truth and is never written to from here). Use it to watch cash and performance, run the month-end close, pull and send reports, review loans, keep budgets and recurring income and expenses, ask the accountant about a line, and build import files for Intacct and QuickBooks.',
    gains: [
      'Live finance figures without logging in to Intacct.',
      'A 13-week cash forecast with scenarios.',
      'A shared close checklist so everyone knows what is done.',
      'Ask the accountant about any ledger line, right where you see it.',
      'Intacct and QuickBooks import files built in the browser, without retyping.',
    ],
    walkthroughs: [
      {
        title: 'Check the Numbers',
        steps: [
          'Open Accounting. You land on Dashboard > Overview.',
          'Open the Dashboard menu and pick Cash for the plan, scenarios and 13-week forecast.',
          'Pick Performance from the same menu for budget versus actual versus last year, with commentary.',
        ],
      },
      {
        title: 'Work the Month-End Close',
        steps: [
          'Open the Dashboard menu and pick Close.',
          'Tick checklist items as you finish them and mark reconciliations.',
          'Add a note on any unusual movement (flux).',
        ],
      },
      {
        title: 'Pull a Report',
        steps: [
          'Open the Reports menu, point at a group (Financial Statements, Ledger & Banking, Budget vs. Actual...) and pick a report, or open All Reports for every report.',
          'Set the period, entities, Columns and Book in the row above the statement.',
          'Click any amount to see the ledger lines behind it.',
          'Click Memorize to keep the view, or Export to send it to Excel, CSV, PDF, Email or Files.',
        ],
      },
      {
        title: 'Ask My Accountant About a Line',
        steps: [
          'Find the line with the search box at the top right, or by clicking an amount on a report.',
          'Click the question mark at the end of the line.',
          'Type the question, check the accountant and send it. They get a bell.',
          'Follow the thread on Trackers > Ask My Accountant. Resolve it with the account the line moved to.',
        ],
      },
      {
        title: 'Recode an AMA Line',
        steps: [
          'Open Trackers > Ask My Accountant. Other Side lists every account on the other side of the entry - the bank or card the money came from or went to.',
          'Type what you know in the Notes box on the line. It saves when you click away, and the bookkeeper sees it.',
          'Click Pick GL, search for the account and, if there is one, the vendor or customer. Send To Bookkeeper - the line shows Awaiting Bookkeeper.',
          'Bookkeepers (AMA Settings > Bookkeepers) pick Awaiting Bookkeeper in the Whose filter, check each one, change it or Send Back with a note.',
          'To approve, click Preview Change: Nexus reads the original entry and shows exactly what changes - the line, its account and vendor or customer before and after; amounts never change. Then Approve & Push To Intacct edits that original entry, reads it back to confirm, and the line moves to Resolved.',
          'Push Reclasses on the toolbar does a few lines at once - never more than the limit set for this server while pushes are being checked (1, then 4, then 10). Every push is logged, before and after.',
        ],
      },
      {
        title: 'Plan a New Loan',
        steps: [
          'Open Financing > Loans and click the Loan Planning tab.',
          'Enter the amount, rate, amortization and term in the Mortgage Calculator.',
          'Pick the entity to check the DSCR and see the Max Loan at the target.',
          'Click Save Planned Loan (Editors), then tick two or three to compare them.',
        ],
      },
      {
        title: 'Turn a Bank Statement Into an Intacct Import',
        steps: [
          'Open Tools > Import Hub and pick Bank Statement to Intacct.',
          'Upload the statement (CSV or Excel) and check the columns it found.',
          'Enter the cash account, offset account and entity, and look over the preview.',
          'Click Download Intacct Import, then import the file in Intacct.',
        ],
      },
    ],
    features: [
      { name: 'Overview', desc: 'Customizable widgets and role-based views.' },
      { name: 'Cash', desc: 'Cash plan, scenarios and 13-week forecast.' },
      { name: 'Performance', desc: 'Budget vs actual vs prior year, with commentary.' },
      { name: 'Close', desc: 'Close checklist, reconciliations and flux review.' },
      { name: 'Reports', desc: 'The Reports menu has two levels: All Reports (every report in one list), Report Builder and Packages at the top, then Financial Statements (Balance Sheet, Trial Balance on the Accrual or Cash book or both side by side, the Income Statement views - Last 12 Months, a column a month and a Total; Year to Date vs. Prior Year; This Month vs. Last Month; by Customer, Job or Department -, Statement of Cash Flows, Cash Position, Personal Financial Statements), Ledger & Banking (General Ledger, Spend by Vendor, Bank Activity, Credit Card Activity, Manual Journal Entries), Budget vs. Actual (Year to Date, Month to Date), Review (Flux Analysis, Profitability), Payroll (Compensation, Payroll Summary) and Tax. The working tools are under Trackers: Monthly Recurring Income, Monthly Recurring Expenses, Management Fees, Ask My Accountant and Budgets. Pick the period, entities, Columns and the Intacct Book (Accrual, Cash or a user-defined book); Memorize keeps a view.' },
      { name: 'Ledger Search', desc: 'The box at the top right of every tab (except PFS) finds any posted line by vendor, customer, invoice, amount or memo. Every amount on a report opens the lines behind it.' },
      { name: 'Flux Analysis', desc: 'Lines that moved past your thresholds are flagged. The Review column says where each flagged line stands: Open (no explanation yet), Answered (an explanation is written, waiting for the reviewer) and Reviewed (a reviewer accepted the explanation with the check mark; the arrow reopens it). Mark a line Reviewed once its variance is explained. Filter by Review Status, or by Amount with =, >, <, >=, <= or Between.' },
      { name: 'Credit Card and Bank Activity', desc: 'Reports > Ledger & Banking: pick one credit card or bank account and see every transaction in the period - date, description, vendor, amount and a running balance that starts from the balance before the period - with the usual period, entities, book and Filters. Click any account on Overview > Account Reconciliations to open its activity already filtered.' },
      { name: 'Budget vs. Actual', desc: 'Reports > Budget vs. Actual: the income statement against the budget (the Intacct budget, else the one saved on the Budget page), opened Year-to-Date or Month-to-Date, with Variance $ and Variance %.' },
      { name: 'Report Builder', desc: 'Reports > Report Builder: pick GL accounts, entities, Filters (department, vendor, customer, employee, Project-Job, item, journal), the period, Columns and the Book, add named Row Groups mapped to accounts, and Run. Compare adds vs Prior Period and vs Prior Year, each with Variance $ and Variance %. Anyone with Accounting can Save (a draft) and Publish; a published report is still seen only by you until Share With Everyone. Stop Sharing and Unpublish undo either. Export to Excel, CSV or PDF.' },
      { name: 'Packages', desc: 'A named set of memorized reports for a lender. Build PDF reads each one fresh and returns one PDF, with any add-backs printed beside the figures.' },
      { name: 'PFS', desc: 'Personal financial statements of the guarantors, for any date: Statement, Borrower(s), Affiliated Entities, History and Profile, Assets, Liabilities and Real Estate. Each file is locked: Send Code emails you a code that opens that one file for 90 minutes, the borrowers are emailed that it was opened, and every access is in the Access Log (the button beside Export, for editors): who, when, what they did and which statement.' },
      { name: 'MRI', desc: 'Monthly recurring income (leases, CAM, interest and loan payments) in Income Roll, Outstanding and Payers views. What was received is read from the ledger, never keyed. Lease Term is Annual, Month to Month or Custom, and picking the tenant fills empty contact fields from the Intacct customer.' },
      { name: 'MRE', desc: 'Monthly recurring expenses by vendor and entity, each month marked Paid, Short, Over, Missed or Upcoming against what was expected. A Variance % lets a payment close to expected still count as Paid.' },
      { name: 'AMA', desc: 'Ask My Accountant: lines parked on the AMA (suspense) account, plus questions asked on any ledger line. Filter Open, Answered, Resolved or All, and Assigned To Me or Asked By Me; a row opens the thread with Resolve (and Moved To Account) and Reopen. Other Side shows the offsetting account, Notes are typed on the line, and Pick GL sends a reclass to the bookkeeper, who alone previews it and pushes it - the push edits the original entry in Intacct.' },
      { name: 'Management Fees', desc: 'The asset management agreements: for the period picked (Year to Date, a quarter or a month), each managed entity\'s gross revenue read from the ledger and the fee it works out to, Billed YTD against Expected YTD, and the next billing. A fee is set per agreement: Greater of Percent or Monthly Minimum (the usual contract - for example 3% of gross revenue or $3,000 a month, whichever is higher, decided month by month; a new agreement starts there), a percent of revenue, a flat amount, or Percent or Flat - the percent of gross when gross is above a threshold, else a flat fee. The chip next to Calculated Fee says which rule applied (Percent, Minimum, Mixed or Flat); hover it for the months on each side. Editors use Add Agreement; Fee GL Account is searched by number or title, and Agreement opens the linked document.' },
      { name: 'Manual Journal Entries', desc: 'Reports > Ledger & Banking: only the journal entries a person keyed in Intacct - not the bank-feed and rule entries the system creates - with the date, journal, entry number, entities, description, amount, who created it and who posted or last changed it, and when. A system entry a person later changed counts too and says Changed by a Person (untick Include system entries a person changed to leave them out). Filter by period, entities, Journals and user; Group by user, click a header to sort, Open shows the entry, Export. Who keyed an entry is read from Intacct itself, so a long period takes a moment.' },
      { name: 'Profitability', desc: 'Revenue, NOI, interest, depreciation, net income, debt service and cash flow after debt service per entity, against the same period a year earlier. Click a figure for the accounts behind it.' },
      { name: 'Payroll Summary', desc: 'Reports > Payroll (Full level, like Compensation): QuickBooks\' Payroll Summary built from the QuickBooks payroll imported into the PYRJ journal. Pick the pay dates, the entities and one, several or all employees: Gross Pay, Taxes Withheld, Deductions From Net Pay, Net Pay, Employer Taxes and Contributions and Total Payroll Cost, a column per employee and a Total (or employees as rows), Export. The check under it says whether every PYRJ line of the period is in a row and names any account that is not. A line imported without an employee is placed by its entry description ("Payroll <date> - <employee>").' },
      { name: 'Compensation', desc: 'Reports > Payroll: what each employee cost for a run of months, from the Intacct ledger lines that carry the employee - payroll, benefits, employer taxes, workers\' comp, deductions and net pay - with last year beside it and Time Clock\'s hours. Beside those, from People: Hire Date, Tenure, the Current Rate with its Annualized Base (the hourly rate x 2,080 hours or the monthly salary x 12) and the Last Pay Change. A name opens the person\'s report, which starts with their pay and every pay change on record; any ledger amount opens its ledger lines. Pay Changes lists every change that took effect in the months asked, and Import Earlier Pay History there loads pay from before it was recorded in Nexus (it also needs the People - Compensation grant at Editor). Cost Per Hour Worked, Burden %, Overtime % and Change From Prior Year % are worked out from the row. A person working here with a pay rate and nothing on the ledger is a row that says so, and the lines above the table say what People or the ledger is missing. Full level only, and it asks you to confirm it is you.' },
      { name: 'Financing', desc: 'Loans (every loan from the ledger with balance, principal and interest paid, debt service and DSCR), Stress Test (rate shocks per loan or across the portfolio) and Loan Planning (Mortgage Calculator, DSCR check and Planned Loans). Editors also get Intercompany and Investments here.' },
      { name: 'Budget', desc: 'Trackers > Budgets: one entity and year, every income statement account by month, edited in place. Start with Copy From Last Year\'s Actuals or Copy From Intacct Budget.' },
      { name: 'Records Menu', desc: 'Records holds Vendors, Customers, General Ledger Accounts (the chart of accounts - search it, Show inactive, export it), Entities (every entity with its parent) and Journals: point at Journals for APJ, GJCA, GJC, PYRJ, PEJ, PIJ, SJI, GJ and HJCA. A journal opens its lines for the period picked, with the entities, Filters, a search box, the column filters and resizable columns of the ledger lines, and Export.' },
      { name: 'Records', desc: 'Every vendor and customer from the ledger, number first. Click a row to open the record: its details, entity and status, its ledger activity (lines, totals, entities and the latest lines) and every change requested in Nexus; View All Ledger Lines opens them in Reports. Inactive records are hidden until Customize > Show Inactive. Once the full Intacct record is available, edits go to a manager for approval and show Awaiting Intacct until keyed in.' },
      { name: 'Data', desc: 'Tools > Reference Data: reference figures the ledger does not carry (Editors and up).' },
      { name: 'Access', desc: 'Tools > Access (Full level): which entities each person reads (All Entities by default), Bring From Intacct and Last Opened. Owners also set which PFS each person sees, as Viewer or Editor.' },
      { name: 'Allocations', desc: 'Tools > Allocations: the monthly payroll allocation entry, splitting wages across entities by hours worked at each site. The Full level keeps the mapping and clicks Keep Run; a kept run downloads as an Intacct CSV or Excel.' },
      { name: 'Import Hub', desc: 'Tools > Import Hub, built in your browser: Bank Statement to Intacct, Payroll Hours to QuickBooks (approved time sheet hours as a QuickBooks IIF or an Intacct hours file) and QuickBooks Payroll to Intacct. Nothing is written to Intacct or QuickBooks.' },
    ],
    manager: {
      title: 'Editors and Full Access',
      points: [
        'Editors maintain Data, Intercompany and Investments, record close ticks, marks and flux notes, mark flux lines Reviewed, save planned loans and keep the AMA Settings (the AMA accounts and the accountant for each entity). Your name is saved with each change.',
        'The Full level opens Access, Compensation and Keep Run on Allocations.',
        'Vendor and customer change requests are decided by a manager with the Accounting grant, or anyone at the Full level.',
        'A person limited to certain entities sees only those entities, and no Dashboard, Data, Access, Allocations or Compensation.',
        'The same close ticks and notes appear in the Nexus Accounting app.',
      ],
    },
    tips: [
      'Each tab shows one section at a time. Use the section list at the top to switch.',
      'Administrators and owners are always listed on Access with every entity. An administrator role does not open PFS.',
    ],
  },
  {
    id: 'investor-relations', name: 'Investor Relations', group: 'Modules', icon: 'Landmark', view: 'investor-relations',
    tagline: 'Deals, investors, capital calls, distributions and investor documents.',
    where: 'Left menu > Investor Relations',
    access: 'Supervisors and above with the Investor Relations grant',
    purpose: 'Investor Relations tracks every deal and the investors in it: what each committed, what has been called and paid, what has been distributed back, and the documents and updates they receive. Capital account statements are built from those records.',
    gains: [
      'One record per investor across every deal.',
      'Capital calls and distributions tracked to the penny.',
      'Statements and K-1s in one document library.',
    ],
    walkthroughs: [
      {
        title: 'Issue a Capital Call',
        steps: [
          'Open Investor Relations and click the Capital Calls tab.',
          'Click New Capital Call and pick the deal, amount and due date.',
          'Save it. Record each investor\'s payment as it arrives, and the call shows Paid once complete.',
        ],
      },
      {
        title: 'Share a Document With Investors',
        steps: [
          'Click the Documents tab, then Upload Document.',
          'Pick the category (Quarterly Report, K-1, PPM and others) and the deal or investor.',
          'Upload it.',
        ],
      },
    ],
    features: [
      { name: 'Dashboard', desc: 'Deals by status, upcoming capital calls, recent distributions and updates.' },
      { name: 'Deals', desc: 'Each deal with its thesis, linked property, investors, and IRR, TVPI and DPI.' },
      { name: 'Investors', desc: 'Individuals, trusts, IRAs and entities, with KYC and accreditation status.' },
      { name: 'Commitments', desc: 'Committed, called and unfunded amounts per investor per deal.' },
      { name: 'Capital Calls', desc: 'Calls issued and their paid status.' },
      { name: 'Distributions', desc: 'Money returned to investors.' },
      { name: 'Capital Accounts', desc: 'Statements and the cash-flow ledger per investor.' },
      { name: 'Documents & Updates', desc: 'Investor documents and posted communications.' },
    ],
    manager: { title: 'Relationship Owners', points: ['Each investor has a relationship owner who manages their record.'] },
    tips: [],
  },
  {
    id: 'people', name: 'People', group: 'Modules', icon: 'Users', view: 'hr',
    tagline: 'HR for the company: employee records, hiring, org chart, time and time off, checklists, analytics, exits and performance.',
    where: 'Left menu > People',
    access: 'HR and managers with the People grant. Pay and bank details need a separate grant.',
    purpose: 'People is the HR side of Nexus. It holds every employee\'s record (job, manager, contact, documents), runs hiring from candidate to onboarding, draws the org chart, approves time off and time sheets, runs onboarding and offboarding checklists, tracks probation, and holds People Analytics, Exits and Performance. This is also where people are added to Nexus and given a job role. Companies, departments, locations and holidays are set up in Settings.',
    gains: [
      'Every employee record in one place, always up to date.',
      'Hiring pipeline from screening to hired, with offer letters sent through Nexus Sign.',
      'Time off, punch fixes and time sheet approvals in People > Time.',
      'An onboarding and offboarding checklist for every person, with an owner and a due date on each step.',
    ],
    shot: 'people',
    walkthroughs: [
      {
        title: 'Add a New Employee',
        steps: [
          'Open People. You land on the People tab.',
          'Click Add Person.',
          'Fill in their name, email, company, department, job title and manager.',
          'Choose a Job Role. That decides which Nexus modules they get.',
        ],
      },
      {
        title: 'Move a Candidate Through Hiring',
        steps: [
          'Click the Hiring tab, then Add Candidate.',
          'Pick the hiring company, then the role: the list shows that company\'s own roles under its name, then Shared Roles (the ones every company uses). Other is for a role that does not exist yet: type its title and department and, on save, it becomes a real role of that company (with no access until an administrator sets it). The Hiring Setup button then shows a count until that role has hiring documents - open it and click Add Packet beside the role.',
          "Last name, personal email and phone are required on a new candidate - the interview invite and the offer go there. Expected Interview Date (five business days out to start with) is when the interview should happen; screening is due the business day before it, and the card shows it until an interview is booked.",
          "Move them through Screening, Interview, Decision and Offer as things progress - with the buttons on the card, or by dragging the card to another lane on the board. Dragging to Interview opens Schedule Interview (Interview always means a booked interview); dragging back to an earlier stage asks first; Hired is final.",
          "Hired and Rejected always show on the board. Open a rejected candidate and click Remove From Board to take them off it - anyone rejected more than 90 days ago leaves it by itself. Show Inactive lists them; Reopen brings one back.",
          "After the interview the candidate moves to Decision by themselves (End Interview, or Nexus notices the Teams meeting has ended and finds its transcript) - or click Move To Decision. Everyone who interviewed them and the head of the role's department get ONE task, Decide on <name>, and a bell. Each answers with a comment that starts with Yes or No and says why (for example \"Yes - strong on Intacct\"). Their answers show on the candidate's Overview under Interview Feedback, with who has not answered yet; every comment also goes onto the notes. The department head's Yes or No is the final call: it closes the task and tells HR.",
          "Then click Make Offer (green): Make An Offer opens (see Make an Offer below). Making an offer before the department head has said Yes asks first. The offer letter goes first; when the company and the candidate have both signed it, they are hired and their hiring packet goes out to them by itself. Reject is the red button.",
          'Only for an offer signed on paper: Mark Hired By Hand, which asks why. Nothing is sent or filed that way.',
          "Screening: when a candidate is added, the head of the role's department (the department head set under Settings > Companies > the company > Departments, else the role's default manager) and everyone above them in the reporting line get a bell and ONE task, Screen <name>, assigned to all of them. It is due the business day before the interview - the expected date at first, then the interview once it is booked or moved. The resume is attached to the task, and every comment they write on the task goes straight onto the candidate's notes - so a manager needs no Hiring access. Marking the task complete means they have screened them; rejecting or hiring the candidate closes it. The company's HR contact is on the task too, so HR and the department head screen together.",
          "Notes And History on the candidate is one list, newest first: every note, every move with its note, and every interview that finished with its score - each with who and when. Anyone who can see the candidate can add a note; a note still in the box goes along with the next move you make from the card. The Interview Room shows the same notes at the top, so the interviewer reads everyone's screening notes first.",
        ],
      },
      {
        title: 'Interview a Candidate',
        steps: [
          'From Screening, click Schedule Interview: pick the date, time, who interviews, and the questionnaire (the role\'s own, or General). The interviewer list shows the role\'s department first, its lead at the top, each person with their job title. The candidate and the interviewers get a Teams invite.',
          'Interview already happened, or not needed? Skip Interview sits at the bottom left of Schedule Interview. It asks first, takes an optional note for why, and moves the candidate straight to Decision. The notes show "Interview skipped", who skipped it and the note, and Make Offer does not warn about a missing interview.',
          "Questionnaires (Settings > Hiring & Onboarding > Interview Questionnaires) are written under the three things an interview checks: Character, Competence and Availability. The Interview Room shows the questions grouped the same way, with everyone's notes so far at the top. The transcript and scoring tools stay folded under Transcript And Scoring until the interview is over.",
          'The Teams meeting is set to record and transcribe itself from the moment it starts - nobody needs to press Record. The round shows "Auto-recording on"; if Teams refused (a permission is missing), it says so and the interviewer records by hand.',
          'When they join, open the Interview Room: the questions are on screen, Start Interview marks it live, and you type what you want. End Interview hands the rest to Nexus and moves them to Decision. If nobody clicks End Interview, Nexus looks for the Teams transcript 15 minutes after the meeting was due to end; finding one completes the round. With no transcript (a no-show), the round stays as it was and says so.',
          'If Teams refuses Nexus (a permission or the Teams access policy is missing), the round says exactly which one instead of waiting.',
          'Nexus pulls the Teams transcript, fills the answers nobody typed, scores the round, and keeps pulling the recording until Teams publishes it (up to a few hours). Play Recording and Transcript appear on the round, on the candidate, and in the room. Pull Recording retries by hand.',
          'The candidate\'s Interviews tab lists every round as Interview 1, Interview 2 and so on, each with its recording and transcript. Once they are hired, the recording and transcript files are on their profile under Documents. Interviews belong to hiring, so the profile has no Interviews tab.',
        ],
      },
      {
        title: 'Make an Offer',
        steps: [
          "Open the candidate at the Decision stage and click Make Offer. Make An Offer opens. If no offer letter is set up for that company yet, Nexus says so and links to Settings > Hiring & Onboarding > Hiring Documents > Offer Letter - the offer comes first.",
          "Follow it on the Offer & Documents tab: Hiring Progress lists every step from the start - prepared, checked by HR, signed by the candidate, hiring packet sent, details filled in, hiring packet signed, countersigned (when the company signs), hiring complete - grey until done, then green with its time. Send Hiring Packet stays greyed out until the candidate has signed; the packet then goes out by itself.",
          "1. Who you are hiring: pick Employee (then Full-Time, Part-Time or Intern) or Contractor, and where they work (Works In: United States - CA, the default, United States - TX or India). Nexus never guesses employee or contractor - the same role can be either - and it decides which offer letter goes. A contractor's letter never says employment.",
          "Nexus shows the offer letter it picked for that kind of hire (for example US Employee Offer, or India Contractor Offer) and the hiring packet that will follow it. If none is set up, it says so - add one under Settings > Hiring & Onboarding > Hiring Documents > Offer Letter.",
          "2. The offer: their legal name, the start date, when the offer expires, the supervisor and the pay (Pay & Benefits access needed; a contractor's pay is their fee). The form asks only what the letter and the packet print - their address - plus the Work Location and the Timings every time. Work Location is Company Location (the company's address, the default), Remote, Hybrid or Other (type it); it prints in the letter and is the Location in the candidate's emails. Timings are the hours and days, or typed in words; and every question the documents mark HR At The Offer (a probation period, a bonus). Answer once: the hiring packet reuses all of it.",
          "Supervisor is who the hire reports to day to day (hover the i for Reports To); they become the manager on the profile and the letter prints them. Offer Comes From is the Head of HR (the company's HR department head, else its HR contact) unless you pick the Department Head - the head of the role's department, greyed out when that department has none. The letter closes with that person's name and title, and the offer email comes from them.",
          "Each role keeps its paperwork under Settings > People & Access > Roles > the role > Job Description / Documents, as two ordered lists. The Offer: the offer letter first, then what goes with it in order - the Job Description is one row, saying where it comes from and whether it is ready. Its Change opens the Job Description sheet: A Template From Documents (any template, of any category - linked rather than copied, so whatever is published there is what the next offer prints), Upload a File (a PDF or Word file), or Type the Duties (printed wherever a document uses Role Description). Picking one takes the others off, so the row always says what goes out; Or copy from another role brings in the same role's job description from another company. Add a Document to the Offer opens a searchable list of every template with its category and whether it is published (a draft must be published before it can go out); the arrows set the order and Preview shows a document. The trash takes the Job Description off - that role's offers then go out with no job description and no read-it page - and Add It Back returns it. Every change saves at once. The candidate gets one document to sign: the offer letter, then those in that order. Make An Offer says the order, and its Preview shows it.",
          "The job description goes out with the offer, after the letter: the role's own file when it has one, else its duties printed by the Job Description document you pick. The last page has a box the candidate must tick - I have read the job description - before they can sign. An offer is never made without one: a role with no job description is stopped here (add it under Settings > People & Access > Roles), and for Other you type the new role's duties on the offer.",
          "4. Preview: click Continue on Questions to see the offer letter and the job description after it, with the page they tick to say they read it - exactly as the candidate will get them. Nothing is saved yet. Anything that would print blank is named above the preview. Back changes any answer; Edit Offer Letter In Documents (and Edit Job Description In Documents, when the job description is a document) opens the template in a new browser tab - publish it there, then click Refresh. A role whose job description is its own file is changed under Settings > People & Access > Roles.",
          "Then click Create Offer Letter. The candidate moves to Offer and the filled-in letter opens for review. The verifier checks it and clicks Verify And Send - the candidate gets an email and signs with no Nexus login. To sign in person instead, tick Sign in person, not electronically (optional) - the button becomes Print And Send: nobody is emailed, the documents download to print, the person signs them face to face, and Upload Signed Copy on their card records it as their signature (a wet signature in Nexus Sign), so the hire goes on exactly as after an electronic one. Nobody signs an offer for the company: the candidate is its only signer (Neil, Oct 22 2026). If the hiring packet was also filled in and signed on paper, click Signed On Paper on the Hiring Packet card (while it is still Waiting On Details or In Review) and upload the scan: every Hiring Progress step is marked complete, the scan is saved to their profile (Pay & Benefits access to open it) and filed in Egnyte, and their details link stops working - enter their details on People yourself.",
          "When they have signed, they are hired: People record, pay from the start date, onboarding checklist. Their hiring packet then starts by itself: they get an email with a link to a short form on their phone (no login). At the bottom they click Submit And Continue: the documents fill themselves in from their answers and open on the next page to sign, in the same flow - no second email, no wait for HR (HR checked the offer, and the company countersigns after them). Only when something still needs HR - a detail missing from a document, a company Signs Once nobody has adopted - does the packet wait for Verify And Send as before, and the page tells them an email will follow. Back on their link before signing, they see Continue To Sign. Once every document is signed they get a welcome email naming their points of contact - their manager, the company's HR contact and its IT Support Contact (Settings > Companies), each with email and phone. Their profile shows Onboarding Paperwork Not Complete - hold their first paycheck - until the packet is signed; then the line leaves the profile header and stays on the Compliance tab.",
          "If they decline the offer or it expires, nothing else goes out: change what is needed and make the offer again, or reject them. If no hiring packet was set up when they signed, the offer card says so - set one up and click Start Hiring Packet there.",
        ],
      },
      {
        title: 'Set Up an Offer Letter',
        steps: [
          "Write the offer letter once in Documents > Templates with the category Offer Letter - From Word File is the quickest. One letter per kind of hire: a US employee, a US contractor, an India contractor...",
          "Mark each blank: Nexus Fills It (name, company, role, start date, pay, work location, hired as), HR At The Offer (only HR knows it, it changes per hire), or Same For Everyone. The letter needs a signature spot for the Employee only - an offer is never signed for the company, so a Company signature spot in it prints nothing.",
          "Hiring Documents opens from two places - Settings > Hiring & Onboarding > Hiring Documents, or Documents > Hiring Documents, where it is a page of its own rather than a popup - and both are the same setup: a packet added, changed or removed in one is that way in the other.",
          "In Settings > Hiring & Onboarding > Hiring Documents open the Offer Letter tab, click Add Packet, set Works In (United States - CA, United States - TX or India - other places come later; a packet saved for another place before keeps it) and Hired As (employees or contractors), then pick the letter. Nexus picks the letter from where the hire works and how they are hired, as HR answers on Make An Offer: the state's letter before the country's, employees or contractors before both, the company's own before the one for every company. A letter for another country or state is never sent.",
          "The Person is the only signer of an offer letter. HR still checks it (Verify And Send) before it goes - that is a review, not a signature.",
        ],
      },
      {
        title: 'Set Up a Hiring Packet',
        steps: [
          'First write each document once in Documents > Templates - the offer letter, the NDA, each addendum, a Job Description per role - each its own template. Use variables for whatever changes per person ({{first_name}}, {{job_title}}, {{salary}}, {{start_date}}, {{work_schedule}}...), insert a Signature Block wherever someone signs (Company, Employee...), and click Publish.',
          'Open Settings > Hiring & Onboarding > Hiring Documents (or Hiring Setup on the Hiring board). Pick the company, or leave All Companies to add one that every company shares. Under Hiring Packet click Add Packet.',
          'Set Works In (country, and for the US the state) and Hired As first - one packet per place and kind of hire, for example California Employee, California Contractor, India Contractor; add Texas when you start hiring there. A hiring packet must say where it applies, and two packets for the same place and kind of hire are refused. The name fills itself from the place until you type one. The same packet goes to every role hired there: each person\'s role, job description and role documents are filled in for them. Only For One Role is for the rare role that truly needs different paperwork - and it still applies only to its place.',
          'To start from a packet you already have, pick it in Copy From at the top of a new packet (the list shows each packet\'s company, type, role, who it is for and country), or click Duplicate on its row in the list. The new packet starts with the same documents, signing order, verifier, Details Form, team and role documents and Egnyte subfolder; change the Company, Role, Hired As or Works In, then save. Sign Once signatures are not copied - the company signs the new packet once.',
          'Add the documents from the template list, in order. Preview shows each one filled with a sample person; Open In Documents takes you to the wording. A template must be published to be used, and the packet always prints its published version - edit and Publish Changes in Documents, and every packet that has not been sent yet updates.',
          'Check the Signing Order. Each signer named by the signature blocks in the documents gets a step, set by ROLE: HR, Manager, Authorized Signatory, IT, Accounting... - the same roles the checklists use - with who holds it today shown beside it. The new hire signs first; the company countersigns after them - the company never signs before the person (Neil, Oct 22 2026). A step can also Approve or just Get A Copy.',
          'Pick who verifies the packet (normally HR), the letterhead for templates that need one, write the welcome note and set the Egnyte subfolder (blank uses Hiring Documents). Click Save Packet - the editor stays open on Ready To Send.',
          'Ready To Send is the packet\'s checklist, at the top of the editor and as a chip in the Packets list (Ready To Send, 2 To Fix, 1 Warning): every template published, the company has an HR contact (and a signatory if one signs), the verifier can see pay, the company has signed once, the pay prints in a document, every variable has something that fills it, and no fill-in blank is left (a ____ line, an empty [   ] or a "Label:" line with nothing after it would print empty - the warning names the document). Each line that is not done has its fix right there - pick the HR contact, Sign Once, Add To Details Form, Open Template. Start Hiring Packet shows the same problems before you generate anything.',
          'A letter that prints {{signatory}} must be signed by the Authorized Signatory (set the person in Settings > Companies > the company); a letter HR signs should print {{signer.company}} instead, which always names whoever actually signs.',
          'Signs Once: tick it on a company step (HR, Authorized Signatory...) and the company signs the packet only once. Save the packet; whoever holds that role clicks Sign Once (in the packet, or on the first packet\'s review), adopts their signature and enters the one-time code emailed to them. From then on that signature goes on every packet by itself, the moment the person has signed - never before, and never at send. If someone else becomes the company\'s HR contact (or signatory), the old signature stops counting and the new person signs once before the next packet can go.',
          'Details Form (hiring packets): name, phone, address and emergency contact are always asked. Add any other field the documents need - any country: an ID number, date of birth, bank details. Each field has a label, a type (text, number, date, email, phone, yes / no, dropdown), and can be Required, Sensitive (only people with Pay & Benefits access see it, and the documents that print it) or Last 4 Only (only the last 4 characters are kept and printed, e.g. XXXX 1234). Section headings group them. When the person is hired, only their Personal Details reach their People profile: name, phone, address, emergency contact, and date of birth, gender and a national ID (Aadhaar, SSN). A bank account number with its holder, IFSC / routing number, bank name and account type becomes a bank account on Pay & Benefits. Fields are matched by their variable name or label. A Sensitive ID stays off Personal Details. A PAN (India) answer goes to the Compliance tab, where it prints on a contractor\'s invoices. Every other answer (nationality...) stays on the packet and in the signed documents, never on the profile.',
          'Each field is a variable: "PAN Number" fills {{pan_number}} - the editor shows it beside the field. Put the same variable in the template. When a document prints a variable nothing fills yet, the editor lists it with a button to add it to the form. Something the same for every hire (a client\'s name) does not belong on the form: give the variable a Default Value in the template instead.',
          "Easier: mark the variable in the template itself (From Word File, Template Fields or the variable's own editor) as The New Hire (Intake Form) - it goes on their form by itself, asked once however many documents print it, and Private keeps it to Pay & Benefits. HR At The Offer variables are asked on Make An Offer. The packet lists both under its documents.",
          "Hired As and Works In pick the packet the same way as an offer letter. Make An Offer will not send an offer when no hiring packet would follow it - set the packet up first, so a new hire is never left waiting after they sign. A company's state (Settings > Companies > the company > State) is the default for where its hires work.",
          "A role brings its own paperwork to whatever packet it is hired with (Settings > People & Access, the company picked, > Roles > a role > Hiring Documents): give it its Job Description - Type It (printed wherever a document uses Role Description, so one Job Description document serves every role) or Upload A File (a PDF, or a Word file Nexus turns into a PDF exactly as it looks; it goes out page for page instead of the typed duties). The job description goes out after the offer letter, not in the hiring packet. Copy From Another Role brings in the job description of the same role at another company (its duties and its file); a shared role's job description is set under People & Access > Shared Roles (or Job Description on the role in Shared Across Companies) and goes with its offers in every company - changing a shared role is a Super Administrator's. Then, under The Hiring Packet, Add a Document to the Hiring Packet picks a template and asks Where It Goes: added after the packet's own documents, or taking the place of one of them (for example the role's own confidentiality agreement replacing the standard one). Role documents go with the hiring packet, never the offer letter.",
          "Added For A Team Or Role: the documents that change by team - each team's own confidentiality agreement - go here, so one packet covers every role. Pick Team (department) or Role, then the documents; they are added only for people in that team or role.",
          "What The New Hire Will Be Asked (on the Documents step) lists the whole intake form as you build the packet, with a count of how many questions the new hire answers on the intake form and how many they fill in the documents while signing: Always Asked (name, phone, address, emergency contact), Every Field In These Documents (every variable the packet's documents print, once, with the documents that use it - tick Intake Form to ask it on the intake form, or leave it unticked and the new hire types it in the document while signing (a box on that line in Nexus Sign, after HR has checked the packet); Required and Private work for both; Same For Everyone prints one value for every hire; what the new hire answers fills itself into every document; the templates are not changed, so another packet can choose differently; built-ins, the always-asked details and pay are shown but fixed - HR never answers a hiring packet's fields at the offer, only pay) and Also Ask (Saved To Their Record, Not Printed In A Document) - the packet's own extra fields, edited right there. Each Role's Own Documents lists, for every role of the company (or the packet's one role) that has hiring documents of its own, what it adds or replaces and the questions those documents add. A detail a document prints (the emergency contact, the permanent address) is required on the form. Pay, Entered At The Offer By HR lists the pay Make An Offer will ask for. Preview Intake Form shows exactly the page the new hire sees; nothing is sent.",
          "Where an offer letter is set up, the hiring packet is never sent at Offer: it starts by itself once the offer is signed (Make an Offer above).",
        ],
      },
      {
        title: 'Turn a Word File Into a Template',
        steps: [
          'In Documents > Templates click From Word File and drop in the .docx. Give it a name and a category (HR, or Job Description for a role) and click Read The File. Page size, tables and fonts come across as they are.',
          'Nexus lists every blank it found - empty boxes beside a label in a table, "Label:" lines, [      ] brackets, "Rs.      per month" gaps - with what it thinks fills each one: Nexus Fills It (the person\'s name, the company, the start date, the pay...), The New Hire (Intake Form) (their own details: ID numbers, bank details), Same For Everyone (type it once - a client\'s name) or Leave Blank (filled by hand, like a notary page). Most are right already - change only the ones that are wrong. The Variable column shows the {{name}} each blank becomes.',
          'Missed one? In the box under the table, type any text from the document - a blank Nexus did not catch (____) or real text that changes per hire (Hyderabad, 6:00 PM). Every place it appears is listed; untick any to keep, give it a label, pick what fills it and click Add. Each variable has one fixed source: Salary is always the pay on the offer, Company Legal Name the hiring company\'s, Start Date the offer\'s - the guessing happens only here, never when a packet goes out.',
          'It also lists every signature line with who signs it - The Person or The Company. The Date and Name lines under a signature are drawn by the signature spot itself, so they go.',
          "HR At The Offer is a fifth choice: something only HR knows that changes per hire (a probation period, a bonus) - it is asked on Make An Offer. The New Hire (Intake Form) blanks have a Private tick (ID and account numbers are ticked for you): only Pay & Benefits sees the answer. HR At The Offer blanks have a This Is Pay tick. On a hiring packet only pay is entered at the offer - any other HR At The Offer blank there is typed by the new hire while signing.",
          'Click Create And Publish. The template is published (v1) with every variable and signature spot in place. Preview With Sample Person shows it filled in; Open In Editor if you want to change any wording.',
          'Add it to a packet in Settings > Hiring & Onboarding > Hiring Documents. The packet\'s Ready To Send checklist offers to put every The New Hire (Intake Form) field on its Details Form in one click, and warns if anything is still missing.',
          'Splitting a big Word file: if parts of it are shared by many roles (an agreement, an NDA) and one part is per role (a scope of work), save them as separate Word files first and make a template from each - each role\'s packet then reuses the shared ones.',
          'Text written with Markdown bold - **Term** - prints in bold, never with the asterisks: in a .txt or .md import, when a document opens in the editor, and in every PDF and Word file Nexus makes (hiring packets included). A single or spaced-out asterisk (5 * 3) stays as written.',
        ],
      },
      {
        title: 'Start a Hiring Packet',
        steps: [
          "Where the company has an offer letter, you never start the packet by hand - it starts by itself when the offer is signed (see Make an Offer). This is for companies with no offer letter yet.",
          'Move the candidate to Offer and open them. When their company and role have a packet built from Documents, the button reads Start Hiring Packet.',
          'Pick the four things that change per person: the Role (job title), the Pay (Pay & Benefits access needed - or write it out, e.g. "$22.00 per hour plus commission"), the Timings (start and end time and the work days, or a description), and the Job Description. Add the start date and the date the offer expires, and the supervisor.',
          'Choose who fills in their details. "They Fill Them In" emails the candidate a link (no login needed) to enter their legal name, address, phone, an emergency contact and everything on the packet\'s Details Form; the documents are generated the moment they send it. "I Will" lets you type the details now.',
          'Click Send Details Link or Generate Documents. Whoever holds the Verified By role (normally HR) is asked to check the documents once they exist. Nothing goes to the candidate to sign yet.',
          'The details link works once and stops working after the offer expires. If they lost it or made a mistake, open the packet and click Send Link Again - the old link stops working. Nexus never sends a new link by itself, but once a hiring step has gone quiet for 3 days (a details form not sent, a packet waiting for Verify And Send, or a signed offer whose packet did not start), the verifier and the HR person who started it get one notification listing what waits on them - change or disable it under Settings > Emails & Reminders > HR & Compliance Reminders > Hiring Steps Waiting.',
        ],
      },
      {
        title: 'Review And Verify a Packet',
        steps: [
          'Open the packet from the candidate (Open Review) or from the bell. You see the offer, the details, every document, the signing order with real names, and anything that stops it from going out.',
          'Preview each document - it is exactly what will be signed. A document that shows pay opens only for people with Pay & Benefits access.',
          'A detail the person left empty that a document prints is named: a standard one (the emergency contact) stops the packet until it is filled in, an optional answer shows as Prints Blank so you can fill it in or send it as is.',
          'Fix anything with Edit: the documents regenerate. The role cannot be changed here - it decides which packet goes; void the packet and start again for another role.',
          'If a template is published in Documents while the packet waits, its documents update by themselves. Documents already sent never change.',
          'Only the verifier sees Verify And Send - the person who holds the Verified By role today (change the company\'s HR contact or its HR department head and the verifier changes with it). Tick both confirmations and click Verify And Send.',
          'If a hiring packet document still has unfilled details (a record field with no value, for example), you can still send it: tick "Reviewed - send it with the unfilled details" and the new hire fills them in the document while signing - each one a required box. Pay is never left for them, and a standard detail they left empty (name, phone, address, emergency contact) still has to be filled first - click Edit.',
          'The candidate is emailed at once and signs first. The company countersigns after them - whoever holds the company step is emailed once the candidate has signed, and with Signs Once the company signature goes on by itself at that point. When a hiring packet is fully signed they are hired: their details land on People (Details Form answers under the profile\'s personal details - Sensitive ones stay on the packet), their pay is set from the start date, and their onboarding checklist starts.',
          'Void Packet stops a packet before it is sent - nothing reaches the candidate.',
        ],
      },
      {
        title: 'Send a Hiring Packet',
        steps: [
          'Move the candidate to Offer, open them and click Send Hiring Packet.',
          'The card says which packet will go - Nexus matches the company and the job role. Enter the job title, start date, the date the offer expires (they can review and sign through that day; after it the link stops working and the packet reads Expired), employment type, supervisor and pay; the Packet dropdown is pre-filled with the match and can be changed for this hire. Then click Review Packet. Check the documents, the signing order and the Egnyte folder; fill in anything the template still needs. Pay is typed per offer - two people hired for the same role on the same packet can be paid differently - and prints wherever the template says {{salary}}; the review warns if the letter never shows it. A packet that is already out is never edited: void it and send a new one with the new values.',
          'A former employee applying again with the same email is a rehire: the review says so, and when they sign their old People record is reactivated as Onboarding - no second record. Someone still active with that email cannot be hired again; edit their record instead.',
          'Tick the confirmation and click Send Packet. The new hire is emailed at their personal address and signs first; you countersign for the company after them - the company never signs before the person. If something is wrong, void it and send a corrected packet. A packet sent before 10/22/2026 that is still waiting for your signature shows Sign Now on the candidate card until you do.',
          'The new hire needs no Nexus login: the email carries their own signing link, they confirm a one-time code sent to the same address, and sign. The email says who signs for the company after them.',
          'The candidate card shows who has signed. Void stops a packet; after a decline, void or expiry you can send a new one. While a packet is out you cannot reject the candidate or schedule another interview round - void it first. Correcting the candidate\'s email re-sends the packet to the new address and kills the old link.',
          "When the new hire signs, Nexus adds them to People as Onboarding, sets their pay from the start date, starts the onboarding checklist and files the signed packet in their Egnyte folder (Human Resources > Employees > their name), which they see in Workday > My Documents. If Egnyte is down it retries; use Retry Filing on the candidate if it says Not Filed. If it keeps failing because the folder cannot be made (for example the company's Human Resources folders are missing in Egnyte), click File Manually and browse to a folder that exists in the Egnyte folder picker (it opens at their folder when Nexus knows it; you can also paste a path or Egnyte link and click Go To Folder), then Use This Folder - the offer letter and hiring packet are filed there together. Once signed they are not shown above the profile tabs: each is one line under Signed Paperwork on the Documents tab, with its Egnyte filing, Retry Filing and File Manually.",
          'If a signed packet could not be applied (the card says Signed, but not applied), the signatures are safe in Nexus Sign - click Retry; if it keeps failing, send the message shown to support.',
        ],
      },
      {
        title: "Promote or Change Someone's Role",
        steps: [
          'Set up the letter once in Settings > Hiring & Onboarding > Hiring Documents under Promotion Letter: Add Packet, upload the letter PDF (or type it), place the signature boxes for the employee and the manager (employee first), and save. A promotion letter is always countersigned: the employee signs, then their manager (or HR) - a letter with only the employee\'s signature box is not accepted. A packet can be for every role or for particular roles.',
          'Only HR (People editors who are not limited to their own team), Administrators and Super Administrators can change a role or promote someone - managers do not see Change Role or Promote; a manager asks HR. There is no approval step.',
          'In People: open the person, click Change Role and choose Role Change Without Promotion. Pick the new role, write the reason (required), and click Change Role. It takes effect right away. Their manager and the employee get a bell, and the manager sees the reason. Your own role is changed by someone else in HR or a Super Administrator.',
          'In Settings > People & Access: pick the person and click Change Role. There is no promotion here. Pick the new role, write the reason (required), and click Change Role. It takes effect right away, the same as in People.',
          'In Settings > People & Access (with a company picked, its Roles), clicking Assign on a role and picking someone who already holds another role is a role change too: write the Reason For The Change (one reason for everyone picked; it is shown on their Role History) and click Assign. Someone with no role yet is assigned at once.',
          'Removing someone from a role there (the X next to their name) asks for the reason too, and logs it on their Role History as a change to No role. A role is never changed by adding or removing people as group members - Access Groups refuse job roles.',
          "A role change request sent for approval before 10/22/2026 and still waiting shows on the person's Role tab (and as an orange hourglass next to their name in the People list). HR, an Administrator or a Super Administrator approves, declines or cancels it there; a change made meanwhile cancels it. No new requests can be sent.",
          "Every change is logged under Role History on the person's Role tab in People (and their Access tab in Settings > People & Access): when, from what to what, the reason, who raised it and who approved it - or, for a promotion, who signed.",
          'For a promotion, choose Promotion there, or click Promote on the profile.',
          "Pick the new role, the title in the letter, the effective date (it can be in the past), their new responsibilities, their new pay (in any currency) and the reason (required - it is kept on their Role History), then click Review Letter.",
          'To give a raise, type it in Increase By: it is added to their pay now and New Pay shows the total (an hourly rate of 20 increased by 10 becomes 30). Paid, Frequency and Currency start as their current pay; Increase By works only while those stay the same - for any other change, type New Pay yourself.',
          'Check the change, the signing order and the Egnyte folder. Any time sheet already signed from that date is listed - it is flagged for review, not repriced.',
          "A promotion letter built from Documents carries the new role's job description, the same as an offer letter: the letter first, then the job description (the role's file, its Job Description template, or its typed duties), then a page where the employee ticks that they read it. A role with no job description still promotes - the letter goes alone. A role change without promotion carries none.",
          'Tick the confirmation and click Send For Signature. The employee signs first, then their manager. Each gets an email whose button opens their signing screen in Nexus directly.',
          "When both have signed, the new role (and its access), the title and the pay take effect - the pay dated from the effective date - and the letter is filed in their Egnyte folder under Promotion Documents, where they see it in Workday > My Documents. The employee, their manager and the company's HR contact get a bell.",
          'Promotions are made in People only. The roles themselves are set up in Settings.',
        ],
      },
      {
        title: 'Offboard Someone',
        steps: [
          "Set up the separation package once in Settings > Hiring & Onboarding > Hiring Documents under Separation Package: Add Packet, upload the documents, place the signature boxes (the company first, the employee last), and save.",
          'Open the person in People and click Offboard.',
          'Enter their last day and why they are leaving: Voluntary Resignation, Job Abandonment (they quit without notice and stopped showing up), Termination, End Of Contract, Retirement or Death. Choose what happens to their mailbox, who gets their tasks (blank = their supervisor), and whether to export their mailbox and start the offboarding checklist. The mailbox export is only started here; once it is ready, Download .zip is on their Documents tab.',
          'Click Review. If the last day is today, their access ends as soon as you confirm and the paperwork goes to their personal email. If it is later, the paperwork goes to their work email; they keep their access through their last day and Nexus marks them Left the morning after by itself.',
          'Tick the confirmation and click Offboard Now (or Schedule Offboarding). You sign the package first; they sign last. Untick the package to offboard without documents.',
          'Leaving does what changing their status to Left always did: items returned, tasks handed over, Microsoft 365 sign-in blocked and sessions ended. If the package is still unsigned when their account closes, it moves to their personal email (add one on their profile first) so they can still sign. The signed package is filed in their Egnyte folder under Separation Documents.',
          'A scheduled offboarding shows on their profile until the day - Cancel Offboarding keeps them active and voids any paperwork still out. Voiding the package in Nexus Sign does not cancel the offboarding. If the package was declined or voided, running Offboard again replaces the scheduled one.',
        ],
      },
      {
        title: 'Approve Time Off',
        steps: [
          'Open People > Time and click Time Off (or the bell alert, or Approvals in the left menu).',
          'Open the request and click Approve or Reject. The Team Leave Calendar above the list shows who else is out that month.',
          'If the company has Second Approval By HR on (Settings > Time Off & Leave > Time Off Approval), your approval sends it to HR, and the employee sees Awaiting HR Approval until HR decides.',
        ],
      },
      {
        title: 'Run an Onboarding or Offboarding Checklist',
        steps: [
          'Marking a candidate Hired starts their onboarding checklist, and a signed promotion letter starts their promotion checklist. For anyone else, open their profile, click the Checklist tab, then Start Checklist.',
          'Someone already working here with no onboarding record (full paperwork, but no picture ID on file, say): click Run Onboarding Audit on their Checklist tab, or tick several people under People With No Onboarding Record in Settings > Hiring & Onboarding, the company picked, > Checklists and click Start Audit For N People. An audit is an onboarding checklist marked Audit, dated from the day it starts (not their old start date). Every step is checked against their record at once - an ID document on file, a verified work authorization, the signed hiring packet - and what is there is ticked with that date (Marked done by Nexus: ...); the rest goes to its owners as tasks, one email per owner for the lot. Someone with an open onboarding checklist is skipped, so nothing starts twice. Download Audit Record on the checklist gives a CSV of every step, its status, who or what closed it and on what date - the proof that on that date it was all on file.',
          'Pick Onboarding, Promotion, Offboarding or Leave or Suspension. Promotion asks for the date the new role takes effect. Offboarding asks for the exit date and the exit type; start it the day notice is received.',
          'Each checklist gets ONE task in Tasks - for example Onboarding - Jane Doe - assigned to the head of the company\'s HR department, in the company\'s HR project (Settings > Hiring & Onboarding, the company picked, > Checklists > Where Checklist Tasks Go; by default the HR department\'s #General project, else one named Human Resources). Every step is a subtask of it, assigned to that step\'s owners and named with the person (Laptop Shipped - Jane Doe), so an IT or Accounting owner sees theirs on My Tasks while the task stays in the HR project; My Tasks shows a subtask\'s project and, under it, Subtask of: the task. It works both ways: completing a subtask marks that step done on the checklist, and ticking a step on the checklist completes its subtask. HR completing the whole task marks every remaining step done; when the last step is done the task completes by itself. A step given to someone else moves its subtask to them. A role with several owners shares the subtask - any of them completing it marks the step done. Changing Where Checklist Tasks Go offers Move The N Open Checklist Tasks Too, so the tasks of checklists already running follow. Checklists started before 10/23/2026 had a task per owner; the next time they update, their subtasks move under the one task and the emptied ones go to the Recycle Bin. Comments and due dates are shared too: a comment on a step shows on its subtask and one on the subtask shows on the step (with who wrote it and when), and moving the subtask\'s due date moves the step\'s.',
          'Each step shows its owner and due date. Click the circle to mark a step done, the block icon to mark it N/A with a reason, or the people icon to change the owner or date.',
          'Steps marked Auto-Ticks are marked done by Nexus itself when it sees it happen, for example a finished provisioning run or the status changing to Left.',
        ],
      },
      {
        title: 'Give a Manager Their Team in People',
        steps: [
          'Administrators: give the person the Manager tier and the People grant (through their job role or a group). Nothing else to switch on.',
          'They see only the people below them in the reporting line - their direct reports and everyone who reports to those people - set by Reports To on each profile.',
          "In People they get the team's list and five read-only profile tabs: Overview, Role, Assets, Work Mode and Work Logs. Organizational Chart, Checklists, Analytics, Exits, Performance, Add Person, documents and compliance are hidden.",
          'They also get Hiring in full - candidates, interviews, openings, offer letters and hiring packets - working like anyone else with the People grant: what their People level allows, across the companies they can reach, not only their team. Offer pay shows only with the Pay & Benefits grant. Hiring never opens an employee\'s promotion or separation papers.',
          "For their DIRECT reports (Reports To is the manager) there are also a read-only Pay & Benefits tab (base pay, pay history, benefits and deductions, and paystubs to open - no Edit, no uploads, and no bank accounts) and a Reimbursements tab with the claims they filed. People further down the chain do not show them.",
          "In Time they see the team's hours, time sheets (Payroll), the Action Log (punch requests and missing punches) and time off - never pay or wage figures, and no payroll files. They can fix their team's time (add a missing punch, correct a time, decide punch requests) except while a time sheet is back with the employee or finalized. Adding a missing punch, they tick Clock In, Clock Out or both - an open shift today starts with Clock Out unticked, and a punch can never be in the future. Changing hours they already approved sends the time sheet back to them to approve again.",
          'HR staff who need everyone should be Super Administrators (administrator and up), which is never limited.',
        ],
      },
      {
        title: 'Review and Approve Time Sheets',
        steps: [
          'Open People > Time. Time Sheets to Review lists every time sheet waiting on you once its period is over, submitted or not.',
          'Click Review All Clean to go through every time sheet with nothing flagged in one pass: look each one over (Open shows the full time sheet), tick it, and click Approve Reviewed - only the ticked ones are approved and sent to sign. Flagged ones stay in the list with a note saying why.',
          'For a flagged one, click Review, fix the hours and decide any open punch fixes - approval waits until none are pending.',
          'Click Review & Approve, or write what needs changing and click Send Back.',
          'The employee is asked to sign - the request comes from Nexus, not the manager. Their signature finalizes the period, and the signed copy files to their Egnyte folder under Timesheets & Attendance.',
          'The signed copy reads like the Time Sheet screen. Page 1 is the whole time sheet - name, company, employee code, department, period and pay rate, then every day and shift with its breaks, the weekly totals, pay rate and wages, and the hours and wage summary - fitted onto one page however many punches there are. Page 2 is the employee\'s attestation that the hours are accurate and correct (California staff also confirm they were provided every meal and rest break California law requires and have no work-related injury or illness this pay period not already reported to their supervisor), their signature and date, and the Approval History: every step with who and when, ending with the employee\'s signature, which finalizes it. Then the Nexus Sign certificate. Notes written by a manager or HR are left off, since the employee signs it.',
          'Until they sign, Nexus keeps asking: the employee gets a Sign Your Time Sheet notice every day and is asked again right after each clock-in (the punch is always recorded first), and your Daily Briefing lists everyone who has not signed a time sheet you approved.',
          'HR only: for someone who left, or who has not signed 3 days after approval, open their time sheet and use Employee Not Signing? > Finalize Without Employee Signature, with a reason. From the third day the HR contact\'s Daily Briefing lists each one with a button to that time sheet.',
          'Managers and HR: Print Time Sheet (in the toolbar) opens the period as a PDF to print and sign on paper instead of in Nexus Sign. It shows once the manager has approved the period (and on finalized periods), for any employee, prints every punch, break and note, and changes nothing in Nexus. Times on a team member\'s Time Sheet always read in that employee\'s own timezone.',
        ],
      },
      {
        title: 'Get Ready for Payroll',
        steps: [
          'Open People > Time > Payroll and click Payroll Readiness at the right of the tab row (California Review sits beside it). Each opens its results below; the X closes them.',
          'Read the chips: Ready, Need Attention (not approved, not signed, missing punches, open fixes, no pay rate), With Variance (25% or 8 hours off last period or the schedule, by default) and With Anomalies.',
          'Click Open Time Sheet on a person to fix what is wrong, then click Refresh.',
          'Export (CSV, QuickBooks IIF or Export for Intacct). If anyone is still not ready Nexus asks before downloading, but it never blocks.',
        ],
      },
      {
        title: 'Add a Bonus to a Time Sheet',
        steps: [
          'Open their time sheet in People > Time for the pay period the bonus belongs to.',
          'In the Bonus section at the bottom, write what the bonus is for and the amount, then click Add Bonus.',
          'Each bonus is its own line in the pay summary and is added to the total. It prints on the Time Sheet (and the signed copy, when added before the employee signs) and on a contractor\'s invoice.',
          'The employee is notified at once with the amount, and sees the bonus on their own Time Sheet (Workday > Time Sheet) - what it is for, who added it and when.',
          'A bonus needs no approval or signature (Neil, Oct 23): adding or removing one never sends the time sheet back to the manager and never asks the employee to sign again - an approval or signature already given still stands.',
          'A bonus cannot be added or removed on your own Time Sheet. Once a period is finalized only HR can still add or remove one, at the very end - the period stays final.',
        ],
      },
      {
        title: 'Add Time for Someone',
        steps: [
          'Open their time sheet in People > Time and click Add Time (or Add Time beside a person in the Action Log).',
          'Pick the days - each one says what it holds (Needs Out, Off - Vacation, Holiday, Locked).',
          'Set Clock In, Clock Out, Unpaid Break and Type once, or tick Different hours per day. Use Shift Hours or Use Usual Hours fills them.',
          'Write the Reason, click Preview to see what will be written, then add it. Undo takes the whole batch back.',
        ],
      },
      {
        title: 'Decide a Probation',
        steps: [
          'New hires are tracked from their start date for the probation length (Settings > Hiring & Onboarding > Probation, or the person\'s own). People already past their window when tracking began are not tracked, and contractors, externals and guests never are.',
          'A Probation Ending or Probation Overdue chip shows on the person in People. Open them; the Probation card is on their Overview.',
          'A manager clicks Recommend and picks Confirm, Extend or End Employment with a reason - it is a recommendation, sent to HR. HR (the company\'s HR contact, an administrator or a Full People grant) clicks Review Recommendation or Decide.',
          'Confirm Employment and Extend Probation (with a New End Date) send a letter through Nexus Sign; the employee is its only signer. End Employment opens the normal Offboard flow.',
          'A probation past its end with no decision and no recommendation waiting becomes Passed Probation by itself (HR can still Send Letter). HR can also Remove From Probation - nothing restarts it - or Start A New Probation for a new role.',
        ],
      },
      {
        title: 'Ask for a Salary Advance for Someone',
        steps: [
          'Nobody asks for their own advance, and it is not in Workday. Open the person\'s Time Sheet in People > Time - you must be their direct manager, or HR for them.',
          'In Salary Advance, click Ask For A Salary Advance (or Salary Advance if you are HR with the Pay & Benefits grant). Enter the amount, Repay Over (Pay Periods) and What It Is For.',
          'A manager\'s or HR\'s request goes to HR with the pay grant (Send To HR), who approves or declines it. A grant is approved at once.',
          'HR clicks Mark Paid Out with the date and method once the money has gone out. Each repayment is a Salary Advance Repayment line on the person\'s Time Sheet; HR can move an installment or Change Schedule. Whoever asked can Cancel Request while it waits.',
        ],
      },
      {
        title: 'Decide Extra Time (India Contractors)',
        steps: [
          'An India contractor on the India Contractor Policy claims Extra Time on a day of their Time Sheet (Claim Extra Time, with What Was the Work).',
          'HR - the company\'s HR contact, else the Super Administrators - opens People > Time > Extra Time. The claims waiting are listed oldest first.',
          'Approve all or fewer of the hours, or Decline with a reason. Nobody decides their own claim, and the month\'s Time Sheet cannot be approved while a claim of that month is pending.',
        ],
      },
      {
        title: 'Start a Review Cycle',
        steps: [
          'Open People > Performance and click New Review Cycle under Review Cycles.',
          'Give it a Name (for example 2026 Year-End Review), pick the Company and the Due Date. The period is the last six months unless you change it. Click Start Review.',
          'Everyone active at that company who is past probation is in it - contractors, externals and guests are not. Anyone who joins the company before it closes is added by themselves.',
          'Everyone is told at once. Reminders go out by themselves: 3 days before each due date and on the day. The self review is due a week before the Due Date.',
        ],
      },
      {
        title: 'Share Reviews',
        steps: [
          'Open the cycle. The table lists each person, their manager, the stage (Self Review, Manager Review, Ready to Share, Shared, Acknowledged) and the rating, with a count of each rating at the top.',
          'Click Share All Ready to share every finished review at once, or open one and click Share With <name>. The employee gets a bell and acknowledges it in Nexus Sign.',
          'On a review you can also Send It Back to the Manager with a note, change who it is Written By (they are told), Recall a shared one or Remove From Review.',
          'Close Cycle when it is done. If reviews are still unfinished, Nexus asks first - Close Anyway or Keep It Open.',
        ],
      },
      {
        title: 'Close an Exit',
        steps: [
          'Open People > Exits. Exits In Progress lists everyone leaving.',
          'Open one for their final settlement statement: last day, the Final Time Sheet, Leave Balances, Approved Reimbursements Not Yet Paid, the Salary Advance To Recover, Company Items and the Offboarding Checklist. Amounts need the Pay & Benefits grant.',
          'Click Mark Reviewed, then Generate PDF - it is kept in their documents and filed to Egnyte. Then Close Exit.',
          'The statement is information for payroll - Nexus does not run the final pay. Leave is use it or lose it and shows Not Paid Out (Company Policy), except where the law requires a payout (California vacation).',
        ],
      },
    ],
    features: [
      { name: 'People', desc: 'The directory of every employee and contractor, with filters by company, department and status. Two tabs: Active, and Inactive for anyone marked Left or Inactive - a status change moves them there with their full record; Remove from Nexus is only for records that should not exist. The Overview shows the whole personal record, current and permanent address included.' },
      { name: 'Employee Record', desc: 'Job, reporting line, contact, emergency contact, documents with expiry dates, and history. The Compliance tab (HR only) holds right-to-work details and, for India, the PAN - shown masked, printed on a contractor\'s invoices. A contractor\'s Next Invoice Number is set once under Contractor Engagement; each invoice Nexus sends then counts up from it, and Invoice Description is the service line it prints. Reports To can be a Nexus person or an External User (listed in their own group) - a contractor or client-side lead someone answers to. Backup Manager covers the person when their manager is out and has the same rights over them as the manager: time sheets, punches, time off and approvals. It covers that person only - the people who report to them have backups of their own. Leave it on Default and it is the manager of their manager, or the HR contact of their company when there is none.' },
      { name: 'Office & Contact', desc: 'Office, mobile phone, office phone, street address, city, state, ZIP and country or region - the contact info Microsoft 365 shows in Outlook and Teams. Pick the country first: State or Province then lists that country\'s states, and changing the country clears the state. People > Reports shows each person\'s state beside their country. It is kept in step both ways: edit it here (Edit on the profile) and Microsoft 365 updates when you save; a change made in the Microsoft 365 admin center comes into Nexus within 15 minutes, or straight away with Sync Now. If both sides changed the same field, the Nexus value wins. Job title and department sync the same way. Only production writes to Microsoft 365.' },
      { name: 'Hiring', desc: 'Three views. Pipeline: candidates through Applied, Screening, Interview, Decision, Offer and Hired (Rejected has its own lane), with interview scores. Openings: job openings - an approved headcount request becomes a Draft opening (a company with Headcount Requests off starts one with New Opening); write the public job description and Open it to put it on the company\'s careers page; the last seat hired marks it Filled. Post On LinkedIn copies a ready posting and opens LinkedIn. Headcount: requests to hire, as in Team > Headcount, for HR.' },
      { name: 'Organizational Chart', desc: 'In the People tab\'s dropdown, beside People and Performance. Reporting lines as a tree of cards you pan and zoom, colored by division (a division set on a lead\'s record colors everyone under them). It opens on the top of the biggest tree; Fit (the corners icon) shows the whole chart and the percentage goes back to 100%. Find a name or title steps through every match with Enter. Click a card, or press Enter on it, for the person; the × that removes a reporting line shows when you point at a card. Drag a card onto a manager to move someone; drop it in open space to clear their reporting line. Every card reads Name, Role, Department and Company. External Users in the toolbar (off by default, remembered on this device) adds active guests and contractors under whoever they report to, each card marked External. Everyone can see the same chart, read-only, under Team > Directory > Organizational Chart.' },
      { name: 'Time Off', desc: 'People > Time > Time Off (it was the Leave tab until 10/27/2026): time-off requests to approve or reject, narrowed by Year and Month, and the Team Leave Calendar of who is out. With Second Approval By HR on, a request the manager approved waits for HR. HR also gets the leave balances - the start date they count from, a one-time import of the opening balances from QuickBooks, everyone\'s balance with corrections, each person\'s policy - the Leave Year End preview with Apply Year End, and Approval Delegations. The policies, the year-end rule, the time off reasons and the holiday policies are Settings > Time Off & Leave (Leave Policies, Time Off Reasons, Time Off Approval, Leave Year-End, Holiday Policies); each company\'s own holiday calendar is under Settings > Companies.' },
      { name: 'Time', desc: 'Team punches, time sheets and payroll hours. The hourly time sheet reads like SwipeClock\'s, line by line: Date, Edit, In, Out, Deducted Time, Category, Total Hours, OT, Location, Pay Rate, Wage. A shift with a break reads as punch pairs, like SwipeClock - one row from the clock-in to the break, the next from the break end to the clock-out, each with its own hours - and a thin line between them gives the length and times of the break. Edit and Add sit in the same two places on every row. A punch someone entered or changed reads bold, and the In and Out times are color-banded as on SwipeClock (the key sits above the grid): green is a punch exactly as the clock took it, blue is one HR entered or changed, and a manager\'s change stays in the normal color. Hover any time for its punch history - the exact time and what it was rounded to, where it came from (mobile app, web browser or phone, with its IP address, a manager\'s entry), and who entered or changed it and when. Add Note in the toolbar leaves a note on a day (pick the day, write it; the employee does not see it). The line under the day then reads Note by employee, Note by HR and On the punches (the reasons on edited punches), one line each; the Log column at the right opens the day\'s Work Log. Edit on a row opens that shift - change the in or out time, the location or the Type, or delete the in-punch, the out-punch or both (a deleted punch comes out of the hours; the audit record keeps it with who deleted it); on the row after a break (or by clicking the break line), Edit fixes the break instead - adds its missing end, or deletes it (give a reason; its punches come off the card and the audit record keeps them). Add on a day adds time for someone, on any pay type: pick the Type - Regular, Break, Sick, Vacation or Personal - and set its start and end. A Break has to fall inside a clock-in and clock-out that day - one outside a shift is refused, never silently dropped. Sick can be part of a day, for example one hour. On an hourly card leave pays the base rate; on a fixed-salary card a leave day is deducted like an absence unless hours were also worked. Every change shows on the card at once - no reload needed, and a reload reopens the card that was open. The employee list filters by company and by department (the selects above it show when there is more than one to choose from); the person picker follows the same filter. The Pay Period box at the top of the employee list picks the period first (the arrows, or click the dates for the list of periods); picking someone else keeps that period, so you can go through everyone for one period without picking it again. Someone who went inactive or left before the period is not on the list for it; someone who left during it stays for their last pay. A fixed-salary card is the same Time Sheet as an hourly one - the same summary strip, Needs Attention chips, grid, Hide Empty Days and phone cards - with Day (Present, Absent, Half Day, Weekend, leave...) in place of OT and Effect on Pay in place of Pay Rate and Wage (an India contractor also has Credit, Pool and Extra Time). A salary paid bi-weekly (Pay Frequency on the Pay & Benefits tab) has a bi-weekly card from 11/01/2026, on the same periods as hourly; every other salary has a monthly card. Weekend pay (1.35 x the daily rate, by the hours worked) is for people who work in India only - a US salaried weekend day shows its hours and changes nothing. On a fixed-salary card the Missed days line also says why each day was missed - for example Sick ×2 · Personal ×8 · Absent ×1 - from the leave entered on the day or the approved time off that covers it, and each day covered by approved time off is named on its own row (Personal, or Personal · Half Day when part of it was worked) instead of Absent. A month\'s absences never take more than the month\'s pay - a month with no work pays nothing, never less. A punch the employee asked for shows on its day as Not Yet Approved, with their reason, and Approve and Reject right there. Five tabs for HR: Payroll, Action Log, Time Off, Invoices and Extra Time (a manager sees the first three). Invoices lists each contractor\'s invoice, drafted when their Time Sheet is finalized - Preview the PDF, then Approve & Send emails it to the company\'s Contractor Invoice Recipients (set in Settings > Companies) with the contractor in cc. On the Time Off tab the Year and Month selects narrow the requests to the ones that fall in that period (the status counts follow), and on the Payroll tab the Only People With Missing Punches box narrows the employee list to who still has a punch to fix this period. The Action Log is one list per person of everything that stands between a time sheet and payroll - punch requests to approve or reject (tick several to decide them together) and missing punches to fix on the time sheet (Fix on Time Sheet opens the right pay period). Filter it by department, by name, or to just requests or just missing punches; you only see the people you manage. Someone still on the clock is not listed as missing a clock-out. Who is on or off today is in Team > Shift Planner, and screenshots and hours by location are in Workforce Analytics. Time Sheets to Review sits at the top, with its own count. In the Time Sheet, type in the person picker to filter the list to matching names, then press Enter or click one.' },
      { name: 'Companies, Departments and Locations', desc: 'Set up in Settings, not People: Settings > Companies, then pick the company in the Applies To box. Its Company group holds the profile (including HR Contact, IT Support Contact (named with the manager and the HR contact in the welcome email a new hire gets once their hiring packet is signed) and Contractor Invoice Recipients - the emails that receive a contractor\'s approved invoice, no Nexus login needed), Departments (each with an optional Department Head - the one head Nexus uses everywhere: ticket escalations, hiring screening, equipment reminders and the Directory - and a Weather Calls switch, on for Construction by default) and the Holiday Calendar (the holiday policies applied to it, plus its own days). Settings > Locations holds the clock geofences, and Settings > Workforce Analytics the company\'s monitoring policy. A location is placed one way: its Google Maps link. In Google Maps click the building so a red pin shows, click Share - Copy link, and paste it into the Google Maps Link box (coordinates copied from a right-click work too). Nexus reads the exact point of the place from the link - a link that only shows a map view is flagged - and fills in the address from the same link, written the US way (25260 N Centre City Pkwy, Escondido, CA 92026), plus the name when the link is a business and the Name is empty. If the link has no address, or you need to change it, click Enter Manually and type it. The map on the right jumps to the location; drag the pin (or click the map) onto the exact building, and a pin moved far from the link point is flagged. Set the radius in feet with the slider (330-1,000 ft suits most locations; under 330 ft, phone GPS drift flags people who are on-site). Distances everywhere read in miles and feet. In the Location Library, the Companies dropdown sets who punches in there: tick All, or tick the companies that use it. The radius slider sits under the map. Show Punches Here (off unless you turn it on) shows the last 30 days of punches as green (inside) and red (outside) dots, and warns if a change would turn punches that were on-site into Out of Location. A location marked Verify Location was placed with the old map pin: edit it and paste its Google Maps link once. Office Internet Address (optional, usually blank - Nexus learns each location\'s network by itself from phone punches made there): type the public internet address only for a brand-new location nobody has punched at by phone yet; a computer without GPS punching from it counts as at the location (its own rough guess is often hundreds of feet off); a phone\'s GPS still decides and Location Off stays Location Off. Only a public address or a small range is accepted.' },
      { name: 'Records Audit', desc: 'Every morning Nexus checks each active person\'s record for what HR must have on file - picture ID, manager, start date, worker type, personal email, emergency contact and (in the US) verified work authorization - and for documents, work authorization and contracts past their date. A banner at the top of People lists who needs attention (click Review). The company\'s HR department head and backup get one notification per company, updated until everything is fixed (else the HR contact, else the Super Administrators). Turn it off under Settings > Emails & Reminders > HR & Compliance Reminders.' },
      { name: 'Checklists', desc: 'Onboarding, promotion, offboarding and leave checklists per person, on the Checklist tab of their profile. A checklist is the company\'s steps plus the extra steps of the person\'s role (Team > Role Checklists). Steps are grouped by phase, each with an owner and a due date counted from the start date, the exit date or the leave start. Business-day steps skip weekends and the company\'s holidays; a date that lands on a weekend moves to the Friday before; a step whose date has already passed when the checklist starts is due that day. When the start date on the profile changes, open dates move with it. Which steps a person gets depends on their worker type and country (an I-9 for US employees, PF for India, a W-9 for contractors; everyone, contractors and India included, gets Picture ID On File, ticked by itself once an ID document is on the Documents tab) and, for offboarding, the exit type. Owners get one bell reminder per checklist when steps are due tomorrow or overdue, and see their steps as subtasks on My Tasks, where they can tick them without People access. Workday shows no checklist. Click a step to comment on it; a step with comments stays open so the thread is in view. Change Owner lists the step\'s department head and backup first, then everyone in Nexus People. Starting an offboarding checklist changes nothing in Microsoft 365 - Left happens only through Offboard, which records the termination date and runs the leaver steps once.' },
      { name: 'Checklists Overview', desc: 'People > Checklists > Overview: everyone with an open onboarding, promotion, offboarding or leave checklist in one list, most urgent first. It is only for running them - the steps are set up in Settings. Tiles count Onboarding, Promotion, Offboarding, On Leave, Steps Overdue and Waiting On You; click one to filter. Each row shows the person, the checklist and its date (for example Starts 11/02/2026 - in 12 days), progress, and the next step with its owner and due date. Click a row to open that person on their Checklist tab. People with an open checklist also show a small progress chip in the directory and next to their status on the profile - it names the checklist, not the person (Offboarding Checklist 5/26 in amber, red once steps are late), so someone who has Left reads Left with their checklist beside it; when every step is done it turns green, Offboarding Complete. Click the chip to open their Checklist tab.' },
      { name: 'Checklist From A Status Change', desc: 'Changing someone to Left or Inactive offers to start the matching checklist in the same step (ticked by default) when they do not have one yet: Left starts offboarding with the exit type you pick, Inactive starts Leave or Suspension. It counts from the effective date, or today; steps already past are due straight away.' },
      { name: 'Checklist Settings', desc: 'Settings > Hiring & Onboarding > Checklist Library holds the standard steps; pick the company in the Applies To box and Checklists is that company\'s. HR, IT and Accounting steps go to the head and the backup of the department of that name (Settings > Companies, the company picked, > Departments: HR or Human Resources, IT, Accounting or Finance) - there is no separate checklist owner setting. Those three always own steps; under Departments That Own Steps on the company\'s Checklists tab you can tick any other department (Estimating, Construction...) and pick it as a step\'s owner, and its head and backup get those steps (no head or backup active, or unticked later: HR takes them) - both get the task, and either one closing it closes it (Payroll and Finance steps are Accounting\'s, Equipment is IT\'s). Manager steps go to the person\'s reports-to (no reports-to: their department head). With nobody active in the department, HR steps go to the company\'s HR contact, and anything still unowned goes to the Super Administrators. Changing a head or backup moves the open steps (and their tasks) of checklists already running, except steps someone reassigned by hand. The steps for Onboarding, Promotion, Offboarding and Leave or Suspension read as plain sentences grouped by phase; click a step to edit its title, owner, timing, who it is for and how it gets marked done. The owner can always tick a step; How It Gets Marked Done also lets you pick any number of automatic conditions, and any one of them being true ticks the step by itself - for example An ID document is on file (Documents tab, not expired), Work authorization is Verified on the Compliance tab, The signed hiring packet is on file, an emergency contact on the profile, or a finished provisioning run. These check the person\'s own record, so a step ticked by Nexus says which condition did it and when (Marked done by Nexus: an ID document is on file, 10/23/2026). It ticks the moment the record changes - a signed offer or hiring packet, a finished provisioning run, an ID uploaded, a profile saved - and its task completes with it. Every role then adds its own steps. With the company picked, Hiring & Onboarding > Checklists shows Baseline Steps - the steps every hire at that company gets first, whatever the role: the Checklist Library\'s until the company makes its own copy (View And Edit, or Copy From… the library or another company) - then Who Does Each Step and the Role Checklists audit: one row per role with its Onboarding, Promotion, Offboarding and Leave steps, Baseline Only (N steps) in grey when the role adds nothing of its own (the baseline covers it, so it counts as built), or Missing in orange when there are no steps at all - click either, or Build, to build that role\'s steps right there, and tick Only Roles With Something Missing to see what is left. Open checklists update with every change (steps already done stay as they were). A role\'s own extra steps are edited in Settings > People & Access, the company picked, > Roles > a role > Checklists, or in Team > Role Checklists.' },
      { name: 'Payroll Readiness', desc: 'People > Time > Payroll: one check of a pay period before payroll runs - who is not ready, big changes against last period or the schedule, and unusual weeks, each with a one-line reason. Managers see it without pay figures. What counts as a big change or an unusual week is Settings > Time & Pay > Payroll Readiness - a default, and each company\'s own.' },
      { name: 'Retro Pay', desc: 'People > Time > Payroll, for people who can see pay (not the Manager tier): back-dated rate changes on finalized periods - hours, rate paid, rate now and the amount owed - with totals and Download CSV. Finalizing freezes each day\'s rate, so a later back-dated raise shows here instead of changing the finalized card.' },
      { name: 'California Review', desc: 'People > Time > Payroll, HR only: Run Review checks the period of each hourly employee who works in California (their work site, where they punch, or their company\'s sites) - meal breaks and waivers, 7th-day and double time, days over 16 hours, split shifts (only when the pay does not already cover the premium), reporting time, the state minimum wage (Settings > Time & Pay > California Minimum Wage) and manual time with no reason. Flags are counted by type and grouped by person, each saying what happened and what is owed; Pay Meal Premium, Already Handled, Adjust Time Sheet or Resolve with Note. A flag opens again by itself if the facts change. People whose work state is unknown are listed to set. Employees never see these flags.' },
      { name: 'Meal and Rest Premiums', desc: 'California-rule hourly staff only: Meal Premium and Rest Premium lines on the time sheet, one hour of pay at the day\'s rate. They come from the employee\'s missed-break report, or the manager clicks Add Premium; Remove asks why.' },
      { name: 'Meal Waiver', desc: 'On Pay & Benefits under Time Clock, California-rule hourly staff only: Send Waiver to Sign sends the meal period waiver in Nexus Sign; Revoke Waiver records the employee\'s written request.' },
      { name: 'Approval Delegations', desc: 'People > Time > Time Off, for HR: who covers whose approvals and when. Set one (Whose Approvals, Covered By, dates) for someone who is out and could not set it, or revoke one. Show ended and revoked lists past ones.' },
      { name: 'Probation', desc: 'On the person\'s Overview: status, dates, length, the manager\'s recommendation, the letter and the history. Statuses include Probation Ending, Probation Overdue, Confirmed, Extended, Passed Probation, Past Probation (never tracked, window over) and Removed From Probation. Probation length, the reminder, the two letter templates and the letterhead are Settings > Hiring & Onboarding > Probation - a default, and each company\'s own.' },
      { name: 'Employee Handbook', desc: 'California employees see an Employee Handbook folder at the top of Workday > My Documents; open it and each file has View and Download, like every other document there. Only employees who work in California see it - hourly, salaried and exempt from time tracking alike. Contractors never do, and neither do employees in another state or country. Where someone works is the State on their People record; with no State picked, Nexus uses their work site, where they punch, or their company\'s address. HR sets it under Settings > Hiring & Onboarding > Employee Handbook: the folder\'s Egnyte path (not one file, so a new handbook shows up by itself). A share link works too, but then it is one row that opens Egnyte in a new tab.' },
      { name: 'Salary Advances', desc: 'On a person\'s Time Sheet in People > Time, for their direct manager and HR. HR with the Pay & Benefits grant sees the amounts and decides; HR without it sees only that an advance exists and its status; the manager who asked sees the amount, the status and the decision. Repayments come off the Time Sheet over the chosen pay periods.' },
      { name: 'Extra Time', desc: 'People > Time > Extra Time, HR only: India contractors\' Extra Time claims waiting on a decision, oldest first, and the last 60 days of decisions. Approved Extra Time pays 1.35 times the daily rate divided by 9 per hour.' },
      { name: 'Analytics', desc: 'People Analytics: headcount over time, joiners and leavers (voluntary and involuntary), attrition, tenure, absence and leave liability, by company and for employees, contractors or everyone. Every count opens the people behind it.' },
      { name: 'Exits', desc: 'Everyone leaving, and each leaver\'s final settlement statement: Mark Reviewed, Generate PDF (filed to Egnyte), Close Exit.' },
      { name: 'Performance', desc: 'For HR: Review Cycles (New Review Cycle is a name, a company and a due date), Company and Department Goals (Add Department Goal), and Everyone\'s Goals with Behind and At Risk first. 1:1s are not here - they belong to the manager and the report, in Workday > Performance. The goal update reminder and the 1:1 agenda reminder are Settings > Performance > Performance Reminders.' },
      { name: 'KPI Scorecards', desc: 'Settings > Performance > KPI Scorecards, per company: each job role (People > Roles) gets the KPIs it is scored on - Nexus-measured ones (tasks on time, replies within target, on-time arrival, training and more) or manual ones a manager rates with a reason (at most 30% of the weight) - each with a weight, a target, a threshold and a cap; the weights total 100. Copy From fills a role from another role or from a Shared Set (named sets HR keeps as starting points); Start From a Suggestion fills a sensible set. A change to a scorecard in force applies from the first of next month, so every score is explained by the rules that applied. The bonus percentage is set per role too (coming next).' },
      { name: 'My Score', desc: 'Workday > Performance > My Score: your job role KPI scorecard applied to the month - each KPI with its weight, target and how far you got, and the total out of 100. Nexus-measured KPIs fill in by themselves; a manual KPI shows Awaiting a Rating until your manager rates it (1 to 5, with a written reason you can read). A KPI with no data yet is left out and the other weights are scaled up, so a gap in data never costs points - the card says how much of the weight was measured. Use the arrows to look back at earlier months. Managers see the score of each report in My Team and rate manual KPIs from that page; HR may rate too.' },
      { name: 'Bonus Plans and Bonus Runs', desc: 'Settings > Performance > Bonus Plans: each job role gets a target bonus as a percentage of base pay, paid monthly or quarterly, and a payout curve read off the KPI score - nothing under the threshold score, a share of the target at the threshold, the full target at 100, and optionally more when every KPI is over target. People > Performance > Bonus Runs: once a period has ended, HR starts the run and Nexus prices every person in a role with an active plan from their pay rate and the average score of the period. Managers see a Bonus Review card in My Team with the score and payout of their people (never the money) and may adjust within the bound of the plan with a reason; HR sees the amounts, may adjust or exclude with a reason, reads the Fairness tables (the same figures by manager and by department, flagged when adjustments lean one way or scores show no spread), approves, then pays - one bonus line per person on the Time Sheet of the pay period open on the day it is paid (the next payroll, as a bonus normally is), and each person is told the amount. A run keeps the values it was priced with; a later plan or pay change never rewrites it. Before starting, the period shows who would be on the run and which manual KPIs are still unrated; from the 25th each manager is reminded of ratings still missing for the month. Managers are told when a run opens and mark their people Looks Right (or adjust); HR sees how many lines managers have reviewed and may set a budget for the run (over it is flagged, not blocked). A plan may take part of the bonus score from the latest completed review rating (Exceeds 100, Meets 85, Partly Meets 55, Below 0). Hourly base pay is what the Time Sheet paid for the period. Every save of a plan is kept in its History.' },
      { name: 'Performance on the Profile', desc: 'On a person\'s Overview, for their reporting chain and HR only: their numbers this quarter, their current goals and their reviews, with the signed copies of past ones. Anyone else does not see the section at all.' },
      { name: 'Who Sees a Review', desc: 'The employee sees their own self review, and the manager\'s review once HR shares it. Their manager reads the self review once it is submitted. Managers above read the manager\'s review once it is written and the self review once it is shared. HR sees everything. Ready for Promotion and the private note for HR are never shown to the employee or printed on their copy; the private note is seen only by HR and the person who wrote it.' },
      { name: 'Work Mode', desc: 'On an employee profile: On-Site, Remote (punch from anywhere) or Hybrid (their usual locations some days, remote on others - a punch at a company location counts at that site, anywhere else counts as Remote, never Out of Location). For On-Site and Hybrid, optionally click their usual locations - any number of them. A punch inside any company location counts as at that site; their usual sites only win where two sites overlap.' },
      { name: 'Time Clock Exemptions', desc: 'On an employee profile, under Time & Scheduling > Time Clock: the same three exemptions a role has, for this one person - Exempt From Screen-Share Monitoring, Skip Day and Break Messages, and Exempt From Time Tracking (no time clock, no Time Sheet). Each switch saves on click. One their role already turns on shows on and locked with the role named; change that one on the role in Settings > People & Access.' },
    ],
    manager: {
      title: 'HR & Admins',
      points: [
        'Compensation (salary, pay type, bank accounts, benefits and deductions) is only visible with the People - Compensation grant. A contractor\'s PAN and GSTIN are entered under Bank Accounts on Pay, Benefits & Bank and print on their invoices - the PAN is the same one Compliance shows, so changing it in either place changes both. Approve & Send emails the invoice to the company\'s Contractor Invoice Recipients with the contractor in cc, subject "<invoice date> - <contractor> (<total>)"; the email says which month it covers (or which dates, for a bi-weekly contractor) and who approved it. HR can Approve & Send from the Invoices tab or from the Invoice card under the contractor\'s Time Sheet. Reopening a period voids an unsent invoice and its number is reused for the corrected one; a sent invoice keeps its number.',
        'The Manager tier with the People grant sees only their own team (everyone below them in Reports To), read only - Hiring aside, which they get in full. Pay shows only on the Pay & Benefits tab of their DIRECT reports, read only and without bank accounts - never in Time, and the Compensation grant does not widen it. HR staff who need everyone should be Super Administrators.',
        'Offboarding: start the offboarding checklist the day notice is received, hand over their tasks, set mailbox handling, then mark them Left. Left logs them out of Nexus on every device straight away and, when the mailbox is removed or shared, ends their Microsoft 365 sessions too (Outlook and Teams on their phone stop working).',
        'Changing a status asks for a reason, and every change is kept in history.',
        'Punch locations are judged punch by punch from where the punch was made: the time sheet shows the company location the person punched at, or Out of Location when they were inside none of them. Adding and mapping a new site later also corrects earlier punches made there.',
        'Nobody approves their own punch fix or punch edit - it goes to your manager, HR contact or the Super Administrators, and leaves your own approval list.',
        'A person with no manager is reviewed by their company\'s HR contact; with no HR contact either, by the Super Administrators.',
      ],
    },
    tips: [
      'People pickers across Nexus use this directory, so keep names and emails correct here.',
      'Time sheets: the manager clicks Review & Approve once the period is over - the employee does not have to submit first, and nothing is signed or coded by the manager. The employee then clicks Sign & Submit and signs in Nexus Sign; their signature finalizes the period, and the signed PDF logs who approved it and when. Only the employee signs.',
      'Any change after the manager approved - the employee asking for a punch fix, the manager editing - sends the time sheet back to the manager to approve again, and pulls back a copy that was out for signature. HR can change hours at any point without approval; the employee is then asked to sign the changed card. Only HR or a Super Administrator can unlock a finalized period, and they must say why. While it is unlocked only HR can change it - the manager and the employee cannot. When the hours are right, HR clicks Send to the employee to Sign: the employee signs the corrected time sheet, or declines it with what is wrong (it goes back to HR). If they do neither within 3 days it is accepted as sent and finalized again. If nothing needed changing, HR clicks Re-lock (No Changes) and the signed copy stands. The manager is told when it is unlocked and when it is final again.',
      'Payroll: filter the employee list by company and department. With a company picked, QuickBooks IIF downloads the finalized time sheets of that company for the period, ready to import into QuickBooks.',
      'The out-of-fence punch email\'s Review the Punch in Nexus button opens that person\'s time sheet on the period of the punch.',
    ],
  },
  {
    id: 'marketing', name: 'Marketing', group: 'Modules', icon: 'Megaphone', view: 'marketing',
    tagline: 'Ads, reviews, business listings and the leads they bring, for every facility.',
    where: 'Left menu > Marketing',
    access: 'Supervisors and above with the Marketing grant',
    purpose: 'Marketing shows how each property is found and chosen: Google Ads spend and results, online reviews and replies, Google Business Profile health, and the leads and move-ins that come in from Cubby. Findings on the Insights tab call out what moved, and the bell tells you when Google Ads spend nears or passes its budget for the month.',
    gains: [
      'See spend, clicks, leads and move-ins by property.',
      'Reply to reviews before they go stale.',
      'See what moved and why under Findings on Insights.',
    ],
    walkthroughs: [
      {
        title: 'Answer New Reviews',
        steps: [
          'Open Marketing and click the Reputation tab.',
          'Find the reviews still awaiting a reply (the Pending Replies count shows how many).',
          'Open a review, write your reply and click Reply.',
        ],
      },
      {
        title: 'Check an Ad Budget',
        steps: [
          'Click the Ad Performance tab.',
          'Pick the date range (Last 7 Days, This Month and others).',
          'Click Set Budget to change a property\'s monthly budget.',
        ],
      },
    ],
    features: [
      { name: 'Ad Performance', desc: 'Google Ads campaigns: spend, clicks, CTR, conversions and cost per lead, with budgets.' },
      { name: 'Reputation', desc: 'All reviews in a live feed, rating trend, NPS and replies.' },
      { name: 'Insights', desc: 'Leads and move-ins from Cubby, lead sources, Google Ads and Business Profile results by property, and Findings from the connected sources.' },
      { name: 'Business Profile', desc: 'Google Business listings: posts, photos, Q&A and listing alerts.' },
      { name: 'Leads', desc: 'The leads in Cubby - open, moved in and lost - with source, status and target move-in date. Read-only; work them in Cubby.' },
    ],
    manager: { title: 'Marketing Leads', points: ['Set monthly ad budgets per property. The bell tells you when Google Ads spend nears or passes its budget for the month.'] },
    tips: [],
  },
  {
    id: 'business-intelligence', name: 'Insights', group: 'Modules', icon: 'InsightsChart', view: 'bi',
    tagline: 'Company-wide numbers from every module, with what needs attention first.',
    where: 'Profile menu > Tools > Insights',
    access: 'Supervisors and above with the Insights grant',
    purpose: 'Insights pulls the key numbers from across Nexus onto one board, counted exactly as each module counts them. Anything past its alert level - overdue, breached, unassigned, expiring - is listed first under Needs Attention; every module then gets its own card of counts. Click a count to see who or what is behind it.',
    gains: [
      'Cross-module numbers in one place, refreshed every 30 seconds.',
      'What needs attention is at the top, worst first.',
      'Any count opens its breakdown by person or by record.',
      'Download the board or any card as CSV.',
    ],
    walkthroughs: [
      {
        title: 'Find Out Who Is Behind a Number',
        steps: [
          'Open Insights.',
          'Under Needs Attention, click Review on a tile (Open when it goes straight to the module), or click any count on a module card.',
          'The breakdown opens: a bar per person, or the records themselves when there is no "who".',
          'Click Take Action to fix it in that module, or, when nothing is wrong, the button that opens the full list there.',
        ],
      },
      {
        title: 'Narrow the Board',
        steps: [
          'Type in the Find a metric box to keep only matching counts.',
          'Pick Critical, Warning or Good to keep only counts at that alert level.',
          'Use Modules to hide the cards you do not read. The choice is remembered on this browser.',
        ],
      },
    ],
    features: [
      { name: 'Needs Attention', desc: 'Every critical or warning count above zero, across every module, worst first.' },
      { name: 'Module Cards', desc: 'Each module\'s counts in its alert colors, plus a breakdown bar, a 7-day attendance trend, or the hiring pipeline by stage where the module has one.' },
      { name: 'Breakdown', desc: 'Click a count to see it by person, or the records themselves.' },
      { name: 'Export', desc: 'Download the board or any card as CSV.' },
    ],
    manager: { title: 'Note', points: ['You only see numbers from modules you have access to.'] },
    tips: [],
  },

  // ───────────────────────────── System ─────────────────────────────
  {
    id: 'support', name: 'Help Center', group: 'System', icon: 'HelpCircle', view: 'support',
    tagline: 'Get help and learn: ask a question, raise a ticket, read this guide, take your training.',
    where: 'Left menu > Help Center',
    access: 'Everyone',
    purpose: 'Help Center (Support until 10/13/2026) is where anyone goes for help or to learn. Search or ask Nexus first - it answers from this guide and the Knowledge Base. Still stuck? Submit a ticket to IT, HR, facilities or any other team - one ticket or a whole batch - and follow everything you have raised. Documentation and the Knowledge Base & Training are here too. You do not need access to the Tickets module to use it.',
    gains: [
      'An answer in seconds for the common questions, with the guide pages it came from.',
      'Help from the right team, with the right questions asked up front.',
      'Live status of everything you have raised, and when to expect a reply.',
      'This Documentation, and your SOPs and training courses, one click away.',
    ],
    shot: 'support',
    walkthroughs: [
      {
        title: 'Ask Nexus a Question',
        steps: [
          'Type your question in the search bar at the top of Help Center, or in the ? Help panel on any screen.',
          'Matching guide pages, Knowledge Base pages and courses list as you type. Ask Nexus answers the question in a few lines and cites the sources it used - click one to read it.',
          'Was This Helpful? Click Yes or No so the team knows which answers work.',
          'Did not help? Click File a Ticket - the ticket form opens with your question already filled in.',
        ],
      },
      {
        title: 'Submit a Ticket',
        steps: [
          'Open Help Center and click Submit a Ticket.',
          'Give it a title. Requester is you - pick a colleague instead if you are raising it on their behalf.',
          'Describe the problem. Format it with the toolbar, and record your screen, upload a file or paste a screenshot with Ctrl+V right under it. Suggested Articles appear under the fields as you type - if one solves it, click This Solved My Problem and no ticket is filed.',
          'Pick the department - the team that needs to help you - then what you need help with. If it is not listed, pick Other and name it in a few words. If a Which One? list appears (for example Outlook or Teams), pick the one it is about - it is optional.',
          'The type starts as Incident, which fits most problems. Change it if this is a request, a bug or something else, answer its questions, and click Create Ticket.',
        ],
      },
      {
        title: 'Use a Shortcut From How Do I...',
        steps: [
          'Open Help Center and look at the How Do I... tile - a question per row.',
          'Click what you need - Request Time Off, a Reimbursement, a Purchase Request, a Time Sheet fix, Ask HR or Request Access.',
          'Nexus takes you straight to the screen that does it, so you do not need a ticket for it.',
        ],
      },
      {
        title: 'Batch Create Tickets',
        steps: [
          'Found several issues at once - walking a property, setting up a new office? Click Submit a Ticket, then the Batch Create tab at the top (the service desk, the Asset Management team and administrators see it; it was Property Walkthrough until 10/13/2026). From Asset Management, open the property and use Batch Create on its Maintenance tab instead - the property is then filled in and fixed.',
          'Pick the team. For a building or site team, a Property field appears - pick one to link every ticket to it, or leave it empty.',
          'Type the first issue and press Enter to start the next line. For each line pick what it is, the priority and a location, and take a photo or paste one with Ctrl+V.',
          'Click Create Tickets. Every line becomes its own ticket, all at once - if one line needs fixing, nothing is filed until it is. Each person involved gets one notification for the whole batch.',
          'No signal? Your lines are kept on this device. If the submit could not be confirmed, the lines lock and Try Again sends exactly the same lines - nothing is ever filed twice.',
        ],
      },
      {
        title: 'Report a Bug in Nexus',
        steps: [
          'Click Submit a Ticket and set the type to Bug Report.',
          'Describe what happened and what you expected, and paste a screenshot with Ctrl+V or record your screen.',
          'Click Create Ticket. It goes in as a bug, not a request.',
        ],
      },
      {
        title: 'Follow Up on Your Ticket',
        steps: [
          'Find it in Open Tickets (search by ticket number or title). A blue dot to the left of the row means something changed since you last opened it. Each row shows the date and time it was created and last updated, and Latest Comment shows who replied last (their picture) and what they said. While nobody has replied, the row says Expect a reply by - the date and time the team aims to answer by, from its business hours. Drag a column edge to resize it.',
          'Click the row to open the full thread and reply. While it is still Open, click the pencil to edit it.',
          'Sorted out already, maybe with a colleague\'s help? Click Mark Resolved, optionally say what fixed it, and the team is told.',
          'When it is resolved, click Confirm Resolution and then Done - a short survey asks how satisfied you are (1 to 5 stars, a comment is optional) and closes the ticket. Or click Reopen and say why.',
        ],
      },
    ],
    features: [
      { name: 'Search Bar', desc: 'At the top of Help Center: one search across this guide, the Knowledge Base and your courses, with Ask Nexus for a written answer.' },
      { name: 'Ask Nexus', desc: 'The Ask Nexus card (it takes you to the search bar), and the answers in the search bar and the ? Help panel. Nexus answers only from this guide and the Knowledge Base pages you can read, cites its sources, and offers File a Ticket with your question filled in when it cannot help. It never reads tickets or anyone\'s records.' },
      { name: 'Was This Helpful?', desc: 'Yes or No under every guide article and every Ask Nexus answer. The team sees what did not help and fixes the guide.' },
      { name: 'How Do I...', desc: 'Short answers to the common things, each with the button that does it: Request Time Off, Reimbursement, Purchase Request and a Time Sheet fix.' },
      { name: 'Known Issues', desc: 'When something in Nexus is broken or slow, administrators post a Known Issues banner. It shows at the top of What\'s New, in the ? Help panel and on the ticket form, so you know before you file a ticket about it.' },
      { name: 'Submit a Ticket', desc: 'The same form the Tickets module uses, with routing and due dates set automatically, and Suggested Articles that may answer it first.' },
      { name: 'Bug Report', desc: 'A ticket type in Submit a Ticket, for anything broken in Nexus itself.' },
      { name: 'On Behalf Of', desc: 'Raise a ticket for a colleague by picking them as the Requester. They get the updates; you can still see it under Tickets I\'m Following.' },
      { name: 'Collaborators', desc: 'Add anyone else who should follow your ticket. They can open it, reply and get its updates.' },
      { name: 'Batch Create', desc: 'The second tab of Submit a Ticket: many tickets at once, one per line, for any team - with a property when a building or site team takes them.' },
      { name: 'Open Tickets', desc: 'The tickets raised for you that are not closed yet, with when each was last updated, the latest comment and, until someone replies, Expect a reply by. Sort, search and page through it, or mark one Resolved yourself.' },
      { name: 'Tickets I\'m Following', desc: 'Tickets you raised for someone else, or were added to as a collaborator. Confirming, rating and reopening stay with the person the ticket is for.' },
      { name: 'Closed Tickets', desc: 'Your finished tickets, and the ones you follow, for reference. If the same problem comes back, submit a new ticket.' },
      { name: 'Documentation', desc: 'This guide, from the Documentation card. Administrators also get the Implementation Guide: how to set Nexus up for an organization, phase by phase, with the decisions to make, steps with an Open button to each screen, shared checks and pitfalls - the switch at the top of Documentation.' },
      { name: 'Knowledge Base & Training', desc: 'Opens the Knowledge Base: every SOP and guide, and your training courses. A number on the card means sign-offs or training are waiting on you.' },
      { name: 'Help Panel', desc: 'The ? at the top of every screen (or the ? key): Home (Search for Help, Ask a Question, What\'s New in Nexus, Help with This Page, Take the Tour), Messages (your tickets) and Help (search).' },
    ],
    manager: {
      title: 'Note',
      points: [
        'Ticket agents work the queue from the Tickets module. Help Center is the requester\'s side.',
        'Administrators post and clear the Known Issues banner from What\'s New.',
      ],
    },
    tips: [
      'Email and bell updates about your ticket open it right here.',
      'Questions for HR go to Workday > Ask HR: they are confidential, seen only by you, the people you add and HR.',
    ],
  },
  {
    id: 'knowledge-base', name: 'Knowledge Base', group: 'System', icon: 'BookOpen', view: 'sop',
    tagline: 'Every SOP, policy and guide, plus your training courses.',
    where: 'Help Center > Knowledge Base & Training',
    access: 'Everyone reads and takes training. Managers and above, and anyone with the Knowledge Base grant at Editor, also write pages and build courses (the Manage tab).',
    purpose: 'The Knowledge Base is how the company does things, written down. Library holds every published page - SOPs, policies, guides - in collections, each with an owner who keeps it current. Training holds your assigned courses with quizzes and certificates, and the policies you must read and sign. Ask Nexus answers a question from the published pages and shows which ones it used.',
    gains: [
      'Find the right procedure in seconds, or ask a question in plain words and get an answer with its sources.',
      'Know a page is current: each one has an owner and a review date.',
      'Turn an SOP into a task checklist so no step is skipped.',
      'Complete required training and get a certificate.',
    ],
    shot: 'kb',
    walkthroughs: [
      {
        title: 'Find an Answer',
        steps: [
          'Open Help Center and click Knowledge Base & Training. You land on the Library.',
          'Type in "What do you need to know?" and press Enter to search the pages.',
          'Click Ask (or press Shift+Enter) to ask Nexus instead. Nexus reads the pages that match and answers with its Sources; Not what you needed? lets you Request a Page.',
        ],
      },
      {
        title: 'Read and Sign a Policy',
        steps: [
          'Open the page from Needs your signature on the Library, from My Training, or from the bell.',
          'Read it to the end.',
          'Under Read, Then Sign Below, type your full name and sign. Some pages are signed in Nexus Sign instead.',
        ],
      },
      {
        title: 'Take a Course',
        steps: [
          'Click the Training tab. My Training lists what is assigned to you, with due dates.',
          'Open the course and work through each lesson, clicking Mark Lesson Complete. Checkpoints along the way check you understood.',
          'Click Start the Quiz, answer every question and click Submit Answers. Pass to get your certificate (Download Certificate); otherwise Reread these shows what to go over before you Try Again.',
        ],
      },
      {
        title: 'Write a New Page',
        steps: [
          'Click New Page on the Library (writers only), or Import to bring in a Word file, a PDF, pasted text or screenshots.',
          'Give it a title, pick What kind of page and the collection, and write with Add Block (steps, checklists, callouts, tables, images, videos). Edit with Nexus suggests changes one at a time.',
          'Click Send for Review. The collection owner or the named reviewer publishes it or asks for changes. A published page edits as a revision: readers keep the live version until the revision is approved.',
        ],
      },
      {
        title: 'Run an SOP as a Task',
        steps: [
          'Open the page and click Start as Task.',
          'Pick who it is assigned to, the due date, the priority and the project, and whether it repeats (Once, Every Day, Every Week or Every Month).',
          'Click Create Task. The page\'s steps become the task\'s checklist.',
        ],
      },
    ],
    features: [
      { name: 'Library', desc: 'Search first, then what waits on you (Needs your signature, You are the named reviewer, Continue), then the collections. Pin a page to keep it at the top.' },
      { name: 'Ask Nexus', desc: 'Answers only from published pages you can read, and lists its Sources. When nothing fits, Request a Page tells the collection owner.' },
      { name: 'Page', desc: 'A clean column with On This Page, the owner, the version and its review date. Share (Copy Link, Copy as Text), Print, Version History, Start as Task, Report a Problem (goes to the owner), and Was this page helpful? Yes or No.' },
      { name: 'Translations', desc: 'Switch a page to Español or हिन्दी where it has been translated. A translation is machine-made and the English page is the one that counts; an out-of-date translation says so.' },
      { name: 'Training', desc: 'My Training: assigned courses, training plans, policies to sign and completed courses with their certificates. Certificate Check confirms whether a certificate is valid.' },
      { name: 'Manage', desc: 'For writers. Health: reviews waiting on you, pages past their review date (Still Accurate keeps one current), reader flags, page requests, searches with no good answer, drafts and activity. Compliance: who is behind on required training and signatures, by direct reports, whole team, company or department. Collections: the shelves, their owners and review cycles. Plans and Rules: training plans for a role and the rules that assign courses automatically.' },
      { name: 'Course Builder', desc: 'New Course: lessons from Library pages or written here, checkpoints, the question pool (Generate with Nexus drafts questions), quiz settings, Who Takes It, versions and a Report of the hardest questions. Publish the course before assigning it.' },
    ],
    manager: {
      title: 'Writers and Owners',
      points: [
        'Writers are managers and above, and anyone with the Knowledge Base grant at Editor. Full grant holders also manage collections.',
        'Every page has an owner and a review cycle (from its collection unless it sets its own). Pages past review show in Manage > Health until the owner clicks Still Accurate or revises them.',
        'A Small fix (typos, clearer wording, a photo) keeps signatures valid; a Real change asks people to sign again.',
        'Who signed a page, and who has not: Who Has Signed on the page, with Nudge and Nudge Everyone Unsigned.',
      ],
    },
    tips: [
      'Cannot find a page? Request a Page sends the ask to the collection owner.',
      'The ? Help panel searches Knowledge Base pages and courses together with this guide.',
    ],
  },
  {
    id: 'whats-new', name: 'What\'s New', group: 'System', icon: 'Sparkles', view: 'whats-new',
    tagline: 'Every change to Nexus, and where to ask for the next one.',
    where: 'Profile menu (top right) > What\'s New, or the Help panel > What\'s New in Nexus',
    access: 'Everyone',
    purpose: 'What\'s New lists every update to Nexus: new features, improvements, fixes, known issues and features going away. Follow the modules you use to be told about changes there, and send a Feature Request when something would make your work easier.',
    gains: [
      'Know what changed before it surprises you.',
      'See known issues and their workarounds in one place.',
      'Ask for a change and follow it from New to Shipped.',
    ],
    walkthroughs: [
      {
        title: 'Follow the Modules You Use',
        steps: [
          'Open What\'s New and click For You to see only updates about the modules you use.',
          'Click Follow, pick modules and categories, and tick the Monday digest if you want an email. Matching updates land in your bell.',
        ],
      },
      {
        title: 'Ask for a Feature',
        steps: [
          'Click Feature Request and describe what you would like.',
          'Click Send Request. It becomes a Feature Request ticket and is posted to the Nexus team on Teams.',
          'Its status (New, Under Review, Planned, In Progress, Shipped or Declined) and the replies on its ticket show on its card, and your bell rings when it changes.',
        ],
      },
    ],
    features: [
      { name: 'Latest', desc: 'The newest updates, with Pinned, For You and Needs Your Attention (known issues and features going away).' },
      { name: 'Timeline', desc: 'Every update by day, with filters.' },
      { name: 'Feature Requests', desc: 'Your requests and their status. The comments on a request are its ticket thread.' },
      { name: 'New on This Screen', desc: 'A small card on a screen that changed, with See What\'s Changed (and Take the Tour when the update has one).' },
    ],
    manager: {
      title: 'Writers',
      points: [
        'People with Tasks or Tickets access can add an update (Add New Update) and comment - it waits as Pending Review until a manager publishes it. Only managers and above publish, edit, delete, pin or change the status of an update, and run Manage.',
        'Work merged into Nexus is published there on its own.',
      ],
    },
    tips: ['A green New in Nexus bar at the top means a new feature came out this week - See What\'s New opens it.'],
  },
  {
    id: 'legal', name: 'Legal', group: 'System', icon: 'Scale', view: 'legal',
    tagline: 'The Privacy Policy and the Terms & Conditions.',
    where: 'Profile menu (your photo, top right) > Legal - on a computer and on a phone',
    access: 'Everyone',
    purpose: 'Legal holds the Privacy Policy and the Terms & Conditions for Nexus, one page with a tab each.',
    gains: ['The policies you accepted, always one click away.'],
    walkthroughs: [
      {
        title: 'Read the Policies',
        steps: [
          'Click your photo (top right), then Legal.',
          'Click Privacy Policy or Terms & Conditions.',
        ],
      },
    ],
    features: [
      { name: 'Privacy Policy', desc: 'What Nexus records and why, including the monitoring disclosure.' },
      { name: 'Terms & Conditions', desc: 'The terms for using Nexus.' },
    ],
    manager: { title: 'Note', points: ['The sign-in policy everyone accepts is published in Settings > Security > Sign-In Policy.'] },
    tips: [],
  },
  {
    id: 'settings', name: 'Settings', group: 'System', icon: 'Settings', view: 'admin-console',
    tagline: 'Every setting for the organization or for one company, by subject, who can access what, and the audit trail.',
    where: 'Left menu > Settings',
    access: 'Administrator and Super Administrator, or anyone given the Settings grant. Each person sees only the subjects and groups they may change: a manager the ticket desk, task emails, item types, app ratings and unit rules; someone whose People access covers some companies, those companies with one picked in the Applies To box.',
    purpose: 'Settings is where admins shape Nexus. One Settings tab, a list of subjects on the left in four sections - Organization, Communication, Workforce and Operations (each subject is under Subjects below) and an Applies To box at the top: Every Company shows what applies to all, picking a company shows that company\'s own profile, departments, holiday calendar, locations, job roles, checklists and workforce analytics policy. Every setting is on the page, open - nothing to expand. Tools holds actions rather than settings, such as the Microsoft 365 sync, and Logs record every change. Act As lives in your profile menu (top right), under Tools.',
    gains: [
      'Change a setting once for the whole organization, or for just one company.',
      'Give someone exactly the access they need, in one place.',
      'A full record of who changed what.',
    ],
    shot: 'access',
    walkthroughs: [
      {
        title: 'Find and Change a Setting',
        steps: [
          'Open Settings. It opens on Companies, with Applies To on Every Company.',
          'Pick a subject on the left (on a phone, from the Subject list), or type in Filter Settings to search every subject.',
          'Every setting is already open: make your change and click Save, or flip the switch.',
        ],
      },
      {
        title: 'Set Up a Company',
        steps: [
          'Open Settings > Companies and click Edit on the company (or Add Company), or pick it in the Applies To box at the top.',
          'Companies now shows its profile, departments (with each one\'s Weather Calls switch) and holiday calendar; Locations its sites; People & Access its roles; Hiring & Onboarding its checklists; Workforce Analytics its policy.',
          'Holidays: build the shared sets once under Holiday Policies with Applies To on Every Company, and apply each to its companies. A company\'s Holiday Calendar can Skip For This Company, Change Date or Change Type on any policy holiday, and add its own.',
          'Switch the Applies To box back to Every company for the settings shared by all.',
        ],
      },
      {
        title: 'Give Someone Access to a Module',
        steps: [
          'Open Settings and click People & Access in the subject list.',
          'Pick a person.',
          'Add them to an Access Group that grants the module, or click Change Role to give them a new job role (only their company\'s roles and shared roles are offered). Write the reason - it is kept in their Role History - and the change takes effect right away.',
          'Pick the access level (Viewer, Editor or Full). Access Group and level changes save right away.',
        ],
      },
      {
        title: 'See What Someone Else Sees',
        steps: [
          'Open your profile menu (top right) and click Act As under Tools, or press A with the menu open.',
          'Type part of a name, title, company or site and pick the person (Up / Down, then Enter). A manager is offered only the people in their own reporting line; an administrator, everyone in their companies. Nexus shows their view, with a banner saying who you are acting as.',
          'Stop acting as them from the banner when you are done.',
        ],
      },
    ],
    features: [
      { name: 'Subjects', desc: 'Companies: the list of companies, and each company\'s profile, departments and holiday calendar. Locations (the Location Library, and each company\'s sites). People & Access: people, Access Groups, each company\'s Roles and the More Details Fields. Security: Sign-In & Sessions and the Sign-In Policy. Branding & Email: Brand Color, Email Appearance, Letterheads and the Email Signature templates. Emails & Reminders: Task Notifications, the Daily Briefing, the Weekly Briefing, the Workforce Scorecard, HR & Compliance Reminders and Equipment Reminders. Tickets: the Ticket Manager (routing, escalation and default assignees, ticket email and alerts, SLA & Ticket Types, Help Topics, Desk Access, Saved Replies and AI Features) and the Property Rules. Time & Pay: Pay Rules (punch rounding, auto-lunch and California paid rest breaks - a default, and each company\'s own), Payroll Export Codes, Shift Differentials & Call-Back Pay, the India Contractor Policy, Payroll Readiness, the California Minimum Wage and the Intacct Nightly Sync. Time Off & Leave: Leave Policies, Time Off Reasons, Time Off Approval (Second Approval By HR), Leave Year-End and Holiday Policies. Workforce Analytics: the App & Website Ratings, the Location Trail, and each company\'s policy. Shifts & Scheduling: Schedule Basics, Requests & Visibility, Attendance, Overtime Alerts, Rules and Sharing (each one a company can override), Shift Types, Groups and Weather Alerts. Hiring & Onboarding: Hiring Documents, Interview Questionnaires, the Checklist Library, Probation, each company\'s Checklists and HR Letters. Items & Equipment: Item Types & Custom Fields. Operations: Push to Cubby and the Unit Rules. Performance: Performance Reminders (the goal update reminder and the 1:1 agenda reminder). Workflows: Workflow Settings. The rail lists the groups of the subject on screen, a per-company setting at Every company lists the companies and where each stands, and with a company picked each subject says what is different for it.' },
      { name: 'Holiday Policies', desc: 'Settings > Time Off & Leave with Applies To on Every Company: named sets of holidays, each applied to one or more companies (Applies To). New Holiday Policy: a name, who it is for, the country, then Add Holidays From - for the US, Federal Holidays (Presidents\' Day included), Common Company Holidays and Some States Only; for India, National Holidays, Gazetted Holidays and Restricted Holidays (Optional) - plus any day added by hand, each Mandatory, Optional or Half Day. When A Holiday Falls On A Weekend: Keep The Date (the default - nothing moves unless you choose), Friday Before Or Monday After (Federal Rule), Always The Friday Before, Always The Monday After, or No Day Off. Editing a policy updates every company it applies to. A company\'s own Holiday Calendar (pick it in the Applies To box) can Skip For This Company, Change Date or Change Type on any policy holiday, Reset To Policy, or add its own days - its own change always wins.' },
      { name: 'Companies', desc: 'Every legal entity and the group manager above them all. Pick a company in the Applies To box for its profile and logo, managers (Nexus People or external users) and HR contact, contractor invoice recipients, email domains, departments and holiday calendar.' },
      { name: 'Scope', desc: 'The box at the top of Settings. Every company shows what applies to all of Nexus; a company shows what is set for it alone - its profile, locations, roles, checklists and workforce analytics policy. Subjects with nothing to set for one company sit under For Every Company in the list and switch the scope back.' },
      { name: 'Company Roles', desc: 'Each company\'s job roles, grouped by its departments: the baseline set of modules, seniority tier and default approver. Roles shared across companies are listed there too, and can be moved into a company when everyone holding them works there. A role\'s Checklists tab holds the extra onboarding, promotion, offboarding and leave steps for people in that role (a shared role has a Checklists button).' },
      { name: 'People & Access', desc: 'Each person\'s effective access, Access Groups (extras on top of a job role), the roles shared by every company and the Matrix (everyone\'s access at once, with the Level Guide above it: pick a module to read what Viewer, Editor and Full unlock and what still needs a tier). With a company picked: that company\'s job roles.' },
      { name: 'Tools', desc: 'Actions rather than settings: the Microsoft 365 directory sync. Act As is in the profile menu.' },
      { name: 'Logs', desc: 'Every access and settings change, with who and when.' },
    ],
    manager: {
      title: 'Who Can Do What',
      points: [
        'Administrators can grant access up to Manager. Only Super Administrators can manage other admins.',
        'Same job in another company? Duplicate the role for that company rather than sharing one role across companies.',
        'Set an approver for a whole role once, instead of for each person.',
      ],
    },
    tips: [
      'Changes to a job role apply to everyone with that role right away.',
      'Where BOD, EOD and break messages post in Microsoft Teams is set on the job role: open the role, then under Teams Messages pick Group Chat or Channel and bind it. Everyone given the role posts there. A shift group chat is only used for people whose role sets none.',
      'Who is off today: the first BOD posted to a chat or channel each day is followed by one "Out today" post listing everyone who posts there and is on approved time off that day - the type of leave (or just "Time off" when the request is confidential), the hours of a partial day, or the date it runs through. Nothing posts on a day nobody is off.',
      'Every BOD and EOD shows where it was sent from in brackets beside the time: (Remote) for anyone set to Remote under People > Work Mode, the site name when they are at one of their allowed sites, or (Off-Site Punch) anywhere else. Someone set to Hybrid shows the site name when they are at a company location and (Remote) anywhere else. When the browser shares no location, or only a rough one, nothing is shown.',
      'Not sure which category a setting is in? Type a word like "email" or "SLA" in Filter Settings.',
      'Shift Differentials and Call-Back Pay (Settings > Time & Pay > Shift Differentials & Call-Back Pay) is off for every company until turned on. It adds extra pay per hour at night, on weekends or at certain sites, and a minimum paid time for a call-back. Hourly staff only; a finalized time sheet keeps the rules it was finalized with.',
      'Payroll Export Codes (Settings > Time & Pay > Payroll Export Codes): the payroll item name each pay class carries in the QuickBooks IIF and the Intacct memo, per company. Leave a box blank for the default; names must match the QuickBooks payroll items, and two classes cannot share one name.',
    ],
  },
];
