// Knowledge Base (Oct 2026 rebuild). One module, three tabs: Library for
// everyone, Training for everyone (My Learning, the Catalog of paths and
// courses, Compliance - 11/07/2026), Manage for editors. The sub-route
// (lib.js parseSub) names the screen, so every page, course and review has
// an address bells and the help widget can open.
import { lazy, Suspense, useEffect, useState } from 'react';
import { BookOpen, GraduationCap, SlidersHorizontal } from 'lucide-react';
import ModuleTabs from '../components/ModuleTabs';
import { ViewLoading } from '../components/AsyncState';
import { useActionCounts, tabCount } from '../lib/useActionCounts';
import { api } from '../api';
import { ToastProvider } from './components/Toast';
import { parseSub, subFor, TAB_OF } from './lib';
import { HANDBOOK_ID } from './handbook/handbookModel';
import Home from './library/Home';
import SearchResults from './library/SearchResults';
import PageView from './library/PageView';
import CollectionView from './library/CollectionView';
import SignaturesView from './library/SignaturesView';
import PageTasksView from './library/PageTasksView';
import MyTraining from './training/MyTraining';
import CoursePlayer from './training/CoursePlayer';
import PathView from './training/PathView';
import Health from './manage/Health';
import Compliance from './manage/Compliance';
import CollectionsAdmin from './manage/CollectionsAdmin';
import Plans from './manage/Plans';
import './kb.css';

// The editor and the course builder carry TipTap; only writers load them.
const Editor = lazy(() => import('./editor/Editor'));
const ReviewView = lazy(() => import('./editor/ReviewView'));
const CourseBuilder = lazy(() => import('./training/CourseBuilder'));
const HandbookView = lazy(() => import('./handbook/HandbookView'));
const HandbookEditor = lazy(() => import('./handbook/HandbookEditor'));

const TABS = [
  { key: 'library', label: 'Library', Icon: BookOpen },
  { key: 'training', label: 'Training', Icon: GraduationCap },
  { key: 'manage', label: 'Manage', Icon: SlidersHorizontal },
];

export default function KnowledgeBase({ activeSub, onSubChange }) {
  const route = parseSub(activeSub);
  const counts = useActionCounts();
  const [me, setMe] = useState(null);
  useEffect(() => { api.kbMe().then(setMe).catch(() => setMe({ can_author: false, can_manage: false, owned_collections: [] })); }, []);

  // the old openKb event (help widget, older bells) still lands on a page
  useEffect(() => {
    const onOpen = (e) => { const d = e.detail || {}; if (d.id) onSubChange(subFor(d.kind === 'course' ? 'course' : 'page', d.id)); };
    window.addEventListener('nexus:kb-open', onOpen);
    return () => window.removeEventListener('nexus:kb-open', onOpen);
  }, [onSubChange]);

  // The page trail over the module reads in words here, not capitals (11/08/2026; kb.css "html.nx-kb").
  useEffect(() => {
    document.documentElement.classList.add('nx-kb');
    return () => document.documentElement.classList.remove('nx-kb');
  }, []);

  const tab = TAB_OF[route.screen] || 'library';
  const tabs = TABS.filter((t) => t.key !== 'manage' || me?.can_author || me?.owned_collections?.length > 0).map((t) => ({
    ...t,
    badge: t.key === 'training' ? tabCount(counts, 'support', 'kb') : t.key === 'manage' ? (me?.review_count || 0) : 0,
  }));
  const onTab = (key) => onSubChange(key === 'library' ? 'index' : key === 'training' ? 'training' : 'health');

  const handbook = route.screen === 'page' && route.id === HANDBOOK_ID;   // the whole canvas (App.jsx viewport-flush)
  let screen;
  switch (route.screen) {
    case 'home': screen = <Home me={me} />; break;
    case 'search': screen = <SearchResults query={route.id || ''} me={me} />; break;
    case 'page': screen = handbook ? <HandbookView me={me} /> : <PageView id={route.id} me={me} />; break;
    case 'collection': screen = <CollectionView id={route.id} me={me} />; break;
    case 'signatures': screen = <SignaturesView id={route.id} />; break;
    case 'tasks': screen = <PageTasksView id={route.id} />; break;
    case 'editor': screen = route.id === HANDBOOK_ID ? <HandbookEditor /> : <Editor key={route.id || 'new'} id={route.id || 'new'} me={me} />; break;   // keyed: a new draft's id remounts it
    case 'revision': screen = <ReviewView kind="revision" id={route.id} me={me} />; break;
    case 'review': screen = <ReviewView kind="page" id={route.id} me={me} />; break;
    case 'training': screen = <MyTraining me={me} />; break;
    case 'courses': screen = <MyTraining me={me} seg="courses" />; break;
    case 'training-team': screen = <MyTraining me={me} seg="team" />; break;   // a manager's people (01/01/2027)
    case 'training-compliance': screen = <MyTraining me={me} seg="compliance" />; break;
    case 'catalog': screen = <MyTraining me={me} seg="catalog" />; break;         // paths by role and department (11/07/2026)
    case 'path': screen = <PathView id={route.id} me={me} />; break;
    case 'course': {   // course:<id> or course:<id>~<lesson id> (Learn This Screen opens the lesson)
      const [cid, lid = ''] = String(route.id || '').split('~');
      screen = <CoursePlayer key={cid} id={cid} lesson={lid} me={me} />;
      break;
    }
    case 'builder': screen = <CourseBuilder key={route.id || 'new'} id={route.id || 'new'} me={me} />; break;
    case 'health': screen = <Health me={me} />; break;
    case 'compliance': screen = <Compliance me={me} />; break;
    case 'collections': screen = <CollectionsAdmin me={me} />; break;
    case 'plans': screen = <Plans me={me} />; break;
    default: screen = <Home me={me} />;
  }

  return (
    <ToastProvider>
      <div className={handbook ? 'kb kb-full' : 'kb'}>
        <ModuleTabs tabs={tabs} active={tab} onChange={onTab} />
        <Suspense fallback={<ViewLoading label="Loading" minHeight="40vh" />}>{screen}</Suspense>
      </div>
    </ToastProvider>
  );
}
