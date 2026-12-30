"""People review, 12/29/2026 - More Details on the People list
(hr_custom_fields.attach_list_values).

The list used to ask, for every person, who the caller is to them - for a
Viewer or Editor one HR-contact lookup a row. The caller is the same for
every row, so it is asked once a company (and once for the caller's own row).

Pins: the values each caller sees are exactly what asking per person gave -
HR Only only for HR for that company, the caller's own row as the employee -
and the lookups no longer grow with the list.

    python -m pytest test_people_review_reads_fields.py -q
"""
import os
import tempfile
import unittest

_tmp_db = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp_db.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp_db.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

from sqlalchemy import event  # noqa: E402

import auth  # noqa: E402
import cache  # noqa: E402
import database  # noqa: E402
import hr_custom_fields as cf  # noqa: E402
import models  # noqa: E402

models.Base.metadata.create_all(bind=database.engine)

D = "@greensglobal.com"
VIEWER = "vic.viewer" + D     # People viewer grant; the HR contact of company A
FULL = "hana.hr" + D          # Full People grant
MGR = "max.mgr" + D           # manager tier
ADMIN = "ada.admin" + D
CO_A, CO_B = "co-a", "co-b"


def tearDownModule():
    database.engine.dispose()
    try:
        os.remove(_tmp_db.name)
    except (FileNotFoundError, PermissionError):
        pass


class ListValues(unittest.TestCase):
    def setUp(self):
        db = self.db = database.SessionLocal()
        for m in (models.NexusEmployee, models.NexusGroup, models.NexusGroupMember, models.NexusAccessScope,
                  models.NexusRole, models.HrEntity, models.EmployeeCustomField):
            db.query(m).execution_options(include_deleted=True).delete()
        db.add(models.HrEntity(id=CO_A, name="Company A", hr_contact_email=f"someone{D}, {VIEWER}"))
        db.add(models.HrEntity(id=CO_B, name="Company B"))
        for n, (key, vis, co) in enumerate((("secret", "hr_only", ""), ("shirt", "employee_view", ""),
                                            ("nickname", "employee_edit", ""), ("b_only", "employee_view", CO_B))):
            db.add(models.EmployeeCustomField(id=f"f{n}", field_key=key, label=key.title(), field_type="text",
                                              visibility=vis, company_id=co, sort_order=n, archived=0))
        values = {"secret": "Late twice", "shirt": "M", "nickname": "Ace", "b_only": "yes"}
        people = [(VIEWER, CO_A), (FULL, CO_A), (MGR, CO_A), (ADMIN, CO_B)]
        people += [(f"a{n}{D}", CO_A) for n in range(12)] + [(f"b{n}{D}", CO_B) for n in range(12)]
        people += [(f"none{D}", "")]
        for i, (em, co) in enumerate(people):
            db.add(models.NexusEmployee(id=f"e{i:02d}", first_name=em.split("@")[0], last_name="T", work_email=em,
                                        company=co, status="active", deleted_at="", custom_fields=dict(values)))
        db.add(models.NexusRole(email=MGR, role="manager"))
        db.add(models.NexusRole(email=ADMIN, role="administrator"))
        db.add(models.NexusGroup(id="g-view", name="People Viewers", allowed_modules="hr:viewer"))
        db.add(models.NexusGroupMember(group_id="g-view", email=VIEWER))
        db.add(models.NexusGroup(id="g-hr", name="People HR", allowed_modules="hr:full"))
        db.add(models.NexusGroupMember(group_id="g-hr", email=FULL))
        db.commit()
        cache.module_grants.invalidate()
        auth._role_cache.clear()
        self.rows = db.query(models.NexusEmployee).order_by(models.NexusEmployee.id).all()

    def tearDown(self):
        self.db.close()

    def listed(self, user):
        out = [{} for _ in self.rows]
        cf.attach_list_values(self.db, user, self.rows, out)
        return {e.work_email: o["customFields"] for e, o in zip(self.rows, out)}

    def one_by_one(self, user):
        """What the list gave before: the audience asked per person."""
        fields = cf.all_fields(self.db)
        return {e.work_email: cf.values_for(e, cf.fields_for(fields, e.company or "", cf.audience_for(user, e, self.db)))
                for e in self.rows}

    def test_every_caller_sees_exactly_what_asking_per_person_gave(self):
        for who, level in ((VIEWER, 1), (FULL, 1), (MGR, 3), (ADMIN, 4)):
            user = {"email": who, "level": level}
            self.assertEqual(self.listed(user), self.one_by_one(user), who)

    def test_a_viewer_sees_hr_only_where_they_are_the_hr_contact_and_nowhere_else(self):
        got = self.listed({"email": VIEWER, "level": 1})
        self.assertEqual(got[f"a0{D}"], {"secret": "Late twice", "shirt": "M", "nickname": "Ace"})   # HR contact of A
        self.assertEqual(got[f"b0{D}"], {"shirt": "M", "nickname": "Ace", "b_only": "yes"})          # a viewer in B
        self.assertEqual(got[VIEWER], {"shirt": "M", "nickname": "Ace"})                             # their own row: the employee
        self.assertEqual(got[f"none{D}"], {"shirt": "M", "nickname": "Ace"})

    def test_the_lookups_do_not_grow_with_the_list(self):
        seen = []

        def note(conn, cursor, statement, parameters, context, executemany):
            seen.append(statement)
        user = {"email": VIEWER, "level": 1}
        self.listed(user)                               # warm the grant cache
        event.listen(database.engine, "before_cursor_execute", note)
        try:
            self.listed(user)
        finally:
            event.remove(database.engine, "before_cursor_execute", note)
        contacts = [s for s in seen if "FROM hr_entities" in s]
        self.assertEqual(len(contacts), 2, contacts)    # company A and company B - not one for each of 29 people

    def test_no_fields_is_an_empty_object_a_row(self):
        self.db.query(models.EmployeeCustomField).delete()
        self.db.commit()
        self.rows = self.db.query(models.NexusEmployee).order_by(models.NexusEmployee.id).all()
        self.assertEqual(set(map(str, self.listed({"email": VIEWER, "level": 1}).values())), {"{}"})


if __name__ == "__main__":
    unittest.main()
