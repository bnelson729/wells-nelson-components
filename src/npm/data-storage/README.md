# @wells-nelson/data-storage

Offline-first storage for apps whose data lives in **containers** (a project, a list) that hold
every other row and are what gets shared. Local data is always on the device; signed-in users
also get a per-user cloud database replicated to Supabase.

Peer dependencies: `svelte`, `@supabase/supabase-js`, and for synced storage `@tanstack/db` (an optional
peer: install it, pinned exactly, when the site uses `createSyncedStore`). Rows are kept on the device by the
package's own database ([`local-db`](#the-device-database-local-db)), so there is no RxDB, Dexie or rxjs to
install.

A site without synced storage imports `@wells-nelson/data-storage/core` instead: `envConfig`, `reportError`,
`remoteReporter`, `setErrorReporter`, `userError`, `Persisted` and the rest of error reporting, with none of
the sync stack, which it then doesn't install.

## Set up

```ts
// src/lib/store.ts
import { createSyncedStore, envConfig, field, flatSchema } from '@wells-nelson/data-storage';

// Docs maps collection names to document types, as a `type` or an `interface`.
// Pass the container collection as the second type argument so its rows are typed precisely.
export const store = createSyncedStore<Docs, 'projects'>({
	appKey: 'demo', // demo_local, demo_cloud_<user>, demo:hidden, demo:sync:<user>, demo:defaultProject…
	nouns: { singular: 'project', plural: 'projects' },
	env: envConfig(import.meta.env),
	// storage: IndexedDB in the browser, memory in unit tests (pass memoryBackend() to choose).
	roles: true,
	collections: ['projects', 'tasks', 'task_links', 'notes'], // parents first
	schemas, // flatSchema<ProjectDoc>({ id: field.id, name: field.string, … }) per collection
	container: 'projects',
	containerField: 'project_id',
	indexContainerField: true,
	// Ids of other rows in the container, rewritten when a copy gets new ids.
	refs: { task_links: ['from_id', 'to_id'] },
	// Composite ids and ids inside text fields (runs after `refs` were mapped).
	remap: (collection, row, map) => {
		if (collection === 'task_links') return { ...row, id: `${row.from_id}:${row.to_id}` };
		if (collection === 'notes') return { ...row, mentions: row.mentions.split(',').map(map).join(',') };
		return row;
	},
	// Optional: report failed writes, sync errors and crashes (needs report_client_error, below).
	reportErrors: { version } // from '$app/env'
});
```

```ts
// root layout
onMount(() => void store.init({ beforeReady: importDevSeed }));
```

`store` holds:

- `app`: `local` / `cloud` data sets (`DataSet`: the device database (`db`) plus a TanStack DB
  collection per database collection), `ready`, `restored` (start-up has also restored any session, or
  `restoreTimeoutMs`, default 3 s, passed; the cloud data opens after at most `sessionWaitMs`, default 300 ms,
  even while Supabase is still confirming the session over the network), `fatal`, `writeError` (a local write that failed; show it
  until dismissed, e.g. with `SyncBanners` from interactions) and `persisted` (whether the browser keeps
  the data for good).
- `cloud`: `CloudSync`: session (Google, email link), replication, `pendingIds`, `hasPending`,
  `lastSync`, `online`, `active`, `error`, `rejectedWrite`, `roleOf`, `revokedIds`,
  `forceResync`, `signOut`. Each collection replicates on its own; a container created in or moved to
  the cloud (`createContainer`, `makeCloud`) holds its other rows back until its own row has reached
  Supabase (`expectNewContainer`, at most 20 s), so row level security doesn't refuse them.
