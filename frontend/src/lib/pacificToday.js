// Today where the company works (Pacific), as YYYY-MM-DD - the day the server
// judges hiring dates by (hr_life_events._today). The browser's UTC day is
// already tomorrow after 4 PM in California.
export function pacificToday(now = new Date()) {
  return new Date(now).toLocaleString('sv-SE', { timeZone: 'America/Los_Angeles' }).slice(0, 10);
}

/** The same day as a Date (midnight, this browser's clock), for date arithmetic by parts. */
export function pacificDate(now = new Date()) {
  const [y, m, d] = pacificToday(now).split('-').map(Number);
  return new Date(y, m - 1, d);
}
