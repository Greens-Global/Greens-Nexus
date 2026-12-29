"""Google reviews from a person's own Claude or ChatGPT (nexus_mcp_marketing.py;
Neil, 12/22/2026: "only same access that they would have in nexus"). Real Access
Groups and location groups, a fake Google: who sees and who may answer, the
preview and its code, what stops a reply, undo, and ChatGPT's same-as-Claude
connection."""
import json
import os
import tempfile

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"

import pytest  # noqa: E402
from fastapi import FastAPI  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

import auth  # noqa: E402
import database  # noqa: E402
import gbp  # noqa: E402
import gbp_client  # noqa: E402
import models as m  # noqa: E402
import nexus_mcp_marketing as M  # noqa: E402
import nexus_mcp_write as W  # noqa: E402
from routers import marketing_gbp, nexus_mcp as N, nexus_mcp_oauth as O  # noqa: E402

AMY, MIRA, DORA, IT, SEJ, KID, NEIL, GUEST = (f"{n}@greensglobal.com" for n in
                                             ("amy", "mira", "dora", "it", "sej", "kid", "neil", "guest"))
CLAUDE = "https://claude.ai/api/mcp/auth_callback"
CHATGPT = "https://chatgpt.com/connector/oauth/abc"
GOOGLE = {}                                   # the reviews as Google holds them, by name
FAIL = {}                                     # review name -> the GbpError its next write raises
_app = FastAPI()
_app.include_router(N.router)
client = TestClient(_app)


def _rev(rid, loc, stars, text, reply="", at="2026-12-20T17:00:00Z", who="Holly"):
    name = f"accounts/1/{loc}/reviews/{rid}"
    word = {v: k for k, v in gbp.STARS.items()}[stars]
    GOOGLE[name] = {"name": name, "starRating": word, "comment": text, "createTime": at, "updateTime": at,
                    "reviewer": {"displayName": who}, **({"reviewReply": {"comment": reply, "updateTime": at}} if reply else {})}
    return m.MarketingReview(id=rid, external_id=name, location_id=loc, reviewer_name=who, rating=stars, text=text,
                             reviewed_at=at, updated_at=at, reply_text=reply, reply_updated_at=at if reply else "",
                             synced_at="2026-12-22T00:00:00+00:00")


def _put(token, name, text):
    if name in FAIL:
        raise FAIL.pop(name)
    GOOGLE[name]["reviewReply"] = {"comment": text, "updateTime": "2026-12-22T19:00:00Z"}
    return dict(GOOGLE[name]["reviewReply"])


