// Taking a course: the course home (what it is, what you will learn, the
// outline - Neil, 11/07/2026), then lessons (a Library page pinned to its
// version, or its own content), checkpoints, the final quiz (graded on the
// server), the result with what to reread, the certificate.
import { useEffect, useRef, useState } from 'react';
import { Check, Lock, Award, Download, BookOpen, RotateCcw, AlertTriangle, ChevronRight, ChevronLeft, ChevronDown, MapPin, UserCheck, Home, Clock, Compass, Play } from 'lucide-react';
import { api, saveBlob } from '../../api';
import AsyncSection from '../../components/AsyncState';
import Blocks from '../components/Blocks';
import { Banner } from '../components/Chips';
import { useToast, errText } from '../components/Toast';
import { useTrailCrumbs } from '../../components/PageTrail';
import { goKb, fmtDate, plural, minutesText } from '../lib';
import { OrderAnswer, ShortAnswer, PhotoAnswer, hasAnswer } from './QuestionInputs';
import { draftFor, saveQuizDraft, clearQuizDraft } from './quizDraft';
import { SkeletonBlocks } from '../../components/AsyncState';
import { RateCourse } from './CourseFeedback';
import { courseTrackState, continueCourse } from './MyTraining';
import { LevelChip } from './cards';
import { shelfOf, isStarted, courseSteps, titleWords } from './catalogModel';
import ProgressTrack from '../../ui/ProgressTrack';
import LoadingButton from '../../ui/LoadingButton';
import { useIsMobile } from '../../lib/useIsMobile';

// One question and its answer box, the same in a checkpoint and the quiz.
// `locked` shows the answer given without letting it change (a graded checkpoint).
function QuestionField({ q, n, value, onChange, locked = false }) {
  const pick = (pos) => {
    if (locked) return;
    const cur = value || [];
    onChange(q.type === 'multi' ? (cur.includes(pos) ? cur.filter((x) => x !== pos) : [...cur, pos]) : [pos]);
  };
  return (
    <>
      <div className="kb-q-text">{n}. {q.q}{q.type === 'multi' && <span className="kb-meta" style={{ fontWeight: 400 }}> (choose all that apply)</span>}</div>
      {q.type === 'order' ? <OrderAnswer q={q} value={value} onChange={locked ? () => {} : onChange} />
        : q.type === 'short' ? <ShortAnswer q={q} value={value} onChange={locked ? () => {} : onChange} />
        : q.type === 'photo' ? <PhotoAnswer q={q} value={value} onChange={locked ? () => {} : onChange} />
        : q.options.map((o, pos) => {
          const on = (value || []).includes(pos);
          return <label key={pos} className={`kb-option${on ? ' on' : ''}${locked ? ' locked' : ''}`}><input type={q.type === 'multi' ? 'checkbox' : 'radio'} name={q._id} checked={on} disabled={locked && !on} onChange={() => pick(pos)} /><span>{o}</span></label>;
        })}
    </>
  );
}

// Where to reread: the lesson's name as a link that opens it (12/09/2026 -
// it was a chip that went nowhere).
function RereadLink({ id, title, onRead }) {
  if (!title) return null;
  if (!id || !onRead) return <span className="kb-reread"><BookOpen size={13} />{title}</span>;
  return <button type="button" className="kb-reread link" onClick={() => onRead(id)}><BookOpen size={13} />Reread {title}<ChevronRight size={13} /></button>;
}