- `ops`: container operations (`createContainer`, `renameContainer`, `makeCloud`, `makeLocal`,
  `deleteContainer`, `leaveContainer`, `keepRevokedCopy`, `removeRevoked`, `entries`,
  `exportContainers`, `importContainers`) and the row helpers they're built from: `insertDoc` and
  `patch` (instant, never throw), `removeDocs` (never rejects), `bulkWrite` (many rows of one container,
  awaited; throws when a row couldn't be written), `docsWhere` (equality or `{ $in: [...] }`), `touch`.
  Failed writes that don't throw are reported and shown through `app.writeError`. Prefer these to the
  database's own collections (`collection(ds, name)`): they keep `updated_at`, tombstones and pending-sync
  tracking right.
- `supabase`: PKCE client (`loadClient()`; supabase-js is only downloaded when a session may exist or
  the user signs in) and members API (`fetchMembers`, `inviteMember`, `setMemberRole`,
  `removeMember`, `leave`, `fetchMyMemberships`) with friendly error messages.
- `tombstones`: hides deleted rows at once and keeps hiding them if a sync briefly restores
  them; pruned after a week.
- `prefs`: `DevicePrefs` (default container, "already prompted", collapsed sections). The cold-start
  redirect to the default container is `defaultContainerToOpen(prefs, { ready, restored, exists })`,
  called from an effect on the page that lists the containers. Pass a
  subclass as `prefs` for app-specific ones and override `replaceContainer` to keep them in step.
- `requestPersistence()`: asks the browser to keep the data (called on start unless
  `persistStorage: false`, e.g. for a website whose data lives in the cloud, since some browsers
  ask the user; call it again from a button). Sets `app.persisted`.
- `resetDevice()`: teardown for a dev wipe.

Without roles everyone is an owner.

**Session key.** The session is stored under `<appKey>-auth` (`authStorageKey` to change it), so
apps sharing an origin, e.g. two GitHub Pages project sites, don't share or end each other's
sessions. A session stored under supabase-js's default key is moved to the new key once; the old key
is removed, so a second app on the origin asks to sign in again.

**Lazy loading.** `@supabase/supabase-js` is loaded with dynamic `import()`: signed-out users never
download it. They load on start when a session is stored or
the page is a sign-in redirect, and otherwise on sign-in.

**Backups.** `ops.exportContainers([{ id, location }])` returns every row of those containers as a
JSON-ready object (`format: 'wells-nelson-containers'`, the `appKey`, a version).
`ops.importContainers(data)` checks a parsed file (format, app, every row against the schema)
before writing anything, then adds each container as a new local-only container with fresh ids.
`DeviceDataCard` in `@wells-nelson/interactions/account` is the UI.

**Errors.** `persist()` (TanStack writes) and other quiet failures go through `reportError(kind,
err)`; failed writes also set `app.writeError`. With `reportErrors`, the store sends each report
(once per kind and message, at most 20 per page load) to the schema's `report_client_error`
function with a plain `fetch`, so signed-out devices report too, and also catches uncaught errors
and rejections. `setErrorReporter` swaps in another destination (e.g. Sentry). Table and RPC names default to `<noun>_members` and
`get_<noun>_members`; override with e.g. `members: { membersRpc: 'get_list_collaborators' }`.

## The device database (`local-db`)

`createSyncedStore` keeps rows in the package's own database, also exported from
`@wells-nelson/data-storage/local-db` for scripts and tests:

- **Storage.** `indexedDbBackend()` (one IndexedDB database per data set, named `wn-db:<name>`, one object store
  per collection) in the browser, `memoryBackend()` anywhere else. Every row is also held in memory, so reads
  (`get`, `getMany`, `find` with equality or `{ $in: [...] }`, `count`) never wait; writes (`bulkUpsert`, `patch`,
  `bulkPatch`, `bulkRemove`) are stored first, in one transaction each and in order, then visible.
- **Schemas.** Rows keep only their schema's fields, each of its type and strings within their `maxLength` (a
  wrong, missing or too long value throws `InvalidDocError` and writes nothing of the batch). A field the schema
  doesn't have is dropped, with a console warning once per field. A schema whose version went up migrates saved
  rows on open, and refuses to open if a migrated row still doesn't fit (a new field without `field.added`'s
  default); rows saved by a newer version refuse to open ("Reload to update the app").
