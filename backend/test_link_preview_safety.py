"""The Add Link preview cannot freeze a worker or reach inside (security review, 12/2026).

1. A hostile page cannot stall the parse: the old meta-description regex
   backtracked for 24 s on 24 KB, holding the GIL. Only the first 64 KB, cut at
   </head>, is read - by html.parser, never a regex over the page.
2. The fetch is safe_fetch's: every redirect hop checked, the connection pinned
   to the address that was checked (no DNS rebinding).

No real network: DNS is a table here and every request lands on a MockTransport.

    python -m unittest test_link_preview_safety
"""
import os
import socket
import time
import unittest
from unittest import mock

os.environ.pop("ANTHROPIC_API_KEY", None)

import httpx  # noqa: E402

import safe_fetch  # noqa: E402
from routers import external_links as el  # noqa: E402

_RealClient = httpx.Client


class _Net:
    def __init__(self, handler, dns):
        self.requests, self.dns, self.calls = [], dns, {}

        def record(request):
            self.requests.append(request)
            return handler(request)
        self.transport = httpx.MockTransport(record)

    def _getaddrinfo(self, host, *_a, **_k):
        answers = self.dns.get(host)
        if answers is None:
            try:
                socket.inet_aton(host)
                answers = [host]
            except OSError:
                raise socket.gaierror(host)
        if callable(answers):
            n = self.calls[host] = self.calls.get(host, 0) + 1
            answers = answers(n)
        return [(socket.AF_INET, 1, 6, "", (a, 0)) for a in answers]

    def __enter__(self):
        self._p = [mock.patch.object(safe_fetch.socket, "getaddrinfo", self._getaddrinfo),
                   mock.patch.object(safe_fetch, "_new_client",
                                     lambda timeout: _RealClient(transport=self.transport, timeout=timeout))]
        for p in self._p:
            p.start()
        return self

    def __exit__(self, *exc):
        for p in self._p:
            p.stop()


def _html(body: bytes, status=200, headers=None):
    return httpx.Response(status, content=body, headers={"content-type": "text/html; charset=utf-8", **(headers or {})})


class ParseTests(unittest.TestCase):
    def test_reads_title_and_description(self):
        page = ('<html><head><title>Acme &amp; Co</title>'
                '<meta content="Rev order" NAME="Description"></head><body><title>no</title></body>')
        self.assertEqual(el._read_head(page), ("Acme & Co", "Rev order"))
        page = '<head><meta property="og:description" content="Social"><title>T</title></head>'
        self.assertEqual(el._read_head(page), ("T", "Social"))

    def test_hostile_pages_parse_fast(self):
        for page in ('<meta ' + 'name="description" ' * 20000,
                     '<meta' + ' a' * 150000,
                     '<' * 300000,
                     '<a b="' * 60000,
                     '<!--' * 80000,
                     '<title>' + '&' * 300000):
            t = time.monotonic()
            el._read_head(page)
            self.assertLess(time.monotonic() - t, 1.0, page[:20])

    def test_the_old_regex_is_gone(self):
        self.assertFalse(hasattr(el, "_META_DESC_RE"))
        self.assertFalse(hasattr(el, "_META_DESC_RE_REV"))


class FetchTests(unittest.TestCase):
    def test_pathological_300kb_page_returns_in_under_a_second(self):
        page = b"<html><head><meta " + b"name=\"x\" " * 34000 + b">"
        with _Net(lambda r: _html(page), {"site.example.com": ["93.184.216.34"]}):
            t = time.monotonic()
            self.assertEqual(el._fetch_link_preview("https://site.example.com/"), {"description": "", "title": ""})
            self.assertLess(time.monotonic() - t, 1.0)

    def test_a_big_page_is_read_from_its_top(self):
        page = b"<head><title>Big</title></head><body>" + b"x" * 2_000_000
        with _Net(lambda r: _html(page), {"site.example.com": ["93.184.216.34"]}):
            self.assertEqual(el._fetch_link_preview("https://site.example.com/")["title"], "Big")

    def test_a_redirect_into_the_private_range_is_never_followed(self):
        def handler(r):
            if r.url.host == "93.184.216.34":
                return httpx.Response(302, headers={"location": "http://169.254.169.254/latest/meta-data/"})
            return _html(b"<title>secret</title>")
        with _Net(handler, {"site.example.com": ["93.184.216.34"]}) as net:
            self.assertEqual(el._fetch_link_preview("https://site.example.com/"), {})
        self.assertEqual([r.url.host for r in net.requests], ["93.184.216.34"])

    def test_dns_rebinding_cannot_move_the_connection(self):
        # Public for the first look-ups, private afterwards: the request still
        # goes to the public address that was checked, with the real Host.
        flip = {"rebind.example.com": lambda n: ["93.184.216.34"] if n <= 2 else ["10.0.0.5"]}
        with _Net(lambda r: _html(b"<title>ok</title>"), flip) as net:
            got = el._fetch_link_preview("https://rebind.example.com/")
        self.assertEqual(got["title"], "ok")
        self.assertEqual([r.url.host for r in net.requests], ["93.184.216.34"])
        self.assertEqual(net.requests[0].headers["host"], "rebind.example.com")

    def test_a_private_host_is_refused_outright(self):
        with _Net(lambda r: _html(b"<title>x</title>"), {"intranet.example.com": ["10.0.0.5"]}) as net:
            self.assertEqual(el._fetch_link_preview("http://intranet.example.com/"), {})
        self.assertEqual(net.requests, [])

    def test_the_fetch_goes_through_safe_fetch(self):
        with mock.patch.object(el.safe_fetch, "fetch", side_effect=safe_fetch.FetchRefused("no")) as f, \
                mock.patch.object(el, "_resolves_to_public_ip", return_value=True):
            self.assertEqual(el._fetch_link_preview("https://site.example.com/"), {})
        self.assertTrue(f.call_args.kwargs.get("truncate"))


if __name__ == "__main__":
    unittest.main()