@pytest.fixture(autouse=True)
def _world(monkeypatch):
    assert str(database.engine.url) == os.environ["DATABASE_URL"] == f"sqlite:///{_tmp.name}"   # never anyone else's tables
    m.Base.metadata.drop_all(bind=database.engine)
    m.Base.metadata.create_all(bind=database.engine)
    for k, v in (("NEXUS_MCP", "true"), ("NEXUS_MCP_USERS", "everyone"), ("NEXUS_MCP_WRITE", "true"),
                 ("NEXUS_MCP_WRITE_USERS", "everyone"), ("NEXUS_MCP_CHATGPT", "true")):
        monkeypatch.setenv(k, v)
    monkeypatch.delenv("NEXUS_MCP_WRITE_DAILY", raising=False)
    monkeypatch.setattr(gbp, "_token", lambda db: (None, "tok"))
    monkeypatch.setattr(gbp_client, "get_review", lambda t, name: json.loads(json.dumps(GOOGLE[name])))
    monkeypatch.setattr(gbp_client, "put_reply", _put)
    monkeypatch.setattr(gbp_client, "delete_reply", lambda t, name: GOOGLE[name].pop("reviewReply", None))
    GOOGLE.clear()
    FAIL.clear()
    auth.invalidate_role_cache()
    auth.invalidate_external_cache()
    people = [(AMY, "Operations", "marketing:editor"), (MIRA, "Operations", "marketing:viewer"),
              (DORA, "Administration", "marketing:full"), (IT, "IT", ""), (SEJ, "Operations", "tasks:full"),
              (KID, "Child Care", "marketing:editor"), (NEIL, "Administration", "marketing:full"),
              (GUEST, "Operations", "marketing:full")]
    with database.SessionLocal() as db:
        for i, (e, dept, grant) in enumerate(people):
            db.add(m.NexusEmployee(id=str(i), first_name=e.split("@")[0].title(), last_name="X", work_email=e, department=dept,
                                   status="active", identity_type="guest" if e == GUEST else "internal"))
            if grant:
                db.add(m.NexusGroup(id=f"g{i}", name=f"G{i}", allowed_modules=grant))
                db.add(m.NexusGroupMember(group_id=f"g{i}", email=e))
        db.add_all([m.NexusRole(email=IT, role="administrator"), m.NexusRole(email=NEIL, role="owner")])
        for k, name, phone in (("1", "Greens Temecula", "(951) 555-0112"), ("2", "Greens Murrieta", "(951) 555-0118"),
                               ("3", "Medi-Center", "(949) 555-0120")):
            db.add(m.MarketingGbpLocation(id=f"locations/{k}", account_name="accounts/1", title=name, phone=phone, listing={},
                                          synced_at="2026-12-20T00:00:00+00:00"))
        db.add_all([
            m.MarketingLocationGroup(id="s", name="Storage", places=["Greens Temecula", "Greens Murrieta"], departments=["Operations"]),
            m.MarketingLocationGroup(id="n", name="Other", places=["Medi-Center"], departments=["Administration"]),
            m.MarketingIntegrationToken(id="gbp", refresh_token_enc="x", last_sync_at="2026-12-22T00:00:00+00:00"),
            _rev("r1", "locations/1", 5, "Casey was great", who="Holly"), _rev("r2", "locations/1", 4, "Clean place", who="Ray"),
            _rev("r3", "locations/1", 2, "Gate code failed", who="Gus"), _rev("r4", "locations/2", 5, "Easy", "Thank you, Tom!", who="Tom"),
            _rev("r5", "locations/3", 1, "Rude", who="Pat", at="2026-01-05T10:00:00Z")])
        db.commit()
    yield


def _connect(email, redirect=CLAUDE, can_write=True):
    """A connection made by signing in: its access token."""
    with database.SessionLocal() as db:
        g = m.NexusMcpGrant(id=f"{email}{redirect}{can_write}", email=email, client_name="Some App", redirect_uri=redirect,
                            can_write=can_write, refresh_hash=f"{email}{redirect}{can_write}", created_at="", expires_at="2999", revoked_at="")
        db.merge(g)
        db.commit()
        return {"Authorization": "Bearer " + O._access(g)}


def _rpc(hdr, method, params=None):
    return client.post("/nexus-mcp/mcp", headers=hdr, json={"jsonrpc": "2.0", "id": 1, "method": method, "params": params or {}})


def _names(hdr):
    return {t["name"] for t in _rpc(hdr, "tools/list").json()["result"]["tools"]}


def _tool(hdr, name, **args):
    out = _rpc(hdr, "tools/call", {"name": name, "arguments": args}).json()["result"]
    text = out["content"][0]["text"]
    return out["isError"], (text if out["isError"] else json.loads(text))


def _go(hdr, name, **args):
    err, pv = _tool(hdr, name, **args)
    assert not err, pv
    return _tool(hdr, name, **args, confirm=pv["confirm"])


def _on_google(rid):
    return next((v.get("reviewReply") or {}).get("comment", "") for k, v in GOOGLE.items() if k.endswith("/" + rid))


def _row(rid):
    with database.SessionLocal() as db:
        return db.get(m.MarketingReview, rid)


