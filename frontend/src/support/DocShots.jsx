// type-ok-file: drawn pictures of screens at their own small scale, not screen type.
// Illustrated "screenshots" for Support -> Documentation.
//
// Deliberately drawn, not captured: a real screenshot is a few hundred KB,
// shows whatever real names/salaries/investors were on screen when it was
// taken, and goes stale the day a button moves. These are drawn with the kit in
// docShotKit.jsx - the part of the screen that matters, at the app's own type
// sizes, from the same CSS tokens as the app (so they follow light/dark mode).
// Neil, 12/22/2026: every article has a picture, How-Tos get one where it
// matters, every picture annotated and simple to understand. An article's
// picture has a `legend` (one line per numbered mark, at most five) printed
// under it; a How-To's picture (walkthrough `shot`) has no legend - its marks
// are the step numbers. Real words, made-up people, the 11/17 look (no pills,
// tiles, colored bars or capitals). Update the picture when the screen changes.
import {
  Bell, Search, LayoutDashboard, Contact, CheckSquare, BookOpen, Package, HelpCircle, Coffee,
  ShoppingCart, PenTool, Ticket, Plus, Sparkles, CircleHelp, GraduationCap, Zap, SlidersHorizontal,
  UnfoldHorizontal, Maximize2, MoreHorizontal, List as ListIcon, Type, CalendarDays, ChevronDown,
  ChevronRight, Play, MapPin, LogOut, ArrowRight, AlertTriangle, ChevronLeft, FileText, Lock,
  Printer, Receipt, RefreshCw, RotateCcw, Send, Settings2, Upload, Users, Video, Wand2, AppWindow,
  Laptop, Plane, Tag, Utensils, Building2, Calculator, Headset, Mail, MapPinned, Monitor, Shield,
  ShieldCheck, Wrench, Download, Star, Warehouse, Camera, Check, Copy, ExternalLink, Folder,
  FolderPlus, MessageSquareText, Mic, MoreVertical, MousePointerClick, Paperclip, Shuffle, X,
  Archive, CheckCircle, Hourglass, Pause, QrCode, AudioLines, Bug, Clapperboard, Hand, ImagePlus,
  Lightbulb, ListChecks, ListPlus, NotebookPen, Pin,
} from 'lucide-react';
import * as K from './docShotKit';

