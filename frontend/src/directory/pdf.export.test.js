// The viewer is in California for this file: after 4 PM there the UTC day is
// already tomorrow, which is what the export's file name used to carry.
process.env.TZ = 'America/Los_Angeles';

import { describe, it, expect, vi, afterEach } from 'vitest';

// Safari (and any engine on newer CLDR data) puts a narrow no-break space,
// U+202F, before AM / PM. Helvetica cannot draw it, and pdf-lib throws rather
// than drop it - so the time is fed in that form here.
const NARROW = '\u202f';
vi.mock('../lib/datetime', async (orig) => ({ ...(await orig()), formatDateTime: () => `12/29/2026, 5:30${NARROW}PM` }));

const { directoryPdfBytes, exportDirectoryPdf, ascii } = await import('./pdf');

const P = (email, name, dept, mgr = '') => ({
  email, name, firstName: name.split(' ')[0], lastName: name.split(' ')[1] || '', department: dept, managerEmail: mgr,
  managerName: '', departmentRole: '', jobTitle: 'Analyst', companyName: 'Greens Co', location: 'Escondido Office',
  city: 'Escondido', state: 'CA', mobile: '(760) 555-0101', officePhone: '',
});
const people = [P('bo@x', 'Bo Boss', 'Accounting'), P('sam@x', 'Sam Staff', 'Accounting', 'bo@x')];

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('directory PDF export (People review, 12/29/2026)', () => {
  it('draws the title and the footer when the time carries a narrow no-break space', async () => {
    const bytes = await directoryPdfBytes({ people, companyName: 'Greens Global' });
    expect(String.fromCharCode(...bytes.slice(0, 5))).toBe('%PDF-');
    expect(ascii(`5:30${NARROW}PM`)).toBe('5:30 PM');             // a plain space, not "5:30PM"
  });

  it('names the file with the viewer\'s own day, not the UTC day', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-30T01:30:00Z'));           // 12/29/2026, 5:30 PM Pacific
    const names = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function () { names.push(this.download); });
    const realCreate = URL.createObjectURL, realRevoke = URL.revokeObjectURL;
    URL.createObjectURL = () => 'blob:x'; URL.revokeObjectURL = () => {};
    try { await exportDirectoryPdf({ people }); } finally { URL.createObjectURL = realCreate; URL.revokeObjectURL = realRevoke; }
    expect(names).toEqual(['directory-2026-12-29.pdf']);
  });
});