function Quiz({ course, onDone, onRead }) {
  const toast = useToast();
  const [attempt, setAttempt] = useState(null);
  const [answers, setAnswers] = useState({});
  const [result, setResult] = useState(null);
  const [busy, setBusy] = useState(false);
  const [nudge, setNudge] = useState('');   // the question a Submit press pointed at
  const start = async () => {
    setBusy(true);
    try { const a = await api.kbQuizStart(course.id); setAttempt(a); setAnswers(draftFor(a)); setResult(null); } catch (e) { toast(errText(e), 'err'); } finally { setBusy(false); }
  };
  const answer = (q, v) => setAnswers((a) => { const next = { ...a, [q._id]: v }; saveQuizDraft(attempt?.attempt_id, next); return next; });
  // The button carries its own answer (LoadingButton): the result shows once its check has been seen.
  const submit = async () => {
    let r;
    try { r = await api.kbQuizSubmit(attempt.attempt_id, answers); } catch (e) { toast(errText(e), 'err'); throw e; }
    clearQuizDraft(attempt.attempt_id);
    return () => { setResult(r); onDone(); };
  };
  const quiz = course.quiz;
  if (result?.pending_review) {
    return (
      <section className="kb-quiz-end">
        <div className="kb-quiz-verdict">Waiting for Review</div>
        <div className="kb-meta">Your photo goes to your manager or the course owner. You get a bell with your result; this does not use a try until it is reviewed.</div>
      </section>
    );
  }
  if (result) {
    const pct = result.score;
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <section className="kb-quiz-end">
          <div className="kb-ring" style={{ background: `conic-gradient(${result.passed ? 'var(--kb-green)' : '#dc2626'} 0 ${pct}%, var(--kb-line) ${pct}% 100%)` }}><div><b style={{ fontSize: 32, letterSpacing: '-.02em', lineHeight: 1 }}>{pct}%</b><span className="kb-meta">{result.correct} of {result.total}</span></div></div>
          <div className="kb-quiz-verdict">{result.passed ? 'You Passed' : 'Not Quite'}</div>
          <div className="kb-meta">{result.passed ? '' : `You need ${result.pass_pct}% to pass. `}Try {result.tries_used}{result.locked ? ' · no tries left: your manager can unlock another round' : result.passed ? '' : ` · ${result.tries_left} ${result.tries_left === 1 ? 'try' : 'tries'} left`}</div>
        </section>
        {!result.passed && result.missed.length > 0 && (
          <section className="kb-qlist">
            <h2 className="kb-shelf-title">Reread These Before You Try Again</h2>
            {result.missed.map((m) => (
              <div key={m.id} className="kb-q">
                <div className="kb-q-text">{m.q}{m.unanswered ? <span className="kb-meta" style={{ fontWeight: 400 }}> (not answered)</span> : ''}</div>
                {m.explanation && <div className="kb-meta">{m.explanation}</div>}
                <RereadLink id={m.lesson_id} title={m.lesson_title} onRead={onRead} />
              </div>
            ))}
            <div className="kb-meta" style={{ paddingTop: 10 }}>The quiz never shows its answers. The next try draws from the same lessons.</div>
          </section>
        )}
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          {result.passed ? <button type="button" className="kb-btn pri" onClick={onDone}><Award />See Your Certificate</button>
            : !result.locked ? <button type="button" className="kb-btn pri" onClick={start} disabled={busy}><RotateCcw />Try Again</button> : null}
        </div>
      </div>
    );
  }
  if (!attempt) {
    const lastMissed = (quiz.last?.missed || []).filter((m, i, a) => m.lesson_title && a.findIndex((x) => x.lesson_title === m.lesson_title) === i);
    return (
      <section className="kb-quiz-start">
        <h2 className="kb-quiz-verdict" style={{ margin: 0 }}>Final Quiz</h2>
        <div className="kb-meta">{quiz.draw ? `${quiz.draw} questions drawn from ${quiz.question_count}` : plural(quiz.question_count, 'question')} · {quiz.pass_pct}% to pass · {quiz.tries_allowed} tries{quiz.tries_used ? ` (${quiz.tries_used} used)` : ''} · your answers are kept on this device until you submit</div>
        {quiz.in_review ? <Banner kind="blue" icon={Lock}>Your answers are waiting for a photo review. You get a bell with the result.</Banner>
          : quiz.locked ? <Banner kind="amber" icon={Lock}>Finish every lesson first. The quiz opens when the last one is marked done.</Banner>
          : quiz.passed ? <Banner kind="green" icon={Check}>You passed with {quiz.score}%.</Banner>
          : quiz.tries_left === 0 ? <Banner kind="red" icon={Lock}>No tries left. Ask your manager to unlock another round; they get a bell from the course report.</Banner>
          : <button type="button" className="kb-btn pri lg" style={{ alignSelf: 'flex-start' }} disabled={busy} onClick={start}>{quiz.open_attempt_id ? 'Continue the Quiz' : 'Start the Quiz'}</button>}
        {quiz.last && !quiz.passed && lastMissed.length > 0 && (
          <div className="kb-quiz-last">
            <div className="kb-meta">Last try: {quiz.last.score}%. Worth rereading first:</div>
            {lastMissed.map((m) => <RereadLink key={m.lesson_title} id={m.lesson_id} title={m.lesson_title} onRead={onRead} />)}
          </div>
        )}
      </section>
    );
  }
  const total = attempt.questions.length;
  const open = attempt.questions.filter((q) => !hasAnswer(answers[q._id]));
  const answered = total - open.length;
  const toFirstOpen = () => {
    const q = open[0];
    if (!q) return;
    setNudge(q._id);
    document.getElementById(`kb-q-${q._id}`)?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
  };
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <section className="kb-quiz-head">
        <div className="kb-title" style={{ fontSize: 15 }}>Final Quiz</div>
        <div className="kb-meta">Try {attempt.try_number || (quiz.tries_used + 1)} · {attempt.pass_pct}% to pass · {answered} of {total} answered</div>
        <ProgressTrack size="sm" value={total ? answered / total : 0} state={answered >= total ? 'done' : 'live'} label="Questions answered" valueText={`${answered} of ${total} answered`} style={{ marginTop: 8 }} />
      </section>
      <section className="kb-qlist">
        {attempt.questions.map((q, i) => (
          <div key={q._id} id={`kb-q-${q._id}`} className={`kb-q${nudge === q._id && !hasAnswer(answers[q._id]) ? ' nudge' : ''}`}>
            <QuestionField q={q} n={i + 1} value={answers[q._id]} onChange={(v) => answer(q, v)} />
          </div>
        ))}
      </section>
      <div className="kb-quiz-submit">
        <LoadingButton className="kb-btn pri lg" onClick={async () => { if (open.length) { toFirstOpen(); return false; } return submit(); }} busyLabel="Submitting…" doneLabel="Submitted">Submit Answers</LoadingButton>
        {open.length > 0 && <span className="kb-meta">{plural(open.length, 'question')} still to answer. Submit takes you to the first one.</span>}
      </div>
    </div>
  );
}

