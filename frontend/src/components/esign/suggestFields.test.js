import { describe, it, expect } from 'vitest';
import { suggestBlocks, toLines, fieldsFor, linesNamed } from './suggestFields';

// Suggested Fields (Neil, 12/01/2026): the PDF's own Signature, Date, Name and
// Initials lines become fields - plain matching, no AI.
// A text item as pdf.js hands it over, in page shares: 0.0055 a character.
const item = (str, x, y, h = 0.014) => ({ str, x, y, w: str.length * 0.0055, h });
const page = (...items) => ({ items });

describe('toLines', () => {
  it('puts items on one baseline into one line, left to right, with a space where there is a gap', () => {
    const [line] = toLines([item('Date:', 0.6, 0.5), item('Occupant Signature:', 0.1, 0.5005)]);
    expect(line.text).toBe('Occupant Signature: Date:');
    expect(line.xs[0]).toBeCloseTo(0.1);
    expect(line.xs[line.text.indexOf('Date')]).toBeCloseTo(0.6);
  });
});

describe('suggestBlocks', () => {
  it('finds a signature and its date on one line and sits each field on its blank', () => {
    const blocks = suggestBlocks([page(
      item('Rental Agreement Addendum', 0.1, 0.1, 0.02),
      item('Occupant Signature: ______________________', 0.1, 0.5), item('Date: __________', 0.6, 0.5),
    )]);
    expect(blocks).toHaveLength(1);
    const [sig, date] = blocks[0].fields;
    expect(sig.type).toBe('sign');
    expect(date.type).toBe('date');
    // The signature starts where the underline starts and ends before "Date".
    const blankAt = 0.1 + 'Occupant Signature: '.length * 0.0055;
    expect(sig.x).toBeCloseTo(blankAt, 2);
    expect(sig.x + sig.w).toBeLessThan(0.6);
    expect(sig.y + sig.h).toBeCloseTo(0.504, 3);
    expect(date.x).toBeGreaterThan(0.6);
    expect(sig.page).toBe(0);
  });

  it('gives each signature line its own signer, with the date under it', () => {
    const blocks = suggestBlocks([page(
      item('Vendor Signature:', 0.1, 0.5), item('Date:', 0.1, 0.53),
      item('Greens Global, Inc. Signature:', 0.1, 0.62), item('Date:', 0.1, 0.65),
    )]);
    expect(blocks.map(b => b.fields.map(f => f.type))).toEqual([['sign', 'date'], ['sign', 'date']]);
    expect(blocks[0].fields[1].y).toBeLessThan(blocks[1].fields[0].y);
    // The second Date is the second signer's, though its label starts further
    // left than the word "Signature" over it.
    expect(blocks[1].fields[1].y).toBeGreaterThan(blocks[1].fields[0].y);
    // With no underline the box is centered on its line of words.
    const sig = blocks[0].fields[0];
    expect(sig.y + sig.h / 2).toBeCloseTo(0.5 - 0.014 * 0.35, 3);
    // With no underline in the text, the field starts just after the words.
    expect(blocks[0].fields[0].x).toBeCloseTo(0.1 + 'Vendor Signature:'.length * 0.0055 + 0.008, 2);
  });

  it('keeps two signers side by side apart: each date goes to the signature above it', () => {
    const blocks = suggestBlocks([page(
      item('Owner Signature: ____________', 0.08, 0.7), item('Tenant Signature: ____________', 0.55, 0.7),
      item('Date: ________', 0.08, 0.74), item('Date: ________', 0.55, 0.74),
      item('Print Name: ____________', 0.08, 0.78), item('Print Name: ____________', 0.55, 0.78),
    )]);
    expect(blocks).toHaveLength(2);
    for (const b of blocks) expect(b.fields.map(f => f.type).sort()).toEqual(['date', 'name', 'sign']);
    expect(blocks[0].fields.every(f => f.x < 0.5)).toBe(true);
    expect(blocks[1].fields.every(f => f.x > 0.5)).toBe(true);
  });

  it('reads "By:" and "Initials:" and a name printed over the line', () => {
    const blocks = suggestBlocks([page(
      item('Name: ______________', 0.1, 0.56),
      item('By: ______________________', 0.1, 0.6),
      item('Initials: ____', 0.8, 0.6),
    )]);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].fields.map(f => f.type).sort()).toEqual(['initials', 'name', 'sign']);
  });

  it('leaves prose alone', () => {
    expect(suggestBlocks([page(
      item('The date of signature shall be the effective date of this agreement between the parties named above and', 0.1, 0.3),
      item('Each party has signed by its authorized officer, and the signature: of each is binding on its successors and assigns forever.', 0.1, 0.33),
    )])).toEqual([]);
  });

  it('places nothing for a date with no signature line anywhere', () => {
    expect(suggestBlocks([page(item('Effective Date: __________', 0.1, 0.2))])).toEqual([]);
  });

  it('works page by page and keeps the page of each field', () => {
    const blocks = suggestBlocks([page(item('Page one, nothing to sign.', 0.1, 0.2)), page(item('Signature: ___________', 0.1, 0.8))]);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].fields[0].page).toBe(1);
  });

  it('never runs a field off the page', () => {
    const [b] = suggestBlocks([page(item('Authorized Signature:', 0.82, 0.9))]);
    expect(b ? b.fields[0].x + b.fields[0].w : 0).toBeLessThanOrEqual(0.9701);
  });
});

describe('fieldsFor and linesNamed', () => {
  it('turns a block into wizard fields for one signer, each with its own id', () => {
    const [block] = suggestBlocks([page(item('Signature: ________', 0.1, 0.5), item('Date: ______', 0.6, 0.5))]);
    const made = fieldsFor(block, 'p1');
    expect(made.map(f => [f.role, f.type, f.required])).toEqual([['p1', 'sign', true], ['p1', 'date', true]]);
    expect(new Set(made.map(f => f.id)).size).toBe(2);
    expect(linesNamed(made)).toBe('Signature and Date');
    expect(linesNamed([{ type: 'sign' }])).toBe('Signature');
    expect(linesNamed([{ type: 'sign' }, { type: 'date' }, { type: 'name' }])).toBe('Signature, Date and Name');
  });
});
