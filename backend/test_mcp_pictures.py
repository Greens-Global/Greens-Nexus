"""Pictures and markup for the MCP's Teams posts (mcp_pictures.py)."""
import base64
import io
import json

import pytest
from PIL import Image

import test_nexus_mcp_write as T
from test_nexus_mcp_write import ANA, BO, W, _hdr, _rpc, _teams, _tool, _world, client  # noqa: F401
import mcp_pictures as P
import teams_post
from routers import esign


@pytest.fixture(autouse=True)
def _files(monkeypatch, tmp_path):
    monkeypatch.setattr(esign, "_storage_configured", lambda: False)
    monkeypatch.setattr(esign, "_LOCAL_STORAGE_ROOT", tmp_path)
    return tmp_path


def _png(w=600, h=400, color="white", fmt="PNG", **kw):
    out = io.BytesIO()
    Image.new("RGB", (w, h), color).save(out, fmt, **kw)
    return out.getvalue()


def _add(hdr, raw=None, name="AMA push: before & after"):
    res = _rpc(hdr, "tools/call", {"name": "add_picture", "arguments": {"name": name}}).json()["result"]
    assert not res["isError"], res
    got = json.loads(res["content"][0]["text"])
    path = got["upload"][got["upload"].index("/nexus-mcp/"):]
    return got["picture"], path, client.put(path, content=raw if raw is not None else _png())


def _kept(root):
    return [p for p in root.rglob("*") if p.is_file()]


def test_a_picture_goes_out_inside_the_message_and_is_not_kept(monkeypatch, _files):
    sent = []
    _teams(monkeypatch, [])
    monkeypatch.setattr(T.TP, "post", lambda db, email, place, body, hosted=None: sent.append((body, hosted)) or {"id": "m"})
    hdr = _hdr()
    one, _, up = _add(hdr)
    two = _add(hdr, _png(1600, 800))[0]
    assert up.status_code == 201 and up.json() == {"picture": one, "width": 600, "height": 400}
    args = dict(to="IT > General", text="Look:\n\n[picture 2]\n\nDone.", pictures=[one, two])
    err, pv = _tool(hdr, "post_to_teams", **args)
    assert not err and "2 pictures" in pv["wouldDo"] and "ama-push-before-after (600 x 400)" in pv["wouldDo"] and not sent
    err, done = _tool(hdr, "post_to_teams", **args, confirm=pv["confirm"])
    assert not err, done
    (body, hosted), = sent
    at = [body.index(x) for x in ("Look:", "hostedContents/2/", "Done.", "hostedContents/1/", W.MARK)]
    assert at == sorted(at) and "width:800px;height:400px" in body and "[picture" not in body
    assert [h["@microsoft.graph.temporaryId"] for h in hosted] == ["1", "2"]
    assert base64.b64decode(hosted[0]["contentBytes"]).startswith(b"\x89PNG")
    assert _kept(_files) == []


def test_graph_gets_the_pictures(monkeypatch):
    seen = {}

    class R:
        status_code = 201

        def json(self):
            return {"id": "m"}
    monkeypatch.setattr(teams_post.httpx, "post", lambda url, **kw: seen.update(kw) or R())
    teams_post.send_chat_message("t", "c", "<p>x</p>", hosted=[{"a": 1}])
    assert seen["json"]["hostedContents"] == [{"a": 1}]
    teams_post.send_channel_message("t", "a", "b", "<p>x</p>")
    assert "hostedContents" not in seen["json"]


def test_an_address_works_once_for_a_while_and_for_its_person_only(monkeypatch):
    hdr = _hdr()
    pid, path, _ = _add(hdr)
    assert client.put(path, content=_png(color="red")).status_code == 409        # never replaced after a preview
    assert client.put(path[:-2] + "xx", content=_png()).status_code == 403
    _, old = P.new_ticket(ANA, "x", now=1)
    assert client.put("/nexus-mcp/pictures/" + old, content=_png()).status_code == 403
    _teams(monkeypatch, [])
    err, why = _tool(_hdr(BO), "post_to_teams", to="IT > General", text="hi", pictures=[pid])
    assert err and "is not here" in why                                          # someone else's picture
    _, ticket = P.new_ticket(ANA, "x")
    monkeypatch.setenv("NEXUS_MCP_WRITE_USERS", BO)                              # taken off the list since
    assert client.put("/nexus-mcp/pictures/" + ticket, content=_png()).status_code == 403


def test_only_real_pictures_and_never_their_metadata(monkeypatch):
    hdr = _hdr()
    assert _add(hdr, b"<svg onload=alert(1)>")[2].status_code == 422
    monkeypatch.setattr(P, "MAX_UPLOAD", 50)
    assert _add(hdr)[2].status_code == 413
    exif = Image.Exif()
    exif[0x010E] = "secret place"
    assert b"secret place" not in P.clean(_png(fmt="JPEG", exif=exif))


def test_a_heavy_picture_is_made_to_fit():
    noisy = Image.effect_noise((3000, 2000), 90).convert("RGB")
    out = io.BytesIO()
    noisy.save(out, "PNG")
    small = P.clean(out.getvalue())
    assert len(small) <= P.MAX_STORED and max(P.size_of(small)) <= P.MAX_SIDE


def test_mark_up_draws_a_new_picture_and_shows_it():
    hdr = _hdr()
    pid = _add(hdr)[0]
    marks = [{"type": k, "x": 50, "y": 50, "x2": 200, "y2": 150} for k in P.SHAPES[:5]]
    marks += [{"type": "hide", "x": 300, "y": 300, "x2": 400, "y2": 350},
              {"type": "number", "x": 0, "y": 0, "text": "1"}, {"type": "text", "x": 590, "y": 390, "text": "Here"}]
    res = _rpc(hdr, "tools/call", {"name": "mark_up_picture", "arguments": {"picture": pid, "marks": marks}}).json()["result"]
    assert not res["isError"], res
    words, shown = res["content"]
    assert shown["type"] == "image" and "_look" not in words["text"] and pid not in words["text"]
    before = P.load(ANA, pid)
    after = Image.open(io.BytesIO(P.draw_marks(before, marks))).convert("RGB")
    assert after.getpixel((350, 325)) == P.COLORS["black"] and after.getpixel((500, 200)) == (255, 255, 255)
    assert Image.open(io.BytesIO(before)).convert("RGB").getpixel((350, 325)) == (255, 255, 255)
    cut = P.draw_marks(before, [], {"x": 100, "y": 100, "x2": 300, "y2": 200})
    assert P.size_of(cut) == (200, 100)


@pytest.mark.parametrize("args, word", [
    ({"marks": []}, "Nothing to draw"), ({"marks": [{"type": "arrow", "x": 1, "y": 1}]}, "x2"),
    ({"marks": [{"type": "text", "x": 1, "y": 1}]}, "text"),
    ({"marks": [{"type": "box", "x": 900, "y": 1, "x2": 950, "y2": 9}]}, "600 x 400"),
    ({"marks": [], "crop": {"x": 700, "y": 0, "x2": 800, "y2": 90}}, "crop")])
def test_a_mark_that_cannot_be_drawn_says_why(args, word):
    hdr = _hdr()
    err, why = _tool(hdr, "mark_up_picture", picture=_add(hdr)[0], **args)
    assert err and word in why
