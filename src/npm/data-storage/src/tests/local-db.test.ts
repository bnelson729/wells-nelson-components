import { createCollection } from '@tanstack/db';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, describe, expect, it } from 'vitest';
import { indexedDbBackend, memoryBackend, removeRxdbData, type StorageBackend } from '../lib/local-db/backend.js';
import { openLocalDatabase, type LocalDatabase } from '../lib/local-db/database.js';
import { InvalidDocError } from '../lib/local-db/schema.js';
import { localDbCollectionOptions } from '../lib/local-db/tanstack.js';
import { field, flatSchema } from '../lib/schema.js';
import { eventually } from './fixture.js';

type Item = { id: string; list_id: string; name: string; done: boolean; qty: number; updated_at: number };
const items = flatSchema<Item>({
	id: field.id,
	list_id: field.string,
	name: field.string,
	done: field.boolean,
	qty: field.number,
	updated_at: field.number
});
const item = (id: string, fields: Partial<Item> = {}): Item => ({
	id,
	list_id: 'l1',
	name: id,
	done: false,
	qty: 1,
	updated_at: 1,
	...fields
});

const opened: LocalDatabase<any>[] = [];
afterEach(async () => {
	for (const db of opened.splice(0)) await db.remove().catch(() => {});
});

let n = 0;
async function open(
	options: { storage?: StorageBackend; name?: string; replicated?: boolean; multiTab?: boolean; schema?: unknown } = {}
) {
	const db = await openLocalDatabase<{ items: Item }>({
		name: options.name ?? `db${++n}`,
		collections: ['items'],
		schemas: { items: (options.schema as typeof items) ?? items },
		storage: options.storage ?? memoryBackend(),
		replicated: options.replicated,
		multiTab: options.multiTab ?? false
	});
	opened.push(db);
	return db;
}

