// HR & Compliance Reminders (Sep 2026) - when the daily HR reminder scan
// warns people about visa expiry, contract ends, new starters, expiring HR
// documents and stalled signature requests. The days used to be hard-coded in
// backend/reminders.py; the admin picks them here now (backend
// hr_reminder_config.py + routers/hr_reminder_settings.py, which also decides
// who may save and reports it as `canEdit`).
//
// Written for an HR person, not an engineer. The panel itself is shared with
// Equipment Reminders - see ReminderSettingsPanel.jsx.
import { api } from '../api';
import ReminderSettingsPanel, { beforeLabel, afterLabel } from './ReminderSettingsPanel';

const BEFORE = { field: 'daysBefore', label: 'Remind before the date', min: 0, format: beforeLabel };
const LEAD = { field: 'leadDays', label: 'Tell HR', suffix: n => (n === 1 ? 'day before' : 'days before'), min: 0, max: 90 };
const AFTER = { field: 'daysAfter', label: 'Keep reminding after it expires', min: 1, format: afterLabel };

// Display order + copy.
const ROWS = [
  { key: 'rightToWork', title: 'Visa & Right-to-Work Expiry', lists: [BEFORE, AFTER],
    what: 'An employee\'s visa or right-to-work document is about to expire.',
    who: 'Goes to the HR team (everyone with access to People).' },
  { key: 'contractEnd', title: 'Contract End', lists: [BEFORE],
    what: 'A contractor\'s contract is about to end.',
    who: 'Goes to the HR team.' },
  { key: 'newStarter', title: 'New Starter', lists: [BEFORE],
    what: 'Someone being onboarded is about to start.',
    who: 'Goes to the HR team and the new starter\'s manager.' },
  { key: 'documentExpiry', title: 'HR Document Expiry', lists: [BEFORE],
    what: 'An HR document uploaded with an expiry date is about to expire.',
    who: 'Goes to the HR team.' },
  { key: 'esignExpiring', title: 'Signature Request Expiring', lists: [BEFORE],
    what: 'A signature request is still unsigned and close to its expiry date.',
    who: 'Goes to the person who sent the request.' },
  { key: 'esignChase', title: 'Signature Chase',
    what: 'Someone has not signed a request they were sent.',
    who: 'Goes to the person who still needs to sign (bell and email). After the last nudge, the sender is told the reminders have stopped.',
    nums: [
      { field: 'firstNudgeAfterDays', label: 'Nudge after', suffix: 'quiet days', min: 1, max: 30 },
      { field: 'maxNudges', label: 'Stop after', suffix: n => (n === 1 ? 'nudge' : 'nudges'), min: 0, max: 10 },
    ] },
  { key: 'vacationEligible', title: 'Vacation Eligibility', off: 'Off - HR is not told.',
    what: 'A California employee is about to start earning vacation (after 1 year), or to earn more of it (after 3 and 5 years). QuickBooks does not change the rate by itself.',
    who: 'Goes to the head of HR as a task, with an email and a notification. The email comes again on the day if the task is still open.',
    nums: [LEAD] },
  { key: 'k401Eligible', title: '401(k) Eligibility', off: 'Off - HR is not told.',
    what: 'A California employee can join the 401(k): at least 21, a year of service with 1,000 hours, from the first day of the next plan quarter. Someone short of the hours is a task to check them.',
    who: 'Goes to the head of HR, the same way.',
    nums: [LEAD] },
  { key: 'healthEligible', title: 'Health Insurance Eligibility', off: 'Off - HR is not told.',
    what: 'A California employee who works 30 or more hours a week can be covered: the first of the month after 60 days of employment.',
    who: 'Goes to the head of HR, the same way.',
    nums: [LEAD] },
  { key: 'anniversaryNote', title: 'Work Anniversary', off: 'Off - nobody is congratulated.',
    what: 'A California employee has a work anniversary. The note also tells them when their vacation goes up. A start date of January 1 is left out: People uses it when the real day is not known.',
    who: 'Goes to the employee, as an email from Human Resources and a notification.' },
  { key: 'recordAudit', title: 'Records Audit',
    what: 'Someone\'s record is missing something HR must have on file (picture ID, manager, start date, emergency contact, verified work authorization) or one of their documents has expired. Checked every morning.',
    who: 'Goes to the company\'s HR department head and backup (else its HR contact, else the Super Administrators) - one notification per company, updated until it is fixed. People > Records Audit lists everyone.' },
  { key: 'hiringStalled', title: 'Hiring Steps Waiting',
    what: 'A new hire has not sent their details form, an offer letter or hiring packet is waiting for Verify And Send, or a signed offer\'s hiring packet has not started. Also a candidate in Decision with no final call, an offer that expired or was declined, and someone already in People whose card is still open. Checked every morning.',
    who: 'Goes to whoever verifies it and the HR person who started it (else the company\'s HR department head and backup) - one notification per person, updated until nothing waits. Nothing is sent to the candidate.',
    nums: [
      { field: 'afterDays', label: 'Remind after', suffix: n => (n === 1 ? 'quiet day' : 'quiet days'), min: 1, max: 30 },
    ] },
  { key: 'hiringPacket', title: 'Hiring Paperwork Reminders',
    what: 'A new hire has not sent their details form or signed their hiring packet. Checked every morning, from the day after it went out, until it is done.',
    who: 'Goes to the new hire: one email a day to their personal address, and a short text when texting is on for the company. It stops once the packet is signed, declined, expired or voided.' },
  { key: 'firstDayEmail', title: 'First Day Email', off: 'Off - new people do not get this email.',
    what: 'A new person starts today. Sent from 6 AM their time, once they have a work account and a manager on their record.',
    who: 'Goes to their work email: first steps, required training for their department, their apps, and who to ask for help.' },
  { key: 'iphoneApp', title: 'Nexus iPhone App Link', off: 'Off - the email says how to add Nexus to the home screen.',
    what: 'Adds the App Store link to the First Day Email. Turn it on once Apple has released the app - until then the email explains how to add Nexus to the home screen.',
    who: 'Goes to new people, inside the First Day Email.' },
];

export default function HrReminderSettings() {
  return (
    <ReminderSettingsPanel load={api.getHrReminderSettings} save={api.updateHrReminderSettings} rows={ROWS}
      intro="Nexus checks every morning and sends a reminder to the notification bell on each day you pick. Each reminder goes out at most once a day. Changes apply from the next check - days that have already passed are never sent late."
      lockedNote="You can see these settings. Only a Super Administrator or someone with Full access to People can change them." />
  );
}
