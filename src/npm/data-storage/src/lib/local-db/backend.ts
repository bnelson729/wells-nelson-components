/**
 * Where a local database keeps its records. The database itself holds every row in memory and
 * writes through to a backend, so a backend only stores and returns whole records by key: one
 * object store per collection, written in one transaction per write.
 */

/** One stored row: the document plus what replication needs to know about it. */
export interface StoredRecord {
	id: string;
	/** The document's fields, as the schema declares them. */
	doc: Record<string, unknown>;
	/** Removed here; kept only until the removal has been pushed (replicated databases). */
	deleted: boolean;
	/** Bumped by every local write. */
	rev: number;
	/** Has a local change the server hasn't accepted yet. */
	dirty: boolean;
	/**
	 * The server's `_modified` of the version this row was last synced with: the update's
	 * precondition when the change is pushed. Null while the row has never reached the server.
	 */
	master: string | null;
}

/** A key-value record in the database's own `_meta` store (schema versions, checkpoints). */
export interface MetaRecord {
	id: string;
	value: unknown;
}

export interface WriteOp {
	store: string;
	put?: (StoredRecord | MetaRecord)[];
	delete?: string[];
}

/** What `BackendConnection.update` writes: given the rows as stored, the rows to put and delete. */
export type UpdateFn = (current: (StoredRecord | undefined)[]) => { put?: StoredRecord[]; delete?: string[] };

export interface BackendConnection {
	getAll(store: string): Promise<(StoredRecord | MetaRecord)[]>;
	get(store: string, ids: string[]): Promise<((StoredRecord | MetaRecord) | undefined)[]>;
	/** Every op in one transaction: all of it is stored, or none. */
	write(ops: WriteOp[]): Promise<void>;
	/**
	 * Read the rows `ids` of one store and write what `fn` returns, in one transaction, so no
	 * other write (from any tab) lands between the read and the write. `fn` runs synchronously;
	 * if it throws, nothing is written and the error is rethrown.
	 */
	update(store: string, ids: string[], fn: UpdateFn): Promise<void>;
	/**
	 * Called once if the database is deleted from elsewhere (another tab signing out) while this
	 * connection is open. The connection is closed for good then: it never recreates the database.
	 */
	onRemoved(fn: () => void): void;
	close(): void;
}

export interface StorageBackend {
	/** Backend name, for messages. */
	readonly kind: string;
	/** Open (creating when needed) a database with at least these stores. */
	open(name: string, stores: string[]): Promise<BackendConnection>;
	/** Delete a database and everything in it. */
	remove(name: string): Promise<void>;
}

export const META_STORE = '_meta';

// ------------------------------------------------------------------ memory

type MemoryDb = Map<string, Map<string, unknown>>;

/**
 * Keeps databases in memory, for tests and scripts. Databases outlive their connections (as a
 * browser's would), so opening the same name again finds the same rows, until `remove`.
 */
export function memoryBackend(): StorageBackend {
	const dbs = new Map<string, MemoryDb>();
	/** Per database name, what its open connections do when it's removed. */
	const removedListeners = new Map<string, Set<() => void>>();
	const clone = <T>(v: T): T => structuredClone(v);
	return {
		kind: 'memory',
		async open(name, stores) {
			let db = dbs.get(name);
			if (!db) dbs.set(name, (db = new Map()));
			for (const s of stores) if (!db.has(s)) db.set(s, new Map());
			const table = (store: string) => {
				const t = db.get(store);
				if (!t) throw new Error(`No store ${store} in ${name}`);
				return t;
			};
			let open = true;
			const check = () => {
				if (!open) throw new Error(`The database ${name} is closed.`);
			};
			const onRemoved = new Set<() => void>();
			const removed = () => {
				open = false;
				for (const fn of onRemoved) fn();
			};
			let listeners = removedListeners.get(name);
			if (!listeners) removedListeners.set(name, (listeners = new Set()));
			listeners.add(removed);
			return {
				async getAll(store) {
					check();
					return [...table(store).values()].map(clone) as StoredRecord[];
				},
				async get(store, ids) {
					check();
					const t = table(store);
					return ids.map((id) => (t.has(id) ? clone(t.get(id)) : undefined)) as StoredRecord[];
				},
				async write(ops) {
					check();
					for (const op of ops) table(op.store);
					for (const op of ops) {
						const t = table(op.store);
						for (const id of op.delete ?? []) t.delete(id);
						for (const r of op.put ?? []) t.set(r.id, clone(r));
					}
				},
				async update(store, ids, fn) {
					check();
					const t = table(store);
					const out = fn(ids.map((id) => (t.has(id) ? clone(t.get(id)) : undefined)) as StoredRecord[]);
					for (const id of out.delete ?? []) t.delete(id);
					for (const r of out.put ?? []) t.set(r.id, clone(r));
				},
				onRemoved(fn) {
					onRemoved.add(fn);
				},
				close() {
					open = false;
					listeners.delete(removed);
				}
			};
		},
		async remove(name) {
			dbs.delete(name);
			const listeners = removedListeners.get(name);
			removedListeners.delete(name);
			for (const fn of listeners ?? []) fn();
		}
	};
}

