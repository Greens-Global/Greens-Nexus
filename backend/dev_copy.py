"""The weekly copy of production into dev (Neil, call of 12/18/2026: "syncing
prod to dev weekly"; plan https://claude.ai/artifact/PLVN511e18kSZ8v9QXxQsQ,
step 4). Run by .github/workflows/dev-copy.yml every Sunday night, Pacific.

    python dev_copy.py              # dry run: what would be copied, left out, kept
    python dev_copy.py --apply      # do it

Reads NEXUS_COPY_FROM (production) and NEXUS_COPY_TO (dev) - Postgres URLs,
GitHub secrets, never in code.

Rails, each one a refusal before anything is written:
  - production is opened READ ONLY (default_transaction_read_only);
  - the target must carry the nexus_settings row `dev.database` = "yes" and the
    source must not (set once on dev by hand: production can never be a target);
  - the two must be different databases.

What it does, in ONE transaction on dev (anything fails = dev is untouched):
  - every table both databases have is emptied and filled from production,
    the columns both have;
  - LEFT EMPTY on dev (never copied): Act As and step-up sessions, codes, passkeys and
    tokens; everything waiting to be sent (emails, bells' pushes, Teams posts);
    phone push sign-ups; and the records Neil kept out (12/21/2026):
    Personal Financial Statements, Passwords, Corrective Action - and the
    federal tax forms' envelopes and Ask HR tickets as ROWS (below);
  - LEFT OUT row by row: an Ask HR ticket (`confidential_desk` set) and every
    row that points at one (comments, activity, links, its bells), and a
    Nexus Sign envelope that carries a federal form (W-4, I-9, Direct
    Deposit) with every row of it;
  - every value encrypted with the server's key (`enc:` or a Fernet token) is
    blanked: dev never holds one, whatever key dev is set up with;
  - DEV KEEPS ITS OWN: its Would Have Sent list, its sign-in sessions (dev's
    tokens are in dev's key - nobody is signed out on Sunday), the settings in
    KEEP_SETTINGS (the Automations off list, Dev Testers, the dev marker) and
    its Dev Access list (Sagar, 12/22/2026): every dev group that grants
    `dev-access` comes back as it was, and no production group grants it;
  - `dev.copied_at` is stamped (the "You Are in Dev" bar shows it), counters
    are moved past the copied ids, and row security is turned on for every
    table (the same sweep the API runs at startup).

Files and photos are not copied (Neil, 12/21/2026): their links point at
production's storage, which dev cannot open, so a picture shows as missing.
"""
from __future__ import annotations

import argparse
import os
import sys
import tempfile
from datetime import datetime, timezone
from urllib.parse import urlsplit

import psycopg2
from psycopg2 import sql

MARKER = "dev.database"
COPIED = "dev.copied_at"
KEEP_SETTINGS = ("automations.off", "dev.testers", MARKER)
KEEP_TABLES = {"dev_guard_skips", "server_sessions"}
DEV_ACCESS = "dev-access"

# Left empty on dev: never copied.
EMPTY = {
    # sign-in, codes, passkeys, tokens
    "act_as_sessions", "stepup_sessions", "live_view_sessions", "track_sessions",
    "external_login_codes", "hr_sign_otp_challenges", "egnyte_user_tokens", "egnyte_oauth_states",
    "asana_user_tokens", "asana_oauth_states", "marketing_integration_tokens", "dev_note_tokens",
    "nexus_mcp_tokens", "nexus_mcp_grants", "teams_subscriptions", "vault_gate_passkeys", "nexus_screen_pins",
    # waiting to be sent
    "task_email_queue", "nexus_push_outbox", "nexus_push_subscriptions", "nexus_apns_devices",
    "ticket_teams_message",
    "nexus_idempotency_keys",
    # Passwords (every vault table)
    "vault_credentials", "vault_personal_credentials", "vault_share_requests", "vault_access_grants",
    "vault_access_logs", "vault_otp_challenges", "vault_otp_sessions", "vault_personal_auth",
    "vault_personal_unlock_sessions", "vault_credential_audiences", "vault_external_shares",
    # Personal Financial Statements
    "pfs_profiles", "pfs_lines", "pfs_statements", "pfs_affiliates", "pfs_profile_extras",
    "pfs_access_challenges", "pfs_access_log",
    # Corrective Action
    "hr_incidents", "hr_incident_items", "hr_incident_evidence", "hr_incident_reviews", "hr_incident_events",
}
EMPTY_PREFIXES = ("vault_", "pfs_", "hr_incident")

