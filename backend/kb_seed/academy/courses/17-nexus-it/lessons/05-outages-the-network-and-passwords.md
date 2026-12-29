---
title: Outages, the Network and Passwords
summary: Watch the network, tell everyone early when something breaks, and keep shared logins out of chats and notes.
teaches: IT, What's New, Passwords
docs: it, whats-new, credential-vault
part: Equipment and Outages
---

Two things turn a small problem into a big one: nobody was told, or nobody could find the password. Nexus has a place for each. This lesson is how to use them well.

## Watch the Network

**IT** opens on the **Network Dashboard**, one card for each site:

| Dot | What it means |
|---|---|
| Green | All is well |
| Orange | A firmware update or a critical alert |
| Red | A device is offline, or the internet has a problem |

Click the line above the sites to list every problem. Click a site to see its connections and devices. Nexus only shows the network, so changes are made with **Open in UniFi**.

Plan firmware updates for a quiet hour, one site at a time, and never on the last day of the month, when Accounting is closing and sites are busiest.

## Post It Before They Ask

When something is down, post it under **What's New**, **Status**:

1. Click **+ New** and pick **Incident**, or **Planned Window** for work you have scheduled.
2. Say what is affected, what still works, and when you will post again.
3. Update it at the time you said, even if the news is "still working on it".
4. Mark it fixed when it is, and say in a sentence what happened.

People see it in the Help panel and on the ticket form, and press **Me Too** instead of filing a ticket. Everyone who pressed it gets one bell when it is fixed.

## Shared Logins Live in Passwords

Company logins belong in **Passwords**, on the Dashboard. Each has an owner, says who can open it, and records every copy.

- [ ] Add a login the day you create it, with an owner and a backup owner.
- [ ] Use **Generate** for the password.
- [ ] Share it with a department or a group and not with a list of people.
- [ ] Share outside your department only for a set time.
- [ ] Change it when someone who knew it leaves.

Never put a login in a chat, a ticket, a spreadsheet or a how-to page. If you find one there, change the password first, then remove it from the page. Removing it alone is not enough: everyone who read the page still knows it.

## Try It Now

- [ ] Open **IT** and find one device that needs an update.
- [ ] Read the last incident under **Status**. Would a site manager understand it?
- [ ] Open **Passwords** and check that a login you own has a backup owner.

## Key Points

- Red first. Updates in a quiet hour, one site at a time.
- Post what is affected, what works and when you will post again.
- Every shared login has an owner, a backup and a place in **Passwords**.
- A password in a page is leaked. Change it first, then remove it.
