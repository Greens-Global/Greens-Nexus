---
title: Keep the Network Safe
summary: Separate what should not mix, close what does not need to be open, and look after the devices everyone forgets.
teaches: IT
docs: it
part: Keep It Working
---

A network where everything can reach everything is one bad click away from a very bad day. Safety here is mostly tidiness: separate things, close doors and keep software current. This lesson is how.

## Separate With VLANs

A **VLAN** splits one set of cables and switches into several networks that cannot see each other unless you allow it.

| Network | Who is on it | What it may reach |
|---|---|---|
| Staff | Company laptops and phones | Company systems and the internet |
| Guest | Visitors and tenants | The internet only |
| Devices | Cameras, printers, gate controllers | Only what each one needs |
| Payments | Card readers | The payment company only |

If a camera is attacked, the attacker is stuck with other cameras. If a guest's laptop is infected, it never meets a company one.

## The Firewall

The firewall sits in the router. Its best rule is the simplest: nothing comes in unless we decided it should. When you add a rule, write down who asked, why and until when. Go through the list twice a year and remove what nobody can explain.

**Port forwarding** opens a door from the whole internet to one device inside. It is how many small companies are attacked. If someone needs to reach something from outside, use a **VPN** or the maker's own secure service, with a second step to sign in.

## The Devices Everyone Forgets

Cameras, recorders, printers, door controllers and storage boxes are computers too. They run for years with the password from the box.

- [ ] Change the default password before you connect it.
- [ ] Update its firmware, and check again every quarter.
- [ ] Put it on the devices network.
- [ ] Turn off remote access you do not use.
- [ ] Replace it when the maker stops sending updates.

## Watch It

You cannot protect what you do not know about. Look at the list of connected devices once a month, and find out what each unknown one is. Read the alerts, and turn off the ones that never matter, so you notice the one that does.

> [!WARNING]
> Test security only on networks you are responsible for, with permission in writing. Scanning someone else's network can be a crime, even if you mean well.

## Try It Now

- [ ] List the networks at one site and say what each is for.
- [ ] Find one firewall rule nobody can explain and ask about it.
- [ ] Check one camera or printer for a firmware update.

## Key Points

- Guests, devices and payments each stay on their own.
- Nothing comes in unless someone decided it should.
- Do not forward ports. Use a VPN with a second step.
- Cameras and printers are computers. Update them.
