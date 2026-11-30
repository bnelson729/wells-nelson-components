import {
	defaultBackend,
	META_STORE,
	type BackendConnection,
	type MetaRecord,
	type StorageBackend,
	type StoredRecord,
	type UpdateFn,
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
	/**
	 * Highest `rev` seen. A write gives a row the next one, and always more than the row's stored
	 * `rev` (read in the write's own transaction), so two versions of a row never share a `rev`,
	 * even when they were written by different tabs.
	 */
	#seq = 0;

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
			for (const r of rows) this.noteRev(r.rev);
			colls[n] = new LocalCollection(this, n, options.schemas[n], rows);
		}
		this.collections = colls as LocalDatabase<D>['collections'];
		// Deleted from elsewhere (another tab signed out): stop, and let replication stop with it.
		conn.onRemoved(() => this.#shutDown());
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

	/** Highest `rev` given out or seen so far. */
	get seq() {
		return this.#seq;
	}

	/**
	 * Run `fn` after every write queued before it (and before every write queued after it).
	 * @internal Used by the collections and replication; apps write through the collections.
	 */
	serial<T>(fn: () => Promise<T>): Promise<T> {
		const next = this.#queue.then(() => {
			if (this.#closed) throw new Error(`The database ${this.name} is closed.`);
			return fn();
		});
		this.#queue = next.catch(() => undefined);
		return next;
	}

	/**
	 * Read rows of `collection` and write what `fn` returns, in one transaction. Call inside `serial`.
	 * @internal
	 */
	async update(collection: string, ids: string[], fn: UpdateFn) {
		await this.#conn.update(collection, ids, fn);
	}

	/**
	 * The `rev` for a new version of `prev` (as stored).
	 * @internal
	 */
	nextRev(prev: StoredRecord | undefined) {
		this.#seq = Math.max(this.#seq, prev?.rev ?? 0) + 1;
		return this.#seq;
	}

	/**
	 * A stored row has this `rev`: later writes go above it.
	 * @internal
	 */
	noteRev(rev: number) {
		this.#seq = Math.max(this.#seq, rev);
	}

	/**
	 * Tell other tabs which rows changed.
	 * @internal
	 */
	announce(collection: string, ids: string[]) {
		if (ids.length) this.#channel?.postMessage({ collection, ids });
	}

	/**
	 * Read rows straight from storage (another tab may have written them).
	 * @internal
	 */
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
		this.#shutDown();
	}

	#shutDown() {
		if (this.#closed) return;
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
				// Every migrated row must fit the new schema now, not fail on its next edit or read.
				for (const r of rows) {
					try {
						normalizeDoc(name, schema, r.doc);
					} catch (err) {
						throw new Error(
							`${name}: rows saved before schema ${version} don't fit it (${(err as Error).message}). ` +
								'A field added to rows already on devices needs a default: declare it with field.added(spec, default).',
							{ cause: err }
						);
					}
				}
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
	//
	// Every write reads the rows it changes from storage and writes them back in one transaction
	// (see `#write`), never from this tab's copy in memory: another tab may have changed them a
	// moment ago, and its message saying so may not have arrived yet.

	/** Insert or replace whole rows, in one transaction. Throws (writing nothing) if any row is invalid. */
	bulkUpsert(docs: T[]): Promise<void> {
		if (docs.length === 0) return Promise.resolve();
		let rows: Record<string, unknown>[];
		try {
			rows = docs.map((d) => normalizeDoc(this.name, this.schema, d));
		} catch (err) {
			return Promise.reject(err);
		}
		return this.#write(
			rows.map((d) => d.id as string),
			(current) => {
				const put = new Map<string, StoredRecord>();
				for (const doc of rows) {
					const id = doc.id as string;
					const prev = put.get(id) ?? current.get(id);
					put.set(id, {
						id,
						doc,
						deleted: false,
						rev: this.db.nextRev(prev),
						dirty: this.db.replicated,
						master: prev?.master ?? null
					});
				}
				return { put: [...put.values()] };
			}
		);
	}

	upsert(doc: T): Promise<void> {
		return this.bulkUpsert([doc]);
	}

	/**
	 * Change some fields of rows, in one transaction; each change applies to the row as stored, so
	 * fields another tab changed meanwhile are kept. Rows that don't exist are skipped. Throws
	 * (writing nothing) if any changed row is invalid. Returns how many rows were changed.
	 */
	async bulkPatch(changes: { id: string; fields: Partial<T> }[]): Promise<number> {
		if (changes.length === 0) return 0;
		let patched = 0;
		await this.#write(
			changes.map((c) => c.id),
			(current) => {
				const put = new Map<string, StoredRecord>();
				for (const { id, fields } of changes) {
					const prev = put.get(id) ?? current.get(id);
					if (!prev || prev.deleted) continue;
					const doc = normalizeDoc(this.name, this.schema, { ...prev.doc, ...fields, id });
					put.set(id, { ...prev, doc, rev: this.db.nextRev(prev), dirty: this.db.replicated });
				}
				patched = put.size;
				return { put: [...put.values()] };
			}
		);
		return patched;
	}

	/** Change some fields of a row. Returns false when there's no such row. */
	patch(id: string, fields: Partial<T>): Promise<boolean> {
		return this.bulkPatch([{ id, fields }]).then((n) => n > 0);
	}

	/**
	 * Remove rows. In a replicated database each one is kept, marked deleted, until the removal
	 * has been pushed; give `fields` (e.g. a fresh `updated_at`) to change them as they go.
	 * Returns how many rows were removed.
	 */
	async bulkRemove(ids: string[], fields: Partial<T> = {}): Promise<number> {
		if (ids.length === 0) return 0;
		let removed = 0;
		await this.#write([...new Set(ids)], (current, unique) => {
			const put: StoredRecord[] = [];
			const purge: string[] = [];
			for (const id of unique) {
				const prev = current.get(id);
				if (!prev || prev.deleted) continue;
				// Never on the server and nothing to push: nothing to keep.
				if (!this.db.replicated) purge.push(id);
				else {
					const doc = normalizeDoc(this.name, this.schema, { ...prev.doc, ...fields, id });
					put.push({ ...prev, doc, deleted: true, rev: this.db.nextRev(prev), dirty: true });
				}
			}
			removed = put.length + purge.length;
			return { put, purge };
		});
		return removed;
	}

	remove(id: string, fields: Partial<T> = {}): Promise<boolean> {
		return this.bulkRemove([id], fields).then((n) => n > 0);
	}

	// ------------------------------------------------------------ replication
	//
	// For `SupabaseReplication` only: an app calling these can lose or resend changes.

	/** Rows with a change the server hasn't accepted yet, oldest change first.
	 * @internal
	 */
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

	/** The stored record (with replication state), for replication.
	 * @internal
	 */
	record(id: string): StoredRecord | undefined {
		const r = this.#rows.get(id);
		return r && { ...r, doc: clone(r.doc) };
	}

	/**
	 * The server took version `rev` of the row and now holds it as `modified` (null when it
	 * didn't say). A row changed again since (here or in another tab) stays pending; a pushed
	 * removal is forgotten. `skipped`: never sent, on purpose (e.g. a container being removed
	 * from this device).
	 * @internal
	 */
	markPushed(id: string, rev: number, modified: string | null, skipped = false): Promise<void> {
		return this.#write([id], (current) => {
			const prev = current.get(id);
			if (!prev) return {};
			const master = skipped ? prev.master : modified;
			if (prev.rev !== rev) return master !== prev.master ? { put: [{ ...prev, master }] } : {};
			// A pushed removal is done with. One never sent (removed only from this device) stays as a
			// marker, so re-reading the unchanged server row doesn't bring it back.
			if (prev.deleted && !skipped) return { purge: [id] };
			return { put: [{ ...prev, dirty: false, master }] };
		});
	}

	/** The server doesn't have the row (any more): push it as new.
	 * @internal
	 */
	resetMaster(id: string): Promise<void> {
		return this.#write([id], (current) => {
			const prev = current.get(id);
			return prev && prev.master !== null ? { put: [{ ...prev, master: null }] } : {};
		});
	}

	/**
	 * Rows from the server. Each replaces ours unless ours has an unpushed change with a newer
	 * `updated_at` (last write wins; ties go to the server). A kept local change will be pushed
	 * on top of this server version. Rows the schema doesn't accept are skipped. Returns, per id,
	 * whether the local change was kept.
	 * @internal
	 */
	async applyRemote(rows: RemoteRow[]): Promise<Map<string, 'kept-local' | 'took-remote'>> {
		const valid: { doc: Record<string, unknown>; row: RemoteRow }[] = [];
		for (const row of rows) {
			try {
				valid.push({ doc: normalizeDoc(this.name, this.schema, row.doc), row });
			} catch (err) {
				console.warn('Skipped a row from the server', err);
			}
		}
		const result = new Map<string, 'kept-local' | 'took-remote'>();
		if (valid.length === 0) return result;
		await this.#write(
			valid.map((v) => v.doc.id as string),
			(current) => {
				result.clear();
				const put = new Map<string, StoredRecord>();
				const purge = new Set<string>();
				for (const { doc, row } of valid) {
					const id = doc.id as string;
					const prev = purge.has(id) ? undefined : (put.get(id) ?? current.get(id));
					if (prev?.dirty && localWins(prev.doc, doc)) {
						put.set(id, { ...prev, master: row.modified });
						result.set(id, 'kept-local');
						continue;
					}
					result.set(id, 'took-remote');
					if (row.deleted) {
						put.delete(id);
						if (prev) purge.add(id);
						continue;
					}
					// The server's row hasn't changed since we last synced it (pulls re-read recent rows):
					// keep ours, including a removal made only on this device.
					if (prev && !prev.dirty && prev.master === row.modified && (prev.deleted || sameDoc(prev.doc, doc))) continue;
					purge.delete(id);
					put.set(id, { id, doc, deleted: false, rev: this.db.nextRev(prev), dirty: false, master: row.modified });
				}
				return { put: [...put.values()], purge: [...purge] };
			}
		);
		return result;
	}

	// ------------------------------------------------------------ internals

	/** Another tab wrote these rows: read them again and tell subscribers what changed.
	 * @internal
	 */
	async reload(ids: string[]) {
		const stored = await this.db.read(this.name, ids);
		const next = new Map<string, StoredRecord | undefined>();
		ids.forEach((id, i) => next.set(id, stored[i]));
		this.#apply(next);
	}

	/**
	 * Read `ids` from storage and write what `fn` returns, in one transaction (queued behind this
	 * tab's other writes). `fn` sees the rows as stored, never this tab's possibly stale copies.
	 * Then memory takes the stored state of every row read, subscribers are told what changed,
	 * and other tabs which rows were written.
	 */
	async #write(
		ids: string[],
		fn: (current: Map<string, StoredRecord>, ids: string[]) => { put?: StoredRecord[]; purge?: string[] }
	): Promise<void> {
		const unique = [...new Set(ids)];
		await this.db.serial(async () => {
			let written: { put?: StoredRecord[]; purge?: string[] } = {};
			let read: (StoredRecord | undefined)[] = [];
			await this.db.update(this.name, unique, (current) => {
				read = current;
				const byId = new Map<string, StoredRecord>();
				current.forEach((r, i) => r && byId.set(unique[i], r));
				written = fn(byId, unique);
				return { put: written.put, delete: written.purge };
			});
			const next = new Map<string, StoredRecord | undefined>();
			unique.forEach((id, i) => next.set(id, read[i]));
			for (const id of written.purge ?? []) next.set(id, undefined);
			for (const r of written.put ?? []) next.set(r.id, r);
			this.#apply(next);
			this.db.announce(this.name, [...(written.put ?? []).map((r) => r.id), ...(written.purge ?? [])]);
		});
	}

	/** Take the stored state of these rows into memory, and tell subscribers what visibly changed. */
	#apply(next: Map<string, StoredRecord | undefined>) {
		const changes: ChangeEvent<T>[] = [];
		for (const [id, r] of next) {
			const prev = this.#rows.get(id);
			if (r) {
				this.#rows.set(id, r);
				this.db.noteRev(r.rev);
			} else this.#rows.delete(id);
			const wasVisible = prev && !prev.deleted;
			const isVisible = r && !r.deleted;
			if (isVisible && (!wasVisible || !sameDoc(prev.doc, r.doc))) {
				changes.push({ type: 'upsert', id, doc: clone(r.doc) as T });
			} else if (wasVisible && !isVisible) {
				changes.push({ type: 'delete', id, doc: clone(prev.doc) as T });
			}
		}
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