- **Tabs.** Tabs with the same database tell each other about their writes (`BroadcastChannel`); a tab still on
  an older app version lets go of the database when a newer one adds a collection. Each write reads the rows it
  changes from storage in its own transaction, so a `patch` keeps fields another tab changed a moment earlier, and
  a change made in one tab is never taken as pushed by another tab's push of an older version. When another tab
  deletes the database (signing out), this one closes (`onClose` listeners run, replication stops) instead of
  creating it again.
- **Changes.** `collection.subscribe((changes) => …)` hears every change, here or in another tab or from the
  server. `localDbCollectionOptions({ collection })` is the TanStack DB collection on top (what data sets use).
- **Supabase.** `new SupabaseReplication({ client, collection, schema })` per collection: pulls everything
  modified since its checkpoint (`_modified`, `id`), on start, on `reSync()` and when realtime reports a change;
  pushes each changed row as an insert, or as an update that only applies while the server still holds the version
  it was made on. Otherwise last write wins (newer `updated_at`, ties to the server) and the change is pushed again
  on top or dropped. Each pull also re-reads the last `pullOverlapMs` (60 s) before its checkpoint, so a row whose
  transaction committed late isn't skipped. Errors are `ReplicationError`s (with Postgres's `code`). A failed
  connection is retried after `retryMs`, twice as long after each failure in a row, up to `maxRetryMs` (5 min). A row
  the server refuses (`isRefusal(code)`: row level security, a trigger, a constraint; also an update that row level
  security silently filters out) doesn't hold back the others and isn't sent again until it changes or `reSync()`
  is called; `refusedDocs()` lists those rows, and `CloudSync` keeps their containers marked unsynced. It uses the
  tables `generateMigration` has always created, so no migration is needed.
- **Internals.** Methods marked `@internal` (`serial`, `update`, `nextRev`, `noteRev`, `announce`, `read`, and the
  collections' `pending`, `record`, `markPushed`, `resetMaster`, `applyRemote`, `reload`) are for the package's
  own replication: calling them from an app can lose or resend changes, and they may change in any release.

## Upgrading from 1.x (RxDB)

2.0 drops RxDB. Local data isn't carried over: on first start the device's RxDB databases for the app are deleted
(`removeRxdbData: false` keeps them), local-only containers start empty, and signed-in users get their cloud
containers again from Supabase. Ship it when nobody depends on unsynced or local-only data (or ask people to
export a backup first: `DeviceDataCard`, then import it after the update).

- `package.json`: remove `rxdb`, `rxjs` and `@tanstack/rxdb-db-collection`, and the `"overrides": { "rxdb": … }`.
- `src/lib/store.ts`: remove `storage: getRxStorageDexie` and its import.
- Unit tests: remove `storage: getRxStorageMemory` (memory is the default outside the browser) or pass
  `memoryBackend()`. `ds.db.remove()` still works; RxDB queries become `ds.db.collections.<name>.get(id)` /
  `.find(selector)`, both synchronous.
- `ops.rx(ds, name)` is now `ops.collection(ds, name)`; `MAX_COLLECTIONS`, `migrationStrategies`, `lastWriteWins`,
  `docsEqual`, `setStorageFactory` and `replicationClient` are gone (nothing limits the number of collections
  any more). `isRejection` and `errorMessage` take a `ReplicationError`.

## Adding a field later

A table whose rows are already on people's devices gets a new field in three places, in one change:

```ts
projects: flatSchema<ProjectDoc>(
	{ id: field.id, name: field.string, updated_at: field.number, archived: field.added(field.boolean, false) },
	1 // was 0
);
```

- `field.added(spec, default)` marks the new field; bump the schema's version by one. On start, the database
  migrates the saved rows, filling in the default; backups made before the field existed import with it too.
- Add the column, with the same default, in a new Supabase migration
  (`alter table <schema>.projects add column if not exists archived boolean not null default false;`).
- Older app versions still running elsewhere keep working: their rows get the column's default.

A new table needs no version bump: add the collection and its migration.

## Errors for people

Errors meant to be shown as they are (the last-owner rule, permissions, an email that already has access,
being offline, backup problems) are `userError`s: `@wells-nelson/displays`'s `errorText` and
`ErrorMessage` show their message. Anything else (a Postgres or network message) is shown as a general
sentence, with the original behind "Details".

## A schema other than `public`

To keep an app's tables in their own Postgres schema (handy when several apps share one Supabase
project), set `supabaseSchema` on the store and the same `schema` on the migration:

