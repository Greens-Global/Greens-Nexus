"""The forwarder at the old API address passes a request on whole: path, query,
body, headers and every cookie. No network.  python -m pytest test_old_address_forwarder.py"""
import importlib.util
from pathlib import Path

import httpx
from starlette.testclient import TestClient

HERE = Path(__file__).resolve().parent.parent / "infra" / "old-address-forwarder" / "main.py"
spec = importlib.util.spec_from_file_location("old_address_forwarder", HERE)
F = importlib.util.module_from_spec(spec)
spec.loader.exec_module(F)


async def _bytes(b):
    yield b                        # a real answer is read once, as it arrives


def _run(answer, call, monkeypatch, secret="s3cret"):
    monkeypatch.setattr(F, "SECRET", secret)
    with TestClient(F.app, follow_redirects=False) as c:
        F.app.state.transport = httpx.MockTransport(answer)
        return call(c)


def test_a_request_arrives_whole(monkeypatch):
    seen = {}

    async def answer(req):
        seen.update(url=str(req.url), method=req.method, body=await req.aread(), headers=req.headers)
        return httpx.Response(201, headers=[("Set-Cookie", "a=1"), ("Set-Cookie", "b=2"), ("Connection", "close")], content=_bytes(b"done"))
    r = _run(answer, lambda c: c.post("/task-files/a%2Fb?x=1&x=2", content=b"\x00photo", headers={
        "Authorization": "Bearer t", "X-Forwarded-For": "203.0.113.7:5", "X-Nexus-Forwarder": "forged"}), monkeypatch)
    assert seen["url"] == F.TO + "/task-files/a%2Fb?x=1&x=2" and seen["method"] == "POST" and seen["body"] == b"\x00photo"
    h = seen["headers"]
    assert h["authorization"] == "Bearer t" and h["x-forwarded-for"] == "203.0.113.7:5"
    assert h.get_list("x-nexus-forwarder") == ["s3cret"] and h["host"] == httpx.URL(F.TO).host
    assert (r.status_code, r.content) == (201, b"done") and r.headers.get_list("set-cookie") == ["a=1", "b=2"]
    assert "connection" not in r.headers


def test_one_callers_cookies_never_reach_the_next_and_nothing_is_added(monkeypatch):
    got = []

    def answer(req):
        got.append({k for k in req.headers if k in ("cookie", "accept-encoding")})
        return httpx.Response(200, headers={"Set-Cookie": "nexus_session=anas; Path=/"}, content=_bytes(b"ok"))

    def two_people(c):
        for _ in range(2):
            c.cookies.clear()
            c.headers.pop("accept-encoding", None)
            c.get("/roles/me")
    _run(answer, two_people, monkeypatch)
    assert got == [set(), set()]


def test_redirects_and_errors_are_the_apis_own(monkeypatch):
    r = _run(lambda q: httpx.Response(302, headers={"Location": "https://nexus.greensglobal.com/"}, content=_bytes(b"")), lambda c: c.get("/x"), monkeypatch)
    assert r.status_code == 302 and r.headers["location"] == "https://nexus.greensglobal.com/"
    assert _run(lambda q: httpx.Response(404, content=_bytes(b"no")), lambda c: c.get("/x"), monkeypatch).status_code == 404


def test_a_forged_mark_never_goes_on_and_no_answer_is_a_502(monkeypatch):
    def answer(req):
        assert "x-nexus-forwarder" not in req.headers
        raise httpx.ConnectError("down")
    tried = []
    r = _run(lambda q: (tried.append(1), answer(q))[1], lambda c: c.post("/x", content=b"1", headers={"X-Nexus-Forwarder": "forged"}), monkeypatch, secret="")
    assert r.status_code == 502 and tried == [1]
