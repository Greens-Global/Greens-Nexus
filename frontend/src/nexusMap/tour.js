// The Map's own tour (Round 2, Neil 12/09/2026: "a two-minute tour"), run by
// What's New's guided-tour engine (changelogLifecycle TourHost) as a LOCAL
// tour: nothing is fetched and nothing is recorded when it ends. Each step
// points at a part of the map by its data-tour mark or class.
export const TOUR = {
  id: 'nexus-map',
  local: true,
  title: 'The Map',
  steps: [
    {
      title: 'Every Module, by the Left Menu',
      selector: '[data-tour="nxmap-canvas"]',
      body: 'Each circle is a module from the left menu, under the same headings. A bigger circle is a bigger module.',
    },
    {
      title: 'Pick a Module',
      selector: '.nxmap-node.is-module',
      body: 'Pick any module, or rest the pointer on it. Lines draw to the modules it works with, and an arrowhead shows which way things flow.',
    },
    {
      title: 'Gets From and Gives To',
      selector: '[data-tour="nxmap-overview"]',
      body: 'This panel then says it in words: what the module gets from the others ("people from People"), what it gives them, its pages, and what changed in it lately. Follow a module here to hear in the bell when an update touches it.',
    },
    {
      title: 'Under Every Module',
      selector: '.nxmap-node.is-foundation',
      body: 'What every module stands on: the server, the database, file storage and the work Nexus does by itself.',
    },
    {
      title: 'Outside Systems',
      selector: '.nxmap-node.is-system',
      body: 'The products Nexus talks to, such as Microsoft 365, Sage Intacct and Cubby, drawn with a dashed circle.',
    },
    {
      title: 'Changes',
      selector: '[data-tour="nxmap-changes"]',
      body: 'Changes follows every change on its way: being built (orange), testing on the dev site (a dashed ring) and live (a filled ring). Every update in What\'s New also has See on the Map, which lights the modules it changed.',
    },
  ],
};
