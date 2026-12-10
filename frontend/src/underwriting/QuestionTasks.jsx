// Open Questions to Tasks: the questions nobody has an answer to yet, one per
// line, in Add Several (tasks/AddSeveralModal.jsx) - the ONE many-tasks-at-once
// path (POST /tasks/import: a dry run first, one bell and one batched email
// per person). Each line carries the deal's name, because a task is read far
// from the deal. Lazy: the Tasks store loads only when someone asks.
import { TasksProvider } from '../tasks/TasksContext';
import AddSeveralModal from '../tasks/AddSeveralModal';

export default function QuestionTasks({ lines, onDone, onClose }) {
  return (
    <TasksProvider>
      <AddSeveralModal defaults={{ text: lines.join('\n'), source: 'paste' }} onDone={onDone} onClose={onClose} />
    </TasksProvider>
  );
}