// ------------------------------------------------------------------ IndexedDB

const req = <T>(r: IDBRequest<T>) =>
	new Promise<T>((resolve, reject) => {
		r.onsuccess = () => resolve(r.result);
		r.onerror = () => reject(r.error);
	});

const done = (tx: IDBTransaction) =>
	new Promise<void>((resolve, reject) => {
		tx.oncomplete = () => resolve();
		tx.onerror = () => reject(tx.error);
		tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
	});

function openIdb(factory: IDBFactory, name: string, version?: number, stores: string[] = []) {
	return new Promise<IDBDatabase>((resolve, reject) => {
		const r = version === undefined ? factory.open(name) : factory.open(name, version);
		r.onupgradeneeded = () => {
			const db = r.result;
			for (const s of stores) if (!db.objectStoreNames.contains(s)) db.createObjectStore(s, { keyPath: 'id' });
		};
		r.onsuccess = () => resolve(r.result);
		r.onerror = () => reject(r.error);
		// Another tab holds an older connection open and hasn't let go yet.
		r.onblocked = () => console.warn(`Waiting for other tabs to close the database ${name}`);
	});
}

export interface IndexedDbBackendOptions {
	/** Prefix of every IndexedDB database name (default `wn-db:`). */
	prefix?: string;
	/** An `IDBFactory` other than the global `indexedDB` (e.g. fake-indexeddb in tests). */
	indexedDB?: IDBFactory;
}

/**
 * IndexedDB, one IndexedDB database per local database and one object store per collection. A
 * database opened with a store it doesn't have yet (an app version with a new collection) is
 * upgraded; a tab still holding the old version lets go of it and reconnects on its next write.
 * A database deleted by another tab is not reconnected to (see `onRemoved`).
 */
