// Who may edit a portfolio itself - its name, owner, place in the tree,
// archive and delete (Neil, 12/16/2026): its owner and a Manager. The same
// rule as the server's `_may_run_portfolio` (routers/task_projects.py), which
// is the one that decides; this only keeps the button from people it would
// refuse. With nobody named, whoever made it is the owner, as there.
// Filing projects in a portfolio is not part of it.
export function mayEditPortfolio(pf, myEmail, isManager) {
  if (isManager) return true;
  const me = (myEmail || '').trim().toLowerCase();
  const owner = ((pf?.ownerId || '').trim() || (pf?.createdBy || '').trim()).toLowerCase();
  return !!me && me === owner;
}
