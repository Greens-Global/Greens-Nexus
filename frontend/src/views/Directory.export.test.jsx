// The viewer is in California for this file: after 4 PM there the UTC day is
// already tomorrow, which is what the export's file name used to carry.
process.env.TZ = 'America/Los_Angeles';

import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';

// Contact Directory > Export CSV (People review, 12/29/2026): a manager's
// file goes through the guarded writer (operations/csv.js) and is named with
// the viewer's own day.

const PEOPLE = [
  { email: 'bo@x.com', name: 'Bo Boss', firstName: 'Bo', lastName: 'Boss', jobTitle: '=cmd', department: 'Accounting',
    departmentRole: 'lead', company: 'co1', companyName: 'Greens Co', managerEmail: '', managerName: '', mobile: '+919876543210',
    officePhone: '(760) 555-0100', photoUrl: '', status: 'active', timeZone: 'America/Los_Angeles', availability: null, location: 'Escondido Office' },
];
vi.mock('../contexts/RoleContext', async (importOriginal) => ({
  ...(await importOriginal()),
  useRole: () => ({ can: () => true, myGrantedModules: new Set(), myEmail: 'sam@x.com', isExternal: false }),
}));
vi.mock('../api', () => ({ api: {
  getContactDirectory: () => Promise.resolve({ people: PEOPLE, departments: [], companies: [{ id: 'co1', name: 'Greens Co' }], me: 'sam@x.com' }),
  getTeamsPresence: () => Promise.resolve({ enabled: false }),
} }));
const downloadCsv = vi.fn();
vi.mock('../operations/csv', async (orig) => ({ ...(await orig()), downloadCsv: (...a) => downloadCsv(...a) }));

const { default: Directory } = await import('./Directory');
const { toCsv } = await import('../operations/csv');

afterEach(() => { vi.useRealTimers(); cleanup(); downloadCsv.mockClear(); });

describe('Contact Directory - Export CSV', () => {
  for (const embedded of [false, true]) {
    it(`${embedded ? 'in Team' : 'on its own page'}: the guarded writer, named with the local day`, async () => {
      render(<Directory embedded={embedded} />);
      const button = await screen.findByText('Export CSV');
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-30T01:30:00Z'));         // 12/29/2026, 5:30 PM Pacific
      fireEvent.click(button);
      expect(downloadCsv).toHaveBeenCalledTimes(1);
      const [name, columns, rows] = downloadCsv.mock.calls[0];
      expect(name).toBe('directory-2026-12-29.csv');
      expect(columns).toEqual(['Name', 'Title', 'Department', 'Company', 'Email', 'Work Phone', 'Mobile', 'Other Numbers', 'Reports To', 'Office', 'City', 'State', 'Country']);
      // A title that starts with "=" and a mobile that starts with "+" are written as text.
      expect(toCsv(columns, rows).split('\r\n')[1]).toBe("Bo Boss,'=cmd,Accounting,Greens Co,bo@x.com,'+1 (760) 555-0100,'+91 98765 43210,,,Escondido Office,,,");
    });
  }
});
