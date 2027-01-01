"""Intercompany balances, read from the ledger (Neil, 12/31/2026: the screen
was a hand-typed table nobody had filled in).

The chart keeps one receivable "(AR)" and one payable "(AP)" account per
related entity. What entity A's books say about B is A's balance on B's two
accounts, netted (the two sides do not always book to the same pair); B's
books say the same about A. The two agree when they add up to zero. Pure: the
route reads the ledger, this pairs it up.
"""
import re

_SUFFIX = re.compile(r"\((ar|ap)\)\s*$", re.I)
_LEGAL = {"llc", "inc", "pvt", "ltd", "limited", "private", "corporation"}
# Accounts whose title does not spell the entity's name the way the entity
# list does: GL number -> entity code.
SAME_AS = {"13502": "10000", "21502": "10000", "13504": "13000", "21504": "13000", "13505": "14000", "21505": "14000"}


def _words(name: str) -> tuple[str, ...]:
    s = _SUFFIX.sub(" ", (name or "").strip()).lower()
    s = s.replace("family limited partnership", "flp")
    s = re.sub(r"\binvestments?(?=\s*\d)", "inv", s)
    s = re.sub(r"\binv(\d)", r"inv \1", s)
    return tuple(w for w in re.findall(r"[a-z0-9]+", s) if w not in _LEGAL)


def is_intercompany(row: dict) -> bool:
    return "intercompany" in (row.get("group") or row.get("category") or "").lower()


def entity_of(account_no: str, title: str, entities: dict[str, str]) -> str:
    """The entity an account is kept for: the same words, else the one entity
    whose name starts with them. Two candidates are no answer."""
    if SAME_AS.get(account_no) in entities:
        return SAME_AS[account_no]
    want = _words(title)
    if not want:
        return ""
    names = {code: _words(name) for code, name in entities.items()}
    hits = [c for c, n in names.items() if n == want] or ([c for c, n in names.items() if n[:len(want)] == want] if len(want) > 1 else [])
    return hits[0] if len(hits) == 1 else ""


def _cents(v) -> int:
    return round(float(v or 0) * 100)


def pair_up(rows: list[dict], entities: dict[str, str]) -> dict:
    """`rows`: debit and credit per account per top-level entity (`bucket`).
    {"pairs": [...], "other": [...]} - `other` is what has no second side to
    compare: an entity's own account on its own books, and people or companies
    that keep no books here."""
    books: dict[tuple[str, str], list[dict]] = {}
    other, known = [], {}
    for r in rows:
        no, title = str(r.get("account_no") or ""), r.get("title") or ""
        if not (is_intercompany(r) or _SUFFIX.search(title)):
            continue
        cents = _cents(r.get("debit")) - _cents(r.get("credit"))
        if not cents:
            continue
        if no not in known:
            known[no] = entity_of(no, title, entities)
        about, owner = known[no], str(r.get("bucket") or "")
        line = {"account_no": no, "title": title, "balance": cents / 100}
        if about and about != owner:
            books.setdefault((owner, about), []).append(line)
        elif about or is_intercompany(r):
            other.append({**line, "entity_code": owner, "entity_name": entities.get(owner, owner), "own": bool(about)})

    def side(a, b):
        lines = sorted(books.get((a, b), []), key=lambda x: x["account_no"])
        return lines, sum(_cents(x["balance"]) for x in lines)

    pairs = []
    for a, b in {tuple(sorted(k)) for k in books}:
        (la, na), (lb, nb) = side(a, b), side(b, a)
        if not na and not nb:
            continue
        if na < nb:
            a, b, la, lb, na, nb = b, a, lb, la, nb, na
        pairs.append({
            "id": f"{a}-{b}", "from_code": a, "to_code": b, "from_name": entities.get(a, a), "to_name": entities.get(b, b),
            "due_from": na / 100, "due_to": (-nb / 100) or 0.0, "from_lines": la, "to_lines": lb, "difference": (na + nb) / 100,
        })
    pairs.sort(key=lambda p: (-abs(p["difference"]), -abs(p["due_from"]), p["id"]))
    other.sort(key=lambda o: (not o["own"], -abs(o["balance"])))
    return {"pairs": pairs, "other": other}