# ── who: exactly their Nexus access ──────────────────────────────────────────
@pytest.mark.parametrize("email,sees,answers", [
    (AMY, {"r1", "r2", "r3", "r4"}, True), (MIRA, {"r1", "r2", "r3", "r4"}, False), (DORA, {"r5"}, True),
    (IT, {"r1", "r2", "r3", "r4", "r5"}, True), (NEIL, {"r1", "r2", "r3", "r4", "r5"}, True),
    (SEJ, set(), False), (KID, set(), False)])
def test_an_assistant_has_its_persons_access_and_no_more(email, sees, answers):
    hdr = _connect(email)
    tools = _names(hdr)
    assert (M.READS <= tools) == bool(sees) and (M.WRITES <= tools) == answers
    assert bool(tools & M.READS) == bool(sees) and bool(tools & M.WRITES) == answers
    err, got = _tool(hdr, "list_reviews", state="all")
    assert (set() if err else {r["id"] for r in got["reviews"]}) == sees
    for rid in ("r1", "r5"):
        assert _tool(hdr, "get_review", id=rid)[0] is (rid not in sees)
        err, out = _tool(hdr, "reply_to_review", id=rid, text="Thank you!")
        assert err is not (rid in sees and answers), (rid, out)
        # The same answer the screen's own route gives this person.
        with database.SessionLocal() as db:
            role, lvl = auth._role_for(email, db)
            u = {"email": email, "role": role, "level": lvl}
            may = M._passes(marketing_gbp.can_reply, u, db) and f"locations/{'1' if rid == 'r1' else '3'}" not in marketing_gbp.Reach(u, db).hidden
        assert may is (not err)
    assert not any(_on_google(r) for r in ("r1", "r5"))


def test_a_review_outside_the_locations_reads_as_not_there():
    hdr = _connect(AMY)
    assert _tool(hdr, "get_review", id="r5") == _tool(hdr, "get_review", id="nope") == (True, M.GONE)
    assert _tool(hdr, "reply_to_review", id="r5", text="Hi") == (True, M.GONE)
    err, why = _tool(hdr, "list_reviews", location="medi")
    assert err and "Medi-Center" not in why and "Greens Temecula" in why


def test_guests_never_and_losing_access_counts_at_the_next_call():
    assert _rpc(_connect(GUEST), "tools/list").status_code == 403
    hdr = _connect(AMY)
    err, pv = _tool(hdr, "reply_to_review", id="r1", text="Thank you!")
    assert not err
    with database.SessionLocal() as db:
        db.query(m.NexusGroupMember).filter_by(email=AMY).delete()
        db.commit()
    err, why = _tool(hdr, "reply_to_review", id="r1", text="Thank you!", confirm=pv["confirm"])
    assert err and why == M.NO_MARKETING and not _on_google("r1") and not (_names(hdr) & (M.READS | M.WRITES))


def test_a_read_only_connection_cannot_reply():
    hdr = _connect(AMY, can_write=False)
    assert M.READS <= _names(hdr) and not _names(hdr) & M.WRITES
    assert _tool(hdr, "reply_to_review", id="r1", text="x") == (True, N.READ_ONLY) and not _on_google("r1")


# ── reading ──────────────────────────────────────────────────────────────────
def test_the_list_filters_and_pages():
    hdr = _connect(NEIL)
    got = _tool(hdr, "list_reviews")[1]
    assert {r["id"] for r in got["reviews"]} == {"r1", "r2", "r3", "r5"} and (got["waiting"], got["replied"]) == (4, 1)
    assert [r["id"] for r in _tool(hdr, "list_reviews", location="temecula", sort="lowest")[1]["reviews"]] == ["r3", "r2", "r1"]
    assert {r["id"] for r in _tool(hdr, "list_reviews", query="gate")[1]["reviews"]} == {"r3"}
    first = _tool(hdr, "list_reviews", limit=3)[1]
    assert first["next_offset"] == 3 and len(_tool(hdr, "list_reviews", limit=3, offset=3)[1]["reviews"]) == 1
    assert _tool(hdr, "list_reviews", state="late")[0] and _tool(hdr, "list_reviews", location="greens")[0]
    assert gbp.list_reviews(database.SessionLocal(), since="2026-06-01T00:00:00Z")["total"] == 4


