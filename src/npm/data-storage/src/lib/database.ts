import type { StorageBackend } from './local-db/backend.js';
import { openLocalDatabase, type LocalDatabase } from './local-db/database.js';
import type { CollectionName, DocMap, StoreSchema } from './types.js';

export type Database<D extends DocMap<D>> = LocalDatabase<D>;
export type Collections<D extends DocMap<D>> = Database<D>['collections'];

export interface OpenDatabaseOptions {
	/** Where rows are kept (default: IndexedDB in the browser, memory elsewhere). */
	storage?: StorageBackend;
	/** Rows are pushed to Supabase: track local changes and keep removals until pushed. */
	replicated?: boolean;
	/** Share the database between tabs (default true). */
	multiInstance?: boolean;
}

/** Open a device database with one collection per schema (see `openLocalDatabase`). */
export function openDatabase<D extends DocMap<D>>(
	name: string,
	schema: Pick<StoreSchema<D>, 'collections' | 'schemas'>,
	{ storage, replicated = false, multiInstance = true }: OpenDatabaseOptions = {}
): Promise<Database<D>> {
	return openLocalDatabase<D>({
		name,
		collections: schema.collections as readonly CollectionName<D>[],
		schemas: schema.schemas as never,
		storage,
		replicated,
		multiTab: multiInstance
	});
}
