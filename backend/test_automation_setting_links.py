"""Every "Settings" link on Workflows > Automations names a place Settings has.

Until 12/05/2026 each job's link carried a key from before the Settings merge
(`notifications:briefing`, `time-clock:payroll`, ...) under the retired view
`admin`, and all 43 opened People & Access. The subjects and groups live in
the frontend (views/AdminConsole.jsx), so this reads them from that file: a
renamed subject or group fails here instead of sending people to the wrong
screen.

    python -m pytest test_automation_setting_links.py
"""
import os
import re
import unittest

os.environ.setdefault("DATABASE_URL", "sqlite://")

from workflows import automations  # noqa: E402

CONSOLE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "frontend", "src", "views",
                       "AdminConsole.jsx")


def _settings_map():
    with open(CONSOLE, encoding="utf-8") as fh:
        src = fh.read()
    start = src.index("const SUBJECTS = [")
    subjects = set(re.findall(r"\{ key: '([a-z-]+)', section: '", src[start:src.index("const SUBJECT_KEYS", start)]))
    groups = dict(re.findall(r"\{ id: '([a-z0-9-]+)', subject: '([a-z-]+)'", src))
    return subjects, groups


class AutomationSettingLinks(unittest.TestCase):
    def test_the_console_was_read(self):
        subjects, groups = _settings_map()
        self.assertIn("emails", subjects)
        self.assertGreater(len(subjects), 10)
        self.assertEqual(groups.get("kb-reminders"), "emails")
        self.assertGreater(len(groups), 40)

    def test_every_link_names_a_real_subject_and_group(self):
        subjects, groups = _settings_map()
        linked = [j for j in automations.jobs() if j["settingLink"]]
        self.assertGreater(len(linked), 20)
        for job in linked:
            link = job["settingLink"]
            with self.subTest(job=job["key"]):
                self.assertEqual(link["view"], "admin-console")
                subject, _, group = link["sub"].partition(":")
                self.assertIn(subject, subjects, f"{job['key']}: Settings has no subject '{subject}'")
                if group:
                    self.assertEqual(groups.get(group), subject,
                                     f"{job['key']}: '{group}' is not a group of Settings > {subject}")


if __name__ == "__main__":
    unittest.main()