def test_the_numbers_are_the_persons_locations_only():
    amy, neil = _tool(_connect(AMY), "marketing_numbers")[1], _tool(_connect(NEIL), "marketing_numbers", start="2026-12-01", end="2026-12-31")[1]
    assert amy["reviews"]["reviews"] == 4 and neil["reviews"]["reviews"] == 5
    assert "Medi-Center" not in json.dumps(amy) and neil["reviews"]["newInDates"] == 4
    assert "not connected" in neil["googleAds"]
    assert _tool(_connect(AMY), "marketing_numbers", start="Dec 1")[0]
    assert _tool(_connect(AMY), "marketing_numbers", start="12/01/2026")[1]["start"] == "2026-12-01"      # nexus_mcp_args.tidy


# ── replying ─────────────────────────────────────────────────────────────────
def test_a_preview_posts_nothing_and_a_yes_posts_once():
    hdr = _connect(AMY)
    err, pv = _tool(hdr, "reply_to_review", id="r1", text="Thank you, Holly!")
    assert not err and pv["preview"] and not _on_google("r1")
    assert "Greens Temecula" in pv["wouldDo"] and "12/20/2026" in pv["wouldDo"] and "Thank you, Holly!" in pv["wouldDo"]
    err, other = _tool(hdr, "reply_to_review", id="r1", text="Other words", confirm=pv["confirm"])      # not what was seen:
    assert not err and other["preview"] and "details changed" in other["note"] and not _on_google("r1")   # a new preview, no post
    err, out = _tool(hdr, "reply_to_review", id="r1", text="Thank you, Holly!", confirm=pv["confirm"])
    assert not err and _on_google("r1") == "Thank you, Holly!"                                            # no AI mark on Google
    assert _tool(hdr, "reply_to_review", id="r1", text="Thank you, Holly!", confirm=pv["confirm"])[0]
    row = _row("r1")
    assert (row.replied_by, row.replied_via) == (AMY, "Claude")
    seen = _tool(hdr, "get_review", id="r1")[1]
    assert seen["using"] == "Claude" and seen["history"][0]["using"] == "Claude" and seen["locationPhone"] == "(951) 555-0112"
    assert _tool(hdr, "reply_to_review", id="r1", text="Thank you, Holly!")[0]                            # already the reply


@pytest.mark.parametrize("change", [{"starRating": "ONE"}, {"comment": "Changed my mind"},
                                    {"reviewReply": {"comment": "Someone got there first", "updateTime": "2026-12-22T18:00:00Z"}}])
def test_a_review_changed_on_google_after_the_preview_is_not_answered(change):
    hdr = _connect(AMY)
    for name, args in (("reply_to_review", {"id": "r1", "text": "Thanks!"}),
                       ("reply_to_reviews", {"replies": [{"id": "r1", "text": "Thanks!"}, {"id": "r2", "text": "Thanks, Ray!"}]})):
        before = json.loads(json.dumps(GOOGLE))
        pv = _tool(hdr, name, **args)[1]
        GOOGLE["accounts/1/locations/1/reviews/r1"].update(change)
        err, why = _tool(hdr, name, **args, confirm=pv["confirm"])
        assert err and "changed on Google" in why and _on_google("r1") in ("", "Someone got there first") and not _on_google("r2")
        GOOGLE.clear()
        GOOGLE.update(before)


def test_replacing_a_reply_shows_the_old_one_and_undo_puts_it_back():
    with database.SessionLocal() as db:
        db.get(m.MarketingReview, "r4").replied_by = DORA
        db.commit()
    hdr = _connect(AMY)
    pv = _tool(hdr, "reply_to_review", id="r4", text="Thanks again, Tom!")[1]
    assert "REPLACES" in pv["wouldDo"] and "Thank you, Tom!" in pv["wouldDo"]
    assert not _tool(hdr, "reply_to_review", id="r4", text="Thanks again, Tom!", confirm=pv["confirm"])[0]
    err, out = _tool(hdr, "undo_last")
    assert not err and out["done"] and _on_google("r4") == "Thank you, Tom!"
    assert (_row("r4").replied_by, _row("r4").replied_via) == (DORA, "")


