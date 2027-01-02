// The final quiz and the checkpoints: asking, and what comes back. Graded on
// the server (routers/kb_training). A pass goes to CourseFinish; a miss and a
// checkpoint teach through QuizReview (Neil, 01/01/2027).
import { useCallback, useEffect, useState } from 'react';
import { Check, Lock, RotateCcw } from 'lucide-react';
import { api } from '../../api';
import AsyncSection from '../../components/AsyncState';
import LoadingButton from '../../ui/LoadingButton';
import ProgressTrack from '../../ui/ProgressTrack';
import { Banner } from '../components/Chips';
import { useToast, errText } from '../components/Toast';
import { plural } from '../lib';
import { OrderAnswer, ShortAnswer, PhotoAnswer, hasAnswer } from './QuestionInputs';
import QuizReview from './QuizReview';

// Answers picked so far stay with the attempt: opening a lesson or reloading
// the page mid-quiz used to hand back the same questions with nothing picked.
const keptKey = (id) => `nx-kb-quiz:${id}`;
const readKept = (id) => { try { return JSON.parse(sessionStorage.getItem(keptKey(id)) || '{}') || {}; } catch { return {}; } };
const keep = (id, answers) => { try { sessionStorage.setItem(keptKey(id), JSON.stringify(answers)); } catch { /* private window: kept on the page only */ } };
const forget = (id) => { try { sessionStorage.removeItem(keptKey(id)); } catch { /* nothing was kept */ } };

function useAnswers(attemptId) {
  const [answers, setAnswers] = useState({});
  useEffect(() => { setAnswers(attemptId ? readKept(attemptId) : {}); }, [attemptId]);
  const answer = (qid, v) => setAnswers((a) => { const next = { ...a, [qid]: v }; keep(attemptId, next); return next; });
  return [answers, answer];
}

function Questions({ questions, answers, answer }) {
  const pick = (q, pos) => {
    const cur = answers[q._id] || [];
    answer(q._id, q.type !== 'multi' ? [pos] : cur.includes(pos) ? cur.filter((x) => x !== pos) : [...cur, pos]);
  };
  return questions.map((q, i) => (
    <section key={q._id} className="kb-quiz-q" role="group" aria-labelledby={`kbq-${q._id}`}>
      <div className="kb-quiz-text" id={`kbq-${q._id}`}>{i + 1}. {q.q}{q.type === 'multi' && <span className="kb-meta"> (choose all that apply)</span>}</div>
      {q.type === 'order' ? <OrderAnswer q={q} value={answers[q._id]} onChange={(v) => answer(q._id, v)} />
        : q.type === 'short' ? <ShortAnswer q={q} value={answers[q._id]} onChange={(v) => answer(q._id, v)} />
        : q.type === 'photo' ? <PhotoAnswer q={q} value={answers[q._id]} onChange={(v) => answer(q._id, v)} />
        : q.options.map((o, pos) => {
          const on = (answers[q._id] || []).includes(pos);
          return <label key={pos} className={`kb-option${on ? ' on' : ''}`}><input type={q.type === 'multi' ? 'checkbox' : 'radio'} name={q._id} checked={on} onChange={() => pick(q, pos)} /><span>{o}</span></label>;
        })}
    </section>
  ));
}

function Head({ course, title, children }) {
  return (
    <header className="docs-page-head">
      <div className="docs-crumb">{course.title}<span>/</span>Final Quiz</div>
      <h1 className="docs-h2 kb-lesson-title">{title}</h1>
      {children}
    </header>
  );
}

