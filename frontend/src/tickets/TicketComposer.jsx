// The ticket screen's ONE reply box (Neil, 12/05/2026) - the screen's only
// raised surface. Three modes on its top line, each with its own button:
//
//   Reply          Send (the ticket STAYS OPEN) and Send and Wait (the reply,
//                  then Waiting for User - the server picks the follow-up day)
//   Internal Note  Add Note - "Only the desk sees this", said in words on the
//                  top line, never a tinted panel
//   Resolve        the words are the resolution note; Outcome, then Resolve
//                  saves note + outcome + status in one go
//
// The words being written are the drawer's kept draft (ticketDrafts.js), so
// a reply left unsent - or put there by the list before the ticket opened -
// is in the box when it opens. A note's words and a reply's words are TWO
// drafts: Internal Note shows the note, Reply and Resolve show the reply, and
// switching never carries a note across (`parked` names the mode whose words
// are waiting, marked with a dot). Nothing here saves: every button calls back
// (`onSend`, `onSendAndWait`, `onAddNote`, `onResolve`) and the drawer does
// the save.
//
// The bottom row holds what the old toolbar repeated: attach (a file, a
// screen recording, a voice note - each goes to the ticket's Attachments and
// is linked in the reply), Aa (the formatting row), the dictation mic and
// Saved Replies. Ctrl+V pastes a screenshot straight into the words.
//
// Keys, while the cursor is in the box: Ctrl+Enter = the mode's main button;
// Ctrl+Shift+Enter = Send and Wait.
import { useEffect, useRef, useState } from 'react';
import { AudioLines, Check, Mic, MessageSquareText, Paperclip, Square, Type, Video, X } from 'lucide-react';
import RichDescription from '../tasks/RichDescription';
import { usePeople } from '../tasks/components';
import AnchoredMenu from '../components/AnchoredMenu';
import { Spinner } from '../components/AsyncState';
import { dialog as appDialog } from '../ui/dialog';
import LoadingButton, { usePressed } from '../ui/LoadingButton';
import { startScreenRecording, primeReturnCue } from '../lib/screenRecorder';
import { canDictate, canRecord, clock, useVoiceRecorder, useReportRecording, STOP_VOICE_FIRST } from '../lib/voice';
import { NO_RECORDING_TYPES, TICKET_RESOLUTION, richToPlain } from './ticketMeta';
import { TicketSelect } from './TicketAtoms';
import VendorPick from '../components/VendorPick';
import SavedReplyPicker from './SavedReplyPicker';
import { useReplyAttach } from './TicketConversation';
import { hasRichText, returnToTicketAfterRecording } from './ticketViewShared';

export const COMPOSER_MODES = ['reply', 'note', 'resolve'];
const MODE_LABEL = { reply: 'Reply', note: 'Internal Note', resolve: 'Resolve' };
const RESOLUTION_MAX = 2000;
const canRecordScreen = () => typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getDisplayMedia;
const costOk = (s) => s.trim() === '' || /^\$?(\d{1,3}(,\d{3})+|\d+)(\.\d{1,2})?$/.test(s.trim());

/** "A", "A and B", "A, B and C". */
export const nameList = (names) => {
  const list = (names || []).filter(Boolean);
  if (list.length < 2) return list;
  return list.flatMap((n, i) => (i === 0 ? [n] : [i === list.length - 1 ? ' and ' : ', ', n]));
};

