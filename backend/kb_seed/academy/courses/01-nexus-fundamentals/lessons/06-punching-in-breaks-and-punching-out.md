---
title: Punch In, Break, Punch Out
summary: Run every shift on the Time Clock so your hours are right the first time.
part: Get Paid Correctly
teaches: Time Clock
docs: workday
---

If you are hourly, your punches are your pay record. Punch in, start and end every break, and punch out yourself, every shift, and your Time Sheet is right the first time. This lesson covers the buttons and what to do when a punch goes wrong. Salaried with no Time Clock? Skim this lesson.

## The Buttons

The Time Clock sits at the top of the **Workday** Overview, at the foot of the left menu on a computer, and on a phone at the top of the menu and on Home. It only shows the buttons that make sense right now:

| You are | You see | What it does |
|---|---|---|
| Off the clock | **Punch In** | Starts your shift. |
| On the clock | **Start Break**, **Punch Out** | Start Break pauses paid time. Punch Out ends your day. |
| On a break | **End Break** | Puts you back on the clock. |

> [!WARNING]
> Punch for yourself only, and only when you really start, pause or end work. Never punch for a coworker or let anyone punch for you. Your Time Sheet is a pay record you sign.

## The Message Boxes

On most teams each punch asks for a short message that posts to your team's Teams chat as you, marked "Sent by Nexus":

| Punch | Box | What to write | Button |
|---|---|---|---|
| Punch In | **Beginning of Day** | What you plan to work on today | **Send & start the day** |
| Start Break | **Going on break** | A short reason, such as Lunch (required) | **Start break & notify** |
| End Break | **Resuming work** | An optional note | **End break & notify** |
| Punch Out | **End of Day** | What you finished and what is pending | **Send & clock out** |

Some roles skip the boxes entirely.

## Location at the Punch

Nexus checks where you are **at the moment of the punch only**. It never tracks you between punches, and a punch never waits for your location or is blocked by it. Your Time Sheet shows the site name for a punch made at one of your company's locations, or **Out of Location**, **Approx. Location** (common on a computer), **Location Off** or **No Location**.

If you clock in with location off, a red **Needs Attention** bar offers **Turn On** (adds your location to that clock-in) and **Skip** (keeps it as Location Off and lets your manager know).

## Clocking In Early

```figure
{"kind": "screen", "title": "The Early Clock-In Question", "device": "phone", "module": "Workday", "parts": [{"kind": "clock", "state": "out", "value": "0h 00m", "label": "Off the clock · shift at 8:00 AM", "buttons": [{"label": "Punch In", "primary": true}]}, {"kind": "dialog", "title": "Early Clock-In", "text": "Your shift starts at 8:00 AM, about 15 minutes from now. Clock in anyway?", "buttons": [{"label": "Not Yet", "n": 1}, {"label": "Clock In Anyway", "primary": true, "n": 2}]}], "callouts": [{"n": 1, "text": "Come back at your start time."}, {"n": 2, "text": "Records it; your manager is told."}]}
```

Press **Punch In** well before your shift and Nexus asks first. **Not Yet** cancels. **Clock In Anyway** records the punch; Nexus never blocks an early punch, but your manager gets a notice. Start early only when your manager asked you to.

## Breaks

Press **Start Break** when you step away and **End Break** when you are back. A break left open for 60 minutes (the default) brings a **Still on Break?** notice to your bell; left open twice as long, your manager is told. It almost always means a forgotten End Break: press it now and fix the time on your Time Sheet.

## A Forgotten Punch Out

After a long stretch on the clock an amber banner asks whether you are still working. **I'm Still Working** hides it; **Fix My Punch Out** takes you to your Time Sheet to ask for the real clock-out time. A clock-in left open more than 16 hours shows as **Missing**, with a red bar and the same **Fix My Punch Out** button.

> [!WARNING]
> Never punch in and out now to "fix" yesterday. That creates a second, wrong shift. Use Fix My Punch Out; your manager approves the real time.

## When a Punch Does Not Record

```figure
{"kind": "screen", "title": "Your Punch Did Not Record", "device": "phone", "module": "Workday", "parts": [{"kind": "dialog", "title": "Your Punch Did Not Record", "text": "No signal. Your punch out is saved on this phone at 4:45 PM, the time you pressed it. Nexus keeps trying.", "buttons": [{"label": "Retry Now", "n": 1}, {"label": "OK, Keep Trying", "primary": true, "n": 2}]}], "callouts": [{"n": 1, "text": "Once you have signal."}, {"n": 2, "text": "Walk on. Never punch again."}]}
```

The punch goes in at the time you pressed the button, not when it finally gets through. Tap **OK, Keep Trying**, or **Retry Now** once you have signal.

## The Meal and Rest Break Statement

Every Time Sheet you sign says its hours are accurate and correct. If you work in California, signing also confirms "I was provided every meal and rest break California law requires" and that you had no work-related injury or illness this pay period that you have not already reported to your supervisor. Hourly staff on the California rule who missed a break click **Report a Missed Break** instead of signing, pick the days and Meal or Rest, and send it back; the manager adds the premium pay and it comes back to sign. Anyone else for whom it is not true tells their manager, or declines in Nexus Sign with a reason. Never sign a statement that is not true.

## Common Mistakes

- **Punching again to fix a punch.** Fix it on the Time Sheet.
- **Clocking in early without being asked.** Choose Not Yet.
- **Forgetting End Break.** Watch for Still on Break? in the bell.

## Try It Now

If you are hourly, do these before your next shift ends.

- [ ] Find the **Time Clock** on your Workday Overview, and the small clock at the foot of the left menu.
- [ ] At your next shift, punch in yourself and write your Beginning of Day message.
- [ ] On your phone, allow Nexus to use your location when it asks at your first punch.

## Key Points

- If you are hourly, punch every shift yourself; only the valid buttons show.
- Location is checked only at the punch and never blocks it.
- **Not Yet** unless your manager asked you to start early.
- **Fix My Punch Out** fixes a forgotten punch out. A punch saved on the phone sends itself at the time you pressed.
