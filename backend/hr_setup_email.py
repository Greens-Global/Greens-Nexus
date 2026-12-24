"""The two setup emails that finish the hiring series (hr_life_email.py):

  account_ready  -> their PERSONAL email once the Microsoft 365 account exists:
                    how to sign in the first time. The temporary password
                    is in an email of its own, never in this one.
  temporary_password -> their PERSONAL email just before it, on its own.
  setup_guide    -> their WORK email on the start date: the first day, required
                    training, apps, time and pay, their phone, their people.

Same letter as the offer, paperwork and "You're all set" emails: every block is
hr_life_email's own (Neil, 12/24/2026: "stylistically this matches the onboarding
emails that Pranshu has made"). Restyle those blocks and these follow.

One template for every company and worker type. `context_for` turns the person's
record into a plain dict and the two render functions read only that dict. A
contractor is engaged, never employed (Neil, Oct 14 2026): no "employee",
"employment", "benefits" or "time off" in their copy.
"""
from html import escape
from types import SimpleNamespace

import email_theme
import hr_life_email as letter
from hr_life_email import COMPANY_SHORT, FONT, INK, IT_SUPPORT, LINE, MUTED, SPEAKS_AS

HERO = "#14532d"
# The name a person knows their workplace by, from their work email's domain.
# Oversite runs several: a site manager works at Greens Storage.
TEAM_BY_DOMAIN = {"greensstorage.com": "Greens Storage", "scmedicenter.com": "San Clemente Medi-Center"}

# key, name, link, what it is for, departments ([] = everyone), the checklist
# step that grants it. A step marked N/A drops the app.
APPS = [
    ("nexus", "Nexus", "{nexus}", "Your day, your requests and your documents.", [], ""),
    ("outlook", "Outlook", "https://outlook.office.com/mail/", "Work email and calendar.", [], ""),
    ("teams", "Microsoft Teams", "https://teams.microsoft.com/v2/", "Messages, calls and meetings.", [], "ROW-5376A9"),
    ("egnyte", "Egnyte", "https://cloud.greensglobal.com", "Company files. Choose single sign-on.", [], "ROW-7C0CFE"),
    ("cubby", "Cubby", "https://app.cubbystorage.com/", "Tenants, units and payments.", ["Operations"], ""),
    ("pti", "PTI Cloud", "https://greensstorage.storlogixcloud.com/", "Gate access and codes.", ["Operations"], ""),
    ("uhaul", "U-Haul Dealer", "https://uhauldealer.com/", "Truck and trailer rentals.", ["Operations"], ""),
    ("intacct", "Sage Intacct", "https://www.intacct.com/ia/acct/login.phtml", "The general ledger.", ["Accounting"], ""),
    ("ramp", "Ramp", "https://app.ramp.com/sign-in", "Company cards and bills.", ["Accounting"], ""),
    ("unifi", "UniFi", "https://unifi.ui.com/", "Networks and cameras.", ["IT"], ""),
]
# Phone apps: name, iPhone, Android, departments, checklist step. Nexus itself installs from the browser.
_IOS, _PLAY = "https://apps.apple.com/app/id", "https://play.google.com/store/apps/details?id="
_PLAY_SEARCH = "https://play.google.com/store/search?c=apps&q="
# The Nexus iPhone app (Neil, 12/24/2026). On TestFlight by invitation until it is
# released, so its link shows only once Settings > Emails & Reminders > Nexus iPhone App Link is on; until then
# the phone section says how to add Nexus from the browser.
IOS_APP = _IOS + "6847225860"
PHONE = [
    ("Outlook", _IOS + "951937596", _PLAY + "com.microsoft.office.outlook", [], ""),
    ("Microsoft Teams", _IOS + "1113153706", _PLAY + "com.microsoft.teams", [], "ROW-5376A9"),
    ("Microsoft Authenticator", _IOS + "983156458", _PLAY + "com.azure.authenticator", [], ""),
    ("Egnyte", _IOS + "380007014", _PLAY_SEARCH + "Egnyte", [], "ROW-7C0CFE"),
    ("HikCentral Mobile", _IOS + "1208055455", _PLAY + "com.vmsplatform.hcpmobile", ["Operations", "Administration", "IT"], ""),
    ("UniFi", _IOS + "1057750338", _PLAY + "com.ubnt.easyunifi", ["IT"], ""),
    ("UniFi Store", _IOS + "6746339621", _PLAY_SEARCH + "UniFi%20Store", ["IT"], ""),
    ("AnyDesk", _IOS + "1176131273", _PLAY + "com.anydesk.anydeskandroid", ["IT"], ""),
]
EGNYTE_VIDEOS = "https://egnyte-university.egnyte.com/page/egnyte-users#category_getting-started"


