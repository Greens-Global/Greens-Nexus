"""Storage object paths and upload types a client hands us (12/09/2026).

A path a client sends back to us (a receipt it staged, an Ask HR file) ends
up in a storage URL signed or copied with the SERVICE key. httpx collapses
'.' / '..' segments in a URL, so `reimbursements/<me>/../../esign/x/final.pdf`
passed a plain prefix check and signed ANY object in any bucket. Every such
path goes through `safe_object_path` - when it is saved AND again when it is
used (rows saved before the check) - and through `quoted` when it is put in a
URL.

An upload's stored Content-Type is what the BYTES are (`sniff_upload_type`),
never what the client said: a file served back from storage with a
client-chosen type (text/html, image/svg+xml) would run in the storage
origin.
"""
import re
from urllib.parse import quote

_CONTROL = re.compile(r"[\x00-\x1f\x7f]")


def safe_object_path(path: str, prefix: str = "") -> bool:
    """True when `path` is a plain object key - no '.' / '..' segment, no
    backslash, no '%' (no encoded dot or slash), no empty segment, no leading
    slash, no query / fragment, no control character - and, given `prefix`,
    starts with it and names something under it."""
    p = path if isinstance(path, str) else ""
    if not p or len(p) > 1000:
        return False
    if p.startswith("/") or "\\" in p or "%" in p or "//" in p or "?" in p or "#" in p:
        return False
    if _CONTROL.search(p):
        return False
    if any(seg in ("", ".", "..") for seg in p.split("/")):
        return False
    if prefix and (not p.startswith(prefix) or len(p) <= len(prefix)):
        return False
    return True


def quoted(path: str) -> str:
    """The path as it goes into a storage URL."""
    return quote(path, safe="/")


def sniff_upload_type(data: bytes) -> str:
    """The Content-Type to store an upload under, read from its first bytes:
    a PDF or a common photo type, else application/octet-stream (a download,
    never rendered)."""
    head = bytes(data[:32] or b"")
    if head.startswith(b"%PDF-"):
        return "application/pdf"
    if head.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if head.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if head[:6] in (b"GIF87a", b"GIF89a"):
        return "image/gif"
    if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return "image/webp"
    if head[4:8] == b"ftyp":
        brand = head[8:12]
        if brand in (b"heic", b"heix", b"heim", b"heis", b"hevc", b"hevx", b"mif1", b"msf1"):
            return "image/heic"
        if brand in (b"avif", b"avis"):
            return "image/avif"
    return "application/octet-stream"
