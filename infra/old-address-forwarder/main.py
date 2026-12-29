"""The old production API address, kept alive (12/29/2026, docs/West-US-Move.md).

The API moved to greens-nexus-api-west, beside the database. Links already sent
out, webhooks, OAuth and MCP sign-ins, the Outlook add-in and installed desktop
agents still call greens-nexus-api (West US 2), so that address runs only this:
it passes every request on to FORWARD_TO and streams the answer back. No
database, no jobs, nothing stored, nothing logged about a request.

X-Forwarded-For goes on as Azure wrote it; FORWARD_SECRET is what lets the API
drop this hop and see the real caller (backend/client_ip.py).
"""
import contextlib
import os

import httpx
from starlette.applications import Starlette
from starlette.background import BackgroundTask
from starlette.responses import PlainTextResponse, StreamingResponse
from starlette.routing import Route

TO = os.environ.get("FORWARD_TO", "https://greens-nexus-api-west.azurewebsites.net").rstrip("/")
SECRET = os.environ.get("FORWARD_SECRET", "").strip()
HEADER = "x-nexus-forwarder"
# About one connection only, never passed on (RFC 9110 7.6.1).
HOP = {"connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection",
       "te", "trailer", "transfer-encoding", "upgrade"}
# Azure ends a request at 230 seconds.
TIMEOUT = {"connect": 15, "read": 235, "write": 235, "pool": 15}
METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]


@contextlib.asynccontextmanager
async def lifespan(app):
    # The bare transport, NEVER an httpx client: a client keeps the cookies of one
    # caller's answer and sends them with the next caller's request, and adds
    # headers nobody sent. No retries - a second try could do a thing twice.
    async with httpx.AsyncHTTPTransport(limits=httpx.Limits(max_connections=200)) as transport:
        app.state.transport = transport
        yield


async def forward(request):
    raw = request.scope.get("raw_path") or request.scope["path"].encode()
    query = request.scope.get("query_string") or b""
    url = httpx.URL(TO).copy_with(raw_path=raw.split(b"?")[0] + (b"?" + query if query else b""))
    headers = [(k, v) for k, v in request.headers.raw
               if k.decode().lower() not in HOP | {"host", HEADER}]
    if SECRET:
        headers.append((HEADER.encode(), SECRET.encode()))
    has_body = "content-length" in request.headers or "transfer-encoding" in request.headers
    out = httpx.Request(request.method, url, headers=headers, content=request.stream() if has_body else None,
                        extensions={"timeout": TIMEOUT})
    try:
        answer = await request.app.state.transport.handle_async_request(out)
    except httpx.HTTPError as e:
        print(f"[forwarder] no answer from the API: {type(e).__name__}")
        return PlainTextResponse("Nexus did not answer. Please try again.", status_code=502)
    back = StreamingResponse(answer.stream, status_code=answer.status_code,
                             background=BackgroundTask(answer.aclose))
    back.raw_headers = [(k.lower(), v) for k, v in answer.headers.raw if k.decode().lower() not in HOP | {"date", "server"}]
    return back


app = Starlette(routes=[Route("/{path:path}", forward, methods=METHODS)], lifespan=lifespan)
