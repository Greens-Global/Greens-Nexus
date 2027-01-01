"""What changed between two versions of the Employee Handbook, policy by policy
(Neil, 12/31/2026: "track all revisions made and be very very clear as we make
updates what the revisions are"). Read from the published versions themselves,
which are never changed, so nothing can be left out of the history.
"""
from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from difflib import SequenceMatcher

import kb_blocks

_NUMBER = re.compile(r"^section\s+\d+\s*:\s*", re.I)
SAME, ADDED, REMOVED = "", "+", "-"


@dataclass
class _Policy:
    section: str
    title: str                                   # "" = the text under the section's own heading
    at: int = 0
    lines: list[str] = field(default_factory=list)
    shape: list = field(default_factory=list)    # the same text with its look: formatting, links, pictures


def _bare(section: str) -> str:
    """A section put in between renumbers the rest. That changes none of them."""
    return _NUMBER.sub("", section).strip().lower()


def _lines(node: dict) -> list[str]:
    kids = [c for c in node.get("content") or [] if isinstance(c, dict)]
    if node.get("type") == "tableRow":
        return [" | ".join(" ".join(kb_blocks.node_text(c).split()) for c in kids)]
    if node.get("type") in ("table", "bulletList", "orderedList", "listItem", "blockquote"):
        return [line for c in kids for line in _lines(c)]
    return [" ".join(t.split()) for t in kb_blocks.node_text(node).split("\n") if t.strip()]


def _plain(node):
    """Without the empty settings an editor writes and another does not."""
    if isinstance(node, dict):
        return {k: v for k, v in ((k, _plain(v)) for k, v in node.items()) if v not in (None, "", False, [], {})}
    return [_plain(n) for n in node] if isinstance(node, list) else node


def _policies(doc: dict) -> list[_Policy]:
    out: list[_Policy] = []
    for b in doc.get("content") or []:
        level = int((b.get("attrs") or {}).get("level") or 2) if b.get("type") == "heading" else 0
        text = " ".join(kb_blocks.node_text(b).split()) if level else ""
        if level and not text:
            continue
        if level == 1:
            out.append(_Policy(text, "", len(out)))
            continue
        if not out:
            out.append(_Policy("Introduction", "", 0))
        if level == 2:
            out.append(_Policy(out[-1].section, text, len(out)))
            continue
        out[-1].lines += _lines(b)
        out[-1].shape.append(_plain(b))
    return out


def _words(old: str, new: str) -> list[list[str]]:
    a, b = re.findall(r"\S+\s*", old), re.findall(r"\S+\s*", new)
    parts: list[list[str]] = []
    for op, i, i2, j, j2 in SequenceMatcher(None, [w.strip() for w in a], [w.strip() for w in b], autojunk=False).get_opcodes():
        if op == "equal":
            parts.append([SAME, "".join(b[j:j2])])
            continue
        if i2 > i:
            parts.append([REMOVED, "".join(a[i:i2])])
        if j2 > j:
            parts.append([ADDED, "".join(b[j:j2])])
    return parts


def _paragraphs(old: list[str], new: list[str]) -> list[list[list[str]]]:
    """The changed paragraphs only, each as [[op, words], ...]. One that was
    reworded reads as one paragraph with its words marked."""
    out = []
    for op, i, i2, j, j2 in SequenceMatcher(None, old, new, autojunk=False).get_opcodes():
        if op == "equal":
            continue
        at = j
        for line in old[i:i2]:
            like = [(SequenceMatcher(None, line.split(), new[k].split(), autojunk=False).ratio(), -k) for k in range(at, j2)]
            best, k = max(like, default=(0, 0))
            if best < 0.5:
                out.append([[REMOVED, line]])
                continue
            out += [[[ADDED, t]] for t in new[at:-k]]
            out.append(_words(line, new[-k]))
            at = -k + 1
        out += [[[ADDED, t]] for t in new[at:j2]]
    return out


def _renamed_sections(old: list[_Policy], new: list[_Policy]) -> dict[str, str]:
    """Old section -> its new name, when most of its policies are still together under another one."""
    def by_section(rows):
        out: dict[str, set] = {}
        for p in rows:
            out.setdefault(_bare(p.section), set()).add(p.title.lower() or tuple(p.lines))
        return out
    before, after = by_section(old), by_section(new)
    names: dict[str, str] = {}
    for gone in [s for s in before if s not in after]:
        fresh = [s for s in after if s not in before and s not in names.values()]
        best = max(fresh, key=lambda s: len(before[gone] & after[s]), default=None)
        if best and len(before[gone] & after[best]) * 2 > len(before[gone]):
            names[gone] = best
    return names


def changes(old: dict, new: dict) -> list[dict]:
    """[{section, policy, kind, was, text}] in the order of the new handbook.
    kind: added | removed | changed (words) | moved (same words, another name
    or place) | look (formatting, a link or a picture) | order."""
    a, b = _policies(old), _policies(new)
    names = _renamed_sections(a, b)
    sec = lambda p: names.get(_bare(p.section), _bare(p.section))  # noqa: E731
    left, pair = list(a), {}
    for same in (lambda o, n: (sec(o), o.title.lower()) == (_bare(n.section), n.title.lower()),   # the same place
                 lambda o, n: bool(n.title) and o.title.lower() == n.title.lower(),               # another section
                 lambda o, n: bool(n.lines) and o.lines == n.lines):                              # another name
        for n in b:
            if n.at in pair:
                continue
            hit = next((o for o in left if same(o, n)), None)
            if hit:
                pair[n.at] = hit
                left.remove(hit)
    places = {s: i for i, s in reversed(list(enumerate(_bare(p.section) for p in b)))}
    rows, seen = [], {}
    told = set()

    def row(p, kind, was="", text=(), at=None):
        rows.append((places.get(_bare(p.section) if at is None else at, len(b)), p.at, {"section": p.section, "policy": p.title, "kind": kind, "was": was, "text": list(text)}))

    for n in b:
        o, s = pair.get(n.at), _bare(n.section)
        if o is None:
            if n.title or n.lines:
                row(n, "added", text=[[[ADDED, t]] for t in n.lines])
            continue
        was = ""
        if sec(o) != s:
            was = " - ".join(x for x in (o.section, o.title) if x)
        elif o.title != n.title:
            was = o.title
        elif not n.title and _bare(o.section) != s:
            was = o.section
        if o.lines != n.lines:
            row(n, "changed", was, _paragraphs(o.lines, n.lines))
        elif was:
            row(n, "moved", was)
        elif json.dumps(o.shape, sort_keys=True) != json.dumps(n.shape, sort_keys=True):
            row(n, "look")
        if sec(o) == s:
            if o.at < seen.get(s, -1) and s not in told:
                told.add(s)
                row(_Policy(n.section, "", n.at), "order")
            seen[s] = max(o.at, seen.get(s, -1))
    for o in left:
        if o.title or o.lines:
            row(o, "removed", text=[[[REMOVED, t]] for t in o.lines], at=sec(o))
    return [r for _place, _at, r in sorted(rows, key=lambda x: x[:2])]


def heading_changes(old_title: str, new_title: str, old_line: str, new_line: str) -> list[dict]:
    """The title and the line under it, in the same shape."""
    return [{"section": name, "policy": "", "kind": "changed", "was": "", "text": [_words(was or "", now or "")]}
            for name, was, now in (("Title", old_title, new_title), ("Line Under the Title", old_line, new_line)) if (was or "") != (now or "")]