```ts
createSyncedStore({ ..., supabaseSchema: 'my_app' });
generateMigration({ ..., schema: 'my_app' });
```

The migration creates the schema with the grants Supabase's API roles need (tables only for
`authenticated`; `anon` only gets `report_client_error`). In the Supabase
dashboard, add the schema under **Project Settings → Data API → Exposed schemas**; until then,
the API can't see it. The store's client reads and writes that schema, and replication's realtime
subscription listens on it.

## SQL migration

```ts
import { generateMigration, tablesFromSchemas } from '@wells-nelson/data-storage/sql';

const sql = generateMigration({
	container: 'projects',
	containerField: 'project_id',
	noun: 'project',
	roles: true,
	tables: tablesFromSchemas(collections, schemas, { containerField: 'project_id', refs, defaults: { tasks: { done: 'false' } } })
});
```

`ownership: 'user'` (pass the same to `createSyncedStore`) is for one container per signed-in user, e.g. a
profile: the container's id is the user's id (`createContainer` uses it), every other row's container field
is too, and only that user can read or write them. No members table, no sharing, no membership checks;
`makeCloud` isn't available.

With the default `ownership: 'members'`, what it sets up besides the tables:

- `current_email()` returns the signed-in user's email only once it's confirmed (read from
  `auth.users`), so an unverified sign-up can't claim invites made to that email.
- RLS on every table; nothing for `anon` except `report_client_error`. Functions are revoked from
  `public` and `anon` and granted to `authenticated`.
- Nothing new (rows, members) goes into a deleted container (`is_<noun>_live`); containers can only
  be created by users with an email. With roles, the last-owner trigger locks the container row, so
  two owners demoting each other at once can't both succeed; viewers see only the owners and
  themselves.
- The members RPC's `active` means "signed in since being invited" (only owners see it, with roles),
  so it never reveals whether an email has an account.
- `client_errors` and `report_client_error(...)`: write-only error reports, capped at 300 an hour in all,
  30 an hour per signed-in user and 100 an hour for signed-out callers together, and kept 30 days (in both
  modes). **Carry over** into a site's next migration: the new `report_client_error` body and
  `create index if not exists client_errors_user_idx on <schema>.client_errors (user_id, created_at);`.
- With `ownership: 'user'`, every table also gets a restrictive "no anonymous users" policy (anonymous
  sign-in is project-wide; nothing here is for anonymous visitors). **Carry over** into a site's next
  migration for each of its tables:
  `create policy "no anonymous users" on <schema>.<table> as restrictive for all to authenticated using
  (coalesce((auth.jwt() ->> 'is_anonymous')::boolean, false) = false);`. In `members` mode memberships go
  through a confirmed email, which anonymous users never have.
- `anon` loses table access even where the schema's defaults grant it (Supabase's `public` schema).

Check a site's migrations against its store schemas in a unit test: `schemaMismatches(collections, schemas,
sqlFiles, schema)` lists every difference (a missing table, a field without a column or the reverse,
different types), reading `create table`, `add column` and `drop column` in order; `[]` means they match.
The generated SQL is applied to a real Postgres (PGlite) and checked with the library's
[security lint](../../../ops/sql/security-lint.sql) in this package's tests.

The sandbox's Data storage page runs this store in the browser and shows the migration.
