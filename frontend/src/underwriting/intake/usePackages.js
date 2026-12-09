// The packages of one place - a deal, or the ones waiting on no deal yet
// (dealId '') - and everything a person does with one: add it, bring one in
// from Operations or from our own books, read it again by rules, add files,
// read it with Nexus AI, rename it, move it, remove it.
// The Received tab and the Deals page's list are the same list of actions.
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../api';
import { dialog } from '../../ui/dialog';
import { problemOf } from '../lib';
import { AI_TEXT_MAX, fetchPackageFiles, readFilesByRules, receivePackage, uploadPackageFiles } from './packages';

export default function usePackages(dealId, { canEdit, toastOk, toastErr, onReading }) {
  const [packages, setPackages] = useState(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState({});            // package id (or 'new') -> what is being done
  const [said, setSaid] = useState({});            // package id -> what each file said to the rules, this visit
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const hear = useRef(onReading);
  useEffect(() => { hear.current = onReading; });

  const load = useCallback(() => api.uwPackages(dealId)
    .then((d) => { if (alive.current) { setPackages(d.packages); setErr(''); } })
    .catch((e) => { if (alive.current) setErr(problemOf(e, 'Could not load what was received.')); }), [dealId]);
  useEffect(() => { load(); }, [load]);

  const working = (id, words) => { if (alive.current) setBusy((b) => ({ ...b, [id]: words })); };
  const fail = (e, fallback) => toastErr?.(problemOf(e, fallback));
  const swap = useCallback((pkg) => setPackages((prev) => ((prev || []).some((p) => p.id === pkg.id) ? prev.map((p) => (p.id === pkg.id ? pkg : p)) : [pkg, ...(prev || [])])), []);
  const gone = useCallback((id) => setPackages((prev) => (prev || []).filter((p) => p.id !== id)), []);
  const withReading = (pkg, reading) => ({ ...pkg, readings: [reading, ...pkg.readings.filter((r) => r.id !== reading.id)] });

  const receive = async (files) => {
    if (!files.length || !canEdit) return;
    working('new', 'Storing the files');
    try {
      const out = await receivePackage({ dealId, files, onStage: (w) => working('new', w) });
      setSaid((s) => ({ ...s, [out.package.id]: out.perFile }));
      swap(out.package);
      if (out.reading) hear.current?.(out.package, out.reading);
      else toastOk?.('The package is kept. The rules found nothing to read in it - your own assistant can read it.');
    } catch (e) { fail(e, 'The package could not be added.'); } finally { working('new', ''); }
  };

  /** One of our own facilities: what Operations holds for it, filed on this deal as a draft reading. */
  const fromOperations = async (facility) => {
    working('new', 'Reading Operations');
    try {
      const out = await api.uwOwnReading(facility.id, dealId);
      swap(out.package);
      if (out.again) toastOk?.(`Operations holds the same for ${facility.name} as the last time it was brought in - nothing new.`);
      else hear.current?.(out.package, out.reading);
      return true;
    } catch (e) { fail(e, 'Operations could not be read.'); return false; } finally { working('new', ''); }
  };

  /**
   * Twelve months from our own books (routers/underwriting_books.py), filed on this deal as a draft
   * reading. -> the server's answer ({ package, reading, again }), or null when it refused - said in
   * its own words. The button that asks shows the work, so nothing else on the page reads busy.
   */
  const fromBooks = async () => {
    try {
      const out = await api.uwBooksReading(dealId);
      swap(out.package);
      return out;
    } catch (e) { fail(e, 'The books could not be read.'); return null; }
  };

  const readAgain = async (pkg, added = false) => {
    working(pkg.id, 'Reading by rules');
    try {
      const { reading, perFile } = await readFilesByRules(await fetchPackageFiles(pkg));
      setSaid((s) => ({ ...s, [pkg.id]: perFile }));
      if (!reading) { toastOk?.(added ? 'The files were added. The rules found nothing to read in them.' : 'The rules found nothing to read in this package.'); return; }
      const out = await api.uwAddReading(pkg.id, 'rules', reading);
      if (out.again) { toastOk?.('The rules read the same as before - nothing new.'); return; }
      const next = withReading(pkg, out.reading);
      swap(next); hear.current?.(next, out.reading);
    } catch (e) { fail(e, 'The package could not be read.'); } finally { working(pkg.id, ''); }
  };

  const addFiles = async (pkg, files) => {
    if (!files.length) return;
    working(pkg.id, 'Storing the files');
    try {
      const out = await api.uwAddPackageFiles(pkg.id, await uploadPackageFiles(files, dealId));
      swap(out.package);
      await readAgain(out.package, true);
    } catch (e) { fail(e, 'The files could not be added.'); working(pkg.id, ''); }
  };

  const aiRead = async (pkg) => {
    working(pkg.id, 'Reading with Nexus AI');
    try {
      const { text } = await readFilesByRules(await fetchPackageFiles(pkg));
      if (text.trim().length < 40) { toastErr?.('This package has no PDF text to send. A scan is read by your own assistant.'); return; }
      const ai = await api.uwAiReading(text.slice(0, AI_TEXT_MAX), pkg.files.map((f) => f.name));
      const out = await api.uwAddReading(pkg.id, 'nexus_ai', ai.reading);
      const next = withReading(pkg, out.reading);
      swap(next); hear.current?.(next, out.reading);
    } catch (e) { fail(e, 'Nexus AI could not read it.'); } finally { working(pkg.id, ''); }
  };

  const ask = async (pkg, field, question, title) => {
    const value = await dialog.prompt(question, { title, defaultValue: pkg[field] || '', confirmText: 'Save', required: field === 'name' });
    if (value === null || value === undefined) return;
    try { swap((await api.uwPatchPackage(pkg.id, { [field]: String(value).trim() })).package); } catch (e) { fail(e); }
  };
  const rename = (pkg) => ask(pkg, 'name', 'What should this package be called?', 'Rename Package');
  const sender = (pkg) => ask(pkg, 'sender', 'Who sent it? A broker, a seller, a lender.', 'Who Sent It');

  const remove = async (pkg) => {
    try {
      await api.uwRemovePackage(pkg.id);
      gone(pkg.id);
      dialog.undo(`${pkg.name} removed`, async () => { try { await api.uwRestorePackage(pkg.id); load(); } catch (e) { fail(e); } });
    } catch (e) { fail(e); }
  };
  /** Put it on another deal, or on none (''): it leaves this list either way. */
  const move = async (pkg, toDealId) => {
    try { await api.uwPatchPackage(pkg.id, { dealId: toDealId }); gone(pkg.id); return true; } catch (e) { fail(e); return false; }
  };
  const decided = useCallback((pkgId, r) => setPackages((prev) => (prev || []).map((p) => (p.id === pkgId
    ? { ...p, readings: p.readings.map((x) => (x.id === r.id ? { ...x, ...r } : x)) } : p))), []);

  return { packages, err, busy, said, load, receive, fromOperations, fromBooks, readAgain, addFiles, aiRead, rename, sender, remove, move, decided };
}

/**
 * The one file box of a packages list: choose, drop or Ctrl+V. `box` goes on
 * the hidden input, `drop` on the page, `choose(pkg)` opens the chooser for a
 * new package (no argument) or for more files on one.
 */
export function useFileDoor({ canEdit, onNew, onMore }) {
  const fileRef = useRef(null);
  const addTo = useRef(null);
  const [over, setOver] = useState(false);
  const take = (list) => {
    const files = [...(list || [])];
    const pkg = addTo.current; addTo.current = null;
    if (!files.length) return;
    if (pkg) onMore(pkg, files); else onNew(files);
  };
  const latest = useRef(take);
  useEffect(() => { latest.current = take; });
  // Ctrl+V outside a text box takes the files on the clipboard as a new package.
  useEffect(() => {
    if (!canEdit) return undefined;
    const onPaste = (e) => {
      const el = e.target;
      if (el && (/^(INPUT|TEXTAREA)$/.test(el.tagName) || el.isContentEditable)) return;
      const files = [...(e.clipboardData?.files || [])];
      if (files.length) { e.preventDefault(); addTo.current = null; latest.current(files); }
    };
    document.addEventListener('paste', onPaste);
    return () => document.removeEventListener('paste', onPaste);
  }, [canEdit]);
  const choose = (pkg = null) => { addTo.current = pkg; fileRef.current?.click(); };
  const box = { ref: fileRef, type: 'file', multiple: true, hidden: true, onChange: (e) => { const list = [...e.target.files]; e.target.value = ''; take(list); } };
  const drop = canEdit ? {
    onDragOver: (e) => { if ([...(e.dataTransfer?.types || [])].includes('Files')) { e.preventDefault(); setOver(true); } },
    onDragLeave: () => setOver(false),
    onDrop: (e) => { e.preventDefault(); setOver(false); addTo.current = null; take(e.dataTransfer?.files); },
  } : {};
  return { choose, box, drop, over };
}
