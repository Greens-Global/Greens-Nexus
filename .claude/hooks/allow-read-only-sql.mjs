// PreToolUse hook (Neil, 12/13/2026: "I am okay with you using production for
// more context without asking me to approve a million times").
//
// ONLY NEIL'S SESSIONS for now (Neil, 12/13/2026: "should only apply to me
// for now"): the session's signed-in Claude account must be on PEOPLE below
// (CLAUDE_CODE_USER_EMAIL, set by Claude Code in a cloud session). Anyone
// else - or a session that does not say who it is - gets no answer from
// here, so the ordinary permission prompt asks exactly as before. To add a
// person, Neil says so and their work address goes on the list.
//
// For those people, a Supabase execute_sql call that only READS is approved
// without a prompt - production, dev or any project the connector reaches -
// and so are the connector's read-only look-ups (tables, migrations,
// advisors, logs). Anything else (a write, a DDL statement, several
// statements, a function with side effects, anything this script is not
// sure of) gets NO answer from here, so the prompt still asks. When in doubt
// it stays silent.
import { readFileSync } from 'node:fs';

const PEOPLE = ['neil@greensglobal.com'];
const me = String(process.env.CLAUDE_CODE_USER_EMAIL || '').trim().toLowerCase();
if (!me || !PEOPLE.includes(me)) process.exit(0);

let input = {};
try { input = JSON.parse(readFileSync(0, 'utf8') || '{}'); } catch { process.exit(0); }
const tool = String(input?.tool_name || '');
const allow = (why) => {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: why },
  }));
  process.exit(0);
};

// The connector's own look-ups only read.
if (/__(list_projects|get_project|list_tables|list_extensions|list_migrations|get_advisors|query_logs)$/.test(tool)) {
  allow('A read-only look-up (Neil, 12/13/2026: reading production for context needs no approval).');
}
if (!/__execute_sql$/.test(tool)) process.exit(0);
const raw = String(input?.tool_input?.query || '');

// Take out comments and quoted text, so a word inside a string or a comment
// neither approves nor blocks anything.
const sql = raw
  .replace(/--[^\n]*/g, ' ')
  .replace(/\/\*[\s\S]*?\*\//g, ' ')
  .replace(/\$([A-Za-z_]*)\$[\s\S]*?\$\1\$/g, "''")
  .replace(/'(?:[^']|'')*'/g, "''")
  .replace(/"(?:[^"]|"")*"/g, 'x')
  .trim()
  .replace(/;\s*$/, '')
  .toLowerCase();

const startsAsRead = /^(select|with|explain|show|table|values)\b/.test(sql);
const oneStatement = !sql.includes(';');
const WRITES = /\b(insert|update|delete|merge|upsert|drop|alter|create|truncate|grant|revoke|copy|call|do|vacuum|analyze|refresh|comment|lock|set|reset|reindex|cluster|discard|listen|notify|unlisten|prepare|execute|deallocate|import|into|security|begin|commit|rollback|savepoint)\b/;
const SIDE_EFFECTS = /\b(nextval|setval|pg_terminate_backend|pg_cancel_backend|pg_reload_conf|pg_read_file|pg_read_binary_file|pg_ls_dir|pg_stat_file|lo_\w+|dblink\w*|pg_sleep\w*|set_config|pg_advisory\w*|txid_current|pg_notify|http\w*|net\.\w+)\s*\(/;

if (sql && startsAsRead && oneStatement && !WRITES.test(sql) && !SIDE_EFFECTS.test(sql)) {
  allow('A read-only query (Neil, 12/13/2026: reading production for context needs no approval).');
}
