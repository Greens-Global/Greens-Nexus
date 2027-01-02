// What a quiz teaches once it is answered (Neil, 01/01/2027: "it told me I
// passed but never showed me what I missed"). One list for the final quiz and
// the checkpoints: each missed question with what the person picked, the right
// answer, why, and the lesson to reread; the ones they got right fold away.
// The server decides whether the right answer is in the data at all
// (routers/kb_training._question_review): with a pass and on a checkpoint yes,
// for someone who still has to pass no.
import { useState } from 'react';
import { Check, X, BookOpen, ChevronDown, Lightbulb } from 'lucide-react';
import { plural } from '../lib';

const MARK = {
  right: { Icon: Check, cls: 'right' },
  wrong: { Icon: X, cls: 'wrong' },
  none: { Icon: null, cls: '' },
};

function Option({ o }) {
  const told = typeof o.right === 'boolean';
  const m = told && o.right ? MARK.right : o.picked && !(told && o.right) ? MARK.wrong : MARK.none;
  const word = o.picked ? (told && o.right ? 'Your answer, and right' : 'Your answer') : told && o.right ? 'Right answer' : '';
  return (
    <li className={m.cls}>
      <span className="kb-rev-mark" aria-hidden="true">{m.Icon && <m.Icon size={15} strokeWidth={2.5} />}</span>
      <span className="kb-rev-opt">{o.text}</span>
      {word && <span className="kb-rev-word">{word}</span>}
    </li>
  );
}

function Order({ label, items }) {
  return <div className="kb-rev-order"><b>{label}</b><ol>{items.map((t, i) => <li key={i}>{t}</li>)}</ol></div>;
}

function Question({ r, onLesson }) {
  // A miss on a multi-pick still to be passed: some of what was picked may be right, so nothing is crossed out.
  const unsure = !r.correct && r.type === 'multi' && r.options.every((o) => typeof o.right !== 'boolean');
  return (
    <li className="kb-rev-q">
      <h3 className="kb-rev-title">{r.q}</h3>
      {r.unanswered && <div className="kb-meta">You did not answer this one.</div>}
      {r.options?.length > 0 && !unsure && <ul className="kb-rev-options">{r.options.map((o, i) => <Option key={i} o={o} />)}</ul>}
      {unsure && !r.unanswered && <div className="kb-meta">You picked: {r.options.filter((o) => o.picked).map((o) => o.text).join('; ')}. That is not the full and correct set.</div>}
      {r.type === 'order' && (r.yours?.length > 0 || r.right_order?.length > 0) && (
        <div className="kb-rev-orders">
          {r.yours?.length > 0 && <Order label="Your order" items={r.yours} />}
          {!r.correct && r.right_order?.length > 0 && <Order label="The right order" items={r.right_order} />}
        </div>
      )}
      {r.type === 'short' && r.text && <div className="kb-meta">You wrote: {r.text}</div>}
      {r.explanation && <p className="kb-rev-why"><Lightbulb size={16} aria-hidden="true" /><span>{r.explanation}</span></p>}
      {r.lesson_id && onLesson && !r.correct && <button type="button" className="kb-rev-lesson" onClick={() => onLesson(r.lesson_id)}><BookOpen size={15} aria-hidden="true" />Reread {r.lesson_title}</button>}
    </li>
  );
}

export default function QuizReview({ review = [], onLesson, missedTitle = 'What You Missed', note = '' }) {
  const [open, setOpen] = useState(false);
  const missed = review.filter((r) => !r.correct);
  const right = review.filter((r) => r.correct);
  if (!review.length) return null;
  return (
    <div className="kb-rev">
      {missed.length > 0 && (
        <section>
          <h2 className="docs-h3">{missedTitle}</h2>
          {note && <div className="kb-meta">{note}</div>}
          <ol className="kb-rev-list">{missed.map((r) => <Question key={r.id} r={r} onLesson={onLesson} />)}</ol>
        </section>
      )}
      {right.length > 0 && (
        <section>
          <button type="button" className="kb-rev-fold" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
            <ChevronDown size={16} className={open ? 'kb-flip' : ''} aria-hidden="true" />{missed.length ? `The ${plural(right.length, 'Question')} You Got Right` : `All ${plural(right.length, 'Question')}, With Why`}
          </button>
          {open && <ol className="kb-rev-list">{right.map((r) => <Question key={r.id} r={r} onLesson={onLesson} />)}</ol>}
        </section>
      )}
    </div>
  );
}
