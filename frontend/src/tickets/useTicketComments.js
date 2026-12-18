// The drawer refreshes on both local saves and live ticket updates. Only the
// latest read for this visit may replace the conversation.
import { api } from '../api';
import { useTaskRows } from '../tasks/useTaskRows';

const fetchComments = async (id) => {
  const list = await api.getTicketComments(id);
  return Array.isArray(list) ? list : [];
};

export function useTicketComments(ticketId, reloadKey, lastCommentAt) {
  const revision = `${reloadKey}:${lastCommentAt || ''}`;
  const { rows, readFailed, reload } = useTaskRows(fetchComments, ticketId, revision);
  return { comments: rows ?? (readFailed ? [] : null), reload };
}
