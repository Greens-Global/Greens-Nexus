"""`search` and `fetch`: the two tools ChatGPT looks for by name (Neil,
12/28/2026; docs/Nexus-MCP.md, "Search and Fetch").

ChatGPT's deep research and company knowledge use nothing else: `search` takes a
`query` and gives {results: [{id, title, url}]}, `fetch` takes an `id` and gives
{id, title, text, url, metadata} (developers.openai.com/api/docs/mcp). The shapes
are OpenAI's and stay exactly as they are; both also leave as structuredContent.

They hold NO reading and no rule of their own: `search` is search_nexus and
`fetch` is the tool that already reads that kind of record, as the person - so
they open nothing the person's other tools do not. Every assistant has them
alike.
"""
from __future__ import annotations

from fastapi import HTTPException

import nexus_mcp_source as SRC

SEARCH_LIMIT = 10
PAGE_MAX = 60_000              # a long page or note, in characters; the rest is said to be there
_RO = {"readOnlyHint": True, "destructiveHint": False, "idempotentHint": True, "openWorldHint": False}
_TEXT = {"type": "string"}
_RESULT = {"type": "object", "properties": {"id": _TEXT, "title": _TEXT, "url": _TEXT}, "required": ["id", "title", "url"]}

READ_TOOLS = [
    {"name": "search", "title": "Search",
     "description": "Find anything in Nexus the caller may open by words: tasks, tickets, Knowledge Base pages, notes, jobs, "
                    "properties, people, documents, vendors and deals. Gives ids for fetch. For research across Nexus; "
                    "search_nexus is the same search with more said about each row.",
     "inputSchema": {"type": "object", "additionalProperties": False, "required": ["query"], "properties": {
         "query": {"type": "string", "minLength": 2, "maxLength": 200, "description": "Words to look for."}}},
     "outputSchema": {"type": "object", "properties": {"results": {"type": "array", "items": _RESULT}}, "required": ["results"]},
     "annotations": dict(_RO)},
    {"name": "fetch", "title": "Fetch",
     "description": "Read one record found by search in full, by its id (like kb:abc or task:xyz).",
     "inputSchema": {"type": "object", "additionalProperties": False, "required": ["id"], "properties": {
         "id": {"type": "string", "minLength": 3, "maxLength": 200, "description": "An id search gave."}}},
     "outputSchema": {"type": "object", "properties": {"id": _TEXT, "title": _TEXT, "text": _TEXT, "url": _TEXT,
                                                       "metadata": {"type": "object"}},
                      "required": ["id", "title", "text", "url"]},
     "annotations": dict(_RO)},
]
READS = {t["name"] for t in READ_TOOLS}
# Where a kind with no address of its own is looked up: a citation needs somewhere to go.
_PLACE = {"person": ("shifts", "contact"), "vendor": ("accounting", "partners"), "document": ("documents", "documents-browse"),
          "facility": ("operations",)}       # frontend/src/lib/recordKinds.js `href`


def _url(kind: str, row: dict) -> str:
    return row.get("open") or SRC.link(*_PLACE.get(kind, ("dashboard",)))


def search(args: dict, user: dict, db) -> dict:
    import nexus_mcp_records as RC
    got = RC.search_nexus({"query": args["query"], "limit": SEARCH_LIMIT}, user, db)
    rows = [{"id": r["ref"], "title": r["title"] or r["ref"], "url": _url(g["kind"], r)} for g in got["groups"] for r in g["rows"]]
    # The shape has no other field: what could not be searched is said, never read as "nothing there".
    said = " ".join(s for s in (got.get("note") if got.get("couldNotSearch") else "", got.get("notIncluded")) if s)
    return {"results": rows, **({"note": said} if said else {})}


def _words(v, depth: int = 0) -> list:
    """A tool's answer as lines a reader can quote."""
    pad = "  " * depth
    if isinstance(v, dict):
        out = []
        for k, x in v.items():
            if x in (None, "", [], {}):
                continue
            out += [f"{pad}{k}:", *_words(x, depth + 1)] if isinstance(x, (dict, list)) else [f"{pad}{k}: {x}"]
        return out
    if isinstance(v, list):
        out = []
        for x in v:
            if isinstance(x, (dict, list)):
                lines = _words(x, depth + 1)
                out += [pad + "- " + lines[0].strip(), *lines[1:]] if lines else []
            else:
                out.append(f"{pad}- {x}")
        return out
    return [f"{pad}{v}"]


def _whole(tool: str, rid: str, user: dict, db) -> tuple:
    """A page or a note, its parts put back together: (the answer, its text)."""
    import nexus_mcp_tools as T
    got = T.call(tool, {"id": rid}, user, db)
    text, on = got.get("text") or "", got.get("next_offset")
    while on and len(text) < PAGE_MAX:
        more = T.call(tool, {"id": rid, "offset": on}, user, db)
        text, on = text + (more.get("text") or ""), more.get("next_offset")
    if on:
        text += f"\n\n[There is more. {tool} reads on from offset {on}.]"
    return got, text


def fetch(args: dict, user: dict, db) -> dict:
    import nexus_mcp_records as RC
    import nexus_mcp_tools as T
    ref = args["id"].strip()
    kind, _, rid = ref.partition(":")
    # One door for every kind: what the person may not open, an Ask HR ticket and an HR document are not found.
    if not rid or "," in ref:
        raise HTTPException(422, "Give one id as search gave it, like task:abc123.")
    found = RC.resolve_refs({"refs": ref}, user, db)
    if not found["records"]:
        miss = found["notFound"][0]
        # A file they may not open says so (Neil, 12/28/2026), and the refusal is on record with its id: a
        # person locked out by mistake can be found and let in.
        raise HTTPException(403 if miss.get("noAccess") else 404 if miss["note"] in (RC.NOT_THERE, RC.IN_HR_RECORDS) else 424, miss["note"])
    row = found["records"][0]
    tool, got = {**RC.READ_WITH, "deal": "underwriting_deal"}.get(kind, ""), None
    if kind in ("kb", "note"):
        got, text = _whole(tool, rid, user, db)
    elif tool and kind != "person":
        got = T.call(tool, {"id": rid}, user, db)
        text = "\n".join(_words({k: v for k, v in got.items() if k not in ("source", "id", "open")}))
    else:                                     # a person, a facility, a document, an investment: its line, and where it opens
        text = "\n".join(_words({k: row.get(k) for k in ("title", "email", "jobTitle", "detail", "in")}))
    source = SRC.stamp(tool, dict(got)).get("source") if got else SRC.where(row["in"])
    return {"id": ref, "title": row["title"] or ref, "text": text, "url": _url(kind, row),
            "metadata": {"kind": row["kind"], "source": source}}


RUN = {"search": search, "fetch": fetch}
