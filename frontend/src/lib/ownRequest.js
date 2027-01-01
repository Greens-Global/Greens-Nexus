// A purchase request of this person's own - theirs, or filed by them for
// someone else. Nobody approves their own: the server refuses it
// (requisitions.py), so no screen offers it or counts it as waiting on them.
export const isOwnRequest = (r, email) => !!email
  && [r.employeeEmail, r.submittedByEmail].some((e) => (e || '').toLowerCase() === email.toLowerCase());
