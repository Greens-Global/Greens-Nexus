---
title: Addresses, Names and Ports
summary: Read an IP address, know who hands it out, and tell a naming problem from a connection problem.
part: How It Connects
---

Every device on a network needs an address, a way to find others by name and a door to knock on. Most odd network problems are one of these three. This lesson makes them ordinary.

## IP Addresses

An **IP address** is a device's number on the network. Inside a building they are private numbers, which usually begin with 10, 172 or 192.168, and other buildings may use the same ones. The router has one public address that the internet sees.

A **subnet** is a group of addresses that can talk directly. To reach anything outside the group, a device sends to its **gateway**, which is the router.

## Who Hands Them Out

**DHCP** gives each device an address when it joins, along with the gateway and the name server. It is a loan, renewed again and again.

| What you see | What it usually means |
|---|---|
| An address that starts with 169.254 | The device asked and nobody answered. Check the cable, the Wi-Fi or DHCP. |
| "IP address conflict" | Two devices have the same number. One was probably typed in by hand. |
| The right kind of address, no internet | Look at the gateway or the name server. |

Printers, cameras and gate controllers need an address that does not change. Reserve it in the router and not by typing it into the device, so there is one list and no conflicts.

## Names: DNS

People use names and computers use numbers. **DNS** is the phone book that turns one into the other. When it fails, everything looks broken although the line is fine.

The test: if you can ping an address by number but not a site by name, it is DNS.

## Ports and Protocols

If the address is the building, a **port** is the door. A secure website answers on 443. A **protocol** is the language spoken behind it. A firewall decides which doors are open and to whom.

> [!TIP]
> Four numbers tell you almost everything about a device's connection: its address, its subnet mask, its gateway and its name server. Ask for these first.

## Hardware Addresses

Each network card also has a **MAC address**, set by its maker. It works only inside the building. It is how a switch knows which cable leads to which device, and how you tell two printers with the same name apart.

## Try It Now

- [ ] Find your computer's four numbers.
- [ ] Look up a website's address by its name with nslookup.
- [ ] Find the MAC address printed on one device near you.

## Key Points

- Address, subnet mask, gateway, name server: ask for these first.
- 169.254 means nobody handed out an address.
- Works by number but not by name means DNS.
- Reserve addresses in one place. Never type them in here and there.
