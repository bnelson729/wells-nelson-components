export { AppState } from './app.svelte.js';
export { CloudSync, errorMessage, isRejection, type CloudSyncOptions } from './cloud.svelte.js';
export {
	createContainerOps,
	now,
	type ContainerExport,
	persist,
	uid,
	type ContainerDocs,
	type ContainerEntry,
	type ContainerOps,
	type ContainerOpsOptions,
	type RemapHook
} from './containers.js';
export { openDatabase, type Collections, type Database, type OpenDatabaseOptions } from './database.js';
export { createDataSet, disposeDataSet, type DataSet, type TSCollection } from './dataset.js';
export { envConfig, type EnvConfig } from './env.js';
export {
	describeError,
	onWriteError,
	remoteReporter,
	reportError,
	resetErrorReports,
	setErrorReporter,
	userError,
	writeFailed,
	type ErrorKind,
	type ErrorReport,
	type ErrorReporter,
	type RemoteReporterOptions
} from './errors.js';
export { Persisted } from './persisted.svelte.js';
export { DevicePrefs, defaultContainerToOpen, defaultPrefsKeys, type DevicePrefsKeys } from './prefs.svelte.js';
export { field, fieldDefaults, flatSchema, type CollectionSchema, type FieldSpec } from './schema.js';
export { createSyncedStore, type SyncedStore, type SyncedStoreConfig } from './store.js';
export {
	adoptSession,
	createSupabaseApi,
	defaultStorageKey,
	friendlyError,
	schemaNotExposed,
	type Member,
	type MembersConfig,
	type SupabaseApi,
	type SupabaseOptions
} from './supabase.js';
export { Tombstones } from './tombstones.svelte.js';
export {
	containerIdOf,
	type CollectionName,
	type DocBase,
	type DocMap,
	type Location,
	type Nouns,
	type Role,
	type StoreSchema
} from './types.js';
export {
	indexedDbBackend,
	memoryBackend,
	LocalCollection,
	LocalDatabase,
	openLocalDatabase,
	ReplicationError,
	SupabaseReplication,
	InvalidDocError,
	localDbCollectionOptions,
	type ChangeEvent,
	type Selector,
	type StorageBackend
} from './local-db/index.js';
