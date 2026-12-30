import { describe, it, expect } from 'vitest';
import { directoryPdfBytes, ascii, COLUMNS } from './pdf';

// The contact sheet actually RUNS pdf-lib: the failure it guards against is
// a character outside WinAnsi (an em dash in a title, an emoji in a name)
// throwing partway through and failing the whole export for one odd value.
const P = (email, name, dept, mgr = '', extra = {}) => ({
  email, name, firstName: name.split(' ')[0], lastName: name.split(' ')[1] || '', department: dept, managerEmail: mgr,
  managerName: '', departmentRole: '', jobTitle: 'Analyst', companyName: 'Greens Co', location: 'Escondido Office',
  city: 'Escondido', state: 'CA', mobile: '(760) 555-0101', officePhone: '', ...extra,
});

describe('directory PDF', () => {
  it('writes a multi-page contact sheet with the reporting outline and survives odd characters', async () => {
    const bo = P('bo@x', 'Bo Boss', 'Accounting', '', { departmentRole: 'lead', jobTitle: 'Controller — Finance 💼' });
    const people = [bo, P('sam@x', 'Sam “S” Staff', 'Accounting', 'bo@x', { managerName: 'Bo Boss', otherPhones: ['Work Mobile', 'WhatsApp', 'Other'].map((kind, i) => ({ kind, number: `+1 (555) 010-014${i}` })) }), P('lee@x', 'Lee Leave', 'IT', 'bo@x', { managerName: 'Bo Boss', companyName: 'Other Co' }),
      P('solo@x', 'Sol Solo', '')];
    const bytes = await directoryPdfBytes({ people, companyName: 'Greens Global', scope: 'Office: Escondido', generatedAt: new Date('2026-10-10T17:30:00Z') });
    expect(String.fromCharCode(...bytes.slice(0, 5))).toBe('%PDF-');
    expect(bytes.length).toBeGreaterThan(2000);
    // Two pages: the sheet and the reporting-line outline.
    const { PDFDocument } = await import('pdf-lib');
    const back = await PDFDocument.load(bytes);
    expect(back.getPageCount()).toBe(2);
    expect(back.getTitle()).toBe('Directory');
  });
  it('maps typography to ASCII and drops what Helvetica cannot draw', () => {
    expect(ascii('Controller — “Finance” 💼…')).toBe('Controller - "Finance" ...');
    expect(ascii('José Müller · Zoë')).toBe('José Müller · Zoë');      // Latin-1 is in WinAnsi: keep it
    expect(ascii('Łukasz Şahin 王')).toBe('ukasz Sahin ');             // accent dropped where it decomposes, else dropped
  });
  // One way to read a phone number (Neil, 12/29/2026): the sheet shows it as
  // the screen does, and the columns have room for it at every width.
  it('shows numbers in the standard form, by the person\'s country, and has room for them', async () => {
    const col = (cols, header) => cols.find((c) => c.header === header);
    const cols = COLUMNS(true, true);
    const p = P('bo@x', 'Bo Boss', 'Accounting', '', { mobile: '9876543210', officePhone: '+17605550100', country: 'IN', otherPhones: [{ kind: 'Home', number: '+917595898853' }] });
    expect(col(cols, 'Mobile').get(p)).toBe('+91 98765 43210');
    expect(col(cols, 'Work Phone').get(p)).toBe('+1 (760) 555-0100');   // its own code wins
    expect(col(cols, 'Other Numbers').get(p)).toBe('Home +91 75958 98853');
    expect(col(cols, 'Mobile').get({ mobile: '555-0101 x2' })).toBe('555-0101 x2');   // not understood: as stored
    // "+1 (760) 555-0101" in 8.5pt Helvetica, inside its 4pt padding, with every optional column showing.
    const { PDFDocument, StandardFonts } = await import('pdf-lib');
    const font = await (await PDFDocument.create()).embedFont(StandardFonts.Helvetica);
    const sum = cols.reduce((a, c) => a + c.w, 0);
    for (const header of ['Mobile', 'Work Phone']) {
      expect((col(cols, header).w / sum) * (792 - 72) - 8).toBeGreaterThan(font.widthOfTextAtSize('+1 (760) 555-0101', 8.5));
    }
  });
});