// Try These Again draws the questions afresh: a new round is a new mount.
function Checkpoint(props) {
  const [round, setRound] = useState(0);
  return <CheckpointRound key={round} {...props} onAgain={() => setRound((n) => n + 1)} />;
}

function CheckpointRound({ course, lesson, onDone, onAgain }) {
  const toast = useToast();
  const [attempt, setAttempt] = useState(null);
  const [answers, setAnswers] = useState({});
  const [result, setResult] = useState(null);
  useEffect(() => {
    api.kbCheckpointStart(course.id, lesson._id).then(setAttempt).catch((e) => toast(errText(e), 'err'));
  }, [course.id, lesson._id, toast]);
  const submit = async () => {
    let r;
    try { r = await api.kbCheckpointSubmit(attempt.attempt_id, answers); } catch (e) { toast(errText(e), 'err'); throw e; }
    return () => { setResult(r); onDone(); };
  };
  if (!attempt) return <SkeletonBlocks count={3} height={64} />;
  const byId = Object.fromEntries((result?.results || []).map((r) => [r.id, r]));
  const open = attempt.questions.filter((q) => !hasAnswer(answers[q._id])).length;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      {!result && <div className="kb-meta">Practice: it never counts as a quiz try, and each answer is explained once you check.</div>}
      {result && (
        <div className="kb-cp-score" role="status">
          <b>{result.correct} of {result.total} right</b>
          <span className="kb-meta">{result.correct === result.total ? 'Every one. On to the next lesson.' : 'Each miss is explained below, with the answer.'}</span>
        </div>
      )}
      <section className="kb-qlist">
        {attempt.questions.map((q, i) => {
          const r = byId[q._id];
          return (
            <div key={q._id} className="kb-q">
              <QuestionField q={q} n={i + 1} value={answers[q._id]} onChange={(v) => setAnswers((a) => ({ ...a, [q._id]: v }))} locked={!!result} />
              {r && (
                <div className={`kb-q-feedback ${r.ok ? 'ok' : 'miss'}`}>
                  <b>{r.ok ? 'Right.' : 'Not quite.'}</b>
                  {!r.ok && r.answer?.length > 0 && <> {q.type === 'order' ? 'The order: ' : q.type === 'short' ? 'It needs: ' : r.answer.length > 1 ? 'The answers: ' : 'The answer: '}<b>{r.answer.join(q.type === 'order' ? ', then ' : q.type === 'short' ? ', ' : '; ')}</b>.</>}
                  {r.explanation && <span className="kb-meta" style={{ display: 'block', marginTop: 2 }}>{r.explanation}</span>}
                </div>
              )}
            </div>
          );
        })}
      </section>
      {!result
        ? <div className="kb-quiz-submit"><LoadingButton className="kb-btn pri" disabled={open > 0} onClick={submit} busyLabel="Checking…" doneLabel="Checked">Check My Answers</LoadingButton>{open > 0 && <span className="kb-meta">{plural(open, 'question')} still to answer.</span>}</div>
        : result.correct < result.total && <div><button type="button" className="kb-btn" onClick={onAgain}><RotateCcw />Try These Again</button></div>}
    </div>
  );
}

