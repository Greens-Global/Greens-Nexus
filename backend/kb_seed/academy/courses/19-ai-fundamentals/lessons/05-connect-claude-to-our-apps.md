---
title: Connect Claude to Our Apps
summary: Give Claude your mail, files, Nexus and Cubby once, so it answers from your work and not from a guess.
part: Connect Your Work
---

Out of the box, Claude knows the world and nothing about your day. A connector changes that: it lets Claude read, and sometimes act in, an app you already use.

## What a Connector Can See

Your own access and nothing more. If you cannot open a folder in Egnyte, neither can Claude. Your coworkers do not see your mail because you connected it.

```figure
{"kind": "steps", "title": "What Happens When You Ask", "items": [{"icon": "message", "label": "You ask", "note": "in your own words"}, {"icon": "plug", "label": "Claude picks the app", "note": "or the one you name"}, {"icon": "shield-check", "label": "The app checks you", "note": "your sign-in, your access"}, {"icon": "eye", "label": "Claude answers", "note": "open the source before you rely on it"}]}
```

## Connect One, Step by Step

```figure
{"kind": "screen", "app": "claude", "module": "Plugins", "parts": [{"kind": "list", "title": "From Greens Global", "items": [{"label": "Microsoft 365", "note": "Outlook, calendar, Teams, OneDrive", "badge": "Connected", "tone": "ok"}, {"label": "Greens Nexus", "note": "Tasks, tickets, schedule, approvals", "badge": "Connect", "n": 2}, {"label": "Egnyte", "note": "Company files", "badge": "Connect"}, {"label": "Cubby Storage MCP", "note": "Units and rentals", "badge": "Connect"}]}], "callouts": [{"n": 1, "text": "Open Plugins in the left menu, then show only connectors."}, {"n": 2, "text": "Choose the app and press Connect. Sign in with your Greens account."}]}
```

1. Check the bottom left corner. It must say Greens Global, not Personal.
2. Open **Plugins** and show only connectors.
3. Choose the app and press **Connect**. On some screens the button says **Add**.
4. Sign in with your work account.
5. Ask one question only that app can answer.

Or just ask for something that lives in one of our apps. Claude offers the button.

```figure
{"kind": "shot", "title": "Claude Offers the Connection", "src": "/course-shots/ai-fundamentals/connect.webp", "alt": "Claude showing a Connect button for Egnyte after a request to search Egnyte", "w": 820, "h": 362, "callouts": [{"x": 228, "y": 20, "w": 570, "h": 45, "text": "Ask for what you need and name the app."}, {"x": 707, "y": 251, "w": 76, "h": 30, "text": "Press Connect and sign in with your Greens account.", "at": "right"}, {"x": 693, "y": 300, "w": 90, "h": 28, "text": "Not now? Skip, and connect it later."}]}
```

> [!WARNING]
> Connect company apps to the Greens Global account only, never to a personal one.

## Which Ones to Connect

```figure
{"kind": "asks", "title": "Connect It, Then Ask It This First", "items": [{"icon": "mail", "label": "What is on my calendar tomorrow, and what should I read before it?", "note": "Microsoft 365, for everyone"}, {"icon": "list-checks", "label": "What do I owe anyone this week?", "note": "Greens Nexus, for everyone"}, {"icon": "folder", "label": "Find our newest signed roofing contract and give me the path.", "note": "Egnyte, for anyone with company files"}, {"icon": "building", "label": "Which unit sizes are full at Temecula?", "note": "Cubby Storage MCP, for Operations and Accounting"}, {"icon": "credit-card", "label": "Which of my charges are missing a receipt?", "note": "Ramp, for Accounting and card holders"}]}
```

GitHub is for IT. Skip the Google connectors unless you use a Google account at work.

## If It Will Not Connect

```figure
{"kind": "icons", "items": [{"icon": "search", "label": "It is not in the list", "note": "press Request on its page, or send IT a ticket"}, {"icon": "user-cog", "label": "Microsoft asks for an administrator", "note": "stop, and send IT a picture of the message"}, {"icon": "repeat", "label": "It worked last week", "note": "disconnect it, then connect it again"}]}
```

## Try It Now

- [ ] Connect Microsoft 365 and ask what is on your calendar tomorrow.
- [ ] Connect Greens Nexus and ask what is waiting on you.
- [ ] Open one thing Claude named and check that it is right.

## Key Points

- A connector works as you, with your access and nothing more.
- Check for Greens Global before you connect anything.
- Start with Microsoft 365 and Greens Nexus.
- Open the source before you act on an answer.
