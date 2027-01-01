# California Vacation (2027 policy)

Neil, 12/29/2026: "we should do this as of 2027 as it relates to californian
employees only". Code: `backend/ca_vacation.py`. Tests: `backend/test_ca_vacation.py`
(Neil's 28, printed with expected and actual: `python -m pytest test_ca_vacation.py -q -s`).

**It is OFF until a policy is saved** (`PUT /leave-balances/ca-vacation`, Super
Administrator only, always a future date). Turning it on in production needs
Neil's written approval.

A policy whose start date is still ahead can be withdrawn
(`DELETE /leave-balances/ca-vacation/<date>`, the same gate; Withdraw in
Settings). Saving another date adds a second policy, it does not move the
first. One in force is never changed or withdrawn.

## Who

California employees regularly scheduled 40 hours a week, with a hire date, a balance start date and a
vacation policy earned per hour. California is the handbook's rule
(`employee_handbook.works_in_ca`), however they sign in - guests on payroll
included, never a contractor (Neil, 12/31/2026): the State on the People record first. Sick time,
India and other states stay on `leave_balances.py`.

Nexus keeps no weekly hours, so Full Time on the People record means a 40-hour
schedule until HR records otherwise (`PUT /leave-balances/ca-vacation/schedule`).

`nexus_employees.vacation_class` keeps dated answers for exempt, 40 hours and
California, because the People record only knows today. Exempt is payroll's
answer, set by HR with a reason. A salary with no answer earns nothing and is
listed as missing: salaried is not the same as exempt.

## Calculation, per 14-day pay period

    exempt earned  = annual hours / 26, to the whole minute, x the part of the period paid (weekdays)
    others earned  = regular hours worked x annual hours / 2080, to the whole second an hour
    after use      = opening - used
    credited       = earned while a waiver is active, else min(earned, max(0, cap - after use))
    closing        = after use + credited

Years 1-2: 40 h a year, cap 60, warning 50. Years 3-4: 80 / 120 / 100. From 5:
120 / 180 / 150. The first year earns nothing. In the period of an anniversary
each day earns at its own rate and the new cap covers the whole period.

Regular hours worked (Neil's correction, 12/29/2026) are non-overtime hours
actually worked. Overtime, double time, paid vacation, holidays, sick time,
unpaid time and payouts earn nothing. HR adds hours for leave the law counts,
such as organ or bone marrow donor leave, one day at a time with a reason
(`POST /leave-balances/ca-vacation/hours`). Exempt people are not affected.

**The rate is the one QuickBooks can hold** (Neil, 12/30/2026: "set Nexus to
round down to match ... I want less work on HR and accounting"). QuickBooks keeps
an hourly rate in whole seconds and has no rounding setting, so Nexus uses the
same: 0:01:09 an hour at 40 hours a year, 0:02:18 at 80, 0:03:28 at 120, and for
exempt people 1:32, 3:05 and 4:37 a paycheck. Everyone else's vacation earned by
the hour follows from 12/27/2026 (`leave_balances.QB_RATE_FROM`). A full 2,080
hours earns 39:52 at the 40-hour level and 79:44 at the 80-hour level. Balances
before that day count to the whole minute typed into QuickBooks
(`leave_balances.lined_up`).

## The ledger

- `statement` works every period out from the records; `sync` writes only the
  difference. A corrected Time Sheet, hire date or waiver is recalculated from
  its period forward by running it again.
- Rows are `sealed`: a database trigger refuses an edit or a delete.
- Hourly posts when HR finalizes the Time Sheet. Exempt posts when the period
  ends (daily job "California Vacation" in Automations).
- An unlocked Time Sheet keeps what it posted until it is finalized again.
- An exempt person's vacation use comes from approved requests, as most have
  no Time Sheet, and never takes the balance below zero.
- 02/01/2027 falls inside the pay period 01/24 - 02/06/2027: days before it
  stay on the old rules, days from it on these.

## What people do with it (`backend/ca_vacation_flow.py`, `test_ca_vacation_flow.py`)

- **Requests.** One that would spend more than the person will have in its pay
  period is refused, whoever files it. Hours earned by then count, booked
  vacation does not. Approving checks again.
- **Declining.** A decline says whether it was for work needs
  (`time_off_requests.denied_for_work`). If it was, and the person is at or
  above their warning, HR gets a Vacation Waiver row in Approvals, due when
  that pay period ends, with a second notice on the day. An open one never
  holds up pay: a late waiver recalculates from the day of the decline.
- **Waivers** (`vacation_waivers`: open, active, ended, dismissed). HR starts
  and ends them, always with a reason; ending records the dates offered. A
  waiver on any day of a pay period covers all of it.
- **Notices** (`vacation_notices`), once a crossing: warning (employee,
  supervisor), limit reached (with HR; never while a waiver is active), earning
  again (employee). Bell at once, email from the loop within a minute or two.
  Someone past both lines at once hears only that the limit is reached.
- **Report**: Time Off > Balances > California Vacation, and a notice to HR on
  the first run of each month.
- **Final pay**: unrounded hours x unrounded rate, to the cent, on the Final
  Settlement Statement with the date it is due. Payroll (Charmi and the
  company's HR contact) hears when HR records the exit. Record Vacation Paid
  puts the payout on the ledger.

  | Leaving | Due |
  | --- | --- |
  | Fired, laid off, contract ended | the last day |
  | Quit or retired, 72 hours' notice or more | the last day |
  | Quit or retired, less notice | 3 days after the last day |
  | Job abandonment, death | the day HR records it |

- **Settings > Time Off & Leave > California Vacation** holds the policy.
  Saving it is the switch.

## Before it is turned on in production

HR corrects who is Full Time, fills the missing work states and records the
exempt answers; Neil approves in writing.
