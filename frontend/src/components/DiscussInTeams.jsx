// Discuss in Teams (Neil, 12/05/2026): the ONE button on a task and on a
// ticket that takes the conversation to Microsoft Teams - one group chat
// with the people on the record, named after it, with its link already
// typed. Nexus has no chat of its own (Frontline Reach, 11/02/2026) and this
// does not add one: it is a link into Teams, built by lib/teamsLinks.js like
// every other Teams link. Nothing is sent until the person presses Send in
// Teams, nothing is stored in Nexus, and no permission or setup is needed.
//
// Hidden entirely when there is nobody else on the record to talk to (only
// yourself, only outside guests, only addresses that are not in Nexus
// People) - never a dead button. The caller leaves it off a confidential
// Ask HR ticket.
import { MessagesSquare } from 'lucide-react';
import { discussInTeams, DISCUSS_HINT } from '../lib/teamsLinks';

export default function DiscussInTeams({ emails, personById, myEmail = '', nameOf, topic = '', link = '', iconOnly = false, iconSize = 14, className, style, role, onOpen }) {
  const chat = discussInTeams({ emails, personById, myEmail, nameOf, topic, link });
  if (!chat) return null;
  return (
    <a href={chat.url} target="_blank" rel="noopener noreferrer"
      className={className} style={style} role={role}
      title={`Opens a Teams chat with ${chat.who}. ${DISCUSS_HINT}`}
      aria-label={`Discuss in Teams with ${chat.who}`}
      onClick={(e) => { e.stopPropagation(); onOpen?.(); }}>
      <MessagesSquare size={iconSize} aria-hidden="true" />{!iconOnly && ' Discuss in Teams'}
    </a>
  );
}