describe('LocalDatabase', () => {
	it('stores, finds, patches and removes rows', async () => {
		const db = await open();
		const coll = db.collections.items;
		await coll.bulkUpsert([item('a'), item('b', { list_id: 'l2' }), item('c', { done: true })]);
		expect(coll.get('a')).toMatchObject(item('a'));
		expect(coll.find({ list_id: 'l1' }).map((r) => r.id)).toEqual(['a', 'c']);
		expect(coll.find({ id: { $in: ['a', 'b', 'x'] } }).map((r) => r.id)).toEqual(['a', 'b']);
		expect(coll.find({ list_id: 'l1', done: true }).map((r) => r.id)).toEqual(['c']);
		expect(coll.count()).toBe(3);

		expect(await coll.patch('a', { name: 'Apples' })).toBe(true);
		expect(coll.get('a')?.name).toBe('Apples');
		expect(await coll.patch('missing', { name: 'x' })).toBe(false);

		expect(await coll.bulkRemove(['a', 'b', 'missing'])).toBe(2);
		expect(coll.getMany(['a', 'b', 'c']).size).toBe(1);
		// Not replicated: nothing is kept of a removed row.
		expect(coll.record('a')).toBeUndefined();
	});

	it('hands out copies, so changing a row read from it changes nothing stored', async () => {
		const db = await open();
		await db.collections.items.upsert(item('a'));
		const row = db.collections.items.get('a')!;
		row.name = 'changed';
		expect(db.collections.items.get('a')?.name).toBe('a');
	});

	it('refuses invalid rows and writes none of a batch with one', async () => {
		const db = await open();
		const coll = db.collections.items;
		await expect(coll.bulkUpsert([item('a'), { ...item('b'), qty: 'two' as never }])).rejects.toBeInstanceOf(
			InvalidDocError
		);
		await expect(coll.upsert({ id: 'c', name: 'c' } as Item)).rejects.toThrow('items c: list_id is missing');
		await expect(coll.upsert(item('d', { qty: Number.NaN }))).rejects.toThrow('finite');
		expect(coll.count()).toBe(0);
		// Fields the schema doesn't have aren't stored (they'd have no column to sync to).
		await coll.upsert({ ...item('e'), extra: 1 } as Item);
		expect(coll.get('e')).toEqual(item('e'));
	});

	it('tells subscribers about every change after it is stored', async () => {
		const db = await open();
		const coll = db.collections.items;
		const seen: string[] = [];
		const stop = coll.subscribe((changes) => seen.push(...changes.map((c) => `${c.type}:${c.id}`)));
		await coll.upsert(item('a'));
		await coll.upsert(item('a')); // unchanged: nothing to tell
		await coll.patch('a', { name: 'A' });
		await coll.remove('a');
		stop();
		await coll.upsert(item('b'));
		expect(seen).toEqual(['upsert:a', 'upsert:a', 'delete:a']);
	});

	it('keeps rows across connections until removed', async () => {
		const storage = memoryBackend();
		const first = await open({ storage, name: 'keep' });
		await first.collections.items.upsert(item('a'));
		await first.close();
		await expect(first.collections.items.upsert(item('b'))).rejects.toThrow('closed');

		const again = await open({ storage, name: 'keep' });
		expect(again.collections.items.get('a')).toEqual(item('a'));
		await again.remove();
		const fresh = await open({ storage, name: 'keep' });
		expect(fresh.collections.items.count()).toBe(0);
	});

	it('migrates rows saved under an older schema, and refuses rows from a newer one', async () => {
		const storage = memoryBackend();
		type Old = Omit<Item, 'qty'>;
		const v0 = flatSchema<Old>({
			id: field.id,
			list_id: field.string,
			name: field.string,
			done: field.boolean,
			updated_at: field.number
		});
		const v1 = flatSchema<Item>({ ...items.properties, qty: field.added(field.number, 1) }, 1);
		const old = await open({ storage, name: 'versions', schema: v0 });
		await old.collections.items.upsert({ id: 'a', list_id: 'l1', name: 'a', done: false, updated_at: 1 } as Item);
		await old.close();

		const db = await open({ storage, name: 'versions', schema: v1 });
		expect(db.collections.items.get('a')).toEqual(item('a'));
		await db.close();
		await expect(open({ storage, name: 'versions', schema: v0 })).rejects.toThrow('newer version of the app');
	});

	it('keeps a removal in a replicated database until it has been pushed', async () => {
		const db = await open({ replicated: true });
		const coll = db.collections.items;
		await coll.upsert(item('a'));
		const rec = coll.record('a')!;
		expect(rec).toMatchObject({ dirty: true, master: null });
		await coll.markPushed('a', rec.rev, '2026-01-01T00:00:00.000001+00:00');
		expect(coll.hasPending).toBe(false);

		await coll.remove('a', { updated_at: 9 });
		expect(coll.get('a')).toBeUndefined();
		expect(coll.pending()).toMatchObject([{ id: 'a', deleted: true, doc: { updated_at: 9 } }]);
		await coll.markPushed('a', coll.record('a')!.rev, '2026-01-01T00:00:00.000002+00:00');
		expect(coll.record('a')).toBeUndefined();
	});

	it('merges rows from the server by last write wins', async () => {
		const db = await open({ replicated: true });
		const coll = db.collections.items;
		await coll.upsert(item('mine', { updated_at: 5 }));
		const result = await coll.applyRemote([
			{ doc: item('mine', { name: 'older', updated_at: 4 }), deleted: false, modified: 'm1' },
			{ doc: item('theirs', { updated_at: 4 }), deleted: false, modified: 'm2' },
			{ doc: item('gone'), deleted: true, modified: 'm3' }
		]);
		expect(result.get('mine')).toBe('kept-local');
		expect(coll.record('mine')).toMatchObject({ dirty: true, master: 'm1', doc: { name: 'mine' } });
		expect(coll.record('theirs')).toMatchObject({ dirty: false, master: 'm2' });
		expect(coll.record('gone')).toBeUndefined();

		// A tie goes to the server.
		await coll.applyRemote([{ doc: item('mine', { name: 'server', updated_at: 5 }), deleted: false, modified: 'm4' }]);
		expect(coll.record('mine')).toMatchObject({ dirty: false, doc: { name: 'server' } });
	});

	it("shows one tab's writes in another tab", async () => {
		const storage = memoryBackend();
		const a = await open({ storage, name: 'tabs', multiTab: true });
		const b = await open({ storage, name: 'tabs', multiTab: true });
		const seen: string[] = [];
		b.collections.items.subscribe((changes) => seen.push(...changes.map((c) => `${c.type}:${c.id}`)));
		await a.collections.items.upsert(item('x'));
		await eventually(() => b.collections.items.get('x'));
		await a.collections.items.remove('x');
		await eventually(() => !b.collections.items.get('x'));
		expect(seen).toEqual(['upsert:x', 'delete:x']);
	});
});

