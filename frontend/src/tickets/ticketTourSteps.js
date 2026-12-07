// Ticket module guided tour - same shape and purpose as the Task module's
// (tasks/taskTourSteps.js): a step list built from what the viewer can
// actually reach, filtered by a `when` predicate before GuidedTour ever sees
// it, so a step never spotlights chrome that doesn't exist on this layout.
//
// Rendered by GuidedTour (components/GuidedTour.jsx) via TicketsView, which
// spotlights [data-tour="<target>"]. This file only decides WHAT to say and
// in WHICH order.
//
// Step shape (GuidedTour's contract):
//   target - the data-tour value to spotlight; null centers the card
//   before - run before locating the element (switch scope/view, …)
//   when   - OUR addition, filtered out here so GuidedTour never sees it
//
// No Manage step: the module's admin surface moved to the Admin module in
// full (Pranshu, Sep 9 2026) - there is no Manage button left in Tickets to
// point at.

/**
 * @param {object} ctx
 * @param {(k: string) => void} ctx.setQueue   open a queue tab (mine / unassigned / …)
 * @param {(k: string) => void} ctx.setView    switch the List / Board / Reports view
 * @param {boolean}             ctx.isMobile   phone layout (toolbar is hidden, Create is the floating +)
 */
export function buildTicketTourSteps({ setQueue, setView, isMobile }) {
  const steps = [
    {
      target: 'ticket-scope',
      before: () => { setQueue('mine'); setView('list'); },
      title: 'Mine is where a day starts',
      body: 'Mine sorts your tickets by whose move it is. Your Move needs you now; In Progress is yours with the clock running; Waiting is with someone else and comes back to Your Move by itself on its day. Unassigned has nobody on it yet. The rest are the same tickets cut other ways, and a view you save becomes a queue too.',
    },
    {
      // What is different from the desk people learned (12/05/2026) - said
      // once, plainly, so nobody goes looking for a button that moved.
      target: null,
      title: 'What Changed',
      body: 'Mine opens first and leads the bar; Needs Reply and every other queue are still here. A ticket has no Done button any more - each change saves as you make it, with Undo. A ticket you set to waiting comes back to Your Move after two business days unless you pick another day, and nothing is ever closed for you.',
    },
    {
      target: 'ticket-views',
      when: () => !isMobile,
      before: () => setView('list'),
      title: 'List or Board, and Reports',
      body: 'View shows the queue as the sortable List you land on or as a Board of columns you drag between - and holds the side pane, grouping and the columns you see. Reports, the last tab in the bar above, charts volume, SLA performance and where time is going - useful for a desk lead, not just an individual agent.',
    },
    {
      target: 'ticket-create',
      when: () => !isMobile,
      title: 'Raising a ticket',
      body: 'New walks you through picking a type, then only the fields that type needs. Some types route to an approver before anyone can be assigned; Facility and IT requests can attach a screen recording of the problem right from the form.',
    },
    {
      target: 'ticket-toolbar',
      when: () => !isMobile,
      title: 'Search, filter, and save the combination',
      body: 'Search checks the title, description and even the app named on the ticket. Filters narrows by status, priority, type, SLA, department, service area or assignee. More (the three dots) holds your saved views - Save Current View keeps what you have on screen under Other Queues - and Export.',
    },
    {
      target: 'ticket-body',
      before: () => setView('list'),
      title: 'Working a ticket',
      body: isMobile
        ? 'Tap a ticket to open it. The line under its title says whose move it is and what happens next, the conversation is the page and the reply box is always at the foot. Send and Wait hands it to the requester with the day it comes back; Send and Resolve finishes it. Search sits under the tabs, and the filter button in the bar below narrows the list.'
        : 'Click a row - or press ↓ and Enter - to open it. The line under its title says whose move it is and what happens next, the conversation is the page and the reply box is always there. Send and Wait hands it to the requester with the day it comes back; Send and Resolve finishes it. Every field saves as you change it. R replies, N adds a note, E resolves and ? lists every key. The View menu can open tickets in a side pane beside the list instead of over it.',
    },
  ];

  steps.push({
    target: 'ticket-scope',
    before: () => { setQueue('mine'); setView('list'); },
    title: 'That is the tour',
    body: 'Day to day you will be in Mine, working down Your Move, with Unassigned beside it for what nobody has picked up. You can run this again any time from the profile menu\'s Tour row.',
  });

  // `when` is ours, not GuidedTour's - strip it so the component only ever
  // receives the shape it documents.
  return steps
    .filter((s) => (typeof s.when === 'function' ? s.when() : true))
    // eslint-disable-next-line no-unused-vars
    .map(({ when, ...step }) => step);
}