FEDERAL = r'"formKind"\s*:\s*"(w4|i9|direct_deposit)"'
TICKET_COLUMNS = ("ticket_id", "parent_ticket_id", "source_ticket_id", "task_id", "linked_ticket_id")


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _connect(url: str, read_only: bool):
    opts = "-c default_transaction_read_only=on -c statement_timeout=0" if read_only else "-c statement_timeout=0"
    return psycopg2.connect(url, options=opts)


def _setting(cur, key: str) -> str | None:
    cur.execute("SELECT to_regclass('public.nexus_settings')")
    if cur.fetchone()[0] is None:
        return None
    cur.execute("SELECT value FROM nexus_settings WHERE key = %s", (key,))
    row = cur.fetchone()
    return row[0] if row else None


def _tables(cur) -> dict[str, list[tuple[str, str]]]:
    """{table: [(column, data type)]} for the base tables in public."""
    cur.execute("""SELECT c.table_name, c.column_name, c.data_type
                   FROM information_schema.columns c
                   JOIN information_schema.tables t
                     ON t.table_schema = c.table_schema AND t.table_name = c.table_name
                   WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE'
                   ORDER BY c.table_name, c.ordinal_position""")
    out: dict[str, list] = {}
    for table, col, typ in cur.fetchall():
        out.setdefault(table, []).append((col, typ))
    return out


def check_rails(src_url: str, dst_url: str, src_cur, dst_cur) -> None:
    a, b = urlsplit(src_url), urlsplit(dst_url)
    if (a.hostname, a.port, a.path) == (b.hostname, b.port, b.path):
        raise SystemExit("Refused: the source and the target are the same database.")
    if (_setting(dst_cur, MARKER) or "").strip().lower() != "yes":
        raise SystemExit(f"Refused: the target has no nexus_settings row {MARKER} = 'yes' - it is not the dev database.")
    if (_setting(src_cur, MARKER) or "").strip().lower() == "yes":
        raise SystemExit(f"Refused: the source carries {MARKER} - it is a dev database, not production.")


def is_empty_table(table: str) -> bool:
    return table in EMPTY or table.startswith(EMPTY_PREFIXES)


def _blanked(col: str, typ: str) -> sql.Composable:
    """A text column's value, with anything encrypted by the server's key blanked."""
    ident = sql.Identifier(col)
    if typ in ("text", "character varying"):
        return sql.SQL("CASE WHEN {c} LIKE 'enc:%%' OR {c} LIKE 'gAAAAA%%' THEN '' ELSE {c} END").format(c=ident)
    return ident


def _grants_dev(modules: str) -> bool:
    return any(p.strip().partition(":")[0] == DEV_ACCESS for p in (modules or "").split(","))


def _without_dev(modules: str) -> str:
    return ",".join(p.strip() for p in (modules or "").split(",") if p.strip() and p.strip().partition(":")[0] != DEV_ACCESS)


def _rows(cur, q: str, params=None) -> tuple[list[str], list[tuple]]:
    cur.execute(q, params)
    return [d[0] for d in cur.description], cur.fetchall()


def _insert(cur, table: str, cols: list[str], rows: list[tuple]) -> None:
    for row in rows:
        cur.execute(sql.SQL("INSERT INTO {t} ({c}) VALUES ({v})").format(
            t=sql.Identifier(table), c=sql.SQL(", ").join(sql.Identifier(c) for c in cols),
            v=sql.SQL(", ").join(sql.Placeholder() * len(cols))), row)


def _has(cur, table: str) -> bool:
    cur.execute("SELECT to_regclass(%s)", (f"public.{table}",))
    return cur.fetchone()[0] is not None


def keep_dev_access(cur) -> tuple | None:
    """Dev's own Dev Access groups and their members, read before the copy."""
    if not (_has(cur, "nexus_groups") and _has(cur, "nexus_group_members")):
        return None
    gcols, groups = _rows(cur, "SELECT * FROM nexus_groups")
    i = gcols.index("allowed_modules")
    groups = [g for g in groups if _grants_dev(g[i])]
    ids = [g[gcols.index("id")] for g in groups]
    mcols, members = _rows(cur, "SELECT * FROM nexus_group_members WHERE group_id = ANY(%s)", (ids,))
    return gcols, groups, mcols, members