describe('indexedDbBackend', () => {
	it('stores rows in IndexedDB, adds stores for new collections and removes the database', async () => {
		const idb = new IDBFactory();
		const storage = indexedDbBackend({ indexedDB: idb });
		const db = await open({ storage, name: 'idb' });
		await db.collections.items.bulkUpsert([item('a'), item('b')]);
		await db.close();
		expect((await idb.databases()).map((d) => d.name)).toEqual(['wn-db:idb']);

		// A later app version with another collection.
		const next = await openLocalDatabase<{ items: Item; lists: { id: string; updated_at: number } }>({
			name: 'idb',
			collections: ['items', 'lists'],
			schemas: { items, lists: flatSchema({ id: field.id, updated_at: field.number }) },
			storage,
			multiTab: false
		});
		expect(next.collections.items.count()).toBe(2);
		await next.collections.lists.upsert({ id: 'l1', updated_at: 1 });
		await next.remove();
		expect(await idb.databases()).toEqual([]);
	});

	it("removes RxDB's databases for the app, and only those", async () => {
		const idb = new IDBFactory();
		const names = [
			'rxdb-dexie-demo_local--0--projects',
			'rxdb-dexie-demo_cloud_abc--0--tasks',
			'rxdb-dexie-demo2_local--0--projects',
			'wn-db:demo_local'
		];
		for (const name of names) {
			await new Promise<void>((resolve) => {
				const r = idb.open(name);
				r.onsuccess = () => {
					r.result.close();
					resolve();
				};
			});
		}
		expect((await removeRxdbData('demo', idb)).sort()).toEqual(names.slice(0, 2).sort());
		expect((await idb.databases()).map((d) => d.name).sort()).toEqual(names.slice(2).sort());
	});
});

describe('localDbCollectionOptions', () => {
	it('shows stored rows in TanStack DB and stores its writes', async () => {
		const db = await open({ replicated: true });
		const local = db.collections.items;
		await local.upsert(item('a'));
		const coll = createCollection(
			localDbCollectionOptions<Item>({
				id: `ts${++n}`,
				collection: local,
				removeFields: () => ({ updated_at: 99 }),
				startSync: true,
				gcTime: 0
			})
		);
		await coll.preload();
		expect(coll.get('a')).toMatchObject(item('a'));

		await coll.insert(item('b')).when('settled');
		expect(local.get('b')).toEqual(item('b'));
		await coll.update('b', (d) => void (d.name = 'Bread')).when('settled');
		expect(local.get('b')?.name).toBe('Bread');
		await coll.delete('a').when('settled');
		expect(local.get('a')).toBeUndefined();
		expect(local.record('a')?.doc.updated_at).toBe(99);

		// Written straight to the database (a sync, another tab): TanStack DB follows.
		await local.upsert(item('c'));
		await eventually(() => coll.get('c'));
		await local.remove('b');
		await eventually(() => !coll.has('b'));
		await coll.cleanup();
	});
});
