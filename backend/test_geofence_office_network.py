"""A computer with no GPS, punching from the office's own network, is at the
office (Pranshu, 12/01/2026).

Miranda at GS Murrieta punched in on her phone (GPS, 4-43 m) and read "at GS
Murrieta"; every break and punch-out from her desk computer read "Out of
Location": Windows guessed the same point ~400 m from the store at ~180 m
accuracy, every day, from the store's internet address. The rule:
  - a PRECISE fix (100 m or better) is judged by GPS alone - the network
    never overrules it;
  - a ROUGH fix, or no fix at all, made from a site's office internet
    address is at that site. Nexus LEARNS the address by itself (no admin
    typing): precise phone punches inside the fence from it by 2 people or
    on 3 days, and never a precise punch outside a fence from it (a carrier's
    shared address). hr_work_sites.office_ips is only an optional override;
  - a browser with location turned OFF stays "Location Off", office network
    or not;
  - another company's site's address never counts;
  - the Time Sheet re-judges stored punches with their own address.

    python -m unittest test_geofence_office_network
"""
import json
import os
import tempfile
import unittest
import uuid
from datetime import datetime, timedelta, timezone
from unittest import mock

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

from fastapi import HTTPException                                                 # noqa: E402

import database                                                                   # noqa: E402
import models                                                                     # noqa: E402
from models import HrCompanyWorkSite, HrWorkSite, NexusEmployee, TimePunch        # noqa: E402
from routers import timeclock                                                     # noqa: E402
from routers.hr import _clean_office_ips                                          # noqa: E402

models.Base.metadata.create_all(bind=database.engine)

SITE = ("33.542262", "-117.194424")                         # the store, 150 m fence
PHONE = ("33.5423571", "-117.1950493", 25)                  # GPS at the desk: ~59 m
DESKTOP = ("33.545116107791635", "-117.19191517096661", 183)  # the computer's guess: ~393 m
FAR_GPS = ("33.5600000", "-117.1950000", 10)                # really 2 km away, precise
OFFICE_IP = "4.2.2.10"
HOME_IP = "4.2.3.77"


def _ago(minutes: int) -> str:
    return (datetime.now(timezone.utc) - timedelta(minutes=minutes)).strftime("%Y-%m-%dT%H:%M:%S")