# ── blocks the series did not have yet, drawn like its own ───────────────────

def _a(label: str, href: str, accent: str, weight: int = 600) -> str:
    return f'<a href="{escape(href)}" style="color:{accent};text-decoration:none;font-weight:{weight}">{escape(label)}</a>'


def _tel(phone: str, accent: str) -> str:
    digits = "".join(ch for ch in phone if ch.isdigit())
    number = "+" + digits if phone.strip().startswith("+") or len(digits) != 10 else "+1" + digits
    return f'<span style="white-space:nowrap">{_a(phone, "tel:" + number, accent)}</span>'


def _small(html: str, top: int = 12) -> str:
    return f'<div style="font-family:{FONT};font-size:14px;line-height:1.6;color:{MUTED};margin-top:{top}px">{html}</div>'


def _grid(title: str, cells: list, accent: str) -> str:
    """The glance card's two-up panel, for a name and a line about it."""
    tint, rule = letter._tint(accent), letter._tint(accent, 0.8)
    rows = []
    for n, i in enumerate(range(0, len(cells), 2)):
        pair, top = cells[i:i + 2], f"border-top:1px solid {rule};" if n else ""
        tds = "".join(f'<td class="col" width="50%" style="width:50%;padding:14px 16px 14px 0;{top}vertical-align:top;font-family:{FONT}">'
                      f'<div style="font-size:15.5px;font-weight:700;color:{INK}">{name}</div>'
                      f'<div style="font-size:14px;line-height:1.5;color:{MUTED};margin-top:3px">{line}</div></td>' for name, line in pair)
        rows.append(f'<tr>{tds}{"" if len(pair) == 2 else f"""<td class="col" width="50%" style="width:50%;{top}">&nbsp;</td>"""}</tr>')
    return (letter._heading(title, accent)
            + f'<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="{tint}" '
              f'style="background:{tint};border-radius:12px;border:1px solid {rule}"><tr><td style="padding:8px 28px">'
              f'<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">{"".join(rows)}</table></td></tr></table>')


