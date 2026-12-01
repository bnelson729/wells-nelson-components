# Changelog: @wells-nelson/data-storage

The heading `## Unreleased (patch|minor|major)` decides the next release's version, and the
next pull request after a release moves its entries under `## <version> (<date>)`. See [PUBLISHING.md](../../../PUBLISHING.md).

## Unreleased (patch)

## 2.1.0 (2026-11-30)

- Replication: a row the server refuses waits until it changes or `reSync()` instead of being retried every 10 s
  forever, and no longer keeps every other container from settling (`CloudSync` keeps only its container marked
  unsynced). An update that row level security filters out (Postgres updates nothing and reports no error) is now
  reported as a refusal (`42501`) instead of "kept conflicting". New `isRefusal(code)` and
  `SupabaseReplication.refusedDocs()`.
- Replication: retries after a failed connection back off (`retryMs` doubling, up to the new `maxRetryMs`, 5 min).
- Replication: each pull re-reads rows modified up to `pullOverlapMs` (60 s) before its checkpoint, so a row whose
  transaction committed after a later-stamped row was pulled isn't missed. A row removed only from this device
  stays removed when the unchanged server row is read again.
- A database deleted by another tab (signing out) closes in this tab too, instead of being created again with the
  rows still in memory.
- Two tabs on different app versions adding collections at the same time both get their collections.
- Opening a database whose schema version went up fails with a clear message when a saved row doesn't fit (a new
  required field without `field.added`'s default), instead of failing later on every edit of that row.
- Strings longer than their field's `maxLength` (100 for `field.id`) throw `InvalidDocError`; a field the schema
  doesn't have is dropped with a console warning.
- `LocalDatabase.seq` is read-only, and the replication helpers on `LocalDatabase` and `LocalCollection` are marked
  `@internal`.

## 2.0.0 (2026-11-30)

- **Breaking:** rows are kept by the package's own device database (`@wells-nelson/data-storage/local-db`:
  IndexedDB, shared between tabs, schema versions, Supabase replication with last-write-wins, a TanStack DB
  adapter) instead of RxDB. `rxdb`, `rxjs` and `@tanstack/rxdb-db-collection` are no longer peers, and the store's
  `storage` option is optional (IndexedDB in the browser, memory elsewhere). Data on devices isn't carried over:
  the app's RxDB databases are deleted on start and cloud data is pulled again from Supabase. The Supabase tables
  don't change. **Apps:** remove `storage: getRxStorageDexie`, the three packages and the `rxdb` override; tests
  drop `getRxStorageMemory`. See the README's "Upgrading from 1.x".
- **Breaking:** `ops.rx` is renamed `ops.collection`; `MAX_COLLECTIONS` (and its limit), `migrationStrategies`,
  `lastWriteWins`, `docsEqual`, `setStorageFactory` and `replicationClient` are removed. Replication errors are
  `ReplicationError`s (`direction`, `code`), which `isRejection` and `errorMessage` read.
- The generated SQL's header comment and `schemaMismatches`' messages say "the store" instead of RxDB (nothing
  else in the SQL changes).
- A row the server refuses no longer holds back the other rows of its collection; it's retried with the next sync.
- Two tabs writing the same row at once keep both changes: each write reads the row from storage in its own
  transaction instead of using the tab's copy, and TanStack DB updates store only the changed fields (new
  `bulkPatch`). A change made in one tab is no longer marked as pushed when another tab pushes an older version.

## 1.3.0 (2026-11-29)

- New `@wells-nelson/data-storage/core`: error reporting, `envConfig` and `Persisted` without the sync stack.
  `rxdb`, `rxjs`, `@tanstack/db` and `@tanstack/rxdb-db-collection` are optional peers: a site that only imports
  `/core` can uninstall them. **Sites:** a site without synced storage switches its imports to `/core`.