// ─── The shots ────────────────────────────────────────────────────────────
// Each shot: `render` draws it, `legend` says what each numbered marker is
// (index 0 = marker 1).
const SHOTS = {
  layout: {
    legend: [
      'Left menu - every module you can open, in groups; your time clock sits at its foot',
      'Module tabs - the parts of the module you are in',
      'Search Nexus - find anything you can open (Ctrl+F, Ctrl+K or /)',
      'Quick Actions, the green bolt - start a task, ticket, note and more',
      'Bell - every alert meant for you',
    ],
    render: () => {
      const nav = (label, Icon, on) => (
        <K.Row key={label} gap={9} style={{ padding: '5px 8px', borderRadius: 7, background: on ? 'var(--mist)' : 'transparent' }}>
          <Icon size={15} style={{ color: on ? K.BRAND_INK : 'var(--muted)', flexShrink: 0 }} />
          <K.Words tone={on ? 'ink' : 'muted'} size={13} strong={on}>{label}</K.Words>
        </K.Row>
      );
      const kicker = (t) => <K.Words size={11} style={{ padding: '8px 8px 2px' }}>{t}</K.Words>;
      return (
        <K.Screen module="Dashboard" tabs={[<K.Mark key="t" n={2}><K.Tab active>Home</K.Tab></K.Mark>, 'Approvals', 'Notes', 'Links']}
          actions={<>
            <K.Mark n={3} style={{ marginRight: 6 }}><K.SearchBox style={{ width: 160, flex: 'none' }}>Search Nexus</K.SearchBox></K.Mark>
            <K.Mark n={4} style={{ marginRight: 10 }}><span style={{ padding: '12px 10px 6px 6px', display: 'inline-flex' }}><Zap size={20} fill={K.solid('green')} style={{ color: K.solid('green') }} /></span></K.Mark>
            <K.Mark n={5} style={{ marginRight: 10 }}><span style={{ padding: '12px 10px 6px 6px', display: 'inline-flex' }}><Bell size={18} style={{ color: 'var(--ink)' }} /></span></K.Mark>
            <CircleHelp size={18} style={{ color: 'var(--ink)' }} />
            <K.Avatar initials="AR" />
          </>}>
          <K.Row gap={20} style={{ alignItems: 'flex-start' }}>
            <K.Mark n={1} style={{ flexShrink: 0 }}>
              <K.Col gap={1} style={{ width: 150, paddingRight: 12, borderRight: '1px solid var(--line)' }}>
                {kicker('My Desk')}
                {nav('Dashboard', LayoutDashboard, true)}
                {nav('Workday', Contact)}
                {nav('Team', Users)}
                {kicker('Work')}
                {nav('Tasks', CheckSquare)}
                {nav('Tickets', Ticket)}
                {nav('Files', FileText)}
                <K.Row gap={8} style={{ marginTop: 10, padding: '9px 8px 2px', borderTop: '1px solid var(--line)' }}>
                  <Play size={14} style={{ color: K.solid('green') }} />
                  <K.Words tone="ink" size={12} strong>Clocked Out</K.Words>
                </K.Row>
              </K.Col>
            </K.Mark>
            <K.Col gap={5} style={{ flex: 1, paddingTop: 6 }}>
              <K.Words>Tuesday, December 22nd</K.Words>
              <K.Title size={18}>Good Morning, Ana!</K.Title>
              <div style={{ fontSize: 13, color: 'var(--muted)', lineHeight: 1.5 }}>You have <b style={{ color: 'var(--ink)' }}>3 items</b> that need your attention today: 2 approvals and 1 to sign.</div>
            </K.Col>
          </K.Row>
        </K.Screen>
      );
    },
  },
  dashboard: {
    legend: [
      'Greeting - the line under it counts what needs you; click a part to open it',
      'Open Tasks, then Checked Out, Equipment and To Sign - click one to open that list',
      'Needs Your Attention - what is waiting on you; click a row to act on it',
      'Time Clock - Punch In, Start Break and Punch Out right here',
      'Customize - edit the layout or switch to another view',
    ],
    render: () => (
      <K.Screen module="Dashboard" tabs={['Home', 'Approvals', 'Notes', 'Links']} active="Home">
        <K.Col gap={14}>
          <K.Row style={{ alignItems: 'flex-start' }}>
            <K.Col gap={4} style={{ flex: 1, alignItems: 'flex-start' }}>
              <K.Words>Tuesday, December 22nd</K.Words>
              <K.Mark n={1} at="r" style={{ marginRight: 34 }}><K.Title size={18}>Good Morning, Ana!</K.Title></K.Mark>
              <div style={{ fontSize: 13, color: 'var(--muted)', lineHeight: 1.5 }}>You have <b style={{ color: 'var(--ink)' }}>3 items</b> that need your attention today: <span style={{ color: K.BRAND_INK, fontWeight: 600 }}>2 approvals</span> and <span style={{ color: K.BRAND_INK, fontWeight: 600 }}>1 to sign</span>.</div>
            </K.Col>
            <K.Col gap={8} style={{ alignItems: 'flex-end', flexShrink: 0 }}>
              <K.Title size={18}>9:41 AM</K.Title>
              <K.Mark n={5}><K.Btn icon={SlidersHorizontal}>Customize</K.Btn></K.Mark>
            </K.Col>
          </K.Row>
          <K.Row gap={14} style={{ alignItems: 'flex-start' }}>
            <K.Col gap={12} style={{ flex: 1 }}>
              <K.Mark n={2} block>
                <K.Card style={{ padding: '10px 14px' }}>
                  <K.Row gap={10} style={{ alignItems: 'baseline' }}>
                    <span style={{ fontSize: 24, fontWeight: 700, color: 'var(--ink)' }}>6</span>
                    <K.Col gap={0}><K.Words tone="ink" size={13} strong>Open Tasks</K.Words><K.Words>Due soon or in progress</K.Words></K.Col>
                  </K.Row>
                  <K.Row gap={16} style={{ marginTop: 8, paddingTop: 8, borderTop: '1px solid var(--line)' }}>
                    <K.Words>Checked Out <b style={{ color: 'var(--ink)' }}>2</b></K.Words>
                    <K.Words>Equipment <b style={{ color: 'var(--ink)' }}>3</b></K.Words>
                    <K.Words>To Sign <b style={{ color: 'var(--ink)' }}>1</b></K.Words>
                  </K.Row>
                </K.Card>
              </K.Mark>
              <K.Card style={{ padding: '10px 14px' }}>
                <K.Title size={13}>Needs Your Attention</K.Title>
                <K.Mark n={3} block>
                  <K.Item lead={<K.Words tone="orange" strong style={{ width: 52 }}>Approve</K.Words>} title="Jordan Lee's Time Off (Vacation)" meta="12/28/2026 - 12/30/2026" end={<ChevronRight size={15} style={{ color: 'var(--muted)' }} />} />
                </K.Mark>
                <K.Item lead={<K.Words tone="green" strong style={{ width: 52 }}>Sign</K.Words>} title="Safety Policy Acknowledgment" meta="Nexus Sign - waiting on you" end={<ChevronRight size={15} style={{ color: 'var(--muted)' }} />} last />
              </K.Card>
            </K.Col>
            <K.Mark n={4} style={{ width: 190, flexShrink: 0 }}>
              <K.Card style={{ width: '100%', padding: '10px 12px' }}>
                <K.Col gap={10}>
                  <K.Row style={{ justifyContent: 'space-between' }}>
                    <K.Title size={13}>Time Clock</K.Title>
                    <K.Words size={11}>Open Time Clock &rsaquo;</K.Words>
                  </K.Row>
                  <K.Row gap={7}><span style={{ width: 8, height: 8, borderRadius: '50%', background: 'var(--muted)' }} /><K.Words tone="ink" size={15} strong>Clocked Out</K.Words></K.Row>
                  <K.Btn primary icon={Play}>Punch In</K.Btn>
                </K.Col>
              </K.Card>
            </K.Mark>
          </K.Row>
        </K.Col>
      </K.Screen>
    ),
  },
  clock: {
    legend: [
      'Actions - Ask HR, Reimbursements and Purchase Request open from this row',
      'Punch Out - ends your day; it reads Punch In while you are out',
      'Start Break - becomes End Break while you are on one',
      'Where the punch was recorded - a site, Out of Location or Remote',
      'Today, This Week or Pay Period - your hours; Time Sheet opens every punch',
    ],
    render: () => {
      const Tile = ({ icon: Icon, title, sub }) => (
        <K.Row gap={8} style={{ flex: 1, padding: '8px 10px', border: '1px solid var(--line)', borderRadius: 999, background: 'var(--card)' }}>
          <span style={{ width: 26, height: 26, borderRadius: '50%', background: 'var(--mist)', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', color: K.BRAND_INK, flexShrink: 0 }}><Icon size={16} /></span>
          <K.Col gap={1}><K.Words tone="ink" size={13} strong>{title}</K.Words><K.Words>{sub}</K.Words></K.Col>
        </K.Row>
      );
      const Switch = ({ items, active }) => (
        <span style={{ display: 'inline-flex', background: 'var(--mist)', borderRadius: 8, padding: 2 }}>
          {items.map((t) => <span key={t} style={{ fontSize: 12, fontWeight: t === active ? 700 : 500, padding: '3px 9px', borderRadius: 6, whiteSpace: 'nowrap', background: t === active ? 'var(--card)' : 'transparent', color: t === active ? 'var(--ink)' : 'var(--muted)' }}>{t}</span>)}
        </span>
      );
      return (
        <K.Screen module="Workday" tabs={['Overview', 'Time Sheet', 'Time Off', 'Performance']} active="Overview">
          <K.Col gap={14}>
            <K.Row gap={8}>
              <K.Mark n={1} block style={{ flex: 1 }}><Tile icon={HelpCircle} title="Ask HR" sub="Letters and questions" /></K.Mark>
              <Tile icon={Receipt} title="Reimbursements" sub="Expenses you paid" />
              <Tile icon={ShoppingCart} title="Purchase Request" sub="Things to buy" />
            </K.Row>
            <K.Card style={{ padding: 16 }}>
              <K.Row gap={24} style={{ alignItems: 'flex-start' }}>
                <K.Col gap={14} style={{ flex: 1 }}>
                  <K.Col gap={4}>
                    <K.Words tone="brand" size={13} strong>Clocked In</K.Words>
                    <K.Words size={13}>Punched in at <b style={{ color: 'var(--ink)' }}>8:02 AM</b></K.Words>
                    <K.Mark n={4} at="r" style={{ alignSelf: 'flex-start', marginTop: 4 }}>
                      <K.Row gap={4}><MapPin size={14} style={{ color: K.solid('green') }} /><K.Words tone="green" strong>at Escondido</K.Words></K.Row>
                    </K.Mark>
                  </K.Col>
                  <K.Row gap={20}>
                    <K.Mark n={2}><K.Btn danger icon={LogOut}>Punch Out</K.Btn></K.Mark>
                    <K.Mark n={3}><K.Btn icon={Coffee}>Start Break</K.Btn></K.Mark>
                  </K.Row>
                </K.Col>
                <K.Col gap={12} style={{ flex: 1 }}>
                  <K.Mark n={5} style={{ alignSelf: 'flex-start' }}><Switch items={['Today', 'This Week', 'Pay Period']} active="Today" /></K.Mark>
                  <K.Row gap={10} style={{ alignItems: 'flex-end', justifyContent: 'space-between' }}>
                    <K.Col gap={2}><K.Title size={24}>1h 39m</K.Title><K.Words>Worked today</K.Words></K.Col>
                    <K.Col gap={3} style={{ alignItems: 'flex-end' }}><K.Words>Breaks 0m</K.Words><K.Words>First In 8:02 AM</K.Words></K.Col>
                  </K.Row>
                  <K.Row gap={3}><K.Words tone="brand" strong>Time Sheet</K.Words><ArrowRight size={13} style={{ color: K.BRAND_INK }} /></K.Row>
                </K.Col>
              </K.Row>
            </K.Card>
          </K.Col>
        </K.Screen>
      );
    },
  },
  tasks: {
    legend: ['Home - Tasks opens here', 'Click + Create Task under the tabs, then type the task the way you would say it', 'What Nexus understood - drop a chip with its x, then press Enter', '+ New - the full task form'],
    render: () => (
      <K.Screen module="Tasks" tabs={[<K.Mark key="h" n={1}><K.Tab active>Home</K.Tab></K.Mark>, 'Tasks', 'Projects', 'Portfolios', 'Teams']}
        actions={<K.Mark n={4}><K.Btn primary icon={Plus}>New</K.Btn></K.Mark>}>
        <K.Card>
          <K.Title style={{ marginBottom: 10 }}>Tasks</K.Title>
          <K.Seg items={['Upcoming', 'Overdue (1)', 'In Progress', 'Completed']} active="Upcoming" />
          <K.Mark n={2} block style={{ marginTop: 12 }}>
            <K.Row gap={10} style={{ padding: '8px 0', borderBottom: `2px solid ${K.BRAND}` }}>
              <K.Circle />
              <K.Words tone="ink" size={13} style={{ flex: 1 }}>Send the lease to Ana Friday high</K.Words>
              <CalendarDays size={15} style={{ color: 'var(--muted)' }} />
            </K.Row>
          </K.Mark>
          <K.Mark n={3} style={{ marginTop: 10, marginLeft: 26 }}>
            <K.Row gap={6}>{['Fri 12/25/2026', 'High', 'Ana Ruiz'].map((c) => <span key={c} style={{ fontSize: 12, color: 'var(--ink)', border: '1px solid var(--line)', borderRadius: 6, padding: '2px 8px', whiteSpace: 'nowrap' }}>{c} &times;</span>)}</K.Row>
          </K.Mark>
          <K.Group>Today</K.Group>
          <K.Item lead={<K.Circle />} title="Replace the pump seal" end={<K.Words>Operations</K.Words>} />
          <K.Group>Tomorrow</K.Group>
          <K.Item lead={<K.Circle />} title="Submit Q3 vendor list" end={<K.Words>Accounting</K.Words>} last />
        </K.Card>
      </K.Screen>
    ),
  },
  tickets: {
    legend: [
      'Mine - your tickets; the other queues and Reports sit beside it',
      'The sentence - click a phrase to show only those tickets',
      'Why it is your move, and the next deadline on the right',
      '+ New - raise a ticket',
    ],
    render: () => {
      const row = (initials, title, who, why, clock, tone, no, last) => (
        <K.Item lead={<K.Avatar initials={initials} />} title={title} last={last}
          meta={<>{who && <b style={{ color: 'var(--ink)', fontWeight: 600 }}>{who} </b>}{why}</>}
          end={<K.Col gap={2} style={{ alignItems: 'flex-end' }}><K.Words tone={tone || 'muted'} strong={!!tone}>{clock}</K.Words><K.Words size={11}>{no}</K.Words></K.Col>} />
      );
      const group = (name, n, hint) => <K.Group><span style={{ color: 'var(--ink)' }}>{name}</span> {n} <span style={{ fontWeight: 500 }}>&nbsp;{hint}</span></K.Group>;
      return (
        <K.Screen module="Tickets" tabs={[<K.Mark key="m" n={1}><K.Tab active>Mine 3</K.Tab></K.Mark>, 'Unassigned 2', 'Needs Reply 1', 'All Open',
          <K.Tab key="o">Other Queues <ChevronDown size={13} style={{ verticalAlign: -2 }} /></K.Tab>, 'Reports']}>
          <K.Row gap={8} style={{ paddingBottom: 12, borderBottom: '1px solid var(--line)' }}>
            <K.SearchBox>Search tickets...</K.SearchBox>
            <K.Btn icon={SlidersHorizontal}>Filters</K.Btn>
            <K.Btn icon={UnfoldHorizontal} />
            <K.Btn icon={Maximize2} />
            <K.Btn icon={ListIcon}>List</K.Btn>
            <K.Btn icon={MoreHorizontal} />
            <K.Mark n={4}><K.Btn primary icon={Plus}>New</K.Btn></K.Mark>
          </K.Row>
          <div style={{ marginTop: 16 }}>
            <div>
              <K.Col gap={4}>
                <K.Title size={18}>2 tickets need you now.</K.Title>
                <span style={{ fontSize: 13, color: 'var(--muted)', whiteSpace: 'nowrap' }}>
                  <span style={{ color: K.solid('red'), fontWeight: 600 }}>1 is overdue.</span> <u>1 more is in progress</u> and <u>1 is waiting on someone else</u>. <K.Num n={2} />
                </span>
              </K.Col>
            </div>
          </div>
          {group('Your Move', 2, 'most urgent first')}
          <K.Mark n={3} block>
            {row('AR', 'Laptop will not charge', 'Ana Ruiz', 'replied 2 hours ago', 'Reply overdue 2h', 'red', '#1042 · Incident · High')}
          </K.Mark>
          {row('BC', 'Access to Sage Intacct', 'Bo Chen', 'reopened this 3 hours ago', 'Due in 3d', null, '#1038 · Access Request · Medium', true)}
          {group('Waiting', 1, 'each comes back on its day')}
          {row('JL', 'Gate code not working at Vista', '', 'Waiting for Jordan, 1 day', 'Back 12/29/2026', null, '#1031 · Incident · Medium', true)}
        </K.Screen>
      );
    },
  },
  kb: {
    legend: ['Library - every published page, shelved by department', 'Search - press Enter to search the pages', 'Ask - Nexus lists the pages that answer your question', 'Waiting on You - policies to Read and Sign, courses to finish', '+ New - write a page (writers only); Import brings in a file'],
    render: () => {
      return (
        <K.Screen module="Knowledge Base" tabs={[<K.Mark key="l" n={1}><K.Tab active>Library</K.Tab></K.Mark>, 'Training', 'Manage']}>
          <K.Card>
            <K.Row gap={14}>
              <K.Mark n={2} style={{ flex: 1, minWidth: 0 }}><K.SearchBox>Search how-tos, SOPs and policies</K.SearchBox></K.Mark>
              <K.Mark n={3}><K.Btn icon={Sparkles}>Ask</K.Btn></K.Mark>
              <K.Mark n={5}><K.Btn primary icon={Plus}>New</K.Btn></K.Mark>
              <K.Btn icon={Upload}>Import</K.Btn>
            </K.Row>
            <K.Title style={{ marginTop: 16 }}>Departments</K.Title>
            <K.Words>2 collections - 23 published pages</K.Words>
            <K.Item lead={<K.Avatar initials="O" />} title="Operations" meta="14 pages - Ana Ruiz" end={<K.Words tone="red" strong>2 need review</K.Words>} />
            <K.Item lead={<K.Avatar initials="A" />} title="Accounting" meta="9 pages - Jordan Lee" end={<K.Words tone="green" strong>Up to date</K.Words>} last />
            <K.Mark n={4} style={{ marginTop: 16, alignSelf: 'flex-start', paddingRight: 14 }}><K.Title>Waiting on You</K.Title></K.Mark>
            <K.Item lead={<BookOpen size={16} style={{ color: 'var(--muted)' }} />} title="Gate Access Policy" meta="Policy - sign by 12/31/2026" end={<K.Btn>Read and Sign</K.Btn>} />
            <K.Item lead={<GraduationCap size={16} style={{ color: 'var(--muted)' }} />} title="Move-In Basics" meta="Course - 3 of 5 lessons done" end={<K.Btn>Continue</K.Btn>} last />
          </K.Card>
        </K.Screen>
      );
    },
  },
  sign: {
    legend: [],
    render: () => {
      const purple = K.solid('purple');
      const step = (n, words, on, done) => (
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '5px 10px', borderRadius: 8, fontSize: 13, fontWeight: 600, whiteSpace: 'nowrap', background: on ? K.BRAND : 'transparent', color: on ? '#fff' : done ? K.BRAND_INK : 'var(--muted)' }}>
          <span style={{ width: 17, height: 17, borderRadius: '50%', border: on || done ? 'none' : '1.5px solid currentColor', background: on ? 'rgba(255,255,255,.25)' : 'transparent', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', fontSize: 11 }}>{done ? <Check size={13} /> : n}</span>
          {words}
        </span>
      );
      const fieldType = (Icon, words) => <K.Row gap={8} style={{ padding: '5px 0' }}><Icon size={15} style={{ color: 'var(--muted)' }} /><K.Words tone="ink" size={13}>{words}</K.Words></K.Row>;
      const line = (words) => <span style={{ fontSize: 12, color: 'var(--ink)', whiteSpace: 'nowrap' }}>{words}</span>;
      return (
        <K.Screen pad={0}>
          <K.Row gap={10} style={{ padding: '10px 14px', background: 'var(--card)', borderBottom: '1px solid var(--line)' }}>
            <X size={18} style={{ color: 'var(--muted)' }} />
            <K.Words tone="ink" strong size={13}>Storage Lease - Unit B12</K.Words>
            <span style={{ flex: 1 }} />
            <K.Btn icon={ChevronLeft}>Back</K.Btn>
            <K.Mark n={5}><K.Btn primary>Next</K.Btn></K.Mark>
          </K.Row>
          <K.Row style={{ justifyContent: 'center', padding: '10px 14px', background: 'var(--card)', borderBottom: '1px solid var(--line)' }}>
            <K.Row gap={4}><K.Mark n={2}>{step(1, 'Document', false, true)}</K.Mark>{step(2, 'Recipients & Fields', true)}{step(3, 'Review & Send')}</K.Row>
          </K.Row>
          <K.Row gap={14} style={{ alignItems: 'stretch', padding: 16 }}>
            <K.Card style={{ flex: 1.1 }}>
              <K.Col gap={7}>
                <K.Title size={13}>Storage Lease Agreement</K.Title>
                {line('Tenant: Ana Ruiz')}
                {line('Unit B12 - Escondido')}
                {line('Monthly rent: $145.00')}
                <K.Row gap={6} style={{ marginTop: 10 }}>
                  {line('Signature:')}
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, fontWeight: 700, color: purple, border: `1.5px solid ${purple}`, borderRadius: 6, padding: '5px 10px', whiteSpace: 'nowrap' }}><PenTool size={13} /> Signature</span>
                </K.Row>
                <K.Row gap={6}>
                  {line('Date:')}
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, fontWeight: 700, color: purple, border: `1.5px solid ${purple}`, borderRadius: 6, padding: '5px 10px', whiteSpace: 'nowrap' }}><CalendarDays size={13} /> Date Signed</span>
                </K.Row>
              </K.Col>
            </K.Card>
            <K.Col gap={10} style={{ flex: 1 }}>
              <K.Row gap={6}><K.Words tone="ink" strong size={13}>Who Signs</K.Words><K.Num n={3} /></K.Row>
              <div>
                <K.Row gap={8} style={{ paddingBottom: 8, borderBottom: '1px solid var(--line)' }}>
                  <span style={{ width: 20, height: 20, borderRadius: '50%', background: purple, color: '#fff', fontSize: 11, fontWeight: 800, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>1</span>
                  <K.Col gap={1}><K.Words tone="ink" strong size={13}>Ana Ruiz</K.Words><K.Words>ana.ruiz@example.com</K.Words></K.Col>
                </K.Row>
              </div>
              <K.Col gap={6} style={{ alignItems: 'flex-start' }}><K.Btn icon={Plus}>Signer</K.Btn><K.Btn icon={Plus}>CC (copy only)</K.Btn></K.Col>
              <div>
                <K.Col gap={2}>
                  <K.Row gap={6}><K.Words tone="ink" strong>Fields For</K.Words><K.Num n={4} /></K.Row>
                  <span style={{ padding: '6px 10px', border: '1px solid var(--line)', borderRadius: 8, background: 'var(--card)', fontSize: 13, color: 'var(--ink)', margin: '4px 0' }}>Ana Ruiz</span>
                  {fieldType(PenTool, 'Signature')}{fieldType(Type, 'Initials')}{fieldType(CalendarDays, 'Date Signed')}
                </K.Col>
              </div>
            </K.Col>
          </K.Row>
        </K.Screen>
      );
    },
  },
  items: {
    legend: [
      'Overview - titled My Items: everything you hold, most urgent first',
      'Confirm Receipt - once it is handed over, take a photo to say you have it',
      'Accept - take equipment assigned to you to keep (Decline if it is not yours)',
      'Extend - ask for a later return date; an items manager decides',
      'Start Return - pick its condition, add a photo, then Confirm Return',
    ],
    render: () => {
      const thumb = <span style={{ width: 36, height: 36, borderRadius: 8, flexShrink: 0, background: 'var(--mist)', border: '1px solid var(--line)', display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}><Package size={16} style={{ color: 'var(--muted)' }} /></span>;
      const row = (name, state, tone, sub, acts, last) => (
        <K.Row gap={12} style={{ padding: '10px 0', borderBottom: last ? 'none' : '1px solid var(--line)' }}>
          {thumb}
          <K.Col gap={3} style={{ flex: 1 }}>
            <K.Row gap={8}><K.Words tone="ink" size={13} strong>{name}</K.Words><K.Words tone={tone} strong>{state}</K.Words></K.Row>
            <span style={{ fontSize: 12, color: 'var(--muted)', lineHeight: 1.4 }}>{sub}</span>
          </K.Col>
          <K.Row gap={6}>{acts}</K.Row>
        </K.Row>
      );
      return (
        <K.Screen module="Item Management" tabs={[<K.Mark key="o" n={1}><K.Tab active>Overview</K.Tab></K.Mark>, 'Borrow']}>
          <K.Row gap={12} style={{ marginBottom: 6, alignItems: 'baseline' }}>
            <K.Title size={18}>My Items</K.Title>
            <K.Words size={13}>2 need your action - 1 in use</K.Words>
          </K.Row>
          <K.Group>Your Action Needed</K.Group>
          {row('DeWalt Drill Kit', 'Handed Over', 'orange', 'Jordan Lee handed it over - confirm you have it',
            <K.Mark n={2}><K.Btn primary icon={Camera}>Confirm Receipt</K.Btn></K.Mark>)}
          {row('Dell Latitude 5440', 'Awaiting Acceptance', 'muted', 'Assigned to you by Ana Ruiz - accept it to confirm you have it',
            <><K.Btn>Decline</K.Btn><K.Mark n={3}><K.Btn primary icon={CheckCircle}>Accept</K.Btn></K.Mark></>, true)}
          <K.Group>In Use</K.Group>
          {row('Pressure Washer #2', 'In Use', 'orange', '3 days left · due 12/30/2026',
            <><K.Mark n={4}><K.Btn>Extend</K.Btn></K.Mark><K.Mark n={5}><K.Btn primary icon={RotateCcw}>Start Return</K.Btn></K.Mark></>, true)}
        </K.Screen>
      );
    },
  },
  people: {
    legend: ['People - the directory; its menu also opens the Organizational Chart and Performance', 'The summary - click onboarding, exits or on probation to narrow the list', '+ New - add a Person, or someone From Hiring', 'Search and filters - Worker Type, Company, Department and Status', 'A person - click the row to open their profile'],
    render: () => {
      const Pick = ({ children }) => (
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '7px 10px', border: '1px solid var(--line)', borderRadius: 8, background: 'var(--card)', fontSize: 13, color: 'var(--ink)', whiteSpace: 'nowrap' }}>{children}<ChevronDown size={13} style={{ color: 'var(--muted)' }} /></span>
      );
      return (
        <K.Screen module="People"
          tabs={[<K.Mark key="p" n={1}><K.Tab active>People <ChevronDown size={12} style={{ verticalAlign: -2 }} /></K.Tab></K.Mark>, 'Time', 'Hiring', 'Incidents', 'Exits', 'Checklists', 'Analytics', 'Reports', 'Tools']}
          actions={<>
            <K.Mark n={2} at="l"><K.Words size={13}><b style={{ color: 'var(--ink)' }}>42 people</b> - 3 onboarding - 1 exit - 1 on probation</K.Words></K.Mark>
            <K.Mark n={3}><K.Btn primary icon={Plus}>New</K.Btn></K.Mark>
          </>}>
          <K.Card>
            <K.Row gap={8} style={{ marginBottom: 12 }}>
              <K.Mark n={4} style={{ flex: 1, minWidth: 0 }}><K.SearchBox>Search people...</K.SearchBox></K.Mark>
              <Pick>All People</Pick>
              <Pick>All Companies</Pick>
              <Pick>All Statuses</Pick>
            </K.Row>
            <K.Seg items={['Current 40', 'Inactive 2']} active="Current 40" />
            <K.Item lead={<K.Avatar initials="AR" />} title={<K.Row gap={6}>Ana Ruiz<K.Num n={5} /></K.Row>} meta="Store Manager - Operations" end={<K.Words tone="green" strong>Active</K.Words>} />
            <K.Item lead={<K.Avatar initials="JL" />} title="Jordan Lee" meta="Property Accountant - Accounting" end={<K.Words tone="blue" strong>Onboarding</K.Words>} />
            <K.Item lead={<K.Avatar initials="SP" />} title="Sam Patel" meta="Facility Manager - Operations" end={<K.Words tone="green" strong>Active</K.Words>} last />
          </K.Card>
        </K.Screen>
      );
    },
  },
  support: {
    legend: ['Search - finds the guide and Knowledge Base pages that answer your question', 'Submit a Ticket - ask a team for help, one ticket or a batch', 'Knowledge Base & Training - SOPs and your courses; a number means something waits on you', 'Your tickets - Open, Tickets I\'m Following and Closed', 'A ticket - click it to read the thread and reply'],
    render: () => {
      const Tile = ({ icon: Icon, title, line, count, n }) => {
        const head = <K.Row gap={6}><K.Words tone="ink" size={13} strong>{title}</K.Words>{count && <K.Words tone="brand" strong>{count}</K.Words>}</K.Row>;
        return (
        <K.Col gap={4} style={{ flex: '1 1 0', minWidth: 0, border: '1px solid var(--line)', borderRadius: 10, background: 'var(--card)', padding: 12 }}>
          <Icon size={18} style={{ color: K.BRAND_INK }} />
          {n ? <K.Mark n={n} style={{ alignSelf: 'flex-start', paddingRight: 14 }}>{head}</K.Mark> : head}
          <span style={{ fontSize: 12, color: 'var(--muted)' }}>{line}</span>
        </K.Col>
        );
      };
      return (
        <K.Screen module="Help Center">
          <K.Col gap={12}>
            <K.Row gap={8}>
              <K.Mark n={1} style={{ flex: 1, minWidth: 0 }}><K.SearchBox>Search for help, or ask a question</K.SearchBox></K.Mark>
              <K.Btn icon={Sparkles}>Ask Nexus</K.Btn>
            </K.Row>
            <K.Row gap={10} style={{ alignItems: 'stretch' }}>
              <Tile n={2} icon={Ticket} title="Submit a Ticket" line="Report an issue or a bug, or request help from any department." />
              <Tile icon={Sparkles} title="Ask Nexus" line="Get an answer from the guides and Knowledge Base, or ask our team." />
            </K.Row>
            <K.Row gap={10} style={{ alignItems: 'stretch' }}>
              <Tile icon={BookOpen} title="Documentation" line="How every Nexus module works, step by step." />
              <Tile n={3} icon={GraduationCap} title="Knowledge Base & Training" count="2" line="SOPs, how-to articles and your assigned courses." />
            </K.Row>
            <K.Card>
              <K.Mark n={4} style={{ paddingRight: 16 }}><K.Seg items={['Open Tickets 2', 'Tickets I\'m Following', 'Closed Tickets']} active="Open Tickets 2" /></K.Mark>
              <K.Item lead={<Ticket size={16} style={{ color: 'var(--muted)' }} />} title={<K.Row gap={6}>Laptop will not charge<K.Num n={5} /></K.Row>} meta="#1042 - Expect a reply by 12/23/2026 9:00 AM" end={<K.Words tone="ink" strong>Open</K.Words>} />
              <K.Item lead={<Ticket size={16} style={{ color: 'var(--muted)' }} />} title="Front gate keypad not working" meta="#1038 - Jordan Lee: A tech is on the way" end={<K.Words tone="ink" strong>In Progress</K.Words>} last />
            </K.Card>
          </K.Col>
        </K.Screen>
      );
    },
  },
  access: {
    legend: ['Subjects - every setting, grouped by what it is about', 'Search settings - find any setting by a word', 'Applies To - Every Company, or one company\'s own settings', 'People, Groups, Shared Roles and Matrix - who can access what', 'A person - click to see and change their access'],
    render: () => {
      const Subj = ({ children, active, icon: Icon }) => (
        <K.Row gap={8} style={{ padding: '6px 8px', borderRadius: 8, background: active ? 'var(--mist)' : 'transparent' }}>
          <Icon size={14} style={{ color: active ? K.BRAND_INK : 'var(--muted)' }} />
          <K.Words tone={active ? 'ink' : 'muted'} size={13} strong={active}>{children}</K.Words>
        </K.Row>
      );
      return (
        <K.Screen module="Settings" tabs={['General', 'Tools', 'Logs']} active="General">
          <K.Row gap={8} style={{ marginBottom: 12 }}>
            <K.Mark n={2} style={{ flex: 1, minWidth: 0 }}><K.SearchBox>Search settings</K.SearchBox></K.Mark>
            <K.Mark n={3}>
              <K.Row gap={6} style={{ padding: '7px 10px', border: '1px solid var(--line)', borderRadius: 8, background: 'var(--card)' }}>
                <Building2 size={14} style={{ color: 'var(--muted)' }} />
                <K.Words>Applies To</K.Words>
                <K.Words tone="ink" size={13} strong>Every Company</K.Words>
                <ChevronDown size={13} style={{ color: 'var(--muted)' }} />
              </K.Row>
            </K.Mark>
          </K.Row>
          <K.Row gap={14} style={{ alignItems: 'flex-start' }}>
            <K.Col gap={2} style={{ width: 170, flexShrink: 0 }}>
              <K.Words strong style={{ padding: '0 8px 4px' }}>Organization</K.Words>
              <Subj icon={Building2}>Companies</Subj>
              <Subj icon={MapPinned}>Locations</Subj>
              <K.Mark n={1} block><Subj icon={Shield} active>People & Access</Subj></K.Mark>
              <Subj icon={ShieldCheck}>Security</Subj>
              <K.Words strong style={{ padding: '10px 8px 4px' }}>Communication</K.Words>
              <Subj icon={Mail}>Emails & Reminders</Subj>
              <Subj icon={Headset}>Tickets</Subj>
            </K.Col>
            <K.Card style={{ flex: 1, minWidth: 0 }}>
              <K.Title style={{ marginBottom: 10 }}>People & Access Groups</K.Title>
              <K.Mark n={4} style={{ paddingRight: 16 }}><K.Seg items={['People', 'Groups', 'Shared Roles', 'Matrix']} active="People" /></K.Mark>
              <K.SearchBox style={{ display: 'flex', margin: '12px 0 4px' }}>Search anyone...</K.SearchBox>
              <K.Item lead={<K.Avatar initials="AR" />} title={<K.Row gap={6}>Ana Ruiz<K.Num n={5} /></K.Row>} meta="Store Manager" end={<ChevronRight size={14} style={{ color: 'var(--muted)' }} />} />
              <K.Item lead={<K.Avatar initials="JL" />} title="Jordan Lee" meta="Property Accountant" end={<ChevronRight size={14} style={{ color: 'var(--muted)' }} />} last />
            </K.Card>
          </K.Row>
        </K.Screen>
      );
    },
  },
  it: {
    legend: [
      'What is wrong right now - click it to list each problem by site',
      'A site\'s dot - green fine, orange firmware or alerts, red offline or internet',
      'Click a site - its WAN connections, last 5 minutes of issues and every device',
      'Refresh - reads UniFi again',
    ],
    render: () => {
      const Site = ({ name, isp, dev, clients, wan, tone, problem, mark, last }) => {
        const dot = <span style={{ width: 10, height: 10, borderRadius: '50%', background: K.solid(tone), display: 'inline-block', flexShrink: 0 }} />;
        const nameEl = <span style={{ display: 'inline-flex', paddingRight: 18 }}><K.Words tone="ink" size={13} strong>{name}</K.Words></span>;
        return (
          <K.Col gap={4} style={{ padding: '11px 0', borderBottom: last ? 'none' : '1px solid var(--line)' }}>
            <K.Row gap={12}>
              {mark ? <K.Mark n={2} at="l">{dot}</K.Mark> : dot}
              {mark ? <K.Mark n={3} at="r">{nameEl}</K.Mark> : nameEl}
              <span style={{ flex: 1 }} />
              {problem && <K.Words tone={tone} size={13} strong>{problem}</K.Words>}
              <K.Row gap={3}><K.Words tone="brand" size={13} strong>View</K.Words><ArrowRight size={13} style={{ color: K.BRAND_INK }} /></K.Row>
            </K.Row>
            <K.Words style={{ paddingLeft: 22 }}>{isp} · {dev} devices online · {clients} clients · WAN1 {wan}</K.Words>
          </K.Col>
        );
      };
      return (
        <K.Screen module="IT">
          <K.Col gap={12}>
            <K.Row gap={12}>
              <K.Words size={13}>6 sites - updated 9:42 AM</K.Words>
              <span style={{ flex: 1, borderTop: '1px solid var(--line)' }} />
              <K.Mark n={4}><K.Btn icon={RefreshCw}>Refresh</K.Btn></K.Mark>
            </K.Row>
            <K.Mark n={1} block style={{ alignSelf: 'flex-start' }}>
              <K.Row gap={6}><AlertTriangle size={15} style={{ color: K.solid('orange') }} /><K.Words tone="orange" size={13} strong>1 Offline · 2 Firmware</K.Words><ChevronDown size={14} style={{ color: K.solid('orange') }} /></K.Row>
            </K.Mark>
            <K.Card style={{ paddingTop: 2, paddingBottom: 2 }}>
              <Site name="Escondido" isp="Cox Business" dev="14 / 14" clients="38" wan="99.9%" tone="green" mark />
              <Site name="Vista" isp="AT&amp;T Fiber" dev="11 / 12" clients="22" wan="98.7%" tone="red" problem="1 Offline" />
              <Site name="San Marcos" isp="Spectrum" dev="9 / 9" clients="17" wan="100%" tone="orange" problem="2 Firmware" last />
            </K.Card>
          </K.Col>
        </K.Screen>
      );
    },
  },
  'reimbursements-file': {
    legend: [],
    render: () => {
      const kinds = [[Plane, 'Travel'], [Utensils, 'Meals'], [Package, 'Supplies'], [AppWindow, 'Software'], [Laptop, 'Equipment'], [Tag, 'Other']];
      return (
        <K.Sheet title="Reimbursements" foot={<><K.Btn>Cancel</K.Btn><K.Mark n={7}><K.Btn primary>Send for Approval</K.Btn></K.Mark></>}>
          <K.Col gap={6}>
            <K.Row gap={6}><K.Words tone="ink" strong>What Kind of Expense?</K.Words><K.Num n={3} /></K.Row>
            <div>
              <K.Row gap={8} style={{ flexWrap: 'wrap' }}>
                {kinds.map(([Icon, k]) => {
                  const on = k === 'Supplies';
                  return <span key={k} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '6px 13px', borderRadius: 999, fontSize: 13, fontWeight: 700, border: `1px solid ${on ? K.BRAND : 'var(--line)'}`, color: on ? K.BRAND_INK : 'var(--ink)', background: 'var(--card)' }}><Icon size={14} />{k}</span>;
                })}
              </K.Row>
            </div>
          </K.Col>
          <K.Field label="Supplies" value="Padlocks for the Vista units" />
          <K.Row gap={12} style={{ alignItems: 'flex-end' }}>
            <K.Field n={4} label="Amount Paid" value="46.99   USD" style={{ flex: 1 }} />
            <K.Field label="Purchase Date" value="12/09/2026" />
            <K.Field label="Store or Website" value="Home Depot" />
          </K.Row>
          <K.Field n={5} label="Who Approves It" hint="My Manager" />
          <K.Col gap={6}>
            <K.Words tone="ink" strong>Receipts</K.Words>
            <K.Row gap={10}>
              <K.Mark n={6}><K.Btn icon={Upload}>Choose Receipts</K.Btn></K.Mark>
              <K.Words>or press Ctrl+V to paste one</K.Words>
            </K.Row>
          </K.Col>
        </K.Sheet>
      );
    },
  },
  reimbursements: {
    legend: [
      'My Reimbursements - yours; To Approve shows when one waits on you',
      '+ New - file a reimbursement with its receipts',
      'Manage - HR only: To Approve, To Pay and Paid',
      'Where each one is, in words - who has it now',
      'Fix and Resubmit - for one sent back; Cancel Request takes one back',
    ],
    render: () => {
      const Claim = ({ item, amount, line, state, children, last }) => (
        <K.Col gap={6} style={{ padding: '11px 0', borderBottom: last ? 'none' : '1px solid var(--line)' }}>
          <K.Row gap={10}>
            <K.Words tone="ink" size={13} strong>{item}</K.Words>
            <K.Words tone="ink" size={13} strong>{amount}</K.Words>
            <span style={{ flex: 1 }} />
            {state}
          </K.Row>
          <K.Words>{line}</K.Words>
          {children && <K.Row gap={8}>{children}</K.Row>}
        </K.Col>
      );
      return (
        <K.Sheet title="Reimbursements">
          <K.Words style={{ marginTop: -8 }}>Paid for something yourself? Send it for approval, then HR pays you back.</K.Words>
          <K.Row gap={10}>
            <K.Mark n={1}><span style={{ display: 'inline-flex', paddingRight: 16, paddingTop: 6 }}><K.Seg items={['My Reimbursements (3)', 'To Approve (1)']} active="My Reimbursements (3)" /></span></K.Mark>
            <span style={{ flex: 1 }} />
            <K.Mark n={3}><K.Btn icon={Settings2}>Manage (2)</K.Btn></K.Mark>
            <K.Mark n={2}><K.Btn primary icon={Plus}>New</K.Btn></K.Mark>
          </K.Row>
          <K.Col gap={0}>
            <Claim item="Team lunch after the inspection" amount="$84.20" line="Meals · Bought 12/14/2026 · Rubio's, Escondido · Filed 12/15/2026"
              state={<K.Mark n={4} at="l"><K.Words tone="blue" size={13} strong>With HR</K.Words></K.Mark>}>
              <K.Btn icon={FileText}>View Receipt</K.Btn>
            </Claim>
            <Claim item="Padlocks for the Vista units" amount="$46.99" line="Supplies · Bought 12/09/2026 · Home Depot · Filed 12/10/2026"
              state={<K.Words tone="red" size={13} strong>Sent Back</K.Words>}>
              <K.Btn icon={FileText}>View Receipt</K.Btn>
              <K.Mark n={5} at="br"><K.Btn primary>Fix and Resubmit</K.Btn></K.Mark>
              <K.Btn>Cancel Request</K.Btn>
            </Claim>
            <Claim item="Parking at the county office" amount="$18.00" line="Other · Bought 12/02/2026 · Paid 12/11/2026 · With Payroll"
              state={<K.Words tone="green" size={13} strong>Paid</K.Words>} last />
          </K.Col>
        </K.Sheet>
      );
    },
  },
  shifts: {
    legend: [
      'Shift Planner - the grid; managers and Shift Planner grant holders',
      'Fill Automatically - everyone\'s usual hours across the dates on screen',
      'Add - a shift, an open shift, time off or a day note',
      'A shift - double-click to change it, drag to move it',
      'Save & Share - the number counts changes your team has not seen',
    ],
    render: () => {
      const days = ['Mon 21', 'Tue 22', 'Wed 23'];
      const rows = [
        ['Ana Ruiz', 'Store Manager', ['8:00a - 4:30p', '8:00a - 4:30p', '8:00a - 4:30p']],
        ['Jordan Lee', 'Assistant Manager', ['', '10:00a - 6:30p', '10:00a - 6:30p']],
        ['Sam Patel', 'Relief Manager', ['9:00a - 5:30p', 'Vacation', 'Vacation']],
      ];
      const cell = { width: 118, flexShrink: 0, padding: '6px 4px' };
      return (
        <K.Screen module="Team" tabs={['Shifts', <K.Mark key="p" n={1}><K.Tab active>Shift Planner</K.Tab></K.Mark>, 'Directory']}>
          <K.Col gap={14}>
            <K.Row gap={10} style={{ flexWrap: 'wrap', rowGap: 10 }}>
              <K.Row gap={6}>
                <K.Btn icon={ChevronLeft} />
                <K.Col gap={1}><K.Title size={18}>Dec 21 - 27</K.Title><K.Words>2026 · Week 52 · This Week</K.Words></K.Col>
                <K.Btn icon={ChevronRight} />
              </K.Row>
              <span style={{ display: 'inline-flex', border: '1px solid var(--line)', borderRadius: 9, overflow: 'hidden' }}>
                {['Day', 'Week', 'Month'].map((v) => <span key={v} style={{ padding: '6px 12px', fontSize: 13, fontWeight: 700, background: v === 'Week' ? 'var(--mist)' : 'var(--card)', color: v === 'Week' ? K.BRAND_INK : 'var(--muted)' }}>{v}</span>)}
              </span>
              <span style={{ flex: 1 }} />
              <K.Mark n={2}><K.Btn icon={Wand2}>Fill Automatically</K.Btn></K.Mark>
              <K.Mark n={3}><K.Btn icon={Plus}>Add</K.Btn></K.Mark>
              <K.Btn icon={Printer}>Print</K.Btn>
              <K.Btn icon={MoreHorizontal} />
              <span style={{ width: 1, height: 26, background: 'var(--line)' }} />
              <K.Btn icon={RotateCcw}>Discard</K.Btn>
              <K.Mark n={5}><K.Btn primary icon={Send}>Save &amp; Share<span style={{ paddingLeft: 7, borderLeft: '1px solid rgba(255,255,255,.45)', fontWeight: 800 }}>3</span></K.Btn></K.Mark>
            </K.Row>
            <K.Card style={{ padding: '6px 12px' }}>
              <K.Row gap={0} style={{ borderBottom: '1px solid var(--line)' }}>
                <K.Words tone="ink" strong style={{ width: 170, flexShrink: 0, padding: '6px 0' }}>Operations Team</K.Words>
                {days.map((d) => <K.Words key={d} strong style={{ ...cell }}>{d}</K.Words>)}
              </K.Row>
              {rows.map(([who, title, shifts], r) => (
                <K.Row key={who} gap={0} style={{ borderBottom: r === rows.length - 1 ? 'none' : '1px solid var(--line)' }}>
                  <K.Col gap={1} style={{ width: 170, flexShrink: 0, padding: '8px 0' }}><K.Words tone="ink" size={13} strong>{who}</K.Words><K.Words>{title}</K.Words></K.Col>
                  {shifts.map((s, i) => {
                    const off = s === 'Vacation';
                    const block = s && (
                      <span style={{ display: 'block', fontSize: 12, fontWeight: 600, padding: '5px 7px', borderRadius: 6, whiteSpace: 'nowrap', background: off ? 'transparent' : 'var(--mist)', color: off ? 'var(--muted)' : 'var(--ink)', border: r === 1 && i === 1 ? `1.5px dashed ${K.BRAND}` : '1px solid var(--line)' }}>{s}</span>
                    );
                    return <span key={i} style={cell}>{r === 0 && i === 0 ? <K.Mark n={4} at="br" block>{block}</K.Mark> : block}</span>;
                  })}
                </K.Row>
              ))}
            </K.Card>
          </K.Col>
        </K.Screen>
      );
    },
  },
  'workday-time-off': {
    legend: [],
    render: () => (
      <K.Screen module="Workday" tabs={['Overview', 'Time Sheet', <K.Mark key="t" n={1}><K.Tab active>Time Off</K.Tab></K.Mark>, 'Performance']}>
        <K.Card>
          <K.Title style={{ marginBottom: 14 }}>Request Time Off</K.Title>
          <K.Col gap={16}>
            <K.Row gap={14} style={{ alignItems: 'flex-end' }}>
              <K.Field n={2} label="Reason" value="Vacation" style={{ flex: 1 }} />
              <div style={{ flex: 2 }}>
                <K.Row gap={14} style={{ alignItems: 'flex-end' }}>
                  <K.Field n={3} label="From" value="12/28/2026" />
                  <K.Field label="To" value="12/30/2026" />
                  <K.Row gap={6} style={{ paddingBottom: 7 }}>
                    <span style={{ width: 30, height: 17, borderRadius: 9, background: K.BRAND, position: 'relative', flexShrink: 0 }}><span style={{ position: 'absolute', top: 2, right: 2, width: 13, height: 13, borderRadius: '50%', background: '#fff' }} /></span>
                    <K.Words tone="ink" size={13} strong>All day</K.Words>
                  </K.Row>
                </K.Row>
              </div>
            </K.Row>
            <div>
              <K.Col gap={10}>
                <K.Field n={4} label="Note" value="Family trip - back Thursday 12/31/2026" />
                <K.Row gap={8}>
                  <span style={{ width: 14, height: 14, border: '1.5px solid var(--muted)', borderRadius: 3, flexShrink: 0 }} />
                  <Lock size={13} style={{ color: 'var(--ink)' }} />
                  <K.Words tone="ink" size={13} strong>Keep this confidential</K.Words>
                  <K.Words>Only you and your approver see your note.</K.Words>
                </K.Row>
              </K.Col>
            </div>
            <K.Row gap={14} style={{ justifyContent: 'flex-end' }}>
              <K.Words tone="brand" size={13} strong>Total 3 <span style={{ color: 'var(--muted)', fontWeight: 600 }}>working days</span></K.Words>
              <K.Mark n={5}><K.Btn primary icon={Plus}>Request</K.Btn></K.Mark>
            </K.Row>
          </K.Col>
        </K.Card>
      </K.Screen>
    ),
  },
  'workday-time-sheet': {
    legend: [],
    render: () => {
      const Day = ({ day, inT, outT, total, mark, last }) => {
        const add = <K.Btn icon={Plus}>Add</K.Btn>;
        return (
          <K.Row gap={16} style={{ padding: '10px 0', borderBottom: last ? 'none' : '1px solid var(--line)' }}>
            <K.Words tone="ink" size={13} strong style={{ width: 130 }}>{day}</K.Words>
            {inT ? <K.Words tone="ink" size={13} style={{ width: 150 }}>{inT} - {outT}</K.Words> : <K.Words size={13} style={{ width: 150 }}>No punches</K.Words>}
            <K.Words tone="ink" size={13} strong style={{ flex: 1 }}>{total}</K.Words>
            {mark ? <K.Mark n={3}>{add}</K.Mark> : add}
          </K.Row>
        );
      };
      return (
        <K.Screen module="Workday" tabs={['Overview', <K.Mark key="t" n={1}><K.Tab active>Time Sheet</K.Tab></K.Mark>, 'Time Off', 'Performance']}>
          <K.Col gap={12}>
            <K.Row gap={12}>
              <K.Avatar initials="AR" size={32} />
              <K.Words tone="ink" size={13} strong style={{ flexShrink: 0, paddingRight: 8 }}>Ana Ruiz</K.Words>
              <K.Mark n={2}>
                <K.Row gap={2} style={{ border: '1px solid var(--line)', borderRadius: 8, padding: '3px 6px', background: 'var(--card)' }}>
                  <ChevronLeft size={16} /><K.Words tone="ink" size={13} strong style={{ padding: '0 6px' }}>12/06/2026 - 12/19/2026</K.Words><ChevronRight size={16} />
                </K.Row>
              </K.Mark>
              <span style={{ flex: 1 }} />
              <K.Btn icon={Printer}>Print</K.Btn>
            </K.Row>
            <K.Card>
              <K.Row gap={10} style={{ marginBottom: 10 }}>
                <K.Title>Time Sheet Review &amp; Signature</K.Title>
                <span style={{ flex: 1 }} />
                <K.Words tone="brand" strong>Review</K.Words><K.Words>-</K.Words><K.Words>Employee Signs</K.Words><K.Words>-</K.Words><K.Words>Finalized</K.Words>
              </K.Row>
              <K.Words tone="ink" size={13}>Want your manager to look sooner? Send it now.</K.Words>
              <K.Row gap={14} style={{ marginTop: 10, alignItems: 'flex-end' }}>
                <K.Mark n={4} block style={{ flex: 1 }}><span style={{ display: 'block', padding: '7px 10px', border: '1px solid var(--line)', borderRadius: 8, background: 'var(--card)', fontSize: 13, color: 'var(--muted)', whiteSpace: 'nowrap' }}>Anything your manager should know? (optional)</span></K.Mark>
                <K.Mark n={5}><K.Btn primary icon={Send}>Send to Manager</K.Btn></K.Mark>
              </K.Row>
            </K.Card>
            <K.Card style={{ paddingTop: 4, paddingBottom: 4 }}>
              <Day day="Mon 12/14/2026" inT="8:02 AM" outT="4:31 PM" total="7:59" />
              <Day day="Tue 12/15/2026" inT="7:58 AM" outT="4:30 PM" total="8:02" />
              <Day day="Wed 12/16/2026" total="0:00" mark last />
            </K.Card>
          </K.Col>
        </K.Screen>
      );
    },
  },
  'workforce-analytics': {
    legend: [
      'The tabs - Coverage, Activity, Scorecard, Locations, Location Trail, Computers, Screenshots',
      'Team View - narrows every tab; New View saves your own',
      'How each screen is captured - Not captured needs a look',
      'Watch live - see their screen now',
      'A name - opens their screenshots for today',
    ],
    render: () => {
      const Strip = ({ items, active }) => (
        <K.Row gap={4} style={{ flexWrap: 'wrap', rowGap: 4, borderBottom: '1px solid var(--line)' }}>
          {items.map((t) => <span key={t} style={{ fontSize: 13, fontWeight: t === active ? 700 : 500, padding: '7px 10px', whiteSpace: 'nowrap', color: t === active ? K.BRAND_INK : 'var(--muted)', borderBottom: `2px solid ${t === active ? K.BRAND : 'transparent'}`, marginBottom: -1 }}>{t}</span>)}
        </K.Row>
      );
      const Person = ({ who, ini, line, state, tone, watch, markName, markState, last }) => {
        const name = <span style={{ display: 'inline-flex', paddingRight: 18 }}><K.Words tone="ink" size={13} strong style={{ textDecoration: 'underline', textDecorationColor: 'var(--line)', textUnderlineOffset: 2 }}>{who}</K.Words></span>;
        const st = <K.Words tone={tone} size={13} strong>{state}</K.Words>;
        const w = <K.Btn icon={Video}>Watch live</K.Btn>;
        return (
          <K.Row gap={10} style={{ padding: '10px 0', borderBottom: last ? 'none' : '1px solid var(--line)' }}>
            <span style={{ width: 8, height: 8, borderRadius: '50%', background: K.solid(tone), flexShrink: 0 }} />
            <K.Avatar initials={ini} />
            <K.Col gap={2} style={{ flex: 1 }}>
              {markName ? <K.Mark n={5} at="r" style={{ alignSelf: 'flex-start' }}>{name}</K.Mark> : name}
              <K.Words>{line}</K.Words>
            </K.Col>
            {watch === 'mark' ? <K.Mark n={4}>{w}</K.Mark> : watch ? w : null}
            {markState ? <K.Mark n={3} at="l">{st}</K.Mark> : st}
          </K.Row>
        );
      };
      return (
        <K.Screen module="Team" tabs={['Shifts', 'Shift Planner', 'Directory', 'Workforce Analytics']} active="Workforce Analytics">
          <K.Col gap={14}>
            <K.Row gap={14} style={{ alignItems: 'flex-end' }}>
              <K.Mark n={1} block style={{ flex: 1 }}><Strip items={['Coverage', 'Activity', 'Scorecard', 'Locations', 'Location Trail', 'Computers', 'Screenshots']} active="Coverage" /></K.Mark>
            </K.Row>
            <K.Row gap={8} style={{ justifyContent: 'flex-end' }}>
              <K.Mark n={2}><K.Row gap={8}><K.Btn icon={Users}>Everyone I Can See <ChevronDown size={13} /></K.Btn><K.Btn icon={Plus}>New View</K.Btn></K.Row></K.Mark>
            </K.Row>
            <K.Card>
              <K.Title>Live Coverage</K.Title>
              <K.Words size={13} style={{ display: 'block', margin: '4px 0 6px', whiteSpace: 'normal' }}>Everyone clocked in right now and how their screen is being captured. Refreshes automatically.</K.Words>
              <Person who="Ana Ruiz" ini="AR" line="ESC-FRONT-01 · frame 2 min ago" state="Desktop agent" tone="green" watch="mark" markName />
              <Person who="Jordan Lee" ini="JL" line="frame 4 min ago" state="Chrome share" tone="blue" />
              <Person who="Sam Patel" ini="SP" line="last frame 26 min ago" state="Not captured" tone="red" markState last />
            </K.Card>
          </K.Col>
        </K.Screen>
      );
    },
  },
  'people-add-person': {
    legend: [],
    render: () => {
      const Kind = ({ title, line, on, n }) => (
        <K.Col gap={2} style={{ flex: '1 1 0', minWidth: 0, padding: '9px 11px', borderRadius: 10, background: 'var(--card)', border: `1px solid ${on ? K.BRAND : 'var(--line)'}`, boxShadow: on ? `inset 0 0 0 1px ${K.BRAND}` : 'none' }}>
          {n ? <K.Mark n={n} style={{ alignSelf: 'flex-start', paddingRight: 14 }}><K.Words tone="ink" size={13} strong>{title}</K.Words></K.Mark> : <K.Words tone="ink" size={13} strong>{title}</K.Words>}
          <K.Words style={{ whiteSpace: 'normal' }}>{line}</K.Words>
        </K.Col>
      );
      return (
        <K.Screen module="People" tabs={[<K.Tab key="p" active>People <ChevronDown size={12} style={{ verticalAlign: -2 }} /></K.Tab>, 'Time', 'Hiring', 'Incidents', 'Exits', 'Checklists', 'Analytics', 'Reports', 'Tools']}
          actions={<K.Mark n={1}><K.Btn primary icon={Plus}>New</K.Btn></K.Mark>}>
          <K.Sheet title="Add Person" foot={<><K.Btn>Cancel</K.Btn><K.Mark n={5}><K.Btn primary>Add Employee</K.Btn></K.Mark></>}>
            <K.Words tone="ink" size={13} strong>Who Are You Adding?</K.Words>
            <K.Row gap={8} style={{ alignItems: 'stretch' }}>
              <Kind on n={2} title="Employee" line="On payroll, with time tracking" />
              <Kind title="Independent Contractor" line="Engagement, SOW and rate" />
            </K.Row>
            <K.Row gap={8} style={{ alignItems: 'stretch' }}>
              <Kind title="External" line="Partner company, signs in with a code" />
              <Kind title="Guest" line="Microsoft 365 guest account" />
            </K.Row>
            <K.Words tone="ink" size={13} strong style={{ marginTop: 4 }}>Name and Contact</K.Words>
            <K.Row gap={28}>
              <K.Field n={3} label="First Name *" value="Ana" style={{ flex: 1 }} />
              <K.Field label="Last Name" value="Ruiz" />
            </K.Row>
            <K.Words tone="ink" size={13} strong style={{ marginTop: 4 }}>Job</K.Words>
            <K.Row gap={28}>
              <K.Field n={4} label="Company" value="Vista Storage, LLC" style={{ flex: 1 }} />
              <K.Field label="Department" value="Operations" />
            </K.Row>
            <K.Row gap={12}>
              <K.Field label="Job Title" value="Store Manager" />
              <K.Field label="Start Date" value="12/28/2026" />
            </K.Row>
          </K.Sheet>
        </K.Screen>
      );
    },
  },
  'settings-access': {
    legend: [],
    render: () => {
      const Head = ({ children, n }) => <K.Words tone="ink" size={13} strong style={{ marginTop: 4 }}>{children}{n != null && <span style={{ fontWeight: 500, color: 'var(--muted)' }}> {n}</span>}</K.Words>;
      return (
        <K.Screen module="Settings" tabs={['General', 'Tools', 'Logs']} active="General">
          <K.Sheet title="Access - Ana Ruiz" foot={<K.Btn>Close</K.Btn>}>
            <Head>Job Role</Head>
            <K.Row gap={8} style={{ paddingBottom: 8, borderBottom: '1px solid var(--line)' }}>
              <Shield size={14} style={{ color: 'var(--muted)' }} />
              <K.Words tone="ink" size={14} strong>Store Manager</K.Words>
              <K.Words>Vista Storage, LLC</K.Words>
              <span style={{ flex: 1 }} />
              <K.Mark n={4}><K.Btn icon={Shield}>Change Role</K.Btn></K.Mark>
            </K.Row>
            <Head n={1}>Extra Groups</Head>
            <K.Row gap={8} style={{ paddingBottom: 8, borderBottom: '1px solid var(--line)' }}>
              <K.Words tone="ink" size={13} strong style={{ flex: 1 }}>Facility Tickets</K.Words>
              <K.Btn quiet>Remove</K.Btn>
            </K.Row>
            <K.Mark n={3} block style={{ alignSelf: 'flex-start' }}>
              <K.Row gap={8} style={{ padding: '7px 10px', border: '1px solid var(--line)', borderRadius: 8, background: 'var(--card)' }}>
                <K.Words tone="ink" size={13}>Add to a group...</K.Words>
                <ChevronDown size={13} style={{ color: 'var(--muted)' }} />
              </K.Row>
            </K.Mark>
            <K.Mark n={5} style={{ alignSelf: 'flex-start', marginTop: 4, paddingRight: 14 }}><Head n="3 modules">What They Can Do</Head></K.Mark>
            <K.Item title="Tasks" meta="Also create tasks and projects, import lists and assign external people." end={<K.Col gap={1} style={{ alignItems: 'flex-end' }}><K.Words tone="ink" strong>Editor</K.Words><K.Words>From their job role</K.Words></K.Col>} />
            <K.Item title="Knowledge Base" meta="Read the pages they are allowed to see and take assigned training." end={<K.Col gap={1} style={{ alignItems: 'flex-end' }}><K.Words tone="ink" strong>Viewer</K.Words><K.Words>From their job role</K.Words></K.Col>} />
            <K.Item title="Tickets" meta="Raise and follow their own tickets and open the Tickets screen." end={<K.Col gap={1} style={{ alignItems: 'flex-end' }}><K.Words tone="ink" strong>Viewer</K.Words><K.Words>From Facility Tickets</K.Words></K.Col>} last />
          </K.Sheet>
        </K.Screen>
      );
    },
  },
  'support-ticket': {
    legend: [],
    render: () => {
      const Team = ({ icon: Icon, name, on }) => (
        <K.Row gap={8} style={{ flex: '1 1 0', minWidth: 0, padding: '9px 11px', borderRadius: 10, background: 'var(--card)', border: `1px solid ${on ? K.BRAND : 'var(--line)'}`, boxShadow: on ? `inset 0 0 0 1px ${K.BRAND}` : 'none' }}>
          <Icon size={16} style={{ flexShrink: 0, color: on ? K.BRAND_INK : 'var(--muted)' }} />
          <K.Words tone="ink" size={13} strong>{name}</K.Words>
        </K.Row>
      );
      return (
        <K.Screen>
          <K.Sheet title="Create a Ticket" foot={<><K.Btn>Cancel</K.Btn><K.Mark n={6}><K.Btn primary>Create Ticket</K.Btn></K.Mark></>}>
            <K.Words tone="ink" size={13} strong>1  What Is Wrong</K.Words>
            <K.Row gap={6}><K.Words tone="ink" strong>Which Team Can Help? *</K.Words><K.Num n={2} /></K.Row>
            <K.Row gap={8}>
              <Team on icon={Monitor} name="IT" />
              <Team icon={Users} name="Human Resources" />
            </K.Row>
            <K.Row gap={8}>
              <Team icon={Wrench} name="Construction & Maintenance" />
              <Team icon={Calculator} name="Accounting" />
            </K.Row>
            <K.Field n={3} label="What Do You Need Help With? *" value="Computer" />
            <K.Field n={4} label="Title *" value="Laptop will not charge" />
            <K.Field label="What Is Happening?" value="It stopped charging this morning. The light on the charger is off." />
            <K.Words>Point At It - or press Ctrl+V to paste a screenshot</K.Words>
            <K.Words tone="ink" size={13} strong style={{ marginTop: 4 }}>2  Details for the Desk</K.Words>
            <K.Row gap={28}>
              <K.Field n={5} label="Type *" value="Incident" style={{ flex: 1 }} />
              <K.Field label="Priority" value="Medium" />
            </K.Row>
          </K.Sheet>
        </K.Screen>
      );
    },
  },
  'tasks-full-task': {
    legend: [],
    render: () => (
      <K.Screen module="Tasks" tabs={['Home', 'Tasks', 'Projects', 'Portfolios', 'Teams']} active="Home"
        actions={<K.Mark n={1}><K.Btn primary icon={Plus}>New</K.Btn></K.Mark>}>
        <K.Sheet title="New Task" foot={<><K.Btn>Cancel</K.Btn><K.Mark n={5}><K.Btn primary>Create Task</K.Btn></K.Mark></>}>
          <K.Field n={2} label="Title *" value="Replace the gate keypad battery" />
          <K.Field label="Description" hint="Add details, paste a screenshot, or type [[ to link a record" />
          <K.Row gap={12}>
            <K.Field label="Project" value="Escondido Operations" />
            <K.Field label="Team" hint="No team" />
          </K.Row>
          <K.Row gap={28}>
            <K.Field n={3} label="Assignee *" value="Ana Ruiz" style={{ flex: 1 }} />
            <K.Field label="Collaborators" hint="Add people" />
          </K.Row>
          <K.Row gap={28}>
            <K.Field n={4} label="Due Date *" value="12/28/2026" style={{ flex: 1 }} />
            <K.Field label="Priority" value="High" />
          </K.Row>
        </K.Sheet>
      </K.Screen>
    ),
  },
  'accounting-ama': {
    legend: [],
    render: () => {
      const Menu = ({ children, active, sub }) => <K.Tab active={active}><K.Row gap={5}>{children}{sub && <K.Words>{sub}</K.Words>}<ChevronDown size={13} /></K.Row></K.Tab>;
      const Box = ({ children, typed, w }) => <span style={{ display: 'inline-block', width: w, padding: '4px 8px', border: '1px solid var(--line)', borderRadius: 7, background: 'var(--card)', fontSize: 12, fontWeight: typed ? 600 : 500, color: typed ? 'var(--ink)' : 'var(--muted)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', boxSizing: 'border-box' }}>{children}</span>;
      const grid = { display: 'grid', gridTemplateColumns: '0.9fr 0.7fr 2.4fr 1.25fr', gap: 10, alignItems: 'center', padding: '9px 0' };
      const Cell = ({ children, right }) => <div style={{ minWidth: 0, fontSize: 12, color: 'var(--ink)', textAlign: right ? 'right' : 'left', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{children}</div>;
      const Head = ({ children, right }) => <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--muted)', textAlign: right ? 'right' : 'left', whiteSpace: 'nowrap' }}>{children}</div>;
      return (
        <K.Screen module="Accounting" tabs={[<Menu key="d">Dashboard</Menu>, <Menu key="r">Reports</Menu>, <K.Mark key="t" n={1}><Menu active sub="Ask My Accountant">Trackers</Menu></K.Mark>, <Menu key="f">Financing</Menu>, <Menu key="re">Records</Menu>, <Menu key="to">Tools</Menu>]}>
          <K.Card style={{ padding: 10 }}>
            <K.Row gap={6}>
              <K.Btn icon={CalendarDays}>Previous Month</K.Btn>
              <K.Btn>All Entities</K.Btn>
              <span style={{ flex: 1 }} />
              <K.Mark n={5}><K.Btn icon={Send}>Push Reclasses (2)</K.Btn></K.Mark>
            </K.Row>
          </K.Card>
          <K.Card style={{ marginTop: 10, padding: '6px 14px' }}>
            <div style={{ ...grid, borderBottom: '1px solid var(--line)' }}>
              <Head>Description</Head><Head right>Amount</Head><Head>Pick GL Account</Head><Head>Note</Head>
            </div>
            <div style={{ ...grid, borderBottom: '1px solid var(--line)' }}>
              <Cell>Vista Locks</Cell><Cell right>1,284.50</Cell>
              <K.Row gap={14}><K.Mark n={3} at="tl"><Box w={118}>Type a GL number</Box></K.Mark><K.Mark n={4} at="r"><K.Words tone="brand" strong>More</K.Words></K.Mark></K.Row>
              <K.Mark n={2} block><Box typed w="100%">Gate repair, Vista</Box></K.Mark>
            </div>
            <div style={{ ...grid, borderBottom: '1px solid var(--line)' }}>
              <Cell>City Water</Cell><Cell right>412.18</Cell>
              <K.Row gap={6}><Box typed>61400</Box><K.Words>Awaiting Bookkeeper</K.Words></K.Row>
              <Box w="100%">Add a Note</Box>
            </div>
            <div style={grid}>
              <Cell>Uline</Cell><Cell right>96.40</Cell>
              <K.Row gap={6}><Box typed>63200</Box><K.Words tone="red">Sent Back</K.Words></K.Row>
              <Box w="100%">Add a Note</Box>
            </div>
          </K.Card>
        </K.Screen>
      );
    },
  },
  accounting: {
    legend: [
      'Reports - every report; Report Center lists them all',
      'Period - pick it, or step it back and forward with the arrows',
      'An amount - click it for the ledger lines behind it',
      'Search - any posted line by vendor, amount or memo (Ctrl+F)',
      'Export - Excel, CSV, PDF, Email or Save to Files',
    ],
    render: () => {
      const Icon = ({ icon: I }) => <span style={{ display: 'inline-flex', padding: 7, border: '1px solid var(--line)', borderRadius: 8, background: 'var(--card)', color: 'var(--muted)' }}><I size={14} /></span>;
      const Menu = ({ children, active, sub }) => <K.Tab active={active}><K.Row gap={5}>{children}{sub && <K.Words>{sub}</K.Words>}<ChevronDown size={13} /></K.Row></K.Tab>;
      const Pick = ({ children }) => <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '6px 10px', border: '1px solid var(--line)', borderRadius: 8, background: 'var(--card)', fontSize: 13, fontWeight: 600, color: 'var(--ink)', whiteSpace: 'nowrap' }}>{children}</span>;
      const Line = ({ name, amt, strong, mark, last }) => (
        <K.Row style={{ padding: '8px 0', borderBottom: last ? 'none' : '1px solid var(--line)' }}>
          <K.Words tone="ink" size={13} strong={strong} style={{ flex: 1, paddingLeft: strong ? 0 : 14 }}>{name}</K.Words>
          {mark ? <K.Mark n={3} at="l"><K.Words tone="brand" size={13} strong style={{ textDecoration: 'underline' }}>{amt}</K.Words></K.Mark> : <K.Words tone="ink" size={13} strong={strong}>{amt}</K.Words>}
        </K.Row>
      );
      return (
        <K.Screen module="Accounting" tabs={[<Menu key="d">Dashboard</Menu>, <K.Mark key="r" n={1}><Menu active sub="Income Statement">Reports</Menu></K.Mark>, <Menu key="t">Trackers</Menu>, <Menu key="f">Financing</Menu>, <Menu key="re">Records</Menu>, <Menu key="to">Tools</Menu>]}>
          <K.Card style={{ padding: 10 }}>
            <K.Row gap={6}>
              <Pick>Income Statement <ChevronDown size={13} /></Pick>
              <K.Mark n={2}><Pick><ChevronLeft size={13} /> Year to Date <ChevronRight size={13} /></Pick></K.Mark>
              <Icon icon={MoreHorizontal} />
              <span style={{ flex: 1 }} />
              <K.Mark n={4}><Icon icon={Search} /></K.Mark>
              <K.Mark n={5}><K.Btn primary icon={Download}>Export</K.Btn></K.Mark>
            </K.Row>
          </K.Card>
          <K.Card style={{ marginTop: 10 }}>
            <K.Row style={{ marginBottom: 6 }}>
              <K.Title>Income Statement</K.Title>
              <K.Words style={{ flex: 1 }}>01/01/2026 to 11/30/2026</K.Words>
              <span style={{ display: 'inline-flex', border: '1px solid var(--line)', borderRadius: 8, overflow: 'hidden', fontSize: 12, fontWeight: 600 }}>
                <span style={{ padding: '4px 10px', color: K.BRAND_INK, background: 'var(--mist)' }}>Table</span>
                <span style={{ padding: '4px 10px', color: 'var(--muted)' }}>Flow</span>
              </span>
            </K.Row>
            <Line name="Revenue" amt="" strong />
            <Line name="Storage Rent" amt="412,860.00" mark />
            <Line name="Late Fees" amt="9,240.00" />
            <Line name="Operating Expenses" amt="168,410.00" strong />
            <Line name="Net Operating Income" amt="253,690.00" strong last />
          </K.Card>
        </K.Screen>
      );
    },
  },
  'business-intelligence': {
    legend: [
      'Modules - hide the cards you do not read',
      'Export - the whole board as a CSV file',
      'An alert - click the tile to see who or what is behind it',
      'Find a metric - and All, Critical, Warning or Good beside it',
      'A count - click it for its breakdown; the arrow opens the module',
    ],
    render: () => {
      const Tile = ({ icon: I, module, n, label, tone, word, open }) => (
        <div style={{ flex: 1, minWidth: 0, background: 'var(--card)', border: '1px solid var(--line)', borderRadius: 12, padding: 12 }}>
          <K.Row gap={6}><I size={13} color="var(--muted)" /><K.Words size={12}>{module}</K.Words></K.Row>
          <div style={{ fontSize: 24, fontWeight: 700, color: K.solid(tone), margin: '4px 0 2px' }}>{n}</div>
          <K.Words tone="ink" size={12}>{label}</K.Words>
          <K.Row style={{ marginTop: 8 }}>
            <K.Row gap={5} style={{ flex: 1 }}><span style={{ width: 6, height: 6, borderRadius: '50%', background: K.solid(tone) }} /><K.Words tone={tone} strong size={11}>{word}</K.Words></K.Row>
            <K.Words tone="brand" strong size={12}>{open} ›</K.Words>
          </K.Row>
        </div>
      );
      const Count = ({ label, n, tone, mark, last }) => {
        const v = <K.Words tone={tone || 'ink'} strong size={13}>{n} ›</K.Words>;
        return (
          <K.Row style={{ padding: '7px 0', borderBottom: last ? 'none' : '1px solid var(--line)' }}>
            <K.Row gap={6} style={{ flex: 1 }}>{tone && <span style={{ width: 6, height: 6, borderRadius: '50%', background: K.solid(tone) }} />}<K.Words tone="ink" size={13}>{label}</K.Words></K.Row>
            {mark ? <K.Mark n={5} at="l">{v}</K.Mark> : v}
          </K.Row>
        );
      };
      return (
        <K.Screen module="Insights">
          <K.Row gap={8} style={{ marginBottom: 14 }}>
            <K.Words size={12} style={{ flex: 1, whiteSpace: 'normal' }}>Company-wide numbers from every module, as each module counts them. Updated 9:42 AM, refreshes every 30 seconds.</K.Words>
            <K.Mark n={1}><K.Btn icon={SlidersHorizontal}>Modules</K.Btn></K.Mark>
            <K.Mark n={2}><K.Btn icon={Download}>Export</K.Btn></K.Mark>
            <K.Btn>Refresh</K.Btn>
          </K.Row>
          <K.Title size={15}>Needs Attention</K.Title>
          <K.Words size={12} style={{ display: 'block', margin: '2px 0 10px' }}>2 critical and 1 warning signals across the company.</K.Words>
          <K.Row gap={10} style={{ alignItems: 'stretch' }}>
            <K.Mark n={3} block style={{ flex: 1, minWidth: 0, display: 'flex' }}><Tile icon={Ticket} module="Tickets" n="3" label="SLA Breached" tone="red" word="Critical" open="Review" /></K.Mark>
            <Tile icon={CheckSquare} module="Tasks" n="6" label="Overdue" tone="red" word="Critical" open="Review" />
            <Tile icon={Ticket} module="Tickets" n="2" label="Unassigned" tone="orange" word="Warning" open="Review" />
          </K.Row>
          <K.Row gap={8} style={{ margin: '18px 0 10px' }}>
            <K.Title size={15}>By Module</K.Title>
            <span style={{ flex: 1 }} />
            <K.Mark n={4}><K.SearchBox style={{ flex: 'none', width: 140 }}>Find a metric</K.SearchBox></K.Mark>
            <K.Seg items={['All', 'Critical', 'Warning', 'Good']} active="All" />
          </K.Row>
          <K.Card style={{ width: '58%' }}>
            <K.Row gap={8} style={{ marginBottom: 4 }}>
              <CheckSquare size={15} color="var(--muted)" />
              <K.Col gap={0} style={{ flex: 1 }}><K.Words tone="ink" strong size={13}>Tasks</K.Words><K.Words size={11}>1 signal past alert level</K.Words></K.Col>
              <Download size={14} color="var(--muted)" /><ArrowRight size={14} color="var(--muted)" />
            </K.Row>
            <Count label="Overdue" n="6" tone="red" mark />
            <Count label="Due This Week" n="14" />
            <Count label="Completed (7d)" n="42" />
            <Count label="Open" n="88" last />
          </K.Card>
        </K.Screen>
      );
    },
  },
  'investor-relations-capital-call': {
    legend: [],
    render: () => {
      const St = ({ color, children }) => <K.Row gap={6}><span style={{ width: 6, height: 6, borderRadius: '50%', background: K.solid(color) }} /><K.Words tone={color} strong size={12}>{children}</K.Words></K.Row>;
      const cols = { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) 84px 86px 104px', gap: 12, alignItems: 'center' };
      const head = { fontSize: 12, fontWeight: 700, color: 'var(--muted)' };
      const Alloc = ({ name, amt, mark, last }) => (
        <div style={{ ...cols, padding: '8px 0', borderBottom: last ? 'none' : '1px solid var(--line)' }}>
          <K.Words tone="ink" strong size={12}>{name}</K.Words>
          <K.Words tone="ink" size={12} style={{ textAlign: 'right', display: 'block' }}>{amt}</K.Words>
          <St color="orange">Pending</St>
          <K.Row gap={6} style={{ justifyContent: 'flex-end' }}>
            {mark ? <K.Mark n={4}><K.Btn primary>Mark Paid</K.Btn></K.Mark> : <K.Btn primary>Mark Paid</K.Btn>}
          </K.Row>
        </div>
      );
      return (
        <K.Screen module="Investor Relations" tabs={[<K.Tab key="a">Dashboard</K.Tab>, <K.Tab key="b">Deals</K.Tab>, <K.Tab key="c">Investors</K.Tab>, <K.Tab key="d">Commitments</K.Tab>, <K.Mark key="e" n={1}><K.Tab active>Capital Calls</K.Tab></K.Mark>, <K.Tab key="f">Distributions</K.Tab>, <K.Tab key="g">Capital Accounts</K.Tab>, <K.Tab key="h">Documents</K.Tab>, <K.Tab key="i">Updates</K.Tab>]}>
          <K.Row gap={8} style={{ marginBottom: 12 }}>
            <K.Words style={{ flex: 1 }}>Draft, issue, and collect</K.Words>
            <K.Btn>All Deals <ChevronDown size={13} /></K.Btn>
            <K.Mark n={2}><K.Btn primary>+ New</K.Btn></K.Mark>
          </K.Row>
          <K.Card style={{ padding: 0 }}>
            <K.Row gap={12} style={{ padding: '12px 16px' }}>
              <ChevronDown size={15} color="var(--muted)" />
              <K.Col gap={2} style={{ flex: 1 }}>
                <K.Words tone="ink" strong size={14}>Call 2 - Phase Two Build</K.Words>
                <K.Words size={12}>Call #2 · Vista Storage Partners · Due 12/31/2026</K.Words>
              </K.Col>
              <K.Words size={12} style={{ whiteSpace: 'nowrap' }}><b style={{ color: 'var(--ink)' }}>$0</b> collected of $630,000</K.Words>
              <St color="orange">Draft</St>
            </K.Row>
            <div style={{ borderTop: '1px solid var(--line)', padding: '12px 16px' }}>
              <K.Row gap={10} style={{ marginBottom: 10 }}>
                <K.Mark n={3}><K.Btn primary icon={Send}>Issue Call</K.Btn></K.Mark>
                <K.Words size={12}>3 allocations · $630,000 outstanding</K.Words>
              </K.Row>
              <div style={{ ...cols, padding: '6px 0', borderBottom: '1px solid var(--line)' }}>
                <span style={head}>Investor</span><span style={{ ...head, textAlign: 'right' }}>Amount</span><span style={head}>Status</span><span style={{ ...head, textAlign: 'right' }}>Actions</span>
              </div>
              <Alloc name="Ana Ruiz" amt="$315,000" mark />
              <Alloc name="Ruiz Family Trust" amt="$210,000" />
              <Alloc name="Jordan Lee" amt="$105,000" last />
            </div>
          </K.Card>
        </K.Screen>
      );
    },
  },
  'investor-relations': {
    legend: [
      'Tabs - deals, investors, calls, distributions, statements and documents',
      'Import From Intacct - make a deal and its members from an entity',
      '+ New - add a deal by hand',
      'A deal - click it for its members, portal access and live books',
      'Partner Capital - read live from Intacct, never typed',
    ],
    render: () => {
      const St = ({ color, children }) => <K.Row gap={6}><span style={{ width: 6, height: 6, borderRadius: '50%', background: K.solid(color) }} /><K.Words tone={color} strong size={12}>{children}</K.Words></K.Row>;
      const Stat = ({ label, value, mark }) => {
        const v = <K.Words tone="ink" strong size={13}>{value}</K.Words>;
        return <K.Col gap={2}><K.Words size={11}>{label}</K.Words>{mark ? <K.Mark n={mark} at="r" style={{ alignSelf: 'flex-start' }}>{v}</K.Mark> : v}</K.Col>;
      };
      return (
        <K.Screen module="Investor Relations" tabs={[<K.Tab key="a">Dashboard</K.Tab>, <K.Mark key="b" n={1}><K.Tab active>Deals</K.Tab></K.Mark>, <K.Tab key="c">Investors</K.Tab>, <K.Tab key="d">Commitments</K.Tab>, <K.Tab key="e">Capital Calls</K.Tab>, <K.Tab key="f">Distributions</K.Tab>, <K.Tab key="g">Capital Accounts</K.Tab>, <K.Tab key="h">Documents</K.Tab>, <K.Tab key="i">Updates</K.Tab>]}>
          <K.Row gap={8} style={{ marginBottom: 12 }}>
            <K.Words style={{ flex: 1 }}>Every deal - raise progress, terms, and lifecycle status</K.Words>
            <K.Mark n={2}><K.Btn icon={Download}>Import From Intacct</K.Btn></K.Mark>
            <K.Mark n={3}><K.Btn primary>+ New</K.Btn></K.Mark>
          </K.Row>
          <K.Mark n={4} at="tl" block>
            <K.Card>
              <K.Row style={{ alignItems: 'flex-start' }}>
                <K.Col gap={2} style={{ flex: 1 }}>
                  <K.Words tone="ink" strong size={15}>Vista Storage Partners, LLC</K.Words>
                  <K.Words size={12}>Self Storage · Vista Self Storage</K.Words>
                </K.Col>
                <St color="orange">Raising</St>
              </K.Row>
              <K.Row style={{ marginTop: 12, marginBottom: 5 }}>
                <K.Words size={12} style={{ flex: 1 }}>Committed <b style={{ color: 'var(--ink)' }}>$3,150,000</b></K.Words>
                <K.Words size={12}>Target $4,500,000</K.Words>
              </K.Row>
              <div style={{ height: 4, borderRadius: 2, background: 'var(--line)' }}><div style={{ width: '70%', height: 4, borderRadius: 2, background: K.BRAND }} /></div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '10px 12px', marginTop: 12 }}>
                <Stat label="Target IRR" value="16.0%" />
                <Stat label="Target Multiple" value="1.90x" />
                <Stat label="Pref Return" value="8.0%" />
                <Stat label="Called" value="$1,260,000" />
                <Stat label="Distributed" value="$0" />
                <Stat label="Partner Capital (Intacct)" value="$1,260,000" mark={5} />
              </div>
              <K.Row style={{ borderTop: '1px solid var(--line)', paddingTop: 10, marginTop: 12 }}>
                <K.Words size={12} style={{ flex: 1 }}>Jordan Lee</K.Words>
                <K.Words size={12}>14 investors</K.Words>
              </K.Row>
            </K.Card>
          </K.Mark>
        </K.Screen>
      );
    },
  },
  'marketing-reviews': {
    legend: [],
    render: () => {
      const Pick = ({ children }) => <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '6px 10px', border: '1px solid var(--line)', borderRadius: 8, background: 'var(--card)', fontSize: 13, fontWeight: 600, color: 'var(--ink)', whiteSpace: 'nowrap' }}>{children}</span>;
      const Filter = ({ children, on }) => <span style={{ padding: '5px 10px', borderRadius: 8, fontSize: 12, fontWeight: 600, border: '1px solid ' + (on ? 'var(--ink)' : 'var(--line)'), background: on ? 'var(--ink)' : 'var(--card)', color: on ? 'var(--card)' : 'var(--ink)', whiteSpace: 'nowrap' }}>{children}</span>;
      const Stars = ({ n }) => <K.Row gap={1}>{[1, 2, 3, 4, 5].map((i) => <Star key={i} size={12} fill={i <= n ? '#f5b301' : 'none'} color={i <= n ? '#f5b301' : 'var(--line)'} />)}</K.Row>;
      return (
        <K.Screen module="Marketing" tabs={[<K.Tab key="a">Ad Performance</K.Tab>, <K.Mark key="b" n={1}><K.Tab active>Reputation Management</K.Tab></K.Mark>, <K.Tab key="c">Insights</K.Tab>, <K.Tab key="d">Business Profile</K.Tab>, <K.Tab key="e">Leads</K.Tab>, <K.Tab key="f">Review Bonus</K.Tab>]}>
          <K.Row gap={8} style={{ marginBottom: 14 }}>
            <K.Mark n={2}><Pick><MapPin size={13} />All Properties <ChevronDown size={13} /></Pick></K.Mark>
            <Pick><CalendarDays size={13} />Last 30 Days <ChevronDown size={13} /></Pick>
          </K.Row>
          <div style={{ fontSize: 17, fontWeight: 600, color: 'var(--ink)', marginBottom: 12 }}>4.6 stars from 312 reviews - <span style={{ color: K.solid('red') }}>3 waiting for a reply</span> - 309 replied</div>
          <K.Row gap={6} style={{ borderTop: '1px solid var(--line)', paddingTop: 12 }}>
            <K.Mark n={3}><Filter on>Unreplied 3</Filter></K.Mark><Filter>Replied 309</Filter><Filter>All Reviews 312</Filter>
          </K.Row>
          <div style={{ borderTop: '1px solid var(--line)', marginTop: 12, paddingTop: 14 }}>
            <K.Row gap={12} style={{ alignItems: 'flex-start' }}>
              <K.Avatar initials="AR" size={32} />
              <K.Col gap={4} style={{ flex: 1 }}>
                <K.Row gap={8}><K.Words tone="ink" strong size={13}>Ana Ruiz</K.Words><Stars n={5} /><K.Words tone="gold" strong size={12}>Awaiting Reply</K.Words></K.Row>
                <div style={{ fontSize: 13, color: 'var(--ink)', lineHeight: 1.45 }}>Clean units and the gate code worked the first time. Jordan at the office made move-in easy.</div>
                <K.Words size={12}>Vista Self Storage · 12/19/2026 10:42 AM</K.Words>
              </K.Col>
            </K.Row>
            <div style={{ marginLeft: 72, marginTop: 12 }}>
              <div style={{ border: '1px solid var(--line)', borderRadius: 6, background: 'var(--card)', padding: '8px 10px', fontSize: 13, color: 'var(--ink)', lineHeight: 1.45, marginBottom: 8 }}>Thank you, Ana! We are glad move-in went smoothly - we will pass your kind words on to Jordan.</div>
              <K.Row gap={8}>
                <K.Mark n={5}><K.Btn primary icon={Send}>Post Reply</K.Btn></K.Mark>
                <K.Mark n={4}><K.Btn>Another Wording</K.Btn></K.Mark>
                <K.Words tone="brand" strong size={12}>History</K.Words>
              </K.Row>
            </div>
          </div>
        </K.Screen>
      );
    },
  },
  marketing: {
    legend: [
      'Location - all properties, a location group or one property',
      'Dates - Last 7 Days, Last 30 Days, This Month and more',
      'Set Budget - each property\'s Google Ads budget (editors)',
      'A figure - click it to open that figure\'s own sheet',
      '+ New - a Google Post or a Campaign',
    ],
    render: () => {
      const Pick = ({ children }) => <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '6px 10px', border: '1px solid var(--line)', borderRadius: 8, background: 'var(--card)', fontSize: 13, fontWeight: 600, color: 'var(--ink)', whiteSpace: 'nowrap' }}>{children}</span>;
      const Fig = ({ children }) => <span style={{ borderBottom: '1px dotted var(--muted)' }}>{children}</span>;
      return (
        <K.Screen module="Marketing" tabs={[<K.Tab key="a" active>Ad Performance</K.Tab>, <K.Tab key="b">Reputation Management</K.Tab>, <K.Tab key="c">Insights</K.Tab>, <K.Tab key="d">Business Profile</K.Tab>, <K.Tab key="e">Leads</K.Tab>, <K.Tab key="f">Review Bonus</K.Tab>]}>
          <K.Row gap={8}>
            <K.Mark n={1}><Pick><MapPin size={13} />All Properties <ChevronDown size={13} /></Pick></K.Mark>
            <K.Mark n={2}><Pick><CalendarDays size={13} />Last 30 Days <ChevronDown size={13} /></Pick></K.Mark>
            <span style={{ flex: 1 }} />
            <K.Words tone="brand" strong size={12}>Check Against Google</K.Words>
            <K.Btn icon={MoreHorizontal} />
            <K.Mark n={5}><K.Btn primary>+ New</K.Btn></K.Mark>
          </K.Row>
          <K.Row gap={12} style={{ marginTop: 10, marginBottom: 18 }}>
            <K.Words size={13}>Monthly budget $9,000 - <span style={{ color: K.solid('green') }}>$6,120 spent (68%)</span></K.Words>
            <K.Mark n={3} at="r"><K.Words tone="brand" strong size={13}>Set Budget</K.Words></K.Mark>
          </K.Row>
          <div style={{ fontSize: 18, fontWeight: 600, color: 'var(--ink)', lineHeight: 1.45 }}>
            <Fig>$8,240.50</Fig> spent - <Fig>5,310</Fig> clicks - <Fig>312</Fig> conversions at <K.Mark n={4}><span style={{ display: 'inline-block', paddingTop: 12 }}><Fig>$26.41</Fig></span></K.Mark> each
          </div>
          <div style={{ fontSize: 13, color: 'var(--muted)', marginTop: 4, lineHeight: 1.5 }}>
            188,400 impressions - 2.8% click rate - $1.55 a click. Against 10/23/2026 - 11/21/2026: <span style={{ color: K.solid('green') }}>conversions up 12%</span>, cost a click up 4%.
          </div>
        </K.Screen>
      );
    },
  },
  'underwriting-received': {
    legend: [],
    render: () => (
      <K.Screen module="Vista Self Storage" back="Deals" tabs={[<K.Tab key="a">Summary</K.Tab>, <K.Mark key="b" n={1}><K.Tab active>Received</K.Tab></K.Mark>, <K.Tab key="c">Income</K.Tab>, <K.Tab key="d">Expenses</K.Tab>, <K.Tab key="e">Market</K.Tab>, <K.Tab key="f">Build</K.Tab>, <K.Tab key="g">Capital</K.Tab>, <K.Tab key="h">Returns</K.Tab>, <K.Tab key="i">Logic</K.Tab>, <K.Tab key="j">Scenarios</K.Tab>, <K.Tab key="k">Package</K.Tab>]}>
        <K.Row gap={8} style={{ marginBottom: 8 }}>
          <K.Title size={15}>Packages Received</K.Title>
          <span style={{ flex: 1 }} />
          <K.Btn>From Operations...</K.Btn>
          <K.Mark n={2}><K.Btn primary icon={Upload}>Add a Package</K.Btn></K.Mark>
        </K.Row>
        <K.Words tone="ink" size={13} style={{ display: 'block', marginBottom: 4 }}>1 package received. 1 reading is waiting for you to go through.</K.Words>
        <div style={{ borderTop: '1px solid var(--line)', padding: '12px 0 4px' }}>
          <K.Row><K.Col gap={2} style={{ flex: 1 }}><K.Words tone="ink" strong size={14}>Vista Offering</K.Words><K.Words size={12}>From Jordan Lee - Received 12/15/2026 by Ana Ruiz</K.Words></K.Col><K.Btn quiet icon={MoreHorizontal} /></K.Row>
          <K.Row gap={18} style={{ margin: '8px 0' }}>
            <K.Words tone="brand" strong size={12}><FileText size={13} style={{ verticalAlign: -2, marginRight: 4 }} />Offering Memorandum.pdf</K.Words>
            <K.Words tone="brand" strong size={12}><FileText size={13} style={{ verticalAlign: -2, marginRight: 4 }} />Rent Roll.xlsx</K.Words>
          </K.Row>
          <K.Row gap={40} style={{ alignItems: 'baseline' }}>
            <div style={{ flex: 1, minWidth: 0, fontSize: 13, lineHeight: 1.5, color: 'var(--ink)' }}><b>Read by Rules</b> on 12/15/2026: 9 figures, 6 unit types and 22 income and expense lines. <b>Waiting for you to go through it.</b></div>
            <K.Mark n={3} at="l"><K.Words tone="brand" strong size={13}>Review</K.Words></K.Mark>
          </K.Row>
        </div>
      </K.Screen>
    ),
  },
  underwriting: {
    legend: [
      'Compare - put deals side by side; Library keeps playbooks and sets',
      'More - the Trash, and Remove Demo Deals',
      '+ New - a deal, from a package, a demo or one of our facilities',
      'Stages - narrow the list to one stage',
      'Verdict - where the deal stands against our own rules',
    ],
    render: () => {
      const cols = { display: 'grid', gridTemplateColumns: 'minmax(0, 1.5fr) minmax(0, 0.85fr) minmax(0, 1.3fr)', gap: 14, alignItems: 'center', padding: '10px 0', borderTop: '1px solid var(--line)' };
      const Deal = ({ icon: I, name, kind, price, size, verdict, tone, stage, mark }) => {
        const v = <K.Words tone={tone} strong size={13}>{verdict}</K.Words>;
        return (
          <div style={cols}>
            <K.Row gap={10}><span style={{ display: 'inline-flex', color: 'var(--muted)' }}><I size={20} /></span><K.Col gap={1}><K.Words tone="ink" strong size={13}>{name}</K.Words><K.Words size={11} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{kind}</K.Words></K.Col></K.Row>
            <K.Col gap={1}><K.Words tone="ink" size={13}>{price}</K.Words><K.Words size={11} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{size}</K.Words></K.Col>
            <K.Col gap={1}>{mark ? <K.Mark n={5} at="r" style={{ alignSelf: 'flex-start' }}>{v}</K.Mark> : v}<K.Words size={11}>{stage}</K.Words></K.Col>
          </div>
        );
      };
      return (
        <K.Screen module="Underwriting" tabs={[<K.Tab key="a" active>Deals</K.Tab>, <K.Mark key="b" n={1}><K.Tab>Compare</K.Tab></K.Mark>, <K.Tab key="c">Library</K.Tab>]}
          actions={[<K.Mark key="m" n={2}><K.Btn icon={MoreHorizontal} /></K.Mark>, <K.Mark key="n" n={3}><K.Btn primary>+ New</K.Btn></K.Mark>]}>
          <K.Words tone="ink" size={14} style={{ display: 'block', marginBottom: 12 }}>3 open deals. 1 passes the rules, 1 works at a lower price, 1 does not work. <span style={{ color: K.solid('red') }}>1 date is late</span>.</K.Words>
          <K.Row gap={12} style={{ marginBottom: 6 }}>
            <K.Mark n={4} at="r"><K.Seg items={['All Open', 'Screening', 'LOI Out', 'Under Contract']} active="All Open" /></K.Mark>
          </K.Row>
          <Deal icon={Warehouse} name="Vista Self Storage" kind="Acquisition - Vista, CA" price="$8,400,000" size="62,000 sq ft - 540 units" verdict="Pursue" tone="green" stage="Under Contract - Closing in 12 days" />
          <Deal icon={Warehouse} name="Escondido RV Lot" kind="Ground-Up Development - Escondido" price="$3,100,000" size="$9.6M all in - 310 units" verdict="Pursue at $2,750,000 or Below" tone="gold" stage="LOI Out - Offers Due was 2 days ago" />
          <Deal icon={Warehouse} name="San Marcos Annex" kind="Expansion or Modification - Vista, CA" price="No price yet" size="18,000 sq ft" verdict="Pass" tone="red" stage="Screening - Ana Ruiz 12/18/2026" mark />
        </K.Screen>
      );
    },
  },
  'credential-vault-add': {
    legend: [],
    render: () => (
      <K.Screen>
        <K.Sheet title="Add Login" foot={<><K.Btn>Cancel</K.Btn><K.Mark n={6}><K.Btn primary>Save Login</K.Btn></K.Mark></>}>
          <K.Mark n={2} block>
            <K.Row gap={12}><K.Field label="Name" value="Cubby - Vista" /><K.Field label="Username" value="vista.mgr" /></K.Row>
          </K.Mark>
          <K.Col gap={5}>
            <K.Words tone="ink" strong>Password</K.Words>
            <K.Row gap={8}>
              <span style={{ flex: 1, padding: '7px 10px', border: '1px solid var(--line)', borderRadius: 8, background: 'var(--card)', fontSize: 13, color: 'var(--ink)', letterSpacing: 2 }}>••••••••••••••••••••</span>
              <K.Mark n={3}><K.Btn icon={Shuffle}>Generate</K.Btn></K.Mark>
            </K.Row>
            <K.Words>Strength: <span style={{ color: K.solid('green'), fontWeight: 700 }}>Strong</span></K.Words>
          </K.Col>
          <K.Field n={4} label="Link" value="login.example.com" />
          <K.Mark n={5} block>
            <K.Row gap={12}><K.Field label="Company" value="North County Storage" /><K.Field label="Department" value="Operations" /></K.Row>
          </K.Mark>
          <K.Row gap={6}><ChevronRight size={14} style={{ color: 'var(--muted)' }} /><K.Words tone="ink" strong size={13}>More Options</K.Words></K.Row>
        </K.Sheet>
      </K.Screen>
    ),
  },
  'credential-vault': {
    legend: [
      'Search - finds a login by any word on it; press / to jump here',
      'Department - the list opens on yours; pick another or All Departments',
      'The sentence - click a phrase to see just those; Personal Vault is last',
      'Open - copies the username, opens the site, then Copy Password',
      '+ New - a company login, a personal login or a spreadsheet import',
    ],
    render: () => {
      const site = (letter) => <span style={{ width: 28, height: 28, borderRadius: 8, flexShrink: 0, background: 'var(--mist)', border: '1px solid var(--line)', color: 'var(--ink)', fontSize: 13, fontWeight: 700, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>{letter}</span>;
      const login = (letter, name, user, owner, state, button, last, mark) => (
        <K.Row gap={10} style={{ padding: '9px 0', borderBottom: last ? 'none' : '1px solid var(--line)' }}>
          {site(letter)}
          <K.Col gap={2} style={{ flex: 1 }}><K.Words tone="ink" strong size={13}>{name}</K.Words><K.Words>{user}</K.Words></K.Col>
          <K.Row gap={6} style={{ width: 120 }}><K.Avatar initials={owner.split(' ').map((w) => w[0]).join('')} size={20} /><K.Words tone="ink">{owner}</K.Words></K.Row>
          <span style={{ width: 150 }}>{state && <K.Words tone="red">{state}</K.Words>}</span>
          {mark ? <K.Mark n={4}>{button}</K.Mark> : button}
        </K.Row>
      );
      const phrase = (words, tone) => <span style={{ fontSize: 13, color: tone ? K.solid(tone) : 'var(--ink)', textDecoration: 'underline', textUnderlineOffset: 3, whiteSpace: 'nowrap' }}>{words}</span>;
      return (
        <K.Screen module="Dashboard" tabs={['Home', 'Approvals', 'Notes', 'Links', 'Passwords']} active="Passwords">
          <K.Row gap={8}>
            <K.Mark n={1} style={{ flex: 1 }}><K.SearchBox style={{ width: '100%' }}>Search, or type a department to filter</K.SearchBox></K.Mark>
            <K.Mark n={2}><K.Btn>Operations <ChevronDown size={13} /></K.Btn></K.Mark>
            <K.Mark n={5}><K.Btn primary icon={Plus}>New</K.Btn></K.Mark>
            <K.Btn icon={MoreHorizontal} />
          </K.Row>
          <K.Row gap={8} style={{ marginTop: 14 }}>
            <K.Mark n={3}>
              <K.Row gap={6}>
                {phrase(<><b>12</b> you can open</>)}<K.Words>-</K.Words>{phrase(<><b>1</b> needs attention</>, 'red')}
                <K.Words>-</K.Words><span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 13, color: 'var(--ink)', whiteSpace: 'nowrap' }}><Lock size={13} /><u style={{ textUnderlineOffset: 3 }}>Personal Vault</u><span style={{ width: 14 }} /></span>
              </K.Row>
            </K.Mark>
          </K.Row>
          <K.Row gap={10} style={{ marginTop: 14, paddingBottom: 6, borderBottom: '1px solid var(--line)' }}>
            <span style={{ width: 28 }} /><K.Words style={{ flex: 1 }}>Login</K.Words><K.Words style={{ width: 120 }}>Owner</K.Words><K.Words style={{ width: 150 }}>Status</K.Words><span style={{ width: 70 }} />
          </K.Row>
          {login('C', 'Cubby - Escondido', 'escondido.mgr', 'Ana Ruiz', '', <K.Btn icon={ExternalLink}>Open</K.Btn>, false, true)}
          {login('G', 'Vista Gate Keypad', 'Master code', 'Jordan Lee', '', <K.Btn icon={Copy}>Copy</K.Btn>)}
          {login('S', 'Sage Intacct', 'bo.chen', 'Bo Chen', 'rotation 12 days overdue', <K.Btn icon={ExternalLink}>Open</K.Btn>, true)}
        </K.Screen>
      );
    },
  },
  documents: {
    legend: [
      'Views - Needs Me lists what waits on you; your folders sit under them',
      'Search - by title, person, signer or tag',
      'Where each document stands, in words - click a row to open it beside the list',
      '+ New - a document, a sheet, from a template, or open a file',
      'Send For Signature - opens the Nexus Sign wizard',
    ],
    render: () => {
      const view = (words, n, on) => (
        <K.Row gap={6} style={{ padding: '5px 8px', borderRadius: 7, background: on ? 'var(--mist)' : 'transparent' }}>
          <span style={{ flex: 1, fontSize: 13, fontWeight: on ? 700 : 500, color: on ? K.BRAND_INK : 'var(--ink)', whiteSpace: 'nowrap' }}>{words}</span>
          <K.Words size={12}>{n}</K.Words>
        </K.Row>
      );
      const cell = (w, children, style) => <span style={{ width: w, flexShrink: 0, fontSize: 12, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', ...style }}>{children}</span>;
      const doc = (name, who, state, tone, last) => (
        <K.Row gap={10} style={{ padding: '9px 0', borderBottom: last ? 'none' : '1px solid var(--line)' }}>
          <K.Col gap={2} style={{ width: 175, flexShrink: 0 }}>
            <K.Words tone="ink" strong size={13}>{name}</K.Words>
            <K.Words>{who}</K.Words>
          </K.Col>
          <K.Words tone={tone} strong={tone !== 'muted'}>{state}</K.Words>
        </K.Row>
      );
      return (
        <K.Screen module="Files" tabs={['Browse Files', 'Documents', 'Templates', 'Forms', 'Filing & Sorting', 'Nexus Sign', 'PDF Tools']} active="Documents">
          <K.Row gap={16} style={{ alignItems: 'flex-start' }}>
            <K.Mark n={1} style={{ width: 150, flexShrink: 0 }}>
              <K.Col gap={1} style={{ width: '100%' }}>
                {view('Needs Me', 1, true)}{view('All Documents', 24)}{view('My Drafts', 2)}{view('Shared With Me', 3)}{view('Out For Signature', 4)}{view('Signed', 15)}
                <K.Group>Folders</K.Group>
                {view('Leases', 9)}
              </K.Col>
            </K.Mark>
            <K.Col gap={10} style={{ flex: 1 }}>
              <K.Mark n={2} block><K.SearchBox style={{ width: '100%' }}>Search by title, person, signer or tag</K.SearchBox></K.Mark>
              <K.Row gap={8} style={{ justifyContent: 'flex-end' }}>
                <K.Mark n={5}><K.Btn>Send For Signature</K.Btn></K.Mark>
                <K.Mark n={4}><K.Btn primary icon={Plus}>New</K.Btn></K.Mark>
              </K.Row>
              <K.Col gap={0}>
                <K.Row gap={10} style={{ paddingBottom: 6, borderBottom: '1px solid var(--line)' }}>
                  {cell(175, 'Name', { color: 'var(--muted)', fontWeight: 600 })}{cell(120, 'Status', { color: 'var(--muted)', fontWeight: 600 })}
                </K.Row>
                <K.Mark n={3} block>{doc('Storage Lease - Unit B12', 'Ana Ruiz', 'Your Signature Needed', 'gold')}</K.Mark>
                {doc('Gate Repair Agreement', 'Jordan Lee', 'Out For Signature - 1 of 2', 'blue')}
                {doc('Offer Letter - Bo Chen', 'Bo Chen', 'Signed', 'green')}
                {doc('Vista Opening Checklist', 'Bo Chen', 'Draft', 'muted', true)}
              </K.Col>
            </K.Col>
          </K.Row>
        </K.Screen>
      );
    },
  },
  'files-upload': {
    legend: [],
    render: () => {
      const folder = (words, depth, on) => (
        <K.Row gap={6} style={{ padding: '4px 6px', paddingLeft: 6 + depth * 14, borderRadius: 6, background: on ? 'var(--mist)' : 'transparent' }}>
          <Folder size={14} style={{ color: on ? K.BRAND_INK : 'var(--muted)', flexShrink: 0 }} />
          <span style={{ fontSize: 13, fontWeight: on ? 700 : 500, color: on ? K.BRAND_INK : 'var(--ink)', whiteSpace: 'nowrap' }}>{words}</span>
        </K.Row>
      );
      return (
        <K.Screen module="Files" tabs={['Browse Files', 'Documents', 'Templates', 'Forms', 'Filing & Sorting', 'Nexus Sign', 'PDF Tools']} active="Browse Files">
          <K.Row gap={16} style={{ alignItems: 'flex-start' }}>
            <K.Col gap={1} style={{ width: 140, flexShrink: 0 }}>
              <K.Group>All files</K.Group>
              {folder('Shared', 0)}{folder('Operations', 1)}
              <K.Mark n={1} block>{folder('Vista', 2, true)}</K.Mark>
              {folder('Escondido', 2)}
            </K.Col>
            <K.Col gap={10} style={{ flex: 1 }}>
              <K.Row gap={10}><K.Title size={18}>Vista</K.Title><K.Words>4 items</K.Words></K.Row>
              <K.Row gap={6}>
                <K.Mark n={2}><K.Btn primary icon={FolderPlus}>Create <ChevronDown size={13} /></K.Btn></K.Mark>
                <K.Btn icon={Upload} /><K.Btn icon={Download} />
              </K.Row>
              <K.Col gap={0} style={{ border: '1px solid var(--line)', borderRadius: 10, background: 'var(--card)', padding: '4px 12px', width: 170 }}>
                <K.Row gap={8} style={{ padding: '6px 0', borderBottom: '1px solid var(--line)' }}><FolderPlus size={14} style={{ color: 'var(--muted)' }} /><K.Words tone="ink" size={13}>Folder</K.Words></K.Row>
                <K.Row gap={8} style={{ padding: '6px 0' }}><Upload size={14} style={{ color: 'var(--muted)' }} /><K.Words tone="ink" size={13} strong>Upload files</K.Words></K.Row>
              </K.Col>
              <K.Mark n={3} block>
                <K.Row gap={8} style={{ padding: '12px 14px', border: '1.5px dashed var(--line)', borderRadius: 10, flexWrap: 'wrap', rowGap: 2 }}>
                  <Upload size={16} style={{ color: 'var(--muted)' }} />
                  <K.Words tone="ink" strong size={13}>Upload to this folder</K.Words>
                  <K.Words size={13}>- drop files, click to choose, or press Ctrl+V to paste.</K.Words>
                </K.Row>
              </K.Mark>
            </K.Col>
          </K.Row>
        </K.Screen>
      );
    },
  },
  files: {
    legend: [
      'The folder tree - your bookmarks first, then every folder you can open in Egnyte',
      'Search this folder - press Enter to search',
      'Click a file to preview it; the arrow keys step through the folder',
      'More actions - rename, move, copy, a link, Open In PDF Tools and more',
      'Create - a new folder or Upload files',
    ],
    render: () => {
      const folder = (words, depth, on) => (
        <K.Row gap={6} style={{ padding: '4px 6px', paddingLeft: 6 + depth * 14, borderRadius: 6, background: on ? 'var(--mist)' : 'transparent' }}>
          <Folder size={14} style={{ color: on ? K.BRAND_INK : 'var(--muted)', flexShrink: 0 }} />
          <span style={{ fontSize: 13, fontWeight: on ? 700 : 500, color: on ? K.BRAND_INK : 'var(--ink)', whiteSpace: 'nowrap' }}>{words}</span>
        </K.Row>
      );
      const file = (Icon, name, when, size, last, markName, markMenu) => {
        const words = <span style={{ fontSize: 13, fontWeight: Icon === Folder ? 600 : 500, color: 'var(--ink)', whiteSpace: 'nowrap' }}>{name}</span>;
        const menu = <MoreVertical size={16} style={{ color: 'var(--muted)' }} />;
        return (
          <K.Row gap={10} style={{ padding: '8px 0', borderBottom: last ? 'none' : '1px solid var(--line)' }}>
            <K.Row gap={8} style={{ flex: 1 }}><Icon size={16} style={{ color: 'var(--muted)', flexShrink: 0 }} />{markName ? <K.Mark n={3}><span style={{ paddingRight: 16 }}>{words}</span></K.Mark> : words}</K.Row>
            <K.Words style={{ width: 82 }}>{when}</K.Words>
            <K.Words style={{ width: 50, textAlign: 'right' }}>{size}</K.Words>
            {markMenu ? <K.Mark n={4} at="l">{menu}</K.Mark> : menu}
          </K.Row>
        );
      };
      return (
        <K.Screen module="Files" tabs={['Browse Files', 'Documents', 'Templates', 'Forms', 'Filing & Sorting', 'Nexus Sign', 'PDF Tools']} active="Browse Files">
          <K.Row gap={16} style={{ alignItems: 'flex-start' }}>
            <K.Mark n={1} style={{ width: 140, flexShrink: 0 }}>
              <K.Col gap={1} style={{ width: '100%' }}>
                <K.Group>Bookmarks</K.Group>
                {folder('Leases', 0)}
                <K.Group>All files</K.Group>
                {folder('Shared', 0)}{folder('Operations', 1)}{folder('Vista', 2, true)}
              </K.Col>
            </K.Mark>
            <K.Col gap={10} style={{ flex: 1 }}>
              <K.Words size={12}>All files &rsaquo; Shared &rsaquo; Operations &rsaquo; Vista</K.Words>
              <K.Row gap={10}>
                <K.Title size={18}>Vista</K.Title><K.Words>4 items</K.Words>
                <K.Mark n={2} style={{ flex: 1, marginLeft: 8 }}><K.SearchBox style={{ width: '100%' }}>Search in Vista</K.SearchBox></K.Mark>
              </K.Row>
              <K.Row gap={6}>
                <K.Mark n={5}><K.Btn primary icon={FolderPlus}>Create <ChevronDown size={13} /></K.Btn></K.Mark>
                <K.Btn icon={Upload} /><K.Btn icon={Download} />
              </K.Row>
              <K.Col gap={0}>
                <K.Row gap={10} style={{ paddingBottom: 6, borderBottom: '1px solid var(--line)' }}>
                  <K.Words style={{ flex: 1 }}>Name</K.Words><K.Words style={{ width: 82 }}>Modified</K.Words><K.Words style={{ width: 50, textAlign: 'right' }}>Size</K.Words><span style={{ width: 16 }} />
                </K.Row>
                {file(Folder, 'Gate', '12/10/2026', '', false, false, true)}
                {file(FileText, 'Lease - Unit B12.pdf', '12/18/2026', '240 KB', false, true)}
                {file(FileText, 'Rate Survey.xlsx', '12/15/2026', '38 KB')}
                {file(FileText, 'Site Walk Photo.jpg', '12/14/2026', '1.2 MB', true)}
              </K.Col>
            </K.Col>
          </K.Row>
        </K.Screen>
      );
    },
  },
  'forms-fill': {
    legend: [],
    render: () => {
      const chip = (Icon, words) => <K.Btn icon={Icon}>{words}</K.Btn>;
      const q = (label, children, hint) => (
        <K.Col gap={6} style={{ paddingBottom: 12, borderBottom: '1px solid var(--line)' }}>
          <K.Words tone="ink" strong size={13}>{label}</K.Words>
          {children}
          {hint && <K.Words size={12}>{hint}</K.Words>}
        </K.Col>
      );
      const yes = (words, on) => <span style={{ fontSize: 13, fontWeight: 600, padding: '6px 18px', borderRadius: 8, border: `1px solid ${on ? K.BRAND : 'var(--line)'}`, background: on ? K.BRAND : 'var(--card)', color: on ? '#fff' : 'var(--ink)' }}>{words}</span>;
      return (
        <K.Screen>
          <K.Sheet title="Daily Site Walk" foot={<><K.Btn>Cancel</K.Btn><K.Mark n={6}><K.Btn primary>Send</K.Btn></K.Mark></>}>
            {q('Is the front gate working?', <K.Mark n={2} style={{ alignSelf: 'flex-start' }}><K.Row gap={6}>{yes('Yes', true)}{yes('No')}</K.Row></K.Mark>)}
            {q('Photo of the gate', <K.Mark n={3} style={{ alignSelf: 'flex-start' }}><K.Row gap={8}>{chip(Camera, 'Take a Photo')}{chip(Upload, 'Upload')}</K.Row></K.Mark>, 'Take or upload photos, or press Ctrl+V to paste a screenshot.')}
            {q('Where are you?', <K.Mark n={4} style={{ alignSelf: 'flex-start' }}>{chip(MapPin, 'Stamp My Location')}</K.Mark>)}
            {q('Your signature', <K.Mark n={5} style={{ alignSelf: 'flex-start' }}>{chip(PenTool, 'Sign')}</K.Mark>)}
          </K.Sheet>
        </K.Screen>
      );
    },
  },
  forms: {
    legend: [
      'Templates and Entries - the forms, and what crews sent in',
      'Each form says where it stands - only a published form can be filled',
      'Build - its questions, who fills it, Preview and Publish',
      '+ New - start a new form',
    ],
    render: () => {
      const cell = (w, children, style) => <span style={{ width: w, flexShrink: 0, fontSize: 12, color: 'var(--muted)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', ...style }}>{children}</span>;
      const seg = (words, on) => <span style={{ fontSize: 13, fontWeight: 600, padding: '4px 10px', borderRadius: 7, whiteSpace: 'nowrap', background: on ? 'var(--card)' : 'transparent', color: on ? K.BRAND_INK : 'var(--muted)', boxShadow: on ? '0 1px 3px rgba(29,33,57,.08)' : 'none' }}>{words}</span>;
      const form = (name, kind, state, tone, who, last, mark) => (
        <K.Row gap={10} style={{ padding: '9px 0', borderBottom: last ? 'none' : '1px solid var(--line)' }}>
          <K.Col gap={2} style={{ width: 150, flexShrink: 0 }}><K.Words tone="ink" strong size={13}>{name}</K.Words><K.Words>{kind}</K.Words></K.Col>
          <span style={{ width: 140, flexShrink: 0 }}>{mark ? <K.Mark n={2}><K.Words tone={tone} strong style={{ paddingRight: 16 }}>{state}</K.Words></K.Mark> : <K.Words tone={tone} strong={tone !== 'muted'}>{state}</K.Words>}</span>
          {cell(150, who)}
          <span style={{ marginLeft: 'auto' }}>{mark ? <K.Mark n={3}><K.Btn>Build</K.Btn></K.Mark> : <K.Btn>Build</K.Btn>}</span>
        </K.Row>
      );
      return (
        <K.Screen module="Files" tabs={['Browse Files', 'Documents', 'Templates', 'Forms', 'Filing & Sorting', 'Nexus Sign', 'PDF Tools']} active="Forms">
          <K.Row gap={8}>
            <K.Mark n={1}><span style={{ display: 'inline-flex', gap: 2, padding: 3, border: '1px solid var(--line)', borderRadius: 10, background: 'var(--mist)' }}>{seg('Templates', true)}{seg('Entries')}</span></K.Mark>
            <K.SearchBox>Search forms</K.SearchBox>
            <K.Btn>All Categories <ChevronDown size={13} /></K.Btn>
            <K.Mark n={4}><K.Btn primary icon={Plus}>New</K.Btn></K.Mark>
          </K.Row>
          <K.Col gap={0} style={{ marginTop: 14 }}>
            <K.Row gap={10} style={{ paddingBottom: 6, borderBottom: '1px solid var(--line)' }}>
              {cell(150, 'Form', { fontWeight: 600 })}{cell(140, 'Status', { fontWeight: 600 })}{cell(150, 'Who Fills It', { fontWeight: 600 })}
            </K.Row>
            {form('Daily Site Walk', 'Inspection', 'Published', 'green', 'Site - Vista', false, true)}
            {form('Vehicle Check', 'Vehicle Check', 'Unpublished Changes', 'gold', 'Operations Department')}
            {form('Incident Report', 'Incident Report', 'Published', 'green', 'Everyone at the Company')}
            {form('Opening Checklist', 'Checklist', 'Draft', 'muted', 'One Work Site', true)}
          </K.Col>
        </K.Screen>
      );
    },
  },
  'tickets-raise': {
    legend: [],
    render: () => {
      const tile = (Icon, name, on) => (
        <span style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '9px 10px', borderRadius: 10, background: 'var(--card)', border: `1px solid ${on ? K.BRAND : 'var(--line)'}`, boxShadow: on ? `inset 0 0 0 1px ${K.BRAND}` : 'none', fontSize: 13, fontWeight: 600, color: 'var(--ink)', whiteSpace: 'nowrap' }}>
          <Icon size={16} style={{ color: on ? K.BRAND_INK : 'var(--muted)', flexShrink: 0 }} />{name}
        </span>
      );
      const tool = (Icon, words) => <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 13, fontWeight: 600, color: 'var(--ink)', whiteSpace: 'nowrap' }}><Icon size={14} />{words}</span>;
      return (
        <K.Screen>
          <K.Sheet title="Create a Ticket" foot={<><K.Btn>Cancel</K.Btn><K.Mark n={5}><K.Btn primary icon={Send}>Create Ticket</K.Btn></K.Mark></>}>
            <K.Row gap={8}><K.Words tone="brand" strong>1</K.Words><K.Words tone="ink" strong size={14}>What Is Wrong</K.Words></K.Row>
            <K.Col gap={6}>
              <K.Row gap={6}><K.Words tone="ink" strong>Which Team Can Help?</K.Words><K.Num n={2} /></K.Row>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                {tile(Monitor, 'IT', true)}{tile(Users, 'Human Resources')}{tile(Wrench, 'Construction & Maintenance')}{tile(Calculator, 'Accounting')}
              </div>
            </K.Col>
            <K.Field n={3} label="What Do You Need Help With?" value="Microsoft (Outlook, Teams, OneDrive)" />
            <div>
              <K.Col gap={10}>
                <K.Field n={4} label="Title" value="Outlook will not open on my laptop" />
                <K.Col gap={5}>
                  <K.Words tone="ink" strong>What Is Happening?</K.Words>
                  <span style={{ padding: '8px 10px', minHeight: 44, border: '1px solid var(--line)', borderRadius: 8, background: 'var(--card)', fontSize: 13, color: 'var(--ink)' }}>It closes as soon as it opens, since this morning.</span>
                  <K.Row gap={14} style={{ flexWrap: 'wrap', rowGap: 4 }}>
                    {tool(Video, 'Record Screen')}{tool(Paperclip, 'Attach File')}{tool(MousePointerClick, 'Point At It')}
                    <K.Words>or press Ctrl+V to paste a screenshot</K.Words>
                  </K.Row>
                </K.Col>
              </K.Col>
            </div>
          </K.Sheet>
        </K.Screen>
      );
    },
  },
  'tickets-reply': {
    legend: [],
    render: () => {
      const mode = (words, on) => (
        <span style={{ fontSize: 13, fontWeight: 600, padding: '4px 10px', borderRadius: 7, whiteSpace: 'nowrap', color: on ? 'var(--ink)' : 'var(--muted)', background: on ? 'var(--mist)' : 'transparent', border: `1px solid ${on ? 'var(--line)' : 'transparent'}` }}>{words}</span>
      );
      const icon = (Icon) => <Icon size={16} style={{ color: 'var(--muted)', flexShrink: 0 }} />;
      return (
        <K.Screen>
          <K.Sheet title="Laptop will not charge">
            <K.Row gap={10} style={{ alignItems: 'flex-start', paddingBottom: 12, borderBottom: '1px solid var(--line)' }}>
              <K.Avatar initials="AR" />
              <K.Col gap={3}>
                <K.Row gap={6}><K.Words tone="ink" strong size={13}>Ana Ruiz</K.Words><K.Words>2 hours ago</K.Words></K.Row>
                <span style={{ fontSize: 13, color: 'var(--ink)' }}>It stopped charging after the update. I tried two outlets.</span>
              </K.Col>
            </K.Row>
            <div style={{ border: '1px solid var(--line)', borderRadius: 10, padding: 12 }}>
              <K.Row gap={4}>
                <K.Mark n={1}>{mode('Reply', true)}</K.Mark>
                {mode('Internal Note')}
                <K.Mark n={4}>{mode('Resolve')}</K.Mark>
                <K.Words style={{ marginLeft: 14 }}>To <b style={{ color: 'var(--ink)' }}>Ana Ruiz</b></K.Words>
              </K.Row>
              <K.Mark n={2} block style={{ marginTop: 10 }}>
                <div style={{ fontSize: 13, color: 'var(--ink)', minHeight: 48, padding: '4px 28px 4px 0' }}>Thanks, Ana. Can you try the charger from the front desk and tell me if it lights up?</div>
              </K.Mark>
              <K.Row gap={14} style={{ marginTop: 8 }}>
                {icon(Paperclip)}{icon(Type)}{icon(Mic)}
                <MessageSquareText size={16} style={{ color: 'var(--muted)', flexShrink: 0 }} />
                <span style={{ flex: 1 }} />
                <K.Mark n={3}>
                  <K.Row gap={8}><K.Btn>Send and Wait</K.Btn><K.Btn primary>Send <span style={{ fontSize: 11, opacity: 0.8 }}>Ctrl ↵</span></K.Btn></K.Row>
                </K.Mark>
              </K.Row>
            </div>
          </K.Sheet>
        </K.Screen>
      );
    },
  },
  'asset-management-preventive': {
    legend: [],
    render: () => {
      const sub = (t, active) => <span style={{ fontSize: 13, fontWeight: 600, paddingBottom: 6, whiteSpace: 'nowrap', color: active ? K.BRAND_INK : 'var(--muted)', borderBottom: `2px solid ${active ? K.BRAND : 'transparent'}` }}>{t}</span>;
      return (
        <K.Screen module="Asset Management" back="Properties" tabs={['Overview', <K.Mark key="m" n={1}><K.Tab active>Maintenance</K.Tab></K.Mark>, 'Records', 'Activity']}>
          <K.Col gap={12}>
            <K.Col gap={2}>
              <K.Title>Vista Self Storage</K.Title>
              <K.Words>1450 Poinsettia Ave, Vista, CA 92081</K.Words>
            </K.Col>
            <K.Row gap={18} style={{ borderBottom: '1px solid var(--line)', flexWrap: 'wrap', alignItems: 'flex-end' }}>
              {sub('Log')}{sub('Open Tickets 2')}{sub('Closed Tickets')}{sub('Needs Action')}
              <K.Mark n={2} at="r">{sub('Preventive', true)}</K.Mark>
            </K.Row>
            <K.Row gap={8} style={{ flexWrap: 'wrap', rowGap: 10 }}>
              <K.Words style={{ flex: '1 1 100%' }}>Preventive tickets are filed by the schedules below.</K.Words>
              <span style={{ flex: 1 }} />
              <K.Btn icon={QrCode}>Print Tags</K.Btn>
              <K.Mark n={3}><K.Btn primary icon={Plus}>New Schedule</K.Btn></K.Mark>
            </K.Row>
            <K.Sheet title="New Preventive Schedule" foot={<><K.Btn>Cancel</K.Btn><K.Mark n={5}><K.Btn primary>Save Schedule</K.Btn></K.Mark></>}>
              <K.Field label="Name" value="HVAC Filter Change" />
              <K.Col gap={5}>
                <K.Words tone="ink" strong>How It Repeats</K.Words>
                <K.Mark n={4} style={{ alignSelf: 'flex-start' }}>
                  <K.Row gap={2} style={{ padding: 3, borderRadius: 9, background: 'var(--mist)' }}>
                    {['Fixed Dates', 'After Each Completion', 'By Meter'].map((m, i) => <span key={m} style={{ padding: '4px 10px', borderRadius: 7, fontSize: 13, fontWeight: 600, whiteSpace: 'nowrap', background: i === 0 ? 'var(--card)' : 'transparent', color: i === 0 ? K.BRAND_INK : 'var(--muted)' }}>{m}</span>)}
                  </K.Row>
                </K.Mark>
                <K.Words>Due on set dates, whether or not the last one is done.</K.Words>
              </K.Col>
              <K.Row gap={12}>
                <K.Field label="Every" value="3 Months" />
                <K.Field label="First Due" value="01/04/2027" />
              </K.Row>
              <K.Field label="Team" value="Facilities Maintenance" />
            </K.Sheet>
          </K.Col>
        </K.Screen>
      );
    },
  },
  'asset-management': {
    legend: [
      'The view - All Properties, My Properties, Missing Key Details or your own',
      '+ New - add a property, vehicle or heavy equipment, or import many',
      'Search - type a phrase like "self storage in CA" to filter',
      'List, Gallery or Map - how the register is shown',
      'A property - click it to open its record',
    ],
    render: () => {
      const count = (label, n, tone) => <K.Tab key={label}>{label} <span style={{ color: tone ? K.solid(tone) : 'var(--muted)', fontWeight: 600 }}>{n}</span></K.Tab>;
      const COLS = [92, 100, 86];
      const row = (name, sub, cells, mark, last) => {
        const title = <K.Words tone="ink" size={13} strong>{name}</K.Words>;
        return (
          <K.Row gap={10} style={{ padding: '9px 0', borderBottom: last ? 'none' : '1px solid var(--line)' }}>
            <K.Col gap={2} style={{ flex: 1 }}>
              {mark ? <K.Row gap={6}>{title}<K.Num n={5} /></K.Row> : title}
              <K.Words>{sub}</K.Words>
            </K.Col>
            {cells.map((c, i) => <K.Words key={i} tone="ink" style={{ display: 'inline-block', width: COLS[i] }}>{c}</K.Words>)}
          </K.Row>
        );
      };
      return (
        <K.Screen module="Asset Management" tabs={['Overview', <K.Tab key="p" active>Properties</K.Tab>, 'Fleet', count('Maintenance', 3), count('Dates', 2, 'red'), 'Activity']}>
          <K.Col gap={10}>
            <K.Row gap={8}>
              <K.Mark n={1} at="r"><K.Row gap={4}><K.Title>All Properties</K.Title><ChevronDown size={15} style={{ color: 'var(--muted)' }} /></K.Row></K.Mark>
              <span style={{ marginLeft: 'auto' }} />
              <K.Mark n={2}><K.Btn primary icon={Plus}>New</K.Btn></K.Mark>
              <K.Btn icon={MoreHorizontal} />
            </K.Row>
            <K.Col gap={3}>
              <span style={{ fontSize: 13, color: 'var(--ink)' }}>23 properties in 3 states - 131 acres and 664,000 rentable square feet.</span>
              <K.Row gap={6}><K.Words tone="red" strong>2 dates passed</K.Words><K.Words>·</K.Words><K.Words tone="ink">1 with no asset manager</K.Words><K.Words>·</K.Words><K.Words tone="brand" strong>Review</K.Words></K.Row>
            </K.Col>
            <K.Row gap={8}>
              <K.Mark n={3} style={{ flex: 1, minWidth: 0 }}><K.SearchBox>Search or filter - try &quot;self storage in CA&quot;</K.SearchBox></K.Mark>
              <K.Btn icon={SlidersHorizontal}>Filters</K.Btn>
              <K.Mark n={4}>
                <K.Row gap={2} style={{ padding: 3, borderRadius: 9, background: 'var(--mist)' }}>
                  {['List', 'Gallery', 'Map'].map((m) => <span key={m} style={{ padding: '4px 9px', borderRadius: 7, fontSize: 13, fontWeight: 600, background: m === 'List' ? 'var(--card)' : 'transparent', color: m === 'List' ? K.BRAND_INK : 'var(--muted)' }}>{m}</span>)}
                </K.Row>
              </K.Mark>
            </K.Row>
            <K.Card style={{ paddingTop: 6, paddingBottom: 6 }}>
              <K.Row gap={10} style={{ padding: '6px 0', borderBottom: '1px solid var(--line)' }}>
                <K.Words strong style={{ flex: 1 }}>Property</K.Words>
                {['Type', 'Stage', 'Asset Manager'].map((h, i) => <K.Words key={h} strong style={{ display: 'inline-block', width: COLS[i] }}>{h}</K.Words>)}
              </K.Row>
              {row('Vista Self Storage', 'Vista, CA · 2 parcels', ['Self Storage', 'Stabilized', 'Ana Ruiz'], true)}
              {row('Escondido RV & Boat', 'Escondido, CA', ['RV & Boat', 'Construction', 'Jordan Lee'])}
              {row('San Marcos Flex Park', 'San Marcos, CA', ['Flex Industrial', 'Stabilized', 'Maya Chen'], false, true)}
            </K.Card>
          </K.Col>
        </K.Screen>
      );
    },
  },
  'construction-daily-log': {
    legend: [],
    render: () => {
      const tile = (Icon, label) => (
        <K.Col gap={4} style={{ alignItems: 'center', justifyContent: 'center', width: 76, height: 62, border: '1px solid var(--line)', borderRadius: 10, background: 'var(--card)' }}>
          <Icon size={18} style={{ color: 'var(--ink)' }} />
          <K.Words tone="ink" strong>{label}</K.Words>
        </K.Col>
      );
      return (
        <K.Screen module="Construction" tabs={['Project Dashboard', <K.Tab key="s" active>Site Activity</K.Tab>]}
          actions={<K.Mark n={2}><K.Btn primary icon={Plus}>Start Today&apos;s Log</K.Btn></K.Mark>}>
          <K.Col gap={14}>
            <K.Row gap={10}>
              <K.Words strong>Jobsite</K.Words>
              <K.Mark n={1}>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, padding: '6px 10px', border: '1px solid var(--line)', borderRadius: 8, background: 'var(--card)', fontSize: 13, color: 'var(--ink)', whiteSpace: 'nowrap' }}>Vista Self Storage Expansion <ChevronDown size={14} style={{ color: 'var(--muted)' }} /></span>
              </K.Mark>
              <K.Words>Framing · 42% complete</K.Words>
            </K.Row>
            <K.Sheet title="Daily Log" foot={<><K.Words style={{ marginRight: 'auto' }}>2 attached</K.Words><K.Btn>Save &amp; Close</K.Btn><K.Mark n={5}><K.Btn primary icon={Send}>Submit</K.Btn></K.Mark></>}>
              <K.Words style={{ marginTop: -8 }}>Vista Self Storage Expansion · 12/22/2026</K.Words>
              <K.Row gap={10}>
                <K.Mark n={3}>{tile(Camera, 'Photo')}</K.Mark>
                {tile(Video, 'Video')}
                {tile(Mic, 'Voice')}
                {tile(Paperclip, 'File')}
              </K.Row>
              <K.Mark n={4} block>
                <K.Row gap={12}>
                  <K.Field label="Crew Size" value="6" />
                  <K.Field label="Hours Worked" value="48" />
                </K.Row>
              </K.Mark>
              <K.Col gap={4}>
                <K.Words tone="ink" strong>Subs On Site</K.Words>
                <K.Words tone="ink" size={13}>Coastal Framing - 4 people, 32 hours</K.Words>
              </K.Col>
              <K.Field label="Sign With Your Name" value="Jordan Lee" />
            </K.Sheet>
          </K.Col>
        </K.Screen>
      );
    },
  },
  construction: {
    legend: [
      'Project Dashboard - every job you are on; Site Activity holds the daily logs',
      'Cards or Table - the table adds inspections and, for money viewers, cost',
      '+ New - start a job (managers)',
      'A job - click it for its schedule, punch list, field, changes and money',
      'Health - On Track, At Risk, Late or Complete, and why',
    ],
    render: () => {
      const job = (name, kind, where, pct, health, tone, facts, marks) => (
        <K.Col gap={5} style={{ padding: '12px 0', borderTop: '1px solid var(--line)' }}>
          <K.Row gap={10}>
            <Folder size={16} style={{ color: 'var(--muted)', flexShrink: 0 }} />
            <K.Words tone="ink" size={13} strong>{name}</K.Words>
            <K.Words>{kind}</K.Words>
            <K.Words tone="ink" size={13} strong style={{ marginLeft: 'auto' }}>{pct}%</K.Words>
            {marks ? <K.Mark n={4}><ChevronRight size={15} style={{ color: 'var(--muted)' }} /></K.Mark> : <ChevronRight size={15} style={{ color: 'var(--muted)' }} />}
          </K.Row>
          <K.Words style={{ paddingLeft: 26 }}>{where}</K.Words>
          <div style={{ marginLeft: 26, height: 5, borderRadius: 3, background: 'var(--mist)', overflow: 'hidden' }}><div style={{ width: `${pct}%`, height: '100%', background: K.solid('orange') }} /></div>
          <div style={{ paddingLeft: 26, fontSize: 12, color: 'var(--muted)', lineHeight: 1.5 }}>
            {marks ? <K.Mark n={5} at="l"><K.Words tone={tone} strong>{health}</K.Words></K.Mark> : <K.Words tone={tone} strong>{health}</K.Words>} {facts}
          </div>
        </K.Col>
      );
      return (
        <K.Screen module="Construction" tabs={[<K.Mark key="p" n={1}><K.Tab active>Project Dashboard</K.Tab></K.Mark>, 'Site Activity']}>
          <K.Card>
            <K.Row gap={10} style={{ alignItems: 'flex-start', marginBottom: 10 }}>
              <K.Col gap={2} style={{ flex: 1 }}>
                <K.Title>Jobs</K.Title>
                <span style={{ fontSize: 12, color: 'var(--muted)' }}>Late and at-risk jobs first. Open one for its schedule, punch list, crew and weather.</span>
              </K.Col>
              <K.Mark n={2}>
                <K.Row gap={2} style={{ padding: 3, borderRadius: 9, background: 'var(--mist)' }}>
                  <span style={{ padding: '4px 10px', borderRadius: 7, fontSize: 13, fontWeight: 600, background: 'var(--card)', color: K.BRAND_INK }}>Cards</span>
                  <span style={{ padding: '4px 10px', fontSize: 13, fontWeight: 600, color: 'var(--muted)' }}>Table</span>
                </K.Row>
              </K.Mark>
              <K.Mark n={3}><K.Btn primary icon={Plus}>New</K.Btn></K.Mark>
            </K.Row>
            {job('Vista Self Storage Expansion', 'Framing', '1450 Poinsettia Ave, Vista · 6 crew · Target 03/15/2027', 42, 'At Risk', 'gold',
              '· Target moved 1 time (Rain delays) · Roof Dry-In in 5 days (12/27/2026) · Last log today', true)}
            {job('Escondido Gate Repair', 'Work Order · Repair', '2210 Mission Rd, Escondido · 2 crew · Target 01/08/2027', 80, 'On Track', 'green',
              '· Final Walkthrough in 9 days (12/31/2026) · Last log yesterday')}
          </K.Card>
        </K.Screen>
      );
    },
  },
  'item-management-borrow': {
    legend: [],
    render: () => {
      const tile = (name, meta, foot) => (
        <K.Col gap={4} style={{ flex: 1 }}>
          <div style={{ height: 52, borderRadius: 8, background: 'var(--mist)', border: '1px solid var(--line)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}><Package size={18} style={{ color: 'var(--muted)' }} /></div>
          <K.Words tone="ink" size={13} strong style={{ marginTop: 4 }}>{name}</K.Words>
          <K.Words style={{ paddingBottom: 6, borderBottom: '1px solid var(--line)' }}>{meta}</K.Words>
          <div style={{ marginTop: 4 }}>{foot}</div>
        </K.Col>
      );
      const box = (children) => (
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, padding: '6px 10px', border: '1px solid var(--line)', borderRadius: 8, background: 'var(--card)', fontSize: 13, color: 'var(--ink)', whiteSpace: 'nowrap' }}>{children}</span>
      );
      return (
        <K.Screen module="Item Management" tabs={['Overview', <K.Mark key="b" n={1}><K.Tab active>Borrow</K.Tab></K.Mark>]}>
          <K.Col gap={12}>
            <K.Row gap={8}>
              <K.SearchBox>Search by name, make, model or serial…</K.SearchBox>
              {box(<>All Types (12) <ChevronDown size={14} style={{ color: 'var(--muted)' }} /></>)}
            </K.Row>
            <K.Words>8 free now - 12 items</K.Words>
            <K.Row gap={14} style={{ alignItems: 'flex-start' }}>
              {tile('Pressure Washer #2', 'Generac · Vista', <K.Mark n={2}><K.Btn primary icon={Plus}>Add</K.Btn></K.Mark>)}
              {tile('DeWalt Drill Kit', 'DeWalt DCK240 · Escondido', <K.Btn icon={Check}>In Cart</K.Btn>)}
              {tile('Ford F-150 #3', 'Ford F-150 · Vista', <K.Row gap={6} style={{ padding: '6px 0' }}><K.Words tone="orange" strong>In Use</K.Words><K.Words>Back 12/30/2026</K.Words></K.Row>)}
            </K.Row>
            <K.Row gap={10} style={{ borderTop: '1px solid var(--line)', paddingTop: 10 }}>
              <ShoppingCart size={16} style={{ color: 'var(--muted)', flexShrink: 0 }} />
              <K.Col gap={2} style={{ flex: 1 }}>
                <K.Words tone="ink" size={13} strong>1 item in your cart</K.Words>
                <K.Words>DeWalt Drill Kit</K.Words>
              </K.Col>
              <K.Mark n={3}><K.Btn primary>Review and Request <ChevronRight size={14} /></K.Btn></K.Mark>
            </K.Row>
            <K.Sheet title="Your Cart" foot={<><K.Btn>Keep Browsing</K.Btn><K.Mark n={5}><K.Btn primary icon={CheckCircle}>Request 1 Item</K.Btn></K.Mark></>}>
              <K.Col gap={2}>
                <K.Words tone="ink" strong>Return Dates</K.Words>
                <K.Row gap={10} style={{ padding: '6px 0', borderBottom: '1px solid var(--line)' }}>
                  <K.Col gap={2} style={{ flex: 1 }}>
                    <K.Words tone="ink" size={13} strong>DeWalt Drill Kit</K.Words>
                    <K.Words>Power Tools · Escondido · up to 01/05/2027</K.Words>
                  </K.Col>
                  <K.Mark n={4}>{box(<>12/30/2026 <CalendarDays size={14} style={{ color: 'var(--muted)' }} /></>)}</K.Mark>
                </K.Row>
              </K.Col>
              <K.Col gap={5}>
                <K.Words tone="ink" strong>Who Is It For?</K.Words>
                <K.Row gap={4} style={{ padding: 3, borderRadius: 9, background: 'var(--mist)', alignSelf: 'flex-start' }}>
                  <span style={{ padding: '4px 14px', borderRadius: 7, fontSize: 13, fontWeight: 600, background: 'var(--card)', color: K.BRAND_INK }}>Myself</span>
                  <span style={{ padding: '4px 14px', fontSize: 13, fontWeight: 600, color: 'var(--muted)' }}>Someone Else</span>
                </K.Row>
              </K.Col>
              <K.Field label="Who Approves It?" value="Ana Ruiz" />
              <K.Field label="Why Do You Need It?" value="Pressure washing the Vista site this week" />
            </K.Sheet>
          </K.Col>
        </K.Screen>
      );
    },
  },
  'operations-past-due': {
    legend: [],
    render: () => {
      const menu = (label, pick) => <K.Tab active={!!pick}>{label}{pick && <span style={{ color: 'var(--muted)', fontWeight: 500 }}> {pick}</span>} <ChevronDown size={13} style={{ verticalAlign: -2 }} /></K.Tab>;
      const bars = [['0-30 Days', 70, '$9,140'], ['31-60 Days', 44, '$5,610'], ['61-90 Days', 26, '$3,020'], ['91-120 Days', 14, '$1,480'], ['120+ Days', 9, '$960']];
      const tenant = (unit, name, amt, oldest, last, mark) => (
        <K.Row gap={12} style={{ padding: '9px 0', borderBottom: last ? 'none' : '1px solid var(--line)' }}>
          <K.Words tone="ink" size={13} strong style={{ display: 'inline-block', width: 52 }}>{unit}</K.Words>
          <span style={{ flex: 1 }}>{mark ? <K.Mark n={3} at="r"><K.Words tone="brand" size={13} strong>{name}</K.Words></K.Mark> : <K.Words tone="brand" size={13} strong>{name}</K.Words>}</span>
          <K.Words tone="ink" size={13} style={{ display: 'inline-block', width: 70, textAlign: 'right' }}>{amt}</K.Words>
          <K.Words tone="ink" style={{ display: 'inline-block', width: 74 }}>{oldest}</K.Words>
          <K.Words tone="brand">Open in Cubby</K.Words>
        </K.Row>
      );
      return (
        <K.Screen module="Operations" tabs={[<span key="d">{menu('Dashboard')}</span>, <K.Mark key="f" n={1}>{menu('Facilities', 'Collections')}</K.Mark>, <span key="r">{menu('Revenue Management')}</span>, <span key="p">{menu('Reports')}</span>]}>
          <K.Col gap={12}>
            <K.Card>
              <K.Title>Past Due by Age</K.Title>
              <K.Words style={{ display: 'block' }}>Days past due. Select a bar to list its tenants.</K.Words>
              <K.Row gap={14} style={{ alignItems: 'flex-end', height: 120, marginTop: 14 }}>
                {bars.map(([label, h, amt], i) => {
                  const bar = (
                    <K.Col gap={4} style={{ alignItems: 'center', width: 76 }}>
                      <K.Words>{amt}</K.Words>
                      <div style={{ display: 'inline-block', width: 40, height: h, borderRadius: '4px 4px 0 0', background: K.BRAND, opacity: 0.35 + i * 0.16 }} />
                    </K.Col>
                  );
                  return <div key={label}>{i === 1 ? <K.Mark n={2}>{bar}</K.Mark> : bar}</div>;
                })}
              </K.Row>
              <K.Row gap={14} style={{ borderTop: '1px solid var(--line)', paddingTop: 6 }}>
                {bars.map(([label]) => <K.Words key={label} style={{ display: 'inline-block', width: 76, textAlign: 'center' }}>{label}</K.Words>)}
              </K.Row>
            </K.Card>
            <K.Card>
              <K.Row gap={8} style={{ alignItems: 'flex-start' }}>
                <K.Col gap={2} style={{ flex: 1 }}>
                  <K.Title>Tenants Past Due</K.Title>
                  <K.Words>Largest balance first. Select a name to open the tenant in Cubby.</K.Words>
                </K.Col>
                <K.Words tone="ink">31-60 Days - 2 of 14 &times;</K.Words>
              </K.Row>
              <div style={{ marginTop: 8 }}>
                {tenant('B-114', 'Maria Lopez', '$412.00', '31-60 Days', false, true)}
                {tenant('C-027', 'Kevin Park', '$268.50', '31-60 Days', true)}
              </div>
            </K.Card>
          </K.Col>
        </K.Screen>
      );
    },
  },
  operations: {
    legend: [
      'The menus - Dashboard, Facilities, Revenue Management and Reports',
      'Properties - every property, a group of them, or just one',
      'Period - the dates for move-ins, collections and failed payments',
      'Find a unit or tenant - searches every facility at once',
      'Needs Attention - click a row to open the list behind it',
    ],
    render: () => {
      const menu = (label, pick) => <K.Tab active={!!pick}>{label}{pick && <span style={{ color: 'var(--muted)', fontWeight: 500 }}> {pick}</span>} <ChevronDown size={13} style={{ verticalAlign: -2 }} /></K.Tab>;
      const box = (children) => (
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, padding: '6px 10px', border: '1px solid var(--line)', borderRadius: 8, background: 'var(--card)', fontSize: 13, color: 'var(--ink)', whiteSpace: 'nowrap' }}>{children}<ChevronDown size={14} style={{ color: 'var(--muted)' }} /></span>
      );
      const attn = (fac, text, mark) => (
        <K.Row gap={10} style={{ padding: '8px 0', borderBottom: '1px solid var(--line)' }}>
          <K.Words tone="ink" size={13} strong style={{ display: 'inline-block', width: 84 }}>{fac}</K.Words>
          {mark ? <K.Mark n={5} at="r"><K.Words tone="ink" size={13}>{text}</K.Words></K.Mark> : <K.Words tone="ink" size={13}>{text}</K.Words>}
        </K.Row>
      );
      return (
        <K.Screen module="Operations" tabs={[<K.Mark key="d" n={1}>{menu('Dashboard', 'Overview')}</K.Mark>, <span key="f">{menu('Facilities')}</span>, <span key="r">{menu('Revenue Management')}</span>, <span key="p">{menu('Reports')}</span>]}>
          <K.Col gap={12}>
            <K.Row gap={10} style={{ flexWrap: 'wrap', rowGap: 12 }}>
              <K.Mark n={2}>{box('All Properties (9)')}</K.Mark>
              <K.Mark n={3}>{box('This Month')}</K.Mark>
              <K.Mark n={4} style={{ flex: 1, minWidth: 150 }}><K.SearchBox>Find a unit or tenant</K.SearchBox></K.Mark>
              <K.Words>Synced 2:15 PM</K.Words>
              <RefreshCw size={14} style={{ color: 'var(--muted)' }} />
            </K.Row>
            <div>
              <K.Words tone="ink" size={15} strong style={{ display: 'block' }}>91.4% full, $412K a month in rent, $18.2K past due.</K.Words>
              <K.Words style={{ display: 'block', marginTop: 4 }}>212 vacant - 64 off market - 41 tenants owe - 68% on autopay - 52 moved in and 38 out this month</K.Words>
            </div>
            <K.Card>
              <K.Title>Needs Attention</K.Title>
              <K.Words style={{ display: 'block', marginBottom: 4 }}>Most pressing facility first</K.Words>
              {attn('Vista', '$4,820 past due - 12% of a month\'s rent - 6 overdue tasks', true)}
              {attn('Escondido', '3 units need an overlock - 2 overdue tasks')}
              <K.Row gap={10} style={{ padding: '8px 0' }}>
                <K.Words tone="ink" size={13} strong style={{ display: 'inline-block', width: 84 }}>San Marcos</K.Words>
                <K.Words tone="ink" size={13}>2 new leads have waited 2+ days</K.Words>
              </K.Row>
            </K.Card>
          </K.Col>
        </K.Screen>
      );
    },
  },
  'workflows-build': {
    legend: [],
    render: () => {
      const card = (title, edit, children) => (
        <K.Card>
          <K.Row gap={8} style={{ marginBottom: 8 }}>
            <K.Words tone="ink" size={13} strong style={{ flex: 1 }}>{title}</K.Words>
            {edit}
          </K.Row>
          {children}
        </K.Card>
      );
      const step = (text, last, Icon = Zap) => (
        <K.Row gap={10} style={{ padding: '8px 0', borderBottom: last ? 'none' : '1px solid var(--line)' }}>
          <Icon size={15} style={{ color: K.BRAND_INK, flexShrink: 0 }} />
          <K.Words tone="ink" size={13}>{text}</K.Words>
        </K.Row>
      );
      return (
        <K.Screen module="Workflows" tabs={['Overview', <K.Mark key="w" n={1}><K.Tab active>Workflows</K.Tab></K.Mark>, 'Automations', 'Runs', 'Templates', 'Catalog']}>
          <K.Col gap={12}>
            <K.Row gap={10} style={{ flexWrap: 'wrap', rowGap: 10 }}>
              <K.Mark n={2}><span style={{ padding: '6px 10px', border: '1px solid var(--line)', borderRadius: 8, background: 'var(--card)', fontSize: 15, fontWeight: 700, color: 'var(--ink)', whiteSpace: 'nowrap' }}>Time Off Heads-Up</span></K.Mark>
              <K.Words strong>Draft</K.Words>
              <K.Row gap={2} style={{ padding: 3, borderRadius: 9, background: 'var(--mist)' }}>
                <span style={{ padding: '4px 10px', fontSize: 13, fontWeight: 600, color: 'var(--muted)' }}>Canvas</span>
                <span style={{ padding: '4px 10px', borderRadius: 7, fontSize: 13, fontWeight: 600, background: 'var(--card)', color: K.BRAND_INK }}>Recipe</span>
              </K.Row>
              <K.Row gap={8} style={{ marginLeft: 'auto' }}>
                <K.Btn>Save Draft</K.Btn>
                <K.Mark n={5}><K.Btn>Test</K.Btn></K.Mark>
                <K.Mark n={6}><K.Btn primary>Publish</K.Btn></K.Mark>
              </K.Row>
            </K.Row>
            {card('When', <K.Mark n={3}><K.Btn>Edit</K.Btn></K.Mark>,
              <K.Words tone="ink" size={13}>When time off is decided, only when Status changed to Approved</K.Words>)}
            {card('Only If', <K.Btn>Edit</K.Btn>, <K.Words tone="ink" size={13}>Only if Type is Vacation</K.Words>)}
            {card('Do', null, <>
              {step('Send A Notification to their manager: \'Time off approved\'')}
              {step('Wait 1 day', false, Hourglass)}
              {step('Send An Email to the person: \'Enjoy your time off\'', true)}
              <K.Mark n={4} style={{ marginTop: 10 }}>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '6px 12px', borderRadius: 8, border: '1px dashed var(--line)', fontSize: 13, fontWeight: 600, color: K.BRAND_INK }}><Plus size={14} />Add Step</span>
              </K.Mark>
            </>)}
          </K.Col>
        </K.Screen>
      );
    },
  },
  workflows: {
    legend: [
      'Workflows - every workflow you can see, with its trigger and status',
      'Mine, My Company or Every Company - whose workflows to list',
      '+ New - start a blank workflow in the builder',
      'Status - Draft, Active, Paused, Needs Attention or Archived',
      'Pause - stop one workflow for now; Resume brings it back',
    ],
    render: () => {
      const chip = (t, on) => <span key={t} style={{ padding: '5px 11px', borderRadius: 8, fontSize: 13, fontWeight: 600, whiteSpace: 'nowrap', border: `1px solid ${on ? K.BRAND : 'var(--line)'}`, color: on ? K.BRAND_INK : 'var(--muted)', background: 'var(--card)' }}>{t}</span>;
      const icon = (I) => <span style={{ display: 'inline-flex', padding: 6, borderRadius: 7, border: '1px solid var(--line)', background: 'var(--card)', color: 'var(--ink)' }}><I size={14} /></span>;
      const GRID = { display: 'grid', gridTemplateColumns: '1fr 76px 200px', alignItems: 'center', gap: 10 };
      const wf = (name, trigger, status, color, first, mark, last) => (
        <div style={{ ...GRID, padding: '10px 0', borderBottom: last ? 'none' : '1px solid var(--line)' }}>
          <K.Col gap={2}><K.Words tone="ink" size={13} strong>{name}</K.Words><K.Words>{trigger}</K.Words></K.Col>
          <span>{mark ? <K.Mark n={4} at="r"><K.Words strong style={{ color }}>{status}</K.Words></K.Mark> : <K.Words strong style={{ color }}>{status}</K.Words>}</span>
          <K.Row gap={4} style={{ justifyContent: 'flex-end' }}>
            {first && (mark ? <K.Mark n={5}>{icon(first)}</K.Mark> : icon(first))}
            {icon(Copy)}{icon(Archive)}
            <span style={{ padding: '5px 9px', borderRadius: 7, border: '1px solid var(--line)', fontSize: 12, fontWeight: 600, color: K.solid('red'), background: 'var(--card)' }}>Delete</span>
          </K.Row>
        </div>
      );
      return (
        <K.Screen module="Workflows" tabs={['Overview', <K.Mark key="w" n={1}><K.Tab active>Workflows</K.Tab></K.Mark>, 'Automations', 'Runs', 'Templates', 'Catalog']}>
          <K.Col gap={12}>
            <K.Row gap={8}>
              <K.Mark n={2}><K.Row gap={6}>{chip('Mine', true)}{chip('My Company')}{chip('Every Company')}</K.Row></K.Mark>
              <K.SearchBox>Search workflows</K.SearchBox>
              <K.Mark n={3}><K.Btn primary icon={Plus}>New</K.Btn></K.Mark>
            </K.Row>
            <K.Card style={{ paddingTop: 4, paddingBottom: 4 }}>
              <div style={{ ...GRID, padding: '8px 0', borderBottom: '1px solid var(--line)' }}>
                <K.Words strong>Name</K.Words><K.Words strong>Status</K.Words><span />
              </div>
              {wf('Time Off Heads-Up', 'When time off is decided', 'Active', '#16a34a', Pause, true)}
              {wf('Daily Log Follow-Up', 'When daily log is submitted', 'Paused', '#d97706', Play)}
              {wf('New Hire Checklist', 'When person is hired', 'Draft', '#64748b', null, false, true)}
            </K.Card>
          </K.Col>
        </K.Screen>
      );
    },
  },
  'approvals-bulk': {
    legend: [],
    render: () => {
      const tick = (on) => <span style={{ width: 14, height: 14, borderRadius: 3, flexShrink: 0, border: `1.5px solid ${on ? K.BRAND : 'var(--muted)'}`, background: on ? K.BRAND : 'transparent', color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>{on && <Check size={11} />}</span>;
      const row = (on, init, title, who, last, mark) => (
        <K.Row gap={10} style={{ padding: '9px 0', borderBottom: last ? 'none' : '1px solid var(--line)' }}>
          {mark ? <K.Mark n={mark} at="r" style={{ marginRight: 28 }}>{tick(on)}</K.Mark> : <span style={{ display: 'inline-flex', marginRight: 28 }}>{tick(on)}</span>}
          <K.Avatar initials={init} />
          <K.Col gap={1} style={{ flex: 1 }}><K.Words tone="ink" size={13} strong>{title}</K.Words><K.Words>{who}</K.Words></K.Col>
          <K.Btn>Review</K.Btn><K.Btn primary>Approve</K.Btn>
        </K.Row>
      );
      return (
        <K.Screen>
          <K.Card>
            <K.Row gap={10} style={{ paddingBottom: 8, borderBottom: '1px solid var(--line)' }}>
              <span style={{ display: 'inline-flex', marginRight: 28 }}>{tick(false)}</span>
              <K.Words style={{ flex: 1 }}>2 selected</K.Words>
              <K.Mark n={2}><K.Btn primary>Approve Selected (2)</K.Btn></K.Mark>
            </K.Row>
            <K.Col gap={0}>
              {row(true, 'JL', 'Time Off - Vacation', 'Jordan Lee - from 12/28/2026', false, 1)}
              {row(true, 'AR', 'Time Sheet Fix', 'Ana Ruiz - 12/18/2026', true)}
            </K.Col>
          </K.Card>
          <K.Row style={{ justifyContent: 'center', marginTop: 14 }}>
            <K.Mark n={3}>
              <K.Row gap={14} style={{ padding: '9px 14px', borderRadius: 10, background: 'var(--ink)' }}>
                <K.Words size={13} style={{ color: 'var(--card)' }}>Approved 2 Requests</K.Words>
                <K.Words size={13} strong style={{ color: 'var(--card)', textDecoration: 'underline' }}>Undo</K.Words>
              </K.Row>
            </K.Mark>
          </K.Row>
        </K.Screen>
      );
    },
  },
  approvals: {
    legend: [
      'Waiting and History - and one sentence; click a phrase to narrow the list',
      'By Kind - show one kind of request (HR also sees departments and companies)',
      'Search, Priority and Customize - group and sort the list your way',
      'A request - click its title to read it; decide with the buttons at the end',
      'Approve Selected - tick simple requests and approve them together',
    ],
    render: () => {
      const rail = (t, n, on) => <K.Row key={t} style={{ justifyContent: 'space-between', padding: '4px 8px', borderRadius: 6, background: on ? 'var(--mist)' : 'transparent' }}><K.Words tone={on ? 'brand' : 'ink'} size={12} strong={on}>{t}</K.Words><K.Words size={12}>{n}</K.Words></K.Row>;
      const req = (init, name, title, detail, last, mark) => {
        const end = <K.Row gap={6}><K.Btn primary>Approve</K.Btn><K.Btn>Reject</K.Btn></K.Row>;
        const what = (
          <K.Col gap={1}>
            <K.Words tone="ink" size={13} strong>{title} &rsaquo;</K.Words>
            <K.Words>{name} - {detail}</K.Words>
          </K.Col>
        );
        return (
          <K.Row gap={10} style={{ padding: '9px 0', borderBottom: last ? 'none' : '1px solid var(--line)' }}>
            <span style={{ width: 13, height: 13, border: '1.5px solid var(--muted)', borderRadius: 3, flexShrink: 0 }} />
            <K.Avatar initials={init} />
            <div style={{ flex: 1, minWidth: 0 }}>{mark ? <K.Mark n={mark} at="r">{what}</K.Mark> : what}</div>
            {end}
          </K.Row>
        );
      };
      return (
        <K.Screen module="Dashboard" tabs={['Home', 'Approvals', 'Notes', 'Links']} active="Approvals">
          <K.Row gap={14} style={{ paddingBottom: 10, borderBottom: '1px solid var(--line)', flexWrap: 'wrap', rowGap: 6 }}>
            <K.Seg items={['Waiting 4', 'History']} active="Waiting 4" />
            <K.Mark n={1}><K.Words size={13} style={{ paddingRight: 16 }}><b style={{ color: K.BRAND_INK }}>4 waiting on you</b> - <b style={{ color: 'var(--ink)' }}>1</b> urgent - <b style={{ color: 'var(--ink)' }}>2</b> over 3 days - <b style={{ color: 'var(--ink)' }}>9</b> decided this week</K.Words></K.Mark>
          </K.Row>
          <K.Row gap={14} style={{ alignItems: 'flex-start', paddingTop: 12 }}>
            <K.Mark n={2} style={{ flexShrink: 0 }}>
              <K.Col gap={2} style={{ width: 120 }}>
                <K.Words size={11} style={{ padding: '0 8px 4px' }}>By Kind</K.Words>
                {rail('All', 4, true)}{rail('Time Off', 2)}{rail('Money', 1)}{rail('Signatures', 1)}
              </K.Col>
            </K.Mark>
            <K.Col gap={8} style={{ flex: 1 }}>
              <K.Mark n={3} block>
                <K.Row gap={8}>
                  <K.SearchBox>Search by name...</K.SearchBox>
                  <K.Btn>Priority: All</K.Btn>
                  <K.Btn icon={SlidersHorizontal}>Customize</K.Btn>
                </K.Row>
              </K.Mark>
              <K.Mark n={5} block>
                <K.Row gap={10} style={{ padding: '6px 0', borderBottom: '1px solid var(--line)' }}>
                  <span style={{ width: 13, height: 13, border: '1.5px solid var(--muted)', borderRadius: 3 }} />
                  <K.Words style={{ flex: 1 }}>Select requests to approve them together.</K.Words>
                  <K.Btn primary>Approve Selected</K.Btn>
                </K.Row>
              </K.Mark>
              <K.Words tone="ink" size={12} strong>Time Off <span style={{ color: 'var(--muted)' }}>2</span></K.Words>
              {req('JL', 'Jordan Lee', 'Time Off - Vacation', 'waiting 4 days', false, 4)}
              {req('AR', 'Ana Ruiz', 'Time Off - Sick', 'waiting 1 hour', true)}
            </K.Col>
          </K.Row>
        </K.Screen>
      );
    },
  },
  briefing: {
    legend: [
      'A section - click its heading to show or hide it',
      'Your Time Sheet - its one button opens it on that period',
      'A task row - Comment, React, Toggle Completion or Open, right here',
      'A request to decide - Approve or Reject without leaving the page',
      'Refresh - reads the briefing again',
    ],
    render: () => {
      const link = (t) => <K.Words key={t} tone="brand" size={12} strong>{t}</K.Words>;
      const mod = (t, n) => <K.Row gap={5} style={{ padding: '12px 0 4px' }}><K.Words tone="ink" size={13} strong>{t}</K.Words><K.Words size={13}>({n})</K.Words></K.Row>;
      const line = (title, detail, end, last) => (
        <K.Row gap={12} style={{ padding: '9px 0', borderBottom: last ? 'none' : '1px solid var(--line)', alignItems: 'flex-start' }}>
          <K.Col gap={2} style={{ flex: 1 }}>
            <K.Words tone="ink" size={13} strong style={{ whiteSpace: 'normal' }}>{title}</K.Words>
            <K.Words style={{ whiteSpace: 'normal' }}>{detail}</K.Words>
          </K.Col>
          {end}
        </K.Row>
      );
      return (
        <K.Screen>
          <K.Row style={{ alignItems: 'flex-start', marginBottom: 10 }}>
            <K.Col gap={3} style={{ flex: 1 }}>
              <K.Title size={18}>Good Morning, Ana.</K.Title>
              <K.Words style={{ whiteSpace: 'normal' }}>Everything since your last briefing (12/21/2026 7:00 AM), kept up to date.</K.Words>
            </K.Col>
            <K.Mark n={5}><K.Btn icon={RefreshCw}>Refresh</K.Btn></K.Mark>
          </K.Row>
          <K.Row gap={8} style={{ paddingBottom: 8, borderBottom: '1px solid var(--line)' }}>
            <K.Mark n={1} at="r"><K.Row gap={8}>
              <ChevronDown size={16} style={{ color: 'var(--muted)' }} />
              <K.Title>Action Required</K.Title>
              <K.Words size={13}>(3)</K.Words>
            </K.Row></K.Mark>
            <K.Words tone="brand" size={13} strong style={{ marginLeft: 'auto' }}>Hide</K.Words>
          </K.Row>
          {mod('Time Sheet', 1)}
          {line('Submit Your Time Sheet', '12/06/2026 - 12/19/2026 - 78h 30m worked', <K.Mark n={2} at="l"><K.Btn primary>Review and Submit</K.Btn></K.Mark>, true)}
          {mod('Tasks', 1)}
          {line('Order a new gate keypad', 'Due 12/22/2026 - Vista', <K.Mark n={3} at="l"><K.Row gap={10}>{['Comment', 'React', 'Toggle Completion', 'Open'].map(link)}</K.Row></K.Mark>, true)}
          {mod('Time Off', 1)}
          {line("Approve: Jordan Lee's Time Off (Vacation)", '12/28/2026 - 12/30/2026', <K.Mark n={4} at="l"><K.Row gap={6}><K.Btn primary>Approve</K.Btn><K.Btn danger>Reject</K.Btn></K.Row></K.Mark>, true)}
        </K.Screen>
      );
    },
  },
  'dashboard-customize': {
    legend: [],
    render: () => {
      const row = (label, hint, Icon, on) => (
        <K.Row gap={10} style={{ padding: '7px 10px' }}>
          <span style={{ width: 16, display: 'flex', justifyContent: 'center', color: 'var(--muted)' }}>{Icon ? <Icon size={15} /> : <span style={{ width: 12, height: 12, borderRadius: '50%', border: `1.5px solid ${on ? K.BRAND : 'var(--muted)'}`, background: on ? K.BRAND : 'transparent' }} />}</span>
          <K.Col gap={0}><K.Words tone="ink" size={13} strong>{label}</K.Words>{hint && <K.Words size={11}>{hint}</K.Words>}</K.Col>
        </K.Row>
      );
      return (
        <K.Screen module="Dashboard" tabs={['Home', 'Approvals', 'Notes', 'Links']} active="Home">
          <K.Row gap={18} style={{ alignItems: 'flex-start' }}>
            <K.Col gap={8} style={{ alignItems: 'flex-end', flex: 1 }}>
              <K.Mark n={1}><K.Btn icon={SlidersHorizontal}>Customize</K.Btn></K.Mark>
              <div style={{ width: 236, flexShrink: 0, background: 'var(--card)', border: '1px solid var(--line)', borderRadius: 12, boxShadow: '0 10px 28px rgba(15,23,42,.12)', padding: 6 }}>
                <K.Mark n={2} block>{row('Edit Layout', 'Add, move and resize widgets', LayoutDashboard)}</K.Mark>
                <div style={{ height: 1, background: 'var(--line)', margin: '4px 6px' }} />
                <K.Words size={11} style={{ display: 'block', padding: '4px 10px' }}>Views</K.Words>
                {row('Home', 'The standard dashboard', null, true)}
                {row('Site Managers', 'Operations - shared view', null)}
                {row('New View...', '', Plus)}
              </div>
            </K.Col>
            <K.Col gap={8} style={{ width: 210, flexShrink: 0, paddingTop: 50 }}>
              <K.Words tone="ink" strong>While you edit the layout</K.Words>
              <K.Row gap={14} style={{ flexWrap: 'wrap', rowGap: 16, paddingTop: 6 }}>
                <K.Mark n={3}><K.Btn icon={Plus}>Add Widget</K.Btn></K.Mark>
                <K.Mark n={4}><K.Btn icon={Sparkles}>Auto-Fit</K.Btn></K.Mark>
                <K.Mark n={5} style={{ marginRight: 6 }}><K.Btn primary>Save</K.Btn></K.Mark>
                <K.Btn>Done</K.Btn>
              </K.Row>
              <div style={{ fontSize: 12, color: 'var(--muted)', lineHeight: 1.5, marginTop: 4 }}>Drag a widget to move it; drag its corner to resize it.</div>
            </K.Col>
          </K.Row>
        </K.Screen>
      );
    },
  },
  'dashboard-my-work': {
    legend: [],
    render: () => {
      const mark = (Icon) => <span style={{ width: 28, height: 28, borderRadius: 7, flexShrink: 0, background: 'var(--mist)', color: K.BRAND_INK, display: 'flex', alignItems: 'center', justifyContent: 'center' }}><Icon size={15} /></span>;
      const done = <span style={{ width: 32, height: 32, borderRadius: 8, border: '1px solid var(--line)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--muted)', flexShrink: 0 }}><Check size={15} /></span>;
      const head = (label, n) => <K.Row gap={6} style={{ padding: '10px 0 2px' }}><K.Words tone="ink" size={12} strong>{label}</K.Words><K.Words strong>{n}</K.Words></K.Row>;
      return (
        <K.Screen>
          <K.Card>
            <K.Row style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
              <K.Col gap={2}><K.Title>My Work</K.Title><K.Words>4 Waiting on You</K.Words></K.Col>
              <K.Mark n={3} at="l"><K.Words tone="brand" size={13} strong style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>View All <ArrowRight size={13} /></K.Words></K.Mark>
            </K.Row>
            <K.Row gap={6} style={{ marginTop: 10 }}>
              <K.Mark n={1} at="r" style={{ marginRight: 32 }}><K.Words tone="ink" size={12} strong style={{ textDecoration: 'underline', textUnderlineOffset: 3 }}>Tasks 2</K.Words></K.Mark>
              <K.Words>&middot;</K.Words><K.Words size={12}>Tickets 1</K.Words>
              <K.Words>&middot;</K.Words><K.Words size={12}>Time Sheet 1</K.Words>
              <K.Words>&middot;</K.Words><K.Words size={12}>Show All</K.Words>
            </K.Row>
            {head('Overdue', 1)}
            <K.Item lead={mark(CheckSquare)} title="Call past-due tenants - B123" meta="Escondido - Due 12/18/2026"
              end={<K.Row gap={10}><K.Words tone="red" strong>4 days overdue</K.Words><K.Mark n={2}>{done}</K.Mark></K.Row>} />
            {head('Today', 2)}
            <K.Item lead={mark(CheckSquare)} title="Order a new gate keypad" meta="Vista - Due 12/22/2026"
              end={<K.Row gap={10}><K.Words>In Progress</K.Words>{done}</K.Row>} />
            <K.Item lead={mark(Ticket)} title="#1042 Gate code not working" meta="Vista - Due 12/22/2026" end={<K.Words>Your Move</K.Words>} last />
          </K.Card>
        </K.Screen>
      );
    },
  },
  'getting-started-quick-actions': {
    legend: [],
    render: () => {
      const tile = (label, Icon) => (
        <K.Col key={label} gap={6} style={{ alignItems: 'center', flex: 1 }}>
          <span style={{ width: 44, height: 44, borderRadius: 12, background: 'var(--mist)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--ink)' }}><Icon size={20} /></span>
          <K.Words tone="ink" size={12}>{label}</K.Words>
        </K.Col>
      );
      const group = (name, Icon, hint) => (
        <K.Row key={name} gap={10} style={{ padding: '8px 10px' }}>
          <Icon size={15} style={{ color: 'var(--muted)', flexShrink: 0 }} />
          <K.Words tone="ink" size={13} strong style={{ width: 58, flexShrink: 0 }}>{name}</K.Words>
          <K.Words style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>{hint}</K.Words>
          <ChevronRight size={15} style={{ color: 'var(--muted)', flexShrink: 0 }} />
        </K.Row>
      );
      return (
        <K.Screen>
          <K.Col gap={8} style={{ alignItems: 'flex-end' }}>
            <K.Row gap={14}>
              <K.SearchBox style={{ width: 170, flex: 'none' }}>Search Nexus</K.SearchBox>
              <K.Mark n={1} style={{ marginRight: 10 }}><span style={{ padding: '12px 10px 6px 6px', display: 'inline-flex' }}><Zap size={20} fill={K.solid('green')} style={{ color: K.solid('green') }} /></span></K.Mark>
              <Bell size={18} style={{ color: 'var(--ink)' }} />
              <CircleHelp size={18} style={{ color: 'var(--ink)' }} />
              <K.Avatar initials="AR" />
            </K.Row>
            <div style={{ width: 340, background: 'var(--card)', border: '1px solid var(--line)', borderRadius: 12, boxShadow: '0 10px 28px rgba(15,23,42,.12)', padding: 6 }}>
              <K.Words style={{ display: 'block', padding: '6px 10px 4px' }}>Quick Actions</K.Words>
              <K.Mark n={2} block>
                <K.Row gap={4} style={{ padding: '4px 2px 8px', alignItems: 'flex-start' }}>
                  {tile('New Task', CheckSquare)}
                  {tile('New Ticket', Ticket)}
                  {tile('New Note', NotebookPen)}
                  {tile('New Board', PenTool)}
                </K.Row>
              </K.Mark>
              <div style={{ height: 1, background: 'var(--line)', margin: '2px 6px 4px' }} />
              <K.Mark n={3} block>
                <K.Col gap={0}>
                  {group('New', Plus, 'Document, Sheet, Daily Log')}
                  {group('Request', Hand, 'Time Off, Reimbursement, Purchase Request, Item, Fill a Form')}
                  {group('Send', Send, 'Email, Event, Kudos')}
                </K.Col>
              </K.Mark>
            </div>
          </K.Col>
        </K.Screen>
      );
    },
  },
  'notes-make-a-task': {
    legend: [],
    render: () => {
      const box = (done) => <span style={{ width: 13, height: 13, flexShrink: 0, border: `1.5px solid ${done ? K.solid('green') : 'var(--muted)'}`, background: done ? K.solid('green') : 'transparent', borderRadius: 3 }} />;
      return (
        <K.Screen>
          <K.Card>
            <K.Title style={{ marginBottom: 8 }}>Vista site walk</K.Title>
            <K.Row gap={12} style={{ padding: '4px 0', borderTop: '1px solid var(--line)', borderBottom: '1px solid var(--line)' }}>
              <K.Row gap={5}><AudioLines size={14} style={{ color: 'var(--muted)' }} /><K.Words tone="ink" size={12}>Voice Note</K.Words></K.Row>
              <K.Row gap={5}><ImagePlus size={14} style={{ color: 'var(--muted)' }} /><K.Words tone="ink" size={12}>Photo</K.Words></K.Row>
              <K.Mark n={2} at="r"><K.Row gap={5}><ListPlus size={14} style={{ color: K.BRAND_INK }} /><K.Words tone="brand" size={12} strong>Make a Task</K.Words></K.Row></K.Mark>
            </K.Row>
            <K.Col gap={10} style={{ marginTop: 12 }}>
              <K.Mark n={1} block>
                <K.Row gap={8} style={{ padding: '3px 6px', borderRadius: 6, background: 'var(--mist)' }}>{box()}<K.Words tone="ink" size={13}>Fence gap behind building C</K.Words></K.Row>
              </K.Mark>
              <K.Row gap={8} style={{ padding: '3px 6px' }}><K.Mark n={3} at="r" style={{ marginRight: 30 }}>{box()}</K.Mark><K.Words tone="brand" size={13} strong style={{ textDecoration: 'underline', textUnderlineOffset: 3 }}>Light out at the gate</K.Words><K.Words>- now a link to its task</K.Words></K.Row>
            </K.Col>
          </K.Card>
        </K.Screen>
      );
    },
  },
  'notes-meetings': {
    legend: [],
    render: () => (
      <K.Screen>
        <K.Sheet title="Meetings">
          <K.Row gap={10}>
            <ChevronRight size={16} style={{ color: 'var(--muted)', transform: 'rotate(180deg)' }} />
            <K.Words tone="ink" size={13} strong>Today</K.Words>
            <ChevronRight size={16} style={{ color: 'var(--muted)' }} />
            <span style={{ marginLeft: 'auto' }}><K.Btn quiet icon={Plus}>New Meeting Note</K.Btn></span>
          </K.Row>
          <K.Col gap={0}>
            <K.Item lead={<K.Col gap={0} style={{ width: 64 }}><K.Words tone="ink" size={12} strong>9:00 AM</K.Words><K.Words size={11}>9:30 AM</K.Words></K.Col>}
              title="Weekly Ops Huddle" meta="Teams - Organized by Jordan Lee - 6 people invited"
              end={<K.Row gap={8}><K.Btn quiet icon={Video}>Join</K.Btn><K.Mark n={2}><K.Btn primary icon={NotebookPen}>Take Notes</K.Btn></K.Mark></K.Row>} />
            <K.Item lead={<K.Col gap={0} style={{ width: 64 }}><K.Words tone="ink" size={12} strong>2:00 PM</K.Words><K.Words size={11}>3:00 PM</K.Words></K.Col>}
              title="Escondido site walk" meta="In Person - You organized" end={<K.Btn icon={NotebookPen}>Take Notes</K.Btn>} last />
          </K.Col>
          <K.Row gap={10} style={{ paddingTop: 10, borderTop: '1px solid var(--line)' }}>
            <K.Col gap={1} style={{ flex: 1 }}><K.Words tone="ink" size={13} strong>Tell Me When a Transcript Is Ready</K.Words><K.Words>A bell when Teams publishes the transcript.</K.Words></K.Col>
            <span style={{ width: 30, height: 18, borderRadius: 9, background: 'var(--line)', position: 'relative', flexShrink: 0 }}><span style={{ position: 'absolute', top: 2, left: 2, width: 14, height: 14, borderRadius: '50%', background: '#fff' }} /></span>
          </K.Row>
        </K.Sheet>
      </K.Screen>
    ),
  },
  notes: {
    legend: [
      'Which notes - All, Pinned, Today, Shared, Boards and Trash, each with its count',
      'Meetings - your day\'s meetings, to take notes for one',
      '+ New - a Note, a Board, a note from a template or an imported file',
      'Share - pick people in Nexus who can read or edit the note',
      'The second line - voice notes, photos, video, a board and Make a Task',
    ],
    render: () => {
      const tb = (Icon, text, mark) => {
        const b = <K.Row gap={5} style={{ padding: '3px 2px' }}><Icon size={14} style={{ color: 'var(--muted)' }} /><K.Words tone="ink" size={12}>{text}</K.Words></K.Row>;
        return mark ? <K.Mark key={text} n={mark}>{b}</K.Mark> : <span key={text}>{b}</span>;
      };
      return (
        <K.Screen module="Dashboard" tabs={['Home', 'Approvals', 'Notes', 'Links']} active="Notes">
          <K.Row gap={12} style={{ paddingBottom: 10, borderBottom: '1px solid var(--line)', flexWrap: 'wrap', rowGap: 12 }}>
            <K.Words tone="ink" size={13} strong>December 2026</K.Words>
            <K.SearchBox style={{ width: 120, flex: 'none' }}>Search notes</K.SearchBox>
            <K.Mark n={1}>
              <K.Row gap={10} style={{ paddingRight: 16 }}>{[['All', 14], ['Pinned', 2], ['Today', 1], ['Shared', 3], ['Boards', 2], ['Trash', 0]].map(([t, n]) => <K.Words key={t} tone={t === 'All' ? 'brand' : 'muted'} size={12} strong={t === 'All'}>{t} {n}</K.Words>)}</K.Row>
            </K.Mark>
            <K.Row gap={8} style={{ marginLeft: 'auto' }}>
              <K.Mark n={2}><K.Btn quiet icon={Video}>Meetings</K.Btn></K.Mark>
              <K.Mark n={3}><K.Btn primary icon={Plus}>New</K.Btn></K.Mark>
            </K.Row>
          </K.Row>
          <K.Row gap={16} style={{ alignItems: 'flex-start', paddingTop: 10 }}>
            <K.Col gap={0} style={{ width: 170, flexShrink: 0 }}>
              <K.Words tone="ink" size={12} strong style={{ padding: '4px 0' }}>Today <span style={{ fontWeight: 500, color: 'var(--muted)' }}>Tuesday, 12/22/2026</span></K.Words>
              <K.Item title="Vista site walk" meta="Edited 9:20 AM" />
              <K.Words tone="ink" size={12} strong style={{ padding: '8px 0 4px' }}>Monday</K.Words>
              <K.Item title="Gate vendor quotes" meta="Edited 4:05 PM" last />
            </K.Col>
            <K.Col gap={8} style={{ flex: 1, paddingLeft: 16, borderLeft: '1px solid var(--line)' }}>
              <K.Row gap={10}>
                <K.Title style={{ flex: 1 }}>Vista site walk</K.Title>
                <Pin size={16} style={{ color: 'var(--muted)' }} />
                <K.Mark n={4}><span style={{ padding: '10px 10px 0 0', display: 'inline-flex' }}><Users size={16} style={{ color: 'var(--ink)' }} /></span></K.Mark>
                <MoreHorizontal size={16} style={{ color: 'var(--muted)', marginLeft: 6 }} />
              </K.Row>
              <K.Row gap={10} style={{ padding: '4px 0', borderTop: '1px solid var(--line)', borderBottom: '1px solid var(--line)' }}>
                <K.Mark n={5}><K.Row gap={10} style={{ paddingRight: 10 }}>
                  {tb(AudioLines, 'Voice Note')}{tb(ImagePlus, 'Photo')}{tb(Clapperboard, 'Video')}{tb(ListPlus, 'Make a Task')}
                </K.Row></K.Mark>
              </K.Row>
              <K.Col gap={5}>
                <K.Row gap={8}><span style={{ width: 13, height: 13, border: '1.5px solid var(--muted)', borderRadius: 3 }} /><K.Words tone="ink" size={13}>Fence gap behind building C</K.Words></K.Row>
                <K.Row gap={8}><span style={{ width: 13, height: 13, border: '1.5px solid var(--muted)', borderRadius: 3 }} /><K.Words tone="ink" size={13}>Light out at the gate</K.Words></K.Row>
              </K.Col>
            </K.Col>
          </K.Row>
        </K.Screen>
      );
    },
  },
  'whats-new-feature-request': {
    legend: [],
    render: () => {
      const item = (label, hint, Icon) => (
        <K.Row gap={10} style={{ padding: '7px 10px' }}>
          <Icon size={15} style={{ color: 'var(--muted)', flexShrink: 0 }} />
          <K.Col gap={0}><K.Words tone="ink" size={13} strong>{label}</K.Words><K.Words size={11}>{hint}</K.Words></K.Col>
        </K.Row>
      );
      return (
        <K.Screen>
          <K.Col gap={14}>
            <K.Row gap={16} style={{ alignItems: 'flex-start' }}>
              <K.Mark n={1}><K.Btn primary icon={Plus}>New</K.Btn></K.Mark>
              <div style={{ width: 250, background: 'var(--card)', border: '1px solid var(--line)', borderRadius: 12, boxShadow: '0 10px 28px rgba(15,23,42,.12)', padding: 6 }}>
                {item('Update', 'Write an update for review', Sparkles)}
                <K.Mark n={2} block><div style={{ borderRadius: 8, background: 'var(--mist)' }}>{item('Feature Request', 'Ask for something Nexus should do', Lightbulb)}</div></K.Mark>
              </div>
            </K.Row>
            <K.Card>
              <K.Col gap={10}>
                <K.Row gap={8}>
                  <Lightbulb size={14} style={{ color: 'var(--ink)' }} />
                  <K.Words tone="ink" size={13} strong style={{ flex: 1 }}>Request a Feature</K.Words>
                  <K.Mark n={5}><K.Btn icon={ListChecks}>My Requests (2)</K.Btn></K.Mark>
                </K.Row>
                <K.Mark n={3} block>
                  <div style={{ padding: '8px 10px', border: '1px solid var(--line)', borderRadius: 8, fontSize: 13, color: 'var(--ink)', minHeight: 54, lineHeight: 1.45 }}>Let me filter Time Off by location.</div>
                </K.Mark>
                <K.Row gap={8}>
                  <span style={{ flex: 1, minWidth: 0, padding: '7px 10px', border: '1px solid var(--line)', borderRadius: 8, fontSize: 13, color: 'var(--muted)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>Module (optional), e.g. Time Clock</span>
                  <K.Mark n={4}><K.Btn primary>Send Request</K.Btn></K.Mark>
                </K.Row>
              </K.Col>
            </K.Card>
          </K.Col>
        </K.Screen>
      );
    },
  },
  'whats-new': {
    legend: [
      'The tabs - Latest, Timeline, the Map and Status',
      'Show - every update, only the modules you use, or what is new since your visit',
      'Follow - pick modules and kinds of update to hear about',
      '+ New - ask for a feature (and, for some, post an update or a known issue)',
      'One update - its kind, what it is, where it landed, who built it and its PR',
    ],
    render: () => {
      const upd = (kind, color, Icon, title, line, where, who, pr, last, mark) => {
        const r = (
          <K.Row gap={14} style={{ padding: '10px 0', borderBottom: last ? 'none' : '1px solid var(--line)', alignItems: 'flex-start' }}>
            <K.Row gap={6} style={{ width: 110, flexShrink: 0 }}><Icon size={15} style={{ color: K.solid(color) }} /><K.Words tone={color} size={13} strong>{kind}</K.Words></K.Row>
            <K.Col gap={2} style={{ flex: 1 }}>
              <K.Words tone="ink" size={14} strong>{title}</K.Words>
              <K.Words size={13}>{line}</K.Words>
              <K.Words>{where} &middot; {who} &middot; {pr}</K.Words>
            </K.Col>
          </K.Row>
        );
        return mark ? <K.Mark n={mark} block>{r}</K.Mark> : r;
      };
      return (
        <K.Screen module="What's New" tabs={[<K.Mark key="t" n={1}><K.Row gap={2}><K.Tab active>Latest</K.Tab><K.Tab>Timeline</K.Tab><K.Tab>Map</K.Tab><K.Tab>Status</K.Tab></K.Row></K.Mark>]}>
          <K.Words tone="ink" size={14} style={{ display: 'block', whiteSpace: 'normal' }}><b>12 updates this week</b> - <span style={{ color: K.BRAND_INK }}>7 bug fixes</span>, <span style={{ color: K.BRAND_INK }}>3 improvements</span>, <span style={{ color: K.BRAND_INK }}>2 new features</span></K.Words>
          <K.Row gap={16} style={{ justifyContent: 'flex-end', padding: '12px 0 10px' }}>
            <K.Words size={12}>Show</K.Words>
            <K.Mark n={2} style={{ marginRight: 8 }}>
              <K.Row gap={2} style={{ padding: 2, borderRadius: 8, background: 'var(--mist)', border: '1px solid var(--line)' }}>
                {['All Updates', 'For You', 'New 2'].map((t) => <span key={t} style={{ fontSize: 12, fontWeight: 600, padding: '4px 10px', borderRadius: 6, whiteSpace: 'nowrap', background: t === 'All Updates' ? 'var(--card)' : 'transparent', color: t === 'All Updates' ? 'var(--ink)' : 'var(--muted)', boxShadow: t === 'All Updates' ? '0 1px 2px rgba(15,23,42,.12)' : 'none' }}>{t}</span>)}
              </K.Row>
            </K.Mark>
            <K.Mark n={3} style={{ marginRight: 4 }}><K.Btn quiet icon={Bell}>Follow</K.Btn></K.Mark>
            <K.Mark n={4}><K.Btn primary icon={Plus}>New</K.Btn></K.Mark>
          </K.Row>
          <K.Title size={15} style={{ padding: '6px 0', borderBottom: '1px solid var(--line)' }}>Every Update</K.Title>
          <K.Words tone="ink" size={12} strong style={{ display: 'block', padding: '8px 0 0' }}>Today</K.Words>
          {upd('New Feature', 'green', Sparkles, 'Clocked In Now opens a list', 'See everyone on the clock, by site, without leaving the Dashboard.', 'Dashboard', 'Jordan Lee', '#1571', false, 5)}
          {upd('Bug Fix', 'red', Bug, 'Ticket replies keep their draft', 'A reply you had not sent is still there when you open the ticket again.', 'Tickets', 'Ana Ruiz', '#1568', true)}
        </K.Screen>
      );
    },
  },
};

// eslint-disable-next-line react-refresh/only-export-components
export const shotLegend = (key) => SHOTS[key]?.legend || [];
// eslint-disable-next-line react-refresh/only-export-components
export const SHOT_KEYS = Object.keys(SHOTS);

export default function DocShot({ shot }) {
  const Shot = SHOTS[shot]?.render;
  return Shot ? <Shot /> : null;
}
