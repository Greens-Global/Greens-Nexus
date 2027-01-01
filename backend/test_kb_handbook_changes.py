"""What changed between two handbooks (kb_handbook_changes.py). Made-up wording only."""
import kb_blocks as b
from kb_handbook_changes import changes


def book(*sections):
    """("Section 1: Hours", "text under it", {"Policy": [paragraphs]})"""
    out = []
    for name, lead, policies in sections:
        out.append(b.heading(name, 1))
        out += [b.paragraph(lead)] if lead else []
        for title, lines in policies.items():
            out += [b.heading(title, 2)] + [b.paragraph(t) for t in lines]
    return {"type": "doc", "content": out}


HOURS = ("Section 1: Hours", "", {"Breaks": ["Ten minutes each.", "Ask your manager."], "Lunch": ["Half an hour."]})
PAY = ("Section 2: Pay", "", {"Payday": ["Every other Friday."], "Advances": ["We do not give advances."]})


def said(old, new):
    return [(r["section"], r["policy"], r["kind"], r["was"]) for r in changes(old, new)]


def test_the_same_handbook_has_no_changes_and_a_new_number_is_not_one():
    assert changes(book(HOURS, PAY), book(HOURS, PAY)) == []
    got = said(book(HOURS, PAY), book(HOURS, ("Section 2: Safety", "", {"Fire": ["Leave the building."]}), ("Section 3: Pay", *PAY[1:])))
    assert got == [("Section 2: Safety", "Fire", "added", "")]


def test_words_are_marked_inside_their_paragraph():
    new = ("Section 1: Hours", "", {"Breaks": ["Fifteen minutes each.", "Breaks are paid.", "Ask your manager."], "Lunch": ["Half an hour."]})
    [row] = changes(book(HOURS), book(new))
    assert row["text"] == [[["-", "Ten "], ["+", "Fifteen "], ["", "minutes each."]], [["+", "Breaks are paid."]]]


def test_removed_renamed_and_moved_policies_are_told_apart():
    new = book(("Section 1: Hours", "", {"Rest Periods": ["Ten minutes each.", "Ask your manager."]}),
               ("Section 2: Pay", "", {"Payday": ["Every other Friday."], "Lunch": ["Half an hour."]}))
    assert said(book(HOURS, PAY), new) == [
        ("Section 1: Hours", "Rest Periods", "moved", "Breaks"),
        ("Section 2: Pay", "Lunch", "moved", "Section 1: Hours - Lunch"),
        ("Section 2: Pay", "Advances", "removed", "")]


def test_a_section_with_a_new_name_is_one_change():
    assert said(book(HOURS, PAY), book(HOURS, ("Section 2: Wages", *PAY[1:]))) == [("Section 2: Wages", "", "moved", "Section 2: Pay")]


def test_order_and_formatting_are_said_too():
    turned = ("Section 2: Pay", "", dict(reversed(list(PAY[2].items()))))
    assert said(book(PAY), book(turned)) == [("Section 2: Pay", "", "order", "")]
    bold = book(HOURS)
    bold["content"][2]["content"][0]["marks"] = [{"type": "bold"}]
    assert said(book(HOURS), bold) == [("Section 1: Hours", "Breaks", "look", "")]


def test_a_table_is_compared_row_by_row():
    def table(hours):
        cell = lambda t: {"type": "tableCell", "content": [b.paragraph(t)]}  # noqa: E731
        return {"type": "doc", "content": [b.heading("Hours", 1), {"type": "table", "content": [
            {"type": "tableRow", "content": [cell("Shift"), cell("Breaks")]}, {"type": "tableRow", "content": [cell(hours), cell("One")]}]}]}
    [row] = changes(table("Six"), table("Seven"))
    assert [p for part in row["text"] for p in part if p[0]] == [["-", "Six "], ["+", "Seven "]]
