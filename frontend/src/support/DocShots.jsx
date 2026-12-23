// type-ok-file: drawn pictures of screens at their own small scale, not screen type.
// Illustrated "screenshots" for Support -> Documentation.
//
// Deliberately drawn, not captured: a real screenshot is a few hundred KB,
// shows whatever real names/salaries/investors were on screen when it was
// taken, and goes stale the day a button moves. These are simplified wireframes
// of each screen built from the same CSS tokens as the app (so they follow
// light/dark mode) and weigh nothing. Numbered markers sit on the controls
// that matter; each shot's `legend` says what every number is, and
// SupportDocs prints it under the picture. Update the shot when the screen
// it draws changes.
import {
  Bell, Search, LayoutDashboard, Contact, CheckSquare, BookOpen, Package,
  HelpCircle, Coffee, ShoppingCart, PenTool, Ticket,
  Plus, Sparkles, CircleHelp, GraduationCap, Zap,
  SlidersHorizontal, UnfoldHorizontal, Maximize2, MoreHorizontal, List as ListIcon, Type, CalendarDays,
  ChevronDown, ChevronRight, Play, MapPin, LogOut, ArrowRight,
} from 'lucide-react';

const BRAND = 'var(--wk-brand, #2b45e1)';
// Brand as TEXT: the brand in light mode, lifted to read on the dark card (style.css --wk-brand-ink).
const BRAND_INK = 'var(--wk-brand-ink)';
const soft = (c, a = 0.14) => `hsla(var(--color-${c}),${a})`;
const solid = (c) => `hsl(var(--color-${c}))`;

// The numbered click marker - sits on the top-right corner of what it marks.
function Mark({ n, children, block, style }) {
  return (
    <span style={{ position: 'relative', display: block ? 'block' : 'inline-flex', ...style }}>
      {children}
      <span style={{
        position: 'absolute', top: -12, right: -15, width: 17, height: 17, borderRadius: '50%',
        background: BRAND, color: '#fff', fontSize: 10, fontWeight: 800, display: 'flex',
        alignItems: 'center', justifyContent: 'center', boxShadow: '0 0 0 3px var(--card), 0 2px 6px rgba(0,0,0,.25)',
        zIndex: 2, fontFamily: 'Inter, sans-serif',
      }}>{n}</span>
    </span>
  );
}

// A grey text placeholder line.
const Line = ({ w = '100%', h = 7, o = 1 }) => (
  <div style={{ width: w, height: h, borderRadius: 4, background: 'var(--line)', opacity: o, filter: 'brightness(0.92)' }} />
);

function Btn({ children, primary, icon: Icon, color }) {
  return (
    <span style={{
      display: 'inline-flex', alignItems: 'center', gap: 5, padding: '5px 10px', borderRadius: 7,
      fontSize: 10.5, fontWeight: 700, whiteSpace: 'nowrap',
      background: color ? solid(color) : primary ? BRAND : 'var(--card)',
      color: primary || color ? '#fff' : 'var(--ink)',
      border: primary || color ? 'none' : '1px solid var(--line)',
    }}>{Icon && <Icon size={11} />}{children}</span>
  );
}

function Card({ children, style }) {
  return (
    <div style={{ background: 'var(--card)', border: '1px solid var(--line)', borderRadius: 9, padding: 10, ...style }}>
      {children}
    </div>
  );
}

const Tab = ({ children, active }) => (
  <span style={{
    fontSize: 10, fontWeight: 700, padding: '4px 9px', borderRadius: 6, whiteSpace: 'nowrap',
    // The header's .hdr-tab.active: the card color, a hairline and brand-colored words.
    background: active ? 'var(--card)' : 'transparent', color: active ? BRAND_INK : 'var(--muted)',
    border: `1px solid ${active ? 'var(--line)' : 'transparent'}`, boxShadow: active ? '0 1px 3px rgba(29,33,57,.08)' : 'none',
  }}>{children}</span>
);

const Row = ({ children, gap = 8, style }) => <div style={{ display: 'flex', gap, alignItems: 'center', ...style }}>{children}</div>;
const Col = ({ children, gap = 7, style }) => <div style={{ display: 'flex', flexDirection: 'column', gap, ...style }}>{children}</div>;

// A plain line of words for the 11/17 look (no tiles, no pills): a state is
// colored words in the row's own line.
const Words = ({ children, color, strong }) => <span style={{ fontSize: 10, fontWeight: strong ? 700 : 500, color: color ? solid(color) : 'var(--muted)', whiteSpace: 'nowrap' }}>{children}</span>;

// The window chrome: a slim rail, a header with the module's tabs, and a body.
// railMark / tabMark put a numbered marker on the active rail icon / tab
// (markedTab points tabMark at a tab other than the active one).
const RAIL = [LayoutDashboard, Contact, CheckSquare, BookOpen, Package, HelpCircle];
function Frame({ title, tabs = [], active, activeRail, headerMark, railMark, tabMark, markedTab, children }) {
  return (
    <div aria-hidden="true" style={{
      border: '1px solid var(--line)', borderRadius: 12, overflow: 'hidden', background: 'var(--paper)',
      boxShadow: '0 10px 30px rgba(15,23,42,.08)', fontFamily: 'Inter, sans-serif', userSelect: 'none',
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 5, padding: '7px 10px', background: 'var(--card)', borderBottom: '1px solid var(--line)' }}>
        {['#f87171', '#fbbf24', '#34d399'].map((c) => <span key={c} style={{ width: 8, height: 8, borderRadius: '50%', background: c, opacity: 0.8 }} />)}
        <span style={{ marginLeft: 8, fontSize: 10, color: 'var(--muted)', fontWeight: 600 }}>nexus / {title}</span>
      </div>
      <div style={{ display: 'flex', minHeight: 190 }}>
        <div style={{ width: 34, flexShrink: 0, background: 'var(--card)', borderRight: '1px solid var(--line)', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 13, paddingTop: 10 }}>
          <span style={{ width: 18, height: 18, borderRadius: 5, background: 'var(--ink)', color: 'var(--card)', fontSize: 10, fontWeight: 800, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>N</span>
          {RAIL.map((I, i) => {
            const icon = <I key={i} size={13} style={{ color: i === activeRail ? BRAND_INK : 'var(--muted)', opacity: i === activeRail ? 1 : 0.6 }} />;
            return i === activeRail && railMark ? <Mark key={i} n={railMark}>{icon}</Mark> : icon;
          })}
        </div>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '9px 14px 7px 10px', borderBottom: '1px solid var(--line)', background: 'var(--card)' }}>
            <span style={{ fontSize: 11, fontWeight: 800, color: 'var(--ink)', marginRight: 6, whiteSpace: 'nowrap' }}>{title}</span>
            <div style={{ display: 'flex', gap: 2, flex: 1, minWidth: 0, flexWrap: 'wrap', rowGap: 6 }}>
              {tabs.map((t) => (t === (markedTab || active) && tabMark
                ? <Mark key={t} n={tabMark}><Tab active={t === active}>{t}</Tab></Mark>
                : <Tab key={t} active={t === active}>{t}</Tab>))}
            </div>
            {headerMark}
          </div>
          <div style={{ padding: '14px 16px 14px 12px' }}>{children}</div>
        </div>
      </div>
    </div>
  );
}

