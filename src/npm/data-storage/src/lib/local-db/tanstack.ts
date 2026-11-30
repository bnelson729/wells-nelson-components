import { withCollectionConfigFactory, type CollectionConfig, type SyncConfig } from '@tanstack/db';
import type { ChangeEvent, LocalCollection } from './database.js';

export interface LocalDbCollectionConfig<T extends { id: string }> extends Omit<
	CollectionConfig<T, string>,
	'getKey' | 'sync' | 'onInsert' | 'onUpdate' | 'onDelete'
> {
	collection: LocalCollection<T>;
	/**
	 * Fields set on every removed row as it goes (e.g. `() => ({ updated_at: Date.now() })`, so a
	 * removal wins last-write-wins conflicts).
	 */
	removeFields?: () => Partial<T>;
}

/**
 * TanStack DB collection options over a `LocalDatabase` collection: the TanStack collection
 * shows every stored row and follows every change (here, from another tab or from the server);
 * its inserts, updates and deletes are stored in the local collection.
 *
 * ```ts
 * const tasks = createCollection(localDbCollectionOptions({ id: 'tasks', collection: db.collections.tasks }));
 * ```
 */
export function localDbCollectionOptions<T extends { id: string }>(
	config: LocalDbCollectionConfig<T>
): CollectionConfig<T, string> {
	const { collection: local, removeFields, ...rest } = config;

	const sync: SyncConfig<T, string> = {
		rowUpdateMode: 'full',
		sync: ({ begin, write, commit, markReady, fail }) => {
			let stopped = false;
			let buffering = true;
			const buffer: ChangeEvent<T>[] = [];
			const settle = (receipt: unknown) => {
				// A receipt (not `true`) resolves once visible; nothing needs it, but don't let it reject unseen.
				if (receipt && typeof receipt === 'object' && 'catch' in receipt) (receipt as Promise<unknown>).catch(() => {});
			};
			const apply = (changes: ChangeEvent<T>[]) => {
				begin();
				for (const c of changes) {
					if (c.type === 'delete') write({ type: 'delete', key: c.id });
					else write({ type: 'update', value: c.doc });
				}
				settle(commit());
			};
			const unsubscribe = local.subscribe((changes) => {
				if (stopped) return;
				if (buffering) buffer.push(...changes);
				else apply(changes);
			});
			try {
				begin();
				for (const doc of local.find()) write({ type: 'insert', value: doc });
				settle(commit());
				buffering = false;
				if (buffer.length) apply(buffer.splice(0));
				markReady();
			} catch (err) {
				unsubscribe();
				fail(err);
			}
			return () => {
				stopped = true;
				unsubscribe();
			};
		}
	};

	const options: CollectionConfig<T, string> = {
		...rest,
		getKey: (row: T) => row.id,
		sync,
		onInsert: async ({ transaction }) => {
			await local.bulkUpsert(transaction.mutations.map((m) => m.modified as T));
		},
		onUpdate: async ({ transaction }) => {
			// Only the changed fields, applied to the row as stored: fields another tab or a sync
			// changed meanwhile are kept, and a row removed meanwhile stays removed.
			await local.bulkPatch(
				transaction.mutations
					.filter((m) => m.type === 'update')
					.map((m) => ({ id: String(m.key), fields: m.changes as Partial<T> }))
			);
		},
		onDelete: async ({ transaction }) => {
			const ids = transaction.mutations.filter((m) => m.type === 'delete').map((m) => String(m.key));
			await local.bulkRemove(ids, removeFields?.() ?? {});
		}
	};
	return withCollectionConfigFactory(options, () => localDbCollectionOptions(config)) as CollectionConfig<T, string>;
}