// The course home: a title page. What the course is, the facts in one
// line, what you will learn, and the outline as a table of contents with
// each lesson's minutes in a column - then one button.
function CourseHome({ course, onGo, onDownload }) {
  const shelf = shelfOf(course);
  const done = course.my_status === 'Completed';
  const next = course.lessons.find((L) => !L.done);
  const started = isStarted(course) || course.lessons.some((L) => L.done);
  const quiz = course.quiz || {};
  const reading = course.lessons.filter((L) => L.type !== 'checkpoint');
  const checks = course.lessons.filter((L) => L.type === 'checkpoint');
  const facts = [
    `${plural(reading.length, 'lesson')}${checks.length ? ` and ${plural(checks.length, 'checkpoint')}` : ''}`,
    `about ${minutesText(course.est_minutes) || plural(course.est_minutes, 'minute')}`,
    quiz.question_count > 0 ? `a final quiz of ${quiz.draw ? `${quiz.draw} of ${quiz.question_count}` : quiz.question_count} questions, ${quiz.pass_pct}% to pass` : course.delivery === 'in_person' ? 'signed off in person' : 'no quiz',
    course.recert_months > 0 ? `renews every ${course.recert_months} months` : '',
    'a certificate on completion',
    // Keeps Up (11/07/2026): the author's last look against what changed in Nexus - an author's fact, never a learner's (11/08/2026)
    course.can_edit && course.reviewed_at ? `reviewed ${fmtDate(course.reviewed_at)}` : '',
  ].filter(Boolean).join(' · ');
  return (
    <div className="kb-read">
      <header className="kb-lead">
        <div className="kb-lead-text">
          {/* the course code and version are for authors (the Courses list), never on a learner's page (11/08/2026) */}
          <div className="kb-kicker">{shelf !== 'General' ? shelf : ''}{shelf !== 'General' && course.level ? ' · ' : ''}{course.level ? <LevelChip level={course.level} /> : null}</div>
          <h1 className="kb-h1 kb-lead-title">{course.title}</h1>
          {course.description && <p className="kb-lead-sub">{course.description}</p>}
          <div className="kb-meta">{facts}</div>
          {started && !done && <ProgressTrack value={(course.my_pct || 0) / 100} state={courseTrackState(course)} label="Course progress" valueText={`${course.my_pct || 0}% done`} style={{ marginTop: 14, maxWidth: 480 }} note={<><b>{course.my_pct || 0}%</b> done · {courseSteps(course).done} of {courseSteps(course).total} steps</>} />}
          {course.days_overdue > 0 && <div className="kb-meta" style={{ marginTop: 8 }}><b style={{ color: 'var(--dk-red-ink, #dc2626)' }}>{plural(course.days_overdue, 'day')} overdue</b> · was due {fmtDate(course.due_date)}</div>}
          {course.due_date && !course.days_overdue && !done && <div className="kb-meta" style={{ marginTop: 8 }}>Due {fmtDate(course.due_date)}</div>}
        </div>
        <div className="kb-lead-side">
          {done && <>
            <span className="kb-mark done" style={{ alignSelf: 'flex-start' }}><Check size={12} />Completed {fmtDate(course.completed_at)}</span>
            <div className="kb-meta">{course.quiz?.score != null && quiz.question_count ? `Scored ${course.quiz.score}%. ` : ''}{course.expires ? `Valid through ${fmtDate(course.expires)}.` : ''}</div>
            {course.certificate && <button type="button" className="kb-btn pri" onClick={onDownload}><Download />Download Certificate</button>}
            <button type="button" className="kb-btn" onClick={() => onGo(course.lessons[0]?._id)}>Read It Again</button>
          </>}
          {!done && <button type="button" className="kb-btn pri lg" disabled={course.status !== 'published' && !course.can_edit} onClick={() => onGo(next ? next._id : course.delivery === 'in_person' ? 'inperson' : 'quiz')}><Play />{started ? 'Continue' : 'Start Course'}{next ? `: ${next.title}` : ''}</button>}
        </div>
      </header>
      <div className="kb-cols">
        <section className="kb-main kb-toc">
          <h2 className="kb-shelf-title">Outline</h2>
          <ol className="kb-outline">
            {course.lessons.map((L, i) => (
              <li key={L._id} className={L.done ? 'done' : ''}>
                <button type="button" onClick={() => onGo(L._id)}>
                  <span className="kb-item-n" aria-hidden="true">{L.done ? <Check size={14} /> : i + 1}</span>
                  <span className="kb-outline-text">
                    <span className="kb-outline-title">{L.title}{L.type === 'checkpoint' && <span className="kb-item-kind">Checkpoint</span>}{L.type === 'page' && <span className="kb-item-kind">Library page</span>}</span>
                    {L.summary && <span className="kb-meta kb-clamp2">{L.summary}</span>}
                  </span>
                  <span className="kb-outline-min">{L.type === 'checkpoint' ? plural(L.question_count, 'question') : `${L.reading_minutes} min`}</span>
                </button>
              </li>
            ))}
            {course.delivery === 'in_person' && <li className={done ? 'done' : ''}><button type="button" onClick={() => onGo('inperson')}><span className="kb-item-n" aria-hidden="true">{done ? <Check size={14} /> : <UserCheck size={14} />}</span><span className="kb-outline-text"><span className="kb-outline-title">In-Person Sign-Off</span><span className="kb-meta">With a trainer or your manager.</span></span><span className="kb-outline-min" /></button></li>}
            {course.delivery !== 'in_person' && quiz.question_count > 0 && <li className={quiz.passed ? 'done' : ''}><button type="button" onClick={() => onGo('quiz')}><span className="kb-item-n" aria-hidden="true">{quiz.passed ? <Check size={14} /> : '?'}</span><span className="kb-outline-text"><span className="kb-outline-title">Final Quiz</span><span className="kb-meta">{quiz.pass_pct}% to pass, {quiz.tries_allowed} tries; a miss shows where to reread, never the answer.</span></span><span className="kb-outline-min">{plural(quiz.draw || quiz.question_count, 'question')}</span></button></li>}
          </ol>
        </section>
        <aside className="kb-rail kb-read-rail">
          {course.overview?.length > 0 && <section><h2 className="kb-shelf-title">What You'll Learn</h2><ul className="kb-learn">{course.overview.map((o, i) => <li key={i}><Check size={14} />{o}</li>)}</ul></section>}
          {course.tags?.length > 0 && <section><h2 className="kb-shelf-title">Topics</h2><div className="kb-meta">{course.tags.map(titleWords).join(' · ')}</div></section>}
          <section><div className="kb-meta">Lessons are marked complete one at a time, so you can stop and come back on any device.</div></section>
        </aside>
      </div>
    </div>
  );
}

// After a finished course: the next one on the person's own list (the same
// pick as My Learning's Continue block, 12/09/2026), else the catalog.
function UpNext({ courseId }) {
  const [next, setNext] = useState(undefined);
  useEffect(() => {
    let live = true;
    api.kbTrainingMe().then((d) => { if (live) setNext(continueCourse({ ...d, due: (d?.due || []).filter((c) => c.id !== courseId) }) || null); }).catch(() => { if (live) setNext(null); });
    return () => { live = false; };
  }, [courseId]);
  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8 }}>
      {next && <div className="kb-meta">Up next: <b>{next.title}</b>{next.due_date ? ` · due ${fmtDate(next.due_date)}` : ''}</div>}
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'center' }}>
        {next && <button type="button" className="kb-btn pri" onClick={() => goKb('course', next.id)}>{isStarted(next) ? 'Continue' : 'Start'} {next.title}<ChevronRight /></button>}
        <button type="button" className="kb-btn" onClick={() => goKb('training')}>Back to My Learning</button>
        {next === null && <button type="button" className="kb-btn" onClick={() => goKb('catalog')}><Compass />Find the Next Course</button>}
      </div>
    </div>
  );
}

