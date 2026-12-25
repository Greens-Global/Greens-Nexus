// In Documentation (Neil, 12/24/2026: the courses "should be connected to the
// content in documentation"): under a lesson, the Documentation pages it
// teaches from (the lesson's `docs` - page ids of docsContent.js), each one
// click away. Only pages this reader may open are shown, by the same rule as
// the Documentation tab (docsAccess). Loaded on demand by the course player,
// so the guide's content stays out of the Knowledge Base's own bundle.
import { BookOpen } from 'lucide-react';
import { DOCS } from './docsContent';
import { canReadDoc } from './docsAccess';
import { openDoc } from './openDoc';
import { useRole } from '../contexts/RoleContext';

export default function LessonDocs({ ids = [] }) {
  const role = useRole() || {};
  const docs = ids.map((id) => DOCS.find((d) => d.id === id)).filter((d) => d && canReadDoc(d, role));
  if (!docs.length) return null;
  return (
    <section className="kb-lesson-docs" aria-label="In Documentation">
      <h2 className="kb-lesson-docs-title">In Documentation</h2>
      <p className="kb-meta">Every button and setting on {docs.length === 1 ? 'this screen' : 'these screens'}, for when you need more than the lesson.</p>
      <ul className="kb-lesson-doclist">
        {docs.map((d) => (
          <li key={d.id}>
            <button type="button" onClick={() => openDoc(d.id)}>
              <BookOpen size={15} aria-hidden="true" />
              <span className="kb-lesson-doc-text"><b>{d.name}</b><span>{d.tagline}</span></span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
