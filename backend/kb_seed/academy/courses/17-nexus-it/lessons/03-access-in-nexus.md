---
title: Access in Nexus
summary: Work out why someone cannot see a screen, and give access through a role or a group and not by exception.
teaches: Settings
docs: settings
part: People and Access
---

"I cannot see it" is one of the most common tickets. Most of the time nothing is broken: the person's role does not include it. This lesson is how access in Nexus works, so you can answer in a minute.

## Where Access Comes From

```figure
{"kind": "steps", "title": "What Decides a Person's Menu", "items": [{"label": "Company", "note": "which records they may see"}, {"label": "Job role", "note": "the usual set of modules"}, {"label": "Access Group", "note": "extras on top of the role"}, {"label": "Level", "note": "Viewer, Editor or Full"}]}
```

The role is the base. An **Access Group** adds something a few people need across roles. The level is set on the group and not on the person: **Viewer** reads, **Editor** changes, **Full** manages.

## Answer "I Cannot See It"

1. Ask what they are trying to do, and which screen they expected.
2. An administrator opens **Settings**, **People & Access**, and finds the person.
3. Read the list of modules. It shows the level and where each one comes from.
4. Compare with someone in the same job. If the coworker has it through the role, something is wrong with this person's role. If through a group, they need the group.
5. Ask the person's manager to approve. Then add the group, and say in the ticket who approved it.

If the whole job needs it, change the role once. It applies to everyone with that role right away, so be sure before you save.

## See What They See

**Act As**, in your profile menu, shows Nexus as another person sees it, with an orange bar while it is on. It is the quickest way to check a fix. Tell the person before you use it, look only at what the ticket is about, and click **Exit Act As** when you are done. Every use is recorded.

## Requests That Need a Second Look

- "Give me the same as my manager." Ask what they need to do.
- "Just make me an administrator, it is easier." No. Only a Super Administrator can, and very few people need it.
- "Give the new vendor a login." Outside people get outside access, for a set time.
- "I need to see pay." That is HR's decision and never IT's.

> [!NOTE]
> Every access change is in **Logs**, with who and when. That protects you, too.

## Try It Now

- [ ] Look at your own access and see what comes from your role and what from a group.
- [ ] Find a ticket about missing access and check how it was solved.
- [ ] Practice explaining Viewer, Editor and Full in one sentence each.

## Key Points

- Company, role, group, level. In that order.
- Compare with a coworker in the same job.
- The manager approves. IT gives it and notes it in the ticket.
- **Act As** is for checking, with the person's knowledge.
