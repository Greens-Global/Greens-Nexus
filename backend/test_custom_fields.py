"""
Unit tests for custom fields phase 1 - routers.task_config option normalization,
typed value coercion, and per-project scoping.

Uses a throwaway sqlite file so it never touches the real dev DB
(greens_nexus.db) or Supabase. No network needed.

Run with: python -m unittest test_custom_fields -v
"""
import os
import tempfile
import unittest

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"

import database
import models
from routers.task_config import (
    normalize_field_options, coerce_custom_field_values, field_applies_to, field_required_in,
)


class NormalizeOptionsTests(unittest.TestCase):
    def test_plain_strings_still_read_back(self):
        """Rows written before options carried colors hold bare strings - if
        those stopped normalizing, every existing select would render empty."""
        out = normalize_field_options(["Low", "High"])

        self.assertEqual([o["label"] for o in out], ["Low", "High"])
        self.assertEqual([o["id"] for o in out], ["Low", "High"])
        self.assertTrue(all(o["color"] for o in out))

    def test_objects_keep_their_color(self):
        out = normalize_field_options([{"id": "a", "label": "Alpha", "color": "#ff0000"}])
        self.assertEqual(out, [{"id": "a", "label": "Alpha", "color": "#ff0000"}])

    def test_missing_color_is_assigned_from_the_palette(self):
        out = normalize_field_options([{"label": "One"}, {"label": "Two"}])
        self.assertTrue(all(o["color"].startswith("#") for o in out))
        self.assertNotEqual(out[0]["color"], out[1]["color"])

    def test_an_intacct_entity_number_is_kept_beside_the_name(self):
        """Neil, 12/17/2026: type the entity's number to pick it. A clean number
        is kept; anything else is dropped, never stored half-right."""
        out = normalize_field_options([
            {"label": "MCD Service Inc.", "code": " 56000 "},
            {"label": "Sub", "code": "12000-1"},
            {"label": "Bad", "code": "56a"},
            {"label": "None"},
        ])
        self.assertEqual([o.get("code") for o in out], ["56000", "12000-1", None, None])
        self.assertEqual(out[0]["id"], "MCD Service Inc.")   # the stored value stays the name

    def test_a_new_option_never_takes_the_id_of_a_renamed_one(self):
        # "Phase 1" was renamed "Phase One" and tasks still store its id; a new
        # option called "Phase 1" is a different option.
        got = normalize_field_options([{"id": "Phase 1", "label": "Phase One"}, {"label": "Phase 1"}, "Phase 1"])
        self.assertEqual([(o["id"], o["label"]) for o in got],
                         [("Phase 1", "Phase One"), ("Phase 1 (2)", "Phase 1"), ("Phase 1 (2)", "Phase 1")])

    def test_blank_options_are_dropped(self):
        self.assertEqual(normalize_field_options(["", "  ", {"label": ""}, None]), [])


class CoerceValuesTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        models.Base.metadata.create_all(bind=database.engine)

    @classmethod
    def tearDownClass(cls):
        database.engine.dispose()
        os.remove(_tmp_db.name)

    def setUp(self):
        self.db = database.SessionLocal()
        self.db.query(models.TaskCustomField).delete()
        self.db.add_all([
            models.TaskCustomField(id="f-num", name="Points", type="number"),
            models.TaskCustomField(id="f-date", name="Ship", type="date"),
            models.TaskCustomField(id="f-check", name="Billable", type="checkbox"),
            models.TaskCustomField(id="f-sel", name="Stage", type="select",
                                   options=[{"id": "s1", "label": "Design", "color": "#2563eb"},
                                            {"id": "s2", "label": "Build", "color": "#16a34a"}]),
            models.TaskCustomField(id="f-text", name="Notes", type="text"),
        ])
        self.db.commit()

    def tearDown(self):
        self.db.close()

    def test_numbers_stop_being_strings(self):
        got = coerce_custom_field_values(self.db, {"f-num": "8"})
        self.assertEqual(got, {"f-num": 8})
        self.assertIsInstance(got["f-num"], int)

    def test_decimal_numbers_keep_their_fraction(self):
        self.assertEqual(coerce_custom_field_values(self.db, {"f-num": "2.5"}), {"f-num": 2.5})

    def test_unparseable_number_is_dropped_not_stored_wrong(self):
        self.assertEqual(coerce_custom_field_values(self.db, {"f-num": "eight"}), {})

    def test_checkbox_accepts_the_shapes_widgets_send(self):
        for raw, want in ((True, True), ("true", True), ("on", True), (False, False), ("no", False)):
            self.assertEqual(coerce_custom_field_values(self.db, {"f-check": raw}),
                             {"f-check": want}, raw)

    def test_dates_are_truncated_to_a_plain_day(self):
        self.assertEqual(coerce_custom_field_values(self.db, {"f-date": "2026-08-01T00:00:00Z"}),
                         {"f-date": "2026-08-01"})

    def test_select_accepts_an_option_id(self):
        self.assertEqual(coerce_custom_field_values(self.db, {"f-sel": "s1"}), {"f-sel": "s1"})

    def test_select_accepts_a_label_and_stores_the_id(self):
        """The task editors have always sent plain labels - accepting them keeps
        existing clients working while normalizing what lands in the column."""
        self.assertEqual(coerce_custom_field_values(self.db, {"f-sel": "Build"}), {"f-sel": "s2"})

    def test_two_options_that_swapped_names_keep_their_own_values(self):
        f = self.db.get(models.TaskCustomField, "f-sel")
        f.options = [{"id": "Design", "label": "Build"}, {"id": "Build", "label": "Design"}]
        self.db.commit()
        self.assertEqual(coerce_custom_field_values(self.db, {"f-sel": "Design"}), {"f-sel": "Design"})
        self.assertEqual(coerce_custom_field_values(self.db, {"f-sel": "Build"}), {"f-sel": "Build"})

    def test_select_value_that_is_no_longer_an_option_is_dropped(self):
        """Editing a field used to leave tasks holding dead option labels that no
        grouping or rollup could make sense of."""
        self.assertEqual(coerce_custom_field_values(self.db, {"f-sel": "Retired"}), {})

    def test_unknown_field_ids_are_dropped(self):
        self.assertEqual(coerce_custom_field_values(self.db, {"f-deleted": "x"}), {})

    def test_empty_values_are_dropped_rather_than_stored_blank(self):
        self.assertEqual(coerce_custom_field_values(self.db, {"f-text": "", "f-num": None}), {})

    def test_non_dict_input_is_tolerated(self):
        """Inbound Asana tasks come through the same create path; this must never
        raise, whatever it's handed."""
        for bad in (None, [], "", 0):
            self.assertEqual(coerce_custom_field_values(self.db, bad), {})

    def test_a_full_mixed_payload_round_trips(self):
        got = coerce_custom_field_values(self.db, {
            "f-num": "3", "f-date": "2026-09-30", "f-check": "true",
            "f-sel": "Design", "f-text": 42,
        })
        self.assertEqual(got, {"f-num": 3, "f-date": "2026-09-30", "f-check": True,
                               "f-sel": "s1", "f-text": "42"})

    # Batch edit (Oct 13 2026): setting Property on a dozen selected tasks.
    def test_a_bulk_value_is_merged_into_what_the_task_already_has(self):
        from routers.tasks import _merge_custom_field_values
        got = _merge_custom_field_values(self.db, {"f-num": 3, "f-text": "keep"}, {"f-sel": "Build"})
        self.assertEqual(got, {"f-num": 3, "f-text": "keep", "f-sel": "s2"})

    def test_a_bulk_blank_clears_just_that_field(self):
        from routers.tasks import _merge_custom_field_values
        got = _merge_custom_field_values(self.db, {"f-num": 3, "f-sel": "s1"}, {"f-sel": ""})
        self.assertEqual(got, {"f-num": 3})

    def test_a_bulk_value_that_cannot_be_stored_leaves_the_task_alone(self):
        from routers.tasks import _merge_custom_field_values
        current = {"f-sel": "s1"}
        self.assertEqual(_merge_custom_field_values(self.db, current, {"f-sel": "No such option"}), {"f-sel": "s1"})
        self.assertEqual(_merge_custom_field_values(self.db, None, "not a dict"), {})


class RequiredPerProjectTests(unittest.TestCase):
    """Required in some projects, not all (Neil, Oct 13 2026)."""
    def _f(self, **kw):
        base = dict(id="f-prop", name="Property", type="select", project_ids=["p1", "p2", "p3"],
                    required=False, required_project_ids=[], read_only=False, applies_to='["task"]')
        base.update(kw)
        return models.TaskCustomField(**base)

    def test_required_only_in_the_projects_ticked(self):
        f = self._f(required_project_ids=["p2"])
        self.assertTrue(field_required_in(f, "p2"))
        self.assertFalse(field_required_in(f, "p1"))
        self.assertFalse(field_required_in(f, ""))

    def test_the_old_everywhere_switch_still_means_everywhere_it_applies(self):
        f = self._f(required=True)
        self.assertTrue(field_required_in(f, "p1"))
        self.assertFalse(field_required_in(f, "p-elsewhere"))    # the field is not on that project

    def test_never_for_a_field_that_cannot_be_filled_in(self):
        self.assertFalse(field_required_in(self._f(required_project_ids=["p2"], read_only=True), "p2"))
        self.assertFalse(field_required_in(self._f(required_project_ids=["p2"], applies_to='["project"]'), "p2"))


class ScopingTests(unittest.TestCase):
    def test_empty_project_ids_means_every_project(self):
        """The pre-scoping behavior. Upgrading must not hide anyone's fields."""
        f = models.TaskCustomField(id="f", name="Global", type="text", project_ids=[])
        self.assertTrue(field_applies_to(f, "proj-1"))
        self.assertTrue(field_applies_to(f, ""))

    def test_a_scoped_field_only_applies_to_its_projects(self):
        f = models.TaskCustomField(id="f", name="Scoped", type="text", project_ids=["proj-1"])
        self.assertTrue(field_applies_to(f, "proj-1"))
        self.assertFalse(field_applies_to(f, "proj-2"))
        self.assertFalse(field_applies_to(f, ""))

    def test_blank_entries_do_not_make_a_field_look_scoped(self):
        f = models.TaskCustomField(id="f", name="Sloppy", type="text", project_ids=["", None])
        self.assertTrue(field_applies_to(f, "proj-9"))


if __name__ == "__main__":
    unittest.main()