// ─── The shots ────────────────────────────────────────────────────────────
// Each shot: `render` draws it, `legend` says what each numbered marker is
// (index 0 = marker 1).
const SHOTS = {
  layout: {
    legend: ['Left menu - moves you between modules', 'Module tabs - the parts of the module you are in', 'Quick Actions - start a task, ticket, note or board from anywhere', 'Bell - every alert meant for you'],
    render: () => (
      <Frame title="Dashboard" tabs={['Home', 'Approvals', 'Notes', 'Links']} active="Home" activeRail={0} railMark={1} tabMark={2}
        headerMark={<Row gap={10}>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 8, color: 'var(--muted)', border: '1px solid var(--line)', borderRadius: 6, padding: '3px 3px 3px 4px', background: 'var(--mist)', whiteSpace: 'nowrap' }}>
            <Search size={8} /> Search Nexus
            <span style={{ fontSize: 7, fontWeight: 600, border: '1px solid var(--line)', borderRadius: 3, padding: '0 2px', marginLeft: 3, background: 'var(--card)' }}>Ctrl+F</span>
          </span>
          <Mark n={3} style={{ marginRight: 5 }}><Zap size={12} style={{ color: solid('green') }} /></Mark>
          <Mark n={4} style={{ marginRight: 5 }}><Bell size={12} style={{ color: 'var(--ink)' }} /></Mark>
          <CircleHelp size={12} style={{ color: 'var(--ink)' }} />
          <span style={{ width: 15, height: 15, borderRadius: '50%', background: 'var(--mist)', border: '1px solid var(--line)', color: 'var(--muted)', fontSize: 7.5, fontWeight: 700, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>AR</span>
        </Row>}>
        <Row style={{ alignItems: 'flex-start' }}>
          <Col gap={3} style={{ flex: 1, minWidth: 0 }}>
            <Words>Tuesday, December 22nd</Words>
            <div style={{ fontSize: 13, fontWeight: 800, color: 'var(--ink)' }}>Good Morning, Alex!</div>
            <div style={{ fontSize: 10, color: 'var(--muted)', lineHeight: 1.4 }}>You have <b style={{ color: 'var(--ink)' }}>4 items</b> that need your attention today: 2 approvals, 1 to sign and 1 notification.</div>
            <Col gap={6} style={{ marginTop: 6 }}><Line w="60%" /><Line w="85%" o={0.7} /><Line w="40%" o={0.7} /></Col>
          </Col>
          <div style={{ fontSize: 13, fontWeight: 800, color: 'var(--ink)', whiteSpace: 'nowrap' }}>9:41 AM</div>
        </Row>
      </Frame>
    ),
  },
  dashboard: {
    legend: ['Greeting and one line that counts what needs you - each part opens what it counts', 'The band - Open Tasks, then Checked Out, Equipment and To Sign; click any of them to open that list', 'Time Clock card - punch in and out right here; Open Time Clock goes to the full module', 'Customize, under the clock - edit the layout or switch views'],
    render: () => (
      <Frame title="Dashboard" tabs={['Home', 'Approvals', 'Notes', 'Links']} active="Home" activeRail={0}>
        <Col gap={10}>
          <Row style={{ alignItems: 'flex-start' }}>
            <Col gap={3} style={{ flex: 1, minWidth: 0, alignItems: 'flex-start' }}>
              <Words>Tuesday, December 22nd</Words>
              <Mark n={1}><div style={{ fontSize: 13, fontWeight: 800, color: 'var(--ink)' }}>Good Morning, Alex!</div></Mark>
              <div style={{ fontSize: 10, color: 'var(--muted)', lineHeight: 1.4 }}>You have <b style={{ color: 'var(--ink)' }}>3 items</b> that need your attention today: 2 approvals and 1 to sign.</div>
            </Col>
            <Col gap={6} style={{ alignItems: 'flex-end' }}>
              <div style={{ fontSize: 13, fontWeight: 800, color: 'var(--ink)', whiteSpace: 'nowrap' }}>9:41 AM</div>
              <Mark n={4}><Btn icon={SlidersHorizontal}>Customize <ChevronDown size={10} /></Btn></Mark>
            </Col>
          </Row>
          <Row style={{ alignItems: 'flex-start' }}>
            <Col gap={6} style={{ flex: 2, minWidth: 0 }}>
              <Row gap={16} style={{ paddingBottom: 6, borderBottom: '1px solid var(--line)' }}><Mark n={2}><Words strong color="blue">6 Open Tasks</Words></Mark><Words>Checked Out 2</Words><Words>Equipment 3</Words><Words>To Sign 1</Words></Row>
              <div style={{ fontSize: 10, fontWeight: 800, color: 'var(--ink)', marginTop: 2 }}>Needs Your Attention</div>
              {[['Approve', 'orange', '2 Approvals Waiting on You', 'Approvals'], ['Sign', 'green', 'Safety Policy Acknowledgment', 'Nexus Sign · waiting on you']].map(([w, c, t, s]) => (
                <Row key={t} style={{ padding: '3px 0', borderBottom: '1px solid var(--line)' }}>
                  <span style={{ width: 40, flexShrink: 0 }}><Words strong color={c}>{w}</Words></span>
                  <Col gap={1} style={{ minWidth: 0 }}>
                    <span style={{ fontSize: 10, fontWeight: 600, color: 'var(--ink)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{t}</span>
                    <span style={{ fontSize: 9, color: 'var(--muted)', whiteSpace: 'nowrap' }}>{s}</span>
                  </Col>
                </Row>
              ))}
            </Col>
            <Mark n={3} style={{ flex: 1, minWidth: 0 }}><Card style={{ width: '100%', padding: 7 }}>
              <Col gap={6}>
                <Row gap={4} style={{ justifyContent: 'space-between' }}>
                  <span style={{ fontSize: 9.5, fontWeight: 800, color: 'var(--ink)', whiteSpace: 'nowrap' }}>Time Clock</span>
                  <span style={{ display: 'inline-flex', alignItems: 'center', fontSize: 8, fontWeight: 600, color: 'var(--muted)', whiteSpace: 'nowrap' }}>Open Time Clock <ChevronRight size={8} /></span>
                </Row>
                <Row gap={5}><span style={{ width: 6, height: 6, borderRadius: '50%', background: 'var(--muted)', flexShrink: 0 }} /><span style={{ fontSize: 11, fontWeight: 700, color: 'var(--ink)' }}>Clocked Out</span></Row>
                <Btn color="green" icon={Play}>Punch In</Btn>
              </Col>
            </Card></Mark>
          </Row>
        </Col>
      </Frame>
    ),
  },
  clock: {
    legend: ['Time Clock - on Overview, under the row of actions (Ask HR, Reimbursements and the rest)', 'Punch Out - ends your day (it reads Punch In while you are clocked out)', 'Start Break - becomes End Break while you are on one', 'Where the punch was recorded, under the time you punched in'],
    render: () => (
      <Frame title="Workday" tabs={['Overview', 'Time Sheet', 'Time Off', 'Performance']} active="Overview" activeRail={1}>
        <Col gap={10}>
          <Row gap={6}>{['Ask HR', 'Reimbursements', 'Purchase Request', 'Fill a Form'].map((a) => <Btn key={a}>{a}</Btn>)}</Row>
          <Mark n={1} block><Card style={{ padding: 9 }}>
            <Row gap={12} style={{ alignItems: 'flex-start' }}>
              <Col gap={9} style={{ flex: 1.15, minWidth: 0 }}>
                <Row gap={9}>
                  <span style={{ position: 'relative', width: 70, height: 70, flexShrink: 0 }}>
                    <svg width={70} height={70} style={{ transform: 'rotate(-90deg)' }}>
                      <circle cx={35} cy={35} r={31} fill="none" stroke="var(--line)" strokeWidth={4} />
                      <circle cx={35} cy={35} r={31} fill="none" stroke={BRAND} strokeWidth={4} strokeLinecap="round" strokeDasharray={195} strokeDashoffset={68} />
                    </svg>
                    <span style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 1 }}>
                      <span style={{ fontSize: 10.5, fontWeight: 800, color: BRAND_INK }}>1:39:12</span>
                      <span style={{ fontSize: 7.5, color: 'var(--muted)', whiteSpace: 'nowrap' }}>This Session</span>
                    </span>
                  </span>
                  <Col gap={3} style={{ minWidth: 0, alignItems: 'flex-start' }}>
                    <span style={{ fontSize: 10.5, fontWeight: 700, color: BRAND_INK, whiteSpace: 'nowrap' }}>Clocked In</span>
                    <span style={{ fontSize: 9.5, color: 'var(--muted)', whiteSpace: 'nowrap' }}>Punched in at <b style={{ color: 'var(--ink)' }}>8:02 AM</b></span>
                    <Mark n={4} style={{ marginTop: 8 }}><span style={{ display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 9.5, fontWeight: 700, color: solid('green'), whiteSpace: 'nowrap' }}><MapPin size={10} /> at Escondido</span></Mark>
                  </Col>
                </Row>
                <Row gap={16}>
                  <Mark n={2}><Btn color="red" icon={LogOut}>Punch Out</Btn></Mark>
                  <Mark n={3}><Btn icon={Coffee}>Start Break</Btn></Mark>
                </Row>
              </Col>
              <Col gap={8} style={{ flex: 1, minWidth: 0 }}>
                <Row gap={4} style={{ justifyContent: 'space-between' }}>
                  <span style={{ display: 'inline-flex', background: 'var(--mist)', borderRadius: 6, padding: 1 }}>
                    {['Today', 'This Week', 'Pay Period'].map((t, i) => <span key={t} style={{ fontSize: 8.5, fontWeight: i ? 500 : 700, padding: '2px 5px', borderRadius: 5, whiteSpace: 'nowrap', background: i ? 'transparent' : 'var(--card)', color: i ? 'var(--muted)' : 'var(--ink)' }}>{t}</span>)}
                  </span>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 2, fontSize: 9, fontWeight: 600, color: BRAND_INK, whiteSpace: 'nowrap' }}>Time Sheet <ArrowRight size={9} /></span>
                </Row>
                <Row gap={8} style={{ alignItems: 'flex-end' }}>
                  <Col gap={1}><span style={{ fontSize: 15, fontWeight: 800, color: 'var(--ink)', whiteSpace: 'nowrap' }}>1h 39m</span><Words>Worked today</Words></Col>
                  <Col gap={2} style={{ marginLeft: 'auto', alignItems: 'flex-end' }}><Words>Breaks 0m</Words><Words>First In 8:02 AM</Words></Col>
                </Row>
                <div style={{ position: 'relative', height: 7, borderRadius: 4, background: 'var(--line)' }}>
                  <div style={{ position: 'absolute', left: '10%', width: '22%', top: 0, bottom: 0, borderRadius: 4, background: BRAND }} />
                </div>
              </Col>
            </Row>
          </Card></Mark>
        </Col>
      </Frame>
    ),
  },
  tasks: {
    legend: ['Home - Tasks opens here', '+ Create Task on the Tasks card - write the task the way you would say it', 'What Nexus understood - drop a chip with its x, then press Enter', '+ New - the full task form'],
    render: () => (
      <Frame title="Tasks" tabs={['Home', 'Tasks', 'Projects', 'Portfolios', 'Teams']} active="Home" activeRail={2} tabMark={1}
        headerMark={<Row gap={6}><Btn>Manage</Btn><Mark n={4}><Btn primary icon={Plus}>New</Btn></Mark></Row>}>
        <Col gap={0}>
          <div style={{ fontSize: 11, fontWeight: 800, color: 'var(--ink)', marginBottom: 6 }}>Tasks</div>
          <Row gap={12} style={{ marginBottom: 8, fontSize: 9.5, fontWeight: 600 }}>
            <span style={{ color: BRAND_INK, borderBottom: `2px solid ${BRAND}`, paddingBottom: 2 }}>Upcoming</span>
            <span style={{ color: 'var(--muted)' }}>Overdue (1)</span>
            <span style={{ color: 'var(--muted)' }}>In Progress</span>
            <span style={{ color: 'var(--muted)' }}>Completed</span>
          </Row>
          <Mark n={2} block style={{ marginBottom: 4 }}>
            <Row style={{ borderBottom: `2px solid ${BRAND}`, padding: '4px 0', fontSize: 10.5, color: 'var(--ink)' }}>
              <span style={{ width: 11, height: 11, borderRadius: '50%', border: '1.5px solid var(--muted)', flexShrink: 0 }} />
              <span style={{ flex: 1, minWidth: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>Send the lease to Ana Friday high</span>
            </Row>
          </Mark>
          <Mark n={3} style={{ alignSelf: 'flex-start', marginLeft: 19, marginTop: 10, marginBottom: 8 }}>
            <Row gap={5}>{['Fri 12/25/2026', 'High', 'Ana Ruiz'].map((c) => <span key={c} style={{ fontSize: 9, color: 'var(--ink)', border: '1px solid var(--line)', borderRadius: 4, padding: '1px 5px', whiteSpace: 'nowrap' }}>{c} x</span>)}</Row>
          </Mark>
          {[['Today', [['Replace the pump seal', 'Operations']]], ['Tomorrow', [['Submit Q3 vendor list', 'Accounting']]], ['This Week', [['Unit 12 turnover checklist', 'Thu 12/24/2026']]]].map(([g, rows]) => (
            <Col key={g} gap={0}>
              <span style={{ fontSize: 9.5, fontWeight: 700, color: 'var(--muted)', padding: '6px 0 2px' }}>{g}</span>
              {rows.map(([t, w]) => (
                <Row key={t} style={{ padding: '5px 0', borderBottom: '1px solid var(--line)' }}>
                  <span style={{ width: 11, height: 11, borderRadius: '50%', border: '1.5px solid var(--muted)', flexShrink: 0 }} />
                  <span style={{ flex: 1, minWidth: 0, fontSize: 10.5, color: 'var(--ink)', fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{t}</span>
                  <Words>{w}</Words>
                </Row>
              ))}
            </Col>
          ))}
        </Col>
      </Frame>
    ),
  },
  tickets: {
    legend: ['Queues - Mine, Unassigned, Needs Reply and All Open; the rest under Other Queues, and Reports last', 'Whose move it is - the sentence counts it (click a phrase to narrow the list) and the list is grouped by it', 'The reason, in the row\'s own line - click the row to open the conversation', '+ New - raise a ticket; it ends the toolbar, after Full Width, Full Screen, View and ...'],
    render: () => (
      <Frame title="Tickets" tabs={['Mine', 'Unassigned', 'Needs Reply', 'All Open', 'Other Queues', 'Reports']} active="Mine" activeRail={-1} tabMark={1}>
        <Col gap={8}>
          <Row gap={6} style={{ paddingBottom: 8, borderBottom: '1px solid var(--line)' }}>
            <span style={{ flex: 1, minWidth: 0, display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 9.5, color: 'var(--muted)', border: '1px solid var(--line)', borderRadius: 6, padding: '4px 7px', whiteSpace: 'nowrap', overflow: 'hidden' }}><Search size={10} /> Search tickets...</span>
            <Btn icon={SlidersHorizontal}>Filters</Btn>
            <span style={{ width: 14 }} />
            <Btn icon={UnfoldHorizontal} />
            <Btn icon={Maximize2} />
            <Btn icon={ListIcon}>List</Btn>
            <Btn icon={MoreHorizontal} />
            <Mark n={4}><Btn primary icon={Plus}>New</Btn></Mark>
          </Row>
          <Mark n={2} style={{ alignSelf: 'flex-start' }}>
            <Col gap={2}>
              <div style={{ fontSize: 12, fontWeight: 800, color: 'var(--ink)' }}>2 tickets need you now.</div>
              <div style={{ fontSize: 10, color: 'var(--muted)' }}><span style={{ color: solid('red'), fontWeight: 700 }}>1 is overdue.</span> <span style={{ textDecoration: 'underline' }}>1 is waiting on someone else</span>.</div>
            </Col>
          </Mark>
          <div style={{ fontSize: 10.5, fontWeight: 800, color: 'var(--ink)', paddingBottom: 4, borderBottom: '1px solid var(--line)' }}>Your Move <span style={{ fontWeight: 500, color: 'var(--muted)' }}>2</span></div>
          {[['Laptop will not charge', 'Ana Ruiz', 'replied 2 hours ago', 'Reply overdue 2h', 'red', '#1042', false], ['Access to Sage Intacct', 'Bo Chen', 'reopened this 3 hours ago', 'Due in 3d', '', '#1038', true]].map(([t, who, lead, due, c, no, markWhy]) => {
            const why = <span style={{ fontSize: 10, color: 'var(--muted)', whiteSpace: 'nowrap' }}><b style={{ fontWeight: 700, color: 'var(--ink)' }}>{who}</b> {lead}</span>;
            return (
              <Row key={t} style={{ padding: '2px 4px 6px', borderBottom: '1px solid var(--line)' }}>
                <span style={{ width: 16, height: 16, borderRadius: '50%', background: 'var(--mist)', flexShrink: 0 }} />
                <Col gap={2} style={{ flex: 1, minWidth: 0, alignItems: 'flex-start' }}>
                  <span style={{ fontSize: 10.5, color: 'var(--ink)', fontWeight: 600, whiteSpace: 'nowrap' }}>{t}</span>
                  {markWhy ? <Mark n={3}>{why}</Mark> : why}
                </Col>
                <Col gap={2} style={{ alignItems: 'flex-end' }}>
                  <Words color={c || undefined} strong={!!c}>{due}</Words>
                  <Words>{no}</Words>
                </Col>
              </Row>
            );
          })}
          <div style={{ fontSize: 10.5, fontWeight: 800, color: 'var(--ink)', paddingBottom: 4, borderBottom: '1px solid var(--line)' }}>Waiting <span style={{ fontWeight: 500, color: 'var(--muted)' }}>1</span></div>
          <Row style={{ padding: '2px 4px' }}><Line w="45%" o={0.7} /><span style={{ flex: 1 }} /><Words>Back 12/29/2026</Words></Row>
        </Col>
      </Frame>
    ),
  },
  kb: {
    legend: ['Library tab - every published page, by department', 'Search box - press Enter to search the pages', 'Ask (or Shift+Enter) - Nexus answers from the pages, with its sources', 'Waiting on You - policies to Read and Sign, courses to finish and pages to review'],
    render: () => (
      <Frame title="Knowledge Base" tabs={['Library', 'Training']} active="Library" activeRail={-1} tabMark={1}>
        <Col gap={10}>
          <Row gap={5} style={{ border: '1px solid var(--line)', borderRadius: 9, padding: '4px 4px 4px 10px', background: 'var(--card)' }}>
            <Search size={12} style={{ color: 'var(--muted)', flexShrink: 0 }} />
            <Mark n={2} style={{ flex: 1, minWidth: 0 }}>
              <span style={{ width: '100%', fontSize: 10.5, color: 'var(--muted)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>Search how-tos, SOPs, policies and references</span>
            </Mark>
            <span style={{ width: 10, flexShrink: 0 }} />
            <Btn>Search</Btn>
            <Mark n={3}><Btn icon={Sparkles}>Ask</Btn></Mark>
          </Row>
          <Row gap={12} style={{ alignItems: 'flex-start' }}>
            <Col gap={8} style={{ flex: 2, minWidth: 0 }}>
              <Row gap={8}><span style={{ fontSize: 11, fontWeight: 800, color: 'var(--ink)' }}>Departments</span><Words>3 collections · 42 published pages</Words></Row>
              <Row gap={8} style={{ alignItems: 'stretch' }}>
                {[['Operations', '18 pages · Dana Brooks', '2 need review', 'red'], ['Human Resources', '12 pages · Lee Moreno', 'Up to date', 'green']].map(([t, p, st, c]) => (
                  <Card key={t} style={{ flex: 1, minWidth: 0, padding: 8 }}>
                    <div style={{ fontSize: 10.5, fontWeight: 700, color: 'var(--ink)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{t}</div>
                    <div style={{ margin: '2px 0 5px', overflow: 'hidden' }}><Words>{p}</Words></div>
                    <Words strong color={c}>{st}</Words>
                  </Card>
                ))}
              </Row>
              <Card style={{ padding: 8 }}>
                <Row gap={6} style={{ paddingBottom: 4, borderBottom: '1px solid var(--line)' }}>
                  <span style={{ fontSize: 10.5, fontWeight: 800, color: 'var(--ink)' }}>Waiting on You</span>
                  <Words>1</Words>
                </Row>
                <Row style={{ paddingTop: 6 }}>
                  <Words strong>Policy</Words>
                  <Col gap={1} style={{ flex: 1, minWidth: 0 }}>
                    <span style={{ fontSize: 10, fontWeight: 600, color: 'var(--ink)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>Lock Cut Policy</span>
                    <Words>Sign by 12/30/2026</Words>
                  </Col>
                  <Mark n={4}><Btn>Read and Sign</Btn></Mark>
                </Row>
              </Card>
            </Col>
            <Card style={{ flex: 1, minWidth: 0, padding: 8 }}>
              <div style={{ fontSize: 10.5, fontWeight: 800, color: 'var(--ink)', marginBottom: 4 }}>Recently Updated</div>
              {[['Move-Out Inspection SOP', 'v4 · 12/18/2026'], ['Gate Code Reset Procedure', 'v2 · 12/15/2026'], ['Unit Transfer Checklist', 'v1 · 12/11/2026']].map(([t, m], i) => (
                <Col key={t} gap={1} style={{ padding: '4px 0', borderTop: i ? '1px solid var(--line)' : 'none' }}>
                  <span style={{ fontSize: 9.5, fontWeight: 600, color: 'var(--ink)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{t}</span>
                  <Words>{m}</Words>
                </Col>
              ))}
            </Card>
          </Row>
        </Col>
      </Frame>
    ),
  },
  sign: {
    legend: ['Nexus Sign tab - click Send for Signature (beside Inbox, Sent Requests and Drafts) to open this wizard', 'The steps - Document (drop in a PDF or Word file, or pick a template), Recipients & Fields, Review & Send', 'Add each signer\'s name and email, then drag Signature and the other fields onto the page', 'Next - on Review & Send this button is Send, and signers get an email link'],
    render: () => (
      <Frame title="Files" tabs={['Browse Files', 'Documents', 'Templates', 'Forms', 'Filing & Sorting', 'Nexus Sign', 'PDF Tools']} active="Nexus Sign" activeRail={-1} tabMark={1}>
        <Col gap={10}>
          <Row gap={8} style={{ paddingBottom: 8, borderBottom: '1px solid var(--line)', flexWrap: 'wrap', rowGap: 8 }}>
            <span style={{ fontSize: 10, fontWeight: 700, color: 'var(--ink)', border: '1px solid var(--line)', borderRadius: 6, padding: '4px 7px', whiteSpace: 'nowrap' }}>Lease - Unit 12</span>
            <span style={{ flex: 1, display: 'flex', justifyContent: 'center' }}>
              <Mark n={2}><Row gap={2}><Tab>Document</Tab><Tab active>Recipients & Fields</Tab><Tab>Review & Send</Tab></Row></Mark>
            </span>
            <Row gap={6}><Btn>Back</Btn><Mark n={4}><Btn primary>Next</Btn></Mark></Row>
          </Row>
          <Row style={{ alignItems: 'stretch' }} gap={14}>
            <Card style={{ flex: 1.2, minWidth: 0 }}>
              <Col gap={6}><Line /><Line w="90%" o={0.7} /><Line w="75%" o={0.7} /><Line w="85%" o={0.7} /></Col>
              <div style={{ marginTop: 14 }}>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 9.5, fontWeight: 700, color: solid('purple'), border: `1.5px solid ${solid('purple')}`, borderRadius: 5, padding: '4px 10px', background: soft('purple', 0.08) }}><PenTool size={10} /> Signature</span>
              </div>
            </Card>
            <Mark n={3} style={{ flex: 1, minWidth: 0 }}>
              <Col gap={6} style={{ width: '100%' }}>
                <div style={{ fontSize: 10.5, fontWeight: 800, color: 'var(--ink)' }}>Recipients & Fields</div>
                <Row gap={6} style={{ paddingBottom: 6, borderBottom: '1px solid var(--line)' }}>
                  <span style={{ width: 14, height: 14, borderRadius: '50%', background: solid('purple'), color: '#fff', fontSize: 8, fontWeight: 800, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>1</span>
                  <Col gap={1} style={{ minWidth: 0 }}><span style={{ fontSize: 10, fontWeight: 700, color: 'var(--ink)', whiteSpace: 'nowrap' }}>Ana Ruiz</span><Words>ana@example.com</Words></Col>
                </Row>
                <Row gap={5}><Btn icon={Plus}>Signer</Btn><Btn icon={Plus}>CC (copy only)</Btn></Row>
                <div style={{ fontSize: 9.5, fontWeight: 700, color: 'var(--ink)', marginTop: 2 }}>Fields For</div>
                {[[PenTool, 'Signature'], [Type, 'Initials'], [CalendarDays, 'Date signed']].map(([I, l]) => (
                  <Row key={l} gap={6} style={{ fontSize: 10, color: 'var(--ink)' }}><I size={11} style={{ color: 'var(--muted)' }} />{l}</Row>
                ))}
              </Col>
            </Mark>
          </Row>
        </Col>
      </Frame>
    ),
  },
  items: {
    legend: ['Add - puts an item that is free into your cart (it then reads In Cart)', 'An item that is out says so in words, with the day it is due back', 'The cart bar at the foot of Borrow - click Review and Request, pick a return date for each item, say why you need it and send', 'Overview (My Items) - after the handover, click Confirm Receipt on the item\'s row'],
    render: () => (
      <Frame title="Item Management" tabs={['Overview', 'Borrow']} active="Borrow" markedTab="Overview" activeRail={4} tabMark={4}>
        <Col gap={10}>
          <Row gap={6}>
            <span style={{ flex: 1, minWidth: 0, display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 9.5, color: 'var(--muted)', border: '1px solid var(--line)', borderRadius: 6, padding: '4px 7px', whiteSpace: 'nowrap', overflow: 'hidden' }}><Search size={10} /> Search by name, make, model or serial...</span>
            <Btn>All Types (12)</Btn>
            <Words>8 free now - 12 items</Words>
          </Row>
          <Row style={{ alignItems: 'flex-start' }} gap={14}>
            {[['Dell Latitude 5440', 'Dell Latitude · Escondido', 'add'], ['DeWalt Drill Kit', 'DeWalt DCK240 · Escondido', 'cart'], ['Ford F-150 #3', 'Ford F-150 · Vista', 'out']].map(([t, meta, st]) => (
              <Col key={t} gap={3} style={{ flex: 1, minWidth: 0 }}>
                <div style={{ height: 40, borderRadius: 6, background: 'var(--mist)', marginBottom: 3, display: 'flex', alignItems: 'center', justifyContent: 'center' }}><Package size={16} style={{ color: 'var(--muted)' }} /></div>
                <div style={{ fontSize: 10, fontWeight: 700, color: 'var(--ink)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{t}</div>
                <div style={{ fontSize: 9, color: 'var(--muted)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', paddingBottom: 5, borderBottom: '1px solid var(--line)' }}>{meta}</div>
                <div style={{ marginTop: 3 }}>
                  {st === 'add' ? <Mark n={1}><Btn primary icon={Plus}>Add</Btn></Mark>
                    : st === 'cart' ? <Btn>In Cart</Btn>
                      : <Mark n={2}><Row gap={6}><Words strong color="orange">In Use</Words><Words>Back 12/30/2026</Words></Row></Mark>}
                </div>
              </Col>
            ))}
          </Row>
          <Row gap={8} style={{ borderTop: '1px solid var(--line)', paddingTop: 8 }}>
            <ShoppingCart size={13} style={{ color: 'var(--muted)', flexShrink: 0 }} />
            <Col gap={1} style={{ flex: 1, minWidth: 0 }}>
              <span style={{ fontSize: 10.5, fontWeight: 700, color: 'var(--ink)', whiteSpace: 'nowrap' }}>1 item in your cart</span>
              <Words>DeWalt Drill Kit</Words>
            </Col>
            <Mark n={3}><Btn primary>Review and Request</Btn></Mark>
          </Row>
        </Col>
      </Frame>
    ),
  },
  people: {
    legend: ['People tab - the directory; its menu also holds the Organizational Chart, Investor Chart and Performance', '+ New, then Person - the Add Person sheet opens', 'Who you are adding, their details and who they Report To', 'Job Role (administrators) - it decides their Nexus access; or leave it to set later on the Access tab'],
    render: () => {
      const field = (label, value) => (
        <Col gap={3}>
          <span style={{ fontSize: 9, fontWeight: 700, color: 'var(--ink)', whiteSpace: 'nowrap' }}>{label}</span>
          <div style={{ height: 16, borderRadius: 5, border: '1px solid var(--line)', fontSize: 9, color: 'var(--muted)', display: 'flex', alignItems: 'center', padding: '0 6px', whiteSpace: 'nowrap', overflow: 'hidden' }}>{value}</div>
        </Col>
      );
      return (
        <Frame title="People" tabs={['People', 'Time', 'Hiring', 'Incidents', 'Exits', 'Checklists', 'Analytics', 'Reports', 'Tools']} active="People" activeRail={-1} tabMark={1}>
          <Col gap={10}>
            <Row gap={14} style={{ justifyContent: 'space-between' }}>
              <Words><span style={{ color: 'var(--ink)', fontWeight: 700 }}>48 people</span> - 2 onboarding - 1 on leave today</Words>
              <Mark n={2}><Btn primary icon={Plus}>New</Btn></Mark>
            </Row>
            <Row gap={12} style={{ alignItems: 'stretch' }}>
              <Card style={{ flex: 0.85, minWidth: 0, padding: 0 }}>
                <Row gap={12} style={{ padding: '6px 9px 5px', borderBottom: '1px solid var(--line)' }}>
                  <span style={{ fontSize: 9.5, fontWeight: 700, color: 'var(--ink)', borderBottom: `2px solid ${BRAND}`, paddingBottom: 2 }}>Current</span>
                  <Words>Inactive</Words>
                </Row>
                {[['JL', 'Jordan Lee', 'Site Manager'], ['SP', 'Sam Patel', 'Accountant'], ['RC', 'Riley Chen', 'Leasing Agent']].map(([ini, n, t], i) => (
                  <Row key={n} style={{ padding: '6px 9px', borderBottom: i < 2 ? '1px solid var(--line)' : 'none' }}>
                    <span style={{ width: 20, height: 20, borderRadius: 6, background: 'var(--mist)', color: 'var(--muted)', fontSize: 8, fontWeight: 700, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>{ini}</span>
                    <Col gap={1} style={{ flex: 1, minWidth: 0 }}>
                      <span style={{ fontSize: 10, fontWeight: 600, color: 'var(--ink)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{n}</span>
                      <span style={{ fontSize: 9, color: 'var(--muted)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{t}</span>
                    </Col>
                    <span style={{ width: 6, height: 6, borderRadius: '50%', background: solid('green'), flexShrink: 0 }} />
                  </Row>
                ))}
              </Card>
              <Card style={{ flex: 1.3, minWidth: 0, boxShadow: '-8px 0 18px rgba(15,23,42,.08)' }}>
                <Col gap={8}>
                  <div style={{ fontSize: 11, fontWeight: 800, color: 'var(--ink)' }}>Add Person</div>
                  <Mark n={3} block>
                    <Col gap={7}>
                      <span style={{ fontSize: 9, fontWeight: 700, color: 'var(--ink)' }}>Who Are You Adding?</span>
                      <Row gap={4} style={{ alignItems: 'stretch' }}>
                        {['Employee', 'Independent Contractor', 'External', 'Guest'].map((k, i) => (
                          <span key={k} style={{ flex: 1, minWidth: 0, fontSize: 8.5, fontWeight: 700, lineHeight: 1.2, padding: '4px 5px', borderRadius: 5, border: `1px solid ${i === 0 ? BRAND : 'var(--line)'}`, color: i === 0 ? BRAND_INK : 'var(--muted)' }}>{k}</span>
                        ))}
                      </Row>
                      <Row gap={8} style={{ alignItems: 'flex-start' }}>
                        <div style={{ flex: 1, minWidth: 0 }}>{field('First Name', 'Ana')}</div>
                        <div style={{ flex: 1, minWidth: 0 }}>{field('Reports To', 'No reporting line')}</div>
                      </Row>
                    </Col>
                  </Mark>
                  <Mark n={4} block>{field('Job Role', 'Set later on the Access tab')}</Mark>
                  <Row gap={6} style={{ justifyContent: 'flex-end' }}><Btn>Cancel</Btn><Btn primary>Add Employee</Btn></Row>
                </Col>
              </Card>
            </Row>
          </Col>
        </Frame>
      );
    },
  },
  support: {
    legend: ['Search for help, or ask a question - Ask Nexus writes an answer from this guide and the Knowledge Base', 'Submit a Ticket - help from any team', 'How Do I... - the common requests, each with a button straight to the screen', 'Your tickets - Open Tickets, Tickets I\'m Following and Closed Tickets; click a row to follow up'],
    render: () => (
      <Frame title="Help Center" activeRail={5}>
        <Col gap={12}>
          <Mark n={1} block>
            <Row gap={6} style={{ border: '1px solid var(--line)', borderRadius: 9, padding: '4px 4px 4px 10px', background: 'var(--card)' }}>
              <Search size={12} style={{ color: 'var(--muted)', flexShrink: 0 }} />
              <span style={{ flex: 1, minWidth: 0, fontSize: 10.5, color: 'var(--muted)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>Search for help, or ask a question</span>
              <Btn primary icon={Sparkles}>Ask Nexus</Btn>
            </Row>
          </Mark>
          <Row gap={8} style={{ alignItems: 'stretch' }}>
            {[[Ticket, 'Submit a Ticket'], [Sparkles, 'Ask Nexus'], [BookOpen, 'Documentation'], [GraduationCap, 'Knowledge Base & Training']].map(([I, t], i) => {
              const card = (
                <Card style={{ padding: 7, width: '100%', boxSizing: 'border-box' }}>
                  <span style={{ width: 20, height: 20, borderRadius: 6, background: 'var(--mist)', border: '1px solid var(--line)', display: 'flex', alignItems: 'center', justifyContent: 'center', marginBottom: 6 }}><I size={11} style={{ color: 'var(--ink)' }} /></span>
                  <div style={{ fontSize: 9.5, fontWeight: 700, color: 'var(--ink)', lineHeight: 1.25 }}>{t}</div>
                  <div style={{ marginTop: 5 }}><Line w="85%" o={0.6} /></div>
                </Card>
              );
              return i === 0
                ? <Mark key={t} n={2} style={{ flex: 1, minWidth: 0 }}>{card}</Mark>
                : <div key={t} style={{ flex: 1, minWidth: 0, display: 'flex' }}>{card}</div>;
            })}
            <Mark n={3} style={{ flex: 1.3, minWidth: 0 }}>
              <Card style={{ padding: 7, width: '100%', boxSizing: 'border-box' }}>
                <Row gap={5} style={{ marginBottom: 5 }}>
                  <CircleHelp size={11} style={{ color: 'var(--ink)', flexShrink: 0 }} />
                  <span style={{ fontSize: 9.5, fontWeight: 700, color: 'var(--ink)', whiteSpace: 'nowrap' }}>How Do I...</span>
                </Row>
                <Col gap={3}>
                  {['Request Time Off', 'Submit a Reimbursement', 'Make a Purchase Request', 'Fix My Time Sheet'].map((q) => (
                    <span key={q} style={{ fontSize: 8.5, color: 'var(--ink)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', paddingBottom: 2, borderBottom: '1px solid var(--line)' }}>{q}</span>
                  ))}
                </Col>
              </Card>
            </Mark>
          </Row>
          <Mark n={4} block>
            <Card style={{ padding: 8 }}>
              <Row gap={8} style={{ marginBottom: 7 }}>
                <Row gap={2} style={{ background: 'var(--mist)', borderRadius: 7, padding: 2, flexShrink: 0 }}>
                  {[['Open Tickets', 1], ['Tickets I\'m Following', 0], ['Closed Tickets', 4]].map(([t, n], i) => (
                    <span key={t} style={{ fontSize: 9, fontWeight: 700, padding: '3px 7px', borderRadius: 5, whiteSpace: 'nowrap', background: i === 0 ? 'var(--card)' : 'transparent', color: i === 0 ? 'var(--ink)' : 'var(--muted)' }}>{t} <span style={{ color: 'var(--muted)', fontWeight: 600 }}>{n}</span></span>
                  ))}
                </Row>
                <span style={{ marginLeft: 'auto', minWidth: 0, display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 9, color: 'var(--muted)', border: '1px solid var(--line)', borderRadius: 6, padding: '3px 7px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}><Search size={9} style={{ flexShrink: 0 }} /> Search ticket # or title...</span>
              </Row>
              <Row style={{ paddingTop: 6, borderTop: '1px solid var(--line)' }}>
                <span style={{ fontSize: 10, fontWeight: 800, color: 'var(--ink)' }}>#000231</span>
                <span style={{ flex: 1, minWidth: 0, fontSize: 10, color: 'var(--ink)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>Laptop will not charge</span>
                <Words strong color="blue">Open</Words>
                <Words>Expect a reply by 12/23/2026 2:00 PM</Words>
              </Row>
            </Card>
          </Mark>
        </Col>
      </Frame>
    ),
  },
  access: {
    legend: ['Settings > People & Access', 'Search for the person and click them - their access opens in a sheet', 'Job Role - the baseline set of modules; Change Role gives them another', 'Extra Groups - Add to a group for more; each module\'s level (Viewer, Editor or Full) is set on the group, and What They Can Do shows the result'],
    render: () => {
      const head = (t, n) => <span style={{ fontSize: 9, fontWeight: 700, color: 'var(--muted)', whiteSpace: 'nowrap' }}>{t}{n != null && <span style={{ fontWeight: 600, marginLeft: 5 }}>{n}</span>}</span>;
      return (
        <Frame title="Settings" tabs={['General', 'Tools', 'Logs']} active="General" activeRail={-1}>
          <Row gap={18} style={{ alignItems: 'stretch' }}>
            <Col gap={8} style={{ width: 78, flexShrink: 0, paddingTop: 2 }}>
              {['Companies', 'Locations', 'People & Access', 'Security'].map((s) => (s === 'People & Access'
                ? <Mark key={s} n={1}><span style={{ fontSize: 9.5, fontWeight: 700, color: BRAND_INK, whiteSpace: 'nowrap' }}>{s}</span></Mark>
                : <span key={s} style={{ fontSize: 9.5, color: 'var(--muted)', whiteSpace: 'nowrap' }}>{s}</span>))}
            </Col>
            <Col gap={7} style={{ flex: 1, minWidth: 0 }}>
              <Row gap={2} style={{ flexWrap: 'wrap', rowGap: 4 }}>
                {['People', 'Groups', 'Shared Roles', 'Matrix'].map((t) => <Tab key={t} active={t === 'People'}>{t}</Tab>)}
              </Row>
              <Mark n={2} block>
                <Col gap={0}>
                  <Row gap={5} style={{ border: '1px solid var(--line)', borderRadius: 7, padding: '4px 7px', fontSize: 9.5, color: 'var(--muted)', background: 'var(--card)', marginBottom: 3 }}><Search size={10} /> Search anyone...</Row>
                  {[['Jordan Lee', 'Site Manager · +1 group'], ['Sam Patel', 'Accountant'], ['Riley Chen', 'Leasing Agent']].map(([n, r], i) => (
                    <Col key={n} gap={1} style={{ padding: '5px 6px', borderRadius: 6, background: i === 0 ? 'var(--mist)' : 'transparent' }}>
                      <span style={{ fontSize: 10, fontWeight: 700, color: 'var(--ink)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{n}</span>
                      <span style={{ fontSize: 8.5, color: 'var(--muted)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{r}</span>
                    </Col>
                  ))}
                </Col>
              </Mark>
            </Col>
            <Card style={{ flex: 0.95, minWidth: 0, boxShadow: '-8px 0 18px rgba(15,23,42,.08)' }}>
              <Col gap={6}>
                <div style={{ fontSize: 10.5, fontWeight: 800, color: 'var(--ink)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>Access - Jordan Lee</div>
                {head('Job Role')}
                <Mark n={3} block>
                  <Row gap={6}><span style={{ flex: 1, minWidth: 0, fontSize: 10, fontWeight: 700, color: 'var(--ink)', whiteSpace: 'nowrap' }}>Site Manager</span><Btn>Change Role</Btn></Row>
                </Mark>
                {head('Extra Groups', 1)}
                <span style={{ fontSize: 10, fontWeight: 600, color: 'var(--ink)' }}>Accounting</span>
                <Mark n={4} block>
                  <div style={{ height: 16, borderRadius: 5, border: '1px solid var(--line)', fontSize: 9, color: 'var(--muted)', display: 'flex', alignItems: 'center', padding: '0 6px', whiteSpace: 'nowrap' }}>Add to a group...</div>
                </Mark>
                {head('What They Can Do', '2 modules')}
                {[['Tasks', 'Editor', 'From their job role'], ['Accounting', 'Viewer', 'From Accounting']].map(([m, l, from]) => (
                  <Row key={m} gap={6} style={{ paddingTop: 3, borderTop: '1px solid var(--line)' }}>
                    <span style={{ flex: 1, minWidth: 0, fontSize: 9.5, fontWeight: 600, color: 'var(--ink)', whiteSpace: 'nowrap' }}>{m}</span>
                    <Words strong>{l}</Words>
                    <Words>{from}</Words>
                  </Row>
                ))}
              </Col>
            </Card>
          </Row>
        </Frame>
      );
    },
  },
};

// eslint-disable-next-line react-refresh/only-export-components
export const shotLegend = (key) => SHOTS[key]?.legend || [];

export default function DocShot({ shot }) {
  const Shot = SHOTS[shot]?.render;
  return Shot ? <Shot /> : null;
}
