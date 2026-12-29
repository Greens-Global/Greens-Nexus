---
title: The Boxes in the Closet
summary: Recognize the modem, router, switch and patch panel, and keep a closet the next person can understand.
teaches: IT
docs: it
part: How It Connects
---

Open a network closet for the first time and it is a wall of cables. Learn five boxes and it becomes a map. This lesson is what each one does and how to leave the closet better than you found it.

## The Five Boxes

| Box | Its one job |
|---|---|
| Modem | Speaks the provider's language on their line |
| Router or gateway | Joins the building to the internet, and guards the door |
| Switch | Connects the wired devices inside |
| Access point | Turns the wired network into Wi-Fi |
| Patch panel | Ends the cables from the walls, so nothing is plugged and unplugged on the wall cable itself |

A battery unit, called a **UPS**, sits below them. It keeps everything alive through a short power cut, and shuts it down cleanly in a long one. Its battery wears out after a few years. Test it before the storm.

## Power Over the Cable

Many switches send power along with the data, called **PoE**. Cameras, phones and access points need no other plug. It also gives you a trick: turn a port off and on from your desk, and you have restarted the camera without a ladder.

A switch has only so much power to share. If a new camera makes an old one restart, that is what ran out.

## Cables

Use Cat 6 for new runs and keep any run under 100 meters (328 feet). Keep it away from power lines and fluorescent lights. Most "strange" problems on a wired device are a damaged cable or a worn plug, so swap the cable before you suspect the switch.

## Keep It Readable

- [ ] Label **both** ends of every cable, with the room and the port.
- [ ] Keep a drawing and a list of ports, and update it the same day.
- [ ] Use short cables in the rack, one color for each purpose.
- [ ] Leave the closet locked, cool and empty of boxes.
- [ ] Take a photo before you change anything.

> [!WARNING]
> Never unplug a cable to "see what it does". It may be the gate, the alarm or the phones. Trace it, read the label, or ask first.

## Seeing It From Your Desk

The **IT** module in Nexus shows every site's network on one page: which devices are online, which need firmware and which connections had trouble. Changes are made in the network's own tool, with **Open in UniFi**.

## Try It Now

- [ ] Find each of the five boxes in one closet.
- [ ] Pick one unlabeled cable, trace it and label both ends.
- [ ] Open **IT** in Nexus and look at one site.

## Key Points

- Modem, router, switch, access point, patch panel.
- PoE carries power and data, and lets you restart a device from afar.
- Swap the cable first.
- Label both ends, and take a photo before you touch anything.