- `report_client_error` caps each signed-in user at 30 reports an hour and signed-out callers at 100 together
  (300 in all, as before), so one client can't silence everyone's reports. **Sites:** carry the new function
  and the `client_errors_user_idx` index into the next migration (see the README's generated SQL).
- `ownership: 'user'` schemas add a restrictive "no anonymous users" policy to every table. **Sites:** carry it
  into the next migration of a user-owned schema.
- The start-up restore waits at most 3 s (was 5 s) before `app.restored` turns true.

## 1.2.6 (2026-11-24)

- `insertDoc` and `bulkWrite` show a row again when its id was deleted in the last week. A deleted id stays
  hidden for a week (so a sync can't bring an old copy back), and ids built from other ids (e.g.
  `${taskId}:${tagId}`) come back when the same pair is added again: the new row was saved but stayed
  hidden. Rows written straight to a TanStack collection (`ds.<name>.insert`) still need
  `tombstones.unhide(ds.location, ids)`.

## 1.2.5 (2026-11-23)

- `createSyncedStore` throws when an app declares more than `MAX_COLLECTIONS` (6) collections. The
  open-source RxDB keeps at most 13 collections open across every database, and the local and cloud data
  sets each open every collection: a 7th made start-up wait about 2 seconds while signed in, and an 8th
  failed with RxDB error COL23 (shown as "This app can't start"). Keep new data in an existing collection.

## 1.2.4 (2026-11-23)

- Schema versions: `flatSchema(properties, version)` and `field.added(spec, default)` add fields to a table
  that already has rows on people's devices. The database migrates saved rows on start (filling in the
  defaults), and a backup made before the field existed imports with the default. `fieldDefaults` and
  `migrationStrategies` are exported for custom schemas.
- A new cloud container's rows wait for the container row across restarts too: the wait was kept in memory
  only, so a container created just before the app closed could have its first rows pushed ahead of it and
  refused by row level security ("new row violates row-level security policy") until the next retry. The
  wait ends once the container row is sent or pulled back from Supabase.

## 1.2.3 (2026-11-22)

- `userError(message)`: an Error marked `userFacing`, which the UI shows as it is. `friendlyError`'s
  messages, "You're offline…" and the backup import errors are `userError`s; other errors show as a general
  sentence with the technical text behind "Details". A malformed backup now says "This backup is damaged, so
  nothing was imported." (it named the table and field).

## 1.2.2 (2026-11-22)

- Internal changes that make the package easier to test; no change in behavior.

## 1.2.1 (2026-11-21)

- Start-up waits at most `sessionWaitMs` (default 300 ms) for Supabase to confirm a stored session, which can
  need the network to refresh an expired token. After that, the cloud data already on the device opens for the
  stored user (`supabase.storedUser()`) and syncs once the session is confirmed. If Supabase then turns the
  stored session down (e.g. its refresh token was revoked), `cloud.sessionExpired` turns true, as for any expiry.

## 1.2.0 (2026-11-12)

- `ownership: 'user'` (store and `generateMigration`): one container per signed-in user, whose id is the user's
  id; no members table, no sharing.
- `app.restored` (with `restoreTimeoutMs`) and `defaultContainerToOpen(prefs, …)`: start-up state and the
  cold-start redirect, so sites don't keep their own copies.
- `ops.bulkWrite` (awaited, throws on failure) and `docsWhere` with `{ $in: [...] }`. `removeDocs` no longer
  rejects: a failed local write goes to `app.writeError`, like `insertDoc` / `patch`.
- `schemaMismatches` / `migrationColumns` (`/sql`): check that a site's migrations match its RxDB schemas.
- Generated SQL: `is_<noun>_live` is plpgsql, so the SQL applies to an empty database; `anon` loses table
  access even in Supabase's `public` schema. **Sites:** nothing to carry over for sites in their own schema.
- A container created in, or moved to, the cloud holds its other rows back until its own row is pushed, so
  row level security doesn't refuse them on the first sync.
- `persistStorage: false` for websites; `DocMap` accepts interfaces.

## 1.1.1 and earlier

See the git tags `@wells-nelson/data-storage@<version>`. Versions 1.2.1 and later were released as patches (the bump then came from commit
messages) although some added features; their headings were reconstructed from git history.