def test_undo_takes_a_new_reply_off_unless_somebody_changed_it():
    hdr = _connect(AMY)
    _go(hdr, "reply_to_review", id="r1", text="Thank you!")
    assert _tool(hdr, "undo_last")[1]["done"] and not _on_google("r1") and not _row("r1").reply_text
    _go(hdr, "reply_to_review", id="r1", text="Thank you!")
    with database.SessionLocal() as db:
        gbp.reply(db, "r1", "Better words", NEIL)
    err, why = _tool(hdr, "undo_last")
    assert err and "left as it is" in why and _on_google("r1") == "Better words" and _row("r1").replied_via == ""


def test_undo_reads_google_first(monkeypatch):
    """12/28/2026: Nexus's copy can be half an hour old, so a reply reworded on Google itself was taken off."""
    hdr, name = _connect(AMY), "accounts/1/locations/1/reviews/r1"
    _go(hdr, "reply_to_review", id="r1", text="Thank you!")
    _put("tok", name, "Better words, typed on Google")                       # Nexus has not synced since
    err, why = _tool(hdr, "undo_last")
    assert err and "left as it is" in why and _on_google("r1") == "Better words, typed on Google"
    assert _row("r1").reply_text == "Better words, typed on Google" and not _row("r1").replied_by
    # Google cannot be read: nothing is taken off, and it says so.
    _go(hdr, "reply_to_review", id="r2", text="Thanks, Ray!")
    live = gbp_client.get_review

    def down(t, n):
        raise gbp_client.GbpError("Google did not answer.", 503)
    monkeypatch.setattr(gbp_client, "get_review", down)
    err, why = _tool(hdr, "undo_last")
    assert err and "Google could not be read just now, so nothing was taken back" in why and _on_google("r2") == "Thanks, Ray!"
    monkeypatch.setattr(gbp_client, "get_review", live)
    assert _tool(hdr, "undo_last")[1]["done"] and not _on_google("r2")       # and the undo is still there to use


def test_undo_of_several_leaves_the_one_changed_on_google():
    hdr = _connect(AMY)
    _go(hdr, "reply_to_reviews", replies=[{"id": "r1", "text": "Thanks!"}, {"id": "r2", "text": "Thanks, Ray!"}])
    _put("tok", "accounts/1/locations/1/reviews/r2", "Reworded")
    out = _tool(hdr, "undo_last")[1]
    assert out["done"] and "(1 left as they are)" in out["summary"] and not _on_google("r1") and _on_google("r2") == "Reworded"


def test_several_at_once_only_for_three_stars_and_up_with_no_reply():
    hdr = _connect(AMY)

    def one(rid):
        return {"id": rid, "text": f"Thanks {rid}"}
    for bad, word in ((["r1", "r3"], "2 stars"), (["r1", "r4"], "already has a reply"), (["r1", "r1"], "twice"), (["r1", "r5"], M.GONE)):
        err, why = _tool(hdr, "reply_to_reviews", replies=[one(r) for r in bad])
        assert err and word in why
    assert _tool(hdr, "reply_to_reviews", replies=[one(str(i)) for i in range(11)])[0]
    err, out = _go(hdr, "reply_to_reviews", replies=[one("r1"), one("r2")])
    assert not err and len(out["ids"]) == 2 and _on_google("r1") == "Thanks r1" and _on_google("r2") == "Thanks r2"
    with database.SessionLocal() as db:
        assert W.used_today(db, AMY) == 2
    assert _tool(hdr, "undo_last")[1]["done"] and not _on_google("r1") and not _on_google("r2")