class OfficeNetworkTest(unittest.TestCase):
    @classmethod
    def tearDownClass(cls):
        database.engine.dispose()
        os.remove(_tmp_db.name)

    def setUp(self):
        timeclock._learned_cache.clear()
        tag = uuid.uuid4().hex[:8]
        self.email = f"office.net.{tag}@greensglobal.com"
        self.company, self.site, self.other = f"co-{tag}", f"site-{tag}", f"other-{tag}"
        self.db = database.SessionLocal()
        self.db.add(HrWorkSite(id=self.site, name="GS Store", latitude=SITE[0], longitude=SITE[1],
                               radius_m=150, office_ips=OFFICE_IP))
        self.db.add(HrCompanyWorkSite(id=f"{self.company}:{self.site}", company_id=self.company, site_id=self.site))
        # Another company's office on HOME_IP: never this person's.
        self.db.add(HrWorkSite(id=self.other, name="Elsewhere Co", latitude="40.0", longitude="-100.0",
                               radius_m=150, office_ips=HOME_IP))
        self.db.add(HrCompanyWorkSite(id=f"x-{tag}:{self.other}", company_id=f"x-{tag}", site_id=self.other))
        self.db.add(NexusEmployee(id=str(uuid.uuid4()), work_email=self.email, first_name="Office",
                                  last_name="Net", company=self.company, work_site_ids=json.dumps([self.site])))
        self.db.commit()

    def tearDown(self):
        self.db.close()

    def judge(self, fix, ip):
        lat, lng, acc = fix if fix else ("", "", 0)
        return timeclock._geofence(self.db, lat, lng, acc, email=self.email, ip=ip)

    # ── the verdict ──────────────────────────────────────────────────────────
    def test_desktop_on_the_office_network_is_at_the_office(self):
        g = self.judge(DESKTOP, OFFICE_IP)
        self.assertEqual((g["geo_status"], g["work_site_id"], g["work_site_name"]), ("in_fence", self.site, "GS Store"))
        self.assertAlmostEqual(g["distance_m"], 393, delta=3)     # the real distance still rides along

    def test_the_same_desktop_without_the_office_address_is_still_out(self):
        self.assertEqual(self.judge(DESKTOP, HOME_IP)["geo_status"], "out_of_fence")
        self.assertEqual(self.judge(DESKTOP, "")["geo_status"], "out_of_fence")
        self.db.query(HrWorkSite).filter(HrWorkSite.id == self.site).update({"office_ips": ""})
        self.db.commit()
        self.assertEqual(self.judge(DESKTOP, OFFICE_IP)["geo_status"], "out_of_fence")

    def test_gps_decides_whenever_the_fix_is_precise(self):
        self.assertEqual(self.judge(PHONE, HOME_IP)["geo_status"], "in_fence")       # phone at the store
        self.assertEqual(self.judge(FAR_GPS, OFFICE_IP)["geo_status"], "out_of_fence")  # GPS says away
        edge = (DESKTOP[0], DESKTOP[1], timeclock.ROUGH_FIX_M)                       # 100 m is precise
        self.assertEqual(self.judge(edge, OFFICE_IP)["geo_status"], "out_of_fence")
        self.assertEqual(self.judge((DESKTOP[0], DESKTOP[1], timeclock.ROUGH_FIX_M + 1), OFFICE_IP)["geo_status"],
                         "in_fence")

    def test_no_fix_on_the_office_network_is_at_the_office(self):
        self.assertEqual(self.judge(None, OFFICE_IP)["geo_status"], "in_fence")
        self.assertEqual(self.judge(None, HOME_IP)["geo_status"], "no_location")

    def test_another_companys_office_never_counts(self):
        g = self.judge((FAR_GPS[0], FAR_GPS[1], 900), HOME_IP)   # HOME_IP is Elsewhere Co's office
        self.assertNotEqual(g["work_site_id"], self.other)
        self.assertEqual(self.judge(None, HOME_IP)["geo_status"], "no_location")

    def test_an_ipv4_address_seen_as_ipv6_matches(self):
        self.assertTrue(timeclock._ip_in(f"::ffff:{OFFICE_IP}", OFFICE_IP))
        self.assertTrue(timeclock._ip_in("4.2.2.200", "4.2.2.0/24, 9.9.9.9"))
        self.assertFalse(timeclock._ip_in("4.2.3.1", "4.2.2.0/24"))
        self.assertFalse(timeclock._ip_in("", OFFICE_IP))
        self.assertFalse(timeclock._ip_in("not-an-ip", OFFICE_IP))

    # ── learned with no typing (Pranshu, 12/01/2026) ─────────────────────────
    def _teach(self, ip, email, day, fix=PHONE, status="in_fence", site=None, dist=0):
        self.db.add(TimePunch(id=str(uuid.uuid4()), employee_email=email, kind="in", at=f"{day}T16:30:00",
                              local_date=day, tz_offset_min=0, lat=fix[0], lng=fix[1], accuracy_m=fix[2],
                              ip=ip, geo_status=status, work_site_id=site or self.site, distance_m=dist,
                              source="web", created_by=email, created_at=f"{day}T16:30:00"))
        self.db.commit()
        timeclock._learned_cache.clear()

    def _days_ago(self, n):
        return (datetime.now(timezone.utc) - timedelta(days=n)).strftime("%Y-%m-%d")

    def test_learned_from_two_peoples_phone_punches(self):
        new_ip = "4.2.5.20"
        self.assertEqual(self.judge(DESKTOP, new_ip)["geo_status"], "out_of_fence")   # nothing learned yet
        self._teach(new_ip, "beth@greensglobal.com", self._days_ago(3))
        self.assertEqual(self.judge(DESKTOP, new_ip)["geo_status"], "out_of_fence")   # one person, one day
        self._teach(new_ip, "amy@greensglobal.com", self._days_ago(2))
        g = self.judge(DESKTOP, new_ip)
        self.assertEqual((g["geo_status"], g["work_site_id"]), ("in_fence", self.site))
        self.assertEqual(self.judge(None, new_ip)["geo_status"], "in_fence")

    def test_learned_from_one_person_on_three_days(self):
        new_ip = "4.2.5.21"
        for n in (5, 4):
            self._teach(new_ip, "solo@greensglobal.com", self._days_ago(n))
        self.assertEqual(self.judge(DESKTOP, new_ip)["geo_status"], "out_of_fence")
        self._teach(new_ip, "solo@greensglobal.com", self._days_ago(3))
        self.assertEqual(self.judge(DESKTOP, new_ip)["geo_status"], "in_fence")

    def test_a_carrier_address_seen_away_is_never_learned(self):
        carrier = "4.2.5.22"
        for who in ("a@greensglobal.com", "b@greensglobal.com", "c@greensglobal.com"):
            self._teach(carrier, who, self._days_ago(2))
        self._teach(carrier, "d@greensglobal.com", self._days_ago(1), fix=FAR_GPS, status="out_of_fence", dist=2000)
        self.assertEqual(self.judge(DESKTOP, carrier)["geo_status"], "out_of_fence")

    def test_a_near_miss_from_the_office_desk_does_not_unlearn_it(self):
        # Prod 12/15/2026: a desktop's 100 m guess, 416 m from GS Murrieta, from the store's
        # own address, turned every later desk punch there "Out of Location".
        store_ip = "4.2.5.26"
        for who in ("a@greensglobal.com", "b@greensglobal.com"):
            self._teach(store_ip, who, self._days_ago(3))
        edge = (DESKTOP[0], DESKTOP[1], timeclock.ROUGH_FIX_M)
        self._teach(store_ip, "c@greensglobal.com", self._days_ago(1), fix=edge, status="out_of_fence", dist=416)
        self.assertEqual(self.judge(DESKTOP, store_ip)["geo_status"], "in_fence")
        self.assertEqual(self.judge(None, store_ip)["geo_status"], "in_fence")

    def test_rough_punches_and_old_punches_never_teach(self):
        new_ip = "4.2.5.23"
        for who in ("a@greensglobal.com", "b@greensglobal.com"):
            self._teach(new_ip, who, self._days_ago(2), fix=DESKTOP)            # rough: 183 m
        self.assertEqual(self.judge(DESKTOP, new_ip)["geo_status"], "out_of_fence")
        old_ip = "4.2.5.24"
        for who in ("a@greensglobal.com", "b@greensglobal.com"):
            self._teach(old_ip, who, self._days_ago(timeclock.LEARN_WINDOW_DAYS + 5))
        self.assertEqual(self.judge(DESKTOP, old_ip)["geo_status"], "out_of_fence")

    def test_learned_but_location_off_stays_location_off(self):
        new_ip = "4.2.5.25"
        for who in ("a@greensglobal.com", "b@greensglobal.com"):
            self._teach(new_ip, who, self._days_ago(2))
        self._clock_in()
        self._punch(new_ip, location_off=True)
        self.assertEqual(self._last().geo_status, "location_off")

    # ── the punch itself ─────────────────────────────────────────────────────
    def _clock_in(self):
        self.db.add(TimePunch(id=str(uuid.uuid4()), employee_email=self.email, kind="in", at=_ago(240),
                              local_date=_ago(240)[:10], tz_offset_min=0, lat=PHONE[0], lng=PHONE[1],
                              accuracy_m=PHONE[2], geo_status="in_fence", work_site_id=self.site,
                              source="web", created_by=self.email, created_at=_ago(240)))
        self.db.commit()

    def _punch(self, ip, **fix):
        with mock.patch("routers.timeclock._client_meta", return_value=(ip, "Chrome/131 Windows")):
            return timeclock.punch(timeclock.PunchIn(kind="break_start", tz_offset_min=0, **fix),
                                   request=None, user={"email": self.email}, db=self.db)

    def _last(self):
        self.db.expire_all()
        return (self.db.query(TimePunch).filter(TimePunch.employee_email == self.email)
                .order_by(TimePunch.at.desc(), TimePunch.created_at.desc()).first())

    def test_a_break_from_the_desk_computer_reads_at_the_store(self):
        self._clock_in()
        self._punch(OFFICE_IP, lat=DESKTOP[0], lng=DESKTOP[1], accuracy_m=DESKTOP[2])
        p = self._last()
        self.assertEqual((p.kind, p.geo_status, p.work_site_id, p.ip), ("break_start", "in_fence", self.site, OFFICE_IP))
        self.assertEqual((p.lat, p.lng), (DESKTOP[0], DESKTOP[1]))     # the computer's guess is still kept

    def test_location_turned_off_stays_location_off_on_the_office_network(self):
        self._clock_in()
        self._punch(OFFICE_IP, location_off=True)
        self.assertEqual(self._last().geo_status, "location_off")

    # ── the Time Sheet re-judges from the punch's own address ────────────────
    def test_the_time_sheet_rejudges_old_desktop_punches(self):
        old = TimePunch(id=str(uuid.uuid4()), employee_email=self.email, kind="out", at=_ago(60),
                        local_date=_ago(60)[:10], tz_offset_min=0, lat=DESKTOP[0], lng=DESKTOP[1],
                        accuracy_m=DESKTOP[2], ip=OFFICE_IP, geo_status="out_of_fence", work_site_id=self.site,
                        source="web", created_by=self.email, created_at=_ago(60))
        away = TimePunch(id=str(uuid.uuid4()), employee_email=self.email, kind="out", at=_ago(30),
                         local_date=_ago(30)[:10], tz_offset_min=0, lat=DESKTOP[0], lng=DESKTOP[1],
                         accuracy_m=DESKTOP[2], ip=HOME_IP, geo_status="out_of_fence", work_site_id=self.site,
                         source="web", created_by=self.email, created_at=_ago(30))
        live = timeclock._live_geo(self.db, self.email, [old, away])
        self.assertEqual(live[old.id]["geo_status"], "in_fence")
        self.assertEqual(live[away.id]["geo_status"], "out_of_fence")

    # ── what Settings > Locations may save ───────────────────────────────────
    def test_only_an_offices_own_public_address_can_be_saved(self):
        self.assertEqual(_clean_office_ips(" 4.2.2.10, 4.2.2.10 4.2.2.0/24 "), "4.2.2.10, 4.2.2.0/24")
        self.assertEqual(_clean_office_ips(""), "")
        self.assertEqual(_clean_office_ips("2600:1012:b372::/48"), "2600:1012:b372::/48")
        for bad in ("192.168.1.10", "10.0.0.0/8", "127.0.0.1", "4.0.0.0/8", "0.0.0.0/0",
                    "2600::/16", "office wifi", "4.2.2.300"):
            with self.assertRaises(HTTPException, msg=bad) as e:
                _clean_office_ips(bad)
            self.assertEqual(e.exception.status_code, 400)


if __name__ == "__main__":
    unittest.main()
