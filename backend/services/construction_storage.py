"""Construction media storage - where a jobsite photo, video or voice note goes.

Two stores, one source of truth (see ConstructionMedia's docstring):
  Egnyte   the RECORD, inside the property's existing folder tree
  Supabase the SERVING copy the app grid and the report PDF actually load

Nothing here talks to Egnyte over HTTP. `services/egnyte.py` is the one client,
per the rule in routers/egnyte.py - a second client is the mistake CLAUDE.md
records for Asana. This module decides *paths and eligibility*; the service moves
the bytes.

Folder layout (Neil, Aug 4):
    <property folder>/Construction/Daily Logs/2026-08/2026-08-04/
        sagar.shoundik-0913-formwork.jpg

A job attached to a property (Neil, 11/03/2026) files under that property's
own Egnyte folder, one folder per job inside its Construction folder, the
dated layout unchanged beneath it (`property_job_log_folder`):
    <property folder>/Construction/<job>/Daily Logs/2026-08/2026-08-04/
A job with no property keeps the construction root (`daily_log_folder` with
`<construction root>/<job name>` as the base), exactly as before.

Dated folders rather than one flat directory per project: a 14-month job puts
thousands of files in that tree, and Egnyte's own UI is where people browse it.
The month level exists so a year of work is 14 folders instead of 400.
"""
import os
import re
from datetime import datetime, timezone

# ── Size ceilings ────────────────────────────────────────────────────────────
# 100 MB matches routers/egnyte.py's MAX_UPLOAD_BYTES, and that is not a
# coincidence to be tidied away later: `upload()` there reads the whole file into
# the API process (`raw = await file.read()`), so the ceiling is a memory budget
# on a gunicorn worker, not a policy preference. Two concurrent 500 MB clips
# would OOM the instance. The app compresses video before upload; anything still
# over the line is rejected at the client with a real message rather than
# accepted and silently dropped at sync time.
MAX_BYTES = {
    "photo": 25 * 1024 * 1024,    # a 25 MP phone JPEG is ~8 MB; 25 leaves room for RAW-ish
    "video": 100 * 1024 * 1024,   # hard cap - see above
    "audio": 25 * 1024 * 1024,    # ~30 min of AAC voice; far beyond a site note
    # A drawing sheet (Round Two item 9, 11/06/2026): a PDF or a scan. One
    # sheet, not a bound set - a set goes up sheet by sheet.
    "drawing": 50 * 1024 * 1024,
    # A paper that came with a record (12/29/2026): the files an outside party
    # sends with an RFI answer. Never on the photo timeline.
    "document": 20 * 1024 * 1024,
}

ALLOWED_MIME = {
    "photo": {"image/jpeg", "image/png", "image/heic", "image/heif", "image/webp"},
    "video": {"video/mp4", "video/quicktime", "video/webm"},
    "audio": {"audio/mpeg", "audio/mp4", "audio/aac", "audio/ogg", "audio/webm", "audio/wav"},
    "drawing": {"application/pdf", "image/png", "image/jpeg"},
    "document": {"application/pdf", "image/jpeg", "image/png", "image/webp", "image/heic", "image/heif"},
}

# HEIC is what an iPhone produces by default and is not renderable in most
# browsers. Accepted on the way in (rejecting it would reject half the workforce)
# and converted to JPEG for the Supabase serving copy; the HEIC original is what
# goes to Egnyte.
NEEDS_TRANSCODE_FOR_WEB = {"image/heic", "image/heif"}

_EXT_FOR_MIME = {
    "image/jpeg": "jpg", "image/png": "png", "image/heic": "heic",
    "image/heif": "heif", "image/webp": "webp",
    "video/mp4": "mp4", "video/quicktime": "mov", "video/webm": "webm",
    "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/aac": "aac",
    "audio/ogg": "ogg", "audio/webm": "weba", "audio/wav": "wav",
    "application/pdf": "pdf",
}


