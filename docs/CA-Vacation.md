# California Vacation (2027 policy)

Neil, 12/29/2026: "we should do this as of 2027 as it relates to californian
employees only". Code: `backend/ca_vacation.py`. Tests: `backend/test_ca_vacation.py`
(Neil's 28, printed with expected and actual: `python -m pytest test_ca_vacation.py -q -s`).

**It is OFF until a policy is saved** (`PUT /leave-balances/ca-vacation`, Super
Administrator only, always a future date). Turning it on in production needs
Neil's written approval.

## Who

California employees regularly scheduled 40 hours a week, with a hire date, a balance start date and a
vacation policy earned per hour. California is the handbook's rule
(`employee_handbook.applies`): the State on the People record first. Sick time,
India and other states stay on `leave_balances.py`.

Nexus keeps no weekly hours, so Full Time on the People record means a 40-hour
schedule until HR records otherwise (`PUT /leave-balances/ca-vacation/schedule`).

`nexus_employees.vacation_class` keeps dated answers for exempt, 40 hours and
California, because the People record only knows today. Exempt is payroll's
answer, set by HR with a reason. A salary with no answer earns nothing and is
listed as missing: salaried is not the same as exempt.

## Calculation, per 14-day pay period

    exempt earned  = annual hours / 26 x the part of the period paid (weekdays)
    others earned  = regular hours worked x annual hours / 2080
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

## Not built yet

Request limits, denial reasons, waiver screens, notices and the monthly report
(Part 2); the employee and HR screens and final pay (Part 3).
