"""A push error says what happened and how to fix it (ama_push_help). The
errors are the ones production's push log held on 12/23/2026."""
import unittest

import ama_push_help as h
import ama_review

SID = "[Support ID: gMlYeWEBXMLGW123606867-AG%7EayR]"
CROSS = (f"Intacct: Journal entries typically require a source entity, or must be balanced across entities. {SID} - "
         "Transactions do not balance for Entities 30000, 32000 - Could not update the Transaction record")
ROW = {"amount": -1200, "location": "30001", "toLocation": "32001"}
BEFORE = {"lines": [{"amount": 1200, "trType": 1, "accountNo": "11455", "accountTitle": "VENMO-Archana"},
                    {"amount": 1200, "trType": -1, "accountNo": "63501", "accountTitle": "? Ask My Accountant"}]}


class Explain(unittest.TestCase):
    def test_entities_that_do_not_balance(self):
        out = h.explain(CROSS, row=ROW, other=h.other_side(BEFORE, ROW))
        self.assertEqual(out["what"], "This moves $1,200.00 from entity 30000 to 32000, but the other side (11455 VENMO-Archana) stays in 30000.")
        self.assertTrue(out["fix"].startswith("Push again"))
        self.assertTrue(out["fix"].endswith("book it in Intacct as an inter-entity entry, or change the location back to 30001."))
        self.assertEqual(out["raw"], CROSS)

    def test_the_same_reason_held_by_nexus_reads_the_same(self):
        # As changes held before 12/24/2026 keep it.
        own = ("This change would leave the entry out of balance within each entity, and Intacct refuses that. Keep the line in entity 56000, "
               "or change a line in the other entity to match. Nothing was sent. (Entity 56000 would be 500.00 out, entity 77000 would be 500.00 out.)")
        out = h.explain(own, row={"amount": 500, "location": "56001", "toLocation": "77000"})
        self.assertEqual(out["what"], "This moves $500.00 from entity 56000 to 77000, but the other side of the entry stays in 56000.")
        self.assertIn("back to 56001", out["fix"])
        self.assertEqual(out["raw"], "")

    def test_without_the_locations_nothing_is_made_up(self):
        out = h.explain(CROSS, row={"amount": 5, "location": "30001", "toLocation": ""})
        self.assertNotIn("$", out["what"])

    def test_the_other_refusals(self):
        cases = [
            (f"Intacct: There's an entry that was reconciled on 08/31/2026. You cannot delete a reconciled journal entry. {SID} - Unreconcile",
             "reconciled on 08/31/2026, and Intacct won't change it", "un-reconcile it in Intacct"),
            (f"Intacct: Exchange Rate Type is not valid {SID} - Enter a valid Exchange Rate Type", "refused the exchange rate", "Push again"),
            (f"Intacct: You do not have permission for API operation UPDATE on objects of type glbatch {SID}", "login isn't allowed", "Send it to IT"),
            (f"Intacct: API operation 'UPDATE' cannot be performed on objects of type cctransaction {SID}", "login isn't allowed", "Send it to IT"),
            (f"Intacct: Field Department key on line 1 is one of many fields that cannot be changed in a partially editable transaction. {SID}",
             "refused Department on line 1", "If you picked a new Department, put the old one back and push again"),
        ]
        for error, what, fix in cases:
            out = h.explain(error)
            self.assertIn(what, out["what"])
            self.assertIn(fix, out["fix"])
            self.assertEqual(out["raw"], error)
            self.assertNotIn("Support ID", out["what"] + out["fix"])

    def test_locked_is_said_only_when_intacct_says_it(self):
        """Charmi, 12/24/2026 (IA-1056361): nothing was locked in Intacct."""
        for field in ("Field Department key on line 1 is one of many fields", "These are fields"):
            out = h.explain(f"Intacct: {field} that cannot be changed in a partially editable transaction. {SID}")
            self.assertIn("allows only some fields", out["what"])
            self.assertNotIn("is locked", h.sentence(out))
            self.assertNotIn("locking", h.sentence(out))
        real = h.explain(f"Intacct: This transaction is locked by another user. {SID}")
        self.assertEqual(real["what"], "This transaction is locked by another user.")

    def test_an_error_nobody_has_seen_keeps_intaccts_sentence(self):
        out = h.explain(f"Intacct: The widget is not valid {SID} - Could not update")
        self.assertEqual(out["what"], "The widget is not valid.")
        self.assertEqual(out["fix"], "Nothing was changed. Try once more, then send IT the details.")

    def test_nexus_own_reasons_stay_as_written(self):
        own = "Line 2 is reconciled in Intacct. Un-reconcile it first."
        self.assertEqual(h.explain(own), {"what": own, "fix": "", "raw": ""})
        out = h.explain("R-360d11e9: No credit card transaction line matches this summary line (account and amount). Make this change in Intacct.")
        self.assertNotIn("R-360d11e9", out["what"])
        self.assertIn("make this change in Intacct", out["fix"])

    def test_check_in_intacct_never_says_nothing_changed(self):
        moved = h.explain("The entry's lines have new record numbers in Intacct. Check that its bank transaction is still matched.", check=True)
        self.assertEqual(moved["what"], "The change went through, but Intacct renumbered a line.")
        self.assertIn("Matched or Cleared", moved["fix"])
        self.assertIn("Do not push it again", moved["fix"])
        self.assertTrue(moved["inIntacct"])
        # An entity out of balance is never hidden behind the new numbers.
        both = h.explain("The inter-entity lines Intacct adds could not be confirmed: entity 12000 is 29.76 out, entity 30000 is 29.76 out. "
                         "The entry's lines have new record numbers in Intacct. Check that its bank transaction is still matched.", check=True)
        self.assertIn("entity 12000 is 29.76 out", both["what"])
        self.assertNotIn("inIntacct", both)
        blank = h.explain("Line 2: ITEMID (none) in Intacct, HC01 sent.", check=True)
        self.assertEqual(blank["what"], "The change went through, but Intacct left Item blank on line 2 (HC01 was sent).")
        project = h.explain("Line 2: PROJECTID (none) in Intacct, 3000-5 sent.", check=True)
        self.assertIn("left Project-Job blank on line 2", project["what"])
        self.assertIn("Push again", project["fix"])
        for e in ("Intacct took the update, but reading the entry back failed: Intacct: x", "Intacct shows 3 lines on the entry, 2 were sent."):
            self.assertNotIn("Nothing was changed", h.sentence(h.explain(e, check=True)))

    def test_no_error_no_words(self):
        self.assertIsNone(h.explain(""))
        self.assertEqual(h.sentence(None), "")


class ProjectJob(unittest.TestCase):
    def test_project_job_is_intaccts_class(self):
        """Entry 93307: sent as PROJECTID, Intacct left it blank."""
        rv = {"fields": {"project": {"id": "3000-5", "name": "5753 Ironwood St"}}}
        self.assertEqual(list(ama_review.field_changes(rv)), ["CLASSID"])
        self.assertEqual(ama_review._CARD_FIELD["CLASSID"], "CLASSID")


if __name__ == "__main__":
    unittest.main()
