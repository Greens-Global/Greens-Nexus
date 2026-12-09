// A quiz in progress keeps its answers in this browser (12/09/2026): the
// server keeps the open attempt (the same questions come back on Continue the
// Quiz), but the answers lived only on the screen, so leaving a 20-question
// quiz halfway lost every one. Keyed by the attempt, which is the person's
// own; cleared when the attempt is submitted. Answers only - never a score.
const KEY = (attemptId) => `nx-kb-quiz:${attemptId}`;
const MAX_AGE_MS = 14 * 24 * 3600 * 1000;

function store() {
  try { return typeof window !== 'undefined' ? window.localStorage : null; } catch { return null; }
}

export function loadQuizDraft(attemptId) {
  const s = store();
  if (!s || !attemptId) return {};
  try {
    const raw = JSON.parse(s.getItem(KEY(attemptId)) || 'null');
    if (!raw || typeof raw !== 'object' || !raw.answers || Date.now() - (raw.at || 0) > MAX_AGE_MS) return {};
    return raw.answers;
  } catch { return {}; }
}

export function saveQuizDraft(attemptId, answers) {
  const s = store();
  if (!s || !attemptId) return;
  try {
    if (!answers || !Object.keys(answers).length) s.removeItem(KEY(attemptId));
    else s.setItem(KEY(attemptId), JSON.stringify({ at: Date.now(), answers }));
  } catch { /* a full or blocked store only loses the draft */ }
}

export function clearQuizDraft(attemptId) {
  const s = store();
  if (!s || !attemptId) return;
  try { s.removeItem(KEY(attemptId)); } catch { /* nothing to clear */ }
}

// Keep only answers to questions this attempt shows (a draft from an older
// shape never fills a question it does not have).
export function draftFor(attempt) {
  const saved = loadQuizDraft(attempt?.attempt_id);
  const ids = new Set((attempt?.questions || []).map((q) => q._id));
  return Object.fromEntries(Object.entries(saved).filter(([k]) => ids.has(k)));
}
