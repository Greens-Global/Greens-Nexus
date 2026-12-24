"""Pictures an assistant puts in a Teams message (12/23/2026, docs/Nexus-MCP.md).

Visesh: "make sure the MCP is able to take screenshots and send them too". An
assistant cannot hand a file through a tool's arguments, so `add_picture`
answers with a one-time upload address; the assistant sends the file there
(`curl -T`), and `post_to_teams` names it in `pictures`.

- The address carries a signed ticket (person, picture, 15 minutes). It can
  store ONE picture of that person's and nothing else: it reads nothing, and
  a picture already there is never replaced - what was previewed is what goes.
- Every picture is decoded and drawn again (`clean`): only a real PNG, JPEG,
  WebP or GIF gets through, without its metadata (a photo's place), and small
  enough that four fit in one message.
- Kept in the private `task-files` bucket under the person's own folder until
  it is posted, then removed; one never posted goes after a day.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import io
import json
import re
import time
import uuid
from datetime import datetime, timedelta, timezone

from fastapi import HTTPException

BUCKET = "task-files"
MAX_PICTURES = 4                       # a message
MAX_UPLOAD = 15 * 1024 * 1024
MAX_STORED = 700 * 1024                # each, so four stay under Graph's 4 MB request once base64
MAX_SIDE = 2400
MAX_PIXELS = 50_000_000
TICKET_MIN = 15
KEEP_HOURS = 24
SHOWN_WIDTH = 800
ID_PATTERN = r"^[a-z0-9-]{1,40}-[0-9a-f]{32}$"
_FORMATS = ("PNG", "JPEG", "WEBP", "GIF")


# ── the upload ticket ────────────────────────────────────────────────────────
def _sign(body: str) -> str:
    import nexus_mcp_write as W
    return W._b64(hmac.new(W._key(), b"picture:" + body.encode(), hashlib.sha256).digest())


def new_ticket(email: str, name: str, now: float | None = None) -> tuple[str, str]:
    """(picture id, ticket). The id starts with the name, so a preview reads."""
    import nexus_mcp_write as W
    slug = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")[:40].strip("-") or "picture"
    pid = f"{slug}-{uuid.uuid4().hex}"
    body = W._b64(json.dumps({"e": email.lower(), "p": pid, "x": int((now or time.time()) + TICKET_MIN * 60)},
                             separators=(",", ":")).encode())
    return pid, f"{body}.{_sign(body)}"


def read_ticket(ticket: str, now: float | None = None) -> tuple[str, str]:
    """(email, picture id), else a 403."""
    import nexus_mcp_write as W
    try:
        body, sig = ticket.split(".", 1)
        claims = json.loads(W._unb64(body)) if hmac.compare_digest(sig.encode(), _sign(body).encode()) else None
    except (ValueError, TypeError):
        claims = None
    if not isinstance(claims, dict) or claims.get("x", 0) < (now or time.time()):
        raise HTTPException(403, "This upload address is not valid or has expired. Ask add_picture for a new one.")
    return claims["e"], claims["p"]


# ── the picture ──────────────────────────────────────────────────────────────
def clean(raw: bytes) -> bytes:
    """The same picture drawn again: no metadata, at most MAX_STORED."""
    from PIL import Image, ImageOps
    try:
        im = Image.open(io.BytesIO(raw), formats=_FORMATS)
        if im.width * im.height > MAX_PIXELS:
            raise HTTPException(413, "That picture is too large. Send a smaller one.")
        im = ImageOps.exif_transpose(im)
        im = im.convert("RGBA" if "A" in im.getbands() or "transparency" in im.info else "RGB")
    except HTTPException:
        raise
    except Exception:  # noqa: BLE001 - whatever Pillow says, it is not a picture we can send
        raise HTTPException(422, "That file is not a picture Nexus can send. Use a PNG, JPEG, WebP or GIF.")
    im.thumbnail((MAX_SIDE, MAX_SIDE), Image.LANCZOS)
    out = io.BytesIO()
    im.save(out, "PNG", optimize=True)
    if out.tell() <= MAX_STORED:
        return out.getvalue()
    if im.mode == "RGBA":
        im = Image.alpha_composite(Image.new("RGBA", im.size, "white"), im).convert("RGB")
    while True:
        for quality in (90, 82, 72):
            out = io.BytesIO()
            im.save(out, "JPEG", quality=quality, optimize=True)
            if out.tell() <= MAX_STORED:
                return out.getvalue()
        im = im.resize((max(1, im.width * 4 // 5), max(1, im.height * 4 // 5)), Image.LANCZOS)


def _kind(data: bytes) -> str:
    return "image/png" if data.startswith(b"\x89PNG") else "image/jpeg"


def size_of(data: bytes) -> tuple[int, int]:
    from PIL import Image
    return Image.open(io.BytesIO(data)).size


# ── where it waits ───────────────────────────────────────────────────────────
def _folder(email: str) -> str:
    return "mcp-pictures/" + hashlib.sha256(email.lower().encode()).hexdigest()[:24]


def store(email: str, pid: str, raw: bytes) -> dict:
    from routers import esign
    path = f"{_folder(email)}/{pid}"
    if esign._storage_fetch(BUCKET, path).is_success:
        raise HTTPException(409, "That address was already used. Ask add_picture for a new one.")
    data = clean(raw)
    if not esign._storage_put(BUCKET, path, data, _kind(data)).is_success:
        raise HTTPException(502, "Nexus could not keep the picture just now. Try again.")
    w, h = size_of(data)
    return {"picture": pid, "width": w, "height": h}


def load(email: str, pid: str) -> bytes:
    from routers import esign
    got = esign._storage_fetch(BUCKET, f"{_folder(email)}/{pid}")
    if not got.is_success or not got.content:
        raise HTTPException(404, f"The picture {pid} is not here: send the file to its upload address first. "
                                 "One that was already posted needs a new add_picture.")
    return got.content


def forget(email: str, pids: list) -> None:
    """Posted: nothing is left behind. A miss is swept a day later."""
    from routers import esign
    for pid in pids:
        try:
            esign._storage_remove(BUCKET, f"{_folder(email)}/{pid}")
        except Exception:  # noqa: BLE001 - the message went out; never report it as failed
            pass


def sweep(email: str) -> None:
    """Remove the person's own pictures that were never posted."""
    import httpx
    from routers import esign
    if not esign._storage_configured():
        return
    try:
        r = httpx.post(f"{esign._SUPABASE_URL}/storage/v1/object/list/{BUCKET}", headers=esign._storage_headers(),
                       json={"prefix": _folder(email), "limit": 200}, timeout=10)
        cut = (datetime.now(timezone.utc) - timedelta(hours=KEEP_HOURS)).isoformat()[:19]
        forget(email, [o["name"] for o in (r.json() if r.is_success else [])
                       if re.match(ID_PATTERN, o.get("name") or "") and (o.get("created_at") or "9")[:19] < cut])
    except Exception:  # noqa: BLE001 - housekeeping never stops a picture
        pass