def _courses(c: dict, accent: str) -> str:
    """The document rows, one per required course: its number, its name, when it is due."""
    from hr_onboarding_training import length
    if not c["courses"]:
        return ""
    badge, rule, rows = letter._tint(accent, 0.88), letter._tint(accent, 0.8), []
    for i, k in enumerate(c["courses"], 1):
        sub = " &middot; ".join(x for x in ("Everyone" if k["everyone"] else escape(c["department"]),
                                            f"about {length(k['minutes'])}" if k["minutes"] else "") if x)
        rows.append(
            f'<tr><td style="padding:0 0 10px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" '
            f'style="border:1px solid {LINE};border-radius:10px"><tr><td width="44" style="padding:12px 0 12px 16px;width:44px">'
            f'<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td width="40" height="40" bgcolor="{badge}" align="center" '
            f'valign="middle" style="width:40px;min-width:40px;height:40px;border-radius:8px;background:{badge};font-family:{FONT};font-size:14px;font-weight:800;'
            f'color:{accent};text-align:center">{i}</td></tr></table></td>'
            f'<td style="padding:12px 16px;font-family:{FONT}"><div style="font-size:15px;font-weight:600;color:{INK}">{escape(k["title"])}</div>'
            f'<div style="font-size:13px;color:{MUTED};margin-top:2px">{sub}</div>'
            + (f'<div class="narrow" style="display:none;mso-hide:all;font-size:13px;font-weight:700;color:{accent};margin-top:2px">'
               f'Due {escape(_month_day(k["due"]))}</div>' if k["due"] else "") + '</td>'
            + (f'<td class="wide" align="right" style="padding:12px 16px;white-space:nowrap"><span style="display:inline-block;font-family:{FONT};font-size:12px;'
               f'font-weight:700;color:{accent};background:{letter._tint(accent, 0.9)};border:1px solid {rule};border-radius:999px;padding:4px 12px">'
               f'Due {escape(_month_day(k["due"]))}</span></td>' if k["due"] else "")
            + '</tr></table></td></tr>')
    where = _a("Help Center", c["nexus"] + "/help-center", accent)
    clock = " Take them on the clock: training is paid time." if c["tracks_time"] else ""
    return (letter._heading("Your required training", accent)
            + letter._p(f"These courses are part of your onboarding checklist. Open them in {where}, under Knowledge Base &amp; Training, "
                        f"and start with the first one. Each step checks itself off when you pass.{clock}")
            + f'<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:16px">{"".join(rows)}</table>')


def _legal(c: dict) -> str:
    """The series' footer strip, for a letter with nothing to sign."""
    link = "color:#15803d;text-decoration:none;font-weight:600"
    p = "margin:0 0 12px;font-size:11.5px;color:#4b5563;line-height:1.6"
    return (f'<tr><td style="background:#f9fafb;border-top:1px solid #e5e7eb;padding:18px 36px;font-family:{FONT}">'
            f'<p style="margin:0 0 4px;font-size:12px;font-weight:700;color:#374151">Keep Your Account Safe</p>'
            f'<p style="{p}">Nobody at {escape(c["company"])} will ever ask for your password. '
            'If a message about your account looks wrong, do not open its links.</p>'
            f'<p style="{p}"><a href="{c["nexus"]}/terms" style="{link}">Terms of Use</a> &nbsp;&middot;&nbsp; '
            f'<a href="{c["nexus"]}/privacy" style="{link}">Privacy</a></p>'
            + (f'<p style="margin:0;font-size:11px;color:#9ca3af;line-height:1.55">{escape(c["legal"])} &middot; {escape(c["address"])}</p>'
               if c["address"] else "") + '</td></tr>')


def _people(c: dict, accent: str) -> str:
    """Manager first, IT Support next, HR last: Charmi, at the company's mailbox (Neil, 12/24/2026)."""
    hr = {**c["hr"], "why": "Your agreement, invoices and documents."} if c["contractor"] else c["hr"]
    return letter._people([p for p in (c["manager"], c["it"], hr) if p], accent)


def _letter(c: dict, *, sections: list, legal: str, **hero) -> str:
    """Signed by Human Resources, like the rest of the series. Replies go to c["hr"]."""
    sender = {"name": "Human Resources", "entity": c["company"], "entityLogo": c["logo"]}
    # entity_id: a company with no logo shows its name, never the group's logo (Neil, 12/23/2026).
    return letter._shell(company=c["company"], accent=c["accent"], hero_bg=HERO, sections=[*sections, letter._contact(sender, c["accent"])],
                         party=None, req=SimpleNamespace(entity_id="own"), sender=sender, security=False, legal=legal, **hero)


# ── the emails ───────────────────────────────────────────────────────────────

