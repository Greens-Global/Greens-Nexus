// Today where the company works (Pacific), as YYYY-MM-DD - the day the server
// judges hiring dates by (hr_life_events._today). The browser's UTC day is
// already tomorrow after 4 PM in California.
export function pacificToday(now = new Date()) {
  return new Date(now).toLocaleString('sv-SE', { timeZone: 'America/Los_Angeles' }).slice(0, 10);
}
