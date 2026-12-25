"""Courses name what is on the screen (Neil, 12/24/2026: the courses must be
"connected to the content in documentation and nexus overall", and "as nexus
updates these courses should update so they stay current").

A lesson or a Library page of the Academy package writes a screen name -
a button, a tab, a menu, a module - in bold Title Case: **Review & Sign**,
**Push to This Device**. Every such name must be one the app itself still
uses: it is looked for, as written, in the frontend's own source. A pull
request that renames a button therefore cannot pass until the lesson that
teaches it says the new name, in the same pull request.

A bold Title Case phrase that is NOT a screen name (a place on a storage
site, a habit, a heading in a sentence) is listed once in
`kb_seed/academy/names_not_in_nexus.txt`, one a line.
"""
from __future__ import annotations

import re
from pathlib import Path

ROOT = Path(__file__).parent / "kb_seed" / "academy"
ALLOWED = ROOT / "names_not_in_nexus.txt"
FRONTEND = Path(__file__).parent.parent / "frontend" / "src"

_SMALL = {"a", "an", "the", "and", "or", "of", "to", "in", "on", "for", "with", "by", "at", "as", "is", "it", "my", "this", "all", "from", "up", "out", "not", "no"}
_BOLD = re.compile(r"\*\*([^*\n]+?)\*\*")
_FENCE = re.compile(r"```.*?```", re.S)
_WORD = re.compile(r"[A-Za-z][A-Za-z']*")


def is_name(bold: str) -> bool:
    """Title Case, six words at most: how a lesson writes a screen name."""
    words = _WORD.findall(bold)
    if not words or len(words) > 6 or not words[0][0].isupper():
        return False
    return all(w[0].isupper() or w.lower() in _SMALL for w in words)


def names_in(md: str) -> set[str]:
    """The screen names a lesson's words use (figures are data, not prose)."""
    out = set()
    for b in _BOLD.findall(_FENCE.sub("", md)):
        b = b.strip().rstrip(".:,;")
        if is_name(b):
            out.add(b)
    return out


def package_names(root: Path = ROOT) -> dict[str, set[str]]:
    """{file, relative to the package: the names it uses}."""
    out = {}
    for f in sorted(list(root.glob("courses/*/lessons/*.md")) + list(root.glob("pages/*.md"))):
        names = names_in(f.read_text(encoding="utf-8"))
        if names:
            out[str(f.relative_to(root))] = names
    return out


def app_text(frontend: Path = FRONTEND) -> str:
    """Everything the app can put on a screen: its own source, tests left out."""
    parts = []
    for f in frontend.rglob("*"):
        if f.suffix in (".jsx", ".js") and ".test." not in f.name and f.is_file():
            parts.append(f.read_text(encoding="utf-8", errors="ignore"))
    return "\n".join(parts).replace("&amp;", "&").replace("&apos;", "'").replace("\u2019", "'")


def allowed(path: Path = ALLOWED) -> set[str]:
    if not path.exists():
        return set()
    return {ln.strip() for ln in path.read_text(encoding="utf-8").splitlines() if ln.strip() and not ln.startswith("#")}


def missing(root: Path = ROOT, frontend: Path = FRONTEND, allow: set[str] | None = None) -> list[str]:
    """One line for every name a file uses that the app no longer has."""
    app = app_text(frontend)
    allow = allowed() if allow is None else allow
    out = []
    for file, names in package_names(root).items():
        for n in sorted(names):
            if n not in allow and n not in app:
                out.append(f"{file}: **{n}** is not on any Nexus screen. If the name changed, say the new one in the lesson; "
                           f"if it is not a screen name, add it to kb_seed/academy/names_not_in_nexus.txt")
    return out


_DOC_ID = re.compile(r"^\s{4}id: '([a-z0-9-]+)', name:", re.M)
_FRONT = re.compile(r"\A---\n(.*?)\n---\n", re.S)


def doc_ids(frontend: Path = FRONTEND) -> set[str]:
    """The ids of Documentation's pages (support/docsContent.js)."""
    return set(_DOC_ID.findall((frontend / "support" / "docsContent.js").read_text(encoding="utf-8", errors="ignore")))


def lesson_docs(root: Path = ROOT) -> dict[str, list[str]]:
    """{lesson file: the Documentation pages its front matter `docs:` names}."""
    out = {}
    for f in sorted(root.glob("courses/*/lessons/*.md")):
        m = _FRONT.match(f.read_text(encoding="utf-8"))
        for ln in (m.group(1).splitlines() if m else []):
            if ln.startswith("docs:"):
                out[str(f.relative_to(root))] = [d.strip() for d in ln[5:].split(",") if d.strip()]
    return out


def missing_docs(root: Path = ROOT, frontend: Path = FRONTEND) -> list[str]:
    """One line for every Documentation page a lesson names that the guide does not have."""
    have = doc_ids(frontend)
    return [f"{file}: docs names '{d}', which is not a Documentation page (frontend/src/support/docsContent.js)"
            for file, docs in lesson_docs(root).items() for d in docs if d not in have]
