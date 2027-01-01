// What a person's own AI assistant reaches in Nexus, in words (Neil,
// 12/24/2026: "control shifts and other aspects through Claude or ChatGPT").
// ONE place for the two screens that say it before someone connects - the
// Allow page (views/ConnectAi.jsx) and My Profile > Security
// (components/NexusMcpTokens.jsx) - so they never disagree. The server says
// what this person's own access adds (`marketing`, `areas` from
// routers/nexus_mcp.areas); nothing here decides access.

function list(items) {
  if (items.length < 2) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/** "your tasks, tickets, the Knowledge Base and your schedule" */
export function readsWords(info) {
  const a = info?.areas || {};
  const items = ['your tasks', 'tickets', 'the Knowledge Base'];
  if (a.schedule >= 1) items.push('your schedule');
  if (a.schedule >= 2) items.push('the Shift Planner for your teams');
  if (a.approvals) items.push('what waits on you in Approvals');
  if (a.timeSheets >= 1) items.push('your Time Sheet');
  if (a.timeSheets >= 2) items.push('your people\u2019s Time Sheets (hours, never pay)');
  if (a.operations) items.push('your facilities\u2019 unit counts');
  if (info?.marketing > 0) items.push('your locations\u2019 Google reviews');
  return list(items);
}

/** What Can Make Changes adds, as sentences. */
export function changesWords(info) {
  const a = info?.areas || {};
  const out = [`It may also add tasks, comments and notes, and - after showing you a preview you agree to - assign tasks, file tickets and reply to them${info?.marketing > 1 ? ', and answer Google reviews in public' : ''}.`];
  if (a.schedule >= 3) out.push('It may draft changes to your teams\u2019 schedule - nobody is told and the team sees nothing until you share them; sharing shows you every change first.');
  if (a.timeOff) out.push('It may approve or decline your team\u2019s time off, one request at a time, after a preview.');
  if (a.timeSheets >= 2) out.push('It may mark your people out and fix their Time Sheets, one change at a time, after a preview; they are told at once.');
  const never = ['tickets', 'ticket replies'];
  if (a.schedule >= 3) never.push('a shared schedule');
  if (a.timeOff) never.push('a time off decision');
  if (a.timeSheets >= 2) never.push('a Time Sheet change');
  out.push(`Undo works for 15 minutes; ${list(never)} cannot be taken back.`);
  return out.join(' ');
}
