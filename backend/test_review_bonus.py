"""Review Bonus (review_bonus.py): what counts as a mention, who may decide it,
that a mention is reported once, and that the email waits for people.

Run with: python -m unittest test_review_bonus
"""
import io
import os
import tempfile
import unittest
from datetime import datetime
from unittest import mock

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"

import database           # noqa: E402
import models             # noqa: E402
import graph_mail         # noqa: E402
import review_bonus as rb  # noqa: E402

BOSS, AMY, MGR, AREA = (f"{n}@greensglobal.com" for n in ("boss", "amy", "mgr", "area"))
NOW = datetime(2026, 12, 5, 9, tzinfo=rb.TZ)
STAMP = "2026-12-05T10:00:00+00:00"


def person(pid, first, last="", nick=(), start=""):
    return {"id": pid, "name": f"{first} {last}".strip(), "first": first, "last": last, "nicknames": list(nick), "startDate": start}


class FindNames(unittest.TestCase):
    def names(self, text, *crew):
        return {f["employeeId"]: f for f in rb.find_names(text, list(crew))}

    def test_first_full_nickname_and_possessive(self):
        crew = (person("1", "Maria", "Lopez"), person("2", "Michael", "Reed", ["Mike"]))
        self.assertEqual(self.names("maria lopez was great", *crew)["1"]["how"], "Full name")
        got = self.names("Maria's help, and MIKE!", *crew)
        self.assertEqual((got["1"]["how"], got["2"]["how"]), ("First name", "Nickname"))

    def test_accents_match_both_ways(self):
        self.assertIn("1", self.names("José helped", person("1", "Jose")))
        self.assertIn("1", self.names("Jose helped", person("1", "José")))

    def test_part_of_a_word_is_not_a_name(self):
        self.assertEqual(self.names("The marketing was annual", person("1", "Mark"), person("2", "Ann")), {})

    def test_ordinary_words_need_a_capital_and_a_second_look(self):
        will = person("1", "Will")
        self.assertEqual(self.names("I will be back", will), {})
        self.assertIn("ordinary word", self.names("Will helped me", will)["1"]["check"])

    def test_shared_first_name_is_flagged_for_both(self):
        got = self.names("Thanks Maria", person("1", "Maria", "A"), person("2", "Maria", "B"))
        self.assertTrue(all("2 team members" in got[i]["check"] for i in ("1", "2")))

    def test_full_name_settles_a_shared_first_name(self):
        got = self.names("Thanks Maria Ayala", person("1", "Maria", "Ayala"))
        self.assertEqual(got["1"]["check"], "")

    def test_similar_spelling_only_when_capitalized_and_not_someone_else(self):
        self.assertEqual(self.names("Danial was kind", person("1", "Daniel"))["1"]["how"], "Similar spelling")
        self.assertNotIn("1", self.names("Daniela was kind", person("1", "Daniel"), person("2", "Daniela")))
        self.assertEqual(self.names("the danial unit", person("1", "Daniel")), {})

    def test_bad_input_never_breaks(self):
        self.assertEqual(self.names("", person("1", "")), {})
        self.assertEqual(self.names("a (b) [c", person("1", "X", "("), person("2", "C++", nick=["("])), {})


