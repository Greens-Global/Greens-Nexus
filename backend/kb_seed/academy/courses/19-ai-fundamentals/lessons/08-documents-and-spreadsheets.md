---
title: Documents and Spreadsheets
summary: Hand Claude a file and get back a finished Word, Excel, PowerPoint or PDF file that you can check.
part: Do Real Work
---

Claude does not only talk about files. It makes them. Hand it a pile of notes and get a Word memo, or a messy export and get an Excel sheet with working formulas.

## Give It the File

```figure
{"kind": "shot", "title": "What the + Button Opens", "src": "/course-shots/ai-fundamentals/plus-menu.webp", "alt": "The menu behind the plus button in the message box", "w": 406, "h": 385, "callouts": [{"x": 61, "y": 71, "w": 28, "h": 28, "text": "Press + in the message box."}, {"x": 67, "y": 109, "w": 295, "h": 28, "text": "Upload: a file or a picture from your computer."}, {"x": 67, "y": 238, "w": 295, "h": 28, "text": "Plugins: pick an app or a skill for this conversation."}, {"x": 67, "y": 303, "w": 295, "h": 28, "text": "Research: a long search with sources. It takes minutes, not seconds."}, {"x": 67, "y": 331, "w": 295, "h": 28, "text": "Memory: turn it off for a conversation you do not want remembered."}]}
```

```figure
{"kind": "asks", "title": "Then Say What You Want Back", "items": [{"icon": "file-text", "label": "Turn these notes into a one-page Word memo to our site managers.", "note": "Word"}, {"icon": "table", "label": "Clean up this list: one row per vendor, phone numbers in one format, and tell me which rows look like duplicates.", "note": "Excel"}, {"icon": "presentation", "label": "Make six slides from this report. One message per slide, and use the numbers in the report only.", "note": "PowerPoint"}]}
```

## Spreadsheets Without Surprises

A wrong number in a clean table is worse than a messy table. Ask in this order:

```figure
{"kind": "steps", "title": "A Spreadsheet You Can Trust", "items": [{"icon": "eye", "label": "Read it", "note": "What is in this file? How many rows?"}, {"icon": "list", "label": "Plan it", "note": "What will you do, before you do it?"}, {"icon": "hammer", "label": "Build it", "note": "Use formulas, not typed numbers."}, {"icon": "check-check", "label": "Prove it", "note": "Do the totals match the original?"}]}
```

Here are three made-up roofing bids, turned into an Excel file.

```figure
{"kind": "shot", "title": "Read the Answer, Not Only the File", "src": "/course-shots/ai-fundamentals/bids-answer.webp", "alt": "Claude comparing three made-up roofing bids and offering an Excel file", "w": 832, "h": 539, "callouts": [{"x": 62, "y": 152, "w": 744, "h": 144, "text": "The short version, so you can check it at a glance."}, {"x": 58, "y": 317, "w": 682, "h": 49, "text": "The most useful line: the lowest bid is lowest only because it leaves out the permit."}, {"x": 64, "y": 437, "w": 520, "h": 64, "text": "The finished Excel file. Press it to open it on the right."}]}
```

```figure
{"kind": "shot", "title": "The Finished File", "src": "/course-shots/ai-fundamentals/bids-sheet.webp", "alt": "The Excel file open in Claude with the three bids", "w": 852, "h": 331, "callouts": [{"x": 485, "y": 220, "w": 82, "h": 62, "text": "Totals are formulas, so they change when a number changes.", "at": "bottom"}, {"x": 402, "y": 240, "w": 82, "h": 21, "text": "Blank means the bid did not say. Claude did not make up a number.", "at": "in"}, {"x": 816, "y": 50, "w": 28, "h": 28, "text": "Download it, then file it in Egnyte.", "at": "bottom"}]}
```

Then check the number of rows and one total you already know. If either is off, stop and ask why.

## Long Documents

For a lease, a contract or plans, ask for something you can check:

```figure
{"kind": "asks", "title": "Ask for the Page Number", "items": [{"icon": "calendar", "label": "List every date, dollar amount and notice period, with the page number.", "note": "a lease or a contract"}, {"icon": "search", "label": "What is missing that a document like this usually has?", "note": "before you sign"}, {"icon": "copy", "label": "Compare this with last year's version. List what changed and quote both.", "note": "a renewal"}]}
```

A summary helps you read faster. It does not replace the reading when we are about to sign.

> [!NOTE]
> Finished company files belong in Egnyte with a proper name. Claude is where you make it, not where it lives.

## Try It Now

- [ ] Give Claude a real file and ask for a one-page Word version.
- [ ] Give it a spreadsheet and go through all four steps.
- [ ] Save the result in Egnyte with the date first.

## Key Points

- Ask for the finished file by name: Word, Excel, PowerPoint or PDF.
- Read, plan, build, prove.
- Check the row count and one total you know.
- File it in Egnyte when it is done.