export function indexedDbBackend(options: IndexedDbBackendOptions = {}): StorageBackend {
	const prefix = options.prefix ?? 'wn-db:';
	const factory = () => {
		const f = options.indexedDB ?? (globalThis as { indexedDB?: IDBFactory }).indexedDB;
		if (!f) throw new Error('IndexedDB is not available here. Use memoryBackend() outside the browser.');
		return f;
	};

	return {
		kind: 'indexeddb',
		async open(name, stores) {
			const fullName = prefix + name;
			let db: IDBDatabase | null = null;
			let closed = false;
			const onRemoved = new Set<() => void>();

			/** Open the database with every store this app version needs, upgrading it when it lacks one. */
			async function openWithStores(): Promise<IDBDatabase> {
				// Tabs on different app versions can upgrade at the same moment: one may take the
				// version this one asked for, or a later one. Check again and retry a few times.
				for (let attempt = 0; ; attempt++) {
					const current = await openIdb(factory(), fullName);
					if (stores.every((s) => current.objectStoreNames.contains(s))) return current;
					const version = current.version + 1;
					current.close();
					let next: IDBDatabase;
					try {
						next = await openIdb(factory(), fullName, version, stores);
					} catch (err) {
						if (attempt < 5 && (err as { name?: string })?.name === 'VersionError') continue;
						throw err;
					}
					if (stores.every((s) => next.objectStoreNames.contains(s))) return next;
					next.close();
					if (attempt >= 5) throw new Error(`Couldn't add the stores this app needs to the database ${name}.`);
				}
			}

			async function connect(): Promise<IDBDatabase> {
				if (closed) throw new Error(`The database ${name} is closed.`);
				if (db) return db;
				const next = await openWithStores();
				if (closed) {
					next.close();
					throw new Error(`The database ${name} is closed.`);
				}
				next.onversionchange = (e) => {
					next.close();
					if (db === next) db = null;
					// Deleted elsewhere (another tab signed out): close for good, so this tab never
					// recreates it and writes the rows back.
					if (e.newVersion === null && !closed) {
						closed = true;
						for (const fn of onRemoved) fn();
					}
					// Otherwise another tab upgraded it (a newer app version): reconnect when needed.
				};
				next.onclose = () => {
					if (db === next) db = null;
				};
				return (db = next);
			}

			await connect();
			return {
				async getAll(store) {
					const tx = (await connect()).transaction(store, 'readonly');
					return req(tx.objectStore(store).getAll());
				},
				async get(store, ids) {
					const tx = (await connect()).transaction(store, 'readonly');
					const os = tx.objectStore(store);
					return Promise.all(ids.map((id) => req(os.get(id))));
				},
				async write(ops) {
					if (ops.length === 0) return;
					const names = [...new Set(ops.map((o) => o.store))];
					const tx = (await connect()).transaction(names, 'readwrite');
					const finished = done(tx);
					for (const op of ops) {
						const os = tx.objectStore(op.store);
						for (const id of op.delete ?? []) os.delete(id);
						for (const r of op.put ?? []) os.put(r);
					}
					await finished;
				},
				async update(store, ids, fn) {
					const tx = (await connect()).transaction(store, 'readwrite');
					const finished = done(tx);
					const os = tx.objectStore(store);
					const current: (StoredRecord | undefined)[] = new Array(ids.length);
					let failure: { error: unknown } | null = null;
					// Called from the last read's success handler, while the transaction is still active.
					const finish = () => {
						try {
							const out = fn(current);
							for (const id of out.delete ?? []) os.delete(id);
							for (const r of out.put ?? []) os.put(r);
						} catch (error) {
							failure = { error };
							tx.abort();
						}
					};
					let left = ids.length;
					if (left === 0) finish();
					ids.forEach((id, i) => {
						const r = os.get(id) as IDBRequest<StoredRecord | undefined>;
						r.onsuccess = () => {
							current[i] = r.result;
							if (--left === 0) finish();
						};
					});
					try {
						await finished;
					} catch (err) {
						throw failure ? (failure as { error: unknown }).error : err;
					}
				},
				onRemoved(fn) {
					onRemoved.add(fn);
				},
				close() {
					closed = true;
					db?.close();
					db = null;
				}
			};
		},
		async remove(name) {
			await new Promise<void>((resolve, reject) => {
				const r = factory().deleteDatabase(prefix + name);
				r.onsuccess = () => resolve();
				r.onerror = () => reject(r.error);
				r.onblocked = () => console.warn(`Waiting for other tabs to close the database ${name}`);
			});
		}
	};
}

/** IndexedDB in the browser, memory anywhere else (tests, scripts, server rendering). */
export function defaultBackend(): StorageBackend {
	return typeof indexedDB === 'undefined' ? sharedMemory : indexedDbBackend();
}

const sharedMemory = memoryBackend();

/**
 * Delete what RxDB left in IndexedDB for this app (`rxdb-dexie-<appKey>_local…` and
 * `<appKey>_cloud_…` databases). Their rows are not carried over: apps start empty on the new
 * storage and signed-in users get their cloud data again from Supabase. Does nothing where the
 * browser can't list its databases.
 */
export async function removeRxdbData(appKey: string, factory?: IDBFactory): Promise<string[]> {
	const idb = factory ?? (globalThis as { indexedDB?: IDBFactory }).indexedDB;
	if (!idb?.databases) return [];
	const prefixes = [`rxdb-dexie-${appKey}_local--`, `rxdb-dexie-${appKey}_cloud_`];
	const names = (await idb.databases()).map((d) => d.name ?? '').filter((n) => prefixes.some((p) => n.startsWith(p)));
	await Promise.all(
		names.map(
			(n) =>
				new Promise<void>((resolve) => {
					const r = idb.deleteDatabase(n);
					r.onsuccess = r.onerror = r.onblocked = () => resolve();
				})
		)
	);
	return names;
}