// `onDone` reads the course again; `onPassed` opens its finish page.
export function Quiz({ course, onDone, onPassed, onLesson }) {
  const toast = useToast();
  const [attempt, setAttempt] = useState(null);
  const [result, setResult] = useState(null);
  const [answers, answer] = useAnswers(attempt?.attempt_id);
  const quiz = course.quiz;
  useEffect(() => { if (result || attempt) window.scrollTo?.({ top: 0, behavior: 'auto' }); }, [result, attempt]);
  const start = async () => {
    try { setAttempt(await api.kbQuizStart(course.id)); setResult(null); return undefined; } catch (e) { toast(errText(e), 'err'); throw e; }
  };
  const submit = async () => {
    try {
      const r = await api.kbQuizSubmit(attempt.attempt_id, answers);
      forget(attempt.attempt_id);
      await onDone();
      if (r.passed) onPassed(); else { setResult(r); setAttempt(null); }
      return undefined;
    } catch (e) {
      toast(errText(e), 'err');
      if (e?.status === 409) { forget(attempt.attempt_id); setAttempt(null); onDone(); }   // it changed, or it was sent from another tab
      throw e;
    }
  };
  if (result?.pending_review) {
    return (
      <article key="review" className="docs-article kb-article kb-lesson-article">
        <Head course={course} title="Waiting for Review"><p className="docs-lede">Your photo goes to your manager or the course owner. You get a bell with your result; this does not use a try until it is reviewed.</p></Head>
      </article>
    );
  }
  if (result) {
    return (
      <article key="result" className="docs-article kb-article kb-lesson-article">
        <Head course={course} title="Not Yet">
          <p className="docs-lede">You got {result.correct} of {result.total} right, {result.score}%. It takes {result.pass_pct}% to pass. {result.locked ? `You have no tries left. Ask ${course.owner_name || 'the course owner'} to unlock another round.` : `You have ${plural(result.tries_left, 'try', 'tries')} left.`}</p>
        </Head>
        <QuizReview review={result.review} onLesson={onLesson} missedTitle="Reread These Before You Try Again" note="The right answers show once you pass. The next try draws from the same lessons." />
        {!result.locked && <div className="kb-quiz-foot"><LoadingButton className="kb-btn pri lg" onClick={start} busyLabel="Opening…" doneLabel="Ready" icon={<RotateCcw />}>Try Again</LoadingButton></div>}
      </article>
    );
  }
  if (!attempt) {
    const last = quiz.last && !quiz.passed && quiz.last.missed?.length > 0 ? quiz.last : null;
    const reread = last ? [...new Map(last.missed.filter((m) => m.lesson_id && m.lesson_title).map((m) => [m.lesson_id, m.lesson_title])).entries()] : [];
    return (
      <article key="start" className="docs-article kb-article kb-lesson-article">
        <Head course={course} title="Final Quiz">
          <p className="docs-lede">{plural(quiz.draw || quiz.question_count, 'question')}{quiz.draw ? ` drawn from ${quiz.question_count}` : ''}. It takes {quiz.pass_pct}% to pass, and you have {plural(quiz.tries_allowed, 'try', 'tries')}{quiz.tries_used ? ` (${quiz.tries_used} used)` : ''}. Afterward you see what you missed and why.</p>
        </Head>
        <div className="kb-quiz-foot">
          {quiz.in_review ? <Banner kind="blue" icon={Lock}>Your answers are waiting for a photo review. You get a bell with the result.</Banner>
            : quiz.locked ? <Banner kind="amber" icon={Lock}>Finish every lesson first. The quiz opens when the last one is marked done.</Banner>
            : quiz.tries_left === 0 ? <Banner kind="red" icon={Lock}>No tries left. Ask {course.owner_name || 'the course owner'} to unlock another round.</Banner>
            : <LoadingButton className="kb-btn pri lg" onClick={start} busyLabel="Opening…" doneLabel="Ready">{quiz.open_attempt_id ? 'Continue the Quiz' : 'Start the Quiz'}</LoadingButton>}
        </div>
        {last && (
          <div className="kb-meta kb-quiz-last">Your last try was {last.score}%.{reread.length > 0 && <> Reread {reread.map(([id, title], i) => <span key={id}>{i ? ', ' : ''}<button type="button" className="kb-rev-link" onClick={() => onLesson(id)}>{title}</button></span>)}.</>}</div>
        )}
      </article>
    );
  }
  const total = attempt.questions.length;
  const answered = attempt.questions.filter((q) => hasAnswer(answers[q._id])).length;
  return (
    <article key="ask" className="docs-article kb-article kb-lesson-article">   {/* keyed: each page's button is its own, never the last one still showing its check */}
      <Head course={course} title="Final Quiz">
        <div className="kb-meta" style={{ marginTop: 10 }}>Try {attempt.try_number || (quiz.tries_used + 1)}. {attempt.pass_pct}% to pass. {answered} of {total} answered.</div>
        <ProgressTrack size="sm" value={total ? answered / total : 0} state={answered >= total ? 'done' : 'live'} label="Questions answered" valueText={`${answered} of ${total} answered`} style={{ marginTop: 8 }} />
      </Head>
      <Questions questions={attempt.questions} answers={answers} answer={answer} />
      <div className="kb-quiz-foot">
        <LoadingButton className="kb-btn pri lg" disabled={!total || answered < total} onClick={submit} busyLabel="Checking…" doneLabel="Checked">Submit Answers</LoadingButton>
        {answered < total && <span className="kb-meta">Answer every question to submit. {plural(total - answered, 'question')} to go.</span>}
      </div>
    </article>
  );
}

export function Checkpoint({ course, lesson, onDone, onLesson }) {
  const toast = useToast();
  const [attempt, setAttempt] = useState(null);
  const [result, setResult] = useState(null);
  const [err, setErr] = useState('');
  const [answers, answer] = useAnswers(attempt?.attempt_id);
  const start = useCallback(() => {
    setErr(''); setResult(null); setAttempt(null);
    return api.kbCheckpointStart(course.id, lesson._id).then(setAttempt).catch((e) => setErr(errText(e)));
  }, [course.id, lesson._id]);
  useEffect(() => { start(); }, [start]);
  const submit = async () => {
    try { const r = await api.kbCheckpointSubmit(attempt.attempt_id, answers); forget(attempt.attempt_id); setResult(r); onDone(); return undefined; }
    catch (e) { toast(errText(e), 'err'); throw e; }
  };
  if (result) {
    return (
      <div className="kb-quiz">
        <p className="kb-quiz-score">{result.missed.length ? `${result.correct} of ${result.total} right.` : <><Check size={18} aria-hidden="true" />All {result.total} right.</>} <span className="kb-meta">This is practice. It does not count as a quiz try.</span></p>
        <QuizReview review={result.review} onLesson={onLesson} />
        <div className="kb-quiz-foot"><button type="button" className="kb-btn" onClick={start}><RotateCcw />Practice Again</button></div>
      </div>
    );
  }
  const total = attempt?.questions.length || 0;
  const answered = attempt ? attempt.questions.filter((q) => hasAnswer(answers[q._id])).length : 0;
  return (
    <AsyncSection loading={!attempt && !err} error={err ? new Error(err) : null} errorMessage={err} onRetry={start}>
      {attempt && (
        <div className="kb-quiz">
          <Questions questions={attempt.questions} answers={answers} answer={answer} />
          <div className="kb-quiz-foot">
            <LoadingButton className="kb-btn pri lg" disabled={!total || answered < total} onClick={submit} busyLabel="Checking…" doneLabel="Checked">Check My Answers</LoadingButton>
            {answered < total && <span className="kb-meta">{plural(total - answered, 'question')} to go.</span>}
          </div>
        </div>
      )}
    </AsyncSection>
  );
}
