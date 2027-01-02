// The end of a course (Neil, 01/01/2027): the certificate itself, what you
// missed and why, then the rating. Shown right after a passed quiz, from the
// course home (View Certificate) and from Final Quiz in the lesson list.
import { useEffect, useState } from 'react';
import { Compass, Download } from 'lucide-react';
import { api, saveBlob } from '../../api';
import AsyncSection from '../../components/AsyncState';
import LoadingButton from '../../ui/LoadingButton';
import { useToast, errText } from '../components/Toast';
import { fmtDate, goKb, plural } from '../lib';
import Certificate from './Certificate';
import QuizReview from './QuizReview';
import { RateCourse } from './CourseFeedback';

export default function CourseFinish({ course, me, onLesson, onSaved }) {
  const toast = useToast();
  const hasQuiz = course.quiz?.question_count > 0 && course.delivery !== 'in_person';
  const [quiz, setQuiz] = useState(null);
  const [err, setErr] = useState('');
  const read = () => { setErr(''); api.kbQuizReview(course.id).then(setQuiz).catch((e) => setErr(errText(e))); };
  useEffect(() => { if (hasQuiz) read(); }, [course.id, hasQuiz]); // eslint-disable-line react-hooks/exhaustive-deps
  const cert = course.certificate;
  const download = async () => {
    try { saveBlob(await api.kbCertificatePdf(cert.id), `${cert.serial}.pdf`); return undefined; } catch (e) { toast(errText(e), 'err'); throw e; }
  };
  const missed = (quiz?.review || []).filter((r) => !r.correct).length;
  return (
    <article className="docs-article kb-article kb-lesson-article kb-finish-page">
      <header className="docs-page-head">
        <div className="docs-crumb">{course.title}<span>/</span>Completed {fmtDate(course.completed_at)}</div>
        <h1 className="docs-h2 kb-lesson-title">{hasQuiz ? 'You Passed' : 'Course Completed'}</h1>
        {hasQuiz && (
          <p className="docs-lede">{quiz?.found ? `You got ${quiz.correct} of ${quiz.total} right, ${quiz.score}%. ${missed ? `The ${missed === 1 ? 'one' : missed} you missed ${missed === 1 ? 'is' : 'are'} below your certificate, with the right ${missed === 1 ? 'answer' : 'answers'} and why.` : 'Nothing missed.'}` : course.quiz.score != null ? `You scored ${course.quiz.score}%.` : ''}</p>
        )}
      </header>
      {cert && <div className="kb-cert-wrap"><Certificate cert={cert} name={cert.user_name || me?.name || ''} title={cert.course_title || course.title} score={cert.score || 0} /></div>}
      <div className="kb-quiz-foot kb-finish-actions">
        {cert && <LoadingButton className="kb-btn pri" onClick={download} icon={<Download />} busyLabel="Preparing…" doneLabel="Downloaded">Download Certificate</LoadingButton>}
        <button type="button" className="kb-btn" onClick={() => goKb('catalog')}><Compass />Find the Next Course</button>
        <button type="button" className="kb-btn" onClick={() => goKb('training')}>Back to My Learning</button>
      </div>
      {hasQuiz && (
        <AsyncSection loading={!quiz && !err} error={err ? new Error(err) : null} errorMessage={err} onRetry={read}>
          {quiz && <QuizReview review={quiz.review} onLesson={onLesson} note={missed ? `${plural(missed, 'question')}. Your answer is marked beside the right one.` : ''} />}
        </AsyncSection>
      )}
      <div className="kb-finish-rate"><RateCourse course={course} onSaved={onSaved} /></div>
    </article>
  );
}