def validate(kind: str, size_bytes: int, mime_type: str) -> str:
    """"" if the upload is acceptable, else a message written for the worker.

    The message names the actual limit and the actual file size. "Upload failed"
    on a phone at a jobsite means the update does not get filed at all, so the
    error has to say what to do about it."""
    if kind not in MAX_BYTES:
        return f"Unknown media type '{kind}'."
    mime = (mime_type or "").split(";")[0].strip().lower()
    if mime and mime not in ALLOWED_MIME[kind]:
        return f"{mime} is not a supported {kind} format."
    if size_bytes <= 0:
        return "That file is empty."
    cap = MAX_BYTES[kind]
    if size_bytes > cap:
        return (f"That {kind} is {size_bytes / 1024 / 1024:z.0f} MB. "
                f"The limit is {cap // 1024 // 1024} MB - "
                + ("record a shorter clip and try again."
                   if kind == "video" else "try a smaller file."))
    return ""


# ── Path construction ────────────────────────────────────────────────────────
_SLUG_STRIP = re.compile(r"[^a-z0-9]+")
# Egnyte rejects these outright in a path segment; strip rather than escape so a
# filename never depends on a client encoding it correctly.
_UNSAFE = re.compile(r'[\\/:*?"<>|\x00-\x1f]')


def _slug(text: str, limit: int = 28) -> str:
    s = _SLUG_STRIP.sub("-", (text or "").strip().lower()).strip("-")
    if len(s) <= limit:
        return s
    # Cut on a word boundary so "formwork-north-wall" degrades to "formwork-north",
    # not "formwork-nort".
    return s[:limit].rsplit("-", 1)[0] or s[:limit]


def _parse_iso(value: str):
    try:
        d = datetime.fromisoformat((value or "").replace("Z", "+00:00"))
    except (ValueError, AttributeError):
        return None
    return d if d.tzinfo else d.replace(tzinfo=timezone.utc)


def daily_log_folder(property_folder: str, log_date: str) -> str:
    """<property folder>/Construction/Daily Logs/YYYY-MM/YYYY-MM-DD

    `log_date` is the JOBSITE-local date the work happened, never the upload
    date. A worker who shoots at 4pm and uploads at 9pm from the truck files
    under the day they were on site."""
    base = (property_folder or "").rstrip("/")
    date = (log_date or "")[:10]
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", date):
        raise ValueError(f"log_date must be YYYY-MM-DD, got {log_date!r}")
    return f"{base}/Construction/Daily Logs/{date[:7]}/{date}"


# The folder inside a property's Egnyte folder that holds its construction
# jobs (Neil's Aug 4 layout: "<property folder>/Construction/...").
PROPERTY_SUBFOLDER = "Construction"


def _segment_part(text: str) -> str:
    return re.sub(r"\s+", " ", _UNSAFE.sub(" ", text or "")).strip(" .")


def job_segment(name: str, code: str = "", job_id: str = "") -> str:
    """The job's own folder name inside the property's Construction folder:
    its code (else the first 8 of its id) and its name, each made safe for
    one Egnyte path segment (a "/" in a job name would otherwise nest
    folders) - `GSVC-2026-04 - Phase 2 Canopy`. The sweep reuses whatever
    folder a job's files already went to, so a later rename does not split
    them (construction_worker.job_folder_name)."""
    tag = _segment_part(code) or _segment_part((job_id or "")[:8])
    label = _segment_part(name)
    seg = f"{tag} - {label}" if tag and label and tag != label else (tag or label)
    return seg[:120].strip(" .") or "Job"


def property_job_log_folder(property_folder: str, job: str, log_date: str) -> str:
    """<property folder>/Construction/<job>/Daily Logs/YYYY-MM/YYYY-MM-DD

    The same dated layout as daily_log_folder, under the job's folder inside
    the property's Construction folder (11/03/2026)."""
    base = (property_folder or "").rstrip("/")
    if not base:
        raise ValueError("property_folder is required")
    date = (log_date or "")[:10]
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", date):
        raise ValueError(f"log_date must be YYYY-MM-DD, got {log_date!r}")
    return f"{base}/{PROPERTY_SUBFOLDER}/{job}/Daily Logs/{date[:7]}/{date}"