export function TicketComposer({
  ticket, nameOf, myEmail = '',
  modes = ['reply'], mode = 'reply', onMode,
  reply, onReplyChange, parked = '',
  busy = false, voiceRec = false, onVoiceRecordingChange,
  onSend, onSendAndWait = null, onAddNote, onResolve,
  // A kept note this person may no longer post: shown, and why, never sent.
  noteBlocked = '',
  // (html, note): a finished upload's link, for the side it was started on.
  onAttached,
  resolveTarget = 'resolved',
  recipients = [], requesterFirst = '',
  savedReplies = false,
  extraActions = null,
  apiRef = null,
}) {
  const people = usePeople();
  const wrapRef = useRef(null);
  const editorHandle = useRef(null);
  const { attaching, attach } = useReplyAttach(ticket.id, mode === 'note', onAttached);
  const [format, setFormat] = useState(false);
  const [dictating, setDictating] = useState(false);
  const [pickingReply, setPickingReply] = useState(false);
  const [attachOpen, setAttachOpen] = useState(false);
  const [screenRec, setScreenRec] = useState(false);
  const attachBtn = useRef(null);
  const fileRef = useRef(null);
  // Resolve mode's own answers. The note is the words in the box.
  const [resolution, setResolution] = useState(ticket.resolution || 'fixed');
  const [vendorEdit, setVendorEdit] = useState(null);
  const vendor = vendorEdit ?? { name: ticket.maintenanceVendor || '', vendorId: ticket.maintenanceVendorId || '' };
  const vendorChanged = vendorEdit && (vendor.name.trim() !== (ticket.maintenanceVendor || '')
    || vendor.vendorId !== (ticket.maintenanceVendorId || ''));
  const [cost, setCost] = useState(ticket.maintenanceCost || '');
  const onProperty = !!ticket.propertyAssetId;

  const body = reply?.body || '';
  const empty = !hasRichText(body);
  const setBody = (b) => onReplyChange((r) => ({ ...r, body: b }));
  const insert = (html) => onReplyChange((r) => ({ ...r, body: !hasRichText(r.body) ? html : `${r.body || ''}${html}` }));

  // A voice note recorded here is a file like any other: Attachments, and a
  // link in the reply. The drawer's buttons wait for Stop.
  const voice = useVoiceRecorder(attach);
  useReportRecording(voice.recording, onVoiceRecordingChange);

  const focus = () => {
    if (editorHandle.current?.focus) { editorHandle.current.focus(); return; }
    wrapRef.current?.querySelector('textarea, [contenteditable="true"]')?.focus();
  };
  useEffect(() => {
    if (!apiRef) return undefined;
    apiRef.current = { focus };
    return () => { apiRef.current = null; };
  });

  // Returning from a screen recording brings the person back to this ticket.
  const backToTicket = returnToTicketAfterRecording(ticket.id);
  const record = async (withVoice) => {
    setAttachOpen(false);
    const setRec = (v) => { setScreenRec(v); backToTicket(v); };
    try {
      const started = await startScreenRecording({ voice: withVoice }, (blob) => {
        // The file first, the recording state second (recordingDraft.js).
        if (blob) attach(new File([blob], `ticket-recording-${Date.now()}.webm`, { type: 'video/webm' }));
        setRec(false);
      });
      if (started) setRec(true);
    } catch (e) {
      setRec(false);
      if (e?.name !== 'NotAllowedError' && e?.name !== 'AbortError') appDialog.alert(e?.message || 'Could not start screen recording.');
    }
  };

  const noteText = richToPlain(body).trim();
  // The server keeps 2,000 characters of a resolution: say so, never cut it.
  const tooLong = mode === 'resolve' && noteText.length > RESOLUTION_MAX;
  const waiting = busy || voiceRec || attaching;
  // The save is the drawer's and its one `busy` serves every button here: the
  // button that was pressed carries the ring and the check (a box that
  // emptied = the words went), and no other one does.
  const pressed = usePressed(busy, empty);
  const primary = () => {
    if (waiting) return;
    if (mode === 'resolve') {
      if (!noteText || tooLong || !costOk(cost)) return;
      pressed.press('resolve');
      onResolve?.({
        status: resolveTarget, resolution, resolutionNote: noteText,
        ...(onProperty && vendorChanged
          ? { maintenanceVendor: vendor.name.trim(), maintenanceVendorId: vendor.vendorId } : {}),
        ...(onProperty && (cost.trim() || ticket.maintenanceCost) ? { maintenanceCost: cost.trim() } : {}),
      });
      return;
    }
    if (empty || (mode === 'note' && noteBlocked)) return;
    pressed.press(mode === 'note' ? 'note' : 'send');
    if (mode === 'note') onAddNote?.(); else onSend?.();
  };
  const wait = () => { if (!waiting && !empty && mode === 'reply' && onSendAndWait) { pressed.press('wait'); onSendAndWait(); } };
  // One main button for the three modes, so a resolve's check is still seen
  // once the box has gone back to Reply. Its working words are the pressed
  // button's, not the mode's.
  const main = pressed.of(pressed.name === 'wait' ? '' : pressed.name);
  const words = pressed.name === 'resolve' ? ['Saving…', 'Resolved'] : pressed.name === 'note' ? ['Saving…', 'Added'] : ['Sending…', 'Sent'];
  // Before the editor sees the key: Ctrl+Shift+Enter must not read as Ctrl+Enter.
  const onKeyDownCapture = (e) => {
    if (e.key !== 'Enter' || !(e.ctrlKey || e.metaKey)) return;
    e.preventDefault(); e.stopPropagation();
    if (e.shiftKey) wait(); else primary();
  };

  const showRecord = canRecordScreen() && !NO_RECORDING_TYPES.includes(ticket.type);
  const placeholder = mode === 'note' ? 'Write an internal note…'
    : mode === 'resolve' ? 'What was done to fix it?'
    : requesterFirst ? `Reply to ${requesterFirst}…` : 'Write a reply…';
  const to = nameList(recipients);

  return (
    <div className="tks-compw">
      <div className="tks-comp" ref={wrapRef} data-mode={mode} data-testid="ticket-composer" onKeyDownCapture={onKeyDownCapture}>
        <div className="tks-modes">
          {modes.length > 1 && modes.map((m) => (
            <button key={m} type="button" className="tks-mode" aria-pressed={mode === m} onClick={() => { onMode?.(m); setTimeout(focus, 0); }}
              title={parked === m ? 'Words you wrote here are waiting' : undefined}>
              {MODE_LABEL[m]}{parked === m && (<><span className="tks-mode-kept" aria-hidden="true" /><span className="nx-sr">, draft waiting</span></>)}
            </button>
          ))}
          <span className="tks-to">
            {mode === 'note' ? (noteBlocked ? 'Not sent' : 'Only the desk sees this')
              : mode === 'resolve' ? `${requesterFirst || 'The requester'} sees this as the resolution`
              : to.length ? <>To {to.map((n, i) => (i % 2 === 0 ? <b key={i}>{n}</b> : n))}</> : null}
          </span>
        </div>
        <div className="tks-box">
          {/* Keyed by mode: the editor takes its placeholder, its record
              links and its side of the draft once, when it is made. */}
          <RichDescription key={mode} value={body} onChange={setBody} mentionPeople={people} recordLinks={mode === 'note'}
            minHeight={78} placeholder={placeholder} toolbar={format} short bare dictateButton={false}
            handleRef={editorHandle} onDictationChange={setDictating} />
        </div>
        {mode === 'resolve' && onProperty && (
          <div className="tks-resolve-extra">
            <label htmlFor={`tks-vendor-${ticket.id}`}>Vendor</label>
            <VendorPick id={`tks-vendor-${ticket.id}`} name={vendor.name} vendorId={vendor.vendorId} onChange={setVendorEdit} />
            <label htmlFor={`tks-cost-${ticket.id}`}>Cost</label>
            <input id={`tks-cost-${ticket.id}`} value={cost} onChange={(e) => setCost(e.target.value)} inputMode="decimal" placeholder="$0.00"
              aria-invalid={!costOk(cost)} style={{ width: 96, ...(costOk(cost) ? null : { borderColor: 'var(--bad-fg)' }) }} />
            {!costOk(cost) && <span style={{ color: 'var(--bad-fg)' }}>An amount like 1250.50</span>}
          </div>
        )}
        {(voice.recording || voice.error) && (
          <div className={`tks-status${voice.error ? ' is-bad' : ''}`} role={voice.error ? 'alert' : 'status'}>
            {voice.error || (<>
              <span aria-hidden="true" style={{ width: 8, height: 8, borderRadius: '50%', background: 'var(--bad-fg)' }} />
              <span style={{ fontWeight: 600, fontVariantNumeric: 'tabular-nums', color: 'var(--nx-ink)' }}>Recording a Voice Note {clock(voice.seconds)}</span>
              <button type="button" className="tks-tool" onClick={voice.stop}><Square size={11} aria-hidden="true" /> Stop</button>
              <button type="button" className="tks-tool" onClick={voice.cancel} aria-label="Cancel the Voice Note" title="Cancel"><X size={14} aria-hidden="true" /></button>
            </>)}
          </div>
        )}
        {mode === 'note' && noteBlocked && <div className="tks-status is-bad" role="status">{noteBlocked}</div>}
        {tooLong && (
          <div className="tks-status is-bad" role="status">
            A resolution holds {RESOLUTION_MAX.toLocaleString('en-US')} characters and this is {noteText.length.toLocaleString('en-US')}. Shorten it, or send the detail as a reply.
          </div>
        )}
        {voiceRec && !voice.recording && <div className="tks-status is-bad" role="status">{STOP_VOICE_FIRST}</div>}
        <div className="tks-crow">
          <button ref={attachBtn} type="button" className="tks-tool" aria-label="Attach" title="Attach a file, a recording or a voice note"
            aria-haspopup="menu" aria-expanded={attachOpen} disabled={attaching || screenRec || (mode === 'note' && !!noteBlocked)}
            onClick={() => { primeReturnCue(); setAttachOpen((o) => !o); }}>
            {attaching || screenRec ? <Spinner size="inline" /> : <Paperclip size={16} aria-hidden="true" />}
          </button>
          <AnchoredMenu anchorRef={attachBtn} open={attachOpen} onClose={() => setAttachOpen(false)} className="tks-menu">
            <button type="button" role="menuitem" className="tks-menu-row" onClick={() => { setAttachOpen(false); fileRef.current?.click(); }}>
              <Paperclip size={15} aria-hidden="true" /> Attach File
            </button>
            {showRecord && (<>
              <button type="button" role="menuitem" className="tks-menu-row" onClick={() => record(false)}><Video size={15} aria-hidden="true" /> Record Screen</button>
              <button type="button" role="menuitem" className="tks-menu-row" onClick={() => record(true)}><Mic size={15} aria-hidden="true" /> Record Screen With Narration</button>
            </>)}
            {canRecord() && (
              <button type="button" role="menuitem" className="tks-menu-row" onClick={() => { setAttachOpen(false); voice.start(); }}>
                <AudioLines size={15} aria-hidden="true" /> Record a Voice Note
              </button>
            )}
            <div style={{ padding: '4px 10px 6px', maxWidth: 240, fontSize: 'var(--fs-meta)', lineHeight: 1.45, color: 'var(--nx-faint)' }}>
              Saved to Attachments and linked in your reply. Or press Ctrl+V to paste a screenshot.
            </div>
          </AnchoredMenu>
          <input ref={fileRef} type="file" multiple style={{ display: 'none' }}
            onChange={(e) => { const files = Array.from(e.target.files || []); e.target.value = ''; files.forEach(attach); }} />
          <button type="button" className="tks-tool" aria-label="Formatting" title="Formatting" aria-pressed={format} onClick={() => setFormat((f) => !f)}>
            <Type size={16} aria-hidden="true" />
          </button>
          {canDictate() && (
            <button type="button" className={`tks-tool${dictating ? ' is-on' : ''}`} aria-pressed={dictating}
              aria-label={dictating ? 'Stop Dictating' : 'Dictate - type what you say'} title={dictating ? 'Stop Dictating' : 'Dictate - type what you say'}
              onClick={() => editorHandle.current?.toggleDictation?.()}>
              <Mic size={16} aria-hidden="true" />
            </button>
          )}
          {savedReplies && mode !== 'resolve' && (
            <button type="button" className="tks-tool" onClick={() => setPickingReply(true)} aria-label="Saved Replies" title="Saved Replies">
              <MessageSquareText size={16} aria-hidden="true" /><span className="tks-tool-word">Saved Replies</span>
            </button>
          )}
          <span className="tks-grow" />
          {mode === 'resolve' ? (<>
            <span className="tks-outcome">
              <span id={`tks-outcome-${ticket.id}`}>Outcome</span>
              <span aria-labelledby={`tks-outcome-${ticket.id}`}>
                <TicketSelect value={resolution} onChange={setResolution} menuMinWidth={200}
                  options={TICKET_RESOLUTION.map((r) => [r.key, r.label])}
                  style={{ width: 'auto', minWidth: 150, height: 34, padding: '0 10px', fontSize: 13, fontWeight: 600 }} />
              </span>
            </span>
          </>) : mode === 'note' ? null : (<>
            {extraActions}
            {onSendAndWait && (
              <LoadingButton className="tks-btn" {...pressed.of('wait')} disabled={waiting || empty} onClick={wait}
                busyLabel="Sending…" doneLabel="Sent"
                title="Send the reply and wait for an answer (Ctrl+Shift+Enter)">Send and Wait</LoadingButton>
            )}
          </>)}
          <LoadingButton className="tks-btn is-primary" {...main} onClick={primary} busyLabel={words[0]} doneLabel={words[1]}
            disabled={waiting || (mode === 'resolve' ? !noteText || tooLong || !costOk(cost) : empty || (mode === 'note' && !!noteBlocked))}
            icon={mode === 'resolve' ? <Check size={15} aria-hidden="true" /> : null}
            title={mode === 'resolve' ? 'Saves the resolution and resolves the ticket (Ctrl+Enter)'
              : mode === 'note' ? 'Add the note (Ctrl+Enter)' : 'Send the reply - the ticket stays open (Ctrl+Enter)'}>
            {mode === 'resolve' ? (resolveTarget === 'closed' ? 'Resolve and Close' : 'Resolve')
              : mode === 'note' ? 'Add Note'
              : <>Send<span className="tks-hint" aria-hidden="true">Ctrl ↵</span></>}
          </LoadingButton>
        </div>
      </div>
      {pickingReply && (
        <SavedReplyPicker ticket={ticket} agentEmail={myEmail} nameOf={nameOf}
          onInsert={insert} onClose={() => setPickingReply(false)} />
      )}
    </div>
  );
}

export default TicketComposer;
