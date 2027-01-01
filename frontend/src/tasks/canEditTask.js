// "May this person edit that task?" for views that act on many tasks at once
// (Oct 22 2026): the Board and Timeline (drag only for editors) and Move To...
// (only tasks you can edit are offered as a new parent). The drawer's rule -
// taskRoleFor - where an unknown role keeps the control: the server stays the
// authority either way.
import { useCallback, useMemo } from 'react';
import { useRole } from '../contexts/RoleContext';
import { taskRoleFor, roleAtLeast, projectRoleWithTeams } from './lib';

/** Does this person count as a manager here (level 3, or a Full Tasks grant)?
 *  The bar the server keeps for board columns, rules and statuses. */
export function useTasksManager() {
  const { canAccessModule } = useRole() || {};
  return typeof canAccessModule === 'function' && !!canAccessModule('tasks', 'manager', 'full');
}

/** (project) => may this person change or delete it? Its settings are its
 *  owners' - the server's require_project_access(..., "owner"). */
export function useCanRunProject(store) {
  const { teams, myEmail } = store || {};
  const isManager = useTasksManager();
  return useCallback((p) => roleAtLeast(projectRoleWithTeams(p, myEmail, teams, isManager), 'owner'), [teams, myEmail, isManager]);
}

/** (team) => may this person change it, its members included, or delete it?
 *  A manager any team, its creator their own until it is approved
 *  (routers/task_projects._require_team_edit). */
export function useCanRunTeam(store) {
  const me = (store?.myEmail || '').toLowerCase();
  const isManager = useTasksManager();
  return useCallback((team) => isManager || (!!me && (team?.createdById || '').toLowerCase() === me
    && (team?.approvalStatus || 'approved') !== 'approved'), [me, isManager]);
}

/** (task) => boolean. `store` is the Tasks store (views get it as a prop). */
export function useCanEditTask(store) {
  const { projects, teams, taskById, myEmail } = store || {};
  const isManager = useTasksManager();
  return useMemo(() => {
    if (isManager) return () => true;
    // A list asks for every row on every render: each task is worked out once
    // until the tasks, projects or teams change.
    const known = new WeakMap();
    return (t) => {
      if (t && known.has(t)) return known.get(t);
      const r = taskRoleFor(t, { projects, teams, taskById, email: myEmail, isManager });
      const may = r == null || roleAtLeast(r, 'editor');
      if (t) known.set(t, may);
      return may;
    };
  }, [projects, teams, taskById, myEmail, isManager]);
}
