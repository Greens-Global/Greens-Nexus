#!/usr/bin/env python3
"""igwatch: turn a video (Instagram, YouTube, file) into ONE contact-sheet image + a timestamped transcript.

Usage: igwatch.py <video file or URL> [outdir]
Token-light by design: one tiled JPEG (12 frames max, timestamps burned in) and plain text.
Words come from the video's own captions when it has them, else speech-to-text on this
machine (Moonshine via sherpa-onnx) - no API, no key.

Login files (Netscape cookies.txt) are read from IGWATCH_HOME when present:
  instagram-cookies.txt, youtube-cookies.txt
A YouTube video that will not download (YouTube asks cloud servers to sign in) falls back
to its captions plus YouTube's own thumbnail strip - low-res frames, but never nothing.
"""
import glob, html, json, os, re, subprocess, sys, wave
from io import BytesIO

import numpy as np

HOME = os.environ.get("IGWATCH_HOME", os.path.dirname(os.path.abspath(__file__)))
MODEL = os.path.join(HOME, "sherpa-onnx-moonshine-base-en-int8")
N_FRAMES = 12
INFO_KEYS = ("uploader", "channel", "title", "description", "duration", "like_count", "view_count")


def run(*a):
    return subprocess.run(a, check=True, capture_output=True, text=True).stdout


def stamp(t):
    t = int(t)
    return f"{t // 3600}:{t % 3600 // 60:02d}:{t % 60:02d}" if t >= 3600 else f"{t // 60}:{t % 60:02d}"


def site(src):
    if re.search(r"(youtube\.com|youtu\.be)/", src):
        return "youtube"
    if "instagram.com/" in src:
        return "instagram"
    return "web"


def ytdlp(src, kind, *args):
    cmd = ["yt-dlp", "-q", "--no-warnings", "--no-progress"]
    cookies = os.path.join(HOME, f"{kind}-cookies.txt")
    if os.path.exists(cookies):
        cmd += ["--cookies", cookies]
    if kind == "youtube":
        cmd += ["--js-runtimes", "node"]
    p = subprocess.run(cmd + list(args) + [src], capture_output=True, text=True)
    err = (p.stderr.strip().splitlines() or [""])[-1]
    return p.returncode == 0, p.stdout, err


def fetch(src, out):
    """Returns (video path or None, info dict, note)."""
    if os.path.exists(src):
        return src, {}, ""
    kind = site(src)
    ok, _, err = ytdlp(src, kind, "-f", "bv*[height<=480]+ba/b[height<=480]/b", "--merge-output-format", "mp4",
                       "-o", os.path.join(out, "video.%(ext)s"), "--write-info-json",
                       "--write-subs", "--write-auto-subs", "--sub-langs", "en,en-orig,en-US,en-GB", "--sub-format", "vtt")
    info = {}
    for f in glob.glob(os.path.join(out, "*.info.json")):
        d = json.load(open(f))
        info = {k: d.get(k) for k in INFO_KEYS if d.get(k) is not None}
    vids = [f for f in glob.glob(os.path.join(out, "video.*")) if f.rsplit(".", 1)[1] in ("mp4", "webm", "mkv", "mov")]
    if ok and vids:
        return vids[0], info, ""
    return None, info, err


