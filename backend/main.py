import os
import re
from datetime import datetime, timezone
from dotenv import load_dotenv
# Must run before any router import: routers/tasks.py (imported below) pulls in
# auth.py, whose SKIP_AUTH is read once at module-import time via os.getenv().
# unifi_client.py also calls load_dotenv(), but only as a side effect of
# routers/unifi being imported later in the line below - by then auth.py has
# already locked in SKIP_AUTH=False, so NEXUS_SKIP_AUTH in backend/.env was
# silently ignored and every request 401'd even with the dev bypass configured.
load_dotenv(os.path.join(os.path.dirname(os.path.abspath(__file__)), ".env"))
# AI is OFF unless Neil or Visesh turned it on (NEXUS_AI_ENABLED=true) - before
# any other import, so no module ever sees the Anthropic key (ai_switch.py).
import ai_switch  # noqa: E402
ai_switch.apply()
# Dev never reaches the outside (Neil, 12/18/2026): on the dev API every send
# goes to Dev Testers only and outside writes are refused - before any module
# can open a client (dev_guard.py). Production is never touched.
import dev_guard  # noqa: E402
dev_guard.install()
import deploy_order  # noqa: E402 - which commit this server runs (GET /version)
from contextlib import asynccontextmanager
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from sqlalchemy import text
import models
from database import engine, DATABASE_URL
from routers import timeclock
from routers import shift_breaks
from routers import time_history as time_history_router
from routers import time_export as time_export_router
from routers import tasks, purchases, accounting, operations, unifi, dashboard, requisitions, roles, notifications, audit, groups, items as items_router, hr, property_assets, esign, dashboards as dashboards_router, myhr, hr_interviews, outlook_addin, accounting_dashboard, accounting_saved, pfs, leasing
# NOTE: `inventory_requests` router retired Jul 2026 (P2-1) - legacy inventory stack removed.
from routers import task_projects, task_config  # Task Module (Jul 2026)
from routers import tickets as tickets_router    # Ticket Module - split out of task_config (Jul 2026)
from routers import directory as directory_router  # Contact Directory (Support, Oct 2026)
from routers import kb as kb_router, kb_training as kb_training_router  # Knowledge Base rebuild (Oct 2026) - replaces knowledge_base + sop
from routers import site_models as site_models_router  # 3D property site models + markup pins (Neil, Oct 11 2026)
from routers import github_webhook  # PR/push merged to dev/main -> admin notification + What's New drafts (Sep 2026)
from routers import teams_webhook  # Graph change notifications for kudos posts in Teams (Neil, 11/12/2026)
from routers import egnyte_oauth as egnyte_oauth_router  # Per-user Egnyte connection (browse as yourself)
from routers import construction  # Construction module - jobsite daily logs, media, weekly reports
from routers import facility_ops  # Operations: storage facility figures read from Cubby (Oct 2026)
from routers import ops_rates  # Operations -> Rate Management: proposed street rates, marked entered in Cubby (Oct 20 2026)
from routers import jobroles  # Roles & Access redesign (Jul 2026)
from routers import access_scopes  # row-level scopes for external users (Jul 2026)
from routers import hr_life_events as hr_life_events_router  # hiring packet / promotion / separation via Nexus Sign (Oct 2026)
from routers import qa  # Testing module - dev-only via NEXUS_QA_MODULE env (Jul 2026)
from routers import credvault  # Credential Vault (Jul 2026)
from routers import policy  # Sign-in company-policy & monitoring acknowledgment (Jul 2026)
from routers import documents as documents_router  # Documents DMS Phase 1 (Jul 2026)
from routers import doc_comments as doc_comments_router  # Documents editor comments (Nov 2026)
from routers import doc_word_link as doc_word_link_router  # Documents: Open in Word (Nov 2026)
from routers import investor_relations  # Investor Relations platform (Jul 2026)
from routers import stepup  # Step-up MFA for sensitive data (vault/payroll/HR) (Jul 2026)
import act_as  # Act As: Manager/IT Admin/Global Admin can impersonate a lower-role employee (Jul 2026)
from routers import branding  # Branding settings: login-screen accent color (Jul 2026)
from routers import daily_briefing as daily_briefing_router  # Daily Briefing admin config (Aug 2026) - see daily_briefing.py
from routers import weekly_digest as weekly_digest_router  # Weekly Digest admin config (Sep 2026) - see weekly_digest.py
from routers import shift_requests as shift_requests_router  # Shift swap/offer/open-shift requests (Sep 2026)
from routers import egnyte  # Egnyte module: browse/upload at the right folder level (Jul 2026)
from routers import external_links  # External Links directory rebuild (Aug 2026) - own file, see its docstring
from routers import link_layouts  # Per-user Links Module personalization overlay (Aug 13) - own file, see its docstring
from routers import external_users  # External users (guest allowlist) admin CRUD (Aug 17)
from routers import external_auth  # External passwordless auth: invite activation + code sign-in (Aug 18)
from routers import support  # Support > System & Design + live Data Dictionary (Sep 19)
from audit import AuditMiddleware


MIGRATION_LOCK_TIMEOUT = "3s"
_ADD_COLUMN_RE = re.compile(r'^\s*ALTER\s+TABLE\s+(?:public\.)?"?(\w+)"?\s+ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+"?(\w+)"?', re.I)
_ENABLE_RLS_RE = re.compile(r'^\s*ALTER\s+TABLE\s+(?:public\.)?"?(\w+)"?\s+ENABLE\s+ROW\s+LEVEL\s+SECURITY\s*$', re.I)


def _live_schema(conn) -> tuple[set, set]:
    """(table, column) pairs and the tables with RLS on, read once from the
    catalog (Postgres). Empty sets on any failure - then every statement is
    sent exactly as before."""
    try:
        cols = {(t, c) for t, c in conn.execute(text(
            "SELECT table_name, column_name FROM information_schema.columns "
            "WHERE table_schema = 'public'")).all()}
        rls = {r[0] for r in conn.execute(text(
            "SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace "
            "WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relrowsecurity")).all()}
        conn.commit()
        return cols, rls
    except Exception as e:      # noqa: BLE001 - fall back to sending everything
        conn.rollback()
        print(f"[migration] live schema not read, sending every statement: {e}")
        return set(), set()


def _migration_already_applied(sql: str, have_cols: set, rls_on: set) -> bool:
    """True only for a statement whose whole effect is already in place: an
    ADD COLUMN IF NOT EXISTS for a column that exists, or ENABLE ROW LEVEL
    SECURITY on a table that has it. Anything else (UPDATEs, other DDL) runs."""
    m = _ADD_COLUMN_RE.match(sql)
    if m:
        return (m.group(1), m.group(2)) in have_cols
    m = _ENABLE_RLS_RE.match(sql)
    if m:
        return m.group(1) in rls_on
    return False


def _run_migrations():
    """Add columns that were introduced after the initial table creation."""
    if DATABASE_URL.startswith("sqlite"):
        # create_all builds NEW tables but never alters existing ones - columns
        # added to models after a local DB was created must be patched in here
        # (a model column missing from the DB breaks every SELECT with a 500).
        # SQLite has no IF NOT EXISTS for columns; duplicates just error and
        # are swallowed.
        sqlite_migrations = [
            "ALTER TABLE payroll_rates ADD COLUMN overtime_rule VARCHAR DEFAULT 'ca'",
            "ALTER TABLE payroll_rates ADD COLUMN pay_type VARCHAR DEFAULT 'hourly'",
            "ALTER TABLE payroll_rates ADD COLUMN currency VARCHAR DEFAULT 'USD'",
            "ALTER TABLE payroll_rates ADD COLUMN monthly_salary FLOAT DEFAULT 0",
            "ALTER TABLE payroll_rates ADD COLUMN weekend_ot_amount FLOAT DEFAULT 0",
            "ALTER TABLE payroll_rates ADD COLUMN full_day_hours FLOAT DEFAULT 8",
            "ALTER TABLE agent_activity ADD COLUMN domain VARCHAR DEFAULT ''",
            "ALTER TABLE agent_activity ADD COLUMN category VARCHAR DEFAULT ''",
            "ALTER TABLE time_screenshots ADD COLUMN bucket VARCHAR DEFAULT ''",
            "ALTER TABLE time_screenshots ADD COLUMN session_id VARCHAR DEFAULT ''",
            "ALTER TABLE agent_devices ADD COLUMN active_email VARCHAR DEFAULT ''",
            "ALTER TABLE agent_devices ADD COLUMN active_session_id VARCHAR DEFAULT ''",
            "ALTER TABLE agent_devices ADD COLUMN agent_version VARCHAR DEFAULT ''",
            "ALTER TABLE items ADD COLUMN picture_required BOOLEAN DEFAULT 1",
            "ALTER TABLE items ADD COLUMN asset_value FLOAT DEFAULT 0",
            "UPDATE items SET status = 'available' WHERE ownership_type = 'permanent' AND COALESCE(assigned_to_email, '') = '' AND status = 'permanently_assigned'",
            "ALTER TABLE requisitions ADD COLUMN allocator_email VARCHAR DEFAULT ''",
            "ALTER TABLE requisitions ADD COLUMN allocator_name VARCHAR DEFAULT ''",
            "ALTER TABLE requisitions ADD COLUMN ordered_at VARCHAR DEFAULT ''",
            "ALTER TABLE requisitions ADD COLUMN fulfilled_at VARCHAR DEFAULT ''",
            "ALTER TABLE requisitions ADD COLUMN fulfillment_note VARCHAR DEFAULT ''",
            "ALTER TABLE requisitions ADD COLUMN fulfilled_item_id VARCHAR DEFAULT ''",
            "ALTER TABLE requisitions ADD COLUMN submitted_by_email VARCHAR DEFAULT ''",
            "ALTER TABLE requisitions ADD COLUMN submitted_by_name VARCHAR DEFAULT ''",
            # items: operational status, location-assignment, custom fields, soft-delete (Jun 2026 item-module batch)
            "ALTER TABLE items ADD COLUMN op_status VARCHAR DEFAULT ''",
            "ALTER TABLE items ADD COLUMN assigned_to_location VARCHAR DEFAULT ''",
            "ALTER TABLE items ADD COLUMN custom_fields TEXT DEFAULT '{}'",
            "ALTER TABLE items ADD COLUMN deleted_at VARCHAR DEFAULT ''",
            "ALTER TABLE items ADD COLUMN deleted_by VARCHAR DEFAULT ''",
            "ALTER TABLE items ADD COLUMN deleted_location VARCHAR DEFAULT ''",
            # items: person an op_status (lost/retired) is declared against
            "ALTER TABLE items ADD COLUMN op_status_person_email VARCHAR DEFAULT ''",
            "ALTER TABLE items ADD COLUMN op_status_person_name VARCHAR DEFAULT ''",
            # knowledge_base: require sign-off flag + analytics/freshness/retention
            "ALTER TABLE kb_documents ADD COLUMN require_ack BOOLEAN DEFAULT 0",
            "ALTER TABLE kb_documents ADD COLUMN views INTEGER DEFAULT 0",
            "ALTER TABLE kb_documents ADD COLUMN review_every_months INTEGER DEFAULT 12",
            "ALTER TABLE kb_documents ADD COLUMN verified_at VARCHAR DEFAULT ''",
            "ALTER TABLE kb_documents ADD COLUMN verified_by VARCHAR DEFAULT ''",
            "ALTER TABLE kb_documents ADD COLUMN retention_months INTEGER DEFAULT 84",
            "ALTER TABLE kb_courses ADD COLUMN overview VARCHAR DEFAULT ''",
            "ALTER TABLE kb_courses ADD COLUMN recert_months INTEGER DEFAULT 0",
            "ALTER TABLE kb_documents ADD COLUMN stale_notified_at VARCHAR DEFAULT ''",
            # audit_logs: track when an entry was reverted via the Undo action
            "ALTER TABLE audit_logs ADD COLUMN undone_at VARCHAR DEFAULT ''",
            "ALTER TABLE audit_logs ADD COLUMN undone_by VARCHAR DEFAULT ''",
            # E-Sign multi-document packets (template attachments)
            "ALTER TABLE hr_sign_templates ADD COLUMN attachments JSON",
            "ALTER TABLE hr_sign_requests ADD COLUMN documents JSON",
            # E-Sign routing (sequential/parallel), CC recipients, external access codes
            "ALTER TABLE hr_sign_requests ADD COLUMN routing VARCHAR DEFAULT 'sequential'",
            "ALTER TABLE hr_sign_parties ADD COLUMN party_role VARCHAR DEFAULT 'signer'",
            "ALTER TABLE hr_sign_parties ADD COLUMN access_code VARCHAR DEFAULT ''",
            "ALTER TABLE hr_sign_parties ADD COLUMN code_sms BOOLEAN DEFAULT 0",
            # E-Sign: Egnyte folder for a copy of the sealed PDF
            "ALTER TABLE hr_sign_templates ADD COLUMN egnyte_folder VARCHAR DEFAULT ''",
            "ALTER TABLE hr_sign_requests ADD COLUMN egnyte_folder VARCHAR DEFAULT ''",
            # E-Sign: tamper-evident audit hash chain + public verification QR
            "ALTER TABLE hr_sign_events ADD COLUMN seq INTEGER DEFAULT 0",
            "ALTER TABLE hr_sign_events ADD COLUMN event_hash VARCHAR DEFAULT ''",
            "ALTER TABLE hr_sign_requests ADD COLUMN verify_token VARCHAR DEFAULT ''",
            # E-sign: sender's ESIGN 7003 / Cal. Civ. Code 1633.3 excluded-record acknowledgment
            # ── E-sign audit log: append-only, enforced by the DATABASE ──────
            # "The application never updates it" is not evidence. FRE 902(13)
            # asks what the SYSTEM does, and the answer has to survive the
            # question "could a developer have changed a row?" - so UPDATE and
            # DELETE are refused by the engine itself. SQLite has no grants, so
            # triggers are the equivalent control here (and they let CI assert
            # the behavior locally instead of only on Postgres).
            "CREATE TRIGGER IF NOT EXISTS hr_sign_events_no_update "
            "BEFORE UPDATE ON hr_sign_events "
            "BEGIN SELECT RAISE(ABORT, 'hr_sign_events is append-only'); END",
            "CREATE TRIGGER IF NOT EXISTS hr_sign_events_no_delete "
            "BEFORE DELETE ON hr_sign_events "
            "BEGIN SELECT RAISE(ABORT, 'hr_sign_events is append-only'); END",
            # One chain per envelope: no two events may share a sequence number.
            "CREATE UNIQUE INDEX IF NOT EXISTS uq_hr_sign_events_seq "
            "ON hr_sign_events (request_id, seq)",
            "ALTER TABLE hr_sign_parties ADD COLUMN authenticated_at VARCHAR DEFAULT ''",
            "ALTER TABLE hr_sign_parties ADD COLUMN acknowledged_at VARCHAR DEFAULT ''",
            "ALTER TABLE hr_sign_parties ADD COLUMN pages_viewed INTEGER DEFAULT 0",
            "ALTER TABLE hr_sign_parties ADD COLUMN pages_total INTEGER DEFAULT 0",
            "ALTER TABLE hr_document_classes ADD COLUMN retention_months INTEGER DEFAULT 0",
            "ALTER TABLE hr_sign_parties ADD COLUMN org VARCHAR DEFAULT ''",
            "ALTER TABLE hr_sign_parties ADD COLUMN title VARCHAR DEFAULT ''",
            "ALTER TABLE hr_sign_parties ADD COLUMN auth_method VARCHAR DEFAULT ''",
            "ALTER TABLE hr_sign_parties ADD COLUMN auth_factors JSON",
            "ALTER TABLE hr_sign_parties ADD COLUMN failed_auth_count INTEGER DEFAULT 0",
            "ALTER TABLE hr_sign_parties ADD COLUMN draft_values JSON",
            "ALTER TABLE hr_sign_parties ADD COLUMN signature_digest VARCHAR DEFAULT ''",
            "ALTER TABLE hr_sign_parties ADD COLUMN ial VARCHAR DEFAULT ''",
            "ALTER TABLE hr_sign_parties ADD COLUMN aal VARCHAR DEFAULT ''",
            "ALTER TABLE hr_sign_parties ADD COLUMN signed_geo VARCHAR DEFAULT ''",
            # Nexus Sign: optional SMS destination for the signing one-time code
            "ALTER TABLE hr_sign_parties ADD COLUMN phone VARCHAR DEFAULT ''",
            "ALTER TABLE hr_sign_templates ADD COLUMN body_locked BOOLEAN DEFAULT 0",
            # Audit chain: how each entry's hash was computed (1 = pipe, 2 = JCS).
            # Existing rows default to 1 - they were written that way.
            "ALTER TABLE hr_sign_events ADD COLUMN hash_version INTEGER DEFAULT 1",
            "ALTER TABLE hr_sign_requests ADD COLUMN certificate_html TEXT DEFAULT ''",
            "ALTER TABLE hr_sign_requests ADD COLUMN certificate_sha256 VARCHAR DEFAULT ''",
            # How many pages of the sealed PDF are the DOCUMENT - the rest is
            # the certificate. Lets "Download" hand back the document alone.
            "ALTER TABLE hr_sign_requests ADD COLUMN content_pages INTEGER DEFAULT 0",
            # documents generated by the Send for Signature wizard are plumbing
            "ALTER TABLE documents ADD COLUMN source VARCHAR DEFAULT ''",
            "UPDATE documents SET source='esign-send' WHERE source='' "
            "AND template_id<>'' AND sign_request_id<>''",
            "ALTER TABLE hr_sign_requests ADD COLUMN certificate_snapshot JSON",
            "ALTER TABLE hr_sign_requests ADD COLUMN document_class VARCHAR DEFAULT ''",
            "ALTER TABLE hr_sign_requests ADD COLUMN governing_law VARCHAR DEFAULT ''",
            "ALTER TABLE hr_sign_requests ADD COLUMN excluded_ack_at VARCHAR DEFAULT ''",
            "ALTER TABLE hr_sign_requests ADD COLUMN excluded_ack_by VARCHAR DEFAULT ''",
            "ALTER TABLE time_bod ADD COLUMN kind VARCHAR DEFAULT 'bod'",
            "ALTER TABLE time_bod ADD COLUMN html VARCHAR DEFAULT ''",
            "ALTER TABLE time_bod ADD COLUMN attempts INTEGER DEFAULT 0",
            "ALTER TABLE time_bod ADD COLUMN last_try_at VARCHAR DEFAULT ''",
            "ALTER TABLE time_punches ADD COLUMN category VARCHAR DEFAULT ''",
            "ALTER TABLE time_punches ADD COLUMN pending_at VARCHAR DEFAULT ''",
            "ALTER TABLE time_punches ADD COLUMN edit_reason VARCHAR DEFAULT ''",
            "ALTER TABLE time_punches ADD COLUMN edited_by VARCHAR DEFAULT ''",
            "ALTER TABLE time_punches ADD COLUMN edited_at VARCHAR DEFAULT ''",
            "ALTER TABLE time_punches ADD COLUMN edit_status VARCHAR DEFAULT ''",
            "ALTER TABLE time_punches ADD COLUMN edit_reviewed_by VARCHAR DEFAULT ''",
            "ALTER TABLE time_punches ADD COLUMN edit_reviewed_at VARCHAR DEFAULT ''",
            "ALTER TABLE shifts ADD COLUMN code VARCHAR DEFAULT ''",
            "ALTER TABLE shift_groups ADD COLUMN teams_chat_id VARCHAR DEFAULT ''",
            "ALTER TABLE shift_groups ADD COLUMN teams_chat_name VARCHAR DEFAULT ''",
            # Task Module: patch a pre-existing local `tasks` table to the rich schema
            # (fresh SQLite DBs get the new shape straight from create_all).
            "ALTER TABLE tasks DROP COLUMN assignee",
            "ALTER TABLE tasks DROP COLUMN project",
            "ALTER TABLE tasks DROP COLUMN due_date",
            "ALTER TABLE tasks DROP COLUMN hours",
            "ALTER TABLE tasks DROP COLUMN comment",
            "ALTER TABLE tasks DROP COLUMN dept",
            "ALTER TABLE tasks DROP COLUMN synced",
            "ALTER TABLE tasks ADD COLUMN code VARCHAR DEFAULT ''",
            "ALTER TABLE tasks ADD COLUMN description VARCHAR DEFAULT ''",
            "ALTER TABLE tasks ADD COLUMN type VARCHAR DEFAULT 'task'",
            "ALTER TABLE tasks ADD COLUMN assignee_email VARCHAR DEFAULT ''",
            # Multi-assignee (Aug 2026). Backfilled from the single column so
            # existing tasks keep exactly the one assignee they already have;
            # the guard makes it idempotent, since this list runs every boot.
            "ALTER TABLE tasks ADD COLUMN assignee_emails JSON DEFAULT '[]'",
            "UPDATE tasks SET assignee_emails = json_array(assignee_email) "
            "WHERE COALESCE(assignee_email, '') <> '' "
            "AND (assignee_emails IS NULL OR assignee_emails = '[]')",
            "ALTER TABLE tasks ADD COLUMN owner_email VARCHAR DEFAULT ''",
            "ALTER TABLE tasks ADD COLUMN follower_emails JSON DEFAULT '[]'",
            "ALTER TABLE tasks ADD COLUMN liked_by_emails JSON DEFAULT '[]'",
            "ALTER TABLE tasks ADD COLUMN access_level VARCHAR DEFAULT 'org'",
            "ALTER TABLE tasks ADD COLUMN project_id VARCHAR DEFAULT ''",
            "ALTER TABLE tasks ADD COLUMN section_id VARCHAR DEFAULT ''",
            # tasks.department_id ADD removed - see the Postgres list. SQLite
            # has no 1600-attribute limit, but the same add/drop-every-boot
            # churn is pointless and the two lists must not disagree about
            # whether this column exists.
            "ALTER TABLE tasks ADD COLUMN parent_task_id VARCHAR DEFAULT ''",
            "ALTER TABLE tasks ADD COLUMN subtask_ids JSON DEFAULT '[]'",
            "ALTER TABLE tasks ADD COLUMN blocked_by_ids JSON DEFAULT '[]'",
            "ALTER TABLE tasks ADD COLUMN blocking_ids JSON DEFAULT '[]'",
            "ALTER TABLE tasks ADD COLUMN dependency_types JSON DEFAULT '{}'",
            "ALTER TABLE tasks ADD COLUMN tags JSON DEFAULT '[]'",
            "ALTER TABLE tasks ADD COLUMN custom_field_values JSON DEFAULT '{}'",
            "ALTER TABLE tasks ADD COLUMN start_on VARCHAR DEFAULT ''",
            "ALTER TABLE tasks ADD COLUMN due_on VARCHAR DEFAULT ''",
            "ALTER TABLE tasks ADD COLUMN estimate_hours FLOAT",
            "ALTER TABLE tasks ADD COLUMN actual_hours FLOAT",
            "ALTER TABLE tasks ADD COLUMN recurrence JSON",
            "ALTER TABLE tasks ADD COLUMN is_milestone BOOLEAN DEFAULT 0",
            "ALTER TABLE tasks ADD COLUMN approval_status VARCHAR DEFAULT 'none'",
            "ALTER TABLE tasks ADD COLUMN completed BOOLEAN DEFAULT 0",
            "ALTER TABLE tasks ADD COLUMN completed_at VARCHAR DEFAULT ''",
            "ALTER TABLE tasks ADD COLUMN comment_ids JSON DEFAULT '[]'",
            "ALTER TABLE tasks ADD COLUMN attachment_ids JSON DEFAULT '[]'",
            "ALTER TABLE tasks ADD COLUMN activity_ids JSON DEFAULT '[]'",
            "ALTER TABLE tasks ADD COLUMN created_at VARCHAR DEFAULT ''",
            "ALTER TABLE tasks ADD COLUMN modified_at VARCHAR DEFAULT ''",
            "ALTER TABLE tasks ADD COLUMN created_by VARCHAR DEFAULT ''",
            "ALTER TABLE tasks ADD COLUMN synced_with_asana BOOLEAN DEFAULT 0",
            # Task Module: bug-report screenshots on tickets
            "ALTER TABLE task_tickets ADD COLUMN images JSON DEFAULT '[]'",
            "ALTER TABLE task_tickets ADD COLUMN type VARCHAR DEFAULT 'request'",
            "ALTER TABLE task_tickets ADD COLUMN resolution VARCHAR DEFAULT ''",
            "ALTER TABLE task_tickets ADD COLUMN watcher_emails JSON DEFAULT '[]'",
            "ALTER TABLE task_tickets ADD COLUMN custom_field_values JSON DEFAULT '{}'",
            "ALTER TABLE task_tickets ADD COLUMN type_fields JSON DEFAULT '{}'",
            "ALTER TABLE task_tickets ADD COLUMN links JSON DEFAULT '[]'",
            "ALTER TABLE task_tickets ADD COLUMN task_ids JSON DEFAULT '[]'",
            "ALTER TABLE task_tickets ADD COLUMN component VARCHAR DEFAULT ''",
            "ALTER TABLE task_tickets ADD COLUMN csat_rating INTEGER DEFAULT 0",
            "ALTER TABLE task_tickets ADD COLUMN csat_comment VARCHAR DEFAULT ''",
            "ALTER TABLE task_comments ADD COLUMN internal BOOLEAN DEFAULT 0",
            "ALTER TABLE task_saved_views ADD COLUMN scope VARCHAR DEFAULT 'task'",
            "ALTER TABLE task_tickets ADD COLUMN company_id VARCHAR DEFAULT ''",
            "ALTER TABLE task_tickets ADD COLUMN hr_department_id VARCHAR DEFAULT ''",
            # task_projects.department_ids: the ADD used to live here, with its DROP
            # further down (the task_teams rename). Postgres never reuses a dropped
            # column's slot, so replaying ADD+DROP on every startup x8 workers burned
            # one 1600-limit attribute slot per cycle until dev's task_projects hit
            # the cap (1580 dropped slots, Jul 31). Never re-add an ADD for a column
            # a later line drops - the DROP alone is safe (no-op when absent).
            # Roles & Access redesign: job-role templates live on nexus_groups
            "ALTER TABLE nexus_groups ADD COLUMN is_job_role INTEGER DEFAULT 0",
            "ALTER TABLE nexus_groups ADD COLUMN tier VARCHAR DEFAULT ''",
            "ALTER TABLE nexus_groups ADD COLUMN description VARCHAR DEFAULT ''",
            "ALTER TABLE nexus_groups ADD COLUMN monitoring_exempt INTEGER DEFAULT 0",
            "ALTER TABLE nexus_groups ADD COLUMN default_manager_email VARCHAR DEFAULT ''",
            # Timecard two-step sign-off: manager approve vs HR finalize (locks)
            "ALTER TABLE time_approvals ADD COLUMN kind VARCHAR DEFAULT 'manager'",
            # Company email domains - drive M365 import + auto company tagging
            "ALTER TABLE hr_entities ADD COLUMN domains VARCHAR DEFAULT ''",
            # Company manager (operational head; escalation target)
            "ALTER TABLE hr_entities ADD COLUMN manager_email VARCHAR DEFAULT ''",
            # ── Item Module QA (P2-5, Jul 2026): SQLite was missing columns the
            # Postgres list already carried - a pre-existing local DB 500s on
            # every items/checkouts SELECT without them. (SQLite ALTER has no
            # IF NOT EXISTS; a duplicate just errors and is swallowed below.)
            "ALTER TABLE items ADD COLUMN serial_number VARCHAR DEFAULT ''",
            "ALTER TABLE items ADD COLUMN assigned_to_email VARCHAR DEFAULT ''",
            "ALTER TABLE items ADD COLUMN assigned_to_name VARCHAR DEFAULT ''",
            "ALTER TABLE items ADD COLUMN assigned_at VARCHAR DEFAULT ''",
            "ALTER TABLE item_checkouts ADD COLUMN order_id VARCHAR DEFAULT ''",
            "ALTER TABLE item_checkouts ADD COLUMN handover_photo_by VARCHAR DEFAULT ''",
            "ALTER TABLE item_checkouts ADD COLUMN handover_batch BOOLEAN DEFAULT 0",
            "ALTER TABLE item_checkouts ADD COLUMN receipt_photo_url VARCHAR DEFAULT ''",
            "ALTER TABLE item_checkouts ADD COLUMN receipt_photo_name VARCHAR DEFAULT ''",
            "ALTER TABLE item_checkouts ADD COLUMN handed_over_at VARCHAR DEFAULT ''",
            "ALTER TABLE item_checkouts ADD COLUMN extension_days INTEGER DEFAULT 0",
            "ALTER TABLE item_checkouts ADD COLUMN extension_reason VARCHAR DEFAULT ''",
            "ALTER TABLE item_checkouts ADD COLUMN extension_status VARCHAR DEFAULT ''",
            "ALTER TABLE item_checkouts ADD COLUMN approver_email VARCHAR DEFAULT ''",
            "ALTER TABLE item_checkouts ADD COLUMN approver_name VARCHAR DEFAULT ''",
            "ALTER TABLE nexus_notifications ADD COLUMN read_by VARCHAR DEFAULT ''",
            # serial is the identity + import upsert key - enforce uniqueness
            # (blanks excluded so legacy/not-yet-serialised rows are fine; also
            # stops a local import silently creating duplicate serials).
            "CREATE UNIQUE INDEX IF NOT EXISTS ix_items_serial_unique ON items (serial_number) WHERE serial_number <> ''",
            # ── Item Module hot-path indexes (P2-4) + live-row concurrency guards
            # (P1-1). SQLite supports partial (WHERE) indexes; a partial-unique
            # that can't build over pre-existing duplicate live rows errors here
            # and is swallowed by the per-statement try/except below - never aborts
            # startup. Statuses match the transient/permanent lifecycles.
            "CREATE INDEX IF NOT EXISTS ix_checkout_item_status ON item_checkouts (item_id, status)",
            "CREATE INDEX IF NOT EXISTS ix_checkout_order ON item_checkouts (order_id)",
            "CREATE INDEX IF NOT EXISTS ix_checkout_requested_by ON item_checkouts (requested_by_email)",
            "CREATE INDEX IF NOT EXISTS ix_assignment_item_status ON item_assignments (item_id, status)",
            "CREATE INDEX IF NOT EXISTS ix_assignment_assignee ON item_assignments (assignee_email)",
            "CREATE INDEX IF NOT EXISTS ix_notif_recipient_actioned ON nexus_notifications (recipient, actioned)",
            "CREATE INDEX IF NOT EXISTS ix_notif_ref ON nexus_notifications (ref_id)",
            "CREATE UNIQUE INDEX IF NOT EXISTS ux_checkout_live ON item_checkouts (item_id) WHERE status IN ('pending','approved','pending_receipt','allocated')",
            "CREATE UNIQUE INDEX IF NOT EXISTS ux_assignment_live ON item_assignments (item_id) WHERE status IN ('pending_acceptance','active','return_initiated')",
            # Task Module: "Team" becomes project-scoped (IT Team/QA Team/... WITHIN
            # a project) instead of a flat cross-project list; a project's org
            # classifier is now the real People-module department (Jul 2026).
            # task_teams is a NEW table name, so create_all (which runs before this
            # function) already creates it empty before we get here - a plain
            # RENAME would then fail every time (target already exists) and
            # silently strand the real rows in task_departments forever. Copy
            # instead: INSERT OR IGNORE no-ops on rerun (id is the PK), and the
            # DROP only succeeds once the copy has landed everything.
            "INSERT OR IGNORE INTO task_teams (id, project_id, name, color, icon, member_emails, created_at) "
            "SELECT id, '', name, color, icon, member_emails, created_at FROM task_departments",
            "DROP TABLE IF EXISTS task_departments",
            "ALTER TABLE tasks DROP COLUMN department_id",
            "ALTER TABLE tasks ADD COLUMN team_id VARCHAR DEFAULT ''",
            "ALTER TABLE task_projects DROP COLUMN department_ids",
            "ALTER TABLE task_projects ADD COLUMN hr_department_id VARCHAR DEFAULT ''",
            "ALTER TABLE task_projects ADD COLUMN hr_department_name VARCHAR DEFAULT ''",
            # Project visibility (Jul 2026): mirrors Task.access_level. Existing
            # projects backfill to 'org' (everyone already saw everything) -
            # only newly-created projects default to 'restricted' (create_project).
            "ALTER TABLE task_projects ADD COLUMN access_level VARCHAR DEFAULT 'org'",
            # Ticket triage routing: who assigns a department's incoming tickets
            "ALTER TABLE hr_departments ADD COLUMN lead_email VARCHAR DEFAULT ''",
            "ALTER TABLE hr_departments ADD COLUMN backup_email VARCHAR DEFAULT ''",
            # Ticket approval gate (service/change/access requests)
            "ALTER TABLE task_tickets ADD COLUMN approval_status VARCHAR DEFAULT 'none'",
            "ALTER TABLE task_tickets ADD COLUMN approver_email VARCHAR DEFAULT ''",
            "ALTER TABLE task_tickets ADD COLUMN approval_note VARCHAR DEFAULT ''",
            "ALTER TABLE task_tickets ADD COLUMN approval_decided_at VARCHAR DEFAULT ''",
            # Who handed a ticket to its assignee - TaskTicket.assigned_by_email.
            "ALTER TABLE task_tickets ADD COLUMN assigned_by_email VARCHAR DEFAULT ''",
            # Ticket intake: which application the ticket is about, and the
            # service area derived from it (ExternalLink.service_area).
            "ALTER TABLE task_tickets ADD COLUMN application VARCHAR DEFAULT ''",
            "ALTER TABLE task_tickets ADD COLUMN service_area VARCHAR DEFAULT ''",
            "ALTER TABLE external_links ADD COLUMN service_area VARCHAR DEFAULT ''",
            # Links usage and health (11/08/2026): last open, down since.
            "ALTER TABLE external_links ADD COLUMN last_opened_at VARCHAR DEFAULT ''",
            "ALTER TABLE external_links ADD COLUMN unreachable_since VARCHAR DEFAULT ''",
            # The desk filters and groups on these two, and ADD COLUMN alone
            # leaves the model's index=True unhonored on a table create_all has
            # already made. Named exactly as SQLAlchemy names them, so a fresh
            # database's create_all and this line cannot build two indexes on
            # the same column.
            "CREATE INDEX IF NOT EXISTS ix_task_tickets_application ON task_tickets (application)",
            "CREATE INDEX IF NOT EXISTS ix_task_tickets_service_area ON task_tickets (service_area)",
            # Ticket numbers dropped the "TKT-" prefix and widened to 6 digits
            # (ticket_code.py). Rewrites legacy codes so one format exists;
            # idempotent - after it runs nothing matches TKT-% any more.
            "UPDATE task_tickets SET code = substr('000000' || CAST(CAST(substr(code, 5) AS INTEGER) AS TEXT), -6, 6) WHERE code LIKE 'TKT-%'",
            # Why a per-user Asana grant last failed - AsanaUserToken.last_error.
            "ALTER TABLE asana_user_tokens ADD COLUMN last_error VARCHAR DEFAULT ''",
            "ALTER TABLE asana_user_tokens ADD COLUMN last_error_at VARCHAR DEFAULT ''",
            # Documents (DMS) Phase 4: merge-field subject/company for export
            "ALTER TABLE documents ADD COLUMN employee_id VARCHAR DEFAULT ''",
            "ALTER TABLE documents ADD COLUMN entity_id VARCHAR DEFAULT ''",
            # Documents (DMS) Phase 11: manual merge-field overrides + custom variables
            "ALTER TABLE documents ADD COLUMN merge_overrides JSON DEFAULT '{}'",
            # Documents (DMS) Phase 12: same override/custom-variable support on templates
            "ALTER TABLE doc_templates ADD COLUMN merge_overrides JSON DEFAULT '{}'",
            # Documents (DMS) Phase 13 (Template Builder): merge-field type/required/default/validation metadata
            "ALTER TABLE doc_templates ADD COLUMN field_defs JSON DEFAULT '[]'",
            # Template ownership: the department whose approved language this is.
            "ALTER TABLE doc_templates ADD COLUMN department TEXT DEFAULT ''",
            # Requirement 3 (template type) and 17 (the version a document came from).
            "ALTER TABLE doc_templates ADD COLUMN doc_type TEXT DEFAULT 'document'",
            "ALTER TABLE doc_templates ADD COLUMN signer_roles JSON DEFAULT '[]'",
            "ALTER TABLE documents ADD COLUMN template_version INTEGER DEFAULT 0",
            # ── HR Section A/B (nexus_employees): SQLite was missing columns the
            # Postgres list already carried - a pre-existing local DB 500s on
            # every nexus_employees SELECT without them (same class of bug as
            # the Item Module fix above).
            "ALTER TABLE nexus_employees ADD COLUMN company VARCHAR DEFAULT ''",
            "ALTER TABLE nexus_employees ADD COLUMN contractor JSON DEFAULT '{}'",
            "ALTER TABLE nexus_employees ADD COLUMN personal JSON DEFAULT '{}'",
            "ALTER TABLE nexus_employees ADD COLUMN compensation JSON DEFAULT '{}'",
            "ALTER TABLE nexus_employees ADD COLUMN bank JSON DEFAULT '[]'",
            "ALTER TABLE nexus_employees ADD COLUMN compliance JSON DEFAULT '{}'",
            "ALTER TABLE nexus_employees ADD COLUMN status_log JSON DEFAULT '[]'",
            "ALTER TABLE nexus_employees ADD COLUMN division VARCHAR DEFAULT ''",
            "ALTER TABLE nexus_employees ADD COLUMN identity_type VARCHAR DEFAULT 'internal'",
            "ALTER TABLE nexus_employees ADD COLUMN display_name VARCHAR DEFAULT ''",
            "ALTER TABLE nexus_employees ADD COLUMN designation VARCHAR DEFAULT ''",
            "ALTER TABLE nexus_employees ADD COLUMN deleted_at VARCHAR DEFAULT ''",
            "ALTER TABLE nexus_employees ADD COLUMN deleted_by VARCHAR DEFAULT ''",
            "ALTER TABLE asana_import_jobs ADD COLUMN cancel_requested BOOLEAN DEFAULT 0",
            "ALTER TABLE asana_project_map ADD COLUMN last_pull_at VARCHAR DEFAULT ''",
            "ALTER TABLE asana_project_map ADD COLUMN last_full_pull_at VARCHAR DEFAULT ''",
            "ALTER TABLE asana_import_jobs ADD COLUMN done_gids JSON DEFAULT '[]'",
            "ALTER TABLE asana_import_jobs ADD COLUMN attempts INTEGER DEFAULT 1",
            "ALTER TABLE ir_funds ADD COLUMN property_asset_id VARCHAR DEFAULT ''",
            # Share panel (Jul 2026): per-person/per-team project access role.
            "ALTER TABLE task_projects ADD COLUMN member_roles JSON DEFAULT '{}'",
            "ALTER TABLE task_teams ADD COLUMN access_role VARCHAR DEFAULT 'editor'",
            # A team may now belong to MANY projects (one IT team shared across
            # projects, as Asana does it) - project_ids replaces project_id,
            # which is kept only as a write-only legacy mirror. Backfill folds
            # every existing single assignment into the new list.
            "ALTER TABLE task_teams ADD COLUMN project_ids JSON DEFAULT '[]'",
            # Custom fields: per-project scoping + a required flag. An empty
            # project_ids keeps a field global, which is the pre-scoping
            # behavior, so existing fields keep showing everywhere.
            "ALTER TABLE task_custom_fields ADD COLUMN project_ids JSON DEFAULT '[]'",
            "ALTER TABLE task_custom_fields ADD COLUMN required BOOLEAN DEFAULT 0",
            # Asana formula fields import but can never push back (the API
            # rejects writes) - this marks them so the editors disable them.
            "ALTER TABLE task_custom_fields ADD COLUMN read_only BOOLEAN DEFAULT 0",
            # Asana-derived fields are identified by gid, not by name.
            "ALTER TABLE task_custom_fields ADD COLUMN asana_gid VARCHAR DEFAULT ''",
            "ALTER TABLE task_custom_statuses ADD COLUMN asana_option_gid VARCHAR DEFAULT ''",
            # Custom statuses get the same per-project scoping custom fields
            # already had. Empty = every project, so existing statuses are
            # unchanged until someone narrows one.
            "ALTER TABLE task_custom_statuses ADD COLUMN project_ids JSON DEFAULT '[]'",
            "ALTER TABLE task_custom_statuses ADD COLUMN asana_option_gids JSON DEFAULT '[]'",
            # Setup-only Asana PAT; blank falls back to the service token.
            "ALTER TABLE asana_sync_config ADD COLUMN setup_token VARCHAR DEFAULT ''",
            "UPDATE task_teams SET project_ids = json_array(project_id) "
            "WHERE COALESCE(project_id, '') != '' AND COALESCE(project_ids, '[]') IN ('[]', 'null', '')",
            # Manual override for ad-hoc-shared Asana teams the API can't reveal.
            "ALTER TABLE asana_project_map ADD COLUMN extra_team_names JSON DEFAULT '[]'",
            # One Nexus task per Asana task. On a database that already carries
            # duplicate links this can't build and is swallowed below - run
            # Manage → Asana Sync → "Merge duplicates" (asana_sync.dedupe_tasks),
            # which creates the same index once the duplicates are gone.
            "CREATE UNIQUE INDEX IF NOT EXISTS ux_asana_task_link_gid ON asana_task_links (asana_gid) WHERE asana_gid <> ''",
            # Two-way delete propagation (opt-out; see AsanaSyncConfig.delete_sync).
            "ALTER TABLE asana_sync_config ADD COLUMN delete_sync BOOLEAN DEFAULT 1",
            # Two-Way Sync card's own sync/delete toggles, independent of the
            # Setup card's enabled/delete_sync above - see AsanaSyncConfig and
            # asana_sync.sync_is_on()/delete_sync_is_on().
            "ALTER TABLE asana_sync_config ADD COLUMN manual_sync_enabled BOOLEAN DEFAULT 0",
            "ALTER TABLE asana_sync_config ADD COLUMN manual_delete_sync BOOLEAN DEFAULT 0",
            "ALTER TABLE asana_sync_config ADD COLUMN pull_running_at VARCHAR DEFAULT ''",
            # The exact rendered body from the original send, reused verbatim on
            # retry instead of re-rendering (which had no comment text to work
            # from for commented/mentioned and could drift from task edits made
            # between the failed attempt and the retry). See TaskEmailLog.html.
            "ALTER TABLE task_email_log ADD COLUMN html VARCHAR DEFAULT ''",
            # Set only for a file attached while composing a comment (blank =
            # today's plain task-level attachment). See TaskAttachment.comment_id.
            "ALTER TABLE task_attachments ADD COLUMN comment_id VARCHAR DEFAULT ''",
            # Push-only digest (tags/followers/dependencies/section/attachments)
            # so the reconcile sweep can skip an unchanged task outright.
            "ALTER TABLE asana_task_links ADD COLUMN last_push_hash VARCHAR DEFAULT ''",
            # Asana-side digest, so a pull only re-applies genuinely changed tasks.
            "ALTER TABLE asana_task_links ADD COLUMN last_inbound_hash VARCHAR DEFAULT ''",
            # Asana's due date-and-time, so pushing our date-only due_on back
            # stops deleting the time (the two fields are mutually exclusive).
            "ALTER TABLE asana_task_links ADD COLUMN last_due_at VARCHAR DEFAULT ''",
            # Repair for tasks whose status says "completed" while the flag says
            # otherwise. create_task and bulk_update used to write the two
            # independently (see routers/tasks._resolve_completed), and such a
            # row renders with no strikethrough AND keeps drawing "overdue"
            # emails, because task_notify's due scan filters on the flag.
            # Idempotent - a no-op once there is nothing left to fix.
            "UPDATE tasks SET completed = 1, "
            "completed_at = CASE WHEN COALESCE(completed_at, '') = '' "
            "THEN COALESCE(NULLIF(modified_at, ''), created_at) ELSE completed_at END "
            "WHERE status = 'completed' AND COALESCE(completed, 0) = 0",
            # Activity lines pulled from Asana carried the actor's name up to
            # three times: the avatar+name every activity surface already
            # renders, an unconditional "[Asana - Name]" stamp, and Asana's own
            # sentence ("Urmi Gor assigned to Neil"). Strips the stamp and the
            # duplicated leading name, leaving the verb-first phrasing Nexus's
            # native entries use. Only where the actor RESOLVED - for an
            # unresolvable one the stamp is their only attribution. Idempotent:
            # the LIKE stops matching once a row is clean.
            "UPDATE task_activity SET detail = CASE "
            "WHEN substr(detail, instr(detail, '] ') + 2) LIKE "
            "     substr(detail, 10, instr(detail, '] ') - 10) || ' %' "
            "THEN substr(detail, instr(detail, '] ') + 2 + "
            "     length(substr(detail, 10, instr(detail, '] ') - 10)) + 1) "
            "ELSE substr(detail, instr(detail, '] ') + 2) END "
            "WHERE detail LIKE '[Asana ·%] %' "
            "AND COALESCE(actor_email, '') NOT IN ('', 'asana-sync')",
            # An emailed reply is matched back to its task by threading header
            # when the signed reply address didn't survive the round trip - the
            # lookup is per inbound message, so it needs the index.
            "CREATE INDEX IF NOT EXISTS ix_task_email_log_imid ON task_email_log (internet_message_id)",
            "CREATE INDEX IF NOT EXISTS ix_task_email_log_conv ON task_email_log (conversation_id)",
            # time_off_requests: manager+ files on behalf (Neil, Aug 11)
            "ALTER TABLE time_off_requests ADD COLUMN requested_by VARCHAR DEFAULT ''",
            # KB taxonomy/search/related-articles batch - present in the Postgres
            # list below but missing here, so a pre-existing local SQLite db never
            # got these columns and every write 500'd with "no column named tags".
            "ALTER TABLE kb_documents ADD COLUMN tags VARCHAR DEFAULT ''",
            "ALTER TABLE kb_documents ADD COLUMN related_ids VARCHAR DEFAULT ''",
            "ALTER TABLE kb_documents ADD COLUMN content_text TEXT DEFAULT ''",
            # KB Department->Service->SOP hierarchy + title/content audit trail
            "ALTER TABLE kb_documents ADD COLUMN service VARCHAR DEFAULT ''",
            "ALTER TABLE kb_documents ADD COLUMN original_title VARCHAR DEFAULT ''",
            "ALTER TABLE kb_documents ADD COLUMN original_content TEXT DEFAULT ''",
            # Knowledge Base rebuild (Oct 2026): added columns; the old ones stay as they are
            "ALTER TABLE kb_documents ADD COLUMN page_type VARCHAR DEFAULT ''",
            "ALTER TABLE kb_documents ADD COLUMN collection_id VARCHAR DEFAULT ''",
            "ALTER TABLE kb_documents ADD COLUMN summary VARCHAR DEFAULT ''",
            "ALTER TABLE kb_documents ADD COLUMN blocks TEXT DEFAULT ''",
            "ALTER TABLE kb_documents ADD COLUMN major INTEGER DEFAULT 0",
            "ALTER TABLE kb_documents ADD COLUMN minor INTEGER DEFAULT 0",
            "ALTER TABLE kb_documents ADD COLUMN published_at VARCHAR DEFAULT ''",
            "ALTER TABLE kb_documents ADD COLUMN audience TEXT DEFAULT ''",
            "ALTER TABLE kb_documents ADD COLUMN signing VARCHAR DEFAULT 'in_page'",
            "ALTER TABLE kb_documents ADD COLUMN translations TEXT DEFAULT ''",
            "ALTER TABLE kb_documents ADD COLUMN migrated_at VARCHAR DEFAULT ''",
            "ALTER TABLE kb_courses ADD COLUMN major INTEGER DEFAULT 0",
            "ALTER TABLE kb_courses ADD COLUMN draft TEXT DEFAULT ''",
            "ALTER TABLE kb_courses ADD COLUMN published_at VARCHAR DEFAULT ''",
            "ALTER TABLE kb_courses ADD COLUMN published_by VARCHAR DEFAULT ''",
            "ALTER TABLE kb_course_progress ADD COLUMN course_major INTEGER DEFAULT 0",
            "ALTER TABLE kb_course_progress ADD COLUMN unlock_rounds INTEGER DEFAULT 0",
            "ALTER TABLE kb_course_progress ADD COLUMN certificate_id VARCHAR DEFAULT ''",
            "ALTER TABLE kb_course_assignments ADD COLUMN source VARCHAR DEFAULT 'manual'",
            "ALTER TABLE kb_course_assignments ADD COLUMN rule_id VARCHAR DEFAULT ''",
            "ALTER TABLE kb_course_assignments ADD COLUMN plan_id VARCHAR DEFAULT ''",
            "ALTER TABLE kb_quiz_attempts ADD COLUMN status VARCHAR DEFAULT 'graded'",
            "ALTER TABLE kb_quiz_attempts ADD COLUMN course_major INTEGER DEFAULT 0",
            "ALTER TABLE kb_quiz_attempts ADD COLUMN question_ids TEXT DEFAULT ''",
            "ALTER TABLE kb_quiz_attempts ADD COLUMN option_order TEXT DEFAULT ''",
            "ALTER TABLE kb_quiz_attempts ADD COLUMN answers TEXT DEFAULT ''",
            "ALTER TABLE kb_quiz_attempts ADD COLUMN graded_at VARCHAR DEFAULT ''",
            # External Links directory rebuild (Aug 2026) - department scoping,
            # icon key, admin ordering/pin, and who/when for the audit trail.
            "ALTER TABLE external_links ADD COLUMN department VARCHAR DEFAULT ''",
            "ALTER TABLE external_links ADD COLUMN icon VARCHAR DEFAULT 'Link2'",
            "ALTER TABLE external_links ADD COLUMN sort_order INTEGER DEFAULT 0",
            "ALTER TABLE external_links ADD COLUMN is_pinned BOOLEAN DEFAULT 0",
            "ALTER TABLE external_links ADD COLUMN created_by VARCHAR DEFAULT ''",
            "ALTER TABLE external_links ADD COLUMN created_at VARCHAR DEFAULT ''",
            "ALTER TABLE external_links ADD COLUMN updated_at VARCHAR DEFAULT ''",
            "ALTER TABLE external_links ADD COLUMN company VARCHAR DEFAULT ''",
            # Multi-select departments/categories (Aug 14) - new plural JSON-
            # array columns alongside the old singular ones (never altering
            # an existing column's type on a live table), backfilled once
            # from whatever the old columns already held.
            "ALTER TABLE external_links ADD COLUMN categories JSON DEFAULT '[]'",
            "ALTER TABLE external_links ADD COLUMN departments JSON DEFAULT '[]'",
            "UPDATE external_links SET categories = json_array(category) WHERE (categories IS NULL OR categories = '[]') AND category IS NOT NULL AND category != ''",
            "UPDATE external_links SET departments = json_array(department) WHERE (departments IS NULL OR departments = '[]') AND department IS NOT NULL AND department != ''",
            # Company goes multi-select (Sep 22, Neil) - same story as
            # categories/departments above, same backfill shape.
            "ALTER TABLE external_links ADD COLUMN companies JSON DEFAULT '[]'",
            "UPDATE external_links SET companies = json_array(company) WHERE (companies IS NULL OR companies = '[]') AND company IS NOT NULL AND company != ''",
            "ALTER TABLE nexus_roles ADD COLUMN tier_pinned BOOLEAN DEFAULT 0",
            # Attended remote control (IT support) - consent + audit fields on the
            # live-view session row.
            "ALTER TABLE live_view_sessions ADD COLUMN control_state VARCHAR DEFAULT ''",
            "ALTER TABLE live_view_sessions ADD COLUMN control_requester_name VARCHAR DEFAULT ''",
            "ALTER TABLE live_view_sessions ADD COLUMN control_requested_at VARCHAR DEFAULT ''",
            "ALTER TABLE live_view_sessions ADD COLUMN control_responded_at VARCHAR DEFAULT ''",
            "ALTER TABLE live_view_sessions ADD COLUMN control_ended_at VARCHAR DEFAULT ''",
            "ALTER TABLE live_view_sessions ADD COLUMN control_ended_reason VARCHAR DEFAULT ''",
            # Consent-first "assist" sessions (Sep 9) - ticket-launched Screen
            # Share, vs '' for ongoing disclosed monitoring.
            "ALTER TABLE live_view_sessions ADD COLUMN purpose VARCHAR DEFAULT ''",
            # Personal Link -> Credential Vault personal credential pointer (Aug 13)
            "ALTER TABLE personal_links ADD COLUMN vault_cred_id VARCHAR DEFAULT ''",
            # Personal Links department/category (Aug 14)
            "ALTER TABLE personal_links ADD COLUMN department VARCHAR DEFAULT ''",
            "ALTER TABLE personal_links ADD COLUMN category VARCHAR DEFAULT ''",
            # Credential Vault rebuild (Oct 14 2026): notes + previous password
            "ALTER TABLE vault_credentials ADD COLUMN note VARCHAR DEFAULT ''",
            "ALTER TABLE vault_credentials ADD COLUMN prev_secret_enc VARCHAR DEFAULT ''",
            "ALTER TABLE vault_credentials ADD COLUMN prev_rotated_at VARCHAR DEFAULT ''",
            # External Links directory rebuild (Aug 2026) - real Accounting-view
            # data sourced from start.greensglobal.com (screenshot, Aug 12); name-keyed
            # idempotent inserts so this only fires once per row, everywhere. A few
            # entries carry a "TBD.greensglobal.com" placeholder URL (no real link was
            # supplied) or reuse an admin-pasted URL that duplicates another row (Jive/
            # Intacct, Greens Storage/Reports) - flagged in each description for the
            # admin UI to fix via Edit rather than silently trusted.
            "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Outlook','https://outlook.office.com/mail/','Productivity','','Mail','Company email',0,10,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Outlook')",
            "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Calendar','https://outlook.office.com/calendar/','Productivity','','Calendar','Company calendar',0,20,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Calendar')",
            "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Asana','https://app.asana.com/','Productivity','','CheckSquare','Task and project tracking',0,30,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Asana')",
            "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Egnyte','https://cloud.greensglobal.com/subDomainLogin.do#login','Productivity','','Cloud','Company file storage',0,40,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Egnyte')",
            "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Ramp','https://app.ramp.com/sign-in','Finance & Accounting','Accounting','CreditCard','Corporate card and expense management',0,50,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Ramp')",
            "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Teams','https://teams.microsoft.com/','Productivity','','MessagesSquare','Chat and video meetings',0,60,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Teams')",
            "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Hummingbird','https://TBD.greensglobal.com/hummingbird','Finance & Accounting','Accounting','Bird','Placeholder - add the real link when available',0,70,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Hummingbird')",
            "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Knowledge Base','https://TBD.greensglobal.com/knowledge-base','Reference & Support','','BookOpen','See the in-app Knowledge Base module',0,80,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Knowledge Base')",
            "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Training & Courses','https://TBD.greensglobal.com/training-and-courses','Reference & Support','','GraduationCap','Placeholder - add the real link when available',0,90,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Training & Courses')",
            "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Employee Manual','https://cloud.greensglobal.com/navigate/file/09e87b28-f0da-444f-88c2-cb1ae8dc2155','Reference & Support','','ClipboardList','Company employee handbook',0,100,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Employee Manual')",
            "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Support','https://TBD.greensglobal.com/support','Reference & Support','','Headphones','See the in-app Support module',0,110,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Support')",
            "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Time & Attendance','https://TBD.greensglobal.com/time-and-attendance','HR & Payroll','','Clock','See the in-app Time Clock module',0,120,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Time & Attendance')",
            "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Payroll Management','https://TBD.greensglobal.com/payroll-management','HR & Payroll','Accounting','Wallet','Placeholder - add the real link when available',0,130,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Payroll Management')",
            "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Jive','https://my.jive.com/pbx','Finance & Accounting','Accounting','Headphones','Phone system',0,140,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Jive')",
            "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Speed Test','https://www.speedtest.net/','Productivity','','Gauge','Internet connection speed test',0,150,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Speed Test')",
            "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Intacct','https://my.jive.com/pbx','Finance & Accounting','Accounting','Landmark','Sage Intacct accounting - link pasted as the Jive phone portal, double-check with whoever supplied it',0,160,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Intacct')",
            "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Resources - Accounting','https://cloud.greensglobal.com/navigate/folder/2eda47d7-7f2f-4b07-8e58-9216dcdfd843','Finance & Accounting','Accounting','FolderKanban','Accounting team resources folder',0,170,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Resources - Accounting')",
            "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'SOP''s - Accounting','https://TBD.greensglobal.com/sops---accounting','Finance & Accounting','Accounting','FileSpreadsheet','See the in-app Knowledge Base module, filtered to Accounting',0,180,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'SOP''s - Accounting')",
            "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Greens Global','https://www.greensglobal.com/','Finance & Accounting','','Globe','Company website',0,190,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Greens Global')",
            "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Greens Storage - Escondido','https://www.greensstorage.com/storage-units/california/escondido/greens-storage-escondido-3501393/','Finance & Accounting','Accounting','Building2','Greens Storage Escondido property listing',0,200,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Greens Storage - Escondido')",
            "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Reports - Accounting','https://www.greensstorage.com/storage-units/california/escondido/greens-storage-escondido-3501393/','Finance & Accounting','Accounting','LineChart','Accounting reports - link pasted as the Greens Storage Escondido listing, double-check with whoever supplied it',0,210,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Reports - Accounting')",
            "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Indeed','https://TBD.greensglobal.com/indeed','HR & Payroll','Accounting','Briefcase','Placeholder - add the real link when available',0,220,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Indeed')",
            "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Farmers & Merchants Bank','https://www.fmb.com/','Banking','Accounting','Landmark','Business banking',0,230,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Farmers & Merchants Bank')",
            "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Bank Of America','https://www.bankofamerica.com/','Banking','Accounting','Landmark','Business banking',0,240,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Bank Of America')",
            "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Bank of Montreal','https://www.bmo.com/en-us/main/personal/','Banking','Accounting','Landmark','Business banking',0,250,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Bank of Montreal')",
            "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Five Star Bank','https://secure.fivestarbank.com/fivestarbank/uux.aspx#/login','Banking','Accounting','Landmark','Business banking',0,260,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Five Star Bank')",
            "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Fidelity','https://www.fidelity.com/','Banking','Accounting','PiggyBank','Investment accounts',0,270,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Fidelity')",
            "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'US Bank','https://www.usbank.com/index.html','Banking','Accounting','Landmark','Business banking',0,280,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'US Bank')",
            "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Capital One','https://www.capitalone.com/','Banking','Accounting','CreditCard','Business banking',0,290,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Capital One')",
            "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Dashboard','https://TBD.greensglobal.com/dashboard','Reference & Support','','LineChart','See the in-app Dashboard module',0,300,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Dashboard')",
            "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'American Express','https://www.americanexpress.com/en-us/account/login?inav=iNavLnkLog','Banking','Accounting','CreditCard','Corporate card',0,310,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'American Express')",
            "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'My Equity','https://www.myequity.com/myequity/login','Banking','Accounting','Receipt','Equity/cap table portal',0,320,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'My Equity')",
            "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Visio','https://m365.cloud.microsoft/launch/Visio/?auth=2&home=1','Productivity','','Presentation','Diagramming',0,330,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Visio')",
            "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'OneDrive','https://greensg-my.sharepoint.com/','Productivity','','Cloud','Personal cloud file storage',0,340,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'OneDrive')",
            # external_link_taxonomy (Aug 14) - one-time seed of the former
            # hardcoded DEPARTMENTS/CATEGORIES frontend constants, so the new
            # admin-managed picker starts with exactly what everyone already
            # saw before this shipped, not an empty list.
            "INSERT INTO external_link_taxonomy (id,kind,name,sort_order,created_at) SELECT 'dept-accounting','department','Accounting',0,'' WHERE NOT EXISTS (SELECT 1 FROM external_link_taxonomy WHERE kind='department' AND name='Accounting')",
            "INSERT INTO external_link_taxonomy (id,kind,name,sort_order,created_at) SELECT 'dept-administration','department','Administration',1,'' WHERE NOT EXISTS (SELECT 1 FROM external_link_taxonomy WHERE kind='department' AND name='Administration')",
            "INSERT INTO external_link_taxonomy (id,kind,name,sort_order,created_at) SELECT 'dept-construction','department','Construction',2,'' WHERE NOT EXISTS (SELECT 1 FROM external_link_taxonomy WHERE kind='department' AND name='Construction')",
            "INSERT INTO external_link_taxonomy (id,kind,name,sort_order,created_at) SELECT 'dept-it','department','IT',3,'' WHERE NOT EXISTS (SELECT 1 FROM external_link_taxonomy WHERE kind='department' AND name='IT')",
            "INSERT INTO external_link_taxonomy (id,kind,name,sort_order,created_at) SELECT 'dept-storage','department','Storage',4,'' WHERE NOT EXISTS (SELECT 1 FROM external_link_taxonomy WHERE kind='department' AND name='Storage')",
            "INSERT INTO external_link_taxonomy (id,kind,name,sort_order,created_at) SELECT 'cat-banking','category','Banking',0,'' WHERE NOT EXISTS (SELECT 1 FROM external_link_taxonomy WHERE kind='category' AND name='Banking')",
            "INSERT INTO external_link_taxonomy (id,kind,name,sort_order,created_at) SELECT 'cat-day-to-day','category','Day to Day',1,'' WHERE NOT EXISTS (SELECT 1 FROM external_link_taxonomy WHERE kind='category' AND name='Day to Day')",
            "INSERT INTO external_link_taxonomy (id,kind,name,sort_order,created_at) SELECT 'cat-finance-accounting','category','Finance & Accounting',2,'' WHERE NOT EXISTS (SELECT 1 FROM external_link_taxonomy WHERE kind='category' AND name='Finance & Accounting')",
            "INSERT INTO external_link_taxonomy (id,kind,name,sort_order,created_at) SELECT 'cat-hr-payroll','category','HR & Payroll',3,'' WHERE NOT EXISTS (SELECT 1 FROM external_link_taxonomy WHERE kind='category' AND name='HR & Payroll')",
            "INSERT INTO external_link_taxonomy (id,kind,name,sort_order,created_at) SELECT 'cat-productivity','category','Productivity',4,'' WHERE NOT EXISTS (SELECT 1 FROM external_link_taxonomy WHERE kind='category' AND name='Productivity')",
            "INSERT INTO external_link_taxonomy (id,kind,name,sort_order,created_at) SELECT 'cat-reference-support','category','Reference & Support',5,'' WHERE NOT EXISTS (SELECT 1 FROM external_link_taxonomy WHERE kind='category' AND name='Reference & Support')",
            # Project-scoped custom fields (Aug 2026, added for the project-level
            # Location field) - a field now lives on tasks OR projects, not
            # always tasks. Default 'task' keeps every existing field (and
            # TaskTicket, which reuses these same defs) unchanged.
            "ALTER TABLE task_custom_fields ADD COLUMN applies_to VARCHAR DEFAULT 'task'",
            "ALTER TABLE task_projects ADD COLUMN custom_field_values JSON DEFAULT '{}'",
            "ALTER TABLE task_portfolios ADD COLUMN parent_id VARCHAR DEFAULT ''",
            # Recycle Bin (Sept 2026) - soft delete for the Task module's
            # containers. Tasks already had deleted_at; these are its siblings.
            "ALTER TABLE task_projects ADD COLUMN deleted_at VARCHAR DEFAULT ''",
            "ALTER TABLE task_projects ADD COLUMN deleted_by VARCHAR DEFAULT ''",
            "ALTER TABLE task_portfolios ADD COLUMN deleted_at VARCHAR DEFAULT ''",
            "ALTER TABLE task_portfolios ADD COLUMN deleted_by VARCHAR DEFAULT ''",
            "ALTER TABLE task_teams ADD COLUMN deleted_at VARCHAR DEFAULT ''",
            "ALTER TABLE task_teams ADD COLUMN deleted_by VARCHAR DEFAULT ''",
            "ALTER TABLE tasks ADD COLUMN deleted_with VARCHAR DEFAULT ''",
            "ALTER TABLE task_project_templates ADD COLUMN deleted_at VARCHAR DEFAULT ''",
            "ALTER TABLE task_project_templates ADD COLUMN deleted_by VARCHAR DEFAULT ''",
            "ALTER TABLE task_templates ADD COLUMN deleted_at VARCHAR DEFAULT ''",
            "ALTER TABLE task_templates ADD COLUMN deleted_by VARCHAR DEFAULT ''",
            # Personal teams (Sept 2026) - see models.TaskTeam.approval_status.
            "ALTER TABLE task_teams ADD COLUMN created_by VARCHAR DEFAULT ''",
            "ALTER TABLE task_teams ADD COLUMN approval_status VARCHAR DEFAULT 'approved'",
            "ALTER TABLE task_teams ADD COLUMN requested_at VARCHAR DEFAULT ''",
            "ALTER TABLE task_teams ADD COLUMN decided_by VARCHAR DEFAULT ''",
            "ALTER TABLE task_teams ADD COLUMN decided_at VARCHAR DEFAULT ''",
            "ALTER TABLE task_teams ADD COLUMN granted_emails JSON DEFAULT '{}'",
            # Seed a built-in Location field so it shows on every project (new
            # or existing) without an admin having to create it first - Manage
            # -> Custom Fields is then just where new location OPTIONS get
            # added, same as Neil asked for (Aug 18).
            "INSERT INTO task_custom_fields (id,name,description,type,options,project_ids,required,read_only,applies_to) "
            "SELECT 'field-location','Location','','select','[]','[]',0,0,'project' "
            "WHERE NOT EXISTS (SELECT 1 FROM task_custom_fields WHERE id='field-location')",
            # External users (Aug 17): B2B-guest allowlist metadata on the person row
            "ALTER TABLE nexus_employees ADD COLUMN external_company VARCHAR DEFAULT ''",
            "ALTER TABLE nexus_employees ADD COLUMN invited_by VARCHAR DEFAULT ''",
            "ALTER TABLE nexus_employees ADD COLUMN expires_at VARCHAR DEFAULT ''",
            # External users (Aug 18): Entra invitation delivery state (sent/failed/manual)
            "ALTER TABLE nexus_employees ADD COLUMN invite_status VARCHAR DEFAULT ''",
            # External passwordless login (Aug 18): phone OTP verification stamp
            "ALTER TABLE nexus_employees ADD COLUMN phone_verified_at VARCHAR DEFAULT ''",
            # Asana attachment rescue (Aug 18): one-at-a-time guard + pre-rescue
            # URL audit trail. See asana_rescue.py.
            "ALTER TABLE asana_sync_config ADD COLUMN rescue_running_at VARCHAR DEFAULT ''",
            "ALTER TABLE task_attachments ADD COLUMN original_asana_url VARCHAR DEFAULT ''",
            # Multi-project tasks (Aug 2026): Nexus-only EXTRA project memberships
            # alongside the primary project_id (which alone still drives Asana sync).
            "ALTER TABLE tasks ADD COLUMN project_ids JSON DEFAULT '[]'",
            # Manual drag-order (Aug 2026): see models.Task.position.
            "ALTER TABLE tasks ADD COLUMN position FLOAT DEFAULT 0",
            # Time Clock batch (Charmi call, Aug 21): partial-day time off +
            # salaried time-tracking exemption.
            "ALTER TABLE time_off_requests ADD COLUMN start_time VARCHAR DEFAULT ''",
            "ALTER TABLE time_off_requests ADD COLUMN end_time VARCHAR DEFAULT ''",
            "ALTER TABLE payroll_rates ADD COLUMN time_tracking_exempt INTEGER DEFAULT 0",
            # BOD/EOD prompt exemption per role (Neil, Aug 25)
            "ALTER TABLE nexus_groups ADD COLUMN bod_exempt INTEGER DEFAULT 0",
            # Multi-company walls: company-scoped roles + Global-Admin flag
            "ALTER TABLE nexus_groups ADD COLUMN company_id TEXT DEFAULT ''",
            "ALTER TABLE nexus_groups ADD COLUMN is_global_admin INTEGER DEFAULT 0",
            "ALTER TABLE tasks ADD COLUMN company_id TEXT DEFAULT ''",
            "ALTER TABLE nexus_notifications ADD COLUMN company TEXT DEFAULT ''",
            "ALTER TABLE items ADD COLUMN company_id TEXT DEFAULT ''",
            "ALTER TABLE requisitions ADD COLUMN company_id TEXT DEFAULT ''",
            # Company-scoped People admins: candidates carry the hiring company (Neil, Aug 25)
            "ALTER TABLE hr_candidates ADD COLUMN company TEXT DEFAULT ''",
            # Open shifts (Teams-style, Aug 26): unassigned slot count
            "ALTER TABLE scheduled_shifts ADD COLUMN open_slots INTEGER DEFAULT 0",
            # Draft/publish workflow (Teams Shifts parity): drafts hidden from staff until shared
            "ALTER TABLE scheduled_shifts ADD COLUMN published INTEGER DEFAULT 1",
            # Per-person geofence (Aug 25)
            "ALTER TABLE nexus_employees ADD COLUMN geofence_lat TEXT DEFAULT ''",
            "ALTER TABLE nexus_employees ADD COLUMN geofence_lng TEXT DEFAULT ''",
            "ALTER TABLE nexus_employees ADD COLUMN geofence_radius_m INTEGER DEFAULT 0",
            "ALTER TABLE nexus_employees ADD COLUMN geofence_label TEXT DEFAULT ''",
            "ALTER TABLE nexus_employees ADD COLUMN geofence_source TEXT DEFAULT ''",
            "ALTER TABLE nexus_employees ADD COLUMN geofence_set_by TEXT DEFAULT ''",
            "ALTER TABLE nexus_employees ADD COLUMN geofence_set_at TEXT DEFAULT ''",
            # Email signature builder (Sep 16, Neil)
            "ALTER TABLE hr_entities ADD COLUMN website VARCHAR DEFAULT ''",
            "ALTER TABLE hr_entities ADD COLUMN main_phone VARCHAR DEFAULT ''",
            "ALTER TABLE nexus_employees ADD COLUMN signature_display_name VARCHAR DEFAULT ''",
            "ALTER TABLE nexus_employees ADD COLUMN signature_phone VARCHAR DEFAULT ''",
            "ALTER TABLE nexus_employees ADD COLUMN signature_template VARCHAR DEFAULT 'classic'",
            "ALTER TABLE hr_entities ADD COLUMN facebook_url VARCHAR DEFAULT ''",
            "ALTER TABLE hr_entities ADD COLUMN linkedin_url VARCHAR DEFAULT ''",
            "ALTER TABLE hr_entities ADD COLUMN twitter_url VARCHAR DEFAULT ''",
            "ALTER TABLE hr_entities ADD COLUMN instagram_url VARCHAR DEFAULT ''",
            "ALTER TABLE nexus_employees ADD COLUMN signature_closing VARCHAR DEFAULT ''",
            "ALTER TABLE hr_entities ADD COLUMN signature_template VARCHAR DEFAULT 'classic'",
            "ALTER TABLE hr_entities ADD COLUMN signature_closing VARCHAR DEFAULT ''",
            "ALTER TABLE hr_entities ADD COLUMN signature_color VARCHAR DEFAULT ''",
            # Task trash (Aug 27): soft delete, same shape as nexus_employees /
            # items - see models.Task and the do_orm_execute hook in database.py.
            "ALTER TABLE tasks ADD COLUMN deleted_at VARCHAR DEFAULT ''",
            "ALTER TABLE tasks ADD COLUMN deleted_by VARCHAR DEFAULT ''",
            # "View task" on a notification written before Aug 27, 2026 landed
            # on My Tasks instead of opening the task: task_notify only started
            # folding the id into the click action that day (task_util.py), so
            # every older row carries a bare {"view": "tasks", "sub": "mine"}.
            # The id was never lost - ref_id has held it all along - so this
            # copies it across rather than leaving the back catalogue broken.
            # Matched on the serialised text: every row here was written by
            # json.dumps, so the separators are fixed, and a row that somehow
            # does not match is simply left alone. Idempotent via the taskId
            # guard. Ticket notifications live under the same "tasks" view, so
            # the match pins sub="mine" - what every task notification uses and
            # no ticket one does - rather than relying on their empty ref_id.
            "UPDATE nexus_notifications SET action = json_set(action, '$.taskId', ref_id) "
            "WHERE COALESCE(ref_id, '') != '' "
            "AND COALESCE(action, '') LIKE '{%\"view\": \"tasks\", \"sub\": \"mine\"%' "
            "AND action NOT LIKE '%\"taskId\"%' AND json_valid(action)",
            # Manager Dashboard folded into the one Dashboard (Sep 3) - widgets
            # are gated per-widget by minRole instead of a whole second board.
            # Existing manager-dashboard views become ordinary alternate views
            # under target 'dashboard' - nothing merged/deleted, just relabeled,
            # so nobody's saved layout disappears. Naturally idempotent (a
            # second run matches zero rows).
            "UPDATE dashboard_views SET target = 'dashboard' WHERE target = 'manager-dashboard'",
            # "Needs a comment" staleness highlight - timestamp of the ticket's
            # most recent comment, separate from SLA due-date breach.
            "ALTER TABLE task_tickets ADD COLUMN last_comment_at VARCHAR DEFAULT ''",
            # Per-shift IANA timezone (Sep 11): the shift's start/end times are
            # wall-clock-local to this zone, so a team's own clock drives its
            # briefing/late trigger instead of the employee's last punch tz.
            "ALTER TABLE shifts ADD COLUMN timezone VARCHAR DEFAULT 'America/Los_Angeles'",
            # Ticket departments split off HrDepartment into their own table
            # (Sept 13, Pranshu - adding/renaming/deleting a department from
            # Tickets -> Manage -> Service Desk was silently changing the
            # People -> Companies -> Global Company Setup list too, since both
            # screens read/wrote the same hr_departments rows). One-time copy,
            # same ids so every ticket's existing hr_department_id still
            # resolves; from here the two lists are independent. Idempotent -
            # only copies a row whose id isn't already present. The two ADDs
            # guard a table left over from an earlier, reverted attempt at
            # this same split (create_all never widens an existing table).
            "ALTER TABLE ticket_departments ADD COLUMN created_by VARCHAR DEFAULT ''",
            "ALTER TABLE ticket_departments ADD COLUMN created_at VARCHAR DEFAULT ''",
            "INSERT INTO ticket_departments (id, company_id, name, sort_order, lead_email, backup_email, created_by, created_at) "
            "SELECT id, company_id, name, sort_order, lead_email, backup_email, created_by, created_at FROM hr_departments "
            "WHERE NOT EXISTS (SELECT 1 FROM ticket_departments WHERE ticket_departments.id = hr_departments.id)",
            # Main Phone type picker (Sep 18) - "phone" bakes the dial code into
            # main_phone itself; fax/telephone don't.
            "ALTER TABLE hr_entities ADD COLUMN main_phone_type VARCHAR DEFAULT 'phone'",
            # Workforce Analytics Policy goes per-company (Sep 19) - was a single
            # id='default' row; see the Python backfill below for splitting it.
            "ALTER TABLE monitoring_policy ADD COLUMN company_id VARCHAR DEFAULT ''",
            # Personal LinkedIn for the signature icon row (Sep 19) - was the
            # company's LinkedIn; a person's profile is theirs, not their employer's.
            "ALTER TABLE nexus_employees ADD COLUMN linkedin_url VARCHAR DEFAULT ''",
            # THIS employee's own country (Sep 19) - a company's registered
            # country doesn't always match where a given employee is; the
            # signature phone's dial code now comes from here instead.
            "ALTER TABLE nexus_employees ADD COLUMN country VARCHAR DEFAULT ''",
            # Personal signature logo override (Sep 19) - '' falls back to the
            # company's own logo_url.
            "ALTER TABLE nexus_employees ADD COLUMN signature_logo_url VARCHAR DEFAULT ''",
            # Remote flag replaces the per-person geofence (Neil, Sep 19). The
            # UPDATE carries everyone who HAD a personal location across as
            # remote - they were the people working away from a site, and without
            # it their next punch would be flagged off-site. It zeroes the radius
            # in the same statement, so it matches nothing on any later start.
            "ALTER TABLE nexus_employees ADD COLUMN work_remote INTEGER DEFAULT 0",
            "UPDATE nexus_employees SET work_remote = 1, geofence_radius_m = 0 WHERE geofence_radius_m > 0",
            # Optional assigned work site (Sep 25) - '' = any company site.
            "ALTER TABLE nexus_employees ADD COLUMN work_site_id TEXT DEFAULT ''",
            # Emoji reactions on tasks - see the matching Postgres migration below.
            "ALTER TABLE tasks ADD COLUMN reactions JSON DEFAULT '{}'",
            # Company Manager goes multi (Neil, Sep 22 call) - see the matching
            # Postgres migration below for the full reasoning.
            "ALTER TABLE hr_entities ADD COLUMN manager_emails JSON DEFAULT '[]'",
            "UPDATE hr_entities SET manager_emails = json_array(manager_email) "
            "WHERE manager_email IS NOT NULL AND manager_email != '' "
            "AND (manager_emails IS NULL OR manager_emails = '[]')",
            # Physical/mailing address split (Neil, Sep 22 call) - registered_address
            # stays put; physical_address is backfilled from it once so nothing typed
            # in there is lost, mailing_address starts blank (a genuinely new field).
            "ALTER TABLE hr_entities ADD COLUMN physical_address VARCHAR DEFAULT ''",
            "ALTER TABLE hr_entities ADD COLUMN mailing_address VARCHAR DEFAULT ''",
            "UPDATE hr_entities SET physical_address = registered_address "
            "WHERE (physical_address IS NULL OR physical_address = '') "
            "AND registered_address IS NOT NULL AND registered_address != ''",
            # Mandatory/optional/half-day holiday types (Neil, Sep 22 call) - see
            # the matching Postgres migration below for the full reasoning.
            "ALTER TABLE hr_company_holidays ADD COLUMN type VARCHAR DEFAULT 'mandatory'",
            # Policy ownership (Pranshu, Sep 22) - added after hr_holiday_policies
            # already shipped without it; see the matching Postgres migration below.
            "ALTER TABLE hr_holiday_policies ADD COLUMN company_id VARCHAR DEFAULT ''",
            # Due-date accountability (Neil, Sep 24) - see the matching Postgres
            # migration below.
            "ALTER TABLE tasks ADD COLUMN due_extension_count INTEGER DEFAULT 0",
            "ALTER TABLE tasks ADD COLUMN due_history JSON DEFAULT '[]'",
            "ALTER TABLE tasks ADD COLUMN due_agreement VARCHAR DEFAULT ''",
            "ALTER TABLE tasks ADD COLUMN due_proposal JSON",
            # Timesheet review + Nexus Sign (Sep 2026) - see the Postgres list.
            "ALTER TABLE hr_entities ADD COLUMN hr_contact_email VARCHAR DEFAULT ''",
            "ALTER TABLE hr_sign_requests ADD COLUMN link_kind VARCHAR DEFAULT ''",
            "ALTER TABLE hr_sign_requests ADD COLUMN link_id VARCHAR DEFAULT ''",
            # Global work-site library (Neil, Sep 25) - see the Postgres list.
            "INSERT OR IGNORE INTO hr_company_work_sites (id, company_id, site_id, created_by, created_at) "
            "SELECT company || ':' || id, company, id, created_by, created_at "
            "FROM hr_work_sites WHERE company IS NOT NULL AND company != ''",
            # Unshared changes to published shifts (Sep 28) - see the Postgres list.
            "ALTER TABLE scheduled_shifts ADD COLUMN pending_json TEXT DEFAULT ''",
            "ALTER TABLE scheduled_shifts ADD COLUMN pending_delete INTEGER DEFAULT 0",
            # Unpaid breaks in shifts (Sep 28) - see the Postgres list.
            "ALTER TABLE shifts ADD COLUMN break_min INTEGER DEFAULT 0",
            "ALTER TABLE scheduled_shifts ADD COLUMN break_min INTEGER DEFAULT 0",
            # Shift activities (Sep 29) - see the Postgres list.
            "ALTER TABLE scheduled_shifts ADD COLUMN activities_json TEXT DEFAULT ''",
            # Per-shift color (Sep 29) - see the Postgres list.
            "ALTER TABLE scheduled_shifts ADD COLUMN color TEXT DEFAULT ''",
            # Group schedulers (Sep 29) - see the Postgres list.
            "ALTER TABLE shift_groups ADD COLUMN scheduler_emails TEXT DEFAULT ''",
            # Teams switcher (Sep 30) - see the Postgres list.
            "ALTER TABLE shift_groups ADD COLUMN archived INTEGER DEFAULT 0",
            "ALTER TABLE shift_groups ADD COLUMN sort_order INTEGER DEFAULT 0",
            # Confidential time off (Neil, Sep 29) - see the Postgres list.
            "ALTER TABLE time_off_requests ADD COLUMN confidential INTEGER DEFAULT 0",
            # Several allowed work sites per person + manager-set punch sites
            # (Charmi, Sep 29) - see the Postgres list.
            "ALTER TABLE nexus_employees ADD COLUMN work_site_ids TEXT DEFAULT ''",
            "ALTER TABLE time_punches ADD COLUMN site_set_by TEXT DEFAULT ''",
            # Address-verified work sites (Sep 30) - see the Postgres list.
            "ALTER TABLE hr_work_sites ADD COLUMN address_verified_at TEXT DEFAULT ''",
            "ALTER TABLE hr_work_sites ADD COLUMN address_verified_by TEXT DEFAULT ''",
            # Work site from a Google Maps link (Sep 30) - see the Postgres list.
            "ALTER TABLE hr_work_sites ADD COLUMN location_source TEXT DEFAULT ''",
            "ALTER TABLE hr_work_sites ADD COLUMN map_link TEXT DEFAULT ''",
            # Accounting: when each person last opened the screen (Sep 30).
            "ALTER TABLE accounting_user_prefs ADD COLUMN last_opened_at TEXT DEFAULT ''",
            "ALTER TABLE accounting_user_prefs ADD COLUMN opens INTEGER DEFAULT 0",
            # Priority notifications (Sep 30) - see the Postgres list.
            "ALTER TABLE nexus_notifications ADD COLUMN priority INTEGER DEFAULT 0",
            # Ticket unread dot + resolution note (Sep 30) - see the Postgres list.
            "ALTER TABLE task_tickets ADD COLUMN requester_update_at TEXT DEFAULT ''",
            "ALTER TABLE task_tickets ADD COLUMN requester_seen_at TEXT DEFAULT ''",
            "ALTER TABLE task_tickets ADD COLUMN resolution_note TEXT DEFAULT ''",
            # Closed notifications (Oct 1) - see the Postgres list.
            "ALTER TABLE nexus_notifications ADD COLUMN closed_by VARCHAR DEFAULT ''",
            # Ticket raised on behalf of someone else (Oct 1) - see the Postgres list.
            "ALTER TABLE task_tickets ADD COLUMN created_by_email TEXT DEFAULT ''",
            # Ticket departments come from the global list (Oct 1) - see the Postgres list.
            "ALTER TABLE ticket_departments ADD COLUMN enabled BOOLEAN DEFAULT 1",
            # Shifts rebuild (Oct 2): a placed shift's team and zone - see the Postgres list.
            "ALTER TABLE scheduled_shifts ADD COLUMN group_id TEXT DEFAULT ''",
            "ALTER TABLE scheduled_shifts ADD COLUMN timezone TEXT DEFAULT ''",
            "CREATE INDEX IF NOT EXISTS ix_scheduled_shifts_group_id ON scheduled_shifts (group_id)",
            "CREATE INDEX IF NOT EXISTS ix_scheduled_shifts_email_date ON scheduled_shifts (employee_email, work_date)",
            # Time-tracking exemption moves to the role (Visesh, Oct 2) - see the Postgres list.
            "ALTER TABLE nexus_groups ADD COLUMN time_tracking_exempt INTEGER DEFAULT 0",
            # MRI rent roll Notes column + automatic customer link (Oct 6) - see the Postgres list.
            "ALTER TABLE leases ADD COLUMN team_note VARCHAR DEFAULT ''",
            "ALTER TABLE leases ADD COLUMN team_note_by VARCHAR DEFAULT ''",
            "ALTER TABLE leases ADD COLUMN team_note_at VARCHAR DEFAULT ''",
            "ALTER TABLE leases ADD COLUMN link_source VARCHAR DEFAULT ''",
            # Marketing > Google Business Profile performance sync (Oct 2026)
            "ALTER TABLE marketing_integration_tokens ADD COLUMN perf_synced_at VARCHAR DEFAULT ''",
            "ALTER TABLE marketing_integration_tokens ADD COLUMN perf_error VARCHAR DEFAULT ''",
            "ALTER TABLE marketing_gbp_locations ADD COLUMN photo_count INTEGER DEFAULT 0",
            "ALTER TABLE marketing_gbp_locations ADD COLUMN last_photo_at VARCHAR DEFAULT ''",
            "ALTER TABLE marketing_gbp_locations ADD COLUMN excluded BOOLEAN DEFAULT 0",
            # Property Tickets (Oct 6) - see the Postgres list.
            "ALTER TABLE task_tickets ADD COLUMN property_asset_id VARCHAR DEFAULT ''",
            "ALTER TABLE task_tickets ADD COLUMN property_name VARCHAR DEFAULT ''",
            "ALTER TABLE task_tickets ADD COLUMN batch_id VARCHAR DEFAULT ''",
            "ALTER TABLE task_tickets ADD COLUMN maintenance_vendor VARCHAR DEFAULT ''",
            "ALTER TABLE task_tickets ADD COLUMN maintenance_cost VARCHAR DEFAULT ''",
            "CREATE INDEX IF NOT EXISTS ix_task_tickets_property_asset_id ON task_tickets (property_asset_id)",
            "CREATE INDEX IF NOT EXISTS ix_task_tickets_batch_id ON task_tickets (batch_id)",
            # Property maintenance records + recurring services (Oct 6) - see the Postgres list.
            "ALTER TABLE task_tickets ADD COLUMN property_locked INTEGER DEFAULT 0",
            "ALTER TABLE task_tickets ADD COLUMN parent_ticket_id VARCHAR DEFAULT ''",
            "ALTER TABLE task_tickets ADD COLUMN service_id VARCHAR DEFAULT ''",
            "CREATE INDEX IF NOT EXISTS ix_task_tickets_parent_ticket_id ON task_tickets (parent_ticket_id)",
            "ALTER TABLE ticket_maintenance_records ADD COLUMN currency VARCHAR DEFAULT 'USD'",
            # BOD/EOD to a Teams channel (Oct 6) - see the Postgres list.
            "ALTER TABLE shift_groups ADD COLUMN teams_target VARCHAR DEFAULT 'chat'",
            "ALTER TABLE shift_groups ADD COLUMN teams_team_id VARCHAR DEFAULT ''",
            "ALTER TABLE shift_groups ADD COLUMN teams_team_name VARCHAR DEFAULT ''",
            "ALTER TABLE time_bod ADD COLUMN target_type VARCHAR DEFAULT 'chat'",
            # Ticket soft delete (Oct 6) - see the Postgres list.
            "ALTER TABLE task_tickets ADD COLUMN deleted_at VARCHAR DEFAULT ''",
            "ALTER TABLE task_tickets ADD COLUMN deleted_by VARCHAR DEFAULT ''",
            "CREATE INDEX IF NOT EXISTS ix_task_tickets_deleted_at ON task_tickets (deleted_at)",
            "ALTER TABLE pfs_affiliates ADD COLUMN roles JSON",   # PFS role per borrower (Neil, Oct 7)
            # Accounting > Loans (Oct 7) - see the Postgres list.
            "ALTER TABLE accounting_loan_settings ADD COLUMN loan_type VARCHAR DEFAULT ''",
            "ALTER TABLE accounting_loan_settings ADD COLUMN stress_excluded BOOLEAN DEFAULT 0",
            # MRI: one list of every income source (Oct 7) - see the Postgres list.
            "ALTER TABLE leases ADD COLUMN income_type VARCHAR DEFAULT 'lease'",
            # Job role -> Teams destination for BOD/EOD (Oct 7) - see the Postgres list.
            "ALTER TABLE nexus_groups ADD COLUMN bod_target VARCHAR DEFAULT 'chat'",
            "ALTER TABLE nexus_groups ADD COLUMN bod_chat_id VARCHAR DEFAULT ''",
            "ALTER TABLE nexus_groups ADD COLUMN bod_chat_name VARCHAR DEFAULT ''",
            "ALTER TABLE nexus_groups ADD COLUMN bod_team_id VARCHAR DEFAULT ''",
            "ALTER TABLE nexus_groups ADD COLUMN bod_team_name VARCHAR DEFAULT ''",
            # Microsoft 365 contact info two-way (Oct 7) - see the Postgres list.
            "ALTER TABLE nexus_employees ADD COLUMN office_phone VARCHAR DEFAULT ''",
            "ALTER TABLE nexus_employees ADD COLUMN other_phones JSON",   # person_phones.py (12/24/2026)
            "ALTER TABLE nexus_employees ADD COLUMN street_address VARCHAR DEFAULT ''",
            "ALTER TABLE nexus_employees ADD COLUMN city VARCHAR DEFAULT ''",
            "ALTER TABLE nexus_employees ADD COLUMN state VARCHAR DEFAULT ''",
            "ALTER TABLE nexus_employees ADD COLUMN postal_code VARCHAR DEFAULT ''",
            "ALTER TABLE nexus_employees ADD COLUMN m365_sync JSON",
            # Hiring intake (Neil, Oct 8): the job role a candidate applies for. models.HrCandidate.role_id.
            "ALTER TABLE hr_candidates ADD COLUMN role_id VARCHAR DEFAULT ''",
            # Interview scheduling (Neil, Oct 8): who the interview is with. models.HrInterview.
            "ALTER TABLE hr_interviews ADD COLUMN interviewer_emails JSON",
            # Questionnaire tied to the role (Neil, Oct 8), plus the General fallback. models.HrInterviewTemplate.
            "ALTER TABLE hr_interview_templates ADD COLUMN role_ids JSON",
            "ALTER TABLE hr_interview_templates ADD COLUMN is_general BOOLEAN DEFAULT 0",
            # End Interview merges everything (Neil, Oct 8): transcript retries, fill, score. models.HrInterview.followup_*.
            "ALTER TABLE hr_interviews ADD COLUMN followup_status VARCHAR DEFAULT ''",
            "ALTER TABLE hr_interviews ADD COLUMN followup_attempts INTEGER DEFAULT 0",
            "ALTER TABLE hr_interviews ADD COLUMN followup_next_at VARCHAR DEFAULT ''",
            "ALTER TABLE hr_interviews ADD COLUMN followup_note VARCHAR DEFAULT ''",
            # Offboarding scheduled for the last day (Pranshu, Oct 8). models.HrLifeEvent.apply_status.
            "ALTER TABLE hr_life_events ADD COLUMN apply_status VARCHAR DEFAULT ''",
            # Interview recording + transcript files (Pranshu, Oct 8). models.HrInterview.
            "ALTER TABLE hr_interviews ADD COLUMN online_meeting_id VARCHAR DEFAULT ''",
            "ALTER TABLE hr_interviews ADD COLUMN auto_record VARCHAR DEFAULT ''",
            "ALTER TABLE hr_interviews ADD COLUMN recording_status VARCHAR DEFAULT ''",
            "ALTER TABLE hr_interviews ADD COLUMN recording_attempts INTEGER DEFAULT 0",
            "ALTER TABLE hr_interviews ADD COLUMN recording_next_at VARCHAR DEFAULT ''",
            "ALTER TABLE hr_interviews ADD COLUMN recording_note VARCHAR DEFAULT ''",
            "ALTER TABLE hr_interviews ADD COLUMN recording_path VARCHAR DEFAULT ''",
            "ALTER TABLE hr_interviews ADD COLUMN recording_size INTEGER DEFAULT 0",
            "ALTER TABLE hr_interviews ADD COLUMN transcript_path VARCHAR DEFAULT ''",
            # A packet per job role (Pranshu, Oct 8). models.HrPacketSetting.role_ids.
            "ALTER TABLE hr_packet_settings ADD COLUMN role_ids JSON DEFAULT '[]'",
            # The employee's own timecard note (Neil, Oct 12). models.TimecardNote.
            "ALTER TABLE timecard_notes ADD COLUMN employee_note VARCHAR DEFAULT ''",
            "ALTER TABLE timecard_notes ADD COLUMN employee_note_at VARCHAR DEFAULT ''",
            # Where a job role came from (Neil, Oct 12). models.NexusGroup.created_from.
            "ALTER TABLE nexus_groups ADD COLUMN created_from VARCHAR DEFAULT ''",
            # Backup Manager (Neil, Oct 13). models.NexusEmployee.backup_manager_email.
            "ALTER TABLE nexus_employees ADD COLUMN backup_manager_email VARCHAR DEFAULT ''",
            # The Type on an employee's punch request (Oct 13). models.PunchRequest.category.
            "ALTER TABLE punch_requests ADD COLUMN category VARCHAR DEFAULT ''",
            # The weekly New Feature bar's dismissal (Oct 12). models.ChangelogSeen.banner_seen_at.
            "ALTER TABLE changelog_seen ADD COLUMN banner_seen_at VARCHAR DEFAULT ''",
            # A custom field required per project (Oct 13). models.TaskCustomField.required_project_ids.
            "ALTER TABLE task_custom_fields ADD COLUMN required_project_ids JSON DEFAULT '[]'",
            # Hand-ordered subtasks (Oct 13). models.Task.subtask_order.
            "ALTER TABLE tasks ADD COLUMN subtask_order VARCHAR DEFAULT ''",
            # A project's time tracking on/off (Oct 13). models.TaskProject.time_tracking.
            "ALTER TABLE task_projects ADD COLUMN time_tracking VARCHAR DEFAULT ''",
            # Sections made for the Custom grouping (Oct 13). models.TaskSection.custom.
            "ALTER TABLE task_sections ADD COLUMN custom BOOLEAN DEFAULT 0",
            # Indexes the hot reads were missing (Oct 13) - see the Postgres list.
            'CREATE INDEX IF NOT EXISTS ix_audit_logs_timestamp ON audit_logs ("timestamp")',
            "CREATE INDEX IF NOT EXISTS ix_audit_logs_resource_type ON audit_logs (resource_type)",
            "CREATE INDEX IF NOT EXISTS ix_nexus_employees_work_email ON nexus_employees (work_email)",
            "CREATE INDEX IF NOT EXISTS ix_hr_sign_parties_token ON hr_sign_parties (token)",
            "CREATE INDEX IF NOT EXISTS ix_time_punches_local_date ON time_punches (local_date)",
            # Market engine (Oct 13). models.OpsCompetitor: map position, the
            # rates page and how its last read went.
            "ALTER TABLE ops_competitors ADD COLUMN lat FLOAT",
            "ALTER TABLE ops_competitors ADD COLUMN lng FLOAT",
            "ALTER TABLE ops_competitors ADD COLUMN osm_id VARCHAR DEFAULT ''",
            "ALTER TABLE ops_competitors ADD COLUMN rates_url VARCHAR DEFAULT ''",
            "ALTER TABLE ops_competitors ADD COLUMN last_checked_at VARCHAR DEFAULT ''",
            "ALTER TABLE ops_competitors ADD COLUMN last_status VARCHAR DEFAULT ''",
            "ALTER TABLE ops_competitors ADD COLUMN last_detail VARCHAR DEFAULT ''",
            "ALTER TABLE ops_competitors ADD COLUMN watch BOOLEAN DEFAULT 1",
            # Weather Call (Oct 2026): a group's work site, deciders and switch. models.ShiftGroup.
            "ALTER TABLE shift_groups ADD COLUMN work_site_id VARCHAR DEFAULT ''",
            "ALTER TABLE shift_groups ADD COLUMN weather_decider_emails TEXT DEFAULT ''",
            "ALTER TABLE shift_groups ADD COLUMN weather_alerts INTEGER DEFAULT 1",
            # Weather Call (Oct 2026): what a weather call did to a placed shift. models.ScheduledShift.
            "ALTER TABLE scheduled_shifts ADD COLUMN weather_status VARCHAR DEFAULT ''",
            "ALTER TABLE scheduled_shifts ADD COLUMN weather_decision_id VARCHAR DEFAULT ''",
            "ALTER TABLE scheduled_shifts ADD COLUMN original_start_hhmm VARCHAR DEFAULT ''",
            "ALTER TABLE scheduled_shifts ADD COLUMN original_end_hhmm VARCHAR DEFAULT ''",
            "ALTER TABLE scheduled_shifts ADD COLUMN original_label VARCHAR DEFAULT ''",
            "ALTER TABLE scheduled_shifts ADD COLUMN original_work_date VARCHAR DEFAULT ''",
            # Automation engine (Oct 2026). models.TaskAutomationRule conditions + run counters.
            "ALTER TABLE task_automation_rules ADD COLUMN conditions JSON DEFAULT '[]'",
            "ALTER TABLE task_automation_rules ADD COLUMN run_count INTEGER DEFAULT 0",
            "ALTER TABLE task_automation_rules ADD COLUMN last_run_at VARCHAR DEFAULT ''",
            # Checklists (Oct 2026). models.Task.checklist_total / checklist_done.
            "ALTER TABLE tasks ADD COLUMN checklist_total INTEGER DEFAULT 0",
            "ALTER TABLE tasks ADD COLUMN checklist_done INTEGER DEFAULT 0",
            # Comment threads, reactions, assigned comments (Oct 2026). models.TaskComment.
            "ALTER TABLE task_comments ADD COLUMN parent_id VARCHAR DEFAULT ''",
            "ALTER TABLE task_comments ADD COLUMN reactions JSON DEFAULT '{}'",
            "ALTER TABLE task_comments ADD COLUMN assignee_email VARCHAR DEFAULT ''",
            "ALTER TABLE task_comments ADD COLUMN resolved_at VARCHAR DEFAULT ''",
            "ALTER TABLE task_comments ADD COLUMN resolved_by VARCHAR DEFAULT ''",
            # index=True on the model only applies at create_all; existing tables need it here.
            "CREATE INDEX IF NOT EXISTS ix_task_comments_parent_id ON task_comments (parent_id)",
            # Project default view + shared dashboard charts (Oct 2026). models.TaskProject.
            "ALTER TABLE task_projects ADD COLUMN default_view JSON",
            "ALTER TABLE task_projects ADD COLUMN shared_charts JSON DEFAULT '[]'",
            # Project icon (Oct 15 2026). models.TaskProject.icon.
            "ALTER TABLE task_projects ADD COLUMN icon VARCHAR DEFAULT ''",
            # Time entries (Oct 2026). models.Task.time_entry_count.
            "ALTER TABLE tasks ADD COLUMN time_entry_count INTEGER DEFAULT 0",
            "CREATE UNIQUE INDEX IF NOT EXISTS ux_task_time_running ON task_time_entries (person_email) WHERE ended_at = ''",
            # Pay-printing envelopes need Pay & Benefits to download (Oct 14). models.HrSignRequest.prints_pay.
            "ALTER TABLE hr_sign_requests ADD COLUMN prints_pay INTEGER DEFAULT 0",
            # Where the sealed copy was filed in Egnyte (Oct 31 2026). models.HrSignRequest.egnyte_filed_path.
            "ALTER TABLE hr_sign_requests ADD COLUMN egnyte_filed_path VARCHAR DEFAULT ''",
            # Template Publish (Oct 14). models.DocTemplate.published_*.
            "ALTER TABLE doc_templates ADD COLUMN published_version INTEGER DEFAULT 0",
            "ALTER TABLE doc_templates ADD COLUMN published_meta JSON DEFAULT '{}'",
            "ALTER TABLE doc_templates ADD COLUMN published_by VARCHAR DEFAULT ''",
            "ALTER TABLE doc_templates ADD COLUMN published_at VARCHAR DEFAULT ''",
            # HR packets built from Documents (Oct 14). models.HrPacketSetting / HrEntity.signatory_email.
            "ALTER TABLE hr_packet_settings ADD COLUMN name VARCHAR DEFAULT ''",
            "ALTER TABLE hr_packet_settings ADD COLUMN engine VARCHAR DEFAULT 'pdf'",
            "ALTER TABLE hr_packet_settings ADD COLUMN doc_template_ids JSON DEFAULT '[]'",
            "ALTER TABLE hr_packet_settings ADD COLUMN flow JSON DEFAULT '[]'",
            "ALTER TABLE hr_packet_settings ADD COLUMN verify_role VARCHAR DEFAULT 'hr'",
            "ALTER TABLE hr_packet_settings ADD COLUMN verify_distinct INTEGER DEFAULT 0",
            "ALTER TABLE hr_packet_settings ADD COLUMN letterhead_id VARCHAR DEFAULT ''",
            "ALTER TABLE hr_packet_settings ADD COLUMN pay_mode VARCHAR DEFAULT ''",
            "ALTER TABLE hr_entities ADD COLUMN signatory_email VARCHAR DEFAULT ''",
            # HR packets: review, verify, send (Oct 14). models.HrLifeEvent / Document.
            "ALTER TABLE hr_life_events ADD COLUMN documents JSON DEFAULT '[]'",
            "ALTER TABLE hr_life_events ADD COLUMN pay_values JSON DEFAULT '{}'",
            "ALTER TABLE hr_life_events ADD COLUMN intake JSON DEFAULT '{}'",
            "ALTER TABLE hr_life_events ADD COLUMN verified_by VARCHAR DEFAULT ''",
            "ALTER TABLE hr_life_events ADD COLUMN verified_at VARCHAR DEFAULT ''",
            "ALTER TABLE documents ADD COLUMN life_event_id VARCHAR DEFAULT ''",
            "ALTER TABLE documents ADD COLUMN candidate_id VARCHAR DEFAULT ''",
            "CREATE INDEX IF NOT EXISTS ix_documents_life_event_id ON documents (life_event_id)",
            # The candidate's details link (Oct 14). models.HrLifeEvent.intake_*.
            "ALTER TABLE hr_life_events ADD COLUMN intake_token_hash VARCHAR DEFAULT ''",
            "ALTER TABLE hr_life_events ADD COLUMN intake_expires_on VARCHAR DEFAULT ''",
            "ALTER TABLE hr_life_events ADD COLUMN intake_sent_at VARCHAR DEFAULT ''",
            "ALTER TABLE hr_life_events ADD COLUMN intake_submitted_at VARCHAR DEFAULT ''",
            "CREATE INDEX IF NOT EXISTS ix_hr_life_events_intake_token_hash ON hr_life_events (intake_token_hash)",
            # Packet Details Form + Signs Once (Oct 14). models.HrPacketSetting.
            "ALTER TABLE hr_packet_settings ADD COLUMN details_form JSON DEFAULT '[]'",
            "ALTER TABLE hr_packet_settings ADD COLUMN saved_signatures JSON DEFAULT '[]'",
            # Offer letters and packets picked by where the person works (Oct 14).
            "ALTER TABLE hr_packet_settings ADD COLUMN country VARCHAR DEFAULT ''",
            # Packets assembled from building blocks: a team's / role's documents (Oct 14).
            "ALTER TABLE hr_packet_settings ADD COLUMN extra_docs JSON DEFAULT '[]'",
            # Tasks from tickets (Oct 14 2026). models.Task.source_ticket_id.
            "ALTER TABLE tasks ADD COLUMN source_ticket_id VARCHAR DEFAULT ''",
            "CREATE INDEX IF NOT EXISTS ix_tasks_source_ticket_id ON tasks (source_ticket_id)",
            # Save as Template (Oct 14 2026). models.TaskTemplate.
            "ALTER TABLE task_templates ADD COLUMN subtasks JSON DEFAULT '[]'",
            "ALTER TABLE task_templates ADD COLUMN checklist JSON DEFAULT '[]'",
            "ALTER TABLE task_templates ADD COLUMN source_task_id VARCHAR DEFAULT ''",
            "ALTER TABLE task_templates ADD COLUMN created_by VARCHAR DEFAULT ''",
            # PFS guarantor dropdown order (Neil, Oct 14). models.PfsProfile.sort_order.
            "ALTER TABLE pfs_profiles ADD COLUMN sort_order INTEGER DEFAULT 0",
            # MRE frequency period, variance and vendor details (Oct 14). models.RecurringExpense.
            "ALTER TABLE recurring_expenses ADD COLUMN frequency_months INTEGER DEFAULT 0",
            "ALTER TABLE recurring_expenses ADD COLUMN variance_pct INTEGER DEFAULT 0",
            "ALTER TABLE recurring_expenses ADD COLUMN account_number VARCHAR DEFAULT ''",
            "ALTER TABLE recurring_expenses ADD COLUMN account_details VARCHAR DEFAULT ''",
            "ALTER TABLE recurring_expenses ADD COLUMN contact_info VARCHAR DEFAULT ''",
            # Flux review status (Charmi, Oct 15). models.AccountingFluxNote.closed_*.
            "ALTER TABLE accounting_flux_notes ADD COLUMN closed INTEGER DEFAULT 0",
            "ALTER TABLE accounting_flux_notes ADD COLUMN closed_by VARCHAR DEFAULT ''",
            "ALTER TABLE accounting_flux_notes ADD COLUMN closed_at VARCHAR DEFAULT ''",
            # Add Time batches (Oct 14) - see the Postgres list.
            "ALTER TABLE time_punches ADD COLUMN batch_id TEXT DEFAULT ''",
            "CREATE INDEX IF NOT EXISTS ix_time_punches_batch_id ON time_punches (batch_id)",
            # MRI Lease Term is a pick, not text (Charmi + Neil, Oct 15) - see the Postgres list.
            "ALTER TABLE leases ADD COLUMN term_type VARCHAR DEFAULT ''",
            "ALTER TABLE leases ADD COLUMN term_months INTEGER",
            # Shifts Phase 0 (Oct 14): shift types and groups per company. models.Shift / ShiftGroup.
            "ALTER TABLE shifts ADD COLUMN company_id VARCHAR DEFAULT ''",
            "ALTER TABLE shift_groups ADD COLUMN company_id VARCHAR DEFAULT ''",
            # Shifts Phase 3a (Oct 14): Outlook calendar opt-out and the subscribe-link salt. models.NexusPersonPref.
            "ALTER TABLE nexus_person_prefs ADD COLUMN shift_calendar INTEGER DEFAULT 1",
            "ALTER TABLE nexus_person_prefs ADD COLUMN ical_salt VARCHAR DEFAULT ''",
            # Profile > Date Format (Oct 20). models.NexusPersonPref.
            "ALTER TABLE nexus_person_prefs ADD COLUMN date_format VARCHAR DEFAULT ''",
            # Shifts Phase 3a review (Oct 15): failed sync tries per queued row. models.ShiftCalendarEvent.
            "ALTER TABLE shift_calendar_events ADD COLUMN attempts INTEGER DEFAULT 0",
            # Hiring board (Neil, Oct 14): expected interview date, rejected -> inactive.
            "ALTER TABLE hr_candidates ADD COLUMN expected_interview_on VARCHAR DEFAULT ''",
            "ALTER TABLE hr_candidates ADD COLUMN rejected_at VARCHAR DEFAULT ''",
            "ALTER TABLE hr_candidates ADD COLUMN inactive_at VARCHAR DEFAULT ''",
            # One notes timeline per candidate (Oct 14): plain notes in hr_stage_events.
            "ALTER TABLE hr_stage_events ADD COLUMN kind VARCHAR DEFAULT ''",
            # The screening task per candidate (Oct 14). models.HrCandidate.screen_task_id.
            "ALTER TABLE hr_candidates ADD COLUMN screen_task_id VARCHAR DEFAULT ''",
            # Overdue ticket reminders (Oct 15 2026). models.TaskTicket.overdue_reminder.
            "ALTER TABLE task_tickets ADD COLUMN overdue_reminder JSON DEFAULT '{}'",
            # What's New replies, mentions and "since your last visit" (Oct 16 2026).
            "ALTER TABLE task_changelog_comments ADD COLUMN parent_id VARCHAR DEFAULT ''",
            "ALTER TABLE task_changelog_comments ADD COLUMN mentions JSON DEFAULT '[]'",
            "ALTER TABLE changelog_seen ADD COLUMN prev_seen_at VARCHAR DEFAULT ''",
            # What's New: request statuses and tour completions (Oct 18 2026).
            "ALTER TABLE changelog_feedback ADD COLUMN status VARCHAR DEFAULT ''",
            "ALTER TABLE changelog_feedback ADD COLUMN status_note TEXT DEFAULT ''",
            "ALTER TABLE changelog_feedback ADD COLUMN status_by VARCHAR DEFAULT ''",
            "ALTER TABLE changelog_feedback ADD COLUMN status_at VARCHAR DEFAULT ''",
            "ALTER TABLE changelog_feedback ADD COLUMN shipped_entry_id VARCHAR DEFAULT ''",
            "ALTER TABLE changelog_feedback ADD COLUMN notified_status VARCHAR DEFAULT ''",
            "ALTER TABLE changelog_feedback ADD COLUMN module VARCHAR DEFAULT ''",
            "ALTER TABLE changelog_entry_views ADD COLUMN tour_done_at VARCHAR DEFAULT ''",
            # Ticket email retries resend the first render (Oct 18 2026). models.TicketEmailLog.
            "ALTER TABLE ticket_email_log ADD COLUMN actor_email VARCHAR DEFAULT ''",
            "ALTER TABLE ticket_email_log ADD COLUMN html TEXT DEFAULT ''",
            # Honest SLA (Oct 2026, ticket_sla.py). models.TaskTicket.
            "ALTER TABLE task_tickets ADD COLUMN sla_due_at VARCHAR DEFAULT ''",
            "ALTER TABLE task_tickets ADD COLUMN first_response_due_at VARCHAR DEFAULT ''",
            "ALTER TABLE task_tickets ADD COLUMN first_response_at VARCHAR DEFAULT ''",
            "ALTER TABLE task_tickets ADD COLUMN sla_paused_at VARCHAR DEFAULT ''",
            "ALTER TABLE task_tickets ADD COLUMN sla_paused_min INTEGER DEFAULT 0",
            "ALTER TABLE task_tickets ADD COLUMN sla_fr_alerted_at VARCHAR DEFAULT ''",
            "ALTER TABLE task_tickets ADD COLUMN sla_res_alerted_at VARCHAR DEFAULT ''",
            # Ticket default assignee per department (Oct 2026, ticket_auto_assign.py). models.TicketDepartment.
            "ALTER TABLE ticket_departments ADD COLUMN default_assignee_email VARCHAR DEFAULT ''",
            # A decided punch-fix request cleared from the employee's list (Oct 19). models.PunchRequest.
            "ALTER TABLE punch_requests ADD COLUMN employee_dismissed_at VARCHAR DEFAULT ''",
            # Leave balances (Oct 19 2026, leave_balances.py). models.NexusEmployee.leave_policy.
            "ALTER TABLE nexus_employees ADD COLUMN leave_policy VARCHAR DEFAULT ''",
            # StorTrack into Market Rates (Oct 2026, ops_stortrack.py). models.OpsCompetitor / OpsCompetitorRate.
            "ALTER TABLE ops_competitors ADD COLUMN stortrack_key VARCHAR DEFAULT ''",
            "CREATE INDEX IF NOT EXISTS ix_ops_competitors_stortrack_key ON ops_competitors (stortrack_key)",
            "ALTER TABLE ops_competitor_rates ADD COLUMN online_cents INTEGER",
            "ALTER TABLE ops_competitor_rates ADD COLUMN promo_cents INTEGER",
            "ALTER TABLE ops_competitor_rates ADD COLUMN climate BOOLEAN",
            "ALTER TABLE ops_competitor_rates ADD COLUMN drive_up BOOLEAN",
            "ALTER TABLE ops_competitor_rates ADD COLUMN elevator BOOLEAN",
            "ALTER TABLE ops_competitor_rates ADD COLUMN space_type VARCHAR DEFAULT ''",
            # Ticket -> property unit (Ops review, Oct 20) - see the Postgres list.
            "ALTER TABLE task_tickets ADD COLUMN property_unit VARCHAR DEFAULT ''",
            # Email to ticket (Oct 2026, ticket_inbound.py): how a ticket arrived. models.TaskTicket.
            "ALTER TABLE task_tickets ADD COLUMN source VARCHAR DEFAULT ''",
            # Inbound mail: what Exchange said about the sender (mail_inbound.auth_verdict).
            "ALTER TABLE task_inbound_email ADD COLUMN auth_summary VARCHAR DEFAULT ''",
            "ALTER TABLE ticket_inbound_email ADD COLUMN auth_summary VARCHAR DEFAULT ''",
            # Weekly Ticket Report opt-out (Oct 2026, ticket_reports.py). models.NexusPersonPref.
            "ALTER TABLE nexus_person_prefs ADD COLUMN ticket_weekly_report INTEGER",
            # Unified audit log (Oct 20 2026) - see the Postgres list. models.AuditLog.
            "ALTER TABLE audit_logs ADD COLUMN request_id VARCHAR DEFAULT ''",
            "ALTER TABLE audit_logs ADD COLUMN module VARCHAR DEFAULT ''",
            "ALTER TABLE audit_logs ADD COLUMN kind VARCHAR DEFAULT ''",
            "ALTER TABLE audit_logs ADD COLUMN acting_as VARCHAR DEFAULT ''",
            "CREATE INDEX IF NOT EXISTS ix_audit_logs_request_id ON audit_logs (request_id)",
            'CREATE INDEX IF NOT EXISTS ix_audit_logs_ts_id ON audit_logs ("timestamp", id)',
            'CREATE INDEX IF NOT EXISTS ix_audit_logs_module_ts ON audit_logs (module, "timestamp")',
            'CREATE INDEX IF NOT EXISTS ix_audit_logs_user_ts ON audit_logs (user_email, "timestamp")',
            'CREATE INDEX IF NOT EXISTS ix_audit_logs_rtype_ts ON audit_logs (resource_type, "timestamp")',
            # Mark an Issue on the Map (Oct 20 2026) - models.SiteModelMarkup, ticket_map_spot.py.
            "ALTER TABLE site_model_markups ADD COLUMN radius FLOAT DEFAULT 0",
            "ALTER TABLE site_model_markups ADD COLUMN outline TEXT DEFAULT ''",
            "ALTER TABLE site_model_markups ADD COLUMN lat FLOAT",
            "ALTER TABLE site_model_markups ADD COLUMN lng FLOAT",
            "ALTER TABLE site_model_markups ADD COLUMN place VARCHAR DEFAULT ''",
            "ALTER TABLE site_model_markups ADD COLUMN updated_at VARCHAR DEFAULT ''",
            # Links departments (Neil, Oct 21 2026): "Storage" is "Operations" -
            # the picker row, every link tagged with it (the JSON list and the
            # legacy singular column), Personal Links and saved Link View
            # filters - plus Human Resources and Marketing as departments.
            # Idempotent: each statement finds nothing to do once applied.
            # Postgres twin at the end of the list below - keep in step.
            "UPDATE external_link_taxonomy SET name = 'Operations' WHERE kind = 'department' AND lower(name) = 'storage' AND NOT EXISTS (SELECT 1 FROM external_link_taxonomy t2 WHERE t2.kind = 'department' AND lower(t2.name) = 'operations')",
            "DELETE FROM external_link_taxonomy WHERE kind = 'department' AND lower(name) = 'storage'",
            "INSERT INTO external_link_taxonomy (id,kind,name,sort_order,created_at) SELECT 'dept-human-resources','department','Human Resources',5,'' WHERE NOT EXISTS (SELECT 1 FROM external_link_taxonomy WHERE kind='department' AND lower(name)='human resources')",
            "INSERT INTO external_link_taxonomy (id,kind,name,sort_order,created_at) SELECT 'dept-marketing','department','Marketing',6,'' WHERE NOT EXISTS (SELECT 1 FROM external_link_taxonomy WHERE kind='department' AND lower(name)='marketing')",
            "UPDATE external_links SET departments = (SELECT json_group_array(DISTINCT CASE WHEN lower(value) = 'storage' THEN 'Operations' ELSE value END) FROM json_each(external_links.departments)) WHERE EXISTS (SELECT 1 FROM json_each(external_links.departments) WHERE lower(value) = 'storage')",
            "UPDATE external_links SET department = 'Operations' WHERE lower(department) = 'storage'",
            "UPDATE personal_links SET department = 'Operations' WHERE lower(department) = 'storage'",
            "UPDATE link_layout_views SET layout = json_set(layout, '$.filters.department', 'Operations') WHERE lower(json_extract(layout, '$.filters.department')) = 'storage'",
            # Tasks Home > Updates: when the card was last looked at. models.NexusPersonPref.
            "ALTER TABLE nexus_person_prefs ADD COLUMN updates_seen_at VARCHAR DEFAULT ''",
            # CMA (Miranda, Oct 21 2026, ops_cma.py) - see the Postgres list. models.OpsCompetitor / OpsCompetitorRate.
            "ALTER TABLE ops_competitors ADD COLUMN closed BOOLEAN DEFAULT 0",
            "ALTER TABLE ops_competitors ADD COLUMN closed_note VARCHAR DEFAULT ''",
            "ALTER TABLE ops_competitors ADD COLUMN price_source VARCHAR DEFAULT ''",
            "ALTER TABLE ops_competitors ADD COLUMN phone VARCHAR DEFAULT ''",
            "ALTER TABLE ops_competitors ADD COLUMN property_type VARCHAR DEFAULT ''",
            "ALTER TABLE ops_competitor_rates ADD COLUMN survey_id VARCHAR DEFAULT ''",
            "ALTER TABLE ops_competitor_rates ADD COLUMN their_size VARCHAR DEFAULT ''",
            "ALTER TABLE ops_competitor_rates ADD COLUMN matched_unit_type VARCHAR DEFAULT ''",
            "ALTER TABLE ops_competitor_rates ADD COLUMN size_note VARCHAR DEFAULT ''",
            "ALTER TABLE ops_competitor_rates ADD COLUMN locked_until VARCHAR DEFAULT ''",
            "ALTER TABLE ops_competitor_rates ADD COLUMN override_reason VARCHAR DEFAULT ''",
            "CREATE INDEX IF NOT EXISTS ix_ops_competitor_rates_survey_id ON ops_competitor_rates (survey_id)",
            # Hiring Decision step (Neil, Oct 19, hiring_decision.py). models.HrCandidate.
            "ALTER TABLE hr_candidates ADD COLUMN decision_task_id VARCHAR DEFAULT ''",
            "ALTER TABLE hr_candidates ADD COLUMN decision VARCHAR DEFAULT ''",
            "ALTER TABLE hr_candidates ADD COLUMN decision_by VARCHAR DEFAULT ''",
            "ALTER TABLE hr_candidates ADD COLUMN decision_at VARCHAR DEFAULT ''",
            "ALTER TABLE hr_candidates ADD COLUMN decision_note VARCHAR DEFAULT ''",
            # Checklists by role, and a task per owner (Neil, Oct 19). models.HrChecklistTemplate / HrChecklistItem.
            "ALTER TABLE hr_checklist_templates ADD COLUMN role_id VARCHAR DEFAULT ''",
            "ALTER TABLE hr_checklist_items ADD COLUMN task_id VARCHAR DEFAULT ''",
            # Payroll / Finance -> Accounting, Equipment -> IT (Neil, Oct 19).
            "UPDATE hr_checklist_items SET owner_role = 'accounting' WHERE owner_role IN ('payroll', 'finance')",
            "UPDATE hr_checklist_items SET owner_role = 'it' WHERE owner_role = 'equipment'",
            # Several owners per step, and step comments (Pranshu, Oct 20). models.HrChecklistItem.
            "ALTER TABLE hr_checklist_items ADD COLUMN owner_emails VARCHAR DEFAULT ''",
            "ALTER TABLE hr_checklist_items ADD COLUMN comments JSON DEFAULT '[]'",
            # AMA questions keep the line's Department / Vendor / Custom (Priyanka, Oct 22). models.AccountingAmaThread.
            "ALTER TABLE accounting_ama_threads ADD COLUMN department VARCHAR DEFAULT ''",
            "ALTER TABLE accounting_ama_threads ADD COLUMN vendor VARCHAR DEFAULT ''",
            "ALTER TABLE accounting_ama_threads ADD COLUMN custom VARCHAR DEFAULT ''",
            # MRI / MRE feedback (Oct 22): MRI frequency, MRE Egnyte folder, Possibly Ended flags. models.Lease / RecurringExpense.
            "ALTER TABLE leases ADD COLUMN frequency VARCHAR DEFAULT ''",
            "ALTER TABLE leases ADD COLUMN frequency_months INTEGER DEFAULT 0",
            "ALTER TABLE leases ADD COLUMN stale_since VARCHAR DEFAULT ''",
            "ALTER TABLE leases ADD COLUMN stale_last_paid VARCHAR DEFAULT ''",
            "ALTER TABLE leases ADD COLUMN stale_task_id VARCHAR DEFAULT ''",
            "ALTER TABLE recurring_expenses ADD COLUMN egnyte_folder VARCHAR DEFAULT ''",
            "ALTER TABLE recurring_expenses ADD COLUMN stale_since VARCHAR DEFAULT ''",
            "ALTER TABLE recurring_expenses ADD COLUMN stale_last_paid VARCHAR DEFAULT ''",
            "ALTER TABLE recurring_expenses ADD COLUMN stale_task_id VARCHAR DEFAULT ''",
            # Accounting > Loans (Charmi, Oct 22) - see the Postgres list.
            "ALTER TABLE accounting_loan_settings ADD COLUMN loan_number VARCHAR DEFAULT ''",
            "ALTER TABLE accounting_loan_settings ADD COLUMN vendor_id VARCHAR DEFAULT ''",
            "ALTER TABLE accounting_loan_settings ADD COLUMN vendor_name VARCHAR DEFAULT ''",
            # Contractor invoices (Oct 21): the company's payer emails. models.HrEntity.
            "ALTER TABLE hr_entities ADD COLUMN invoice_recipients JSON DEFAULT '[]'",
            # Tasks company walls (Oct 21 2026) - see the Postgres list.
            "ALTER TABLE task_projects ADD COLUMN company_id VARCHAR DEFAULT ''",
            "ALTER TABLE task_portfolios ADD COLUMN company_id VARCHAR DEFAULT ''",
            "ALTER TABLE task_teams ADD COLUMN company_id VARCHAR DEFAULT ''",
            "ALTER TABLE task_custom_statuses ADD COLUMN company_id VARCHAR DEFAULT ''",
            "ALTER TABLE task_automation_rules ADD COLUMN company_id VARCHAR DEFAULT ''",
            "ALTER TABLE task_templates ADD COLUMN company_id VARCHAR DEFAULT ''",
            "ALTER TABLE task_intake_forms ADD COLUMN company_id VARCHAR DEFAULT ''",
            "ALTER TABLE task_custom_fields ADD COLUMN company_id VARCHAR DEFAULT ''",
            # Follow a project (Oct 22 2026) - see the Postgres list.
            "ALTER TABLE task_projects ADD COLUMN follower_emails JSON DEFAULT '[]'",
            # Task file versions + Egnyte links (Oct 22 2026). See TaskAttachment.
            "ALTER TABLE task_attachments ADD COLUMN version_group VARCHAR DEFAULT ''",
            "ALTER TABLE task_attachments ADD COLUMN version INTEGER DEFAULT 1",
            "ALTER TABLE task_attachments ADD COLUMN egnyte_path VARCHAR DEFAULT ''",
            "ALTER TABLE task_attachments ADD COLUMN egnyte_kind VARCHAR DEFAULT ''",
            # HR checklist tasks (Oct 22 2026) - see the Postgres list.
            "ALTER TABLE tasks ADD COLUMN hr_checklist BOOLEAN DEFAULT 0",
            "UPDATE tasks SET hr_checklist = 1 WHERE COALESCE(hr_checklist, 0) = 0 AND ("
            "id IN (SELECT task_id FROM hr_checklist_items WHERE COALESCE(task_id, '') != '') OR "
            "id IN (SELECT parent_task_id FROM tasks WHERE id IN "
            "(SELECT task_id FROM hr_checklist_items WHERE COALESCE(task_id, '') != '')))",
            # Field history (Neil, Oct 22 2026) - see the Postgres list.
            "ALTER TABLE task_activity ADD COLUMN field_change JSON",
            # Formula columns (Oct 22 2026) - see the Postgres list.
            "ALTER TABLE task_custom_fields ADD COLUMN formula TEXT DEFAULT ''",
            "ALTER TABLE task_custom_fields ADD COLUMN formula_format JSON DEFAULT '{}'",
            # Tasks conditional row colors (Oct 22 2026) - see the Postgres list.
            "ALTER TABLE task_projects ADD COLUMN color_rules JSON DEFAULT '[]'",
            # Skip Interview (Neil, Oct 22) - see the Postgres list.
            "ALTER TABLE hr_candidates ADD COLUMN interview_skipped_by VARCHAR DEFAULT ''",
            # Hiring documents by place (Neil, Oct 22) - see the Postgres list.
            "ALTER TABLE hr_packet_settings ADD COLUMN region VARCHAR DEFAULT ''",
            "ALTER TABLE hr_entities ADD COLUMN region VARCHAR DEFAULT ''",
            # A role's own hiring paperwork (Neil, Oct 22) - see the Postgres list.
            "ALTER TABLE nexus_groups ADD COLUMN job_description TEXT DEFAULT ''",
            "ALTER TABLE nexus_groups ADD COLUMN hiring_docs JSON DEFAULT '[]'",
            # Checklist steps ticked by Nexus say why (Oct 23 2026) - see the Postgres list.
            "ALTER TABLE hr_checklist_items ADD COLUMN done_reason VARCHAR DEFAULT ''",
            "ALTER TABLE hr_checklist_items ADD COLUMN signal_off BOOLEAN DEFAULT 0",
            # A checklist remembers its job role (Oct 23 2026) - see the Postgres list.
            "ALTER TABLE hr_checklists ADD COLUMN role_id VARCHAR",
            # One task per checklist (Oct 23 2026) - see the Postgres list.
            "ALTER TABLE hr_checklists ADD COLUMN task_id VARCHAR DEFAULT ''",
            # Onboarding audits (Oct 23 2026) - see the Postgres list.
            "ALTER TABLE hr_checklists ADD COLUMN audit BOOLEAN DEFAULT 0",
            # Hiring Setup (Oct 23 2026) - see the Postgres list.
            "ALTER TABLE hr_packet_settings ADD COLUMN archived_at VARCHAR DEFAULT ''",
            "ALTER TABLE hr_packet_settings ADD COLUMN archived_by VARCHAR DEFAULT ''",
            "ALTER TABLE nexus_groups ADD COLUMN duty_versions JSON DEFAULT '[]'",
            "ALTER TABLE nexus_groups ADD COLUMN jd_file JSON DEFAULT '{}'",
            # Board card previews + a saved Board view's columns (Oct 22 2026) - see the Postgres list.
            "ALTER TABLE tasks ADD COLUMN card_preview VARCHAR DEFAULT ''",
            "ALTER TABLE task_saved_views ADD COLUMN board_columns VARCHAR DEFAULT ''",
            # My Day (Oct 22 2026) - see the Postgres list.
            "ALTER TABLE task_table_prefs ADD COLUMN my_day JSON",
            # A subtask made private with its parent (Oct 22 2026) - see the Postgres list.
            "ALTER TABLE tasks ADD COLUMN narrowed_by VARCHAR DEFAULT ''",
            # Feature requests are tickets (Oct 23 2026) - see the Postgres list.
            "ALTER TABLE changelog_feedback ADD COLUMN ticket_id VARCHAR DEFAULT ''",
            "ALTER TABLE ticket_teams_message ADD COLUMN kind VARCHAR DEFAULT 'dm'",
            # Management Fees threshold rule (CR-03) - see the Postgres list.
            "ALTER TABLE accounting_ama_agreements ADD COLUMN threshold_amount FLOAT",
            "ALTER TABLE accounting_ama_agreements ADD COLUMN threshold_basis VARCHAR DEFAULT ''",
            # AMA bookkeepers (CR-13, Oct 23) - see the Postgres list.
            "ALTER TABLE accounting_ama_settings ADD COLUMN bookkeepers JSON DEFAULT '[]'",
            # AMA push edits the original (CR-13 rework) - see the Postgres list.
            "ALTER TABLE accounting_ama_settings ADD COLUMN closed_through VARCHAR DEFAULT ''",
            # Build Mode v2 (Oct 24 2026) - see the Postgres list.
            "ALTER TABLE dev_notes ADD COLUMN owner_email VARCHAR DEFAULT ''",
            "ALTER TABLE dev_notes ADD COLUMN owner_name VARCHAR DEFAULT ''",
            "ALTER TABLE dev_notes ADD COLUMN owner_released_by VARCHAR DEFAULT ''",
            "ALTER TABLE dev_notes ADD COLUMN owner_released_at VARCHAR DEFAULT ''",
            "ALTER TABLE dev_notes ADD COLUMN preview JSON DEFAULT '{}'",
            "ALTER TABLE dev_notes ADD COLUMN preview_verdict VARCHAR DEFAULT ''",
            "ALTER TABLE dev_notes ADD COLUMN preview_verdict_at VARCHAR DEFAULT ''",
            "ALTER TABLE dev_notes ADD COLUMN regression_case_id VARCHAR DEFAULT ''",
            # Build Mode: a sent pin goes to its sender's Claude Code only (Oct 26) - see the Postgres list.
            "ALTER TABLE dev_notes ADD COLUMN dispatched_by VARCHAR DEFAULT ''",
            "ALTER TABLE accounting_partner_changes ADD COLUMN intacct_seen_at VARCHAR DEFAULT ''",
            "ALTER TABLE accounting_partner_changes ADD COLUMN intacct_check JSON",
            # Vendor and customer changes pushed to Intacct (12/29/2026, partner_push.py).
            "ALTER TABLE accounting_partner_changes ADD COLUMN op VARCHAR DEFAULT 'edit'",
            "ALTER TABLE accounting_partner_changes ADD COLUMN batch_id VARCHAR DEFAULT ''",
            "ALTER TABLE accounting_partner_changes ADD COLUMN source JSON",
            "ALTER TABLE accounting_partner_changes ADD COLUMN secret TEXT DEFAULT ''",
            "ALTER TABLE accounting_partner_changes ADD COLUMN push_by VARCHAR DEFAULT ''",
            "ALTER TABLE accounting_partner_changes ADD COLUMN push_at VARCHAR DEFAULT ''",
            "ALTER TABLE accounting_partner_changes ADD COLUMN push_step VARCHAR DEFAULT ''",
            "ALTER TABLE accounting_partner_changes ADD COLUMN push_error VARCHAR DEFAULT ''",
            "ALTER TABLE accounting_partner_changes ADD COLUMN push_log JSON",
            # Employee custom fields (Oct 27 2026) - see the Postgres list.
            "ALTER TABLE nexus_employees ADD COLUMN custom_fields JSON",
            # Duplicate Day (Oct 27) - see the Postgres list. models.TimePunch.
            "ALTER TABLE time_punches ADD COLUMN replaced_by_batch TEXT DEFAULT ''",
            "CREATE INDEX IF NOT EXISTS ix_time_punches_replaced_by_batch ON time_punches (replaced_by_batch)",
            # Hiring careers page (Oct 27 2026) - see the Postgres list.
            "ALTER TABLE hr_candidates ADD COLUMN opening_id VARCHAR DEFAULT ''",
            "ALTER TABLE hr_candidates ADD COLUMN location VARCHAR DEFAULT ''",
            "ALTER TABLE hr_candidates ADD COLUMN linkedin_url VARCHAR DEFAULT ''",
            "ALTER TABLE hr_candidates ADD COLUMN consent_at VARCHAR DEFAULT ''",
            "ALTER TABLE hr_candidates ADD COLUMN applied_at VARCHAR DEFAULT ''",
            # Ask HR runs through Tickets (Oct 27 2026) - see the Postgres list.
            "ALTER TABLE task_tickets ADD COLUMN confidential_desk VARCHAR DEFAULT ''",
            "CREATE INDEX IF NOT EXISTS ix_task_tickets_confidential_desk ON task_tickets (confidential_desk)",
            "ALTER TABLE hr_self_requests ADD COLUMN ticket_id VARCHAR DEFAULT ''",
            "CREATE INDEX IF NOT EXISTS ix_hr_self_requests_ticket_id ON hr_self_requests (ticket_id)",
            # Probation tracking (Oct 27 2026) - see the Postgres list.
            "ALTER TABLE nexus_employees ADD COLUMN probation JSON DEFAULT '{}'",
            # Second Approval By HR on time off (Oct 27) - see the Postgres list.
            "ALTER TABLE time_off_requests ADD COLUMN approval_stage VARCHAR DEFAULT ''",
            "ALTER TABLE time_off_requests ADD COLUMN first_approver VARCHAR DEFAULT ''",
            "ALTER TABLE time_off_requests ADD COLUMN first_decided_at VARCHAR DEFAULT ''",
            "ALTER TABLE time_off_requests ADD COLUMN first_note VARCHAR DEFAULT ''",
            # Add Time From Record (Oct 27) - see the Postgres list. models.TimePunch.
            "ALTER TABLE time_punches ADD COLUMN entry_source VARCHAR DEFAULT ''",
            # Workflows run cap (Oct 28) - see the Postgres list. models.WorkflowRun.
            "ALTER TABLE workflow_runs ADD COLUMN active_seconds FLOAT DEFAULT 0",
            # Holiday policies (Oct 29) - see the Postgres list. models.HrCompanyHoliday / HrHolidayPolicy.
            "ALTER TABLE hr_company_holidays ADD COLUMN policy_id VARCHAR DEFAULT ''",
            "ALTER TABLE hr_company_holidays ADD COLUMN policy_key VARCHAR DEFAULT ''",
            "ALTER TABLE hr_company_holidays ADD COLUMN actual_date VARCHAR DEFAULT ''",
            "ALTER TABLE hr_company_holidays ADD COLUMN overridden INTEGER DEFAULT 0",
            "CREATE INDEX IF NOT EXISTS ix_hr_company_holidays_policy_id ON hr_company_holidays (policy_id)",
            "ALTER TABLE hr_holiday_policies ADD COLUMN description VARCHAR DEFAULT ''",
            "ALTER TABLE hr_holiday_policies ADD COLUMN weekend_rule VARCHAR DEFAULT 'keep'",
            "CREATE UNIQUE INDEX IF NOT EXISTS ux_hr_holiday_policy_assignments_policy_company "
            "ON hr_holiday_policy_assignments (policy_id, company_id)",
            # Weather by department (Oct 29) - see the Postgres list. models.HrDepartment.
            "ALTER TABLE hr_departments ADD COLUMN weather INTEGER DEFAULT 0",
            # Help Center (Oct 2026) - see the Postgres list. models.KbSearchLog.
            "ALTER TABLE kb_search_log ADD COLUMN source VARCHAR DEFAULT 'kb'",
            # Shift groups (Oct 28) - see the Postgres list.
            "ALTER TABLE shift_groups ADD COLUMN open_shifts INTEGER DEFAULT 0",
            "ALTER TABLE shift_groups ADD COLUMN department VARCHAR DEFAULT ''",
            "ALTER TABLE shift_group_members ADD COLUMN source VARCHAR DEFAULT ''",
            # Credentials (Oct 29 2026): a link on a Personal Vault row. models.VaultPersonalCredential.
            "ALTER TABLE vault_personal_credentials ADD COLUMN url VARCHAR DEFAULT ''",
            # Personal Vault encrypted in the browser (12/01/2026) - see the Postgres list.
            "ALTER TABLE vault_personal_credentials ADD COLUMN blob VARCHAR DEFAULT ''",
            "ALTER TABLE vault_personal_auth ADD COLUMN vault_keys JSON",
            "ALTER TABLE vault_personal_auth ADD COLUMN recovery_hash VARCHAR DEFAULT ''",
            "ALTER TABLE vault_personal_auth ADD COLUMN passkeys JSON",
            # Credentials security pass (Oct 29 2026): authenticator key, where a reveal came from.
            "ALTER TABLE vault_credentials ADD COLUMN totp_enc VARCHAR DEFAULT ''",
            "ALTER TABLE vault_access_logs ADD COLUMN ip VARCHAR DEFAULT ''",
            "ALTER TABLE vault_access_logs ADD COLUMN user_agent VARCHAR DEFAULT ''",
            "ALTER TABLE vault_credentials ADD COLUMN company_id VARCHAR DEFAULT ''",
            # Performance, made simple (Oct 29) - see the Postgres list. models.PerfGoal / PerfReview.
            "ALTER TABLE hr_perf_goals ADD COLUMN metric_key VARCHAR DEFAULT ''",
            "ALTER TABLE hr_perf_goals ADD COLUMN period_start VARCHAR DEFAULT ''",
            "ALTER TABLE hr_perf_goals ADD COLUMN period_end VARCHAR DEFAULT ''",
            "ALTER TABLE hr_perf_goals ADD COLUMN approved_at VARCHAR DEFAULT ''",
            "ALTER TABLE hr_perf_goals ADD COLUMN approved_by VARCHAR DEFAULT ''",
            "ALTER TABLE hr_perf_reviews ADD COLUMN rating VARCHAR DEFAULT ''",
            "ALTER TABLE hr_perf_reviews ADD COLUMN goal_scores JSON DEFAULT '{}'",
            "ALTER TABLE hr_perf_reviews ADD COLUMN promotion_ready BOOLEAN DEFAULT 0",
            "ALTER TABLE hr_perf_reviews ADD COLUMN employee_comment TEXT DEFAULT ''",
            "ALTER TABLE hr_perf_reviews ADD COLUMN reminded JSON DEFAULT '{}'",
            "ALTER TABLE hr_perf_reviews ADD COLUMN removed_at VARCHAR DEFAULT ''",
            # Training emails opt-out (Oct 29) - see the Postgres list. models.NexusPersonPref.
            "ALTER TABLE nexus_person_prefs ADD COLUMN kb_due_soon_email INTEGER DEFAULT 1",
            # Page request assign / close note (Oct 29) - see the Postgres list. models.KbPageRequest.
            "ALTER TABLE kb_page_requests ADD COLUMN assigned_to VARCHAR DEFAULT ''",
            "ALTER TABLE kb_page_requests ADD COLUMN close_note VARCHAR DEFAULT ''",
            # Search misses by company (Oct 29) - see the Postgres list. models.KbSearchLog.
            "ALTER TABLE kb_search_log ADD COLUMN company VARCHAR DEFAULT ''",
            # In-person training (Oct 29) - see the Postgres list. models.KbCourse.
            "ALTER TABLE kb_courses ADD COLUMN delivery VARCHAR DEFAULT 'online'",
            # Page readers (Oct 29) - see the Postgres list. models.KbDocument.
            "ALTER TABLE kb_documents ADD COLUMN readers TEXT DEFAULT ''",
            "ALTER TABLE kb_documents ADD COLUMN live_from VARCHAR DEFAULT ''",
            # Punch edit history (Oct 29) - see the Postgres list. models.TimePunch.
            "ALTER TABLE time_punches ADD COLUMN edit_requested_at VARCHAR DEFAULT ''",
            "ALTER TABLE time_punches ADD COLUMN edit_note VARCHAR DEFAULT ''",
            # Review calibration (Oct 29) - see the Postgres list. models.PerfReview.
            "ALTER TABLE hr_perf_reviews ADD COLUMN calibrated_from VARCHAR DEFAULT ''",
            "ALTER TABLE hr_perf_reviews ADD COLUMN calibrated_by VARCHAR DEFAULT ''",
            "ALTER TABLE hr_perf_reviews ADD COLUMN calibrated_at VARCHAR DEFAULT ''",
            # Notes working together (Oct 30) - see the Postgres list. models.NexusNote.
            "ALTER TABLE nexus_notes ADD COLUMN seen TEXT DEFAULT '{}'",
            "ALTER TABLE nexus_notes ADD COLUMN ydoc TEXT DEFAULT ''",
            "ALTER TABLE nexus_notes ADD COLUMN yepoch VARCHAR DEFAULT ''",
            "ALTER TABLE nexus_notes ADD COLUMN collab_key VARCHAR DEFAULT ''",
            # Cubby tasks in Nexus Tasks (Oct 31 2026) - see the Postgres list. models.Task.
            "ALTER TABLE tasks ADD COLUMN cubby_task_id VARCHAR DEFAULT ''",
            # Cubby task notes as comments (11/03/2026) - see the Postgres list. models.CubbyTaskLink.
            "ALTER TABLE cubby_task_links ADD COLUMN note_ids JSON",
            # Nexus edits on their way to Cubby (12/14/2026) - see the Postgres list.
            "ALTER TABLE cubby_task_links ADD COLUMN edit_fields VARCHAR DEFAULT ''",
            "ALTER TABLE cubby_task_links ADD COLUMN edit_attempts INTEGER DEFAULT 0",
            "ALTER TABLE cubby_task_links ADD COLUMN edit_error VARCHAR DEFAULT ''",
            "ALTER TABLE cubby_task_links ADD COLUMN cubby_description TEXT",
            "ALTER TABLE cubby_task_links ADD COLUMN by_default BOOLEAN DEFAULT 0",
            # Training due modes and escalation (11/03/2026) - see the Postgres list.
            "ALTER TABLE kb_assignment_rules ADD COLUMN due_date VARCHAR DEFAULT ''",
            "ALTER TABLE kb_assignment_rules ADD COLUMN new_hires_only BOOLEAN DEFAULT 0",
            "ALTER TABLE kb_assignment_rules ADD COLUMN escalate_days INTEGER DEFAULT 0",
            "ALTER TABLE kb_training_plans ADD COLUMN due_date VARCHAR DEFAULT ''",
            "ALTER TABLE kb_course_assignments ADD COLUMN escalated_at VARCHAR DEFAULT ''",
            "ALTER TABLE kb_courses ADD COLUMN default_due_days INTEGER DEFAULT 0",
            # Boards (Neil 11/02/2026) - see the Postgres list. models.NexusNote / NexusNoteVersion.
            "ALTER TABLE nexus_notes ADD COLUMN scene TEXT DEFAULT ''",
            "ALTER TABLE nexus_notes ADD COLUMN thumb_url VARCHAR DEFAULT ''",
            "ALTER TABLE nexus_notes ADD COLUMN source TEXT DEFAULT ''",
            "ALTER TABLE nexus_note_versions ADD COLUMN scene TEXT DEFAULT ''",
            # Announcements reach (Neil 11/02/2026) - see the Postgres list. models.Announcement.
            "ALTER TABLE nexus_announcements ADD COLUMN image_url VARCHAR DEFAULT ''",
            "ALTER TABLE nexus_announcements ADD COLUMN file_url VARCHAR DEFAULT ''",
            "ALTER TABLE nexus_announcements ADD COLUMN file_name VARCHAR DEFAULT ''",
            "ALTER TABLE nexus_announcements ADD COLUMN publish_at VARCHAR DEFAULT ''",
            "ALTER TABLE nexus_announcements ADD COLUMN notify VARCHAR DEFAULT 'quiet'",
            "ALTER TABLE nexus_announcements ADD COLUMN notified_at VARCHAR DEFAULT ''",
            # Posts from before these columns were belled at create: stamp them
            # published, or the first publish pass would bell everyone again.
            "UPDATE nexus_announcements SET notified_at = created_at WHERE notified_at = '' AND publish_at = ''",
            # Forms (Neil 11/02/2026): a form is a DocTemplate with its audience. models.DocTemplate.
            "ALTER TABLE doc_templates ADD COLUMN audience VARCHAR DEFAULT 'company'",
            "ALTER TABLE doc_templates ADD COLUMN work_site_id VARCHAR DEFAULT ''",
            "ALTER TABLE doc_templates ADD COLUMN show_on_shifts INTEGER DEFAULT 0",
            # A published version keeps its field list (entries read against it). models.DocTemplateVersion.
            "ALTER TABLE doc_template_versions ADD COLUMN field_defs JSON",
            # Work-site audience (Neil, 11/02/2026).
            "ALTER TABLE nexus_announcements ADD COLUMN work_site_id VARCHAR DEFAULT ''",
            # Federal forms in hiring packets (Neil, 11/02/2026) - see the Postgres list.
            "ALTER TABLE hr_packet_settings ADD COLUMN federal_forms JSON DEFAULT '[]'",
            "ALTER TABLE hr_packet_settings ADD COLUMN field_sources JSON DEFAULT '{}'",
            # The intake form's order, per packet (12/24/2026). models.HrPacketSetting.intake_order.
            "ALTER TABLE hr_packet_settings ADD COLUMN intake_order JSON DEFAULT '[]'",
            # Sign-in notices (Neil, 11/02/2026): where each session signed in
            # from (sign_in_watch.record). models.ServerSession.
            "ALTER TABLE server_sessions ADD COLUMN ip VARCHAR DEFAULT ''",
            "ALTER TABLE server_sessions ADD COLUMN user_agent VARCHAR DEFAULT ''",
            "ALTER TABLE server_sessions ADD COLUMN ua_summary VARCHAR DEFAULT ''",
            "ALTER TABLE server_sessions ADD COLUMN location VARCHAR DEFAULT ''",
            # The screen lock (Neil, 01/01/2027, screen_lock.py). models.ServerSession.
            "ALTER TABLE server_sessions ADD COLUMN locked_at VARCHAR DEFAULT ''",
            "ALTER TABLE server_sessions ADD COLUMN lock_tries INTEGER DEFAULT 0",
            "ALTER TABLE server_sessions ADD COLUMN lock_left INTEGER DEFAULT 0",
            "ALTER TABLE server_sessions ADD COLUMN lock_ready INTEGER DEFAULT 0",
            "ALTER TABLE server_sessions ADD COLUMN pin_reset_at VARCHAR DEFAULT ''",
            # The weather follows the jobsite (Neil, 10/30/2026) - see the Postgres list.
            "ALTER TABLE scheduled_shifts ADD COLUMN jobsite VARCHAR DEFAULT ''",
            "ALTER TABLE weather_outlook ADD COLUMN place VARCHAR DEFAULT ''",
            "ALTER TABLE weather_advisories ADD COLUMN place VARCHAR DEFAULT ''",
            "ALTER TABLE weather_decisions ADD COLUMN place VARCHAR DEFAULT ''",
            # Items redesign (Neil, 11/02/2026) - see the Postgres list.
            "ALTER TABLE item_checkouts ADD COLUMN requested_due_date VARCHAR DEFAULT ''",
            "ALTER TABLE item_types ADD COLUMN borrowable BOOLEAN",
            "ALTER TABLE item_types ADD COLUMN max_loan_days INTEGER DEFAULT 0",
            # One-click stop for digest emails (legal pass, 11/02/2026) - see the Postgres list.
            "ALTER TABLE nexus_person_prefs ADD COLUMN email_optouts VARCHAR DEFAULT ''",
            # Push Settings (Neil, 12/31/2026) - see the Postgres list.
            "ALTER TABLE nexus_person_prefs ADD COLUMN push_prefs VARCHAR DEFAULT ''",
            # On the Schedule (Neil, 11/03/2026) - see the Postgres list.
            "ALTER TABLE nexus_employees ADD COLUMN on_schedule INTEGER DEFAULT 1",
            # Construction foundations (Neil, 11/03/2026) - see the Postgres list.
            "ALTER TABLE construction_projects ADD COLUMN company_id VARCHAR DEFAULT ''",
            "ALTER TABLE construction_projects ADD COLUMN time_zone VARCHAR DEFAULT ''",
            "ALTER TABLE construction_daily_logs ADD COLUMN tags JSON DEFAULT '[]'",
            "CREATE UNIQUE INDEX IF NOT EXISTS uq_construction_reports_week_version ON construction_weekly_reports (project_id, week_start, version)",
            # The Job, connected (Neil, 11/03/2026) - see the Postgres list.
            "ALTER TABLE construction_projects ADD COLUMN job_type VARCHAR DEFAULT 'project'",
            "ALTER TABLE construction_projects ADD COLUMN task_project_id VARCHAR DEFAULT ''",
            "ALTER TABLE construction_milestones ADD COLUMN migrated_task_id VARCHAR DEFAULT ''",
            "ALTER TABLE construction_rfis ADD COLUMN responder_email VARCHAR DEFAULT ''",
            "ALTER TABLE construction_submittals ADD COLUMN approver_email VARCHAR DEFAULT ''",
            "ALTER TABLE time_punches ADD COLUMN jobsite VARCHAR DEFAULT ''",
            "ALTER TABLE doc_form_entries ADD COLUMN linked_project_id VARCHAR DEFAULT ''",
            # Preventive maintenance (Construction plan phase 5, 11/03/2026) - see the Postgres list.
            "ALTER TABLE property_maintenance_services ADD COLUMN kind VARCHAR DEFAULT ''",
            "ALTER TABLE property_maintenance_services ADD COLUMN asset_id VARCHAR DEFAULT ''",
            "ALTER TABLE property_maintenance_services ADD COLUMN item_id VARCHAR DEFAULT ''",
            "ALTER TABLE property_maintenance_services ADD COLUMN assignee_email VARCHAR DEFAULT ''",
            "ALTER TABLE property_maintenance_services ADD COLUMN checklist JSON DEFAULT '[]'",
            "ALTER TABLE property_maintenance_services ADD COLUMN lead_days INTEGER DEFAULT 0",
            "ALTER TABLE property_maintenance_services ADD COLUMN meter_field VARCHAR DEFAULT ''",
            "ALTER TABLE property_maintenance_services ADD COLUMN meter_every FLOAT DEFAULT 0",
            "ALTER TABLE property_maintenance_services ADD COLUMN meter_next FLOAT DEFAULT 0",
            "ALTER TABLE property_maintenance_services ADD COLUMN meter_last FLOAT DEFAULT 0",
            "ALTER TABLE property_maintenance_services ADD COLUMN overdue_alerted_for VARCHAR DEFAULT ''",
            "ALTER TABLE property_maintenance_services ADD COLUMN attention VARCHAR DEFAULT ''",
            "ALTER TABLE property_maintenance_services ADD COLUMN due_day INTEGER DEFAULT 0",
            "ALTER TABLE task_tickets ADD COLUMN pm_due_on VARCHAR DEFAULT ''",
            "ALTER TABLE task_tickets ADD COLUMN equipment_asset_id VARCHAR DEFAULT ''",
            "CREATE INDEX IF NOT EXISTS ix_task_tickets_pm_due_on ON task_tickets (pm_due_on)",
            "CREATE INDEX IF NOT EXISTS ix_task_tickets_equipment_asset_id ON task_tickets (equipment_asset_id)",
            # Construction money (Neil, 11/03/2026) - see the Postgres list.
            "ALTER TABLE construction_projects ADD COLUMN intacct_project_id VARCHAR DEFAULT ''",
            "ALTER TABLE construction_projects ADD COLUMN intacct_entity VARCHAR DEFAULT ''",
            "ALTER TABLE requisitions ADD COLUMN job_id VARCHAR DEFAULT ''",
            "ALTER TABLE expense_reimbursements ADD COLUMN job_id VARCHAR DEFAULT ''",
            "CREATE INDEX IF NOT EXISTS ix_requisitions_job_id ON requisitions (job_id)",
            "CREATE INDEX IF NOT EXISTS ix_expense_reimbursements_job_id ON expense_reimbursements (job_id)",
            # Field and Closeout (Neil, 11/03/2026, plan phase 3) - see the Postgres list.
            "ALTER TABLE construction_projects ADD COLUMN superintendent_email VARCHAR DEFAULT ''",
            "ALTER TABLE construction_projects ADD COLUMN closeout JSON DEFAULT '{}'",
            "ALTER TABLE construction_daily_logs ADD COLUMN delays JSON DEFAULT '[]'",
            # Construction Round Two (11/05/2026): the job's size, subs on
            # site on a daily log, an inspection's scheduled day.
            "ALTER TABLE construction_projects ADD COLUMN units INTEGER DEFAULT 0",
            "ALTER TABLE construction_projects ADD COLUMN square_feet INTEGER DEFAULT 0",
            "ALTER TABLE construction_daily_logs ADD COLUMN subs JSON DEFAULT '[]'",
            "ALTER TABLE construction_closeout_records ADD COLUMN due_on VARCHAR DEFAULT ''",
            "ALTER TABLE construction_daily_logs ADD COLUMN prefill JSON DEFAULT '{}'",
            "ALTER TABLE construction_daily_logs ADD COLUMN weather_source VARCHAR DEFAULT ''",
            "ALTER TABLE construction_daily_logs ADD COLUMN signed_name VARCHAR DEFAULT ''",
            "ALTER TABLE construction_daily_logs ADD COLUMN signed_at VARCHAR DEFAULT ''",
            "ALTER TABLE construction_media ADD COLUMN tags JSON DEFAULT '[]'",
            "ALTER TABLE construction_media ADD COLUMN location_text VARCHAR DEFAULT ''",
            "ALTER TABLE construction_media ADD COLUMN source_media_id VARCHAR DEFAULT ''",
            "ALTER TABLE construction_media ADD COLUMN task_id VARCHAR DEFAULT ''",
            "ALTER TABLE construction_weekly_reports ADD COLUMN pair_ids JSON DEFAULT '[]'",
            "ALTER TABLE shifts ADD COLUMN group_ids VARCHAR DEFAULT ''",
            # A role's job description from Documents (Nov 4 2026) - see the Postgres list.
            "ALTER TABLE nexus_groups ADD COLUMN jd_template_id VARCHAR DEFAULT ''",
            # A company's IT Support Contact (Nov 4 2026) - see the Postgres list.
            "ALTER TABLE hr_entities ADD COLUMN it_contact_email VARCHAR DEFAULT ''",
            # The domain new work emails are made on (12/24/2026) - see the Postgres list.
            "ALTER TABLE hr_entities ADD COLUMN work_email_domain VARCHAR DEFAULT ''",
            # A role's documents sent with the offer, in order (Nov 4 2026) - see the Postgres list.
            "ALTER TABLE nexus_groups ADD COLUMN offer_docs JSON DEFAULT '[]'",
            # MRI lease documents folder (Urmi, 11/03/2026) - see the Postgres list.
            "ALTER TABLE leases ADD COLUMN egnyte_folder VARCHAR DEFAULT ''",
            # Workers' comp class (11/05/2026) - see the Postgres list.
            "ALTER TABLE workers_comp_rates ADD COLUMN class_code VARCHAR DEFAULT ''",
            "ALTER TABLE workers_comp_rates ADD COLUMN state VARCHAR DEFAULT ''",
            "ALTER TABLE workers_comp_rates ADD COLUMN description VARCHAR DEFAULT ''",
            # Workflow texts (11/05/2026) - see the Postgres list.
            "ALTER TABLE nexus_person_prefs ADD COLUMN workflow_sms INTEGER DEFAULT 1",
            # Birthday posts opt-out (12/30/2026) - see the Postgres list.
            "ALTER TABLE nexus_person_prefs ADD COLUMN celebrations INTEGER DEFAULT 1",
            # Sheets and live editing (11/05/2026) - see the Postgres list.
            "ALTER TABLE documents ADD COLUMN kind VARCHAR DEFAULT ''",
            "ALTER TABLE documents ADD COLUMN shared_with TEXT DEFAULT '[]'",
            "ALTER TABLE documents ADD COLUMN ydoc TEXT DEFAULT ''",
            "ALTER TABLE documents ADD COLUMN yepoch VARCHAR DEFAULT ''",
            "ALTER TABLE documents ADD COLUMN collab_key VARCHAR DEFAULT ''",
            # Board templates (Neil 11/06/2026) - see the Postgres list.
            "ALTER TABLE nexus_notes ADD COLUMN is_template BOOLEAN DEFAULT 0",
            # Learning paths (Neil 11/07/2026) - see the Postgres list.
            "ALTER TABLE kb_courses ADD COLUMN level VARCHAR DEFAULT ''",
            "ALTER TABLE kb_courses ADD COLUMN tags VARCHAR DEFAULT ''",
            "ALTER TABLE kb_training_plans ADD COLUMN kind VARCHAR DEFAULT 'custom'",
            "ALTER TABLE kb_training_plans ADD COLUMN stages TEXT DEFAULT ''",
            "ALTER TABLE kb_training_plans ADD COLUMN open_enrollment BOOLEAN DEFAULT 1",
            # Keeps Up (Neil 11/07/2026) - see the Postgres list.
            "ALTER TABLE kb_courses ADD COLUMN teaches VARCHAR DEFAULT ''",
            "ALTER TABLE kb_courses ADD COLUMN reviewed_at VARCHAR DEFAULT ''",
            "ALTER TABLE kb_courses ADD COLUMN review_flag TEXT DEFAULT ''",
            # Kudos thanks (Neil, 11/08/2026): the value tag and the recipient's first look. models.PerfKudos.
            "ALTER TABLE hr_perf_kudos ADD COLUMN value VARCHAR DEFAULT ''",
            "ALTER TABLE hr_perf_kudos ADD COLUMN seen_at VARCHAR DEFAULT ''",
            # Kudos on Teams (Neil, 11/12/2026) - see the Postgres list.
            "ALTER TABLE hr_perf_kudos ADD COLUMN teams_post JSON DEFAULT '{}'",
            "ALTER TABLE hr_perf_kudos ADD COLUMN teams_message_id VARCHAR DEFAULT ''",
            "ALTER TABLE hr_perf_kudos ADD COLUMN teams_sync_due_at VARCHAR DEFAULT ''",
            "ALTER TABLE hr_perf_kudos ADD COLUMN teams_synced_at VARCHAR DEFAULT ''",
            "ALTER TABLE perf_kudos_thanks ADD COLUMN via VARCHAR DEFAULT ''",
            "ALTER TABLE perf_kudos_thanks ADD COLUMN teams_reaction VARCHAR DEFAULT ''",
            "ALTER TABLE perf_kudos_thanks ADD COLUMN teams_reply_id VARCHAR DEFAULT ''",
            # Automatic scheduling + project health (Neil 11/08/2026) - see the Postgres list.
            "ALTER TABLE tasks ADD COLUMN schedule_mode VARCHAR DEFAULT 'manual'",
            "ALTER TABLE tasks ADD COLUMN dependency_lags JSON DEFAULT '{}'",
            "ALTER TABLE task_projects ADD COLUMN status_note VARCHAR DEFAULT ''",
            "ALTER TABLE task_projects ADD COLUMN status_set_by VARCHAR DEFAULT ''",
            "ALTER TABLE task_projects ADD COLUMN status_set_at VARCHAR DEFAULT ''",
            # Construction Round Three fixes (Neil, 11/11/2026) - see the Postgres list.
            "ALTER TABLE construction_rfis ADD COLUMN document_urls JSON DEFAULT '[]'",
            "ALTER TABLE construction_change_orders ADD COLUMN rfi_id VARCHAR DEFAULT ''",
            "ALTER TABLE construction_projects ADD COLUMN client_id VARCHAR DEFAULT ''",
            "ALTER TABLE construction_projects ADD COLUMN client_name VARCHAR DEFAULT ''",
            "ALTER TABLE construction_projects ADD COLUMN client_contact_name VARCHAR DEFAULT ''",
            "ALTER TABLE construction_projects ADD COLUMN client_contact_email VARCHAR DEFAULT ''",
            "ALTER TABLE construction_commitments ADD COLUMN cost_code VARCHAR DEFAULT ''",
            "ALTER TABLE construction_projects ADD COLUMN labor_codes JSON DEFAULT '[]'",
            "ALTER TABLE time_punches ADD COLUMN cost_code VARCHAR DEFAULT ''",
            "ALTER TABLE construction_punch_meta ADD COLUMN sub_vendor_id VARCHAR DEFAULT ''",
            "ALTER TABLE construction_rfis ADD COLUMN answered_by VARCHAR DEFAULT ''",
            "ALTER TABLE ir_funds ADD COLUMN intacct_entity VARCHAR DEFAULT ''",
            "ALTER TABLE ir_investors ADD COLUMN intacct_accounts VARCHAR DEFAULT ''",
            "CREATE UNIQUE INDEX IF NOT EXISTS ux_ir_funds_intacct_entity ON ir_funds (intacct_entity) WHERE intacct_entity <> ''",
            "ALTER TABLE ir_commitments ADD COLUMN membership_pct FLOAT",
            "ALTER TABLE nexus_meeting_notes ADD COLUMN series_id VARCHAR DEFAULT ''",
            "ALTER TABLE nexus_meeting_notes ADD COLUMN transcript_ready_at VARCHAR DEFAULT ''",
            "ALTER TABLE nexus_meeting_notes ADD COLUMN ready_checked_at VARCHAR DEFAULT ''",
            "CREATE INDEX IF NOT EXISTS ix_nexus_meeting_notes_series_id ON nexus_meeting_notes (series_id)",
            "ALTER TABLE nexus_meeting_notes ADD COLUMN kind VARCHAR DEFAULT 'teams'",
            "ALTER TABLE nexus_meeting_notes ADD COLUMN online_url TEXT DEFAULT ''",
            # Build Mode in the cloud (Neil, 11/12/2026) - see the Postgres list.
            "ALTER TABLE dev_notes ADD COLUMN claude_session_url VARCHAR DEFAULT ''",
            "ALTER TABLE dev_note_sessions ADD COLUMN claude_session_url VARCHAR DEFAULT ''",
            # A pin made from a ticket (11/12/2026) - see the Postgres list.
            "ALTER TABLE dev_notes ADD COLUMN ticket_id VARCHAR DEFAULT ''",
            "ALTER TABLE dev_notes ADD COLUMN ticket_code VARCHAR DEFAULT ''",
            # A person's own time zone and working hours (11/13/2026) - see the Postgres list.
            "ALTER TABLE nexus_employees ADD COLUMN time_zone VARCHAR DEFAULT ''",
            "ALTER TABLE nexus_employees ADD COLUMN work_start VARCHAR DEFAULT ''",
            "ALTER TABLE nexus_employees ADD COLUMN work_end VARCHAR DEFAULT ''",
            "ALTER TABLE vault_credentials ADD COLUMN site_id VARCHAR DEFAULT ''",
            # Return Pending on a leaver's checkout (Neil, 11/14/2026) - see the Postgres list.
            "ALTER TABLE item_checkouts ADD COLUMN holder_left_at VARCHAR DEFAULT ''",
            # Accounting > Entities (Neil, 11/17/2026) - see the Postgres list.
            "ALTER TABLE ir_investors ADD COLUMN legal_entity_code VARCHAR DEFAULT ''",
            # MRE amount history and Paid by Tenant (Charmi, 11/18/2026) - see the Postgres list.
            "ALTER TABLE recurring_expenses ADD COLUMN amount_changes JSON",
            # The guarantee record on a loan (Neil, 11/21/2026) - see the Postgres list.
            "ALTER TABLE accounting_loan_settings ADD COLUMN recourse VARCHAR DEFAULT ''",
            "ALTER TABLE accounting_loan_settings ADD COLUMN guarantors JSON",
            # Schedule Punch Out (Pranshu, 12/01/2026) - see the Postgres list.
            "ALTER TABLE time_bod ADD COLUMN scheduled_out VARCHAR DEFAULT ''",
            "ALTER TABLE time_bod ADD COLUMN scheduled_meta VARCHAR DEFAULT ''",
            # Time Clock exemptions per person (Pranshu, 12/01/2026) - see the Postgres list.
            "ALTER TABLE nexus_employees ADD COLUMN monitoring_exempt INTEGER DEFAULT 0",
            "ALTER TABLE nexus_employees ADD COLUMN bod_exempt INTEGER DEFAULT 0",
            "ALTER TABLE nexus_employees ADD COLUMN time_tracking_exempt INTEGER DEFAULT 0",
            # The yearly owner access review on a login (Neil, 12/01/2026) - see the Postgres list.
            "ALTER TABLE vault_credentials ADD COLUMN access_reviewed_at VARCHAR DEFAULT ''",
            "ALTER TABLE hr_work_sites ADD COLUMN office_ips VARCHAR DEFAULT ''",
            # A 0% rate / $0 payment typed on a loan (Neil, 12/02/2026) - see the Postgres list.
            "ALTER TABLE accounting_loan_settings ADD COLUMN rate_zero BOOLEAN DEFAULT 0",
            "ALTER TABLE accounting_loan_settings ADD COLUMN payment_zero BOOLEAN DEFAULT 0",
            # Ask My Accountant: every field of the line (Neil, 12/02/2026) - see the Postgres list.
            "ALTER TABLE accounting_ama_threads ADD COLUMN customer VARCHAR DEFAULT ''",
            "ALTER TABLE accounting_ama_threads ADD COLUMN employee VARCHAR DEFAULT ''",
            "ALTER TABLE accounting_ama_threads ADD COLUMN item VARCHAR DEFAULT ''",
            "ALTER TABLE accounting_ama_threads ADD COLUMN project VARCHAR DEFAULT ''",
            "ALTER TABLE accounting_ama_threads ADD COLUMN doc_no VARCHAR DEFAULT ''",
            "ALTER TABLE accounting_ama_line_reviews ADD COLUMN new_memo VARCHAR DEFAULT ''",
            "ALTER TABLE accounting_ama_line_reviews ADD COLUMN field_changes JSON DEFAULT '{}'",
            # California protected leave (Neil, 12/03/2026) - see the Postgres list.
            "ALTER TABLE time_off_requests ADD COLUMN leave_kind VARCHAR DEFAULT ''",
            "ALTER TABLE time_off_requests ADD COLUMN relationship VARCHAR DEFAULT ''",
            "ALTER TABLE time_off_requests ADD COLUMN loss_date VARCHAR DEFAULT ''",
            "ALTER TABLE time_off_requests ADD COLUMN pay_with VARCHAR DEFAULT ''",
            "ALTER TABLE time_off_requests ADD COLUMN protected INTEGER DEFAULT 0",
            "ALTER TABLE time_off_requests ADD COLUMN protected_why VARCHAR DEFAULT ''",
            "ALTER TABLE time_off_requests ADD COLUMN proof_asked_at VARCHAR DEFAULT ''",
            "ALTER TABLE time_off_requests ADD COLUMN proof_asked_by VARCHAR DEFAULT ''",
            "ALTER TABLE time_off_requests ADD COLUMN proof_received_at VARCHAR DEFAULT ''",
            "ALTER TABLE time_off_requests ADD COLUMN proof_received_by VARCHAR DEFAULT ''",
            "ALTER TABLE time_off_requests ADD COLUMN proof_kind VARCHAR DEFAULT ''",
            "ALTER TABLE time_off_requests ADD COLUMN pay_split VARCHAR DEFAULT ''",
            # Warranty work on a ticket (Construction Round Two, 12/04/2026) - see the Postgres list.
            "ALTER TABLE task_tickets ADD COLUMN warranty_work JSON DEFAULT '{}'",
            # Tickets redesign (Neil, 12/05/2026): follow-up day and hand-off note - see the Postgres list.
            "ALTER TABLE task_tickets ADD COLUMN follow_up_at VARCHAR DEFAULT ''",
            "ALTER TABLE task_tickets ADD COLUMN follow_up_notified_for VARCHAR DEFAULT ''",
            "ALTER TABLE task_tickets ADD COLUMN handoff_note VARCHAR DEFAULT ''",
            "ALTER TABLE task_tickets ADD COLUMN handoff_by_email VARCHAR DEFAULT ''",
            "ALTER TABLE task_tickets ADD COLUMN handoff_at VARCHAR DEFAULT ''",
            # A lease's property (One Place, 12/05/2026) - see the Postgres list.
            "ALTER TABLE leases ADD COLUMN property_asset_id VARCHAR DEFAULT ''",
            # The record a task was made from (12/05/2026). models.Task.origin_ref.
            "ALTER TABLE tasks ADD COLUMN origin_ref VARCHAR DEFAULT ''",
            # One Vendor (12/05/2026): the VENDORID beside a typed vendor name; a
            # purchase request's amount, vendor and property. routers/vendor_book.py.
            "ALTER TABLE task_tickets ADD COLUMN maintenance_vendor_id VARCHAR DEFAULT ''",
            "ALTER TABLE ticket_maintenance_records ADD COLUMN vendor_id VARCHAR DEFAULT ''",
            "ALTER TABLE requisitions ADD COLUMN est_amount VARCHAR DEFAULT ''",
            "ALTER TABLE requisitions ADD COLUMN vendor_name VARCHAR DEFAULT ''",
            "ALTER TABLE requisitions ADD COLUMN vendor_id VARCHAR DEFAULT ''",
            "ALTER TABLE requisitions ADD COLUMN property_asset_id VARCHAR DEFAULT ''",
            "ALTER TABLE requisitions ADD COLUMN property_name VARCHAR DEFAULT ''",
            # Desktop agent: sites, idle and unusual-activity stretches (Neil, 12/07/2026).
            # models.MonitoringPolicy, models.AgentStretch.
            "ALTER TABLE monitoring_policy ADD COLUMN track_sites INTEGER DEFAULT 1",
            "ALTER TABLE monitoring_policy ADD COLUMN idle_prompt_min INTEGER DEFAULT 10",
            "ALTER TABLE monitoring_policy ADD COLUMN idle_alert_min INTEGER DEFAULT 45",
            "ALTER TABLE monitoring_policy ADD COLUMN unusual_alert_min INTEGER DEFAULT 30",
            "ALTER TABLE agent_activity ADD COLUMN task_id VARCHAR DEFAULT ''",
            "ALTER TABLE task_projects ADD COLUMN billed_to VARCHAR DEFAULT ''",
            # Virtual or in-person interviews (12/08/2026). models.HrInterview.
            "ALTER TABLE hr_interviews ADD COLUMN mode VARCHAR DEFAULT ''",
            "ALTER TABLE hr_interviews ADD COLUMN location VARCHAR DEFAULT ''",
            # ECRI push read-back (12/09/2026, ops_revenue_reconcile.py). models.OpsRevenueChange.
            "ALTER TABLE ops_revenue_changes ADD COLUMN checked_at VARCHAR DEFAULT ''",
            # What Cubby shows, kept apart from the date Nexus sent (12/09/2026). models.OpsRevenueChange.
            "ALTER TABLE ops_revenue_changes ADD COLUMN cubby_seen_date VARCHAR DEFAULT ''",
            # Letters printed before Notified bind Cubby's date too (12/09/2026). models.OpsRevenueBatch.
            "ALTER TABLE ops_revenue_batches ADD COLUMN letters_printed_at VARCHAR DEFAULT ''",
            "ALTER TABLE ops_revenue_batches ADD COLUMN letters_printed_by VARCHAR DEFAULT ''",
            # Underwriting's market study (12/09/2026). models.UwDeal.
            "ALTER TABLE uw_deals ADD COLUMN market JSON",
            "ALTER TABLE uw_deals ADD COLUMN market_rev INTEGER DEFAULT 0",
            # A deal about one of our own facilities (12/09/2026). models.UwDeal.
            "ALTER TABLE uw_deals ADD COLUMN facility_id VARCHAR DEFAULT ''",
            # Nexus MCP write tokens (12/07/2026, nexus_mcp_write.py).
            "ALTER TABLE nexus_mcp_tokens ADD COLUMN can_write BOOLEAN DEFAULT 0",
            # A deal's key dates (12/09/2026). models.UwDeal.
            "ALTER TABLE uw_deals ADD COLUMN dates JSON",
            # A certification's name (12/10/2026, hr_certifications.py). models.HrDocument.
            "ALTER TABLE hr_documents ADD COLUMN title VARCHAR DEFAULT ''",
            # A demo deal, its adder's alone (12/10/2026). models.UwDeal.
            "ALTER TABLE uw_deals ADD COLUMN demo BOOLEAN DEFAULT 0",
            "ALTER TABLE item_assignments ADD COLUMN batch_ref_id VARCHAR DEFAULT ''",
            # Start the Raise (12/10/2026, routers/ir_underwriting.py). models.IrFund.
            "ALTER TABLE ir_funds ADD COLUMN uw_deal_id VARCHAR DEFAULT ''",
            "ALTER TABLE ir_funds ADD COLUMN uw_scenario_id VARCHAR DEFAULT ''",
            "ALTER TABLE ir_funds ADD COLUMN underwritten JSON",
            "ALTER TABLE ir_funds ADD COLUMN waterfall JSON",
            "CREATE UNIQUE INDEX IF NOT EXISTS ux_ir_funds_uw_deal ON ir_funds (uw_deal_id) WHERE uw_deal_id <> ''",
            "ALTER TABLE review_bonus_mentions ADD COLUMN bonus_id VARCHAR DEFAULT ''",
            # Shared computers (12/11/2026) - see the Postgres list.
            "ALTER TABLE time_punches ADD COLUMN device_id VARCHAR DEFAULT ''",
            "ALTER TABLE time_screenshots ADD COLUMN device_id VARCHAR DEFAULT ''",
            "ALTER TABLE agent_devices ADD COLUMN last_ip VARCHAR DEFAULT ''",
            # A path for new hires only (Neil, 12/15/2026) - see the Postgres list.
            "ALTER TABLE kb_training_plans ADD COLUMN new_hires_from VARCHAR DEFAULT ''",
            # A lease's suite or unit (Neil, 12/15/2026) - see the Postgres list.
            "ALTER TABLE leases ADD COLUMN space VARCHAR DEFAULT ''",
            # A Time Sheet closed early (Neil, 12/16/2026) - see the Postgres list.
            "ALTER TABLE timesheet_reviews ADD COLUMN closed_early JSON DEFAULT '{}'",
            # Performance: a goal's KPI, say-so and finish, second reviews, a manager's own KPIs (Neil, 12/21/2026).
            "ALTER TABLE hr_perf_goals ADD COLUMN kpi_site VARCHAR DEFAULT ''",
            "ALTER TABLE hr_perf_goals ADD COLUMN asked_by VARCHAR DEFAULT ''",
            "ALTER TABLE hr_perf_goals ADD COLUMN accepted_at VARCHAR DEFAULT ''",
            "ALTER TABLE hr_perf_goals ADD COLUMN talk_at VARCHAR DEFAULT ''",
            "ALTER TABLE hr_perf_goals ADD COLUMN reached_at VARCHAR DEFAULT ''",
            "ALTER TABLE hr_perf_goals ADD COLUMN celebrated_at VARCHAR DEFAULT ''",
            "ALTER TABLE hr_perf_goals ADD COLUMN talk_note TEXT DEFAULT ''",
            "ALTER TABLE hr_perf_goals ADD COLUMN reached_note TEXT DEFAULT ''",
            "ALTER TABLE hr_perf_goal_checkins ADD COLUMN edited_at VARCHAR DEFAULT ''",
            "ALTER TABLE hr_perf_meetings ADD COLUMN moved_from VARCHAR DEFAULT ''",
            "ALTER TABLE hr_perf_reviews ADD COLUMN second_reviews JSON DEFAULT '{}'",
            "ALTER TABLE hr_perf_kpis ADD COLUMN shared BOOLEAN DEFAULT 1",
            "ALTER TABLE cubby_daily_snapshots ADD COLUMN renters_total INTEGER DEFAULT 0",
            # Ask My Accountant: Who Should Answer a line (Neil, 12/21/2026) - see the Postgres list.
            "ALTER TABLE accounting_ama_line_reviews ADD COLUMN answer_by VARCHAR DEFAULT ''",
            "ALTER TABLE accounting_ama_line_reviews ADD COLUMN answer_set_by VARCHAR DEFAULT ''",
            "ALTER TABLE accounting_ama_line_reviews ADD COLUMN answer_set_at VARCHAR DEFAULT ''",
            "ALTER TABLE accounting_ama_line_reviews ADD COLUMN undo_of VARCHAR DEFAULT ''",
            # 12/22/2026: the assistant a Google reply was posted with (nexus_mcp_marketing.py).
            "ALTER TABLE marketing_reviews ADD COLUMN replied_via VARCHAR DEFAULT ''",
            "ALTER TABLE marketing_review_actions ADD COLUMN via VARCHAR DEFAULT ''",
            # 12/23/2026: one break change, decided as one (routers/shift_breaks.py).
            "ALTER TABLE punch_requests ADD COLUMN fix_id VARCHAR DEFAULT ''",
            "ALTER TABLE punch_requests ADD COLUMN fix_text VARCHAR DEFAULT ''",
            "ALTER TABLE time_punches ADD COLUMN fix_id VARCHAR DEFAULT ''",
            "ALTER TABLE time_punches ADD COLUMN fix_text VARCHAR DEFAULT ''",
            # 12/23/2026: every charge behind a combined AMA line (ama_card_memos.py).
            "ALTER TABLE accounting_ama_card_memos ADD COLUMN charges JSON",
            # iPhone push (APNs, Dec 2026): the bell's type and ref_id ride the outbox - see the Postgres list.
            "ALTER TABLE nexus_push_outbox ADD COLUMN ntype VARCHAR DEFAULT ''",
            "ALTER TABLE nexus_push_outbox ADD COLUMN ref_id VARCHAR DEFAULT ''",
            # A department's Microsoft team (Neil, 12/24/2026) - see the Postgres list. models.HrDepartment.
            "ALTER TABLE hr_departments ADD COLUMN teams_team_id VARCHAR DEFAULT ''",
            "ALTER TABLE hr_departments ADD COLUMN teams_team_name VARCHAR DEFAULT ''",
            "ALTER TABLE hr_departments ADD COLUMN teams_channels JSON DEFAULT '[]'",
            # 12/27/2026: a running Cubby sync says it is alive (cubby_sync.py) - models.CubbySyncRun
            "ALTER TABLE cubby_sync_runs ADD COLUMN heartbeat_at VARCHAR DEFAULT ''",
            # 12/27/2026: a proposed street rate keeps the rates it was proposed from - models.OpsRateDraft
            "ALTER TABLE ops_rate_drafts ADD COLUMN base_sell_cents INTEGER",
            "ALTER TABLE ops_rate_drafts ADD COLUMN base_set_cents INTEGER",
            "ALTER TABLE ops_rate_drafts ADD COLUMN revert_of VARCHAR DEFAULT ''",
            # Loans: the prepayment penalty and a line of credit's limit (Neil, 12/28/2026).
            "ALTER TABLE accounting_loan_settings ADD COLUMN prepayment JSON",
            "ALTER TABLE accounting_loan_settings ADD COLUMN credit_limit FLOAT",
            "ALTER TABLE accounting_loan_settings ADD COLUMN loan_officer JSON",
            # What secures a loan, and the lender's own schedule (Neil, 12/31/2026).
            "ALTER TABLE accounting_loan_settings ADD COLUMN collateral JSON",
            "ALTER TABLE accounting_loan_schedules ADD COLUMN lender_doc JSON",
            # Nexus MCP: a refresh whose answer was lost may be asked again (12/28/2026). models.NexusMcpGrant.
            "ALTER TABLE nexus_mcp_grants ADD COLUMN prev_refresh_hash VARCHAR DEFAULT ''",
            # California vacation 2027 (ca_vacation.py): a sealed ledger row is permanent.
            "ALTER TABLE nexus_employees ADD COLUMN vacation_class JSON",
            # Benefit eligibility tasks (12/30/2026) - see the Postgres list.
            "ALTER TABLE nexus_employees ADD COLUMN benefit_marks JSON DEFAULT '{}'",
            "ALTER TABLE leave_ledger ADD COLUMN sealed INTEGER DEFAULT 0",
            "CREATE TRIGGER IF NOT EXISTS leave_ledger_sealed_no_update BEFORE UPDATE ON leave_ledger "
            "WHEN OLD.sealed = 1 BEGIN SELECT RAISE(ABORT, 'a posted vacation entry is permanent'); END",
            "CREATE TRIGGER IF NOT EXISTS leave_ledger_sealed_no_delete BEFORE DELETE ON leave_ledger "
            "WHEN OLD.sealed = 1 BEGIN SELECT RAISE(ABORT, 'a posted vacation entry is permanent'); END",
            "ALTER TABLE vacation_waivers ADD COLUMN status VARCHAR DEFAULT 'active'",
            "ALTER TABLE vacation_waivers ADD COLUMN request_id VARCHAR DEFAULT ''",
            "ALTER TABLE vacation_waivers ADD COLUMN denied_on VARCHAR DEFAULT ''",
            "ALTER TABLE time_off_requests ADD COLUMN denied_for_work VARCHAR DEFAULT ''",
            # The phone's location permission per ping (iPhone app, 12/30/2026) - see the Postgres list.
            "ALTER TABLE track_pings ADD COLUMN permission VARCHAR DEFAULT ''",
            # Construction, 12/29/2026: the punch list by id (construction_tasks.py).
            "ALTER TABLE construction_projects ADD COLUMN punch_section_id VARCHAR DEFAULT ''",
            "ALTER TABLE construction_projects ADD COLUMN verified_status_id VARCHAR DEFAULT ''",
            # Construction, 12/29/2026: who last saved a daily log (routers/construction.py update_log).
            "ALTER TABLE construction_daily_logs ADD COLUMN modified_by VARCHAR DEFAULT ''",
            # Construction, 12/29/2026: a change order with a sub, and the budget line a change is carried on (construction_changes.py).
            "ALTER TABLE construction_change_orders ADD COLUMN commitment_id VARCHAR DEFAULT ''",
            "ALTER TABLE construction_change_orders ADD COLUMN vendor_name VARCHAR DEFAULT ''",
            "ALTER TABLE construction_change_orders ADD COLUMN cost_code VARCHAR DEFAULT ''",            # Accounting > Journal Entries, 12/30/2026: what a new entry started from (entry_templates.py).
            "ALTER TABLE accounting_entry_drafts ADD COLUMN origin JSON",
            # Knowledge Base signatures, 12/31/2026: the signer's own day and the zone it was read in. models.KbSignature.
            "ALTER TABLE kb_signatures ADD COLUMN signed_on VARCHAR DEFAULT ''",
            "ALTER TABLE kb_signatures ADD COLUMN time_zone VARCHAR DEFAULT ''",
            # A ticket file that is the desk's, 12/31/2026 (ticket_files.py). models.TaskAttachment.
            "ALTER TABLE task_attachments ADD COLUMN internal BOOLEAN DEFAULT 0",
        ]
        with engine.connect() as conn:
            for sql in sqlite_migrations:
                try:
                    conn.execute(text(sql))
                except Exception:
                    pass  # column already exists
            conn.commit()
            _ensure_model_indexes(conn)
        return
    migrations = [
        "ALTER TABLE payroll_rates ADD COLUMN IF NOT EXISTS overtime_rule VARCHAR DEFAULT 'ca'",
        "ALTER TABLE payroll_rates ADD COLUMN IF NOT EXISTS pay_type VARCHAR DEFAULT 'hourly'",
        "ALTER TABLE payroll_rates ADD COLUMN IF NOT EXISTS currency VARCHAR DEFAULT 'USD'",
        "ALTER TABLE payroll_rates ADD COLUMN IF NOT EXISTS monthly_salary FLOAT DEFAULT 0",
        "ALTER TABLE payroll_rates ADD COLUMN IF NOT EXISTS weekend_ot_amount FLOAT DEFAULT 0",
        "ALTER TABLE payroll_rates ADD COLUMN IF NOT EXISTS full_day_hours FLOAT DEFAULT 8",
        "ALTER TABLE agent_activity ADD COLUMN IF NOT EXISTS domain VARCHAR DEFAULT ''",
        "ALTER TABLE agent_activity ADD COLUMN IF NOT EXISTS category VARCHAR DEFAULT ''",
        "ALTER TABLE time_screenshots ADD COLUMN IF NOT EXISTS bucket VARCHAR DEFAULT ''",
        "ALTER TABLE time_screenshots ADD COLUMN IF NOT EXISTS session_id VARCHAR DEFAULT ''",
        "ALTER TABLE agent_devices ADD COLUMN IF NOT EXISTS active_email VARCHAR DEFAULT ''",
        "ALTER TABLE agent_devices ADD COLUMN IF NOT EXISTS active_session_id VARCHAR DEFAULT ''",
        "ALTER TABLE agent_devices ADD COLUMN IF NOT EXISTS agent_version VARCHAR DEFAULT ''",
        # Attended remote control (IT support) - consent + audit fields on the
        # live-view session row.
        "ALTER TABLE live_view_sessions ADD COLUMN IF NOT EXISTS control_state VARCHAR DEFAULT ''",
        "ALTER TABLE live_view_sessions ADD COLUMN IF NOT EXISTS control_requester_name VARCHAR DEFAULT ''",
        "ALTER TABLE live_view_sessions ADD COLUMN IF NOT EXISTS control_requested_at VARCHAR DEFAULT ''",
        "ALTER TABLE live_view_sessions ADD COLUMN IF NOT EXISTS control_responded_at VARCHAR DEFAULT ''",
        "ALTER TABLE live_view_sessions ADD COLUMN IF NOT EXISTS control_ended_at VARCHAR DEFAULT ''",
        "ALTER TABLE live_view_sessions ADD COLUMN IF NOT EXISTS control_ended_reason VARCHAR DEFAULT ''",
        # Consent-first "assist" sessions (Sep 9) - ticket-launched Screen
        # Share, vs '' for ongoing disclosed monitoring.
        "ALTER TABLE live_view_sessions ADD COLUMN IF NOT EXISTS purpose VARCHAR DEFAULT ''",
        "ALTER TABLE requisitions ADD COLUMN IF NOT EXISTS employee_email VARCHAR DEFAULT ''",
        "ALTER TABLE nexus_notifications ADD COLUMN IF NOT EXISTS read_by VARCHAR DEFAULT ''",
        # inventory_requests: return-flow columns added after initial table creation
        "ALTER TABLE inventory_requests ADD COLUMN IF NOT EXISTS returned_at VARCHAR DEFAULT ''",
        "ALTER TABLE inventory_requests ADD COLUMN IF NOT EXISTS return_photo_name VARCHAR DEFAULT ''",
        "ALTER TABLE inventory_requests ADD COLUMN IF NOT EXISTS return_photo_url VARCHAR DEFAULT ''",
        "ALTER TABLE inventory_requests ADD COLUMN IF NOT EXISTS condition_note VARCHAR DEFAULT ''",
        # inventory_requests: allocation columns
        "ALTER TABLE inventory_requests ADD COLUMN IF NOT EXISTS allocated_at VARCHAR DEFAULT ''",
        "ALTER TABLE inventory_requests ADD COLUMN IF NOT EXISTS allocated_by VARCHAR DEFAULT ''",
        # inventory_requests: rejection columns
        "ALTER TABLE inventory_requests ADD COLUMN IF NOT EXISTS reject_reason VARCHAR DEFAULT ''",
        "ALTER TABLE inventory_requests ADD COLUMN IF NOT EXISTS resolved_at VARCHAR DEFAULT ''",
        "ALTER TABLE inventory_requests ADD COLUMN IF NOT EXISTS resolved_by VARCHAR DEFAULT ''",
        # inventory_requests: requester targeting
        "ALTER TABLE inventory_requests ADD COLUMN IF NOT EXISTS requested_by_email VARCHAR DEFAULT ''",
        "ALTER TABLE inventory_requests ADD COLUMN IF NOT EXISTS raised_by VARCHAR DEFAULT ''",
        "ALTER TABLE inventory_requests ADD COLUMN IF NOT EXISTS days INTEGER DEFAULT 1",
        "ALTER TABLE inventory_requests ADD COLUMN IF NOT EXISTS reason VARCHAR DEFAULT ''",
        "ALTER TABLE requisitions ADD COLUMN IF NOT EXISTS return_photo_name VARCHAR DEFAULT ''",
        "ALTER TABLE requisitions ADD COLUMN IF NOT EXISTS return_photo_url VARCHAR DEFAULT ''",
        # inventory_requests: assigned-allocator handoff (manager picks who allocates)
        "ALTER TABLE inventory_requests ADD COLUMN IF NOT EXISTS assigned_allocator_email VARCHAR DEFAULT ''",
        "ALTER TABLE inventory_requests ADD COLUMN IF NOT EXISTS assigned_allocator_name VARCHAR DEFAULT ''",
        # nexus_roles: display name captured from Microsoft Graph at assignment time
        "ALTER TABLE nexus_roles ADD COLUMN IF NOT EXISTS display_name VARCHAR DEFAULT ''",
        "ALTER TABLE nexus_roles ADD COLUMN IF NOT EXISTS tier_pinned BOOLEAN DEFAULT FALSE",
        # inventory_items: physical site/storage location (e.g. "GSVC", "GSE")
        "ALTER TABLE inventory_items ADD COLUMN IF NOT EXISTS location VARCHAR DEFAULT ''",
        # item_checkouts: handover/receipt photo flow (added to model but migration was missed - broke prod SELECTs)
        "ALTER TABLE item_checkouts ADD COLUMN IF NOT EXISTS order_id VARCHAR DEFAULT ''",
        "ALTER TABLE item_checkouts ADD COLUMN IF NOT EXISTS handover_photo_by VARCHAR DEFAULT ''",
        "ALTER TABLE item_checkouts ADD COLUMN IF NOT EXISTS handover_batch BOOLEAN DEFAULT FALSE",
        "ALTER TABLE item_checkouts ADD COLUMN IF NOT EXISTS receipt_photo_url VARCHAR DEFAULT ''",
        "ALTER TABLE item_checkouts ADD COLUMN IF NOT EXISTS receipt_photo_name VARCHAR DEFAULT ''",
        "ALTER TABLE item_checkouts ADD COLUMN IF NOT EXISTS handed_over_at VARCHAR DEFAULT ''",
        # item_checkouts: extension request flow (employee asks for more days, manager approves)
        "ALTER TABLE item_checkouts ADD COLUMN IF NOT EXISTS extension_days INTEGER DEFAULT 0",
        "ALTER TABLE item_checkouts ADD COLUMN IF NOT EXISTS extension_reason VARCHAR DEFAULT ''",
        "ALTER TABLE item_checkouts ADD COLUMN IF NOT EXISTS extension_status VARCHAR DEFAULT ''",
        # item_checkouts: employee picks which manager is notified for approval
        "ALTER TABLE item_checkouts ADD COLUMN IF NOT EXISTS approver_email VARCHAR DEFAULT ''",
        "ALTER TABLE item_checkouts ADD COLUMN IF NOT EXISTS approver_name VARCHAR DEFAULT ''",
        # items: current permanent assignee pointer (full history in item_assignments)
        "ALTER TABLE items ADD COLUMN IF NOT EXISTS assigned_to_email VARCHAR DEFAULT ''",
        "ALTER TABLE items ADD COLUMN IF NOT EXISTS assigned_to_name VARCHAR DEFAULT ''",
        "ALTER TABLE items ADD COLUMN IF NOT EXISTS assigned_at VARCHAR DEFAULT ''",
        # Fleet department retired - vehicles belong to Construction (Neil, Jun 2026)
        "UPDATE items SET department = 'Construction' WHERE department = 'Fleet'",
        # items: per-item photo policy + dollar value (Neil, Jun 2026 review)
        "ALTER TABLE items ADD COLUMN IF NOT EXISTS picture_required BOOLEAN DEFAULT TRUE",
        "ALTER TABLE items ADD COLUMN IF NOT EXISTS asset_value DOUBLE PRECISION DEFAULT 0",
        # items: static per-unit serial - the import upsert key (replaces name matching, Jun 2026)
        "ALTER TABLE items ADD COLUMN IF NOT EXISTS serial_number VARCHAR DEFAULT ''",
        # serial is the identity now - enforce uniqueness (blanks excluded so legacy
        # rows + not-yet-serialised items are fine; catches concurrent double-assign)
        "CREATE UNIQUE INDEX IF NOT EXISTS ix_items_serial_unique ON items (serial_number) WHERE serial_number <> ''",
        # Permanent items were auto-stamped permanently_assigned at creation even
        # with nobody attached - unstamp the ones that never got a real assignee
        "UPDATE items SET status = 'available' WHERE ownership_type = 'permanent' AND COALESCE(assigned_to_email, '') = '' AND status = 'permanently_assigned'",
        # requisitions: purchase fulfillment flow (allocator + ordered/fulfilled)
        "ALTER TABLE requisitions ADD COLUMN IF NOT EXISTS allocator_email VARCHAR DEFAULT ''",
        "ALTER TABLE requisitions ADD COLUMN IF NOT EXISTS allocator_name VARCHAR DEFAULT ''",
        "ALTER TABLE requisitions ADD COLUMN IF NOT EXISTS ordered_at VARCHAR DEFAULT ''",
        "ALTER TABLE requisitions ADD COLUMN IF NOT EXISTS fulfilled_at VARCHAR DEFAULT ''",
        "ALTER TABLE requisitions ADD COLUMN IF NOT EXISTS fulfillment_note VARCHAR DEFAULT ''",
        "ALTER TABLE requisitions ADD COLUMN IF NOT EXISTS fulfilled_item_id VARCHAR DEFAULT ''",
        "ALTER TABLE requisitions ADD COLUMN IF NOT EXISTS submitted_by_email VARCHAR DEFAULT ''",
        "ALTER TABLE requisitions ADD COLUMN IF NOT EXISTS submitted_by_name VARCHAR DEFAULT ''",
        # items: operational status column (Neil - deployed/in repair/needs replacement; SEPARATE from lifecycle status)
        "ALTER TABLE items ADD COLUMN IF NOT EXISTS op_status VARCHAR DEFAULT ''",
        # items: permanent assignment to a PLACE not a person - excluded from "Who has it" (Ankush)
        "ALTER TABLE items ADD COLUMN IF NOT EXISTS assigned_to_location VARCHAR DEFAULT ''",
        # items: admin-defined custom fields, values keyed by field_key (Ankush's Details panel)
        "ALTER TABLE items ADD COLUMN IF NOT EXISTS custom_fields JSONB DEFAULT '{}'::jsonb",
        # items: soft-delete so deletions are restorable and carry a "Deleted In" (Ankush)
        "ALTER TABLE items ADD COLUMN IF NOT EXISTS deleted_at VARCHAR DEFAULT ''",
        "ALTER TABLE items ADD COLUMN IF NOT EXISTS deleted_by VARCHAR DEFAULT ''",
        "ALTER TABLE items ADD COLUMN IF NOT EXISTS deleted_location VARCHAR DEFAULT ''",
        # items: person an op_status (lost/retired) is declared against - they get the notification + show on "Who has it"
        "ALTER TABLE items ADD COLUMN IF NOT EXISTS op_status_person_email VARCHAR DEFAULT ''",
        "ALTER TABLE items ADD COLUMN IF NOT EXISTS op_status_person_name VARCHAR DEFAULT ''",
        # knowledge_base: require sign-off flag + analytics/freshness/retention
        "ALTER TABLE kb_documents ADD COLUMN IF NOT EXISTS require_ack BOOLEAN DEFAULT FALSE",
        "ALTER TABLE kb_documents ADD COLUMN IF NOT EXISTS views INTEGER DEFAULT 0",
        "ALTER TABLE kb_documents ADD COLUMN IF NOT EXISTS review_every_months INTEGER DEFAULT 12",
        "ALTER TABLE kb_documents ADD COLUMN IF NOT EXISTS verified_at VARCHAR DEFAULT ''",
        "ALTER TABLE kb_documents ADD COLUMN IF NOT EXISTS verified_by VARCHAR DEFAULT ''",
        "ALTER TABLE kb_documents ADD COLUMN IF NOT EXISTS retention_months INTEGER DEFAULT 84",
        "ALTER TABLE kb_courses ADD COLUMN IF NOT EXISTS overview VARCHAR DEFAULT ''",
        "ALTER TABLE kb_courses ADD COLUMN IF NOT EXISTS recert_months INTEGER DEFAULT 0",
        "ALTER TABLE kb_documents ADD COLUMN IF NOT EXISTS stale_notified_at VARCHAR DEFAULT ''",
        "ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS undone_at VARCHAR DEFAULT ''",
        "ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS undone_by VARCHAR DEFAULT ''",
        # HR Section A: which legal entity employs each worker
        "ALTER TABLE nexus_employees ADD COLUMN IF NOT EXISTS company VARCHAR DEFAULT ''",
        # HR Section A: contractor worker type - scope/SOW/dates/rate/billing client
        "ALTER TABLE nexus_employees ADD COLUMN IF NOT EXISTS contractor JSONB DEFAULT '{}'::jsonb",
        # HR Section B: profile depth - personal/compliance open; compensation+bank RESTRICTED (hr_comp grant)
        "ALTER TABLE nexus_employees ADD COLUMN IF NOT EXISTS personal JSONB DEFAULT '{}'::jsonb",
        "ALTER TABLE nexus_employees ADD COLUMN IF NOT EXISTS compensation JSONB DEFAULT '{}'::jsonb",
        "ALTER TABLE nexus_employees ADD COLUMN IF NOT EXISTS bank JSONB DEFAULT '[]'::jsonb",
        "ALTER TABLE nexus_employees ADD COLUMN IF NOT EXISTS compliance JSONB DEFAULT '{}'::jsonb",
        # HR Section B6: employee status-change audit trail (reason + effective date)
        "ALTER TABLE nexus_employees ADD COLUMN IF NOT EXISTS status_log JSONB DEFAULT '[]'::jsonb",
        # Org chart Phase 5: functional-division head tag (inherits down the tree)
        "ALTER TABLE nexus_employees ADD COLUMN IF NOT EXISTS division VARCHAR DEFAULT ''",
        # External users: identity type (internal MS365 / Entra B2B guest / non-MS365 external)
        "ALTER TABLE nexus_employees ADD COLUMN IF NOT EXISTS identity_type VARCHAR DEFAULT 'internal'",
        "ALTER TABLE nexus_employees ADD COLUMN IF NOT EXISTS display_name VARCHAR DEFAULT ''",
        # Charmi Aug 4: formal designation, kept distinct from job_title
        "ALTER TABLE nexus_employees ADD COLUMN IF NOT EXISTS designation VARCHAR DEFAULT ''",
        # Soft delete for "Remove from Nexus" - see the NexusEmployee model.
        "ALTER TABLE nexus_employees ADD COLUMN IF NOT EXISTS deleted_at VARCHAR DEFAULT ''",
        "ALTER TABLE nexus_employees ADD COLUMN IF NOT EXISTS deleted_by VARCHAR DEFAULT ''",
        "ALTER TABLE asana_import_jobs ADD COLUMN IF NOT EXISTS cancel_requested BOOLEAN DEFAULT FALSE",
        "ALTER TABLE asana_project_map ADD COLUMN IF NOT EXISTS last_pull_at VARCHAR DEFAULT ''",
        "ALTER TABLE asana_project_map ADD COLUMN IF NOT EXISTS last_full_pull_at VARCHAR DEFAULT ''",
        "ALTER TABLE asana_import_jobs ADD COLUMN IF NOT EXISTS done_gids JSONB DEFAULT '[]'::jsonb",
        "ALTER TABLE asana_import_jobs ADD COLUMN IF NOT EXISTS attempts INTEGER DEFAULT 1",
        # Investor Relations: optional soft link to an Asset Management PropertyAsset.id
        "ALTER TABLE ir_funds ADD COLUMN IF NOT EXISTS property_asset_id VARCHAR DEFAULT ''",
        # HR mailbox export: progress total (table itself is created by create_all)
        "ALTER TABLE hr_mailbox_exports ADD COLUMN IF NOT EXISTS total INTEGER DEFAULT 0",
        # Ticket triage routing: who assigns a department's incoming tickets
        "ALTER TABLE hr_departments ADD COLUMN IF NOT EXISTS lead_email VARCHAR DEFAULT ''",
        "ALTER TABLE hr_departments ADD COLUMN IF NOT EXISTS backup_email VARCHAR DEFAULT ''",
        # Ticket approval gate (service/change/access requests)
        "ALTER TABLE task_tickets ADD COLUMN IF NOT EXISTS approval_status VARCHAR DEFAULT 'none'",
        "ALTER TABLE task_tickets ADD COLUMN IF NOT EXISTS approver_email VARCHAR DEFAULT ''",
        "ALTER TABLE task_tickets ADD COLUMN IF NOT EXISTS approval_note VARCHAR DEFAULT ''",
        "ALTER TABLE task_tickets ADD COLUMN IF NOT EXISTS approval_decided_at VARCHAR DEFAULT ''",
        # Who handed a ticket to its assignee - TaskTicket.assigned_by_email.
        "ALTER TABLE task_tickets ADD COLUMN IF NOT EXISTS assigned_by_email TEXT DEFAULT ''",
        # Ticket intake: which application the ticket is about, and the service
        # area derived from it (ExternalLink.service_area).
        "ALTER TABLE task_tickets ADD COLUMN IF NOT EXISTS application TEXT DEFAULT ''",
        "ALTER TABLE task_tickets ADD COLUMN IF NOT EXISTS service_area TEXT DEFAULT ''",
        "ALTER TABLE external_links ADD COLUMN IF NOT EXISTS service_area TEXT DEFAULT ''",
        # Links usage and health (11/08/2026): last open, down since.
        "ALTER TABLE external_links ADD COLUMN IF NOT EXISTS last_opened_at TEXT DEFAULT ''",
        "ALTER TABLE external_links ADD COLUMN IF NOT EXISTS unreachable_since TEXT DEFAULT ''",
        # See the SQLite list: ADD COLUMN does not honor the model's index=True
        # on an existing table. Named as SQLAlchemy names them so create_all on
        # a fresh database and this line converge on one index, not two.
        "CREATE INDEX IF NOT EXISTS ix_task_tickets_application ON task_tickets (application)",
        "CREATE INDEX IF NOT EXISTS ix_task_tickets_service_area ON task_tickets (service_area)",
        # Ticket numbers dropped the "TKT-" prefix and widened to 6 digits
        # (ticket_code.py). Idempotent - nothing matches TKT-% afterwards.
        "UPDATE task_tickets SET code = lpad((substring(code from 5))::int::text, 6, '0') WHERE code LIKE 'TKT-%'",
        # Why a per-user Asana grant last failed - AsanaUserToken.last_error.
        "ALTER TABLE asana_user_tokens ADD COLUMN IF NOT EXISTS last_error TEXT DEFAULT ''",
        "ALTER TABLE asana_user_tokens ADD COLUMN IF NOT EXISTS last_error_at TEXT DEFAULT ''",
        # E-Sign multi-document packets: PDFs attached to a template, carried on the envelope
        "ALTER TABLE hr_sign_templates ADD COLUMN IF NOT EXISTS attachments JSONB DEFAULT '[]'::jsonb",
        "ALTER TABLE hr_sign_requests ADD COLUMN IF NOT EXISTS documents JSONB DEFAULT '[]'::jsonb",
        # E-Sign routing (sequential/parallel), CC recipients, external access codes
        "ALTER TABLE hr_sign_requests ADD COLUMN IF NOT EXISTS routing TEXT DEFAULT 'sequential'",
        "ALTER TABLE hr_sign_parties ADD COLUMN IF NOT EXISTS party_role TEXT DEFAULT 'signer'",
        "ALTER TABLE hr_sign_parties ADD COLUMN IF NOT EXISTS access_code TEXT DEFAULT ''",
        "ALTER TABLE hr_sign_parties ADD COLUMN IF NOT EXISTS code_sms BOOLEAN DEFAULT FALSE",
        # E-Sign: Egnyte folder for a copy of the sealed PDF
        "ALTER TABLE hr_sign_templates ADD COLUMN IF NOT EXISTS egnyte_folder TEXT DEFAULT ''",
        "ALTER TABLE hr_sign_requests ADD COLUMN IF NOT EXISTS egnyte_folder TEXT DEFAULT ''",
        # E-Sign: tamper-evident audit hash chain + public verification QR
        "ALTER TABLE hr_sign_events ADD COLUMN IF NOT EXISTS seq INTEGER DEFAULT 0",
        "ALTER TABLE hr_sign_events ADD COLUMN IF NOT EXISTS event_hash TEXT DEFAULT ''",
        "ALTER TABLE hr_sign_requests ADD COLUMN IF NOT EXISTS verify_token TEXT DEFAULT ''",
        # E-sign: sender's ESIGN 7003 / Cal. Civ. Code 1633.3 excluded-record acknowledgment
        # ── E-sign audit log: append-only, enforced by the DATABASE ──────────
        # See the SQLite list above for why this is not an application concern.
        # On Postgres the grants are the real control and the rules are belt and
        # braces; both are idempotent enough to run every boot (REVOKE on an
        # already-revoked privilege is a no-op, and the rules are dropped and
        # recreated). Note honestly: the table OWNER and any superuser still
        # bypass both - that residual risk is why segregation of duties and a
        # WORM archive are on the roadmap, and why the certificate describes
        # the control as "privileges withheld at the database level" rather
        # than claiming the log is immutable to everyone.
        "REVOKE UPDATE, DELETE, TRUNCATE ON hr_sign_events FROM PUBLIC",
        "DROP RULE IF EXISTS hr_sign_events_no_update ON hr_sign_events",
        "DROP RULE IF EXISTS hr_sign_events_no_delete ON hr_sign_events",
        "CREATE RULE hr_sign_events_no_update AS ON UPDATE TO hr_sign_events DO INSTEAD NOTHING",
        "CREATE RULE hr_sign_events_no_delete AS ON DELETE TO hr_sign_events DO INSTEAD NOTHING",
        "CREATE UNIQUE INDEX IF NOT EXISTS uq_hr_sign_events_seq "
        "ON hr_sign_events (request_id, seq)",
        "ALTER TABLE hr_sign_parties ADD COLUMN IF NOT EXISTS authenticated_at TEXT DEFAULT ''",
        "ALTER TABLE hr_sign_parties ADD COLUMN IF NOT EXISTS acknowledged_at TEXT DEFAULT ''",
        "ALTER TABLE hr_sign_parties ADD COLUMN IF NOT EXISTS pages_viewed INTEGER DEFAULT 0",
        "ALTER TABLE hr_sign_parties ADD COLUMN IF NOT EXISTS pages_total INTEGER DEFAULT 0",
        "ALTER TABLE hr_document_classes ADD COLUMN IF NOT EXISTS retention_months INTEGER DEFAULT 0",
        "ALTER TABLE hr_sign_parties ADD COLUMN IF NOT EXISTS org TEXT DEFAULT ''",
        "ALTER TABLE hr_sign_parties ADD COLUMN IF NOT EXISTS title TEXT DEFAULT ''",
        "ALTER TABLE hr_sign_parties ADD COLUMN IF NOT EXISTS auth_method TEXT DEFAULT ''",
        "ALTER TABLE hr_sign_parties ADD COLUMN IF NOT EXISTS auth_factors JSONB DEFAULT '[]'::jsonb",
        "ALTER TABLE hr_sign_parties ADD COLUMN IF NOT EXISTS failed_auth_count INTEGER DEFAULT 0",
        "ALTER TABLE hr_sign_parties ADD COLUMN IF NOT EXISTS draft_values JSONB DEFAULT '{}'::jsonb",
        "ALTER TABLE hr_sign_parties ADD COLUMN IF NOT EXISTS signature_digest TEXT DEFAULT ''",
        "ALTER TABLE hr_sign_parties ADD COLUMN IF NOT EXISTS ial TEXT DEFAULT ''",
        "ALTER TABLE hr_sign_parties ADD COLUMN IF NOT EXISTS aal TEXT DEFAULT ''",
        "ALTER TABLE hr_sign_parties ADD COLUMN IF NOT EXISTS signed_geo TEXT DEFAULT ''",
        # Nexus Sign: optional SMS destination for the signing one-time code
        "ALTER TABLE hr_sign_parties ADD COLUMN IF NOT EXISTS phone TEXT DEFAULT ''",
        "ALTER TABLE hr_sign_documents ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE hr_sign_seals ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE hr_sign_drafts ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE hr_sign_templates ADD COLUMN IF NOT EXISTS body_locked BOOLEAN DEFAULT FALSE",
        "ALTER TABLE hr_sign_retention_holds ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE hr_sign_events ADD COLUMN IF NOT EXISTS hash_version INTEGER DEFAULT 1",
        "ALTER TABLE hr_sign_requests ADD COLUMN IF NOT EXISTS certificate_html TEXT DEFAULT ''",
        "ALTER TABLE hr_sign_requests ADD COLUMN IF NOT EXISTS certificate_sha256 TEXT DEFAULT ''",
        "ALTER TABLE hr_sign_requests ADD COLUMN IF NOT EXISTS content_pages INTEGER DEFAULT 0",
        "ALTER TABLE documents ADD COLUMN IF NOT EXISTS source TEXT DEFAULT ''",
        "UPDATE documents SET source='esign-send' WHERE source='' "
        "AND template_id<>'' AND sign_request_id<>''",
        "ALTER TABLE hr_sign_requests ADD COLUMN IF NOT EXISTS certificate_snapshot JSONB DEFAULT '{}'::jsonb",
        "ALTER TABLE hr_sign_requests ADD COLUMN IF NOT EXISTS document_class TEXT DEFAULT ''",
        "ALTER TABLE hr_sign_requests ADD COLUMN IF NOT EXISTS governing_law TEXT DEFAULT ''",
        # New tables from create_all start with RLS OFF - the recurring gap.
        "ALTER TABLE hr_document_classes ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE hr_sign_consents ENABLE ROW LEVEL SECURITY",
        # The Documents (DMS) tables missed this when they shipped - same gap,
        # same one-line fix, idempotent on every boot.
        "ALTER TABLE documents ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE doc_folders ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE doc_templates ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE doc_letterheads ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE doc_versions ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE doc_template_versions ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE hr_sign_requests ADD COLUMN IF NOT EXISTS excluded_ack_at TEXT DEFAULT ''",
        "ALTER TABLE hr_sign_requests ADD COLUMN IF NOT EXISTS excluded_ack_by TEXT DEFAULT ''",
        "ALTER TABLE time_bod ADD COLUMN IF NOT EXISTS kind TEXT DEFAULT 'bod'",
        "ALTER TABLE time_bod ADD COLUMN IF NOT EXISTS html TEXT DEFAULT ''",
        "ALTER TABLE time_bod ADD COLUMN IF NOT EXISTS attempts INTEGER DEFAULT 0",
        "ALTER TABLE time_bod ADD COLUMN IF NOT EXISTS last_try_at TEXT DEFAULT ''",
        "ALTER TABLE time_punches ADD COLUMN IF NOT EXISTS category VARCHAR DEFAULT ''",
        "ALTER TABLE time_punches ADD COLUMN IF NOT EXISTS pending_at VARCHAR DEFAULT ''",
        "ALTER TABLE time_punches ADD COLUMN IF NOT EXISTS edit_reason VARCHAR DEFAULT ''",
        "ALTER TABLE time_punches ADD COLUMN IF NOT EXISTS edited_by VARCHAR DEFAULT ''",
        "ALTER TABLE time_punches ADD COLUMN IF NOT EXISTS edited_at VARCHAR DEFAULT ''",
        "ALTER TABLE time_punches ADD COLUMN IF NOT EXISTS edit_status VARCHAR DEFAULT ''",
        "ALTER TABLE time_punches ADD COLUMN IF NOT EXISTS edit_reviewed_by VARCHAR DEFAULT ''",
        "ALTER TABLE time_punches ADD COLUMN IF NOT EXISTS edit_reviewed_at VARCHAR DEFAULT ''",
        "ALTER TABLE shifts ADD COLUMN IF NOT EXISTS code TEXT DEFAULT ''",
        "ALTER TABLE shift_groups ADD COLUMN IF NOT EXISTS teams_chat_id TEXT DEFAULT ''",
        "ALTER TABLE shift_groups ADD COLUMN IF NOT EXISTS teams_chat_name TEXT DEFAULT ''",
        "ALTER TABLE hr_self_requests ADD COLUMN IF NOT EXISTS attachment_path TEXT DEFAULT ''",
        "ALTER TABLE hr_self_requests ADD COLUMN IF NOT EXISTS attachment_name TEXT DEFAULT ''",
        "ALTER TABLE hr_candidates ADD COLUMN IF NOT EXISTS interview_at TEXT DEFAULT ''",
        # ── Task Module (Jul 2026): replace the flat demo `tasks` table with the
        # rich runtime schema. create_all can't alter an existing table, so drop
        # the obsolete NOT-NULL demo columns and add the new ones idempotently.
        "ALTER TABLE tasks DROP COLUMN IF EXISTS assignee",
        "ALTER TABLE tasks DROP COLUMN IF EXISTS project",
        "ALTER TABLE tasks DROP COLUMN IF EXISTS due_date",
        "ALTER TABLE tasks DROP COLUMN IF EXISTS hours",
        "ALTER TABLE tasks DROP COLUMN IF EXISTS comment",
        "ALTER TABLE tasks DROP COLUMN IF EXISTS dept",
        "ALTER TABLE tasks DROP COLUMN IF EXISTS synced",
        "ALTER TABLE tasks ALTER COLUMN status DROP NOT NULL",
        "ALTER TABLE tasks ALTER COLUMN status SET DEFAULT 'not_started'",
        "ALTER TABLE tasks ALTER COLUMN priority DROP NOT NULL",
        "ALTER TABLE tasks ALTER COLUMN priority SET DEFAULT 'medium'",
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS code TEXT DEFAULT ''",
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS description TEXT DEFAULT ''",
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS type TEXT DEFAULT 'task'",
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS assignee_email TEXT DEFAULT ''",
        # Multi-assignee (Aug 2026) - see the matching sqlite lines above for why
        # the backfill is guarded rather than unconditional.
        #
        # Deliberately the plainest DDL there is: no DEFAULT, no cast. The
        # version with `DEFAULT '[]'::jsonb` matched follower_emails below it
        # exactly and still left dev serving 500s on every tasks query, so the
        # column was not there afterwards. Whatever swallowed it, a bare ADD has
        # the fewest ways to fail - and _verify_model_columns below now checks
        # that it actually landed instead of trusting the log.
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS assignee_emails JSONB",
        "UPDATE tasks SET assignee_emails = '[]'::jsonb WHERE assignee_emails IS NULL",
        "UPDATE tasks SET assignee_emails = to_jsonb(ARRAY[assignee_email]) "
        "WHERE COALESCE(assignee_email, '') <> '' "
        "AND (assignee_emails IS NULL OR assignee_emails = '[]'::jsonb)",
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS owner_email TEXT DEFAULT ''",
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS follower_emails JSONB DEFAULT '[]'::jsonb",
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS liked_by_emails JSONB DEFAULT '[]'::jsonb",
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS access_level TEXT DEFAULT 'org'",
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS project_id TEXT DEFAULT ''",
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS section_id TEXT DEFAULT ''",
        # tasks.department_id ADD removed (Aug 2026) - same fix as
        # task_projects.department_ids below, which had the identical bug and
        # was fixed alone. This list runs on EVERY boot, and the DROP further
        # down is in the same list: ADD created a fresh attnum, DROP left it
        # dead, one slot burned per restart. Postgres never reclaims a dropped
        # column's attnum (no VACUUM does), so dev's tasks table reached the
        # hard 1600-attribute limit and then refused EVERY new column - which
        # is why tasks.position, tasks.project_ids and tasks.assignee_emails
        # were all silently missing and every tasks query 500'd.
        # The DROP stays: a database that still has the column needs it gone.
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS parent_task_id TEXT DEFAULT ''",
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS subtask_ids JSONB DEFAULT '[]'::jsonb",
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS blocked_by_ids JSONB DEFAULT '[]'::jsonb",
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS blocking_ids JSONB DEFAULT '[]'::jsonb",
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS dependency_types JSONB DEFAULT '{}'::jsonb",
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS tags JSONB DEFAULT '[]'::jsonb",
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS custom_field_values JSONB DEFAULT '{}'::jsonb",
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS start_on TEXT DEFAULT ''",
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS due_on TEXT DEFAULT ''",
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS estimate_hours DOUBLE PRECISION",
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS actual_hours DOUBLE PRECISION",
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS recurrence JSONB",
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS is_milestone BOOLEAN DEFAULT FALSE",
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS approval_status TEXT DEFAULT 'none'",
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS completed BOOLEAN DEFAULT FALSE",
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS completed_at TEXT DEFAULT ''",
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS comment_ids JSONB DEFAULT '[]'::jsonb",
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS attachment_ids JSONB DEFAULT '[]'::jsonb",
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS activity_ids JSONB DEFAULT '[]'::jsonb",
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS created_at TEXT DEFAULT ''",
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS modified_at TEXT DEFAULT ''",
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS created_by TEXT DEFAULT ''",
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS synced_with_asana BOOLEAN DEFAULT FALSE",
        "ALTER TABLE task_tickets ADD COLUMN IF NOT EXISTS images JSONB DEFAULT '[]'::jsonb",
        "ALTER TABLE task_tickets ADD COLUMN IF NOT EXISTS type TEXT DEFAULT 'request'",
        "ALTER TABLE task_tickets ADD COLUMN IF NOT EXISTS resolution TEXT DEFAULT ''",
        "ALTER TABLE task_tickets ADD COLUMN IF NOT EXISTS watcher_emails JSONB DEFAULT '[]'::jsonb",
        "ALTER TABLE task_tickets ADD COLUMN IF NOT EXISTS custom_field_values JSONB DEFAULT '{}'::jsonb",
        "ALTER TABLE task_tickets ADD COLUMN IF NOT EXISTS type_fields JSONB DEFAULT '{}'::jsonb",
        "ALTER TABLE task_tickets ADD COLUMN IF NOT EXISTS links JSONB DEFAULT '[]'::jsonb",
        "ALTER TABLE task_tickets ADD COLUMN IF NOT EXISTS task_ids JSONB DEFAULT '[]'::jsonb",
        "ALTER TABLE task_tickets ADD COLUMN IF NOT EXISTS component TEXT DEFAULT ''",
        "ALTER TABLE task_tickets ADD COLUMN IF NOT EXISTS csat_rating INTEGER DEFAULT 0",
        "ALTER TABLE task_tickets ADD COLUMN IF NOT EXISTS csat_comment TEXT DEFAULT ''",
        "ALTER TABLE task_comments ADD COLUMN IF NOT EXISTS internal BOOLEAN DEFAULT FALSE",
        "ALTER TABLE task_saved_views ADD COLUMN IF NOT EXISTS scope TEXT DEFAULT 'task'",
        "ALTER TABLE task_tickets ADD COLUMN IF NOT EXISTS company_id TEXT DEFAULT ''",
        "ALTER TABLE task_tickets ADD COLUMN IF NOT EXISTS hr_department_id TEXT DEFAULT ''",
        # task_projects.department_ids ADD removed (see the SQLite list note): the
        # ADD+DROP replay each startup ate task_projects' 1600 attribute slots.
        # Roles & Access redesign: job-role templates live on nexus_groups
        "ALTER TABLE nexus_groups ADD COLUMN IF NOT EXISTS is_job_role INTEGER DEFAULT 0",
        "ALTER TABLE nexus_groups ADD COLUMN IF NOT EXISTS tier VARCHAR DEFAULT ''",
        "ALTER TABLE nexus_groups ADD COLUMN IF NOT EXISTS description VARCHAR DEFAULT ''",
        "ALTER TABLE nexus_groups ADD COLUMN IF NOT EXISTS monitoring_exempt INTEGER DEFAULT 0",
        "ALTER TABLE nexus_groups ADD COLUMN IF NOT EXISTS default_manager_email VARCHAR DEFAULT ''",
        "ALTER TABLE time_approvals ADD COLUMN IF NOT EXISTS kind VARCHAR DEFAULT 'manager'",
        # Company email domains - drive M365 import + auto company tagging
        "ALTER TABLE hr_entities ADD COLUMN IF NOT EXISTS domains VARCHAR DEFAULT ''",
        # Company manager (operational head; escalation target)
        "ALTER TABLE hr_entities ADD COLUMN IF NOT EXISTS manager_email VARCHAR DEFAULT ''",
        # ── Item Module hot-path indexes (P2-4) + live-row concurrency guards
        # (P1-1). Postgres supports partial (WHERE) indexes; a partial-unique
        # that can't build over pre-existing duplicate live rows raises here and
        # is caught + logged by the per-statement try/except below - it never
        # aborts the migration run. Statuses match the transient/permanent
        # lifecycles (item_checkouts / item_assignments).
        "CREATE INDEX IF NOT EXISTS ix_checkout_item_status ON item_checkouts (item_id, status)",
        "CREATE INDEX IF NOT EXISTS ix_checkout_order ON item_checkouts (order_id)",
        "CREATE INDEX IF NOT EXISTS ix_checkout_requested_by ON item_checkouts (requested_by_email)",
        "CREATE INDEX IF NOT EXISTS ix_assignment_item_status ON item_assignments (item_id, status)",
        "CREATE INDEX IF NOT EXISTS ix_assignment_assignee ON item_assignments (assignee_email)",
        "CREATE INDEX IF NOT EXISTS ix_notif_recipient_actioned ON nexus_notifications (recipient, actioned)",
        "CREATE INDEX IF NOT EXISTS ix_notif_ref ON nexus_notifications (ref_id)",
        "CREATE UNIQUE INDEX IF NOT EXISTS ux_checkout_live ON item_checkouts (item_id) WHERE status IN ('pending','approved','pending_receipt','allocated')",
        "CREATE UNIQUE INDEX IF NOT EXISTS ux_assignment_live ON item_assignments (item_id) WHERE status IN ('pending_acceptance','active','return_initiated')",
        # Task Module: "Team" becomes project-scoped (IT Team/QA Team/... WITHIN
        # a project) instead of a flat cross-project list; a project's org
        # classifier is now the real People-module department (Jul 2026).
        # task_teams is a NEW table name, so create_all (which runs before this
        # function) already creates it empty before we get here - a plain
        # RENAME would then fail every time (target already exists) and
        # silently strand the real rows in task_departments forever. Copy
        # instead: ON CONFLICT DO NOTHING no-ops on rerun (id is the PK), and
        # the DROP only succeeds once the copy has landed everything.
        "INSERT INTO task_teams (id, project_id, name, color, icon, member_emails, created_at) "
        "SELECT id, '', name, color, icon, member_emails, created_at FROM task_departments "
        "ON CONFLICT (id) DO NOTHING",
        "DROP TABLE IF EXISTS task_departments",
        "ALTER TABLE tasks DROP COLUMN IF EXISTS department_id",
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS team_id VARCHAR DEFAULT ''",
        "ALTER TABLE task_projects DROP COLUMN IF EXISTS department_ids",
        "ALTER TABLE task_projects ADD COLUMN IF NOT EXISTS hr_department_id VARCHAR DEFAULT ''",
        "ALTER TABLE task_projects ADD COLUMN IF NOT EXISTS hr_department_name VARCHAR DEFAULT ''",
        # Project visibility (Jul 2026): mirrors Task.access_level. Existing
        # projects backfill to 'org' (everyone already saw everything) - only
        # newly-created projects default to 'restricted' (create_project).
        "ALTER TABLE task_projects ADD COLUMN IF NOT EXISTS access_level VARCHAR DEFAULT 'org'",
        # Documents (DMS) Phase 4: merge-field subject/company for export
        "ALTER TABLE documents ADD COLUMN IF NOT EXISTS employee_id VARCHAR DEFAULT ''",
        "ALTER TABLE documents ADD COLUMN IF NOT EXISTS entity_id VARCHAR DEFAULT ''",
        "ALTER TABLE documents ADD COLUMN IF NOT EXISTS merge_overrides JSONB DEFAULT '{}'::jsonb",
        "ALTER TABLE doc_templates ADD COLUMN IF NOT EXISTS merge_overrides JSONB DEFAULT '{}'::jsonb",
        # Documents (DMS) Phase 13 (Template Builder): merge-field type/required/default/validation metadata
        "ALTER TABLE doc_templates ADD COLUMN IF NOT EXISTS field_defs JSONB DEFAULT '[]'::jsonb",
        # Template ownership: the department whose approved language this is.
        "ALTER TABLE doc_templates ADD COLUMN IF NOT EXISTS department TEXT DEFAULT ''",
        # Requirement 3 (template type) and 17 (the version a document came from).
        "ALTER TABLE doc_templates ADD COLUMN IF NOT EXISTS doc_type TEXT DEFAULT 'document'",
        "ALTER TABLE doc_templates ADD COLUMN IF NOT EXISTS signer_roles JSONB DEFAULT '[]'::jsonb",
        "ALTER TABLE documents ADD COLUMN IF NOT EXISTS template_version INTEGER DEFAULT 0",
        # Share panel (Jul 2026): per-person/per-team project access role.
        "ALTER TABLE task_projects ADD COLUMN IF NOT EXISTS member_roles JSONB DEFAULT '{}'::jsonb",
        "ALTER TABLE task_teams ADD COLUMN IF NOT EXISTS access_role VARCHAR DEFAULT 'editor'",
        # A team may now belong to MANY projects (one IT team shared across
        # projects, as Asana does it) - project_ids replaces project_id, which is
        # kept only as a write-only legacy mirror. Backfill folds every existing
        # single assignment into the new list.
        "ALTER TABLE task_teams ADD COLUMN IF NOT EXISTS project_ids JSONB DEFAULT '[]'::jsonb",
        # Custom fields: per-project scoping + a required flag. An empty
        # project_ids keeps a field global (the pre-scoping behavior).
        "ALTER TABLE task_custom_fields ADD COLUMN IF NOT EXISTS project_ids JSONB DEFAULT '[]'::jsonb",
        "ALTER TABLE task_custom_fields ADD COLUMN IF NOT EXISTS required BOOLEAN DEFAULT FALSE",
        # Asana formula fields import but can never push back (the API rejects
        # writes) - this marks them so the editors disable them.
        "ALTER TABLE task_custom_fields ADD COLUMN IF NOT EXISTS read_only BOOLEAN DEFAULT FALSE",
        # Asana-derived fields/statuses are identified by gid, not by name.
        "ALTER TABLE task_custom_fields ADD COLUMN IF NOT EXISTS asana_gid VARCHAR DEFAULT ''",
        "ALTER TABLE task_custom_statuses ADD COLUMN IF NOT EXISTS asana_option_gid VARCHAR DEFAULT ''",
        # Custom statuses get the same per-project scoping custom fields already
        # had. Empty = every project, so existing statuses are unchanged.
        "ALTER TABLE task_custom_statuses ADD COLUMN IF NOT EXISTS project_ids JSONB DEFAULT '[]'::jsonb",
        "ALTER TABLE task_custom_statuses ADD COLUMN IF NOT EXISTS asana_option_gids JSONB DEFAULT '[]'::jsonb",
        # Setup-only Asana PAT; blank falls back to the service token.
        "ALTER TABLE asana_sync_config ADD COLUMN IF NOT EXISTS setup_token VARCHAR DEFAULT ''",
        "UPDATE task_teams SET project_ids = jsonb_build_array(project_id) "
        "WHERE COALESCE(project_id, '') != '' AND COALESCE(project_ids, '[]'::jsonb) = '[]'::jsonb",
        # Manual override for ad-hoc-shared Asana teams the API can't reveal.
        "ALTER TABLE asana_project_map ADD COLUMN IF NOT EXISTS extra_team_names JSONB DEFAULT '[]'::jsonb",
        # One Nexus task per Asana task. On a database that already carries
        # duplicate links this can't build and is caught below - run
        # Manage → Asana Sync → "Merge duplicates" (asana_sync.dedupe_tasks),
        # which creates the same index once the duplicates are gone.
        "CREATE UNIQUE INDEX IF NOT EXISTS ux_asana_task_link_gid ON asana_task_links (asana_gid) WHERE asana_gid <> ''",
        # Two-way delete propagation (opt-out; see AsanaSyncConfig.delete_sync).
        "ALTER TABLE asana_sync_config ADD COLUMN IF NOT EXISTS delete_sync BOOLEAN DEFAULT TRUE",
        # Two-Way Sync card's own sync/delete toggles, independent of the Setup
        # card's enabled/delete_sync above - see AsanaSyncConfig and
        # asana_sync.sync_is_on()/delete_sync_is_on().
        "ALTER TABLE asana_sync_config ADD COLUMN IF NOT EXISTS manual_sync_enabled BOOLEAN DEFAULT FALSE",
        "ALTER TABLE asana_sync_config ADD COLUMN IF NOT EXISTS manual_delete_sync BOOLEAN DEFAULT FALSE",
        "ALTER TABLE asana_sync_config ADD COLUMN IF NOT EXISTS pull_running_at VARCHAR DEFAULT ''",
        # The exact rendered body from the original send, reused verbatim on
        # retry instead of re-rendering. See TaskEmailLog.html.
        "ALTER TABLE task_email_log ADD COLUMN IF NOT EXISTS html VARCHAR DEFAULT ''",
        # Set only for a file attached while composing a comment. See
        # TaskAttachment.comment_id.
        "ALTER TABLE task_attachments ADD COLUMN IF NOT EXISTS comment_id VARCHAR DEFAULT ''",
        # Push-only digest (tags/followers/dependencies/section/attachments)
        # so the reconcile sweep can skip an unchanged task outright.
        "ALTER TABLE asana_task_links ADD COLUMN IF NOT EXISTS last_push_hash VARCHAR DEFAULT ''",
        # Asana-side digest, so a pull only re-applies genuinely changed tasks.
        "ALTER TABLE asana_task_links ADD COLUMN IF NOT EXISTS last_inbound_hash VARCHAR DEFAULT ''",
        # Asana's due date-and-time, so pushing our date-only due_on back
        # stops deleting the time (the two fields are mutually exclusive).
        "ALTER TABLE asana_task_links ADD COLUMN IF NOT EXISTS last_due_at VARCHAR DEFAULT ''",
        # Repair for tasks whose status says "completed" while the flag says
        # otherwise - see the SQLite list above for why they exist and why this
        # is safe to re-run on every boot.
        "UPDATE tasks SET completed = true, "
        "completed_at = CASE WHEN COALESCE(completed_at, '') = '' "
        "THEN COALESCE(NULLIF(modified_at, ''), created_at) ELSE completed_at END "
        "WHERE status = 'completed' AND completed IS NOT TRUE",
        # Strips the "[Asana - Name]" stamp and the duplicated leading name from
        # inbound activity lines - see the SQLite list above for the reasoning.
        "UPDATE task_activity SET detail = CASE "
        "WHEN substring(detail from position('] ' in detail) + 2) LIKE "
        "     substring(detail from 10 for position('] ' in detail) - 10) || ' %' "
        "THEN substring(detail from position('] ' in detail) + 2 + "
        "     length(substring(detail from 10 for position('] ' in detail) - 10)) + 1) "
        "ELSE substring(detail from position('] ' in detail) + 2) END "
        "WHERE detail LIKE '[Asana ·%] %' "
        "AND COALESCE(actor_email, '') NOT IN ('', 'asana-sync')",
        # KB taxonomy/search/related-articles (industry-standard KB feature batch).
        "ALTER TABLE kb_documents ADD COLUMN IF NOT EXISTS tags VARCHAR DEFAULT ''",
        "ALTER TABLE kb_documents ADD COLUMN IF NOT EXISTS related_ids VARCHAR DEFAULT ''",
        "ALTER TABLE kb_documents ADD COLUMN IF NOT EXISTS content_text TEXT DEFAULT ''",
        # Construction module: RLS on every table create_all made.
        #
        # This is here rather than in a release checklist because a checklist is
        # exactly what the recurring gap in CLAUDE.md is - `create_all` builds a
        # new table with RLS OFF, and the backend never notices because it
        # connects via the privileged DATABASE_URL and bypasses RLS entirely.
        # The only thing RLS locks out is the public anon key, so a table that
        # misses this step is silently world-readable to anyone holding it.
        # ENABLE ROW LEVEL SECURITY is idempotent, so running it every boot on
        # both dev and prod costs nothing and cannot be forgotten.
        #
        # No policies are added on purpose: RLS with zero policies denies all
        # anon access, which is what every one of these tables wants. Nothing
        # reads them except this API. Daily logs carry GPS traces and jobsite
        # photos, and reports carry contract values.
        "ALTER TABLE construction_projects ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE construction_daily_logs ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE construction_media ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE construction_ai_jobs ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE construction_weekly_reports ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE construction_milestones ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE construction_rfis ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE construction_submittals ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE construction_activity ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE construction_job_links ENABLE ROW LEVEL SECURITY",
        # New table (Sept 2026): create_all made it with RLS off, same gap as
        # every table above - close it here, not in a checklist someone forgets.
        "ALTER TABLE ticket_teams_message ENABLE ROW LEVEL SECURITY",
        # task_project_bookmarks (Sagar, Sep 8) shipped without this line; enabled
        # by hand on prod and dev the same night. Kept here so a fresh database
        # never exposes it to the anon key.
        "ALTER TABLE task_project_bookmarks ENABLE ROW LEVEL SECURITY",
        # An emailed reply is matched back to its task by threading header when
        # the signed reply address didn't survive the round trip - the lookup is
        # per inbound message, so it needs the index.
        "CREATE INDEX IF NOT EXISTS ix_task_email_log_imid ON task_email_log (internet_message_id)",
        "CREATE INDEX IF NOT EXISTS ix_task_email_log_conv ON task_email_log (conversation_id)",
        # Task module: create_all makes this table with RLS OFF, and it holds
        # the sender and subject of every reply mailed to the task mailbox.
        # Same recurring gap CLAUDE.md records; idempotent, so it runs each boot
        # on dev and prod rather than living in a release checklist.
        "ALTER TABLE task_inbound_email ENABLE ROW LEVEL SECURITY",
        # Task module project templates (Aug 2026): create_all makes this table
        # with RLS OFF, and a template's payload carries task titles,
        # descriptions and assignee emails from the project it was captured
        # from. Same recurring gap as above; idempotent, runs every boot.
        "ALTER TABLE task_project_templates ENABLE ROW LEVEL SECURITY",
        # CredVault SMS/Email OTP + Personal Vault password (Aug 2026): same
        # create_all-makes-it-with-RLS-OFF gap as above. vault_otp_challenges
        # holds one-time codes and vault_personal_auth holds password hashes -
        # both must never be reachable via the public anon key.
        "ALTER TABLE vault_otp_challenges ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE vault_otp_sessions ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE vault_personal_auth ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE vault_personal_unlock_sessions ENABLE ROW LEVEL SECURITY",
        # Nexus Sign OTP (Sep 2026): create_all builds hr_sign_otp_challenges
        # with RLS OFF. It holds hashed signing codes keyed to a party, and the
        # /esign/public/* surface is unauthenticated by design - the anon key
        # must not be able to read or forge a row in it.
        "ALTER TABLE hr_sign_otp_challenges ENABLE ROW LEVEL SECURITY",
        # Nexus Sign upload fields (Sep 2026): create_all builds hr_sign_uploads
        # with RLS OFF. Its rows point at signer-submitted evidence (insurance
        # certificates, scanned IDs) reached through the unauthenticated
        # /esign/public/* surface - the anon key must not be able to enumerate
        # or forge them.
        "ALTER TABLE hr_sign_uploads ENABLE ROW LEVEL SECURITY",
        # time_off_requests: manager+ can file on behalf of an employee (Neil, Aug 11);
        # who filed it is recorded so the request never looks self-submitted.
        "ALTER TABLE time_off_requests ADD COLUMN IF NOT EXISTS requested_by VARCHAR DEFAULT ''",
        # KB Department->Service->SOP hierarchy + title/content audit trail
        "ALTER TABLE kb_documents ADD COLUMN IF NOT EXISTS service VARCHAR DEFAULT ''",
        "ALTER TABLE kb_documents ADD COLUMN IF NOT EXISTS original_title VARCHAR DEFAULT ''",
        "ALTER TABLE kb_documents ADD COLUMN IF NOT EXISTS original_content TEXT DEFAULT ''",
        # kb_services/kb_tags: create_all makes these with RLS OFF - same recurring
        # gap CLAUDE.md records; idempotent, runs every boot on dev and prod.
        "ALTER TABLE kb_services ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE kb_tags ENABLE ROW LEVEL SECURITY",
        # Knowledge Base rebuild (Oct 2026): added columns on the old tables (nothing
        # dropped, nothing renamed) and RLS on every new table create_all makes.
        "ALTER TABLE kb_documents ADD COLUMN IF NOT EXISTS page_type VARCHAR DEFAULT ''",
        "ALTER TABLE kb_documents ADD COLUMN IF NOT EXISTS collection_id VARCHAR DEFAULT ''",
        "ALTER TABLE kb_documents ADD COLUMN IF NOT EXISTS summary VARCHAR DEFAULT ''",
        "ALTER TABLE kb_documents ADD COLUMN IF NOT EXISTS blocks TEXT DEFAULT ''",
        "ALTER TABLE kb_documents ADD COLUMN IF NOT EXISTS major INTEGER DEFAULT 0",
        "ALTER TABLE kb_documents ADD COLUMN IF NOT EXISTS minor INTEGER DEFAULT 0",
        "ALTER TABLE kb_documents ADD COLUMN IF NOT EXISTS published_at VARCHAR DEFAULT ''",
        "ALTER TABLE kb_documents ADD COLUMN IF NOT EXISTS audience TEXT DEFAULT ''",
        "ALTER TABLE kb_documents ADD COLUMN IF NOT EXISTS signing VARCHAR DEFAULT 'in_page'",
        "ALTER TABLE kb_documents ADD COLUMN IF NOT EXISTS translations TEXT DEFAULT ''",
        "ALTER TABLE kb_documents ADD COLUMN IF NOT EXISTS migrated_at VARCHAR DEFAULT ''",
        "CREATE INDEX IF NOT EXISTS ix_kb_documents_collection_id ON kb_documents (collection_id)",
        "ALTER TABLE kb_courses ADD COLUMN IF NOT EXISTS major INTEGER DEFAULT 0",
        "ALTER TABLE kb_courses ADD COLUMN IF NOT EXISTS draft TEXT DEFAULT ''",
        "ALTER TABLE kb_courses ADD COLUMN IF NOT EXISTS published_at VARCHAR DEFAULT ''",
        "ALTER TABLE kb_courses ADD COLUMN IF NOT EXISTS published_by VARCHAR DEFAULT ''",
        "ALTER TABLE kb_course_progress ADD COLUMN IF NOT EXISTS course_major INTEGER DEFAULT 0",
        "ALTER TABLE kb_course_progress ADD COLUMN IF NOT EXISTS unlock_rounds INTEGER DEFAULT 0",
        "ALTER TABLE kb_course_progress ADD COLUMN IF NOT EXISTS certificate_id VARCHAR DEFAULT ''",
        "ALTER TABLE kb_course_assignments ADD COLUMN IF NOT EXISTS source VARCHAR DEFAULT 'manual'",
        "ALTER TABLE kb_course_assignments ADD COLUMN IF NOT EXISTS rule_id VARCHAR DEFAULT ''",
        "ALTER TABLE kb_course_assignments ADD COLUMN IF NOT EXISTS plan_id VARCHAR DEFAULT ''",
        "ALTER TABLE kb_quiz_attempts ADD COLUMN IF NOT EXISTS status VARCHAR DEFAULT 'graded'",
        "ALTER TABLE kb_quiz_attempts ADD COLUMN IF NOT EXISTS course_major INTEGER DEFAULT 0",
        "ALTER TABLE kb_quiz_attempts ADD COLUMN IF NOT EXISTS question_ids TEXT DEFAULT ''",
        "ALTER TABLE kb_quiz_attempts ADD COLUMN IF NOT EXISTS option_order TEXT DEFAULT ''",
        "ALTER TABLE kb_quiz_attempts ADD COLUMN IF NOT EXISTS answers TEXT DEFAULT ''",
        "ALTER TABLE kb_quiz_attempts ADD COLUMN IF NOT EXISTS graded_at VARCHAR DEFAULT ''",
        "ALTER TABLE kb_collections ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE kb_revisions ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE kb_page_versions ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE kb_events ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE kb_signatures ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE kb_flags ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE kb_views ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE kb_search_log ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE kb_page_requests ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE kb_jobs ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE kb_task_links ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE kb_course_versions ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE kb_certificates ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE kb_assignment_rules ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE kb_training_plans ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE kb_plan_assignments ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE kb_reminder_log ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE kb_documents ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE kb_feedback ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE kb_runs ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE kb_acknowledgements ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE kb_comments ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE kb_snapshots ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE kb_courses ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE kb_course_progress ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE kb_pins ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE kb_course_assignments ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE kb_quiz_attempts ENABLE ROW LEVEL SECURITY",
        # External Links directory rebuild (Aug 2026) - department scoping,
        # icon key, admin ordering/pin, and who/when for the audit trail.
        "ALTER TABLE external_links ADD COLUMN IF NOT EXISTS department VARCHAR DEFAULT ''",
        "ALTER TABLE external_links ADD COLUMN IF NOT EXISTS icon VARCHAR DEFAULT 'Link2'",
        "ALTER TABLE external_links ADD COLUMN IF NOT EXISTS sort_order INTEGER DEFAULT 0",
        "ALTER TABLE external_links ADD COLUMN IF NOT EXISTS is_pinned BOOLEAN DEFAULT FALSE",
        "ALTER TABLE external_links ADD COLUMN IF NOT EXISTS created_by VARCHAR DEFAULT ''",
        "ALTER TABLE external_links ADD COLUMN IF NOT EXISTS created_at VARCHAR DEFAULT ''",
        "ALTER TABLE external_links ADD COLUMN IF NOT EXISTS updated_at VARCHAR DEFAULT ''",
        "ALTER TABLE external_links ADD COLUMN IF NOT EXISTS company VARCHAR DEFAULT ''",
        # Multi-select departments/categories (Aug 14) - see the matching
        # sqlite migration list above for the full rationale.
        "ALTER TABLE external_links ADD COLUMN IF NOT EXISTS categories JSONB DEFAULT '[]'::jsonb",
        "ALTER TABLE external_links ADD COLUMN IF NOT EXISTS departments JSONB DEFAULT '[]'::jsonb",
        "UPDATE external_links SET categories = jsonb_build_array(category) WHERE (categories IS NULL OR categories = '[]'::jsonb) AND category IS NOT NULL AND category != ''",
        "UPDATE external_links SET departments = jsonb_build_array(department) WHERE (departments IS NULL OR departments = '[]'::jsonb) AND department IS NOT NULL AND department != ''",
        # Company goes multi-select (Sep 22, Neil: "that should be a checkbox
        # for multiselect not a dropdown for single select") - same shape.
        "ALTER TABLE external_links ADD COLUMN IF NOT EXISTS companies JSONB DEFAULT '[]'::jsonb",
        "UPDATE external_links SET companies = jsonb_build_array(company) WHERE (companies IS NULL OR companies = '[]'::jsonb) AND company IS NOT NULL AND company != ''",
        # Personal Link -> Credential Vault personal credential pointer (Aug 13)
        "ALTER TABLE personal_links ADD COLUMN IF NOT EXISTS vault_cred_id VARCHAR DEFAULT ''",
        # Personal Links department/category (Aug 14)
        "ALTER TABLE personal_links ADD COLUMN IF NOT EXISTS department VARCHAR DEFAULT ''",
        "ALTER TABLE personal_links ADD COLUMN IF NOT EXISTS category VARCHAR DEFAULT ''",
        # Credential Vault rebuild (Oct 14 2026): notes + previous password
        "ALTER TABLE vault_credentials ADD COLUMN IF NOT EXISTS note VARCHAR DEFAULT ''",
        "ALTER TABLE vault_credentials ADD COLUMN IF NOT EXISTS prev_secret_enc VARCHAR DEFAULT ''",
        "ALTER TABLE vault_credentials ADD COLUMN IF NOT EXISTS prev_rotated_at VARCHAR DEFAULT ''",
        # external_links predates this table's proper build-out and was created
        # via create_all with RLS OFF like every other gap CLAUDE.md records -
        # closing it now that this is a real, admin-editable module.
        "ALTER TABLE external_links ENABLE ROW LEVEL SECURITY",
        # personal_links (Aug 12) - one employee's private shortcuts, gated in
        # the API by owner_email, not by RLS policy (backend uses the
        # privileged DATABASE_URL and bypasses RLS entirely) - but RLS with
        # zero policies still closes the table to the public anon key, which
        # is the whole point: nothing outside this API can read it.
        "ALTER TABLE personal_links ENABLE ROW LEVEL SECURITY",
        # user_link_layouts (Aug 13) - one employee's personalized Links Module
        # arrangement, same posture as personal_links above: owner_email-gated
        # in the API, RLS here only to close it to the public anon key.
        "ALTER TABLE user_link_layouts ENABLE ROW LEVEL SECURITY",
        # link_layout_views (Aug 14) - named, multi-row successor to
        # user_link_layouts above (same owner_email-gated posture).
        "ALTER TABLE link_layout_views ENABLE ROW LEVEL SECURITY",
        # external_link_taxonomy (Aug 14) - admin-managed Department/Category
        # picker options; readable by every employee (filter dropdowns),
        # writable only through this API's admin-gated endpoints - RLS here
        # only to close it to the public anon key, same posture as the
        # tables above.
        "ALTER TABLE external_link_taxonomy ENABLE ROW LEVEL SECURITY",
        # live_view_sessions + agent_pairings (Aug 12-13) - the live screen-view
        # and remote-support signaling mailbox and the desktop-agent enrollment
        # rows. Both are backend-only (device tokens, WebRTC offer/answer, control
        # state); the frontend and agent reach them only through this API, never
        # the anon client. These were created by create_all without an RLS line -
        # exactly the recurring gap above - so close them to the public anon key
        # here. Zero policies = full anon denial, backend keeps its service-role
        # bypass. Carries session/device tokens, so this is not optional.
        "ALTER TABLE live_view_sessions ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE agent_pairings ENABLE ROW LEVEL SECURITY",
        # agent_releases (Aug 14) - the auto-update target of record, written by the
        # CI publish step. Backend-only (the manifest/publish endpoints are the only
        # readers/writers); close it to the public anon key like the rest.
        "ALTER TABLE agent_releases ENABLE ROW LEVEL SECURITY",
        # External Links directory rebuild (Aug 2026) - see the matching sqlite
        # migration list above for the full rationale; name-keyed idempotent
        # inserts, same statements (portable syntax) on both engines.
        "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Outlook','https://outlook.office.com/mail/','Productivity','','Mail','Company email',0,10,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Outlook')",
        "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Calendar','https://outlook.office.com/calendar/','Productivity','','Calendar','Company calendar',0,20,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Calendar')",
        "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Asana','https://app.asana.com/','Productivity','','CheckSquare','Task and project tracking',0,30,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Asana')",
        "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Egnyte','https://cloud.greensglobal.com/subDomainLogin.do#login','Productivity','','Cloud','Company file storage',0,40,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Egnyte')",
        "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Ramp','https://app.ramp.com/sign-in','Finance & Accounting','Accounting','CreditCard','Corporate card and expense management',0,50,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Ramp')",
        "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Teams','https://teams.microsoft.com/','Productivity','','MessagesSquare','Chat and video meetings',0,60,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Teams')",
        "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Hummingbird','https://TBD.greensglobal.com/hummingbird','Finance & Accounting','Accounting','Bird','Placeholder - add the real link when available',0,70,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Hummingbird')",
        "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Knowledge Base','https://TBD.greensglobal.com/knowledge-base','Reference & Support','','BookOpen','See the in-app Knowledge Base module',0,80,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Knowledge Base')",
        "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Training & Courses','https://TBD.greensglobal.com/training-and-courses','Reference & Support','','GraduationCap','Placeholder - add the real link when available',0,90,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Training & Courses')",
        "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Employee Manual','https://cloud.greensglobal.com/navigate/file/09e87b28-f0da-444f-88c2-cb1ae8dc2155','Reference & Support','','ClipboardList','Company employee handbook',0,100,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Employee Manual')",
        "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Support','https://TBD.greensglobal.com/support','Reference & Support','','Headphones','See the in-app Support module',0,110,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Support')",
        "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Time & Attendance','https://TBD.greensglobal.com/time-and-attendance','HR & Payroll','','Clock','See the in-app Time Clock module',0,120,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Time & Attendance')",
        "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Payroll Management','https://TBD.greensglobal.com/payroll-management','HR & Payroll','Accounting','Wallet','Placeholder - add the real link when available',0,130,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Payroll Management')",
        "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Jive','https://my.jive.com/pbx','Finance & Accounting','Accounting','Headphones','Phone system',0,140,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Jive')",
        "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Speed Test','https://www.speedtest.net/','Productivity','','Gauge','Internet connection speed test',0,150,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Speed Test')",
        "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Intacct','https://my.jive.com/pbx','Finance & Accounting','Accounting','Landmark','Sage Intacct accounting - link pasted as the Jive phone portal, double-check with whoever supplied it',0,160,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Intacct')",
        "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Resources - Accounting','https://cloud.greensglobal.com/navigate/folder/2eda47d7-7f2f-4b07-8e58-9216dcdfd843','Finance & Accounting','Accounting','FolderKanban','Accounting team resources folder',0,170,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Resources - Accounting')",
        "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'SOP''s - Accounting','https://TBD.greensglobal.com/sops---accounting','Finance & Accounting','Accounting','FileSpreadsheet','See the in-app Knowledge Base module, filtered to Accounting',0,180,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'SOP''s - Accounting')",
        "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Greens Global','https://www.greensglobal.com/','Finance & Accounting','','Globe','Company website',0,190,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Greens Global')",
        "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Greens Storage - Escondido','https://www.greensstorage.com/storage-units/california/escondido/greens-storage-escondido-3501393/','Finance & Accounting','Accounting','Building2','Greens Storage Escondido property listing',0,200,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Greens Storage - Escondido')",
        "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Reports - Accounting','https://www.greensstorage.com/storage-units/california/escondido/greens-storage-escondido-3501393/','Finance & Accounting','Accounting','LineChart','Accounting reports - link pasted as the Greens Storage Escondido listing, double-check with whoever supplied it',0,210,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Reports - Accounting')",
        "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Indeed','https://TBD.greensglobal.com/indeed','HR & Payroll','Accounting','Briefcase','Placeholder - add the real link when available',0,220,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Indeed')",
        "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Farmers & Merchants Bank','https://www.fmb.com/','Banking','Accounting','Landmark','Business banking',0,230,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Farmers & Merchants Bank')",
        "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Bank Of America','https://www.bankofamerica.com/','Banking','Accounting','Landmark','Business banking',0,240,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Bank Of America')",
        "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Bank of Montreal','https://www.bmo.com/en-us/main/personal/','Banking','Accounting','Landmark','Business banking',0,250,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Bank of Montreal')",
        "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Five Star Bank','https://secure.fivestarbank.com/fivestarbank/uux.aspx#/login','Banking','Accounting','Landmark','Business banking',0,260,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Five Star Bank')",
        "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Fidelity','https://www.fidelity.com/','Banking','Accounting','PiggyBank','Investment accounts',0,270,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Fidelity')",
        "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'US Bank','https://www.usbank.com/index.html','Banking','Accounting','Landmark','Business banking',0,280,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'US Bank')",
        "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Capital One','https://www.capitalone.com/','Banking','Accounting','CreditCard','Business banking',0,290,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Capital One')",
        "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Dashboard','https://TBD.greensglobal.com/dashboard','Reference & Support','','LineChart','See the in-app Dashboard module',0,300,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Dashboard')",
        "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'American Express','https://www.americanexpress.com/en-us/account/login?inav=iNavLnkLog','Banking','Accounting','CreditCard','Corporate card',0,310,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'American Express')",
        "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'My Equity','https://www.myequity.com/myequity/login','Banking','Accounting','Receipt','Equity/cap table portal',0,320,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'My Equity')",
        "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'Visio','https://m365.cloud.microsoft/launch/Visio/?auth=2&home=1','Productivity','','Presentation','Diagramming',0,330,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'Visio')",
        "INSERT INTO external_links (name,url,category,department,icon,description,clicks,sort_order,is_pinned,created_by,created_at,updated_at) SELECT 'OneDrive','https://greensg-my.sharepoint.com/','Productivity','','Cloud','Personal cloud file storage',0,340,0,'seed-aug2026','','' WHERE NOT EXISTS (SELECT 1 FROM external_links WHERE name = 'OneDrive')",
        # external_link_taxonomy (Aug 14) - see the matching sqlite migration
        # list above for the full rationale; same portable statements.
        "INSERT INTO external_link_taxonomy (id,kind,name,sort_order,created_at) SELECT 'dept-accounting','department','Accounting',0,'' WHERE NOT EXISTS (SELECT 1 FROM external_link_taxonomy WHERE kind='department' AND name='Accounting')",
        "INSERT INTO external_link_taxonomy (id,kind,name,sort_order,created_at) SELECT 'dept-administration','department','Administration',1,'' WHERE NOT EXISTS (SELECT 1 FROM external_link_taxonomy WHERE kind='department' AND name='Administration')",
        "INSERT INTO external_link_taxonomy (id,kind,name,sort_order,created_at) SELECT 'dept-construction','department','Construction',2,'' WHERE NOT EXISTS (SELECT 1 FROM external_link_taxonomy WHERE kind='department' AND name='Construction')",
        "INSERT INTO external_link_taxonomy (id,kind,name,sort_order,created_at) SELECT 'dept-it','department','IT',3,'' WHERE NOT EXISTS (SELECT 1 FROM external_link_taxonomy WHERE kind='department' AND name='IT')",
        "INSERT INTO external_link_taxonomy (id,kind,name,sort_order,created_at) SELECT 'dept-storage','department','Storage',4,'' WHERE NOT EXISTS (SELECT 1 FROM external_link_taxonomy WHERE kind='department' AND name='Storage')",
        "INSERT INTO external_link_taxonomy (id,kind,name,sort_order,created_at) SELECT 'cat-banking','category','Banking',0,'' WHERE NOT EXISTS (SELECT 1 FROM external_link_taxonomy WHERE kind='category' AND name='Banking')",
        "INSERT INTO external_link_taxonomy (id,kind,name,sort_order,created_at) SELECT 'cat-day-to-day','category','Day to Day',1,'' WHERE NOT EXISTS (SELECT 1 FROM external_link_taxonomy WHERE kind='category' AND name='Day to Day')",
        "INSERT INTO external_link_taxonomy (id,kind,name,sort_order,created_at) SELECT 'cat-finance-accounting','category','Finance & Accounting',2,'' WHERE NOT EXISTS (SELECT 1 FROM external_link_taxonomy WHERE kind='category' AND name='Finance & Accounting')",
        "INSERT INTO external_link_taxonomy (id,kind,name,sort_order,created_at) SELECT 'cat-hr-payroll','category','HR & Payroll',3,'' WHERE NOT EXISTS (SELECT 1 FROM external_link_taxonomy WHERE kind='category' AND name='HR & Payroll')",
        "INSERT INTO external_link_taxonomy (id,kind,name,sort_order,created_at) SELECT 'cat-productivity','category','Productivity',4,'' WHERE NOT EXISTS (SELECT 1 FROM external_link_taxonomy WHERE kind='category' AND name='Productivity')",
        "INSERT INTO external_link_taxonomy (id,kind,name,sort_order,created_at) SELECT 'cat-reference-support','category','Reference & Support',5,'' WHERE NOT EXISTS (SELECT 1 FROM external_link_taxonomy WHERE kind='category' AND name='Reference & Support')",
        # Project-scoped custom fields (Aug 2026) - see the matching sqlite
        # migration above for the full rationale.
        "ALTER TABLE task_custom_fields ADD COLUMN IF NOT EXISTS applies_to VARCHAR DEFAULT 'task'",
        "ALTER TABLE task_projects ADD COLUMN IF NOT EXISTS custom_field_values JSONB DEFAULT '{}'::jsonb",
        "ALTER TABLE task_portfolios ADD COLUMN IF NOT EXISTS parent_id VARCHAR DEFAULT ''",
        # Recycle Bin (Sept 2026) - see the SQLite list above.
        "ALTER TABLE task_projects ADD COLUMN IF NOT EXISTS deleted_at VARCHAR DEFAULT ''",
        "ALTER TABLE task_projects ADD COLUMN IF NOT EXISTS deleted_by VARCHAR DEFAULT ''",
        "ALTER TABLE task_portfolios ADD COLUMN IF NOT EXISTS deleted_at VARCHAR DEFAULT ''",
        "ALTER TABLE task_portfolios ADD COLUMN IF NOT EXISTS deleted_by VARCHAR DEFAULT ''",
        "ALTER TABLE task_teams ADD COLUMN IF NOT EXISTS deleted_at VARCHAR DEFAULT ''",
        "ALTER TABLE task_teams ADD COLUMN IF NOT EXISTS deleted_by VARCHAR DEFAULT ''",
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS deleted_with VARCHAR DEFAULT ''",
        "ALTER TABLE task_project_templates ADD COLUMN IF NOT EXISTS deleted_at VARCHAR DEFAULT ''",
        "ALTER TABLE task_project_templates ADD COLUMN IF NOT EXISTS deleted_by VARCHAR DEFAULT ''",
        "ALTER TABLE task_templates ADD COLUMN IF NOT EXISTS deleted_at VARCHAR DEFAULT ''",
        "ALTER TABLE task_templates ADD COLUMN IF NOT EXISTS deleted_by VARCHAR DEFAULT ''",
        # Personal teams (Sept 2026). DEFAULT 'approved' so every team that
        # already exists stays a real one - the new state is opt-in, and a
        # backfill to 'personal' would hide every department overnight.
        "ALTER TABLE task_teams ADD COLUMN IF NOT EXISTS created_by VARCHAR DEFAULT ''",
        "ALTER TABLE task_teams ADD COLUMN IF NOT EXISTS approval_status VARCHAR DEFAULT 'approved'",
        "ALTER TABLE task_teams ADD COLUMN IF NOT EXISTS requested_at VARCHAR DEFAULT ''",
        "ALTER TABLE task_teams ADD COLUMN IF NOT EXISTS decided_by VARCHAR DEFAULT ''",
        "ALTER TABLE task_teams ADD COLUMN IF NOT EXISTS decided_at VARCHAR DEFAULT ''",
        "ALTER TABLE task_teams ADD COLUMN IF NOT EXISTS granted_emails JSONB DEFAULT '{}'::jsonb",
        # Seed a built-in Location field - see the matching sqlite migration
        # above for the full rationale.
        "INSERT INTO task_custom_fields (id,name,description,type,options,project_ids,required,read_only,applies_to) "
        "SELECT 'field-location','Location','','select','[]'::jsonb,'[]'::jsonb,FALSE,FALSE,'project' "
        "WHERE NOT EXISTS (SELECT 1 FROM task_custom_fields WHERE id='field-location')",
        # External users (Aug 17): B2B-guest allowlist metadata on the person row
        "ALTER TABLE nexus_employees ADD COLUMN IF NOT EXISTS external_company VARCHAR DEFAULT ''",
        "ALTER TABLE nexus_employees ADD COLUMN IF NOT EXISTS invited_by VARCHAR DEFAULT ''",
        "ALTER TABLE nexus_employees ADD COLUMN IF NOT EXISTS expires_at VARCHAR DEFAULT ''",
        # External users (Aug 18): Entra invitation delivery state (sent/failed/manual)
        "ALTER TABLE nexus_employees ADD COLUMN IF NOT EXISTS invite_status VARCHAR DEFAULT ''",
        # External passwordless login (Aug 18): phone OTP verification stamp
        "ALTER TABLE nexus_employees ADD COLUMN IF NOT EXISTS phone_verified_at VARCHAR DEFAULT ''",
        # Asana attachment rescue (Aug 18): one-at-a-time guard + pre-rescue
        # URL audit trail. See asana_rescue.py.
        "ALTER TABLE asana_sync_config ADD COLUMN IF NOT EXISTS rescue_running_at VARCHAR DEFAULT ''",
        "ALTER TABLE task_attachments ADD COLUMN IF NOT EXISTS original_asana_url VARCHAR DEFAULT ''",
        # Multi-project tasks (Aug 2026): Nexus-only EXTRA project memberships
        # alongside the primary project_id (which alone still drives Asana sync).
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS project_ids JSONB DEFAULT '[]'::jsonb",
        # Manual drag-order (Aug 2026): see models.Task.position.
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS position DOUBLE PRECISION DEFAULT 0",
        # Time Clock batch (Charmi call, Aug 21): partial-day time off +
        # salaried time-tracking exemption.
        "ALTER TABLE time_off_requests ADD COLUMN IF NOT EXISTS start_time VARCHAR DEFAULT ''",
        "ALTER TABLE time_off_requests ADD COLUMN IF NOT EXISTS end_time VARCHAR DEFAULT ''",
        "ALTER TABLE payroll_rates ADD COLUMN IF NOT EXISTS time_tracking_exempt INTEGER DEFAULT 0",
        # BOD/EOD prompt exemption per role (Neil, Aug 25)
        "ALTER TABLE nexus_groups ADD COLUMN IF NOT EXISTS bod_exempt INTEGER DEFAULT 0",
        # Multi-company walls: company-scoped roles + Global-Admin flag
        "ALTER TABLE nexus_groups ADD COLUMN IF NOT EXISTS company_id TEXT DEFAULT ''",
        "ALTER TABLE nexus_groups ADD COLUMN IF NOT EXISTS is_global_admin INTEGER DEFAULT 0",
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS company_id TEXT DEFAULT ''",
        "ALTER TABLE nexus_notifications ADD COLUMN IF NOT EXISTS company TEXT DEFAULT ''",
        "ALTER TABLE items ADD COLUMN IF NOT EXISTS company_id TEXT DEFAULT ''",
        "ALTER TABLE requisitions ADD COLUMN IF NOT EXISTS company_id TEXT DEFAULT ''",
        # Company-scoped People admins: candidates carry the hiring company (Neil, Aug 25)
        "ALTER TABLE hr_candidates ADD COLUMN IF NOT EXISTS company TEXT DEFAULT ''",
        # Open shifts (Teams-style, Aug 26): unassigned slot count
        "ALTER TABLE scheduled_shifts ADD COLUMN IF NOT EXISTS open_slots INTEGER DEFAULT 0",
        # Draft/publish workflow (Teams Shifts parity): drafts hidden from staff until shared
        "ALTER TABLE scheduled_shifts ADD COLUMN IF NOT EXISTS published INTEGER DEFAULT 1",
        # Per-person geofence (Aug 25)
        "ALTER TABLE nexus_employees ADD COLUMN IF NOT EXISTS geofence_lat TEXT DEFAULT ''",
        "ALTER TABLE nexus_employees ADD COLUMN IF NOT EXISTS geofence_lng TEXT DEFAULT ''",
        "ALTER TABLE nexus_employees ADD COLUMN IF NOT EXISTS geofence_radius_m INTEGER DEFAULT 0",
        "ALTER TABLE nexus_employees ADD COLUMN IF NOT EXISTS geofence_label TEXT DEFAULT ''",
        "ALTER TABLE nexus_employees ADD COLUMN IF NOT EXISTS geofence_source TEXT DEFAULT ''",
        "ALTER TABLE nexus_employees ADD COLUMN IF NOT EXISTS geofence_set_by TEXT DEFAULT ''",
        "ALTER TABLE nexus_employees ADD COLUMN IF NOT EXISTS geofence_set_at TEXT DEFAULT ''",
        # Email signature builder (Sep 16, Neil)
        "ALTER TABLE hr_entities ADD COLUMN IF NOT EXISTS website VARCHAR DEFAULT ''",
        "ALTER TABLE hr_entities ADD COLUMN IF NOT EXISTS main_phone VARCHAR DEFAULT ''",
        "ALTER TABLE nexus_employees ADD COLUMN IF NOT EXISTS signature_display_name VARCHAR DEFAULT ''",
        "ALTER TABLE nexus_employees ADD COLUMN IF NOT EXISTS signature_phone VARCHAR DEFAULT ''",
        "ALTER TABLE nexus_employees ADD COLUMN IF NOT EXISTS signature_template VARCHAR DEFAULT 'classic'",
        "ALTER TABLE hr_entities ADD COLUMN IF NOT EXISTS facebook_url VARCHAR DEFAULT ''",
        "ALTER TABLE hr_entities ADD COLUMN IF NOT EXISTS linkedin_url VARCHAR DEFAULT ''",
        "ALTER TABLE hr_entities ADD COLUMN IF NOT EXISTS twitter_url VARCHAR DEFAULT ''",
        "ALTER TABLE hr_entities ADD COLUMN IF NOT EXISTS instagram_url VARCHAR DEFAULT ''",
        "ALTER TABLE nexus_employees ADD COLUMN IF NOT EXISTS signature_closing VARCHAR DEFAULT ''",
        "ALTER TABLE hr_entities ADD COLUMN IF NOT EXISTS signature_template VARCHAR DEFAULT 'classic'",
        "ALTER TABLE hr_entities ADD COLUMN IF NOT EXISTS signature_closing VARCHAR DEFAULT ''",
        "ALTER TABLE hr_entities ADD COLUMN IF NOT EXISTS signature_color VARCHAR DEFAULT ''",
        # Task trash (Aug 27): soft delete, same shape as nexus_employees /
        # items - see models.Task and the do_orm_execute hook in database.py.
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS deleted_at TEXT DEFAULT ''",
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS deleted_by TEXT DEFAULT ''",
        # Same backfill as the SQLite list above - see the note there for why
        # the match is on the serialised text rather than on parsed JSON. The
        # cast in SET runs only for rows the WHERE already matched, so a row
        # holding something other than a JSON object can never reach it.
        "UPDATE nexus_notifications SET action = (action::jsonb || jsonb_build_object('taskId', ref_id))::text "
        "WHERE COALESCE(ref_id, '') <> '' "
        "AND COALESCE(action, '') LIKE '{%\"view\": \"tasks\", \"sub\": \"mine\"%' "
        "AND action NOT LIKE '%\"taskId\"%'",
        # Same backfill as the SQLite list above - see the note there.
        "UPDATE dashboard_views SET target = 'dashboard' WHERE target = 'manager-dashboard'",
        # "Needs a comment" staleness highlight - timestamp of the ticket's
        # most recent comment, separate from SLA due-date breach.
        "ALTER TABLE task_tickets ADD COLUMN IF NOT EXISTS last_comment_at VARCHAR DEFAULT ''",
        # Same addition as the SQLite list above - see the note there.
        "ALTER TABLE shifts ADD COLUMN IF NOT EXISTS timezone VARCHAR DEFAULT 'America/Los_Angeles'",
        # Ticket departments split off HrDepartment - see the matching SQLite
        # migration above for the full rationale. Same idempotent copy.
        "ALTER TABLE ticket_departments ADD COLUMN IF NOT EXISTS created_by VARCHAR DEFAULT ''",
        "ALTER TABLE ticket_departments ADD COLUMN IF NOT EXISTS created_at VARCHAR DEFAULT ''",
        "INSERT INTO ticket_departments (id, company_id, name, sort_order, lead_email, backup_email, created_by, created_at) "
        "SELECT id, company_id, name, sort_order, lead_email, backup_email, created_by, created_at FROM hr_departments d "
        "WHERE NOT EXISTS (SELECT 1 FROM ticket_departments td WHERE td.id = d.id)",
        # Same addition as the SQLite list above - see the note there.
        "ALTER TABLE hr_entities ADD COLUMN IF NOT EXISTS main_phone_type VARCHAR DEFAULT 'phone'",
        "ALTER TABLE monitoring_policy ADD COLUMN IF NOT EXISTS company_id VARCHAR DEFAULT ''",
        "ALTER TABLE nexus_employees ADD COLUMN IF NOT EXISTS linkedin_url VARCHAR DEFAULT ''",
        "ALTER TABLE nexus_employees ADD COLUMN IF NOT EXISTS country VARCHAR DEFAULT ''",
        "ALTER TABLE nexus_employees ADD COLUMN IF NOT EXISTS signature_logo_url VARCHAR DEFAULT ''",
        # Remote flag replaces the per-person geofence - see the matching SQLite
        # migration above. Same one-shot carry-over.
        "ALTER TABLE nexus_employees ADD COLUMN IF NOT EXISTS work_remote INTEGER DEFAULT 0",
        "UPDATE nexus_employees SET work_remote = 1, geofence_radius_m = 0 WHERE geofence_radius_m > 0",
        # Optional assigned work site (Sep 25) - '' = any company site.
        "ALTER TABLE nexus_employees ADD COLUMN IF NOT EXISTS work_site_id TEXT DEFAULT ''",
        # Emoji reactions on tasks - same one-shot addition as the SQLite list above.
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS reactions JSONB DEFAULT '{}'::jsonb",
        # Nexus Assistant (Phase 0, Sep 2026) - new tables, create_all builds them;
        # belt-and-suspenders RLS enable (the _enable_rls_everywhere sweep below
        # would also catch these, per CLAUDE.md's recurring-gap note).
        "ALTER TABLE ai_conversations ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE ai_messages ENABLE ROW LEVEL SECURITY",
        # Per-person task email preferences (Sept 2026) - new table, same
        # belt-and-suspenders RLS enable as above.
        "ALTER TABLE task_notify_prefs ENABLE ROW LEVEL SECURITY",
        # Company Manager goes multi (Neil, Sep 22 call: "there can only be
        # one? ... we need to update that setting where it can be multiple").
        # manager_emails is the new source of truth (same mirror shape as
        # tasks.assignee_email/assignee_emails above); manager_email stays as
        # a mirror of manager_emails[0] for anything still reading the single
        # column. One-shot backfill carries every existing single manager
        # across so nobody's company manager silently disappears.
        "ALTER TABLE hr_entities ADD COLUMN IF NOT EXISTS manager_emails JSONB DEFAULT '[]'::jsonb",
        "UPDATE hr_entities SET manager_emails = to_jsonb(ARRAY[manager_email]) "
        "WHERE manager_email IS NOT NULL AND manager_email != '' "
        "AND (manager_emails IS NULL OR manager_emails = '[]'::jsonb)",
        # Physical/mailing address split (Neil, Sep 22 call: "add in physical
        # address, and then add in mailing address"). registered_address is
        # left as-is; physical_address is backfilled from it once, mailing_address
        # starts blank as a genuinely new field.
        "ALTER TABLE hr_entities ADD COLUMN IF NOT EXISTS physical_address VARCHAR DEFAULT ''",
        "ALTER TABLE hr_entities ADD COLUMN IF NOT EXISTS mailing_address VARCHAR DEFAULT ''",
        "UPDATE hr_entities SET physical_address = registered_address "
        "WHERE (physical_address IS NULL OR physical_address = '') "
        "AND registered_address IS NOT NULL AND registered_address != ''",
        # Mandatory/optional/half-day holiday types (Neil, Sep 22 call): a holiday
        # is Mandatory (everyone off, the original behavior), Optional (an
        # employee may choose to take it against a dedicated allowance instead of
        # casual/earned leave), or Half-day (shift ends early - Halloween, New
        # Year's Eve, Christmas Eve in the US). Payroll/leave consumption of this
        # field is a later, separate piece - today it's just captured and shown.
        "ALTER TABLE hr_company_holidays ADD COLUMN IF NOT EXISTS type VARCHAR DEFAULT 'mandatory'",
        # New table (hr_holiday_policies) - create_all builds it, but with RLS
        # disabled by default; belt-and-suspenders enable here per CLAUDE.md's
        # recurring-gap note (the backend bypasses RLS via DATABASE_URL, but a
        # table without it is fully exposed to anyone holding the public anon key).
        "ALTER TABLE hr_holiday_policies ENABLE ROW LEVEL SECURITY",
        # Policy ownership (Pranshu, Sep 22): "should be only editable by the
        # company by which it was created" - hr_holiday_policies already shipped
        # without this column, so it's a follow-up ADD rather than part of the
        # table's original create_all shape. Applying a policy stays open to
        # every company (that's the whole point of a shared library); editing/
        # deleting one is scoped to its creating company via auth.hr_scope, the
        # same way every other HR-admin surface is scoped.
        "ALTER TABLE hr_holiday_policies ADD COLUMN IF NOT EXISTS company_id VARCHAR DEFAULT ''",
        # Due-date accountability (Neil, Sep 24): every due-date move is logged
        # on the task, a push LATER of an agreed date counts as an extension,
        # and the requester/assignee can negotiate the target (task_due.py).
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS due_extension_count INTEGER DEFAULT 0",
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS due_history JSONB DEFAULT '[]'::jsonb",
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS due_agreement VARCHAR DEFAULT ''",
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS due_proposal JSONB",
        # Batched task emails (Neil, Sep 24) - new table, create_all builds it;
        # RLS enabled here per CLAUDE.md's recurring-gap note.
        "ALTER TABLE task_email_queue ENABLE ROW LEVEL SECURITY",
        # Timesheet review + Nexus Sign (Sep 2026): the company's HR contact
        # signs last and finalizes; an envelope carries what it belongs to; the
        # review table is new (RLS enabled per CLAUDE.md).
        "ALTER TABLE hr_entities ADD COLUMN IF NOT EXISTS hr_contact_email VARCHAR DEFAULT ''",
        "ALTER TABLE hr_sign_requests ADD COLUMN IF NOT EXISTS link_kind VARCHAR DEFAULT ''",
        "ALTER TABLE hr_sign_requests ADD COLUMN IF NOT EXISTS link_id VARCHAR DEFAULT ''",
        "ALTER TABLE timesheet_reviews ENABLE ROW LEVEL SECURITY",
        # Global work-site library (Neil, Sep 25): sites are one shared list and
        # each company picks its own from it (hr_company_work_sites, new table -
        # RLS per CLAUDE.md). Every site's old single-company tag becomes a link,
        # so no company loses a site; idempotent (deterministic id), and an
        # unlink clears the old tag so this can't re-add it on the next boot.
        "ALTER TABLE hr_company_work_sites ENABLE ROW LEVEL SECURITY",
        "INSERT INTO hr_company_work_sites (id, company_id, site_id, created_by, created_at) "
        "SELECT company || ':' || id, company, id, created_by, created_at "
        "FROM hr_work_sites WHERE company IS NOT NULL AND company <> '' "
        "ON CONFLICT (id) DO NOTHING",
        # Unshared changes to a PUBLISHED shift (Sep 28): an edit or removal
        # waits here until Publish, so staff keep seeing the shift meanwhile
        # instead of it vanishing (models.ScheduledShift).
        "ALTER TABLE scheduled_shifts ADD COLUMN IF NOT EXISTS pending_json TEXT DEFAULT ''",
        "ALTER TABLE scheduled_shifts ADD COLUMN IF NOT EXISTS pending_delete INTEGER DEFAULT 0",
        # Unpaid break minutes on shift presets and placed shifts (Sep 28), so
        # the schedule's hour totals are paid hours (models.Shift.break_min).
        "ALTER TABLE shifts ADD COLUMN IF NOT EXISTS break_min INTEGER DEFAULT 0",
        "ALTER TABLE scheduled_shifts ADD COLUMN IF NOT EXISTS break_min INTEGER DEFAULT 0",
        # Shift self-service requests (Sep 29): new table, RLS per CLAUDE.md.
        "ALTER TABLE shift_requests ENABLE ROW LEVEL SECURITY",
        # Shift activities + schedule day notes (Sep 29). Day notes are a new
        # table - RLS per CLAUDE.md.
        "ALTER TABLE scheduled_shifts ADD COLUMN IF NOT EXISTS activities_json TEXT DEFAULT ''",
        "ALTER TABLE schedule_day_notes ENABLE ROW LEVEL SECURITY",
        # A shift's own color, overriding its preset's (Sep 29).
        "ALTER TABLE scheduled_shifts ADD COLUMN IF NOT EXISTS color TEXT DEFAULT ''",
        # Group schedulers + staff availability (Sep 29). Availability is a
        # new table - RLS per CLAUDE.md.
        "ALTER TABLE shift_groups ADD COLUMN IF NOT EXISTS scheduler_emails TEXT DEFAULT ''",
        # Teams switcher (Sep 30): archive + the managers' own order.
        "ALTER TABLE shift_groups ADD COLUMN IF NOT EXISTS archived INTEGER DEFAULT 0",
        "ALTER TABLE shift_groups ADD COLUMN IF NOT EXISTS sort_order INTEGER DEFAULT 0",
        "ALTER TABLE shift_availability ENABLE ROW LEVEL SECURITY",
        # Accounting: memorized reports and reporting packages (Neil, Sep 25).
        # New tables - RLS per CLAUDE.md.
        "ALTER TABLE accounting_saved_reports ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE accounting_report_packages ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE accounting_user_prefs ENABLE ROW LEVEL SECURITY",
        # Personal Financial Statements (Neil, Sep 25). New tables - RLS per
        # CLAUDE.md; these hold the most sensitive records in Nexus.
        "ALTER TABLE pfs_profiles ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE pfs_lines ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE pfs_statements ENABLE ROW LEVEL SECURITY",
        # Leasing and monthly recurring income (Neil and Charmi, Sep 25). New
        # tables - RLS per CLAUDE.md.
        "ALTER TABLE leases ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE lease_rates ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE lease_months ENABLE ROW LEVEL SECURITY",
        # Confidential time off (Neil, Sep 29): the type, reason and decision
        # note show only to the requester and their approver.
        "ALTER TABLE time_off_requests ADD COLUMN IF NOT EXISTS confidential INTEGER DEFAULT 0",
        # Allowed work sites (Charmi, Sep 29): a person may punch at ANY of
        # several sites (JSON list of HrWorkSite ids; '' = every company site).
        # The old single work_site_id is still read as a one-site list.
        # site_set_by = a manager put this punch at a site by hand, so the
        # timecard keeps it instead of re-judging the punch's GPS.
        "ALTER TABLE nexus_employees ADD COLUMN IF NOT EXISTS work_site_ids TEXT DEFAULT ''",
        "ALTER TABLE time_punches ADD COLUMN IF NOT EXISTS site_set_by TEXT DEFAULT ''",
        # Timecard Notes column (Charmi, Sep 29) - new table, create_all builds
        # it; RLS per CLAUDE.md.
        "ALTER TABLE timecard_notes ENABLE ROW LEVEL SECURITY",
        # Work sites are set by address, not a map pin (Pranshu, Sep 30): when
        # the coordinates came from a searched, picked address. Blank on every
        # older site, so the UI asks for each to be re-checked once.
        "ALTER TABLE hr_work_sites ADD COLUMN IF NOT EXISTS address_verified_at TEXT DEFAULT ''",
        "ALTER TABLE hr_work_sites ADD COLUMN IF NOT EXISTS address_verified_by TEXT DEFAULT ''",
        # Work site placed from a pasted Google Maps link (Pranshu, Sep 30):
        # how the point was set, and the link itself as the record of it.
        "ALTER TABLE hr_work_sites ADD COLUMN IF NOT EXISTS location_source TEXT DEFAULT ''",
        "ALTER TABLE hr_work_sites ADD COLUMN IF NOT EXISTS map_link TEXT DEFAULT ''",
        # Accounting: when each person last opened the screen (Sep 30).
        "ALTER TABLE accounting_user_prefs ADD COLUMN IF NOT EXISTS last_opened_at TEXT DEFAULT ''",
        "ALTER TABLE accounting_user_prefs ADD COLUMN IF NOT EXISTS opens INTEGER DEFAULT 0",
        # Priority notifications (Neil, call of 09/29): 1 = the yellow bar across
        # the top until acted on; 0 = the bell.
        "ALTER TABLE nexus_notifications ADD COLUMN IF NOT EXISTS priority INTEGER DEFAULT 0",
        # Tickets (Neil, Sep 30): the requester's unread dot on Support (last
        # update by someone else vs. when they last opened it) and the written
        # resolution every resolve/close now requires.
        "ALTER TABLE task_tickets ADD COLUMN IF NOT EXISTS requester_update_at TEXT DEFAULT ''",
        "ALTER TABLE task_tickets ADD COLUMN IF NOT EXISTS requester_seen_at TEXT DEFAULT ''",
        "ALTER TABLE task_tickets ADD COLUMN IF NOT EXISTS resolution_note TEXT DEFAULT ''",
        # Closed notifications (Neil, 10/01): clearing moves a row to the
        # person's Closed list instead of deleting it; rows live 30 days.
        "ALTER TABLE nexus_notifications ADD COLUMN IF NOT EXISTS closed_by VARCHAR DEFAULT ''",
        # Tickets (Neil, Oct 1): who filed a ticket raised on someone else's
        # behalf - requester_email is who it is for.
        "ALTER TABLE task_tickets ADD COLUMN IF NOT EXISTS created_by_email TEXT DEFAULT ''",
        # Ticket departments come from the company's GLOBAL department list
        # (Neil, 10/01): ticket_departments is now only the Tickets module's
        # per-department settings, and `enabled` is whether intake offers it.
        "ALTER TABLE ticket_departments ADD COLUMN IF NOT EXISTS enabled BOOLEAN DEFAULT TRUE",
        # Shifts rebuild (Oct 2): a placed shift belongs to a scheduling group
        # (open shifts, day notes and publish key on it) and carries the zone
        # its times are in (models.ScheduledShift.group_id / timezone). The
        # grid and the reminder scan read one person's days, so the pair is
        # indexed together.
        "ALTER TABLE scheduled_shifts ADD COLUMN IF NOT EXISTS group_id TEXT DEFAULT ''",
        "ALTER TABLE scheduled_shifts ADD COLUMN IF NOT EXISTS timezone TEXT DEFAULT ''",
        "CREATE INDEX IF NOT EXISTS ix_scheduled_shifts_group_id ON scheduled_shifts (group_id)",
        "CREATE INDEX IF NOT EXISTS ix_scheduled_shifts_email_date ON scheduled_shifts (employee_email, work_date)",
        # Accounting > Reports > Flux Analysis explanation notes (Neil, 10/02).
        # New table - RLS per CLAUDE.md.
        "ALTER TABLE accounting_flux_notes ENABLE ROW LEVEL SECURITY",
        # Accounting (Oct 2): vendor / customer change requests and the monthly
        # payroll allocation runs. New tables - RLS per CLAUDE.md.
        "ALTER TABLE accounting_partner_changes ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE accounting_allocation_runs ENABLE ROW LEVEL SECURITY",
        # Time-tracking exemption is set on the role / access group in Settings >
        # Access, beside the screen-share exemption (Visesh, Oct 2).
        # payroll_rates.time_tracking_exempt stays as a record but is no longer read.
        "ALTER TABLE nexus_groups ADD COLUMN IF NOT EXISTS time_tracking_exempt INTEGER DEFAULT 0",
        # Accounting > Loans (Charmi and Neil, 10/06): amortization schedules
        # and stress scenarios per loan. New tables - RLS per CLAUDE.md.
        "ALTER TABLE accounting_loan_schedules ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE accounting_loan_stress_scenarios ENABLE ROW LEVEL SECURITY",
        # Accounting > MRE, monthly recurring expenses (Oct 6). New table - RLS
        # per CLAUDE.md.
        "ALTER TABLE recurring_expenses ENABLE ROW LEVEL SECURITY",
        # PFS (Charmi, 10/04): Affiliated Entities, the co-borrower's executive
        # profile, the per-file one-time codes and the file access log. New
        # tables - RLS per CLAUDE.md.
        "ALTER TABLE pfs_affiliates ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE pfs_profile_extras ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE pfs_access_challenges ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE pfs_access_log ENABLE ROW LEVEL SECURITY",
        # MRI rent roll (Charmi, Oct 6): the team's note per lease (who / when)
        # and how the lease was linked to its Intacct customer.
        "ALTER TABLE leases ADD COLUMN IF NOT EXISTS team_note VARCHAR DEFAULT ''",
        "ALTER TABLE leases ADD COLUMN IF NOT EXISTS team_note_by VARCHAR DEFAULT ''",
        "ALTER TABLE leases ADD COLUMN IF NOT EXISTS team_note_at VARCHAR DEFAULT ''",
        "ALTER TABLE leases ADD COLUMN IF NOT EXISTS link_source VARCHAR DEFAULT ''",
        # Accounting > Loans & Financing (Oct 6): interest account, original
        # principal, Internal / External and Egnyte folders per loan. New
        # table - RLS per CLAUDE.md.
        "ALTER TABLE accounting_loan_settings ENABLE ROW LEVEL SECURITY",
        # Marketing > Google Business Profile performance sync (Oct 2026)
        "ALTER TABLE marketing_integration_tokens ADD COLUMN IF NOT EXISTS perf_synced_at VARCHAR DEFAULT ''",
        "ALTER TABLE marketing_integration_tokens ADD COLUMN IF NOT EXISTS perf_error VARCHAR DEFAULT ''",
        "ALTER TABLE marketing_gbp_locations ADD COLUMN IF NOT EXISTS photo_count INTEGER DEFAULT 0",
        "ALTER TABLE marketing_gbp_locations ADD COLUMN IF NOT EXISTS last_photo_at VARCHAR DEFAULT ''",
        "ALTER TABLE marketing_gbp_locations ADD COLUMN IF NOT EXISTS excluded BOOLEAN DEFAULT FALSE",
        # Marketing > Google Business Profile (Oct 2026). New tables - RLS per
        # CLAUDE.md (the token table holds the sealed Google refresh token).
        "ALTER TABLE marketing_integration_tokens ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE marketing_gbp_locations ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE marketing_reviews ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE marketing_review_actions ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE marketing_listing_actions ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE marketing_gbp_daily ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE marketing_gbp_keywords ENABLE ROW LEVEL SECURITY",
        # Property Tickets (Neil, 10/05): a ticket's Asset Management property
        # (soft link + name snapshot), the walkthrough it was filed in, and its
        # maintenance vendor/cost. See property_links.py.
        "ALTER TABLE task_tickets ADD COLUMN IF NOT EXISTS property_asset_id VARCHAR DEFAULT ''",
        "ALTER TABLE task_tickets ADD COLUMN IF NOT EXISTS property_name VARCHAR DEFAULT ''",
        "ALTER TABLE task_tickets ADD COLUMN IF NOT EXISTS batch_id VARCHAR DEFAULT ''",
        "ALTER TABLE task_tickets ADD COLUMN IF NOT EXISTS maintenance_vendor VARCHAR DEFAULT ''",
        "ALTER TABLE task_tickets ADD COLUMN IF NOT EXISTS maintenance_cost VARCHAR DEFAULT ''",
        "CREATE INDEX IF NOT EXISTS ix_task_tickets_property_asset_id ON task_tickets (property_asset_id)",
        "CREATE INDEX IF NOT EXISTS ix_task_tickets_batch_id ON task_tickets (batch_id)",
        # Property Walkthrough (Neil, 10/05): one row per batch submit. New
        # table - RLS per CLAUDE.md (dev AND prod).
        "ALTER TABLE ticket_batches ENABLE ROW LEVEL SECURITY",
        # Property maintenance records + recurring services (Pranshu, 10/06):
        # a ticket raised from the property keeps it; a child ticket opened by
        # a recurring service points at its parent. Two new tables - RLS.
        "ALTER TABLE task_tickets ADD COLUMN IF NOT EXISTS property_locked INTEGER DEFAULT 0",
        "ALTER TABLE task_tickets ADD COLUMN IF NOT EXISTS parent_ticket_id VARCHAR DEFAULT ''",
        "ALTER TABLE task_tickets ADD COLUMN IF NOT EXISTS service_id VARCHAR DEFAULT ''",
        "CREATE INDEX IF NOT EXISTS ix_task_tickets_parent_ticket_id ON task_tickets (parent_ticket_id)",
        "ALTER TABLE ticket_maintenance_records ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE property_maintenance_services ENABLE ROW LEVEL SECURITY",
        # The record's cost in any world currency (ISO 4217), totals kept per currency.
        "ALTER TABLE ticket_maintenance_records ADD COLUMN IF NOT EXISTS currency VARCHAR DEFAULT 'USD'",
        # BOD/EOD to a Teams channel (Pranshu, 10/06): a group binds a group
        # chat OR a channel; each queued post records which it targets.
        "ALTER TABLE shift_groups ADD COLUMN IF NOT EXISTS teams_target VARCHAR DEFAULT 'chat'",
        "ALTER TABLE shift_groups ADD COLUMN IF NOT EXISTS teams_team_id VARCHAR DEFAULT ''",
        "ALTER TABLE shift_groups ADD COLUMN IF NOT EXISTS teams_team_name VARCHAR DEFAULT ''",
        "ALTER TABLE time_bod ADD COLUMN IF NOT EXISTS target_type VARCHAR DEFAULT 'chat'",
        # Marketing > Google Ads (Oct 2026). New tables - RLS per CLAUDE.md.
        "ALTER TABLE marketing_ads_accounts ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE marketing_ads_campaigns ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE marketing_ads_daily ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE marketing_ads_keywords ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE marketing_ad_budgets ENABLE ROW LEVEL SECURITY",
        # Ticket soft delete (Oct 6): DELETE /task-tickets/{id} marks the row
        # instead of dropping it and its conversation/files/activity; restore
        # is POST /task-tickets/{id}/restore. models.TaskTicket.deleted_at.
        "ALTER TABLE task_tickets ADD COLUMN IF NOT EXISTS deleted_at VARCHAR DEFAULT ''",
        "ALTER TABLE task_tickets ADD COLUMN IF NOT EXISTS deleted_by VARCHAR DEFAULT ''",
        "CREATE INDEX IF NOT EXISTS ix_task_tickets_deleted_at ON task_tickets (deleted_at)",
        # Ticket numbers / task codes that never repeat (Oct 2026): one row per
        # sequence, see code_sequence.py. New table - RLS per CLAUDE.md.
        "ALTER TABLE nexus_counters ENABLE ROW LEVEL SECURITY",
        # PFS Affiliated Entities: a role per borrower (Neil, Oct 7). models.PfsAffiliate.roles.
        "ALTER TABLE pfs_affiliates ADD COLUMN IF NOT EXISTS roles JSON",
        # Accounting > Loans (Charmi, Oct 7): the loan's product (Line of Credit
        # shows Draws) and the Stress Test's excluded loans; removed ledger
        # loans and the Stress Test's per-entity NOI basis / Addback. New
        # tables - RLS per CLAUDE.md.
        "ALTER TABLE accounting_loan_settings ADD COLUMN IF NOT EXISTS loan_type VARCHAR DEFAULT ''",
        "ALTER TABLE accounting_loan_settings ADD COLUMN IF NOT EXISTS stress_excluded BOOLEAN DEFAULT FALSE",
        "ALTER TABLE accounting_loan_dismissed ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE accounting_loan_stress_entities ENABLE ROW LEVEL SECURITY",
        # MRI (Charmi, Oct 7): one list of every recurring income source - a
        # lease, interest, a loan payment received, other - with a Type column.
        "ALTER TABLE leases ADD COLUMN IF NOT EXISTS income_type VARCHAR DEFAULT 'lease'",
        # Accounting > AMA, Asset Management Agreements (Priyanka, Oct 7). New
        # table - RLS per CLAUDE.md.
        "ALTER TABLE accounting_ama_agreements ENABLE ROW LEVEL SECURITY",
        # Job role -> Teams destination for BOD/EOD/break posts (Neil, Oct 7):
        # set on the role in Access, wins over the shift group's binding.
        # models.NexusGroup.bod_*.
        "ALTER TABLE nexus_groups ADD COLUMN IF NOT EXISTS bod_target VARCHAR DEFAULT 'chat'",
        "ALTER TABLE nexus_groups ADD COLUMN IF NOT EXISTS bod_chat_id VARCHAR DEFAULT ''",
        "ALTER TABLE nexus_groups ADD COLUMN IF NOT EXISTS bod_chat_name VARCHAR DEFAULT ''",
        "ALTER TABLE nexus_groups ADD COLUMN IF NOT EXISTS bod_team_id VARCHAR DEFAULT ''",
        "ALTER TABLE nexus_groups ADD COLUMN IF NOT EXISTS bod_team_name VARCHAR DEFAULT ''",
        # Microsoft 365 contact info kept in step both ways (Neil, Oct 7):
        # office phone, work street address, city, state, ZIP, plus the
        # three-way-merge base in m365_sync. models.NexusEmployee, m365_profile_sync.py.
        "ALTER TABLE nexus_employees ADD COLUMN IF NOT EXISTS office_phone VARCHAR DEFAULT ''",
        "ALTER TABLE nexus_employees ADD COLUMN IF NOT EXISTS other_phones JSON",   # person_phones.py (12/24/2026)
        "ALTER TABLE nexus_employees ADD COLUMN IF NOT EXISTS street_address VARCHAR DEFAULT ''",
        "ALTER TABLE nexus_employees ADD COLUMN IF NOT EXISTS city VARCHAR DEFAULT ''",
        "ALTER TABLE nexus_employees ADD COLUMN IF NOT EXISTS state VARCHAR DEFAULT ''",
        "ALTER TABLE nexus_employees ADD COLUMN IF NOT EXISTS postal_code VARCHAR DEFAULT ''",
        "ALTER TABLE nexus_employees ADD COLUMN IF NOT EXISTS m365_sync JSON",
        # Announcements (Essentials dashboard tiles, Oct 7). Two new tables -
        # RLS per CLAUDE.md. models.Announcement / AnnouncementRead,
        # routers/announcements.py.
        "ALTER TABLE nexus_announcements ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE nexus_announcement_reads ENABLE ROW LEVEL SECURITY",
        # Web Push (Frontline Reach, Neil 11/02/2026): a device's push subscription
        # and the outbox the bell feeds. New tables - RLS per CLAUDE.md.
        # models.NexusPushSubscription / NexusPushOutbox, push.py.
        "ALTER TABLE nexus_push_subscriptions ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE nexus_push_outbox ENABLE ROW LEVEL SECURITY",
        # iPhone push (APNs, Dec 2026): the app's device tokens (new table -
        # RLS per CLAUDE.md) and the bell's type / ref_id on each outbox row,
        # which the iPhone payload carries. models.NexusApnsDevice, apns.py.
        "ALTER TABLE nexus_apns_devices ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE nexus_push_outbox ADD COLUMN IF NOT EXISTS ntype VARCHAR DEFAULT ''",
        "ALTER TABLE nexus_push_outbox ADD COLUMN IF NOT EXISTS ref_id VARCHAR DEFAULT ''",
        # HR life events (Neil, Oct 8): hiring packet / promotion / separation
        # through Nexus Sign, filed to the person's Egnyte folder. New tables -
        # RLS per CLAUDE.md. models.HrPacketSetting, models.HrLifeEvent.
        "ALTER TABLE hr_packet_settings ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE hr_life_events ENABLE ROW LEVEL SECURITY",
        # Site model markup pins (Neil, Oct 11): new table - RLS per CLAUDE.md. models.SiteModelMarkup, routers/site_models.py.
        "ALTER TABLE site_model_markups ENABLE ROW LEVEL SECURITY",
        # Hiring intake (Neil, Oct 8): the job role a candidate applies for. models.HrCandidate.role_id.
        "ALTER TABLE hr_candidates ADD COLUMN IF NOT EXISTS role_id VARCHAR DEFAULT ''",
        # Interview scheduling (Neil, Oct 8): who the interview is with. models.HrInterview.
        "ALTER TABLE hr_interviews ADD COLUMN IF NOT EXISTS interviewer_emails JSON",
        # Questionnaire tied to the role (Neil, Oct 8), plus the General fallback. models.HrInterviewTemplate.
        "ALTER TABLE hr_interview_templates ADD COLUMN IF NOT EXISTS role_ids JSON",
        "ALTER TABLE hr_interview_templates ADD COLUMN IF NOT EXISTS is_general BOOLEAN DEFAULT FALSE",
        # End Interview merges everything (Neil, Oct 8): transcript retries, fill, score. models.HrInterview.followup_*.
        "ALTER TABLE hr_interviews ADD COLUMN IF NOT EXISTS followup_status VARCHAR DEFAULT ''",
        "ALTER TABLE hr_interviews ADD COLUMN IF NOT EXISTS followup_attempts INTEGER DEFAULT 0",
        "ALTER TABLE hr_interviews ADD COLUMN IF NOT EXISTS followup_next_at VARCHAR DEFAULT ''",
        "ALTER TABLE hr_interviews ADD COLUMN IF NOT EXISTS followup_note VARCHAR DEFAULT ''",
        # Offboarding scheduled for the last day (Pranshu, Oct 8). models.HrLifeEvent.apply_status.
        "ALTER TABLE hr_life_events ADD COLUMN IF NOT EXISTS apply_status VARCHAR DEFAULT ''",
        # Interview recording + transcript files (Pranshu, Oct 8). models.HrInterview.
        "ALTER TABLE hr_interviews ADD COLUMN IF NOT EXISTS online_meeting_id VARCHAR DEFAULT ''",
        "ALTER TABLE hr_interviews ADD COLUMN IF NOT EXISTS auto_record VARCHAR DEFAULT ''",
        "ALTER TABLE hr_interviews ADD COLUMN IF NOT EXISTS recording_status VARCHAR DEFAULT ''",
        "ALTER TABLE hr_interviews ADD COLUMN IF NOT EXISTS recording_attempts INTEGER DEFAULT 0",
        "ALTER TABLE hr_interviews ADD COLUMN IF NOT EXISTS recording_next_at VARCHAR DEFAULT ''",
        "ALTER TABLE hr_interviews ADD COLUMN IF NOT EXISTS recording_note VARCHAR DEFAULT ''",
        "ALTER TABLE hr_interviews ADD COLUMN IF NOT EXISTS recording_path VARCHAR DEFAULT ''",
        "ALTER TABLE hr_interviews ADD COLUMN IF NOT EXISTS recording_size INTEGER DEFAULT 0",
        "ALTER TABLE hr_interviews ADD COLUMN IF NOT EXISTS transcript_path VARCHAR DEFAULT ''",
        # A packet per job role (Pranshu, Oct 8). models.HrPacketSetting.role_ids.
        "ALTER TABLE hr_packet_settings ADD COLUMN IF NOT EXISTS role_ids JSONB DEFAULT '[]'::jsonb",
        "ALTER TABLE timecard_notes ADD COLUMN IF NOT EXISTS employee_note VARCHAR DEFAULT ''",
        "ALTER TABLE timecard_notes ADD COLUMN IF NOT EXISTS employee_note_at VARCHAR DEFAULT ''",
        "ALTER TABLE nexus_groups ADD COLUMN IF NOT EXISTS created_from VARCHAR DEFAULT ''",
        "ALTER TABLE nexus_employees ADD COLUMN IF NOT EXISTS backup_manager_email VARCHAR DEFAULT ''",
        "ALTER TABLE punch_requests ADD COLUMN IF NOT EXISTS category VARCHAR DEFAULT ''",
        "ALTER TABLE changelog_seen ADD COLUMN IF NOT EXISTS banner_seen_at VARCHAR DEFAULT ''",
        "ALTER TABLE task_custom_fields ADD COLUMN IF NOT EXISTS required_project_ids JSONB DEFAULT '[]'::jsonb",
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS subtask_order VARCHAR DEFAULT ''",
        "ALTER TABLE task_projects ADD COLUMN IF NOT EXISTS time_tracking VARCHAR DEFAULT ''",
        "ALTER TABLE task_sections ADD COLUMN IF NOT EXISTS custom BOOLEAN DEFAULT FALSE",
        # Indexes the hot reads were missing (Oct 13). create_all never adds an
        # index to a table that already exists, so these lines are what reach
        # dev and prod; the names are the ones index=True gives the model
        # columns. audit_logs: the items activity feed sorts by timestamp and
        # every reader filters resource_type. work_email is NOT unique yet -
        # rows differing by case or spaces would fail the build at startup.
        # Plain CREATE INDEX, not CONCURRENTLY: every worker runs this list at
        # boot through the pooler under a 25 s statement_timeout, and a
        # CONCURRENTLY build cut short leaves an INVALID index that IF NOT
        # EXISTS then skips forever.
        'CREATE INDEX IF NOT EXISTS ix_audit_logs_timestamp ON audit_logs ("timestamp")',
        "CREATE INDEX IF NOT EXISTS ix_audit_logs_resource_type ON audit_logs (resource_type)",
        "CREATE INDEX IF NOT EXISTS ix_nexus_employees_work_email ON nexus_employees (work_email)",
        "CREATE INDEX IF NOT EXISTS ix_hr_sign_parties_token ON hr_sign_parties (token)",
        "CREATE INDEX IF NOT EXISTS ix_time_punches_local_date ON time_punches (local_date)",
        "ALTER TABLE ops_competitors ADD COLUMN IF NOT EXISTS lat DOUBLE PRECISION",
        "ALTER TABLE ops_competitors ADD COLUMN IF NOT EXISTS lng DOUBLE PRECISION",
        "ALTER TABLE ops_competitors ADD COLUMN IF NOT EXISTS osm_id VARCHAR DEFAULT ''",
        "ALTER TABLE ops_competitors ADD COLUMN IF NOT EXISTS rates_url VARCHAR DEFAULT ''",
        "ALTER TABLE ops_competitors ADD COLUMN IF NOT EXISTS last_checked_at VARCHAR DEFAULT ''",
        "ALTER TABLE ops_competitors ADD COLUMN IF NOT EXISTS last_status VARCHAR DEFAULT ''",
        "ALTER TABLE ops_competitors ADD COLUMN IF NOT EXISTS last_detail VARCHAR DEFAULT ''",
        "ALTER TABLE ops_competitors ADD COLUMN IF NOT EXISTS watch BOOLEAN DEFAULT TRUE",
        # Weather Call (Oct 2026): a group's work site, deciders and switch. models.ShiftGroup.
        "ALTER TABLE shift_groups ADD COLUMN IF NOT EXISTS work_site_id VARCHAR DEFAULT ''",
        "ALTER TABLE shift_groups ADD COLUMN IF NOT EXISTS weather_decider_emails TEXT DEFAULT ''",
        "ALTER TABLE shift_groups ADD COLUMN IF NOT EXISTS weather_alerts INTEGER DEFAULT 1",
        # Weather Call (Oct 2026): what a weather call did to a placed shift. models.ScheduledShift.
        "ALTER TABLE scheduled_shifts ADD COLUMN IF NOT EXISTS weather_status VARCHAR DEFAULT ''",
        "ALTER TABLE scheduled_shifts ADD COLUMN IF NOT EXISTS weather_decision_id VARCHAR DEFAULT ''",
        "ALTER TABLE scheduled_shifts ADD COLUMN IF NOT EXISTS original_start_hhmm VARCHAR DEFAULT ''",
        "ALTER TABLE scheduled_shifts ADD COLUMN IF NOT EXISTS original_end_hhmm VARCHAR DEFAULT ''",
        "ALTER TABLE scheduled_shifts ADD COLUMN IF NOT EXISTS original_label VARCHAR DEFAULT ''",
        "ALTER TABLE scheduled_shifts ADD COLUMN IF NOT EXISTS original_work_date VARCHAR DEFAULT ''",
        # Automation engine (Oct 2026). models.TaskAutomationRule conditions + run counters.
        "ALTER TABLE task_automation_rules ADD COLUMN IF NOT EXISTS conditions JSONB DEFAULT '[]'::jsonb",
        "ALTER TABLE task_automation_rules ADD COLUMN IF NOT EXISTS run_count INTEGER DEFAULT 0",
        "ALTER TABLE task_automation_rules ADD COLUMN IF NOT EXISTS last_run_at VARCHAR DEFAULT ''",
        # Checklists (Oct 2026). models.Task.checklist_total / checklist_done.
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS checklist_total INTEGER DEFAULT 0",
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS checklist_done INTEGER DEFAULT 0",
        # Comment threads, reactions, assigned comments (Oct 2026). models.TaskComment.
        "ALTER TABLE task_comments ADD COLUMN IF NOT EXISTS parent_id VARCHAR DEFAULT ''",
        "ALTER TABLE task_comments ADD COLUMN IF NOT EXISTS reactions JSONB DEFAULT '{}'::jsonb",
        "ALTER TABLE task_comments ADD COLUMN IF NOT EXISTS assignee_email VARCHAR DEFAULT ''",
        "ALTER TABLE task_comments ADD COLUMN IF NOT EXISTS resolved_at VARCHAR DEFAULT ''",
        "ALTER TABLE task_comments ADD COLUMN IF NOT EXISTS resolved_by VARCHAR DEFAULT ''",
        "CREATE INDEX IF NOT EXISTS ix_task_comments_parent_id ON task_comments (parent_id)",
        # Project default view + shared dashboard charts (Oct 2026). models.TaskProject.
        "ALTER TABLE task_projects ADD COLUMN IF NOT EXISTS default_view JSONB",
        "ALTER TABLE task_projects ADD COLUMN IF NOT EXISTS shared_charts JSONB DEFAULT '[]'::jsonb",
        # Project icon (Oct 15 2026). models.TaskProject.icon.
        "ALTER TABLE task_projects ADD COLUMN IF NOT EXISTS icon VARCHAR DEFAULT ''",
        # Time entries (Oct 2026). models.Task.time_entry_count.
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS time_entry_count INTEGER DEFAULT 0",
        "CREATE UNIQUE INDEX IF NOT EXISTS ux_task_time_running ON task_time_entries (person_email) WHERE ended_at = ''",
        # Role change approvals (Pranshu, Oct 13). New table - RLS per CLAUDE.md. models.HrRoleChangeRequest.
        "ALTER TABLE hr_role_change_requests ENABLE ROW LEVEL SECURITY",
        # Pay-printing envelopes need Pay & Benefits to download (Oct 14). models.HrSignRequest.prints_pay.
        "ALTER TABLE hr_sign_requests ADD COLUMN IF NOT EXISTS prints_pay INTEGER DEFAULT 0",
        # Where the sealed copy was filed in Egnyte (Oct 31 2026). models.HrSignRequest.egnyte_filed_path.
        "ALTER TABLE hr_sign_requests ADD COLUMN IF NOT EXISTS egnyte_filed_path VARCHAR DEFAULT ''",
        # Template Publish (Oct 14). models.DocTemplate.published_*.
        "ALTER TABLE doc_templates ADD COLUMN IF NOT EXISTS published_version INTEGER DEFAULT 0",
        "ALTER TABLE doc_templates ADD COLUMN IF NOT EXISTS published_meta JSONB DEFAULT '{}'::jsonb",
        "ALTER TABLE doc_templates ADD COLUMN IF NOT EXISTS published_by VARCHAR DEFAULT ''",
        "ALTER TABLE doc_templates ADD COLUMN IF NOT EXISTS published_at VARCHAR DEFAULT ''",
        # HR packets built from Documents (Oct 14). models.HrPacketSetting / HrEntity.signatory_email.
        "ALTER TABLE hr_packet_settings ADD COLUMN IF NOT EXISTS name VARCHAR DEFAULT ''",
        "ALTER TABLE hr_packet_settings ADD COLUMN IF NOT EXISTS engine VARCHAR DEFAULT 'pdf'",
        "ALTER TABLE hr_packet_settings ADD COLUMN IF NOT EXISTS doc_template_ids JSONB DEFAULT '[]'::jsonb",
        "ALTER TABLE hr_packet_settings ADD COLUMN IF NOT EXISTS flow JSONB DEFAULT '[]'::jsonb",
        "ALTER TABLE hr_packet_settings ADD COLUMN IF NOT EXISTS verify_role VARCHAR DEFAULT 'hr'",
        "ALTER TABLE hr_packet_settings ADD COLUMN IF NOT EXISTS verify_distinct INTEGER DEFAULT 0",
        "ALTER TABLE hr_packet_settings ADD COLUMN IF NOT EXISTS letterhead_id VARCHAR DEFAULT ''",
        "ALTER TABLE hr_packet_settings ADD COLUMN IF NOT EXISTS pay_mode VARCHAR DEFAULT ''",
        "ALTER TABLE hr_entities ADD COLUMN IF NOT EXISTS signatory_email VARCHAR DEFAULT ''",
        # HR packets: review, verify, send (Oct 14). models.HrLifeEvent / Document.
        "ALTER TABLE hr_life_events ADD COLUMN IF NOT EXISTS documents JSONB DEFAULT '[]'::jsonb",
        "ALTER TABLE hr_life_events ADD COLUMN IF NOT EXISTS pay_values JSONB DEFAULT '{}'::jsonb",
        "ALTER TABLE hr_life_events ADD COLUMN IF NOT EXISTS intake JSONB DEFAULT '{}'::jsonb",
        "ALTER TABLE hr_life_events ADD COLUMN IF NOT EXISTS verified_by VARCHAR DEFAULT ''",
        "ALTER TABLE hr_life_events ADD COLUMN IF NOT EXISTS verified_at VARCHAR DEFAULT ''",
        "ALTER TABLE documents ADD COLUMN IF NOT EXISTS life_event_id VARCHAR DEFAULT ''",
        "ALTER TABLE documents ADD COLUMN IF NOT EXISTS candidate_id VARCHAR DEFAULT ''",
        "CREATE INDEX IF NOT EXISTS ix_documents_life_event_id ON documents (life_event_id)",
        # The candidate's details link (Oct 14). models.HrLifeEvent.intake_*.
        "ALTER TABLE hr_life_events ADD COLUMN IF NOT EXISTS intake_token_hash VARCHAR DEFAULT ''",
        "ALTER TABLE hr_life_events ADD COLUMN IF NOT EXISTS intake_expires_on VARCHAR DEFAULT ''",
        "ALTER TABLE hr_life_events ADD COLUMN IF NOT EXISTS intake_sent_at VARCHAR DEFAULT ''",
        "ALTER TABLE hr_life_events ADD COLUMN IF NOT EXISTS intake_submitted_at VARCHAR DEFAULT ''",
        "CREATE INDEX IF NOT EXISTS ix_hr_life_events_intake_token_hash ON hr_life_events (intake_token_hash)",
        # Packet Details Form + Signs Once (Oct 14). models.HrPacketSetting.
        "ALTER TABLE hr_packet_settings ADD COLUMN IF NOT EXISTS details_form JSONB DEFAULT '[]'::jsonb",
        "ALTER TABLE hr_packet_settings ADD COLUMN IF NOT EXISTS saved_signatures JSONB DEFAULT '[]'::jsonb",
        # Offer letters and packets picked by where the person works (Oct 14).
        "ALTER TABLE hr_packet_settings ADD COLUMN IF NOT EXISTS country VARCHAR DEFAULT ''",
        # Packets assembled from building blocks: a team's / role's documents (Oct 14).
        "ALTER TABLE hr_packet_settings ADD COLUMN IF NOT EXISTS extra_docs JSONB DEFAULT '[]'::jsonb",
        # Tasks from tickets (Oct 14 2026). models.Task.source_ticket_id.
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS source_ticket_id VARCHAR DEFAULT ''",
        "CREATE INDEX IF NOT EXISTS ix_tasks_source_ticket_id ON tasks (source_ticket_id)",
        # Save as Template (Oct 14 2026). models.TaskTemplate.
        "ALTER TABLE task_templates ADD COLUMN IF NOT EXISTS subtasks JSONB DEFAULT '[]'::jsonb",
        "ALTER TABLE task_templates ADD COLUMN IF NOT EXISTS checklist JSONB DEFAULT '[]'::jsonb",
        "ALTER TABLE task_templates ADD COLUMN IF NOT EXISTS source_task_id VARCHAR DEFAULT ''",
        "ALTER TABLE task_templates ADD COLUMN IF NOT EXISTS created_by VARCHAR DEFAULT ''",
        # PFS guarantor dropdown order (Neil, Oct 14). models.PfsProfile.sort_order.
        "ALTER TABLE pfs_profiles ADD COLUMN IF NOT EXISTS sort_order INTEGER DEFAULT 0",
        # MRE frequency period, variance and vendor details (Oct 14). models.RecurringExpense.
        "ALTER TABLE recurring_expenses ADD COLUMN IF NOT EXISTS frequency_months INTEGER DEFAULT 0",
        "ALTER TABLE recurring_expenses ADD COLUMN IF NOT EXISTS variance_pct INTEGER DEFAULT 0",
        "ALTER TABLE recurring_expenses ADD COLUMN IF NOT EXISTS account_number VARCHAR DEFAULT ''",
        "ALTER TABLE recurring_expenses ADD COLUMN IF NOT EXISTS account_details VARCHAR DEFAULT ''",
        "ALTER TABLE recurring_expenses ADD COLUMN IF NOT EXISTS contact_info VARCHAR DEFAULT ''",
        # Flux review status (Charmi, Oct 15). models.AccountingFluxNote.closed_*.
        "ALTER TABLE accounting_flux_notes ADD COLUMN IF NOT EXISTS closed BOOLEAN DEFAULT FALSE",
        "ALTER TABLE accounting_flux_notes ADD COLUMN IF NOT EXISTS closed_by VARCHAR DEFAULT ''",
        "ALTER TABLE accounting_flux_notes ADD COLUMN IF NOT EXISTS closed_at VARCHAR DEFAULT ''",
        # Add Time (Oct 14): the punches one manager batch wrote together share
        # an id, so the batch can be undone as one.
        "ALTER TABLE time_punches ADD COLUMN IF NOT EXISTS batch_id TEXT DEFAULT ''",
        "CREATE INDEX IF NOT EXISTS ix_time_punches_batch_id ON time_punches (batch_id)",
        # Cubby -> Supabase (Operations, Oct 15). New tables - RLS per CLAUDE.md. models.Cubby*.
        "ALTER TABLE cubby_facilities ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE cubby_units ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE cubby_rentals ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE cubby_customers ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE cubby_payments ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE cubby_leads ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE cubby_receivables ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE cubby_tasks ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE cubby_sync_runs ENABLE ROW LEVEL SECURITY",
        # MRI Lease Term is a pick, not text (Charmi + Neil, Oct 15): annual |
        # month_to_month | custom, and the months it runs. models.Lease.term_*.
        "ALTER TABLE leases ADD COLUMN IF NOT EXISTS term_type VARCHAR DEFAULT ''",
        "ALTER TABLE leases ADD COLUMN IF NOT EXISTS term_months INTEGER",
        # Accounting > AMA, Ask My Accountant (Neil, 10/15). Three new tables -
        # RLS per CLAUDE.md. models.AccountingAmaThread / AccountingAmaMessage /
        # AccountingAmaSetting, routers/accounting_ask.py.
        "ALTER TABLE accounting_ama_threads ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE accounting_ama_messages ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE accounting_ama_settings ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE accounting_ama_card_memos ENABLE ROW LEVEL SECURITY",
        # Shifts Phase 0 (Oct 14): shift types and groups per company ('' =
        # shared with every company). models.Shift / ShiftGroup.company_id.
        "ALTER TABLE shifts ADD COLUMN IF NOT EXISTS company_id VARCHAR DEFAULT ''",
        "ALTER TABLE shift_groups ADD COLUMN IF NOT EXISTS company_id VARCHAR DEFAULT ''",
        # Shifts Phase 3a (Oct 14): Outlook calendar opt-out and the subscribe-link salt. models.NexusPersonPref.
        "ALTER TABLE nexus_person_prefs ADD COLUMN IF NOT EXISTS shift_calendar INTEGER DEFAULT 1",
        "ALTER TABLE nexus_person_prefs ADD COLUMN IF NOT EXISTS ical_salt VARCHAR DEFAULT ''",
        # Profile > Date Format (Oct 20). models.NexusPersonPref.
        "ALTER TABLE nexus_person_prefs ADD COLUMN IF NOT EXISTS date_format VARCHAR DEFAULT ''",
        # Shifts Phase 3a review (Oct 15): failed sync tries per queued row. models.ShiftCalendarEvent.
        "ALTER TABLE shift_calendar_events ADD COLUMN IF NOT EXISTS attempts INTEGER DEFAULT 0",
        # Hiring board (Neil, Oct 14): expected interview date, rejected -> inactive.
        "ALTER TABLE hr_candidates ADD COLUMN IF NOT EXISTS expected_interview_on VARCHAR DEFAULT ''",
        "ALTER TABLE hr_candidates ADD COLUMN IF NOT EXISTS rejected_at VARCHAR DEFAULT ''",
        "ALTER TABLE hr_candidates ADD COLUMN IF NOT EXISTS inactive_at VARCHAR DEFAULT ''",
        # One notes timeline per candidate (Oct 14): plain notes in hr_stage_events.
        "ALTER TABLE hr_stage_events ADD COLUMN IF NOT EXISTS kind VARCHAR DEFAULT ''",
        # The screening task per candidate (Oct 14). models.HrCandidate.screen_task_id.
        "ALTER TABLE hr_candidates ADD COLUMN IF NOT EXISTS screen_task_id VARCHAR DEFAULT ''",
        # Overdue ticket reminders (Oct 15 2026). models.TaskTicket.overdue_reminder.
        "ALTER TABLE task_tickets ADD COLUMN IF NOT EXISTS overdue_reminder JSONB DEFAULT '{}'::jsonb",
        # Approver delegation (Oct 17 2026) - a new table: explicit RLS on top
        # of the _enable_rls_everywhere sweep. models.ApprovalDelegation.
        "ALTER TABLE approval_delegations ENABLE ROW LEVEL SECURITY",
        # What's New replies, mentions and "since your last visit" (Oct 16 2026).
        "ALTER TABLE task_changelog_comments ADD COLUMN IF NOT EXISTS parent_id VARCHAR DEFAULT ''",
        "ALTER TABLE task_changelog_comments ADD COLUMN IF NOT EXISTS mentions JSONB DEFAULT '[]'::jsonb",
        "ALTER TABLE changelog_seen ADD COLUMN IF NOT EXISTS prev_seen_at VARCHAR DEFAULT ''",
        # What's New: request statuses and tour completions (Oct 18 2026).
        "ALTER TABLE changelog_feedback ADD COLUMN IF NOT EXISTS status VARCHAR DEFAULT ''",
        "ALTER TABLE changelog_feedback ADD COLUMN IF NOT EXISTS status_note TEXT DEFAULT ''",
        "ALTER TABLE changelog_feedback ADD COLUMN IF NOT EXISTS status_by VARCHAR DEFAULT ''",
        "ALTER TABLE changelog_feedback ADD COLUMN IF NOT EXISTS status_at VARCHAR DEFAULT ''",
        "ALTER TABLE changelog_feedback ADD COLUMN IF NOT EXISTS shipped_entry_id VARCHAR DEFAULT ''",
        "ALTER TABLE changelog_feedback ADD COLUMN IF NOT EXISTS notified_status VARCHAR DEFAULT ''",
        "ALTER TABLE changelog_feedback ADD COLUMN IF NOT EXISTS module VARCHAR DEFAULT ''",
        "ALTER TABLE changelog_entry_views ADD COLUMN IF NOT EXISTS tour_done_at VARCHAR DEFAULT ''",
        # Expense reimbursements (Oct 18 2026) - a new table: explicit RLS on
        # top of the _enable_rls_everywhere sweep. models.ExpenseReimbursement.
        "ALTER TABLE expense_reimbursements ENABLE ROW LEVEL SECURITY",
        # Ticket email retries resend the first render (Oct 18 2026). models.TicketEmailLog.
        "ALTER TABLE ticket_email_log ADD COLUMN IF NOT EXISTS actor_email VARCHAR DEFAULT ''",
        "ALTER TABLE ticket_email_log ADD COLUMN IF NOT EXISTS html TEXT DEFAULT ''",
        # Honest SLA (Oct 2026, ticket_sla.py). models.TaskTicket.
        "ALTER TABLE task_tickets ADD COLUMN IF NOT EXISTS sla_due_at VARCHAR DEFAULT ''",
        "ALTER TABLE task_tickets ADD COLUMN IF NOT EXISTS first_response_due_at VARCHAR DEFAULT ''",
        "ALTER TABLE task_tickets ADD COLUMN IF NOT EXISTS first_response_at VARCHAR DEFAULT ''",
        "ALTER TABLE task_tickets ADD COLUMN IF NOT EXISTS sla_paused_at VARCHAR DEFAULT ''",
        "ALTER TABLE task_tickets ADD COLUMN IF NOT EXISTS sla_paused_min INTEGER DEFAULT 0",
        "ALTER TABLE task_tickets ADD COLUMN IF NOT EXISTS sla_fr_alerted_at VARCHAR DEFAULT ''",
        "ALTER TABLE task_tickets ADD COLUMN IF NOT EXISTS sla_res_alerted_at VARCHAR DEFAULT ''",
        # Ticket default assignee per department (Oct 2026, ticket_auto_assign.py). models.TicketDepartment.
        "ALTER TABLE ticket_departments ADD COLUMN IF NOT EXISTS default_assignee_email VARCHAR DEFAULT ''",
        # Ticket saved replies (Oct 2026) - a new table: explicit RLS on top of
        # the _enable_rls_everywhere sweep. models.TicketSavedReply.
        "ALTER TABLE ticket_saved_replies ENABLE ROW LEVEL SECURITY",
        # A decided punch-fix request cleared from the employee's list (Oct 19). models.PunchRequest.
        "ALTER TABLE punch_requests ADD COLUMN IF NOT EXISTS employee_dismissed_at VARCHAR DEFAULT ''",
        # Leave balances (Oct 19 2026, leave_balances.py): the person's policy,
        # and the ledger - a new table, explicit RLS. models.LeaveLedgerEntry.
        "ALTER TABLE nexus_employees ADD COLUMN IF NOT EXISTS leave_policy VARCHAR DEFAULT ''",
        "ALTER TABLE leave_ledger ENABLE ROW LEVEL SECURITY",
        # StorTrack into Market Rates (Oct 2026, ops_stortrack.py). models.OpsCompetitor / OpsCompetitorRate.
        "ALTER TABLE ops_competitors ADD COLUMN IF NOT EXISTS stortrack_key VARCHAR DEFAULT ''",
        "CREATE INDEX IF NOT EXISTS ix_ops_competitors_stortrack_key ON ops_competitors (stortrack_key)",
        "ALTER TABLE ops_competitor_rates ADD COLUMN IF NOT EXISTS online_cents INTEGER",
        "ALTER TABLE ops_competitor_rates ADD COLUMN IF NOT EXISTS promo_cents INTEGER",
        "ALTER TABLE ops_competitor_rates ADD COLUMN IF NOT EXISTS climate BOOLEAN",
        "ALTER TABLE ops_competitor_rates ADD COLUMN IF NOT EXISTS drive_up BOOLEAN",
        "ALTER TABLE ops_competitor_rates ADD COLUMN IF NOT EXISTS elevator BOOLEAN",
        "ALTER TABLE ops_competitor_rates ADD COLUMN IF NOT EXISTS space_type VARCHAR DEFAULT ''",
        # Rate Management (Oct 20 2026, ops_rate_mgmt.py) - two new tables, explicit RLS. models.OpsRateDraft / OpsRatePush.
        "ALTER TABLE ops_rate_drafts ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE ops_rate_pushes ENABLE ROW LEVEL SECURITY",
        # Operations > Revenue Management (Oct 20 2026, ops_revenue.py) - new
        # tables, explicit RLS. models.OpsRevenueStrategy / Batch / Change / Audit.
        "ALTER TABLE ops_revenue_strategies ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE ops_revenue_batches ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE ops_revenue_changes ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE ops_revenue_audit ENABLE ROW LEVEL SECURITY",
        # Revenue Management tenant notes (Oct 28 2026 call, B16) - models.OpsTenantComment.
        "ALTER TABLE ops_tenant_comments ENABLE ROW LEVEL SECURITY",
        # Third-party managed properties (Operations, Oct 20 2026): CubeSmart's
        # SRE Summary, Daily Flash and rent roll. Five new tables - RLS per
        # CLAUDE.md. third_party_models.py.
        "ALTER TABLE third_party_properties ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE third_party_sre_months ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE third_party_flash_days ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE third_party_rent_rolls ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE third_party_imports ENABLE ROW LEVEL SECURITY",
        # Ticket -> property unit (Neil, Ops review Oct 20): the unit (or
        # "Common Area") a property ticket is about. ticket_property_link.py.
        "ALTER TABLE task_tickets ADD COLUMN IF NOT EXISTS property_unit VARCHAR DEFAULT ''",
        # Operations > Reports (Oct 20 2026, ops_reports.py / ops_report_builder.py):
        # new tables, explicit RLS. models.OpsReportCache, models.OpsSavedReport.
        "ALTER TABLE ops_report_cache ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE ops_saved_reports ENABLE ROW LEVEL SECURITY",
        # Scheduled catalog reports (Oct 20 2026, ops_report_schedules.py): new
        # table, explicit RLS. models.OpsReportSchedule.
        "ALTER TABLE ops_report_schedules ENABLE ROW LEVEL SECURITY",
        # Email to ticket (Oct 2026, ticket_inbound.py): how a ticket arrived
        # (models.TaskTicket.source), and the inbound log - a new table:
        # explicit RLS on top of the sweep. models.TicketInboundEmail.
        "ALTER TABLE task_tickets ADD COLUMN IF NOT EXISTS source VARCHAR DEFAULT ''",
        "ALTER TABLE ticket_inbound_email ENABLE ROW LEVEL SECURITY",
        # A reply is matched back to its ticket by threading header when the
        # signed address did not survive - a lookup per inbound message.
        "CREATE INDEX IF NOT EXISTS ix_ticket_email_log_imid ON ticket_email_log (internet_message_id)",
        "CREATE INDEX IF NOT EXISTS ix_ticket_email_log_conv ON ticket_email_log (conversation_id)",
        # Inbound mail: what Exchange said about the sender (mail_inbound.auth_verdict).
        "ALTER TABLE task_inbound_email ADD COLUMN IF NOT EXISTS auth_summary VARCHAR DEFAULT ''",
        "ALTER TABLE ticket_inbound_email ADD COLUMN IF NOT EXISTS auth_summary VARCHAR DEFAULT ''",
        # Ticket Reports (Oct 2026, ticket_reports.py): the weekly email's
        # per-person opt-out, and its send log - a new table, explicit RLS.
        # models.NexusPersonPref / TicketReportEmailLog.
        "ALTER TABLE nexus_person_prefs ADD COLUMN IF NOT EXISTS ticket_weekly_report INTEGER",
        "ALTER TABLE ticket_report_email_log ENABLE ROW LEVEL SECURITY",
        # Tickets <-> equipment (Oct 2026, routers/ticket_items.py) - a new
        # table: explicit RLS on top of the sweep. models.TicketItemLink.
        "ALTER TABLE ticket_item_links ENABLE ROW LEVEL SECURITY",
        # Ticket AI (Oct 2026, ticket_ai.py): cached AI Summaries - a new
        # table, explicit RLS. models.TicketAiSummary.
        "ALTER TABLE ticket_ai_summaries ENABLE ROW LEVEL SECURITY",
        # Operations > Pricing Insights (Oct 20 2026, cubby_pricing.py /
        # ops_insights.py): Cubby's pricing groups, discounts, value pricing
        # strategies, our rate change history and tracked ECRIs - new tables,
        # explicit RLS. models.CubbyPricingGroup / CubbyDiscount /
        # CubbyValuePricingStrategy / CubbyRateHistory / CubbyRentChange.
        "ALTER TABLE cubby_pricing_groups ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE cubby_discounts ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE cubby_value_pricing_strategies ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE cubby_rate_history ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE cubby_rent_changes ENABLE ROW LEVEL SECURITY",
        # Unified audit log (Oct 20 2026, audit_capture.py / routers/audit_events.py):
        # the request id that joins a request row to its field-level changes, and
        # module / kind / acting_as filled for new rows so the feed filters on an
        # index. audit_changes is a new table - explicit RLS on top of the sweep.
        # The keyset indexes serve "newest first" per module / person / resource.
        "ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS request_id VARCHAR DEFAULT ''",
        "ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS module VARCHAR DEFAULT ''",
        "ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS kind VARCHAR DEFAULT ''",
        "ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS acting_as VARCHAR DEFAULT ''",
        "CREATE INDEX IF NOT EXISTS ix_audit_logs_request_id ON audit_logs (request_id) WHERE request_id <> ''",
        'CREATE INDEX IF NOT EXISTS ix_audit_logs_ts_id ON audit_logs ("timestamp" DESC, id DESC)',
        """CREATE INDEX IF NOT EXISTS ix_audit_logs_module_ts ON audit_logs (module, "timestamp" DESC) WHERE module <> ''""",
        'CREATE INDEX IF NOT EXISTS ix_audit_logs_user_ts ON audit_logs (user_email, "timestamp" DESC)',
        'CREATE INDEX IF NOT EXISTS ix_audit_logs_rtype_ts ON audit_logs (resource_type, "timestamp" DESC)',
        "ALTER TABLE audit_changes ENABLE ROW LEVEL SECURITY",
        # Mark an Issue on the Map (Oct 20 2026) - models.SiteModelMarkup, ticket_map_spot.py.
        "ALTER TABLE site_model_markups ADD COLUMN IF NOT EXISTS radius FLOAT DEFAULT 0",
        "ALTER TABLE site_model_markups ADD COLUMN IF NOT EXISTS outline TEXT DEFAULT ''",
        "ALTER TABLE site_model_markups ADD COLUMN IF NOT EXISTS lat FLOAT",
        "ALTER TABLE site_model_markups ADD COLUMN IF NOT EXISTS lng FLOAT",
        "ALTER TABLE site_model_markups ADD COLUMN IF NOT EXISTS place VARCHAR DEFAULT ''",
        "ALTER TABLE site_model_markups ADD COLUMN IF NOT EXISTS updated_at VARCHAR DEFAULT ''",
        # Links departments (Neil, Oct 21 2026) - see the matching sqlite
        # migration: Storage -> Operations everywhere, plus Human Resources
        # and Marketing. The JSON list is rebuilt element by element (jsonb
        # casts, so the column's json/jsonb history does not matter).
        "UPDATE external_link_taxonomy SET name = 'Operations' WHERE kind = 'department' AND lower(name) = 'storage' AND NOT EXISTS (SELECT 1 FROM external_link_taxonomy t2 WHERE t2.kind = 'department' AND lower(t2.name) = 'operations')",
        "DELETE FROM external_link_taxonomy WHERE kind = 'department' AND lower(name) = 'storage'",
        "INSERT INTO external_link_taxonomy (id,kind,name,sort_order,created_at) SELECT 'dept-human-resources','department','Human Resources',5,'' WHERE NOT EXISTS (SELECT 1 FROM external_link_taxonomy WHERE kind='department' AND lower(name)='human resources')",
        "INSERT INTO external_link_taxonomy (id,kind,name,sort_order,created_at) SELECT 'dept-marketing','department','Marketing',6,'' WHERE NOT EXISTS (SELECT 1 FROM external_link_taxonomy WHERE kind='department' AND lower(name)='marketing')",
        "UPDATE external_links SET departments = (SELECT COALESCE(jsonb_agg(DISTINCT CASE WHEN lower(e) = 'storage' THEN 'Operations' ELSE e END), '[]'::jsonb) FROM jsonb_array_elements_text(external_links.departments::jsonb) AS e) WHERE CASE WHEN jsonb_typeof(external_links.departments::jsonb) = 'array' THEN EXISTS (SELECT 1 FROM jsonb_array_elements_text(external_links.departments::jsonb) AS e WHERE lower(e) = 'storage') ELSE false END",
        "UPDATE external_links SET department = 'Operations' WHERE lower(department) = 'storage'",
        "UPDATE personal_links SET department = 'Operations' WHERE lower(department) = 'storage'",
        "UPDATE link_layout_views SET layout = jsonb_set(layout::jsonb, '{filters,department}', '\"Operations\"'::jsonb) WHERE lower(layout::jsonb #>> '{filters,department}') = 'storage'",
        # Tasks Home > Updates: when the card was last looked at. models.NexusPersonPref.
        "ALTER TABLE nexus_person_prefs ADD COLUMN IF NOT EXISTS updates_seen_at VARCHAR DEFAULT ''",
        # Operations > Ops Budget (Oct 21 2026, ops_budget*.py): four new
        # tables, explicit RLS. ops_budget_models.py.
        "ALTER TABLE ops_budget_facilities ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE ops_metric_month ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE ops_budget_loads ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE ops_budget_lead_marks ENABLE ROW LEVEL SECURITY",
        # CMA (Miranda, Oct 21 2026, ops_cma.py): closed competitors, price
        # source, surveys, overrides with a lock. models.OpsCompetitor / OpsCompetitorRate.
        "ALTER TABLE ops_competitors ADD COLUMN IF NOT EXISTS closed BOOLEAN DEFAULT FALSE",
        "ALTER TABLE ops_competitors ADD COLUMN IF NOT EXISTS closed_note VARCHAR DEFAULT ''",
        "ALTER TABLE ops_competitors ADD COLUMN IF NOT EXISTS price_source VARCHAR DEFAULT ''",
        "ALTER TABLE ops_competitors ADD COLUMN IF NOT EXISTS phone VARCHAR DEFAULT ''",
        "ALTER TABLE ops_competitors ADD COLUMN IF NOT EXISTS property_type VARCHAR DEFAULT ''",
        "ALTER TABLE ops_competitor_rates ADD COLUMN IF NOT EXISTS survey_id VARCHAR DEFAULT ''",
        "ALTER TABLE ops_competitor_rates ADD COLUMN IF NOT EXISTS their_size VARCHAR DEFAULT ''",
        "ALTER TABLE ops_competitor_rates ADD COLUMN IF NOT EXISTS matched_unit_type VARCHAR DEFAULT ''",
        "ALTER TABLE ops_competitor_rates ADD COLUMN IF NOT EXISTS size_note VARCHAR DEFAULT ''",
        "ALTER TABLE ops_competitor_rates ADD COLUMN IF NOT EXISTS locked_until VARCHAR DEFAULT ''",
        "ALTER TABLE ops_competitor_rates ADD COLUMN IF NOT EXISTS override_reason VARCHAR DEFAULT ''",
        "CREATE INDEX IF NOT EXISTS ix_ops_competitor_rates_survey_id ON ops_competitor_rates (survey_id)",
        # CMA - four new tables, explicit RLS. models.OpsCmaSurvey / OpsCmaChange / OpsCmaSnapshot / OpsCmaEvent.
        "ALTER TABLE ops_cma_surveys ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE ops_cma_changes ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE ops_cma_snapshots ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE ops_cma_events ENABLE ROW LEVEL SECURITY",
        # Operations > Customer Map (Oct 21 2026, ops_customer_geo.py): one new
        # table, rounded points only, explicit RLS. models.OpsCustomerPoint.
        "ALTER TABLE ops_customer_points ENABLE ROW LEVEL SECURITY",
        # Hummingbird history (Oct 21 2026, hb_models.py / hb_load.py): the HB
        # export mirror - nine new tables, explicit RLS.
        "ALTER TABLE hb_loads ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE hb_properties ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE hb_units ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE hb_leases ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE hb_lease_months ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE hb_leads ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE hb_report_rows ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE hb_reports ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE hb_rate_months ENABLE ROW LEVEL SECURITY",
        # Hiring Decision step (Neil, Oct 19, hiring_decision.py). models.HrCandidate.
        "ALTER TABLE hr_candidates ADD COLUMN IF NOT EXISTS decision_task_id VARCHAR DEFAULT ''",
        "ALTER TABLE hr_candidates ADD COLUMN IF NOT EXISTS decision VARCHAR DEFAULT ''",
        "ALTER TABLE hr_candidates ADD COLUMN IF NOT EXISTS decision_by VARCHAR DEFAULT ''",
        "ALTER TABLE hr_candidates ADD COLUMN IF NOT EXISTS decision_at VARCHAR DEFAULT ''",
        "ALTER TABLE hr_candidates ADD COLUMN IF NOT EXISTS decision_note VARCHAR DEFAULT ''",
        # Checklists by role, and a task per owner (Neil, Oct 19). models.HrChecklistTemplate / HrChecklistItem.
        "ALTER TABLE hr_checklist_templates ADD COLUMN IF NOT EXISTS role_id VARCHAR DEFAULT ''",
        "ALTER TABLE hr_checklist_items ADD COLUMN IF NOT EXISTS task_id VARCHAR DEFAULT ''",
        # Payroll / Finance -> Accounting, Equipment -> IT (Neil, Oct 19).
        "UPDATE hr_checklist_items SET owner_role = 'accounting' WHERE owner_role IN ('payroll', 'finance')",
        "UPDATE hr_checklist_items SET owner_role = 'it' WHERE owner_role = 'equipment'",
        # Several owners per step, and step comments (Pranshu, Oct 20). models.HrChecklistItem.
        "ALTER TABLE hr_checklist_items ADD COLUMN IF NOT EXISTS owner_emails VARCHAR DEFAULT ''",
        "ALTER TABLE hr_checklist_items ADD COLUMN IF NOT EXISTS comments JSONB DEFAULT '[]'",
        # AMA questions keep the line's Department / Vendor / Custom (Priyanka, Oct 22). models.AccountingAmaThread.
        "ALTER TABLE accounting_ama_threads ADD COLUMN IF NOT EXISTS department VARCHAR DEFAULT ''",
        "ALTER TABLE accounting_ama_threads ADD COLUMN IF NOT EXISTS vendor VARCHAR DEFAULT ''",
        "ALTER TABLE accounting_ama_threads ADD COLUMN IF NOT EXISTS custom VARCHAR DEFAULT ''",
        # MRI / MRE feedback (Oct 22): MRI frequency (''/monthly = as before), MRE Egnyte folder,
        # Possibly Ended flags set by recurring_stale. Additive only. models.Lease / RecurringExpense.
        "ALTER TABLE leases ADD COLUMN IF NOT EXISTS frequency VARCHAR DEFAULT ''",
        "ALTER TABLE leases ADD COLUMN IF NOT EXISTS frequency_months INTEGER DEFAULT 0",
        "ALTER TABLE leases ADD COLUMN IF NOT EXISTS stale_since VARCHAR DEFAULT ''",
        "ALTER TABLE leases ADD COLUMN IF NOT EXISTS stale_last_paid VARCHAR DEFAULT ''",
        "ALTER TABLE leases ADD COLUMN IF NOT EXISTS stale_task_id VARCHAR DEFAULT ''",
        "ALTER TABLE recurring_expenses ADD COLUMN IF NOT EXISTS egnyte_folder VARCHAR DEFAULT ''",
        "ALTER TABLE recurring_expenses ADD COLUMN IF NOT EXISTS stale_since VARCHAR DEFAULT ''",
        "ALTER TABLE recurring_expenses ADD COLUMN IF NOT EXISTS stale_last_paid VARCHAR DEFAULT ''",
        "ALTER TABLE recurring_expenses ADD COLUMN IF NOT EXISTS stale_task_id VARCHAR DEFAULT ''",
        # Accounting > Loans (Charmi, Oct 22): the real loan number (Loan # showed
        # the GL account, now its own GL Code column) and the lender's vendor id
        # that Interest / Principal Paid are read by.
        "ALTER TABLE accounting_loan_settings ADD COLUMN IF NOT EXISTS loan_number VARCHAR DEFAULT ''",
        "ALTER TABLE accounting_loan_settings ADD COLUMN IF NOT EXISTS vendor_id VARCHAR DEFAULT ''",
        "ALTER TABLE accounting_loan_settings ADD COLUMN IF NOT EXISTS vendor_name VARCHAR DEFAULT ''",
        # Contractor invoices (Oct 21): the company's payer emails. models.HrEntity.
        "ALTER TABLE hr_entities ADD COLUMN IF NOT EXISTS invoice_recipients JSONB DEFAULT '[]'::jsonb",
        # Tasks company walls (Oct 21 2026). Projects / portfolios / teams: the
        # creator's company, '' = derive from owner / creator (task_util.row_company).
        # Rules / templates / custom fields / custom statuses / intake forms:
        # '' = shared by every company (task_util.config_admits). Additive only.
        "ALTER TABLE task_projects ADD COLUMN IF NOT EXISTS company_id VARCHAR DEFAULT ''",
        "ALTER TABLE task_portfolios ADD COLUMN IF NOT EXISTS company_id VARCHAR DEFAULT ''",
        "ALTER TABLE task_teams ADD COLUMN IF NOT EXISTS company_id VARCHAR DEFAULT ''",
        "ALTER TABLE task_custom_statuses ADD COLUMN IF NOT EXISTS company_id VARCHAR DEFAULT ''",
        "ALTER TABLE task_automation_rules ADD COLUMN IF NOT EXISTS company_id VARCHAR DEFAULT ''",
        "ALTER TABLE task_templates ADD COLUMN IF NOT EXISTS company_id VARCHAR DEFAULT ''",
        "ALTER TABLE task_intake_forms ADD COLUMN IF NOT EXISTS company_id VARCHAR DEFAULT ''",
        "ALTER TABLE task_custom_fields ADD COLUMN IF NOT EXISTS company_id VARCHAR DEFAULT ''",
        # Follow a project (Oct 22 2026): who follows it (lowercase emails).
        # models.TaskProject.follower_emails / task_project_follow.py.
        "ALTER TABLE task_projects ADD COLUMN IF NOT EXISTS follower_emails JSONB DEFAULT '[]'::jsonb",
        # Task file versions + Egnyte links (Oct 22 2026). See TaskAttachment.
        "ALTER TABLE task_attachments ADD COLUMN IF NOT EXISTS version_group VARCHAR DEFAULT ''",
        "ALTER TABLE task_attachments ADD COLUMN IF NOT EXISTS version INTEGER DEFAULT 1",
        "ALTER TABLE task_attachments ADD COLUMN IF NOT EXISTS egnyte_path VARCHAR DEFAULT ''",
        "ALTER TABLE task_attachments ADD COLUMN IF NOT EXISTS egnyte_kind VARCHAR DEFAULT ''",
        # HR checklist tasks (Oct 22 2026): models.Task.hr_checklist - a step's
        # subtask or the parent over an owner's steps. Stamped by the checklist
        # sync from now on; this marks the ones already there (a no-op once done).
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS hr_checklist BOOLEAN DEFAULT FALSE",
        "UPDATE tasks SET hr_checklist = TRUE WHERE hr_checklist IS NOT TRUE AND ("
        "id IN (SELECT task_id FROM hr_checklist_items WHERE COALESCE(task_id, '') <> '') OR "
        "id IN (SELECT parent_task_id FROM tasks WHERE id IN "
        "(SELECT task_id FROM hr_checklist_items WHERE COALESCE(task_id, '') <> '')))",
        # Field history (Neil, Oct 22 2026): {field, fieldId, label, from, to,
        # labels} on the activity row that recorded a change (task_history.py).
        # NULL on every other row. Additive only.
        "ALTER TABLE task_activity ADD COLUMN IF NOT EXISTS field_change JSONB",
        # Formula columns (Oct 22 2026): a formula field's expression and how
        # its result is shown. Computed in the browser, never stored per task.
        "ALTER TABLE task_custom_fields ADD COLUMN IF NOT EXISTS formula TEXT DEFAULT ''",
        "ALTER TABLE task_custom_fields ADD COLUMN IF NOT EXISTS formula_format JSONB DEFAULT '{}'::jsonb",
        # Tasks conditional row colors (Oct 22 2026): a project's ordered color
        # rules, models.TaskProject.color_rules. Additive; [] = no colors.
        "ALTER TABLE task_projects ADD COLUMN IF NOT EXISTS color_rules JSONB DEFAULT '[]'::jsonb",
        # Time Sheet bonuses (Neil, Oct 22) - a new table: explicit RLS on top of
        # the _enable_rls_everywhere sweep. models.TimecardBonus.
        "ALTER TABLE timecard_bonuses ENABLE ROW LEVEL SECURITY",
        # Skip Interview (Neil, Oct 22): who moved the candidate to Decision
        # without an interview. models.HrCandidate.interview_skipped_by.
        "ALTER TABLE hr_candidates ADD COLUMN IF NOT EXISTS interview_skipped_by VARCHAR DEFAULT ''",
        # Hiring documents by place (Neil, Oct 22): a packet's state inside its
        # country, and the state a company's people work in. Additive; '' = any.
        "ALTER TABLE hr_packet_settings ADD COLUMN IF NOT EXISTS region VARCHAR DEFAULT ''",
        "ALTER TABLE hr_entities ADD COLUMN IF NOT EXISTS region VARCHAR DEFAULT ''",
        # A role's own hiring paperwork (Neil, Oct 22): its duties text and its
        # documents. models.NexusGroup.job_description / hiring_docs. Additive.
        "ALTER TABLE nexus_groups ADD COLUMN IF NOT EXISTS job_description TEXT DEFAULT ''",
        "ALTER TABLE nexus_groups ADD COLUMN IF NOT EXISTS hiring_docs JSONB DEFAULT '[]'::jsonb",
        # Checklist steps ticked by Nexus say which condition did it (Neil, Oct
        # 22: several conditions per step). models.HrChecklistItem.done_reason.
        "ALTER TABLE hr_checklist_items ADD COLUMN IF NOT EXISTS done_reason VARCHAR DEFAULT ''",
        "ALTER TABLE hr_checklist_items ADD COLUMN IF NOT EXISTS signal_off BOOLEAN DEFAULT FALSE",
        # A checklist remembers its job role so a role's template change reaches
        # it (Oct 23 2026). No default on purpose: NULL = started before this,
        # filled lazily by hr_checklists.reconcile. models.HrChecklist.role_id.
        "ALTER TABLE hr_checklists ADD COLUMN IF NOT EXISTS role_id VARCHAR",
        # One task per checklist in the company's HR project (Neil, Oct 22),
        # the steps' subtasks under it. models.HrChecklist.task_id.
        "ALTER TABLE hr_checklists ADD COLUMN IF NOT EXISTS task_id VARCHAR DEFAULT ''",
        # An onboarding checklist run as an audit of someone already here (Neil,
        # Oct 22). models.HrChecklist.audit.
        "ALTER TABLE hr_checklists ADD COLUMN IF NOT EXISTS audit BOOLEAN DEFAULT false",
        # Hiring Setup (Oct 23 2026): Use The Same archives a level's own letter
        # or packet; a role's duties get versions. models.HrPacketSetting.
        # archived_at / archived_by, models.NexusGroup.duty_versions. Additive.
        "ALTER TABLE hr_packet_settings ADD COLUMN IF NOT EXISTS archived_at VARCHAR DEFAULT ''",
        "ALTER TABLE hr_packet_settings ADD COLUMN IF NOT EXISTS archived_by VARCHAR DEFAULT ''",
        "ALTER TABLE nexus_groups ADD COLUMN IF NOT EXISTS duty_versions JSONB DEFAULT '[]'::jsonb",
        # A role's job description file (Nov 3 2026): models.NexusGroup.jd_file.
        "ALTER TABLE nexus_groups ADD COLUMN IF NOT EXISTS jd_file JSONB DEFAULT '{}'::jsonb",
        # Board card previews (Oct 22 2026): models.Task.card_preview - what a
        # board card shows ("" = Automatic). A saved Board view's columns:
        # models.TaskSavedView.board_columns ("" = Status). Additive only.
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS card_preview VARCHAR DEFAULT ''",
        "ALTER TABLE task_saved_views ADD COLUMN IF NOT EXISTS board_columns VARCHAR DEFAULT ''",
        # My Day (Oct 22 2026): the person's list for today on their own
        # task_table_prefs row, models.TaskTablePref.my_day. Additive; NULL =
        # nothing planned.
        "ALTER TABLE task_table_prefs ADD COLUMN IF NOT EXISTS my_day JSONB",
        # A subtask made private with its parent (Oct 22 2026): models.Task.
        # narrowed_by - the task whose "make private" took it along, so opening
        # that task again opens it again. "" = its own level. Additive only.
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS narrowed_by VARCHAR DEFAULT ''",
        # Feature requests are tickets (Oct 23 2026, feature_requests.py): a
        # What's New request links its Feature Request ticket (one thread),
        # and the ticket Teams queue also carries the post to the Nexus -
        # Feedback and Bugs chat (kind 'feedback_chat'; 'dm' = the requester
        # DM it always held). Additive only.
        "ALTER TABLE changelog_feedback ADD COLUMN IF NOT EXISTS ticket_id VARCHAR DEFAULT ''",
        "ALTER TABLE ticket_teams_message ADD COLUMN IF NOT EXISTS kind VARCHAR DEFAULT 'dm'",
        # Management Fees threshold rule (Charmi, Oct 22 call, CR-03): "X% of
        # gross if gross > threshold, else a flat amount". NULL / '' on every
        # older agreement = the defaults in accounting_assumptions.py.
        "ALTER TABLE accounting_ama_agreements ADD COLUMN IF NOT EXISTS threshold_amount DOUBLE PRECISION",
        "ALTER TABLE accounting_ama_agreements ADD COLUMN IF NOT EXISTS threshold_basis VARCHAR DEFAULT ''",
        # AMA notes and reclass approval (Charmi, CR-13, Oct 23): who may push
        # a reclass ('' row; [] = the env fallback), and the per-line Notes /
        # reclass table - new, so explicit RLS. models.AccountingAmaSetting /
        # AccountingAmaLineReview.
        "ALTER TABLE accounting_ama_settings ADD COLUMN IF NOT EXISTS bookkeepers JSON DEFAULT '[]'",
        "ALTER TABLE accounting_ama_line_reviews ENABLE ROW LEVEL SECURITY",
        # AMA push edits the original Intacct entry (Neil, 23 Oct, CR-13
        # rework): the books-closed-through date, the previews a push must
        # name, and the append-only push log - new tables, so explicit RLS.
        # models.AccountingAmaSetting / AccountingAmaPushPreview / AccountingAmaPushLog.
        "ALTER TABLE accounting_ama_settings ADD COLUMN IF NOT EXISTS closed_through VARCHAR DEFAULT ''",
        "ALTER TABLE accounting_ama_push_previews ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE accounting_ama_push_log ENABLE ROW LEVEL SECURITY",
        # Account Reconciliations: liability accounts reconciled in Nexus, never
        # sent to Intacct (Charmi + Neil, 10/25-10/26, item 09). New tables.
        "ALTER TABLE accounting_liability_recons ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE accounting_liability_recon_log ENABLE ROW LEVEL SECURITY",
        # Build Mode v2 (Neil, Oct 24 2026, docs/Build-Mode.md "v2"): the owner a
        # pin is held for (code_owners.py), who released it to Claude Code, the
        # Ready To Check local preview and its verdict, and the regression test
        # an accepted bug became. models.DevNote. Additive only.
        "ALTER TABLE dev_notes ADD COLUMN IF NOT EXISTS owner_email VARCHAR DEFAULT ''",
        "ALTER TABLE dev_notes ADD COLUMN IF NOT EXISTS owner_name VARCHAR DEFAULT ''",
        "ALTER TABLE dev_notes ADD COLUMN IF NOT EXISTS owner_released_by VARCHAR DEFAULT ''",
        "ALTER TABLE dev_notes ADD COLUMN IF NOT EXISTS owner_released_at VARCHAR DEFAULT ''",
        "ALTER TABLE dev_notes ADD COLUMN IF NOT EXISTS preview JSON DEFAULT '{}'",
        "ALTER TABLE dev_notes ADD COLUMN IF NOT EXISTS preview_verdict VARCHAR DEFAULT ''",
        "ALTER TABLE dev_notes ADD COLUMN IF NOT EXISTS preview_verdict_at VARCHAR DEFAULT ''",
        "ALTER TABLE dev_notes ADD COLUMN IF NOT EXISTS regression_case_id VARCHAR DEFAULT ''",
        # Build Mode (Oct 26): who sent a pin - only that person's Claude Code
        # (their Build Token's watcher) sees and claims it. models.DevNote.
        "ALTER TABLE dev_notes ADD COLUMN IF NOT EXISTS dispatched_by VARCHAR DEFAULT ''",
        # Reports > Schedule C (draft) (Neil, Viral, 10/27 triage item 18): the
        # account-to-tax-line mapping, kept in Nexus only - never written to
        # Intacct. New table - explicit RLS. models.AccountingTaxLine.
        "ALTER TABLE accounting_tax_lines ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE accounting_partner_changes ADD COLUMN IF NOT EXISTS intacct_seen_at VARCHAR DEFAULT ''",
        "ALTER TABLE accounting_partner_changes ADD COLUMN IF NOT EXISTS intacct_check JSON",
        # Vendor and customer changes pushed to Intacct (12/29/2026, partner_push.py).
        "ALTER TABLE accounting_partner_changes ADD COLUMN IF NOT EXISTS op VARCHAR DEFAULT 'edit'",
        "ALTER TABLE accounting_partner_changes ADD COLUMN IF NOT EXISTS batch_id VARCHAR DEFAULT ''",
        "ALTER TABLE accounting_partner_changes ADD COLUMN IF NOT EXISTS source JSON",
        "ALTER TABLE accounting_partner_changes ADD COLUMN IF NOT EXISTS secret TEXT DEFAULT ''",
        "ALTER TABLE accounting_partner_changes ADD COLUMN IF NOT EXISTS push_by VARCHAR DEFAULT ''",
        "ALTER TABLE accounting_partner_changes ADD COLUMN IF NOT EXISTS push_at VARCHAR DEFAULT ''",
        "ALTER TABLE accounting_partner_changes ADD COLUMN IF NOT EXISTS push_step VARCHAR DEFAULT ''",
        "ALTER TABLE accounting_partner_changes ADD COLUMN IF NOT EXISTS push_error VARCHAR DEFAULT ''",
        "ALTER TABLE accounting_partner_changes ADD COLUMN IF NOT EXISTS push_log JSON",
        # Employee custom fields (Neil, Oct 27 2026, hr_custom_fields.py): the
        # values on each person, and the definitions table (new - explicit RLS).
        # models.NexusEmployee.custom_fields, models.EmployeeCustomField.
        "ALTER TABLE nexus_employees ADD COLUMN IF NOT EXISTS custom_fields JSON",
        "ALTER TABLE employee_custom_fields ENABLE ROW LEVEL SECURITY",
        # HR letters an employee requests from My HR (Neil, Oct 27 2026,
        # hr_letters.py). New table - explicit RLS. models.HrLetterRequest.
        "ALTER TABLE hr_letter_requests ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE hr_hire_files ENABLE ROW LEVEL SECURITY",   # a new hire's ID and bank papers (12/22/2026)
        # Duplicate Day (Oct 27 2026): the HR batch that replaced (voided) a
        # punch, so undoing the batch restores it. models.TimePunch.
        "ALTER TABLE time_punches ADD COLUMN IF NOT EXISTS replaced_by_batch TEXT DEFAULT ''",
        "CREATE INDEX IF NOT EXISTS ix_time_punches_replaced_by_batch ON time_punches (replaced_by_batch)",
        # Headcount requests, job openings and the public careers page (Neil,
        # Oct 27 2026; routers/hiring.py, routers/careers.py). A candidate
        # carries the opening they applied for and what the apply form asks.
        # models.HrCandidate, HrHeadcountRequest, HrJobOpening. New tables -
        # explicit RLS.
        "ALTER TABLE hr_candidates ADD COLUMN IF NOT EXISTS opening_id VARCHAR DEFAULT ''",
        "ALTER TABLE hr_candidates ADD COLUMN IF NOT EXISTS location VARCHAR DEFAULT ''",
        "ALTER TABLE hr_candidates ADD COLUMN IF NOT EXISTS linkedin_url VARCHAR DEFAULT ''",
        "ALTER TABLE hr_candidates ADD COLUMN IF NOT EXISTS consent_at VARCHAR DEFAULT ''",
        "ALTER TABLE hr_candidates ADD COLUMN IF NOT EXISTS applied_at VARCHAR DEFAULT ''",
        "ALTER TABLE hr_headcount_requests ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE hr_job_openings ENABLE ROW LEVEL SECURITY",
        # Ask HR runs through Tickets (Neil, Oct 27 2026, hr_tickets.py): the
        # confidential HR desk on tickets (ticket_confidential.py) and the
        # ticket an open hr_self_requests row was moved into. Additive only.
        "ALTER TABLE task_tickets ADD COLUMN IF NOT EXISTS confidential_desk VARCHAR DEFAULT ''",
        "CREATE INDEX IF NOT EXISTS ix_task_tickets_confidential_desk ON task_tickets (confidential_desk)",
        "ALTER TABLE hr_self_requests ADD COLUMN IF NOT EXISTS ticket_id VARCHAR DEFAULT ''",
        "CREATE INDEX IF NOT EXISTS ix_hr_self_requests_ticket_id ON hr_self_requests (ticket_id)",
        # Probation tracking (Neil, Oct 27 2026): status, dates, the manager's
        # recommendation, the decision, the letter and the history, as JSON on
        # the person. models.NexusEmployee.probation, hr_probation.py.
        "ALTER TABLE nexus_employees ADD COLUMN IF NOT EXISTS probation JSON DEFAULT '{}'",
        # Second Approval By HR on time off (Neil, Oct 27 2026): whose turn a
        # pending request is ('' manager, 'hr') and the first level's decision.
        # models.TimeOffRequest.
        "ALTER TABLE time_off_requests ADD COLUMN IF NOT EXISTS approval_stage VARCHAR DEFAULT ''",
        "ALTER TABLE time_off_requests ADD COLUMN IF NOT EXISTS first_approver VARCHAR DEFAULT ''",
        "ALTER TABLE time_off_requests ADD COLUMN IF NOT EXISTS first_decided_at VARCHAR DEFAULT ''",
        "ALTER TABLE time_off_requests ADD COLUMN IF NOT EXISTS first_note VARCHAR DEFAULT ''",
        # Salary advances (Neil, Oct 27 2026, salary_advance.py): the advance
        # and its per-period repayments - new tables, so explicit RLS on top of
        # the _enable_rls_everywhere sweep. models.SalaryAdvance /
        # SalaryAdvanceInstallment.
        "ALTER TABLE salary_advances ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE salary_advance_installments ENABLE ROW LEVEL SECURITY",
        # Final settlement statements (Neil, Oct 27 2026, exit_statement.py) -
        # a new table: explicit RLS. models.ExitStatement.
        "ALTER TABLE exit_statements ENABLE ROW LEVEL SECURITY",
        # Performance: goals and 1:1s (Neil, Oct 27 2026) - new tables, so
        # explicit RLS. models.PerfGoal / PerfGoalCheckin / PerfOneOnOne /
        # PerfMeeting / PerfAgendaItem / PerfActionItem.
        "ALTER TABLE hr_perf_goals ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE hr_perf_goal_checkins ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE hr_perf_one_on_ones ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE hr_perf_meetings ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE hr_perf_agenda_items ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE hr_perf_action_items ENABLE ROW LEVEL SECURITY",
        # Performance review cycles (Neil, Oct 27 2026) - new tables, explicit
        # RLS. models.PerfReviewCycle / PerfReview.
        "ALTER TABLE hr_perf_review_cycles ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE hr_perf_reviews ENABLE ROW LEVEL SECURITY",
        # India Contractor Extra Time claims (Neil, Oct 27 2026,
        # docs/India-Contractor-Pay.md). New table - explicit RLS.
        # models.ExtraTimeClaim.
        "ALTER TABLE extra_time_claims ENABLE ROW LEVEL SECURITY",
        # Add Time From Record (Neil, Oct 27 2026): where an HR-keyed punch came
        # from, and the batch it belongs to (reason, source document) - a new
        # table, explicit RLS. models.TimePunch.entry_source, TimeEntryBatch.
        "ALTER TABLE time_punches ADD COLUMN IF NOT EXISTS entry_source VARCHAR DEFAULT ''",
        "ALTER TABLE time_entry_batches ENABLE ROW LEVEL SECURITY",
        # Import Hub bank statement rules (Charmi, 10/27 call item 01): new
        # table, shared by the accounting team - explicit RLS.
        # import_hub_models.AccountingStatementRule.
        "ALTER TABLE accounting_statement_rules ENABLE ROW LEVEL SECURITY",
        # Workers' comp rate per person and year (Charmi, 10/27 call, item 14) -
        # a new table: explicit RLS on top of the _enable_rls_everywhere sweep.
        # models.WorkersCompRate.
        "ALTER TABLE workers_comp_rates ENABLE ROW LEVEL SECURITY",
        # Workflows (Neil, Oct 28 2026, docs/superpowers/specs/
        # 2026-10-28-workflows-design.md): eight new tables - the workflows,
        # their versions, the event outbox, runs, run steps, the wait queue,
        # approval asks and the per-subject marks. Explicit RLS on every one.
        # models.Workflow ... WorkflowSubjectMark.
        "ALTER TABLE workflows ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE workflow_versions ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE workflow_events ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE workflow_runs ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE workflow_run_steps ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE workflow_waits ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE workflow_approvals ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE workflow_subject_marks ENABLE ROW LEVEL SECURITY",
        # Workflows run cap (Oct 28 2026): the seconds a run's actions took so
        # far - the engine fails the run at 10 minutes of active work (spec
        # 6.5). models.WorkflowRun.active_seconds.
        "ALTER TABLE workflow_runs ADD COLUMN IF NOT EXISTS active_seconds FLOAT DEFAULT 0",
        # Holiday policies (Neil, Oct 29 2026, docs/superpowers/specs/
        # 2026-10-29-holiday-policies-design.md): a policy is a live link to
        # the companies it applies to - company rows a policy put there carry
        # policy_id / policy_key, the real date when observed on another day
        # (actual_date) and whether the company changed it (overridden); the
        # policy gains a description and a weekend rule; the assignments are a
        # new table - explicit RLS. models.HrCompanyHoliday / HrHolidayPolicy /
        # HrHolidayPolicyAssignment.
        "ALTER TABLE hr_company_holidays ADD COLUMN IF NOT EXISTS policy_id VARCHAR DEFAULT ''",
        "ALTER TABLE hr_company_holidays ADD COLUMN IF NOT EXISTS policy_key VARCHAR DEFAULT ''",
        "ALTER TABLE hr_company_holidays ADD COLUMN IF NOT EXISTS actual_date VARCHAR DEFAULT ''",
        "ALTER TABLE hr_company_holidays ADD COLUMN IF NOT EXISTS overridden INTEGER DEFAULT 0",
        "CREATE INDEX IF NOT EXISTS ix_hr_company_holidays_policy_id ON hr_company_holidays (policy_id)",
        "ALTER TABLE hr_holiday_policies ADD COLUMN IF NOT EXISTS description VARCHAR DEFAULT ''",
        "ALTER TABLE hr_holiday_policies ADD COLUMN IF NOT EXISTS weekend_rule VARCHAR DEFAULT 'keep'",
        "ALTER TABLE hr_holiday_policy_assignments ENABLE ROW LEVEL SECURITY",
        # One assignment per (policy, company) - a double click on Assign made
        # two (Oct 29 2026 review). The table is new in this release, so no
        # duplicate can stand in the way. models.HrHolidayPolicyAssignment.
        "CREATE UNIQUE INDEX IF NOT EXISTS ux_hr_holiday_policy_assignments_policy_company "
        "ON hr_holiday_policy_assignments (policy_id, company_id)",
        # Weather by department (Neil, 10/29/2026): Weather Calls on or off per
        # department; existing rows start off and the startup seed turns on the
        # Construction ones once (weather_scope.seed_weather_departments).
        # models.HrDepartment.
        "ALTER TABLE hr_departments ADD COLUMN IF NOT EXISTS weather INTEGER DEFAULT 0",
        # Help Center (Oct 2026): which search box a failed search came from
        # ('kb' | 'help' | 'ask' | 'ticket-form') - models.KbSearchLog.source;
        # Was This Helpful? votes are a new table - explicit RLS.
        # models.HelpFeedback.
        "ALTER TABLE kb_search_log ADD COLUMN IF NOT EXISTS source VARCHAR DEFAULT 'kb'",
        "ALTER TABLE help_feedback ENABLE ROW LEVEL SECURITY",
        # Shift groups (Neil, Oct 28 2026): open shifts per team (off by
        # default), the department a team follows, and which members that
        # department added. models.ShiftGroup / ShiftGroupMember.
        "ALTER TABLE shift_groups ADD COLUMN IF NOT EXISTS open_shifts INTEGER DEFAULT 0",
        "ALTER TABLE shift_groups ADD COLUMN IF NOT EXISTS department VARCHAR DEFAULT ''",
        "ALTER TABLE shift_group_members ADD COLUMN IF NOT EXISTS source VARCHAR DEFAULT ''",
        # Credentials (Oct 29 2026): the sign-in link on a Personal Vault row, so
        # My Logins can open it. models.VaultPersonalCredential.
        "ALTER TABLE vault_personal_credentials ADD COLUMN IF NOT EXISTS url VARCHAR DEFAULT ''",
        # Personal Vault encrypted in the browser (Neil, 12/01/2026): the entry's
        # AES-GCM blob, the wrapped vault key + salts, the recovery verifier's hash.
        # models.VaultPersonalCredential / VaultPersonalAuth.
        "ALTER TABLE vault_personal_credentials ADD COLUMN IF NOT EXISTS blob VARCHAR DEFAULT ''",
        "ALTER TABLE vault_personal_auth ADD COLUMN IF NOT EXISTS vault_keys JSON",
        "ALTER TABLE vault_personal_auth ADD COLUMN IF NOT EXISTS recovery_hash VARCHAR DEFAULT ''",
        "ALTER TABLE vault_personal_auth ADD COLUMN IF NOT EXISTS passkeys JSON",
        # Credentials security pass (Oct 29 2026): the authenticator key a shared
        # login carries (vault_totp.py) and where a reveal came from.
        # models.VaultCredential / VaultAccessLog.
        "ALTER TABLE vault_credentials ADD COLUMN IF NOT EXISTS totp_enc VARCHAR DEFAULT ''",
        "ALTER TABLE vault_access_logs ADD COLUMN IF NOT EXISTS ip VARCHAR DEFAULT ''",
        "ALTER TABLE vault_access_logs ADD COLUMN IF NOT EXISTS user_agent VARCHAR DEFAULT ''",
        "ALTER TABLE vault_credentials ADD COLUMN IF NOT EXISTS company_id VARCHAR DEFAULT ''",
        # Performance, made simple (Neil, Oct 29 2026): a goal measured by a
        # Nexus number over its own period, Proposed until approved; a review's
        # 4-word rating, goal scores, Ready for Promotion, the employee's
        # comments, the reminders sent and removal from a cycle. Additive only.
        # models.PerfGoal / PerfReview.
        "ALTER TABLE hr_perf_goals ADD COLUMN IF NOT EXISTS metric_key VARCHAR DEFAULT ''",
        "ALTER TABLE hr_perf_goals ADD COLUMN IF NOT EXISTS period_start VARCHAR DEFAULT ''",
        "ALTER TABLE hr_perf_goals ADD COLUMN IF NOT EXISTS period_end VARCHAR DEFAULT ''",
        "ALTER TABLE hr_perf_goals ADD COLUMN IF NOT EXISTS approved_at VARCHAR DEFAULT ''",
        "ALTER TABLE hr_perf_goals ADD COLUMN IF NOT EXISTS approved_by VARCHAR DEFAULT ''",
        "ALTER TABLE hr_perf_reviews ADD COLUMN IF NOT EXISTS rating VARCHAR DEFAULT ''",
        "ALTER TABLE hr_perf_reviews ADD COLUMN IF NOT EXISTS goal_scores JSON DEFAULT '{}'",
        "ALTER TABLE hr_perf_reviews ADD COLUMN IF NOT EXISTS promotion_ready BOOLEAN DEFAULT FALSE",
        "ALTER TABLE hr_perf_reviews ADD COLUMN IF NOT EXISTS employee_comment TEXT DEFAULT ''",
        "ALTER TABLE hr_perf_reviews ADD COLUMN IF NOT EXISTS reminded JSON DEFAULT '{}'",
        "ALTER TABLE hr_perf_reviews ADD COLUMN IF NOT EXISTS removed_at VARCHAR DEFAULT ''",
        # Knowledge Base training emails (WP 2.4, 10/29/2026): a person may
        # turn off due-soon emails only. models.NexusPersonPref.
        "ALTER TABLE nexus_person_prefs ADD COLUMN IF NOT EXISTS kb_due_soon_email INTEGER DEFAULT 1",
        # Knowledge Base Health (WP 4.3, 10/29/2026): a page request's writer
        # and the note back to the asker. models.KbPageRequest.
        "ALTER TABLE kb_page_requests ADD COLUMN IF NOT EXISTS assigned_to VARCHAR DEFAULT ''",
        "ALTER TABLE kb_page_requests ADD COLUMN IF NOT EXISTS close_note VARCHAR DEFAULT ''",
        # Knowledge Base search misses, walled by the searcher's company (WP 4.4,
        # 10/29/2026). Older rows stay '' and read as shared. models.KbSearchLog.
        "ALTER TABLE kb_search_log ADD COLUMN IF NOT EXISTS company VARCHAR DEFAULT ''",
        "CREATE INDEX IF NOT EXISTS ix_kb_search_log_company ON kb_search_log (company)",
        # Knowledge Base in-person training (WP 5.1, 10/29/2026): how a course is
        # taken, and two new tables (sessions, attendance) - explicit RLS.
        # models.KbCourse / KbSession / KbSessionAttendee.
        "ALTER TABLE kb_courses ADD COLUMN IF NOT EXISTS delivery VARCHAR DEFAULT 'online'",
        "ALTER TABLE kb_sessions ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE kb_session_attendees ENABLE ROW LEVEL SECURITY",
        # Knowledge Base page readers (WP 5.3, 10/29/2026): who may read a
        # page, '' = everyone in its company. models.KbDocument.
        "ALTER TABLE kb_documents ADD COLUMN IF NOT EXISTS readers TEXT DEFAULT ''",
        # Knowledge Base course feedback (WP 5.7, 10/29/2026) - a new table,
        # explicit RLS. models.KbCourseFeedback.
        "ALTER TABLE kb_course_feedback ENABLE ROW LEVEL SECURITY",
        # Knowledge Base scheduled publishing (WP 5.8, 10/29/2026): the day a
        # page goes live. models.KbDocument.
        "ALTER TABLE kb_documents ADD COLUMN IF NOT EXISTS live_from VARCHAR DEFAULT ''",
        # Knowledge Base photo-proof quiz answers (WP 5.5, 10/29/2026) - a new
        # table, explicit RLS. models.KbPhotoReview.
        "ALTER TABLE kb_photo_reviews ENABLE ROW LEVEL SECURITY",
        # Punch edit history (Neil, 10/29/2026): the time an employee asked
        # for and the approver's note, kept after the decision. models.TimePunch.
        "ALTER TABLE time_punches ADD COLUMN IF NOT EXISTS edit_requested_at VARCHAR DEFAULT ''",
        "ALTER TABLE time_punches ADD COLUMN IF NOT EXISTS edit_note VARCHAR DEFAULT ''",
        # Performance: review calibration, peer feedback, kudos and improvement
        # plans (Neil, Oct 29 2026). Three new tables - explicit RLS.
        # models.PerfReview / PerfFeedback / PerfKudos / PerfPlan.
        "ALTER TABLE hr_perf_reviews ADD COLUMN IF NOT EXISTS calibrated_from VARCHAR DEFAULT ''",
        "ALTER TABLE hr_perf_reviews ADD COLUMN IF NOT EXISTS calibrated_by VARCHAR DEFAULT ''",
        "ALTER TABLE hr_perf_reviews ADD COLUMN IF NOT EXISTS calibrated_at VARCHAR DEFAULT ''",
        "ALTER TABLE hr_perf_feedback ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE hr_perf_kudos ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE hr_perf_plans ENABLE ROW LEVEL SECURITY",
        # Notes (Dashboard > Notes, Neil 10/29/2026) - two new tables, explicit
        # RLS. models.NexusNote / NexusNoteVersion.
        "ALTER TABLE nexus_notes ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE nexus_note_versions ENABLE ROW LEVEL SECURITY",
        # Notes working together (Neil 10/30/2026): seen revs, the live
        # co-typing state and key, and who has a note open - one new table,
        # explicit RLS. models.NexusNote / NexusNotePresence.
        "ALTER TABLE nexus_notes ADD COLUMN IF NOT EXISTS seen TEXT DEFAULT '{}'",
        "ALTER TABLE nexus_notes ADD COLUMN IF NOT EXISTS ydoc TEXT DEFAULT ''",
        "ALTER TABLE nexus_notes ADD COLUMN IF NOT EXISTS yepoch VARCHAR DEFAULT ''",
        "ALTER TABLE nexus_notes ADD COLUMN IF NOT EXISTS collab_key VARCHAR DEFAULT ''",
        "ALTER TABLE nexus_note_presence ENABLE ROW LEVEL SECURITY",
        # Cubby tasks in Nexus Tasks (Neil, Oct 30 2026, cubby_tasks.py): the
        # pointer on the task and the link table, a new table with explicit
        # RLS. models.Task.cubby_task_id, models.CubbyTaskLink.
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS cubby_task_id VARCHAR DEFAULT ''",
        # Training due modes and escalation (Sagar, 11/03/2026): a rule or plan due
        # by one date, an onboarding-only rule, escalation to the supervisor, the
        # first escalation stamp, a course's default due days. Existing tables,
        # no new RLS. models.KbAssignmentRule / KbTrainingPlan / KbCourseAssignment / KbCourse.
        "ALTER TABLE kb_assignment_rules ADD COLUMN IF NOT EXISTS due_date VARCHAR DEFAULT ''",
        "ALTER TABLE kb_assignment_rules ADD COLUMN IF NOT EXISTS new_hires_only BOOLEAN DEFAULT FALSE",
        "ALTER TABLE kb_assignment_rules ADD COLUMN IF NOT EXISTS escalate_days INTEGER DEFAULT 0",
        "ALTER TABLE kb_training_plans ADD COLUMN IF NOT EXISTS due_date VARCHAR DEFAULT ''",
        "ALTER TABLE kb_course_assignments ADD COLUMN IF NOT EXISTS escalated_at VARCHAR DEFAULT ''",
        "ALTER TABLE kb_courses ADD COLUMN IF NOT EXISTS default_due_days INTEGER DEFAULT 0",
        "CREATE INDEX IF NOT EXISTS ix_tasks_cubby_task_id ON tasks (cubby_task_id)",
        "ALTER TABLE cubby_task_links ENABLE ROW LEVEL SECURITY",
        # Cubby task notes as comments (Sagar, 11/03/2026): which warehouse
        # notes a link has already posted. models.CubbyTaskLink.note_ids.
        "ALTER TABLE cubby_task_links ADD COLUMN IF NOT EXISTS note_ids JSON",
        # Nexus edits (description, due date) on their way to Cubby
        # (12/14/2026). models.CubbyTaskLink.
        "ALTER TABLE cubby_task_links ADD COLUMN IF NOT EXISTS edit_fields VARCHAR DEFAULT ''",
        "ALTER TABLE cubby_task_links ADD COLUMN IF NOT EXISTS edit_attempts INTEGER DEFAULT 0",
        "ALTER TABLE cubby_task_links ADD COLUMN IF NOT EXISTS edit_error VARCHAR DEFAULT ''",
        "ALTER TABLE cubby_task_links ADD COLUMN IF NOT EXISTS cubby_description TEXT",
        "ALTER TABLE cubby_task_links ADD COLUMN IF NOT EXISTS by_default BOOLEAN DEFAULT FALSE",
        # Boards (Neil 11/02/2026): a whiteboard is a note - its drawing, a
        # thumbnail and where a Mark Up came from; versions keep the drawing.
        # Existing tables, no new RLS. models.NexusNote / NexusNoteVersion.
        "ALTER TABLE nexus_notes ADD COLUMN IF NOT EXISTS scene TEXT DEFAULT ''",
        "ALTER TABLE nexus_notes ADD COLUMN IF NOT EXISTS thumb_url VARCHAR DEFAULT ''",
        "ALTER TABLE nexus_notes ADD COLUMN IF NOT EXISTS source TEXT DEFAULT ''",
        "ALTER TABLE nexus_note_versions ADD COLUMN IF NOT EXISTS scene TEXT DEFAULT ''",
        # Announcements reach (Neil 11/02/2026): a picture or file on a post,
        # publish later, a notify choice, and the publish stamp. Existing
        # table, no new RLS. models.Announcement.
        "ALTER TABLE nexus_announcements ADD COLUMN IF NOT EXISTS image_url VARCHAR DEFAULT ''",
        "ALTER TABLE nexus_announcements ADD COLUMN IF NOT EXISTS file_url VARCHAR DEFAULT ''",
        "ALTER TABLE nexus_announcements ADD COLUMN IF NOT EXISTS file_name VARCHAR DEFAULT ''",
        "ALTER TABLE nexus_announcements ADD COLUMN IF NOT EXISTS publish_at VARCHAR DEFAULT ''",
        "ALTER TABLE nexus_announcements ADD COLUMN IF NOT EXISTS notify VARCHAR DEFAULT 'quiet'",
        "ALTER TABLE nexus_announcements ADD COLUMN IF NOT EXISTS notified_at VARCHAR DEFAULT ''",
        # Posts from before these columns were belled at create: stamp them
        # published, or the first publish pass would bell everyone again.
        "UPDATE nexus_announcements SET notified_at = created_at WHERE notified_at = '' AND publish_at = ''",
        # Forms (Neil 11/02/2026): a form is a DocTemplate with an audience;
        # its entries are a new table - RLS per CLAUDE.md. models.DocTemplate / DocFormEntry.
        "ALTER TABLE doc_templates ADD COLUMN IF NOT EXISTS audience VARCHAR DEFAULT 'company'",
        "ALTER TABLE doc_templates ADD COLUMN IF NOT EXISTS work_site_id VARCHAR DEFAULT ''",
        "ALTER TABLE doc_templates ADD COLUMN IF NOT EXISTS show_on_shifts INTEGER DEFAULT 0",
        "ALTER TABLE doc_form_entries ENABLE ROW LEVEL SECURITY",
        # A published version keeps its field list (entries read against it). models.DocTemplateVersion.
        "ALTER TABLE doc_template_versions ADD COLUMN IF NOT EXISTS field_defs JSONB",
        # Work-site audience (Neil, 11/02/2026).
        "ALTER TABLE nexus_announcements ADD COLUMN IF NOT EXISTS work_site_id VARCHAR DEFAULT ''",
        # Federal forms in hiring packets (Neil, 11/02/2026): which of the W-4,
        # I-9 and Direct Deposit Authorization a US hiring packet sends.
        # models.HrPacketSetting.federal_forms. Additive.
        "ALTER TABLE hr_packet_settings ADD COLUMN IF NOT EXISTS federal_forms JSONB DEFAULT '[]'::jsonb",
        # Who fills each variable, per packet (Nov 3 2026): models.HrPacketSetting.field_sources.
        "ALTER TABLE hr_packet_settings ADD COLUMN IF NOT EXISTS field_sources JSONB DEFAULT '{}'::jsonb",
        # The intake form's order, per packet (12/24/2026). models.HrPacketSetting.intake_order.
        "ALTER TABLE hr_packet_settings ADD COLUMN IF NOT EXISTS intake_order JSONB DEFAULT '[]'::jsonb",
        # Sign-in notices (Neil, 11/02/2026): where each session signed in from
        # (sign_in_watch.record) and the new nexus_sign_ins table's RLS.
        # models.ServerSession / NexusSignIn.
        "ALTER TABLE server_sessions ADD COLUMN IF NOT EXISTS ip VARCHAR DEFAULT ''",
        "ALTER TABLE server_sessions ADD COLUMN IF NOT EXISTS user_agent VARCHAR DEFAULT ''",
        "ALTER TABLE server_sessions ADD COLUMN IF NOT EXISTS ua_summary VARCHAR DEFAULT ''",
        "ALTER TABLE server_sessions ADD COLUMN IF NOT EXISTS location VARCHAR DEFAULT ''",
        "ALTER TABLE nexus_sign_ins ENABLE ROW LEVEL SECURITY",
        # The screen lock (Neil, 01/01/2027, screen_lock.py). models.ServerSession / NexusScreenPin.
        "ALTER TABLE server_sessions ADD COLUMN IF NOT EXISTS locked_at VARCHAR DEFAULT ''",
        "ALTER TABLE server_sessions ADD COLUMN IF NOT EXISTS lock_tries INTEGER DEFAULT 0",
        "ALTER TABLE server_sessions ADD COLUMN IF NOT EXISTS lock_left INTEGER DEFAULT 0",
        "ALTER TABLE server_sessions ADD COLUMN IF NOT EXISTS lock_ready INTEGER DEFAULT 0",
        "ALTER TABLE server_sessions ADD COLUMN IF NOT EXISTS pin_reset_at VARCHAR DEFAULT ''",
        "ALTER TABLE nexus_screen_pins ENABLE ROW LEVEL SECURITY",
        # The weather follows the jobsite (Neil, call of 10/30/2026): a shift
        # names where it is worked ('' = the team's site, 'project-<id>' a
        # construction project, 'site-<id>' a company site - jobsites.py), and
        # Weather Watch / Weather Call key each band, notice and call on the
        # team, the day AND that place ('' = the team's site, as before).
        "ALTER TABLE scheduled_shifts ADD COLUMN IF NOT EXISTS jobsite VARCHAR DEFAULT ''",
        "ALTER TABLE weather_outlook ADD COLUMN IF NOT EXISTS place VARCHAR DEFAULT ''",
        "ALTER TABLE weather_advisories ADD COLUMN IF NOT EXISTS place VARCHAR DEFAULT ''",
        "ALTER TABLE weather_decisions ADD COLUMN IF NOT EXISTS place VARCHAR DEFAULT ''",
        # Items redesign (Neil, 11/02/2026): Borrow asks for a return date on a
        # calendar (the date the borrower picked, item_due.due_date), and each
        # item type carries a Borrowable switch (NULL = the default) and its
        # longest loan in days (0 = the 90-day ceiling).
        "ALTER TABLE item_checkouts ADD COLUMN IF NOT EXISTS requested_due_date VARCHAR DEFAULT ''",
        "ALTER TABLE item_types ADD COLUMN IF NOT EXISTS borrowable BOOLEAN",
        "ALTER TABLE item_types ADD COLUMN IF NOT EXISTS max_loan_days INTEGER DEFAULT 0",
        # One-click stop for digest emails (the legal compliance pass,
        # 11/02/2026, email_optout.py): the digests this person turned off
        # from the email's own link or Profile > Email Settings, comma
        # separated ('' = none). models.NexusPersonPref.email_optouts.
        "ALTER TABLE nexus_person_prefs ADD COLUMN IF NOT EXISTS email_optouts VARCHAR DEFAULT ''",
        # Push Settings (Neil, 12/31/2026): the person's push choices as JSON
        # ('' = priority bells and punch reminders only). NexusPersonPref.push_prefs.
        "ALTER TABLE nexus_person_prefs ADD COLUMN IF NOT EXISTS push_prefs VARCHAR DEFAULT ''",
        # On the Schedule (Neil, 11/03/2026): 0 = never placed, counted or
        # alerted in scheduling; NULL / 1 = on. models.NexusEmployee.on_schedule.
        "ALTER TABLE nexus_employees ADD COLUMN IF NOT EXISTS on_schedule INTEGER DEFAULT 1",
        # Field offline (Neil, 11/03/2026): one stored answer per
        # Idempotency-Key the phone's outbox sends (backend/idempotency.py,
        # models.NexusIdempotencyKey; create_all makes the table). RLS per CLAUDE.md.
        "ALTER TABLE nexus_idempotency_keys ENABLE ROW LEVEL SECURITY",
        # Construction foundations (Neil, 11/03/2026, plan
        # https://claude.ai/artifact/B5jm924fPPQ85AEDjBoSHr): a job's company
        # (the company wall; '' = unknown, filled at startup by
        # construction_company.backfill), the jobsite's own time zone (from
        # its forecast), and the tags the crew puts on a daily log (delay /
        # safety / issue / weather). models.ConstructionProject / ConstructionDailyLog.
        "ALTER TABLE construction_projects ADD COLUMN IF NOT EXISTS company_id VARCHAR DEFAULT ''",
        "ALTER TABLE construction_projects ADD COLUMN IF NOT EXISTS time_zone VARCHAR DEFAULT ''",
        "ALTER TABLE construction_daily_logs ADD COLUMN IF NOT EXISTS tags JSON DEFAULT '[]'",
        # One weekly report per project, week and version - two workers (or two
        # Generate clicks) never both write the same version (review, 11/03/2026).
        "CREATE UNIQUE INDEX IF NOT EXISTS uq_construction_reports_week_version ON construction_weekly_reports (project_id, week_start, version)",
        # The Job, connected (Neil, 11/03/2026, plan phase 2): a job's type
        # (work_order | project - every older job is a project), its task
        # project (schedule, milestones, punch), the task milestone each old
        # construction milestone became (construction_tasks.migrate_milestones),
        # the Nexus person who owes an RFI's answer / decides a submittal (the
        # Approvals inbox), and the jobsite a punch was made at (stamped at
        # punch-in from that person-day's shift placement - never `category`,
        # which the leave rule reads). models.ConstructionProject /
        # ConstructionMilestone / ConstructionRfi / ConstructionSubmittal / TimePunch.
        "ALTER TABLE construction_projects ADD COLUMN IF NOT EXISTS job_type VARCHAR DEFAULT 'project'",
        "ALTER TABLE construction_projects ADD COLUMN IF NOT EXISTS task_project_id VARCHAR DEFAULT ''",
        "ALTER TABLE construction_milestones ADD COLUMN IF NOT EXISTS migrated_task_id VARCHAR DEFAULT ''",
        "ALTER TABLE construction_rfis ADD COLUMN IF NOT EXISTS responder_email VARCHAR DEFAULT ''",
        "ALTER TABLE construction_submittals ADD COLUMN IF NOT EXISTS approver_email VARCHAR DEFAULT ''",
        "ALTER TABLE time_punches ADD COLUMN IF NOT EXISTS jobsite VARCHAR DEFAULT ''",
        "CREATE INDEX IF NOT EXISTS ix_time_punches_jobsite ON time_punches (jobsite)",
        # ... and the construction job a form entry was filed for. models.DocFormEntry.
        "ALTER TABLE doc_form_entries ADD COLUMN IF NOT EXISTS linked_project_id VARCHAR DEFAULT ''",
        # Preventive maintenance (Construction plan phase 5, Neil 11/03/2026,
        # maintenance_services.py): a recurring service set straight on the
        # property - fixed dates, N after the last completion, or by the
        # asset's meter - with its asset / item, assignee, checklist and lead
        # days; each ticket's due day and equipment; and the new occurrence
        # table (the idempotency key per schedule + due date) - RLS.
        "ALTER TABLE property_maintenance_services ADD COLUMN IF NOT EXISTS kind VARCHAR DEFAULT ''",
        "ALTER TABLE property_maintenance_services ADD COLUMN IF NOT EXISTS asset_id VARCHAR DEFAULT ''",
        "ALTER TABLE property_maintenance_services ADD COLUMN IF NOT EXISTS item_id VARCHAR DEFAULT ''",
        "ALTER TABLE property_maintenance_services ADD COLUMN IF NOT EXISTS assignee_email VARCHAR DEFAULT ''",
        "ALTER TABLE property_maintenance_services ADD COLUMN IF NOT EXISTS checklist JSONB DEFAULT '[]'::jsonb",
        "ALTER TABLE property_maintenance_services ADD COLUMN IF NOT EXISTS lead_days INTEGER DEFAULT 0",
        "ALTER TABLE property_maintenance_services ADD COLUMN IF NOT EXISTS meter_field VARCHAR DEFAULT ''",
        "ALTER TABLE property_maintenance_services ADD COLUMN IF NOT EXISTS meter_every DOUBLE PRECISION DEFAULT 0",
        "ALTER TABLE property_maintenance_services ADD COLUMN IF NOT EXISTS meter_next DOUBLE PRECISION DEFAULT 0",
        "ALTER TABLE property_maintenance_services ADD COLUMN IF NOT EXISTS meter_last DOUBLE PRECISION DEFAULT 0",
        "ALTER TABLE property_maintenance_services ADD COLUMN IF NOT EXISTS overdue_alerted_for VARCHAR DEFAULT ''",
        "ALTER TABLE property_maintenance_services ADD COLUMN IF NOT EXISTS attention VARCHAR DEFAULT ''",
        "ALTER TABLE property_maintenance_services ADD COLUMN IF NOT EXISTS due_day INTEGER DEFAULT 0",
        "ALTER TABLE task_tickets ADD COLUMN IF NOT EXISTS pm_due_on VARCHAR DEFAULT ''",
        "ALTER TABLE task_tickets ADD COLUMN IF NOT EXISTS equipment_asset_id VARCHAR DEFAULT ''",
        "CREATE INDEX IF NOT EXISTS ix_task_tickets_pm_due_on ON task_tickets (pm_due_on)",
        "CREATE INDEX IF NOT EXISTS ix_task_tickets_equipment_asset_id ON task_tickets (equipment_asset_id)",
        "ALTER TABLE property_maintenance_occurrences ENABLE ROW LEVEL SECURITY",
        # Construction money (Neil, 11/03/2026, plan phase 4): a job's
        # existing Intacct Project-Job code and the entity it books to (read
        # from the books through the accounting proxy, construction_money.py),
        # and the job a purchase request or a reimbursement was for ('' =
        # none). models.ConstructionProject / Requisition / ExpenseReimbursement.
        "ALTER TABLE construction_projects ADD COLUMN IF NOT EXISTS intacct_project_id VARCHAR DEFAULT ''",
        "ALTER TABLE construction_projects ADD COLUMN IF NOT EXISTS intacct_entity VARCHAR DEFAULT ''",
        "ALTER TABLE requisitions ADD COLUMN IF NOT EXISTS job_id VARCHAR DEFAULT ''",
        "ALTER TABLE expense_reimbursements ADD COLUMN IF NOT EXISTS job_id VARCHAR DEFAULT ''",
        "CREATE INDEX IF NOT EXISTS ix_requisitions_job_id ON requisitions (job_id)",
        "CREATE INDEX IF NOT EXISTS ix_expense_reimbursements_job_id ON expense_reimbursements (job_id)",
        # Field and Closeout (Neil, 11/03/2026, plan phase 3 - construction_field.py,
        # construction_changes.py, construction_closeout.py): a job's
        # superintendent (the missing-log bell) and closeout state; a daily
        # log's delay lines, what it was drafted from, where its weather came
        # from and its typed-name signature; a photo's own tags, spot, the
        # photo a markup was drawn on and the punch item it proves; the
        # before / after pairs a weekly report keeps. Five new tables (photo
        # pairs, punch meta, field tickets, change orders, closeout records):
        # create_all makes them, RLS here. models / construction_models.
        "ALTER TABLE construction_projects ADD COLUMN IF NOT EXISTS superintendent_email VARCHAR DEFAULT ''",
        "ALTER TABLE construction_projects ADD COLUMN IF NOT EXISTS closeout JSON DEFAULT '{}'",
        "ALTER TABLE construction_daily_logs ADD COLUMN IF NOT EXISTS delays JSON DEFAULT '[]'",
        "ALTER TABLE construction_daily_logs ADD COLUMN IF NOT EXISTS prefill JSON DEFAULT '{}'",
        "ALTER TABLE construction_daily_logs ADD COLUMN IF NOT EXISTS weather_source VARCHAR DEFAULT ''",
        "ALTER TABLE construction_daily_logs ADD COLUMN IF NOT EXISTS signed_name VARCHAR DEFAULT ''",
        "ALTER TABLE construction_daily_logs ADD COLUMN IF NOT EXISTS signed_at VARCHAR DEFAULT ''",
        "ALTER TABLE construction_media ADD COLUMN IF NOT EXISTS tags JSON DEFAULT '[]'",
        "ALTER TABLE construction_media ADD COLUMN IF NOT EXISTS location_text VARCHAR DEFAULT ''",
        "ALTER TABLE construction_media ADD COLUMN IF NOT EXISTS source_media_id VARCHAR DEFAULT ''",
        "ALTER TABLE construction_media ADD COLUMN IF NOT EXISTS task_id VARCHAR DEFAULT ''",
        "ALTER TABLE construction_weekly_reports ADD COLUMN IF NOT EXISTS pair_ids JSON DEFAULT '[]'",
        # Construction Round Two (11/05/2026): the job's size (cost per unit
        # and per square foot), subs on site on a daily log, an inspection's
        # scheduled day. models.ConstructionProject / ConstructionDailyLog /
        # ConstructionCloseoutRecord.
        "ALTER TABLE construction_projects ADD COLUMN IF NOT EXISTS units INTEGER DEFAULT 0",
        "ALTER TABLE construction_projects ADD COLUMN IF NOT EXISTS square_feet INTEGER DEFAULT 0",
        "ALTER TABLE construction_daily_logs ADD COLUMN IF NOT EXISTS subs JSON DEFAULT '[]'",
        "ALTER TABLE construction_closeout_records ADD COLUMN IF NOT EXISTS due_on VARCHAR DEFAULT ''",
        "ALTER TABLE construction_photo_pairs ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE construction_punch_meta ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE construction_field_tickets ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE construction_change_orders ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE construction_closeout_records ENABLE ROW LEVEL SECURITY",
        # Subs and their papers (Round Two item 7, 11/05/2026): models.VendorCompliance.
        "ALTER TABLE vendor_compliance ENABLE ROW LEVEL SECURITY",
        # Drawings, the current set (Round Two item 9, 11/06/2026): models.ConstructionDrawing.
        "ALTER TABLE construction_drawings ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE shifts ADD COLUMN IF NOT EXISTS group_ids VARCHAR DEFAULT ''",
        # A role's job description from Documents (Nov 4 2026): models.NexusGroup.jd_template_id.
        "ALTER TABLE nexus_groups ADD COLUMN IF NOT EXISTS jd_template_id VARCHAR DEFAULT ''",
        # A company's IT Support Contact (Nov 4 2026): models.HrEntity.it_contact_email.
        "ALTER TABLE hr_entities ADD COLUMN IF NOT EXISTS it_contact_email VARCHAR DEFAULT ''",
        # The domain new work emails are made on (12/24/2026): models.HrEntity.work_email_domain.
        "ALTER TABLE hr_entities ADD COLUMN IF NOT EXISTS work_email_domain VARCHAR DEFAULT ''",
        # A role's documents sent with the offer letter, in order (Nov 4 2026): models.NexusGroup.offer_docs.
        "ALTER TABLE nexus_groups ADD COLUMN IF NOT EXISTS offer_docs JSONB DEFAULT '[]'::jsonb",
        # MRI lease documents folder (Urmi, 11/03/2026, Teams Nexus -
        # Accounting): the lease's Egnyte folder, like MRE's per-vendor one.
        # models.Lease.egnyte_folder.
        "ALTER TABLE leases ADD COLUMN IF NOT EXISTS egnyte_folder VARCHAR DEFAULT ''",
        # Workers' comp class code, state and description (Charmi / Neil,
        # 11/05/2026, Teams Nexus - Accounting): the insurer's sheet per rate.
        # models.WorkersCompRate.
        "ALTER TABLE workers_comp_rates ADD COLUMN IF NOT EXISTS class_code VARCHAR DEFAULT ''",
        "ALTER TABLE workers_comp_rates ADD COLUMN IF NOT EXISTS state VARCHAR DEFAULT ''",
        "ALTER TABLE workers_comp_rates ADD COLUMN IF NOT EXISTS description VARCHAR DEFAULT ''",
        # Workflow texts (11/05/2026, workflows/packs/core.py "sms"): 0 = a
        # workflow's Send A Text Message skips this person; set in Profile >
        # Phone Notifications. models.NexusPersonPref.workflow_sms.
        "ALTER TABLE nexus_person_prefs ADD COLUMN IF NOT EXISTS workflow_sms INTEGER DEFAULT 1",
        # Birthday and work anniversary posts in Teams (12/30/2026,
        # teams_celebrations.py): 0 = this person turned them off.
        # models.NexusPersonPref.celebrations.
        "ALTER TABLE nexus_person_prefs ADD COLUMN IF NOT EXISTS celebrations INTEGER DEFAULT 1",
        # Workflow texts and emails held for quiet hours or grouped into one
        # summary (11/05/2026, workflows/outbox.py) - a new table: explicit RLS.
        # models.WorkflowMessage.
        "ALTER TABLE workflow_messages ENABLE ROW LEVEL SECURITY",
        # Sheets and live editing (Neil, 11/05/2026, routers/documents.py
        # "Working together"): a sheet is a document of kind 'sheet'; shares
        # and the live session's Yjs state, epoch and channel key.
        # models.Document.
        "ALTER TABLE documents ADD COLUMN IF NOT EXISTS kind VARCHAR DEFAULT ''",
        "ALTER TABLE documents ADD COLUMN IF NOT EXISTS shared_with TEXT DEFAULT '[]'",
        "ALTER TABLE documents ADD COLUMN IF NOT EXISTS ydoc TEXT DEFAULT ''",
        "ALTER TABLE documents ADD COLUMN IF NOT EXISTS yepoch VARCHAR DEFAULT ''",
        "ALTER TABLE documents ADD COLUMN IF NOT EXISTS collab_key VARCHAR DEFAULT ''",
        # Commitments and lien waivers (Construction Round Two item 8, 11/06/2026): models.ConstructionCommitment.
        "ALTER TABLE construction_commitments ENABLE ROW LEVEL SECURITY",
        # Board templates (Neil, 11/06/2026): a board its owner starts new boards from. models.NexusNote.
        "ALTER TABLE nexus_notes ADD COLUMN IF NOT EXISTS is_template BOOLEAN DEFAULT FALSE",
        # Learning paths (Neil, 11/07/2026): a course's level and tags in the
        # catalog; a training plan is a path with a kind, stages and open
        # enrollment. Existing tables, no new RLS. models.KbCourse / KbTrainingPlan.
        "ALTER TABLE kb_courses ADD COLUMN IF NOT EXISTS level VARCHAR DEFAULT ''",
        "ALTER TABLE kb_courses ADD COLUMN IF NOT EXISTS tags VARCHAR DEFAULT ''",
        "ALTER TABLE kb_training_plans ADD COLUMN IF NOT EXISTS kind VARCHAR DEFAULT 'custom'",
        "ALTER TABLE kb_training_plans ADD COLUMN IF NOT EXISTS stages TEXT DEFAULT ''",
        "ALTER TABLE kb_training_plans ADD COLUMN IF NOT EXISTS open_enrollment BOOLEAN DEFAULT TRUE",
        # Keeps Up (Neil 11/07/2026): the modules a course teaches, when it was
        # last reviewed, and the What's New entries that make it worth a look.
        # models.KbCourse; kb_currency.py fills the flag.
        "ALTER TABLE kb_courses ADD COLUMN IF NOT EXISTS teaches VARCHAR DEFAULT ''",
        "ALTER TABLE kb_courses ADD COLUMN IF NOT EXISTS reviewed_at VARCHAR DEFAULT ''",
        "ALTER TABLE kb_courses ADD COLUMN IF NOT EXISTS review_flag TEXT DEFAULT ''",
        # Refresher (Neil 11/07/2026): spaced repetition - a new table, explicit
        # RLS. models.KbRefresherItem.
        "ALTER TABLE kb_refresher_items ENABLE ROW LEVEL SECURITY",
        # Kudos thanks (Neil, 11/08/2026): the value tag and the recipient's first
        # look; one new table - explicit RLS. models.PerfKudos / PerfKudosThanks.
        "ALTER TABLE hr_perf_kudos ADD COLUMN IF NOT EXISTS value VARCHAR DEFAULT ''",
        "ALTER TABLE hr_perf_kudos ADD COLUMN IF NOT EXISTS seen_at VARCHAR DEFAULT ''",
        "ALTER TABLE perf_kudos_thanks ENABLE ROW LEVEL SECURITY",
        # Kudos on Teams (Neil, 11/12/2026): the post's place and message id,
        # where a thanks came from, and two new tables - explicit RLS.
        # models.PerfKudos / PerfKudosThanks / TeamsUserMap / TeamsSubscription.
        "ALTER TABLE hr_perf_kudos ADD COLUMN IF NOT EXISTS teams_post JSON DEFAULT '{}'",
        "ALTER TABLE hr_perf_kudos ADD COLUMN IF NOT EXISTS teams_message_id VARCHAR DEFAULT ''",
        "ALTER TABLE hr_perf_kudos ADD COLUMN IF NOT EXISTS teams_sync_due_at VARCHAR DEFAULT ''",
        "ALTER TABLE hr_perf_kudos ADD COLUMN IF NOT EXISTS teams_synced_at VARCHAR DEFAULT ''",
        "CREATE INDEX IF NOT EXISTS ix_hr_perf_kudos_teams_message_id ON hr_perf_kudos (teams_message_id)",
        "CREATE INDEX IF NOT EXISTS ix_hr_perf_kudos_teams_sync_due_at ON hr_perf_kudos (teams_sync_due_at)",
        "ALTER TABLE perf_kudos_thanks ADD COLUMN IF NOT EXISTS via VARCHAR DEFAULT ''",
        "ALTER TABLE perf_kudos_thanks ADD COLUMN IF NOT EXISTS teams_reaction VARCHAR DEFAULT ''",
        "ALTER TABLE perf_kudos_thanks ADD COLUMN IF NOT EXISTS teams_reply_id VARCHAR DEFAULT ''",
        "ALTER TABLE teams_user_map ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE teams_subscriptions ENABLE ROW LEVEL SECURITY",
        # Automatic scheduling (Neil, 11/08/2026): a task's mode and its lags
        # per predecessor - every existing task stays manual. models.Task,
        # task_schedule.py.
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS schedule_mode VARCHAR DEFAULT 'manual'",
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS dependency_lags JSON DEFAULT '{}'",
        # Project health (Neil, 11/08/2026): who set a project's status, when
        # and why. models.TaskProject.
        "ALTER TABLE task_projects ADD COLUMN IF NOT EXISTS status_note VARCHAR DEFAULT ''",
        "ALTER TABLE task_projects ADD COLUMN IF NOT EXISTS status_set_by VARCHAR DEFAULT ''",
        "ALTER TABLE task_projects ADD COLUMN IF NOT EXISTS status_set_at VARCHAR DEFAULT ''",
        # Schedule baselines (Neil, 11/08/2026): a new table, explicit RLS.
        # models.TaskProjectBaseline.
        "ALTER TABLE task_project_baselines ENABLE ROW LEVEL SECURITY",
        # Construction Round Three fixes (Neil, 11/11/2026): files on an RFI,
        # and the RFI a change order was made from. Existing tables, no new
        # RLS. models.ConstructionRfi / ConstructionChangeOrder.
        "ALTER TABLE construction_rfis ADD COLUMN IF NOT EXISTS document_urls JSON DEFAULT '[]'",
        "ALTER TABLE construction_change_orders ADD COLUMN IF NOT EXISTS rfi_id VARCHAR DEFAULT ''",
        # The client on a job (an Intacct customer and who signs) and a
        # commitment's cost code (Round Three item 2, 11/11/2026). Existing
        # tables, no new RLS. models.ConstructionProject / ConstructionCommitment.
        "ALTER TABLE construction_projects ADD COLUMN IF NOT EXISTS client_id VARCHAR DEFAULT ''",
        "ALTER TABLE construction_projects ADD COLUMN IF NOT EXISTS client_name VARCHAR DEFAULT ''",
        "ALTER TABLE construction_projects ADD COLUMN IF NOT EXISTS client_contact_name VARCHAR DEFAULT ''",
        "ALTER TABLE construction_projects ADD COLUMN IF NOT EXISTS client_contact_email VARCHAR DEFAULT ''",
        "ALTER TABLE construction_commitments ADD COLUMN IF NOT EXISTS cost_code VARCHAR DEFAULT ''",
        # Labor by cost code (Round Three item 3, 11/11/2026): a job's labor
        # codes and the code on an IN punch. Existing tables, no new RLS.
        # models.ConstructionProject / TimePunch.
        "ALTER TABLE construction_projects ADD COLUMN IF NOT EXISTS labor_codes JSON DEFAULT '[]'",
        "ALTER TABLE time_punches ADD COLUMN IF NOT EXISTS cost_code VARCHAR DEFAULT ''",
        # Outside parties (Round Three item 4, 11/11/2026): a punch item's sub
        # and who answered an RFI through a link (existing tables), and the
        # link table itself - a new table, explicit RLS.
        # models.ConstructionPunchMeta / ConstructionRfi / ConstructionOutsideLink.
        "ALTER TABLE construction_punch_meta ADD COLUMN IF NOT EXISTS sub_vendor_id VARCHAR DEFAULT ''",
        "ALTER TABLE construction_rfis ADD COLUMN IF NOT EXISTS answered_by VARCHAR DEFAULT ''",
        "ALTER TABLE construction_outside_links ENABLE ROW LEVEL SECURITY",
        # Investor Relations live from the books (Neil, 11/11/2026): a deal's
        # Intacct entity, an investor's partner equity accounts.
        # models.IrFund / IrInvestor.
        "ALTER TABLE ir_funds ADD COLUMN IF NOT EXISTS intacct_entity VARCHAR DEFAULT ''",
        "ALTER TABLE ir_investors ADD COLUMN IF NOT EXISTS intacct_accounts VARCHAR DEFAULT ''",
        "CREATE UNIQUE INDEX IF NOT EXISTS ux_ir_funds_intacct_entity ON ir_funds (intacct_entity) WHERE intacct_entity <> ''",
        # A member's percentage in the operating agreement (Neil, 11/11/2026).
        "ALTER TABLE ir_commitments ADD COLUMN IF NOT EXISTS membership_pct DOUBLE PRECISION",
        # Meeting Notes (Neil, 11/12/2026): which note is whose notes for which
        # Teams meeting - a new table, explicit RLS. models.NexusMeetingNote.
        "ALTER TABLE nexus_meeting_notes ENABLE ROW LEVEL SECURITY",
        # Meeting Notes Phase 2 (Neil, 11/12/2026): the series a meeting belongs
        # to and the ready bell's marks. Existing table, no new RLS.
        "ALTER TABLE nexus_meeting_notes ADD COLUMN IF NOT EXISTS series_id VARCHAR DEFAULT ''",
        "ALTER TABLE nexus_meeting_notes ADD COLUMN IF NOT EXISTS transcript_ready_at VARCHAR DEFAULT ''",
        "ALTER TABLE nexus_meeting_notes ADD COLUMN IF NOT EXISTS ready_checked_at VARCHAR DEFAULT ''",
        "CREATE INDEX IF NOT EXISTS ix_nexus_meeting_notes_series_id ON nexus_meeting_notes (series_id)",
        # Meeting Notes Phase 3 (Neil, 11/12/2026): what kind of meeting and
        # another service's link (existing table); the transcripts made on the
        # device - a new table, explicit RLS. models.NexusMeetingTranscript.
        "ALTER TABLE nexus_meeting_notes ADD COLUMN IF NOT EXISTS kind VARCHAR DEFAULT 'teams'",
        "ALTER TABLE nexus_meeting_notes ADD COLUMN IF NOT EXISTS online_url TEXT DEFAULT ''",
        "ALTER TABLE nexus_meeting_transcripts ENABLE ROW LEVEL SECURITY",
        # Build Mode in the cloud (Neil, 11/12/2026): the Claude Code cloud
        # session a sent pin is being worked in, shown as Open Claude Session
        # on the pin and its Build Session (build_mode_cloud.py).
        "ALTER TABLE dev_notes ADD COLUMN IF NOT EXISTS claude_session_url VARCHAR DEFAULT ''",
        "ALTER TABLE dev_note_sessions ADD COLUMN IF NOT EXISTS claude_session_url VARCHAR DEFAULT ''",
        # Send To Claude Code on a ticket (Neil, 11/12/2026: everyone outside
        # the IT development team comes in through a ticket): the pin keeps
        # which ticket it was made from (build_mode_tickets.py).
        "ALTER TABLE dev_notes ADD COLUMN IF NOT EXISTS ticket_id VARCHAR DEFAULT ''",
        "ALTER TABLE dev_notes ADD COLUMN IF NOT EXISTS ticket_code VARCHAR DEFAULT ''",
        # A person's own time zone and working hours (11/13/2026): set by the
        # person under My Profile > Date & Time. time_zone '' = not set, the
        # Contact Directory keeps inferring it (routers/directory._tz_name);
        # work_start / work_end are "HH:MM" in that zone.
        "ALTER TABLE nexus_employees ADD COLUMN IF NOT EXISTS time_zone VARCHAR DEFAULT ''",
        "ALTER TABLE nexus_employees ADD COLUMN IF NOT EXISTS work_start VARCHAR DEFAULT ''",
        "ALTER TABLE nexus_employees ADD COLUMN IF NOT EXISTS work_end VARCHAR DEFAULT ''",
        "ALTER TABLE vault_credentials ADD COLUMN IF NOT EXISTS site_id VARCHAR DEFAULT ''",
        # Return Pending (Neil, 11/14/2026): a checkout still out with someone
        # who was offboarded stays out until Received / Lost on the exit.
        "ALTER TABLE item_checkouts ADD COLUMN IF NOT EXISTS holder_left_at VARCHAR DEFAULT ''",
        # Accounting > Entities (Neil, 11/17/2026): each entity's legal record
        # and the owners of entities that are not deals - two new tables,
        # explicit RLS - and the investor profile that IS one of our entities.
        # models.LegalEntity / LegalEntityOwner / IrInvestor.
        "ALTER TABLE legal_entities ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE legal_entity_owners ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE ir_investors ADD COLUMN IF NOT EXISTS legal_entity_code VARCHAR DEFAULT ''",
        # MRE (Charmi, 11/18/2026): a line's amount changes with their dates,
        # and the months a tenant pays the bill. models.RecurringExpense.amount_changes.
        "ALTER TABLE recurring_expenses ADD COLUMN IF NOT EXISTS amount_changes JSON DEFAULT '[]'",
        # The guarantee record on a loan (Neil, 11/21/2026): recourse and the
        # guarantors, kept beside the loan. models.AccountingLoanSetting,
        # loan_guarantees.py.
        "ALTER TABLE accounting_loan_settings ADD COLUMN IF NOT EXISTS recourse VARCHAR DEFAULT ''",
        "ALTER TABLE accounting_loan_settings ADD COLUMN IF NOT EXISTS guarantors JSON DEFAULT '[]'",
        # A job's budget, line by line (Neil, 11/28/2026 - the development money
        # plan): create_all builds the table, with RLS disabled.
        # models.ConstructionBudgetLine, construction_budget.py.
        "ALTER TABLE construction_budget_lines ENABLE ROW LEVEL SECURITY",
        # Draws on a job's budget (Neil, 11/28/2026): models.ConstructionDraw, construction_draws.py.
        "ALTER TABLE construction_draws ENABLE ROW LEVEL SECURITY",
        # Schedule Punch Out (Pranshu, 12/01/2026, scheduled_punch_out.py): the
        # UTC time an End of Day message and its punch out are held for.
        "ALTER TABLE time_bod ADD COLUMN IF NOT EXISTS scheduled_out TEXT DEFAULT ''",
        # Where it was scheduled from - the clock-out carries it (Neil, 12/01/2026, via Pranshu).
        "ALTER TABLE time_bod ADD COLUMN IF NOT EXISTS scheduled_meta TEXT DEFAULT ''",
        # Time Clock exemptions per person (Pranshu, 12/01/2026), People > Time &
        # Scheduling: each adds to the role / group flag of the same name.
        "ALTER TABLE nexus_employees ADD COLUMN IF NOT EXISTS monitoring_exempt INTEGER DEFAULT 0",
        "ALTER TABLE nexus_employees ADD COLUMN IF NOT EXISTS bod_exempt INTEGER DEFAULT 0",
        "ALTER TABLE nexus_employees ADD COLUMN IF NOT EXISTS time_tracking_exempt INTEGER DEFAULT 0",
        # Once a year each login's owner says who can open it is still right
        # (Neil, 12/01/2026, vault_review.py): when they last did.
        "ALTER TABLE vault_credentials ADD COLUMN IF NOT EXISTS access_reviewed_at VARCHAR DEFAULT ''",
        # A site's own internet address: a rough-location punch from it is at the site (Pranshu, 12/01/2026).
        "ALTER TABLE hr_work_sites ADD COLUMN IF NOT EXISTS office_ips TEXT DEFAULT ''",
        # Marketing > Review Bonus (12/02/2026, review_bonus.py): new tables.
        "ALTER TABLE review_bonus_mentions ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE review_bonus_yelp ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE review_bonus_reports ENABLE ROW LEVEL SECURITY",
        # Loans (Neil, 12/02/2026): fin_loans keeps 0 for "not set", so a rate
        # typed as 0% (or a payment typed as $0) is marked here to read back as 0.
        "ALTER TABLE accounting_loan_settings ADD COLUMN IF NOT EXISTS rate_zero BOOLEAN DEFAULT FALSE",
        "ALTER TABLE accounting_loan_settings ADD COLUMN IF NOT EXISTS payment_zero BOOLEAN DEFAULT FALSE",
        # Accounting > MRE: a note and a review mark on one month of a line (Neil, 12/02/2026): new table.
        "ALTER TABLE recurring_expense_month_notes ENABLE ROW LEVEL SECURITY",
        # Ask My Accountant (Neil, 12/02/2026: "all the entry fields should be there as
        # columns"): a question keeps the line's Customer, Employee, Item, Project-Job and Doc No.
        "ALTER TABLE accounting_ama_threads ADD COLUMN IF NOT EXISTS customer VARCHAR DEFAULT ''",
        "ALTER TABLE accounting_ama_threads ADD COLUMN IF NOT EXISTS employee VARCHAR DEFAULT ''",
        "ALTER TABLE accounting_ama_threads ADD COLUMN IF NOT EXISTS item VARCHAR DEFAULT ''",
        "ALTER TABLE accounting_ama_threads ADD COLUMN IF NOT EXISTS project VARCHAR DEFAULT ''",
        "ALTER TABLE accounting_ama_threads ADD COLUMN IF NOT EXISTS doc_no VARCHAR DEFAULT ''",
        # ... and the line's new Memo for Intacct, pushed through the bookkeeper's review.
        "ALTER TABLE accounting_ama_line_reviews ADD COLUMN IF NOT EXISTS new_memo VARCHAR DEFAULT ''",
        # ... and every other field of the line (department, vendor, customer, employee, project, item).
        "ALTER TABLE accounting_ama_line_reviews ADD COLUMN IF NOT EXISTS field_changes JSON DEFAULT '{}'",
        # California protected leave (Neil, 12/03/2026, bereavement.py): Bereavement
        # and Reproductive Loss - the kind, relative, day of the loss, how it is paid,
        # whether it was protected when filed, and HR's proof request.
        "ALTER TABLE time_off_requests ADD COLUMN IF NOT EXISTS leave_kind VARCHAR DEFAULT ''",
        "ALTER TABLE time_off_requests ADD COLUMN IF NOT EXISTS relationship VARCHAR DEFAULT ''",
        "ALTER TABLE time_off_requests ADD COLUMN IF NOT EXISTS loss_date VARCHAR DEFAULT ''",
        "ALTER TABLE time_off_requests ADD COLUMN IF NOT EXISTS pay_with VARCHAR DEFAULT ''",
        "ALTER TABLE time_off_requests ADD COLUMN IF NOT EXISTS protected INTEGER DEFAULT 0",
        "ALTER TABLE time_off_requests ADD COLUMN IF NOT EXISTS protected_why VARCHAR DEFAULT ''",
        "ALTER TABLE time_off_requests ADD COLUMN IF NOT EXISTS proof_asked_at VARCHAR DEFAULT ''",
        "ALTER TABLE time_off_requests ADD COLUMN IF NOT EXISTS proof_asked_by VARCHAR DEFAULT ''",
        "ALTER TABLE time_off_requests ADD COLUMN IF NOT EXISTS proof_received_at VARCHAR DEFAULT ''",
        "ALTER TABLE time_off_requests ADD COLUMN IF NOT EXISTS proof_received_by VARCHAR DEFAULT ''",
        "ALTER TABLE time_off_requests ADD COLUMN IF NOT EXISTS proof_kind VARCHAR DEFAULT ''",
        "ALTER TABLE time_off_requests ADD COLUMN IF NOT EXISTS pay_split VARCHAR DEFAULT ''",
        # Warranty work on a ticket (Neil, 12/04/2026, construction plan Round
        # Two - Tickets): models.TaskTicket.warranty_work, ticket_warranties.py.
        "ALTER TABLE task_tickets ADD COLUMN IF NOT EXISTS warranty_work JSON DEFAULT '{}'",
        # Tickets redesign (Neil, 12/05/2026). The follow-up day of a parked
        # ticket and the bell sent for it (ticket_followup.py), and the
        # hand-off note that rides an assignee change. models.TaskTicket.
        "ALTER TABLE task_tickets ADD COLUMN IF NOT EXISTS follow_up_at VARCHAR DEFAULT ''",
        "ALTER TABLE task_tickets ADD COLUMN IF NOT EXISTS follow_up_notified_for VARCHAR DEFAULT ''",
        "ALTER TABLE task_tickets ADD COLUMN IF NOT EXISTS handoff_note VARCHAR DEFAULT ''",
        "ALTER TABLE task_tickets ADD COLUMN IF NOT EXISTS handoff_by_email VARCHAR DEFAULT ''",
        "ALTER TABLE task_tickets ADD COLUMN IF NOT EXISTS handoff_at VARCHAR DEFAULT ''",
        # ... and when each person last opened a ticket - a new table: explicit
        # RLS on top of the _enable_rls_everywhere sweep. models.TaskTicketSeen.
        "ALTER TABLE task_ticket_seen ENABLE ROW LEVEL SECURITY",
        # Approved time off on Outlook calendars (Neil, 12/05/2026) - a new
        # table: explicit RLS on top of the sweep. models.TimeOffCalendarEvent.
        "ALTER TABLE time_off_calendar_events ENABLE ROW LEVEL SECURITY",
        # A lease's property in Asset Management (Neil, 12/05/2026, One Place):
        # models.Lease.property_asset_id, place_links.property_for_lease.
        "ALTER TABLE leases ADD COLUMN IF NOT EXISTS property_asset_id VARCHAR DEFAULT ''",
        # The record a task was made from (12/05/2026). models.Task.origin_ref.
        "ALTER TABLE tasks ADD COLUMN IF NOT EXISTS origin_ref VARCHAR DEFAULT ''",
        # One Vendor (12/05/2026): the VENDORID beside a typed vendor name; a
        # purchase request's amount, vendor and property. routers/vendor_book.py.
        "ALTER TABLE task_tickets ADD COLUMN IF NOT EXISTS maintenance_vendor_id VARCHAR DEFAULT ''",
        "ALTER TABLE ticket_maintenance_records ADD COLUMN IF NOT EXISTS vendor_id VARCHAR DEFAULT ''",
        "ALTER TABLE requisitions ADD COLUMN IF NOT EXISTS est_amount VARCHAR DEFAULT ''",
        "ALTER TABLE requisitions ADD COLUMN IF NOT EXISTS vendor_name VARCHAR DEFAULT ''",
        "ALTER TABLE requisitions ADD COLUMN IF NOT EXISTS vendor_id VARCHAR DEFAULT ''",
        "ALTER TABLE requisitions ADD COLUMN IF NOT EXISTS property_asset_id VARCHAR DEFAULT ''",
        "ALTER TABLE requisitions ADD COLUMN IF NOT EXISTS property_name VARCHAR DEFAULT ''",
        # Marketing location groups (Neil, 12/04/2026): new table.
        "ALTER TABLE marketing_location_groups ENABLE ROW LEVEL SECURITY",
        # Google Ads changes made from Nexus (Neil, 12/10/2026): new table.
        "ALTER TABLE marketing_ads_changes ENABLE ROW LEVEL SECURITY",
        # Corrective Action (Neil, 12/07/2026, hr_incidents.py): six new tables.
        "ALTER TABLE hr_incidents ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE hr_incident_items ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE hr_incident_evidence ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE hr_incident_reviews ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE hr_corrective_notices ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE hr_incident_events ENABLE ROW LEVEL SECURITY",
        # Desktop agent: sites, idle and unusual-activity stretches (Neil,
        # 12/07/2026). models.MonitoringPolicy, models.AgentStretch (new table).
        "ALTER TABLE monitoring_policy ADD COLUMN IF NOT EXISTS track_sites INTEGER DEFAULT 1",
        "ALTER TABLE monitoring_policy ADD COLUMN IF NOT EXISTS idle_prompt_min INTEGER DEFAULT 10",
        "ALTER TABLE monitoring_policy ADD COLUMN IF NOT EXISTS idle_alert_min INTEGER DEFAULT 45",
        "ALTER TABLE monitoring_policy ADD COLUMN IF NOT EXISTS unusual_alert_min INTEGER DEFAULT 30",
        "ALTER TABLE agent_stretches ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE agent_activity ADD COLUMN IF NOT EXISTS task_id VARCHAR DEFAULT ''",
        "ALTER TABLE task_projects ADD COLUMN IF NOT EXISTS billed_to VARCHAR DEFAULT ''",
        "ALTER TABLE app_rating_companies ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE hr_interviews ADD COLUMN IF NOT EXISTS mode VARCHAR DEFAULT ''",
        "ALTER TABLE hr_interviews ADD COLUMN IF NOT EXISTS location VARCHAR DEFAULT ''",
        # ECRI push read-back (12/09/2026, ops_revenue_reconcile.py). models.OpsRevenueChange.
        "ALTER TABLE ops_revenue_changes ADD COLUMN IF NOT EXISTS checked_at VARCHAR DEFAULT ''",
        # What Cubby shows, kept apart from the date Nexus sent (12/09/2026). models.OpsRevenueChange.
        "ALTER TABLE ops_revenue_changes ADD COLUMN IF NOT EXISTS cubby_seen_date VARCHAR DEFAULT ''",
        # Letters printed before Notified bind Cubby's date too (12/09/2026). models.OpsRevenueBatch.
        "ALTER TABLE ops_revenue_batches ADD COLUMN IF NOT EXISTS letters_printed_at VARCHAR DEFAULT ''",
        "ALTER TABLE ops_revenue_batches ADD COLUMN IF NOT EXISTS letters_printed_by VARCHAR DEFAULT ''",
        # Underwriting (Neil, 12/08/2026, routers/underwriting.py): four new tables.
        "ALTER TABLE uw_deals ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE uw_scenarios ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE uw_library ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE uw_activity ENABLE ROW LEVEL SECURITY",
        # Underwriting's market study (12/09/2026). models.UwDeal.
        "ALTER TABLE uw_deals ADD COLUMN IF NOT EXISTS market JSON",
        "ALTER TABLE uw_deals ADD COLUMN IF NOT EXISTS market_rev INTEGER DEFAULT 0",
        # Underwriting: packages received and their readings (12/09/2026). Two new tables.
        "ALTER TABLE uw_packages ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE uw_readings ENABLE ROW LEVEL SECURITY",
        # A deal about one of our own facilities (12/09/2026). models.UwDeal.
        "ALTER TABLE uw_deals ADD COLUMN IF NOT EXISTS facility_id VARCHAR DEFAULT ''",
        # Nexus MCP write tokens (12/07/2026, nexus_mcp_write.py).
        "ALTER TABLE nexus_mcp_tokens ADD COLUMN IF NOT EXISTS can_write BOOLEAN DEFAULT FALSE",
        # A deal's key dates (12/09/2026). models.UwDeal.
        "ALTER TABLE uw_deals ADD COLUMN IF NOT EXISTS dates JSON",
        # A certification's name (12/10/2026, hr_certifications.py). models.HrDocument.
        "ALTER TABLE hr_documents ADD COLUMN IF NOT EXISTS title VARCHAR DEFAULT ''",
        # A demo deal, its adder's alone (12/10/2026). models.UwDeal.
        "ALTER TABLE uw_deals ADD COLUMN IF NOT EXISTS demo BOOLEAN DEFAULT FALSE",
        "ALTER TABLE item_assignments ADD COLUMN IF NOT EXISTS batch_ref_id VARCHAR DEFAULT ''",
        # Start the Raise (12/10/2026, routers/ir_underwriting.py). models.IrFund.
        "ALTER TABLE ir_funds ADD COLUMN IF NOT EXISTS uw_deal_id VARCHAR DEFAULT ''",
        "ALTER TABLE ir_funds ADD COLUMN IF NOT EXISTS uw_scenario_id VARCHAR DEFAULT ''",
        "ALTER TABLE ir_funds ADD COLUMN IF NOT EXISTS underwritten JSON",
        "ALTER TABLE ir_funds ADD COLUMN IF NOT EXISTS waterfall JSON",
        "CREATE UNIQUE INDEX IF NOT EXISTS ux_ir_funds_uw_deal ON ir_funds (uw_deal_id) WHERE uw_deal_id <> ''",
        "ALTER TABLE review_bonus_mentions ADD COLUMN IF NOT EXISTS bonus_id VARCHAR DEFAULT ''",
        # Passwords: a passkey in place of the texted code (12/11/2026, vault_passkey.py). New table.
        "ALTER TABLE vault_gate_passkeys ENABLE ROW LEVEL SECURITY",
        # Shared computers (12/11/2026): the PC a clock-in (or a break's end)
        # paired with, the PC a screenshot came from, and the network a PC
        # checks in from (the "didn't pair" hint). models.TimePunch / TimeScreenshot / AgentDevice.
        "ALTER TABLE time_punches ADD COLUMN IF NOT EXISTS device_id VARCHAR DEFAULT ''",
        "ALTER TABLE time_screenshots ADD COLUMN IF NOT EXISTS device_id VARCHAR DEFAULT ''",
        "ALTER TABLE agent_devices ADD COLUMN IF NOT EXISTS last_ip VARCHAR DEFAULT ''",
        # A path for new hires only (Neil, 12/15/2026): the day New Hires Only
        # was ticked; the path's audience then covers people who start on or
        # after it. models.KbTrainingPlan.new_hires_from, kb_daily.run_rules.
        "ALTER TABLE kb_training_plans ADD COLUMN IF NOT EXISTS new_hires_from VARCHAR DEFAULT ''",
        # A lease's suite or unit inside its Asset Management property (Neil,
        # 12/15/2026): the one thing typed once the property is picked.
        # models.Lease.space, place_links.lease_label.
        "ALTER TABLE leases ADD COLUMN IF NOT EXISTS space VARCHAR DEFAULT ''",
        # A Time Sheet closed before its period ends (Neil, 12/16/2026: someone
        # who leaves or is suspended mid-period): who closed it, why, the last
        # day worked and how it is signed. models.TimesheetReview.closed_early,
        # timesheet_review.close_early.
        "ALTER TABLE timesheet_reviews ADD COLUMN IF NOT EXISTS closed_early JSONB DEFAULT '{}'::jsonb",
        # Performance: a goal's KPI, say-so and finish, second reviews, a manager's own KPIs (Neil, 12/21/2026).
        "ALTER TABLE hr_perf_goals ADD COLUMN IF NOT EXISTS kpi_site VARCHAR DEFAULT ''",
        "ALTER TABLE hr_perf_goals ADD COLUMN IF NOT EXISTS asked_by VARCHAR DEFAULT ''",
        "ALTER TABLE hr_perf_goals ADD COLUMN IF NOT EXISTS accepted_at VARCHAR DEFAULT ''",
        "ALTER TABLE hr_perf_goals ADD COLUMN IF NOT EXISTS talk_at VARCHAR DEFAULT ''",
        "ALTER TABLE hr_perf_goals ADD COLUMN IF NOT EXISTS reached_at VARCHAR DEFAULT ''",
        "ALTER TABLE hr_perf_goals ADD COLUMN IF NOT EXISTS celebrated_at VARCHAR DEFAULT ''",
        "ALTER TABLE hr_perf_goals ADD COLUMN IF NOT EXISTS talk_note TEXT DEFAULT ''",
        "ALTER TABLE hr_perf_goals ADD COLUMN IF NOT EXISTS reached_note TEXT DEFAULT ''",
        "ALTER TABLE hr_perf_goal_checkins ADD COLUMN IF NOT EXISTS edited_at VARCHAR DEFAULT ''",
        "ALTER TABLE hr_perf_meetings ADD COLUMN IF NOT EXISTS moved_from VARCHAR DEFAULT ''",
        "ALTER TABLE hr_perf_reviews ADD COLUMN IF NOT EXISTS second_reviews JSON DEFAULT '{}'",
        "ALTER TABLE hr_perf_kpis ADD COLUMN IF NOT EXISTS shared BOOLEAN DEFAULT TRUE",
        "ALTER TABLE cubby_daily_snapshots ADD COLUMN IF NOT EXISTS renters_total INTEGER DEFAULT 0",
        # 12/23/2026: one break change, decided as one (routers/shift_breaks.py).
        "ALTER TABLE punch_requests ADD COLUMN IF NOT EXISTS fix_id VARCHAR DEFAULT ''",
        "ALTER TABLE punch_requests ADD COLUMN IF NOT EXISTS fix_text VARCHAR DEFAULT ''",
        "ALTER TABLE time_punches ADD COLUMN IF NOT EXISTS fix_id VARCHAR DEFAULT ''",
        "ALTER TABLE time_punches ADD COLUMN IF NOT EXISTS fix_text VARCHAR DEFAULT ''",
        # Push Reclasses > History > Undo (Neil, 12/21/2026): the push-log row a change puts back.
        "ALTER TABLE accounting_ama_line_reviews ADD COLUMN IF NOT EXISTS undo_of VARCHAR DEFAULT ''",
        "ALTER TABLE hr_perf_kpi_targets ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE hr_perf_wins ENABLE ROW LEVEL SECURITY",
        # Reclassify Transactions (12/22/2026): a new table, RLS at boot.
        "ALTER TABLE accounting_reclass_batches ENABLE ROW LEVEL SECURITY",
        # Ask My Accountant: Who Should Answer a line, who set it and when (Neil,
        # 12/21/2026) - kept in Nexus only, never sent to Intacct.
        "ALTER TABLE accounting_ama_line_reviews ADD COLUMN IF NOT EXISTS answer_by VARCHAR DEFAULT ''",
        "ALTER TABLE accounting_ama_line_reviews ADD COLUMN IF NOT EXISTS answer_set_by VARCHAR DEFAULT ''",
        "ALTER TABLE accounting_ama_line_reviews ADD COLUMN IF NOT EXISTS answer_set_at VARCHAR DEFAULT ''",
        # Tax Returns (Neil, 12/22/2026): two new tables, RLS at boot.
        "ALTER TABLE accounting_tax_profiles ENABLE ROW LEVEL SECURITY",
        # The journal entry editor (Neil, 12/23/2026): two new tables, RLS at boot.
        "ALTER TABLE accounting_entry_drafts ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE accounting_entry_versions ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE accounting_tax_returns ENABLE ROW LEVEL SECURITY",
        # 12/22/2026: the assistant a Google reply was posted with (nexus_mcp_marketing.py).
        "ALTER TABLE marketing_reviews ADD COLUMN IF NOT EXISTS replied_via VARCHAR DEFAULT ''",
        "ALTER TABLE marketing_review_actions ADD COLUMN IF NOT EXISTS via VARCHAR DEFAULT ''",
        # 12/23/2026: every charge behind a combined AMA line (ama_card_memos.py).
        "ALTER TABLE accounting_ama_card_memos ADD COLUMN IF NOT EXISTS charges JSON",
        # 12/24/2026: a department's Microsoft team (department_teams.py) - models.HrDepartment;
        # who is in it is a new table, RLS at boot.
        "ALTER TABLE hr_departments ADD COLUMN IF NOT EXISTS teams_team_id VARCHAR DEFAULT ''",
        "ALTER TABLE hr_departments ADD COLUMN IF NOT EXISTS teams_team_name VARCHAR DEFAULT ''",
        "ALTER TABLE hr_departments ADD COLUMN IF NOT EXISTS teams_channels JSON DEFAULT '[]'",
        "ALTER TABLE department_team_members ENABLE ROW LEVEL SECURITY",
        # 12/27/2026: a running Cubby sync says it is alive (cubby_sync.py) - models.CubbySyncRun
        "ALTER TABLE cubby_sync_runs ADD COLUMN IF NOT EXISTS heartbeat_at VARCHAR DEFAULT ''",
        # 12/27/2026: a proposed street rate keeps the rates it was proposed from - models.OpsRateDraft
        "ALTER TABLE ops_rate_drafts ADD COLUMN IF NOT EXISTS base_sell_cents INTEGER",
        "ALTER TABLE ops_rate_drafts ADD COLUMN IF NOT EXISTS base_set_cents INTEGER",
        "ALTER TABLE ops_rate_drafts ADD COLUMN IF NOT EXISTS revert_of VARCHAR DEFAULT ''",
        # Loans: the prepayment penalty and a line of credit's limit (Neil, 12/28/2026).
        "ALTER TABLE accounting_loan_settings ADD COLUMN IF NOT EXISTS prepayment JSON",
        "ALTER TABLE accounting_loan_settings ADD COLUMN IF NOT EXISTS credit_limit DOUBLE PRECISION",
        "ALTER TABLE accounting_loan_settings ADD COLUMN IF NOT EXISTS loan_officer JSON",
        # What secures a loan, and the lender's own schedule (Neil, 12/31/2026).
        "ALTER TABLE accounting_loan_settings ADD COLUMN IF NOT EXISTS collateral JSON",
        "ALTER TABLE accounting_loan_schedules ADD COLUMN IF NOT EXISTS lender_doc JSON",
        # Nexus MCP: a refresh whose answer was lost may be asked again (12/28/2026). models.NexusMcpGrant.
        "ALTER TABLE nexus_mcp_grants ADD COLUMN IF NOT EXISTS prev_refresh_hash VARCHAR DEFAULT ''",
        # California vacation 2027 (ca_vacation.py): a sealed ledger row is
        # permanent - the database refuses the edit or delete, not the app.
        "ALTER TABLE nexus_employees ADD COLUMN IF NOT EXISTS vacation_class JSON",
        # What HR was asked about vacation, 401(k) and health eligibility
        # (Neil, 12/30/2026). models.NexusEmployee.benefit_marks, benefit_eligibility.py.
        "ALTER TABLE nexus_employees ADD COLUMN IF NOT EXISTS benefit_marks JSON DEFAULT '{}'",
        "ALTER TABLE leave_ledger ADD COLUMN IF NOT EXISTS sealed INTEGER DEFAULT 0",
        "ALTER TABLE vacation_waivers ENABLE ROW LEVEL SECURITY",
        "ALTER TABLE vacation_period_hours ENABLE ROW LEVEL SECURITY",
        "CREATE OR REPLACE FUNCTION leave_ledger_sealed() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS "
        "$$ BEGIN RAISE EXCEPTION 'a posted vacation entry is permanent'; END $$",
        # Asked first, so a boot with it in place never waits on the table's lock.
        "DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'leave_ledger_sealed_row') THEN "
        "CREATE TRIGGER leave_ledger_sealed_row BEFORE UPDATE OR DELETE ON leave_ledger "
        "FOR EACH ROW WHEN (OLD.sealed = 1) EXECUTE FUNCTION leave_ledger_sealed(); END IF; END $$",
        "ALTER TABLE vacation_waivers ADD COLUMN IF NOT EXISTS status VARCHAR DEFAULT 'active'",
        "ALTER TABLE vacation_waivers ADD COLUMN IF NOT EXISTS request_id VARCHAR DEFAULT ''",
        "ALTER TABLE vacation_waivers ADD COLUMN IF NOT EXISTS denied_on VARCHAR DEFAULT ''",
        "ALTER TABLE time_off_requests ADD COLUMN IF NOT EXISTS denied_for_work VARCHAR DEFAULT ''",
        "ALTER TABLE vacation_notices ENABLE ROW LEVEL SECURITY",
        # The phone's location permission per ping, for the crew map's "Location limited"
        # (iPhone app, 12/30/2026). models.TrackPing.permission.
        "ALTER TABLE track_pings ADD COLUMN IF NOT EXISTS permission VARCHAR DEFAULT ''",
        # Construction, 12/29/2026: the punch list by id (construction_tasks.py).
        "ALTER TABLE construction_projects ADD COLUMN IF NOT EXISTS punch_section_id VARCHAR DEFAULT ''",
        "ALTER TABLE construction_projects ADD COLUMN IF NOT EXISTS verified_status_id VARCHAR DEFAULT ''",
        # Construction, 12/29/2026: who last saved a daily log (routers/construction.py update_log).
        "ALTER TABLE construction_daily_logs ADD COLUMN IF NOT EXISTS modified_by VARCHAR DEFAULT ''",
        # Construction, 12/29/2026: a change order with a sub, and the budget line a change is carried on (construction_changes.py).
        "ALTER TABLE construction_change_orders ADD COLUMN IF NOT EXISTS commitment_id VARCHAR DEFAULT ''",
        "ALTER TABLE construction_change_orders ADD COLUMN IF NOT EXISTS vendor_name VARCHAR DEFAULT ''",
        "ALTER TABLE construction_change_orders ADD COLUMN IF NOT EXISTS cost_code VARCHAR DEFAULT ''",        # Accounting > Journal Entries, 12/30/2026: what a new entry started from, and its templates (a new table, RLS at boot).
        "ALTER TABLE accounting_entry_drafts ADD COLUMN IF NOT EXISTS origin JSON",
        "ALTER TABLE accounting_entry_templates ENABLE ROW LEVEL SECURITY",
        # Knowledge Base signatures, 12/31/2026: the signer's own day and the zone it was read in. models.KbSignature.
        "ALTER TABLE kb_signatures ADD COLUMN IF NOT EXISTS signed_on VARCHAR DEFAULT ''",
        "ALTER TABLE kb_signatures ADD COLUMN IF NOT EXISTS time_zone VARCHAR DEFAULT ''",
        # A ticket file that is the desk's, 12/31/2026 (ticket_files.py). models.TaskAttachment.
        "ALTER TABLE task_attachments ADD COLUMN IF NOT EXISTS internal BOOLEAN DEFAULT FALSE",
    ]
    # Commit per statement, roll back per failure. With a single end-of-loop
    # commit, one failing statement (e.g. an ALTER on a table this DB doesn't
    # have) puts the WHOLE Postgres transaction in the aborted state - every
    # later statement then "skips" and the final commit persists nothing, which
    # is how prod silently missed new columns (Jul 24: time_punches.category
    # broke every timeclock SELECT with a 500).
    #
    # Nov 4 2026: an ALTER TABLE takes an exclusive lock on its table BEFORE
    # "IF NOT EXISTS" decides it is a no-op, and while it waits for that lock
    # every new read of the table queues behind it. A staging boot's pass
    # waited on prod's long time sheet reads and froze every time_punches
    # read on prod (punch in, Add Break) for the length of the wait - and the
    # boot never finished. So: statements whose work is already in the live
    # schema are not sent at all (a column that exists, RLS already on), and
    # anything that does run gives up on a lock after a few seconds instead of
    # holding live traffic behind it (the guard retries a failed pass on the
    # next start). SET LOCAL, per statement: the transaction pooler hands a
    # connection back between transactions, so a session SET would not stick.
    with engine.connect() as conn:
        have_cols, rls_on = _live_schema(conn)
        already = 0
        for sql in migrations:
            if _migration_already_applied(sql, have_cols, rls_on):
                already += 1
                continue
            try:
                conn.execute(text(f"SET LOCAL lock_timeout = '{MIGRATION_LOCK_TIMEOUT}'"))
                conn.execute(text(sql))
                conn.commit()
            except Exception as e:
                conn.rollback()
                print(f"[migration] skipped: {e}")
        print(f"[migration] {already} of {len(migrations)} already in place - not sent")
        _measure_slot_pressure(conn)
        # Order matters. The first pass finds columns the database is missing and
        # tries to add them; on a slot-exhausted table those adds fail, which is
        # exactly the signal the rebuild needs. The rebuild then frees the table,
        # and the second pass puts the columns onto it. One boot, whole again.
        _verify_model_columns(conn)
        if _rebuild_slot_exhausted_tables(conn):
            _verify_model_columns(conn)
        _ensure_model_indexes(conn)
        _enable_rls_everywhere(conn)


# Model columns that are STILL missing from the live database after migrations
# and the repair pass below. Read by /health/schema so this is diagnosable from
# outside the box, with no DB credentials and no log access.
SCHEMA_GAPS: list[str] = []
# {column: why the repair was refused} - the reason is the whole point. Knowing
# a column is missing narrows it to a table; knowing WHY (no privilege, the
# 1600-attribute limit, a type the dialect will not render) is what actually
# tells you where to look.
SCHEMA_GAP_REASONS: dict[str, str] = {}
# {table: {"live": n, "used": n, "limit": 1600}} for tables burning through
# Postgres's per-table attribute slots. A table only ever gets closer to that
# ceiling, and hitting it breaks every query against it at once, so the useful
# time to see the number is long before it matters.
SLOT_PRESSURE: dict[str, dict] = {}
# {table: (outcome, detail)} from the last rebuild pass - "rebuilt", "failed",
# "skipped" or "probe-failed". Served by /health/schema because the reason a
# rebuild did not happen is only otherwise visible in a deploy log, and two
# deploys were spent guessing at it.
REBUILD_LOG: dict[str, tuple] = {}


def _measure_slot_pressure(conn):
    """Attribute-slot usage per table, for anything past a quarter of the limit.

    Postgres allows 1600 attributes per table and counts DROPPED columns
    forever - no VACUUM reclaims them. A table that churns columns therefore
    creeps toward a hard ceiling, and the failure when it arrives is total and
    silent: every query on it 500s while the app stays healthy everywhere else.

    `tasks` reached it (Aug 2026) and took the whole Task module down. This
    exists so the next one is a number somebody can look at rather than an
    outage. Cheap - one grouped scan of pg_attribute at boot."""
    SLOT_PRESSURE.clear()
    if DATABASE_URL.startswith("sqlite"):
        return                                   # no such limit, and no pg_attribute
    try:
        rows = conn.execute(text(
            "SELECT c.relname, "
            "       count(*) FILTER (WHERE NOT a.attisdropped) AS live, "
            "       count(*) AS used "
            "FROM pg_class c "
            "JOIN pg_namespace n ON n.oid = c.relnamespace "
            "JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 "
            "WHERE n.nspname = 'public' AND c.relkind = 'r' "
            "GROUP BY c.relname HAVING count(*) > 400 "
            "ORDER BY count(*) DESC"
        )).fetchall()
    except Exception as e:                       # noqa: BLE001 - never block boot
        conn.rollback()
        print(f"[schema] slot-pressure scan skipped: {e}")
        return
    for name, live, used in rows:
        SLOT_PRESSURE[name] = {"live": live, "used": used, "limit": 1600}
        print(f"[schema] *** {name}: {used}/1600 attribute slots used ({live} live columns). "
              f"At 1600 it will refuse every new column and break every query on it.")


def _rebuild_slot_exhausted_tables(conn):
    """Reclaim attribute slots on a table that has hit Postgres's 1600-column
    limit, by rewriting it. Returns True if anything was rebuilt.

    Postgres never reuses a dropped column's attnum. VACUUM does not reclaim
    it; VACUUM FULL does not either. A table that has accumulated 1600 of them
    - see the tasks.department_id add/drop-every-boot bug this codebase hit
    twice - refuses EVERY new column from then on, permanently. The only cure
    is to build a new table and move the rows, which gives fresh attnums.

    This runs ON ITS OWN for a table that is already broken, and is built so the
    bad outcomes cannot happen:

      * It refuses to run on a healthy table. The slot count must be over 1000
        (a normal table here has under 60), so this cannot rewrite something
        that was fine.
      * NOTHING IS DROPPED. The old table is RENAMED aside and kept, so the
        original rows survive even after a successful run. Drop it by hand
        once you are satisfied.
      * One transaction, with the row counts compared before the swap. Postgres
        DDL is transactional, so any failure - a mismatch, a dependent view, a
        permission - rolls the whole thing back and leaves the table untouched.

    NEXUS_REBUILD_TABLES additionally names tables to rebuild that have NOT
    broken yet - the case the automatic rule deliberately stays out of.
    """
    REBUILD_LOG.clear()
    if DATABASE_URL.startswith("sqlite"):
        return False
    wanted = [t.strip() for t in os.getenv("NEXUS_REBUILD_TABLES", "").split(",") if t.strip()]

    # Automatic for a table that is ALREADY BROKEN, with no env var and nobody
    # in the loop. Both conditions must hold:
    #
    #   * it has burned essentially every attribute slot (>= 1590 of 1600), and
    #   * the model declares columns it does not have - which the pass just
    #     before this one failed to add.
    #
    # A table in that state cannot answer a single query: SQLAlchemy selects the
    # missing column, Postgres refuses, and every read and write against it
    # 500s. There is nothing to preserve and nothing to weigh up - it is already
    # completely unusable, and a rebuild is the only thing that can change that.
    #
    # This is a deliberate loosening of where this started (strictly opt-in). I
    # kept it opt-in on the grounds that rewriting a table holding real data
    # deserves a human decision - right in general, but it left the Task module
    # down for days waiting on a step nobody was going to take, while the
    # "safe" option was a table that answered nothing. The guard is what makes
    # it defensible: it cannot fire on a table that still works, and nothing is
    # dropped either way.
    broken = {g.split(".")[0] for g in SCHEMA_GAPS}
    for name, info in SLOT_PRESSURE.items():
        if name in broken and info.get("used", 0) >= 1590 and name not in wanted:
            print(f"[rebuild] {name}: {info['used']}/1600 slots used AND missing model "
                  f"columns - every query on it fails, rebuilding without waiting to be asked")
            wanted.append(name)

    if not wanted:
        REBUILD_LOG["_"] = ("skipped", "no table qualified: needs >=1590 slots used AND "
                            f"missing model columns (gaps={sorted(broken)}, "
                            f"pressure={ {k: v.get('used') for k, v in SLOT_PRESSURE.items()} })")
        return False
    did_any = False
    for table in wanted:
        if not re.fullmatch(r"[a-z_][a-z0-9_]*", table):
            print(f"[rebuild] refusing suspicious table name {table!r}")
            continue
        try:
            live, slots = conn.execute(text(
                "SELECT count(*) FILTER (WHERE NOT attisdropped), count(*) "
                "FROM pg_attribute WHERE attrelid = :t::regclass AND attnum > 0"
            ), {"t": table}).fetchone()
        except Exception as e:                       # noqa: BLE001
            conn.rollback()
            REBUILD_LOG[table] = ("probe-failed", str(e).strip().splitlines()[0][:200])
            print(f"[rebuild] {table}: cannot read attribute slots: {e}")
            continue

        print(f"[rebuild] {table}: {live} live column(s), {slots} attribute slot(s) used of 1600")
        if slots <= 1000:
            REBUILD_LOG[table] = ("skipped", f"only {slots} slots used, not exhausted")
            print(f"[rebuild] {table}: not slot-exhausted, nothing to do")
            continue

        stamp = datetime.now(timezone.utc).strftime("%Y%m%d%H%M%S")
        new, kept = f"{table}__rebuild_{stamp}", f"{table}__slotfull_{stamp}"
        try:
            conn.execute(text(f'CREATE TABLE "{new}" (LIKE "{table}" INCLUDING ALL)'))
            conn.execute(text(f'INSERT INTO "{new}" SELECT * FROM "{table}"'))
            before = conn.execute(text(f'SELECT count(*) FROM "{table}"')).scalar()
            after = conn.execute(text(f'SELECT count(*) FROM "{new}"')).scalar()
            if before != after:
                raise RuntimeError(f"row count mismatch: {table}={before}, rebuilt={after}")
            # Rename, never drop - the original rows stay on disk under `kept`.
            conn.execute(text(f'ALTER TABLE "{table}" RENAME TO "{kept}"'))
            conn.execute(text(f'ALTER TABLE "{new}" RENAME TO "{table}"'))
            conn.commit()
            did_any = True
            REBUILD_LOG[table] = ("rebuilt", f"{after} row(s); previous table kept as {kept}")
            print(f"[rebuild] {table}: rebuilt with {after} row(s); the previous table is kept "
                  f"as {kept} - drop it by hand once you have checked it")
        except Exception as e:                       # noqa: BLE001
            conn.rollback()
            # The whole point. Two deploys were spent guessing why this did not
            # happen, because the answer was only ever in a log I could not read.
            REBUILD_LOG[table] = ("failed", str(e).strip().splitlines()[0][:300])
            print(f"[rebuild] {table}: FAILED, nothing changed: {e}")
    return did_any


def _ensure_model_indexes(conn) -> int:
    """Create every index the models declare that the live database lacks.
    Returns how many it made.

    create_all never adds an index to a table that already exists, so an
    `index=True` put on a column after its table was first created - or an
    Index(...) added to models.py - reached new databases only. On 11/29/2026
    production was missing 55 of them and dev 74; `tasks` had lost every one of
    its own (project, parent, assignee, owner, team, company, deleted_at) and
    was read whole 294,000 times. A table rebuilt by the slot-exhaustion repair
    loses its indexes the same way. Hand-written CREATE INDEX lines in the
    migration lists only ever covered the indexes somebody remembered.

    So: read the index names once, and send a CREATE INDEX only for a name
    that is not there - nothing at all on a boot where they all are. Plain
    CREATE INDEX (not CONCURRENTLY: a build cut short would leave an INVALID
    index that IF NOT EXISTS then skips forever) with the same short
    lock_timeout as the migrations, one transaction each, a failure skipped
    and said. UNIQUE indexes are left alone: one built over rows that already
    repeat fails, and which row is the real one is a person's call - they are
    listed so the gap is visible. Only ever creates; never drops or changes."""
    from sqlalchemy.schema import CreateIndex
    postgres = conn.dialect.name == "postgresql"
    try:
        if postgres:
            names = "SELECT indexname FROM pg_indexes WHERE schemaname = 'public'"
            tables = "SELECT tablename FROM pg_tables WHERE schemaname = 'public'"
        else:
            names = "SELECT name FROM sqlite_master WHERE type = 'index'"
            tables = "SELECT name FROM sqlite_master WHERE type = 'table'"
        have = {r[0] for r in conn.execute(text(names)).all()}
        live_tables = {r[0] for r in conn.execute(text(tables)).all()}
        conn.commit()
    except Exception as e:      # noqa: BLE001 - an unread catalog creates nothing
        conn.rollback()
        print(f"[indexes] catalog not read, nothing created: {e}")
        return 0
    made, unique_missing = 0, []
    for table in models.Base.metadata.sorted_tables:
        if table.name not in live_tables:
            continue
        for idx in sorted(table.indexes, key=lambda i: i.name or ""):
            if not idx.name or idx.name in have:
                continue
            if idx.unique:
                unique_missing.append(idx.name)
                continue
            try:
                if postgres:
                    conn.execute(text(f"SET LOCAL lock_timeout = '{MIGRATION_LOCK_TIMEOUT}'"))
                conn.execute(CreateIndex(idx, if_not_exists=True))
                conn.commit()
                made += 1
            except Exception as e:      # noqa: BLE001 - one index must not stop the rest
                conn.rollback()
                print(f"[indexes] {idx.name} skipped: {e}")
    if made:
        print(f"[indexes] created {made} the models declare and the database lacked")
    if unique_missing:
        print(f"[indexes] unique indexes missing, left for a person: {', '.join(sorted(unique_missing))}")
    return made


def _verify_model_columns(conn):
    """Check every model column actually exists in the database, and add any
    that do not.

    Migrations above are swallowed on failure by design - one bad ALTER must not
    stop the rest - but that makes the WORST failure the quietest: a column the
    model declares and the table lacks turns every SELECT on that table into a
    500 (CLAUDE.md records this recurring; it took out tasks on dev in Aug 2026
    after the multi-assignee release, and time_punches.category before that).
    The app then boots healthy, passes /health and /health/ready, and serves
    errors for one module while everything else looks fine.

    So: compare the models against information_schema, try to add whatever is
    missing with the plainest possible DDL, and record anything still missing
    where it can be read without credentials. Only ever ADDs - never drops,
    never retypes - so it cannot destroy data even if a model is wrong.
    """
    from sqlalchemy import inspect as sa_inspect
    SCHEMA_GAPS.clear()
    SCHEMA_GAP_REASONS.clear()
    try:
        insp = sa_inspect(conn)
        # This runs twice on a boot that rebuilds a table - the second pass must
        # see the NEW table, not the reflection cached during the first.
        try:
            insp.clear_cache()
        except AttributeError:
            pass
        present = {t: {c["name"] for c in insp.get_columns(t)} for t in insp.get_table_names()}
    except Exception as e:                       # noqa: BLE001 - never block boot
        print(f"[schema] column check skipped: {e}")
        return

    is_sqlite = DATABASE_URL.startswith("sqlite")
    for table in models.Base.metadata.sorted_tables:
        have = present.get(table.name)
        if have is None:
            continue                             # create_all makes it, or it is not ours
        for col in table.columns:
            if col.name in have:
                continue
            try:
                coltype = col.type.compile(engine.dialect)
            except Exception:                    # noqa: BLE001 - unrenderable type
                coltype = "TEXT"
            # SQLite has no IF NOT EXISTS on ADD COLUMN; we only get here when
            # the column is genuinely absent, so a bare ADD is right on both.
            ddl = f'ALTER TABLE "{table.name}" ADD COLUMN "{col.name}" {coltype}' if is_sqlite else \
                  f'ALTER TABLE "{table.name}" ADD COLUMN IF NOT EXISTS "{col.name}" {coltype}'
            try:
                conn.execute(text(ddl))
                conn.commit()
                print(f"[schema] repaired missing column {table.name}.{col.name} ({coltype})")
            except Exception as e:               # noqa: BLE001
                conn.rollback()
                key = f"{table.name}.{col.name}"
                SCHEMA_GAPS.append(key)
                # First line only, capped: a DDL refusal ("must be owner",
                # "at most 1600 columns") is operational, not secret - but the
                # readout is unauthenticated, so it never carries more than the
                # sentence that names the cause.
                SCHEMA_GAP_REASONS[key] = str(e).strip().splitlines()[0][:200]
                # LOUD on purpose - this is the line that would have named the
                # tasks outage in one look instead of a day of guessing.
                print(f"[schema] *** MISSING COLUMN {table.name}.{col.name} - "
                      f"every query on {table.name} will fail. Repair failed: {e}")
    if SCHEMA_GAPS:
        print(f"[schema] *** {len(SCHEMA_GAPS)} column(s) missing: {', '.join(SCHEMA_GAPS)}")


def _enable_rls_everywhere(conn):
    """Turn RLS on for every public table that still has it off - at EVERY
    startup, for every table, present and future.

    The recurring gap (CLAUDE.md, and Supabase's "Table publicly accessible"
    email to Neil on 08/17): create_all builds a new table with RLS OFF, the
    backend never notices because it connects with the privileged role, and
    the public anon key can read/write the table until someone remembers the
    per-table ALTER in this file. Ad-hoc tables made outside the models (the
    Aug 15 *_bak tables) never even got a line here. This sweep replaces
    memory with a rule: any table in public without RLS gets it enabled, with
    zero policies - which is a full anon denial, and changes nothing for the
    backend's service-role bypass. Table owner is this connection's role, so
    the ALTER succeeds; anything it cannot alter is printed, never fatal."""
    try:
        rows = conn.execute(text(
            "SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace "
            "WHERE n.nspname = 'public' AND c.relkind = 'r' AND NOT c.relrowsecurity"
        )).fetchall()
    except Exception as e:
        conn.rollback()
        print(f"[rls] sweep skipped: {e}")
        return
    for (name,) in rows:
        try:
            conn.execute(text(f'ALTER TABLE public."{name}" ENABLE ROW LEVEL SECURITY'))
            conn.commit()
            print(f"[rls] enabled on {name}")
        except Exception as e:
            conn.rollback()
            print(f"[rls] could not enable on {name}: {e}")


# NOTE (P2-1, Jul 2026): the legacy inventory_items mock seed (~34 rows) was
# removed with the rest of the retired inventory stack. The InventoryItem model
# is kept (models.py) so create_all preserves the table + any historical rows,
# but nothing seeds fake data on fresh DBs anymore.


def _schema_fingerprint() -> str:
    """What the schema work IS for this build: this file (both migration lists,
    the repair/RLS passes, the startup seeds) + every model table.column.
    NEXUS_REBUILD_TABLES is folded in so setting it is acted on once. Nothing
    on the box carries a build sha (/version is a constant), hence a hash."""
    import schema_guard
    with open(__file__, "rb") as f:
        source = f.read()
    return schema_guard.compute_fingerprint(source, models.Base.metadata,
                                            os.getenv("NEXUS_REBUILD_TABLES", ""))


def _schema_work() -> bool:
    """create_all + migrations + startup seeds - what every worker start used to
    do. Now run by ONE process per deploy, under schema_guard's advisory lock.
    True only when it all went through and no model column is still missing;
    anything less and the fingerprint is not stored, so the next start retries."""
    ok = True
    try:
        models.Base.metadata.create_all(bind=engine)
        print("[startup] DB tables ready")
    except Exception as e:
        ok = False
        print(f"[startup] DB not ready: {e}")
    try:
        _run_migrations()
        print("[startup] migrations applied")
    except Exception as e:
        ok = False
        print(f"[startup] migrations skipped: {e}")
    _startup_seeds()
    return ok and not SCHEMA_GAPS


def _ensure_schema() -> str:
    """Schema work once per deploy (schema_guard.py). If the guard itself
    breaks, run the work exactly as before - never skip it over bookkeeping."""
    ran = []

    def _work():
        ran.append(1)
        return _schema_work()
    try:
        import schema_guard
        outcome = schema_guard.run_once_per_deploy(
            engine, DATABASE_URL.startswith("sqlite"), _schema_fingerprint, _work)
    except Exception as e:
        print(f"[startup] schema: *** once-per-deploy guard failed: {e}")
        if not ran:
            _schema_work()
            print("[startup] schema: applied (fingerprint unavailable, guard failed)")
        return "applied"
    if outcome == "skipped":
        # /health/schema's slotPressure is per process and was filled by the
        # migration pass this worker just skipped - one read-only catalog scan.
        try:
            with engine.connect() as conn:
                _measure_slot_pressure(conn)
        except Exception as e:
            print(f"[schema] slot-pressure scan skipped: {e}")
    return outcome


_TIER_SEED_LOCK_KEY = 794221   # stable advisory-lock id (schema_guard holds 794220)


def _tier_seeds():
    """Tiers (Neil, 11/02/2026): the five Super Administrators set once and
    the old tier words cleared from job roles / job titles once
    (super_admins_seed). Run on EVERY boot, outside the once-per-deploy
    schema gate: a deploy whose fingerprint was already stored would
    otherwise never run a pass added after it. Each pass is guarded by its
    nexus_settings mark (one primary-key read once done). On Postgres one
    worker at a time - pg_try_advisory_lock on a connection of its own; a
    worker that finds it held skips, the holder does the work. Prints only
    the emails that changed."""
    try:
        import super_admins_seed
        from database import SessionLocal
    except Exception as e:
        print(f"[startup] tier seeds skipped: {e}")
        return
    lock = None
    try:
        if not DATABASE_URL.startswith("sqlite"):
            # Detached from the pool: an advisory lock belongs to the session,
            # so close() must really end it (same reasoning as schema_guard).
            lock = engine.connect()
            lock.detach()
            if not lock.execute(text("SELECT pg_try_advisory_lock(:k)"), {"k": _TIER_SEED_LOCK_KEY}).scalar():
                lock.close()
                lock = None
                print("[startup] tier seeds: another worker is running them, skipped")
                return
        db = SessionLocal()
        try:
            res = super_admins_seed.apply_once(db)
            if res:
                print(f"[startup] super administrators set - promoted: {', '.join(res['super_admins']) or 'none'}; "
                      f"demoted to administrator: {', '.join(res['demoted']) or 'none'}")
                if res["skipped"]:
                    print(f"[startup] super administrators: no People record, no owner row made for "
                          f"{', '.join(res['skipped'])}")
        except Exception as e:
            db.rollback()
            print(f"[startup] super administrator set skipped: {e}")
        try:
            res = super_admins_seed.clear_tier_words_once(db)
            if res:
                print(f"[startup] tier words cleared - job roles renamed: {', '.join(res['renamed']) or 'none'}; "
                      f"job titles cleared: {', '.join(res['cleared']) or 'none'}; "
                      f"job title set: {', '.join(res['titled']) or 'none'}")
        except Exception as e:
            db.rollback()
            print(f"[startup] tier words pass skipped: {e}")
        try:
            res = super_admins_seed.retire_owner_level_once(db)   # :owner -> :full, dead grants dropped (11/12/2026)
            if res:
                print(f"[startup] owner grant level retired - groups rewritten: {', '.join(res['groups']) or 'none'}")
        except Exception as e:
            db.rollback()
            print(f"[startup] owner grant level pass skipped: {e}")
        try:
            import build_mode_access_seed   # Build Mode is its own access (Neil, 11/12/2026)
            res = build_mode_access_seed.apply_once(db)
            if res is not None:
                print(f"[startup] Build Mode access set - group: {res['group'] or 'one already grants it, left alone'}; "
                      f"added: {', '.join(res['added']) or 'none'}")
        except Exception as e:
            db.rollback()
            print(f"[startup] Build Mode access seed skipped: {e}")
        try:
            import post_access_seed   # who may post to Intacct is an access of its own (Neil, 12/30/2026)
            res = post_access_seed.apply_once(db)
            if res is not None:
                print(f"[startup] Post To Intacct access set - {len(res['bookkeepers'])} bookkeeper(s), {len(res['others'])} other(s)")
        except Exception as e:
            db.rollback()
            print(f"[startup] Post To Intacct access seed skipped: {e}")
        try:
            import hr_setup_send   # new-hire training paths, and the day first day emails begin (Neil, 12/24/2026)
            res = hr_setup_send.apply_once(db)
            if res is not None:
                print(f"[startup] onboarding training: {len(res['paths'])} path(s) made, {len(res['drafts'])} course draft(s)")
        except Exception as e:
            db.rollback()
            print(f"[startup] onboarding training seed skipped: {e}")
        try:
            import offer_letter   # one offer letter for employees and contractors (Neil, 12/24/2026)
            res = offer_letter.apply_once(db)
            if res is not None:
                print(f"[startup] offer letter - changed: {', '.join(res['changed']) or 'none'}; left for HR: {', '.join(res['left']) or 'none'}")
        except Exception as e:
            db.rollback()
            print(f"[startup] offer letter skipped: {e}")
        try:
            import india_packet   # Exhibit A of the India packet on the role's own terms (Neil, 12/24/2026)
            res = india_packet.apply_once(db)
            if res is not None:
                print(f"[startup] India contractor packet, Exhibit A: {res}")
        except Exception as e:
            db.rollback()
            print(f"[startup] India contractor packet skipped: {e}")
        try:
            import department_teams   # each department's Microsoft team, set once (Neil, 12/24/2026)
            res = department_teams.apply_once(db)
            if res is not None:
                print(f"[startup] Microsoft teams set on {res['departments']} department(s), {res['steps']} checklist step(s)")
        except Exception as e:
            db.rollback()
            print(f"[startup] department teams seed skipped: {e}")
        try:
            import tax_profile_seed   # what each company files, from its 2025 return (Neil, 12/22/2026)
            res = tax_profile_seed.apply_once(db)
            if res is not None:
                print(f"[startup] tax profiles set for {res['made']} entities")
            res = tax_profile_seed.apply_confirmed_once(db)   # the methods Neil confirmed, 12/23/2026
            if res is not None:
                print(f"[startup] tax profiles filled for {res['filled']} entities")
        except Exception as e:
            db.rollback()
            print(f"[startup] tax profile seed skipped: {e}")
        try:
            import dev_access   # Dev is its own access (Neil, 12/18/2026)
            res = dev_access.apply_once(db)
            if res is not None:
                print(f"[startup] Dev Access set - group: {res['group'] or 'one already grants it, left alone'}; "
                      f"added: {len(res['added'])} people")
        except Exception as e:
            db.rollback()
            print(f"[startup] Dev Access seed skipped: {e}")
        try:
            import record_links   # [[ links written before the link table existed (11/07/2026)
            res = record_links.backfill_once(db)
            if res is not None:
                print(f"[startup] record links backfilled: {res}")
        except Exception as e:
            db.rollback()
            print(f"[startup] record links backfill skipped: {e}")
        try:
            import loan_terms_seed   # prepayment terms out of the Burn-Off boxes, and the one line of credit (12/28/2026)
            res = loan_terms_seed.apply_once(db)
            if res is not None:
                print(f"[startup] loan terms moved - penalties: {len(res['penalties'])}; lines of credit: {len(res['lines'])}")
        except Exception as e:
            db.rollback()
            print(f"[startup] loan terms pass skipped: {e}")
        try:
            import construction_safety   # Toolbox Talk + Near Miss / Incident forms, seeded once (11/06/2026)
            res = construction_safety.apply_once(db)
            if res is not None:
                print(f"[startup] safety forms seeded: {', '.join(res) or 'none (already there)'}")
        except Exception as e:
            db.rollback()
            print(f"[startup] safety forms seed skipped: {e}")
        try:
            import kb_academy_seed   # Storage Academy, imported once as drafts (11/04/2026)
            res = kb_academy_seed.apply_once(db)
            if res:
                print(f"[startup] storage academy imported - pages: {res['pages']}, courses: {res['courses']}, "
                      f"plan: {res['plan']}, owner: {res['owner']}")
            res = kb_academy_seed.apply_paths_once(db)   # the Academy plan as the onboarding path, course levels and tags (11/07/2026)
            if res:
                print(f"[startup] learning paths seeded - plan: {res['plan'] or 'none'}, courses stamped: {res['courses']}")
            res = kb_academy_seed.refresh_rule_pages_once(db)   # the pages that state the rules settled 12/16/2026, before the lessons are pinned to them
            if res:
                print(f"[startup] academy rule pages refreshed - published: {res['published']}, drafts: {res['drafts']}, courses: {res['courses']}")
            res = kb_academy_seed.apply_content_once(db)   # the package's lessons into the courses nobody edited, figures into untouched lessons (11/07/2026)
            if res:
                print(f"[startup] academy content refreshed - pages: {res['pages']}, courses: {res['courses']}, lessons: {res['lessons']}, published: {res['published']}")
            if dev_guard.is_production():   # who must take AI Fundamentals (Neil, 12/30/2026); production only, so the dev site never asks a real person
                import hr_onboarding_training
                res = hr_onboarding_training.seed_ai_paths_once(db, "neil@greensglobal.com")
                if res:
                    print(f"[startup] AI Fundamentals required - {len(res)} path(s)")
            res = kb_academy_seed.clear_unchanged_drafts_once(db)   # a draft that is exactly the live course is no unpublished edit (12/16/2026)
            if res and res["cleared"]:
                print(f"[startup] academy drafts equal to the live course emptied: {res['cleared']}")
            res = kb_academy_seed.refresh_pages_once(db)   # pages still as imported take the package's text, once (12/15/2026)
            if res:
                print(f"[startup] academy pages refreshed - published: {res['published']}, drafts: {res['drafts']}, courses: {res['courses']}")
        except Exception as e:
            db.rollback()
            print(f"[startup] storage academy import skipped: {e}")
        finally:
            db.close()
    except Exception as e:
        print(f"[startup] tier seeds skipped: {e}")
    finally:
        if lock is not None:
            try:
                lock.execute(text("SELECT pg_advisory_unlock(:k)"), {"k": _TIER_SEED_LOCK_KEY})
                lock.commit()
            except Exception as e:  # noqa: BLE001 - close() below ends the session and the lock
                print(f"[startup] tier seeds: unlock failed, closing instead: {e}")
            finally:
                lock.close()


def _startup_prepare():
    _ensure_schema()
    _tier_seeds()
    try:
        from auth import _fetch_jwks, SKIP_AUTH
        if not SKIP_AUTH:
            _fetch_jwks()
            print("[startup] JWKS keys cached")
    except Exception as e:
        print(f"[startup] JWKS prefetch skipped: {e}")
    # Pre-warm the DB connection pool so the first user request doesn't pay
    # the cold-start cost of establishing the initial Postgres connection.
    try:
        with engine.connect() as conn:
            conn.execute(text("SELECT 1"))
        print("[startup] DB connection pool warmed")
    except Exception as e:
        print(f"[startup] DB pool warm-up skipped: {e}")


def _startup_seeds():
    """Check-then-insert seeds and one-time backfills. Called from _schema_work
    only, so one process runs them (two workers used to pass the same "is it
    there?" check and both insert). A new startup seed goes in HERE."""
    # One shared Documents-module letterhead (Greens Global logo + brand name)
    # so a Knowledge Base "Full Editor" SOP has something real to auto-attach
    # instead of a blank/manual setup. Idempotent by name - safe to run every
    # boot. Letterhead creation is normally admin-only (see
    # routers/documents.py create_letterhead); this is the one place that
    # bypasses that, the same way it bypasses auth entirely at startup.
    try:
        import uuid as _uuid
        from datetime import datetime as _dt, timezone as _tz
        from database import SessionLocal
        db = SessionLocal()
        try:
            if not db.query(models.DocLetterhead).filter(models.DocLetterhead.name == "Nexus Knowledge Base").first():
                db.add(models.DocLetterhead(
                    id=str(_uuid.uuid4()), name="Nexus Knowledge Base",
                    logo_path="/assets/branding/greens-global-logo.png",
                    header_json={}, footer_json={}, address="",
                    is_default=False, created_by="system", created_at=_dt.now(_tz.utc).isoformat(),
                ))
                db.commit()
                print("[startup] Nexus Knowledge Base letterhead seeded")
        finally:
            db.close()
    except Exception as e:
        print(f"[startup] letterhead seed skipped: {e}")
    # Backfill sla_due_on on tickets that predate the column ever being
    # populated for every row (it used to only get set on create, and older
    # rows were never revisited) - "there is no SLA due date for few tickets"
    # (Pranshu, Sep 17 2026). Computed the same way update_ticket/create_ticket
    # do (routers/tickets.py's _sla_due_from_priority), so a ticket's due date
    # always reads as "created_at + its priority's target hours" regardless of
    # how old it is. Cheap no-op once every existing gap is filled - the
    # WHERE already limits it to rows that still need it.
    try:
        from database import SessionLocal
        from routers.tickets import _sla_due_from_priority
        db = SessionLocal()
        try:
            rows = db.query(models.TaskTicket).filter(
                (models.TaskTicket.sla_due_on == None) | (models.TaskTicket.sla_due_on == "")  # noqa: E711
            ).all()
            for t in rows:
                t.sla_due_on = _sla_due_from_priority(db, t.created_at, t.priority or "medium")
            if rows:
                db.commit()
                print(f"[startup] backfilled sla_due_on on {len(rows)} ticket(s)")
        finally:
            db.close()
    except Exception as e:
        print(f"[startup] ticket sla_due_on backfill skipped: {e}")
    # Honest SLA (Oct 2026, ticket_sla.backfill): datetime deadlines, the
    # first response from existing comments, and every deadline already past
    # marked alerted so the deploy fires no flood of breach bells. Idempotent
    # - only rows with no sla_due_at yet.
    try:
        from database import SessionLocal
        import ticket_sla
        db = SessionLocal()
        try:
            n = ticket_sla.backfill(db)
            if n:
                print(f"[startup] backfilled the SLA clock on {n} ticket(s)")
        finally:
            db.close()
    except Exception as e:
        print(f"[startup] ticket SLA clock backfill skipped: {e}")
    # Ticket desk access rule (Oct 2026, ticket_roles.py): pinned once, the
    # first time this database starts without one. Existing data (tickets,
    # tasks or a tasks/tickets grant) -> "legacy", so nobody on the desk loses
    # access; an empty database (a new customer) -> "explicit". A no-op on
    # every later boot.
    try:
        from database import SessionLocal
        import ticket_roles
        db = SessionLocal()
        try:
            seeded = ticket_roles.seed_desk_access_mode(db)
            if seeded:
                print(f"[startup] ticket desk access set to '{seeded}'")
            # Neil, 12/31/2026: only Tickets access works the desk. Once.
            if ticket_roles.tickets_access_only_once(db):
                print("[startup] ticket desk access set to 'explicit' (one-time change)")
        finally:
            db.close()
    except Exception as e:
        print(f"[startup] ticket desk access seed skipped: {e}")
    # Company holidays used to get a SEPARATE row per country picked for the
    # same company+date+name (Sep 21, Pranshu: "it should have 1 date, 1
    # company... IN, US, GE like this") - the create endpoint now merges onto
    # one row with a comma-separated country_code, but rows created before
    # that shipped are still split. One-time, idempotent: collapse every
    # existing public-holiday group of duplicates onto its oldest row (by
    # created_at) with every country combined, and drop the rest. A no-op
    # once nothing is left to merge.
    try:
        from database import SessionLocal
        db = SessionLocal()
        try:
            groups = {}
            for h in (db.query(models.HrCompanyHoliday)
                      .filter(models.HrCompanyHoliday.source == "public").all()):
                groups.setdefault((h.company_id, h.date, h.name), []).append(h)
            merged_groups = merged_rows = 0
            for rows_ in groups.values():
                if len(rows_) < 2:
                    continue
                rows_.sort(key=lambda h: h.created_at or "")
                keep, dupes = rows_[0], rows_[1:]
                codes = [c for c in (keep.country_code or "").split(",") if c]
                for d in dupes:
                    for c in (d.country_code or "").split(","):
                        if c and c not in codes:
                            codes.append(c)
                keep.country_code = ",".join(sorted(codes))
                for d in dupes:
                    db.delete(d)
                merged_groups += 1
                merged_rows += len(dupes)
            if merged_groups:
                db.commit()
                print(f"[startup] merged {merged_rows} duplicate company-holiday row(s) into {merged_groups} entr(y/ies)")
        finally:
            db.close()
    except Exception as e:
        print(f"[startup] company-holiday dedupe skipped: {e}")
    # Holiday policy ownership backfill (Pranshu, Sep 22: "atleast it should
    # say who is the policy owner and only they can edit the policy") -
    # hr_holiday_policies shipped before company_id was added to it, so every
    # policy created in that window has no recorded owner and nobody can edit
    # it. There's no stored "which company was this made from," but every
    # policy DOES record who made it (created_by) - the best available proxy
    # is that person's own company. One-time, idempotent: only touches rows
    # whose company_id is still blank, and only where the creator can still
    # be resolved to a company.
    try:
        from database import SessionLocal
        db = SessionLocal()
        try:
            orphans = (db.query(models.HrHolidayPolicy)
                       .filter((models.HrHolidayPolicy.company_id == None) |  # noqa: E711
                               (models.HrHolidayPolicy.company_id == "")).all())
            fixed = 0
            for p in orphans:
                if not p.created_by:
                    continue
                creator = (db.query(models.NexusEmployee)
                           .filter(models.NexusEmployee.work_email.ilike(p.created_by)).first())
                if creator and creator.company:
                    p.company_id = creator.company
                    fixed += 1
            if fixed:
                db.commit()
                print(f"[startup] backfilled an owner on {fixed} holiday {'policy' if fixed == 1 else 'policies'}")
        finally:
            db.close()
    except Exception as e:
        print(f"[startup] holiday policy ownership backfill skipped: {e}")
    # Workforce Analytics Policy goes per-company (Sep 19, Pranshu: "all
    # companies have their different workforce analytics policy"). Was a
    # single shared row (id='default', company_id=''); that row now stays as
    # the fallback for anyone with no company. Every EXISTING company gets
    # its own copy of that row's actual settings, so nobody's live monitoring
    # behavior changes the moment this ships - only going forward, once an
    # admin edits a specific company's copy from Settings -> Company Setup,
    # do they diverge. A company created after this runs just gets the
    # model's plain built-in defaults instead (via _get_policy's own
    # auto-create), which is fine - there's nothing "today's settings" to
    # preserve for a company that didn't exist yet.
    try:
        import uuid as _uuid
        from database import SessionLocal
        db = SessionLocal()
        try:
            default_row = db.query(models.MonitoringPolicy).filter(models.MonitoringPolicy.id == "default").first()
            if default_row is not None:
                have = {row[0] for row in db.query(models.MonitoringPolicy.company_id)
                        .filter(models.MonitoringPolicy.company_id != "").all()}
                created = 0
                for e in db.query(models.HrEntity).all():
                    if e.id in have:
                        continue
                    db.add(models.MonitoringPolicy(
                        id=str(_uuid.uuid4()), company_id=e.id,
                        enabled=default_row.enabled, interval_minutes=default_row.interval_minutes,
                        randomize=default_row.randomize, track_screens=default_row.track_screens,
                        track_windows=default_row.track_windows, track_input=default_row.track_input,
                        updated_by="migration", updated_at=datetime.now(timezone.utc).isoformat(),
                    ))
                    created += 1
                if created:
                    db.commit()
                    print(f"[startup] backfilled monitoring_policy for {created} compan{'y' if created == 1 else 'ies'} from the shared default")
        finally:
            db.close()
    except Exception as e:
        print(f"[startup] monitoring_policy company backfill skipped: {e}")
    # Credential Vault reuse hashes (Oct 14 2026): the plain SHA-256 of each
    # password becomes an HMAC keyed with the vault key, so a database dump
    # alone no longer lets anyone brute-force the weak entries. One pass,
    # marked in nexus_settings; a no-op afterwards (routers/credvault.py
    # rehash_secret_hashes).
    try:
        from database import SessionLocal
        from routers.credvault import rehash_secret_hashes
        db = SessionLocal()
        try:
            n = rehash_secret_hashes(db)
            if n:
                print(f"[startup] credential vault: rehashed {n} reuse hash(es) with the keyed scheme")
            # Key rotation (Oct 29 2026): rows written under an older key in
            # NEXUS_VAULT_KEYS are rewritten under the newest one.
            from routers.credvault import rotate_vault_keys
            n = rotate_vault_keys(db)
            if n:
                print(f"[startup] credential vault: re-encrypted {n} secret(s) under the current key")
        finally:
            db.close()
    except Exception as e:
        print(f"[startup] credential vault rehash skipped: {e}")
    # One department head everywhere (Oct 15 2026): the ticket desk's heads
    # become the departments' own, once (routers/tickets.py adopt_ticket_heads).
    try:
        from database import SessionLocal
        from routers.tickets import adopt_ticket_heads
        db = SessionLocal()
        try:
            n = adopt_ticket_heads(db)
            if n:
                print(f"[startup] department heads: {n} taken over from the ticket desk")
        finally:
            db.close()
    except Exception as e:
        print(f"[startup] department head adoption skipped: {e}")
    # Checklist evidence (Oct 22 2026, the Colin case): onboarding templates
    # seeded earlier get the ID / right-to-work conditions and the Picture ID
    # step, once (hr_checklists.backfill_id_evidence).
    try:
        from database import SessionLocal
        import hr_checklists
        db = SessionLocal()
        try:
            n = hr_checklists.backfill_id_evidence(db)
            if n:
                print(f"[startup] checklist ID evidence added to {n} onboarding template(s)")
        finally:
            db.close()
    except Exception as e:
        print(f"[startup] checklist ID evidence backfill skipped: {e}")
    # Federal forms (Neil, 11/02/2026): onboarding templates seeded earlier
    # get the W-4 / direct deposit and I-9 signals on ON-05 / ON-18 / ON-23,
    # once (hr_checklists.backfill_federal_forms).
    try:
        from database import SessionLocal
        import hr_checklists
        db = SessionLocal()
        try:
            n = hr_checklists.backfill_federal_forms(db)
            if n:
                print(f"[startup] federal form signals added to {n} onboarding template(s)")
        finally:
            db.close()
    except Exception as e:
        print(f"[startup] federal form signal backfill skipped: {e}")
    # What they hold (Charmi, 12/14/2026): offboarding templates take the
    # equipment / envelope conditions and No Equipment Confirmed, once
    # (hr_checklists.backfill_holds).
    try:
        from database import SessionLocal
        import hr_checklists
        db = SessionLocal()
        try:
            n = hr_checklists.backfill_holds(db)
            if n:
                print(f"[startup] equipment / envelope conditions added to {n} offboarding template(s)")
        finally:
            db.close()
    except Exception as e:
        print(f"[startup] checklist holds backfill skipped: {e}")
    # Ask HR runs through Tickets (Neil, Oct 27 2026): every OPEN old Ask HR
    # request becomes a confidential HR ticket, once (hr_tickets.migrate_open
    # - a row that has its ticket_id is never moved again; resolved rows stay
    # as Earlier Requests). Safe on every boot.
    try:
        from database import SessionLocal
        import hr_tickets
        db = SessionLocal()
        try:
            res = hr_tickets.migrate_open(db)
            if res["moved"] or res["failed"]:
                print(f"[startup] Ask HR: {res['moved']} open request(s) moved into tickets, {res['failed']} failed")
        finally:
            db.close()
    except Exception as e:
        print(f"[startup] Ask HR move skipped: {e}")
    # Probation (Oct 27 2026): the default Confirmation / Extension letters in
    # Documents, and ON-33's probation_confirmed condition - each once.
    try:
        import hr_probation
        db = SessionLocal()
        try:
            n = hr_probation.seed_templates(db)
            m = hr_probation.backfill_checklist_signal(db)
            if n or m:
                print(f"[startup] probation: {n} letter template(s), ON-33 condition on {m} template(s)")
            b = hr_probation.backfill_existing(db)
            if b:
                print(f"[startup] probation: {b} existing employee(s) still inside their window now tracked")
            # Past the window = passed (Neil, Oct 29 2026): once, every open
            # probation past its end with no recommendation waiting.
            pw = hr_probation.pass_past_window_once(db)
            if pw is not None:
                print(f"[startup] probation: {pw[0]} past their end date passed automatically, "
                      f"{pw[1]} with a recommendation left open for HR")
        finally:
            db.close()
    except Exception as e:
        print(f"[startup] probation seeds skipped: {e}")
    # Shift types belong to teams (Neil, 11/04/2026): once, each existing
    # type is linked to the teams that already use it (shift_type_teams.py).
    try:
        import shift_type_teams
        from database import SessionLocal
        db = SessionLocal()
        try:
            linked = shift_type_teams.apply_once(db)
            if linked:
                print("[startup] shift types linked to their teams: "
                      + "; ".join(f"{k} -> {', '.join(v)}" for k, v in linked.items()))
        finally:
            db.close()
    except Exception as e:
        print(f"[startup] shift type teams skipped: {e}")
    # Tiers (Neil, 11/02/2026): the Super Administrators set and the tier
    # words cleared run from _tier_seeds on EVERY boot, not here.
    # Presidents' Day (Neil, Oct 29 2026: "it's not showing Presidents' Day").
    # Calendars filled from the old Nager list say "Washington's Birthday" -
    # in hr_company_holidays.name and inside hr_holiday_policies.holidays.
    # One-time, idempotent RENAME only (nothing deleted, policy keys kept);
    # a no-op once no old name is left. holiday_policies.rename_presidents_day.
    try:
        import holiday_policies
        from database import SessionLocal
        db = SessionLocal()
        try:
            rows_, pols_ = holiday_policies.rename_presidents_day(db)
            if rows_ or pols_:
                db.commit()
                print(f"[startup] renamed Washington's Birthday to Presidents' Day on {rows_} company holiday "
                      f"row(s) and {pols_} holiday {'policy' if pols_ == 1 else 'policies'}")
        finally:
            db.close()
    except Exception as e:
        print(f"[startup] Presidents' Day rename skipped: {e}")
    # Weather by department (Neil, 10/29/2026): Weather Calls start on for
    # the Construction departments only, ONCE (a nexus_settings marker), so
    # a department an administrator later turns off is never turned back on.
    try:
        import weather_scope
        from database import SessionLocal
        db = SessionLocal()
        try:
            n = weather_scope.seed_weather_departments(db)
            if n is not None:
                print(f"[startup] Weather Calls turned on for {n} Construction department(s); every other department is off")
        finally:
            db.close()
    except Exception as e:
        print(f"[startup] weather department seed skipped: {e}")
    # Asset Management Company field (Neil, 11/03/2026): every asset without a
    # companyId gets a STRONG answer (its Operating Entity or its lead property;
    # an asset-manager guess is left blank for review) ONCE (its
    # nexus_settings mark; Activity Log entry + _rev bump per row; never
    # overwrites one already set). Before the construction pass below, which
    # reads it. Deployed API or a laptop's own SQLite only (should_run);
    # `python asset_company_fill.py` is the read-only dry run.
    try:
        import asset_company_fill
        if asset_company_fill.should_run(DATABASE_URL):
            from database import SessionLocal
            db = SessionLocal()
            try:
                n = asset_company_fill.fill(db)   # once (its nexus_settings mark)
                if n is not None:
                    print(f"[startup] asset management: set the company on {n} asset(s) (one-time pass)")
            finally:
                db.close()
        else:
            print("[startup] asset company fill skipped - a laptop on the shared database leaves it to the deployed API")
    except Exception as e:
        print(f"[startup] asset company fill skipped: {e}")
    # Construction foundations (Neil, 11/03/2026): place every job without a
    # company in one, ONCE (its property's entity, else its creator's - the
    # company wall; `python construction_company.py` is the read-only dry
    # run), and, while AI is off, mark the AI jobs that can never run skipped
    # (kept, never deleted).
    try:
        import construction_ai
        import construction_company
        import construction_worker
        from database import SessionLocal
        db = SessionLocal()
        try:
            n = construction_company.backfill(db)   # once (its nexus_settings mark)
            if n is not None:
                print(f"[startup] construction: placed {n} job(s) in their company (one-time pass)")
            if not construction_ai.configured():
                k = construction_worker.skip_ai_jobs(db)
                if k:
                    print(f"[startup] construction: {k} queued AI job(s) skipped - AI is off")
        finally:
            db.close()
    except Exception as e:
        print(f"[startup] construction company backfill skipped: {e}")
    # The permits a property listed twice become one row each, once (Neil, 12/27/2026).
    try:
        import construction_permits
        from database import SessionLocal
        db = SessionLocal()
        try:
            n = construction_permits.merge_doubled_once(db)
            if n is not None:
                print(f"[startup] construction: {n} doubled permit(s) merged on their property (one-time pass)")
        finally:
            db.close()
    except Exception as e:
        print(f"[startup] construction doubled permits skipped: {e}")
    # The "Weekly Report Drafted" bells from before are settled, once (Neil, 12/27/2026).
    try:
        import construction_worker
        from database import SessionLocal
        db = SessionLocal()
        try:
            n = construction_worker.settle_old_draft_bells_once(db)
            if n is not None:
                print(f"[startup] construction: {n} old weekly report bell(s) settled (one-time pass)")
        finally:
            db.close()
    except Exception as e:
        print(f"[startup] construction old report bells skipped: {e}")
    # The Job, connected (Neil, 11/03/2026): each construction milestone moves
    # into its job's task project once (construction_tasks.migrate_milestones -
    # idempotent on construction_milestones.migrated_task_id; the old rows stay).
    try:
        import construction_tasks
        from database import SessionLocal
        db = SessionLocal()
        try:
            n = construction_tasks.migrate_all(db)
            if n:
                print(f"[startup] construction: moved {n} milestone(s) into their jobs' task projects")
        finally:
            db.close()
    except Exception as e:
        print(f"[startup] construction milestone move skipped: {e}")
    # A waiting ticket comes back (Neil, 12/05/2026): once, every ticket that
    # was already parked before the follow-up day existed gets one, quietly
    # (ticket_followup.backfill_once - its nexus_settings mark, no bells).
    try:
        import ticket_followup
        from database import SessionLocal
        db = SessionLocal()
        try:
            n = ticket_followup.backfill_once(db)
            if n is not None:
                print(f"[startup] tickets: {n} waiting ticket(s) given a follow-up day (one-time pass)")
        finally:
            db.close()
    except Exception as e:
        print(f"[startup] ticket follow-up backfill skipped: {e}")


@asynccontextmanager
async def lifespan(app: FastAPI):
    # Refuse to start if NEXUS_SKIP_AUTH is set while running on Azure App
    # Service - the env var is for local development only and must never reach
    # a deployed instance (dev or prod).
    import sys as _sys
    if os.getenv("NEXUS_SKIP_AUTH", "").lower() in ("1", "true", "yes"):
        if os.getenv("WEBSITE_SITE_NAME"):
            print(
                "FATAL: NEXUS_SKIP_AUTH must not be set on Azure App Service. "
                "Remove it from the application settings and restart.",
                file=_sys.stderr,
            )
            _sys.exit(1)
    # Same rule for the session/token encryption key: no repo-known fallback
    # on a deployed instance (secret_box.py, Sep 30 review).
    import secret_box as _secret_box
    _secret_box.require_key_on_azure()
    _startup_prepare()
    _leader_task = None
    # Background jobs - HR reminders, ticket/task notification retries + due-date
    # reminders, the long-session nudge - run on a SINGLE elected leader instance so
    # scaling out to multiple web instances can't double-send. See leader.py.
    def _start_background_jobs():
        import asyncio as _a
        _tasks = []
        try:
            from reminders import reminders_loop
            _tasks.append(_a.create_task(reminders_loop()))
        except Exception as e:
            print(f"[startup] reminders skipped: {e}")
        try:
            from ticket_notify import ticket_notify_loop
            _tasks.append(_a.create_task(ticket_notify_loop()))
        except Exception as e:
            print(f"[startup] ticket notification loop skipped: {e}")
        # Web Push (Frontline Reach, Neil 11/02/2026): drains the outbox the
        # bell feeds. Started only when the three VAPID settings exist, so a
        # server without keys spends nothing and says so once.
        try:
            # iPhone push (APNs, Dec 2026) rides the same outbox: the loop
            # starts when either sender is configured (APNS_KEY_ID /
            # APNS_TEAM_ID / APNS_KEY or APNS_KEY_PATH for the iPhone).
            import apns as _apns_mod
            import push as _push_mod
            if _push_mod.any_configured():
                _tasks.append(_a.create_task(_push_mod.push_loop()))
                print(f"[startup] push on (web {'on' if _push_mod.configured() else 'off'}, "
                      f"iPhone {'on' if _apns_mod.configured() else 'off'})")
            else:
                print("[startup] push off (NEXUS_VAPID_* and APNS_* not set)")
        except Exception as e:
            print(f"[startup] web push loop skipped: {e}")
        try:
            from task_notify import task_notify_loop
            _tasks.append(_a.create_task(task_notify_loop()))
        except Exception as e:
            print(f"[startup] task notification loop skipped: {e}")
        try:
            from timeclock_watch import long_session_loop
            _tasks.append(_a.create_task(long_session_loop()))
        except Exception as e:
            print(f"[startup] long-session watch skipped: {e}")
        try:
            # Credentials shared outside Nexus: once a minute, a share that ended
            # tells its owners to change the password (vault_external.py).
            from vault_external import vault_external_loop
            _tasks.append(_a.create_task(vault_external_loop()))
        except Exception as e:
            print(f"[startup] outside-share expiry loop skipped: {e}")
        try:
            from teams_post import teams_post_loop
            _tasks.append(_a.create_task(teams_post_loop()))
        except Exception as e:
            print(f"[startup] teams post queue skipped: {e}")
        try:
            # Schedule Punch Out (private, 12/01/2026): releases held punch outs.
            from scheduled_punch_out import scheduled_out_loop
            _tasks.append(_a.create_task(scheduled_out_loop()))
        except Exception as e:
            print(f"[startup] scheduled punch out loop skipped: {e}")
        try:
            from teams_post import ticket_teams_post_loop
            _tasks.append(_a.create_task(ticket_teams_post_loop()))
        except Exception as e:
            print(f"[startup] ticket teams DM queue skipped: {e}")
        try:
            # Kudos on Teams (Neil, 11/12/2026): reactions and replies back as
            # thanks, and the Graph subscriptions kept renewed.
            from perf_kudos_teams import kudos_teams_loop
            _tasks.append(_a.create_task(kudos_teams_loop()))
        except Exception as e:
            print(f"[startup] kudos Teams sync skipped: {e}")
        try:
            from daily_briefing import daily_briefing_loop
            _tasks.append(_a.create_task(daily_briefing_loop()))
        except Exception as e:
            print(f"[startup] daily briefing loop skipped: {e}")
        try:
            from weekly_digest import weekly_digest_loop
            _tasks.append(_a.create_task(weekly_digest_loop()))
        except Exception as e:
            print(f"[startup] weekly digest loop skipped: {e}")
        try:
            # Announcements published later (Neil, 11/02/2026): every minute, due
            # posts get their bells and their push / Teams / email fan-out once.
            from announcements_publish import announcements_loop
            _tasks.append(_a.create_task(announcements_loop()))
        except Exception as e:
            print(f"[startup] announcements publish skipped: {e}")
        try:
            from workforce_scorecard import scorecard_loop
            _tasks.append(_a.create_task(scorecard_loop()))
        except Exception as e:
            print(f"[startup] workforce scorecard loop skipped: {e}")
        try:
            # Weather Call (Oct 2026): the rain advisory per shift group, every
            # half hour, behind the per-company switch. See weather_watch.py.
            from weather_watch import weather_watch_loop
            _tasks.append(_a.create_task(weather_watch_loop()))
        except Exception as e:
            print(f"[startup] weather watch loop skipped: {e}")
        try:
            # Project-based weather (Neil, 10/30/2026): each jobsite's people
            # hear tomorrow's weather there the evening before, and a change
            # in the morning. See construction_weather.daily_loop.
            from construction_weather import daily_loop as construction_weather_loop
            _tasks.append(_a.create_task(construction_weather_loop()))
        except Exception as e:
            print(f"[startup] construction weather loop skipped: {e}")
        try:
            # Field and Closeout (Neil, 11/03/2026): the morning "yesterday's
            # daily log is missing" bell, once per job and day, never for a
            # day a Weather Call cancelled. See construction_field.field_loop.
            from construction_field import field_loop as construction_field_loop
            _tasks.append(_a.create_task(construction_field_loop()))
        except Exception as e:
            print(f"[startup] construction field loop skipped: {e}")
        try:
            # Shifts Phase 1 (Oct 2026): the no-show scan - every minute, one
            # bell per manager / scheduler per team-day for anyone not clocked
            # in past start + grace + the company's noShowAlertMin, closed
            # when everyone is in. See shift_attendance.py.
            from shift_attendance import noshow_loop
            _tasks.append(_a.create_task(noshow_loop()))
        except Exception as e:
            print(f"[startup] no-show loop skipped: {e}")
        try:
            # Punch reminders (Neil, Dec 18 2026): every minute, a bell to the
            # WORKER at start + 5 with no clock-in and at end + 30 still
            # clocked in - once per shift, pushed to their phone. See
            # punch_reminders.py.
            from punch_reminders import punch_reminder_loop
            _tasks.append(_a.create_task(punch_reminder_loop()))
        except Exception as e:
            print(f"[startup] punch reminder loop skipped: {e}")
        try:
            # Live overtime alert (Oct 17 2026): every five minutes, a quiet
            # bell to the manager when someone clocked in nears daily ('ca')
            # or weekly overtime; per-company otAlertOn. See overtime_watch.py.
            from overtime_watch import overtime_loop
            _tasks.append(_a.create_task(overtime_loop()))
        except Exception as e:
            print(f"[startup] overtime watch loop skipped: {e}")
        try:
            # Shifts Phase 3a (Oct 14 2026): shared shifts onto people's
            # Outlook calendars - every minute, up to 50 queued rows, Graph
            # app-only in a thread. See shift_calendar.py.
            from shift_calendar import calendar_sync_loop
            _tasks.append(_a.create_task(calendar_sync_loop()))
        except Exception as e:
            print(f"[startup] shift calendar sync loop skipped: {e}")
        try:
            # Approved time off onto people's Outlook calendars as Out of
            # Office (Neil, 12/05/2026) - off until a company turns it on;
            # every two minutes, Graph app-only in a thread. See
            # timeoff_calendar.py.
            from timeoff_calendar import timeoff_calendar_loop
            _tasks.append(_a.create_task(timeoff_calendar_loop()))
        except Exception as e:
            print(f"[startup] time off calendar loop skipped: {e}")
        try:
            # New people into their department's Microsoft team (Neil,
            # 12/24/2026): every five minutes, Graph app-only in a thread.
            # See department_teams.py.
            from department_teams import department_teams_loop
            _tasks.append(_a.create_task(department_teams_loop()))
        except Exception as e:
            print(f"[startup] department teams loop skipped: {e}")
        try:
            # Birthdays and work anniversaries in Teams (Neil, 12/30/2026):
            # every ten minutes, Graph in a thread. See teams_celebrations.py.
            from teams_celebrations import teams_celebrations_loop
            _tasks.append(_a.create_task(teams_celebrations_loop()))
        except Exception as e:
            print(f"[startup] teams celebrations loop skipped: {e}")
        try:
            # ...and the follow-up on a weather call: a second text to anyone
            # silent after 30 minutes, the decider told after 60. weather_call.py.
            from weather_call import weather_call_loop
            _tasks.append(_a.create_task(weather_call_loop()))
        except Exception as e:
            print(f"[startup] weather call loop skipped: {e}")
        try:
            from routers.hr_interviews import interview_followup_loop
            _tasks.append(_a.create_task(interview_followup_loop()))
        except Exception as e:
            print(f"[startup] interview follow-up loop skipped: {e}")
        try:
            # The First Day email (Neil, 12/24/2026): every 15 minutes, from
            # 6 AM their time on the start date. hr_setup_send.py.
            from hr_setup_send import setup_email_loop
            _tasks.append(_a.create_task(setup_email_loop()))
        except Exception as e:
            print(f"[startup] first day email loop skipped: {e}")
        try:
            from hr_life_events import life_events_loop
            _tasks.append(_a.create_task(life_events_loop()))
        except Exception as e:
            print(f"[startup] life events filing loop skipped: {e}")
        try:
            from accounting_sso import accounting_sso_sync_loop
            _tasks.append(_a.create_task(accounting_sso_sync_loop()))
        except Exception as e:
            print(f"[startup] accounting sso sync skipped: {e}")
        # MRI leasing ledger sync (Charmi, Oct 6): leases linked to their
        # Intacct customers, new tenants added. Deployed-worker gated inside.
        try:
            from routers.accounting_leasing import leasing_sync_loop
            _tasks.append(_a.create_task(leasing_sync_loop()))
        except Exception as e:
            print(f"[startup] leasing sync skipped: {e}")
        # MRI / MRE Possibly Ended check (Neil, Oct 21): once a day, flags
        # active lines with nothing posted for N months and opens one
        # accounting task each. Deployed-worker gated inside; reads async,
        # writes in a thread (recurring_stale.py).
        try:
            from recurring_stale import recurring_stale_loop
            _tasks.append(_a.create_task(recurring_stale_loop()))
        except Exception as e:
            print(f"[startup] recurring stale check skipped: {e}")
        try:
            # Vendor and customer changes on their way to Intacct: what a
            # stopped server left is taken up here (partner_push.py).
            from leader import is_deployed_worker
            if is_deployed_worker():
                from partner_push import partner_push_loop
                _tasks.append(_a.create_task(partner_push_loop()))
        except Exception as e:
            print(f"[startup] vendor push skipped: {e}")
        try:
            # Pushes to Intacct pressed on a server that then stopped are
            # finished by this one (ama_push_queue.py). Never on a laptop.
            from leader import is_deployed_worker
            if is_deployed_worker():
                from ama_push_queue import push_queue_loop
                _tasks.append(_a.create_task(push_queue_loop()))
        except Exception as e:
            print(f"[startup] push queue skipped: {e}")
        try:
            # Journal entry templates that repeat (Neil, 12/30/2026): the draft
            # its owner posts, on the day. Nothing posts by itself (entry_templates.py).
            from entry_templates import entry_template_loop
            _tasks.append(_a.create_task(entry_template_loop()))
        except Exception as e:
            print(f"[startup] entry templates skipped: {e}")
        try:
            # Pay period close alerts (Oct 19 2026): every half hour, in a
            # thread - one notice per approver per closed period listing the
            # Time Sheets waiting on them, escalation when approval or the
            # employee's signature stalls. See timesheet_alerts.py.
            from timesheet_alerts import period_close_loop
            _tasks.append(_a.create_task(period_close_loop()))
        except Exception as e:
            print(f"[startup] period close alerts loop skipped: {e}")
        try:
            # Stale notices (Neil, 12/10/2026): every half hour, in a thread -
            # an action notice whose person no longer owes a move is settled
            # (off the bar, kept in the bell). See bell_reconcile.py.
            from bell_reconcile import bell_reconcile_loop
            _tasks.append(_a.create_task(bell_reconcile_loop()))
        except Exception as e:
            print(f"[startup] stale notice check skipped: {e}")
        try:
            # Tickets to Assign (Oct 26 2026): every minute, in a thread - a
            # priority notice for each desk member while open tickets wait
            # for an assignee, cleared once they all have one. See
            # ticket_assign_alerts.py.
            from ticket_assign_alerts import ticket_assign_loop
            _tasks.append(_a.create_task(ticket_assign_loop()))
        except Exception as e:
            print(f"[startup] ticket assign alerts loop skipped: {e}")
        try:
            # Employee codes from Intacct (Charmi, Oct 21 2026): once a night,
            # only for companies that switched it on, work-email matches only.
            # Deployed-worker gated inside. See routers/hr_intacct_codes.py.
            from routers.hr_intacct_codes import employee_code_sync_loop
            _tasks.append(_a.create_task(employee_code_sync_loop()))
        except Exception as e:
            print(f"[startup] intacct employee code sync skipped: {e}")
        try:
            # Performance reminders (Oct 27 2026): every half hour, in a
            # thread - a 1:1 tomorrow with an empty agenda, a goal overdue a
            # check-in; both grow one notice. See performance.py.
            from performance import performance_loop
            _tasks.append(_a.create_task(performance_loop()))
        except Exception as e:
            print(f"[startup] performance reminders loop skipped: {e}")
        try:
            # Workflows (Oct 28 2026): the runner - every 5 s, in a thread -
            # drains the workflow_events outbox, runs the workflows each
            # event starts, resumes due waits, fires schedules and date
            # triggers. The whole tick runs only on the deployed API or on a
            # laptop's own SQLite (runner.may_run_here): a laptop pointed at
            # the shared Postgres wins the lease but claims nothing. See
            # workflows/runner.py.
            from workflows.runner import workflows_loop
            _tasks.append(_a.create_task(workflows_loop()))
        except Exception as e:
            print(f"[startup] workflows runner skipped: {e}")
        # The jobs below keep their own is_deployed_worker() gate INSIDE the
        # leader's job set, and the two gates answer different questions. Leader
        # election stops several DEPLOYED instances doing the same work twice;
        # is_deployed_worker stops a developer's laptop doing it at all - and a
        # laptop is exactly where the leader check does not help, since on
        # SQLite there is no lease and the jobs simply run (see leader.py). A
        # mailbox message read on a laptop is a message the deployed API never
        # sees.
        #
        # They asked asana_sync.is_sync_worker() until Sept 1 2026, which
        # answered this by accident (it read WEBSITE_SITE_NAME). Severing Asana
        # put "is Asana enabled?" in front of that check and switched all six
        # of them off, silently, on dev and prod - see is_deployed_worker's
        # docstring. Do not point them back at an integration's gate.
        try:
            from leader import is_deployed_worker
            if is_deployed_worker():
                from task_inbound import task_inbound_loop
                _tasks.append(_a.create_task(task_inbound_loop()))
            else:
                print("[startup] task inbound email drain skipped (not the deployed worker)")
        except Exception as e:
            print(f"[startup] task inbound email drain skipped: {e}")
        # Email to ticket (Oct 2026): the support mailbox -> new tickets and
        # replies. Same three gates as the task drain - the deployed worker
        # only (here and again inside), off until inboundEnabled, and its own
        # advisory lock - and its own mailbox, never the Tasks one.
        try:
            from leader import is_deployed_worker
            if is_deployed_worker():
                from ticket_inbound import ticket_inbound_loop
                _tasks.append(_a.create_task(ticket_inbound_loop()))
            else:
                print("[startup] ticket inbound email drain skipped (not the deployed worker)")
        except Exception as e:
            print(f"[startup] ticket inbound email drain skipped: {e}")
        # One-time: relocate work-monitoring screenshots hr-docs -> time-monitoring
        # bucket. Sync-worker gated (touches live storage with the service key; a
        # laptop must never run it) + its own pg advisory lock inside. Self-idles
        # once every frame is moved, so it's safe to leave wired across deploys.
        try:
            from leader import is_deployed_worker
            if is_deployed_worker():
                from screenshot_migrate import screenshot_migration_loop
                _tasks.append(_a.create_task(screenshot_migration_loop()))
            else:
                print("[startup] screenshot bucket migration skipped (not the deployed worker)")
        except Exception as e:
            print(f"[startup] screenshot bucket migration skipped: {e}")
        # Retention sweep: delete monitoring frames older than
        # NEXUS_SHOT_RETENTION_DAYS (default 90). Same gating story as the
        # migration above - live storage deletes belong to the sync worker only.
        try:
            from leader import is_deployed_worker
            if is_deployed_worker():
                from screenshot_retention import screenshot_retention_loop
                _tasks.append(_a.create_task(screenshot_retention_loop()))
            else:
                print("[startup] screenshot retention sweep skipped (not the deployed worker)")
        except Exception as e:
            print(f"[startup] screenshot retention sweep skipped: {e}")
        # Build Mode: purge the media of pins closed 30+ days ago (deletes live
        # storage, so deployed worker only - same gate as the sweep above).
        try:
            from leader import is_deployed_worker
            if is_deployed_worker():
                from routers.dev_notes import purge_media_loop
                _tasks.append(_a.create_task(purge_media_loop()))
            else:
                print("[startup] Build Mode media purge skipped (not the deployed worker)")
        except Exception as e:
            print(f"[startup] Build Mode media purge skipped: {e}")
        try:
            from leader import is_deployed_worker
            if is_deployed_worker():
                from construction_worker import construction_sweep_loop
                _tasks.append(_a.create_task(construction_sweep_loop()))
            else:
                print("[startup] construction Egnyte sweep skipped (not the deployed worker)")
        except Exception as e:
            print(f"[startup] construction sweep skipped: {e}")
        # Nightly Nexus -> M365 writeback (Neil, Aug 11). Sync-worker gated for
        # the same reason as the inbound mail drain: a Graph PATCH from a
        # laptop is a REAL write to the live directory with local dev data.
        try:
            from leader import is_deployed_worker
            if is_deployed_worker():
                from reminders import m365_pushback_loop
                _tasks.append(_a.create_task(m365_pushback_loop()))
            else:
                print("[startup] nightly M365 writeback skipped (not the deployed worker)")
        except Exception as e:
            print(f"[startup] nightly M365 writeback skipped: {e}")
        # Microsoft 365 contact info both ways, every 15 minutes (Neil, Oct 7 -
        # m365_profile_sync.py). Deployed worker only: a laptop must not poll
        # the live directory, and Entra writes stay production-only inside.
        try:
            from leader import is_deployed_worker
            if is_deployed_worker():
                from m365_profile_sync import m365_contact_sync_loop
                _tasks.append(_a.create_task(m365_contact_sync_loop()))
            else:
                print("[startup] M365 contact sync skipped (not the deployed worker)")
        except Exception as e:
            print(f"[startup] M365 contact sync skipped: {e}")
        # Google Business Profile mirror (Marketing, Oct 2026): locations and
        # reviews every 30 minutes. Deployed worker only - one connected Google
        # account, and a laptop must not spend its quota or race the deploy.
        try:
            from leader import is_deployed_worker
            if is_deployed_worker():
                from gbp import gbp_sync_loop
                _tasks.append(_a.create_task(gbp_sync_loop()))
            else:
                print("[startup] Google Business Profile sync skipped (not the deployed worker)")
        except Exception as e:
            print(f"[startup] Google Business Profile sync skipped: {e}")
        # Review Bonus (Marketing, 12/02/2026): the monthly email, off until
        # someone turns it on. Deployed worker only - a laptop must not mail.
        try:
            from leader import is_deployed_worker
            if is_deployed_worker():
                from review_bonus import review_bonus_loop
                _tasks.append(_a.create_task(review_bonus_loop()))
            else:
                print("[startup] Review Bonus skipped (not the deployed worker)")
        except Exception as e:
            print(f"[startup] Review Bonus skipped: {e}")
        # Google Ads mirror (Marketing, Oct 2026): spend per campaign per day,
        # every 2 hours. Deployed worker only, for the same reasons.
        try:
            from leader import is_deployed_worker
            if is_deployed_worker():
                from google_ads import google_ads_sync_loop
                _tasks.append(_a.create_task(google_ads_sync_loop()))
            else:
                print("[startup] Google Ads sync skipped (not the deployed worker)")
        except Exception as e:
            print(f"[startup] Google Ads sync skipped: {e}")
        # Cubby sync (Operations, Oct 2026): re-reads the facilities every 15
        # minutes and keeps one snapshot row per facility per day. Deployed
        # worker only.
        try:
            from leader import is_deployed_worker
            if is_deployed_worker():
                from cubby import cubby_snapshot_loop
                _tasks.append(_a.create_task(cubby_snapshot_loop()))
                # Completions and reopenings of Cubby-linked tasks back to
                # Cubby, every minute, behind the Close Tasks in Cubby switch
                # (Neil, Oct 30 2026, cubby_tasks.py).
                from cubby_tasks import cubby_task_push_loop
                _tasks.append(_a.create_task(cubby_task_push_loop()))
            else:
                print("[startup] Cubby snapshot loop skipped (not the deployed worker)")
        except Exception as e:
            print(f"[startup] Cubby snapshot loop skipped: {e}")
        # Third-party properties nightly fetch (Operations, Oct 20 2026): OFF
        # unless NEXUS_THIRD_PARTY_FETCH=on and the source's credentials are
        # app settings - the loop idles otherwise. Deployed worker only.
        try:
            from leader import is_deployed_worker
            if is_deployed_worker():
                from third_party_fetch import third_party_fetch_loop
                _tasks.append(_a.create_task(third_party_fetch_loop()))
        except Exception as e:
            print(f"[startup] third-party fetch loop skipped: {e}")
        # Market watch (Operations, Oct 2026): once a day, reads each watched
        # competitor's public pricing page (robots.txt honored, identified
        # reader). Deployed worker only - a laptop must not send those requests.
        try:
            from leader import is_deployed_worker
            if is_deployed_worker():
                from ops_market_engine import market_watch_loop
                _tasks.append(_a.create_task(market_watch_loop()))
            else:
                print("[startup] Market watch loop skipped (not the deployed worker)")
        except Exception as e:
            print(f"[startup] Market watch loop skipped: {e}")
        # Ops Budget (Operations, Oct 21 2026): the Cubby month-end snapshot -
        # writes this month's actuals from the synced cubby_* tables every 15
        # minutes (in a thread). Deployed worker only, like the Cubby sync.
        try:
            from leader import is_deployed_worker
            if is_deployed_worker():
                from ops_budget_cubby import ops_budget_loop
                _tasks.append(_a.create_task(ops_budget_loop()))
            else:
                print("[startup] Ops Budget snapshot loop skipped (not the deployed worker)")
        except Exception as e:
            print(f"[startup] Ops Budget snapshot loop skipped: {e}")
        try:
            # One-shot: drains task attachments inlined as data: URLs into
            # Supabase Storage (5.7 GB of the prod DB), then exits. Idempotent.
            from task_files import attachment_migration_loop
            _tasks.append(_a.create_task(attachment_migration_loop()))
        except Exception as e:
            print(f"[startup] attachment backlog migration skipped: {e}")
        # Both touch the shared world (live Supabase storage, Nominatim) - the
        # deployed worker only, never a laptop that happens to win the lease.
        try:
            from leader import is_deployed_worker
            if is_deployed_worker():
                # One-shot (Oct 21 2026): Asset Management photos and documents stored
                # as data: URLs inside the workspace JSON move to the asset-files bucket.
                from asset_files_migrate import asset_files_migration_loop
                _tasks.append(_a.create_task(asset_files_migration_loop()))
                # Asset Management map points (Oct 21 2026): each asset's address looked
                # up once, server-side, paced; the browser no longer calls Nominatim.
                from asset_geocode import geocode_loop
                _tasks.append(_a.create_task(geocode_loop()))
                # One-shot (12/09/2026): each unpinned property connected to its
                # folder under the Asset Management Egnyte root, when unambiguous.
                from asset_egnyte_autopin import autopin_loop
                _tasks.append(_a.create_task(autopin_loop()))
                # Construction jobsites' weather points (Neil, 10/30/2026): the
                # projects that predate project-based weather get their address
                # placed once, through the same one-a-second pacer.
                from construction_weather import backfill_loop
                _tasks.append(_a.create_task(backfill_loop()))
            else:
                print("[startup] asset-files migration and geocode loops skipped (not the deployed worker)")
        except Exception as e:
            print(f"[startup] asset loops skipped: {e}")
        # Task trash (Aug 27): permanently purges tasks soft-deleted 90+ days
        # ago. Sync-worker gated for the same reason as the screenshot
        # retention sweep above - a laptop must never permanently delete live
        # task data.
        try:
            from leader import is_deployed_worker
            if is_deployed_worker():
                from task_trash import trash_purge_loop
                _tasks.append(_a.create_task(trash_purge_loop()))
            else:
                print("[startup] task trash purge sweep skipped (not the deployed worker)")
        except Exception as e:
            print(f"[startup] task trash purge sweep skipped: {e}")
        # Notification retention (Neil, 10/01): closed rows are kept 30 days
        # so a clear can be undone; this sweep removes them after that.
        # Deployed-worker gated like the trash sweep above.
        try:
            from leader import is_deployed_worker
            if is_deployed_worker():
                from notification_retention import notification_retention_loop
                _tasks.append(_a.create_task(notification_retention_loop()))
            else:
                print("[startup] notification retention sweep skipped (not the deployed worker)")
        except Exception as e:
            print(f"[startup] notification retention sweep skipped: {e}")
        # Sign-in watch sweep (Neil, 11/02/2026): idle server sessions and
        # sign-ins past 180 days go; the notice itself runs in the sign-in
        # doors, not here. Deployed-worker gated like the two sweeps above.
        try:
            from leader import is_deployed_worker
            if is_deployed_worker():
                from sign_in_watch import sign_in_watch_loop
                _tasks.append(_a.create_task(sign_in_watch_loop()))
            else:
                print("[startup] sign-in watch sweep skipped (not the deployed worker)")
        except Exception as e:
            print(f"[startup] sign-in watch sweep skipped: {e}")
        # "What's New" drafts itself (Sept 2026): the same generation the
        # Manage > "Generate from git" button runs, fired a few minutes after
        # each merge by the GitHub push webhook and daily as a backstop, so dev
        # and prod keep a review queue filling without anyone remembering to
        # click. This loop is the only thing that generates - the webhook just
        # moves the due time. Deployed-worker gated for the reason the sweeps
        # above are (a laptop must never spend the shared Anthropic key or file
        # drafts into the live queue), and its schedule is persisted rather
        # than slept, so dev's restart-on-every-merge cannot starve it.
        # See changelog_auto.py.
        try:
            from leader import is_deployed_worker
            if is_deployed_worker():
                from changelog_auto import changelog_generate_loop
                _tasks.append(_a.create_task(changelog_generate_loop()))
            else:
                print("[startup] changelog auto-draft skipped (not the deployed worker)")
        except Exception as e:
            print(f"[startup] changelog auto-draft skipped: {e}")
        # Ops Report Builder schedules (Oct 20 2026): saved reports emailed
        # weekly / monthly to their recipients. Deployed worker only - a laptop
        # must not mail the team.
        try:
            from leader import is_deployed_worker
            if is_deployed_worker():
                from ops_report_builder import ops_report_schedule_loop
                _tasks.append(_a.create_task(ops_report_schedule_loop()))
            else:
                print("[startup] Ops report schedules skipped (not the deployed worker)")
        except Exception as e:
            print(f"[startup] Ops report schedules skipped: {e}")
        # CMA queued pushes (Oct 21 2026, routers/ops_cma.py): approved rate
        # changes go to Cubby on their effective date - only while Push to
        # Cubby is switched on (OFF by default). Deployed worker only.
        try:
            from leader import is_deployed_worker
            if is_deployed_worker():
                from routers.ops_cma import cma_push_loop
                _tasks.append(_a.create_task(cma_push_loop()))
            else:
                print("[startup] CMA queued pushes skipped (not the deployed worker)")
        except Exception as e:
            print(f"[startup] CMA queued pushes skipped: {e}")
        # Weekly Ticket Report (Oct 2026, ticket_reports.py): Monday 7 AM in
        # each desk supervisor's own zone, one email per person per week
        # (claimed in ticket_report_email_log before the send). Deployed-worker
        # gated: it mails real people, which a laptop must never do. The scan
        # runs in a thread.
        try:
            from leader import is_deployed_worker
            if is_deployed_worker():
                from ticket_reports import weekly_loop as ticket_report_loop
                _tasks.append(_a.create_task(ticket_report_loop()))
            else:
                print("[startup] weekly ticket report skipped (not the deployed worker)")
        except Exception as e:
            print(f"[startup] weekly ticket report skipped: {e}")
        # Customer Map (Operations, Oct 21 2026, ops_customer_geo.py): current
        # customers' points, looked up once per address through the shared
        # Nominatim pacer (one request a second with the asset geocode loop).
        # Deployed worker only; every Cubby / DB / Nominatim call in a thread.
        try:
            from leader import is_deployed_worker
            if is_deployed_worker():
                from ops_customer_geo import customer_geo_loop
                _tasks.append(_a.create_task(customer_geo_loop()))
            else:
                print("[startup] Customer Map geocode loop skipped (not the deployed worker)")
        except Exception as e:
            print(f"[startup] Customer Map geocode loop skipped: {e}")
        # Meeting Notes ready bell (Neil, 11/12/2026, routers/meetings.py):
        # opted-in owners are belled once Teams publishes a meeting's
        # transcript. Graph and the database in a thread.
        try:
            from routers.meetings import meeting_ready_loop
            _tasks.append(_a.create_task(meeting_ready_loop()))
        except Exception as e:
            print(f"[startup] meeting notes ready bell skipped: {e}")
        # Phone numbers into the one standard form, once (Neil, 12/29/2026,
        # phone_tidy.py): behind its nexus_settings mark, the whole pass in a
        # thread, on the one worker that runs the background jobs.
        try:
            from phone_tidy import tidy_once
            _tasks.append(_a.create_task(tidy_once()))
        except Exception as e:
            print(f"[startup] phone tidy skipped: {e}")
        # National IDs and bank account numbers sealed where they are kept, once
        # (Neil, 12/29/2026, person_secrets.py), and mailbox exports a restart
        # cut off marked failed. In a thread, on the same one worker.
        async def _people_once():
            def _run():
                import person_secrets
                from database import SessionLocal
                from routers.hr import fail_stale_mailbox_exports
                print(f"[person_secrets] {person_secrets.seal_existing_once()}")
                db = SessionLocal()
                try:
                    fail_stale_mailbox_exports(db)
                finally:
                    db.close()
            try:
                await _a.to_thread(_run)
            except Exception as e:   # noqa: BLE001 - tried again on the next boot
                print(f"[startup] sealing numbers did not finish: {type(e).__name__}")
        _tasks.append(_a.create_task(_people_once()))
        print(f"[startup] background jobs started ({len(_tasks)} loops)")
        return _tasks
    try:
        import asyncio as _asyncio
        import leader
        _leader_task = _asyncio.create_task(leader.elect_and_run(_start_background_jobs))
        print("[startup] background-jobs leader election started")
    except Exception as e:
        print(f"[startup] leader election unavailable, running jobs directly: {e}")
        _start_background_jobs()
    try:
        # Workflows (Oct 28 2026): load the catalog packs in every worker at
        # boot, so the first emit() of a request never pays the import and
        # a pack that fails to import is seen here, not on a user's save.
        import workflows as _workflows
        _workflows.load_packs()
    except Exception as e:
        print(f"[startup] workflow packs not loaded: {e}")
    try:
        # Accounting reads kept until the next Intacct sync and prepared after
        # it (12/28/2026, acct_store.py): per server, one worker by its lock.
        import asyncio as _asyncio
        import acct_store as _acct_store
        app.state.acct_store_task = _asyncio.create_task(_acct_store.loop())
    except Exception as e:
        print(f"[startup] accounting reads not prepared: {e}")
    try:
        yield
    finally:
        # Hand the leader lease back so another worker takes over on its next
        # heartbeat instead of waiting out the 45 s staleness window. Off the
        # event loop and time-boxed; shutdown never fails because of it.
        try:
            import asyncio as _asyncio
            import leader
            if _leader_task is not None:
                _leader_task.cancel()
            if await _asyncio.wait_for(_asyncio.to_thread(leader.release_lease), timeout=5):
                print("[shutdown] leader lease released")
        except Exception as e:  # noqa: BLE001 - a timeout or a DB error
            print(f"[shutdown] leader lease release skipped: {e!r}")


app = FastAPI(title="Nexus API", lifespan=lifespan)


# PRE-AUTH external passwordless endpoints (Aug 18): exempt from the CSRF
# guard below, as a TIGHT path allowlist - never a blanket bypass. They run
# BEFORE any session exists and are routinely opened from a browser that
# already holds someone ELSE'S session cookie (the live bug: an admin opening
# a guest's activation link carried the admin's cookie, and the guard rejected
# the very first lookup with "CSRF token missing or invalid"). CSRF protects
# COOKIE-AUTHENTICATED state changes; these endpoints ignore the cookie
# entirely - their credentials and protections are the single-use hashed
# invite token, the hashed one-time codes, and the DB-count rate limits
# (routers/external_auth.py). The session-ISSUING responses still set the
# CSRF cookie, so post-login requests pass the guard normally.
_CSRF_EXEMPT_PATHS = frozenset({
    "/external-auth/activate/lookup",
    "/external-auth/activate/send-code",
    "/external-auth/activate/verify",
    "/external-auth/request-code",
    "/external-auth/login-verify",
    # Task-email actions: authorized by a signed per-task token (or Outlook's
    # own JWT), never by the session cookie - see routers/mail_actions.py.
    "/mail-actions/card",
    "/mail-actions/page",
    # Daily Briefing one-click actions: authorized by a signed per-decision
    # token, same reasoning - see routers/briefing_actions.py.
    "/briefing-actions/page",
    # Weather call acknowledgment (Oct 2026): the form on the signed-link
    # page - the token is the credential - see routers/weather_call.py.
    "/weather-call/ack",
    # ...and the Outlook card version of the briefing (Outlook's own JWT names
    # who clicked, same as /mail-actions/card).
    "/briefing-actions/card",
    # Boot-failure beacon from public/guard.js: sent with credentials omitted
    # while the app cannot load, by a user who usually has no session at all -
    # see routers/client_errors.py.
    "/client-errors/boot",
})


@app.middleware("http")
async def _bff_csrf_guard(request, call_next):
    """CSRF enforcement for BFF cookie-authenticated writes. The browser sends the
    session cookie automatically, so a mutating request that carries it must ALSO
    carry a matching X-CSRF-Token (double-submit). Bearer/token requests have no
    session cookie and are immune to CSRF, so they pass untouched. SameSite=Lax
    already blocks the common vector; this is defense in depth. Runs the DB check
    in a thread so it never blocks the event loop."""
    import hmac
    import bff_session
    if (bff_session.configured()
            and request.method in ("POST", "PUT", "PATCH", "DELETE")
            and not request.url.path.startswith("/auth/")
            and request.url.path not in _CSRF_EXEMPT_PATHS):
        sid = request.cookies.get(bff_session.SESSION_COOKIE, "")
        if sid:   # a cookie-authenticated write -> require a matching CSRF token
            hdr = request.headers.get("X-CSRF-Token", "")

            def _ok():
                from database import SessionLocal
                from models import ServerSession
                db = SessionLocal()
                try:
                    row = db.query(ServerSession).filter(ServerSession.id == sid).first()
                    return bool(row and hdr and hmac.compare_digest(
                        hdr.encode(), (row.csrf_token or "").encode()))
                finally:
                    db.close()

            import asyncio
            if not await asyncio.to_thread(_ok):
                from starlette.responses import JSONResponse
                return JSONResponse(status_code=403, content={"detail": "CSRF token missing or invalid"})
    return await call_next(request)


# Error tracking: inert without a DSN. Set NEXUS_SENTRY_DSN (and pip install
# sentry-sdk) to stream unhandled exceptions to Sentry; until then the
# exception handler below + client-errors endpoint are the error trail.
if os.getenv("NEXUS_SENTRY_DSN"):
    try:
        import sentry_sdk
        sentry_sdk.init(dsn=os.getenv("NEXUS_SENTRY_DSN"), traces_sample_rate=0.05)
        print("[startup] sentry error tracking enabled")
    except ImportError:
        print("[startup] NEXUS_SENTRY_DSN set but sentry-sdk not installed - skipped")

# Gzip every response over ~1 KB. The item list is ~300 KB of JSON that compresses
# to ~10% - the single biggest win for the slow Item Management load over the wire.
# compresslevel 6, not Starlette's default 9 (11/05/2026): the compression runs
# ON THE EVENT LOOP, and on an ~11 MB task list 9 took ~3x as long as 6 for
# ~3% smaller output - time every other request on the worker waits.
app.add_middleware(GZipMiddleware, minimum_size=1024, compresslevel=6)
# ETag/304 revalidation + auth-failure throttling (see middleware_hardening.py).
# Added after GZip so ETags hash the compressed bytes; CORS stays outermost.
from middleware_hardening import ETagMiddleware, AuthFailureThrottle, RequestRateLimit  # noqa: E402
app.add_middleware(ETagMiddleware)
app.add_middleware(AuthFailureThrottle)
# Per-caller request budget (Sep 22): sits inside CORS so a 429 still carries
# the CORS headers the browser needs to read it, outside ETag so a throttled
# request never touches a handler.
app.add_middleware(RequestRateLimit)
# AuditMiddleware must be added before CORSMiddleware so it wraps the full request
app.add_middleware(AuditMiddleware)
_CORS_ORIGINS = [
    "http://localhost:5173",
    "http://127.0.0.1:5173",
    "http://localhost:5174",   # Knowledge Base standalone dev workspace
    "http://127.0.0.1:5174",
    "https://nexus.greensglobal.com",
    "https://dev.nexus.greensglobal.com",
]
app.add_middleware(
    CORSMiddleware,
    allow_origins=_CORS_ORIGINS,
    allow_methods=["*"],
    allow_headers=["*"],
    # The API is a different origin from the SPA on every environment, and a
    # cross-origin response only hands JS the handful of CORS-safelisted
    # headers unless they are named here. Without this, every download built on
    # api.js's reqBlob (task/QA/requisition exports, Egnyte files, e-sign and
    # construction PDFs, timeclock CSV) read a null Content-Disposition and
    # saved as "download.xlsx" / "download" with the server's real filename
    # thrown away.
    expose_headers=["Content-Disposition", "X-Nexus-In-File", "X-Nexus-Held", "X-Nexus-Kept-In-File", "X-Nexus-Left-Out", "X-Ledger-Version"],
)
# Oct 24 (Neil, item 13): a table's own Sync (fresh=1) reads past the accounting cache.
app.add_middleware(accounting.AccountingFreshReads)
app.add_middleware(accounting.LedgerVersion)
# Server-Timing (app time, SQL time and statement count) on every answer and a
# [slow] log line past 2 s (11/05/2026, request_timing.py). Outermost on purpose.
import request_timing  # noqa: E402
request_timing.wire(engine)
app.add_middleware(request_timing.RequestTiming)


@app.exception_handler(Exception)
async def _unhandled_exception_handler(request, exc):
    """Catch-all for unhandled exceptions. Starlette runs this in the OUTERMOST
    middleware layer - outside CORSMiddleware - so without the manual CORS
    headers below, browsers can't read the 500 at all and report every crashed
    endpoint as a CORS failure ("No 'Access-Control-Allow-Origin' header"),
    which is exactly how the Jul 24 missing-column incident presented. With
    them, the client sees a real 500, the retry/backoff logic engages, and the
    reconnecting banner tells users the truth."""
    import traceback
    print(f"[unhandled] {request.method} {request.url.path}: {exc}")
    traceback.print_exception(exc)
    headers = {}
    origin = request.headers.get("origin", "")
    if origin in _CORS_ORIGINS:
        headers["Access-Control-Allow-Origin"] = origin
        headers["Vary"] = "Origin"
    from fastapi.responses import JSONResponse
    return JSONResponse(status_code=500, content={"detail": "Internal server error"}, headers=headers)


@app.get("/")
def root():
    return {"status": "ok"}


@app.get("/health")
def health():
    """No-auth liveness probe - used by frontend to detect outages without burning a token.

    `secrets` (Sep 22): two booleans so a deployment missing NEXUS_VAULT_KEY or an
    explicit NEXUS_APP_URL is visible from outside without Azure access - both
    sat on the security-debt list as "may still be unset on prod" because nobody
    could tell. No values are exposed, only whether each is configured."""
    import intacct_client
    import secret_box

    def _push_health() -> bool:
        try:
            import push as _p
            return _p.configured()
        except Exception:
            return False

    def _apns_health() -> bool:
        try:
            import apns as _ap
            return _ap.configured()
        except Exception:
            return False
    return {"status": "ok",
            "secrets": {"vault_key": secret_box.KEY_CONFIGURED,
                        "app_url_explicit": bool(os.getenv("NEXUS_APP_URL", "").strip()),
                        # Outlook Actionable Messages registration wired in
                        # (NEXUS_AM_ORIGINATOR + NEXUS_AM_AUDIENCE) - the
                        # task-email card is only emitted when this is true.
                        "actionable_messages": bool(os.getenv("NEXUS_AM_ORIGINATOR", "").strip()
                                                    and os.getenv("NEXUS_AM_AUDIENCE", "").strip()),
                        # Cubby -> database sync (Operations, Oct 15). Only the
                        # sync needs it; the screens read the synced tables.
                        "cubby_api_key": bool(os.getenv("CUBBY_API_KEY", "").strip()),
                        # People > Sync Employee Codes reads Intacct directly
                        # (intacct_client.py, the five INTACCT_* settings).
                        "intacct_direct": intacct_client.configured(),
                        # Web Push to installed phones (push.py): the three
                        # NEXUS_VAPID_* settings. Off = the bell only.
                        "push": _push_health(),
                        # iPhone push (apns.py): APNS_KEY_ID, APNS_TEAM_ID and
                        # APNS_KEY / APNS_KEY_PATH. Off = the iPhone gets the bell only.
                        "apns": _apns_health()}}


@app.get("/health/ready")
def health_ready():
    """Deep READINESS probe for blue-green (Azure slot warm-up + swap): reports
    'ready' only once the DB is actually reachable, so a slot swap / load-balancer
    completes only when this instance can serve real traffic. Distinct from
    /health (shallow liveness): a DB blip trips readiness -> drain traffic, without
    tripping liveness -> which would needlessly restart the worker. No auth."""
    from fastapi.responses import JSONResponse
    from sqlalchemy import text
    from database import SessionLocal
    db = SessionLocal()
    try:
        db.execute(text("SELECT 1"))
        return {"status": "ready"}
    except Exception as e:  # noqa: BLE001 - readiness must report, not raise
        return JSONResponse(status_code=503, content={"status": "not_ready", "detail": str(e)[:160]})
    finally:
        db.close()


@app.get("/health/schema")
def health_schema():
    """No-auth readout of model columns the live database is missing.

    A missing column breaks every query on its table with a 500 while /health
    and /health/ready both stay green - the app is alive and the DB is
    reachable, one module just cannot be read. That combination cost a day on
    the tasks table (Aug 2026), because the only evidence was a swallowed
    `[migration] skipped:` line in a log nobody had open.

    Deliberately NOT part of readiness: a 503 here would drain the instance and
    take the whole site down over one broken module, which is worse than the
    module being broken. This reports; a human decides.
    """
    return {"ok": not SCHEMA_GAPS, "missingColumns": list(SCHEMA_GAPS),
            "reasons": dict(SCHEMA_GAP_REASONS),
            # Tables past a quarter of Postgres's 1600-attribute ceiling. Empty
            # is the healthy answer; anything listed is on its way to the same
            # total outage `tasks` hit.
            "slotPressure": dict(SLOT_PRESSURE),
            # What the rebuild pass did, or why it did not - see REBUILD_LOG.
            "rebuild": {k: {"outcome": v[0], "detail": v[1]} for k, v in REBUILD_LOG.items()}}


@app.get("/health/leader")
def health_leader():
    """No-auth readout of the background-job leader lease (see leader.py). After you
    scale out to 2 instances, hit this on the site to eyeball who's running the loops:
    `this_instance` is whoever answered THIS request (the LB may route you to either),
    `leader` is the current lease holder, `is_this_instance_leader` says whether they're
    the same, and `heartbeat_age_seconds` should stay under ~15s on a healthy leader
    (over 45s means the leader went silent and another instance is about to take over)."""
    import leader as _leader
    from fastapi.responses import JSONResponse
    from sqlalchemy import text
    from database import SessionLocal
    this_instance = _leader._INSTANCE
    if _leader._IS_SQLITE:
        return {"this_instance": this_instance, "leader": this_instance,
                "is_this_instance_leader": True, "heartbeat_age_seconds": 0,
                "note": "single-process (SQLite) - always leader, no lease"}
    db = SessionLocal()
    try:
        row = db.execute(text(
            "SELECT holder, round(extract(epoch FROM (now() - heartbeat_at))) AS age "
            "FROM nexus_leader WHERE id = 1"
        )).first()
        holder = row[0] if row else None
        age = int(row[1]) if row and row[1] is not None else None
        return {"this_instance": this_instance, "leader": holder,
                "is_this_instance_leader": holder == this_instance,
                "heartbeat_age_seconds": age}
    except Exception as e:  # noqa: BLE001 - readout must report, not raise
        return JSONResponse(status_code=503, content={"detail": str(e)[:160]})
    finally:
        db.close()


@app.get("/version")
def version():
    # `dev` / `copiedAt` (Neil, 12/18/2026): the browser's "You Are in Dev" bar
    # asks here, so only the dev API can make it show (dev_guard.here).
    # `commit`: what this server runs. The next deploy reads it, so an older version
    # never replaces a newer one (deploy_order.py, 12/28/2026).
    return {"version": "2.0.0", "auth": "token-based", "commit": deploy_order.commit(), **dev_guard.here()}


app.include_router(tasks.router)
app.include_router(purchases.router)
app.include_router(external_links.router) # External Links
app.include_router(external_links.personal_router) # Personal Links: private, owner-scoped shortcuts (Aug 12)
app.include_router(link_layouts.router) # Per-user Links Module layout (folders/ordering/favorites) (Aug 13)
app.include_router(property_assets.router)
app.include_router(accounting.router)
app.include_router(accounting_dashboard.router)
app.include_router(accounting_saved.router)   # Accounting: memorized reports, packages, entity access
app.include_router(pfs.router)                # Personal Financial Statements (owners + explicit grant only)
app.include_router(leasing.router)            # Leasing: tenants, rent over time, expected vs received
app.include_router(operations.router)
app.include_router(facility_ops.router)       # Operations: occupancy, collections, pricing, worklist
app.include_router(ops_rates.router)          # Operations -> Rate Management (drafts, mark entered in Cubby, rate history)
app.include_router(unifi.router)
app.include_router(dashboard.router)
app.include_router(dashboards_router.router)
app.include_router(requisitions.router)
app.include_router(roles.router)
app.include_router(notifications.router)
app.include_router(audit.router)
app.include_router(groups.router)
app.include_router(jobroles.router)
app.include_router(access_scopes.router)
app.include_router(external_users.router)  # External users: B2B-guest allowlist admin CRUD (Aug 17)
app.include_router(external_auth.router)   # External passwordless auth - public: the emailed link/code IS the credential (Aug 18)
app.include_router(support.router)         # Support > System & Design + live Data Dictionary (Sep 19)
app.include_router(qa.router)
app.include_router(items_router.router)
app.include_router(hr.router)
app.include_router(hr_life_events_router.router)
app.include_router(kb_router.router)
app.include_router(kb_training_router.router)
app.include_router(esign.router)
app.include_router(documents_router.router)
app.include_router(doc_comments_router.router)   # comments on a Documents editor page (Nov 2026)
app.include_router(doc_word_link_router.router)   # a signed link Word on the computer opens (Nov 2026)
app.include_router(timeclock.router)
app.include_router(shift_breaks.router)   # Edit Breaks (12/23/2026)
app.include_router(time_history_router.router)   # SwipeClock history load, Super Administrators (12/01/2026)
app.include_router(time_export_router.router)   # Time Sheet exports: a person, active, everyone (12/02/2026)
app.include_router(myhr.router)
app.include_router(directory_router.router)   # Contact Directory - every internal user, contact fields only
app.include_router(outlook_addin.router)
app.include_router(hr_interviews.router)
app.include_router(task_projects.router)  # Task Module: projects/portfolios/departments
app.include_router(task_config.router)    # Task Module: views/rules/templates/notifications/changelog
app.include_router(task_config.view_router)   # What's New, read side: every signed-in user (Oct 12)
app.include_router(tickets_router.router) # Ticket Module: tickets, conversation, components, links, escalation
app.include_router(credvault.router)      # Credential Vault: encrypted company/personal secrets ("credvault" grant)
from routers import vault_share  # noqa: E402
app.include_router(vault_share.router)    # Credentials shared OUTSIDE Nexus: the no-login page's routes (vault_external.py, 11/13/2026)
app.include_router(github_webhook.router) # PR/push merged to dev/main: public webhook receiver (verified by HMAC)
app.include_router(teams_webhook.router) # Graph change notifications for kudos posts in Teams (Neil, 11/12/2026)
app.include_router(construction.router)  # Construction: projects, daily logs, jobsite media
app.include_router(egnyte_oauth_router.router)        # Per-user Egnyte connection (browse with YOUR OWN Egnyte permissions)
app.include_router(egnyte_oauth_router.public_router) # OAuth callback - Egnyte redirects a browser here, no bearer token
app.include_router(policy.router)         # Sign-in company-policy & monitoring acknowledgment
app.include_router(investor_relations.router)  # Investor Relations: funds/investors/commitments/calls/distributions
app.include_router(stepup.router)         # Step-up MFA for sensitive data (vault reveals / payroll / confidential HR)
app.include_router(act_as.router)         # Act As: impersonate a lower-role employee's account
app.include_router(branding.router)       # Branding settings: login-screen accent color
app.include_router(daily_briefing_router.router)  # Daily Briefing admin config (mode/test recipients)
app.include_router(weekly_digest_router.router)  # Weekly Digest admin config (mode/schedule/log)
from routers import workforce_scorecard as workforce_scorecard_router  # noqa: E402
app.include_router(workforce_scorecard_router.router)  # Workforce Scorecard: weekly expected-vs-actual hours per manager (Neil, 10/10)
app.include_router(shift_requests_router.router)  # Shift swap/offer/open-shift requests + manager inbox
app.include_router(egnyte.router)         # Egnyte: list/read/upload/search, one shared client
from routers import filing as filing_router  # noqa: E402
app.include_router(filing_router.router)  # Documents > Filing & Sorting: rules-based Egnyte filing from #Unsorted (Nov 2026)
from routers import client_errors          # noqa: E402
app.include_router(client_errors.router)  # Client-side error intake -> audit trail + logs
from routers import files as files_router  # noqa: E402
app.include_router(files_router.router)   # Authenticated viewer for the private evidence buckets (Sep 22)

from routers import task_prefs             # noqa: E402
app.include_router(task_prefs.router)     # Per-user column arrangement for the Task module's lists
from routers import task_my_day            # noqa: E402
app.include_router(task_my_day.router)    # Tasks > My Day: the person's own list for today (Oct 22 2026)
from routers import task_handoffs          # noqa: E402
app.include_router(task_handoffs.router)  # Tasks > Recently Assigned: what I handed to someone lately (12/11/2026)

from routers import user_tours             # noqa: E402
app.include_router(user_tours.router)     # Per-user guided-tour "seen" state (server-side, follows the person not the browser)

from routers import auth_bff               # noqa: E402  BFF login (dual-mode)
app.include_router(auth_bff.router)        # /auth/login|callback|logout|me - inert without NEXUS_BFF_CLIENT_SECRET

from routers import mail_actions           # noqa: E402
app.include_router(mail_actions.router)    # Task-email actions: Outlook Actionable Message card + signed-link fallback page

from routers import briefing_actions       # noqa: E402
app.include_router(briefing_actions.router)  # Daily Briefing one-click Approve/Reject: signed-link confirm page

from routers import assistant as assistant_router  # noqa: E402
app.include_router(assistant_router.router)  # Nexus Assistant (Phase 0) - see ai_assistant.py

from routers import timesheet_reviews  # noqa: E402
app.include_router(timesheet_reviews.router)  # Timesheet review hand-offs before signing in Nexus Sign - see timesheet_review.py

from routers import hr_reminder_settings  # noqa: E402
app.include_router(hr_reminder_settings.router)  # HR & Compliance Reminders timing - see hr_reminder_config.py
from routers import security_settings  # noqa: E402
app.include_router(security_settings.router)  # Settings > Global > Security: step-up, session lifetimes, guest sign-in (security_config.py)
from routers import equipment_reminder_settings  # noqa: E402
app.include_router(equipment_reminder_settings.router)  # Equipment Reminders timing - see equipment_reminder_config.py
from routers import workforce_views  # noqa: E402
app.include_router(workforce_views.router)  # Workforce Analytics saved team views (dashboard_views target='workforce') - see routers/workforce_views.py
from routers import weather as weather_router  # noqa: E402
app.include_router(weather_router.router)  # Dashboard Weather widget - Open-Meteo via the API (routers/weather.py)
from routers import weather_watch as weather_watch_router  # noqa: E402
app.include_router(weather_watch_router.router)  # Weather Alerts settings + Check Now (Weather Call, Oct 2026)
from routers import weather_call as weather_call_router  # noqa: E402
app.include_router(weather_call_router.router)  # The weather call itself: decide, acknowledge, reinstate (Oct 2026)
from routers import accounting_flux  # noqa: E402
app.include_router(accounting_flux.router)  # Accounting > Reports > Flux Analysis explanation notes (routers/accounting_flux.py)
from routers import accounting_budgets, accounting_partners, accounting_allocations  # noqa: E402
app.include_router(accounting_budgets.router)      # Accounting > Budget: the budget grid through the accounting app (Oct 2)
app.include_router(accounting_partners.router)     # Accounting > Vendors & Customers: records + change requests for approval (Oct 2)
import partner_cleanup  # noqa: E402
app.include_router(partner_cleanup.router)         # Accounting > Vendors & Customers > Clean Up (12/29/2026)
app.include_router(accounting_allocations.router)  # Accounting > Allocations: monthly payroll allocation entry from Time Clock hours (Oct 2)
from routers import accounting_loans, accounting_leasing  # noqa: E402
app.include_router(accounting_loans.router)        # Accounting > Loans & Financing: loans set up from the ledger, DSCR review (Oct 2)
app.include_router(accounting_leasing.router)      # Accounting > MRI > Leasing > Set Up From the Ledger: leases proposed from rent postings (Oct 2)
from routers import hr_checklists as hr_checklists_router  # noqa: E402
app.include_router(hr_checklists_router.router)    # People > onboarding / offboarding / leave checklists per person (hr_checklists.py)
from routers import accounting_loan_plans  # noqa: E402
app.include_router(accounting_loan_plans.router)   # Accounting > Loans: amortization schedules + rate stress scenarios per loan (Oct 6)
from routers import accounting_mre  # noqa: E402
app.include_router(accounting_mre.router)          # Accounting > Reporting > MRE: monthly recurring expenses, paid read from the ledger (Oct 6)
from routers import accounting_mre_months  # noqa: E402
app.include_router(accounting_mre_months.router)   # MRE: a note on one month, the Exceptions review, a task for it (Neil, 12/02/2026)
from routers import accounting_tax_lines  # noqa: E402
app.include_router(accounting_tax_lines.router)    # Accounting > Tax Returns: a person's own line for an account, Nexus only
from routers import pfs_access, pfs_affiliates  # noqa: E402
app.include_router(pfs_access.router)              # Accounting > PFS: one-time code per file, borrower notice, access log (Charmi, 10/04)
app.include_router(pfs_affiliates.router)          # Accounting > PFS > Affiliated Entities + co-borrower executive profile (Charmi, 10/04)
from routers import pfs_net_worth as pfs_net_worth_router  # noqa: E402 - no new table (reads pfs_statements; the family marks are a nexus_settings row)
app.include_router(pfs_net_worth_router.router)    # Accounting > PFS > Net Worth: across the statement files, only for files open in this session (Neil, 11/28/2026)
from routers import marketing_gbp  # noqa: E402
app.include_router(marketing_gbp.router)           # Marketing > Google Business Profile: listings, reviews, replies (Oct 2026)
app.include_router(marketing_gbp.public_router)    # its OAuth callback - Google redirects a browser here, no bearer token
from routers import review_bonus as review_bonus_router  # noqa: E402
app.include_router(review_bonus_router.router)     # Marketing > Review Bonus (12/02/2026)
from routers import marketing_insights as marketing_insights_router  # noqa: E402
app.include_router(marketing_insights_router.router)  # Marketing > Insights: Cubby leads and move-ins, Ads, Business Profile (12/03/2026)
from routers import marketing_leads as marketing_leads_router  # noqa: E402
app.include_router(marketing_leads_router.router)  # Marketing > Leads: Cubby's leads, read-only (12/03/2026)
from routers import property_tickets  # noqa: E402
app.include_router(property_tickets.router)        # Tickets <-> Asset Management properties: the ticket property picker (Neil, 10/05)
app.include_router(site_models_router.router)      # Site Models: to-scale 3D property models, public unit finder, owner markup pins (Neil, 10/11)
from routers import ticket_walkthroughs  # noqa: E402
app.include_router(ticket_walkthroughs.router)     # Tickets: Property Walkthrough - many tickets at one property in one submit (Neil, 10/05)
from routers import marketing_ads  # noqa: E402
app.include_router(marketing_ads.router)           # Marketing > Google Ads: spend per campaign, budgets (read-only, Oct 2026)
app.include_router(marketing_ads.public_router)    # its OAuth callback - Google redirects a browser here, no bearer token
from routers import marketing_groups  # noqa: E402
app.include_router(marketing_groups.router)        # Marketing location groups: which listings and properties each department sees (Neil, 12/04/2026)
from routers import acct_scan  # noqa: E402
app.include_router(acct_scan.router)               # Accounting: amount by entity x account x customer / vendor x month - the party-months aggregate, entity-scoped (Oct 7)
from routers import accounting_ama  # noqa: E402
app.include_router(accounting_ama.router)          # Accounting > AMA: asset management agreements, billed read from the ledger (Priyanka, Oct 7)
from routers import announcements, my_work, my_team  # noqa: E402
from routers import push as push_router  # noqa: E402  - Web Push devices (Frontline Reach, Neil 11/02/2026)
import push as _push  # noqa: E402,F401  - registers the after_insert hook that queues a push for every named bell notice
app.include_router(announcements.router)           # Dashboard > Announcements tile: company / department notices, read + acknowledge marks (Oct 7)
app.include_router(push_router.router)                   # Web Push devices: config / subscribe / unsubscribe (Frontline Reach, Neil 11/02/2026)
app.include_router(my_work.router)                 # Dashboard > My Work tile: the caller's open work by due bucket (Oct 7)
app.include_router(my_team.router)                 # Dashboard > My Team tile: direct reports today + their overdue work, supervisor+ (Oct 7)
from routers import implementation  # noqa: E402
app.include_router(implementation.router)          # Support > Implementation Guide: the shared setup checklist (Neil, 10/06)
from routers import accounting_profitability, accounting_compensation  # noqa: E402
app.include_router(accounting_profitability.router)  # Accounting > Reporting > Profitability: per-entity NOI, net income, debt service vs prior year (Charmi + Neil, 10/15)
app.include_router(accounting_compensation.router)   # Accounting > Reporting > Employee Compensation: wages and hours per employee, payroll on the ledger (Neil, 10/15)
from routers import accounting_ask  # noqa: E402
app.include_router(accounting_ask.router)            # Accounting > Reporting > AMA: Ask My Accountant - questions on ledger lines, the suspense account's lines (Neil, 10/15)
from routers import shift_ical  # noqa: E402
app.include_router(shift_ical.router)                # Shifts Phase 3a: the personal calendar subscribe feed (signed link, no login on the .ics) (Neil, 10/14)
from routers import retro_pay  # noqa: E402
app.include_router(retro_pay.router)                 # People > Time > Payroll > Retro Pay: back-dated raises owed on finalized periods, read only (Neil, 10/17)
from routers import payroll_readiness as payroll_readiness_router  # noqa: E402
app.include_router(payroll_readiness_router.router)  # People > Time > Payroll: Payroll Readiness - who is not ready, variance and anomalies for a pay period (Neil, 10/17)
from routers import approval_delegations  # noqa: E402
app.include_router(approval_delegations.router)      # Delegate My Approvals: a stand-in for a date range (Neil, 10/17)
from routers import ca_breaks as ca_breaks_router  # noqa: E402
app.include_router(ca_breaks_router.router)          # CA meal / rest premium lines + the meal waiver in Nexus Sign (Neil, 10/17)
from routers import ca_review as ca_review_router  # noqa: E402
app.include_router(ca_review_router.router)          # People > Time > Payroll: California Review - CA-rule flags for HR (Neil, 10/18)
from routers import action_counts  # noqa: E402
app.include_router(action_counts.router)             # What is waiting on me: the sidebar red dots and tab counts (Pranshu, 10/18)
from routers import changelog_extras  # noqa: E402
app.include_router(changelog_extras.router)          # What's New: following + digest, private RSS feed, screen hints, feedback, history, bulk, insights (Oct 16)
from routers import changelog_lifecycle  # noqa: E402
app.include_router(changelog_lifecycle.router)       # What's New: request statuses, known issues / rollbacks, deprecations, tours, live in production (Oct 18)
from routers import reimbursements  # noqa: E402
app.include_router(reimbursements.router)         # Workday > Reimbursements: out-of-pocket purchases - approve, then HR pays (Neil, 10/18)
from routers import ticket_saved_replies  # noqa: E402
app.include_router(ticket_saved_replies.router)   # Tickets: saved replies (canned responses) for the desk's reply composer (Oct 2026)
from routers import leave_balances as leave_balances_router  # noqa: E402
app.include_router(leave_balances_router.router)  # Paid leave balances: policies, opening import, accrual (Neil / Charmi, 10/19)
from routers import location_trail as location_trail_router  # noqa: E402
app.include_router(location_trail_router.router)  # Time Clock: Location Trail While Clocked In - web pings + manager map (Neil, 10/20)
from routers import ops_revenue as ops_revenue_router  # noqa: E402
app.include_router(ops_revenue_router.router)     # Operations > Revenue Management: rent changes for existing tenants (Neil, 10/20)
from routers import ops_portfolio as ops_portfolio_router  # noqa: E402
app.include_router(ops_portfolio_router.router)   # Operations > Portfolio: a Daily Flash for any set of properties (Neil, 10/20)
from routers import third_party as third_party_router  # noqa: E402 - also registers third_party_models before create_all
app.include_router(third_party_router.router)     # Operations: CubeSmart-managed stores - SRE / Daily Flash / rent roll upload, nightly fetch OFF (Neil, 10/20)
from routers import ticket_property as ticket_property_router  # noqa: E402
app.include_router(ticket_property_router.router)  # Tickets <-> properties: rules, suggest, units, Suggest Property Links (Neil, Ops 10/20)
from routers import facility_maintenance_map  # noqa: E402
app.include_router(facility_maintenance_map.router)  # Operations: open tickets + maintenance per Cubby unit, for the map layer (Neil, Ops 10/20)
from routers import ops_reports as ops_reports_router  # noqa: E402
app.include_router(ops_reports_router.router)     # Operations > Reports: Cubby's reports interactive + Report Builder (Neil, 10/20)
from routers import ops_tenants as ops_tenants_router  # noqa: E402
app.include_router(ops_tenants_router.router)     # Operations > Tenants: read-only tenant directory + record, facility / tenant-details access rules (Neil, 11/17)
from routers import unit_map as unit_map_router  # noqa: E402
app.include_router(unit_map_router.ops_router)     # Operations > Site Map: site model + layers per facility (Neil, 10/20)
app.include_router(unit_map_router.public_router)  # Customer unit map /find/<token>: one unit, the route, no login (Neil, 10/20)
from routers import ticket_map_spots  # noqa: E402
app.include_router(ticket_map_spots.router)  # Mark an Issue on the Map: ticket spots on the site map (Charmi, 10/20)
from routers import ticket_reports as ticket_reports_router  # noqa: E402
app.include_router(ticket_reports_router.router)   # Tickets > Reports: the server-side report, its CSV and the weekly email opt-out (Oct 2026)
from routers import ticket_items as ticket_items_router  # noqa: E402
app.include_router(ticket_items_router.router)     # Tickets <-> equipment (items): picker, links, Other Tickets for This Item, by-item (Oct 2026)
from routers import ticket_ai as ticket_ai_router  # noqa: E402
app.include_router(ticket_ai_router.router)        # Tickets: AI Summary + Suggested Help Topic, and the desk's AI switch (Oct 2026)
from routers import ops_insights as ops_insights_router  # noqa: E402
app.include_router(ops_insights_router.router)     # Operations > Pricing Insights: ranked insights from Cubby's pricing + the market (Visesh, 10/20)
from routers import audit_events as audit_events_router  # noqa: E402
app.include_router(audit_events_router.router)     # Unified Audit Log: one feed, modules, before/after, record history (Oct 20 2026)
from routers import hr_intacct_codes as hr_intacct_codes_router  # noqa: E402
app.include_router(hr_intacct_codes_router.router)  # People > Sync Employee Codes From Intacct (Charmi, Oct 21 2026)
from routers import ops_budget as ops_budget_router  # noqa: E402 - also registers ops_budget_models before create_all
app.include_router(ops_budget_router.router)       # Operations > Ops Budget: results vs budget and last year, per site (Oct 21 2026)
from routers import ops_settings as ops_settings_router  # noqa: E402
app.include_router(ops_settings_router.router)     # Operations settings: the Push to Cubby switch, OFF by default (Visesh, Oct 21 2026)
from routers import cubby_tasks as cubby_tasks_router  # noqa: E402
app.include_router(cubby_tasks_router.router)      # Cubby tasks <-> Nexus Tasks: switches, facility -> project map (Neil, Oct 30 2026)
from routers import ops_cma as ops_cma_router  # noqa: E402
app.include_router(ops_cma_router.router)          # Operations > Rate Management CMA: comp set, surveys, history, review & push (Miranda, Oct 21 2026)
from routers import ops_pricing_review as ops_pricing_review_router  # noqa: E402
app.include_router(ops_pricing_review_router.router)  # Operations > Pricing Review, read-only; 404 until its switch is on (Neil, 11/29/2026)
from routers import ops_customer_map as ops_customer_map_router  # noqa: E402
app.include_router(ops_customer_map_router.router)  # Operations > Customer Map: current customers around each facility, with rings (Neil, Oct 21 2026)
from routers import contractor_invoices as contractor_invoices_router  # noqa: E402
app.include_router(contractor_invoices_router.router)  # Contractor invoices: drafted at Time Sheet finalize, HR approves and sends the PDF (Pranshu + Neil, Oct 21 2026)
from routers import task_labels as task_labels_router  # noqa: E402
app.include_router(task_labels_router.router)      # Tasks: label colors, labels in use, Manage > Labels (Neil, Oct 22 2026)
from routers import meeting_files as meeting_files_router  # noqa: E402
app.include_router(meeting_files_router.router)    # Meeting files: Teams transcript/recording of a meeting you were in, whoever recorded it - for Nexus Bots (Visesh, Oct 24 2026)
from routers import accounting_ask_review  # noqa: E402
app.include_router(accounting_ask_review.router)   # Accounting > AMA: the other side of each line, Notes, GL reclass approved and pushed by a bookkeeper (Charmi, CR-13, Oct 23 2026)
from routers import accounting_manual_je  # noqa: E402
app.include_router(accounting_manual_je.router)    # Accounting > Audit & Insights > Manual Journal Entries: who keyed each entry, read from Intacct (Neil + Charmi, CR-10, Oct 23 2026)
from routers import dev_notes as dev_notes_router  # noqa: E402 - new tables: create_all + _enable_rls_everywhere, no ALTER lines
app.include_router(dev_notes_router.router)  # Build Mode: pins, markup, sessions, Build Tokens, the CLI loop (Neil, Oct 24 2026)
from routers import build_mode_connector as build_mode_connector_router  # noqa: E402 - no tables
app.include_router(build_mode_connector_router.router)  # the Nexus connector for Claude: Build Mode pins only, off until NEXUS_BUILD_CONNECTOR=true (Neil, 11/12/2026)
from routers import accounting_liability_recon  # noqa: E402
app.include_router(accounting_liability_recon.router)  # Accounting > Close > Account Reconciliations: mortgages, loans and credit lines reconciled in Nexus only (Charmi + Neil, 10/27 item 09)
from routers import hr_custom_fields as hr_custom_fields_router  # noqa: E402 - new table: create_all + explicit RLS line above
app.include_router(hr_custom_fields_router.router)     # People > More Details: HR-defined custom fields on employee records (Neil, Oct 27 2026)
app.include_router(hr_custom_fields_router.my_router)  # My HR > More Details: the fields an employee may see or edit
from routers import hr_analytics as hr_analytics_router  # noqa: E402
app.include_router(hr_analytics_router.router)  # People > Analytics: headcount, attrition, tenure, absence, leave liability (Neil, Oct 27 2026)
from routers import approvals as approvals_router  # noqa: E402
app.include_router(approvals_router.router)        # Approvals: everything waiting on my decision, across modules (Neil, Oct 27 2026)
from routers import hr_letters as hr_letters_router  # noqa: E402 - new table hr_letter_requests: create_all + RLS line above
app.include_router(hr_letters_router.router)  # HR letters employees request from My HR; HR issues them through Nexus Sign (Neil, Oct 27 2026)
from routers import hiring as hiring_router  # noqa: E402
app.include_router(hiring_router.router)  # Hiring: headcount requests and job openings (Neil, Oct 27 2026)
from routers import careers as careers_router  # noqa: E402
app.include_router(careers_router.router)  # Public careers page + apply form, no login (Neil, Oct 27 2026)
from routers import ask_hr as ask_hr_router  # noqa: E402
app.include_router(ask_hr_router.router)  # Ask HR runs through Tickets: the confidential HR desk, Earlier Requests, the move (Neil, Oct 27 2026)
from routers import hr_probation as hr_probation_router  # noqa: E402
app.include_router(hr_probation_router.router)  # People > a person's probation: length, reminder, Confirm / Extend / End, the letter (Neil, Oct 27 2026)
from routers import salary_advances as salary_advances_router  # noqa: E402 - new tables: create_all + explicit RLS lines
app.include_router(salary_advances_router.router)  # Workday > Salary Advance: request (manager tier and up), HR decides, pays out, repaid from pay (Neil, Oct 27 2026)
from routers import exit_statements as exit_statements_router  # noqa: E402 - new table: create_all + explicit RLS line
app.include_router(exit_statements_router.router)  # People > Exits: exits in progress and the final settlement statement for payroll (Neil, Oct 27 2026)
from routers import performance as performance_router  # noqa: E402 - new tables: create_all + explicit RLS lines, no ALTER columns
app.include_router(performance_router.router)  # Performance: goals and 1:1s - Workday > Performance, People > Performance (Neil, Oct 27 2026)
from routers import perf_reviews as perf_reviews_router  # noqa: E402 - new tables: create_all + explicit RLS lines, no ALTER columns
app.include_router(perf_reviews_router.router)  # Performance: review cycles - People > Performance, Workday > Performance (Neil, Oct 27 2026)
from routers import perf_feedback as perf_feedback_router  # noqa: E402 - new tables: create_all + explicit RLS lines
app.include_router(perf_feedback_router.router)  # Performance: peer feedback, kudos, improvement plans (Neil, Oct 29 2026)
from routers import perf_scorecards as perf_scorecards_router  # noqa: E402 - new tables: create_all + _enable_rls_everywhere
from routers import perf_bonus as perf_bonus_router  # noqa: E402 - bonus plans per role + runs; new tables: create_all + _enable_rls_everywhere
app.include_router(perf_scorecards_router.router)  # Performance: KPI scorecards per department - Settings > Performance (Charmi, 10/30/2026)
app.include_router(perf_bonus_router.router)  # Performance: bonus plans per role and the bonus run (Pranshu, 10/30/2026)
from routers import extra_time as extra_time_router  # noqa: E402
app.include_router(extra_time_router.router)  # India Contractor Extra Time claims: file, approve, decline (Neil, Oct 27 2026, docs/India-Contractor-Pay.md)
from routers import import_hub as import_hub_router  # noqa: E402 - also registers import_hub_models before create_all
app.include_router(import_hub_router.router)  # Accounting > Tools > Import Hub: bank statement rules, shared by the team (Charmi, 10/27 call item 01)
from routers import workflows as workflows_router  # noqa: E402 - eight new tables: create_all + explicit RLS lines above
app.include_router(workflows_router.router)  # Workflows: when X happens, do Y across modules - catalog, builder, runs, approvals, settings (Neil, Oct 28 2026)
from routers import help_center as help_center_router  # noqa: E402 - new table help_feedback: create_all + explicit RLS line
app.include_router(help_center_router.router)  # Help Center: Ask Nexus (docs only), failed searches, Was This Helpful?, Known Issues (Oct 2026)
from routers import kb_reminder_settings  # noqa: E402
app.include_router(kb_reminder_settings.router)  # Training Reminders switches - Settings > Emails & Reminders (Sagar, Oct 28 2026)
from routers import notes as notes_router  # noqa: E402 - two new tables: create_all + explicit RLS lines
app.include_router(notes_router.router)  # Notes: the scratchpad that follows you - Dashboard > Notes, Quick Note, the Notes widget (Neil, Oct 29 2026)
from routers import forms as forms_router  # noqa: E402 - doc_form_entries: create_all + the explicit RLS line above
app.include_router(forms_router.router)  # Forms & Checklists: fill a form on the phone, entries, review, PDF, CSV (Neil, 11/02/2026)
from routers import me_sessions as me_sessions_router  # noqa: E402 - nexus_sign_ins: create_all + explicit RLS line
app.include_router(me_sessions_router.router)  # My Profile > Security: where you are signed in, sign out other devices, recent sign-ins (Neil, 11/02/2026)
from routers import screen_lock as screen_lock_router  # noqa: E402 - nexus_screen_pins: create_all + explicit RLS line
app.include_router(screen_lock_router.router)  # the lock on a shared computer, and its PIN (Neil, 01/01/2027)
from routers import pdf_tools as pdf_tools_router  # noqa: E402 - writes audit_logs rows only, no new table
app.include_router(pdf_tools_router.router)  # PDF Tools: who did what - one Audit Log row per action, never the file (Neil, 11/02/2026)
from routers import privacy_notice as privacy_notice_router  # noqa: E402 - reads only, no new table
app.include_router(privacy_notice_router.router)  # Privacy Policy built from privacy_inventory.py: public /policy/privacy-notice + signed-in /me (legal compliance pass, 11/02/2026)
from routers import construction_jobs as construction_jobs_router  # noqa: E402 - construction_job_links: create_all + explicit RLS line
app.include_router(construction_jobs_router.router)  # Construction: the Job, connected - schedule and punch (Tasks), Start Job (Tickets), crew and hours, forms, equipment, property, search (Neil, 11/03/2026)
from routers import maintenance as maintenance_router  # noqa: E402
app.include_router(maintenance_router.router)  # Maintenance in the field: overdue per site, Scan to Request, My Work (Construction plan phase 5, 11/03/2026)
from routers import construction_money as construction_money_router  # noqa: E402 - no new table (columns on construction_projects / requisitions / expense_reimbursements)
app.include_router(construction_money_router.router)  # Construction: a job's Money - budget, requested, actual from the books by Project-Job, changes, forecast; job tags on requests (Neil, 11/03/2026)
from routers import construction_field as construction_field_router  # noqa: E402 - photo pairs / punch meta: create_all + explicit RLS lines
app.include_router(construction_field_router.router)  # Construction: the self-drafting daily log, the photo timeline, before and after, Mark Up, the photo report (Neil, 11/03/2026, phase 3)
from routers import construction_handover as construction_handover_router  # noqa: E402 - field tickets / change orders / closeout records: create_all + explicit RLS lines
app.include_router(construction_handover_router.router)  # Construction: field tickets, change orders through Nexus Sign, closeout to Asset Management and Items (Neil, 11/03/2026, phase 3)
from routers import construction_subs as construction_subs_router  # noqa: E402 - vendor_compliance: create_all + explicit RLS line
app.include_router(construction_subs_router.router)  # Construction: subs on a job (Intacct vendors through Accounting) and their papers (Round Two item 7, 11/05/2026)
from routers import construction_drawings as construction_drawings_router  # noqa: E402 - construction_drawings: create_all + explicit RLS line
app.include_router(construction_drawings_router.router)  # Construction: the drawing register, current set and superseded revisions (Round Two item 9, 11/06/2026)
from routers import construction_outside as construction_outside_router  # noqa: E402 - construction_outside_links: create_all + explicit RLS line
app.include_router(construction_outside_router.router)  # Construction: outside links - send, list, revoke (Round Three item 4, 11/11/2026)
from routers import construction_budget as construction_budget_router  # noqa: E402 - construction_budget_lines: create_all + explicit RLS line
app.include_router(construction_budget_router.router)  # Construction: a job's budget line by line, kept beside Committed and Actual (Neil, 11/28/2026)
from routers import construction_draws as construction_draws_router  # noqa: E402 - construction_draws: create_all + explicit RLS line
app.include_router(construction_draws_router.router)  # Construction: draws on a job's budget lines, proposed from the books (Neil, 11/28/2026)
app.include_router(construction_outside_router.public_router)  # Construction: an outside link's page - one RFI or one sub's punch list, no login (11/11/2026)
from routers import notes_diagram as notes_diagram_router  # noqa: E402 - one nexus_settings row, no new table
app.include_router(notes_diagram_router.router)  # Notes boards: Diagram From a Sentence - OFF unless AI is on for Nexus AND a Super Administrator turns it on (Neil, 11/08/2026)
from routers import investor_books as investor_books_router  # noqa: E402 - no new table (columns on ir_funds / ir_investors)
app.include_router(investor_books_router.router)  # Investor Relations live from Intacct: deal = entity, investor = partner equity accounts (Neil, 11/11/2026)
from routers import meetings as meetings_router  # noqa: E402
app.include_router(meetings_router.router)  # Meeting Notes: a Notes note for a Teams meeting - transcript and recording stay in Teams, linked (Neil, 11/12/2026)
from routers import build_preview_auth  # noqa: E402
app.include_router(build_preview_auth.router)  # Build Mode hosted previews: a preview borrows the dev site's sign-in (build_preview.py, 11/13/2026)
from routers import accounting_entities as accounting_entities_router  # noqa: E402 - legal_entities / legal_entity_owners: create_all + explicit RLS lines
app.include_router(accounting_entities_router.router)  # Accounting > Entities: each entity's legal record, live books and ownership (Neil, 11/17/2026)
app.include_router(accounting_entities_router.ir_router)  # Investor Relations: a deal's Legal line and an investor that is one of our entities (11/17/2026)
from routers import nexus_mcp as nexus_mcp_router  # noqa: E402 - new table nexus_mcp_tokens: create_all + _enable_rls_everywhere
app.include_router(nexus_mcp_router.router)  # Nexus MCP: a person's own AI assistant reads Nexus as them; read only, off until NEXUS_MCP=true (11/30/2026)
from routers import nexus_mcp_oauth as nexus_mcp_oauth_router  # noqa: E402 - new table nexus_mcp_grants: create_all + _enable_rls_everywhere
app.include_router(nexus_mcp_oauth_router.router)  # Nexus MCP sign-in: Claude's connector list connects by OAuth, no token to copy (12/07/2026)
from routers import hr_handbook as hr_handbook_router  # noqa: E402 - no new table: one nexus_settings row
app.include_router(hr_handbook_router.router)  # Settings > Hiring & Onboarding > Employee Handbook: the link California employees open from My Documents (Neil, 12/02/2026)
from routers import place_connections as place_connections_router  # noqa: E402 - no new table: connections live on the property's own row
app.include_router(place_connections_router.router)  # Settings > Companies > Property Connections: which property each Cubby facility, work site and deal is (Neil, 12/05/2026, One Place)
app.include_router(place_connections_router.place_router)  # GET /property-assets/{id}/place: the property page's place lines (One Place, merge 2)
app.include_router(place_connections_router.ops_place_router)  # GET /facility-ops/places: a facility's way out of Operations (One Place, merge 3)
from routers import records as records_router  # noqa: E402 - no table: reads over record_kinds.py
app.include_router(records_router.router)  # GET /records/search, /records/resolve: the one list of record kinds (Neil, 12/05/2026, One Record Reference)
from routers import vendor_book as vendor_book_router  # noqa: E402 - no table: Intacct's vendors for the pickers
app.include_router(vendor_book_router.router)  # GET /vendor-book/find, /papers, /{id}/work: one vendor picker for tickets, properties and purchase requests (Neil, 12/05/2026, One Vendor)
from routers import person_holds as person_holds_router  # noqa: E402 - no table: reads over person_holds.py
app.include_router(person_holds_router.router)  # GET /person-holds/{id}, /me, /away: one list of what a person holds (Neil, 12/05/2026, One Person)
from routers import hr_handover as hr_handover_router  # noqa: E402 - no new table: one nexus_settings row
app.include_router(hr_handover_router.router)  # Settings > Hiring & Onboarding > Offboarding Handover: the backstop for a leaver's work is a setting, not an address in the code (12/05/2026)
from routers import hr_incidents as hr_incidents_router  # noqa: E402
app.include_router(hr_incidents_router.router)  # /hr-incidents: Corrective Action - incident reports, HR review, the notice (Neil, 12/07/2026)

from routers import nexus_map as nexus_map_router  # noqa: E402 - no table: GitHub and a file the deploy wrote
app.include_router(nexus_map_router.router)  # GET /nexus-map/pulls, /detail: open pull requests on the map, Under the Hood for IT (Neil, 12/09/2026)
from routers import underwriting as underwriting_router  # noqa: E402
app.include_router(underwriting_router.router)  # /underwriting: deal analysis, phase planning, the Library (Neil, 12/08/2026)
from routers import underwriting_packages as underwriting_packages_router  # noqa: E402
app.include_router(underwriting_packages_router.router)  # /underwriting/packages: packages received and what was read out of them (Neil, 12/09/2026)
from routers import underwriting_own as underwriting_own_router  # noqa: E402
app.include_router(underwriting_own_router.router)  # /underwriting/ops/own: start a deal from one of our own facilities - Operations' unit mix as a draft reading (12/09/2026)
from routers import underwriting_books as underwriting_books_router  # noqa: E402
app.include_router(underwriting_books_router.router)  # /underwriting/deals/{id}/books: twelve months from our own books as a draft reading - Accounting grant and entity access (Neil, 12/09/2026)
from routers import status as status_router  # noqa: E402 - new tables status_incidents, status_me_too: create_all + the RLS sweep
app.include_router(status_router.router)  # /status: Nexus Status - incidents, planned windows, Me Too (Neil, 12/10/2026)
from routers import dev_guard as dev_guard_router  # noqa: E402
app.include_router(dev_guard_router.router)  # /dev-guard: Dev Testers and the Would Have Sent list (Neil, 12/18/2026)
from routers import ir_underwriting as ir_underwriting_router  # noqa: E402 - no new table (columns on ir_funds)
app.include_router(ir_underwriting_router.router)  # /investor-relations/underwriting: Start the Raise from an Underwriting deal under contract (Neil, 12/10/2026)
from routers import builders as builders_router  # noqa: E402 - no table: a file the deploy wrote
app.include_router(builders_router.router)  # GET /whats-new/builders: who built Nexus, Administrators only (Neil, 12/16/2026)
from routers import markets as markets_router  # noqa: E402 - no table: public rates, read and kept in memory
app.include_router(markets_router.router)  # GET /markets: today's US rates and the stock indexes, everyone signed in (Neil, 12/21/2026)
from routers import release_readiness as release_router  # noqa: E402 - no table: reads GitHub, writes nothing
app.include_router(release_router.router)  # GET /whats-new/release: is dev ready for production, Super Administrators only (Neil, 12/21/2026)
from routers import accounting_reclassify  # noqa: E402
app.include_router(accounting_reclassify.router)  # Accounting > Trackers > Reclassify Transactions: many lines to a new account at once, through AMA's push (Neil, 12/18/2026)
from routers import hire_documents as hire_documents_router  # noqa: E402 - new table hr_hire_files: create_all + RLS line above
app.include_router(hire_documents_router.router)  # Documents We Need From Them: the list per country, a hire's uploads, Edit My Details (12/22/2026)
from routers import accounting_tax_returns  # noqa: E402
app.include_router(accounting_tax_returns.router)  # Accounting > Tax Returns: what each company files, the CPA's numbers, notes and estimates (Neil, 12/22/2026)
from routers import accounting_entry_edit  # noqa: E402 - new tables accounting_entry_drafts / _versions: create_all + RLS lines above
app.include_router(accounting_entry_edit.router)  # Accounting > a journal entry > Edit Entry: the whole entry changed, in balance, posted to Intacct and read back (Neil, 12/23/2026)