def media_filename(*, uploaded_by: str, taken_at: str, uploaded_at: str,
                   kind: str, mime_type: str, description: str = "",
                   original_name: str = "", media_id: str = "", zone=None) -> str:
    """`sagar.shoundik-0913-formwork.jpg`

    Three parts, each earning its place when someone browses the folder in
    Egnyte months later with no app in front of them: who shot it, when during
    the day, and what it shows. `taken_at` wins over `uploaded_at` for the time
    - the whole point is the moment on site, so it is said on the jobsite's
    own clock (`zone`, a tzinfo; 12/27/2026 - the name said UTC).

    A short id suffix is appended when the description is empty, because
    `sagar.shoundik-0913-photo.jpg` collides the instant someone takes two
    photos in the same minute, and Egnyte would either overwrite or version it.
    """
    who = (uploaded_by or "unknown").split("@")[0].lower()
    who = _UNSAFE.sub("", who) or "unknown"

    when = _parse_iso(taken_at) or _parse_iso(uploaded_at)
    if when and zone is not None and "T" in str(taken_at or uploaded_at or ""):   # a bare date has no time to move
        when = when.astimezone(zone)
    hhmm = when.strftime("%H%M") if when else "0000"

    what = _slug(description)
    if not what and original_name:
        stem = original_name.rsplit("/", 1)[-1].rsplit(".", 1)[0]
        # Camera-roll names (IMG_4821, VID_20260804, DCIM1234) describe nothing;
        # using them would make every filename look meaningful and none be.
        if not re.fullmatch(r"(?i)(img|vid|dcim|photo|movie|pxl|mov)[-_ ]?\d+", stem):
            what = _slug(stem)
    if not what:
        what = kind
        if media_id:
            what = f"{what}-{media_id[:6]}"

    ext = _EXT_FOR_MIME.get((mime_type or "").split(";")[0].strip().lower())
    if not ext and original_name and "." in original_name:
        ext = _UNSAFE.sub("", original_name.rsplit(".", 1)[-1].lower())[:5]
    ext = ext or "bin"

    return f"{who}-{hhmm}-{what}.{ext}"


def egnyte_path(*, property_folder: str, log_date: str, **name_kw) -> str:
    """Full destination path for the record copy."""
    return f"{daily_log_folder(property_folder, log_date)}/{media_filename(**name_kw)}"


# ── Thumbnails ───────────────────────────────────────────────────────────────
# 480px is sized for the grid, not for viewing: the app shows photos in a
# multi-column strip and only opens the full rendition when one is tapped. A
# 25 MB photo behind every tile is what makes the module unusable on the jobsite
# LTE it was built for.
THUMBNAIL_MAX_PX = 480
THUMBNAIL_QUALITY = 78

# What Pillow can open with the dependencies this project actually has.
# HEIC/HEIF are deliberately absent: decoding them needs pillow-heif, which is
# not installed, and the client already converts them (`toWebSafe` in
# construction/lib/upload.js). When that client conversion fails the original
# HEIC lands here and simply gets no thumbnail - the grid falls back to the full
# rendition rather than showing nothing.
THUMBNAILABLE_MIME = {"image/jpeg", "image/png", "image/webp"}


def is_inline(url: str) -> bool:
    """True for a base64 `data:` URL carried in the row itself.

    Produced only when the client has no Supabase configured, which on a
    deployed instance never happens - see uploadConstructionMedia. It exists so
    the whole module is testable on a laptop with nothing but SQLite, the same
    way the Task module's inline attachments are.

    Everything that would treat `url` as something to FETCH has to check this
    first. There is no object to download, no bytes to file into Egnyte, and no
    rendition to derive - and an httpx GET of a `data:` URL raises rather than
    returning the payload, so without this the sweep burns its four attempts and
    marks a perfectly good row failed. The Asana sync already skips `data:` URLs
    for the same reason (CLAUDE.md)."""
    return (url or "").startswith("data:")


