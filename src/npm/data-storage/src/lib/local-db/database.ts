import {
	defaultBackend,
	META_STORE,
	type BackendConnection,
	type MetaRecord,
	type StorageBackend,
	type StoredRecord,
	type WriteOp
} from './backend.js';
import { migrateDoc, normalizeDoc, type CollectionSchema } from './schema.js';

type Scalar = string | number | boolean;

/** Rows matching every field: a value, or `{ $in: [...] }` for any of several. */
export type Selector<T> = Partial<Record<keyof T & string, Scalar | { $in: Scalar[] }>>;

/** One change to a collection, as its subscribers see it. */
export type ChangeEvent<T> = { type: 'upsert'; id: string; doc: T } | { type: 'delete'; id: string; doc: T };

/** A row as the server holds it (pulled, or fetched for a conflict). */
export interface RemoteRow {
	doc: Record<string, unknown>;
	deleted: boolean;
	/** The server's `_modified`. */
	modified: string;
}

export interface LocalDatabaseOptions {
	/** Unique per device, e.g. `demo_local`. */
	name: string;
	collections: readonly string[];
	schemas: Record<string, CollectionSchema<any>>;
	/** Where rows are kept (default: IndexedDB in the browser, memory elsewhere). */
	storage?: StorageBackend;
	/**
	 * Rows are pushed to a server: track local changes, and keep a removed row (marked deleted)
	 * until its removal has been pushed. Default false: a removed row is gone at once.
	 */
	replicated?: boolean;
	/** Tell other tabs with the same database about writes (default true where BroadcastChannel exists). */
	multiTab?: boolean;
}

const clone = <T>(r: T): T => ({ ...r });
const sameDoc = (a: Record<string, unknown>, b: Record<string, unknown>) => {
	const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
	for (const k of keys) if (a[k] !== b[k]) return false;
	return true;
};

/** Last write wins: the newer `updated_at` (client clock) is kept, and ties go to the server. */
export function localWins(local: Record<string, unknown>, remote: Record<string, unknown>) {
	return ((local.updated_at as number) ?? 0) > ((remote.updated_at as number) ?? 0);
}

/**
 * A device's database: collections of flat documents, kept in memory and written through to a
 * storage backend (IndexedDB in the browser). Writes are applied one at a time, in order, and a
 * write resolves once it is stored and its subscribers have been told. Other tabs with the same
 * database see each other's writes.
 */
export class LocalDatabase<D extends { [K in keyof D]: { id: string } } = Record<string, { id: string }>> {
	readonly name: string;
	readonly replicated: boolean;
	readonly collections: { [N in keyof D & string]: LocalCollection<D[N]> };
	#conn: BackendConnection;
	#backend: StorageBackend;
	#meta: Map<string, unknown>;
	#queue: Promise<unknown> = Promise.resolve();
	#channel: BroadcastChannel | null = null;
	#closed = false;
	#closeListeners = new Set<() => void>();
	/** Last `rev` given out: every local write gets the next one, so `rev` orders changes. */
	seq = 0;

	/** Use `openLocalDatabase`. */
	constructor(
		options: LocalDatabaseOptions,
		backend: StorageBackend,
		conn: BackendConnection,
		meta: Map<string, unknown>,
		records: Map<string, StoredRecord[]>
	) {
		this.name = options.name;
		this.replicated = options.replicated ?? false;
		this.#backend = backend;
		this.#conn = conn;
		this.#meta = meta;
		const colls: Record<string, LocalCollection<any>> = {};
		for (const n of options.collections) {
			const rows = records.get(n) ?? [];
			for (const r of rows) this.seq = Math.max(this.seq, r.rev);
			colls[n] = new LocalCollection(this, n, options.schemas[n], rows);
		}
		this.collections = colls as LocalDatabase<D>['collections'];
		if ((options.multiTab ?? true) && typeof BroadcastChannel !== 'undefined') {
			this.#channel = new BroadcastChannel(`wn-db:${this.name}`);
			(this.#channel as unknown as { unref?: () => void }).unref?.();
			this.#channel.onmessage = (e: MessageEvent<{ collection: string; ids: string[] }>) => {
				const coll = colls[e.data?.collection];
				if (coll)
					void this.serial(() => coll.reload(e.data.ids)).catch((err) => console.warn('Cross-tab reload failed', err));
			};
		}
	}

	get closed() {
		return this.#closed;
	}

