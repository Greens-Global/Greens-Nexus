// Packages received: getting the files in and reading them by rules (Neil,
// 12/09/2026). The files go browser -> the private `task-files` bucket under
// `underwriting/` (the Tasks uploader, like a note's voice clip), the package
// row keeps their URLs, and the rules read the SAME File objects in the
// browser - so nothing is fetched back and nothing leaves Nexus.
//
// A reading filed from here is a draft (routers/underwriting_packages.py): a
// person goes through it on the deal's Received tab.
import { api } from '../../api';
import { storeTaskFile } from '../../tasks/lib';
import { combineReadings, isEmptyReading, readingWords } from '../engine/reading';
import { isSheetFile, readWorkbookFile } from './sheetReader';
import { isPdfFile, readPdfFile } from './pdfReader';
import { plural } from '../lib';

export const PACKAGE_FILE_MAX = 50 * 1024 * 1024;
export const PACKAGE_FILES_MAX = 40;
export const PACKAGE_ACCEPT = '.pdf,.xlsx,.xlsm,.xls,.csv,.tsv,.docx,.doc,.txt,.png,.jpg,.jpeg,.webp';
export const AI_TEXT_MAX = 58_000;          // what one Nexus AI reading may carry (underwriting_ai.TEXT_MAX)

export const sizeWords = (n) => (!n ? '' : n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const stem = (name) => String(name || '').replace(/\.[a-z0-9]{1,5}$/i, '');

/** What each file said to the rules, and the one reading they add up to. */
export async function readFilesByRules(files) {
  const parts = []; const perFile = []; const texts = [];
  for (const file of files) {
    const name = file.name;
    try {
      if (isSheetFile(name)) {
        const got = await readWorkbookFile(file);
        if (got) parts.push(...got);
        perFile.push({ name, read: !!got, said: got ? readingWords(combineReadings(got, [name])) : 'no rent roll, unit mix or operating statement the rules recognize' });
      } else if (isPdfFile(name)) {
        const got = await readPdfFile(file);
        if (got.part) parts.push(got.part);
        if (got.text) texts.push(`[File: ${name}]\n${got.text}`);
        perFile.push({
          name, read: !!got.part, scan: got.scan,
          said: got.scan ? 'a scan or a picture - there are no words for the rules to read' : got.part ? readingWords(combineReadings([got.part], [name])) : 'no labeled figures the rules recognize',
        });
      } else {
        perFile.push({ name, read: false, said: 'kept with the package - the rules read spreadsheets and PDFs' });
      }
    } catch {
      perFile.push({ name, read: false, said: 'could not be opened to read' });
    }
  }
  const reading = combineReadings(parts, files.map((f) => f.name));
  return { reading: isEmptyReading(reading) ? null : reading, perFile, text: texts.join('\n\n') };
}

/** Store the files; returns what the package row keeps of each. */
export async function uploadPackageFiles(files, folderKey, onProgress) {
  const out = [];
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i];
    if (file.size > PACKAGE_FILE_MAX) throw new Error(`"${file.name}" is larger than 50 MB.`);
    const url = await storeTaskFile(file, (p) => onProgress?.((i + p) / files.length), `underwriting/${folderKey}`, PACKAGE_FILE_MAX);
    if (!url) throw new Error(`"${file.name}" could not be stored.`);
    out.push({ name: file.name.slice(0, 200), url, size: file.size, type: file.type || '' });
  }
  return out;
}

/**
 * A package arrives: store its files, make the package (on a deal, or on none
 * with dealId ''), read what the rules can and file that reading as a draft.
 * Returns { package, reading, perFile }; `reading` is null when the rules
 * found nothing - the package is kept either way.
 */
export async function receivePackage({ dealId = '', files, onProgress, onStage }) {
  if (!files.length) throw new Error('Choose at least one file.');
  if (files.length > PACKAGE_FILES_MAX) throw new Error(`A package holds ${PACKAGE_FILES_MAX} files at most.`);
  onStage?.('Storing the files');
  const stored = await uploadPackageFiles(files, dealId || 'inbox', onProgress);
  const made = await api.uwAddPackage({ dealId, name: stem(files[0].name).slice(0, 200), files: stored });
  let pkg = made.package;
  onStage?.('Reading what the rules can');
  const { reading, perFile, text } = await readFilesByRules(files);
  let filed = null;
  if (reading) {
    const out = await api.uwAddReading(pkg.id, 'rules', reading);
    filed = out.reading;
    pkg = { ...pkg, readings: [filed, ...(pkg.readings || []).filter((r) => r.id !== filed.id)] };
  }
  return { package: pkg, reading: filed, perFile, text };
}

/** A stored package's files, fetched back through the signed-in viewer, as File objects. */
export async function fetchPackageFiles(pkg) {
  const out = [];
  for (const f of pkg.files || []) {
    try {
      const blob = f.url.startsWith('data:') ? await (await fetch(f.url)).blob() : await api.viewerBlob(f.url);
      out.push(new File([blob], f.name, { type: f.type || blob.type || '' }));
    } catch { /* a file that will not open is left out; the rest are still read */ }
  }
  return out;
}

/** What to say to your own assistant so it reads a package and files the reading here. */
export function assistantPrompt({ dealName = '', dealId = '', packageName = '', packageId = '' } = {}) {
  const where = packageId
    ? `the package "${packageName}" (package_id ${packageId})${dealName ? ` on the deal "${dealName}"` : ''}`
    : dealName ? `the deal "${dealName}" (deal_id ${dealId})` : 'Underwriting, with no deal yet';
  return [
    `Read this package for Greens Nexus Underwriting and file what it says on ${where}.`,
    '',
    '1. Call underwriting_reading_format on the Greens Nexus connector and follow it exactly.',
    packageId
      ? '2. Read every file in the package with underwriting_package_file (a long file comes in parts; a scan comes a page at a time as an image). If I attached the files here as well, read those.'
      : '2. Read every file I attached, all the way through - the offering memorandum, the rent roll, the trailing twelve months.',
    '3. Pull out only what the documents state: the property and the asking price, the trailing revenue, expenses and NOI as presented, occupancy, the unit mix that exists today (add a rent roll up by unit type), the seller\'s income and expense lines, any competitors with their rates, and anything an underwriter should ask about.',
    '4. Give every figure its source - the file and the page, or the sheet and the cell. Never estimate, never fill a gap, never use a pro forma figure as an actual.',
    `5. File it with underwriting_file_reading${packageId ? ` (package_id ${packageId})` : dealId ? ` (deal_id ${dealId})` : ''} and tell me what was left out and why.`,
    '',
    'It is filed as a draft. I will review it in Nexus and keep what I tick.',
  ].join('\n');
}

/** "2 packages received. 1 reading is waiting for you to go through." */
export function receivedWords(packages) {
  if (!packages.length) return '';
  const drafts = packages.reduce((s, p) => s + p.readings.filter((r) => r.status === 'draft').length, 0);
  const unread = packages.filter((p) => !p.readings.length).length;
  return [
    `${plural(packages.length, 'package')} received.`,
    drafts ? `${plural(drafts, 'reading')} ${drafts === 1 ? 'is' : 'are'} waiting for you to go through.` : '',
    unread ? `${unread === 1 ? 'One has' : `${unread} have`} not been read yet.` : '',
    !drafts && !unread ? 'Every reading has been gone through.' : '',
  ].filter(Boolean).join(' ');
}