def can_thumbnail(kind: str, mime_type: str) -> bool:
    mime = (mime_type or "").split(";")[0].strip().lower()
    return kind == "photo" and mime in THUMBNAILABLE_MIME


def thumbnail_path(storage_path: str) -> str:
    """Derivative of the serving copy's own key, so the two cannot drift.

    Always .jpg regardless of the source: the thumbnail is a rendition, and JPEG
    is the smallest thing every browser renders. A PNG screenshot's thumbnail
    being a JPEG is correct - nobody reads a 480px tile for pixel fidelity."""
    base = (storage_path or "").rsplit(".", 1)[0]
    if not base:
        raise ValueError("storage_path is required to derive a thumbnail path")
    return f"{base}-thumb.jpg"


def supabase_path(*, project_id: str, media_id: str, mime_type: str,
                  original_name: str = "") -> str:
    """Serving-copy object path.

    Flat and id-keyed on purpose - the opposite of the Egnyte path. Nobody
    browses this bucket; it is addressed by URL from the app and the PDF. Keeping
    it id-keyed means a media row renamed or re-filed in Egnyte does not
    invalidate a link already printed into a published report."""
    ext = _EXT_FOR_MIME.get((mime_type or "").split(";")[0].strip().lower())
    if not ext and original_name and "." in original_name:
        ext = _UNSAFE.sub("", original_name.rsplit(".", 1)[-1].lower())[:5]
    return f"construction/{project_id}/{media_id}.{ext or 'bin'}"


# ── Egnyte availability ──────────────────────────────────────────────────────
def egnyte_ready() -> bool:
    """Whether the record copy can be filed at all.

    False is a first-class state, not an error: routers/egnyte.py already treats
    unconfigured that way. Media still uploads and the app still works; rows sit
    at egnyte_status='pending' and the sweep files them once EGNYTE_DOMAIN and
    EGNYTE_TOKEN exist. Failing the worker's upload because an integration is
    unconfigured would lose the update for an operator problem."""
    return bool(os.getenv("EGNYTE_DOMAIN", "").strip()
                and os.getenv("EGNYTE_TOKEN", "").strip())


# ── Where a media URL may point (11/03/2026) ─────────────────────────────────
# Photo links come from the browser, and the server later FETCHES them - into
# Egnyte, into the thumbnail job and into the PDF that is emailed to
# executives. Unchecked, a link to an internal address or to another bucket's
# private file would be downloaded and sent out. So a media row may only
# name an object in the construction-media bucket, under its own job's
# folder (`construction/<project id>/`), and every fetch goes through
# `fetch_url`, which refuses anything else.
#
# A laptop with no Supabase (SUPABASE_URL unset) keeps the inline data: URL
# path (is_inline) and nothing else - there is no storage to check a link
# against, so no link is accepted.
BUCKET = "construction-media"
_OBJECT = re.compile(r"^construction/([A-Za-z0-9-]{1,64})/[A-Za-z0-9][A-Za-z0-9._-]{0,180}$")
MISSING_STORAGE = "Photo storage is not set up on this server - only small files can be attached."


def _supabase_base() -> str:
    return os.getenv("SUPABASE_URL", "").strip().rstrip("/")


def public_prefix() -> str:
    base = _supabase_base()
    return f"{base}/storage/v1/object/public/{BUCKET}/" if base else ""


def object_path(url: str) -> str:
    """The object path ('construction/<project>/<file>') behind a canonical
    construction-media URL, or '' when the URL is anything else."""
    prefix = public_prefix()
    u = (url or "").strip()
    if not prefix or not u.startswith(prefix):
        return ""
    path = u[len(prefix):].split("?", 1)[0].split("#", 1)[0]
    if ".." in path or "\\" in path or "//" in path or not _OBJECT.match(path):
        return ""
    return path


