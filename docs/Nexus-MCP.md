# The Nexus MCP Server

Lets a person's own AI assistant (Claude Code or another MCP client) read
Nexus as that person. Separate from the Build Mode connector, which stays
Build Mode only.

## What It Is

- Address: `<Nexus API>/nexus-mcp/mcp` (Streamable HTTP, plain JSON).
- Read only, with ONE exception (below). Tools: `whoami`, `my_work`,
  `search_tasks`, `get_task`, `search_tickets`, `get_ticket`, `search_kb`,
  `get_kb_page`, and for holders of the Underwriting grant
  `underwriting_deals`, `underwriting_deal`, `underwriting_packages`,
  `underwriting_package_file`, `underwriting_reading_format`,
  `underwriting_file_reading`.
- **The one tool that writes** (Neil, 12/09/2026: "Token route is good"):
  `underwriting_file_reading` files what an assistant read out of a package
  received as a DRAFT reading - on a package, or as a new package on a deal or
  on none. It takes Editor in Underwriting. It changes no deal, no model and
  no market study: a person reviews the draft in Nexus and keeps what they
  tick (`docs/Underwriting.md`, "Packages received"). Every call is an Audit
  Log row. Never add a second writing tool on the strength of this one.
- A package's file is handed over as its TEXT, in parts, or - for a scan - as
  one page's picture. A file link never leaves through this server.
- A person sees what their own Nexus access shows them, decided by each
  module's own rule. Never: confidential (Ask HR) tickets, internal ticket
  notes, unpublished pages, HR, pay, Time Sheets, Passwords, personal
  financial statements, accounting, investors.
- It spends nothing of Nexus's: the assistant calls Nexus, Nexus calls nobody.
  The AI switch is not involved.
- What an assistant reads leaves Nexus and goes to its provider under that
  person's own plan. Decide which plans people may use before opening it up.

## Turn It On (Neil or Visesh, Once per Server)

Azure app settings on the API:

- `NEXUS_MCP` = `true`
- `NEXUS_MCP_USERS` = work emails, comma separated (or `everyone`). Blank = nobody.

The API restarts on save. Remove `NEXUS_MCP` to turn it off for everyone.
The first deploy creates `nexus_mcp_tokens`: confirm its Row Level Security is
on with `get_advisors`, on dev and on prod. On prod, set both settings on the
staging slot too, or the next swap drops them.

## Connect (Each Person)

1. Nexus > Profile > Security > Connect an AI Assistant > Make a Token.
2. Copy Command and run it in a terminal:

```
claude mcp add --transport http greens-nexus <Nexus API>/nexus-mcp/mcp --header "Authorization: Bearer <token>"
```

3. `claude mcp list` should show `greens-nexus` as connected.

A token is shown once, dies 30 days after its last use, and is revoked on the
same screen. Never paste one into a chat or a repo file.

claude.ai's own connector list signs in with OAuth, which this server does not
offer yet: it works with clients that can send a header.

## Adding a Tool

In `backend/nexus_mcp_tools.py`. Call the module's own read rule, never a
second one; return only the fields needed; add a test in `test_nexus_mcp.py`
that someone without access gets nothing. A tool that writes, or that reaches
a module in the "Never" list, needs Neil's decision first. A handler that
writes commits itself (`_call` rolls the session back after every call) and
is registered with `write=True`, so clients are told it is not read-only;
`test_one_tool_writes_and_the_list_is_the_list` names every tool that may.
