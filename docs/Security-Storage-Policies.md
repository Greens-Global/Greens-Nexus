# Storage Policies - closing the anon-key uploads (12/09/2026)

## Why

Until this change every browser upload went straight to Supabase storage with
the PUBLIC anon key (`frontend/src/lib/supabase.js`). For that to work, storage
had policies on `storage.objects` letting the `anon` role INSERT (and often
SELECT) in the evidence buckets. The anon key ships in the JS bundle, so anyone
on the internet could write unlimited files of any type into the private
buckets, and list them.

Now every upload asks the API first - `POST /storage/upload-url`
(`backend/routers/storage_uploads.py`): signed in, a known bucket, only the
folders that bucket's features use, a type and size cap per bucket, and the
record's own check where the path names one - and uploads with the one-time
token the API signs with the service key (`frontend/src/lib/signedUpload.js`).
A signed upload does not need any storage policy, so the anon policies can go.

## When

AFTER the change is deployed - first on dev (once it is merged to `dev` and
the dev site is serving the new build), then on prod (once it is in `main`).
Dropping them before the new frontend is live breaks every upload in Nexus.

Run in the Supabase SQL editor of each project (`greens-nexus-dev`, then
production). Nothing here touches a table outside `storage`.

## 1. Save what is there now (also the rollback)

```sql
select policyname, cmd, roles, qual, with_check
from pg_policies
where schemaname = 'storage' and tablename = 'objects';
```

Copy the result somewhere safe before going on. To roll back, re-create a
dropped policy from its row (`create policy "<policyname>" on storage.objects
for <cmd> to <roles> using (<qual>) with check (<with_check>);`).

## 2. List the policies that will be dropped

Every policy that lets `anon` (or `public`, which includes `anon`) touch one of
the evidence buckets - any command - plus any anon WRITE policy on
`document-images`. A `document-images` SELECT policy is kept (the bucket stays
public for e-sign signers; its public URLs work from the bucket's `public`
flag, not from a policy).

```sql
with p as (
  select policyname, cmd, roles, coalesce(qual, '') || ' ' || coalesce(with_check, '') as rule
  from pg_policies
  where schemaname = 'storage' and tablename = 'objects'
    and (roles && array['anon', 'public']::name[])
)
select policyname, cmd, roles,
       format('drop policy if exists %I on storage.objects;', policyname) as drop_sql
from p
where rule ~ '(checkout-photos|item-photos|return-photos|ticket-evidence|qa-evidence|task-files|ir-documents|construction-media|asset-files|kb-media)'
   or (rule ~ 'document-images' and cmd <> 'SELECT')
order by policyname;
```

Read the list. A policy that names a bucket AND something else (for example
`bucket_id in ('task-files', 'avatars')`) should be dropped and re-created for
the other bucket only - say so in team chat before running it.

## 3. Drop them

Run the `drop_sql` lines from step 2, for example:

```sql
drop policy if exists "<policyname>" on storage.objects;
```

## 4. Verify

```sql
select policyname, cmd, roles, qual, with_check
from pg_policies
where schemaname = 'storage' and tablename = 'objects';
```

No remaining row should have `anon` or `public` in `roles` together with one of
the evidence buckets, and none should allow `anon` to INSERT, UPDATE or DELETE
in `document-images`. Then, in the app (dev first): attach a file to a task,
add a ticket photo, a construction daily log photo, an asset document and a
Document Builder image - each should upload and open as before. And from a
terminal, the anon key alone must now be refused:

```sh
curl -s -X POST "$SUPABASE_URL/storage/v1/object/task-files/tasks/probe.txt" \
  -H "apikey: $ANON_KEY" -H "Authorization: Bearer $ANON_KEY" \
  -H "content-type: text/plain" --data 'probe'
# expected: 400/403 "new row violates row-level security policy"
```

Also confirm the private buckets are still private:

```sql
select id, public, file_size_limit, allowed_mime_types from storage.buckets order by id;
```

Every evidence bucket must read `public = false`; `document-images` stays `true`.

## 5. Optional - limits on the buckets themselves

The signed token binds the path, not the size or type, so the API's caps are
checked on what the browser declares. To have storage enforce the same caps
(defense in depth), set them on the buckets - the numbers match
`POLICIES` in `backend/routers/storage_uploads.py`; change both together:

```sql
update storage.buckets set file_size_limit = 26214400  where id in ('item-photos', 'checkout-photos', 'return-photos', 'ir-documents', 'asset-files');   -- 25 MB
update storage.buckets set file_size_limit = 52428800  where id = 'task-files';                                    -- 50 MB
update storage.buckets set file_size_limit = 104857600 where id in ('ticket-evidence', 'qa-evidence', 'construction-media');  -- 100 MB
update storage.buckets set file_size_limit = 10485760  where id = 'document-images';                               -- 10 MB
update storage.buckets
   set allowed_mime_types = array['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/heic', 'image/heif']
 where id in ('item-photos', 'checkout-photos', 'return-photos', 'document-images');
```

Do not set `allowed_mime_types` on `task-files` or `ticket-evidence`: they take
any file (HTML, SVG and script are stored as `application/octet-stream`).
`kb-media` keeps its own limits (`backend/kb_media.py`).

## After the release

Run `get_advisors` on both projects, as after every release.