def account_ready(c: dict) -> tuple:
    """(subject, html) to the PERSONAL email. The temporary password reaches the
    same inbox first, in an email of its own (Neil, 12/24/2026): this one holds the
    username, so it never holds the password or a link to it."""
    accent, it, first = c["accent"], c["it"], escape(c["first"])
    day = "today" if c["started"] else f'on {c["start"]}' if c["start"] else "on your first day"
    if c["started"]:
        when = "You can sign in now."
    elif c["contractor"]:
        when = f'You can sign in from {c["start"] or "your start date"}.'
    else:
        when = (f'You will sign in on your first day{", on paid time" if c["tracks_time"] else ""}, so there is nothing you need to do before then.')
    glance = letter._card("Your account at a glance", [
        ("Username", f'<span style="word-break:break-word">{escape(c["work_email"])}</span>'),
        ("Position", escape(c["role"])),
        ("Company", escape(c["legal"] if c["legal"].startswith(c["company"]) else f'{c["company"]} ({c["legal"]})')),
        ("Start date", escape(c["start"])),
        ("Reports to", escape(c["manager"].get("name", ""))),
        ("Engagement", "Independent Contractor") if c["contractor"] else ("Location", escape(c["where"])),
    ], accent)
    steps = letter._steps("Signing in the first time", [
        ("Use your temporary password", ("We emailed it" if c.get("password_sent", True) else "It comes")
         + " to your personal email, in a separate message. Sign in with it and set a new password. "
         "The new one becomes your permanent Microsoft password."),
        ("Open Nexus", "Choose Continue with Microsoft, then enter your username and temporary password."),
        ("Confirm it is you", "Microsoft may ask for a second step, such as a code. After that, the same sign-in opens Outlook and Teams."),
    ], accent)
    stuck = letter._p(f'If you cannot sign in, contact {escape(it["name"])}, IT Support, at '
                      f'{_a(it["email"], "mailto:" + it["email"], accent)} or {_tel(it["phone"], accent)}.')
    return (f"Your {c['team']} account is ready, {c['first']} 🎉",
            _letter(c, preheader=f"Your username, and how to sign in {day}.", hero_emoji="&#127881;", step=3,
                    hero_title=f"Your account is ready, {first}!",
                    hero_sub=f"Your {escape(c['team'])} email, Teams and Nexus are set up and waiting for you.",
                    sections=[
                        letter._p(f"Hi {first},<br><br>Your work account is set up. One sign-in opens your email, Teams and Nexus, our company "
                                  f"portal. {escape(when)}"),
                        glance,
                        steps + '<div style="height:24px;line-height:24px;font-size:0">&nbsp;</div>' + letter._button("Open Nexus", c["nexus"], accent)
                        + _small("Your setup guide " + ("is" if c["started"] else "will be") + " in your work inbox"
                                 + ("" if c["started"] else " on your first day") + ", with your training, your apps and your first steps.")
                        + '<div style="height:20px;line-height:20px;font-size:0">&nbsp;</div>' + stuck,
                        _people(c, accent),
                        letter._p(f"We can't wait to work with you, {first}."),
                    ],
                    legal=_legal(c)))


def temporary_password(c: dict, password: str) -> tuple:
    """(subject, html) to the PERSONAL email, before Account Ready. Never the
    username or the work address: the two are never in one email."""
    accent, it, first = c["accent"], c["it"], escape(c["first"])
    box = letter._card("Your temporary password", [("Password", f'<span style="font-family:Consolas,Menlo,monospace;font-size:20px;letter-spacing:.04em">{escape(password)}</span>')], accent)
    return ("Your temporary password",
            _letter(c, preheader="Use it once, the first time you sign in.", hero_emoji="", step=3,
                    hero_title=f"Your temporary password, {first}", hero_sub="Use it once, the first time you sign in.",
                    sections=[
                        letter._p(f"Hi {first},<br><br>This is the password for your first sign-in. Your username and the steps are in a separate email."),
                        box,
                        letter._p("You will choose your own password when you sign in, and this one stops working. Please do not forward this email."),
                        letter._p(f'If you did not expect this, contact {escape(it["name"])}, IT Support, at {_a(it["email"], "mailto:" + it["email"], accent)} or {_tel(it["phone"], accent)}.'),
                    ], legal=_legal(c)))