def path_ok(path: str, project_id: str) -> bool:
    """Is `path` an object under this job's own folder?"""
    m = _OBJECT.match(path or "")
    return bool(m) and ".." not in path and m.group(1) == (project_id or "")


def url_ok(url: str, project_id: str) -> bool:
    return path_ok(object_path(url), project_id)


def check_media(*, url: str, storage_path: str, thumbnail_url: str, project_id: str) -> str:
    """'' when a media row's links are acceptable for this job, else the
    reason (for a 422). `storage_path` must be the URL's own object."""
    url = (url or "").strip()
    if not _supabase_base():
        if url and not is_inline(url):
            return MISSING_STORAGE
        if (storage_path or "").strip() or (thumbnail_url or "").strip():
            return MISSING_STORAGE
        return ""
    if is_inline(url):
        return "Upload the file to Nexus storage first - files cannot be stored inside the log."
    if not url:
        return "The file's storage link is missing."
    path = object_path(url)
    if not path_ok(path, project_id):
        return "That file is not in this job's photo storage."
    if (storage_path or "").strip() and storage_path.strip() != path:
        return "The file's storage path does not match its link."
    if (thumbnail_url or "").strip() and not url_ok(thumbnail_url, project_id):
        return "That thumbnail is not in this job's photo storage."
    return ""


def check_document_urls(urls, project_id: str) -> str:
    """'' when every submittal document link is a file in this job's storage."""
    if not isinstance(urls, list):
        return "Documents must be a list of links."
    for u in urls:
        if not isinstance(u, str) or not url_ok(u, project_id):
            return "Every document must be a file in this job's storage."
    return ""


def fetch_url(media_or_url, project_id: str | None = None) -> str:
    """The URL the SERVER may GET for a media row (or a bare URL): a signed
    URL for its construction-media object. Raises ValueError for anything
    that is not a Nexus construction-media object under the job's folder -
    the one gate every server-side fetch (Egnyte filing, thumbnails, the AI
    caption, the PDF) passes through."""
    url = getattr(media_or_url, "url", media_or_url) or ""
    pid = project_id if project_id is not None else getattr(media_or_url, "project_id", "")
    path = object_path(url)
    if not path_ok(path, pid or ""):
        raise ValueError("refused to fetch a file outside this job's photo storage")
    from routers.files import fetchable_url
    return fetchable_url(url)


# ── What a file really is (12/29/2026) ───────────────────────────────────────
# A file that comes in through the server (an outside link) is judged by its
# own first bytes, never by the type its sender wrote on it: a program sent
# as "application/pdf" was stored as a PDF.
_HEIF_BRANDS = (b"heic", b"heix", b"hevc", b"hevx", b"heim", b"heis", b"mif1", b"msf1")


def sniff(data: bytes) -> str:
    """The type a file's first bytes say it is - a PDF, a JPEG, a PNG, a WebP
    or a HEIC / HEIF photo - or '' for anything else."""
    head = bytes(data[:16] or b"")
    if head.startswith(b"%PDF-"):
        return "application/pdf"
    if head.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if head.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return "image/webp"
    if head[4:8] == b"ftyp" and head[8:12] in _HEIF_BRANDS:
        return "image/heif" if head[8:12] in (b"mif1", b"msf1") else "image/heic"
    return ""


# Past this many pixels a picture is not decoded at all (12/29/2026): a file
# of a few megabytes can unpack into gigabytes in the worker that opens it,
# and an outside link's photo goes through the same thumbnail job as the crew's.
MAX_DECODE_PIXELS = 60_000_000


def too_many_pixels(img) -> bool:
    """Is this opened (not yet decoded) picture too large to decode?"""
    w, h = getattr(img, "size", (0, 0))
    return int(w or 0) * int(h or 0) > MAX_DECODE_PIXELS