function Meta({ icon: Icon, children }) {
  return <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}><Icon size={13} />{children}</span>;
}

export default function CoursePlayer({ id, me, lesson: startLesson = '' }) {
  const toast = useToast();
  const phone = useIsMobile('(max-width: 900px)');   // where the rail would stack above the lesson (kb.css 900px)
  const [listOpen, setListOpen] = useState(false);   // the phone's lesson list, folded under its strip
  const [course, setCourse] = useState(null);
  // The page trail: KNOWLEDGE BASE / TRAINING over the course (11/04/2026).
  useTrailCrumbs([{ label: 'Training', onClick: () => goKb('training') }]);
  const [err, setErr] = useState('');
  const [cur, setCur] = useState('');   // 'home' | lesson id | 'quiz' | 'inperson' | 'done'
  const load = () => { setErr(''); return api.kbCourse(id).then((c) => { setCourse(c); return c; }).catch((e) => { setErr(errText(e)); return null; }); };
  useEffect(() => { setCourse(null); setCur(''); load(); }, [id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!course || cur) return;
    // A link to one lesson (the Help panel's Learn This Screen) opens on it.
    if (startLesson && course.lessons.some((L) => L._id === startLesson)) { setCur(startLesson); return; }
    // Not started yet, or finished: open on the course home. Mid-course: the next lesson.
    const started = course.lessons.some((L) => L.done) || course.quiz?.tries_used > 0;
    if (!started || course.my_status === 'Completed') { setCur('home'); return; }
    const next = course.lessons.find((L) => !L.done);
    const after = course.delivery === 'in_person' ? 'inperson' : 'quiz';   // In Person: the sign-off step (WP 5.1)
    setCur(next ? next._id : (course.delivery === 'in_person' || (course.quiz.question_count && !course.quiz.passed)) ? after : 'home');
  }, [course, cur, startLesson]);
  // A new lesson link while this course is already open (the player stays mounted - keyed by course) moves to it.
  const lastStart = useRef(startLesson);
  useEffect(() => {
    if (lastStart.current === startLesson || !course) return;
    lastStart.current = startLesson;
    if (startLesson && course.lessons.some((L) => L._id === startLesson)) setCur(startLesson);
  }, [course, startLesson]);
  useEffect(() => { if (cur) { setListOpen(false); window.scrollTo?.({ top: 0, behavior: 'auto' }); } }, [cur]);
  // WP 5.10: a lesson with an uploaded video counts only once every such video
  // has played to the end in this visit (links to YouTube etc. cannot be watched for).
  const [watched, setWatched] = useState({});
  const lessonVideos = (L) => (L.blocks?.content || []).filter((n) => n?.type === 'video' && n.attrs?.kind === 'file' && n.attrs?.url).map((n) => n.attrs.url);
  const videosWatched = (L) => lessonVideos(L).every((u) => watched[`${L._id}|${u}`]);
  const afterLessons = (c) => (c.delivery === 'in_person' ? 'inperson' : (c.quiz.question_count ? 'quiz' : 'done'));
  const markDone = async (L) => {
    try { const c = await api.kbMarkLessonDone(course.id, L._id); setCourse(c); const i = course.lessons.findIndex((x) => x._id === L._id); const nxt = course.lessons[i + 1]; setCur(nxt ? nxt._id : c.my_status === 'Completed' ? 'done' : afterLessons(course)); } catch (e) { toast(errText(e), 'err'); }
  };
  const download = async () => { try { saveBlob(await api.kbCertificatePdf(course.certificate.id), `${course.certificate.serial}.pdf`); } catch (e) { toast(errText(e), 'err'); } };

  return (
    <AsyncSection loading={!course && !err} error={err ? new Error(err) : null} errorMessage={err} onRetry={load}>
      {course && (
        <div className="kb-page">
          {course.status !== 'published' && <Banner kind="amber" icon={AlertTriangle}>This course is not published. You are previewing the live content as a learner would see it.{course.can_edit && <button type="button" className="kb-btn sm" style={{ marginLeft: 10 }} onClick={() => goKb('builder', course.id)}>Edit Course</button>}</Banner>}
          {cur === 'home' && <CourseHome course={course} onGo={setCur} onDownload={download} />}
          {cur !== 'home' && (() => {
            const at = course.lessons.findIndex((L) => L._id === cur);
            const stripText = at >= 0 ? `${course.lessons[at].type === 'checkpoint' ? 'Checkpoint' : 'Lesson'} ${at + 1} of ${course.lessons.length}` : cur === 'quiz' ? 'Final Quiz' : cur === 'inperson' ? 'In-Person Sign-Off' : 'Course Completed';
            const rail = (
              <section className="kb-card" style={{ padding: 14 }}>
                <div style={{ padding: '4px 10px 10px', display: 'flex', gap: 10, alignItems: 'flex-start' }}>
                  <div className="kb-grow" style={{ minWidth: 0 }}>
                    <div className="kb-title" style={{ fontSize: 15 }}>{course.title}</div>
                    <div className="kb-meta">about {minutesText(course.est_minutes) || plural(course.est_minutes, 'minute')}{course.due_date ? ` · due ${fmtDate(course.due_date)}` : ''}</div>
                    <ProgressTrack size="sm" value={(course.my_pct || 0) / 100} state={courseTrackState(course)} label="Course progress" valueText={`${course.my_pct || 0}% done`} note={<><b>{course.my_pct || 0}%</b> done · {courseSteps(course).done} of {courseSteps(course).total} steps</>} style={{ marginTop: 8 }} />
                  </div>
                </div>
                <div className="kb-lesson" onClick={() => setCur('home')} role="button" tabIndex={0} onKeyDown={(e) => { if (e.key === 'Enter') setCur('home'); }}>
                  <span className="num"><Home size={12} /></span>
                  <span className="kb-grow"><span style={{ fontWeight: 600, fontSize: 13, display: 'block' }}>Course Home</span><span className="kb-meta">overview and outline</span></span>
                </div>
                {course.lessons.map((L, i) => (
                  <div key={L._id} className={`kb-lesson${cur === L._id ? ' on' : ''}`} onClick={() => setCur(L._id)} role="button" tabIndex={0} aria-current={cur === L._id ? 'step' : undefined} onKeyDown={(e) => { if (e.key === 'Enter') setCur(L._id); }}>
                    <span className={`num${L.done ? ' done' : ''}`}>{L.done ? <Check size={13} /> : i + 1}</span>
                    <span className="kb-grow"><span style={{ fontWeight: 600, fontSize: 13, display: 'block' }}>{L.title}</span><span className="kb-meta">{L.type === 'checkpoint' ? `Checkpoint · ${plural(L.question_count, 'question')}` : L.type === 'page' ? `Library page · ${plural(L.reading_minutes, 'minute')}` : `${plural(L.reading_minutes, 'minute')}`}</span></span>
                  </div>
                ))}
                {course.delivery === 'in_person' && (
                  <div className={`kb-lesson${cur === 'inperson' ? ' on' : ''}`} onClick={() => setCur('inperson')} role="button" tabIndex={0} onKeyDown={(e) => { if (e.key === 'Enter') setCur('inperson'); }}>
                    <span className={`num${course.my_status === 'Completed' ? ' done' : ''}`}>{course.my_status === 'Completed' ? <Check size={13} /> : <UserCheck size={12} />}</span>
                    <span className="kb-grow"><span style={{ fontWeight: 600, fontSize: 13, display: 'block' }}>In-Person Sign-Off</span><span className="kb-meta">{course.sessions?.length ? course.sessions[0].when : 'with a trainer or your manager'}</span></span>
                  </div>
                )}
                {course.delivery !== 'in_person' && course.quiz.question_count > 0 && (
                  <div className={`kb-lesson${cur === 'quiz' ? ' on' : ''}`} onClick={() => setCur('quiz')} role="button" tabIndex={0} onKeyDown={(e) => { if (e.key === 'Enter') setCur('quiz'); }}>
                    <span className={`num${course.quiz.passed ? ' done' : ''}`}>{course.quiz.passed ? <Check size={13} /> : course.quiz.locked ? <Lock size={12} /> : '?'}</span>
                    <span className="kb-grow"><span style={{ fontWeight: 600, fontSize: 13, display: 'block' }}>Final Quiz</span><span className="kb-meta">{course.quiz.draw ? `${course.quiz.draw} of ${course.quiz.question_count}` : course.quiz.question_count} questions · {course.quiz.pass_pct}% to pass</span></span>
                  </div>
                )}
              </section>
            );
            return (
          <div className={`kb-cols kb-player${phone ? ' phone' : ''}`}>
            {/* A phone reads the lesson first (11/08/2026: the list pushed the body ~1,800px down): a strip that opens the list. */}
            {phone ? (
              <div className="kb-lesson-strip-wrap">
                <button type="button" className="kb-lesson-strip" aria-expanded={listOpen} aria-controls="kb-lesson-list" onClick={() => setListOpen((o) => !o)}>
                  <span className="kb-grow"><span className="kb-lesson-strip-at">{stripText}</span><span className="kb-meta kb-ellipsis" style={{ display: 'block' }}>{course.title}</span></span>
                  <ProgressTrack size="sm" value={(course.my_pct || 0) / 100} state={courseTrackState(course)} label="Course progress" valueText={`${course.my_pct || 0}% done`} style={{ width: 56 }} />
                  <ChevronDown size={18} className={listOpen ? 'kb-flip' : ''} aria-hidden="true" />
                </button>
                {listOpen && <div id="kb-lesson-list" className="kb-course-rail">{rail}</div>}
              </div>
            ) : (
              <aside className="kb-rail kb-course-rail">
                {rail}
              </aside>
            )}

            <div className="kb-main">
              {course.lessons.map((L, idx) => {
                if (L._id !== cur) return null;
                const nxt = course.lessons[idx + 1];
                const nextTitle = nxt ? nxt.title : course.delivery === 'in_person' ? 'In-Person Sign-Off' : course.quiz.question_count ? 'Final Quiz' : '';
                const goNext = () => setCur(nxt ? nxt._id : course.my_status === 'Completed' ? 'done' : afterLessons(course));
                // A checkpoint keeps the full bar under its questions.
                const compact = phone && L.type !== 'checkpoint';   // a phone: Next title and Complete and Continue on one row
                return (
                <div key={L._id} className="kb-lesson-wrap">
                  <article className="kb-card kb-article kb-lesson-article">
                    <div className="kb-meta" style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
                      <span>{L.type === 'checkpoint' ? 'Checkpoint' : 'Lesson'} {idx + 1} of {course.lessons.length}</span>
                      {L.type !== 'checkpoint' && <Meta icon={Clock}>{plural(L.reading_minutes, 'minute')}</Meta>}
                      {L.type === 'page' && L.page?.code && course.can_edit ? <span>from {L.page.code} v{L.page.version}</span> : null}
                      {L.done && <span className="kb-mark done" style={{ marginLeft: 0 }}><Check size={12} />Done</span>}
                    </div>
                    <h1 className="kb-h1 kb-lesson-title">{L.title}</h1>
                    {L.summary && <p className="kb-lesson-sub">{L.summary}</p>}
                    {L.page?.newer && me?.can_author && <Banner kind="amber" icon={AlertTriangle}>This lesson is pinned to v{L.page.version}; the page is now v{L.page.current_version}. Update it in the course builder.</Banner>}
                    {L.page?.missing && <Banner kind="red" icon={AlertTriangle}>The page this lesson pointed at is no longer available.</Banner>}
                    {L.type === 'checkpoint' ? <Checkpoint course={course} lesson={L} onDone={load} /> : <Blocks doc={L.blocks} onVideoEnded={(u) => setWatched((w) => ({ ...w, [`${L._id}|${u}`]: true }))} />}
                    {L.type === 'page' && L.page?.doc_id && <div className="kb-meta" style={{ marginTop: 12 }}><a href="#p" onClick={(e) => { e.preventDefault(); goKb('page', L.page.doc_id); }}>Open this page in the Library</a></div>}
                  </article>
                  {/* the lesson's end pulls forward: what comes next, by name, with the one button (11/08/2026) */}
                  <nav className={`kb-lesson-nav${compact ? ' compact' : ''}`} aria-label="Lesson">
                    {nextTitle && <div className="kb-up-next"><span className="kb-meta">Next:</span> <b>{nextTitle}</b>{nxt && nxt.type !== 'checkpoint' ? <span className="kb-meta"> · {plural(nxt.reading_minutes, 'minute')}</span> : null}</div>}
                    <div className="kb-lesson-nav-row">
                      <button type="button" className="kb-btn" onClick={() => setCur(idx > 0 ? course.lessons[idx - 1]._id : 'home')}><ChevronLeft />{idx > 0 ? 'Previous' : 'Course Home'}</button>
                      <span className="kb-grow" />
                      {L.type !== 'checkpoint' && !L.done && <button type="button" className="kb-btn pri lg" disabled={!videosWatched(L)} title={videosWatched(L) ? undefined : 'Watch the video to the end first'} onClick={() => markDone(L)}><Check />{nextTitle ? 'Complete and Continue' : 'Mark Lesson Complete'}</button>}
                      {(L.done || L.type === 'checkpoint') && <button type="button" className="kb-btn pri lg" onClick={goNext}>{nxt ? 'Next' : course.delivery === 'in_person' ? 'Sign-Off' : course.quiz.question_count ? 'Final Quiz' : 'Finish'}<ChevronRight /></button>}
                    </div>
                    {L.type !== 'checkpoint' && !L.done && !videosWatched(L) && <span className="kb-meta">Watch the video to the end to finish this lesson.</span>}
                  </nav>
                </div>
                );
              })}
              {cur === 'quiz' && <Quiz course={course} onDone={load} onRead={setCur} />}
              {cur === 'inperson' && course.my_status !== 'Completed' && (
                <section className="kb-card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <div className="kb-title" style={{ fontSize: 18 }}>Completed In Person</div>
                  <div className="kb-meta">This course is finished on site: a trainer marks you Attended at a session, or your manager signs you off after watching you do it. The certificate follows.</div>
                  {(course.sessions || []).length === 0 ? <div className="kb-empty">No session is booked for you yet. Your manager or the course owner will add you to one.</div>
                    : course.sessions.map((s) => (
                      <div key={s.id} className="kb-row"><MapPin size={16} style={{ color: 'var(--kb-dim)' }} />
                        <div className="kb-grow"><div className="kb-title">{s.when}</div><div className="kb-meta">{[s.location, s.trainer_name && `trainer ${s.trainer_name}`].filter(Boolean).join(' · ')}</div></div></div>
                    ))}
                </section>
              )}
              {(cur === 'done' || (course.my_status === 'Completed' && cur !== 'quiz' && !course.lessons.some((L) => L._id === cur))) && (
                <section className="kb-card kb-finish">
                  <Award size={30} style={{ color: 'var(--kb-green-ink)' }} />
                  <div style={{ fontFamily: "'Inter', sans-serif", fontSize: 24, fontWeight: 700 }}>Course Completed</div>
                  <div className="kb-meta">{fmtDate(course.completed_at)}{course.quiz.score != null && course.quiz.question_count ? ` · ${course.quiz.score}%` : ''}{course.expires ? ` · valid through ${fmtDate(course.expires)}` : ''}</div>
                  {course.certificate && <><div className="kb-meta">Certificate {course.certificate.serial}</div><button type="button" className="kb-btn pri" onClick={download}><Download />Download Certificate</button></>}
                  <UpNext courseId={course.id} />
                  <RateCourse course={course} onSaved={load} />
                </section>
              )}
            </div>
          </div>
            );
          })()}
        </div>
      )}
    </AsyncSection>
  );
}
