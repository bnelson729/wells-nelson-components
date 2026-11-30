import { BasicIndex, createCollection } from '@tanstack/db';
import type { Database } from './database.js';
import type { LocalCollection } from './local-db/database.js';
import { localDbCollectionOptions } from './local-db/tanstack.js';
import type { CollectionName, DocMap, Location, StoreSchema } from './types.js';

function makeCollection<T extends { id: string; updated_at: number }>(id: string, collection: LocalCollection<T>) {
	return createCollection(
		localDbCollectionOptions<T>({
			id,
			collection,
			// A removal carries a fresh updated_at, so it wins last-write-wins conflicts.
			removeFields: () => ({ updated_at: Date.now() }) as Partial<T>,
			startSync: true,
			gcTime: 0
		})
	);
}

export type TSCollection<T extends object> = ReturnType<typeof makeCollection<T & { id: string; updated_at: number }>>;

/**
 * One device database plus a TanStack DB collection on top of each of its collections.
 * Components query the TanStack collections; bulk operations go straight to the database.
 */
export type DataSet<D extends DocMap<D>> = {
	location: Location;
	db: Database<D>;
} & { [N in CollectionName<D>]: TSCollection<D[N]> };

export function createDataSet<D extends DocMap<D>>(
	location: Location,
	db: Database<D>,
	schema: Pick<StoreSchema<D>, 'collections' | 'container' | 'containerField' | 'indexContainerField'>
): DataSet<D> {
	const ds: Record<string, unknown> = { location, db };
	for (const name of schema.collections) {
		const coll = makeCollection(`${db.name}-${name}`, db.collections[name] as LocalCollection<any>);
		// Container pages filter by container; index it when collections get big.
		if (schema.indexContainerField && name !== schema.container) {
			coll.createIndex((row: any) => row[schema.containerField], { indexType: BasicIndex });
		}
		ds[name] = coll;
	}
	return ds as DataSet<D>;
}

export async function disposeDataSet<D extends DocMap<D>>(ds: DataSet<D>, collections: readonly CollectionName<D>[]) {
	await Promise.all(collections.map((n) => (ds[n] as unknown as { cleanup(): Promise<void> }).cleanup()));
}