def tile_sheet(frames, out):
    """frames: list of (PIL image, seconds). One grid JPEG, times burned in."""
    from PIL import Image, ImageDraw
    h = 420 if frames[0][0].height >= 300 else frames[0][0].height * 2
    frames = [(im.convert("RGB").resize((max(1, round(im.width * h / im.height)), h)), t) for im, t in frames]
    w = max(im.width for im, _ in frames)
    cols = 6 if len(frames) > 8 else 4
    rows = -(-len(frames) // cols)
    grid = Image.new("RGB", (w * cols, h * rows))
    for i, (im, t) in enumerate(frames):
        x, y = (i % cols) * w, (i // cols) * h
        grid.paste(im, (x, y))
        d = ImageDraw.Draw(grid)
        label = stamp(t)
        box = d.textbbox((x + 6, y + 6), label, font_size=22)
        d.rectangle((box[0] - 3, box[1] - 3, box[2] + 3, box[3] + 3), fill=(0, 0, 0))
        d.text((x + 6, y + 6), label, fill=(255, 255, 255), font_size=22)
    path = os.path.join(out, "sheet.jpg")
    grid.save(path, quality=80)
    return path, rows, cols


def video_frames(vid, dur, out):
    from PIL import Image
    n = max(4, min(N_FRAMES, int(dur // 2) or 4))
    frames = []
    for i in range(n):
        t = dur * (i + 0.5) / n
        p = os.path.join(out, f"f{i:02d}.jpg")
        run("ffmpeg", "-y", "-loglevel", "error", "-ss", f"{t:.2f}", "-i", vid, "-frames:v", "1", "-vf", "scale=-2:420", p)
        frames.append((Image.open(p), t))
        frames[-1][0].load()
        os.remove(p)
    return frames


def storyboard_frames(src, out):
    """YouTube's own thumbnail strip (served without sign-in): pick N_FRAMES evenly."""
    from PIL import Image
    ok, js, _ = ytdlp(src, "youtube", "-J")
    if not ok:
        return []
    fmts = [f for f in json.loads(js).get("formats", []) if str(f.get("format_id", "")).startswith("sb")]
    if not fmts:
        return []
    fmt = max(fmts, key=lambda f: f.get("width") or 0)
    ok, _, _ = ytdlp(src, "youtube", "-f", fmt["format_id"], "-o", os.path.join(out, "sb.%(ext)s"))
    files = glob.glob(os.path.join(out, "sb.*"))
    if not ok or not files:
        return []
    # yt-dlp writes each image part as raw bytes with a Content-length header: slice by
    # length (a MIME parser rewrites line endings inside the JPEG and corrupts it).
    data, sheets = open(files[0], "rb").read(), []
    for m in re.finditer(rb"Content-type: image/[^\r\n]+\r\nContent-length: (\d+)\r\n(?:[^\r\n]+\r\n)*\r\n", data, re.I):
        sheets.append(Image.open(BytesIO(data[m.end():m.end() + int(m[1])])))
    rows, cols = fmt.get("rows") or 5, fmt.get("columns") or 5
    durs = [fr.get("duration") or 0 for fr in fmt.get("fragments") or []]
    tiles = []
    for si, sh in enumerate(sheets):
        tw, th = sh.width // cols, sh.height // rows
        per = (durs[si] if si < len(durs) else 0) / (rows * cols)
        t0 = sum(durs[:si])
        for k in range(rows * cols):
            im = sh.crop(((k % cols) * tw, (k // cols) * th, (k % cols + 1) * tw, (k // cols + 1) * th))
            if max(im.convert("L").getextrema()) < 12:  # empty tile at the end of the last sheet
                continue
            tiles.append((im, t0 + k * per))
    if len(tiles) <= N_FRAMES:
        return tiles
    return [tiles[round(i * (len(tiles) - 1) / (N_FRAMES - 1))] for i in range(N_FRAMES)]


def captions(out, chunk=15):
    """The video's own subtitles (VTT), de-duplicated into ~15 s lines. '' when none."""
    subs = sorted(glob.glob(os.path.join(out, "*.vtt")), key=lambda f: (".en." not in f, "orig" in f))
    if not subs:
        return ""
    groups, seen, start = {}, None, 0.0
    for block in open(subs[0], encoding="utf-8", errors="ignore").read().split("\n\n"):
        m = re.search(r"(\d+):(\d\d):(\d\d)\.\d+ -->", block)
        if m:
            start = int(m[1]) * 3600 + int(m[2]) * 60 + int(m[3])
        for line in block.splitlines():
            if "-->" in line or line.startswith(("WEBVTT", "Kind:", "Language:")):
                continue
            text = html.unescape(re.sub(r"<[^>]+>", "", line)).strip()
            if text and text != seen:
                groups.setdefault(int(start // chunk) * chunk, []).append(text)
                seen = text
    return "\n".join(f"[{stamp(t)}] {' '.join(ws)}" for t, ws in sorted(groups.items()))


def speech(vid, out, chunk=15):
    wav = os.path.join(out, "a.wav")
    try:
        run("ffmpeg", "-y", "-loglevel", "error", "-i", vid, "-vn", "-ac", "1", "-ar", "16000", wav)
    except subprocess.CalledProcessError:
        return "(no audio track)"
    import sherpa_onnx
    rec = sherpa_onnx.OfflineRecognizer.from_moonshine(
        preprocessor=f"{MODEL}/preprocess.onnx", encoder=f"{MODEL}/encode.int8.onnx",
        uncached_decoder=f"{MODEL}/uncached_decode.int8.onnx",
        cached_decoder=f"{MODEL}/cached_decode.int8.onnx", tokens=f"{MODEL}/tokens.txt", num_threads=4)
    with wave.open(wav) as w:
        sr = w.getframerate()
        a = np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16).astype(np.float32) / 32768
    os.remove(wav)
    lines = []
    for s in range(0, len(a), chunk * sr):
        seg = a[s:s + chunk * sr]
        if np.abs(seg).max(initial=0) < 0.01:
            continue
        st = rec.create_stream()
        st.accept_waveform(sr, seg)
        rec.decode_stream(st)
        if st.result.text.strip():
            lines.append(f"[{stamp(s // sr)}] {st.result.text.strip()}")
    return "\n".join(lines) or "(no speech - music only)"


def main():
    src = sys.argv[1]
    out = sys.argv[2] if len(sys.argv) > 2 else os.path.join(os.getcwd(), "igwatch-out")
    os.makedirs(out, exist_ok=True)
    vid, info, note = fetch(src, out)
    mode = "video"
    if vid:
        dur = float(run("ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", vid))
        frames = video_frames(vid, dur, out)
        text = captions(out) or speech(vid, out)
    elif site(src) == "youtube":
        mode = "youtube-fallback (captions + thumbnail strip; frames are low-res)"
        ytdlp(src, "youtube", "--skip-download", "--write-info-json", "--write-subs", "--write-auto-subs",
              "--sub-langs", "en,en-orig,en-US,en-GB", "--sub-format", "vtt", "-o", os.path.join(out, "meta.%(ext)s"))
        for f in glob.glob(os.path.join(out, "*.info.json")):
            d = json.load(open(f))
            info = {k: d.get(k) for k in INFO_KEYS if d.get(k) is not None}
        frames = storyboard_frames(src, out)
        text = captions(out) or "(no captions on this video)"
        dur = info.get("duration") or 0
    else:
        print(json.dumps({"error": note or "download failed", "hint": "login file missing or expired?"}))
        sys.exit(2)
    sheet, rows, cols = tile_sheet(frames, out) if frames else (None, 0, 0)
    open(os.path.join(out, "transcript.txt"), "w").write(text)
    if len(info.get("description") or "") > 1500:
        info["description"] = info["description"][:1500] + " ..."
    print(json.dumps({"mode": mode, "duration_s": round(float(dur), 1), "sheet": sheet, "grid": f"{rows}x{cols}",
                      **({"download_note": note} if note else {}), **info}))
    print("TRANSCRIPT:\n" + text)


if __name__ == "__main__":
    main()
