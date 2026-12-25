import { describe, it, expect } from 'vitest';
import { getSchema, generateHTML, generateJSON } from '@tiptap/core';
import { BODY_EXTENSIONS } from './docBuilderSchema';

// The offer letter (backend/offer_letter.py): the editor must keep what makes
// it leave a row out, or saving an edit would print blank rows.
const cell = (text) => ({ type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
const DOC = { type: 'doc', content: [
  { type: 'paragraph', attrs: { hideEmpty: true }, content: [{ type: 'text', text: '{{company_address}}' }] },
  { type: 'table', attrs: { borders: 'rows' }, content: [
    { type: 'tableRow', attrs: { hideEmpty: true }, content: [cell('Work Location'), cell('{{work_location}}')] },
    { type: 'tableRow', content: [cell('Position'), cell('{{job_title}}')] }] }] };

describe('Hide When Empty and Lines Between Rows', () => {
  it('survive a save and a copy-paste in the editor', () => {
    const saved = getSchema(BODY_EXTENSIONS).nodeFromJSON(DOC).toJSON();
    const pasted = generateJSON(generateHTML(saved, BODY_EXTENSIONS), BODY_EXTENSIONS);
    for (const d of [saved, pasted]) {
      expect(d.content[0].attrs.hideEmpty).toBe(true);
      expect(d.content[1].attrs.borders).toBe('rows');
      expect(d.content[1].content.map(r => r.attrs.hideEmpty)).toEqual([true, null]);
    }
  });
});
