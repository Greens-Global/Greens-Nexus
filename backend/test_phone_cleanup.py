"""phone_cleanup.py - what it changes, and what it leaves for a person.

    python -m pytest test_phone_cleanup.py
"""
import os
import tempfile

_tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
_tmp.close()
os.environ["DATABASE_URL"] = f"sqlite:///{_tmp.name}"
os.environ.setdefault("NEXUS_SKIP_AUTH", "true")

import database  # noqa: E402
import models  # noqa: E402
import phone_cleanup as pc  # noqa: E402


def test_only_a_certain_number_is_rewritten():
    assert pc.tidy("5551234567", "US") == "+1 (555) 123-4567"
    assert pc.tidy("+15551234567") == "+1 (555) 123-4567"
    assert pc.tidy("98765 43210", "IN") == "+91 98765 43210"
    assert pc.tidy("+91-9876543210", "US") == "+91 98765 43210"
    for raw, country in (("5551234567", ""), ("555-1234", "US"), ("555-123-4567 x12", "US"),
                         ("+44 20 7946 0958", "US"), ("555-123-4567 / 555-123-4568", "US"), ("0551234567", "US")):
        assert pc.tidy(raw, country) == ""


def test_a_guess_the_data_argues_with_is_left():
    # On a US record, but it is someone's Indian number elsewhere.
    assert pc.tidy("8697194135", "US", frozenset({"8697194135"})) == ""
    assert pc.tidy("8697194135", "IN", frozenset({"8697194135"})) == "+91 86971 94135"
    # An India record's office line, written the US way.
    assert pc.tidy("951-633-4334", "IN") == ""


def test_a_dry_run_writes_nothing_and_apply_does():
    models.Base.metadata.create_all(bind=database.engine)
    db = database.SessionLocal()
    db.add(models.HrEntity(id="co", name="Co", country="US"))
    db.add(models.NexusEmployee(id="e1", first_name="Ana", last_name="Lee", work_email="ana@x.com", company="co",
                                phone="5551234567", personal={"dob": "1990-01-01", "emergency": {"name": "Bo", "phone": "5559876543"}}))
    db.add(models.HrCandidate(id="c1", first_name="Cy", last_name="Dunn", company="co", phone="call me"))
    db.commit()
    changed, left = pc.run(db)
    db.expire_all()
    assert len(changed) == 2 and [x[2] for x in left] == ["call me"]
    assert db.get(models.NexusEmployee, "e1").phone == "5551234567"
    pc.run(db, apply=True)
    db.expire_all()
    e = db.get(models.NexusEmployee, "e1")
    assert e.phone == "+1 (555) 123-4567"
    assert e.personal == {"dob": "1990-01-01", "emergency": {"name": "Bo", "phone": "+1 (555) 987-6543"}}
    assert db.get(models.HrCandidate, "c1").phone == "call me"
    assert pc.run(db)[0] == []          # run twice, nothing more to do
    db.close()