def restore_dev_access(cur, kept) -> None:
    """No copied group grants Dev Access; dev's own groups come back as they were."""
    if kept is None:
        return
    gcols, groups, mcols, members = kept
    cur.execute("SELECT id, allowed_modules FROM nexus_groups WHERE allowed_modules LIKE %s", (f"%{DEV_ACCESS}%",))
    for gid, modules in cur.fetchall():
        if not _grants_dev(modules):
            continue
        rest = _without_dev(modules)
        if rest:
            cur.execute("UPDATE nexus_groups SET allowed_modules = %s WHERE id = %s", (rest, gid))
        else:
            cur.execute("DELETE FROM nexus_group_members WHERE group_id = %s", (gid,))
            cur.execute("DELETE FROM nexus_groups WHERE id = %s", (gid,))
    ids = [g[gcols.index("id")] for g in groups]
    cur.execute("DELETE FROM nexus_group_members WHERE group_id = ANY(%s)", (ids,))
    cur.execute("DELETE FROM nexus_groups WHERE id = ANY(%s)", (ids,))
    _insert(cur, "nexus_groups", gcols, groups)
    _insert(cur, "nexus_group_members", mcols, members)


def row_filter(table: str, cols: set[str], confidential: list[str], federal: list[str]) -> sql.Composable | None:
    conds: list[sql.Composable] = []
    if table == "task_tickets":
        conds.append(sql.SQL("coalesce(confidential_desk, '') = ''"))
    if confidential:
        for c in TICKET_COLUMNS:
            if c in cols:
                conds.append(sql.SQL("({c} IS NULL OR NOT ({c} = ANY({ids})))").format(
                    c=sql.Identifier(c), ids=sql.Literal(confidential)))
        if table == "nexus_notifications" and "ref_id" in cols:
            conds.append(sql.SQL("(ref_id IS NULL OR NOT (ref_id = ANY({ids})))").format(ids=sql.Literal(confidential)))
    if federal and table.startswith("hr_sign_"):
        key = "id" if table == "hr_sign_requests" else ("request_id" if "request_id" in cols else None)
        if key:
            conds.append(sql.SQL("NOT ({k} = ANY({ids}))").format(k=sql.Identifier(key), ids=sql.Literal(federal)))
    if not conds:
        return None
    return sql.SQL(" AND ").join(conds)


def plan(src_cur, dst_cur):
    src, dst = _tables(src_cur), _tables(dst_cur)
    src_cur.execute("SELECT id FROM task_tickets WHERE coalesce(confidential_desk, '') <> ''")
    confidential = [r[0] for r in src_cur.fetchall()]
    federal: list[str] = []
    if "hr_sign_requests" in src:
        src_cur.execute("SELECT id FROM hr_sign_requests WHERE coalesce(documents::text, '') ~ %s "
                        "OR coalesce(fields::text, '') ~ %s", (FEDERAL, FEDERAL))
        federal = [r[0] for r in src_cur.fetchall()]
    steps = []
    for table in sorted(dst):
        if table in KEEP_TABLES:
            steps.append((table, "keep", None, None))
        elif table not in src:
            steps.append((table, "dev only", None, None))
        elif is_empty_table(table):
            steps.append((table, "empty", None, None))
        else:
            src_types = dict(src[table])
            cols = [(c, src_types[c]) for c, _ in dst[table] if c in src_types]
            steps.append((table, "copy", cols, row_filter(table, {c for c, _ in cols}, confidential, federal)))
    return steps, confidential, federal


def _count(cur, table: str, where) -> int:
    q = sql.SQL("SELECT count(*) FROM {t}").format(t=sql.Identifier(table))
    if where is not None:
        q = q + sql.SQL(" WHERE ") + where
    cur.execute(q)
    return cur.fetchone()[0]


def dry_run(src_cur, dst_cur, steps, confidential, federal) -> None:
    print(f"Ask HR tickets left out: {len(confidential)}. Federal form envelopes left out: {len(federal)}.")
    for table, action, cols, where in steps:
        if action == "copy":
            n = _count(src_cur, table, where)
            left = _count(src_cur, table, None) - n if where is not None else 0
            print(f"copy   {table}: {n} rows" + (f" ({left} left out)" if left else ""))
        else:
            print(f"{action:<6} {table}")


