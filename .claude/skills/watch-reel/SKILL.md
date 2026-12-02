---
name: watch-reel
description: Watch an Instagram reel, a YouTube video or a video file in the fewest tokens - one timestamped contact-sheet image plus a transcript - then judge what applies to Nexus. Use when Neil sends an instagram.com or youtube.com / youtu.be link, a video file, or says "review this video".
---

# Watch a video

Goal: see and hear a video cheaply, with no hold-ups and no questions. Output is ONE
image (12 frames, times burned in) and plain text. Never read individual frames, the
video bytes or the page HTML into context.

## Steps

1. `bash .claude/skills/watch-reel/setup.sh` - installs yt-dlp (always the latest, with
   its JS challenge solver), sherpa-onnx, Pillow and the Moonshine speech model from
   GitHub into `/root/.cache/igwatch`. Seconds when already installed. On-device
   speech-to-text: no API, never the Anthropic key.
2. Login files - fetch them from the person's private Egnyte, once per session, before
   the first link. For each of `instagram-cookies.txt` and `youtube-cookies.txt` in
   `/Private/<egnyte username>/Claude/` (Egnyte `whoami` gives the username; Neil's is
   `/Private/neil/Claude/`): call Egnyte `get_download_url`, then
   `curl -sS -H "Authorization: OneTimeDownload <token>" -o /root/.cache/igwatch/<name> "<url>"`
   and `chmod 600` it. Never `cat`, print, summarize, commit or copy a login file
   anywhere else, never read it with `get_file_content`, and never send it anywhere but
   the site it belongs to. A missing file is fine - carry on without it.
3. `python3 /root/.cache/igwatch/igwatch.py "<link or file>" <scratchpad>/<id>` prints
   one JSON line (mode, duration, sheet path, title, uploader, caption / description)
   and the transcript (`transcript.txt` beside the sheet).
4. Read the one `sheet.jpg`. If on-screen text matters and is too small, pull only that
   frame at full size with ffmpeg - never all of them.

## What each kind of link gives

- **Instagram**: needs `instagram-cookies.txt` (Instagram sends anonymous cloud
  requests to its login page). Exit code 2 with "login" in the error = the file is
  missing or Instagram signed it out: ask Neil once to export a fresh one into the
  Egnyte folder (Chrome extension "Get cookies.txt LOCALLY" on instagram.com, Export),
  then carry on.
- **YouTube**: with `youtube-cookies.txt` the full video (480p at most). Without it, or
  when YouTube refuses the download ("confirm you're not a bot"), the tool falls back by
  itself to the video's own captions plus YouTube's thumbnail strip - `mode` says
  `youtube-fallback`, and the frames are small: fine for what is on screen, not for
  reading text. Say so if text on screen matters.
- **A file** (attached by Neil, any format ffmpeg reads): always works, no login.

Words come from the video's captions when it has them, else on-device speech-to-text.

## Network

The `greens-nexus` environment has unrestricted network access (Neil, 12/02/2026), so
the video servers (`*.googlevideo.com`, `*.cdninstagram.com`, `*.fbcdn.net`) are
reachable. Never fake an app's headers, use third-party downloader sites, or try to get
around a login or bot check in any other way.

## Long videos

12 frames is the budget for any length. For a long YouTube video read
`transcript.txt` in sections, and pull an extra frame only where the words point at
something on screen.

## Then

Map each idea to what Nexus already has (CLAUDE.md) before proposing anything, check
it against Neil's standing decisions (no "Claude rectangle" design, AI off, one
"+ New", sheets from the right), and plan with before / after mockups before code.
