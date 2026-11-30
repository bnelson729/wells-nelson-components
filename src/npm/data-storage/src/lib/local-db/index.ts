/**
 * `@wells-nelson/data-storage/local-db`: the device database under the synced store. Collections
 * of flat documents in IndexedDB (memory in tests), kept in memory for reads, shared between tabs,
 * with schema versions; Supabase replication with last-write-wins; and a TanStack DB adapter.
 * Apps normally use it through `createSyncedStore`; it's exported for scripts, tests and
 * anything the store doesn't cover.
 */
export {
	defaultBackend,
	indexedDbBackend,
	memoryBackend,
	removeRxdbData,
	type BackendConnection,
	type IndexedDbBackendOptions,
	type MetaRecord,
	type StorageBackend,
	type StoredRecord,
	type WriteOp
} from './backend.js';
export {
	LocalCollection,
	LocalDatabase,
	localWins,
	openLocalDatabase,
	type ChangeEvent,
	type LocalDatabaseOptions,
	type RemoteRow,
	type Selector
} from './database.js';
export {
	ReplicationError,
	SupabaseReplication,
	type ReplicationClient,
	type SupabaseReplicationOptions
} from './replication.js';
export { InvalidDocError, migrateDoc, normalizeDoc, type CollectionSchema, type FieldSpec } from './schema.js';
export { localDbCollectionOptions, type LocalDbCollectionConfig } from './tanstack.js';