def setup_guide(c: dict) -> tuple:
    """(subject, html) to the WORK email, on the start date."""
    accent, con, nexus, first = c["accent"], c["contractor"], c["nexus"], escape(c["first"])
    mgr = c["manager"].get("name") or "your manager"
    hello = ("Say hello", f"Send {mgr} a message on Teams. Your manager is your primary point of contact.")
    settle = ("Get settled", "In Workday, add an emergency contact and find everything you signed under My Documents"
              + (", with the Employee Handbook." if c["handbook"] else "."))
    if con:
        steps = [("Open your Time Sheet", "In Nexus, open Workday, then Time Sheet. Record your time from your first day."), hello, settle]
        pay = ("Your time and invoices", "Your days are kept in your Time Sheet. At the end of each period it is reviewed, you sign it, and Nexus "
               "drafts your invoice from what you signed. Send bank details and tax documents through Ask HR, never by email.")
    elif c["tracks_time"]:
        steps = [("Punch in", "In Nexus, open Workday and use the Time Clock. Do this first, so your setup time is paid."), hello, settle]
        pay = ("Your time and pay", "Punch in and out for every shift and every meal break. If you miss a punch, ask for the change on your Time "
               "Sheet the same day. At the end of each pay period, check your Time Sheet and send it to your manager, then sign it once it is "
               "approved. Paystubs are in Workday, under My Documents.")
    else:
        steps = [hello, settle, ("Look around", "Nexus holds your day, your requests and your training. Open Workday first: it is your page.")]
        pay = ("Time off and pay", "Request time off in Workday. Paystubs are there too, under My Documents.")
    notes = []
    if c["shared_pc"]:
        notes.append("The computer at your site stays signed in to the site's own account. To use yours, open a private window and sign out when you finish.")
    if any(a["key"] == "egnyte" for a in c["apps"]):
        notes.append(f'New to Egnyte? {_a("Watch the short videos", EGNYTE_VIDEOS, accent)}.')
    apps = (_grid("Your apps", [(_a(a["name"], a["link"], accent, 700), escape(a["what"])) for a in c["apps"]], accent)
            + "".join(_small(n, 12 if not i else 6) for i, n in enumerate(notes)))
    android = "Android: in Nexus, open Profile, Phone Notifications, Install."
    app = (f'{_a("iPhone", IOS_APP, accent)}<br>{android}' if c["ios_live"] else
           f"iPhone: in Safari, tap Share, then Add to Home Screen. {android}")
    phone = (_grid("On your phone", [("Nexus", app)] + [(escape(n), f'{_a("iPhone", ios, accent)} &nbsp;&middot;&nbsp; {_a("Android", android, accent)}')
                                     for n, ios, android in c["phone"]], accent)
             + _small(f"These are optional. If your work needs a phone and you would rather not use your own, talk to {escape(mgr)} first."))
    help_ = _grid("Getting help", [
        ("Something is not working", f'{_a("Submit a Ticket", nexus + "/help-center", accent)} in Help Center. It reaches the right team.'),
        ("A private question", f'{_a("Ask HR", nexus + "/workday", accent)} in Workday. Only you and HR see it.'),
    ], accent)
    return (f"Welcome aboard, {c['first']}! Your first day starts here 👋",
            _letter(c, preheader="Your first steps, your training, your apps and your people.", hero_emoji="&#128075;", step=4,
                    hero_title=f"Welcome aboard, {first}!",
                    hero_sub=f"Here is everything you need for a good start at {escape(c['team'])}.",
                    sections=[
                        letter._p(f"Hi {first},<br><br>We are glad you are here. Start with the three steps below, then keep this email: your training, "
                                  "your apps and the people who can help are all in it."),
                        letter._steps("Your first day", steps, accent) + '<div style="height:24px;line-height:24px;font-size:0">&nbsp;</div>'
                        + letter._button("Open Nexus", nexus, accent),
                        _courses(c, accent),
                        apps,
                        letter._heading(pay[0], accent) + letter._p(escape(pay[1])),
                        phone,
                        help_,
                        _people(c, accent),
                    ],
                    legal=_legal(c)))


# ── from the record ──────────────────────────────────────────────────────────

