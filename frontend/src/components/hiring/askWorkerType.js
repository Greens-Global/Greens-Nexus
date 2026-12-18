import { dialog } from '../../ui/dialog';

// Mark Hired By Hand asks Employee or Contractor (12/18/2026): it decides
// their folder in Egnyte, Employees or Contractors. '' = cancelled.
export async function askWorkerType(name) {
  const got = await dialog.confirm(
    `Is ${name} hired as an employee or a contractor? Their folder in Egnyte goes under Employees or Contractors.`,
    { title: 'Employee or Contractor?', confirmText: 'Employee', extraText: 'Contractor' });
  if (got === 'extra') return 'contractor';
  return got ? 'employee' : '';
}
