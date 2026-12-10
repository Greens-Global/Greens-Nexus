// Waiting On Others (12/10/2026, Tasks Round 4): what I handed to someone
// else and whether it is moving. The rows are `waitingOnOthers` in lib.js -
// the one rule, also read by Tasks Home - built from tasks already loaded.
// Nudge never sends anything: it opens the task with a comment waiting in
// the comment box ("@Ben Cho where does this stand?"), the same rule as a
// ticket's Nudge. The 11/17 look: titles over hairlines, states as words.
import { useMemo } from 'react';
import { BellRing } from 'lucide-react';
import { NX, FONT, btn } from './theme';
import { waitingOnOthers, taskAssignees, fmtDate, todayISO } from './lib';
import { nudgeDraft, waitWords } from './waitingWords';

const GROUPS = [
  { key: 'late', label: 'Late' },
  { key: 'soon', label: 'Due Soon' },
  { key: 'later', label: 'Later' },
];

export default function WaitingView({ tasks, myEmail, nameOf, projectName, onOpen, isMobile = false }) {
  const rows = useMemo(() => waitingOnOthers(tasks, myEmail), [tasks, myEmail]);
  const today = todayISO();

  if (!rows.length) {
    return (
      <div style={{ padding: '40px 24px', fontFamily: FONT, color: NX.dim, fontSize: 14 }}>
        Nothing you handed to someone else is open. A task you make or own and assign to another person shows here until it is done.
      </div>
    );
  }
  const late = rows.filter((r) => r.waitBucket === 'late').length;
  const nudge = (t) => { nudgeDraft(t, nameOf); onOpen(t.id); };

  return (
    <div style={{ fontFamily: FONT, padding: isMobile ? '12px 12px 0' : '8px 24px 0', maxWidth: 1100 }}>
      <p style={{ margin: '0 0 8px', fontSize: 14, color: NX.dim }}>
        {rows.length} {rows.length === 1 ? 'task' : 'tasks'} you handed to someone else
        {late ? <> - <span style={{ color: NX.red, fontWeight: 600 }}>{late} late</span></> : null}.
      </p>
      {GROUPS.map((g) => {
        const list = rows.filter((r) => r.waitBucket === g.key);
        if (!list.length) return null;
        return (
          <section key={g.key} aria-label={g.label} style={{ marginTop: 18 }}>
            <h3 style={{ margin: 0, padding: '0 0 6px', fontSize: 15, fontWeight: 700, color: g.key === 'late' ? NX.red : NX.ink, borderBottom: `1px solid ${NX.border}` }}>
              {g.label} <span style={{ fontSize: 12, fontWeight: 500, color: NX.faint }}>{list.length}</span>
            </h3>
            {list.map(({ task: t, quietSince }) => {
              const who = taskAssignees(t).map((e) => nameOf(e)).join(', ');
              const when = waitWords(t, today);
              const proj = t.projectId ? projectName?.(t.projectId) : '';
              return (
                <div key={t.id} data-waiting-row={t.id} className="nx-row-hover"
                  style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '10px 0', borderBottom: `1px solid ${NX.border2}` }}>
                  <button type="button" onClick={() => onOpen(t.id)}
                    style={{ all: 'unset', cursor: 'pointer', flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 14, fontWeight: 600, color: NX.ink, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{t.title}</div>
                    <div style={{ fontSize: 12, color: NX.dim, marginTop: 2 }}>
                      With {who}
                      {' - '}<span style={when.late ? { color: NX.red, fontWeight: 600 } : undefined}>{when.text}</span>
                      {quietSince && quietSince < today ? <> - No update since {fmtDate(quietSince)}</> : null}
                      {proj ? <> - {proj}</> : null}
                    </div>
                  </button>
                  <button type="button" onClick={() => nudge(t)} title={`Open the task with a comment to ${who} ready to send`}
                    style={{ ...btn('outline'), padding: '5px 10px', fontSize: 12, color: NX.dim, flexShrink: 0 }}>
                    <BellRing size={13} />Nudge
                  </button>
                </div>
              );
            })}
          </section>
        );
      })}
    </div>
  );
}
