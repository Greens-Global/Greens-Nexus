"""Who may post to Intacct, moved into Roles & Access once (Neil, 12/30/2026).

Neil: "The settings should really not be in ask my accountant it should be
linked to the roles and managed through the access there."

So posting to Intacct is its OWN access - the `intacct-post` module grant
(ama_review.pushers reads it) - and no tier and no Accounting level opens it.
Until now the list was the Bookkeepers in AMA Settings, empty on production,
so it came from names in the code. This pass gives the SAME people the grant,
through two Access Groups (not job roles: a job role also holds people who may
not post), and records itself in nexus_settings under MARK so it never runs
again: someone a Super Administrator takes out later stays out.

  Bookkeepers       Full    posts, and other people's changes wait on them
  Post To Intacct   Editor  posts their own and anyone's; nothing waits on them

A group that already grants it is left exactly as it is and nothing is made.
When nobody is found (a new, empty database) nothing is made and no mark is
written, so the next start looks again. Change who may post in Settings >
People & Access > Roles & Access, never here.
"""
import uuid
from datetime import datetime, timezone

from sqlalchemy.orm import Session

import accounting_assumptions as assumptions

MARK = "accounting.post_access_set_2026_12_30"
MODULE_ID = "intacct-post"
BY = "post_access_seed"
KEEPERS = ("Bookkeepers", "Posts journal entries and other changes to Intacct. Changes other people propose wait on them.")
ALSO = ("Post To Intacct", "Posts journal entries and other changes to Intacct. Nothing waits on them.")


def _grants_it(allowed_modules: str) -> bool:
    return any(part.strip().partition(":")[0] == MODULE_ID for part in (allowed_modules or "").split(","))


def _match_names(db: Session, names) -> list[str]:
    """Work emails of the names on the People list: a "First Last" name matches
    both, a first name alone the first name. A name that matches nobody or more
    than one live, active person is left out, never guessed."""
    from models import NexusEmployee
    people = [p for p in db.query(NexusEmployee).all()
              if not (p.deleted_at or "") and (p.status or "active") not in ("inactive", "offboarded") and (p.work_email or "").strip()]
    found = []
    for name in names:
        first, _, last = name.lower().partition(" ")
        hits = {p.work_email.strip().lower() for p in people
                if (p.first_name or "").strip().lower() == first and (not last or (p.last_name or "").strip().lower() == last)}
        if len(hits) == 1 and not hits & set(found):
            found += hits
    return found


def who_posts_today(db: Session) -> tuple[list[str], list[str]]:
    """(bookkeepers, the others who may post) by the rule this replaces: the
    list in AMA Settings, else the server's own, else the team's names."""
    from models import AccountingAmaSetting
    row = db.query(AccountingAmaSetting).filter(AccountingAmaSetting.entity_code == "").first()
    keepers = ([str(e).strip().lower() for e in ((row.bookkeepers if row else None) or []) if e]
               or list(assumptions.AMA_BOOKKEEPERS_FALLBACK) or _match_names(db, assumptions.AMA_BOOKKEEPER_SEED_NAMES))
    return keepers, [e for e in _match_names(db, assumptions.AMA_ALSO_PUSH_NAMES) if e not in keepers]


def apply_once(db: Session) -> dict | None:
    """{"bookkeepers": [...], "others": [...]} of who got it; both empty when a
    group already granted it or nobody was found; None when it already ran."""
    from models import NexusGroup, NexusGroupMember, NexusSetting
    import cache

    if db.get(NexusSetting, MARK):
        return None
    now = datetime.now(timezone.utc).isoformat()
    out = {"bookkeepers": [], "others": []}
    if not any(_grants_it(g.allowed_modules) for g in db.query(NexusGroup).all()):
        keepers, others = who_posts_today(db)
        if not keepers and not others:
            return out
        for (name, words), level, emails in ((KEEPERS, "full", keepers), (ALSO, "editor", others)):
            if not emails:
                continue
            gid = str(uuid.uuid4())
            db.add(NexusGroup(id=gid, name=name, department="", allowed_modules=f"{MODULE_ID}:{level}", created_by=BY, created_at=now,
                              is_job_role=0, tier="", description=words, company_id=""))
            for e in dict.fromkeys(emails):
                db.add(NexusGroupMember(group_id=gid, email=e, added_by=BY, added_at=now))
        out = {"bookkeepers": keepers, "others": others}
    db.add(NexusSetting(key=MARK, value=now, updated_by="startup", updated_at=now))
    db.commit()
    cache.module_grants.invalidate()
    return out