	/** Run `fn` after every write queued before it (and before every write queued after it). */
	serial<T>(fn: () => Promise<T>): Promise<T> {
		const next = this.#queue.then(() => {
			if (this.#closed) throw new Error(`The database ${this.name} is closed.`);
			return fn();
		});
		this.#queue = next.catch(() => undefined);
		return next;
	}

	/** Store `ops` in one transaction. Call inside `serial`. */
	async store(ops: WriteOp[]) {
		await this.#conn.write(ops);
	}

	/** Tell other tabs which rows changed. */
	announce(collection: string, ids: string[]) {
		if (ids.length) this.#channel?.postMessage({ collection, ids });
	}

	/** Read rows straight from storage (another tab may have written them). */
	async read(collection: string, ids: string[]) {
		return (await this.#conn.get(collection, ids)) as (StoredRecord | undefined)[];
	}

	getMeta<T>(key: string): T | undefined {
		return this.#meta.get(key) as T | undefined;
	}

	setMeta(key: string, value: unknown): Promise<void> {
		return this.serial(async () => {
			await this.#conn.write([{ store: META_STORE, put: [{ id: key, value } satisfies MetaRecord] }]);
			this.#meta.set(key, value);
		});
	}

	/** Called once when the database closes or is removed. */
	onClose(fn: () => void): () => void {
		this.#closeListeners.add(fn);
		return () => this.#closeListeners.delete(fn);
	}

	/** Close the connection (after every queued write); the rows stay stored. */
	async close() {
		if (this.#closed) return;
		await this.#queue;
		this.#closed = true;
		this.#channel?.close();
		this.#channel = null;
		this.#conn.close();
		for (const fn of this.#closeListeners) fn();
		this.#closeListeners.clear();
	}

	/** Close, then delete the database and every row in it. */
	async remove() {
		await this.close();
		await this.#backend.remove(this.name);
	}
}

/**
 * Open (or create) a database. A collection whose schema version went up has its saved rows
 * migrated first (fields added since get their `field.added` defaults); rows saved by a newer
 * schema version than this one are refused, since this app version can't know their fields.
 */
export async function openLocalDatabase<D extends { [K in keyof D]: { id: string } }>(
	options: LocalDatabaseOptions
): Promise<LocalDatabase<D>> {
	const backend = options.storage ?? defaultBackend();
	const conn = await backend.open(options.name, [...options.collections, META_STORE]);
	try {
		const meta = new Map(((await conn.getAll(META_STORE)) as MetaRecord[]).map((m) => [m.id, m.value]));
		const records = new Map<string, StoredRecord[]>();
		const ops: WriteOp[] = [];
		const versions: MetaRecord[] = [];
		for (const name of options.collections) {
			const schema = options.schemas[name];
			if (!schema) throw new Error(`No schema for the collection ${name}.`);
			const version = schema.version ?? 0;
			let rows = (await conn.getAll(name)) as StoredRecord[];
			const saved = meta.get(`schema:${name}`) as number | undefined;
			if (saved !== undefined && saved > version) {
				throw new Error(
					`${name} on this device was saved by a newer version of the app (schema ${saved}, this one knows ${version}). Reload to update the app.`
				);
			}
			if (rows.length && (saved ?? 0) < version) {
				rows = rows.map((r) => ({ ...r, doc: migrateDoc(schema, r.doc) }));
				ops.push({ store: name, put: rows });
			}
			if (saved !== version) {
				versions.push({ id: `schema:${name}`, value: version });
				meta.set(`schema:${name}`, version);
			}
			records.set(name, rows);
		}
		if (versions.length) ops.push({ store: META_STORE, put: versions });
		await conn.write(ops);
		return new LocalDatabase<D>(options, backend, conn, meta, records);
	} catch (err) {
		conn.close();
		throw err;
	}
}

/**
 * One collection of a `LocalDatabase`. Reads come from memory and never wait for storage;
 * writes are stored first, then visible. Removed rows are never returned.
 */
export class LocalCollection<T extends { id: string }> {
	readonly name: string;
	readonly schema: CollectionSchema<T>;
	readonly db: LocalDatabase<any>;
	#rows = new Map<string, StoredRecord>();
	#listeners = new Set<(changes: ChangeEvent<T>[]) => void>();

	constructor(db: LocalDatabase<any>, name: string, schema: CollectionSchema<any>, rows: StoredRecord[]) {
		this.db = db;
		this.name = name;
		this.schema = schema;
		for (const r of rows) this.#rows.set(r.id, r);
	}

	// ------------------------------------------------------------ reads

	get(id: string): T | undefined {
		const r = this.#rows.get(id);
		return r && !r.deleted ? (clone(r.doc) as T) : undefined;
	}

	getMany(ids: string[]): Map<string, T> {
		const out = new Map<string, T>();
		for (const id of ids) {
			const doc = this.get(id);
			if (doc) out.set(id, doc);
		}
		return out;
	}

	/** Every row, or the rows matching `selector`. */
	find(selector: Selector<T> = {}): T[] {
		const tests = Object.entries(selector).map(([key, want]) => {
			if (want && typeof want === 'object' && '$in' in (want as object)) {
				const set = new Set((want as { $in: Scalar[] }).$in);
				return (doc: Record<string, unknown>) => set.has(doc[key] as Scalar);
			}
			return (doc: Record<string, unknown>) => doc[key] === want;
		});
		const out: T[] = [];
		for (const r of this.#rows.values()) {
			if (!r.deleted && tests.every((t) => t(r.doc))) out.push(clone(r.doc) as T);
		}
		return out;
	}

	count(selector: Selector<T> = {}): number {
		return this.find(selector).length;
	}

	/** Told about every change after it's stored, here or in another tab. Returns the unsubscribe. */
	subscribe(listener: (changes: ChangeEvent<T>[]) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	// ------------------------------------------------------------ writes

	/** Insert or replace whole rows, in one transaction. Throws (writing nothing) if any row is invalid. */
	bulkUpsert(docs: T[]): Promise<void> {
		if (docs.length === 0) return Promise.resolve();
		let rows: Record<string, unknown>[];
		try {
			rows = docs.map((d) => normalizeDoc(this.name, this.schema, d));
		} catch (err) {
			return Promise.reject(err);
		}
		return this.db.serial(async () => {
			const next = new Map<string, StoredRecord>();
			for (const doc of rows) {
				const id = doc.id as string;
				const prev = next.get(id) ?? this.#rows.get(id);
				next.set(id, {
					id,
					doc,
					deleted: false,
					rev: ++this.db.seq,
					dirty: this.db.replicated,
					master: prev?.master ?? null
				});
			}
			await this.#commit([...next.values()], []);
		});
	}

	upsert(doc: T): Promise<void> {
		return this.bulkUpsert([doc]);
	}

	/** Change some fields of a row. Returns false when there's no such row. */
	patch(id: string, fields: Partial<T>): Promise<boolean> {
		return this.db.serial(async () => {
			const prev = this.#rows.get(id);
			if (!prev || prev.deleted) return false;
			const doc = normalizeDoc(this.name, this.schema, { ...prev.doc, ...fields, id });
			await this.#commit([{ ...prev, doc, rev: ++this.db.seq, dirty: this.db.replicated }], []);
			return true;
		});
	}

	/**
	 * Remove rows. In a replicated database each one is kept, marked deleted, until the removal
	 * has been pushed; give `fields` (e.g. a fresh `updated_at`) to change them as they go.
	 * Returns how many rows were removed.
	 */
	bulkRemove(ids: string[], fields: Partial<T> = {}): Promise<number> {
		if (ids.length === 0) return Promise.resolve(0);
		return this.db.serial(async () => {
			const put: StoredRecord[] = [];
			const purge: string[] = [];
			for (const id of new Set(ids)) {
				const prev = this.#rows.get(id);
				if (!prev || prev.deleted) continue;
				// Never on the server and nothing to push: nothing to keep.
				if (!this.db.replicated) purge.push(id);
				else {
					const doc = normalizeDoc(this.name, this.schema, { ...prev.doc, ...fields, id });
					put.push({ ...prev, doc, deleted: true, rev: ++this.db.seq, dirty: true });
				}
			}
			const removed = put.length + purge.length;
			await this.#commit(put, purge);
			return removed;
		});
	}

	remove(id: string, fields: Partial<T> = {}): Promise<boolean> {
		return this.bulkRemove([id], fields).then((n) => n > 0);
	}

	// ------------------------------------------------------------ replication

	/** Rows with a change the server hasn't accepted yet, oldest change first. */
	pending(limit = Infinity, skip: ReadonlySet<string> = new Set()): StoredRecord[] {
		const out: StoredRecord[] = [];
		for (const r of this.#rows.values()) if (r.dirty && !skip.has(r.id)) out.push({ ...r, doc: clone(r.doc) });
		out.sort((a, b) => a.rev - b.rev);
		return out.slice(0, limit);
	}

	get hasPending() {
		for (const r of this.#rows.values()) if (r.dirty) return true;
		return false;
	}

	/** The stored record (with replication state), for replication. */
	record(id: string): StoredRecord | undefined {
		const r = this.#rows.get(id);
		return r && { ...r, doc: clone(r.doc) };
	}

	/**
	 * The server took version `rev` of the row and now holds it as `modified` (null when it
	 * didn't say). A row changed again since stays pending; a pushed removal is forgotten.
	 * `skipped`: never sent, on purpose (e.g. a container being removed from this device).
	 */
	markPushed(id: string, rev: number, modified: string | null, skipped = false): Promise<void> {
		return this.db.serial(async () => {
			const prev = this.#rows.get(id);
			if (!prev) return;
			const master = skipped ? prev.master : modified;
			if (prev.rev !== rev) {
				if (master !== prev.master) await this.#commit([{ ...prev, master }], []);
				return;
			}
			if (prev.deleted) await this.#commit([], [id]);
			else await this.#commit([{ ...prev, dirty: false, master }], []);
		});
	}

	/** The server doesn't have the row (any more): push it as new. */
	resetMaster(id: string): Promise<void> {
		return this.db.serial(async () => {
			const prev = this.#rows.get(id);
			if (prev && prev.master !== null) await this.#commit([{ ...prev, master: null }], []);
		});
	}

	/**
	 * Rows from the server. Each replaces ours unless ours has an unpushed change with a newer
	 * `updated_at` (last write wins; ties go to the server). A kept local change will be pushed
	 * on top of this server version. Rows the schema doesn't accept are skipped. Returns, per id,
	 * whether the local change was kept.
	 */
	applyRemote(rows: RemoteRow[]): Promise<Map<string, 'kept-local' | 'took-remote'>> {
		return this.db.serial(async () => {
			const put: StoredRecord[] = [];
			const purge: string[] = [];
			const result = new Map<string, 'kept-local' | 'took-remote'>();
			for (const row of rows) {
				let doc: Record<string, unknown>;
				try {
					doc = normalizeDoc(this.name, this.schema, row.doc);
				} catch (err) {
					console.warn('Skipped a row from the server', err);
					continue;
				}
				const id = doc.id as string;
				const prev = put.find((p) => p.id === id) ?? this.#rows.get(id);
				if (prev?.dirty && localWins(prev.doc, doc)) {
					put.push({ ...prev, master: row.modified });
					result.set(id, 'kept-local');
					continue;
				}
				result.set(id, 'took-remote');
				if (row.deleted) {
					if (prev) purge.push(id);
					continue;
				}
				if (prev && !prev.deleted && !prev.dirty && prev.master === row.modified && sameDoc(prev.doc, doc)) continue;
				put.push({ id, doc, deleted: false, rev: ++this.db.seq, dirty: false, master: row.modified });
			}
			const byId = new Map(put.map((p) => [p.id, p]));
			await this.#commit(
				[...byId.values()],
				purge.filter((id) => !byId.has(id))
			);
			return result;
		});
	}

	// ------------------------------------------------------------ internals

	/** Another tab wrote these rows: read them again and tell subscribers what changed. */
	async reload(ids: string[]) {
		const stored = await this.db.read(this.name, ids);
		const changes: ChangeEvent<T>[] = [];
		ids.forEach((id, i) => {
			const next = stored[i];
			const prev = this.#rows.get(id);
			const wasVisible = prev && !prev.deleted;
			const isVisible = next && !next.deleted;
			if (next) this.#rows.set(id, next);
			else this.#rows.delete(id);
			if (isVisible && (!wasVisible || !sameDoc(prev.doc, next.doc))) {
				changes.push({ type: 'upsert', id, doc: clone(next.doc) as T });
			} else if (wasVisible && !isVisible) {
				changes.push({ type: 'delete', id, doc: clone(prev.doc) as T });
			}
		});
		this.#emit(changes);
	}

	/** Store, then apply in memory, then tell this tab's subscribers and other tabs. */
	async #commit(put: StoredRecord[], purge: string[]) {
		if (put.length === 0 && purge.length === 0) return;
		await this.db.store([{ store: this.name, put, delete: purge }]);
		const changes: ChangeEvent<T>[] = [];
		for (const r of put) {
			const prev = this.#rows.get(r.id);
			this.#rows.set(r.id, r);
			const wasVisible = prev && !prev.deleted;
			if (!r.deleted && (!wasVisible || !sameDoc(prev.doc, r.doc))) {
				changes.push({ type: 'upsert', id: r.id, doc: clone(r.doc) as T });
			} else if (r.deleted && wasVisible) {
				changes.push({ type: 'delete', id: r.id, doc: clone(prev.doc) as T });
			}
		}
		for (const id of purge) {
			const prev = this.#rows.get(id);
			this.#rows.delete(id);
			if (prev && !prev.deleted) changes.push({ type: 'delete', id, doc: clone(prev.doc) as T });
		}
		// Even replication bookkeeping (nothing visible changed): other tabs keep the same state.
		this.db.announce(this.name, [...put.map((r) => r.id), ...purge]);
		this.#emit(changes);
	}

	#emit(changes: ChangeEvent<T>[]) {
		if (changes.length === 0) return;
		for (const fn of this.#listeners) {
			try {
				// Each subscriber gets its own copies (TanStack DB keeps the objects it's given).
				fn(changes.map((c) => ({ ...c, doc: clone(c.doc) })));
			} catch (err) {
				console.error('A change listener failed', err);
			}
		}
	}
}
