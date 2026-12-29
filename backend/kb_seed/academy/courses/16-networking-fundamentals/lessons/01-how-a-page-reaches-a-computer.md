---
title: How a Page Reaches a Computer
summary: Follow one click from a laptop to the internet and back, so you know where to look when it stops.
part: How It Connects
---

"The internet is down" can mean ten different things. If you know the path a page takes, you can find the broken step in a few minutes. This lesson is that path, in plain words.

## The Path

```figure
{"kind": "steps", "title": "One Click, There and Back", "items": [{"label": "Laptop", "note": "asks for a page"}, {"label": "Wi-Fi point or cable", "note": "carries it into the building's network"}, {"label": "Switch", "note": "passes it to the right box"}, {"label": "Router", "note": "sends it out of the building"}, {"label": "Internet provider", "note": "carries it to the world"}, {"label": "The website", "note": "sends the page back the same way"}]}
```

Every step has to work. The trick is to find the last one that does.

## Inside and Outside

- The **LAN** is your building: laptops, phones, printers, cameras, gate controllers and the cables and Wi-Fi between them.
- The **WAN** is everything beyond the router: the line from the provider and the internet.

If a laptop can print but cannot open a website, the LAN works and the problem is further out. If it can do neither, look closer to the laptop.

## Packets

Data does not travel as one piece. It is cut into small **packets**, each with an address on it, and put together at the other end. Three things can go wrong with them:

| Word | What it means | What people say |
|---|---|---|
| Bandwidth | How much can pass at once | "Downloads take forever" |
| Latency | How long one packet takes | "There is a delay on the call" |
| Packet loss | Some never arrive | "The call breaks up" |

A big download needs bandwidth. A phone call needs very little of it, but it needs low latency and no loss. That is why a speed test can look perfect while calls are terrible.

## Two Small Tests

- **ping** asks "are you there?" and shows how long the answer takes. Ping the router, then an address on the internet. If the first answers and the second does not, the problem is outside.
- **traceroute** (tracert on Windows) lists each stop along the way and shows where it ends.

They change nothing, so you can always run them.

## Try It Now

- [ ] Ping your own router, then a public website. Compare the times.
- [ ] Draw the path from your desk to the internet, with the real boxes in your office.
- [ ] Run a trace to a website and count the stops.

## Key Points

- Find the last step that works.
- LAN is inside the building and WAN is outside.
- Bandwidth, latency and packet loss are three different problems.
- Ping the router first, then something outside.
