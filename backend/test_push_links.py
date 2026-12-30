"""Every bell's push carries the web address of its record (push._url_for),
the same place the web bell opens (NotificationBell.jsx destinationFor), so
a tap on the iPhone or in a browser lands on the record, not the dashboard."""
import json
import unittest

import models
import push


def bell(ntype="notice", action=None):
    return models.NexusNotification(type=ntype, title="t", body="b",
                                    action=json.dumps(action) if isinstance(action, dict) else (action or ""))


class UrlForTests(unittest.TestCase):
    def test_explicit_link_wins(self):
        self.assertEqual(push._url_for(bell(action={"url": "/timeclock", "taskId": "t1"})), "/timeclock")

    def test_other_sites_are_refused(self):
        self.assertEqual(push._url_for(bell(action={"url": "//evil.example.com/x"})), "/")
        self.assertEqual(push._url_for(bell(action={"href": "https://evil.example.com"})), "/")
        self.assertEqual(push._url_for(bell(action={"path": "/\\evil"})), "/")

    def test_task_bell_opens_the_task(self):
        self.assertEqual(push._url_for(bell("task_assigned", {"view": "tasks", "sub": "mine", "taskId": "T 7"})),
                         "/tasks?task=T%207")

    def test_ticket_bell_opens_the_ticket(self):
        self.assertEqual(push._url_for(bell("ticket_reply", {"view": "tickets", "ticketId": "k9"})), "/tickets?ticket=k9")
        self.assertEqual(push._url_for(bell("ticket_reply", {"view": "support", "ticketId": "k9"})),
                         "/help-center?ticket=k9")

    def test_type_only_bells(self):
        self.assertEqual(push._url_for(bell("time_missed_out")), "/timeclock")
        self.assertEqual(push._url_for(bell("req_pending")), "/workday/purchase")
        self.assertEqual(push._url_for(bell("perm_assign")), "/itemmanagement/mystuff")
        self.assertEqual(push._url_for(bell("checkout_pending")), "/itemmanagement/requests:approve")
        self.assertEqual(push._url_for(bell("ir_distribution_paid")), "/investor-relations/investor-distributions")

    def test_view_and_tab_use_the_address_bar_names(self):
        self.assertEqual(push._url_for(bell("timesheet_approve_due", {"view": "myhr", "sub": "timesheet"})),
                         "/workday/timesheet")
        self.assertEqual(push._url_for(bell("kb_comment", {"view": "sop", "sub": "page:p1"})), "/sop/page:p1")
        self.assertEqual(push._url_for(bell("x", {"view": "shifts", "sub": "schedule"})), "/team/schedule")
        self.assertEqual(push._url_for(bell("x", {"view": "dashboard"})), "/")

    def test_odd_views_and_bad_json_fall_back(self):
        self.assertEqual(push._url_for(bell("x", {"view": "a/b?c"})), "/")
        self.assertEqual(push._url_for(bell("x", "not json")), "/")
        self.assertEqual(push._url_for(bell("x")), "/")


if __name__ == "__main__":
    unittest.main()