def test_one_google_refuses_is_named_and_the_rest_can_be_undone():
    hdr = _connect(AMY)
    args = {"replies": [{"id": "r1", "text": "Thanks!"}, {"id": "r2", "text": "Thanks, Ray!"}]}
    FAIL["accounts/1/locations/1/reviews/r2"] = gbp_client.GbpError("Google said no.", 400)
    err, out = _go(hdr, "reply_to_reviews", **args)
    assert not err and out["ids"] == ["r1"] and out["notPosted"][0]["reviewer"] == "Ray" and "Google said no" in out["notPosted"][0]["why"]
    assert _tool(hdr, "undo_last")[1]["done"] and not _on_google("r1")


def test_a_refused_reply_frees_its_code():
    hdr = _connect(AMY)
    pv = _tool(hdr, "reply_to_review", id="r1", text="Thanks!")[1]
    FAIL["accounts/1/locations/1/reviews/r1"] = gbp_client.GbpError("Google said no.", 400)
    assert _tool(hdr, "reply_to_review", id="r1", text="Thanks!", confirm=pv["confirm"])[0]
    assert not _tool(hdr, "reply_to_review", id="r1", text="Thanks!", confirm=pv["confirm"])[0] and _on_google("r1") == "Thanks!"


def test_blanks_are_refused_and_odd_details_pointed_out():
    hdr = _connect(AMY)
    for text in ("Call us at {phone}", "Hi [Name], thanks"):
        assert "blank" in _tool(hdr, "reply_to_review", id="r1", text=text)[1]
    look = _tool(hdr, "reply_to_review", id="r3", text="Call (951) 555-9999 or see www.x.com")[1]["wouldDo"]
    assert "not this location's" in look and "a link" in look
    assert "Look twice" not in _tool(hdr, "reply_to_review", id="r3", text="Sorry, Gus. Please call 951-555-0112.")[1]["wouldDo"]


def test_the_daily_limit_counts_every_reply(monkeypatch):
    monkeypatch.setenv("NEXUS_MCP_WRITE_DAILY", "1")
    err, why = _tool(_connect(AMY), "reply_to_reviews", replies=[{"id": "r1", "text": "a"}, {"id": "r2", "text": "b"}])
    assert err and "limit" in why


# ── ChatGPT: the same access as Claude (Visesh, 12/23/2026) ──────────────────
def test_chatgpt_has_the_same_access_as_claude():
    for who in (NEIL, AMY, SEJ):
        assert _names(_connect(who, CHATGPT)) == _names(_connect(who)), who
    hdr = _connect(NEIL, CHATGPT)
    assert {"my_work", "search_tasks", "search_kb", "create_note", "post_to_teams"} | M.READS | M.WRITES <= _names(hdr)
    said = [_rpc(h, "initialize").json()["result"]["instructions"] for h in (hdr, _connect(NEIL))]
    assert said[0] == said[1]
    _go(hdr, "reply_to_review", id="r1", text="Thank you!")
    assert _row("r1").replied_via == "ChatGPT"
    # Someone without Marketing reaches the rest, and still never its tools.
    assert not _names(_connect(SEJ, CHATGPT)) & (M.READS | M.WRITES) and "my_work" in _names(_connect(SEJ, CHATGPT))


def test_undo_takes_back_the_latest_change_from_either_app():
    assert not _tool(_connect(NEIL), "create_note", title="Mine")[0]
    assert _tool(_connect(NEIL, CHATGPT), "undo_last")[1]["done"] is True


def test_turning_chatgpt_off_ends_its_connections(monkeypatch):
    hdr = _connect(NEIL, CHATGPT)
    assert _rpc(hdr, "ping").status_code == 200
    monkeypatch.setenv("NEXUS_MCP_CHATGPT", "false")
    assert _rpc(hdr, "ping").status_code == 401 and _rpc(_connect(NEIL), "ping").status_code == 200


def test_which_app_is_read_from_its_address_never_its_name():
    assert [O.app_of(u) for u in (CLAUDE, CHATGPT, "http://localhost:9/cb", "https://chatgpt.com.evil.test/x")] == ["Claude", "ChatGPT", "", ""]