def apply(src, dst, steps) -> None:
    sc, dc = src.cursor(), dst.cursor()
    dc.execute("SELECT key, value, updated_by, updated_at FROM nexus_settings WHERE key = ANY(%s)", (list(KEEP_SETTINGS),))
    kept = dc.fetchall()
    dev_access = keep_dev_access(dc)
    try:
        dc.execute("SET LOCAL session_replication_role = replica")   # no triggers or key checks while loading
    except psycopg2.Error:
        dst.rollback()
        dc = dst.cursor()
        print("note: could not switch off triggers for the load; loading with them on")
    wipe = [t for t, action, _, _ in steps if action in ("copy", "empty")]
    if wipe:
        dc.execute(sql.SQL("TRUNCATE {} RESTART IDENTITY").format(
            sql.SQL(", ").join(sql.Identifier(t) for t in wipe)))
    for table, action, cols, where in steps:
        if action != "copy" or not cols:
            continue
        select = sql.SQL("SELECT {cols} FROM {t}").format(
            cols=sql.SQL(", ").join(_blanked(c, typ) for c, typ in cols), t=sql.Identifier(table))
        if where is not None:
            select = select + sql.SQL(" WHERE ") + where
        with tempfile.SpooledTemporaryFile(max_size=64 * 1024 * 1024, mode="w+b") as buf:
            sc.copy_expert(sql.SQL("COPY ({}) TO STDOUT").format(select).as_string(src), buf)
            buf.seek(0)
            dc.copy_expert(sql.SQL("COPY {t} ({cols}) FROM STDIN").format(
                t=sql.Identifier(table), cols=sql.SQL(", ").join(sql.Identifier(c) for c, _ in cols)).as_string(dst), buf)
        print(f"copied {table}")
    restore_dev_access(dc, dev_access)
    for key, value, by, at in kept:
        dc.execute("INSERT INTO nexus_settings (key, value, updated_by, updated_at) VALUES (%s, %s, %s, %s) "
                   "ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, "
                   "updated_at = EXCLUDED.updated_at", (key, value, by, at))
    dc.execute("INSERT INTO nexus_settings (key, value, updated_by, updated_at) VALUES (%s, %s, 'dev_copy', %s) "
               "ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = 'dev_copy', updated_at = EXCLUDED.updated_at",
               (COPIED, _now(), _now()))
    # Counters past the copied ids.
    dc.execute("""SELECT c.relname, a.attname, pg_get_serial_sequence(quote_ident(c.relname), a.attname)
                  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                  JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
                  WHERE n.nspname = 'public' AND c.relkind = 'r'
                    AND pg_get_serial_sequence(quote_ident(c.relname), a.attname) IS NOT NULL""")
    for table, col, seq in dc.fetchall():
        dc.execute(sql.SQL("SELECT setval(%s, coalesce((SELECT max({c}) FROM {t}), 0) + 1, false)").format(
            c=sql.Identifier(col), t=sql.Identifier(table)), (seq,))
    # Row security on every table (the API's startup sweep, main._enable_rls_everywhere).
    dc.execute("""SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                  WHERE n.nspname = 'public' AND c.relkind = 'r' AND NOT c.relrowsecurity""")
    for (table,) in dc.fetchall():
        dc.execute(sql.SQL("ALTER TABLE {} ENABLE ROW LEVEL SECURITY").format(sql.Identifier(table)))
    dst.commit()


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="Copy production into dev (dry run unless --apply).")
    ap.add_argument("--apply", action="store_true")
    args = ap.parse_args(argv)
    src_url, dst_url = os.getenv("NEXUS_COPY_FROM", ""), os.getenv("NEXUS_COPY_TO", "")
    if not src_url or not dst_url:
        print("Set NEXUS_COPY_FROM (production) and NEXUS_COPY_TO (dev).", file=sys.stderr)
        return 2
    src, dst = _connect(src_url, read_only=True), _connect(dst_url, read_only=False)
    try:
        sc, dc = src.cursor(), dst.cursor()
        check_rails(src_url, dst_url, sc, dc)
        steps, confidential, federal = plan(sc, dc)
        if not args.apply:
            dry_run(sc, dc, steps, confidential, federal)
            print("Dry run - nothing written. Add --apply to copy.")
            return 0
        apply(src, dst, steps)
        print(f"Done {_now()}: dev is a copy of production.")
        return 0
    finally:
        src.close()
        dst.close()


if __name__ == "__main__":
    sys.exit(main())