def _month_day(iso: str) -> str:
    return letter._short(iso).split(",")[0]


def apps_for(department: str, nexus: str, not_needed: set) -> list:
    return [{"key": k, "name": n, "link": link.format(nexus=nexus), "what": what}
            for k, n, link, what, depts, step in APPS if (not depts or department in depts) and step not in not_needed]


def phone_for(department: str, not_needed: set) -> list:
    return [(n, ios, play) for n, ios, play, depts, step in PHONE if (not depts or department in depts) and step not in not_needed]


def context_for(db, emp) -> dict:
    """Everything the two emails need, read from the person's record."""
    from datetime import date
    import employee_handbook
    import hr_onboarding_training
    import hr_reminder_config
    from app_url import app_url
    from models import HrChecklist, HrChecklistItem, HrEntity, NexusEmployee
    from routers.timeclock import exempt_via, own_exempt

    ent = db.query(HrEntity).filter(HrEntity.id == emp.company).first() if emp.company else None
    lent = ent is not None and ent.name in SPEAKS_AS      # a GGCon hire: Greens Global's name, address and logo
    if lent:
        ent = db.query(HrEntity).filter(HrEntity.name == SPEAKS_AS[ent.name]).first()
    company = (ent.name if ent else "") or "Greens Global"
    domain = (emp.work_email or "").rpartition("@")[2].lower()
    known_as = COMPANY_SHORT.get(company, company)        # what people call it; the legal name is on the glance card
    contractor = emp.employment_type == "contractor"
    nexus, department = app_url(), emp.department or ""

    def person(email: str, kind: str) -> dict:
        p = db.query(NexusEmployee).filter(NexusEmployee.work_email == (email or "").strip().lower()).first() if email else None
        if p is None or p.status in ("inactive", "offboarded"):
            return {}
        return {"kind": kind, "name": (p.display_name or f"{p.first_name} {p.last_name or ''}").strip(), "email": p.work_email,
                "phone": p.office_phone or p.phone or "", "title": p.job_title or ""}

    manager = person(emp.manager_email, "manager")
    items = (db.query(HrChecklistItem).join(HrChecklist, HrChecklist.id == HrChecklistItem.checklist_id)
             .filter(HrChecklist.employee_id == emp.id, HrChecklist.kind == "onboarding", HrChecklist.status == "open").all())
    skip = {i.key for i in items if i.status == "na"}
    remote = getattr(emp, "work_remote", 0) == 1
    return {
        "first": emp.first_name, "work_email": emp.work_email, "role": emp.job_title or "", "department": department,
        "team": TEAM_BY_DOMAIN.get(domain) or known_as, "company": known_as, "legal": company if lent else (ent.legal_name if ent else "") or company,
        "logo": (ent.logo_url if ent else "") or "", "address": ((ent.physical_address or ent.registered_address) if ent else "") or "",
        "accent": email_theme.current().color("#15803d"), "contractor": contractor, "start": letter._long(emp.start_date or ""),
        "started": bool(emp.start_date) and emp.start_date[:10] <= date.today().isoformat(), "where": "Remote" if remote else (emp.location or ""),
        "manager": manager, "hr": letter.hr_contact(company), "it": dict(IT_SUPPORT), "nexus": nexus,
        # Both emails promise a primary point of contact, so nothing sends by itself without one.
        "missing": [] if manager else ["manager"],
        "tracks_time": not (contractor or own_exempt(db, emp.work_email, "time_tracking_exempt")
                            or exempt_via(db, emp.work_email, "time_tracking_exempt")),
        "handbook": employee_handbook.applies(db, emp),
        "courses": [k for k in hr_onboarding_training.required(db, emp) if f"TR-{k['id']}" not in skip],
        "shared_pc": department == "Operations" and not remote and not contractor,
        "ios_live": hr_reminder_config.get_config(db)["iphoneApp"]["enabled"],
        "apps": apps_for(department, nexus, skip), "phone": phone_for(department, skip),
    }