# ── in the message ───────────────────────────────────────────────────────────
def hosted(pictures: list) -> list:
    """Graph's hostedContents for the <img> tags `tag` draws, in order."""
    return [{"@microsoft.graph.temporaryId": str(i), "contentBytes": base64.b64encode(data).decode("ascii"),
             "contentType": _kind(data)} for i, data in enumerate(pictures, 1)]


def tag(n: int, data: bytes) -> str:
    w, h = size_of(data)
    shown = min(w, SHOWN_WIDTH)
    return (f'<p><img src="../hostedContents/{n}/$value" alt="Picture {n}" '
            f'style="width:{shown}px;height:{max(1, round(h * shown / w))}px"></p>')


# ── markup ───────────────────────────────────────────────────────────────────
SHAPES = ("box", "circle", "arrow", "line", "highlight", "hide", "number", "text")
COLORS = {"red": (220, 38, 38), "green": (22, 163, 74), "blue": (37, 99, 235), "orange": (234, 88, 12),
          "black": (17, 24, 39)}
MAX_MARKS = 40


def _plate(draw, xy, words, font, ink, size, pad):
    """Words on a white plate, kept inside the picture."""
    left, top, right, bottom = draw.multiline_textbbox((0, 0), words, font=font)
    w, h = right - left + 2 * pad, bottom - top + 2 * pad
    x, y = max(0, min(xy[0], size[0] - w)), max(0, min(xy[1], size[1] - h))
    draw.rounded_rectangle((x, y, x + w, y + h), radius=pad, fill="white", outline=ink, width=max(1, pad // 4))
    draw.multiline_text((x + pad - left, y + pad - top), words, font=font, fill=ink)


def _arrow_head(draw, a, b, ink, long):
    import math
    turn = math.atan2(b[1] - a[1], b[0] - a[0])
    draw.polygon([b] + [(b[0] - long * math.cos(turn + s), b[1] - long * math.sin(turn + s)) for s in (0.45, -0.45)],
                 fill=ink)


def draw_marks(data: bytes, marks: list, crop: dict | None = None) -> bytes:
    """A new picture with the marks on it. Coordinates are pixels of the
    picture given, before the crop. "hide" is a solid block and the result is
    one flat image, so what was under it is gone from it."""
    from PIL import Image, ImageDraw, ImageFont
    im = Image.open(io.BytesIO(data)).convert("RGB")
    thick = max(3, round(max(im.size) / 450))
    font = ImageFont.load_default(size=max(15, round(max(im.size) / 75)))
    order = {"hide": 0, "highlight": 1}                       # under every line and word
    for m in sorted(marks, key=lambda m: order.get(m["type"], 2)):
        kind, ink = m["type"], COLORS[m.get("color") or "red"]
        a, b = (m["x"], m["y"]), (m.get("x2"), m.get("y2"))
        if kind not in ("number", "text"):
            if None in b:
                raise HTTPException(422, f"A {kind} needs x2 and y2.")
            if a == b:
                raise HTTPException(422, f"A {kind} needs two different corners or ends.")
        elif not (m.get("text") or "").strip():
            raise HTTPException(422, f"A {kind} needs its text.")
        if min(a[0], b[0] or 0) >= im.width or min(a[1], b[1] or 0) >= im.height or a[0] > im.width or a[1] > im.height:
            raise HTTPException(422, f"A {kind} is outside the picture, which is {im.width} x {im.height}.")
        draw = ImageDraw.Draw(im)
        frame = (min(a[0], b[0] or 0), min(a[1], b[1] or 0), max(a[0], b[0] or 0), max(a[1], b[1] or 0))
        if kind == "hide":
            draw.rectangle(frame, fill=COLORS["black"])
        elif kind == "highlight":
            shade = Image.new("RGB", im.size, "white")
            ImageDraw.Draw(shade).rectangle(frame, fill=(255, 235, 90))
            from PIL import ImageChops
            im = ImageChops.multiply(im, shade)
        elif kind == "box":
            draw.rounded_rectangle(frame, radius=thick * 2, outline=ink, width=thick)
        elif kind == "circle":
            draw.ellipse(frame, outline=ink, width=thick)
        elif kind in ("line", "arrow"):
            draw.line((a, b), fill=ink, width=thick)
            if kind == "arrow":
                _arrow_head(draw, a, b, ink, thick * 6)
        elif kind == "number":
            r = round(font.size * 0.95)
            c = (max(r, min(a[0], im.width - r)), max(r, min(a[1], im.height - r)))
            draw.ellipse((c[0] - r, c[1] - r, c[0] + r, c[1] + r), fill=ink, outline="white", width=max(1, thick // 2))
            draw.text(c, m["text"].strip()[:3], font=font, fill="white", anchor="mm")
        else:
            _plate(draw, a, m["text"].strip(), font, ink, im.size, max(4, font.size // 3))
    if crop:
        box = (crop["x"], crop["y"], min(crop["x2"], im.width), min(crop["y2"], im.height))
        if box[2] - box[0] < 20 or box[3] - box[1] < 20:
            raise HTTPException(422, f"The crop is too small or outside the picture, which is {im.width} x {im.height}.")
        im = im.crop(box)
    out = io.BytesIO()
    im.save(out, "PNG")
    return clean(out.getvalue())


def mark_up(email: str, pid: str, marks: list, crop: dict | None) -> tuple[dict, bytes]:
    """(the new picture's facts, a JPEG for the assistant to look at). The one
    it came from is untouched: a preview already shown stays true."""
    data = draw_marks(load(email, pid), marks, crop)
    new, _ = new_ticket(email, pid.rsplit("-", 1)[0])
    return store(email, new, data), look(data)


def look(data: bytes) -> bytes:
    from PIL import Image
    im = Image.open(io.BytesIO(data)).convert("RGB")
    im.thumbnail((1500, 1500))
    out = io.BytesIO()
    im.save(out, "JPEG", quality=80)
    return out.getvalue()
