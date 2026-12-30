---
title: Connect Claude to Our Apps
summary: Give Claude your mail, files, Nexus and Cubby once, so it answers from your work and not from a guess.
part: Connect Your Work
---

Out of the box, Claude knows the world and nothing about your day. A **connector** changes that: it lets Claude read, and sometimes act in, an app you already use, as you. Ten minutes here saves you copying and pasting for the rest of the year.

## What a Connector Can See

A connector carries your own access and nothing more. If you cannot open a folder in Egnyte, Claude cannot open it for you. Your coworkers do not see your mail because you connected it, and you do not see theirs.

```figure
{"kind": "steps", "title": "What Happens When You Ask", "items": [{"label": "You ask", "note": "in your own words"}, {"label": "Claude picks the app", "note": "or the one you name"}, {"label": "The app checks you", "note": "your sign-in, your access"}, {"label": "Claude answers", "note": "open the source before you rely on it"}]}
```

## Connect One, Step by Step

```figure
{"kind": "screen", "app": "claude", "module": "Plugins", "parts": [{"kind": "list", "title": "From Greens Global", "items": [{"label": "Microsoft 365", "note": "Outlook, calendar, Teams, OneDrive", "badge": "Connected", "tone": "ok"}, {"label": "Greens Nexus", "note": "Tasks, tickets, schedule, approvals", "badge": "Connect", "n": 2}, {"label": "Egnyte", "note": "Company files", "badge": "Connect"}, {"label": "Cubby Storage MCP", "note": "Units and rentals", "badge": "Connect"}]}], "callouts": [{"n": 1, "text": "Open Plugins in the left menu, then show only connectors."}, {"n": 2, "text": "Choose the app and press Connect. Sign in with your Greens account."}]}
```

1. In Claude, check the bottom left corner. It must say Greens Global, not Personal.
2. Open **Plugins** in the left menu and filter the list to connectors.
3. Choose the app and press **Connect**. On some screens the button says **Add**.
4. Sign in with your work account, the same one you use for that app.
5. Come back to Claude and ask it one question only that app can answer.

> [!WARNING]
> Connect company apps to the Greens Global account only. Never connect them to a personal Claude account, even one you pay for.

## Or Let Claude Offer It

You can also just ask for something that lives in one of our apps. If the app is not connected yet, Claude shows you the button.

```figure
{"kind": "shot", "title": "Claude Offers the Connection", "src": "/course-shots/ai-fundamentals/connect.webp", "alt": "Claude showing a Connect button for Egnyte after a request to search Egnyte", "w": 820, "h": 362, "callouts": [{"x": 228, "y": 20, "w": 570, "h": 45, "text": "Ask for what you need and name the app."}, {"x": 707, "y": 251, "w": 76, "h": 30, "text": "Press Connect and sign in with your Greens account.", "at": "right"}, {"x": 693, "y": 300, "w": 90, "h": 28, "text": "Not now? Skip, and connect it later."}]}
```

## Which Ones to Connect

| Connector | Who needs it | Ask it this first |
|---|---|---|
| Microsoft 365 | Everyone | What is on my calendar tomorrow, and what should I read before it? |
| Greens Nexus | Everyone | What do I owe anyone this week? |
| Egnyte | Everyone with company files | Find our newest signed roofing contract and give me the path. |
| Cubby Storage MCP | Operations and Accounting | Which unit sizes are full at Temecula? |
| Ramp | Accounting and card holders | Which of my charges are missing a receipt? |
| GitHub | IT only | What changed in Nexus this week? |

The Google connectors are there for people who use a Google account at work. Most of us use Microsoft 365, so skip them.

## If It Will Not Connect

- The app is not in the list: press Request on its page, or raise a ticket with IT.
- Microsoft asks for an administrator: stop there and send IT a ticket with a picture of the message.
- It worked last week and not today: open the connector, disconnect it, and connect it again.

## Try It Now

- [ ] Connect Microsoft 365 and ask what is on your calendar tomorrow.
- [ ] Connect Greens Nexus and ask what is waiting on you.
- [ ] Open one thing Claude named and check that it is right.

## Key Points

- A connector works as you, with your access and nothing more.
- Check for Greens Global in the corner before you connect anything.
- Start with Microsoft 365 and Greens Nexus. Add the rest when your job needs them.
- Always open the source before you act on an answer.