class Case(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        models.Base.metadata.create_all(bind=database.engine)

    def setUp(self):
        self.db = database.SessionLocal()
        for m in (models.ReviewBonusMention, models.ReviewBonusYelp, models.ReviewBonusReport, models.NexusSetting,
                  models.MarketingReview, models.MarketingGbpLocation, models.MarketingIntegrationToken,
                  models.NexusEmployee, models.NexusNotification, models.NexusGroup, models.NexusGroupMember):
            self.db.query(m).delete()
        for i, (first, mail, dept) in enumerate([("Amy", AMY, "Operations"), ("Maria", "maria@greensglobal.com", "Operations"),
                                                 ("Boss", BOSS, "IT"), ("Morgan", MGR, "Management"), ("Ari", AREA, "Management")]):
            self.db.add(models.NexusEmployee(id=f"e{i}", first_name=first, last_name="Lee", work_email=mail, department=dept, status="active"))
        for n in ("1", "2"):
            self.db.add(models.MarketingGbpLocation(id=f"locations/{n}", title=f"Greens {n}", place_id="p" + n, synced_at=STAMP, listing={}))
        self.db.add(models.MarketingIntegrationToken(id="gbp", refresh_token_enc="x", last_sync_at=STAMP))
        self.db.commit()
        rb.save_settings(self.db, {"startMonth": "2026-11", "amountCents": 2500, "departments": ["Operations"],
                                   "recipients": [{"email": MGR, "locations": ["locations/1"]}, {"email": AREA, "locations": []}]}, BOSS)
        p = mock.patch.object(rb, "local_now", return_value=NOW)
        p.start()
        self.addCleanup(p.stop)
        self.addCleanup(self.db.close)

    def review(self, rid, text, day="2026-11-10T20:00:00Z", rating=5, loc="locations/1", synced=STAMP):
        self.db.add(models.MarketingReview(id=rid, platform="google", external_id=rid, location_id=loc, reviewer_name="Cust",
                                           rating=rating, text=text, reviewed_at=day, synced_at=synced))
        self.db.commit()

    def view(self, month="2026-11"):
        return rb.month_view(self.db, month)

    def confirm(self, rid, emp="e1", status="confirmed", actor=BOSS):
        rb.decide(self.db, rid, emp, status, actor)


class View(Case):
    def test_only_live_five_star_reviews_with_words(self):
        self.review("r1", "Maria was great")
        self.review("r2", "Maria was ok", rating=4)
        self.review("r3", "")
        self.review("r4", "Maria again", synced="2026-12-01T00:00:00+00:00")   # Google stopped returning it
        self.assertEqual([r["id"] for r in self.view()["rows"]], ["r1"])
        self.assertEqual(self.view()["undecided"], 1)

    def test_excluded_listing_is_left_out(self):
        self.review("r1", "Maria was great")
        self.db.get(models.MarketingGbpLocation, "locations/1").excluded = True
        self.db.commit()
        self.assertEqual(self.view()["rows"], [])

    def test_month_is_california_time(self):
        self.review("r1", "Maria", day="2026-12-01T05:00:00Z")   # still 11/30 in California
        self.assertEqual(self.view()["rows"][0]["day"], "2026-11-30")

    def test_nothing_before_the_first_month(self):
        self.review("r1", "Maria", day="2026-10-10T20:00:00Z")
        self.assertEqual(self.view("2026-10")["rows"] + self.view()["rows"], [])
        with self.assertRaises(rb.BonusError):
            self.confirm("r1")

    def test_a_review_naming_someone_left_out_says_so(self):
        self.review("r1", "Morgan was great, so was Bos")   # Morgan is in Management; a near spelling never counts
        self.assertEqual(self.view()["others"][0]["notEligible"], ["Morgan Lee"])
        self.assertEqual(self.view()["rows"], [])

    def test_someone_hired_later_is_not_suggested(self):
        self.db.get(models.NexusEmployee, "e1").start_date = "2026-11-20"
        self.db.commit()
        self.review("r1", "Maria was great")
        self.assertEqual(self.view()["undecided"], 0)

    def test_undecided_from_a_closed_month_shows_in_the_next(self):
        self.review("r1", "Maria was great")
        rb.close(self.db, "2026-11", BOSS)
        self.assertEqual(self.view("2026-12")["undecided"], 1)


class Decide(Case):
    def test_confirm_undo_and_reject(self):
        self.review("r1", "Maria was great")
        self.confirm("r1")
        self.assertEqual(self.view()["totals"][0]["cents"], 2500)
        self.confirm("r1", status="")
        self.assertEqual(self.view()["undecided"], 1)
        self.confirm("r1", status="rejected")
        self.assertEqual((self.view()["undecided"], self.view()["totals"]), (0, []))

    def test_never_your_own(self):
        self.review("r1", "Amy was great")
        for status in ("confirmed", "rejected", ""):
            with self.assertRaises(rb.BonusError) as e:
                self.confirm("r1", "e0", status, actor=AMY.upper())
            self.assertEqual(e.exception.status, 403)

    def test_one_review_can_credit_two_and_a_person_by_hand(self):
        self.review("r1", "Amy and the team")
        self.confirm("r1", "e0")
        self.confirm("r1", "e1")
        self.assertEqual(len(self.view()["totals"]), 2)

    def test_not_eligible_or_not_five_stars(self):
        self.review("r1", "Boss was great")
        self.review("r2", "Maria", rating=4)
        for rid, emp in (("r1", "e2"), ("r2", "e1"), ("nope", "e1")):
            with self.assertRaises(rb.BonusError):
                self.confirm(rid, emp)

    def test_a_review_lowered_after_confirming_is_not_reported(self):
        self.review("r1", "Maria was great")
        self.confirm("r1")
        self.db.get(models.MarketingReview, "r1").rating = 3
        self.db.commit()
        self.assertEqual(len(self.view()["dropped"]), 1)
        rb.close(self.db, "2026-11", BOSS)
        self.assertEqual(rb.report_lines(self.db, "2026-11"), [])


class Pay(Case):
    """Neil, 12/10/2026: a confirmed 5-star review naming someone is $25 on
    their Time Sheet for that pay period, wherever the review was left."""
    def setUp(self):
        super().setUp()
        self.db.query(models.TimecardBonus).delete()
        self.db.commit()

    def live(self):
        B = models.TimecardBonus
        return self.db.query(B).filter(B.removed_at == "").all()

    def test_confirming_puts_25_dollars_on_the_time_sheet_and_tells_them(self):
        self.review("r1", "Maria was great", day="2026-11-10T20:00:00Z", loc="locations/2")
        self.confirm("r1")
        [b] = self.live()
        self.assertEqual((b.employee_email, b.amount, b.date), ("maria@greensglobal.com", 25.0, "2026-11-10"))
        self.assertIn("5-star Google review naming you", b.description)
        self.assertIn("11/10/2026", b.description)
        m = self.db.query(models.ReviewBonusMention).one()
        self.assertEqual(m.bonus_id, b.id)
        told = self.db.query(models.NexusNotification).filter(models.NexusNotification.title == "Bonus Added to Your Time Sheet").one()
        self.assertEqual(told.recipient, "maria@greensglobal.com")

    def test_a_review_at_any_location_pays(self):
        self.review("r1", "Maria was great", loc="locations/1")
        self.review("r2", "Maria again", loc="locations/2")
        self.confirm("r1")
        self.confirm("r2")
        self.assertEqual(len(self.live()), 2)

    def test_undo_or_reject_takes_it_back_off(self):
        self.review("r1", "Maria was great")
        self.confirm("r1")
        self.confirm("r1", status="")
        self.assertEqual(self.live(), [])
        self.confirm("r1")
        self.confirm("r1", status="rejected")
        self.assertEqual(self.live(), [])
        self.assertEqual(self.db.query(models.ReviewBonusMention).one().bonus_id, "")

    def test_confirming_twice_pays_once(self):
        self.review("r1", "Maria was great")
        self.confirm("r1")
        self.confirm("r1")
        self.assertEqual(len(self.live()), 1)

    def test_the_monthly_cap_still_holds(self):
        rb.save_settings(self.db, {"monthlyCap": 1}, BOSS)
        self.review("r1", "Maria was great", day="2026-11-10T20:00:00Z")
        self.review("r2", "Maria again", day="2026-11-12T20:00:00Z")
        self.confirm("r1")
        self.confirm("r2")
        self.assertEqual(len(self.live()), 1)

    def test_an_amount_never_saved_is_neils_25(self):
        row = self.db.get(models.NexusSetting, rb.SETTINGS_KEY)
        row.value = '{"amountCents": 0}'
        self.db.commit()
        self.assertEqual(rb.get_settings(self.db)["amountCents"], 2500)


class Yelp(Case):
    BODY = {"locationId": "locations/2", "date": "2026-11-03", "reviewer": "Y", "text": "Maria rocks", "url": "https://www.yelp.com/biz/x"}

    def test_added_matched_and_removed(self):
        rid = rb.add_yelp(self.db, self.BODY, BOSS)["id"]
        self.assertEqual(self.view()["rows"][0]["source"], "yelp")
        self.confirm(rid)
        rb.delete_yelp(self.db, rid)
        self.assertEqual(self.db.query(models.ReviewBonusMention).count(), 0)

    def test_refusals(self):
        rb.add_yelp(self.db, self.BODY, BOSS)
        for bad in ({"text": " maria  ROCKS "}, {"text": ""}, {"date": "2027-01-01"}, {"date": "x"}, {"locationId": "no"},
                    {"text": "new", "url": "javascript:alert(1)"}, {"text": "new", "url": "https://yelp.com.evil.io/x"}):
            with self.assertRaises(rb.BonusError):
                rb.add_yelp(self.db, {**self.BODY, **bad}, BOSS)

    def test_a_reported_one_stays(self):
        rid = rb.add_yelp(self.db, self.BODY, BOSS)["id"]
        self.confirm(rid)
        rb.close(self.db, "2026-11", BOSS)
        with self.assertRaises(rb.BonusError):
            rb.delete_yelp(self.db, rid)


class Close(Case):
    def test_reported_once_and_locked(self):
        self.review("r1", "Maria was great")
        self.confirm("r1")
        rb.close(self.db, "2026-11", BOSS)
        with self.assertRaises(rb.BonusError):
            rb.close(self.db, "2026-11", BOSS)
        for status in ("rejected", ""):
            with self.assertRaises(rb.BonusError):
                self.confirm("r1", status=status)
        self.assertEqual(rb.report_lines(self.db, "2026-12"), [])
        self.assertEqual(len(self.view()["rows"]), 1)

    def test_late_confirmation_goes_in_the_next_report(self):
        self.review("r1", "Maria was great")
        rb.close(self.db, "2026-11", BOSS)
        self.confirm("r1")
        self.assertEqual(len(rb.report_lines(self.db, "2026-12")), 1)

    def test_later_settings_do_not_change_a_closed_month(self):
        self.review("r1", "Maria was great")
        self.confirm("r1")
        rb.close(self.db, "2026-11", BOSS)
        rb.save_settings(self.db, {"amountCents": 9900}, BOSS)
        self.assertEqual(self.view()["totals"][0]["cents"], 2500)

    def test_cap_pays_the_oldest(self):
        rb.save_settings(self.db, {"monthlyCap": 1}, BOSS)
        self.review("r1", "Maria", day="2026-11-20T20:00:00Z", loc="locations/2")
        self.review("r2", "Maria", day="2026-11-02T20:00:00Z")
        self.confirm("r1")
        self.confirm("r2")
        self.assertEqual((self.view()["totals"][0]["mentions"], self.view()["totals"][0]["cents"]), (2, 2500))
        # The cap is the company's: the other location's copy shows the unpaid one as unpaid.
        self.assertEqual(rb.build_result(self.db, "2026-11", ["locations/2"])["totals"]["bonus"], 0)

    def test_not_the_current_month_nor_before_the_start(self):
        for m in ("2026-12", "2026-10", "bad"):
            with self.assertRaises(rb.BonusError):
                rb.close(self.db, m, BOSS)

    def test_a_review_cannot_run_as_a_formula(self):
        from openpyxl import load_workbook
        import ops_report_export as export
        self.review("r1", '=HYPERLINK("http://x","Maria")')
        self.confirm("r1")
        data, _, _ = export.render(rb.build_result(self.db, "2026-11"), "xlsx")
        cells = [c for row in load_workbook(io.BytesIO(data)).worksheets[0].iter_rows() for c in row]
        self.assertFalse([c for c in cells if c.data_type == "f" and "HYPERLINK" in str(c.value)])
        self.assertFalse([c for c in cells if "Tenant name" in str(c.value)])


class Settings(Case):
    def test_refusals(self):
        for bad in ({"amountCents": -1}, {"amountCents": True}, {"sendDay": 31}, {"startMonth": "2026-13"},
                    {"recipients": [{"email": "x@gmail.com"}]}, {"recipients": [{"email": "bad"}]},
                    {"recipients": [{"email": MGR, "locations": ["gone"]}]}, {"emailOn": True, "recipients": []}):
            with self.assertRaises(rb.BonusError):
                rb.save_settings(self.db, bad, BOSS)

    def test_left_out_and_added_by_hand(self):
        s = rb.save_settings(self.db, {"included": ["e2"], "excluded": ["e0"]}, BOSS)
        self.assertEqual({p["id"] for p in rb.people(self.db, s) if p["eligible"]}, {"e1", "e2"})

    def test_off_by_default(self):
        self.assertFalse(rb.DEFAULTS["emailOn"])


class Scan(Case):
    def setUp(self):
        super().setUp()
        self.mails = []
        for p in (mock.patch.object(graph_mail, "graph_configured", return_value=True),
                  mock.patch.object(graph_mail, "DEFAULT_FROM_EMAIL", "nexus@x.com"),
                  mock.patch.object(graph_mail, "send_mail", side_effect=lambda **k: self.mails.append(k))):
            p.start()
            self.addCleanup(p.stop)

    def on(self):
        rb.save_settings(self.db, {"emailOn": True}, BOSS)

    def test_off_and_early_send_nothing(self):
        self.assertEqual(rb.scan_once(NOW), "off")
        self.on()
        self.assertEqual(rb.scan_once(NOW.replace(day=4)), "early")
        self.assertEqual(self.mails, [])

    def test_waits_for_people_with_one_bell(self):
        self.on()
        self.review("r1", "Maria was great")
        with mock.patch.object(rb.gbp, "marketing_responders", return_value=[BOSS]):
            self.assertEqual([rb.scan_once(NOW), rb.scan_once(NOW)], ["waiting on people"] * 2)
        self.assertEqual(self.db.query(models.NexusNotification).count(), 1)
        self.assertEqual(self.mails, [])
        self.confirm("r1")
        self.assertEqual(rb.scan_once(NOW), "sent")
        self.db.expire_all()
        bell = models.NexusNotification
        self.assertTrue(self.db.query(bell).filter(bell.title != "Bonus Added to Your Time Sheet").one().actioned)

    def test_waits_for_google(self):
        self.on()
        rb.gbp.get_connection(self.db).last_sync_at = "2026-11-28T00:00:00Z"
        self.db.commit()
        self.assertEqual(rb.scan_once(NOW), "waiting for Google")

    def test_each_manager_gets_their_locations_once(self):
        self.on()
        self.review("r1", "Maria was great")
        self.review("r2", "Maria too", loc="locations/2")
        self.confirm("r1")
        self.confirm("r2")
        rb.scan_once(NOW)
        rb.scan_once(NOW)
        said = {m["to"][0]: m["html"] for m in self.mails}
        self.assertEqual(len(self.mails), 2)
        self.assertIn("1 confirmed mention ", said[MGR])
        self.assertIn("2 confirmed mentions ", said[AREA])
        self.assertNotIn("border-left", said[AREA])

    def test_a_failure_retries_only_who_was_missed(self):
        self.on()
        ok = graph_mail.send_mail.side_effect

        def flaky(**k):
            if k["to"] == [AREA]:
                raise graph_mail.GraphMailError("down")
            ok(**k)
        graph_mail.send_mail.side_effect = flaky
        rb.scan_once(NOW)
        self.assertEqual(rb.scan_once(NOW), "retry later")
        graph_mail.send_mail.side_effect = ok
        rb.send_report(self.db, "2026-11")
        self.assertEqual(sorted(m["to"][0] for m in self.mails), [AREA, MGR])

    def test_a_copy_before_closing_says_draft_and_locks_nothing(self):
        self.review("r1", "Maria <b>great</b>")
        self.confirm("r1")
        rb.send_me(self.db, "2026-11", BOSS)
        self.assertIn("(Draft)", self.mails[0]["subject"])
        self.assertIsNone(self.db.get(models.ReviewBonusReport, "2026-11"))


class Gates(unittest.TestCase):
    def test_every_route_needs_the_marketing_grant(self):
        from routers import review_bonus as r
        for route in r.router.routes:
            calls = [d.call for d in route.dependant.dependencies]
            self.assertTrue(r.can_decide in calls or r.can_manage in calls, route.path)
            if any(route.path.endswith(x) for x in ("/settings", "/close", "/send", "/send-me")):
                self.assertIn(r.can_manage, calls)


if __name__ == "__main__":
    unittest.main()
