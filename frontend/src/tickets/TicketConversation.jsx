// TicketConversation - split out of TicketsView.jsx (Oct 2026); the code below
// moved verbatim, see TicketsView.jsx for the module overview.
import { useTicketComments } from './useTicketComments';
import { useState } from 'react';
import { X, Lock } from 'lucide-react';
import { api } from '../api';
import { useTasks } from '../tasks/TasksContext';
import { richBodyHtml } from '../tasks/lib';
import { formatDateTime } from '../lib/datetime';
import { NX, chip, btn } from '../tasks/theme';
import { Avatar, useImageZoom } from '../tasks/components';
import { dialog as appDialog } from '../ui/dialog';
import { SkeletonBlocks } from '../components/AsyncState';
import { uploadTicketEvidence } from './evidenceUpload';
import {
  attachmentKindOf,
  attachFailed,
  escapeHtml,
} from './ticketViewShared';

// ── Conversation thread ──────────────────────────────────────────────────────
// Record / attach from the conversation (Pranshu, Oct 6: "if the same issue
// happens again there's no option to add a recording again"). The file goes
// to the ticket's Attachments straight away, and a link to it is added to
// the reply being written, so it is sent with the message.
// Shared by the computer's reply box (TicketComposer.jsx) and the phone's
// (TicketPhoneCard.jsx) - one way to attach, two layouts.
// `note`: the box is on Internal Note, so the file is the desk's too.
// `onLink(html, note)`: where the link goes - the side the upload started on,
// even if the switch was flipped while it was on its way.
export function useReplyAttach(ticketId, note, onLink) {
  const [going, setGoing] = useState(0);   // uploads on their way: Send waits for the last one
  const attach = async (f) => {
    setGoing((n) => n + 1);
    try {
      const kind = attachmentKindOf(f);
      let url = '';
      try { url = await uploadTicketEvidence(f, kind); } catch (e) {
        appDialog.alert(`"${f.name}" was not attached: ${e?.message || 'upload failed'}.`, { title: 'Attachment Not Saved' });
      }
      // A file that was not stored is not on the ticket: no row with nothing behind it.
      if (!url) return;
      await api.addTicketAttachment(ticketId, { name: f.name, size: `${Math.max(1, Math.round(f.size / 1024))} KB`, kind, url, ...(note ? { internal: true } : null) })
        .catch(attachFailed(f.name));
      const recording = kind === 'video' && /^ticket-recording-/.test(f.name);
      const text = recording ? 'Screen recording' : kind === 'audio' ? 'Voice note' : f.name;
      const what = recording ? 'Attached a screen recording' : kind === 'audio' ? 'Attached a voice note' : 'Attached';
      // A photo shows as the picture, like a pasted screenshot - not its file name.
      onLink(kind === 'image'
        ? `<p><img src="${escapeHtml(url)}" alt="${escapeHtml(f.name)}"></p>`
        : `<p>${what}: <a href="${escapeHtml(url)}">${escapeHtml(text)}</a></p>`, note);
    } finally { setGoing((n) => n - 1); }
  };
  return { attaching: going > 0, attach };
}

// The thread on a phone (the computer's is TicketThread.jsx); the phone card
// pins its own reply box to the bottom of the screen. `lead`: drawn above the
// first comment (the description). `reloadKey`: a change re-reads the thread.
// `canDelete(comment)`: whether this person may remove that one.
function TicketConversation({ ticketId, nameOf, canDelete = null, newSince, ticket = null, lead = null, reloadKey = 0 }) {
  const { comments: rows, reload } = useTicketComments(ticketId, reloadKey, ticket?.lastCommentAt);
  const [zoomImage, zoomViewer] = useImageZoom();
  // A comment updates the ticket row itself (last_comment_at, which drives
  // the "Needs a comment" staleness badge - ticketMeta.js's commentStale) -
  // reload() above only re-fetches the comment thread, so without this the
  // ticket sitting in TasksContext's own state still held the OLD
  // lastCommentAt, and the badge never cleared after actually commenting
  // (Pranshu, Sep 17 2026). reloadTickets() re-pulls the ticket list - only
  // the tickets, not the whole task workspace (Oct 2026 review) - so the
  // drawer (and every list/board cell showing this ticket) picks up the new
  // value.
  const { reloadTickets } = useTasks();
  const del = async (c) => {
    const ok = await appDialog.confirm(`Delete this ${c.internal ? 'internal note' : 'comment'}? It cannot be brought back. Pictures it showed are kept with the ticket's records.`,
      { title: c.internal ? 'Delete Internal Note' : 'Delete Comment', confirmText: 'Delete', danger: true });
    if (!ok) return;
    try { await api.deleteTicketComment(c.id); }
    catch (e) { appDialog.alert(`Could not delete it: ${e?.message || e}`, { title: 'Not Deleted' }); return; }
    await Promise.all([reload(), reloadTickets?.()]);
  };

  return (
    <div>
      {zoomViewer}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginBottom: 12 }}>
        {lead}
        {rows === null ? <div style={{ padding: '6px 0' }}><SkeletonBlocks count={4} height={44} /></div>
          : rows.length === 0 ? <div style={{ fontSize: 13, color: NX.faint, textAlign: 'center', padding: 16 }}>{lead ? 'No replies yet.' : 'No comments yet.'}</div>
            : rows.map((c) => (
              <div key={c.id} style={{ display: 'flex', gap: 8, ...(c.internal ? { background: 'rgba(245,158,11,0.08)', border: '1px solid rgba(245,158,11,0.35)', borderRadius: 10, padding: 8 } : {}),
                ...(newSince !== undefined && (c.createdAt || '') > newSince && !c.internal ? { background: 'rgba(37,99,235,0.06)', borderRadius: 10, padding: 8 } : {}) }}>
                <Avatar email={c.authorId} name={nameOf(c.authorId)} size={26} />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', rowGap: 2 }}>
                    <span style={{ fontSize: 13, fontWeight: 600, color: NX.ink }}>{nameOf(c.authorId) || c.authorId}</span>
                    {c.internal && <span style={{ ...chip(NX.amber, 'rgba(245,158,11,0.16)'), display: 'inline-flex', alignItems: 'center', gap: 3 }}><Lock size={10} /> Internal Note</span>}
                    {newSince !== undefined && (c.createdAt || '') > newSince && (
                      <span style={{ ...chip(NX.blue, 'rgba(37,99,235,0.14)'), fontSize: 11 }}>New</span>
                    )}
                    <span style={{ fontSize: 11, color: NX.faint }}>{formatDateTime(c.createdAt)}</span>
                    {canDelete?.(c) && (
                      <button onClick={() => del(c)} title="Delete" aria-label="Delete comment" style={{ ...btn('ghost'), padding: 2, marginLeft: 'auto', color: NX.faint }}><X size={13} /></button>
                    )}
                  </div>
                  {/* richBodyHtml sanitizes, and wraps a plain-text body (every
                      comment written before this change) in paragraphs - so old
                      and new comments render the same way. */}
                  <div className="nx-rich-body" style={{ fontSize: 13, color: NX.dim, marginTop: 2 }} onClick={zoomImage}
                    dangerouslySetInnerHTML={{ __html: richBodyHtml(c.body, nameOf) }} />
                </div>
              </div>
            ))}
      </div>
    </div>
  );
}

export { TicketConversation };
